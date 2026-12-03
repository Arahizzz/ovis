import { afterAll, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempTracker, writeFiles } from "../shared/fs-test-helpers.ts";
import type { DevicePairedEvent } from "../shared/protocol.ts";
import { RevokeAllIntent } from "./account/revoke-all-intent.ts";
import { SafetyLog } from "./account/safety-log.ts";
import {
  CODE_TTL_MS, DeviceGoneError, DeviceStore, handleDeviceRequest, newStreamKey, normalizeLabel,
  PAIRING_LINK_MS, PairingFinishingError, PairingRateLimitedError, PcInAccountError,
  readDeviceRegistry, sameBrowser, streamCookie, streamKeys,
} from "./devices.ts";
import { privateStateFs, privateStateRefusal } from "./private-state.ts";
import { TestClock } from "./relay/test-helpers.ts";
import { isTaggedNode, parseTailscaleOwner } from "./tailscale.ts";

const temps = tempTracker("herdr-devices-");
afterAll(() => temps.cleanup());

const LOCAL = { level: "full", via: "local", role: "drive" } as const;
const GUARD = { origin: "http://127.0.0.1", "x-herdr-machine": "1" };

const makeStore = (prefix = "s-", ...args: ConstructorParameters<typeof DeviceStore> extends [string, ...infer R] ? R : never) => {
  const root = temps.make(prefix), file = join(root, "devices.json");
  return {
    root, file, store: new DeviceStore(root, ...args),
    reopen: () => new DeviceStore(root),
    read: () => readFileSync(file, "utf8"),
    stored: (id: string) => { const r = readDeviceRegistry(file); return r.kind === "ok" ? r.devices.find((d) => d.id === id) : undefined; },
  };
};
const row = (over: Record<string, unknown> = {}) => ({
  id: "0011223344556677", label: "Phone", role: "drive", token_hash: "a".repeat(64),
  created_at: "2026-10-01T00:00:00.000Z", last_seen_at: null, ...over,
});
const writeReg = (root: string, devices: unknown[], gate_closed_at: string | null = null) => {
  const bytes = JSON.stringify({ gate_closed_at, devices });
  writeFiles(root, { "devices.json": bytes });
  chmodSync(join(root, "devices.json"), 0o600);
  return bytes;
};
const wrongCode = (code: string) => (code === "999999" ? "000000" : "999999");
const pairDirect = (store: DeviceStore, label = "Phone", role: "drive" | "watch" = "drive", confirm = true) => {
  const paired = store.pair(store.startPairing().code, label, role)!;
  if (confirm) store.match(paired.token);
  return paired;
};
const relayKeys = async () => {
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  return { ...keys, publicKeySpki: Buffer.from(await crypto.subtle.exportKey("spki", keys.publicKey)).toString("base64url") };
};
const relaySignature = async (key: CryptoKey, nonce: Uint8Array, serverId = "server-a") =>
  Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key,
    Buffer.concat([Buffer.from("ovis-relay-auth/1"), nonce, Buffer.from(serverId)]))).toString("base64url");
const pairRelay = async (store: DeviceStore, label = "Phone", now?: number) => {
  const keys = await relayKeys(), paired = store.pairRelay(store.startPairing(now).code, label, keys.publicKeySpki, now)!;
  return { ...paired, keys, key: keys.publicKeySpki };
};
const authRelay = async (store: DeviceStore, id: string, key: CryptoKey, now?: number, serverId = "server-a") => {
  const nonce = crypto.getRandomValues(new Uint8Array(32));
  return store.matchRelay(id, nonce, await relaySignature(key, nonce, serverId), serverId, now);
};
const api = (
  store: DeviceStore, method: string, path: string,
  access: Parameters<typeof handleDeviceRequest>[3] = LOCAL, relayKey: string | null = null,
  extra?: Record<string, string>, onRemoved?: Parameters<typeof handleDeviceRequest>[5],
) => handleDeviceRequest(new Request(`http://127.0.0.1${path}`, { method, headers: { ...GUARD, ...extra } }), path, store, access, relayKey, onRemoved);
const del = (store: DeviceStore, id: string, unless?: string, onRemoved?: Parameters<typeof handleDeviceRequest>[5]) =>
  api(store, "DELETE", `/api/devices/${id}`, LOCAL, null, unless === undefined ? undefined : { "x-ovis-unless-account": unless }, onRemoved);
const expectDel = async (store: DeviceStore, id: string, unless?: string, onRemoved?: Parameters<typeof handleDeviceRequest>[5]) =>
  expect((await del(store, id, unless, onRemoved)).status).toBe(204);
const expectLink = (store: DeviceStore, id: string, key: string, acct = "acct_1") =>
  expect(store.linkAccountKey(id, key, key, acct)).not.toBeNull();
const expectOpenEmpty = (store: DeviceStore, reopen: () => DeviceStore) => {
  expect(store.gated).toBe(false); expect(store.list(null)).toEqual([]); expect(reopen().gated).toBe(false);
};
const expectIntact = (root: string, read: () => string, before: string) => {
  expect(readdirSync(root)).toEqual(["devices.json"]); expect(read()).toBe(before);
};
const withSpy = <T>(spy: { mockRestore(): void }, fn: () => T): T => { try { return fn(); } finally { spy.mockRestore(); } };
const withFsError = <T>(method: "fsyncSync" | "renameSync", msg: string, fn: () => T): T =>
  withSpy(spyOn(privateStateFs, method).mockImplementation(() => { throw Object.assign(new Error(msg), method === "fsyncSync" ? { code: "EIO" } : {}); }), fn);
const withTime = <T>(at: Date, fn: () => T): T => { setSystemTime(at); try { return fn(); } finally { setSystemTime(); } };

describe("regression: a registry another account could write", () => {
  const registry = JSON.stringify({ gate_closed_at: null, devices: [row({ id: "planted", token_hash: "x".repeat(64), label: "Planted", created_at: "2026-11-01T00:00:00.000Z" })] });
  const mode = (p: string) => statSync(p).mode & 0o777, someoneElse = (process.getuid?.() ?? 0) + 1;

  it.skipIf(process.platform === "win32")("is refused when another account owns it, its folder or the link to it", () => {
    const dir = temps.make("theirs-"), linked = temps.make("linked-");
    writeFiles(dir, { "devices.json": registry }); chmodSync(join(dir, "devices.json"), 0o600);
    symlinkSync(join(dir, "devices.json"), join(linked, "devices.json"));
    // as another account sees what it made: owned by it
    for (const target of [join(dir, "devices.json"), join(dir, "missing.json"), join(linked, "devices.json")]) {
      expect(privateStateRefusal(target, process.platform, someoneElse)).toContain("owned by uid");
    }
    expect(privateStateRefusal(join(dir, "devices.json"))).toBeNull();
  });

  it.skipIf(process.platform === "win32")("takes others' write access away from what is this user's before reading it, and keeps working", () => {
    const setupOpen = (fileMode: number) => {
      const dir = temps.make("open-");
      chmodSync(dir, 0o757); writeFiles(dir, { "devices.json": registry }); chmodSync(join(dir, "devices.json"), fileMode);
      return dir;
    };
    const dir = setupOpen(0o646), store = new DeviceStore(dir);
    expect(store.error).toBeNull(); expect(store.gated).toBe(true);
    expect(mode(dir)).toBe(0o755); expect(mode(join(dir, "devices.json"))).toBe(0o644);
    // through a link of this user's, the target's folder and file are held to the same rule
    const elsewhere = setupOpen(0o666), linked = temps.make("mine-linked-");
    symlinkSync(join(elsewhere, "devices.json"), join(linked, "devices.json"));
    expect(readDeviceRegistry(join(linked, "devices.json")).kind).toBe("ok");
    expect(mode(elsewhere)).toBe(0o755); expect(mode(join(elsewhere, "devices.json"))).toBe(0o644);
    // a first installation in a folder others could write is one no longer
    const fresh = temps.make("fresh-");
    chmodSync(fresh, 0o777);
    expect(new DeviceStore(fresh).gated).toBe(false); expect(mode(fresh)).toBe(0o755);
  });
});

it("flag off: canDrive finds a non-held drive row after a watch row with the same id", () => {
  const root = temps.make("duplicate-id-"), watch = row({ role: "watch", created_at: "2026-10-10" });
  writeReg(root, [watch, { ...watch, role: "drive", token_hash: "b".repeat(64) }], watch.created_at);
  const store = new DeviceStore(root);
  expect(store.error).toBeNull(); expect(store.canDrive(watch.id)).toBe(true);
});

