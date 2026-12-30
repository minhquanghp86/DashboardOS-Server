// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2026 minhquanghp86
// Licensed under the Apache License, Version 2.0 (see LICENSE).

// (30/12/2026) GĐ1 Xiaozhi cloud — helper am thanh:
// - Dinh dang cloud: uplink Opus 16 kHz mono frame 60 ms (raw Opus packet trong binary WS), downlink Opus 24 kHz.
// - P4 /mic/rec tra WAV 16 kHz mono; dien thoai tra webm/opus. Dung ffmpeg (co san trong add-on) de encode/decode.
// - Ham thuan (parse/build Ogg Opus, validate WAV) tach rieng de test khong can ffmpeg/mang.

import { spawn } from 'node:child_process';

export const XZ_OPUS_RATE = 16000;
export const XZ_OPUS_FRAME_MS = 60;
export const XZ_TTS_RATE = 24000;

export interface OpusFrames { packets: Buffer[]; sampleRate: number; frameDurationMs: number }

export interface WavInfo { ok: boolean; sampleRate?: number; channels?: number; bits?: number; durationSec?: number; error?: string }

/** Doc header WAV PCM (RIFF/WAVE) — du de kiem tra WAV cua P4 truoc khi encode. */
export function validateWav(buf: Buffer): WavInfo {
  if (!Buffer.isBuffer(buf) || buf.length < 44) return { ok: false, error: 'WAV quá ngắn' };
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return { ok: false, error: 'Không phải WAV' };
  let off = 12, fmt: { format?: number; channels?: number; sampleRate?: number; bits?: number } = {};
  let dataStart = -1, dataSize = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ' && body + 16 <= buf.length) {
      fmt = {
        format: buf.readUInt16LE(body), channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      dataStart = body;
      dataSize = Math.min(size, buf.length - body); // ffmpeg pipe co the ghi 0xFFFFFFFF
      break;
    }
    off = body + size + (size % 2);
  }
  if (!fmt.sampleRate || !fmt.channels || !fmt.bits) return { ok: false, error: 'Thiếu fmt WAV' };
  if (fmt.format !== 1) return { ok: false, error: 'WAV không phải PCM' };
  if (dataStart < 0) return { ok: false, error: 'Thiếu data WAV' };
  const bytesPerSec = fmt.sampleRate * fmt.channels * (fmt.bits / 8);
  const durationSec = dataSize / bytesPerSec;
  return { ok: true, sampleRate: fmt.sampleRate, channels: fmt.channels, bits: fmt.bits, durationSec };
}

/** Vá kích thước RIFF/data cho WAV từ ffmpeg pipe (thường ghi 0xFFFFFFFF vì không seek được). */
export function normalizeWavSizes(buf: Buffer): Buffer {
  if (!Buffer.isBuffer(buf) || buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return buf;
  const out = Buffer.from(buf);
  out.writeUInt32LE(Math.max(0, out.length - 8), 4);
  let off = 12;
  while (off + 8 <= out.length) {
    const id = out.toString('ascii', off, off + 4);
    const size = out.readUInt32LE(off + 4);
    if (id === 'data') { out.writeUInt32LE(Math.max(0, out.length - (off + 8)), off + 4); break; }
    off += 8 + size + (size % 2);
  }
  return out;
}

// ── Ogg/Opus ───────────────────────────────────────────────────────────────────────────────────────────────────────

const crcTable = (() => {
  const t: number[] = [];
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = (r & 0x80000000) ? ((r << 1) ^ 0x04c11db7) : (r << 1);
    t.push(r >>> 0);
  }
  return t;
})();

function oggCrc(data: Buffer): number {
  let crc = 0;
  for (const b of data) crc = (((crc << 8) & 0xffffffff) ^ crcTable[((crc >>> 24) & 0xff) ^ b]) >>> 0;
  return crc;
}

/** Tach cac packet trong file Ogg Opus (ffmpeg pipe:1). Bo OpusHead/OpusTags. */
export function parseOggOpusPackets(buf: Buffer): Buffer[] {
  const packets: Buffer[] = [];
  let cur: Buffer[] = [];
  let off = 0;
  while (off + 27 <= buf.length) {
    if (buf.toString('ascii', off, off + 4) !== 'OggS') throw new Error('Dữ liệu Ogg không hợp lệ');
    const nseg = buf[off + 26];
    if (off + 27 + nseg > buf.length) throw new Error('Ogg bị cắt');
    let p = off + 27 + nseg;
    for (let i = 0; i < nseg; i++) {
      const seg = buf[off + 27 + i];
      if (p + seg > buf.length) throw new Error('Ogg thiếu dữ liệu');
      cur.push(buf.subarray(p, p + seg));
      p += seg;
      if (seg < 255) { packets.push(Buffer.concat(cur)); cur = []; }
    }
    off = p;
  }
  if (off !== buf.length) throw new Error('Ogg bị cắt');
  if (cur.length) packets.push(Buffer.concat(cur));
  if (packets.length && packets[0].toString('ascii', 0, 8) === 'OpusHead') return packets.slice(2);
  return packets;
}

