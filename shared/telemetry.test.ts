import { describe, expect, test } from "bun:test";
import { countBucket, emptyUsage, sameUsage, TELEMETRY_COUNT_MAX, TELEMETRY_COUNTERS, TELEMETRY_HARNESSES, telemetryAgentVersion, telemetryCountsChange } from "./telemetry.ts";

describe("agent versions and answers", () => {
  test("normalizes agent versions and compares usage equality", () => {
    const { agents: _a, answers: _ans, ...older } = emptyUsage();
    expect([
      ["2.1.330", "0.171.0", "2.10", "02.01.3-beta", "1.4.2026", "v2.1", "2", "", null].map(telemetryAgentVersion),
      sameUsage(older, emptyUsage()),
      sameUsage(emptyUsage(), { ...emptyUsage(), answers: { terminal: 1 } }),
      sameUsage({ ...emptyUsage(), agents: { claude: { ovis: 1, other: 0, versions: [] } } }, { ...emptyUsage(), agents: { claude: { ovis: 0, other: 1, versions: [] } } }),
    ]).toEqual([["2.1", "0.171", "2.10", "2.1", "1.4", null, null, null, null], true, false, false]);
  });
});

describe("button counts", () => {
  test("buckets counts and keeps counter names sorted, unique, and lowercase", () => {
    expect([
      [0, 1, 2, 3, 9, 10, 29, 30, TELEMETRY_COUNT_MAX, -1, Number.NaN].map(countBucket),
      [...TELEMETRY_COUNTERS],
    ]).toEqual([[0, 1, 1, 2, 2, 3, 3, 4, 4, 0, 0], [...new Set(TELEMETRY_COUNTERS)].sort()]);
    for (const h of TELEMETRY_HARNESSES) { expect(TELEMETRY_COUNTERS).toContain(`view_chat_${h}`); expect(TELEMETRY_COUNTERS).toContain(`view_terminal_${h}`); }
    for (const name of TELEMETRY_COUNTERS) expect(name).toMatch(/^[a-z_]+$/);
  });

  test("validates browser count changes, generation, and rejects invalid shapes", () => {
    expect([
      telemetryCountsChange({ width: "narrow", add: { chat_send: 2, composer_rewind: 1 }, shown: ["view_switch_header", "composer", "future_panel", "composer"] }),
      telemetryCountsChange({ width: "wide", add: {}, shown: [] }),
      telemetryCountsChange({ width: "wide", add: { chat_send: 1 }, shown: [], generation: 4 })?.generation,
    ]).toEqual([{ width: "narrow", add: { chat_send: 2 }, shown: ["composer", "view_switch_header"] }, { width: "wide", add: {}, shown: [] }, 4]);
    for (const add of [{ chat_send: 0 }, { chat_send: 1.5 }, { chat_send: TELEMETRY_COUNT_MAX + 1 }, { chat_send: "3" }, { composer_rewind: -1 }, { composer_rewind: "fix the bug" }]) {
      expect(telemetryCountsChange({ width: "wide", add, shown: [] })).toBeNull();
    }
    for (const bad of [
      { width: "tablet", add: {}, shown: [] }, { width: "wide", add: [], shown: [] }, { width: "wide", add: {}, shown: "composer" },
      { width: "wide", add: {}, shown: [1] }, { width: "wide", add: {}, shown: [], pane: "w1:p1" }, { width: "wide", add: {} }, null,
      { width: "wide", add: {}, shown: [], tab: 2 },
      ...[-1, 1.5, "4", null].map((generation) => ({ width: "wide", add: {}, shown: [], generation })),
    ]) expect(telemetryCountsChange(bad)).toBeNull();
  });
});
