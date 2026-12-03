import { afterEach, describe, expect, it } from "bun:test";
import { HcConnection, HcError, HcReplyError, type HelloInfo } from "../../server/herdr-core/connection.ts";
import { FakeHcCore } from "../../server/herdr-core/core.fake.ts";
import { leaves, type LayoutNode, OVIS_LAYOUT_DOC, place as placeTree } from "../../server/herdr-core/layout-doc.ts";
import { editLayout, zoomEdit } from "../../server/herdr-core/layout-ops.ts";
import { buildSnapshot, LAYOUT_DOC, TAB_NAME_LABEL, WORKSPACE_NAME_LABEL } from "../../server/herdr-core/snapshot.ts";
import type { RunEffect } from "../model/effects.ts";
import type { Target } from "../model/focus.ts";
import { place } from "../testing/fixtures/fixture.ts";
import { Run } from "../testing/run.ts";
import { type LayoutAnswer, LayoutWrites } from "./layout.ts";
import { ovisServer } from "./ovis-server.ts";
import { CoreWorld } from "./world.ts";

const TEST_MS = 120_000;
const pane = (id: string): Target => ({ kind: "pane", id });
const calls = (core: FakeHcCore, ...methods: string[]) => core.calls().filter((c) => methods.includes(c.method));
const docSets = (core: FakeHcCore) => calls(core, "doc.set");
const kills = (core: FakeHcCore) => calls(core, "terminal.kill").map((c) => c.params["terminal"]).sort();
const conflicts = (core: FakeHcCore) => core.log.filter((e) => e.what === "reply" && e.method === "doc.set" && e.error?.kind === "conflict").length;
const layoutDoc = (core: FakeHcCore) => core.docs.get(OVIS_LAYOUT_DOC)?.value as { workspaces: { id: string; tabs: { id: string; root: LayoutNode; zoomed: string | null }[] }[] } | undefined;
const tabOf = (core: FakeHcCore, id: string) => layoutDoc(core)!.workspaces.flatMap((w) => w.tabs).find((t) => t.id === id)!;
const created = (core: FakeHcCore, address: string) => core.terminal(address).created_ms;
const seenOf = (core: FakeHcCore, ...ids: string[]) => ids.map((id) => ({ id, created: created(core, id) }));
const focusOf = (run: Run) => { const s = run.loop.model(); return s.focus.panes[s.focus.tabs[s.focus.workspace!]!]; };

function twoWorkspaces(): FakeHcCore {
  const core = new FakeHcCore();
  for (const [s, sn, t, tn, body] of [["w", "work", "t", "main", "one"], ["w", "work", "t", "main", "two"], ["w", "work", "s", "side", "three"], ["v", "docs", "u", "notes", "four"]] as const) {
    place(core, { space: s, spaceName: sn, tab: t, tabName: tn }, `${body}\r\n`);
  }
  return core;
}

function wrapHc(core: FakeHcCore, intercept: (method: string, params: Record<string, unknown>, next: () => Promise<unknown>) => Promise<unknown>): Pick<HcConnection, "call" | "hello"> {
  const line = new HcConnection(() => core.transport());
  return {
    hello: () => line.hello() as Promise<HelloInfo>,
    call: ((method: string, params: Record<string, unknown>, timeout?: number) =>
      intercept(method, params, () => (line.call as (m: string, p: Record<string, unknown>, t?: number) => Promise<unknown>)(method, params, timeout))) as HcConnection["call"],
  };
}

function screen(core: FakeHcCore, folder?: string, hc: Pick<HcConnection, "call" | "hello"> = new HcConnection(() => core.transport())) {
  const answers: LayoutAnswer[] = [];
  const writes = new LayoutWrites({ hc, model: new CoreWorld().model, folder, answer: (a) => answers.push(a), server: ovisServer(null) });
  return {
    answers, writes,
    run: (action: RunEffect["action"], target: Target | null = null, more: Partial<RunEffect> = {}) =>
      writes.run({ type: "run", action, target, index: null, name: null, ...more }),
    notices: (): Record<string, unknown>[] => answers.flatMap((a) => a.type === "notice" ? [{ code: a.code, ...a.data, ...(a.calm ? { calm: true } : {}) }] : []),
  };
}

