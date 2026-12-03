import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { newRecordId, signSafetyRecord, type BlockRecord, type DeviceLiftRecord } from "../../shared/account-records.ts";
import type { AccountSnapshotPage } from "../../shared/account-snapshot.ts";
import { tempTracker } from "../../shared/fs-test-helpers.ts";
import { DeviceStore } from "../devices.ts";
import { privateStateFs } from "../private-state.ts";
import { ACCOUNT_ORDER_FILE, AccountOrder } from "./account-order.ts";
import { DeviceJournal, JOURNAL_FILE, JOURNAL_MAX } from "./device-journal.ts";
import { phone, SERVER_ID, type Phone } from "./pairing.test-helpers.ts";
import { PcAccountState } from "./pc-binding.ts";
import { RemovalEvidence } from "./removal-evidence.ts";
import { SafetyLog } from "./safety-log.ts";
import { snapshotPorts } from "./snapshot-ports.ts";
import { readSnapshot, type PageAnswer } from "./snapshot-read.ts";

const ACCOUNT = "acct_1";
const dirs = tempTracker("s2-24-ports-");
afterEach(() => dirs.cleanup());

function pc(dir = dirs.make(), serverId = SERVER_ID) {
  const safetyLog = SafetyLog.open(dir), pcAccount = PcAccountState.open(dir);
  const journal = DeviceJournal.open(dir, () => safetyLog.ensureFile());
  const devices = new DeviceStore(dir, null, null, { safety: safetyLog, pc: pcAccount, removals: RemovalEvidence.open(dir, safetyLog), journal });
  const reads: string[] = [], order = AccountOrder.open(dir);
  devices.attachAccountOrder(order);
  const ports = snapshotPorts({ devices, safetyLog, pc: pcAccount, journal, order, serverId: () => serverId, requestRead: () => { reads.push("read"); } });
  return { dir, devices, safetyLog, journal, ports, reads };
}

async function member(devices: DeviceStore): Promise<Phone & { id: string }> {
  const k = await phone();
  const id = devices.pairRelay(devices.startPairing().code, "Phone", k.spki)!.device.id;
  devices.linkAccountKey(id, k.spki, k.spki, ACCOUNT);
  return { ...k, id };
}

const block = (target: string, by: Phone, claims = { target_no: 9, signer_no: 1 }): Promise<BlockRecord> =>
  signSafetyRecord({ v: 1, kind: "block", account: ACCOUNT, target, ...claims, signer: by.spki, signed_at: new Date().toISOString(), nonce: newRecordId() }, by.keys.privateKey) as Promise<BlockRecord>;
const lift = (target: string, by: Phone): Promise<DeviceLiftRecord> =>
  signSafetyRecord({ v: 1, kind: "lift", account: ACCOUNT, target, signer: by.spki, signer_no: 1, signed_at: new Date().toISOString() }, by.keys.privateKey) as Promise<DeviceLiftRecord>;

let snapshots = 0;
function page(over: Partial<AccountSnapshotPage>): { page: AccountSnapshotPage } {
  snapshots++;
  return { page: { v: 1, snapshot: snapshots.toString(16).padStart(32, "0"), account: ACCOUNT, server_id: SERVER_ID, version: snapshots, methods_version: 0, page: 0, last: true, devices: [], removed: [], blocks: [], lifts: [], freezes: [], ...over } };
}
const read = (ports: ReturnType<typeof pc>["ports"], answer: PageAnswer) => readSnapshot(async () => answer, ports);
const readOk = async (ports: ReturnType<typeof pc>["ports"], over: Partial<AccountSnapshotPage>, extra: Record<string, unknown> = {}) =>
  expect(await read(ports, page(over))).toMatchObject({ committed: true, ...extra });
const row = (k: Phone, no: number, eligible = true, label = "Phone") => ({ key: k.spki, no, eligible, label });
const blockIds = (log: SafetyLog) => log.state().blocks.map(({ record }) => record.id);

