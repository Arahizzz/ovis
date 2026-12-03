import { describe, expect, it } from "bun:test";
import fixture from "../site/demo/fixtures/machines.json";
import type { Machine } from "./machines.ts";
import type { AgentStatus, HerdrPane, SessionSnapshot } from "./protocol.ts";
import { activityOrder, AGENT_GROUPS, agentGroup, type AttentionRow, groupAgentRows, type KnownStatus, knownStatus, nestRows, rollupStatus, seenTurnOf, shownStatusOfWord, sidebarPinKey, stateSeqs } from "./attention.ts";
import { agentRoster, type AgentRow, groupAgentRows as browserGroupAgentRows } from "../src/lib/agentRoster.ts";

type Row = AttentionRow & { status: AgentStatus; name: string };
const row = (machine: string, pane: string, status: AgentStatus, parent?: string, name = pane): Row =>
  ({ machine: { id: machine }, entry: { pane: { pane_id: pane, ...(parent ? { parent_pane_id: parent } : {}) } }, status, name });
const sections = (groups: { group: string; rows: AttentionRow[] }[]) =>
  groups.map(({ group, rows }) => [group, rows.map(({ machine, entry }) => sidebarPinKey(machine.id, entry.pane.pane_id))]);

describe("attention rules", () => {
  it("shown state table and roll-up", () => {
    const seen = (turn: string) => ({ "herdr.seen": turn });
    const cases: [AgentStatus, number | undefined, Record<string, string> | undefined, number | undefined, AgentStatus][] = [
      ["working", 9, seen("1"), 1, "working"], ["blocked", 9, seen("1"), undefined, "blocked"], ["unknown", 9, seen("1"), undefined, "unknown"],
      ["idle", 5, seen("4"), undefined, "done"], ["idle", 4, seen("4"), undefined, "idle"], ["done", 3, seen("3"), 0, "idle"],
      ["done", undefined, seen("0"), undefined, "idle"], ["done", 7, seen("not a turn"), undefined, "done"],
      ["idle", 3, undefined, 2, "done"], ["idle", 3, undefined, 3, "idle"], ["done", 3, {}, undefined, "done"],
    ];
    const rolled: [ReadonlyArray<AgentStatus | undefined>, KnownStatus][] = [
      [["working", "done"], "done"], [["blocked", "done"], "blocked"], [["idle", "working"], "working"],
      [["waiting", "working"], "working"], [["idle", "waiting"], "waiting"], [["idle", undefined], "idle"],
      [["paused", undefined], "unknown"], [[], "unknown"],
    ];
    expect([
      cases.map(([w, t, l, f]) => shownStatusOfWord(w, t, l, f)),
      [{ "herdr.seen": "12" }, { "herdr.seen": "1e3" }, { "herdr.seen": "1234567890123456" }, undefined].map(seenTurnOf),
      ["idle", "working", "blocked", "done", "waiting", "paused", undefined].map(knownStatus),
      rolled.map(([s]) => rollupStatus(s)),
    ]).toEqual([
      cases.map((e) => e[4]), [12, null, null, null], ["idle", "working", "blocked", "done", "waiting", "unknown", "unknown"],
      rolled.map(([, s]) => s),
    ]);
  });

  it("sections", () => {
    const rows = [row("a", "p1", "idle", undefined, "zeta"), row("a", "p2", "working"), row("a", "p3", "blocked", "p2"), row("b", "p1", "done"), row("a", "p4", "done"), row("b", "p2", "idle", undefined, "alpha")];
    const seqs = new Map([["a", new Map([["p1", 5], ["p2", 1], ["p4", 3]])], ["b", new Map([["p1", 2], ["p2", 4]])]]);
    const group = (list: Row[], sort: "wait" | "recent" | "name") =>
      sections(groupAgentRows(list, { sort, status: (e) => e.status, name: (e) => e.name, seqs: (id) => seqs.get(id) ?? new Map<string, number>() }));
    const panes = ([["p1", "idle"], ["p2", "working"], ["p3", "blocked"], ["p4", "done"], ["p5", "idle"]] as const).map(([pane_id, agent_status]) => ({ pane_id, agent_status }));
    expect([
      AGENT_GROUPS,
      (["blocked", "done", "working", "waiting", "idle", "unknown", undefined] as const).map(agentGroup),
      group(rows, "wait"), group(rows, "recent"), group([row("a", "p5", "idle"), row("a", "p6", "idle")], "recent"),
      group([row("a", "p4", "idle"), row("a", "p1", "idle")], "wait"), group([row("a", "p4", "idle"), row("a", "p1", "idle")], "recent"),
      group(rows, "name"),
      activityOrder(panes, (p) => p, new Map([["p1", 5], ["p2", 1], ["p4", 9]])).map((p) => p.pane_id),
    ]).toEqual([
      ["blocked", "working", "done", "idle"], ["blocked", "done", "working", "working", "idle", "idle", "idle"],
      [["blocked", ["a:p2", "a:p3"]], ["done", ["a:p4", "b:p1"]], ["idle", ["a:p1", "b:p2"]]],
      [["blocked", ["a:p2", "a:p3"]], ["done", ["a:p4", "b:p1"]], ["idle", ["a:p1", "b:p2"]]],
      [["idle", ["a:p5", "a:p6"]]], [["idle", ["a:p4", "a:p1"]]], [["idle", ["a:p1", "a:p4"]]],
      [["blocked", ["a:p2", "a:p3"]], ["done", ["b:p1", "a:p4"]], ["idle", ["b:p2", "a:p1"]]],
      ["p3", "p4", "p1", "p2", "p5"],
    ]);
  });

  it("one fixture, two surfaces", () => {
    const machine = { ...fixture.machines[0]!, snapshot: fixture.machines[0]!.snapshot as SessionSnapshot } as Machine;
    const snapshot = machine.snapshot!, seqs = stateSeqs(snapshot);
    const options = { sort: "wait" as const, status: (e: { entry: { pane: Pick<HerdrPane, "agent_status"> } }) => e.entry.pane.agent_status, name: () => "", seqs: () => seqs };
    const browser = browserGroupAgentRows<AgentRow>(agentRoster([machine], { byActivity: true, seqs: () => seqs, pinned: [] }).rest, options);
    const panes = snapshot.panes.filter((p) => p.agent).map((pane): AttentionRow & { entry: { pane: HerdrPane } } => ({ machine: { id: machine.id }, entry: { pane } }));
    const ordered = nestRows(activityOrder(panes, (e) => e.entry.pane, seqs), (e) => e.entry.pane.pane_id, (e) => e.entry.pane.parent_pane_id);
    const screen = groupAgentRows<(typeof ordered)[number]>(ordered, options);
    expect([sections(browser), sections(screen), ordered.map((e) => e.entry.pane.pane_id)]).toEqual([
      [["blocked", ["local:w1D:p1"]], ["working", ["local:w1C:p1"]], ["idle", ["local:w1E:p1", "local:w1F:p1"]]],
      [["blocked", ["local:w1D:p1"]], ["working", ["local:w1C:p1"]], ["idle", ["local:w1E:p1", "local:w1F:p1"]]],
      ["w1D:p1", "w1F:p1", "w1E:p1", "w1C:p1"],
    ]);
  });
});
