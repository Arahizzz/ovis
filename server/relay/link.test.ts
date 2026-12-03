import { afterEach, expect, it } from "bun:test";
import { loadRelayIdentity } from "./identity.ts";
import { RelayLink } from "./link.ts";
import type { RelayLinkOptions } from "./link.ts";
import { bounded, deferred, relayFixture, relayPhone, TestClock } from "./test-helpers.ts";
import { serverChallenge, SERVER_PROOF_CLOSE, SERVER_PROOF_REQUIRED } from "../../shared/relay-server-proof.ts";
import { importPublicKey } from "../../shared/relay-e2ee.ts";
import type { Transport } from "../../shared/relay-e2ee.ts";
import { signRelayPass } from "../../shared/relay-pass.ts";

const fixtures: ReturnType<typeof relayFixture>[] = [];
const stops: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const fixture of fixtures.splice(0)) fixture.close();
});

const challengeFrame = (identity: ReturnType<typeof loadRelayIdentity>, role: "control" | "warm" | "data", connection_id: string | null) =>
  serverChallenge(importPublicKey(identity.public_key), { server_id: identity.server_id, role, connection_id }).frame;

function startRelay<T = undefined>(
  ws: {
    upgrade?: (request: Request) => T;
    open: (socket: Bun.ServerWebSocket<T>, identity: ReturnType<typeof loadRelayIdentity>) => void;
    message?: (socket: Bun.ServerWebSocket<T>, message: string | Buffer<ArrayBuffer>) => void;
  },
  linkOpts: Partial<RelayLinkOptions> = {},
) {
  const fixture = relayFixture();
  fixtures.push(fixture);
  const identity = loadRelayIdentity(fixture.stateDir);
  const clock = new TestClock();
  const server = Bun.serve<T>({
    hostname: "127.0.0.1", port: 0,
    fetch(request, srv) {
      const ok = (srv as unknown as { upgrade(req: Request, opts?: { data: T }): boolean }).upgrade(request, ws.upgrade ? { data: ws.upgrade(request) } : undefined);
      return ok ? undefined : new Response(null, { status: 400 });
    },
    websocket: { open(socket) { ws.open(socket, identity); }, message(socket, message) { ws.message?.(socket, message); } },
  });
  const link = new RelayLink({
    relay: `ws://127.0.0.1:${server.port}`, identity, services: fixture.app.context.services, port: fixture.app.port,
    clock, random: () => 0.5, onState: () => {}, ...linkOpts,
  });
  stops.push(() => link.stop(), () => server.stop(true));
  return { fixture, identity, clock, server, link };
}

it.each([
  { reason: "server proof timed out", code: SERVER_PROOF_CLOSE, permanent: false },
  { reason: "invalid or expired server proof", code: SERVER_PROOF_CLOSE, permanent: false },
  { reason: SERVER_PROOF_REQUIRED, code: SERVER_PROOF_CLOSE, permanent: false },
  { reason: "too many server proofs pending", code: 1013, permanent: false },
  { reason: "server key does not match server_id", code: SERVER_PROOF_CLOSE, permanent: true },
  { reason: "invalid server key", code: SERVER_PROOF_CLOSE, permanent: true },
  { reason: "protocol order", code: 4000, permanent: false },
])("handles control socket refusal: $reason", async (refusal) => {
  const failed = deferred<{ error: string; code: string | undefined }>();
  const states: string[] = [];
  let attempts = 0;
  const { link, clock } = startRelay({
    open(socket) {
      if (refusal.code === 4000) socket.send('{"type":"sync","connection_ids":[]}');
      else socket.close(refusal.code, refusal.reason);
    },
  }, {
    connect: (url) => { attempts++; return new WebSocket(url); },
    onState: (phase, error, code) => { states.push(phase); if (phase === "error" && error) failed.resolve({ error, code }); },
  });
  link.start();
  const { error, code } = await bounded(failed.promise);
  expect(code).toBe(refusal.permanent ? "server_key_refused" : "relay_unreachable");
  if (refusal.permanent) {
    expect(error).toContain(String(SERVER_PROOF_CLOSE));
    clock.advance(60_000);
    expect([attempts, clock.tasks.size]).toEqual([1, 0]);
  } else {
    clock.advance(999);
    expect(attempts).toBe(1);
    clock.advance(1);
    expect([attempts, states.at(-1)]).toEqual([2, "connecting"]);
  }
});

