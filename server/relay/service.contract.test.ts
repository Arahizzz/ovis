import { afterEach, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { startBunRelay } from "../../relay/bun.ts";
import { Room } from "../../relay/core.ts";
import { bytesToHex } from "@noble/hashes/utils.js";
import { importPublicKey, openClientSecureChannel } from "../../shared/relay-e2ee.ts";
import type { Transport } from "../../shared/relay-e2ee.ts";
import { decodeOffer, validateOffer } from "../../shared/relay-offer.ts";
import { GLOBAL_APP, GLOBAL_RELAY } from "../../shared/relay-regions.ts";
import { normalizePairCode, PairCodeExpiredError, PairCodeGuest, splitPairCode } from "../../shared/relay-pair-code.ts";
import { PAIR_CLOSE } from "../../relay/pair-room.ts";
import { offerFromCode } from "../../src/lib/relay/pairCode.ts";
import { fetchMachines } from "../../src/lib/api.ts";
import { openRelayChannel } from "../../src/lib/relay/channel.ts";
import { openRelayTransport } from "../../src/lib/relay/transport.ts";
import { nativeTransport, setTransport } from "../../src/lib/transport.ts";
import type { RelayDevice, RelayDeviceStore } from "../../shared/relay-device.ts";
import type { RelayOffer } from "../../shared/relay-offer.ts";
import { MuxEngine } from "../../shared/relay-mux-engine.ts";
import type { HttpRequest, SessionFrame } from "../../shared/relay-mux-engine.ts";
import { decodeFrame, FrameType } from "../../shared/relay-mux.ts";
import type { SessionError } from "../../shared/relay-mux.ts";
import type { RelayStatus, ServerMessage } from "../../shared/protocol.ts";
import { createServer } from "../index.ts";
import { tempTracker, withEnv } from "../server-test-helpers.ts";
import { loadRelayIdentity, relayIdentityPath } from "./identity.ts";
import { handleRelayRequest } from "./routes.ts";
import { RelayService } from "./service.ts";
import type { RelayServiceOptions } from "./service.ts";
import { MIN_SUPPORTED_CLIENT_VERSION } from "./client-floor.ts";
import { bounded, deferred, TestClock } from "./test-helpers.ts";
import { relayClock } from "./session.ts";
import { unitHerdrOnly } from "../../scripts/test-herdr.ts";
import { FakeAccountService } from "../../shared/account-service-fake.ts";
import { newRecordId, signAccountRecord } from "../../shared/account-records.ts";
import { herdrRpc, workspaceClose, workspaceCreate } from "../herdr/client.ts";
import { MachineCodeForAccountError } from "../machine-profile.ts";
import { ask, ended, linkRecord, pairingPc, sendLink, setUpFor, signedInWith, vouchFor, type Pc } from "../account/pairing.test-helpers.ts";

const temps = tempTracker("ovis-relay-service-");
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  temps.cleanup();
});

const errorCode = async (response: Response) => (await response.json() as { error?: { code: string } }).error?.code;

async function fixture(serveOnly?: boolean, options: Partial<RelayServiceOptions> = {}, appOptions: NonNullable<Parameters<typeof createServer>[0]> = {}) {
  let attempts = 0;
  const hostOptions = {
    port: 0, pairGuestGapMs: 0,
    limiters: { perAddress: { async limit() { attempts++; return { success: true }; } }, global: { async limit() { return { success: true }; } } },
  };
  let localRelay = startBunRelay(hostOptions);
  cleanup.push(() => localRelay.stop());
  const stateDir = temps.make();
  let synced = deferred<void>(), controlLost = deferred<void>(), dataServed = deferred<WebSocket>();
  const opened: { kind: "control" | "data" | "warm"; socket: WebSocket }[] = [];
  const heard: string[] = [];
  const warmOpened = [deferred<WebSocket>(), deferred<WebSocket>()];
  const relayOptions: RelayServiceOptions = {
    stateDir, relay: `wss://127.0.0.1:${localRelay.port}`,
    connect: (url: string) => {
      const target = new URL(url);
      const socket = new WebSocket(`ws://127.0.0.1:${localRelay.port}${target.pathname}${target.search}`);
      const kind = target.searchParams.has("connection_id") ? "data" : target.searchParams.has("warm") ? "warm" : "control";
      opened.push({ kind, socket });
      if (kind !== "control") {
        const proved = kind === "warm" ? warmOpened[opened.filter((entry) => entry.kind === "warm").length - 1] : dataServed;
        const send = socket.send.bind(socket);
        socket.send = (data) => { send(data); if (typeof data === "string" && data.includes('"server_proof"')) proved?.resolve(socket); };
      }
      if (kind === "control") {
        socket.addEventListener("message", (event) => { if (typeof event.data === "string") heard.push(event.data); });
        socket.addEventListener("close", () => controlLost.resolve());
      } else if (kind === "warm") {
        socket.addEventListener("message", (event) => { if (typeof event.data === "string" && event.data.includes('"bound"')) dataServed.resolve(socket); });
      }
      socket.addEventListener("message", (event) => {
        if (typeof event.data === "string" && JSON.parse(event.data).type === "sync") synced.resolve();
      });
      return socket;
    }, ...options,
  };
  let service = new RelayService(relayOptions);
  const account = new FakeAccountService();
  const accountService = { url: "https://account.fixture.test", fetch: (request: Request) => account.fetch(request) };
  let app = createServer({ port: 0, hostname: "127.0.0.1", stateDir, token: "", tailscaleOwner: null, accountOpensAll: false,
    sidecar: false, tailscaleServeOnly: serveOnly, accountService, ...appOptions, relay: service });
  cleanup.push(async () => { await service.shutdown(); app.stop(); });
  return {
    stateDir, opened, heard, warmOpened: warmOpened.map((entry) => entry.promise),
    get localRelay() { return localRelay; },
    get app() { return app; },
    get devices() { return app.context.services.devices; },
    get service() { return service; },
    get attempts() { return attempts; },
    get dataServed() { return dataServed.promise; },
    get controlLost() { return controlLost.promise; },
    get base() { return `http://127.0.0.1:${app.port}`; },
    request(path = "", method = "GET", guarded = true, headers: Record<string, string> = {}) {
      return this.local("/api/relay" + path, { method, headers: { ...(guarded ? { "x-herdr-update": "1" } : {}), ...headers } });
    },
    local(path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
      if (appOptions.profile === "machine") return fetch("http://localhost" + path, { ...init, unix: join(stateDir, "serve.sock"), headers: { origin: "http://localhost", ...init.headers } });
      return fetch(this.base + path, { ...init, headers: { origin: this.base, ...init.headers } });
    },
    async start() {
      expect((await this.request("/start", "POST")).status).toBe(200);
      await bounded(synced.promise);
      expect((await (await this.request()).json() as RelayStatus).phase).toBe("online");
    },
    async offer() {
      const response = await this.request("/offer", "POST");
      expect(response.status).toBe(200);
      const result = await response.json() as { url: string; expires_at: string };
      expect(Date.parse(result.expires_at)).toBeGreaterThan(Date.now());
      const offer = decodeOffer(result.url);
      if (!offer) throw new Error("Offer missing");
      return offer;
    },
    async restart() {
      await service.shutdown();
      app.stop();
      synced = deferred<void>();
      service = new RelayService(relayOptions);
      app = createServer({ port: 0, hostname: "127.0.0.1", stateDir, token: "", tailscaleOwner: null, sidecar: false, accountOpensAll: false, accountService, ...appOptions, relay: service });
    },
    async interruptRelay(clock: TestClock) {
      synced = deferred<void>();
      const lost = controlLost.promise;
      await localRelay.stop();
      await bounded(lost);
      controlLost = deferred<void>();
      dataServed = deferred<WebSocket>();
      localRelay = startBunRelay(hostOptions);
      expect(service.status().phase).toBe("error");
      clock.advance(999);
      const before = attempts;
      expect(service.status().phase).toBe("error");
      clock.advance(1);
      await bounded(synced.promise);
      expect(attempts).toBe(before + 1);
      expect(service.status().phase).toBe("online");
    },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function openMux(f: { localRelay: { port: number } }, offer: RelayOffer) {
  const socket = new WebSocket(`ws://127.0.0.1:${f.localRelay.port}/v1/ws?server_id=${offer.server_id}&role=client&v=1`);
  socket.binaryType = "arraybuffer";
  const assigned = deferred<void>(), closed = deferred<void>();
  const transport: Transport = {
    onmessage: null, onclose: null, onerror: null,
    send: (data) => { socket.send(data); }, close: (code, reason) => socket.close(code, reason),
  };
  socket.onmessage = (event) => {
    if (typeof event.data === "string" && event.data.includes('"assigned"')) { assigned.resolve(); return; }
    transport.onmessage?.({ data: event.data, isBinary: typeof event.data !== "string" });
  };
  socket.onclose = (event) => { transport.onclose?.(event.code, event.reason); closed.resolve(); };
  socket.onerror = () => transport.onerror?.(new Error("Test client connection failed"));
  cleanup.push(() => socket.close());
  await bounded(assigned.promise);
  const welcome = deferred<Extract<SessionFrame, { type: typeof FrameType.WELCOME }>>();
  const admitted = deferred<Extract<SessionFrame, { type: typeof FrameType.AUTH_OK }>>();
  const error = deferred<SessionError>();
  const goaway = deferred<{ code: string; last_open_id: number; drain_ms: number }>();
  const frames: number[] = [];
  let mux: MuxEngine | undefined;
  const channel = await bounded(openClientSecureChannel(transport, {
    daemonPublicKeyB64: offer.server_public_key,
    events: {
      onmessage: (data) => {
        if (typeof data === "string") throw new Error("Unencrypted application message");
        const bytes = new Uint8Array(data);
        const frame = decodeFrame(bytes);
        frames.push(frame.type);
        if (frame.type === FrameType.SESSION_ERROR) error.resolve(frame.payload.code);
        if (frame.type === FrameType.GOAWAY) goaway.resolve(frame.payload);
        mux?.receive(bytes);
      },
      onclose: () => mux?.carrierLost(),
    },
  }));
  mux = new MuxEngine({
    role: "client", clock: relayClock, send: (bytes) => channel.send(bytes.slice().buffer),
    close: (code) => channel.close(code), outboundWireByteLength: (bytes) => channel.outboundWireByteLength(bytes.slice().buffer),
    routingOverhead: 0, maxWireMessageBytes: 64 * 1024,
    onSession: (frame) => {
      if (frame.type === FrameType.WELCOME) welcome.resolve(frame);
      if (frame.type === FrameType.AUTH_OK) { mux?.authenticate(frame.payload.device_id); admitted.resolve(frame); }
    },
  });
  mux.sendSession({ type: FrameType.HELLO, flags: 0, stream_id: 0,
    payload: { protocol: "ovis-mux", versions: [1], features: [], required_features: [] } });
  const greeting = (await bounded(welcome.promise)).payload;
  return { socket, channel, mux, greeting, admitted, error: error.promise, goaway: goaway.promise, frames, closed: closed.promise };
}

async function client(f: { localRelay: { port: number } }, offer: RelayOffer, pair = true, device?: { id: string; keys: CryptoKeyPair }) {
  const m = await openMux(f, offer);
  const keys = device?.keys ?? await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  if (pair) {
    m.mux.sendSession({ type: FrameType.PAIR, flags: 0, stream_id: 0,
      payload: { code: offer.code ?? "", label: "Service phone",
        public_key: Buffer.from(await crypto.subtle.exportKey("spki", keys.publicKey)).toString("base64url") } });
  } else {
    if (!device) throw new Error("Device required");
    const signature = Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey,
      Buffer.concat([Buffer.from("ovis-relay-auth/1"), Buffer.from(m.greeting.nonce, "base64url"), Buffer.from(offer.server_id)]))).toString("base64url");
    m.mux.sendSession({ type: FrameType.AUTH, flags: 0, stream_id: 0, payload: { scheme: "device-key", device_id: device.id, signature } });
  }
  const principal = (await bounded(m.admitted.promise)).payload;
  return {
    device: { id: principal.device_id, keys }, welcome: m.greeting, error: m.error, goaway: m.goaway, closed: m.closed, mux: m.mux,
    close: () => m.channel.close(),
    async http(target: string, init: Partial<Omit<HttpRequest, "target" | "device_id">> = {}, body?: string) {
      const stream = m.mux.openHttp({ target, method: "GET", headers: [], body: "none", ...init });
      if (body !== undefined) void stream.sendBody(new Blob([body]).stream()).catch(() => {});
      const response = deferred<Response>();
      stream.onHeaders = ({ status, headers }) => response.resolve(new Response(stream.noBody ? null : stream.body, {
        status, headers: headers.map(([name, value]) => [name, value]),
      }));
      stream.onDispose = (failure) => { if (failure) response.reject(failure); };
      return bounded(response.promise);
    },
    async ws() {
      const stream = m.mux.openWs({ target: "/ws", protocols: [], headers: [] });
      const opened = deferred<void>(), closed = deferred<number>(), pong = deferred<void>();
      stream.onAccept = () => opened.resolve();
      stream.onClose = ({ code }) => closed.resolve(code);
      stream.onMessage = (data) => { const msg: ServerMessage = JSON.parse(String(data)); if (msg.type === "pong" && msg.id === 12) pong.resolve(); };
      await bounded(opened.promise);
      stream.send(JSON.stringify({ type: "ping", id: 12 }));
      await bounded(pong.promise);
      return { closed: closed.promise, stream };
    },
  };
}

