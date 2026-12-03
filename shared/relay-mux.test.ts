import { describe, expect, it, spyOn } from "bun:test";
import {
  decodeFrame, encodeFrame, FrameType, HTTP_END_FLAGS, LIMITS_V1,
  MAX_FRAME_BYTES, MAX_LARGE_WS_MESSAGE_BYTES, MuxProtocolError, REQUEST_HEADERS, RESPONSE_HEADERS,
  KEY_PROOF_FEATURE, SESSION_ERRORS, STREAM_ERRORS, validateHeaders, validateTarget, WS_DATA_FLAGS,
  WS_CONTINUATION_CAPACITY, WS_START_CAPACITY,
} from "./relay-mux.ts";
import type { HeaderList, MuxFrame, SessionError } from "./relay-mux.ts";

const device_id = "0123456789abcdef";
const spki = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEaxfR8uEsQkf4vOblY6RA8ncDfYEt6zOg9KE5RdiYwpZP40Li_hf5uO5-sEeRjSU-y7ZAaDe_UezLtkBoN79R9Q";
const session = { flags: 0, stream_id: 0 } as const, stream = { flags: 0, stream_id: 1 } as const;
const authOk = (extra: Record<string, unknown> = {}) => ({ ...session, type: FrameType.AUTH_OK, payload: { session_id: "a".repeat(32), device_id: "b".repeat(16), role: "drive", ...extra } }) as MuxFrame;
const helloBase = { protocol: "ovis-mux", versions: [1], features: [], required_features: [] } as const;

const frames: readonly MuxFrame[] = [
  { ...session, type: FrameType.HELLO, payload: helloBase },
  { ...session, type: FrameType.WELCOME, payload: { protocol: "ovis-mux", version: 1, features: [], limits: LIMITS_V1, nonce: "A".repeat(43), server_version: "0.4.20", relay_protocol: 1, min_supported_client: "0.4.20" } },
  { ...session, type: FrameType.AUTH, payload: { scheme: "device-key", device_id, signature: "A".repeat(86) } },
  { ...session, type: FrameType.AUTH_OK, payload: { session_id: "a".repeat(32), device_id, role: "drive" } },
  { ...session, type: FrameType.SESSION_ERROR, payload: { code: "protocol_error", message: "x".repeat(256) } },
  { ...session, type: FrameType.GOAWAY, payload: { code: "shutdown", last_open_id: 0x7fffffff, drain_ms: 5000 } },
  { ...session, type: FrameType.PING, payload: 0xffffffffffffffffn }, { ...session, type: FrameType.PONG, payload: 0xffffffffffffffffn },
  { ...session, type: FrameType.RECEIVED, payload: 0xffffffffffffffffn },
  { ...session, type: FrameType.PAIR, payload: { code: "012345", label: "x".repeat(64), public_key: spki } },
  { ...stream, type: FrameType.HTTP_OPEN, payload: { device_id, method: "POST", target: "/api/pane/input?q=1", headers: [["content-type", "application/octet-stream"]], body: "stream" } },
  { ...stream, type: FrameType.HTTP_ACCEPT, payload: null },
  { ...stream, type: FrameType.HTTP_HEADERS, payload: { status: 599, headers: [["content-type", "application/octet-stream"]] } },
  { ...stream, type: FrameType.HTTP_DATA, payload: new Uint8Array(16376).fill(0xff) },
  { ...stream, type: FrameType.HTTP_END, payload: { trailers: [["etag", "end"]] } },
  { ...stream, type: FrameType.HTTP_STOP_REQUEST, payload: null },
  { ...stream, type: FrameType.WS_OPEN, payload: { device_id, target: "/ws?machine=abc", headers: [], protocols: ["ovis"] } },
  { ...stream, type: FrameType.WS_ACCEPT, payload: { protocol: "ovis", headers: [] } },
  { ...stream, type: FrameType.WS_DATA, flags: 3, payload: { total_message_bytes: 16372, data: new Uint8Array(16372) } },
  { ...stream, type: FrameType.WS_CLOSE, payload: { code: 4008, reason: "x".repeat(123), abort: true } },
  { ...stream, type: FrameType.CREDIT, payload: 0xffffffffffffffffn },
  { ...stream, type: FrameType.RESET, payload: { code: "cancelled", message: "x".repeat(256) } },
];

