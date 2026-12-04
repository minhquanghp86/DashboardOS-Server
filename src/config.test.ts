// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2026 minhquanghp86
// Licensed under the Apache License, Version 2.0 (see LICENSE).

import { describe, expect, it } from "vitest";
import { deviceConfigsEqual, makeConfigFromParams } from "./config.js";

describe("co half cua firmware", () => {
  const cfg = (q: string) => makeConfigFromParams(new URLSearchParams("w=480&h=480&" + q));
  it("half=1: nhan duoc khung nua (P4), khong ep cho moi video", () => {
    expect(cfg("half=1")).toMatchObject({ halfScale: true, halfVideo: false });
  });
  it("half=2: nhan duoc VA muon khung nua cho moi video (S3)", () => {
    expect(cfg("half=2")).toMatchObject({ halfScale: true, halfVideo: true });
  });
  it("khong co half: firmware cu", () => {
    expect(cfg("")).toMatchObject({ halfScale: false, halfVideo: false });
  });
  it("co dinh theo firmware: khong lam doi deviceConfigsEqual", () => {
    expect(deviceConfigsEqual(cfg("half=2"), cfg(""))).toBe(true);
  });
});

// (04/12/2026) Rà soát toàn dự án: chặn tham số gây lỗi/sập.
describe("validate tham so thiet bi", () => {
  const cfg = (q: string) => makeConfigFromParams(new URLSearchParams("w=480&h=480&" + q));
  it("rotation chi nhan 0/90/180/270", () => {
    expect(() => cfg("r=45")).toThrow(/rotation/);
    expect(cfg("r=90").rotation).toBe(90);
    expect(cfg("r=270").rotation).toBe(270);
  });
  it("w/h qua lon bi tu choi", () => {
    expect(() => makeConfigFromParams(new URLSearchParams("w=40000&h=480"))).toThrow(/qua lon/);
    expect(() => makeConfigFromParams(new URLSearchParams("w=480&h=9000"))).toThrow(/qua lon/);
  });
  it("mbpm qua nho duoc nang len san (khong lam cap am)", () => {
    expect(cfg("mbpm=1").maxBytesPerMessage).toBeGreaterThanOrEqual(1024);
  });
});
