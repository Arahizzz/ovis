import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { newRecordId } from "../../shared/account-records.ts";
import { DeviceStore, readDeviceRegistry, type StoredDevice } from "../devices.ts";
import { tempTracker } from "../server-test-helpers.ts";
import { ADMISSION_FILE } from "./admission-order.ts";
import { PcAccountState } from "./pc-binding.ts";
import { REMOVAL_FILE, RemovalEvidence } from "./removal-evidence.ts";
import { SafetyLog } from "./safety-log.ts";

const ACCOUNT = "acct_1";
const REVOKE_ALL_FILE = "revoke-all.json";
const temps = tempTracker("ovis-removal-commit-");
afterEach(() => temps.cleanup());

const key = () => generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ format: "der", type: "spki" }).toString("base64url");
const stateDir = () => temps.make();

function store(dir: string): DeviceStore {
  const safety = SafetyLog.open(dir);
  return new DeviceStore(dir, null, null, { safety, pc: PcAccountState.open(dir), removals: RemovalEvidence.open(dir, safety) });
}

const rows = (dir: string): StoredDevice[] => {
  const registry = readDeviceRegistry(join(dir, "devices.json"));
  if (registry.kind !== "ok") throw new Error("devices.json unreadable");
  return registry.devices;
};

const pairHere = (devices: DeviceStore, publicKey: string): string => {
  const paired = devices.pairRelay(devices.startPairing().code, "Phone", publicKey);
  if (!paired) throw new Error("pairing failed");
  return paired.device.id;
};

/** Makes the next write of `file` fail: nothing can be renamed over a folder. */
function breakWrites(dir: string, file: string): void {
  rmSync(join(dir, file), { force: true });
  mkdirSync(join(dir, file));
}

const writeRevokeAllIntent = (dir: string) =>
  writeFileSync(join(dir, REVOKE_ALL_FILE), JSON.stringify({ id: randomBytes(16).toString("hex"), by: "pc", at: new Date().toISOString() }), { mode: 0o600 });

const closes = (devices: DeviceStore, id: string) => {
  const seen = { closed: false };
  devices.onRevoke(id, () => { seen.closed = true; });
  return seen;
};

describe("finishing a removal before reporting it (P8)", () => {
  test("T25: failed writes still close sessions, deny stale calls and never acknowledge a failed deny", () => {
    const dir = stateDir();
    const devices = store(dir);
    const [a, b, c] = [key(), key(), key()];
    const idA = pairHere(devices, a);
    const before = PcAccountState.open(dir).gen();

    const sessionA = closes(devices, idA);
    breakWrites(dir, "devices.json");
    expect(() => devices.revoke(idA)).toThrow();
    expect(sessionA.closed).toBe(true);
    expect(devices.sessionRow(idA)).toBeNull();
    expect(PcAccountState.open(dir).gen()).toBeGreaterThan(before);

    const fresh = stateDir();
    const second = store(fresh);
    const [idB, idC] = [pairHere(second, b), pairHere(second, c)];
    const sessionB = closes(second, idB);
    breakWrites(fresh, REMOVAL_FILE);
    expect(() => second.revoke(idB)).toThrow();
    expect(sessionB.closed).toBe(true);
    expect([second.sessionRow(idB), second.sessionRow(idC)]).toEqual([null, null]);
    expect(second.accountError).not.toBeNull();
    expect(second.pair(second.startPairing().code, "New", "drive")).toBeNull();
  });

  test("T20: interrupted Revoke all finishes before serving, even on an empty registry", () => {
    const dir = stateDir();
    const devices = store(dir);
    const [a, b] = [key(), key()];
    devices.linkAccountKey(pairHere(devices, a), a, a, ACCOUNT);
    pairHere(devices, b);
    writeRevokeAllIntent(dir);
    const reopened = store(dir);
    expect(rows(dir)).toEqual([]);
    expect([reopened.gated, reopened.isTombstoned(a), reopened.isTombstoned(b), reopened.account()]).toEqual([true, true, true, null]);
    expect((JSON.parse(readFileSync(join(dir, ADMISSION_FILE), "utf8")) as { clears: { reason: string }[] }).clears.map((c) => c.reason)).toEqual(["revoke_all"]);
    expect(existsSync(join(dir, REVOKE_ALL_FILE))).toBe(false);

    const empty = stateDir();
    const bound = store(empty);
    const only = key();
    bound.linkAccountKey(pairHere(bound, only), only, only, ACCOUNT);
    bound.removeAccountKey(only, ACCOUNT, { id: newRecordId(), issuedAt: new Date().toISOString() });
    expect(rows(empty)).toEqual([]);
    writeRevokeAllIntent(empty);
    const after = store(empty);
    expect([after.gated, after.account(), existsSync(join(empty, REVOKE_ALL_FILE))]).toEqual([true, null, false]);
  });

  test("T26: a durable deny wins after a stop between deny and registry write", () => {
    const dir = stateDir();
    const devices = store(dir);
    const id = pairHere(devices, key());
    const registry = readFileSync(join(dir, "devices.json"), "utf8");
    devices.revoke(id);
    writeFileSync(join(dir, "devices.json"), registry, { mode: 0o600 });
    expect(store(dir).sessionRow(id)).toBeNull();
    expect(rows(dir).some((row) => row.id === id)).toBe(false);
  });

  test("T3: Revoke all closes every cookie candidate and the LAN gate", () => {
    const dir = stateDir();
    const devices = store(dir);
    expect(devices.gated).toBe(false);
    const first = devices.pair(devices.startPairing().code, "Laptop", "drive")!;
    breakWrites(dir, "devices.json");
    expect(() => devices.revokeAll()).toThrow();
    expect([devices.gated, devices.match(first.token), existsSync(join(dir, REVOKE_ALL_FILE))]).toEqual([true, null, true]);
  });

  test("T8: removing a key ends its pending link before that link can commit", () => {
    const dir = stateDir();
    const devices = store(dir);
    const k = key();
    const waiting = devices.pairRelay(devices.pairingForNoAccount().code, "Phone", k);
    expect(waiting).not.toBeNull();
    const id = waiting!.device.id;
    expect(devices.sessionRow(id)?.provisional).toBe(true);
    devices.removeAccountKey(k, ACCOUNT, { id: newRecordId(), issuedAt: new Date().toISOString() });
    expect([devices.sessionRow(id), devices.linkAccountKey(id, k, k, ACCOUNT), devices.account()]).toEqual([null, null, null]);
  });
});
