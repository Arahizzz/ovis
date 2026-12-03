import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { x25519 } from "@noble/curves/ed25519.js";
import { PASEO_FILES } from "../scripts/vendor-paseo.ts";
import { MAX_FRAME_BYTES } from "./relay-mux.ts";
import {
  exportPublicKey, generateKeyPair, openClientSecureChannel, openDaemonSecureChannel,
  MAX_HANDSHAKE_INBOUND_BYTES, MAX_HANDSHAKE_INBOUND_BYTES_TOTAL, MAX_HANDSHAKE_INBOUND_MESSAGES,
  HANDSHAKE_MESSAGE_OVERHEAD_BYTES, MAX_CARRIER_BINARY_BYTES, MAX_PRE_OPEN_SEND_BYTES,
  PROTECTED_HANDSHAKE_FAILED_CLOSE_CODE, PROTECTED_RECORD_FAILED_CLOSE_CODE,
  SecureChannelRejectedError, PROTECTED_MODE_REQUIRED_CLOSE_CODE,
  type KeyPair, type SecureChannel, type SecureChannelEvents, type Transport, type TransportMessage,
} from "./relay-e2ee.ts";
import { createClientChannel, createDaemonChannel } from "./vendor/paseo-e2ee/encrypted-channel.ts";
import { createNoiseInitiator, createNoiseResponder, NOISE_NK_PROTOCOL_NAME } from "./vendor/paseo-e2ee/noise/index.ts";
import fixture from "./vendor/paseo-e2ee/noise/fixtures/nk-25519-chachapoly-sha256.json";

const vendor = join(import.meta.dir, "vendor/paseo-e2ee");
const fromHex = (t: string) => new Uint8Array(Buffer.from(t, "hex"));
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const keyPair = (t: string) => { const secretKey = fromHex(t); return { secretKey, publicKey: x25519.getPublicKey(secretKey) }; };
const catchError = (p: Promise<unknown>) => p.catch((error: unknown) => error);
const bytes = (m: TransportMessage): Uint8Array => typeof m.data === "string" ? new Uint8Array(Buffer.from(m.data, "base64")) : new Uint8Array(m.data);
const record = (data: Uint8Array): TransportMessage => ({ data: new Uint8Array(data).buffer, isBinary: true });
const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let at = 0; for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};

