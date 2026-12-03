import { afterEach, expect, it } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { startBunRelay } from "../relay/bun.ts";
import type { HerdrIdentity, Machine, MachineEvent, PcUpdateAll } from "../shared/machines.ts";
import type { SessionSnapshot } from "../shared/protocol.ts";
import { createServer } from "./index.ts";
import { handleRequest } from "./dispatch.ts";
import { bindTestPc, expectPcAddRefused, pcAddCases, type PcAddMode } from "./pc-add-policy.test-helpers.ts";
import { RelayService } from "./relay/service.ts";
import { newRouteProbes, openRelayPcTunnel, RelayPcKey } from "./relay-pc.ts";
import { decodeOffer } from "../shared/relay-offer.ts";
import type { RelayOffer } from "../shared/relay-offer.ts";
import { bounded, deferred } from "./relay/test-helpers.ts";
import { tempTracker } from "./server-test-helpers.ts";
import type { UpdateService } from "./update-api.ts";
import { noInstalledNotes, noUpdateNotes, unmanagedUpdateStatus, type UpdateStatus, INSTALL_ID } from "../shared/update.ts";

const temps = tempTracker("ovis-relay-pc-");
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  temps.cleanup();
});

const LAN = "10.99.0.1";
const TAILNET = "100.64.0.7";
const listener = { port: 0 };
type RuntimeWebSocket = new (url: string, options: { headers: Record<string, string> }) => WebSocket;
const errorCode = async (response: Response) => (await response.json() as { error: { code: string } }).error.code;
const postRelay = (base: string, body: Record<string, string>, path = "") =>
  fetch(`${base}/api/machines/relay${path}`, {
    method: "POST", headers: { origin: base, "x-herdr-machine": "1", "x-herdr-update": "1", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const addRelayPc = (base: string, link: string, name?: string) => postRelay(base, { link, ...(name === undefined ? {} : { name }) });
const findRelayPc = (base: string, code: string) => postRelay(base, { code }, "/code");
const machinePost = (base: string, path: string, body?: unknown, method = "POST") => fetch(`${base}/api/machines/${path}`, {
  method,
  headers: { origin: base, "x-herdr-machine": "1", "x-herdr-update": "1", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
});

async function twoPcs(options: {
  direct?: { reachable: (dial: number, host: string) => boolean; held?: (dial: number) => Promise<void> | undefined; named?: (port: number) => readonly string[] };
  updates?: UpdateService; accountOpensAll?: boolean; mode?: PcAddMode; platform?: NodeJS.Platform;
} = {}) {
  const opensAll = options.mode ? options.mode !== "off" : options.accountOpensAll;
  const relay = startBunRelay({ port: 0, limiters: { perAddress: { async limit() { return { success: true }; } }, global: { async limit() { return { success: true }; } } } });
  cleanup.push(() => relay.stop());
  const synced = deferred<void>();
  const delay = { ms: 0 };
  const local = (url: string): WebSocket => {
    const target = new URL(url);
    const socket = new WebSocket(`ws://127.0.0.1:${relay.port}${target.pathname}${target.search}`);
    if (target.searchParams.has("connection_id")) {
      const send = socket.send.bind(socket);
      socket.send = (data) => { if (delay.ms > 0) setTimeout(() => send(data), delay.ms); else send(data); };
    }
    if (target.searchParams.get("role") === "server" && !target.searchParams.has("connection_id")) {
      socket.addEventListener("message", (event) => { if (typeof event.data === "string" && JSON.parse(event.data).type === "sync") synced.resolve(); });
    }
    return socket;
  };
  const bState = temps.make();
  if (options.mode === "target-bound") bindTestPc(bState);
  const service = new RelayService({
    stateDir: bState, relay: `wss://127.0.0.1:${relay.port}`, connect: local, pairCodeRelay: `wss://127.0.0.1:${relay.port}`,
    ...(options.direct ? { direct: { addresses: () => ["127.0.0.1"], advertise: (port: number) => { listener.port = port; return options.direct!.named?.(port) ?? [`ws://${LAN}:7319`]; }, peerAllowed: () => true, preferredPort: 0 } } : {}),
  });
  const b = createServer({ port: 0, hostname: "127.0.0.1", stateDir: bState, token: "", tailscaleOwner: null, sidecar: false, registerBridge: false, relay: service, accountOpensAll: opensAll, ...(options.platform ? { platform: options.platform } : {}), ...(options.updates ? { updates: options.updates } : {}) });
  cleanup.push(async () => { await service.shutdown(); b.stop(); });
  const bBase = `http://127.0.0.1:${b.port}`;
  const bPost = (path: string, headers: Record<string, string> = {}, body?: string) =>
    fetch(`${bBase}/api/relay${path}`, { method: "POST", headers: { origin: bBase, "x-herdr-update": "1", ...headers }, body });
  expect((await bPost("/start")).status).toBe(200);
  await bounded(synced.promise);
  if (options.direct) expect((await bPost("/direct", { "content-type": "application/json" }, '{"on":true}')).status).toBe(200);
  const offered = await bPost("/offer");
  expect(offered.status).toBe(200);
  const approvals = b.context.services.relay.approvals;
  expect((await bPost("/link")).status).toBe(200);
  expect(approvals.localOnlyOpen()).toBe(false);
  expect((await bPost("/link", { "x-ovis-local-only": "1" })).status).toBe(200);
  expect(approvals.localOnlyOpen()).toBe(true);
  const { url: link } = await offered.json() as { url: string };
  const aState = temps.make();
  if (options.mode === "source-bound") bindTestPc(aState);
  const lan = { dials: 0, dialed: [] as string[], ended: [] as string[] };
  const onLan = (url: string): WebSocket => {
    const target = new URL(url);
    lan.dialed.push(target.host);
    if (target.hostname !== LAN && target.hostname !== TAILNET) return new WebSocket("ws://127.0.0.1:1/");
    const dial = ++lan.dials;
    const port = options.direct?.reachable(dial, target.hostname) ? (target.port === "7319" ? String(listener.port) : target.port) : "1";
    const socket = new WebSocket(`ws://127.0.0.1:${port}${target.pathname}${target.search}`);
    socket.addEventListener("close", () => lan.ended.push(target.hostname));
    const held = options.direct?.held?.(dial);
    if (!held) return socket;
    const answer = Object.getOwnPropertyDescriptor(WebSocket.prototype, "onmessage")!;
    let handler: ((event: MessageEvent) => void) | null = null;
    answer.set!.call(socket, (event: MessageEvent) => { void held.then(() => handler?.(event)); });
    Object.defineProperty(socket, "onmessage", { get: () => handler, set: (next) => { handler = next; } });
    return socket;
  };
  const startA = () => {
    const a = createServer({ port: 0, hostname: "127.0.0.1", stateDir: aState, token: "", tailscaleOwner: null, sidecar: false, registerBridge: false, relayPcSocket: local, relayPcDirectSocket: onLan,
      accountOpensAll: opensAll, pcUpdateTimings: { pollMs: 20, startMs: 5_000, checkMs: 1_000 } });
    let stopped = false;
    const stop = () => { if (!stopped) { stopped = true; a.stop(); } };
    cleanup.push(stop);
    return { app: a, base: `http://127.0.0.1:${a.port}`, stop };
  };
  return { b, bBase, link, aState, startA, delay, lan, local, onLan };
}

async function openTunnel(
  pcs: Awaited<ReturnType<typeof twoPcs>>,
  opts: Partial<Parameters<typeof openRelayPcTunnel>[2]> & { offer?: RelayOffer; key?: RelayPcKey; track?: boolean } = {},
) {
  const offer = opts.offer ?? decodeOffer(pcs.link)!;
  const key = opts.key ?? await RelayPcKey.create(join(temps.make(), "key.json"), offer, () => true);
  const { offer: _o, key: _k, track = true, ...tunnelOpts } = opts;
  const tunnel = await openRelayPcTunnel(offer, key, { socket: pcs.local as never, directSocket: pcs.onLan as never, onLost: () => {}, ...tunnelOpts });
  if (track) cleanup.push(() => tunnel.close());
  return { tunnel, offer, key };
}

async function machineWhen(base: string, wanted: (machine: Machine) => boolean, stop?: AbortSignal): Promise<Machine> {
  const abort = new AbortController();
  stop?.addEventListener("abort", () => abort.abort(), { once: true });
  const response = await fetch(`${base}/api/machines/events`, { headers: { origin: base }, signal: abort.signal });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    return await bounded((async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) throw new Error("machine events ended");
        buffer += value;
        for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (!frame.startsWith("data: ")) continue;
          const event = JSON.parse(frame.slice(6)) as MachineEvent;
          const found = event.type === "machines" ? event.machines.find(wanted) : undefined;
          if (found) return found;
        }
      }
    })(), 30_000);
  } finally { abort.abort(); }
}