const squatter = (f: Fixture, offer: RelayOffer) => openMux(f, offer);

async function asWatch(f: Fixture, offer: RelayOffer, first: Awaited<ReturnType<typeof client>>) {
  f.devices.update(first.device.id, { role: "watch" });
  await bounded(first.closed);
  return client(f, offer, false, first.device);
}

it("relay off makes no connection", async () => {
  const f = await fixture();
  expect((await (await f.request()).json() as RelayStatus).phase).toBe("off");
  expect([f.attempts, f.devices.gated]).toEqual([0, false]);
});

it("reuses the active device pairing code for the relay offer", async () => {
  const f = await fixture();
  await f.start();
  const guard = { "x-herdr-machine": "1" };
  const started = await f.local("/api/devices/pair/start", { method: "POST", headers: guard });
  expect(started.status).toBe(200);
  const pairing = await started.json() as { code: string; expires_at: string };
  const response = await f.request("/offer", "POST");
  expect(response.status).toBe(200);
  const result = await response.json() as { url: string; expires_at: string };
  expect([decodeOffer(result.url)?.code, result.expires_at]).toEqual([pairing.code, pairing.expires_at]);
  expect((await f.local("/api/devices/pair", { method: "POST", headers: { ...guard, "content-type": "application/json" },
    body: JSON.stringify({ code: pairing.code, label: "CLI pairing" }) })).status).toBe(204);
  const subsequentOffer = await f.offer();
  expect(f.devices.activePairing()?.code).toBe(subsequentOffer.code);
});

