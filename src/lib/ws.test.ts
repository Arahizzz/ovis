import { afterAll, afterEach, beforeAll, expect, it, jest } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { backoffDelay, HerdrSocket, markTyped } from "./ws.ts";
import { sendInOrder } from "./sendInOrder.ts";
import { nativeTransport, setTransport, type WebSocketLike } from "./transport.ts";
import type { ClientConnectionTrace, PendingMessage } from "../../shared/protocol.ts";
import { OUTPUT_STALLED_CLOSE_CODE } from "../../shared/terminal-flow.ts";
import { RECONNECT_GRACE_MS } from "./reconnectGrace.ts";
import { pendingMessages } from "./pendingMessages.ts";
import { useComposerSends } from "./useComposerSends.ts";
import { useTypedKeys, type TypedKeysDeps } from "./useTypedKeys.ts";
import { DOUBLE_ESCAPE_GAP_MS } from "./hermesStop.ts";
import { stubGlobals, stubProperties } from "./test-helpers.ts";

class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static last: FakeSocket;
  readyState = FakeSocket.CONNECTING;
  readonly sent: { type: string; [key: string]: unknown }[] = [];
  private readonly listeners = new Map<string, ((event: any) => void)[]>();
  constructor(readonly url: string) { FakeSocket.last = this; }
  addEventListener(type: string, listener: (event: any) => void): void { this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]); }
  send(data: string): void { const frame = JSON.parse(data); this.sent.push(frame); this.emit("sent", frame); }
  ofType(...types: string[]): { type: string; [key: string]: unknown }[] { return this.sent.filter((frame) => types.includes(frame.type)); }
  nextFrame<T extends Record<string, unknown> = { id: number; [key: string]: unknown }>(
    type: string,
    match: (frame: T) => boolean = () => true,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`no ${type} frame`)), 1_000);
      this.addEventListener("sent", (frame) => {
        if (frame.type === type && match(frame as T)) { clearTimeout(timeout); resolve(frame as T); }
      });
    });
  }
  nextSubmission(): Promise<{ id: number; [key: string]: unknown }> { return this.nextFrame("submit"); }
  close(): void { this.readyState = 3; }
  disconnect(): void { this.readyState = 3; this.emit("close", { code: 1006 }); }
  closing(): void { this.readyState = 2; }
  closeEvent(code: number): void { this.readyState = 3; this.emit("close", { code }); }
  private emit(type: string, event: unknown): void { for (const listener of this.listeners.get(type) ?? []) listener(event); }
  open(): void { this.readyState = FakeSocket.OPEN; this.emit("open", {}); }
  receive(message: unknown): void { this.emit("message", { data: JSON.stringify(message) }); }
}

const globals = globalThis as unknown as { WebSocket?: unknown; window?: unknown };
let restoreSuiteGlobals: (() => void) | null = null;
const cleanups: Array<() => void> = [];
const onCleanup = (fn: () => void): void => { cleanups.push(fn); };
const useFakeTimers = (): void => { jest.useFakeTimers(); onCleanup(() => jest.useRealTimers()); };

beforeAll(() => { restoreSuiteGlobals = stubGlobals({ WebSocket: FakeSocket, window: globalThis }); });
afterAll(() => { restoreSuiteGlobals?.(); restoreSuiteGlobals = null; });
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

const snapshot = (features: string[]) => ({ type: "snapshot", snapshot: { workspaces: [], panes: [], agents: [], layouts: [] }, features });
const secrets = (socket: FakeSocket) => socket.ofType("secret");
const submissions = (socket: FakeSocket) => socket.ofType("submit", "input", "keys");
const pings = (socket: FakeSocket) => socket.ofType("ping");
const inputs = (socket: FakeSocket) => socket.ofType("insert", "submit", "input", "keys");
const settle = async () => { for (let turn = 0; turn < 20; turn++) await Promise.resolve(); };
const waitUntil = async (done: () => boolean, turns = 10) => { for (let turn = 0; turn < turns && !done(); turn++) await Promise.resolve(); };

function newClient(url = "ws://test/ws"): HerdrSocket {
  const client = new HerdrSocket(url);
  onCleanup(() => client.close());
  return client;
}

function openSocket(
  features?: string[],
  opts: {
    url?: string;
    attach?: [string, number, number, boolean?, boolean?];
    ready?: string;
    fakeTimers?: boolean;
    trustFeatures?: Parameters<HerdrSocket["trustFeatures"]>[0];
  } = {},
): { client: HerdrSocket; socket: FakeSocket } {
  if (opts.fakeTimers) useFakeTimers();
  const client = newClient(opts.url);
  if (opts.trustFeatures) client.trustFeatures(opts.trustFeatures);
  if (opts.attach) client.attach(...opts.attach);
  client.connect();
  const socket = FakeSocket.last;
  socket.open();
  if (features !== undefined) socket.receive(snapshot(features));
  if (opts.ready) socket.receive({ type: "input-ready", pane_id: opts.ready });
  return { client, socket };
}

function liveClient(features: string[], fakeTimers = false): { client: HerdrSocket; socket: FakeSocket } {
  return openSocket(["input-ready", ...features], { attach: ["w1:p1", 100, 30], ready: "w1:p1", fakeTimers });
}

function reconnect(client: HerdrSocket, socket: FakeSocket, features?: string[], readyPane?: string): FakeSocket {
  socket.disconnect();
  client.connect();
  const next = FakeSocket.last;
  next.open();
  if (features !== undefined) next.receive(snapshot(features));
  if (readyPane) next.receive({ type: "input-ready", pane_id: readyPane });
  return next;
}

/** The browser's network state as navigator.onLine reads it, auto-restored after the test. */
function networkSwitch(): { set: (online: boolean) => void } {
  let online = true;
  onCleanup(stubProperties(navigator, { get onLine() { return online; } }));
  return { set: (next) => { online = next; } };
}

/** Fake document visibility state, auto-restored after the test. */
function fakePage(): { hide(): void; show(): void } {
  const listeners = new Map<string, () => void>();
  const page = { visibilityState: "visible", addEventListener: (type: string, listener: () => void) => { listeners.set(type, listener); }, removeEventListener: () => {} };
  onCleanup(stubGlobals({ document: page }));
  const change = (state: string) => { page.visibilityState = state; listeners.get("visibilitychange")?.(); };
  return { hide: () => change("hidden"), show: () => change("visible") };
}

it("refuses clear-and-send on a legacy bridge without sending payload or Enter", async () => {
  const { client, socket } = openSocket([]);
  expect(await client.submit("w1:p1", "chat message", "chat message", false, "immediate", "named draft"))
    .toMatchObject({ ok: false, code: "unsupported" });
  expect(submissions(socket)).toEqual([]);
});

it("sends nothing when the bridge has not said what it supports by the end of the wait (#1591)", async () => {
  const { client, socket } = openSocket(undefined, { fakeTimers: true });
  const result = client.submit("w1:p1", "chat message", "chat message");
  jest.advanceTimersByTime(2_000);
  expect(await result).toMatchObject({ ok: false, code: "capabilities_unknown" });
  expect(submissions(socket)).toEqual([]);
  const inserted = client.insert("w1:p1", "one line");
  jest.advanceTimersByTime(2_000);
  expect(await inserted).toMatchObject({ ok: false, code: "capabilities_unknown" });
  expect(socket.ofType("insert")).toEqual([]);
});

it("waits for the snapshot when the features frame is not trusted: nothing leaves, as on an older bridge (#2257)", async () => {
  const { client, socket } = openSocket(undefined, { fakeTimers: true, trustFeatures: (frame) => frame.herdr_lifetime === "known" });
  socket.receive({ type: "features", features: ["submit", "terminal-insert"], connection: "c1", herdr_lifetime: "replaced" });
  const result = client.submit("w1:p1", "chat message", "chat message");
  jest.advanceTimersByTime(2_000);
  expect(await result).toMatchObject({ ok: false, code: "capabilities_unknown" });
  expect(submissions(socket)).toEqual([]);
});

it("sends a chat message and an Insert once the server's features frame came, its snapshot still on its way", async () => {
  const { client, socket } = openSocket(undefined, { attach: ["w1:p1", 80, 24], trustFeatures: (frame) => frame.herdr_lifetime === "known" });
  // the snapshot waits on herdr (10 s after a restart, under load); what the server takes does not
  socket.receive({ type: "features", features: ["submit", "input-ready", "terminal-insert"], connection: "c1", herdr_lifetime: "known" });
  socket.receive({ type: "input-ready", pane_id: "w1:p1" });
  const sent = socket.nextSubmission();
  const result = client.submit("w1:p1", "chat message", "chat message");
  const frame = await sent;
  socket.receive({ type: "submit-result", id: frame.id, pane_id: "w1:p1", ok: true, sending_at: "2026-11-06T09:00:00.000Z" });
  expect(await result).toEqual({ ok: true, sendingAt: "2026-11-06T09:00:00.000Z" });
  const insertSent = socket.nextFrame("insert");
  const inserted = client.insert("w1:p1", "one line");
  const insert = await insertSent;
  socket.receive({ type: "insert-result", id: insert.id, pane_id: "w1:p1", ok: true });
  expect(await inserted).toEqual({ ok: true });
});

it("keeps ordinary immediate sends working on a legacy bridge", async () => {
  const { client, socket } = openSocket([]);
  expect(await client.submit("w1:p1", "chat message", "chat message")).toEqual({ ok: true, unconfirmed: true });
  expect(submissions(socket)).toEqual([{ type: "input", pane_id: "w1:p1", text: "chat message\r" }]);
});

it("control: a held-copy id on a legacy bridge keeps its existing immediate input behavior", async () => {
  const { client, socket } = openSocket([]);
  expect(await client.submit("w1:p1", "held copy", "held copy", false, "immediate", undefined, false, "stable-copy-id")).toEqual({ ok: true, unconfirmed: true });
  expect(submissions(socket)).toEqual([{ type: "input", pane_id: "w1:p1", text: "held copy\r" }]);
});

it("regression: sends the held-copy id independently of the connection request id", async () => {
  const { client, socket } = openSocket(["submit"]);
  const sent = socket.nextSubmission();
  const result = client.submit("w1:p1", "held copy", "held copy", false, "immediate", undefined, false, "stable-copy-id", 3);
  const frame = await sent;
  expect(submissions(socket)[0]?.resend_id).toBe("stable-copy-id");
  expect(submissions(socket)[0]?.resend_generation).toBe(3);
  socket.receive({ type: "submit-result", id: frame.id, pane_id: "w1:p1", ok: true });
  expect(await result).toEqual({ ok: true });
});

it("refuses a held-copy resend combined with Send anyway without sending a frame", async () => {
  const { client, socket } = openSocket(["submit"]);
  const sent = socket.nextSubmission();
  const result = client.submit("w1:p1", "held copy", "held copy", false, "immediate", undefined, true, "combined-copy", 0);
  const answer = await Promise.race([result, sent.then((frame) => {
    socket.receive({ type: "submit-result", id: frame.id, pane_id: "w1:p1", ok: true });
    return result;
  })]);
  expect(answer).toMatchObject({ ok: false, code: "invalid_delivery" });
  expect(submissions(socket)).toEqual([]);
});

it("delivers partial clear outcomes unchanged and never retries the submission", async () => {
  const { client, socket } = openSocket(["submit"]);
  const sent = socket.nextSubmission();
  const result = client.submit("w1:p1", "keep composer text", "keep composer text", false, "immediate", "named draft");
  const frame = await sent;
  const fault = { ok: false, code: "submit_partial", message: "partial-outcome-fixture" };
  socket.receive({ type: "submit-result", id: frame.id, pane_id: "w1:p1", ...fault });
  expect(await result).toEqual(fault);
  expect(submissions(socket)).toHaveLength(1);
});

it("waits for the bridge's pending-input capability before sending an explicit next turn", async () => {
  const { client, socket } = openSocket();
  expect(client.canQueueMessages()).toBe(false);
  const result = client.submit("w1:p1", "next turn", "\x1b[200~next turn\x1b[201~", false, "queue");
  await Promise.resolve();
  expect(submissions(socket)).toEqual([]);
  socket.receive(snapshot(["submit", "pending-input"]));
  expect(client.canQueueMessages()).toBe(true);
  await waitUntil(() => submissions(socket).length > 0);
  expect(submissions(socket)).toEqual([{ type: "submit", id: 1, pane_id: "w1:p1", text: "next turn", payload: "\x1b[200~next turn\x1b[201~", delivery: "queue" }]);
  const pending: PendingMessage = { id: "pending-1", request_id: 1, text: "next turn", state: "queued", created_at: "2026-10-06T00:00:00Z" };
  socket.receive({ type: "submit-result", id: 1, pane_id: "w1:p1", ok: true, pending });
  expect(await result).toEqual({ ok: true, pending });
});

it("refuses queued delivery on older bridges without writing its text or a fallback key", async () => {
  for (const features of [[], ["submit"], ["pending-input"]]) {
    const { client, socket } = openSocket(features);
    expect(client.canQueueMessages()).toBe(false);
    expect(await client.submit("w1:p1", "keep this draft", "keep this draft", false, "queue")).toMatchObject({ ok: false, code: "pending_input_unsupported" });
    expect(submissions(socket)).toEqual([]);
  }
});

it("holds a message for Send now on bridges that list pending-hold, and queues it on older ones", async () => {
  for (const [features, delivery] of [[["submit", "pending-input"], "queue"], [["submit", "pending-input", "pending-hold"], "hold"]] as const) {
    const { client, socket } = openSocket([...features]);
    expect(client.canHoldMessages()).toBe(delivery === "hold");
    const result = client.submit("w1:p1", "later", "later", false, "hold");
    await waitUntil(() => submissions(socket).length > 0);
    expect(submissions(socket)).toEqual([{ type: "submit", id: 1, pane_id: "w1:p1", text: "later", payload: "later", delivery }]);
    const pending: PendingMessage = { id: "pending-1", request_id: 1, text: "later", state: delivery === "hold" ? "held" : "queued", created_at: "2026-10-06T00:00:00Z" };
    socket.receive({ type: "submit-result", id: 1, pane_id: "w1:p1", ok: true, pending });
    expect(await result).toEqual({ ok: true, pending });
  }
});

it("refuses a hold-only message on bridges without pending-hold, writing nothing", async () => {
  for (const features of [["submit", "pending-input"], ["submit"], []]) {
    const { client, socket } = openSocket();
    const result = client.submit("w1:p1", "keep this draft", "keep this draft", false, "hold", undefined, false, undefined, undefined, false, true);
    socket.receive(snapshot(features));
    let settled = false;
    void result!.then(() => { settled = true; });
    await waitUntil(() => settled || submissions(socket).length > 0);
    expect(submissions(socket)).toEqual([]);
    expect(await result).toMatchObject({ ok: false, code: "pending_hold_unsupported" });
    expect(socket.sent.filter((frame) => JSON.stringify(frame).includes("keep this draft"))).toEqual([]);
  }
  const { client, socket } = openSocket(["submit", "pending-input", "pending-hold"]);
  const result = client.submit("w1:p1", "later", "later", false, "hold", undefined, false, undefined, undefined, false, true);
  await waitUntil(() => submissions(socket).length > 0);
  expect(submissions(socket)).toEqual([{ type: "submit", id: 1, pane_id: "w1:p1", text: "later", payload: "later", delivery: "hold" }]);
  socket.receive({ type: "submit-result", id: 1, pane_id: "w1:p1", ok: false, code: "agent_not_ready", message: "fixture" });
  await result;
});

it("decides a hold once the snapshot arrives, so a Send before it still holds", async () => {
  const { client, socket } = openSocket();
  const result = client.submit("w1:p1", "later", "later", false, "hold");
  await Promise.resolve();
  expect(submissions(socket)).toEqual([]);
  socket.receive(snapshot(["submit", "pending-input", "pending-hold"]));
  await waitUntil(() => submissions(socket).length > 0);
  expect(submissions(socket)).toEqual([{ type: "submit", id: 1, pane_id: "w1:p1", text: "later", payload: "later", delivery: "hold" }]);
  socket.receive({ type: "submit-result", id: 1, pane_id: "w1:p1", ok: false, code: "agent_not_ready", message: "fixture" });
  await result;
});

it("accepts an owner-only pending item as the submit receipt when its separate ACK was lost", async () => {
  const { client, socket } = openSocket(["submit", "pending-input"]);
  const result = client.submit("w1:p1", "one accepted message", "one accepted message", false, "queue");
  await waitUntil(() => submissions(socket).length > 0);
  const pending: PendingMessage = { id: "pending-1", request_id: 1, text: "one accepted message", state: "queued", created_at: "2026-10-06T00:00:00Z" };
  socket.receive({ type: "pending-messages", pane_id: "w1:p1", messages: [pending] });
  expect(await result).toEqual({ ok: true, pending });
  socket.receive({ type: "submit-result", id: 1, pane_id: "w1:p1", ok: true, pending });
  expect(submissions(socket)).toHaveLength(1);
});