function wire(type: number, payload: string | Uint8Array, flags = 0, id = type <= 0x0a ? 0 : 1): Uint8Array {
  const data = typeof payload === "string" ? new TextEncoder().encode(payload) : payload, out = new Uint8Array(8 + data.length);
  out[0] = 1; out[1] = type; const v = new DataView(out.buffer); v.setUint16(2, flags); v.setUint32(4, id); out.set(data, 8);
  return out;
}
function rejects(action: () => unknown, code: SessionError = "protocol_error"): void {
  try { action(); } catch (e) { expect(e).toBeInstanceOf(MuxProtocolError); if (e instanceof MuxProtocolError) expect(e.code).toBe(code); return; }
  throw new Error("Expected MuxProtocolError");
}
const roundtrip = (f: MuxFrame) => expect(decodeFrame(encodeFrame(f))).toEqual(f);
const rejectWire = (type: number, payload: string | Uint8Array, flags = 0, id?: number, code?: SessionError) => rejects(() => decodeFrame(wire(type, payload, flags, id)), code);
const rejectJson = (type: number, payload: unknown, flags = 0, id?: number) => rejectWire(type, JSON.stringify(payload), flags, id);
const rejectNoParse = (fn: () => void) => { const parse = spyOn(JSON, "parse"); try { fn(); expect(parse).not.toHaveBeenCalled(); } finally { parse.mockRestore(); } };

describe("Mux frame roundtrip", () => {
  it.each(frames.map((f) => [f.type.toString(16), f] as const))("roundtrips frame 0x%s with bounded payload", (_h, f) => roundtrip(f));
  it("preserves envelope big-endian integers and offset views", () => {
    const f: MuxFrame = { type: FrameType.HTTP_END, flags: HTTP_END_FLAGS.STOPPED, stream_id: 0x1234567, payload: { trailers: [] } };
    const encoded = encodeFrame(f), backing = new Uint8Array(encoded.length + 9);
    backing.set(encoded, 3);
    expect([[...encoded.subarray(0, 8)], decodeFrame(backing.subarray(3, 3 + encoded.length))]).toEqual([[1, 0x14, 0, 1, 1, 0x23, 0x45, 0x67], f]);
  });
  it("S25: roundtrips held refusals and error vocabularies, rejecting invalid hold shapes or unknown codes", () => {
    for (const hold of [{ reason: "join_hold", until: null }, { reason: "join_hold", until: "2026-11-20T05:00:10.000Z" }, { reason: "catching_up" }, { reason: "frozen", block: "b".repeat(64) }] as const) {
      roundtrip({ ...session, type: FrameType.SESSION_ERROR, payload: { code: "held", message: "", hold } });
    }
    for (const code of SESSION_ERRORS.filter((c) => c !== "held")) roundtrip({ ...session, type: FrameType.SESSION_ERROR, payload: { code, message: "" } });
    for (const code of STREAM_ERRORS) roundtrip({ ...stream, type: FrameType.RESET, payload: { code, message: "" } });
    for (const payload of [
      { code: "held", message: "" }, { code: "held", message: "", hold: { reason: "soon" } },
      { code: "not_listed", message: "", hold: { reason: "catching_up" } }, { code: "auth_failed", message: "", hold: { reason: "catching_up" } },
      { code: "a_code_from_a_later_release", message: "" },
    ]) rejectJson(FrameType.SESSION_ERROR, payload);
  });
});

