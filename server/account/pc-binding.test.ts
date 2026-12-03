import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { newRecordId } from "../../shared/account-records.ts";
import { tempTracker } from "../../shared/fs-test-helpers.ts";
import { signPairProof } from "../../shared/pair-fingerprint.ts";
import { DeviceStore, type StoredDevice } from "../devices.ts";
import { relayConnection, relayDevice, relayFixture } from "../relay/test-helpers.ts";
import { ADMISSION_FILE } from "./admission-order.ts";
import { ask, linkRecord, phone, SERVER_ID } from "./pairing.test-helpers.ts";
import { bindingFs, PcAccountState, signedListOnDisk, withFileLock } from "./pc-binding.ts";
import { PendingRedemptions } from "./pending.ts";

const ACCOUNT = "acct_1";
const dirs = tempTracker("ovis-pc-binding-");
const fixtures: ReturnType<typeof relayFixture>[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.close();
  dirs.cleanup();
});

const stateDir = () => dirs.make();
const openPc = (dir: string) => PcAccountState.open(dir);
const store = (dir: string) => new DeviceStore(dir, null, null, { pc: openPc(dir) });
const pcPath = (dir: string) => join(dir, ADMISSION_FILE);
type PcDoc = {
  v: number; gen: number; next_admit: number; others_ever: boolean;
  binding: { account: string; bind_id: string; list?: string; list_alarm?: true; listing_id?: string; listing_due?: string } | null;
  clears: { bind_id: string; reason: string; by: string; [k: string]: unknown }[];
  first: { key: string; list_key: string | null } | null;
};
const pcFile = (dir: string) => JSON.parse(readFileSync(pcPath(dir), "utf8")) as PcDoc;
const readRaw = (dir: string) => readFileSync(pcPath(dir), "utf8");
const writeRaw = (dir: string, text: string) => writeFileSync(pcPath(dir), text);
const patchPc = (dir: string, edit: (doc: PcDoc) => unknown) => writeRaw(dir, JSON.stringify(edit(pcFile(dir))));
const blockDevicesFile = (dir: string) => { rmSync(join(dir, "devices.json")); mkdirSync(join(dir, "devices.json")); };
const admitOne = (pc: PcAccountState) => pc.admit("pc", "code", null, Date.now());
const staleLock = (dir: string) => {
  const lock = `${pcPath(dir)}.lock`;
  writeFileSync(lock, "");
  utimesSync(lock, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  return lock;
};
function withSpy<T extends object, K extends keyof T, R>(obj: T, key: K, impl: T[K], fn: () => R): R {
  const spy = spyOn(obj, key).mockImplementation(impl as never);
  try { return fn(); } finally { spy.mockRestore(); }
}
async function linked(devices: DeviceStore, account = ACCOUNT): Promise<{ id: string; key: string }> {
  const key = (await phone()).spki;
  const paired = devices.pairRelay(devices.startPairing().code, "Phone", key);
  if (!paired || devices.linkAccountKey(paired.device.id, key, key, account) === null) throw new Error("link failed");
  return { id: paired.device.id, key };
}
async function linkedPc(account = ACCOUNT) {
  const dir = stateDir();
  const devices = store(dir);
  const first = await linked(devices, account);
  return { dir, devices, pc: openPc(dir), first };
}
const memberRow = (account: string): StoredDevice => ({
  id: randomBytes(8).toString("hex"), label: "Old phone", role: "drive", token_hash: randomBytes(32).toString("hex"),
  account, created_at: "2026-10-01T00:00:00.000Z", last_seen_at: null,
});

test("a rolled-back first link does not publish a binding change or cancel another pending pairing", async () => {
  const dir = stateDir();
  const binding = openPc(dir);
  const devices = new DeviceStore(dir, null, null, { pc: binding });
  const [key, waitingKey] = [await phone(), await phone()];
  const row = devices.pairRelay(devices.startPairing().code, "First link", key.spki)!;
  const pending = new PendingRedemptions({ serverId: SERVER_ID, journalDrop() {} });
  const { challenge } = pending.name("123456", "Other phone", waitingKey.spki, "relay");
  const entry = (await pending.prove(challenge, await signPairProof(SERVER_ID, challenge, waitingKey.spki, waitingKey.keys.privateKey)))!;
  const changes: (string | null)[] = [];
  const stop = binding.onBindingChange(() => { changes.push(binding.account()); for (const item of pending.list()) pending.decline(item.id); });
  try {
    blockDevicesFile(dir);
    expect(() => devices.linkAccountKey(row.device.id, key.spki, key.spki, ACCOUNT)).toThrow();
    expect([pcFile(dir).binding, changes, pending.list().map(i => i.id)]).toEqual([null, [], [entry.id]]);
    binding.bind(ACCOUNT, key.spki).commit();
    expect([changes, pending.list()]).toEqual([[ACCOUNT], []]);
    expect(binding.clear("unlisted", "account")).toBe(true);
    binding.bindByService(ACCOUNT);
    expect(changes).toEqual([ACCOUNT, null, ACCOUNT]);
  } finally { stop(); }
});

describe("the PC's account binding (account-pc.json)", () => {
  test("unlisting retains only owned pairing origins and never retains an imported or invalid origin", async () => {
    const dir = stateDir();
    const binding = openPc(dir);
    binding.migrate(null, true);
    binding.bindByService(ACCOUNT);
    const makeRow = (from: "legacy" | "pc" | "remote", how: "code" | "digits" | "add" = "code", extra: Partial<StoredDevice> = {}, by: string | null = null) => {
      const row = memberRow(ACCOUNT);
      return { ...row, linked_at: row.created_at, origin: from === "legacy"
        ? { from, how: "legacy" as const, at: row.created_at, admit_no: 0, by: null }
        : binding.admit(from, how, by, Date.parse(row.created_at)), ...extra };
    };
    const keep = [makeRow("pc"), makeRow("legacy"), makeRow("remote", "code", { role: "watch" }), makeRow("remote", "digits")];
    const drop = [makeRow("pc", "code", { imported: true }), makeRow("legacy", "code", { invalid_origin: true }),
      makeRow("remote", "add"), makeRow("remote", "code", { added_by: keep[0]!.id }), makeRow("remote", "code", { link_moved_key: true }),
      makeRow("remote", "code", {}, (await phone()).spki), makeRow("remote", "digits", {}, (await phone()).spki),
      makeRow("remote", "digits", { imported: true })];
    writeFileSync(join(dir, "devices.json"), JSON.stringify({ gate_closed_at: keep[0]!.created_at, devices: [...keep, ...drop] }), { mode: 0o600 });
    const devices = store(dir);
    expect(devices.accountError).toBeNull();
    const closed: string[] = [];
    for (const row of drop) devices.onRevoke(row.id, () => closed.push(row.id));
    expect(devices.clearAccountBinding("unlisted", "account")).toBe(true);
    expect(closed.sort()).toEqual(drop.map(r => r.id).sort());
    const rows = JSON.parse(readFileSync(join(dir, "devices.json"), "utf8")).devices as StoredDevice[];
    expect(rows.map(d => [d.id, d.role, d.origin, d.account, d.linked_at])).toEqual(keep.map(d => [d.id, d.role, d.origin, undefined, undefined]));
    expect(store(dir).accountError).toBeNull();
  });

  test.each(["active", "sibling"] as const)("T48: a service opt-out in the %s folder persists in both folders of the same binding", side => {
    const [active, sibling] = [stateDir(), stateDir()];
    const [source, other] = [openPc(active), openPc(sibling)];
    source.migrate(ACCOUNT, true);
    other.takeSibling(active);
    other.migrate(ACCOUNT, true);
    expect(other.binding()).toEqual(source.binding());
    expect((side === "active" ? source : other).setServiceStep2Off(true)).toBe(true);
    openPc(active).takeSibling(sibling);
    expect([openPc(active).serviceStep2Off(), openPc(sibling).serviceStep2Off()]).toEqual([true, true]);
  });

  test("T59/T67: neither a current nor stale relay challenge binds a first-device list key", async () => {
    for (const fresh of [true, false]) {
      const f = relayFixture(false, { accountOpensAll: true });
      fixtures.push(f);
      const [device, listKey] = [await relayDevice(f), await phone()];
      const link = await relayConnection(f);
      await link.auth(device);
      const nonce = Buffer.from((await link.welcome).payload.nonce, "base64url");
      if (!fresh) nonce[0] = (nonce[0] ?? 0) ^ 1;
      const signature = Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, listKey.keys.privateKey,
        Buffer.concat([Buffer.from("ovis-relay-auth/1"), nonce, Buffer.from(SERVER_ID)]))).toString("base64url");
      const record = await linkRecord(device.id, ACCOUNT, { keys: device.keys, spki: device.publicKey });
      expect((await ask(link, "/api/account/link", { method: "POST", body: { record, list_key: listKey.spki, list_signature: signature } })).status).toBe(200);
      expect(pcFile(f.stateDir).first).toEqual({ key: device.publicKey, list_key: null });
    }
  });

  test("T67/H2: another linked member permanently consumes first-device status", async () => {
    const { dir, devices } = await linkedPc();
    expect(pcFile(dir).others_ever).toBe(false);
    expect(devices.revoke((await linked(devices)).id)).toBe(true);
    expect(openPc(dir).othersEver()).toBe(true);
  });

  test("T13: first link and enrollment barrier commit together", async () => {
    const f = relayFixture(false, { accountOpensAll: true });
    fixtures.push(f);
    const [device, key] = [await relayDevice(f), await phone()];
    const link = await relayConnection(f);
    await link.auth(device);
    const record = await linkRecord(device.id, ACCOUNT, { keys: device.keys, spki: device.publicKey }, key);
    expect((await ask(link, "/api/account/link", { method: "POST", body: { record } })).status).toBe(200);
    expect(existsSync(join(f.stateDir, "account-enrolling.json"))).toBe(true);
    expect(pcFile(f.stateDir)).toMatchObject({ binding: { account: ACCOUNT, bind_id: expect.stringMatching(/^[0-9a-f]{32}$/) }, first: { key: key.spki, list_key: null } });

    const dir = stateDir();
    const devices = store(dir);
    const key2 = (await phone()).spki;
    const paired = devices.pairRelay(devices.startPairing().code, "Phone", key2)!;
    blockDevicesFile(dir);
    expect(() => devices.linkAccountKey(paired.device.id, key2, key2, ACCOUNT)).toThrow();
    expect([devices.account(), pcFile(dir).binding]).toEqual([null, null]);
  });

  test("T59: link binds the PC and only a named local clear or identity reset clears it", async () => {
    const dir = stateDir();
    const devices = store(dir);
    expect(devices.account()).toBeNull();
    const first = await linked(devices);
    expect(devices.account()).toBe(ACCOUNT);
    const bindId = pcFile(dir).binding!.bind_id;
    const second = await linked(devices);
    expect([devices.removeAccountKey(second.key, ACCOUNT, { id: newRecordId(), issuedAt: new Date().toISOString() }), devices.revoke(first.id)]).toEqual([true, true]);
    expect<object | null>(pcFile(dir).binding).toEqual({ account: ACCOUNT, bind_id: bindId, listing_due: expect.any(String) });

    devices.clearAccountBinding("unlisted", "account");
    expect(devices.account()).toBeNull();
    expect(pcFile(dir)).toMatchObject({ binding: null, clears: [{ bind_id: bindId, reason: "unlisted", by: "account" }] });
    await linked(devices, "acct_2");
    expect(pcFile(dir).binding?.account).toBe("acct_2");
    expect(pcFile(dir).binding?.bind_id).not.toBe(bindId);
    devices.revokeAll();
    expect([pcFile(dir).clears.map(c => c.reason), store(dir).account()]).toEqual([["unlisted", "revoke_all"], null]);

    const f = relayFixture(false, { accountOpensAll: true });
    fixtures.push(f);
    const served = f.app.context.services.devices;
    await linked(served);
    expect(served.account()).toBe(ACCOUNT);
    await f.app.context.services.relay.resetIdentity();
    expect([served.account(), pcFile(f.stateDir).clears.at(-1)?.reason]).toEqual([null, "identity_reset"]);
  });

  test("T30: removing the last member leaves the PC bound", async () => {
    const { dir, devices, first: only } = await linkedPc();
    expect(devices.removeAccountKey(only.key, ACCOUNT, { id: newRecordId(), issuedAt: new Date().toISOString() })).toBe(true);
    expect([devices.list(null).filter(d => d.account !== undefined).length, devices.account(), store(dir).account()]).toEqual([0, ACCOUNT, ACCOUNT]);
  });

  test("T50: legacy migration is once only and conflicting accounts fail closed", () => {
    const dir = stateDir();
    const rows = [memberRow(ACCOUNT), memberRow(ACCOUNT), { ...memberRow(ACCOUNT), account: undefined }];
    writeFileSync(join(dir, "devices.json"), JSON.stringify({ gate_closed_at: rows[0]!.created_at, devices: rows }), { mode: 0o600 });
    expect(store(dir).account()).toBe(ACCOUNT);
    const migrated = pcFile(dir);
    expect(migrated).toMatchObject({ v: 1, binding: { account: ACCOUNT }, clears: [], first: null, others_ever: true, next_admit: 1 });
    expect([store(dir).account(), pcFile(dir).binding?.bind_id]).toEqual([ACCOUNT, migrated.binding!.bind_id]);

    const fresh = stateDir();
    expect(store(fresh).account()).toBeNull();
    expect(pcFile(fresh)).toMatchObject({ binding: null, clears: [], first: null, others_ever: false });

    const split = stateDir();
    const two = [memberRow(ACCOUNT), memberRow("acct_2")];
    writeFileSync(join(split, "devices.json"), JSON.stringify({ gate_closed_at: two[0]!.created_at, devices: two }), { mode: 0o600 });
    const closed = store(split);
    expect(closed.accountError).not.toBeNull();
    expect([closed.pair(closed.startPairing().code, "New", "drive"), existsSync(pcPath(split))]).toEqual([null, false]);
  });
});