it("matches live queue receipts only to queued submits for the same captured pane", async () => {
  const { client, socket } = openSocket(["submit", "pending-input"]);
  const queued = client.submit("w1:p1", "queued", "queued", false, "queue");
  const immediate = client.submit("w1:p1", "immediate", "immediate");
  const action = client.pendingAction("w1:p1", "pending-other", "steer");
  const settled: string[] = [];
  void queued?.then(() => settled.push("queued"));
  void immediate?.then(() => settled.push("immediate"));
  void action?.then(() => settled.push("action"));
  await waitUntil(() => socket.ofType("pending-action").length > 0);
  const pending: PendingMessage = { id: "pending-1", request_id: 1, text: "queued", state: "queued", created_at: "2026-10-06T00:00:00Z" };
  socket.receive({ type: "pending-messages", pane_id: "w1:p2", messages: [pending] });
  socket.receive({ type: "pending-messages", pane_id: "w1:p1", messages: [{ ...pending, request_id: 2 }, { ...pending, request_id: 3 }] });
  await Promise.resolve();
  expect(settled).toEqual([]);
  socket.receive({ type: "pending-messages", pane_id: "w1:p1", messages: [pending] });
  expect(await queued).toEqual({ ok: true, pending });
  expect(settled).toEqual(["queued"]);
  socket.receive({ type: "submit-result", id: 2, pane_id: "w1:p1", ok: true });
  socket.receive({ type: "pending-result", id: 3, pane_id: "w1:p1", pending_id: "pending-other", ok: true });
  expect(await immediate).toEqual({ ok: true });
  expect(await action).toEqual({ ok: true });
});

it("ignores a receipt from an old socket even when its request ID matches a new connection's queued submit", async () => {
  const { client, socket: old } = openSocket(["submit", "pending-input"]);
  const socket = reconnect(client, old, ["submit", "pending-input"]);
  let settled = false;
  const result = client.submit("w1:p1", "new connection", "new connection", false, "queue");
  void result?.then(() => { settled = true; });
  await waitUntil(() => submissions(socket).length > 0);
  const pending: PendingMessage = { id: "new-pending", request_id: 1, text: "new connection", state: "queued", created_at: "2026-10-06T00:00:00Z" };
  old.receive({ type: "pending-messages", pane_id: "w1:p1", messages: [pending] });
  await Promise.resolve();
  expect(settled).toBe(false);
  socket.receive({ type: "pending-messages", pane_id: "w1:p1", messages: [pending] });
  expect(await result).toEqual({ ok: true, pending });
});

it("steers or discards an opaque pending ID once and waits for its action acknowledgement", async () => {
  const { client, socket } = openSocket(["submit", "pending-input"]);
  for (const [index, [action, withdrawalOnly]] of ([["steer", false], ["discard", false], ["discard", true]] as const).entries()) {
    const sent = socket.nextFrame("pending-action");
    const result = client.pendingAction("w1:p1", "pending-1", action, undefined, withdrawalOnly);
    const frame = await sent;
    expect(frame).toEqual({ type: "pending-action", id: index + 1, pane_id: "w1:p1", pending_id: "pending-1", action, launch_ended: true,
      ...(withdrawalOnly ? { withdrawal_only: true } : {}) });
    socket.receive({ type: "pending-result", id: index + 1, pane_id: "w1:p1", pending_id: "pending-1", ok: index === 0, ...(index > 0 ? { code: "pending_not_found", message: "already sent" } : {}) });
    expect(await result).toEqual(index === 0 ? { ok: true } : { ok: false, code: "pending_not_found", message: "already sent" });
  }
});

it.each(["queued", "held", "unsupported", "sent"] as const)("keeps Stop's second Escape out of the next turn (%s)", async (mode) => {
  useFakeTimers();
  const pane = `stop-send-now-${mode}`;
  const pending: PendingMessage = { id: "follow-up", request_id: 1, text: "next turn", state: mode === "held" ? "held" : "queued", created_at: "2026-11-05T00:00:00Z" };
  const { client, socket } = openSocket(mode === "unsupported" ? ["submit"] : ["submit", "pending-input"]);
  onCleanup(() => pendingMessages.publish(pane, [], [{ id: pending.id, outcome: "discarded" }], "scope"));
  const socketRef = { current: client }, paneRef = { current: pane }, sent: string[] = [];
  const termRef = { current: { input: (data: string) => { sent.push(data); }, rows: 0 } };
  let actions: ReturnType<typeof useComposerSends> | undefined;
  let stop: (() => void) | undefined;
  function Composer() {
    const { abortTurn, dropSecondEscape } = useTypedKeys({
      agent: "devin", agentStatus: "working", paneId: pane, socketRef, termRef, stopKeyRef: { current: null },
    } as TypedKeysDeps);
    stop = abortTurn;
    actions = useComposerSends({
      agent: "devin", agentStatus: "working", paneId: pane, paneRef, socketRef, queueOwner: pane, machineId: "local",
      pendingScopeRef: { current: "scope" }, draftHeldForRef: { current: null }, stillOpenRef: { current: null },
      heldRef: { current: false }, secretRef: { current: null }, observeRef: { current: false }, answering: null, pendingAnswer: null,
      stillOpenNotedRef: { current: false }, chatNavigation: { current: 0 }, sessionRef: { current: null },
      answerPending: false, ended: false, heldByOpenQueue: false, queueStore: null, submitRetention: null,
      answerPanePrompt: async () => {}, setChatLocalSend: () => {}, setPendingAnswer: () => {}, setPromptRefresh: () => {},
      showSentCommand: () => {}, stillOpenNote: () => "",
      knownOutcomes: () => [], inputRowNow: () => "ready", settings: { autoSendQueued: mode !== "held" },
      submitComposerMessage: () => {
        pendingMessages.accept(pane, pending, "scope");
        return Promise.resolve({ ok: true, pending } as const);
      },
      t: (key: string) => key, dropSecondEscape,
    });
    return null;
  }
  renderToStaticMarkup(createElement(Composer));
  stop?.();
  expect(sent).toEqual(["\u001b"]);
  expect(await actions?.composerSend(pending.text, undefined, false, false, false, mode === "held")).toBe(true);
  if (mode === "sent") {
    const frame = Promise.withResolvers<number>();
    socket.addEventListener("sent", (message) => {
      if (message.type !== "pending-action" || message.action !== "steer") return;
      sent.push(pending.text, "\r");
      frame.resolve(message.id);
    });
    const dispatch = actions?.actOnPending(pending.id, "steer");
    const id = await frame.promise;
    jest.advanceTimersByTime(DOUBLE_ESCAPE_GAP_MS);
    socket.receive({ type: "pending-result", id, pane_id: pane, pending_id: pending.id, ok: true });
    await dispatch;
    expect(sent).toEqual(["\u001b", pending.text, "\r"]);
  } else {
    if (mode === "unsupported") await actions?.actOnPending(pending.id, "steer");
    jest.advanceTimersByTime(DOUBLE_ESCAPE_GAP_MS);
    expect(socket.ofType("pending-action")).toEqual([]);
    expect(sent).toEqual(["\u001b", "\u001b"]);
  }
});

it("requires acknowledgement kind and target to match, so pending results cannot confirm an immediate submit or secret", async () => {
  const { client, socket } = openSocket(["submit", "pending-input", "secret-input"]);
  const immediate = client.submit("w1:p1", "immediate", "immediate");
  const secret = client.sendSecret("w1:p1", "Password:", "private", () => true);
  const action = client.pendingAction("w1:p1", "pending-1", "steer");
  const settled: string[] = [];
  void immediate?.then(() => settled.push("immediate"));
  void secret?.then(() => settled.push("secret"));
  void action?.then(() => settled.push("action"));
  await waitUntil(() => socket.ofType("pending-action").length > 0);
  for (const id of [1, 2]) socket.receive({ type: "pending-result", id, pane_id: "w1:p1", pending_id: "pending-1", ok: true });
  socket.receive({ type: "submit-result", id: 3, pane_id: "w1:p1", ok: true });
  socket.receive({ type: "secret-result", id: 1, pane_id: "w1:p1", ok: true });
  socket.receive({ type: "pending-result", id: 3, pane_id: "w1:p2", pending_id: "pending-1", ok: true });
  socket.receive({ type: "pending-result", id: 3, pane_id: "w1:p1", pending_id: "foreign-pending", ok: true });
  await Promise.resolve();
  expect(settled).toEqual([]);
  socket.receive({ type: "submit-result", id: 1, pane_id: "w1:p1", ok: true });
  socket.receive({ type: "secret-result", id: 2, pane_id: "w1:p1", ok: true });
  socket.receive({ type: "pending-result", id: 3, pane_id: "w1:p1", pending_id: "pending-1", ok: true });
  expect(await immediate).toEqual({ ok: true });
  expect(await secret).toEqual({ ok: true });
  expect(await action).toEqual({ ok: true });
});

it("refuses unsupported pending actions and never replays an action after disconnect", async () => {
  const { client, socket } = openSocket(["submit"]);
  expect(await client.pendingAction("w1:p1", "pending-1", "steer")).toMatchObject({ ok: false, code: "pending_input_unsupported" });
  expect(socket.ofType("pending-action")).toEqual([]);
  socket.receive(snapshot(["submit", "pending-input"]));
  const result = client.pendingAction("w1:p1", "pending-1", "steer");
  await waitUntil(() => socket.ofType("pending-action").length > 0);
  socket.disconnect();
  expect(await result).toMatchObject({ ok: false, code: "disconnected" });
  expect(client.pendingAction("w1:p1", "pending-1", "discard")).toBeNull();
  const next = reconnect(client, socket, ["submit", "pending-input"]);
  expect(next.sent.map((frame) => frame.type)).toEqual(["role"]);
  client.setMode("observe");
  expect(client.pendingAction("w1:p1", "pending-1", "steer")).toBeNull();
});

it("settles a pending action whose connection dropped before it was sent as not transmitted (regression #541)", async () => {
  const { client, socket } = openSocket();
  const result = client.pendingAction("w1:p1", "pending-1", "steer");
  const submit = client.submit("w1:p1", "held copy", "held copy", false, "immediate", undefined, false, "pending-2", 0);
  socket.disconnect();
  expect(await result).toMatchObject({ ok: false, code: "not_transmitted" });
  expect(await submit).toMatchObject({ ok: false, code: "not_transmitted" });
  expect(socket.ofType("pending-action", "submit")).toEqual([]);
});

it("keeps existing Enter submits and the older bridge's input fallback compatible", async () => {
  for (const features of [[], ["submit"], ["submit", "pending-input"]]) {
    const { client, socket } = openSocket(features);
    const result = client.submit("w1:p1", "steer now", "steer now", true);
    await waitUntil(() => submissions(socket).length > 0);
    if (features.includes("submit")) {
      expect(submissions(socket)).toEqual([{ type: "submit", id: 1, pane_id: "w1:p1", text: "steer now", payload: "steer now", typed: true }]);
      socket.receive({ type: "submit-result", id: 1, pane_id: "w1:p1", ok: true });
    } else expect(submissions(socket)).toEqual([{ type: "input", pane_id: "w1:p1", text: "steer now\r" }]);
    expect(await result).toEqual(features.includes("submit") ? { ok: true } : { ok: true, unconfirmed: true });
  }
});

it("never replays a queued submit after disconnecting, including before its capability snapshot arrives", async () => {
  for (const known of [false, true]) {
    const { client, socket } = openSocket(known ? ["submit", "pending-input"] : undefined, { attach: ["w1:p1", 80, 24] });
    const key = crypto.randomUUID();
    const press = () => client.submit("w1:p1", "do not replay", "do not replay", false, "queue", undefined, false, undefined, undefined, false, false, key);
    const result = press();
    await waitUntil(() => !known || submissions(socket).length > 0);
    socket.disconnect();
    expect(await result).toMatchObject({ ok: false, code: known ? "disconnected" : "not_transmitted" });
    expect(client.canQueueMessages()).toBe(false);
    expect(client.submit("w1:p1", "offline", "offline", false, "queue")).toBeNull();
    const next = reconnect(client, socket, ["submit", "pending-input"]);
    await Promise.resolve();
    expect(next.sent.map((frame) => frame.type)).toEqual(["role", "attach"]);
    expect(submissions(socket).length).toBe(known ? 1 : 0);
    if (known) {
      const first = submissions(socket)[0]!;
      expect(next.sent.find((frame) => frame.type === "attach")).toMatchObject({ receipt_resume_id: new URL(socket.url).searchParams.get("receipt_resume_id") });
      expect(first.command_key).toBe(key);
      const upcoming = next.nextSubmission(), retry = press(), frame = await upcoming;
      expect(frame).toMatchObject({ command_key: key });
      expect(frame.id).not.toBe(first.id);
      next.receive({ type: "submit-result", id: frame.id, pane_id: "w1:p1", ok: true, replayed: true });
      expect(await retry).toEqual({ ok: true, replayed: true });
    }
  }
});

it("sends no submit while observing, including a role change while waiting for the snapshot", async () => {
  const { client, socket } = openSocket();
  const pending = client.submit("w1:p1", "not while observing", "not while observing", false, "queue");
  client.setMode("observe");
  socket.receive(snapshot(["submit", "pending-input"]));
  expect(await pending).toMatchObject({ ok: false, code: "read_only" });
  expect(client.canQueueMessages()).toBe(false);
  expect(client.submit("w1:p1", "no Enter either", "no Enter either")).toBeNull();
  expect(submissions(socket)).toEqual([]);
});

it("applies a server-forced observe acknowledgement before a pending submit wakes on the first snapshot", async () => {
  const { client, socket } = openSocket();
  const pending = client.submit("w1:p1", "keep this draft", "keep this draft", false, "queue");
  socket.receive({ type: "role-ack", mode: "observe" });
  socket.receive(snapshot(["submit", "pending-input"]));
  expect(await pending).toMatchObject({ ok: false, code: "read_only" });
  expect(client.canQueueMessages()).toBe(false);
  expect(client.submit("w1:p1", "no input while watching", "no input while watching")).toBeNull();
  expect(submissions(socket)).toEqual([]);
  socket.receive({ type: "role-ack", mode: "interact" });
  expect(client.canQueueMessages()).toBe(true);
  client.on((message) => { if (message.type === "role-ack") expect(client.canQueueMessages()).toBe(false); });
  socket.receive({ type: "role-ack", mode: "observe" });
  expect(submissions(socket)).toEqual([]);
});

it("sends a secret entered before the reconnect's snapshot arrived, once the snapshot lists masked input", async () => {
  const { client, socket } = openSocket();
  const result = client.sendSecret("w1:p1", "Password:", "hunter2", () => true);
  expect(result).not.toBeNull();
  await Promise.resolve();
  expect(secrets(socket)).toEqual([]);
  socket.receive(snapshot(["submit", "secret-input"]));
  await waitUntil(() => secrets(socket).length > 0);
  expect(secrets(socket)).toMatchObject([{ type: "secret", pane_id: "w1:p1", prompt: "Password:", secret: "hunter2" }]);
  socket.receive({ type: "secret-result", id: secrets(socket)[0]!["id"], pane_id: "w1:p1", ok: true });
  expect(await result).toEqual({ ok: true });
});

it("types a secret for a prompt only a newer bridge takes as direct input to a bridge that does not say it takes it", async () => {
  const git = "Password for 'https://alice@github.com':";
  const asTyped = [{ type: "input", pane_id: "w1:p1", text: "hunter2" }, { type: "input", pane_id: "w1:p1", text: "\r" }];
  for (const features of [["submit", "secret-input"], ["submit"]]) {
    const { client, socket } = liveClient(features);
    expect(await client.sendSecret("w1:p1", git, "hunter2", () => true)).toEqual({ ok: true });
    expect(secrets(socket)).toEqual([]);
    expect(socket.ofType("input")).toEqual(asTyped);
    const earlier = client.sendSecret("w1:p1", "Password:", "hunter2", () => true);
    if (features.includes("secret-input")) {
      await waitUntil(() => secrets(socket).length > 0);
      expect(secrets(socket)).toMatchObject([{ type: "secret", pane_id: "w1:p1", prompt: "Password:", secret: "hunter2" }]);
    } else expect(await earlier).toMatchObject({ ok: false, code: "unsupported" });
    expect(socket.ofType("input")).toEqual(asTyped);
  }
  const { client, socket } = liveClient(["submit", "secret-input", "ping", "input-receipt"]);
  expect(await client.sendSecret("w1:p1", git, "hunter2", () => true)).toEqual({ ok: true });
  expect(socket.ofType("input")).toEqual([{ type: "input", pane_id: "w1:p1", text: "hunter2", id: 1 }, { type: "input", pane_id: "w1:p1", text: "\r", id: 2 }]);
  socket.disconnect();
  expect(client.takeUnconfirmedInput("w1:p1")).toEqual([]);
  const first = liveClient(["secret-input"]);
  expect(first.client.typesSecret(git)).toBe(false);
  expect(await first.client.sendSecret("w1:p1", git, "hunter2", () => true)).toMatchObject({ ok: false, code: "unsupported" });
  expect(first.socket.ofType("input")).toEqual([]);
  const idle = openSocket(["submit", "secret-input"]);
  expect(await idle.client.sendSecret("w1:p1", git, "hunter2", () => true)).toMatchObject({ ok: false, code: "input_unavailable" });
  expect(idle.socket.ofType("secret", "input")).toEqual([]);
});

