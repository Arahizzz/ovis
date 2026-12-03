// The queue's turn gate (#4118): once the queue has typed a message and its Enter, it types no further message of the
// pane until statuses that came after that Enter have shown the turn to start and to finish.
import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Server, ServerWebSocket } from "bun";
import { CodexServers, onServedStatus, servedStatus } from "../approvals/codex.ts";
import { ApprovalHub } from "../approvals/hub.ts";
import type { StatusCollectorDeps } from "../collector.ts";
import * as gjc from "../gjc-status.ts";
import * as herdr from "../herdr/client.ts";
import type { HerdrPane } from "../../shared/protocol.ts";
import { PendingInputs } from "../pending-input.ts";
import * as processStart from "../process-start.ts";
import { tempTracker } from "../server-test-helpers.ts";
import { connectionData } from "./connections.ts";
import { createPendingDelivery } from "./pending.ts";
import { useAgentToolHub } from "../agent-tools/launch.ts";
import type { AgentToolHub } from "../agent-tools/hub.ts";
import { claude, handlers, hub, originalCollector, root } from "./status.fake.ts";

afterEach(() => { mock.restore(); });

type Row = { id: string; state: string; text: string; error?: { code: string } };
type Callbacks = Parameters<StatusCollectorDeps["subscribe"]>[1];
const steeringPanel = (entry: string) => `• Working (2s • esc to interrupt)\n• Messages to be submitted after next tool call (press esc to interrupt and send immediately)\n  ↳ ${entry}\n› Ask Codex to do anything\n  gpt-6.1 default · /workspace\n`;
const PANE = "w1:p1";
const shownPane = (status: string, agent: string | null = "pi", id = PANE) =>
  ({ pane_id: id, workspace_id: "w1", tab_id: "w1:t1", agent, agent_status: status, cwd: root }) as HerdrPane;
const COLLECTOR_TIMING = { reconnectMinMs: 5, reconnectMaxMs: 40, backstopMs: 60_000, debounceMs: 5, snapshotRetryMs: 5, replaySettleMs: 5 };

