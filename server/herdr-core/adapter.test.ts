import { afterEach, describe, expect, it, jest, setSystemTime } from "bun:test";
import { closeSync, constants, existsSync, mkdirSync, openSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { HerdrError, herdrRpc, paneGet, paneProcessInfo, paneRead, paneSendKeys, paneSendText, sessionSnapshot, subscribeEvents, type EventFrame, paneClose, paneMoveBeside, paneMoveToNewTab, tabClose, tabCreate, tabMove, tabRename, workspaceClose, workspaceCreate, workspaceRename, agentManifests, agentPrompt, agentStart, ping, worktreeCreate, worktreeList, worktreeOpen, worktreeRemove } from "../herdr/client.ts";
import { AGENT_INPUT_DRAFT_MESSAGE } from "../../shared/submit-outcome.ts";
import { claudeInputDraft, viewportShowsLive } from "../claude-input.ts";
import { type AdapterOptions, DRAFT_HOLD_MS, paintedScreen, type SeenObserver, sessionLabeler, startHerdrCoreAdapter } from "./adapter.ts";
import { SeenMarker } from "./seen-label.ts";
import { encodeFrame, FRAME_CLOSE, FRAME_DATA, HcConnection, HcError, type HcTransport, makeFrameReader } from "./connection.ts";
import { MachineScopedConnection } from "./machine-scope.ts";
import { adapterAddress } from "./pipe.ts";
import { parseCheckouts } from "./worktrees.ts";
import { readCore } from "./layout-ops.ts";
import { tempTracker } from "../server-test-helpers.ts";
import type { HerdrPane } from "../../shared/protocol.ts";
import type { ProcessRow } from "../windows-processes.ts";
import { type HcTerminal, LAYOUT_DOC } from "./snapshot.ts";
import { hermesLauncherArgv } from "../fixtures/hermes-installed-launcher.ts";

type Handler = (params: Record<string, unknown>) => unknown;

class FakeCore implements HcTransport {
  readonly readable: ReadableStream<Uint8Array>;
  readonly exited: Promise<unknown>;
  readonly typed: { channel: number; text: string }[] = [];
  readonly closed: number[] = [];
  readonly calls: { id?: number; method: string; params: Record<string, unknown> }[] = [];
  replyTail: Uint8Array = new Uint8Array(0);
  killed = false;
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private endExited!: () => void;
  private plain = true;
  private nextChannel = 1;
  private readonly frames = makeFrameReader((frame) => this.onFrame(frame.channel, frame.kind, frame.payload), () => {});

  constructor(readonly handlers: Record<string, Handler>, readonly answerHello = true) {
    this.readable = new ReadableStream({ start: (controller) => { this.controller = controller; } });
    const { promise, resolve } = Promise.withResolvers<unknown>();
    this.exited = promise;
    this.endExited = () => resolve(null);
  }

  write(bytes: Uint8Array): void {
    if (this.plain) {
      this.plain = false;
      if (!this.answerHello) return;
      this.controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ id: 0, jsonrpc: "2.0", result: { generation: 1, framed: true, version: "0.1.14", core: { id: "c1", name: "lab" }, methods: Object.keys(this.handlers), features: [], ...this.handlers["hello"]?.({}) as object | undefined } })}\n`));
      return;
    }
    this.frames(bytes);
  }

  kill(): void {
    this.killed = true;
    try { this.controller.close(); } catch {}
    this.endExited();
  }

  /** A notification on a stream channel, as hc sends events. */
  notify(channel: number, method: string, params: Record<string, unknown>): void {
    this.data(channel, `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  data(channel: number, text: string): void { this.controller.enqueue(encodeFrame(channel, FRAME_DATA, text)); }
  channel(): number { return this.nextChannel++; }
  typedText(): string { return this.typed.map((w) => w.text).join(""); }

  private onFrame(channel: number, kind: number, payload: Uint8Array): void {
    if (channel !== 0) {
      if (kind === FRAME_DATA) this.typed.push({ channel, text: new TextDecoder().decode(payload) });
      if (kind === FRAME_CLOSE) {
        this.closed.push(channel);
        // hc answers a viewer's CLOSE with its own
        this.controller.enqueue(encodeFrame(channel, FRAME_CLOSE, new Uint8Array(0)));
      }
      return;
    }
    const message = JSON.parse(new TextDecoder().decode(payload)) as { id?: number; method: string; params: Record<string, unknown> };
    this.calls.push({ id: message.id, method: message.method, params: message.params });
    if (message.id === undefined) return;
    const handler = this.handlers[message.method];
    const failed = (error: unknown) => ({ error: { code: -32000, message: String(error), data: { kind: (error as { kind?: string }).kind ?? "not_found" } } });
    const answer = (reply: object) => {
      this.controller.enqueue(Buffer.concat([encodeFrame(0, FRAME_DATA, JSON.stringify({ jsonrpc: "2.0", id: message.id, ...reply })), this.replyTail]));
      this.replyTail = new Uint8Array(0);
    };
    if (!handler) { answer({ error: { code: -32601, message: `no ${message.method}`, data: { kind: "unknown_method" } } }); return; }
    let result: unknown;
    try { result = handler(message.params); } catch (error) { answer(failed(error)); return; }
    if (result instanceof Promise) void result.then((value: unknown) => answer({ result: value }), (error: unknown) => answer(failed(error)));
    else answer({ result });
  }
}

const terminal = (address: string, extra: Partial<HcTerminal> = {}): HcTerminal =>
  ({ address, cols: 100, rows: 30, cwd: "/home/u", state: "live", ...extra });
const labeled = (address: string, space = "S", tab = "T", extra: Partial<HcTerminal> = {}): HcTerminal =>
  terminal(address, { ...extra, labels: { "herdr.space": space, "herdr.tab": tab, ...extra.labels } });
const errorCode = (promise: Promise<unknown>) =>
  promise.then(() => null, (error: unknown) => (error instanceof HerdrError ? error.code : String(error)));

const LAYOUT = { spaces: [{ id: "s1", name: "api", tabs: [{ id: "s1t1", name: "", root: { type: "row", id: "r", children: [{ type: "block", id: "b1", content: { terminal: "t1" } }] } }] }] };
const EMPTY_LIST = { terminals: [], hidden_finished: 0, machines: [] };
const NO_DOC: Record<string, Handler> = { "doc.get": () => ({ value: null, version: 0 }) };
const opencodeState = (state: string) => ({ app: "opencode", state });
const opencodeReported = (value: string) => ({ agent: "opencode", source: "herdr:opencode", kind: "id", value });
const paneUpdated = (pane_id = "t1") => ({ event: "pane.updated", data: { type: "pane_updated", pane_id } });
const statusChanged = (pane_id: string, agent_status: string, agent: string | null) =>
  ({ event: "pane.agent_status_changed", data: { pane_id, agent_status, agent } });

const temps = tempTracker("ovis-hc-");
let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.reverse()) cleanup();
  cleanups = [];
  temps.cleanup();
});

async function setup(terminals: HcTerminal[], extra: Record<string, Handler> = {}, observeSeen?: SeenObserver, machine?: string, pc: Pick<AdapterOptions, "platform" | "processTable" | "terminalEnv"> = {}) {
  const dir = temps.make("ovis-hc-");
  const socket = join(dir, "herdr.sock");
  const cores: FakeCore[] = [];
  const handlers: Record<string, Handler> = {
    "terminal.list": () => ({ terminals, hidden_finished: 0 }),
    "doc.get": () => ({ value: LAYOUT, version: 1 }),
    "terminal.get": (params) => {
      // as hc: a machine's id in an address names the same terminal as its name, which the record keeps
      const asked = machine === undefined ? params["terminal"] : String(params["terminal"]).replace(`${machine}-id/`, `${machine}/`);
      const found = terminals.find((entry) => entry.address === asked);
      if (!found) throw new Error(`no terminal ${String(params["terminal"])}`);
      return found;
    },
    "terminal.attach": () => ({ channel: cores.at(-1)!.channel(), terminal: terminals[0] }),
    "terminal.keys": () => ({ turn: 0 }),
    "machine.list": () => ({ machines: machine === undefined ? [] : [{ name: machine, id: `${machine}-id`, host: machine, state: "connected", target: machine, version: "0.1.17" }] }),
    ...extra,
  };
  const spawn = () => { const core = new FakeCore(handlers); cores.push(core); return core; };
  const hc = machine === undefined ? new HcConnection(spawn) : new MachineScopedConnection(spawn, machine, `${machine}-id`);
  const opencodeStore = [..."first second third short".split(" ").map((title) => [`ses_${title}`, title]), ["ses_twinA", "twin"], ["ses_twinB", "twin"]];
  const opencodeTitled = (title: string) => opencodeStore.flatMap(([id, named]) => `OC | ${named}` === title ? [id!] : []);
  const adapter = await startHerdrCoreAdapter(hc, socket, observeSeen, { otherMachine: machine !== undefined, opencodeTitled, ...pc });
  cleanups.push(() => { adapter.stop(); hc.close(); });
  return { socket, cores, hc };
}

/** Subscribes to events on a fresh adapter, returning the live FakeCore, channel, frames, and helpers. */
async function subscribeSetup(
  terminals: HcTerminal[],
  subs: Parameters<typeof subscribeEvents>[0],
  opts: { initial?: HcTerminal[]; extra?: Record<string, Handler>; observeSeen?: SeenObserver; machine?: string; stopOn?: (frame: EventFrame, frames: EventFrame[]) => boolean } = {},
) {
  let channel = 0;
  const { socket, cores, hc } = await setup(terminals, {
    "events.subscribe": () => {
      channel = cores.at(-1)!.channel();
      return { channel, seq: 1, terminals: opts.initial ?? [] };
    },
    ...opts.extra,
  }, opts.observeSeen, opts.machine);
  const frames: EventFrame[] = [], errors: Error[] = [];
  const started = Promise.withResolvers<void>(), ended = Promise.withResolvers<void>(), done = Promise.withResolvers<void>();
  const subscription = subscribeEvents(subs, {
    onEvent: (frame) => { frames.push(frame); if (opts.stopOn?.(frame, frames)) done.resolve(); },
    onStarted: () => started.resolve(),
    onClose: () => ended.resolve(),
    onError: (error) => errors.push(error),
  }, socket);
  cleanups.push(() => subscription.close());
  await started.promise;
  const core = cores.at(-1)!;
  return {
    socket, cores, hc, core, channel, frames, errors, ended: ended.promise, done: done.promise,
    event: (seq: number, type: string, term: string, data: Record<string, unknown>) =>
      core.notify(channel, "event", { seq, type, terminal: term, data }),
    missed: (seq: number) => core.notify(channel, "missed", { seq, terminals: [] }),
  };
}

/** Subscribes to `layout.updated` on an existing adapter socket and returns a handle whose `.done` resolves once one arrives. */
async function watchLayoutUpdate(socket: string): Promise<{ done: Promise<void> }> {
  const started = Promise.withResolvers<void>(), updated = Promise.withResolvers<void>();
  const subscription = subscribeEvents([{ type: "layout.updated" }], {
    onEvent: (frame) => { if (frame.event === "layout.updated") updated.resolve(); },
    onStarted: () => started.resolve(),
    onClose() {},
  }, socket);
  cleanups.push(() => subscription.close());
  await started.promise;
  return { done: updated.promise };
}

/** Sets up an adapter with a `terminal.label` recorder and a `writes(n)` barrier. */
function labelRecorder(terminals: HcTerminal[]) {
  const written: Record<string, unknown>[] = [];
  const waits: { count: number; resolve: () => void }[] = [];
  return {
    written,
    writes: (count: number) => new Promise<void>((resolve) => { if (written.length >= count) resolve(); else waits.push({ count, resolve }); }),
    handler: (params: Record<string, unknown>) => {
      written.push(params);
      for (const wait of waits) if (written.length >= wait.count) wait.resolve();
      return terminals.find((entry) => entry.address === params["terminal"])!;
    },
  };
}

/** hc's documents: `doc.set` writes only at the version read (`conflict` otherwise), `conflicts` more writers come first */
function documents(conflicts = 0, otherWriter?: (docs: Map<string, { value: unknown; version: number }>) => void) {
  const docs = new Map<string, { value: unknown; version: number }>();
  const writes: unknown[] = [];
  const conflict = () => Object.assign(new Error("conflict"), { kind: "conflict" });
  let interleave = otherWriter;
  return {
    docs, writes,
    handlers: {
      "doc.get": (params: Record<string, unknown>) => docs.get(String(params["name"])) ?? { value: null, version: 0 },
      "doc.set": (params: Record<string, unknown>) => {
        const name = String(params["name"]);
        writes.push(params["value"]);
        if (interleave) { interleave(docs); interleave = undefined; }
        const stored = docs.get(name) ?? { value: null, version: 0 };
        if (conflicts > 0) { conflicts--; docs.set(name, { ...stored, version: stored.version + 1 }); throw conflict(); }
        if (params["version"] !== stored.version) throw conflict();
        docs.set(name, { value: params["value"], version: stored.version + 1 });
        return { version: stored.version + 1 };
      },
    } satisfies Record<string, Handler>,
  };
}

it.each(["call", "open"] as const)("times out %s while hc never answers hello and reconnects on the next call", async (method) => {
  const cores: FakeCore[] = [];
  const hc = new HcConnection(() => {
    const core = new FakeCore({ "terminal.list": () => EMPTY_LIST }, cores.length > 0);
    cores.push(core);
    return core;
  });
  jest.useFakeTimers();
  try {
    const pending = method === "call" ? hc.call("terminal.list", {}, 50)
      : hc.open("events.subscribe", {}, { onData() {}, onClose() {} }, 50);
    const failure = pending.then(() => "resolved", (error: unknown) => error instanceof HcError ? error.kind : "unexpected");
    jest.advanceTimersByTime(50);
    expect(cores[0]?.killed).toBe(true);
    expect(await failure).toBe("timeout");
    expect(await hc.call("terminal.list", {}, 50)).toEqual(EMPTY_LIST);
    expect(cores).toHaveLength(2);
  } finally { hc.close(); jest.useRealTimers(); }
});