async function terminalAnswers(base: string, machineId: string): Promise<string> {
  const opened = deferred<string>();
  const terminal = new (WebSocket as unknown as RuntimeWebSocket)(`${base.replace("http:", "ws:")}/ws?machine_id=${machineId}`, { headers: { origin: base } });
  terminal.onmessage = (event) => opened.resolve(String(event.data));
  terminal.onclose = (event) => opened.reject(new Error(`terminal socket closed ${event.code}`));
  try { return await bounded(opened.promise); } finally { terminal.onclose = null; terminal.close(); }
}

async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!done()) { if (Date.now() > deadline) throw new Error("condition not reached"); await Bun.sleep(10); }
}

it("unreadable account evidence refuses a PC add without claiming the unbound source is in an account", async () => {
  const { aState, startA, link, b } = await twoPcs({ mode: "unbound", platform: "linux" });
  writeFileSync(join(aState, "account-tombstones.json"), "unreadable", { mode: 0o600 });
  const a = startA();
  expect(a.app.context.services.devices.account()).toBeNull();
  expect(a.app.context.services.devices.accountError).not.toBeNull();
  const publicRequest = await addRelayPc(a.base, link);
  expect([publicRequest.status, await errorCode(publicRequest)]).toEqual([403, "strict"]);
  const ownerCtx = { ...a.app.context, ownerSocket: true, requestIP: () => ({ address: "127.0.0.1" }), timeout() {} };
  const response = await handleRequest(new Request(`${a.base}/api/machines/relay`, {
    method: "POST",
    headers: { host: new URL(a.base).host, origin: a.base, "content-type": "application/json", "x-herdr-machine": "1", "x-herdr-update": "1" },
    body: JSON.stringify({ link }),
  }), ownerCtx);
  expect([b.context.services.devices.list(null).filter((row) => row.via_relay), response?.status]).toEqual([[], 409]);
  expect(await response?.json()).toMatchObject({ error: { code: "pc_add_account_unavailable", message: "Can't add a PC right now. Try again in a moment." } });
  const status = await handleRequest(new Request(`${a.base}/api/account/status`, { headers: { host: new URL(a.base).host } }), ownerCtx);
  expect(status?.status).toBe(200);
  expect(await status?.json()).toMatchObject({ account: null, pc_add_from_account: "unavailable" });
});