function pane(argv: string[] = ["codex"], options: Record<string, unknown> = {}, cfg: { agent?: string; status?: string; onSendText?: (text: string) => void } = {}) {
  const agent = cfg.agent ?? "codex";
  const typed: string[] = [];
  const now = { status: cfg.status ?? "working", screen: "" };
  const on: { keys?: (keys: string[]) => void; read?: (count: number) => void; frame?: () => void; submit?: () => { over: Promise<boolean> } } = {};
  let reads = 0;
  spyOn(processStart, "processStartedAtAsync").mockImplementation(async () => 1000);
  spyOn(herdr, "paneProcessInfo").mockImplementation(async () => ({ pane_id: "p", shell_pid: 41000, foreground_processes: [{ pid: 41001, name: agent, argv }] }) as Awaited<ReturnType<typeof herdr.paneProcessInfo>>);
  spyOn(herdr, "paneRead").mockImplementation(async () => { on.read?.(++reads); return { text: now.screen } as Awaited<ReturnType<typeof herdr.paneRead>>; });
  const refused = (guard?: () => boolean) => { if (guard && !guard()) throw new herdr.HerdrError("cancelled", "the write was withheld"); };
  spyOn(herdr, "paneSendText").mockImplementation(async (_pane, text, _socket, guard) => { refused(guard); typed.push(text.replace("\u001b[200~", "paste:").replace("\u001b[201~", "")); cfg.onSendText?.(text); });
  spyOn(herdr, "paneSendKeys").mockImplementation(async (_pane, keys, _socket, guard) => { refused(guard); typed.push(keys.join(",")); on.keys?.(keys); });
  const frames: { type: string; id?: number; removed?: unknown[] }[] = [];
  const page = { data: connectionData({ deviceId: undefined, readOnly: false }), getBufferedAmount: () => 0, send: (value: string) => { frames.push(JSON.parse(value)); queueMicrotask(() => on.frame?.()); return 1; } };
  let tail: Promise<unknown> = Promise.resolve();
  const serialize = <T,>(_pane: string, run: () => T | Promise<T>): Promise<T> => { const next = tail.catch(() => {}).then(run); tail = next; return next; };
  const delivery = createPendingDelivery({
    options: { submitDelayMs: 0, ...options }, clients: new Set<unknown>([page]), attachments: new Map(), serialize, lastTyped: new Map(),
    sight: () => ({ facts: () => ({ attached: true, origin: true, sameAttachment: true, samePty: true, sameClaim: true, claimed: true, member: true, ready: true, held: false, currentHeld: false, mirror: false, cols: 80 }), write: () => {} }),
    submitText: async () => { typed.push("immediate"); return on.submit?.(); }, authorizeSocket: () => {},
    clientSnapshot: async () => ({ panes: [{ pane_id: "p", terminal_id: "p", workspace_id: "w", tab_id: "t", agent, agent_status: now.status, focused: false, revision: 0 }] }),
    omo: { sessionOf: () => null }, SUBMIT_DEADLINE_MS: 45_000, SUBMIT_DELAY_MS: 0, TYPED_SETTLE_MS: 0,
  } as unknown as Parameters<typeof createPendingDelivery>[0]);
  const settled = async () => {
    for (let turn = 0; turn < 20; turn++) {
      for (let before: unknown; before !== tail;) { before = tail; await tail.catch(() => {}); }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  };
  page.data.attached.set("p", { keepSize: false });
  const event = (status: "working" | "idle") => { delivery.pending.status("p", status); delivery.drainPending("p"); };
  let id = 0;
  const submit = async (text: string, mode?: "queue" | "hold") => {
    const reqId = ++id;
    await delivery.pendingFrames.submit(page as never, { type: "submit", id: reqId, pane_id: "p", text, payload: text, ...(mode ? { delivery: mode } : {}) } as never);
    return reqId;
  };
  const queue = async (...texts: string[]) => { let last = 0; for (const text of texts) last = await submit(text, "queue"); return last; };
  const rows = () => (delivery.pending.list(page as never, "p") as Row[]).map((r) => `${r.text} ${r.state}`);
  const sendNow = async (text: string) => {
    const row = (delivery.pending.list(page as never, "p") as Row[]).find((c) => c.text === text);
    if (!row) throw new Error(`no row ${text}`);
    await delivery.pendingFrames["pending-action"](page as never, { type: "pending-action", id: ++id, pane_id: "p", pending_id: row.id, action: "steer" } as never);
  };
  const turnSeen = async () => { on.keys = undefined; now.status = "working"; event("working"); now.status = "idle"; event("idle"); await settled(); };
  const steerInterrupt = (entry: string) => { on.keys = (k) => { if (k.includes("Enter")) now.screen = steeringPanel(entry); if (k.includes("Escape")) now.screen = ""; }; };
  return { delivery, typed, now, on, settled, event, queue, hold: (t: string) => submit(t, "hold"), send: (t: string) => submit(t), rows, sendNow, turnSeen, steerInterrupt, frames, page };
}

function clockQueue(agent = "codex", paneId = "p", timeout = 10, startClock = 0) {
  const clock = { now: startClock };
  const pending = new PendingInputs<string, null>(() => {}, () => clock.now, timeout);
  const identity = { agent, terminalId: paneId, session: null };
  let seq = 0;
  const enq = (text: string) => pending.enqueue("a", paneId, ++seq, text, null, identity);
  const commit = (row: ReturnType<typeof enq>, queued = true, joined = false, restart = false, readMark?: number) => {
    expect(pending.claim(row, queued)).toBe(true);
    pending.committing(row, joined, restart, readMark);
    pending.settle(row);
  };
  return { clock, pending, enq, commit };
}

describe("the queue's turn gate (#4118)", () => {
  it("A: types nothing behind a Send now whose Enter landed as the turn ended, until that Enter's own turn is seen", async () => {
    const d = pane();
    d.event("working"); await d.queue("X", "Y");
    d.on.keys = (k) => { if (k.includes("Enter") && d.typed.filter((x) => x === "Enter").length === 1) { d.now.status = "idle"; d.event("idle"); } };
    await d.sendNow("X"); await d.settled();
    expect([d.typed, d.rows()]).toEqual([["paste:X", "Enter"], ["X uncertain", "Y queued"]]);
    await d.turnSeen();
    expect(d.typed).toEqual(["paste:X", "Enter", "paste:Y", "Enter"]);
  });

  it("A': a ready told just before a Send now's Enter makes that Enter a turn of its own, which a later submit's idle reading does not end", async () => {
    const d = pane();
    d.event("working"); await d.queue("X", "Y");
    d.on.read = (n) => { if (n === 6) { d.now.status = "idle"; d.delivery.pending.status("p", "idle"); } };
    await d.sendNow("X"); await d.settled();
    expect([d.typed, d.delivery.pending.current("p")]).toEqual([["paste:X", "Enter"], "idle"]);
    await d.queue("Z"); await d.settled();
    expect([d.typed, d.rows()]).toEqual([["paste:X", "Enter"], ["X uncertain", "Y queued", "Z queued"]]);
    await d.turnSeen();
    expect(d.typed).toEqual(["paste:X", "Enter", "paste:Y", "Enter"]);
    await d.turnSeen();
    expect([d.typed, d.rows()]).toEqual([["paste:X", "Enter", "paste:Y", "Enter", "paste:Z", "Enter"], ["X uncertain"]]);
  });

  it("B (open, #4118): status events that a snapshot overtook still pass for the turn the queue's Enter started", async () => {
    const d = pane();
    await d.queue("X");
    d.now.status = "idle";
    d.on.keys = (k) => { if (k.includes("Enter") && d.typed.filter((x) => x === "Enter").length === 1) { d.event("working"); d.event("idle"); } };
    await d.queue("Y"); await d.settled();
    expect(d.typed).toEqual(["paste:X", "Enter", "paste:Y", "Enter"]);
  });

  it.each([true, false])("C: Codex restart interruption idle (secondSendNow=%s)", async (second) => {
    const d = pane();
    d.event("working"); await d.queue(...(second ? ["X", "Y", "Z"] : ["X", "Y"]));
    d.steerInterrupt("X");
    await d.sendNow("X"); await d.settled();
    expect(d.typed).toEqual(["paste:X", "Enter", "Escape"]);
    if (second) {
      d.on.keys = (k) => { if (k.includes("Enter")) { d.now.status = "idle"; d.event("idle"); } };
      await d.sendNow("Y"); await d.settled();
      expect([d.typed, d.rows()]).toEqual([["paste:X", "Enter", "Escape", "paste:Y", "Enter"], ["X uncertain", "Y uncertain", "Z queued"]]);
      await d.turnSeen();
      expect(d.typed).toEqual(["paste:X", "Enter", "Escape", "paste:Y", "Enter", "paste:Z", "Enter"]);
    } else {
      d.now.status = "idle"; d.event("idle"); await d.settled();
      expect([d.typed, d.rows()]).toEqual([["paste:X", "Enter", "Escape"], ["X uncertain", "Y queued"]]);
    }
  });

  it.each([
    ["E: behind the queue's Enter after a turn ends", true],
    ["E': behind one the queue typed at once on a pane at rest", false],
  ] as const)("%s waits behind that Enter's turn", async (_name, startedWorking) => {
    const d = pane();
    if (startedWorking) { d.event("working"); await d.queue("X"); }
    d.now.status = "idle"; d.event("idle");
    if (!startedWorking) await d.queue("X");
    await d.settled();
    expect(d.typed).toEqual(["paste:X", "Enter"]);
    await d.queue("Y"); await d.settled();
    expect([d.typed, d.rows()]).toEqual([["paste:X", "Enter"], ["Y queued"]]);
    await d.turnSeen();
    expect(d.typed).toEqual(["paste:X", "Enter", "paste:Y", "Enter"]);
  });

  it("D: a reconcile's older idle snapshot, told after the working event of the turn just started, does not end that turn's wait", async () => {
    const { pending, enq, commit } = clockQueue("pi", PANE);
    const h = hub(undefined, pending);
    const subs: { types: string[]; callbacks: Callbacks }[] = [];
    let panes = [shownPane("working")], held: Promise<void> | null = null, released = false;
    const asked = Promise.withResolvers<void>(), reconciled = Promise.withResolvers<void>();
    const collector = originalCollector({ ...handlers, onReconciled: (read: readonly HerdrPane[]) => { handlers.onReconciled(read); if (released) reconciled.resolve(); } } as never, {
      ...COLLECTOR_TIMING,
      subscribe: (s, callbacks) => { subs.push({ types: s.map((x) => x.type), callbacks }); queueMicrotask(() => callbacks.onStarted?.()); return { close() {} }; },
      snapshot: async () => { const read = { panes: structuredClone(panes) }; if (held) { asked.resolve(); await held; } return read as never; },
    });
    const emit = (status: string) => subs.filter((s) => s.types.includes("pane.agent_status_changed")).at(-1)?.callbacks.onEvent({ event: "pane.agent_status_changed", data: { pane_id: PANE, agent_status: status, agent: "pi" } });
    try {
      h.herdrSays(shownPane("working")); await collector.ready; emit("working");
      const x = enq("X"), y = enq("Y");
      panes = [shownPane("idle")]; h.herdrSays(shownPane("idle")); emit("idle");
      expect(pending.next(PANE)).toBe(x); commit(x);
      const release = Promise.withResolvers<void>(); held = release.promise;
      collector.refresh(); await asked.promise;
      emit("working"); held = null; released = true; release.resolve(); await reconciled.promise;
      expect(pending.next(PANE)).toBeNull();
      emit("idle"); expect(pending.next(PANE)).toBe(y);
    } finally { collector.stop(); }
  });

  it("handles reconcile baselines, running turns, open case B, and Codex restart timeouts/marks", () => {
    // keeps the queue behind a running turn when a reconcile reads it however long it runs
    const c1 = clockQueue();
    c1.pending.status("p", "working"); const x1 = c1.enq("X"), y1 = c1.enq("Y");
    c1.pending.status("p", "idle"); c1.commit(x1); c1.pending.status("p", "working");
    c1.clock.now = 5; c1.pending.baseline("p", "working", 5); c1.clock.now = 60;
    expect([c1.pending.expire(), y1.message.state]).toEqual([[], "queued"]);
    c1.pending.status("p", "idle"); expect(c1.pending.next("p")).toBe(y1);

    // B (open, #4118): older events a reconcile's ready duplicates still pass for the turn before it
    const c2 = clockQueue();
    const x2 = c2.enq("X"); c2.enq("Y");
    c2.pending.observe("p", "working", c2.pending.mark("p")); c2.pending.observe("p", "idle", c2.pending.mark("p"));
    c2.commit(x2); c2.clock.now = 1; c2.pending.baseline("p", "idle", 1);
    c2.pending.status("p", "working"); c2.pending.status("p", "idle");
    expect(c2.pending.next("p")?.message.text).toBe("Y");

    // gives a Send now over a Codex restart whose start timeout passed a start timeout of its own
    const c3 = clockQueue();
    c3.pending.status("p", "working"); const x3 = c3.enq("X"), y3 = c3.enq("Y");
    expect(c3.pending.claim(x3, false)).toBe(true); c3.pending.committing(x3, true, true);
    c3.clock.now = 10; expect(c3.pending.expire()).toEqual([]); c3.pending.settle(x3);
    c3.commit(y3, false); expect(c3.pending.expire()).toEqual([]); c3.enq("Z");
    c3.pending.status("p", "idle"); expect(c3.pending.next("p")).toBeNull();

    // takes a Send now's read at work made before a Codex restart's ready as the turn Escape ended
    const c4 = clockQueue();
    c4.pending.status("p", "working"); const x4 = c4.enq("X"), y4 = c4.enq("Y"); c4.enq("Z");
    c4.commit(x4, false, true, true);
    expect(c4.pending.claim(y4, false)).toBe(true);
    const readMark = c4.pending.mark("p");
    c4.pending.status("p", "idle"); c4.pending.committing(y4, true, false, readMark); c4.pending.settle(y4);
    c4.clock.now = 11; c4.pending.status("p", "idle"); expect(c4.pending.next("p")).toBeNull();

    // reconcile's ready asked after Enter but before later reading of turn is no end of turn
    const c5 = clockQueue();
    c5.pending.status("p", "idle"); const x5 = c5.enq("X"); c5.enq("Y"); c5.commit(x5);
    c5.clock.now = 2; c5.pending.observe("p", "working", c5.pending.mark("p")); c5.pending.baseline("p", "idle", 1);
    expect(c5.pending.next("p")).toBeNull();

    // status events after a first baseline asked before a submit's read open the queue at turn end
    const c6 = clockQueue("claude");
    c6.clock.now = 2; c6.pending.observe("p", "working", c6.pending.mark("p"));
    const x6 = c6.enq("X"), y6 = c6.enq("Y");
    c6.pending.baseline("p", "working", 1); c6.pending.status("p", "idle");
    expect(c6.pending.next("p")).toBe(x6); c6.commit(x6);
    c6.pending.status("p", "working"); c6.pending.status("p", "idle"); expect(c6.pending.next("p")).toBe(y6);

    // leaves pane status alone for a baseline asked before a reading already taken
    const c7 = clockQueue();
    c7.pending.status("p", "idle"); c7.clock.now = 2;
    c7.pending.observe("p", "working", c7.pending.mark("p")); c7.pending.baseline("p", "idle", 1);
    expect(c7.pending.current("p")).toBe("working");

    // ends a Send now's wait without holding queue when no turn of its own starts after ready behind it
    const c8 = clockQueue();
    c8.pending.status("p", "working"); const x8 = c8.enq("X"), y8 = c8.enq("Y");
    expect(c8.pending.claim(x8, false)).toBe(true); c8.pending.committing(x8, true);
    c8.pending.status("p", "idle"); c8.pending.settle(x8); expect(c8.pending.next("p")).toBeNull();
    c8.clock.now = 10; expect([c8.pending.expire(), c8.pending.next("p"), y8.message.state]).toEqual([["p"], y8, "queued"]);
  });

  it.each([
    ["at rest after Escape as that restart's ready, so the turn after it ends the wait", false],
    ["at work after that ready as the restarted turn it joins, and waits for that turn's end", true],
  ] as const)("takes a Send now's read %s", (_desc, afterIdle) => {
    const { clock, pending, enq, commit } = clockQueue();
    pending.status("p", "working");
    const x = enq("X"), y = enq("Y"), z = enq("Z");
    commit(x, false, true, true);
    if (afterIdle) { pending.status("p", "idle"); commit(y, false, true, false, pending.mark("p")); }
    else { commit(y, false); pending.status("p", "working"); }
    clock.now = 10;
    expect([pending.expire(), z.message.state]).toEqual([[], "queued"]);
    if (afterIdle) pending.status("p", "working");
    pending.status("p", "idle");
    expect(pending.next("p")).toBe(z);
  });
});

it.each(["resync", "replay"] as const)("a %s takes a snapshot/status asked for before the Enter as no start of its turn (#4118)", async (mode) => {
  const { clock, pending, enq, commit } = clockQueue("pi", PANE, 10, Date.now());
  const first = enq("X"); enq("Y");
  const status = hub(undefined, pending);
  let panes = [shownPane("idle")], held: Promise<void> | undefined, statusCallbacks: Callbacks | undefined, subscriptions = 0;
  const asked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), done = Promise.withResolvers<void>();
  const replayed: string[] = [];
  const collector = originalCollector({
    ...handlers,
    ...(mode === "resync"
      ? { onResync: (read: readonly HerdrPane[], newer: ReadonlySet<string>, askedAt: number) => { handlers.onResync(read, newer, askedAt); done.resolve(); } }
      : { onStatus: (...args: Parameters<typeof handlers.onStatus>) => { handlers.onStatus(...args); if (args[3]) replayed.push(`${args[0]}:${args[1]}`); } }),
  } as never, {
    ...COLLECTOR_TIMING, debounceMs: mode === "resync" ? 5 : 1, replaySettleMs: mode === "resync" ? 5 : 1,
    subscribe: (subs, callbacks) => {
      if (subs.some((sub) => sub.type === "pane.agent_status_changed")) {
        statusCallbacks = callbacks;
        const n = ++subscriptions;
        if (mode === "resync") { if (n === 2) { panes = [shownPane("working")]; held = release.promise; } queueMicrotask(() => callbacks.onStarted?.()); }
        else if (n === 1) queueMicrotask(() => callbacks.onStarted?.());
        else done.resolve();
      } else if (mode === "replay") queueMicrotask(() => callbacks.onStarted?.());
      return { close() {} };
    },
    snapshot: async () => { const read = { panes: structuredClone(panes) }; if (held) { asked.resolve(); await held; } return read; },
  });
  try {
    status.herdrSays(shownPane("idle")); await collector.ready;
    if (mode === "resync") statusCallbacks!.onClose?.();
    else { panes = [shownPane("working"), shownPane("idle", "pi", "w1:p2")]; held = release.promise; collector.refresh(); }
    await asked.promise;
    if (mode === "resync") expect(subscriptions).toBe(2);
    clock.now = Date.now() + 1;
    if (mode === "resync") panes = [shownPane("idle")];
    expect(pending.next(PANE)).toBe(first); commit(first);
    held = undefined; release.resolve(); await done.promise;
    if (mode === "replay") {
      expect([replayed, pending.next(PANE)]).toEqual([[`${PANE}:working`], null]);
      panes = [shownPane("idle"), panes[1]!]; statusCallbacks!.onStarted?.();
    }
    expect(pending.next(PANE)).toBeNull();
    statusCallbacks!.onEvent({ event: "pane.agent_status_changed", data: { pane_id: PANE, agent: "pi", agent_status: "idle" } });
    expect(pending.next(PANE)).toBeNull();
  } finally { release.resolve(); collector.stop(); }
});