it("types no secret into another attachment, past a prompt that left, or before the bridge said what it takes", async () => {
  const git = "Password for 'https://alice@github.com':";
  const left = liveClient(["submit", "secret-input"]);
  expect(await left.client.sendSecret("w1:p1", git, "hunter2", () => false)).toMatchObject({ ok: false, code: "prompt_changed" });
  expect(left.socket.ofType("input", "secret")).toEqual([]);
  const again = openSocket(undefined, { attach: ["w1:p1", 100, 30], ready: "w1:p1" });
  const waiting = again.client.sendSecret("w1:p1", git, "hunter2", () => true);
  again.client.detach("w1:p1");
  again.client.attach("w1:p1", 100, 30);
  again.socket.receive(snapshot(["input-ready", "submit", "secret-input"]));
  again.socket.receive({ type: "input-ready", pane_id: "w1:p1" });
  expect(await waiting).toMatchObject({ ok: false, code: "prompt_changed" });
  expect(again.socket.ofType("input", "secret")).toEqual([]);
  const late = openSocket(undefined, { attach: ["w1:p1", 100, 30], ready: "w1:p1", fakeTimers: true });
  const result = late.client.sendSecret("w1:p1", git, "hunter2", () => true);
  jest.advanceTimersByTime(2_000);
  expect(await result).toMatchObject({ ok: false, code: "capabilities_unknown" });
  expect(late.socket.ofType("input", "secret")).toEqual([]);
});

it("types no secret behind a send of this page that the pane has not answered, and an empty one as Enter alone", async () => {
  const git = "Password for 'https://alice@github.com':";
  const { client, socket } = liveClient(["submit", "secret-input"]);
  const message = client.submit("w1:p1", "chat message", "chat message");
  await waitUntil(() => submissions(socket).length > 0);
  expect(submissions(socket)).toHaveLength(1);
  expect(await client.sendSecret("w1:p1", git, "hunter2", () => true)).toMatchObject({ ok: false, code: "pane_busy" });
  expect(socket.ofType("input")).toEqual([]);
  socket.receive({ type: "submit-result", id: submissions(socket)[0]!["id"], pane_id: "w1:p1", ok: true });
  await message;
  let visible = true;
  const gone = client.sendSecret("w1:p1", git, "hunter2", () => visible);
  visible = false;
  expect(await gone).toMatchObject({ ok: false, code: "prompt_changed" });
  expect(socket.ofType("input")).toEqual([]);
  expect(await client.sendSecret("w1:p1", "Enter passphrase (empty for no passphrase):", "", () => true)).toEqual({ ok: true });
  expect(socket.ofType("input")).toEqual([{ type: "input", pane_id: "w1:p1", text: "\r" }]);
});

it("sends a secret for a prompt of the wider set as a secret to a bridge that takes it", async () => {
  const git = "Password for 'https://alice@github.com':";
  const mysql = "Enter password:";
  const { client, socket } = liveClient(["submit", "secret-input", "secret-prompts-2"]);
  expect(client.typesSecret(git)).toBe(false);
  const older = liveClient(["submit", "secret-input"]);
  expect([older.client.typesSecret(git), older.client.typesSecret("Password:")]).toEqual([true, false]);
  expect(openSocket().client.typesSecret(git)).toBe(false);
  const second = liveClient(["submit", "secret-input", "secret-prompts-2"]);
  expect([second.client.typesSecret(mysql), second.client.typesSecret(git)]).toEqual([true, false]);
  expect(await second.client.sendSecret("w1:p1", mysql, "hunter2", () => true)).toEqual({ ok: true });
  expect(secrets(second.socket)).toEqual([]);
  expect(second.socket.ofType("input")).toEqual([{ type: "input", pane_id: "w1:p1", text: "hunter2" }, { type: "input", pane_id: "w1:p1", text: "\r" }]);
  const third = liveClient(["submit", "secret-input", "secret-prompts-2", "secret-prompts-3"]);
  expect([third.client.typesSecret(mysql), third.client.typesSecret(git)]).toEqual([false, false]);
  for (const [target, prompt] of [[third, mysql], [{ client, socket }, git]] as const) {
    const taken = target.client.sendSecret("w1:p1", prompt, "hunter2", () => true);
    await waitUntil(() => secrets(target.socket).length > 0);
    expect(secrets(target.socket)).toMatchObject([{ type: "secret", pane_id: "w1:p1", prompt, secret: "hunter2" }]);
    expect(target.socket.ofType("input")).toEqual([]);
    target.socket.receive({ type: "secret-result", id: secrets(target.socket)[0]!["id"], pane_id: "w1:p1", ok: true });
    expect(await taken).toEqual({ ok: true });
  }
});

it("answers unsupported, sending nothing, when the snapshot lists no masked input", async () => {
  const { client, socket } = openSocket(["submit"]);
  expect(await client.sendSecret("w1:p1", "Password:", "hunter2", () => true)).toMatchObject({ ok: false, code: "unsupported" });
  expect(secrets(socket)).toEqual([]);
});

it("requires attachment readiness and never replays held input after a detach", () => {
  const { client, socket } = openSocket(["submit", "input-ready"]);
  client.attach("w1:p1", 80, 24);
  expect(client.sendInput("w1:p1", "lost?")).toBe(false);
  expect(client.sendKeys("w1:p1", ["ctrl+alt+shift+left"])).toBe(false);
  socket.receive({ type: "pty-data", pane_id: "w1:p1", data: "screen" });
  expect(client.canInput("w1:p1")).toBe(false);
  socket.receive({ type: "input-ready", pane_id: "w1:p1" });
  expect(client.sendInput("w1:p1", "한글")).toBe(true);
  expect(client.sendKeys("w1:p1", ["ctrl+alt+shift+left"])).toBe(true);
  socket.receive({ type: "error", code: "input_failed", message: "stale", pane_id: "w1:p1" });
  expect(client.canInput("w1:p1")).toBe(true);
  socket.receive({ type: "error", code: "input_not_ready", message: "not ready", pane_id: "w1:p1" });
  expect(client.canInput("w1:p1")).toBe(false);
  socket.receive({ type: "input-ready", pane_id: "w1:p1" });
  expect(client.canInput("w1:p1")).toBe(true);
  client.detach("w1:p1");
  socket.receive({ type: "input-ready", pane_id: "w1:p1" });
  expect(client.sendInput("w1:p1", "wrong pane")).toBe(false);
  expect(client.sendKeys("w1:p1", ["ctrl+alt+shift+left"])).toBe(false);
  expect(socket.ofType("keys")).toEqual([{ type: "keys", pane_id: "w1:p1", keys: ["ctrl+alt+shift+left"] }]);
  expect(socket.ofType("input")).toEqual([{ type: "input", pane_id: "w1:p1", text: "한글" }]);
});

it("marks only the composer's Stop as a Stop on the wire", () => {
  const { client, socket } = openSocket(["submit", "input-ready"], { attach: ["w1:p1", 80, 24], ready: "w1:p1" });
  expect(client.sendInput("w1:p1", "\u001b")).toBe(true);
  expect(client.sendInput("w1:p1", "\u001b", true)).toBe(true);
  expect(socket.ofType("input")).toEqual([
    { type: "input", pane_id: "w1:p1", text: "\u001b" },
    { type: "input", pane_id: "w1:p1", text: "\u001b", stop: true },
  ]);
});

it("takes a held pane only from a server that knows how, while interacting with an attached pane", () => {
  const old = openSocket(["submit", "input-ready"]);
  old.client.attach("w1:p1", 80, 24);
  expect(old.client.canTakeOver()).toBe(false);
  expect(old.client.takeOver("w1:p1")).toBe(false);
  expect(old.socket.ofType("take-over")).toEqual([]);

  const { client, socket } = openSocket(["submit", "input-ready", "take-over"]);
  expect(client.takeOver("w1:p1")).toBe(false);
  client.attach("w1:p1", 80, 24);
  expect(client.takeOver("w1:p1")).toBe(true);
  socket.open();
  socket.receive(snapshot(["submit", "input-ready", "take-over"]));
  expect(socket.ofType("take-over")).toEqual([{ type: "take-over", pane_id: "w1:p1" }]);
  client.setMode("observe");
  expect(client.takeOver("w1:p1")).toBe(false);
  expect(socket.ofType("take-over")).toEqual([{ type: "take-over", pane_id: "w1:p1" }]);
  client.close();
  expect(client.takeOver("w1:p1")).toBe(false);
});

it("attaches a grid the chat lens covers without resizing the shared pty, on a reconnect too, until it drives the size again", () => {
  const client = newClient();
  client.connect();
  const socket = FakeSocket.last;
  const lastAttach = () => socket.ofType("attach").at(-1);
  client.attach("w1:p1", 40, 20, true);
  socket.open();
  expect(lastAttach()).toEqual({ type: "attach", pane_id: "w1:p1", cols: 40, rows: 20, flow_control: "ack", receipt_resume_id: expect.any(String), keep_size: true });
  client.resize("w1:p1", 100, 30, true);
  socket.open();
  expect(lastAttach()).toEqual({ type: "attach", pane_id: "w1:p1", cols: 100, rows: 30, flow_control: "ack", receipt_resume_id: expect.any(String) });
  client.keepSize("w1:p1");
  socket.open();
  expect(lastAttach()).toEqual({ type: "attach", pane_id: "w1:p1", cols: 100, rows: 30, flow_control: "ack", receipt_resume_id: expect.any(String), keep_size: true });
});

it("offers the current local grid immediately before explicit Windows fit takeover", () => {
  const { client, socket } = openSocket(["input-ready", "take-over"]);
  const pane = "w1:p1";
  client.attach(pane, 76, 24, false, true);
  socket.receive({ type: "pane-geometry", pane_id: pane, cols: 120, rows: 40, fixed: true, windows_fit: true });
  socket.receive({ type: "error", pane_id: pane, code: "attach_held", message: "held" });
  const before = socket.sent.length;
  expect(client.takeOver(pane, { cols: 44, rows: 15 })).toBe(true);
  expect(socket.sent.slice(before)).toEqual([
    { type: "resize", pane_id: pane, cols: 44, rows: 15 },
    { type: "take-over", pane_id: pane },
  ]);
});

it("reattaches a newly shown pane at its own size before the server offers Windows fit", () => {
  const { client, socket } = openSocket();
  const pane = "w1:p1";
  client.attach(pane, 120, 40, true, true);
  client.resize(pane, 44, 15);
  const before = socket.sent.length;
  socket.open();
  expect(socket.sent.slice(before).filter((frame) => frame.type === "attach" || frame.type === "resize")).toEqual([
    { type: "attach", pane_id: pane, cols: 44, rows: 15, flow_control: "ack", receipt_resume_id: expect.any(String), windows_fit: true },
  ]);
  const beforeOffer = socket.sent.length;
  socket.receive({ type: "pane-geometry", pane_id: pane, cols: 120, rows: 40, fixed: true, windows_fit: true });
  expect(socket.sent).toHaveLength(beforeOffer);
});

it("requests a fresh native fit after release, never by an observer or a replayed takeover", () => {
  const { client, socket } = openSocket();
  const pane = "w1:p1";
  client.attach(pane, 40, 15, true, true);
  client.resize(pane, 51, 18);
  expect(socket.sent.at(-1)).toMatchObject({ type: "resize", cols: 51, rows: 18 });
  const fixed = { type: "pane-geometry", pane_id: pane, cols: 120, rows: 40, fixed: true, windows_fit: true };
  const beforeOffer = socket.sent.length;
  socket.receive(fixed);
  socket.receive(fixed);
  expect(socket.sent.slice(beforeOffer)).toEqual([
    expect.objectContaining({ type: "attach", pane_id: pane, cols: 51, rows: 18, windows_fit: true }),
  ]);
  socket.receive({ type: "pane-geometry", pane_id: pane, cols: 51, rows: 18, fixed: false, windows_fit: true });
  socket.receive({ type: "role-ack", mode: "observe" });
  const count = socket.sent.length;
  client.resize(pane, 70, 24);
  expect(socket.sent).toHaveLength(count);
  socket.open();
  expect(socket.sent.at(-1)).toMatchObject({ type: "attach", keep_size: true, windows_fit: true });
  expect(socket.ofType("take-over")).toEqual([]);
});

it("does not reclaim native fit on a late offer after the terminal releases its grid again", () => {
  const { client, socket } = openSocket();
  const pane = "w1:p1";
  client.attach(pane, 40, 15, true, true);
  client.resize(pane, 51, 18);
  client.releaseSize(pane);
  const count = socket.sent.length;
  socket.receive({ type: "pane-geometry", pane_id: pane, cols: 120, rows: 40, fixed: true, windows_fit: true });
  expect(socket.sent).toHaveLength(count);
  expect(client.canRequestWindowsFit(pane)).toBe(true);
});

it("releases the shared grid once when the chat lens covers a terminal this tab sized, never replayed", () => {
  const { client, socket } = openSocket();
  client.attach("w1:p1", 40, 20, true);
  client.releaseSize("w1:p1");
  expect(socket.ofType("release-size")).toEqual([]);
  client.resize("w1:p1", 53, 33, true);
  client.releaseSize("w1:p1");
  client.releaseSize("w1:p1");
  expect(socket.ofType("release-size")).toEqual([{ type: "release-size", pane_id: "w1:p1" }]);
  socket.open();
  expect(socket.ofType("attach").at(-1)).toEqual({ type: "attach", pane_id: "w1:p1", cols: 53, rows: 33, flow_control: "ack", receipt_resume_id: expect.any(String), keep_size: true });
  expect(socket.ofType("release-size")).toHaveLength(1);
  client.setMode("observe");
  client.resize("w1:p1", 60, 20, true);
  client.releaseSize("w1:p1");
  expect(socket.ofType("release-size")).toHaveLength(1);
});

it.each([
  ["holdsSize", "holds the pty's size only while it sized it last and has not let it go since", [false, false, true, false, false, false, true]],
  ["keepsSize", "keeps the pty's size only while it is attached and does not size it", [false, true, false, true, true, false, false]],
] as const)("says a pane %s (%s)", (method, _desc, expected) => {
  const { client } = openSocket();
  const check = (pane: string) => client[method](pane);
  const seen = [check("w1:p1")];
  client.attach("w1:p1", 40, 20, true); seen.push(check("w1:p1"));
  client.resize("w1:p1", 53, 33, true); seen.push(check("w1:p1"));
  client.releaseSize("w1:p1"); seen.push(check("w1:p1"));
  client.resize("w1:p1", 53, 33, true);
  client.keepSize("w1:p1", false); seen.push(check("w1:p1"));
  client.detach("w1:p1"); seen.push(check("w1:p1"));
  client.attach("w1:p2", 120, 40); seen.push(check("w1:p2"));
  expect(seen).toEqual([...expected]);
});

it("keeps a visible unfocused grid while changing only its reconnect policy", () => {
  const { client, socket } = openSocket();
  client.attach("w1:p1", 120, 40);
  client.keepSize("w1:p1", false);
  expect(socket.ofType("release-size")).toEqual([]);
  client.releaseSize("w1:p1");
  client.releaseSize("w1:p1");
  expect(socket.ofType("release-size")).toEqual([{ type: "release-size", pane_id: "w1:p1" }]);
  client.resize("w1:p1", 120, 40);
  client.keepSize("w1:p1", false);
  socket.open();
  expect(socket.ofType("attach").at(-1)).toEqual({ type: "attach", pane_id: "w1:p1", cols: 120, rows: 40, flow_control: "ack", receipt_resume_id: expect.any(String), keep_size: true });
  expect(socket.ofType("release-size")).toHaveLength(1);
});

it("releases the shared grid once when a hidden terminal returns directly to Chat", () => {
  const { client, socket } = openSocket();
  client.attach("w1:p1", 53, 33);
  client.keepSize("w1:p1");
  expect(socket.ofType("release-size")).toEqual([{ type: "release-size", pane_id: "w1:p1" }]);
  client.releaseSize("w1:p1");
  client.releaseSize("w1:p1");
  expect(socket.ofType("release-size")).toEqual([{ type: "release-size", pane_id: "w1:p1" }]);
  socket.open();
  client.releaseSize("w1:p1");
  expect(socket.ofType("release-size")).toHaveLength(1);
  expect(socket.ofType("attach").at(-1)).toEqual({ type: "attach", pane_id: "w1:p1", cols: 53, rows: 33, flow_control: "ack", receipt_resume_id: expect.any(String), keep_size: true });
  client.resize("w1:p1", 53, 33);
  expect(socket.sent.at(-1)).toEqual({ type: "resize", pane_id: "w1:p1", cols: 53, rows: 33 });
  client.keepSize("w1:p1");
  expect(socket.ofType("release-size")).toHaveLength(2);
});

