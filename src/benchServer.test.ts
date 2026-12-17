// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2026 minhquanghp86
// Licensed under the Apache License, Version 2.0 (see LICENSE).

import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { BENCH_SIZE, startBenchServer } from './benchServer.js';

const srv = startBenchServer(0);
const port = Promise.resolve().then(() => {
  // server.listen(0) bat dong bo; doi den khi co dia chi.
  return new Promise<number>((resolve, reject) => {
    if (!srv) { reject(new Error('no server')); return; }
    if (srv.listening) { resolve((srv.address() as AddressInfo).port); return; }
    srv.once('listening', () => resolve((srv.address() as AddressInfo).port));
    srv.once('error', reject);
  });
});

afterAll(() => { srv?.close(); });

describe('benchServer — /bench8m.bin cho net_bench', () => {
  it('GET tra dung Content-Length và đủ 8 MiB', async () => {
    const p = await port;
    const r = await fetch(`http://127.0.0.1:${p}/bench8m.bin`);
    expect(r.status).toBe(200);
    expect(Number(r.headers.get('content-length'))).toBe(BENCH_SIZE);
    const b = Buffer.from(await r.arrayBuffer());
    expect(b.length).toBe(BENCH_SIZE);
  });
  it('HEAD không body; đường dẫn lạ 404', async () => {
    const p = await port;
    const h = await fetch(`http://127.0.0.1:${p}/bench8m.bin`, { method: 'HEAD' });
    expect(h.status).toBe(200);
    expect(Number(h.headers.get('content-length'))).toBe(BENCH_SIZE);
    expect((await h.arrayBuffer()).byteLength).toBe(0);
    const r = await fetch(`http://127.0.0.1:${p}/khac`);
    expect(r.status).toBe(404);
  });
});