describe("a snapshot told twice", () => {
  it.each(["replay", "resync"] as const)("takes a Codex finish told by the collector's %s", async (kind) => {
    const done = Promise.withResolvers<void>();
    const pending = new PendingInputs<string, null>(() => {});
    const h = hub(undefined, pending);
    const subscribed = [Promise.withResolvers<Callbacks>(), Promise.withResolvers<Callbacks>()] as const;
    let count = 0;
    const read = { panes: [shownPane("working", "codex")] };
    const collector = originalCollector({ ...handlers,
      onResync: (...args: Parameters<typeof handlers.onResync>) => { handlers.onResync(...args); if (kind === "resync") done.resolve(); },
      onStatus: (...args: Parameters<typeof handlers.onStatus>) => { handlers.onStatus(...args); if (args[3] && kind === "replay") done.resolve(); },
    } as never, {
      ...COLLECTOR_TIMING,
      subscribe: (types, callbacks) => {
        if (types.some((s) => s.type === "pane.agent_status_changed")) subscribed[count++]?.resolve(callbacks);
        else queueMicrotask(() => callbacks.onStarted?.());
        return { close() {} };
      },
      snapshot: async () => structuredClone(read) as never,
    });
    h.herdrSays(read.panes[0]);
    try {
      const first = await subscribed[0].promise; first.onStarted?.(); await collector.ready;
      first.onEvent({ event: "pane.agent_status_changed", data: { pane_id: PANE, agent_status: "working", agent: "codex" } });
      const x = pending.enqueue("a", PANE, 1, "X", null, { agent: "codex", terminalId: PANE, session: null });
      expect(pending.next(PANE)).toBeNull();
      if (kind === "replay") {
        read.panes = [shownPane("working", "codex"), shownPane("idle", "codex", "w1:p2")]; collector.refresh();
        const second = await subscribed[1].promise;
        read.panes = [shownPane("unknown", "codex"), shownPane("idle", "codex", "w1:p2")]; second.onStarted?.();
      } else {
        read.panes = [shownPane("unknown", "codex")]; first.onClose?.(); (await subscribed[1].promise).onStarted?.();
      }
      await done.promise;
      expect(pending.next(PANE)).toBe(x);
    } finally { collector.stop(); }
  });
});

