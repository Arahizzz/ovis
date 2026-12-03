import { afterEach, describe, expect, it } from "bun:test";
import { OutputWindow, OUTPUT_HARD_BYTES, OUTPUT_HIGH_BYTES, OUTPUT_LOW_BYTES, OUTPUT_STALL_MS } from "../server/output-window.ts";
import { HttpStream, MuxEngine, MuxStreamError, MUX_FLIGHT, MUX_RECEIVE_RESERVATION_BYTES, WsStream } from "./relay-mux-engine.ts";
import type { MuxClock, MuxOptions, WsClose } from "./relay-mux-engine.ts";
import { decodeFrame, encodeFrame, FrameType, LIMITS_V1, MAX_LARGE_WS_MESSAGE_BYTES, MuxProtocolError, WS_CONTINUATION_CAPACITY, WS_START_CAPACITY } from "./relay-mux.ts";
import type { HeaderList, MuxFrame } from "./relay-mux.ts";

const KiB = 1024, MiB = 1024 * KiB, device = "0123456789abcdef", U64_MAX = 0xffffffffffffffffn;
const deferred = <T>() => Promise.withResolvers<T>();
const required = <T>(v: T | undefined): T => { if (v === undefined) throw new Error("Missing test fixture"); return v; };
const outcome = (p: Promise<unknown>): Promise<unknown> => p.catch((error: unknown) => error);
const u8 = (n: number) => new Uint8Array(n);
const utf8 = (s: string) => new TextEncoder().encode(s);
const frame = <T extends MuxFrame>(value: T): Uint8Array => encodeFrame(value);
const data = (id: number, length: number) => frame({ type: FrameType.HTTP_DATA, flags: 0, stream_id: id, payload: u8(length) });
const credit = (id: number, payload: bigint) => frame({ type: FrameType.CREDIT, flags: 0, stream_id: id, payload });
const receipt = (payload: bigint) => frame({ type: FrameType.RECEIVED, flags: 0, stream_id: 0, payload });
const pingFrame = (payload: bigint) => frame({ type: FrameType.PING, flags: 0, stream_id: 0, payload });
const pongFrame = (payload: bigint) => frame({ type: FrameType.PONG, flags: 0, stream_id: 0, payload });
const headers = (id: number, status = 200, list: HeaderList = []) => frame({ type: FrameType.HTTP_HEADERS, flags: 0, stream_id: id, payload: { status, headers: list } });
const end = (id: number, flags = 0, trailers: HeaderList = []) => frame({ type: FrameType.HTTP_END, flags, stream_id: id, payload: { trailers } });
const wsClose = (id: number, code: number, reason = "", abort = false) => frame({ type: FrameType.WS_CLOSE, flags: 0, stream_id: id, payload: { code, reason, abort } });
const wsData = (id: number, flags: number, payload: { total_message_bytes?: number; data: Uint8Array }) => frame({ type: FrameType.WS_DATA, flags, stream_id: id, payload });
const open = (id: number, kind: "http" | "ws" = "http", target = "/api/test", method: "GET" | "POST" = "GET", body: "none" | "stream" = "none") =>
  frame(kind === "http"
    ? { type: FrameType.HTTP_OPEN, flags: 0, stream_id: id, payload: { device_id: device, method, target, headers: [], body } }
    : { type: FrameType.WS_OPEN, flags: 0, stream_id: id, payload: { device_id: device, target, headers: [], protocols: [] } });
const get = (eng: MuxEngine, target = "/file", list: HeaderList = []) => eng.openHttp({ method: "GET", target, headers: list, body: "none" });
const post = (eng: MuxEngine, target = "/upload", list: HeaderList = [], body: "stream" | "none" = "stream") => eng.openHttp({ method: "POST", target, headers: list, body });
const recv = (eng: MuxEngine, ...frames: Uint8Array[]) => { for (const f of frames) eng.receive(f); };

class Clock implements MuxClock {
  time = 0;
  private next = 0;
  readonly tasks = new Map<number, { at: number; callback: () => void }>();
  now(): number { return this.time; }
  setTimeout(callback: () => void, ms: number): () => void {
    const id = ++this.next;
    this.tasks.set(id, { at: this.time + ms, callback });
    return () => { this.tasks.delete(id); };
  }
  advance(ms: number): void {
    const target = this.time + ms;
    for (let budget = 100_000; ;) {
      const next = [...this.tasks].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      if (--budget === 0) throw new Error("Timer did not quiesce");
      this.time = next[1].at; this.tasks.delete(next[0]); next[1].callback();
    }
    this.time = target;
  }
}

interface Trace { readonly side: "client" | "server"; readonly type: MuxFrame["type"]; readonly id: number; readonly flags: number; readonly bytes: number; readonly value?: bigint; }
interface PairOptions { readonly onHttp?: (stream: HttpStream) => void; readonly onWs?: (stream: WsStream) => void; readonly wireMode?: "binary" | "base64"; readonly trace?: boolean; readonly authenticate?: boolean; }
const engines: MuxEngine[] = [];
afterEach(() => { for (const engine of engines.splice(0)) engine.carrierLost(); });

function pair(options: PairOptions = {}) {
  const clock = new Clock();
  const traces: Trace[] = [], http: HttpStream[] = [], ws: WsStream[] = [], closes: { side: string; code: number }[] = [], errors: MuxProtocolError[] = [];
  const held: { side: "client" | "server"; bytes: Uint8Array }[] = [];
  const hold = { client: false, server: false }, calls = { client: 0, server: 0 }, seen = { client: [] as MuxFrame[], server: [] as MuxFrame[] };
  const peaks = { buffered: 0, queued: 0, inbound: 0, bulk: 0, ordinary: 0, control: 0 };
  let client!: MuxEngine, server!: MuxEngine;
  let intercept: ((side: "client" | "server", frame: MuxFrame) => void | Promise<void>) | undefined;
  const wireCost = (bytes: Uint8Array) => options.wireMode === "base64" ? Math.ceil((bytes.length + 24) / 3) * 4 : bytes.length + 24;
  const sample = () => {
    for (const { stats: s } of [client, server]) {
      peaks.buffered = Math.max(peaks.buffered, s.bufferedBytes); peaks.queued = Math.max(peaks.queued, s.queuedBytes);
      peaks.inbound = Math.max(peaks.inbound, s.inboundBytes); peaks.bulk = Math.max(peaks.bulk, s.bulkFlightBytes);
      peaks.ordinary = Math.max(peaks.ordinary, s.ordinaryFlightBytes); peaks.control = Math.max(peaks.control, s.controlFlightBytes);
    }
  };
  const make = (role: "client" | "server") => new MuxEngine({
    role, clock, outboundWireByteLength: wireCost, routingOverhead: options.authenticate === false ? 0 : 12, maxWireMessageBytes: 32 * KiB,
    send: async (bytes) => {
      clock.advance(1); calls[role]++;
      const decoded = decodeFrame(bytes);
      if (options.trace !== false) traces.push({ side: role, type: decoded.type, id: decoded.stream_id, flags: decoded.flags, bytes: bytes.length, ...(typeof decoded.payload === "bigint" ? { value: decoded.payload } : {}) });
      const stopped = intercept?.(role, decoded);
      if (stopped) await stopped;
      if (hold[role]) held.push({ side: role, bytes }); else (role === "client" ? server : client).receive(bytes);
      sample();
    },
    close: (code) => { closes.push({ side: role, code }); }, onClose: (error) => { errors.push(error); },
    onSession: (f) => { seen[role].push(f); }, onHttp: (s) => { http.push(s); options.onHttp?.(s); }, onWs: (s) => { ws.push(s); options.onWs?.(s); },
    requestTimeoutMs: () => 0,
  });
  client = make("client"); server = make("server"); engines.push(client, server);
  if (options.authenticate !== false) { client.authenticate(device); server.authenticate(device); }
  return {
    client, server, clock, traces, http, ws, hold, held, calls, peaks, closes, errors, seen, sample,
    intercept(callback: typeof intercept) { intercept = callback; },
    async flush() {
      for (let budget = 10_000; ;) {
        if (--budget === 0) throw new Error("Sender/receipt loop did not quiesce");
        await Promise.all([client.flush(), server.flush()]);
        if (client.senderIdle && server.senderIdle) break;
      }
      sample();
    },
    release() { for (const e of held.splice(0)) (e.side === "client" ? server : client).receive(e.bytes); },
  };
}
type Pair = ReturnType<typeof pair>;

