import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { accountDeviceId, newRecordId, signAccountRecord, signSafetyRecord, type BlockRecord } from "../../shared/account-records.ts";
import { tempTracker } from "../../shared/fs-test-helpers.ts";
import { DeviceStore } from "../devices.ts";
import { ACCOUNT_DEVICES_FILE, AccountDeviceStore } from "./account-devices.ts";
import { AccountOrder } from "./account-order.ts";
import { CatchUpGate } from "./catch-up-gate.ts";
import { DeviceJournal } from "./device-journal.ts";
import { JOIN_HOLD_MS } from "./join-hold.ts";
import { listNotices } from "./list-notices.ts";
import { phone, type Phone } from "./pairing.test-helpers.ts";
import { PcAccountState } from "./pc-binding.ts";
import { applyAccountRecords } from "./records.ts";
import { RemovalEvidence } from "./removal-evidence.ts";
import { SafetyLog } from "./safety-log.ts";

const [ACCOUNT, SERVER, TWO_HOURS] = ["acct_1", "0123456789abcdef0123456789abcdef", 2 * 60 * 60_000];
const temps = tempTracker("s2-25-signin-");
afterEach(() => temps.cleanup());

function pc(dir = temps.make(), admits?: (key: string, account: string) => boolean) {
  const safety = SafetyLog.open(dir), binding = PcAccountState.open(dir);
  const journal = DeviceJournal.open(dir, () => safety.ensureFile()), evidence = RemovalEvidence.open(dir, safety);
  const devices = new DeviceStore(dir, null, null, { safety, pc: binding, removals: evidence, journal });
  const clock = { now: Date.now() };
  const rows = new AccountDeviceStore(dir, SERVER, {
    evidence, ...listNotices(journal, evidence, (entry) => devices.publish(entry)),
    closeSessions: (id) => { devices.closeAccountSessions(id); },
    heldByDevicesJson: (c) => devices.hasKey(c),
    requiresApproval: () => devices.requiresListedApproval(),
    admits: admits ?? ((k, a) => devices.admitsFromList(k, a)),
    now: () => clock.now, admitOrigin: (at) => binding.admit("remote", "list", null, at),
    publish: (e) => journal.openListedRows([e.row]),
    firstDevice: { othersEver: () => binding.othersEver(), setOthersEver: () => binding.setOthersEver(), listKey: () => binding.first()?.list_key ?? null, otherRows: () => devices.list(null).length > 1 },
    admitListedRows: (w) => devices.admitListedRows(w),
  });
  devices.attachAccountRows(rows);
  return { devices, rows, clock, dir, evidence, journal, binding };
}
async function member(devices: DeviceStore, at?: number): Promise<Phone & { id: string }> {
  const k = await phone();
  const id = devices.pairRelay(devices.startPairing(at).code, "Phone", k.spki, at)!.device.id;
  devices.linkAccountKey(id, k.spki, k.spki, ACCOUNT);
  return { ...k, id };
}
const listed = (...keys: Phone[]) => ({
  account: ACCOUNT, snapshot: "1".padStart(32, "0"), version: 1,
  devices: keys.map((k, i) => ({ key: k.spki, no: i + 10, label: `Device ${i}`, eligible: true })), removed: [],
});
const persistedDevices = (dir: string) => (JSON.parse(readFileSync(join(dir, ACCOUNT_DEVICES_FILE), "utf8")) as { devices: unknown[] }).devices;
const signBlock = (signer: Phone, target: string, target_no = 2, signer_no = 1) =>
  signSafetyRecord({ v: 1, kind: "block", account: ACCOUNT, target, target_no, signer: signer.spki, signer_no, signed_at: new Date().toISOString(), nonce: newRecordId() }, signer.keys.privateKey) as Promise<BlockRecord>;

async function signIn(devices: DeviceStore, id: string, signer: Phone, serverId = SERVER) {
  const nonce = crypto.getRandomValues(new Uint8Array(32));
  const msg = Buffer.concat([Buffer.from("ovis-relay-auth/1"), nonce, Buffer.from(serverId)]);
  const sig = Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signer.keys.privateKey, msg)).toString("base64url");
  return devices.matchAccountRelay(id, nonce, sig, serverId);
}
async function withOneListed(ageMs = 0) {
  const made = pc();
  const owner = await member(made.devices);
  const dev = await phone();
  made.clock.now += ageMs;
  made.rows.commitList(listed(dev));
  const row = made.rows.rows()[0]!;
  const notice = made.journal.entries().find((e) => e.kind === "admit" && e.row === row.id)!;
  return { ...made, owner, dev, row, notice };
}

