import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { FAP_CONTRACT, FAP_FACE, type HarnessToolSetting } from "../../shared/harness-tool.ts";
import type { PaneInfo } from "../../shared/herdr-api.generated.ts";
import type { PaneModelState } from "../../shared/pane-model.ts";
import type { Terminal } from "../herdr-core/hc-api.generated.ts";
import { AcpChildren } from "../acp/children.ts";
import { AgentDetector } from "../agent-catalog-detect.ts";
import { lineCall } from "../line-call.ts";
import { tempTracker, withTempDir } from "../server-test-helpers.ts";
import { LineStream } from "./connections.ts";
import { handleSessionResumeRequest } from "../session-history-routes.ts";
import { handleWorkspaceRequest } from "../workspace-routes.ts";
import * as herdr from "../herdr/client.ts";
import { useAgentToolHub } from "./launch.ts";
import type { FapCore } from "./drivers/core.ts";
import type { ModelControl } from "./drivers/driver.ts";
import { callProblem, faceCall, faceEvents, type FacePort, watchCommand } from "./fap-face.ts";
import { AgentToolHub } from "./hub.ts";

const dirs = tempTracker("fap-face-");
const err = (code: string, details?: object) => ({ kind: "error", error: { code, ...(details ? { details } : {}) } });
const stubPort = (exec: FacePort["exec"], extra: Partial<FacePort> = {}): FacePort => ({
  exec, resolve: (t) => t, child: () => null, named: () => null, rename: () => null, files: () => null, epoch: () => "e1", ...extra,
});
const makeTerminal = (address: string, labels: Record<string, string>): Partial<Terminal> =>
  ({ address, labels, reported: true, status: { state: "idle" }, turn: 0, finished_ms: null });

it.skipIf(process.platform === "win32")("names a watch command that runs the ovis OVIS_CLI names where the shell's PATH has none", () =>
  withTempDir("ovis watch ", async (folder) => {
    writeFileSync(join(folder, "ovis"), "#!/bin/sh\nprintf '%s\\n' \"$@\"\n", { mode: 0o755 });
    const run = Bun.spawn(["/bin/sh", "-c", watchCommand("t1", "u'1")], { env: { PATH: "/usr/bin:/bin", OVIS_CLI: join(folder, "ovis") }, stdout: "pipe", stderr: "pipe" });
    expect([await new Response(run.stdout).text(), await run.exited]).toEqual([["agent", "call", "events", "--params", JSON.stringify({ thread: "t1", until_idle: true, from_turn: "u'1" }), ""].join("\n"), 0]);
  }));

it("accepts one message body and reports malformed content separately from unknown arguments", () => {
  const content = [{ type: "text", text: "hi" }];
  expect(callProblem("thread_send", { thread: "t1", content })).toBeNull();
  expect(callProblem("thread_create", { harness: "claude", content })).toBeNull();
  expect(callProblem("thread_create", { harness: "claude", requests: "wait" })).toBeNull();
  for (const args of [{ prompt: "hi", content }, { content: [] }]) {
    expect(callProblem("thread_create", { harness: "claude", ...args })).toMatchObject({ error: { code: "invalid_arguments" } });
  }
  for (const block of [{ type: "text" }, { type: "image", mime_type: "image/png", data: "not base64" },
    { type: "resource", resource: { uri: "file:///a", text: "t", blob: "eA==" } }, { type: "text", text: "t", annotations: { priority: 2 } }]) {
    expect(callProblem("thread_send", { thread: "t1", content: [block] })).toMatchObject({ error: { code: "invalid_arguments", details: { index: 0 } } });
  }
  expect(callProblem("thread_send", { thread: "t1", content, message: "hi" })).toMatchObject({ error: { code: "invalid_arguments" } });
  expect(callProblem("thread_send", { thread: "t1", colour: "red" })).toMatchObject({ error: { code: "invalid_arguments", details: { unknown: ["colour"] } } });
});

it("bounds decoded blocks, total content and the joined UTF-8 text independently", () => {
  const limit = 5 * 1024 * 1024;
  const image = (n: number) => ({ type: "image", mime_type: "image/png", data: Buffer.alloc(n).toString("base64") });
  const check = (content: object[]) => callProblem("thread_send", { thread: "t1", content });
  const mediaLimit = limit - Buffer.byteLength("image/png");
  expect(check([image(mediaLimit + 1)])).toMatchObject({ error: { code: "message_too_large", details: { index: 0, type: "image", bytes: limit + 1, limit } } });
  const blocks = Array.from({ length: 4 }, () => image(mediaLimit));
  expect(check(blocks)).toBeNull();
  expect(check([...blocks, { type: "text", text: "a" }])).toMatchObject({ error: { code: "message_too_large", details: { bytes: limit * 4 + 1, limit: limit * 4 } } });
  const uri = { type: "resource_link", uri: "file:///a", name: "a" };
  expect(check([{ type: "text", text: "é".repeat(16_378) }, uri])).toBeNull();
  expect(check([{ type: "text", text: "é".repeat(16_379) }, uri])).toMatchObject({ error: { code: "message_too_large", details: { bytes: 32_769, limit: 32_768 } } });
});

let dir: string, hub: AgentToolHub, token: string, runId: string, setting: HarnessToolSetting, offered: PaneModelState, now: number;
const terminals = new Map<string, Partial<Terminal>>();
let resumePanes: PaneInfo[];
const reported = (pane_id: string, agent: string, value: string): PaneInfo => ({
  pane_id, terminal_id: pane_id, revision: 1, tab_id: "tab1", workspace_id: "w1", focused: false, agent, agent_status: "idle",
  agent_session: { agent, kind: "id", source: "herdr", value },
});
const sent: string[] = [];
let onSend: (() => void) | null = null, makeHub: () => AgentToolHub;
const core: FapCore = {
  run: async (spec) => { const t = makeTerminal(`t${20 + terminals.size}`, spec.labels ?? {}); terminals.set(t.address!, t); return t as Terminal; },
  get: async (address) => (terminals.get(address) as Terminal | undefined) ?? null,
  send: async (_t, text) => { sent.push(text); onSend?.(); onSend = null; return { turn: 0, status: "idle", started: true }; },
  interrupt: async () => { throw new Error("not in this test"); },
  kill: async (address) => { const t = terminals.get(address); if (t) terminals.set(address, { ...t, finished_ms: 1 }); },
  events: () => () => {},
};
const control: ModelControl = {
  read: async () => offered,
  change: async (c) => { offered = { ...offered, current: { ...offered.current, ...("model" in c ? { model: c.model } : { effort: c.effort }) } }; },
};