function endpoint(role: "client" | "server" = "client", overrides: Partial<MuxOptions> = {}) {
  const clock = new Clock(), sent: MuxFrame[] = [], closes: number[] = [], errors: MuxProtocolError[] = [], http: HttpStream[] = [], ws: WsStream[] = [];
  const engine = new MuxEngine({
    role, clock, send: async (bytes) => { sent.push(decodeFrame(bytes)); }, close: (code) => { closes.push(code); },
    outboundWireByteLength: (bytes) => bytes.length + 24, routingOverhead: 0, maxWireMessageBytes: 32 * KiB,
    onClose: (e) => { errors.push(e); }, onHttp: (s) => { http.push(s); }, onWs: (s) => { ws.push(s); }, requestTimeoutMs: () => 0, ...overrides,
  });
  engines.push(engine); engine.authenticate(device);
  return { engine, clock, sent, closes, errors, http, ws };
}
type Endpoint = ReturnType<typeof endpoint>;

async function tick(t: Pair | Endpoint, ms: number) { t.clock.advance(ms); await ("engine" in t ? t.engine.flush() : t.flush()); }
async function download(e: Endpoint, method: "GET" | "HEAD" = "GET") { const s = e.engine.openHttp({ method, target: "/file", headers: [], body: "none" }); await e.engine.flush(); return s; }
async function openGet(p: Pair, target = "/file") { const local = get(p.client, target); await p.flush(); return { local, remote: required(p.http.at(-1)) }; }
async function openPost(p: Pair, target = "/upload", list: HeaderList = []) { const local = post(p.client, target, list); await p.flush(); return { local, remote: required(p.http.at(-1)) }; }
async function socket(p: Pair, target = "/ws") {
  const local = p.client.openWs({ target, headers: [], protocols: ["ovis"] });
  await p.flush();
  const remote = required(p.ws.at(-1)); remote.accept("ovis"); await p.flush();
  return { local, remote };
}
const watchClose = (s: WsStream) => { const closed: WsClose[] = []; s.onClose = (e) => { closed.push(e); }; return closed; };
const onceClose = (s: WsStream) => { const d = deferred<WsClose>(); s.onClose = d.resolve; return d.promise; };
const expectIdle = (p: Pair) => { expect([p.errors, p.client.stats.streams, p.server.stats.streams]).toEqual([[], 0, 0]); };
const lastPing = (e: Endpoint) => required(e.sent.filter((f): f is Extract<MuxFrame, { type: typeof FrameType.PING }> => f.type === FrameType.PING).at(-1));

function source(length: number, chunkSize = 64 * KiB) {
  let offset = 0, cancelled = 0;
  const hasher = new Bun.CryptoHasher("sha256");
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset === length) { controller.close(); return; }
      const chunk = u8(Math.min(length - offset, chunkSize));
      for (let i = 0; i < chunk.length; i++) chunk[i] = (offset + i * 31) & 255;
      offset += chunk.length; hasher.update(chunk); controller.enqueue(chunk);
    },
    cancel() { cancelled++; },
  }, { highWaterMark: 0 });
  return { body, digest: () => hasher.digest("hex"), produced: () => offset, cancelled: () => cancelled };
}
async function digest(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader(), hash = new Bun.CryptoHasher("sha256");
  let bytes = 0;
  for (let next = await reader.read(); !next.done; next = await reader.read()) { bytes += next.value.length; hash.update(next.value); }
  return { bytes, digest: hash.digest("hex") };
}
async function text(body: ReadableStream<Uint8Array>): Promise<string> {
  const reader = body.getReader(), decoder = new TextDecoder();
  let result = "";
  for (let next = await reader.read(); !next.done; next = await reader.read()) result += decoder.decode(next.value, { stream: true });
  return result + decoder.decode();
}
async function startImageUpload(p: Pair, length: number, chunk: number) {
  const local = post(p.client, "/api/pane/image", [["content-type", "application/json"]]);
  const generated = source(length, chunk), sending = outcome(local.sendBody(generated.body));
  await p.flush();
  const remote = required(p.http[0]); remote.accept();
  return { local, remote, generated, sending };
}

describe("stream IDs and retirement", () => {
  it("allocates IDs at selection, consumes refused IDs, and cancels before OPEN without an ID", async () => {
    const p = pair();
    const cancelled = get(p.client, "/cancelled"), bulk = get(p.client, "/file");
    const interactive = p.client.openWs({ target: "/ws?machine_id=pc", headers: [], protocols: [] });
    expect(cancelled.id).toBeUndefined();
    cancelled.reset(); await p.flush();
    expect([interactive.id, bulk.id]).toEqual([1, 3]);
    required(p.ws[0]).reset("refused"); await p.flush();
    const next = get(p.client, "/next"); await p.flush();
    expect([next.id, p.server.stats.lastOpenId]).toEqual([5, 5]);
  });
  it.each(["duplicate", "skipped", "even", "high-bit", "future"] as const)("rejects %s stream IDs", async (bad) => {
    const e = endpoint("server");
    e.engine.receive(open(1));
    const bytes = bad === "future" ? data(3, 1) : open(bad === "skipped" ? 5 : 1);
    if (bad === "even" || bad === "high-bit") new DataView(bytes.buffer).setUint32(4, bad === "even" ? 2 : 0x80000001);
    e.engine.receive(bytes); await e.engine.flush();
    expect([e.errors[0]?.code, e.closes]).toEqual(["protocol_error", [4000]]);
  });
  it("exhausts the last ID with GOAWAY and never wraps", async () => {
    const e = endpoint();
    Reflect.set(e.engine, "lastOpenId", 0x7ffffffd);
    const last = get(e.engine, "/last"); await e.engine.flush();
    expect([last.id, e.sent.find((f) => f.type === FrameType.GOAWAY)?.payload]).toEqual([0x7fffffff, { code: "id_exhausted", last_open_id: 0x7fffffff, drain_ms: 5000 }]);
    expect(() => get(e.engine, "/wrapped")).toThrow();
  });
  it("retains unread END and pending cleanup, then discards retired stream traffic", async () => {
    const e = endpoint(), stream = await download(e), cleanup = deferred<void>();
    stream.onDispose = () => cleanup.promise;
    recv(e.engine, headers(1), data(1, 3), end(1));
    expect([e.engine.stats.streams, (await digest(stream.body)).bytes, e.engine.stats.streams]).toEqual([1, 3, 1]);
    cleanup.resolve(); await cleanup.promise;
    expect(e.engine.stats.streams).toBe(0);
    const before = e.engine.stats.receivedFrames;
    recv(e.engine, data(1, 5), credit(1, 900n), end(1), wsClose(1, 1000, "", true));
    await e.engine.flush();
    expect([e.engine.stats.streams, e.engine.stats.inboundBytes, e.engine.stats.receivedFrames, e.errors]).toEqual([0, 0, before + 4n, []]);
  });
  it("RESET aborts cleanup once and drops crossing frames without new credit", async () => {
    const p = pair(), { local: stream, remote } = await openPost(p);
    let disposed = 0;
    remote.onDispose = () => { disposed++; };
    remote.accept(); await p.flush();
    remote.reset(); remote.reset(); await p.flush();
    const frames = p.server.stats.receivedFrames, id = required(stream.id);
    recv(p.server, data(id, 20), credit(id, U64_MAX), end(id));
    await p.flush();
    expect([disposed, p.server.stats.receivedFrames, p.server.stats.streams, p.server.stats.queuedBytes]).toEqual([1, frames + 3n, 0, 0]);
  });
});

