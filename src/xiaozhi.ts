// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2026 minhquanghp86
// Licensed under the Apache License, Version 2.0 (see LICENSE).

// (30/12/2026) GĐ1 Xiaozhi official cloud — bridge audio Opus end-to-end (khong server local, khong text detect).
// GĐ0 da xac nhan: official cloud tu choi text dai (`listen detect`), nhung nhan Opus 16k mono 60ms, tra `stt` /
// `tts sentence_start` / binary Opus TTS 24k / `tts stop`. Khong dung HA STT/Piper cho Xiaozhi (chi fallback Piper).
//
// Luong: P4 /mic/rec (WAV) hoac dien thoai (webm) -> ffmpeg Opus 16k/60ms -> WS cloud -> decode TTS -> cache audio
// ngan han -> P4: media_player.play_media URL (fallback Piper) / dien thoai: tra audioUrl cho <audio>.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import WebSocket from 'ws';
import { camFetch } from './camProxy.js';
import { isIngress, isLanIp, isLocalBrowser, isLoopback, peerIp } from './requestOrigin.js';
import { analyzeWav, audioToWav16k, decodeOpusToWav, OpusStreamDecoder, PcmOpusEncoder, pcmToWav, transcodeToOpusFrames, validateWav, wavHasSpeech, wavToPcm } from './xiaozhiAudio.js';
import { MicPcmNormalizer } from './xiaozhiTtsPcm.js';
import { PhonePcmStream, playPanelCloudPcm, playPanelAudio, speakPanelFallback, startPanelCloudPcm, stopPanelAudio, stopPanelCloudPcm, type PanelPcmStream } from './xiaozhiSpeech.js';
import { endCall, isInCall, onMicListener, sendRawPcmToPanel, setPanelVoicePriority, startCall } from './callBridge.js';

export const XZ_OTA_DEFAULT = 'https://api.tenclass.net/xiaozhi/ota/';
export const MAX_VOICE_SEC = 60;
export const MAX_AUDIO_BYTES = 3 * 1024 * 1024;
export type HandsfreeSource = 'wake' | 'ui' | 'api';
export const MAX_TEXT_VIEW = 2000;
const DEV_RE = /^[\w.-]{1,64}$/;
const AUDIO_ID_RE = /^[a-f0-9]{32}$/;

export type PlaybackMode = 'cloud' | 'piper';
export interface XiaozhiSettings { autoRead: boolean; playback: PlaybackMode }
export interface XiaozhiActivation { code: string; message?: string; fetchedAt: number }
export interface XiaozhiConfig {
  deviceId: string; clientId: string; otaUrl: string;
  wsUrl?: string; wsToken?: string; activatedAt?: number;
  activation?: XiaozhiActivation | null;
  settings: XiaozhiSettings;
}
export interface XiaozhiTurn { id: string; ts: number; user: string; reply: string; latencyMs: number }
export interface XiaozhiStateView {
  state: 'need_activation' | 'ready' | 'error' | 'loading';
  activation?: { code: string; message?: string };
  hasToken: boolean; busy: boolean; settings: XiaozhiSettings;
  conversations: XiaozhiTurn[]; error?: string; live?: XiaozhiLiveView;
}
export interface XiaozhiProcessResult {
  ok: true; userText: string; reply: string; convId: string;
  audioUrl?: string; spoken: 'cloud' | 'piper' | null; latencyMs: number;
}
export interface XiaozhiLiveView { active: boolean; status: 'listening' | 'thinking' | 'replying'; user?: string; reply?: string; dev?: string }
export interface XiaozhiTurnMetric {
  ts: number; id: string; source: 'p4' | 'phone' | 'handsfree'; dev?: string;
  ok: boolean; latencyMs: number; firstAudioMs?: number; playbackMs?: number; audioMs?: number;
  stream?: { framesSent: number; fillFrames: number; gaps80: number; underruns: number; startedAt: number; finishedAt: number };
  cloud?: CloudTurnTiming;
  error?: string;
}
interface SseClient { res: http.ServerResponse; dev?: string }

interface HandsfreeSession {
  dev: string; unsub: () => void; timer: NodeJS.Timeout;
  preRoll: Buffer[]; utter: Buffer[]; speechFrames: number; silenceMs: number;
  noiseDrms: number; noiseRms: number; voicedRun: number; calibFrames: number;
  speaking: boolean; busy: boolean; busySince: number; lastVoiceAt: number; startedAt: number;
  status: 'listening' | 'thinking' | 'replying'; user?: string; reply?: string;
  encoder: PcmOpusEncoder | null; normalizer: MicPcmNormalizer | null; opusPackets: Buffer[]; opusSent: number;
  cloudTurn: CloudTurnHandle | null; turnStarting: Promise<CloudTurnHandle | null> | null;
  turnReady: boolean; turnCancelled: boolean; turnStartError: Error | null; streamGen: number;
  panelPcm: PanelPcmStream | null; panelDecoder: OpusStreamDecoder | null; streamErr: boolean;
  firstAudioMs?: number; turnFinalizeAt: number; turnStartedAt: number;
}

function dataDir(): string { return fs.existsSync('/data') ? '/data' : path.join(process.cwd(), 'data'); }
function xzDir(): string { return process.env.XIAOZHI_DIR || path.join(dataDir(), 'rwv-xiaozhi'); }
function configPath(): string { return path.join(xzDir(), 'config.json'); }
function convPath(): string { return path.join(xzDir(), 'conversations.json'); }

function atomicWrite(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* */ }
}

