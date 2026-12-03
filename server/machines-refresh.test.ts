import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Machine } from "../shared/machines.ts";
import type { ServerMessage, SessionSnapshot } from "../shared/protocol.ts";
import { CompletionTracker } from "./completion.ts";
import { handleMachineRequest } from "./machine-api.ts";
import { bridgeAgentNews, MachineManager, SOURCE_CHECK_INTERVAL_MS } from "./machines.ts";
import { privateStateFs } from "./private-state.ts";
import type { PushService } from "./push.ts";
import { REMOTE_LIMITS, RemoteResponseTooLarge } from "./remote-json.ts";
import { startFakeUnixRpc, withTempDir, writeFiles } from "./server-test-helpers.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

async function until(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (check()) return;
    await Bun.sleep(5);
  }
  throw new Error("fixture did not reach the expected state");
}

const pushStub = { seed() {}, async onStatus() {}, async onEnded() {} } as unknown as PushService;
const OVER_SNAPSHOT_CAP = 96 * 1024 * 1024;

const snapshot = (agent_status = "working"): SessionSnapshot => ({
  protocol: 22, version: "fixture", workspaces: [], tabs: [], layouts: [], agents: [],
  panes: [{ pane_id: "fixture:p1", agent: "codex", agent_status, focused: false, revision: 1, tab_id: "fixture:t1", terminal_id: "fixture:terminal", workspace_id: "fixture" }],
});
const paired = (order_epoch: string, read_seq: number, agent_status = "working"): SessionSnapshot => ({ ...snapshot(agent_status), order_epoch, read_seq });
const statusMsg = (agent_status: string, extra: Record<string, unknown> = {}): ServerMessage => ({ type: "pane-status", pane_id: "fixture:p1", agent_status, ...extra }) as ServerMessage;
const healthJson = (boot_id: string | null, extra: Record<string, unknown> = {}, status = 200) => Response.json({ ok: true, web_ui: { boot_id, revision: null, ...extra } }, { status });
const statusOf = (m?: Machine) => m?.snapshot?.panes[0]?.agent_status;
const remoteOf = (manager: MachineManager) => manager.list().find((m) => m.id === "remote");

function padded(value: unknown, total: number) {
  const json = JSON.stringify(value), space = new Uint8Array(64 * 1024).fill(0x20), cancelled = Promise.withResolvers<void>();
  let left = total - json.length, opened = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      if (!opened) { opened = true; c.enqueue(new TextEncoder().encode(json.slice(0, 1))); return; }
      if (left > 0) { const size = Math.min(left, space.length); left -= size; c.enqueue(space.slice(0, size)); return; }
      c.enqueue(new TextEncoder().encode(json.slice(1))); c.close();
    },
    cancel() { cancelled.resolve(); },
  });
  return { stream, cancelled: cancelled.promise };
}

async function within(event: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { await Promise.race([event, new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error("the oversized snapshot was not cancelled")), 5000); })]); }
  finally { clearTimeout(timer); }
}

function responses() {
  let current = snapshot(), hold = false, calls = 0, waited: (() => void) | null = null;
  const pending: (() => void)[] = [];
  return {
    read(): Promise<SessionSnapshot> {
      calls++;
      const captured = structuredClone(current);
      return new Promise((res) => { if (hold) { pending.push(() => res(captured)); waited?.(); } else res(captured); });
    },
    held: (): Promise<void> => pending.length > 0 ? Promise.resolve() : new Promise((res) => { waited = res; }),
    hold: () => { hold = true; },
    set: (next: SessionSnapshot) => { current = next; },
    calls: () => calls,
    waiting: () => pending.length,
    answer: () => pending.shift()!(),
    finish: () => { hold = false; while (pending.length) pending.shift()!(); },
  };
}

type TestRuntime = {
  machine: Machine; endpoint?: { url: string; token: string }; ssh?: { close(): void; onExit?: () => void };
  generation: number; refreshing: boolean; refreshQueued: boolean; retry?: ReturnType<typeof setTimeout>;
  verification?: { promise: Promise<string | null> };
};
type FixtureOpts = { bootId?: string; now?: () => number; serverId?: () => string | undefined; moveOfferMs?: { idle: number; active: number } };

async function fixture(options: FixtureOpts = {}) {
  const local = responses();
  const rpc = startFakeUnixRpc(async (req) => {
    if (req.method === "pane.process_info") return { result: { process_info: { foreground_processes: [] } } };
    if (req.method !== "session.snapshot") throw new Error(`unexpected fixture RPC: ${req.method}`);
    return { result: { snapshot: await local.read() } };
  }, { prefix: "herdr-machine-refresh-" });
  const previousSocket = process.env["HERDR_SOCKET"];
  process.env["HERDR_SOCKET"] = rpc.socketPath;
  const terminalsLost: string[] = [];
  const push = { seed() {}, async onStatus() {}, async onEnded() {}, async onTerminalsLost(machineId: string) { terminalsLost.push(machineId); } } as unknown as PushService;
  const manager = new MachineManager(join(rpc.dir, "state"), push, new CompletionTracker(null), undefined, options);
  cleanups.push(() => {
    manager.stop(); local.finish();
    if (previousSocket === undefined) delete process.env["HERDR_SOCKET"]; else process.env["HERDR_SOCKET"] = previousSocket;
    rpc.close();
  });
  await until(() => manager.list()[0]?.state === "connected");
  const drive = manager as unknown as {
    localBusy: boolean; machines: Map<string, TestRuntime>;
    runtime(machine: Machine): TestRuntime; refresh(r: TestRuntime): Promise<void>;
    observe(r: TestRuntime): Promise<void>; disconnect(r: TestRuntime): void;
    lost(r: TestRuntime, generation: number, error: unknown): void;
  };
  const rosters: string[] = [];
  const stopRecording = manager.subscribe((event) => {
    if (event.type === "machines") for (const m of event.machines) { const st = statusOf(m); if (st) rosters.push(`${m.id}:${st}`); }
  });
  return { manager, drive, local, rosters, stopRecording, terminalsLost };
}

async function remoteFixture(options: FixtureOpts = {}) {
  const local = await fixture(options);
  let health: ((request: Request) => Response | Promise<Response>) | null = null;
  let move: (() => Response | Promise<Response>) | null = null;
  const remote = responses();
  let observer: { send(data: string): unknown } | undefined;
  let observing = false, httpStatus = 200, sshCloses = 0, terminalCloses = 0;
  let answerNext: ((captured: SessionSnapshot) => Promise<Response>) | null = null;
  let observedNext: (() => void) | undefined;
  const bridge = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(request, server) {
      if (request.headers.get("authorization") !== "Bearer fixture-token") return new Response(null, { status: 401 });
      const path = new URL(request.url).pathname;
      if (path === "/ws") return server.upgrade(request) ? undefined : new Response(null, { status: 400 });
      if (health && path === "/api/health") return health(request);
      if (path === "/api/runtime/move") return move ? move() : Response.json({ error: { code: "not_found", message: "unknown endpoint /api/runtime/move" } }, { status: 404 });
      const status = httpStatus, captured = await remote.read(), answer = answerNext;
      answerNext = null;
      return answer ? answer(captured) : Response.json({ snapshot: captured }, { status });
    },
    websocket: { open(ws) { observer = ws; }, message(_ws, data) { observing = JSON.parse(String(data)).mode === "observe"; if (observing) observedNext?.(); } },
  });
  cleanups.push(() => { remote.finish(); bridge.stop(true); });
  const runtime = local.drive.runtime({ id: "remote", name: "Fixture PC", kind: "ssh", enabled: true, state: "connecting", error: null, snapshot: null });
  runtime.endpoint = { url: `http://127.0.0.1:${bridge.port}`, token: "fixture-token" };
  runtime.ssh = { close() { sshCloses++; } };
  local.drive.machines.set(runtime.machine.id, runtime);
  await local.drive.observe(runtime);
  await until(() => observing);
  local.manager.trackTerminal(runtime.machine.id, () => { terminalCloses++; });
  return {
    ...local, remote, runtime, endpoint: runtime.endpoint,
    send: (m: ServerMessage) => observer!.send(JSON.stringify(m)),
    setHttpStatus: (s: number) => { httpStatus = s; },
    setHealth: (h: typeof health) => { health = h; },
    setMove: (m: typeof move) => { move = m; },
    answerNext: (a: (c: SessionSnapshot) => Promise<Response>) => { answerNext = a; },
    observed: (): Promise<void> => new Promise((res) => { observedNext = res; }),
    sshCloses: () => sshCloses, terminalCloses: () => terminalCloses,
  };
}
type RemoteFix = Awaited<ReturnType<typeof remoteFixture>>;

