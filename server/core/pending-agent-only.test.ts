import { afterEach, expect, it, mock, spyOn } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as herdr from "../herdr/client.ts";
import * as processStart from "../process-start.ts";
import * as gjcRuntime from "../gjc-runtime.ts";
import * as omoModule from "../omo.ts";
import { connectionData } from "./connections.ts";
import { createPendingDelivery } from "./pending.ts";
import { GROK_QUEUED_MESSAGE, GROK_SEND_UNCONFIRMED_MESSAGE, grokQueuedBehindMessage } from "../../shared/submit-outcome.ts";
import { grokScreen } from "./grok-screen.fake.ts";

afterEach(() => mock.restore());

const TEXT = "> backup.txt\nkeep it";
const PASTE = `\u001b[200~${TEXT}\u001b[201~`;
const COLLAPSED = "• WAITING\n• Queued follow-up inputs\n  ? 2 questions · 8s\n    alt+↑ to answer\n› Ask Codex to do anything\n  gpt-6.1 default · /workspace\n";
type Frame = { type: string; [key: string]: unknown };
type Proc = { pid: number; name: string; argv0?: string; argv?: readonly string[] };

function delivery(foreground: Proc, status: string, afterPaste?: string, agent = "codex") {
  const writes: string[] = [], frames: Frame[] = [], submitted: string[] = [];
  let screen = "› Ask Codex to do anything\n";
  const front = { now: foreground, next: [] as Proc[] };
  const count = { reads: 0, atPaste: -1, atEnter: -1 };
  spyOn(herdr, "paneProcessInfo").mockImplementation(async () => {
    count.reads++;
    const shown = front.next.shift() ?? front.now;
    return { pane_id: "p", shell_pid: 41000, foreground_processes: [{ argv: [shown.name], ...shown }] } as Awaited<ReturnType<typeof herdr.paneProcessInfo>>;
  });
  spyOn(processStart, "processStartedAtAsync").mockResolvedValue(1000);
  spyOn(herdr, "paneRead").mockImplementation(async () => { const text = screen; hooks.read?.(); return { text } as Awaited<ReturnType<typeof herdr.paneRead>>; });
  const hooks: { paste?: () => void; keys?: () => void; read?: () => void; submitText?: () => void } = {};
  spyOn(herdr, "paneSendText").mockImplementation(async (_pane, text) => { if (count.atPaste < 0) count.atPaste = count.reads; writes.push(text); hooks.paste?.(); if (afterPaste !== undefined) screen = afterPaste; });
  spyOn(herdr, "paneSendKeys").mockImplementation(async (_pane, keys) => { if (count.atEnter < 0) count.atEnter = count.reads; writes.push(keys.join(",")); hooks.keys?.(); });
  const owner = { data: connectionData({ deviceId: undefined, readOnly: false }), getBufferedAmount: () => 0, send: (value: string) => { frames.push(JSON.parse(value) as Frame); return 1; } };
  owner.data.attached.set("p", { keepSize: false });
  const pane = { pane_id: "p", terminal_id: "p", workspace_id: "w", tab_id: "t", agent, agent_status: status, focused: false, revision: 0 };
  const facts = { attached: true, origin: true, sameAttachment: true, samePty: true, sameClaim: true, claimed: true, member: true, ready: true, held: false, currentHeld: false, mirror: false, cols: 80 };
  let tail: Promise<unknown> = Promise.resolve();
  const serialize = <T,>(_pane: string, run: () => T | Promise<T>): Promise<T> => { const next = tail.catch(() => {}).then(run); tail = next; return next; };
  const pending = createPendingDelivery({
    options: { submitDelayMs: 0 }, clients: new Set([owner]), attachments: new Map(), sight: (() => ({ facts: () => facts, write: () => {} })), serialize,
    lastTyped: new Map(), submitText: async (_pane: string, text: string) => { submitted.push(text); hooks.submitText?.(); }, authorizeSocket: () => {},
    clientSnapshot: async () => ({ panes: [pane] }), omo: { sessionOf: () => null }, SUBMIT_DEADLINE_MS: 1000, SUBMIT_DELAY_MS: 0, TYPED_SETTLE_MS: 0,
  } as unknown as Parameters<typeof createPendingDelivery>[0]);
  const submit = (id: number, mode: "immediate" | "queue" | "hold", text = TEXT, extra: Record<string, unknown> = {}) => pending.pendingFrames.submit(owner as never,
    { type: "submit", id, pane_id: "p", text, payload: mode === "immediate" ? "> backup.txt\rkeep it" : "unused", delivery: mode, agent_only: true, ...extra } as never);
  const sendNow = (id: number, pendingId: string) => pending.pendingFrames["pending-action"](owner as never, { type: "pending-action", id, pane_id: "p", pending_id: pendingId, action: "steer" } as never);
  const result = (type: string, id: number) => frames.find((frame) => frame.type === type && frame.id === id);
  const heldId = () => (result("submit-result", 1) as unknown as { pending: { id: string } }).pending.id;
  const holdAndSteer = async () => { await submit(1, "hold"); await sendNow(2, heldId()); };
  const setStatus = (next: string) => { pane.agent_status = next; pending.pending.status("p", next as never); pending.drainPending("p"); };
  return { writes, submitted, submit, sendNow, heldId, holdAndSteer, result, front, count, setStatus, hooks, pane, frames, screen: (text: string) => { screen = text; }, settled: () => tail };
}

