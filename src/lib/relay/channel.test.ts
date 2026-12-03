import { afterEach, describe, expect, it, jest } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDLE_MS, KEEPALIVE_PING, KEEPALIVE_PONG } from "../../../relay/core.ts";
import { LIST_ALLOW_MS } from "../../../server/account/list-follow.ts";
import { PENDING_MS } from "../../../server/account/pending.ts";
import { DeviceStore } from "../../../server/devices.ts";
import { RelaySession } from "../../../server/relay/session.ts";
import { bounded, relayFixture } from "../../../server/relay/test-helpers.ts";
import type { RelayPairingRequest } from "../../../shared/machines.ts";
import { pairFingerprint, verifyPairProof } from "../../../shared/pair-fingerprint.ts";
import { AccountListUnsupportedError, ListMismatchError, probePc, type RelayChannelOptions } from "../../../shared/relay-channel.ts";
import { exportPublicKey, generateKeyPair, openDaemonSecureChannel, type SecureChannel, type Transport } from "../../../shared/relay-e2ee.ts";
import { ACCOUNT_LIST_ALLOW, ACCOUNT_LIST_FEATURE, ACCOUNT_OPENS_ALL_FEATURE, decodeFrame, encodeFrame, FrameType, LIMITS_V1, MuxProtocolError, type MuxFrame } from "../../../shared/relay-mux.ts";
import { MuxEngine } from "../../../shared/relay-mux-engine.ts";
import type { RelayOffer } from "../../../shared/relay-offer.ts";
import { PAIR_APPROVAL_MS } from "../../../shared/relay-pair-sas.ts";
import { RELAY_NEW_SESSIONS_CLOSE, RELAY_NEW_SESSIONS_REFUSED } from "../../../shared/relay-pass.ts";
import { GLOBAL_RELAY } from "../../../shared/relay-regions.ts";
import { withAccountDevice } from "../account/accountDevice.ts";
import { deviceCard, deviceListKeys } from "../account/listKeys.ts";
import { memoryAccountStore } from "../account/store.ts";
import { ADMISSION_MS, ASSIGNMENT_MS, openRelayChannel, PC_ANSWER_MS, RelayAdmissionTimeoutError, RelayNewSessionsRefusedError, RelayPcOfflineError, RelayUnreachableError, type RelaySocket } from "./channel.ts";
import { base64url, getDevice, type RelayDevice, type RelayDeviceStore } from "./device.ts";
import { MemoryDeviceStore } from "./device.test.ts";
import { failureOf, pairsAgainWithoutKey } from "./shellState.ts";
import { isFatalRelayError } from "./transport.ts";

const REGIONAL = "wss://relay-ap.ovis.sh";
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); jest.useRealTimers(); });

class FakeSocket implements RelaySocket {
  binaryType: BinaryType = "arraybuffer";
  onmessage: RelaySocket["onmessage"] = null;
  onclose: RelaySocket["onclose"] = null;
  onerror: RelaySocket["onerror"] = null;
  closed = false;
  closing = false;
  get readyState(): number { return this.closed ? 3 : this.closing ? 2 : 1; }
  readonly sentAt: number[] = [];
  pings = 0;
  clock: () => number = () => 0;
  constructor(readonly daemon: Transport) {}
  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    if (this.closed) throw new Error("Socket closed");
    if (this.closing) return;
    if (typeof data !== "string" && !(data instanceof ArrayBuffer)) throw new Error("Unexpected carrier type");
    this.sentAt.push(this.clock());
    if (data === KEEPALIVE_PING) { this.pings += 1; queueMicrotask(() => this.deliver(KEEPALIVE_PONG)); return; }
    this.daemon.onmessage?.({ data, isBinary: typeof data !== "string" });
  }
  deliver(data: string | ArrayBuffer): void { if (!this.closed) this.onmessage?.(new MessageEvent("message", { data })); }
  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    this.closed = true;
    this.daemon.onclose?.(code, reason);
    this.onclose?.(new CloseEvent("close", { code, reason }));
  }
}

class SilentSocket implements RelaySocket {
  binaryType: BinaryType = "arraybuffer";
  onmessage: RelaySocket["onmessage"] = null;
  onclose: RelaySocket["onclose"] = null;
  onerror: RelaySocket["onerror"] = null;
  closed: number | null = null;
  readonly sent = Promise.withResolvers<void>();
  get readyState(): number { return this.closed === null ? 1 : 3; }
  send(): void { this.sent.resolve(); }
  deliver(data: string | ArrayBuffer): void { if (this.closed === null) this.onmessage?.(new MessageEvent("message", { data })); }
  close(code = 1000): void { if (this.closed === null) this.closed = code; }
}

const makeOffer = (keys = generateKeyPair(), extra: Partial<RelayOffer> = {}) =>
  ({ v: 1 as const, server_id: "12".repeat(16), server_public_key: exportPublicKey(keys.publicKey), relay: "wss://relay.example", ...extra });
const assign = (socket: FakeSocket | SilentSocket, id = "ef".repeat(16)) => socket.deliver(JSON.stringify({ type: "assigned", connection_id: id }));
const rejectReason = <T>(p: Promise<T>) => p.then(() => null, (e: unknown) => e);
const flush = async (turns = 10) => { for (let i = 0; i < turns; i++) await Promise.resolve(); };
const advance = async (ms: number, turns = 10) => { jest.advanceTimersByTime(ms); await flush(turns); };

function settled(promise: Promise<unknown>): { get(): { error: unknown } | null } {
  let result: { error: unknown } | null = null;
  promise.then(() => { result = { error: null }; }, (error: unknown) => { result = { error }; });
  return { get: () => result };
}

async function openSilent(offerExtra: Partial<RelayOffer> = {}, opts: Partial<Parameters<typeof openRelayChannel>[1]> = {}) {
  const socket = new SilentSocket();
  const created = Promise.withResolvers<void>();
  const offer = makeOffer(undefined, offerExtra);
  const outcome = settled(openRelayChannel(offer, { store: new MemoryDeviceStore(), ...opts, socket: () => { created.resolve(); return socket; } }));
  await created.promise;
  return { socket, offer, outcome };
}

async function openAssigned(offerExtra: Partial<RelayOffer> = {}, opts: Partial<Parameters<typeof openRelayChannel>[1]> = {}) {
  const res = await openSilent(offerExtra, opts);
  assign(res.socket);
  await res.socket.sent.promise;
  return res;
}

const finishFixture = async (f: Awaited<ReturnType<typeof fixture>>) => { await f.authSeen.promise; f.allowAuth.resolve(); return f.opening; };