it("reconnects linearly from one to thirty seconds with twenty percent jitter and cancels on stop", async () => {
  const fixture = relayFixture();
  fixtures.push(fixture);
  const clock = new TestClock();
  const attempts: number[] = [];
  let random = 0;
  const link = new RelayLink({
    relay: "wss://relay.example", identity: loadRelayIdentity(fixture.stateDir),
    services: fixture.app.context.services, port: fixture.app.port, clock, random: () => random,
    connect: () => { attempts.push(clock.now()); throw new Error("Network unavailable"); },
    onState: () => {},
  });
  link.start();
  expect(attempts).toEqual([0]);
  for (let attempt = 1; attempt <= 35; attempt++) {
    const delay = Math.min(attempt, 30) * 1000 * (random === 0 ? 0.8 : 1.2);
    clock.advance(delay - 1);
    expect(attempts).toHaveLength(attempt);
    random = random === 0 ? 1 : 0;
    clock.advance(1);
    expect(attempts).toHaveLength(attempt + 1);
  }
  await link.stop();
  clock.advance(60_000);
  expect([attempts.length, clock.tasks.size]).toEqual([36, 0]);
});

it.each([false, true])("opens a warm socket only when sync advertises it (warm=%s)", async (warm) => {
  const online = deferred<void>(), urls: string[] = [];
  const { link } = startRelay({
    open(socket, identity) { socket.send(challengeFrame(identity, "control", null)); },
    message(socket) { socket.send(JSON.stringify({ type: "sync", connection_ids: [], ...(warm ? { warm: "ab".repeat(16) } : {}) })); },
  }, {
    connect: (url) => { urls.push(url); return new WebSocket(url); },
    onState: (phase) => { if (phase === "online") online.resolve(); },
  });
  link.start();
  await bounded(online.promise);
  expect(urls.map((url) => new URL(url).searchParams.get("warm"))).toEqual(warm ? [null, "ab".repeat(16)] : [null]);
});

it("retries warm socket after throw, replaces unresponsive warm socket, and reconnects after oversized control message", async () => {
  // 1. Retries warm socket after throw
  const online = deferred<void>(), attempts: (string | null)[] = [];
  const r1 = startRelay({
    open(socket, identity) { socket.send(challengeFrame(identity, "control", null)); },
    message(socket) { socket.send(JSON.stringify({ type: "sync", connection_ids: [], warm: "ab".repeat(16) })); },
  }, {
    onState: (phase) => { if (phase === "online") online.resolve(); },
    connect: (url) => {
      const w = new URL(url).searchParams.get("warm");
      attempts.push(w);
      if (w && attempts.filter(Boolean).length === 1) throw new Error("Network unavailable");
      return new WebSocket(url);
    },
  });
  r1.link.start();
  await bounded(online.promise);
  expect(attempts).toEqual([null, "ab".repeat(16)]);
  r1.clock.advance(999);
  expect(attempts).toHaveLength(2);
  r1.clock.advance(1);
  expect(attempts).toEqual([null, "ab".repeat(16), "ab".repeat(16)]);

  // 2. Replaces unresponsive warm socket without waiting for close
  const generation = "ab".repeat(16);
  const opened: { url: URL; socket: WebSocket }[] = [];
  const warmOpened = [deferred<void>(), deferred<void>()];
  let pong = deferred<void>();
  const r2 = startRelay<{ warm: boolean }>({
    upgrade: (req) => ({ warm: new URL(req.url).searchParams.has("warm") }),
    open(socket, identity) { socket.send(challengeFrame(identity, socket.data.warm ? "warm" : "control", socket.data.warm ? generation : null)); },
    message(socket, message) {
      if (socket.data.warm) return;
      if (message === '{"type":"ping"}') socket.send('{"type":"pong"}');
      else socket.send(JSON.stringify({ type: "sync", connection_ids: [], warm: generation }));
    },
  }, {
    connect: (address) => {
      const url = new URL(address), socket = new WebSocket(address);
      opened.push({ url, socket });
      const warm = opened.filter((e) => e.url.searchParams.has("warm")).length;
      if (url.searchParams.has("warm")) {
        const send = socket.send.bind(socket);
        socket.send = (data) => { send(data); if (typeof data === "string" && data.includes('"server_proof"')) warmOpened[warm - 1]?.resolve(); };
      } else socket.addEventListener("message", (event) => { if (event.data === '{"type":"pong"}') pong.resolve(); });
      return socket;
    },
  });
  r2.link.start();
  await bounded(warmOpened[0]!.promise);
  for (let step = 0; step < 2; step++) { pong = deferred<void>(); r2.clock.advance(10_000); await bounded(pong.promise); }
  r2.clock.advance(10_000);
  expect(opened.filter((e) => e.url.searchParams.has("warm"))).toHaveLength(1);
  r2.clock.advance(1000);
  await bounded(warmOpened[1]!.promise);
  expect(opened.map((e) => e.url.searchParams.get("warm"))).toEqual([null, generation, generation]);

  // 3. Drops and reconnects control socket after oversized message
  const lost = deferred<string>();
  let ctrlAttempts = 0;
  const r3 = startRelay({
    open(socket, identity) { socket.send(challengeFrame(identity, "control", null)); },
    message(socket) { socket.send(JSON.stringify({ type: "pong", padding: "x".repeat(8192) })); },
  }, {
    connect: (url) => { ctrlAttempts++; return new WebSocket(url); },
    onState: (phase, error) => { if (phase === "error" && error) lost.resolve(error); },
  });
  r3.link.start();
  expect(await bounded(lost.promise)).toContain("reconnecting");
  r3.clock.advance(1000);
  expect(ctrlAttempts).toBe(2);
});