function gatedHealth() {
  const calls: { request: Request; answer(boot: string | null, status?: number): void; reply(r: Response): void }[] = [];
  let started = 0, woken: (() => void) | null = null;
  return {
    handler: (request: Request) => new Promise<Response>((res) => {
      started++;
      calls.push({ request, answer: (boot, status = 200) => res(healthJson(boot, {}, status)), reply: res });
      woken?.();
    }),
    next: async () => { while (calls.length === 0) await new Promise<void>((res) => { woken = res; }); return calls.shift()!; },
    started: () => started,
  };
}

async function healthFixture(options: Omit<FixtureOpts, "now"> = {}) {
  let clock = 0;
  const f = await remoteFixture({ ...options, now: () => clock });
  const health = gatedHealth();
  f.setHealth(health.handler);
  return {
    ...f, health,
    get clock() { return clock; },
    setClock: (v: number) => { clock = v; },
    advance: (ms = SOURCE_CHECK_INTERVAL_MS) => { clock += ms; },
  };
}

const publishedRemote = (manager: MachineManager, check: (m: Machine) => boolean): Promise<Machine[]> =>
  new Promise((res) => {
    const stop = manager.subscribe((e) => {
      if (e.type === "machines") { const r = e.machines.find((m) => m.id === "remote"); if (r && check(r)) { stop(); res(e.machines); } }
    });
  });

const remotePairs = (manager: MachineManager) => {
  const pairs: string[] = [];
  manager.subscribe((e) => {
    if (e.type !== "machines") return;
    const snap = e.machines.find((m) => m.id === "remote")?.snapshot;
    if (snap?.order_epoch) pairs.push(`${snap.order_epoch}:${snap.read_seq}`);
  });
  return pairs;
};

const heard = (manager: MachineManager, send: (m: ServerMessage) => void): Promise<void> => {
  const done = new Promise<void>((res) => {
    const stop = manager.subscribe((e) => {
      if (e.type === "machine-message" && e.machine_id === "remote" && e.message.type === "pane-exited" && e.message.pane_id === "fixture:marker") { stop(); res(); }
    });
  });
  send({ type: "pane-exited", pane_id: "fixture:marker" });
  return done;
};

const collectStatusEpochs = (manager: MachineManager) => {
  const told: string[] = [];
  manager.subscribe((e) => { if (e.type === "machine-message" && e.machine_id === "remote" && e.message.type === "pane-status") told.push(e.message.finish_epoch ?? ""); });
  return told;
};

async function seedProvenBoot(f: RemoteFix, health: ReturnType<typeof gatedHealth>, boot: string, seq: number) {
  f.remote.set(paired(boot, seq));
  await f.drive.refresh(f.runtime);
  (await health.next()).answer(boot);
  await publishedRemote(f.manager, (m) => m.source_boot_id === boot);
}

const withSavedManager = (machines: unknown[], fn: (manager: MachineManager, dir: string) => void, localReader?: () => Promise<SessionSnapshot>) =>
  withTempDir("herdr-machine-saved-", (dir) => {
    writeFiles(dir, { "machines.json": JSON.stringify(machines) });
    const manager = new MachineManager(dir, pushStub, new CompletionTracker(null), localReader);
    try { fn(manager, dir); } finally { manager.stop(); }
  });

it("dates accepted status changes before anyone asks for the roster", async () => {
  const { manager, local, stopRecording } = await fixture();
  stopRecording();
  local.set(snapshot("blocked"));
  await manager.refreshLocal();
  local.set(snapshot("working"));
  await manager.refreshLocal();
  expect(manager.list()[0]?.snapshot?.panes[0]?.changed_at).toBeGreaterThan(0);
});

it("keeps internal machine listeners without counting them as roster viewers", async () => {
  const { manager, stopRecording } = await fixture();
  stopRecording();
  const heardEvents: string[] = [];
  const unsubscribe = manager.subscribe((e) => { heardEvents.push(e.type); }, { internal: true });
  expect(manager.rosterWatched).toBe(false);
  const stopWatching = manager.subscribe(() => {});
  expect(manager.rosterWatched).toBe(true);
  stopWatching();
  expect(manager.rosterWatched).toBe(false);
  manager.localMessage({ type: "session-changed" });
  expect(heardEvents).toEqual(["machines", "machine-message"]);
  unsubscribe();
});

it("records a remote bridge failure and a later recovery without its address or token", async () => {
  const f = await remoteFixture();
  f.runtime.machine.name = "private-machine-name";
  const lines: string[] = [];
  const warn = spyOn(console, "warn").mockImplementation((line) => { lines.push(String(line)); });
  cleanups.push(() => warn.mockRestore());
  const records = () => lines.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)).filter((r) => r.event.startsWith("machine.remote."));
  const generation = f.runtime.generation;
  f.setHttpStatus(503);
  const failure = await f.drive.refresh(f.runtime).then(() => null, (e: unknown) => e);
  expect(failure).toBeInstanceOf(Error);
  f.drive.lost(f.runtime, generation, failure);
  f.drive.lost(f.runtime, generation, new Error("private-stale-error"));
  expect(records()).toHaveLength(1);
  expect(records()[0]).toMatchObject({ event: "machine.remote.failed", operation: "bridge", code: "connection_lost" });
  clearTimeout(f.runtime.retry);
  f.setHttpStatus(200);
  f.runtime.endpoint = f.endpoint;
  f.runtime.ssh = { close() {} };
  await f.drive.observe(f.runtime);
  await until(() => records().length === 2);
  expect(records()[1]).toMatchObject({ event: "machine.remote.recovered", episode_id: records()[0].episode_id });
  const joined = lines.join("\n");
  expect(joined).not.toContain("private-");
  expect(joined).not.toContain("fixture-token");
  expect(joined).not.toContain(f.endpoint.url);
});

