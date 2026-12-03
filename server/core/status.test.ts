import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, jest, setSystemTime, spyOn } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HerdrPane } from "../../shared/protocol.ts";
import { builtInBrowserFor, readBrowserToolSetting, withBrowserTool } from "../agent-launch.ts";
import * as claudeStore from "../claude-store.ts";
import * as conversation from "../conversation.ts";
import { CopilotActivity } from "../copilot-activity.ts";
import * as copilot from "../copilot-foreground.ts";
import * as herdr from "../herdr/client.ts";
import * as gjc from "../gjc-status.ts";
import * as omo from "../omo.ts";
import * as records from "../omo-records.ts";
import * as service from "../opencode-service.ts";
import * as agyStore from "../agy-store.ts";
import { BackgroundWait, WAIT_LIMIT_MS } from "../background-wait.ts";
import * as grokStore from "../grok-store.ts";
import * as processStart from "../process-start.ts";
import { closeOpenCodeNative, openCodeNativeState, openCodePaneService, PANE_VERIFIED_MS, trackVerifiedOpenCodePanes } from "../opencode-native.ts";
import type { StatusCollectorDeps } from "../collector.ts";
import { noteSubmitted } from "../prompt.ts";
import { startFakeUnixRpc, writeFiles } from "../server-test-helpers.ts";
import { connectionData, type Client } from "./connections.ts";
import { createPendingDelivery } from "./pending.ts";
import { at, claude, collectorSnapshot, handlers, hub, line, opencode, originalCollector, root, workingClaude } from "./status.fake.ts";
import { notePaneFolders, otherHostsShare } from "../windows-share.ts";

type ClaudeFixture = Awaited<ReturnType<typeof workingClaude>>;
type Scope = { defer(fn: () => void): void; spy<T extends { mockRestore(): void }>(s: T): T };

async function withScope<T>(fn: (s: Scope) => Promise<T> | T): Promise<T> {
  const undo: (() => void)[] = [];
  const scope: Scope = {
    defer: (f) => { undo.push(f); },
    spy: (s) => { undo.push(() => s.mockRestore()); return s; },
  };
  try { return await fn(scope); } finally { while (undo.length) undo.pop()!(); }
}

async function withClock<T>(fn: (from: number) => Promise<T> | T): Promise<T> {
  const from = Date.now();
  try { return await fn(from); } finally { setSystemTime(); }
}

const ts = (ms: number) => new Date(at + ms).toISOString();
const append = (path: string, ...entries: unknown[]) => appendFileSync(path, entries.map(line).join(""));
const userRec = (content: unknown, ms = 5000, extra: Record<string, unknown> = {}) =>
  ({ type: "user", timestamp: ts(ms), message: { role: "user", content }, ...extra });
const humanRec = (content: string, ms = 5000, permissionMode = "default", extra: Record<string, unknown> = {}) =>
  userRec(content, ms, { origin: { kind: "human" }, permissionMode, ...extra });
const sysRec = (subtype: string, ms: number, extra: Record<string, unknown> = {}) =>
  ({ type: "system", subtype, timestamp: ts(ms), ...extra });
const endTurnRec = (ms: number, extra: Record<string, unknown> = {}, content: unknown[] = []) =>
  ({ type: "assistant", timestamp: ts(ms), message: { role: "assistant", stop_reason: "end_turn", content }, ...extra });

const pasted = (text: string) => `paste \u001b[200~${text}\u001b[201~`;
const sent = (text: string, key = "Enter") => [pasted(text), `keys ${key}`];

const boot = async (h: Pick<ReturnType<typeof hub>, "herdrSays" | "snapshot">, pane: unknown) => {
  h.herdrSays(pane); handlers.onBaseline([pane]); await h.snapshot();
};
const says = (h: Pick<ClaudeFixture, "herdrSays" | "pane">, status: "working" | "blocked" | "idle", agent = "claude") => {
  h.herdrSays({ ...h.pane, agent, agent_status: status });
  handlers.onStatus(h.pane.pane_id, status, agent);
};
const enqueue = (h: Pick<ClaudeFixture, "pending" | "pane">) =>
  h.pending.enqueue("owner", h.pane.pane_id, 1, "queued", null, { agent: "claude", terminalId: "test", session: h.pane.agent_session.value });
const turnEnds = (path: string, ms = 6000) => append(path, sysRec("turn_duration", ms));
const fires = (path: string, written = at + 4000) =>
  append(path, { type: "system", subtype: "scheduled_task_fire", taskKind: "loop", taskId: "591b6f5a", timestamp: new Date(written).toISOString() });
/** The prompt of the turn a wakeup resumed, with the keys Claude Code 2.1.318 writes on it right after the fire. */
const resumes = (path: string) =>
  append(path, userRec("check the deploy", 4100, { isMeta: true, isSidechain: false, permissionMode: "auto", promptSource: "system", queuePriority: "later", turnOrigin: "scheduled", wakeupSource: "loop_wakeup", scheduledTaskId: "591b6f5a" }));
const NOTICE = '<task-notification>\n<task-id>bq1</task-id>\n<tool-use-id>toolu_bq1</tool-use-id>\n<status>completed</status>\n<summary>Background command "bun test" completed (exit code 0)</summary>\n</task-notification>';
const taskEnds = (path: string) => append(path, { type: "queue-operation", operation: "enqueue", timestamp: ts(4000), content: NOTICE });
/** Claude resumes a turn on that notice: dequeues it and writes the notice itself as a user entry. */
const noticeTurn = (path: string) => append(path,
  { type: "queue-operation", operation: "dequeue", timestamp: ts(4040) },
  userRec(NOTICE, 4040, { isSidechain: false, origin: { kind: "task-notification" }, permissionMode: "auto", turnOrigin: "task_notification" }),
);
const notices = (path: string) => { taskEnds(path); noticeTurn(path); };
const rested = async (drained: string[] = []): Promise<ClaudeFixture> => {
  const h = await workingClaude(undefined, (paneId) => { drained.push(paneId); });
  h.rest(); h.poll();
  handlers.onStatus(h.pane.pane_id, "idle", "claude");
  h.herdrSays(h.pane);
  return h;
};
const restedWorking = async () => { const h = await workingClaude(); h.rest(); h.poll(); return h; };

let customSessions = 0;
function claudeSessionFiles(opts: {
  prefix: string; id?: string; prompt?: string; permissionMode?: string; extraMain?: unknown[];
  agentId?: string; meta?: Record<string, unknown>; agentContent?: string;
}) {
  const id = opts.id ?? `${opts.prefix}-${String(++customSessions).padStart(12, "0")}`;
  const agentId = opts.agentId ?? "b1";
  writeFiles(root, {
    [`${id}.jsonl`]: [humanRec(opts.prompt ?? "go", -1000, opts.permissionMode ?? "default", { isSidechain: false }), ...(opts.extraMain ?? [])].map(line).join(""),
    [`${id}/subagents/agent-${agentId}.meta.json`]: JSON.stringify(opts.meta ?? { agentType: "general-purpose", description: "essays", toolUseId: `toolu_${agentId}`, requestShape: "background" }),
    [`${id}/subagents/agent-${agentId}.jsonl`]: line({ isSidechain: true, sessionId: id, agentId, type: "user", timestamp: ts(0), message: { role: "user", content: opts.agentContent ?? "write" } }),
  });
  return {
    id, path: join(root, `${id}.jsonl`), agentFile: join(root, id, "subagents", `agent-${agentId}.jsonl`),
    pane: { ...claude, agent_session: { ...claude.agent_session, value: id } },
  };
}

const READY = { attached: true, origin: true, sameAttachment: true, samePty: true, sameClaim: true, claimed: true, member: true, ready: true, held: false, currentHeld: false, mirror: false, cols: 80 };
type DeliveryHooks = { read?: () => void; paste?: () => void; connect?: () => void; keys?: () => void; held?: (fresh: boolean) => boolean; front?: { pid: number; name: string; argv: string[] } };

async function createDelivery(spies: { mockRestore(): void }[], opts: {
  keys?: "a stand-in" | "herdr's own client";
  snapshot?: "delivery" | "client";
  passFresh?: boolean;
  guardPaste?: boolean;
  customHub?: (pending: unknown, drain: (paneId: string) => void) => Promise<{ h: ReturnType<typeof hub<Client, unknown>>; path: string; pane: typeof claude }>;
} = {}) {
  const writes: string[] = [];
  const on: DeliveryHooks = {};
  const asked: boolean[] = [];
  const steps: ("screen" | "processes" | "hold as last read" | "hold read now" | "paste" | "keys")[] = [];
  const frames: { type: string; id?: number; ok?: boolean; code?: string; typed_now?: boolean; pending?: { state: string } }[] = [];
  const client: Client = {
    data: connectionData({ readOnly: false, deviceId: undefined }), readyState: WebSocket.OPEN, getBufferedAmount: () => 0,
    send: (encoded: string) => { frames.push(JSON.parse(encoded)); return 1; }, close: () => {},
  };
  let lane: Promise<unknown> = Promise.resolve();
  const serialize = <T>(_paneId: string, task: () => T | Promise<T>): Promise<T> => { const next = lane.catch(() => undefined).then(task); lane = next; return next; };
  let h!: ReturnType<typeof hub<Client, unknown>>;
  const delivery = createPendingDelivery({
    options: { submitDelayMs: 0 }, clients: new Set([client]), attachments: new Map(), serialize, lastTyped: new Map(),
    sight: () => ({ origin: null, pty: null, claim: null, facts: () => READY, write: (data: string) => { writes.push(data); } }) as never,
    submitText: (async () => { throw new Error("no immediate send in this test"); }) as never, authorizeSocket: () => {},
    clientSnapshot: () => (opts.snapshot ?? "delivery") === "delivery" ? h.status.deliverySnapshot() : h.status.clientSnapshot(),
    omo: { sessionOf: () => null },
    queueHeld: (paneId, fresh) => {
      steps.push(fresh === true ? "hold read now" : "hold as last read");
      const held = on.held?.(fresh === true) ?? h.status.queueHeld(paneId, (opts.passFresh ?? true) ? fresh : false);
      asked.push(held);
      return held;
    },
    SUBMIT_DEADLINE_MS: 45_000, SUBMIT_DELAY_MS: 0, TYPED_SETTLE_MS: 0,
  });
  const built = opts.customHub
    ? await opts.customHub(delivery.pending, delivery.drainPending)
    : await workingClaude<Client, unknown>(delivery.pending as never, delivery.drainPending).then((w) => ({ h: w, path: w.path, pane: w.pane }));
  h = built.h;
  const { path, pane } = built;
  spies.push(
    spyOn(herdr, "paneRead").mockImplementation(async () => { steps.push("screen"); on.read?.(); return { text: "" } as never; }),
    spyOn(herdr, "paneProcessInfo").mockImplementation(async () => { steps.push("processes"); return { foreground_processes: on.front ? [on.front] : [], shell_pid: on.front ? on.front.pid - 1 : null } as never; }),
    spyOn(herdr, "paneSendText").mockImplementation(async (_paneId, text, _socket, guard) => {
      if (opts.guardPaste && guard && !guard()) throw new herdr.HerdrError("cancelled", "herdr pane.send_text was not sent: the sender may no longer send");
      steps.push("paste"); writes.push(`paste ${text}`); on.paste?.();
    }),
  );
  if ((opts.keys ?? "a stand-in") === "a stand-in") {
    spies.push(spyOn(herdr, "paneSendKeys").mockImplementation(async (_paneId, sentKeys, _socket, guard) => {
      steps.push("keys"); on.connect?.(); on.keys?.();
      if (guard && !guard()) throw new herdr.HerdrError("cancelled", "herdr pane.send_keys was not sent: the sender may no longer send");
      writes.push(`keys ${sentKeys.join(",")}`);
    }));
  } else {
    const rpc = startFakeUnixRpc((request) => {
      if (request.method !== "pane.send_keys") return { error: { code: "not_stood_in", message: request.method } };
      writes.push(`keys ${(request.params?.["keys"] as string[] | undefined)?.join(",")}`);
      return { result: {} };
    }, { prefix: "ovis-keys-" });
    const before = process.env["HERDR_SOCKET"];
    process.env["HERDR_SOCKET"] = rpc.socketPath;
    const connect = Bun.connect;
    spies.push(
      spyOn(Bun, "connect").mockImplementation(((options: { unix?: string }) => {
        if (options.unix === rpc.socketPath) { steps.push("keys"); on.connect?.(); }
        return connect(options as never);
      }) as never),
      { mockRestore: () => { rpc.close(); if (before === undefined) delete process.env["HERDR_SOCKET"]; else process.env["HERDR_SOCKET"] = before; } },
    );
  }
  const submit = (id: number, text: string, extra: Record<string, unknown> = {}) =>
    delivery.pendingFrames.submit(client, { type: "submit", id, pane_id: pane.pane_id, text, payload: text, delivery: "queue", ...extra } as never);
  const flush = async () => {
    for (let seen: unknown = null; seen !== lane;) { seen = lane; await lane.catch(() => undefined); await new Promise((resolve) => setTimeout(resolve, 0)); }
  };
  const waiting = () => delivery.pending.list(client, pane.pane_id).map((message) => message.state);
  return { h: h as ClaudeFixture, path, pane, delivery, writes, client, submit, flush, on, asked, steps, waiting, results: () => frames.filter((frame) => frame.type === "submit-result") };
}
type Delivery = Awaited<ReturnType<typeof createDelivery>>;
async function expectDelivery(d: Delivery, expectedWrites: string[], expectedWaiting?: ReturnType<Delivery["waiting"]>) {
  await d.flush();
  expect(d.writes).toEqual(expectedWrites);
  if (expectedWaiting !== undefined) expect(d.waiting()).toEqual(expectedWaiting);
}

// --- Copilot activity ---

async function withCopilotActivity(processing: boolean, fn: (ctx: { h: ReturnType<typeof hub>; pane: HerdrPane; advanceTick: () => Promise<void> }) => Promise<void>) {
  await withScope(async (s) => {
    jest.useFakeTimers(); s.defer(() => jest.useRealTimers());
    const h = hub(undefined, undefined, undefined, () => "copilot-herdr");
    const pane: HerdrPane = { pane_id: "w1:p1", workspace_id: "w1", tab_id: "w1:t1", terminal_id: "copilot-term", agent: "copilot", agent_status: "idle", focused: false, revision: 1 };
    s.spy(spyOn(herdr, "paneProcessInfo").mockResolvedValue({ pane_id: pane.pane_id, shell_pid: 41000, foreground_processes: [{ pid: 41001, name: "copilot", argv: ["/usr/bin/copilot", "--ui-server"] }] }));
    s.spy(spyOn(copilot, "readCopilotForeground").mockResolvedValue({ state: "selected", sessionId: "copilot-session", binding: "fixture", processing }));
    let settled = Promise.withResolvers<void>();
    const tick = CopilotActivity.prototype.tick;
    s.spy(spyOn(CopilotActivity.prototype, "tick").mockImplementation(function (this: CopilotActivity, ...args: Parameters<typeof tick>) {
      return tick.apply(this, args).then(settled.resolve, settled.reject);
    }));
    handlers.herdrLive?.onChange("copilot-herdr");
    h.herdrSays(pane);
    await h.snapshot();
    await fn({ h, pane, advanceTick: async () => { settled = Promise.withResolvers<void>(); jest.advanceTimersByTime(3000); await settled.promise; } });
  });
}

it.each(["event", "snapshot"] as const)("revokes a pane's browser grant when its agent leaves (%s)", (via) => {
  hub();
  const dir = mkdtempSync(join(root, "browser-grant-"));
  const door = join(dir, "cdp.json");
  writeFileSync(door, JSON.stringify({ port: 4321 }));
  readBrowserToolSetting(() => ({ claude: "ovis" }), dir, { enabled: () => true, door, tokensDir: dir, command: ["ovis", "browser-cdp"] });
  const pane = { ...claude, pane_id: "browser-owner", agent_status: "idle" };
  try {
    const config = withBrowserTool("claude", [], "linux", builtInBrowserFor("claude", pane.pane_id))?.[1];
    if (!config) throw new Error("The launch did not get a browser config");
    handlers.onStatus(pane.pane_id, "idle", "claude");
    // each snapshot asked after the one before, never in the grant's own millisecond (keepBuiltInBrowserTokens)
    const issued = Date.now();
    handlers.onBaseline([pane], new Set(), issued + 1);
    expect(existsSync(config)).toBe(true);
    if (via === "event") handlers.onStatus(pane.pane_id, "unknown", null);
    else handlers.onBaseline([{ ...pane, agent: null }], new Set(), issued + 2);
    expect(existsSync(config)).toBe(false);
  } finally { readBrowserToolSetting(() => undefined, dir); }
});