it.each(pcAddCases)("relay-link PC add follows the live account binding: %s", async (mode) => {
  const { b, bBase, link, aState, startA } = await twoPcs({ mode, platform: "linux" });
  let a = startA();
  const added = await addRelayPc(a.base, link, "Lab");
  if (mode === "source-bound" || mode === "target-bound") return expectPcAddRefused(added, mode, b);
  expect(added.status).toBe(201);
  const { machine } = await added.json() as { machine: Machine };
  expect(machine).toMatchObject({ kind: "relay", name: "Lab", relay: { server_id: new URL(link).pathname.split("/")[2] } });
  expect(readFileSync(join(aState, "machines.json"), "utf8")).not.toContain(machine.id);
  expect(readFileSync(join(aState, "relay-pcs.json"), "utf8")).toContain(machine.id);

  const devices = b.context.services.devices;
  const paired = devices.list(null).find((device) => device.via_relay);
  expect(paired?.label).toBe(`Ovis on ${hostname()}`.slice(0, 64));

  const connected = await machineWhen(a.base, (pc) => pc.id === machine.id && pc.state === "connected" && pc.snapshot !== null);
  const direct = await (await fetch(`${bBase}/api/session`, { headers: { origin: bBase } })).json() as { snapshot: SessionSnapshot };
  expect(connected.snapshot!.workspaces.map((w) => w.workspace_id)).toEqual(direct.snapshot.workspaces.map((w) => w.workspace_id));
  const proxied = await fetch(`${a.base}/api/machines/${machine.id}/session`, { headers: { origin: a.base } });
  expect([proxied.status, (await proxied.json() as { snapshot: SessionSnapshot }).snapshot.panes.length]).toEqual([200, direct.snapshot.panes.length]);

  const health = await (await fetch(`${bBase}/api/health`, { headers: { origin: bBase } })).json() as { herdr: HerdrIdentity };
  expect(health.herdr.protocol).toBeNumber();
  expect((await machineWhen(a.base, (pc) => pc.id === machine.id && pc.herdr !== undefined)).herdr).toEqual(health.herdr);
  expect(JSON.parse(await terminalAnswers(a.base, machine.id)).type).toBeString();

  a.stop();
  a = startA();
  await machineWhen(a.base, (pc) => pc.id === machine.id && pc.state === "connected");
  devices.revoke(paired!.id);
  expect((await machineWhen(a.base, (pc) => pc.id === machine.id && pc.state === "error")).error).toContain("removed this PC's access");

  expect((await machinePost(a.base, machine.id, undefined, "DELETE")).status).toBe(200);
  const keys = join(aState, "relay-pcs");
  expect(existsSync(keys) ? readdirSync(keys) : []).toEqual([]);
}, 60_000);