async function blockedPair() {
  const machine = pc();
  const [older, target] = [await member(machine.devices), await member(machine.devices)];
  const blocked = await block(target.spki, older);
  expect((await machine.devices.applyBlock(blocked, "handed")).outcome).toBe("applied");
  return { ...machine, older, target, blocked };
}
async function withFailingRename<T>(match: (to: string) => boolean, message: string, fn: () => T | Promise<T>): Promise<T> {
  const rename = privateStateFs.renameSync;
  const spy = spyOn(privateStateFs, "renameSync").mockImplementation((from, to) => { if (match(String(to))) throw new Error(message); rename(from, to); });
  try { return await fn(); } finally { spy.mockRestore(); }
}

describe("S2-24 a whole read applied to this PC's real state (G1, T15, T52, T58)", () => {
  test("T52: a forged block in a snapshot page is not applied and raises nothing", async () => {
    const { devices, safetyLog, ports } = pc();
    const [older, target] = [await member(devices), await member(devices)];
    const forged = { ...(await block(target.spki, older)), signature: (await block(older.spki, target)).signature };
    await readOk(ports, { blocks: [forged] }, { denials: 1 });
    expect([safetyLog.entries().length, devices.has(target.id)]).toEqual([0, true]);
  });

  test("P21: a newer key's block claiming signer number 1 is refused; a valid block applies as it is read", async () => {
    const { devices, safetyLog, ports } = pc();
    const [older, target, late] = [await member(devices), await member(devices), await member(devices)];
    await readOk(ports, { blocks: [await block(target.spki, late, { target_no: 99, signer_no: 1 })] });
    expect([devices.has(target.id), safetyLog.entries().length]).toEqual([true, 0]);
    await readOk(ports, { blocks: [await block(target.spki, older)] });
    expect([devices.has(target.id), safetyLog.entries().length]).toEqual([false, 1]);
  });

  test("T52: a lift signed by a key newer here is refused; an older device's lift in a whole read ends the freeze", async () => {
    const { devices, safetyLog, ports } = pc();
    const [older, target, newer] = [await member(devices), await member(devices), await member(devices)];
    const blocked = await block(target.spki, older);
    expect(await devices.applyBlock(blocked, "handed")).toMatchObject({ outcome: "applied" });
    const stranger = (await phone()).spki;
    expect(devices.admits(stranger)).toBe(false);
    await readOk(ports, { devices: [row(older, 1), row(newer, 3, true, "Tablet")], removed: [{ key: target.spki, no: 2 }] });
    await readOk(ports, { lifts: [await lift(blocked.id, newer)] }, { liftsRefused: 1 });
    expect(devices.admits(stranger)).toBe(false);
    await readOk(ports, { lifts: [await lift(blocked.id, older)] }, { liftsRefused: 0 });
    expect([devices.admits(stranger), safetyLog.state().freezes]).toEqual([true, []]);
  });

  test("G1, P6: restarting preserves the snapshot watermark for this relay identity only", async () => {
    const first = pc();
    await member(first.devices);
    await readOk(first.ports, { version: 9 });
    const reopened = pc(first.dir);
    expect(reopened.devices.accountError).toBeNull();
    expect(await read(reopened.ports, page({ version: 8 }))).toMatchObject({ committed: false, reason: "stale" });
    const rotated = "a".repeat(32);
    await readOk(pc(first.dir, rotated).ports, { version: 1, server_id: rotated });
  });

  test("T52: the first whole read uses its own order to decide a lift", async () => {
    const { safetyLog, ports, older: signer, target, blocked } = await blockedPair();
    await readOk(ports, { devices: [row(signer, 1)], removed: [{ key: target.spki, no: 2 }], blocks: [blocked], lifts: [await lift(blocked.id, signer)] }, { liftsRefused: 0 });
    expect(safetyLog.state().freezes).toEqual([]);
  });

  test("P15, T52: each applied lift is journalled once across reopen and replay", async () => {
    const first = pc();
    const signer = await member(first.devices);
    const targets = [await member(first.devices), await member(first.devices)];
    const blocks = await Promise.all(targets.map(t => block(t.spki, signer)));
    for (const r of blocks) expect((await first.devices.applyBlock(r, "handed")).outcome).toBe("applied");
    const lifts = await Promise.all(blocks.map(r => lift(r.id, signer)));
    const stage = { snapshot: page({ lifts }).page, lifts };
    const heard: string[][] = [];
    first.devices.onLifted((k, cause) => heard.push([k, cause]));
    first.ports.commit(stage);
    expect([heard, first.safetyLog.state().blocks]).toEqual([targets.map(({ spki }) => [spki, "snapshot"]), []]);
    const notices = () => DeviceJournal.open(first.dir).entries().filter(({ kind }) => kind === "lift").map(({ key }) => key);
    expect(notices()).toEqual(targets.map(({ spki }) => spki));
    pc(first.dir).ports.commit(stage);
    expect(notices()).toEqual(targets.map(({ spki }) => spki));
  });

  test("P14: a refused block earns no credit for a concurrent independent revoke", async () => {
    const { devices, ports } = pc();
    const [older, younger, other] = [await member(devices), await member(devices), await member(devices)];
    const pending = ports.deny(await block(older.spki, younger));
    expect([devices.revoke(other.id), await pending]).toEqual([true, false]);
  });

  test("T52/P14: a commit with a new service line drops a staged lift with no current authority", async () => {
    const { devices, ports, safetyLog } = pc();
    const [owner, target] = [await member(devices), await phone()];
    const [line, orphan] = [await block(target.spki, owner), await lift("a".repeat(64), owner)];
    const snapshot = page({ blocks: [line], freezes: [{ block: line.id, target: target.spki, after: 9 }], lifts: [orphan] }).page;
    ports.commit({ snapshot, lifts: [orphan] });
    expect([safetyLog.state().freezes.length, safetyLog.receipt(orphan.id)]).toEqual([1, null]);
  });

  test("P14: an unfenced service freeze invalidates read scope until generation repair", async () => {
    const { dir, devices, ports, safetyLog } = pc();
    const [owner, target] = [await member(devices), await phone()];
    const record = await block(target.spki, owner);
    const snapshot = page({ blocks: [record], freezes: [{ block: record.id, target: target.spki, after: 9 }] }).page;
    const before = ports.scope();
    const observed: boolean[] = [];
    const recheck = devices.recheckListedSessions.bind(devices);
    const spy = spyOn(devices, "recheckListedSessions").mockImplementation(() => { observed.push(devices.failsClosed); recheck(); });
    try {
      await withFailingRename(to => to.endsWith("/account-pc.json"), "generation unavailable", () => {
        expect(() => ports.commit({ snapshot, lifts: [] })).toThrow();
        expect([safetyLog.state().freezes.length, devices.failsClosed, ports.scope()]).toEqual([1, true, null]);
        expect(observed).toContain(true);
      });
    } finally { spy.mockRestore(); }
    const reopened = pc(dir);
    reopened.ports.commit({ snapshot, lifts: [] });
    expect([reopened.ports.scope()?.gen, reopened.safetyLog.state().freezes.length]).toEqual([(before?.gen ?? -1) + 1, 1]);
  });

  test("G12, P23, P24: an unapplied service block restricts newer admissions across restart until an older key lifts it", async () => {
    const first = pc();
    const [signer, target, newer] = [await member(first.devices), await phone(), await phone()];
    const record = await block(target.spki, signer, { signer_no: 1, target_no: 2 });
    await readOk(first.ports, { blocks: [record], freezes: [{ block: record.id, target: target.spki, after: 2 }],
      devices: [row(signer, 1), row(newer, 3, false, "Tablet")], removed: [{ key: target.spki, no: 2 }] });
    expect(first.devices.admits(newer.spki)).toBe(false);
    const again = pc(first.dir);
    expect([again.devices.admits(signer.spki), again.devices.isTombstoned(target.spki)]).toEqual([true, false]);
    await readOk(again.ports, {});
    expect(again.devices.admits(newer.spki)).toBe(false);
    await readOk(again.ports, { lifts: [await lift(record.id, signer)] }, { liftsRefused: 0 });
    expect(again.devices.admits(newer.spki)).toBe(true);
  });

  test("T58: an unchanged methods version is not announced after retention and restart", async () => {
    const first = pc();
    await member(first.devices);
    await readOk(first.ports, { methods_version: 5 });
    const path = join(first.dir, JOURNAL_FILE);
    const doc = JSON.parse(readFileSync(path, "utf8")) as { next_seq: number; entries: unknown[] };
    const fillers = Array.from({ length: JOURNAL_MAX }, (_, i) => ({ kind: "merge", how: "merge", key: null, no: null, row: null, label: "Merge", by: null, account: ACCOUNT, seq: doc.next_seq + i, id: i.toString(16).padStart(32, "0"), at: new Date().toISOString() }));
    writeFileSync(path, JSON.stringify({ ...doc, entries: [...doc.entries, ...fillers].slice(-JOURNAL_MAX), next_seq: doc.next_seq + JOURNAL_MAX }));
    pc(first.dir).journal.append({ kind: "merge", how: "merge", key: null, no: null, row: null, label: "Merge", by: null, account: ACCOUNT });
    const again = pc(first.dir);
    const methods = () => again.journal.entries().filter(e => e.kind === "method").length;
    expect(methods()).toBe(0);
    await readOk(again.ports, { methods_version: 5 });
    expect(methods()).toBe(0);
    await readOk(again.ports, { methods_version: 6 });
    expect(methods()).toBe(1);
  });

  test("T58: a committed methods version change is journalled once", async () => {
    const { devices, journal, ports } = pc();
    await member(devices);
    const methods = () => journal.entries().filter(e => e.kind === "method").length;
    await readOk(ports, { methods_version: 2 });
    await readOk(ports, { methods_version: 2 });
    expect(methods()).toBe(1);
    await readOk(ports, { methods_version: 3 });
    expect(methods()).toBe(2);
  });

  test("G1: a snapshot older than the last one applied is refused", async () => {
    const { devices, ports } = pc();
    await member(devices);
    await readOk(ports, { version: 5 });
    expect(await read(ports, page({ version: 1 }))).toEqual({ committed: false, reason: "stale", denials: 0 });
  });

  test("T52, P14: a refused durable lift does not advance the watermark", async () => {
    const { ports, safetyLog, older, target, blocked } = await blockedPair();
    await readOk(ports, { version: 1, devices: [row(older, 1, false)], removed: [{ key: target.spki, no: 2 }] });
    const record = await lift(blocked.id, older);
    await withFailingRename(to => to.endsWith("/account-log.json"), "log unavailable", async () => {
      expect(await read(ports, page({ version: 2, lifts: [record] }))).toMatchObject({ committed: false });
      expect([ports.lastVersion(), blockIds(safetyLog)]).toEqual([1, [blocked.id]]);
    });
  });

  test("P6, P14, T52: a conflict on the second lift leaves neither append and the old watermark on disk", async () => {
    const first = pc();
    const signer = await member(first.devices);
    await readOk(first.ports, { version: 1 });
    const [a, b] = [await lift("a".repeat(64), signer), await lift("b".repeat(64), signer)];
    expect(first.safetyLog.append({ got: "snapshot", cause: "snapshot", record: { ...b, signature: a.signature } }).outcome).toBe("applied");
    const snapshot = page({ version: 2, lifts: [a, b] }).page;
    expect(() => first.ports.commit({ snapshot, lifts: snapshot.lifts })).toThrow("conflict");
    const reopened = pc(first.dir);
    expect([reopened.ports.lastVersion(), reopened.safetyLog.receipt(a.id), reopened.safetyLog.entries().map(({ record }) => record.signature)]).toEqual([1, null, [a.signature]]);
  });

  test.each([
    ["P14: a failed generation write leaves the block standing, and no lift counts at an unraised generation",
      (_dir: string, to: string) => to.endsWith("account-pc.json"), "generation unavailable", false],
    ["P6, P14: a failed watermark replacement leaves the freeze in force after restart",
      (dir: string, to: string) => to === join(dir, ACCOUNT_ORDER_FILE), "watermark unavailable", true],
  ] as const)("%s", async (_title, match, msg, checkWatermark) => {
    const { dir, devices, ports, older: signer, blocked } = await blockedPair();
    await readOk(ports, { version: 1 });
    const gen = devices.gen(), record = await lift(blocked.id, signer);
    const snapshot = page({ version: 2, lifts: [record] }).page;
    await withFailingRename(to => match(dir, to), msg, () => expect(() => ports.commit({ snapshot, lifts: [record] })).toThrow());
    const again = pc(dir);
    expect([again.safetyLog.receipt(record.id), blockIds(again.safetyLog)]).toEqual([null, [blocked.id]]);
    expect(checkWatermark ? again.ports.lastVersion() : again.devices.gen()).toBe(checkWatermark ? 1 : gen);
  });

  test.each(["signer", "target", "both", "older target"] as const)("T52, P21, P23: a lift lacks pinned seniority with %s", async (missing) => {
    const { safetyLog, ports, older, target, blocked } = await blockedPair();
    const devicesOnList = missing === "target" || missing === "older target" ? [row(older, 3, false)] : [];
    const removed = missing === "signer" || missing === "older target" ? [{ key: target.spki, no: 2 }] : [];
    await readOk(ports, { devices: devicesOnList, removed });
    await readOk(ports, { lifts: [await lift(blocked.id, older)] }, { liftsRefused: 1 });
    expect(blockIds(safetyLog)).toEqual([blocked.id]);
  });

  test("P21, G1: renumbering a pinned key refuses and journals the read without moving its watermark", async () => {
    const { devices, ports, journal } = pc();
    const signer = await member(devices);
    await readOk(ports, { version: 10, devices: [row(signer, 2, false)] });
    expect(await read(ports, page({ version: 11, removed: [{ key: signer.spki, no: 3 }] }))).toMatchObject({ committed: false });
    expect(ports.lastVersion()).toBe(10);
    expect(journal.entries().at(-1)).toMatchObject({ key: signer.spki, how: "order_conflict" });
  });

  test.each(["in this read", "before restart"] as const)("T52, P21, P23: a signer removed %s cannot lift", async (when) => {
    const first = await blockedPair();
    await readOk(first.ports, { devices: [row(first.older, 1, false)], removed: [{ key: first.target.spki, no: 2 }] });
    const removed = [{ key: first.older.spki, no: 1 }];
    if (when === "before restart") await readOk(first.ports, { removed });
    const current = when === "before restart" ? pc(first.dir) : first;
    await readOk(current.ports, { removed: when === "in this read" ? removed : [], lifts: [await lift(first.blocked.id, first.older)] }, { liftsRefused: 1 });
    expect(blockIds(current.safetyLog)).toEqual([first.blocked.id]);
    const table = await Bun.file(join(first.dir, ACCOUNT_ORDER_FILE)).json();
    const listed_in = PcAccountState.open(first.dir).binding()?.bind_id;
    expect([table.keys[first.target.spki], table.keys[first.older.spki]])
      .toEqual([{ no: 2, removed: true, late: false, joined: 2, listed_in }, { no: 1, removed: true, late: false, joined: 1, listed_in }]);
  });

  test("T52, P21: a lift signed by a key the account's order marks late is refused, though it is older here", async () => {
    const { devices, ports, older, target, blocked } = await blockedPair();
    await readOk(ports, { devices: [row(target, 5, true, "T")] });
    await readOk(ports, { devices: [row(older, 3, true, "O"), row(target, 5, true, "T")] });
    expect(await devices.liftAuthority(await lift(blocked.id, older))).toBe(false);
  });
});
