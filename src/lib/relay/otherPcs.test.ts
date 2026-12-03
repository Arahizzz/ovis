import { afterEach, expect, it, jest, spyOn } from "bun:test";
import type { Machine } from "../../../shared/machines.ts";
import type { SessionSnapshot } from "../../../shared/protocol.ts";
import { shareSeen } from "../api.ts";
import { withGlobals } from "../test-helpers.ts";
import { CarrierDownError, type Transport } from "../transport.ts";
import { FOLD_CLOSE_MS, machineTitle, otherPcId, OtherPcs, RETRY_MS, routedTransport, type OtherPcEvents, type OtherPcsDeps, type OtherPcTransport } from "./otherPcs.ts";

afterEach(() => { jest.restoreAllMocks(); });

interface FakePc { transport: OtherPcTransport; closed: boolean; events?: OtherPcEvents; fatal: () => void; requests: string[] }

function harness(account?: OtherPcsDeps["account"]) {
  const opened: string[] = [], pcs = new Map<string, FakePc>(), refuse = new Set<string>(), storage = new Map<string, string>();
  const timers = new Map<number, { run: () => void; ms: number }>();
  let health: Record<string, unknown> = { herdr: { version: "0.7.0", protocol: 22 } }, nextTimer = 0, hidden = false, visibility = (): void => {};
  const list = new OtherPcs({
    open: async (serverId, _signal, fatal) => {
      opened.push(serverId);
      if (refuse.has(serverId)) throw new Error("off");
      const pc: FakePc = { closed: false, fatal, requests: [], transport: null as unknown as OtherPcTransport };
      pc.transport = {
        kind: "relay", route: "relay",
        fetch: async (input) => { pc.requests.push(`fetch ${String(input)}`); return Response.json(String(input) === "/api/health" ? health : {}); },
        openSocket: (url) => { pc.requests.push(`socket ${url}`); return {} as never; },
        openEventSource: (url) => { pc.requests.push(`events ${url}`); return {} as never; },
        resourceUrl: (path) => { pc.requests.push(`resource ${path}`); return path; },
        close: () => { pc.closed = true; },
      };
      pcs.set(serverId, pc);
      return pc.transport;
    },
    events: (machineId, _t, events) => { pcs.get(machineId.replace("shell-pc-", ""))!.events = events; return () => {}; },
    hidden: () => hidden,
    onVisibility: (l) => { visibility = l; return () => {}; },
    setTimeout: (run, ms) => { const id = nextTimer++; timers.set(id, { run, ms }); return () => { timers.delete(id); }; },
    storage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => { storage.set(k, v); } },
    foldKey: (id) => `fold:${id}`,
    ...(account ? { account } : {}),
  });
  const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
  const runTimers = () => { const due = [...timers.values()]; timers.clear(); for (const { run } of due) run(); };
  const openOne = async (id: string) => { list.setCandidates([pc(id)]); list.setFolded(otherPcId(id), false); await settle(); return pcs.get(id)!; };
  const exhaustRetries = async (id: string, check?: { kind: string }) => {
    refuse.add(id); list.setCandidates([pc(id, check)]); list.setFolded(otherPcId(id), false); await settle();
    for (const wait of RETRY_MS) {
      expect([...timers.values()].map(({ ms }) => ms)).toEqual([wait]);
      expect(list.rows().find((m) => m.id === otherPcId(id))?.state).toBe("disconnected");
      runTimers(); await settle();
    }
  };
  return {
    list, opened, pcs, refuse, storage, runTimers, settle, openOne, exhaustRetries,
    delays: () => [...timers.values()].map(({ ms }) => ms),
    setHealth: (next: Record<string, unknown>) => { health = next; },
    setHidden: (v: boolean) => { hidden = v; visibility(); },
    open: () => [...pcs.entries()].filter(([, p]) => !p.closed).map(([id]) => id),
  };
}