async function snapshotOf(core: FakeHcCore) {
  const list = await new HcConnection(() => core.transport()).call("terminal.list", {});
  return buildSnapshot(list.terminals, core.docs.get(LAYOUT_DOC)?.value ?? null, "0.1.18", () => 0, core.docs.get(OVIS_LAYOUT_DOC)?.value ?? null);
}

const runs: Run[] = [];
afterEach(async () => { for (const run of runs.splice(0)) await run.close(); });
async function start(core: FakeHcCore, cols = 120, rows = 40): Promise<Run> {
  const run = await Run.start({ core, cols, rows });
  runs.push(run); await run.live(); await run.advance(1);
  return run;
}

describe("the screen's layout writes", () => {
  it("resolves second-writer conflicts, silent single replay, double-conflict calm notice, and half-done split", async () => {
    const core = twoWorkspaces();
    const [readDone, held] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let holding = true;
    const browser = wrapHc(core, async (method, _p, next) => { if (method === "doc.set" && holding) { holding = false; readDone.resolve(); await held.promise; } return next(); });
    const browserZoom = editLayout(browser, zoomEdit("t2", "on"));
    await readDone.promise;
    const ours = screen(core);
    await ours.run("split_vertical", pane("t1"));
    held.resolve();
    expect(await browserZoom).toEqual({ reason: null, changed: true });
    const made = core.calls().find((c) => c.method === "terminal.run")!;
    const added = leaves(tabOf(core, "t").root).find((l) => !["t1", "t2"].includes(l))!;
    expect([conflicts(core), docSets(core).length, leaves(tabOf(core, "t").root), tabOf(core, "t").zoomed, ours.answers, made.params["labels"]])
      .toEqual([1, 3, ["t1", added, "t2"], "t2", [{ type: "follow", target: pane(added), away: null }], expect.objectContaining({ "herdr.space": "w", "herdr.tab": "t" })]);

    const silent = twoWorkspaces(); const once = screen(silent); silent.conflictNext(1);
    await once.run("zoom", pane("t1"));
    expect([docSets(silent).length, conflicts(silent), tabOf(silent, "t").zoomed, once.notices()]).toEqual([2, 1, "t1", []]);

    const twice = twoWorkspaces(); const lost = screen(twice); twice.conflictNext(2);
    await lost.run("zoom", pane("t1"));
    expect([conflicts(twice), twice.docs.get(OVIS_LAYOUT_DOC)?.value ?? null, lost.notices()])
      .toEqual([2, null, [{ code: "layout_conflict", action: "zoom", calm: true }]]);

    const half = twoWorkspaces(); const halfScreen = screen(half); half.conflictNext(2);
    await halfScreen.run("split_horizontal", pane("t1"));
    const address = half.log.flatMap((e) => e.what === "reply" && e.method === "terminal.run" ? [(e.result as { address: string }).address] : [])[0]!;
    const right = (await snapshotOf(half)).layouts.find((l) => l.tab_id === "t")!.panes.reduce((best, one) => one.rect.x > best.rect.x ? one : best);
    expect([calls(half, "terminal.run").length, calls(half, "terminal.kill", "terminal.rm").length, half.terminal(address).state, right.pane_id, halfScreen.notices()])
      .toEqual([1, 0, "live", address, [{ code: "layout_not_saved", action: "split_horizontal" }]]);
  }, TEST_MS);

  it("produces the same layout picture as the browser snapshot and supports step/resize moves", async () => {
    const core = twoWorkspaces();
    const ours = screen(core, "/home/u/project");
    for (const [a, t] of [["split_horizontal", pane("t2")], ["swap_pane_left", pane("t2")], ["move_tab_previous", { kind: "tab", id: "s" }], ["navigate_move_up", { kind: "workspace", id: "v" }]] as const) await ours.run(a, t);
    const terminals = (await new HcConnection(() => core.transport()).call("terminal.list", { all: true })).terminals;
    const world = new CoreWorld();
    world.notice({ type: "snapshot", epoch: 1, cause: "connect", seq: 1, terminals });
    world.notice({ type: "doc", epoch: 1, name: OVIS_LAYOUT_DOC, doc: core.docs.get(OVIS_LAYOUT_DOC)! });
    const [view, shown] = [world.view(), await snapshotOf(core)];
    const picture = view.world.workspaces.map((w) => ({ id: w.id, tabs: w.tabs.map((t) => ({ id: t.id, panes: t.panes.map((p) => p.id), rects: placeTree(view.tabs.get(t.id)!.root).panes })) }));
    const browser = shown.workspaces.map((w) => ({
      id: w.workspace_id,
      tabs: shown.tabs.filter((t) => t.workspace_id === w.workspace_id).map((t) => {
        const l = shown.layouts.find((one) => one.tab_id === t.tab_id)!;
        return { id: t.tab_id, panes: l.panes.map((p) => p.pane_id), rects: l.panes.map((p) => ({ pane_id: p.pane_id, rect: p.rect })) };
      }),
    }));
    expect([picture, picture.map((w) => w.id), picture[1]!.tabs.map((t) => t.id), ours.notices()]).toEqual([browser, ["v", "w"], ["s", "t"], []]);

    const stepCore = twoWorkspaces(); const step = screen(stepCore);
    await step.run("move_tab_next", { kind: "tab", id: "t" }); await step.run("navigate_move_down", { kind: "workspace", id: "w" });
    await step.run("move_tab_next", { kind: "tab", id: "t" }); await step.run("resize_pane_right", pane("t1"));
    const snap = await snapshotOf(stepCore);
    expect([snap.workspaces.map((w) => w.workspace_id), snap.tabs.filter((t) => t.workspace_id === "w").map((t) => t.tab_id), step.notices(), (tabOf(stepCore, "t").root as { ratio: number }).ratio])
      .toEqual([["v", "w"], ["s", "t"], [{ code: "layout_unchanged", action: "move_tab_next", reason: "last", calm: true }], 0.55]);
  }, TEST_MS);

  it("keeps focus local across two screens and shares zoom via layout document without narrow writes", async () => {
    const core = twoWorkspaces();
    const [one, two] = [await start(core), await start(core)];
    const before = core.calls().length;
    one.loop.dispatch({ type: "select", target: pane("t2"), at: one.clock.current });
    two.loop.dispatch({ type: "select", target: { kind: "workspace", id: "v" }, at: two.clock.current });
    await one.keys("ctrl+b,l"); await two.keys("ctrl+b,n"); await one.advance(20); await two.advance(20);
    const seenOnly = (c: { method: string; params: Record<string, unknown> }) => c.method === "terminal.label" && Object.keys(c.params["labels"] as object).join() === "herdr.seen";
    const sent = core.calls().slice(before).filter((c) => !["terminal.list", "terminal.attach", "machine.list", "terminal.get", "doc.get"].includes(c.method) && !seenOnly(c));
    expect([focusOf(one), focusOf(two), sent]).toEqual(["t2", "t4", []]);

    const zCore = twoWorkspaces();
    const [z1, z2] = [await start(zCore), await start(zCore)];
    await z1.keys("ctrl+b,z"); await z1.advance(20); await z2.advance(20);
    const border = z2.grid()[1]!;
    expect([tabOf(zCore, "t").zoomed, z2.loop.panes.view("t1")?.covered, z2.loop.panes.view("t2")?.covered, border.slice(26).startsWith("┌"), border.endsWith("┐"), border.slice(27, -1).includes("┐")])
      .toEqual(["t1", false, true, true, true, false]);

    const narrow = twoWorkspaces();
    const small = await start(narrow, 64, 24);
    small.host.resize(60, 24); await small.advance(1_000);
    expect(docSets(narrow)).toEqual([]);
  }, TEST_MS);

  it("rechecks targets at close accept (direct, stale, late-joining, ended, and confirm dialog)", async () => {
    const c1 = twoWorkspaces(); const s1 = screen(c1);
    await s1.run("close_workspace", { kind: "workspace", id: "w" }, { seen: seenOf(c1, "t1", "t2", "t3") });
    expect([kills(c1), c1.terminal("t4").state, s1.notices()]).toEqual([["t1", "t2", "t3"], "live", []]);

    const c2 = twoWorkspaces(); const s2 = screen(c2);
    await s2.run("close_pane", pane("t1"), { seen: [{ id: "t1", created: created(c2, "t1") - 1 }] });
    const c3 = twoWorkspaces(); const s3 = screen(c3); const seen3 = seenOf(c3, "t1", "t2", "t3");
    place(c3, { space: "w", spaceName: "work", tab: "s", tabName: "side" }, "late\r\n");
    await s3.run("close_workspace", { kind: "workspace", id: "w" }, { seen: seen3 });
    expect([kills(c2).length, s2.notices(), kills(c3).length, s3.notices()])
      .toEqual([0, [{ code: "target_changed", action: "close_pane" }], 0, [{ code: "target_changed", action: "close_workspace" }]]);

    const c4 = twoWorkspaces(); const run = await start(c4);
    await run.keys("ctrl+b,D");
    const overlay = run.loop.model().overlays[0];
    expect([run.loop.report().mode.overlays, overlay?.kind === "confirm" ? overlay.seen : null]).toEqual([["confirm"], seenOf(c4, "t1", "t2", "t3")]);
    place(c4, { space: "w", spaceName: "work", tab: "s", tabName: "side" }, "late\r\n");
    await run.advance(20); await run.keys("y"); await run.advance(20);
    expect([kills(c4).length, run.loop.model().notices.map((n) => n.code)]).toEqual([0, ["target_changed"]]);
    await run.keys("ctrl+b,D"); await run.keys("y"); await run.advance(20);
    expect([kills(c4), c4.terminal("t4").state]).toEqual([["t1", "t2", "t3", "t5"], "live"]);

    const c5 = twoWorkspaces(); c5.program("t2").exit(0); const s5 = screen(c5);
    const ends = (c: FakeHcCore) => calls(c, "terminal.kill", "terminal.rm").map((x) => `${x.method} ${String(x.params["terminal"])}`).sort();
    await s5.run("close_pane", pane("t2"), { seen: seenOf(c5, "t2") });
    const refused = { code: "layout_refused", action: "close_pane", reason: "pane_not_found" };
    expect([ends(c5), s5.notices()]).toEqual([[], [refused]]);
    await s5.run("close_tab", { kind: "tab", id: "t" }, { seen: seenOf(c5, "t1") });
    expect([ends(c5), s5.notices()]).toEqual([["terminal.kill t1", "terminal.rm t1"], [refused]]);

    const c6 = twoWorkspaces(); let lists = 0;
    const s6 = screen(c6, undefined, wrapHc(c6, async (method, _p, next) => {
      const answer = await next();
      if (method === "terminal.list" && ++lists === 1) place(c6, { space: "w", spaceName: "work", tab: "s", tabName: "side" }, "late\r\n");
      return answer;
    }));
    await s6.run("close_workspace", { kind: "workspace", id: "w" }, { seen: seenOf(c6, "t1", "t2", "t3") });
    expect([kills(c6), c6.terminal("t5").state, s6.notices()]).toEqual([["t1", "t2", "t3"], "live", []]);
  }, TEST_MS);

  it("never writes herdr-app, honors app-owned layout, serializes writes, and handles dropped/edge calls", async () => {
    const core = twoWorkspaces(); const ours = screen(core, "/home/u/project");
    const every: [RunEffect["action"], Target | null, Partial<RunEffect>?][] = [
      ["new_workspace", null], ["new_tab", { kind: "workspace", id: "w" }, { name: "fresh" }], ["split_vertical", pane("t1")], ["split_horizontal", pane("t2")],
      ["rename_workspace", { kind: "workspace", id: "w" }, { name: "renamed" }], ["rename_tab", { kind: "tab", id: "t" }, { name: "tab" }], ["rename_pane", pane("t1"), { name: "p" }],
      ["zoom", pane("t1")], ["zoom", pane("t1")], ["resize_pane_right", pane("t1")], ["resize_pane_left", pane("t2")], ["resize_pane_up", pane("t2")], ["resize_pane_down", pane("t1")],
      ["swap_pane_right", pane("t1")], ["swap_pane_left", pane("t1")], ["swap_pane_up", pane("t1")], ["swap_pane_down", pane("t1")],
      ["move_tab_next", { kind: "tab", id: "t" }], ["move_tab_previous", { kind: "tab", id: "t" }],
      ["navigate_move_down", { kind: "workspace", id: "w" }], ["navigate_move_up", { kind: "workspace", id: "w" }],
      ["navigate_move_pane", pane("t3"), { name: "moved", to: "v" }],
      ["close_pane", pane("t2"), { seen: [{ id: "t2", created: null }] }], ["close_tab", { kind: "tab", id: "u" }, { seen: [{ id: "t4", created: null }] }],
    ];
    for (const [a, t, more] of every) await ours.run(a, t, more ?? {});
    const started = calls(core, "terminal.run");
    expect([
      core.herdrAppWrites, [...new Set(docSets(core).map((c) => c.params["name"]))], ours.notices().filter((n) => n.code !== "layout_unchanged"),
      started.length, started.every((c) => JSON.stringify(c.params["env"]) === JSON.stringify({ TERM: "xterm-256color", COLORTERM: "truecolor" })),
      started[0]!.params["cwd"], started[1]!.params["labels"],
    ]).toEqual([[], [OVIS_LAYOUT_DOC], [], 4, true, "/home/u/project", expect.objectContaining({ [TAB_NAME_LABEL]: "fresh", [WORKSPACE_NAME_LABEL]: "work" })]);

    const appOwned = twoWorkspaces(); appOwned.docs.set(LAYOUT_DOC, { value: { schema: 1, spaces: [] }, version: 1 });
    const appScreen = screen(appOwned);
    const arranging: [RunEffect["action"], Target, Partial<RunEffect>?][] = [
      ["split_vertical", pane("t1")], ["rename_pane", pane("t1"), { name: "p" }], ["rename_tab", { kind: "tab", id: "t" }, { name: "x" }], ["zoom", pane("t1")],
      ["swap_pane_right", pane("t1")], ["resize_pane_right", pane("t1")], ["move_tab_next", { kind: "tab", id: "t" }], ["navigate_move_down", { kind: "workspace", id: "w" }], ["navigate_move_pane", pane("t1"), { name: "m", to: "v" }],
    ];
    for (const [a, t, more] of arranging) await appScreen.run(a, t, more ?? {});
    expect([appScreen.notices().map((n) => n.code), docSets(appOwned).length, calls(appOwned, "terminal.label", "terminal.run").length]).toEqual([arranging.map(() => "app_owned"), 0, 0]);
    await appScreen.run("close_pane", pane("t2"), { seen: seenOf(appOwned, "t2") });
    expect([calls(appOwned, "terminal.kill", "terminal.rm").map((c) => `${c.method} ${String(c.params["terminal"])}`), appScreen.notices().length, docSets(appOwned).length])
      .toEqual([["terminal.kill t2", "terminal.rm t2"], arranging.length, 0]);

    const busyCore = twoWorkspaces(); const busyScreen = screen(busyCore);
    const first = busyScreen.run("split_vertical", pane("t1"));
    await busyScreen.run("split_vertical", pane("t2")); await first;
    expect([calls(busyCore, "terminal.run").length, busyScreen.notices()]).toEqual([1, [{ code: "layout_busy", action: "split_vertical" }]]);

    const cut = twoWorkspaces(); let runCount = 0;
    const lost = screen(cut, undefined, wrapHc(cut, async (m, _p, next) => { if (m === "terminal.run") { runCount++; throw new HcError("closed", "line ended"); } return next(); }));
    expect(await lost.run("new_workspace")).toEqual({ ended: [], dropInput: "layout_unknown" });
    await lost.run("zoom", pane("t9"));
    expect([runCount, lost.notices()]).toEqual([1, [{ code: "layout_unknown", action: "new_workspace" }, { code: "layout_refused", action: "zoom", reason: "unsupported" }]]);

    const edge = twoWorkspaces(); const calm = screen(edge);
    await calm.run("swap_pane_left", pane("t1")); await calm.run("move_tab_previous", { kind: "tab", id: "t" });
    expect([docSets(edge).length, calm.notices()]).toEqual([0, [{ code: "layout_unchanged", action: "swap_pane_left", reason: "no_neighbor", calm: true }, { code: "layout_unchanged", action: "move_tab_previous", reason: "first", calm: true }]]);
  }, TEST_MS);

  it("whole screen: new tab dialog, split focus, and in-place rename", async () => {
    const run = await start(twoWorkspaces());
    await run.keys("ctrl+b,c"); expect(run.loop.report().mode.overlays).toEqual(["text"]);
    await run.keys("ctrl+c,logs,enter"); await run.advance(20);
    const tabs = () => run.loop.model().world.workspaces.find((w) => w.id === "w")!.tabs.map((t) => t.name);
    expect([tabs(), focusOf(run), run.grid()[0]!.includes("  logs  ")]).toEqual([["main", "side", "logs"], "t5", true]);
    await run.live(); await run.advance(1); await run.keys("ctrl+b,v"); await run.advance(20);
    expect([run.loop.model().world.workspaces[0]!.tabs[2]!.panes.map((p) => p.id), focusOf(run)]).toEqual([["t5", "t6"], "t6"]);
    await run.live(); await run.advance(1); await run.keys("ctrl+b,T,ctrl+u,build,enter"); await run.advance(20);
    expect([tabs(), run.grid()[0]!.includes("  build  ")]).toEqual([["main", "side", "build"], true]);
  }, TEST_MS);
});

