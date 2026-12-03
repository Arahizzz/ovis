import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempTracker } from "../../shared/fs-test-helpers.ts";
import { DeviceStore, readDeviceRegistry, type StoredDevice } from "../devices.ts";
import { relayFixture } from "../relay/test-helpers.ts";
import { mergeRegistries } from "../state-merge.ts";
import { ADMISSION_FILE, compareAdmission, isRowOrigin, remoteReach } from "./admission-order.ts";
import { CatchUpGate } from "./catch-up-gate.ts";
import { phone } from "./pairing.test-helpers.ts";
import { PcAccountState } from "./pc-binding.ts";
import { DEVICE_JOURNAL_FILE, SafetyLog } from "./safety-log.ts";

const temps = tempTracker("ovis-admission-order-");
const fixtures: ReturnType<typeof relayFixture>[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); temps.cleanup(); });

const stateDir = () => temps.make();
const key = async () => (await phone()).spki;
const store = (dir: string) => new DeviceStore(dir, null, null, { pc: PcAccountState.open(dir) });
const pairRelay = async (devices: DeviceStore, now: number) => devices.pairRelay(devices.startPairing(now).code, "Phone", await key(), now)!.device.id;
const rows = (dir: string): StoredDevice[] => {
  const reg = readDeviceRegistry(join(dir, "devices.json"));
  if (reg.kind !== "ok") throw new Error("devices.json unreadable");
  return reg.devices;
};
const row = (dir: string, id: string) => rows(dir).find(d => d.id === id)!;
const writeDevices = (dir: string, devices: StoredDevice[], gate_closed_at = devices[0]?.created_at ?? null) =>
  writeFileSync(join(dir, "devices.json"), JSON.stringify({ gate_closed_at, devices }), { mode: 0o600 });
const admissionJson = (dir: string) => JSON.parse(readFileSync(join(dir, ADMISSION_FILE), "utf8"));
const legacyRow = (created_at: string, extra: Partial<StoredDevice> = {}): StoredDevice =>
  ({ id: randomBytes(8).toString("hex"), label: "Old phone", role: "drive", token_hash: randomBytes(32).toString("hex"), created_at, last_seen_at: null, ...extra });

