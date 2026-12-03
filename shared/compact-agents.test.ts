import { describe, expect, it } from "bun:test";
import type { AgentInfo, HerdrPane, SessionSnapshot } from "./protocol.ts";
import type { MachineEvent } from "./machines.ts";
import { CompactAgentsError, compactSnapshot, expandMachineEvent, expandSnapshot, wireMachineEvent, type CompactSnapshot } from "./compact-agents.ts";

function snapshot(): SessionSnapshot {
  const pane: HerdrPane = {
    pane_id: "w1:p1", terminal_id: "term-1", workspace_id: "w1", tab_id: "w1:t1", focused: true,
    agent: "codex", agent_status: "working", cwd: "/work/project", foreground_cwd: "/work/project",
    terminal_title: "An agent working on the project", terminal_title_stripped: "An agent working on the project",
    agent_session: { agent: "codex", source: "test", kind: "id", value: "session-1" }, revision: 5, context: { used: 50, window: 100 },
  };
  const { context: _context, ...common } = pane;
  const agent: AgentInfo = { ...common, state_change_seq: 42, completion_seq: 11, interactive_ready: true };
  return { version: "test", protocol: 22, workspaces: [], tabs: [], panes: [pane], layouts: [], agents: [agent] };
}
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const roundtrip = (s: SessionSnapshot) => expandSnapshot(wire(compactSnapshot(s)));