describe("machine snapshot refresh races", () => {
  const holdObserver503 = async (f: RemoteFix) => {
    f.remote.hold();
    f.setHttpStatus(503);
    f.send({ type: "session-changed" });
    await until(() => f.remote.waiting() === 1);
  };

  it("dates a newer counter after the remote observer disconnects with an unmatched status frame", async () => {
    const { manager, drive, remote, runtime, endpoint, send } = await remoteFixture();
    const counted = (status: string, state_change_seq: number): SessionSnapshot => {
      const state = snapshot(status);
      return { ...state, agents: [{ ...state.panes[0]!, state_change_seq }] };
    };
    remote.set(counted("working", 12));
    await drive.refresh(runtime);
    remote.hold();
    const frame = Promise.withResolvers<number | undefined>();
    const off = manager.subscribe((e) => { if (e.type === "machine-message" && e.machine_id === "remote" && e.message.type === "pane-status") frame.resolve(e.message.changed_at); });
    try {
      send(statusMsg("done"));
      await until(() => remoteOf(manager)?.snapshot?.panes[0]?.changed_at !== undefined);
      const before = await frame.promise;
      expect(before).toBeGreaterThan(0);
      drive.disconnect(runtime);
      remote.set(counted("done", 15));
      remote.finish();
      await until(() => !runtime.refreshing && Date.now() > (before ?? Infinity));
      runtime.endpoint = endpoint;
      runtime.ssh = { close() {} };
      await drive.observe(runtime);
      expect(runtime.machine.snapshot?.agents[0]?.state_change_seq).toBe(15);
      expect(remoteOf(manager)?.snapshot?.panes[0]?.changed_at).toBeGreaterThan(before ?? Infinity);
    } finally { off(); }
  });

  it("forwards the hub's timestamp in the remote snapshot and pane-status, and keeps change times while unlisted", async () => {
    const { manager, drive, remote, runtime, send } = await remoteFixture();
    const incoming = snapshot("done");
    incoming.panes[0]!.changed_at = 99;
    const forwarded = Promise.withResolvers<SessionSnapshot>();
    const offSnap = manager.subscribe((e) => { if (e.type === "machine-message" && e.machine_id === "remote" && e.message.type === "snapshot") forwarded.resolve(e.message.snapshot); });
    try {
      send({ type: "snapshot", snapshot: incoming });
      await until(() => statusOf(remoteOf(manager)) === "done");
      const roster = remoteOf(manager)?.snapshot?.panes[0]?.changed_at;
      expect(roster).toBeGreaterThan(99);
      expect((await forwarded.promise).panes[0]?.changed_at).toBe(roster);
    } finally { offSnap(); }

    remote.set(snapshot("working"));
    await drive.refresh(runtime);
    const nextStatus = async () => {
      const p = Promise.withResolvers<ServerMessage>();
      const off = manager.subscribe((e) => { if (e.type === "machine-message" && e.machine_id === "remote" && e.message.type === "pane-status") { queueMicrotask(off); p.resolve(e.message); } });
      await within(p.promise.then(() => undefined));
      return p.promise;
    };
    const before = Date.now();
    let told = nextStatus();
    send(statusMsg("working", { changed_at: 99 }));
    expect(await told).not.toHaveProperty("changed_at");
    told = nextStatus();
    send(statusMsg("done", { changed_at: 99 }));
    const changed = (await told) as Extract<ServerMessage, { type: "pane-status" }>;
    expect(changed.changed_at).toBeGreaterThanOrEqual(before);
    expect(remoteOf(manager)?.snapshot?.panes[0]).toMatchObject({ agent_status: "done", changed_at: changed.changed_at });

    // Keeps change times while unlisted from manager's machines map
    drive.machines.delete("remote");
    manager.list();
    drive.machines.set("remote", runtime);
    expect(remoteOf(manager)?.snapshot?.panes[0]?.changed_at).toBe(changed.changed_at!);
  });
  const expectHealthy = (f: RemoteFix, calls: number, extra?: { endpoint?: TestRuntime["endpoint"]; generation?: number; ssh?: number; terminal?: number }) => {
    expect(f.remote.calls()).toBe(calls);
    expect(f.runtime.machine.state).toBe("connected");
    expect(f.runtime.machine.error).toBeNull();
    if (extra?.endpoint !== undefined) expect(f.runtime.endpoint).toBe(extra.endpoint);
    if (extra?.generation !== undefined) expect(f.runtime.generation).toBe(extra.generation);
    expect(f.runtime.retry).toBeUndefined();
    expect(f.sshCloses()).toBe(extra?.ssh ?? 0);
    expect(f.terminalCloses()).toBe(extra?.terminal ?? 0);
  };

  it("preserves newest snapshot on oversized stale refresh", async () => {
    const f = await remoteFixture();
    const asked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let cancelled: Promise<void> | undefined;
    f.answerNext(async (captured) => {
      asked.resolve(); await release.promise;
      const body = padded({ snapshot: captured }, OVER_SNAPSHOT_CAP);
      cancelled = body.cancelled;
      return new Response(body.stream);
    });
    const loading = f.drive.refresh(f.runtime);
    await asked.promise;
    f.remote.set(snapshot("blocked"));
    const streamed = new Promise<void>((res) => {
      const off = f.manager.subscribe((e) => {
        if (e.type === "machine-message" && e.machine_id === "remote" && e.message.type === "pane-status") { queueMicrotask(off); res(); }
      });
    });
    f.send(statusMsg("blocked"));
    await streamed;
    expect(statusOf(f.runtime.machine)).toBe("blocked");
    f.rosters.length = 0;
    release.resolve();
    await loading;
    await within(cancelled!);
    expect(statusOf(f.runtime.machine)).toBe("blocked");
    expect(f.runtime.machine.error).toBeNull();
    expect(f.rosters).not.toContain("remote:working");
    expect(f.remote.calls()).toBe(3);
  });

  it("fails an oversized current refresh without its address or token, then recovers", async () => {
    const f = await remoteFixture();
    let cancelled: Promise<void> | undefined;
    f.answerNext(async (captured) => {
      const body = padded({ snapshot: { ...captured, panes: [{ ...captured.panes[0], agent_status: "done" }] } }, OVER_SNAPSHOT_CAP);
      cancelled = body.cancelled;
      return new Response(body.stream);
    });
    const failure = await f.drive.refresh(f.runtime).then(() => null, (e: unknown) => e);
    expect(failure).toBeInstanceOf(RemoteResponseTooLarge);
    expect(String(failure)).not.toContain(f.endpoint!.url);
    expect(String(failure)).not.toContain("fixture-token");
    await within(cancelled!);
    expect(statusOf(f.runtime.machine)).toBe("working");
    await f.drive.refresh(f.runtime);
    expect(statusOf(f.runtime.machine)).toBe("working");
    expect(f.runtime.machine.error).toBeNull();
  });

  it("preserves a remote bridge's finish identity through HTTP snapshots and status events", async () => {
    const f = await remoteFixture();
    const current = snapshot("done");
    current.finish_epoch = "remote-server"; current.panes[0]!.finish_id = 3;
    f.remote.set(current);
    await f.drive.refresh(f.runtime);
    expect(f.runtime.machine.snapshot).toMatchObject({ finish_epoch: "remote-server", panes: [{ finish_id: 3 }] });
    const received = new Promise<ServerMessage>((res, rej) => {
      const timer = setTimeout(() => { off(); rej(new Error("no remote finish event")); }, 2000);
      const off = f.manager.subscribe((e) => {
        if (e.type === "machine-message" && e.machine_id === "remote" && e.message.type === "pane-status") { clearTimeout(timer); off(); res(e.message); }
      });
    });
    f.send(statusMsg("done", { finish_id: 4, finish_epoch: "remote-server" }));
    expect(await received).toMatchObject({ finish_id: 4, finish_epoch: "remote-server" });
    expect(f.runtime.machine.snapshot?.panes[0]?.finish_id).toBe(4);
  });

  it("ends a remote PC's herdr run for read finishes only once a read of the PC names another, never from a saved snapshot", async () => {
    const { manager, drive } = await fixture();
    drive.machines.set("saved", drive.runtime({ id: "saved", name: "Saved PC", kind: "ssh", enabled: true, state: "disconnected", error: null, snapshot: { ...snapshot("done"), finish_epoch: "saved-run" } }));
    expect(manager.list().find((m) => m.id === "saved")?.snapshot?.finish_epoch).toBe("saved-run");
    expect(manager.finishEnded("saved", "saved-run")).toBe(false);

    const live = await remoteFixture();
    live.remote.set({ ...snapshot("done"), finish_epoch: "remote-server" });
    await live.drive.refresh(live.runtime);
    expect(live.manager.finishEnded("remote", "remote-server")).toBe(false);
    live.remote.set({ ...snapshot("done"), finish_epoch: "remote-next" });
    await live.drive.refresh(live.runtime);
    expect(live.manager.finishEnded("remote", "remote-server")).toBe(true);
    expect(live.manager.finishEnded("remote", "remote-next")).toBe(false);
  });

  it("keeps a newer local status and retries the invalidated snapshot", async () => {
    const { manager, drive, local, rosters } = await fixture();
    local.hold();
    const loading = manager.refreshLocal();
    await until(() => local.waiting() === 1);
    local.set(snapshot("blocked"));
    for (const s of ["blocked", "working", "blocked"]) manager.localMessage(statusMsg(s));
    rosters.length = 0;
    local.answer();
    await until(() => !drive.localBusy || local.waiting() === 1);
    expect(statusOf(manager.list()[0])).toBe("blocked");
    expect(local.calls()).toBe(3);
    local.answer();
    await loading;
    expect(rosters).not.toContain("local:working");
    expect(rosters).toContain("local:blocked");
  });

  it("queues a local structure refresh requested while another is pending", async () => {
    const { manager, drive, local } = await fixture();
    local.hold();
    const loading = manager.refreshLocal();
    await until(() => local.waiting() === 1);
    local.set({ ...snapshot("blocked"), panes: [] });
    manager.localMessage({ type: "session-changed" });
    local.answer();
    await until(() => !drive.localBusy || local.waiting() === 1);
    expect(local.calls()).toBe(3);
    local.answer();
    await loading;
    expect(manager.list()[0]?.snapshot?.panes).toEqual([]);
  });

  it("reads the roster again when herdr names a local pane's agent anew, not at the next 5 s read", async () => {
    const { manager, drive, local } = await fixture();
    await manager.refreshLocal();
    manager.localAgents(snapshot("idle").panes);
    await until(() => !drive.localBusy && manager.list()[0]?.snapshot?.panes[0]?.agent === "codex");
    const before = local.calls();
    local.set({ ...snapshot("idle"), panes: [{ ...snapshot("idle").panes[0]!, agent: "opencode" }] });
    manager.localAgents([{ pane_id: "fixture:p1", agent: "opencode" }]);
    await until(() => manager.list()[0]?.snapshot?.panes[0]?.agent === "opencode");
    expect(local.calls()).toBe(before + 1);
    manager.localAgents([{ pane_id: "fixture:p1", agent: "opencode" }]);
    manager.localAgents([{ pane_id: "fixture:p1", agent: "opencode" }, { pane_id: "fixture:p2", agent: null }]);
    await until(() => !drive.localBusy);
    expect(local.calls()).toBe(before + 1);
  });

  it("hears a pane's agent anew once the pane has gone: its id used again by the same agent is read at once", async () => {
    const { manager, drive, local } = await fixture();
    await manager.refreshLocal();
    manager.localAgents(snapshot("idle").panes);
    await until(() => !drive.localBusy);
    local.set({ ...snapshot("idle"), panes: [] });
    await manager.refreshLocal();
    const closed = local.calls();
    local.set(snapshot("idle"));
    manager.localAgents(snapshot("idle").panes);
    await until(() => manager.list()[0]?.snapshot?.panes[0]?.agent === "codex" && !drive.localBusy);
    expect(local.calls()).toBe(closed + 1);
    manager.localMessage({ type: "pane-exited", pane_id: "fixture:p1" });
    await until(() => !drive.localBusy);
    const ended = local.calls();
    manager.localAgents(snapshot("idle").panes);
    await until(() => local.calls() === ended + 1 && !drive.localBusy);
  });

  it.each([
    ["keeps a newer remote status and retries the invalidated HTTP snapshot", "pane-status"],
    ["preserves a streamed remote snapshot received during an HTTP load", "snapshot"],
  ] as const)("%s", async (_label, event) => {
    const f = await remoteFixture();
    f.remote.hold();
    const loading = f.drive.refresh(f.runtime);
    await until(() => f.remote.waiting() === 1);
    f.remote.set(snapshot("blocked"));
    f.send(event === "pane-status" ? statusMsg("blocked") : { type: "snapshot", snapshot: snapshot("blocked") });
    await until(() => statusOf(f.runtime.machine) === "blocked");
    f.rosters.length = 0;
    f.remote.answer();
    await until(() => !f.runtime.refreshing || f.remote.waiting() === 1);
    expect(statusOf(f.runtime.machine)).toBe("blocked");
    expect(f.remote.calls()).toBe(3);
    f.remote.answer();
    await loading;
    if (event === "pane-status") { expect(f.rosters).not.toContain("remote:working"); expect(f.rosters).toContain("remote:blocked"); }
    else expect(f.rosters).toEqual(["local:working", "remote:blocked"]);
  });

  it.each(["pane-status", "snapshot"] as const)("retries an obsolete remote error after a newer %s without disconnecting", async (event) => {
    const f = await remoteFixture();
    const generation = f.runtime.generation;
    await holdObserver503(f);
    f.setHttpStatus(200);
    f.remote.set(snapshot("blocked"));
    f.send(event === "pane-status" ? statusMsg("blocked") : { type: "snapshot", snapshot: snapshot("blocked") });
    await until(() => statusOf(f.runtime.machine) === "blocked");
    f.rosters.length = 0;
    f.remote.answer();
    await until(() => f.remote.waiting() === 1 || f.runtime.machine.state !== "connected");
    expectHealthy(f, 3, { endpoint: f.endpoint, generation });
    f.remote.answer();
    await until(() => !f.runtime.refreshing);
    expectHealthy(f, 3);
    expect(statusOf(f.runtime.machine)).toBe("blocked");
    expect(f.rosters).not.toContain("remote:working");
  });

  it("reconnects after a current remote error from the observer", async () => {
    const f = await remoteFixture();
    await holdObserver503(f);
    f.remote.answer();
    await until(() => f.runtime.machine.state === "reconnecting");
    expect(f.remote.calls()).toBe(2);
    expect(f.runtime.machine.error).toBe("Remote herdr unavailable (503)");
    expect(f.runtime.endpoint).toBeUndefined();
    expect(f.runtime.retry).toBeDefined();
    expect(f.sshCloses()).toBe(1);
    expect(f.terminalCloses()).toBe(1);
  });

  it("does not swallow a current error after retrying an invalidated remote error", async () => {
    const f = await remoteFixture();
    await holdObserver503(f);
    f.send(statusMsg("blocked"));
    await until(() => statusOf(f.runtime.machine) === "blocked");
    f.remote.answer();
    await until(() => f.remote.waiting() === 1 || f.runtime.machine.state !== "connected");
    expectHealthy(f, 3);
    f.remote.answer();
    await until(() => f.runtime.machine.state === "reconnecting");
    expect(f.remote.calls()).toBe(3);
    expect(f.runtime.machine.error).toBe("Remote herdr unavailable (503)");
    expect(f.runtime.retry).toBeDefined();
    expect(f.sshCloses()).toBe(1);
    expect(f.terminalCloses()).toBe(1);
  });

  it("ignores an obsolete observer error after stop without retrying", async () => {
    const f = await remoteFixture();
    await holdObserver503(f);
    f.send(statusMsg("blocked"));
    await until(() => statusOf(f.runtime.machine) === "blocked");
    f.manager.stop();
    f.remote.answer();
    await until(() => !f.runtime.refreshing);
    expect(f.remote.calls()).toBe(2);
    expect(f.runtime.machine.state).toBe("disconnected");
    expect(f.runtime.machine.error).toBeNull();
    expect(statusOf(f.runtime.machine)).toBe("blocked");
    expect(f.runtime.refreshQueued).toBe(false);
    expect(f.runtime.retry).toBeUndefined();
    expect(f.sshCloses()).toBe(1);
    expect(f.terminalCloses()).toBe(1);
  });

  it("ignores an old observer error while loading a replacement bridge", async () => {
    const f = await remoteFixture();
    await holdObserver503(f);
    f.send({ type: "snapshot", snapshot: snapshot("blocked") });
    await until(() => statusOf(f.runtime.machine) === "blocked");
    f.drive.disconnect(f.runtime);
    const generation = f.runtime.generation;
    let replSsh = 0, replTerm = 0;
    f.runtime.endpoint = f.endpoint;
    f.runtime.ssh = { close() { replSsh++; } };
    f.manager.trackTerminal(f.runtime.machine.id, () => { replTerm++; });
    f.setHttpStatus(200);
    f.remote.set(snapshot("blocked"));
    await f.drive.observe(f.runtime);
    f.remote.answer();
    await until(() => f.remote.waiting() === 1 || f.runtime.machine.state !== "connected");
    expect(f.remote.calls()).toBe(3);
    expect(f.runtime.machine.state).toBe("connected");
    f.remote.answer();
    await until(() => !f.runtime.refreshing);
    expectHealthy(f, 3, { endpoint: f.endpoint, generation, ssh: 1, terminal: 1 });
    expect(statusOf(f.runtime.machine)).toBe("blocked");
    expect(replSsh).toBe(0);
    expect(replTerm).toBe(0);
  });

  it("drops a remote refresh and its queued retry when the bridge disconnects", async () => {
    const f = await remoteFixture();
    f.remote.hold();
    const loading = f.drive.refresh(f.runtime);
    await until(() => f.remote.waiting() === 1);
    f.send(statusMsg("blocked"));
    await until(() => statusOf(f.runtime.machine) === "blocked");
    f.drive.disconnect(f.runtime);
    f.rosters.length = 0;
    f.remote.answer();
    await loading;
    expect(f.remote.calls()).toBe(2);
    expect(f.runtime.machine.state).toBe("disconnected");
    expect(statusOf(f.runtime.machine)).toBe("blocked");
    expect(f.rosters).toEqual([]);
  });

  it("handles a replacement bridge's failed queued load with its own generation", async () => {
    const f = await remoteFixture();
    f.remote.hold();
    const loading = f.drive.refresh(f.runtime);
    await until(() => f.remote.waiting() === 1);
    f.drive.disconnect(f.runtime);
    f.runtime.endpoint = f.endpoint;
    f.runtime.ssh = { close() {} };
    f.setHttpStatus(503);
    await f.drive.observe(f.runtime);
    f.remote.answer();
    await until(() => f.remote.waiting() === 1);
    expect(f.remote.calls()).toBe(3);
    f.remote.answer();
    expect(await loading.then(() => null, (e: unknown) => e)).toBeNull();
    await until(() => f.runtime.machine.state === "reconnecting");
    expect(f.runtime.machine.error).toBe("Remote herdr unavailable (503)");
  });

  it("stops a local refresh without publishing or retrying its pending response", async () => {
    const { manager, local, rosters } = await fixture();
    local.hold();
    const loading = manager.refreshLocal();
    await until(() => local.waiting() === 1);
    manager.localMessage(statusMsg("blocked"));
    manager.stop();
    rosters.length = 0;
    local.answer();
    await loading;
    expect(local.calls()).toBe(2);
    expect(statusOf(manager.list()[0])).toBe("blocked");
    expect(rosters).toEqual([]);
  });
});

