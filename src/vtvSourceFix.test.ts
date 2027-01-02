// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2026 minhquanghp86
// Licensed under the Apache License, Version 2.0 (see LICENSE).

import { describe, expect, it } from "vitest";
import { repairVtvChannel, vtvSlug, VTV_DIGITAL_BASE } from "./vtvSourceFix.js";
import { parseM3u, type Channel } from "./iptv.js";

function ch(name: string, url = "https://example.test/old", extra: Partial<Channel> = {}): Channel {
  return { id: "x", name, url, kind: "auto", groups: ["VTV"], list: "vmttv", ...extra };
}

describe("VtvSourceFix (02/01/2027)", () => {
  it("nhận diện VTV1–VTV9 và VTV5 Tây Nam Bộ/Tây Nguyên theo tên, bỏ hậu tố chất lượng", () => {
    expect(vtvSlug({ name: "VTV1" })).toBe("vtv1");
    expect(vtvSlug({ name: "VTV2 HD" })).toBe("vtv2");
    expect(vtvSlug({ name: "VTV3 FHD" })).toBe("vtv3");
    expect(vtvSlug({ name: "VTV5 Tây Nam Bộ" })).toBe("vtv5tnb");
    expect(vtvSlug({ name: "VTV5 Tây Nguyên" })).toBe("vtv5tn");
    expect(vtvSlug({ name: "VTV6 4K" })).toBe("vtv6");
    expect(vtvSlug({ name: "VTV10" })).toBeNull();
    expect(vtvSlug({ name: "VTVPrime 1" })).toBeNull();
  });

  it("nhận diện theo tvg-id", () => {
    expect(vtvSlug({ name: "Kênh 1", tvgId: "vtv1hd" })).toBe("vtv1");
    expect(vtvSlug({ name: "Bất kỳ", tvgId: "VTV3HD" })).toBe("vtv3");
    expect(vtvSlug({ name: "Bất kỳ", tvgId: "vtv5hdtnb" })).toBe("vtv5tnb");
    expect(vtvSlug({ name: "Bất kỳ", tvgId: "vtv5hdtn" })).toBe("vtv5tn");
    expect(vtvSlug({ name: "Bất kỳ", tvgId: "vtv10hd" })).toBeNull();
  });

  it("thay URL, ép kind hls, bỏ DRM/ClearKey/header cũ", () => {
    const old = ch("VTV3", "https://vmttv.dpdns.org/tv360/?id=vtv3", {
      kind: "dash", drm: true, ck: { keys: { a: "b" } }, headers: { Referer: "https://x" }, tvgId: "vtv3hd",
    });
    const fixed = repairVtvChannel(old);
    expect(fixed.url).toBe(VTV_DIGITAL_BASE + "vtv3/master.m3u8");
    expect(fixed.kind).toBe("hls");
    expect(fixed.drm).toBeUndefined();
    expect(fixed.ck).toBeUndefined();
    expect(fixed.headers).toBeUndefined();
    expect(fixed.id).toBe("x");
    expect(fixed.name).toBe("VTV3");
  });

  it("giữ nguyên kênh không phải VTV và kênh đã đúng URL", () => {
    const cnn = ch("CNN", "https://example.test/cnn.m3u8", { kind: "hls" });
    expect(repairVtvChannel(cnn)).toBe(cnn);
    const ok = ch("VTV2", VTV_DIGITAL_BASE + "vtv2/master.m3u8", { kind: "hls" });
    expect(repairVtvChannel(ok)).toBe(ok);
  });

  it("parseM3u giữ tvg-id để sửa được cả khi tên kênh bất thường", () => {
    const m3u = `#EXTM3U\n#EXTINF:-1 tvg-id="vtv2hd" group-title="VTV",Kênh hai\nhttps://vmttv.dpdns.org/tv360/?id=vtv2\n`;
    const p = parseM3u(m3u, "vmttv");
    expect(p.channels[0].tvgId).toBe("vtv2hd");
    const fixed = repairVtvChannel(p.channels[0]);
    expect(fixed.url).toBe(VTV_DIGITAL_BASE + "vtv2/master.m3u8");
  });
});
