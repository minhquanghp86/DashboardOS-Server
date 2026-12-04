// SPDX-License-Identifier: Apache-2.0 AND MIT
//
// Portions Copyright (c) 2025 strange_v - MIT License (see LICENSE-MIT).
// Modifications Copyright (c) 2026 minhquanghp86 - Apache License 2.0 (see LICENSE).
//
// Derived from strange-v/RemoteWebViewServer. THIS FILE HAS BEEN MODIFIED.

export function hash32(buf: Buffer): number {
  // (04/12/2026) FNV-1a tren TOAN BO byte. Ban cu chi doc byte 0/4/8/12 cua moi 16 byte (4 byte anh xa cua
  // 4 pixel) nen thay doi chi o kenh G/B/A bi coi la "khong doi" -> vung do khong bao gio duoc gui lai.
  // Dung Math.imul de nhan 32-bit dung (h * 0x01000193 vuot 2^53 -> mat do chinh xac).
  let h = 0x811C9DC5 >>> 0;
  for (let i = 0; i < buf.length; i++) {
    h ^= buf[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export type Rotation = 0 | 90 | 180 | 270;

export function getRotatedDimensions(
  width: number,
  height: number,
  rotation: Rotation
): { width: number; height: number } {
  if (rotation === 90 || rotation === 270) {
    return { width: height, height: width };
  }
  return { width, height };
}

export function mapPointForRotation(
  xd: number, yd: number,
  srcW: number, srcH: number, // розмір сторінки у Chrome (до ротації)
  rotation: Rotation
): { x: number; y: number } {
  switch (rotation) {
    case 0:   return { x: xd,            y: yd };
    case 90:  return { x: yd,            y: srcH - 1 - xd };
    case 180: return { x: srcW - 1 - xd, y: srcH - 1 - yd };
    case 270: return { x: srcW - 1 - yd, y: xd };
    // (04/12/2026) Gia tri la (vd ?r=45) khong con lam ham tra undefined -> cham bi chet.
    default:  return { x: xd, y: yd };
  }
}