it("flag off: reading a PC-confirmed row leaves its carried notice on disk", () => {
  const root = temps.make("carried-notice-"), at = "2026-10-01T00:00:00.000Z";
  const r = row({ role: "watch", created_at: at, carried_notice: "b".repeat(32), origin: { from: "pc", how: "confirmed", by: null, admit_no: 1, at } });
  const bytes = writeReg(root, [r], at);
  expect(new DeviceStore(root).sessionRow(r.id)?.role).toBe("watch");
  expect(readFileSync(join(root, "devices.json"), "utf8")).toBe(bytes);
});

describe("the gate closing", () => {
  it("Step 1 confirms the first local pairing when only the account subsystem is unavailable", () => {
    const { store } = makeStore("off-first-local-", null, "Account state unavailable");
    expect(store.opensAll()).toBe(false); expect(store.failsClosed).toBe(false);
    const paired = pairDirect(store, "Local browser", "drive", false);
    expect(store.match(paired.token)?.id).toBe(paired.device.id); expect(store.gated).toBe(true);
  });

  it("Step 1 confirms a fresh browser cookie without consuming a Step 2 listed-only removal", () => {
    const root = temps.make("off-listed-intent-"), intent = new RevokeAllIntent(root, []);
    intent.begin([], new Date().toISOString(), 1, 2); intent.awaitListed();
    const path = join(root, "revoke-all.json"), pending = readFileSync(path, "utf8"), store = new DeviceStore(root);
    expect(store.opensAll()).toBe(false);
    const paired = pairDirect(store, "Local browser", "drive", false);
    expect(store.gated).toBe(false);
    expect(store.match(paired.token)?.id).toBe(paired.device.id);
    expect(store.gated).toBe(true);
    expect(new DeviceStore(root).match(paired.token)?.id).toBe(paired.device.id);
    expect(readFileSync(path, "utf8")).toBe(pending);
  });

  it("is told once, when the first device's cookie came back or the relay closed it, never for a later device or a revoke", async () => {
    const { store } = makeStore("gate-closed-");
    let told = 0, ended = 0;
    const stop = store.onGateClosed(() => { told++; }), seen: boolean[] = [];
    const phone = pairDirect(store, "Phone", "drive", false);
    // an unconfirmed first pairing closes nothing: a cookie that never came back must not lock the LAN out
    expect([store.gated, told]).toEqual([false, 0]);
    store.onGateClosed(() => { throw new Error("a teardown that failed"); });
    store.onGateClosed(() => { seen.push(store.gated); });
    const warned = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(store.match(phone.token)).toMatchObject({ id: phone.device.id });
      expect([store.gated, told]).toEqual([true, 0]);
      await Promise.resolve();
      expect([told, seen, warned.mock.calls.length]).toEqual([1, [true], 1]);
    } finally { warned.mockRestore(); }
    pairDirect(store, "Tablet"); store.revokeAll(); store.closeGate();
    await Promise.resolve();
    expect(told).toBe(1);
    stop(); store.endWithGate(() => { ended++; })(); expect(ended).toBe(1);
    const { store: relayed } = makeStore("gate-closed-relay-");
    let closed = 0, unheard = 0, later = 0;
    relayed.onGateClosed(() => { closed++; }); relayed.onGateClosed(() => { unheard++; })();
    const stopLater = relayed.endWithGate(() => { later++; });
    expect(later).toBe(0);
    relayed.closeGate(); await Promise.resolve();
    expect([relayed.gated, closed, unheard, later]).toEqual([true, 1, 0, 1]);
    stopLater();
  });
});

describe("a code started while the gate was open", () => {
  it("ends when the first device's cookie closes the gate, and whoever shows it is told", () => {
    const { store } = makeStore("gate-voids-code-"), phone = pairDirect(store, "Phone", "drive", false);
    const stranger = store.startPairing(Date.now(), { remote: false, startedBy: null, memberRequired: false, open: true }).code;
    let told = 0;
    const stop = store.onPairingStarted(() => { told++; });
    store.match(phone.token);
    expect([store.gated, told]).toEqual([true, 1]);
    // that code admits whoever holds it: it does not outlive the gate it was started under
    expect(store.pair(stranger, "Stranger", "drive")).toBeNull();
    expect(store.list(null).map((d) => d.label)).toEqual(["Phone"]);
    const tablet = store.startPairing().code;
    store.match(phone.token);
    expect(store.pair(tablet, "Tablet", "drive")).not.toBeNull();
    expect(told).toBe(2); stop();
    // one this PC itself started under the open gate stays: the request that brings the first cookie back may redeem it
    const { store: own } = makeStore("gate-keeps-own-code-"), first = pairDirect(own, "Phone", "drive", false), second = own.startPairing().code;
    own.match(first.token);
    expect([own.gated, own.pair(second, "Tablet", "drive") !== null]).toEqual([true, true]);
  });
});

describe("ending a pairing", () => {
  it("leaves no six-digit code to redeem and ends a typed code bound to it", () => {
    const { store } = makeStore("pair-end-"), { code } = store.startPairing();
    let ended = 0;
    store.onPairingStarted(() => { ended++; }); store.endPairing();
    expect(ended).toBe(1); expect(store.activePairing()).toBeNull(); expect(store.pair(code, "Too late", "drive")).toBeNull();
  });
});

