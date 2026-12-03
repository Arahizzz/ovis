import { describe, expect, it } from "bun:test";
import { coreModel, type HcEvent } from "../../server/herdr-core/core-model.ts";
import { type LayoutNode, OVIS_LAYOUT_DOC, type PaneDirection, place } from "../../server/herdr-core/layout-doc.ts";
import { LAYOUT_DOC, PANE_NAME_LABEL, SPACE_LABEL, TAB_LABEL, TAB_NAME_LABEL, WORKSPACE_NAME_LABEL } from "../../server/herdr-core/snapshot.ts";
import { WORKTREE_LABEL } from "../../server/herdr-core/worktrees.ts";
import { focusDirection, paneToward } from "../model/focus.ts";
import { CoreWorld, treeOf } from "./world.ts";

const leaf = (id: string): LayoutNode => ({ leaf: id });
const right = (ratio: number, first: LayoutNode, second: LayoutNode): LayoutNode => ({ split: "right", ratio, first, second });
const down = (ratio: number, first: LayoutNode, second: LayoutNode): LayoutNode => ({ split: "down", ratio, first, second });
const layoutOf = (root: LayoutNode) => { const p = place(root); return { splits: p.splits, panes: p.panes.map(({ pane_id, rect }) => ({ pane_id, rect, focused: false })) }; };
const record = (address: string, space: string, tab: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  address, argv: ["sh"], cols: 200, created_ms: 1794905364788, cwd: "/home/u/proj", die_with_parent: false, exit_code: null, finished_ms: null,
  identity: "ghostty", keep: false, name: null, notify: true, parent: null, pid: 3792743, reason: null, reported: false, rm: false, rows: 120,
  screen: "exact", signal: null, state: "live", status: null, status_ms: null, template: null, title: "", turn: 0,
  labels: { [SPACE_LABEL]: space, [WORKSPACE_NAME_LABEL]: space.toUpperCase(), [TAB_LABEL]: tab, [TAB_NAME_LABEL]: `${tab} name` },
  ...extra,
});

function linked(terminals: Record<string, unknown>[], now?: () => number) {
  const world = new CoreWorld(now);
  const model = coreModel(world.model);
  model.seed(terminals);
  world.notice({ type: "snapshot", epoch: 1, cause: "connect", seq: 1, terminals });
  let seq = 1;
  const tell = (event: HcEvent, answer?: Record<string, unknown>[]) => {
    const changes = model.event(event);
    world.notice({ type: "event", epoch: 1, seq: ++seq, event, changes });
    const read = world.nextRead();
    if (read && answer) world.answer(read, answer);
    return { changes, read };
  };
  return {
    world, tell,
    pane: (id: string) => world.view().panes.get(id),
    names: () => world.view().world.workspaces.map((w) => [w.id, w.tabs.map((t) => [t.id, t.panes.map((p) => p.id)])]),
  };
}

describe("a tab's tree and directional focus", () => {
  it("reconstructs single panes, nested splits and null for empty layouts", () => {
    const trees = [
      leaf("a"), right(0.5, leaf("a"), leaf("b")), right(0.3, leaf("a"), down(0.6, leaf("b"), leaf("c"))),
      down(0.5, right(0.5, leaf("a"), leaf("b")), right(0.2, leaf("c"), down(0.5, leaf("d"), leaf("e")))),
    ];
    for (const tree of trees) expect(treeOf(layoutOf(tree))).toEqual(tree);
    expect(treeOf({ splits: [], panes: [] })).toBeNull();
  });

  const ab = right(0.5, leaf("a"), leaf("b"));
  const nested = right(0.5, leaf("a"), down(0.5, leaf("b"), leaf("c")));
  it.each<[string, LayoutNode, string, PaneDirection, string | null]>([
    ["side by side", ab, "a", "right", "b"],
    ["side by side, back", ab, "b", "left", "a"],
    ["at the edge", ab, "a", "left", null],
    ["nothing above", ab, "a", "up", null],
    ["a tie: two share the edge equally, the first in the tree wins", nested, "a", "right", "b"],
    ["nested, down", nested, "b", "down", "c"],
    ["nested, up", nested, "c", "up", "b"],
    ["nested, out to the left", nested, "c", "left", "a"],
    ["the larger share of the edge wins", right(0.5, leaf("a"), down(0.3, leaf("b"), leaf("c"))), "a", "right", "c"],
    ["a tie from below", down(0.5, ab, leaf("c")), "c", "up", "a"],
    ["two levels deep", down(0.5, ab, right(0.2, leaf("c"), down(0.5, leaf("d"), leaf("e")))), "b", "down", "d"],
    ["a pane not in the tab", ab, "z", "right", null],
  ])("neighbour: %s", (_name, root, from, direction, expected) => expect(paneToward(root, from, direction)).toBe(expected));

  it("maps directional focus actions and nothing else", () => {
    expect(["focus_pane_left", "focus_pane_right", "focus_pane_up", "focus_pane_down", "swap_pane_left", "split_vertical", "toString", ""].map(focusDirection))
      .toEqual(["left", "right", "up", "down", null, null, null, null]);
  });
});