async function fixture(
  pairing: boolean,
  attack?: "welcome" | "nonce" | "ping" | "auth-ok" | "features" | "assigned" | "receipt" | "silence" | "protocol" | "early-welcome" | "account" | "key-proof" | "key-proof-twice",
  onClose?: (error: Error) => void,
  pc: { relay?: string; hints?: readonly string[]; features?: readonly string[]; provisional?: boolean; omitKeyPending?: boolean; wrap?: (store: MemoryDeviceStore, device: RelayDevice) => RelayDeviceStore } = {},
  channel: Partial<RelayChannelOptions> = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "relay-channel-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const registry = new DeviceStore(dir);
  const keys = generateKeyPair();
  const offer = makeOffer(keys, { relay: pc.relay ?? "wss://relay.example", ...(pairing ? { code: registry.startPairing().code } : {}) });
  const store = new MemoryDeviceStore();
  if (!pairing) {
    const device = await getDevice(offer, store);
    const paired = registry.pairRelay(registry.startPairing().code, device.label, device.public_spki);
    if (!paired) throw new Error("Fixture pairing failed");
    await store.update(offer.server_id, (cur) => ({ ...(cur ?? device), device_id: paired.device.id }));
  }
  const nonce = new Uint8Array(32).fill(9);
  const trace: string[] = [];
  let offered: readonly string[] = [];
  let hinting = false;
  const authSeen = Promise.withResolvers<void>();
  const allowAuth = Promise.withResolvers<void>();
  const httpSeen = Promise.withResolvers<string>();
  const receiptSeen = Promise.withResolvers<MuxEngine["stats"]>();
  let secure: SecureChannel;
  let server: MuxEngine;
  const daemon: Transport = { onmessage: null, onclose: null, onerror: null, send: (d) => socket.deliver(d), close: (c, r) => socket.close(c, r) };
  const socket = new FakeSocket(daemon);
  cleanups.push(() => { server?.carrierLost(); socket.close(); });
  const fail = (error: unknown): void => { authSeen.reject(error); httpSeen.reject(error); socket.close(4000); };
  void authSeen.promise.catch(() => {});
  void httpSeen.promise.catch(() => {});
  let incoming = Promise.resolve();
  const welcome = () => ({
    protocol: "ovis-mux" as const, version: 1 as const,
    features: pc.features ?? (attack === "features" ? ["unoffered"] : attack === "account" ? ["account"] : []),
    limits: { ...LIMITS_V1, max_streams: 2 }, nonce: attack === "nonce" ? base64url(nonce.slice(1)) : base64url(nonce),
    server_version: "test", relay_protocol: attack === "protocol" ? 2 : 1, min_supported_client: "0.0.0",
  });
  const raw = (type: number, payload: unknown): Uint8Array => {
    const body = new TextEncoder().encode(JSON.stringify(payload));
    const bytes = new Uint8Array(8 + body.length);
    bytes[0] = 1; bytes[1] = type; bytes.set(body, 8);
    return bytes;
  };
  let keyProofSent: MuxFrame | undefined;
  const keyProof = { challenge: base64url(new Uint8Array(32).fill(7)), proved: Promise.withResolvers<string>(), proofs: 0 };
  const daemonOpening = openDaemonSecureChannel(daemon, {
    daemonKeyPair: keys,
    events: { onmessage: (data) => {
      if (!(data instanceof ArrayBuffer)) throw new Error("Expected mux bytes");
      const bytes = new Uint8Array(data);
      const frame = decodeFrame(bytes);
      trace.push(`client:${Object.entries(FrameType).find(([, v]) => v === frame.type)?.[0]}`);
      incoming = incoming.then(async () => { await daemonOpening; server.receive(bytes); if (frame.type === FrameType.RECEIVED) receiptSeen.resolve(server.stats); }).catch(fail);
    } },
  }).then((ch) => {
    secure = ch;
    server = new MuxEngine({
      role: "server", send: (bytes) => ch.send(bytes.slice().buffer), close: () => socket.close(4000),
      clock: { now: () => 0, setTimeout: () => () => {} },
      outboundWireByteLength: (bytes) => ch.outboundWireByteLength(bytes.slice().buffer),
      routingOverhead: 0, maxWireMessageBytes: 65536,
      onHttp: (s) => { httpSeen.resolve(s.request.target); s.headers(200); s.end(); },
      onSession: (frame) => { void handle(frame).catch(fail); },
    });
    if (pc.provisional) server.sendSession({ type: FrameType.WELCOME, flags: 0, stream_id: 0, payload: { ...welcome(), features: [], provisional: true } });
    else if (attack === "early-welcome") { trace.push("server:WELCOME"); server.sendSession({ type: FrameType.WELCOME, flags: 0, stream_id: 0, payload: welcome() }); }
  });
  void daemonOpening.catch(() => {});
  const handle = async (frame: MuxFrame): Promise<void> => {
    if (frame.type === FrameType.KEY_PROVE) {
      keyProof.proofs++;
      keyProof.proved.resolve(frame.payload.signature);
      if (attack === "key-proof-twice") await secure.send(raw(FrameType.KEY_CHALLENGE, { challenge: base64url(new Uint8Array(32).fill(8)) }).slice().buffer);
      else if (!pc.omitKeyPending) await secure.send(raw(FrameType.KEY_PENDING, { fingerprint: "ZZZZ-ZZZZ" }).slice().buffer);
      return;
    }
    if (frame.type === FrameType.HELLO) {
      offered = frame.payload.features;
      hinting = pc.hints !== undefined && offered.includes("relay-hints");
      if (attack === "silence" || attack === "early-welcome") return;
      if (attack === "receipt") { await secure.send(encodeFrame({ type: FrameType.RECEIVED, flags: 0, stream_id: 0, payload: 99n }).slice().buffer); return; }
      if (attack === "ping") { await secure.send(encodeFrame({ type: FrameType.PING, flags: 0, stream_id: 0, payload: 1n }).slice().buffer); return; }
      if (attack === "auth-ok") { await secure.send(encodeFrame({ type: FrameType.AUTH_OK, flags: 0, stream_id: 0, payload: { device_id: "ab".repeat(8), session_id: "cd".repeat(16), role: "drive" } }).slice().buffer); return; }
      trace.push("server:WELCOME");
      if (attack === "welcome" || attack === "nonce") await secure.send(raw(FrameType.WELCOME, attack === "welcome" ? { ...welcome(), protocol: "wrong" } : welcome()).slice().buffer);
      else server.sendSession({ type: FrameType.WELCOME, flags: 0, stream_id: 0, payload: welcome() });
      return;
    }
    if (frame.type === FrameType.PAIR && (attack === "key-proof" || attack === "key-proof-twice") && offered.includes("key-proof-1") && !keyProofSent) {
      keyProofSent = frame;
      await secure.send(raw(FrameType.KEY_CHALLENGE, { challenge: keyProof.challenge, fingerprint: "ZZZZ-ZZZZ" }).slice().buffer);
      await keyProof.proved.promise;
    }
    let deviceId: string;
    if (frame.type === FrameType.PAIR) {
      const paired = registry.pairRelay(frame.payload.code, frame.payload.label, frame.payload.public_key);
      if (!paired) throw new Error("Pairing rejected");
      deviceId = paired.device.id;
    } else if (frame.type === FrameType.AUTH) {
      const matched = await registry.matchRelay(frame.payload.device_id, nonce, frame.payload.signature, offer.server_id);
      if (!matched) throw new Error("Authentication rejected");
      deviceId = matched.id;
    } else throw new Error("Unexpected client setup frame");
    authSeen.resolve();
    await allowAuth.promise;
    trace.push("server:AUTH_OK");
    server.sendSession({ type: FrameType.AUTH_OK, flags: 0, stream_id: 0, payload: { session_id: "cd".repeat(16), device_id: deviceId, role: "drive", ...(hinting ? { relays: pc.hints } : {}) } });
    await server.flush();
    server.authenticate(deviceId);
  };
  const signingIn = !pairing && pc.wrap ? (await store.get(offer.server_id))! : undefined;
  const opening = openRelayChannel(offer, {
    ...channel, store: signingIn ? pc.wrap!(store, signingIn) : store, ...(onClose ? { onClose } : {}),
    socket: (url) => {
      expect(url).toBe(`${offer.relay}/v1/ws?server_id=${offer.server_id}&role=client&v=1`);
      queueMicrotask(() => socket.deliver(JSON.stringify(attack === "assigned" ? { type: "wrong" } : { type: "assigned", connection_id: "ef".repeat(16) })));
      return socket;
    },
  });
  return { opening, trace, authSeen, allowAuth, httpSeen, receiptSeen, socket, store, offer, keyProof, get offered() { return offered; } };
}