it("sends no resize for a pane it let go of, and does not attach it again on a reconnect", () => {
  const { client, socket } = openSocket();
  client.attach("w1:p1", 100, 30);
  client.detach("w1:p1");
  const after = socket.sent.length;
  client.resize("w1:p1", 120, 40, true);
  socket.open();
  expect(socket.sent.slice(after).filter((m) => m.type === "attach" || m.type === "resize")).toEqual([]);
  client.attach("w1:p1", 120, 40);
  expect(socket.sent.at(-1)).toEqual({ type: "attach", pane_id: "w1:p1", cols: 120, rows: 40, flow_control: "ack", receipt_resume_id: expect.any(String) });
});

it("watches a pane it let go of only on a server that can, again after a reconnect, and ends the watch on one that cannot", () => {
  const { client, socket: first } = openSocket();
  const ended: string[] = [];
  client.on((message) => { if (message.type === "watch-end") ended.push(message.pane_id); });
  expect(client.watch("w1:p1", 100, 30)).toBe(true);
  expect(first.ofType("watch")).toEqual([]);
  first.receive(snapshot(["watch"]));
  expect(first.ofType("watch")).toEqual([{ type: "watch", pane_id: "w1:p1", cols: 100, rows: 30 }]);
  expect(client.watch("w1:p1", 120, 40)).toBe(true);
  let socket = reconnect(client, first, ["watch"]);
  expect(socket.sent.filter((m) => m.type !== "role")).toEqual([{ type: "watch", pane_id: "w1:p1", cols: 120, rows: 40 }]);
  socket.receive({ type: "watch-end", pane_id: "w1:p1" });
  socket = reconnect(client, socket, ["watch"]);
  expect(socket.ofType("watch")).toEqual([]);
  expect(client.watch("w1:p2", 80, 24)).toBe(true);
  socket = reconnect(client, socket, ["submit"]);
  expect(socket.ofType("watch")).toEqual([]);
  expect(ended).toEqual(["w1:p1", "w1:p2"]);
  expect(client.watch("w1:p2", 80, 24)).toBe(false);
});

const answerPings = (socket: FakeSocket, answered: Set<unknown>) => {
  for (const frame of pings(socket)) if (!answered.has(frame.id)) {
    answered.add(frame.id);
    socket.receive({ type: "pong", id: frame.id });
  }
};

const watchClient = (features = ["watch", "ping"]) => {
  const { client, socket } = openSocket(features);
  const ended: string[] = [];
  client.on((message) => { if (message.type === "watch-end") ended.push(message.pane_id); });
  const frames = () => socket.ofType("watch", "unwatch");
  return { client, ended, socket, frames };
};

it("keeps a new watch when the unwatched view's end arrives after it, so the next unwatch still goes out", () => {
  const { client, ended, socket, frames } = watchClient();
  const answered = new Set<unknown>();
  client.watch("w1:p1", 100, 30);
  client.unwatch("w1:p1");
  client.watch("w1:p1", 100, 30);
  socket.receive({ type: "watch-end", pane_id: "w1:p1" });
  expect(ended).toEqual([]);
  client.unwatch("w1:p1");
  expect(frames().map((m) => m.type)).toEqual(["watch", "unwatch", "watch", "watch", "unwatch"]);
  client.watch("w1:p1", 100, 30);
  answerPings(socket, answered);
  socket.receive({ type: "watch-end", pane_id: "w1:p1" });
  expect(ended).toEqual(["w1:p1"]);
  client.unwatch("w1:p1");
  expect(frames().at(-1)).toEqual({ type: "watch", pane_id: "w1:p1", cols: 100, rows: 30 });
});

it("absorbs the late ends of two superseded views, so the newest unwatch still goes out", () => {
  const { client, ended, socket, frames } = watchClient();
  client.watch("w1:p1", 100, 30);
  client.unwatch("w1:p1");
  client.watch("w1:p1", 100, 30);
  client.unwatch("w1:p1");
  client.watch("w1:p1", 100, 30);
  socket.receive({ type: "watch-end", pane_id: "w1:p1" });
  socket.receive({ type: "watch-end", pane_id: "w1:p1" });
  expect(ended).toEqual([]);
  const sent = frames().length;
  client.unwatch("w1:p1");
  expect(frames().slice(sent)).toEqual([{ type: "unwatch", pane_id: "w1:p1" }]);
});

it("honours a view's own end after an unwatch once the server has read that unwatch", () => {
  const { client, ended, socket, frames } = watchClient();
  client.watch("w1:p1", 100, 30);
  client.unwatch("w1:p1");
  answerPings(socket, new Set());
  client.watch("w1:p1", 100, 30);
  const sent = frames().length;
  socket.receive({ type: "watch-end", pane_id: "w1:p1" });
  expect(ended).toEqual(["w1:p1"]);
  client.unwatch("w1:p1");
  expect(frames().slice(sent)).toEqual([]);
});

it("re-sends a replacement watch the server cannot start at most once, then lets its end reach the page", () => {
  const { client, ended, socket, frames } = watchClient();
  client.watch("w1:p1", 100, 30);
  const start = socket.sent.length;
  client.watch("w1:p1", 120, 40);
  for (let i = start; i < socket.sent.length && i < start + 100; i += 1) {
    const frame = socket.sent[i]!;
    if (frame.type === "watch") socket.receive({ type: "watch-end", pane_id: "w1:p1" });
    if (frame.type === "ping") socket.receive({ type: "pong", id: frame.id });
  }
  expect(frames().length - 1).toBeLessThanOrEqual(2);
  expect(ended).toEqual(["w1:p1"]);
});

const expectUntrackedEnds = ({ client, ended, socket, frames }: ReturnType<typeof watchClient>, ends: number) => {
  const sent = frames().length;
  for (let i = 0; i < ends; i += 1) socket.receive({ type: "watch-end", pane_id: "w1:p1" });
  expect(ended).toEqual(Array.from({ length: ends }, () => "w1:p1"));
  expect(frames().slice(sent)).toEqual([]);
  expect(pings(socket)).toEqual([]);
  client.watch("w1:p1", 100, 30);
  client.unwatch("w1:p1");
  expect(frames().slice(sent)).toEqual([{ type: "watch", pane_id: "w1:p1", cols: 100, rows: 30 }, { type: "unwatch", pane_id: "w1:p1" }]);
};

it("tracks no superseded end on a bridge without ping: two late ends after two unwatches each reach the page", () => {
  const watching = watchClient(["watch"]);
  watching.client.watch("w1:p1", 100, 30);
  watching.client.unwatch("w1:p1");
  watching.client.watch("w1:p1", 100, 30);
  watching.client.unwatch("w1:p1");
  watching.client.watch("w1:p1", 100, 30);
  expectUntrackedEnds(watching, 2);
});

it("tracks no superseded end on a bridge without ping: a replaced view's late end reaches the page", () => {
  const replaced = watchClient(["watch"]);
  replaced.client.watch("w1:p1", 100, 30);
  replaced.client.watch("w1:p1", 120, 40);
  expectUntrackedEnds(replaced, 1);

  const both = watchClient(["watch"]);
  both.client.watch("w1:p1", 100, 30);
  both.client.unwatch("w1:p1");
  both.client.watch("w1:p1", 100, 30);
  both.client.watch("w1:p1", 120, 40);
  expectUntrackedEnds(both, 2);
});

it("restores watches and chat interest once per connection: on the features frame, not again on the snapshot", () => {
  const { client, socket } = openSocket(undefined, { trustFeatures: () => true });
  expect(client.watch("w1:p1", 100, 30)).toBe(true);
  socket.receive({ type: "features", features: ["watch", "submit"], connection: "c1" });
  expect(socket.ofType("watch")).toEqual([{ type: "watch", pane_id: "w1:p1", cols: 100, rows: 30 }]);
  socket.receive(snapshot(["watch", "submit"]));
  expect(socket.ofType("watch")).toHaveLength(1);
  expect(client.canWatch()).toBe(true);
});

it("lets a pane replace a background reconnect's attach with a watch before replay", () => {
  const { client, socket: first } = openSocket(["watch"]);
  client.attach("w1:p1", 140, 40);
  client.attach("w1:p2", 100, 30);
  const off = client.onBeforeReplay(() => {
    client.detach("w1:p1");
    client.watch("w1:p1", 140, 40);
  });
  onCleanup(off);
  let socket = reconnect(client, first);
  expect(socket.ofType("attach").map((frame) => frame.pane_id)).toEqual(["w1:p2"]);
  expect(socket.ofType("watch")).toEqual([]);
  socket.receive(snapshot(["watch"]));
  expect(socket.ofType("watch")).toEqual([{ type: "watch", pane_id: "w1:p1", cols: 140, rows: 40 }]);
  client.resize("w1:p1", 80, 24, true);
  expect(socket.ofType("resize")).toEqual([]);
  off();
  client.unwatch("w1:p1");
  client.attach("w1:p1", 140, 40);
  socket = reconnect(client, socket);
  expect(socket.ofType("attach").map((frame) => frame.pane_id)).toEqual(["w1:p2", "w1:p1"]);
});

it("discovers watch support anew before each connection's attach replay", () => {
  const client = newClient();
  const capabilities: boolean[] = [];
  client.onBeforeReplay(() => capabilities.push(client.canWatch()));
  client.connect();
  let socket = FakeSocket.last;
  socket.open();
  expect(client.canWatch()).toBe(true);
  socket.receive(snapshot([]));
  expect(client.canWatch()).toBe(false);
  expect(client.watch("w1:p1", 100, 30)).toBe(false);
  socket = reconnect(client, socket);
  expect(client.canWatch()).toBe(true);
  socket.receive(snapshot(["watch"]));
  expect(client.canWatch()).toBe(true);
  expect(capabilities).toEqual([true, true]);
});

it("keeps a pane's scrollback in the browser only for a server that says it has none of its own", () => {
  const client = newClient();
  client.trustFeatures(() => true);
  const seen: boolean[] = [];
  onCleanup(client.on((message) => { if (message.type === "features") seen.push(client.hasTerminalHistory()); }));
  client.connect();
  let socket = FakeSocket.last;
  socket.open();
  expect(client.hasTerminalHistory()).toBe(false);
  socket.receive({ type: "features", features: ["submit", "terminal-history"], connection: "c1" });
  expect(seen).toEqual([true]);
  socket = reconnect(client, socket);
  expect(client.hasTerminalHistory()).toBe(false);
  socket.receive(snapshot(["watch", "submit"]));
  expect(client.hasTerminalHistory()).toBe(false);
});

// #2664 review: an untrusted features frame lowered the scrollback, and history replayed before the snapshot was cut
it("keeps a pane's scrollback on from a features frame it does not trust yet", () => {
  const { client, socket } = openSocket(undefined, { trustFeatures: () => false });
  socket.receive({ type: "features", features: ["submit", "terminal-history"], connection: "c1" });
  expect(client.hasTerminalHistory()).toBe(true);
});

it("types a plain arrow as xterm encodes it only for a server whose attach carries the program's modes", () => {
  let trusted = false;
  const { client, socket: first } = openSocket(undefined, { trustFeatures: () => trusted });
  expect(client.typesArrows()).toBe(false);
  first.receive({ type: "features", features: ["submit", "terminal-history", "terminal-modes"], connection: "c1" });
  expect(client.typesArrows()).toBe(false);
  first.receive(snapshot(["submit", "terminal-history", "terminal-modes"]));
  expect(client.typesArrows()).toBe(true);
  trusted = true;
  let socket = reconnect(client, first);
  expect(client.typesArrows()).toBe(false);
  socket.receive({ type: "features", features: ["submit", "watch"], connection: "c2" });
  expect(client.typesArrows()).toBe(false);
  socket = reconnect(client, socket);
  socket.receive({ type: "features", features: ["submit", "terminal-history", "terminal-modes"], connection: "c3" });
  expect(client.typesArrows()).toBe(true);
});

it("waits for capabilities when output precedes snapshot, and supports old bridges", () => {
  for (const features of [["input-ready"], []]) {
    const { client, socket } = openSocket();
    client.attach("w1:p1", 80, 24);
    socket.receive({ type: "pty-data", pane_id: "w1:p1", data: "screen" });
    expect(client.canInput("w1:p1")).toBe(false);
    socket.receive(snapshot(features));
    expect(client.canInput("w1:p1")).toBe(features.length === 0);
    socket.receive({ type: "input-ready", pane_id: "w1:p1" });
    expect(client.canInput("w1:p1")).toBe(true);
    socket.receive({ type: "input-ready", pane_id: "w1:p1", ready: false });
    expect(client.sendInput("w1:p1", "no replay")).toBe(false);
  }
});

it("asks again for a visible chat's conversation pushes when its pane is attached again", () => {
  const { client, socket } = openSocket(["conversation-watch"]);
  const watches = () => socket.ofType("conversation-watch");
  client.watchConversation("w1:p1", true);
  expect(watches()).toEqual([]);
  client.attach("w1:p1", 80, 24, true);
  expect(watches()).toEqual([{ type: "conversation-watch", pane_id: "w1:p1", enabled: true, visible_cards: true }]);
  client.detach("w1:p1");
  client.attach("w1:p1", 80, 24, true);
  expect(watches()).toHaveLength(2);
  client.watchConversation("w1:p1", false);
  client.detach("w1:p1");
  client.attach("w1:p1", 80, 24, true);
  expect(watches()).toEqual([
    { type: "conversation-watch", pane_id: "w1:p1", enabled: true, visible_cards: true },
    { type: "conversation-watch", pane_id: "w1:p1", enabled: true, visible_cards: true },
    { type: "conversation-watch", pane_id: "w1:p1", enabled: false },
  ]);
});

it("sends no conversation-watch to a bridge without the feature, and reports no pushes so the chat polls", () => {
  const { client, socket } = openSocket(["submit", "pending-input", "secret-input", "input-ready", "take-over", "watch"]);
  client.watchConversation("w1:p1", true);
  client.attach("w1:p1", 80, 24, true);
  expect(socket.ofType("conversation-watch")).toEqual([]);
  expect(client.conversationPushes()).toBe(false);
  const next = reconnect(client, socket, ["submit"]);
  expect(next.ofType("conversation-watch")).toEqual([]);
  expect(client.conversationPushes()).toBe(false);
});

it("tells the server whether the page is in use: on connect, on a change, and again after a reconnect", () => {
  const client = newClient();
  client.setPresence(true);
  client.connect();
  const first = FakeSocket.last;
  first.open();
  expect(first.sent.map((frame) => frame.type)).toEqual(["role", "presence"]);
  client.setPresence(true);
  client.setPresence(false);
  expect(first.ofType("presence")).toEqual([{ type: "presence", active: true }, { type: "presence", active: false }]);
  const second = reconnect(client, first);
  expect(second.ofType("presence")).toEqual([{ type: "presence", active: false }]);
});

it("reconnects at once when the page wakes instead of waiting out the backoff, and starts the backoff over", () => {
  const { client, socket: first } = openSocket();
  first.disconnect();
  for (let attempt = 0; attempt < 5; attempt++) {
    client.wake();
    FakeSocket.last.disconnect();
  }
  const sleeping = FakeSocket.last;
  client.wake();
  expect(FakeSocket.last).not.toBe(sleeping);
  const woken = FakeSocket.last;
  woken.open();
  expect(woken.sent.map((frame) => frame.type)).toEqual(["role"]);
  client.wake();
  expect(FakeSocket.last).toBe(woken);
});

it("backs off repeated short-lived opens, even when each receives a snapshot and terminal readiness", () => {
  const random = jest.spyOn(Math, "random").mockReturnValue(0);
  onCleanup(() => random.mockRestore());
  const { client, socket } = liveClient([], true);
  let current = socket;
  for (const delay of [250, 500, 1000, 2000, 2000, 2500, 2500]) {
    current.disconnect();
    expect(client.state).toBe("waiting");
    jest.advanceTimersByTime(delay - 1);
    expect(FakeSocket.last).toBe(current);
    jest.advanceTimersByTime(1);
    const next = FakeSocket.last;
    expect(next).not.toBe(current);
    next.open();
    next.receive(snapshot(["input-ready"]));
    next.receive({ type: "input-ready", pane_id: "w1:p1" });
    expect(client.canInput("w1:p1")).toBe(true);
    expect(next.ofType("attach")).toHaveLength(1);
    current = next;
  }
});

it("starts the retry delay over only after an open connection has stayed up for 10s", () => {
  const { socket } = liveClient([], true);
  socket.disconnect();
  jest.advanceTimersByTime(250);
  const short = FakeSocket.last;
  short.open();
  jest.advanceTimersByTime(9_999);
  short.disconnect();
  jest.advanceTimersByTime(499);
  expect(FakeSocket.last).toBe(short);
  jest.advanceTimersByTime(1);
  const stable = FakeSocket.last;
  expect(stable).not.toBe(short);
  stable.open();
  jest.advanceTimersByTime(10_000);
  stable.disconnect();
  jest.advanceTimersByTime(249);
  expect(FakeSocket.last).toBe(stable);
  jest.advanceTimersByTime(1);
  expect(FakeSocket.last).not.toBe(stable);
});

