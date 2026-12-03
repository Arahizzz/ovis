import { afterEach, describe, expect, it } from "bun:test";
import { tuiEnv } from "../../scripts/plugin-tui.ts";
import { HcConnection } from "../../server/herdr-core/connection.ts";
import { FakeHcCore } from "../../server/herdr-core/core.fake.ts";
import { OVIS_LAYOUT_DOC } from "../../server/herdr-core/layout-doc.ts";
import { PANE_NAME_LABEL, SPACE_LABEL, TAB_LABEL, TAB_NAME_LABEL, WORKSPACE_NAME_LABEL } from "../../server/herdr-core/snapshot.ts";
import { gridText, Screen } from "../testing/herdr-grid.ts";
import { Run } from "../testing/run.ts";
import { focused } from "./focus.ts";
import { look, type LookState } from "./look.ts";

const TEST_MS = 120_000;
const [FOCUS_IN, FOCUS_OUT, SEEN] = ["\x1b[I", "\x1b[O", "herdr.seen"];
const runs: Run[] = [];
afterEach(async () => { for (const run of runs.splice(0)) await run.close(); });

function agent(core: FakeHcCore, name: string, state: string, seen: string | null): string {
  const labels: Record<string, string> = { [SPACE_LABEL]: "w", [WORKSPACE_NAME_LABEL]: "work", [TAB_LABEL]: "t", [TAB_NAME_LABEL]: "tab", [PANE_NAME_LABEL]: name, ...(seen !== null ? { [SEEN]: seen } : {}) };
  const { address } = core.spawn({ labels });
  core.setPaint(address, { body: `${name}\r\n` });
  core.reportStatus(address, { state, app: "claude" });
  return address;
}

const twoAgents = (seen: string | null = "0", first = "idle") => { const c = new FakeHcCore(); agent(c, "one", first, seen); agent(c, "two", "idle", seen); return c; };

async function secondAgentDot(run: Run) {
  await Screen.load();
  const s = new Screen(120, 40);
  try {
    s.write(run.host.output());
    const cells = s.cells();
    const rows = gridText(cells).flatMap((t, y) => /^ [●○·] work · tab/.test(t) ? [y] : []);
    const cell = cells.cells[rows[1]! * cells.cols + 1]!;
    return { ch: cell.ch, fg: cell.look.fg };
  } finally { s.dispose(); }
}

async function started(core = twoAgents(), live = true, focus = false): Promise<Run> {
  const run = await Run.start({ core, cols: 120, rows: 40 });
  runs.push(run);
  if (live) { await run.live(); await run.advance(1); }
  if (focus) await hostFocus(run, FOCUS_IN);
  return run;
}

const seenWrites = (run: Run, line?: number) => run.core.calls()
  .filter((c) => c.method === "terminal.label" && (line === undefined || c.line === line))
  .map((c) => ({ terminal: c.params["terminal"], seen: (c.params["labels"] as Record<string, unknown>)[SEEN] }));
const reportTurn = (core: FakeHcCore, terminal: string) => { core.reportStatus(terminal, { state: "working", app: "claude" }); core.reportStatus(terminal, { state: "idle", app: "claude" }); };
const endTurn = async (run: Run, terminal: string) => { reportTurn(run.core, terminal); await run.advance(20); };
const hostFocus = async (run: Run, focus: string) => { run.type(focus); await run.advance(20); };
const select = async (run: Run, id: string) => { run.loop.dispatch({ type: "select", target: { kind: "pane", id }, at: run.clock.current }); await run.advance(20); };
const keysAdv = async (run: Run, k: string, ms = 20) => { await run.keys(k); await run.advance(ms); };
const shownPane = (run: Run) => focused(run.loop.model().world, run.loop.model().focus).pane?.id;
const seenOne = (terminal = "t1", seen = "1") => ({ terminal, seen });

async function endsWhileDown(run: Run) {
  await run.cutLine(); await run.advance(1_000);
  expect(run.loop.link.state.kind).toBe("Offline");
  reportTurn(run.core, "t1");
  await run.listen(); await run.advance(6_000); await run.live(); await run.advance(20);
}

async function endsInMissedEvents(run: Run) {
  run.core.holdingEvents = true;
  reportTurn(run.core, "t1");
  run.core.missed(); await run.settle();
  run.core.releaseEvents(); await run.advance(20);
}