describe("envelope boundaries", () => {
  it.each([0, 1, 2, 3, 4, 5, 6, 7])("rejects %i-byte envelope", (len) => rejects(() => decodeFrame(new Uint8Array(len))));
  it("rejects 16385 bytes BEFORE JSON.parse, oversized DATA, text records, wrong version, bad stream id, and bad UTF-8", () => {
    rejectNoParse(() => { rejectWire(FrameType.HTTP_HEADERS, " ".repeat(16377)); console.log("oversize: bytes=16385 error=protocol_error JSON.parse calls=0"); });
    rejectWire(FrameType.HTTP_DATA, new Uint8Array(16377));
    rejects(() => encodeFrame({ ...stream, type: FrameType.HTTP_DATA, payload: new Uint8Array(16377) }));
    rejects(() => Reflect.apply(decodeFrame, undefined, ["not binary"]));
    const badVer = wire(FrameType.PING, new Uint8Array(8)); badVer[0] = 2;
    rejects(() => decodeFrame(badVer), "unsupported_version");
    rejectWire(FrameType.PING, new Uint8Array(8), 0, 1);
    rejectWire(FrameType.HELLO, new Uint8Array([123, 34, 0xc3, 0x28, 34, 58, 49, 125]));
  });
  it.each([0, 0x0b, 0x16, 0x24, 0x32, 255])("rejects unknown type %i", (type) => rejectWire(type, ""));
  it.each([0, 2, 0x80000001, 0xffffffff])("rejects reserved stream id %i", (id) => rejectWire(FrameType.HTTP_DATA, new Uint8Array([1]), 0, id));
  it.each(frames.map((f) => [f.type, f] as const))("rejects reserved flags for type %i", (_t, f) => { const b = encodeFrame(f); b[2] = 0x80; rejects(() => decodeFrame(b)); });
  it.each([FrameType.HELLO, FrameType.WELCOME, FrameType.AUTH, FrameType.PAIR, FrameType.RESET, FrameType.WS_CLOSE])("rejects class size before parsing type %i", (type) => {
    rejectNoParse(() => rejectWire(type, new Uint8Array((type <= 2 ? 4096 : 1024) - 7)));
  });
  it("accepts exact metadata class caps, unknown fields, and deeply nested unknown JSON", () => {
    for (const f of frames.filter((x) => x.payload !== null && typeof x.payload === "object" && !(x.payload instanceof Uint8Array) && x.type !== FrameType.WS_DATA)) {
      const cap = f.type <= 2 ? 4096 : [FrameType.HTTP_OPEN, FrameType.HTTP_HEADERS, FrameType.HTTP_END, FrameType.WS_OPEN, FrameType.WS_ACCEPT].some((t) => t === f.type) ? 16384 : 1024;
      const padded = new Uint8Array(cap).fill(32); padded.set(encodeFrame(f));
      expect(decodeFrame(padded)).toEqual(f);
    }
    const hello = frames[0] as Extract<MuxFrame, { type: typeof FrameType.HELLO }>;
    expect(decodeFrame(wire(FrameType.HELLO, JSON.stringify({ ...hello.payload, extra: [{ a: '":', b: ["a", "a"] }, { a: 1 }] })))).toEqual(hello);
    expect(decodeFrame(wire(FrameType.HELLO, `${JSON.stringify(helloBase).slice(0, -1)},"extra":${"[".repeat(1500)}0${"]".repeat(1500)}}`)).type).toBe(FrameType.HELLO);
  });
  const hPrefix = JSON.stringify(helloBase).slice(0, -1);
  it.each([
    `${hPrefix},"versions":[1]}`, `${hPrefix},"\\u0076ersions":[1]}`, `${hPrefix},"extra":{"a":1,"a":2}}`,
    `${hPrefix},"extra":[{"a":1,"a":2}]}`, `${hPrefix},}`, `${hPrefix}/*comment*/}`, "[]", "null", "{}", '{"x":', "\ufeff{}",
  ])("rejects invalid or duplicate metadata %s", (source) => rejectWire(FrameType.HELLO, source));
});