it("ignores a late open from an abandoned attempt instead of replaying on the replacement", () => {
  useFakeTimers();
  const client = newClient();
  client.attach("w1:p1", 100, 30);
  client.connect();
  const abandoned = FakeSocket.last;
  jest.advanceTimersByTime(8_000 + 250);
  const replacement = FakeSocket.last;
  expect(replacement).not.toBe(abandoned);
  replacement.open();
  const sent = [...replacement.sent];
  abandoned.open();
  expect(replacement.sent).toEqual(sent);
  expect(client.state).toBe("open");
  replacement.disconnect();
  jest.advanceTimersByTime(499);
  expect(FakeSocket.last).toBe(replacement);
  jest.advanceTimersByTime(1);
  expect(FakeSocket.last).not.toBe(replacement);
});

it("still bypasses a flapping connection's backoff on wake and resets its next retry", () => {
  const { client, socket } = liveClient([], true);
  socket.disconnect();
  jest.advanceTimersByTime(250);
  const second = FakeSocket.last;
  second.open();
  second.disconnect();
  client.wake();
  const woken = FakeSocket.last;
  expect(woken).not.toBe(second);
  woken.open();
  woken.disconnect();
  jest.advanceTimersByTime(249);
  expect(FakeSocket.last).toBe(woken);
  jest.advanceTimersByTime(1);
  expect(FakeSocket.last).not.toBe(woken);
});

/** The largest value Math.random returns: just under 1, never 1. */
const TOP_DRAW = 1 - 2 ** -53;

it("reconnects after a 3.75s server restart on main's schedule whatever the draw, inside the pane's grace", () => {
  useFakeTimers();
  const random = jest.spyOn(Math, "random");
  onCleanup(() => random.mockRestore());
  for (const draw of [0, TOP_DRAW]) {
    random.mockReturnValue(draw);
    const { client, socket } = liveClient([]);
    socket.disconnect();
    let current = socket;
    let elapsed = 0;
    for (const delay of [250, 500, 1000, 2000]) {
      if (current !== socket) current.disconnect();
      jest.advanceTimersByTime(delay - 1);
      expect(FakeSocket.last).toBe(current);
      jest.advanceTimersByTime(1);
      expect(FakeSocket.last).not.toBe(current);
      current = FakeSocket.last;
      elapsed += delay;
    }
    current.open();
    expect(client.connected).toBe(true);
    expect(elapsed).toBeLessThan(RECONNECT_GRACE_MS);
    client.close();
  }
});

it("schedules the first jittered reconnect, at the 4s step, at the top of its window", () => {
  const random = jest.spyOn(Math, "random").mockReturnValue(TOP_DRAW);
  onCleanup(() => random.mockRestore());
  const { socket } = liveClient([], true);
  socket.disconnect();
  for (const delay of [250, 500, 1000, 2000]) {
    jest.advanceTimersByTime(delay);
    FakeSocket.last.disconnect();
  }
  const failed = FakeSocket.last;
  jest.advanceTimersByTime(5999);
  expect(FakeSocket.last).toBe(failed);
  jest.advanceTimersByTime(1);
  expect(FakeSocket.last).not.toBe(failed);
});

it("does not wake a connection whose output stopped, nor one that was closed", () => {
  const { client, socket } = openSocket();
  socket.closeEvent(OUTPUT_STALLED_CLOSE_CODE);
  client.wake();
  expect(FakeSocket.last).toBe(socket);
  client.close();
  client.wake();
  expect(FakeSocket.last).toBe(socket);
});

it("gives up a connect attempt stuck in CONNECTING after its deadline and starts a new one", () => {
  useFakeTimers();
  const client = newClient();
  let disconnects = 0;
  client.onDisconnect(() => { disconnects++; });
  client.connect();
  const stuck = FakeSocket.last;
  jest.advanceTimersByTime(7_999);
  expect(FakeSocket.last).toBe(stuck);
  jest.advanceTimersByTime(1);
  expect(stuck.readyState).toBe(3);
  expect(disconnects).toBe(1);
  jest.advanceTimersByTime(250);
  const retry = FakeSocket.last;
  expect(retry).not.toBe(stuck);
  stuck.disconnect();
  expect(disconnects).toBe(1);
  retry.open();
  jest.advanceTimersByTime(60_000);
  expect(FakeSocket.last).toBe(retry);
  expect(retry.readyState).toBe(FakeSocket.OPEN);
});

it("connects at once when the page wakes with a closed socket and no reconnect waiting", () => {
  const { client, socket: frozen } = openSocket();
  let disconnects = 0;
  client.onDisconnect(() => { disconnects++; });
  frozen.close();
  client.wake();
  const woken = FakeSocket.last;
  expect(woken).not.toBe(frozen);
  expect(disconnects).toBe(1);
  frozen.disconnect();
  expect(disconnects).toBe(1);
  client.wake();
  expect(FakeSocket.last).toBe(woken);
  woken.open();
  client.wake();
  expect(FakeSocket.last).toBe(woken);
  expect(woken.readyState).toBe(FakeSocket.OPEN);
});

it("leaves a CLOSING socket to its close event on wake, so the server's output-stalled close still stops output", () => {
  const { client, socket } = openSocket();
  const errors: string[] = [];
  client.on((message) => { if (message.type === "error") errors.push(message.code); });
  socket.closing();
  client.wake();
  expect(FakeSocket.last).toBe(socket);
  socket.closeEvent(OUTPUT_STALLED_CLOSE_CODE);
  expect(errors).toEqual(["output_stalled"]);
  client.wake();
  expect(FakeSocket.last).toBe(socket);
});

it("still delivers a submit-result that arrives while a woken socket is closing", async () => {
  const { client, socket } = openSocket(["submit"]);
  const sent = socket.nextSubmission();
  const result = client.submit("w1:p1", "hello", "hello");
  const frame = await sent;
  socket.closing();
  client.wake();
  socket.receive({ type: "submit-result", id: frame.id, pane_id: "w1:p1", ok: true });
  expect(await result).toEqual({ ok: true });
});

it("stops output when the late close event of a socket wake() already ended says output stalled", () => {
  const { client, socket: frozen } = openSocket();
  const errors: string[] = [];
  client.on((message) => { if (message.type === "error") errors.push(message.code); });
  frozen.close();
  client.wake();
  const replacement = FakeSocket.last;
  expect(replacement).not.toBe(frozen);
  replacement.open();
  frozen.closeEvent(OUTPUT_STALLED_CLOSE_CODE);
  expect(errors).toEqual(["output_stalled"]);
  expect(replacement.readyState).toBe(3);
  expect(client.connected).toBe(false);
  client.wake();
  expect(FakeSocket.last).toBe(replacement);
  client.attach("w1:p1", 80, 24);
  expect(FakeSocket.last).not.toBe(replacement);
});

it("lets a slow handshake connect: each attempt given up doubles the next deadline", () => {
  useFakeTimers();
  const client = newClient();
  client.connect();
  const first = FakeSocket.last;
  jest.advanceTimersByTime(8_000);
  expect(first.readyState).toBe(3);
  jest.advanceTimersByTime(250);
  const second = FakeSocket.last;
  expect(second).not.toBe(first);
  jest.advanceTimersByTime(12_000);
  expect(FakeSocket.last).toBe(second);
  expect(second.readyState).toBe(FakeSocket.CONNECTING);
  second.open();
  expect(client.connected).toBe(true);
  second.disconnect();
  jest.advanceTimersByTime(500);
  const third = FakeSocket.last;
  expect(third).not.toBe(second);
  jest.advanceTimersByTime(8_000);
  expect(third.readyState).toBe(3);
});

it("drops an open socket that answers no ping, reconnects at once and replays the attach", async () => {
  const { client, socket } = liveClient(["submit", "ping"], true);
  let disconnects = 0;
  client.onDisconnect(() => { disconnects++; });
  const result = client.submit("w1:p1", "sent before the wake", "sent before the wake");
  await waitUntil(() => submissions(socket).length > 0);
  expect(submissions(socket).map((frame) => frame.type)).toEqual(["submit"]);
  client.wake();
  expect(pings(socket)).toEqual([{ type: "ping", id: 1 }]);
  expect(client.state).toBe("probing");
  expect(client.connected).toBe(true);
  jest.advanceTimersByTime(3_000);
  expect(pings(socket)).toEqual([{ type: "ping", id: 1 }, { type: "ping", id: 2 }]);
  expect(FakeSocket.last).toBe(socket);
  jest.advanceTimersByTime(2_999);
  expect(FakeSocket.last).toBe(socket);
  jest.advanceTimersByTime(1);
  expect(socket.readyState).toBe(3);
  expect(disconnects).toBe(1);
  expect(await result).toMatchObject({ ok: false, code: "disconnected" });
  const fresh = FakeSocket.last;
  expect(fresh).not.toBe(socket);
  expect(client.state).toBe("connecting");
  fresh.open();
  expect(fresh.sent).toEqual([{ type: "role", mode: "interact" }, { type: "attach", pane_id: "w1:p1", cols: 100, rows: 30, flow_control: "ack", receipt_resume_id: expect.any(String) }]);
  expect(client.state).toBe("open");
  socket.disconnect();
  expect(disconnects).toBe(1);
  expect(client.connected).toBe(true);
});

it("gives up the reads still in flight when a connection found dead is replaced", async () => {
  const { client, socket } = liveClient(["submit", "ping"], true);
  const signals: AbortSignal[] = [];
  onCleanup(stubGlobals({
    fetch: ((_input: RequestInfo | URL, init?: RequestInit) => {
      signals.push(init!.signal!);
      return new Promise<Response>(() => undefined);
    }) as typeof fetch,
  }));
  void nativeTransport.fetch("/api/pane/conversation?pane_id=w1:p1");
  client.wake();
  jest.advanceTimersByTime(6_000);
  const fresh = FakeSocket.last;
  expect(fresh).not.toBe(socket);
  void nativeTransport.fetch("/api/health");
  expect(signals.map((signal) => signal.aborted)).toEqual([false, false]);
  fresh.open();
  expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
  void nativeTransport.fetch("/api/health");
  fresh.disconnect();
  jest.advanceTimersByTime(5_000);
  FakeSocket.last.open();
  expect(signals[2]!.aborted).toBe(false);
});

it("keeps typing out of the socket while a probe waits, and takes it again only when its pong comes back", () => {
  const { client, socket } = liveClient(["submit", "ping"], true);
  expect(client.sendInput("w1:p1", "a")).toBe(true);
  expect(pings(socket)).toEqual([{ type: "ping", id: 1 }]);
  client.wake();
  expect(client.canInput("w1:p1")).toBe(false);
  expect(client.sendInput("w1:p1", "b")).toBe(false);
  expect(client.sendKeys("w1:p1", ["Enter"])).toBe(false);
  expect(submissions(socket)).toEqual([{ type: "input", pane_id: "w1:p1", text: "a" }]);
  client.wake();
  expect(pings(socket)).toHaveLength(2);
  socket.receive({ type: "pane-status", pane_id: "w1:p1", agent_status: "idle" });
  socket.receive({ type: "pong", id: 99 });
  socket.receive({ type: "pong", id: 1 });
  expect(client.state).toBe("probing");
  expect(client.canInput("w1:p1")).toBe(false);
  socket.receive({ type: "pong", id: 2 });
  expect(client.state).toBe("open");
  expect(client.sendInput("w1:p1", "c")).toBe(true);
  jest.advanceTimersByTime(10_000);
  expect(FakeSocket.last).toBe(socket);
  expect(socket.readyState).toBe(FakeSocket.OPEN);
});

it("keeps what is typed while the network is gone out of the socket, which would deliver it after the reconnect", async () => {
  const network = networkSwitch();
  const { client, socket } = liveClient(["submit", "ping"], true);
  expect(client.sendInput("w1:p1", "once")).toBe(true);
  socket.receive({ type: "pong", id: 1 });
  network.set(false);
  expect(client.canInput("w1:p1")).toBe(false);
  expect(client.sendInput("w1:p1", "draft")).toBe(false);
  expect(client.sendKeys("w1:p1", ["Enter"])).toBe(false);
  const sent = client.submit("w1:p1", "message", "message");
  expect(sent).not.toBeNull();
  await settle();
  network.set(true);
  globalThis.dispatchEvent(new Event("online"));
  expect(client.canInput("w1:p1")).toBe(false);
  for (const { id } of pings(socket).slice(1)) socket.receive({ type: "pong", id });
  await settle();
  expect(client.canInput("w1:p1")).toBe(true);
  expect(submissions(socket)).toEqual([{ type: "input", pane_id: "w1:p1", text: "once" }, expect.objectContaining({ type: "submit", text: "message" })]);
});

it("takes no typing while the network is gone over a remote connection until it answers a ping sent since, never on a bridge without ping; a server on this device does", () => {
  const network = networkSwitch();
  const { client, socket } = liveClient(["submit", "ping"], true);
  const legacy = liveClient(["submit"]);
  network.set(false);
  expect(client.canInput("w1:p1")).toBe(false);
  expect(pings(socket)).toEqual([{ type: "ping", id: 1 }]);
  const held = markTyped();
  expect(client.sendInput("w1:p1", "held", false, false, false, held)).toBe(false);
  socket.receive({ type: "pong", id: 1 });
  expect(client.sendInput("w1:p1", "held", false, false, false, held)).toBe(false);
  expect(client.sendInput("w1:p1", "ls")).toBe(true);
  expect(legacy.client.sendInput("w1:p1", "ls")).toBe(false);
  const near = openSocket(["input-ready", "submit", "ping"], { url: "ws://127.0.0.1:4500/ws", attach: ["w1:p1", 100, 30], ready: "w1:p1" });
  expect(near.client.sendInput("w1:p1", "ls")).toBe(true);
  expect(submissions(socket)).toEqual([{ type: "input", pane_id: "w1:p1", text: "ls" }]);
  expect(submissions(legacy.socket)).toEqual([]);
  expect(submissions(near.socket)).toEqual([{ type: "input", pane_id: "w1:p1", text: "ls" }]);
  const away = openSocket(["input-ready", "submit", "ping"], { url: "ws://127.0.0.1:4500/ws?machine_id=pc2", attach: ["w1:p1", 100, 30], ready: "w1:p1" });
  setTransport({ ...nativeTransport, kind: "relay", openSocket: (url) => new FakeSocket(url) as unknown as WebSocketLike });
  onCleanup(() => setTransport(nativeTransport));
  const relayed = openSocket(["input-ready", "submit", "ping"], { url: "ws://127.0.0.1:4500/ws", attach: ["w1:p1", 100, 30], ready: "w1:p1" });
  expect(away.client.sendInput("w1:p1", "ls")).toBe(false);
  expect(relayed.client.sendInput("w1:p1", "ls")).toBe(false);
});

it("reopens input after the network is back only on the pong of a ping sent once it went, not of a probe begun before", () => {
  const network = networkSwitch();
  const { client, socket } = liveClient(["submit", "ping"], true);
  client.wake();
  expect(pings(socket)).toEqual([{ type: "ping", id: 1 }]);
  network.set(false);
  expect(client.canInput("w1:p1")).toBe(false);
  expect(pings(socket)).toEqual([{ type: "ping", id: 1 }, { type: "ping", id: 2 }]);
  network.set(true);
  globalThis.dispatchEvent(new Event("online"));
  socket.receive({ type: "pong", id: 1 });
  expect(client.canInput("w1:p1")).toBe(false);
  expect(client.sendInput("w1:p1", "rm -rf build")).toBe(false);
  socket.receive({ type: "pong", id: 2 });
  expect(client.canInput("w1:p1")).toBe(true);
  expect(submissions(socket)).toEqual([]);
});

it("lets a probe answer only for the outage it was sent in, when the network goes again before its pong", () => {
  const network = networkSwitch();
  const { client, socket } = liveClient(["submit", "ping"], true);
  for (const expected of [[{ type: "ping", id: 1 }], [{ type: "ping", id: 1 }, { type: "ping", id: 2 }]]) {
    network.set(false);
    globalThis.dispatchEvent(new Event("offline"));
    expect(pings(socket)).toEqual(expected);
    network.set(true);
    globalThis.dispatchEvent(new Event("online"));
  }
  socket.receive({ type: "pong", id: 1 });
  expect(client.canInput("w1:p1")).toBe(false);
  expect(client.sendInput("w1:p1", "ls", false, false, false, markTyped())).toBe(false);
  socket.receive({ type: "pong", id: 2 });
  expect(client.canInput("w1:p1")).toBe(true);
  expect(submissions(socket)).toEqual([]);
});

