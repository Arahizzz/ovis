import { afterEach, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement, StrictMode } from "react";
import type { RelaySessionOptions } from "../../../server/relay/session.ts";
import { bounded, deferred, relayConnection, relayDevice, relayFixture, TestClock } from "../../../server/relay/test-helpers.ts";
import { LIMITS_V1, MuxProtocolError } from "../../../shared/relay-mux.ts";
import type { WsStream } from "../../../shared/relay-mux-engine.ts";
import { GLOBAL_RELAY, REGIONAL_RELAYS } from "../../../shared/relay-regions.ts";
import { openPage, type Page } from "../page.fixture.ts";
import { stubGlobals, stubProperties } from "../test-helpers.ts";
import { nativeTransport, setTransport } from "../transport.ts";
import type { WebSocketLike } from "../transport.ts";
import { useResourceUrlState } from "../useResourceUrl.ts";
import type { ResourceUrlState } from "../useResourceUrl.ts";
import { RelayPcOfflineError, RelayUnreachableError } from "./channel.ts";
import type { RelayChannelOptions, RelaySocket } from "./channel.ts";
import type { RelayDevice, RelayDeviceStore } from "./device.ts";
import { RelayResourceTooLargeError } from "./resources.ts";
import { DIRECT_BUDGET_MS, isFatalRelayError, openRelayTransport, RECONNECT_PC_ANSWER_MS, RelayWebSocket, SSE_BUFFER_LIMIT } from "./transport.ts";

const cleanups: (() => void)[] = [];
let browserPage: Page | undefined;
const openBrowserPage = (): Page => (browserPage = openPage());

afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) close();
  await browserPage?.close();
  browserPage = undefined;
  setTransport(nativeTransport);
});

async function fixture(options: Partial<RelaySessionOptions> = {}, { relay = "wss://relay.example", unreachable = 0, features, featuresOf, listPlace, listKey = false }: {
  relay?: string; unreachable?: number; features?: readonly string[];
  listPlace?: { readonly id: string; readonly seq: number; readonly hash: string };
  featuresOf?: () => readonly string[] | undefined; listKey?: boolean;
} = {}) {
  const app = relayFixture();
  cleanups.push(() => app.close());
  const device = await relayDevice(app);
  const clock = new TestClock();
  const connections: Awaited<ReturnType<typeof relayConnection>>[] = [];
  const carriers: { open: boolean }[] = [];
  const callbacks: NonNullable<RelayChannelOptions["onClose"]>[] = [];
  const attempts = {
    count: 0, failures: 0, offline: 0, away: 0, unreachable, refusal: null as Error | null,
    pcAnswerMs: [] as (number | undefined)[], relays: [] as string[], offered: [] as string[],
    hang: 0, stuck: [] as ((error: Error) => void)[], heldAtRelay: false, held: deferred<void>(),
  };
  const fatal: Error[] = [];
  const offer = { v: 1 as const, server_id: "0123456789abcdef0123456789abcdef", server_public_key: "", relay };
  const transport = await openRelayTransport(offer, {
    clock, ...(listKey ? { accountListKey: true } : {}),
    onFatal: (error) => fatal.push(error), onPcAway: () => { attempts.away++; },
    openChannel: async (channelOffer, config = {}) => {
      attempts.count++;
      attempts.pcAnswerMs.push(config.pcAnswerMs);
      attempts.relays.push(config.carrier ?? channelOffer.relay);
      attempts.offered.push(channelOffer.relay);
      if (attempts.hang > 0) {
        attempts.hang--;
        if (attempts.heldAtRelay) config.onAssigned?.();
        attempts.held.resolve();
        return new Promise<never>((_, reject) => {
          attempts.stuck.push(reject);
          config.signal?.addEventListener("abort", () => reject(new DOMException("Relay connection aborted", "AbortError")), { once: true });
        });
      }
      if (attempts.unreachable > 0) { attempts.unreachable--; throw new RelayUnreachableError(null, true); }
      if (attempts.refusal !== null) { const refusal = attempts.refusal; attempts.refusal = null; throw refusal; }
      if (attempts.failures > 0) { attempts.failures--; throw new TypeError("Network offline"); }
      if (attempts.offline > 0) { attempts.offline--; throw new RelayPcOfflineError(); }
      const connection = await relayConnection(app, options);
      connections.push(connection);
      await connection.auth(device);
      const notify = config.onClose ?? (() => {});
      callbacks.push(notify);
      void connection.closed.then(() => notify(new TypeError("Carrier dropped")));
      const carrier = { open: true };
      carriers.push(carrier);
      const selected = featuresOf?.() ?? features;
      return {
        get carrierOpen() { return carrier.open; },
        mux: connection.mux, role: "drive", connectionId: "ef".repeat(16), sessionId: "ab".repeat(16),
        server: { version: "0.4.20", relayProtocol: 1, ...(selected === undefined ? {} : { features: selected }) },
        ...(listPlace === undefined ? {} : { listPlace }),
        device: { server_id: offer.server_id, device_id: device.id, private_key: device.keys.privateKey, public_spki: device.publicKey, label: "Test", server_public_key: "", relay: offer.relay },
        close: () => connection.stop(),
      };
    },
  });
  cleanups.push(() => transport.close());
  return {
    transport, app, clock, connections, carriers, callbacks, attempts, fatal,
    delays: () => [...clock.tasks.values()].map((task) => task.at - clock.now()),
    reconnectAfter: (ms = 1000) => { clock.advance(ms); return transport.connect(); },
    async drop() {
      const current = connections.at(-1);
      if (!current) throw new Error("No connection");
      current.stop();
      await bounded(current.closed);
    },
  };
}

const okFixture = (extra?: Parameters<typeof fixture>[1]) => fixture({ dispatch: async () => Response.json({ ok: true }) }, extra);
const wsFixture = (onMessage?: (stream: WsStream, data: string | Uint8Array) => void) =>
  fixture({ onWs: (stream) => { stream.accept(); if (onMessage) stream.onMessage = (data) => onMessage(stream, data); } });