it.skipIf(process.platform !== "linux")("exposes a Copilot badge change without announcing a Chat session change", () =>
  withCopilotActivity(true, async ({ h, advanceTick }) => {
    const before = h.sessionChanges();
    await advanceTick();
    expect((await h.snapshot()).panes[0]?.copilot_processing).toBe(true);
    expect(h.sessionChanges()).toBe(before);
  }));

it.skipIf(process.platform !== "linux")("drops a cached Copilot idle sample when Herdr reports new work", () =>
  withCopilotActivity(false, async ({ h, pane, advanceTick }) => {
    await advanceTick();
    expect((await h.snapshot()).panes[0]?.copilot_processing).toBe(false);
    h.herdrSays({ ...pane, agent_status: "working" });
    handlers.onStatus(pane.pane_id, "working", "copilot");
    const snapshot = await h.snapshot();
    expect(snapshot.panes[0]?.agent_status).toBe("working");
    expect(snapshot.panes[0]?.copilot_processing).toBeUndefined();
    await advanceTick();
    expect((await h.snapshot()).panes[0]?.copilot_processing).toBe(false);
  }));

// --- Native OpenCode ownership ---

const NATIVE_SERVICE = { version: "2.0.32", config: { baseUrl: "http://127.0.0.1:1", port: 1, pid: process.pid, password: "fixture" } };
const procInfo = (pane_id: string, pid: number, name: string, argv: string[], pgid?: number) => ({
  pane_id, shell_pid: 41000, ...(pgid !== undefined ? { foreground_process_group_id: pgid } : {}), foreground_processes: [{ pid, name, argv }],
});
const expectNative = (paneId: string, retained: boolean, closedCount: number) => {
  expect(openCodeNativeState()).toEqual({ stream: retained, panes: retained ? [paneId] : [] });
  expect(closedCount > 0).toBe(!retained);
};

async function withNativeOpenCode(
  opts: { terminalId: string; status?: HerdrPane["agent_status"]; fakeTimers?: boolean; hasSession?: () => Promise<boolean> },
  fn: (ctx: {
    s: Scope; h: ReturnType<typeof hub>; pane: HerdrPane; closed: () => number;
    startCollector: (h?: Partial<Parameters<typeof originalCollector>[0]>, d?: Partial<StatusCollectorDeps>) => ReturnType<typeof originalCollector>;
  }) => Promise<void>,
) {
  await withScope(async (s) => {
    if (opts.fakeTimers) { jest.useFakeTimers(); s.defer(() => jest.useRealTimers()); }
    const h = hub();
    closeOpenCodeNative(); s.defer(() => closeOpenCodeNative());
    const pane: HerdrPane = { ...claude, ...opencode("ses_parent"), agent_status: opts.status ?? "idle", focused: false, revision: 0, terminal_id: opts.terminalId };
    s.spy(spyOn(service, "openCodeService").mockResolvedValue(NATIVE_SERVICE));
    s.spy(opts.hasSession ? spyOn(service, "openCodeHasSession").mockImplementation(opts.hasSession) : spyOn(service, "openCodeHasSession").mockResolvedValue(true));
    let closedCount = 0;
    s.spy(spyOn(service, "subscribeOpenCodeEvents").mockImplementation(() => ({ close() { closedCount++; } })));
    const startCollector = (hOver: Partial<Parameters<typeof originalCollector>[0]> = {}, dOver: Partial<StatusCollectorDeps> = {}) => {
      const c = originalCollector(
        { onBaseline: handlers.onBaseline, onReconciled: handlers.onReconciled, onStatus: handlers.onStatus, onPaneEnded: handlers.onPaneEnded, onStructureChange() {}, ...hOver },
        { snapshot: collectorSnapshot, subscribe: (_subs, cb) => { queueMicrotask(() => cb.onStarted?.()); return { close() {} }; }, ...dOver },
      );
      s.defer(() => c.stop());
      return c;
    };
    await fn({ s, h, pane, closed: () => closedCount, startCollector });
  });
}

describe.each(["baseline", "gap", "resync", "newer-event"] as const)("native OpenCode ownership reconciliation (%s)", (mode) => {
  it.each([
    { proof: "known shell status", agent: null, status: "idle", front: "unreadable" },
    { proof: "another agent", agent: "claude", status: "idle", front: "unreadable" },
    { proof: "unknown handover", agent: null, status: "unknown", front: "unreadable" },
    { proof: "unknown handover with an agent in front", agent: null, status: "unknown", front: "agent" },
    { proof: "unknown handover after exec opencode", agent: null, status: "unknown", front: "exec" },
    { proof: "unknown status with the shell in front", agent: null, status: "unknown", front: "shell" },
  ] as const)(`${mode}: reconciles a verified pane from $proof`, ({ agent, status, front }) =>
    withNativeOpenCode({ terminalId: "native-reconcile" }, async ({ s, h, pane, closed, startCollector }) => {
      const changed = { ...pane, agent, agent_status: status, agent_session: null };
      let snapshotPane = mode === "baseline" ? changed : pane;
      s.spy(spyOn(herdr, "paneProcessInfo").mockImplementation(async () => snapshotPane !== changed
        ? procInfo(pane.pane_id, 41001, "opencode", ["/usr/bin/opencode"])
        : front === "unreadable" ? undefined
          : procInfo(pane.pane_id, front === "shell" || front === "exec" ? 41000 : 41001, front === "shell" ? "sh" : "opencode", [front === "shell" ? "/bin/sh" : "/usr/bin/opencode"])));
      expect(await openCodePaneService(pane)).not.toBeNull();
      expect(openCodeNativeState()).toEqual({ stream: true, panes: [pane.pane_id] });
      let live: Parameters<StatusCollectorDeps["subscribe"]>[1] | undefined;
      let hold: Promise<void> | undefined;
      let resynced = false;
      let reconciled = Promise.withResolvers<void>();
      const asked = Promise.withResolvers<void>();
      const collector = startCollector({
        onReconciled: (panes) => { handlers.onReconciled(panes); if (mode !== "resync" || resynced) reconciled.resolve(); },
        onResync: (panes, newer, askedAt) => { handlers.onResync(panes, newer, askedAt); resynced = true; },
      }, {
        snapshot: async () => { h.herdrSays(snapshotPane); const snap = await collectorSnapshot(); if (hold) { asked.resolve(); await hold; } return snap; },
        subscribe: (subs, cb) => {
          if (subs[0]?.type === "pane.agent_status_changed") live = cb;
          queueMicrotask(() => { if (mode === "gap") snapshotPane = changed; cb.onStarted?.(); });
          return { close() {} };
        },
      });
      await collector.ready;
      if (!live) throw new Error("status subscription missing");
      if (mode === "resync") {
        snapshotPane = changed; reconciled = Promise.withResolvers<void>(); live.onClose?.();
        await reconciled.promise; await collector.ready;
      } else if (mode === "newer-event") {
        const answer = Promise.withResolvers<void>();
        snapshotPane = changed; hold = answer.promise; reconciled = Promise.withResolvers<void>();
        collector.trackPane(pane.pane_id);
        await asked.promise;
        live.onEvent({ event: "pane.agent_status_changed", data: { pane_id: pane.pane_id, agent_status: "idle", agent: "opencode" } });
        answer.resolve(); await reconciled.promise;
      }
      const retained = mode === "newer-event" || (status === "unknown" && (front !== "shell" || process.platform === "win32"));
      expectNative(pane.pane_id, retained, closed());
    }));
});

describe("native OpenCode ownership verified during a snapshot", () => {
  it.each(["baseline", "gap replay", "reverification"] as const)("retains newer verification through an older %s", (mode) =>
    withNativeOpenCode({ terminalId: "native-newer" }, async ({ s, h, pane, closed, startCollector }) => {
      const captured = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<void>();
      const reconciled = Promise.withResolvers<void>();
      s.defer(() => answer.resolve());
      let replayed = false;
      let hold = mode !== "gap replay";
      h.herdrSays(mode === "gap replay" ? { ...pane, agent_status: "working" } : { ...pane, agent: "claude", agent_status: "idle" });
      if (mode === "reverification") expect(await openCodePaneService(pane)).not.toBeNull();
      const collector = startCollector({
        onReconciled: (panes) => { handlers.onReconciled(panes); if (panes.some((seen) => seen.agent === "claude")) reconciled.resolve(); },
        onStatus: (...args) => { replayed ||= args[3] !== undefined; handlers.onStatus(...args); },
      }, {
        snapshot: async () => { const snap = await collectorSnapshot(); if (hold) { captured.resolve(); await answer.promise; } return snap; },
        subscribe: (subs, cb) => {
          queueMicrotask(() => {
            if (mode === "gap replay" && subs[0]?.type === "pane.agent_status_changed") { h.herdrSays({ ...pane, agent: "claude", agent_status: "idle" }); hold = true; }
            cb.onStarted?.();
          });
          return { close() {} };
        },
      });
      await captured.promise;
      s.defer(trackVerifiedOpenCodePanes(collector.trackPane, collector.refresh));
      expect(await openCodePaneService(pane)).not.toBeNull();
      h.herdrSays(pane); hold = false; answer.resolve();
      await reconciled.promise; await collector.ready;
      expect(replayed).toBe(mode === "gap replay");
      expect(openCodeNativeState()).toEqual({ stream: true, panes: [pane.pane_id] });
      expect(closed()).toBe(0);
    }));
});

const realStoppedAgentJob = conversation.stoppedAgentJob;
let procs = 0;

describe("native OpenCode ownership without a status event", () => {
  async function withVerifiedPane(
    terminalId: string,
    opts: { beforeVerify?: (s: Scope) => void; hOver?: Partial<Parameters<typeof originalCollector>[0]>; dOver?: Partial<StatusCollectorDeps> },
    fn: (ctx: { s: Scope; h: ReturnType<typeof hub>; pane: HerdrPane; closed: () => number; recheck: () => Promise<void> }) => Promise<void>,
  ) {
    await withNativeOpenCode({ terminalId, status: "unknown", fakeTimers: true }, async ({ s, h, pane, closed, startCollector }) => {
      opts.beforeVerify?.(s);
      h.herdrSays(pane);
      let reconciled = Promise.withResolvers<void>();
      const collector = startCollector({
        ...opts.hOver,
        onReconciled: (panes) => { handlers.onReconciled(panes); opts.hOver?.onReconciled?.(panes); reconciled.resolve(); },
      }, opts.dOver);
      s.defer(trackVerifiedOpenCodePanes(collector.trackPane, collector.refresh));
      await collector.ready;
      reconciled = Promise.withResolvers<void>();
      expect(await openCodePaneService(pane)).not.toBeNull();
      await reconciled.promise;
      await fn({ s, h, pane, closed, recheck: async () => { reconciled = Promise.withResolvers<void>(); jest.advanceTimersByTime(PANE_VERIFIED_MS); await reconciled.promise; } });
    });
  }

  it.each([
    { label: "herdr's label changes", left: { agent: null, agent_status: "idle" } },
    { label: "herdr's label stays", left: { agent: "opencode", agent_status: "unknown" } },
  ] as const)("releases a verified pane whose agent left with no event, once its verification is due again ($label)", ({ left }) =>
    withVerifiedPane("native-silent", {}, async ({ s, h, pane, closed, recheck }) => {
      expect(openCodeNativeState()).toEqual({ stream: true, panes: [pane.pane_id] });
      h.herdrSays({ ...pane, ...left, ...(left.agent === null ? { agent_session: null } : {}) });
      s.spy(spyOn(herdr, "paneProcessInfo").mockResolvedValue(procInfo(pane.pane_id, 41000, "bash", ["/bin/bash", "--noprofile", "--norc"])));
      await recheck();
      expectNative(pane.pane_id, false, closed());
    }));

  it("keeps a verified pane whose OpenCode the shell stopped (Ctrl+Z), herdr's label staying with the shell alone in front", () =>
    withVerifiedPane("native-stopped", {
      beforeVerify: (s) => { s.spy(spyOn(conversation, "stoppedAgentJob").mockImplementation(async (shellPid, agent) => shellPid === 41000 && agent === "opencode")); },
    }, async ({ s, h, pane, closed, recheck }) => {
      h.herdrSays(pane);
      s.spy(spyOn(herdr, "paneProcessInfo").mockResolvedValue(procInfo(pane.pane_id, 41000, "bash", ["/bin/bash"], 41000)));
      await recheck();
      expectNative(pane.pane_id, true, closed());
    }));

  it.each([
    { case: "the user resumes it with fg while its job is looked for", fg: true, kept: true },
    { case: "another OpenCode stopped in the same shell is all that is left", fg: false, kept: false },
  ])("decides a verified pane with the shell alone in front by its own OpenCode when $case", ({ fg, kept }) => {
    const proc = join(root, `proc-${procs++}`);
    writeFiles(proc, {
      "41000/task/41000/children": "41001 ", "41001/task/41001/children": "",
      "41001/stat": "41001 (opencode) T 41000 41001 41000 34816 41000 4194304", "41001/cmdline": "/usr/bin/opencode\0",
    });
    let resumed = false;
    return withVerifiedPane("native-front", {
      beforeVerify: (s) => {
        s.spy(spyOn(conversation, "paneProcessRoots").mockResolvedValue({ omo: null, environ: null, pid: 41002, cwd: null }));
        s.spy(spyOn(conversation, "stoppedAgentJob").mockImplementation(async (shellPid, agent, options) => {
          if (fg) { resumed = true; return false; }
          return realStoppedAgentJob(shellPid, agent, { ...options, proc });
        }));
      },
    }, async ({ s, h, pane, closed, recheck }) => {
      h.herdrSays(pane);
      const shellAlone = procInfo(pane.pane_id, 41000, "bash", ["/bin/bash"], 41000);
      const inFront = procInfo(pane.pane_id, 41002, "opencode", ["/usr/bin/opencode"], 41002);
      s.spy(spyOn(herdr, "paneProcessInfo").mockImplementation(async () => resumed ? inFront : shellAlone));
      await recheck();
      expectNative(pane.pane_id, kept, closed());
    });
  });

  it("ends a verified pane gone from herdr's snapshot while each read outlasts the recheck", () => {
    let gone = false; let slow = false; let slowReads = 0;
    const asked = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const answers: (() => void)[] = [];
    let read = Promise.withResolvers<void>();
    return withVerifiedPane("native-slow", {
      beforeVerify: (s) => {
        s.defer(() => { for (const answer of answers) answer(); });
        s.spy(spyOn(herdr, "herdrRpc").mockImplementation(async (method: string) => {
          if (method !== "pane.process_info") throw new Error(`herdr is not stood in for ${method}`);
          return { process_info: { foreground_processes: [{ pid: 41001, name: "opencode", argv: ["/usr/bin/opencode"] }] } } as never;
        }));
      },
      hOver: { onBaseline: (panes) => { handlers.onBaseline(panes); read.resolve(); } },
      dOver: {
        replaySettleMs: 1,
        snapshot: async () => {
          const snap = await collectorSnapshot();
          const result = gone ? { ...snap, panes: [] } : snap;
          if (slow) { const answer = Promise.withResolvers<void>(); answers.push(answer.resolve); asked[slowReads++]?.resolve(); await answer.promise; }
          return result;
        },
      },
    }, async ({ pane, closed }) => {
      expect(openCodeNativeState()).toEqual({ stream: true, panes: [pane.pane_id] });
      gone = true; slow = true;
      jest.advanceTimersByTime(PANE_VERIFIED_MS);
      for (const pending of asked) {
        await pending.promise;
        jest.advanceTimersByTime(PANE_VERIFIED_MS);
        read = Promise.withResolvers<void>();
        answers.shift()!();
        await read.promise;
        jest.advanceTimersByTime(1);
      }
      expectNative(pane.pane_id, false, closed());
    });
  });
});

