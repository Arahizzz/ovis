import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBunRelay } from "../../../relay/bun.ts";
import { createServer } from "../../../server/index.ts";
import { RelayService } from "../../../server/relay/service.ts";
import { bounded, deferred, TestClock } from "../../../server/relay/test-helpers.ts";
import { DirectCarrierUnusableError, probeDirect } from "../../../shared/relay-channel.ts";
import type { RelayDevice, RelayDeviceStore } from "../../../shared/relay-device.ts";
import { exportPublicKey, generateKeyPair } from "../../../shared/relay-e2ee.ts";
import { MuxProtocolError } from "../../../shared/relay-mux.ts";
import { decodeOffer, type RelayOffer } from "../../../shared/relay-offer.ts";
import { stubGlobals } from "../test-helpers.ts";
import { openRelayChannel, RelayUnreachableError, type RelayChannel, type RelayChannelOptions } from "./channel.ts";
import { openRelayTransport, type RelayTransport } from "./transport.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

const LAN = "10.0.0.7";
const CLOSED_WS = "ws://127.0.0.1:1/v1/ws?v=1";
const fakeOffer = (): RelayOffer => ({ v: 1, server_id: "0123456789abcdef0123456789abcdef", server_public_key: exportPublicKey(generateKeyPair().publicKey), relay: "wss://relay.test" });

class MemoryStore implements RelayDeviceStore {
  saved: RelayDevice | undefined;
  async get() { return this.saved; }
  async update(_id: string, change: (current: RelayDevice | undefined) => RelayDevice) { return (this.saved = change(this.saved)); }
  async list() { return this.saved ? [this.saved] : []; }
  async remove() { this.saved = undefined; }
}

function startSilentServer() {
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: (req, srv) => srv.upgrade(req) ? undefined : new Response(null, { status: 426 }),
    websocket: { open: (ws) => { ws.send(JSON.stringify({ type: "assigned", connection_id: "ab".repeat(16) })); }, message() {} },
  });
  cleanup.push(() => server.stop(true));
  return { server, wsUrl: `ws://127.0.0.1:${server.port}/v1/ws?v=1` };
}

function trackIntervals(): Set<unknown> {
  const live = new Set<unknown>();
  const { setInterval: realSet, clearInterval: realClear } = globalThis;
  const restore = stubGlobals({
    setInterval: ((cb: () => void, ms?: number) => { const id = realSet(cb, ms); live.add(id); return id; }) as typeof setInterval,
    clearInterval: ((id: Parameters<typeof clearInterval>[0]) => { live.delete(id); realClear(id); }) as typeof clearInterval,
  });
  cleanup.push(() => { restore(); for (const id of live) realClear(id as never); });
  return live;
}

function cappedSockets(openReal: (url: string) => WebSocket, limit = 2) {
  let open = 0;
  const refused: string[] = [];
  const socketFor = (url: string): WebSocket => {
    if (open >= limit) { refused.push(url); return new WebSocket(CLOSED_WS); }
    open++;
    const socket = openReal(url);
    socket.addEventListener("close", () => { open--; }, { once: true });
    return socket;
  };
  return { refused, socketFor };
}