describe("header and target validation", () => {
  it("preserves whitelists, security headers, duplicates, exact limits, trailers, and valid targets", () => {
    expect(validateHeaders(REQUEST_HEADERS.map((n) => [n, n === "content-length" ? "0" : "v"]), "request")).toHaveLength(10);
    const response: HeaderList = RESPONSE_HEADERS.map((n) => [n, n === "content-length" ? "0" : "v"]);
    expect([
      validateHeaders(response, "response"),
      validateHeaders([["etag", "x".repeat(12280)]], "response"),
      validateHeaders([["etag", "a"], ["etag", "b"]], "response"),
      validateHeaders(Array.from({ length: 64 }, () => ["accept", ""]), "request").length,
      validateTarget("/" + "a".repeat(4095)).length,
      validateTarget("/api/pane/read?path=a%2Fb"),
    ]).toEqual([response, [["etag", "x".repeat(12280)]], [["etag", "a"], ["etag", "b"]], 64, 4096, "/api/pane/read?path=a%2Fb"]);
    for (const n of ["content-security-policy", "x-content-type-options", "cross-origin-resource-policy", "referrer-policy"]) expect(validateHeaders([[n, "v"]], "response")).toEqual([[n, "v"]]);
    rejects(() => validateHeaders(Array.from({ length: 65 }, () => ["accept", ""]), "request"));
    for (const bad of [[["etag", "x".repeat(12281)]], [["etag", "é".repeat(6141)]]]) rejects(() => validateHeaders(bad, "response"));
    for (const n of ["content-length", "authorization", "cookie", "host", "x-herdr-machine"]) rejects(() => validateHeaders([[n, "0"]], "trailers"));
  });
  it.each([
    [["etag", "x".repeat(12281)]], [["Content-Type", "a"]], [["content-type", "a\r"]], [["content-type", "a\n"]], [["content-type", "a\0"]],
    [["host", "evil"]], [["authorization", "secret"]], [["cookie", "secret"]], [["set-cookie", "secret"]], [["connection", "keep-alive"]],
    [["x-forwarded-for", "local"]], [["sec-websocket-key", "secret"]], [["content-length", "-1"]], [["content-length", "1"], ["content-length", "2"]], [["bad name", "v"]],
  ].map((h) => [JSON.stringify(h).slice(0, 70), h] as const))("rejects forbidden or malformed headers %s", (_l, headers) => rejects(() => validateHeaders(headers, "request")));
  it.each([
    "", "//evil/a", "https://evil/a", "/a#b", "/a\\b", "/a\nb", "/a b", "/a//b", "/a/", "/a%2fb", "/a%5Cb",
    "/a/../b", "/%2e/a", "/a%00b", "/a%0ab", "/a%", "/" + "a".repeat(4096), "/" + "é".repeat(2048),
  ])("rejects noncanonical target %j", (target) => rejects(() => validateTarget(target)));
});

