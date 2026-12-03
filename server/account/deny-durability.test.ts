import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DeviceStore, readDeviceRegistry } from "../devices.ts";
import { privateStateFs } from "../private-state.ts";
import { tempTracker } from "../server-test-helpers.ts";
import { PcAccountState } from "./pc-binding.ts";
import { REMOVAL_FILE, RemovalEvidence } from "./removal-evidence.ts";
import { SafetyLog } from "./safety-log.ts";

const lockedDirs: string[] = [];
const temps = tempTracker("ovis-deny-");
afterEach(() => {
  for (const d of lockedDirs.splice(0)) chmodSync(d, 0o700);
  temps.cleanup();
});

const key = () => generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ format: "der", type: "spki" }).toString("base64url");
const dir = () => temps.make();

function store(at: string): DeviceStore {
  const log = SafetyLog.open(at);
  return new DeviceStore(at, null, null, { safety: log, pc: PcAccountState.open(at), removals: RemovalEvidence.open(at, log) });
}

const pairRelay = (devices: DeviceStore, k = key(), label = "A") => devices.pairRelay(devices.startPairing().code, label, k)!.device.id;
function pairCookie(devices: DeviceStore) {
  const cookie = devices.pair(devices.startPairing().code, "Laptop", "drive")!;
  devices.match(cookie.token);
  return cookie;
}
const writeIntent = (at: string) => writeFileSync(join(at, "revoke-all.json"), JSON.stringify({ id: "a".repeat(32), by: "pc", at: new Date().toISOString() }), { mode: 0o600 });

function withRenameFault(targetPath: string, fn: () => void) {
  const rename = privateStateFs.renameSync;
  privateStateFs.renameSync = (from, to) => {
    if (to === targetPath) throw new Error("simulated EIO");
    return rename(from, to);
  };
  try { fn(); } finally { privateStateFs.renameSync = rename; }
}

function withReadOnlyDir(at: string, fn: () => void) {
  lockedDirs.push(at);
  chmodSync(at, 0o500);
  try { fn(); } finally { chmodSync(at, 0o700); }
}