it("ends the relay offer's code, and a typed code, with the paired device that asked for it", async () => {
  const f = await fixture(false, { pairCodeRelay: "wss://pair.test" });
  await f.start();
  const pairHere = async (label: string) => {
    const paired = await f.local("/api/devices/pair", {
      method: "POST", headers: { "x-herdr-machine": "1", "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ code: f.devices.startPairing().code, label }),
    });
    expect(paired.status).toBe(200);
    const { token } = await paired.json() as { token: string };
    const id = f.devices.list(null).find((device) => device.label === label)!.id;
    return { id, ask: (path: string) => f.request(path, "POST", true, { authorization: `Device ${token}` }) };
  };
  const laptop = await pairHere("Laptop");
  expect(f.devices.activePairing()).toBeNull();
  expect((await laptop.ask("/offer")).status).toBe(200);
  expect(f.devices.activePairing()).not.toBeNull();
  f.devices.revoke(laptop.id);
  expect(f.devices.activePairing()).toBeNull();

  const tablet = await pairHere("Tablet");
  const own = await f.offer();
  expect(decodeOffer((await (await tablet.ask("/offer")).json() as { url: string }).url)?.code).toBe(own.code);
  f.devices.revoke(tablet.id);
  expect(f.devices.activePairing()).toBeNull();

  const phone = await pairHere("Phone");
  expect((await phone.ask("/code")).status).toBe(200);
  expect(f.devices.activePairing()).not.toBeNull();
  f.devices.revoke(phone.id);
  expect(f.devices.activePairing()).toBeNull();

  const other = await pairHere("Other");
  const kept = await f.offer();
  f.devices.revoke(other.id);
  expect(f.devices.activePairing()?.code).toBe(kept.code);

  for (const path of ["/api/relay/offer", "/api/relay/code"]) {
    const late = await handleRelayRequest(new Request(f.base + path, { method: "POST", headers: { origin: f.base, "x-herdr-update": "1" } }), path, f.app.context, other.id);
    expect([path, late.status, await late.json()]).toEqual([path, 401, { error: { code: "unauthorized", message: "this device is no longer paired" } }]);
  }
});

it("makes the relay tab's QR code only once an account was named for the PC, says in its state whether one is, and names it in the offer", async () => {
  const f = await fixture();
  await f.start();
  const askOffer = (noAccountOnly: boolean) => f.request("/offer", "POST", true, noAccountOnly ? { "x-ovis-no-account-only": "1" } : {});
  const named = async () => (await (await f.request()).json() as RelayStatus).account_named;
  const pending = f.devices.startPairing().code;
  let started = 0;
  f.devices.onPairingStarted(() => { started++; });
  expect(await named()).toBe(false);
  const refused = await askOffer(true);
  expect([refused.status, await errorCode(refused)]).toEqual([409, "no_account_named"]);
  expect([started, f.devices.activePairing()?.code]).toEqual([0, pending]);
  const plain = await askOffer(false);
  expect([plain.status, decodeOffer((await plain.json() as { url: string }).url)?.code, started]).toEqual([200, pending, 0]);
  expect((await f.local("/api/account/relay-account", { method: "POST", headers: { "x-herdr-machine": "1", "content-type": "application/json" }, body: JSON.stringify({ account: "acct_1" }) })).status).toBe(204);
  expect(await named()).toBe(true);
  const offered = await askOffer(true);
  expect(offered.status).toBe(200);
  const answer = await offered.json() as { url: string; account?: string | null };
  expect(answer.account).toBe("acct_1");
  expect([started, f.devices.activePairing()?.code]).toEqual([1, decodeOffer(answer.url)?.code]);
});

it("makes the relay tab's QR code only for a PC in no account, and takes it back when the PC joins one", async () => {
  const f = await fixture();
  await f.start();
  expect(f.service.setRelayAccount("acct_1")).toBe(true);
  const askOffer = (noAccountOnly: boolean) => f.request("/offer", "POST", true, noAccountOnly ? { "x-ovis-no-account-only": "1" } : {});
  const codeOf = async (response: Response) => { expect(response.status).toBe(200); return decodeOffer((await response.json() as { url: string }).url)!.code; };
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const key = Buffer.from(await crypto.subtle.exportKey("spki", keys.publicKey)).toString("base64url");
  const laptop = f.devices.pairRelay(f.devices.startPairing().code, "Laptop", key)!.device;
  f.devices.startPairing();
  let started = 0;
  f.devices.onPairingStarted(() => { started++; });
  const qr = await codeOf(await askOffer(true));
  expect([started, f.devices.activePairing()?.code]).toEqual([1, qr]);
  expect([await codeOf(await askOffer(true)), started]).toEqual([qr, 1]);
  const other = await codeOf(await askOffer(false));
  expect([started, f.devices.activePairing()?.code]).toEqual([2, other]);
  const again = await codeOf(await askOffer(true));
  expect([started, f.devices.activePairing()?.code]).toEqual([3, again]);
  expect(f.devices.linkAccountKey(laptop.id, key, key, "acct_1")).not.toBeNull();
  expect(f.devices.activePairing()).toBeNull();
  const refused = await askOffer(true);
  expect([refused.status, await refused.json()]).toEqual([409, { error: { code: "in_account", message: "This PC is already in an Ovis account. Sign in to that account on the device to add it." } }]);
  expect(f.devices.activePairing()).toBeNull();
  expect(await codeOf(await askOffer(false))).toMatch(/^\d{6}$/);
});

async function linkHeldOnApproval(account: string) {
  let holding = false;
  const held = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const f = await pairingPc({ accountFetch: async (request, service) => {
    if (holding && new URL(request.url).pathname === "/v1/pc/mailbox") { held.resolve(); await release.promise; }
    return service.fetch(request);
  } });
  cleanup.push(() => f.close());
  await setUpFor(f, account);
  const code = await f.tabCode();
  const pairing = f.devices.pairingId();
  const device = await signedInWith(f, code);
  await vouchFor(f, account, device.key);
  const mailbox = f.app.context.services.accountMailbox;
  const vouch = mailbox.vouch;
  const asked = Promise.withResolvers<{ answer: Promise<unknown> }>();
  mailbox.vouch = (...args) => { mailbox.vouch = vouch; const answer = vouch.apply(mailbox, args); asked.resolve({ answer }); return answer; };
  let revoked = false;
  f.devices.onRevoke(device.id, () => { revoked = true; });
  holding = true;
  void sendLink(device.session, await linkRecord(device.id, account, device.key)).catch(() => undefined);
  await held.promise;
  expect(f.devices.provisionalStands(device.id)).toBe(true);
  return { f, code, pairing, device, revoked: () => revoked, release: () => release.resolve(), judged: async () => { await (await asked.promise).answer; } };
}

async function noMember(f: Pc): Promise<void> {
  expect(await f.status()).toMatchObject({ account: null, members: 0 });
  expect(f.stored()).toEqual([]);
}
const loseSavedAccount = (f: Pc): void => { writeFileSync(join(f.stateDir, "relay", "account.json"), "{"); };

it("ends the relay tab's QR code, and the rows that wait to link under it, when another account is named for the PC", async () => {
  const { f, code, pairing, device, revoked, release, judged } = await linkHeldOnApproval("acct_a");
  await setUpFor(f, "acct_a");
  expect([f.devices.pairingId(), f.devices.provisionalStands(device.id), revoked()]).toEqual([pairing, true, false]);
  expect((await ask(device.session, "/api/account/status")).status).toBe(200);
  expect((await signedInWith(f, code)).role).toBe("watch");
  await setUpFor(f, "acct_b");
  expect([f.devices.activePairing(), f.devices.provisionalStands(device.id), revoked()]).toEqual([null, false, true]);
  release();
  await judged();
  await noMember(f);
  expect(await ended(device.session)).toBe("auth_revoked");
  const again = await f.local("/api/relay/offer", { method: "POST", headers: { "x-herdr-update": "1", "x-ovis-no-account-only": "1" } });
  expect(again.body.account).toBe("acct_b");
  expect((again.body.pairing as { id: string }).id).not.toBe(pairing);
});

it("ends the code pending, and the rows that wait to link under it, when it resets the relay identity", async () => {
  const { f, device, revoked, release, judged } = await linkHeldOnApproval("acct_a");
  await f.app.context.services.relay.resetIdentity();
  expect([f.devices.activePairing(), f.devices.provisionalStands(device.id), revoked()]).toEqual([null, false, true]);
  release();
  await judged();
  await noMember(f);
});

it("holds the relay tab's code to the account it was made under when another is named after the saved one could not be read", async () => {
  const f = await pairingPc();
  cleanup.push(() => f.close());
  await setUpFor(f, "acct_a");
  const code = await f.tabCode();
  const toB = await signedInWith(f, code), toA = await signedInWith(f, code);
  loseSavedAccount(f);
  await setUpFor(f, "acct_b");
  expect([f.devices.provisionalStands(toB.id), f.devices.provisionalStands(toA.id)]).toEqual([true, true]);
  for (const [dev, acct] of [[toB, "acct_b"], [toA, "acct_a"]] as const) {
    await vouchFor(f, acct, dev.key);
    const res = await sendLink(dev.session, await linkRecord(dev.id, acct, dev.key));
    expect([res.status, res.body.error?.code]).toEqual([409, "account_mismatch"]);
  }
  expect([f.devices.provisionalStands(toB.id), f.devices.provisionalStands(toA.id)]).toEqual([false, false]);
  await noMember(f);
});

it("takes no row of the relay tab's code into the account it was made under while the saved name cannot be read, before the approval", async () => {
  const f = await pairingPc();
  cleanup.push(() => f.close());
  await setUpFor(f, "acct_a");
  const device = await signedInWith(f, await f.tabCode());
  loseSavedAccount(f);
  await vouchFor(f, "acct_a", device.key);
  const refused = await sendLink(device.session, await linkRecord(device.id, "acct_a", device.key));
  expect([refused.status, refused.body.error?.code, f.devices.provisionalStands(device.id)]).toEqual([409, "account_mismatch", false]);
  await noMember(f);
});

it.each([false, true])("refuses after approval when saved name cannot be read (another named=%s)", async (namedOther) => {
  const { f, device, release, judged } = await linkHeldOnApproval("acct_a");
  loseSavedAccount(f);
  if (namedOther) { await setUpFor(f, "acct_b"); expect(f.devices.provisionalStands(device.id)).toBe(true); }
  release();
  await judged();
  await noMember(f);
  expect(f.devices.provisionalStands(device.id)).toBe(false);
});

it.each([
  ["offer", "/offer", true],
  ["link without code", "/link", false],
] as const)("names the PC in the relay %s as Ovis lists it", async (_kind, path, hasCode) => {
  const f = await fixture();
  await f.start();
  const response = await f.request(path, "POST");
  expect(response.status).toBe(200);
  const offer = decodeOffer((await response.json() as { url: string }).url);
  expect(offer?.name).toBe(hostname().slice(0, 64));
  if (hasCode) expect(offer?.code).toMatch(/^\d{6}$/);
  else expect(offer?.code).toBeUndefined();
});

it("closes the pairing window on request, and keeps it closed for the next start", async () => {
  const f = await fixture();
  await f.start();
  expect((await f.request("/link", "POST")).status).toBe(200);
  expect(f.service.approvals.windowOpen()).toBe(true);
  expect((await f.request("/link/close", "POST", false)).status).toBe(403);
  expect(f.service.approvals.windowOpen()).toBe(true);
  const closed = await f.request("/link/close", "POST");
  expect([closed.status, await closed.json(), f.service.approvals.windowOpen()]).toEqual([200, { ok: true }, false]);
  await f.restart();
  expect(f.service.approvals.windowOpen()).toBe(false);
  expect(await (await f.request("/link/close", "POST")).json()).toEqual({ ok: true });
});

it("keeps the pairing window, local-only as it was opened, across a restart", async () => {
  const f = await fixture();
  await f.start();
  expect((await f.request("/link", "POST", true, { "x-ovis-local-only": "1" })).status).toBe(200);
  await f.restart();
  expect([f.service.approvals.windowOpen(), f.service.approvals.localOnlyOpen()]).toEqual([true, true]);
});

it("closes the pairing window on Revoke all, Reset relay identity and turning the relay off", async () => {
  const f = await fixture();
  await f.start();
  for (const act of [() => f.devices.revokeAll(), () => f.service.resetIdentity(), async () => { expect((await f.request("/stop", "POST")).status).toBe(200); }]) {
    expect((await f.request("/link", "POST")).status).toBe(200);
    expect(f.service.approvals.windowOpen()).toBe(true);
    await act();
    expect([f.service.approvals.windowOpen(), f.service.approvals.localOnlyOpen()]).toEqual([false, false]);
    expect(JSON.parse(readFileSync(join(f.stateDir, "relay", "pairing-window.json"), "utf8"))).toEqual({ v: 1, window_until: 0, local_only_until: 0 });
  }
});

it("creates a new active code when the relay offer has none to reuse", async () => {
  const f = await fixture();
  await f.start();
  expect(f.devices.activePairing()).toBeNull();
  const offer = await f.offer();
  expect([offer.code, f.devices.activePairing()?.code]).toEqual([expect.stringMatching(/^\d{6}$/), offer.code]);
});

it("does not reuse an expired or exhausted pairing code", async () => {
  const f = await fixture();
  await f.start();
  const now = Date.now();
  const expired = f.devices.startPairing(now - 10 * 60_000 - 1);
  expect(f.devices.activePairing(now)).toBeNull();
  const expiredOffer = await f.offer();
  expect(f.devices.activePairing()?.code).toBe(expiredOffer.code);
  expect(Date.parse(f.devices.activePairing()!.expires_at)).toBeGreaterThan(Math.max(now, Date.parse(expired.expires_at)));

  const exhausted = f.devices.startPairing(now - 60_000);
  const wrongCode = exhausted.code === "000000" ? "000001" : "000000";
  for (let i = 0; i < 5; i += 1) expect(f.devices.pair(wrongCode, "Wrong", "drive")).toBeNull();
  expect(f.devices.activePairing()).toBeNull();
  const exhaustedOffer = await f.offer();
  expect(f.devices.activePairing()?.code).toBe(exhaustedOffer.code);
  expect(Date.parse(f.devices.activePairing()!.expires_at)).toBeGreaterThan(Date.parse(exhausted.expires_at));
});

it("starts, decodes an offer, pairs, authenticates, and carries full HTTP and WS through the relay", async () => {
  const f = await fixture();
  await f.start();
  expect(f.devices.gated).toBe(true);
  const offer = await f.offer();
  const paired = await client(f, offer);
  const response = await paired.http("/api/health");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ auth: { via: "relay" }, relay: { phase: "online" } });
  await paired.ws();
  const returning = await client(f, offer, false, paired.device);
  expect((await returning.http("/api/relay")).status).toBe(200);
  expect(await (await returning.http("/api/access")).json()).toMatchObject({ relay: { phase: "online" } });
  for (const path of ["/api/relay/offer", "/api/relay/code", "/api/relay/code/cancel", "/api/relay/link/close", "/api/relay/reset-identity", "/api/relay/start", "/api/relay/stop"]) {
    const refused = await returning.http(path, { method: "POST", headers: [["x-herdr-update", "1"]] });
    expect([refused.status, await errorCode(refused)]).toEqual([403, "local_required"]);
  }
});