function cleanText(v: unknown, max = MAX_TEXT_VIEW): string {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function randomDeviceId(): string {
  const b = crypto.randomBytes(5);
  // dia chi locally-administered unicast: byte dau 02..03 (bit local=1, multicast=0)
  return ['02', ...Array.from(b.subarray(0, 5)).map((x) => x.toString(16).padStart(2, '0'))].join(':');
}

export function buildOtaHeaders(cfg: Pick<XiaozhiConfig, 'deviceId' | 'clientId'>): Record<string, string> {
  return {
    'Device-Id': cfg.deviceId, 'Client-Id': cfg.clientId, 'Activation-Version': '1',
    'User-Agent': 'bread-compact-wifi/2.6.0', 'Accept-Language': 'vi-VN',
    'Content-Type': 'application/json', Accept: 'application/json',
  };
}

export function buildOtaBody(cfg: Pick<XiaozhiConfig, 'deviceId' | 'clientId'>): Record<string, unknown> {
  const hex = crypto.createHash('sha256').update(cfg.clientId).digest('hex');
  return {
    version: 2, language: 'vi-VN', flash_size: 16777216, minimum_free_heap_size: '65536',
    mac_address: cfg.deviceId, uuid: cfg.clientId, chip_model_name: 'esp32s3',
    chip_info: { model: 9, cores: 2, revision: 2, features: 18 },
    application: { name: 'xiaozhi', version: '2.6.0', compile_time: 'Dec 30 2026T10:00:00Z', idf_version: 'v6.1', elf_sha256: hex },
    partition_table: [
      { label: 'nvs', type: 1, subtype: 2, address: 36864, size: 16384 },
      { label: 'otadata', type: 1, subtype: 0, address: 53248, size: 8192 },
      { label: 'phy_init', type: 1, subtype: 1, address: 61440, size: 4096 },
      { label: 'ota_0', type: 0, subtype: 16, address: 131072, size: 4128768 },
      { label: 'ota_1', type: 0, subtype: 17, address: 4259840, size: 4128768 },
      { label: 'assets', type: 1, subtype: 130, address: 8388608, size: 8388608 },
    ],
    ota: { label: 'ota_0' },
    display: { monochrome: false, width: 1024, height: 600 },
    board: { type: 'bread-compact-wifi', name: 'bread-compact-wifi', manufacturer: 'espressif', ssid: 'XIAOMI', rssi: -50, channel: 6, ip: '192.168.10.2', mac: cfg.deviceId },
    protocol: { features: { mcp: true, mcp_20260728: true, udp_probe: false, aec: true, glyph_push: false } },
  };
}

export function parseOtaResponse(raw: unknown): { activation: { code: string; message?: string } | null; websocket: { url: string; token: string } | null; firmwareVersion?: string } {
  if (!raw || typeof raw !== 'object') throw new Error('Xiaozhi OTA trả dữ liệu không hợp lệ');
  const r = raw as Record<string, any>;
  const a = r.activation && typeof r.activation.code === 'string' && r.activation.code.trim()
    ? { code: String(r.activation.code).trim(), ...(typeof r.activation.message === 'string' ? { message: String(r.activation.message) } : {}) } : null;
  const w = r.websocket && typeof r.websocket.url === 'string' && typeof r.websocket.token === 'string' && r.websocket.url.startsWith('ws') && r.websocket.token
    ? { url: r.websocket.url, token: r.websocket.token } : null;
  return { activation: a, websocket: w, firmwareVersion: typeof r.firmware?.version === 'string' ? r.firmware.version : undefined };
}

function defaultConfig(): XiaozhiConfig {
  return {
    deviceId: randomDeviceId(), clientId: crypto.randomUUID(), otaUrl: process.env.XIAOZHI_OTA_URL || XZ_OTA_DEFAULT,
    settings: { autoRead: true, playback: 'cloud' },
  };
}

function loadConfig(): XiaozhiConfig {
  const file = configPath();
  try {
    if (fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const cfg: XiaozhiConfig = { ...defaultConfig(), ...raw, settings: { ...defaultConfig().settings, ...(raw.settings || {}) } };
      if (typeof cfg.deviceId !== 'string' || !/^[0-9a-f:]{17}$/i.test(cfg.deviceId) || typeof cfg.clientId !== 'string' || !cfg.clientId) throw new Error('config không hợp lệ');
      if (cfg.settings.playback !== 'cloud' && cfg.settings.playback !== 'piper') cfg.settings.playback = 'cloud';
      fs.chmodSync(file, 0o600);
      return cfg;
    }
  } catch (e) {
    console.warn('[xiaozhi] config lỗi, tạo config mới:', (e as Error).message);
    try { if (fs.existsSync(file)) fs.renameSync(file, file + '.bad-' + Date.now()); } catch { /* */ }
  }
  const cfg = defaultConfig();
  atomicWrite(file, JSON.stringify(cfg, null, 2));
  return cfg;
}

// ── Cloud WS client ───────────────────────────────────────────────────────────────────────────────────────────────

export interface AudioStreamHooks {
  onStt?: (text: string) => void;
  onSentence?: (text: string) => void;
  onTtsStart?: (sampleRate: number) => void;
  onTtsPacket?: (pkt: Buffer) => void;
  onTtsEnd?: () => void;
}
export interface CloudTurnTiming { sttMs?: number; ttsStartMs?: number; firstPacketMs?: number; ttsEndMs?: number; totalMs: number }
export interface XiaozhiCloudResult {
  userText: string; reply: string; ttsPackets: Buffer[]; ttsSampleRate: number; latencyMs: number; timing: CloudTurnTiming;
}
export interface CloudTurnHandle {
  sendPacket(pkt: Buffer): void;
  finish(): Promise<XiaozhiCloudResult>;
  cancel(): void;
}
interface WsTurn {
  resolve: (v: XiaozhiCloudResult) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  userText: string; sentences: string[]; ttsPackets: Buffer[]; ttsSampleRate: number;
  startedAt: number; bytes: number; hooks?: AudioStreamHooks; ttsStarted: boolean;
  sttAt?: number; ttsStartAt?: number; firstPacketAt?: number; ttsEndAt?: number;
}

export class XiaozhiCloudClient {
  private ws: WebSocket | null = null;
  private connecting: Promise<void> | null = null;
  private sessionId = '';
  private turn: WsTurn | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  constructor(private getCfg: () => XiaozhiConfig, private refreshToken: () => Promise<void>) { }

  private headers(cfg: XiaozhiConfig): Record<string, string> {
    let token = cfg.wsToken || '';
    if (token && !token.includes(' ')) token = 'Bearer ' + token;
    return {
      Authorization: token, 'Protocol-Version': '1',
      'Device-Id': cfg.deviceId, 'Client-Id': cfg.clientId,
    };
  }
  private clearIdle(): void { if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; } }
  private scheduleIdle(): void {
    this.clearIdle();
    this.idleTimer = setTimeout(() => { this.close(); }, 90_000);
    this.idleTimer.unref?.();
  }
  private send(obj: unknown): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
  }
  private handleJson(m: any): void {
    if (!m || typeof m !== 'object') return;
    if (typeof m.session_id === 'string') this.sessionId = m.session_id;
    if (m.type === 'mcp') {
      const p = m.payload;
      if (p && typeof p === 'object' && typeof p.method === 'string' && p.id !== undefined) {
        let result: unknown;
        if (p.method === 'initialize') {
          result = { protocolVersion: p.params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'dashboardos-xiaozhi', version: '1.0.0' } };
        } else if (p.method === 'tools/list') {
          result = { tools: [] };
        } else return;
        this.send({ session_id: this.sessionId, type: 'mcp', payload: { jsonrpc: '2.0', id: p.id, result } });
      }
      return;
    }
    const t = this.turn;
    if (!t) return;
    if (m.type === 'stt' && typeof m.text === 'string') {
      t.userText = cleanText(m.text);
      if (t.sttAt === undefined) t.sttAt = Date.now();
      try { t.hooks?.onStt?.(t.userText); } catch { /* */ }
    }
    else if (m.type === 'tts' && m.state === 'sentence_start' && typeof m.text === 'string') {
      const sent = cleanText(m.text);
      t.sentences.push(sent);
      try { if (sent) t.hooks?.onSentence?.(sent); } catch { /* */ }
    }
    else if (m.type === 'tts' && m.state === 'start') {
      if (t.ttsStartAt === undefined) t.ttsStartAt = Date.now();
      if (Number.isFinite(Number(m.sample_rate))) t.ttsSampleRate = Number(m.sample_rate) || 24000;
      if (!t.ttsStarted) { t.ttsStarted = true; try { t.hooks?.onTtsStart?.(t.ttsSampleRate); } catch { /* */ } }
    }
    else if (m.type === 'tts' && m.state === 'stop') {
      t.ttsEndAt = Date.now();
      try { t.hooks?.onTtsEnd?.(); } catch { /* */ }
      this.finishTurn();
    }
    else if ((m.type === 'alert' && m.status === 'ERROR') || m.type === 'error') {
      this.failTurn(new Error(cleanText(m.message || 'Xiaozhi cloud báo lỗi') || 'Xiaozhi cloud báo lỗi'));
    }
  }
  private finishTurn(): void {
    const t = this.turn;
    if (!t) return;
    this.turn = null; clearTimeout(t.timer);
    const reply = t.sentences.join(' ').replace(/\s+/g, ' ').trim();
    const now = Date.now();
    const timing: CloudTurnTiming = {
      totalMs: now - t.startedAt,
      ...(t.sttAt !== undefined ? { sttMs: t.sttAt - t.startedAt } : {}),
      ...(t.ttsStartAt !== undefined ? { ttsStartMs: t.ttsStartAt - t.startedAt } : {}),
      ...(t.firstPacketAt !== undefined ? { firstPacketMs: t.firstPacketAt - t.startedAt } : {}),
      ...(t.ttsEndAt !== undefined ? { ttsEndMs: t.ttsEndAt - t.startedAt } : {}),
    };
    t.resolve({ userText: t.userText, reply, ttsPackets: t.ttsPackets, ttsSampleRate: t.ttsSampleRate, latencyMs: now - t.startedAt, timing });
    this.scheduleIdle();
  }
  private failTurn(e: Error): void {
    const t = this.turn;
    if (!t) return;
    this.turn = null; clearTimeout(t.timer);
    t.reject(e);
  }
  private openOnce(cfg: XiaozhiConfig): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(cfg.wsUrl!, { headers: this.headers(cfg), handshakeTimeout: 12_000 });
      this.ws = ws;
      const timer = setTimeout(() => fail(new Error('Xiaozhi cloud không trả hello')), 12_000);
      const cleanup = () => { clearTimeout(timer); };
      const fail = (e: Error) => {
        if (settled) return; settled = true; cleanup();
        if (this.ws === ws) this.ws = null;
        try { ws.terminate(); } catch { /* */ }
        reject(e);
      };
      const ok = () => {
        if (settled) return; settled = true; cleanup();
        resolve();
      };
      ws.on('unexpected-response', (_req, res) => {
        const e = Object.assign(new Error(`Xiaozhi cloud HTTP ${res.statusCode}`), { status: res.statusCode, auth: res.statusCode === 401 || res.statusCode === 403 });
        res.resume();
        fail(e);
      });
      ws.on('open', () => {
        this.send({ type: 'hello', version: 1, features: { mcp: true, aec: false }, transport: 'websocket',
          audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } });
      });
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          const t = this.turn;
          if (t) {
            const b = Buffer.from(data as Buffer);
            if (t.firstPacketAt === undefined) t.firstPacketAt = Date.now();
            t.bytes += b.length;
            if (t.bytes <= 6 * 1024 * 1024) t.ttsPackets.push(b);
            try { t.hooks?.onTtsPacket?.(b); } catch { /* */ }
          }
          return;
        }
        let m: any;
        try { m = JSON.parse(data.toString()); } catch { return; }
        if (!settled && m?.type === 'hello') {
          if (typeof m.session_id === 'string') this.sessionId = m.session_id;
          ok();
        }
        this.handleJson(m);
      });
      ws.on('error', (e) => {
        if (!settled) { fail(e); return; }
        if (this.ws === ws) this.ws = null;
        this.failTurn(new Error(`Mất kết nối Xiaozhi cloud: ${e.message}`));
      });
      ws.on('close', () => {
        if (this.ws === ws) { this.ws = null; this.sessionId = ''; }
        if (!settled) { fail(new Error('Xiaozhi cloud đóng kết nối')); return; }
        this.failTurn(new Error('Xiaozhi cloud đóng kết nối'));
      });
    });
  }
  async ensureConnected(): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.sessionId) return;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const cfg = this.getCfg();
        if (!cfg.wsUrl || !cfg.wsToken) throw new Error('Chưa kích hoạt Xiaozhi cloud');
        try { await this.openOnce(cfg); return; }
        catch (e) {
          if ((e as any).auth && attempt < 2) { await this.refreshToken(); continue; }
          if (attempt < 2) { await new Promise((r) => setTimeout(r, 250 * (attempt + 1))); continue; }
          throw e;
        }
      }
    })().finally(() => { this.connecting = null; });
    return this.connecting;
  }
  /** Mo mot luot cloud dang stream: gui listen start, tra handle de day packet dan; finish() gui listen stop va cho ket qua. */
  async beginTurn(hooks?: AudioStreamHooks): Promise<CloudTurnHandle> {
    if (this.turn) throw Object.assign(new Error('Đang xử lý lượt trước'), { status: 409 });
    await this.ensureConnected();
    this.clearIdle();
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error('Chưa kết nối được Xiaozhi cloud');
    let started = false;
    const promise = new Promise<XiaozhiCloudResult>((resolve, reject) => {
      const t: WsTurn = {
        resolve, reject, userText: '', sentences: [], ttsPackets: [], ttsSampleRate: 24000,
        startedAt: Date.now(), bytes: 0, hooks, ttsStarted: false,
        timer: setTimeout(() => this.failTurn(new Error('Xiaozhi cloud trả lời quá thời gian')), 45_000),
      };
      this.turn = t;
      this.send({ session_id: this.sessionId, type: 'listen', state: 'start', mode: 'manual' });
      started = true;
    });
    if (!started) return Promise.reject(new Error('Không mở được lượt cloud'));
    return {
      sendPacket: (pkt: Buffer) => {
        if (!this.turn) return;
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) { this.failTurn(new Error('Mất kết nối Xiaozhi cloud')); return; }
        try { this.ws.send(pkt, { binary: true }); } catch (e) { this.failTurn(new Error('Mất kết nối Xiaozhi cloud: ' + (e as Error).message)); }
      },
      finish: () => {
        if (this.turn) this.send({ session_id: this.sessionId, type: 'listen', state: 'stop' });
        return promise;
      },
      cancel: () => { promise.catch(() => { /* handled by caller */ }); this.abort(); },
    };
  }
  async sendAudio(packets: Buffer[], hooks?: AudioStreamHooks): Promise<XiaozhiCloudResult> {
    const turn = await this.beginTurn(hooks);
    for (const pkt of packets) {
      if (!this.turn) break;
      turn.sendPacket(pkt);
    }
    return turn.finish();
  }
  abort(): void {
    if (this.turn) {
      this.send({ session_id: this.sessionId, type: 'abort', reason: 'wake_word_detected' });
      this.failTurn(Object.assign(new Error('Đã dừng'), { code: 'ABORTED' }));
    }
  }
  close(): void {
    this.clearIdle();
    if (this.turn) this.failTurn(new Error('Đã dừng'));
    const ws = this.ws; this.ws = null; this.sessionId = '';
    if (ws) { try { ws.close(1000, 'bye'); } catch { /* */ } }
  }
}

