// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2026 minhquanghp86
// Licensed under the Apache License, Version 2.0 (see LICENSE).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildOtaBody, buildOtaHeaders, handleXiaozhiApi, parseOtaResponse, XiaozhiService } from './xiaozhi.js';

function fakeRes() {
  const out = { code: 0, headers: {} as Record<string, string>, body: '' };
  const res: any = {
    writeHead(code: number, headers?: Record<string, string>) { out.code = code; out.headers = headers || {}; return res; },
    end(b?: any) { if (b != null) out.body += Buffer.isBuffer(b) ? b.toString('utf8') : String(b); },
    headersSent: false,
  };
  return { res, out };
}

describe('xiaozhi OTA thuan', () => {
  it('buildOtaHeaders/Body dung dinh danh rieng, khong chua token', () => {
    const cfg = { deviceId: '02:52:57:00:00:01', clientId: '11111111-2222-4333-8444-555555555555' };
    const h = buildOtaHeaders(cfg);
    expect(h['Device-Id']).toBe(cfg.deviceId);
    expect(h['Client-Id']).toBe(cfg.clientId);
    expect(h['Activation-Version']).toBe('1');
    expect(h['Accept-Language']).toBe('vi-VN');
    const b = buildOtaBody(cfg) as any;
    expect(b.version).toBe(2);
    expect(b.language).toBe('vi-VN');
    expect(b.mac_address).toBe(cfg.deviceId);
    expect(b.uuid).toBe(cfg.clientId);
    expect(b.application.version).toBe('2.6.0');
  });
  it('parseOtaResponse tach activation / websocket / bo qua rác', () => {
    const p = parseOtaResponse({
      activation: { code: '909754', message: 'xiaozhi.me\n909754', challenge: 'x' },
      websocket: { url: 'wss://api.tenclass.net/xiaozhi/v1/', token: 'secret-token' },
      firmware: { version: '2.6.0', url: '' }, mqtt: { password: 'x' },
    });
    expect(p.activation).toEqual({ code: '909754', message: 'xiaozhi.me\n909754' });
    expect(p.websocket?.url).toContain('wss://');
    expect(p.websocket?.token).toBe('secret-token');
    expect(p.firmwareVersion).toBe('2.6.0');
    expect(parseOtaResponse({ activation: { code: '' }, websocket: { url: '', token: '' } }).activation).toBeNull();
    expect(parseOtaResponse({ activation: { code: '' }, websocket: { url: '', token: '' } }).websocket).toBeNull();
    expect(() => parseOtaResponse(null)).toThrow();
  });
});

describe('xiaozhi API guard', () => {
  it('khong nhan path khac /xz/; tu choi request ngoai mang / khac origin', () => {
    const { res } = fakeRes();
    const req: any = { socket: { remoteAddress: '8.8.8.8' }, headers: {} };
    expect(handleXiaozhiApi(req, res, new URL('http://x/other'))).toBe(false);
    expect(handleXiaozhiApi(req, res, new URL('http://x/xz/state'))).toBe(true);
    expect((res as any).headersSent).toBe(false);
  });

  it('tra 403 JSON cho request tu ngoai mang vao /xz/state', () => {
    const { res, out } = fakeRes();
    const req: any = { socket: { remoteAddress: '8.8.8.8' }, headers: {} };
    expect(handleXiaozhiApi(req, res, new URL('http://x/xz/state'))).toBe(true);
    expect(out.code).toBe(403);
    expect(out.body).toContain('Chỉ dùng được');
  });
});

describe('XiaozhiService config/settings (khong goi mang)', () => {
  it('tao config mode 600, cap nhat settings, xoa lich su', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xz-test-'));
    process.env.XIAOZHI_DIR = dir;
    const svc = new XiaozhiService();
    try {
      const file = path.join(dir, 'config.json');
      expect(fs.existsSync(file)).toBe(true);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect(cfg.deviceId).toMatch(/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i);
      expect(cfg.clientId).toMatch(/^[0-9a-f-]{36}$/i);
      expect(cfg.otaUrl).toContain('xiaozhi');
      const s = await svc.updateSettings({ autoRead: false, playback: 'piper' });
      expect(s).toEqual({ autoRead: false, playback: 'piper' });
      const s2 = await svc.updateSettings({ playback: 'khong-hop-le' });
      expect(s2.playback).toBe('piper');
      svc.convs.push({ id: 'a', ts: 1, user: 'u', reply: 'r', latencyMs: 1 });
      svc.clearConversations();
      expect(svc.convs).toEqual([]);
    } finally {
      svc.close();
      delete process.env.XIAOZHI_DIR;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* */ }
    }
  });
});