it("alerts once for another PC whose terminals all stopped, and passes the notice on", async () => {
  const { manager, send, terminalsLost } = await remoteFixture();
  const passed = new Promise<void>((resolve) => {
    const stop = manager.subscribe((e) => { if (e.type === "machine-message" && e.machine_id === "remote" && e.message.type === "terminals-lost") { stop(); resolve(); } });
  });
  send({ type: "terminals-lost" });
  await passed;
  expect(terminalsLost).toEqual(["remote"]);
});

describe("a bridge's agent news (#555)", () => {
  const pane = (agent: string | null) => [{ pane_id: "p1", agent }];
  it.each([
    ["tells its connection server of an agent first seen in a reconciled snapshot, once", (n: ReturnType<typeof bridgeAgentNews>, told: () => number) => {
      n.reconciled(pane(null)); expect(told()).toBe(0);
      n.reconciled(pane("claude")); expect(told()).toBe(1);
      n.reconciled(pane("claude")); expect(told()).toBe(1);
    }],
    ["leaves an agent named in a status event to that event's own frame", (n: ReturnType<typeof bridgeAgentNews>, told: () => number) => {
      n.reconciled(pane(null)); n.status(pane("codex")); n.reconciled(pane("codex")); expect(told()).toBe(0);
    }],
    ["forgets no pane a reconcile left out for being newer than its snapshot", (n: ReturnType<typeof bridgeAgentNews>, told: () => number) => {
      n.reconciled(pane("claude")); expect(told()).toBe(1);
      n.reconciled([]); n.status(pane("claude")); n.reconciled(pane("claude")); expect(told()).toBe(1);
    }],
    ["hears a pane's id anew once the pane ended", (n: ReturnType<typeof bridgeAgentNews>, told: () => number) => {
      n.reconciled(pane("claude")); n.ended("p1"); n.reconciled(pane("claude")); expect(told()).toBe(2);
    }],
  ])("%s", (_label, run) => {
    let told = 0;
    run(bridgeAgentNews(() => { told++; }), () => told);
  });
});

