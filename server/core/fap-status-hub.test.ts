import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { AcpChildren } from "../acp/children.ts";
import { AgentToolHub } from "../agent-tools/hub.ts";
import { Ledger, type ToolChild } from "../agent-tools/ledger.ts";
import { RunStore } from "../agent-tools/runs.ts";
import { useAgentToolHub } from "../agent-tools/launch.ts";
import type { Terminal } from "../herdr-core/hc-api.generated.ts";
import { HERDR_CORE, serveRuntime } from "../runtime/capabilities.ts";
import { handlers, hub, root, workingClaude } from "./status.fake.ts";

let tools: AgentToolHub;
beforeEach(() => serveRuntime(HERDR_CORE));
afterEach(() => { useAgentToolHub(null); tools.close(); serveRuntime(null); });

function terminal(pane: string, agent = "claude", child?: ToolChild) {
  const dir = mkdtempSync(join(root, "fap-"));
  if (child) {
    const saved = new Ledger(dir);
    const key = new RunStore(dir).reserve();
    key.bind({ self: pane, depth: 1, started_by: child.starter, root: child.starter, harness: agent });
    saved.children.set(pane, { ...child, run: key.id });
    saved.save();
  }
  const t: Terminal = { address: pane, argv: [agent], cols: 80, rows: 24, created_ms: 0, cwd: dir, labels: {}, screen: "", state: "live", turn: 0 };
  const unused = async (): Promise<never> => { throw new Error("Unexpected terminal operation"); };
  tools = new AgentToolHub({ dir, acp: new AcpChildren(join(dir, "acp")), setting: () => ({ level: "view", depth: 1, harnesses: [] }),
    core: { get: async () => ({ ...t }), events: () => () => {}, send: unused, run: unused, kill: unused, interrupt: unused } });
  useAgentToolHub(tools);
  return {
    send: () => tools.chatSent(pane, agent, "do the work", "window", Date.now()),
    end: async (turn: string, failed: boolean) => {
      tools.hookTurn(pane, { turn: "ended", prompt: "mine", ...(failed && { failed: true }) });
      t.status = { state: "done" }; t.turn = 1;
      const read = await tools.device({ contract: "fap/1", verb: "read", args: { session: pane, turn, what: "state" } }, { id: "window", role: "watch" }, new AbortController().signal);
      expect(read).toMatchObject({ kind: "state", state: { state: "done" } });
    },
  };
}

const pane = { pane_id: "t4", terminal_id: "t4", workspace_id: "ws", tab_id: "tab", agent: "claude", revision: 0, agent_status: "unknown" };

it("shows a sent chat turn as working before hc reports, without granting delivery", async () => {
  const h = hub(), t = terminal(pane.pane_id);
  h.herdrSays(pane);
  expect((await h.snapshot()).panes[0]?.agent_status).toBe("unknown");
  t.send();
  handlers.onStatus(pane.pane_id, "unknown", "claude");
  expect(h.last().status).toBe("working");
  expect((await h.snapshot()).panes[0]?.agent_status).toBe("working");
  expect((await h.status.deliverySnapshot()).panes[0]?.agent_status).toBe("unknown");
});

it.each([
  { failed: false, reported: "unknown", shown: "done", finish: 1 },
  { failed: true, reported: "done", shown: "idle", finish: 0 },
])("shows $shown for the confirmed hook end when hc shows $reported", async ({ failed, reported, shown, finish }) => {
  const h = hub(), t = terminal(pane.pane_id);
  const sent = t.send();
  if (!sent) throw new Error("No chat turn");
  await t.end(sent.turn_id, failed);
  h.herdrSays({ ...pane, agent_status: reported, revision: 1 });
  expect((await h.snapshot()).panes[0]).toMatchObject({ agent_status: shown, finish_id: finish });
  handlers.onStatus(pane.pane_id, reported, pane.agent);
  expect(h.last().status).toBe(shown);
  expect((await h.snapshot()).panes[0]?.finish_id).toBe(finish);

  // The next turn was typed in the terminal, so the row is still the previous one.
  handlers.onStatus(pane.pane_id, "working", pane.agent);
  expect(h.last().status).toBe("working");
  h.herdrSays({ ...pane, agent_status: "done", revision: 2 });
  expect((await h.snapshot()).panes[0]?.agent_status).toBe("done");
});

it("keeps a background Claude's transcript rest while its FAP turn is open", async () => {
  const h = await workingClaude();
  terminal(h.pane.pane_id).send();
  h.rest(); h.poll();
  expect((await h.snapshot()).panes[0]).toMatchObject({ agent_status: "done", background_wait: true });
});

it("does not infer work from a chat send on a terminal-only turn-end wire", async () => {
  const h = hub();
  terminal(pane.pane_id, "pi").send();
  h.herdrSays({ ...pane, agent: "pi" });
  expect((await h.snapshot()).panes[0]?.agent_status).toBe("unknown");
});

it("shows the SDK end of a restored child, then follows the person's new chat turn instead", async () => {
  const h = hub();
  const t = terminal("t4", "codex", {
    id: "child", run: "r2", parent: "t1", starter: "0102030405060708", created: 0, drive: "terminal", terminal: "t4",
    harness: "codex", version: "0.171.0", sdk: true, held: false,
    turns: [{ key: null, n: 1, seq: 0, end: "end_turn", term: { base: 0, at: 0, text: "first", began: null,
      hook: null, ended_at: null, sdk: true, end_from: "sdk", turn_end: "strong" } }],
  });
  // The SDK ended the turn it started; the TUI still shows working on the same revision.
  h.herdrSays({ ...pane, agent: "codex", agent_status: "working" });
  expect((await h.snapshot()).panes[0]).toMatchObject({ agent_status: "done", finish_id: 1 });
  t.send();
  h.herdrSays({ ...pane, agent: "codex" });
  expect((await h.snapshot()).panes[0]?.agent_status).toBe("working");
});