/** Dung lai file Ogg Opus tu cac packet TTS cloud (de ffmpeg decode). */
export function buildOggOpusFile(packets: Buffer[], opts: { sampleRate?: number; channels?: number; frameDurationMs?: number } = {}): Buffer {
  if (!packets.length) throw new Error('Không có packet Opus');
  const sampleRate = opts.sampleRate || XZ_TTS_RATE;
  const channels = opts.channels || 1;
  const frameMs = opts.frameDurationMs || XZ_OPUS_FRAME_MS;
  const serial = Math.floor(Math.random() * 0x7fffffff) || 1;
  let seq = 0;
  const page = (pkts: Buffer[], granule: number, headerType: number): Buffer => {
    const lacing: number[] = [];
    const parts: Buffer[] = [];
    for (const pkt of pkts) {
      parts.push(pkt);
      let n = pkt.length;
      while (n >= 255) { lacing.push(255); n -= 255; }
      lacing.push(n);
    }
    if (lacing.length > 255) throw new Error('Quá nhiều segment trong một trang Ogg');
    const head = Buffer.alloc(27 + lacing.length);
    head.write('OggS', 0, 'ascii');
    head[4] = 0; head[5] = headerType;
    head.writeUInt32LE(granule >>> 0, 6); head.writeUInt32LE(Math.floor(granule / 0x100000000) >>> 0, 10);
    head.writeUInt32LE(serial, 14); head.writeUInt32LE(seq++, 18);
    // checksum 22..25 = 0
    head[26] = lacing.length;
    for (let i = 0; i < lacing.length; i++) head[27 + i] = lacing[i];
    const pg = Buffer.concat([head, ...parts]);
    pg.writeUInt32LE(oggCrc(pg), 22);
    return pg;
  };
  const head = Buffer.alloc(19);
  head.write('OpusHead', 0, 'ascii');
  head[8] = 1; head[9] = channels;
  head.writeUInt16LE(312, 10); // pre-skip
  head.writeUInt32LE(sampleRate, 12);
  head.writeInt16LE(0, 16);
  head[18] = 0;
  const vendor = Buffer.from('dashboardos-xiaozhi');
  const tags = Buffer.alloc(8 + 4 + vendor.length + 4);
  tags.write('OpusTags', 0, 'ascii');
  tags.writeUInt32LE(vendor.length, 8); vendor.copy(tags, 12);
  tags.writeUInt32LE(0, 12 + vendor.length);
  const out: Buffer[] = [page([head], 0, 0x02), page([tags], 0, 0)];
  let granule = 0;
  const per = Math.max(1, Math.round(sampleRate * frameMs / 1000));
  for (let i = 0; i < packets.length; i += 10) {
    const grp = packets.slice(i, i + 10);
    granule += per * grp.length;
    out.push(page(grp, granule, i + 10 >= packets.length ? 0x04 : 0));
  }
  return Buffer.concat(out);
}

// ── ffmpeg ────────────────────────────────────────────────────────────────────────────────────────────────────────

const FFMPEG = () => process.env.XIAOZHI_FFMPEG || process.env.FFMPEG_PATH || 'ffmpeg';

function runFfmpeg(args: string[], input: Buffer, opts: { timeoutMs?: number; maxOut?: number } = {}): Promise<Buffer> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const maxOut = opts.maxOut ?? 12 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG(), args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let outLen = 0, err = '', done = false;
    const finish = (e: Error | null, buf?: Buffer) => {
      if (done) return; done = true;
      clearTimeout(timer);
      if (e) { try { p.kill('SIGKILL'); } catch { /* */ } reject(e); }
      else resolve(buf || Buffer.alloc(0));
    };
    const timer = setTimeout(() => finish(new Error('ffmpeg quá thời gian')), timeoutMs);
    p.on('error', (e) => finish(new Error(`Không chạy được ffmpeg: ${e.message}`)));
    p.stdout.on('data', (d: Buffer) => {
      outLen += d.length;
      if (outLen > maxOut) { finish(new Error('Dữ liệu ffmpeg quá lớn')); return; }
      out.push(d);
    });
    p.stderr.on('data', (d: Buffer) => { err = (err + d.toString('utf8')).slice(-1200); });
    p.stdin.on('error', () => { /* ffmpeg thoat som -> EPIPE; loi that lay tu close */ });
    p.on('close', (code) => {
      if (done) return;
      if (code === 0) finish(null, Buffer.concat(out));
      else finish(new Error(`ffmpeg lỗi (${code}): ${err.trim().split('\n').filter(Boolean).pop() || 'không rõ'}`));
    });
    try { p.stdin.end(input); } catch { /* */ }
  });
}

