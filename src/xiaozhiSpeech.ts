// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2026 minhquanghp86
// Licensed under the Apache License, Version 2.0 (see LICENSE).

// (30/12/2026) GĐ1 Xiaozhi cloud — phat audio tren loa cua CHINH man hinh (P4) qua Home Assistant.
// Uu tien media_player.play_media URL file WAV/FLAC do server phuc vu; neu that bai thi fallback Piper speakOnPanel.

import { callService, getRegistry, haReady } from './haSettings.js';
import { findDeviceByMac, macFromDeviceId } from './settingsModel.js';
import { speakOnPanel } from './todayData.js';
import { holdVoice, releaseVoice } from './audioOut.js';
import { framePacer, sendRawPcmToPanel, sendToSpeaker, setPanelVoicePriority } from './callBridge.js';
import { TtsPcmProcessor } from './xiaozhiTtsPcm.js';

/** Tim media_player cua man hinh ESPHome theo deviceId "esp32-<mac>" (giong speakOnPanel). */
export async function panelMediaPlayer(deviceId: string): Promise<string | null> {
  if (!haReady()) return null;
  const mac = macFromDeviceId(deviceId);
  if (!mac) return null;
  try {
    const reg = await getRegistry();
    const dev = findDeviceByMac(reg.devices, mac);
    if (!dev) return null;
    return reg.entities.find((e) => e.device_id === dev.id && e.entity_id.startsWith('media_player.') && !e.disabled_by)?.entity_id ?? null;
  } catch { return null; }
}

/** Phat URL audio tren loa P4 bang media_player.play_media. */
export async function playPanelAudio(deviceId: string, url: string, contentType = 'music'): Promise<boolean> {
  const mp = await panelMediaPlayer(deviceId);
  if (!mp) return false;
  try {
    return await callService({ domain: 'media_player', service: 'play_media', data: {
      entity_id: mp, media_content_id: url, media_content_type: contentType,
    } });
  } catch { return false; }
}

/** Dung audio dang phat tren loa P4. */
export async function stopPanelAudio(deviceId: string): Promise<boolean> {
  const mp = await panelMediaPlayer(deviceId);
  if (!mp) return false;
  try {
    return await callService({ domain: 'media_player', service: 'media_stop', data: { entity_id: mp } });
  } catch { return false; }
}

/** Fallback: doc text bang Piper/TTS cua HA (khong can file audio cloud). */
export async function speakPanelFallback(deviceId: string, text: string): Promise<boolean> {
  const err = await speakOnPanel(deviceId, text).catch(() => 'loi');
  return !err;
}


// ── Phat PCM cloud TTS qua loa P4 (streaming) ─────────────────────────────────────────────────────────────────────
// Khong dung media_player.play_media URL (ESPHome speaker 2026.12 bi ket state "playing" voi WAV/FLAC) va khong dung
// sendToSpeaker (co AGC/EQ/half-duplex + FramePacer maxQueueFrames=5 -> rop/giat khi stream). Gui raw stereo frame
// qua sendRawPcmToPanel voi nhip 20 ms tu canh: doi 256 ms prebuffer de chong underrun, khong bao gio bo khung.
const FRAME_BYTES = 640; // 20 ms mono 16 kHz 16-bit
const SILENCE_FRAME = Buffer.alloc(640);
const PREBUFFER_BYTES = 9600; // (31/12/2026) 3840 -> 9600 (~300 ms): chong giat/mat am khi cloud TTS/WS tre
// (31/12/2026) Xa 300 ms da gom san thanh MOT lo (15 khung) khi bat dau: P4 tu flush 200 ms vao chuoi loa va giu them
// ~100 ms trong ring buffer -> nuoc loa ~300 ms thay vi ~200 ms, hap thu cac khoang WiFi >80 ms (do P4 thay 11-20 lan
// >80 ms/30 s du server gui deu 20 ms). Khong tang do tre nghe: P4 bat dau phat ngay khi nhan lo, som hon ~180 ms.
const BURST_FRAMES = Math.floor(PREBUFFER_BYTES / FRAME_BYTES);

