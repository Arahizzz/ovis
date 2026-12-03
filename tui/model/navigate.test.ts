import { afterEach, describe, expect, it } from "bun:test";
import { FRAME_DATA, FRAME_FACTS, FRAME_FOCUS, FRAME_RESIZE } from "../../server/herdr-core/connection.ts";
import { FakeHcCore } from "../../server/herdr-core/core.fake.ts";
import { type OvisLayout, OVIS_LAYOUT_DOC } from "../../server/herdr-core/layout-doc.ts";
import { place } from "../testing/fixtures/fixture.ts";
import { Run } from "../testing/run.ts";
import { FRAME_PASS_MS } from "./deadlines.ts";
import type { Effect, TextInput } from "./effects.ts";
import { focused, type World } from "./focus.ts";
import { chordId } from "./keymap.ts";
import { initialState, type ModelEvent, type ModelState, reduce } from "./reduce.ts";

const TEST_MS = 120_000;
const AT = 1;
const key = (name: string, mods: Record<string, boolean> = {}): ModelEvent => ({ type: "key", key: name, mods, action: "press", at: AT });
const text = (typed: string): TextInput => ({ type: "text", text: typed, at: AT });
const PREFIX = key("B", { ctrl: true });
const after = (state: ModelState, ...events: ModelEvent[]): ModelState => events.reduce((s, e) => reduce(s, e).state, state);

const WORLD: World = {
  workspaces: [
    { id: "w1", name: "one", tabs: [{
      id: "t1", name: "a", panes: [{ id: "p1", name: "" }, { id: "p2", name: "" }],
      root: { split: "right", ratio: 0.5, first: { leaf: "p1" }, second: { leaf: "p2" } },
    }, { id: "t2", name: "b", panes: [{ id: "p3", name: "" }] }] },
    { id: "w2", name: "two", tabs: [{ id: "t3", name: "c", panes: [{ id: "p4", name: "" }] }] },
  ],
};
const withZoom = (zoomed: string): World => ({
  workspaces: WORLD.workspaces.map((w) => ({ ...w, tabs: w.tabs.map((t) => t.id === "t1" ? { ...t, zoomed } : t) })),
});
const navigating = (keys: unknown = undefined, world: World = WORLD, cols = 120): ModelState =>
  after(initialState(keys), { type: "resize", cols, rows: 40, at: AT }, { type: "world", world, at: AT }, PREFIX, text("w"));

function outcome(state: ModelState, events: readonly ModelEvent[]) {
  const effects: Effect[] = [];
  let s = state;
  for (const e of events) { const step = reduce(s, e); effects.push(...step.effects); s = step.state; }
  const ws = s.focus.workspace ?? "w1";
  return {
    mode: s.mode.name, preview: s.mode.name === "navigate" ? s.mode.preview : null,
    shown: `${ws}/${s.focus.tabs[ws] ?? "-"}/${focused(s.world, s.focus).pane?.id ?? "-"}`,
    run: effects.map((e) => e.type === "run" ? `${e.action}:${e.target?.id ?? "-"}${e.to ? `>${e.to}` : ""}` : e.type),
  };
}

