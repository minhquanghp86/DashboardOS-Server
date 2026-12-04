// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2026 minhquanghp86
// Licensed under the Apache License, Version 2.0 (see LICENSE).

import { describe, expect, it } from "vitest";
import { hash32, mapPointForRotation } from "./util.js";

describe("hash32", () => {
  it("phat hien thay doi chi o kenh G/B/A (loi cu chi doc byte 0/4/8/12)", () => {
    const base = Buffer.alloc(16, 0);
    for (const i of [1, 2, 3, 5, 6, 7, 9, 10, 11, 13, 14, 15]) {
      const altered = Buffer.from(base);
      altered[i] = 1;
      expect(hash32(altered), `byte ${i} phai doi hash`).not.toBe(hash32(base));
    }
  });
  it("cung noi dung -> cung hash; khac noi dung -> khac hash", () => {
    expect(hash32(Buffer.from("abc"))).toBe(hash32(Buffer.from("abc")));
    expect(hash32(Buffer.from("abc"))).not.toBe(hash32(Buffer.from("abd")));
  });
});

describe("mapPointForRotation", () => {
  it("rotation la (45) khong con tra undefined -> tra nguyen toa do", () => {
    expect(mapPointForRotation(10, 20, 480, 480, 45 as unknown as 0)).toEqual({ x: 10, y: 20 });
  });
});
