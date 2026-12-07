// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2026 minhquanghp86
// Licensed under the Apache License, Version 2.0 (see LICENSE).

/**
 * Trợ giúp YouTube trên tab đang hiện (thay khối `ytHelperJs` cũ trong deviceManager).
 *
 * Vì sao đổi (07/12/2026): YouTube bật màn "Trình chặn quảng cáo vi phạm Điều khoản dịch vụ" khi phát hiện
 * tua quảng cáo hoặc bấm nút không phải người thật. Bản cũ vừa `video.currentTime = duration - 0.1` vừa
 * `.click()` (sự kiện `isTrusted = false`) nên bị chặn. Bản này:
 *   - KHÔNG bao giờ tua `currentTime`, KHÔNG ẩn/xoá phần tử quảng cáo (chỉ đọc DOM);
 *   - chỉ bấm nút "Bỏ qua" / đóng banner khi nút ĐANG HIỆN thật, bằng chuột thật
 *     (CDP `Input.dispatchMouseEvent` → `isTrusted = true`), đúng toạ độ trả về;
 *   - gặp màn chặn quảng cáo thì bấm "Cho phép quảng cáo trên YouTube" (nút chính chủ của YouTube) để xem tiếp;
 *   - YouTube TV: vẫn bấm "Xem ở chế độ khách" như cũ (cũng bằng chuột thật).
 * Mỗi thao tác có giãn cách riêng (xem `YT_*`), không bấm lặp liên tục.
 */

export type YtPoint = [number, number];
export type YtAction = "wall" | "skip" | "close" | "guest" | "play";

/** Kết quả `ytHelperJs()` trả về (toạ độ CSS px trong viewport). */
export interface YtProbe {
  /** 1 = đang phát quảng cáo (`.ad-showing` / `.ad-interrupting`). */
  ad?: 1;
  /** Nút "Bỏ qua quảng cáo" đang hiện. */
  skip?: YtPoint;
  /** Nút đóng banner quảng cáo (overlay) đang hiện. */
  close?: YtPoint;
  /** Màn "Trình chặn quảng cáo vi phạm…" đang hiện. */
  wall?: YtPoint;
  /** Nút "Xem ở chế độ khách" của YouTube TV. */
  guest?: YtPoint;
  /** Video đang đứng (chỉ trả khi bật bỏ qua quảng cáo). */
  paused?: 1;
  /** Nút play của player (chỉ trả khi video đang đứng). */
  play?: YtPoint;
}

/** Giãn cách giữa các lần bấm (ms) — tránh bấm dồn dập và tránh YouTube coi là bot. */
export const YT_TICK_MS = 1500;
export const YT_SKIP_MS = 1200;
export const YT_CLOSE_MS = 4000;
export const YT_WALL_MS = 30_000;
export const YT_GUEST_MS = 5000;
export const YT_PLAY_MS = 3000;

export interface YtClickState {
  skipAt: number;
  closeAt: number;
  wallAt: number;
  guestAt: number;
  playAt: number;
  /** Đã thấy màn chặn ở nhịp trước — để bấm play sau khi màn chặn đóng (không tự phát khi người dùng tự dừng). */
  wallSeen: 0 | 1;
}

export function newYtClickState(): YtClickState {
  return { skipAt: 0, closeAt: 0, wallAt: 0, guestAt: 0, playAt: 0, wallSeen: 0 };
}

/**
 * Quyết định bấm gì ở nhịp này. Màn chặn quảng cáo ưu tiên tuyệt đối: khi nó hiện thì KHÔNG bấm nút phía sau
 * (modal chặn), và sau khi bấm "Cho phép quảng cáo" thì bấm play nếu video còn đứng.
 * Trả về state mới (không sửa state cũ).
 */
export function planYtClicks(p: YtProbe, s: YtClickState, now: number): { actions: YtAction[]; state: YtClickState } {
  const st: YtClickState = { ...s };
  const actions: YtAction[] = [];
  // 0 = chua bam lan nao (Date.now() that khong bao gio la 0).
  const due = (last: number, gap: number): boolean => !last || now - last >= gap;
  if (p.wall) {
    st.wallSeen = 1;
    if (due(st.wallAt, YT_WALL_MS)) {
      actions.push("wall");
      st.wallAt = now;
    }
    return { actions, state: st };
  }
  if (st.wallSeen) {
    if (p.paused && p.play && due(st.playAt, YT_PLAY_MS)) {
      actions.push("play");
      st.playAt = now;
    }
    st.wallSeen = 0;
  }
  if (p.skip && due(st.skipAt, YT_SKIP_MS)) {
    actions.push("skip");
    st.skipAt = now;
  }
  if (p.close && due(st.closeAt, YT_CLOSE_MS)) {
    actions.push("close");
    st.closeAt = now;
  }
  if (p.guest && due(st.guestAt, YT_GUEST_MS)) {
    actions.push("guest");
    st.guestAt = now;
  }
  return { actions, state: st };
}

