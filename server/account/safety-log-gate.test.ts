import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SafetyRecord } from "../../shared/account-records.ts";
import { tempTracker } from "../../shared/fs-test-helpers.ts";
import { DeviceStore, readDeviceRegistry } from "../devices.ts";
import { relayFixture } from "../relay/test-helpers.ts";
import { DEVICE_JOURNAL_FILE, pcRecordId, SAFETY_LOG_FILE, SafetyLog } from "./safety-log.ts";

const NO_CHMOD = process.platform === "win32" || process.getuid?.() === 0;
const temps = tempTracker("ovis-safety-gate-");
const fixtures: ReturnType<typeof relayFixture>[] = [];
const lockedDirs: string[] = [];
afterEach(() => {
  for (const dir of lockedDirs.splice(0)) chmodSync(dir, 0o700);
  for (const fixture of fixtures.splice(0)) fixture.app.stop();
  temps.cleanup();
});

const dir = () => temps.make();
const put = (at: string, file: string, value: unknown) =>
  writeFileSync(join(at, file), typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
const lock = (): SafetyRecord =>
  ({ v: 1, id: pcRecordId(), kind: "lock", account: "acct_1", target: null, signer: "pc", signed_at: new Date().toISOString(), signature: "" });
const startAt = (stateDir: string, opts: Parameters<typeof relayFixture>[1] = {}) => {
  const fixture = relayFixture(false, { stateDir, accountOpensAll: true, ...opts });
  fixtures.push(fixture);
  return fixture;
};
const readonlyDir = (at: string) => { chmodSync(at, 0o500); lockedDirs.push(at); };

describe("the safety log holds what it acknowledged (P24, T28, T41, S19)", () => {
  test.each([
    ["T28: a log missing beside the device journal fails closed", DEVICE_JOURNAL_FILE, { v: 1, next_seq: 1, entries: [], seen: {}, open: [], trimmed: 0 }],
    ["P24: numbers account for every entry, so impossible next fails closed", SAFETY_LOG_FILE, { v: 1, next: 2, base: [], entries: [], waiting: [] }],
    ["P24: one id twice among folded lines is a damaged log", SAFETY_LOG_FILE, { v: 1, next: 3, base: [{ id: "a".repeat(32) }, { id: "a".repeat(32) }], entries: [], waiting: [] }],
  ] as const)("%s", (_case, file, doc) => {
    expect(DEVICE_JOURNAL_FILE).toBe("device-journal.json");
    const at = dir();
    put(at, file, doc);
    expect(SafetyLog.open(at).strict).not.toBeNull();
  });

  test("T41: what is in force is worked out at start, before any listener answers", () => {
    const at = dir();
    SafetyLog.open(at).append({ record: lock(), got: "pc" });
    expect(startAt(at).app.context.services.safetyLog?.inForce.locked).toBe(true);
  });

  test.skipIf(NO_CHMOD)("S19: a failed append keeps the log strict and reads as locked until a reload finds it whole", () => {
    const at = dir(), log = SafetyLog.open(at);
    log.append({ record: lock(), got: "pc" });
    log.append({ record: { v: 1, id: pcRecordId(), kind: "unlock", account: "acct_1", target: log.entries()[0]!.record.id, signer: "pc", signed_at: new Date().toISOString(), signature: "" }, got: "pc" });
    expect(log.inForce.locked).toBe(false);
    readonlyDir(at);
    expect(log.append({ record: lock(), got: "pc" }).outcome).toBe("refused");
    chmodSync(at, 0o700);
    expect(log.inForce.locked).toBe(true);
    expect(log.append({ record: lock(), got: "pc" })).toMatchObject({ outcome: "refused", code: "log_unavailable" });
    expect(log.strict).not.toBeNull();
    expect(SafetyLog.open(at).strict).toBeNull();
  });

  test("P24: one folder has one log handle in a process, and a second open is the same handle read again", () => {
    const at = dir(), a = SafetyLog.open(at), first = lock();
    expect(a.append({ record: first, got: "pc" })).toEqual({ outcome: "applied", id: first.id, n: 1 });
    const b = SafetyLog.open(at);
    expect(b).toBe(a);
    const second = lock();
    expect(b.append({ record: second, got: "pc" })).toEqual({ outcome: "applied", id: second.id, n: 2 });
    expect(SafetyLog.open(at).receipt(first.id)).toEqual({ outcome: "applied", id: first.id, n: 1 });
  });

  test("T41: what is in force follows every read of the file, an acknowledged record included", () => {
    const at = dir(), log = SafetyLog.open(at), held = lock();
    put(at, SAFETY_LOG_FILE, { v: 1, next: 2, base: [], waiting: [], entries: [{ n: 1, got: "pc", record: held }] });
    expect(log.append({ record: held, got: "pc" })).toEqual({ outcome: "applied", id: held.id, n: 1 });
    expect(log.inForce.locked).toBe(log.state().locked);
    expect(log.inForce.locked).toBe(true);
  });

  test("T28: an open handle whose log was deleted beside the device journal goes strict and writes no fresh log", () => {
    const at = dir(), log = SafetyLog.open(at);
    log.append({ record: lock(), got: "pc" });
    put(at, DEVICE_JOURNAL_FILE, { v: 1, next_seq: 1, entries: [], seen: {}, open: [], trimmed: 0 });
    rmSync(join(at, SAFETY_LOG_FILE));
    expect(log.append({ record: lock(), got: "pc" })).toMatchObject({ outcome: "refused", code: "log_unavailable" });
    expect(log.strict).not.toBeNull();
    expect(existsSync(join(at, SAFETY_LOG_FILE))).toBe(false);
  });

  test.skipIf(process.platform === "win32")("S19: a log another account can write is no log this PC trusts", () => {
    const at = dir();
    SafetyLog.open(at).append({ record: lock(), got: "pc" });
    chmodSync(join(at, SAFETY_LOG_FILE), 0o602);
    const log = SafetyLog.open(at);
    expect(log.strict).not.toBeNull();
    expect(log.inForce.locked).toBe(true);
  });

  test("S19: a strict PC that was never paired keeps its gate closed to strangers", () => {
    const at = dir();
    put(at, SAFETY_LOG_FILE, "not json");
    const devices = new DeviceStore(at, null, null, { safety: SafetyLog.open(at) });
    expect(devices.list(null)).toEqual([]);
    expect(devices.gated).toBe(true);
  });

  test("S19: a machine-profile start on a strict PC still closes the gate on disk", () => {
    const at = dir();
    put(at, SAFETY_LOG_FILE, "not json");
    startAt(at, { profile: "machine" });
    const reg = readDeviceRegistry(join(at, "devices.json"));
    expect(reg.kind === "ok" && reg.gateClosedAt !== null).toBe(true);
  });

  test("P24: a closed server gives its folder's log handle up", () => {
    const at = dir(), fixture = relayFixture(false, { stateDir: at, accountOpensAll: true });
    const served = fixture.app.context.services.safetyLog;
    fixture.app.stop();
    expect(SafetyLog.open(at)).not.toBe(served);
  });

  test.each([false, true])("a machine profile with a broken devices.json still starts (flag: %s) for its recovery", accountOpensAll => {
    const at = dir();
    put(at, "devices.json", "not json");
    expect(startAt(at, { accountOpensAll, profile: "machine" }).app.context.services.devices.error).not.toBeNull();
  });

  test("S19: pairing_gate reads the safety log alone, not an old tombstone file it cannot read", () => {
    expect(new DeviceStore(dir(), null, "the account tombstones could not be merged").failsClosed).toBe(false);
    const strict = dir();
    put(strict, SAFETY_LOG_FILE, "not json");
    expect(new DeviceStore(strict, null, null, { safety: SafetyLog.open(strict) }).failsClosed).toBe(true);
  });
});