const noopStore = (get: RelayDeviceStore["get"]): RelayDeviceStore => ({ get, update: async (_id, change) => change(undefined), list: async () => [], remove: async () => {} });
const event = <T extends Event>(source: EventTarget, type: string, select: (e: Event) => T): Promise<T> =>
  bounded(new Promise<T>((resolve) => source.addEventListener(type, (v) => resolve(select(v)), { once: true })));
const opened = (source: EventTarget) => event(source, "open", (v) => v);
const closed = (source: EventTarget) => event(source, "close", (v) => { if (!(v instanceof CloseEvent)) throw new Error("Expected close"); return v; });
const message = (source: EventTarget) => event(source, "message", (v) => { if (!(v instanceof MessageEvent)) throw new Error("Expected message"); return v; });
const openWs = async (f: Awaited<ReturnType<typeof fixture>>, path = "/ws") => { const s = f.transport.openSocket(path); await opened(s); return s; };

async function saturated() {
  const requested: string[] = [];
  const f = await fixture({
    onWs: (stream) => stream.accept(),
    dispatch: async (request) => {
      requested.push(new URL(request.url).pathname);
      return new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array([1])); } }));
    },
  });
  await Promise.all(Array.from({ length: 8 }, () => openWs(f)));
  const responses = await Promise.all(Array.from({ length: 12 }, (_, i) => f.transport.fetch(`/api/held/${i}`)));
  return { ...f, requested, responses };
}

function firefoxRequests(hold: Promise<void> = Promise.resolve()) {
  const native = globalThis.Request;
  const reads = { count: 0, bodies: 0 };
  const isPage = (url: string) => url.startsWith("https://relay.ovis.invalid/");
  cleanups.push(stubGlobals({
    Request: class extends native {
      constructor(input: RequestInfo | URL, init?: RequestInit) { super(input, init); if (isPage(this.url) && init?.body != null) reads.bodies++; }
      override get body() { return isPage(this.url) ? undefined as unknown as null : super.body; }
      override async arrayBuffer() { if (isPage(this.url)) { reads.count++; await hold; } return super.arrayBuffer(); }
      override async blob() { if (isPage(this.url)) { reads.count++; await hold; } return super.blob(); }
    },
  }));
  return reads;
}

function page(visibilityState: "visible" | "hidden") {
  const browser = openBrowserPage();
  const { window } = browser;
  const setVisibility = (state: "visible" | "hidden") => { Object.defineProperty(window.document, "visibilityState", { configurable: true, value: state }); };
  setVisibility(visibilityState);
  const turn = (state: "visible" | "hidden") => { setVisibility(state); window.document.dispatchEvent(new window.Event("visibilitychange")); };
  return { browser, window, setVisibility, hide: () => turn("hidden"), show: () => turn("visible") };
}

const installWindowListeners = (browser: Page) => browser.stubGlobals({
  addEventListener: browser.window.addEventListener.bind(browser.window),
  removeEventListener: browser.window.removeEventListener.bind(browser.window),
});

it("says whether the PC lets its account's devices in by the list, and the place it handed a device it let in", async () => {
  const place = { id: "5c".repeat(32), seq: 2, hash: "ab".repeat(32) };
  for (const [features, listPlace, follows] of [[["account", "account-list-1"], place, true], [["account"], undefined, false], [undefined, undefined, false]] as const) {
    const { transport } = await fixture({}, { ...(features === undefined ? {} : { features }), ...(listPlace === undefined ? {} : { listPlace }) });
    expect([transport.followsList, transport.listPlace]).toEqual([follows, listPlace]);
  }
});

it("tells whoever listens for the route the features of the carrier that just came up, not those of the one before", async () => {
  let selected: readonly string[] = ["account"];
  const f = await fixture({}, { featuresOf: () => selected });
  expect(f.transport.followsList).toBe(false);
  const seen: boolean[] = [];
  f.transport.onRouteChange(() => { if (f.transport.route !== undefined) seen.push(f.transport.followsList); });
  for (const next of [["account", "account-list-1"], ["account"]] as const) {
    selected = next;
    await f.drop();
    await f.transport.connect();
  }
  expect(seen).toEqual([true, false]);
});

it("queues HTTP behind eight WS and twelve HTTP streams until a receive reservation is released", async () => {
  const f = await saturated();
  const waiting = f.transport.fetch("/api/waiting");
  expect(f.requested).toHaveLength(12);
  await f.responses[0]?.body?.cancel();
  expect((await bounded(waiting)).status).toBe(200);
  expect([f.requested.length, f.requested.at(-1)]).toEqual([13, "/api/waiting"]);
});

it("fails queued HTTP at its deadline without sending the request", async () => {
  const f = await saturated();
  const waiting = f.transport.fetch("/api/timed-out").catch((e: unknown) => e);
  f.clock.advance(30_000);
  expect(await waiting).toBeInstanceOf(TypeError);
  expect(f.requested).toHaveLength(12);
});

it("bounds queued HTTP and removes cancelled requests before admitting the next one", async () => {
  const f = await saturated();
  const abort = new AbortController();
  const cancelled = f.transport.fetch("/api/cancelled", { signal: abort.signal }).catch((e: unknown) => e);
  const waiting = Array.from({ length: 63 }, (_, i) => f.transport.fetch(`/api/queued/${i}`).catch((e: unknown) => e));
  await expect(f.transport.fetch("/api/overflow")).rejects.toBeInstanceOf(TypeError);
  abort.abort();
  expect(await cancelled).toMatchObject({ name: "AbortError" });
  await f.responses[0]?.body?.cancel();
  expect(await bounded(waiting[0] ?? Promise.reject(new Error("Missing queued request")))).toBeInstanceOf(Response);
  expect(f.requested.at(-1)).toBe("/api/queued/0");
  f.transport.close();
  expect((await Promise.all(waiting.slice(1))).every((e) => e instanceof TypeError)).toBe(true);
});

it("rejects queued HTTP on carrier loss rather than replaying it after reconnect", async () => {
  const f = await saturated();
  const waiting = f.transport.fetch("/api/do-not-replay", { method: "POST", body: "once" }).catch((e: unknown) => e);
  await f.drop();
  expect(await bounded(waiting)).toBeInstanceOf(TypeError);
  await f.transport.connect();
  expect(f.requested).toHaveLength(12);
});