describe("native OpenCode verification in flight", () => {
  it("survives a reconciled snapshot that still shows another agent in the pane", () => {
    const asked = Promise.withResolvers<void>();
    const found = Promise.withResolvers<boolean>();
    return withNativeOpenCode({ terminalId: "native-in-flight", hasSession: () => { asked.resolve(); return found.promise; } }, async ({ s, pane }) => {
      s.defer(() => found.resolve(false));
      const verifying = openCodePaneService(pane);
      await asked.promise;
      handlers.onReconciled([{ ...pane, agent: "claude", agent_status: "idle", agent_session: null }]);
      found.resolve(true);
      expect(await verifying).not.toBeNull();
      expect(openCodeNativeState()).toEqual({ stream: true, panes: [pane.pane_id] });
    });
  });
});

// --- Native transcript replay & subagent/task hubs ---

describe("pane end during native transcript replay", () => {
  it.each(["omo", "gjc"] as const)("drops a suspended %s replay when the collector reports pane end", (agent) =>
    withScope(async (s) => {
      const h = hub();
      const pane: HerdrPane = { ...claude, agent, agent_status: "idle", agent_session: null, focused: false, revision: 0, terminal_id: "test" };
      const path = join(root, `${agent}-ended.jsonl`);
      writeFileSync(path, line({ type: "message", message: { role: "user" } }) + line({ type: "message", message: { role: "toolResult", content: [{ type: "text", text: "x".repeat(2 * 1024 * 1024) }] } }));
      const started = Promise.withResolvers<void>();
      const read = records.readOmoLinesCooperatively;
      let reduced = 0;
      s.spy(spyOn(records, "readOmoLinesCooperatively").mockImplementation((fd, from, size, each, current) =>
        read(fd, from, size, (entry) => { each(entry); reduced++; started.resolve(); }, current)));
      s.spy(agent === "omo"
        ? spyOn(omo, "omoPanes").mockResolvedValue(new Map([[pane.pane_id, { path, startedAt: null }]]))
        : spyOn(gjc, "gjcPanes").mockResolvedValue(new Map([[pane.pane_id, { path, startedAt: null }]])));
      const tracker = h.status[agent];
      const replay = tracker.refresh([pane]);
      try {
        await started.promise;
        expect(reduced).toBe(1);
        expect(h.last().status).toBeUndefined();
        handlers.onPaneEnded(pane.pane_id);
        await replay;
        expect(h.last().status).toBeUndefined();
        expect(h.alerts).toEqual([]);
        expect(tracker.runs(pane.pane_id)).toBe(false);
        expect(reduced).toBe(1);
      } finally { tracker.stop(); await replay; }
    }), 5000);
});

describe("the status hub's OpenCode subagents", () => {
  const turn = (agent: string) => { handlers.onStatus("w1:p1", "working", agent); handlers.onStatus("w1:p1", "idle", agent); };

  it("holds an OpenCode turn after Claude Code's on its subagent though its session is found after the turn, and calls its finish off", async () => {
    const h = hub();
    await boot(h, claude); turn("claude");
    expect(h.last()).toEqual({ status: "done", tasks: 1, bg: true });
    h.herdrSays(opencode("ses_parent"));
    const from = h.alerts.length;
    turn("opencode"); await h.settle();
    expect(h.last()).toEqual({ status: "done", tasks: 1, bg: true });
    expect(h.alerts.slice(from).at(-1)).toBe("working");
    await h.snapshot();
    expect(h.last()).toEqual({ status: "done", tasks: 1, bg: true });
  });

  it("keeps an OpenCode turn held though a snapshot read before its session was found is answered after", async () => {
    const h = hub();
    await boot(h, claude); turn("claude");
    h.herdrSays(opencode(null));
    const answer = await h.heldSnapshot();
    h.herdrSays(opencode("ses_parent"));
    handlers.onStatus("w1:p1", "working", "opencode"); await h.settle();
    await answer();
    handlers.onStatus("w1:p1", "idle", "opencode"); await h.settle();
    expect(h.last()).toEqual({ status: "done", tasks: 1, bg: true });
  });

  it("lets a Claude Code session that follows OpenCode's in the pane hold nothing of OpenCode's", async () => {
    const h = hub();
    await boot(h, opencode("ses_parent")); turn("opencode");
    expect(h.last()).toEqual({ status: "done", tasks: 1, bg: true });
    h.herdrSays(claude); await h.snapshot();
    handlers.onStatus("w1:p1", "idle", "claude");
    expect(h.last().bg).toBe(false);
  });
});

describe("the status hub's grok tasks", () => {
  it("drops the tasks a Grok restarted on the same session left running in its file, and keeps the new one's (#3488)", () =>
    withScope(async (s) => {
      s.defer(() => setSystemTime());
      const path = join(root, "grok-updates.jsonl");
      const update = (offset: number, value: Record<string, unknown>) => line({ timestamp: (at + offset) / 1000, params: { update: value } });
      const tasks = (...list: [string, number][]) => ({ sessionUpdate: "background_tasks", tasks: list.map(([id, offset]) => ({ task_id: id, status: "running", started_at: ts(offset) })) });
      writeFileSync(path, update(0, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "watch CI" } }) + update(10_000, tasks(["old", 10_000])));
      const h = hub();
      const bound = s.spy(spyOn(processStart, "processStartLowerBound").mockReturnValue(at - 1000));
      s.spy(spyOn(grokStore, "resolveGrokSession").mockResolvedValue({ path, pid: 1 }));
      const grok = { pane_id: "w1:p1", workspace_id: "w1", tab_id: "w1:t1", agent_status: "idle", agent: "grok", agent_session: { agent: "grok", kind: "id", source: "herdr:grok", value: "s1" } } as unknown as HerdrPane;
      await h.status.taskAgents.refresh([grok]);
      expect(h.status.taskAgents.countOf("w1:p1")).toBe(1);
      bound.mockReturnValue(at + 30_000); setSystemTime(Date.now() + 30_000);
      await h.status.taskAgents.refresh([grok]); h.status.taskAgents.poll();
      expect(h.status.taskAgents.countOf("w1:p1")).toBe(0);
      appendFileSync(path, update(35_000, tasks(["new", 35_000]))); h.status.taskAgents.poll();
      expect(h.status.taskAgents.countOf("w1:p1")).toBe(1);
    }));
});

describe("the status hub's agy tasks", () => {
  const agyPane = { pane_id: "w1:p1", workspace_id: "w1", tab_id: "w1:t1", agent_status: "idle", agent: "agy" };
  const agyStep = (type: string, status: string, offset: number, content: string) =>
    line({ step_index: offset, source: type === "USER_INPUT" ? "USER_EXPLICIT" : "MODEL", type, status, created_at: ts(offset), content });
  const writeAgyStart = (name: string, taskId: string) => {
    const path = join(root, name);
    writeFileSync(path, agyStep("USER_INPUT", "DONE", 0, "deploy it") + agyStep("GENERIC", "RUNNING", 10, `Tool is running as a background task with task id: ${taskId}\nTask Description: gh run watch 1`));
    return path;
  };

  it("lists an hour-old agy command after bridge restart without a fresh Waiting alert", () =>
    withScope(async (s) => {
      const path = join(root, "agy-bridge-restart.jsonl");
      writeFileSync(path, line({ step_index: 1, type: "GENERIC", status: "RUNNING", created_at: ts(-3_600_000), content: "Tool is running as a background task with task id: s1/task-2" }));
      const h = hub();
      s.spy(spyOn(agyStore, "resolveAgyStore").mockResolvedValue({ root, session: "s1", path, pid: 1, started: "x" }));
      s.spy(spyOn(processStart, "processStartUpperBoundAsync").mockResolvedValue(null));
      await boot(h, agyPane);
      await h.status.taskAgents.refresh([agyPane as HerdrPane]);
      const result = (await h.snapshot()).panes[0]!;
      expect([result.background_tasks, result.background_wait === true, h.alerts.includes("working")]).toEqual([1, false, false]);
    }));

  it("seeds an already resting pane without inventing a rest on a delayed first scan", () =>
    withScope(async (s) => {
      const path = join(root, "grok-old-task.jsonl");
      writeFileSync(path, line({ timestamp: (at - 720_000) / 1000, params: { update: { sessionUpdate: "background_tasks", tasks: [{ task_id: "server", status: "running", started_at: ts(-720_000) }] } } }));
      const h = hub();
      const store = s.spy(spyOn(grokStore, "resolveGrokSession").mockResolvedValue(null));
      s.spy(spyOn(processStart, "processStartLowerBound").mockReturnValue(at - 750_000));
      const pane = { pane_id: "w1:p1", workspace_id: "w1", tab_id: "w1:t1", agent: "grok", agent_status: "idle", agent_session: { agent: "grok", kind: "id", source: "herdr:grok", value: "s1" } };
      await boot(h, pane);
      store.mockResolvedValue({ path, pid: 1 });
      await h.status.taskAgents.track(pane as HerdrPane);
      const result = (await h.snapshot()).panes[0]!;
      expect([result.background_tasks, result.background_wait === true]).toEqual([1, false]);
    }));

  it("holds an unseen turn that replaces a task without increasing the running count", () =>
    withScope(async (s) => {
      s.defer(() => setSystemTime());
      const path = join(root, "agy-replacement.jsonl");
      const step = (type: string, status: string, offset: number, content: string) => line({ step_index: offset, type, status, created_at: ts(offset), content });
      const start = (t: number, n: number) => step("GENERIC", "RUNNING", t, `Tool is running as a background task with task id: s1/task-${n}`);
      writeFileSync(path, step("USER_INPUT", "DONE", 0, "first"));
      const h = hub();
      s.spy(spyOn(agyStore, "resolveAgyStore").mockResolvedValue({ root, session: "s1", path, pid: 1, started: "x" }));
      s.spy(spyOn(processStart, "processStartUpperBoundAsync").mockResolvedValue(null));
      setSystemTime(at + 1000);
      await boot(h, agyPane);
      await h.status.taskAgents.refresh([agyPane as HerdrPane]);
      appendFileSync(path, start(900, 2));
      h.status.taskAgents.poll();
      expect((await h.snapshot()).panes[0]?.background_wait).toBe(true);
      setSystemTime(at + 2000);
      appendFileSync(path, step("USER_INPUT", "DONE", 1900, "second") + step("SYSTEM_MESSAGE", "DONE", 1901, '[Message] sender=s1/task-2 content=Task id "s1/task-2" finished') + start(1902, 3));
      h.status.taskAgents.poll();
      const result = (await h.snapshot()).panes[0]!;
      expect([result.background_tasks, result.background_wait]).toEqual([1, true]);
    }));

  it("holds an agy turn that ended on its background task, and alerts its finish once the task's turn ends", () =>
    withScope(async (s) => {
      const path = writeAgyStart("agy-transcript.jsonl", "s1/task-2");
      const h = hub();
      s.spy(spyOn(agyStore, "resolveAgyStore").mockResolvedValue({ root, session: "s1", path, pid: 1, started: "x" }));
      s.spy(spyOn(processStart, "processStartUpperBoundAsync").mockResolvedValue(null));
      await boot(h, agyPane);
      await h.status.taskAgents.refresh([agyPane as HerdrPane]);
      handlers.onStatus("w1:p1", "working", "agy"); handlers.onStatus("w1:p1", "idle", "agy");
      expect(h.last()).toEqual({ status: "done", tasks: 1, bg: true });
      expect(h.alerts.at(-1)).toBe("working");
      appendFileSync(path, agyStep("SYSTEM_MESSAGE", "DONE", 20, '[Message] sender=s1/task-2 content=Task id "s1/task-2" finished'));
      h.status.taskAgents.poll();
      handlers.onStatus("w1:p1", "working", "agy"); handlers.onStatus("w1:p1", "idle", "agy");
      expect(h.last()).toEqual({ status: "done", tasks: 0, bg: false });
      expect(h.alerts.at(-1)).toBe("done");
    }));

  it("holds an agy turn that ended on its task though its session was not found a moment before, and through one lookup that fails after (#3502)", () =>
    withScope(async (s) => {
      s.defer(() => setSystemTime());
      const path = writeAgyStart("agy-late-transcript.jsonl", "s2/task-2");
      const h = hub();
      const store = s.spy(spyOn(agyStore, "resolveAgyStore").mockResolvedValue(null));
      const begun: Promise<void>[] = [];
      const track = h.status.taskAgents.track.bind(h.status.taskAgents);
      s.spy(spyOn(processStart, "processStartUpperBoundAsync").mockResolvedValue(null));
      s.spy(spyOn(h.status.taskAgents, "track").mockImplementation((...args) => { const done = track(...args); begun.push(done); return done; }));
      const looked = async () => { await h.settle(); await Promise.all(begun.splice(0)); };
      setSystemTime(Date.now());
      await boot(h, agyPane); await looked();
      h.herdrSays({ ...agyPane, agent_status: "working" }); handlers.onStatus("w1:p1", "working", "agy"); await looked();
      expect(store).toHaveBeenCalledTimes(2);
      store.mockResolvedValue({ root, session: "s2", path, pid: 1, started: "x" });
      await h.snapshot(); await looked();
      expect(store).toHaveBeenCalledTimes(2);
      h.herdrSays(agyPane); handlers.onStatus("w1:p1", "idle", "agy"); await looked();
      expect(store).toHaveBeenCalledTimes(3);
      expect(h.last()).toEqual({ status: "done", tasks: 1, bg: true });
      expect(h.alerts.at(-1)).toBe("working");
      const alerted = h.alerts.length;
      store.mockResolvedValue(null); setSystemTime(Date.now() + 30_000);
      await h.snapshot(); await looked();
      expect(store).toHaveBeenCalledTimes(4);
      expect(h.last()).toEqual({ status: "done", tasks: 1, bg: true });
      expect(h.alerts).toHaveLength(alerted);
    }));
});

// --- Claude rest evidence regressions (#2072) ---

describe("Claude rest evidence regressions (#2072)", () => {
  it.each<{
    name: string;
    run: (h: ClaudeFixture) => Promise<void> | void;
    last?: { status: string; tasks: number; bg: boolean };
    status?: string;
    current: string;
    nextNull?: boolean;
    alert?: string;
    snapshot?: Record<string, unknown>;
  }>([
    {
      name: "keeps a new terminal turn working before the next transcript entry",
      run: (h) => { h.rest(); h.poll(); handlers.onStatus(h.pane.pane_id, "idle", "claude"); handlers.onStatus(h.pane.pane_id, "working", "claude"); h.poll(); enqueue(h); },
      last: { status: "working", tasks: 1, bg: false }, current: "working", nextNull: true,
    },
    {
      name: "keeps working when the next user record is incomplete",
      run: (h) => { h.rest(); appendFileSync(h.path, '{"type":"user","message":{"content":"next'); h.poll(); },
      status: "working", current: "working",
    },
    {
      name: "announces a rest first discovered by a snapshot",
      run: (h) => { h.rest(); },
      last: { status: "done", tasks: 1, bg: true }, snapshot: { agent_status: "done", background_tasks: 1, background_wait: true }, current: "done", alert: "working",
    },
    {
      name: "keeps Codex working when the previous Claude transcript ends",
      run: (h) => { handlers.onStatus(h.pane.pane_id, "working", "codex"); h.rest(); h.poll(); },
      status: "working", current: "working", alert: "working",
    },
    {
      name: "keeps working when an oversized next user record is skipped",
      run: (h) => { h.rest(); h.poll(); append(h.path, { type: "user", message: { role: "user", content: "x".repeat(9 * 1024 * 1024) } }); h.poll(); },
      status: "working", current: "working",
    },
    {
      name: "keeps working when a /loop wakeup fires before its turn writes anything else",
      run: (h) => { h.rest(); h.poll(); expect(h.last().status).toBe("done"); fires(h.path); h.poll(); enqueue(h); },
      status: "working", current: "working", nextNull: true,
    },
    {
      name: "retains raw working evidence across collector snapshot replay",
      run: async (h) => {
        h.rest(); h.poll();
        const pane = (await collectorSnapshot()).panes[0];
        if (pane === undefined) throw new Error("Missing fixture pane");
        handlers.onStatus(pane.pane_id, pane.agent_status, "claude", { before: "working", agent: "claude" });
        h.next(); h.poll();
      },
      status: "working", current: "working",
    },
    {
      name: "announces a child ending when a snapshot reads it first",
      run: (h) => { h.rest(); h.poll(); append(h.child, endTurnRec(500, { isSidechain: true })); },
      last: { status: "done", tasks: 0, bg: true }, snapshot: { agent_status: "done" }, current: "done", alert: "working",
    },
    {
      name: "invalidates old rest when a chat send succeeds before transcript logging",
      run: (h) => { h.rest(); h.poll(); noteSubmitted(h.pane.pane_id, "next"); },
      last: { status: "working", tasks: 1, bg: false }, snapshot: { agent_status: "working" }, current: "working",
    },
  ])("$name", async ({ run, last, status, current, nextNull, alert, snapshot }) => {
    const h = await workingClaude();
    await run(h);
    const snap = snapshot ? await h.snapshot() : undefined;
    if (last) expect(h.last()).toEqual(last);
    if (status) expect(h.last().status).toBe(status);
    if (snapshot) expect(snap?.panes[0]).toMatchObject(snapshot);
    expect(h.pending.current(h.pane.pane_id)).toBe(current);
    if (nextNull) expect(h.pending.next(h.pane.pane_id)).toBeNull();
    if (alert) expect(h.alerts.at(-1)).toBe(alert);
  });
});