it.each(pcAddCases)("typed-code PC add follows the live account binding: %s", async (mode) => {
  const { b, bBase, startA } = await twoPcs({ mode, platform: "linux" });
  const a = startA();
  if (mode === "source-bound") return expectPcAddRefused(await findRelayPc(a.base, "ZZZZZ-ZZZZZ"), mode, b);
  const notACode = await findRelayPc(a.base, "hello");
  expect([notACode.status, await errorCode(notACode)]).toEqual([400, "typed_code_not-a-code"]);
  const noPc = await findRelayPc(a.base, "ZZZZZ-ZZZZZ");
  expect([noPc.status, await errorCode(noPc)]).toEqual([404, "typed_code_no-pc"]);

  const minted = await fetch(`${bBase}/api/relay/code`, { method: "POST", headers: { origin: bBase, "x-herdr-update": "1" } });
  expect(minted.status).toBe(200);
  const { code, server_id } = await minted.json() as { code: string; server_id: string };
  const found = await findRelayPc(a.base, code.toLowerCase());
  expect(found.status).toBe(200);
  const answer = await found.json() as { ticket: string; server_id: string; name: string };
  expect(answer).toEqual({ ticket: expect.any(String), server_id, name: expect.any(String) });
  expect(await errorCode(await findRelayPc(a.base, code))).toBe("typed_code_no-pc");

  const other = await postRelay(a.base, { found: server_id });
  expect([other.status, (await other.json() as { error: { message: string } }).error.message]).toEqual([400, expect.stringContaining("no longer waiting")]);
  const added = await postRelay(a.base, { found: answer.ticket });
  if (mode === "target-bound") return expectPcAddRefused(added, mode, b);
  expect(added.status).toBe(201);
  const { machine } = await added.json() as { machine: Machine };
  expect(machine.relay?.server_id).toBe(server_id);
  await machineWhen(a.base, (pc) => pc.id === machine.id && pc.state === "connected");
  expect((await postRelay(a.base, { found: answer.ticket })).status).toBe(400);
}, 60_000);

