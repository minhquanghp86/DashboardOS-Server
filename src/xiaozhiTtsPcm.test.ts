// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2026 minhquanghp86
// Licensed under the Apache License, Version 2.0 (see LICENSE).

import { describe, expect, it } from 'vitest';
import { MicPcmNormalizer, TtsPcmProcessor } from './xiaozhiTtsPcm.js';

function tonePcm(samples: number, amp: number, freqDiv = 4): Buffer {
  const b = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) b.writeInt16LE(Math.round(amp * Math.sin(i / freqDiv)), i * 2);
  return b;
}
function rms(b: Buffer): number {
  const n = Math.floor(b.length / 2);
  if (!n) return 0;
  let s = 0;
  for (let i = 0; i < n; i++) { const v = b.readInt16LE(i * 2); s += v * v; }
  return Math.sqrt(s / n);
}

/** Tin hieu giong noi gia: 2 cum am luong khac nhau, cach nhau 500 ms im lang, co 120 ms im dau. */
function twoClauses(): Buffer {
  const sr = 16000;
  const lead = Buffer.alloc(Math.round(sr * 0.12) * 2);
  const a = tonePcm(Math.round(sr * 0.4), 2600);
  const gap = Buffer.alloc(Math.round(sr * 0.5) * 2);
  const b = tonePcm(Math.round(sr * 0.4), 9000);
  const tail = Buffer.alloc(Math.round(sr * 0.2) * 2);
  return Buffer.concat([lead, a, gap, b, tail]);
}

describe('TtsPcmProcessor', () => {
  it('cat im lang dau, nen khoang lang giua ve <= maxPauseMs, giu do dai tieng noi', () => {
    const p = new TtsPcmProcessor({ maxPauseMs: 160 });
    const out = p.push(twoClauses());
    const durMs = out.length / 2 / 16000 * 1000;
    // 0.12 lead + 0.4 + 0.5 gap + 0.4 + 0.2 tail = 1.62s; bo lead/duoi, gap con <=160 -> ~0.4+0.16+0.4 = 0.96s
    expect(durMs).toBeGreaterThan(700);
    expect(durMs).toBeLessThan(1150);
    // khoang lang giua hai cum bi nen con <= maxPauseMs (khong con 500 ms)
    let maxZeroRun = 0, run = 0;
    for (let off = 0; off + 640 <= out.length; off += 640) {
      if (rms(out.subarray(off, off + 640)) < 50) { run++; maxZeroRun = Math.max(maxZeroRun, run); }
      else run = 0;
    }
    expect(maxZeroRun * 20).toBeLessThanOrEqual(180);
  });

  it('AGC mem keo hai doan cung am luong hon + limiter khong clip', () => {
    const p = new TtsPcmProcessor();
    const out = p.push(twoClauses());
    // doan 1 (0.12..0.52s trong input) -> sau khi bo lead nam dau; lay khoang 0.05..0.35s
    const segA = out.subarray(1600, 11200);
    const segB = out.subarray(Math.round(0.4 * 2 * 16000) + 4000, Math.round(0.4 * 2 * 16000) + 12000);
    const ra = rms(segA), rb = rms(segB);
    expect(ra).toBeGreaterThan(1500);
    expect(rb).toBeGreaterThan(1500);
    const ratioBefore = 9000 / 2600;
    const ratioAfter = rb / ra;
    expect(ratioAfter).toBeLessThan(ratioBefore * 0.75); // chenh lech giam ro ret
    let maxAbs = 0;
    for (let i = 0; i < out.length; i += 2) maxAbs = Math.max(maxAbs, Math.abs(out.readInt16LE(i)));
    expect(maxAbs).toBeLessThanOrEqual(32767);
    expect(rms(out)).toBeLessThan(20000);
  });

  it('push theo chunk le cho cung ket qua nhu push mot lan', () => {
    const src = twoClauses();
    const a = new TtsPcmProcessor().push(src);
    const p = new TtsPcmProcessor();
    const parts: Buffer[] = [];
    for (let off = 0; off < src.length; off += 97) parts.push(p.push(src.subarray(off, off + 97)));
    const b = Buffer.concat(parts);
    expect(b.length).toBe(a.length);
    expect(b.equals(a)).toBe(true);
  });

  it('stream im lang -> rong; chunk ngan qua; end khong loi', () => {
    const p = new TtsPcmProcessor();
    expect(p.push(Buffer.alloc(6400)).length).toBe(0);
    expect(p.push(Buffer.from([1, 2, 3]))).toEqual(Buffer.alloc(0));
    expect(p.end()).toEqual(Buffer.alloc(0));
  });
});

describe('MicPcmNormalizer', () => {
  it('highpass cat DC/rumble va AGC keo giong nho len gan target, khong clip', () => {
    const noise = tonePcm(3200, 1300, 60);
    const n = new MicPcmNormalizer({ noiseRms: 1300 });
    const quiet = tonePcm(3200, 3400, 4);
    const out = n.process(quiet);
    expect(out.length).toBe(quiet.length);
    expect(rms(out)).toBeGreaterThan(2200);
    let maxAbs = 0;
    for (let i = 0; i < out.length; i += 2) maxAbs = Math.max(maxAbs, Math.abs(out.readInt16LE(i)));
    expect(maxAbs).toBeLessThanOrEqual(32767);
    const n2 = new MicPcmNormalizer({ noiseRms: 1300 });
    const outNoise = n2.process(noise);
    // nhieu phong khong bi khuech dai 4x len
    expect(rms(outNoise)).toBeLessThan(3000);
  });

  it('giu nguyen do dai byte khi vao 640 B (20 ms)', () => {
    const n = new MicPcmNormalizer({ noiseRms: 1000 });
    const out = n.process(Buffer.alloc(640, 100));
    expect(out.length).toBe(640);
  });
});