it("names the oldest client it supports in its WELCOME: the one floor, or the one a test gives it", async () => {
  const f = await fixture();
  await f.start();
  expect((await client(f, await f.offer())).welcome.min_supported_client).toBe(MIN_SUPPORTED_CLIENT_VERSION);
  const raised = await fixture(false, { minSupportedClient: "9.8.7" });
  await raised.start();
  expect((await client(raised, await raised.offer())).welcome.min_supported_client).toBe("9.8.7");
});

it("hands a phone the PC's proven warm socket, so the PC opens none for it, and keeps the next one ready", async () => {
  const f = await fixture();
  await f.start();
  const warm = await bounded(f.warmOpened[0]!);
  const proven = deferred<void>();
  warm.addEventListener("message", (event) => { if (event.data === '{"type":"pong"}') proven.resolve(); });
  warm.send('{"type":"ping"}');
  await bounded(proven.promise);
  const paired = await client(f, await f.offer());
  expect((await paired.http("/api/health")).status).toBe(200);
  expect(f.opened.filter((entry) => entry.kind === "data")).toEqual([]);
  expect(f.heard.some((message) => message.includes('"connected"'))).toBe(false);
  await bounded(f.warmOpened[1]!);
});

it("relay off closes sessions", async () => {
  const f = await fixture();
  await f.start();
  const peer = await client(f, await f.offer());
  const sockets = await Promise.all([peer.ws(), peer.ws()]);
  const controlClosed = deferred<void>();
  const closed = Room.prototype.closed;
  const observer = spyOn(Room.prototype, "closed").mockImplementation(function (this: Room<object>, socket) {
    if ("data" in socket && typeof socket.data === "object" && socket.data !== null
      && "info" in socket.data && typeof socket.data.info === "object" && socket.data.info !== null
      && "role" in socket.data.info && socket.data.info.role === "control") controlClosed.resolve();
    return closed.call(this, socket);
  });
  try {
    expect((await f.request("/stop", "POST")).status).toBe(200);
    expect(await bounded(peer.goaway)).toEqual({ code: "shutdown", last_open_id: Math.max(...sockets.map((socket) => socket.stream.id ?? 0)), drain_ms: 0 });
    expect(await bounded(Promise.all(sockets.map((socket) => socket.closed)))).toEqual([1001, 1001]);
    await bounded(controlClosed.promise);
    await bounded(peer.closed);
    expect(f.service.status()).toMatchObject({ phase: "off", sessions: 0 });
  } finally { observer.mockRestore(); }
});

it("revoke closes the session", async () => {
  const f = await fixture();
  await f.start();
  const peer = await client(f, await f.offer());
  const socket = await peer.ws();
  f.devices.revoke(peer.device.id);
  expect(await bounded(socket.closed)).toBe(1008);
  expect(await bounded(peer.error)).toBe("auth_revoked");
  await bounded(peer.closed);
});

it("resumes enabled state after restart", async () => {
  const f = await fixture();
  await f.start();
  const offer = await f.offer();
  const before = await client(f, offer);
  await f.restart();
  const after = await client(f, offer, false, before.device);
  expect(await (await after.http("/api/relay")).json()).toMatchObject({ phase: "online" });
});

it("refuses relay on a serve-only installation", () => withEnv({ OVIS_TAILSCALE_SERVE_ONLY: "1" }, async () => {
  const f = await fixture();
  expect((await f.request("/start", "POST")).status).toBe(409);
  expect(f.service.status()).toMatchObject({ phase: "off", blocked: "serve_only" });
  expect(f.attempts).toBe(0);
}));

it("rejects CSRF before connecting or closing the device gate", async () => {
  const f = await fixture();
  expect((await f.request("/start", "POST", false)).status).toBe(403);
  const foreign = await fetch(f.base + "/api/relay/start", { method: "POST", headers: { "x-herdr-update": "1", origin: "https://foreign.invalid" } });
  expect([foreign.status, f.attempts, f.devices.gated]).toEqual([403, 0, false]);
});

it("a bound PC with an unreadable registry refuses identity reset before closing its relay or changing its binding", async () => {
  const f = await fixture(false, {}, { accountOpensAll: true });
  await f.start();
  f.devices.bindByService("acct_fixture");
  const binding = () => readFileSync(join(f.stateDir, "account-pc.json"), "utf8");
  const identity = () => readFileSync(relayIdentityPath(f.stateDir), "utf8");
  const before = [binding(), identity()];
  const registry = join(f.stateDir, "devices.json");
  writeFileSync(registry, "not JSON", { mode: 0o600 });
  await f.restart();
  expect(f.devices.error).not.toBeNull();
  const priorPhase = f.service.status().phase;
  const response = await f.request("/reset-identity", "POST");
  expect([response.status, await errorCode(response), f.service.status().phase, binding() === before[0],
    identity() === before[1], readFileSync(registry, "utf8") === "not JSON"]).toEqual([503, "gate_unavailable", priorPhase, true, true, true]);
});

it("rotates identity, closes old sessions, revokes only relay devices and reconnects", async () => {
  const f = await fixture();
  await f.start();
  const offer = await f.offer();
  const peer = await client(f, offer);
  const direct = f.devices.pair(f.devices.startPairing().code, "Direct", "drive");
  expect(direct).not.toBeNull();
  expect((await f.request("/reset-identity", "POST")).status).toBe(200);
  await bounded(peer.closed);
  expect([f.devices.has(peer.device.id), f.devices.has(direct!.device.id)]).toEqual([false, true]);
  const fresh = await f.offer();
  expect(fresh.server_id).not.toBe(offer.server_id);
  expect(fresh.server_public_key).not.toBe(offer.server_public_key);
  expect((await (await client(f, fresh)).http("/api/relay")).status).toBe(200);
});