/** WAV/Webm/Opus → Opus 16 kHz mono frame 60 ms (raw packets de gui binary WS). */
export async function transcodeToOpusFrames(input: Buffer, timeoutMs = 30_000): Promise<OpusFrames> {
  if (!input?.length) throw new Error('Thiếu dữ liệu âm thanh');
  const ogg = await runFfmpeg([
    '-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-vn',
    // (30/12/2026) Mic P4 khá nhỏ: lọc rumble + Speech Normalizer (boost giọng nói lên gần peak) trước khi Opus.
    '-af', 'highpass=f=90,speechnorm=e=20:r=0.0001:l=1',
    '-ar', String(XZ_OPUS_RATE), '-ac', '1', '-c:a', 'libopus', '-b:a', '24k',
    '-frame_duration', String(XZ_OPUS_FRAME_MS), '-application', 'voip', '-f', 'ogg', 'pipe:1',
  ], input, { timeoutMs });
  const packets = parseOggOpusPackets(ogg).filter((p) => p.length > 0 && !p.subarray(0, 8).equals(Buffer.from('OpusHead')) && !p.subarray(0, 8).equals(Buffer.from('OpusTags')));
  if (!packets.length) throw new Error('Không tạo được Opus từ âm thanh');
  return { packets, sampleRate: XZ_OPUS_RATE, frameDurationMs: XZ_OPUS_FRAME_MS };
}

/** RMS mic WAV PCM 16-bit (0..32768) — de phat hien ghi am im lang truoc khi gui cloud. */
export function wavRms(buf: Buffer): number {
  const pcm = wavToPcm(buf);
  const n = Math.floor(pcm.length / 2);
  if (!n) return 0;
  let sum = 0;
  for (let i = 0; i < n * 2; i += 2) { const v = pcm.readInt16LE(i); sum += v * v; }
  return Math.sqrt(sum / n);
}

/**
 * Phat hien tieng noi trong WAV P4 bang RMS cua dao ham (high-frequency difference) tung khung 20 ms.
 * Do thuc te P4: phong yen RMS ~1305 nhung drms chi ~703 (max 790); giong noi/TTS drms ~3233 (max 18860).
 * Drms tach giong noi tot hon RMS nhieu (nhay voi giong nho / xa ma khong bat nham nhieu phong).
 */
export function frameDrms(pcm: Buffer, off: number, len: number): number {
  const n = Math.floor(len / 2);
  if (n < 2) return 0;
  let sum = 0, prev = pcm.readInt16LE(off);
  for (let i = 2; i < n * 2; i += 2) {
    const v = pcm.readInt16LE(off + i); const d = v - prev; sum += d * d; prev = v;
  }
  return Math.sqrt(sum / (n - 1));
}
export function wavHasSpeech(buf: Buffer, threshold = 850, minRun = 2): boolean {
  const pcm = wavToPcm(buf);
  if (pcm.length < 640) return false;
  let run = 0;
  for (let off = 0; off + 640 <= pcm.length; off += 640) {
    if (frameDrms(pcm, off, 640) >= threshold) { run++; if (run >= minRun) return true; }
    else run = 0;
  }
  return false;
}

/** Boc PCM s16le mono 16 kHz thanh WAV (44-byte header) de dua vao ffmpeg/cloud. */
export function pcmToWav(pcm: Buffer, sampleRate = 16000, channels = 1, bits = 16): Buffer {
  const data = pcm.length & ~1;
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii'); h.writeUInt32LE(36 + data, 4); h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii'); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(sampleRate, 24); h.writeUInt32LE(sampleRate * channels * (bits / 8), 28);
  h.writeUInt16LE(channels * (bits / 8), 32); h.writeUInt16LE(bits, 34);
  h.write('data', 36, 'ascii'); h.writeUInt32LE(data, 40);
  return Buffer.concat([h, pcm.subarray(0, data)]);
}

/** Lay PCM s16le tu WAV PCM (bo header/chunk). */
export function wavToPcm(buf: Buffer): Buffer {
  if (!Buffer.isBuffer(buf) || buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return Buffer.alloc(0);
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'data') {
      const start = off + 8;
      const real = size === 0xffffffff ? buf.length - start : Math.min(size, buf.length - start);
      return buf.subarray(start, start + (real & ~1));
    }
    off += 8 + size + (size % 2);
  }
  return Buffer.alloc(0);
}