describe("workspace order evidence through the manager", () => {
  it("a remote opening snapshot cannot acquire freshness on arrival", async () => {
    const f = await remoteFixture();
    f.setHealth(() => healthJson("R"));
    const pairs = remotePairs(f.manager);
    f.remote.set(paired("R", 0));
    f.remote.hold();
    const before = f.remote.calls();
    const loading = f.drive.refresh(f.runtime);
    await f.remote.held();
    f.send({ type: "snapshot", snapshot: paired("R", 0) });
    await publishedRemote(f.manager, (m) => m.snapshot?.order_epoch === "R");
    expect(remoteOf(f.manager)?.snapshot).toMatchObject({ order_epoch: "R", read_seq: 0 });
    f.remote.set(paired("R", 1));
    f.remote.answer();
    await f.remote.held();
    f.remote.answer();
    await loading;
    expect(f.remote.calls() - before).toBe(2);
    expect(remoteOf(f.manager)?.snapshot).toMatchObject({ order_epoch: "R", read_seq: 1 });
    expect(pairs).toEqual(expect.arrayContaining(["R:0", "R:1"]));
    expect(pairs.indexOf("R:1")).toBeGreaterThan(pairs.lastIndexOf("R:0"));
  });

  it("fresh HTTP before stale websocket never regresses the cache or order", async () => {
    const f = await remoteFixture();
    f.setHealth(() => healthJson("R"));
    const proved = publishedRemote(f.manager, (m) => m.source_boot_id === "R");
    f.remote.set(paired("R", 1));
    await f.drive.refresh(f.runtime);
    await proved;
    const pairs = remotePairs(f.manager);
    f.send({ type: "snapshot", snapshot: paired("R", 0, "blocked") });
    await heard(f.manager, f.send);
    expect(remoteOf(f.manager)?.snapshot).toMatchObject({ order_epoch: "R", read_seq: 1, panes: [{ agent_status: "working" }] });
    expect(pairs).not.toContain("R:0");
    const roster = await (await handleMachineRequest(new Request("http://127.0.0.1/api/machines"), f.manager)).json() as { machines: Machine[] };
    expect(roster.machines.find((m) => m.id === "remote")?.snapshot).toMatchObject({ order_epoch: "R", read_seq: 1 });
  });

  it("a late read of a herdr run an HTTP read showed ended cannot bring it back with the same order pair (#2206)", async () => {
    const f = await remoteFixture();
    f.setHealth(() => healthJson("R"));
    const run = (finish_epoch: string, agent_status = "done"): SessionSnapshot => ({ ...paired("R", 0, agent_status), finish_epoch });
    const proved = publishedRemote(f.manager, (m) => m.snapshot?.finish_epoch === "A");
    f.remote.set(run("A"));
    await f.drive.refresh(f.runtime);
    await proved;
    f.remote.set(run("B"));
    await f.drive.refresh(f.runtime);
    expect(remoteOf(f.manager)?.snapshot).toMatchObject({ finish_epoch: "B", order_epoch: "R", read_seq: 0 });
    const told = collectStatusEpochs(f.manager);
    f.send({ type: "snapshot", snapshot: run("A", "blocked") });
    f.send(statusMsg("blocked", { finish_id: 9, finish_epoch: "A" }));
    f.send(statusMsg("done", { finish_id: 2, finish_epoch: "B" }));
    await heard(f.manager, f.send);
    expect(remoteOf(f.manager)?.snapshot).toMatchObject({ finish_epoch: "B", panes: [{ agent_status: "done" }] });
    expect(told).toEqual(["B"]);
    expect(f.manager.finishEnded("remote", "A")).toBe(true);
    expect(f.manager.finishEnded("remote", "B")).toBe(false);
    f.remote.hold();
    f.send({ type: "snapshot", snapshot: run("C") });
    await heard(f.manager, f.send);
    expect(remoteOf(f.manager)?.snapshot?.finish_epoch).toBe("C");
    expect(f.manager.finishEnded("remote", "B")).toBe(false);
    expect(f.manager.finishEnded("remote", "C")).toBe(false);
    const reread = publishedRemote(f.manager, (m) => m.snapshot?.finish_epoch === "B");
    f.remote.finish();
    await reread;
    expect(f.manager.finishEnded("remote", "A")).toBe(true);
    expect(f.manager.finishEnded("remote", "C")).toBe(true);
  });

  it("a snapshot held for health that a status laid another run over names no server for that run (#2206)", async () => {
    const f = await healthFixture();
    const run = (finish_epoch: string): SessionSnapshot => ({ ...paired("R", 0, "done"), finish_epoch });
    f.remote.set(run("A"));
    await f.drive.refresh(f.runtime);
    const call = await f.health.next();
    f.remote.hold();
    f.send(statusMsg("done", { finish_id: 1, finish_epoch: "B" }));
    await heard(f.manager, f.send);
    const proved = publishedRemote(f.manager, (m) => m.source_boot_id === "R");
    call.answer("R");
    await proved;
    expect(remoteOf(f.manager)?.snapshot).toMatchObject({ order_epoch: "R", finish_epoch: "B" });
    f.remote.set(run("C"));
    const settled = publishedRemote(f.manager, (m) => m.snapshot?.finish_epoch === "C");
    f.remote.finish();
    await settled;
    expect(f.manager.finishEnded("remote", "B")).toBe(true);
    const told = collectStatusEpochs(f.manager);
    f.send(statusMsg("working", { finish_id: 1, finish_epoch: "B" }));
    await heard(f.manager, f.send);
    expect(told).toEqual(["B"]);
    expect(f.manager.finishEnded("remote", "B")).toBe(false);
  });

  it("a status heard before a connection's health proof cannot end its run for good under the cached roster's server (#2206)", async () => {
    const f = await healthFixture();
    const run = (server: string, finish_epoch: string, seq = 0, agent_status = "done"): SessionSnapshot => ({ ...paired(server, seq, agent_status), finish_epoch });
    const reconnect = async () => {
      const open = f.observed();
      f.drive.disconnect(f.runtime);
      f.runtime.endpoint = f.endpoint; f.runtime.ssh = { close() {} };
      f.advance();
      await f.drive.observe(f.runtime);
      await open;
    };
    f.remote.set(run("R", "A"));
    await f.drive.refresh(f.runtime);
    const provedR = publishedRemote(f.manager, (m) => m.snapshot?.finish_epoch === "A");
    (await f.health.next()).answer("R");
    await provedR;
    await f.drive.refresh(f.runtime);
    f.remote.set(run("S", "B"));
    await reconnect();
    const slow = await f.health.next();
    f.send(statusMsg("working", { finish_id: 1, finish_epoch: "B" }));
    await heard(f.manager, f.send);
    expect(remoteOf(f.manager)?.snapshot).toMatchObject({ order_epoch: "R", finish_epoch: "B" });
    f.remote.set(run("R", "A", 1));
    await reconnect();
    slow.answer("S");
    const backR = publishedRemote(f.manager, (m) => m.snapshot?.read_seq === 1);
    (await f.health.next()).answer("R");
    await backR;
    await f.drive.refresh(f.runtime);
    expect(f.manager.finishEnded("remote", "A")).toBe(false);
    expect(f.manager.finishEnded("remote", "B")).toBe(true);
    f.remote.set(run("S", "B", 2, "blocked"));
    await reconnect();
    expect(f.runtime.verification).toBeDefined();
    const backS = publishedRemote(f.manager, (m) => m.snapshot?.order_epoch === "S");
    (await f.health.next()).answer("S");
    await backS;
    expect(remoteOf(f.manager)?.snapshot).toMatchObject({ finish_epoch: "B", panes: [{ agent_status: "blocked" }] });
    expect(f.manager.finishEnded("remote", "B")).toBe(false);
  });

  it("remote epoch proof comes only from manager sideband health", async () => {
    const f = await healthFixture({ bootId: "local-boot" });
    expect(f.manager.list()[0]?.source_boot_id).toBe("local-boot");
    f.send({ type: "snapshot", snapshot: paired("R", 0) });
    const call = await f.health.next();
    expect(call.request.headers.get("authorization")).toBe(`Bearer ${f.runtime.endpoint!.token}`);
    expect(remoteOf(f.manager)?.source_boot_id).toBeUndefined();
    const proved = publishedRemote(f.manager, (m) => m.source_boot_id === "R");
    call.answer("R");
    await proved;
    expect(remoteOf(f.manager)?.snapshot).toMatchObject({ order_epoch: "R", read_seq: 0 });
  });

  it("names each PC by its relay ID from own server or remote health, and keeps it across restarts (#2876)", async () => {
    const own = "ab".repeat(16), theirs = "cd".repeat(16);
    const f = await remoteFixture({ serverId: () => own });
    f.setHealth(() => healthJson("R", { server_id: theirs }));
    expect(f.manager.list()[0]?.server_id).toBe(own);
    const proved = publishedRemote(f.manager, (m) => m.source_boot_id === "R");
    f.send({ type: "snapshot", snapshot: paired("R", 0) });
    await proved;
    expect(remoteOf(f.manager)?.server_id).toBe(theirs);

    const id = "0f0f0f0f-0000-4000-8000-000000000001";
    withSavedManager([{ id, name: "Office", enabled: false, target: { destination: "office" }, server_id: theirs, snapshot: null }], (manager, dir) => {
      expect(manager.list().find((m) => m.id === id)?.server_id).toBe(theirs);
      manager.patch(id, { name: "Office 2" });
      expect(JSON.parse(readFileSync(join(dir, "machines.json"), "utf8"))[0].server_id).toBe(theirs);
    });
  });

  it("a connection's first epoch is published only once its health proves it", async () => {
    const f = await healthFixture();
    const pairs = remotePairs(f.manager);
    f.send({ type: "snapshot", snapshot: paired("R", 0, "blocked") });
    const call = await f.health.next();
    await heard(f.manager, f.send);
    expect(remoteOf(f.manager)?.snapshot?.order_epoch).toBeUndefined();
    expect(pairs).toEqual([]);
    const proved = publishedRemote(f.manager, (m) => m.snapshot?.order_epoch === "R");
    call.answer("R");
    await proved;
    expect(remoteOf(f.manager)).toMatchObject({ source_boot_id: "R", snapshot: { order_epoch: "R", read_seq: 0, panes: [{ agent_status: "blocked" }] } });
  });

  it("a reconnect cannot replace a cached epoch before health proves the new one", async () => {
    const f = await healthFixture();
    await seedProvenBoot(f, f.health, "R1", 5);
    f.drive.disconnect(f.runtime);
    f.runtime.endpoint = f.endpoint;
    f.setClock(SOURCE_CHECK_INTERVAL_MS);
    const pairs = remotePairs(f.manager);
    f.remote.set(paired("R2", 0, "blocked"));
    await f.drive.refresh(f.runtime);
    const call = await f.health.next();
    expect(remoteOf(f.manager)?.snapshot).toMatchObject({ order_epoch: "R1", read_seq: 5 });
    expect(remoteOf(f.manager)?.source_boot_id).toBeUndefined();
    expect(pairs).not.toContain("R2:0");
    const proved = publishedRemote(f.manager, (m) => m.snapshot?.order_epoch === "R2");
    call.answer("R2");
    await proved;
    expect(remoteOf(f.manager)).toMatchObject({ source_boot_id: "R2", snapshot: { order_epoch: "R2", read_seq: 0 } });
  });

  it("restored remote state has no boot proof", () => {
    const id = "0f2b2a4c-1111-4222-8333-944455556666";
    withSavedManager([{ id, name: "saved", enabled: false, target: { destination: "saved" }, source_boot_id: "R", snapshot: paired("R", 4) }], (manager) => {
      const saved = manager.list().find((m) => m.id === id);
      expect(saved?.snapshot).toMatchObject({ order_epoch: "R", read_seq: 4 });
      expect(saved?.source_boot_id).toBeUndefined();
    }, async () => snapshot());
  });

  it("old-generation health cannot retire a receipt epoch", async () => {
    const f = await healthFixture();
    await seedProvenBoot(f, f.health, "R1", 2);
    f.setClock(SOURCE_CHECK_INTERVAL_MS);
    f.send({ type: "snapshot", snapshot: paired("R2", 0, "blocked") });
    const stale = await f.health.next();
    expect(remoteOf(f.manager)?.snapshot).toMatchObject({ order_epoch: "R1", read_seq: 2 });
    const check = f.runtime.verification!.promise;
    f.runtime.generation++;
    const pairs = remotePairs(f.manager);
    stale.answer("R2");
    expect(await check).toBeNull();
    expect(remoteOf(f.manager)).toMatchObject({ source_boot_id: "R1", snapshot: { order_epoch: "R1", read_seq: 2 } });
    expect(pairs).not.toContain("R2:0");
  });

  it("a health answer past its ceiling proves nothing, and one at it proves the epoch", async () => {
    const f = await healthFixture();
    const sized = (boot: string, total: number) => new Response(padded({ ok: true, web_ui: { boot_id: boot, revision: null } }, total).stream);
    const pairs = remotePairs(f.manager);
    f.send({ type: "snapshot", snapshot: paired("R", 0) });
    const over = await f.health.next();
    const check = f.runtime.verification!.promise;
    over.reply(sized("R", REMOTE_LIMITS.health + 1));
    expect(await check).toBeNull();
    expect(remoteOf(f.manager)?.source_boot_id).toBeUndefined();
    expect(pairs).toEqual([]);
    f.setClock(SOURCE_CHECK_INTERVAL_MS);
    const proved = publishedRemote(f.manager, (m) => m.source_boot_id === "R" && m.snapshot?.order_epoch === "R");
    f.send({ type: "snapshot", snapshot: paired("R", 0) });
    (await f.health.next()).reply(sized("R", REMOTE_LIMITS.health));
    await proved;
  });

  it("a validation superseded in the same generation publishes nothing", async () => {
    const f = await healthFixture();
    f.send({ type: "snapshot", snapshot: paired("R1", 0) });
    const stale = await f.health.next();
    const check = f.runtime.verification!.promise;
    const generation = f.runtime.generation;
    f.runtime.endpoint = { ...f.runtime.endpoint! };
    const pairs = remotePairs(f.manager);
    stale.answer("R1");
    expect(await check).toBeNull();
    await heard(f.manager, f.send);
    expect(f.runtime.generation).toBe(generation);
    expect(remoteOf(f.manager)?.source_boot_id).toBeUndefined();
    expect(remoteOf(f.manager)?.snapshot?.order_epoch).toBeUndefined();
    expect(pairs).toEqual([]);
  });

  it("a proven source restart replaces the cache with the new server's read", async () => {
    const f = await healthFixture();
    await seedProvenBoot(f, f.health, "R1", 3);
    f.setClock(SOURCE_CHECK_INTERVAL_MS);
    f.send({ type: "snapshot", snapshot: paired("R2", 0, "blocked") });
    const proved = publishedRemote(f.manager, (m) => m.source_boot_id === "R2" && m.snapshot?.order_epoch === "R2");
    (await f.health.next()).answer("R2");
    await proved;
    expect(remoteOf(f.manager)?.snapshot).toMatchObject({ order_epoch: "R2", read_seq: 0, panes: [{ agent_status: "blocked" }] });
  });

  it("a snapshot held for health cannot overwrite a status heard while it waited", async () => {
    const f = await healthFixture();
    await seedProvenBoot(f, f.health, "R1", 3);
    f.setClock(SOURCE_CHECK_INTERVAL_MS);
    f.remote.set(paired("R2", 1, "blocked"));
    f.remote.hold();
    f.send({ type: "snapshot", snapshot: paired("R2", 0, "working") });
    const call = await f.health.next();
    const statusHeard = new Promise<void>((res) => {
      const stop = f.manager.subscribe((e) => { if (e.type === "machine-message" && e.message.type === "pane-status") { stop(); res(); } });
    });
    f.send(statusMsg("blocked"));
    await statusHeard;
    await f.remote.held();
    expect(remoteOf(f.manager)?.snapshot).toMatchObject({ order_epoch: "R1", read_seq: 3, panes: [{ agent_status: "blocked" }] });
    const pairs = remotePairs(f.manager);
    const proved = publishedRemote(f.manager, (m) => m.source_boot_id === "R2");
    call.answer("R2");
    await proved;
    expect(remoteOf(f.manager)?.snapshot).toMatchObject({ order_epoch: "R2", read_seq: 0, panes: [{ agent_status: "blocked" }] });
    const current = publishedRemote(f.manager, (m) => m.snapshot?.read_seq === 1);
    f.remote.finish();
    await current;
    expect(remoteOf(f.manager)?.snapshot).toMatchObject({ order_epoch: "R2", read_seq: 1, panes: [{ agent_status: "blocked" }] });
    expect(pairs.filter((p) => p.startsWith("R2:"))).toEqual(["R2:0", "R2:1"]);
  });

  it("concurrent verification queries start one health call", async () => {
    const f = await healthFixture();
    const answers = Array.from({ length: 32 }, () => f.manager.verifySourceBoot("remote", new AbortController().signal));
    const call = await f.health.next();
    expect(f.health.started()).toBe(1);
    call.answer("R");
    const settled = await Promise.all(answers);
    expect(f.health.started()).toBe(1);
    expect(settled[0]).toEqual({ boot_id: "R" });
    expect(settled.slice(1).every((a) => "refused" in a && a.refused === "unverified")).toBe(true);
  });

  it("sequential verification queries obey the per-PC start interval", async () => {
    const f = await healthFixture();
    f.setHealth(() => healthJson("R"));
    const second = f.drive.runtime({ id: "remote-2", name: "Second fixture", kind: "ssh", enabled: true, state: "connected", error: null, snapshot: null });
    second.endpoint = f.endpoint;
    f.drive.machines.set("remote-2", second);
    expect(await f.manager.verifySourceBoot("remote")).toEqual({ boot_id: "R" });
    f.setClock(500);
    expect(await f.manager.verifySourceBoot("remote")).toEqual({ refused: "interval" });
    expect(await f.manager.verifySourceBoot("remote-2")).toEqual({ boot_id: "R" });
    f.setClock(SOURCE_CHECK_INTERVAL_MS - 1);
    expect(await f.manager.verifySourceBoot("remote")).toEqual({ refused: "interval" });
    f.setClock(SOURCE_CHECK_INTERVAL_MS);
    expect(await f.manager.verifySourceBoot("remote")).toEqual({ boot_id: "R" });
    second.generation++;
    f.setClock(SOURCE_CHECK_INTERVAL_MS + 400);
    expect(await f.manager.verifySourceBoot("remote-2")).toEqual({ refused: "interval" });
  });

  it("a caller's abort ends only its own wait, and a lost connection refuses every caller", async () => {
    const f = await healthFixture();
    const leaving = new AbortController();
    const asked = f.manager.verifySourceBoot("remote", leaving.signal);
    const call = await f.health.next();
    leaving.abort();
    expect(await asked).toEqual({ refused: "unverified" });
    const proved = publishedRemote(f.manager, (m) => m.source_boot_id === "R");
    call.answer("R");
    await proved;
    (f.manager as unknown as { sourceStarts: Map<string, number> }).sourceStarts.clear();
    const lost = f.manager.verifySourceBoot("remote", new AbortController().signal);
    await f.health.next();
    f.drive.disconnect(f.runtime);
    expect(await lost).toEqual({ refused: "unverified" });
    expect(remoteOf(f.manager)?.source_boot_id).toBeUndefined();
  });

  it("a failed health answer proves nothing and a later one can, while local answers without calling remote", async () => {
    const f = await healthFixture({ bootId: "local-boot" });
    expect(await f.manager.verifySourceBoot("local")).toEqual({ boot_id: "local-boot" });
    expect(await f.manager.verifySourceBoot("nobody")).toEqual({ refused: "unknown" });
    expect(f.health.started()).toBe(0);
    const first = f.manager.verifySourceBoot("remote");
    (await f.health.next()).answer(null, 503);
    expect(await first).toEqual({ refused: "unverified" });
    expect(remoteOf(f.manager)?.source_boot_id).toBeUndefined();
    f.setClock(SOURCE_CHECK_INTERVAL_MS);
    const again = f.manager.verifySourceBoot("remote");
    (await f.health.next()).answer("R");
    expect(await again).toEqual({ boot_id: "R" });
  });

  it("GET /api/machines?verify_source_boot answers a fresh proof or a refusal", async () => {
    const f = await healthFixture({ bootId: "local-boot" });
    f.setHealth(() => healthJson("R"));
    const ask = (query: string) => handleMachineRequest(new Request(`http://127.0.0.1/api/machines${query}`), f.manager);
    expect(Object.keys(await (await ask("")).json())).toEqual(["machines"]);
    for (const [q, status] of [["?verify_source_boot=", 400], ["?verify_source_boot=remote&verify_source_boot=local", 400], ["?verify_source_boot=nobody", 404]] as const) {
      expect((await ask(q)).status).toBe(status);
    }
    const local = await ask("?verify_source_boot=local");
    expect(local.headers.get("cache-control")).toBe("no-store");
    expect((await local.json() as { verified_source_boot: unknown }).verified_source_boot).toEqual({ machine_id: "local", boot_id: "local-boot" });
    expect((await (await ask("?verify_source_boot=remote")).json() as { verified_source_boot: unknown }).verified_source_boot).toEqual({ machine_id: "remote", boot_id: "R" });
    const refused = await ask("?verify_source_boot=remote");
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe("1");
    expect(await refused.json()).toMatchObject({ error: { code: "source_unverified" } });
    expect(JSON.stringify(await (await ask("")).json())).not.toContain("fixture-token");
  });
});

