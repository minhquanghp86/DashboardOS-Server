// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2026 minhquanghp86
// Licensed under the Apache License, Version 2.0 (see LICENSE).

import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { encodeWyomingEvent, WyomingParser, type WyomingEvent } from './protocol.js';
import { TinyAsrWyomingServer, type TinyAsrLike } from './service.js';

class TestClient {
  private parser = new WyomingParser();
  private events: WyomingEvent[] = [];
  private waiters: Array<(ev: WyomingEvent) => void> = [];
  constructor(private readonly sock: net.Socket) {
    sock.on('data', (chunk) => {
      for (const ev of this.parser.push(chunk)) {
        const w = this.waiters.shift();
        if (w) w(ev); else this.events.push(ev);
      }
    });
  }
  send(ev: WyomingEvent): void { this.sock.write(encodeWyomingEvent(ev)); }
  next(timeoutMs = 2000): Promise<WyomingEvent> {
    const e = this.events.shift();
    if (e) return Promise.resolve(e);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout cho event')), timeoutMs);
      this.waiters.push((ev) => { clearTimeout(t); resolve(ev); });
    });
  }
  close(): void { this.sock.destroy(); }
}

async function setup(engine: TinyAsrLike) {
  const server = new TinyAsrWyomingServer({ host: '127.0.0.1', port: 0, engine, log: () => {} });
  const addr = await server.listen();
  const sock = net.connect(addr.port, '127.0.0.1');
  await new Promise<void>((res, rej) => { sock.once('connect', () => res()); sock.once('error', rej); });
  return { server, client: new TestClient(sock) };
}

const fakeEngine = (reply = 'bật đèn phòng khách'): TinyAsrLike & { calls: number } => {
  const e = {
    calls: 0,
    transcribe(pcm: Float32Array) {
      e.calls++;
      return { text: pcm.length ? reply : '', language: 'vi', audioSec: pcm.length / 16000, engineMs: 12, rtf: 0.1 };
    },
  };
  return e;
};

describe('tinyasr Wyoming server', () => {
  it('describe -> info co asr tieng Viet', async () => {
    const { server, client } = await setup(fakeEngine());
    try {
      client.send({ type: 'describe', data: {} });
      const ev = await client.next();
      expect(ev.type).toBe('info');
      const asr = (ev.data.asr as any[])[0];
      expect(asr.name).toContain('tinyasr');
      expect(asr.models[0].languages).toContain('vi');
    } finally { client.close(); await server.close(); }
  });

  it('transcribe + audio-start/chunk/stop -> transcript', async () => {
    const engine = fakeEngine('mở quạt thông minh');
    const { server, client } = await setup(engine);
    try {
      client.send({ type: 'transcribe', data: { language: 'vi-VN' } });
      client.send({ type: 'audio-start', data: { rate: 16000, width: 2, channels: 1 } });
      client.send({ type: 'audio-chunk', data: { rate: 16000, width: 2, channels: 1 }, payload: Buffer.alloc(3200, 1) });
      client.send({ type: 'audio-chunk', data: { rate: 16000, width: 2, channels: 1 }, payload: Buffer.alloc(3200, 1) });
      client.send({ type: 'audio-stop', data: {} });
      const ev = await client.next();
      expect(ev).toEqual({ type: 'transcript', data: { text: 'mở quạt thông minh' } });
      expect(engine.calls).toBe(1);
      expect(server.stats.ok).toBe(1);
    } finally { client.close(); await server.close(); }
  });

  it('audio rong -> transcript rong, khong goi engine', async () => {
    const engine = fakeEngine();
    const { server, client } = await setup(engine);
    try {
      client.send({ type: 'transcribe', data: { language: 'vi' } });
      client.send({ type: 'audio-start', data: { rate: 16000, width: 2, channels: 1 } });
      client.send({ type: 'audio-stop', data: {} });
      const ev = await client.next();
      expect(ev).toEqual({ type: 'transcript', data: { text: '' } });
      expect(engine.calls).toBe(0);
      expect(server.stats.empty).toBe(1);
    } finally { client.close(); await server.close(); }
  });

  it('engine loi -> event error, server van song va xu ly cau tiep theo', async () => {
    let fail = true;
    const engine: TinyAsrLike = {
      transcribe(pcm) {
        if (fail) throw new Error('model boom');
        return { text: 'xin chào', language: 'vi', audioSec: pcm.length / 16000, engineMs: 1, rtf: 0.01 };
      },
    };
    const { server, client } = await setup(engine);
    try {
      client.send({ type: 'transcribe', data: { language: 'vi' } });
      client.send({ type: 'audio-start', data: { rate: 16000, width: 2, channels: 1 } });
      client.send({ type: 'audio-chunk', data: { rate: 16000, width: 2, channels: 1 }, payload: Buffer.alloc(6400) });
      client.send({ type: 'audio-stop', data: {} });
      const err = await client.next();
      expect(err.type).toBe('error');
      expect(String(err.data.text)).toContain('model boom');
      fail = false;
      client.send({ type: 'transcribe', data: { language: 'vi' } });
      client.send({ type: 'audio-start', data: { rate: 16000, width: 2, channels: 1 } });
      client.send({ type: 'audio-chunk', data: { rate: 16000, width: 2, channels: 1 }, payload: Buffer.alloc(6400) });
      client.send({ type: 'audio-stop', data: {} });
      const ok = await client.next();
      expect(ok).toEqual({ type: 'transcript', data: { text: 'xin chào' } });
      expect(server.stats.ok).toBe(1);
      expect(server.stats.errors).toBe(1);
    } finally { client.close(); await server.close(); }
  });

  it('audio qua gioi han -> error audio_too_long', async () => {
    const engine = fakeEngine();
    const server = new TinyAsrWyomingServer({ host: '127.0.0.1', port: 0, engine, log: () => {}, maxAudioSec: 1 });
    const addr = await server.listen();
    const sock = net.connect(addr.port, '127.0.0.1');
    await new Promise<void>((res, rej) => { sock.once('connect', () => res()); sock.once('error', rej); });
    const client = new TestClient(sock);
    try {
      client.send({ type: 'transcribe', data: { language: 'vi' } });
      client.send({ type: 'audio-start', data: { rate: 16000, width: 2, channels: 1 } });
      client.send({ type: 'audio-chunk', data: { rate: 16000, width: 2, channels: 1 }, payload: Buffer.alloc(70000) });
      client.send({ type: 'audio-stop', data: {} });
      const ev = await client.next();
      expect(ev.type).toBe('error');
      expect(ev.data.code).toBe('audio_too_long');
      expect(engine.calls).toBe(0);
    } finally { client.close(); await server.close(); }
  });
});