/** Cac packet Opus TTS cloud (24 kHz) → WAV 16 kHz mono (header kich thuoc da chuan hoa). */
export async function decodeOpusToWav(packets: Buffer[], sampleRate = XZ_TTS_RATE, frameDurationMs = XZ_OPUS_FRAME_MS): Promise<Buffer> {
  if (!packets?.length) throw new Error('Không có audio TTS');
  const ogg = buildOggOpusFile(packets, { sampleRate, frameDurationMs, channels: 1 });
  const wav = await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-vn', '-ar', '16000', '-ac', '1', '-f', 'wav', 'pipe:1'], ogg, { timeoutMs: 30_000 });
  return normalizeWavSizes(wav);
}


// ── Streaming decoder Opus 24k → PCM 16k (phat TTS cloud ngay khi packet den) ────────────────────────────────────────

export class OpusStreamDecoder {
  private p: ReturnType<typeof spawn> | null = null;
  private seq = 0;
  private granule = 0;
  private serial = Math.floor(Math.random() * 0x7fffffff) || 1;
  private closed = false;
  private closePromise: Promise<void>;
  private resolveClose!: () => void;
  private err = '';
  constructor(private sampleRate: number, private onPcm: (pcm: Buffer) => void, private frameMs = XZ_OPUS_FRAME_MS) {
    this.closePromise = new Promise((res) => { this.resolveClose = res; });
    try {
      const p = spawn(FFMPEG(), ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-ar', '16000', '-ac', '1', '-f', 's16le', 'pipe:1'], { stdio: ['pipe', 'pipe', 'pipe'] });
      this.p = p;
      p.stdout.on('data', (d: Buffer) => { if (!this.closed && d.length) this.onPcm(d); });
      p.stderr.on('data', (d: Buffer) => { this.err = (this.err + d.toString('utf8')).slice(-500); });
      p.stdout.on('error', () => { /* */ });
      p.stdin.on('error', () => { /* ffmpeg da thoat */ });
      p.on('error', (e) => { console.warn('[xiaozhi] ffmpeg stream loi:', e.message); this.closed = true; this.resolveClose(); });
      p.on('close', () => { this.closed = true; this.resolveClose(); });
      this.writePage(this.headPacket(), 0, 0x02);
      this.writePage(this.tagsPacket(), 0, 0);
    } catch (e) {
      console.warn('[xiaozhi] khong tao duoc ffmpeg stream:', (e as Error).message);
      this.closed = true; this.resolveClose();
    }
  }
  private headPacket(): Buffer {
    const head = Buffer.alloc(19);
    head.write('OpusHead', 0, 'ascii'); head[8] = 1; head[9] = 1;
    head.writeUInt16LE(312, 10); head.writeUInt32LE(this.sampleRate, 12); head.writeInt16LE(0, 16); head[18] = 0;
    return head;
  }
  private tagsPacket(): Buffer {
    const vendor = Buffer.from('dashboardos-xiaozhi');
    const tags = Buffer.alloc(8 + 4 + vendor.length + 4);
    tags.write('OpusTags', 0, 'ascii'); tags.writeUInt32LE(vendor.length, 8); vendor.copy(tags, 12); tags.writeUInt32LE(0, 12 + vendor.length);
    return tags;
  }
  private writePage(pkt: Buffer, granule: number, htype: number): void {
    const p = this.p;
    if (!p || !p.stdin || this.closed || !p.stdin.writable) return;
    const lacing: number[] = []; let n = pkt.length;
    while (n >= 255) { lacing.push(255); n -= 255; }
    lacing.push(n);
    if (lacing.length > 255) return;
    const head = Buffer.alloc(27 + lacing.length);
    head.write('OggS', 0, 'ascii'); head[4] = 0; head[5] = htype;
    head.writeUInt32LE(granule >>> 0, 6); head.writeUInt32LE(Math.floor(granule / 0x100000000) >>> 0, 10);
    head.writeUInt32LE(this.serial, 14); head.writeUInt32LE(this.seq++, 18);
    head[26] = lacing.length; for (let i = 0; i < lacing.length; i++) head[27 + i] = lacing[i];
    const pg = Buffer.concat([head, pkt]);
    pg.writeUInt32LE(oggCrc(pg), 22);
    try { p.stdin.write(pg); } catch { /* ffmpeg da dong */ }
  }
  push(pkt: Buffer): void {
    if (this.closed || !pkt?.length) return;
    this.granule += Math.max(1, Math.round(this.sampleRate * this.frameMs / 1000));
    this.writePage(pkt, this.granule, 0);
  }
  end(): Promise<void> {
    if (this.p && !this.closed) { try { this.p.stdin?.end(); } catch { /* */ } }
    const t = setTimeout(() => { try { this.p?.kill('SIGKILL'); } catch { /* */ } this.resolveClose(); }, 3000);
    t.unref?.();
    return this.closePromise.finally(() => clearTimeout(t));
  }
  cancel(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.p?.stdin?.end(); } catch { /* */ }
    try { this.p?.kill('SIGKILL'); } catch { /* */ }
    this.resolveClose();
  }
}