it.each([
  ...["ws://relay.example", "wss://user:secret@relay.example", "wss://relay.example/path", "wss://relay.example?a=b", "wss://a,b"].map((relay) => ["relay", { relay }] as const),
  ...["http://app.example", "https://name:secret@app.example", "https://app.example/path", "https://app.example#fragment"].map((app) => ["app", { app }] as const),
])("rejects malformed %s configuration %j", (_kind, opts) => {
  expect(() => new RelayService({ stateDir: tmpdir(), ...opts })).toThrow();
});

it("fails closed on corrupt saved state and on an unreadable identity", async () => {
  const f = await fixture();
  loadRelayIdentity(f.stateDir);
  writeFileSync(join(f.stateDir, "relay", "state.json"), "{bad");
  await f.restart();
  expect(f.service.status()).toMatchObject({ phase: "off", error: "Could not start the relay.", error_code: "start_failed" });
  expect(f.attempts).toBe(0);
  writeFileSync(relayIdentityPath(f.stateDir), "{bad");
  expect((await f.request("/start", "POST")).status).toBe(409);
  expect(f.service.status()).toMatchObject({ blocked: "identity_unreadable", error_code: "identity_unreadable" });
  expect([readFileSync(relayIdentityPath(f.stateDir), "utf8"), f.attempts]).toEqual(["{bad", 0]);
});

it("reads a start that failed before any link existed as off, with the reason, and a later start retries", async () => {
  const f = await fixture();
  loadRelayIdentity(f.stateDir);
  const state = join(f.stateDir, "relay", "state.json");
  mkdirSync(state);
  const failed = await f.request("/start", "POST");
  expect([failed.status, f.service.linked, f.attempts]).toEqual([500, false, 0]);
  expect(await failed.json()).toMatchObject({ phase: "off", blocked: null, error: "Could not start the relay." });
  rmSync(state, { recursive: true });
  const retried = await f.request("/start", "POST");
  expect(retried.status).toBe(200);
  expect(await retried.json()).toMatchObject({ phase: "connecting", error: null });
});

it("cancels a connecting link before restart can resume it", async () => {
  const clock = new TestClock();
  const f = await fixture(false, { clock });
  expect([(await f.request("/start", "POST")).status, (await f.request("/stop", "POST")).status]).toEqual([200, 200]);
  const attempts = f.attempts;
  clock.advance(120_000);
  expect(f.attempts).toBe(attempts);
  await f.restart();
  expect(f.service.status().phase).toBe("off");
});

it("answers a repeated start with 200 while the link retries, and refuses an offer while in error", async () => {
  const clock = new TestClock();
  const f = await fixture(false, { clock, random: () => 0.5 });
  await f.start();
  const lost = f.controlLost;
  await f.localRelay.stop();
  await bounded(lost);
  expect(f.service.status().phase).toBe("error");
  const attempts = f.attempts;
  const again = await f.request("/start", "POST");
  expect(again.status).toBe(200);
  expect(await again.json()).toMatchObject({ phase: "error" });
  expect(f.attempts).toBe(attempts);
  const refused = await f.request("/offer", "POST");
  expect([refused.status, await errorCode(refused)]).toEqual([409, "relay_offline"]);
});

it("keeps watch devices read-only on all relay mutations", async () => {
  const f = await fixture();
  await f.start();
  const offer = await f.offer();
  const watch = await asWatch(f, offer, await client(f, offer));
  expect((await watch.http("/api/relay")).status).toBe(200);
  for (const target of ["/api/relay/start", "/api/relay/stop", "/api/relay/offer", "/api/relay/reset-identity"]) {
    const response = await watch.http(target, { method: "POST", headers: [["x-herdr-update", "1"]] });
    expect([response.status, await errorCode(response)]).toEqual([403, "read_only"]);
  }
});

it("keeps disabled offers unavailable and a disabled identity reset offline", async () => {
  const f = await fixture();
  expect([(await f.request("/offer", "POST")).status, (await f.request("/reset-identity", "POST")).status, f.service.status().phase, f.attempts]).toEqual([409, 200, "off", 0]);
});

it("reconnects after repeated real relay restarts without replaying client requests", async () => {
  const clock = new TestClock();
  const f = await fixture(false, { clock, random: () => 0.5 });
  await f.start();
  const offer = await f.offer();
  const peer = await client(f, offer);
  await peer.http("/api/relay");
  await f.interruptRelay(clock);
  await bounded(peer.closed);
  await f.interruptRelay(clock);
  expect((await (await client(f, offer, false, peer.device)).http("/api/relay")).status).toBe(200);
});

it("bounds a client's incomplete protected handshake to fifteen seconds", async () => {
  const clock = new TestClock();
  const f = await fixture(false, { clock, random: () => 0.5 });
  await f.start();
  const identity = loadRelayIdentity(f.stateDir);
  const raw = new WebSocket(`ws://127.0.0.1:${f.localRelay.port}/v1/ws?server_id=${identity.server_id}&role=client&v=1`);
  cleanup.push(() => raw.close());
  const closed = deferred<number>(), opened = deferred<void>();
  raw.onclose = (event) => closed.resolve(event.code);
  raw.onopen = () => opened.resolve();
  await bounded(Promise.all([f.dataServed, opened.promise]));
  clock.advance(14_999);
  expect(raw.readyState).toBe(WebSocket.OPEN);
  clock.advance(1);
  expect([await bounded(closed.promise), f.service.status().sessions]).toEqual([1012, 0]);
});

it("closes relay clients that never sign in, and keeps signed-in clients past the sign-in deadline", async () => {
  const clock = new TestClock();
  const f = await fixture(false, { clock, random: () => 0.5 });
  await f.start();
  const offer = await f.offer();
  const squatters = [];
  for (let i = 0; i < 7; i += 1) squatters.push(await squatter(f, offer));
  clock.advance(14_999);
  expect(squatters.every((s) => s.socket.readyState === WebSocket.OPEN)).toBe(true);
  const peerPromise = client(f, offer);
  clock.advance(1);
  await bounded(Promise.all(squatters.map((s) => s.closed)));
  const peer = await peerPromise;
  expect([(await peer.http("/api/relay")).status, f.service.status().sessions]).toEqual([200, 1]);
  clock.advance(60_000);
  expect([(await peer.http("/api/relay")).status, f.service.status().sessions]).toEqual([200, 1]);
});

it("keeps at most four relay sessions per device, closing its oldest", async () => {
  const f = await fixture();
  await f.start();
  const offer = await f.offer();
  const first = await client(f, offer);
  expect((await first.http("/api/relay")).status).toBe(200);
  const later = [];
  for (let i = 0; i < 3; i += 1) {
    later.push(await client(f, offer, false, first.device));
    expect((await later.at(-1)!.http("/api/relay")).status).toBe(200);
  }
  expect(f.service.status().sessions).toBe(4);
  const fifth = await client(f, offer, false, first.device);
  expect((await fifth.http("/api/relay")).status).toBe(200);
  await bounded(first.closed);
  expect([(await later[0]!.http("/api/relay")).status, f.service.status().sessions]).toEqual([200, 4]);
});

it("lets a new client in when every place holds a client that never signed in, evicting the oldest of them", async () => {
  const f = await fixture(false, { clock: new TestClock() });
  await f.start();
  const offer = await f.offer();
  const squatters = [];
  for (let i = 0; i < 8; i += 1) squatters.push(await squatter(f, offer));
  await bounded(squatters[0]!.closed, 2_000);
  const peer = await client(f, offer);
  await bounded(squatters[1]!.closed, 2_000);
  expect((await peer.http("/api/relay")).status).toBe(200);
  expect(squatters.slice(2).every((s) => s.socket.readyState === WebSocket.OPEN)).toBe(true);
});

it("never evicts a signed-in session to make room", async () => {
  const f = await fixture(false, { clock: new TestClock() });
  await f.start();
  const first = await client(f, await f.offer());
  expect((await first.http("/api/relay")).status).toBe(200);
  const signedIn = [first];
  for (let i = 0; i < 3; i += 1) {
    signedIn.push(await client(f, await f.offer(), false, first.device));
    expect((await signedIn.at(-1)!.http("/api/relay")).status).toBe(200);
  }
  for (let i = 0; i < 8; i += 1) await squatter(f, await f.offer());
  const second = await client(f, await f.offer());
  for (const session of [...signedIn, second]) expect((await session.http("/api/relay")).status).toBe(200);
  expect(f.service.status().sessions).toBe(5);
});

