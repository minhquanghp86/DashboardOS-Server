// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2026 minhquanghp86
// Licensed under the Apache License, Version 2.0 (see LICENSE).

import { describe, expect, it } from "vitest";
import {
  YT_CLOSE_MS,
  YT_GUEST_MS,
  YT_SKIP_MS,
  YT_WALL_MS,
  YtProbe,
  newYtClickState,
  planYtClicks,
  ytHelperJs,
  ytPointOf,
} from "./youtubeHelper.js";

describe("bo qua quang cao YouTube — quyet dinh bam (07/12/2026)", () => {
  it("man chan quang cao uu tien: khong bam skip/close, 30 s moi bam lai", () => {
    const p: YtProbe = { wall: [100, 200], skip: [10, 10], close: [20, 20] };
    const r = planYtClicks(p, newYtClickState(), 1_000);
    expect(r.actions).toEqual(["wall"]);
    expect(r.state.wallSeen).toBe(1);
    const wait = planYtClicks(p, r.state, 1_000 + YT_WALL_MS - 1);
    expect(wait.actions).toEqual([]);
    expect(planYtClicks(p, wait.state, 1_000 + YT_WALL_MS).actions).toEqual(["wall"]);
  });

  it("sau man chan: bam play dung mot lan de xem tiep", () => {
    const walled = planYtClicks({ wall: [5, 5] }, newYtClickState(), 1_000);
    expect(walled.actions).toEqual(["wall"]);
    const probe: YtProbe = { paused: 1, play: [320, 300] };
    const r = planYtClicks(probe, walled.state, 2_000);
    expect(r.actions).toEqual(["play"]);
    expect(r.state.wallSeen).toBe(0);
    expect(planYtClicks(probe, r.state, 3_000).actions).toEqual([]);
  });

  it("khong tu phat khi nguoi dung tu dung (chua tung thay man chan)", () => {
    expect(planYtClicks({ paused: 1, play: [1, 2] }, newYtClickState(), 1_000).actions).toEqual([]);
  });

  it("gian cach tung nut: skip 1,2 s; close 4 s; guest 5 s", () => {
    expect(planYtClicks({ skip: [5, 6], close: [7, 8], guest: [9, 10] }, newYtClickState(), 1_000).actions).toEqual([
      "skip",
      "close",
      "guest",
    ]);
    const s0 = newYtClickState();
    let r = planYtClicks({ skip: [5, 6] }, s0, 1_000);
    expect(r.actions).toEqual(["skip"]);
    expect(planYtClicks({ skip: [5, 6] }, r.state, 1_000 + YT_SKIP_MS - 1).actions).toEqual([]);
    expect(planYtClicks({ skip: [5, 6] }, r.state, 1_000 + YT_SKIP_MS).actions).toEqual(["skip"]);
    r = planYtClicks({ close: [7, 8] }, s0, 1_000);
    expect(r.actions).toEqual(["close"]);
    expect(planYtClicks({ close: [7, 8] }, r.state, 1_000 + YT_CLOSE_MS - 1).actions).toEqual([]);
    expect(planYtClicks({ close: [7, 8] }, r.state, 1_000 + YT_CLOSE_MS).actions).toEqual(["close"]);
    r = planYtClicks({ guest: [9, 10] }, s0, 1_000);
    expect(r.actions).toEqual(["guest"]);
    expect(planYtClicks({ guest: [9, 10] }, r.state, 1_000 + YT_GUEST_MS - 1).actions).toEqual([]);
    expect(planYtClicks({ guest: [9, 10] }, r.state, 1_000 + YT_GUEST_MS).actions).toEqual(["guest"]);
  });

  it("khong co toa do thi khong bam", () => {
    const p: YtProbe = { skip: [1, 1], close: [2, 2], wall: [3, 3] };
    expect(ytPointOf(p, "skip")).toEqual([1, 1]);
    expect(ytPointOf(p, "wall")).toEqual([3, 3]);
    expect(ytPointOf({}, "play")).toBeUndefined();
    expect(ytPointOf({}, "wall")).toBeUndefined();
  });
});

describe("ytHelperJs — chi doc DOM, khong tua, khong .click()", () => {
  const js = ytHelperJs(true, true);

  it("khong tua currentTime va khong goi .click() (bi YouTube danh dau isTrusted=false)", () => {
    expect(js).not.toContain("currentTime");
    expect(js).not.toContain(".click(");
  });

  it("khong an/xoa phan tu quang cao", () => {
    expect(js).not.toContain(".remove(");
    expect(js).not.toContain(".style.");
    expect(js).not.toContain(".hidden");
  });

  it("biet nut Bo qua moi cua YouTube, man chan, banner va che do khach", () => {
    for (const s of [
      ".ytp-skip-ad-button",
      ".ytp-ad-skip-button-modern",
      ".ytp-ad-skip-button",
      ".ytm-skip-ad-button",
      ".ytp-ad-overlay-close-button",
      "ytd-enforcement-message-view-model",
      "ytlr-button-renderer",
    ]) {
      expect(js).toContain(s);
    }
    expect(js).toContain("elementFromPoint");
    expect(js).toContain("allow (youtube )?ads");
  });

  it("chi tra khi nut dang hien that (kich thuoc, opacity, khong disabled, khong bi che)", () => {
    expect(js).toContain("r.width<4");
    expect(js).toContain("opacity");
    expect(js).toContain("aria-disabled");
    expect(js).toContain("contains(t)");
  });
});