beforeEach(() => {
  dir = dirs.make();
  now = Date.now();
  setting = { level: "start", depth: 1, harnesses: ["omo"] };
  offered = { via: "omo", models: [{ id: "anthropic/claude-haiku-4-5", label: "Haiku" }], efforts: [{ id: "low", label: "low" }, { id: "high", label: "high" }], current: { model: "anthropic/claude-haiku-4-5", effort: "low" } };
  sent.length = 0; terminals.clear(); resumePanes = [];
  terminals.set("t1", makeTerminal("t1", { "herdr.space": "w1", "herdr.tab": "tab1" }));
  terminals.set("t5", makeTerminal("t5", { "ovis.fap": "c5" }));
  const acp = new AcpChildren(join(dir, "acp"));
  acp.versionOutput = async (executable) => (executable === "/bin/claude" ? "2.1.330 (Claude Code)" : "omo 5.1.86 (engine: senpi 2026.11.23)");
  const which = (binary: string) => (["omo", "claude", "codex"].includes(binary) ? `/bin/${binary}` : null);
  const detector = new AgentDetector({ locate: async (binary) => which(binary), home: dir,
    run: async () => ({ stdout: "5.1.86", stderr: "", exitCode: 0, timedOut: false }) });
  const make = (makeHub = () => new AgentToolHub({ dir, setting: () => setting, acp, core, which, detector, resolve: () => null, now: () => now,
    servers: { codex: { launch: () => null, rebind: () => {}, forget: () => {}, serving: () => false, lastEnd: () => null, startTurn: async () => "unsent" } },
    conversation: async () => [], modelControl: async (p) => (p === "t5" ? control : null), resumePanes: async () => resumePanes }));
  const seed = make(), key = seed.runs.reserve();
  key.bind({ self: "t1", root: key.id, started_by: null, depth: 0, harness: "fixture" });
  token = readFileSync(key.tokenFile, "utf8"); runId = key.id;
  seed.close();
  writeFileSync(join(dir, "children.json"), JSON.stringify([
    { id: "c5", terminal: "t5", harness: "omo", parent: "t1", starter: runId, run: "r5", created: Date.now(), held: false, drive: "terminal", turns: [] },
    { id: "c6", terminal: "t6", harness: "omo", parent: "t9", starter: "someone-else", run: "r6", created: Date.now(), held: false, drive: "terminal", turns: [] },
  ]));
  hub = make(); hub.listen();
});
afterEach(() => { hub.close(); dirs.cleanup(); });
const face = (verb: string, args: object = {}, caller = token) => lineCall(hub.address, { contract: FAP_FACE, id: 1, token: caller, verb, args }, 5000) as Promise<Record<string, any>>;