// ── Service ───────────────────────────────────────────────────────────────────────────────────────────────────────

let deviceOnlineFn: ((dev: string) => boolean) | null = null;
let deviceOnlineLoading = false;
function ensureDeviceOnlineHook(): void {
  if (deviceOnlineFn || deviceOnlineLoading) return;
  deviceOnlineLoading = true;
  import('./deviceManager.js')
    .then((m) => { deviceOnlineFn = (dev: string) => m.connectedScreens().some((s) => s.id === dev); })
    .catch(() => { /* test/khong co deviceManager */ })
    .finally(() => { deviceOnlineLoading = false; });
}

export class XiaozhiService {
  cfg: XiaozhiConfig;
  convs: XiaozhiTurn[] = [];
  busy = false;
  private lastError: string | null = null;
  private otaBusy: Promise<void> | null = null;
  private lastOtaAt = 0;
  private audio = new Map<string, { buf: Buffer; mime: string; exp: number }>();
  private live: HandsfreeSession | null = null;
  private client: XiaozhiCloudClient;
  private sseClients = new Set<SseClient>();
  private metricsLog: XiaozhiTurnMetric[] = [];
  private ssePing: NodeJS.Timeout;
  constructor() {
    this.cfg = loadConfig();
    try { const raw = JSON.parse(fs.readFileSync(convPath(), 'utf8')); if (Array.isArray(raw)) this.convs = raw.filter((x) => x && typeof x.id === 'string').slice(-100); } catch { /* chua co */ }
    this.client = new XiaozhiCloudClient(() => this.cfg, () => this.fetchOta());
    const t = setInterval(() => this.cleanupAudio(), 60_000); t.unref?.();
    const t2 = setInterval(() => { this.client.close(); }, 10 * 60_000); t2.unref?.();
    this.ssePing = setInterval(() => {
      for (const c of this.sseClients) { try { c.res.write(': ping\n\n'); } catch { this.sseClients.delete(c); } }
    }, 15_000); this.ssePing.unref?.();
  }
  subscribeEvents(req: http.IncomingMessage, res: http.ServerResponse, dev?: string): SseClient {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive', 'x-accel-buffering': 'no',
    });
    try { res.write(': connected\n\n'); } catch { /* */ }
    const c: SseClient = { res, dev };
    this.sseClients.add(c);
    const gone = () => { this.sseClients.delete(c); };
    req.on('close', gone); res.on('close', gone); res.on('error', gone);
    return c;
  }
  writeEvent(c: SseClient, event: string, data: unknown): void {
    try { c.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { this.sseClients.delete(c); }
  }
  emit(event: string, data: unknown): void {
    if (!this.sseClients.size) return;
    const line = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of this.sseClients) { try { c.res.write(line); } catch { this.sseClients.delete(c); } }
  }
  emitStatus(): void { this.emit('status', { busy: this.busy, live: this.live ? this.liveState() : null }); }
  private cloudEventHooks(source: 'p4' | 'phone', dev?: string, extra?: Partial<AudioStreamHooks>): AudioStreamHooks {
    return {
      onStt: (text) => { const t = cleanText(text); if (t) this.emit('stt', { text: t, source, dev }); },
      onSentence: (text) => { const t = cleanText(text); if (t) this.emit('sentence', { text: t, source, dev }); },
      ...extra,
    };
  }
  private recordMetric(m: XiaozhiTurnMetric): void {
    this.metricsLog.push(m);
    if (this.metricsLog.length > 100) this.metricsLog = this.metricsLog.slice(-100);
    this.emit('metrics', { last: m });
  }
  getMetrics(): { turns: XiaozhiTurnMetric[]; sseClients: number } {
    return { turns: this.metricsLog.slice(-50), sseClients: this.sseClients.size };
  }
  /** (30/12/2026) Man doi trang/thoat app xiaozhi -> dong handsfree neu dang mo (tranh 'cuoc goi ma'). */
  onDeviceUrl(dev: string, url: string): void {
    const l = this.live;
    if (l && l.dev === dev && !/xiaozhi\.html/i.test(url)) {
      console.log(`[xiaozhi] ${dev}: doi trang -> dong handsfree (${url.slice(0, 80)})`);
      this.stopHandsfree('url-changed');
    }
  }
  async warmup(): Promise<boolean> {
    try { await this.client.ensureConnected(); return true; } catch (e) { console.warn('[xiaozhi] warmup loi:', (e as Error).message); return false; }
  }
  hasLiveSession(): boolean { return !!this.live; }
  private saveCfg(): void { atomicWrite(configPath(), JSON.stringify(this.cfg, null, 2)); }
  private saveConvs(): void { atomicWrite(convPath(), JSON.stringify(this.convs.slice(-100))); }
  private cleanupAudio(): void {
    const now = Date.now();
    for (const [k, v] of this.audio) if (v.exp <= now) this.audio.delete(k);
  }
  private publicBase(): string {
    if (process.env.XIAOZHI_PUBLIC_BASE_URL) return process.env.XIAOZHI_PUBLIC_BASE_URL.replace(/\/$/, '');
    const nets = os.networkInterfaces();
    for (const name of Object.keys(nets)) {
      for (const a of nets[name] || []) {
        if (a.family === 'IPv4' && !a.internal && /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)) {
          return `http://${a.address}:${process.env.HEALTH_PORT || '18080'}`;
        }
      }
    }
    return `http://127.0.0.1:${process.env.HEALTH_PORT || '18080'}`;
  }
  async fetchOta(): Promise<void> {
    if (this.otaBusy) return this.otaBusy;
    const p = (async () => {
      try {
        const res = await fetch(this.cfg.otaUrl, { method: 'POST', headers: buildOtaHeaders(this.cfg), body: JSON.stringify(buildOtaBody(this.cfg)), signal: AbortSignal.timeout(20_000) });
        if (!res.ok) throw new Error(`Xiaozhi OTA HTTP ${res.status}`);
        const j = await res.json();
        const p = parseOtaResponse(j);
        if (p.websocket) {
          this.cfg.wsUrl = p.websocket.url; this.cfg.wsToken = p.websocket.token;
          this.cfg.activatedAt = Date.now(); this.cfg.activation = null;
        } else if (p.activation) {
          this.cfg.activation = { code: p.activation.code, ...(p.activation.message ? { message: p.activation.message } : {}), fetchedAt: Date.now() };
          this.cfg.wsUrl = undefined; this.cfg.wsToken = undefined;
        } else if (!this.cfg.wsToken) {
          throw new Error('Xiaozhi OTA không trả websocket/activation');
        }
        this.lastError = null; this.lastOtaAt = Date.now();
        this.saveCfg();
      } catch (e) {
        this.lastError = (e as Error).message || 'Lỗi Xiaozhi OTA';
        this.lastOtaAt = Date.now();
        throw e;
      } finally { this.otaBusy = null; }
    })();
    this.otaBusy = p;
    return p;
  }
  async refreshActivation(): Promise<void> { this.cfg.activation = null; await this.fetchOta(); }
  async checkActivation(): Promise<void> {
    if (!this.cfg.activation) await this.fetchOta();
    const url = this.cfg.otaUrl.replace(/\/?$/, '/') + 'activate';
    const res = await fetch(url, { method: 'POST', headers: buildOtaHeaders(this.cfg), body: '{}', signal: AbortSignal.timeout(20_000) });
    if (res.status === 200) { await this.fetchOta(); return; }
    if (res.status === 202) return; // cho nguoi dung nhap ma
    let txt = ''; try { txt = (await res.text()).slice(0, 300); } catch { /* */ }
    throw new Error(`Kích hoạt thất bại (HTTP ${res.status}${txt ? ': ' + txt : ''})`);
  }
  async getState(): Promise<XiaozhiStateView> {
    if (!this.cfg.wsToken) {
      // Chua co token & chua co ma: hoi OTA mot lan; neu dang co ma thi de nguoi dung bam kiem tra / refresh.
      if (!this.cfg.activation && !this.otaBusy && Date.now() - this.lastOtaAt > 4000) {
        await this.fetchOta().catch(() => { /* state error */ });
      }
    }
    let st: XiaozhiStateView['state'];
    if (this.cfg.wsToken) st = 'ready';
    else if (this.cfg.activation) st = 'need_activation';
    else if (this.otaBusy || (!this.lastError && !this.lastOtaAt)) st = 'loading';
    else st = 'error';
    return {
      state: st,
      ...(this.cfg.activation ? { activation: { code: this.cfg.activation.code, ...(this.cfg.activation.message ? { message: this.cfg.activation.message } : {}) } } : {}),
      hasToken: !!this.cfg.wsToken, busy: this.busy, settings: { ...this.cfg.settings },
      conversations: this.convs.slice(-30), ...(this.lastError && st === 'error' ? { error: this.lastError } : {}),
      ...(this.live ? { live: { active: true, status: this.live.status, ...(this.live.user ? { user: this.live.user } : {}), ...(this.live.reply ? { reply: this.live.reply } : {}), dev: this.live.dev } } : {}),
    };
  }
  async updateSettings(patch: any): Promise<XiaozhiSettings> {
    if (patch && typeof patch.autoRead === 'boolean') this.cfg.settings.autoRead = patch.autoRead;
    if (patch && (patch.playback === 'cloud' || patch.playback === 'piper')) this.cfg.settings.playback = patch.playback;
    this.saveCfg();
    this.emitStatus();
    return { ...this.cfg.settings };
  }
  clearConversations(): void { this.convs = []; this.saveConvs(); this.audio.clear(); this.emit('clear', {}); }
  getAudio(id: string): { buf: Buffer; mime: string } | null {
    if (!AUDIO_ID_RE.test(id)) return null;
    const a = this.audio.get(id);
    if (!a || a.exp <= Date.now()) { this.audio.delete(id); return null; }
    return { buf: a.buf, mime: a.mime };
  }
  private storeAudio(buf: Buffer): string {
    const id = crypto.randomBytes(16).toString('hex');
    this.audio.set(id, { buf, mime: 'audio/wav', exp: Date.now() + 5 * 60_000 });
    // gioi han so file tam
    if (this.audio.size > 30) { const oldest = [...this.audio.keys()].slice(0, this.audio.size - 30); for (const k of oldest) this.audio.delete(k); }
    return `/xz/audio/${id}`;
  }
  async processAudio(input: Buffer, source: 'p4' | 'phone', dev?: string, opts?: { awaitPlayback?: boolean; preEncodedPackets?: Buffer[]; metricSource?: 'p4' | 'phone' | 'handsfree'; phoneStream?: { write(frame: Buffer): boolean }; onTurn?: (t: { userText: string; reply: string; audioUrl?: string }) => void }): Promise<XiaozhiProcessResult> {
    if (this.busy) throw Object.assign(new Error('Đang xử lý lượt trước, thử lại sau ít giây.'), { status: 409 });
    if (!input || !input.length) throw Object.assign(new Error('Thiếu âm thanh.'), { status: 400 });
    if (input.length > MAX_AUDIO_BYTES) throw Object.assign(new Error('Âm thanh quá lớn.'), { status: 413 });
    if (source === 'p4') {
      const w = validateWav(input);
      if (!w.ok) throw Object.assign(new Error(w.error || 'WAV không hợp lệ.'), { status: 400 });
      if ((w.durationSec || 0) < 0.4) throw Object.assign(new Error('Ghi âm quá ngắn — giữ nút lâu hơn.'), { status: 400 });
      if ((w.durationSec || 0) > MAX_VOICE_SEC + 0.5) throw Object.assign(new Error('Ghi âm quá dài.'), { status: 400 });
      if (!wavHasSpeech(input)) throw Object.assign(new Error('Không nghe thấy giọng nói — thử nói gần mic hơn.'), { status: 400 });
    }
    this.busy = true;
    this.emitStatus();
    const tStart = Date.now();
    let pcmStream: PanelPcmStream | null = null;
    let phonePcm: PhonePcmStream | null = null;
    let savedMetric = false;
    let cloudTiming: CloudTurnTiming | undefined;
    let convIdForMetric = '';
    const record = (ok: boolean, latencyMs: number, extra?: { firstAudioMs?: number; error?: string }) => {
      if (savedMetric) return; savedMetric = true;
      const st = (pcmStream || phonePcm)?.stats();
      this.recordMetric({
        ts: Date.now(), id: convIdForMetric || crypto.randomBytes(4).toString('hex'), source: opts?.metricSource ?? source,
        ...(dev ? { dev } : {}), ok, latencyMs,
        ...(extra?.firstAudioMs !== undefined ? { firstAudioMs: extra.firstAudioMs } : {}),
        ...(st ? { audioMs: Math.round(st.framesSent * 20), stream: { framesSent: st.framesSent, fillFrames: st.fillFrames, gaps80: st.gaps80, underruns: st.underruns, startedAt: st.startedAt, finishedAt: st.finishedAt } } : {}),
        ...(cloudTiming ? { cloud: cloudTiming } : {}),
        ...(extra?.error ? { error: extra.error as string } : {}),
      });
    };
    try {
      if (!this.cfg.wsToken) throw Object.assign(new Error('Chưa kích hoạt Trợ lý Xiaozhi.'), { status: 400 });
      const frames = opts?.preEncodedPackets?.length
        ? { packets: opts.preEncodedPackets, sampleRate: 16000, frameDurationMs: 60 }
        : await transcodeToOpusFrames(input);
      const p4Stream = source === 'p4' && !!dev && this.cfg.settings.autoRead && this.cfg.settings.playback === 'cloud';
      const phoneStreamMode = source === 'phone' && !!opts?.phoneStream;
      const wantStream = p4Stream || phoneStreamMode;
      let decoder: OpusStreamDecoder | null = null;
      let streamErr = false;
      let firstAudioMs: number | undefined;
      const streamExtra: Partial<AudioStreamHooks> = wantStream ? {
        onTtsStart: (sr: number) => {
          try {
            if (phoneStreamMode) {
              const ps = new PhonePcmStream(opts!.phoneStream!.write, () => {
                if (firstAudioMs === undefined) firstAudioMs = Date.now() - tStart;
                this.emit('audio_start', { source: 'phone', firstAudioMs });
              });
              phonePcm = ps;
              void ps.done.then(() => this.emit('audio_end', { source: 'phone' }));
              decoder = new OpusStreamDecoder(sr || 24000, (pcm) => { ps.push(pcm); });
            } else {
              pcmStream = startPanelCloudPcm(dev!, () => {
                if (firstAudioMs === undefined) firstAudioMs = Date.now() - tStart;
                this.emit('audio_start', { source: 'p4', dev, firstAudioMs });
              });
              void pcmStream.done.then(() => this.emit('audio_end', { source: 'p4', dev }));
              const st = pcmStream;
              decoder = new OpusStreamDecoder(sr || 24000, (pcm) => { st.push(pcm); });
            }
          } catch (e) { streamErr = true; console.warn('[xiaozhi] stream TTS loi:', (e as Error).message); }
        },
        onTtsPacket: (pkt: Buffer) => {
          try { decoder?.push(pkt); } catch { streamErr = true; }
        },
        onTtsEnd: () => {
          const d = decoder, ps = pcmStream || (phonePcm as PhonePcmStream | null);
          if (!d) { ps?.end(); return; }
          void d.end().then(() => ps?.end()).catch(() => ps?.end());
        },
      } : {};
      const hooks = this.cloudEventHooks(source, dev, streamExtra);
      let out;
      try { out = await this.client.sendAudio(frames.packets, hooks); }
      catch (e) { try { (decoder as OpusStreamDecoder | null)?.cancel(); } catch { /* */ } if (p4Stream && dev) stopPanelCloudPcm(dev); try { (phonePcm as PhonePcmStream | null)?.stop(); } catch { /* */ } throw e; }
      cloudTiming = out.timing;
      const userText = cleanText(out.userText) || '(không nhận ra lời nói)';
      const reply = cleanText(out.reply) || 'Xiaozhi đã trả lời nhưng không có văn bản.';
      let audioUrl: string | undefined; let wavReply: Buffer | undefined;
      const streamedOk = wantStream && !streamErr && (phoneStreamMode ? !!phonePcm : !!pcmStream);
      if (!streamedOk && out.ttsPackets.length) {
        try { wavReply = await decodeOpusToWav(out.ttsPackets, out.ttsSampleRate || 24000); audioUrl = this.storeAudio(wavReply); }
        catch (e) { console.warn('[xiaozhi] decode TTS lỗi:', (e as Error).message); }
      }
      const convId = crypto.randomBytes(6).toString('hex');
      convIdForMetric = convId;
      const latencyMs = (streamedOk && firstAudioMs !== undefined) ? firstAudioMs : Date.now() - tStart;
      const conv: XiaozhiTurn = { id: convId, ts: Date.now(), user: userText, reply, latencyMs };
      this.convs.push(conv);
      this.convs = this.convs.slice(-100); this.saveConvs();
      this.emit('turn', { ...conv, source, ...(dev ? { dev } : {}), ...(audioUrl ? { audioUrl } : {}) });
      opts?.onTurn?.({ userText, reply, ...(audioUrl ? { audioUrl } : {}) });
      let spoken: 'cloud' | 'piper' | null = null;
      if (source === 'p4' && dev && this.cfg.settings.autoRead) {
        const ps = pcmStream as PanelPcmStream | null;
        if (this.cfg.settings.playback === 'cloud' && streamedOk && ps) {
          spoken = 'cloud';
          if (opts?.awaitPlayback) await ps.done;
        } else if (this.cfg.settings.playback === 'cloud' && wavReply) {
          const pcm = wavToPcm(wavReply);
          if (pcm.length) {
            const playP = playPanelCloudPcm(dev, pcm).catch(() => false);
            if (opts?.awaitPlayback) await playP; else void playP;
            spoken = 'cloud';
          } else if (await speakPanelFallback(dev, reply)) spoken = 'piper';
        } else if (await speakPanelFallback(dev, reply)) spoken = 'piper';
      } else if (phoneStreamMode) {
        if (streamedOk && phonePcm) {
          spoken = 'cloud';
          if (opts?.awaitPlayback) await (phonePcm as PhonePcmStream).done;
        } else if (wavReply) {
          const pcm = wavToPcm(wavReply);
          if (pcm.length) {
            const ps = new PhonePcmStream(opts!.phoneStream!.write, () => { if (firstAudioMs === undefined) firstAudioMs = Date.now() - tStart; });
            phonePcm = ps; spoken = 'cloud'; ps.push(pcm); ps.end();
            if (opts?.awaitPlayback) await ps.done;
          }
        }
      } else if (source === 'phone' && audioUrl) {
        this.emit('audio_ready', { source, ...(dev ? { dev } : {}), audioUrl });
      }
      this.lastError = null;
      record(true, latencyMs, { firstAudioMs });
      return { ok: true, userText, reply, convId, ...(audioUrl ? { audioUrl } : {}), spoken, latencyMs };
    } catch (e) {
      const aborted = (e as any)?.code === 'ABORTED';
      if (!aborted) {
        this.lastError = (e as Error).message || 'Lỗi Xiaozhi';
        this.emit('error', { source, ...(dev ? { dev } : {}), message: this.lastError });
      }
      try { (phonePcm as PhonePcmStream | null)?.stop(); } catch { /* */ }
      if (pcmStream) { try { (pcmStream as PanelPcmStream).stop(); } catch { /* */ } }
      record(false, Date.now() - tStart, { error: aborted ? 'ABORTED' : (this.lastError || 'Lỗi Xiaozhi') });
      throw e;
    } finally {
      this.busy = false;
      this.emitStatus();
    }
  }
  async abort(dev?: string): Promise<void> {
    const l = this.live && dev && this.live.dev === dev ? this.live : null;
    if (l) {
      if (l.speaking && !l.busy) { this.cancelStreamingTurn(l); this.client.abort(); return; }
      try { l.panelDecoder?.cancel(); } catch { /* */ }
      if (l.panelPcm) { try { l.panelPcm.stop(); } catch { /* */ } }
      stopPanelCloudPcm(l.dev);
      this.client.abort();
      return;
    }
    this.client.abort();
    if (dev) { stopPanelCloudPcm(dev); await stopPanelAudio(dev).catch(() => false); }
  }

  // ── GĐ5 Mức B: hội thoại không nút (Alo Bống → startCall mic stream → VAD → cloud → TTS → nghe tiếp) ──────────
  private liveState(): XiaozhiLiveView | undefined {
    const l = this.live; if (!l) return undefined;
    return { active: true, status: l.status, ...(l.user ? { user: l.user } : {}), ...(l.reply ? { reply: l.reply } : {}), dev: l.dev };
  }
  private stopSessionTimer(l: HandsfreeSession): void { clearInterval(l.timer); }
  startHandsfree(dev: string, source: HandsfreeSource = 'api'): boolean {
    if (!dev || !this.cfg.wsToken) return false;
    if (this.live) {
      if (this.live.dev === dev) return true;
      this.stopHandsfree('other-device');
    }
    if (isInCall(dev)) { console.warn(`[xiaozhi] ${dev}: dang trong cuoc goi, khong mo handsfree`); return false; }
    if (!startCall(dev)) return false;
    const l: HandsfreeSession = {
      dev, unsub: () => {}, timer: setInterval(() => {}, 1000), preRoll: [], utter: [],
      speechFrames: 0, silenceMs: 0, noiseDrms: 0, noiseRms: 0, voicedRun: 0, calibFrames: 0,
      speaking: false, busy: false, busySince: 0, lastVoiceAt: Date.now(), startedAt: Date.now(), status: 'listening',
      encoder: null, normalizer: null, opusPackets: [], opusSent: 0,
      cloudTurn: null, turnStarting: null, turnReady: false, turnCancelled: false, turnStartError: null, streamGen: 0,
      panelPcm: null, panelDecoder: null, streamErr: false, firstAudioMs: undefined, turnFinalizeAt: 0, turnStartedAt: 0,
    };
    clearInterval(l.timer);
    l.timer = setInterval(() => {
      if (this.live !== l) return;
      const now = Date.now();
      if (l.busy && l.busySince && now - l.busySince > 75_000) {
        console.warn(`[xiaozhi] ${dev}: watchdog handsfree (busy qua 75s) -> ket thuc`);
        this.stopHandsfree('watchdog'); return;
      }
      if (!l.busy && now - l.lastVoiceAt > 12_000) { this.stopHandsfree('idle'); return; }
      if (!l.busy && deviceOnlineFn && !deviceOnlineFn(dev)) { this.stopHandsfree('device-offline'); return; }
    }, 1000); l.timer.unref?.();
    l.unsub = onMicListener(dev, (pcm) => this.onHandsfreePcm(l, pcm));
    this.live = l;
    console.log(`[xiaozhi] ${dev}: handsfree bat dau (source=${source})`);
    setPanelVoicePriority(dev, 1);
    this.emitStatus();
    void this.warmup();
    ensureDeviceOnlineHook();
    return true;
  }
  /** (31/12/2026) Man mat WS/offline -> don sach handsfree + PCM TTS dang phat cua man do (goi tu index.ts ws close). */
  onDeviceDisconnected(dev: string): void {
    if (!dev) return;
    if (this.live?.dev === dev) this.stopHandsfree('device-offline');
    stopPanelCloudPcm(dev);
  }

  stopHandsfree(reason = 'stop'): void {
    const l = this.live; if (!l) return;
    this.live = null;
    clearInterval(l.timer);
    l.streamGen++;
    try { l.encoder?.close(); } catch { /* */ }
    l.encoder = null; l.normalizer = null; l.opusPackets = []; l.opusSent = 0;
    try { l.cloudTurn?.cancel(); } catch { /* */ }
    try { l.panelDecoder?.cancel(); } catch { /* */ }
    l.panelPcm = null; l.panelDecoder = null; l.cloudTurn = null; l.turnStarting = null;
    try { l.unsub(); } catch { /* */ }
    stopPanelCloudPcm(l.dev);
    this.client.abort();
    endCall(l.dev);
    setPanelVoicePriority(l.dev, 0);
    console.log(`[xiaozhi] ${l.dev}: handsfree ket thuc (${reason})`);
    this.emitStatus();
  }
  private resetEncoding(l: HandsfreeSession): void {
    try { l.encoder?.close(); } catch { /* */ }
    l.encoder = null; l.normalizer = null; l.opusPackets = []; l.opusSent = 0;
  }
  private resetStreamFields(l: HandsfreeSession): void {
    l.streamGen++;
    try { l.panelDecoder?.cancel(); } catch { /* */ }
    l.cloudTurn = null; l.turnStarting = null; l.turnReady = false; l.turnCancelled = false;
    l.turnStartError = null; l.panelPcm = null; l.panelDecoder = null; l.streamErr = false;
    l.firstAudioMs = undefined; l.opusSent = 0; l.turnFinalizeAt = 0; l.turnStartedAt = 0;
  }
  private flushUnsentOpus(l: HandsfreeSession): void {
    if (!l.turnReady || !l.cloudTurn) return;
    while (l.opusSent < l.opusPackets.length) {
      const pkt = l.opusPackets[l.opusSent++];
      l.cloudTurn.sendPacket(pkt);
    }
  }
  /** Chuan hoa + encode realtime 1 khung mic 20 ms, day ngay len cloud neu turn dang mo. */
  private encodeMicFrame(l: HandsfreeSession, frame: Buffer): void {
    if (!l.encoder || !l.normalizer) return;
    const norm = l.normalizer.process(frame);
    if (!norm.length) return;
    const pk = l.encoder.push(norm);
    if (pk.length) { l.opusPackets.push(...pk); this.flushUnsentOpus(l); }
  }
  /** Mo luot cloud ngay khi bat dau noi; packet Opus duoc day song song khi nguoi dung dang noi. */
  private startStreamingTurn(l: HandsfreeSession): void {
    if (l.turnStartedAt || l.turnStarting || l.cloudTurn) return;
    const gen = ++l.streamGen;
    l.turnStartedAt = Date.now();
    const wantStream = this.cfg.settings.autoRead && this.cfg.settings.playback === 'cloud';
    const hooks: AudioStreamHooks = {
      onStt: (text) => {
        const t = cleanText(text);
        if (!t) return;
        l.user = t;
        this.emit('stt', { text: t, source: 'p4', dev: l.dev });
        this.emitStatus();
      },
      onSentence: (text) => {
        const t = cleanText(text);
        if (!t) return;
        l.reply = l.reply ? (l.reply + ' ' + t) : t;
        this.emit('sentence', { text: t, source: 'p4', dev: l.dev });
        this.emitStatus();
      },
      onTtsStart: (sr: number) => {
        if (!wantStream || l.panelPcm || l.streamGen !== gen) return;
        try {
          l.status = 'replying'; this.emitStatus();
          const ps = startPanelCloudPcm(l.dev, () => {
            l.firstAudioMs = Date.now() - (l.turnFinalizeAt || l.turnStartedAt);
            this.emit('audio_start', { source: 'p4', dev: l.dev, firstAudioMs: l.firstAudioMs });
          });
          l.panelPcm = ps;
          void ps.done.then(() => this.emit('audio_end', { source: 'p4', dev: l.dev }));
          l.panelDecoder = new OpusStreamDecoder(sr || 24000, (pcm) => { ps.push(pcm); });
        } catch (e) { l.streamErr = true; console.warn('[xiaozhi] stream TTS loi:', (e as Error).message); }
      },
      onTtsPacket: (pkt: Buffer) => {
        if (!l.panelDecoder) return;
        try { l.panelDecoder.push(pkt); } catch { l.streamErr = true; }
      },
      onTtsEnd: () => {
        const d = l.panelDecoder, ps = l.panelPcm;
        if (!d) { ps?.end(); return; }
        void d.end().then(() => ps?.end()).catch(() => ps?.end());
      },
    };
    l.turnStarting = this.client.beginTurn(hooks).then((turn) => {
      if (this.live !== l || l.streamGen !== gen) { try { turn.cancel(); } catch { /* */ } return null; }
      l.turnStarting = null; l.cloudTurn = turn; l.turnReady = true;
      this.flushUnsentOpus(l);
      return turn;
    }).catch((e) => {
      if (l.streamGen === gen) { l.turnStarting = null; l.turnStartError = e as Error; }
      return null;
    });
  }
  private cancelStreamingTurn(l: HandsfreeSession): void {
    l.streamGen++;
    l.turnCancelled = true;
    const turn = l.cloudTurn;
    const starting = l.turnStarting;
    l.cloudTurn = null; l.turnStarting = null; l.turnReady = false;
    try { turn?.cancel(); } catch { /* */ }
    if (starting) void starting.then((t) => { try { t?.cancel(); } catch { /* */ } }).catch(() => { /* */ });
    try { l.panelDecoder?.cancel(); } catch { /* */ }
    if (l.panelPcm) { try { l.panelPcm.stop(); } catch { /* */ } }
    this.resetEncoding(l);
    l.preRoll = []; l.utter = []; l.speaking = false; l.silenceMs = 0; l.speechFrames = 0; l.voicedRun = 0;
    l.busy = false; l.busySince = 0; l.status = 'listening'; l.user = undefined; l.reply = undefined; l.firstAudioMs = undefined;
    l.streamErr = false; l.panelPcm = null; l.panelDecoder = null; l.turnStartError = null;
    l.turnStartedAt = 0; l.turnFinalizeAt = 0; l.opusSent = 0; l.opusPackets = [];
    if (this.live === l) this.emitStatus();
  }
  private onHandsfreePcm(l: HandsfreeSession, pcm: Buffer): void {
    if (this.live !== l || l.busy) return;
    if (!pcm?.length) return;
    // callBridge tra khung 20ms mono 16k (640 B); cat dung khung neu chunk la
    for (let off = 0; off + 2 <= pcm.length; off += 640) {
      const frame = pcm.subarray(off, Math.min(pcm.length, off + 640));
      if (frame.length < 2) continue;
      // Drms (dao ham) + RMS de tach tieng noi khoi nhieu phong; nguong theo NEN NHIEU cua phong (khong phu thuoc gain mic).
      let sum = 0, dsum = 0, prev = frame.readInt16LE(0), n = 1;
      for (let i = 2; i + 1 < frame.length; i += 2) {
        const v = frame.readInt16LE(i); sum += v * v; const d = v - prev; dsum += d * d; prev = v; n++;
      }
      const rms = n > 1 ? Math.sqrt(sum / (n - 1)) : 0;
      const drms = n > 1 ? Math.sqrt(dsum / (n - 1)) : 0;
      // 80 ms dau (4 khung) chi hoc nen phong (call mic vua bat sau 350 ms cho wake word) -> khong bat nham nhieu.
      if (l.calibFrames < 4) {
        l.calibFrames++;
        l.noiseDrms = l.noiseDrms ? l.noiseDrms * 0.9 + drms * 0.1 : drms;
        l.noiseRms = l.noiseRms ? l.noiseRms * 0.9 + rms * 0.1 : rms;
        l.preRoll.push(frame); if (l.preRoll.length > 15) l.preRoll.shift();
        continue;
      }
      const thr = Math.max(300, l.noiseDrms * 1.10);
      const voiced = l.speaking ? drms >= thr * 0.70 : drms >= thr;
      if (!l.speaking) {
        if (!voiced) {
          l.voicedRun = 0;
          l.noiseDrms = l.noiseDrms ? l.noiseDrms * 0.97 + drms * 0.03 : drms;
          l.noiseRms = l.noiseRms ? l.noiseRms * 0.97 + rms * 0.03 : rms;
        }
        l.preRoll.push(frame); if (l.preRoll.length > 15) l.preRoll.shift();
        if (voiced) {
          l.voicedRun++;
          if (l.voicedRun >= 2) { // 2 khung 20ms lien tiep la bat dau (nhay, khong bat nhieu phong)
            l.speaking = true; l.utter = l.preRoll.slice(); l.preRoll = []; l.voicedRun = 0;
            l.speechFrames = 2; l.silenceMs = 0; l.lastVoiceAt = Date.now();
            this.resetStreamFields(l);
            l.normalizer = new MicPcmNormalizer({ noiseRms: l.noiseRms });
            l.encoder = new PcmOpusEncoder({ sampleRate: 16000, frameMs: 60, bitrate: 24_000 });
            l.opusPackets = []; l.opusSent = 0;
            // Khong mo cloud turn ngay o 2 khung dau: doi du 4 khung co tieng (~80ms) de tranh mo turn tren
            // tieng dong/tieng ho nga. Van encode preRoll + cac khung tiep theo vao hang doi; khi du 4 khung
            // moi beginTurn va flush toan bo packet da co (streaming nhu cu).
            try { for (const f of l.utter) this.encodeMicFrame(l, f); } catch { this.resetEncoding(l); }
          }
        }
      } else {
        l.utter.push(frame);
        try { this.encodeMicFrame(l, frame); } catch { this.resetEncoding(l); }
        if (voiced) {
          l.speechFrames++; l.silenceMs = 0; l.lastVoiceAt = Date.now();
          if (!l.turnStartedAt && l.speechFrames >= 4) this.startStreamingTurn(l);
        } else l.silenceMs += 20;
        const durMs = Math.round(l.utter.length * 20);
        if (l.silenceMs >= 280) {
          if (l.speechFrames >= 4) this.finalizeUtterance(l);
          else this.cancelStreamingTurn(l); // tieng dong ngan <4 khung: huy, khong mo cloud turn/khong cho timeout
        } else if (durMs >= 15_000) this.finalizeUtterance(l);
      }
    }
  }
  private finalizeUtterance(l: HandsfreeSession): void {
    if (this.live !== l || l.busy) return;
    const raw = Buffer.concat(l.utter);
    l.utter = []; l.preRoll = []; l.speaking = false; l.silenceMs = 0; l.speechFrames = 0; l.voicedRun = 0;
    let opusPackets: Buffer[] = [];
    try {
      if (l.encoder) {
        const tail = l.encoder.flush();
        if (tail.length) l.opusPackets.push(...tail);
      }
      opusPackets = l.opusPackets.slice();
      this.flushUnsentOpus(l);
    } catch { opusPackets = l.opusPackets.slice(); }
    try { l.encoder?.close(); } catch { /* */ }
    l.encoder = null; l.normalizer = null;
    if (raw.length < 16000 * 2 * 0.5) { this.cancelStreamingTurn(l); return; }
    const wav = pcmToWav(raw, 16000, 1, 16);
    const turnFinalizeAt = Date.now();
    l.turnFinalizeAt = turnFinalizeAt;
    l.busy = true; l.busySince = turnFinalizeAt; l.status = 'thinking'; l.user = undefined; l.reply = undefined;
    this.emitStatus();
    const doneTurn = () => {
      if (this.live !== l) return;
      l.streamGen++;
      try { l.panelDecoder?.cancel(); } catch { /* */ }
      l.cloudTurn = null; l.turnStarting = null; l.turnReady = false; l.turnCancelled = false;
      l.turnStartError = null; l.panelPcm = null; l.panelDecoder = null; l.streamErr = false;
      l.firstAudioMs = undefined; l.opusSent = 0; l.turnFinalizeAt = 0; l.turnStartedAt = 0; l.opusPackets = [];
      l.preRoll = []; l.utter = []; l.speaking = false; l.silenceMs = 0; l.speechFrames = 0; l.voicedRun = 0;
      l.busy = false; l.busySince = 0; l.status = 'listening'; l.user = undefined; l.reply = undefined; l.lastVoiceAt = Date.now();
      setPanelVoicePriority(l.dev, 1);
      this.emitStatus();
    };
    void (async () => {
      let turn: CloudTurnHandle | null = l.cloudTurn;
      const starting = l.turnStarting;
      if (!turn && starting) { try { turn = await starting; } catch { turn = null; } }
      if (this.live !== l) { try { turn?.cancel(); } catch { /* */ } return; }
      if (!turn) {
        const err = l.turnStartError;
        this.resetStreamFields(l);
        if (err && ((err as any)?.code === 'ABORTED' || /Đã dừng/.test((err as Error)?.message || ''))) { doneTurn(); return; }
        // fallback: turn streaming loi truoc khi co ket qua -> dung duong processAudio day du
        try {
          await this.processAudio(wav, 'p4', l.dev, {
            awaitPlayback: true, metricSource: 'handsfree',
            ...(opusPackets.length ? { preEncodedPackets: opusPackets } : {}),
            onTurn: (t) => { if (this.live === l) { l.status = 'replying'; l.user = t.userText; l.reply = t.reply; this.emitStatus(); } },
          });
        } catch (e) {
          const aborted = (e as any)?.code === 'ABORTED';
          if (!aborted) console.warn(`[xiaozhi] handsfree fallback loi: ${(e as Error).message}`);
        }
        doneTurn();
        return;
      }
      this.flushUnsentOpus(l);
      let out;
      try { out = await turn.finish(); }
      catch (e) {
        if (this.live !== l) return;
        const aborted = (e as any)?.code === 'ABORTED' || /Đã dừng/.test((e as Error)?.message || '');
        if (!aborted) {
          this.lastError = (e as Error).message || 'Lỗi Xiaozhi';
          this.emit('error', { source: 'p4', dev: l.dev, message: this.lastError });
        }
        try { l.panelDecoder?.cancel(); } catch { /* */ }
        if (l.panelPcm) { try { l.panelPcm.stop(); } catch { /* */ } }
        this.recordMetric({
          ts: Date.now(), id: crypto.randomBytes(6).toString('hex'), source: 'handsfree', dev: l.dev,
          ok: false, latencyMs: Date.now() - turnFinalizeAt, ...(aborted ? { error: 'ABORTED' } : { error: this.lastError || 'Lỗi Xiaozhi' }),
        });
        doneTurn();
        if (!aborted) console.warn(`[xiaozhi] handsfree loi: ${(e as Error).message}`);
        return;
      }
      if (this.live !== l) return;
      const userText = cleanText(out.userText) || '(không nhận ra lời nói)';
      const reply = cleanText(out.reply) || 'Xiaozhi đã trả lời nhưng không có văn bản.';
      const streamedOk = !l.streamErr && !!l.panelPcm;
      let audioUrl: string | undefined; let wavReply: Buffer | undefined;
      if (!streamedOk && out.ttsPackets.length) {
        try { wavReply = await decodeOpusToWav(out.ttsPackets, out.ttsSampleRate || 24000); audioUrl = this.storeAudio(wavReply); }
        catch (e) { console.warn('[xiaozhi] decode TTS loi:', (e as Error).message); }
      }
      const convId = crypto.randomBytes(6).toString('hex');
      const latencyMs = l.firstAudioMs !== undefined ? l.firstAudioMs : Date.now() - turnFinalizeAt;
      const conv: XiaozhiTurn = { id: convId, ts: Date.now(), user: userText, reply, latencyMs };
      this.convs.push(conv); this.convs = this.convs.slice(-100); this.saveConvs();
      this.emit('turn', { ...conv, source: 'p4', dev: l.dev, ...(audioUrl ? { audioUrl } : {}) });
      l.status = 'replying'; l.user = userText; l.reply = reply; this.emitStatus();
      if (this.cfg.settings.autoRead) {
        if (this.cfg.settings.playback === 'cloud' && streamedOk && l.panelPcm) {
          await l.panelPcm.done;
        } else if (this.cfg.settings.playback === 'cloud' && wavReply) {
          const pcm = wavToPcm(wavReply);
          if (pcm.length) await playPanelCloudPcm(l.dev, pcm).catch(() => false);
          else await speakPanelFallback(l.dev, reply).catch(() => false);
        } else {
          await speakPanelFallback(l.dev, reply).catch(() => false);
        }
      }
      if (this.live !== l) return;
      const st = l.panelPcm ? l.panelPcm.stats() : undefined;
      this.recordMetric({
        ts: Date.now(), id: convId, source: 'handsfree', dev: l.dev, ok: true, latencyMs,
        ...(l.firstAudioMs !== undefined ? { firstAudioMs: l.firstAudioMs } : {}),
        ...(st ? { audioMs: Math.round(st.framesSent * 20), stream: { framesSent: st.framesSent, fillFrames: st.fillFrames, gaps80: st.gaps80, underruns: st.underruns, startedAt: st.startedAt, finishedAt: st.finishedAt } } : {}),
        ...(out.timing ? { cloud: out.timing } : {}),
      });
      this.lastError = null;
      doneTurn();
    })().catch((e) => {
      console.warn('[xiaozhi] handsfree streaming loi:', (e as Error)?.message || e);
      doneTurn();
    });
  }
  close(): void { this.stopHandsfree('close'); this.client.close(); }
}