it("fetches JSON and preserves Range, ETag and conditional responses through real Noise and RelaySession", async () => {
  const f = await fixture({ dispatch: async (req) => {
    if (req.headers.get("if-none-match") === '"v1"') return new Response(null, { status: 304, headers: { etag: '"v1"' } });
    if (req.headers.get("range") === "bytes=2-4") return new Response("234", { status: 206, headers: { "content-range": "bytes 2-4/10", etag: '"v1"' } });
    return Response.json({ ok: true });
  } });
  const json = await f.transport.fetch("/api/json", { credentials: "include", mode: "no-cors" });
  const range = await f.transport.fetch("/api/file", { headers: { range: "bytes=2-4" } });
  const unchanged = await f.transport.fetch("/api/file", { headers: { "if-none-match": '"v1"' } });
  expect(json).toBeInstanceOf(Response);
  expect(await json.json()).toEqual({ ok: true });
  expect([range.status, range.headers.get("content-range"), range.headers.get("etag"), await range.text()]).toEqual([206, "bytes 2-4/10", '"v1"', "234"]);
  expect([unchanged.status, unchanged.body]).toEqual([304, null]);
});

it("resets the server request when an AbortSignal interrupts a streaming response", async () => {
  const aborted = deferred<void>();
  const f = await fixture({ dispatch: async (req) => {
    req.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
    return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("first")); } }));
  } });
  const abort = new AbortController();
  const reader = (await f.transport.fetch("/api/stream", { signal: abort.signal })).body?.getReader();
  expect(new TextDecoder().decode((await reader?.read())?.value)).toBe("first");
  abort.abort();
  await bounded(aborted.promise);
  await expect(reader?.read()).rejects.toMatchObject({ name: "AbortError" });
});

it("sends a request body where the browser has no Request.body, as Firefox", async () => {
  firefoxRequests();
  const f = await fixture({ dispatch: async (req) => new Response(await req.text()) });
  const res = await f.transport.fetch("/api/echo", { method: "POST", headers: { "content-type": "application/json" }, body: '{"a":1}' });
  expect(await res.text()).toBe('{"a":1}');
});

it("never sends a Firefox request on a carrier that reconnected while its body was read", async () => {
  const held = deferred<void>();
  const reads = firefoxRequests(held.promise);
  const requested: string[] = [];
  const f = await fixture({ dispatch: async (req) => { requested.push(new URL(req.url).pathname); return Response.json({ ok: true }); } });
  const answer = f.transport.fetch("/api/pane/prompt/answer", { method: "POST", body: '{"custom_text":"typed answer"}' }).catch((e: unknown) => e);
  expect(reads.count).toBe(1);
  await f.drop();
  await f.transport.connect();
  expect(f.connections).toHaveLength(2);
  held.resolve();
  expect(await bounded(answer)).toBeInstanceOf(TypeError);
  expect([(await f.transport.fetch("/api/after")).status, requested]).toEqual([200, ["/api/after"]]);
});

it("refuses a Firefox request body without reading it when no carrier is up or it is over the request limit", async () => {
  const reads = firefoxRequests();
  let requests = 0;
  const f = await fixture({ dispatch: async () => { requests++; return new Response(null); } });
  const form = new FormData();
  form.append("audio", new File([new Uint8Array(LIMITS_V1.max_request_body_bytes / 2)], "voice.webm"));
  form.append("note", "x".repeat(LIMITS_V1.max_request_body_bytes / 2));
  for (const body of [new Blob([new Uint8Array(LIMITS_V1.max_request_body_bytes + 1)]), "\u00e9".repeat(LIMITS_V1.max_request_body_bytes / 2 + 1), form]) {
    await expect(f.transport.fetch("/api/upload", { method: "POST", body })).rejects.toBeInstanceOf(TypeError);
  }
  await f.drop();
  await expect(f.transport.fetch("/api/upload", { method: "POST", body: "small" })).rejects.toBeInstanceOf(TypeError);
  expect([reads, requests]).toEqual([{ count: 0, bodies: 0 }, 0]);
});

it("rejects an upload on carrier loss with TypeError and aborts the server handler", async () => {
  const [reading, aborted] = [deferred<void>(), deferred<void>()];
  const f = await fixture({ dispatch: async (req) => {
    req.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
    await req.body?.getReader().read();
    reading.resolve();
    await aborted.promise;
    return new Response(null);
  } });
  const rejection = f.transport.fetch("/api/upload", { method: "POST", body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1, 2, 3])); } }) }).then(() => null, (e: unknown) => e);
  await bounded(reading.promise);
  await f.drop();
  expect(await rejection).toBeInstanceOf(TypeError);
  await bounded(aborted.promise);
  console.log("DROP: upload fetch rejected TypeError; server handler signal aborted; no retry");
});

async function trace(socket: WebSocketLike, code: number, drop: () => void): Promise<string[]> {
  const events: string[] = [];
  const done = deferred<string[]>();
  socket.addEventListener("open", () => { events.push(`open:${socket.readyState}`); socket.send("hello"); });
  socket.addEventListener("message", (e) => { events.push(`message:${e.data}`); if (code === 1006) drop(); else socket.close(code, "done"); });
  socket.addEventListener("error", () => events.push("error"));
  socket.addEventListener("close", (e) => { events.push(`close:${e.code}:${socket.readyState}`); done.resolve(events); });
  return bounded(done.promise);
}

it.each([1000, 4008, 1006])("matches native WebSocket open/message/error/close ordering for %i", async (code) => {
  let nativeDrop = () => {};
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response(null, { status: 400 }); },
    websocket: { open(s) { nativeDrop = () => s.terminate(); }, message(s, d) { s.send(d); } },
  });
  cleanups.push(() => server.stop(true));
  const f = await wsFixture((stream, data) => stream.send(data));
  const native = await trace(new WebSocket(`ws://127.0.0.1:${server.port}`), code, () => nativeDrop());
  const relay = await trace(f.transport.openSocket("/ws"), code, () => f.connections.at(-1)?.stop());
  expect(relay.filter((e) => e !== "error")).toEqual(native.filter((e) => e !== "error"));
  if (code === 1006) expect(relay.slice(-2)).toEqual(["error", "close:1006:3"]);
  console.log(`WS ${code}: native=${native.join(",")} relay=${relay.join(",")}`);
});