describe("the look rule", () => {
  const LOOKING: LookState = { hostFocused: true, inputAfterTurn: false, pane: "t1", live: true, drawn: true, overlay: false, online: true };
  it.each<[string, Partial<LookState>, string | null]>([
    ["a focused host, the focused pane live, drawn, nothing over it, online", {}, "t1"],
    ["the host unfocused", { hostFocused: false }, null],
    ["the host unfocused, input after the turn notwithstanding", { hostFocused: false, inputAfterTurn: true }, null],
    ["no focus reports and no input after the turn", { hostFocused: null }, null],
    ["no focus reports and input after the turn", { hostFocused: null, inputAfterTurn: true }, "t1"],
    ["no pane", { pane: null }, null],
    ["the first paint not complete", { live: false }, null],
    ["not drawn in the last frame", { drawn: false }, null],
    ["an overlay open", { overlay: true }, null],
    ["the link offline", { online: false }, null],
  ])("%s", (_name, change, looked) => expect(look({ ...LOOKING, ...change })).toBe(looked));
});

describe("read state through herdr.seen (UB Q7)", () => {
  it("marks seen when looked at, once per turn, only raises, joins unlabelled, and works core-only", async () => {
    expect(tuiEnv({ TERM: "xterm", OVIS_TOKEN: "exported", OVIS_URL: "http://127.0.0.1:9", HC_SOCKET: "/s/hc.sock" })).toEqual({ TERM: "xterm", HC_SOCKET: "/s/hc.sock" });

    const run = await started(twoAgents(), true, true);
    expect(seenWrites(run)).toEqual([]);
    run.core.reportStatus("t1", { state: "working", app: "claude" });
    for (const progress of [10, 20, 30, 40]) run.core.reportStatus("t1", { state: "working", app: "claude", progress });
    await run.advance(20);
    expect(seenWrites(run)).toEqual([]);
    run.core.reportStatus("t1", { state: "idle", app: "claude" });
    await run.advance(20);
    await endTurn(run, "t2");
    expect([seenWrites(run), run.core.terminal("t1").labels[SEEN], new Set(run.core.calls().map((c) => c.line)).size]).toEqual([[seenOne()], "1", 1]);
    await endTurn(run, "t1");
    expect(seenWrites(run)).toEqual([seenOne(), seenOne("t1", "2")]);

    const high = await started(twoAgents("5"), true, true);
    await endTurn(high, "t1"); await select(high, "t2"); await select(high, "t1");
    expect([seenWrites(high), high.core.terminal("t1").labels[SEEN]]).toEqual([[], "5"]);

    const join = await started(twoAgents(null));
    await endTurn(join, "t1");
    expect(seenWrites(join)).toEqual([]);
    await hostFocus(join, FOCUS_IN);
    expect(seenWrites(join)).toEqual([seenOne()]);
  }, TEST_MS);

  it("does not mark seen when unfocused, on another pane, under overlay, before Live, or while offline", async () => {
    const unfoc = await started(twoAgents(), true, true);
    await hostFocus(unfoc, FOCUS_OUT); await endTurn(unfoc, "t1");
    expect(seenWrites(unfoc)).toEqual([]);
    await hostFocus(unfoc, FOCUS_IN);
    expect(seenWrites(unfoc)).toEqual([seenOne()]);

    const other = await started(twoAgents(), true, true);
    await select(other, "t2"); await endTurn(other, "t1");
    expect(seenWrites(other)).toEqual([]);

    const cov = await started(twoAgents(), true, true);
    await cov.keys("ctrl+b,?"); await endTurn(cov, "t1");
    expect([cov.loop.report().mode.overlays, seenWrites(cov)]).toEqual([["help"], []]);

    const paint = await started(twoAgents(), false);
    paint.type(FOCUS_IN); reportTurn(paint.core, "t1"); await paint.settle();
    expect([paint.loop.panes.view("t1")?.state.kind === "Live", seenWrites(paint)]).toEqual([false, []]);
    await paint.live(); await paint.advance(20);
    expect(seenWrites(paint)).toEqual([seenOne()]);

    const off = await started(twoAgents(), true, true);
    await off.cutLine(); await off.advance(1_000);
    expect(off.loop.link.state.kind).toBe("Offline");
    reportTurn(off.core, "t1"); await off.advance(1_000);
    expect(seenWrites(off)).toEqual([]);
    await off.listen(); await off.advance(6_000); await off.live(); await off.advance(20);
    expect(seenWrites(off)).toEqual([seenOne()]);
  }, TEST_MS);

  it("lets external unread stand until refocused, updates sidebar dots quietly, and handles no-focus hosts & host replies", async () => {
    const run = await started(twoAgents(), true, true);
    await endTurn(run, "t1");
    const line = run.core.calls().find((c) => c.method === "terminal.label")!.line;
    const other = new HcConnection(() => run.core.transport());
    await other.call("terminal.label", { terminal: "t1", labels: { [SEEN]: "0" } });
    other.close();
    await run.advance(1_000);
    expect([seenWrites(run, line), run.core.terminal("t1").labels[SEEN]]).toEqual([[seenOne()], "0"]);
    await select(run, "t2"); await select(run, "t1");
    expect(seenWrites(run, line)).toEqual([seenOne(), seenOne()]);

    const dots = await started(twoAgents("0", "blocked"), true, true);
    await endTurn(dots, "t2");
    const doneDot = await secondAgentDot(dots);
    dots.core.reportStatus("t2", { state: "blocked", app: "claude" });
    await dots.advance(20);
    expect([doneDot, await secondAgentDot(dots), dots.loop.model().notices, dots.loop.report().mode.overlays])
      .toEqual([{ ch: "●", fg: [148, 226, 213] }, { ch: "●", fg: [243, 139, 168] }, [], []]);

    const nf = await started();
    await endTurn(nf, "t1"); await nf.advance(1_000);
    nf.type("\x1b]11;rgb:1111/2222/3333\x1b\\"); nf.type("\x1b[99;99~"); await nf.advance(20);
    expect([nf.loop.model().host.focused, nf.loop.report().actions.filter((a) => a.startsWith("read:")).slice(-2), seenWrites(nf)])
      .toEqual([null, ["read:reply", "read:unknown"], []]);
    await keysAdv(nf, "x"); expect(seenWrites(nf)).toEqual([seenOne()]);
    await endTurn(nf, "t1"); expect(seenWrites(nf)).toEqual([seenOne()]);
    await keysAdv(nf, "y"); expect(seenWrites(nf)).toEqual([seenOne(), seenOne("t1", "2")]);
  }, TEST_MS);

  it("follows shared zoom, ignores unseen transient focus/overlay toggles, and pins seen write to looked-at turn", async () => {
    const zRun = await started(twoAgents(), true, true);
    await select(zRun, "t2"); await endTurn(zRun, "t2");
    expect(seenWrites(zRun)).toEqual([seenOne("t2")]);
    const other = new HcConnection(() => zRun.core.transport());
    await other.call("doc.set", { name: OVIS_LAYOUT_DOC, value: { schema: 1, workspaces: [{ id: "w", tabs: [{ id: "t", root: { split: "right", ratio: 0.5, first: { leaf: "t1" }, second: { leaf: "t2" } }, zoomed: "t1" }] }] }, version: zRun.core.docs.get(OVIS_LAYOUT_DOC)?.version ?? 0 });
    other.close();
    await zRun.advance(1_000);
    expect([zRun.loop.panes.view("t2")?.covered, shownPane(zRun)]).toEqual([true, "t1"]);
    await endTurn(zRun, "t2"); await endTurn(zRun, "t1");
    expect(seenWrites(zRun)).toEqual([seenOne("t2"), seenOne("t1")]);

    const passed = await started(twoAgents(), true, true);
    await endTurn(passed, "t2"); await passed.keys("ctrl+b,w");
    passed.type("l"); passed.type("h"); await passed.advance(20);
    expect([shownPane(passed), seenWrites(passed), passed.core.terminal("t2").labels[SEEN]]).toEqual(["t1", [], "0"]);

    const shown = await started(twoAgents(), true, true);
    await endTurn(shown, "t2"); await shown.keys("ctrl+b,w");
    shown.type("l"); await shown.advance(20); shown.type("h"); await shown.advance(20);
    expect([shownPane(shown), seenWrites(shown), shown.core.terminal("t2").labels[SEEN]]).toEqual(["t1", [seenOne("t2")], "1"]);

    const help = await started(twoAgents(), true, true);
    await help.keys("ctrl+b,?"); await endTurn(help, "t1");
    const written = help.host.bytes().length;
    help.type("\r\x02?"); await help.advance(20);
    expect([help.loop.report().mode.overlays, help.host.bytes().length - written, seenWrites(help), help.core.terminal("t1").labels[SEEN]]).toEqual([["help"], 0, [], "0"]);
    await keysAdv(help, "enter");
    expect([help.loop.report().mode.overlays, seenWrites(help)]).toEqual([[], [seenOne()]]);

    const late = await started(twoAgents(), true, true);
    const answer = Promise.withResolvers<void>();
    const call = late.loop.link.call.bind(late.loop.link);
    late.loop.link.call = async (method, params, timeout) => { if (method === "terminal.get") await answer.promise; return call(method, params, timeout); };
    await endTurn(late, "t1"); await select(late, "t2"); await endTurn(late, "t1");
    expect(seenWrites(late)).toEqual([]);
    answer.resolve(); await late.advance(20);
    expect([seenWrites(late), late.core.terminal("t1").turn, late.core.terminal("t1").labels[SEEN]]).toEqual([[seenOne()], 2, "1"]);
  }, TEST_MS);
});