describe("navigate mode", () => {
  it("runs every navigate key, configured workspace moves, and keeps terminal printable keys unbound", () => {
    const nav = (shown: string, preview = "w1", run: string[] = []): ReturnType<typeof outcome> => ({ mode: "navigate", preview, shown, run });
    const term = (shown: string, run: string[] = []): ReturnType<typeof outcome> => ({ mode: "terminal", preview: null, shown, run });
    const table: [string, ModelEvent[], ReturnType<typeof outcome>][] = [
      ["h from right", [key("TAB"), text("h")], nav("w1/t1/p1")],
      ["j: none below", [text("j")], nav("w1/t1/p1")], ["k: none above", [text("k")], nav("w1/t1/p1")],
      ["l", [text("l")], nav("w1/t1/p2")], ["left from right", [key("TAB"), key("ARROW_LEFT")], nav("w1/t1/p1")],
      ["right", [key("ARROW_RIGHT")], nav("w1/t1/p2")], ["l h l repeats", [text("lhl")], nav("w1/t1/p2")],
      ["n", [text("n")], nav("w1/t2/p3")], ["n n round", [text("n"), text("n")], nav("w1/t1/p1")],
      ["p round", [text("p")], nav("w1/t2/p3")],
      ["down previews", [key("ARROW_DOWN")], nav("w1/t1/p1", "w2")], ["up previews round", [key("ARROW_UP")], nav("w1/t1/p1", "w2")],
      ["down enter commits", [key("ARROW_DOWN"), key("ENTER")], term("w2/t3/p4")],
      ["2 switches ws", [text("2")], term("w2/t3/p4")],
      ["tab", [key("TAB")], nav("w1/t1/p2")], ["shift+tab", [key("TAB", { shift: true })], nav("w1/t1/p2")],
      ["shift+up", [key("ARROW_UP", { shift: true })], nav("w1/t1/p1", "w1", ["navigate_move_up:w1"])],
      ["shift+down", [key("ARROW_DOWN", { shift: true })], nav("w1/t1/p1", "w1", ["navigate_move_down:w1"])],
      ["down m moves pane", [key("ARROW_DOWN"), text("m")], term("w1/t1/p1", ["navigate_move_pane:p1>w2"])],
      ["esc", [key("ESCAPE")], term("w1/t1/p1")], ["ctrl+[", [key("BRACKET_LEFT", { ctrl: true })], term("w1/t1/p1")],
      ["prefix", [PREFIX], term("w1/t1/p1")], ["unbound x", [text("x")], nav("w1/t1/p1")],
    ];
    const start = navigating();
    for (const [k, evs, want] of table) expect({ k, ...outcome(start, evs) }).toEqual({ k, ...want });

    const bound = navigating({ next_workspace: "prefix+]", previous_workspace: "prefix+[", next_tab: "prefix+m" });
    expect([outcome(bound, [text("]")]), outcome(bound, [text("["), text("[")]), outcome(bound, [text("m")]).run, outcome(after(start, key("ESCAPE")), [PREFIX, text("n")]).shown])
      .toEqual([nav("w2/t3/p4", "w2"), nav("w1/t1/p1"), ["navigate_move_pane:p1>w1"], "w1/t2/p3"]);
    for (const move of ["]", "["]) {
      expect([outcome(bound, [text(move), key("ENTER")]), outcome(bound, [text(move), key("ARROW_DOWN"), key("ENTER")]).shown]).toEqual([term("w2/t3/p4"), "w1/t1/p1"]);
    }

    const terminal = after(start, key("ESCAPE"));
    for (const ch of ["h", "j", "k", "l", "n", "p", "m"]) {
      const step = reduce(terminal, text(ch));
      expect([step.levels, step.effects]).toEqual([[6], [{ type: "pane", pane: "p1", input: text(ch) }]]);
    }
    expect([Object.keys(terminal.keymap.direct).filter((id) => /^00[01]00:[\x20-\x7e]$/.test(id)), chordId({ ctrl: false, alt: false, shift: false, meta: false, hyper: false, key: "n" })])
      .toEqual([[], "00000:n"]);
  });

  it("handles zoom follow on wide/narrow screens, external zoom updates, cross-tab zoom, and already-shown selection", () => {
    const wide = navigating(undefined, withZoom("p1"));
    expect([
      outcome(wide, [text("l")]).run,
      outcome(wide, [{ type: "select", target: { kind: "pane", id: "p2" }, at: AT }]),
      outcome(wide, [key("TAB")]).run, outcome(wide, [text("n")]).run,
      outcome(wide, [{ type: "world", world: withZoom("p2"), at: AT }]),
    ]).toEqual([
      ["zoom_follow:p2"], { mode: "navigate", preview: "w1", shown: "w1/t1/p1", run: ["zoom_follow:p2"] },
      ["zoom_follow:p2"], [], { mode: "navigate", preview: "w1", shown: "w1/t1/p2", run: [] },
    ]);
    for (const cols of [64, 65]) {
      const zoomed = after(initialState(undefined), { type: "resize", cols, rows: 40, at: AT }, { type: "world", world: withZoom("p1"), at: AT });
      expect(outcome(zoomed, [{ type: "action", action: "cycle_pane_next", at: AT }])).toEqual({ mode: "terminal", preview: null, shown: "w1/t1/p1", run: ["zoom_follow:p2"] });
    }
    const onP2 = after(navigating(undefined, withZoom("p2")), { type: "select", target: { kind: "pane", id: "p2" }, at: AT });
    expect([
      outcome(onP2, [{ type: "world", world: withZoom("p3"), at: AT }]).shown,
      outcome(navigating(undefined, withZoom("p2")), [{ type: "select", target: { kind: "pane", id: "p2" }, at: AT }]),
    ]).toEqual(["w1/t1/p2", { mode: "navigate", preview: "w1", shown: "w1/t1/p2", run: [] }]);
  });
});