async function pcFixture(extraCarriers: readonly string[] = []) {
  const relay = startBunRelay({ port: 0 });
  const stateDir = mkdtempSync(join(process.env["TMPDIR"] || tmpdir(), "ovis-direct-transport-"));
  const synced = deferred<void>();
  const toRelay = (url: string): WebSocket => { const t = new URL(url); return new WebSocket(`ws://127.0.0.1:${relay.port}${t.pathname}${t.search}`); };
  const service = new RelayService({
    stateDir, relay: "wss://relay.test",
    connect: (url) => { const ws = toRelay(url); ws.addEventListener("message", (e) => { if (typeof e.data === "string" && JSON.parse(e.data).type === "sync") synced.resolve(); }); return ws; },
    direct: { addresses: () => ["127.0.0.1"], peerAllowed: () => true, preferredPort: 0, advertise: (port) => [...extraCarriers, `ws://${LAN}:${port}`] },
  });
  const prevEnv = process.env["OVIS_ACCOUNT_OPENS_ALL"];
  process.env["OVIS_ACCOUNT_OPENS_ALL"] = "0";
  let app: ReturnType<typeof createServer>;
  try { app = createServer({ port: 0, hostname: "127.0.0.1", stateDir, token: "", tailscaleOwner: null, sidecar: false, relay: service }); }
  finally { if (prevEnv === undefined) delete process.env["OVIS_ACCOUNT_OPENS_ALL"]; else process.env["OVIS_ACCOUNT_OPENS_ALL"] = prevEnv; }
  cleanup.push(() => rmSync(stateDir, { recursive: true, force: true }), () => relay.stop(), async () => { await service.shutdown(); await app.stop(); });
  const base = `http://127.0.0.1:${app.port}`;
  const post = (path: string, body?: string) => fetch(`${base}${path}`, {
    method: "POST", headers: { origin: base, "x-herdr-update": "1", ...(body ? { "content-type": "application/json" } : {}) }, body,
  });
  await post("/api/relay/start");
  await bounded(synced.promise);
  expect((await post("/api/relay/direct", '{"on":true}')).status).toBe(200);
  const offer = decodeOffer(((await (await post("/api/relay/offer")).json()) as { url: string }).url)!;
  const direct: string[] = [], channels: RelayChannel[] = [], next: ((ch: RelayChannel) => void)[] = [];
  const directSocket = (url: string): WebSocket => { direct.push(url); return new WebSocket(url.replace(`ws://${LAN}:`, "ws://127.0.0.1:")); };
  const openChannel = async (channelOffer: RelayOffer, options?: RelayChannelOptions): Promise<RelayChannel> => {
    const channel = await openRelayChannel(channelOffer, { ...options, ...(options?.direct === undefined ? { socket: toRelay } : {}) });
    channels.push(channel);
    next.shift()?.(channel);
    return channel;
  };
  return {
    app, service, offer, direct, directSocket, channels, openChannel,
    opened: (): Promise<RelayChannel> => bounded(new Promise((resolve) => next.push(resolve))),
    carrierPort: (): string => service.status().direct!.carriers.at(-1)!.split(":").at(-1)!,
  };
}

const routeBecomes = (transport: RelayTransport, route: RelayTransport["route"]): Promise<void> => bounded(new Promise<void>((resolve) => {
  const stop = transport.onRouteChange(() => { if (transport.route === route) { stop(); resolve(); } });
  if (transport.route === route) { stop(); resolve(); }
}));

async function transportFor(pc: Awaited<ReturnType<typeof pcFixture>>, store: MemoryStore, offer: RelayOffer, extra: Partial<Parameters<typeof openRelayTransport>[1]> = {}): Promise<RelayTransport> {
  const transport = await openRelayTransport(offer, { store, openChannel: pc.openChannel, directSocket: pc.directSocket, ...extra });
  cleanup.push(() => transport.close());
  return transport;
}

async function pairedFixture() {
  const pc = await pcFixture(), store = new MemoryStore();
  (await transportFor(pc, store, pc.offer)).close();
  const { code: _code, ...saved } = pc.offer;
  return { pc, store, saved };
}

async function tailscaleFixture(silentLans: readonly string[]) {
  const silent = startSilentServer();
  const ctx = await pairedFixture();
  const tailscale = `ws://100.64.0.7:${ctx.pc.carrierPort()}`;
  ctx.store.saved = { ...ctx.store.saved!, direct: [...silentLans, tailscale] };
  const openReal = (url: string): WebSocket => new WebSocket(url.startsWith(tailscale) ? url.replace("ws://100.64.0.7:", "ws://127.0.0.1:") : silent.wsUrl);
  return { ...ctx, silent, tailscale, openReal };
}