function scriptedDaemon(onFrame: (frame: MuxFrame, send: (frame: MuxFrame, extra?: Record<string, unknown>) => Promise<void>) => void) {
  const keys = generateKeyPair();
  const daemon: Transport = { onmessage: null, onclose: null, onerror: null, send: (d) => socket.deliver(d), close: (c, r) => { setImmediate(() => socket.close(c, r)); } };
  const socket = new FakeSocket(daemon);
  const ready = Promise.withResolvers<SecureChannel>();
  const send = (frame: MuxFrame, extra: Record<string, unknown> = {}) => ready.promise.then((ch) => {
    const bytes = encodeFrame(frame);
    if (Object.keys(extra).length === 0) return ch.send(bytes.slice().buffer);
    const patched = new TextEncoder().encode(JSON.stringify({ ...JSON.parse(new TextDecoder().decode(bytes.subarray(8))) as object, ...extra }));
    const out = new Uint8Array(8 + patched.length);
    out.set(bytes.subarray(0, 8));
    out.set(patched, 8);
    return ch.send(out.buffer);
  });
  void openDaemonSecureChannel(daemon, { daemonKeyPair: keys, events: { onmessage: (d) => onFrame(decodeFrame(new Uint8Array(d as ArrayBuffer)), send) } }).then((c) => ready.resolve(c), () => {});
  const offer = makeOffer(keys);
  const store = new MemoryDeviceStore();
  cleanups.push(() => socket.close());
  const open = (options: Partial<Parameters<typeof openRelayChannel>[1]> = {}) => {
    const opening = openRelayChannel(offer, { store, ...options, socket: () => { queueMicrotask(() => assign(socket, "ab".repeat(16))); return socket; } });
    void opening.catch(() => {});
    return opening;
  };
  return { offer, store, socket, open };
}

const welcomePayload = (features: readonly string[]) => ({
  protocol: "ovis-mux" as const, version: 1 as const, features: [...features], limits: LIMITS_V1,
  nonce: base64url(new Uint8Array(32)), server_version: "0.4.21", relay_protocol: 1, min_supported_client: "0.4.20",
});

function scriptedJoin(pc: { features: readonly string[]; list?: string; place?: { id: string; seq: number; hash: string }; answers?: false }) {
  const hello = Promise.withResolvers<readonly string[]>();
  const request = Promise.withResolvers<Record<string, unknown>>();
  const confirmed = Promise.withResolvers<void>();
  const daemon = scriptedDaemon((frame, send) => {
    if (frame.type === FrameType.HELLO) {
      hello.resolve(frame.payload.features);
      void send({ type: FrameType.WELCOME, flags: 0, stream_id: 0, payload: welcomePayload(pc.features.filter((f) => frame.payload.features.includes(f))) });
    }
    if (frame.type === FrameType.PAIR_REQUEST) {
      request.resolve(frame.payload as unknown as Record<string, unknown>);
      void send({ type: FrameType.PAIR_CHALLENGE, flags: 0, stream_id: 0, payload: { nonce: base64url(new Uint8Array(32).fill(7)), ...(pc.list === undefined ? {} : { list: pc.list }) } });
    }
    if (frame.type === FrameType.PAIR_CONFIRM) {
      confirmed.resolve();
      if (pc.answers !== false) void send({ type: FrameType.AUTH_OK, flags: 0, stream_id: 0, payload: { session_id: "ab".repeat(16), device_id: "cd".repeat(8), role: "drive", ...(pc.place === undefined ? {} : { list: pc.place }) } });
    }
  });
  return {
    ...daemon,
    open: (options: Partial<Parameters<typeof openRelayChannel>[1]>) => daemon.open({ intent: "account", compare: async () => {}, ...options }),
    hello: bounded(hello.promise), request: bounded(request.promise), confirmed: confirmed.promise,
  };
}

function connectReal(f: ReturnType<typeof relayFixture>, keys: ReturnType<typeof generateKeyPair>, offer: RelayOffer, store: MemoryDeviceStore, compare?: (digits: string) => Promise<void>, relays?: readonly string[]) {
  let session: RelaySession | undefined;
  const daemon: Transport = { onmessage: null, onclose: null, onerror: null, send: (d) => socket.deliver(d), close: (c, r) => { setImmediate(() => socket.close(c, r)); } };
  const socket = new FakeSocket(daemon);
  const early: (string | ArrayBuffer)[] = [];
  void openDaemonSecureChannel(daemon, { daemonKeyPair: keys, events: { onmessage: (d) => { if (session) session.receive(d); else early.push(d); } } }).then((ch) => {
    session = new RelaySession({ channel: ch, services: f.app.context.services, port: f.app.port, serverId: offer.server_id, serverVersion: "0.4.20", minSupportedClient: "0.4.20", routingOverhead: 0, maxWireMessageBytes: 64 * 1024, ...(relays ? { relayHints: () => relays } : {}) });
    for (const d of early.splice(0)) session.receive(d);
  }, () => {});
  const opening = openRelayChannel(offer, { store, ...(compare ? { compare } : {}), socket: () => { queueMicrotask(() => assign(socket, "ab".repeat(16))); return socket; } });
  void opening.catch(() => {});
  return opening;
}