export class PanelPcmStream {
  private q = Buffer.alloc(0);
  // (31/12/2026) Giu khoang lang tu nhien giua cac menh de toi 600 ms (cloud TTS chen 360-480 ms): truoc day nen
  // ve 160 ms lam playback tieu thu nhanh hon nhip cloud gui -> queue rong giua cau -> chen 20 ms im lang (fill)
  // nghe nhu mat am/giat. Giu nguyen khoang lang tu nhien giup nhip phat khop nhip cloud, fill ~0.
  private proc = new TtsPcmProcessor({ maxPauseMs: 600 });
  private timer: NodeJS.Timeout | null = null;
  private started = false;
  private ending = false;
  private logged = false;
  private initialBurstDone = false;
  private waitMs = 0;
  private owedFrames = 0;
  private gapCounted = false;
  private nextAt = 0;
  private underruns = 0;
  private fillFrames = 0;
  private gaps80 = 0;
  private framesSent = 0;
  private startedAt = 0;
  private finishedAt = 0;
  private lastSentAt = 0;
  private aborted = false;
  stopped = false;
  done: Promise<void>;
  private resolveDone!: () => void;
  constructor(private dev: string, private onFirst?: () => void) {
    this.done = new Promise((res) => { this.resolveDone = res; });
    holdVoice(dev);
    setPanelVoicePriority(dev, 2);
  }
  push(pcm: Buffer): void {
    if (this.stopped || this.aborted || !pcm?.length) return;
    const out = this.proc.push(pcm);
    if (!out.length) return;
    this.enqueue(out);
  }
  private enqueue(pcm: Buffer): void {
    this.q = this.q.length ? Buffer.concat([this.q, pcm]) : Buffer.from(pcm);
    if (!this.started) { if (this.ending || this.q.length >= PREBUFFER_BYTES) this.startLoop(); }
    else if (!this.timer) { this.schedule(Math.max(0, this.nextAt - Date.now())); }
  }
  end(): void {
    if (this.stopped) return;
    const tail = this.proc.end();
    if (tail.length) this.enqueue(tail);
    this.ending = true;
    if (!this.started) this.startLoop();
  }
  private startLoop(): void {
    if (this.stopped || this.started || !this.q.length && !this.ending) return;
    this.started = true;
    this.startedAt = Date.now();
    this.nextAt = Date.now();
    this.schedule(0);
  }
  private schedule(ms: number): void {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.tick(); }, Math.max(0, ms));
  }
  private tick(): void {
    if (this.stopped || this.aborted) return;
    const nowStart = Date.now();
    if (this.lastSentAt && nowStart - this.lastSentAt > 80 && !this.gapCounted) { this.gaps80++; this.gapCounted = true; }
    // (31/12/2026) Lo dau: xa toi da BURST_FRAMES (300 ms) ngay mot luc de do day bo dem loa P4 (~300 ms).
    if (!this.initialBurstDone) {
      this.initialBurstDone = true;
      let n = 0;
      while (n < BURST_FRAMES && this.q.length >= FRAME_BYTES && !this.stopped && !this.aborted) {
        const f = this.q.subarray(0, FRAME_BYTES);
        this.q = this.q.subarray(FRAME_BYTES);
        if (!sendRawPcmToPanel(this.dev, f)) {
          this.q = this.q.length ? Buffer.concat([f, this.q]) : Buffer.from(f);
          this.initialBurstDone = false;
          this.nextAt = Date.now() + 20;
          this.schedule(20);
          return;
        }
        this.framesSent++;
        n++;
        if (!this.logged) { this.logged = true; console.log(`[xiaozhi] pcm stream phat ${this.dev}`); try { this.onFirst?.(); } catch { /* */ } }
      }
      if (this.ending && this.q.length < FRAME_BYTES) { this.flushTail(); this.finish(); return; }
      this.lastSentAt = Date.now();
      this.nextAt = Date.now() + 20;
      this.schedule(20);
      return;
    }
    // (31/12/2026) Khong chen im lang ngay khi cloud chua gui kip PCM: P4 dang co ~300 ms dem (lo dau).
    // Cho toi da 200 ms (P4 phat tu dem), khi PCM den thi bu them toi da 4 khung de lap lai dem; chi gui
    // khung im lang neu doi qua 200 ms (tranh P4 hut ring buffer). Giam fill tu 7-16 khung/luot ve ~0-1.
    if (this.q.length < FRAME_BYTES) {
      if (this.ending) { this.flushTail(); this.finish(); return; }
      if (this.waitMs < 200) {
        this.waitMs += 20;
        // No 1 khung cho moi 20 ms P4 phai phat tu dem; khi PCM den se gui bu du so khung no
        // (toi da 10 khung = 200 ms) de dua muc dem P4 ve ~300 ms thay vi tut dan.
        this.owedFrames = Math.min(10, this.owedFrames + 1);
        this.nextAt = Date.now() + 20;
        this.schedule(20);
        return;
      }
      this.fillFrames++;
      if (!sendRawPcmToPanel(this.dev, SILENCE_FRAME)) {
        this.nextAt = Date.now() + 20;
        this.schedule(20);
        return;
      }
      this.lastSentAt = Date.now();
      this.gapCounted = false;
      this.waitMs = 0;
      this.owedFrames = 0;
      this.nextAt = Date.now() + 20;
      this.schedule(20);
      return;
    }
    this.waitMs = 0;
    const want = 1 + this.owedFrames;
    this.owedFrames = 0;
    let sent = 0;
    while (sent < want && this.q.length >= FRAME_BYTES && !this.stopped && !this.aborted) {
      const f = this.q.subarray(0, FRAME_BYTES);
      this.q = this.q.subarray(FRAME_BYTES);
      if (!sendRawPcmToPanel(this.dev, f)) {
        this.q = this.q.length ? Buffer.concat([f, this.q]) : Buffer.from(f);
        this.owedFrames = want - sent;
        this.nextAt = Date.now() + 20;
        this.schedule(20);
        return;
      }
      this.framesSent++;
      sent++;
      if (!this.logged) { this.logged = true; console.log(`[xiaozhi] pcm stream phat ${this.dev}`); try { this.onFirst?.(); } catch { /* */ } }
    }
    if (sent < want) this.owedFrames = want - sent;
    if (this.ending && this.q.length < FRAME_BYTES) { this.flushTail(); this.finish(); return; }
    this.lastSentAt = Date.now();
    this.gapCounted = false;
    this.nextAt = Date.now() + 20;
    this.schedule(20);
  }
  private flushTail(): void {
    if (this.q.length < 2) { this.q = Buffer.alloc(0); return; }
    let tail = this.q.length & 1 ? this.q.subarray(0, this.q.length - 1) : this.q;
    this.q = Buffer.alloc(0);
    // gui not phan du (khong day 640 B; sendRawPcmToPanel tu doi stereo theo do dai)
    try { sendRawPcmToPanel(this.dev, tail); } catch { /* */ }
  }
  stats(): { framesSent: number; fillFrames: number; gaps80: number; underruns: number; startedAt: number; finishedAt: number; done: boolean } {
    return { framesSent: this.framesSent, fillFrames: this.fillFrames, gaps80: this.gaps80, underruns: this.underruns, startedAt: this.startedAt, finishedAt: this.finishedAt, done: this.stopped };
  }
  stop(): void { this.aborted = true; this.finish(); }
  private finish(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.finishedAt = Date.now();
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.q = Buffer.alloc(0);
    try { framePacer.reset(this.dev); } catch { /* */ }
    if (panelPcm.get(this.dev) === this) panelPcm.delete(this.dev);
    setPanelVoicePriority(this.dev, 0);
    releaseVoice(this.dev);
    if (this.logged) console.log(`[xiaozhi] pcm stream xong ${this.dev} (underrun=${this.underruns} fill=${this.fillFrames} stall80=${this.gaps80})`);
    this.resolveDone();
  }
}

