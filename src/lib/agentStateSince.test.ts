import { describe, expect, it } from "bun:test";
import { advanceStateStamps, loadStateStamps, parseStateStamps, saveStateStamps, stampState, stateLooks, stateSince, type LastLook, type PcLook, type StampState, type StateStamps } from "./agentStateSince.ts";
import { withGlobals } from "./test-helpers.ts";
import machines from "../../site/demo/fixtures/machines.json";
import { shownStatus } from "./sidebarOrder.ts";
import type { HerdrPane } from "../../shared/protocol.ts";

const MIN = 60_000, DAY = 86_400_000, T = 1_800_000_000_000;

type Row = [state: StampState, seq?: number, finish?: number, more?: { done?: boolean; wait?: boolean; own?: boolean; terminal?: string }];
const look = (rows: Record<string, Row> | null, lifetime = "herdr-1", id = "pc", epoch: string | null = "server-1"): PcLook => ({
  id, lifetime, epoch,
  rows: rows === null ? null : Object.entries(rows).map(([pane, [state, seq, finish = 0, more]]) => ({
    pane, terminal: more?.terminal ?? `term-${pane}`, state, seq, finish,
    done: more?.done ?? false, wait: more?.wait ?? false, own: more?.own ?? false,
  })),
});
const DONE = { done: true }, WAITING = { done: true, wait: true }, OWN = { own: true };
const TERM1 = { terminal: "term-1" }, DONE_T1 = { done: true, terminal: "term-1" };

function device(kept: { stamps: StateStamps } = { stamps: {} }) {
  let last: LastLook = new Map();
  const see = (now: number, ...looks: PcLook[]): StateStamps => { ({ stamps: kept.stamps, last } = advanceStateStamps({ stamps: kept.stamps, last }, looks, now)); return kept.stamps; };
  const seeUndated = (now: number, ...looks: PcLook[]): StateStamps => { ({ stamps: kept.stamps, last } = advanceStateStamps({ stamps: kept.stamps, last }, looks, now, false)); return kept.stamps; };
  return {
    see, seeUndated,
    at: (dt: number, rows: Record<string, Row> | null, lifetime?: string, id?: string, epoch?: string | null) => see(T + dt, look(rows, lifetime, id, epoch)),
    atUndated: (dt: number, rows: Record<string, Row> | null) => seeUndated(T + dt, look(rows)),
    reload(): void { last = new Map(); },
    since: (pane: string, state: StampState, terminal = `term-${pane}`): number | null => stateSince(kept.stamps, "pc", pane, terminal, state),
  };
}
const pair = () => { const kept = { stamps: {} as StateStamps }; return [device(kept), device(kept)] as const; };