async function regionalFixture({ rtt = { global: 130, regional: 13 } as { global: number | null; regional: number | null },
  stateDir = undefined as string | undefined, probeGate = undefined as Promise<void> | undefined, named = undefined as string | undefined } = {}) {
  const relays = { global: startBunRelay({ port: 0 }), regional: startBunRelay({ port: 0 }) };
  cleanup.push(() => relays.global.stop(), () => relays.regional.stop());
  const dir = stateDir ?? temps.make("ovis-relay-region-");
  const globalHost = named ? "relay.ovis.sh" : "global.test";
  const synced = { global: deferred<void>(), regional: deferred<void>() };
  const lost = { global: deferred<void>(), regional: deferred<void>() };
  const probed: string[] = [], signals: AbortSignal[] = [];
  const service = new RelayService({
    stateDir: dir, ...(named ? { relay: named } : { relay: "wss://global.test", regionalRelays: ["wss://regional.test"] }),
    probe: async (relay, signal) => { probed.push(relay); signals.push(signal); await probeGate; return relay === `wss://${globalHost}` ? rtt.global : rtt.regional; },
    connect: (url) => {
      const target = new URL(url);
      const which = target.hostname === globalHost ? "global" : "regional";
      const socket = new WebSocket(`ws://127.0.0.1:${relays[which].port}${target.pathname}${target.search}`);
      socket.addEventListener("message", (event) => { if (typeof event.data === "string" && JSON.parse(event.data).type === "sync") synced[which].resolve(); });
      if (!target.searchParams.has("connection_id") && !target.searchParams.has("warm")) socket.addEventListener("close", () => lost[which].resolve());
      return socket;
    },
  });
  const app = createServer({ port: 0, hostname: "127.0.0.1", stateDir: dir, token: "", tailscaleOwner: null, sidecar: false, relay: service, accountOpensAll: false });
  cleanup.push(async () => { await service.shutdown(); app.stop(); });
  const base = `http://127.0.0.1:${app.port}`;
  const post = (path: string) => fetch(`${base}/api/relay${path}`, { method: "POST", headers: { origin: base, "x-herdr-update": "1" } });
  return {
    dir, relays, synced, lost, probed, signals, service, post,
    async start(waitFor: "both" | "global" | "regional" = "both") {
      expect((await post("/start")).status).toBe(200);
      await bounded(waitFor === "both" ? Promise.all([synced.global.promise, synced.regional.promise]).then(() => undefined) : synced[waitFor].promise);
    },
    async offer() { return decodeOffer(((await (await post("/offer")).json()) as { url: string }).url)!; },
    async link() { return decodeOffer(((await (await post("/link")).json()) as { url: string }).url)!; },
  };
}

it("advertises a regional relay that answers much faster, stays on the global one too, and keeps the choice", async () => {
  const f = await regionalFixture();
  await f.start("both");
  expect(f.service.status()).toMatchObject({ phase: "online", relay: "wss://regional.test" });
  const offer = await f.offer();
  expect(offer.relay).toBe("wss://regional.test");
  for (const port of [f.relays.regional.port, f.relays.global.port]) {
    const phone = await client({ localRelay: { port } }, { ...offer, code: (await f.offer()).code });
    expect((await phone.http("/api/health")).status).toBe(200);
    phone.close();
  }
  await f.service.shutdown();
  const again = await regionalFixture({ rtt: { global: null, regional: null }, stateDir: f.dir });
  await again.start("regional");
  expect([again.probed, (await again.offer()).relay]).toEqual([[], "wss://regional.test"]);
});

it("stays on the global relay alone when a regional one is not much faster or the global one does not answer", async () => {
  for (const rtt of [{ global: 100, regional: 60 }, { global: null, regional: 10 }]) {
    const f = await regionalFixture({ rtt });
    await f.start("global");
    expect([...f.probed].sort()).toEqual(["wss://global.test", "wss://regional.test"]);
    expect([f.service.status().relay, (await f.offer()).relay, existsSync(join(f.dir, "relay", "region.json"))]).toEqual(["wss://global.test", "wss://global.test", false]);
  }
});

it("keeps no measurement that finishes after the relay was turned off", async () => {
  const gate = deferred<void>();
  const f = await regionalFixture({ probeGate: gate.promise });
  await f.start("global");
  expect((await f.post("/stop")).status).toBe(200);
  expect([f.signals.length, f.signals.every((signal) => signal.aborted)]).toEqual([2, true]);
  gate.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  expect(existsSync(join(f.dir, "relay", "region.json"))).toBe(false);
  expect(f.service.status()).toMatchObject({ phase: "off", relay: "wss://global.test" });
});

it("names the relay new offers name in a pairing link without a code too, and falls back to global when regional is down", async () => {
  const f = await regionalFixture();
  await f.start("both");
  expect((await f.link()).relay).toBe("wss://regional.test");
  await f.relays.regional.stop();
  await bounded(f.lost.regional.promise);
  expect(f.service.status()).toMatchObject({ phase: "online", relay: "wss://global.test", error: null });
  expect([(await f.offer()).relay, (await f.link()).relay]).toEqual(["wss://global.test", "wss://global.test"]);
  await f.relays.global.stop();
  await bounded(f.lost.global.promise);
  expect(f.service.status().phase).toBe("error");
  const plain = await regionalFixture({ rtt: { global: 100, regional: 60 } });
  await plain.start("global");
  expect((await plain.link()).relay).toBe("wss://global.test");
});

it("keeps a PC whose OVIS_RELAY_URL names a regional relay on the global relay too, without measuring", async () => {
  const f = await regionalFixture({ named: "wss://relay-ap.ovis.sh" });
  await f.start("both");
  expect([f.probed, (await f.offer()).relay, existsSync(join(f.dir, "relay", "region.json"))]).toEqual([[], "wss://relay-ap.ovis.sh", false]);
});

it("opens the regional link and keeps running when the choice cannot be saved", async () => {
  const dir = temps.make("ovis-relay-region-");
  mkdirSync(join(dir, "relay", "region.json"), { recursive: true });
  const f = await regionalFixture({ stateDir: dir });
  await f.start("both");
  expect((await f.offer()).relay).toBe("wss://regional.test");
});

async function typeCode(f: Fixture, code: string): Promise<{ offer?: string; error?: unknown; close?: number }> {
  const { nameplate } = splitPairCode(code);
  const socket = new WebSocket(`ws://127.0.0.1:${f.localRelay.port}/v1/pair?nameplate=${nameplate}&role=guest&v=1`);
  socket.binaryType = "arraybuffer";
  cleanup.push(() => socket.close());
  const guest = new PairCodeGuest(code);
  const done = deferred<{ offer?: string; error?: unknown; close?: number }>();
  let answered = false;
  socket.onmessage = (event) => {
    if (typeof event.data === "string") return;
    const frame = new Uint8Array(event.data as ArrayBuffer);
    try {
      if (!answered) { answered = true; socket.send(guest.answer(frame)); return; }
      done.resolve({ offer: guest.open(frame) });
    } catch (error) { done.resolve({ error }); }
  };
  socket.onclose = (event) => done.resolve({ close: event.code });
  return bounded(done.promise);
}

async function mintCode(f: Fixture) {
  const response = await f.request("/code", "POST");
  expect(response.status).toBe(200);
  const body = await response.json() as { code: string; expires_at: string; server_id: string; app?: string; relay?: string };
  expect(body.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
  return body;
}

const wrong = (code: string) => { const canonical = normalizePairCode(code)!; return canonical.slice(0, -1) + (canonical.endsWith("Z") ? "Y" : "Z"); };

it("a device that types the code gets the QR code's offer, pairs with its six-digit code, and the code is spent", async () => {
  const f = await fixture(false, { pairCodeRelay: "wss://pair.test" });
  await f.start();
  const minted = await mintCode(f);
  expect(Date.parse(minted.expires_at)).toBe(Date.parse(f.devices.activePairing()!.expires_at));
  const offer = validateOffer(JSON.parse((await typeCode(f, minted.code.toLowerCase())).offer!));
  expect([offer.server_id, offer.code]).toEqual([minted.server_id, f.devices.activePairing()!.code]);
  expect((await (await client(f, offer)).http("/api/health")).status).toBe(200);
  expect(await typeCode(f, minted.code)).toEqual({ close: PAIR_CLOSE.NO_HOST });
});

it("three wrong codes end it, deliver nothing, and never pause pairing with the QR code", async () => {
  const f = await fixture(false, { pairCodeRelay: "wss://pair.test" });
  await f.start();
  const minted = await mintCode(f);
  for (let i = 0; i < 3; i++) expect(await typeCode(f, wrong(minted.code))).toEqual({ close: PAIR_CLOSE.DROPPED });
  expect(await typeCode(f, minted.code)).toEqual({ close: PAIR_CLOSE.NO_HOST });
  expect(() => f.devices.assertRelayPairing()).not.toThrow();
  expect((await client(f, await f.offer())).device).toBeDefined();
});

it("a code whose six-digit code a phone spent with the QR code tells a device that knew it, and a new code takes it off the relay", async () => {
  const f = await fixture(false, { pairCodeRelay: "wss://pair.test" });
  await f.start();
  const spent = await mintCode(f);
  await client(f, await f.offer());
  expect((await typeCode(f, spent.code)).error).toBeInstanceOf(PairCodeExpiredError);
  const replaced = await mintCode(f);
  f.devices.startPairing();
  expect(await typeCode(f, replaced.code)).toEqual({ close: PAIR_CLOSE.NO_HOST });
});

it("a typed code made for an account: its answer names the account and the code, the offer carries the same code, and the device waits to link", async () => {
  const f = await fixture(false, { pairCodeRelay: "wss://pair.test" });
  await f.start();
  const askFor = (path: string, account?: string) => f.request(path, "POST", true, account ? { "x-ovis-expect-account": account } : {});
  expect(Object.keys(await mintCode(f)).sort()).toEqual(["app", "code", "expires_at", "pairing", "relay", "server_id"]);
  const minted = await (await askFor("/code", "acct_owner")).json() as { code: string; expect_account: string; pairing: { id: string } };
  expect(minted.expect_account).toBe("acct_owner");
  const offered = await (await askFor("/offer", "acct_owner")).json() as { url: string; expect_account: string; pairing: { id: string } };
  expect([decodeOffer(offered.url)?.code, offered.pairing.id]).toEqual([f.devices.activePairing()!.code, minted.pairing.id]);
  const typed = validateOffer(JSON.parse((await typeCode(f, minted.code)).offer!));
  expect([typed.code, typed.admission, decodeOffer(offered.url)?.admission]).toEqual([f.devices.activePairing()!.code, 1, 1]);
  const paired = await client(f, typed);
  expect([f.devices.list(null), (await paired.http("/api/health")).status]).toEqual([[], 403]);
});

it.each([GLOBAL_APP, "https://app-ap.ovis.sh"])("a non-Ovis relay has no codes to type while the app is Ovis's (%s)", async (app) => {
  const f = await fixture(false, { app });
  await f.start();
  const response = await f.request("/code", "POST");
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ error: { code: "code_unavailable", message: expect.stringContaining("OVIS_RELAY_APP_URL") } });
});