describe("direct carriers in the relay transport", () => {
  it("pairs through the relay, then moves to the PC's direct carrier on its own", async () => {
    const pc = await pcFixture(), store = new MemoryStore();
    const moved = pc.opened().then(() => pc.opened());
    const transport = await transportFor(pc, store, pc.offer);
    expect([pc.channels[0]!.direct, store.saved?.direct]).toEqual([undefined, [`ws://${LAN}:${pc.carrierPort()}`]]);
    const direct = await moved;
    expect([direct.direct, direct.device.device_id]).toEqual([store.saved!.direct![0], pc.channels[0]!.device.device_id]);
    await routeBecomes(transport, "direct");
  });

  it("opens directly first next time, falls back to relay when silent, stays refused if revoked, and skips direct without socket", async () => {
    const { pc, store, saved } = await pairedFixture();
    const before = pc.channels.length;
    const directT = await transportFor(pc, store, saved);
    expect([pc.channels[before]!.direct, directT.route]).toEqual([store.saved!.direct![0], "direct"]);

    const fallbackT = await transportFor(pc, store, saved, { directSocket: () => new WebSocket(CLOSED_WS) });
    expect(fallbackT.route).toBe("relay");

    pc.app.context.services.devices.revoke(store.saved!.device_id!);
    const error = await openRelayTransport(saved, { store, openChannel: pc.openChannel, directSocket: pc.directSocket }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MuxProtocolError);
    expect((error as MuxProtocolError).code).toBe("auth_failed");

    const pc2 = await pcFixture(), store2 = new MemoryStore();
    const relayOnly = await openRelayTransport(pc2.offer, { store: store2, openChannel: pc2.openChannel });
    cleanup.push(() => relayOnly.close());
    expect([store2.saved?.direct, relayOnly.route, pc2.direct]).toEqual([undefined, "relay", []]);
  });

  it("is told the PC's Tailscale carrier only once the app's socket says it opens one", async () => {
    const pc = await pcFixture(["ws://100.64.0.7:7319"]), store = new MemoryStore();
    let tailnet = false;
    const lan = `ws://${LAN}:${pc.carrierPort()}`;
    const first = await transportFor(pc, store, pc.offer, { directTailnet: () => tailnet });
    expect(store.saved?.direct).toEqual([lan]);
    first.close();
    tailnet = true;
    const { code: _code, ...saved } = pc.offer;
    await transportFor(pc, store, saved, { directTailnet: () => tailnet });
    expect(store.saved?.direct).toEqual(["ws://100.64.0.7:7319", lan]);
  });
});

describe("racing the relay at the start", () => {
  it("opens the relay while the saved direct carrier stays silent, before giving up on it", async () => {
    const silent = startSilentServer();
    const { pc, store, saved } = await pairedFixture();
    const order: string[] = [];
    const openChannel = (o: RelayOffer, opts?: RelayChannelOptions) => {
      if (opts?.direct === undefined) order.push("relay");
      else opts.signal?.addEventListener("abort", () => order.push("direct given up"), { once: true });
      return pc.openChannel(o, opts);
    };
    const transport = await transportFor(pc, store, saved, { openChannel, directSocket: () => new WebSocket(silent.wsUrl) });
    expect([order[0], transport.route]).toEqual(["relay", "relay"]);
  });

  it("keeps a direct carrier that wins after the relay started, without reporting the dropped relay channel", async () => {
    const { pc, store, saved } = await pairedFixture();
    const relayStarted = deferred<void>(), directUp = deferred<void>(), late = deferred<RelayChannel>();
    const openChannel = async (o: RelayOffer, opts?: RelayChannelOptions): Promise<RelayChannel> => {
      if (opts?.direct !== undefined) { await relayStarted.promise; const ch = await pc.openChannel(o, opts); directUp.resolve(); return ch; }
      relayStarted.resolve(); await directUp.promise;
      const { signal: _s, ...rest } = opts ?? {};
      const ch = await pc.openChannel(o, rest); late.resolve(ch); return ch;
    };
    const losses: Error[] = [];
    const transport = await transportFor(pc, store, saved, { openChannel, onClose: (e) => losses.push(e) });
    expect(transport.route).toBe("direct");
    const dropped = await bounded(late.promise);
    await bounded(new Promise<void>((resolve) => { const check = () => { if (!dropped.mux.active) resolve(); else queueMicrotask(check); }; check(); }));
    expect([losses, transport.route]).toEqual([[], "direct"]);
  });

  it.each([
    ["one silent LAN", [`ws://${LAN}:9`], false],
    ["two silent LANs within 2-socket plugin cap", [`ws://${LAN}:9`, "ws://10.0.0.8:9"], true],
  ] as const)("races Tailscale past %s", async (_label, lans, cap) => {
    const { pc, store, saved, tailscale, openReal } = await tailscaleFixture(lans);
    const capped = cap ? cappedSockets(openReal) : null;
    const transport = await transportFor(pc, store, saved, { directTailnet: () => true, directSocket: capped ? capped.socketFor : openReal });
    expect([capped?.refused ?? [], transport.route, pc.channels.at(-1)!.direct]).toEqual([[], "direct", tailscale]);
  });

  it("gives Tailscale its whole budget while LAN carriers queue, and still tries a third LAN carrier within budget", async () => {
    const ts = await tailscaleFixture(["ws://10.0.0.8:9", "ws://10.0.0.9:9"]);
    const secondLan = deferred<void>();
    const openTs = async (o: RelayOffer, opts?: RelayChannelOptions) => {
      if (opts?.direct === undefined) throw new RelayUnreachableError(null, true);
      if (opts.direct === "ws://10.0.0.9:9") secondLan.resolve();
      if (opts.direct === ts.tailscale) await secondLan.promise;
      return ts.pc.openChannel(o, opts);
    };
    const t1 = await transportFor(ts.pc, ts.store, ts.saved, { openChannel: openTs, directTailnet: () => true, directSocket: ts.openReal });
    expect([t1.route, ts.pc.channels.at(-1)!.direct]).toEqual(["direct", ts.tailscale]);

    const silent = startSilentServer();
    const { pc, store, saved } = await pairedFixture();
    const reachable = store.saved!.direct!.at(-1)!;
    store.saved = { ...store.saved!, direct: ["ws://10.0.0.8:9", "ws://10.0.0.9:9", reachable] };
    const { refused, socketFor } = cappedSockets((url) => url.startsWith(reachable) ? pc.directSocket(url) : new WebSocket(silent.wsUrl));
    const t2 = await transportFor(pc, store, saved, {
      openChannel: (o, opts) => opts?.direct === undefined ? Promise.reject(new RelayUnreachableError(null, true)) : pc.openChannel(o, opts),
      directSocket: socketFor,
    });
    expect([refused, t2.route, pc.channels.at(-1)!.direct]).toEqual([[], "direct", reachable]);
  });

  it("gives a probe-proven switch its whole budget past two silent LAN addresses, without racing the relay", async () => {
    const silent = startSilentServer();
    const pc = await pcFixture(["ws://10.0.0.8:9", "ws://10.0.0.9:9"]);
    const lan = `ws://${LAN}:${pc.carrierPort()}`;
    let paired = false;
    const third = deferred<void>();
    const t1 = await transportFor(pc, new MemoryStore(), pc.offer, {
      openChannel: async (o, opts) => {
        if (paired && opts?.direct === "ws://10.0.0.9:9") third.resolve();
        if (paired && opts?.direct === lan) await third.promise;
        return pc.openChannel(o, opts);
      },
      directSocket: (url) => url.startsWith(lan) ? pc.directSocket(url) : new WebSocket(silent.wsUrl),
    });
    paired = true;
    await routeBecomes(t1, "direct");
    expect(pc.channels.at(-1)!.direct).toBe(lan);

    const pc2 = await pcFixture(), clock = new TestClock();
    let paired2 = false, relayAfterPairing = 0;
    const directAsked = deferred<void>(), gate = deferred<void>();
    const t2 = await transportFor(pc2, new MemoryStore(), pc2.offer, {
      openChannel: async (o, opts) => {
        if (opts?.direct === undefined && paired2) relayAfterPairing++;
        if (opts?.direct !== undefined) { directAsked.resolve(); await gate.promise; }
        return pc2.openChannel(o, opts);
      },
      clock,
    });
    paired2 = true;
    await bounded(directAsked.promise, 15_000);
    clock.advance(300);
    gate.resolve();
    await routeBecomes(t2, "direct");
    expect(relayAfterPairing).toBe(0);
  }, 20_000);
});