describe("one admission order per PC (origin and admit_no)", () => {
  test.each(["order", "catch-up"] as const)("a new cookie issued during service opt-out retains its real %s", async check => {
    const dir = stateDir(), pc = PcAccountState.open(dir);
    pc.migrate("acct_1", true);
    const devices = new DeviceStore(dir, null, null, { pc, safety: SafetyLog.open(dir) });
    const older = await pairRelay(devices, Date.now() - 1000);
    expect(pc.setServiceStep2Off(true)).toBe(true);
    const browser = devices.pair(devices.startPairing().code, "Opt-out browser", "drive")!, id = browser.device.id;
    expect([devices.match(browser.token)?.id, pc.setServiceStep2Off(false)]).toEqual([id, true]);
    const reopened = new DeviceStore(dir, null, null, { pc: PcAccountState.open(dir), safety: SafetyLog.open(dir) });
    if (check === "order") {
      expect([remoteReach(row(dir, older), row(dir, id)), reopened.remoteRevoke(id, older) === "allowed"]).toEqual([true, false]);
    } else {
      const gate = new CatchUpGate(() => pc.binding()?.bind_id ?? null);
      reopened.attachCatchUp(gate);
      expect(reopened.catchingUp(id)).toBe(true);
      gate.wholeRead();
      expect(reopened.match(browser.token)?.id).toBe(id);
    }
  });

  test("P21: PC admission order wins when service or journal order disagrees", async () => {
    const dir = stateDir(), devices = store(dir), base = Date.parse("2026-11-20T10:00:00.000Z");
    const first = await pairRelay(devices, base + 60_000), second = await pairRelay(devices, base);
    expect(row(dir, first).origin).toMatchObject({ from: "remote", how: "code", admit_no: 1 });
    expect(row(dir, second).origin).toMatchObject({ from: "remote", how: "code", admit_no: 2 });
    expect([row(dir, second).created_at < row(dir, first).created_at, compareAdmission(row(dir, first), row(dir, second)), compareAdmission(row(dir, second), row(dir, first)), devices.revoke(second)])
      .toEqual([true, "older", "newer", true]);
    const reopened = store(dir);
    expect(row(dir, await pairRelay(reopened, base + 120_000)).origin?.admit_no).toBe(3);
    expect(admissionJson(dir)).toMatchObject({ v: 1, next_admit: 4 });
    expect(row(dir, reopened.pair(reopened.startPairing().code, "Laptop", "drive")!.device.id).origin).toMatchObject({ from: "remote", how: "code", admit_no: 4 });
  });

  test("T50: existing rows get legacy origins once and keep comparable creation order", () => {
    const dir = stateDir(), [older, tiedA, tiedB] = [legacyRow("2026-10-01T00:00:00.000Z"), legacyRow("2026-10-02T00:00:00.000Z"), legacyRow("2026-10-02T00:00:00.000Z")];
    writeDevices(dir, [older, tiedA, tiedB], older.created_at);
    const devices = store(dir);
    for (const l of [older, tiedA, tiedB]) expect(row(dir, l.id).origin).toEqual({ from: "legacy", how: "legacy", by: null, admit_no: 0, at: l.created_at });
    expect(admissionJson(dir)).toMatchObject({ v: 1, next_admit: 1 });
    const { device } = devices.pair(devices.startPairing().code, "New", "drive")!;
    expect([compareAdmission(row(dir, older.id), row(dir, tiedA.id)), compareAdmission(row(dir, tiedA.id), row(dir, tiedB.id)), compareAdmission(row(dir, tiedB.id), row(dir, device.id))])
      .toEqual(["older", null, "older"]);

    writeDevices(dir, rows(dir).map(s => s.id === older.id ? { ...s, origin: undefined } : s), older.created_at);
    store(dir);
    expect([row(dir, older.id).origin, compareAdmission(row(dir, older.id), row(dir, tiedA.id))]).toEqual([undefined, null]);

    const journalled = stateDir();
    writeDevices(journalled, [older], older.created_at);
    writeFileSync(join(journalled, DEVICE_JOURNAL_FILE), JSON.stringify({ v: 1, entries: [] }), { mode: 0o600 });
    const admissions = PcAccountState.open(journalled);
    expect(admissions.strict).toContain(ADMISSION_FILE);
    const closed = new DeviceStore(journalled, null, null, { pc: admissions });
    expect([closed.pair(closed.startPairing().code, "New", "drive"), row(journalled, older.id).origin, existsSync(join(journalled, ADMISSION_FILE))]).toEqual([null, undefined, false]);
  });

  test("T19: tied or unorderable rows grant no cross-key remote authority", async () => {
    const dir = stateDir(), [legacyA, legacyB] = [legacyRow("2026-10-02T00:00:00.000Z"), legacyRow("2026-10-02T00:00:00.000Z")];
    writeDevices(dir, [legacyA, legacyB], legacyA.created_at);
    const devices = store(dir), caller = await pairRelay(devices, Date.now()), newer = await pairRelay(devices, Date.now());
    const at = (id: string) => row(dir, id), noOrigin = { ...at(newer), origin: undefined };
    expect([remoteReach(at(caller), at(caller)), remoteReach(at(caller), at(newer))]).toEqual([true, true]);
    for (const [a, b] of [[at(newer), at(caller)], [at(caller), at(legacyA.id)], [at(legacyA.id), at(legacyB.id)], [at(legacyB.id), at(legacyA.id)], [at(caller), noOrigin], [noOrigin, at(caller)]] as const) expect(remoteReach(a, b)).toBe(false);

    const other = { ...at(newer), origin: { ...at(newer).origin!, admit_no: 9 } }, onlyThere = { ...at(caller), id: randomBytes(8).toString("hex") };
    const merged = mergeRegistries({ gate_closed_at: null, devices: [at(caller), at(newer)] }, { gate_closed_at: null, devices: [at(caller), other, onlyThere] }, { own: null, other: null });
    expect([merged.devices.find(d => d.id === caller)?.origin, merged.devices.find(d => d.id === newer)?.origin, merged.devices.find(d => d.id === onlyThere.id)?.origin])
      .toEqual([at(caller).origin, undefined, undefined]);

    const relinked = { ...at(caller), relay_public_key: "moved-key", account: "acct", linked_at: new Date(Date.now() + 1000).toISOString(), link_moved_key: true };
    const taken = mergeRegistries({ gate_closed_at: null, devices: [at(caller)] }, { gate_closed_at: null, devices: [relinked] }, { own: null, other: null }).devices[0]!;
    expect([taken.relay_public_key, taken.origin]).toEqual(["moved-key", undefined]);
  });

  test("P22: with the release flag off no row gets an origin and no order file is written", async () => {
    const off = relayFixture(false, { accountOpensAll: false }), on = relayFixture(false, { accountOpensAll: true });
    fixtures.push(off, on);
    const offId = off.app.context.services.devices.pairRelay(off.app.context.services.devices.startPairing().code, "Phone", await key())!.device.id;
    expect([row(off.stateDir, offId).origin, existsSync(join(off.stateDir, ADMISSION_FILE))]).toEqual([undefined, false]);
    const onId = on.app.context.services.devices.pairRelay(on.app.context.services.devices.startPairing().code, "Phone", await key())!.device.id;
    expect(row(on.stateDir, onId).origin).toMatchObject({ from: "remote", how: "code", admit_no: 1 });
  });

  test("T50: only this PC's one-time upgrade pass stamps a row legacy", async () => {
    const at = "2026-10-01T00:00:00.000Z";
    expect([
      isRowOrigin({ from: "legacy", how: "legacy", by: null, admit_no: 0, at }),
      isRowOrigin({ from: "remote", how: "code", by: null, admit_no: 0, at }),
      isRowOrigin({ from: "legacy", how: "legacy", by: null, admit_no: 1, at }),
    ]).toEqual([true, false, false]);

    const ours = { ...legacyRow(at), origin: { from: "remote" as const, how: "code" as const, by: null, admit_no: 3, at } };
    const claimed = { ...ours, origin: { from: "legacy" as const, how: "legacy" as const, by: null, admit_no: 0, at } };
    const stranger = { ...legacyRow(at), origin: claimed.origin };
    const merged = mergeRegistries({ gate_closed_at: null, devices: [ours] }, { gate_closed_at: null, devices: [claimed, stranger] }, { own: null, other: null });
    expect([merged.devices.find(d => d.id === ours.id)?.origin, merged.devices.find(d => d.id === stranger.id)?.origin]).toEqual([undefined, undefined]);

    const dir = stateDir();
    writeDevices(dir, [legacyRow(at)], at);
    expect(row(dir, await pairRelay(store(dir), Date.now())).origin).toMatchObject({ from: "remote", admit_no: 1 });
    const late = legacyRow(at);
    writeDevices(dir, [...rows(dir), late], at);
    store(dir);
    expect(row(dir, late.id).origin).toBeUndefined();
  });

  test("P21: rows that carry numbers beside a missing order file are damage, never a fresh count", async () => {
    const dir = stateDir(), devices = store(dir);
    await pairRelay(devices, Date.now());
    await pairRelay(devices, Date.now());
    rmSync(join(dir, ADMISSION_FILE));
    const reopened = store(dir);
    expect([reopened.accountError !== null, reopened.pairRelay(reopened.startPairing().code, "New", await key()), rows(dir).every(r => r.origin?.from !== "legacy")])
      .toEqual([true, null, true]);
  });

  test("T50: nothing is numbered before the one-time legacy pass has run", () => {
    const order = PcAccountState.open(stateDir());
    expect(order.migrating).toBe(true);
    expect(() => order.admit("remote", "code", null, Date.now())).toThrow();
    order.migrate(null, false);
    expect(order.admit("remote", "code", null, Date.now()).admit_no).toBe(1);
  });

  test("P22: a link names no approver: a member's code pending while another device links gives it no `by`", async () => {
    const dir = stateDir(), memberKey = await key();
    const member = legacyRow("2026-10-01T00:00:00.000Z", { relay_public_key: memberKey, account: "acct", linked_at: "2026-10-01T00:00:00.000Z" });
    writeDevices(dir, [member], member.created_at);
    const devices = store(dir), oldKey = await key(), linking = devices.pairRelay(devices.startPairing().code, "Phone", oldKey)!.device.id;
    devices.startPairing(Date.now(), { remote: true, startedBy: member.id, memberRequired: true, by: null });
    devices.linkAccountKey(linking, oldKey, await key(), "acct");
    expect(row(dir, linking).origin).toMatchObject({ how: "link", by: null });
    const cookie = devices.pair(devices.startPairing(Date.now(), { remote: true, startedBy: member.id, memberRequired: true, by: null }).code, "Laptop", "drive")!.device.id;
    expect(row(dir, cookie).origin).toMatchObject({ how: "member", by: memberKey });
  });

  test("S19: a legacy pass that cannot be written leaves this PC strict, not a failed start", () => {
    const dir = stateDir();
    writeDevices(dir, [legacyRow("2026-10-01T00:00:00.000Z")]);
    chmodSync(dir, 0o500);
    try { expect(store(dir).failsClosed).toBe(true); } finally { chmodSync(dir, 0o700); }
  });
});
