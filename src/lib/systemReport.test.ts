import { describe, expect, it } from "bun:test";
import type { SystemReport } from "../../shared/system.ts";
import { formatPercentValue, fullestDisk, parseSystemReport } from "./systemReport.ts";

const good: SystemReport = {
  sampled_at: 1, platform: "linux", uptime_s: 100, cpu_count: 4, cpu_percent: 12.5,
  memory: { used: 1, total: 2, percent: 50 }, load: [0.1, 0.2, 0.3],
  disks: [{ path: "/", used: 1, total: 2, percent: 50 }],
};

describe("system formatting", () => {
  it("shows a missing percent as a dash, not 0%", () => {
    expect(formatPercentValue(null)).toBe("—");
    expect(formatPercentValue(41.6)).toBe("42%");
  });

  it("picks the fullest disk", () => {
    expect(fullestDisk([])).toBeNull();
    const disks = [{ path: "/", used: 1, total: 2, percent: 50 }, { path: "/home", used: 9, total: 10, percent: 90 }];
    expect(fullestDisk(disks)?.path).toBe("/home");
  });
});

describe("parseSystemReport", () => {
  it("accepts what the server sends, with the nullable fields null", () => {
    expect(parseSystemReport(good)).toEqual(good);
    expect(parseSystemReport({ ...good, cpu_percent: null, memory: null, load: null, disks: [] })).not.toBeNull();
  });

  it("refuses an answer the sidebar could not draw, instead of throwing later", () => {
    for (const bad of [null, "x", [], {}, { ...good, disks: null }, { ...good, load: "x" }, { ...good, load: [1, 2] }, { ...good, memory: { used: "a", total: 2, percent: 1 } },
      { ...good, cpu_percent: 140 }, { ...good, cpu_percent: Number.NaN }, { ...good, cpu_count: 0 }, { ...good, disks: [{ path: 1, used: 1, total: 2, percent: 1 }] }]) {
      expect(parseSystemReport(bad)).toBeNull();
    }
  });

  it("cuts a list longer than a PC can have and names an unknown platform other", () => {
    const disks = Array.from({ length: 9 }, (_, i) => ({ path: `/d${i}`, used: 1, total: 2, percent: 50 }));
    expect(parseSystemReport({ ...good, disks })?.disks).toHaveLength(4);
    expect(parseSystemReport({ ...good, platform: "plan9" })?.platform).toBe("other");
  });
});
