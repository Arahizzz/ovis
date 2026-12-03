import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { newRecordId, signAccountRecord, signSafetyRecord } from "../../shared/account-records.ts";
import { tempTracker } from "../../shared/fs-test-helpers.ts";
import { DeviceStore } from "../devices.ts";
import { relayFixture } from "../relay/test-helpers.ts";
import { DeviceJournal } from "./device-journal.ts";
import { phone, type Phone } from "./pairing.test-helpers.ts";
import { PcAccountState } from "./pc-binding.ts";
import { applyAccountRecords, applyLink, type AddGates } from "./records.ts";
import { RemovalEvidence } from "./removal-evidence.ts";
import { pcRecordId, SAFETY_LOG_FILE, SafetyLog } from "./safety-log.ts";

const [ACCOUNT, SERVER_ID] = ["acct_1", "0123456789abcdef0123456789abcdef"];
const temps = tempTracker("ovis-admission-guard-");
const fixtures: ReturnType<typeof relayFixture>[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); temps.cleanup(); });

function pc(dir = temps.make()) {
  const log = SafetyLog.open(dir);
  const devices = new DeviceStore(dir, null, null, { safety: log, pc: PcAccountState.open(dir), removals: RemovalEvidence.open(dir, log), journal: DeviceJournal.open(dir, () => log.ensureFile()) });
  return { dir, devices, log };
}
function relayServices() { const f = relayFixture(false, { accountOpensAll: true }); fixtures.push(f); return f.app.context.services; }
function pairKey(devices: DeviceStore, spki: string, label = "Phone") {
  const paired = devices.pairRelay(devices.startPairing().code, label, spki);
  if (!paired) throw new Error(`Pairing failed for ${label}`);
  return paired.device.id;
}
async function member(devices: DeviceStore) {
  const key = await phone(), id = pairKey(devices, key.spki, "Member");
  devices.linkAccountKey(id, key.spki, key.spki, ACCOUNT);
  return { id, key };
}
async function block(log: SafetyLog, target: string, by: Phone, joined: number | null) {
  const record = await signSafetyRecord({ v: 1, kind: "block", account: ACCOUNT, target, target_no: 2, signer: by.spki, signer_no: 1, signed_at: new Date().toISOString(), nonce: newRecordId() }, by.keys.privateKey);
  log.append({ record, got: "handed", asof: { signer_no: 1, target_no: 2, after: 2, joined, signer_removed: false } });
}
const add = (signer: Phone, key: string) =>
  signAccountRecord({ v: 1, kind: "add", account: ACCOUNT, key, label: "New phone", role: "drive", issued_at: new Date().toISOString(), id: newRecordId(), signer: signer.spki }, signer.keys.privateKey);
async function linkSameKey(devices: DeviceStore, deviceId: string, { spki, keys }: Phone, gates?: AddGates) {
  const record = await signAccountRecord({ v: 1, kind: "link", account: ACCOUNT, key: spki, old_key: spki, device_id: deviceId, server_id: SERVER_ID, issued_at: new Date().toISOString(), id: newRecordId(), signer: spki }, keys.privateKey);
  const arrival = devices.linkArrived(deviceId);
  if (arrival === null) throw new Error("Link did not reach record validation");
  return applyLink(devices, record, { deviceId, serverId: SERVER_ID, sessionKey: spki }, arrival, gates === undefined ? {} : { gates });
}