it("refuses a link without a pairing code and a PC already added", async () => {
  const { link, startA } = await twoPcs();
  const a = startA();
  const bare = new URL(link);
  bare.hash = "";
  const refused = await addRelayPc(a.base, bare.href);
  expect([refused.status, (await refused.json() as { error: { message: string } }).error.message]).toEqual([400, expect.stringContaining("not a pairing link")]);
  expect((await addRelayPc(a.base, link)).status).toBe(201);
  const again = await addRelayPc(a.base, link);
  expect([again.status, (await again.json() as { error: { message: string } }).error.message]).toEqual([400, expect.stringContaining("already added")]);
}, 60_000);

it("leaves no relay PC behind when its registration cannot be saved", async () => {
  const { link, aState, startA } = await twoPcs();
  let a = startA();
  const registrations = join(aState, "machines.json");
  mkdirSync(registrations);
  const failed = await addRelayPc(a.base, link, "Lab");
  expect([failed.status, (await failed.json() as { error: { message: string } }).error.message]).toEqual([400, expect.stringContaining("could not be saved")]);
  const keys = join(aState, "relay-pcs");
  expect([existsSync(keys) ? readdirSync(keys) : [], existsSync(join(aState, "relay-pcs.json"))]).toEqual([[], false]);
  a.stop();
  rmSync(registrations, { recursive: true });
  a = startA();
  const { machines } = await (await fetch(`${a.base}/api/machines`, { headers: { origin: a.base } })).json() as { machines: Machine[] };
  expect(machines.filter((machine) => machine.kind === "relay")).toEqual([]);
}, 60_000);

it("waits for a PC that answers slower than an idle connection's default limit", async () => {
  const { link, startA, delay } = await twoPcs();
  const a = startA();
  const { machine } = await (await addRelayPc(a.base, link)).json() as { machine: Machine };
  await machineWhen(a.base, (pc) => pc.id === machine.id && pc.state === "connected");
  delay.ms = 12_000;
  expect((await fetch(`${a.base}/api/machines/${machine.id}/session`, { headers: { origin: a.base } })).status).toBe(200);
}, 60_000);

it("moves a relay PC's connection to its same-network address without dropping it, and starts there after a restart", async () => {
  const { link, startA } = await twoPcs({ direct: { reachable: () => true } });
  let a = startA();
  const { machine } = await (await addRelayPc(a.base, link, "Lab")).json() as { machine: Machine };
  const seen: string[] = [], routedEarly: string[] = [];
  const moved = await machineWhen(a.base, (pc) => {
    if (pc.id !== machine.id) return false;
    if (pc.state !== "connected" || seen.length > 0) seen.push(pc.state);
    if (pc.route !== undefined && pc.state !== "connected") routedEarly.push(`${pc.state}/${pc.route}`);
    return pc.route === "direct";
  });
  expect([moved.state, moved.direct_via, seen.filter((s) => s !== "connected"), routedEarly]).toEqual(["connected", "lan", [], []]);
  expect((await fetch(`${a.base}/api/machines/${machine.id}/session`, { headers: { origin: a.base } })).status).toBe(200);
  expect(JSON.parse(await terminalAnswers(a.base, machine.id)).type).toBeString();

  a.stop();
  a = startA();
  expect((await machineWhen(a.base, (pc) => pc.id === machine.id && pc.state === "connected")).route).toBe("direct");
  const watch = new AbortController(), dropped: string[] = [];
  const watching = machineWhen(a.base, (pc) => { if (pc.id === machine.id && pc.state !== "connected") dropped.push(pc.state); return false; }, watch.signal).catch(() => undefined);
  // fixed wait: proving nothing happens past the sign-in deadline
  await Bun.sleep(2_500);
  watch.abort();
  await watching;
  expect(dropped).toEqual([]);
  expect((await fetch(`${a.base}/api/machines/${machine.id}/session`, { headers: { origin: a.base } })).status).toBe(200);
}, 60_000);