it("keeps a resting GJC pane's queue ready through a reconcile that reads its provider child at work", async () => {
  const pending = new PendingInputs<string, null>(() => {});
  const h = hub(undefined, pending);
  const gjcPane = { ...claude, agent: "gjc", agent_status: "working", agent_session: null, focused: false, revision: 0, terminal_id: "test" } as unknown as HerdrPane;
  const msg = (role: string, stopReason?: string) => JSON.stringify({ type: "message", id: "x", parentId: null, timestamp: "2026-10-02T00:00:10.000Z", message: { role, content: [{ type: "text", text: "" }], ...(stopReason ? { stopReason } : {}) } });
  const path = join(root, "gjc-rest.jsonl");
  writeFileSync(path, `${msg("user")}\n`);
  spyOn(gjc, "gjcPanes").mockResolvedValue(new Map([[gjcPane.pane_id, { path, startedAt: null }]]));
  h.herdrSays(gjcPane);
  try {
    await h.status.gjc.refresh([gjcPane]);
    writeFileSync(path, `${msg("user")}\n${msg("assistant", "stop")}\n`);
    await h.status.gjc.poll();
    const x = pending.enqueue("a", gjcPane.pane_id, 1, "X", null, { agent: "gjc", terminalId: gjcPane.pane_id, session: null });
    expect(pending.next(gjcPane.pane_id)).toBe(x);
    (handlers.onBaseline as (p: readonly HerdrPane[], n: ReadonlySet<string>, at: number) => void)([gjcPane], new Set(), Date.now() + 1);
    expect(pending.next(gjcPane.pane_id)).toBe(x);
  } finally { h.status.gjc.stop(); }
});