describe("unwatched turns and monotonic herdr.seen", () => {
  it.each([["while the line was down", endsWhileDown], ["in events the screen missed", endsInMissedEvents]] as const)(
    "no focus reports: turn ended %s stays unread until a key is read after it", async (_how, ends) => {
      const run = await started();
      await keysAdv(run, "A"); await ends(run);
      await select(run, "t2"); await select(run, "t1");
      expect([run.core.terminal("t1").turn, run.core.terminal("t1").labels[SEEN], seenWrites(run)]).toEqual([1, "0", []]);
      await keysAdv(run, "B");
      expect(seenWrites(run)).toEqual([seenOne()]);
    }, TEST_MS);

  it("handles terminals born offline, missed events on focus-reporting host, pre-turn keys, and restarted core addresses", async () => {
    const born = await started();
    await keysAdv(born, "A"); await born.cutLine(); await born.advance(1_000);
    const made = agent(born.core, "three", "working", "0");
    born.core.reportStatus(made, { state: "idle", app: "claude" });
    await born.listen(); await born.advance(6_000); await select(born, made); await born.live(); await born.advance(20);
    expect([shownPane(born), born.core.terminal(made).turn, seenWrites(born)]).toEqual([made, 1, []]);
    await keysAdv(born, "B");
    expect(seenWrites(born)).toEqual([seenOne(made)]);

    const foc = await started(twoAgents(), true, true);
    await endsInMissedEvents(foc);
    expect(seenWrites(foc)).toEqual([seenOne()]);

    const pre = await started();
    await keysAdv(pre, "x"); await endTurn(pre, "t1"); await endTurn(pre, "t2");
    expect([pre.loop.model().notices, seenWrites(pre)]).toEqual([[], []]);

    const rst = await started(twoAgents(), true, true);
    for (let turn = 1; turn <= 3; turn++) await endTurn(rst, "t1");
    expect(rst.core.terminal("t1").labels[SEEN]).toBe("3");
    const next = twoAgents();
    reportTurn(next, "t1");
    await rst.cutLine();
    const listening = await next.listen(rst.socket);
    try {
      await rst.advance(6_000); await rst.live(); await rst.advance(20);
      expect([next.terminal("t1").turn, next.terminal("t1").labels[SEEN]]).toEqual([1, "1"]);
    } finally { await listening.close(); }
  }, TEST_MS);

  const readLabel = (other: HcConnection, turn: string) => other.call("terminal.label", { terminal: "t1", labels: { [SEEN]: turn } });
  const newerRead = async (run: Run, other: HcConnection) => { await endTurn(run, "t1"); await readLabel(other, "2"); await run.advance(20); };
  const newerReadInSnapshot = async (run: Run, other: HcConnection) => {
    run.core.holdingEvents = true;
    reportTurn(run.core, "t1"); await readLabel(other, "2"); reportTurn(run.core, "t1");
    run.core.missed(); await run.settle(); run.core.releaseEvents(); await run.advance(20);
  };
  const readThenUnread = async (run: Run, other: HcConnection) => { await readLabel(other, "1"); await readLabel(other, "0"); await run.advance(20); };

  it.each<[string, boolean, typeof newerRead, { turn: number; seen: string; wrote: { terminal: unknown; seen: unknown }[] }]>([
    ["begins: newer read stands", true, newerRead, { turn: 2, seen: "2", wrote: [] }],
    ["goes on: newer read stands", false, newerRead, { turn: 2, seen: "2", wrote: [] }],
    ["begins: newer read in snapshot stands", true, newerReadInSnapshot, { turn: 3, seen: "2", wrote: [] }],
    ["begins: same turn marked unread writes", true, readThenUnread, { turn: 1, seen: "1", wrote: [seenOne()] }],
  ])("late answer (%s)", async (_name, begins, meanwhile, leaves) => {
    const run = await started();
    const answer = Promise.withResolvers<void>();
    let waiting = false;
    const call = run.loop.link.call.bind(run.loop.link);
    run.loop.link.call = async (method, params, timeout) => {
      const result = await call(method, params, timeout);
      if (waiting && method === "terminal.get") await answer.promise;
      return result;
    };
    if (begins) { await endTurn(run, "t1"); waiting = true; await hostFocus(run, FOCUS_IN); }
    else { await hostFocus(run, FOCUS_IN); waiting = true; await endTurn(run, "t1"); }
    await hostFocus(run, FOCUS_OUT);
    const other = new HcConnection(() => run.core.transport());
    await meanwhile(run, other);
    other.close();
    answer.resolve(); await run.advance(20);
    const own = run.core.calls().find((m) => m.method === "events.subscribe")!.line;
    expect({ turn: run.core.terminal("t1").turn, seen: run.core.terminal("t1").labels[SEEN], wrote: seenWrites(run, own) }).toEqual(leaves);
  }, TEST_MS);
});