describe("state stamps: when this device saw a state begin", () => {
  it("does not restore a Copilot-sampled idle age from unchanged Herdr counters", () => {
    const snapshot = machines.machines[0]!.snapshot!, base = snapshot.panes[0]!;
    const read = (status: HerdrPane["agent_status"], seq: number, processing?: boolean) => {
      const pane = { ...base, agent: "copilot", agent_status: status, copilot_processing: processing, finish_id: 0 };
      return stateLooks([{ id: "pc", name: "test", state: "connected", kind: "local", enabled: true, error: null,
        snapshot: { ...snapshot, herdr_lifetime: "herdr-1", finish_epoch: "server-1", panes: [pane],
          agents: [{ ...snapshot.agents[0]!, pane_id: pane.pane_id, state_change_seq: seq }] } }], (_, p) => shownStatus(p, null))[0]!;
    };
    const page = device(), check = () => page.since(base.pane_id, "idle", base.terminal_id);
    page.see(T, read("working", 1));
    page.see(T + MIN, read("idle", 2));
    page.reload(); page.see(T + 2 * MIN, read("idle", 2));
    expect(check()).toBe(T + MIN);
    page.reload(); page.see(T + 3 * MIN, read("idle", 2, false));
    expect(check()).toBeNull();
    page.see(T + 4 * MIN, read("working", 3, true));
    page.see(T + 5 * MIN, read("idle", 4, false));
    expect(check()).toBe(T + 5 * MIN);
    page.see(T + 5 * MIN - 1, read("idle", 4));
    page.reload(); page.see(T + 6 * MIN, read("idle", 4));
    expect(check()).toBeNull();
  });

  it("gives a row first seen no time, and stamps it when its state changes in sight", () => {
    const page = device();
    page.at(0, { a: ["working", 1] });
    expect(page.since("a", "working")).toBeNull();
    page.at(5 * MIN, { a: ["idle", 2] });
    expect([page.since("a", "idle"), page.since("a", "working")]).toEqual([T + 5 * MIN, null]);
  });

  it("stamps a pane that appears in a roster the page has been looking at for longer than it bridges", () => {
    const page = device();
    page.at(0, { a: ["idle", 1] });
    page.at(2 * MIN, { a: ["idle", 1], b: ["working", 2] });
    expect([page.since("b", "working"), page.since("a", "idle")]).toEqual([T + 2 * MIN, null]);
  });

  it("says no time for a pane that appears soon after the page's first look: the roster may not have listed its agent yet", () => {
    const page = device();
    page.at(0, { a: ["idle", 1] });
    page.at(1000, { a: ["idle", 1], b: ["working", 2] });
    expect(page.since("b", "working")).toBeNull();
    page.at(MIN, { a: ["idle", 1], b: ["blocked", 3] });
    expect(page.since("b", "blocked")).toBe(T + MIN);

    page.at(10 * MIN, { a: ["idle", 1], b: ["blocked", 3] });
    page.reload();
    page.at(11 * MIN, { a: ["idle", 1], b: ["blocked", 3] });
    page.at(11 * MIN + 5000, { a: ["idle", 1], b: ["blocked", 3], c: ["working", 4] });
    expect(page.since("c", "working")).toBeNull();

    const replaced = device();
    replaced.at(0, { a: ["idle", 1] });
    replaced.at(10 * MIN, { a: ["idle", 1] }, "herdr-2");
    replaced.at(10 * MIN + 5000, { a: ["idle", 1], b: ["working", 2] }, "herdr-2");
    expect(replaced.since("b", "working")).toBeNull();
  });

  it.each<[string, Row, Row, Row, string | undefined, number | null]>([
    ["keeps a stamp across a reload while herdr's counter says nothing changed", ["working", 1], ["blocked", 2], ["blocked", 2], undefined, T + MIN],
    ["drops a stamp on a reload when the state went away and came back out of sight", ["working", 1], ["blocked", 2], ["blocked", 4], undefined, null],
    ["drops a stamp on a reload when a turn ended meanwhile, though herdr's counter stands: the state Ovis shows is not always herdr's", ["idle", 1], ["working", 2], ["working", 2, 1], undefined, null],
    ["drops a stamp on a reload that only a pushed status told of: its change's counter never came", ["working", 1], ["blocked", 1], ["blocked", 2], undefined, null],
    ["drops a PC's stamps when its herdr is another one: the pane ids start over", ["idle", 1], ["working", 2], ["working", 2], "herdr-2", null],
  ])("%s", (_name, first, second, after, lifetime, expected) => {
    const page = device();
    page.at(0, { a: first });
    page.at(MIN, { a: second });
    page.reload();
    page.at(9 * MIN, { a: after }, lifetime);
    expect(page.since("a", after[0])).toBe(expected);
  });

  it("drops a stamp on a reload when herdr gives no counter: nothing proves the state did not go and come back", () => {
    const page = device();
    page.at(0, { a: ["working"] });
    page.at(MIN, { a: ["blocked"] });
    page.at(2 * MIN, { a: ["blocked"] });
    expect(page.since("a", "blocked")).toBe(T + MIN);
    page.reload();
    page.at(9 * MIN, { a: ["blocked"] });
    expect(page.since("a", "blocked")).toBeNull();
    page.at(10 * MIN, { a: ["working"] });
    expect(page.since("a", "working")).toBe(T + 10 * MIN);
  });

  it("drops a stamp on a reload when only the stamp, or only the row, carries herdr's counter", () => {
    for (const [r1, r2, r3] of [
      [["working", 1], ["blocked", 2], ["blocked"]],
      [["working"], ["blocked"], ["blocked", 2]],
    ] as [Row, Row, Row][]) {
      const page = device();
      page.at(0, { a: r1 }); page.at(MIN, { a: r2 }); page.reload(); page.at(5 * MIN, { a: r3 });
      expect(page.since("a", "blocked")).toBeNull();
    }
  });

  it("counts done and idle as one state: a finish that is read keeps its time, in sight and across a reload", () => {
    expect([stampState("done"), stampState("blocked")]).toEqual(["idle", "blocked"]);
    const page = device();
    page.at(0, { a: ["working", 1] });
    page.at(MIN, { a: [stampState("done"), 2, 1, DONE] });
    page.at(3 * MIN, { a: [stampState("idle"), 2, 1] });
    page.at(3 * MIN + 1000, { a: ["idle", 3, 1] });
    expect(page.since("a", "idle")).toBe(T + MIN);
    page.reload();
    page.at(4 * MIN, { a: ["idle", 3, 1] });
    expect(page.since("a", "idle")).toBe(T + MIN);
  });

  it("trusts no kept stamp of an agent whose state Ovis reads itself: herdr's counter stands whatever it does", () => {
    const page = device();
    page.at(0, { a: ["idle", 5, 0, OWN] });
    page.at(MIN, { a: ["working", 6, 0, OWN] });
    expect(page.since("a", "working")).toBe(T + MIN);
    page.reload();
    page.at(600 * MIN, { a: ["working", 6, 0, OWN] });
    expect(page.since("a", "working")).toBeNull();
  });

  it("drops a PC's kept stamps on a reload after its server started anew, and keeps them in a page that watched through it", () => {
    const reloaded = device();
    reloaded.at(0, { a: ["idle", 1] });
    reloaded.at(MIN, { a: ["working", 2, 4] });
    reloaded.reload();
    reloaded.at(2 * MIN, { a: ["working", 2, 4] }, "herdr-1", "pc", "server-2");
    expect(reloaded.since("a", "working")).toBeNull();

    const watching = device();
    watching.at(0, { a: ["idle", 1] });
    watching.at(MIN, { a: ["working", 2, 4] });
    watching.at(2 * MIN, { a: ["working", 2, 0] }, "herdr-1", "pc", "server-2");
    expect(watching.since("a", "working")).toBe(T + MIN);
    watching.reload();
    watching.at(3 * MIN, { a: ["working", 2, 0] }, "herdr-1", "pc", "server-2");
    expect(watching.since("a", "working")).toBe(T + MIN);
  });

  it("drops the time of a state that was left and come back to between two looks", () => {
    for (const [r2, r3] of [[["blocked", 2], ["blocked", 4]], [["idle", 2, 1], ["idle", 2, 2]]] as [Row, Row][]) {
      const page = device();
      page.at(0, { a: ["working", 1] }); page.at(MIN, { a: r2 }); page.at(5 * MIN, { a: r3 });
      expect(page.since("a", r3[0])).toBeNull();
    }
  });

  it("drops no time for a roster that names no counter for a moment: only two numbers that differ are a move", () => {
    const page = device();
    page.at(0, { a: ["working", 1] });
    page.at(MIN, { a: ["blocked", 2] });
    page.see(T + 2 * MIN, { ...look({ a: ["blocked"] }), rows: [{ pane: "a", terminal: "term-a", state: "blocked", seq: undefined, finish: undefined, done: false, wait: false, own: false }] });
    page.at(3 * MIN, { a: ["blocked", 2] });
    expect(page.since("a", "blocked")).toBe(T + MIN);
  });

  it("keeps a time through the roster that brings the counter of a change a pushed status told of first", () => {
    const page = device();
    page.at(0, { a: ["working", 1] });
    page.at(MIN, { a: ["blocked", 1] });
    page.at(MIN + 1000, { a: ["blocked", 2] });
    expect(page.since("a", "blocked")).toBe(T + MIN);
    page.reload();
    page.at(9 * MIN, { a: ["blocked", 2] });
    expect(page.since("a", "blocked")).toBe(T + MIN);
  });

  it("keeps a time through a move of herdr's counter it can account for: one a pushed status told of, or a move by exactly one", () => {
    const page = device();
    page.at(0, { a: ["working", 1] });
    page.at(MIN, { a: ["idle", 2, 1, DONE] });
    page.at(2 * MIN, { a: ["idle", 2, 1] });
    page.at(2 * MIN + 1000, { a: ["idle", 7, 1] });
    expect(page.since("a", "idle")).toBe(T + MIN);
    page.at(5 * MIN, { a: ["idle", 9, 1] });
    expect(page.since("a", "idle")).toBeNull();

    for (const [seq, expected] of [[3, T + MIN], [4, null]] as const) {
      const d = device();
      d.at(0, { a: ["working", 1] }); d.at(MIN, { a: ["idle", 2, 1, DONE] }); d.at(3 * MIN, { a: ["idle", seq, 1] });
      expect(d.since("a", "idle")).toBe(expected);
    }
  });

  it("keeps a working time through the end of a turn whose background work holds the row at working", () => {
    for (const pushed of [true, false]) {
      const page = device();
      page.at(0, { a: ["idle", 1] });
      page.at(MIN, { a: ["working", 2] });
      if (pushed) page.at(10 * MIN, { a: ["working", 2, 1, WAITING] });
      page.at(10 * MIN + 1000, { a: ["working", 3, 1, WAITING] });
      expect(page.since("a", "working")).toBe(T + MIN);
      page.at(12 * MIN, { a: ["working", 3, 1] });
      page.at(12 * MIN + 1000, { a: ["working", 4, 1] });
      expect(page.since("a", "working")).toBe(T + MIN);
    }
    for (const steps of [
      [[10 * MIN, ["working", 3, 1, WAITING]], [12 * MIN, ["working", 4, 1]]],
      [[10 * MIN, ["working", 4, 1]]],
      [[10 * MIN, ["working", 5, 2, WAITING]]],
      [[10 * MIN, ["working", 5, 1, WAITING]]],
    ] as Array<Array<[number, Row]>>) {
      const d = device();
      d.at(0, { a: ["idle", 1] }); d.at(MIN, { a: ["working", 2] });
      for (const [dt, row] of steps) d.at(dt, { a: row });
      expect(d.since("a", "working")).toBeNull();
    }
  });

  it("keeps the time of a pane that leaves the roster for a look and returns unchanged", () => {
    const page = device();
    page.at(0, { a: ["idle", 1], b: ["idle", 2] });
    page.at(MIN, { a: ["working", 3], b: ["idle", 2] });
    page.at(2 * MIN, { b: ["idle", 2] });
    page.at(3 * MIN, { a: ["working", 3], b: ["idle", 2] });
    expect(page.since("a", "working")).toBe(T + MIN);
  });

  it("says no time for a pane back under another counter than it left with: what it shows began out of sight", () => {
    const page = device();
    page.at(0, { a: ["idle", 1] });
    page.at(MIN, { a: ["working", 2] });
    page.at(2 * MIN, {});
    page.at(3 * MIN, { a: ["working", 7] });
    expect(page.since("a", "working")).toBeNull();
    page.at(4 * MIN, {});
    page.at(5 * MIN, { a: ["blocked", 9] });
    expect(page.since("a", "blocked")).toBe(T + 5 * MIN);
  });

  it("takes a pane back from a look that missed it for the row it was seeing: a kept time stands, and coming back is no beginning", () => {
    const page = device();
    page.at(0, { a: ["idle", 5], b: ["working", 6] });
    page.at(MIN, { a: ["working", 7], b: ["working", 6] });
    page.at(20 * MIN, {});
    page.at(21 * MIN, { a: ["working", 7], b: ["working", 6] });
    expect([page.since("a", "working"), page.since("b", "working")]).toEqual([T + MIN, null]);
  });

  it("says no time for a pane back from a missed look in the state it left in where herdr's counter does not stand: another agent may have been started there", () => {
    for (const [r1, r2, r3] of [
      [["working"], ["idle"], ["idle"]],
      [["working", 1], ["idle", 2], ["idle", 3]],
      [["idle", 5, 0, OWN], ["working", 5, 0, OWN], ["working", 5, 0, OWN]],
    ] as [Row, Row, Row][]) {
      const d = device();
      d.at(0, { a: r1 }); d.at(MIN, { a: r2 }); d.at(10 * MIN, {}); d.at(10 * MIN + 20_000, { a: r3 });
      expect(d.since("a", r3[0])).toBeNull();
      if (r3[1] === 3) { d.at(11 * MIN, { a: ["working", 4] }); expect(d.since("a", "working")).toBe(T + 11 * MIN); }
    }
  });

  it("does not take the stamp of an agent that left for another tab's stamp of the one that comes after it", () => {
    const page = device();
    page.at(0, { a: ["working"] }); page.at(MIN, { a: ["idle"] }); page.at(MIN, {}); page.at(9 * MIN, { a: ["idle"] });
    expect(page.since("a", "idle")).toBeNull();
  });

  it("goes by proof alone for a pane back after longer than a page bridges", () => {
    const page = device();
    page.at(0, { a: ["idle", 1], b: ["idle", 5, 0, OWN] });
    page.at(MIN, { a: ["working", 2], b: ["working", 5, 0, OWN] });
    page.at(2 * MIN, {});
    page.at(10 * MIN, { a: ["working", 2], b: ["working", 5, 0, OWN] });
    expect([page.since("a", "working"), page.since("b", "working")]).toEqual([T + MIN, null]);
  });

  it("knows a pane herdr moved under a new ID by its terminal, and keeps its time there", () => {
    const page = device();
    page.at(0, { "w1:p1": ["working", 4, 0, TERM1] });
    page.at(MIN, { "w1:p1": ["idle", 5, 1, DONE_T1] });
    page.at(121 * MIN, { "w2:p1": ["idle", 5, 1, DONE_T1], "w3:p1": ["working", 8] });
    expect([page.since("w2:p1", "idle", "term-1"), page.since("w3:p1", "working")]).toEqual([T + MIN, T + 121 * MIN]);
    page.at(122 * MIN, { "w2:p1": ["idle", 9, 2, DONE_T1], "w3:p1": ["working", 8] });
    expect(page.since("w2:p1", "idle", "term-1")).toBeNull();

    const reloaded = device();
    reloaded.at(0, { "w1:p1": ["working", 4, 0, TERM1] });
    reloaded.at(MIN, { "w1:p1": ["idle", 5, 1, DONE_T1] });
    reloaded.at(121 * MIN, { "w2:p1": ["idle", 5, 1, DONE_T1] });
    reloaded.reload();
    reloaded.at(122 * MIN, { "w2:p1": ["idle", 5, 1, DONE_T1] });
    expect(reloaded.since("w2:p1", "idle", "term-1")).toBe(T + MIN);

    const core = device(), term = (s: StampState): Row => [s, undefined, 0, TERM1];
    core.at(0, { "w1:p1": term("working"), other: ["idle"] });
    core.at(MIN, { "w1:p1": term("blocked"), other: ["idle"] });
    core.at(2 * MIN, { "w1:p1": term("blocked"), other: ["working"] });
    core.at(30 * MIN, { "w2:p1": term("blocked"), other: ["working"] });
    expect(core.since("w2:p1", "blocked", "term-1")).toBe(T + MIN);
    core.at(40 * MIN, { "w3:p1": term("working"), other: ["working"] });
    expect(core.since("w3:p1", "working", "term-1")).toBe(T + 40 * MIN);
    core.at(41 * MIN, { "w3:p1": term("working"), other: ["idle"] });
    core.at(50 * MIN, { "w1:p1": term("working"), other: ["idle"] });
    expect(core.since("w1:p1", "working", "term-1")).toBe(T + 40 * MIN);
  });

  it("takes a moved pane's own stamp to its new ID, never the one another pane left there", () => {
    for (const gap of [true, false]) {
      const d = device();
      d.at(0, { "w2:p1": ["working", 2], "w1:p1": ["idle", 3, 0, TERM1] });
      d.at(MIN, { "w2:p1": ["idle", 4, 1, DONE], "w1:p1": ["idle", 3, 0, TERM1] });
      if (gap) d.at(2 * MIN, { "w1:p1": ["idle", 3, 0, TERM1] });
      const after = d.at((gap ? 3 : 2) * MIN, { "w2:p1": ["idle", 3, 0, TERM1] });
      expect(d.since("w2:p1", "idle", "term-1")).toBeNull();
      expect(after["pc"]?.rows["w2:p1"]).toEqual({ state: "idle", at: T + MIN, terminal: "term-w2:p1", seq: 4, finish: 1, gone: T + 2 * MIN });
      if (!gap) { d.at(3 * MIN, { "w2:p1": ["working", 5, 0, TERM1] }); expect(d.since("w2:p1", "working", "term-1")).toBe(T + 3 * MIN); }
    }
  });

  it("takes another pane under an ID it knew for one it has not seen: neither the stamp there nor the page's memory of it is its own", () => {
    const page = device();
    page.at(0, { "w1:p1": ["working", 4, 0, TERM1] });
    page.at(MIN, { "w1:p1": ["idle", 5, 0, TERM1] });
    page.at(120 * MIN, { "w2:p1": ["idle", 5, 0, TERM1], "w1:p1": ["idle", 6, 0, { terminal: "term-9" }] });
    expect([page.since("w2:p1", "idle", "term-1"), page.since("w1:p1", "idle", "term-9")]).toEqual([T + MIN, T + 120 * MIN]);

    const ended = device();
    ended.at(0, { a: ["working", 4], b: ["idle", 1] });
    ended.at(MIN, { a: ["idle", 5], b: ["idle", 1] });
    ended.at(10 * MIN, { a: ["idle", 5, 0, { terminal: "term-9" }], b: ["idle", 1] });
    expect([ended.since("a", "idle", "term-9"), ended.since("a", "idle")]).toEqual([T + 10 * MIN, null]);

    const closed = device();
    closed.at(0, { "w2:p1": ["working", 2] });
    closed.at(MIN, { "w2:p1": ["idle", 4, 1, DONE] });
    closed.reload();
    closed.at(60 * MIN, { "w2:p1": ["idle", 3, 2, { done: true, terminal: "term-other" }] });
    expect(closed.since("w2:p1", "idle", "term-other")).toBeNull();
  });

  it("keeps the stamp of the pane that has an ID now when a tab a roster behind still lists the last pane there", () => {
    const [ahead, behind] = pair();
    ahead.at(0, { a: ["idle", 1], b: ["idle", 2] });
    behind.at(0, { a: ["idle", 1], b: ["idle", 2] });
    ahead.at(5 * MIN, { a: ["idle", 7, 0, { terminal: "term-9" }], b: ["idle", 2] });
    expect(ahead.since("a", "idle", "term-9")).toBe(T + 5 * MIN);
    behind.at(5 * MIN + 1000, { a: ["idle", 1], b: ["working", 8] });
    expect(behind.since("a", "idle")).toBeNull();
    ahead.at(6 * MIN, { a: ["idle", 7, 0, { terminal: "term-9" }], b: ["working", 8] });
    expect(ahead.since("a", "idle", "term-9")).toBe(T + 5 * MIN);
  });

  it("does not take a pane for a new one because its ID went to another while it was out of sight", () => {
    const rests: Row = ["idle", 5, 1, DONE_T1], other: Row = ["working", 12, 0, { terminal: "term-9" }], still: Row = ["idle", 9];
    const page = device();
    page.at(0, { x: ["working", 4, 0, TERM1], still });
    page.at(MIN, { x: rests, still });
    page.at(3 * DAY, { still });
    page.at(3 * DAY + 2000, { x: other, still });
    expect(page.since("x", "working", "term-9")).toBe(T + 3 * DAY + 2000);
    page.at(3 * DAY + 5000, { x: other, y: rests, still });
    expect(page.since("y", "idle", "term-1")).toBeNull();

    const back = device();
    back.at(0, { x: ["working", 4, 0, TERM1], still });
    back.at(MIN, { x: rests, still });
    back.at(10 * MIN, { still });
    back.at(11 * MIN, { x: other, still });
    back.at(12 * MIN, { still });
    back.at(20 * MIN, { x: rests, still });
    expect(back.since("x", "idle", "term-1")).toBeNull();

    const long = device();
    long.at(0, { x: rests, still });
    long.at(MIN, { still });
    long.at(2 * MIN, { x: other, still });
    long.at(31 * DAY, { x: other, still });
    long.at(31 * DAY + MIN, { x: other, y: rests, still });
    expect(long.since("y", "idle", "term-1")).toBe(T + 31 * DAY + MIN);
  });

  it("reads no time for a row from a stamp of another pane that had its ID: a roster is drawn before it is looked at", () => {
    const page = device();
    page.at(0, { a: ["working", 4] }); page.at(MIN, { a: ["idle", 5] });
    expect([page.since("a", "idle"), page.since("a", "idle", "term-9")]).toEqual([T + MIN, null]);
  });

  it("does not take for a moved pane the stamp it left when it last had the ID: only the one it had where it came from", () => {
    const term = (s: StampState, seq: number, finish = 0): Row => [s, seq, finish, TERM1], other: Row = ["idle", 9];
    const page = device();
    page.at(0, { p1: term("idle", 1), other });
    page.at(MIN, { p1: term("working", 2), other });
    page.at(2 * MIN, { p2: term("working", 2), other });
    expect(page.since("p2", "working", "term-1")).toBe(T + MIN);
    page.reload();
    page.at(30 * MIN, { p2: term("working", 6, 1), other });
    expect(page.since("p2", "working", "term-1")).toBeNull();
    page.at(31 * MIN, { p1: term("working", 6, 1), other });
    expect(page.since("p1", "working", "term-1")).toBeNull();

    const derived = device();
    derived.at(0, { p1: term("idle", 1), other });
    derived.at(MIN, { p1: term("working", 2), other });
    derived.at(2 * MIN, { p2: term("working", 2), other });
    derived.at(3 * MIN, { p2: term("idle", 2), other });
    derived.at(4 * MIN, { p2: term("working", 2), other });
    derived.at(5 * MIN, { p1: term("working", 2), other });
    expect(derived.since("p1", "working", "term-1")).toBe(T + 4 * MIN);
  });

  it("takes the stamp another tab carried to the new ID where the counters prove it, when the old ID's is gone", () => {
    const [first, second] = pair();
    first.at(0, { "w1:p1": ["working", 4, 0, TERM1] }); second.at(0, { "w1:p1": ["working", 4, 0, TERM1] });
    first.at(MIN, { "w1:p1": ["idle", 5, 1, DONE_T1] }); second.at(MIN + 1000, { "w1:p1": ["idle", 5, 1, DONE_T1] });
    const moved = { "w2:p1": ["idle", 5, 1, DONE_T1], "w1:p1": ["working", 8, 0, { terminal: "term-9" }] } satisfies Record<string, Row>;
    first.at(60 * MIN, moved); second.at(60 * MIN + 1000, moved);
    expect([second.since("w2:p1", "idle", "term-1"), second.since("w1:p1", "working", "term-9")]).toEqual([T + MIN, T + 60 * MIN]);

    const [one, two] = pair(), waits = (terminal: string): Row => ["blocked", undefined, 0, { terminal }];
    one.at(0, { "w1:p1": ["working", undefined, 0, TERM1] }); two.at(0, { "w1:p1": ["working", undefined, 0, TERM1] });
    one.at(MIN, { "w1:p1": waits("term-1") }); two.at(MIN + 1000, { "w1:p1": waits("term-1") });
    const both = { "w2:p1": waits("term-1"), "w1:p1": waits("term-9") } satisfies Record<string, Row>;
    one.at(60 * MIN, both);
    expect(one.since("w2:p1", "blocked", "term-1")).toBe(T + MIN);
    two.at(60 * MIN + 1000, both);
    expect([two.since("w2:p1", "blocked", "term-1"), two.since("w1:p1", "blocked", "term-9")]).toEqual([null, T + 60 * MIN]);
  });

  it("asks nothing of a moved pane's count of finishes: the server counts them by pane ID, and under the ID it left it is another count", () => {
    const rests = (pane: string, seq: number, finish: number): Record<string, Row> => ({ [pane]: ["idle", seq, finish, { done: true, terminal: "tx" }] });
    const works = (pane: string, seq: number, finish: number): Record<string, Row> => ({ [pane]: ["working", seq, finish, { terminal: "tx" }] });
    const page = device();
    page.at(0, works("a", 9, 2)); page.at(MIN, rests("a", 10, 3)); page.at(5 * MIN, rests("b", 10, 0));
    expect(page.since("b", "idle", "tx")).toBe(T + MIN);
    page.at(6 * MIN, works("b", 11, 0)); expect(page.since("b", "working", "tx")).toBe(T + 6 * MIN);
    page.at(8 * MIN, rests("b", 12, 1)); expect(page.since("b", "idle", "tx")).toBe(T + 8 * MIN);

    const pushed = device();
    pushed.at(0, works("a", 9, 2)); pushed.at(MIN, rests("a", 9, 3)); pushed.at(5 * MIN, rests("b", 10, 0));
    expect(pushed.since("b", "idle", "tx")).toBe(T + MIN);
    pushed.at(6 * MIN, works("b", 11, 0)); expect(pushed.since("b", "working", "tx")).toBe(T + 6 * MIN);

    const above = device();
    above.at(0, works("a", 9, 0)); above.at(MIN, rests("a", 10, 1)); above.at(5 * MIN, rests("b", 10, 7));
    expect(above.since("b", "idle", "tx")).toBe(T + MIN);
    above.at(6 * MIN, rests("b", 10, 8)); expect(above.since("b", "idle", "tx")).toBeNull();

    const late = device();
    late.at(0, { ...works("a", 9, 0), still: ["idle", 1] });
    late.at(MIN, { ...rests("a", 10, 1), still: ["idle", 1] });
    late.at(2 * MIN, { still: ["idle", 1] });
    late.at(10 * MIN, { ...rests("b", 10, 1), still: ["idle", 1] });
    expect(late.since("b", "idle", "tx")).toBeNull();

    const missed = device();
    missed.at(0, works("a", 9, 0)); missed.at(MIN, rests("a", 10, 1)); missed.at(5 * MIN, {}); missed.at(5 * MIN + 30_000, rests("b", 10, 4));
    expect(missed.since("b", "idle", "tx")).toBeNull();

    const same = device();
    same.at(0, { ...works("a", 9, 0), still: ["idle", 1] });
    same.at(MIN, { ...rests("a", 10, 1), still: ["idle", 1] });
    same.at(2 * MIN, { still: ["idle", 1] });
    same.atUndated(3 * MIN, { a: ["working", 20, 1, { terminal: "other" }], still: ["idle", 1] });
    same.at(4 * MIN, { still: ["idle", 1] });
    same.at(20 * MIN, { ...rests("a", 10, 1), still: ["idle", 1] });
    expect(same.since("a", "idle", "tx")).toBe(T + MIN);
  });

  it("goes by a pane's ID alone where a terminal is named twice: nothing says which pane is which", () => {
    const SHARED = { done: true, terminal: "shared" }, page = device();
    page.at(0, { a: ["working", 1, 0, { terminal: "shared" }] });
    page.at(MIN, { a: ["idle", 3, 1, SHARED] });
    page.at(5 * MIN, { a: ["idle", 3, 1, SHARED], c: ["idle", 3, 1, SHARED] });
    expect([page.since("a", "idle", "shared"), page.since("c", "idle", "shared")]).toEqual([T + MIN, T + 5 * MIN]);
    page.at(6 * MIN, { d: ["idle", 3, 1, SHARED] });
    expect(page.since("d", "idle", "shared")).toBe(T + 6 * MIN);
  });

  it("keeps a moved pane's time in a second tab that sees the move later", () => {
    const [first, second] = pair();
    first.at(0, { "w1:p1": ["working", 4, 0, TERM1] }); second.at(0, { "w1:p1": ["working", 4, 0, TERM1] });
    first.at(MIN, { "w1:p1": ["idle", 5, 1, DONE_T1] }); second.at(MIN + 1000, { "w1:p1": ["idle", 5, 1, DONE_T1] });
    first.at(60 * MIN, { "w2:p1": ["idle", 5, 1, DONE_T1] });
    second.at(60 * MIN + 500, { "w1:p1": ["idle", 5, 1, DONE_T1], other: ["working", 9] });
    expect(second.since("w1:p1", "idle", "term-1")).toBe(T + MIN);
    second.at(60 * MIN + 1000, { "w2:p1": ["idle", 5, 1, DONE_T1], other: ["working", 9] });
    expect(second.since("w2:p1", "idle", "term-1")).toBe(T + MIN);
    first.at(61 * MIN, { "w2:p1": ["idle", 5, 1, DONE_T1], other: ["working", 9] });
    expect(first.since("w2:p1", "idle", "term-1")).toBe(T + MIN);
  });

  it("leaves the newer stamp another tab made under the new ID when this tab sees the move later, with old news", () => {
    const [first, second] = pair();
    first.at(0, { "w1:p1": ["working", 4, 0, TERM1] }); second.at(0, { "w1:p1": ["working", 4, 0, TERM1] });
    first.at(MIN, { "w1:p1": ["idle", 5, 1, DONE_T1] }); second.at(MIN + 1000, { "w1:p1": ["idle", 5, 1, DONE_T1] });
    first.at(60 * MIN, { "w2:p1": ["idle", 5, 1, DONE_T1] });
    first.at(61 * MIN, { "w2:p1": ["working", 6, 1, TERM1] });
    second.at(61 * MIN + 1000, { "w2:p1": ["idle", 5, 1, DONE_T1] });
    first.at(62 * MIN, { "w2:p1": ["working", 6, 1, TERM1], other: ["idle", 1] });
    expect(first.since("w2:p1", "working", "term-1")).toBe(T + 61 * MIN);
  });

  it("forgets a pane it saw thirty days after it left the roster, as the device forgets its stamp", () => {
    const page = device();
    page.at(0, { a: ["idle", 1], b: ["idle", 2] });
    page.at(MIN, { a: ["idle", 1] });
    page.at(29 * DAY, { a: ["idle", 1], b: ["working", 9] });
    expect(page.since("b", "working")).toBeNull();

    const long = device();
    long.at(0, { a: ["idle", 1], b: ["idle", 2] });
    long.at(MIN, { a: ["idle", 1] });
    long.at(31 * DAY, { a: ["idle", 1] });
    long.at(31 * DAY + MIN, { a: ["idle", 1], b: ["working", 9] });
    expect(long.since("b", "working")).toBe(T + 31 * DAY + MIN);
  });

  it("stamps no change at a look that cannot date it, and keeps the times the page had", () => {
    const page = device();
    page.at(0, { a: ["idle", 1], b: ["idle", 2], c: ["idle", 3] });
    page.at(MIN, { a: ["working", 4], b: ["working", 5], c: ["idle", 3] });
    page.atUndated(60 * MIN, { a: ["working", 4], b: ["blocked", 6], c: ["idle", 3], d: ["working", 7] });
    expect([page.since("a", "working"), page.since("b", "blocked"), page.since("d", "working")]).toEqual([T + MIN, null, null]);
    page.at(61 * MIN, { a: ["working", 4], b: ["working", 8], c: ["idle", 3], d: ["working", 7] });
    expect(page.since("b", "working")).toBe(T + 61 * MIN);
  });

  it("leaves a PC's stamps alone while it is away, and trusts them on its return only where nothing changed", () => {
    const page = device();
    page.at(0, { a: ["idle", 1], b: ["idle", 2] });
    page.at(MIN, { a: ["working", 3], b: ["blocked", 4] });
    page.at(2 * MIN, null);
    expect(page.since("a", "working")).toBe(T + MIN);
    page.at(30 * MIN, { a: ["working", 3], b: ["idle", 5] });
    expect([page.since("a", "working"), page.since("b", "idle")]).toEqual([T + MIN, null]);
  });

  it("gives the panes of another herdr no time when it replaces the one this page was watching", () => {
    const page = device();
    page.at(0, { a: ["working", 1], b: ["idle", 2] });
    page.at(MIN, { a: ["idle", 1], b: ["idle", 2], c: ["working", 3] }, "herdr-2");
    expect([page.since("a", "idle"), page.since("b", "idle"), page.since("c", "working")]).toEqual([null, null, null]);
    page.at(2 * MIN, { a: ["working", 4], b: ["idle", 2], c: ["working", 3] }, "herdr-2");
    expect(page.since("a", "working")).toBe(T + 2 * MIN);
  });

  it("keeps the time another tab of this device stamped for a change both see", () => {
    const [first, second] = pair();
    first.at(0, { a: ["idle", 1] }); second.at(0, { a: ["idle", 1] });
    first.at(MIN, { a: ["working", 2] }); second.at(20 * MIN, { a: ["working", 2] });
    expect(second.since("a", "working")).toBe(T + MIN);
    second.at(30 * MIN, { a: ["idle", 3] }); first.at(31 * MIN, { a: ["idle", 3] });
    expect(first.since("a", "idle")).toBe(T + 30 * MIN);
  });

  it("keeps the time another tab stamped for a pane both see appear", () => {
    const [first, second] = pair();
    first.at(0, { a: ["idle"] }); second.at(0, { a: ["idle"] });
    first.at(2 * MIN, { a: ["idle"], b: ["working"] }); second.at(2 * MIN + 2000, { a: ["idle"], b: ["working"] });
    expect(second.since("b", "working")).toBe(T + 2 * MIN);
  });

  it("keeps another tab's time for a change that tab heard of by a pushed status, and takes the counter the roster brings", () => {
    const [first, second] = pair();
    first.at(0, { a: ["working", 1] }); second.at(0, { a: ["working", 1] });
    first.at(MIN, { a: ["blocked", 1] }); second.at(MIN + 2000, { a: ["blocked", 2] });
    expect(second.since("a", "blocked")).toBe(T + MIN);
    first.at(MIN + 3000, { a: ["blocked", 2] });
    expect(first.since("a", "blocked")).toBe(T + MIN);
    first.reload(); first.at(9 * MIN, { a: ["blocked", 2] });
    expect(first.since("a", "blocked")).toBe(T + MIN);
  });

  it("keeps another tab's time for a change both see where herdr counts nothing: the stamp was made while this tab had the last state", () => {
    const [first, second] = pair();
    first.at(0, { a: ["idle"] }); second.at(0, { a: ["idle"] });
    first.at(MIN, { a: ["working"] }); second.at(2 * MIN, { a: ["working"] });
    expect(second.since("a", "working")).toBe(T + MIN);
  });

  it("leaves another tab's stamp of a state this tab has not seen yet, and keeps its time when it sees it", () => {
    for (const counts of [true, false]) {
      const seq = (n: number): number | undefined => counts ? n : undefined;
      const [ahead, behind] = pair();
      ahead.at(0, { a: ["working", seq(1)], b: ["idle", seq(2)] });
      behind.at(0, { a: ["working", seq(1)], b: ["idle", seq(2)] });
      ahead.at(MIN, { a: ["blocked", seq(3)], b: ["idle", seq(2)] });
      behind.at(2 * MIN, { a: ["working", seq(1)], b: ["working", seq(4)] });
      expect(ahead.since("a", "blocked")).toBe(T + MIN);
      behind.at(3 * MIN, { a: ["blocked", seq(3)], b: ["working", seq(4)] });
      expect([behind.since("a", "blocked"), behind.since("b", "working")]).toEqual([T + MIN, T + 2 * MIN]);
    }
  });

  it("leaves another tab's stamp alone when this tab's own counters move under a state it has been seeing", () => {
    const [ahead, behind] = pair();
    ahead.at(0, { a: ["working", 5, 0, OWN] }); behind.at(0, { a: ["working", 5, 0, OWN] });
    ahead.at(MIN, { a: ["blocked", 5, 1, OWN] }); behind.at(2 * MIN, { a: ["working", 5, 1, OWN] });
    expect(ahead.since("a", "blocked")).toBe(T + MIN);
  });

  it("goes by what this tab saw: a stamp from before it saw the pane's last state is not the time of a change it is then told of", () => {
    const [ahead, late] = pair();
    ahead.at(0, { a: ["working", 5] }); ahead.at(MIN, { a: ["blocked", 7] });
    late.at(2 * MIN, { a: ["working", 5] });
    expect(ahead.since("a", "blocked")).toBe(T + MIN);
    late.at(3 * MIN, { a: ["blocked", 5] });
    expect(late.since("a", "blocked")).toBe(T + 3 * MIN);
  });

  it("leaves another tab's newer stamp alone when that tab's look missed the pane: the time is there when it is back", () => {
    const [ahead, behind] = pair();
    ahead.at(0, { a: ["working", 3, 1, WAITING] }); behind.at(0, { a: ["working", 3, 1, WAITING] });
    ahead.at(MIN, { a: ["idle", 3, 1, DONE] }); ahead.at(MIN + 1000, {});
    behind.at(MIN + 2000, { a: ["working", 3, 1, WAITING] });
    ahead.at(MIN + 3000, { a: ["idle", 3, 1, DONE] });
    expect(ahead.since("a", "idle")).toBe(T + MIN);
  });

  it("leaves the mark on a stamp ahead of its roster too: the agent that comes after is not taken for the one that left", () => {
    const [ahead, behind] = pair();
    ahead.at(0, { a: ["working", undefined, 1] }); behind.at(0, { a: ["working", undefined, 1] });
    ahead.at(MIN, { a: ["idle", undefined, 2, DONE] }); ahead.at(2 * MIN, {});
    behind.at(2 * MIN + 1000, { a: ["working", undefined, 1], b: ["idle"] });
    behind.at(10 * MIN, { a: ["idle", undefined, 3, DONE], b: ["idle"] });
    expect(behind.since("a", "idle")).toBe(T + 10 * MIN);
  });

  it("does not let a tab behind stamp its old news over a newer stamp", () => {
    const [ahead, behind] = pair();
    ahead.at(0, { a: ["idle", 1] }); behind.at(0, { a: ["idle", 1] });
    ahead.at(MIN, { a: ["working", 2] }); ahead.at(2 * MIN, { a: ["blocked", 3] });
    behind.at(3 * MIN, { a: ["working", 2] });
    expect(ahead.since("a", "blocked")).toBe(T + 2 * MIN);
    behind.reload(); behind.at(4 * MIN, { a: ["working", 2] });
    expect(ahead.since("a", "blocked")).toBe(T + 2 * MIN);
  });

  it("never leaves a stamp ahead of a clock that was set back", () => {
    const page = device();
    page.at(0, { a: ["idle", 1] }); page.at(10 * MIN, { a: ["working", 2] }); page.at(4 * MIN, { a: ["working", 2] });
    expect(page.since("a", "working")).toBe(T + 4 * MIN);
    page.at(20 * MIN, { a: ["working", 2] });
    expect(page.since("a", "working")).toBe(T + 4 * MIN);
    page.at(30 * MIN, {});
    expect(page.at(25 * MIN, {})).toEqual({ pc: { lifetime: "herdr-1", epoch: "server-1", rows: { a: { state: "working", at: T + 4 * MIN, terminal: "term-a", seq: 2, finish: 0, gone: T + 25 * MIN } } } });
  });

  it("forgets a pane thirty days after it left its PC's roster, however long it had been in its state, and no listed one", () => {
    const page = device();
    page.at(0, { a: ["idle", 1], b: ["idle", 2] });
    page.at(MIN, { a: ["working", 3], b: ["working", 4] });
    page.at(40 * DAY, { a: ["working", 3], b: ["working", 4] });
    page.at(40 * DAY + MIN, { b: ["working", 4] });
    page.at(69 * DAY, { b: ["working", 4] });
    expect(page.since("a", "working")).toBe(T + MIN);
    expect(page.at(71 * DAY, { b: ["working", 4] })).toEqual({ pc: { lifetime: "herdr-1", epoch: "server-1", rows: { b: { state: "working", at: T + MIN, terminal: "term-b", seq: 4, finish: 0 } } } });
  });

  it("keeps the time of a pane more than thirty days in its state that leaves the roster for a look", () => {
    const page = device();
    page.at(0, { a: ["idle", 1] }); page.at(MIN, { a: ["working", 2] }); page.at(40 * DAY, {});
    expect(page.at(40 * DAY + MIN, { a: ["working", 2] })).toEqual({ pc: { lifetime: "herdr-1", epoch: "server-1", rows: { a: { state: "working", at: T + MIN, terminal: "term-a", seq: 2, finish: 0 } } } });
  });

  it("keeps the stamps of a PC that left the roster for thirty days from the look that first missed it", () => {
    const page = device();
    page.at(0, { a: ["idle", 1] }); page.at(MIN, { a: ["working", 2] });
    page.see(T + 40 * DAY); page.see(T + 69 * DAY);
    expect(page.since("a", "working")).toBe(T + MIN);
    expect(page.see(T + 71 * DAY)).toEqual({});
  });

  it("hands back the very stamps it was given when a look changes nothing, so nothing is written", () => {
    const empty: StateStamps = {};
    expect(advanceStateStamps({ stamps: empty, last: new Map() }, [look({ a: ["idle", 1] })], T).stamps).toBe(empty);
    const page = device();
    page.at(0, { a: ["idle", 1] });
    const stamped = page.at(MIN, { a: ["working", 2] });
    expect(page.at(2 * MIN, { a: ["working", 2] })).toBe(stamped);
  });
});

