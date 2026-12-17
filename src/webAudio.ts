// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2026 minhquanghp86
// Licensed under the Apache License, Version 2.0 (see LICENSE).

// (17/12/2026) CHINH SACH TIENG CHROME/PULSEAUDIO GUI XUONG MAN (thuan, test duoc).
//
// Vi sao tach ra file rieng: tu 2.9.336 `webAudioWanted()` chi mo cho tab media (YouTube/IPTV/Media/Radio...).
// Nhu vay vo tinh chan luon AM CHUONG cua trang `call.html` / `door.html`: cac trang nay phat nhac chuong
// (/ringtone/call, /ringtone/door) va tieng tut cho bang <audio>/WebAudio cua Chromium, khong phai firmware
// PlaySound. Ket qua do that 17/12/2026 tren P4: bam chuong / goi den man khong co `[audiosrc] web=...` nao,
// loa im hoan toan. Bo sung: (1) dang do chuong/cuoc goi (dev.doorbell) hoac tab ung dung `call` luon duoc gui
// tieng Chrome; (2) am chuong duoc nhan them he so de ra loa dung muc "Am thong bao" (alert), khong phu thuoc
// "Am luong Video Web" (media_volume) cua P4.

/** Cac tab ma tieng Chrome la noi dung chinh (YouTube, IPTV, Media, Radio...). */
export const MEDIA_APP_KINDS = new Set(['youtube', 'yttv', 'music', 'radio', 'iptv', 'media', 'tiktok', 'vtvgo']);
/** Trang do chuong / ung dung cuoc goi: nhac chuong va tieng tut cho phat qua <audio>/WebAudio cua Chromium. */
export const RING_APP_KINDS = new Set(['call', 'doorbell']);

export interface TabAudioState {
  kind: string;
  mediaPlaying: boolean;
}

export interface WebAudioInput {
  /** Trang chuong / cuoc goi den dang mo tren man (dev.doorbell != null). */
  ringing: boolean;
  tabs: Iterable<TabAudioState>;
  activeKind: string | undefined;
}

/** Co gui tieng Chrome xuong man khong (xem `sendPanelAudio` trong audioOut.ts). */
export function webAudioWantedFor(s: WebAudioInput): boolean {
  if (s.ringing) return true;
  for (const t of s.tabs) if (t.mediaPlaying && MEDIA_APP_KINDS.has(t.kind)) return true;
  return !!s.activeKind && (MEDIA_APP_KINDS.has(s.activeKind) || RING_APP_KINDS.has(s.activeKind));
}

/**
 * He so nhan PCM tieng Chrome khi dang do chuong/cuoc goi den. Muc tieu la ra loa dung "Am thong bao" (alert, %)
 * bat ke media_volume cua P4 dang dat bao nhieu (media_volume la gain rieng tren media_spk_resampling_input:
 * vd alert=30%, media_volume=60% -> nhan 0.5 -> ra 30%). Binh thuong = 1 (khong doi tieng media).
 */
export function webAudioGainFor(alert: number, mediaVolume: number | null | undefined, ringing: boolean): number {
  if (!ringing) return 1;
  const a = Math.max(0, Math.min(100, Number(alert) || 0)) / 100;
  const raw = mediaVolume == null ? NaN : Number(mediaVolume);
  const m = Math.max(5, Math.min(100, Number.isFinite(raw) ? raw : 60)) / 100;
  return Math.max(0, Math.min(1, a / m));
}
