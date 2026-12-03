import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { newRecordId, signSafetyRecord, type SafetyRecord } from "../../shared/account-records.ts";
import { tempTracker } from "../../shared/fs-test-helpers.ts";
import { relayFixture } from "../relay/test-helpers.ts";
import { phone, type Phone } from "./pairing.test-helpers.ts";
import { mergeSafetyLogs, pcRecordId, SAFETY_LOG_FILE, SafetyLog, type BlockAsOf } from "./safety-log.ts";

const temps = tempTracker("ovis-safety-merge-");
const fixtures: ReturnType<typeof relayFixture>[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.app.stop();
  temps.cleanup();
});

const stateDir = () => temps.make();
const ACCOUNT = "acct_1";
const AT = "2026-11-20T10:00:00.000Z";
const asof = (after: number): BlockAsOf => ({ signer_no: 1, target_no: after, after, joined: null, signer_removed: false });
const logPath = (dir: string) => join(dir, SAFETY_LOG_FILE);
const logText = (dir: string) => readFileSync(logPath(dir), "utf8");
const writeLog = (dir: string, doc: unknown) => writeFileSync(logPath(dir), JSON.stringify(doc), { mode: 0o600 });

const block = async (by?: Phone): Promise<SafetyRecord> => {
  const s = by ?? await phone();
  return signSafetyRecord({ v: 1, kind: "block", account: ACCOUNT, target: (await phone()).spki, target_no: 3, signer: s.spki, signer_no: 1, signed_at: AT, nonce: newRecordId() }, s.keys.privateKey);
};
const freezeFor = (b: SafetyRecord): SafetyRecord =>
  ({ v: 1, id: `f:${b.id}`, kind: "freeze", account: ACCOUNT, target: (b as { target: string }).target, after: 3, signer: "service", signed_at: AT, signature: "" });
const pc = (kind: "lock" | "unlock" | "lift", target: string | null, forget = false): SafetyRecord =>
  ({ v: 1, id: pcRecordId(), kind, account: ACCOUNT, target, signer: "pc", signed_at: AT, signature: "", ...(kind === "lift" ? { forget } : {}) }) as SafetyRecord;
const inForce = (log: SafetyLog) => {
  const s = log.state();
  return { locked: s.locked, blocks: s.blocks.map(e => e.record.id).sort(), markers: s.markers.map(e => e.record.id).sort() };
};
const numbers = (log: SafetyLog) => Object.fromEntries(log.entries().map(e => [e.record.id, { n: e.n, got: e.got }]));

function expectMergeConflict(own: string, other: string) {
  const [ownBefore, otherBefore] = [logText(own), logText(other)];
  const problem = mergeSafetyLogs(own, other);
  expect([problem !== null, logText(own), logText(other)]).toEqual([true, ownBefore, otherBefore]);
  return problem;
}