// --- /loop wakeups & background task notices (#3494) ---

describe("a /loop wakeup that fires at a Claude pane herdr reads at rest (#3494)", () => {
  const assertHeld = (h: Pick<ClaudeFixture, "status" | "pending" | "pane">, held: boolean, opts?: { fresh?: boolean; checkCurrent?: boolean }) => {
    const id = h.pane.pane_id;
    expect(h.status.queueHeld(id, opts?.fresh ?? false)).toBe(held);
    if (opts?.checkCurrent) {
      if (held) expect(h.pending.current(id)).toBe("working");
      else expect(h.pending.current(id)).not.toBe("working");
    }
    if (held) expect(h.pending.next(id)).toBeNull();
    else expect(h.pending.next(id)).not.toBeNull();
  };

  const restarted = async (opts: { drained?: string[]; beforeBoot?: (old: ClaudeFixture) => void; poll?: boolean } = {}) => {
    const old = await workingClaude();
    old.rest();
    opts.beforeBoot?.(old);
    const h = hub(old.path, undefined, opts.drained ? (paneId) => { opts.drained!.push(paneId); } : undefined);
    await boot(h, old.pane);
    if (opts.poll ?? true) h.poll();
    return { ...h, path: old.path, pane: old.pane, next: old.next };
  };

  it.each([
    { label: "fire", trigger: fires },
    { label: "prompt of the notice's turn", trigger: notices },
  ])("holds the queue from the $label to the resumed turn's rest, whatever herdr reads meanwhile", async ({ trigger }) => {
    const h = await rested();
    const id = h.pane.pane_id;
    enqueue(h);
    expect(h.pending.next(id)).not.toBeNull();
    const shown = h.last().status;
    trigger(h.path); h.poll();
    expect(h.last().status).toBe(shown);
    assertHeld(h, true, { checkCurrent: true });
    expect((await h.snapshot()).panes[0]?.agent_status).toBe(shown);
    handlers.onStatus(id, "idle", "claude");
    assertHeld(h, true);
    turnEnds(h.path); h.poll();
    expect(h.pending.current(id)).toBe(shown);
    assertHeld(h, false);
  });

  it("tells the queue when a replay that changes nothing is the first to read the resumed turn's rest", async () => {
    const h = await rested();
    enqueue(h); fires(h.path); h.poll();
    expect(h.pending.next(h.pane.pane_id)).toBeNull();
    turnEnds(h.path);
    handlers.onStatus(h.pane.pane_id, "idle", "claude", { before: "done", agent: "claude" });
    assertHeld(h, false, { checkCurrent: true });
  });

  it.each([
    {
      name: "tells the queue when the read a status report makes of the pane's work is the first to find the resumed turn's rest",
      held: false,
      setup: (h: ClaudeFixture) => { fires(h.path); resumes(h.path); h.poll(); enqueue(h); expect(h.pending.next(h.pane.pane_id)).toBeNull(); },
      onPoll: (h: ClaudeFixture) => turnEnds(h.path),
    },
    {
      name: "holds the queue from the read a status report makes of the pane's work, when that is the first to find the fire",
      held: true,
      setup: (h: ClaudeFixture) => { enqueue(h); expect(h.pending.next(h.pane.pane_id)).not.toBeNull(); },
      onPoll: (h: ClaudeFixture) => fires(h.path),
    },
  ])("$name", ({ held, setup, onPoll }) =>
    withScope(async (s) => {
      const drained: string[] = [];
      const h = await rested(drained);
      setup(h);
      s.spy(spyOn(h.status.gjc, "poll").mockImplementationOnce(async () => { onPoll(h); }));
      const told = drained.length;
      handlers.onStatus(h.pane.pane_id, "idle", "claude");
      assertHeld(h, held, { checkCurrent: true });
      if (!held) expect(drained.slice(told).at(-1)).toBe(h.pane.pane_id);
    }));

  it.each([
    { label: "loop fire", trigger: (p: string) => { fires(p); resumes(p); }, expectWorkingIdleCheck: true },
    { label: "background task notice", trigger: notices, expectWorkingIdleCheck: false },
  ])("keeps the queue held when herdr tells the resumed turn ($label) and then reads the pane at rest with no rest written, until the hold's time is up", ({ trigger, expectWorkingIdleCheck }) =>
    withClock(async (from) => {
      const drained: string[] = [];
      const h = await rested(drained);
      const id = h.pane.pane_id;
      trigger(h.path); h.poll(); enqueue(h);
      expect(h.pending.next(id)).toBeNull();
      says(h, "working");
      expect(h.last().status).toBe("working");
      if (expectWorkingIdleCheck) expect(h.pending.next(id)).toBeNull();
      setSystemTime(from + 10_000); says(h, "idle");
      expect(h.last().status).not.toBe("working");
      assertHeld(h, true, { checkCurrent: true });
      setSystemTime(from + 59_000); h.poll();
      expect(h.pending.next(id)).toBeNull();
      const told = drained.length;
      setSystemTime(from + 61_000); h.poll();
      expect(drained.slice(told)).toEqual([id]);
      assertHeld(h, false, { checkCurrent: true });
    }));

  it.each(["the timer's poll", "a replay that changes nothing", "a status herdr reports", "a send's own read of the hold"] as const)(
    "tells the queue that the hold's time is up when %s is the first to find it so", (first) =>
      withClock(async (from) => {
        const drained: string[] = [];
        const h = await rested(drained);
        const id = h.pane.pane_id;
        fires(h.path); h.poll(); enqueue(h);
        expect(h.pending.current(id)).toBe("working");
        setSystemTime(from + 61_000);
        expect(h.pending.next(id)).toBeNull();
        const told = drained.length;
        if (first === "the timer's poll") h.poll();
        else if (first === "a replay that changes nothing") handlers.onStatus(id, "idle", "claude", { before: "done", agent: "claude" });
        else if (first === "a status herdr reports") handlers.onStatus(id, "idle", "claude");
        else expect(h.status.queueHeld(id, true)).toBe(false);
        expect(drained.slice(told).at(-1)).toBe(id);
        expect(h.pending.current(id)).not.toBe("working");
        expect(h.pending.next(id)).not.toBeNull();
        const after = drained.length;
        h.poll();
        expect(drained.slice(after)).toEqual([]);
      }));

  // Scenarios that establish a hold through late/reordered herdr words or restarts, then release at turnEnds.
  type HoldScenario = {
    name: string;
    init?: () => Promise<Pick<ClaudeFixture, "status" | "pending" | "pane" | "path" | "herdrSays" | "poll" | "snapshot" | "last" | "next">>;
    hold: (h: Pick<ClaudeFixture, "status" | "pending" | "pane" | "path" | "herdrSays" | "poll" | "snapshot" | "last" | "next">) => Promise<void> | void;
    freshHold?: boolean;
    checkCurrent?: boolean;
    skipRelease?: boolean;
  };
  it.each<HoldScenario>([
    {
      name: "holds the queue though herdr told the resumed turn a moment before Claude wrote its fire",
      hold: (h) => { says(h, "working"); fires(h.path); h.poll(); enqueue(h); expect(h.last().status).toBe("working"); expect(h.pending.next(h.pane.pane_id)).toBeNull(); says(h, "idle"); },
    },
    {
      name: "holds the queue when herdr took its working word back before the fire was written",
      hold: (h) => { handlers.onStatus(h.pane.pane_id, "working", "claude"); handlers.onStatus(h.pane.pane_id, "idle", "claude"); fires(h.path); h.poll(); enqueue(h); },
      skipRelease: true,
    },
    {
      name: "keeps the queue held through herdr's late words for the turn before the fire, and through its words for the wakeup's own turn",
      hold: (h) => { h.next(); turnEnds(h.path); fires(h.path); h.poll(); enqueue(h); expect(h.status.queueHeld(h.pane.pane_id, false)).toBe(true); says(h, "working"); says(h, "idle"); assertHeld(h, true); says(h, "working"); expect(h.pending.next(h.pane.pane_id)).toBeNull(); says(h, "idle"); },
    },
    ...(["a poll before herdr's late words", "no poll before them"] as const).map((order): HoldScenario => ({
      name: `keeps the queue held through herdr's late words when the turn before the fire stopped on a permission prompt herdr told in time (${order})`,
      freshHold: true,
      hold: (h) => {
        enqueue(h); h.next(); says(h, "working"); says(h, "blocked"); turnEnds(h.path); fires(h.path); resumes(h.path);
        if (order === "a poll before herdr's late words") { h.poll(); expect(h.status.queueHeld(h.pane.pane_id, false)).toBe(true); }
        says(h, "working"); says(h, "idle");
      },
    })),
    {
      name: "keeps the queue held when herdr's late working for the turn before the fire is heard twice: in a snapshot, then in its event",
      hold: async (h) => {
        h.next(); turnEnds(h.path); fires(h.path); h.poll(); enqueue(h);
        expect(h.status.queueHeld(h.pane.pane_id, false)).toBe(true);
        h.herdrSays({ ...h.pane, agent_status: "working" }); await h.snapshot();
        handlers.onStatus(h.pane.pane_id, "working", "claude");
        expect(h.status.queueHeld(h.pane.pane_id, false)).toBe(true);
        says(h, "idle");
      },
    },
    {
      name: "keeps the queue held through herdr's late words though a snapshot looked the pane's session up again since its rest word",
      hold: (h) => withClock(async (from) => {
        setSystemTime(from + 5000); await h.snapshot();
        h.next(); turnEnds(h.path); fires(h.path); h.poll(); enqueue(h);
        expect(h.status.queueHeld(h.pane.pane_id, false)).toBe(true);
        handlers.onStatus(h.pane.pane_id, "working", "claude"); handlers.onStatus(h.pane.pane_id, "idle", "claude");
      }),
    },
    ...(["after the fire was read", "before the fire was written"] as const).map((heard): HoldScenario => ({
      name: `keeps the queue held through herdr's late words for the turn before the fire on a server that heard no rest word of herdr's in an event, its working heard ${heard}`,
      init: () => restarted(),
      hold: (h) => {
        enqueue(h); expect(h.pending.next(h.pane.pane_id)).not.toBeNull();
        h.next(); turnEnds(h.path);
        if (heard === "after the fire was read") { fires(h.path); h.poll(); expect(h.status.queueHeld(h.pane.pane_id, false)).toBe(true); }
        says(h, "working");
        if (heard === "before the fire was written") { fires(h.path); h.poll(); }
        says(h, "idle");
      },
    })),
    {
      name: "holds the queue on the second of two loops due together, whose prompt follows the first loop turn's rest with no fire",
      hold: (h) => { fires(h.path); fires(h.path); resumes(h.path); h.poll(); enqueue(h); expect(h.status.queueHeld(h.pane.pane_id, false)).toBe(true); says(h, "working"); expect(h.pending.next(h.pane.pane_id)).toBeNull(); turnEnds(h.path); resumes(h.path); h.poll(); says(h, "idle"); },
    },
    {
      name: "holds the queue on the second loop's turn when herdr's working for the first, heard before that one's rest, still waited for a turn",
      init: () => workingClaude(),
      hold: (h) => { enqueue(h); (h as ClaudeFixture).rest(); fires(h.path); fires(h.path); resumes(h.path); says(h, "idle"); assertHeld(h, true); says(h, "working"); expect(h.pending.next(h.pane.pane_id)).toBeNull(); turnEnds(h.path); resumes(h.path); h.poll(); says(h, "idle"); },
    },
    {
      name: "holds the queue on a fire written a moment before the server first reads the pane's transcript",
      init: () => restarted({ beforeBoot: (old) => fires(old.path, Date.now()), poll: false }),
      checkCurrent: true,
      hold: (h) => { enqueue(h); },
    },
    {
      name: "keeps the queue held through herdr's idle word for the turn the notice came during, when the notice's turn began at that turn's rest",
      init: () => workingClaude(),
      checkCurrent: true,
      hold: (h) => { enqueue(h); taskEnds(h.path); (h as ClaudeFixture).rest(); noticeTurn(h.path); says(h, "idle"); },
    },
  ])("$name", async ({ init, hold, freshHold, checkCurrent, skipRelease }) => {
    const h = await (init ?? rested)();
    await hold(h);
    assertHeld(h, true, { fresh: freshHold, checkCurrent });
    if (!skipRelease) { turnEnds(h.path); h.poll(); assertHeld(h, false); }
  });

  const expectExpiredDrain = (h: Pick<ClaudeFixture, "status" | "pending" | "pane" | "poll">, drained: string[], atMs: number) => {
    const id = h.pane.pane_id;
    const told = drained.length;
    setSystemTime(atMs);
    expect(h.status.queueHeld(id, false)).toBe(false);
    h.poll();
    expect(drained.slice(told)).toEqual([id]);
    expect(h.pending.next(id)).not.toBeNull();
  };

  it("holds on the first wakeup after a server start as on any other: to its turn's rest or its time, though herdr tells that turn", async () => {
    const drained: string[] = [];
    const h = await restarted({ drained });
    const id = h.pane.pane_id;
    enqueue(h); fires(h.path); h.poll();
    expect(h.status.queueHeld(id, false)).toBe(true);
    says(h, "working"); expect(h.pending.next(id)).toBeNull();
    says(h, "idle"); assertHeld(h, true);
    await withClock((from) => {
      expectExpiredDrain(h, drained, from + 60_000);
      fires(h.path, at + 4000 + 5 * 60_000); h.poll();
      expect(h.status.queueHeld(id, false)).toBe(true);
      says(h, "working"); says(h, "idle"); assertHeld(h, true);
      turnEnds(h.path); h.poll(); assertHeld(h, false);
    });
  });

  it("holds the queue from the snapshot a send reads the pane with, before the timer's poll", async () => {
    const h = await rested();
    fires(h.path); await h.snapshot();
    expect(h.status.queueHeld(h.pane.pane_id, false)).toBe(true);
    expect(h.pending.current(h.pane.pane_id)).toBe("working");
  });

  it("holds nothing of the queue once herdr names another agent in the pane, though the Claude session it had still holds", async () => {
    const h = await rested();
    const id = h.pane.pane_id;
    fires(h.path); h.poll();
    expect(h.status.queueHeld(id, false)).toBe(true);
    expect(h.status.queueHeld(id, true)).toBe(true);
    handlers.onStatus(id, "idle", "codex");
    enqueue(h);
    expect(h.status.claudeAgents.loopHolds(id)).toBe(true);
    assertHeld(h, false, { checkCurrent: true });
    expect(h.status.queueHeld(id, true)).toBe(false);
  });

  it("tells the queue herdr's blocked through the hold: only a pane herdr reads at rest is held as one at work", async () => {
    const h = await rested();
    const id = h.pane.pane_id;
    fires(h.path); resumes(h.path); h.poll(); enqueue(h);
    expect(h.pending.current(id)).toBe("working");
    says(h, "blocked");
    expect(h.status.claudeAgents.loopHolds(id)).toBe(true);
    expect(h.pending.current(id)).toBe("blocked");
    expect(h.pending.next(id)).toBeNull();
    says(h, "idle");
    expect(h.pending.current(id)).toBe("working");
    expect(h.pending.next(id)).toBeNull();
  });

  it("lets the queue go when herdr never tells the resumed turn, however long nothing is written", () =>
    withClock(async (from) => {
      const drained: string[] = [];
      const h = await rested(drained);
      const id = h.pane.pane_id;
      const shown = h.last().status;
      fires(h.path); h.poll(); enqueue(h);
      setSystemTime(from + 6000); h.poll(); assertHeld(h, true);
      expectExpiredDrain(h, drained, from + 10 * 60_000);
      expect(h.last().status).toBe(shown);
      expect(h.pending.current(id)).toBe(shown);
    }));

  it("holds nothing on a fire the server finds written long before it starts", async () => {
    const h = await restarted({ beforeBoot: (old) => fires(old.path, Date.now() - 10 * 60_000) });
    enqueue(h);
    expect(h.status.queueHeld(h.pane.pane_id, false)).toBe(false);
    expect(h.pending.current(h.pane.pane_id)).toBe("idle");
    expect(h.pending.next(h.pane.pane_id)).not.toBeNull();
  });

  it("lets a fire found as the server starts hold only for what is left of its time", () =>
    withClock(async (from) => {
      const drained: string[] = [];
      const h = await restarted({ drained, beforeBoot: (old) => fires(old.path, from - 30_000), poll: false });
      enqueue(h);
      setSystemTime(from + 29_000); h.poll(); assertHeld(h, true);
      expectExpiredDrain(h, drained, from + 31_000);
    }));

  it("goes by herdr's status alone while the pane's transcript is not found, and holds from the lookup that finds it", () =>
    withScope(async (s) => {
      s.defer(() => setSystemTime());
      const old = await workingClaude();
      const id = old.pane.pane_id;
      old.rest(); fires(old.path, Date.now());
      const h = hub(old.path);
      const lookup = s.spy(spyOn(conversation, "claudePaneSession").mockResolvedValue(null));
      await boot(h, old.pane);
      enqueue({ pending: h.pending, pane: old.pane });
      expect(h.status.claudeAgents.sessionOf(id)).toBeNull();
      expect(h.status.queueHeld(id, true)).toBe(false);
      expect(h.pending.current(id)).toBe("idle");
      expect(h.pending.next(id)).not.toBeNull();
      const looked = lookup.mock.calls.length;
      lookup.mockResolvedValue({ path: old.path, startedAt: null, pid: null });
      await h.snapshot();
      expect(lookup.mock.calls.length).toBe(looked);
      expect(h.status.queueHeld(id, true)).toBe(false);
      setSystemTime(Date.now() + 5000); await h.snapshot();
      expect(lookup.mock.calls.length).toBe(looked + 1);
      assertHeld({ status: h.status, pending: h.pending, pane: old.pane }, true, { checkCurrent: true });
      turnEnds(old.path); h.poll();
      assertHeld({ status: h.status, pending: h.pending, pane: old.pane }, false);
    }));

  describe("a pane with no wakeup goes as before", () => {
    it("is told nothing at a replay that changes nothing: the queue stays as a delivery's own look at the pane left it", async () => {
      const drained: string[] = [];
      const h = await rested(drained);
      const id = h.pane.pane_id;
      enqueue(h);
      h.pending.observe(id, "working", h.pending.mark(id));
      expect(h.pending.next(id)).toBeNull();
      const told = drained.length;
      handlers.onStatus(id, "idle", "claude", { before: "done", agent: "claude" });
      expect(drained.slice(told)).toEqual([]);
      expect(h.pending.current(id)).toBe("working");
      expect(h.pending.next(id)).toBeNull();
    });

    it("places herdr's working after a permission prompt past that prompt: a turn it may tell holds the pane at work", async () => {
      const h = await rested();
      enqueue(h); h.next(); says(h, "blocked"); turnEnds(h.path); says(h, "working"); h.poll();
      expect(h.last().status).toBe("working");
      expect(h.pending.current(h.pane.pane_id)).toBe("working");
      expect(h.pending.next(h.pane.pane_id)).toBeNull();
    });

    it("answers a send's own read of the hold for a self-resumed turn alone: a busy signal's hold is asked where it was", () =>
      withClock(async (from) => {
        const h = await rested();
        const id = h.pane.pane_id;
        says(h, "working"); setSystemTime(from + 6000); h.poll();
        expect(h.status.claudeAgents.holdsQueue(id)).toBe(true);
        expect(h.status.queueHeld(id, false)).toBe(true);
        expect(h.status.queueHeld(id, true)).toBe(false);
      }));
  });

  it("shows a notice's turn begun under a background subagent's spinner at work, and at rest on that subagent again, as before", async () => {
    const h = await restedWorking();
    const id = h.pane.pane_id;
    expect(h.last()).toEqual({ status: "done", tasks: 1, bg: true });
    enqueue(h); expect(h.pending.next(id)).not.toBeNull();
    notices(h.path); h.poll();
    expect(h.last()).toEqual({ status: "working", tasks: 1, bg: false });
    expect(h.pending.current(id)).toBe("working");
    expect(h.pending.next(id)).toBeNull();
    expect(h.status.claudeAgents.holdsQueue(id)).toBe(false);
    turnEnds(h.path); h.poll();
    expect(h.last()).toEqual({ status: "done", tasks: 1, bg: true });
    expect(h.status.queueHeld(id, false)).toBe(false);
    expect(h.pending.current(id)).toBe("done");
    expect(h.pending.next(id)).not.toBeNull();
  });

  describe("with the bridge's own delivery", () => {
    const spies: { mockRestore(): void }[] = [];
    afterEach(() => { for (const spy of spies.splice(0)) spy.mockRestore(); });

    async function delivering(keys: "a stand-in" | "herdr's own client" = "a stand-in") {
      const d = await createDelivery(spies, { keys });
      d.h.rest(); d.h.poll(); says(d.h, "idle");
      return d;
    }
    const wakes = (h: Pick<ClaudeFixture, "path" | "herdrSays" | "pane">, told: boolean) => {
      fires(h.path); if (told) { resumes(h.path); says(h, "working"); }
    };
    const rests = (h: Pick<ClaudeFixture, "path" | "herdrSays" | "pane" | "poll">, told: boolean) => {
      turnEnds(h.path); if (told) says(h, "idle"); else h.poll();
    };
    const HERDR: { told: boolean; herdr: string }[] = [
      { told: false, herdr: "herdr not telling the resumed turn yet" },
      { told: true, herdr: "herdr telling the resumed turn at once" },
    ];
    const BEFORE_PASTE = {
      "queued behind a turn": ["its read of Claude's input box", "its check for a masked prompt, the last read before the paste"],
      "typed at once": ["its look at the pane", "its read of Claude's input box", "its check for a masked prompt, the last read before the paste"],
    } as const;
    type Sent = keyof typeof BEFORE_PASTE;
    const sends = async (d: Delivery, sentMode: Sent, id: number, text: string, ready: () => void, only = false) => {
      const extra = only ? { agent_only: true } : {};
      if (sentMode === "typed at once") { ready(); await d.submit(id, text, extra); return; }
      d.h.next(); says(d.h, "working");
      await d.submit(id, text, extra);
      ready();
      turnEnds(d.path); says(d.h, "idle");
    };

    it.each(["claude", "codex"] as const)("sends queued input for %s on herdr readiness, not on the failure notice", async (agent) => {
      const d = await delivering();
      const id = d.pane.pane_id;
      says(d.h, "working", agent);
      d.h.status.hookTurn(id, agent, { turn: "began", prompt: "u1" });
      await d.submit(91, "not yet");
      expect(d.waiting()).toEqual(["queued"]);
      d.h.status.hookTurn(id, agent, { turn: "ended", prompt: "u1", failed: true });
      await expectDelivery(d, [], ["queued"]);
      if (agent === "codex") d.h.status.hookTurn(id, agent, { turn: "began", prompt: "u2" });
      says(d.h, "idle", agent);
      await expectDelivery(d, sent("not yet"), []);
    });

    it.each([
      { label: "wakeup fires", trigger: fires, id: 11 },
      { label: "notice's turn begins", trigger: notices, id: 31 },
    ])("keeps a message sent as the $label waiting, and types it at the resumed turn's rest", async ({ trigger, id }) => {
      const d = await delivering();
      trigger(d.path); await d.submit(id, "wait");
      await expectDelivery(d, [], ["queued"]);
      turnEnds(d.path); d.h.poll();
      await expectDelivery(d, sent("wait"), []);
    });

    it("refuses the automatic send of a queued message while the fire holds, though the queue was told the pane rests", async () => {
      const d = await delivering();
      fires(d.path); d.h.poll(); await d.submit(12, "first");
      d.delivery.pending.status(d.pane.pane_id, "done"); d.delivery.drainPending(d.pane.pane_id);
      await expectDelivery(d, [], ["queued"]);
    });

    it.each([
      { label: "pastes nothing when the wakeup fires after the delivery's hold check, while it reads Claude's input box", mode: "queued behind a turn" as Sent, id: 13, text: "later" },
      { label: "queues a message typed at once when the wakeup fires after its hold check, before its paste", mode: "typed at once" as Sent, id: 15, text: "soon" },
    ])("$label", async ({ mode, id, text }) => {
      const d = await delivering();
      const fired = { yet: false };
      await sends(d, mode, id, text, () => {
        if (mode === "queued behind a turn") expect(d.waiting()).toEqual(["queued"]);
        d.asked.length = 0;
        d.on.read = () => { if (d.asked.length > 0 && !fired.yet) { fired.yet = true; fires(d.path); } };
      });
      await expectDelivery(d, [], ["queued"]);
      expect(fired.yet).toBe(true);
      if (mode === "typed at once") {
        expect(d.results()).toMatchObject([{ id, ok: true, pending: { state: "queued" } }]);
        expect(d.results()[0]?.typed_now).toBeUndefined();
      }
      turnEnds(d.path); d.h.poll();
      await expectDelivery(d, sent(text), []);
    });

    it.each((Object.keys(BEFORE_PASTE) as Sent[]).flatMap((sentMode) => BEFORE_PASTE[sentMode].flatMap((during, idx) => HERDR.map((word) => ({ sent: sentMode, during, read: idx + 1, ...word })))))(
      "pastes nothing for a message $sent when the wakeup fires before its paste, during $during ($herdr)", async ({ sent: sentMode, read, told }) => {
        const d = await delivering();
        const fired = { yet: false };
        let reads = 0;
        await sends(d, sentMode, 22, "early", () => {
          d.asked.length = 0;
          d.on.read = () => { if (d.asked.length > 0 && ++reads === read) { fired.yet = true; wakes(d.h, told); } };
        });
        await expectDelivery(d, [], ["queued"]);
        expect(fired.yet).toBe(true);
        if (sentMode === "typed at once") expect(d.results()).toMatchObject([{ id: 22, ok: true, pending: { state: "queued" } }]);
        rests(d.h, told);
        await expectDelivery(d, sent("early"), []);
      });

    it.each(Object.keys(BEFORE_PASTE) as Sent[])("reads the queue's hold from the transcript last of all before the paste, and again before the Enter, of a message %s", async (sentMode) => {
      const d = await delivering();
      await sends(d, sentMode, 23, "through", () => { d.steps.length = 0; });
      await expectDelivery(d, sent("through"));
      const paste = d.steps.indexOf("paste");
      const enter = d.steps.indexOf("keys");
      expect(d.steps.slice(paste - 1, paste + 1)).toEqual(["hold read now", "paste"]);
      expect(d.steps.slice(enter - 1)).toEqual(["hold read now", "keys", "hold read now"]);
      expect(d.steps.slice(d.steps.findIndex((step) => step.startsWith("hold")), paste).filter((step) => step === "screen")).toHaveLength(BEFORE_PASTE[sentMode].length);
    });

    it("leaves the queue at working by its own word when its check before the paste finds the hold, and tries no other send", async () => {
      const d = await delivering();
      let found = false; d.asked.length = 0;
      d.on.held = (fresh) => (found ||= fresh);
      await d.submit(21, "held");
      await expectDelivery(d, [], ["queued"]);
      expect(d.results()).toMatchObject([{ id: 21, ok: true, pending: { state: "queued" } }]);
      expect(d.delivery.pending.current(d.pane.pane_id)).toBe("working");
      expect(d.asked).toEqual([false, true]);
    });

    it.each(HERDR)("sends no Enter, nor a Ctrl+Enter, for a message typed at once when the wakeup fires as it is pasted ($herdr), and leaves the queue free", async ({ told }) => {
      const d = await delivering();
      d.on.paste = () => { delete d.on.paste; wakes(d.h, told); };
      await d.submit(14, "now");
      await expectDelivery(d, [pasted("now")], []);
      expect(d.results()).toMatchObject([{ id: 14, ok: false, code: "submit_changed" }]);
      rests(d.h, told);
      await d.submit(16, "after");
      await d.flush();
      expect(d.writes.slice(1)).toEqual(sent("after"));
    });

    it("still commits a message typed at once into a turn herdr tells as it is pasted: only the queue's hold stops its Enter", async () => {
      const d = await delivering();
      d.on.paste = () => { delete d.on.paste; d.h.next(); d.h.herdrSays({ ...d.pane, agent_status: "working" }); };
      await d.submit(17, "steer");
      await expectDelivery(d, sent("steer", "ctrl+enter"));
      expect(d.results()).toMatchObject([{ id: 17, ok: true }]);
    });

    it.each([
      ...HERDR.map(({ told, herdr: label }) => ({ label: `wakeup fires (${label})`, id: 18, text: "pasted", beforeRest: undefined, onPaste: (h: ClaudeFixture) => wakes(h, told), finish: (h: ClaudeFixture) => rests(h, told) })),
      { label: "notice's turn begins", id: 34, text: "pasted", beforeRest: undefined, onPaste: (h: ClaudeFixture) => notices(h.path), finish: (h: ClaudeFixture) => { turnEnds(h.path); h.poll(); } },
      { label: "notice's turn prompt lands during paste after idle", id: 36, text: "at the rest", beforeRest: (h: ClaudeFixture) => taskEnds(h.path), onPaste: (h: ClaudeFixture) => noticeTurn(h.path), finish: (h: ClaudeFixture) => { turnEnds(h.path); h.poll(); } },
    ])("leaves a paste uncommitted when $label between a queued message's paste and its Enter", async ({ id, text, beforeRest, onPaste, finish }) => {
      const d = await delivering();
      await sends(d, "queued behind a turn", id, text, () => {
        beforeRest?.(d.h);
        d.on.paste = () => { delete d.on.paste; onPaste(d.h); };
      });
      await expectDelivery(d, [pasted(text)], ["uncertain"]);
      finish(d.h);
      await expectDelivery(d, [pasted(text)]);
    });

    it.each(([
      { sent: "queued behind a turn" as Sent, during: "its last look at the pane", read: 1 },
      { sent: "queued behind a turn" as Sent, during: "its check for a masked prompt, the last read before the Enter", read: 2 },
      { sent: "typed at once" as Sent, during: "its last look at the pane", read: 1 },
      { sent: "typed at once" as Sent, during: "its check for a masked prompt, the last read before the Enter", read: 2 },
    ]).flatMap((each) => HERDR.map((word) => ({ ...each, ...word }))))(
      "sends no Enter for a message $sent when the wakeup fires after its paste, during $during ($herdr)", async ({ sent: sentMode, read, told }) => {
        const d = await delivering();
        const fired = { yet: false };
        let reads = 0;
        d.on.paste = () => { delete d.on.paste; d.on.read = () => { if (++reads === read) { fired.yet = true; wakes(d.h, told); } }; };
        await sends(d, sentMode, 20, "late", () => {});
        await expectDelivery(d, [pasted("late")], sentMode === "typed at once" ? [] : ["uncertain"]);
        expect(fired.yet).toBe(true);
        if (sentMode === "typed at once") expect(d.results()).toMatchObject([{ id: 20, ok: false, code: "submit_changed" }]);
      });

    it.each([
      ...(["queued behind a turn", "typed at once"] as const).flatMap((sentMode) => HERDR.flatMap((word) => ([
        { sent: sentMode, ...word, only: false, whose: "a message", left: "submit_changed", notice: false },
        { sent: sentMode, ...word, only: true, whose: "a message for an agent alone", left: "pasted_not_sent", notice: false },
      ] as const))),
      { sent: "typed at once" as const, told: false, herdr: "background task notice", only: false, whose: "a message", left: "submit_changed", notice: true },
    ])("sends no Enter for $whose $sent when the wakeup fires while its Enter's connection to herdr is being made ($herdr)", async ({ sent: sentMode, told, only, left, notice }) => {
      const d = await delivering("herdr's own client");
      if (only) {
        d.on.front = { pid: 41001, name: "claude", argv: ["claude"] };
        spies.push(spyOn(processStart, "processStartedAtAsync").mockResolvedValue(1000), spyOn(claudeStore, "claudeForegroundSession").mockResolvedValue(null));
      }
      const fired = { yet: false };
      d.on.paste = () => {
        delete d.on.paste;
        d.on.connect = () => { delete d.on.connect; fired.yet = true; if (notice) notices(d.path); else wakes(d.h, told); };
      };
      await sends(d, sentMode, notice ? 35 : 24, "last", () => {}, only);
      await expectDelivery(d, [pasted("last")], sentMode === "typed at once" ? [] : ["uncertain"]);
      expect(fired.yet).toBe(true);
      expect(d.steps.slice(-3)).toEqual(["hold read now", "keys", "hold read now"]);
      if (sentMode === "typed at once") {
        expect(d.results()).toMatchObject([{ id: notice ? 35 : 24, ok: false, code: left }]);
        if (!notice) {
          rests(d.h, told);
          await d.submit(25, "next", only ? { agent_only: true } : {});
          await d.flush();
          expect(d.writes.slice(1)).toEqual(sent("next"));
        }
      } else expect(d.delivery.pending.list(d.client, d.pane.pane_id)[0]?.error?.code).toBe(left);
    });

    it("sends no Enter for a queued message when a busy signal's hold comes up after its paste: the looks before the Enter ask for that hold where they did", () =>
      withClock(async (from) => {
        const d = await delivering();
        await sends(d, "queued behind a turn", 28, "behind", () => {
          d.on.paste = () => { delete d.on.paste; says(d.h, "working"); setSystemTime(from + 6000); d.h.poll(); };
        });
        await expectDelivery(d, [pasted("behind")], ["uncertain"]);
        expect(d.h.status.claudeAgents.holdsQueue(d.pane.pane_id)).toBe(true);
        expect(d.h.status.queueHeld(d.pane.pane_id, true)).toBe(false);
      }));

    it("types a message the person sends now though the wakeup's hold stands: only what is sent by itself waits for it", async () => {
      const d = await delivering();
      const id = d.pane.pane_id;
      fires(d.path); resumes(d.path); d.h.poll(); says(d.h, "working"); says(d.h, "idle");
      await d.submit(26, "now anyway");
      await expectDelivery(d, [], ["queued"]);
      expect(d.h.status.queueHeld(id, true)).toBe(true);
      const queued = d.delivery.pending.list(d.client, id)[0];
      if (queued === undefined) throw new Error("no queued message");
      await d.delivery.pendingFrames["pending-action"](d.client, { type: "pending-action", id: 27, pane_id: id, pending_id: queued.id, action: "steer" } as never);
      await expectDelivery(d, sent("now anyway"), []);
    });

    it("types nothing into the second of two loops' turns when the first was short, and sends the message at its rest", async () => {
      const d = await delivering();
      d.h.next(); says(d.h, "working"); await d.submit(19, "after both");
      expect(d.waiting()).toEqual(["queued"]);
      turnEnds(d.path); fires(d.path); fires(d.path); resumes(d.path); says(d.h, "idle");
      await expectDelivery(d, []);
      says(d.h, "working"); turnEnds(d.path); resumes(d.path); d.h.poll(); says(d.h, "idle");
      await expectDelivery(d, [], ["queued"]);
      turnEnds(d.path); d.h.poll();
      await expectDelivery(d, sent("after both"), []);
    });

    describe("for a turn resumed on a background task's notice", () => {
      it("types nothing into a notice's turn begun at the rest of the turn a message waited behind, and sends it at the notice's turn's rest", async () => {
        const d = await delivering();
        d.h.next(); says(d.h, "working"); await d.submit(32, "behind");
        expect(d.waiting()).toEqual(["queued"]);
        taskEnds(d.path); turnEnds(d.path); noticeTurn(d.path); says(d.h, "idle");
        await expectDelivery(d, [], ["queued"]);
        says(d.h, "working"); turnEnds(d.path); says(d.h, "idle");
        await expectDelivery(d, sent("behind"), []);
      });

      it("sends a waiting message by itself a minute after the prompt of a notice's turn that was interrupted and wrote no rest", () =>
        withClock(async (from) => {
          const d = await delivering();
          notices(d.path); d.h.poll(); says(d.h, "working"); await d.submit(33, "after the minute");
          setSystemTime(from + 10_000); says(d.h, "idle"); await expectDelivery(d, [], ["queued"]);
          setSystemTime(from + 59_000); d.h.poll(); await expectDelivery(d, []);
          setSystemTime(from + 61_000); d.h.poll(); await expectDelivery(d, sent("after the minute"), []);
        }));

      it("sends a message at once to a pane whose notice turn's hold ran out, though this PC's clock was set back since", () =>
        withClock(async (from) => {
          const d = await delivering();
          const id = d.pane.pane_id;
          notices(d.path); d.h.poll(); expect(d.h.status.queueHeld(id, false)).toBe(true);
          for (const offset of [61_000, 64_000, 70_000, 70_000 - 10 * 60_000]) {
            setSystemTime(from + offset); d.h.poll();
            if (offset === 61_000) expect(d.h.status.queueHeld(id, false)).toBe(false);
          }
          expect(d.h.status.queueHeld(id, false)).toBe(false);
          expect(d.h.status.queueHeld(id, true)).toBe(false);
          await d.submit(37, "after the clock went back");
          await expectDelivery(d, sent("after the clock went back"), []);
        }));
    });
  });
});

