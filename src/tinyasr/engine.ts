// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2026 minhquanghp86
// Licensed under the Apache License, Version 2.0 (see LICENSE).

// (31/12/2026) TICH HOP tinyasr (STT tieng Viet local) — xem docs/server/TICH-HOP-TINYASR-2026-12-31.md.
//
// Goi WASM single-thread tinyasr (pin commit c2e03f2, Apache-2.0) qua C API, nap model vi.tzf + silero_vad.onnx
// (da giai nen tu .gz neu can) MOT LAN luc khoi dong; moi cau = tinyasr_file_* (full-context, cua so truot ~2-3 MiB
// RAM). Khong phu thuoc npm package nao. Module thuan: khong mo cong/mang (server Wyoming o src/tinyasr/server.ts).

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { performance } from 'node:perf_hooks';

export const TINYASR_SAMPLE_RATE = 16000;
export const DEFAULT_BEAM = 1; // do tren bo 38 cau TTS: beam 1 nhanh hon (~627ms/cau) va WER tot hon beam 4 (14,1% vs 15,1%)

export interface TinyAsrModelInfo {
  language: string;
  modelVersion: string;
  audioRate: number;
  beam: number;
}

export interface TinyAsrSegment {
  text: string;
  start: number;
  end: number;
}

export interface TinyAsrResult {
  text: string;
  segments: TinyAsrSegment[];
  language: string;
  audioSec: number;
  engineMs: number;
  rtf: number;
}

export interface TinyAsrLoadResult {
  ms: number;
  languages: string[];
  modelDir: string;
  wasmPath: string;
  rssMB: number;
  wasmMemMB: number;
}

export interface PcmFormat {
  rate: number;
  width: number;
  channels: number;
}

interface WasmExports {
  memory: WebAssembly.Memory;
  tinyasr_alloc(size: number): number;
  tinyasr_dealloc(ptr: number, size: number): void;
  tinyasr_version(): number;
  tinyasr_load(asr: number, asrLen: number, vad: number, vadLen: number, err: number, errLen: number): number;
  tinyasr_set_para(models: number, para: number, paraLen: number, err: number, errLen: number): number;
  tinyasr_file_new(models: number, lang: number, beam: number, err: number, errLen: number): number;
  tinyasr_file_push(file: number, pcm: number, n: number): void;
  tinyasr_file_finish(file: number): void;
  tinyasr_file_next(file: number): number;
  tinyasr_file_free(file: number): void;
  tinyasr_lang_count(models: number): number;
  tinyasr_lang(models: number, i: number): number;
  tinyasr_chunk_ms(models: number): number;
  tinyasr_free(models: number): void;
}

/** Doc file .gz hoac file thuong. tinyasr_load chi nhan du lieu da giai nen. */
function readMaybeGz(file: string): Buffer {
  const raw = fs.readFileSync(file);
  return file.endsWith('.gz') ? zlib.gunzipSync(raw) : raw;
}