describe("HTTP lifecycle", () => {
  it("streams a digest-equal 200 MiB generated download with bounded buffering", async () => {
    const p = pair({ trace: false }), { local, remote } = await openGet(p, "/large-file");
    const generated = source(200 * MiB), reading = digest(local.body);
    remote.headers(200, [["content-length", String(200 * MiB)]]);
    await remote.sendBody(generated.body);
    const result = await reading; await p.flush();
    expect([result, p.errors]).toEqual([{ bytes: 200 * MiB, digest: generated.digest() }, []]);
    expect(p.peaks.inbound).toBeLessThanOrEqual(LIMITS_V1.http_window_bytes);
    expect(p.peaks.queued).toBeLessThanOrEqual(64 * KiB);
    expect(p.peaks.buffered).toBeLessThan(32 * MiB);
    expect(p.peaks.bulk).toBeLessThanOrEqual(MUX_FLIGHT.bulk);
    console.log(`streaming: bytes=${result.bytes} sha256=${result.digest} peak_buffered=${p.peaks.buffered} peak_inbound=${p.peaks.inbound}`);
  }, 120_000);
  it("supports full duplex response before upload completes", async () => {
    const p = pair(), { local, remote } = await openPost(p, "/duplex");
    remote.accept(); remote.headers(200);
    const reqReader = remote.body.getReader(), resReader = local.body.getReader();
    const reqRead = reqReader.read(), resRead = resReader.read();
    await Promise.all([local.write(new Uint8Array([1, 2])), remote.write(new Uint8Array([3, 4]))]);
    expect([(await reqRead).value, (await resRead).value, local.endedOut, remote.endedOut]).toEqual([new Uint8Array([1, 2]), new Uint8Array([3, 4]), false, false]);
    local.end(); await p.flush(); remote.end(); await p.flush();
    expect([(await reqReader.read()).done, (await resReader.read()).done]).toEqual([true, true]);
  });
  it.each([false, true])("keeps an early rejection readable (accepted=%p)", async (accepted) => {
    const p = pair(), { local, remote } = await openPost(p, "/reject", [["content-length", "999999"]]);
    let stopped = 0;
    local.onUploadStopped = () => { stopped++; };
    if (accepted) {
      remote.accept();
      const read = remote.body.getReader().read();
      await local.write(u8(1234));
      expect((await read).value?.length).toBe(1234);
    }
    const pending = outcome(local.write(u8(100)));
    remote.stopRequest(); remote.headers(403);
    const reading = text(local.body);
    await remote.write(utf8("rejected")); remote.end(); await pending;
    expect(await reading).toBe("rejected");
    await p.flush();
    expect([stopped, local.response?.status, p.errors, p.client.stats.streams]).toEqual([1, 403, [], 0]);
  });
  it("streams a response producer after stopping the upload", async () => {
    const p = pair(), { local, remote } = await openPost(p, "/early");
    const generated = source(10), reading = outcome(digest(local.body));
    remote.stopRequest(); remote.headers(403, [["content-length", "10"]]);
    await remote.sendBody(generated.body);
    expect([generated.produced(), await reading]).toEqual([10, { bytes: 10, digest: generated.digest() }]);
    await p.flush(); expect(p.errors).toEqual([]);
  });
  it("keeps queued response CREDIT when STOP interrupts an upload", async () => {
    const p = pair(), { local, remote } = await openPost(p, "/early");
    remote.headers(200); await remote.write(u8(10)); await p.flush();
    const entered = deferred<void>(), release = deferred<void>();
    p.intercept((side, f) => { if (side === "client" && f.type === FrameType.PING) { entered.resolve(); return release.promise; } });
    p.client.ping(); await entered.promise;
    try {
      const reader = local.body.getReader();
      expect([(await reader.read()).value?.length, local.granted]).toEqual([10, 0n]);
      remote.stopRequest(); await p.server.flush();
      expect(local.stopped).toBe(true);
      release.resolve(); await p.flush();
      expect([remote.peerConsumed, local.granted]).toEqual([10n, 10n]);
      const reading = reader.read(); await remote.write(u8(1));
      expect((await reading).value?.length).toBe(1);
      remote.end(); await p.flush();
      expect([(await reader.read()).done, p.errors]).toEqual([true, []]);
    } finally { release.resolve(); }
  });
  it.each(["before", "during", "after"] as const)("accepts STOP %s normal END without double completion", async (order) => {
    const p = pair(), { local, remote } = await openPost(p, "/stop", [["content-length", "0"]]);
    remote.accept(); await p.flush();
    if (order === "before") remote.stopRequest();
    local.end();
    if (order === "during") remote.stopRequest();
    await p.flush();
    if (order === "after") remote.stopRequest();
    remote.headers(204); remote.end(); await p.flush();
    expect([(await digest(local.body)).bytes, p.errors, p.server.stats.streams, p.traces.filter((f) => f.side === "client" && f.type === FrameType.HTTP_END).length]).toEqual([0, [], 0, 1]);
  });
  it("rejects unsolicited STOPPED END and never calls it successful EOF", async () => {
    const e = endpoint("server");
    e.engine.receive(open(1, "http", "/post", "POST", "stream"));
    const stream = required(e.http[0]); stream.accept();
    const reading = outcome(digest(stream.body));
    e.engine.receive(end(1, 1)); await e.engine.flush();
    expect(await reading).toBeInstanceOf(MuxStreamError);
    expect(e.sent.find((f) => f.type === FrameType.RESET)?.payload).toEqual({ code: "stream_protocol_error", message: "" });
  });
  it.each([["GET", 200, undefined], ["GET", 200, "0"], ["HEAD", 200, "100"], ["GET", 204, undefined], ["GET", 205, "0"], ["GET", 304, "100"]] as const)(
    "handles %s %i body semantics with length %p",
    async (method, status, length) => {
      const e = endpoint(), stream = await download(e, method);
      recv(e.engine, headers(1, status, length === undefined ? [] : [["content-length", length]]), end(1, 0, [["etag", "trailer"]]));
      expect([(await digest(stream.body)).bytes, stream.trailers, e.errors]).toEqual([0, [["etag", "trailer"]], []]);
    },
  );
  it("preserves binary bytes, duplicate legal headers, and split SSE bytes", async () => {
    const e = endpoint(), stream = await download(e), wire = utf8(":heartbeat\r\ndata: \uD55C\nid: 1\n\n");
    e.engine.receive(headers(1, 200, [["content-type", "text/event-stream"], ["cache-control", "no-cache"], ["cache-control", "no-transform"]]));
    const reading = text(stream.body);
    for (const byte of wire) e.engine.receive(frame({ type: FrameType.HTTP_DATA, flags: 0, stream_id: 1, payload: new Uint8Array([byte]) }));
    e.engine.receive(end(1));
    expect([await reading, stream.response?.headers.length]).toEqual([new TextDecoder().decode(wire), 3]);
  });
  it.each(["short", "long", "missing END", "no body status", "HEAD data", "nine informational", "duplicate final"] as const)("errors %s rather than producing successful EOF", async (problem) => {
    const e = endpoint(), stream = await download(e, problem === "HEAD data" ? "HEAD" : "GET"), reading = outcome(digest(stream.body));
    if (problem === "nine informational") for (let i = 0; i < 9; i++) e.engine.receive(headers(1, 103));
    else {
      recv(e.engine, headers(1, problem === "no body status" ? 204 : 200, [["content-length", problem === "short" ? "2" : "1"]]), problem === "duplicate final" ? headers(1) : data(1, problem === "long" ? 2 : 1));
      if (problem === "missing END") e.engine.carrierLost(); else e.engine.receive(end(1));
    }
    await e.engine.flush();
    expect(await reading).toBeInstanceOf(MuxStreamError);
  });
  it("allows eight informational responses followed by one final response", async () => {
    const e = endpoint(), stream = await download(e);
    for (let i = 0; i < 8; i++) e.engine.receive(headers(1, 103));
    recv(e.engine, headers(1, 200, [["content-length", "1"], ["content-length", "1"]]), data(1, 1), end(1));
    expect([(await digest(stream.body)).bytes, e.errors]).toEqual([1, []]);
  });
  it("rejects conflicting lengths and forbidden hop-by-hop metadata at the boundary", async () => {
    for (const fields of [[["content-length", "1"], ["content-length", "2"]], [["transfer-encoding", "chunked"]], [["authorization", "forged"]]] as const) {
      const e = endpoint(); await download(e);
      const payload = utf8(JSON.stringify({ status: 200, headers: fields })), bytes = u8(payload.length + 8);
      bytes.set([1, FrameType.HTTP_HEADERS, 0, 0, 0, 0, 0, 1]); bytes.set(payload, 8);
      e.engine.receive(bytes); await e.engine.flush();
      expect(e.errors[0]?.code).toBe("protocol_error");
    }
  });
});

describe("request ceiling", () => {
  it.each([false, true].flatMap((d) => ([-1, 0, 1] as const).map((delta) => [d, delta] as const)))(
    "declared=%p length at 64 MiB %i",
    async (declared, delta) => {
      const p = pair({ trace: false }), length = 64 * MiB + delta;
      const local = post(p.client, "/upload", declared ? [["content-length", String(length)]] : []);
      const generated = source(length), sending = outcome(local.sendBody(generated.body)), response = digest(local.body);
      await p.flush();
      const remote = p.http[0];
      if (remote) {
        remote.accept();
        const consumed = await outcome(digest(remote.body));
        if (delta <= 0) { expect(consumed).toEqual({ bytes: length, digest: generated.digest() }); remote.headers(204); remote.end(); }
        else expect(consumed).toBeInstanceOf(MuxStreamError);
      }
      await sending;
      expect((await response).bytes).toBe(0);
      await p.flush();
      expect(local.response?.status).toBe(delta > 0 ? 413 : 204);
      if (delta > 0 && declared) expect(generated.produced()).toBeLessThanOrEqual(64 * KiB);
      expectIdle(p);
    },
    120_000,
  );
  it("resets an oversized unknown upload when final headers already went out", async () => {
    const p = pair({ trace: false }), { local, remote } = await openPost(p);
    remote.accept(); remote.headers(200);
    const response = outcome(digest(local.body)), consuming = outcome(digest(remote.body)), sending = outcome(local.sendBody(source(64 * MiB + 1).body));
    expect(await consuming).toBeInstanceOf(MuxStreamError);
    expect(await response).toBeInstanceOf(MuxStreamError);
    await sending;
    expect([local.cancelled, p.errors]).toEqual([true, []]);
  }, 120_000);
});