describe("core events reach the world through the shared core model", () => {
  const frontOf = (name: string, extra: string[] = []) => ({ argv: [`/home/u/bin/${name}`, ...extra], cwd: "/home/u/api", name, pid: 4007445 });

  it("status: shows at once in pane, agent row and roll-ups with no read", () => {
    const { world, tell, pane } = linked([record("t1", "w1", "a"), record("t2", "w1", "a")]);
    const { changes, read } = tell({ type: "status", terminal: "t1", data: { status: { state: "blocked", app: "claude" }, records: {}, reported: true } });
    const view = world.view();
    expect([changes.map((c) => c.type), read, pane("t1")?.status, pane("t1")?.agent, view.agents.map((a) => [a.paneId, a.agent, a.status]), view.tabStatuses.get("a"), view.workspaceGroups[0]!.status])
      .toEqual([["status"], null, "blocked", "claude", [["t1", "claude", "blocked"]], "blocked", "blocked"]);
  });

  it("foreground: agent entering and leaving updates rows before and after the read", () => {
    const { world, tell, pane } = linked([record("t1", "w1", "a")]);
    const front = frontOf("claude", ["/etc/hostname"]);
    const { changes, read } = tell({ type: "foreground", terminal: "t1", data: front });
    expect([changes, pane("t1")?.agent, world.view().agents.map((a) => a.paneId)])
      .toEqual([[{ type: "updated", terminal: "t1" }, { type: "status", terminal: "t1", status: null, shown: "unknown", agent: "claude" }], "claude", ["t1"]]);
    expect([world.answer(read!, [record("t1", "w1", "a", { foreground: front })]), pane("t1")?.agent, pane("t1")?.folder, world.view().agents.map((a) => [a.paneId, a.folder])])
      .toEqual([true, "claude", "api", [["t1", "api"]]]);

    const leave = linked([record("t1", "w1", "a", { foreground: frontOf("claude") }), record("t2", "w1", "a", { foreground: frontOf("codex") })]);
    const rows = () => [leave.world.view().agents.map((a) => a.paneId), leave.world.view().world.agents];
    expect(rows()).toEqual([["t1", "t2"], ["t1", "t2"]]);
    const left = leave.tell({ type: "foreground", terminal: "t1", data: frontOf("bash") });
    expect([left.read === null, leave.pane("t1")?.agent, leave.pane("t2")?.agent, rows()]).toEqual([false, null, "codex", [["t2"], ["t2"]]]);
  });

  it("turn, title, and labels (rename)", () => {
    const t = linked([record("t1", "w1", "a", { status: { state: "idle", app: "claude" }, reported: true })]);
    expect(t.pane("t1")?.status).toBe("idle");
    const turned = t.tell({ type: "turn", terminal: "t1", data: { turn: 1, state: "idle" } });
    expect([turned.changes.map((c) => c.type), t.pane("t1")?.status]).toEqual([["status"], "done"]);

    const ti = linked([record("t1", "w1", "a")]);
    expect([ti.tell({ type: "title", terminal: "t1", data: { title: "a title here" } }), ti.pane("t1")?.title]).toEqual([{ changes: [], read: null }, ""]);
    ti.tell({ type: "labels", terminal: "t1", data: { labels: record("t1", "w1", "a")["labels"] as Record<string, string> } }, [record("t1", "w1", "a", { title: "a title here" })]);
    expect(ti.pane("t1")?.title).toBe("a title here");

    const rn = linked([record("t1", "w1", "a")]);
    const labels = { [SPACE_LABEL]: "w1", [WORKSPACE_NAME_LABEL]: "다시 W", [TAB_LABEL]: "a", [TAB_NAME_LABEL]: "renamed tab", [PANE_NAME_LABEL]: "renamed pane" };
    const { changes } = rn.tell({ type: "labels", terminal: "t1", data: { labels } }, [record("t1", "w1", "a", { labels })]);
    expect([changes, rn.pane("t1")?.label, rn.world.view().world.workspaces.map((w) => [w.name, w.tabs.map((tb) => tb.name)])])
      .toEqual([[{ type: "layout" }], "renamed pane", [["다시 W", ["renamed tab"]]]]);
  });

  it("created, removed, and finished update the tree", () => {
    const cr = linked([record("t1", "w1", "a")]);
    const all = [record("t1", "w1", "a")];
    for (const [address, space, tab] of [["t2", "w1", "a"], ["t3", "w1", "b"], ["t4", "w2", "c"]] as const) {
      all.push(record(address, space, tab));
      cr.tell({ type: "created", terminal: address, data: record(address, space, tab) }, [...all]);
    }
    expect(cr.names()).toEqual([["w1", [["a", ["t1", "t2"]], ["b", ["t3"]]]], ["w2", [["c", ["t4"]]]]]);

    const terms = [record("t1", "w1", "a"), record("t2", "w1", "a"), record("t3", "w1", "b"), record("t4", "w2", "c")];
    const rm = linked(terms);
    for (const [gone, rest, want] of [
      ["t2", [terms[0]!, terms[2]!, terms[3]!], [["w1", [["a", ["t1"]], ["b", ["t3"]]]], ["w2", [["c", ["t4"]]]]]],
      ["t3", [terms[0]!, terms[3]!], [["w1", [["a", ["t1"]]]], ["w2", [["c", ["t4"]]]]]],
      ["t4", [terms[0]!], [["w1", [["a", ["t1"]]]]]],
    ] as const) {
      rm.tell({ type: "removed", terminal: gone, data: {} }, [...rest]);
      expect(rm.names()).toEqual(want as never);
    }

    const fterms = [record("t1", "w1", "a"), record("t2", "w1", "a"), record("t3", "w1", "a")];
    const fin = linked(fterms);
    const ended = (address: string, reason: string, code: number | null) => record(address, "w1", "a", { state: "finished", reason, exit_code: code, finished_ms: 1794905365902 });
    fin.tell({ type: "finished", terminal: "t1", data: { exit_code: 3, finished_ms: 1794905365902, reason: "exited", signal: null } }, [ended("t1", "exited", 3), fterms[1]!, fterms[2]!]);
    expect(fin.names()).toEqual([["w1", [["a", ["t2", "t3"]]]]]);
    fin.tell({ type: "finished", terminal: "t2", data: { exit_code: null, finished_ms: 1794905386684, reason: "killed", signal: 1 } }, [ended("t1", "exited", 3), ended("t2", "killed", null), fterms[2]!]);
    fin.tell({ type: "finished", terminal: "t3", data: { exit_code: null, finished_ms: 1794905386684, reason: "server_stop", signal: 1 } }, [ended("t1", "exited", 3), ended("t2", "killed", null), ended("t3", "server_stop", null)]);
    expect(fin.names()).toEqual([]);
    fin.tell({ type: "removed", terminal: "t1", data: {} }, [ended("t2", "killed", null), ended("t3", "server_stop", null)]);
    expect(fin.names()).toEqual([]);
  });
});