describe("a deny holds for every row and every live session (P8, S19)", () => {
  test("P8: a cookie row whose Revoke cannot be written is never acknowledged, and the PC fails closed meanwhile", () => {
    const at = dir();
    const devices = store(at);
    const cookie = pairCookie(devices);
    let closed = false;
    devices.onRevoke(cookie.device.id, () => { closed = true; });
    withReadOnlyDir(at, () => expect(() => devices.revoke(cookie.device.id)).toThrow());
    expect(closed).toBe(true);
    expect(devices.match(cookie.token)).toBeNull();
    expect(devices.accountError).not.toBeNull();
  });

  test("S19: a session signed in before the PC failed closed opens no new stream", () => {
    const at = dir();
    const devices = store(at);
    const row = pairRelay(devices, key(), "Phone");
    expect(devices.sessionRow(row)).not.toBeNull();
    const other = pairRelay(devices, key(), "Tablet");
    withReadOnlyDir(at, () => expect(() => devices.revoke(other)).toThrow());
    expect(devices.sessionRow(row)).toBeNull();
  });

  test("P8: an interrupted Revoke all is finished at start even when the old tombstone file cannot be read", () => {
    const at = dir();
    pairRelay(store(at), key(), "Phone");
    writeIntent(at);
    rmSync(join(at, "account-tombstones.json"), { force: true });
    mkdirSync(join(at, "account-tombstones.json"));
    expect(store(at).list(null)).toEqual([]);
  });

  test("P8: a Revoke whose deny cannot be written changes nothing on disk, and only that key's own deny ends the closing", () => {
    const at = dir();
    const devices = store(at);
    const [a, b] = [key(), key()];
    const [rowA, rowB] = [pairRelay(devices, a, "A"), pairRelay(devices, b, "B")];
    withRenameFault(join(at, REMOVAL_FILE), () => expect(() => devices.revoke(rowA)).toThrow());
    const registry = readDeviceRegistry(join(at, "devices.json"));
    expect(registry.kind === "ok" && registry.devices.some((d) => d.id === rowA)).toBe(true);
    expect(devices.hasKey(a)).toBe(false);
    expect(devices.failsClosed).toBe(true);
    // another key's deny landing does not end it; that key's own deny does
    devices.revoke(rowB);
    expect(devices.failsClosed).toBe(true);
    expect(devices.hasKey(a)).toBe(false);
    devices.revoke(rowA);
    expect(devices.failsClosed).toBe(false);
    expect(store(at).isTombstoned(a)).toBe(true);
  });

  test("P8: a Revoke all that fails after its intent is on disk fails the PC closed and reports the real reason", () => {
    const at = dir();
    const devices = store(at);
    pairRelay(devices);
    withRenameFault(join(at, "devices.json"), () => expect(() => devices.revokeAll()).toThrow());
    expect(devices.failsClosed).toBe(true);
    expect(devices.accountError ?? "").not.toContain("before the upgrade");
  });

  test("P8, S19: a cookie row whose registry write fails stays out for the run, is never told as removed, fails closed, and is live after restart", () => {
    const at = dir();
    const devices = store(at);
    const cookie = pairCookie(devices);
    const told: string[] = [];
    devices.onRemoved((event) => told.push(JSON.stringify(event)));
    withRenameFault(join(at, "devices.json"), () => expect(() => devices.revoke(cookie.device.id)).toThrow());
    expect(told).toEqual([]);
    expect(devices.match(cookie.token)).toBeNull();
    expect(devices.failsClosed).toBe(true);
    expect(store(at).match(cookie.token)).not.toBeNull();
  });

  test("P8, S19: an account removal retried after the folder is repaired writes its deny and ends the closing", () => {
    const at = dir();
    const devices = store(at);
    const k = key();
    pairRelay(devices, k);
    const record = { id: "r".repeat(32), issuedAt: new Date().toISOString() };
    withRenameFault(join(at, REMOVAL_FILE), () => expect(() => devices.removeAccountKey(k, "acct", record)).toThrow());
    expect(devices.failsClosed).toBe(true);
    devices.removeAccountKey(k, "acct", record);
    expect(devices.failsClosed).toBe(false);
    expect(devices.removedByAccount(k)).toBe(true);
  });

  test("P8, T41: a Revoke all finished at start raises the generation, as the live path does", () => {
    const at = dir();
    store(at);
    const before = PcAccountState.open(at).gen();
    writeIntent(at);
    store(at);
    expect(PcAccountState.open(at).gen()).toBeGreaterThan(before);
  });

  test("P8: a removal is told after the registry no longer holds the row", () => {
    const at = dir();
    const devices = store(at);
    const id = pairRelay(devices);
    let onDisk = null as boolean | null;
    devices.onRemoved(() => {
      const registry = readDeviceRegistry(join(at, "devices.json"));
      onDisk = registry.kind === "ok" && registry.devices.some((d) => d.id === id);
    });
    devices.revoke(id);
    expect(onDisk).toBe(false);
  });

  test("P8, S19: a cookie Revoke whose deny fails keeps that row out until its own removal lands, whatever other key is denied", () => {
    const at = dir();
    const devices = store(at);
    const cookie = pairCookie(devices);
    const other = pairRelay(devices, key(), "B");
    withRenameFault(join(at, "account-pc.json"), () => expect(() => devices.revoke(cookie.device.id)).toThrow());
    devices.revoke(other);
    expect(devices.failsClosed).toBe(true);
    expect(devices.match(cookie.token)).toBeNull();
  });

  test("P8, T41: a Revoke recovered at start after a stop before its gen was raised raises it then", () => {
    const at = dir();
    const devices = store(at);
    const id = pairRelay(devices);
    const [registry, counter] = [readFileSync(join(at, "devices.json")), readFileSync(join(at, "account-pc.json"))];
    const before = PcAccountState.open(at).gen();
    devices.revoke(id);
    // the stop: the deny is on disk, the gen raise and the registry write are not
    writeFileSync(join(at, "devices.json"), registry, { mode: 0o600 });
    writeFileSync(join(at, "account-pc.json"), counter, { mode: 0o600 });
    store(at);
    expect(PcAccountState.open(at).gen()).toBeGreaterThan(before);
  });

  test("P8, T20: a Revoke all whose Revokes failed and a second Revoke all keep the first one's keys out", () => {
    const at = dir();
    const devices = store(at);
    const a = key();
    pairRelay(devices, a);
    withRenameFault(join(at, REMOVAL_FILE), () => expect(() => devices.revokeAll()).toThrow());
    expect(readFileSync(join(at, "revoke-all.json"), "utf8")).toContain(a);
    try { devices.revokeAll(); } catch { /* the PC is closed until a start finishes it */ }
    const reopened = store(at);
    expect(reopened.hasKey(a)).toBe(false);
    expect(reopened.isTombstoned(a)).toBe(true);
  });

  test("T3: Revoke all on a store that never closed its gate tells every gate listener", async () => {
    const devices = store(dir());
    let told = false;
    devices.onGateClosed(() => { told = true; });
    devices.revokeAll();
    await Promise.resolve();
    expect(told).toBe(true);
  });

  test("P8, P12: a Revoke all that cannot clear the binding at start keeps its file, and a start after the repair clears it", () => {
    const at = dir();
    const devices = store(at);
    const k = key();
    const id = pairRelay(devices, k);
    devices.linkAccountKey(id, k, k, "acct_1");
    expect(PcAccountState.open(at).account()).toBe("acct_1");
    const binding = readFileSync(join(at, "account-pc.json"));
    writeIntent(at);
    writeFileSync(join(at, "account-pc.json"), "not json", { mode: 0o600 });
    expect(store(at).failsClosed).toBe(true);
    expect(existsSync(join(at, "revoke-all.json"))).toBe(true);
    writeFileSync(join(at, "account-pc.json"), binding, { mode: 0o600 });
    store(at);
    expect(PcAccountState.open(at).account()).toBeNull();
    expect(existsSync(join(at, "revoke-all.json"))).toBe(false);
  });

  test("P8, T20: a Revoke all whose own file cannot be written keeps its rows, and the next Revoke all revokes them", () => {
    const at = dir();
    const devices = store(at);
    const k = key();
    pairRelay(devices, k);
    withRenameFault(join(at, "revoke-all.json"), () => expect(() => devices.revokeAll()).toThrow());
    expect(devices.hasKey(k)).toBe(false);
    expect(devices.failsClosed).toBe(true);
    devices.revokeAll();
    expect(devices.isTombstoned(k)).toBe(true);
    expect(devices.failsClosed).toBe(false);
    const reopened = store(at);
    expect(reopened.isTombstoned(k)).toBe(true);
    expect(reopened.hasKey(k)).toBe(false);
  });
});