describe("upload body chunk size", () => {
  it.each([[3 * MiB, 3 * MiB], [3 * MiB + 1, 3 * MiB + 1], [6 * MiB, 6 * MiB], [6 * MiB, 64 * KiB]] as const)(
    "streams %i bytes in %i-byte chunks without tripping the 3 MiB nonterminal queue (#4476)",
    async (length, chunk) => {
      const p = pair({ trace: false }), { local, remote, generated, sending } = await startImageUpload(p, length, chunk);
      expect(await digest(remote.body)).toEqual({ bytes: length, digest: generated.digest() });
      remote.headers(200); remote.end(); await sending;
      expect((await digest(local.body)).bytes).toBe(0);
      await p.flush();
      expect(local.response?.status).toBe(200);
      expect(p.peaks.queued).toBeLessThanOrEqual(WS_CONTINUATION_CAPACITY);
      expectIdle(p);
    },
    60_000,
  );
  it("stops mid-chunk cleanly when the server rejects a large single-chunk upload early (#4476)", async () => {
    const p = pair({ trace: false }), { local, remote, sending } = await startImageUpload(p, 6 * MiB, 6 * MiB), response = digest(local.body);
    expect((await remote.body.getReader().read()).done).toBe(false);
    await p.flush(); expect(local.getBufferedAmount()).toBeGreaterThan(0);
    remote.stopRequest(); remote.headers(413); remote.end();
    expect([await sending, (await response).bytes]).toEqual([undefined, 0]);
    await p.flush(); expect([local.response?.status, local.cancelled]).toEqual([413, false]); expectIdle(p);
  });
});

it("keeps uploading a single-chunk body after early 204 headers (#4476)", async () => {
  const p = pair({ trace: false }), size = 4 * WS_CONTINUATION_CAPACITY, { local, remote, sending } = await startImageUpload(p, size, size);
  const reader = remote.body.getReader(), first = await reader.read();
  expect(first.done).toBe(false);
  remote.headers(204);
  let bytes = first.value?.length ?? 0;
  for (let next = await reader.read(); !next.done; next = await reader.read()) bytes += next.value.length;
  remote.end();
  expect([bytes, await sending]).toEqual([size, undefined]);
  await p.flush(); expect(local.response?.status).toBe(204); expectIdle(p);
});

describe("WebSockets", () => {
  it.each([0, 1, 16372, 16373, 65536, 65537, MiB])("reassembles %i bytes with whole-message credit", async (length) => {
    const p = pair(), { local, remote } = await socket(p), message = deferred<string | Uint8Array>(), accepted = deferred<void>();
    remote.onMessage = (value) => { message.resolve(value); return accepted.promise; };
    const bytes = u8(length).fill(0xa5);
    local.send(bytes);
    expect([await message.promise, remote.consumed]).toEqual([bytes, 0n]);
    accepted.resolve(); await p.flush();
    expect([remote.consumed, local.peerConsumed, p.traces.filter((f) => f.side === "client" && f.type === FrameType.WS_DATA).length])
      .toEqual([BigInt(length), BigInt(length), length === MiB ? 65 : length <= WS_START_CAPACITY ? 1 : Math.ceil((length - WS_START_CAPACITY) / 16376) + 1]);
  });
  it("detects the 64 KiB-window WS credit deadlock counterexample", async () => {
    const p = pair(), { local, remote } = await socket(p);
    let delivered = 0; remote.onMessage = () => { delivered++; };
    local.sendWindow = 64 * KiB; local.send(u8(MiB)); await p.flush();
    expect(delivered).toBe(0); expect(local.sent).toBeGreaterThan(0n); expect(local.sent).toBeLessThanOrEqual(65536n); expect(local.queuedBytes).toBeGreaterThan(0);
    await tick(p, 30_000);
    expect([local.cancelled, p.traces.some((f) => f.type === FrameType.RESET)]).toEqual([true, true]);
    console.log(`deadlock counterexample: window=65536 delivered=${delivered} cancelled=${local.cancelled}`);
  });
  it("preserves empty text and split UTF-8 text", async () => {
    const p = pair(), { local, remote } = await socket(p), values: (string | Uint8Array)[] = [], complete = deferred<void>();
    remote.onMessage = (v) => { values.push(v); if (values.length === 2) complete.resolve(); };
    local.send(""); local.send("a".repeat(16371) + "\uD55C");
    await complete.promise; expect(values).toEqual(["", "a".repeat(16371) + "\uD55C"]);
  });
  it.each(["continuation", "repeated START", "premature END", "excess length", "invalid UTF-8", "oversize"] as const)(
    "rejects WS %s without exposing a partial message",
    async (bad) => {
      const p = pair(), { local, remote } = await socket(p), closed = watchClose(remote);
      let delivered = 0; remote.onMessage = () => { delivered++; };
      p.hold.server = true;
      const id = required(local.id), start = wsData(id, 1, { total_message_bytes: 3, data: new Uint8Array([1]) });
      if (bad !== "continuation" && bad !== "invalid UTF-8" && bad !== "oversize") p.server.receive(start);
      if (bad === "repeated START") p.server.receive(start);
      else if (bad === "invalid UTF-8") p.server.receive(wsData(id, 7, { total_message_bytes: 1, data: new Uint8Array([0xff]) }));
      else if (bad === "oversize") { const b = start.slice(); new DataView(b.buffer).setUint32(8, MiB + 1); p.server.receive(b); }
      else p.server.receive(wsData(id, 2, { data: u8(bad === "excess length" ? 4 : 1) }));
      await p.flush();
      expect(delivered).toBe(0);
      if (bad === "invalid UTF-8" || bad === "oversize") expect([closed[0]?.code, p.server.active]).toEqual([bad === "invalid UTF-8" ? 1007 : 1009, true]);
      else expect(remote.cancelled).toBe(true);
    },
  );
  it("carries a message over 1 MiB to a peer that takes large messages, crediting it as it arrives", async () => {
    const p = pair(); p.client.receiveLargeMessages(); p.server.sendLargeMessages();
    const { local, remote } = await socket(p), reserved = p.client.stats.reservedBytes, received = deferred<string | Uint8Array>();
    local.onMessage = received.resolve;
    const snapshot = "한".repeat(600_000);
    expect(remote.send(snapshot)).toBeGreaterThan(0);
    expect(await received.promise).toBe(snapshot);
    await p.flush();
    expect([p.client.stats.reservedBytes, p.client.stats.inboundBytes, remote.getBufferedAmount()]).toEqual([reserved, 0, 0]);
    expect(remote.send(u8(MAX_LARGE_WS_MESSAGE_BYTES))).toBeGreaterThan(0);
    expect(remote.send(u8(MiB))).toBeGreaterThan(0);
    expect(remote.live).toBe(true);
    const closed = onceClose(local);
    expect(remote.send(u8(MAX_LARGE_WS_MESSAGE_BYTES + 1))).toBe(0);
    expect([(await closed).code, p.closes]).toEqual([1009, []]);
  });
  it("keeps the 1 MiB cap toward a peer that did not offer large messages", async () => {
    const p = pair(); p.client.receiveLargeMessages();
    const { local, remote } = await socket(p), closed = onceClose(local);
    expect(remote.send(u8(MiB + 1))).toBe(0);
    expect([(await closed).code, p.closes]).toEqual([1009, []]);
  });
  it("closes a large message with 1009 when its reservation would pass the receive bound", async () => {
    const p = pair(); p.client.receiveLargeMessages(); p.server.sendLargeMessages();
    const sockets = [];
    for (let i = 0; i < LIMITS_V1.max_ws_streams; i++) sockets.push(await socket(p));
    for (let i = 0; i < 4; i++) get(p.client, "/api/held");
    await p.flush();
    const { local, remote } = required(sockets[0]);
    let delivered = 0; local.onMessage = () => { delivered++; };
    const closed = onceClose(local);
    remote.send(u8(MAX_LARGE_WS_MESSAGE_BYTES));
    expect((await closed).code).toBe(1009);
    await p.flush();
    expect([delivered, p.client.active]).toEqual([0, true]);
    expect(p.client.stats.reservedBytes).toBeLessThanOrEqual(MUX_RECEIVE_RESERVATION_BYTES);
  });
  it.each([1000, 1008, 1012, 3000, 4008])("passes through close %i on the virtual socket", async (code) => {
    const p = pair(), { local, remote } = await socket(p), closed = onceClose(local);
    remote.close(code, "closed", code === 4008);
    expect(await closed).toEqual({ code, reason: "closed", clean: code !== 4008 });
    await p.flush(); expect(p.closes).toEqual([]);
  });
  it("drains accepted messages before simultaneous graceful close", async () => {
    const p = pair(), { local, remote } = await socket(p), messages: string[] = [], closed: WsClose[] = [];
    local.onMessage = remote.onMessage = (v) => { messages.push(String(v)); };
    local.onClose = remote.onClose = (e) => { closed.push(e); };
    local.send("out"); remote.send("back"); local.close(); remote.close(); await p.flush();
    expect([messages.sort(), closed.length, closed.every((e) => e.clean)]).toEqual([["back", "out"], 2, true]);
  });
  it("aborts a blocked drain at five seconds without touching other streams", async () => {
    const p = pair(), { local, remote } = await socket(p), closed = watchClose(local);
    remote.onMessage = () => deferred<void>().promise;
    local.send(u8(MiB)); await p.flush(); local.send("unsent"); local.close(1000, "drain"); await p.flush();
    p.clock.advance(4999); expect(closed).toHaveLength(0);
    await tick(p, 1);
    expect([closed[0]?.clean, local.queuedBytes, p.client.active]).toEqual([false, 0, true]);
  });
  it("fails a missing close exchange at five seconds without a successful close", async () => {
    const e = endpoint(), local = e.engine.openWs({ target: "/ws", headers: [], protocols: [] });
    await e.engine.flush();
    e.engine.receive(frame({ type: FrameType.WS_ACCEPT, flags: 0, stream_id: 1, payload: { protocol: null, headers: [] } }));
    const closed = watchClose(local);
    local.close(); await e.engine.flush();
    e.clock.advance(4999); expect(closed).toHaveLength(0);
    await tick(e, 1);
    expect([closed, e.engine.active]).toEqual([[{ code: 1006, reason: "", clean: false }], true]);
  });
  it("does not credit a late message completion after an abort during cleanup", async () => {
    const p = pair(), { local, remote } = await socket(p), entered = deferred<void>(), delivered = deferred<void>(), cleanup = deferred<void>();
    remote.onMessage = () => { entered.resolve(); return delivered.promise; };
    remote.onDispose = () => cleanup.promise;
    local.send("input"); await entered.promise;
    p.hold.client = true; remote.close(); await p.flush();
    p.hold.server = true; p.server.receive(wsClose(required(remote.id), 4008, "stalled", true));
    expect(remote.cleanupPending).toBe(1);
    delivered.resolve(); await delivered.promise;
    expect([remote.inboundBytes, remote.pendingInbound, remote.consumed]).toEqual([0, 0, 0n]);
    cleanup.resolve(); await cleanup.promise;
    expect([remote.retired, p.server.stats.reservedBytes]).toEqual([true, 0]);
  });
  it("enforces close reason and reserved code bounds", async () => {
    const p = pair(), { local } = await socket(p);
    for (const code of [1004, 1005, 1006, 1015, 2999]) expect(() => local.close(code)).toThrow(MuxProtocolError);
    expect(() => local.close(1000, "a".repeat(124))).toThrow(MuxProtocolError);
    local.close(1000, "a".repeat(123)); await p.flush(); expect(p.errors).toEqual([]);
  });
  it("maps rejected upgrades to a streaming HTTP body and the HTTP window", async () => {
    const p = pair(), local = p.client.openWs({ target: "/not-a-websocket", headers: [], protocols: [] });
    await p.flush();
    const rejected = required(p.ws[0]).reject(403); await p.flush();
    const reading = text(required(local.rejection).body);
    await rejected.write(utf8("no upgrade")); rejected.end();
    expect([await reading, local.rejection?.receiveWindow]).toEqual(["no upgrade", LIMITS_V1.http_window_bytes]);
    expect(() => local.send("forbidden")).toThrow();
  });
});