it("keeps a relay PC on the relay while its same-network address does not answer", async () => {
  const { link, startA, lan } = await twoPcs({ direct: { reachable: () => false } });
  let a = startA();
  const { machine } = await (await addRelayPc(a.base, link, "Lab")).json() as { machine: Machine };
  await machineWhen(a.base, (pc) => pc.id === machine.id && pc.state === "connected");
  a.stop();
  const dialsBefore = lan.dials;
  a = startA();
  const back = await machineWhen(a.base, (pc) => pc.id === machine.id && pc.state === "connected");
  expect(lan.dials).toBeGreaterThan(dialsBefore);
  expect([back.route, JSON.parse(await terminalAnswers(a.base, machine.id)).type]).toEqual(["relay", expect.any(String)]);
}, 60_000);

it.each(["http", "ws"] as const)("handles in-flight %s traffic while a move signs in, and still moves", async (kind) => {
  const release = deferred<void>(), holding = deferred<void>(), moved = deferred<void>();
  const lost: Error[] = [];
  const pcs = await twoPcs({ direct: { reachable: () => true, held: (dial) => dial !== 2 ? undefined : (holding.resolve(), release.promise) } });
  const { tunnel } = await openTunnel(pcs, { onLost: (error) => lost.push(error), onMoved: () => moved.resolve() });
  await bounded(holding.promise);
  if (kind === "http") {
    const request = fetch(`${tunnel.endpoint.url}/api/session`, { headers: { authorization: `Bearer ${tunnel.endpoint.token}` } });
    release.resolve();
    expect((await bounded(request)).status).toBe(200);
    await bounded(moved.promise, 30_000);
  } else {
    const socket = new (WebSocket as unknown as RuntimeWebSocket)(`${tunnel.endpoint.url.replace("http:", "ws:")}/ws`, { headers: { authorization: `Bearer ${tunnel.endpoint.token}` } });
    cleanup.push(() => socket.close());
    const open = deferred<void>();
    socket.onopen = () => open.resolve();
    await bounded(open.promise);
    socket.send(JSON.stringify({ type: "role", mode: "observe" }));
    release.resolve();
    await bounded(moved.promise, 45_000);
    expect(pcs.lan.dials).toBeGreaterThanOrEqual(3);
  }
  expect([tunnel.route, lost]).toEqual(["direct", []]);
}, 60_000);

it("checks the direct route again when this PC's addresses change, and moves there", async () => {
  const lanUp = { now: false }, network = { now: "192.168.1.5" };
  const lost: Error[] = [], moved = deferred<void>(), probed = deferred<void>();
  const pcs = await twoPcs({ direct: { reachable: () => lanUp.now } });
  const { tunnel } = await openTunnel(pcs, {
    onLost: (error) => lost.push(error), onMoved: () => moved.resolve(),
    directSocket: ((url: string) => { if (!lanUp.now) probed.resolve(); return pcs.onLan(url); }) as never,
    network: () => network.now, networkCheckMs: 50,
  });
  await bounded(probed.promise);
  expect(tunnel.route).toBe("relay");
  lanUp.now = true;
  network.now = "10.99.0.20";
  await bounded(moved.promise);
  expect([tunnel.route, lost]).toEqual(["direct", []]);
}, 60_000);

it("dials none of the carriers a PC names off its listener's port family or on link-local, and uses the one it may", async () => {
  const pcs = await twoPcs({ direct: { reachable: () => true,
    named: (port) => ["ws://169.254.169.254:7319", `ws://${LAN}:80`, `ws://${LAN}:${port === 7319 ? 7320 : port}`, `ws://${LAN}:7319`] } });
  const moved = deferred<void>();
  const { key } = await openTunnel(pcs, { onMoved: () => moved.resolve() });
  await bounded(moved.promise);
  expect([[...new Set(pcs.lan.dialed)], key.direct]).toEqual([[`${LAN}:7319`], [`ws://${LAN}:7319`]]);
}, 60_000);