// --- Claude turn starts the transcript does not show yet (#2072) ---

describe("Claude turn starts the transcript does not show yet (#2072)", () => {
  const compactEcho = (cmd = "<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>") => [
    userRec("<local-command-caveat>Caveat</local-command-caveat>", 9001, { isMeta: true }),
    userRec(cmd, 9001),
    userRec("<local-command-stdout>Compacted</local-command-stdout>", 9002),
  ];
  const compactBoundary = (ms = 9000, visibleOnly = true) => [
    sysRec("compact_boundary", ms, { content: "Conversation compacted" }),
    userRec("This session is being continued from a previous conversation.", ms, { isCompactSummary: true, ...(visibleOnly ? { isVisibleInTranscriptOnly: true } : {}) }),
  ];
  const bashPair = (cmd: string, stdout: string, ms = 6000) => [
    userRec(`<bash-input>${cmd}</bash-input>`, ms),
    userRec(`<bash-stdout>${stdout}</bash-stdout><bash-stderr></bash-stderr>`, ms + 1),
  ];

  it("closes the queue for a next turn herdr tells while the subagents' spinner never left working", async () => {
    const h = await restedWorking();
    expect(h.last().status).toBe("done");
    handlers.onStatus(h.pane.pane_id, "working", "claude"); h.poll(); enqueue(h);
    expect(h.last().status).toBe("working");
    expect((await h.snapshot()).panes[0]?.agent_status).toBe("working");
    expect(h.pending.current(h.pane.pane_id)).toBe("working");
    expect(h.pending.next(h.pane.pane_id)).toBeNull();
    h.next(); turnEnds(h.path); h.poll();
    expect(h.pending.current(h.pane.pane_id)).toBe("done");
  });

  it.each([
    { name: "reaches rest when herdr's working event comes after the turn it tells has ended", restedFirst: false, checkCurrent: true, checkNext: true, act: (h: ClaudeFixture) => { handlers.onStatus(h.pane.pane_id, "idle", "claude"); h.next(); turnEnds(h.path); handlers.onStatus(h.pane.pane_id, "working", "claude"); enqueue(h); h.poll(); } },
    { name: "reaches rest when a chat send returns after the turn it started has ended and been read", restedFirst: true, checkCurrent: true, checkNext: false, act: (h: ClaudeFixture) => { h.next(); turnEnds(h.path); h.poll(); noteSubmitted(h.pane.pane_id, "short question", undefined, at + 4000); h.poll(); } },
    { name: "reaches rest when herdr's working event for a turn already read at rest comes after an idle one", restedFirst: true, checkCurrent: false, checkNext: true, act: (h: ClaudeFixture) => { handlers.onStatus(h.pane.pane_id, "idle", "claude"); h.next(); turnEnds(h.path); h.poll(); handlers.onStatus(h.pane.pane_id, "working", "claude"); enqueue(h); } },
    { name: "reaches rest when the chat's message was taken into the turn at work", restedFirst: false, checkCurrent: true, checkNext: false, act: (h: ClaudeFixture) => { append(h.path, { type: "attachment", timestamp: ts(200), attachment: { type: "queued_command", commandMode: "prompt", prompt: "also check docs" } }); h.rest(); noteSubmitted(h.pane.pane_id, "also check docs", undefined, at + 100); h.poll(); } },
  ])("$name", async ({ restedFirst, checkCurrent, checkNext, act }) => {
    const h = restedFirst ? await restedWorking() : await workingClaude();
    act(h);
    expect(h.last().status).toBe("done");
    if (checkCurrent) expect(h.pending.current(h.pane.pane_id)).toBe("done");
    if (checkNext) expect(h.pending.next(h.pane.pane_id)).not.toBeNull();
  });

  it.each([
    { name: "keeps working for a turn after one the same signal source already waited for", act: (h: ClaudeFixture) => { handlers.onStatus(h.pane.pane_id, "working", "claude"); h.next(); turnEnds(h.path); handlers.onStatus(h.pane.pane_id, "working", "claude"); } },
    { name: "keeps working when the chat sends a prompt after a terminal turn it did not start", act: (h: ClaudeFixture) => { h.next(); turnEnds(h.path); noteSubmitted(h.pane.pane_id, "new prompt", undefined, at + 5500); } },
    { name: "keeps working when herdr tells the next turn after a terminal turn that ended unseen", act: async (h: ClaudeFixture) => { h.next(); turnEnds(h.path); handlers.onStatus(h.pane.pane_id, "working", "claude"); expect((await h.snapshot()).panes[0]?.agent_status).toBe("working"); } },
    { name: "takes a person's prompt that quotes a local command's output for a turn", act: (h: ClaudeFixture) => { append(h.path, humanRec("<local-command-stdout>example</local-command-stdout> Explain this format.")); h.poll(); } },
    { name: "closes the queue when a task notification Claude marks as its own (isMeta) begins a turn", act: (h: ClaudeFixture) => { append(h.path, userRec("<task-notification><task-id>other</task-id><status>completed</status></task-notification>", 4000, { isMeta: true, userType: "external" })); h.poll(); } },
    { name: "closes the queue when a skill begins a turn, before Claude's first answer", act: (h: ClaudeFixture) => { append(h.path, userRec("<command-message>review-pr</command-message>\n<command-name>/review-pr</command-name>\n<command-args>12</command-args>", 5000), userRec([{ type: "text", text: "Review the PR.\n\nARGUMENTS: 12" }], 5000, { isMeta: true }), { type: "attachment", timestamp: ts(5001), attachment: { type: "environment" } }); h.poll(); } },
    { name: "keeps a person's prompt sent while /compact runs, though it quotes /compact's echo", act: (h: ClaudeFixture) => { append(h.path, userRec("/compact", 6000), humanRec("<command-name>/compact</command-name> what does this tag do?", 7000), ...compactEcho("<command-name>/compact</command-name>")); h.poll(); } },
  ])("$name", async ({ act }) => {
    const h = await restedWorking();
    await act(h); enqueue(h);
    expect(h.last().status).toBe("working");
    expect(h.pending.next(h.pane.pane_id)).toBeNull();
  });

  it("keeps working when a message is taken in, or a skill runs, while /compact runs", async () => {
    for (const between of [
      { type: "attachment", timestamp: ts(9000), attachment: { type: "queued_command", commandMode: "prompt", prompt: "and then?" } },
      userRec("<command-message>review-pr</command-message>\n<command-name>/review-pr</command-name>", 9000),
    ]) {
      const h = await restedWorking();
      append(h.path, userRec("/compact", 6000), ...compactBoundary(9000, false), between, ...compactEcho("<command-name>/compact</command-name>\n<command-message>compact</command-message>"));
      h.poll(); enqueue(h);
      expect(h.last().status).toBe("working");
      expect(h.pending.next(h.pane.pane_id)).toBeNull();
    }
  });

  it.each([
    { name: "keeps the rest through bash-mode records written with no model turn after them", records: () => bashPair("ls", "README.md"), checkCurrent: true },
    { name: "returns /compact with arguments to rest once its output is written", records: () => [userRec("/compact focus on the <command-name>/model</command-name> parser\nand tests", 6000), ...compactEcho("<command-name>/compact</command-name>\n<command-args>focus on the parser</command-args>")], checkCurrent: false },
    { name: "keeps the rest through a compaction Claude Code runs while idle", records: () => [...compactBoundary(6000), sysRec("informational", 6001, { content: "Compacted while idle" })], checkCurrent: false },
    {
      name: "keeps the rest through a slash command, which runs no turn",
      before: (h: ClaudeFixture) => noteSubmitted(h.pane.pane_id, "/model sonnet"),
      records: () => [
        userRec("<local-command-caveat>Caveat: The messages below were generated by the user while running local commands.</local-command-caveat>", 6000, { isMeta: true }),
        userRec("<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>sonnet</command-args>", 6001),
        userRec("<local-command-stdout>Set model to sonnet</local-command-stdout>", 6002),
        sysRec("local_command", 6003, { content: "<local-command-stdout>Set model to sonnet</local-command-stdout>" }),
      ],
      checkCurrent: true, checkSnapshot: true,
    },
  ])("$name", async ({ before, records: makeRecords, checkCurrent, checkSnapshot }) => {
    const h = await restedWorking();
    before?.(h); append(h.path, ...makeRecords()); h.poll();
    if (checkSnapshot) expect((await h.snapshot()).panes[0]?.agent_status).toBe("done");
    expect(h.last()).toEqual({ status: "done", tasks: 1, bg: true });
    if (checkCurrent) expect(h.pending.current(h.pane.pane_id)).toBe("done");
  });

  it("shows /compact at work while it runs, and at rest again once its output is written", async () => {
    const h = await restedWorking();
    append(h.path, userRec("/compact", 6000)); h.poll();
    expect(h.last().status).toBe("working");
    append(h.path, ...compactBoundary(9000), ...compactEcho()); h.poll();
    expect(h.last()).toEqual({ status: "done", tasks: 1, bg: true });
    expect(h.pending.current(h.pane.pane_id)).toBe("done");
  });

  it("shows a signal whose turn is never written at rest once it waited, and holds the queue until herdr says the pane does no work", async () => {
    const h = await restedWorking();
    handlers.onStatus(h.pane.pane_id, "working", "claude"); enqueue(h);
    expect(h.last().status).toBe("working");
    await withClock(async (from) => {
      setSystemTime(from + 6000); h.poll();
      expect(h.last().status).toBe("done");
      expect((await h.snapshot()).panes[0]?.agent_status).toBe("done");
      expect(h.pending.next(h.pane.pane_id)).toBeNull();
    });
    handlers.onStatus(h.pane.pane_id, "idle", "claude");
    expect(h.pending.next(h.pane.pane_id)).not.toBeNull();
  });

  it("holds the queue on a signal that waited in vain until a rest is written past it", async () => {
    const h = await restedWorking();
    handlers.onStatus(h.pane.pane_id, "idle", "claude"); handlers.onStatus(h.pane.pane_id, "working", "claude"); enqueue(h);
    await withClock((from) => { setSystemTime(from + 6000); h.poll(); expect(h.pending.next(h.pane.pane_id)).toBeNull(); });
    h.next(); h.poll(); expect(h.pending.next(h.pane.pane_id)).toBeNull();
    turnEnds(h.path); h.poll();
    expect(h.pending.current(h.pane.pane_id)).toBe("done");
    expect(h.pending.next(h.pane.pane_id)).not.toBeNull();
  });

  it("finds a pane at rest under its subagents' spinner when the server starts", async () => {
    const old = await workingClaude(); old.rest();
    const h = hub(old.path);
    await boot(h, { ...old.pane, agent_status: "working" }); h.poll();
    expect((await h.snapshot()).panes[0]?.agent_status).toBe("done");
    expect(h.pending.current(old.pane.pane_id)).toBe("done");
  });

  it("lets go of a bash-mode line the chat sent once its records are written, however late", () =>
    withClock(async (from) => {
      const h = await restedWorking();
      noteSubmitted(h.pane.pane_id, "!sleep 10", undefined, at + 5500); enqueue(h);
      setSystemTime(from + 6000); h.poll();
      expect(h.pending.next(h.pane.pane_id)).toBeNull();
      append(h.path, ...bashPair("sleep 10", "", 16000)); h.poll();
      expect(h.last().status).toBe("done");
      expect(h.pending.next(h.pane.pane_id)).not.toBeNull();
    }));

  it("closes the queue for a bash-mode line the chat sends until Claude takes it in", async () => {
    for (const shape of ["model turn", "no turn"] as const) {
      const h = await restedWorking();
      noteSubmitted(h.pane.pane_id, "!ls", undefined, at + 5500); enqueue(h);
      expect(h.last().status).toBe("working"); expect(h.pending.next(h.pane.pane_id)).toBeNull();
      const bash = bashPair("ls", "README.md");
      if (shape === "model turn") {
        append(h.path, { type: "api-request", timestamp: ts(6002) }, ...bash); h.poll();
        expect(h.last().status).toBe("working");
        append(h.path, endTurnRec(7000), sysRec("turn_duration", 7001));
      } else append(h.path, ...bash);
      h.poll();
      expect(h.last().status).toBe("done");
      expect(h.pending.next(h.pane.pane_id)).not.toBeNull();
    }
  });

  it("leaves a pane herdr reads idle idle when the chat sends it a prompt", async () => {
    const h = await restedWorking();
    handlers.onStatus(h.pane.pane_id, "idle", "claude");
    const alerts = h.alerts.length;
    noteSubmitted(h.pane.pane_id, "hello"); enqueue(h);
    expect(h.last().status).toBe("done");
    expect(h.pending.current(h.pane.pane_id)).toBe("done");
    expect(h.pending.next(h.pane.pane_id)).not.toBeNull();
    expect(h.alerts.slice(alerts)).not.toContain("working");
  });

  it("keeps working when herdr's working event came before the transcript was first found", async () => {
    const f = claudeSessionFiles({
      prefix: "44444444-4444-4444-8444", id: "44444444-4444-4444-8444-444444444444", prompt: "old", agentId: "a1",
      extraMain: [sysRec("turn_duration", 300)],
      meta: { agentType: "reviewer", toolUseId: "toolu_a1", requestShape: "background" }, agentContent: "review",
    });
    const h = hub(f.path);
    says({ herdrSays: h.herdrSays, pane: f.pane }, "working");
    await h.snapshot(); h.poll();
    enqueue({ pending: h.pending, pane: f.pane });
    expect(h.last().status).toBe("working");
    expect(h.pending.current(f.pane.pane_id)).toBe("working");
    expect(h.pending.next(f.pane.pane_id)).toBeNull();
  });
});