describe("the calls", () => {
  it("lists content support, refuses unsupported blocks before launch or typing, and preserves joined text", async () => {
    const listed = await face("harnesses");
    expect(listed.harnesses).toContainEqual(expect.objectContaining({ id: "omo", capabilities: expect.objectContaining({ content: [], ovis_requests: { policy: "wait", parent_questions: false } }) }));
    expect(listed.harnesses).toContainEqual(expect.objectContaining({ id: "claude", capabilities: expect.objectContaining({ content: ["image"] }) }));
    const content = [{ type: "text", text: "look" }, { type: "image", mime_type: "image/png", data: Buffer.alloc(100_000).toString("base64") }];
    const error = { kind: "error", error: { code: "unsupported", details: { harness: "omo", kind: "content", wanted: "image", supported: ["text", "resource_link"], reason: "content_unsupported" } } };
    const before = terminals.size;
    expect(await face("thread_create", { harness: "omo", cwd: dir, wire: "terminal", content })).toMatchObject(error);
    expect(await face("thread_send", { thread: "t5", content })).toMatchObject(error);
    expect(terminals.size).toBe(before);
    expect(sent).toEqual([]);
    const joined = [{ type: "text", text: "look" }, { type: "resource_link", name: "a", uri: "file:///a" }];
    expect(await face("thread_send", { thread: "t5", content: joined })).toMatchObject({ kind: "error", error: { details: { reason: "multiline_unsupported" } } });
    expect(sent).toEqual([]);
    const made = await face("thread_create", { harness: "omo", wire: "terminal", cwd: dir, content: joined, idempotency_key: "blocks" });
    expect(made).toMatchObject({ kind: "ok", prompt: { ovis: { duplicate: false } } });
    expect(await face("thread_create", { harness: "omo", wire: "terminal", cwd: dir, content: joined, idempotency_key: "blocks" }))
      .toMatchObject({ kind: "ok", prompt: { turn_id: made.prompt.turn_id, ovis: { duplicate: true } } });
    expect(sent).toEqual(["look\n\nfile:///a"]);
  });
  it("uses wait as its request policy and never starts a thread with a fallback", async () => {
    const args = { harness: "omo", wire: "terminal", cwd: dir };
    for (const requests of ["preset", { answer_ms: 1000 }]) {
      expect(await face("thread_create", { ...args, requests })).toMatchObject({ kind: "error", error: { code: "unsupported", details: { param: "requests" } } });
    }
    expect(terminals.size).toBe(2);
    expect(await face("thread_create", { ...args, requests: "wait" })).toMatchObject({ kind: "ok", thread: { requests: "wait" } });
  });
  it("does not answer terminal permission cards or give devices a new way to answer", async () => {
    terminals.set("t5", { ...terminals.get("t5")!, status: { state: "blocked", kind: "permission" } });
    const args = { thread: "t5", request_id: "card-id", option_id: "0", all_scope: true };
    expect(await face("request_answer", args)).toMatchObject({ error: { code: "scope_denied", details: { reason: "preset_ceiling", ovis_code: "waiting_human" } } });
    expect(await face("request_answer", { ...args, thread: "t6" })).toMatchObject({ error: { code: "scope_denied", details: { ovis_code: "not_owner" } } });
    for (const role of ["watch", "drive"] as const) {
      const device = (verb: string, params: object) => hub.device({ contract: FAP_FACE, verb, args: params }, { id: "phone", role }, new AbortController().signal);
      expect(await device("scope", {})).not.toMatchObject({ calls: expect.arrayContaining(["request_answer"]) });
      expect(await device("request_answer", args)).toMatchObject({ error: { code: role === "watch" ? "scope_denied" : "approval_unavailable" } });
    }
    expect(sent).toEqual([]);
  });
  it("lists the spec's calls for what the run may do, and still answers fap/1 in its own envelope", async () => {
    expect(await face("scope")).toEqual({ kind: "ok", calls: ["harnesses", "devices", "thread_list", "thread_read", "sessions", "thread_create", "thread_send", "thread_rename", "request_answer",
      "thread_interrupt", "thread_close", "models", "thread_set_model", "thread_set_reasoning"], stream: ["events"] });
    expect(await lineCall(hub.address, { contract: FAP_CONTRACT, id: 1, token, verb: "scope", args: {} }, 5000)).toMatchObject({ contract: "fap/1", kind: "scope" });
  });

  it("answers every refusal as the spec's error, with what to do next and Ovis's own code", async () => {
    expect(await face("thread_send", { thread: "t6", message: "x" })).toEqual({ kind: "error", error: { code: "scope_denied", message: "Not your child.", next_action: "Address a thread you created (thread_list).", details: { ovis_code: "not_owner" } } });
    for (const [verb, args, expected] of [
      ["thread_close", { thread: "t9" }, err("not_found", { ovis_code: "unknown_session" })],
      ["thread_send", { thread: "t5" }, err("invalid_arguments")],
      ["thread_send", { thread: "t5", message: "x", nope: 1 }, err("invalid_arguments", { unknown: ["nope"], accepted: expect.arrayContaining(["thread", "message", "delivery", "idempotency_key"]) })],
      ["thread_retract", { thread: "t5", turn_id: "c5.q1" }, err("unsupported", { op: "thread_retract" })],
      ["thread_send", { thread: "t6", message: "x", delivery: null }, err("scope_denied", { ovis_code: "not_owner" })],
      ["thread_send", { thread: "t5", message: "x".repeat(32_769) }, err("message_too_large")],
      ["thread_send", { thread: "t5", message: "x", expected_turn_id: "c5.1" }, err("unsupported")],
      ["thread_send", { thread: "t5", message: "x", delivery: "steer" }, err("unsupported", { ovis_code: "unsupported" })],
      ["thread_create", { harness: "omo", prompt: "start", permission_preset: "auto" }, err("scope_denied", { ovis_code: "not_granted" })],
    ] as [string, object, object][]) expect(await face(verb, args)).toMatchObject(expected);
    const device = (verb: string, args: object) => hub.device({ contract: FAP_FACE, verb, args }, { id: "phone", role: "drive" }, new AbortController().signal);
    expect(await device("fleet", {})).toMatchObject(err("unsupported", { op: "fleet" }));
    expect(await device("devices", { wrong: 1 })).toMatchObject(err("invalid_arguments", { unknown: ["wrong"], accepted: [] }));
    setting = { ...setting, level: "off" }; hub.settingsChanged();
    expect(await face("thread_list")).toMatchObject(err("scope_denied", { ovis_code: "tools_off" }));
  });

  it("creates a thread whose prompt receipt wakes the caller, names it, and addresses it by that name", async () => {
    const made = await face("thread_create", { harness: "omo", wire: "terminal", cwd: dir, prompt: "Reply with exactly: pong", name: "pinger", idempotency_key: "k1" });
    expect(made).toMatchObject({ kind: "ok", thread: { name: "pinger", harness: "omo", permission_preset: "read-only", ovis: { session: { harness: "omo", drive: "terminal" } } } });
    const thread = made.thread.thread as string;
    expect(made.prompt).toMatchObject({ thread, delivery: "new_turn", ovis: { key: "k1", duplicate: false }, watch_command: watchCommand(thread, made.prompt.turn_id) });
    expect(made.prompt.result_path).toStartWith(join(dir, "fap", thread));
    expect(sent).toEqual(["Reply with exactly: pong"]);
    expect(await face("thread_create", { harness: "omo", wire: "terminal", cwd: dir, prompt: "start", name: "pinger" })).toMatchObject(err("name_conflict"));
    expect(await face("thread_rename", { thread: "pinger", name: "ponger" })).toEqual({ kind: "ok", thread, name: "ponger" });
    expect(await face("thread_rename", { thread: "t5", name: "ponger" })).toMatchObject(err("name_conflict"));
    expect(await face("thread_rename", { thread: "t6", name: "mine" })).toMatchObject(err("scope_denied"));
    expect(await face("thread_close", { thread: "ponger" })).toMatchObject({ kind: "ok", thread, closed: false, reason: "turn_running" });
    expect(await face("thread_close", { thread: "ponger", force: true })).toMatchObject({ kind: "ok", thread, closed: true, reason: "closed" });
    expect(existsSync(join(dir, "fap", thread))).toBe(false);
  });

  it("names only a thread the run may still drive, never with a session's address, and finds it again under the same key", async () => {
    const args = { harness: "omo", wire: "terminal", cwd: dir, prompt: "start", name: "pinger", idempotency_key: "k2" };
    const made = await face("thread_create", args);
    expect(made).toMatchObject({ kind: "ok", thread: { name: "pinger" } });
    expect(await face("thread_create", args)).toMatchObject({ kind: "ok", thread: { thread: made.thread.thread, name: "pinger" }, prompt: { ovis: { duplicate: true } } });
    const child: string = made.thread.thread;
    terminals.set(child, { ...terminals.get(child), turn: 1, status: { state: "done" } });
    await face("thread_read", { thread: child, what: "state" });
    now += 15_001;
    expect(await face("thread_read", { thread: child, what: "state" })).toMatchObject({ kind: "ok", ovis: { state: { state: "done" } } });
    expect(await face("thread_rename", { thread: "t5", name: "t6" })).toMatchObject(err("name_conflict"));
    setting = { ...setting, level: "view" }; hub.settingsChanged();
    expect(await face("thread_rename", { thread: "t5", name: "quiet" })).toMatchObject(err("scope_denied"));
    expect(await face("thread_close", { thread: "pinger" })).toMatchObject({ kind: "ok", thread: made.thread.thread, closed: true });
  });

  it("sets an asked model before the first prompt goes, and says when the agent offered none", async () => {
    const made = await face("thread_create", { harness: "omo", wire: "terminal", cwd: dir, content: [{ type: "text", text: "after the model" }], model: "made-up" });
    expect(made).toMatchObject({ kind: "ok", prompt: { delivery: "new_turn" } });
    expect([made.warning.includes("its model was not set"), sent]).toEqual([true, ["after the model"]]);
  });

  it("queues a send to a terminal child that is working, and sends it once the child comes to rest", async () => {
    terminals.set("t5", { ...terminals.get("t5")!, status: { state: "working" } });
    const blocks = { thread: "t5", content: [{ type: "text", text: "no partial send" }], delivery: "follow_up", idempotency_key: "blocks" };
    expect(await face("thread_send", blocks)).toMatchObject(err("unsupported", { reason: "content_queue_unsupported" }));
    const args = { thread: "t5", message: "when you are done", delivery: "follow_up", idempotency_key: "queued" };
    const queued = await face("thread_send", args);
    expect(queued).toMatchObject({ kind: "ok", delivery: "follow_up", turn_id: "c5.q1" });
    expect(await face("thread_send", args)).toMatchObject({ kind: "ok", turn_id: "c5.q1", ovis: { duplicate: true } });
    expect(sent).toEqual([]);
    expect(await lineCall(hub.address, { contract: FAP_CONTRACT, id: 1, token, verb: "send", args: { session: "t5", task: "legacy" } }, 5000)).toMatchObject({ error: { code: "busy" } });
    const went = new Promise<void>((done) => { onSend = done; });
    terminals.set("t5", { ...terminals.get("t5")!, status: { state: "idle" } });
    hub.events.emit({ session: "t5", type: "state", state: { state: "idle", turn: 0 } });
    await went;
    expect(sent).toEqual(["when you are done"]);
    expect(await face("thread_send", { ...blocks, idempotency_key: "queued", content: [{ type: "text", text: args.message }] }))
      .toMatchObject({ kind: "error", error: { code: "invalid_arguments", details: { ovis_code: "bad_request" } } });
    expect(sent).toEqual(["when you are done"]);
  });

  it("keeps queued messages over a restart: one whose send was under way is refused, never sent again, and the rest go", async () => {
    hub.close();
    const rows = JSON.parse(readFileSync(join(dir, "children.json"), "utf8"));
    rows[0].queue = [{ id: "c5.q1", task: "maybe went", key: null, at: 1, started: null, sending: true }, { id: "c5.q2", task: "still waits", key: null, at: 2, started: null }];
    rows[0].queue_seq = 2;
    writeFileSync(join(dir, "children.json"), JSON.stringify(rows));
    const went = new Promise<void>((done) => { onSend = done; });
    hub = makeHub(); hub.listen();
    await went;
    expect(sent).toEqual(["still waits"]);
    expect(JSON.parse(readFileSync(join(dir, "fap", "t5", "turns", "c5.q1", "result.json"), "utf8"))).toMatchObject({ turn_id: "c5.q1", status: "error", ovis: { stop_reason: "refused" } });
  });

  it("switches a child's model and reasoning level to ones its agent offers, and says which it does not", async () => {
    expect(await face("thread_set_model", { thread: "t5", model: "claude-haiku-4-5", provider: "anthropic" })).toMatchObject({ kind: "ok", thread: "t5", model: "anthropic/claude-haiku-4-5" });
    expect(await face("thread_set_model", { thread: "t5", model: "made-up" })).toMatchObject(err("model_not_found"));
    expect(await face("thread_set_reasoning", { thread: "t5", level: "high" })).toMatchObject({ kind: "ok", reasoning: "high", ovis: { current: { effort: "high" } } });
    expect(await face("thread_set_reasoning", { thread: "t5", level: "max" })).toMatchObject(err("thinking_level_unsupported"));
  });

  it("lists a harness's models as the caller's running child of it offers them, and says when it runs none", async () => {
    expect(await face("models", { harness: "omo" })).toEqual({ kind: "ok", harness: "omo", default: "anthropic/claude-haiku-4-5", models: [{ id: "anthropic/claude-haiku-4-5", label: "Haiku" }], ovis: { from_thread: "t5", via: "omo" } });
    expect(await face("models", { harness: "claude" })).toMatchObject(err("unsupported", { reason: "models_unlisted", harness: "claude" }));
    offered = { ...offered, models: [] };
    expect(await face("models", { harness: "omo" })).toMatchObject({ kind: "ok", models: [] });
  });

  it("forks only the caller's own thread of the same harness, once its agent told a session", async () => {
    expect(await face("thread_create", { harness: "omo", cwd: dir, prompt: "start", fork_from: "t6" })).toMatchObject(err("not_found", { ovis_code: "unknown_session" }));
    expect(await face("thread_create", { harness: "omo", wire: "terminal", cwd: dir, prompt: "start", fork_from: "t5" })).toMatchObject(err("unsupported"));
    hub.personTyped("t5");
    expect(await face("thread_create", { harness: "omo", wire: "terminal", cwd: dir, prompt: "start", fork_from: "t5" })).toMatchObject(err("scope_denied", { ovis_code: "taken_over" }));
    terminals.set("t5", { ...terminals.get("t5")!, status: { state: "working" } });
    expect(await face("thread_close", { thread: "t5" })).toMatchObject(err("scope_denied", { ovis_code: "taken_over" }));
    expect(sent).toEqual([]);
  });
  it("refuses session adoption with a fork, another device or a nonterminal wire", async () => {
    const resume = { harness: "omo", session: "session-12345678" };
    expect(await face("thread_create", { ...resume, fork_from: "t5" })).toMatchObject(err("invalid_arguments"));
    expect(await face("thread_create", { ...resume, device: "lab" })).toMatchObject(err("unsupported"));
    expect(await face("thread_create", { ...resume, wire: "acp" })).toMatchObject(err("unsupported"));
    expect(await face("thread_create", { ...resume, session: "--latest" })).toMatchObject(err("invalid_arguments"));
    expect(await face("thread_create", resume)).toMatchObject(err("scope_denied", { ovis_code: "not_owner" }));
    expect(await face("sessions", { harness: "pi" })).toMatchObject(err("unsupported", { op: "sessions" }));
    expect(await hub.device({ contract: FAP_FACE, verb: "thread_create", args: resume }, { id: "phone", role: "drive" }, new AbortController().signal))
      .toMatchObject(err("unsupported"));
    expect(terminals.size).toBe(2);
  });

  it("lists closed children after a hub restart, only for the exact run that closed them", async () => {
    const sessions = ["session-12345678", "session-87654321"];
    for (const session of sessions) {
      const made = await face("thread_create", { harness: "omo", cwd: dir });
      expect(made).toMatchObject({ kind: "ok" });
      resumePanes = [reported(made.thread.thread, "omo", session)];
      expect(await face("thread_close", { thread: made.thread.thread })).toMatchObject({ kind: "ok", closed: true });
    }
    resumePanes = [];
    hub.close(); hub = makeHub(); hub.listen();
    expect(await face("sessions", { harness: "omo", cwd: dir })).toMatchObject({ kind: "ok", sessions: [...sessions].reverse().map((session) => ({ session, cwd: dir, updated_at: expect.any(String) })) });
    expect(await face("sessions", { harness: "omo", limit: 1 })).toMatchObject({ sessions: [{ session: sessions[1] }] });
    expect(await face("sessions", { harness: "omo", cwd: join(dir, "other") })).toMatchObject({ sessions: [] });

    const restarted = hub.runs.reserve();
    restarted.bind({ self: "t1", root: restarted.id, started_by: null, depth: 0, harness: "fixture" });
    const other = readFileSync(restarted.tokenFile, "utf8");
    expect(await face("sessions", { harness: "omo" }, other)).toMatchObject({ kind: "ok", sessions: [] });
    expect(await face("thread_create", { harness: "omo", session: sessions[0] }, other)).toMatchObject(err("scope_denied", { ovis_code: "not_owner" }));
  });

  it("shares the Claude resume lock with the HTTP route and refuses a live pane before starting a writer", async () => {
    setting = { ...setting, harnesses: ["omo", "claude"] };
    const session = "5f3c1a2e-8b44-4d0e-9a51-2c8e6f0b1d77";
    const initial = await face("thread_create", { harness: "claude", cwd: dir, wire: "terminal" });
    expect(initial).toMatchObject({ kind: "ok" });
    resumePanes = [reported(initial.thread.thread, "claude", session)];
    expect(await face("thread_close", { thread: initial.thread.thread })).toMatchObject({ kind: "ok", closed: true });
    const resume = { harness: "claude", session };
    resumePanes = [reported("human-pane", "claude", session)];
    const busy = err("busy", { ovis_code: "busy" });
    expect(await face("thread_create", resume)).toMatchObject(busy);

    resumePanes = [];
    const reading = Promise.withResolvers<void>();
    const snapshot = Promise.withResolvers<{ workspaces: []; tabs: []; panes: [] }>();
    const request = new Request("http://localhost/api/sessions/resume", { method: "POST", body: JSON.stringify({
      workspace_id: "w1", pane_id: "p1", agent: "claude", session_id: session, store_key: "0".repeat(24),
    }) });
    const human = handleSessionResumeRequest(request, { readOnly: false, snapshot: () => { reading.resolve(); return snapshot.promise; } });
    try {
      await reading.promise;
      expect(await face("thread_create", resume)).toMatchObject(busy);
    } finally {
      snapshot.resolve({ workspaces: [], tabs: [], panes: [] });
      await human;
    }

    const withContent = { ...resume, idempotency_key: "resume-once", content: [{ type: "text", text: "Continue this session" }] };
    const made = await face("thread_create", withContent);
    expect(made).toMatchObject({ kind: "ok", thread: { permission_preset: "read-only", ovis: { session: { owner: "agent", drive: "terminal", agent_session_id: session } } }, prompt: { ovis: { duplicate: false } } });
    expect(await face("thread_create", withContent)).toMatchObject({ kind: "ok", thread: { thread: made.thread.thread }, prompt: { turn_id: made.prompt.turn_id, ovis: { duplicate: true } } });
    expect(sent).toEqual(["Continue this session"]);
    expect(await face("thread_create", resume)).toMatchObject(busy);
    expect(await face("sessions", { harness: "claude" })).toMatchObject({ kind: "ok", sessions: [] });
  });

  it("serializes a person's Earlier sessions launch against another tab and removes the caller's resume grant", async () => {
    setting = { ...setting, harnesses: ["codex"] };
    const session = "5f3c1a2e-8b44-4d0e-9a51-2c8e6f0b1d78";
    const child = await face("thread_create", { harness: "codex", wire: "terminal", cwd: dir });
    expect(child).toMatchObject({ kind: "ok" });
    resumePanes = [reported(child.thread.thread, "codex", session)];
    expect(await face("thread_close", { thread: child.thread.thread })).toMatchObject({ kind: "ok", closed: true });
    resumePanes = [];
    expect(await face("sessions", { harness: "codex" })).toMatchObject({ sessions: [{ session }] });

    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const tab = spyOn(herdr, "tabCreate").mockResolvedValue({ tab: { workspace_id: "w1" }, root_pane: { pane_id: "person" } } as never);
    const snapshot = spyOn(herdr, "sessionSnapshot").mockResolvedValue({ agents: [], panes: [] } as never);
    let launched = 0;
    const start = spyOn(herdr, "agentStart").mockImplementation(async () => {
      if (++launched === 1) { started.resolve(); await release.promise; }
      return {};
    });
    useAgentToolHub(hub);
    const create = () => {
      const request = new Request("http://localhost/api/tab/create", { method: "POST", body: JSON.stringify({ workspace_id: "w1", agent: { kind: "codex", args: ["resume", session] } }) });
      return handleWorkspaceRequest(request, new URL(request.url), "/api/tab/create", { timeout: () => {} }, () => {},
        { ask: () => { throw new Error("No first message"); }, queue: async () => { throw new Error("No first message"); } }, () => ({ order_epoch: "e", moved_seq: 1 }));
    };
    const human = create();
    try {
      await started.promise;
      const duplicate = await create();
      release.resolve();
      expect(await (await human)?.json()).toMatchObject({ agent_started: true });
      const adopted = await face("thread_create", { harness: "codex", session });
      expect({ launched, duplicate: await duplicate?.json(), adopted }).toMatchObject({
        launched: 1, duplicate: { error: { code: "resume_in_progress" } }, adopted: { error: { code: "scope_denied", details: { ovis_code: "not_owner" } } },
      });
    } finally { release.resolve(); await human; useAgentToolHub(null); start.mockRestore(); snapshot.mockRestore(); tab.mockRestore(); }
  });

  it("uses a prompted scalar schema when resuming Codex even with an app server configured", async () => {
    setting = { ...setting, harnesses: ["codex"] };
    const session = "5f3c1a2e-8b44-4d0e-9a51-2c8e6f0b1d79";
    const child = await face("thread_create", { harness: "codex", wire: "terminal", cwd: dir });
    expect(child).toMatchObject({ kind: "ok" });
    resumePanes = [reported(child.thread.thread, "codex", session)];
    expect(await face("thread_close", { thread: child.thread.thread })).toMatchObject({ kind: "ok", closed: true });
    resumePanes = [];
    expect(await face("thread_create", { harness: "codex", session, json_schema: { type: "string" }, prompt: "Say hello" })).toMatchObject({ kind: "ok", prompt: { delivery: "new_turn" } });
    expect(sent.at(-1)).toContain('{"type":"string"}');
  });

  it("hands a child back as it was when what a person sent never reached it, and never one a person held before", async () => {
    const fork = () => face("thread_create", { harness: "omo", wire: "terminal", cwd: dir, prompt: "start", fork_from: "t5" });
    const handBack = hub.personTyped("t5");
    expect(await fork()).toMatchObject(err("scope_denied", { ovis_code: "taken_over" }));
    handBack();
    expect(await fork()).toMatchObject(err("unsupported"));
    hub.personTyped("t5"); hub.personTyped("t5")();
    expect(await fork()).toMatchObject(err("scope_denied", { ovis_code: "taken_over" }));
  });

  it("keeps a child's events in its events file, and drops the file with the child", async () => {
    hub.events.emit({ session: "t5", type: "turn_started", turn_id: "c5.1" });
    expect(readFileSync(join(dir, "fap", "t5", "events.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l))).toEqual([expect.objectContaining({ kind: "turn_started", thread: "t5", turn_id: "c5.1" })]);
    hub.events.emit({ session: "t6", type: "turn_started", turn_id: "c6.1" });
    expect(existsSync(join(dir, "fap", "t6", "events.ndjson"))).toBe(true);
    expect(await face("thread_close", { thread: "t5" })).toMatchObject({ kind: "ok" });
    expect(existsSync(join(dir, "fap", "t5"))).toBe(false);
  });
});

describe("events until idle", () => {
  const port = (lines: object[], ended: boolean): FacePort => stubPort(
    async () => (ended ? { contract: "fap/1", kind: "result", turn_id: "c5.1", stop_reason: "end_turn", end_from: "hook", turn_end: "strong" } : { contract: "fap/1", kind: "state", state: { state: "working", turn: 1 } }),
    { stream: () => new LineStream(async (write, signal) => { for (const l of lines) write(l); if (!signal.aborted) await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true })); }) },
  );
  const collect = async (params: Record<string, unknown>, p: FacePort) => {
    const stream = await faceEvents(params, p);
    if (!(stream instanceof LineStream)) throw new Error(JSON.stringify(stream));
    const out: Record<string, unknown>[] = [];
    await stream.run((line) => out.push(line as Record<string, unknown>), new AbortController().signal);
    return out;
  };
  const missed = { contract: "fap/1", kind: "missed", epoch: "e1", seq: 3, sessions: [{ session: "t5", state: { state: "working", turn: 1 }, turn_id: "c5.1" }] };
  const ev = (type: string, seq: number, extra: object) => ({ contract: "fap/1", kind: "event", type, session: "t5", seq, epoch: "e1", at: "x", ...extra });

  it("ends at the named turn's end, with its status", async () => {
    const lines = await collect({ thread: "t5", until_idle: true, from_turn: "c5.1" }, port([missed, ev("turn_ended", 4, { turn_id: "c5.0", stop_reason: "end_turn" }), ev("turn_ended", 5, { turn_id: "c5.1", stop_reason: "cancelled" })], false));
    expect(lines.map((l) => [l.kind, l.turn_id, l.status])).toEqual([["missed", undefined, undefined], ["turn_ended", "c5.0", "success"], ["turn_ended", "c5.1", "interrupted"], ["idle", undefined, undefined]]);
  });

  it("ends at once when armed after the turn ended", async () => {
    const lines = await collect({ thread: "t5", until_idle: true, from_turn: "c5.1" }, port([missed], true));
    expect([lines.map((l) => l.kind), lines[1]]).toMatchObject([["missed", "turn_ended", "idle"], { thread: "t5", turn_id: "c5.1", status: "success" }]);
  });

  it("wakes the caller when the child waits on a person, live or already waiting at subscribe", async () => {
    const waiting = { state: "waiting_human", on: "approval", turn: 1 };
    const live = await collect({ thread: "t5", until_idle: true, from_turn: "c5.1" }, port([missed, ev("state", 4, { state: waiting })], false));
    expect(live.at(-1)).toEqual({ kind: "idle", thread: "t5", ovis: { state: waiting } });
    const already = await collect({ thread: "t5", until_idle: true, from_turn: "c5.1" }, port([{ ...missed, sessions: [{ session: "t5", state: waiting, turn_id: "c5.1" }] }], false));
    expect(already.at(-1)).toMatchObject({ kind: "idle", ovis: { state: { state: "waiting_human" } } });
  });

  it("ends a replay at the thread's rest now, never at an end in its history", async () => {
    const resting = { ...port([ev("turn_ended", 2, { turn_id: "c5.0", stop_reason: "end_turn" })], false), seq: () => 5, exec: async () => ({ contract: "fap/1", kind: "state", state: { state: "idle", turn: 1 } }) };
    const lines = await collect({ thread: "t5", until_idle: true, replay: true }, resting);
    expect([lines.map((l) => l.kind), lines.at(-1)]).toMatchObject([["turn_ended", "idle"], { ovis: { state: { state: "idle" } } }]);
  });

  it("needs a thread to end at its idle, and starts at from_seq itself, in the hub's epoch", async () => {
    expect(await faceEvents({ until_idle: true }, port([], false))).toMatchObject(err("invalid_arguments"));
    let asked: unknown;
    const p = { ...port([], false), stream: (args: Record<string, unknown>) => { asked = args; return { contract: "fap/1", kind: "refusal", error: { code: "rate_limited", message: "Too many open event streams." } }; } };
    expect(await faceEvents({ thread: "t5", from_seq: 7 }, p)).toMatchObject(err("scope_denied", { ovis_code: "rate_limited" }));
    expect(asked).toEqual({ session: "t5", after: { epoch: "e1", seq: 6 } });
  });
});