it("holds a key the socket took just before the network went, and sends it on no new connection by itself", () => {
  const network = networkSwitch();
  const { client, socket } = liveClient(["submit", "ping"], true);
  const held: string[][] = [];
  client.onDisconnect(() => { held.push(client.takeUnconfirmedInput("w1:p1")); });
  expect(client.sendInput("w1:p1", "rm -rf bui")).toBe(true);
  network.set(false);
  expect(client.sendInput("w1:p1", "ld")).toBe(false);
  jest.advanceTimersByTime(10_000);
  expect(socket.readyState).toBe(3);
  expect(held).toEqual([["rm -rf bui"]]);
  network.set(true);
  globalThis.dispatchEvent(new Event("online"));
  const next = FakeSocket.last;
  expect(next).not.toBe(socket);
  next.open();
  next.receive(snapshot(["input-ready", "submit", "ping"]));
  next.receive({ type: "input-ready", pane_id: "w1:p1" });
  expect(submissions(socket)).toEqual([{ type: "input", pane_id: "w1:p1", text: "rm -rf bui" }]);
  expect(submissions(next)).toEqual([]);
});

/** The network goes and comes back under an open socket that recovers: its probe's pong proves the path again. */
function outage(client: HerdrSocket, socket: FakeSocket, network: ReturnType<typeof networkSwitch>, during: () => void = () => {}): void {
  network.set(false);
  globalThis.dispatchEvent(new Event("offline"));
  during();
  network.set(true);
  globalThis.dispatchEvent(new Event("online"));
  for (const { id } of pings(socket)) socket.receive({ type: "pong", id });
  expect(client.canInput("w1:p1")).toBe(true);
}

it("sends keys typed while connected at once, in order, each once, a probe answered meanwhile too", () => {
  networkSwitch();
  const { client, socket } = liveClient(["submit", "ping"], true);
  expect(client.sendInput("w1:p1", "a", false, false, false, markTyped())).toBe(true);
  expect(client.sendKeys("w1:p1", ["Left"], markTyped())).toBe(true);
  const queued = markTyped();
  client.wake();
  for (const { id } of pings(socket)) socket.receive({ type: "pong", id });
  expect(client.sendInput("w1:p1", "b", false, false, false, queued)).toBe(true);
  expect(client.sendInput("w1:p1", "c")).toBe(true);
  expect(submissions(socket)).toEqual([
    { type: "input", pane_id: "w1:p1", text: "a" },
    { type: "keys", pane_id: "w1:p1", keys: ["Left"] },
    { type: "input", pane_id: "w1:p1", text: "b" },
    { type: "input", pane_id: "w1:p1", text: "c" },
  ]);
});

it("holds keys an idle pane queued for its attach while the network was gone, after the same socket recovers", () => {
  const network = networkSwitch();
  const { client, socket } = liveClient(["submit", "ping"], true);
  const before = markTyped();
  let typed = 0, enter = 0;
  outage(client, socket, network, () => { typed = markTyped(); enter = markTyped(); });
  expect(client.sendInput("w1:p1", "echo demo", false, false, false, typed)).toBe(false);
  expect(client.sendKeys("w1:p1", ["Enter"], enter)).toBe(false);
  expect(client.sendInput("w1:p1", "ls", false, false, false, before)).toBe(false);
  expect(submissions(socket)).toEqual([]);
  expect(client.sendInput("w1:p1", "pwd", false, false, false, markTyped())).toBe(true);
});

it("takes typing once a pong answers while the browser says offline all along, as a Galaxy Z Flip6's WebView did on Wi-Fi", () => {
  const network = networkSwitch();
  network.set(false);
  const { client, socket } = liveClient(["submit", "ping", "input-ready"], true);
  socket.receive({ type: "input-ready", pane_id: "w1:p1" });
  expect(client.canInput("w1:p1")).toBe(false);
  for (const { id } of pings(socket)) socket.receive({ type: "pong", id });
  expect(client.canInput("w1:p1")).toBe(true);
  expect(client.sendInput("w1:p1", "ls")).toBe(true);
  expect(client.canInput("w1:p1")).toBe(true);
  expect(submissions(socket)).toEqual([{ type: "input", pane_id: "w1:p1", text: "ls" }]);
  globalThis.dispatchEvent(new Event("offline"));
  expect(client.canInput("w1:p1")).toBe(false);
});

it("holds typing on a socket that replaced a dropped one while the network is gone, until it answers once the network is back", () => {
  const network = networkSwitch();
  const { client, socket } = liveClient(["submit", "ping"], true);
  network.set(false);
  expect(client.canInput("w1:p1")).toBe(false);
  jest.advanceTimersByTime(6_000);
  const next = FakeSocket.last;
  expect(next).not.toBe(socket);
  next.open();
  next.receive(snapshot(["input-ready", "submit", "ping"]));
  next.receive({ type: "input-ready", pane_id: "w1:p1" });
  const offline = markTyped();
  expect(client.sendKeys("w1:p1", ["Enter"])).toBe(false);
  expect(client.canInput("w1:p1")).toBe(false);
  network.set(true);
  globalThis.dispatchEvent(new Event("online"));
  expect(client.canInput("w1:p1")).toBe(false);
  for (const { id } of pings(next)) next.receive({ type: "pong", id });
  expect(client.canInput("w1:p1")).toBe(true);
  expect(client.sendInput("w1:p1", "echo demo", false, false, false, offline)).toBe(false);
  expect(submissions(next)).toEqual([]);
});

it("holds keys caught for a new terminal when the network went and came back before its tab took them", () => {
  const network = networkSwitch();
  const { client, socket } = liveClient(["submit", "ping"], true);
  const caught = markTyped();
  outage(client, socket, network);
  expect(client.sendInput("w1:p1", "echo demo", false, false, false, caught)).toBe(false);
  expect(client.sendInput("w1:p1", "\r", false, false, false, caught)).toBe(false);
  expect(submissions(socket)).toEqual([]);
  expect(client.sendInput("w1:p1", "echo demo", false, false, false, markTyped())).toBe(true);
});

it("sends a key typed before a silent stall can be known, and holds keys from before the probe found it (a known limit)", () => {
  networkSwitch();
  const { client, socket } = liveClient(["submit", "ping"], true);
  expect(client.sendInput("w1:p1", "silent-path-key", false, false, false, markTyped())).toBe(true);
  jest.advanceTimersByTime(20_000);
  expect(client.state).toBe("probing");
  expect(client.canInput("w1:p1")).toBe(false);
  const waiting = markTyped();
  jest.advanceTimersByTime(6_000);
  const next = FakeSocket.last;
  expect(next).not.toBe(socket);
  next.open();
  next.receive(snapshot(["input-ready", "submit", "ping"]));
  next.receive({ type: "input-ready", pane_id: "w1:p1" });
  expect(client.sendInput("w1:p1", "typed-while-probing", false, false, false, waiting)).toBe(false);
  expect(submissions(socket)).toEqual([{ type: "input", pane_id: "w1:p1", text: "silent-path-key" }]);
  expect(submissions(next)).toEqual([]);
});

it("holds an Enter queued behind a key held for review, though the link was back when it was pressed", () => {
  const network = networkSwitch();
  const { client, socket } = liveClient(["submit", "ping"], true);
  const held: string[] = [];
  const send = (key: { input: string; typedAt: number }): boolean => {
    if (client.sendInput("w1:p1", key.input, false, false, false, key.typedAt)) return true;
    held.push(key.input);
    return false;
  };
  const hold = (key: { input: string }): void => { held.push(key.input); };
  const queue: { input: string; typedAt: number }[] = [];
  outage(client, socket, network, () => queue.push({ input: "held-prefix", typedAt: markTyped() }));
  queue.push({ input: "\r", typedAt: markTyped() });
  sendInOrder(queue, false, send, hold);
  expect(submissions(socket)).toEqual([]);
  expect(held).toEqual(["held-prefix", "\r"]);
  sendInOrder([{ input: "ls", typedAt: markTyped() }, { input: "\r", typedAt: markTyped() }], false, send, hold);
  expect(submissions(socket)).toEqual([{ type: "input", pane_id: "w1:p1", text: "ls" }, { type: "input", pane_id: "w1:p1", text: "\r" }]);
});

it("takes typing again on a bridge without ping when a page hidden as the network came back is shown", () => {
  const page = fakePage();
  const network = networkSwitch();
  const { client } = liveClient(["submit"], true);
  network.set(false);
  expect(client.canInput("w1:p1")).toBe(false);
  page.hide();
  network.set(true);
  globalThis.dispatchEvent(new Event("online"));
  page.show();
  expect(client.canInput("w1:p1")).toBe(true);
});

it("holds typing the socket took when its connection ends before the server confirmed it (#2587)", () => {
  const { client, socket } = liveClient(["submit", "ping"]);
  expect(client.sendInput("w1:p1", "ec")).toBe(true);
  expect(client.sendInput("w1:p1", "ho")).toBe(true);
  expect(pings(socket)).toEqual([{ type: "ping", id: 1 }]);
  socket.receive({ type: "pong", id: 1 });
  expect(pings(socket)).toEqual([{ type: "ping", id: 1 }, { type: "ping", id: 2 }]);
  expect(client.sendInput("w1:p1", "hunter2", false, false, true)).toBe(true);
  expect(client.sendInput("w1:p1", "\x7f")).toBe(true);
  expect(client.takeUnconfirmedInput("w1:p1")).toEqual([]);
  socket.disconnect();
  expect(client.takeUnconfirmedInput("w1:p1")).toEqual(["ho", "\x7f"]);
  expect(client.takeUnconfirmedInput("w1:p1")).toEqual([]);
});

it("counts keys sent as a password that a connection ended with before the server confirmed them, keeping nothing of them", () => {
  const { client, socket } = liveClient(["submit", "ping"]);
  expect(client.sendInput("w1:p1", "a", false, false, true)).toBe(true);
  expect(submissions(socket)).toEqual([{ type: "input", pane_id: "w1:p1", text: "a" }]);
  expect(pings(socket)).toEqual([{ type: "ping", id: 1 }]);
  socket.receive({ type: "pong", id: 1 });
  expect(client.sendInput("w1:p1", "b", false, false, true)).toBe(true);
  expect(pings(socket)).toEqual([{ type: "ping", id: 1 }, { type: "ping", id: 2 }]);
  socket.disconnect();
  expect(client.takeUnconfirmedSecrets("w1:p1")).toBe(1);
  expect(client.takeUnconfirmedInput("w1:p1")).toEqual([]);
  expect(client.takeUnconfirmedSecrets("w1:p1")).toBe(0);
  expect(client.takeUnconfirmedSecrets("w1:p2")).toBe(0);
});

it("holds typing a bridge with input-receipt read but did not confirm typing when its connection ends (#2677)", () => {
  const { client, socket } = liveClient(["submit", "ping", "input-receipt"]);
  expect(client.sendInput("w1:p1", "ls")).toBe(true);
  expect(client.sendInput("w1:p1", " -la")).toBe(true);
  expect(client.sendInput("w1:p1", "x")).toBe(true);
  expect(client.sendInput("w1:p1", "\x1b[0n", false, true)).toBe(true);
  expect(submissions(socket)).toEqual([
    { type: "input", pane_id: "w1:p1", text: "ls", id: 1 },
    { type: "input", pane_id: "w1:p1", text: " -la", id: 2 },
    { type: "input", pane_id: "w1:p1", text: "x", id: 3 },
    { type: "input", pane_id: "w1:p1", text: "\x1b[0n", automatic: true },
  ]);
  expect(pings(socket)).toEqual([]);
  socket.receive({ type: "pong", id: 1 });
  socket.receive({ type: "input-result", id: 1, pane_id: "w1:p1", ok: true });
  socket.receive({ type: "input-result", id: 3, pane_id: "w1:p1", ok: false, code: "input_failed" });
  socket.receive({ type: "input-result", id: 2, pane_id: "w1:p2", ok: true });
  socket.disconnect();
  expect(client.takeUnconfirmedInput("w1:p1")).toEqual([" -la"]);
});

it("waits for the receipt of typing sent before a bridge with input-receipt said what it takes (#2677)", () => {
  const { client, socket } = openSocket(undefined, { attach: ["w1:p1", 80, 24], trustFeatures: () => false });
  socket.receive({ type: "features", features: ["input-ready", "ping", "input-receipt"], connection: "c1", herdr_lifetime: "replaced" });
  socket.receive({ type: "input-ready", pane_id: "w1:p1" });
  expect(client.sendInput("w1:p1", "echo early")).toBe(true);
  expect(submissions(socket)).toEqual([{ type: "input", pane_id: "w1:p1", text: "echo early", id: 1 }]);
  socket.receive(snapshot(["input-ready", "ping", "input-receipt"]));
  expect(pings(socket)).toEqual([]);
  socket.receive({ type: "pong", id: 1 });
  socket.disconnect();
  expect(client.takeUnconfirmedInput("w1:p1")).toEqual(["echo early"]);
});

it("keeps typing sent before the bridge said what it takes, and fences it once it says so", () => {
  const start = () => {
    const { client, socket } = openSocket(undefined, { attach: ["w1:p1", 80, 24], trustFeatures: () => false });
    socket.receive({ type: "features", features: ["input-ready", "ping"], connection: "c1", herdr_lifetime: "replaced" });
    socket.receive({ type: "input-ready", pane_id: "w1:p1" });
    expect(client.sendInput("w1:p1", "echo early")).toBe(true);
    return { client, socket };
  };
  const dropped = start();
  dropped.socket.disconnect();
  expect(dropped.client.takeUnconfirmedInput("w1:p1")).toEqual(["echo early"]);
  const fenced = start();
  expect(pings(fenced.socket)).toEqual([]);
  fenced.socket.receive(snapshot(["input-ready", "ping"]));
  expect(pings(fenced.socket)).toEqual([{ type: "ping", id: 1 }]);
  fenced.socket.receive({ type: "pong", id: 1 });
  fenced.socket.disconnect();
  expect(fenced.client.takeUnconfirmedInput("w1:p1")).toEqual([]);
  const older = start();
  older.socket.receive(snapshot(["input-ready"]));
  expect(pings(older.socket)).toEqual([]);
  older.socket.disconnect();
  expect(older.client.takeUnconfirmedInput("w1:p1")).toEqual([]);
});

it("keeps a pane's unconfirmed typing across a second drop until its terminal takes it", () => {
  const { client, socket } = liveClient(["submit", "ping"]);
  expect(client.sendInput("w1:p1", "echo a")).toBe(true);
  socket.disconnect();
  client.wake();
  const again = FakeSocket.last;
  expect(again).not.toBe(socket);
  again.open();
  again.receive(snapshot(["input-ready", "submit", "ping"]));
  again.receive({ type: "input-ready", pane_id: "w1:p1" });
  expect(client.sendInput("w1:p1", " b")).toBe(true);
  again.disconnect();
  expect(client.takeUnconfirmedInput("w1:p1")).toEqual(["echo a", " b"]);
});

it.each<[string, string, boolean, (client: HerdrSocket) => unknown, unknown, unknown]>([
  ["typing", "rm -rf build", false, (client) => client.takeUnconfirmedInput("w1:p1"), [], ["rm -rf build"]],
  ["a key sent as a password", "hunter2", true, (client) => client.takeUnconfirmedSecrets("w1:p1"), 0, 1],
])("never offers %s lost on one herdr to a pane of another that reuses its ID", (_kind, text, isSecret, take, empty, kept) => {
  const proven = (socket: FakeSocket, lifetime: string) =>
    socket.receive({ type: "snapshot", snapshot: { workspaces: [], panes: [], agents: [], layouts: [], herdr_lifetime: lifetime }, features: ["input-ready", "ping"] });
  const lostOn = (lifetime: string) => {
    const { client, socket } = openSocket(undefined, { attach: ["w1:p1", 80, 24] });
    proven(socket, lifetime);
    socket.receive({ type: "input-ready", pane_id: "w1:p1" });
    expect(client.sendInput("w1:p1", text, false, false, isSecret)).toBe(true);
    socket.disconnect();
    client.wake();
    const again = FakeSocket.last;
    again.open();
    expect(take(client)).toEqual(empty);
    return { client, again };
  };
  const replaced = lostOn("herdr-a");
  proven(replaced.again, "herdr-b");
  expect(take(replaced.client)).toEqual(empty);
  const same = lostOn("herdr-a");
  proven(same.again, "herdr-a");
  expect(take(same.client)).toEqual(kept);
});

it("confirms a key sent as a password by its receipt, not by a pong, where the bridge gives receipts", () => {
  const { client, socket } = liveClient(["submit", "ping", "input-receipt"]);
  expect(client.sendInput("w1:p1", "a", false, false, true)).toBe(true);
  expect(client.sendInput("w1:p1", "b", false, false, true)).toBe(true);
  expect(submissions(socket)).toEqual([{ type: "input", pane_id: "w1:p1", text: "a", id: 1 }, { type: "input", pane_id: "w1:p1", text: "b", id: 2 }]);
  expect(pings(socket)).toEqual([]);
  socket.receive({ type: "pong", id: 1 });
  socket.receive({ type: "input-result", id: 1, pane_id: "w1:p1", ok: true });
  socket.disconnect();
  expect(client.takeUnconfirmedSecrets("w1:p1")).toBe(1);
  expect(client.takeUnconfirmedInput("w1:p1")).toEqual([]);
});