test("T34: a list admission durably records its registering sign-in claims", async () => {
  const { devices, rows, dir } = pc();
  await member(devices);
  const dev = await phone(), list = listed(dev);
  rows.commitList({ ...list, devices: list.devices.map((d) => ({ ...d, provider: "google", two_step: "set" } as const)) });
  expect(DeviceJournal.open(dir).entries().find((r) => r.kind === "admit" && r.key === dev.spki)).toMatchObject({ how: "list", provider: "google", two_step: "set" });
});

describe("S2-25 an account-joined row signs in by relay AUTH (S21, S25, T35)", () => {
  test("T38/T53: an established signer ends the hold during promotion, a recent signer cannot", async () => {
    for (const recent of [false, true]) {
      const { devices, rows, clock, journal, owner: elder } = await withOneListed(0);
      clock.now += TWO_HOURS;
      const junior = await member(devices, clock.now);
      const dev = await phone();
      rows.commitList(listed(dev));
      const row = rows.rows()[0]!, signer = recent ? junior : elder;
      const add = await signAccountRecord({ v: 1, kind: "add", account: ACCOUNT, key: dev.spki, label: "Phone", role: "watch", issued_at: new Date(clock.now).toISOString(), id: newRecordId(), signer: signer.spki }, signer.keys.privateKey);
      expect((await applyAccountRecords(devices, [add], SERVER, clock.now))[0]).toMatchObject({ outcome: "applied" });
      expect([rows.row(row.id), devices.sessionRow(row.id)?.role ?? null]).toEqual([null, recent ? null : "watch"]);
      expect(journal.entries().at(-1)).toMatchObject({ kind: "promote", row: row.id, by: signer.spki });
    }
  });

  test("T53/H1: a proved local elder with a late or higher account number cannot decide", async () => {
    for (const mode of ["late", "higher", "lower"] as const) {
      const { devices, rows, clock, journal, dir } = pc();
      const owner = await member(devices), dev = await phone();
      clock.now += TWO_HOURS;
      const order = AccountOrder.open(dir), list = listed(dev);
      if (mode === "late") order.record({ ...list, server_id: SERVER }, "binding");
      order.record({ ...list, server_id: SERVER, devices: [...list.devices, { key: owner.spki, no: mode === "higher" ? 11 : 1 }] }, "binding");
      devices.attachAccountOrder(order);
      rows.commitList(list);
      const notice = journal.openNotices().find((n) => n.key === dev.spki)!;
      expect({ mode, ended: devices.itsMe(owner.id, notice.id, owner.spki) }).toEqual({ mode, ended: mode === "lower" });
    }
  });

  test("T53, P16: an account-joined sayer that a block froze cannot end a hold; unfrozen, it can", async () => {
    for (const frozen of [false, true]) {
      const { devices, rows, clock, journal } = pc(undefined, () => true);
      const [older, target] = [await member(devices), await member(devices)];
      const sayer = await phone();
      rows.commitList(listed(sayer));
      clock.now += TWO_HOURS;
      const sayerRow = rows.rows()[0]!;
      expect(rows.access(sayerRow.id)).toEqual({ ok: true });
      const dev = await phone();
      rows.commitList({ ...listed(sayer, dev), snapshot: "2".padStart(32, "0"), version: 2 });
      const held = rows.rows().find((r) => r.key === dev.spki)!;
      const notice = journal.entries().find((e) => e.kind === "admit" && e.row === held.id)!;
      if (frozen) {
        expect(await devices.applyBlock(await signBlock(older, target.spki), "handed")).toMatchObject({ outcome: "applied" });
        expect(devices.sessionRow(sayerRow.id)).toBeNull();
      }
      expect({ frozen, ended: devices.itsMe(sayerRow.id, notice.id, sayer.spki) }).toEqual({ frozen, ended: !frozen });
    }
  });

  test("S25: a proved sign-in of a held row is refused with its reason, and a wrong key learns nothing", async () => {
    const { devices, dev, row } = await withOneListed();
    expect(await signIn(devices, row.id, dev)).toMatchObject({ refused: { refused: "join_hold", seconds: 10 } });
    expect([await signIn(devices, row.id, await phone()), devices.sessionRow(row.id), devices.has(row.id)]).toEqual([null, null, true]);
  });

  test("T34, G6: standing evidence alone keeps a key off the list before its tombstone is materialized", async () => {
    const { devices, rows, evidence } = pc();
    await member(devices);
    const dev = await phone();
    evidence.addRemoval(dev.spki, ACCOUNT, { id: newRecordId(), at: "2026-11-01T00:00:00.000Z" });
    expect([devices.isTombstoned(dev.spki), rows.commitList(listed(dev)).admitted, rows.rowsByKey(dev.spki)]).toEqual([false, [], []]);
  });

  test("T35: a list drop reaches the row's revoke listeners through the device store, and the row is gone", async () => {
    const { devices, rows, dev, row } = await withOneListed();
    const closed: string[] = [];
    devices.onRevoke(row.id, () => { closed.push(row.id); });
    expect(closed).toEqual([]);
    rows.commitList({ ...listed(), snapshot: "2".padStart(32, "0"), version: 2 });
    expect([closed, devices.has(row.id), await signIn(devices, row.id, dev)]).toEqual([[row.id], false, null]);
  });

  test("T64: a block of an account-joined key ends its row and closes the sessions of the account rows it freezes, in the apply turn", async () => {
    const { devices, rows } = pc();
    const signer = await member(devices), [target, newer] = [await phone(), await phone()];
    rows.commitList(listed(target, newer));
    const [targetRow, newerRow] = rows.rows();
    const closed: string[] = [];
    for (const id of [targetRow!.id, newerRow!.id, signer.id]) devices.onRevoke(id, () => { closed.push(id); });
    expect(await devices.applyBlock(await signBlock(signer, target.spki, 10), "handed")).toMatchObject({ outcome: "applied" });
    expect([closed.sort(), rows.row(targetRow!.id), rows.row(newerRow!.id) !== null, devices.sessionRow(newerRow!.id)]).toEqual([[targetRow!.id, newerRow!.id].sort(), null, true, null]);
  });

  test("S25, P17, P21: a held signer cannot block; a live older signer can", async () => {
    const { devices, rows, clock, dir } = pc();
    await member(devices);
    const [signer, target] = [await phone(), await phone()];
    rows.commitList(listed(signer, target));
    const late = await member(devices);
    expect(await devices.applyBlock(await signBlock(late, signer.spki, 9), "handed")).toMatchObject({ outcome: "refused", reason: "signer_not_older" });
    const signed = await signBlock(signer, target.spki, 9);
    expect([(await devices.applyBlock(signed, "handed")).outcome, rows.rowsByKey(target.spki).length]).toEqual(["refused", 1]);
    clock.now += JOIN_HOLD_MS;
    expect(rows.access(accountDeviceId(SERVER, signer.spki))).toEqual({ ok: true });
    const restarted = pc(dir);
    expect(restarted.devices.accountSigner(signer.spki, ACCOUNT, true)).toBeNull();
    restarted.rows.commitList(listed(signer, target));
    expect((await restarted.devices.applyBlock(signed, "handed")).outcome).toBe("applied");
  });

  test("T36, P5: an account-joined key signs no remove of another key, newer or not; a devices.json member still may", async () => {
    const { devices, rows } = pc();
    const older = await member(devices), [joined, newer] = [await phone(), await phone()];
    rows.commitList(listed(joined, newer));
    expect([devices.removeAuthority(joined.spki, newer.spki, ACCOUNT), devices.removeAuthority(joined.spki, joined.spki, ACCOUNT), devices.removeAuthority(older.spki, newer.spki, ACCOUNT)]).toEqual([false, true, true]);
  });

  test.each([
    ["binding clear", (d: DeviceStore) => { d.clearAccountBinding("unlisted", "account"); }],
    ["Revoke all", (d: DeviceStore) => { d.revokeAll(); }],
  ] as const)("T44: %s ends every account row: its session closes and it is gone from the file, also after a restart", async (_name, leave) => {
    const { devices, rows, dir, row } = await withOneListed();
    const closed: string[] = [];
    devices.onRevoke(row.id, () => { closed.push(row.id); });
    leave(devices);
    expect([closed, rows.rows(), persistedDevices(dir)]).toEqual([[row.id], [], []]);
  });

  test.each(["join_hold", "approval"] as const)("P5, S25, T36: a key in %s can apply its own signed leave", async hold => {
    const { devices, rows, dir } = pc();
    await member(devices);
    devices.setListedApproval(hold === "approval");
    const dev = await phone();
    rows.commitList(listed(dev));
    const [row] = rows.rows();
    expect(rows.access(row!.id)).toMatchObject({ refused: hold });
    const leave = await signAccountRecord({ v: 1, kind: "remove", account: ACCOUNT, key: dev.spki, issued_at: new Date().toISOString(), id: newRecordId(), signer: dev.spki }, dev.keys.privateKey);
    expect((await applyAccountRecords(devices, [leave], SERVER))[0]).toMatchObject({ outcome: "applied" });
    expect([devices.isTombstoned(dev.spki), rows.rows(), persistedDevices(dir)]).toEqual([true, [], []]);
  });

  test("Rule B, T19, T36: every target row must have joined after every row of the caller's or signer's key", async () => {
    const { devices } = pc();
    const [caller, target] = [await member(devices), await member(devices)];
    expect(devices.pairRelayApproved("Later", caller.spki, { path: "account", addedBy: caller.id })).not.toBeNull();
    expect([devices.remoteRevoke(caller.id, target.id), devices.removeAuthority(caller.spki, target.spki, ACCOUNT)]).toEqual(["older", false]);
  });

  test("T53: once its hold is over, the row signs in as a drive principal", async () => {
    const { devices, clock, dev, row } = await withOneListed();
    clock.now += JOIN_HOLD_MS;
    expect([await signIn(devices, row.id, dev), devices.sessionRow(row.id)])
      .toEqual([{ match: { id: row.id, label: "Device 0", role: "drive" } }, { role: "drive", key: dev.spki, provisional: false }]);
  });

  test("T66: a block that freezes the row ends its sign-in, before any stream", async () => {
    const { devices, rows, clock } = pc();
    const [older, target] = [await member(devices), await member(devices)];
    const dev = await phone();
    rows.commitList(listed(dev));
    clock.now += JOIN_HOLD_MS;
    const row = rows.rows()[0]!;
    expect(await signIn(devices, row.id, dev)).toMatchObject({ match: { id: row.id } });
    expect(await devices.applyBlock(await signBlock(older, target.spki), "handed")).toMatchObject({ outcome: "applied" });
    expect([await signIn(devices, row.id, dev), devices.sessionRow(row.id)]).toEqual([null, null]);
  });

  test("T53: It's me from a member admitted here over an hour ago ends the hold and decides the notice; a newer sayer cannot", async () => {
    const { devices, rows, journal, owner: older, row, notice } = await withOneListed(TWO_HOURS);
    const newer = await member(devices);
    expect([devices.itsMe(newer.id, notice.id, newer.spki), devices.itsMe(older.id, notice.id, newer.spki)]).toEqual([false, false]);
    expect(rows.access(row.id)).toMatchObject({ refused: "join_hold" });
    expect([devices.itsMe(older.id, notice.id, older.spki), rows.access(row.id), journal.openNotices().filter((e) => e.id === notice.id || e.row === row.id)]).toEqual([true, { ok: true }, []]);
    expect(journal.entries().at(-1)).toMatchObject({ kind: "confirm", how: "its_me", by: older.spki, row: row.id });
  });

  test("T53/P15: a notice for an earlier admission cannot decide a readmitted row", async () => {
    const { devices, rows, owner, dev, notice } = await withOneListed(TWO_HOURS);
    rows.commitList(listed());
    rows.commitList(listed(dev));
    expect(devices.itsMe(owner.id, notice.id, owner.spki)).toBe(false);
  });

  test("T54: a proved sign-in and each request of the row's session are the use this PC sees, written once a day", async () => {
    const { devices, rows, clock, dev, row } = await withOneListed();
    clock.now += JOIN_HOLD_MS;
    expect(rows.usedReport()).toEqual([]);
    expect(await signIn(devices, row.id, dev)).toMatchObject({ match: { id: row.id } });
    expect(rows.usedReport()).toEqual([{ key: dev.spki, day: new Date(clock.now).toISOString().slice(0, 10) }]);
    clock.now += 2 * 24 * 60 * 60_000;
    expect([devices.sessionRow(row.id) !== null, rows.usedReport()]).toEqual([true, [{ key: dev.spki, day: new Date(clock.now).toISOString().slice(0, 10) }]]);
  });

  test("T41, T53: a sayer whose own row still waits for the first whole read cannot end a hold", async () => {
    const { devices, binding, owner: older, notice } = await withOneListed(TWO_HOURS);
    const gate = new CatchUpGate(() => binding.binding()?.bind_id ?? null);
    devices.attachCatchUp(gate);
    expect(devices.itsMe(older.id, notice.id, older.spki)).toBe(false);
    gate.wholeRead();
    expect(devices.itsMe(older.id, notice.id, older.spki)).toBe(true);
  });

  test("T39: a screen-approved admission of the same key replaces its account row, with no second row", async () => {
    const { devices, rows, dev, row } = await withOneListed();
    const closed: string[] = [];
    devices.onRevoke(row.id, () => { closed.push(row.id); });
    const redeemed = devices.redeemCode(devices.startPairing().code, "code", dev.spki);
    expect(redeemed).toMatchObject({ ok: true });
    const admitted = devices.admitConfirmed({ codeId: (redeemed as { codeId: string }).codeId, key: dev.spki, label: "Phone", source: "screen" });
    expect([admitted !== null, rows.rowsByKey(dev.spki), closed]).toEqual([true, [], [row.id]]);
    expect(devices.sessionRow(admitted!.id)).toMatchObject({ key: dev.spki });
  });

  test("T38: a promotion that is not a screen approval keeps the account row's hold, and the row leaves its store", async () => {
    const { devices, rows, dev, row } = await withOneListed();
    const promoted = devices.pairRelay(devices.startPairing().code, "Phone", dev.spki);
    expect([promoted !== null, rows.rowsByKey(dev.spki), devices.has(row.id), devices.sessionRow(promoted!.device.id)]).toEqual([true, [], false, null]);
  });
});