it("preserves server initiated 4008 and listener removal without reopening the virtual socket", async () => {
  const server = deferred<WsStream>();
  const f = await fixture({ onWs: (stream) => { stream.accept(); server.resolve(stream); } });
  const socket = f.transport.openSocket("/ws");
  const removed = () => { throw new Error("Removed listener ran"); };
  socket.addEventListener("open", removed);
  socket.removeEventListener("open", removed);
  await opened(socket);
  const close = closed(socket);
  (await bounded(server.promise)).close(4008, "output stalled", true);
  expect(await close).toMatchObject({ code: 4008, reason: "output stalled", wasClean: false });
  expect([socket.readyState, f.connections.length]).toEqual([socket.CLOSED, 1]);
});

it("keeps a relay WS closing once its carrier is gone, even while a new carrier is current", async () => {
  const f = await wsFixture();
  const socket = await openWs(f);
  f.callbacks.at(-1)!(new TypeError("Carrier dropped"));
  expect([socket.readyState, f.delays()]).toEqual([socket.CLOSING, [1000]]);
  f.clock.advance(1000);
  await f.transport.connect();
  expect([f.connections.length, socket.readyState]).toEqual([2, socket.CLOSING]);
});

it("reads a relay WS as closing once its carrier is, sends nothing into it, and ends that carrier for a new one", async () => {
  const received: string[] = [];
  const f = await wsFixture((_, data) => { received.push(String(data)); });
  const socket = await openWs(f);
  const close = closed(socket);
  f.carriers.at(-1)!.open = false;
  expect(socket.readyState).toBe(socket.CLOSING);
  socket.send("typed while closing");
  expect([(await bounded(close, 2000)).code, received]).toEqual([1006, []]);
  await bounded(f.connections.at(-1)!.closed);
  expect(f.delays()).toEqual([1000]);
  f.clock.advance(1000);
  await f.transport.connect();
  expect([f.connections.length, socket.readyState]).toEqual([2, socket.CLOSED]);
  expect((await openWs(f)).readyState).toBe(socket.OPEN);
});

it.each(["connecting", "open"] as const)("keeps discarded send bytes through closing and closed after closing from %s", async (initial) => {
  const received: string[] = [];
  const f = await wsFixture((_, data) => { received.push(String(data)); });
  const socket = f.transport.openSocket("/ws");
  if (initial === "open") await opened(socket);
  const atClose = deferred<number>();
  socket.addEventListener("close", () => atClose.resolve(socket.bufferedAmount), { once: true });
  socket.close(1000);
  socket.send("abc");
  expect([socket.readyState, socket.bufferedAmount, await bounded(atClose.promise), socket.readyState]).toEqual([socket.CLOSING, 3, 3, socket.CLOSED]);
  socket.send(new Blob(["def"]));
  expect([socket.bufferedAmount, received]).toEqual([6, []]);
});

it("dispatches property handlers at their native listener position and copies binary sends", async () => {
  const f = await wsFixture((stream, data) => stream.send(data));
  const socket = f.transport.openSocket("/ws");
  const order: string[] = [];
  socket.addEventListener("open", () => order.push("before"));
  socket.onopen = () => order.push("old");
  socket.addEventListener("open", () => order.push("after"));
  socket.onopen = () => order.push("property");
  await opened(socket);
  expect(order).toEqual(["before", "property", "after"]);
  const data = new Uint8Array([8, 9, 10]);
  const echoed = message(socket);
  socket.binaryType = "arraybuffer";
  socket.send(data.subarray(1));
  data.fill(0);
  const received = (await echoed).data;
  expect(received).toBeInstanceOf(ArrayBuffer);
  expect([...new Uint8Array(received)]).toEqual([9, 10]);
});

it("fails a websocket whose unsent messages pass the send queue bound, keeping every unsent byte counted", async () => {
  const f = await wsFixture();
  const socket = await openWs(f);
  const events: string[] = [];
  socket.onerror = () => events.push("error");
  const end = closed(socket);
  const chunk = new Uint8Array(1024 * 1024);
  socket.send(chunk);
  socket.send(chunk);
  await socket["outgoing"];
  const held = socket.bufferedAmount;
  expect(held).toBeGreaterThanOrEqual(chunk.length);
  for (let i = 0; i < 5; i++) socket.send(chunk);
  expect([socket.readyState, socket.bufferedAmount]).toEqual([socket.CLOSING, held + 5 * chunk.length]);
  expect(await end).toMatchObject({ code: 1006, wasClean: false });
  expect([events, socket.bufferedAmount]).toEqual([["error"], held + 5 * chunk.length]);
});

it("fails a websocket sent more small messages at once than it may hold", async () => {
  const f = await wsFixture();
  const socket = await openWs(f);
  const end = closed(socket);
  for (let i = 0; i < 20_000; i++) socket.send("");
  expect(socket.readyState).toBe(socket.CLOSING);
  expect(await end).toMatchObject({ code: 1006, wasClean: false });
});

it("fails a refused websocket handshake with error before abnormal close", async () => {
  const f = await fixture();
  const socket = f.transport.openSocket("/ws");
  const events: string[] = [];
  socket.onerror = () => events.push("error");
  socket.onopen = () => events.push("open");
  const result = await closed(socket);
  expect(events).toEqual(["error"]);
  expect(result).toMatchObject({ code: 1006, wasClean: false });
});