function twoWorkspaces(zoomed: string | null = null): FakeHcCore {
  const core = new FakeHcCore();
  const tabs = [{ space: "w", tab: "t" }, { space: "v", tab: "u" }].map(({ space, tab }) => {
    const panes = Array.from({ length: 5 }, (_, n) => place(core, { space, spaceName: space, tab, tabName: tab }, `${space} ${n}\r\n`));
    const root = panes.slice(1).reduce<unknown>((tree, leaf) => ({ split: "right", ratio: 0.5, first: tree, second: { leaf } }), { leaf: panes[0] });
    return { id: space, tabs: [{ id: tab, root, zoomed: space === "w" ? zoomed : null }] };
  });
  core.docs.set(OVIS_LAYOUT_DOC, { value: { schema: 1, workspaces: tabs }, version: 1 });
  return core;
}

const SHOWN = ["t1", "t2", "t3", "t4", "t5"];
const OTHER = ["t6", "t7", "t8", "t9", "t10"];
const sharedZoom = (run: Run) => [run.loop.model().focus.panes["t"], (run.core.docs.get(OVIS_LAYOUT_DOC)?.value as OvisLayout).workspaces[0]?.tabs[0]?.zoomed];
const zoomWrites = (run: Run) => run.core.calls().flatMap((c) => c.method === "doc.set" ? [(c.params.value as OvisLayout).workspaces[0]?.tabs[0]?.zoomed] : []);