it("fences a key sent as a password with a ping once the bridge says it gives no receipts", () => {
  for (const pongs of [true, false]) {
    const { client, socket } = liveClient(["submit", "ping", "input-receipt"]);
    expect(client.sendInput("w1:p1", "a", false, false, true)).toBe(true);
    expect(pings(socket)).toEqual([]);
    socket.receive(snapshot(["input-ready", "ping"]));
    expect(pings(socket)).toHaveLength(1);
    socket.receive({ type: "input-result", id: 1, pane_id: "w1:p1", ok: true });
    if (pongs) socket.receive({ type: "pong", id: pings(socket)[0]!["id"] as number });
    socket.disconnect();
    expect(client.takeUnconfirmedSecrets("w1:p1")).toBe(pongs ? 0 : 1);
  }
});

it("holds nothing the server confirmed, a probe's pong included, nor anything typed to an older bridge", () => {
  const live = liveClient(["submit", "ping"], true);
  expect(live.client.sendInput("w1:p1", "a")).toBe(true);
  live.client.wake();
  live.socket.receive({ type: "pong", id: 2 });
  live.socket.disconnect();
  expect(live.client.takeUnconfirmedInput("w1:p1")).toEqual([]);
  const older = liveClient(["submit"]);
  expect(older.client.sendInput("w1:p1", "a")).toBe(true);
  expect(pings(older.socket)).toEqual([]);
  older.socket.disconnect();
  expect(older.client.takeUnconfirmedInput("w1:p1")).toEqual([]);
});

it("drops a socket whose only frames during a probe are stale ones", () => {
  const { client, socket } = liveClient(["ping"], true);
  client.wake();
  for (let step = 0; step < 6; step++) {
    socket.receive({ type: "pane-status", pane_id: "w1:p1", agent_status: "idle" });
    jest.advanceTimersByTime(1_000);
  }
  expect(FakeSocket.last).not.toBe(socket);
});

it("holds a submit, a pending action and a secret until the probe's pong, then sends each once", async () => {
  const { client, socket } = liveClient(["submit", "pending-input", "secret-input", "ping"], true);
  client.wake();
  const submit = client.submit("w1:p1", "later", "later");
  const steer = client.pendingAction("w1:p1", "pending-1", "steer");
  const secret = client.sendSecret("w1:p1", "Password:", "hunter2", () => true);
  expect([submit, steer, secret].every((value) => value !== null)).toBe(true);
  await settle();
  const requests = () => socket.ofType("submit", "pending-action", "secret");
  expect(requests()).toEqual([]);
  socket.receive({ type: "pong", id: 1 });
  await settle();
  expect(requests().map((frame) => frame.type)).toEqual(["submit", "pending-action", "secret"]);
});

it("settles a submit that waited on a probe as not transmitted when the socket is dropped, having sent nothing", async () => {
  const { client, socket } = liveClient(["submit", "secret-input", "ping"], true);
  const submit = client.submit("w1:p1", "later", "later");
  client.wake();
  const secret = client.sendSecret("w1:p1", "Password:", "hunter2", () => true);
  await settle();
  jest.advanceTimersByTime(6_000);
  expect(FakeSocket.last).not.toBe(socket);
  expect(await submit).toMatchObject({ ok: false, code: "not_transmitted" });
  expect(await secret).toMatchObject({ ok: false, code: "disconnected" });
  expect(socket.ofType("submit", "secret")).toEqual([]);
});

it("probes a socket that has said nothing since a submit left, without waiting for the idle check", async () => {
  const { client, socket } = liveClient(["submit", "ping"], true);
  void client.submit("w1:p1", "hello", "hello");
  await settle();
  expect(socket.ofType("submit")).toHaveLength(1);
  jest.advanceTimersByTime(3_000);
  expect(pings(socket)).toHaveLength(1);
});

it("leaves a silent submit to the page being shown again when it was hidden meanwhile", async () => {
  const page = fakePage();
  const { client, socket } = liveClient(["submit", "ping"], true);
  void client.submit("w1:p1", "hello", "hello");
  await settle();
  page.hide();
  jest.advanceTimersByTime(3_000);
  expect(pings(socket)).toEqual([]);
  page.show();
  expect(pings(socket)).toHaveLength(1);
});

it("does not probe after a submit when the socket has answered meanwhile", async () => {
  const { client, socket } = liveClient(["submit", "ping"], true);
  void client.submit("w1:p1", "hello", "hello");
  await settle();
  jest.advanceTimersByTime(1_000);
  socket.receive({ type: "pane-status", pane_id: "w1:p1", agent_status: "working" });
  jest.advanceTimersByTime(2_000);
  expect(pings(socket)).toEqual([]);
});

it("still stops output on a 4008 close that comes after a probe dropped the socket", () => {
  const { client, socket } = liveClient(["ping"], true);
  const errors: string[] = [];
  client.on((message) => { if (message.type === "error") errors.push(message.code); });
  client.wake();
  jest.advanceTimersByTime(6_000);
  const fresh = FakeSocket.last;
  expect(fresh).not.toBe(socket);
  fresh.open();
  socket.closeEvent(OUTPUT_STALLED_CLOSE_CODE);
  expect(errors).toEqual(["output_stalled"]);
  expect(client.state).toBe("stopped");
  expect(fresh.readyState).toBe(3);
  expect(client.connected).toBe(false);
});

it("does not drop a connection over a probe deadline that ran out while the page was frozen", () => {
  const { client, socket } = liveClient(["ping"], true);
  client.wake();
  jest.setSystemTime(Date.now() + 60_000);
  jest.advanceTimersByTime(3_000);
  expect(FakeSocket.last).toBe(socket);
  expect(pings(socket)).toEqual([{ type: "ping", id: 1 }, { type: "ping", id: 2 }]);
  socket.receive({ type: "pong", id: 1 });
  expect(client.state).toBe("probing");
  socket.receive({ type: "pong", id: 2 });
  expect(client.state).toBe("open");
});

it("pauses a probe when the page is hidden and pings again when it is shown", () => {
  const page = fakePage();
  const { client, socket } = liveClient(["ping"], true);
  client.wake();
  page.hide();
  expect(client.state).toBe("probing");
  expect(client.canInput("w1:p1")).toBe(false);
  jest.advanceTimersByTime(60_000);
  expect(FakeSocket.last).toBe(socket);
  page.show();
  expect(pings(socket)).toEqual([{ type: "ping", id: 1 }, { type: "ping", id: 2 }]);
  socket.receive({ type: "pong", id: 2 });
  expect(client.state).toBe("open");
});

it("probes a reconnected socket whose snapshot never came, on a bridge that listed ping before", () => {
  const { client, socket } = liveClient(["ping"], true);
  socket.disconnect();
  jest.advanceTimersByTime(250);
  const fresh = FakeSocket.last;
  expect(fresh).not.toBe(socket);
  fresh.open();
  client.wake();
  expect(pings(fresh)).toHaveLength(1);
  jest.advanceTimersByTime(6_000);
  expect(FakeSocket.last).not.toBe(fresh);
});

it("tells its handlers the probe's pong, so a view that read input as refused during the probe reads it again", () => {
  const { client, socket } = liveClient(["ping"], true);
  const seen: boolean[] = [];
  client.on((message) => { seen.push(message.type === "pong" && client.canInput("w1:p1")); });
  client.wake();
  socket.receive({ type: "pty-data", pane_id: "w1:p1", data: "x" });
  expect(seen).toEqual([false]);
  socket.receive({ type: "pong", id: 1 });
  expect(seen).toEqual([false, true]);
});

it.each([false, true])("ends a probe sent before the snapshot (hidden=%s) when the reconnected bridge does not list ping", async (hidden) => {
  const page = hidden ? fakePage() : null;
  const { client, socket } = liveClient(["submit", "ping"], true);
  socket.disconnect();
  jest.advanceTimersByTime(250);
  const older = FakeSocket.last;
  expect(older).not.toBe(socket);
  older.open();
  client.wake();
  expect(pings(older)).toHaveLength(1);
  if (page) {
    page.hide();
    expect(client.state).toBe("probing");
  }
  const submit = client.submit("w1:p1", "later", "later");
  older.receive(snapshot(["submit"]));
  page?.show();
  expect(client.state).toBe("open");
  await settle();
  expect(older.ofType("submit").map((frame) => frame.text)).toEqual(["later"]);
  older.receive({ type: "submit-result", id: older.ofType("submit")[0]!.id, pane_id: "w1:p1", ok: true });
  expect(await submit).toEqual({ ok: true });
  if (!hidden) {
    jest.advanceTimersByTime(30_000);
    expect(FakeSocket.last).toBe(older);
    expect(older.readyState).toBe(FakeSocket.OPEN);
    expect(pings(older)).toHaveLength(1);
  }
});

it("doubles the probe deadline after a probe drop, and starts over once a pong comes back", () => {
  const { client, socket } = liveClient(["ping"], true);
  client.wake();
  jest.advanceTimersByTime(6_000);
  const second = FakeSocket.last;
  expect(second).not.toBe(socket);
  second.open();
  second.receive(snapshot(["ping"]));
  client.wake();
  jest.advanceTimersByTime(11_999);
  expect(FakeSocket.last).toBe(second);
  expect(pings(second)).toHaveLength(2);
  second.receive({ type: "pong", id: pings(second).at(-1)!.id as number });
  expect(client.state).toBe("open");
  client.wake();
  jest.advanceTimersByTime(6_000);
  expect(FakeSocket.last).not.toBe(second);
});

it("pings a connection silent for 20s while visible, and not one that keeps receiving", () => {
  const { socket } = liveClient(["ping"], true);
  for (let second = 0; second < 60; second += 5) {
    jest.advanceTimersByTime(5_000);
    socket.receive({ type: "pane-status", pane_id: "w1:p1", agent_status: "working" });
  }
  expect(pings(socket)).toEqual([]);
  jest.advanceTimersByTime(19_999);
  expect(pings(socket)).toEqual([]);
  jest.advanceTimersByTime(1);
  expect(pings(socket)).toEqual([{ type: "ping", id: 1 }]);
  jest.advanceTimersByTime(6_000);
  expect(FakeSocket.last).not.toBe(socket);
});

it("never pings a bridge whose snapshot does not list ping, and trusts its connection as before", () => {
  const { client, socket } = liveClient(["submit"], true);
  client.wake();
  jest.advanceTimersByTime(120_000);
  expect(pings(socket)).toEqual([]);
  expect(FakeSocket.last).toBe(socket);
  expect(client.state).toBe("open");
  expect(client.sendInput("w1:p1", "x")).toBe(true);
});

it("leaves a socket the server is closing to its close event when a probe times out, so a 4008 still stops output", () => {
  const { client, socket } = liveClient(["ping"], true);
  const errors: string[] = [];
  client.on((message) => { if (message.type === "error") errors.push(message.code); });
  client.wake();
  socket.closing();
  jest.advanceTimersByTime(3_000);
  expect(FakeSocket.last).toBe(socket);
  socket.closeEvent(OUTPUT_STALLED_CLOSE_CODE);
  expect(errors).toEqual(["output_stalled"]);
  expect(client.state).toBe("stopped");
  jest.advanceTimersByTime(10_000);
  expect(FakeSocket.last).toBe(socket);
});

it("keeps a submit and a secret waiting when the page hides during a probe, and sends them after the next pong", async () => {
  const page = fakePage();
  const { client, socket } = liveClient(["submit", "secret-input", "ping"], true);
  client.wake();
  const submit = client.submit("w1:p1", "later", "later");
  const secret = client.sendSecret("w1:p1", "Password:", "hunter2", () => true);
  await settle();
  page.hide();
  await settle();
  const requests = () => socket.ofType("submit", "secret");
  expect(requests()).toEqual([]);
  page.show();
  expect(pings(socket)).toEqual([{ type: "ping", id: 1 }, { type: "ping", id: 2 }]);
  await settle();
  expect(requests()).toEqual([]);
  socket.receive({ type: "pong", id: 2 });
  await settle();
  expect(requests().map((frame) => frame.type)).toEqual(["submit", "secret"]);
  expect(submit).not.toBeNull();
  expect(secret).not.toBeNull();
});

it("settles a submit waiting on a probe when a CLOSING socket is replaced, and takes input on the new one", async () => {
  const { client, socket } = liveClient(["submit", "ping"], true);
  let disconnects = 0;
  client.onDisconnect(() => { disconnects++; });
  client.wake();
  let outcome: unknown = null;
  void client.submit("w1:p1", "later", "later")!.then((result) => { outcome = result; });
  await settle();
  socket.closing();
  client.connect();
  const fresh = FakeSocket.last;
  expect(fresh).not.toBe(socket);
  await settle();
  expect(outcome).toMatchObject({ ok: false, code: "not_transmitted" });
  expect(disconnects).toBe(1);
  fresh.open();
  fresh.receive(snapshot(["input-ready", "submit", "ping"]));
  fresh.receive({ type: "input-ready", pane_id: "w1:p1" });
  expect(client.canInput("w1:p1")).toBe(true);
  jest.advanceTimersByTime(12_000);
  expect(FakeSocket.last).toBe(fresh);
  expect(socket.ofType("submit")).toEqual([]);
  socket.closeEvent(1000);
  expect(disconnects).toBe(1);
  expect(client.connected).toBe(true);
});

it("gives up an attempt with a grown deadline on wake and starts a fresh one with the shortest", () => {
  useFakeTimers();
  const client = newClient();
  client.connect();
  const first = FakeSocket.last;
  jest.advanceTimersByTime(8_000 + 250);
  const second = FakeSocket.last;
  expect(second).not.toBe(first);
  jest.advanceTimersByTime(16_000 + 500);
  const third = FakeSocket.last;
  expect(third).not.toBe(second);
  jest.advanceTimersByTime(2_000);
  expect(third.readyState).toBe(FakeSocket.CONNECTING);
  client.wake();
  const fresh = FakeSocket.last;
  expect(fresh).not.toBe(third);
  expect(third.readyState).toBe(3);
  jest.advanceTimersByTime(8_000);
  expect(fresh.readyState).toBe(3);
});

it("never reconnects from a backoff retry left pending once the server stopped output", () => {
  useFakeTimers();
  const client = newClient();
  const errors: string[] = [];
  client.on((message) => { if (message.type === "error") errors.push(message.code); });
  client.connect();
  for (const delay of [250, 500, 1_000, 2_000]) {
    FakeSocket.last.disconnect();
    jest.advanceTimersByTime(delay);
  }
  const failing = FakeSocket.last;
  failing.disconnect();
  client.connect();
  const replacement = FakeSocket.last;
  expect(replacement).not.toBe(failing);
  replacement.open();
  replacement.closeEvent(OUTPUT_STALLED_CLOSE_CODE);
  expect(errors).toEqual(["output_stalled"]);
  jest.advanceTimersByTime(10_000);
  expect(FakeSocket.last).toBe(replacement);
});

it("marks a 4008 that came while the page was hidden, and an attach after it is shown reconnects and replays every attach", () => {
  const page = fakePage();
  const { client, socket } = liveClient([]);
  client.attach("w1:p2", 80, 24);
  page.hide();
  socket.closeEvent(OUTPUT_STALLED_CLOSE_CODE);
  expect(client.outputStopped).toBe(true);
  expect(client.stoppedWhileHidden).toBe(true);
  page.show();
  expect(FakeSocket.last).toBe(socket);
  client.attach("w1:p1", 100, 30);
  expect(client.outputStopped).toBe(false);
  expect(client.stoppedWhileHidden).toBe(false);
  const reconnected = FakeSocket.last;
  expect(reconnected).not.toBe(socket);
  reconnected.open();
  expect(reconnected.ofType("attach").map((frame) => frame.pane_id).sort()).toEqual(["w1:p1", "w1:p2"]);
});

it("counts a 4008 read just after the page is shown again as the hidden page's, once", () => {
  const page = fakePage();
  const { client, socket } = liveClient([], true);
  page.hide();
  page.show();
  jest.advanceTimersByTime(1_000);
  socket.closeEvent(OUTPUT_STALLED_CLOSE_CODE);
  expect(client.stoppedWhileHidden).toBe(true);
  client.attach("w1:p1", 100, 30);
  const reconnected = FakeSocket.last;
  reconnected.open();
  reconnected.closeEvent(OUTPUT_STALLED_CLOSE_CODE);
  expect(client.outputStopped).toBe(true);
  expect(client.stoppedWhileHidden).toBe(false);
});

it("keeps a 4008 while the page is in use final: no reconnect on its own, on wake or later", () => {
  const page = fakePage();
  const { client, socket } = liveClient([], true);
  page.hide();
  page.show();
  jest.advanceTimersByTime(60_000);
  socket.closeEvent(OUTPUT_STALLED_CLOSE_CODE);
  expect(client.outputStopped).toBe(true);
  expect(client.stoppedWhileHidden).toBe(false);
  client.wake();
  page.hide();
  page.show();
  jest.advanceTimersByTime(60_000);
  expect(FakeSocket.last).toBe(socket);
  expect(client.state).toBe("stopped");
});