it("never replays an asynchronously queued send after reconnect and ignores old generation callbacks", async () => {
  const received: string[] = [];
  const f = await wsFixture((stream, data) => { received.push(String(data)); stream.send(data); });
  const socket = await openWs(f);
  const release = deferred<ArrayBuffer>();
  class HeldBlob extends Blob { override arrayBuffer() { return release.promise; } }
  socket.send(new HeldBlob(["stale"]));
  expect(socket.bufferedAmount).toBe(5);
  const oldClosed = closed(socket);
  await f.drop();
  await oldClosed;
  expect(socket.bufferedAmount).toBe(5);
  await f.transport.connect();
  f.callbacks[0]?.(new TypeError("Late old close"));
  release.resolve(new TextEncoder().encode("stale").buffer);
  await socket["outgoing"];
  expect(socket.bufferedAmount).toBe(5);
  const replacement = await openWs(f);
  const echoed = message(replacement);
  replacement.send("fresh");
  await echoed;
  expect([received, socket.readyState, f.connections.length]).toEqual([["fresh"], socket.CLOSED, 2]);
});

it("fails every stream across repeated drops without HTTP retries or websocket replay", async () => {
  let requests = 0;
  const f = await fixture({ dispatch: async () => { requests++; return Response.json({ requests }); }, onWs: (s) => s.accept() });
  for (let i = 0; i < 3; i++) {
    const close = closed(await openWs(f));
    await (await f.transport.fetch("/api/count")).json();
    await f.drop();
    expect((await close).code).toBe(1006);
    await expect(f.transport.fetch("/api/offline")).rejects.toBeInstanceOf(TypeError);
    await f.transport.connect();
  }
  expect(requests).toBe(3);
});

it("reconnects only the carrier with backoff from one second capped at thirty seconds", async () => {
  const f = await okFixture();
  f.attempts.failures = 7;
  await f.drop();
  for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
    expect(f.delays()).toEqual([delay]);
    await expect(f.reconnectAfter(delay)).rejects.toBeInstanceOf(TypeError);
  }
  expect(f.delays()).toEqual([30000]);
  await f.reconnectAfter(30000);
  expect([f.attempts.count, await (await f.transport.fetch("/api/new")).json(), f.clock.tasks.size]).toEqual([9, { ok: true }, 0]);
  await f.drop();
  expect(f.delays()).toEqual([1000]);
});

it("tries again a second after each attempt the relay held waiting for a PC that is away, so a restarted PC is reached at once", async () => {
  const f = await okFixture();
  f.attempts.offline = 6;
  await f.drop();
  for (let i = 0; i < 6; i++) {
    expect(f.delays()).toEqual([1000]);
    await expect(f.reconnectAfter(1000)).rejects.toBeInstanceOf(RelayPcOfflineError);
  }
  expect(f.delays()).toEqual([1000]);
  await f.reconnectAfter(1000);
  expect([f.attempts.count, f.attempts.pcAnswerMs, await (await f.transport.fetch("/api/back")).json(), f.fatal])
    .toEqual([8, [undefined, ...Array<number>(7).fill(RECONNECT_PC_ANSWER_MS)], { ok: true }, []]);
});

it("says what a reconnect has found so far: the relay waiting for a PC that is away, or no relay reached", async () => {
  const f = await okFixture();
  expect(f.transport.unreached).toBeUndefined();
  f.attempts.failures = 1;
  await f.drop();
  await expect(f.reconnectAfter(1000)).rejects.toBeInstanceOf(TypeError);
  expect(f.transport.unreached).toBe("relay");
  f.attempts.hang = 1;
  f.attempts.heldAtRelay = true;
  const held = f.reconnectAfter(2000);
  await bounded(f.attempts.held.promise);
  expect(f.transport.unreached).toBe("pc");
  f.attempts.stuck[0]!(new RelayPcOfflineError());
  await expect(held).rejects.toBeInstanceOf(RelayPcOfflineError);
  expect(f.transport.unreached).toBe("pc");
  await f.reconnectAfter(1000);
  expect(f.transport.unreached).toBeUndefined();
});

it("tells the shell each time a reconnect finds nobody for the PC at the relay, and only then, and goes on reconnecting", async () => {
  const f = await okFixture();
  f.attempts.failures = 1;
  f.attempts.offline = 2;
  await f.drop();
  await expect(f.reconnectAfter(1000)).rejects.toBeInstanceOf(TypeError);
  expect(f.attempts.away).toBe(0);
  for (const [delay, away] of [[2000, 1], [1000, 2]] as const) {
    await expect(f.reconnectAfter(delay)).rejects.toBeInstanceOf(RelayPcOfflineError);
    expect(f.attempts.away).toBe(away);
  }
  await f.reconnectAfter(1000);
  expect([await (await f.transport.fetch("/api/back")).json(), f.attempts.away, f.fatal]).toEqual([{ ok: true }, 2, []]);
});

it("keeps the growing pause after such waits while the page is hidden", async () => {
  page("hidden");
  const f = await okFixture();
  f.attempts.offline = 2;
  await f.drop();
  for (const delay of [1000, 2000]) {
    expect(f.delays()).toEqual([delay]);
    await expect(f.reconnectAfter(delay)).rejects.toBeInstanceOf(RelayPcOfflineError);
  }
  expect(f.delays()).toEqual([4000]);
});

it("stops reconnecting once the PC refuses the device for good, and tells the shell", async () => {
  const f = await okFixture();
  const revoked = new MuxProtocolError("auth_revoked", "Device revoked");
  f.attempts.refusal = revoked;
  await f.drop();
  expect(f.delays()).toEqual([1000]);
  await expect(f.reconnectAfter(1000)).rejects.toBe(revoked);
  expect([f.fatal, f.clock.tasks.size, f.attempts.count]).toEqual([[revoked], 0, 2]);
  await expect(f.transport.fetch("/api/after")).rejects.toBeInstanceOf(TypeError);
  f.clock.advance(60_000);
  expect(f.attempts.count).toBe(2);
});

it("a session opened with the list key stops reconnecting when the PC refuses the account's way in, as one opened with the sign-in's key does (M60)", async () => {
  for (const code of ["not_listed", "admission"]) {
    const refusal = Object.assign(new MuxProtocolError("protocol_error", code), { code });
    const f = await okFixture({ listKey: true });
    f.attempts.refusal = refusal;
    await f.drop();
    await expect(f.reconnectAfter(1000)).rejects.toBe(refusal);
    expect([f.fatal, f.clock.tasks.size]).toEqual([[refusal], 0]);
    const own = await okFixture();
    own.attempts.refusal = Object.assign(new MuxProtocolError("protocol_error", code), { code });
    await own.drop();
    await own.reconnectAfter(1000).catch(() => undefined);
    expect(own.fatal).toEqual([]);
  }
});