type StandInGrok = { output: string[]; card: boolean; prompt: string; queue: string[]; sent: string[] };
function grokStandIn(d: ReturnType<typeof delivery>, options: { queued?: readonly string[]; output?: readonly string[]; minimal?: boolean; onQueued?: (state: StandInGrok) => void } = {}) {
  const state: StandInGrok = { output: [...(options.output ?? ["word1 word2 word3"])], card: false, prompt: "", queue: [...(options.queued ?? [])], sent: [] };
  const working = () => options.minimal === true || d.pane.agent_status === "working";
  let queuedOnce = false;
  const draw = () => d.screen(grokScreen({ ...state, status: working() ? "working" : d.pane.agent_status, minimal: options.minimal === true }));
  d.hooks.paste = () => { state.prompt = TEXT; draw(); };
  d.hooks.keys = () => {
    if (state.card) { state.card = false; state.sent.push("<card answered>"); }
    else if (state.prompt !== "") {
      if (working()) state.queue.push(state.prompt); else state.sent.push(state.prompt);
      state.prompt = "";
      if (!queuedOnce) { queuedOnce = true; options.onQueued?.(state); }
    } else {
      const top = state.queue.shift();
      if (top !== undefined) state.sent.push(top);
    }
    draw();
  };
  draw();
  return state;
}

const queueOf = (frames: Frame[]) => (frames.filter((frame) => frame.type === "pending-messages").at(-1)?.messages ?? []) as { text: string; state: string; error?: { code: string } }[];

// #511: herdr can keep naming an agent that has exited; the pane's own shell in front is no agent for a message
// whose `> quote` lines a shell would run as redirects
it.each([41000, 41001].flatMap((pid) => (["immediate", "queue", "hold"] as const).map((kind) => [kind, pid] as const)))(
  "refuses an agent-only %s send while herdr names Codex but bash (pid %d) is in front",
  async (kind, pid) => {
    const d = delivery({ pid, name: "bash" }, "idle");
    await d.submit(1, kind);
    expect(d.result("submit-result", 1)).toMatchObject({ ok: false, code: "agent_not_ready" });
    expect([d.writes, d.submitted]).toEqual([[], []]);
  },
);

it.each([
  ["holds back Enter when Codex's question queue collapses during paste", COLLAPSED, [PASTE], false],
  ["sends paste and Enter to Codex in front (control)", undefined, [PASTE, "Enter"], true],
] as const)("%s", async (_desc, afterPaste, expectedWrites, ok) => {
  const d = delivery({ pid: 41001, name: "codex" }, "idle", afterPaste);
  await d.holdAndSteer();
  expect(d.writes).toEqual([...expectedWrites]);
  expect(d.result("pending-result", 2)).toMatchObject({ ok });
});