it("matches every vendored file against the README SHA-256 manifest", () => {
  const root = process.env["PASEO_VENDOR_CHECK_DIR"] ?? vendor;
  const rows = [...readFileSync(join(vendor, "README.md"), "utf8").matchAll(/^\| `([^`]+)` \| `([a-f0-9]{64})` \|$/gm)];
  const actualFiles = [...new Bun.Glob("**/*").scanSync({ cwd: root, onlyFiles: true })].filter((f) => f !== "README.md" && !f.startsWith("dist/")).sort();
  expect([rows.map((r) => r[1]).sort(), actualFiles]).toEqual([[...PASEO_FILES].sort(), [...PASEO_FILES].sort()]);
  for (const [, file, expected] of rows) {
    if (!file || !expected) throw new Error("Invalid vendor manifest row");
    expect(createHash("sha256").update(readFileSync(join(root, file))).digest("hex"), `SHA-256 mismatch: ${file}`).toBe(expected);
  }
  console.log(`SHA-256 verified: ${rows.length} files`);
});

describe("Noise NK reference vectors", () => {
  const vectors: typeof fixture = process.env["PASEO_VECTOR_FIXTURE"] ? JSON.parse(readFileSync(process.env["PASEO_VECTOR_FIXTURE"], "utf8")) : fixture;
  it("contains both independent reference vectors", () => { expect(vectors.vectors).toHaveLength(2); console.log(`Noise NK vector count: ${vectors.vectors.length}`); });
  it.each(vectors.vectors.map((v) => [v.source, v] as const))("matches the real ciphertexts from %s", (_source, v) => {
    expect(v.name).toBe(NOISE_NK_PROTOCOL_NAME);
    const localStatic = keyPair(v.resp_static);
    expect(hex(localStatic.publicKey)).toBe(v.init_remote_static);
    const init = createNoiseInitiator({ remoteStatic: fromHex(v.init_remote_static), prologue: fromHex(v.init_prologue), ephemeral: keyPair(v.init_ephemeral) });
    const resp = createNoiseResponder({ localStatic, prologue: fromHex(v.resp_prologue), ephemeral: keyPair(v.resp_ephemeral) });
    const [m1, m2, ...messages] = v.messages;
    if (!m1 || !m2) throw new Error("Vector needs two handshake messages");
    const first = init.writeMessage(fromHex(m1.payload));
    expect([hex(first), hex(resp.readMessage(first))]).toEqual([m1.ciphertext, m1.payload]);
    const second = resp.writeMessage(fromHex(m2.payload));
    expect([hex(second), hex(init.readMessage(second)), init.isComplete(), resp.isComplete()]).toEqual([m2.ciphertext, m2.payload, true, true]);
    if (v.handshake_hash !== undefined) expect([hex(init.handshakeHash()), hex(resp.handshakeHash())]).toEqual([v.handshake_hash, v.handshake_hash]);
    const client = init.split(), daemon = resp.split();
    messages.forEach((m, i) => {
      const [sender, receiver] = i % 2 === 0 ? [client.send, daemon.receive] : [daemon.send, client.receive];
      const ct = sender.encryptWithAd(new Uint8Array(0), fromHex(m.payload));
      expect([hex(ct), hex(receiver.decryptWithAd(new Uint8Array(0), ct))]).toEqual([m.ciphertext, m.payload]);
    });
  });
});

class MemoryTransport implements Transport {
  onmessage: Transport["onmessage"] = null;
  onclose: Transport["onclose"] = null;
  onerror: Transport["onerror"] = null;
  peer: MemoryTransport | null = null;
  readonly sent: TransportMessage[] = [];
  readonly closes: number[] = [];
  held = false;
  closed = false;
  async send(data: string | ArrayBuffer): Promise<void> {
    if (this.closed || !this.peer) throw new Error("Transport is not connected");
    const message = { data, isBinary: typeof data !== "string" };
    this.sent.push(message);
    if (!this.held) await this.peer.deliver(message);
  }
  async deliver(message: TransportMessage): Promise<void> { if (!this.closed) await this.onmessage?.(message); }
  close(code = 1000, reason = "test teardown"): void {
    if (this.closed) return;
    this.closed = true; this.closes.push(code); this.onclose?.(code, reason); this.peer?.close(code, reason);
  }
}

const links: MemoryTransport[] = [];
afterEach(() => { for (const link of links.splice(0)) link.close(); });
function pair() {
  const client = new MemoryTransport(), daemon = new MemoryTransport();
  client.peer = daemon; daemon.peer = client; links.push(client, daemon);
  return { client, daemon };
}
const openClient = (t: Transport, keys: KeyPair, events?: SecureChannelEvents) =>
  openClientSecureChannel(t, { daemonPublicKeyB64: exportPublicKey(keys.publicKey), ...(events ? { events } : {}) });
const openDaemon = (t: Transport, daemonKeyPair: KeyPair, events?: SecureChannelEvents) =>
  openDaemonSecureChannel(t, { daemonKeyPair, ...(events ? { events } : {}) });

async function connected(daemonKeyPair: KeyPair = generateKeyPair()) {
  const link = pair(), received = { client: [] as (string | ArrayBuffer)[], daemon: [] as (string | ArrayBuffer)[] };
  const daemonOpening = openDaemon(link.daemon, daemonKeyPair, { onmessage: (d) => received.daemon.push(d) });
  let client: SecureChannel | undefined;
  try {
    client = await openClient(link.client, daemonKeyPair, { onmessage: (d) => received.client.push(d) });
    const daemon = await daemonOpening;
    expect([client.isOpen(), daemon.isOpen()]).toEqual([true, true]);
    return { link, client, daemon, received };
  } catch (error) { client?.close(); link.client.close(); throw error; }
}
type Session = Awaited<ReturnType<typeof connected>>;
const sides = (s: Session, dir: "client" | "daemon") => ({
  sender: dir === "client" ? s.daemon : s.client, outgoing: dir === "client" ? s.link.daemon : s.link.client,
  incoming: s.link[dir], closeCode: dir === "client" ? PROTECTED_RECORD_FAILED_CLOSE_CODE : 1011,
});
async function openHeldClient() { const link = pair(); link.client.held = true; return openClient(link.client, generateKeyPair()); }
async function stalledHandshake() {
  const link = pair(), keys = generateKeyPair();
  link.daemon.send = () => new Promise<void>(() => {});
  const opening = catchError(openDaemon(link.daemon, keys));
  await openClient(link.client, keys);
  const hello = link.client.sent[0];
  if (typeof hello?.data !== "string") throw new Error("No hello sent");
  return { link, opening, helloBytes: hello.data.length + HANDSHAKE_MESSAGE_OVERHEAD_BYTES };
}
function fill(transport: MemoryTransport, totalBytes: number): void {
  const chunk = 4 * Math.floor(MAX_CARRIER_BINARY_BYTES / 3), overhead = HANDSHAKE_MESSAGE_OVERHEAD_BYTES;
  for (let left = totalBytes; left > 0;) {
    const len = left - overhead <= chunk ? left - overhead : Math.min(chunk, left - 2 * overhead);
    void transport.deliver({ data: "x".repeat(len), isBinary: false });
    left -= len + overhead;
  }
}
async function fillTotalHandshakes(margin: number) {
  const full = MAX_HANDSHAKE_INBOUND_BYTES_TOTAL / MAX_HANDSHAKE_INBOUND_BYTES, held: Awaited<ReturnType<typeof stalledHandshake>>[] = [];
  for (let i = 0; i < full; i++) { const h = await stalledHandshake(); fill(h.link.daemon, MAX_HANDSHAKE_INBOUND_BYTES - h.helloBytes - margin); held.push(h); }
  return { full, held };
}

it("negotiates protected mode and round-trips text and binary in both directions", async () => {
  const { client, daemon, received } = await connected();
  expect([client.securityMode(), daemon.securityMode()]).toEqual(["protected", "protected"]);
  console.log(`Negotiated mode: client=${client.securityMode()} daemon=${daemon.securityMode()}`);
  const bin = new Uint8Array([0, 255, 1, 128]).buffer;
  for (const p of ["protected text", bin]) { await client.send(p); await daemon.send(p); }
  expect([received.client, received.daemon]).toEqual([["protected text", bin], ["protected text", bin]]);
});
it("refuses a legacy-only daemon when the client omits minimumMode", async () => {
  const link = pair(), keys = generateKeyPair(), received: (string | ArrayBuffer)[] = [];
  const daemonOpening = createDaemonChannel(link.daemon, keys).then((channel) => ({ channel, error: undefined }), (error: unknown) => ({ channel: undefined, error }));
  const client = await openClient(link.client, keys, { onmessage: (d) => received.push(d) });
  expect((await daemonOpening).error).toBeInstanceOf(Error);
  expect([client.isOpen(), link.client.closes, received, link.client.sent.length]).toEqual([false, [PROTECTED_HANDSHAKE_FAILED_CLOSE_CODE], [], 1]);
});
it("refuses a legacy-only client when the daemon omits minimumMode", async () => {
  const link = pair(), keys = generateKeyPair(), opening = catchError(openDaemon(link.daemon, keys));
  const client = await createClientChannel(link.client, exportPublicKey(keys.publicKey));
  const result = await opening;
  expect(result).toBeInstanceOf(SecureChannelRejectedError);
  expect([(result as SecureChannelRejectedError).closeCode, client.isOpen()]).toEqual([PROTECTED_MODE_REQUIRED_CLOSE_CODE, false]);
});
it.each(["onopen", "microtask"] as const)("preserves pre-open send order when a new send arrives in %s", async (submit) => {
  const link = pair(), keys = generateKeyPair(), received: (string | ArrayBuffer)[] = [];
  link.daemon.held = true;
  const daemonOpening = openDaemon(link.daemon, keys, { onmessage: (d) => received.push(d) });
  let latest: Promise<void> | undefined;
  const client = await openClient(link.client, keys, { onopen: () => { if (submit === "onopen") latest = client.send("B"); } });
  await daemonOpening;
  const first = client.send("A"), second = client.send("C"), ready = link.daemon.sent[0]!;
  await link.client.deliver(ready);
  if (submit === "microtask") latest = client.send("B");
  await Promise.all([first, second, latest]);
  expect(received).toEqual(["A", "C", "B"]);
});
it("bounds pre-open sends and rejects them when the handshake closes", async () => {
  const client = await openHeldClient();
  const pending = Array.from({ length: 200 }, () => catchError(client.send("queued")));
  await expect(client.send("overflow")).rejects.toBeInstanceOf(RangeError);
  client.close();
  for (const result of await Promise.all(pending)) expect(result).toBeInstanceOf(Error);
});
it("bounds the bytes of pre-open sends", async () => {
  const client = await openHeldClient();
  const tooLarge = client.send(new Uint8Array(MAX_PRE_OPEN_SEND_BYTES + 1).buffer);
  expect(Bun.peek.status(tooLarge)).toBe("rejected"); await expect(tooLarge).rejects.toBeInstanceOf(RangeError);
  const queued = client.send(new Uint8Array(MAX_PRE_OPEN_SEND_BYTES).buffer);
  expect(Bun.peek.status(queued)).toBe("pending");
  const overflow = client.send("x");
  expect(Bun.peek.status(overflow)).toBe("rejected"); await expect(overflow).rejects.toBeInstanceOf(RangeError);
  client.close(); await expect(queued).rejects.toBeInstanceOf(Error);
});
it.each([
  ["queues too many messages", (h: Awaited<ReturnType<typeof stalledHandshake>>) => { for (let i = 1; i < MAX_HANDSHAKE_INBOUND_MESSAGES; i++) void h.link.daemon.deliver({ data: "x", isBinary: false }); }, "x"],
  ["queues too many bytes", (h: Awaited<ReturnType<typeof stalledHandshake>>) => fill(h.link.daemon, MAX_HANDSHAKE_INBOUND_BYTES - h.helloBytes), ""],
  ["charges non-ASCII handshake text in UTF-8 bytes against the connection budget", (h: Awaited<ReturnType<typeof stalledHandshake>>) => fill(h.link.daemon, MAX_HANDSHAKE_INBOUND_BYTES - h.helloBytes - HANDSHAKE_MESSAGE_OVERHEAD_BYTES - 2), "\u00e9x"],
] as const)("closes a handshake that %s", async (_name, prime, trigger) => {
  const h = await stalledHandshake(); prime(h);
  expect(h.link.daemon.closes).toEqual([]);
  void h.link.daemon.deliver({ data: trigger, isBinary: false });
  expect(h.link.daemon.closes).toEqual([PROTECTED_HANDSHAKE_FAILED_CLOSE_CODE]);
  expect(await h.opening).toBeInstanceOf(Error);
});
it("charges non-ASCII handshake text in UTF-8 bytes against the total budget", async () => {
  const { full, held } = await fillTotalHandshakes(1024), { link, opening, helloBytes } = await stalledHandshake();
  fill(link.daemon, full * 1024 - helloBytes - HANDSHAKE_MESSAGE_OVERHEAD_BYTES - 2);
  expect([held.flatMap((h) => h.link.daemon.closes), link.daemon.closes]).toEqual([[], []]);
  void link.daemon.deliver({ data: "\u00e9x", isBinary: false });
  expect(link.daemon.closes).toEqual([PROTECTED_HANDSHAKE_FAILED_CLOSE_CODE]);
  expect(await opening).toBeInstanceOf(Error);
});
it("never opens a handshake whose ready is still being sent when the carrier closes", async () => {
  const link = pair(), ready = Promise.withResolvers<void>(), keys = generateKeyPair();
  link.daemon.send = () => ready.promise;
  let opened = false;
  const opening = catchError(openDaemon(link.daemon, keys, { onopen: () => { opened = true; } }));
  await openClient(link.client, keys);
  link.daemon.close(); ready.resolve();
  expect(await opening).toBeInstanceOf(Error);
  await new Promise<void>((r) => setImmediate(r));
  expect(opened).toBe(false);
});
it.each([1, 2, 3, 4])("never opens, delivers or resolves after the carrier closes %i microtasks after the ready is sent", async (delay) => {
  const link = pair(), keys = generateKeyPair(), received: (string | ArrayBuffer)[] = [];
  const later = (left: number) => queueMicrotask(() => left > 1 ? later(left - 1) : link.daemon.close());
  (link.daemon as Transport).send = () => { later(delay); };
  let openedAfterClose = false;
  const opening = catchError(openDaemon(link.daemon, keys, { onopen: () => { openedAfterClose = link.daemon.closed; }, onmessage: (d) => received.push(d) }));
  await openClient(link.client, keys);
  expect(await opening).toBeInstanceOf(Error);
  await new Promise<void>((r) => setImmediate(r));
  expect([link.daemon.closed, openedAfterClose, received]).toEqual([true, false, []]);
});
it("bounds the bytes queued by all handshakes together and releases them on close", async () => {
  const { held } = await fillTotalHandshakes(0);
  expect(held.flatMap((h) => h.link.daemon.closes)).toEqual([]);
  expect((await stalledHandshake()).link.daemon.closes).toEqual([PROTECTED_HANDSHAKE_FAILED_CLOSE_CODE]);
  held[0]?.link.daemon.close();
  expect((await stalledHandshake()).link.daemon.closes).toEqual([]);
});
it.each((["client", "daemon"] as const).flatMap((d) => (["binary", "text", "text bytes"] as const).map((k) => [d, k] as const)))(
  "refuses a %s/%s carrier message past the frame limit without decoding it",
  async (direction, kind) => {
    const session = await connected(), { sender, outgoing, incoming, closeCode } = sides(session, direction);
    outgoing.held = true;
    await sender.send(new Uint8Array(MAX_FRAME_BYTES).fill(1).buffer);
    await sender.send(new Uint8Array(MAX_FRAME_BYTES + 1).fill(2).buffer);
    const [atLimit, past] = outgoing.sent.slice(-2).map((m) => {
      if (kind === "binary") return record(bytes(m));
      const b64 = Buffer.from(bytes(m)).toString("base64");
      return { data: kind === "text" ? b64 : new TextEncoder().encode(b64).buffer, isBinary: false };
    });
    await incoming.deliver(atLimit!); expect(session.received[direction]).toHaveLength(1);
    await incoming.deliver(past!);
    expect([session.received[direction].length, session[direction].isOpen(), incoming.closes]).toEqual([1, false, [closeCode]]);
  },
);
it.each(["malformed record", "explicit close"] as const)(
  "rejects queued sends on %s while an earlier transport send is unresolved",
  async (failure) => {
    const { link, client, received } = await connected();
    const entered = Promise.withResolvers<void>(), held = Promise.withResolvers<void>(), exited = Promise.withResolvers<void>();
    const submitted: (string | ArrayBuffer)[] = [];
    let transportSettled = false;
    link.client.send = async (data) => { submitted.push(data); entered.resolve(); await held.promise; transportSettled = true; exited.resolve(); };
    const first = catchError(client.send("A")); await entered.promise;
    const queued = [client.send("B"), client.send("C")].map(catchError);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (failure === "malformed record") { await link.client.deliver({ data: new Uint8Array([1]).buffer, isBinary: true }); expect(link.client.closes).toEqual([PROTECTED_RECORD_FAILED_CLOSE_CODE]); }
      else client.close();
      expect(client.isOpen()).toBe(false);
      const later = catchError(client.send("after close"));
      const deadline = new Promise<never>((_r, reject) => { timer = setTimeout(() => reject(new Error("Send rejection did not follow channel closure")), 1000); });
      for (const r of await Promise.race([Promise.all([...queued, later, first]), deadline])) { expect(r).toBeInstanceOf(Error); expect((r as Error).message).toMatch(/channel.*closed/i); }
      expect([transportSettled, submitted.length, received.daemon]).toEqual([false, 1, []]);
    } finally { clearTimeout(timer); held.resolve(); await exited.promise; await Promise.all([first, ...queued]); }
    await expect(client.send("still closed")).rejects.toThrow(/channel.*closed/i);
    expect(submitted).toHaveLength(1);
  },
);
it.each((["client", "daemon"] as const).flatMap((d) => (["replayed", "reordered", "truncated", "duplicated", "injected"] as const).map((a) => [d, a] as const)))(
  "closes %s on %s records without delivering plaintext",
  async (direction, attack) => {
    const keys = generateKeyPair(), session = await connected(keys), { sender, outgoing, incoming, closeCode } = sides(session, direction);
    outgoing.held = true; await sender.send(new Uint8Array(8_000).fill(7).buffer);
    const captured = outgoing.sent.at(-1)!, original = bytes(captured);
    let hostile: Uint8Array;
    if (attack === "replayed") {
      const old = await connected(keys), o = sides(old, direction);
      o.outgoing.held = true; await o.sender.send(new Uint8Array([42]).buffer);
      hostile = bytes(o.outgoing.sent.at(-1)!); old.client.close();
    } else if (attack === "reordered") { await sender.send(new Uint8Array([8]).buffer); hostile = bytes(outgoing.sent.at(-1)!); }
    else if (attack === "truncated") hostile = original.slice(0, -1);
    else if (attack === "duplicated") hostile = concat(original, original);
    else { hostile = original.slice(); hostile[5] = hostile[5]! ^ 1; }
    await incoming.deliver(record(hostile));
    expect([session[direction].isOpen(), incoming.closes, session.received[direction]]).toEqual([false, [closeCode], []]);
    await incoming.deliver(captured); expect(session.received[direction]).toEqual([]);
  },
);
it.each(["client", "daemon"] as const)("closes %s on a duplicate after a valid record without redelivering it", async (direction) => {
  const session = await connected(), { sender, outgoing, incoming, closeCode } = sides(session, direction);
  const payload = new Uint8Array([1, 2, 3]).buffer;
  await sender.send(payload); expect(session.received[direction]).toEqual([payload]);
  await incoming.deliver(outgoing.sent.at(-1)!);
  expect([session[direction].isOpen(), incoming.closes, session.received[direction]]).toEqual([false, [closeCode], [payload]]);
});