it("keeps a PC's probe deadline across its tunnels, and retries on reconnect when this PC changed networks", async () => {
  const pcs = await twoPcs({ direct: { reachable: () => false } });
  const probes = newRouteProbes();
  const network = { now: "192.168.1.5" };
  const { tunnel: first, offer, key } = await openTunnel(pcs, { probes, network: () => network.now, track: false });
  expect(pcs.lan.dials).toBe(1);
  await until(() => probes.failed);
  first.close();
  const { code: _code, ...signIn } = offer;
  for (let i = 0; i < 3; i++) {
    const { tunnel } = await openTunnel(pcs, { offer: signIn, key, probes, network: () => network.now, track: false });
    tunnel.close();
  }
  expect(pcs.lan.dials).toBe(1);
  network.now = "10.99.0.20";
  await openTunnel(pcs, { offer: signIn, key, probes, network: () => network.now });
  expect(pcs.lan.dials).toBeGreaterThan(1);
}, 60_000);

it("still signs in on a working Tailscale route after a check of its same-network route found that silent", async () => {
  const pcs = await twoPcs({ direct: { reachable: (_dial, host) => host === TAILNET, named: () => [`ws://${LAN}:7319`, `ws://${TAILNET}:7319`] } });
  const probes = newRouteProbes(), network = { now: "192.168.1.5" }, moved = deferred<void>();
  const { tunnel: first, offer, key } = await openTunnel(pcs, { onMoved: () => moved.resolve(), probes, network: () => network.now, networkCheckMs: 50, track: false });
  await bounded(moved.promise);
  first.close();
  const { code: _code, ...signIn } = offer;
  const { tunnel: second } = await openTunnel(pcs, { offer: signIn, key, probes, network: () => network.now, networkCheckMs: 50, track: false });
  expect([second.route, second.directVia]).toEqual(["direct", "tailscale"]);
  const endedBefore = pcs.lan.ended.filter((host) => host === LAN).length;
  network.now = "10.20.0.3";
  await until(() => pcs.lan.ended.filter((host) => host === LAN).length > endedBefore);
  await new Promise((resolve) => setTimeout(resolve, 0));
  second.close();
  const { tunnel: third } = await openTunnel(pcs, { offer: signIn, key, probes, network: () => network.now, networkCheckMs: 50 });
  expect(third.route).toBe("direct");
}, 60_000);

it("lets a sign-in try the direct routes again once a check found one answering, even if it could not move", async () => {
  const pcs = await twoPcs({ direct: { reachable: (dial) => dial === 1 } });
  const probes = { ...newRouteProbes(), failed: true, at: performance.now() - 5 * 60_000 + 300 };
  const { tunnel } = await openTunnel(pcs, { probes });
  await until(() => pcs.lan.ended.length >= 2);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect([tunnel.route, probes.failed]).toEqual(["relay", false]);
}, 60_000);

it("records nothing for a PC when its tunnel closes in the middle of a check", async () => {
  const holding = deferred<void>();
  const pcs = await twoPcs({ direct: { reachable: () => true, held: (dial) => dial !== 1 ? undefined : (holding.resolve(), new Promise<void>(() => {})) } });
  const probes = newRouteProbes();
  const { tunnel } = await openTunnel(pcs, { probes, track: false });
  await bounded(holding.promise);
  tunnel.close();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(probes.failed).toBe(false);
}, 60_000);

const OFFERED_RELEASE = "a".repeat(40);
const ownOffer = (patch: Partial<UpdateStatus> = {}): UpdateStatus => ({
  ...unmanagedUpdateStatus(), managed: true, blocked_reason: null, available: true,
  current_version: "0.5.0", latest_version: "0.5.1", current_revision: "c".repeat(40), latest_revision: OFFERED_RELEASE, revision_bound_install: true, ...patch,
});