function realPc(openApprovals = false) {
  const f = relayFixture();
  cleanups.push(() => f.close());
  if (openApprovals) f.app.context.services.relay.approvals.openWindow();
  const keys = generateKeyPair();
  const store = new MemoryDeviceStore();
  return { f, keys, store, offer: makeOffer(keys), devices: f.app.context.services.devices };
}

async function comparing(compare: (digits: string) => Promise<void>) {
  const { f, keys, store, offer } = realPc(true);
  const waiting = Promise.withResolvers<RelayPairingRequest>();
  const cleared = Promise.withResolvers<void>();
  let seen = false;
  cleanups.push(f.app.context.services.relay.approvals.subscribe((list) => { if (list[0]) { seen = true; waiting.resolve(list[0]); } else if (seen) cleared.resolve(); }));
  return { f, store, offer, opening: connectReal(f, keys, offer, store, compare), waiting: bounded(waiting.promise), cleared: bounded(cleared.promise) };
}

it.each([false, true])("sends only HELLO and %s until AUTH_OK through real Noise and mux", async (pairing) => {
  const step = pairing ? "PAIR" : "AUTH";
  const f = await fixture(pairing);
  await f.authSeen.promise;
  expect(f.trace).toEqual(["client:HELLO", "server:WELCOME", `client:${step}`]);
  f.allowAuth.resolve();
  const channel = await f.opening;
  expect([channel.device.device_id, channel.connectionId, channel.mux.limits.max_streams, channel.server])
    .toEqual([(await f.store.get(f.offer.server_id))?.device_id ?? null, "ef".repeat(16), 2, { version: "test", relayProtocol: 1, features: [], minSupportedClient: "0.0.0" }]);
  expect(f.trace.slice(0, 4)).toEqual(["client:HELLO", "server:WELCOME", `client:${step}`, "server:AUTH_OK"]);
  console.log(`ORDER: ${f.trace.slice(0, 4).join(" -> ")}; no other client frame before AUTH_OK`);
  channel.mux.openHttp({ method: "GET", target: "/api/test", headers: [], body: "none" });
  expect(await f.httpSeen.promise).toBe("/api/test");
  channel.close();
});

it.each([false, true])("signs in with %s on a WELCOME the PC sent without waiting for HELLO", async (pairing) => {
  const f = await fixture(pairing, "early-welcome");
  await f.authSeen.promise;
  expect([f.trace.filter((e) => e === "server:WELCOME").length, f.trace.filter((e) => e.startsWith("client:"))]).toEqual([1, ["client:HELLO", `client:${pairing ? "PAIR" : "AUTH"}`]]);
  f.allowAuth.resolve();
  const channel = await f.opening;
  expect(channel.server).toEqual({ version: "test", relayProtocol: 1, features: [], minSupportedClient: "0.0.0" });
  channel.mux.openHttp({ method: "GET", target: "/api/test", headers: [], body: "none" });
  expect(await f.httpSeen.promise).toBe("/api/test");
  channel.close();
});

it("ends an admitted channel whose socket is closing, rather than sending into it", async () => {
  const lost = Promise.withResolvers<Error>();
  const f = await fixture(false, undefined, (e) => lost.resolve(e));
  f.allowAuth.resolve();
  const channel = await f.opening;
  expect(channel.carrierOpen).toBe(true);
  f.socket.closing = true;
  expect(channel.carrierOpen).toBe(false);
  channel.mux.openHttp({ method: "GET", target: "/api/lost", headers: [], body: "none" });
  expect(await bounded(lost.promise, 2000)).toBeInstanceOf(MuxProtocolError);
  expect(f.socket.closed).toBe(true);
});

it("calls a relay that never assigns the connection unreachable, after ASSIGNMENT_MS", async () => {
  jest.useFakeTimers();
  const { socket, outcome } = await openSilent();
  await advance(ASSIGNMENT_MS - 1);
  expect(outcome.get()).toBeNull();
  await advance(1);
  const error = outcome.get()?.error;
  expect(error).toBeInstanceOf(RelayUnreachableError);
  expect(error).toMatchObject({ closeCode: null, silent: true });
  expect([failureOf(error, { code: true, paired: false }), socket.closed]).toEqual(["relay-unreachable", 4000]);
});

it("calls a relay that turned this device away before assigning it (TRY_AGAIN, POLICY) a refusal, and a socket that failed saying nothing unreachable", async () => {
  const failure = async (code: number) => {
    const { socket, outcome } = await openSilent();
    socket.onclose?.(new CloseEvent("close", { code, reason: "too many clients for this server" }));
    await flush();
    return failureOf(outcome.get()?.error, { code: false, paired: true });
  };
  expect([await failure(1013), await failure(1008), await failure(1006), await failure(1011)]).toEqual(["relay-refused", "relay-refused", "relay-unreachable", "relay-unreachable"]);
});

it("tells a probe's PC that never came from a relay that turned this device away before assigning it and from a carrier that failed saying nothing", async () => {
  jest.useFakeTimers();
  const offer = makeOffer();
  const probed = async (act: (s: SilentSocket) => void) => {
    const socket = new SilentSocket();
    const found = probePc(offer, { relay: offer.relay }, () => socket, 8_000);
    act(socket);
    await flush();
    jest.advanceTimersByTime(8_000);
    return (await found).kind;
  };
  const close = (s: SilentSocket, code: number) => s.onclose?.(new CloseEvent("close", { code }));
  expect({
    nobody: await probed(assign),
    pcGone: await probed((s) => { assign(s); close(s, 1012); }),
    busyBefore: await probed((s) => close(s, 1013)),
    policy: await probed((s) => close(s, 1008)),
    dropped: await probed((s) => { assign(s); close(s, 1006); }),
    failed: await probed((s) => { assign(s); s.onerror?.(new Event("error")); }),
    unassigned: await probed((s) => close(s, 1011)),
  }).toEqual({ nobody: "silent", pcGone: "silent", busyBefore: "refused", policy: "refused", dropped: "unreachable", failed: "unreachable", unassigned: "unreachable" });
});