const snapshot = (ws: string): SessionSnapshot => ({ workspaces: [{ workspace_id: ws, label: ws }], tabs: [], panes: [], agents: [] } as unknown as SessionSnapshot);
const self = (ws: string): Machine => ({ id: "local", name: "Home", kind: "local", enabled: true, state: "connected", error: null, snapshot: snapshot(ws) });
const pc = (id: string, check?: { kind: string }) => ({ server_id: id, name: `PC ${id}`, relay: "wss://relay.ovis.sh", ...(check ? { check } : {}) });
const row = (h: ReturnType<typeof harness>, id: string) => h.list.rows().find((m) => m.id === otherPcId(id));
const accountRow = (id = "a", over: Partial<{ name: string; off: boolean }> = {}) => ({ server_id: id, name: over.name ?? `PC ${id}`, relay: "wss://relay.ovis.sh", open: true, off: over.off ?? false });

it("lists folded/unconnected until unfolded, restores persisted unfold, closes 2 min after fold, and drops while hidden", async () => {
  const h = harness();
  h.list.setCandidates([pc("a"), pc("b")]);
  expect(h.list.rows().map((m) => [m.id, m.state, m.kind, m.server_id])).toEqual([["shell-pc-a", "disconnected", "relay", "a"], ["shell-pc-b", "disconnected", "relay", "b"]]);
  expect([h.list.folded(otherPcId("a")), h.opened]).toEqual([true, []]);

  h.list.setFolded(otherPcId("a"), false);
  await h.settle();
  expect([h.opened, row(h, "a")?.state]).toEqual([["a"], "connecting"]);
  h.pcs.get("a")!.events!.live(true);
  h.pcs.get("a")!.events!.machines([self("ovis"), { ...self("other"), id: "ssh-1" }]);
  expect(row(h, "a")).toMatchObject({ state: "connected", route: "relay", name: "PC a", snapshot: snapshot("ovis"), herdr: { version: "0.7.0", protocol: 22 } });
  expect(h.storage.get("fold:shell-pc-a")).toBe("0");

  // fold then unfold cancels close; fold and wait closes after FOLD_CLOSE_MS
  h.list.setFolded(otherPcId("a"), true); expect(h.open()).toEqual(["a"]);
  h.list.setFolded(otherPcId("a"), false); h.runTimers(); expect(h.open()).toEqual(["a"]);
  h.list.setFolded(otherPcId("a"), true);
  expect([h.delays(), FOLD_CLOSE_MS]).toEqual([[120_000], 2 * 60_000]);
  h.runTimers();
  expect([h.open(), row(h, "a")?.state]).toEqual([[], "disconnected"]);

  // hidden drops all and reopens unfolded on visible
  for (const id of ["a", "b"]) h.list.setFolded(otherPcId(id), false);
  await h.settle();
  expect(h.open().sort()).toEqual(["a", "b"]);
  h.setHidden(true); expect(h.open()).toEqual([]);
  h.setHidden(false); await h.settle();
  expect(h.open().sort()).toEqual(["a", "b"]);

  // persisted unfold opens immediately
  const h2 = harness();
  h2.storage.set("fold:shell-pc-a", "0");
  h2.list.setCandidates([pc("a")]);
  await h2.settle();
  expect(h2.opened).toEqual(["a"]);
});

it.each(["unfold-fourth", "folded-grace", "in-use"] as const)("enforces 3-session cap (%s)", async (mode) => {
  const h = harness();
  h.list.setCandidates(["a", "b", "c", "d"].map((id) => pc(id)));
  for (const id of ["a", "b", "c"]) h.list.setFolded(otherPcId(id), false);
  await h.settle();
  if (mode === "folded-grace") { h.list.setFolded(otherPcId("a"), true); expect(h.open().sort()).toEqual(["a", "b", "c"]); h.list.setFolded(otherPcId("d"), false); }
  else if (mode === "unfold-fourth") h.list.setFolded(otherPcId("d"), false);
  else h.list.setInUse(otherPcId("d"));
  await h.settle();
  expect([h.open().sort(), h.list.folded(otherPcId("a"))]).toEqual([["b", "c", "d"], true]);
  if (mode === "unfold-fourth") {
    expect(h.storage.get("fold:shell-pc-a")).toBe("1");
    h.list.setInUse(otherPcId("a"));
    expect(h.list.folded(otherPcId("a"))).toBe(false);
  }
});