it("a relay of its own beside an app of its own, Ovis's relay beside an app of its own, and the hosted app end to end", async () => {
  const own = await fixture(false, { app: "https://app.example.test" });
  await own.start();
  const ownMinted = await mintCode(own);
  expect(ownMinted.app).toBe("https://app.example.test");
  const ownRelay = `wss://127.0.0.1:${own.localRelay.port}`;
  const ownOffer = await offerFromCode(ownMinted.code, { relay: ownRelay, connect: (url) => new WebSocket(url.replace(ownRelay, `ws://127.0.0.1:${own.localRelay.port}`)) });
  expect([ownOffer.server_id, (await (await client(own, ownOffer)).http("/api/health")).status]).toEqual([ownMinted.server_id, 200]);

  const hybrid = await fixture(false, { relay: GLOBAL_RELAY, app: "https://app.example.test" });
  await hybrid.start();
  const hybridMinted = await mintCode(hybrid);
  expect({ app: hybridMinted.app, relay: hybridMinted.relay }).toEqual({ app: "https://app.example.test", relay: GLOBAL_RELAY });
  expect((await typeCode(hybrid, hybridMinted.code)).offer).toBeString();

  const hosted = await fixture(false, { pairCodeRelay: "wss://relay.ovis.sh" });
  await hosted.start();
  const hostedMinted = await mintCode(hosted);
  const hostedOffer = await offerFromCode(hostedMinted.code, { connect: (url) => new WebSocket(url.replace("wss://relay.ovis.sh", `ws://127.0.0.1:${hosted.localRelay.port}`)) });
  expect([hostedOffer.server_id, (await (await client(hosted, hostedOffer)).http("/api/health")).status]).toEqual([hostedMinted.server_id, 200]);
  expect(hosted.devices.list(null).some((device) => device.via_relay)).toBe(true);
});

async function machineFixture(appOptions: NonNullable<Parameters<typeof createServer>[0]> = {}, relayOptions: Partial<RelayServiceOptions> = {}) {
  const account = new FakeAccountService();
  const f = await fixture(false, { accountService: "https://account.test", accountFetch: account.fetch, ...relayOptions },
    { profile: "machine", accountService: { url: "https://account.test", fetch: account.fetch }, ...appOptions });
  return Object.assign(f, {
    account,
    async offer(): Promise<RelayOffer> {
      const identity = loadRelayIdentity(f.stateDir);
      return { v: 1, server_id: identity.server_id, server_public_key: identity.public_key, relay: `wss://127.0.0.1:${f.localRelay.port}`,
        code: f.devices.startPairing().code };
    },
  });
}

it.each(["an ordinary server", "the machine profile"])("pairing codes on %s in no account: a machine makes one only for an account, an ordinary server as today", async (kind) => {
  const machine = kind === "the machine profile";
  const f = machine ? await machineFixture({}, { pairCodeRelay: "wss://pair.test" }) : await fixture(false, { pairCodeRelay: "wss://pair.test" });
  await f.start();
  const peer = await client(f, await f.offer());
  const pending = f.devices.startPairing().code;
  let started = 0;
  f.devices.onPairingStarted(() => { started++; });
  const plain = { "x-ovis-no-account-only": "1" };
  const answers: [string, number, string | undefined][] = [];
  for (const [path, headers] of [["/offer", {}], ["/offer", plain], ["/code", {}], ["/code", plain]] as const) {
    const response = await f.request(path, "POST", true, headers);
    answers.push([`${path} ${JSON.stringify(headers)}`, response.status, await errorCode(response)]);
  }
  const local = await f.local("/api/devices/pair/start", { method: "POST", headers: { "x-herdr-machine": "1" } });
  answers.push(["pair/start on this PC", local.status, await errorCode(local)]);
  const relayed = await peer.http("/api/devices/pair/start", { method: "POST", headers: [["x-herdr-machine", "1"]] });
  answers.push(["pair/start through the relay", relayed.status, await errorCode(relayed)]);
  if (machine) {
    expect(answers).toEqual(answers.map(([call]) => [call, 409, "machine_profile"]));
    expect([started, f.devices.activePairing()?.code]).toEqual([0, pending]);
  } else {
    expect(answers).toEqual([['/offer {}', 200, undefined], ['/offer {"x-ovis-no-account-only":"1"}', 409, "no_account_named"], ['/code {}', 200, undefined],
      ['/code {"x-ovis-no-account-only":"1"}', 200, undefined], ["pair/start on this PC", 200, undefined], ["pair/start through the relay", 200, undefined]]);
  }
  for (const path of ["/offer", "/code"]) {
    const named = await f.request(path, "POST", true, { "x-ovis-expect-account": "acct_owner" });
    expect([path, named.status, (await named.json() as { expect_account?: string }).expect_account]).toEqual([path, 200, "acct_owner"]);
  }
});

it("machine profile refuses a code for no account while its relay reconnects or directly on RelayService", async () => {
  const clock = new TestClock();
  const f = await machineFixture({}, { clock, random: () => 0.5, pairCodeRelay: "wss://pair.test" });
  await f.start();
  const named = await f.request("/offer", "POST", true, { "x-ovis-expect-account": "acct_owner" });
  expect(named.status).toBe(200);
  const pending = decodeOffer((await named.json() as { url: string }).url)!.code;
  expect(f.devices.activePairing()?.code).toBe(pending);
  let started = 0;
  f.devices.onPairingStarted(() => { started++; });
  expect(() => f.service.offer()).toThrow(MachineCodeForAccountError);
  expect(() => f.service.offer(null, { noAccountOnly: true })).toThrow(MachineCodeForAccountError);
  await expect(f.service.pairCode()).rejects.toBeInstanceOf(MachineCodeForAccountError);
  expect([started, f.devices.activePairing()?.code]).toEqual([0, pending]);
  const lost = f.controlLost;
  await f.localRelay.stop();
  await bounded(lost);
  expect(f.service.status().phase).toBe("error");
  for (const path of ["/code", "/offer"]) {
    const response = await f.request(path, "POST");
    expect([path, response.status, await errorCode(response)]).toEqual([path, 409, "machine_profile"]);
  }
  expect(f.devices.activePairing()?.code).toBe(pending);
});