describe("navigate mode on screen", () => {
  const runs: Run[] = [];
  afterEach(async () => { for (const run of runs.splice(0)) await run.close(); });
  async function start(zoomed: string | null = null, cols = 200): Promise<Run> {
    const run = await Run.start({ core: twoWorkspaces(zoomed), cols, rows: 40 });
    runs.push(run);
    await run.live();
    await run.advance(1);
    return run;
  }

  it("preview sends no frame and attaches nothing across panes and workspace previews", async () => {
    const run = await start();
    await run.keys("ctrl+b,w");
    run.forget();
    const sizes = SHOWN.map((t) => run.core.size(t));
    const passed: string[] = [];
    for (const step of ["l", "l", "l", "l", "h", "h", "h", "h"]) { await run.keys(step); passed.push(run.loop.model().focus.panes["t"] ?? "?"); }
    for (const step of ["down", "up", "down"]) await run.keys(step);
    const quiet = () => ({
      attaches: run.core.calls().filter((c) => c.method === "terminal.attach").length,
      sent: SHOWN.flatMap((t) => run.core.sentOn(t, { kinds: [FRAME_RESIZE, FRAME_FOCUS, FRAME_FACTS] })),
      viewersOfOthers: OTHER.flatMap((t) => run.core.viewers(t)).length,
      sizes: SHOWN.map((t) => run.core.size(t)),
    });
    const moving = quiet();
    expect([passed, run.loop.model().mode, moving]).toEqual([["t2", "t3", "t4", "t5", "t4", "t3", "t2", "t1"], { name: "navigate", preview: "v" }, { attaches: 0, sent: [], viewersOfOthers: 0, sizes }]);
    await run.advance(1_000);
    expect(quiet()).toEqual(moving);
  }, TEST_MS);

  it("moves focus and shared zoom together repeatedly", async () => {
    const run = await start("t1");
    await run.keys("ctrl+b,w");
    for (const [step, pane, prev] of [["l", "t2", "t1"], ["l", "t3", "t2"], ["h", "t2", "t3"]] as const) {
      await run.keys(step);
      await run.live();
      await run.advance(1);
      expect([sharedZoom(run), run.loop.model().focus.previous, run.loop.panes.view(pane)?.covered, run.loop.model().mode.name])
        .toEqual([[pane, pane], prev, false, "navigate"]);
    }
    expect(run.loop.model().notices).toEqual([]);
  }, TEST_MS);

  it.each<[string, (r: Run) => void, string[], string[], [string, true | undefined][]]>([
    ["second move in next tick", (r) => { r.type("l"); r.clock.current += 1; r.type("l"); }, ["t2", "t2"], ["t2"], [["layout_busy", undefined]]],
    ["reversing direction", (r) => { for (const k of ["l", "l", "h", "h"]) r.type(k); }, ["t2", "t2"], ["t2"], [["layout_busy", undefined]]],
    ["two moves in one read", (r) => { r.type("ll"); }, ["t2", "t2"], ["t2"], [["layout_busy", undefined]]],
    ["zoom conflict", (r) => { r.core.conflictNext(2); r.type("l"); r.type("l"); }, ["t1", "t1"], ["t2", "t2"], [["layout_busy", undefined], ["layout_conflict", true]]],
    ["narrowing and widening during write", (r) => { r.type("l"); r.type("l"); r.host.resize(64, 40); r.host.resize(120, 40); }, ["t2", "t2"], ["t2"], [["layout_busy", undefined]]],
  ])("pending zoom hold refuses extra moves: %s", async (_name, act, zoom, writes, notices) => {
    const run = await start("t1");
    await run.keys("ctrl+b,w");
    run.forget();
    act(run);
    await run.settle();
    expect([sharedZoom(run), zoomWrites(run), run.loop.model().notices.map(({ code, calm }) => [code, calm])]).toEqual([zoom, writes, notices]);
  }, TEST_MS);

  it("remembers confirmed zoom across narrow/wide resize, blocks Enter during zoom, drops refused zoom across reconnect, and recovers after conflicts", async () => {
    const narrow = await start("t1", 120);
    narrow.type("\x02l");
    narrow.host.resize(64, 40);
    await narrow.settle();
    await narrow.live();
    await narrow.advance(1);
    expect([sharedZoom(narrow), narrow.loop.model().focus.previous, zoomWrites(narrow)]).toEqual([["t2", "t2"], "t1", ["t2"]]);
    narrow.host.resize(120, 40);
    await narrow.advance(20);
    await narrow.keys("ctrl+b,z");
    await narrow.live();
    await narrow.advance(1);
    expect([focused(narrow.loop.model().world, narrow.loop.model().focus).pane?.id, sharedZoom(narrow)]).toEqual(["t2", ["t2", null]]);

    const enter = await start("t1");
    await enter.keys("ctrl+b,w,down");
    enter.forget();
    enter.type("ll");
    enter.type("\r");
    await enter.settle();
    expect([zoomWrites(enter), enter.loop.model().focus.workspace, enter.loop.model().mode.name]).toEqual([["t2"], "w", "navigate"]);

    const cut = await start("t1");
    await cut.keys("ctrl+b,w");
    cut.forget();
    cut.type("ll");
    await cut.cutLine();
    await cut.settle();
    expect(cut.loop.link.state.kind).toBe("Offline");
    await cut.listen();
    await cut.advance(1_000);
    expect([cut.loop.link.state.kind, zoomWrites(cut), sharedZoom(cut)]).toEqual(["Online", [], ["t1", "t1"]]);

    const conflict = await start("t1");
    await conflict.keys("ctrl+b,w");
    conflict.core.conflictNext(2);
    await conflict.keys("l");
    expect([sharedZoom(conflict), conflict.loop.model().notices.map(({ code, calm }) => [code, calm])]).toEqual([["t1", "t1"], [["layout_conflict", true]]]);
    const pass = conflict.loop.report().passes;
    for (let i = 0; i < 2 && conflict.loop.report().passes === pass; i++) await conflict.advance(FRAME_PASS_MS);
    expect(conflict.loop.report().passes).toBeGreaterThan(pass);
    await conflict.keys("esc");
    await conflict.advance(200);
    await conflict.keys("x");
    expect([conflict.core.sentOn("t1", { kinds: [FRAME_DATA] }), conflict.core.sentOn("t2", { kinds: [FRAME_DATA] })]).toEqual([["DATA 78"], []]);
  }, TEST_MS);
});
