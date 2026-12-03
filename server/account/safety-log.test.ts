import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { newRecordId, signSafetyRecord, type SafetyRecord } from "../../shared/account-records.ts";
import { DeviceStore, type StoredDevice } from "../devices.ts";
import { relayFixture } from "../relay/test-helpers.ts";
import { tempTracker, withEnv } from "../server-test-helpers.ts";
import { mergeRegistries } from "../state-merge.ts";
import { legacyOrigin } from "./admission-order.ts";
import { phone, type Phone } from "./pairing.test-helpers.ts";
import { RemovalEvidence } from "./removal-evidence.ts";
import { DEVICE_JOURNAL_FILE, pcRecordId, SAFETY_LOG_FILE, SafetyLog, type BlockAsOf } from "./safety-log.ts";

const fixtures: ReturnType<typeof relayFixture>[] = [];
const temps = tempTracker("ovis-safety-log-");
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); temps.cleanup(); });

const ACCOUNT = "acct_1";
const AT = "2026-11-20T10:00:00.000Z";
const ASOF: BlockAsOf = { signer_no: 1, target_no: 3, after: 3, joined: 7, signer_removed: false };

const stateDir = () => temps.make();
const writeJson = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
const key = async () => (await phone()).spki;

function openFixture(options: Parameters<typeof relayFixture>[1] = {}) {
  const f = relayFixture(false, options);
  fixtures.push(f);
  return f;
}

/** A block a device signed: its id is the SHA-256 of its signed bytes, which the record whole gives again. */
const signedBlock = (target: string, by: Phone): Promise<SafetyRecord> =>
  signSafetyRecord({ v: 1, kind: "block", account: ACCOUNT, target, target_no: 3, signer: by.spki, signer_no: 1, signed_at: AT, nonce: newRecordId() }, by.keys.privateKey);
const signedLift = (block: string, by: Phone): Promise<SafetyRecord> =>
  signSafetyRecord({ v: 1, kind: "lift", account: ACCOUNT, target: block, signer: by.spki, signer_no: 1, signed_at: AT }, by.keys.privateKey);
const pcRecord = (kind: "lock" | "unlock" | "lift", target: string | null, forget = false): SafetyRecord =>
  ({ v: 1, id: pcRecordId(), kind, account: ACCOUNT, target, signer: "pc", signed_at: AT, signature: "", ...(kind === "lift" ? { forget } : {}) }) as SafetyRecord;
const serviceFreeze = (blockId: string, target: string): SafetyRecord =>
  ({ v: 1, id: `f:${blockId}`, kind: "freeze", account: ACCOUNT, target, after: 3, signer: "service", signed_at: AT, signature: "" });

const ids = (entries: readonly { record: { id: string } }[]) => entries.map((e) => e.record.id).sort();
const replayed = (state: ReturnType<SafetyLog["state"]>) => ({
  locked: state.locked, locks: ids(state.locks), blocks: ids(state.blocks), freezes: ids(state.freezes), markers: ids(state.markers),
});

function journalledDir(logRaw?: string | object): string {
  const dir = stateDir();
  writeJson(join(dir, DEVICE_JOURNAL_FILE), { v: 1, entries: [] });
  if (logRaw !== undefined) writeFileSync(join(dir, SAFETY_LOG_FILE), typeof logRaw === "string" ? logRaw : JSON.stringify(logRaw), { mode: 0o600 });
  return dir;
}

