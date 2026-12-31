// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2026 minhquanghp86
// Licensed under the Apache License, Version 2.0 (see LICENSE).

import { describe, expect, it } from 'vitest';
import { buildAsrInfoEvent, encodeWyomingEvent, WyomingParser } from './protocol.js';

describe('tinyasr Wyoming protocol', () => {
  it('ma hoa/parservi du event co data + payload va nhieu event trong 1 chunk', () => {
    const a = encodeWyomingEvent({ type: 'transcribe', data: { language: 'vi-VN' } });
    const b = encodeWyomingEvent({ type: 'audio-chunk', data: { rate: 16000, width: 2, channels: 1 }, payload: Buffer.from([1, 2, 3, 4]) });
    const p = new WyomingParser();
    const evs = p.push(Buffer.concat([a, b]));
    expect(evs).toHaveLength(2);
    expect(evs[0]).toEqual({ type: 'transcribe', data: { language: 'vi-VN' } });
    expect(evs[1].type).toBe('audio-chunk');
    expect(evs[1].data).toMatchObject({ rate: 16000, width: 2, channels: 1 });
    expect(evs[1].payload?.equals(Buffer.from([1, 2, 3, 4]))).toBe(true);
  });

  it('chunk bi cat nho (header, data, payload tach roi) van parse dung', () => {
    const bytes = encodeWyomingEvent({ type: 'audio-chunk', data: { rate: 16000, width: 2, channels: 1 }, payload: Buffer.from('hello') });
    const p = new WyomingParser();
    const out = [];
    for (let i = 0; i < bytes.length; i++) out.push(...p.push(bytes.subarray(i, i + 1)));
    expect(out).toHaveLength(1);
    expect(out[0].data.rate).toBe(16000);
    expect(out[0].payload?.toString()).toBe('hello');
  });

  it('doc header kieu cu co data nam thang trong header', () => {
    const p = new WyomingParser();
    const ev = p.push(Buffer.from('{"type":"describe","data":{"x":1}}\n'));
    expect(ev[0]).toEqual({ type: 'describe', data: { x: 1 } });
  });

  it('bao loi khi header khong phai JSON hoac thieu type', () => {
    const p = new WyomingParser();
    expect(() => p.push(Buffer.from('not-json\n'))).toThrow();
    expect(() => p.push(Buffer.from('{"data":{}}\n'))).toThrow();
  });

  it('info quang ba ASR tieng Viet + attribution tinyasr', () => {
    const ev = buildAsrInfoEvent();
    expect(ev.type).toBe('info');
    const asr = (ev.data.asr as any[])[0];
    expect(asr.installed).toBe(true);
    expect(asr.attribution.url).toContain('dkaraush/tinyasr');
    expect(asr.models[0].languages).toContain('vi-VN');
    expect(asr.requires_external_vad).toBe(true);
    expect(asr.supports_transcript_streaming).toBe(false);
  });
});