it("tells a refusal that cannot change from a carrier that may come back", () => {
  for (const code of ["auth_revoked", "auth_failed", "unsupported_version", "unsupported_extension", "unsupported_transport"] as const) {
    expect(isFatalRelayError(new MuxProtocolError(code, code))).toBe(true);
  }
  for (const code of ["account_unreachable", "account_readd_required"]) {
    expect(isFatalRelayError(Object.assign(new MuxProtocolError("protocol_error", code), { code }))).toBe(true);
  }
  for (const code of ["auth_changed", "timeout", "internal_error", "protocol_error", "resource_exhausted", "flow_control_error"] as const) {
    expect(isFatalRelayError(new MuxProtocolError(code, code))).toBe(false);
  }
  expect(isFatalRelayError(new TypeError("Network offline"))).toBe(false);
});

it("signs in again on renew, so a session proves the key the saved pairing holds now", async () => {
  const f = await okFixture();
  const first = f.connections.at(-1)!;
  f.transport.renew();
  await bounded(first.closed);
  expect(f.delays()).toEqual([1000]);
  await f.reconnectAfter(1000);
  expect([f.attempts.count, f.fatal, (await f.transport.fetch("/api/health")).status]).toEqual([2, [], 200]);
});

it("settles a renew once the carrier that replaces it is up, not on one already on its way", async () => {
  const f = await okFixture();
  await f.drop();
  const reconnecting = f.reconnectAfter(1000);
  let up = false;
  const renewed = f.transport.renew().then(() => { up = true; });
  await reconnecting;
  await bounded(f.connections.at(-1)!.closed);
  expect([up, f.delays()]).toEqual([false, [1000]]);
  await f.reconnectAfter(1000);
  await bounded(renewed);
  expect([up, f.attempts.count, (await f.transport.fetch("/api/health")).status]).toEqual([true, 3, 200]);
});

it("reconnects after an authorization change without telling the shell to forget the PC", async () => {
  const f = await okFixture();
  const connection = f.connections.at(-1)!;
  f.callbacks.at(-1)?.(new MuxProtocolError("auth_changed", "Role changed"));
  connection.stop();
  await bounded(connection.closed);
  expect([f.fatal, f.delays()]).toEqual([[], [1000]]);
  await f.reconnectAfter(1000);
  expect([f.attempts.count, (await f.transport.fetch("/api/health")).status, f.fatal]).toEqual([2, 200, []]);
});

it("reconnects on online and visible-page events and removes wake listeners on close", async () => {
  const shown = page("visible");
  installWindowListeners(shown.browser);
  const f = await fixture();
  await f.drop();
  shown.window.dispatchEvent(new shown.window.Event("online"));
  await f.transport.connect();
  expect(f.connections).toHaveLength(2);
  await f.drop();
  shown.hide();
  expect(f.attempts.count).toBe(2);
  shown.show();
  await f.transport.connect();
  expect([f.connections.length, f.clock.tasks.size]).toEqual([3, 0]);
  f.transport.close();
  shown.window.dispatchEvent(new shown.window.Event("online"));
  shown.show();
  expect(f.attempts.count).toBe(3);
});

it("takes its carrier as gone when the page comes back from the back/forward cache, though it still reads open, and connects again", async () => {
  const shown = page("visible");
  installWindowListeners(shown.browser);
  const pageshow = (persisted: boolean) => Object.assign(new shown.window.Event("pageshow"), { persisted });
  const f = await fixture();
  shown.window.dispatchEvent(pageshow(false));
  expect([f.attempts.count, f.carriers[0]!.open]).toEqual([1, true]);
  shown.window.dispatchEvent(pageshow(true));
  await bounded(f.connections[0]!.closed);
  expect(f.delays()).toEqual([1000]);
  f.clock.advance(1000);
  await f.transport.connect();
  expect([f.connections.length, f.fatal]).toEqual([2, []]);
  f.transport.close();
  shown.window.dispatchEvent(pageshow(true));
  expect(f.attempts.count).toBe(2);
});

it("drops an attempt that began while the page was hidden and connects again at once when it is shown", async () => {
  const shown = page("visible");
  const regional = REGIONAL_RELAYS[0]!;
  const f = await okFixture({ relay: regional });
  shown.hide();
  f.attempts.hang = 1;
  await f.drop();
  f.clock.advance(1000);
  expect(f.attempts.relays).toEqual([regional, regional]);
  const resumedAt = f.clock.now();
  shown.show();
  expect([f.attempts.relays, f.clock.now()]).toEqual([[regional, regional, regional], resumedAt]);
  await f.transport.connect();
  expect([(await f.transport.fetch("/api/health")).status, f.attempts.relays.includes(GLOBAL_RELAY), f.clock.tasks.size, f.fatal]).toEqual([200, false, 0, []]);
});

it("does not fall back to the other relay when an attempt that began before the page hid fails", async () => {
  const shown = page("visible");
  const regional = REGIONAL_RELAYS[0]!;
  const f = await okFixture({ relay: regional });
  f.attempts.hang = 1;
  await f.drop();
  f.clock.advance(1000);
  shown.hide();
  shown.setVisibility("visible");
  f.attempts.stuck[0]!(new RelayUnreachableError(null, true));
  await expect(f.transport.connect()).rejects.toBeInstanceOf(RelayUnreachableError);
  expect(f.attempts.relays).toEqual([regional, regional]);
  shown.show();
  expect(f.attempts.relays).toEqual([regional, regional, regional]);
  await f.transport.connect();
  expect([(await f.transport.fetch("/api/health")).status, f.clock.tasks.size, f.fatal]).toEqual([200, 0, []]);
});

