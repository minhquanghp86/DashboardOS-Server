// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2026 minhquanghp86
// Licensed under the Apache License, Version 2.0 (see LICENSE).

import WebSocket from 'ws';

type CdpMsg = {
  id?: number;
  method?: string;
  params?: any;
  result?: any;
  error?: any;
  sessionId?: string;
};
type Pending = { resolve: (v: any) => void; reject: (e: any) => void };

// (04/12/2026) Moi request CDP phai co timeout: truoc day Chrome rot WS -> moi lenh treo vo han -> moi man hinh
// dung hinh toi khi restart add-on.
const CDP_TIMEOUT_MS = Math.max(1_000, parseInt(process.env.CDP_TIMEOUT_MS ?? '30000', 10) || 30_000);

class CdpConnection {
  private ws: WebSocket;
  private seq = 1;
  private pending = new Map<number, Pending>();
  private sessions = new Map<string, CdpSession>();

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on('close', () => {
      for (const [, p] of this.pending) p.reject(new Error('CDP closed'));
      this.pending.clear();
      this.sessions.clear();
      // (04/12/2026) Cho phep lan bootstrap sau noi lai thay vi ket ket noi chet mai mai.
      if (root === this) { root = null; readyPromise = null; sharedContextId = ''; }
      console.warn('[cdp] ket noi Chrome da dong');
    });
    ws.on('error', (err) => {
      for (const [, p] of this.pending) p.reject(err);
      this.pending.clear();
    });
    ws.on('message', (data) => this._onMessage(data));
  }

  static async connect(wsUrl: string): Promise<CdpConnection> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => {
      ws.once('open', () => res());
      ws.once('error', rej);
    });
    return new CdpConnection(ws);
  }

  /** (04/12/2026) `sessionId` tuy chon: dung chung mot duong gửi cho ca lenh root va lenh theo tab. */
  send<T = any>(method: string, params?: any, sessionId?: string): Promise<T> {
    if (this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP not open'));
    }
    const id = this.seq++;
    const payload = JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params });
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP timeout "${method}" (${CDP_TIMEOUT_MS} ms)`));
      }, CDP_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      try {
        this.ws.send(payload);
      } catch (e) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(e as Error);
      }
    });
  }

  session(sessionId: string): CdpSession {
    let s = this.sessions.get(sessionId);
    if (!s) {
      s = new CdpSession(this, sessionId);
      this.sessions.set(sessionId, s);
    }
    return s;
  }

  /** (04/12/2026) Xoa session khoi cache khi dong tab / target bi huy — truoc day Map chi them, ro ri theo uptime. */
  removeSession(sessionId: string): void {
    this.sessions.get(sessionId)?.clearHandlers();
    this.sessions.delete(sessionId);
  }

  private _onMessage(data: WebSocket.RawData) {
    let msg: CdpMsg;
    try {
      msg = JSON.parse(String(data)) as CdpMsg;
    } catch {
      // (04/12/2026) Frame CDP khong phai JSON -> bo qua, khong nem (truoc day throw -> uncaught).
      return;
    }
    // Target bi Chrome huy (tab crash/dong) -> don session tuong ung.
    if (msg.method === 'Target.detachedFromTarget') {
      const sid = (msg.params as { sessionId?: string } | undefined)?.sessionId;
      if (sid) this.removeSession(sid);
    }
    // Route session-scoped events
    if (msg.sessionId && msg.method) {
      const s = this.sessions.get(msg.sessionId);
      s?.emit(msg.method, msg.params);
      return;
    }
    // Resolve command responses
    if (msg.id) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
      else p.resolve(msg.result);
    }
  }
}

type Handler = (p: any) => void;
export class CdpSession {
  constructor(private root: CdpConnection, public sessionId: string) { }
  private handlers = new Map<string, Set<Handler>>();

  send<T = any>(method: string, params?: any): Promise<T> {
    return this.root.send<T>(method, params, this.sessionId);
  }
  on(method: string, cb: Handler) {
    if (!this.handlers.has(method)) this.handlers.set(method, new Set());
    this.handlers.get(method)!.add(cb);
  }
  emit(method: string, params: any) {
    this.handlers.get(method)?.forEach(fn => fn(params));
  }
  /** Dung khi dong tab: bo tham chieu closure de khong giu DeviceSession/Tab da chet. */
  clearHandlers(): void {
    this.handlers.clear();
  }
}

let root: CdpConnection | null = null;
let sharedContextId = '';
let readyPromise: Promise<void> | null = null;

export async function initCdpRootAsync(wsUrl: string): Promise<void> {
  if (readyPromise) return readyPromise;

  readyPromise = (async () => {
    root = await CdpConnection.connect(wsUrl);

    try {
      const info = await root.send<any>('SystemInfo.getInfo');
      console.log('[cdp] GPU vendor/renderer:', info?.gpu?.auxAttributes);
    } catch { /* ignore */ }
  })();

  return readyPromise;
}

export function waitForCdpReadyAsync(): Promise<void> {
  if (readyPromise) return readyPromise;
  return Promise.reject(new Error('CDP not initialized'));
}

export function getRoot() { return root; }
export function getSharedContextId() { return sharedContextId; }

/** Don mot session CDP (goi khi dong tab). An toan khi Chrome da mat. */
export function dropCdpSession(sessionId: string): void {
  root?.removeSession(sessionId);
}