it.each([
  { name: "working Grok queues then sends with second Enter", status: "working", writes: [PASTE, "Enter", "Enter"], res: { ok: true }, sent: [TEXT] },
  { name: "idle Grok sends with one Enter", status: "idle", writes: [PASTE, "Enter"], res: { ok: true }, sent: [TEXT] },
  { name: "approval card in place of prompt refuses second Enter", status: "working", opts: { onQueued: (s: StandInGrok) => { s.card = true; } }, writes: [PASTE, "Enter"], res: { ok: false, code: "submit_changed" }, sent: [] },
  { name: "no queued row drawn while working leaves unconfirmed", status: "working", opts: { output: ["#1 > backup.txt (+1 line)"], onQueued: (s: StandInGrok) => { s.sent.push(s.queue.pop()!); } }, writes: [PASTE, "Enter"], res: { ok: false, code: "submit_changed" }, sent: [TEXT] },
  { name: "minimal-mode Grok read as done says queued", status: "done", opts: { minimal: true }, writes: [PASTE, "Enter"], res: { ok: false, code: "submit_changed", message: GROK_QUEUED_MESSAGE }, queue: [TEXT] },
  { name: "prompt holds text typed in terminal refuses second Enter", status: "working", opts: { onQueued: (s: StandInGrok) => { s.prompt = "half-typed note to grok"; } }, writes: [PASTE, "Enter"], res: { ok: false, code: "submit_changed" }, sent: [], prompt: "half-typed note to grok" },
  { name: "queued behind existing rows says so", status: "working", opts: { queued: ["row A", "row B"] }, writes: [PASTE, "Enter"], res: { ok: false, code: "submit_changed", message: grokQueuedBehindMessage(2) }, sent: [], queue: ["row A", "row B", TEXT] },
])("Grok Send now: $name", async ({ status, opts, writes, res, sent, queue, prompt }) => {
  const d = delivery({ pid: 41001, name: "grok" }, status, undefined, "grok");
  const grok = grokStandIn(d, opts);
  await d.holdAndSteer();
  expect(d.writes).toEqual([...writes]);
  expect(d.result("pending-result", 2)).toMatchObject(res);
  if (sent !== undefined) expect(grok.sent).toEqual([...sent]);
  if (queue !== undefined) expect(grok.queue).toEqual([...queue]);
  if (prompt !== undefined) expect(grok.prompt).toBe(prompt);
});

it("presses nothing at Send now into Grok's approval card drawn right after the read the Enter was decided on", async () => {
  const d = delivery({ pid: 41001, name: "grok" }, "working", undefined, "grok");
  const card = readFileSync(join(import.meta.dir, "../../src/lib/fixtures-input-rows/grok-1.0.77/permission-119.txt"), "utf8");
  let reads = 0;
  const grok = grokStandIn(d, { onQueued: () => { d.hooks.read = () => { if (++reads < 2) return; d.hooks.read = undefined; d.screen(card); }; } });
  await d.holdAndSteer();
  expect(d.writes).toEqual([PASTE, "Enter"]);
  expect(grok.queue).toEqual([TEXT]);
  expect(d.result("pending-result", 2)).toMatchObject({ ok: false, code: "submit_changed", message: GROK_SEND_UNCONFIRMED_MESSAGE });
});

it("sends Send now with one more Enter when another client started Grok's turn after the read before its Enter", async () => {
  const d = delivery({ pid: 41001, name: "grok" }, "idle", undefined, "grok");
  const grok = grokStandIn(d);
  const keys = d.hooks.keys!;
  d.hooks.keys = () => { d.pane.agent_status = "working"; d.hooks.keys = keys; keys(); };
  await d.holdAndSteer();
  expect(d.writes).toEqual([PASTE, "Enter", "Enter"]);
  expect(grok.sent).toEqual([TEXT]);
  expect(d.result("pending-result", 2)).toMatchObject({ ok: true });
});

it("reports a working Grok's Send now as unconfirmed when the read after its queue Enter fails", async () => {
  const d = delivery({ pid: 41001, name: "grok" }, "working", undefined, "grok");
  d.hooks.keys = () => { d.pane.agent_status = "blocked"; };
  await d.holdAndSteer();
  expect(d.writes).toEqual([PASTE, "Enter"]);
  expect(d.result("pending-result", 2)).toMatchObject({ ok: false, code: "submit_changed" });
  expect(JSON.stringify(d.result("pending-result", 2))).not.toContain("input line");
});