it("carries the pairing code into the attempt that replaces a hidden first pairing, whose outcome the first callers wait for", async () => {
  const shown = page("visible");
  const offered: (string | undefined)[] = [];
  const refusal = new MuxProtocolError("auth_failed", "Pairing refused");
  const pairing = openRelayTransport({ v: 1, server_id: "a".repeat(32), server_public_key: "key", code: "123456", relay: "wss://relay.example" }, {
    openChannel: (channelOffer, config = {}) => {
      offered.push(channelOffer.code);
      if (offered.length > 1) return Promise.reject(refusal);
      return new Promise<never>((_, reject) => config.signal?.addEventListener("abort", () => reject(new DOMException("Relay connection aborted", "AbortError")), { once: true }));
    },
  });
  shown.hide();
  shown.show();
  await expect(pairing).rejects.toBe(refusal);
  expect(offered).toEqual(["123456", "123456"]);
});

function heldPairing(signal?: AbortSignal) {
  const reads: ReturnType<typeof deferred<RelayDevice | undefined>>[] = [];
  const sockets: { closed: number }[] = [];
  const socketOpened = deferred<void>();
  const store = noopStore(() => { const read = deferred<RelayDevice | undefined>(); reads.push(read); return read.promise; });
  const socket = (): RelaySocket => {
    const state = { closed: 0 };
    sockets.push(state);
    socketOpened.resolve();
    return { binaryType: "arraybuffer", readyState: 0, send: () => {}, close: () => { state.closed++; }, onmessage: null, onclose: null, onerror: null };
  };
  const pairing = openRelayTransport({ v: 1, server_id: "a".repeat(32), server_public_key: "key", code: "123456", relay: "wss://relay.example" }, { store, socket, ...(signal ? { signal } : {}) });
  return { pairing, reads, sockets, socketOpened: socketOpened.promise };
}

it("hands the callers of a dropped first pairing to its replacement at once, so its failure is theirs while the old read still hangs", async () => {
  const shown = page("visible");
  const { pairing, reads } = heldPairing();
  shown.hide();
  shown.show();
  expect(reads).toHaveLength(2);
  const refusal = new Error("Storage refused");
  reads[1]!.reject(refusal);
  expect(await bounded(pairing.then(() => null, (e: unknown) => e), 2_000)).toBe(refusal);
  reads[0]!.resolve(undefined);
});

it("settles a first pairing cancelled while its replacement still reads the device store", async () => {
  const shown = page("visible");
  const controller = new AbortController();
  const { pairing, reads, sockets, socketOpened } = heldPairing(controller.signal);
  reads[0]!.resolve(undefined);
  await bounded(socketOpened, 2_000);
  shown.hide();
  shown.show();
  expect(reads).toHaveLength(2);
  controller.abort();
  await bounded(pairing.then(() => undefined, () => undefined), 2_000);
  expect(sockets.map((s) => s.closed)).toEqual([1]);
  reads[1]!.resolve(undefined);
});

it("settles a native connection with the relay's failure while the saved direct route is still being read", async () => {
  const shown = page("visible");
  let reads = 0;
  const store = noopStore(() => { reads++; return new Promise<never>(() => {}); });
  const unreachable = new RelayUnreachableError(null, true);
  const connecting = openRelayTransport({ v: 1, server_id: "a".repeat(32), server_public_key: "key", relay: "wss://relay.example" }, {
    store, directSocket: () => { throw new Error("No direct route was read"); }, openChannel: () => Promise.reject(unreachable),
  });
  shown.hide();
  shown.show();
  expect(reads).toBe(2);
  expect(await bounded(connecting.then(() => null, (e: unknown) => e), DIRECT_BUDGET_MS + 1_000)).toBe(unreachable);
});

function referenceSse(text: string) {
  const events: { type: string; data: string; id: string }[] = [];
  let id = "";
  for (const block of text.replace(/^\uFEFF/, "").replace(/\r\n|\r/g, "\n").split("\n\n").slice(0, -1)) {
    let type = "message";
    const data: string[] = [];
    for (const line of block.split("\n")) {
      const match = /^([^:]*)(?:: ?(.*))?$/.exec(line);
      if (match?.[1] === "data") data.push(match[2] ?? "");
      if (match?.[1] === "event") type = match[2] || "message";
      if (match?.[1] === "id" && !match[2]?.includes("\0")) id = match[2] ?? "";
    }
    if (data.length) events.push({ type, data: data.join("\n"), id });
  }
  return events;
}

it.each([1, 2, 7, 31])("parses SSE like a reference parser across %i-byte arbitrary boundaries", async (width) => {
  const text = "\uFEFF:comment\r\ngarbage\r\nid: first\r\ndata: 한글\r\ndata: next\r\n\r\nevent: custom\rdata: second\r\rid: bad\0id\ndata:\n\ndata: unfinished";
  const bytes = new TextEncoder().encode(text);
  const expected = referenceSse(text);
  const f = await fixture({ dispatch: async () => new Response(new ReadableStream({
    start(c) { for (let offset = 0; offset < bytes.length; offset += width) c.enqueue(bytes.slice(offset, offset + width)); c.close(); },
  }), { headers: { "content-type": "text/event-stream" } }) });
  const source = f.transport.openEventSource("/api/machines/events");
  const received: typeof expected = [];
  const receive = (v: Event) => { if (v instanceof MessageEvent) received.push({ type: v.type, data: v.data, id: v.lastEventId }); };
  source.addEventListener("message", receive);
  source.addEventListener("custom", receive);
  await event(source, "error", (v) => v);
  expect([received, source.readyState, f.connections.length]).toEqual([expected, 2, 1]);
});

it("closes and resets SSE when an unfinished event exceeds its buffer bound", async () => {
  const aborted = deferred<void>();
  const f = await fixture({ dispatch: async (req) => {
    req.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
    return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("data:" + "x".repeat(SSE_BUFFER_LIMIT + 1))); } }), { headers: { "content-type": "text/event-stream" } });
  } });
  const source = f.transport.openEventSource("/api/machines/events");
  await event(source, "error", (v) => v);
  expect(source.readyState).toBe(2);
  await bounded(aborted.promise);
});