describe("metadata constraints", () => {
  const cases: readonly [number, unknown][] = [
    [FrameType.HELLO, { ...helloBase, versions: [] }], [FrameType.HELLO, { ...helloBase, versions: [1, 1] }],
    [FrameType.HELLO, { ...helloBase, versions: [65536] }], [FrameType.HELLO, { ...helloBase, required_features: ["x"] }],
    [FrameType.HELLO, { ...helloBase, features: ["UPPER"] }], [FrameType.AUTH, { scheme: "device-token", token: "a".repeat(64) }],
    [FrameType.AUTH, { scheme: "device-key", device_id, signature: "A".repeat(85) + "B" }],
    [FrameType.PAIR, { code: "12345", label: "", public_key: spki }], [FrameType.PAIR, { code: "123456", label: "x".repeat(65), public_key: spki }],
    [FrameType.PAIR, { code: "123456", label: "", public_key: "A".repeat(122) }], [FrameType.AUTH_OK, { session_id: "a".repeat(32), device_id, role: "admin" }],
    [FrameType.SESSION_ERROR, { code: "bogus", message: "" }], [FrameType.RESET, { code: "bogus", message: "" }],
    [FrameType.RESET, { code: "cancelled", message: "é".repeat(129) }], [FrameType.GOAWAY, { code: "shutdown", last_open_id: 2, drain_ms: 0 }],
    [FrameType.GOAWAY, { code: "shutdown", last_open_id: 1, drain_ms: 5001 }],
    [FrameType.HTTP_OPEN, { device_id, method: "GET", target: "/", headers: [], body: "stream" }],
    [FrameType.HTTP_OPEN, { device_id, method: "TRACE", target: "/", headers: [], body: "none" }],
    [FrameType.HTTP_HEADERS, { status: 101, headers: [] }], [FrameType.HTTP_HEADERS, { status: 600, headers: [] }],
    [FrameType.WS_OPEN, { device_id, target: "/ws", headers: [], protocols: ["a", "a"] }],
    [FrameType.WS_OPEN, { device_id, target: "/ws", headers: [], protocols: ["a b"] }],
    [FrameType.WS_CLOSE, { code: null, reason: "not empty", abort: false }], [FrameType.WS_CLOSE, { code: 4008, reason: "x".repeat(124), abort: true }],
  ];
  it.each(cases.map((c, i) => [i, c[0], c[1]] as const))("rejects malformed metadata case %i", (_i, type, payload) => rejectJson(type, payload));
  it("enforces fixed welcome sizes, empty/u64 frame rules, empty HTTP DATA, and stopped trailers", () => {
    const welcome = frames.find((f) => f.type === FrameType.WELCOME) as Extract<MuxFrame, { type: typeof FrameType.WELCOME }>;
    roundtrip({ ...welcome, payload: { ...welcome.payload, limits: { ...LIMITS_V1, max_streams: 16, max_ws_streams: 4, max_sse_streams: 2 } } });
    for (const [k, v] of Object.entries(LIMITS_V1)) rejectJson(FrameType.WELCOME, { ...welcome.payload, limits: { ...LIMITS_V1, [k]: v + 1 } });
    rejectJson(FrameType.WELCOME, { ...welcome.payload, limits: { ...LIMITS_V1, http_window_bytes: 65536 } });
    const { nonce: _n, ...missingNonce } = welcome.payload; rejectJson(FrameType.WELCOME, missingNonce);
    for (const type of [FrameType.HTTP_ACCEPT, FrameType.HTTP_STOP_REQUEST]) rejectWire(type, new Uint8Array(1));
    for (const type of [FrameType.PING, FrameType.PONG, FrameType.RECEIVED, FrameType.CREDIT]) {
      for (const length of [0, 7, 9]) rejectWire(type, new Uint8Array(length));
      for (const payload of [-1n, 0x10000000000000000n]) rejects(() => encodeFrame({ type, flags: 0, stream_id: type === FrameType.CREDIT ? 1 : 0, payload }));
    }
    rejectWire(FrameType.HTTP_DATA, ""); rejectWire(FrameType.HTTP_END, '{"trailers":[["etag","x"]]}', 1);
  });
  it.each([1000, 1008, 1012, 3000, 4008, 4999, null])("preserves legal WS close %p", (code) => roundtrip({ ...stream, type: FrameType.WS_CLOSE, payload: { code, reason: "", abort: false } }));
  it.each([999, 1004, 1005, 1006, 1015, 2000, 5000])("rejects synthetic or reserved WS close %i", (code) => rejectJson(FrameType.WS_CLOSE, { code, reason: "", abort: false }));
});

