import { afterEach, expect, it } from "bun:test";
import { editLayout, passthroughEdit } from "../../server/herdr-core/layout-ops.ts";
import { PANE_NAME_LABEL } from "../../server/herdr-core/snapshot.ts";
import { BEHIND_WRITE_EVENTS, FRAME_PASS_MS, QUIT_BOUND_MS } from "../model/deadlines.ts";
import { STRINGS } from "../strings.ts";
import { demo } from "../testing/fixtures/demo.ts";
import { Run } from "../testing/run.ts";

const TEST_MS = 60_000;
const [PRESS, RIGHT_CLICK] = ["\x1b[<1;6;4M", "\x1b[<2;33;6M\x1b[<2;33;6m"];
const runs: Run[] = [];
const replies: (() => void)[] = [];
afterEach(async () => {
  for (const r of replies.splice(0)) r();
  for (const run of runs.splice(0)) await run.close();
});

const hex = (text: string) => Buffer.from(text).toString("hex");
const bytes = (run: Run) => ["t1", "t2"].map((id) => run.core.program(id).receivedHex());
const busy = (run: Run) => run.loop.model().notices.filter((n) => n.code === "layout_busy");
const overlays = (run: Run) => run.loop.report().mode.overlays;
const noticeCodes = (run: Run) => run.loop.model().notices.map((n) => n.code);
const openMenu = async (run: Run) => { run.loop.dispatch({ type: "action", action: "menu", at: run.clock.current }); await run.advance(FRAME_PASS_MS); };
const typeSettle = async (run: Run, text: string) => { run.type(text); await run.settle(); };
const release = async (run: Run, answer: () => void) => { answer(); await run.advance(200); };

async function heldRename(mouse = false, cols = 120, prepare?: (run: Run) => Promise<void>) {
  const run = await Run.start({ fixture: demo, cols, rows: 80 });
  runs.push(run);
  await run.live(); await run.advance(1);
  await prepare?.(run);
  if (mouse) { run.core.program("t1").output("\x1b[?1002h\x1b[?1006h"); await run.advance(20); await typeSettle(run, "\x1b[<1;33;6M"); }
  const [written, answer] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  replies.push(answer.resolve);
  const call = run.loop.link.call.bind(run.loop.link);
  run.loop.link.call = async (method, params, timeout) => {
    if (method === "terminal.label" && "labels" in params && params.labels && Object.hasOwn(params.labels, PANE_NAME_LABEL)) {
      run.loop.link.call = call;
      const result = await call(method, params, timeout);
      written.resolve();
      await answer.promise;
      return result;
    }
    return call(method, params, timeout);
  };
  run.type("\x02Prenamed\r");
  await written.promise;
  await run.advance(20);
  return { run, answer: answer.resolve };
}

function click(run: Run, text: string, button: 0 | 2 = 0): string {
  const grid = run.grid();
  const row = grid.findIndex((l) => l.includes(text));
  expect(row).toBeGreaterThan(0);
  const col = grid[row]!.indexOf(text);
  return `\x1b[<${button};${col + 1};${row + 1}M\x1b[<${button};${col + 1};${row + 1}m`;
}

it.each(["a letter", "arrows and Enter", "Reload key", "Reload click", "Escape", "row click", "wheel"])(
  "held menu input is refused once and never replayed: %s", async (input) => {
    const { run, answer } = await heldRename();
    await openMenu(run);
    const menu = run.loop.model().overlays.at(-1);
    if (menu?.kind !== "menu") throw new Error("menu did not open");
    const typed = input === "a letter" ? "x" : input === "arrows and Enter" ? "\x1b[B\x1b[B\r" : input === "Reload key" ? "\x02R"
      : input === "Reload click" ? click(run, STRINGS.menuEntries.reload_config) : input === "Escape" ? "\x1b[27u"
      : input === "row click" ? click(run, STRINGS.menuEntries.settings) : "\x1b[<64;40;20M";
    await typeSettle(run, typed);
    const once = busy(run);
    expect(once).toHaveLength(1);
    await typeSettle(run, typed);
    expect([run.loop.model().overlays.at(-1), run.loop.model().focus.panes["t-main"], bytes(run), busy(run), run.loop.report().actions.includes("reload_keys")])
      .toEqual([menu, "t1", ["", ""], once, false]);
    answer(); await run.settle();
    run.type("\r");
    let during = false;
    run.host.duringNextWrite(() => { during = true; run.type("\r"); });
    run.core.program("t1").output("frame");
    await run.advance(200);
    expect([during, run.loop.model().overlays.at(-1), run.loop.model().focus.panes["t-main"], bytes(run), busy(run)]).toEqual([true, menu, "t1", ["", ""], once]);
    await typeSettle(run, "\rz");
    expect([overlays(run), noticeCodes(run).includes("not_built"), bytes(run)]).toEqual([[], true, ["7a", ""]]);
  }, TEST_MS);