// --- Claude turn at rest under background subagents (#2069, #3348) ---

describe("the status hub's Claude turn at rest under its background subagent", () => {
  it("takes herdr's working for a rest held on the subagent, and herdr's word again once a next turn starts (#2069)", async () => {
    const f = claudeSessionFiles({ prefix: "22222222-2222-4222-8222", id: "22222222-2222-4222-8222-222222222222" });
    const h = hub(f.path);
    await boot(h, f.pane); says({ herdrSays: h.herdrSays, pane: f.pane }, "working");
    expect(h.last().status).toBe("working");
    append(f.path, endTurnRec(200, { isSidechain: false }, [{ type: "text", text: "OK" }]), sysRec("turn_duration", 300, { isSidechain: false, pendingBackgroundAgentCount: 1 }));
    h.poll();
    expect(h.last()).toEqual({ status: "done", tasks: 1, bg: true });
    expect(h.alerts.at(-1)).toBe("working");
    await h.snapshot(); expect(h.last()).toEqual({ status: "done", tasks: 1, bg: true });
    append(f.path, humanRec("next", 5000)); h.poll();
    expect(h.last().status).toBe("working");
  });
});

describe("the status hub's GJC turn at rest under its background job", () => {
  const pane: HerdrPane = { ...claude, agent: "gjc", agent_status: "working", agent_session: null, focused: false, revision: 0, terminal_id: "gjc-bg" };
  const prompt = (ms: number) => line({ type: "message", timestamp: ts(ms), message: { role: "user" } });
  const answer = (ms: number) => line({ type: "message", timestamp: ts(ms), message: { role: "assistant", stopReason: "stop" } });
  const started = (ms: number) => line({ type: "message", timestamp: ts(ms), message: { role: "toolResult", toolName: "task", toolCallId: "t",
    content: [{ type: "text", text: "Started 1 background task job using executor.\n- `0-Cleanup` (job `0-Cleanup`)" }],
    details: { async: { state: "running", jobId: "0-Cleanup", type: "task" } } } });
  const delivered = (ms: number) => line({ type: "custom_message", customType: "async-result", display: true, timestamp: ts(ms), details: { jobs: [{ jobId: "0-Cleanup", type: "task" }] } });
  let transcripts = 0;
  let discovery: { mockRestore(): void } | undefined;
  afterEach(() => { discovery?.mockRestore(); discovery = undefined; setSystemTime(); });
  const mockGjc = (map: Map<string, { path: string | null; startedAt: number | null }>) => {
    discovery?.mockRestore(); discovery = spyOn(gjc, "gjcPanes").mockResolvedValue(map);
  };
  const nextPath = () => join(root, `gjc-background-${++transcripts}.jsonl`);
  async function gjcPane(records: string, h = hub()) {
    const path = nextPath();
    writeFileSync(path, records);
    let running: { path: string | null; startedAt: number | null } | null = { path, startedAt: null };
    discovery = spyOn(gjc, "gjcPanes").mockImplementation(async () => new Map(running ? [[pane.pane_id, running]] : []));
    h.herdrSays(pane);
    await h.status.gjc.refresh([pane]);
    return { ...h, append: (...recs: string[]) => appendFileSync(path, recs.join("")), runs: (proc: { path?: string | null; startedAt: number | null } | null) => { running = proc && { path, ...proc }; } };
  }
  async function waiting(h = hub()) {
    const g = await gjcPane(prompt(0), h);
    expect(g.last().status).toBe("working");
    g.append(started(100), answer(200));
    await g.status.gjc.poll();
    return g;
  }
  async function waitingOnProcess() {
    const h = await waiting();
    const from = Date.now();
    h.runs({ startedAt: at - 60_000 });
    for (const dt of [6_000, 12_000]) { setSystemTime(from + dt); await h.status.gjc.refresh([pane]); }
    expect((await h.status.clientSnapshot()).panes[0]).toMatchObject({ background_tasks: 1, background_wait: true });
    return { ...h, from };
  }
  function watchTick(paneId: string) {
    const tick = BackgroundWait.prototype.tick;
    const ranOut = Promise.withResolvers<void>();
    const timer = spyOn(BackgroundWait.prototype, "tick").mockImplementation(function (this: BackgroundWait) {
      const out = tick.call(this);
      if (out.includes(paneId)) ranOut.resolve();
      return out;
    });
    return { promise: ranOut.promise, restore: () => timer.mockRestore() };
  }
  async function lateOpenCodeTakeover() {
    const h = hub(), taken = opencode("ses_parent"), named = { ...opencode(null), agent: "gjc" };
    const path = nextPath();
    writeFileSync(path, prompt(0) + answer(100));
    mockGjc(new Map([[named.pane_id, { path, startedAt: null }]]));
    await boot(h, named);
    const late = await h.heldSnapshot();
    handlers.onStatus(named.pane_id, "unknown", null);
    h.herdrSays(taken);
    handlers.onStatus(named.pane_id, "working", "opencode");
    handlers.onStatus(named.pane_id, "idle", "opencode");
    await h.settle();
    return { h, taken, named, late };
  }

  it("ends the wait when gjc leaves the pane, herdr telling it before discovery does", async () => {
    const h = await waiting();
    expect(h.last()).toEqual({ status: "done", tasks: 1, bg: true });
    const shell = { ...pane, agent: null, agent_status: "unknown" };
    h.herdrSays(shell);
    handlers.onStatus(pane.pane_id, "unknown", null);
    h.runs(null);
    await h.status.gjc.refresh([shell]);
    expect(h.last().bg).toBe(false);
    expect((await h.snapshot()).panes[0]?.background_wait).toBeUndefined();
  });

  it("ends the wait when gjc exits and a new gjc starts in the pane before discovery looks again", async () => {
    const h = await waitingOnProcess();
    handlers.onStatus(pane.pane_id, "unknown", null);
    handlers.onStatus(pane.pane_id, "idle", "gjc");
    h.runs({ path: null, startedAt: h.from + 14_000 });
    setSystemTime(h.from + 18_000);
    await h.status.gjc.refresh([pane]);
    expect(h.last().bg).toBe(false);
    const after = (await h.status.clientSnapshot()).panes[0];
    expect([after?.background_wait, after?.background_tasks ?? 0]).toEqual([undefined, 0]);
  });

  it("keeps the wait OmO holds in a pane it took from GJC when GJC's discovery then drops the pane", () =>
    withScope(async (s) => {
      const h = await gjcPane(prompt(0) + answer(100));
      const proj = join(root, "omo-takeover");
      mkdirSync(join(proj, ".omo", "senpi-task", "tasks"), { recursive: true });
      const taken: HerdrPane = { ...pane, agent_status: "idle", cwd: proj };
      h.herdrSays(taken);
      const session = "abcdef12-3456-4789-8abc-def012345678";
      const omoPath = join(root, `2026-11-15T00-00-00_${session}.jsonl`);
      writeFileSync(omoPath, prompt(1000));
      s.spy(spyOn(omo, "omoPanes").mockResolvedValue(new Map([[pane.pane_id, { path: omoPath, startedAt: null }]])));
      await h.status.omo.refresh([taken]);
      expect(h.last().status).toBe("working");
      writeFileSync(join(proj, ".omo", "senpi-task", "tasks", "st_1.json"), JSON.stringify({ status: "running", parent_session_id: session }));
      appendFileSync(omoPath, answer(2000));
      await h.status.omo.poll();
      expect(h.last()).toEqual({ status: "done", tasks: 1, bg: true });
      const told = h.alerts.length;
      await h.status.clientSnapshot();
      expect([h.status.gjc.runs(pane.pane_id), h.last().bg]).toEqual([false, true]);
      expect(h.alerts.slice(told)).not.toContain("done");
      await h.status.omo.poll();
      expect((await h.status.clientSnapshot()).panes[0]?.background_wait).toBe(true);
    }));

  it("ends the wait when a new gjc started in the pane resumes the same session", async () => {
    const h = await waitingOnProcess();
    h.runs({ startedAt: h.from + 14_000 });
    setSystemTime(h.from + 18_000);
    await h.status.gjc.refresh([pane]);
    expect(h.last().bg).toBe(false);
    const after = (await h.status.clientSnapshot()).panes[0];
    expect([after?.background_wait, after?.background_tasks ?? 0]).toEqual([undefined, 0]);
  });

  it("ends the wait when the same gjc switches to another session whose transcript is not read yet", async () => {
    const h = await waitingOnProcess();
    h.runs({ path: join(root, "gjc-background-unwritten.jsonl"), startedAt: at - 60_000 });
    setSystemTime(h.from + 18_000);
    await h.status.gjc.refresh([pane]);
    const after = (await h.status.clientSnapshot()).panes[0];
    expect([after?.background_wait, after?.background_tasks ?? 0]).toEqual([undefined, 0]);
  });

  it("keeps the wait through herdr's word while the transcript's last record is half written", async () => {
    const h = await waiting();
    const record = JSON.stringify({ type: "custom", customType: "note" });
    h.append(record.slice(0, 10));
    await h.status.gjc.poll();
    handlers.onStatus(pane.pane_id, "working", "gjc");
    handlers.onStatus(pane.pane_id, "idle", "gjc");
    h.append(`${record.slice(10)}\n`);
    await h.status.gjc.poll();
    expect(h.last()).toMatchObject({ status: "done", bg: true });
    expect(h.alerts.at(-1)).toBe("working");
    expect((await h.snapshot()).panes[0]).toMatchObject({ background_tasks: 1, background_wait: true });
  });

  it("reads BG, not DONE, while a job the turn started runs, and alerts the finish once its delivery is answered", async () => {
    const h = await waiting();
    expect(h.last()).toEqual({ status: "done", tasks: 1, bg: true });
    expect(h.alerts.at(-1)).toBe("working");
    expect((await h.snapshot()).panes[0]).toMatchObject({ background_tasks: 1, background_wait: true });
    handlers.onStatus(pane.pane_id, "working", "gjc");
    handlers.onStatus(pane.pane_id, "idle", "gjc");
    expect((await h.snapshot()).panes[0]).toMatchObject({ background_tasks: 1, background_wait: true });
    h.append(delivered(5000)); await h.status.gjc.poll();
    expect(h.last()).toEqual({ status: "working", tasks: 0, bg: false });
    h.append(answer(6000)); await h.status.gjc.poll();
    expect(h.last()).toEqual({ status: "done", tasks: 0, bg: false });
    expect(h.alerts.at(-1)).toBe("done");
  });

  it("keeps waiting on its job when the Claude session herdr named in the pane before ends there", async () => {
    const h = hub();
    h.herdrSays(claude); await h.snapshot();
    const g = await waiting(h);
    expect(g.last()).toEqual({ status: "done", tasks: 1, bg: true });
    await g.snapshot();
    expect((await g.snapshot()).panes[0]).toMatchObject({ background_tasks: 1, background_wait: true });
    expect(g.last()).toEqual({ status: "done", tasks: 1, bg: true });
  });

  it("holds nothing on what a Claude turn left running in the pane before GJC took it", async () => {
    const h = await restedWorking();
    expect(h.last()).toEqual({ status: "done", tasks: 1, bg: true });
    const g = await gjcPane(prompt(0) + answer(100), h);
    expect((await g.status.clientSnapshot()).panes[0]?.background_wait).toBeUndefined();
  });

  it("keeps the wait of the agent that took the pane when a snapshot read begun while herdr named gjc there is answered late", async () => {
    const { h, late } = await lateOpenCodeTakeover();
    expect(h.last()).toEqual({ status: "done", tasks: 1, bg: true });
    const told = h.alerts.length;
    await late();
    expect(h.last()).toEqual({ status: "done", tasks: 1, bg: true });
    mockGjc(new Map());
    expect((await h.snapshot()).panes[0]?.background_wait).toBe(true);
    expect(h.alerts.slice(told)).not.toContain("done");
  });

  it("alerts the finish of the agent that took the pane when its subagent ends while a late read named gjc there", async () => {
    const { h, taken, named, late } = await lateOpenCodeTakeover();
    await late();
    expect(h.last()).toEqual({ status: "done", tasks: 1, bg: true });
    const db = new Database(join(root, "opencode.db"));
    db.query("INSERT INTO session_message VALUES ('msg_child_done', 'ses_child', 'assistant', 2, ?, ?, ?)").run(at + 2000, at + 2000, JSON.stringify({ time: { created: at + 2000, completed: at + 2000 }, finish: "stop" }));
    const tick = watchTick(named.pane_id);
    try {
      await h.status.opencodeAgents.poll();
      mockGjc(new Map());
      await h.status.gjc.refresh([taken as HerdrPane]);
      setSystemTime(Date.now() + 90_000);
      await tick.promise;
      expect(h.last()).toMatchObject({ tasks: 0, bg: false });
      expect(h.alerts.at(-1)).not.toBe("working");
    } finally {
      tick.restore();
      db.query("DELETE FROM session_message WHERE id = 'msg_child_done'").run();
      db.close();
    }
  });

  it("reads DONE and alerts the finish once a job gjc wrote no end for has held the rest as long as a wait is held", async () => {
    const h = await waiting();
    expect(h.last()).toEqual({ status: "done", tasks: 1, bg: true });
    const tick = watchTick(pane.pane_id);
    try {
      setSystemTime(Date.now() + WAIT_LIMIT_MS);
      await tick.promise;
      expect(h.last()).toMatchObject({ status: "done", bg: false });
      expect(h.alerts.at(-1)).toBe("done");
    } finally { tick.restore(); }
  });

  it("reads BG for a whole turn read by one poll that left a job running, though the rest before it is older than a wait is held", async () => {
    const h = await gjcPane(prompt(0));
    h.append(answer(100)); await h.status.gjc.poll();
    expect(h.last()).toEqual({ status: "done", tasks: 0, bg: false });
    setSystemTime(Date.now() + WAIT_LIMIT_MS);
    h.append(prompt(5000), started(5100), answer(5200)); await h.status.gjc.poll();
    expect(h.last()).toEqual({ status: "done", tasks: 1, bg: true });
    expect(h.alerts.at(-1)).toBe("working");
    h.append(delivered(9000)); await h.status.gjc.poll();
    h.append(answer(9100)); await h.status.gjc.poll();
    expect(h.last()).toEqual({ status: "done", tasks: 0, bg: false });
    expect(h.alerts.at(-1)).toBe("done");
  });
});