describe("switching, probing, and lifecycle", () => {
  it("comes back on the proving carrier past a silent one, and probes again five minutes after a relay reconnect", async () => {
    const silent = startSilentServer();
    const pc = await pcFixture([`ws://10.0.0.8:${silent.server.port}`]);
    const moved = pc.opened().then(() => pc.opened());
    const t1 = await transportFor(pc, new MemoryStore(), pc.offer, {
      directSocket: (url) => new WebSocket(url.replace(`ws://${LAN}:`, "ws://127.0.0.1:").replace("ws://10.0.0.8:", "ws://127.0.0.1:")),
    });
    expect([(await bounded(moved, 15_000)).direct, t1.route]).toEqual([`ws://${LAN}:${pc.carrierPort()}`, "direct"]);

    const pc2 = await pcFixture(), clock = new TestClock();
    let reachable = false;
    const reconnected = pc2.opened().then(() => pc2.opened());
    const t2 = await transportFor(pc2, new MemoryStore(), pc2.offer, {
      directSocket: (url) => new WebSocket(reachable ? url.replace(`ws://${LAN}:`, "ws://127.0.0.1:") : CLOSED_WS), clock,
    });
    pc2.channels[0]!.close();
    clock.advance(1_000);
    expect((await reconnected).direct).toBeUndefined();
    reachable = true;
    const moved2 = pc2.opened();
    clock.advance(5 * 60_000);
    expect((await moved2).direct).toBeDefined();
    await routeBecomes(t2, "direct");
  });

  it("does not report a planned switch as a lost carrier, reports real losses, and holds switches for active sockets or HTTP", async () => {
    const pc = await pcFixture(), losses: Error[] = [];
    const moved = pc.opened().then(() => pc.opened());
    await transportFor(pc, new MemoryStore(), pc.offer, { onClose: (e) => losses.push(e) });
    const direct = await moved;
    expect([direct.direct !== undefined, losses]).toEqual([true, []]);
    const back = pc.opened();
    direct.close();
    await back;
    expect(losses).toHaveLength(1);

    // waits until no WebSocket sent anything for three seconds
    const pc2 = await pcFixture(), clock = new TestClock();
    let reachable = false, probed = deferred<void>();
    await transportFor(pc2, new MemoryStore(), pc2.offer, {
      directSocket: (url) => { const ws = new WebSocket(reachable ? url.replace(`ws://${LAN}:`, "ws://127.0.0.1:") : CLOSED_WS); ws.addEventListener("close", () => probed.resolve()); return ws; },
      clock,
    });
    await probed.promise;
    const pc3 = await pcFixture(), t3 = await openRelayTransport(pc3.offer, { store: new MemoryStore(), openChannel: pc3.openChannel });
    cleanup.push(() => t3.close());
    const abort = new AbortController();
    cleanup.push(() => abort.abort());
    const res = await t3.fetch("/api/machines/events", { signal: abort.signal, headers: { accept: "application/json, text/event-stream;q=0" } });
    expect((t3 as unknown as { openHttp: number }).openHttp).toBe(1);
    abort.abort();
    await res.body?.cancel().catch(() => {});
  });

  it("waits until no WebSocket sent anything for three seconds before switching", async () => {
    const pc = await pcFixture(), clock = new TestClock();
    let reachable = false, probed = deferred<void>();
    const transport = await transportFor(pc, new MemoryStore(), pc.offer, {
      directSocket: (url) => { const ws = new WebSocket(reachable ? url.replace(`ws://${LAN}:`, "ws://127.0.0.1:") : CLOSED_WS); ws.addEventListener("close", () => probed.resolve()); return ws; },
      clock,
    });
    await probed.promise;
    const terminal = transport.openSocket("/ws");
    cleanup.push(() => terminal.close());
    await bounded(new Promise<void>((resolve, reject) => { terminal.onopen = () => resolve(); terminal.onclose = () => reject(new Error("closed")); }));
    reachable = true; probed = deferred<void>();
    terminal.send(JSON.stringify({ type: "ping" }));
    const before = pc.channels.length, moved = pc.opened();
    globalThis.dispatchEvent(new Event("online"));
    await bounded(probed.promise);
    for (let turn = 0; turn < 10; turn++) await Promise.resolve();
    expect(pc.channels.length).toBe(before);
    clock.advance(5_000);
    expect((await moved).direct).toBeDefined();
  });

  it("proves the PC without making a session, cleans up intervals on silent/refusing sockets, and never pairs directly", async () => {
    const pc = await pcFixture();
    const carrier = `ws://${LAN}:${pc.carrierPort()}`;
    expect([
      await probeDirect(pc.offer, carrier, pc.directSocket, 2_000),
      await probeDirect({ ...pc.offer, server_public_key: exportPublicKey(generateKeyPair().publicKey) }, carrier, pc.directSocket, 2_000),
      pc.service.status().sessions,
    ]).toEqual([true, false, 0]);

    const directBefore = pc.direct.length;
    const pairErr = await openRelayChannel(pc.offer, { store: new MemoryStore(), direct: carrier, socket: pc.directSocket }).catch((e: unknown) => e);
    expect(pairErr).toBeInstanceOf(DirectCarrierUnusableError);
    expect(pc.direct.slice(directBefore)).toEqual([]);

    const silent = startSilentServer(), live1 = trackIntervals();
    expect([await probeDirect(fakeOffer(), `ws://${LAN}:${silent.server.port}`, (u) => new WebSocket(u.replace(`ws://${LAN}:`, "ws://127.0.0.1:")), 300), live1.size]).toEqual([false, 0]);

    const live2 = trackIntervals();
    const socket = { binaryType: "arraybuffer" as BinaryType, readyState: 1, onmessage: null as ((e: MessageEvent) => void) | null, onclose: null, onerror: null, send() { throw new Error("refused"); }, close() {} };
    const probing = probeDirect(fakeOffer(), `ws://${LAN}:7319`, () => socket, 2_000);
    socket.onmessage?.({ data: JSON.stringify({ type: "assigned", connection_id: "ab".repeat(16) }) } as MessageEvent);
    expect(await probing).toBe(false);
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(live2.size).toBe(0);
  });
});