describe("WS fragment arithmetic", () => {
  it.each([0, 1, 16372, 16373, 65536, 65537, 1048576])("roundtrips %i-byte message fragments", (length) => {
    const data = new Uint8Array(length).map((_, i) => i % 251), received = new Uint8Array(length);
    let offset = 0, count = 0;
    do {
      const start = count === 0, end = Math.min(length, offset + (start ? WS_START_CAPACITY : WS_CONTINUATION_CAPACITY));
      const encoded = encodeFrame({ ...stream, type: FrameType.WS_DATA, flags: (start ? WS_DATA_FLAGS.START | WS_DATA_FLAGS.TEXT : 0) | (end === length ? WS_DATA_FLAGS.END : 0), payload: start ? { total_message_bytes: length, data: data.subarray(offset, end) } : { data: data.subarray(offset, end) } });
      expect(encoded.length).toBeLessThanOrEqual(16384);
      const decoded = decodeFrame(encoded); if (decoded.type !== FrameType.WS_DATA) throw new Error("Wrong decoded type");
      received.set(decoded.payload.data, offset); offset = end; count++;
    } while (offset < length);
    expect(received).toEqual(data);
    if (length === 1048576) expect(count).toBe(65);
  });
  it("fills exact 16384-byte capacity and rejects truncated or oversize START", () => {
    const first = encodeFrame({ ...stream, type: FrameType.WS_DATA, flags: 1, payload: { total_message_bytes: 1048576, data: new Uint8Array(16372) } });
    const next = encodeFrame({ ...stream, type: FrameType.WS_DATA, payload: { data: new Uint8Array(16376) } });
    expect([first.length, next.length, MAX_FRAME_BYTES]).toEqual([16384, 16384, 16384]);
    for (let len = 0; len < 4; len++) rejectWire(FrameType.WS_DATA, new Uint8Array(len), 1);
    const payload = new Uint8Array(5); new DataView(payload.buffer).setUint32(0, MAX_LARGE_WS_MESSAGE_BYTES + 1);
    rejectWire(FrameType.WS_DATA, payload, 1);
  });
  it.each([
    [4, undefined, 1], [1, 1, 0], [3, 1, 0], [1, 0, 1], [1, MAX_LARGE_WS_MESSAGE_BYTES + 1, 1],
    [3, 2, 1], [1, 1, 1], [0, undefined, 0], [2, undefined, 0], [0, 1, 1], [1, 1048576, 16373], [0, undefined, 16377],
  ] as const)("rejects invalid fragment flags=%i total=%p bytes=%i", (flags, total, length) => {
    rejects(() => encodeFrame({ ...stream, type: FrameType.WS_DATA, flags, payload: { total_message_bytes: total, data: new Uint8Array(length) } }));
  });
});