describe("herdr-core adapter", () => {
  it("refreshes the host logout warning from server.status and keeps the line when a slow core answers late", async () => {
    let safe: boolean | null = false, failed = false;
    const { socket } = await setup([terminal("t1")], {
      hello: () => ({ version: "0.1.23", keeps_running_after_logout: false, logout_linger_user: "old-user" }),
      "server.status": () => {
        if (failed) throw Object.assign(new Error("status timed out"), { kind: "timeout" });
        return { keeps_running_after_logout: safe, logout_linger_user: "current-user" };
      },
    });
    expect(await sessionSnapshot(socket)).toMatchObject({ logout_warning: { linger_user: "current-user" } });
    failed = true;
    expect(await sessionSnapshot(socket)).toMatchObject({ logout_warning: { linger_user: "current-user" } });
    for (const [f, s] of [[false, true], [false, null], [true, null]] as const) {
      failed = f; safe = s;
      expect(await sessionSnapshot(socket)).not.toHaveProperty("logout_warning");
    }

    const held = Promise.withResolvers<void>();
    const later = <T>(v: T) => held.promise.then(() => v);
    const core = new FakeCore({
      hello: () => ({ version: "0.1.23" }),
      "terminal.list": () => later({ terminals: [], hidden_finished: 0 }),
      "doc.get": () => later({ value: null, version: 0 }),
      "server.status": () => later({ keeps_running_after_logout: false, logout_linger_user: "u" }),
    });
    const hc = new HcConnection(() => core);
    await hc.hello();
    jest.useFakeTimers();
    try {
      const read = readCore(hc, { host: null });
      for (let turn = 0; turn < 20 && !core.calls.some((c) => c.method === "server.status"); turn++) await Promise.resolve();
      expect(core.calls.map((c) => c.method)).toContain("server.status");
      jest.advanceTimersByTime(1500);
      held.resolve();
      expect((await read).shown.logout_warning).toEqual({ linger_user: "u" });
      expect(core.killed).toBe(false);
    } finally { jest.useRealTimers(); hc.close(); }
  });

  it("refuses a second adapter on a live socket and leaves the first serving", async () => {
    const { socket, hc } = await setup([terminal("t1")]);
    await sessionSnapshot(socket);
    await expect((async () => {
      const second = await startHerdrCoreAdapter(hc, socket);
      cleanups.push(() => second.stop());
    })()).rejects.toThrow();
    expect((await sessionSnapshot(socket)).panes.map((pane) => pane.pane_id)).toEqual(["t1"]);
  });

  it("says it is herdr-core, so the browser offers only what herdr-core can do", async () => {
    const { socket } = await setup([terminal("t1")]);
    expect(await ping(socket)).toEqual({ version: "0.1.14", protocol: 22, terminal_attach: true, runtime: "herdr-core", layout: { rename: false, split: false, move: false, arrange: false, worktrees: false } });
  });

  it("offers Ovis's own layout calls only on a core whose Herdr app document was never written", async () => {
    const { socket } = await setup([terminal("t1")], NO_DOC);
    expect((await ping(socket)).layout).toEqual({ rename: true, split: false, move: true, arrange: false, worktrees: true });
    // splits, zoom and order need a core that writes documents, as its hello says
    const writes = await setup([terminal("t1")], { ...NO_DOC, "doc.set": () => ({ version: 1 }) });
    expect((await ping(writes.socket)).layout).toEqual({ rename: true, split: true, move: true, arrange: true, worktrees: true });
  });

  it("answers herdr's session snapshot with the app's spaces over hc's terminals", async () => {
    const { socket } = await setup([terminal("t1", { status: { app: "claude", state: "blocked" } }), terminal("t2")]);
    const snapshot = await sessionSnapshot(socket);
    expect(snapshot.workspaces.map((w) => w.label)).toEqual(["api", "Other terminals"]);
    expect(snapshot.panes.map((p) => [p.pane_id, p.agent, p.agent_status])).toEqual([["t1", "claude", "blocked"], ["t2", null, "unknown"]]);
  });

  it("shows agy's plan review at rest, whose input box takes the reply, and its question and approvals blocked", async () => {
    const agy = (msg: string, kind: string) => ({ app: "antigravity", state: "blocked", kind, msg });
    const { socket } = await setup([
      terminal("t1", { status: agy("Approve plan", "permission"), status_ms: 1000 }),
      terminal("t2", { status: agy("Which name would you like?", "question"), status_ms: 1000 }),
      terminal("t3", { status: agy("Run: rm -rf build", "permission"), status_ms: 1000 }),
      terminal("t4", { status: agy("Approve plan", "question"), status_ms: 1000 }),
    ], { hello: () => ({ version: "0.1.23" }) });
    const snapshot = await sessionSnapshot(socket);
    expect(snapshot.panes.map((p) => [p.pane_id, p.agent_status, p.agent_kind ?? null, p.agent_message ?? null])).toEqual([
      ["t1", "done", null, null],
      ["t2", "blocked", "question", "Which name would you like?"],
      ["t3", "blocked", "permission", "Run: rm -rf build"],
      ["t4", "blocked", "question", "Approve plan"],
    ]);
    expect(snapshot.panes.map((p) => p.core_status_time)).toEqual([undefined, undefined, undefined, undefined]);
  });

  it("sends a prompt into agy's plan review with force, and into any other blocked program without", async () => {
    const blocked = (app: string, msg: string, kind = "permission") => ({ status: { app, state: "blocked", kind, msg } });
    const { socket, cores } = await setup([
      terminal("t1", blocked("antigravity", "Approve plan")), terminal("t2", blocked("antigravity", "Run: make")),
      terminal("t3", blocked("codex", "Approve plan")), terminal("t4", blocked("antigravity", "Approve plan", "question")),
    ], { "terminal.send": () => ({ turn: 1 }) });
    for (const target of ["t1", "t2", "t3", "t4"]) await agentPrompt(target, "use option 2", socket);
    expect(cores.flatMap((core) => core.calls).filter((call) => call.method === "terminal.send").map((call) => call.params)).toEqual([
      { terminal: "t1", text: "use option 2", force: true },
      { terminal: "t2", text: "use option 2" },
      { terminal: "t3", text: "use option 2" },
      { terminal: "t4", text: "use option 2" },
    ]);
  });

  it.each([["dropped", "input_draft"], ["begun typing", "sent"]] as const)("asks hc to drop a prompt held past DRAFT_HOLD_MS: %s, %s", async (_held, outcome) => {
    const arrived = Promise.withResolvers<void>(), answer = Promise.withResolvers<{ turn: number }>();
    const { socket, cores } = await setup([terminal("t1", { status: { app: "claude", state: "idle" } })], {
      "terminal.send": () => { arrived.resolve(); return answer.promise; },
    });
    jest.useFakeTimers();
    try {
      const prompt = agentPrompt("t1", "hello from chat", socket).then(() => "sent", (error: unknown) => error);
      await arrived.promise;
      const core = cores.find((c) => c.calls.some((call) => call.method === "terminal.send"))!;
      const send = core.calls.find((call) => call.method === "terminal.send")!;
      const cancels = () => core.calls.filter((call) => call.method === "$/cancelRequest").map((call) => call.params);
      jest.advanceTimersByTime(DRAFT_HOLD_MS - 1);
      expect(cancels()).toEqual([]);
      jest.advanceTimersByTime(1);
      expect(cancels()).toEqual([{ id: send.id }]);
      if (outcome === "sent") answer.resolve({ turn: 1 });
      else answer.reject(Object.assign(new Error("send cancelled before typing"), { kind: "cancelled" }));
      const result = await prompt;
      if (outcome === "sent") expect(result).toBe("sent");
      else expect(result).toMatchObject({ code: "input_draft", message: AGENT_INPUT_DRAFT_MESSAGE, fromReply: true });
    } finally { jest.useRealTimers(); }
  });

  it("refuses legacy prompts before writing to a terminal owned by an ACP keeper", async () => {
    const { socket, cores } = await setup([terminal("t1", { labels: { "ovis.acp": "child" }, status: { app: "codex", state: "idle" } })], { "terminal.send": () => ({ turn: 1 }) });
    await expect(agentPrompt("t1", "do not silently drop this", socket)).rejects.toMatchObject({ code: "acp_prompt_required" });
    expect(cores.flatMap((core) => core.calls).some((call) => call.method === "terminal.send")).toBeFalse();
  });

  it("tells agy's plan review at rest in its status events as in the snapshot, done on the turn that counts it with nothing new to draw, and its question blocked", async () => {
    const working = { app: "antigravity", state: "working" };
    const sub = await subscribeSetup([terminal("t1"), terminal("t2")], [
      { type: "pane.updated" }, { type: "pane.agent_status_changed", pane_id: "t1" }, { type: "pane.agent_status_changed", pane_id: "t2" },
    ], {
      extra: { hello: () => ({ version: "0.1.23" }) },
      initial: [terminal("t1", { status: working, turn: 1, labels: { "herdr.seen": "1" } }), terminal("t2", { status: working, turn: 1, labels: { "herdr.seen": "1" } })],
      stopOn: (frame) => frame.data?.["pane_id"] === "t1" && frame.data["agent_status"] === "working",
    });
    const blocked = (kind: string, msg: string) => ({ status: { app: "antigravity", state: "blocked", kind, msg }, status_ms: 1000 });
    sub.event(2, "status", "t1", blocked("permission", "Approve plan"));
    sub.event(3, "turn", "t1", { turn: 2, state: "blocked" });
    sub.event(4, "labels", "t1", { labels: { "herdr.seen": "2" } });
    sub.event(5, "status", "t2", blocked("question", "Approve plan"));
    sub.event(6, "status", "t1", { status: working });
    await sub.done;
    // the plan review's kind and message are not drawn, so neither it nor the reply after it asks for a fresh snapshot
    const layout = { event: "layout.updated", data: { type: "layout_updated" } };
    expect(sub.frames).toEqual([
      statusChanged("t1", "done", "agy"), statusChanged("t1", "idle", "agy"), layout,
      paneUpdated("t2"), statusChanged("t2", "blocked", "agy"), statusChanged("t1", "working", "agy"),
    ]);
  });

  it("types send_text into an attach at the terminal's own grid, and answers once hc took the attach's close", async () => {
    const { socket, cores } = await setup([terminal("t1", { cols: 90, rows: 20 })]);
    await paneSendText("t1", "héllo 한글", socket);
    expect(cores[0]!.calls.find((call) => call.method === "terminal.attach")?.params).toEqual({ terminal: "t1", cols: 90, rows: 20 });
    expect(cores[0]!.typed).toEqual([{ channel: 1, text: "héllo 한글" }]);
    expect(cores[0]!.closed).toEqual([1]);
  });

  /** Sets up a watch-only paint read test with configurable terminal.read and attach replyTail. */
  async function paintSetup(rows: number, read: Handler, replyTail: (channel: number) => Uint8Array | null) {
    const { socket, cores } = await setup([terminal("t1", { rows })], {
      "terminal.read": read,
      "terminal.attach": () => {
        const core = cores.at(-1)!, channel = core.channel();
        const tail = replyTail(channel);
        if (tail) core.replyTail = tail;
        return { channel, terminal: terminal("t1", { rows }) };
      },
    });
    return { socket, cores };
  }

  const rule = "\u2500".repeat(20);
  it.each([
    {
      name: "reads the screen's colors from a watch-only first paint, so Claude's grey suggestion is no draft (#2609)",
      rows: 4, checkAttach: true,
      paint: `\u0018\u001b[!p\u001b[?2026l\u001b[H\u001b[2Jolder 1\r\nolder 2\u001b[0m\r\n${"\n".repeat(4)}\u001b[H\u001b[2J`
        + `\u001b[?25l\u001b[3g\u001b[9G\u001bH\u001b[H\u001b[0m\u001b[38;2;136;136;136m${rule}\u001b[0m\r\n\u276f\u00a0\u001b[0m\u001b[7md\u001b[0m\u001b[2mo it\u001b[0m\r\n${rule}  \r\n`
        + "\u001b[4;1H\u001b[0m\u001b]2;claude\u001b\\\u001b[?9001l\u001b]7501;state=idle:app=claude-code\u001b\\",
      text: `older 2\n${rule}\n\u276f\u00a0do it\n${rule}`,
      expected: `older 2\u001b[0m\n\u001b[0m\u001b[38;2;136;136;136m${rule}\u001b[0m\n\u276f\u00a0\u001b[0m\u001b[7md\u001b[0m\u001b[2mo it\u001b[0m\n${rule}`,
    },
    {
      name: "reads the colors of a Claude Code a shell started on the alternate screen from that screen alone, never the shell's lines",
      rows: 5, checkAttach: false,
      paint: "\u0018\u001b[!p\u001b[?2026l\u001b[?1049l\u001b[?1047l\u001b[?47l\u001b[H\u001b[2J\u001b[?2004h\u001b[3g\u001b[9G\u001bH\u001b[H"
        + "\u001b[0m~/code \u276f claude\u001b[2;1H\u001b]2;claude\u001b\\\u001b[?1049h\u001b[!p\u001b[?1006h\u001b[?2004h\u001b[3g\u001b[9G\u001bH\u001b[H"
        + `\u001b[0m\r\n\u001b[38;2;136;136;136m${rule}\u001b[0m\r\n\u276f\u00a0\u001b[0m\u001b[7md\u001b[0m\u001b[2mo it\u001b[0m\r\n${rule}  \r\n`
        + "\u001b[5;1H\u001b[0m\u001b]2;claude\u001b\\\u001b[?9001l\u001b]7501;state=idle:app=claude-code\u001b\\",
      text: `\n${rule}\n\u276f\u00a0do it\n${rule}`,
      expected: `\u001b[0m\n\u001b[38;2;136;136;136m${rule}\u001b[0m\n\u276f\u00a0\u001b[0m\u001b[7md\u001b[0m\u001b[2mo it\u001b[0m\n${rule}`,
    },
  ])("$name", async ({ rows, checkAttach, paint, text, expected }) => {
    const { socket, cores } = await paintSetup(rows, () => ({ text, complete: true, how: "screen" }), (ch) => encodeFrame(ch, FRAME_DATA, paint));
    const live = (await paneRead({ paneId: "t1", source: "detection", format: "text" }, socket)).text;
    const colors = (await paneRead({ paneId: "t1", source: "visible", format: "ansi" }, socket)).text;
    expect(colors).toBe(expected);
    if (checkAttach) {
      expect(cores[0]!.calls.find((call) => call.method === "terminal.attach")?.params).toEqual({ terminal: "t1", cols: 100, rows, history: rows, observe: true });
      expect(cores[0]!.closed).toEqual([1]);
    }
    expect(viewportShowsLive(null, null, colors, live, live)).toBe(true);
    expect(claudeInputDraft(live, colors)).toBe(false);
  });

  it("leaves out the main screen's history as well, which hc 0.1.21 paints before a full-screen program's screen when the attach asks for history", () => {
    const paint = "\u0018\u001b[!p\u001b[?1049l\u001b[?1047l\u001b[?47l\u001b[H\u001b[2J\u001b[0mline1\r\nline2\u001b[0m\r\n\n\n\n\u001b[H\u001b[2J"
      + "\u001b[3g\u001b[9G\u001bH\u001b[H\u001b[0mline3\r\n$ claude\u001b[3;1H\u001b[0m\u001b]2;shell\u001b\\\u001b[?1049h\u001b[!p\u001b[3g\u001b[9G\u001bH\u001b[H"
      + "\r\n\u001b[0m\u276f\u00a0\u001b[2mdo it\u001b[0m\u001b[3;1H\u001b[0m\u001b]2;claude\u001b\\\u001b[?9001l";
    expect(paintedScreen(paint, 3)).toBe("\n\u001b[0m\u276f\u00a0\u001b[2mdo it\u001b[0m\u001b[0m");
  });

  it("reads no history of a terminal on the alternate screen, which hc would scroll and repaint for every viewer (#3128)", async () => {
    const preamble = "\u0018\u001b[!p\u001b[?2026l\u001b[?1004l\u001b[?1049l\u001b[?1047l\u001b[?47l\u001b[H\u001b[2J";
    const shell = "\u001b[?2004h\u001b[3g\u001b[9G\u001bH\u001b[H\u001b[0m$ codex\u001b[2;1H";
    const own = "\u001b[3g\u001b[H\u001b[1;1H\u001b[0m";
    const before = { alternate: "\u001b[?1049h", "after a shell": `${shell}\u001b[?1049h\u001b[!p`, "on its own": `${own}\u001b[?1049h\u001b[!p`, main: "", refused: "" };
    for (const shown of ["alternate", "after a shell", "on its own", "main", "refused"] as const) {
      const full = shown !== "main";
      const paint = `${preamble}${before[shown]}\u001b[H\u001b[0m\u203a Ask Codex\r\n\u001b[?9001l`;
      const { socket, cores } = await paintSetup(4,
        (params) => ({ text: params["lines"] ? "older\n\u203a Ask Codex" : "\u203a Ask Codex", complete: true, how: params["lines"] ? "history" : "screen" }),
        (ch) => { if (shown === "refused") throw Object.assign(new Error("lost"), { kind: "lost" }); return encodeFrame(ch, FRAME_DATA, paint); },
      );
      const read = await paneRead({ paneId: "t1", source: "recent", lines: 400, stripAnsi: true }, socket);
      expect(cores[0]!.calls.filter((call) => call.method === "terminal.read").map((call) => call.params["lines"])).toEqual([full ? 0 : 400]);
      expect(cores[0]!.calls.find((call) => call.method === "terminal.attach")?.params).toEqual({ terminal: "t1", cols: 100, rows: 4, history: 0, observe: true });
      expect(read.text).toBe(full ? "\u203a Ask Codex" : "older\n\u203a Ask Codex");
      expect(read.truncated).toBe(full);
    }
  });

  it("reads only the paint hc sends again once another machine's line is back, never the one the drop cut short", async () => {
    const reset = "\u0018\u001b[!p\u001b[?2026l\u001b[?1049l\u001b[?1047l\u001b[?47l\u001b[H\u001b[2J";
    const cut = `${reset}\u001b[3g\u001b[H\u001b[0m$ vim\u001b[2;1H\u001b[?1049h\u001b[!p\u001b[H\u001b[0mSTALE\r\n`;
    const lost = "\u0018\r\n[line to lab lost; reconnecting...]\r\n";
    const again = `${reset}\u001b[H\u001b[0m$ vim\r\n$ \u001b[32mback\u001b[0m\u001b[2;8H\u001b[?9001l`;
    const { socket, cores } = await paintSetup(4,
      (params) => ({ text: params["lines"] ? "older\n$ vim\n$ back" : "$ vim\n$ back", complete: true, how: params["lines"] ? "history" : "screen" }),
      (ch) => Buffer.concat([encodeFrame(ch, FRAME_DATA, cut), encodeFrame(ch, FRAME_DATA, lost + again)]),
    );
    expect((await paneRead({ paneId: "t1", source: "visible", format: "ansi" }, socket)).text).toBe("\u001b[0m$ vim\n$ \u001b[32mback\u001b[0m");
    const read = await paneRead({ paneId: "t1", source: "recent", lines: 400, stripAnsi: true }, socket);
    expect(cores[0]!.calls.filter((call) => call.method === "terminal.read").map((call) => call.params["lines"])).toEqual([400]);
    expect(read.text).toBe("older\n$ vim\n$ back");
  });

  it("answers a colored read with hc's plain text when the watch-only attach brings no screen", async () => {
    for (const ends of [true, false]) {
      const { socket, cores } = await paintSetup(4, () => ({ text: "\u276f do it", complete: true, how: "screen" }),
        (ch) => ends ? encodeFrame(ch, FRAME_CLOSE, JSON.stringify({ reason: "exited" })) : null);
      expect((await paneRead({ paneId: "t1", source: "visible", format: "ansi" }, socket)).text).toBe("\u276f do it");
      expect(cores[0]!.closed).toEqual(ends ? [] : [1]);
    }
  });

  it("keeps a trailing space drawn in a color, as OpenCode draws the space Tab typed after a skill", () => {
    const paint = "\u001b[H\u001b[2J@effect\u001b[38;5;4m \u001b[48;5;0m  \u001b[0m\r\ntyped \u001b[0m\u001b[7m \u001b[0m\r\n\u001b[?9001l";
    expect(paintedScreen(paint, 3)).toBe("@effect\u001b[38;5;4m \u001b[48;5;0m  \u001b[0m\ntyped\u001b[0m\u001b[7m\u001b[0m");
  });

  it("presses keys in order: typed runs together, runs of mode-dependent keys through hc's encoder", async () => {
    const { socket, cores } = await setup([terminal("t1")]);
    await paneSendKeys("t1", ["Escape", "ctrl+shift+left", "x", "alt+|", "Enter", "c-c", "alt+x"], socket);
    const core = cores[0]!;
    expect(core.typed.map((write) => write.text)).toEqual(["x\x1b|\r"]);
    expect(core.calls.filter((call) => call.method === "terminal.keys").map((call) => call.params["keys"])).toEqual([["escape", "ctrl+shift+left"], ["ctrl+c", "alt+x"]]);
    expect(core.calls.map((call) => call.method).filter((m) => m === "terminal.attach" || m === "terminal.keys")).toEqual(["terminal.keys", "terminal.attach", "terminal.keys"]);
  });

  it("replaces a socket file a killed server left behind", async () => {
    const { hc } = await setup([terminal("t1")]);
    const dir = temps.make("ovis-hc-dead-");
    const dead = join(dir, "herdr.sock");
    const gone = Bun.spawn([process.execPath, "-e", `Bun.listen({ unix: ${JSON.stringify(dead)}, socket: { data() {} } }); console.log("up")`], { stdout: "pipe" });
    await gone.stdout.getReader().read();
    gone.kill("SIGKILL");
    await gone.exited;
    expect(existsSync(dead)).toBe(true);
    const adapter = await startHerdrCoreAdapter(hc, dead);
    cleanups.push(() => adapter.stop());
    expect((await sessionSnapshot(dead)).panes.map((pane) => pane.pane_id)).toEqual(["t1"]);
  });

  it("refuses what only the Herdr app does, and a pane hc does not have, in herdr's codes", async () => {
    const { socket } = await setup([terminal("t1")]);
    expect(await errorCode(herdrRpc("pane.split", { target_pane_id: "t1", direction: "right" }, socket))).toBe("unsupported");
    expect(await errorCode(workspaceRename("s1", "x", socket))).toBe("unsupported");
    expect(await errorCode(tabRename("s1t1", "x", socket))).toBe("unsupported");
    expect(await errorCode(paneMoveToNewTab("t1", "hc-other", null, socket))).toBe("unsupported");
    expect(await errorCode(herdrRpc("tab.move", { tab_id: "s1t1", insert_index: 0 }, socket))).toBe("unsupported");
    expect(await errorCode(paneGet("t9", socket))).toBe("pane_not_found");
    expect(await errorCode(paneSendText("t9", "x", socket))).toBe("pane_not_found");
  });

  it("tells nothing about another hc machine's terminals and types into none of them (#2768)", async () => {
    const typed: unknown[] = [];
    const sub = await subscribeSetup(
      [terminal("t1"), terminal("vps/t2")],
      [{ type: "pane.created" }, { type: "layout.updated" }, { type: "pane.agent_status_changed", pane_id: "vps/t2" }],
      {
        initial: [terminal("vps/t2", { status: { app: "codex", state: "idle" } })],
        extra: { "terminal.attach": (params) => { typed.push(params["terminal"]); return { channel: sub.cores.at(-1)!.channel(), terminal: terminal("vps/t2") }; } },
      },
    );
    expect(await errorCode(paneSendText("vps/t2", "x", sub.socket))).toBe("pane_not_found");
    expect(typed).toEqual([]);
    sub.event(2, "created", "vps/t3", { address: "vps/t3", state: "live", turn: 0, labels: { "herdr.space": "spcRemote" } });
    sub.event(3, "status", "vps/t2", { status: { app: "codex", state: "working" } });
    sub.event(4, "labels", "vps/t2", { labels: { "herdr.seen": "0" } });
    sub.event(5, "finished", "vps/t2", { reason: "exited", exit_code: 0 });
    // the other machine's own Herdr app document, as hc tells it: its machine, no terminal
    sub.core.notify(sub.channel, "event", { seq: 6, type: "doc", machine: "vps", data: { name: "herdr-app", version: 1 } });
    sub.event(7, "created", "t4", { address: "t4", state: "live", turn: 0 });
    sub.missed(8);
    await sub.ended;
    expect(sub.frames).toEqual([{ event: "pane.created", data: { type: "pane_created", pane_id: "t4" } }]);
  });

  it("streams status for the subscribed panes only, a finish as herdr's exit and close (a kill as a close alone), and ends on hc's missed", async () => {
    const sub = await subscribeSetup([terminal("t1"), terminal("t2")], [{ type: "pane.created" }, { type: "pane.agent_status_changed", pane_id: "t1" }]);
    sub.event(2, "status", "t2", { status: { app: "codex", state: "working" } });
    sub.event(3, "status", "t1", { status: { app: "claude-code", state: "working" } });
    sub.event(4, "status", "t1", { status: { app: "omp", state: "error" } });
    sub.event(5, "title", "t1", { title: "spinner" });
    sub.event(6, "finished", "t1", { reason: "exited", exit_code: 0 });
    // a terminal.kill (the Herdr app closing its tab) is herdr's pane.close: closed, never exited
    sub.event(7, "finished", "t2", { reason: "killed", exit_code: null, signal: 1 });
    sub.missed(9);
    await sub.ended;
    expect(sub.frames).toEqual([
      statusChanged("t1", "working", "claude"),
      statusChanged("t1", "unknown", "omp"),
      { event: "pane.exited", data: { type: "pane_exited", pane_id: "t1" } },
      { event: "pane.closed", data: { type: "pane_closed", pane_id: "t1" } },
      { event: "pane.closed", data: { type: "pane_closed", pane_id: "t2" } },
    ]);
    expect(sub.core.closed).toContain(sub.channel);
  });

  // hc 0.1.17 on old-desktop, 2026-11-08: Letta Code reports nothing, and hc tells each new program in front as a `foreground` event
  it("names an agent that reports nothing from the process in front, in its status and as that process changes", async () => {
    const letta = { pid: 11, name: "node", argv: ["node", "/home/u/npm/node_modules/.bin/letta"] };
    const sub = await subscribeSetup([terminal("t1")], [{ type: "pane.updated" }, { type: "pane.agent_status_changed", pane_id: "t1" }], {
      initial: [terminal("t1", { argv: ["bash"], foreground: letta })],
    });
    sub.event(2, "status", "t1", { status: { state: "working" } });
    sub.event(3, "foreground", "t1", { ...letta, pid: 12 });
    sub.event(4, "foreground", "t1", { pid: 13, name: "bash", argv: ["bash"] });
    sub.event(5, "foreground", "t1", { pid: 14, name: "devin", argv: ["devin"] });
    sub.missed(9);
    await sub.ended;
    expect(sub.frames).toEqual([
      statusChanged("t1", "working", "letta"), paneUpdated("t1"),
      statusChanged("t1", "working", null), paneUpdated("t1"),
      statusChanged("t1", "working", "devin"),
    ]);
  });

  // letta-code 0.34.44 on old-desktop, 2026-11-08: its title carries a spinner frame while a turn runs
  it("asks for a fresh snapshot when a Letta that reports nothing starts or stops its spinner title, and only then", async () => {
    const letta = { pid: 11, name: "letta", argv: ["letta"] };
    const sub = await subscribeSetup([terminal("t1"), terminal("t2")], [{ type: "pane.updated" }], {
      initial: [
        terminal("t1", { foreground: letta, title: "Tutor" }),
        terminal("t2", { foreground: letta, title: "Tutor", status: { app: "letta", state: "idle" } }),
        terminal("t3", { foreground: letta, title: "Tutor", status: { app: "letta", state: "error" } }),
      ],
    });
    sub.event(2, "title", "t1", { title: "⠋ Tutor" });
    sub.event(3, "title", "t1", { title: "⠙ Tutor" });
    sub.event(4, "title", "t1", { title: "Tutor" });
    sub.event(5, "title", "t2", { title: "⠋ Tutor" });
    sub.event(6, "title", "t3", { title: "⠋ Tutor" });
    sub.missed(9);
    await sub.ended;
    expect(sub.frames).toEqual([paneUpdated("t1"), paneUpdated("t1"), paneUpdated("t3")]);
  });

  it("asks for a fresh snapshot when a report's kind, message or progress changes, and only then", async () => {
    const sub = await subscribeSetup([terminal("t1")], [{ type: "pane.updated" }]);
    const status = (seq: number, s: Record<string, unknown>) => sub.event(seq, "status", "t1", { status: s });
    status(2, { app: "codex", state: "working" });
    status(3, { app: "codex", state: "blocked", kind: "permission", msg: "Allow bash?" });
    status(4, { app: "codex", state: "blocked", kind: "permission", msg: "Allow bash?" });
    status(5, { app: "codex", state: "working", progress: 40 });
    status(6, { app: "codex", state: "working", progress: 40, msg: "Reading files", kind: "question" });
    status(61, { app: "codex", state: "working", progress: 41 });
    status(7, { app: "codex", state: "idle" });
    sub.missed(8);
    await sub.ended;
    expect(sub.frames).toEqual([paneUpdated(), paneUpdated(), paneUpdated(), paneUpdated()]);
  });

  it("hears a message or progress that was there as the stream started go away", async () => {
    const sub = await subscribeSetup([terminal("t1")], [{ type: "pane.updated" }], {
      initial: [{ ...terminal("t1"), status: { app: "codex", state: "blocked", kind: "permission", msg: "Allow bash?" } }],
    });
    sub.event(2, "status", "t1", { status: { app: "codex", state: "working" } });
    sub.missed(3);
    await sub.ended;
    expect(sub.frames).toEqual([paneUpdated()]);
  });

  it("acknowledges before an event bundled with the hc subscribe response", async () => {
    const { socket, cores } = await setup([terminal("t1")], {
      "events.subscribe": () => ({ channel: cores[0]!.channel(), seq: 1, terminals: [] }),
    });
    await sessionSnapshot(socket);
    cores[0]!.replyTail = encodeFrame(1, FRAME_DATA, `${JSON.stringify({ method: "event", params: { type: "created", terminal: "t1" } })}\n`);
    const order: (string | undefined)[] = [];
    const received = Promise.withResolvers<EventFrame>();
    const subscription = subscribeEvents([{ type: "pane.created" }], {
      onStarted: () => order.push("ack"),
      onEvent: (event) => { order.push(event.event); received.resolve(event); },
      onError: (error) => received.reject(error),
    }, socket);
    cleanups.push(() => subscription.close());
    expect(await received.promise).toEqual({ event: "pane.created", data: { type: "pane_created", pane_id: "t1" } });
    expect(order).toEqual(["ack", "pane.created"]);
  });

  it("tells a finish past herdr.seen as done on its turn, and a look from any client as idle", async () => {
    const working = { app: "claude-code", state: "working" }, idle = { status: { app: "claude-code", state: "idle" } };
    const observed: [string, number, string | undefined][] = [];
    const sub = await subscribeSetup([terminal("t1"), terminal("t2")], [
      { type: "pane.agent_status_changed", pane_id: "t1" }, { type: "pane.agent_status_changed", pane_id: "t2" },
    ], {
      initial: [terminal("t1", { status: working, turn: 1, labels: { "herdr.seen": "1" } }), terminal("t2", { status: working, turn: 4 })],
      observeSeen: (address, turn, labels) => observed.push([address, turn, labels["herdr.seen"]]),
      stopOn: (_f, frames) => frames.length === 6,
    });
    sub.event(2, "status", "t1", idle);
    sub.event(3, "turn", "t1", { turn: 2, state: "idle" });
    sub.event(4, "labels", "t1", { labels: { "herdr.seen": "2" } });
    sub.event(5, "labels", "t1", { labels: { "herdr.seen": "2", "herdr.pinned": "1" } });
    sub.event(6, "labels", "t1", { labels: { "herdr.seen": "1" } });
    sub.event(7, "status", "t2", idle);
    sub.event(8, "turn", "t2", { turn: 5, state: "idle" });
    sub.event(9, "labels", "t2", { labels: { "herdr.seen": "5" } });
    sub.event(10, "status", "t2", { status: working });
    await sub.done;
    expect(sub.frames).toEqual([
      statusChanged("t1", "done", "claude"), statusChanged("t1", "idle", "claude"), statusChanged("t1", "done", "claude"),
      statusChanged("t2", "done", "claude"), statusChanged("t2", "idle", "claude"), statusChanged("t2", "working", "claude"),
    ]);
    expect(observed).toEqual([["t1", 1, "1"], ["t2", 4, undefined], ["t1", 2, "1"], ["t1", 2, "2"], ["t1", 2, "2"], ["t1", 2, "1"], ["t2", 5, undefined], ["t2", 5, "5"]]);
  });

  it("marks a terminal seen at its turn, only to raise it or where it is missing, once per turn unless it is shown again", async () => {
    const terminals = [
      terminal("t1", { turn: 3, labels: { "herdr.seen": "1" } }),
      terminal("t2", { turn: 3, labels: { "herdr.seen": "3" } }),
      terminal("t3", { turn: 2 }),
      terminal("t4", { turn: 5, state: "finished" }),
      terminal("t5", { turn: 3, labels: { "herdr.seen": "3" } }),
    ];
    const written: unknown[] = [];
    const { hc } = await setup(terminals, { "terminal.label": (params) => { written.push(params); return terminals[0]; } });
    const marker = new SeenMarker(hc);
    for (const address of ["t1", "t2", "t3", "t4"]) await marker.mark(address);
    terminals[0]!.labels = { "herdr.seen": "2" };
    await marker.mark("t1");
    await marker.mark("t1", true);
    terminals[1]!.labels = { "herdr.seen": "2" };
    await marker.mark("t2");
    marker.observe("t5", 3, { "herdr.seen": "3" });
    terminals[4]!.labels = { "herdr.seen": "2" };
    await marker.mark("t5");
    await marker.mark("t5", true);
    terminals[0]!.turn = 4;
    await Promise.all([marker.mark("t1"), marker.mark("t1")]);
    expect(written).toEqual([
      { terminal: "t1", labels: { "herdr.seen": "3" } }, { terminal: "t3", labels: { "herdr.seen": "2" } },
      { terminal: "t1", labels: { "herdr.seen": "3" } }, { terminal: "t5", labels: { "herdr.seen": "3" } },
      { terminal: "t1", labels: { "herdr.seen": "4" } },
    ]);
  });

  it("shows a turn ended since it first saw an unlabeled terminal as done in the snapshot, and a look elsewhere as idle", async () => {
    const t1 = terminal("t1", { status: { app: "claude-code", state: "idle" }, turn: 2 });
    const { socket } = await setup([t1]);
    expect((await sessionSnapshot(socket)).panes[0]!.agent_status).toBe("idle");
    t1.turn = 3;
    expect((await sessionSnapshot(socket)).panes[0]!.agent_status).toBe("done");
    t1.labels = { "herdr.seen": "3" };
    expect((await sessionSnapshot(socket)).panes[0]!.agent_status).toBe("idle");
  });

  it("binds an OpenCode pane to the named session its terminal title shows, through rest, a background tab, a switch and its exit", async () => {
    const t1 = terminal("t1", { title: "OC | first", status: opencodeState("working"), records: { ses_first: opencodeState("working") } });
    const { socket } = await setup([t1]);
    const session = async () => (await sessionSnapshot(socket)).panes[0]!.agent_session ?? null;
    expect(await session()).toEqual(opencodeReported("ses_first"));
    // OpenCode clears a session's record once it rests: the pane still shows it
    t1.status = opencodeState("idle"); t1.records = {};
    expect(await session()).toEqual(opencodeReported("ses_first"));
    t1.status = opencodeState("working"); t1.records = { ses_second: opencodeState("working") };
    expect(await session()).toEqual(opencodeReported("ses_first"));
    t1.status = opencodeState("idle"); t1.records = {}; t1.title = "OC | second";
    expect(await session()).toEqual(opencodeReported("ses_second"));
    t1.title = "OpenCode";
    expect(await session()).toBeNull();
    t1.title = "OC | third";
    expect(await session()).toBeNull();
    t1.records = { ses_twinA: opencodeState("working") }; t1.title = "OC | twin";
    expect(await session()).toBeNull();
    t1.title = "OC | first"; t1.status = null;
    expect(await session()).toBeNull();
    t1.status = opencodeState("idle");
    expect(await session()).toBeNull();
  });

  it("keeps an OpenCode pane's named sessions in its label, so a pane resting through a restart of Ovis still shows its session", async () => {
    const t1 = terminal("t1", { title: "OC | first", status: opencodeState("working"), records: { ses_first: opencodeState("working") } });
    const t2 = terminal("t2", { title: "OC | second", status: opencodeState("idle"), labels: { "ovis.opencode": "ses_first ses_second" } });
    const t3 = terminal("t3", { title: "OC | third", status: null, labels: { "ovis.opencode": "ses_third" } });
    const terminals = [t1, t2, t3];
    const rec = labelRecorder(terminals);
    const { socket } = await setup(terminals, { "terminal.label": rec.handler });
    const sessions = async () => (await sessionSnapshot(socket)).panes.map((pane) => pane.agent_session ?? null);
    expect(await sessions()).toEqual([opencodeReported("ses_first"), opencodeReported("ses_second"), null]);
    await rec.writes(2);
    expect(rec.written).toEqual([{ terminal: "t1", labels: { "ovis.opencode": "ses_first" } }, { terminal: "t3", labels: { "ovis.opencode": "" } }]);
    t1.status = null;
    expect(await sessions()).toEqual([null, opencodeReported("ses_second"), null]);
    await rec.writes(3);
    expect(rec.written.at(-1)).toEqual({ terminal: "t1", labels: { "ovis.opencode": "" } });
    t3.status = opencodeState("idle"); t3.labels = { "ovis.opencode": "ses_third" };
    expect((await sessions())[2]).toBeNull();
  });

  it("keeps in the label every session the pane can still be bound to, not only the newest", async () => {
    const t1 = terminal("t1", { title: "OC | first", status: opencodeState("working"), records: {} });
    const rec = labelRecorder([t1]);
    const { socket } = await setup([t1], { "terminal.label": rec.handler });
    const named = Array.from({ length: 9 }, (_, index) => `ses_${index}`);
    for (const id of named) {
      t1.records = { [id]: opencodeState("working") };
      await sessionSnapshot(socket);
    }
    await rec.writes(9);
    expect(rec.written.at(-1)).toEqual({ terminal: "t1", labels: { "ovis.opencode": named.join(" ") } });
  });

  it("drops an OpenCode label write still queued once stopped, so none opens a line to hc after the server closed it", async () => {
    const written: unknown[] = [];
    const first = Promise.withResolvers<void>();
    const labels = sessionLabeler({
      call: (async (_method: string, params: unknown) => {
        written.push(params);
        if (written.length === 1) await first.promise;
      }) as unknown as HcConnection["call"],
    });
    labels.label("t1", "", ["ses_first"]);
    labels.label("t1", "", ["ses_first", "ses_second"]);
    await Promise.resolve();
    expect(written).toEqual([{ terminal: "t1", labels: { "ovis.opencode": "ses_first" } }]);
    labels.stop();
    first.resolve();
    labels.label("t2", "", ["ses_third"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(written).toHaveLength(1);
  });

  it("drains accepted OpenCode label writes on orderly shutdown, accepting no more writes", async () => {
    const written: string[] = [];
    const started = Promise.withResolvers<void>(), first = Promise.withResolvers<void>();
    const call = async (_method: string, { labels }: { labels: Record<string, string> }) => {
      written.push(labels["ovis.opencode"] ?? "");
      if (written.length === 1) { started.resolve(); await first.promise; }
    };
    const labels = sessionLabeler({ call: call as HcConnection["call"] });
    labels.label("t1", "", ["ses_first"]);
    await started.promise;
    labels.label("t1", "", ["ses_first", "ses_second"]);
    const stopping = labels.stop({ drain: true });
    labels.label("t2", "", ["ses_third"]);
    first.resolve();
    await stopping;
    expect(written).toEqual(["ses_first", "ses_first ses_second"]);
  });

  it("stops draining after its deadline without sending the next queued OpenCode label", async () => {
    const written: string[] = [];
    const started = Promise.withResolvers<void>(), first = Promise.withResolvers<void>();
    const call = async (_method: string, { labels }: { labels: Record<string, string> }) => {
      written.push(labels["ovis.opencode"] ?? "");
      started.resolve();
      await first.promise;
    };
    const labels = sessionLabeler({ call: call as HcConnection["call"] });
    jest.useFakeTimers();
    try {
      labels.label("t1", "", ["ses_first"]);
      await started.promise;
      labels.label("t1", "", ["ses_first", "ses_second"]);
      let stopped = false;
      void Promise.resolve(labels.stop({ drain: true })).then(() => { stopped = true; });
      jest.advanceTimersByTime(499);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(stopped).toBe(false);
      jest.advanceTimersByTime(1);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(stopped).toBe(true);
      first.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(written).toEqual(["ses_first"]);
    } finally { first.resolve(); jest.useRealTimers(); }
  });

  it("remembers an OpenCode session a status event named, for a turn that ended before any snapshot", async () => {
    const t1 = terminal("t1", { title: "OC | short", status: opencodeState("idle") });
    const sub = await subscribeSetup([t1], [{ type: "pane.agent_status_changed", pane_id: "t1" }], {
      initial: [t1], stopOn: (_f, frames) => frames.length === 2,
    });
    sub.event(2, "status", "t1", { status: opencodeState("working"), records: { ses_short: opencodeState("working") } });
    sub.event(3, "status", "t1", { status: opencodeState("idle"), records: {} });
    sub.event(4, "status", "t1", { status: opencodeState("blocked"), records: {} });
    await sub.done;
    expect(sub.frames.map((f) => f.data?.["agent_status"])).toEqual(["working", "blocked"]);
    expect((await sessionSnapshot(sub.socket)).panes[0]!.agent_session).toEqual(opencodeReported("ses_short"));
  });

  it("fails what waited on a line to hc that ended, and opens a new one for the next call", async () => {
    const { socket, cores } = await setup([terminal("t1")]);
    await sessionSnapshot(socket);
    cores[0]!.kill();
    await cores[0]!.exited;
    expect((await sessionSnapshot(socket)).panes.map((pane) => pane.pane_id)).toEqual(["t1"]);
    expect(cores).toHaveLength(2);
  });

  it("answers connect_failed while hc cannot be started, and starts it for the next request", async () => {
    const dir = temps.make("ovis-hc-");
    const socket = adapterAddress(dir);
    let started = false;
    const hc = new HcConnection(() => {
      if (!started) throw new HcError("closed", "hc could not be started");
      return new FakeCore({ "terminal.list": () => ({ terminals: [terminal("t1")], hidden_finished: 0 }), "doc.get": () => ({ value: LAYOUT, version: 1 }) });
    });
    const adapter = await startHerdrCoreAdapter(hc, socket);
    cleanups.push(() => { adapter.stop(); hc.close(); });
    const refused = { code: "connect_failed", message: "hc could not be started" };
    await expect(sessionSnapshot(socket)).rejects.toMatchObject(refused);
    await expect(ping(socket)).rejects.toMatchObject(refused);
    started = true;
    expect((await sessionSnapshot(socket)).panes.map((pane) => pane.pane_id)).toEqual(["t1"]);
  });

  it.each([["without", ""], ["with", "\n"]] as const)("closes an oversized event line across frames %s a newline with an error", async (_label, newline) => {
    const sub = await subscribeSetup([terminal("t1")], [{ type: "pane.created" }]);
    sub.core.data(sub.channel, " ".repeat(3 * 1024 * 1024));
    sub.core.data(sub.channel, " ".repeat(1024 * 1024 + 1) + newline);
    await sub.ended;
    expect(sub.errors.map((error) => error instanceof HerdrError ? error.code : error.name)).toEqual(["bad_frame"]);
    expect(sub.frames).toEqual([]);
    expect(sub.core.closed).toEqual([sub.channel]);
  });

  describe("herdr-core adapter, new and closed terminals", () => {
    async function living(start: HcTerminal[], extra: Record<string, Handler> = {}, pc: Pick<AdapterOptions, "terminalEnv"> = {}) {
      const terminals = [...start], runs: Record<string, unknown>[] = [], ends: string[] = [];
      let next = terminals.length + 1;
      const ready = await setup(terminals, {
        "terminal.run": (params) => {
          runs.push(params);
          const record = terminal(`t${next++}`, { cwd: typeof params["cwd"] === "string" ? params["cwd"] : "/home/u", labels: params["labels"] as Record<string, string> });
          terminals.push(record);
          return record;
        },
        "terminal.kill": (params) => {
          ends.push(`kill ${String(params["terminal"])}`);
          const found = terminals.find((entry) => entry.address === params["terminal"]);
          if (!found) throw new Error("no terminal");
          found.state = "finished";
          return found;
        },
        "terminal.rm": (params) => {
          ends.push(`rm ${String(params["terminal"])}`);
          terminals.splice(terminals.findIndex((entry) => entry.address === params["terminal"]), 1);
          return { removed: params["terminal"] };
        },
        ...extra,
      }, undefined, undefined, pc);
      return { ...ready, runs, ends };
    }

    function prependPath(bin: string) {
      const prev = process.env["PATH"];
      process.env["PATH"] = `${bin}:${prev ?? ""}`;
      cleanups.push(() => { if (prev === undefined) delete process.env["PATH"]; else process.env["PATH"] = prev; });
    }

    function repository() {
      const dir = realpathSync(temps.make("ovis-hc-worktree-"));
      const repo = join(dir, "app");
      const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=ovis test", "-c", "user.email=test@example.invalid", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      const gitOk = (...args: string[]) => expect(git(...args).exitCode).toBe(0);
      gitOk("init", "-q", "-b", "main", repo);
      writeFileSync(join(repo, "README.md"), "worktree fixture\n");
      gitOk("-C", repo, "add", "README.md");
      gitOk("-C", repo, "commit", "-q", "-m", "fixture");
      return { dir, repo, git, gitOk };
    }

    function gitBefore236(dir: string, before231 = false) {
      const real = Bun.which("git")!, bin = join(dir, "git-2.34");
      mkdirSync(bin);
      writeFileSync(join(bin, "git"), [
        "#!/bin/sh", "list=0", 'for arg in "$@"; do', '  [ "$arg" = list ] && list=1',
        '  if [ "$list" = 1 ] && [ "$arg" = -z ]; then', '    : > "$0.rejected"',
        "    printf '%s\\n' \"error: unknown switch \\`z'\" 'usage: git worktree add [<options>] <path> [<commit-ish>]' '   or: git worktree list [<options>]' >&2",
        "    exit 129", "  fi", "done",
        ...(before231 ? ['for arg in "$@"; do', '  if [ "$arg" = --path-format=absolute ]; then', "    echo --path-format=absolute", '    for kept do shift; [ "$kept" = --path-format=absolute ] || set -- "$@" "$kept"; done', "    break", "  fi", "done"] : []),
        `exec '${real}' "$@"`, "",
      ].join("\n"), { mode: 0o755 });
      prependPath(bin);
    }

    function gitHeld(dir: string): () => void {
      const real = Bun.which("git")!, bin = join(dir, "git-held");
      mkdirSync(bin);
      const hold = join(bin, "hold");
      expect(Bun.spawnSync(["mkfifo", hold]).exitCode).toBe(0);
      const writer = openSync(hold, constants.O_RDWR);
      writeFileSync(join(bin, "git"), ["#!/bin/sh", `case " $* " in *" rev-parse "*) [ -p '${hold}' ] && cat '${hold}' > /dev/null 2>&1 ;; esac`, `exec '${real}' "$@"`, ""].join("\n"), { mode: 0o755 });
      prependPath(bin);
      let held = true;
      const release = () => { if (!held) return; held = false; rmSync(hold); closeSync(writer); };
      cleanups.push(release);
      return release;
    }

    const labeling = (start: HcTerminal[], extra: Record<string, Handler> = {}) => living(start, {
      ...NO_DOC,
      "terminal.label": (params) => {
        const found = start.find((entry) => entry.address === params["terminal"])!;
        found.labels = { ...found.labels, ...(params["labels"] as Record<string, string>) };
        return found;
      },
      ...extra,
    });

    const mutableHandlers = (terminals: HcTerminal[], extra: Record<string, Handler> = {}): Record<string, Handler> => {
      const find = (params: Record<string, unknown>) => terminals.find((entry) => entry.address === params["terminal"]) ?? (() => { throw new Error("no terminal"); })();
      return {
        "terminal.list": () => ({ terminals, hidden_finished: 0 }), "terminal.get": find,
        "terminal.kill": (params) => Object.assign(find(params), { state: "finished" }),
        "terminal.rm": (params) => { terminals.splice(terminals.indexOf(find(params)), 1); return { removed: params["terminal"] }; },
        ...extra,
      };
    };

    it("refuses to delete B when the question named A at the same workspace address", async () => {
      const { dir, repo, gitOk } = repository();
      const a = join(dir, "a"), b = join(dir, "b");
      gitOk("-C", repo, "worktree", "add", "-q", "-b", "a", a);
      gitOk("-C", repo, "worktree", "add", "-q", "-b", "b", b);
      const { socket } = await labeling([labeled("t1", "S", "T", { cwd: b })]);
      await expect(herdrRpc("worktree.remove", { workspace_id: "S", expected_core: "c1", expected_checkout: a }, socket))
        .rejects.toMatchObject({ code: "worktree_target_changed" });
      expect([existsSync(a), existsSync(b)]).toEqual([true, true]);
    });

    it("does not create a branch on another core with the same workspace address", async () => {
      const { dir, repo, git } = repository();
      const checkout = join(dir, "misdirected");
      const { socket } = await labeling([labeled("t1", "S", "T", { cwd: repo })]);
      await expect(herdrRpc("worktree.create", { workspace_id: "S", branch: "misdirected", path: checkout, expected_core: "other-core" }, socket))
        .rejects.toMatchObject({ code: "worktree_other_core", message: "The Ovis server serves another core" });
      expect(existsSync(checkout)).toBeFalse();
      expect(git("-C", repo, "show-ref", "--verify", "--quiet", "refs/heads/misdirected").exitCode).toBe(1);
    });

    it("makes, lists, opens and removes a worktree with git on a core Ovis lays out, grouped under the repository's workspace", async () => {
      const { dir, repo } = repository();
      const { socket } = await labeling([labeled("t1", "S", "T", { cwd: repo })]);
      expect((await ping(socket)).layout?.worktrees).toBeTrue();
      const listed = await worktreeList("S", socket);
      expect(listed.source).toMatchObject({ repo_root: repo, repo_name: "app", source_checkout_path: repo, source_workspace_id: "S" });
      expect(listed.worktrees).toEqual([expect.objectContaining({ path: repo, branch: "main", is_linked_worktree: false, open_workspace_id: "S" })]);

      const checkout = join(dir, "checkouts", "feature-x");
      const created = await worktreeCreate({ workspaceId: "S", branch: "feature/x", path: checkout }, socket);
      expect(existsSync(join(checkout, "README.md"))).toBeTrue();
      expect(created).toMatchObject({ type: "worktree_created", workspace: { label: "feature-x" }, worktree: { path: checkout, branch: "feature/x", is_linked_worktree: true, open_workspace_id: created.workspace.workspace_id } });
      expect((await sessionSnapshot(socket)).workspaces.map((w) => [w.workspace_id, w.worktree?.is_linked_worktree, w.worktree?.repo_root]))
        .toEqual([["S", false, repo], [created.workspace.workspace_id, true, repo]]);

      expect(await worktreeOpen({ workspaceId: "S", path: checkout }, socket)).toMatchObject({ type: "worktree_opened", already_open: true, workspace: { workspace_id: created.workspace.workspace_id } });
      await expect(workspaceClose("S", socket)).rejects.toMatchObject({ code: "workspace_group_close_required" });

      writeFileSync(join(checkout, "unsaved.txt"), "dirty\n");
      await expect(worktreeRemove(created.workspace.workspace_id, false, socket)).rejects.toMatchObject({ code: "dirty_worktree_requires_force" });
      expect(existsSync(checkout)).toBeTrue();
      expect(await worktreeRemove(created.workspace.workspace_id, true, socket)).toMatchObject({ type: "worktree_removed", path: checkout, forced: true });
      expect(existsSync(checkout)).toBeFalse();
      expect((await sessionSnapshot(socket)).workspaces.map((w) => w.workspace_id)).toEqual(["S"]);
    });

    it("keeps to what git and the layout say: nested repositories, moved checkouts, quoted paths and the app's cores", async () => {
      const { dir, gitOk } = repository();
      const repo = join(dir, "앱");
      expect(Bun.spawnSync(["mv", join(dir, "app"), repo]).exitCode).toBe(0);
      const nested = join(repo, "nested");
      gitOk("init", "-q", "-b", "main", nested);
      const { socket } = await labeling([labeled("t1", "N", "T", { cwd: nested }), labeled("t2", "S", "U", { cwd: repo })]);
      expect((await worktreeList("S", socket)).source).toMatchObject({ repo_root: repo, source_checkout_path: repo, source_workspace_id: "S" });
      const created = await worktreeCreate({ workspaceId: "S", branch: "moved", path: join(dir, "old") }, socket);
      expect((await sessionSnapshot(socket)).workspaces.map((w) => [w.workspace_id, w.worktree?.repo_root ?? null])).toEqual([["N", nested], ["S", repo], [created.workspace.workspace_id, repo]]);
      gitOk("-C", repo, "worktree", "move", join(dir, "old"), join(dir, "new"));
      await expect(worktreeRemove(created.workspace.workspace_id, true, socket)).rejects.toMatchObject({ code: "worktree_not_found" });
      gitOk("-C", repo, "worktree", "add", "-q", "-b", "other", join(dir, "old"));
      await expect(worktreeRemove(created.workspace.workspace_id, true, socket)).rejects.toMatchObject({ code: "worktree_not_found" });
      expect([existsSync(join(dir, "new", "README.md")), existsSync(join(dir, "old", "README.md"))]).toEqual([true, true]);
      const again = await worktreeCreate({ workspaceId: "S", branch: "first", path: join(dir, "again") }, socket);
      gitOk("-C", repo, "worktree", "remove", join(dir, "again"));
      gitOk("-C", repo, "worktree", "add", "-q", "-b", "second", join(dir, "again"));
      await expect(worktreeRemove(again.workspace.workspace_id, true, socket)).rejects.toMatchObject({ code: "worktree_not_found" });
      expect(existsSync(join(dir, "again", "README.md"))).toBeTrue();
      gitOk("-C", repo, "branch", "kept");
      expect(await worktreeCreate({ workspaceId: "S", branch: "kept", base: "main", path: join(dir, "kept") }, socket)).toMatchObject({ worktree: { branch: "kept" } });

      const app = await living([terminal("t1", { cwd: repo })]);
      expect((await ping(app.socket)).layout?.worktrees).toBeFalse();
      await expect(worktreeCreate({ workspaceId: "s1", branch: "app", path: join(dir, "app-wt") }, app.socket)).rejects.toMatchObject({ code: "unsupported" });
      expect(existsSync(join(dir, "app-wt"))).toBeFalse();
    });

    it("refuses a worktree from a linked checkout and a folder outside git, as herdr does", async () => {
      const { dir, repo, gitOk } = repository();
      const linked = join(dir, "linked");
      gitOk("-C", repo, "worktree", "add", "-q", "-b", "linked", linked);
      const { socket, runs } = await labeling([labeled("t1", "L", "T", { cwd: linked }), labeled("t2", "P", "U", { cwd: dir })]);
      await expect(worktreeCreate({ workspaceId: "L", branch: "other", path: join(dir, "other") }, socket)).rejects.toMatchObject({ code: "linked_worktree_source" });
      expect((await worktreeList("L", socket)).source).toMatchObject({ source_checkout_path: linked, source_workspace_id: null });
      await expect(worktreeList("P", socket)).rejects.toMatchObject({ code: "not_git_worktree" });
      expect(existsSync(join(dir, "other"))).toBeFalse();
      gitOk("init", "-q", "-b", "main", join(dir, "empty"));
      const empty = await labeling([labeled("t1", "E", "T", { cwd: join(dir, "empty") })]);
      await expect(worktreeCreate({ workspaceId: "E", branch: "first", path: join(dir, "first") }, empty.socket)).rejects.toMatchObject({ code: "worktree_create_failed", message: expect.stringMatching(/invalid reference: HEAD\b/u) });
      expect(existsSync(join(dir, "first"))).toBeFalse();
      expect([...runs, ...empty.runs]).toEqual([]);
    });

    it("nests a checkout no label claims under its repository's workspace by git, on a core Ovis lays out and on one the Herdr app arranges (#3781)", async () => {
      const { dir, repo, gitOk } = repository();
      const linked = join(dir, "checkouts", "feature-x");
      gitOk("-C", repo, "worktree", "add", "-q", "-b", "feature/x", linked);
      mkdirSync(join(linked, "src"));
      mkdirSync(join(dir, "plain"));
      const start = () => [labeled("t1", "S", "T", { cwd: repo }), labeled("t2", "W", "U", { cwd: join(linked, "src") }), labeled("t3", "P", "V", { cwd: join(dir, "plain") }), labeled("t4", "S2", "X", { cwd: repo })];
      const head = { repo_key: realpathSync(join(repo, ".git")), repo_name: "app", repo_root: repo, checkout_path: repo, is_linked_worktree: false };
      for (const core of [await labeling(start()), await living(start())]) {
        const shown = await sessionSnapshot(core.socket);
        const factsOf = (address: string) => shown.workspaces.find((w) => w.workspace_id === shown.panes.find((p) => p.pane_id === address)?.workspace_id)?.worktree ?? null;
        const drawn = { ...head, git_id: expect.any(String) };
        expect([factsOf("t1"), factsOf("t2"), factsOf("t3")]).toEqual([drawn, { ...drawn, checkout_path: linked, is_linked_worktree: true }, null]);
        expect(core.runs).toEqual([]);
      }
      const grouped = await labeling(start());
      await expect(workspaceClose("S", grouped.socket)).rejects.toMatchObject({ code: "workspace_group_close_required" });
      await workspaceClose("S", grouped.socket, true);
      expect(grouped.ends).toEqual(["kill t1", "kill t2", "kill t4", "rm t1", "rm t2", "rm t4"]);
      const opening = start();
      await worktreeCreate({ workspaceId: "S", branch: "next", path: join(dir, "next") }, (await labeling(opening)).socket);
      expect(JSON.parse(opening[0]!.labels!["ovis.worktree"]!)).toMatchObject({ checkout_path: repo, is_linked_worktree: false, git_id: expect.any(String) });
      const replacing = await labeling(start());
      await sessionSnapshot(replacing.socket);
      gitOk("-C", repo, "worktree", "remove", linked);
      gitOk("-C", repo, "worktree", "add", "-q", "-b", "feature/y", linked);
      mkdirSync(join(linked, "src"));
      await expect(worktreeRemove("W", true, replacing.socket)).rejects.toMatchObject({ code: "worktree_not_found" });
      expect(existsSync(linked)).toBeTrue();
      const moving = start();
      const removing = await labeling(moving);
      await sessionSnapshot(removing.socket);
      moving[1]!.foreground = { pid: 12, name: "bash", cwd: repo };
      expect((await sessionSnapshot(removing.socket)).workspaces.find((w) => w.workspace_id === "W")?.worktree).toMatchObject({ checkout_path: linked, is_linked_worktree: true });
      expect(await worktreeRemove("W", false, removing.socket)).toMatchObject({ type: "worktree_removed", path: linked, forced: false });
      expect(existsSync(linked)).toBeFalse();
      expect(removing.ends).toEqual(["kill t2", "rm t2"]);
    });

    it("keeps a workspace's checkout through a restart of Ovis: git is asked where its first terminal started, not where its shell went (#3890)", async () => {
      const { dir, repo, gitOk } = repository();
      const linked = join(dir, "checkouts", "feature-x");
      gitOk("-C", repo, "worktree", "add", "-q", "-b", "feature/x", linked);
      const { socket, ends } = await labeling([
        labeled("t1", "S", "T", { cwd: repo, foreground: { pid: 11, name: "bash", cwd: linked } }),
        labeled("t2", "W", "U", { cwd: linked }),
      ]);
      expect((await sessionSnapshot(socket)).workspaces.map((w) => [w.workspace_id, w.worktree?.checkout_path, w.worktree?.is_linked_worktree])).toEqual([["S", repo, false], ["W", linked, true]]);
      await expect(worktreeRemove("S", true, socket)).rejects.toMatchObject({ code: "not_linked_worktree" });
      expect(existsSync(linked)).toBeTrue();
      expect(ends).toEqual([]);
    });

    it("deletes no checkout another workspace is open on (#3890)", async () => {
      const { dir, repo, gitOk } = repository();
      const linked = join(dir, "linked");
      gitOk("-C", repo, "worktree", "add", "-q", "-b", "linked", linked);
      const { socket, ends } = await labeling([labeled("t1", "A", "T", { cwd: linked }), labeled("t2", "B", "U", { cwd: linked, labels: { "ovis.workspace": "reviewer" } })]);
      expect((await sessionSnapshot(socket)).workspaces.map((w) => w.worktree?.checkout_path)).toEqual([linked, linked]);
      await expect(worktreeRemove("A", true, socket)).rejects.toMatchObject({ code: "worktree_in_use", message: expect.stringContaining("reviewer") });
      expect(existsSync(join(linked, "README.md"))).toBeTrue();
      expect(ends).toEqual([]);
      mkdirSync(join(dir, "plain"));
      const elsewhere = await labeling([
        labeled("t1", "A", "T", { cwd: linked }),
        labeled("t2", "P", "U", { cwd: join(dir, "plain"), labels: { "ovis.workspace": "notes" } }),
        labeled("t3", "P", "U", { cwd: join(dir, "plain"), foreground: { pid: 13, name: "bash", cwd: join(linked, "src") } }),
      ]);
      expect((await sessionSnapshot(elsewhere.socket)).workspaces.map((w) => w.worktree?.checkout_path ?? null)).toEqual([linked, null]);
      await expect(worktreeRemove("A", true, elsewhere.socket)).rejects.toMatchObject({ code: "worktree_in_use", message: expect.stringContaining("notes") });
      expect(existsSync(join(linked, "README.md"))).toBeTrue();
      expect(elsewhere.ends).toEqual([]);
      symlinkSync(linked, join(dir, "alias"));
      const linkedTo = await labeling([
        labeled("t1", "A", "T", { cwd: linked }),
        labeled("t2", "P", "U", { cwd: join(dir, "plain"), labels: { "ovis.workspace": "aliased" } }),
        labeled("t3", "P", "V", { cwd: join(dir, "alias", "src") }),
      ]);
      mkdirSync(join(linked, "src"));
      await expect(worktreeRemove("A", true, linkedTo.socket)).rejects.toMatchObject({ code: "worktree_in_use", message: expect.stringContaining("aliased") });
      expect(existsSync(join(linked, "README.md"))).toBeTrue();
    });

    it("keeps a workspace's checkout while a tab of it started there, whichever tab is in front, and claims no checkout by where a shell went (#3890)", async () => {
      const { dir, repo, gitOk } = repository();
      const [a, b] = [join(dir, "a"), join(dir, "b")];
      gitOk("-C", repo, "worktree", "add", "-q", "-b", "a", a);
      gitOk("-C", repo, "worktree", "add", "-q", "-b", "b", b);
      mkdirSync(join(dir, "plain"));
      const { socket } = await labeling([
        labeled("t1", "S", "T1", { cwd: a }), labeled("t2", "S", "T2", { cwd: b }),
        labeled("t3", "R", "U", { cwd: repo }), labeled("t4", "P", "V", { cwd: join(dir, "plain"), foreground: { pid: 14, name: "bash", cwd: b } }),
      ], documents().handlers);
      const checkoutOf = async (id: string) => (await sessionSnapshot(socket)).workspaces.find((w) => w.workspace_id === id)?.worktree?.checkout_path;
      expect(await checkoutOf("S")).toBe(a);
      await tabMove("T2", 0, socket);
      expect((await sessionSnapshot(socket)).panes.find((p) => p.workspace_id === "S")?.pane_id).toBe("t2");
      expect(await checkoutOf("S")).toBe(a);
      expect((await worktreeOpen({ workspaceId: "R", path: b }, socket)).already_open).toBeFalse();
      expect(await worktreeRemove("S", true, socket)).toMatchObject({ type: "worktree_removed", path: a });
      expect([existsSync(a), existsSync(join(b, "README.md"))]).toEqual([false, true]);
    });

    it("keeps the checkout a row was first drawn with from a cached answer while git is asked again (#3890)", async () => {
      const { dir, repo, gitOk } = repository();
      const [a, b] = [join(dir, "a"), join(dir, "b")];
      gitOk("-C", repo, "worktree", "add", "-q", "-b", "a", a);
      gitOk("-C", repo, "worktree", "add", "-q", "-b", "b", b);
      const terminals = [labeled("t1", "X", "T0", { cwd: a })];
      const { socket } = await labeling(terminals, mutableHandlers(terminals, documents().handlers));
      expect((await sessionSnapshot(socket)).workspaces[0]?.worktree?.checkout_path).toBe(a);
      terminals.splice(0, 1, labeled("t2", "S", "T1", { cwd: a }), labeled("t3", "S", "T2", { cwd: b }));
      setSystemTime(new Date(Date.now() + 60_000));
      cleanups.push(() => setSystemTime());
      const release = gitHeld(dir);
      expect((await sessionSnapshot(socket)).workspaces.map((w) => w.worktree?.checkout_path)).toEqual([a]);
      await tabMove("T2", 0, socket);
      expect((await sessionSnapshot(socket)).workspaces.map((w) => w.worktree?.checkout_path)).toEqual([a]);
      release();
      expect(await worktreeRemove("S", true, socket)).toMatchObject({ type: "worktree_removed", path: a });
      expect(existsSync(join(b, "README.md"))).toBeTrue();
    }, 15_000);

    it("deletes no checkout added again at the path a row was first drawn at from a cached answer, though the delete names that path (#4211)", async () => {
      const { dir, repo, gitOk } = repository();
      const a = join(dir, "a");
      gitOk("-C", repo, "worktree", "add", "-q", "-b", "a", a);
      const terminals = [labeled("t1", "X", "T0", { cwd: a })];
      const { socket, cores } = await labeling(terminals, mutableHandlers(terminals, {
        "events.subscribe": () => ({ channel: cores.at(-1)!.channel(), seq: 1, terminals: [] }),
      }));
      expect((await sessionSnapshot(socket)).workspaces[0]?.worktree?.checkout_path).toBe(a);
      const answered = await watchLayoutUpdate(socket);
      terminals.splice(0, 1, labeled("t2", "S", "T1", { cwd: a }));
      setSystemTime(new Date(Date.now() + 60_000));
      cleanups.push(() => setSystemTime());
      const release = gitHeld(dir);
      const asked = (await sessionSnapshot(socket)).workspaces[0]!;
      expect([asked.workspace_id, asked.worktree?.checkout_path, typeof asked.worktree?.git_id]).toEqual(["S", a, "string"]);
      gitOk("-C", repo, "worktree", "remove", a);
      gitOk("-C", repo, "worktree", "add", "-q", "-b", "replacement", a);
      release();
      await answered.done;
      const redrawn = (await sessionSnapshot(socket)).workspaces[0]!.worktree;
      expect([redrawn?.checkout_path, redrawn?.git_id === asked.worktree?.git_id]).toEqual([a, false]);
      const confirmed = { expected_checkout: a, expected_git_id: asked.worktree!.git_id! };
      await expect(worktreeRemove("S", true, socket, confirmed)).rejects.toMatchObject({ code: "worktree_target_changed" });
      const restarted = await labeling(terminals);
      await expect(worktreeRemove("S", true, restarted.socket, confirmed)).rejects.toMatchObject({ code: "worktree_target_changed" });
      expect(existsSync(join(a, "README.md"))).toBeTrue();
      expect(await worktreeRemove("S", true, socket, { expected_checkout: a, expected_git_id: redrawn!.git_id! })).toMatchObject({ type: "worktree_removed", path: a });
      expect(existsSync(a)).toBeFalse();
    }, 15_000);

    it("deletes no checkout added again at the path after git was asked again (#3890)", async () => {
      const { dir, repo, gitOk } = repository();
      const linked = join(dir, "linked");
      gitOk("-C", repo, "worktree", "add", "-q", "-b", "first", linked);
      const { socket, cores } = await labeling([labeled("t1", "S", "T", { cwd: repo }), labeled("t2", "W", "U", { cwd: linked })], {
        "events.subscribe": () => ({ channel: cores.at(-1)!.channel(), seq: 1, terminals: [] }),
      });
      expect((await sessionSnapshot(socket)).workspaces.map((w) => w.worktree?.checkout_path)).toEqual([repo, linked]);
      gitOk("-C", repo, "worktree", "remove", linked);
      gitOk("-C", repo, "worktree", "add", "-q", "-b", "second", linked);
      const asked = await watchLayoutUpdate(socket);
      setSystemTime(new Date(Date.now() + 60_000));
      cleanups.push(() => setSystemTime());
      await sessionSnapshot(socket);
      await asked.done;
      await expect(worktreeRemove("W", true, socket)).rejects.toMatchObject({ code: "worktree_not_found" });
      expect(existsSync(join(linked, "README.md"))).toBeTrue();
    });

    it("waits on a slow git once per folder, and asks for a fresh snapshot when it answers (#3890)", async () => {
      const { dir, repo } = repository();
      const release = gitHeld(dir);
      const { socket, cores } = await living([labeled("t1", "S", "T", { cwd: repo })], {
        ...NO_DOC, "events.subscribe": () => ({ channel: cores.at(-1)!.channel(), seq: 1, terminals: [] }),
      });
      const facts = async () => (await sessionSnapshot(socket)).workspaces[0]?.worktree ?? null;
      expect(await facts()).toBeNull();
      for (const _ of [1, 2]) {
        const began = performance.now();
        expect(await facts()).toBeNull();
        expect(performance.now() - began).toBeLessThan(1_000);
      }
      const updated = await watchLayoutUpdate(socket);
      release();
      await updated.done;
      expect(await facts()).toMatchObject({ checkout_path: repo, is_linked_worktree: false });
    }, 15_000);

    it("lists, makes and removes a worktree with a git before 2.36, whose worktree list has no -z", async () => {
      const { dir, gitOk } = repository();
      const repo = join(dir, '앱 "old" git');
      expect(Bun.spawnSync(["mv", join(dir, "app"), repo]).exitCode).toBe(0);
      gitOk("-C", repo, "worktree", "add", "-q", "--detach", join(dir, "detached"));
      gitBefore236(dir);
      const { socket } = await labeling([labeled("t1", "S", "T", { cwd: repo })]);
      const listed = await worktreeList("S", socket);
      expect(existsSync(join(dir, "git-2.34", "git.rejected"))).toBeTrue();
      expect(listed.source).toMatchObject({ repo_root: repo, repo_name: '앱 "old" git', source_checkout_path: repo, source_workspace_id: "S" });
      expect(listed.worktrees).toEqual([
        expect.objectContaining({ path: repo, branch: "main", is_detached: false, is_linked_worktree: false, open_workspace_id: "S" }),
        expect.objectContaining({ path: join(dir, "detached"), branch: null, is_detached: true, is_linked_worktree: true, open_workspace_id: null }),
      ]);
      const checkout = join(dir, "made here");
      const created = await worktreeCreate({ workspaceId: "S", branch: "feature/x", path: checkout }, socket);
      expect(created).toMatchObject({ type: "worktree_created", worktree: { path: checkout, branch: "feature/x", is_linked_worktree: true } });
      expect((await worktreeList("S", socket)).worktrees.map((w) => [w.path, w.open_workspace_id])).toEqual([[repo, "S"], [join(dir, "detached"), null], [checkout, created.workspace.workspace_id]]);
      expect(await worktreeRemove(created.workspace.workspace_id, false, socket)).toMatchObject({ type: "worktree_removed", path: checkout });
      expect(existsSync(checkout)).toBeFalse();
    });

    it("refuses the listing of a git before 2.31, whose rev-parse answers are one line off", async () => {
      const { dir, repo } = repository();
      gitBefore236(dir, true);
      const { socket } = await labeling([labeled("t1", "S", "T", { cwd: repo })]);
      await expect(worktreeList("S", socket)).rejects.toMatchObject({ code: "worktree_list_failed", message: expect.stringContaining("older than 2.31") });
    });

    it("reads git's line listing of checkouts as its -z one, each path as it is", () => {
      const head = "HEAD 451973cecfbf57f3872e98c4314dffb0395fe352";
      const blocks = [
        ["worktree /srv/app.git", "bare"],
        ['worktree /home/u/앱 "old" git', head, "branch refs/heads/feature/x"],
        ["worktree /home/u/detached", head, "detached", "locked"],
        ["worktree /home/u/gone", head, "branch refs/heads/gone", "prunable gitdir file points to non-existent location"],
      ];
      const listing = (end: string) => blocks.map((block) => `${block.join(end)}${end}${end}`).join("");
      const checkouts = [
        { path: "/srv/app.git", branch: null, is_bare: true, is_detached: false, is_prunable: false },
        { path: '/home/u/앱 "old" git', branch: "feature/x", is_bare: false, is_detached: false, is_prunable: false },
        { path: "/home/u/detached", branch: null, is_bare: false, is_detached: true, is_prunable: false },
        { path: "/home/u/gone", branch: "gone", is_bare: false, is_detached: false, is_prunable: true },
      ];
      expect(parseCheckouts(listing("\0"))).toEqual(checkouts);
      expect(parseCheckouts(listing("\n"), "\n")).toEqual(checkouts);
    });

    it("keeps a renamed workspace's name on a new tab, so it stays when the tab it was given in closes", async () => {
      const { socket, runs } = await living([labeled("t1", "S", "T", { labels: { "ovis.workspace": "Named" } })], NO_DOC);
      await tabCreate({ workspaceId: "S" }, socket);
      expect(runs[0]!["labels"]).toMatchObject({ "herdr.space": "S", "ovis.workspace": "Named" });
      await tabClose("T", socket);
      expect((await sessionSnapshot(socket)).workspaces.map((w) => w.label)).toEqual(["Named"]);
    });

    it("refuses to move a helper to Other terminals, where its parent's tab would still show it", async () => {
      const { socket } = await living([labeled("t1"), terminal("t2", { parent: "t1" }), terminal("t3")], NO_DOC);
      await expect(paneMoveToNewTab("t2", "hc-other", null, socket)).rejects.toMatchObject({ code: "unsupported" });
    });

    it("splits no pane on a core that keeps no documents", async () => {
      const { socket, runs } = await living([labeled("t1")], NO_DOC);
      await expect(herdrRpc("pane.split", { target_pane_id: "t1", direction: "right" }, socket)).rejects.toMatchObject({ code: "unsupported" });
      expect(runs).toEqual([]);
    });

    it("starts each shell in the user's terminal environment, under what the call asks for", async () => {
      const terminalEnv = { NO_COLOR: "", GH_TOKEN: "from-profile", TERM: "xterm-256color" };
      const { socket, runs } = await living([terminal("t1")], {}, { terminalEnv: async () => terminalEnv });
      await workspaceCreate({ cwd: "/work/web", label: "web" }, socket);
      await herdrRpc("workspace.create", { cwd: "/work/api", env: { GH_TOKEN: "asked" } }, socket);
      expect(runs.map((run) => run["env"])).toEqual([terminalEnv, { ...terminalEnv, GH_TOKEN: "asked" }]);
    });

    it("sends hc no env at all when there is none to give, as on Windows", async () => {
      const { socket, runs } = await living([terminal("t1")], {}, { terminalEnv: async () => ({}) });
      await workspaceCreate({ cwd: "/work/web", label: "web" }, socket);
      expect(runs[0]).not.toHaveProperty("env");
    });

    it("starts a new workspace as a kept shell labeled with a space and tab of its own, named as asked", async () => {
      const { socket, runs } = await living([terminal("t1")]);
      const created = await workspaceCreate({ cwd: "/work/web", label: "web" }, socket);
      const labels = runs[0]!["labels"] as Record<string, string>;
      expect(runs[0]).toMatchObject({ keep: true, cwd: "/work/web" });
      expect(labels["herdr.space"]).toMatch(/^ovis-/);
      expect(labels["herdr.tab"]).toMatch(/^ovis-/);
      expect(labels["ovis.workspace"]).toBe("web");
      expect(labels["herdr.seen"]).toBe("0");
      expect(created.workspace).toMatchObject({ workspace_id: labels["herdr.space"], label: "web" });
      expect(created.tab).toMatchObject({ tab_id: labels["herdr.tab"], workspace_id: labels["herdr.space"] });
      expect(created.root_pane).toMatchObject({ pane_id: "t2", terminal_id: "t2", tab_id: labels["herdr.tab"] });
    });

    it("starts a new tab in the app's space, falls back to home when gone, and starts one in Other terminals on its own", async () => {
      const { socket, runs } = await living([terminal("t1", { cwd: tmpdir() })]);
      const tab = await tabCreate({ workspaceId: "s1", label: "logs" }, socket);
      expect(runs[0]).toMatchObject({ keep: true, cwd: tmpdir() });
      expect(runs[0]!["labels"]).toMatchObject({ "herdr.space": "s1", "ovis.tab": "logs" });
      expect(tab.tab).toMatchObject({ workspace_id: "s1", label: "logs" });
      expect(tab.root_pane.pane_id).toBe("t2");
      await tabCreate({ workspaceId: "hc-other" }, socket);
      expect(runs[1]!["labels"]).toEqual({ "herdr.seen": "0", "ovis.owner": "user" });
      await expect(tabCreate({ workspaceId: "nope" }, socket)).rejects.toMatchObject({ code: "workspace_not_found" });
      const gone = await living([terminal("t1", { cwd: "/nonexistent/removed-worktree" })]);
      await tabCreate({ workspaceId: "s1" }, gone.socket);
      expect(gone.runs[0]!["cwd"]).toBe(homedir());
    });

    it("closes a pane, a tab or a workspace by ending each of its terminals and removing its record", async () => {
      const { socket, ends } = await living([terminal("t1"), labeled("t2", "s1", "s1t2"), terminal("t3")]);
      await paneClose("t3", socket);
      expect(ends).toEqual(["kill t3", "rm t3"]);
      await tabClose("s1t2", socket);
      expect(ends.slice(2)).toEqual(["kill t2", "rm t2"]);
      await workspaceClose("s1", socket);
      expect(ends.slice(4)).toEqual(["kill t1", "rm t1"]);
      expect((await sessionSnapshot(socket)).panes).toEqual([]);
      await expect(paneClose("t9", socket)).rejects.toMatchObject({ code: "pane_not_found" });
    });

    it("closes a tab's terminal the Herdr app holds hidden along with the rest", async () => {
      const layout = { spaces: [{ id: "s1", name: "api", tabs: [{ id: "s1t1", name: "", root: { type: "row", id: "r", children: [{ type: "block", id: "b1", content: { terminal: "t1" } }, { type: "block", id: "b3", hidden: true, content: { terminal: "t3" } }] } }] }] };
      const { socket, ends } = await living([terminal("t1"), terminal("t3")], { "doc.get": (params) => ({ value: params["name"] === "herdr-app" ? layout : null, version: 1 }) });
      await tabClose("s1t1", socket);
      expect(ends.sort()).toEqual(["kill t1", "kill t3", "rm t1", "rm t3"]);
    });

    it("closes only a tab's own terminal when labels name the same ids in other spaces", async () => {
      const { socket, ends } = await living([terminal("t1"), labeled("t5", "S", "T"), terminal("t6", { labels: { "herdr.space": "T" } }), labeled("t7", "Y", "T")]);
      await tabClose("T", socket);
      expect(ends).toEqual(["kill t5", "rm t5"]);
    });

    it("refuses to close Other terminals as a whole: its jobs and agents' workers are no workspace's", async () => {
      const { socket, ends } = await living([terminal("t1"), terminal("t5")]);
      await expect(workspaceClose("hc-other", socket)).rejects.toMatchObject({ code: "unsupported" });
      expect(ends).toEqual([]);
    });

    it("ends every terminal of a closed workspace at once, and answers a failure only after trying them all", async () => {
      const kills: string[] = [];
      const held = Promise.withResolvers<void>();
      const { socket } = await setup([terminal("t1"), labeled("t2", "s1", "s1t2")], {
        "terminal.kill": (params) => {
          kills.push(String(params["terminal"]));
          if (kills.length === 2) held.resolve();
          if (params["terminal"] === "t1") throw new Error("kill refused");
          return {};
        },
        "terminal.rm": () => ({}),
      });
      await expect(workspaceClose("s1", socket)).rejects.toMatchObject({ message: expect.stringContaining("kill refused") });
      await held.promise;
      expect(kills.sort()).toEqual(["t1", "t2"]);
    });
  });

  describe("herdr-core adapter, agents", () => {
    /** A core whose panes run POSIX shells, whatever this PC is: what runs in them is hc's to say, never a process table's. */
    const posix = (terminals: HcTerminal[], extra: Record<string, Handler> = {}, platform: NodeJS.Platform = "linux") =>
      setup(terminals, extra, undefined, undefined, { platform, processTable: () => { throw new Error("no process table off Windows"); } });

    const BASH: { pid: number; name: string; argv?: string[] } = { pid: 10, name: "bash" };
    async function posixShell(after: { pid: number; name: string; argv?: readonly string[] }[], opts: { shell?: { pid: number; name: string; argv?: readonly string[] }; argv?: readonly string[]; cols?: number; rows?: number; platform?: NodeJS.Platform } = {}) {
      const s = opts.shell ?? BASH;
      const shell = { pid: s.pid, name: s.name, ...(s.argv ? { argv: [...s.argv] } : {}) };
      const record = terminal("t1", { pid: 10, argv: [...(opts.argv ?? s.argv ?? ["/bin/bash"])], foreground: shell, ...(opts.cols ? { cols: opts.cols, rows: opts.rows } : {}) });
      let seen = 0;
      const holder: { cores: FakeCore[] } = { cores: [] };
      const ready = await posix([record], {
        "terminal.get": () => {
          if (!holder.cores[0]?.typed.length) return { ...record, foreground: shell };
          const next = after[Math.min(seen++, after.length - 1)]!;
          return { ...record, foreground: { pid: next.pid, name: next.name, ...(next.argv ? { argv: [...next.argv] } : {}) } };
        },
      }, opts.platform);
      holder.cores = ready.cores;
      return ready;
    }

    it("starts an agent by typing its kind and quoted arguments into the pane's idle shell, and answers once it is in front", async () => {
      const { socket, cores } = await posixShell([{ pid: 11, name: "claude" }], { cols: 90, rows: 20 });
      await agentStart({ name: "claude-1", kind: "claude", paneId: "t1", args: ["--model", "it's big"] }, socket);
      const core = cores[0]!;
      expect(core.calls.find((call) => call.method === "terminal.attach")?.params).toMatchObject({ terminal: "t1", cols: 90, rows: 20 });
      expect(core.typedText()).toBe("\u0015'claude' '--model' 'it'\\''s big'\r");
      const methods = core.calls.map((call) => call.method);
      expect(methods.lastIndexOf("terminal.get")).toBeGreaterThan(methods.indexOf("terminal.attach"));
    });

    it("types a launcher Ovis wrote in place of the agent's command, and answers once the agent it starts is in front", async () => {
      const { socket, cores } = await posixShell([{ pid: 12, name: "codex" }], { cols: 90, rows: 20 });
      await agentStart({ name: "codex-1", kind: "codex", paneId: "t1", args: ["--model", "m"], program: "/tmp/ovis-codex-x/launch" }, socket);
      expect(cores[0]!.typedText()).toBe("\u0015'/tmp/ovis-codex-x/launch'\r");
      await expect(agentStart({ name: "codex-1", kind: "codex", paneId: "t1", program: "launch" }, socket)).rejects.toMatchObject({ code: "invalid_params" });
    });

    it("types agentProgram (#3727) or browserDoor env when launching, rejecting invalid paths/URLs", async () => {
      const zsh = { pid: 10, name: "zsh" };
      const r1 = await posixShell([{ pid: 12, name: "node", argv: ["node", "/Users/me/.claude/local/node_modules/.bin/claude"] }], { shell: zsh, argv: ["-zsh"], cols: 90, rows: 20 });
      await agentStart({ name: "claude-1", kind: "claude", paneId: "t1", args: ["--model", "m"], agentProgram: "/Users/me/.claude/local/claude" }, r1.socket);
      expect(r1.cores[0]!.typedText()).toBe("\u0015'/Users/me/.claude/local/claude' '--model' 'm'\r");
      await expect(agentStart({ name: "claude-1", kind: "claude", paneId: "t1", agentProgram: "claude" }, r1.socket)).rejects.toMatchObject({ code: "invalid_params" });

      const r2 = await posixShell([{ pid: 12, name: "claude", argv: ["claude"] }], { shell: zsh, argv: ["-zsh"], cols: 90, rows: 20 });
      await agentStart({ name: "claude-1", kind: "claude", paneId: "t1", browserDoor: { url: "http://127.0.0.1:4321", tokenFile: "/state/browser-tokens/claude-k.token" } }, r2.socket);
      expect(r2.cores[0]!.typedText()).toBe("\u0015'/usr/bin/env' 'OVIS_BROWSER_CDP_URL=http://127.0.0.1:4321' 'OVIS_BROWSER_TOKEN_FILE=/state/browser-tokens/claude-k.token' 'claude'\r");
      for (const url of ["http://192.168.1.4:4321", "http://127.0.0.1:4321/token"]) {
        await expect(agentStart({ name: "claude-1", kind: "claude", paneId: "t1", browserDoor: { url, tokenFile: "/state/t.token" } }, r2.socket)).rejects.toMatchObject({ code: "invalid_params" });
      }
    });

    it("counts an agent run through its interpreter as started, waits past login-shell rc programs (#5061), and fails on command-not-found", async () => {
      const started = await posixShell([{ pid: 11, name: "node", argv: ["node", "/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js"] }]);
      await agentStart({ name: "claude-1", kind: "claude", paneId: "t1" }, started.socket);
      const failed = await posixShell([{ pid: 12, name: "python3", argv: ["/usr/bin/python3", "/usr/lib/command-not-found", "--", "amp"] }, BASH]);
      await expect(agentStart({ name: "amp-1", kind: "amp", paneId: "t1" }, failed.socket)).rejects.toMatchObject({ code: "agent_start_failed" });

      const zsh = { pid: 10, name: "zsh" }, record = terminal("t1", { pid: 10, argv: ["-zsh"], foreground: zsh });
      const after = [{ pid: 12, name: "conda", argv: ["/opt/miniconda3/bin/conda", "shell.zsh", "hook"] }, zsh, { pid: 13, name: "git", argv: ["git", "-C", "/Users/me/src/claude-tools", "status"] }, zsh, { pid: 14, name: "claude" }];
      let seen = 0;
      const rc = await posix([record], { "terminal.get": () => ({ ...record, foreground: rc.cores[0]?.typed.length ? after[Math.min(seen++, after.length - 1)] : zsh }) }, "darwin");
      await expect(agentStart({ name: "claude-1", kind: "claude", paneId: "t1" }, rc.socket)).resolves.toMatchObject({ type: "agent_started", pane_id: "t1" });
      expect(seen).toBe(after.length);
      const handler = [{ pid: 12, name: "zsh", argv: ["/usr/local/bin/notfound", "zsh: command not found: amp"] }, zsh];
      let looks = 0;
      const missing = await posix([record], { "terminal.get": () => ({ ...record, foreground: missing.cores[0]?.typed.length ? handler[Math.min(looks++, handler.length - 1)] : zsh }) }, "darwin");
      await expect(agentStart({ name: "amp-1", kind: "amp", paneId: "t1" }, missing.socket)).rejects.toMatchObject({ code: "agent_start_failed" });
      expect(looks).toBe(2);
    });

    it("confirms installer-launched Hermes on macOS and Command Code when renamed command-code", async () => {
      const zsh = { pid: 10, name: "zsh", argv: ["/bin/zsh"] };
      const { socket } = await posixShell([{ pid: 11, name: "Python", argv: [...hermesLauncherArgv] }, zsh], { shell: zsh, platform: "darwin" });
      await expect(agentStart({ name: "hermes-1", kind: "hermes", paneId: "t1" }, socket)).resolves.toMatchObject({ type: "agent_started", pane_id: "t1" });
      const cmd = await posixShell([{ pid: 11, name: "command-code", argv: ["command-code"] }]);
      await expect(agentStart({ name: "cmd-1", kind: "cmd", paneId: "t1" }, cmd.socket)).resolves.toMatchObject({ type: "agent_started" });
      const record = terminal("t1", { pid: 10, argv: ["/bin/bash"], foreground: BASH }), title = { pid: 11, name: "command-code" };
      let looks = 0;
      const named = await posix([record], {
        "terminal.get": () => ({ ...record, foreground: named.cores[0]?.typed.length ? (looks++ === 0 ? { pid: 12, name: "node", argv: ["node", "/srv/app/cmd.js"] } : title) : BASH }),
        "terminal.list": () => ({ terminals: [{ ...record, foreground: looks > 1 ? title : BASH }] }),
      });
      await agentStart({ name: "cmd-1", kind: "cmd", paneId: "t1", program: "/opt/agent tools/cmd", args: ["a b"] }, named.socket);
      expect(named.cores[0]!.typedText()).toBe("\u0015'/opt/agent tools/cmd' 'a b'\r");
      expect((await sessionSnapshot(named.socket)).panes[0]?.agent).toBe("cmd");
    });

    it("lets what is typed after a start reach the pane while the start waits for its agent", async () => {
      const record = terminal("t1", { pid: 10, argv: ["/bin/bash"], foreground: BASH });
      let agentUp = false;
      const ready = await posix([record], { "terminal.get": () => ({ ...record, foreground: agentUp ? { pid: 11, name: "claude" } : BASH }) });
      const starting = agentStart({ name: "claude-1", kind: "claude", paneId: "t1" }, ready.socket);
      let started = false;
      void starting.then(() => { started = true; });
      await paneSendText("t1", "hi", ready.socket);
      expect(ready.cores[0]!.typed.map((write) => write.text)).toContain("hi");
      expect(started).toBe(false);
      agentUp = true;
      await starting;
    });

    it.each([
      ["Cursor's agent command, not the IDE's, and waits for it in front", "cursor-1", "cursor", { pid: 11, name: "cursor-agent" }, "\u0015'cursor-agent'\r", undefined],
      ["Kiro's command, kiro-cli, for the kind kiro", "kiro-1", "kiro", { pid: 11, name: "kiro-cli" }, "\u0015'kiro-cli'\r", undefined],
      ["a login shell", "y", "claude", { pid: 11, name: "claude" }, "\u0015'claude'\r", { pid: 10, name: "zsh", argv: ["-zsh", "-l"] }],
    ] as const)("starts %s", async (_label, name, kind, front, expected, shell) => {
      const ready = await posixShell([front], shell ? { shell } : {});
      await agentStart({ name, kind, paneId: "t1" }, ready.socket);
      expect(ready.cores[0]!.typedText()).toBe(expected);
    });

    it("refuses a pane with a program in front, a kind that is no command, and an argument with a control character", async () => {
      const { socket, cores } = await posix([terminal("t1", { pid: 10, argv: ["/bin/bash"], foreground: { pid: 12, name: "vim" } })]);
      await expect(agentStart({ name: "x", kind: "claude", paneId: "t1" }, socket)).rejects.toMatchObject({ code: "agent_pane_busy" });
      await expect(agentStart({ name: "x", kind: "rm -rf /", paneId: "t1" }, socket)).rejects.toMatchObject({ code: "invalid_params" });
      await expect(agentStart({ name: "x", kind: "claude", paneId: "t1", args: ["a\u0015touch /tmp/x\r"] }, socket)).rejects.toMatchObject({ code: "invalid_params" });
      await expect(agentStart({ name: "x", kind: "claude", paneId: "t9" }, socket)).rejects.toMatchObject({ code: "pane_not_found" });
      expect(cores[0]!.typed).toEqual([]);
    });

    // hc 0.1.21 runs a template's `command:` as `sh -c "<line>"`: dash stays in front and the agent is its child (#4052)
    it.skipIf(process.platform !== "linux" && process.platform !== "darwin")("names the program a template's shell runs below it, and nothing below any other program in front", async () => {
      const line = "cat; true";
      const shell = Bun.spawn(["sh", "-c", line], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
      try {
        shell.stdin.write("started\n");
        await shell.stdin.flush();
        const output = shell.stdout.getReader();
        let echoed = "";
        while (!echoed.includes("started\n")) {
          const { done, value } = await output.read();
          if (done) throw new Error(`the template's shell ended before its child echoed, after ${JSON.stringify(echoed)}`);
          echoed += new TextDecoder().decode(value);
        }
        const { socket } = await posix([
          terminal("t1", { pid: shell.pid, argv: ["sh", "-c", line], foreground: { pid: shell.pid, name: "sh", argv: ["sh", "-c", line] } }),
          terminal("t2", { pid: shell.pid, argv: ["agent"], foreground: { pid: shell.pid, name: "agent", argv: ["agent"] } }),
        ]);
        expect((await paneProcessInfo("t1", socket))?.foreground_processes?.map(({ name, argv }) => [name, argv])).toEqual([["sh", ["sh", "-c", line]], ["cat", ["cat"]]]);
        expect((await paneProcessInfo("t2", socket))?.foreground_processes?.map(({ name }) => name)).toEqual(["agent"]);
      } finally { shell.kill("SIGKILL"); }
    });

    it.each([
      ["pane whose own program is not a shell", [
        terminal("t1", { pid: 10, argv: ["claude"], foreground: { pid: 10, name: "claude", argv: ["claude"] } }),
        terminal("t2", { pid: 20, argv: ["sh", "-c", "claude"], foreground: { pid: 20, name: "sh", argv: ["sh", "-c", "claude"] } }),
      ], [[{ name: "x", kind: "codex", paneId: "t1" }, "agent_pane_unsupported"], [{ name: "y", kind: "codex", paneId: "t2" }, "agent_pane_unsupported"]]],
      ["shell that exec'd a non-plain shell or fish with backslash", [
        terminal("t1", { pid: 10, argv: ["/bin/bash"], foreground: { pid: 10, name: "bash", argv: ["bash", "-c", "read line"] } }),
        terminal("t2", { pid: 20, argv: ["/bin/bash"], foreground: { pid: 20, name: "fish", argv: ["fish"] } }),
      ], [[{ name: "x", kind: "claude", paneId: "t1", timeoutMs: 300 }, "agent_pane_busy"], [{ name: "y", kind: "claude", paneId: "t2", args: ["C:\\dir"] }, "invalid_params"]]],
      ["fish with backslash", [
        terminal("t2", { pid: 20, argv: ["/usr/bin/fish"], foreground: { pid: 20, name: "fish", argv: ["/usr/bin/fish"] } }),
      ], [[{ name: "x", kind: "claude", paneId: "t2", args: ["C:\\dir"] }, "invalid_params"]]],
      ["shell that exec'd another program with same pid", [
        terminal("t1", { pid: 10, argv: ["/bin/bash"], foreground: { pid: 10, name: "claude", argv: ["claude"] } }),
      ], [[{ name: "x", kind: "codex", paneId: "t1" }, "agent_pane_busy"]]],
    ] as const)("refuses to type into %s", async (_label, terms, checks) => {
      const { socket, cores } = await posix([...terms]);
      for (const [req, code] of checks) {
        await expect(agentStart(req as Parameters<typeof agentStart>[0], socket)).rejects.toMatchObject({ code });
      }
      expect(cores[0]!.typed).toEqual([]);
    });

    it("takes a program for a shell by its exact name off Windows: in another case, as an .exe or after a backslash it is none", async () => {
      const panes = [["/bin/BASH", "agent_pane_unsupported"], ["Zsh", "agent_pane_unsupported"], ["bash.exe", "agent_pane_unsupported"], ["/opt/odd\\bash", "agent_pane_unsupported"], ["/usr/bin/pwsh", "agent_pane_unsupported"], ["cmd.exe", "agent_pane_unsupported"], ["/bin/bash", "agent_pane_busy"], ["-zsh", "agent_pane_busy"]] as const;
      for (const platform of ["linux", "darwin"] as const) {
        for (const [program, code] of panes) {
          const { socket, cores } = await posix([terminal("t1", { pid: 10, argv: [program], foreground: { pid: 12, name: "vim" } })], {}, platform);
          await expect(agentStart({ name: "x", kind: "claude", paneId: "t1" }, socket)).rejects.toMatchObject({ code });
          expect(cores[0]!.typed).toEqual([]);
        }
      }
    });

    it("reads a program's path at a / alone and in its own case off Windows, and types the same line on macOS", async () => {
      for (const [name, started] of [["/opt/claude/run", true], ["/opt/Claude/run", false], ["C:\\tools\\claude.exe", false]] as const) {
        const ready = await posixShell([{ pid: 11, name }, BASH], { platform: "darwin" });
        const start = agentStart({ name: "x", kind: "claude", paneId: "t1" }, ready.socket);
        if (started) await start;
        else await expect(start).rejects.toMatchObject({ code: "agent_start_failed" });
        expect(ready.cores[0]!.typedText()).toBe("\u0015'claude'\r");
      }
    });

    it("offers the agents Ovis knows by kind, leaving the ones Ovis starts itself to the server", async () => {
      const { socket } = await setup([terminal("t1")]);
      const kinds = (await agentManifests(socket)).manifests.map((m) => m.agent);
      expect(kinds).toContain("claude");
      expect(kinds).toContain("codex");
      expect(kinds).not.toContain("omo");
      expect(kinds).toContain("cmd");
    });
  });

  describe("herdr-core adapter, agents on Windows", () => {
    const POWERSHELL = "C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    const HC_SHELL = ["powershell.exe", "-NoExit", "-Command", "$global:__hc_prompt = $function:prompt; function global:prompt { $p = & $global:__hc_prompt; $p }"];
    const row = (pid: number, parent: number, path: string, commandLine = `"${path}"`): ProcessRow => ({ pid, parent, path, commandLine });
    const idle = [row(10, 9, POWERSHELL, `"${POWERSHELL}" -NoExit -Command x`), row(12, 10, "C:\\WINDOWS\\system32\\conhost.exe", "\\??\\C:\\WINDOWS\\system32\\conhost.exe 0xffffffff -ForceV1"), row(15, 10, "C:\\Users\\u\\conpty\\OpenConsole.exe")];
    const claude = row(11, 10, "C:\\Users\\u\\.local\\bin\\Claude.exe", "\"C:\\Users\\u\\.local\\bin\\Claude.exe\" --model x");

    async function windows(argv: string[], table: (typed: string) => ProcessRow[] | Promise<ProcessRow[]>, path = POWERSHELL) {
      let cores: FakeCore[] = [];
      const typed = () => cores[0]?.typedText() ?? "";
      const front = { pid: 10, name: path.split("\\").pop()!, argv: [path, ...argv.slice(1)] };
      const ready = await setup([terminal("t1", { cwd: "C:\\work", pid: 10, argv, foreground: front })], {}, undefined, undefined, { platform: "win32", processTable: async () => await table(typed()) });
      cores = ready.cores;
      return { ...ready, typed };
    }

    it("offers the agents Ovis knows by kind, leaving the ones Ovis starts itself to the server", async () => {
      const { socket, typed } = await windows(HC_SHELL, () => idle);
      const kinds = (await agentManifests(socket)).manifests.map((m) => m.agent);
      expect(kinds).toContain("claude");
      expect(kinds).toContain("codex");
      expect(kinds).not.toContain("omo");
      expect(kinds).not.toContain("cmd");
      await expect(agentStart({ name: "x", kind: "cmd", paneId: "t1" }, socket)).rejects.toMatchObject({ code: "invalid_params" });
      expect(typed()).toBe("");
    });

    it("starts an agent in hc's own PowerShell by typing a call, and answers once it runs below the shell", async () => {
      const { socket, typed } = await windows(HC_SHELL, (line) => line ? [...idle, claude] : idle);
      await expect(agentStart({ name: "x", kind: "claude", paneId: "t1", args: ['"fix the bug"'] }, socket)).rejects.toMatchObject({ code: "invalid_params" });
      await expect(agentStart({ name: "x", kind: "codex", paneId: "t1", args: ['fix "a&echo ran&b" now'] }, socket)).rejects.toMatchObject({ code: "invalid_params" });
      expect(typed()).toBe("");
      await agentStart({ name: "claude-1", kind: "claude", paneId: "t1", args: ["--model", "say \"hi\"", ""] }, socket);
      expect(typed()).toBe(`& 'claude' '--model' 'say \\"hi\\"' '""'\r`);
    });

    it("starts Claude Code with Ultracode's settings file from a profile folder holding & (#3084)", async () => {
      const { socket, typed } = await windows(HC_SHELL, (line) => line ? [...idle, claude] : idle);
      const settings = "C:\\Users\\R&D\\AppData\\Local\\ovis\\claude settings\\a.json";
      await agentStart({ name: "claude-1", kind: "claude", paneId: "t1", args: ["--settings", settings] }, socket);
      expect(typed()).toBe(`& 'claude' '--settings' '${settings}'\r`);
    });

    it("types into no pane whose own program runs a program: the app's own, a script, cmd /c, and no cmd that expands !", async () => {
      for (const argv of [["powershell.exe", "-NoExit", "-Command", "& 'claude'"], ["powershell.exe", "-File", "start.ps1"], ["cmd.exe", "/d", "/c", "claude"], ["cmd.exe", "/q/k", "claude"], ["CMD.EXE", "/R", "x"], ["cmd.exe", "/V:ON"], ["claude.exe"]]) {
        const { socket, typed } = await windows(argv, () => idle);
        await expect(agentStart({ name: "x", kind: "codex", paneId: "t1" }, socket)).rejects.toMatchObject({ code: "agent_pane_unsupported" });
        expect(typed()).toBe("");
      }
    });

    it("types into no POSIX shell on Windows: Git Bash's MSYS would rewrite an argument, and WSL's agent is in no Windows table", async () => {
      for (const path of ["C:\\Program Files\\Git\\usr\\bin\\bash.exe", "C:\\WINDOWS\\system32\\bash.exe"]) {
        const { socket, typed } = await windows([path, "--login", "-i"], () => idle, path);
        await expect(agentStart({ name: "x", kind: "codex", paneId: "t1", args: ["/review the diff"] }, socket)).rejects.toMatchObject({ code: "agent_pane_unsupported" });
        expect(typed()).toBe("");
      }
    });

    it("waits while the shell runs a program below it, while the table cannot be read, and until hc names the shell in front", async () => {
      for (const table of [[...idle, row(13, 10, "C:\\Program Files\\Git\\cmd\\git.exe", "git fetch")], []]) {
        const { socket, typed } = await windows(HC_SHELL, () => table);
        await expect(agentStart({ name: "x", kind: "claude", paneId: "t1" }, socket)).rejects.toMatchObject({ code: "agent_pane_busy" });
        expect(typed()).toBe("");
      }
      const { socket, cores } = await setup([terminal("t1", { pid: 10, argv: HC_SHELL })], {}, undefined, undefined, { platform: "win32", processTable: async () => idle });
      await expect(agentStart({ name: "x", kind: "claude", paneId: "t1" }, socket)).rejects.toMatchObject({ code: "agent_pane_busy" });
      expect(cores[0]!.typed).toEqual([]);
    });

    it("counts an agent run through node as started, and a program that ends without it as a failed start", async () => {
      const node = row(13, 10, "C:\\Program Files\\nodejs\\node.exe", "\"C:\\Program Files\\nodejs\\node.exe\" C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js");
      await agentStart({ name: "codex-1", kind: "codex", paneId: "t1" }, (await windows(HC_SHELL, (line) => line ? [...idle, node] : idle)).socket);
      const shimmed = row(13, 10, "C:\\Program Files\\nodejs\\node.exe", "\"C:\\Program Files\\nodejs\\node.exe\" C:\\Users\\u\\AppData\\Roaming\\npm/node_modules/@openai/codex/bin/codex.js");
      await agentStart({ name: "codex-1", kind: "codex", paneId: "t1" }, (await windows(HC_SHELL, (line) => line ? [...idle, shimmed] : idle)).socket);
      const shim = row(14, 10, "C:\\WINDOWS\\system32\\cmd.exe", "C:\\WINDOWS\\system32\\cmd.exe /c \"C:\\Users\\u\\AppData\\Roaming\\npm\\amp.cmd\"");
      let looks = 0;
      const failed = await windows(HC_SHELL, (line) => line ? [[...idle, shim], [], idle][Math.min(looks++, 2)]! : idle);
      await expect(agentStart({ name: "amp-1", kind: "amp", paneId: "t1" }, failed.socket)).rejects.toMatchObject({ code: "agent_start_failed" });
      expect(looks).toBe(3);
    });

    it("types cmd's line and PowerShell 7's, and refuses an argument cmd or PowerShell 7 would not pass unchanged", async () => {
      const shells = [
        { argv: ["cmd.exe"], path: "C:\\WINDOWS\\system32\\cmd.exe", refused: "%PATH%", line: 'claude "--model" "a b"\r' },
        { argv: ["pwsh.exe", "-NoLogo"], path: "C:\\Program Files\\PowerShell\\7\\pwsh.exe", refused: "say \"hi\"", line: "& 'claude' '--model' 'a b'\r" },
        { argv: ["pwsh.exe", ...HC_SHELL.slice(1)], path: "C:\\Program Files\\PowerShell\\7\\pwsh.exe", refused: "", line: "& 'claude' '--model' 'a b'\r" },
        { argv: [POWERSHELL.toUpperCase(), "-nologo", "-NOEXIT"], path: POWERSHELL, refused: '"fix the bug"', line: "& 'claude' '--model' 'a b'\r" },
      ];
      for (const shell of shells) {
        const { socket, typed } = await windows(shell.argv, (line) => line ? [...idle, claude] : idle, shell.path);
        await expect(agentStart({ name: "x", kind: "claude", paneId: "t1", args: [shell.refused] }, socket)).rejects.toMatchObject({ code: "invalid_params" });
        expect(typed()).toBe("");
        await agentStart({ name: "claude-1", kind: "claude", paneId: "t1", args: ["--model", "a b"] }, socket);
        expect(typed()).toBe(shell.line);
      }
    });

    it("holds what is typed behind the start line while it reads the table, and not while the start waits for its agent", async () => {
      const reading = Promise.withResolvers<void>(), read = Promise.withResolvers<void>();
      let up = false;
      const { socket, typed } = await windows(HC_SHELL, async (line) => {
        if (line) return up ? [...idle, claude] : idle;
        reading.resolve(); await read.promise; return idle;
      });
      const starting = agentStart({ name: "claude-1", kind: "claude", paneId: "t1" }, socket);
      let started = false;
      void starting.then(() => { started = true; });
      await reading.promise;
      const early = paneSendText("t1", "early", socket);
      read.resolve();
      await early;
      expect(typed()).toBe("& 'claude'\rearly");
      await paneSendText("t1", "late", socket);
      expect(typed()).toBe("& 'claude'\rearlylate");
      expect(started).toBe(false);
      up = true;
      await starting;
    });

    it("offers and starts no agent on another machine: this PC's table says nothing of its shell, whichever it runs", async () => {
      let reads = 0;
      for (const [argv, name] of [[HC_SHELL, "powershell.exe"], [["/bin/bash"], "bash"]] as const) {
        const { socket, cores } = await setup([terminal("lab/t1", { pid: 41, argv: [...argv], foreground: { pid: 41, name } })], {}, undefined, "lab", { platform: "win32", processTable: async () => { reads += 1; return idle; } });
        expect((await agentManifests(socket)).manifests).toEqual([]);
        await expect(agentStart({ name: "x", kind: "claude", paneId: "t1" }, socket)).rejects.toMatchObject({ code: "agent_pane_unsupported" });
        await expect(agentStart({ name: "x", kind: "claude", paneId: "t9" }, socket)).rejects.toMatchObject({ code: "pane_not_found" });
        expect(cores.flatMap((core) => core.typed)).toEqual([]);
      }
      expect(reads).toBe(0);
    });
  });
});

describe("herdr-core adapter, Ovis's layout document", () => {
  async function core(start: HcTerminal[], store = documents()) {
    const terminals = [...start];
    let next = terminals.length + 1;
    const ready = await setup(terminals, {
      ...store.handlers,
      "terminal.run": (params) => {
        const record = terminal(`t${next++}`, { labels: params["labels"] as Record<string, string> });
        terminals.push(record);
        return record;
      },
      // `key: ""` takes a label off, as hc does
      "terminal.label": (params) => {
        const index = terminals.findIndex((entry) => entry.address === params["terminal"]);
        const merged = { ...terminals[index]!.labels, ...(params["labels"] as Record<string, string>) };
        terminals[index] = { ...terminals[index]!, labels: Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== "")) };
        return terminals[index];
      },
    });
    return { ...ready, terminals, store };
  }
  const rects = async (socket: string) => Object.fromEntries((await sessionSnapshot(socket)).layouts[0]!.panes.map((pane) => [pane.pane_id, pane.rect]));

  it("marks as its own tab exactly the panes it refuses to split: a helper's and Other terminals' (#2806)", async () => {
    const { socket } = await core([labeled("t1"), terminal("t5", { parent: "t1" }), terminal("t6")]);
    const panes = (await sessionSnapshot(socket)).panes as HerdrPane[];
    expect(panes.map((p) => [p.pane_id, p.own_tab])).toEqual([["t1", undefined], ["t5", true], ["t6", true]]);
    for (const pane of panes.filter((c) => c.own_tab)) {
      await expect(herdrRpc("pane.split", { target_pane_id: pane.pane_id, direction: "right" }, socket)).rejects.toMatchObject({ code: "unsupported" });
    }
    await herdrRpc("pane.split", { target_pane_id: "t1", direction: "right" }, socket);
  });

  it("splits right then down as one tree, laid out top down whatever size the viewers make the terminals (#2812)", async () => {
    const { socket, terminals, store } = await core([labeled("t1")]);
    expect((await herdrRpc<{ pane: { pane_id: string; tab_id: string } }>("pane.split", { target_pane_id: "t1", direction: "right" }, socket)).pane).toMatchObject({ pane_id: "t2", tab_id: "T" });
    await herdrRpc("pane.split", { target_pane_id: "t1", direction: "down" }, socket);
    const placed = { t1: { x: 0, y: 0, width: 500, height: 500 }, t3: { x: 0, y: 500, width: 500, height: 500 }, t2: { x: 500, y: 0, width: 500, height: 1000 } };
    expect(await rects(socket)).toEqual(placed);
    for (const [index, held] of terminals.entries()) terminals[index] = { ...held, cols: 15 - index, rows: 1 };
    expect(await rects(socket)).toEqual(placed);
    expect(await rects(socket)).toEqual(placed);
    expect(store.docs.get("ovis-layout")!.value).toEqual({
      schema: 1, workspaces: [{ id: "S", tabs: [{ id: "T", zoomed: null, root: { split: "right", ratio: 0.5, first: { split: "down", ratio: 0.5, first: { leaf: "t1" }, second: { leaf: "t3" } }, second: { leaf: "t2" } } }] }],
    });
    expect((await sessionSnapshot(socket)).layouts[0]!.splits.map((s) => s.id)).toEqual(["split_0_root", "split_1_0"]);
  });

  it.each([
    ["pane.split", { target_pane_id: "t1", direction: "right" }, tmpdir(), undefined, { cwd: tmpdir() }],
    ["pane.split", { target_pane_id: "t1", direction: "right" }, "/nonexistent/removed-worktree", undefined, { cwd: homedir() }],
    ["pane.split", { target_pane_id: "t1", direction: "right" }, "/nonexistent/only-on-lab", "lab", { on: "lab-id", cwd: "/nonexistent/only-on-lab" }],
    ["pane.split", { target_pane_id: "t1", direction: "right" }, "", undefined, { cwd: homedir() }],
    ["tab.create", { workspace_id: "S", cwd: "/nonexistent/given" }, "/nonexistent/removed-worktree", undefined, { cwd: "/nonexistent/given" }],
    ["tab.create", { workspace_id: "S" }, "/nonexistent/only-on-lab", "lab", { on: "lab-id", cwd: "/nonexistent/only-on-lab" }],
    ["workspace.create", { label: "web" }, "", undefined, { cwd: homedir() }],
    ["workspace.create", { label: "web" }, "", "lab", null],
  ] as [string, Record<string, unknown>, string, string | undefined, Record<string, unknown> | null][])("chooses cwd for %s (folder=%s, machine=%s)", async (method, params, cwd, machine, expected) => {
    const runs: Record<string, unknown>[] = [], prefix = machine ? `${machine}/` : "";
    const terminals = [method === "workspace.create" ? terminal(`${prefix}t1`) : labeled(`${prefix}t1`, "S", "T", { cwd })];
    const { socket } = await setup(terminals, {
      ...(method === "workspace.create" ? {} : documents().handlers),
      "terminal.run": (p) => { runs.push(p); const r = terminal(`${prefix}t2`, { labels: p["labels"] as Record<string, string> }); terminals.push(r); return r; },
    }, undefined, machine);
    await herdrRpc(method, params, socket);
    if (expected === null) expect(runs[0]).not.toHaveProperty("cwd");
    else expect(runs[0]).toMatchObject(expected);
  });

  it("writes again at the new version when another writer came first, once", async () => {
    const store = documents(1);
    const { socket } = await core([labeled("t1")], store);
    await herdrRpc("pane.split", { target_pane_id: "t1", direction: "right" }, socket);
    expect(store.writes).toHaveLength(2);
    expect(store.docs.get("ovis-layout")!.version).toBe(2);
    expect(Object.keys(await rects(socket))).toEqual(["t1", "t2"]);
  });

  it("moves a divider, resizes, swaps and zooms panes in the document", async () => {
    const { socket } = await core([labeled("t1")]);
    await herdrRpc("pane.split", { target_pane_id: "t1", direction: "right" }, socket);
    await herdrRpc("layout.set_split_ratio", { tab_id: "T", path: [], ratio: 0.3 }, socket);
    expect((await rects(socket))["t1"]!.width).toBe(300);
    const resized = await herdrRpc<{ resize: { changed: boolean; layout: { panes: { pane_id: string; rect: { width: number } }[] } } }>("pane.resize", { pane_id: "t1", direction: "right", amount: 0.2 }, socket);
    expect(resized.resize.changed).toBe(true);
    expect(resized.resize.layout.panes[0]!.rect.width).toBe(500);
    const swapped = await herdrRpc<{ swap: { changed: boolean; target_pane_id: string } }>("pane.swap", { pane_id: "t1", direction: "right" }, socket);
    expect(swapped.swap).toMatchObject({ changed: true, target_pane_id: "t2" });
    expect((await rects(socket))["t2"]!.x).toBe(0);
    expect((await herdrRpc<{ swap: { changed: boolean; reason: string } }>("pane.swap", { pane_id: "t2", direction: "left" }, socket)).swap).toMatchObject({ changed: false, reason: "no_neighbor" });
    const zoomed = await herdrRpc<{ zoom: { zoomed: boolean; focused_pane_id: string } }>("pane.zoom", { pane_id: "t1", mode: "toggle" }, socket);
    expect(zoomed.zoom).toMatchObject({ zoomed: true, focused_pane_id: "t1" });
    expect((await sessionSnapshot(socket)).layouts[0]).toMatchObject({ zoomed: true, focused_pane_id: "t1" });
    expect((await herdrRpc<{ zoom: { changed: boolean; reason: string } }>("pane.zoom", { pane_id: "t1", mode: "on" }, socket)).zoom).toMatchObject({ changed: false, reason: "already_zoomed" });
    await herdrRpc("pane.zoom", { pane_id: "t1", mode: "off" }, socket);
    expect((await sessionSnapshot(socket)).layouts[0]!.zoomed).toBe(false);
    await herdrRpc("pane.zoom", { pane_id: "t1", mode: "on" }, socket);
    await herdrRpc("pane.split", { target_pane_id: "t1", direction: "down" }, socket);
    expect((await sessionSnapshot(socket)).layouts[0]).toMatchObject({ zoomed: false });
  });

  it("moves a pane beside another of its tab in one edit of the document, on every side (#1819)", async () => {
    const { socket, store } = await core([labeled("t1")]);
    await herdrRpc("pane.split", { target_pane_id: "t1", direction: "right" }, socket);
    const writes = store.writes.length;
    expect(await paneMoveBeside("t1", "t2", "down", socket)).toEqual({ changed: true, reason: null });
    expect(store.writes).toHaveLength(writes + 1);
    expect(await rects(socket)).toEqual({ t2: { x: 0, y: 0, width: 1000, height: 500 }, t1: { x: 0, y: 500, width: 1000, height: 500 } });
    await paneMoveBeside("t1", "t2", "up", socket);
    expect(await rects(socket)).toEqual({ t1: { x: 0, y: 0, width: 1000, height: 500 }, t2: { x: 0, y: 500, width: 1000, height: 500 } });
    await paneMoveBeside("t1", "t2", "right", socket);
    expect(await rects(socket)).toEqual({ t2: { x: 0, y: 0, width: 500, height: 1000 }, t1: { x: 500, y: 0, width: 500, height: 1000 } });
    await paneMoveBeside("t1", "t2", "left", socket);
    expect(await rects(socket)).toEqual({ t1: { x: 0, y: 0, width: 500, height: 1000 }, t2: { x: 500, y: 0, width: 500, height: 1000 } });
    await herdrRpc("pane.zoom", { pane_id: "t2", mode: "on" }, socket);
    await paneMoveBeside("t1", "t2", "down", socket);
    expect((await sessionSnapshot(socket)).layouts[0]).toMatchObject({ zoomed: false });
  });

  it("brings a pane of another tab beside a pane by its labels and one edit, refuses where Herdr arranges, and rejects racing moves", async () => {
    const store = documents();
    store.docs.set("ovis-layout", { version: 1, value: { schema: 1, workspaces: [
      { id: "S", tabs: [
        { id: "T", zoomed: null, root: { split: "right", ratio: 0.5, first: { leaf: "t1" }, second: { leaf: "t2" } } },
        { id: "U", zoomed: null, root: { split: "down", ratio: 0.5, first: { leaf: "t3" }, second: { leaf: "t4" } } },
      ] },
      { id: "R", tabs: [{ id: "V", zoomed: null, root: { leaf: "t5" } }] },
    ] } });
    const { socket, terminals } = await core([labeled("t1"), labeled("t2"), labeled("t3", "S", "U"), labeled("t4", "S", "U"), labeled("t5", "R", "V")], store);
    const tabOf = async (tab: string) => Object.fromEntries((await sessionSnapshot(socket)).layouts.find((l) => l.tab_id === tab)!.panes.map((p) => [p.pane_id, p.rect]));
    expect(await paneMoveBeside("t3", "t1", "right", socket)).toEqual({ changed: true, reason: null });
    expect(store.writes).toHaveLength(1);
    expect(terminals.find((e) => e.address === "t3")!.labels).toMatchObject({ "herdr.space": "S", "herdr.tab": "T" });
    expect(await tabOf("T")).toEqual({ t1: { x: 0, y: 0, width: 250, height: 1000 }, t3: { x: 250, y: 0, width: 250, height: 1000 }, t2: { x: 500, y: 0, width: 500, height: 1000 } });
    expect(Object.keys(await tabOf("U"))).toEqual(["t4"]);
    const moved = await herdrRpc<{ move_result: { changed: boolean; pane: { pane_id: string; tab_id: string }; closed_tab_id: string | null; closed_workspace_id: string | null } }>("pane.move", { pane_id: "t5", destination: { type: "tab", tab_id: "T", target_pane_id: "t2", split: "down" } }, socket);
    expect(moved.move_result).toMatchObject({ changed: true, pane: { pane_id: "t5", tab_id: "T" }, closed_tab_id: "V", closed_workspace_id: "R" });
    expect((await tabOf("T"))["t5"]).toEqual({ x: 500, y: 500, width: 500, height: 500 });
    expect((await sessionSnapshot(socket)).workspaces.map((w) => w.workspace_id)).toEqual(["S"]);
    const writes = store.writes.length;
    store.docs.set("herdr-app", { value: { spaces: [] }, version: 1 });
    await expect(paneMoveBeside("t4", "t1", "down", socket)).rejects.toMatchObject({ code: "unsupported" });
    expect(store.writes).toHaveLength(writes);
    expect(terminals.find((e) => e.address === "t4")!.labels).toMatchObject({ "herdr.tab": "U" });

    const raceStore = documents();
    let held: HcTerminal[] = [];
    const read = raceStore.handlers["doc.get"];
    raceStore.handlers["doc.get"] = (params) => {
      const at = held.findIndex((e) => e.address === "t3");
      if (params["name"] === "ovis-layout" && at !== -1 && held[at]!.labels?.["herdr.tab"] === "T") held[at] = { ...held[at]!, labels: { ...held[at]!.labels, "herdr.tab": "U" } };
      return read(params);
    };
    const race = await core([labeled("t1"), labeled("t3", "S", "U"), labeled("t4", "S", "U")], raceStore);
    held = race.terminals;
    await expect(herdrRpc("pane.move", { pane_id: "t3", destination: { type: "tab", tab_id: "T", target_pane_id: "t1", split: "right" } }, race.socket)).rejects.toMatchObject({ code: "pane_not_moved" });
    expect(raceStore.writes).toEqual([]);
  });

  it("reorders workspaces and tabs, Other terminals staying last", async () => {
    const { socket } = await core([labeled("t1", "A", "A1"), labeled("t2", "A", "A2"), labeled("t3", "B", "B1"), terminal("t4")]);
    await herdrRpc("workspace.move", { workspace_id: "B", insert_index: 0 }, socket);
    await herdrRpc("tab.move", { tab_id: "A2", insert_index: 0 }, socket);
    const shown = await sessionSnapshot(socket);
    expect(shown.workspaces.map((w) => w.workspace_id)).toEqual(["B", "A", "hc-other"]);
    expect(shown.tabs.filter((t) => t.workspace_id === "A").map((t) => t.tab_id)).toEqual(["A2", "A1"]);
  });

  it("drops a closed pane from its tab and adds one labeled into it from elsewhere to its right", async () => {
    const { socket, terminals } = await core([labeled("t1")]);
    await herdrRpc("pane.split", { target_pane_id: "t1", direction: "down" }, socket);
    terminals.splice(0, 1);
    expect(await rects(socket)).toEqual({ t2: { x: 0, y: 0, width: 1000, height: 1000 } });
    terminals.push(labeled("t9"));
    expect(await rects(socket)).toEqual({ t2: { x: 0, y: 0, width: 500, height: 1000 }, t9: { x: 500, y: 0, width: 500, height: 1000 } });
  });

  it("keeps another client's reorder that landed first, applying this move to the order as it is then", async () => {
    const order = (ids: string[]) => ({ schema: 1, workspaces: ids.map((id) => ({ id, tabs: [{ id: `${id}1`, zoomed: null, root: { leaf: `t${id}` } }] })) });
    const store = documents(0, (docs) => docs.set("ovis-layout", { value: order(["D", "A", "B", "C"]), version: docs.get("ovis-layout")!.version + 1 }));
    store.docs.set("ovis-layout", { value: order(["A", "B", "C", "D"]), version: 1 });
    const { socket } = await core(["A", "B", "C", "D"].map((id) => labeled(`t${id}`, id, `${id}1`)), store);
    await herdrRpc("workspace.move", { workspace_id: "B", insert_index: 4 }, socket);
    expect((await sessionSnapshot(socket)).workspaces.map((w) => w.workspace_id)).toEqual(["D", "A", "C", "B"]);
  });

  it("moves a workspace dropped after Other terminals to the end, and a tab dropped among helpers' tabs after their parent's", async () => {
    const { socket } = await core([labeled("t1", "A", "A1"), labeled("t2", "A", "A2"), terminal("t5", { parent: "t1" }), labeled("t3", "B", "B1"), terminal("t4")]);
    await herdrRpc("workspace.move", { workspace_id: "A", insert_index: 3 }, socket);
    let shown = await sessionSnapshot(socket);
    expect(shown.workspaces.map((w) => w.workspace_id)).toEqual(["B", "A", "hc-other"]);
    expect(shown.tabs.filter((t) => t.workspace_id === "A").map((t) => t.tab_id)).toEqual(["A1", "A:t5", "A2"]);
    await herdrRpc("tab.move", { tab_id: "A2", insert_index: 1 }, socket);
    shown = await sessionSnapshot(socket);
    expect(shown.tabs.filter((t) => t.workspace_id === "A").map((t) => t.tab_id)).toEqual(["A1", "A:t5", "A2"]);
    await herdrRpc("tab.move", { tab_id: "A2", insert_index: 0 }, socket);
    shown = await sessionSnapshot(socket);
    expect(shown.tabs.filter((t) => t.workspace_id === "A").map((t) => t.tab_id)).toEqual(["A2", "A1", "A:t5"]);
  });

  it("starts no shell for a split a newer Ovis's layout would refuse, and says when a split pane could not be placed", async () => {
    const foreign = documents();
    foreign.docs.set("ovis-layout", { value: { schema: 2 }, version: 3 });
    const refused = await core([labeled("t1")], foreign);
    expect((await ping(refused.socket)).layout).toEqual({ rename: true, split: false, move: true, arrange: false, worktrees: true });
    await expect(herdrRpc("pane.split", { target_pane_id: "t1", direction: "down" }, refused.socket)).rejects.toMatchObject({ code: "unsupported" });
    expect(refused.terminals.map((held) => held.address)).toEqual(["t1"]);
    const busy = await core([labeled("t1")], documents(2));
    await expect(herdrRpc("pane.split", { target_pane_id: "t1", direction: "down" }, busy.socket)).rejects.toMatchObject({ code: "layout_not_saved" });
    expect(Object.keys(await rects(busy.socket))).toEqual(["t1", "t2"]);
  });

  it("neither reads nor overwrites a layout a newer Ovis wrote, and leaves the Herdr app's document alone", async () => {
    const store = documents();
    store.docs.set("ovis-layout", { value: { schema: 2, anything: true }, version: 4 });
    const { socket } = await core([labeled("t1"), labeled("t2")], store);
    expect(Object.keys(await rects(socket))).toEqual(["t1", "t2"]);
    await expect(herdrRpc("layout.set_split_ratio", { tab_id: "T", path: [], ratio: 0.3 }, socket)).rejects.toMatchObject({ code: "unsupported" });
    expect(store.writes).toEqual([]);
    store.docs.delete("ovis-layout");
    store.docs.set("herdr-app", { value: { spaces: [] }, version: 1 });
    await expect(herdrRpc("pane.zoom", { pane_id: "t1" }, socket)).rejects.toMatchObject({ code: "unsupported" });
    expect(store.writes).toEqual([]);
  });

  it("names a pane in a label, and shows the terminal's own name once it is cleared", async () => {
    const { socket, terminals } = await core([labeled("t1", "S", "T", { name: "shell" })]);
    await herdrRpc("pane.rename", { pane_id: "t1", label: "logs" }, socket);
    expect(terminals[0]!.labels).toMatchObject({ "ovis.pane": "logs" });
    expect((await paneGet("t1", socket)).label).toBe("logs");
    await herdrRpc("pane.rename", { pane_id: "t1", label: null }, socket);
    expect((await paneGet("t1", socket)).label).toBe("shell");
  });

  describe("the hc calls of each layout method", () => {
    const known = (zoomed: string | null = null, ratio = 0.5) => ({
      schema: 1, workspaces: [
        { id: "A", tabs: [{ id: "A1", zoomed, root: { split: "right", ratio, first: { leaf: "t1" }, second: { leaf: "t2" } } }, { id: "A2", zoomed: null, root: { leaf: "t3" } }] },
        { id: "B", tabs: [{ id: "B1", zoomed: null, root: { leaf: "t4" } }] },
      ],
    });
    const callsOf = async (method: string, params: Record<string, unknown>, layout: unknown = known(), docs = documents(), adjust = (handlers: Record<string, Handler>) => handlers) => {
      docs.docs.set("ovis-layout", { value: layout, version: 1 });
      const store = { ...docs, handlers: adjust({ ...docs.handlers, "terminal.kill": () => ({}), "terminal.rm": () => ({}) }) as typeof docs.handlers };
      const { socket, cores } = await core([labeled("t1", "A", "A1", { labels: { "ovis.pane": "logs" } }), labeled("t2", "A", "A1"), labeled("t3", "A", "A2"), labeled("t4", "B", "B1")], store);
      const from = cores.flatMap((held) => held.calls).length;
      const answer = await herdrRpc(method, params, socket).catch((error: unknown) => ({ refused: error instanceof HerdrError ? error.code : String(error) }));
      const steps = cores.flatMap((held) => held.calls).slice(from).map((call) => (call.method.startsWith("doc.") ? `${call.method} ${String(call.params["name"])}` : call.method));
      return { answer, store, steps };
    };
    const SNAPSHOT = ["terminal.list", "doc.get herdr-app", "doc.get ovis-layout"];
    const EDIT = ["doc.get ovis-layout", "terminal.list", "doc.get herdr-app", "doc.set ovis-layout"];
    const EDIT_UNCHANGED = ["doc.get ovis-layout", "terminal.list", "doc.get herdr-app"];

    const edits: [string, Record<string, unknown>, string[]][] = [
      ["pane.split", { target_pane_id: "t1", direction: "down" }, [...SNAPSHOT, "terminal.get", "doc.get ovis-layout", "terminal.run", ...SNAPSHOT, ...EDIT, ...SNAPSHOT]],
      ["layout.set_split_ratio", { tab_id: "A1", path: [], ratio: 0.3 }, [...EDIT]],
      ["pane.resize", { pane_id: "t1", direction: "right", amount: 0.1 }, [...EDIT, ...SNAPSHOT]],
      ["pane.swap", { pane_id: "t1", direction: "right" }, [...EDIT, ...SNAPSHOT]],
      ["pane.zoom", { pane_id: "t1" }, [...EDIT, ...SNAPSHOT]],
      ["pane.move", { pane_id: "t1", destination: { type: "tab", tab_id: "A1", target_pane_id: "t2", split: "down" } }, [...EDIT, ...SNAPSHOT]],
      ["tab.move", { tab_id: "A2", insert_index: 0 }, [...SNAPSHOT, ...EDIT, ...SNAPSHOT]],
      ["workspace.move", { workspace_id: "B", insert_index: 0 }, [...SNAPSHOT, ...EDIT]],
    ];
    const relabels: [string, Record<string, unknown>, string[]][] = [
      ["pane.move", { pane_id: "t3", destination: { type: "new_tab", workspace_id: "B" } }, [...SNAPSHOT, "terminal.label", ...SNAPSHOT]],
      ["workspace.rename", { workspace_id: "A", label: "api" }, [...SNAPSHOT, "terminal.label", "terminal.label", "terminal.label"]],
      ["tab.rename", { tab_id: "A1", label: "main" }, [...SNAPSHOT, "terminal.label", "terminal.label"]],
      ["pane.rename", { pane_id: "t2", label: "build" }, [...SNAPSHOT, "terminal.label"]],
      ["pane.close", { pane_id: "t3" }, [...SNAPSHOT, "terminal.kill", "terminal.rm"]],
      ["tab.close", { tab_id: "A2" }, [...SNAPSHOT, "terminal.kill", "terminal.rm"]],
      ["workspace.close", { workspace_id: "B" }, [...SNAPSHOT, "terminal.kill", "terminal.rm"]],
    ];
    const shells: [string, Record<string, unknown>, string[]][] = [
      ["workspace.create", { label: "web" }, ["terminal.run", ...SNAPSHOT]],
      ["tab.create", { workspace_id: "A" }, [...SNAPSHOT, "terminal.run", ...SNAPSHOT]],
    ];

    it.each([...edits, ...relabels, ...shells])("%s asks hc in today's order", async (method, params, expected) => {
      const { answer, steps } = await callsOf(method, params);
      expect(answer).not.toHaveProperty("refused");
      expect(steps).toEqual(expected);
    });

    it("brings a pane of another tab in after the edit that finds it outside: its labels, then the edit, then the snapshot", async () => {
      const { answer, steps } = await callsOf("pane.move", { pane_id: "t3", destination: { type: "tab", tab_id: "A1", target_pane_id: "t1", split: "right" } });
      expect(answer).toMatchObject({ move_result: { changed: true, closed_tab_id: "A2", closed_workspace_id: null } });
      expect(steps).toEqual([...EDIT_UNCHANGED, ...SNAPSHOT, "terminal.get", "terminal.label", ...EDIT, ...SNAPSHOT]);
    });

    it("reads Ovis's document before the terminals in every edit it writes", async () => {
      for (const [method, params] of edits) {
        const { steps } = await callsOf(method, params);
        const write = steps.indexOf("doc.set ovis-layout");
        const read = steps.lastIndexOf("doc.get ovis-layout", write);
        expect([method, write > -1, read > -1, read < steps.lastIndexOf("terminal.list", write)]).toEqual([method, true, true, true]);
      }
    });

    it("makes the whole edit again, Ovis's document first, when one other writer came first", async () => {
      const { answer, steps, store } = await callsOf("layout.set_split_ratio", { tab_id: "A1", path: [], ratio: 0.3 }, known(), documents(1));
      expect(answer).toEqual({ type: "ok" });
      expect(steps).toEqual([...EDIT, ...EDIT]);
      expect(store.docs.get("ovis-layout")!.version).toBe(3);
    });

    it("makes the edit once when the write fails for any reason but another writer", async () => {
      const unavailable = (): never => { throw Object.assign(new Error("busy"), { kind: "unavailable" }); };
      const { answer, steps } = await callsOf("layout.set_split_ratio", { tab_id: "A1", path: [], ratio: 0.3 }, known(), documents(), (handlers) => ({ ...handlers, "doc.set": unavailable }));
      expect(answer).toEqual({ refused: "server_unavailable" });
      expect(steps).toEqual([...EDIT]);
    });

    it("asks nothing more in an edit whose read of Ovis's document fails", async () => {
      const { answer, steps } = await callsOf("layout.set_split_ratio", { tab_id: "A1", path: [], ratio: 0.3 }, known(), documents(), (handlers) => ({
        ...handlers,
        "doc.get": (params) => {
          if (params["name"] === "ovis-layout") throw Object.assign(new Error("busy"), { kind: "unavailable" });
          return handlers["doc.get"]!(params);
        },
      }));
      expect(answer).toEqual({ refused: "server_unavailable" });
      expect(steps).toEqual(["doc.get ovis-layout"]);
    });

    it("asks hc nothing for an edit on a core that writes no documents", async () => {
      const { answer, steps } = await callsOf("pane.zoom", { pane_id: "t1" }, known(), documents(), (handlers) => Object.fromEntries(Object.entries(handlers).filter(([name]) => name !== "doc.set")));
      expect(answer).toEqual({ refused: "unsupported" });
      expect(steps).toEqual([]);
    });

    it.each([
      ["pane.resize", "a pane with no border", { pane_id: "t3", direction: "right" }, { resize: { changed: false, reason: "unchanged" } }, undefined],
      ["pane.resize", "a divider at its limit", { pane_id: "t1", direction: "left", amount: 0.5 }, { resize: { changed: false, reason: "unchanged" } }, known(null, 0.1)],
      ["pane.swap", "toward no neighbour", { pane_id: "t1", direction: "left" }, { swap: { changed: false, reason: "no_neighbor", target_pane_id: null } }, undefined],
      ["pane.swap", "with itself", { pane_id: "t1", target_pane_id: "t1" }, { swap: { changed: false, reason: "same_pane", target_pane_id: "t1" } }, undefined],
      ["pane.swap", "with another tab's pane", { pane_id: "t1", target_pane_id: "t3" }, { swap: { changed: false, reason: "cross_tab", target_pane_id: "t3" } }, undefined],
      ["pane.zoom", "of a tab's only pane", { pane_id: "t3" }, { zoom: { changed: false, reason: "single_pane", zoomed: false } }, undefined],
      ["pane.zoom", "off where nothing is zoomed", { pane_id: "t1", mode: "off" }, { zoom: { changed: false, reason: "already_unzoomed", zoomed: false } }, undefined],
      ["pane.zoom", "on where it is zoomed", { pane_id: "t1", mode: "on" }, { zoom: { changed: false, reason: "already_zoomed", zoomed: true } }, known("t1")],
      ["pane.move", "beside itself", { pane_id: "t1", destination: { type: "tab", tab_id: "A1", target_pane_id: "t1", split: "down" } }, { move_result: { changed: false, reason: "same_pane" } }, undefined],
      ["layout.set_split_ratio", "where no split is", { tab_id: "A2", path: [], ratio: 0.3 }, { refused: "split_not_found" }, undefined],
      ["pane.rename", "to the name it has", { pane_id: "t1", label: "logs" }, { type: "ok" }, undefined],
    ] as [string, string, Record<string, unknown>, Record<string, unknown>, ReturnType<typeof known>?][])(
      "%s %s writes no document", async (method, _what, params, answered, layout) => {
        const { answer, steps, store } = await callsOf(method, params, layout);
        expect(answer).toMatchObject(answered);
        expect(steps.filter((step) => step.startsWith("doc.set"))).toEqual([]);
        expect(steps.slice(0, 3)).toEqual(method === "pane.rename" ? SNAPSHOT : EDIT_UNCHANGED);
        expect(store.writes).toEqual([]);
      },
    );

    it.each([
      ["layout.set_split_ratio", { tab_id: "A1", path: [], ratio: 0.5 }, { type: "ok" }],
      ["tab.move", { tab_id: "A1", insert_index: 0 }, { type: "tab_list" }],
      ["workspace.move", { workspace_id: "A", insert_index: 0 }, { type: "ok" }],
      ["pane.move", { pane_id: "t2", destination: { type: "tab", tab_id: "A1", target_pane_id: "t1", split: "right" } }, { move_result: { changed: true, reason: null } }],
    ] as [string, Record<string, unknown>, Record<string, unknown>][])(
      "%s to where it already is writes the same document again", async (method, params, answered) => {
        const { answer, steps, store } = await callsOf(method, params);
        expect(answer).toMatchObject(answered);
        expect(steps.filter((step) => step.startsWith("doc.set"))).toEqual(["doc.set ovis-layout"]);
        expect(store.docs.get("ovis-layout")).toEqual({ value: known(), version: 2 });
      },
    );
  });
});

describe("another machine of the core, as its own PC (#2497)", () => {
  const listed = () => [terminal("t5", { cwd: "/here" }), terminal("lab/t1", { cwd: "/there", pid: 41, foreground: { name: "bash", pid: 41 } }), terminal("lab/t2", { parent: "lab/t1" }), terminal("vps/t1")];
  const LAB_LAYOUT = { spaces: [{ id: "lab-s1", name: "lab work", tabs: [{ id: "lab-s1t1", name: "", root: { type: "row", id: "r", children: [{ type: "block", id: "b1", content: { terminal: "t1" } }] } }] }] };
  const labDoc: Record<string, Handler> = { "doc.get": (params) => ({ value: params["on"] === "lab-id" ? LAB_LAYOUT : LAYOUT, version: 1 }) };
  const execAnswer = (stdout: string, opts: { code?: number; truncated?: boolean; stderr?: string } = {}) => ({
    code: opts.code ?? 0, timed_out: false, truncated: opts.truncated ?? false,
    stdout: Buffer.from(stdout).toString("base64"), stderr: Buffer.from(opts.stderr ?? "").toString("base64"),
  });

  it.each([
    ["0.1.22", "0.1.23", false], ["0.1.23", "0.1.18", false], ["0.1.23", "0.1.23", true], ["0.1.22", undefined, false], ["0.1.23", undefined, true],
  ] as const)("trusts status time: local %s, remote %s → %s", async (local, remote, trusted) => {
    const status = { app: "codex", state: "working" }, address = remote === undefined ? "t1" : "lab/t1";
    const terminals = [terminal(address, { status, status_ms: 1000 })];
    const sub = await subscribeSetup(terminals, [{ type: "pane.agent_status_changed", pane_id: "t1" }], {
      initial: terminals, machine: remote === undefined ? undefined : "lab", stopOn: () => true,
      extra: {
        hello: () => ({ version: local }),
        "machine.list": () => ({ machines: remote === undefined ? [] : [{ name: "lab", id: "lab-id", state: "connected", version: remote }] }),
      },
    });
    const pane = (await sessionSnapshot(sub.socket)).panes[0];
    expect(pane).toMatchObject({ pane_id: "t1", agent_status: "working" });
    sub.event(2, "status", address, { status: { ...status, state: "blocked" }, status_ms: 2000 });
    await sub.done;
    const frame = sub.frames[0]!;
    expect(frame).toMatchObject({ data: { pane_id: "t1", agent_status: "blocked" } });
    if (trusted) {
      expect(pane).toMatchObject({ core_status_time: { state: "working", status_ms: 1000 } });
      expect(frame.data).toMatchObject({ core_status_time: { state: "blocked", status_ms: 2000 } });
    } else {
      expect(pane).not.toHaveProperty("core_status_time");
      expect(frame.data).not.toHaveProperty("core_status_time");
    }
  });

  it("shows only that machine's terminals, by its own addresses, laid out by its own document", async () => {
    const { socket, cores } = await setup(listed(), labDoc, undefined, "lab");
    const snapshot = await sessionSnapshot(socket);
    expect(snapshot.workspaces.map((w) => w.label)).toEqual(["lab work"]);
    expect(snapshot.panes.map((p) => [p.pane_id, p.cwd, p.parent_pane_id ?? null])).toEqual([["t1", "/there", null], ["t2", "/home/u", "t1"]]);
    expect(cores[0]!.calls.filter((call) => call.method === "doc.get").map((call) => call.params["on"])).toEqual(["lab-id", "lab-id"]);
  });

  it("nests a linked worktree's workspace under its repository by git run on that machine, not on this disk", async () => {
    const asked: string[][] = [];
    const { socket, cores } = await setup([terminal("lab/t1", { cwd: "/srv/lab/wt" })], {
      ...labDoc,
      "machine.exec": (params) => {
        const argv = params["argv"] as string[];
        asked.push(argv);
        if (argv.includes("rev-parse")) return execAnswer("/srv/lab/wt\n/srv/lab/.git\n/srv/lab/.git/worktrees/wt\n");
        return execAnswer("worktree /srv/lab\0HEAD abc\0branch refs/heads/main\0\0worktree /srv/lab/wt\0HEAD def\0branch refs/heads/fix\0\0");
      },
    }, undefined, "lab");
    expect((await sessionSnapshot(socket)).workspaces[0]!.worktree).toEqual({ repo_key: "/srv/lab/.git", repo_name: "lab", repo_root: "/srv/lab", checkout_path: "/srv/lab/wt", is_linked_worktree: true });
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((argv) => argv.slice(argv.indexOf("/usr/bin/git"), argv.indexOf("/usr/bin/git") + 3).join(" ") === "/usr/bin/git -C /srv/lab/wt")).toBe(true);
    const execs = cores[0]!.calls.filter((call) => call.method === "machine.exec");
    expect(execs.length).toBeGreaterThan(0);
    expect(execs.every((call) => call.params["on"] === "lab-id")).toBe(true);
    expect(execs.every((call) => (call.params["env"] as Record<string, string> | undefined)?.["LC_ALL"] === "C")).toBe(true);
  });

  it("runs a program without a terminal on that machine, not on this PC's core", async () => {
    const { hc, cores } = await setup(listed(), { "machine.exec": () => ({ ...execAnswer(""), ms: 1 }) }, undefined, "lab");
    await hc.call("machine.exec", { argv: ["/usr/bin/env", "-0"], timeout: 5 });
    expect(cores.flatMap((core) => core.calls.filter((call) => call.method === "machine.exec").map((call) => call.params["on"]))).toEqual(["lab-id"]);
  });

  it("asks that machine's git about the folder itself, not a repository its core was started in", async () => {
    const inherited = { GIT_DIR: "/home/u/.dotfiles", GIT_WORK_TREE: "/home/u" };
    const { socket } = await setup([terminal("lab/t1", { cwd: "/srv/plain" })], {
      ...labDoc,
      "machine.exec": (params) => {
        const argv = params["argv"] as string[];
        const unset = argv[0] === "/usr/bin/env" ? argv.filter((_, at) => argv[at - 1] === "-u") : [];
        if (Object.keys(inherited).some((name) => !unset.includes(name))) {
          return execAnswer(argv.includes("rev-parse") ? "/srv/plain\n/home/u/.dotfiles\n/home/u/.dotfiles\n" : "worktree /home/u\0HEAD abc\0branch refs/heads/main\0\0");
        }
        return execAnswer("", { code: 128, stderr: "fatal: not a git repository" });
      },
    }, undefined, "lab");
    expect((await sessionSnapshot(socket)).workspaces[0]!.worktree ?? null).toBeNull();
  });

  it("draws nothing from a listing that machine's core cut short", async () => {
    const { socket } = await setup([terminal("lab/t1", { cwd: "/srv/lab/wt" })], {
      ...labDoc,
      "machine.exec": (params) => (params["argv"] as string[]).includes("rev-parse")
        ? execAnswer("/srv/lab/wt\n/srv/lab/.git\n/srv/lab/.git/worktrees/wt\n")
        : execAnswer("worktree /srv/la", { truncated: true }),
    }, undefined, "lab");
    expect((await sessionSnapshot(socket)).workspaces[0]!.worktree ?? null).toBeNull();
  });

  it("lists that machine's checkouts by line when its git is older than 2.36, whatever its language", async () => {
    const { socket } = await setup([terminal("lab/t1", { cwd: "/srv/lab/wt" })], {
      ...labDoc,
      "machine.exec": (params) => {
        const argv = params["argv"] as string[];
        const english = (params["env"] as Record<string, string> | undefined)?.["LC_ALL"] === "C";
        if (argv.includes("rev-parse")) return execAnswer("/srv/lab/wt\n/srv/lab/.git\n/srv/lab/.git/worktrees/wt\n");
        if (argv.includes("-z")) return execAnswer("", { code: 129, stderr: english ? "error: unknown switch `z'\n" : "Fehler: Unbekannter Schalter `z'\n" });
        return execAnswer("worktree /srv/lab\nHEAD abc\nbranch refs/heads/main\n\nworktree /srv/lab/wt\nHEAD def\nbranch refs/heads/fix\n\n");
      },
    }, undefined, "lab");
    expect((await sessionSnapshot(socket)).workspaces[0]!.worktree).toEqual({ repo_key: "/srv/lab/.git", repo_name: "lab", repo_root: "/srv/lab", checkout_path: "/srv/lab/wt", is_linked_worktree: true });
  });

  it("reaches each terminal by its address on the core, and starts a new one there", async () => {
    let started: Record<string, unknown> = {};
    const { socket, cores } = await setup(listed(), {
      "terminal.run": (params) => { started = params; return terminal("lab/t9", { labels: params["labels"] as Record<string, string> }); },
    }, undefined, "lab");
    await paneSendKeys("t1", ["Up"], socket);
    expect(cores[0]!.calls.find((call) => call.method === "terminal.keys")?.params).toEqual({ terminal: "lab-id/t1", keys: ["up"] });
    expect(await errorCode(paneSendText("vps/t1", "x", socket))).toBe("pane_not_found");
    await workspaceCreate({ label: "new" }, socket).catch(() => null);
    expect(started["on"]).toBe("lab-id");
  });

  it("reaches no other machine that took its name after a rename", async () => {
    const { socket, cores } = await setup(listed(), { "machine.list": () => ({ machines: [{ name: "lab", id: "vps-id", host: "vps", state: "connected", target: "vps", version: "0.1.17" }] }) }, undefined, "lab");
    expect(await errorCode(paneSendText("t1", "x", socket))).toBe("connect_failed");
    expect(cores[0]!.typed).toEqual([]);
    expect(cores[0]!.calls.filter((call) => call.method !== "machine.list" && call.method !== "hello")).toEqual([]);
  });

  it("tells no process of that machine, and opens no checkout here", async () => {
    const { socket, cores } = await setup(listed(), {}, undefined, "lab");
    expect(await paneProcessInfo("t1", socket)).toEqual({ pane_id: "t1", shell_pid: null, foreground_process_group_id: null, foreground_processes: [] });
    expect(cores).toEqual([]);
    expect((await ping(socket)).layout?.worktrees).toBe(false);
    expect(cores[0]!.calls.filter((call) => call.method === "terminal.get")).toEqual([]);
    expect(await errorCode(worktreeList("lab-s1", socket))).toBe("unsupported");
  });

  it("offers and starts an agent there from Linux or macOS by what hc says runs in its shell", async () => {
    for (const platform of ["linux", "darwin"] as const) {
      const shell = { pid: 41, name: "bash" };
      const record = terminal("lab/t1", { pid: 41, argv: ["/bin/bash"], foreground: shell });
      const holder: { cores: FakeCore[] } = { cores: [] };
      const ready = await setup([record], { "terminal.get": () => ({ ...record, foreground: holder.cores[0]?.typed.length ? { pid: 42, name: "claude" } : shell }) }, undefined, "lab", { platform, processTable: () => { throw new Error("no process table off Windows"); } });
      holder.cores = ready.cores;
      const kinds = (await agentManifests(ready.socket)).manifests.map((m) => m.agent);
      expect(kinds).toContain("claude");
      expect(kinds).toContain("codex");
      expect(kinds).not.toContain("cmd");
      await agentStart({ name: "x", kind: "claude", paneId: "t1" }, ready.socket);
      expect(ready.cores[0]!.typedText()).toBe("\u0015'claude'\r");
    }
  });

  it("names that machine's process in front by its own platform, and again as a foreground event tells a new folder", async () => {
    const shim = { pid: 42, name: "letta.cmd", argv: ["letta.cmd"] };
    const sub = await subscribeSetup(listed(), [{ type: "pane.updated" }, { type: "pane.agent_status_changed", pane_id: "t1" }], {
      initial: [terminal("lab/t1", { cwd: "", foreground: shim })], machine: "lab",
    });
    sub.event(2, "status", "lab/t1", { status: { state: "working" } });
    sub.event(3, "foreground", "lab/t1", { ...shim, pid: 43, cwd: "C:\\Users\\u" });
    sub.event(4, "foreground", "lab/t1", { pid: 44, name: "cmd", argv: ["cmd"], cwd: "/home/u" });
    sub.missed(9);
    await sub.ended;
    expect(sub.frames).toEqual([
      statusChanged("t1", "working", null), paneUpdated("t1"),
      statusChanged("t1", "working", "letta"), paneUpdated("t1"),
      statusChanged("t1", "working", "cmd"),
    ]);
  });

  it("streams that machine's events as its own, and none of this PC's or another machine's", async () => {
    const sub = await subscribeSetup(listed(), [{ type: "pane.created" }, { type: "layout.updated" }, { type: "pane.agent_status_changed", pane_id: "t1" }], {
      initial: listed(), machine: "lab",
    });
    sub.event(2, "status", "t1", { status: { app: "codex", state: "working" } });
    sub.event(3, "created", "vps/t3", { address: "vps/t3", state: "live", turn: 0 });
    sub.core.notify(sub.channel, "event", { seq: 4, type: "doc", data: { name: "herdr-app", version: 2 } });
    sub.event(5, "status", "lab/t1", { status: { app: "codex", state: "working" } });
    sub.core.notify(sub.channel, "event", { seq: 6, type: "doc", machine: "lab", data: { name: "herdr-app", version: 2 } });
    sub.event(7, "created", "lab/t4", { address: "lab/t4", state: "live", turn: 0, parent: "lab/t1" });
    sub.missed(8);
    await sub.ended;
    expect(sub.frames).toEqual([
      statusChanged("t1", "working", "codex"),
      { event: "layout.updated", data: { type: "layout_updated" } },
      { event: "pane.created", data: { type: "pane_created", pane_id: "t4" } },
    ]);
  });

  it("reads a pane's place from a recent snapshot, not a list of every terminal", async () => {
    const { socket, cores } = await setup(listed(), { "terminal.read": () => ({ text: "ok", complete: true }) }, undefined, "lab");
    await sessionSnapshot(socket);
    await paneRead({ paneId: "t1", source: "detection", format: "text" }, socket);
    await paneRead({ paneId: "t2", source: "detection", format: "text" }, socket);
    const counts = new Map<string, number>();
    for (const call of cores[0]!.calls) counts.set(call.method, (counts.get(call.method) ?? 0) + 1);
    expect([counts.get("terminal.list"), counts.get("doc.get"), counts.get("terminal.read")]).toEqual([1, 2, 2]);
  });
});

