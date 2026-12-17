// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2026 minhquanghp86
// Licensed under the Apache License, Version 2.0 (see LICENSE).

// (17/12/2026) Phuc vu file 8 MB cho nut "Do toc do mang" (components/net_bench cua P4/S3):
//   GET/HEAD http://<HA>:18099/bench8m.bin -> 8 MiB (Content-Length ro rang, khong nen/khong cache)
// Truoc day firmware tro toi cong 18099 nhung add-on khong mo cong nay (curl tra 000) -> net_bench luon 0 KB/s.
// Tao payload 1 lan luc khoi dong; chi phuc vu trong LAN, khong can xac thuc (chi la du lieu test).
import http from 'node:http';

export const BENCH_SIZE = 8 * 1024 * 1024;
export const BENCH_DEFAULT_PORT = 18099;

function makePayload(): Buffer {
  const b = Buffer.allocUnsafe(BENCH_SIZE);
  // Chuoi gia ngau nhien xac dinh (LCG) — du lieu trung tinh, khong can thiet bi phan tich noi dung.
  let x = 0x12345678;
  for (let i = 0; i < BENCH_SIZE; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    b[i] = x >>> 24;
  }
  return b;
}

export function startBenchServer(port: number = BENCH_DEFAULT_PORT): http.Server | null {
  if (!Number.isFinite(port) || port < 0) return null;
  const payload = makePayload();
  const server = http.createServer((req, res) => {
    let pathname = '';
    try { pathname = new URL(req.url || '/', 'http://x').pathname; } catch { /* URL hong */ }
    if (pathname !== '/bench8m.bin' || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': BENCH_SIZE,
      'cache-control': 'no-store',
    });
    if (req.method === 'HEAD') { res.end(); return; }
    res.end(payload);
  });
  server.on('error', (e: NodeJS.ErrnoException) => {
    console.warn(`[bench] khong mo duoc cong ${port}: ${e.code || ''} ${e.message}`);
  });
  server.listen(port, () => {
    const a = server.address();
    const p = typeof a === 'object' && a ? a.port : port;
    console.log(`[bench] http://0.0.0.0:${p}/bench8m.bin (${BENCH_SIZE} B)`);
  });
  return server;
}
