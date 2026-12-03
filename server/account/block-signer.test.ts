import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { accountDeviceId, newRecordId, signAccountRecord, signSafetyRecord, type BlockRecord, type SafetyRecord } from "../../shared/account-records.ts";
import { tempTracker } from "../../shared/fs-test-helpers.ts";
import { FrameType } from "../../shared/relay-mux.ts";
import { DeviceStore } from "../devices.ts";
import { privateStateFs } from "../private-state.ts";
import { loadRelayIdentity } from "../relay/identity.ts";
import { bounded, deferred, relayConnection, relayDevice, relayFixture } from "../relay/test-helpers.ts";
import { DeviceJournal } from "./device-journal.ts";
import { AccountHolds } from "./holds.ts";
import { provingDevice } from "./key-proof.test-helpers.ts";
import { memberSnapshotPc } from "./listed-pc.test-helpers.ts";
import { AccountMailbox } from "./mailbox.ts";
import { phone, SERVER_ID, type Phone } from "./pairing.test-helpers.ts";
import { PcAccountState } from "./pc-binding.ts";
import { ADMISSION_FILE } from "./admission-order.ts";
import { applyAccountRecords, applyEnrollment } from "./records.ts";
import { RemovalEvidence } from "./removal-evidence.ts";
import { pcRecordId, SAFETY_LOG_FILE, SAFETY_OVERFLOW_FILE, SafetyLog, WAITING_MAX } from "./safety-log.ts";

const ACCOUNT = "acct_1";
const UNKNOWN_ASOF = { signer_no: null, target_no: null, after: null, joined: null, signer_removed: false } as const;
const dirs = tempTracker("ovis-block-signer-");
const fixtures: ReturnType<typeof relayFixture>[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); dirs.cleanup(); });

function open(dir: string) {
  const log = SafetyLog.open(dir);
  return { log, devices: new DeviceStore(dir, null, null, { safety: log, pc: PcAccountState.open(dir), removals: RemovalEvidence.open(dir, log), journal: DeviceJournal.open(dir, () => log.ensureFile()) }) };
}
const pc = () => { const dir = dirs.make(); return { dir, ...open(dir) }; };
function withReopened<T>(dir: string, fn: (reopened: ReturnType<typeof open>) => T): T {
  const reopened = open(dir);
  try { return fn(reopened); } finally { reopened.log.close(); }
}
async function paired(devices: DeviceStore): Promise<Phone & { id: string }> {
  const k = await phone();
  return { ...k, id: devices.pairRelay(devices.startPairing().code, "Phone", k.spki)!.device.id };
}
async function member(devices: DeviceStore): Promise<Phone & { id: string }> {
  const k = await paired(devices);
  devices.linkAccountKey(k.id, k.spki, k.spki, ACCOUNT);
  return k;
}

const block = (target: string, by: Phone): Promise<BlockRecord> =>
  signSafetyRecord({ v: 1, kind: "block", account: ACCOUNT, target, target_no: 9, signer: by.spki, signer_no: 1, signed_at: new Date().toISOString(), nonce: newRecordId() }, by.keys.privateKey) as Promise<BlockRecord>;
const lift = (blockId: string, by: Phone): Promise<SafetyRecord> =>
  signSafetyRecord({ v: 1, kind: "lift", account: ACCOUNT, target: blockId, signer: by.spki, signer_no: 1, signed_at: new Date().toISOString() }, by.keys.privateKey);
const remove = (target: string, by: Phone) =>
  signAccountRecord({ v: 1, kind: "remove", account: ACCOUNT, key: target, issued_at: new Date().toISOString(), id: newRecordId(), signer: by.spki }, by.keys.privateKey);
