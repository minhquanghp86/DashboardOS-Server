// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2026 minhquanghp86
// Licensed under the Apache License, Version 2.0 (see LICENSE).

// (02/01/2027) Sửa URL kênh VTV hỏng từ nguồn ngoài (vuminhthanh12/vmttv).
//
// Nguồn vmttv trỏ phần lớn kênh VTV tới `https://vmttv.dpdns.org/tv360/?id=...` — máy chủ worker đã hỏng
// (302 sang Error.mp4 / 404 / không kết nối được). VTV1/VTV5 dùng freem3u nên lúc được lúc không. Luồng chính thức
// VTV Digital `https://vtvgolive-sctvdrm.vtvdigital.vn/manifest/<slug>/master.m3u8` vẫn chạy HLS thường (không DRM),
// VTV1–VTV9 + VTV5 Tây Nam Bộ/Tây Nguyên (trả 200, segment TS 200). Tự thay URL theo `tvg-id` hoặc tên kênh; giữ id
// kênh để danh sách yêu thích/gần đây không đổi. VTV10 không có trong bảng (VTV Digital trả 400 — vẫn phụ thuộc nguồn).
import type { Channel } from './iptv.js';

export const VTV_DIGITAL_BASE = 'https://vtvgolive-sctvdrm.vtvdigital.vn/manifest/';

/** slug VTV Digital theo tên kênh (đã bỏ dấu, chữ thường). */
const BY_NAME: Record<string, string> = {
  'vtv1': 'vtv1',
  'vtv2': 'vtv2',
  'vtv3': 'vtv3',
  'vtv4': 'vtv4',
  'vtv5': 'vtv5',
  'vtv5 tay nam bo': 'vtv5tnb',
  'vtv5 tay nguyen': 'vtv5tn',
  'vtv6': 'vtv6',
  'vtv7': 'vtv7',
  'vtv8': 'vtv8',
  'vtv9': 'vtv9',
};

/** slug theo tvg-id (không dấu, chữ thường). */
const BY_ID: Record<string, string> = {
  'vtv1hd': 'vtv1',
  'vtv2hd': 'vtv2',
  'vtv3hd': 'vtv3',
  'vtv4hd': 'vtv4',
  'vtv5hd': 'vtv5',
  'vtv5hdtnb': 'vtv5tnb',
  'vtv5hdtn': 'vtv5tn',
  'vtv6hd': 'vtv6',
  'vtv7hd': 'vtv7',
  'vtv8hd': 'vtv8',
  'vtv9hd': 'vtv9',
};

const QUALITY_SUFFIX = /\s+(hd|fhd|fullhd|uhd|4k|sd)$/;

function normalize(raw: string): string {
  return raw.trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ').trim();
}

/** slug VTV Digital theo tvg-id hoặc tên kênh (null = không phải kênh VTV được hỗ trợ). */
export function vtvSlug(channel: Pick<Channel, 'name' | 'tvgId'>): string | null {
  if (channel.tvgId) {
    const id = normalize(channel.tvgId);
    if (BY_ID[id]) return BY_ID[id];
  }
  const name = normalize(channel.name).replace(QUALITY_SUFFIX, '');
  if (BY_NAME[name]) return BY_NAME[name];
  return null;
}

/** Thay URL kênh VTV bằng luồng VTV Digital (bỏ header/ClearKey/DASH cũ). Không phải VTV → trả nguyên. */
export function repairVtvChannel(channel: Channel): Channel {
  const slug = vtvSlug(channel);
  if (!slug) return channel;
  const fixed = VTV_DIGITAL_BASE + slug + '/master.m3u8';
  if (channel.url === fixed && channel.kind === 'hls' && !channel.drm && !channel.ck && !channel.headers) return channel;
  return { ...channel, url: fixed, kind: 'hls', headers: undefined, drm: undefined, ck: undefined };
}