describe("credit and receipts", () => {
  it.each(["client", "server"] as const)("over-credit DATA closes the %s session", async (role) => {
    const e = endpoint(role);
    let stream: HttpStream;
    if (role === "client") { stream = await download(e); e.engine.receive(headers(1)); }
    else { e.engine.receive(open(1, "http", "/upload", "POST", "stream")); stream = required(e.http[0]); stream.accept(); await e.engine.flush(); }
    for (let rem = LIMITS_V1.http_window_bytes; rem > 0;) { const size = Math.min(rem, WS_CONTINUATION_CAPACITY); e.engine.receive(data(1, size)); rem -= size; }
    expect([stream.received, e.engine.active]).toEqual([BigInt(LIMITS_V1.http_window_bytes), true]);
    e.engine.receive(data(1, 1)); await e.engine.flush();
    const error = e.sent.find((f) => f.type === FrameType.SESSION_ERROR);
    expect([error?.type === FrameType.SESSION_ERROR && error.payload.code, e.closes, e.engine.stats.inboundBytes]).toEqual(["flow_control_error", [4000], 0]);
    console.log(`over-credit DATA: role=${role} received=${LIMITS_V1.http_window_bytes} attempted=${LIMITS_V1.http_window_bytes + 1} SESSION_ERROR=${error?.type === FrameType.SESSION_ERROR ? error.payload.code : "MISSING"} close=${e.closes.join(",")}`);
  });
  it("accounts CREDIT only on read and only once for stale or duplicate values", async () => {
    const p = pair(), { local, remote } = await openGet(p);
    remote.headers(200); await remote.write(u8(100)); await p.flush();
    expect([remote.peerConsumed, local.consumed]).toEqual([0n, 0n]);
    expect((await local.body.getReader().read()).value?.length).toBe(100);
    await p.flush(); expect(remote.peerConsumed).toBe(100n);
    p.hold.server = true; recv(p.server, credit(1, 100n), credit(1, 50n)); await p.flush();
    expect(remote.peerConsumed).toBe(100n);
    p.server.receive(credit(1, 101n)); await p.flush();
    expect(p.errors.some((e) => e.code === "flow_control_error")).toBe(true);
  });
  it("does not grant CREDIT until its report is actually committed", async () => {
    const e = endpoint(), local = await download(e);
    recv(e.engine, headers(1), data(1, 10));
    await local.body.getReader().read();
    expect(local.granted <= local.consumed).toBe(true);
    await e.engine.flush(); expect(local.granted).toBe(10n);
  });
  it("enumerates read, CREDIT, duplicate and receipt interleavings", async () => {
    for (const readFirst of [false, true]) for (const receiveReceiptFirst of [false, true]) {
      const e = endpoint(), local = await download(e);
      e.engine.receive(headers(1));
      const reading = readFirst ? local.body.getReader().read() : undefined;
      e.engine.receive(data(1, 11));
      if (receiveReceiptFirst) e.engine.receive(receipt(e.engine.stats.submitted));
      await (reading ?? local.body.getReader().read()); await e.engine.flush();
      if (!receiveReceiptFirst) e.engine.receive(receipt(e.engine.stats.submitted));
      e.engine.receive(receipt(0n)); await e.engine.flush();
      expect([local.received, local.consumed, local.granted, e.errors]).toEqual([11n, 11n, 11n, []]);
    }
  });
  it("rejects u64 overflow instead of wrapping credit counters", async () => {
    const e = endpoint(), local = await download(e);
    local.received = local.consumed = local.granted = U64_MAX;
    recv(e.engine, headers(1), data(1, 1)); await e.engine.flush();
    expect([e.errors[0]?.code, local.received]).toEqual(["flow_control_error", U64_MAX]);
  });
  it("receipt accounting ignores stale values and has no acknowledgement loop", async () => {
    const e = endpoint(); await download(e);
    expect(e.engine.stats.ordinaryFlightBytes).toBeGreaterThan(0);
    e.engine.receive(receipt(1n)); await e.engine.flush();
    expect(e.engine.stats.ordinaryFlightBytes).toBe(0);
    const calls = e.sent.length;
    recv(e.engine, receipt(1n), receipt(0n)); await e.engine.flush();
    expect([e.sent.length, e.engine.stats.receivedFrames]).toEqual([calls, 0n]);
    e.engine.receive(receipt(2n)); await e.engine.flush();
    expect(e.errors[0]?.code).toBe("protocol_error");
  });
  it.each(["binary", "base64"] as const)("slow-relay counterexample bounds %s flight even when sends resolve immediately", async (mode) => {
    const p = pair({ wireMode: mode }), terminal = await socket(p);
    for (let i = 0; i < 2; i++) get(p.client, `/download/${i}`);
    await p.flush();
    const remote = required(p.http[0]);
    for (const s of p.http) s.headers(200);
    await p.flush();
    p.hold.server = true;
    const writing = Promise.all(p.http.map((s) => outcome(s.write(u8(512 * KiB)))));
    await p.flush();
    const wire = (mode === "base64" ? Math.ceil((16384 + 24) / 3) * 4 : 16384 + 24) + 12;
    expect(p.held).toHaveLength(Math.floor(MUX_FLIGHT.bulk / wire));
    expect(p.server.stats.bulkFlightBytes).toBeLessThanOrEqual(MUX_FLIGHT.bulk);
    expect(p.server.stats.bulkFlightBytes).toBeGreaterThan(MUX_FLIGHT.bulk - wire);
    expect(remote.queuedBytes).toBeGreaterThan(0);
    const calls = p.calls.server; await p.server.flush(); expect(p.calls.server).toBe(calls);
    terminal.remote.send(u8(WS_START_CAPACITY)); p.server.ping(); await p.flush();
    expect([p.held.some((e) => decodeFrame(e.bytes).type === FrameType.WS_DATA), p.held.some((e) => decodeFrame(e.bytes).type === FrameType.PING)]).toEqual([true, true]);
    expect(p.server.stats.ordinaryFlightBytes).toBeLessThanOrEqual(MUX_FLIGHT.ordinary);
    expect(p.server.stats.bulkFlightBytes).toBeLessThanOrEqual(MUX_FLIGHT.bulk);
    p.server.carrierLost(); await writing;
  });
  it("refuses transport overhead that cannot fit the maximum frame", () => {
    expect(() => endpoint("client", { routingOverhead: 9000 })).toThrow(MuxProtocolError);
    expect(() => endpoint("client", { maxWireMessageBytes: 16384 })).toThrow(MuxProtocolError);
  });
  it("caps control flight while receipts bypass a full control window", async () => {
    const e = endpoint();
    for (let i = 0; i < 1024; i++) e.engine.ping();
    await e.engine.flush();
    const control = e.engine.stats.controlFlightBytes;
    expect(control).toBeLessThanOrEqual(16 * KiB); expect(control).toBeGreaterThan(16 * KiB - 40);
    expect(e.engine.stats.controlQueuedBytes).toBeGreaterThan(0);
    await download(e); expect(e.engine.stats.ordinaryFlightBytes).toBeGreaterThan(0);
    e.engine.receive(pongFrame(1n)); await e.engine.flush();
    expect([e.sent.at(-1)?.type, e.engine.stats.controlFlightBytes]).toEqual([FrameType.RECEIVED, control]);
    expect(e.engine.stats.controlFlightBytes + e.engine.stats.ordinaryFlightBytes).toBeLessThanOrEqual(MUX_FLIGHT.total);
  });
});