describe("merging and folding the PC safety log", () => {
  test("T48: both directories retain endings and local numbering despite different receipt metadata", async () => {
    const [own, other] = [stateDir(), stateDir()], by = await phone(), [x, y] = [await block(by), await block(by)], lock = pc("lock", null), liftX = pc("lift", x.id);
    const mine = SafetyLog.open(own), theirs = SafetyLog.open(other);
    mine.append({ record: x, got: "handed", asof: asof(3) });
    mine.append({ record: lock, got: "pc" });
    theirs.append({ record: lock, got: "merge" });
    theirs.append({ record: liftX, got: "pc", cause: "screen" });
    theirs.append({ record: y, got: "mailbox", asof: asof(5) });

    expect(mergeSafetyLogs(own, other)).toBeNull();
    const [a, b] = [SafetyLog.open(own), SafetyLog.open(other)];
    expect([a.strict, b.strict]).toEqual([null, null]);
    expect(numbers(a)).toEqual({ [x.id]: { n: 1, got: "handed" }, [lock.id]: { n: 2, got: "pc" }, [liftX.id]: { n: 3, got: "merge" }, [y.id]: { n: 4, got: "merge" } });
    expect(numbers(b)).toEqual({ [lock.id]: { n: 1, got: "merge" }, [liftX.id]: { n: 2, got: "pc" }, [y.id]: { n: 3, got: "mailbox" }, [x.id]: { n: 4, got: "merge" } });
    expect([a.entries().find(e => e.record.id === y.id)?.asof, b.entries().find(e => e.record.id === x.id)!.record]).toEqual([asof(5), x]);
    const expected = { locked: true, blocks: [y.id], markers: [x.id, y.id].sort() };
    expect([inForce(a), inForce(b)]).toEqual([expected, expected]);
    const before = logText(own);
    expect([mergeSafetyLogs(own, other), logText(own)]).toEqual([null, before]);

    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const blocked = stateDir();
      rmSync(blocked, { recursive: true });
      mkdirSync(blocked, { mode: 0o500 });
      expect(mergeSafetyLogs(blocked, own)).toContain(blocked);
    }

    const empty = stateDir();
    expect([mergeSafetyLogs(empty, own), inForce(SafetyLog.open(empty))]).toEqual([null, expected]);
  });

  test("T48: conflicting signed records of the same ID fail closed", async () => {
    const [own, other] = [stateDir(), stateDir()], lock = pc("lock", null);
    SafetyLog.open(own).append({ record: lock, got: "pc" });
    expect(SafetyLog.open(other).append({ record: { ...lock, signed_at: "2026-11-21T10:00:00.000Z" }, got: "pc" }).outcome).toBe("applied");
    expect(SafetyLog.open(own, expectMergeConflict(own, other)).strict).not.toBeNull();

    const x = await block(), [sibling, active] = [stateDir(), stateDir()];
    writeLog(sibling, { v: 1, next: 2, base: [], waiting: [], entries: [{ n: 1, got: "handed", record: { ...x, target: (await phone()).spki }, asof: asof(3) }] });
    SafetyLog.open(active).append({ record: x, got: "handed", asof: asof(3) });
    expect(mergeSafetyLogs(active, sibling)).not.toBeNull();
    const fixture = relayFixture(false, { stateDir: active, siblingStateDir: sibling, accountOpensAll: true });
    fixtures.push(fixture);
    expect([fixture.app.context.services.safetyLog?.strict !== null, fixture.app.context.services.devices.accountError !== null]).toEqual([true, true]);
  });

  test("P24: folding keeps evidence needed by a live marker and never forgets an ID", async () => {
    const dir = stateDir(), by = await phone(), log = SafetyLog.open(dir), [x, y] = [await block(by), await block(by)], lock = pc("lock", null);
    for (const b of [x, y]) log.append({ record: b, got: "handed", asof: asof(3) });
    log.append({ record: lock, got: "pc" });
    expect(log.fold()).toBe(0);
    for (const r of [pc("unlock", lock.id), pc("lift", x.id), pc("lift", x.id, true), pc("lift", y.id)]) log.append({ record: r, got: "pc", ...(r.kind === "lift" ? { cause: "screen" as const } : {}) });
    expect(log.fold()).toBeGreaterThan(0);
    const reopened = SafetyLog.open(dir), kept = reopened.entries().map(e => e.record.id);
    expect([kept.includes(y.id), reopened.entries().find(e => e.record.id === y.id)?.record, inForce(reopened).markers]).toEqual([true, y, [y.id]]);
    expect([kept.includes(x.id), kept.includes(lock.id)]).toEqual([false, false]);
    const base = (JSON.parse(logText(dir)) as { base: { id: string; kind: string }[] }).base;
    expect(base.find(l => l.id === x.id)).toMatchObject({ kind: "block", account: ACCOUNT });
    expect(base.find(l => l.id === lock.id)).toBeDefined();
    expect(reopened.append({ record: x, got: "handed", asof: asof(3) })).toEqual({ outcome: "already_applied", id: x.id });
    const sibling = stateDir();
    SafetyLog.open(sibling).append({ record: x, got: "mailbox", asof: asof(3) });
    expect([mergeSafetyLogs(dir, sibling), inForce(SafetyLog.open(dir)), inForce(SafetyLog.open(sibling)).blocks, existsSync(logPath(sibling))])
      .toEqual([null, { locked: false, blocks: [], markers: [y.id] }, [], true]);
  });

  test("T51: repeat yields applied with its local number until fold, then already_applied", async () => {
    const log = SafetyLog.open(stateDir()), x = await block();
    expect(log.append({ record: x, got: "handed", asof: asof(3) })).toEqual({ outcome: "applied", id: x.id, n: 1 });
    log.append({ record: pc("lift", x.id), got: "pc", cause: "screen" });
    expect([log.fold(), log.append({ record: x, got: "mailbox", asof: asof(3) })]).toEqual([0, { outcome: "applied", id: x.id, n: 1 }]);
    log.append({ record: pc("lift", x.id, true), got: "pc", cause: "screen" });
    expect(log.fold()).toBeGreaterThan(0);
    expect([log.receipt(x.id), log.append({ record: x, got: "mailbox", asof: asof(3) })]).toEqual([{ outcome: "already_applied", id: x.id }, { outcome: "already_applied", id: x.id }]);
  });

  test("P24: folding a service freeze keeps the lift its block still needs", async () => {
    const dir = stateDir(), log = SafetyLog.open(dir), x = await block();
    log.append({ record: x, got: "handed", asof: asof(3) });
    log.append({ record: freezeFor(x), got: "snapshot" });
    log.append({ record: pc("lift", x.id), got: "pc", cause: "screen" });
    expect(log.state().blocks).toHaveLength(0);
    log.fold();
    const reopened = SafetyLog.open(dir);
    expect([reopened.state().blocks.length, reopened.state().freezes.length]).toEqual([0, 0]);
  });

  test.each(["folded vs whole", "folded in both"] as const)("T48: one id %s under different accounts fails closed and writes neither", async kind => {
    const [own, other] = [stateDir(), stateDir()], k = (await phone()).spki;
    if (kind === "folded vs whole") {
      const forget = (account: string) => ({ v: 1, id: "c".repeat(32), kind: "forget", account, target: k, signer: "pc", signed_at: AT, signature: "" }) as SafetyRecord;
      SafetyLog.open(own).append({ record: forget(ACCOUNT), got: "pc" });
      SafetyLog.open(own).fold();
      SafetyLog.open(other).append({ record: forget("acct_9"), got: "pc" });
    } else {
      const line = (account: string) => ({ id: "e".repeat(32), kind: "forget", account, target: k, ended_by: [] });
      writeLog(own, { v: 1, next: 2, base: [line(ACCOUNT)], entries: [], waiting: [] });
      writeLog(other, { v: 1, next: 2, base: [line("acct_2")], entries: [], waiting: [] });
    }
    expectMergeConflict(own, other);
  });

  test("P24: one block noted with two freeze lines keeps the stricter one in both folders", async () => {
    const [own, other] = [stateDir(), stateDir()], x = await block();
    SafetyLog.open(own).append({ record: x, got: "handed", asof: asof(7) });
    SafetyLog.open(other).append({ record: x, got: "mailbox", asof: asof(4) });
    expect(mergeSafetyLogs(own, other)).toBeNull();
    for (const dir of [own, other]) expect(SafetyLog.open(dir).entries().find(e => e.record.id === x.id)?.asof?.after).toBe(4);
  });

  test.each(["folded with a service freeze", "already folded into base"] as const)("P24: a lift %s still ends the block a sibling holds whole", async how => {
    const [own, other] = [stateDir(), stateDir()], x = await block();
    if (how === "folded with a service freeze") {
      const mine = SafetyLog.open(own);
      mine.append({ record: freezeFor(x), got: "snapshot" });
      mine.append({ record: pc("lift", x.id), got: "pc", cause: "screen" });
      mine.fold();
    } else writeLog(own, { v: 1, next: 2, base: [{ id: "d".repeat(32), kind: "lift", account: ACCOUNT, target: x.id, ended_by: [] }], entries: [], waiting: [] });
    SafetyLog.open(other).append({ record: x, got: "handed", asof: asof(3) });
    expect(mergeSafetyLogs(own, other)).toBeNull();
    for (const dir of [own, other]) expect([SafetyLog.open(dir).state().blocks, SafetyLog.open(dir).state().freezes]).toEqual([[], []]);
  });

  test("P21: a merge keeps each folder's own joined, the lower freeze line, and the signer not removed if either saw it so", async () => {
    const [own, other] = [stateDir(), stateDir()], x = await block();
    SafetyLog.open(own).append({ record: x, got: "handed", asof: { ...asof(7), joined: 8, signer_removed: true } });
    SafetyLog.open(other).append({ record: x, got: "mailbox", asof: { ...asof(4), joined: 2, signer_removed: false } });
    expect(mergeSafetyLogs(own, other)).toBeNull();
    const notes = [own, other].map(dir => SafetyLog.open(dir).entries().find(e => e.record.id === x.id)?.asof);
    expect([notes.map(n => n?.joined), notes.map(n => n?.after), notes.map(n => n?.signer_removed)]).toEqual([[8, 2], [4, 4], [false, false]]);
  });

  test("P24: a block only the other folder holds is copied with the note that folder took", async () => {
    const [own, other] = [stateDir(), stateDir()], x = await block(), note = { ...asof(5), joined: 9, signer_removed: true };
    SafetyLog.open(other).append({ record: x, got: "mailbox", asof: note });
    expect([mergeSafetyLogs(own, other), SafetyLog.open(own).entries().find(e => e.record.id === x.id)?.asof]).toEqual([null, note]);
  });
});