it("calls the PC offline when the relay assigned the connection but nothing answered within PC_ANSWER_MS", async () => {
  jest.useFakeTimers();
  const { socket, outcome } = await openAssigned();
  await advance(ASSIGNMENT_MS);
  expect(outcome.get()).toBeNull();
  await advance(PC_ANSWER_MS - ASSIGNMENT_MS - 1);
  expect(outcome.get()).toBeNull();
  await advance(1);
  const error = outcome.get()?.error;
  expect(error).toBeInstanceOf(RelayPcOfflineError);
  expect(error).toBeInstanceOf(MuxProtocolError);
  expect(error).toMatchObject({ code: "timeout" });
  expect([failureOf(error, { code: false, paired: true }), socket.closed]).toEqual(["pc-offline", 4000]);
});

it("names the relay's refusal of a new device (4403), on a code and on compared digits alike, and tries no further", async () => {
  const closeAfterAssign = async (code: number, offerExtra: Partial<RelayOffer> = { code: "ABCD-EFGH" }, store?: MemoryDeviceStore) => {
    const { socket, outcome } = await openAssigned(offerExtra, store ? { store } : {});
    socket.onclose?.(new CloseEvent("close", { code, reason: code === RELAY_NEW_SESSIONS_CLOSE ? RELAY_NEW_SESSIONS_REFUSED : "" }));
    await flush();
    return outcome.get()?.error;
  };
  const refused = await closeAfterAssign(RELAY_NEW_SESSIONS_CLOSE);
  expect(refused).toBeInstanceOf(RelayNewSessionsRefusedError);
  expect([failureOf(refused, { code: true, paired: false }), failureOf(refused, { code: false, paired: false, codeless: true, compared: true }), isFatalRelayError(refused)])
    .toEqual(["new-devices-refused", "new-devices-refused", true]);
  const store = new MemoryDeviceStore();
  const known = makeOffer();
  const paired = await getDevice(known, store);
  await store.update(known.server_id, () => ({ ...paired, device_id: "ab".repeat(8) }));
  const signInErr = await closeAfterAssign(RELAY_NEW_SESSIONS_CLOSE, { server_public_key: known.server_public_key }, store);
  expect(signInErr).not.toBeInstanceOf(RelayNewSessionsRefusedError);
  expect(isFatalRelayError(signInErr)).toBe(false);
  const lost = await closeAfterAssign(1001);
  expect(lost).toBeInstanceOf(MuxProtocolError);
  expect([failureOf(lost, { code: true, paired: false }), isFatalRelayError(lost)]).toEqual(["pc-offline", false]);
});

it("waits for the PC as long as pcAnswerMs says, for a reconnect behind the app", async () => {
  jest.useFakeTimers();
  const { outcome } = await openAssigned({}, { pcAnswerMs: 25_000 });
  await advance(PC_ANSWER_MS);
  expect(outcome.get()).toBeNull();
  await advance(25_000 - PC_ANSWER_MS);
  expect(outcome.get()?.error).toBeInstanceOf(RelayPcOfflineError);
});

it.each([
  ["welcome", "silence", ["client:HELLO"]],
  ["auth", undefined, ["client:HELLO", "server:WELCOME", "client:AUTH"]],
] as const)("calls a PC that stalled in the %s phase unresponsive, not offline", async (phase, attack, expectedTrace) => {
  jest.useFakeTimers();
  const f = await fixture(false, attack);
  const outcome = settled(f.opening);
  if (phase === "welcome") { for (let i = 0; i < 200 && !f.trace.includes("client:HELLO"); i++) await Promise.resolve(); }
  else await f.authSeen.promise;
  expect(f.trace).toEqual([...expectedTrace]);
  await advance(ADMISSION_MS - 1);
  expect(outcome.get()).toBeNull();
  await advance(1);
  const error = outcome.get()?.error;
  expect(error).toBeInstanceOf(RelayAdmissionTimeoutError);
  expect(error).toMatchObject({ phase });
  expect([failureOf(error, { code: false, paired: true }), f.socket.closed]).toEqual(["pc-unresponsive", true]);
  if (phase === "welcome") expect(f.trace.filter((e) => e.startsWith("client:"))).toEqual(["client:HELLO"]);
});

it("keeps no key from a pairing link whose PC never admitted the phone", async () => {
  jest.useFakeTimers();
  const f = await fixture(true, "silence");
  const outcome = settled(f.opening);
  for (let i = 0; i < 200 && !f.trace.includes("client:HELLO"); i++) await Promise.resolve();
  await advance(ADMISSION_MS);
  expect(outcome.get()?.error).toBeInstanceOf(RelayAdmissionTimeoutError);
  expect(await f.store.list()).toEqual([]);
});

it("stops at a PC of another relay protocol before any credential, as an update", async () => {
  const f = await fixture(false, "protocol");
  const error = await rejectReason(f.opening);
  expect(error).toMatchObject({ code: "unsupported_version" });
  expect([failureOf(error, { code: false, paired: true }), f.trace.filter((e) => e.startsWith("client:")), f.socket.closed]).toEqual(["needs-update", ["client:HELLO"], true]);
});

it("G5: does not send account AUTH when WELCOME selects no account-open feature", async () => {
  const old = await fixture(false, undefined, undefined, {}, { accountOpensAll: true });
  old.allowAuth.resolve();
  await expect(old.opening).rejects.toThrow();
  expect(old.trace).toEqual(["client:HELLO", "server:WELCOME"]);
});

it("T34, G5: offers the account-opens-all mux feature in HELLO only when asked, so only a flag-on app hears an account refusal", async () => {
  const plain = await fixture(false);
  await finishFixture(plain);
  expect(plain.offered).not.toContain(ACCOUNT_OPENS_ALL_FEATURE);
  const asking = await fixture(false, undefined, undefined, { features: [ACCOUNT_OPENS_ALL_FEATURE] }, { accountOpensAll: true });
  await finishFixture(asking);
  expect(asking.offered).toContain(ACCOUNT_OPENS_ALL_FEATURE);
});

it("offers the account-list feature on every sign-in that is no pairing, so a pinned PC can say which key it wants", async () => {
  const plain = await fixture(false);
  await finishFixture(plain);
  expect([plain.offered.includes(ACCOUNT_LIST_FEATURE), plain.offered.includes(ACCOUNT_OPENS_ALL_FEATURE)]).toEqual([true, false]);
  const pairing = await fixture(true);
  await finishFixture(pairing);
  expect(pairing.offered).not.toContain(ACCOUNT_LIST_FEATURE);
});