let singleton: XiaozhiService | null = null;
export function getXiaozhiService(): XiaozhiService { if (!singleton) singleton = new XiaozhiService(); return singleton; }
/** Chi dung cho test/kiem tra — xoa singleton de doc config/du lieu moi. */
export function _resetXiaozhiServiceForTest(): void { if (singleton) { try { singleton.close(); } catch { /* */ } } singleton = null; }

// ── HTTP API ──────────────────────────────────────────────────────────────────────────────────────────────────────

function sendJson(res: http.ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}
function readBody(req: http.IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []; let size = 0, tooBig = false;
    req.on('error', () => reject(Object.assign(new Error('Yêu cầu bị ngắt'), { status: 400 })));
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) { tooBig = true; req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooBig) reject(Object.assign(new Error('Dữ liệu quá lớn'), { status: 413 }));
      else resolve(Buffer.concat(chunks));
    });
  });
}
async function readJson(req: http.IncomingMessage, max = 16_384): Promise<any> {
  const b = await readBody(req, max);
  if (!b.length) return {};
  try { return JSON.parse(b.toString('utf8')); } catch { throw Object.assign(new Error('JSON không hợp lệ'), { status: 400 }); }
}
function errStatus(e: unknown): number { return Number((e as any)?.status) || 500; }
function errMsg(e: unknown): string { return (e as Error)?.message || String(e); }