describe("scheduling and isolation", () => {
  it("fairness", async () => {
    const p = pair(), terminal = await socket(p); terminal.local.onMessage = () => undefined;
    const sse = get(p.client, "/api/machines/events?pc=1"), bulk1 = get(p.client, "/download/one"), bulk2 = get(p.client, "/download/two"), upload = post(p.client, "/upload");
    await p.flush();
    const byTarget = (prefix: string) => required(p.http.find((s) => s.request.target.startsWith(prefix)));
    const eventSource = byTarget("/api/machines/events"), file1 = byTarget("/download/one"), file2 = byTarget("/download/two"), uploadSink = byTarget("/upload");
    uploadSink.accept(); for (const s of [eventSource, file1, file2]) s.headers(200);
    await p.flush();
    const bodies = [sse, bulk1, bulk2, uploadSink].map((s) => digest(s.body));
    let terminalAcks = 0; terminal.remote.onMessage = () => { terminalAcks++; };
    const start = p.traces.length, writes: Promise<void>[] = [];
    for (let i = 0; i < 128; i++) {
      terminal.remote.send(u8(4096)); terminal.local.send(`{"type":"pty-ack","offset":${i * 4096}}`); writes.push(eventSource.write(u8(4096)));
    }
    writes.push(file1.write(u8(512 * KiB)), file2.write(u8(512 * KiB)), upload.write(u8(512 * KiB)));
    await Promise.all(writes); for (const s of [upload, eventSource, file1, file2]) s.end();
    await Promise.all(bodies); await p.flush();
    const scheduled = p.traces.slice(start).filter((f) => f.side === "server" && (f.type === FrameType.HTTP_DATA || f.type === FrameType.WS_DATA));
    const interactiveIds = [terminal.remote.id, eventSource.id], classes = scheduled.map((f) => interactiveIds.includes(f.id) ? "I" : "B");
    const firstBulk = classes.indexOf("B"), cycle = classes.slice(firstBulk, firstBulk + 30);
    expect(cycle).toEqual(Array.from({ length: 30 }, (_, i) => i % 5 === 0 ? "B" : "I"));
    for (const g of [scheduled.filter((f) => interactiveIds.includes(f.id)).slice(0, 20), scheduled.filter((f) => !interactiveIds.includes(f.id)).slice(0, 10)]) {
      for (let i = 1; i < g.length; i++) expect(g[i]?.id).not.toBe(g[i - 1]?.id);
    }
    expect(p.peaks.bulk).toBeLessThanOrEqual(MUX_FLIGHT.bulk); expect(terminalAcks).toBe(128);
    console.log("fairness: terminal and SSE frames during saturated downloads");
    console.log(scheduled.slice(0, 35).map((f, i) => `${i}: stream=${f.id} ${interactiveIds.includes(f.id) ? f.id === terminal.remote.id ? "terminal" : "SSE" : "download"} bytes=${f.bytes}`).join("\n"));
    console.log(`fairness: cycle=${cycle.join("")} interactive:bulk=4:1 peak_bulk_flight=${p.peaks.bulk}`);
  });
  it("bounds urgent bursts at eight while ordinary work is ready", async () => {
    const e = endpoint("server"); e.engine.receive(open(1));
    const stream = required(e.http[0]); stream.headers(200);
    const writing = outcome(stream.write(u8(100)));
    for (let i = 0; i < 20; i++) e.engine.receive(pingFrame(BigInt(i)));
    await e.engine.flush();
    const firstOrdinary = e.sent.findIndex((f) => f.type === FrameType.HTTP_HEADERS);
    expect(firstOrdinary).toBeLessThanOrEqual(8);
    expect(e.sent.slice(firstOrdinary + 1).findIndex((f) => f.type === FrameType.HTTP_DATA)).toBeLessThanOrEqual(8);
    await writing;
  });
  it("all windows exhausted still permits CREDIT RESET PING PONG CLOSE and RECEIVED", async () => {
    const p = pair(), first = await socket(p), second = await socket(p, "/ws/two"), accepted = deferred<void>();
    first.local.onMessage = first.remote.onMessage = () => accepted.promise;
    first.local.send(u8(MiB)); first.remote.send(u8(MiB)); await p.flush();
    first.local.send("blocked"); first.remote.send("blocked"); await p.flush();
    expect([first.local.sent - first.local.peerConsumed, first.remote.sent - first.remote.peerConsumed]).toEqual([BigInt(MiB), BigInt(MiB)]);
    const start = p.traces.length;
    p.client.ping(); second.local.reset(); accepted.resolve(); await p.flush();
    first.remote.close(4008, "stalled", true); await p.flush();
    const types = p.traces.slice(start).map((f) => f.type);
    for (const type of [FrameType.CREDIT, FrameType.RESET, FrameType.PING, FrameType.PONG, FrameType.WS_CLOSE, FrameType.RECEIVED]) expect(types).toContain(type);
    expect(p.closes).toEqual([]);
  });
  it("terminal queue isolation", async () => {
    const p = pair(), terminal = await socket(p), healthy = await socket(p, "/ws/other");
    terminal.local.onMessage = healthy.local.onMessage = () => undefined;
    const { local: file, remote: remoteFile } = await openGet(p, "/download");
    remoteFile.headers(200);
    const blocked = outcome(remoteFile.write(u8(512 * KiB)));
    terminal.remote.send("terminal keeps flowing"); await p.flush();
    expect(remoteFile.queuedBytes).toBeGreaterThan(0); expect(file.inboundBytes).toBeLessThanOrEqual(LIMITS_V1.http_window_bytes);
    expect(terminal.remote.getBufferedAmount()).toBe(0);
    const output = new OutputWindow();
    expect([OUTPUT_HIGH_BYTES, OUTPUT_LOW_BYTES, OUTPUT_HARD_BYTES, OUTPUT_STALL_MS]).toEqual([256 * KiB, 64 * KiB, MiB, 2000]);
    output.write(OUTPUT_HIGH_BYTES);
    expect([output.check(terminal.remote.getBufferedAmount(), p.clock.now()), output.acknowledged]).toEqual(["pause", 0]);
    p.clock.advance(2000); expect(output.check(terminal.remote.getBufferedAmount(), p.clock.now())).toBe("stop");
    let detached = 0; terminal.remote.onDispose = () => { detached++; };
    const stopped = onceClose(terminal.local);
    terminal.remote.close(4008, "terminal output consumer stalled", true);
    expect([detached, await stopped]).toEqual([1, { code: 4008, reason: "terminal output consumer stalled", clean: false }]);
    healthy.remote.send("still alive"); await p.flush();
    expect([healthy.remote.live, p.server.active, remoteFile.cancelled]).toEqual([true, true, false]);
    remoteFile.reset(); await blocked;
  });
});