it("signs in with the list key only to a PC whose final WELCOME says that it follows a list, and offers the account open beside it", async () => {
  const pinned = await fixture(false, undefined, undefined, { provisional: true, features: [ACCOUNT_LIST_FEATURE] }, { accountListKey: true });
  await finishFixture(pinned);
  expect(pinned.offered).toEqual(expect.arrayContaining([ACCOUNT_LIST_FEATURE, ACCOUNT_OPENS_ALL_FEATURE]));
  const plain = await fixture(false, undefined, undefined, {}, { accountListKey: true });
  plain.allowAuth.resolve();
  await expect(plain.opening).rejects.toBeInstanceOf(AccountListUnsupportedError);
  expect(plain.trace).toEqual(["client:HELLO", "server:WELCOME"]);
});

it("T34: an account open after a provisional WELCOME acknowledges every PC setup frame", async () => {
  const f = await fixture(false, undefined, undefined, { provisional: true, features: [ACCOUNT_OPENS_ALL_FEATURE] }, { accountOpensAll: true });
  await (await finishFixture(f)).mux.flush();
  const { acknowledged, submitted } = await bounded(f.receiptSeen.promise);
  expect([submitted, acknowledged]).toEqual([3n, submitted]);
});

it("offers the account feature in HELLO and keeps what the PC selected, so an older PC can be told apart", async () => {
  expect((await finishFixture(await fixture(false, "account"))).server.features).toEqual(["account"]);
});

it.each(["welcome", "nonce", "ping", "auth-ok", "features", "assigned", "receipt"] as const)("refuses malformed or unexpected %s without sending credentials", async (attack) => {
  const f = await fixture(false, attack);
  await expect(f.opening).rejects.toBeInstanceOf(MuxProtocolError);
  expect([f.socket.closed, f.trace.filter((e) => e.startsWith("client:"))]).toEqual([true, attack === "assigned" ? [] : ["client:HELLO"]]);
});

it.each([false, true])("offers relay hints and saves the regional relay the PC names (pairing=%s)", async (pairing) => {
  const f = await fixture(pairing, undefined, undefined, { relay: GLOBAL_RELAY, hints: [REGIONAL, GLOBAL_RELAY] });
  f.allowAuth.resolve();
  const channel = await f.opening;
  expect([f.offered.includes("relay-hints"), (await f.store.get(f.offer.server_id))?.relay, channel.device.relay]).toEqual([true, REGIONAL, REGIONAL]);
  channel.close();
});

it.each([
  ["self-hosted relay", "wss://relay.example", [REGIONAL, GLOBAL_RELAY], "wss://relay.example"],
  ["Ovis relay when PC names non-Ovis relay", GLOBAL_RELAY, ["wss://relay.attacker.example", GLOBAL_RELAY], GLOBAL_RELAY],
] as const)("keeps %s whatever relays the PC names", async (_label, relay, hints, expected) => {
  const f = await fixture(false, undefined, undefined, { relay, hints });
  f.allowAuth.resolve();
  const channel = await f.opening;
  expect((await f.store.get(f.offer.server_id))?.relay).toBe(expected);
  channel.close();
});

it("pairs again with a new code a phone that already holds a key for the PC", async () => {
  const { f, keys, store, offer, devices } = realPc();
  const first = await bounded(connectReal(f, keys, { ...offer, code: devices.startPairing().code }, store));
  first.close();
  const second = await bounded(connectReal(f, keys, { ...offer, code: devices.startPairing().code }, store));
  cleanups.push(() => second.close());
  expect(second.device.device_id).not.toBe(first.device.device_id);
  expect((await store.get(offer.server_id))?.device_id).toBe(second.device.device_id);
});

it("pairs a new device without a code once both screens show the same digits and the PC approves it", async () => {
  const [shown, matched] = [Promise.withResolvers<string>(), Promise.withResolvers<void>()];
  const { f, store, offer, opening, waiting } = await comparing((digits) => { shown.resolve(digits); return matched.promise; });
  const request = await waiting;
  expect([await bounded(shown.promise), f.app.context.services.relay.approvals.decide(request.id, true)]).toEqual([request.digits, true]);
  matched.resolve();
  const channel = await bounded(opening);
  cleanups.push(() => channel.close());
  const saved = await store.get(offer.server_id);
  expect([saved?.device_id, f.app.context.services.devices.list(null).find((d) => d.id === saved?.device_id)?.via_relay]).toEqual([channel.device.device_id, true]);
});

it("saves no key when the PC declines, and lands on the not-approved screen", async () => {
  const { f, store, offer, opening, waiting, cleared } = await comparing(() => new Promise(() => {}));
  expect(f.app.context.services.relay.approvals.decide((await waiting).id, false)).toBe(true);
  const error = await bounded(rejectReason(opening));
  expect(error).toBeInstanceOf(MuxProtocolError);
  expect([failureOf(error, { code: false, paired: false, compared: true }), await store.get(offer.server_id)]).toEqual(["pair-declined", undefined]);
  await cleared;
});

it("tells the comparison which PC approves it on its own screen, any PC it cannot name being a PC", async () => {
  for (const [sent, told] of [["mac", "mac"], ["windows", "windows"], ["linux", "linux"], ["toaster", "pc"], [undefined, undefined]] as const) {
    const shown = Promise.withResolvers<unknown>();
    const daemon = scriptedDaemon((frame, send) => {
      if (frame.type === FrameType.HELLO) void send({ type: FrameType.WELCOME, flags: 0, stream_id: 0, payload: welcomePayload(["pair-sas"]) });
      if (frame.type === FrameType.PAIR_REQUEST) void send({ type: FrameType.PAIR_CHALLENGE, flags: 0, stream_id: 0, payload: { nonce: base64url(new Uint8Array(32).fill(7)) } }, sent === undefined ? {} : { approve_on: sent });
    });
    void daemon.open({ compare: (_digits, approveOn) => { shown.resolve(approveOn); return new Promise(() => {}); } });
    expect(await bounded(shown.promise)).toBe(told);
    daemon.socket.close();
  }
});