describe("the world's reads of the core", () => {
  it("coalesces reads, drops stale epoch answers, and retries failed reads while Online", () => {
    const { world, tell } = linked([record("t1", "w1", "a")]);
    const first = tell({ type: "created", terminal: "t2", data: record("t2", "w1", "a") }).read!;
    expect(first).toEqual({ method: "terminal.list", params: { all: true }, told: 0 });
    tell({ type: "created", terminal: "t3", data: record("t3", "w1", "a") });
    tell({ type: "removed", terminal: "t3", data: {} });
    expect([world.nextRead(), world.answer(first, [record("t1", "w1", "a"), record("t2", "w1", "a")])]).toEqual([null, true]);
    const second = world.nextRead()!;
    expect(world.nextRead()).toBeNull();
    world.notice({ type: "snapshot", epoch: 2, cause: "connect", seq: 1, terminals: [record("t1", "w1", "a")] });
    expect([world.answer(second, [record("t9", "w9", "z")]), world.view().world.workspaces.map((w) => w.id), world.nextRead()]).toEqual([false, ["w1"], null]);

    let now = 0;
    const [r1, r2] = [record("t1", "w1", "a"), record("t2", "w1", "a")];
    const retry = linked([r1], () => now);
    retry.world.notice({ type: "state", state: { kind: "Online", epoch: 1 } });
    const req = retry.tell({ type: "created", terminal: "t2", data: r2 }).read!;
    expect([retry.world.answer(req, null), retry.world.nextRead()]).toEqual([false, null]);
    now += 250;
    const again = retry.world.nextRead();
    if (again) retry.world.answer(again, [r1, r2]);
    expect(retry.names()).toEqual([["w1", [["a", ["t1", "t2"]]]]]);
  });

  it("preserves newer status across reads and forgets gone terminals from first-turn memory", () => {
    const { world, tell, pane } = linked([record("t1", "w1", "a"), record("t2", "w1", "a")]);
    tell({ type: "status", terminal: "t1", data: { status: { state: "working", app: "codex" }, records: {}, reported: true } });
    const read = tell({ type: "created", terminal: "t3", data: record("t3", "w1", "a") }).read!;
    tell({ type: "status", terminal: "t2", data: { status: { state: "blocked", app: "claude" }, records: {}, reported: true } });
    world.answer(read, [record("t1", "w1", "a", { status: { state: "idle", app: "codex" }, reported: true }), record("t2", "w1", "a"), record("t3", "w1", "a")]);
    expect([pane("t1")?.status, pane("t2")?.status]).toEqual(["idle", "blocked"]);

    const mem = new CoreWorld();
    expect([mem.model.firstTurn({ address: "t1", turn: 4 }), mem.model.firstTurn({ address: "t1", turn: 9 })]).toEqual([4, 4]);
    mem.notice({ type: "snapshot", epoch: 2, cause: "connect", seq: 1, terminals: [record("t2", "w1", "a")] });
    expect(mem.model.firstTurn({ address: "t1", turn: 9 })).toBe(9);
  });
});