describe("extensions: relays, direct carriers, key proof, and join list card", () => {
  it("validates AUTH_OK relays and direct carriers", () => {
    roundtrip(authOk({ relays: ["wss://relay-ap.ovis.sh", "wss://relay.ovis.sh"] }));
    expect(decodeFrame(encodeFrame(authOk())).payload).not.toHaveProperty("relays");
    const longest = (c: string) => `wss://${c.repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(49)}.example`;
    expect(longest("a").length).toBeLessThanOrEqual(256);
    expect(() => encodeFrame(authOk({ relays: [longest("a"), longest("e")] }))).not.toThrow();
    for (const relays of [["https://relay.ovis.sh"], ["wss://relay.ovis.sh/path"], ["wss://user@relay.ovis.sh"], "wss://relay.ovis.sh", ["wss://a.example", "wss://b.example", "wss://c.example"]]) rejects(() => encodeFrame(authOk({ relays })));
    for (const direct of [
      ["ws://192.168.0.10:7319", "ws://10.1.2.3:7319", "ws://172.31.255.1:40000", "ws://169.254.3.4:1"],
      ["ws://192.168.0.10:7319", "ws://100.64.0.1:7319", "ws://100.127.255.255:7319"],
    ]) roundtrip(authOk({ direct }));
    for (const direct of [
      ["wss://192.168.0.10:7319"], ["ws://192.168.0.10"], ["ws://192.168.0.10:7319/v1/ws"], ["ws://8.8.8.8:7319"],
      ["ws://127.0.0.1:7319"], ["ws://100.63.255.255:7319"], ["ws://100.128.0.1:7319"], ["ws://172.32.0.1:7319"],
      ["ws://192.168.0.010:7319"], ["ws://192.168.0.10:65536"], ["ws://pc.local:7319"], ["ws://[fe80::1]:7319"],
      "ws://192.168.0.10:7319", ["ws://10.0.0.1:1", "ws://10.0.0.2:1", "ws://10.0.0.3:1", "ws://10.0.0.4:1", "ws://10.0.0.5:1"],
    ]) rejects(() => encodeFrame(authOk({ direct })));
  });
  it("T71/T72: round-trips key proof frames, strips unknown pending fields, and rejects bad framing", () => {
    expect(KEY_PROOF_FEATURE).toBe("key-proof-1");
    for (const f of [
      { ...session, type: FrameType.HELLO, payload: { ...helloBase, features: [KEY_PROOF_FEATURE] } },
      { ...session, type: FrameType.KEY_CHALLENGE, payload: { challenge: "A".repeat(43) } },
      { ...session, type: FrameType.KEY_PROVE, payload: { signature: "A".repeat(86) } },
      { ...session, type: FrameType.KEY_PENDING, payload: {} },
    ] as readonly MuxFrame[]) roundtrip(f);
    expect(decodeFrame(wire(FrameType.KEY_PENDING, JSON.stringify({ fingerprint: "AAAA-BBBB" }), 0, 0))).toEqual({ ...session, type: FrameType.KEY_PENDING, payload: {} });
    rejectWire(0x43, "{}", 0, 0); rejectWire(FrameType.KEY_PENDING, "{}", 0, 1);
    rejectJson(FrameType.KEY_CHALLENGE, { challenge: "short" }, 0, 0); rejectJson(FrameType.KEY_PROVE, { signature: "A".repeat(85) }, 0, 0);
  });
  it("carries encryption key and card in PAIR_REQUEST, reads malformed cards safely, and names list in AUTH_OK", () => {
    const card = "A".repeat(86), base = { label: "Phone", public_key: spki, commitment: "A".repeat(43) };
    const req = (extra: Record<string, unknown>) => ({ ...session, type: FrameType.PAIR_REQUEST, payload: { ...base, ...extra } }) as MuxFrame;
    roundtrip(req({ list_enc: spki, list_card: card }));
    expect(decodeFrame(encodeFrame(req({}))).payload).not.toHaveProperty("list_card");
    for (const extra of [{ list_enc: spki }, { list_card: card }, { list_enc: "not a key", list_card: card }, { list_enc: spki, list_card: "A".repeat(85) }, { list_malformed: true }]) rejects(() => encodeFrame(req(extra)));
    for (const extra of [{ list_enc: spki }, { list_card: card }, { list_enc: "not a key", list_card: card }, { list_enc: spki, list_card: "A".repeat(85) }, { list_enc: 7, list_card: null }]) {
      expect(decodeFrame(wire(FrameType.PAIR_REQUEST, JSON.stringify({ ...base, ...extra }), 0, 0)).payload).toEqual({ ...base, list_malformed: true });
    }
    roundtrip(authOk({ list: { id: "c".repeat(64), seq: 7, hash: "d".repeat(64) } }));
    expect(decodeFrame(encodeFrame(authOk())).payload).not.toHaveProperty("list");
    for (const list of [{ id: "c".repeat(63), seq: 7, hash: "d".repeat(64) }, { id: "c".repeat(64), seq: -1, hash: "d".repeat(64) }, { id: "c".repeat(64), seq: 7 }]) rejects(() => encodeFrame(authOk({ list })));
  });
});