describe("the status hub's Claude turn at rest when its last background task ends (#3348)", () => {
  afterEach(() => { setSystemTime(); });

  async function endedUnderRest({ read = true, together = false }: { read?: boolean; together?: boolean } = {}) {
    const f = claudeSessionFiles({ prefix: "55555555-5555-4555-8555" });
    const h = hub(f.path);
    await boot(h, f.pane); says({ herdrSays: h.herdrSays, pane: f.pane }, "working");
    append(f.path, endTurnRec(200, { isSidechain: false }, [{ type: "text", text: "OK" }]), sysRec("turn_duration", 300, { isSidechain: false, pendingBackgroundAgentCount: 1 }));
    if (!together) { h.poll(); expect(h.last()).toEqual({ status: "done", tasks: 1, bg: true }); }
    append(f.agentFile, endTurnRec(400, { isSidechain: true, sessionId: f.id, agentId: "b1" }, [{ type: "text", text: "done" }]));
    if (read) h.poll();
    return { ...h, session: f.pane, next: () => append(f.path, humanRec("next", 5000)) };
  }

  it("keeps the transcript's rest when the last one ends while herdr's last word is still working", async () => {
    const h = await endedUnderRest();
    expect(h.last()).toEqual({ status: "done", tasks: 0, bg: true });
    const snapshot = await h.snapshot();
    expect(snapshot.panes[0]).toMatchObject({ agent_status: "done" });
    expect(snapshot.panes[0]?.background_tasks ?? 0).toBe(0);
    expect(h.last()).toEqual({ status: "done", tasks: 0, bg: true });
  });

  it.each([
    { label: "a later refresh looks the same session up again", act: () => setSystemTime(Date.now() + 6000) },
    { label: "the same session is looked up again under another key (its cwd changed)", act: (h: Awaited<ReturnType<typeof endedUnderRest>>) => h.herdrSays({ ...h.session, agent_status: "working", cwd: "/elsewhere" }) },
  ])("keeps the rest when $label", async ({ act }) => {
    const h = await endedUnderRest();
    act(h); await h.snapshot();
    expect((await h.snapshot()).panes[0]).toMatchObject({ agent_status: "done" });
    expect(h.last().status).toBe("done");
  });

  it("keeps the rest when the turn's rest and the last task's end are read by the same poll", async () => {
    const h = await endedUnderRest({ together: true });
    expect(h.last()).toMatchObject({ status: "done", tasks: 0 });
    expect((await h.snapshot()).panes[0]).toMatchObject({ agent_status: "done" });
  });

  it("reads working again on herdr's working event after the end, read by a poll first or not", async () => {
    for (const read of [true, false]) {
      const h = await endedUnderRest({ read });
      handlers.onStatus("w1:p1", "working", "claude");
      expect([read, h.last()]).toEqual([read, { status: "working", tasks: 0, bg: false }]);
      expect([read, (await h.snapshot()).panes[0]?.agent_status]).toEqual([read, "working"]);
    }
  });

  it("reads working again for a next turn written late, after herdr's working event or with none", async () => {
    const told = await endedUnderRest();
    handlers.onStatus("w1:p1", "working", "claude");
    setSystemTime(Date.now() + 6000); told.poll();
    expect((await told.snapshot()).panes[0]).toMatchObject({ agent_status: "working" });
    told.next(); told.poll();
    expect(told.last().status).toBe("working");
    expect((await told.snapshot()).panes[0]).toMatchObject({ agent_status: "working" });
    setSystemTime();
    const untold = await endedUnderRest();
    untold.next(); untold.poll();
    expect(untold.last().status).toBe("working");
    expect((await untold.snapshot()).panes[0]).toMatchObject({ agent_status: "working" });
  });
});