it("types nothing for a second Send now of a row a working Grok kept in its queue", async () => {
  const d = delivery({ pid: 41001, name: "grok" }, "working", undefined, "grok");
  const grok = grokStandIn(d, { queued: ["row A"] });
  await d.holdAndSteer();
  await d.sendNow(3, d.heldId());
  expect(d.writes).toEqual([PASTE, "Enter"]);
  expect(grok.queue).toEqual(["row A", TEXT]);
  expect(d.result("pending-result", 3)).toMatchObject({ ok: false, code: "pending_uncertain" });
});

it("types nothing for a second Send now of a saved copy a working Grok kept in its queue", async () => {
  const d = delivery({ pid: 41001, name: "grok" }, "working", undefined, "grok");
  d.hooks.submitText = () => { throw new herdr.HerdrError("submit_changed", grokQueuedBehindMessage(1)); };
  await d.submit(1, "immediate", undefined, { resend_id: "copy-1", resend_generation: 0 });
  await d.submit(2, "immediate", undefined, { resend_id: "copy-1", resend_generation: 0 });
  expect(d.submitted).toHaveLength(1);
  expect(d.result("submit-result", 1)).toMatchObject({ ok: false, code: "submit_changed", message: grokQueuedBehindMessage(1) });
  expect(d.result("submit-result", 2)).toMatchObject({ ok: false, code: "pending_uncertain" });
});

it.each([
  ["bash", 41000, undefined],
  ["python3", 41001, "agent_not_ready"],
] as const)("refuses Send now once Codex exec'd %s at the same PID", async (name, pid, code) => {
  const d = delivery({ pid, name: "codex" }, "idle");
  await d.submit(1, "hold");
  d.front.now = { pid, name };
  await d.sendNow(2, d.heldId());
  expect(d.result("pending-result", 2)).toMatchObject(code ? { ok: false, code } : { ok: false });
  expect(d.writes).toEqual([]);
});

it("judges the process by the last read: a shell that replaced Codex between two reads is no agent", async () => {
  const d = delivery({ pid: 41000, name: "bash" }, "idle");
  d.front.next = [{ pid: 41000, name: "codex" }];
  await d.submit(1, "hold");
  expect(d.result("submit-result", 1)).toMatchObject({ ok: false, code: "agent_not_ready" });
  expect(d.writes).toEqual([]);
});

// Windows names no foreground program, so which one takes the pane's input cannot be told: comments are refused there
it("refuses an agent-only message on Windows, even with Codex running under the pane's shell", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
  spyOn(gjcRuntime, "recentProcessTable").mockResolvedValue([
    { pid: 41000, parent: 1, path: "C:\\Windows\\pwsh.exe", commandLine: "pwsh.exe" },
    { pid: 41002, parent: 41000, path: "C:\\tools\\codex.exe", commandLine: "codex.exe" },
  ]);
  try {
    const d = delivery({ pid: 41000, name: "pwsh.exe" }, "idle");
    for (const [id, kind] of [[1, "hold"], [2, "immediate"]] as const) {
      await d.submit(id, kind);
      expect(d.result("submit-result", id)).toMatchObject({ ok: false, code: "agent_not_ready" });
    }
    expect([d.writes, d.submitted]).toEqual([[], []]);
    mock.restore();
    const own = delivery({ pid: 41000, name: "codex.exe" }, "idle");
    await own.submit(3, "hold");
    expect(own.result("submit-result", 3)).toMatchObject({ ok: false, code: "agent_not_ready" });
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});

it.each([
  ["Claude's native build titled by version", { pid: 41000, name: "2.1.302", argv0: "Claude", argv: ["Claude"] }, "claude", true],
  ["Pi run from its npm entry", { pid: 41001, name: "node", argv: ["node", "/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"] }, "pi", true],
  ["OmO holder record replaced by a shell", { pid: 41000, name: "bash" }, "omo", false],
] as const)("agent identity check: %s", async (_desc, proc, agent, ok) => {
  if (agent === "omo") spyOn(omoModule, "heldOmoProcess").mockResolvedValue({ pid: 41000, started: 1000 } as Awaited<ReturnType<typeof omoModule.heldOmoProcess>>);
  const d = delivery(proc, "idle", undefined, agent);
  await d.submit(1, "hold");
  expect(d.result("submit-result", 1)).toMatchObject(ok ? { ok: true } : { ok: false, code: "agent_not_ready" });
});