describe("a collector snapshot is judged by when it was asked", () => {
  it.each([["after it", 3], ["in the same millisecond", 2]] as const)("takes no second pass of a snapshot over a reading taken %s", (_when, readAt) => {
    const { clock, pending, enq } = clockQueue();
    const x = enq("X"); enq("Y");
    pending.status("p", "idle"); expect(pending.claim(x, true)).toBe(true);
    clock.now = 1; pending.committing(x); pending.settle(x);
    clock.now = 2; pending.baseline("p", "idle", 2);
    clock.now = readAt; pending.observe("p", "working", pending.mark("p")); pending.baseline("p", "idle", 2);
    expect(pending.next("p")).toBeNull();
  });

  it("leaves a read under way alone on older refused snapshot, and judges Send now joined window by ask time", () => {
    const c1 = clockQueue(), x1 = c1.enq("X"), y1 = c1.enq("Y");
    c1.pending.status("p", "idle"); expect(c1.pending.claim(x1, true)).toBe(true);
    c1.clock.now = 1; c1.pending.committing(x1); c1.pending.settle(x1);
    c1.clock.now = 3; c1.pending.status("p", "working");
    const mark = c1.pending.mark("p");
    c1.pending.baseline("p", "idle", 2); c1.clock.now = 4; c1.pending.observe("p", "idle", mark);
    expect(c1.pending.next("p")).toBe(y1);

    const c2 = clockQueue(), x2 = c2.enq("X"); c2.enq("Y");
    c2.pending.status("p", "working"); c2.commit(x2, false, true);
    c2.clock.now = 11; c2.pending.baseline("p", "idle", 5);
    expect(c2.pending.next("p")).toBeNull();
  });
});