describe("relay device", () => {
  it("loads as kind ok and closes an ungated store with one durable write before announcing", async () => {
    const { file, store, reopen } = makeStore("relay-first-");
    const candidate = pairDirect(store, "Cookie candidate", "drive", false), keys = await relayKeys(), notices: DevicePairedEvent[] = [];
    store.onPaired((event) => { expect(reopen().gated).toBe(true); expect(store.match(candidate.token)).toBeNull(); notices.push(event); });
    const rename = spyOn(privateStateFs, "renameSync");
    const paired = withSpy(rename, () => { const res = store.pairRelay(store.startPairing().code, "Phone", keys.publicKeySpki)!; expect(rename).toHaveBeenCalledTimes(1); return res; });
    expect(Object.keys(paired)).toEqual(["device"]); expect(notices).toHaveLength(1); expect(notices[0]?.device_id).toBe(paired.device.id);
    const registry = readDeviceRegistry(file);
    expect(registry.kind).toBe("ok");
    if (registry.kind !== "ok") throw new Error("Expected readable registry");
    expect(registry.devices[0]?.relay_public_key).toBe(keys.publicKeySpki);
    expect(registry.devices[0]?.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(registry.devices[0]).not.toHaveProperty("private_key");
    const fresh = reopen();
    expect(fresh.list(paired.device.id)).toEqual([expect.objectContaining({ id: paired.device.id, via_relay: true, current: true })]);
    expect(await authRelay(fresh, paired.device.id, keys.privateKey)).toEqual(paired.device);
    expect(fresh.match(keys.publicKeySpki)).toBeNull();
    expect(store.pairRelay(store.startPairing().code, "Again", keys.publicKeySpki)).not.toBeNull();
    expect(notices).toHaveLength(2);
  });

  it("does not publish a device or close the gate when persistence fails", async () => {
    const { store, reopen } = makeStore("relay-write-failure-"), keys = await relayKeys(), code = store.startPairing().code, notices: DevicePairedEvent[] = [];
    store.onPaired((e) => notices.push(e));
    withFsError("fsyncSync", "EIO", () => expect(() => store.pairRelay(code, "Phone", keys.publicKeySpki)).toThrow("EIO"));
    expectOpenEmpty(store, reopen); expect(notices).toEqual([]);
    expect(store.pairRelay(code, "Retry", keys.publicKeySpki)).not.toBeNull();
  });

  it.each([
    "nonce", "server_id", "other key", "short nonce", "long nonce",
    "bad signature", "short signature", "padded signature", "unknown device", "no server_id",
  ] as const)("rejects authentication with %s", async (invalid) => {
    const { store } = makeStore("relay-auth-"), { device, keys } = await pairRelay(store);
    const nonce = new Uint8Array(32).fill(7), key = invalid === "other key" ? (await relayKeys()).privateKey : keys.privateKey;
    const sig = await relaySignature(key, nonce, invalid === "no server_id" ? "" : "server-a");
    const suppliedNonce = invalid === "nonce" ? new Uint8Array(32).fill(8) : invalid === "short nonce" ? new Uint8Array(31) : invalid === "long nonce" ? new Uint8Array(33) : nonce;
    const suppliedSig = invalid === "bad signature" ? "!".repeat(86) : invalid === "short signature" ? sig.slice(0, -1) : invalid === "padded signature" ? `${sig}==` : sig;
    expect(await store.matchRelay(invalid === "unknown device" ? "unknown" : device.id, suppliedNonce, suppliedSig, invalid === "server_id" ? "server-b" : "server-a")).toBeNull();
  });

  it("rejects a revoked device and keeps revoke-all gated after restart", async () => {
    const { store, reopen } = makeStore("relay-revoked-"), keys = await relayKeys();
    const first = store.pairRelay(store.startPairing().code, "First", keys.publicKeySpki)!;
    const second = store.pairRelay(store.startPairing().code, "Second", keys.publicKeySpki)!;
    const nonce = new Uint8Array(32).fill(1), sig = await relaySignature(keys.privateKey, nonce);
    store.revoke(first.device.id);
    expect(await store.matchRelay(first.device.id, nonce, sig, "server-a")).toBeNull();
    // the second pairing holds the key just revoked, so it went too
    expect(store.has(second.device.id)).toBe(false); expect(store.revokeAll()).toEqual([]); expect(store.gated).toBe(true);
    const fresh = reopen();
    expect(fresh.gated).toBe(true); expect(fresh.list(null)).toEqual([]);
    expect(await fresh.matchRelay(second.device.id, nonce, sig, "server-a")).toBeNull();
  });

  it.each([
    ["does not return stale authority when revoke races verification", (s: DeviceStore, id: string) => s.revoke(id), null],
    ["does not return stale authority when update races verification", (s: DeviceStore, id: string) => s.update(id, { role: "watch" }), null],
    ["keeps relay authority when a rename races key verification", (s: DeviceStore, id: string) => s.update(id, { label: "Renamed" }), "renamed"],
  ] as const)("%s", async (_title, mutate, expected) => {
    const { store } = makeStore("relay-race-"), { device, keys } = await pairRelay(store);
    const nonce = new Uint8Array(32).fill(1), sig = await relaySignature(keys.privateKey, nonce), verify = crypto.subtle.verify.bind(crypto.subtle);
    const spy = spyOn(crypto.subtle, "verify").mockImplementation(async (...args) => (mutate(store, device.id), verify(...args)));
    try { expect(await store.matchRelay(device.id, nonce, sig, "server-a")).toEqual(expected === null ? null : { id: device.id, label: "Renamed", role: "drive" }); }
    finally { spy.mockRestore(); }
  });

  it("announces updates only after durability and authenticates the stored role", async () => {
    const { store, reopen } = makeStore("relay-role-"), { device, keys } = await pairRelay(store);
    let closed = 0;
    store.onRevoke(device.id, () => { expect(reopen().list(null)[0]?.role).toBe("watch"); closed++; });
    withFsError("fsyncSync", "EIO", () => expect(() => store.update(device.id, { role: "watch" })).toThrow("EIO"));
    expect(closed).toBe(0);
    store.update(device.id, { role: "watch" }); expect(closed).toBe(1);
    store.onRevoke(device.id, () => { closed++; });
    store.update(device.id, { label: "Renamed" }); expect(closed).toBe(1);
    expect(await authRelay(store, device.id, keys.privateKey)).toEqual({ id: device.id, label: "Renamed", role: "watch" });
    store.revoke(device.id); expect(closed).toBe(2);
  });

  it.each(["cookie", "relay"] as const)("shares five guesses when the last attempt comes from %s", async (last) => {
    const { store } = makeStore("relay-attempts-"), keys = await relayKeys(), code = store.startPairing().code, wrong = wrongCode(code);
    for (let i = 0; i < 4; i++) expect(i % 2 === 0 ? store.pair(wrong, "Phone", "drive") : store.pairRelay(wrong, "Phone", keys.publicKeySpki)).toBeNull();
    expect(last === "cookie" ? store.pair(wrong, "Phone", "drive") : store.pairRelay(wrong, "Phone", keys.publicKeySpki)).toBeNull();
    expect(store.pairRelay(code, "Phone", keys.publicKeySpki)).toBeNull(); expect(store.pair(code, "Phone", "drive")).toBeNull();
  });

  it("expires relay pairing codes without enrolling a device", async () => {
    const { store } = makeStore("relay-expiry-"), keys = await relayKeys();
    expect(store.pairRelay(store.startPairing(1000).code, "Late", keys.publicKeySpki, 601001)).toBeNull();
    expect(store.gated).toBe(false);
  });

  it("rejects malformed public keys and fails closed on malformed registry entries", async () => {
    const keys = await relayKeys(), other = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-384" }, true, ["sign", "verify"]);
    const invalidKeys = ["", "not-spki", `${keys.publicKeySpki}=`, 42, null, {},
      Buffer.from(await crypto.subtle.exportKey("pkcs8", keys.privateKey)).toString("base64url"),
      Buffer.from(await crypto.subtle.exportKey("spki", other.publicKey)).toString("base64url")];
    for (const relay_public_key of invalidKeys) {
      const { file, store, reopen, read } = makeStore("relay-invalid-");
      if (typeof relay_public_key === "string") { expect(store.pairRelay(store.startPairing().code, "Bad", relay_public_key)).toBeNull(); expect(store.gated).toBe(false); }
      const contents = JSON.stringify({ gate_closed_at: null, devices: [row({ id: "0123456789abcdef", label: "Bad", token_hash: "hash", created_at: new Date(0).toISOString(), relay_public_key })] });
      writeFileSync(file, contents);
      expect(readDeviceRegistry(file)).toEqual({ kind: "bad" });
      const fresh = reopen();
      expect(fresh.gated).toBe(true); expect(() => fresh.startPairing()).toThrow(); expect(read()).toBe(contents);
    }
  });

  it("flag off: malformed hold metadata leaves the registry readable but held rows unadmitted", () => {
    const root = temps.make("rollback-registry-"), live = row({ id: "notice", role: "watch", created_at: new Date(0).toISOString(), carried_notice: { old: true } });
    const held = [null, false, "", {}, "invalid"].map((value, i) => ({ ...live, id: `held-${i}`, held: value })), bytes = writeReg(root, [live, ...held]);
    const rollback = new DeviceStore(root);
    expect(rollback.error).toBeNull(); expect(rollback.sessionRow(live.id)?.role).toBe("watch");
    expect(rollback.list(null).map((r) => r.id)).toEqual([live.id, ...held.map((r) => r.id)]);
    for (const r of held) expect(rollback.sessionRow(r.id)).toBeNull();
    expect(new DeviceStore(root, null, null, { safety: SafetyLog.open(root) }).error).not.toBeNull();
    expect(readFileSync(join(root, "devices.json"), "utf8")).toBe(bytes);
  });

  it("limits code issues to ten in a sliding window without extending refusals", () => {
    const { store } = makeStore("relay-issue-limit-");
    for (let i = 0; i < 10; i++) store.startPairing(1000 + i);
    for (const now of [1010, 300000, 600999]) expect(() => store.startPairing(now)).toThrow(PairingRateLimitedError);
    expect(store.startPairing(601000).code).toMatch(/^\d{6}$/);
    expect(() => store.startPairing(601000)).toThrow(PairingRateLimitedError);
  });

  it("holds all relay PAIR requests for ten minutes after twenty failures without extending the hold", async () => {
    const { store } = makeStore("relay-global-limit-"), keys = await relayKeys(), code = store.startPairing(1000).code;
    for (let i = 0; i < 20; i++) expect(store.pairRelay("wrong", `Phone ${i}`, keys.publicKeySpki, 1000 + i)).toBeNull();
    for (const now of [1020, 300000, 601018]) expect(() => store.pairRelay(code, "Blocked", keys.publicKeySpki, now)).toThrow(PairingRateLimitedError);
    expect(store.pairRelay(store.startPairing(601019).code, "Recovered", keys.publicKeySpki, 601019)).not.toBeNull();
  });

  it("does not count failures outside the sliding window or reset the budget on code replacement", async () => {
    const { store } = makeStore("relay-window-"), keys = await relayKeys();
    for (let i = 0; i < 19; i++) expect(store.pairRelay("wrong", "Phone", keys.publicKeySpki, 1000)).toBeNull();
    store.startPairing(2000);
    expect(store.pairRelay("wrong", "Phone", keys.publicKeySpki, 601000)).toBeNull();
    expect(store.pairRelay(store.startPairing(601001).code, "Phone", keys.publicKeySpki, 601001)).not.toBeNull();
  });

  it("asks admit only for a key this PC does not hold: a paired phone that pairs again is never refused", async () => {
    const { store } = makeStore("relay-admit-"), known = await relayKeys(), stranger = await relayKeys();
    let asked = 0;
    const refuse = () => (asked++, false);
    expect(store.pairRelay(store.startPairing().code, "Phone", known.publicKeySpki)).not.toBeNull();
    // a key new to this PC is asked about, and a refusal makes no device and spends no code
    const code = store.startPairing().code;
    expect(store.pairRelay(code, "Stranger", stranger.publicKeySpki, undefined, refuse)).toBeNull();
    expect(asked).toBe(1); expect(store.list(null)).toHaveLength(1);
    expect(store.pairRelay(code, "Phone again", known.publicKeySpki, undefined, refuse)).not.toBeNull();
    expect(asked).toBe(1); expect(store.list(null)).toHaveLength(2);
    expect(store.pairRelayApproved("Phone compared", known.publicKeySpki, { path: "code" }, undefined, refuse)).not.toBeNull();
    expect(asked).toBe(1);
    expect(store.pairRelayApproved("Stranger compared", stranger.publicKeySpki, { path: "code" }, undefined, refuse)).toBeNull();
    expect(asked).toBe(2); expect(store.list(null)).toHaveLength(3);
    for (const device of store.list(null)) store.revoke(device.id);
    expect(store.pairRelay(store.startPairing().code, "Phone", known.publicKeySpki, undefined, refuse)).toBeNull();
    expect(asked).toBe(3);
  });
});

describe("DeviceStore", () => {
  it("keeps an unreadable or invalid registry gated and intact for recovery", () => {
    for (const contents of ["{broken", "null", "{}", '{"devices":[]}', '{"gate_closed_at":null,"devices":[{}]}']) {
      const root = temps.make("invalid-"), path = join(root, "devices.json");
      writeFileSync(path, contents);
      const store = new DeviceStore(root);
      expect(store.gated).toBe(true); expect(store.error).toContain("Restore a valid devices.json");
      expect(() => store.startPairing()).toThrow(); expect(() => store.revoke("any")).toThrow();
      expect(readFileSync(path, "utf8")).toBe(contents);
    }
    const unreadable = temps.make("unreadable-"); mkdirSync(join(unreadable, "devices.json"));
    expect(new DeviceStore(unreadable).gated).toBe(true);
    const { store: fresh } = makeStore("fresh-");
    expect(fresh.error).toBeNull(); expect(fresh.gated).toBe(false);
    const legacy = temps.make("legacy-gate-");
    writeReg(legacy, [row({ id: "0123456789abcdef", label: "Legacy", token_hash: "hash", created_at: new Date().toISOString() })]);
    const legacyStore = new DeviceStore(legacy);
    expect(legacyStore.gated).toBe(true); expect(legacyStore.list(null)[0]?.last_seen_at).toBeNull();
    expect(legacyStore.revoke("0123456789abcdef")).toBe(true);
    expect(legacyStore.gated).toBe(true); expect(new DeviceStore(legacy).gated).toBe(true);
  });

  it("closes only the revoked device's listeners, including late registrations", () => {
    const { store } = makeStore("listeners-"), a = pairDirect(store, "A", "drive", false);
    expect(store.match(a.token)).not.toBeNull();
    const b = pairDirect(store, "B", "drive", false);
    expect(store.match(b.token)).not.toBeNull();
    const closed: string[] = [];
    store.onRevoke(a.device.id, () => closed.push("a")); store.onRevoke(b.device.id, () => closed.push("b"));
    store.onRevoke(a.device.id, () => closed.push("finished"))();
    store.revoke(a.device.id); store.onRevoke(a.device.id, () => closed.push("late upgrade"));
    expect(closed).toEqual(["a", "late upgrade"]); expect(store.match(b.token)).not.toBeNull();
  });

  it("pairs with the code once, keeps only a hash, and finds the device by its token", () => {
    const { file, store, reopen, read } = makeStore("pair-once-");
    expect(store.gated).toBe(false);
    const { code } = store.startPairing();
    expect(code).toMatch(/^\d{6}$/);
    expect(store.pair("000000".replace(/./g, (c) => (c === code[0] ? "1" : c)), "x", "drive")).toBeNull();
    const paired = store.pair(`${code.slice(0, 3)} ${code.slice(3)}`, "My phone", "drive");
    expect(paired).not.toBeNull(); expect(store.pair(code, "again", "drive")).toBeNull();
    expectOpenEmpty(store, reopen); expect(() => statSync(file)).toThrow();
    expect(reopen().match(paired!.token)).toBeNull();
    expect(store.match(paired!.token)).toEqual({ id: paired!.device.id, label: "My phone", role: "drive" });
    expect(store.gated).toBe(true); expect(read()).not.toContain(paired!.token);
    expect(statSync(file).mode & 0o777).toBe(0o600); expect(reopen().gated).toBe(true);
    expect(store.match("not-a-token")).toBeNull(); expect(reopen().match(paired!.token)?.label).toBe("My phone");
  });

  it("returns the active pairing without changing it", () => {
    const { store } = makeStore("active-pairing-"), pairing = store.startPairing(1000);
    expect(store.activePairing(1000)).toEqual(pairing); expect(store.activePairing(601000)).toEqual(pairing);
    expect(store.pair(pairing.code, "Phone", "drive", 1000)).not.toBeNull(); expect(store.activePairing(1000)).toBeNull();
  });

  it("does not return expired or exhausted pairing codes", () => {
    const { store: expired } = makeStore("expired-pairing-");
    expired.startPairing(1000); expect(expired.activePairing(601001)).toBeNull();
    const { store: exhausted } = makeStore("exhausted-pairing-"), { code } = exhausted.startPairing(1000);
    for (let i = 0; i < 5; i++) expect(exhausted.pair(wrongCode(code), "Wrong", "drive", 1000)).toBeNull();
    expect(exhausted.activePairing(1000)).toBeNull();
  });

  it("expires a code after ten minutes and after five wrong tries", () => {
    const { store } = makeStore("s-"), started = Date.now(), { code } = store.startPairing(started);
    expect(store.pair(code, "late", "drive", started + 10 * 60_000 + 1)).toBeNull();
    const second = store.startPairing().code;
    for (let i = 0; i < 5; i++) expect(store.pair(wrongCode(second), "x", "drive")).toBeNull();
    expect(store.pair(second, "x", "drive")).toBeNull();
  });

  it("keeps a first-pair retry open, preserves issued candidates across replaced codes, and bounds them", () => {
    const { store, reopen } = makeStore("retry-"), now = Date.now();
    const replaced = store.startPairing(now).code, firstCode = store.startPairing(now + 1).code;
    expect(store.pair(replaced, "obsolete", "drive", now + 1)).toBeNull();
    const lost = store.pair(firstCode, "Lost cookie", "drive", now + 1)!;
    const retry = store.pair(store.startPairing(now + 2).code, "Retry", "drive", now + 2)!;
    expect(store.gated).toBe(false); expect(store.list(null)).toEqual([]);
    expect(store.match(retry.token, now + 3)).toEqual(retry.device);
    expect(store.gated).toBe(true); expect(store.match(lost.token, now + 4)).toBeNull(); expect(store.list(null)).toHaveLength(1);
    expect(store.revoke(retry.device.id)).toBe(true); expect(store.gated).toBe(true);
    expect(store.match(lost.token, now + 5)).toBeNull(); expect(store.list(null)).toEqual([]); expect(reopen().gated).toBe(true);

    const { store: bounded } = makeStore("bounded-");
    const issued = Array.from({ length: 9 }, (_, i) => bounded.pair(bounded.startPairing(now + i * 2).code, `Device ${i}`, "drive", now + i * 2)!);
    expect(bounded.match(issued[0]!.token, now + 20)).toBeNull();
    expect(bounded.gated).toBe(false); expect(bounded.list(null)).toEqual([]);
    expect(bounded.match(issued[8]!.token, now + 20)).not.toBeNull(); expect(bounded.gated).toBe(true);
  });

  it("expires unconfirmed first-pair cookies and loses them on restart without closing the gate", () => {
    const { store, reopen } = makeStore("candidate-expiry-"), started = Date.now();
    const paired = store.pair(store.startPairing(started).code, "Expired", "drive", started)!;
    expect(store.match(paired.token, started + 10 * 60_000 + 1)).toBeNull();
    expectOpenEmpty(store, reopen);
  });

  it("renames, revokes, and marks the caller's device", () => {
    const { store, reopen } = makeStore("r-"), a = pairDirect(store, "A"), b = pairDirect(store, "B", "drive", false);
    const reloaded = reopen();
    expect(reloaded.gated).toBe(true); expect(reloaded.list(null).find((d) => d.id === b.device.id)?.last_seen_at).toBeNull();
    store.match(b.token);
    expect(store.list(a.device.id).map((d) => [d.label, d.current])).toEqual([["A", true], ["B", false]]);
    expect(store.update(b.device.id, { label: "Bee" })?.label).toBe("Bee");
    expect(store.revoke(a.device.id)).toBe(true); expect(store.revoke(a.device.id)).toBe(false);
    expect(store.match(a.token)).toBeNull(); expect(store.match(b.token)?.label).toBe("Bee");
    // revoking the last device does not reopen the gate, not even after a restart
    expect(store.revoke(b.device.id)).toBe(true); expect(store.gated).toBe(true); expect(reopen().gated).toBe(true);
  });
});

describe("revoking a device unless an account vouches for it", () => {
  it("leaves a device that linked itself to that account since the caller read the list, and removes any other", async () => {
    const { store } = makeStore("revoke-unless-"), own = await pairRelay(store, "Own phone");
    expectLink(store, own.device.id, own.key);
    const kept = await del(store, own.device.id, "acct_1");
    expect([kept.status, await kept.json()]).toEqual([409, { error: { code: "account_member", message: "that device is a member of the account by now" } }]);
    expect(store.list(null).map((d) => d.id)).toEqual([own.device.id]);
    // a member of another account is vouched for by nobody the caller named, and one in no account by nobody at all
    await expectDel(store, own.device.id, "acct_2");
    await expectDel(store, (await pairRelay(store, "Stray")).device.id, "acct_1");
    expect(store.list(null)).toEqual([]);
    const member = await pairRelay(store, "Member");
    store.linkAccountKey(member.device.id, member.key, member.key, "acct_1");
    await expectDel(store, member.device.id);
    expect((await del(store, member.device.id, "acct_1")).status).toBe(404);
  });
});

describe("a key held by a member row and a pairing made on this PC", () => {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString(), member = "m000000000000001";
  const twoRows = async (pairLabel: string | null = "Local") => {
    const root = temps.make("same-key-"), key = (await relayKeys()).publicKeySpki;
    writeReg(root, [
      row({ id: "s000000000000001", label: "Signer", token_hash: "h1", relay_public_key: (await relayKeys()).publicKeySpki, created_at: ago(600_000), account: "acct_1" }),
      row({ id: member, label: "Member", token_hash: "h2", relay_public_key: key, created_at: ago(300_000), account: "acct_1", added_by: "s000000000000001" }),
    ], ago(600_000));
    const store = new DeviceStore(root), closed: string[] = [];
    store.onRevoke(member, () => closed.push(member));
    const local = pairLabel === null ? null : store.pairRelayApproved(pairLabel, key, { path: "code" })!.device;
    return { root, key, store, closed, local };
  };

  it("revoking the pairing ends the member row of that key too", async () => {
    const { root, store, closed, local } = await twoRows(), announced: string[] = [];
    store.onRemoved((e) => announced.push(e.device_id));
    expect(store.revoke(local!.id)).toBe(true);
    expect([closed, store.sessionRow(member), store.has(member)]).toEqual([[member], null, false]);
    expect(announced.sort()).toEqual([local!.id, member].sort());
    expect(new DeviceStore(root).has(member)).toBe(false);
  });

  it("the revoke route hands every row it took to the cleanup", async () => {
    const { store, local } = await twoRows(), cleaned: string[] = [];
    await expectDel(store, local!.id, undefined, (ids) => cleaned.push(...ids));
    expect(cleaned.sort()).toEqual([local!.id, member].sort());
  });

  it("a revoke unless the device is a member of an account leaves both rows when the key's other row is a member", async () => {
    const { key, store, closed, local } = await twoRows();
    expect((await del(store, local!.id, "acct_1")).status).toBe(409);
    expect([store.has(local!.id), store.has(member), closed, store.isTombstoned(key)]).toEqual([true, true, [], false]);
  });

  it("a revoke leaves a row of the key that its tombstone does not cover", async () => {
    const { key, store, closed, local } = await twoRows(), later = store.pairRelayApproved("Later", key, { path: "code" })!.device;
    let laterClosed = 0;
    store.onRevoke(later.id, () => { laterClosed++; });
    // a clock set back before the pairings: the tombstone is older than both, so it covers the member row alone
    withTime(new Date(Date.now() - 3_600_000), () => expect(store.revoke(local!.id)).toBe(true));
    expect([store.has(local!.id), store.has(member), store.has(later.id), closed, laterClosed]).toEqual([false, false, true, [member], 0]);
  });

  it("a revoke ends a pairing code that another row it took holds", async () => {
    const { store, local } = await twoRows();
    store.startPairing(Date.now(), { remote: true, startedBy: local!.id, memberRequired: false, by: local!.id });
    expect(store.activePairing()).not.toBeNull();
    expect(store.revoke(member)).toBe(true);
    expect([store.has(local!.id), store.activePairing()]).toEqual([false, null]);
  });

  it("a remove signed before the pairing keeps the pairing and takes the member row", async () => {
    const { root, key, store, closed } = await twoRows(null), issuedAt = ago(1000);
    const local = store.pairRelayApproved("Local again", key, { path: "code" })!.device;
    expect(store.removeAccountKey(key, "acct_1", { id: "rec_1", issuedAt })).toBe(true);
    expect([closed, store.has(member), store.has(local.id), store.accountSigner(key, "acct_1"), store.isTombstoned(key)]).toEqual([[member], false, true, null, false]);
    const restarted = new DeviceStore(root);
    expect([restarted.has(member), restarted.has(local.id)]).toEqual([false, true]);
    expect(store.removeAccountKey(key, "acct_1", { id: "rec_1", issuedAt })).toBe(false);
  });
});

describe("revoking a device that holds a pairing code", () => {
  it("ends the code that device started through the relay, so nobody pairs with it after the device is gone", async () => {
    const { store } = makeStore("revoke-code-relay-"), { device: stranger, key } = await pairRelay(store, "Stranger");
    let told = 0;
    store.onPairingStarted(() => { told++; });
    const started = await api(store, "POST", "/api/devices/pair/start", { level: "full", via: "relay", role: "drive", device: stranger }, key);
    expect(started.status).toBe(200);
    const { code } = await started.json() as { code: string };
    expect(store.activePairing()?.code).toBe(code);
    await expectDel(store, stranger.id);
    expect(store.activePairing()).toBeNull(); expect(told).toBe(2);
    expect(store.pairRelay(code, "Stranger 2", (await relayKeys()).publicKeySpki)).toBeNull();
    expect(store.list(null)).toEqual([]);
  });

  it("ends the code a device paired at this PC's own address started, and leaves a code nobody revoked started", async () => {
    const { store } = makeStore("revoke-code-direct-"), laptop = pairDirect(store, "Laptop").device, tablet = pairDirect(store, "Tablet").device;
    const { code } = await (await api(store, "POST", "/api/devices/pair/start", { level: "full", via: "device", role: "drive", device: laptop })).json() as { code: string };
    await expectDel(store, tablet.id); expect(store.activePairing()?.code).toBe(code);
    await expectDel(store, laptop.id); expect(store.activePairing()).toBeNull();
    expect(store.pair(code, "Too late", "drive")).toBeNull();
    const phone = pairDirect(store, "Phone").device;
    const own = await (await api(store, "POST", "/api/devices/pair/start", LOCAL)).json() as { code: string };
    await expectDel(store, phone.id); expect(store.activePairing()?.code).toBe(own.code);
  });

  it("starts no code for a device that is gone by then, and hands it none: no later revoke would end it", async () => {
    const { store } = makeStore("revoke-code-gone-"), laptop = pairDirect(store, "Laptop").device;
    // revoked while its request was on its way (a relay round trip, a look-up of who asks)
    expect(store.revoke(laptop.id)).toBe(true);
    expect(() => store.startPairing(Date.now(), { remote: false, startedBy: null, memberRequired: false, by: laptop.id })).toThrow(DeviceGoneError);
    expect(() => store.startPairing(Date.now(), { remote: true, startedBy: laptop.id, memberRequired: false })).toThrow(DeviceGoneError);
    expect(store.activePairing()).toBeNull();
    const own = store.startPairing();
    expect(() => store.holdPairing(laptop.id)).toThrow(DeviceGoneError);
    const refused = await api(store, "POST", "/api/devices/pair/start", { level: "full", via: "device", role: "drive", device: laptop });
    expect([refused.status, await refused.json()]).toEqual([401, { error: { code: "unauthorized", message: "this device is no longer paired" } }]);
    expect(store.activePairing()?.code).toBe(own.code);
    for (let i = 0; i < 12; i++) expect(() => store.startPairing(Date.now(), { remote: false, startedBy: null, memberRequired: false, by: laptop.id })).toThrow(DeviceGoneError);
    expect(store.startPairing().code).toMatch(/^\d{6}$/);
  });

  it("ends a code a device was handed, not only one it started", () => {
    const { store } = makeStore("revoke-code-handed-"), laptop = pairDirect(store, "Laptop").device, own = store.startPairing();
    store.holdPairing(laptop.id);
    expect(store.revoke(laptop.id)).toBe(true); expect(store.activePairing()).toBeNull(); expect(store.pair(own.code, "Too late", "drive")).toBeNull();
  });
});

// The relay tab's QR code (POST /api/relay/offer with x-ovis-no-account-only): whoever scans it signed in becomes the
// PC's first account member, so it is for a PC in no account only.
describe("how a device a code started through the relay let in joined its account", () => {
  const startCode = async (store: DeviceStore, device: { id: string; label: string; role: "drive" | "watch" }, key: string) => {
    const started = await api(store, "POST", "/api/devices/pair/start", { level: "full", via: "relay", role: "drive", device }, key);
    expect(started.status).toBe(200);
    return (await started.json() as { code: string }).code;
  };
  const pairWith = async (store: DeviceStore, code: string, label: string) => {
    const key = (await relayKeys()).publicKeySpki;
    return { device: store.pairRelay(code, label, key)!.device, key };
  };

  it("on its own word when the code's starter was no account member, and with no mark when a member started the code", async () => {
    const { store, stored } = makeStore("joined-by-starter-"), starter = await pairRelay(store, "Starter");
    const joined = await pairWith(store, await startCode(store, starter.device, starter.key), "Joined");
    expect(stored(joined.device.id)).toMatchObject({ added_by: starter.device.id });
    expect(stored(joined.device.id)).not.toHaveProperty("member_approved_in");
    store.linkAccountKey(joined.device.id, joined.key, joined.key, "acct_1");
    expect(stored(joined.device.id)?.joined_by).toBe("word");
    expect(store.accountRows()).toEqual({ members: 1, unlinked: [starter.device.id], own_word: [joined.device.id] });
    // a code a member starts is that member's approval: the device it lets in links with no mark
    const added = await pairWith(store, await startCode(store, joined.device, joined.key), "Added");
    expect(stored(added.device.id)).toMatchObject({ added_by: joined.device.id, member_approved_in: "acct_1" });
    store.linkAccountKey(added.device.id, added.key, added.key, "acct_1");
    expect(stored(added.device.id)).not.toHaveProperty("joined_by");
    expect(store.accountRows()).toEqual({ members: 2, unlinked: [starter.device.id], own_word: [joined.device.id] });
  });

  it("on its own word when the code's starter joined the account only after starting it", async () => {
    const { store, stored } = makeStore("joined-by-late-member-"), starter = await pairRelay(store, "Starter"), code = await startCode(store, starter.device, starter.key);
    // the starter becomes a member between starting the code and its use: that approves nothing it started before
    store.linkAccountKey(starter.device.id, starter.key, starter.key, "acct_1");
    const later = await pairWith(store, code, "Later");
    expect(stored(later.device.id)).toMatchObject({ added_by: starter.device.id });
    expect(stored(later.device.id)).not.toHaveProperty("member_approved_in");
    store.linkAccountKey(later.device.id, later.key, later.key, "acct_1");
    expect(stored(later.device.id)?.joined_by).toBe("word");
    expect(store.accountRows()).toEqual({ members: 2, unlinked: [], own_word: [starter.device.id, later.device.id] });
  });

  it("on its own word when it links into another account than the one whose member approved it", async () => {
    const { store, stored } = makeStore("joined-by-other-account-"), member = await pairRelay(store, "Member");
    store.linkAccountKey(member.device.id, member.key, member.key, "acct_1");
    const approved = await pairWith(store, await startCode(store, member.device, member.key), "Approved");
    expect(stored(approved.device.id)).toMatchObject({ added_by: member.device.id, member_approved_in: "acct_1" });
    // the member goes, the PC is in no account, and the device links into another one
    await expectDel(store, member.device.id);
    expect(store.account()).toBeNull();
    store.linkAccountKey(approved.device.id, approved.key, approved.key, "acct_2");
    expect(stored(approved.device.id)?.joined_by).toBe("word");
    expect(store.accountRows()).toEqual({ members: 1, unlinked: [], own_word: [approved.device.id] });
  });
});

describe("a pairing code made only for a PC in no account", () => {
  it("is not made on a PC in an account, and leaves the code pending there as it was", async () => {
    const { store } = makeStore("no-account-code-refused-"), member = await pairRelay(store, "Phone");
    expectLink(store, member.device.id, member.key);
    const own = store.startPairing();
    let told = 0;
    store.onPairingStarted(() => { told++; });
    expect(() => store.pairingForNoAccount()).toThrow(PcInAccountError);
    expect([store.activePairing()?.code, told]).toEqual([own.code, 0]);
    for (let i = 0; i < 12; i++) expect(() => store.pairingForNoAccount()).toThrow(PcInAccountError);
    expect(store.revoke(member.device.id)).toBe(true);
    expect(store.pairingForNoAccount().code).toMatch(/^\d{6}$/);
  });

  it("is a fresh code, never one another place started, and the same one when asked again", () => {
    const { store } = makeStore("no-account-code-fresh-");
    store.startPairing();
    let started = 0;
    store.onPairingStarted(() => { started++; });
    const qr = store.pairingForNoAccount();
    expect(started).toBe(1); expect(store.activePairing()).toEqual(qr);
    expect(store.pairingForNoAccount()).toEqual(qr); expect(started).toBe(1);
    store.startPairing(); store.pairingForNoAccount(); expect(started).toBe(3);
  });

  it("is held by the paired device that asked for it, and goes with it", async () => {
    const { store } = makeStore("no-account-code-held-"), laptop = await pairRelay(store, "Laptop"), qr = store.pairingForNoAccount(laptop.device.id);
    expect(store.revoke(laptop.device.id)).toBe(true); expect(store.activePairing()).toBeNull();
    expect(store.pairRelay(qr.code, "Too late", (await relayKeys()).publicKeySpki)).toBeNull();
    expect(() => store.pairingForNoAccount(laptop.device.id)).toThrow(DeviceGoneError);
  });

  it("ends when the PC joins an account another way, so nobody scans it into a PC that has members", async () => {
    const { store } = makeStore("no-account-code-joined-"), laptop = await pairRelay(store, "Laptop"), qr = store.pairingForNoAccount();
    let told = 0;
    store.onPairingStarted(() => { told++; });
    expectLink(store, laptop.device.id, laptop.key);
    expect([store.activePairing(), told]).toEqual([null, 1]);
    expect(store.pairRelay(qr.code, "Stranger", (await relayKeys()).publicKeySpki)).toBeNull();
    expect(store.pair(qr.code, "Stranger", "drive")).toBeNull();
    expect(store.list(null).map((d) => d.label)).toEqual(["Laptop"]);
  });

  it("pairs nobody on a PC in an account even when it is still pending there", async () => {
    const { store } = makeStore("no-account-code-guard-"), laptop = await pairRelay(store, "Laptop"), qr = store.pairingForNoAccount();
    const pending: unknown = Reflect.get(store, "pending");
    expectLink(store, laptop.device.id, laptop.key);
    // the end on join is one guard; the check at redeem is the other, should a code outlive the join
    Reflect.set(store, "pending", pending);
    expect(store.pairRelay(qr.code, "Stranger", (await relayKeys()).publicKeySpki)).toBeNull();
    expect(store.activePairing()).toBeNull(); expect(store.list(null).map((d) => d.label)).toEqual(["Laptop"]);
  });

  it("lets the device that scans it in, which then makes the PC its account's", async () => {
    const { store } = makeStore("no-account-code-scanned-"), key = (await relayKeys()).publicKeySpki;
    const phone = store.pairRelay(store.pairingForNoAccount().code, "Phone", key)!.device;
    expectLink(store, phone.id, key); expect(store.account()).toBe("acct_1");
    expect(() => store.pairingForNoAccount()).toThrow(PcInAccountError);
  });

  it("is not replaced past its ten minutes while a device that paired with it in time may still link, and is once none may", async () => {
    for (const links of [true, false]) {
      const { store } = makeStore("no-account-code-finishing-"), clock = new TestClock();
      store.useClock(clock);
      const made = Date.now(), qr = store.pairingForNoAccount(null, made), key = (await relayKeys()).publicKeySpki;
      const phone = store.pairRelay(qr.code, "Phone", key)!.device;
      clock.advance(5_000);
      // the QR code's ten minutes are over and the page asks for its next code: the phone has 25 s left to link
      let finishing: unknown;
      try { store.pairingForNoAccount(null, made + CODE_TTL_MS + 1); } catch (e) { finishing = e; }
      expect(finishing).toBeInstanceOf(PairingFinishingError); expect((finishing as PairingFinishingError).retryAfter).toBe(25);
      if (links) {
        expectLink(store, phone.id, key);
        expect(() => store.pairingForNoAccount(null, made + CODE_TTL_MS + 2)).toThrow(PcInAccountError);
      } else {
        clock.advance(PAIRING_LINK_MS);
        const next = store.pairingForNoAccount(null, made + CODE_TTL_MS + 2);
        expect(next.code).toMatch(/^\d{6}$/); expect(store.activePairing(made + CODE_TTL_MS + 2)).toEqual(next);
      }
    }
  });

  it("keeps a device that links with a key this PC removed after a restart, also when the clock was set back and the removal could not be cleared", async () => {
    const { store, reopen } = makeStore("no-account-code-clock-back-"), first = await pairRelay(store, "Phone");
    expect(store.revoke(first.device.id)).toBe(true);
    const phone = store.pairRelay(store.pairingForNoAccount().code, "Phone", first.key)!.device;
    Reflect.set(store, "clearTombstone", () => { throw new Error("disk full"); });
    withSpy(spyOn(console, "error").mockImplementation(() => {}), () =>
      withTime(new Date(Date.now() - 60_000), () => expectLink(store, phone.id, first.key)));
    const restarted = reopen();
    expect(restarted.list(null).map((d) => d.id)).toEqual([phone.id]); expect(restarted.isTombstoned(first.key)).toBe(false);
  });

  it("leaves a code made any other way pending when the PC joins an account", async () => {
    const { store } = makeStore("no-account-code-other-"), laptop = await pairRelay(store, "Laptop"), own = store.startPairing();
    expectLink(store, laptop.device.id, laptop.key); expect(store.activePairing()?.code).toBe(own.code);
  });
});

describe("revoke all", () => {
  it("revoke all is atomic and stays gated after restart", () => {
    const { store, reopen, read } = makeStore("revoke-all-"), a = pairDirect(store, "A"), b = pairDirect(store, "B", "watch"), closed: string[] = [];
    store.onRevoke(a.device.id, () => closed.push("a")); store.onRevoke(a.device.id, () => closed.push("a2")); store.onRevoke(b.device.id, () => closed.push("b"));
    expect(store.revokeAll().sort()).toEqual([a.device.id, b.device.id].sort()); expect(closed.sort()).toEqual(["a", "a2", "b"]);
    expect(store.list(null)).toEqual([]); expect(store.has(a.device.id)).toBe(false);
    expect(store.match(a.token)).toBeNull(); expect(store.match(b.token)).toBeNull(); expect(store.gated).toBe(true);
    expect(JSON.parse(read())).toEqual({ gate_closed_at: expect.any(String), devices: [] });
    const reloaded = reopen();
    expect(reloaded.gated).toBe(true); expect(reloaded.match(a.token)).toBeNull();
    store.onRevoke(a.device.id, () => closed.push("late")); expect(closed).toContain("late");
    expect(store.revokeAll()).toEqual([]); expect(reopen().gated).toBe(true);
  });

  it("save failure preserves pending and live devices", () => {
    const { store, reopen } = makeStore("revoke-all-failure-"), live = pairDirect(store, "Live"), pendingCode = store.startPairing().code;
    let closed = false;
    store.onRevoke(live.device.id, () => { closed = true; });
    withFsError("fsyncSync", "EIO: i/o error, fsync", () => {
      expect(() => store.revokeAll()).toThrow("EIO"); expect(closed).toBe(false);
      expect(store.list(null).map((d) => d.label)).toEqual(["Live"]); expect(store.match(live.token)?.label).toBe("Live");
    });
    expect(reopen().match(live.token)?.label).toBe("Live");
    expect(store.pair(pendingCode, "Second", "drive")).not.toBeNull();
    expect(store.revokeAll()).toHaveLength(2); expect(closed).toBe(true);
  });

  it("unconfirmed credentials and pending codes are void", () => {
    const { store, reopen } = makeStore("revoke-all-void-"), candidate = pairDirect(store, "Candidate", "drive", false), code = store.startPairing().code;
    expect(store.gated).toBe(false); expect(store.revokeAll()).toEqual([]);
    // revoking closes the gate durably even though no device was ever confirmed
    expect(store.gated).toBe(true); expect(reopen().gated).toBe(true);
    expect(store.match(candidate.token)).toBeNull(); expect(store.pair(code, "Stale code", "drive")).toBeNull(); expect(store.list(null)).toEqual([]);
    const notices: string[] = [];
    store.onPaired((e) => notices.push(e.label));
    expect(store.match(pairDirect(store, "Fresh", "drive", false).token)?.label).toBe("Fresh"); expect(notices).toEqual(["Fresh"]);
  });

  it("notice occurs once after durable enrollment", () => {
    const { store } = makeStore("paired-notice-"), events: DevicePairedEvent[] = [], stop = store.onPaired((e) => events.push(e));
    const first = pairDirect(store, "  First   phone ", "drive", false);
    expect(events).toEqual([]); expect(store.match(first.token)).not.toBeNull(); expect(store.match(first.token)).not.toBeNull();
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({ type: "device-paired", event_id: expect.stringMatching(/^[0-9a-f]{16}$/), device_id: first.device.id, label: "  First   phone ", enrolled_at: expect.any(String) });
    expect(Date.parse(events[0]!.enrolled_at)).not.toBeNaN();
    const second = pairDirect(store, "Second", "drive", false);
    expect(events).toHaveLength(2); expect(events[1]!.device_id).toBe(second.device.id); expect(events[1]!.event_id).not.toBe(events[0]!.event_id);
    store.match(second.token, Date.now() + 120_000); store.update(second.device.id, { label: "Renamed" }); expect(events).toHaveLength(2);
    const code = store.startPairing().code;
    withFsError("fsyncSync", "EIO: i/o error, fsync", () => expect(() => store.pair(code, "Failed", "drive")).toThrow("EIO"));
    expect(events).toHaveLength(2); stop();
    expect(store.pair(code, "Unheard", "drive")).not.toBeNull(); expect(events).toHaveLength(2);
  });

  it("tells the moment of enrollment, not of issue, and the browser that asked for it", () => {
    const { store } = makeStore("enrolled-at-"), heard: { event: DevicePairedEvent; origin: readonly string[] }[] = [];
    store.onPaired((event, origin) => heard.push({ event, origin }));
    const issuedAt = Date.parse("2026-10-21T12:00:00.000Z"), confirmedAt = Date.parse("2026-10-21T12:05:00.000Z"), self = ["a".repeat(32), "b".repeat(32)];
    const first = store.pair(store.startPairing(issuedAt).code, "Phone", "drive", issuedAt, self)!;
    expect(heard).toEqual([]); expect(store.match(first.token, confirmedAt)).not.toBeNull();
    expect(heard).toEqual([{ event: expect.objectContaining({ device_id: first.device.id, enrolled_at: "2026-10-21T12:05:00.000Z" }), origin: self }]);
    const gatedAt = Date.parse("2026-10-21T12:07:30.000Z"), second = store.pair(store.startPairing(gatedAt).code, "Tablet", "drive", gatedAt)!;
    expect(heard[1]).toEqual({ event: expect.objectContaining({ device_id: second.device.id, enrolled_at: "2026-10-21T12:07:30.000Z" }), origin: [] });
  });

  it("reads every stream key a browser holds and ignores malformed ones", () => {
    const a = "a".repeat(32), b = "b".repeat(32), keys = (cookie: string) => streamKeys(new Request("http://host/", { headers: { cookie } }));
    expect(keys(`ovis_stream_${a}=1; other=x; ovis_stream_${b}=1`)).toEqual([a, b]);
    expect(keys(`ovis_stream_${a}=0; ovis_stream_${"A".repeat(32)}=1; ovis_stream_abc=1; ovis_stream=${a}; =1; %zz; ovis_stream_${b}=1`)).toEqual([b]);
    expect(keys("")).toEqual([]);
    const many = Array.from({ length: 12 }, (_, i) => i.toString(16).repeat(32));
    expect(keys(many.map((k) => `ovis_stream_${k}=1`).join("; "))).toEqual(many.slice(0, 8));
    expect(sameBrowser([a, b], [b])).toBe(true); expect(sameBrowser([a], [b])).toBe(false); expect(sameBrowser([], [a])).toBe(false);
    // the cookie that issues one: its own name, no authority, a year like the device cookie
    expect(streamCookie(a, true)).toBe(`ovis_stream_${a}=1; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000; Secure`);
    expect(streamCookie(a, false)).not.toContain("Secure"); expect(newStreamKey()).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("labels and owner", () => {
  it("trims labels and falls back", () => {
    for (const [input, want] of [["  my   phone ", "my phone"], ["", "Device"], [42, "Device"]] as const) expect(normalizeLabel(input, "Device")).toBe(want);
    expect(normalizeLabel("x".repeat(80), "Device")).toHaveLength(48);
  });

  it("reads the PC's login out of tailscale status", () => {
    const status = JSON.stringify({ Self: { UserID: 42 }, User: { "42": { LoginName: "me@example.com" }, "43": { LoginName: "them@example.com" } } });
    // a real id is past 2^53: as a double it becomes ...136 and names nobody (#526); a tagged node's user entry is the node itself
    const tagged = JSON.stringify({ Self: { UserID: 7, Tags: ["tag:server"] }, User: { "7": { LoginName: "pc.tailnet.ts.net" } } });
    for (const [raw, want] of [[status, "me@example.com"], [JSON.stringify({ Self: { UserID: 99 }, User: {} }), null], ['{"Self":{"UserID":15633668397603135},"User":{"15633668397603135":{"LoginName":"me@example.com"}}}', "me@example.com"], [null, null], ["nope", null], [tagged, null]] as const) {
      expect(parseTailscaleOwner(raw)).toBe(want);
    }
    expect(isTaggedNode(status)).toBeFalse(); expect(isTaggedNode(tagged)).toBeTrue(); expect(isTaggedNode(null)).toBeFalse();
  });
});

it("reports failed registry writes without committing a pair, rename or revocation in memory", () => {
  const { root, store, reopen } = makeStore("write-failure-"), first = pairDirect(store, "Original"), code = store.startPairing().code;
  let closed = false;
  store.onRevoke(first.device.id, () => { closed = true; });
  withFsError("renameSync", "EXDEV: rename refused", () => {
    expect(() => store.pair(code, "Failed pair", "drive")).toThrow("EXDEV");
    expect(() => store.update(first.device.id, { label: "Failed rename" })).toThrow("EXDEV");
    expect(() => store.revoke(first.device.id)).toThrow("EXDEV");
  });
  expect(closed).toBe(false); expect(readdirSync(root)).toEqual(["devices.json"]);
  expect(store.list(null).map((d) => d.label)).toEqual(["Original"]);
  expect(store.match(first.token)?.label).toBe("Original"); expect(reopen().match(first.token)?.label).toBe("Original");
  expect(store.pair(code, "Retry", "drive")).not.toBeNull();
  expect(store.revoke(first.device.id)).toBe(true); expect(closed).toBe(true); expect(reopen().match(first.token)).toBeNull();
});

it("does not authorize a first-pair cookie when promotion cannot be persisted", () => {
  const { root, store, reopen } = makeStore("promotion-failure-"), candidate = pairDirect(store, "Pending", "drive", false);
  withFsError("fsyncSync", "EIO: i/o error, fsync", () => expect(() => store.match(candidate.token)).toThrow("EIO"));
  expect(readdirSync(root)).toEqual([]); expectOpenEmpty(store, reopen);
  expect(store.match(candidate.token)).toEqual(candidate.device);
  expect(store.gated).toBe(true); expect(reopen().match(candidate.token)).toEqual(candidate.device);
});

it("does not commit a failed revocation", () => {
  const { root, store, reopen, read } = makeStore("revoke-failure-"), only = pairDirect(store, "Phone"), before = read(), receipts: string[] = [];
  store.onRevoke(only.device.id, () => { receipts.push(only.device.id); });
  const realWrite = privateStateFs.writeSync;
  let writes = 0;
  withSpy(spyOn(privateStateFs, "writeSync").mockImplementation(((fd: number, buf: Buffer, off: number, len: number) =>
    realWrite(fd, buf, off, ++writes === 1 ? 7 : len)) as typeof realWrite), () =>
    withFsError("fsyncSync", "EIO: i/o error, fsync", () => expect(() => store.revoke(only.device.id)).toThrow("EIO")));
  expect(writes).toBe(2); expect(receipts).toEqual([]); expect(store.has(only.device.id)).toBe(true);
  expect(store.match(only.token)?.id).toBe(only.device.id); expectIntact(root, read, before);
  expect(store.revoke(only.device.id)).toBe(true); expect(receipts).toEqual([only.device.id]);
  const reopened = reopen();
  expect(reopened.gated).toBe(true); expect(reopened.match(only.token)).toBeNull(); expect(reopened.list(null)).toEqual([]);
});

it("flushes the last-seen update before it replaces the registry", () => {
  const { store, reopen } = makeStore("last-seen-"), paired = pairDirect(store, "Phone", "drive", false), confirmedAt = Date.now();
  const fsync = spyOn(privateStateFs, "fsyncSync");
  withSpy(fsync, () => {
    store.match(paired.token, confirmedAt);
    const authorizationSyncs = fsync.mock.calls.length;
    expect(authorizationSyncs).toBeGreaterThanOrEqual(1);
    store.match(paired.token, confirmedAt + 61_000);
    expect(fsync.mock.calls.length).toBeGreaterThan(authorizationSyncs);
  });
  expect(reopen().list(null)[0]?.last_seen_at).toBe(new Date(confirmedAt + 61_000).toISOString());
});

it("notes when a relay device was last seen, at most once a minute on disk", async () => {
  const { root, store, reopen, read } = makeStore("relay-last-seen-"), pairedAt = Date.now() - 120_000;
  const { device, keys } = await pairRelay(store, "Phone", pairedAt);
  expect(reopen().list(null)[0]?.last_seen_at).toBe(new Date(pairedAt).toISOString());
  const seenAt = Date.now();
  for (const [at, saved] of [[seenAt, seenAt], [seenAt + 30_000, seenAt], [seenAt + 61_000, seenAt + 61_000]] as const) {
    expect(await authRelay(store, device.id, keys.privateKey, at)).toEqual(device);
    expect(reopen().list(null)[0]?.last_seen_at).toBe(new Date(saved).toISOString());
  }
  const before = read(), blocked = new DeviceStore(root, "Sibling registry unreadable");
  expect(await authRelay(blocked, device.id, keys.privateKey, seenAt + 200_000)).toEqual(device);
  expect(read()).toBe(before);
});

it("keeps the previous registry intact and the credential valid when a last-seen write fails before rename", () => {
  const { root, store, reopen, read } = makeStore("last-seen-failure-"), paired = pairDirect(store, "Phone", "drive", false), confirmedAt = Date.now();
  store.match(paired.token, confirmedAt);
  const before = read(), rename = spyOn(privateStateFs, "renameSync").mockImplementation(() => { throw new Error("EXDEV: rename refused"); });
  withSpy(rename, () => { expect(store.match(paired.token, confirmedAt + 61_000)).toEqual(paired.device); expect(rename).toHaveBeenCalledTimes(1); });
  expectIntact(root, read, before);
  const reopened = reopen();
  expect(reopened.error).toBeNull(); expect(reopened.list(null)[0]?.last_seen_at).toBe(new Date(confirmedAt).toISOString());
  expect(reopened.match(paired.token, confirmedAt + 62_000)).toEqual(paired.device);
});
