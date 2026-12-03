import { describe, expect, spyOn, test } from "bun:test";
import type { TelemetryCountsChange, TelemetryStatus } from "../../shared/telemetry.ts";
import { NOTICE_VERSION } from "../../shared/telemetry-notice.ts";
import { withGlobals } from "./test-helpers.ts";
import { actionsCan, actionUse, createUsageCounters, usageCounters } from "./usageCounters.ts";

const status = (overrides: Partial<TelemetryStatus> = {}) => ({ enabled: true, blocked_by_env: false, notice_seen: true, counts_generation: 0, ...overrides }) as TelemetryStatus;
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function setup(
  answer: TelemetryStatus | null = status(),
  on = true,
  hooks: { send?: (counts: TelemetryCountsChange, keepalive: boolean) => Promise<TelemetryStatus | null>; narrow?: () => boolean } = {},
) {
  const sent: { counts: TelemetryCountsChange; keepalive: boolean }[] = [];
  const days: (string | undefined)[] = [];
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const clock = { now: Date.parse("2026-11-15T10:00:00Z"), narrow: false };
  let asked = 0, reply: TelemetryStatus | null = answer;
  const counters = createUsageCounters({
    on,
    send: async (counts, keepalive) => {
      const { day, ...rest } = counts;
      days.push(day); sent.push({ counts: rest, keepalive });
      return hooks.send ? hooks.send(counts, keepalive) : reply;
    },
    status: async () => { asked += 1; return reply; },
    narrow: hooks.narrow ?? (() => clock.narrow),
    now: () => clock.now,
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return () => { t.cleared = true; }; },
  });
  const fire = () => {
    const t = timers.filter((c) => !c.cleared).at(-1);
    if (!t) throw new Error("no flush was armed");
    t.cleared = true; t.fn();
  };
  return { counters, sent, days, clock, fire, armed: () => timers.filter((t) => !t.cleared).length, asked: () => asked, answer: (next: TelemetryStatus | null) => { reply = next; } };
}