it("keeps in-use PC connected whether folded or not, respects user folds, and counts it in the three", async () => {
  const h = harness();
  h.list.setCandidates(["a", "b", "c", "d"].map((id) => pc(id)));
  h.list.setFolded(otherPcId("b"), true);
  h.list.setInUse(otherPcId("a"));
  await h.settle();
  expect([h.open(), h.list.folded(otherPcId("a")), h.storage.has("fold:shell-pc-a")]).toEqual([["a"], false, false]);
  h.list.setInUse(otherPcId("b"));
  await h.settle();
  expect([h.list.folded(otherPcId("b")), h.open().sort()]).toEqual([true, ["a", "b"]]);
  for (const id of ["c", "d"]) h.list.setFolded(otherPcId(id), false);
  await h.settle();
  expect([h.open().sort(), h.list.folded(otherPcId("a"))]).toEqual([["b", "c", "d"], true]);
  h.list.setInUse("local"); h.runTimers();
  expect(h.open().sort()).toEqual(["c", "d"]);
  h.list.setInUse(otherPcId("a"));
  expect(h.list.folded(otherPcId("a"))).toBe(false);
});

it("lists account PCs, notifies only on changes, and reflects cleared rows after failed read", async () => {
  let rows = [accountRow("a", { name: "Desk" })], reads = 0, fail = false, told = 0;
  spyOn(console, "warn").mockImplementation(() => {});
  const { list } = harness({ rows: () => rows, read: async () => { reads += 1; if (fail) { rows = []; throw new Error("offline"); } } });
  list.subscribe(() => { told += 1; });
  expect(list.accountPcs()).toEqual([]);
  await list.readAccount();
  expect([list.accountPcs(), told]).toEqual([rows, 1]);
  await list.readAccount();
  expect([reads, told]).toEqual([2, 1]);
  rows = [{ ...rows[0]!, off: true }];
  await list.readAccount();
  expect([list.accountPcs()[0]?.off, told]).toEqual([true, 2]);
  fail = true;
  await list.readAccount();
  expect(list.accountPcs()).toEqual([]);
});

it("retries twice, gives back to link until newer check answers, and drops on fatal", async () => {
  const h = harness(), first = { kind: "answered" };
  await h.exhaustRetries("a", first);
  expect([h.opened, h.list.rows()]).toEqual([["a", "a", "a"], []]);
  h.list.setCandidates([pc("a", first)]);
  expect(h.list.rows()).toEqual([]);
  h.refuse.delete("a");
  h.list.setCandidates([pc("a", { kind: "answered" })]);
  await h.settle();
  expect(row(h, "a")?.state).toBe("connecting");
  h.pcs.get("a")!.fatal();
  expect([h.list.rows(), h.open()]).toEqual([[], []]);
});

it.each([false, true])("readAccount after exhausted retries reopens only when not disposed (dispose=%s)", async (dispose) => {
  const h = harness({ rows: () => [accountRow("a")], read: async () => {} });
  await h.exhaustRetries("a");
  expect([h.opened, row(h, "a")]).toEqual([["a", "a", "a"], undefined]);
  h.refuse.delete("a");
  const read = h.list.readAccount();
  if (dispose) h.list.dispose();
  await read; await h.settle();
  expect(h.opened).toEqual(dispose ? ["a", "a", "a"] : ["a", "a", "a", "a"]);
  if (!dispose) expect(row(h, "a")).toBeDefined();
});

it("reflects remote PC error, watch role, reconnect state, pane statuses, and header titles", async () => {
  const h = harness();
  h.setHealth({ herdr: { version: "0.7.0", protocol: 22 }, auth: { role: "watch" } });
  const told: { machine_id: string; type: string }[] = [], pushed: string[] = [];
  h.list.onMachineMessage((e) => told.push({ machine_id: e.machine_id, type: e.message.type }));
  const events = (await h.openOne("a")).events!;
  events.live(true);
  events.machines([{ ...self("ovis"), state: "error", error: "herdr is not running" }]);
  expect(row(h, "a")).toMatchObject({ state: "error", error: "herdr is not running", view_only: true });
  events.live(false); events.live(true);
  expect(row(h, "a")?.state).toBe("reconnecting");
  h.list.onPush((m) => pushed.push(m.state));
  const panes = { ...snapshot("ovis"), panes: [{ pane_id: "p1", workspace_id: "ovis", agent_status: "idle" }] } as unknown as SessionSnapshot;
  events.machines([{ ...self("ovis"), snapshot: panes }]);
  events.message({ type: "machine-message", machine_id: "local", message: { type: "pane-status", pane_id: "p1", agent_status: "blocked" } as never });
  events.message({ type: "machine-message", machine_id: "ssh-1", message: { type: "pane-status", pane_id: "p9", agent_status: "blocked" } as never });
  expect([row(h, "a")?.state, pushed, row(h, "a")?.snapshot?.panes[0]?.agent_status, told])
    .toEqual(["connected", ["connected"], "blocked", [{ machine_id: "shell-pc-a", type: "pane-status" }]]);
  expect([machineTitle({ name: "Desk" }, otherPcId("a")), machineTitle(undefined, otherPcId("a")), machineTitle(undefined, "local")]).toEqual(["Desk", "", "local"]);
});