it("takes no tracker's remembered working from a reconcile that reads no status as the start of the queue's turn", () => {
  const { pending, enq, commit } = clockQueue("codex", PANE);
  hub(undefined, pending);
  const onBaseline = handlers.onBaseline as (p: readonly HerdrPane[], n: ReadonlySet<string>, at: number) => void;
  const now = Date.now();
  handlers.onStatus(PANE, "working", "codex");
  const x = enq("X"); enq("Y");
  onBaseline([shownPane("idle", "codex")], new Set(), now + 1000);
  expect(pending.next(PANE)).toBe(x); commit(x);
  onBaseline([shownPane("unknown", "codex")], new Set(), now + 2000);
  onBaseline([shownPane("idle", "codex")], new Set(), now + 3000);
  expect(pending.next(PANE)).toBeNull();
});

it("keeps a Codex restart's wait when a second Send now steers through Codex's app server after the interruption's idle", async () => {
  let useServer = false;
  const d: ReturnType<typeof pane> = pane(["codex", "--remote", "unix:///tmp/codex.sock"], {
    pendingStartTimeoutMs: 0,
    codexServers: {
      steerTarget: () => !useServer ? null : {
        threadId: "th-1",
        send: async (_i: string, _c: string, checkPane: () => Promise<void>, writing: () => void) => {
          await checkPane(); d.now.status = "idle"; d.delivery.pending.status("p", "idle"); writing(); d.typed.push("rpc:Y"); return "accepted";
        },
      },
    },
  });
  d.delivery.pending.status("p", "working"); await d.queue("X", "Y", "Z"); d.steerInterrupt("X");
  await d.sendNow("X"); await d.settled();
  expect(d.typed).toEqual(["paste:X", "Enter", "Escape"]);
  useServer = true; await d.sendNow("Y"); await d.settled();
  expect(d.typed).toEqual(["paste:X", "Enter", "Escape", "rpc:Y"]);
  d.event("idle"); await d.settled();
  expect(d.typed).toEqual(["paste:X", "Enter", "Escape", "rpc:Y"]);
  await d.turnSeen();
  expect(d.typed).toEqual(["paste:X", "Enter", "Escape", "rpc:Y", "paste:Z", "Enter"]);
});

it("treats an uncertain row as waiting, and keeps turn gate when uncertain send is confirmed from transcript", async () => {
  let failPasteAfterWrite = false;
  const d = pane(["claude"], {}, { agent: "claude", status: "idle", onSendText: () => { if (failPasteAfterWrite) throw new herdr.HerdrError("socket_error", "lost reply after paste"); } });
  await d.hold("X"); failPasteAfterWrite = true; await d.sendNow("X");
  expect([d.rows(), d.delivery.pending.waiting("p"), d.typed]).toEqual([["X uncertain"], true, ["paste:X"]]);
  failPasteAfterWrite = false;
  const reqId = await d.queue("Y");
  expect(d.typed).toEqual(["paste:X"]);
  expect(d.frames.find((f) => f.type === "submit-result" && f.id === reqId)).toMatchObject({ ok: false, code: "pending_uncertain" });

  const { pending, enq } = clockQueue("codex", "p", 10_000, 1_000);
  pending.status("p", "idle"); const x = enq("X");
  expect(pending.claim(x, true)).toBe(true); pending.committing(x);
  pending.settle(x, { code: "submit_changed", message: "Outcome not confirmed" }, true, false);
  expect([x.message.state, pending.confirmRecorded(x, () => true), pending.waiting("p")]).toEqual(["uncertain", true, true]);
  const y = enq("Y");
  expect(pending.next("p")).toBeNull();
  pending.status("p", "working"); expect(pending.next("p")).toBeNull();
  pending.status("p", "idle"); expect(pending.next("p")).toBe(y);
});