describe("an agent that speaks FAP itself", () => {
  let native: AgentToolHub, nativeToken: string, home: string, nativeLead: boolean;
  const writeDriver = (label: string, extra: Record<string, unknown> = {}) =>
    writeFileSync(join(home, "drivers", "wire-test.json"), JSON.stringify({ fap: 1, id: "wire-test", label, wire: "fap", command: [process.execPath, join(import.meta.dir, "fap-agent.fake.ts")], ...extra }));
  beforeEach(() => {
    home = dirs.make("fap-face-native-"); mkdirSync(join(home, "drivers"));
    writeDriver("Wire fixture", { steer: true, resume: true });
    nativeLead = true;
    native = new AgentToolHub({ dir: home, specsDir: join(home, "drivers"), acp: new AcpChildren(join(home, "acp")), setting: () => ({ level: "start", depth: 1, harnesses: [], lead: nativeLead }) });
    const key = native.runs.reserve();
    key.bind({ self: "parent1", harness: "fixture", started_by: null, depth: 0, root: key.id });
    nativeToken = readFileSync(key.tokenFile, "utf8");
    native.listen();
  });
  afterEach(() => { native.close(); });
  const call = (verb: string, args: object) => lineCall(native.address, { contract: FAP_FACE, id: 1, token: nativeToken, verb, args }, 5000) as Promise<Record<string, any>>;
  const create = (extra: object = {}) => call("thread_create", { harness: "wire-test", cwd: home, ...extra });
  const stream = (args: object) => new Promise<Record<string, any>[]>((done, failed) => {
    const lines: Record<string, any>[] = [];
    let buffer = "";
    const s = createConnection(native.address); s.setEncoding("utf8");
    s.on("connect", () => s.write(`${JSON.stringify({ contract: FAP_FACE, id: 1, token: nativeToken, verb: "events", args })}\n`));
    s.on("data", (chunk: string) => { buffer += chunk; const parts = buffer.split("\n"); buffer = parts.pop()!; lines.push(...parts.map((l) => JSON.parse(l))); });
    s.on("close", () => done(lines)); s.on("error", failed);
  });

  it("hands model, reasoning and preset over at launch, wakes the caller at the turn's end, and keeps its result", async () => {
    const made = await create({ prompt: "first", permission_preset: "auto", model: "model-x", reasoning: "low" });
    expect(made).toMatchObject({ kind: "ok", thread: { harness: "wire-test", permission_preset: "auto", model: "model-x" }, prompt: { delivery: "new_turn" } });
    const thread = made.thread.thread as string, turn = made.prompt.turn_id as string;
    const lines = await stream({ thread, until_idle: true, from_turn: turn });
    expect(lines.at(-2)).toMatchObject({ kind: "turn_ended", thread, turn_id: turn, status: "success" });
    expect(lines.at(-1)).toEqual({ kind: "idle", thread });
    const read = await call("thread_read", { thread });
    expect(read).toMatchObject({ kind: "ok", turn: { turn_id: turn, status: "success", cost_usd: 0.004, ovis: { end_from: "fap", turn_end: "strong", fidelity: "exact" } } });
    expect(JSON.parse(read.turn.response)).toMatchObject({ task: "first", model: "model-x", preset: "auto", reasoning: "low" });
    expect(JSON.parse(readFileSync(made.prompt.result_path, "utf8"))).toMatchObject({ turn_id: turn, status: "success" });
    expect(await call("thread_close", { thread })).toMatchObject({ kind: "ok", closed: true });
  });

  it("refuses as the spec names it: a long prompt, an unknown turn, a changed spec file, a turn-scoped level", async () => {
    expect(await create({ prompt: "\u00e9".repeat(16_385) })).toMatchObject(err("message_too_large"));
    const made = await create({ prompt: "first" }), thread = made.thread.thread as string;
    expect(await call("thread_read", { thread, wait_ms: 3000 })).toMatchObject({ turn: { status: "success" } });
    expect(await call("thread_interrupt", { thread, turn_id: `${made.prompt.turn_id}9` })).toMatchObject(err("not_found", { reason: "no_turn" }));
    expect(await call("thread_set_reasoning", { thread, level: "low", scope: "turn" })).toMatchObject(err("unsupported", { reason: "turn_scope_unsupported" }));
    writeDriver("Changed");
    expect(await call("thread_send", { thread, message: "again" })).toMatchObject(err("driver_changed", { reason: "driver_changed" }));
    expect(await call("thread_close", { thread })).toMatchObject({ kind: "ok", closed: true });
  });

  it("queues nothing more once the spec file changed, also behind a running turn", async () => {
    const thread = (await create({ prompt: "hold" })).thread.thread as string;
    expect(await call("thread_send", { thread, message: "next", delivery: "follow_up" })).toMatchObject({ kind: "ok", delivery: "follow_up" });
    writeDriver("Changed");
    expect(await call("thread_send", { thread, message: "one more", delivery: "follow_up" })).toMatchObject(err("driver_changed"));
    expect(await call("thread_close", { thread, force: true })).toMatchObject({ kind: "ok", closed: true });
  });

  it("queues sends behind a running turn, steers it meanwhile, and runs the queued ones in order once it ends", async () => {
    const made = await create({ prompt: "hold" }), thread = made.thread.thread as string, turn = made.prompt.turn_id as string;
    const first = await call("thread_send", { thread, message: "first queued", delivery: "follow_up" });
    const second = await call("thread_send", { thread, message: "second queued", delivery: "follow_up", idempotency_key: "k2" });
    const firstId = String(first.turn_id), secondId = String(second.turn_id), secondPath = String(second.result_path);
    expect([first.kind, first.delivery, second.kind, second.delivery]).toEqual(["ok", "follow_up", "ok", "follow_up"]);
    expect(firstId).toMatch(/\.q1$/); expect(secondId).toMatch(/\.q2$/);
    expect(await call("thread_send", { thread, message: "second queued", delivery: "follow_up", idempotency_key: "k2" })).toMatchObject({ kind: "ok", turn_id: secondId, ovis: { duplicate: true } });
    expect(await call("thread_read", { thread, turn: secondId })).toMatchObject({ kind: "ok", thread: { queued: 2 }, turn: { turn_id: secondId, status: "queued" } });
    expect(await call("thread_interrupt", { thread, turn_id: secondId })).toMatchObject({ kind: "ok", interrupted: false, turn_id: secondId, ovis: { outcome: "already_ended" } });
    expect(await call("thread_send", { thread, message: "adjust" })).toMatchObject({ kind: "ok", turn_id: turn, delivery: "steer" });
    expect(await call("thread_send", { thread, message: "adjust", delivery: "steer" })).toMatchObject({ kind: "ok", turn_id: turn, delivery: "steer" });
    expect(await call("thread_send", { thread, message: "second queued", idempotency_key: "k2" })).toMatchObject({ kind: "ok", turn_id: secondId, delivery: "follow_up", ovis: { duplicate: true } });
    const watched = stream({ thread, until_idle: true, from_turn: secondId });
    expect(await call("thread_interrupt", { thread, turn_id: turn })).toMatchObject({ kind: "ok", interrupted: true, ovis: { outcome: "stopped" } });
    const lines = await watched;
    expect(lines.at(-2)).toMatchObject({ kind: "turn_ended", thread, status: "success" });
    expect(lines.at(-1)).toEqual({ kind: "idle", thread });
    const one = await call("thread_read", { thread, turn: firstId }), two = await call("thread_read", { thread, turn: secondId });
    expect([JSON.parse(one.turn.response), JSON.parse(two.turn.response), two.thread.queued]).toMatchObject([{ task: "first queued" }, { task: "second queued" }, 0]);
    expect(await call("thread_send", { thread, message: "second queued", delivery: "follow_up", idempotency_key: "k2" })).toMatchObject({ kind: "ok", turn_id: secondId, ovis: { duplicate: true } });
    const result = JSON.parse(readFileSync(secondPath, "utf8"));
    expect(result).toMatchObject({ turn_id: secondId, status: "success" });
    expect(one.turn.turn_id).toBe(firstId);
    expect(Number(result.ovis.sent_as.split(".").at(-1))).toBeGreaterThan(Number(one.turn.ovis.sent_as.split(".").at(-1)));
    expect(await call("thread_send", { thread, message: "nothing runs", delivery: "steer" })).toMatchObject(err("unsupported"));
    expect(await call("thread_close", { thread })).toMatchObject({ kind: "ok" });
  });

  it("ends a queued message as refused, never sending it, once the grant it needs is gone", async () => {
    const made = await create({ prompt: "hold" }), thread = made.thread.thread as string, turn = made.prompt.turn_id as string;
    const queued = await call("thread_send", { thread, message: "after the grant", delivery: "follow_up" });
    expect(queued).toMatchObject({ kind: "ok", delivery: "follow_up" });
    const watched = stream({ thread, until_idle: true, from_turn: queued.turn_id });
    nativeLead = false; native.settingsChanged();
    expect(await call("thread_interrupt", { thread, turn_id: turn })).toMatchObject({ kind: "ok", interrupted: true });
    expect((await watched).at(-2)).toMatchObject({ kind: "turn_ended", turn_id: queued.turn_id, status: "error" });
    expect(JSON.parse(readFileSync(queued.result_path, "utf8"))).toMatchObject({ status: "error", ovis: { stop_reason: "refused" } });
    await call("thread_close", { thread });
  });

  it("asks for the schema's block, and returns the answer's JSON as the turn's structured output or says why there is none", async () => {
    const schema = { type: "object", properties: { task: { type: "string" } }, required: ["task"] };
    const made = await create({ prompt: "first", json_schema: schema });
    expect(made).toMatchObject({ kind: "ok" });
    const asked = JSON.parse(made.prompt?.turn?.response ?? (await call("thread_read", { thread: made.thread.thread, wait_ms: 3000 })).turn.response).task as string;
    expect(asked).toStartWith("first (End your answer with one fenced JSON block that matches this JSON Schema:");
    expect((await call("thread_read", { thread: made.thread.thread, wait_ms: 3000 })).turn).toMatchObject({ status: "success", structured_output: { task: asked } });
    const strict = await create({ prompt: "second", json_schema: { ...schema, required: ["missing"] } });
    const second = await call("thread_read", { thread: strict.thread.thread, wait_ms: 3000 });
    expect(second.turn).toMatchObject({ status: "success", structured_error: "The answer's last JSON block does not match the schema: $.missing is missing." });
    expect(second.turn.structured_output).toBeUndefined();
    expect(await create({ prompt: "start", json_schema: { type: "object", properties: { a: { $ref: "#/a" } } } })).toMatchObject(err("invalid_arguments", { path: "$.properties.a.$ref" }));
    await call("thread_close", { thread: made.thread.thread }); await call("thread_close", { thread: strict.thread.thread });
  });

  it("holds at most eight queued messages, and drops them with the thread", async () => {
    const thread = (await create({ prompt: "hold" })).thread.thread as string;
    for (let n = 1; n <= 8; n++) expect(await call("thread_send", { thread, message: `queued ${n}`, delivery: "follow_up" })).toMatchObject({ kind: "ok", delivery: "follow_up" });
    expect(await call("thread_send", { thread, message: "one too many", delivery: "follow_up" })).toMatchObject(err("unsupported", { ovis_code: "queue_full" }));
    const watched = stream({ thread, until_idle: true });
    expect(await call("thread_close", { thread })).toMatchObject({ kind: "ok", closed: false, reason: "turn_running" });
    expect(await call("thread_close", { thread, force: true })).toMatchObject({ kind: "ok", closed: true });
    expect((await watched).at(-1)).toEqual({ kind: "idle", thread });
    expect(await call("thread_send", { thread, message: "after close" })).toMatchObject(err("not_found"));
  });
});