describe("a new device that joins through a PC pinned to its account's list", () => {
  const LIST = "5c".repeat(32);
  const OTHER = "6d".repeat(32);
  const card = async () => {
    const store = memoryAccountStore();
    const keys = await deviceListKeys(store);
    return { key: await store.key(), listCard: { list: LIST, enc: keys.enc.key, card: (await deviceCard(keys, LIST)).card } };
  };

  it("offers to bring its card only when it holds one, sends it only to a PC that took the offer, and is handed its place with no pairing saved", async () => {
    const { key, listCard } = await card();
    const place = { id: LIST, seq: 4, hash: "ab".repeat(32) };
    const pinned = scriptedJoin({ features: ["pair-sas", ACCOUNT_LIST_ALLOW], list: LIST, place });
    const channel = await bounded(pinned.open({ accountKey: key, listCard }));
    cleanups.push(() => channel.close());
    expect(await pinned.hello).toContain(ACCOUNT_LIST_ALLOW);
    expect(await pinned.request).toMatchObject({ public_key: key.public_spki, list_enc: listCard.enc, list_card: listCard.card });
    expect([channel.listPlace, await pinned.store.get(pinned.offer.server_id)]).toEqual([place, undefined]);
  });

  it("sends no card to a PC that did not take the offer, and pairs there as before", async () => {
    const { key, listCard } = await card();
    const plain = scriptedJoin({ features: ["pair-sas"] });
    const channel = await bounded(plain.open({ accountKey: key, listCard }));
    cleanups.push(() => channel.close());
    const request = await plain.request;
    expect(["list_enc" in request, "list_card" in request, channel.listPlace, (await plain.store.get(plain.offer.server_id))?.device_id]).toEqual([false, false, undefined, "cd".repeat(8)]);
  });

  it("offers nothing of a list where it holds no card, or asks for that PC only", async () => {
    const { key, listCard } = await card();
    for (const opts of [{ accountKey: key }, { accountKey: key, listCard, intent: "pc" as const }]) {
      const joined = scriptedJoin({ features: ["pair-sas", ACCOUNT_LIST_ALLOW], list: LIST });
      void joined.open(opts);
      expect(await joined.hello).not.toContain(ACCOUNT_LIST_ALLOW);
    }
  });

  it("stops before it shows any digits where the PC follows another list than the one its card names", async () => {
    const { key, listCard } = await card();
    const other = scriptedJoin({ features: ["pair-sas", ACCOUNT_LIST_ALLOW], list: OTHER });
    let shown = false;
    const error = await bounded(rejectReason(other.open({ accountKey: key, listCard, compare: async () => { shown = true; } })));
    expect(error).toBeInstanceOf(ListMismatchError);
    expect([shown, await other.store.get(other.offer.server_id)]).toEqual([false, undefined]);
  });

  it("takes no place from a PC that did not take the offer, and none that names another list than its card's", async () => {
    const { key, listCard } = await card();
    const unasked = scriptedJoin({ features: ["pair-sas"], place: { id: LIST, seq: 4, hash: "ab".repeat(32) } });
    const paired = await bounded(unasked.open({ accountKey: key, listCard }));
    cleanups.push(() => paired.close());
    expect(paired.listPlace).toBeUndefined();
    const lying = scriptedJoin({ features: ["pair-sas", ACCOUNT_LIST_ALLOW], list: LIST, place: { id: OTHER, seq: 4, hash: "ab".repeat(32) } });
    expect(await bounded(rejectReason(lying.open({ accountKey: key, listCard })))).toBeInstanceOf(ListMismatchError);
    expect(await lying.store.get(lying.offer.server_id)).toBeUndefined();
  });

  it("tells the comparison that a join the PC took the card for is one into the list, which only the person's own press confirms; any other join is told nothing new", async () => {
    const { key, listCard } = await card();
    const told: unknown[][] = [];
    for (const cfg of [{ features: ["pair-sas", ACCOUNT_LIST_ALLOW], list: LIST, place: { id: LIST, seq: 4, hash: "ab".repeat(32) } }, { features: ["pair-sas"] }]) {
      const ch = await bounded(scriptedJoin(cfg).open({ accountKey: key, listCard, compare: async (...args) => { told.push(args); } }));
      cleanups.push(() => ch.close());
    }
    expect(told).toEqual([[expect.any(String), undefined, true], [expect.any(String), undefined, undefined]]);
  });

  it("is refused, with nothing saved, by a PC that took its card and lets it in naming no place in the list", async () => {
    const { key, listCard } = await card();
    const placeless = scriptedJoin({ features: ["pair-sas", ACCOUNT_LIST_ALLOW], list: LIST });
    const error = await bounded(rejectReason(placeless.open({ accountKey: key, listCard })));
    expect(error instanceof MuxProtocolError && [error.code, error.message]).toEqual(["auth_failed", "list_refused"]);
    expect([failureOf(error, { code: false, paired: false, codeless: true, compared: true }), await placeless.store.get(placeless.offer.server_id)]).toEqual(["list-refused", undefined]);
  });

  it("waits for the PC's entry as long as the PC may take for it after the comparison, where a join without a card ends at the comparison's own time", async () => {
    jest.useFakeTimers();
    const { key, listCard } = await card();
    const outcomes: { carded: boolean; error: unknown }[] = [];
    const waits = scriptedJoin({ features: ["pair-sas", ACCOUNT_LIST_ALLOW], list: LIST, answers: false });
    const plain = scriptedJoin({ features: ["pair-sas"], answers: false });
    void waits.open({ accountKey: key, listCard }).then(() => null, (error: unknown) => { outcomes.push({ carded: true, error }); });
    void plain.open({ accountKey: key, listCard }).then(() => null, (error: unknown) => { outcomes.push({ carded: false, error }); });
    await Promise.all([waits.confirmed, plain.confirmed]);
    await advance(PAIR_APPROVAL_MS + 5_000, 50);
    expect(outcomes.map((e) => [e.carded, e.error instanceof RelayAdmissionTimeoutError])).toEqual([[false, true]]);
    await advance(LIST_ALLOW_MS - 1, 50);
    expect(outcomes).toHaveLength(1);
    await advance(1, 50);
    expect(outcomes.map((e) => [e.carded, e.error instanceof RelayAdmissionTimeoutError])).toEqual([[false, true], [true, true]]);
  });

  it("keeps its relay socket from going idle for the whole wait with the relay's own keepalive, which no PC sees; a join without a card sends none", async () => {
    jest.useFakeTimers();
    let elapsed = 0;
    const { key, listCard } = await card();
    const outcomes: boolean[] = [];
    const waits = scriptedJoin({ features: ["pair-sas", ACCOUNT_LIST_ALLOW], list: LIST, answers: false });
    const plain = scriptedJoin({ features: ["pair-sas"], answers: false });
    for (const each of [waits, plain]) each.socket.clock = () => elapsed;
    void waits.open({ accountKey: key, listCard }).then(() => null, () => { outcomes.push(true); });
    void plain.open({ accountKey: key, listCard }).then(() => null, () => { outcomes.push(false); });
    await Promise.all([waits.confirmed, plain.confirmed]);
    while (outcomes.length < 2) { elapsed += 5_000; await advance(5_000, 50); }
    expect(outcomes).toEqual([false, true]);
    expect(elapsed).toBeGreaterThan(IDLE_MS);
    const gaps = [...waits.socket.sentAt, elapsed].map((at, i, all) => (i === 0 ? 0 : at - all[i - 1]!));
    expect([Math.max(...gaps) < IDLE_MS, waits.socket.pings > 0, plain.socket.pings]).toEqual([true, true, 0]);
  });
});