// --- Queued input while a busy signal holds a Claude pane's queue (#2072) ---

describe("queued input while a busy signal holds a Claude pane's queue (#2072)", () => {
  const spies: { mockRestore(): void }[] = [];
  afterEach(() => { for (const spy of spies.splice(0)) spy.mockRestore(); setSystemTime(); });

  async function heldPane(queued = false) {
    const d = await createDelivery(spies, { snapshot: "client", passFresh: false });
    d.h.rest(); d.h.poll();
    handlers.onStatus(d.pane.pane_id, "working", "claude");
    if (queued) await d.submit(10, "first");
    setSystemTime(Date.now() + 6000); d.h.poll();
    expect((await d.h.snapshot()).panes[0]?.agent_status).toBe("done");
    return d;
  }

  it("keeps a queued message sent meanwhile waiting, and types nothing", async () => {
    const d = await heldPane();
    await d.submit(11, "wait");
    expect(d.writes).toEqual([]); expect(d.waiting()).toEqual(["queued"]);
  });

  it("offers no queued message when a held one is added meanwhile", async () => {
    const d = await heldPane(true);
    const observe = d.delivery.pending.observe.bind(d.delivery.pending);
    let offered = false;
    spies.push(spyOn(d.delivery.pending, "observe").mockImplementation((paneId, status, mark) => { observe(paneId, status, mark); offered ||= d.delivery.pending.next(d.pane.pane_id) !== null; }));
    await d.submit(12, "held", { delivery: "hold" }); await d.flush();
    expect(offered).toBe(false);
    expect(d.delivery.pending.next(d.pane.pane_id)).toBeNull();
  });

  it("refuses the automatic send of a queued message though the pane is shown at rest", async () => {
    const d = await heldPane(true);
    d.delivery.pending.status(d.pane.pane_id, "done"); d.delivery.drainPending(d.pane.pane_id);
    await expectDelivery(d, [], ["queued"]);
  });
});

// --- Herdr lifetime, pane lifecycle, windows share ---

describe("the herdr a features frame names (#2257)", () => {
  it("is the snapshot's herdr, and only the one that answered the lifecycle subscription while its socket is still that herdr's", async () => {
    let socket: string | null = "herdr-socket-a";
    const h = hub(undefined, undefined, undefined, () => socket);
    const live = handlers.herdrLive!;
    expect(live.identity()).toBe("herdr-socket-a");
    expect(h.status.currentHerdrLifetime()).toBeUndefined();
    live.onChange("herdr-socket-a");
    const named = h.status.currentHerdrLifetime();
    expect(named).toBeString();
    expect((await h.snapshot()).herdr_lifetime).toBe(named);
    live.onChange(null); expect(h.status.currentHerdrLifetime()).toBeUndefined();
    live.onChange("herdr-socket-a"); socket = "herdr-socket-b";
    expect(h.status.currentHerdrLifetime()).toBeUndefined();
    live.onChange("herdr-socket-b");
    expect(h.status.currentHerdrLifetime()).toBeString();
    expect(h.status.currentHerdrLifetime()).not.toBe(named);
  });
});

describe("a pane closed, not ended by itself", () => {
  it.each<{ label: string; closed: boolean; ended: { push: string[]; frames: number } }>([
    { label: "turns away what a closed pane held (a launch's first message) and sends no 'terminal ended' alert", closed: true, ended: { push: [], frames: 0 } },
    { label: "still alerts for a pane that ended by itself, with the same cleanup", closed: false, ended: { push: [claude.pane_id], frames: 1 } },
  ])("$label", async ({ closed, ended }) => {
    const h = hub();
    await boot(h, claude);
    if (closed) handlers.onPaneClosed(claude.pane_id); else handlers.onPaneEnded(claude.pane_id);
    expect(h.held).toEqual([{ paneId: claude.pane_id, code: "pane_not_found" }]);
    expect(h.ended()).toEqual(ended);
  });
});

describe("the read of herdr's snapshot", () => {
  afterEach(() => notePaneFolders([]));
  it("tells the share rule the folders the panes are in: the pane's and its program's (windows-share.ts)", async () => {
    const h = hub();
    const asked = (share: string) => otherHostsShare(`${share}\\a.md`, []);
    expect([asked("\\\\nas\\work"), asked("\\\\nas\\tools")]).toEqual([true, true]);
    h.herdrSays({ ...claude, cwd: "\\\\nas\\tools\\bin", foreground_cwd: "\\\\nas\\work\\proj" });
    await h.status.clientSnapshot();
    expect([asked("\\\\nas\\work"), asked("\\\\nas\\tools")]).toEqual([false, false]);
    h.herdrSays({ ...claude, cwd: "C:\\code", foreground_cwd: "C:\\code\\sub" });
    await h.status.clientSnapshot();
    expect([asked("\\\\nas\\work"), asked("\\\\nas\\tools")]).toEqual([true, true]);
  });

  it("keeps what the newest read told when an older one is answered after it", async () => {
    const h = hub();
    h.herdrSays({ ...claude, cwd: "C:\\code" });
    const answerOlder = await h.heldSnapshot();
    h.herdrSays({ ...claude, cwd: "\\\\nas\\work\\proj" });
    await h.status.clientSnapshot();
    expect(otherHostsShare("\\\\nas\\work\\proj\\a.md", [])).toBe(false);
    await answerOlder();
    expect(otherHostsShare("\\\\nas\\work\\proj\\a.md", [])).toBe(false);
  });
});

// --- Claude teammate at work with no turn_duration written ---

describe("a Claude turn at rest while its teammate works, with no turn_duration written", () => {
  const spies: { mockRestore(): void }[] = [];
  afterEach(() => { for (const spy of spies.splice(0)) spy.mockRestore(); });
  const answers = (path: string, ms: number) => append(path, endTurnRec(ms, { isSidechain: false }, [{ type: "text", text: "started" }]));
  const hooksRan = (path: string, ms: number) =>
    append(path, sysRec("stop_hook_summary", ms, { isSidechain: false, hookCount: 1, hookInfos: [{ command: "node stop-hook.mjs", durationMs: 86 }], hookErrors: [], preventedContinuation: false, stopReason: "", hasOutput: false, level: "suggestion" }));
  const prompted = (path: string, ms: number, text: string) => append(path, humanRec(text, ms, "bypassPermissions", { isSidechain: false }));
  const teammateMsg = (path: string) => append(path, userRec("Another Claude session sent a message: done", 400, { isSidechain: false, turnPosition: { promptIndex: 1, turnIndex: 2 } }));
  const finishTurn = (d: Delivery, ms = 200) => { answers(d.path, ms); hooksRan(d.path, ms + 100); d.h.poll(); };

  async function teammateAtWork() {
    return createDelivery(spies, {
      snapshot: "client", guardPaste: true,
      customHub: async (pending, drain) => {
        const f = claudeSessionFiles({
          prefix: "66666666-6666-4666-8666", prompt: "start the teammate", permissionMode: "bypassPermissions", agentId: "asleeper-1",
          meta: { agentType: "sleeper", name: "sleeper", description: "Sleep teammate", spawnDepth: 0, requestShape: "background", taskKind: "in_process_teammate", teamName: "session-66666666" },
          agentContent: "sleep",
        });
        const h = hub<Client, unknown>(f.path, pending as never, drain);
        await boot(h, f.pane); says({ herdrSays: h.herdrSays, pane: f.pane }, "working");
        return { h, path: f.path, pane: f.pane };
      },
    });
  }

  it("tells the pane and its queue at rest once the session's own turn answered and its Stop hooks ran, though herdr still reads working", async () => {
    const d = await teammateAtWork();
    d.h.poll();
    expect(d.h.last()).toEqual({ status: "working", tasks: 1, bg: false });
    expect(d.h.pending.current(d.pane.pane_id)).toBe("working");
    finishTurn(d);
    expect(d.h.last()).toEqual({ status: "done", tasks: 1, bg: true });
    expect(d.h.pending.current(d.pane.pane_id)).toBe("done");
    expect((await d.h.snapshot()).panes[0]).toMatchObject({ agent_status: "done", background_tasks: 1 });
  });

  it("types a queued Chat message at that rest, and the next one only once a turn after the first's Enter has answered and its hooks ran", async () => {
    const d = await teammateAtWork();
    await d.submit(1, "first"); await d.submit(2, "second");
    await expectDelivery(d, [], ["queued", "queued"]);
    finishTurn(d);
    await expectDelivery(d, sent("first"), ["queued"]);
    for (const step of [() => {}, () => prompted(d.path, 5000, "first"), () => answers(d.path, 6000)]) {
      step(); d.h.poll(); await d.flush(); expect(d.writes).toHaveLength(2);
    }
    hooksRan(d.path, 6100); d.h.poll();
    await expectDelivery(d, [...sent("first"), ...sent("second")], []);
  });

  it.each([
    { label: "a teammate's message begins a turn after the reads before the Enter, and leaves the paste uncommitted", pollDuringKeys: false },
    { label: "the watcher's poll has read a turn begun after the reads before the Enter", pollDuringKeys: true },
  ])("sends no Enter when $label", async ({ pollDuringKeys }) => {
    const d = await teammateAtWork();
    await d.submit(1, "pasted"); await d.flush();
    d.on.keys = () => { delete d.on.keys; teammateMsg(d.path); if (pollDuringKeys) d.h.poll(); };
    finishTurn(d);
    await expectDelivery(d, [pasted("pasted")], ["uncertain"]);
  });

  it("keeps the transcript's rest a newer read took when an older read that saw herdr at rest comes back after it", async () => {
    const d = await teammateAtWork();
    finishTurn(d);
    d.h.herdrSays({ ...d.pane, agent_status: "idle" });
    const older = await d.h.heldSnapshot();
    d.h.herdrSays({ ...d.pane, agent_status: "working" });
    await d.h.snapshot(); await older();
    teammateMsg(d.path); d.h.poll();
    expect(d.h.status.queueHeld(d.pane.pane_id, true)).toBe(true);
  });

  it("lets a turn herdr tells after herdr told the pane at rest take a message typed at once", async () => {
    const d = await teammateAtWork();
    finishTurn(d); await d.h.snapshot();
    says({ herdrSays: d.h.herdrSays, pane: d.pane }, "idle");
    prompted(d.path, 5000, "next");
    says({ herdrSays: d.h.herdrSays, pane: d.pane }, "working");
    d.h.poll();
    expect(d.h.status.queueHeld(d.pane.pane_id, true)).toBe(false);
  });
});