const panelPcm = new Map<string, PanelPcmStream>();
export function isPanelCloudPlaying(dev: string): boolean { return panelPcm.has(dev); }
export function stopPanelCloudPcm(dev: string): void {
  const s = panelPcm.get(dev);
  if (s) { s.stop(); panelPcm.delete(dev); }
  try { framePacer.reset(dev); } catch { /* */ }
}
/** Tao stream phat PCM cloud moi cho P4 (goi stopPanelCloudPcm truoc neu can). */
export function startPanelCloudPcm(dev: string, onFirst?: () => void): PanelPcmStream {
  stopPanelCloudPcm(dev);
  const st = new PanelPcmStream(dev, onFirst);
  panelPcm.set(dev, st);
  return st;
}
/** Phat tron bo PCM da decode (fallback / duong cu); tra khi phat xong hoac bi dung. */
export async function playPanelCloudPcm(dev: string, pcm: Buffer): Promise<boolean> {
  if (!dev || !pcm || pcm.length < 2) return false;
  const st = startPanelCloudPcm(dev);
  st.push(pcm); st.end();
  await st.done;
  return !st.stopped;
}

/** Stream PCM 16 kHz mono cho dien thoai qua HTTP chunked (cung TtsPcmProcessor + nhip 20 ms + filler nhu P4). */
export class PhonePcmStream {
  private q = Buffer.alloc(0);
  private proc = new TtsPcmProcessor({ maxPauseMs: 600 });
  private timer: NodeJS.Timeout | null = null;
  private started = false;
  private ending = false;
  private logged = false;
  private nextAt = 0;
  private fillFrames = 0;
  private gaps80 = 0;
  private framesSent = 0;
  private startedAt = 0;
  private finishedAt = 0;
  private lastSentAt = 0;
  private stopFlag = false;
  stopped = false;
  done: Promise<void>;
  private resolveDone!: () => void;
  constructor(private write: (frame: Buffer) => boolean, private onFirst?: () => void) {
    this.done = new Promise((res) => { this.resolveDone = res; });
  }
  push(pcm: Buffer): void {
    if (this.stopped || !pcm?.length) return;
    const out = this.proc.push(pcm);
    if (!out.length) return;
    this.enqueue(out);
  }
  private enqueue(pcm: Buffer): void {
    this.q = this.q.length ? Buffer.concat([this.q, pcm]) : Buffer.from(pcm);
    if (!this.started) { if (this.ending || this.q.length >= PREBUFFER_BYTES) this.startLoop(); }
    else if (!this.timer) this.schedule(Math.max(0, this.nextAt - Date.now()));
  }
  end(): void {
    if (this.stopped) return;
    const tail = this.proc.end();
    if (tail.length) this.enqueue(tail);
    this.ending = true;
    if (!this.started) this.startLoop();
  }
  private startLoop(): void {
    if (this.stopped || this.started || (!this.q.length && !this.ending)) return;
    this.started = true; this.startedAt = Date.now(); this.nextAt = Date.now();
    this.schedule(0);
  }
  private schedule(ms: number): void {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.tick(); }, Math.max(0, ms));
  }
  private tick(): void {
    if (this.stopped) return;
    const nowStart = Date.now();
    if (this.lastSentAt && nowStart - this.lastSentAt > 80) this.gaps80++;
    for (let burst = 0; burst <= 10; burst++) {
      if (this.stopped) return;
      let frame: Buffer;
      if (this.q.length < FRAME_BYTES) {
        if (this.ending) { this.flushTail(); this.finish(); return; }
        this.fillFrames++; frame = SILENCE_FRAME;
      } else {
        frame = Buffer.from(this.q.subarray(0, FRAME_BYTES));
        this.q = this.q.subarray(FRAME_BYTES);
      }
      if (!this.write(frame)) {
        if (this.q.length < FRAME_BYTES && frame !== SILENCE_FRAME) { /* khong requeue frame im lang */ }
        if (frame !== SILENCE_FRAME) this.q = this.q.length ? Buffer.concat([frame, this.q]) : Buffer.from(frame);
        this.nextAt = Date.now() + 20; this.schedule(20); return;
      }
      if (frame !== SILENCE_FRAME) {
        this.framesSent++;
        if (!this.logged) { this.logged = true; try { this.onFirst?.(); } catch { /* */ } }
      }
      const now = Date.now(); this.lastSentAt = now; this.nextAt += 20;
      if (this.nextAt > now) { this.schedule(this.nextAt - now); return; }
    }
    const now = Date.now();
    if (this.nextAt < now - 200) this.nextAt = now;
    this.schedule(Math.max(0, this.nextAt - now));
  }
  private flushTail(): void {
    if (this.q.length < 2) { this.q = Buffer.alloc(0); return; }
    const tail = this.q.length & 1 ? this.q.subarray(0, this.q.length - 1) : this.q;
    this.q = Buffer.alloc(0);
    try { this.write(tail); } catch { /* */ }
  }
  stop(): void { this.finish(); }
  private finish(): void {
    if (this.stopped) return;
    this.stopped = true; this.finishedAt = Date.now();
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.q = Buffer.alloc(0);
    this.resolveDone();
  }
  stats() {
    return { framesSent: this.framesSent, fillFrames: this.fillFrames, gaps80: this.gaps80, underruns: 0, startedAt: this.startedAt, finishedAt: this.finishedAt, done: this.stopped };
  }
}
