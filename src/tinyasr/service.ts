// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2026 minhquanghp86
// Licensed under the Apache License, Version 2.0 (see LICENSE).

// (31/12/2026) Wyoming ASR server (TCP) cho Home Assistant Assist / P4 voice_assistant.
//
// Luong HA (components/wyoming/stt.py): mo TCP -> gui `transcribe` {language} -> `audio-start` -> nhieu
// `audio-chunk` (PCM 16 kHz mono 16-bit) -> `audio-stop` -> cho `transcript` {text}. Server gom audio, goi tinyasr
// file mode mot lan, tra text. Loi -> event `error` {text, code}; khong bao gio crash tien trinh.

import net from 'node:net';
import { performance } from 'node:perf_hooks';
import {
  audioFormatFromEvent, buildAsrInfoEvent, encodeWyomingEvent, WyomingParser,
  type WyomingEvent, type WyomingInfoOptions,
} from './protocol.js';
import { decodePcmToFloat32, type PcmFormat } from './engine.js';

export interface TinyAsrLike {
  transcribe(pcm: Float32Array, opts: { language?: string; beam?: number }): {
    text: string;
    language?: string;
    audioSec: number;
    engineMs: number;
    rtf: number;
  };
}

export interface TinyAsrServerStats {
  startedAt: number;
  connections: number;
  activeConnections: number;
  requests: number;
  ok: number;
  errors: number;
  empty: number;
  lastMs: number;
  lastEngineMs: number;
  lastAudioSec: number;
  lastRtf: number;
  totalAudioSec: number;
  totalEngineMs: number;
  bytesIn: number;
  bytesOut: number;
}

export interface TinyAsrServerOptions {
  host?: string;
  port?: number;
  engine: TinyAsrLike;
  beam?: number;
  maxAudioSec?: number;
  info?: WyomingInfoOptions;
  log?: (line: string) => void;
}

interface ConnState {
  parser: WyomingParser;
  format: PcmFormat;
  chunks: Buffer[];
  bytes: number;
  oversize: boolean;
  language?: string;
  transcribePending: boolean;
}

export class TinyAsrWyomingServer {
  readonly stats: TinyAsrServerStats;
  private server: net.Server | null = null;
  private readonly log: (line: string) => void;
  private readonly maxAudioSec: number;
  private readonly infoEvent: WyomingEvent;
  private readonly beam?: number;

  constructor(private readonly opts: TinyAsrServerOptions) {
    this.log = opts.log ?? ((s) => console.log(s));
    this.beam = opts.beam;
    this.maxAudioSec = Math.max(1, opts.maxAudioSec ?? 60);
    this.infoEvent = buildAsrInfoEvent(opts.info);
    this.stats = {
      startedAt: Date.now(), connections: 0, activeConnections: 0, requests: 0, ok: 0, errors: 0, empty: 0,
      lastMs: 0, lastEngineMs: 0, lastAudioSec: 0, lastRtf: 0, totalAudioSec: 0, totalEngineMs: 0,
      bytesIn: 0, bytesOut: 0,
    };
  }

  get address(): net.AddressInfo | null {
    const a = this.server?.address();
    return a && typeof a === 'object' ? a : null;
  }