describe("saving a remote PC's snapshot", () => {
  it("rewrites machines.json durably, and only when a refresh changed what it holds", async () => {
    const callbacks = new Map<unknown, () => void>(), realSetTimeout = globalThis.setTimeout, temporaries: string[] = [];
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((cb: () => void, ms?: number, ...args: unknown[]) => {
      const t = realSetTimeout(cb, ms, ...args); callbacks.set(t, cb); return t;
    }) as unknown as typeof setTimeout);
    const open = spyOn(privateStateFs, "openSync").mockImplementation(((path: string, flags: string, mode?: number) => {
      if (flags === "wx" && path.includes("machines.json")) temporaries.push(path);
      return openSync(path, flags, mode);
    }) as typeof openSync);
    const fsync = spyOn(privateStateFs, "fsyncSync");
    cleanups.push(() => { timers.mockRestore(); open.mockRestore(); fsync.mockRestore(); });
    const f = await remoteFixture();
    const internals = f.manager as unknown as { stateDir: string; saveTimer?: ReturnType<typeof setTimeout> };
    const refreshed = async () => {
      await f.drive.refresh(f.runtime);
      const timer = internals.saveTimer, save = callbacks.get(timer);
      expect(save).toBeDefined();
      clearTimeout(timer); save!();
      expect(internals.saveTimer).toBeUndefined();
    };
    const saved = () => JSON.parse(readFileSync(join(internals.stateDir, "machines.json"), "utf8")) as { snapshot: SessionSnapshot | null }[];
    await refreshed();
    expect(temporaries).toHaveLength(1);
    expect(fsync).toHaveBeenCalled();
    expect(saved()[0]!.snapshot?.panes[0]?.agent_status).toBe("working");
    await refreshed(); await refreshed();
    expect(temporaries).toHaveLength(1);
    f.remote.set(snapshot("done"));
    await refreshed();
    expect(temporaries).toHaveLength(2);
    expect(saved()[0]!.snapshot?.panes[0]?.agent_status).toBe("done");
  });
});