describe("the core's layout documents", () => {
  it("applies Ovis layout, Herdr app layout, ignores unknown docs, and groups linked worktrees", () => {
    const { world } = linked([record("t1", "w1", "a"), record("t2", "w1", "a")]);
    const root = down(0.25, leaf("t2"), leaf("t1"));
    world.notice({ type: "doc", epoch: 1, name: OVIS_LAYOUT_DOC, doc: { value: { schema: 1, workspaces: [{ id: "w1", tabs: [{ id: "a", root, zoomed: "t1" }] }] }, version: 1 } });
    expect([world.view().tabs.get("a"), world.view().world.workspaces[0]!.tabs[0]!.panes.map((p) => p.id)]).toEqual([{ root, zoomed: "t1" }, ["t2", "t1"]]);

    const app = linked([record("t1", "w1", "a"), record("t2", "w1", "a")]).world;
    expect(app.notice({ type: "doc", epoch: 1, name: "other", doc: { value: {}, version: 1 } })).toBe(false);
    app.notice({ type: "doc", epoch: 1, name: LAYOUT_DOC, doc: { value: { spaces: [{ id: "s1", name: "app space", tabs: [{ id: "x", name: "app tab", root: { type: "column", children: [{ content: { terminal: "t2" } }, { content: { terminal: "t1" } }] } }] }] }, version: 1 } });
    const view = app.view();
    expect([view.ownsLayout, view.world.workspaces.map((w) => [w.id, w.name]), view.tabs.get("x")])
      .toEqual([false, [["s1", "app space"]], { root: down(0.5, leaf("t2"), leaf("t1")), zoomed: null }]);

    const tree = (path: string, is_linked_worktree: boolean) => JSON.stringify({ repo_key: "/repo/.git", repo_name: "repo", repo_root: "/repo", checkout_path: path, is_linked_worktree });
    const wt = linked([
      record("t1", "w-main", "a", { labels: { [SPACE_LABEL]: "w-main", [TAB_LABEL]: "a", [WORKTREE_LABEL]: tree("/repo", false) } }),
      record("t2", "w-other", "b"),
      record("t3", "w-wt", "c", { labels: { [SPACE_LABEL]: "w-wt", [TAB_LABEL]: "c", [WORKTREE_LABEL]: tree("/repo-wt", true) } }),
    ]).world;
    expect(wt.view().workspaceGroups.map((g) => [g.id, g.children.map((c) => c.id)])).toEqual([["w-main", ["w-wt"]], ["w-other", []]]);
  });
});