describe("limits and liveness", () => {
  it.each([
    ["http", "stream 33", 33, "http", "/api/test", LIMITS_V1.http_window_bytes],
    ["ws", "WS 9", 9, "ws", "/api/test", MiB],
    ["sse", "SSE 5", 5, "http", "/api/machines/events", LIMITS_V1.http_window_bytes],
  ] as const)("refuses %s (%s) without dispatch or leaked reservation", async (kind, _label, count, openKind, target, win) => {
    let dispatched = 0;
    const e = endpoint("server", {
      onHttp: (s) => { dispatched++; if (kind === "sse") s.headers(200, [["content-type", "text/event-stream"]]); },
      onWs: () => { dispatched++; },
    });
    for (let i = 0; i < count; i++) e.engine.receive(open(2 * i + 1, openKind, target));
    await e.engine.flush();
    expect([e.engine.stats.streams, e.sent.some((f) => f.type === FrameType.RESET && f.stream_id === 2 * count - 1 && f.payload.code === "refused"), e.engine.stats.reservedBytes, e.engine.stats.lastOpenId, dispatched])
      .toEqual([count - 1, true, (count - 1) * win, 2 * count - 1, count - 1]);
  });
  it.each(["client", "server"] as const)("reserves bounded mixed receive windows before dispatch on the %s", async (role) => {
    const e = endpoint(role);
    const openStream = (i: number, kind: "http" | "ws") => {
      if (role === "server") e.engine.receive(open(i * 2 + 1, kind));
      else if (kind === "ws") e.engine.openWs({ target: "/ws", headers: [], protocols: [] });
      else get(e.engine, "/file");
    };
    for (let i = 0; i < 8; i++) openStream(i, "ws");
    const httpCount = Math.floor((MUX_RECEIVE_RESERVATION_BYTES - 8 * MiB) / LIMITS_V1.http_window_bytes);
    for (let i = 0; i < httpCount; i++) openStream(i + 8, "http");
    const before = e.engine.stats;
    if (role === "server") openStream(8 + httpCount, "http"); else expect(() => openStream(8 + httpCount, "http")).toThrow(MuxStreamError);
    await e.engine.flush();
    expect([e.engine.stats.streams, e.engine.stats.reservedBytes, e.errors]).toEqual([8 + httpCount, before.reservedBytes, []]);
    expect(e.engine.stats.reservedBytes).toBeLessThanOrEqual(MUX_RECEIVE_RESERVATION_BYTES);
    if (role === "server") expect([e.http.length, e.sent.some((f) => f.type === FrameType.RESET && f.payload.code === "refused")]).toEqual([httpCount, true]);
    expect(2 * MUX_RECEIVE_RESERVATION_BYTES + 4 * MiB + MiB + 64 * KiB + MUX_FLIGHT.total).toBeLessThan(32 * MiB);
  });
  it("reserves one terminal message beyond the nonterminal outgoing cap", async () => {
    const p = pair(), terminal = await socket(p), files = [0, 1, 2, 3].map((i) => get(p.client, `/file/${i}`));
    await p.flush();
    const remote = p.http; p.hold.server = true;
    for (const s of remote) s.headers(200);
    const writes = remote.slice(0, 3).map((s) => outcome(s.write(u8(MiB))));
    expect(p.server.stats.nonterminalQueuedBytes).toBe(3 * MiB);
    const exceeded = outcome(required(remote[3]).write(u8(1)));
    expect(required(remote[3]).cancelled).toBe(true);
    terminal.remote.send(u8(MiB));
    expect([p.server.stats.queuedBytes, terminal.remote.cancelled]).toEqual([4 * MiB, false]);
    p.server.carrierLost(); await Promise.all([...writes, exceeded]);
    expect([p.server.stats.queuedBytes, files.length]).toEqual([0, 4]);
  });
  it("enforces OPEN and frame token buckets with deterministic refill", async () => {
    for (const [e, count, refillMs, make] of [
      [endpoint("server", { onHttp: (s) => s.reset("refused") }), 64, 1000 / 32, (i: number) => open(i * 2 + 1)],
      [endpoint(), 8192, 1000 / 4096, () => receipt(0n)],
    ] as const) {
      for (let i = 0; i < count; i++) e.engine.receive(make(i));
      expect(e.engine.active).toBe(true);
      e.clock.advance(refillMs); e.engine.receive(make(count));
      expect(e.engine.active).toBe(true);
      e.engine.receive(make(count + 1)); await e.engine.flush();
      expect(e.errors[0]?.code).toBe("resource_exhausted");
    }
  });
  it("caps control queue and metadata without retaining unbounded empty messages", async () => {
    const e = endpoint();
    for (let i = 0; i < 5000; i++) e.engine.receive(pingFrame(BigInt(i)));
    await e.engine.flush();
    expect([e.errors[0]?.code, e.engine.stats.controlQueuedBytes]).toEqual(["resource_exhausted", 0]);
    const p = pair(), { local, remote } = await socket(p);
    expect(p.server.retainMetadata(remote, MiB)).toBe(false);
    await p.flush(); expect([remote.cancelled, local.cancelled]).toEqual([true, true]);
  });
  it("times out setup at ten seconds using only the injected clock", async () => {
    const clock = new Clock(), closed: number[] = [];
    const engine = new MuxEngine({ role: "server", clock, send: async () => undefined, close: (c) => { closed.push(c); }, outboundWireByteLength: (b) => b.length + 24, routingOverhead: 0, maxWireMessageBytes: 32 * KiB });
    engines.push(engine);
    clock.advance(9999); expect(closed).toEqual([]);
    clock.advance(1); await engine.flush(); expect(closed).toEqual([4000]);
  });
  it("rejects unauthenticated or mismatched-device OPEN before application dispatch", async () => {
    for (const authenticated of [false, true]) {
      const e = endpoint("server");
      if (!authenticated) Reflect.set(e.engine, "deviceId", undefined);
      const metadata = decodeFrame(open(1));
      if (metadata.type !== FrameType.HTTP_OPEN) throw new Error("Wrong test frame");
      e.engine.receive(frame({ ...metadata, payload: { ...metadata.payload, device_id: authenticated ? "aaaaaaaaaaaaaaaa" : device } }));
      await e.engine.flush(); expect([e.http.length, e.errors[0]?.code]).toEqual([0, "protocol_error"]);
    }
  });
  it("rejects oversized frames and reserved flags before retaining stream state", async () => {
    for (const bytes of [u8(16385), open(1)]) {
      const e = endpoint("server"); bytes[2] = 128; e.engine.receive(bytes); await e.engine.flush();
      expect([e.engine.stats.streams, e.errors[0]?.code]).toEqual([0, "protocol_error"]);
    }
  });
  it("uses the adapter's HTTP route deadline and leaves idle SSE open", async () => {
    const e = endpoint("server", { requestTimeoutMs: (r) => r.target === "/slow" ? 180_000 : 0 });
    recv(e.engine, open(1, "http", "/slow"), open(3, "http", "/api/machines/events")); await e.engine.flush();
    for (let i = 0; i < 9; i++) {
      await tick(e, 20_000);
      const ping = e.sent.filter((f): f is Extract<MuxFrame, { type: typeof FrameType.PING }> => f.type === FrameType.PING).at(-1);
      if (ping) e.engine.receive(pongFrame(ping.payload));
    }
    expect([required(e.http[0]).cancelled, required(e.http[1]).live]).toEqual([true, true]);
  });
  it("pings after twenty idle seconds and requires a matching PONG within sixty", async () => {
    const e = endpoint("server");
    await tick(e, 19_999); expect(e.sent).toHaveLength(0);
    await tick(e, 1);
    e.engine.receive(pongFrame(lastPing(e).payload ^ 1n));
    e.clock.advance(59_999); expect(e.closes).toEqual([]);
    await tick(e, 1); expect(e.errors[0]?.code).toBe("timeout");
  });
  it("measures its keepalive's round trip from the matching PONG only", async () => {
    const e = endpoint("server"); expect(e.engine.rttMs).toBeUndefined();
    await tick(e, 20_000);
    const ping = lastPing(e);
    e.clock.advance(20); e.engine.receive(pongFrame(ping.payload ^ 1n)); expect(e.engine.rttMs).toBeUndefined();
    e.clock.advance(17); e.engine.receive(pongFrame(ping.payload)); expect(e.engine.rttMs).toBe(37);
  });
  it("measures on demand: pings at once and resolves with the round trip, or undefined once closed", async () => {
    const e = endpoint("server"), measured = e.engine.measure(); await e.engine.flush();
    e.clock.advance(12); e.engine.receive(pongFrame(lastPing(e).payload)); expect(await measured).toBe(12);
    const pending = e.engine.measure(); e.engine.carrierLost();
    expect([await pending, await e.engine.measure()]).toEqual([undefined, undefined]);
  });
  it("measures with one probe: a keepalive due meanwhile and a second measure share it, never replace it", async () => {
    const e = endpoint("server"); e.clock.advance(19_000);
    const first = e.engine.measure(); await e.engine.flush();
    e.clock.advance(1_000);
    const second = e.engine.measure(); await e.engine.flush();
    expect(e.sent.filter((f) => f.type === FrameType.PING)).toHaveLength(1);
    e.engine.receive(pongFrame(lastPing(e).payload));
    expect([await first, await second]).toEqual([1_000, 1_000]);
  });
  it("invalidates hidden probes and stale PONGs on wake", async () => {
    const e = endpoint(); e.engine.ping(); await e.engine.flush();
    const stale = lastPing(e);
    e.engine.setHidden(true); e.clock.advance(120_000); expect(e.closes).toEqual([]);
    e.engine.setHidden(false); await e.engine.flush();
    const fresh = lastPing(e); expect(fresh.payload).not.toBe(stale.payload);
    e.engine.receive(pongFrame(stale.payload)); e.clock.advance(59_000);
    e.engine.receive(pongFrame(fresh.payload)); e.clock.advance(2000);
    expect(e.errors).toEqual([]);
  });
  it("pauses blocked-consumer deadlines while hidden instead of failing on wake", async () => {
    const p = pair(), { local, remote } = await socket(p);
    remote.onMessage = () => deferred<void>().promise;
    local.send(u8(MiB)); await p.flush(); local.send("blocked"); await p.flush();
    p.client.setHidden(true); await tick(p, 40_000); expect(local.live).toBe(true);
    p.client.setHidden(false); await p.flush(); expect(local.live).toBe(true);
    await tick(p, 29_000); expect(local.live).toBe(true);
    await tick(p, 1000); expect(local.cancelled).toBe(true);
  });
});