it("counts a page that connected while hidden as put away until it is first shown", () => {
  const page = fakePage();
  page.hide();
  const { client, socket } = liveClient([]);
  page.show();
  socket.closeEvent(OUTPUT_STALLED_CLOSE_CODE);
  expect(client.stoppedWhileHidden).toBe(true);
});

it("ends the connection when the page is left, and connects again only when it is shown", () => {
  const { client, socket } = liveClient(["submit"], true);
  let disconnects = 0;
  client.onDisconnect(() => { disconnects++; });
  globalThis.dispatchEvent(new Event("pagehide"));
  expect(socket.readyState).toBe(3);
  expect(disconnects).toBe(1);
  expect(client.connected).toBe(false);
  expect(client.canInput("w1:p1")).toBe(false);
  socket.closeEvent(1001);
  jest.advanceTimersByTime(60_000);
  expect(FakeSocket.last).toBe(socket);
  globalThis.dispatchEvent(new Event("online"));
  client.connect();
  expect(FakeSocket.last).toBe(socket);
  globalThis.dispatchEvent(new Event("pageshow"));
  const next = FakeSocket.last;
  expect(next).not.toBe(socket);
  next.open();
  expect(client.connected).toBe(true);
});

function tracedClient(features: string[]) {
  useFakeTimers();
  const reports: ClientConnectionTrace[] = [];
  onCleanup(stubGlobals({
    document: { createElement() {}, visibilityState: "visible", addEventListener() {}, removeEventListener() {} },
    fetch: async (_url: string, init: RequestInit) => { reports.push(JSON.parse(init.body as string)); return new Response(null, { status: 204 }); },
  }));
  return { ...openSocket(features, { url: "ws://test/ws?machine_id=local" }), reports };
}

it("records the missed-heartbeat path and distinguishes a late old-socket close, without replaying input", async () => {
  const { client, socket, reports } = tracedClient(["ping", "submit"]);
  client.wake();
  jest.advanceTimersByTime(3000);
  expect(reports[0]!.events.map((event) => event.kind)).toContain("probe_retry");
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  jest.advanceTimersByTime(3000);
  const fresh = FakeSocket.last;
  expect(fresh).not.toBe(socket);
  fresh.open(); fresh.receive(snapshot(["ping", "submit"]));
  jest.advanceTimersByTime(10_000);
  socket.closeEvent(1005);
  expect(reports.at(-1)!.events.at(-1)).toMatchObject({ kind: "close", connection: 1, socket_state: 3, code: 1005 });
  expect(reports.at(-1)!.events.map((event) => event.kind)).toContain("probe_drop");
  expect(submissions(fresh)).toEqual([]);
});

it("records pagehide versus a send receipt interruption without retaining the message or resending it", async () => {
  const { client, socket, reports } = tracedClient(["submit"]);
  const frame = socket.nextSubmission();
  const pending = client.submit("private-pane", "private-message", "private-payload")!;
  await frame;
  (client as unknown as { onLeave(): void }).onLeave();
  expect(await pending).toMatchObject({ ok: false, code: "disconnected" });
  expect(reports[0]!.events.at(-1)).toMatchObject({ kind: "pagehide", pending: 1 });
  expect(reports[0]!.events.map((event) => event.kind)).toContain("submit_sent");
  expect(JSON.stringify(reports)).not.toContain("private-");
  (client as unknown as { onWake(event: Event): void }).onWake(new Event("pageshow"));
  const fresh = FakeSocket.last; fresh.open(); fresh.receive(snapshot(["submit"]));
  expect(submissions(fresh)).toEqual([]);
});

it("records a socket stuck closing without forcing a new connection or bypassing authority", () => {
  const { client, socket, reports } = tracedClient(["ping"]);
  socket.closing();
  jest.advanceTimersByTime(5000);
  expect(reports[0]!.events.at(-1)).toMatchObject({ kind: "closing_wait", socket_state: 2 });
  expect(FakeSocket.last).toBe(socket);
  expect(client.sendInput("w1:p1", "private-draft")).toBe(false);
});

it("records an unanswered submit deadline without its input or an automatic retry", async () => {
  const { client, socket, reports } = tracedClient(["submit"]);
  const frame = socket.nextSubmission();
  const result = client.submit("private-pane", "private-message", "private-payload")!;
  const sent = await frame;
  jest.advanceTimersByTime(90_000);
  expect(await result).toMatchObject({ ok: false, code: "timeout" });
  expect(reports[0]!.events.at(-1)).toMatchObject({ kind: "submit_timeout", request_id: sent.id });
  expect(JSON.stringify(reports)).not.toContain("private-");
  expect(submissions(socket)).toHaveLength(1);
});

it("records actual probe-blocked input once, not readiness polling or the text/chord", () => {
  const { client, socket, reports } = tracedClient(["ping", "input-ready"]);
  client.attach("w1:p1", 80, 24);
  socket.receive({ type: "input-ready", pane_id: "w1:p1", ready: true });
  expect(client.canInput("w1:p1")).toBe(true);
  client.wake();
  for (let i = 0; i < 100; i++) expect(client.canInput("w1:p1")).toBe(false);
  expect(reports).toHaveLength(0);
  expect(client.sendInput("w1:p1", "private-typed-text")).toBe(false);
  expect(client.sendKeys("w1:p1", ["private-chord"])).toBe(false);
  expect(reports).toHaveLength(1);
  expect(reports[0]!.events.at(-1)).toMatchObject({ kind: "probe_input_blocked", socket_state: 1 });
  expect(JSON.stringify(reports)).not.toContain("private-");
  expect(submissions(socket)).toEqual([]);
  socket.receive({ type: "pong", id: pings(socket).at(-1)!.id });
  expect(client.canInput("w1:p1")).toBe(true);
});

it("insert waits for matching acknowledgement", async () => {
  const { client, socket } = liveClient(["submit", "terminal-insert"]);
  const frame = socket.nextFrame("insert");
  const result = client.insert("w1:p1", "git status")!;
  let settled = false;
  void result.then(() => { settled = true; });
  const sent = await frame;
  expect(inputs(socket)).toEqual([{ type: "insert", id: sent.id, pane_id: "w1:p1", text: "git status" }]);
  socket.receive({ type: "insert-result", id: sent.id, pane_id: "w1:p2", ok: true });
  socket.receive({ type: "insert-result", id: sent.id + 1, pane_id: "w1:p1", ok: true });
  socket.receive({ type: "submit-result", id: sent.id, pane_id: "w1:p1", ok: true });
  await Promise.resolve();
  expect(settled).toBe(false);
  socket.receive({ type: "insert-result", id: sent.id, pane_id: "w1:p1", ok: true });
  expect(await result).toEqual({ ok: true });
  const refused = client.insert("w1:p1", "line one\rline two")!;
  const second = await socket.nextFrame("insert", (f) => f.text === "line one\rline two");
  socket.receive({ type: "insert-result", id: second.id, pane_id: "w1:p1", ok: false, code: "unsafe_multiline", message: "no paste mode" });
  expect(await refused).toEqual({ ok: false, code: "unsafe_multiline", message: "no paste mode" });
  expect(inputs(socket)).toHaveLength(2);
});

it("old bridge sends nothing", async () => {
  const { client, socket } = liveClient(["submit"]);
  expect(await client.insert("w1:p1", "git status")).toMatchObject({ ok: false, code: "unsupported" });
  expect(inputs(socket)).toEqual([]);
  expect(client.canInsert()).toBe(false);
});

it("disconnect never replays insert", async () => {
  const { client, socket } = liveClient(["submit", "terminal-insert"]);
  const frame = socket.nextFrame("insert");
  const result = client.insert("w1:p1", "rm -rf build")!;
  await frame;
  socket.disconnect();
  expect(await result).toMatchObject({ ok: false, code: "disconnected" });
  client.wake();
  const next = FakeSocket.last;
  expect(next).not.toBe(socket);
  next.open();
  next.receive(snapshot(["submit", "input-ready", "terminal-insert"]));
  next.receive({ type: "input-ready", pane_id: "w1:p1" });
  expect(inputs(next)).toEqual([]);
  expect(next.sent.map((sent) => sent.type)).toEqual(["role", "attach"]);
  next.receive({ type: "insert-result", id: 1, pane_id: "w1:p1", ok: true });
  expect(inputs(next)).toEqual([]);
  next.disconnect();
  expect(client.insert("w1:p1", "again")).toBeNull();
});

it("an insert waiting on a probe is dropped when the pane's input changed meanwhile", async () => {
  const { client, socket } = liveClient(["submit", "terminal-insert", "ping"]);
  client.wake();
  const result = client.insert("w1:p1", "rm -rf build")!;
  socket.receive({ type: "input-ready", pane_id: "w1:p1", ready: false });
  socket.receive({ type: "input-ready", pane_id: "w1:p1" });
  socket.receive({ type: "pong", id: pings(socket).at(-1)!.id });
  expect(await result).toMatchObject({ ok: false, code: "input_not_ready" });
  expect(socket.ofType("insert")).toEqual([]);
});

it("an input lease changes with every readiness or role of the pane's connection, even one that came back", () => {
  const { client, socket } = liveClient(["submit", "terminal-insert"]);
  const first = client.inputLease("w1:p1");
  socket.receive({ type: "pty-data", pane_id: "w1:p1", data: "$ " });
  socket.receive({ type: "input-ready", pane_id: "w1:p2" });
  expect(client.inputLease("w1:p1")).toBe(first);
  socket.receive({ type: "input-ready", pane_id: "w1:p1", ready: false });
  socket.receive({ type: "input-ready", pane_id: "w1:p1" });
  const cycled = client.inputLease("w1:p1");
  expect(cycled).not.toBe(first);
  socket.receive({ type: "error", code: "attach_held", message: "held", pane_id: "w1:p1" });
  socket.receive({ type: "input-ready", pane_id: "w1:p1" });
  const released = client.inputLease("w1:p1");
  expect(released).not.toBe(cycled);
  socket.receive({ type: "role-ack", mode: "observe" });
  socket.receive({ type: "role-ack", mode: "interact" });
  expect(client.inputLease("w1:p1")).not.toBe(released);
});

it("an observing connection and a liveness probe never carry an insert", async () => {
  const { client, socket } = liveClient(["submit", "terminal-insert", "ping"]);
  client.setMode("observe");
  socket.receive({ type: "role-ack", mode: "observe" });
  expect(client.insert("w1:p1", "text")).toBeNull();
  client.setMode("interact");
  socket.receive({ type: "role-ack", mode: "interact" });
  client.wake();
  const result = client.insert("w1:p1", "text")!;
  await Promise.resolve();
  expect(inputs(socket)).toEqual([]);
  socket.receive({ type: "pong", id: pings(socket).at(-1)!.id });
  const sent = await socket.nextFrame("insert");
  socket.receive({ type: "insert-result", id: sent.id, pane_id: "w1:p1", ok: true });
  expect(await result).toEqual({ ok: true });
});

// #511: a message for an agent alone goes only to a bridge that refuses it where no agent runs
it("refuses an agent-only message on a bridge without agent-only, and names it where the bridge has it", async () => {
  for (const features of [["submit"], ["submit", "agent-only"]]) {
    const { client, socket } = openSocket(features);
    const dispatched: number[] = [];
    const onSent = () => { dispatched.push(submissions(socket).length); };
    if (!features.includes("agent-only")) {
      expect(await client.submit("w1:p1", "> q\nc", "> q\rc", false, "immediate", undefined, false, undefined, undefined, true, false, undefined, onSent))
        .toMatchObject({ ok: false, code: "agent_only_unsupported" });
      expect(submissions(socket)).toEqual([]);
      expect(dispatched).toEqual([]);
    } else {
      const next = socket.nextSubmission();
      void client.submit("w1:p1", "> q\nc", "> q\rc", false, "immediate", undefined, false, undefined, undefined, true, false, undefined, onSent);
      expect(await next).toMatchObject({ type: "submit", agent_only: true });
      expect(dispatched).toEqual([1]);
    }
  }
});

it("runs on a transport's socket where the page has no global WebSocket", () => {
  setTransport({ ...nativeTransport, kind: "relay", openSocket: (url) => new FakeSocket(url) as unknown as WebSocketLike });
  onCleanup(() => setTransport(nativeTransport));
  globals.WebSocket = undefined;
  onCleanup(() => { globals.WebSocket = FakeSocket; });
  const client = newClient();
  client.connect();
  const socket = FakeSocket.last;
  expect(client.connected).toBe(false);
  socket.open();
  client.wake();
  expect(client.connected).toBe(true);
});

it("reopens the app stream as soon as the relay carrier is back, not when its backoff runs out", () => {
  const routeListeners = new Set<() => void>();
  const relay = {
    ...nativeTransport, kind: "relay" as const, route: undefined as "relay" | "direct" | undefined,
    openSocket: (url: string) => new FakeSocket(url) as unknown as WebSocketLike,
    onRouteChange: (listener: () => void) => { routeListeners.add(listener); return () => { routeListeners.delete(listener); }; },
  };
  const routeChanged = (route: "relay" | "direct" | undefined): void => { relay.route = route; for (const listener of [...routeListeners]) listener(); };
  setTransport(relay);
  onCleanup(() => setTransport(nativeTransport));
  const client = newClient();
  relay.route = "relay";
  client.connect();
  const first = FakeSocket.last;
  first.open();
  routeChanged(undefined);
  first.disconnect();
  expect(FakeSocket.last).toBe(first);
  routeChanged("relay");
  const second = FakeSocket.last;
  expect(second).not.toBe(first);
  second.open();
  routeChanged("direct");
  expect(FakeSocket.last).toBe(second);
  client.close();
  expect(routeListeners.size).toBe(0);
});

it("forgets machine event capability on disconnect before a replacement subscriber can observe it", () => {
  const { client, socket } = openSocket();
  socket.receive({ type: "features", features: ["machine-events"], connection: "c" });
  expect(client.machineEventsAvailable).toBe(true);
  client.setMachineEvents(true);
  expect(socket.ofType("machine-events")).toEqual([{ type: "machine-events", enabled: true, compact_agents: true }]);
  socket.disconnect();
  expect(client.machineEventsAvailable).toBeNull();
});

it("backoffDelay keeps main's steps up to 2s whatever the draw, and jitters from the 4s step on", () => {
  const random = jest.spyOn(Math, "random");
  onCleanup(() => random.mockRestore());
  for (const draw of [0, TOP_DRAW]) {
    random.mockReturnValue(draw);
    expect([0, 1, 2, 3].map(backoffDelay)).toEqual([250, 500, 1000, 2000]);
  }
  for (const [retries, step] of [[4, 4000], [5, 5000], [30, 5000]] as const) {
    random.mockReturnValueOnce(0).mockReturnValueOnce(TOP_DRAW);
    expect(backoffDelay(retries)).toBe(step / 2);
    const top = backoffDelay(retries);
    expect(top).toBeGreaterThan(step * 1.499);
    expect(top).toBeLessThanOrEqual(step * 1.5);
  }
});

it("G5: offers the account to open every PC only on a PC that lists account-opens-all/1, from its snapshot or a trusted frame", () => {
  const { client, socket } = openSocket();
  socket.receive({ type: "features", features: ["submit", "account-opens-all/1"], connection: "c1" });
  expect(client.accountOpensAll()).toBe(false);
  socket.receive(snapshot(["submit"]));
  expect(client.accountOpensAll()).toBe(false);
  socket.receive(snapshot(["submit", "account-opens-all/1"]));
  expect(client.accountOpensAll()).toBe(true);
  socket.disconnect();
  expect(client.accountOpensAll()).toBe(false);
});

it("T57: a PC's notice replay reaches listeners, and seen or answer frames go only to a PC that lists account-opens-all/1", () => {
  const client = newClient();
  const heard: string[] = [];
  client.on((message) => { if (message.type === "device-notice-replay" || message.type === "device-notice") heard.push(message.type); });
  client.connect();
  const socket = FakeSocket.last;
  socket.open();
  socket.receive(snapshot(["submit"]));
  expect(client.sendNotice({ type: "notice-seen", seq: 4 })).toBe(false);
  socket.receive(snapshot(["submit", "account-opens-all/1"]));
  socket.receive({ type: "device-notice-replay", replay: { notices: [], cut: 0 } });
  expect(heard).toEqual(["device-notice-replay"]);
  expect(client.sendNotice({ type: "notice-seen", seq: 4 })).toBe(true);
  expect(client.sendNotice({ type: "notice-answer", id: "c".repeat(32), answer: "its_me" })).toBe(true);
  expect(socket.sent.filter((frame) => frame.type.startsWith("notice-"))).toEqual([
    { type: "notice-seen", seq: 4 }, { type: "notice-answer", id: "c".repeat(32), answer: "its_me" },
  ]);
});