  listen(): Promise<net.AddressInfo> {
    const host = this.opts.host ?? '127.0.0.1';
    const port = this.opts.port ?? 10300;
    return new Promise((resolve, reject) => {
      const srv = net.createServer((sock) => this.handleConnection(sock));
      srv.on('error', reject);
      srv.listen(port, host, () => {
        srv.removeListener('error', reject);
        srv.on('error', (e) => this.log(`[tinyasr] loi server TCP: ${e.message}`));
        this.server = srv;
        const addr = srv.address();
        resolve(addr as net.AddressInfo);
      });
    });
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.server) { resolve(); return; }
      const s = this.server;
      this.server = null;
      s.close(() => resolve());
    });
  }

  private handleConnection(sock: net.Socket): void {
    this.stats.connections++;
    this.stats.activeConnections++;
    const st: ConnState = {
      parser: new WyomingParser(),
      format: { rate: 16000, width: 2, channels: 1 },
      chunks: [],
      bytes: 0,
      oversize: false,
      transcribePending: false,
    };
    const resetAudio = (format: PcmFormat, language?: string) => {
      st.format = format;
      st.chunks = [];
      st.bytes = 0;
      st.oversize = false;
      st.language = language ?? st.language;
    };
    const send = (ev: WyomingEvent) => {
      if (sock.destroyed) return;
      try {
        const buf = encodeWyomingEvent(ev);
        this.stats.bytesOut += buf.length;
        sock.write(buf);
      } catch (e) {
        this.log(`[tinyasr] gui event ${ev.type} loi: ${(e as Error).message}`);
      }
    };
    const sendError = (text: string, code: string) => send({ type: 'error', data: { text, code } });

    sock.setNoDelay(true);
    sock.on('error', (e) => {
      if ((e as NodeJS.ErrnoException).code !== 'ECONNRESET') this.log(`[tinyasr] ket noi loi: ${e.message}`);
    });
    sock.on('close', () => {
      this.stats.activeConnections = Math.max(0, this.stats.activeConnections - 1);
    });

    sock.on('data', (chunk: Buffer) => {
      this.stats.bytesIn += chunk.length;
      let events: WyomingEvent[];
      try {
        events = st.parser.push(chunk);
      } catch (e) {
        this.log(`[tinyasr] goi Wyoming hong: ${(e as Error).message}`);
        sendError('goi Wyoming khong hop le', 'bad_protocol');
        sock.destroy();
        return;
      }
      for (const ev of events) {
        try {
          switch (ev.type) {
            case 'describe':
              send(this.infoEvent);
              break;
            case 'ping':
              send({ type: 'pong', data: ev.data });
              break;
            case 'select-program':
              // Chi co 1 ASR program -> khong lam gi; info da quang ba ten do.
              break;
            case 'transcribe': {
              const lang = typeof ev.data.language === 'string' ? ev.data.language : undefined;
              resetAudio({ rate: 16000, width: 2, channels: 1 }, lang);
              st.transcribePending = true;
              break;
            }
            case 'audio-start': {
              const format = audioFormatFromEvent(ev, st.format);
              resetAudio(format, st.language);
              break;
            }
            case 'audio-chunk': {
              if (!st.transcribePending && st.chunks.length === 0 && st.bytes === 0) {
                // Vai client nhay thang audio-chunk khong gui transcribe/audio-start.
                st.transcribePending = true;
              }
              if (ev.payload && ev.payload.length) {
                const format = audioFormatFromEvent(ev, st.format);
                st.format = format;
                st.bytes += ev.payload.length;
                const maxBytes = this.maxAudioSec * st.format.rate * st.format.width * st.format.channels;
                if (st.bytes > maxBytes) {
                  st.oversize = true;
                  st.chunks = [];
                } else if (!st.oversize) {
                  st.chunks.push(ev.payload);
                }
              }
              break;
            }
            case 'audio-stop': {
              this.finishTranscription(st, resetAudio, send, sendError);
              break;
            }
            default:
              // Event khong ho tro (vd synthesize): bo qua de khong ngat ket noi cua client khac.
              break;
          }
        } catch (e) {
          this.stats.errors++;
          const msg = e instanceof Error ? e.message : String(e);
          this.log(`[tinyasr] loi xu ly ${ev.type}: ${msg}`);
          sendError(msg, 'internal_error');
        }
      }
    });
  }

  private finishTranscription(
    st: ConnState,
    resetAudio: (format: PcmFormat, language?: string) => void,
    send: (ev: WyomingEvent) => void,
    sendError: (text: string, code: string) => void,
  ): void {
    const chunks = st.chunks;
    const format = st.format;
    const oversize = st.oversize;
    const language = st.language;
    st.transcribePending = false;
    resetAudio({ rate: 16000, width: 2, channels: 1 }, language);

    if (oversize) {
      this.stats.errors++;
      this.log('[tinyasr] audio vuot gioi han, bo qua');
      sendError('am thanh qua dai', 'audio_too_long');
      return;
    }
    this.stats.requests++;
    const t0 = performance.now();
    if (!chunks.length) {
      this.stats.empty++;
      this.stats.lastMs = Math.round(performance.now() - t0);
      send({ type: 'transcript', data: { text: '' } });
      return;
    }
    let pcm: Float32Array;
    try {
      pcm = decodePcmToFloat32(chunks, format);
    } catch (e) {
      this.stats.errors++;
      const msg = e instanceof Error ? e.message : String(e);
      this.log(`[tinyasr] am thanh khong hop le: ${msg}`);
      sendError(msg, 'invalid_audio');
      return;
    }
    if (pcm.length < 160) { // < 10 ms: coi nhu rong
      this.stats.empty++;
      this.stats.lastMs = Math.round(performance.now() - t0);
      send({ type: 'transcript', data: { text: '' } });
      return;
    }
    try {
      const r = this.opts.engine.transcribe(pcm, { language, beam: this.beam });
      const ms = Math.round(performance.now() - t0);
      this.stats.ok++;
      this.stats.lastMs = ms;
      this.stats.lastEngineMs = r.engineMs;
      this.stats.lastAudioSec = Number(r.audioSec.toFixed(2));
      this.stats.lastRtf = r.rtf;
      this.stats.totalAudioSec = Number((this.stats.totalAudioSec + r.audioSec).toFixed(2));
      this.stats.totalEngineMs += r.engineMs;
      this.log(`[tinyasr] transcribe ok lang=${r.language ?? language ?? 'vi'} audio=${r.audioSec.toFixed(2)}s engine=${r.engineMs}ms rtf=${r.rtf} chars=${r.text.length}`);
      send({ type: 'transcript', data: { text: r.text } });
    } catch (e) {
      this.stats.errors++;
      const msg = e instanceof Error ? e.message : String(e);
      this.log(`[tinyasr] transcribe loi: ${msg}`);
      sendError(`khong nhan dang duoc: ${msg}`, 'transcription_failed');
    }
  }
}

export function rssMB(): number { return Math.round(process.memoryUsage().rss / 1048576); }