async function passFor(serverId: string, newSessions: boolean): Promise<string> {
  const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
  return signRelayPass(keys.privateKey, "0badc0de", serverId, Math.floor(Date.now() / 1000), undefined, { newSessions });
}

async function limitedLink(notice: Record<string, unknown> | null, options: Partial<Pick<RelayLinkOptions, "pass" | "honoredPass" | "now">> = {}) {
  const connectionId = "cd".repeat(16);
  const sockets: { control: WebSocket[]; data: WebSocket[] } = { control: [], data: [] };
  const sentOnControl: string[] = [];
  let pong = deferred<void>();
  const dataProven = deferred<void>(), lost = deferred<void>(), closing = deferred<void>();
  type Peer = { role: "control" | "data"; proven: boolean };
  let relayControl: Bun.ServerWebSocket<Peer> | undefined, relayData: Bun.ServerWebSocket<Peer> | undefined;
  const transport: Transport = { onmessage: null, onclose: null, onerror: null, send: (data) => { relayData?.send(data); }, close: () => {} };
  const { fixture, identity, clock, link } = startRelay<Peer>({
    upgrade: (req) => ({ role: new URL(req.url).searchParams.has("connection_id") ? "data" : "control", proven: false }),
    open(socket, id) {
      if (socket.data.role === "data") relayData = socket; else relayControl = socket;
      socket.send(challengeFrame(id, socket.data.role, socket.data.role === "data" ? connectionId : null));
    },
    message(socket, message) {
      if (!socket.data.proven) {
        socket.data.proven = true;
        if (socket.data.role === "data") dataProven.resolve();
        else socket.send(JSON.stringify({ type: "sync", connection_ids: [connectionId], ...(notice === null ? {} : { relay_pass: notice }) }));
        return;
      }
      if (message === '{"type":"ping"}') { socket.send('{"type":"pong"}'); return; }
      if (socket.data.role !== "data") return;
      transport.onmessage?.(typeof message === "string" ? { data: message, isBinary: false }
        : { data: message.buffer.slice(message.byteOffset, message.byteOffset + message.byteLength) as ArrayBuffer, isBinary: true });
    },
  }, {
    ...options,
    onState: (phase) => { if (phase === "error") lost.resolve(); },
    connect: (address) => {
      const socket = new WebSocket(address);
      if (new URL(address).searchParams.has("connection_id")) { sockets.data.push(socket); return socket; }
      sockets.control.push(socket);
      const send = socket.send.bind(socket);
      socket.send = (data) => {
        if (typeof data === "string" && !data.includes('"server_proof"') && data !== '{"type":"ping"}') sentOnControl.push(data);
        send(data);
      };
      socket.addEventListener("message", (event) => { if (event.data === '{"type":"pong"}') pong.resolve(); });
      return socket;
    },
  });
  const arm = clock.setTimeout.bind(clock);
  clock.setTimeout = (callback, ms) => { if (ms === 2_000) closing.resolve(); return arm(callback, ms); };
  link.start();
  await bounded(dataProven.promise);
  return {
    link, clock, connectionId, sockets, sentOnControl, devices: fixture.app.context.services.devices,
    phone: () => relayPhone(transport, identity.public_key),
    keys: () => crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]),
    closing: () => bounded(closing.promise),
    async loseControl() { relayControl?.close(); await bounded(lost.promise); },
    async tenSeconds() { pong = deferred<void>(); clock.advance(10_000); await bounded(pong.promise); },
    passFor: (newSessions: boolean) => passFor(identity.server_id, newSessions),
  };
}

const NAMED = (connectionId: string) => JSON.stringify({ type: "new_session", connection_id: connectionId });