let micDiagDev = '';
/** true = da xu ly. /xz/* — guard local/ingress/LAN cung origin nhu chat.ts; /xz/audio cho phep thiet bi LAN lay file. */
export function handleXiaozhiApi(req: http.IncomingMessage, res: http.ServerResponse, url: URL): boolean {
  if (!url.pathname.startsWith('/xz/')) return false;
  const route = url.pathname.slice(4); // bo '/xz/'
  // Audio TTS cho P4/HA/ESPHome tai qua LAN (khong co browser Origin/Referer) — ID random 128-bit, TTL ngan.
  if (route.startsWith('audio/') && req.method === 'GET') {
    const ip = peerIp(req);
    if (!(isLoopback(req) || isIngress(req) || isLanIp(ip))) { sendJson(res, 403, { error: 'cam' }); return true; }
    const id = route.slice(6);
    const a = getXiaozhiService().getAudio(id);
    if (!a) { sendJson(res, 404, { error: 'khong co audio' }); return true; }
    res.writeHead(200, { 'content-type': a.mime, 'content-length': a.buf.length, 'cache-control': 'no-store' });
    res.end(a.buf);
    return true;
  }
  if (!isLocalBrowser(req)) { sendJson(res, 403, { error: 'Chỉ dùng được từ màn hình hoặc trang Dashboard trong nhà.' }); return true; }
  if (route === 'events' && req.method === 'GET') {
    const svc = getXiaozhiService();
    const dev = url.searchParams.get('dev') || undefined;
    const c = svc.subscribeEvents(req, res, dev);
    void svc.getState().then((st) => svc.writeEvent(c, 'snapshot', st)).catch(() => { /* */ });
    return true;
  }
  const opts = { method: req.method || 'GET' };
  (async () => {
    const svc = getXiaozhiService();
    const q = url.searchParams;
    if (route === 'state' && req.method === 'GET') return sendJson(res, 200, await svc.getState());
    if (route === 'metrics' && req.method === 'GET') return sendJson(res, 200, { ok: true, ...svc.getMetrics() });
    if (route === 'warmup' && req.method === 'POST') { const ok = await svc.warmup(); return sendJson(res, 200, { ok }); }
    if (route === 'activation' && req.method === 'POST') {
      const body = await readJson(req);
      if (body?.action === 'refresh') await svc.refreshActivation();
      else if (body?.action === 'check') await svc.checkActivation();
      else throw Object.assign(new Error('action phải là refresh hoặc check'), { status: 400 });
      return sendJson(res, 200, await svc.getState());
    }
    if (route === 'settings' && req.method === 'GET') return sendJson(res, 200, { ok: true, settings: svc.cfg.settings });
    if (route === 'settings' && req.method === 'POST') return sendJson(res, 200, { ok: true, settings: await svc.updateSettings(await readJson(req)) });
    if (route === 'clear' && req.method === 'POST') { svc.clearConversations(); return sendJson(res, 200, { ok: true }); }
    if (route === 'handsfree' && req.method === 'POST') {
      const body = await readJson(req).catch(() => ({}));
      const act = String(body?.action || '');
      const dev = String(body?.dev || q.get('dev') || '');
      if (act === 'start') {
        if (!DEV_RE.test(dev)) throw Object.assign(new Error('Thiếu dev hợp lệ'), { status: 400 });
        // (31/12/2026) Phan biet nguon mo phien: wake word (index hook), nut "Hoi thoai" tren trang xiaozhi.html (ui), hay API/script (api).
        const srcBody = String(body?.source || '');
        const ref = String(req.headers?.referer || req.headers?.origin || '');
        const source: HandsfreeSource = srcBody === 'ui' || /xiaozhi\.html/i.test(ref) ? 'ui' : 'api';
        if (!svc.startHandsfree(dev, source)) throw Object.assign(new Error('Không bật được hội thoại không nút (máy bận hoặc chưa kích hoạt).'), { status: 409 });
        return sendJson(res, 200, { ok: true });
      }
      if (act === 'stop') { svc.stopHandsfree('api'); return sendJson(res, 200, { ok: true }); }
      throw Object.assign(new Error('action phải là start hoặc stop'), { status: 400 });
    }
    if (route === 'abort' && req.method === 'POST') {
      const body = await readJson(req).catch(() => ({}));
      const dev = body?.dev ?? q.get('dev') ?? undefined;
      if (dev && !DEV_RE.test(String(dev))) throw Object.assign(new Error('dev sai'), { status: 400 });
      await svc.abort(dev ? String(dev) : undefined);
      return sendJson(res, 200, { ok: true });
    }
    if (route === 'voice' && req.method === 'POST') {
      const dev = q.get('dev') || '';
      const act = q.get('act') || '';
      if (!DEV_RE.test(dev)) throw Object.assign(new Error('Thiếu dev hợp lệ'), { status: 400 });
      if (act === 'start') {
        stopPanelCloudPcm(dev);
        void svc.warmup();
        const r = await camFetch('/mic/rec?on=1', 'POST', dev);
        if (r.code !== 200) throw Object.assign(new Error(r.code === 404 ? 'Màn hình chưa có micro.' : r.code === 409 ? 'Micro đang bận — thử lại.' : 'Không bật được micro.'), { status: r.code === 409 ? 409 : 502 });
        return sendJson(res, 200, { ok: true });
      }
      if (act === 'cancel') { await camFetch('/mic/rec?on=2', 'POST', dev).catch(() => null); return sendJson(res, 200, { ok: true }); }
      if (act === 'stop') {
        const r = await camFetch('/mic/rec?on=0', 'POST', dev);
        if (r.code !== 200) throw Object.assign(new Error('Không lấy được bản ghi âm.'), { status: 502 });
        const out = await svc.processAudio(r.body, 'p4', dev);
        return sendJson(res, 200, out);
      }
      throw Object.assign(new Error('act sai'), { status: 400 });
    }
    // (31/12/2026) CHAN DOAN TAM (se go truoc ban cuoi): phat PCM raw 16k mono xuong loa trai (VoiceFrame, khong
    // kich hoat announcement/call -> micro_wake_word van nghe) va test PanelPcmStream tren P4 that.
    if ((route === 'debug/play' || route === 'debug/stream') && req.method === 'POST') {
      const dev = q.get('dev') || '';
      if (!DEV_RE.test(dev)) throw Object.assign(new Error('Thiếu dev hợp lệ'), { status: 400 });
      const buf = await readBody(req, MAX_AUDIO_BYTES);
      if (!buf.length || (buf.length & 1)) throw Object.assign(new Error('PCM rỗng hoặc lẻ byte'), { status: 400 });
      const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
      if (route === 'debug/play') {
        let sent = 0;
        for (let i = 0; i < buf.length; i += 640) {
          if (sendRawPcmToPanel(dev, buf.subarray(i, Math.min(i + 640, buf.length)))) sent++;
          await sleepMs(20);
        }
        return sendJson(res, 200, { ok: true, frames: sent, bytes: buf.length });
      }
      const ps = startPanelCloudPcm(dev);
      const gapEvery = Math.max(0, parseInt(q.get('gapEvery') || '0', 10) || 0);
      const gapMs = Math.max(0, parseInt(q.get('gapMs') || '100', 10) || 100);
      let n = 0;
      for (let i = 0; i < buf.length; i += 1920) {
        ps.push(buf.subarray(i, Math.min(i + 1920, buf.length)));
        n++;
        await sleepMs(gapEvery > 0 && n % gapEvery === 0 ? gapMs : 60);
      }
      ps.end();
      await ps.done;
      return sendJson(res, 200, { ok: true, ...ps.stats() });
    }
    if (route === 'micdiag' && req.method === 'POST') {
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (/^(audio\/|application\/octet-stream)/.test(ct)) {
        if (svc.busy || svc.hasLiveSession()) throw Object.assign(new Error('Đang bận — thử lại sau ít giây.'), { status: 409 });
        const buf = await readBody(req, MAX_AUDIO_BYTES);
        const wav = /wav/.test(ct) ? buf : await audioToWav16k(buf);
        return sendJson(res, 200, { ok: true, diag: analyzeWav(wav) });
      }
      const body = await readJson(req).catch(() => ({}));
      const dev = String(body?.dev || q.get('dev') || '');
      if (!DEV_RE.test(dev)) throw Object.assign(new Error('Thiếu dev hợp lệ'), { status: 400 });
      if (svc.busy || svc.hasLiveSession() || isInCall(dev)) throw Object.assign(new Error('Đang bận — không kiểm tra micro lúc này.'), { status: 409 });
      const act = String(body?.action || '');
      if (act === 'start') {
        if (micDiagDev) throw Object.assign(new Error('Đang có một lần kiểm tra micro khác.'), { status: 409 });
        const r = await camFetch('/mic/rec?on=1', 'POST', dev);
        if (r.code !== 200) throw Object.assign(new Error(r.code === 404 ? 'Màn hình chưa có micro.' : 'Không bật được micro.'), { status: r.code === 409 ? 409 : 502 });
        micDiagDev = dev;
        try { setPanelVoicePriority(dev, 1); } catch { /* */ }
        return sendJson(res, 200, { ok: true });
      }
      if (act === 'stop') {
        const r = await camFetch('/mic/rec?on=0', 'POST', dev);
        micDiagDev = '';
        try { setPanelVoicePriority(dev, 0); } catch { /* */ }
        if (r.code !== 200) throw Object.assign(new Error('Không lấy được bản ghi âm.'), { status: 502 });
        return sendJson(res, 200, { ok: true, diag: analyzeWav(r.body) });
      }
      if (act === 'cancel') { await camFetch('/mic/rec?on=2', 'POST', dev).catch(() => null); micDiagDev = ''; try { setPanelVoicePriority(dev, 0); } catch { /* */ } return sendJson(res, 200, { ok: true }); }
      throw Object.assign(new Error('action phải là start, stop hoặc cancel'), { status: 400 });
    }
    if (route === 'webchat-stream' && req.method === 'POST') {
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (!/^(audio\/|application\/octet-stream)/.test(ct)) throw Object.assign(new Error('Cần gửi dữ liệu âm thanh (audio/*).'), { status: 415 });
      if (svc.busy) throw Object.assign(new Error('Đang xử lý lượt trước, thử lại sau ít giây.'), { status: 409 });
      const buf = await readBody(req, MAX_AUDIO_BYTES);
      res.writeHead(200, {
        'content-type': 'application/x-pcm; rate=16000', 'cache-control': 'no-store',
        'x-accel-buffering': 'no', 'content-encoding': 'identity',
      });
      let closed = false;
      res.on('close', () => { if (!res.writableEnded) { closed = true; void svc.abort(); } });
      try {
        await svc.processAudio(buf, 'phone', undefined, {
          awaitPlayback: true, metricSource: 'phone',
          phoneStream: {
            write: (frame: Buffer) => {
              if (closed || res.writableEnded) return false;
              try { res.write(frame); return true; } catch { closed = true; return false; }
            },
          },
        });
      } catch { /* processAudio da emit error SSE; dong stream */ }
      if (!res.writableEnded) { try { res.end(); } catch { /* */ } }
      return;
    }
    if (route === 'webchat' && req.method === 'POST') {
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (!/^(audio\/|application\/octet-stream)/.test(ct)) throw Object.assign(new Error('Cần gửi dữ liệu âm thanh (audio/*).'), { status: 415 });
      const buf = await readBody(req, MAX_AUDIO_BYTES);
      const out = await svc.processAudio(buf, 'phone');
      return sendJson(res, 200, out);
    }
    throw Object.assign(new Error('khong co'), { status: 404 });
  })().then(() => { /* da gui */ }).catch((e) => {
    const code = errStatus(e);
    if (!res.headersSent) {
      if ((e as any)?.code === 'ABORTED') sendJson(res, 200, { ok: true, aborted: true });
      else sendJson(res, code, { ok: false, error: errMsg(e), ...(code === 409 ? { busy: true } : {}) });
    } else { try { res.end(); } catch { /* */ } }
  });
  return true;
}
