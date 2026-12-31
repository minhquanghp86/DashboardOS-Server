// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2026 minhquanghp86
// Licensed under the Apache License, Version 2.0 (see LICENSE).

// (31/12/2026) Giao thuc Wyoming (TCP JSONL + data JSON + payload nhi phan) — phan giao thuc thuan, khong mo mang.
//
// Dinh dang moi event (giong wyoming Python):
//   <header JSON>\n [<data JSON (data_length byte)>] [<payload (payload_length byte)>]
// Header: {"type":"audio-chunk","data_length":...,"payload_length":...,"version":"..."} — mot so client cu dat
// thang `data` trong header; parser doc ca hai kieu.

export const WYOMING_VERSION = '1.8.2';
export const MAX_HEADER_BYTES = 65536;

export interface WyomingEvent {
  type: string;
  data: Record<string, unknown>;
  payload?: Buffer;
}

export interface WyomingInfoOptions {
  name?: string;
  description?: string;
  attributionName?: string;
  attributionUrl?: string;
  version?: string;
  languages?: string[];
  requiresExternalVad?: boolean;
}

/** Tao event `info` (tra loi `describe`) cho mot ASR program tieng Viet. */
export function buildAsrInfoEvent(opts: WyomingInfoOptions = {}): WyomingEvent {
  const attribution = {
    name: opts.attributionName ?? 'dkaraush/tinyasr',
    url: opts.attributionUrl ?? 'https://github.com/dkaraush/tinyasr',
  };
  const languages = opts.languages ?? ['vi-VN', 'vi'];
  const asr = {
    name: opts.name ?? 'tinyasr Vietnamese (local)',
    description: opts.description ?? 'tinyasr Zipformer INT4 tieng Viet chay local (WASM, khong can Internet)',
    attribution,
    installed: true,
    version: opts.version ?? '0.1.0-c2e03f2',
    models: [{
      name: 'vi',
      description: 'tinyasr Vietnamese Zipformer INT4 (TZF7), giu dau, ITN',
      attribution,
      installed: true,
      version: 'c2e03f2',
      languages,
    }],
    supports_transcript_streaming: false,
    requires_external_vad: opts.requiresExternalVad ?? true,
    prefers_auto_gain_enabled: true,
    prefers_noise_reduction_enabled: true,
  };
  return {
    type: 'info',
    data: { asr: [asr], tts: [], handle: [], intent: [], wake: [], mic: [], snd: [] },
  };
}

/** Ma hoa mot event thanh buffer gui qua TCP (data/payload tach rieng nhu wyoming Python). */
export function encodeWyomingEvent(ev: WyomingEvent): Buffer {
  const header: Record<string, unknown> = { type: ev.type, version: WYOMING_VERSION };
  const parts: Buffer[] = [];
  const data = ev.data && Object.keys(ev.data).length ? ev.data : null;
  if (data) {
    const dataBuf = Buffer.from(JSON.stringify(data), 'utf8');
    header.data_length = dataBuf.length;
    parts.push(dataBuf);
  }
  if (ev.payload && ev.payload.length) {
    header.payload_length = ev.payload.length;
    parts.push(ev.payload);
  }
  return Buffer.concat([Buffer.from(`${JSON.stringify(header)}\n`, 'utf8'), ...parts]);
}

/** Bo parse luong byte -> danh sach event; chiu duoc chunk bi cat tuy y / nhieu event trong 1 chunk. */
export class WyomingParser {
  private buf: Buffer = Buffer.alloc(0);

  constructor(private readonly maxBufferBytes = 8 * 1024 * 1024) {}

  push(chunk: Buffer): WyomingEvent[] {
    if (chunk.length) this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    if (this.buf.length > this.maxBufferBytes) {
      this.buf = Buffer.alloc(0);
      throw new Error('goi Wyoming qua lon');
    }
    const out: WyomingEvent[] = [];
    for (;;) {
      const nl = this.buf.indexOf(0x0a);
      if (nl < 0) {
        if (this.buf.length > MAX_HEADER_BYTES) throw new Error('header Wyoming qua dai');
        break;
      }
      if (nl > MAX_HEADER_BYTES) throw new Error('header Wyoming qua dai');
      const line = this.buf.subarray(0, nl).toString('utf8').trim();
      if (!line) {
        this.buf = this.buf.subarray(nl + 1);
        continue;
      }
      let header: Record<string, unknown>;
      try {
        header = JSON.parse(line) as Record<string, unknown>;
      } catch {
        throw new Error('header Wyoming khong phai JSON');
      }
      const type = header.type;
      if (typeof type !== 'string' || !type) throw new Error('thieu type trong header Wyoming');
      const dataLen = Number(header.data_length ?? 0);
      const payloadLen = Number(header.payload_length ?? 0);
      if (!Number.isInteger(dataLen) || dataLen < 0 || !Number.isInteger(payloadLen) || payloadLen < 0) {
        throw new Error('data_length/payload_length khong hop le');
      }
      if (dataLen > 256 * 1024 || payloadLen > this.maxBufferBytes) throw new Error('khoi du lieu Wyoming qua lon');
      const total = nl + 1 + dataLen + payloadLen;
      if (this.buf.length < total) break; // cho du byte
      const data: Record<string, unknown> = {};
      if (header.data && typeof header.data === 'object' && !Array.isArray(header.data)) {
        Object.assign(data, header.data as Record<string, unknown>);
      }
      let off = nl + 1;
      if (dataLen > 0) {
        try {
          const extra = JSON.parse(this.buf.subarray(off, off + dataLen).toString('utf8')) as unknown;
          if (extra && typeof extra === 'object' && !Array.isArray(extra)) Object.assign(data, extra as Record<string, unknown>);
        } catch {
          throw new Error('data Wyoming khong phai JSON');
        }
        off += dataLen;
      }
      let payload: Buffer | undefined;
      if (payloadLen > 0) {
        payload = Buffer.from(this.buf.subarray(off, off + payloadLen));
        off += payloadLen;
      }
      out.push({ type, data, ...(payload ? { payload } : {}) });
      this.buf = this.buf.subarray(off);
    }
    return out;
  }
}

/** Doc chon cac truong nguyen tu data cua audio-start/audio-chunk. */
export function audioFormatFromEvent(ev: WyomingEvent, fallback: { rate: number; width: number; channels: number }): { rate: number; width: number; channels: number } {
  const n = (v: unknown, d: number): number => {
    const x = Number(v);
    return Number.isFinite(x) && x > 0 ? x : d;
  };
  return {
    rate: n(ev.data.rate, fallback.rate),
    width: n(ev.data.width, fallback.width),
    channels: n(ev.data.channels, fallback.channels),
  };
}