describe("a Codex whose own server tells its turns", () => {
  type Message = Record<string, unknown>;
  const temps = tempTracker("cq-");
  const stops: (() => void)[] = [];
  afterEach(() => { for (const stop of stops.splice(0)) stop(); temps.cleanup(); });

  const thread = (method: string, params: Message): Message => ({ method, params: { threadId: "t1", ...params } });
  const status = (type: "active" | "idle"): Message => thread("thread/status/changed", { status: type === "active" ? { type, activeFlags: [] } : { type } });
  const started = (id: string): Message => thread("turn/started", { turn: { id, rootTurnId: id } });
  const completed = (id: string): Message => thread("turn/completed", { turn: { id, status: "completed", error: null } });

  function codexServer(program: string) {
    const received: Message[] = [], waiting: { match: (m: Message) => boolean; resolve: (m: Message) => void }[] = [];
    let client: ServerWebSocket<undefined> | null = null, barriers = 0;
    const server: Server<undefined> = Bun.serve({
      unix: join(dirname(program), "codex.sock"),
      fetch: (req, bun) => bun.upgrade(req) ? undefined : new Response("no", { status: 400 }),
      websocket: {
        open(s) { client = s; },
        message(s, data) {
          const m = JSON.parse(String(data)) as Message;
          received.push(m);
          for (const w of [...waiting]) if (w.match(m)) { waiting.splice(waiting.indexOf(w), 1); w.resolve(m); }
          const ans = (result: Message) => s.send(JSON.stringify({ id: m["id"], result }));
          if (m["method"] === "initialize") ans({ userAgent: "ovis/0.171.0 (Ubuntu; x86_64) xterm (ovis; 0)" });
          if (m["method"] === "thread/loaded/list") ans({ data: ["t1"], nextCursor: null });
          if (m["method"] === "thread/resume") ans({});
        },
      },
    });
    const send = (m: Message) => client!.send(JSON.stringify(m));
    const next = (match: (m: Message) => boolean) => new Promise<Message>((resolve) => { const f = received.find(match); if (f) resolve(f); else waiting.push({ match, resolve }); });
    return {
      received, send, next, drop: () => client!.close(), stop: () => server.stop(true),
      async read() {
        const id = `b${++barriers}`;
        send({ method: "thread/started", params: { thread: { id, parentThreadId: "x", ephemeral: false } } });
        send({ method: "thread/status/changed", params: { threadId: id, status: { type: "active", activeFlags: [] } } });
        await next((m) => m["method"] === "thread/resume" && (m["params"] as Message)["threadId"] === id);
      },
    };
  }

  async function served(options: Record<string, unknown> = {}) {
    const tmp = realpathSync(temps.make());
    const approvalHub = new ApprovalHub(join(tmp, "h"), [], {});
    const servers = new CodexServers(approvalHub, { tmp });
    const codex = codexServer(servers.launch("p", [], "0.171.0")!);
    stops.push(() => { codex.stop(); servers.stop(); approvalHub.stop(); });
    const d = pane(["codex"], { codexHome: join(tmp, "codex"), ...options });
    spyOn(herdr, "paneGet").mockImplementation(async () => ({ pane_id: "p", terminal_id: "p", agent: "codex", agent_status: d.now.status, agent_session: null }) as unknown as HerdrPane);
    await codex.next((m) => m["method"] === "thread/loaded/list");
    codex.send({ method: "thread/started", params: { thread: { id: "t1", parentThreadId: null, ephemeral: false } } });
    await codex.next((m) => m["method"] === "thread/resume");
    codex.send(status("idle")); await codex.read();
    const starts = () => codex.received.filter((m) => m["method"] === "turn/start");
    const takes = async (id: string) => {
      const before = starts().length;
      const req = await codex.next((m) => m["method"] === "turn/start" && starts().indexOf(m) >= before);
      codex.send({ id: req["id"], result: { turn: { id, rootTurnId: id, status: "inProgress" } } });
      return req["params"] as { clientUserMessageId: string; input: { text: string }[] };
    };
    const asked = () => codex.received.map((m) => m["method"]).filter((m) => m === "thread/loaded/list" || m === "turn/start");
    const rowsBecome = (expected: string[], later = false) => new Promise<void>((resolve) => {
      const look = () => { if (JSON.stringify(d.rows()) === JSON.stringify(expected)) { d.on.frame = undefined; resolve(); } };
      d.on.frame = look; if (!later) look();
    });
    return { ...d, codex, starts, takes, asked, rowsBecome };
  }

  it.each(["statuses of the turn before that pass for it (#4118 case B)", "a start no status showed in time"])("sends a queued message with its number as a turn, and keeps the next one behind that turn until its own end is told: %s", async (order) => {
    const d = await served({ pendingStartTimeoutMs: 0 });
    d.event("working"); await d.queue("X", "Y");
    const first = d.takes("u1"); d.now.status = "idle"; d.event("idle");
    if (order !== "a start no status showed in time") void d.codex.next((m) => m["method"] === "turn/start").then(() => { d.event("working"); d.event("idle"); });
    const sent = await first;
    expect(sent.input[0]!.text).toBe("X");
    expect(sent.clientUserMessageId).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u);
    await d.rowsBecome(["Y queued"]); d.delivery.pending.expire();
    expect(d.rows()).toEqual(["Y queued"]); await d.codex.read();
    expect(d.asked()).toEqual(["thread/loaded/list", "thread/loaded/list", "turn/start"]);
    const second = d.takes("u2");
    d.codex.send(started("u1")); d.codex.send(status("idle")); d.codex.send(completed("u1"));
    expect((await second).input[0]!.text).toBe("Y");
    expect(d.asked()).toEqual(["thread/loaded/list", "thread/loaded/list", "turn/start", "thread/loaded/list", "turn/start"]);
    await d.rowsBecome([]); expect(d.typed).toEqual([]);
  });

  it.each(["a queued message the queue takes up", "a message sent to the queue"])("types nothing into a turn the TUI started that herdr has not read yet: %s waits for that turn's end", async (kind) => {
    const d = await served();
    if (kind === "a queued message the queue takes up") { d.event("working"); await d.queue("Y"); }
    d.codex.send(status("active")); d.codex.send(started("u1")); await d.codex.read();
    d.now.status = "idle";
    if (kind === "a message sent to the queue") { d.event("idle"); await d.queue("Y"); }
    else { const taken = d.rowsBecome(["Y sending"], true); d.event("idle"); await taken; await d.rowsBecome(["Y queued"], true); }
    expect([d.typed, d.rows(), d.starts(), d.delivery.pending.next("p")]).toEqual([[], ["Y queued"], [], null]);
    const sent = d.takes("u2"); d.codex.send(status("idle")); d.codex.send(completed("u1"));
    expect((await sent).input[0]!.text).toBe("Y");
    await d.rowsBecome([]); expect(d.typed).toEqual([]);
  });

  it("keeps a message sent to the queue behind the turn a message sent at once became, until that turn's own end is told", async () => {
    const d = await served();
    d.now.status = "idle"; d.event("idle");
    const over = Promise.withResolvers<boolean>(); d.on.submit = () => ({ over: over.promise });
    await d.send("X"); expect(d.typed).toEqual(["immediate"]);
    await d.queue("Y");
    expect([d.rows(), d.delivery.pending.next("p"), d.starts()]).toEqual([["Y queued"], null, []]);
    const sent = d.takes("u2"); over.resolve(true);
    expect((await sent).input[0]!.text).toBe("Y");
    await d.rowsBecome([]); expect(d.typed).toEqual(["immediate"]);
  });

  it("handles server drop during waiting turn or unanswered turn/start", async () => {
    const d1 = await served({ pendingStartTimeoutMs: 0 });
    d1.event("working"); await d1.queue("X", "Y");
    const first = d1.takes("u1"); d1.now.status = "idle"; d1.event("idle");
    await first; await d1.rowsBecome(["Y queued"]);
    d1.delivery.pending.expire(); expect(d1.rows()).toEqual(["Y queued"]);
    const ended = Promise.withResolvers<void>();
    stops.push(onServedStatus((paneId) => { if (paneId === "p" && servedStatus("p") === null) ended.resolve(); }));
    d1.codex.drop(); await ended.promise;
    expect(d1.delivery.pending.next("p")).toBeNull();
    d1.delivery.pending.expire(); expect([d1.rows(), d1.typed]).toEqual([["Y held"], []]);

    const d2 = await served();
    d2.event("working"); await d2.queue("X", "Y"); d2.now.status = "idle";
    const kept = d2.rowsBecome(["X uncertain", "Y held"], true); d2.event("idle");
    await d2.codex.next((m) => m["method"] === "turn/start"); d2.codex.drop(); await kept;
    d2.event("working"); d2.event("idle");
    expect([d2.delivery.pending.next("p"), d2.typed]).toEqual([null, []]);
  });
});