it("fails streaming HTTP bodies and SSE together on carrier loss without reopening either", async () => {
  let requests = 0;
  const f = await fixture({ dispatch: async (req) => {
    requests++;
    return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(req.url.endsWith("/events") ? "data: ready\n\n" : "chunk")); } }),
      { headers: { "content-type": req.url.endsWith("/events") ? "text/event-stream" : "text/plain" } });
  } });
  const reader = (await f.transport.fetch("/api/body")).body?.getReader();
  await reader?.read();
  const source = f.transport.openEventSource("/api/events");
  await message(source);
  const error = event(source, "error", (v) => v);
  await f.drop();
  await expect(reader?.read()).rejects.toBeInstanceOf(TypeError);
  await error;
  expect([source.readyState, requests]).toEqual([2, 2]);
});

it("cancels a real mux response over the blob limit with the typed too-large error", async () => {
  const aborted = deferred<void>();
  const f = await fixture({ dispatch: async (req) => {
    req.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
    return new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(16384)); } }), { headers: { "content-length": String(70 * 1024 * 1024) } });
  } });
  await expect(f.transport.resourceUrl("/api/fs/file?path=large.pdf")).rejects.toBeInstanceOf(RelayResourceTooLargeError);
  await bounded(aborted.promise);
});

it("loads a real file larger than the mux session buffer as a bounded blob", async () => {
  const f = await fixture();
  const path = join(f.app.stateDir, "large.bin");
  writeFileSync(path, new Uint8Array(40 * 1024 * 1024));
  const url = await bounded(f.transport.resourceUrl(`/api/fs/file?path=${encodeURIComponent(path)}`), 30_000);
  try { expect((await (await fetch(url)).blob()).size).toBe(40 * 1024 * 1024); }
  finally { URL.revokeObjectURL(url); }
}, 30_000);

it("returns a blob resource fetched over the relay and stops a closed SSE without an error event", async () => {
  const aborted = deferred<void>();
  const f = await fixture({ dispatch: async (req) => {
    if (req.url.includes("/fs/file")) return new Response("resource", { headers: { "content-type": "text/plain" } });
    req.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
    return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
  } });
  const url = await f.transport.resourceUrl("/api/fs/file?path=resource");
  cleanups.push(() => URL.revokeObjectURL(url));
  expect([url.startsWith("blob:"), await (await fetch(url)).text()]).toEqual([true, "resource"]);
  const source = f.transport.openEventSource("/api/events");
  let errors = 0;
  source.onerror = () => { errors++; };
  await opened(source);
  source.close();
  await bounded(aborted.promise);
  expect([source.readyState, errors]).toEqual([2, 0]);
});

it("exposes resource failures as hook state without an unhandled promise rejection", async () => {
  const browser = openBrowserPage();
  setTransport((await fixture({ dispatch: async () => new Response(null, { status: 404 }) })).transport);
  const result = deferred<ResourceUrlState>();
  function Probe() { const state = useResourceUrlState("/api/fs/file?path=missing"); if (state.error) result.resolve(state); return null; }
  await browser.render(createElement(Probe));
  await act(async () => { await bounded(result.promise); });
  expect(await result.promise).toMatchObject({ url: null, error: expect.any(TypeError) });
  await browser.render(null);
});

it("throws on send while connecting and validates close arguments synchronously", () => {
  const socket = new RelayWebSocket(() => { throw new TypeError("Offline"); });
  expect(() => socket.send("early")).toThrow(DOMException);
  expect(() => socket.close(1006)).toThrow(DOMException);
  expect(() => socket.close(1000, "x".repeat(124))).toThrow(DOMException);
  socket.close();
});

it("keeps a StrictMode resource usable and revokes each owned blob on cleanup", async () => {
  const browser = openBrowserPage();
  setTransport((await fixture({ dispatch: async () => new Response("image") })).transport);
  const revoke = URL.revokeObjectURL;
  const revoked: string[] = [];
  cleanups.push(stubProperties(URL, { revokeObjectURL: (url: string) => { revoked.push(url); revoke(url); } }));
  const loaded = deferred<string>();
  function Probe() { const state = useResourceUrlState("/api/fs/file?path=image"); if (state.url) loaded.resolve(state.url); return null; }
  await browser.render(createElement(StrictMode, null, createElement(Probe)));
  await act(async () => { await bounded(loaded.promise); });
  const url = await loaded.promise;
  expect([await (await fetch(url)).text(), revoked.includes(url)]).toEqual(["image", false]);
  await browser.render(null);
  expect(revoked).toContain(url);
  await expect(fetch(url)).rejects.toBeInstanceOf(TypeError);
});

it("falls back to the global relay when a regional one cannot be reached, and reconnects through it", async () => {
  const f = await fixture({}, { relay: REGIONAL_RELAYS[0]!, unreachable: 1 });
  expect([f.attempts.relays, f.connections.length, f.attempts.offered]).toEqual([[REGIONAL_RELAYS[0]!, GLOBAL_RELAY], 1, [REGIONAL_RELAYS[0]!, REGIONAL_RELAYS[0]! ]]);
  await f.drop();
  await f.transport.connect();
  expect(f.attempts.relays).toEqual([REGIONAL_RELAYS[0]!, GLOBAL_RELAY, GLOBAL_RELAY]);
});

it("never falls back from a relay that is not one of Ovis's regional relays", async () => {
  await expect(fixture({}, { relay: "wss://relay.example", unreachable: 1 })).rejects.toBeInstanceOf(RelayUnreachableError);
});

it("uploads a JSON string body larger than the 3 MiB nonterminal queue over the relay (#4476)", async () => {
  const payload = JSON.stringify({ pane_id: "w1:p1", content_type: "image/jpeg", data_base64: "A".repeat(4 * 1024 * 1024) });
  expect(Buffer.byteLength(payload)).toBeGreaterThan(3 * 1024 * 1024);
  const f = await fixture({ dispatch: async (req) => { const received = await req.text(); return Response.json({ length: received.length, matches: received === payload }); } });
  const send = async () => {
    const res = await f.transport.fetch("/api/pane/image", { method: "POST", headers: { "content-type": "application/json" }, body: payload });
    expect([res.status, await res.json()]).toEqual([200, { length: payload.length, matches: true }]);
  };
  await send();
  firefoxRequests();
  await send();
}, 30_000);