async function replacedAt(stage: "paste" | "enter", after: Proc, from: number) {
  const control = delivery({ pid: 41001, name: "codex" }, "idle");
  await control.submit(1, "hold");
  const start = control.count.reads;
  await control.sendNow(2, control.heldId());
  const reads = (stage === "paste" ? control.count.atPaste : control.count.atEnter) - start;
  mock.restore();
  const d = delivery({ pid: 41001, name: "codex" }, "idle");
  await d.submit(1, "hold");
  d.front.next = Array.from({ length: reads - from }, () => ({ pid: 41001, name: "codex" }));
  d.front.now = after;
  await d.sendNow(2, d.heldId());
  return { writes: d.writes, answer: d.result("pending-result", 2) };
}

it("types nothing when the last read before the paste finds a shell exec'd at Codex's PID", async () => {
  const { writes, answer } = await replacedAt("paste", { pid: 41001, name: "bash" }, 1);
  expect(writes).toEqual([]);
  expect(answer).toMatchObject({ ok: false });
});

it.each([
  ["bash", 1],
  ["python3", 3],
  ["ash", 1],
  ["python3", 1],
  ["some-tool", 1],
] as const)("holds back the Enter when %s is at Codex's PID (from=%d)", async (name, from) => {
  const { writes, answer } = await replacedAt("enter", { pid: 41001, name }, from);
  expect(writes).toEqual([PASTE]);
  expect(answer).toMatchObject({ ok: false, code: "pasted_not_sent" });
});

it("never pastes a queued agent-only message again once an approval refused its Enter after the paste", async () => {
  const d = delivery({ pid: 41001, name: "codex" }, "working");
  await d.submit(1, "queue");
  d.hooks.paste = () => { d.pane.agent_status = "blocked"; };
  d.setStatus("idle");
  for (let turn = 0; turn < 8; turn++) { await d.settled(); await new Promise(setImmediate); }
  expect(d.writes).toEqual([PASTE]);
  d.hooks.paste = undefined;
  d.setStatus("working");
  d.setStatus("idle");
  for (let turn = 0; turn < 8; turn++) { await d.settled(); await new Promise(setImmediate); }
  expect(d.writes).toEqual([PASTE]);
});

it("sends no later queued message while an earlier one's paste was left in the input line", async () => {
  const d = delivery({ pid: 41001, name: "codex" }, "working");
  await d.submit(1, "queue");
  await d.submit(2, "queue", "> second\nnext");
  d.hooks.paste = () => { d.pane.agent_status = "blocked"; };
  d.setStatus("idle");
  for (let turn = 0; turn < 8; turn++) { await d.settled(); await new Promise(setImmediate); }
  d.hooks.paste = undefined;
  d.setStatus("working");
  d.setStatus("idle");
  for (let turn = 0; turn < 8; turn++) { await d.settled(); await new Promise(setImmediate); }
  expect(d.writes).toEqual([PASTE]);
  expect(queueOf(d.frames).map((message) => [message.state, message.error?.code ?? null])).toEqual([["uncertain", "pasted_not_sent"], ["held", "pending_held"]]);
});

it("reports a paste left behind when the agent starts working before its Enter", async () => {
  const d = delivery({ pid: 41001, name: "codex" }, "working");
  await d.submit(1, "queue");
  d.hooks.paste = () => { d.pane.agent_status = "working"; };
  d.setStatus("idle");
  for (let turn = 0; turn < 8; turn++) { await d.settled(); await new Promise(setImmediate); }
  expect(d.writes).toEqual([PASTE]);
  expect(queueOf(d.frames).map((message) => [message.state, message.error?.code ?? null])).toEqual([["uncertain", "pasted_not_sent"]]);
});
