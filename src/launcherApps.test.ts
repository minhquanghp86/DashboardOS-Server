// SPDX-License-Identifier: Apache-2.0
//
// Copyright (c) 2026 minhquanghp86
// Licensed under the Apache License, Version 2.0 (see LICENSE).

import { describe, expect, it } from "vitest";
import { buildLauncherApps } from "./launcherApps.js";

describe("buildLauncherApps (25/09/2026: menu chia nhom)", () => {
  it("du 3 nhom, ung dung HA chi khi co homeUrl", () => {
    const withHome = buildLauncherApps("http://192.168.1.2:8123/dashboard-mobile/3");
    expect(new Set(withHome.map(a => a.group))).toEqual(new Set(["nha", "giai_tri", "tien_ich"]));
    // (14/10/2026) Media = ung dung rieng (public/media.html), van chi khi co Home Assistant.
    expect(withHome.find(a => a.kind === "media")?.url).toMatch(/\/media\.html$/);
    // (27/09/2026) Bo "Nang luong", thay bang Solar (trang rieng cua nguoi dung)
    expect(withHome.some(a => a.kind === "energy")).toBe(false);
    // (09/10/2026) "Solar" la ung dung chung, dia chi mac dinh trong (nguoi dung dien trong Menu panel).
    expect(withHome.find(a => a.id === "solar")?.url).toMatch(/no-url\.html/);
    const noHome = buildLauncherApps(undefined);
    expect(noHome.some(a => a.id === "home" || a.kind === "media")).toBe(false);
  });
  it("(24/12/2026) nut Tro ly: chi hien tren man co voice (?va=1, P4)", () => {
    const p4 = buildLauncherApps("http://192.168.1.2:8123/dashboard-mobile/3", true, true, true);
    const a = p4.find(x => x.id === "assistant");
    expect(a?.label).toBe("Trợ lý");
    expect(a?.kind).toBe("assistant");
    expect(a?.color).toBe("#6366f1");
    expect(buildLauncherApps("http://192.168.1.2:8123/dashboard-mobile/0", false, true, false).some(x => x.id === "assistant")).toBe(false);
  });
  it('(30/12/2026) GĐ1: Them app Tro ly Xiaozhi (web, chi man co voice), giu ca Tro ly native', () => {
    const p4 = buildLauncherApps("http://192.168.1.2:8123/dashboard-mobile/3", true, true, true);
    const native = p4.find(x => x.id === "assistant");
    const xz = p4.find(x => x.id === "xiaozhi");
    expect(native?.label).toBe("Trợ lý");
    expect(xz?.label).toBe("Trợ lý Xiaozhi");
    expect(xz?.kind).toBe("xiaozhi");
    expect(xz?.url).toMatch(/\/xiaozhi\.html$/);
    expect(p4.filter(x => ["assistant", "xiaozhi"].includes(x.id))).toHaveLength(2);
    expect(buildLauncherApps("http://192.168.1.2:8123/dashboard-mobile/0", false, true, false).some(x => x.id === "xiaozhi")).toBe(false);
  });

});
