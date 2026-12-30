// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2026 minhquanghp86
// Licensed under the Apache License, Version 2.0 (see LICENSE).

// (30/12/2026) Xu ly PCM cho TTS cloud Xiaozhi truoc khi phat ra loa P4 (streaming 20 ms/khung):
//  - cat im lang dau (giam do tre tieng dau), nen khoang lang giua cac menh de (cloud TTS chen 360-480 ms),
//    giu toi da maxPauseMs de cau tra loi nhanh va khong bi hut bo dem loa;
//  - AGC mem (RMS target) + limiter mem: cloud TTS tung doan co luc to nho khac nhau (do 5-20k RMS) -> deu am luong,
//    khong clip (file cloud co mau cham 32767); gate im lang de khong khuech dai nhieu nen;
//  - gain duoc noi tuyen tung mau qua bien khung (khong co buoc nhay -> khong nghe "cup"/"tach").
// Thuan so hoc, khong I/O -> test duoc bang vitest. MicPcmNormalizer dung cho mic handsfree (highpass + AGC gate
// theo noiseRms cua phong) truoc khi encode Opus realtime.

export interface TtsPcmOptions {
  sampleRate?: number;
  frameMs?: number;
  targetRms?: number;
  gateRms?: number;
  maxPauseMs?: number;
  attackMs?: number;
  releaseMs?: number;
  minGain?: number;
  maxGain?: number;
  limit?: number;
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/** Soft limiter: duoi `limit` giu nguyen, tren do nen mem ve 1.0 (khong co dinh vuong / khong clip so). */
function softLimit(x: number, limit: number): number {
  const a = Math.abs(x);
  if (a <= limit) return x;
  const y = limit + (1 - limit) * Math.tanh((a - limit) / (1 - limit));
  return x < 0 ? -y : y;
}

function rmsOfPcm(frame: Buffer): number {
  const n = Math.floor(frame.length / 2);
  if (!n) return 0;
  let s = 0;
  for (let i = 0; i < n; i++) { const v = frame.readInt16LE(i * 2); s += v * v; }
  return Math.sqrt(s / n);
}

/** Mot khung PCM 20 ms thanh Buffer da ap gain ramp + limiter mem. */
function applyGainRamp(frame: Buffer, prevGain: number, nextGain: number, limit: number): Buffer {
  const n = Math.floor(frame.length / 2);
  const out = Buffer.allocUnsafe(frame.length);
  for (let i = 0; i < n; i++) {
    const t = n > 1 ? (i + 0.5) / n : 1;
    const g = prevGain + (nextGain - prevGain) * t;
    const x = (frame.readInt16LE(i * 2) / 32768) * g;
    const y = softLimit(x, limit);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(y * 32767))), i * 2);
  }
  if (frame.length & 1) out[frame.length - 1] = frame[frame.length - 1];
  return out;
}

export class TtsPcmProcessor {
  private readonly frameBytes: number;
  private readonly frameMs: number;
  private readonly targetRms: number;
  private readonly gateRms: number;
  private readonly maxPauseMs: number;
  private readonly attackMs: number;
  private readonly releaseMs: number;
  private readonly minGain: number;
  private readonly maxGain: number;
  private readonly limit: number;
  private pending: Buffer = Buffer.alloc(0);
  private started = false;
  private silenceMs = 0;
  private env = 0;
  private gain = 1;
  private prevGain = 1;
  /** So khung da bo qua (im lang) — chan doan/test. */
  droppedFrames = 0;

  constructor(opts: TtsPcmOptions = {}) {
    const sr = opts.sampleRate ?? 16000;
    this.frameMs = opts.frameMs ?? 20;
    this.frameBytes = Math.round(sr * this.frameMs / 1000) * 2; // mono 16-bit
    this.targetRms = opts.targetRms ?? 6500;
    this.gateRms = opts.gateRms ?? 160;
    this.maxPauseMs = opts.maxPauseMs ?? 160;
    this.attackMs = opts.attackMs ?? 20;
    this.releaseMs = opts.releaseMs ?? 100;
    this.minGain = opts.minGain ?? 0.3;
    this.maxGain = opts.maxGain ?? 3.5;
    this.limit = opts.limit ?? 0.85; // ~ -1.4 dBFS dinh truoc limiter mem
  }

  /** Nhan PCM 16 kHz mono s16le (khoi dai tuy y), tra PCM da xu ly (co the rong neu dang cat im lang dau/giua). */
  push(pcm: Buffer): Buffer {
    if (!pcm?.length) return Buffer.alloc(0);
    this.pending = this.pending.length ? Buffer.concat([this.pending, pcm]) : Buffer.from(pcm);
    const out: Buffer[] = [];
    while (this.pending.length >= this.frameBytes) {
      const frame = this.pending.subarray(0, this.frameBytes);
      this.pending = this.pending.subarray(this.frameBytes);
      const p = this.processFrame(frame);
      if (p) out.push(p);
    }
    return out.length ? Buffer.concat(out) : Buffer.alloc(0);
  }

  /** Ket thuc stream; bo phan du < 1 khung (khong day tieng click). */
  end(): Buffer {
    this.pending = Buffer.alloc(0);
    return Buffer.alloc(0);
  }