describe("a message the queue types later, in FAP", () => {
  afterEach(() => { useAgentToolHub(null); });

  it("gets its FAP turn and receipt with its removal, while Send now starts no FAP turn of its own", async () => {
    const kept: { pane: string; agent: string; text: string }[] = [];
    useAgentToolHub({ chatSent: (p: string, a: string, t: string) => { kept.push({ pane: p, agent: a, text: t }); return { turn_id: `row.${kept.length}`, receipt: { id: `audit-${kept.length}`, verb: "send" } }; } } as unknown as AgentToolHub);
    const d1 = pane();
    d1.event("working"); await d1.queue("X"); d1.now.status = "idle"; d1.event("idle"); await d1.settled();
    expect([d1.typed, kept]).toEqual([["paste:X", "Enter"], [{ pane: "p", agent: "codex", text: "X" }]]);
    const removed = d1.frames.flatMap((f) => f.type === "pending-messages" ? f.removed ?? [] : []);
    expect(removed).toContainEqual(expect.objectContaining({ outcome: "sent", turn_id: "row.1", receipt: { id: "audit-1", verb: "send" } }));

    kept.length = 0;
    const d2 = pane();
    d2.event("working"); await d2.hold("X"); d2.now.status = "idle"; d2.event("idle"); await d2.settled();
    await d2.sendNow("X"); await d2.settled();
    expect(d2.typed).toContain("paste:X"); expect(kept).toEqual([]);
    await d2.turnSeen(); await d2.queue("Y"); await d2.settled();
    expect(kept.map((k) => k.text)).toEqual(["Y"]);
    expect(d2.frames).toContainEqual(expect.objectContaining({ type: "submit-result", turn_id: "row.1" }));
  });
});