it.each(["confirm", "navigate", "help", "text"] as const)("a held %s keeps its state and resumes after an accepted frame", async (kind) => {
  const { run, answer } = await heldRename();
  const action = kind === "confirm" ? "close_workspace" : kind === "navigate" ? "workspace_picker" : kind === "help" ? "help" : "rename_pane";
  run.loop.dispatch({ type: "action", action, at: run.clock.current });
  await run.advance(FRAME_PASS_MS);
  const { overlays: savedOverlays, mode, focus } = run.loop.model();
  run.type("1jy\r\x1b[27u\x1b[B");
  await typeSettle(run, "1jy\r\x1b[27u\x1b[B");
  expect([run.loop.model().overlays, run.loop.model().mode, run.loop.model().focus, busy(run).length, bytes(run)]).toEqual([savedOverlays, mode, focus, 1, ["", ""]]);
  await release(run, answer);
  expect([run.loop.model().overlays, run.loop.model().mode]).toEqual([savedOverlays, mode]);
  await typeSettle(run, "\x1b[27u");
  expect([overlays(run), run.loop.model().mode.name, run.core.calls().filter((c) => c.method === "terminal.kill" || c.method === "terminal.rm")]).toEqual([[], "terminal", []]);
}, TEST_MS);

it.each(["~R", "~\r", "~w", "~D", "~P", "~x"])("a refused shortcut preserves plain text in the same read: %s", async (shortcut) => {
  const { run, answer } = await heldRename();
  run.loop.dispatch({ type: "keys", keys: { prefix: "~" }, at: run.clock.current });
  await typeSettle(run, `a${shortcut}b`);
  expect([bytes(run), overlays(run), run.loop.model().mode.name, busy(run).length, run.loop.report().actions.includes("reload_keys")]).toEqual([["", ""], [], "terminal", 1, false]);
  await release(run, answer);
  expect([bytes(run), run.loop.report().actions.includes("reload_keys")]).toEqual([["6162", ""], false]);
  await typeSettle(run, "c");
  expect(bytes(run)).toEqual(["616263", ""]);
}, TEST_MS);

