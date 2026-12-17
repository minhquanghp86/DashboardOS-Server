// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2026 minhquanghp86
// Licensed under the Apache License, Version 2.0 (see LICENSE).

// (17/12/2026) CHONG HOI QUY: am chuong cuoc goi/chuong cua phat qua Chromium (<audio>/WebAudio) phai duoc
// gui xuong loa P4 du khong co tab media nao; va khi dang do chuong thi nhan PCM theo muc "Am thong bao"
// (alert) thay vi am luong media. Xem src/webAudio.ts + src/audioOut.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  sendAudioFrame: vi.fn((_dev: string, _pcm: Buffer) => true),
  webAudioWanted: vi.fn(() => true),
  webAudioGain: vi.fn(() => 1),
}));

vi.mock('./deviceManager.js', () => ({
  broadcaster: { sendAudioFrame: mock.sendAudioFrame },
  webAudioWanted: mock.webAudioWanted,
  webAudioGain: mock.webAudioGain,
}));

import { resetAudioSrc, scalePcm, sendPanelAudio, audioSrcStats } from './audioOut.js';
import { MEDIA_APP_KINDS, RING_APP_KINDS, webAudioGainFor, webAudioWantedFor } from './webAudio.js';

describe('webAudioWantedFor — chon tab duoc gui tieng Chrome', () => {
  it('dang do chuong / cuoc goi den -> luon gui (ke ca chua co tab media)', () => {
    expect(webAudioWantedFor({ ringing: true, tabs: [], activeKind: 'ha' })).toBe(true);
  });
  it('tab media dang phat (ke ca o nen) -> gui', () => {
    expect(webAudioWantedFor({ ringing: false, tabs: [{ kind: 'youtube', mediaPlaying: true }], activeKind: 'ha' })).toBe(true);
    for (const kind of MEDIA_APP_KINDS) {
      expect(webAudioWantedFor({ ringing: false, tabs: [{ kind, mediaPlaying: true }], activeKind: 'ha' })).toBe(true);
    }
  });
  it('tab media dang hien (chua bao phat) -> gui', () => {
    for (const kind of MEDIA_APP_KINDS) {
      expect(webAudioWantedFor({ ringing: false, tabs: [], activeKind: kind })).toBe(true);
    }
  });
  it('ung dung Cuoc goi / trang chuong dang hien -> gui (tieng tut cho / nhac chuong)', () => {
    for (const kind of RING_APP_KINDS) {
      expect(webAudioWantedFor({ ringing: false, tabs: [], activeKind: kind })).toBe(true);
    }
  });
  it('tab media o nen nhung KHONG phat + tab hien la trang thuong -> khong gui', () => {
    expect(webAudioWantedFor({
      ringing: false,
      tabs: [{ kind: 'youtube', mediaPlaying: false }],
      activeKind: 'ha',
    })).toBe(false);
  });
});

describe('webAudioGainFor — am chuong theo muc Am thong bao', () => {
  it('dang do chuong: alert=30%, media=60% -> nhan 0.5 (ra 30%)', () => {
    expect(webAudioGainFor(30, 60, true)).toBeCloseTo(0.5, 5);
  });
  it('media=100% -> nhan dung alert', () => {
    expect(webAudioGainFor(30, 100, true)).toBeCloseTo(0.3, 5);
  });
  it('alert cao hon media -> gioi han 1 (khong khuech dai)', () => {
    expect(webAudioGainFor(80, 50, true)).toBe(1);
  });
  it('alert=0 -> 0; khong do chuong -> 1', () => {
    expect(webAudioGainFor(0, 60, true)).toBe(0);
    expect(webAudioGainFor(30, 60, false)).toBe(1);
  });
  it('chua biet media volume -> coi nhu 60%', () => {
    expect(webAudioGainFor(30, null, true)).toBeCloseTo(0.5, 5);
  });
});

describe('scalePcm — nhan bien do PCM s16le', () => {
  it('nhan doi bien do va giu nguyen do dai byte', () => {
    const b = Buffer.alloc(4);
    b.writeInt16LE(10000, 0);
    b.writeInt16LE(-20000, 2);
    const o = scalePcm(b, 0.5);
    expect(o.length).toBe(4);
    expect(o.readInt16LE(0)).toBe(5000);
    expect(o.readInt16LE(2)).toBe(-10000);
  });
  it('gain >= 1 tra nguyen buffer goc; gain 0 -> im lang', () => {
    const b = Buffer.alloc(4, 0x7f);
    expect(scalePcm(b, 1)).toBe(b);
    expect(scalePcm(b, 0).equals(Buffer.alloc(4))).toBe(true);
  });
  it('giu byte le cuoi (neu co) va khong tran int16', () => {
    const b = Buffer.alloc(3);
    b.writeInt16LE(32767, 0);
    b[2] = 0x5a;
    const o = scalePcm(b, 0.999);
    expect(o.length).toBe(3);
    expect(o.readInt16LE(0)).toBeLessThanOrEqual(32767);
    expect(o[2]).toBe(0x5a);
  });
});

describe('sendPanelAudio nguon web — noi day webAudioWanted/webAudioGain', () => {
  beforeEach(() => {
    mock.sendAudioFrame.mockClear();
    mock.webAudioWanted.mockReset().mockReturnValue(true);
    mock.webAudioGain.mockReset().mockReturnValue(1);
    resetAudioSrc();
  });

  it('bi chan khi webAudioWanted=false (khong gui khung)', () => {
    mock.webAudioWanted.mockReturnValue(false);
    expect(sendPanelAudio('p4-bep', Buffer.alloc(640, 1), 'web')).toBe(false);
    expect(mock.sendAudioFrame).not.toHaveBeenCalled();
  });

  it('gui PCM da nhan theo webAudioGain=0.5 khi dang do chuong', () => {
    mock.webAudioGain.mockReturnValue(0.5);
    const b = Buffer.alloc(4);
    b.writeInt16LE(10000, 0);
    b.writeInt16LE(-20000, 2);
    expect(sendPanelAudio('p4-bep', b, 'web')).toBe(true);
    expect(mock.sendAudioFrame).toHaveBeenCalledTimes(1);
    const sent = mock.sendAudioFrame.mock.calls[0][1] as Buffer;
    expect(sent.readInt16LE(0)).toBe(5000);
    expect(sent.readInt16LE(2)).toBe(-10000);
    expect(audioSrcStats().web).toBe(1);
  });
});