describe("opt-in agent references", () => {
  it("reuses pane fields and restores agent-only values without changing the source snapshot", () => {
    const original = snapshot(), before = wire(original), compact = compactSnapshot(original);
    expect("agent_refs" in compact).toBe(true);
    if (!("agent_refs" in compact)) throw new Error("expected references");
    expect([compact.agent_refs, expandSnapshot(wire(compact)), original]).toEqual([[{ pane_id: "w1:p1", state_change_seq: 42, completion_seq: 11, interactive_ready: true }], original, before]);
    expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(original).length);
  });

  it("preserves differing values, nulls, absent optional fields, nested values and agent order", () => {
    const original = snapshot();
    original.panes[0]!.title = "pane title";
    original.panes[0]!.tokens = { role: "private-pane" };
    original.agents[0] = { ...original.agents[0]!, cwd: null, foreground_cwd: "/other", focused: false, tokens: { role: "agent" } };
    original.agents.unshift({ ...original.agents[0]!, pane_id: "orphan", title: "not listed in panes" });
    const decoded = roundtrip(original);
    expect([decoded, Object.hasOwn(decoded.agents[1]!, "title"), decoded.agents[1]!.tokens, decoded.agents.map((a) => a.pane_id)])
      .toEqual([original, false, { role: "agent" }, ["orphan", "w1:p1"]]);
    delete original.agents[1]!.tokens;
    const withoutTokens = roundtrip(original);
    expect([Object.hasOwn(withoutTokens.agents[1]!, "tokens"), withoutTokens]).toEqual([false, original]);
  });

  it("keeps literal/sparse/undefined snapshots and legacy snapshots intact", () => {
    const noPanes = snapshot(); noPanes.panes = [];
    const sparse = snapshot(); sparse.agents = [{ pane_id: "w1:p1", terminal_id: "t", workspace_id: "w", tab_id: "t", focused: true, agent_status: "idle", revision: 0 }];
    const optUndef = snapshot(); optUndef.panes[0]!.title = "pane only"; optUndef.agents[0]!.title = undefined;
    expect([compactSnapshot(noPanes), expandSnapshot(noPanes), compactSnapshot(sparse)]).toEqual([noPanes, noPanes, sparse]);
    expect(compactSnapshot(noPanes)).toBe(noPanes);
    expect(expandSnapshot(noPanes)).toBe(noPanes);
    expect(compactSnapshot(sparse)).toBe(sparse);
    expect(wire(roundtrip(optUndef))).toEqual(wire(optUndef));
  });

  it("handles both roster and pushed snapshot events and leaves unrelated events alone", () => {
    const original = snapshot();
    for (const event of [
      { type: "machines", machines: [
        { id: "local", name: "PC", kind: "local", enabled: true, state: "connected", error: null, snapshot: original },
        { id: "remote", name: "Away", kind: "ssh", enabled: false, state: "disconnected", error: null, snapshot: null },
      ] },
      { type: "machine-message", machine_id: "remote", message: { type: "snapshot", snapshot: original, connection: "connection", features: [] } },
    ] satisfies MachineEvent[]) expect(expandMachineEvent(wire(wireMachineEvent(event, true)))).toEqual(event);
    const seen: MachineEvent = { type: "seen", finishes: [] };
    expect(wireMachineEvent(seen, true)).toBe(seen);
    expect(expandMachineEvent(seen)).toBe(seen);
  });

  it("takes a PC's own agent_refs for no encoding: a full row keeps its own pane and session", () => {
    const original = snapshot();
    original.agents = [{ ...original.agents[0]!, pane_id: "orphan", agent_session: { agent: "codex", source: "test", kind: "id", value: "session-B" } }];
    const forged = { ...original, agent_refs: [{ pane_id: "w1:p1" }] } as SessionSnapshot;
    expect([roundtrip(forged), expandSnapshot(wire(forged))]).toEqual([original, original]);
  });

  it("refuses a compact snapshot the encoder cannot have written", () => {
    const compact = wire(compactSnapshot(snapshot())) as CompactSnapshot;
    const refs = (...agent_refs: unknown[]) => ({ ...compact, agent_refs }) as unknown as CompactSnapshot;
    for (const value of [
      { ...compact, agent_refs: null } as unknown as CompactSnapshot, refs(null), refs({ state_change_seq: 1 }), refs({ pane_id: "elsewhere" }),
      refs({ pane_id: "w1:p1", _omit: 12 }), refs({ pane_id: "w1:p1", _omit: {} }), refs({ pane_id: "w1:p1", _omit: [1] }),
      refs(JSON.parse('{"pane_id":"w1:p1","__proto__":{"agent_status":"done"}}')), refs({ pane_id: "w1:p1", constructor: "x" }),
      { ...compact, panes: null } as unknown as CompactSnapshot, { ...compact, panes: [null] } as unknown as CompactSnapshot,
    ]) expect(() => expandSnapshot(value)).toThrow(CompactAgentsError);
  });

  it("sends what it cannot compact whole as it came: no agents, a row that is no object, an agent without its pane, a key read as a prototype", () => {
    const { agents: _agents, ...noAgents } = snapshot();
    const nullRow = { ...snapshot(), agents: [null] } as unknown as SessionSnapshot;
    const orphan = snapshot(); orphan.agents.push({ ...orphan.agents[0]!, pane_id: "orphan" });
    const prototypeKey = snapshot(); prototypeKey.agents[0] = { ...JSON.parse('{"__proto__":{}}'), ...prototypeKey.agents[0]! };
    for (const value of [noAgents as SessionSnapshot, nullRow, orphan, prototypeKey]) {
      expect(compactSnapshot(value)).toBe(value);
      expect(expandSnapshot(wire(value))).toEqual(wire(value));
    }
  });

  it("takes a PC's own _omit for no encoding: its row stays readable and keeps its own fields, compact or full", () => {
    const machine = { id: "remote", name: "Away", kind: "ssh", enabled: true, state: "connected", error: null } as const;
    for (const omit of [5, ["cwd", "agent_session"]]) {
      const sent = snapshot();
      (sent.agents[0] as unknown as Record<string, unknown>)._omit = omit;
      const event: MachineEvent = { type: "machines", machines: [{ ...machine, snapshot: sent }] };
      for (const compact of [true, false]) {
        expect({ omit, compact, shown: expandMachineEvent(wire(wireMachineEvent(event, compact))) })
          .toEqual({ omit, compact, shown: { type: "machines", machines: [{ ...machine, snapshot: snapshot() }] } });
      }
    }
  });
});