it("refuses menu right-clicks, queues passthrough right-clicks, deduplicates notices, and never fills the pane queue with refused/motion events", async () => {
  for (const cols of [120, 60]) {
    const { run } = await heldRename(false, cols);
    run.type("\x02w"); run.type("\x02?"); await run.advance(FRAME_PASS_MS);
    expect([busy(run).length, run.grid().join("\n").split("layout_busy").length - 1, overlays(run)]).toEqual([1, 1, []]);
  }

  const rc = await heldRename();
  await typeSettle(rc.run, RIGHT_CLICK);
  const once = busy(rc.run);
  expect([overlays(rc.run), once.map((n) => n.data)]).toEqual([[], [{ action: "context" }]]);
  rc.run.type(click(rc.run, "문서", 2));
  await typeSettle(rc.run, RIGHT_CLICK);
  expect([overlays(rc.run), busy(rc.run)]).toEqual([[], once]);
  await release(rc.run, rc.answer);
  expect([overlays(rc.run), rc.run.loop.report().actions.filter((a) => a.startsWith("context:")), bytes(rc.run)]).toEqual([[], [], ["", ""]]);
  await typeSettle(rc.run, RIGHT_CLICK);
  expect(overlays(rc.run)).toEqual(["context"]);

  const pt = await heldRename(false, 120, async (r) => {
    r.core.program("t1").output("\x1b[?1002h\x1b[?1006h");
    await editLayout(r.loop.link, passthroughEdit("t1", true));
    await r.advance(20);
  });
  await typeSettle(pt.run, RIGHT_CLICK);
  expect([overlays(pt.run), busy(pt.run), bytes(pt.run)]).toEqual([[], [], ["", ""]]);
  await release(pt.run, pt.answer);
  expect([overlays(pt.run), busy(pt.run), bytes(pt.run)]).toEqual([[], [], [hex("\x1b[<2;6;4M\x1b[<2;6;4m"), ""]]);

  const q1 = await heldRename();
  for (let i = 0; i < BEHIND_WRITE_EVENTS - 2; i++) q1.run.type("x");
  q1.run.type(RIGHT_CLICK); await typeSettle(q1.run, "Y");
  expect(noticeCodes(q1.run)).toEqual(["layout_busy"]);
  await release(q1.run, q1.answer);
  expect([bytes(q1.run), overlays(q1.run)]).toEqual([[hex("x".repeat(BEHIND_WRITE_EVENTS - 2) + "Y"), ""], []]);

  const q2 = await heldRename();
  await openMenu(q2.run);
  for (let i = 0; i <= BEHIND_WRITE_EVENTS; i++) q2.run.type("x");
  await q2.run.settle();
  expect(noticeCodes(q2.run)).toEqual(["layout_busy"]);
  await release(q2.run, q2.answer);
  expect([overlays(q2.run), bytes(q2.run)]).toEqual([["menu"], ["", ""]]);
  await typeSettle(q2.run, "\rz");
  expect(bytes(q2.run)).toEqual(["7a", ""]);

  const q3 = await heldRename();
  for (let i = 0; i <= BEHIND_WRITE_EVENTS; i++) q3.run.type(`\x1b[<35;${30 + (i % 40)};20M`);
  await typeSettle(q3.run, "a");
  expect(q3.run.loop.model().notices).toEqual([]);
  await release(q3.run, q3.answer);
  expect(bytes(q3.run)).toEqual(["61", ""]);

  const q4 = await heldRename();
  q4.run.loop.dispatch({ type: "keys", keys: { prefix: "~" }, at: q4.run.clock.current });
  for (let i = 0; i <= BEHIND_WRITE_EVENTS; i++) q4.run.type("~R");
  await typeSettle(q4.run, "a");
  expect(noticeCodes(q4.run)).toEqual(["layout_busy"]);
  await release(q4.run, q4.answer);
  expect([bytes(q4.run), q4.run.loop.report().actions.includes("reload_keys")]).toEqual([["61", ""], false]);
}, TEST_MS);

it("queues plain text/paste and pending prefix across holds, refuses stale-frame clicks, and drops overlay-owned prefix", async () => {
  const plain = await heldRename();
  await typeSettle(plain.run, "text\x1b[200~paste\x1b[201~\r");
  expect([bytes(plain.run), busy(plain.run)]).toEqual([["", ""], []]);
  await release(plain.run, plain.answer);
  expect(bytes(plain.run)).toEqual([hex("textpaste\r"), ""]);

  const armed = await heldRename();
  armed.run.loop.dispatch({ type: "keys", keys: { prefix: "~" }, at: armed.run.clock.current });
  await typeSettle(armed.run, "a~");
  await release(armed.run, armed.answer);
  expect([bytes(armed.run), armed.run.loop.model().armed]).toEqual([["61", ""], true]);
  armed.run.type("q"); await armed.run.advance(QUIT_BOUND_MS + 100);
  expect([await armed.run.loop.done, bytes(armed.run)]).toEqual([expect.objectContaining({ kind: "quit" }), ["61", ""]]);

  const stale = await heldRename(true);
  await openMenu(stale.run);
  const row = click(stale.run, STRINGS.menuEntries.settings);
  stale.run.loop.dispatch({ type: "close_overlay", at: stale.run.clock.current });
  expect(overlays(stale.run)).toEqual([]);
  await typeSettle(stale.run, row);
  expect([bytes(stale.run), busy(stale.run).length]).toEqual([[hex(PRESS), ""], 1]);
  await release(stale.run, stale.answer);
  expect(bytes(stale.run)).toEqual([hex(PRESS), ""]);
  await typeSettle(stale.run, "\x1b[<1;36;6m");
  expect(bytes(stale.run)).toEqual([hex(PRESS + "\x1b[<1;9;4m"), ""]);

  for (const closes of [false, true]) {
    const ov = await heldRename();
    await openMenu(ov.run);
    ov.run.type("\x02");
    if (closes) { ov.run.loop.dispatch({ type: "close_overlay", at: ov.run.clock.current }); ov.run.type("\x1b[I"); }
    await release(ov.run, ov.answer);
    expect(ov.run.loop.model().armed).toBe(false);
    if (!closes) ov.run.type("\x1b[27u");
    await typeSettle(ov.run, "q");
    expect([bytes(ov.run), ov.run.loop.report().actions.includes("quit")]).toEqual([["71", ""], false]);
  }
}, TEST_MS);