describe("one final admission guard (G3, rule R1)", () => {
  test("G3: admits refuses a key held by the account mailbox", async () => {
    const { spki } = await phone(), { devices, accountHolds, accountMailbox } = relayServices();
    expect(devices.admits(spki)).toBe(true);
    accountHolds.hold([spki]);
    expect([accountMailbox.gates().held(spki), devices.admits(spki)]).toEqual([true, false]);
  });

  test("G3: admits refuses a key removed by the account", async () => {
    const { devices } = pc(), { spki } = await phone();
    expect(devices.admits(spki)).toBe(true);
    devices.removeAccountKey(spki, ACCOUNT, { id: newRecordId(), issuedAt: new Date().toISOString() });
    expect([devices.removedByAccount(spki), devices.admits(spki)]).toEqual([true, false]);
  });

  test("G3: a held key cannot become an approver through a same-key link", async () => {
    const { devices, accountHolds, accountMailbox } = relayServices(), named = await phone(), id = pairKey(devices, named.spki);
    accountHolds.hold([named.spki]);
    expect([devices.admits(named.spki), "refused" in await linkSameKey(devices, id, named, accountMailbox.gates()), devices.isAccountApprover(id)]).toEqual([false, true, false]);
  });

  test("G3: a key newer than a block target cannot become an approver through a same-key link", async () => {
    const { devices, log } = pc(), [signer, target, named] = await Promise.all([phone(), phone(), phone()]);
    for (const k of [signer, target]) pairKey(devices, k.spki, "Older device");
    const id = pairKey(devices, named.spki);
    await block(log, target.spki, signer, 2);
    expect([devices.admits(signer.spki), devices.admits(named.spki), "refused" in await linkSameKey(devices, id, named), devices.isAccountApprover(id)]).toEqual([true, false, true, false]);
  });

  test("keptOut names what keeps a key out where admits refuses it, and nothing where admits lets it in", async () => {
    const { devices: relayDevices, accountHolds } = relayServices(), held = await phone();
    expect([relayDevices.admits(held.spki), relayDevices.keptOut(held.spki)]).toEqual([true, null]);
    accountHolds.hold([held.spki]);
    expect([relayDevices.admits(held.spki), relayDevices.keptOut(held.spki)]).toEqual([false, "account_hold"]);

    const { devices, log } = pc(), removed = await phone();
    devices.removeAccountKey(removed.spki, ACCOUNT, { id: newRecordId(), issuedAt: new Date().toISOString() });
    expect([devices.admits(removed.spki), devices.keptOut(removed.spki)]).toEqual([false, "account_removed"]);
    const [signer, target, older, newer, revoked] = await Promise.all([phone(), phone(), phone(), phone(), phone()]);
    for (const k of [signer, target, older, revoked]) pairKey(devices, k.spki, "Older device");
    devices.revoke(devices.list(null).find((r) => devices.relayKeyOf(r.id) === revoked.spki)!.id);
    expect([devices.keptOut(revoked.spki), devices.keptOut(revoked.spki, { pairingHere: true })]).toEqual(["revoked", null]);
    await block(log, target.spki, signer, 99);
    expect([older, target, newer].map((k) => [devices.admits(k.spki), devices.keptOut(k.spki)])).toEqual([[true, null], [false, "block"], [false, "block"]]);
  });

  test("keptOut names the account's freeze apart from a block, a PC that cannot trust its account state, and a row whose time it cannot trust", async () => {
    const { devices, log } = pc(), [target, newer] = await Promise.all([phone(), phone()]);
    expect(log.append({ record: { v: 1, id: `f:${"a".repeat(64)}`, kind: "freeze", account: ACCOUNT, target: target.spki, after: 2, signer: "service", signed_at: new Date().toISOString(), signature: "" }, got: "snapshot" }).outcome).toBe("applied");
    expect([devices.admits(newer.spki), devices.keptOut(newer.spki)]).toEqual([false, "freeze"]);

    const strict = temps.make();
    writeFileSync(join(strict, SAFETY_LOG_FILE), "not json", { mode: 0o600 });
    const closed = new DeviceStore(strict, null, null, { safety: SafetyLog.open(strict) });
    expect([closed.admits(newer.spki), closed.keptOut(newer.spki)]).toEqual([false, "closed"]);

    const restored = temps.make(), at = new Date().toISOString();
    writeFileSync(join(restored, "devices.json"), JSON.stringify({ gate_closed_at: at, devices: [{ id: "a".repeat(16), label: "Restored phone", role: "drive", token_hash: "b".repeat(64), relay_public_key: newer.spki, created_at: at, untrusted_created_at: at, last_seen_at: null }] }), { mode: 0o600 });
    const untrusted = pc(restored).devices;
    expect([untrusted.admits(newer.spki), untrusted.keptOut(newer.spki, { pairingHere: true })]).toEqual([false, "untrusted"]);
  });

  test("G3: admits and a signed add refuse a key revoked on this PC", async () => {
    const { devices } = pc(), signer = await member(devices), { spki } = await phone();
    devices.revoke(pairKey(devices, spki));
    expect([devices.isTombstoned(spki), devices.removedByAccount(spki)]).toEqual([true, false]);
    const record = await add(signer.key, spki);
    expect([await applyAccountRecords(devices, [record], SERVER_ID), devices.hasKey(spki), devices.admits(spki)]).toEqual([[{ id: record.id, outcome: "refused", code: "tombstoned" }], false, false]);
  });

  test("G3: a code started on this PC can re-pair a locally revoked key", async () => {
    const { devices } = pc(), { spki } = await phone();
    devices.revoke(pairKey(devices, spki));
    expect(devices.isTombstoned(spki)).toBe(true);
    expect([devices.pairRelay(devices.startPairing().code, "Phone", spki) !== null, devices.isTombstoned(spki), devices.hasKey(spki)]).toEqual([true, false, true]);
  });

  test("T10: digits approval rechecks member authority and the freeze for this key at commit", async () => {
    const { devices, log } = pc(), approver = await member(devices);
    expect(devices.pairRelayApproved("Phone", (await phone()).spki, { path: "account", addedBy: approver.id })).not.toBeNull();
    const target = await member(devices);
    await block(log, target.key.spki, approver.key, 99);
    expect(devices.pairRelayApproved("Tablet", (await phone()).spki, { path: "account", addedBy: approver.id })).toBeNull();
    const fresh = pc(), gone = await member(fresh.devices);
    fresh.devices.revoke(gone.id);
    expect(fresh.devices.pairRelayApproved("Phone", (await phone()).spki, { path: "account", addedBy: gone.id })).toBeNull();
  });

  test("T15: a handed or mailed add cannot widen under a freeze or after generation changes", async () => {
    const { devices, log } = pc(), [signer, other] = [await member(devices), await member(devices)];
    const pending = applyAccountRecords(devices, [await add(signer.key, (await phone()).spki)], SERVER_ID);
    devices.revoke(other.id);
    expect((await pending).map((r) => r.outcome)).toEqual(["refused"]);
    expect((await applyAccountRecords(devices, [await add(signer.key, (await phone()).spki)], SERVER_ID)).map((r) => r.outcome)).toEqual(["applied"]);
    await block(log, (await phone()).spki, signer.key, 99);
    const newKey = (await phone()).spki;
    expect([(await applyAccountRecords(devices, [await add(signer.key, newKey)], SERVER_ID)).map((r) => r.outcome), devices.hasKey(newKey)]).toEqual([["refused"], false]);
  });

  test("G3: admission, release and merge import share the same final guard", async () => {
    const { devices, log } = pc(), [older, target] = [await member(devices), await member(devices)], newKey = (await phone()).spki;
    await block(log, target.key.spki, older.key, 2);
    expect([
      devices.admits(older.key.spki), devices.admits(newKey),
      devices.pair(devices.startPairing().code, "Laptop", "drive"),
      devices.pairRelay(devices.startPairing().code, "Phone", newKey),
      devices.pairRelayApproved("Phone", newKey, { path: "account", addedBy: older.id }),
      (await applyAccountRecords(devices, [await add(older.key, newKey)], SERVER_ID))[0]!.outcome,
      devices.hasKey(newKey),
    ]).toEqual([true, false, null, null, null, "refused", false]);

    const locked = pc(), keep = await member(locked.devices);
    locked.log.append({ record: { v: 1, id: pcRecordId(), kind: "lock", account: ACCOUNT, target: null, signer: "pc", signed_at: new Date().toISOString(), signature: "" }, got: "pc" });
    expect([locked.devices.admits(keep.key.spki), locked.devices.pairRelay(locked.devices.startPairing().code, "Phone", (await phone()).spki)]).toEqual([false, null]);
  });
});
