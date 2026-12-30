// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2026 minhquanghp86
// Licensed under the Apache License, Version 2.0 (see LICENSE).

import { describe, expect, it } from 'vitest';
import { analyzeWav, buildOggOpusFile, decodeOpusPacketsToPcm, normalizeWavSizes, OpusStreamDecoder, parseOggOpusPackets, pcmToOpusFrames16k, pcmToWav, validateWav, wavHasSpeech, wavRms, wavToPcm } from './xiaozhiAudio.js';

function wavPcm16(samples = 1600, rate = 16000): Buffer {
  const data = Buffer.alloc(samples * 2);
  // tin hieu giong noi gia: 70% dau co tieng, 30% cuoi im lang (de phat hien tuong doi theo nen)
  for (let i = 0; i < samples; i++) data.writeInt16LE(Math.round((i < samples * 0.7 ? 8000 : 0) * Math.sin(i / 4)), i * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii'); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii'); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36, 'ascii'); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

describe('xiaozhiAudio', () => {
  it('validateWav doc dung WAV PCM 16k mono', () => {
    const w = validateWav(wavPcm16(16000));
    expect(w.ok).toBe(true);
    expect(w.sampleRate).toBe(16000);
    expect(w.channels).toBe(1);
    expect(w.bits).toBe(16);
    expect(w.durationSec).toBeCloseTo(1, 2);
  });
  it('validateWav tu choi du lieu khong phai WAV / qua ngan', () => {
    expect(validateWav(Buffer.from('not a wav')).ok).toBe(false);
    const bad = wavPcm16(100); bad.writeUInt16LE(3, 20); // float format
    expect(validateWav(bad).ok).toBe(false);
    expect(validateWav(Buffer.alloc(0)).ok).toBe(false);
  });
  it('wavToPcm/wavRms doc PCM va phat hien im lang', () => {
    const w = wavPcm16(1600, 16000);
    expect(wavToPcm(w).length).toBe(3200);
    expect(wavRms(w)).toBeGreaterThan(1000);
    const sil = Buffer.alloc(44 + 3200); sil.write('RIFF',0,'ascii'); sil.write('WAVE',8,'ascii'); sil.write('fmt ',12,'ascii'); sil.writeUInt32LE(16,16); sil.writeUInt16LE(1,20); sil.writeUInt16LE(1,22); sil.writeUInt32LE(16000,24); sil.writeUInt16LE(16,34); sil.write('data',36,'ascii');
    expect(wavRms(sil)).toBe(0);
    const wrapped = pcmToWav(wavToPcm(w), 16000, 1, 16);
    expect(validateWav(wrapped).ok).toBe(true);
    expect(wavHasSpeech(wrapped)).toBe(true);
    expect(wavHasSpeech(w)).toBe(true);
    expect(wavHasSpeech(sil)).toBe(false);
    // nhieu nen phong ~1300 RMS khong duoc coi la tieng noi
    const n = Buffer.alloc(44 + 6400); n.write('RIFF',0,'ascii'); n.write('WAVE',8,'ascii'); n.write('fmt ',12,'ascii'); n.writeUInt32LE(16,16); n.writeUInt16LE(1,20); n.writeUInt16LE(1,22); n.writeUInt32LE(16000,24); n.writeUInt16LE(16,34); n.write('data',36,'ascii'); n.writeUInt32LE(6400,40);
    for (let i = 0; i < 3200; i++) n.writeInt16LE(Math.round(1300 * Math.sin(i / 60)), 44 + i * 2);
    expect(wavHasSpeech(n)).toBe(false);
    // cung nhieu phong nhung gain mic tang x4 (RMS ~5200) van khong duoc coi la tieng noi
    const n4 = Buffer.from(n);
    for (let i = 0; i < 3200; i++) n4.writeInt16LE(Math.round(5200 * Math.sin(i / 60)), 44 + i * 2);
    expect(wavHasSpeech(n4)).toBe(false);
  });
  it('normalizeWavSizes sua kich thuoc data 0xFFFFFFFF tu ffmpeg pipe', () => {
    const w = wavPcm16(1000);
    w.writeUInt32LE(0xffffffff, 4); w.writeUInt32LE(0xffffffff, 40);
    const n = normalizeWavSizes(w);
    expect(n.readUInt32LE(4)).toBe(n.length - 8);
    expect(n.readUInt32LE(40)).toBe(n.length - 44);
    expect(validateWav(n).ok).toBe(true);
  });
  it('buildOggOpusFile + parseOggOpusPackets roundtrip cac packet Opus', () => {
    const pkts = Array.from({ length: 23 }, (_, i) => Buffer.alloc(100 + i * 7, i + 1));
    const ogg = buildOggOpusFile(pkts, { sampleRate: 24000, frameDurationMs: 60 });
    expect(ogg.toString('ascii', 0, 4)).toBe('OggS');
    const out = parseOggOpusPackets(ogg);
    expect(out).toHaveLength(pkts.length);
    for (let i = 0; i < pkts.length; i++) expect(out[i].equals(pkts[i])).toBe(true);
  });
  it('buildOggOpusFile tu choi rong; parse tu choi du lieu hong', () => {
    expect(() => buildOggOpusFile([])).toThrow();
    expect(() => parseOggOpusPackets(Buffer.from('OggS broken'))).toThrow();
  });

  it('OpusScript encode/decode 16k 60ms va OpusStreamDecoder xuat PCM ngay packet dau', async () => {
    const w = wavPcm16(16000, 16000);
    const frames = pcmToOpusFrames16k(wavToPcm(w));
    expect(frames.packets.length).toBeGreaterThan(10);
    const pcm = decodeOpusPacketsToPcm(frames.packets, 16000);
    expect(pcm.length).toBeGreaterThan(28000);
    const chunks: Buffer[] = [];
    const dec = new OpusStreamDecoder(24000, (p) => chunks.push(p));
    dec.push(frames.packets[0]);
    expect(chunks.length).toBe(1);
    expect(chunks[0].length).toBe(1920);
    await dec.end();
  });

  it('analyzeWav bao level/drms/co tieng noi va tu choi nhieu phong', () => {
    const w = wavPcm16(16000, 16000);
    const d = analyzeWav(w);
    expect(d.ok).toBe(true);
    expect(d.durationSec).toBeCloseTo(1, 1);
    expect(d.hasSpeech).toBe(true);
    expect(d.rmsDb).toBeLessThan(0);
    expect(d.voicedFrames).toBeGreaterThan(2);
    const n = Buffer.alloc(44 + 12800); n.write('RIFF',0,'ascii'); n.write('WAVE',8,'ascii'); n.write('fmt ',12,'ascii'); n.writeUInt32LE(16,16); n.writeUInt16LE(1,20); n.writeUInt16LE(1,22); n.writeUInt32LE(16000,24); n.writeUInt16LE(16,34); n.write('data',36,'ascii'); n.writeUInt32LE(12800,40);
    for (let i = 0; i < 6400; i++) n.writeInt16LE(Math.round(1300 * Math.sin(i / 60)), 44 + i * 2);
    expect(analyzeWav(n).hasSpeech).toBe(false);
  });

  it('wavHasSpeech tu choi nen phong rat yen (drms thap ~100-220) nhung nhan tieng noi', () => {
    const w = Buffer.alloc(44 + 6400); w.write('RIFF',0,'ascii'); w.write('WAVE',8,'ascii'); w.write('fmt ',12,'ascii'); w.writeUInt32LE(16,16); w.writeUInt16LE(1,20); w.writeUInt16LE(1,22); w.writeUInt32LE(16000,24); w.writeUInt16LE(16,34); w.write('data',36,'ascii'); w.writeUInt32LE(6400,40);
    let seed = 7;
    for (let i = 0; i < 3200; i++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; w.writeInt16LE(Math.round(((seed / 0x7fffffff) - 0.5) * 300), 44 + i * 2); }
    const d = analyzeWav(w);
    expect(d.drmsMax).toBeLessThan(260);
    expect(d.hasSpeech).toBe(false);
  });
});