it("lists an attached agent with what its spec says, and the spec files that failed to load", async () => {
  const port = stubPort(async () => ({ contract: "fap/1", kind: "harnesses", rejected: [{ file: "/d/bad.json", reason: "fap: Ovis speaks version 1" }], harnesses: [
    { kind: "claude", installed: true, version: "2.1.330", signed_in: null, tier: "B", capabilities: { resume: false, model_switch: "none" } },
    { kind: "wire-test", installed: true, version: null, signed_in: null, tier: "A", capabilities: { resume: true, model_switch: "launch" }, fap: { label: "Wire fixture", steer: true, usage: "tokens" } },
    { kind: "codex", installed: true, version: "0.171.0", signed_in: null, tier: "A", capabilities: { resume: true, model_switch: "session" } },
  ] }), { structured: (h) => (h === "codex" ? { mode: "native", strict: true } : { mode: "prompted", strict: false }) });
  const listed = await faceCall("harnesses", {}, port);
  expect(listed).toMatchObject({ kind: "ok", device: "local", rejected: [{ path: "/d/bad.json", file: "/d/bad.json" }], harnesses: [
    { id: "claude", origin: "builtin", available: true, capabilities: { steer: false, presets: ["read-only"] } },
    { id: "wire-test", label: "Wire fixture", origin: "external", available: true, capabilities: { steer: true, resume: true, usage: "tokens", presets: ["full-access", "auto", "accept-edits", "read-only"] } },
    { id: "codex", capabilities: { structured_output: "native", strict_schema: true } },
  ] });
  expect((listed as Record<string, any>).harnesses.map((h: Record<string, any>) => [h.capabilities.structured_output, h.capabilities.strict_schema])).toEqual([["prompted", undefined], ["prompted", undefined], ["native", true]]);
});

it("closes at once for a device, as a person does, and refuses a device's graceful close as before", async () => {
  const calls: unknown[] = [];
  const port = stubPort(async (verb, args) => { calls.push([verb, args]); return { contract: "fap/1", kind: "closed", session: "t7", closed: true }; });
  expect(await faceCall("thread_close", { thread: "t7", graceful: true }, port)).toMatchObject(err("unsupported"));
  expect(await faceCall("thread_close", { thread: "t7" }, port)).toMatchObject({ kind: "ok", thread: "t7", closed: true, reason: "closed" });
  expect(calls).toEqual([["close", { session: "t7" }]]);
});