describe("reads of the core at once & screen reads", () => {
  it("share the read that begins after them, never one begun before (#5227)", async () => {
    let terminals = [terminal("t1")], lists = 0, hold: ReturnType<typeof Promise.withResolvers<void>> | null = null;
    const held = Promise.withResolvers<void>();
    const { socket } = await setup([], {
      "terminal.list": async () => {
        lists++;
        const seen = terminals;
        if (hold !== null) { const r = hold; hold = null; held.resolve(); await r.promise; }
        return { terminals: seen, hidden_finished: 0 };
      },
    });
    const release = Promise.withResolvers<void>();
    hold = release;
    const before = lists, first = sessionSnapshot(socket);
    await held.promise;
    terminals = [terminal("t1"), terminal("t2")];
    const later = [sessionSnapshot(socket), sessionSnapshot(socket)];
    release.resolve();
    expect((await first).panes.map((p) => p.pane_id)).toEqual(["t1"]);
    for (const shown of await Promise.all(later)) expect(shown.panes.map((p) => p.pane_id)).toEqual(["t1", "t2"]);
    expect(lists - before).toBe(2);
  });

  it("reads only the screen while events say no pane moved/ended/turned, and whole core again after changes or without a subscription", async () => {
    const block = (id: string, address: string) => ({ type: "block", id, content: { terminal: address } });
    const tab = (id: string, ...addresses: string[]) => ({ id, name: "", root: { type: "row", id: `${id}r`, children: addresses.map((a) => block(`${id}${a}`, a)) } });
    const together = { spaces: [{ id: "s1", name: "api", tabs: [tab("s1t1", "t1", "t2")] }] };
    const apart = { spaces: [{ id: "s1", name: "api", tabs: [tab("s1t1", "t1"), tab("s1t2", "t2")] }] };
    const detection = (paneId: string, socket: string) => paneRead({ paneId, source: "detection", format: "text" }, socket);

    let layout: unknown = together, heard: (() => void) | null = null, seq = 1, marker = "working";
    const listed = [terminal("t1"), terminal("t2")];
    const sub = await subscribeSetup(listed, [{ type: "pane.agent_status_changed", pane_id: "t9" }], {
      initial: [...listed, terminal("t9", { status: { app: "claude-code", state: "working" } })],
      extra: { "doc.get": () => ({ value: layout, version: 1 }), "terminal.read": () => ({ text: "ok", complete: true }) },
      stopOn: (frame) => { if (frame.event === "pane.agent_status_changed") heard?.(); return false; },
    });
    const told = async (...events: { type: string; terminal?: string; data?: Record<string, unknown> }[]) => {
      const done = Promise.withResolvers<void>();
      heard = done.resolve;
      marker = marker === "working" ? "blocked" : "working";
      for (const ev of [...events, { type: "status", terminal: "t9", data: { status: { app: "claude-code", state: marker } } }]) sub.core.notify(sub.channel, "event", { seq: ++seq, ...ev });
      await done.promise;
    };
    const lists = () => sub.core.calls.filter((c) => c.method === "terminal.list").length;

    await sessionSnapshot(sub.socket);
    let before = lists();
    const first = await detection("t2", sub.socket);
    await detection("t1", sub.socket);
    await detection("t2", sub.socket);
    expect(lists() - before).toBe(0);
    expect(sub.core.calls.filter((c) => c.method === "terminal.read")).toHaveLength(3);

    await told({ type: "title", terminal: "t1", data: { title: "spinner" } }, { type: "foreground", terminal: "t1", data: { pid: 9, name: "claude" } }, { type: "size", terminal: "t1", data: { cols: 80, rows: 20 } });
    before = lists();
    await detection("t1", sub.socket);
    expect(lists() - before).toBe(0);

    listed[0] = terminal("t1", { turn: 3 });
    await told({ type: "status", terminal: "t1", data: { status: { app: "claude-code", state: "working" } } }, { type: "turn", terminal: "t1", data: { turn: 3 } });
    before = lists();
    await detection("t2", sub.socket);
    expect(lists() - before).toBe(0);
    expect((await detection("t1", sub.socket)).revision).toBe(3);
    await detection("t2", sub.socket);
    expect((await detection("t1", sub.socket)).revision).toBe(3);
    expect(lists() - before).toBe(1);

    layout = apart;
    await told({ type: "doc", data: { name: LAYOUT_DOC } });
    before = lists();
    const moved = await detection("t2", sub.socket);
    expect(lists() - before).toBe(1);
    expect(moved.tab_id).not.toBe(first.tab_id);
    expect(moved.tab_id).toBe((await sessionSnapshot(sub.socket)).panes.find((p) => p.pane_id === "t2")!.tab_id);

    listed.splice(1, 1);
    await told({ type: "finished", terminal: "t2", data: { reason: "exited", exit_code: 0 } });
    before = lists();
    await detection("t1", sub.socket);
    expect(lists() - before).toBe(1);
    expect(await errorCode(detection("t2", sub.socket))).toBe("pane_not_found");

    const unsub = await setup([terminal("t1")], { "terminal.read": () => ({ text: "ok", complete: true }) });
    await sessionSnapshot(unsub.socket);
    const uBefore = unsub.cores[0]!.calls.filter((c) => c.method === "terminal.list").length;
    await detection("t1", unsub.socket);
    await detection("t1", unsub.socket);
    expect(unsub.cores[0]!.calls.filter((c) => c.method === "terminal.list").length - uBefore).toBe(2);
  });
});