describe("carrier loss never resends", () => {
  it("arbitrary disconnect points suppress every old-generation send and late callback", async () => {
    for (const point of ["before OPEN", "upload", "mutation", "before receipt", "pending sink"] as const) {
      let executions = 0;
      const p = pair({ onHttp: () => { executions++; } }), late = deferred<void>(), enteredSink = deferred<void>();
      const stream = post(p.client, "/mutation");
      if (point !== "before OPEN") { await p.flush(); required(p.http[0]).accept(); await p.flush(); }
      let writing: Promise<unknown> | undefined;
      if (point === "upload" || point === "before receipt" || point === "pending sink") {
        p.intercept((side, f) => {
          if (side === "client" && f.type === FrameType.HTTP_DATA) {
            p.client.carrierLost();
            if (point === "pending sink") { enteredSink.resolve(); return late.promise; }
          }
        });
        writing = outcome(stream.write(u8(100_000)));
        await (point === "pending sink" ? enteredSink.promise : p.flush());
      }
      p.client.carrierLost(); p.server.carrierLost();
      const calls = { ...p.calls };
      late.resolve(); await p.flush(); if (writing) await writing;
      p.clock.advance(1_000_000); p.client.receive(receipt(U64_MAX)); p.server.receive(open(999)); await p.flush();
      expect([p.calls, executions, p.client.stats.queuedBytes, p.server.stats.inboundBytes]).toEqual([calls, point === "before OPEN" ? 0 : 1, 0, 0]);
    }
  });
  it("repeated interruptions at every WS fragment boundary never replay input", async () => {
    for (let boundary = 0; boundary <= 65; boundary++) {
      const p = pair({ trace: false }), { local, remote } = await socket(p);
      let fragments = 0, delivered = 0; remote.onMessage = () => { delivered++; };
      p.intercept((side, f) => { if (side === "client" && f.type === FrameType.WS_DATA && ++fragments === boundary) p.client.carrierLost(); });
      local.send(u8(MiB)); if (boundary === 0) p.client.carrierLost(); await p.flush();
      const calls = p.calls.client;
      p.client.carrierLost(); await tick(p, 60_000);
      expect([p.calls.client, local.queuedBytes]).toEqual([calls, 0]);
      expect(delivered).toBeLessThanOrEqual(1);
      p.server.carrierLost();
    }
  });
  it("retains received 4008 after loss but never invents an undelivered close cause", async () => {
    for (const delivered of [true, false]) {
      const p = pair(), { local, remote } = await socket(p), closed = watchClose(local);
      p.hold.server = !delivered; remote.close(4008, "terminal output consumer stalled", true); await p.flush();
      p.client.carrierLost();
      expect([closed.length, closed[0]?.code]).toEqual([1, delivered ? 4008 : 1006]);
    }
  });
  it("invalidates late downstream completion and never retries a rejected sink", async () => {
    const p = pair(), { local, remote } = await socket(p), entered = deferred<void>(), complete = deferred<void>();
    remote.onMessage = () => { entered.resolve(); return complete.promise; };
    local.send("input once"); await entered.promise; p.server.carrierLost();
    const calls = p.calls.server; complete.resolve(); await p.flush(); expect(p.calls.server).toBe(calls);
    let sends = 0;
    const e = endpoint("client", { send: () => { sends++; return Promise.reject(new Error("Lost after encryption")); } });
    post(e.engine, "/mutation", [], "none"); await e.engine.flush(); await tick(e, 1_000_000);
    expect([sends, e.closes]).toEqual([1, [4000]]);
  });
});

describe("key proof setup (device-row-states T71, T72; S2-13 wire)", () => {
  const challenge = { type: FrameType.KEY_CHALLENGE, flags: 0, stream_id: 0, payload: { challenge: "A".repeat(43) } } as const;
  const prove = { type: FrameType.KEY_PROVE, flags: 0, stream_id: 0, payload: { signature: "A".repeat(86) } } as const;
  const pending = { type: FrameType.KEY_PENDING, flags: 0, stream_id: 0, payload: {} } as const;
  it("T71: the PC sends the challenge and the wait, and the device sends the proof", async () => {
    const { client, server, seen, errors } = pair({ authenticate: false, trace: false });
    server.sendSession(challenge); await server.flush();
    client.sendSession(prove); await client.flush();
    server.sendSession(pending); await server.flush();
    expect([seen.client.map((f) => f.type), seen.server.map((f) => f.type), errors]).toEqual([[FrameType.KEY_CHALLENGE, FrameType.KEY_PENDING], [FrameType.KEY_PROVE], []]);
  });
  it("T71: neither end may send the other's key proof frame", () => {
    const { client, server } = pair({ authenticate: false, trace: false });
    expect(() => client.sendSession(challenge)).toThrow();
    expect(() => server.sendSession(prove)).toThrow();
  });
});

describe("S2-25 a held refusal reaches the app with its hold state (S25)", () => {
  it("S25: the server's held failure arrives as the client's error, hold and all", async () => {
    const mux = pair(), hold = { reason: "join_hold", until: "2026-11-20T05:00:10.000Z" } as const;
    mux.server.fail("held", "This device waits for its join hold", undefined, hold);
    await mux.flush();
    expect(mux.errors.find((error) => error.code === "held")?.hold).toEqual(hold);
  });
});