describe("the PC safety log (account-log.json)", () => {
  test.each(["older-own", "newer-own", "quarantined", "imported", "sibling-time"] as const)(
    "a keyless cookie under a legacy cutoff needs an older, trusted own timestamp: %s", async history => {
      const dir = stateDir();
      const cutoff = Date.parse(AT);
      const [older, newer] = [new Date(cutoff - 1000).toISOString(), new Date(cutoff + 1000).toISOString()];
      const created = history === "newer-own" || history === "sibling-time" ? newer : older;
      const token = newRecordId();
      const row: StoredDevice = { id: "12".repeat(8), label: "Browser", role: "drive",
        token_hash: createHash("sha256").update(token).digest("hex"), last_seen_at: null, created_at: created,
        origin: legacyOrigin(created), ...(history === "imported" ? { imported: true } : {}),
        ...(history === "quarantined" ? { untrusted_created_at: created } : {}) };
      const registry = { gate_closed_at: older, devices: [row] };
      const { origin: _origin, ...twin } = row;
      const merged = history === "sibling-time" ? mergeRegistries(registry, {
        gate_closed_at: older, devices: [{ ...twin, created_at: older }],
      }, { own: null, other: null }, undefined, { dropConflictingKeys: true }) : registry;
      writeJson(join(dir, "devices.json"), { gate_closed_at: older, devices: merged.devices });
      const safety = SafetyLog.open(dir);
      const devices = new DeviceStore(dir, null, null, { safety, removals: RemovalEvidence.open(dir, safety) });
      expect(devices.match(token)?.id).toBe(row.id);
      const block = await signedBlock(await key(), await phone());
      expect(safety.append({ got: "snapshot", record: block, asof: { signer_no: 0, target_no: 0, after: 0,
        joined: 0, legacy_created_at: cutoff, signer_removed: false } }).outcome).toBe("applied");
      expect(devices.match(token)?.id ?? null).toBe(history === "older-own" ? row.id : null);
    },
  );

  test("P24: append preserves signed bytes, IDs and increasing local numbers", async () => {
    const dir = stateDir();
    const [by, target] = [await phone(), await key()];
    const log = SafetyLog.open(dir);
    expect(log.strict).toBeNull();
    const block = await signedBlock(target, by);
    expect(log.append({ record: block, got: "handed", asof: ASOF })).toEqual({ outcome: "applied", id: block.id, n: 1 });
    const lock = pcRecord("lock", null);
    expect(log.append({ record: lock, got: "pc" })).toEqual({ outcome: "applied", id: lock.id, n: 2 });
    // the same record again is the same receipt, read from the log, and appends nothing
    expect(log.append({ record: block, got: "mailbox", asof: ASOF })).toEqual({ outcome: "applied", id: block.id, n: 1 });
    expect(log.receipt(block.id)).toEqual({ outcome: "applied", id: block.id, n: 1 });

    // what a restart reads is what was appended: the signed record whole, ids and numbers kept, the next number never used
    const again = SafetyLog.open(dir);
    expect(again.strict).toBeNull();
    const entries = again.entries();
    expect(entries.map((e) => e.n)).toEqual([1, 2]);
    expect(entries[0]).toMatchObject({ record: block, got: "handed", asof: ASOF });
    expect(entries[1]!.record).toEqual(lock);
    const unlock = pcRecord("unlock", lock.id);
    expect(again.append({ record: unlock, got: "pc" })).toEqual({ outcome: "applied", id: unlock.id, n: 3 });
    const file = JSON.parse(readFileSync(join(dir, SAFETY_LOG_FILE), "utf8")) as { v: number; next: number; base: unknown[]; entries: unknown[]; waiting: unknown[] };
    expect(file).toMatchObject({ v: 1, next: 4, base: [], waiting: [] });
    expect(file.entries).toHaveLength(3);

    // a signed record whose id is not the hash of its signed bytes, and a second record under a known id, are refused and change nothing
    const forged = await signedBlock(target, by);
    expect(again.append({ record: { ...forged, id: createHash("sha256").update("other").digest("hex") }, got: "handed", asof: ASOF }).outcome).toBe("refused");
    expect(again.append({ record: { ...lock, signed_at: "2026-11-21T10:00:00.000Z" }, got: "pc" })).toEqual({ outcome: "refused", id: lock.id, code: "conflict" });
    expect(again.entries()).toHaveLength(3);
    expect(again.strict).toBeNull();
  });

  test("T41: replay derives block, freeze, lock and record-specific endings before serving", async () => {
    const dir = stateDir();
    const by = await phone();
    const [a, b, c, frozen] = [await key(), await key(), await key(), await key()];
    const log = SafetyLog.open(dir);
    const [blockA, blockB, blockC] = [await signedBlock(a, by), await signedBlock(b, by), await signedBlock(c, by)];
    for (const block of [blockA, blockB, blockC]) log.append({ record: block, got: "mailbox", asof: ASOF });
    const freeze = serviceFreeze(createHash("sha256").update("a block this log does not hold").digest("hex"), frozen);
    log.append({ record: freeze, got: "snapshot" });
    const [lock1, lock2] = [pcRecord("lock", null), pcRecord("lock", null)];
    for (const r of [lock1, lock2, pcRecord("unlock", lock1.id), pcRecord("unlock", blockC.id)]) log.append({ record: r, got: "pc" });
    // a lift ends the block it names and that block's freeze; its marker stands
    log.append({ record: await signedLift(blockA.id, by), got: "snapshot", cause: "snapshot" });
    // a forgetting lift ends block B and its marker; a lift naming a lock ends nothing
    log.append({ record: pcRecord("lift", blockB.id, true), got: "pc", cause: "screen" });
    log.append({ record: pcRecord("lift", lock2.id), got: "pc", cause: "screen" });

    const expected = { locked: true, locks: [lock2.id], blocks: [blockC.id], freezes: [blockC.id, freeze.id].sort(), markers: [blockA.id, blockC.id].sort() };
    expect(replayed(log.state())).toEqual(expected);
    expect(replayed(SafetyLog.open(dir).state())).toEqual(expected);

    // a lift of a service freeze's block ends that freeze (by `f:` and the block's id)
    log.append({ record: pcRecord("lift", freeze.id.slice(2)), got: "pc", cause: "screen" });
    log.append({ record: pcRecord("unlock", lock2.id), got: "pc" });
    const after = { ...expected, locked: false, locks: [], freezes: [blockC.id] };
    expect(replayed(SafetyLog.open(dir).state())).toEqual(after);

    // T73: startup cannot lift a block just because its signer has no row here.
    const served = openFixture({ stateDir: dir, accountOpensAll: true }).app.context.services.safetyLog;
    expect(served).not.toBeNull();
    expect(replayed(served!.state())).toEqual(after);
  });

  test("T73: lifting a standalone service freeze notifies its target after the lift is durable", async () => {
    const dir = stateDir();
    const log = SafetyLog.open(dir);
    const target = await key();
    const blockId = createHash("sha256").update("standalone freeze").digest("hex");
    expect(log.append({ record: serviceFreeze(blockId, target), got: "snapshot" }).outcome).toBe("applied");
    const lift = pcRecord("lift", blockId);
    const heard: unknown[] = [];
    log.onLifted((k, cause) => heard.push([k, cause, SafetyLog.open(dir).receipt(lift.id)?.outcome]));
    expect(log.append({ record: lift, got: "pc", cause: "screen" }).outcome).toBe("applied");
    expect(log.state().freezes).toEqual([]);
    expect(heard).toEqual([[target, "screen", "applied"]]);
  });

  test("T28: missing or invalid log fails closed once journal exists", async () => {
    // no journal and no log: a PC that never kept one starts with an empty log
    const fresh = stateDir();
    expect(SafetyLog.open(fresh).strict).toBeNull();
    expect(existsSync(join(fresh, SAFETY_LOG_FILE))).toBe(false);

    expect(SafetyLog.open(journalledDir()).strict).toContain(SAFETY_LOG_FILE);
    const block = await signedBlock(await key(), await phone());
    const entry = { n: 1, got: "handed", record: block, asof: ASOF };
    const lock = pcRecord("lock", null);
    const garbled = journalledDir("{not json");
    for (const bad of [
      garbled,
      journalledDir({ v: 1, next: 3, base: [], waiting: [], entries: [{ n: 1, got: "pc", record: lock }, { n: 2, got: "pc", record: { ...lock, signed_at: "2026-11-21T10:00:00.000Z" } }] }),
      journalledDir({ v: 1, next: 2, base: [], waiting: [], entries: [{ ...entry, record: { ...block, target: await key() } }] }),
      journalledDir({ v: 1, next: 1, base: [], waiting: [], entries: [entry] }),
    ]) expect(SafetyLog.open(bad).strict).not.toBeNull();

    // a strict log appends nothing, so the file it could not read is never written over
    const before = readFileSync(join(garbled, SAFETY_LOG_FILE), "utf8");
    expect(SafetyLog.open(garbled).append({ record: pcRecord("lock", null), got: "pc" })).toMatchObject({ outcome: "refused", code: "log_unavailable" });
    expect(readFileSync(join(garbled, SAFETY_LOG_FILE), "utf8")).toBe(before);

    // fails closed: a device this PC paired signs in no more, and account records are refused, until the log is put right
    const dir = journalledDir("[]");
    const pairing = new DeviceStore(dir);
    const { token } = pairing.pair(pairing.startPairing().code, "Phone", "drive")!;
    expect(pairing.match(token)).not.toBeNull();
    const closed = new DeviceStore(dir, null, null, { safety: SafetyLog.open(dir) });
    expect(closed.match(token)).toBeNull();
    expect(closed.accountError).not.toBeNull();
    expect(closed.gated).toBe(true);
    expect(closed.pair(closed.startPairing().code, "Other", "drive")).toBeNull();

    // the same through the server's own start
    const fixture = openFixture({ stateDir: dir, accountOpensAll: true });
    expect(fixture.app.context.services.safetyLog?.strict).not.toBeNull();
    expect(fixture.app.context.services.devices.match(token)).toBeNull();
  });

  test("P24: no route appends to the log; only this PC's own code does", async () => {
    const fixture = openFixture({ accountOpensAll: true });
    const block = await signedBlock(await key(), await phone());
    const lock = pcRecord("lock", null);
    const headers = { "content-type": "application/json", "x-herdr-machine": "1" };
    for (const [path, body] of [
      ["/api/account/records", { records: [block, lock] }],
      ["/api/account/enroll", { account: ACCOUNT, records: [block, lock] }],
      ["/api/account/link", { record: block }],
      ["/api/account/introduce", { record: block }],
    ] as const) {
      await (await fetch(`http://127.0.0.1:${fixture.app.port}${path}`, { method: "POST", headers, body: JSON.stringify(body) })).text();
    }
    expect(existsSync(join(fixture.stateDir, SAFETY_LOG_FILE))).toBe(false);
    expect(fixture.app.context.services.safetyLog!.entries()).toHaveLength(0);
  });

  test("P24: only an explicit opt-out leaves the existing PC path and files untouched", () => {
    withEnv({ OVIS_ACCOUNT_OPENS_ALL: "0" }, () => {
      // a log that would fail closed, beside a journal: with the flag off nobody reads it, and nothing is written
      const dir = journalledDir("{not json");
      const pairing = new DeviceStore(dir);
      const { token } = pairing.pair(pairing.startPairing().code, "Phone", "drive")!;
      expect(pairing.match(token)).not.toBeNull();
      const fixture = openFixture({ stateDir: dir, accountOpensAll: undefined });
      expect(fixture.app.context.services.safetyLog).toBeNull();
      expect(fixture.app.context.services.devices.match(token)).not.toBeNull();
      expect(fixture.app.context.services.devices.accountError).toBeNull();
      expect(readFileSync(join(dir, SAFETY_LOG_FILE), "utf8")).toBe("{not json");

      const empty = openFixture({ accountOpensAll: undefined });
      expect(empty.app.context.services.safetyLog).toBeNull();
      expect(existsSync(join(empty.stateDir, SAFETY_LOG_FILE))).toBe(false);

      // Any value other than "0" leaves Step 2 on.
      withEnv({ OVIS_ACCOUNT_OPENS_ALL: "true" }, () => {
        expect(openFixture({ accountOpensAll: undefined }).app.context.services.safetyLog).toBeInstanceOf(SafetyLog);
      });
    });
  });
});