/** Toạ độ của hành động; undefined nếu probe không có (phòng khi DOM đổi giữa 2 bước). */
export function ytPointOf(p: YtProbe, a: YtAction): YtPoint | undefined {
  return a === "wall" ? p.wall : a === "skip" ? p.skip : a === "close" ? p.close : a === "guest" ? p.guest : p.play;
}

/**
 * JS chạy trong tab (`Runtime.evaluate`). CHỈ ĐỌC DOM; trả toạ độ để server bấm bằng chuột thật.
 * Chỉ bấm nút đang hiện thật: có kích thước, không bị ẩn/trong suốt, không disabled và `elementFromPoint`
 * tại tâm trúng chính nó (không bị lớp khác che).
 */
export function ytHelperJs(skip: boolean, guest: boolean): string {
  return `(()=>{const o={};const h=location.hostname;
if(!/(^|\\.)youtube\\.com$/.test(h))return o;
const W=window.innerWidth||1024,H=window.innerHeight||600;
const box=e=>{try{return e.getBoundingClientRect()}catch(_){return null}};
const vis=e=>{if(!e||e.disabled||(e.getAttribute&&e.getAttribute('aria-disabled')==='true'))return false;
const r=box(e);if(!r||r.width<4||r.height<4)return false;
if(r.right<=0||r.bottom<=0||r.left>=W||r.top>=H)return false;
const s=getComputedStyle(e);if(!s||s.display==='none'||s.visibility==='hidden'||Number(s.opacity||1)<0.05)return false;
const x=Math.round(r.left+r.width/2),y=Math.round(r.top+r.height/2);
if(x<0||y<0||x>=W||y>=H)return false;
const t=document.elementFromPoint(x,y);
if(t&&!(t===e||e.contains(t)))return false;
return true};
const cen=e=>{const r=box(e);return [Math.round(r.left+r.width/2),Math.round(r.top+r.height/2)]};
const ad=!!(document.querySelector('.ad-showing,.ad-interrupting')||document.querySelector('.ytp-ad-player-overlay'));
if(${skip}){
  if(ad)o.ad=1;
  const sels=['.ytp-skip-ad-button','.ytp-ad-skip-button-modern','.ytp-ad-skip-button','.ytm-skip-ad-button'];
  for(const q of sels){const b=[...document.querySelectorAll(q)].find(vis);if(b){o.skip=cen(b);break}}
  const cb=[...document.querySelectorAll('.ytp-ad-overlay-close-button')].find(vis);
  if(cb)o.close=cen(cb);
  const wall=[...document.querySelectorAll('ytd-enforcement-message-view-model')].find(vis);
  if(wall){
    const bs=[...wall.querySelectorAll('button,[role="button"]')].filter(e=>vis(e)&&/cho\\s*ph[eé]p qu[aả]ng c[aá]o|allow (youtube )?ads/i.test(e.textContent||''));
    bs.sort((a,b)=>{const x=box(a),y=box(b);return x.width*x.height-y.width*y.height});
    if(bs[0])o.wall=cen(bs[0]);
    const v=document.querySelector('video');
    const pb=document.querySelector('.ytp-play-button');
    if(v&&v.paused&&vis(pb)){o.paused=1;o.play=cen(pb)}
  }else{
    const v=document.querySelector('video');
    const pb=document.querySelector('.ytp-play-button');
    if(v&&v.paused&&vis(pb)){o.paused=1;o.play=cen(pb)}
  }
}
if(${guest}&&location.pathname.indexOf('/tv')===0){
  const g=[...document.querySelectorAll('ytlr-button-renderer')].find(e=>vis(e)&&/ch\\u1ebf \\u0111\\u1ed9 kh\\u00e1ch|guest/i.test(e.textContent||''));
  if(g)o.guest=cen(g);
}
return o})()`;
}