it("shows a connected PC's move to herdr-core on its roster, one read at a time, often while it runs, and drops it when the PC goes", async () => {
  const f = await remoteFixture({ moveOfferMs: { idle: 60_000, active: 1 } });
  await until(() => f.runtime.machine.runtime_move === null);
  const told: unknown[] = [];
  f.manager.subscribe((e) => { if (e.type === "machines") told.push(e.machines.find((m) => m.id === "remote")?.runtime_move); });
  let answer: unknown = { available: true, plan: { workspaces: [], panes: [], ready: true, revision: "r1" }, status: { state: "idle" } };
  let failing = false, reads = 0, open = 0, most = 0;
  let held: ReturnType<typeof Promise.withResolvers<void>> | null = Promise.withResolvers<void>();
  f.setMove(async () => {
    reads++; open++; most = Math.max(most, open);
    if (held) await held.promise;
    open--;
    return failing ? Response.json({ error: { code: "connect_failed", message: "herdr did not answer" } }, { status: 502 }) : Response.json(answer);
  });
  f.manager.moveOfferSoon("remote");
  await until(() => open === 1);
  f.manager.moveOfferSoon("remote");
  held.resolve(); held = null;
  await until(() => reads === 2 && open === 0);
  expect(most).toBe(1);
  const idleMove = { serving: "herdr" as const, offered: true, reason: null, status: { state: "idle" as const } };
  expect(f.runtime.machine.runtime_move).toEqual(idleMove);
  expect(told).toContainEqual(idleMove);
  answer = { available: true, plan: { workspaces: [], panes: [], ready: false, revision: "r1" }, status: { state: "waiting", revision: "r1" } };
  f.manager.moveOfferSoon("remote");
  await until(() => reads >= 6);
  expect(f.runtime.machine.runtime_move?.status).toEqual({ state: "waiting" });
  failing = true;
  const before = reads;
  await until(() => reads >= before + 3);
  expect(f.runtime.machine.runtime_move?.status).toEqual({ state: "waiting" });
  failing = false;
  const secret = "/home/someone/secret-project";
  answer = { available: true, plan: { workspaces: [], panes: [], ready: true, revision: "r2" }, status: { state: "rolled_back", reason: `could not start ${secret}`, left: [{ pane_id: "w1:p1", agent: "claude", why: `${secret} is gone` }] } };
  await until(() => f.runtime.machine.runtime_move?.status.state === "rolled_back");
  expect(f.runtime.machine.runtime_move?.status).toEqual({ state: "rolled_back", left: 1 });
  expect(await (await handleMachineRequest(new Request("http://127.0.0.1/api/machines"), f.manager, undefined, undefined, true)).text()).not.toContain("secret-project");
  answer = { available: false, reason: `cannot move ${secret}`, status: { state: "idle" } };
  f.manager.moveOfferSoon("remote");
  await until(() => f.runtime.machine.runtime_move === null);
  answer = { available: false, reason: "not_herdr", status: { state: "idle" } };
  f.manager.moveOfferSoon("remote");
  await until(() => f.runtime.machine.runtime_move?.serving === "herdr-core");
  expect(f.runtime.machine.runtime_move).toEqual({ serving: "herdr-core", offered: false, reason: "not_herdr", status: { state: "idle" } });
  f.drive.disconnect(f.runtime);
  expect(f.runtime.machine.runtime_move).toBeUndefined();
});