describe("stored state stamps", () => {
  it("reads what it wrote and drops every field that is not a stamp", () => {
    const stored = JSON.stringify({ version: 1, pcs: {
      pc: { lifetime: "herdr-1", epoch: "server-1", rows: {
        good: { state: "blocked", at: T, terminal: "t1", seq: 4, finish: 2 },
        unseq: { state: "idle", at: T + 1, terminal: "t2", finish: "two" },
        left: { state: "idle", at: T + 2, terminal: "t3", seq: 5, gone: T + 9 },
        leaving: { state: "idle", at: T + 3, terminal: "t4", gone: "soon" },
        done: { state: "done", at: T, terminal: "t5" },
        undated: { state: "idle", at: "yesterday", terminal: "t6" },
        endless: { state: "working", at: Infinity, terminal: "t7" },
        unnamed: { state: "idle", at: T },
        misnamed: { state: "idle", at: T, terminal: 8 },
      } },
      nameless: { epoch: 7, rows: { a: { state: "working", at: T, terminal: "t9", seq: "9" } } },
      broken: "rows",
    } });
    expect(parseStateStamps(stored)).toEqual({
      pc: { lifetime: "herdr-1", epoch: "server-1", rows: { good: { state: "blocked", at: T, terminal: "t1", seq: 4, finish: 2 }, unseq: { state: "idle", at: T + 1, terminal: "t2" }, left: { state: "idle", at: T + 2, terminal: "t3", seq: 5, gone: T + 9 }, leaving: { state: "idle", at: T + 3, terminal: "t4" } } },
      nameless: { lifetime: null, epoch: null, rows: { a: { state: "working", at: T, terminal: "t9" } } },
    });
  });

  it("reads what this page wrote without parsing it again, and what another tab then wrote", () => {
    let text: string | null = null;
    withGlobals({ window: { localStorage: { getItem: () => text, setItem: (_k: string, v: string) => { text = v; } } } }, () => {
      const mine: StateStamps = { pc: { lifetime: "herdr-1", epoch: "server-1", rows: { a: { state: "idle", at: T, terminal: "t1", seq: 1, finish: 0 } } } };
      expect(saveStateStamps(mine)).toBe(true);
      expect(loadStateStamps()).toBe(mine);

      const theirs: StateStamps = { pc: { lifetime: "herdr-1", epoch: "server-1", rows: { a: { state: "working", at: T + MIN, terminal: "t1", seq: 2, finish: 0 } } } };
      text = JSON.stringify({ version: 1, pcs: theirs });
      const read = loadStateStamps();
      expect(read).toEqual(theirs);
      expect(loadStateStamps()).toBe(read);
    });
  });

  it("reads nothing from another version, from text that is not JSON, or from no record", () => {
    expect(parseStateStamps(JSON.stringify({ version: 2, pcs: { pc: { lifetime: "h", rows: { a: { state: "idle", at: T, terminal: "t1" } } } } }))).toEqual({});
    expect(parseStateStamps("{")).toEqual({});
    expect(parseStateStamps(null)).toEqual({});
  });
});
