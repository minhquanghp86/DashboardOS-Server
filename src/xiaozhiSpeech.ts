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


// ── Phat PCM cloud TTS qua loa P4 (duong da duoc chung minh boi cuoc goi / web audio) ─────────────────────────────
// Khong dung media_player.play_media URL (ESPHome speaker 2026.12 bi ket state "playing" voi file WAV/FLAC).
// PCM: 16 kHz mono s16le (da decode tu Opus 24k cloud). Gui 640 B moi 20 ms qua sendToSpeaker; holdVoice chan tieng Chrome.
const pcmPlay = new Map<string, { aborted: boolean }>();
export function isPanelCloudPlaying(dev: string): boolean { return pcmPlay.has(dev); }
export function stopPanelCloudPcm(dev: string): void {
  const s = pcmPlay.get(dev);
  if (s) s.aborted = true;
  try { framePacer.reset(dev); } catch { /* */ }
}
/** Phat PCM cloud TTS ra loa P4 theo nhip 20 ms/khung; tra ve khi xong hoac bi dung. Khong throw. */
export async function playPanelCloudPcm(dev: string, pcm: Buffer): Promise<boolean> {
  if (!dev || !pcm || pcm.length < 2) return false;
  stopPanelCloudPcm(dev);
  const state = { aborted: false };
  pcmPlay.set(dev, state);
  holdVoice(dev);
  try {
    const FRAME = 640; // 20 ms mono 16 kHz 16-bit
    for (let off = 0; off + 1 < pcm.length; off += FRAME) {
      if (state.aborted || pcmPlay.get(dev) !== state) break;
      sendToSpeaker(dev, pcm.subarray(off, Math.min(pcm.length, off + FRAME)), { agc: false, eq: false, gainDb: 0 });
      await new Promise<void>((ok) => setTimeout(ok, 20));
    }
    await new Promise<void>((ok) => setTimeout(ok, 60));
  } finally {
    if (pcmPlay.get(dev) === state) pcmPlay.delete(dev);
    releaseVoice(dev);
  }
  return !state.aborted;
}