it("enforces new-session limits, preserves pairing code, and still refuses while control socket is lost", async () => {
  let pass: string | null = null;
  const relay = await limitedLink({ state: "ok", enforce_at: null, mode: "enforce" }, { pass: () => pass });
  pass = await relay.passFor(false);
  const phone = await relay.phone(), code = relay.devices.startPairing().code;
  await phone.pair(code, await relay.keys());
  await relay.closing();
  expect(relay.sentOnControl).toEqual([NAMED(relay.connectionId)]);
  expect(relay.devices.list(null)).toEqual([]);
  relay.clock.advance(1_999);
  expect(relay.sockets.data[0]?.readyState).toBe(WebSocket.OPEN);
  relay.clock.advance(1);
  expect(relay.sockets.data[0]?.readyState).not.toBe(WebSocket.OPEN);
  const later = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  expect(relay.devices.pairRelay(code, "Later", Buffer.from(await crypto.subtle.exportKey("spki", later.publicKey)).toString("base64url"))).not.toBeNull();

  // Control socket lost: nobody named, data socket still closes after 2 s
  let pass2: string | null = null;
  const r2 = await limitedLink({ state: "ok", enforce_at: null, mode: "enforce" }, { pass: () => pass2 });
  pass2 = await r2.passFor(false);
  const phone2 = await r2.phone();
  await r2.loseControl();
  await phone2.pair(r2.devices.startPairing().code, await r2.keys());
  await r2.closing();
  expect([r2.sentOnControl, r2.devices.list(null), r2.sockets.data[0]?.readyState]).toEqual([[], [], WebSocket.OPEN]);
  r2.clock.advance(2_000);
  expect(r2.sockets.data[0]?.readyState).not.toBe(WebSocket.OPEN);
});

const ENFORCE_AT = Date.parse("2030-01-01T00:00:00.000Z");

it.each([
  ["before enforce_at", { state: "ok", enforce_at: new Date(ENFORCE_AT).toISOString() }, { now: () => ENFORCE_AT - 1 }, "pass", false],
  ["past enforce_at", { state: "ok", enforce_at: new Date(ENFORCE_AT).toISOString() }, { now: () => ENFORCE_AT }, "pass", true],
  ["honoredPass still active while pass is null", { state: "ok", enforce_at: null, mode: "enforce" }, {}, "honoredOnly", true],
  ["honoredPass cleared while pass still present", { state: "ok", enforce_at: null, mode: "enforce" }, {}, "clearedHonored", false],
] as const)("relay pass enforcement: %s", async (_label, notice, extra, mode, refused) => {
  let token: string | null = null;
  const opts: Partial<Pick<RelayLinkOptions, "pass" | "honoredPass" | "now">> = {
    ...extra,
    ...(mode === "pass" ? { pass: () => token } : mode === "honoredOnly" ? { pass: () => null, honoredPass: () => token } : { pass: () => token, honoredPass: () => null }),
  };
  const relay = await limitedLink(notice, opts);
  token = await relay.passFor(false);
  const phone = await relay.phone();
  await phone.pair(relay.devices.startPairing().code, await relay.keys());
  if (refused) {
    await relay.closing();
    expect(relay.sentOnControl).toEqual([NAMED(relay.connectionId)]);
    expect(relay.devices.list(null)).toEqual([]);
  } else {
    await bounded(phone.admitted);
    expect(relay.sentOnControl).toEqual([]);
    expect(relay.devices.list(null)).toHaveLength(1);
  }
});

it("sends late control-handshake pass and throttles renewals within the relay's minute", async () => {
  let asked = 0;
  const r1 = await limitedLink(null, { pass: () => (asked++ === 0 ? "pass-1" : "pass-2") });
  expect(r1.sentOnControl).toEqual([JSON.stringify({ type: "relay_pass", pass: "pass-2" })]);

  let pass = "pass-0";
  const r2 = await limitedLink(null, { pass: () => pass });
  const renewals = () => r2.sentOnControl.map((frame) => (JSON.parse(frame) as { pass?: string }).pass);
  for (const next of ["pass-1", "pass-2", "pass-3"]) { pass = next; r2.link.renewPass(pass); }
  expect(renewals()).toEqual(["pass-1"]);
  for (let step = 0; step < 6; step++) await r2.tenSeconds();
  r2.clock.advance(4_999);
  expect(renewals()).toEqual(["pass-1"]);
  r2.clock.advance(1);
  expect(renewals()).toEqual(["pass-1", "pass-3"]);
  for (let step = 0; step < 6; step++) await r2.tenSeconds();
  r2.clock.advance(5_000);
  pass = "pass-4";
  r2.link.renewPass(pass);
  expect(renewals()).toEqual(["pass-1", "pass-3", "pass-4"]);
});
