// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2026 minhquanghp86
// Licensed under the Apache License, Version 2.0 (see LICENSE).

import { describe, expect, it } from 'vitest';
import { decodePcmToFloat32, normalizeLanguage } from './engine.js';

function pcm16(samples: number[]): Buffer {
  const b = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => b.writeInt16LE(v, i * 2));
  return b;
}

describe('tinyasr engine helpers', () => {
  it('chuan hoa ma ngon ngu HA ve ma model', () => {
    expect(normalizeLanguage('vi-VN')).toBe('vi');
    expect(normalizeLanguage('vi_VN')).toBe('vi');
    expect(normalizeLanguage('VI')).toBe('vi');
    expect(normalizeLanguage('')).toBe('vi');
    expect(normalizeLanguage('*')).toBe('vi');
    expect(normalizeLanguage('en-US')).toBe('en');
  });

  it('PCM 16 kHz mono s16le -> float32 [-1,1] dung he so', () => {
    const f = decodePcmToFloat32([pcm16([0, 16384, -32768])], { rate: 16000, width: 2, channels: 1 });
    expect(Array.from(f)).toEqual([0, 0.5, -1]);
  });

  it('ghep nhieu chunk, ha kenh stereo trung binh, ho tro 8-bit khong dau', () => {
    const l = Buffer.from([0, 0]);
    const r = Buffer.from([0, 0]);
    const stereo = Buffer.alloc(4);
    stereo.writeInt16LE(1000, 0); stereo.writeInt16LE(3000, 2);
    const f = decodePcmToFloat32([stereo.subarray(0, 2), stereo.subarray(2, 4)], { rate: 16000, width: 2, channels: 2 });
    expect(f.length).toBe(1);
    expect(f[0]).toBeCloseTo(2000 / 32768, 5);
    const u8 = decodePcmToFloat32([Buffer.from([128, 192])], { rate: 16000, width: 1, channels: 1 });
    expect(Array.from(u8)).toEqual([0, 0.5]);
    expect(l.length + r.length).toBe(4);
  });

  it('resample 8 kHz -> 16 kHz tang so mau gap doi', () => {
    const f = decodePcmToFloat32([pcm16([0, 16384, 0, -16384])], { rate: 8000, width: 2, channels: 1 });
    expect(f.length).toBe(8);
    expect(f[0]).toBe(0);
  });

  it('tu choi format khong hop le', () => {
    expect(() => decodePcmToFloat32([Buffer.alloc(4)], { rate: 0, width: 2, channels: 1 })).toThrow();
    expect(() => decodePcmToFloat32([Buffer.alloc(4)], { rate: 16000, width: 3, channels: 1 })).toThrow();
    expect(() => decodePcmToFloat32([Buffer.alloc(4)], { rate: 16000, width: 2, channels: 0 })).toThrow();
  });
});