it.each(["joined", "split"] as const)("ordering (%s): detach crosses menu, pre-menu input replays to pane, and multi-gesture coordinates persist", async (ordering) => {
  const det = await heldRename();
  await openMenu(det.run);
  if (ordering === "joined") det.run.type("\x02q"); else { det.run.type("\x02"); det.run.type("q"); }
  await det.run.advance(QUIT_BOUND_MS + 100);
  expect([await det.run.loop.done, bytes(det.run)]).toEqual([expect.objectContaining({ kind: "quit" }), ["", ""]]);

  const pre = await heldRename();
  if (ordering === "joined") pre.run.type("\rz"); else { pre.run.type("\r"); pre.run.type("z"); }
  await pre.run.settle();
  await openMenu(pre.run);
  expect([overlays(pre.run), bytes(pre.run)]).toEqual([["menu"], ["", ""]]);
  await release(pre.run, pre.answer);
  expect([bytes(pre.run), overlays(pre.run), pre.run.loop.model().focus.panes["t-main"]]).toEqual([[hex("\rz"), ""], ["menu"], "t1"]);

  const two = await heldRename(true);
  const reports = ["\x1b[<33;34;6M", "\x1b[<1;35;6m", "\x1b[<1;36;6M", "\x1b[<33;37;6M", "\x1b[<1;38;6m"];
  if (ordering === "joined") two.run.type(reports.join("")); else for (const rep of reports) await typeSettle(two.run, rep);
  expect(bytes(two.run)).toEqual([hex(PRESS), ""]);
  await release(two.run, two.answer);
  const gestures = hex(PRESS + "\x1b[<33;7;4M\x1b[<1;8;4m\x1b[<1;9;4M\x1b[<33;10;4M\x1b[<1;11;4m");
  expect(bytes(two.run)).toEqual([gestures, ""]);
  await typeSettle(two.run, "\x1b[<1;39;6m");
  expect(bytes(two.run)).toEqual([gestures, ""]);
}, TEST_MS);

it.each(["after", "before"] as const)("a program's held button survives a held menu (%s first paint)", async (ordering) => {
  const { run, answer } = await heldRename(true);
  run.loop.dispatch({ type: "action", action: "menu", at: run.clock.current });
  if (ordering === "before") {
    await typeSettle(run, "\x1b[<33;34;6M\x1b[<1;35;6m");
    await run.advance(FRAME_PASS_MS);
    expect(busy(run)).toEqual([]);
  } else {
    await run.advance(FRAME_PASS_MS);
    await typeSettle(run, click(run, STRINGS.menuEntries.settings));
    expect(bytes(run)).toEqual([hex(PRESS), ""]);
    await typeSettle(run, "\x1b[<33;34;6M\x1b[<1;35;6m");
    expect(busy(run)).toHaveLength(1);
  }
  expect(bytes(run)).toEqual([hex(PRESS), ""]);
  await release(run, answer);
  const gesture = hex(PRESS + "\x1b[<33;7;4M\x1b[<1;8;4m");
  expect([overlays(run), bytes(run)]).toEqual([["menu"], [gesture, ""]]);
  await typeSettle(run, "\x1b[<1;36;6m");
  expect(bytes(run)).toEqual([gesture, ""]);
}, TEST_MS);