describe("the binding's file, shared by the Ovis servers of one folder", () => {
  test("a server that read the file before another server changed it learns of a clear when it looks again", async () => {
    const { dir, pc: stale } = await linkedPc();
    const held = stale.binding()!, disk = pcFile(dir);
    let told = 0;
    stale.onBindingChange(() => { told++; });
    writeRaw(dir, JSON.stringify({ ...disk, v: 1, gen: disk.gen + 2, binding: null, clears: [...disk.clears, { bind_id: held.bind_id, reason: "revoke_all", by: "pc" }] }));
    stale.refresh();
    expect([stale.binding(), told]).toEqual([null, 1]);
    stale.refresh();
    expect(told).toBe(1);
    writeRaw(dir, "{");
    stale.refresh();
    expect(stale.binding()).toBeNull();
  });

  test("the other folder learns a clear it does not hold, written onto what its file holds at that moment", async () => {
    const [{ dir, devices, pc: firstPc }, { dir: sibling, pc: otherPc }] = [await linkedPc(), await linkedPc()];
    const [first, other] = [firstPc.binding()!, otherPc.binding()!];
    expect(devices.clearAccountBinding("revoke_all", "pc")).toBe(true);
    const mine = openPc(dir), real = bindingFs.openSync;
    let raced = false;
    withSpy(bindingFs, "openSync", ((...args: Parameters<typeof real>) => {
      if (!raced && String(args[0]) === `${pcPath(sibling)}.lock`) {
        raced = true;
        patchPc(sibling, d => ({ ...d, binding: { ...d.binding!, listing_id: "2".repeat(32) } }));
      }
      return real(...args);
    }) as typeof real, () => mine.takeSibling(sibling));
    expect(raced).toBe(true);
    const after = pcFile(sibling);
    expect(after.clears.map(c => c.bind_id)).toContain(first.bind_id);
    expect(after.binding).toMatchObject({ bind_id: other.bind_id, listing_id: "2".repeat(32) });
  });

  test("a file that is there and cannot be read under the lock aborts the write: what another server wrote is not written over", async () => {
    const { dir, pc: stale } = await linkedPc();
    patchPc(dir, d => ({ ...d, gen: d.gen + 1, binding: { ...d.binding!, listing_id: "3".repeat(32) } }));
    const theirs = readRaw(dir);
    withSpy(bindingFs, "readFileSync", (() => { throw Object.assign(new Error("i/o error"), { code: "EIO" }); }) as typeof bindingFs.readFileSync, () => expect(() => admitOne(stale)).toThrow());
    expect(readRaw(dir)).toBe(theirs);
    writeRaw(dir, "{");
    expect(() => admitOne(stale)).toThrow();
    expect(readRaw(dir)).toBe("{");
    writeRaw(dir, theirs);
    admitOne(stale);
    expect(openPc(dir).binding()).toMatchObject({ listing_id: "3".repeat(32) });
  });

  test("a lock that cannot be made ends the write with an error: nothing is written without the lock", async () => {
    const { dir, pc } = await linkedPc();
    const before = readRaw(dir);
    withSpy(bindingFs, "openSync", (() => { throw Object.assign(new Error("no access"), { code: "EACCES" }); }) as typeof bindingFs.openSync, () => expect(() => admitOne(pc)).toThrow("cannot be locked"));
    expect(readRaw(dir)).toBe(before);
  });

  test("looking at the file again costs no read while it has not changed, and tells nobody of a change that is not the binding", async () => {
    const { dir, pc: mine } = await linkedPc();
    let told = 0;
    mine.onBindingChange(() => { told++; });
    const reads = spyOn(bindingFs, "readFileSync");
    try {
      mine.refresh();
      mine.refresh();
      expect(reads).toHaveBeenCalledTimes(0);
      patchPc(dir, d => ({ ...d, binding: { ...d.binding!, listing_id: "1".repeat(32) } }));
      reads.mockClear();
      mine.refresh();
      expect(reads).toHaveBeenCalledTimes(1);
      expect(mine.binding()).toMatchObject({ listing_id: "1".repeat(32) });
      expect(told).toBe(0);
      mine.refresh();
      expect(reads).toHaveBeenCalledTimes(1);
    } finally { reads.mockRestore(); }
  });

  test("a stale lock that cannot be deleted ends the write with an error after its wait, and hangs nothing", async () => {
    const { dir, pc } = await linkedPc();
    const lock = staleLock(dir);
    const began = performance.now();
    withSpy(bindingFs, "unlinkSync", (() => { throw Object.assign(new Error("read-only"), { code: "EROFS" }); }) as typeof bindingFs.unlinkSync, () => expect(() => admitOne(pc)).toThrow("another Ovis"));
    expect(performance.now() - began).toBeLessThan(5_000);
    rmSync(lock);
    expect(admitOne(pc).admit_no).toBeGreaterThan(0);
  });

  test("two writers of the binding's file take turns: one that finds the other at it waits, and a lock nobody holds any more is taken over", async () => {
    const { dir, pc } = await linkedPc();
    const lock = staleLock(dir);
    const first = admitOne(pc);
    expect(existsSync(lock)).toBe(false);
    writeFileSync(lock, "");
    expect(() => admitOne(pc)).toThrow();
    rmSync(lock);
    expect(admitOne(pc).admit_no).toBe(first.admit_no + 1);
  });

  test("a file an Ovis that followed its account's signed list wrote (v 2) is not trusted: the PC fails closed, and so does the folder beside it", async () => {
    const [{ dir }, sibling] = [await linkedPc(), stateDir()];
    expect(signedListOnDisk(dir)).toBe(false);
    patchPc(dir, d => ({ ...d, v: 2, gen: d.gen + 1, binding: { ...d.binding!, list: "ab".repeat(32) } }));
    expect([signedListOnDisk(dir), store(dir).failsClosed]).toEqual([true, true]);
    expect(openPc(dir).strict).toContain("signed list");
    const other = openPc(sibling);
    other.takeSibling(dir);
    expect(other.strict).toContain("cannot be trusted");
  });

  test("a stale lock another server took over first is not removed again: only the lock seen stale goes", async () => {
    const dir = stateDir(), path = pcPath(dir), lock = `${path}.lock`;
    const ended = Bun.spawn([process.execPath, "-e", ""], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    await ended.exited;
    writeFileSync(lock, String(ended.pid));
    const alive = String(process.ppid), read = bindingFs.readFileSync;
    let replaced = false;
    withSpy(bindingFs, "readFileSync", ((...args: Parameters<typeof read>) => {
      const text = read(...args);
      if (!replaced && String(args[0]) === lock) { replaced = true; rmSync(lock); writeFileSync(lock, alive); }
      return text;
    }) as typeof read, () => expect(() => withFileLock(path, () => "entered")).toThrow("another Ovis"));
    expect([replaced, readFileSync(lock, "utf8")]).toEqual([true, alive]);
  });
});