describe("the first workspace", () => {
  it("starts once even if list fails afterwards, falls back on refused folder, and stops on other errors", async () => {
    const core = new FakeHcCore(); let made = false;
    const { writes, notices, answers } = screen(core, "/work/place", wrapHc(core, async (m, _p, next) => {
      if (made && m === "terminal.list") throw new HcReplyError("internal", "snapshot unavailable");
      const result = await next(); if (m === "terminal.run") made = true; return result;
    }));
    expect([await writes.openFirst(), calls(core, "terminal.run").map((c) => c.params["cwd"] ?? null), notices(), answers.filter((a) => a.type === "follow"), Object.keys((core.docs.get(OVIS_LAYOUT_DOC)?.value ?? {}) as object).includes("first_workspace")])
      .toEqual([{ ended: [], inputTarget: "t1" }, ["/work/place"], [], [{ type: "follow", target: pane("t1"), away: null }], false]);

    const refused = new FakeHcCore(); refused.refuseFolder("/work/gone");
    const first = screen(refused, "/work/gone");
    expect([await first.writes.openFirst(), calls(refused, "terminal.run").map((c) => c.params["cwd"] ?? null), first.notices()])
      .toEqual([{ ended: [], inputTarget: "t1" }, ["/work/gone", null], [{ code: "first_folder_unusable", folder: "/work/gone", calm: true }]]);

    const blocked = new FakeHcCore();
    const other = screen(blocked, "/work/place", wrapHc(blocked, (m, _p, next) => m === "terminal.run" ? Promise.reject(new HcReplyError("blocked", "no more terminals")) : next()));
    expect([await other.writes.openFirst(), other.notices(), calls(blocked, "terminal.run"), Object.keys((blocked.docs.get(OVIS_LAYOUT_DOC)?.value ?? {}) as object).includes("first_workspace")])
      .toEqual([{ ended: [] }, [{ code: "layout_refused", action: "new_workspace", reason: "blocked" }], [], false]);
  }, TEST_MS);
});
