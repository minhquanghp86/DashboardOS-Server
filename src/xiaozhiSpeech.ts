// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2026 minhquanghp86
// Licensed under the Apache License, Version 2.0 (see LICENSE).

// (30/12/2026) GĐ1 Xiaozhi cloud — phat audio tren loa cua CHINH man hinh (P4) qua Home Assistant.
// Uu tien media_player.play_media URL file WAV/FLAC do server phuc vu; neu that bai thi fallback Piper speakOnPanel.

import { callService, getRegistry, haReady } from './haSettings.js';
import { findDeviceByMac, macFromDeviceId } from './settingsModel.js';
import { speakOnPanel } from './todayData.js';
import { holdVoice, releaseVoice } from './audioOut.js';
import { framePacer, sendToSpeaker } from './callBridge.js';

/** Tim media_player cua man hinh ESPHome theo deviceId "esp32-<mac>" (giong speakOnPanel). */
export async function panelMediaPlayer(deviceId: string): Promise<string | null> {
  if (!haReady()) return null;
  const mac = macFromDeviceId(deviceId);
  if (!mac) return null;
  try {
    const reg = await getRegistry();
    const dev = findDeviceByMac(reg.devices, mac);
    if (!dev) return null;
    return reg.entities.find((e) => e.device_id === dev.id && e.entity_id.startsWith('media_player.') && !e.disabled_by)?.entity_id ?? null;
  } catch { return null; }
}

/** Phat URL audio tren loa P4 bang media_player.play_media. */
export async function playPanelAudio(deviceId: string, url: string, contentType = 'music'): Promise<boolean> {
  const mp = await panelMediaPlayer(deviceId);
  if (!mp) return false;
  try {
    return await callService({ domain: 'media_player', service: 'play_media', data: {
      entity_id: mp, media_content_id: url, media_content_type: contentType,
    } });
  } catch { return false; }
}

/** Dung audio dang phat tren loa P4. */
export async function stopPanelAudio(deviceId: string): Promise<boolean> {
  const mp = await panelMediaPlayer(deviceId);
  if (!mp) return false;
  try {
    return await callService({ domain: 'media_player', service: 'media_stop', data: { entity_id: mp } });
  } catch { return false; }
}

/** Fallback: doc text bang Piper/TTS cua HA (khong can file audio cloud). */
export async function speakPanelFallback(deviceId: string, text: string): Promise<boolean> {
  const err = await speakOnPanel(deviceId, text).catch(() => 'loi');
  return !err;
}


// ── Phat PCM cloud TTS qua loa P4 (streaming) ─────────────────────────────────────────────────────────────────────
// Khong dung media_player.play_media URL (ESPHome speaker 2026.12 bi ket state "playing" voi WAV/FLAC).
// PCM: 16 kHz mono s16le; gui 640 B/20 ms qua sendToSpeaker, holdVoice chan tieng Chrome. Nhan PCM theo chunk tu
// ffmpeg stream (OpusStreamDecoder) de bat dau phat ngay khi cloud gui TTS, khong cho het cau.
const FRAME_BYTES = 640; // 20 ms mono 16 kHz 16-bit
const PREBUFFER_BYTES = 1920; // 60 ms

export class PanelPcmStream {
  private q = Buffer.alloc(0);
  private timer: NodeJS.Timeout | null = null;
  private started = false;
  private ending = false;
  stopped = false;
  private logged = false;
  done: Promise<void>;
  private resolveDone!: () => void;
  constructor(private dev: string, private onFirst?: () => void) {
    this.done = new Promise((res) => { this.resolveDone = res; });
    holdVoice(dev);
  }
  push(pcm: Buffer): void {
    if (this.stopped || !pcm?.length) return;
    this.q = this.q.length ? Buffer.concat([this.q, pcm]) : Buffer.from(pcm);
    this.ensureTimer();
  }
  end(): void { if (!this.stopped) { this.ending = true; this.ensureTimer(); } }
  private ensureTimer(): void { if (!this.timer && !this.stopped) this.timer = setInterval(() => this.tick(), 20); }
  private tick(): void {
    if (this.stopped) return;
    if (!this.started) {
      if (!this.ending && this.q.length < PREBUFFER_BYTES) return;
      this.started = true;
    }
    if (this.q.length >= FRAME_BYTES) {
      const f = this.q.subarray(0, FRAME_BYTES);
      this.q = this.q.subarray(FRAME_BYTES);
      if (!this.logged) { this.logged = true; console.log(`[xiaozhi] pcm stream phat ${this.dev}`); try { this.onFirst?.(); } catch { /* */ } }
      sendToSpeaker(this.dev, f, { agc: false, eq: false, gainDb: 0 });
      return;
    }
    if (this.ending) {
      if (this.q.length >= 2) {
        const rem = this.q.length & 1 ? this.q.subarray(0, this.q.length - 1) : this.q;
        sendToSpeaker(this.dev, rem, { agc: false, eq: false, gainDb: 0 });
      }
      this.q = Buffer.alloc(0);
      this.finish();
    }
  }
  stop(): void { this.finish(); }
  private finish(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.q = Buffer.alloc(0);
    try { framePacer.reset(this.dev); } catch { /* */ }
    if (panelPcm.get(this.dev) === this) panelPcm.delete(this.dev);
    releaseVoice(this.dev);
    this.resolveDone();
  }
}

const panelPcm = new Map<string, PanelPcmStream>();
export function isPanelCloudPlaying(dev: string): boolean { return panelPcm.has(dev); }
export function stopPanelCloudPcm(dev: string): void {
  const s = panelPcm.get(dev);
  if (s) { s.stop(); panelPcm.delete(dev); }
  try { framePacer.reset(dev); } catch { /* */ }
}
/** Tao stream phat PCM cloud moi cho P4 (goi stopPanelCloudPcm truoc neu can). */
export function startPanelCloudPcm(dev: string, onFirst?: () => void): PanelPcmStream {
  stopPanelCloudPcm(dev);
  const st = new PanelPcmStream(dev, onFirst);
  panelPcm.set(dev, st);
  return st;
}
/** Phat tron bo PCM da decode (fallback / duong cu); tra khi phat xong hoac bi dung. */
export async function playPanelCloudPcm(dev: string, pcm: Buffer): Promise<boolean> {
  if (!dev || !pcm || pcm.length < 2) return false;
  const st = startPanelCloudPcm(dev);
  st.push(pcm); st.end();
  await st.done;
  return !st.stopped;
}
