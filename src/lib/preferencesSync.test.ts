import { describe, expect, it } from "bun:test";
import { paneStorageId } from "../../shared/machines.ts";
import { prunePaneMutes } from "./paneMutes.ts";
import { preferencesChange, takePreferences, type Baseline, type Local } from "./preferencesSync.ts";
import { DEFAULT_SETTINGS, sanitizeSettings, sharedSettings, type Settings } from "./settings.ts";

const base = (settings: Settings, pins: readonly string[] | null, muted: readonly string[] | null = null, tabLabels?: Record<string, string> | null): Baseline =>
  ({ settings: sharedSettings(settings), pins, muted, ...(tabLabels !== undefined ? { tabLabels } : {}) });
const local = (settings: Settings, pins: readonly string[], muted: readonly string[] | null = null, tabLabels?: Record<string, string>): Local =>
  ({ settings, pins, muted, ...(tabLabels !== undefined ? { tabLabels } : {}) });
const light: Settings = { ...DEFAULT_SETTINGS, theme: "light" };
const connected = (id: string, panes: string[]) => ({ id, state: "connected" as const, snapshot: { panes: panes.map((pane_id) => ({ pane_id })) } as never });

describe("preferences sync", () => {
  it("replaces pre-upgrade view policy and merges agentPermissions per agent", () => {
    const cached: Settings = { ...DEFAULT_SETTINGS, agentHarnessTool: { level: "view", depth: 1, harnesses: [] } };
    const taken = takePreferences(base(cached, null), local(cached, []), { revision: 0, settings: { agentHarnessTool: DEFAULT_SETTINGS.agentHarnessTool } }, null);
    expect(taken.patch.agentHarnessTool).toEqual(DEFAULT_SETTINGS.agentHarnessTool);
    expect(preferencesChange(taken.base, local({ ...cached, ...taken.patch }, []))).toBeNull();

    const before: Settings = { ...DEFAULT_SETTINGS, agentPermissions: { copilot: "on" } };
    const mine: Settings = { ...before, agentPermissions: { copilot: "on", grok: "plan" } };
    const merged = takePreferences(base(before, null), local(mine, []), { revision: 2, settings: { agentPermissions: {} } }, null);
    expect(merged.patch.agentPermissions).toEqual({ grok: "plan" });
    expect(preferencesChange(merged.base, local({ ...mine, ...merged.patch }, []))?.settings).toEqual({ agentPermissions: { grok: "plan" } });
  });

  it("syncs tab labels key-by-key, preserves re-learned labels over stale ones (#2682), and respects autoTabNames / legacy servers", () => {
    const known = base(DEFAULT_SETTINGS, [], [], { "w1:p1|t1": "Server" });
    expect(preferencesChange(known, local(DEFAULT_SETTINGS, [], [], { "w1:p1|t1": "Server", "w1:p2|t2": "Learned" }))).toEqual({ settings: {}, tab_labels: { "w1:p2|t2": "Learned" } });
    expect(preferencesChange(known, local(DEFAULT_SETTINGS, [], [], {}))).toBeNull();
    expect(preferencesChange(known, local(light, [], [], {}))).toEqual({ settings: { theme: "light" }, tab_labels_removed: ["w1:p1|t1"] });
    expect(preferencesChange(known, local(DEFAULT_SETTINGS, [], [], { "w1:p1|t1": "Server" }))).toBeNull();

    const stale = base(DEFAULT_SETTINGS, [], [], { "w1:p1|t1": "@/Users/example/Library/\u2026" });
    expect(preferencesChange(stale, local(DEFAULT_SETTINGS, [], [], { "w1:p1|t1": "Fix footer" }))).toEqual({ settings: {}, tab_labels: { "w1:p1|t1": "Fix footer" }, tab_labels_removed: ["w1:p1|t1"] });
    expect(preferencesChange(stale, local(DEFAULT_SETTINGS, [], [], {}))).toBeNull();

    const b2 = base(DEFAULT_SETTINGS, [], [], { "w1:p1|t1": "One", "w1:p2|t2": "Two" });
    const m2 = local(DEFAULT_SETTINGS, [], [], { "w1:p2|t2": "Two", "w1:p3|t3": "Three" });
    const t2 = takePreferences(b2, m2, { revision: 2, settings: {}, pins: [], muted_panes: [], tab_labels: { "w1:p1|t1": "One", "w1:p2|t2": "Two", "w1:p4|t4": "Four" } }, null);
    expect(t2.tabLabels).toEqual({ "w1:p2|t2": "Two", "w1:p4|t4": "Four", "w1:p3|t3": "Three" });
    expect(preferencesChange(t2.base, { ...m2, tabLabels: t2.tabLabels! })).toEqual({ settings: {}, tab_labels: { "w1:p3|t3": "Three" }, tab_labels_removed: ["w1:p1|t1"] });
    expect(takePreferences(b2, { ...m2, tabLabels: b2.tabLabels! }, { revision: 3, settings: {}, pins: [], muted_panes: [] }, null).tabLabels).toEqual({});

    const staleVal = "See @/Users/example/Library/\u2026";
    const t3 = takePreferences(base(DEFAULT_SETTINGS, [], [], { "w1:p1|t1": staleVal }), local(DEFAULT_SETTINGS, [], [], { "w1:p1|t1": "Fix footer" }),
      { revision: 2, settings: {}, pins: [], muted_panes: [], tab_labels: { "w1:p1|t1": staleVal, "w1:p2|t2": "Two" } }, null);
    expect(t3.tabLabels).toEqual({ "w1:p1|t1": "Fix footer", "w1:p2|t2": "Two" });
    expect(preferencesChange(t3.base, local(DEFAULT_SETTINGS, [], [], t3.tabLabels!))).toEqual({ settings: {}, tab_labels: { "w1:p1|t1": "Fix footer" }, tab_labels_removed: ["w1:p1|t1"] });

    const off = { ...DEFAULT_SETTINGS, autoTabNames: false };
    expect(preferencesChange(base(off, [], [], {}), local(off, [], [], { "w1:p1|t1": "Unsent" }))).toBeNull();
    expect(takePreferences(base(DEFAULT_SETTINGS, [], [], {}), local(DEFAULT_SETTINGS, [], [], { "w1:p1|t1": "Unsent" }), { revision: 2, settings: { autoTabNames: false }, pins: [], muted_panes: [] }, null).tabLabels).toEqual({});

    const old = base(DEFAULT_SETTINGS, [], [], null);
    const mineOld = local(DEFAULT_SETTINGS, [], [], { "w1:p1|t1": "Mine" });
    expect(preferencesChange(old, mineOld)).toBeNull();
    const tOld = takePreferences(old, mineOld, { revision: 4, settings: {}, pins: [], muted_panes: [] }, null);
    expect([tOld.tabLabels, tOld.base.tabLabels]).toEqual([null, null]);
  });

  it("sends only changed shared settings and pins, waiting when server pins are unknown", () => {
    const known = base(DEFAULT_SETTINGS, ["local:w1:p1"]);
    expect(preferencesChange(known, local({ ...DEFAULT_SETTINGS, terminalFontSize: 20, alertsOn: false, wrapCode: true, diffStyle: "split" }, ["local:w1:p1"]))).toBeNull();
    expect(preferencesChange(known, local({ ...light, terminalFontSize: 20, wrapCode: true, diffStyle: "split" }, ["local:w1:p1"]))).toEqual({ settings: { theme: "light" } });
    expect(preferencesChange(known, local(DEFAULT_SETTINGS, []))).toEqual({ settings: {}, pins: [] });
    expect(preferencesChange(known, local({ ...DEFAULT_SETTINGS, usageOrder: ["claude"] }, ["local:w1:p1"]))).toEqual({ settings: { usageOrder: ["claude"] } });

    const unknown = base(DEFAULT_SETTINGS, null);
    expect(preferencesChange(unknown, local(DEFAULT_SETTINGS, ["local:w1:p1"]))).toBeNull();
    expect(preferencesChange(unknown, local(light, ["local:w1:p1"]))).toEqual({ settings: { theme: "light" }, pins: ["local:w1:p1"] });
  });

  it("takes server shared settings, keeps unsent/reverted local edits, and handles concurrent/in-flight writes", () => {
    const mine: Settings = { ...light, terminalFontSize: 20, alertsOn: false, wrapCode: true, diffStyle: "split" };
    const taken = takePreferences(base(mine, null), local(mine, []), { revision: 3, settings: { theme: "dark", palette: "catppuccin" } }, null);
    expect([taken.patch, taken.pins]).toEqual([{ theme: "dark", palette: "catppuccin", darkTheme: "catppuccin" }, null]);
    expect(taken.base).toEqual({ settings: { ...sharedSettings(mine), theme: "dark", palette: "catppuccin", darkTheme: "catppuccin" }, pins: null, muted: null });
    expect(preferencesChange(taken.base, local({ ...mine, ...taken.patch }, []))).toBeNull();

    const unsent = takePreferences(base(DEFAULT_SETTINGS, null), local(light, []), { revision: 1, settings: { theme: "dark", showThinking: false } }, null);
    expect([unsent.patch, unsent.base.settings["theme"]]).toEqual([{ showThinking: false }, "dark"]);
    expect(preferencesChange(unsent.base, local({ ...light, showThinking: false }, []))).toEqual({ settings: { theme: "light" }, pins: [] });

    const inFlight = { settings: { theme: "light" } };
    expect(takePreferences(base(DEFAULT_SETTINGS, []), local(light, []), { revision: 2, settings: { theme: "light", palette: "catppuccin" }, pins: [] }, inFlight).patch)
      .toEqual({ theme: "light", palette: "catppuccin", lightTheme: "catppuccin" });
    const overtaken = takePreferences(base(DEFAULT_SETTINGS, []), local(light, []), { revision: 3, settings: { theme: "dark" }, pins: [] }, inFlight);
    expect([overtaken.patch, preferencesChange(overtaken.base, local({ ...light, theme: "dark" }, []))]).toEqual([{ theme: "dark" }, null]);

    const on = !DEFAULT_SETTINGS.showUsage;
    const reverted = takePreferences(base(DEFAULT_SETTINGS, []), local(DEFAULT_SETTINGS, []), { revision: 1, settings: { showUsage: on }, pins: [] }, { settings: { showUsage: on } });
    expect([reverted.patch, preferencesChange(reverted.base, local(DEFAULT_SETTINGS, []))])
      .toEqual([{}, { settings: { showUsage: DEFAULT_SETTINGS.showUsage } }]);
    const unpinned = takePreferences(base(DEFAULT_SETTINGS, []), local(DEFAULT_SETTINGS, []), { revision: 1, settings: {}, pins: ["local:w1:p1"] }, { settings: {}, pins: ["local:w1:p1"] });
    expect([unpinned.pins, preferencesChange(unpinned.base, local(DEFAULT_SETTINGS, []))]).toEqual([null, { settings: {}, pins: [] }]);
  });

  it("yields refused changes to newer remote edits while preserving unrefused and post-refusal edits", () => {
    const cur: Settings = sanitizeSettings({ ...DEFAULT_SETTINGS, darkTheme: "tokyo-night", lightTheme: "catppuccin-latte" });
    const known = base(DEFAULT_SETTINGS, ["pc:w2:p3"]);
    const remote = { revision: 4, settings: { darkTheme: "gruvbox", palette: "gruvbox", lightTheme: DEFAULT_SETTINGS.lightTheme }, pins: ["pc:w2:p3", "pc:w2:p4"] };
    const body = preferencesChange(known, local(cur, ["local:w1:p1"]))!;
    const refused = takePreferences(known, local(cur, ["local:w1:p1"]), remote, null, false, body);
    expect([refused.patch, refused.pins]).toEqual([{ darkTheme: "gruvbox", palette: "gruvbox" }, ["pc:w2:p3", "pc:w2:p4"]]);
    expect(preferencesChange(refused.base, local(sanitizeSettings({ ...cur, ...refused.patch }), refused.pins!))).toEqual({ settings: { lightTheme: "catppuccin-latte" } });
    const pending = takePreferences(known, local(cur, ["local:w1:p1"]), remote, null);
    expect([pending.patch, pending.pins]).toEqual([{}, ["pc:w2:p4", "local:w1:p1"]]);

    const sent = sanitizeSettings({ ...DEFAULT_SETTINGS, darkTheme: "tokyo-night" });
    const sentBody = preferencesChange(known, local(sent, ["pc:w2:p3", "local:w1:p1"]))!;
    const after = sanitizeSettings({ ...sent, darkTheme: "kanagawa" });
    for (const darkTheme of ["gruvbox", "tokyo-night"]) {
      const t = takePreferences(known, local(after, ["pc:w2:p3", "local:w1:p2"]), { revision: 4, settings: { darkTheme, palette: darkTheme }, pins: ["pc:w2:p3", "pc:w2:p4"] }, null, false, sentBody);
      const merged = ["pc:w2:p3", "pc:w2:p4", "local:w1:p2"];
      expect([t.patch, t.pins, preferencesChange(t.base, local(after, t.pins ?? []))]).toEqual([{}, merged, { settings: { darkTheme: "kanagawa", palette: "kanagawa" }, pins: merged }]);
    }
  });

  it("ignores unreadable values, protects unsent side edits over legacy docs, merges pins, and lets watching devices take all", () => {
    const unreadable = takePreferences(base(DEFAULT_SETTINGS, null), local(DEFAULT_SETTINGS, []), { revision: 1, settings: { theme: "purple", agentMarks: "yes", palette: "catppuccin", darkTheme: "catppuccin", lightTheme: "future-theme" } }, null);
    expect(unreadable.patch).toEqual({ palette: "catppuccin", darkTheme: "catppuccin" });
    expect(preferencesChange(unreadable.base, local(sanitizeSettings({ ...DEFAULT_SETTINGS, ...unreadable.patch }), []))).toBeNull();

    const edited = sanitizeSettings({ ...DEFAULT_SETTINGS, darkTheme: "tokyo-night" });
    const legacy = takePreferences(base(DEFAULT_SETTINGS, []), local(edited, []), { revision: 2, settings: { theme: "dark", palette: "catppuccin" } }, null);
    expect([legacy.patch, legacy.base.settings.darkTheme]).toEqual([{ theme: "dark" }, "catppuccin"]);
    expect(preferencesChange(legacy.base, local(sanitizeSettings({ ...edited, ...legacy.patch }), []))).toEqual({ settings: { palette: "tokyo-night", darkTheme: "tokyo-night" } });

    const first = takePreferences(base(DEFAULT_SETTINGS, null), local(DEFAULT_SETTINGS, ["local:w1:p1"]), { revision: 1, settings: {}, pins: ["pc:w2:p3", "local:w1:p1"] }, null);
    expect([first.pins, first.base.pins]).toEqual([["pc:w2:p3", "local:w1:p1"], ["pc:w2:p3", "local:w1:p1"]]);
    const joined = takePreferences(base(DEFAULT_SETTINGS, null), local(DEFAULT_SETTINGS, ["local:w1:p1"]), { revision: 1, settings: {}, pins: ["pc:w2:p3"] }, null);
    expect([joined.pins, preferencesChange(joined.base, local(DEFAULT_SETTINGS, joined.pins!))]).toEqual([["pc:w2:p3", "local:w1:p1"], { settings: {}, pins: ["pc:w2:p3", "local:w1:p1"] }]);
    expect(takePreferences(base(DEFAULT_SETTINGS, ["pc:w2:p3"]), local(DEFAULT_SETTINGS, ["pc:w2:p3"]), { revision: 2, settings: {}, pins: [] }, null).pins).toEqual([]);
    const pinning = takePreferences(base(DEFAULT_SETTINGS, ["pc:w2:p3"]), local(DEFAULT_SETTINGS, ["pc:w2:p3", "local:w1:p1"]), { revision: 2, settings: {}, pins: [] }, null);
    expect([pinning.pins, pinning.base.pins]).toEqual([["local:w1:p1"], []]);

    const watching = takePreferences(base(DEFAULT_SETTINGS, ["a:b"]), local(light, ["a:b", "c:d"]), { revision: 5, settings: { theme: "dark" }, pins: [] }, null, true);
    expect([watching.patch, watching.pins]).toEqual([{ theme: "dark" }, []]);
  });

  it("syncs muted_panes across concurrent browsers, refusals, watching mode, and legacy servers", () => {
    // older server without muted_panes
    const unsupported = takePreferences(base(DEFAULT_SETTINGS, []), local(DEFAULT_SETTINGS, []), { revision: 1, settings: {}, pins: [] }, null);
    expect([unsupported.muted, unsupported.base.muted, preferencesChange(unsupported.base, local(DEFAULT_SETTINGS, [])), preferencesChange(unsupported.base, local(DEFAULT_SETTINGS, [], ["w1:p1"]))])
      .toEqual([null, null, null, null]);
    const dropped = takePreferences(base(DEFAULT_SETTINGS, [], ["w1:p1"]), local(DEFAULT_SETTINGS, [], ["w1:p1"]), { revision: 2, settings: {}, pins: [] }, null);
    expect([dropped.muted, dropped.base.muted, preferencesChange(dropped.base, local(DEFAULT_SETTINGS, [], ["w1:p1"]))]).toEqual([null, null, null]);

    // refused vs pending mute
    const known = base(DEFAULT_SETTINGS, [], ["local:w1:p1"]), mine = ["local:w1:p1", "local:w1:p2"];
    const body = preferencesChange(known, local(DEFAULT_SETTINGS, [], mine))!;
    expect(body).toEqual({ settings: {}, muted_panes: mine });
    const refused = takePreferences(known, local(DEFAULT_SETTINGS, [], mine), { revision: 4, settings: {}, pins: [], muted_panes: [] }, null, false, body);
    expect([refused.muted, preferencesChange(refused.base, local(DEFAULT_SETTINGS, [], refused.muted!))]).toEqual([[], null]);
    const pending = takePreferences(known, local(DEFAULT_SETTINGS, [], mine), { revision: 4, settings: {}, pins: [], muted_panes: [] }, null);
    expect([pending.muted, preferencesChange(pending.base, local(DEFAULT_SETTINGS, [], pending.muted!))]).toEqual([["local:w1:p2"], { settings: {}, muted_panes: ["local:w1:p2"] }]);

    // unmute in flight & concurrent mutes
    const unmuted = takePreferences(base(DEFAULT_SETTINGS, [], []), local(DEFAULT_SETTINGS, [], []), { revision: 1, settings: {}, pins: [], muted_panes: ["local:w1:p"] }, { settings: {}, muted_panes: ["local:w1:p"] });
    expect([unmuted.muted, preferencesChange(unmuted.base, local(DEFAULT_SETTINGS, [], []))]).toEqual([undefined, { settings: {}, muted_panes: [] }]);
    expect(takePreferences(base(DEFAULT_SETTINGS, [], []), local(DEFAULT_SETTINGS, [], []), { revision: 2, settings: {}, pins: [], muted_panes: ["local:w1:p", "local:w1:q"] }, { settings: {}, muted_panes: ["local:w1:p"] }).muted).toEqual(["local:w1:q"]);
    const both = takePreferences(base(DEFAULT_SETTINGS, [], []), local(DEFAULT_SETTINGS, [], ["local:w1:q"]), { revision: 2, settings: {}, pins: [], muted_panes: ["local:w1:p"] }, null);
    expect([both.muted, preferencesChange(both.base, local(DEFAULT_SETTINGS, [], both.muted!))]).toEqual([["local:w1:p", "local:w1:q"], { settings: {}, muted_panes: ["local:w1:p", "local:w1:q"] }]);

    // first read, theirs, unsent, answered, watching
    const first = takePreferences(base(DEFAULT_SETTINGS, null), local(DEFAULT_SETTINGS, []), { revision: 1, settings: {}, pins: [], muted_panes: [] }, null);
    expect([first.muted, first.base.muted, preferencesChange(first.base, local(DEFAULT_SETTINGS, [], ["w1:p1"]))]).toEqual([[], [], { settings: {}, muted_panes: ["w1:p1"] }]);
    expect(takePreferences(base(DEFAULT_SETTINGS, [], ["w1:p1"]), local(DEFAULT_SETTINGS, [], ["w1:p1"]), { revision: 2, settings: {}, muted_panes: [paneStorageId("pc-2", "w1:p1")] }, null).muted).toEqual([paneStorageId("pc-2", "w1:p1")]);
    const p2 = takePreferences(base(DEFAULT_SETTINGS, [], []), local(DEFAULT_SETTINGS, [], ["w1:p1"]), { revision: 2, settings: { theme: "light" }, muted_panes: [] }, null);
    expect([p2.muted, p2.base.muted, preferencesChange(p2.base, local(light, [], ["w1:p1"]))]).toEqual([undefined, [], { settings: {}, muted_panes: ["w1:p1"] }]);
    expect(takePreferences(base(DEFAULT_SETTINGS, [], []), local(DEFAULT_SETTINGS, [], ["w1:p1"]), { revision: 3, settings: {}, muted_panes: ["w1:p1"] }, { settings: {}, muted_panes: ["w1:p1"] }).muted).toEqual(["w1:p1"]);
    expect(takePreferences(base(DEFAULT_SETTINGS, [], []), local(DEFAULT_SETTINGS, [], ["w1:p1"]), { revision: 3, settings: {}, muted_panes: [] }, null, true).muted).toEqual([]);
  });

  it("prunes only gone panes of connected authoritative PCs", () => {
    const machines = [
      connected("local", ["w1:p1"]),
      { id: "away", state: "disconnected" as const, snapshot: { panes: [] } as never },
      { id: "loading", state: "connected" as const, snapshot: null },
    ];
    const keys = ["w1:p1", "w1:gone", paneStorageId("away", "w1:p1"), paneStorageId("loading", "w1:p1"), paneStorageId("unlisted", "w1:p1")];
    expect(prunePaneMutes(keys, machines)).toEqual(["w1:p1", paneStorageId("away", "w1:p1"), paneStorageId("loading", "w1:p1"), paneStorageId("unlisted", "w1:p1")]);
    expect(prunePaneMutes(keys, [])).toEqual(keys);

    const [theirs, theirGone, third] = [paneStorageId("pc-2", "w1:p1"), paneStorageId("pc-2", "w1:gone"), paneStorageId("pc 3", "w1:p1")];
    const multi = ["w1:p1", "w1:gone", theirs, theirGone, third];
    expect(prunePaneMutes(multi, [connected("local", ["w1:p1"]), connected("pc-2", ["w1:p1"])])).toEqual(["w1:p1", theirs, third]);
    expect(prunePaneMutes(multi, [connected("pc-2", ["w1:p1"])])).toEqual(["w1:p1", "w1:gone", theirs, third]);
    expect(prunePaneMutes([paneStorageId("pc", "w1:p1"), theirs], [connected("pc", [])])).toEqual([theirs]);
  });
});
