// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2026 minhquanghp86
// Licensed under the Apache License, Version 2.0 (see LICENSE).

// (31/12/2026) Entrypoint tien trinh Wyoming STT local (tinyasr WASM) — chay rieng khoi server chinh (run.sh spawn),
// cong Wyoming 10300 + HTTP health 127.0.0.1:10301. Khong dung chung event loop/Chrome cua DashboardOS.

import http from 'node:http';
import fs from 'node:fs';
import { TinyAsrEngine, resolveWasmPath } from './engine.js';
import { TinyAsrWyomingServer, rssMB } from './service.js';

function envInt(name: string, def: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? Math.round(v) : def;
}

async function main(): Promise<void> {
  const host = process.env.TINYASR_HOST || '0.0.0.0';
  const port = envInt('TINYASR_PORT', 10300);
  const healthPort = envInt('TINYASR_HEALTH_PORT', 10301);
  const healthHost = process.env.TINYASR_HEALTH_HOST || '127.0.0.1';
  const modelDir = process.env.TINYASR_MODEL_DIR || '/data/tinyasr/models';
  const wasmPath = resolveWasmPath();
  const beam = envInt('TINYASR_BEAM', 1);
  const maxAudioSec = envInt('TINYASR_MAX_AUDIO_SEC', 60);
  const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

  if (!fs.existsSync(wasmPath)) {
    console.error(`[tinyasr] KHONG tim thay wasm: ${wasmPath}`);
    process.exit(1);
  }
  if (!fs.existsSync(modelDir)) {
    console.error(`[tinyasr] KHONG tim thay thu muc model: ${modelDir}`);
    process.exit(1);
  }
  log(`[tinyasr] nap model tu ${modelDir} (wasm=${wasmPath})...`);
  const engine = new TinyAsrEngine({ modelDir, wasmPath, beam });
  let info;
  try {
    info = engine.load();
  } catch (e) {
    console.error(`[tinyasr] nap model that bai: ${(e as Error).message}`);
    process.exit(1);
  }
  log(`[tinyasr] da nap model ${info.ms}ms languages=${info.languages.join(',')} rss=${info.rssMB}MB wasmMem=${info.wasmMemMB}MB beam=${beam}`);

  const service = new TinyAsrWyomingServer({
    host, port, engine, beam, maxAudioSec, log,
    info: { languages: ['vi-VN', 'vi'] },
  });
  let addr;
  try {
    addr = await service.listen();
  } catch (e) {
    console.error(`[tinyasr] khong mo duoc cong Wyoming ${host}:${port}: ${(e as Error).message}`);
    process.exit(1);
  }
  log(`[tinyasr] Wyoming ASR dang nghe ${addr.address}:${addr.port} (LAN only; health http://${healthHost}:${healthPort}/health)`);

  const startedAt = Date.now();
  const health = http.createServer((req, res) => {
    const url = req.url?.split('?')[0] ?? '';
    if (url === '/health' || url === '/metrics' || url === '/') {
      const body = JSON.stringify({
        ok: service.stats.errors === 0 || service.stats.ok > 0,
        loaded: true,
        engine: 'tinyasr',
        version: '0.1.0-c2e03f2',
        languages: info.languages,
        modelDir,
        beam,
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        rssMB: rssMB(),
        stats: service.stats,
      });
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(body);
    } else {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    }
  });
  health.on('error', (e) => log(`[tinyasr] health server loi (${healthHost}:${healthPort}): ${e.message}`));
  health.listen(healthPort, healthHost, () => log(`[tinyasr] health server: http://${healthHost}:${healthPort}/health`));

  const shutdown = (sig: string) => {
    log(`[tinyasr] nhan ${sig}, dang dung...`);
    try { health.close(); } catch { /* ignore */ }
    service.close().finally(() => { engine.close(); process.exit(0); });
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((e) => {
  console.error(`[tinyasr] loi khoi dong: ${(e as Error).stack || e}`);
  process.exit(1);
});