/** Tim file model dau tien ton tai trong thu muc: chap nhan ten .gz hoac da giai nen. */
function resolveModelFile(dir: string, base: string): string | null {
  for (const name of [`${base}.gz`, base]) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/** Chuan hoa ma ngon ngu HA gui ("vi-VN", "vi_VN", "VI"...) ve ma model tinyasr ("vi"). */
export function normalizeLanguage(input: string | undefined | null, fallback = 'vi'): string {
  const raw = (input ?? '').trim().toLowerCase().replace(/_/g, '-');
  if (!raw || raw === '*' || raw === 'auto') return fallback;
  return raw.split('-')[0] || fallback;
}

/**
 * Giai ma PCM tho tu Wyoming (s16le/u8, mono/multi-channel, rat tuy chon) -> Float32Array mono 16 kHz [-1, 1].
 * HA luon gui 16 kHz, 16-bit, mono nen duong nhanh la copy truc tiep; cac dinh dang khac van duoc chuyen doi de
 * khong crash (tranh loi phien ban client khac).
 */
export function decodePcmToFloat32(chunks: Buffer[], format: PcmFormat): Float32Array {
  const rate = Math.round(format.rate);
  const width = Math.round(format.width);
  const channels = Math.round(format.channels);
  if (!Number.isFinite(rate) || rate < 8000 || rate > 48000) throw new Error(`sample rate khong hop le: ${format.rate}`);
  if (width !== 1 && width !== 2 && width !== 4) throw new Error(`sample width khong hop le: ${format.width}`);
  if (!Number.isFinite(channels) || channels < 1 || channels > 8) throw new Error(`so kenh khong hop le: ${format.channels}`);

  const total = chunks.reduce((a, b) => a + b.length, 0);
  const frameBytes = width * channels;
  const usable = total - (total % frameBytes);
  if (usable <= 0) return new Float32Array(0);
  const merged = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
  const frames = Math.floor(usable / frameBytes);
  const mono = new Float32Array(frames);

  if (width === 2 && channels === 1 && rate === TINYASR_SAMPLE_RATE) {
    for (let i = 0; i < frames; i++) mono[i] = merged.readInt16LE(i * 2) / 32768;
  } else if (width === 2) {
    for (let i = 0; i < frames; i++) {
      let sum = 0;
      for (let c = 0; c < channels; c++) sum += merged.readInt16LE((i * channels + c) * 2) / 32768;
      mono[i] = sum / channels;
    }
  } else if (width === 1) {
    for (let i = 0; i < frames; i++) {
      let sum = 0;
      for (let c = 0; c < channels; c++) sum += (merged[(i * channels + c)] - 128) / 128;
      mono[i] = sum / channels;
    }
  } else {
    for (let i = 0; i < frames; i++) {
      let sum = 0;
      for (let c = 0; c < channels; c++) sum += merged.readInt32LE((i * channels + c) * 4) / 2147483648;
      mono[i] = sum / channels;
    }
  }

  if (rate === TINYASR_SAMPLE_RATE) return mono;
  const outLen = Math.max(1, Math.round(frames * TINYASR_SAMPLE_RATE / rate));
  const out = new Float32Array(outLen);
  const ratio = rate / TINYASR_SAMPLE_RATE;
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const frac = pos - i0;
    const a = mono[Math.min(i0, frames - 1)] ?? 0;
    const b = mono[Math.min(i0 + 1, frames - 1)] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

/** Dung mot cau tu PCM mono 16 kHz float32 (file mode, full-context). */
export class TinyAsrEngine {
  private exports: WasmExports | null = null;
  private models = 0;
  private languages: string[] = [];
  private loadInfo: TinyAsrLoadResult | null = null;
  private closed = false;

  get info(): TinyAsrLoadResult | null { return this.loadInfo; }
  get modelLanguages(): string[] { return this.languages; }

  constructor(private readonly options: { modelDir: string; wasmPath: string; beam?: number }) {}

  load(): TinyAsrLoadResult {
    const t0 = performance.now();
    const wasmBytes = fs.readFileSync(this.options.wasmPath);
    const mod = new WebAssembly.Module(wasmBytes);
    const inst = new WebAssembly.Instance(mod, { env: { now: () => performance.now() / 1000 } });
    const ex = inst.exports as unknown as WasmExports;
    this.exports = ex;

    const asrPath = resolveModelFile(this.options.modelDir, 'vi.tzf');
    const vadPath = resolveModelFile(this.options.modelDir, 'silero_vad.onnx');
    if (!asrPath) throw new Error(`khong tim thay model vi.tzf(.gz) trong ${this.options.modelDir}`);
    if (!vadPath) throw new Error(`khong tim thay silero_vad.onnx(.gz) trong ${this.options.modelDir}`);
    const asr = readMaybeGz(asrPath);
    const vad = readMaybeGz(vadPath);

    const asrPtr = this.put(asr);
    const vadPtr = this.put(vad);
    const errPtr = ex.tinyasr_alloc(512);
    let models = 0;
    try {
      models = ex.tinyasr_load(asrPtr[0], asrPtr[1], vadPtr[0], vadPtr[1], errPtr, 512);
      if (!models) throw new Error(`tinyasr_load that bai: ${this.readCstr(errPtr) || 'khong ro loi'}`);
    } finally {
      this.free(asrPtr);
      this.free(vadPtr);
      ex.tinyasr_dealloc(errPtr, 512);
    }
    this.models = models;

    const paraPath = resolveModelFile(this.options.modelDir, 'tinypar.tpar');
    if (paraPath) {
      const para = readMaybeGz(paraPath);
      const paraPtr = this.put(para);
      const pe = ex.tinyasr_alloc(512);
      try {
        if (!ex.tinyasr_set_para(models, paraPtr[0], paraPtr[1], pe, 512)) {
          console.warn(`[tinyasr] tinypar khong nap duoc (van chay khong chia doan): ${this.readCstr(pe)}`);
        }
      } finally {
        this.free(paraPtr);
        ex.tinyasr_dealloc(pe, 512);
      }
    }

    const n = ex.tinyasr_lang_count(models);
    this.languages = [];
    for (let i = 0; i < n; i++) this.languages.push(this.readCstr(ex.tinyasr_lang(models, i)));

    this.loadInfo = {
      ms: Math.round(performance.now() - t0),
      languages: this.languages,
      modelDir: this.options.modelDir,
      wasmPath: this.options.wasmPath,
      rssMB: Math.round(process.memoryUsage().rss / 1048576),
      wasmMemMB: Math.round(ex.memory.buffer.byteLength / 1048576),
    };
    return this.loadInfo;
  }

  /** Nhan dien mot cau (mono 16 kHz float32). Chay dong bo tren thread goi; khong thread-safe voi close(). */
  transcribe(pcm: Float32Array, opts: { language?: string; beam?: number } = {}): TinyAsrResult {
    if (this.closed || !this.exports || !this.models) throw new Error('tinyasr chua nap model hoac da dong');
    const ex = this.exports;
    const language = normalizeLanguage(opts.language ?? 'vi');
    if (this.languages.length && !this.languages.includes(language)) {
      throw new Error(`ngon ngu ${JSON.stringify(opts.language)} khong co trong model (${this.languages.join(', ')})`);
    }
    const beamRaw = opts.beam ?? this.options.beam ?? DEFAULT_BEAM;
    const beam = Number.isFinite(beamRaw) && beamRaw >= 1 ? Math.min(8, Math.round(beamRaw)) : DEFAULT_BEAM;
    const audioSec = pcm.length / TINYASR_SAMPLE_RATE;
    const t0 = performance.now();
    const langPtr = this.putCstr(language);
    const errPtr = ex.tinyasr_alloc(512);
    let file = 0;
    const segments: TinyAsrSegment[] = [];
    try {
      file = ex.tinyasr_file_new(this.models, langPtr[0], beam, errPtr, 512);
      if (!file) throw new Error(`tinyasr_file_new that bai: ${this.readCstr(errPtr) || 'khong ro loi'}`);
      const drain = () => {
        for (let r = ex.tinyasr_file_next(file); r; r = ex.tinyasr_file_next(file)) {
          const parsed = JSON.parse(this.readCstr(r)) as TinyAsrSegment[];
          for (const seg of parsed) {
            if (typeof seg?.text === 'string' && seg.text.trim()) {
              segments.push({ text: seg.text.trim(), start: Number(seg.start) || 0, end: Number(seg.end) || 0 });
            }
          }
        }
      };
      const CHUNK = 16000; // 1 giay: giam thoi gian tung lan push, van drain de lay ket qua som
      for (let off = 0; off < pcm.length; off += CHUNK) {
        const ch = pcm.subarray(off, Math.min(off + CHUNK, pcm.length));
        if (!ch.length) continue;
        const ptr = ex.tinyasr_alloc(ch.length * 4);
        try {
          new Float32Array(ex.memory.buffer, ptr, ch.length).set(ch);
          ex.tinyasr_file_push(file, ptr, ch.length);
        } finally {
          ex.tinyasr_dealloc(ptr, ch.length * 4);
        }
        drain();
      }
      ex.tinyasr_file_finish(file);
      drain();
    } finally {
      if (file) ex.tinyasr_file_free(file);
      this.free(langPtr);
      ex.tinyasr_dealloc(errPtr, 512);
    }
    const engineMs = performance.now() - t0;
    const text = segments.map(s => s.text).join(' ').replace(/\s+/g, ' ').trim();
    return {
      text,
      segments,
      language,
      audioSec,
      engineMs: Math.round(engineMs),
      rtf: audioSec > 0 ? Number((engineMs / 1000 / audioSec).toFixed(3)) : 0,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.exports && this.models) {
      try { this.exports.tinyasr_free(this.models); } catch { /* ignore */ }
    }
    this.models = 0;
  }

  private mem(): Uint8Array {
    if (!this.exports) throw new Error('wasm chua khoi tao');
    return new Uint8Array(this.exports.memory.buffer);
  }

  private readCstr(ptr: number): string {
    if (!ptr) return '';
    const m = this.mem();
    let e = ptr;
    while (e < m.length && m[e]) e++;
    return Buffer.from(m.subarray(ptr, e)).toString('utf8');
  }

  private put(bytes: Uint8Array): [ptr: number, len: number] {
    if (!this.exports) throw new Error('wasm chua khoi tao');
    const ptr = this.exports.tinyasr_alloc(bytes.length);
    if (!ptr) throw new Error('tinyasr_alloc het bo nho wasm');
    this.mem().set(bytes, ptr);
    return [ptr, bytes.length];
  }

  private putCstr(s: string): [ptr: number, len: number] {
    return this.put(Buffer.from(`${s}\0`, 'utf8'));
  }

  private free([ptr, len]: [number, number]): void {
    if (this.exports) this.exports.tinyasr_dealloc(ptr, len);
  }
}

/** Danh sach duong dan wasm mac dinh: env, container (/app/assets), repo dev (assets/). */
export function resolveWasmPath(env: NodeJS.ProcessEnv = process.env): string {
  const custom = (env.TINYASR_WASM ?? '').trim();
  if (custom) return custom;
  const here = path.dirname(new URL(import.meta.url).pathname);
  const candidates = [
    '/app/assets/tinyasr/tinyasr.wasm',
    path.resolve(here, '../../assets/tinyasr/tinyasr.wasm'),
    path.resolve(process.cwd(), 'assets/tinyasr/tinyasr.wasm'),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return candidates[0];
}