it("routes another PC's requests, sockets, streams, and shareSeen on its own session", async () => {
  const h = harness(), base: string[] = [];
  const page: Transport = {
    kind: "relay", route: "direct",
    fetch: async (input) => { base.push(`fetch ${String(input)}`); return new Response("{}"); },
    openSocket: (url) => { base.push(`socket ${url}`); return {} as never; },
    openEventSource: (url) => { base.push(`events ${url}`); return {} as never; },
    resourceUrl: (path) => { base.push(`resource ${path}`); return path; },
  };
  const routed = routedTransport(page, h.list);
  h.list.setCandidates([pc("a"), pc("b")]);
  h.list.setFolded(otherPcId("a"), false);
  await h.settle();

  await routed.fetch("/api/machines/shell-pc-a/pane/read?pane_id=p1&lines=5", { method: "GET" });
  routed.openSocket("wss://app.ovis.sh/ws?machine_id=shell-pc-a&surface=web");
  routed.openEventSource("/api/machines/shell-pc-a/pane/events?x=1");
  routed.resourceUrl("/api/machines/shell-pc-a/file?path=a.png");
  routed.openSocket("wss://app.ovis.sh/api/machines/shell-pc-a/browser/live?tab=t1");
  expect(h.pcs.get("a")!.requests).toEqual([
    "fetch /api/health", "fetch /api/pane/read?pane_id=p1&lines=5", "socket wss://app.ovis.sh/ws?machine_id=local&surface=web",
    "events /api/pane/events?x=1", "resource /api/file?path=a.png", "socket wss://app.ovis.sh/api/browser/live?tab=t1",
  ]);
  await routed.fetch("/api/session");
  await routed.fetch("/api/machines/ssh-1/session");
  routed.openSocket("wss://app.ovis.sh/ws?machine_id=local&surface=web");
  expect(base).toEqual(["fetch /api/session", "fetch /api/machines/ssh-1/session", "socket wss://app.ovis.sh/ws?machine_id=local&surface=web"]);
  await expect(routed.fetch("/api/machines/shell-pc-b/session")).rejects.toBeInstanceOf(CarrierDownError);
  await expect(routed.fetch("/api/machines/shell-pc-zz/session")).rejects.toBeInstanceOf(CarrierDownError);
  const lost = routed.openSocket("wss://app.ovis.sh/ws?machine_id=shell-pc-b&surface=web");
  const closed = await new Promise<number>((r) => { lost.onclose = (e) => r(e.code); });
  expect([closed, lost.readyState, base.length, routed.route]).toEqual([1006, lost.CLOSED, 3, "direct"]);

  const sent: { url: string; body: unknown }[] = [];
  await withGlobals({
    fetch: Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({ url: new URL(String(input), "http://localhost").pathname, body: JSON.parse(String(init?.body)) });
      return new Response(null, { status: 204 });
    }, { preconnect: globalThis.fetch.preconnect }),
  }, async () => {
    await shareSeen({ pc: otherPcId("a"), epoch: "e1", pane: "p1", id: 3 }, "new");
    await shareSeen({ pc: "local", epoch: "e2", pane: "p2", id: 4 });
  });
  expect(sent).toEqual([
    { url: "/api/machines/shell-pc-a/seen", body: { pc: "local", epoch: "e1", pane: "p1", id: 3, presented: "new" } },
    { url: "/api/seen", body: { pc: "local", epoch: "e2", pane: "p2", id: 4 } },
  ]);
});