it("does not take AUTH_OK from a PC before this phone said the digits match", async () => {
  const daemon = scriptedDaemon((frame, send) => {
    if (frame.type === FrameType.HELLO) void send({ type: FrameType.WELCOME, flags: 0, stream_id: 0, payload: welcomePayload(["pair-sas"]) });
    if (frame.type === FrameType.PAIR_REQUEST) void send({ type: FrameType.PAIR_CHALLENGE, flags: 0, stream_id: 0, payload: { nonce: base64url(new Uint8Array(32).fill(7)) } });
    if (frame.type === FrameType.PAIR_REVEAL) void send({ type: FrameType.AUTH_OK, flags: 0, stream_id: 0, payload: { session_id: "ab".repeat(16), device_id: "cd".repeat(8), role: "drive" } });
  });
  const shown = Promise.withResolvers<void>();
  const error = await bounded(rejectReason(daemon.open({ compare: () => { shown.resolve(); return new Promise(() => {}); } })));
  await bounded(shown.promise);
  expect(error).toBeInstanceOf(MuxProtocolError);
  expect([(error as MuxProtocolError).code, await daemon.store.get(daemon.offer.server_id)]).toEqual(["protocol_error", undefined]);
});

it("a phone the PC removed is refused at sign-in from a link without a code, and pairs by digits once its old key is gone", async () => {
  const { f, keys, store, offer, devices } = realPc(true);
  const first = await bounded(connectReal(f, keys, { ...offer, code: devices.startPairing().code }, store));
  first.close();
  devices.revoke(first.device.device_id!);
  const shown = Promise.withResolvers<string>();
  const compare = (digits: string) => { shown.resolve(digits); return Promise.resolve(); };
  const refused = await bounded(rejectReason(connectReal(f, keys, offer, store, compare)));
  expect(pairsAgainWithoutKey(refused, { code: false, paired: false, codeless: true })).toBe(true);
  await store.remove(offer.server_id);
  const waiting = Promise.withResolvers<RelayPairingRequest>();
  cleanups.push(f.app.context.services.relay.approvals.subscribe((list) => { if (list[0]) waiting.resolve(list[0]); }));
  const again = connectReal(f, keys, offer, store, compare);
  const request = await bounded(waiting.promise);
  expect(await bounded(shown.promise)).toBe(request.digits);
  f.app.context.services.relay.approvals.decide(request.id, true);
  const channel = await bounded(again);
  cleanups.push(() => channel.close());
  expect((await store.get(offer.server_id))?.device_id).toBe(channel.device.device_id);
});

it("saves the regional relay a real PC names after its provisional WELCOME", async () => {
  const { f, keys, store, offer, devices } = realPc();
  const channel = await bounded(connectReal(f, keys, { ...offer, relay: GLOBAL_RELAY, code: devices.startPairing().code }, store, undefined, [REGIONAL, GLOBAL_RELAY]));
  cleanups.push(() => channel.close());
  expect((await store.get(offer.server_id))?.relay).toBe(REGIONAL);
});

it("T34, T40: a sign-in through the account row's store completes, and the row keeps its key and id", async () => {
  const f = await fixture(false, undefined, undefined, { hints: ["wss://relay2.example"], wrap: (_store, device) => withAccountDevice(new MemoryDeviceStore(), device) });
  await f.authSeen.promise;
  f.allowAuth.resolve();
  expect(await f.opening).toBeDefined();
});

it.each([true, false])("T71, P11: only KEY_PENDING (%s) shows the fingerprint computed by the device", async (pending) => {
  const shown: string[] = [];
  const f = await fixture(true, "key-proof", undefined, { omitKeyPending: !pending }, { keyProof: (fp) => { shown.push(fp); } });
  const signature = await f.keyProof.proved.promise;
  await f.authSeen.promise;
  f.allowAuth.resolve();
  await f.opening;
  expect(f.offered).toContain("key-proof-1");
  const key = (await f.store.get(f.offer.server_id))!.public_spki;
  expect([await verifyPairProof(f.offer.server_id, f.keyProof.challenge, key, signature), shown]).toEqual([true, pending ? [await pairFingerprint(f.offer.server_id, f.keyProof.challenge, key)] : []]);
});

it("T71: approval just before the PC's pending-key deadline completes pairing", async () => {
  jest.useFakeTimers();
  const waiting = Promise.withResolvers<string>();
  const f = await fixture(true, "key-proof", undefined, {}, { keyProof: waiting.resolve });
  const outcome = f.opening.then((ch) => { ch.close(); return "paired"; }, (e: unknown) => e);
  await waiting.promise;
  await f.authSeen.promise;
  jest.advanceTimersByTime(PENDING_MS - 1);
  f.allowAuth.resolve();
  expect(await outcome).toBe("paired");
});

it("G5: without asking for key proof, HELLO does not offer it", async () => {
  const f = await fixture(true);
  await f.authSeen.promise;
  expect(f.offered).not.toContain("key-proof-1");
  f.allowAuth.resolve();
  await f.opening;
});

it("T72: a second challenge in the same pairing is never signed, and the attempt ends", async () => {
  const f = await fixture(true, "key-proof-twice", undefined, {}, { keyProof: () => {} });
  await f.keyProof.proved.promise;
  expect([await rejectReason(f.opening), f.keyProof.proofs]).toEqual([expect.objectContaining({ code: "protocol_error" }), 1]);
});

it("stops waiting for the device store once the attempt is aborted, before any socket opens", async () => {
  const controller = new AbortController();
  const store: RelayDeviceStore = { get: () => new Promise<never>(() => {}), update: async (_id, change) => change(undefined), list: async () => [], remove: async () => {} };
  let sockets = 0;
  const opening = openRelayChannel({ v: 1, server_id: "a".repeat(32), server_public_key: "key", code: "123456", relay: "wss://relay.example" },
    { store, signal: controller.signal, socket: () => { sockets++; throw new Error("No socket before the device is read"); } });
  controller.abort();
  expect([await bounded(rejectReason(opening), 2_000), sockets]).toEqual([expect.objectContaining({ name: "AbortError" }), 0]);
});