async function updateFixture(status: UpdateStatus, after: Partial<UpdateStatus>[]) {
  const requests: unknown[] = [];
  let reads = -1;
  const service: UpdateService = {
    status: () => reads < 0 ? status : { ...status, ...after[Math.min(reads++, after.length - 1)] },
    notes: noUpdateNotes, installed: noInstalledNotes,
    request: (request) => { requests.push(request); if (request.command === "install") reads = 0; },
  };
  const { link, startA } = await twoPcs({ updates: service });
  const a = startA();
  const { machine } = await (await addRelayPc(a.base, link, "Lab")).json() as { machine: Machine };
  return { a, machine, requests };
}

it("shows a relay PC's own update on its card and installs it from here, with its steps, until that PC answers on the new release", async () => {
  const { a, machine, requests } = await updateFixture(ownOffer(), [{ phase: "building", step: "download" }, { phase: "building", step: "build" }, { phase: "idle", available: false, current_revision: OFFERED_RELEASE, current_version: "0.5.1" }]);
  const offered = await machineWhen(a.base, (pc) => pc.id === machine.id && pc.state === "connected" && pc.ovis_update != null);
  expect(offered.ovis_update).toEqual({ how: "own", current_version: "0.5.0", latest_version: "0.5.1", updatable: true, reason: null, revision: OFFERED_RELEASE });
  expect((await machinePost(a.base, `${machine.id}/update`, { revision: "b".repeat(40) })).status).toBe(409);
  expect(requests).toEqual([]);

  const step = machineWhen(a.base, (pc) => pc.id === machine.id && pc.updating?.step.includes("building") === true, new AbortController().signal);
  const started = await machinePost(a.base, `${machine.id}/update`, { revision: OFFERED_RELEASE });
  expect(started.status).toBe(202);
  const { job_id } = await started.json() as { job_id: string };
  expect((await step).updating).toMatchObject({ job_id, ovis: true });
  expect(requests).toEqual([{ command: "install", expected_revision: OFFERED_RELEASE, install_id: expect.stringMatching(INSTALL_ID) }]);
  const done = await machineWhen(a.base, (pc) => pc.id === machine.id && !pc.updating && pc.ovis_update === null);
  expect(done.update_error ?? null).toBeNull();
  const again = await machinePost(a.base, `${machine.id}/update`);
  expect([again.status, await again.json()]).toEqual([409, { error: { code: "update_unavailable", message: "This PC's Ovis is up to date." } }]);
});

it("tells why a relay PC cannot update, and Update all skips it with that reason", async () => {
  const { a, machine, requests } = await updateFixture(ownOffer({ revision_bound_install: undefined }), []);
  const offered = await machineWhen(a.base, (pc) => pc.id === machine.id && pc.state === "connected" && pc.ovis_update != null);
  expect(offered.ovis_update).toMatchObject({ how: "own", updatable: false, reason: expect.stringContaining("too old") });
  const refused = await machinePost(a.base, `${machine.id}/update`);
  expect([refused.status, await errorCode(refused)]).toEqual([409, "update_unavailable"]);
  const all = await machinePost(a.base, "update-all");
  expect([all.status, await all.json() as PcUpdateAll, requests]).toEqual([202, { started: [], queued: [], skipped: [{ machine_id: machine.id, reason: offered.ovis_update!.reason! }] }, []]);
});

it("starts every relay PC's update with Update all, and reports a failure there on its card", async () => {
  const { a, machine } = await updateFixture(ownOffer(), [{ phase: "building", step: "build" }, { phase: "error", error: "The build failed." }]);
  await machineWhen(a.base, (pc) => pc.id === machine.id && pc.ovis_update?.updatable === true);
  const all = await machinePost(a.base, "update-all");
  expect(all.status).toBe(202);
  expect(((await all.json()) as PcUpdateAll).started.map((e) => e.machine_id)).toEqual([machine.id]);
  const failed = await machineWhen(a.base, (pc) => pc.id === machine.id && !pc.updating && typeof pc.update_error === "string");
  expect(failed.update_error).toBe("That PC's Ovis could not update itself: The build failed.");
});