  private processFrame(frame: Buffer): Buffer | null {
    const rms = rmsOfPcm(frame);
    const silent = rms < this.gateRms;
    if (!this.started) {
      if (silent) { this.droppedFrames++; return null; }
      this.started = true;
      this.env = rms;
      this.silenceMs = 0;
      this.gain = clamp(this.targetRms / rms, this.minGain, this.maxGain);
      this.prevGain = this.gain;
    } else if (silent) {
      this.silenceMs += this.frameMs;
      if (this.silenceMs > this.maxPauseMs) { this.droppedFrames++; return null; }
      // Giu nguyen gain (khong khuech dai nhieu nen), van phat thanh im lang ngan de cau noi tu nhien.
    } else {
      this.silenceMs = 0;
      const tau = rms > this.env ? this.attackMs : this.releaseMs;
      const a = 1 - Math.exp(-this.frameMs / tau);
      this.env = this.env * (1 - a) + rms * a;
      const targetGain = clamp(this.targetRms / this.env, this.minGain, this.maxGain);
      const ga = targetGain < this.gain ? 0.5 : 0.2; // giam nhanh khi to, tang cham khi nho
      this.prevGain = this.gain;
      this.gain = this.gain * (1 - ga) + targetGain * ga;
    }
    const out = applyGainRamp(frame, this.prevGain, this.gain, this.limit);
    this.prevGain = this.gain;
    return out;
  }
}

export interface MicPcmOptions {
  sampleRate?: number;
  frameMs?: number;
  targetRms?: number;
  gateRms?: number;
  highpassHz?: number;
  attackMs?: number;
  releaseMs?: number;
  minGain?: number;
  maxGain?: number;
  limit?: number;
  /** Muc noise nen cua phong (RMS sau highpass) de chi keo gain khi co tieng noi that, khong khuech dai nhieu phong. */
  noiseRms?: number;
}

/**
 * Chuan hoa mic P4 cho handsfree: highpass 90 Hz (cat rumble) + AGC gate theo noiseRms + limiter mem.
 * Khong doi so mau / do dai (vao bao nhieu byte ra bay nhieu byte), khong drop khung.
 */
export class MicPcmNormalizer {
  private readonly frameBytes: number;
  private readonly frameMs: number;
  private readonly targetRms: number;
  private readonly gateRms: number;
  private readonly attackMs: number;
  private readonly releaseMs: number;
  private readonly minGain: number;
  private readonly maxGain: number;
  private readonly limit: number;
  private readonly hpA: number;
  private noiseRms: number;
  private pending: Buffer = Buffer.alloc(0);
  private hpX = 0; private hpY = 0;
  private env = 0; private gain = 1; private prevGain = 1;
  private active = false;

  constructor(opts: MicPcmOptions = {}) {
    const sr = opts.sampleRate ?? 16000;
    this.frameMs = opts.frameMs ?? 20;
    this.frameBytes = Math.round(sr * this.frameMs / 1000) * 2;
    this.targetRms = opts.targetRms ?? 5200;
    this.gateRms = opts.gateRms ?? 180;
    this.attackMs = opts.attackMs ?? 15;
    this.releaseMs = opts.releaseMs ?? 200;
    this.minGain = opts.minGain ?? 0.5;
    this.maxGain = opts.maxGain ?? 4;
    this.limit = opts.limit ?? 0.92;
    const fc = opts.highpassHz ?? 90;
    this.hpA = 1 / (1 + (2 * Math.PI * fc) / sr);
    this.noiseRms = opts.noiseRms ?? 0;
  }

  setNoiseRms(rms: number): void { if (Number.isFinite(rms) && rms >= 0) this.noiseRms = rms; }

  /** Tra PCM cung do dai (co the giu lai phan du < 1 khung o pending; mic gui khung 20 ms deu nen pending rong). */
  process(pcm: Buffer): Buffer {
    if (!pcm?.length) return Buffer.alloc(0);
    this.pending = this.pending.length ? Buffer.concat([this.pending, pcm]) : Buffer.from(pcm);
    const out: Buffer[] = [];
    while (this.pending.length >= this.frameBytes) {
      const frame = this.pending.subarray(0, this.frameBytes);
      this.pending = this.pending.subarray(this.frameBytes);
      out.push(this.processFrame(frame));
    }
    return out.length ? Buffer.concat(out) : Buffer.alloc(0);
  }

  private processFrame(frame: Buffer): Buffer {
    const n = Math.floor(frame.length / 2);
    const hp = Buffer.allocUnsafe(frame.length);
    for (let i = 0; i < n; i++) {
      const x = frame.readInt16LE(i * 2);
      const y = this.hpA * (this.hpY + x - this.hpX);
      this.hpX = x; this.hpY = y;
      hp.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(y))), i * 2);
    }
    const rms = rmsOfPcm(hp);
    const threshold = Math.max(this.gateRms, this.noiseRms * 1.35);
    const voiced = rms >= threshold;
    if (voiced) {
      this.active = true;
      this.env = this.env ? this.env * 0.7 + rms * 0.3 : rms;
      const targetGain = clamp(this.targetRms / Math.max(this.env, 1), this.minGain, this.maxGain);
      const ga = targetGain < this.gain ? 0.5 : 0.25;
      this.prevGain = this.gain;
      this.gain = this.gain * (1 - ga) + targetGain * ga;
    } else {
      // Im lang / nhieu nen: keo gain ve 1 (khong khuech dai nhieu phong), giu env.
      this.active = false;
      this.prevGain = this.gain;
      this.gain = this.gain * 0.7 + 1 * 0.3;
    }
    const out = applyGainRamp(hp, this.prevGain, this.gain, this.limit);
    this.prevGain = this.gain;
    return out;
  }
}