const waitBlock = (log: SafetyLog, record: BlockRecord) => log.wait({ record, got: "mailbox", signer_removed: false });
const blocksInForce = (log: SafetyLog) => log.state().blocks.map(e => e.record.id);
const pendingFile = (dir: string) => join(dir, "account-pending.json");
const readPending = (dir: string) => JSON.parse(readFileSync(pendingFile(dir), "utf8"));
const mailboxOf = (dir: string, devices: DeviceStore, withId = true, holds?: AccountHolds) => {
  const identity = withId ? loadRelayIdentity(dir) : undefined;
  return { identity, mailbox: new AccountMailbox({ devices, identity: () => identity, service: "https://account.test", pendingPath: pendingFile(dir), ...(holds ? { holds } : {}) }) };
};
function dropRowFromDisk(dir: string, id: string) {
  const path = join(dir, "devices.json");
  const reg = JSON.parse(readFileSync(path, "utf8")) as { devices: { id: string }[] };
  writeFileSync(path, JSON.stringify({ ...reg, devices: reg.devices.filter(d => d.id !== id) }), { mode: 0o600 });
}
async function blockedPair() {
  const made = pc();
  const [signer, target] = [await member(made.devices), await member(made.devices)];
  const record = await block(target.spki, signer);
  expect(await made.devices.applyBlock(record, "handed")).toMatchObject({ outcome: "applied" });
  return { ...made, signer, target, record };
}
async function fullQueue() {
  const made = pc();
  const [signer, absent] = [await member(made.devices), await phone()];
  for (let i = 0; i < WAITING_MAX; i++) expect(waitBlock(made.log, await block(absent.spki, signer))).toBe(true);
  return { ...made, signer };
}
function failing(names: readonly string[], err = new Error("simulated EIO")) {
  const rename = privateStateFs.renameSync;
  privateStateFs.renameSync = (from, to) => { if (names.some(name => String(to).endsWith(name))) throw err; return rename(from, to); };
  return () => { privateStateFs.renameSync = rename; };
}