it("machine profile takes a device in with a code made for its account: the device links itself into that account", async () => {
  const f = await machineFixture();
  await f.start();
  const made = await f.request("/offer", "POST", true, { "x-ovis-expect-account": "acct_owner" });
  expect(made.status).toBe(200);
  const offer = decodeOffer((await made.json() as { url: string }).url)!;
  const paired = await client(f, offer);
  expect(f.devices.list(null)).toEqual([]);
  const session = await client(f, offer, false, paired.device);
  const key = Buffer.from(await crypto.subtle.exportKey("spki", paired.device.keys.publicKey)).toString("base64url");
  expect(offer.admission).toBe(1);
  const token = f.account.issueToken("acct_owner");
  const accountCall = (path: string, method: string, body: unknown) => f.account.fetch(new Request(`https://account.test${path}`, { method, headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
  expect((await accountCall(`/v1/pcs/${offer.server_id}`, "PUT", { label: "Machine", public_key: bytesToHex(importPublicKey(offer.server_public_key)), relay: "wss://relay.ovis.sh" })).status).toBe(200);
  expect((await accountCall("/v1/admissions", "POST", { server_id: offer.server_id, label: "Phone", key })).status).toBe(200);
  const record = await signAccountRecord({ v: 1, kind: "link", account: "acct_owner", key, server_id: offer.server_id, device_id: paired.device.id,
    old_key: key, issued_at: new Date().toISOString(), id: newRecordId(), signer: key }, paired.device.keys.privateKey);
  const linked = await session.http("/api/account/link", { method: "POST", headers: [["content-type", "application/json"], ["x-herdr-machine", "1"]], body: "stream" }, JSON.stringify({ record }));
  expect([linked.status, f.devices.account(), f.devices.list(null).map((d) => d.id)]).toEqual([200, "acct_owner", [paired.device.id]]);
});

it.each(["missing HTTP", "missing WS", "wrong"])("machine profile refuses %s proof over the real relay", async (scenario) => {
  const f = await machineFixture();
  await f.start();
  const offer = await f.offer();
  const allowed = await client(f, offer);
  const peer = await squatter(f, offer);
  if (scenario === "wrong") peer.mux.sendSession({ type: FrameType.AUTH, flags: 0, stream_id: 0,
    payload: { scheme: "device-key", device_id: allowed.device.id, signature: Buffer.alloc(64, 9).toString("base64url") } });
  else {
    peer.mux.authenticate(allowed.device.id);
    if (scenario.endsWith("HTTP")) peer.mux.openHttp({ target: "/api/session", method: "GET", headers: [], body: "none" });
    else peer.mux.openWs({ target: "/ws", protocols: [], headers: [] });
  }
  expect(await bounded(peer.error)).toBe(scenario === "wrong" ? "auth_failed" : "protocol_error");
  await bounded(peer.closed);
  expect(peer.frames.filter((type) => ([FrameType.AUTH_OK, FrameType.HTTP_HEADERS, FrameType.WS_ACCEPT, FrameType.WS_DATA] as number[]).includes(type))).toEqual([]);
  expect(await (await allowed.http("/api/health")).json()).toMatchObject({ machine_profile: { engine: "herdr" } });
});

it.each(["HTTP", "WS", "the PC list"])("machine profile filters secret-bearing snapshots over %s even when bridge-only was requested", async (surface) => {
  const dir = temps.make("ovis-machine-secret-");
  const config = join(dir, "config.toml");
  writeFileSync(config, '[ui.sidebar.agents]\nrows = [["agent", { token = "$quota", rules = [{ starts_with = "off", hide = true }] }, "$eta"]]\n');
  const workspace = await workspaceCreate({ cwd: dir, label: "machine-secret" });
  cleanup.push(() => workspaceClose(workspace.workspace.workspace_id));
  const paneId = workspace.root_pane.pane_id;
  await herdrRpc("pane.report_agent", { pane_id: paneId, source: "manual", agent: "claude", state: "idle" });
  await herdrRpc("pane.report_metadata", { pane_id: paneId, source: "plugin:quota", tokens: { quota: "off machine-secret", eta: "soon" } });
  const f = await machineFixture({ herdrConfigPath: config, bridgeOnly: true });
  await f.start();
  const peer = await client(f, await f.offer());
  let snapshot: unknown;
  if (surface === "HTTP") snapshot = await (await peer.http("/api/session")).json();
  else if (surface === "the PC list") snapshot = (await (await peer.http("/api/machines")).json() as { machines: { snapshot: unknown }[] }).machines[0]?.snapshot;
  else {
    const received = deferred<unknown>();
    const stream = peer.mux.openWs({ target: "/ws", protocols: [], headers: [] });
    stream.onMessage = (data) => { const msg: ServerMessage = JSON.parse(String(data)); if (msg.type === "snapshot") received.resolve(msg.snapshot); };
    snapshot = await bounded(received.promise);
  }
  const text = JSON.stringify(snapshot);
  expect(text).toContain(paneId);
  expect(text).toContain('"eta":"soon"');
  expect(text).not.toContain("off machine-secret");
});

it("machine profile reuses its key, saved state and paired device across a restart", async () => {
  const f = await machineFixture();
  await f.start();
  const offer = await f.offer();
  const peer = await client(f, offer);
  const identity = readFileSync(relayIdentityPath(f.stateDir), "utf8");
  const state = readFileSync(join(f.stateDir, "relay", "state.json"), "utf8");
  await f.restart();
  const returning = await client(f, offer, false, peer.device);
  expect([readFileSync(relayIdentityPath(f.stateDir), "utf8"), readFileSync(join(f.stateDir, "relay", "state.json"), "utf8")]).toEqual([identity, state]);
  expect(await (await returning.http("/api/health")).json()).toMatchObject({ ok: true, machine_profile: { engine: "herdr" } });
});

it("machine profile opens no direct listener even when the relay service is given one", async () => {
  let bound = 0;
  const f = await machineFixture({ token: "owner-token" }, { direct: { addresses: () => { bound++; return ["127.0.0.1"]; }, peerAllowed: () => true, preferredPort: 0 } });
  mkdirSync(join(f.stateDir, "relay"), { recursive: true });
  writeFileSync(join(f.stateDir, "relay", "direct.json"), '{"on":true}');
  f.service.start();
  expect([f.service.directAvailable, bound]).toEqual([false, 0]);
});

class MemoryStore implements RelayDeviceStore {
  saved: RelayDevice | undefined;
  async get() { return this.saved; }
  async update(_id: string, change: (current: RelayDevice | undefined) => RelayDevice) { return (this.saved = change(this.saved)); }
  async list() { return this.saved ? [this.saved] : []; }
  async remove() { this.saved = undefined; }
}

it("machine profile lists itself alone, with its terminals, to the app reading its PCs through the relay", async () => {
  const dir = temps.make("ovis-machine-list-");
  const made = await workspaceCreate({ cwd: dir, label: "machine-list" });
  cleanup.push(() => workspaceClose(made.workspace.workspace_id));
  const f = await machineFixture();
  await f.start();
  const offer = await f.offer();
  const transport = await openRelayTransport(offer, { store: new MemoryStore(), openChannel: (opened, options) => openRelayChannel(opened, { ...options,
    socket: (url) => { const target = new URL(url); return new WebSocket(`ws://127.0.0.1:${f.localRelay.port}${target.pathname}${target.search}`); } }) });
  cleanup.push(() => { setTransport(nativeTransport); transport.close(); });
  setTransport(transport);
  const machines = await fetchMachines();
  expect(machines.map(({ id, name, kind, state, error, server_id }) => ({ id, name, kind, state, error, server_id })))
    .toEqual([{ id: "local", name: hostname(), kind: "local", state: "connected", error: null, server_id: offer.server_id }]);
  expect(machines[0]!.snapshot?.workspaces.map((w) => w.workspace_id)).toContain(made.workspace.workspace_id);
  expect(machines[0]!.snapshot?.panes.map((p) => p.pane_id)).toContain(made.root_pane.pane_id);
});

it("machine profile refuses its closed controls to a device through the relay with its proof", async () => {
  const f = await machineFixture();
  await f.start();
  const peer = await client(f, await f.offer());
  for (const target of ["/api/herdr/update", "/api/runtime/move", "/api/portal/start", "/api/machines", "/api/fleet/enable", "/api/bridge"]) {
    const response = await peer.http(target, { method: "POST", headers: [["x-herdr-update", "1"]] });
    expect([target, response.status, await errorCode(response)]).toEqual([target, 409, "machine_profile"]);
  }
});

it.each(["an ordinary server", "the machine profile"])("%s refuses pane input to a watch device through the relay", async (kind) => {
  const f = kind === "the machine profile" ? await machineFixture() : await fixture();
  await f.start();
  const offer = await f.offer();
  const watch = await asWatch(f, offer, await client(f, offer));
  const response = await watch.http("/api/pane/input", { method: "POST", headers: [["x-herdr-update", "1"]] });
  expect([response.status, await errorCode(response)]).toEqual([403, "read_only"]);
});

it("machine profile gives a plugin run's state to a device that drives it and refuses a watch device", async () => {
  const f = await machineFixture();
  await f.start();
  const offer = await f.offer();
  const drive = await client(f, offer);
  const driving = await drive.http("/api/plugin/action");
  expect([driving.status, await errorCode(driving)]).not.toEqual([403, "read_only"]);
  const watch = await asWatch(f, offer, drive);
  const watching = await watch.http("/api/plugin/action?log_id=x");
  expect([watching.status, await errorCode(watching)]).toEqual([403, "read_only"]);
});

it("machine profile tells a paired relay device why its classic engine is absent", async () => {
  cleanup.push(unitHerdrOnly());
  const f = await machineFixture();
  await f.start();
  const peer = await client(f, await f.offer());
  const response = await peer.http("/api/health");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ ok: true, auth: { authenticated: true, via: "relay" },
    machine_profile: { engine: "herdr", runtime_down: true, reason: "herdr is not running for the selected session" } });
});