describe("usage counters", () => {
  test("a build whose notice does not say so counts nothing and asks nothing", async () => {
    const { counters, sent, armed, asked } = setup(status(), false);
    counters.heard(status()); counters.count("chat_send"); counters.shown("composer");
    counters.viewSwitch("terminal", "claude", "header", "local"); counters.flush(true);
    await settle();
    expect([sent, armed(), asked()]).toEqual([[], 0, 0]);
  });

  test("nothing is kept before the server's word is heard, and the first use asks for it once", async () => {
    const { counters, sent, armed, asked } = setup();
    counters.count("chat_send"); counters.count("chat_send");
    expect([asked(), armed()]).toEqual([1, 0]);
    await settle();
    counters.flush(false);
    await settle();
    expect(sent).toEqual([]);
  });

  test("a heard yes counts per width, sends one batch per width after FLUSH_MS, and uses keepalive on page exit", async () => {
    const { counters, sent, clock, fire } = setup();
    counters.heard(status()); counters.count("chat_send"); counters.count("chat_send");
    clock.narrow = true; counters.count("composer_voice"); fire();
    await settle();
    expect(sent).toEqual([
      { counts: { width: "narrow", add: { composer_voice: 1 }, shown: [], generation: 0 }, keepalive: false },
      { counts: { width: "wide", add: { chat_send: 2 }, shown: [], generation: 0 }, keepalive: false },
    ]);
    counters.flush(true);
    await settle();
    expect(sent).toHaveLength(2);

    const exit = setup();
    exit.counters.heard(status()); exit.counters.count("composer_attach"); exit.counters.flush(true);
    await settle();
    expect(exit.sent).toEqual([{ counts: { width: "wide", add: { composer_attach: 1 }, shown: [], generation: 0 }, keepalive: true }]);
  });

  test("no counting while server is off, blocked, unseen, or unversioned, and an off reply drops subsequent batches", async () => {
    for (const no of [status({ enabled: false }), status({ blocked_by_env: true }), status({ notice_seen: false }), status({ counts_generation: undefined }), null]) {
      const { counters, sent, fire, armed } = setup(no);
      counters.heard(no); counters.count("chat_send"); counters.shown("composer"); counters.flush(false);
      await settle();
      expect([sent, armed()]).toEqual([[], 0]);
      expect(fire).toThrow();
    }
    const { counters, sent, answer } = setup();
    counters.heard(status()); counters.count("chat_send"); answer(status({ enabled: false })); counters.flush(false);
    await settle();
    counters.count("chat_send"); counters.flush(false);
    await settle();
    expect(sent).toHaveLength(1);
  });

  test("off/on drops waiting batches and re-reports drawn controls on new generation", async () => {
    const { counters, sent } = setup();
    counters.heard(status()); counters.count("chat_send"); counters.shown("composer");
    counters.heard(status({ enabled: false })); counters.heard(status()); counters.flush(false);
    await settle();
    expect(sent).toEqual([]);

    const gen = setup();
    gen.counters.heard(status()); gen.counters.draw("composer"); gen.counters.flush(false);
    await settle();
    gen.counters.heard(status({ counts_generation: 1 })); gen.counters.flush(false);
    await settle();
    expect(gen.sent.map((b) => [b.counts.generation, b.counts.shown])).toEqual([[0, ["composer"]], [1, ["composer"]]]);
  });

  test("tracks shown controls once per day per width, across reshow and undo, and scopes view switches locally", async () => {
    const { counters, sent, clock } = setup();
    counters.heard(status()); counters.shown("composer"); counters.shown("composer");
    clock.narrow = true; counters.shown("composer"); counters.flush(false);
    await settle();
    counters.shown("composer"); clock.narrow = false; clock.now += 86_400_000;
    counters.shown("composer"); counters.flush(false);
    await settle();
    expect(sent.map(({ counts }) => [counts.width, counts.shown])).toEqual([["narrow", ["composer"]], ["wide", ["composer"]], ["wide", ["composer"]]]);

    const sw = setup();
    sw.counters.heard(status());
    sw.counters.viewSwitch("terminal", "claude", "header", "local");
    sw.counters.viewSwitch("chat", undefined, "shortcut", "local");
    sw.counters.viewSwitch("terminal", "cursor", "palette", "local");
    sw.counters.viewSwitch("terminal", "claude", null, "local");
    sw.counters.viewSwitch("terminal", "claude", "header", "studio-mac");
    sw.counters.paneUse("chat_send", "studio-mac");
    sw.counters.paneUse("chat_send", "local");
    sw.counters.flush(false);
    await settle();
    expect(sw.sent).toEqual([{ counts: { width: "wide", shown: [], generation: 0, add: {
      view_terminal_claude: 1, view_terminal_by_header: 1, view_chat_shell: 1, view_chat_by_shortcut: 1,
      view_terminal_other: 1, view_terminal_by_palette: 1, chat_send: 1,
    } }, keepalive: false }]);

    const d = setup();
    d.counters.heard(status());
    const undo = d.counters.draw("composer"); d.counters.flush(false);
    await settle();
    d.clock.now += 86_400_000; d.counters.count("chat_send"); d.counters.flush(false);
    await settle();
    d.clock.narrow = true; d.counters.reshow(); d.counters.flush(false);
    await settle();
    undo(); d.clock.now += 86_400_000; d.counters.count("chat_send"); d.counters.flush(false);
    await settle();
    expect(d.sent.map(({ counts }) => [counts.width, counts.shown, Object.keys(counts.add)])).toEqual([
      ["wide", ["composer"], []], ["wide", ["composer"], ["chat_send"]], ["narrow", ["composer"], []], ["narrow", [], ["chat_send"]],
    ]);
  });

  test("retries shown controls after transient send failure, and halts permanently on 403 refusal", async () => {
    let fail = true;
    const retry = setup(status(), true, { send: async () => { if (fail) throw new Error("offline"); return status(); } });
    retry.counters.heard(status()); retry.counters.shown("composer"); retry.counters.flush(false);
    await settle();
    fail = false; retry.counters.heard(status()); retry.counters.shown("composer"); retry.counters.flush(false);
    await settle();
    expect(retry.sent.map(({ counts }) => counts.shown)).toEqual([["composer"], ["composer"]]);

    const refused = setup(status(), true, { send: async () => { throw Object.assign(new Error("read_only"), { status: 403 }); } });
    refused.counters.heard(status()); refused.counters.count("chat_send"); refused.counters.flush(false);
    await settle();
    refused.counters.count("chat_send"); refused.counters.flush(false);
    await settle();
    expect([refused.sent.length, refused.asked()]).toEqual([1, 0]);
    refused.counters.heard(status()); refused.counters.count("chat_send"); refused.counters.flush(false);
    await settle();
    expect(refused.sent.length).toBe(1);

    let rejectInFlight: (() => void) | null = null;
    const inFlight = setup(status(), true, { send: () => new Promise((_r, rej) => { rejectInFlight = () => rej(Object.assign(new Error("read_only"), { status: 403 })); }) });
    inFlight.counters.heard(status()); inFlight.counters.count("chat_send"); inFlight.counters.flush(false);
    inFlight.counters.count("composer_voice"); rejectInFlight!();
    await settle();
    inFlight.counters.heard(status()); inFlight.counters.flush(false);
    await settle();
    expect(inFlight.sent.map(({ counts }) => Object.keys(counts.add))).toEqual([["chat_send"]]);
  });

  test("reports pre-drawn controls once enabled and gates shipped usageCounters on NOTICE_VERSION >= 6", async () => {
    const { counters, sent, fire, armed } = setup();
    counters.draw("composer"); expect(armed()).toBe(0);
    counters.heard(status()); fire();
    await settle();
    expect(sent.map(({ counts }) => counts.shown)).toEqual([["composer"]]);

    const calls: string[] = [];
    await withGlobals({ fetch: (async (input: string | URL | Request) => { calls.push(String(input)); return Response.json(status()); }) as typeof fetch }, async () => {
      usageCounters.heard(status()); usageCounters.draw("composer")();
      usageCounters.count("chat_send"); usageCounters.viewSwitch("terminal", "claude", "header", "local");
      usageCounters.flush(true);
      await settle();
    });
    expect(calls.length > 0).toBe(NOTICE_VERSION >= 6);
  });

  test("tracks generations, UTC day boundaries, stale off answers, and draw error cleanup", async () => {
    const g = setup();
    g.counters.heard({ ...status(), counts_generation: 2 }); g.counters.count("chat_send"); g.counters.flush(false);
    await settle();
    g.counters.count("composer_attach"); g.counters.heard({ ...status(), counts_generation: 3 });
    g.counters.count("composer_voice"); g.counters.flush(false);
    await settle();
    expect(g.sent.map(({ counts }) => [counts.generation, Object.keys(counts.add)])).toEqual([[2, ["chat_send"]], [3, ["composer_voice"]]]);

    const utc = setup();
    utc.clock.now = Date.parse("2026-11-15T23:59:30Z"); utc.counters.heard(status()); utc.counters.count("chat_send");
    utc.clock.now = Date.parse("2026-11-16T00:00:10Z"); utc.counters.count("composer_voice"); utc.counters.flush(false);
    await settle();
    expect([utc.sent.map(({ counts }) => Object.keys(counts.add)), utc.days]).toEqual([[["chat_send"], ["composer_voice"]], ["2026-11-15", "2026-11-16"]]);

    const stale = setup();
    stale.counters.heard({ ...status(), counts_generation: 4 });
    stale.counters.heard({ ...status(), enabled: false, counts_generation: 5 });
    stale.counters.heard({ ...status(), counts_generation: 4 });
    stale.counters.count("chat_send"); stale.counters.flush(false);
    await settle();
    expect(stale.sent).toEqual([]);

    let failing = true;
    const errDraw = setup(status(), true, { narrow: () => { if (failing) throw new Error("matchMedia gone"); return false; } });
    errDraw.counters.heard(status());
    const logged = spyOn(console, "error").mockImplementation(() => {});
    let undo: () => void = () => {};
    try { undo = errDraw.counters.draw("composer"); } finally { logged.mockRestore(); }
    failing = false; undo(); errDraw.clock.now += 86_400_000;
    errDraw.counters.count("chat_send"); errDraw.counters.flush(false);
    await settle();
    expect(errDraw.sent.map(({ counts }) => counts.shown)).toEqual([[]]);
  });

  test("actionUse and actionsCan scope actions to local capability and current UI mode", () => {
    const here = (can = {}, machineId = "local") => ({ machineId, can });
    expect([actionUse("split", "shortcut", here()), actionUse("settings", "palette", here()), actionUse("sidebar", "shortcut", here({}, "pc-2"))])
      .toEqual(["split_by_shortcut", "settings_by_palette", "sidebar_by_shortcut"]);
    expect([
      actionUse("split", "shortcut", here({ split: false })), actionUse("close_pane", "palette", here({ close_pane: false })),
      actionUse("new_tab", "shortcut", here({ new_tab: false })), actionUse("split", "button", here({}, "pc-2")),
      actionUse("close_pane", "menu", here({}, "pc-2")), actionUse("new_tab", "shortcut", here({}, "pc-2")), actionUse("files", "menu", here({}, "pc-2")),
    ]).toEqual([null, null, null, null, null, null, null]);

    const now = { split: true, closePane: true, files: true, inboxShown: false, inMode: false, tabTarget: true };
    expect(actionsCan(now)).toEqual({ split: true, close_pane: true, files: true, new_tab: true, sidebar: true });
    expect(actionsCan({ ...now, inboxShown: true })).toMatchObject({ new_tab: false, sidebar: true });
    expect(actionsCan({ ...now, inMode: true })).toMatchObject({ new_tab: false, sidebar: false });
    expect(actionsCan({ ...now, tabTarget: false, split: false, closePane: false, files: false })).toEqual({ split: false, close_pane: false, files: false, new_tab: false, sidebar: true });
    expect([actionUse("sidebar", "shortcut", { machineId: "local", can: actionsCan({ ...now, inMode: true }) }), actionUse("files", "menu", { machineId: "local", can: actionsCan(now) })])
      .toEqual([null, "files_by_menu"]);
  });
});