describe("a block holds only while its signer is a member here (P16, P19, T73)", () => {
  test("T17: only an authorized waiting remove can hold a key and a full queue cannot gate the list", async () => {
    const { dir, devices } = pc();
    await member(devices);
    const [k, own, stranger] = [await phone(), await phone(), await phone()];
    writeFileSync(pendingFile(dir), JSON.stringify([await remove(k.spki, stranger), await remove(own.spki, own)]), { mode: 0o600 });
    const holds = new AccountHolds({ heldPath: join(dir, "account-held.json") });
    const { mailbox } = mailboxOf(dir, devices, false, holds);
    expect([mailbox.gates().held(k.spki), mailbox.gates().held(own.spki)]).toEqual([false, true]);
    holds.overflow();
    expect([mailbox.gates().held(k.spki), mailbox.listHeld(k.spki), mailbox.listHeld(own.spki)]).toEqual([true, false, true]);
  });

  test("P19, T36: a waiting removal survives an unrelated Revoke and applies when its signer joins", async () => {
    const { dir, devices } = pc();
    const [signer, target, unrelated] = [await paired(devices), await member(devices), await member(devices)];
    const { identity, mailbox } = mailboxOf(dir, devices);
    const removal = await remove(target.spki, signer);
    expect(await applyAccountRecords(devices, [removal], identity!.server_id, Date.now(), mailbox.gates(), r => mailbox.wait(r)))
      .toEqual([{ id: removal.id, outcome: "refused", code: "signer_not_member" }]);
    expect(devices.revoke(unrelated.id)).toBe(true);
    expect(devices.linkAccountKey(signer.id, signer.spki, signer.spki, ACCOUNT)).not.toBeNull();
    expect([await mailbox.settle(), devices.has(target.id)]).toEqual([1, false]);
  });

  test("P21, T36: a waiting removal whose signer joins after its target is refused, not kept", async () => {
    const { dir, devices } = pc();
    const [target, signer] = [await member(devices), await phone()];
    const { identity, mailbox } = mailboxOf(dir, devices);
    const removal = await remove(target.spki, signer);
    expect(await applyAccountRecords(devices, [removal], identity!.server_id, Date.now(), mailbox.gates(), r => mailbox.wait(r)))
      .toEqual([{ id: removal.id, outcome: "refused", code: "signer_not_member" }]);
    const pairing = devices.pairRelay(devices.startPairing().code, "Signer", signer.spki)!;
    expect(devices.linkAccountKey(pairing.device.id, signer.spki, signer.spki, ACCOUNT)).not.toBeNull();
    expect(mailbox.waitingRemoveKeys()).toEqual([target.spki]);
    expect(await applyAccountRecords(devices, [removal], identity!.server_id, Date.now(), mailbox.gates()))
      .toEqual([{ id: removal.id, outcome: "refused", code: "older_device" }]);
    expect([await mailbox.settle(), devices.has(target.id), mailbox.waitingRemoveKeys(), readPending(dir)]).toEqual([0, true, [], []]);
  });

  test("P19, T36: revoking the signer discards its pending removal (T18)", async () => {
    const { dir, devices } = pc();
    const [signer, k] = [await member(devices), await phone()];
    const { mailbox } = mailboxOf(dir, devices, false);
    expect([mailbox.wait(await remove(k.spki, signer)), mailbox.listHeld(k.spki), devices.revoke(signer.id)]).toEqual([true, true, true]);
    expect([mailbox.listHeld(k.spki), mailbox.waitingRemoveKeys(), readPending(dir)]).toEqual([false, [], []]);
  });

  test("P19, T36: removing the signer during retry discards its draining removal only", async () => {
    const { dir, devices } = pc();
    const [revoker, signer, target, absent] = [await member(devices), await member(devices), await member(devices), await phone()];
    const { mailbox } = mailboxOf(dir, devices);
    const unrelated = await remove(target.spki, absent);
    for (const r of [await remove(signer.spki, revoker), await remove(target.spki, signer), unrelated]) expect(mailbox.wait(r)).toBe(true);
    expect([await mailbox.settle(), devices.has(signer.id), devices.has(target.id), readPending(dir)]).toEqual([1, false, true, [unrelated]]);
  });

  test("a PC whose account state cannot be trusted keeps no signed add for later: it is undecided, and nothing is written", async () => {
    const { dir, devices } = pc();
    const signer = await member(devices);
    // an older Ovis that followed the account's signed list wrote this PC's account file
    const path = join(dir, ADMISSION_FILE);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")) as object, v: 2 }), { mode: 0o600 });
    const strict = open(dir).devices;
    expect(strict.accountError).toContain("signed list");
    const identity = loadRelayIdentity(dir);
    const pendingPath = join(dir, "account-pending.json");
    const mailbox = new AccountMailbox({ devices: strict, identity: () => identity, service: "https://account.test", pendingPath });
    const add = await signAccountRecord({ v: 1, kind: "add", account: ACCOUNT, key: (await phone()).spki, label: "Tablet", role: "drive", issued_at: new Date().toISOString(), id: newRecordId(), signer: signer.spki }, signer.keys.privateKey);
    const undecided = [{ id: add.id, outcome: "refused" as const, code: "account_unavailable" as const }];
    // as POST /api/account/records and /api/account/enroll hand it over (routes.ts)
    expect(await applyAccountRecords(strict, [add], identity.server_id, Date.now(), { ...mailbox.gates(), deferAdd: (record) => mailbox.wait(record) }, (record) => mailbox.wait(record))).toEqual(undecided);
    expect(await applyEnrollment(strict, [add], identity.server_id, { gates: mailbox.gates(), wait: (record) => mailbox.wait(record), settle: () => mailbox.settle() })).toEqual(undecided);
    expect(existsSync(pendingPath)).toBe(false);
  });

  test("P19: a waiting block write failure makes the safety log strict", async () => {
    const { log } = pc();
    log.ensureFile();
    const record = await block((await phone()).spki, await phone());
    const eio = new Error("simulated EIO");
    const restore = failing([SAFETY_LOG_FILE], eio);
    try { waitBlock(log, record); } catch (error) { if (error !== eio) throw error; } finally { restore(); }
    expect(log.strict).not.toBeNull();
  });

  test("P19, S19: a full waiting queue fails the PC closed across a restart", async () => {
    const { dir, devices, log, signer } = await fullQueue();
    expect([log.waitingBlocks().length, devices.failsClosed]).toEqual([WAITING_MAX, false]);
    const overflow = await block((await phone()).spki, signer);
    expect(await devices.applyBlock(overflow, "mailbox")).toEqual({ outcome: "refused", id: overflow.id, reason: "record_invalid" });
    expect(devices.failsClosed).toBe(true);
    log.close();
    withReopened(dir, r => { expect(r.devices.failsClosed).toBe(true); expect(r.log.strict).not.toBeNull(); });
  });

  test("T51: a pairing whose row a waiting block removes still spends its code", async () => {
    const { devices, log } = pc();
    const [signer, target] = [await member(devices), await phone()];
    const record = await block(target.spki, signer);
    expect(waitBlock(log, record)).toBe(true);
    expect([devices.pairRelay(devices.startPairing().code, "Joining", target.spki), devices.pairingId()]).toEqual([null, null]);
    expect(log.receipt(record.id)).toMatchObject({ outcome: "applied" });
  });

  test("T51: a queued block rechecks the signer at apply and writes nothing if it was removed", async () => {
    const { devices, log } = pc();
    const [signer, later] = [await member(devices), await phone()];
    const record = await block(later.spki, signer);
    expect(await devices.applyBlock(record, "mailbox")).toMatchObject({ outcome: "refused", reason: "unknown_target" });
    expect([log.waitingBlocks().map(w => w.record.id), log.entries()]).toEqual([[record.id], []]);
    devices.revoke(signer.id);
    expect(devices.pairRelayApproved("Later", later.spki, { path: "code" })).not.toBeNull();
    expect([log.state().blocks, log.waitingBlocks(), devices.hasKey(later.spki)]).toEqual([[], [], true]);
  });

  test.each(["relay pairing", "account add", "startup"] as const)("T51: %s applies a waiting block before relay sign-in", async (path) => {
    const stateDir = dirs.make("ovis-waiting-relay-");
    const target = await phone();
    const id = accountDeviceId(SERVER_ID, target.spki);
    let queued: BlockRecord | undefined;
    if (path === "startup") {
      const { devices, log } = open(stateDir);
      const signer = await member(devices);
      expect(devices.pairRelayApproved("Joining", target.spki, { path: "code", id })).not.toBeNull();
      queued = await block(target.spki, signer);
      expect(waitBlock(log, queued)).toBe(true);
    }
    const screen = new TransformStream<Uint8Array>();
    const { fixture, firstRead } = memberSnapshotPc({
      stateDir, ...(path === "relay pairing" ? { platform: "linux", desktopOwner: { input: screen.readable, write() {} } } : {}),
    });
    fixtures.push(fixture);
    const { devices, safetyLog } = fixture.app.context.services;
    if (path !== "startup") {
      const signer = await relayDevice(fixture);
      devices.linkAccountKey(signer.id, signer.publicKey, signer.publicKey, ACCOUNT);
      await firstRead();
      queued = await block(target.spki, { keys: signer.keys, spki: signer.publicKey });
      expect(await devices.applyBlock(queued, "mailbox")).toMatchObject({ outcome: "refused", reason: "unknown_target" });
      if (path === "account add") {
        const add = await signAccountRecord({ v: 1, kind: "add", account: ACCOUNT, key: target.spki, label: "Joining", role: "drive", id: newRecordId(), issued_at: new Date().toISOString(), signer: signer.publicKey }, signer.keys.privateKey);
        await applyAccountRecords(devices, [add], SERVER_ID);
      }
    }
    let link: Awaited<ReturnType<typeof relayConnection>>;
    let signIn: Promise<"auth_ok">;
    if (path === "relay pairing") {
      const proved = await provingDevice(fixture, devices.startPairing().code, undefined, target);
      await proved.pending;
      link = proved.link;
      const authenticated = deferred<"auth_ok">();
      link.onFrame = frame => { if (frame.type === FrameType.AUTH_OK) authenticated.resolve("auth_ok"); };
      const prompt = fixture.app.context.services.localConfirms!.pending().find(({ action }) => action.kind === "approve_key")!;
      const writer = screen.writable.getWriter();
      await writer.write(new TextEncoder().encode(`${JSON.stringify({ approve: prompt.id })}\n`));
      writer.releaseLock();
      signIn = authenticated.promise;
    } else {
      link = await relayConnection(fixture);
      signIn = link.auth({ id, keys: target.keys, publicKey: target.spki }).then(() => "auth_ok");
    }
    expect(await bounded(Promise.race([link.serverError, signIn]))).toBe("auth_failed");
    expect(safetyLog!.receipt(queued!.id)).toMatchObject({ outcome: "applied" });
    expect(safetyLog!.waitingBlocks()).toEqual([]);
  });

  test("T73, S29: a blocked start lifts nothing at load, though a block's signer is no member here", async () => {
    const { dir, log, signer, record } = await blockedPair();
    dropRowFromDisk(dir, signer.id);
    const before = readFileSync(join(dir, SAFETY_LOG_FILE), "utf8");
    const reopened = SafetyLog.open(dir);
    new DeviceStore(dir, "the order is damaged", null, { safety: reopened, pc: PcAccountState.open(dir), removals: RemovalEvidence.open(dir, reopened), journal: DeviceJournal.open(dir, () => reopened.ensureFile()) });
    expect([readFileSync(join(dir, SAFETY_LOG_FILE), "utf8"), blocksInForce(log)]).toEqual([before, [record.id]]);
  });

  test("T73: local signer removal appends durable lifts while markers, local Revokes and locks survive", async () => {
    const { dir, devices, log } = pc();
    const [signer, target, revoked] = [await member(devices), await member(devices), await member(devices)];
    devices.revoke(revoked.id);
    log.append({ record: { v: 1, id: pcRecordId(), kind: "lock", account: ACCOUNT, target: null, signer: "pc", signed_at: new Date().toISOString(), signature: "" } as SafetyRecord, got: "pc" });
    const record = await block(target.spki, signer);
    expect(await devices.applyBlock(record, "handed")).toMatchObject({ outcome: "applied" });
    expect(blocksInForce(log)).toEqual([record.id]);
    devices.revoke(signer.id);
    expect([blocksInForce(log), blocksInForce(open(dir).log)]).toEqual([[], []]);
    expect(log.entries().some(e => e.record.kind === "lift" && e.record.target === record.id && e.record.signer === "pc")).toBe(true);
    expect([devices.removedByAccount(target.spki), devices.isTombstoned(revoked.spki), log.state().locked]).toEqual([true, true, true]);
  });

  test("T73, seam for S2-27: every lift is heard with its target key and its cause, once it is on disk", async () => {
    const { devices, log, signer, target, record } = await blockedPair();
    const heard: [string, string][] = [];
    devices.onLifted((k, cause) => heard.push([k, cause]));
    devices.revoke(signer.id);
    expect([heard, log.entries().some(e => e.record.kind === "lift" && e.record.target === record.id)]).toEqual([[[target.spki, "orphan"]], true]);
  });

  test("T73: later signer reentry never changes those local endings", async () => {
    const { dir, devices, log, signer, target } = await blockedPair();
    devices.revoke(signer.id);
    devices.pairRelay(devices.startPairing().code, "Back", signer.spki);
    expect([blocksInForce(log), devices.removedByAccount(target.spki)]).toEqual([[], true]);
    const reopened = open(dir);
    expect([blocksInForce(reopened.log), reopened.devices.removedByAccount(target.spki)]).toEqual([[], true]);
  });

  test("T73: startup preserves a block when its signer row is missing without a removal", async () => {
    const { dir, log, signer, record } = await blockedPair();
    dropRowFromDisk(dir, signer.id);
    const reopened = open(dir);
    expect([blocksInForce(reopened.log), reopened.log.state().freezes.map(e => e.record.id), reopened.log.entries()]).toEqual([[record.id], [record.id], log.entries()]);
  });

  test("T73: a signed account removal lifts only blocks of the key removed here", async () => {
    const { devices, log, signer } = await blockedPair();
    const service = await block((await phone()).spki, await phone());
    expect(log.append({ record: service, got: "snapshot", asof: { signer_no: null, target_no: 1000, after: 1000, joined: 1000, signer_removed: false } }).outcome).toBe("applied");
    const removal = await remove(signer.spki, signer);
    expect(await applyAccountRecords(devices, [removal], SERVER_ID)).toEqual([{ id: removal.id, outcome: "applied" }]);
    expect(blocksInForce(log)).toEqual([service.id]);
  });

  test("P23: Revoke all ends no standing block or freeze and emits no lift", async () => {
    const { devices, log, signer, record } = await blockedPair();
    const heard: string[] = [];
    devices.onLifted(k => heard.push(k));
    expect(devices.revokeAll()).toContain(signer.id);
    expect([blocksInForce(log), log.state().freezes.map(e => e.record.id), heard]).toEqual([[record.id], [record.id], []]);
  });

  test("P23: a device lift counts only from a signer older here than the blocked key", async () => {
    const { devices } = pc();
    const [older, target, newer] = [await member(devices), await member(devices), await member(devices)];
    const record = await block(target.spki, older);
    await devices.applyBlock(record, "handed");
    const forged = { ...(await lift(record.id, older)), signature: (await lift(record.id, newer)).signature };
    const late = await phone();
    expect(devices.pairRelay(devices.startPairing().code, "Late", late.spki, Date.now(), () => true)).toBeNull();
    expect(await Promise.all([older, newer, await phone(), late].map(async by => devices.liftAuthority(await lift(record.id, by)))))
      .toEqual([true, false, false, false]);
    expect(await devices.liftAuthority(forged)).toBe(false);
  });

  test("P23: a lift gives no authority when this PC has no admission number for its signer or its target", async () => {
    const { devices, log } = pc();
    const [signer, target] = [await member(devices), await member(devices)];
    const unknownTarget = await block(target.spki, signer);
    log.append({ record: unknownTarget, got: "handed", asof: UNKNOWN_ASOF });
    expect(await devices.liftAuthority(await lift(unknownTarget.id, signer))).toBe(false);

    const other = await blockedPair();
    (other.devices as unknown as { devices: { id: string; origin?: unknown }[] }).devices.find(r => r.id === other.signer.id)!.origin = undefined;
    expect(await other.devices.liftAuthority(await lift(other.record.id, other.signer))).toBe(false);
  });

  test("P23: a lift from a key with no member row here, of a block whose target has no number here, lifts nothing", async () => {
    const { devices, log } = pc();
    const [stranger, target] = [await phone(), await phone()];
    const record = await block(target.spki, stranger);
    log.append({ record, got: "handed", asof: UNKNOWN_ASOF });
    expect(await devices.liftAuthority(await lift(record.id, stranger))).toBe(false);
  });

  test("T51, seam for S2-25: rows a list commit writes stand only if no waiting block takes them", async () => {
    const { devices, log } = pc();
    const [signer, target, other] = [await member(devices), await phone(), await phone()];
    expect(waitBlock(log, await block(target.spki, signer))).toBe(true);
    const ids = [accountDeviceId(SERVER_ID, target.spki), accountDeviceId(SERVER_ID, other.spki)];
    const standing = devices.admitListedRows(() => {
      devices.pairRelayApproved("Other", other.spki, { path: "code", id: ids[1] });
      devices.pairRelayApproved("Listed", target.spki, { path: "code", id: ids[0] });
      return ids;
    });
    expect([standing, devices.has(ids[0]!)]).toEqual([[ids[1]!], false]);
    expect(() => devices.admitListedRows(() => { throw new Error("list write failed"); })).toThrow("list write failed");
  });

  test("S10-2: a queue of exactly WAITING_MAX drops nothing and opens after a restart; one judged leaves it open", async () => {
    const { dir, devices, log } = await fullQueue();
    expect(devices.failsClosed).toBe(false);
    log.unwait(log.waitingBlocks()[0]!.record.id);
    expect({ waiting: log.waitingBlocks().length, closed: devices.failsClosed }).toEqual({ waiting: WAITING_MAX - 1, closed: false });
    log.close();
    withReopened(dir, r => expect(r.devices.failsClosed).toBe(false));
  });

  test("S10-2: when neither the log nor the side file takes the mark, the block is kept, nothing is dropped, and the PC is closed for this run", async () => {
    const { devices, log, signer } = await fullQueue();
    const extra = await block((await phone()).spki, signer);
    const restore = failing([SAFETY_LOG_FILE, SAFETY_OVERFLOW_FILE]);
    try { await devices.applyBlock(extra, "session"); } finally { restore(); }
    expect([devices.failsClosed, log.waitingBlocks().length]).toEqual([true, WAITING_MAX + 1]);
    expect(log.waitingBlocks().map(k => k.record.id)).toContain(extra.id);
  });

  test("S10-2: a marker that is a dangling link, or a log missing beside a marker, fails closed", async () => {
    for (const shape of ["dangling", "missing log"] as const) {
      const { dir, log } = pc();
      log.close();
      if (shape === "dangling") symlinkSync(join(dir, "nowhere"), join(dir, SAFETY_OVERFLOW_FILE));
      else { writeFileSync(join(dir, SAFETY_OVERFLOW_FILE), "{}", { mode: 0o600 }); rmSync(join(dir, SAFETY_LOG_FILE), { force: true }); }
      withReopened(dir, r => expect({ shape, strict: r.devices.failsClosed }).toEqual({ shape, strict: true }));
    }
  });

  test("S10-2, P19, S19: a full queue whose overflow mark cannot be written in the log still fails closed after a restart", async () => {
    const { dir, devices, log, signer } = await fullQueue();
    const restore = failing([SAFETY_LOG_FILE]);
    try { await devices.applyBlock(await block((await phone()).spki, signer), "mailbox"); } finally { restore(); }
    expect([devices.failsClosed, existsSync(join(dir, SAFETY_OVERFLOW_FILE))]).toEqual([true, true]);
    log.close();
    withReopened(dir, r => expect(r.devices.failsClosed).toBe(true));
  });
});
