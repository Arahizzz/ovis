import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SafetyRecord } from "../../shared/account-records.ts";
import { tempTracker } from "../../shared/fs-test-helpers.ts";
import { DeviceStore, PairingRateLimitedError } from "../devices.ts";
import { relayFixture, TestClock } from "../relay/test-helpers.ts";
import { DeviceJournal } from "./device-journal.ts";
import { phone } from "./pairing.test-helpers.ts";
import { PcAccountState } from "./pc-binding.ts";
import { RemovalEvidence } from "./removal-evidence.ts";
import { SafetyLog } from "./safety-log.ts";

const dirs = tempTracker("ovis-redeem-");
afterEach(() => dirs.cleanup());

const dir = () => dirs.make();
const key = async () => (await phone()).spki;
function store(at: string, opensAll = true): DeviceStore {
  if (!opensAll) return new DeviceStore(at);
  const log = SafetyLog.open(at);
  return new DeviceStore(at, null, null, { safety: log, pc: PcAccountState.open(at), removals: RemovalEvidence.open(at, log), journal: DeviceJournal.open(at, () => log.ensureFile()) });
}
const openStore = (opensAll = true) => { const at = dir(); return { at, devices: store(at, opensAll) }; };
function reserve(devices: DeviceStore, code: string, k: string, kind: "code" | "qr" = "code"): string {
  const r = devices.redeemCode(code, kind, k);
  if (!r.ok) throw new Error(`Redemption failed: ${r.reason}`);
  return r.codeId;
}
const startAndReserve = (devices: DeviceStore, k: string) => reserve(devices, devices.startPairing().code, k);
const pairOne = (devices: DeviceStore, k: string, label = "Phone") => devices.pairRelay(devices.startPairing().code, label, k)!;
const admit = (devices: DeviceStore, codeId: string, k: string, opts: { label?: string; source?: "screen" | "recover"; by?: string; unrevokes?: string[] } = {}) =>
  devices.admitConfirmed({ codeId, key: k, label: "Phone", source: "screen", ...opts });
const linkWaiting = (devices: DeviceStore, id: string, k: string, to = k) => devices.linkAccountKey(id, k, to, "acct_1", "", true);
function reserveAccount(devices: DeviceStore, k: string, opts: { source?: "screen" | "recover"; by?: string; unrevokes?: string[] } = {}) {
  const { code, pairing } = devices.startAccountPairing("acct_1");
  const codeId = reserve(devices, code, k, "qr");
  return { code, pairing, codeId, waiting: admit(devices, codeId, k, opts) };
}
const lockRecord = (id = "1".repeat(32), kind: "lock" | "unlock" = "lock", target: string | null = null) =>
  ({ v: 1, id, kind, account: "acct_1", target, signer: "pc", signed_at: new Date().toISOString(), signature: "" }) as SafetyRecord;
async function withSystemTime(fn: () => void | Promise<void>) { try { await fn(); } finally { setSystemTime(); } }

describe("a code redeemed now, its key admitted on the PC's screen later (S2-13 seams, T5, T72)", () => {
  test("T72: a reservation binds one code to one named key and commits only through every guard", async () => {
    const { devices } = openStore();
    const [named, other] = [await key(), await key()];
    const { code } = devices.startPairing();
    expect(devices.redeemCode(code === "000000" ? "000001" : "000000", "code", named)).toMatchObject({ ok: false });
    const codeId = reserve(devices, code, named);
    expect(devices.list(null)).toHaveLength(0);
    expect(devices.redeemCode(code, "code", other)).toMatchObject({ ok: true, codeId });
    expect([admit(devices, codeId, await key(), { label: "Other" }), admit(devices, "f".repeat(32), named)]).toEqual([null, null]);
    const admitted = admit(devices, codeId, named)!;
    expect(devices.list(null).map(r => r.id)).toEqual([admitted.id]);
    expect([admit(devices, codeId, named), admit(devices, codeId, other, { label: "Other" })]).toEqual([null, null]);
    devices.releaseRedemption(codeId, named);
    expect(devices.redeemCode(code, "code", other)).toMatchObject({ ok: false });

    const next = devices.startPairing();
    const nextId = reserve(devices, next.code, other);
    devices.releaseRedemption(nextId, named);
    expect(devices.redeemCode(next.code, "code", named)).toMatchObject({ ok: true });
    for (const k of [named, other, other]) devices.releaseRedemption(nextId, k);
    const third = await key();
    const thirdId = reserve(devices, next.code, third);
    devices.releaseRedemption(nextId, other);
    expect(admit(devices, thirdId, third, { label: "Tablet" })).not.toBeNull();
  });

  test("T72: a released or restarted reservation admits nobody, and a removed key is refused at commit", async () => {
    const { at, devices } = openStore();
    const named = await key();
    const codeId = startAndReserve(devices, named);
    devices.releaseRedemption(codeId, named);
    expect(admit(devices, codeId, named)).toBeNull();

    const second = store(at);
    const id2 = startAndReserve(second, named);
    expect(admit(store(at), id2, named)).toBeNull();
    const removed: string[] = [];
    second.onKeyRemoved(gone => removed.push(gone));
    second.removeAccountKey(named, "acct_1", { id: "a".repeat(32), issuedAt: new Date().toISOString() });
    expect([removed, admit(second, id2, named)]).toEqual([[named], null]);
  });

  test("P22: with the release flag off the seams take no code and pairRelay is today's", async () => {
    const { devices } = openStore(false);
    const named = await key();
    const { code } = devices.startPairing();
    expect(devices.redeemCode(code, "code", named)).toMatchObject({ ok: false });
    expect(devices.pairRelay(code, "Phone", named)).not.toBeNull();
  });

  test("P23: a confirm on this PC's screen lets in its own frozen key only, and never past a lock or a Revoke", async () => {
    const { at, devices } = openStore();
    const { safety, evidence } = devices as unknown as { safety: SafetyLog; evidence: RemovalEvidence };
    const [revoked, frozen, other] = [await key(), await key(), await key()];
    devices.revoke(pairOne(devices, revoked, "Gone").device.id);
    safety.append({ record: { v: 1, id: "f:" + "a".repeat(64), kind: "freeze", account: "acct_1", target: await key(), after: 2, signer: "service", signed_at: new Date().toISOString(), signature: "" }, got: "snapshot" });
    expect(devices.admits(frozen)).toBe(false);

    const codeId = startAndReserve(devices, frozen);
    expect([devices.list(null).some(r => r.label === "Mine"), devices.admits(other, { codeId, key: other, source: "screen" }), devices.admits(frozen, { codeId, key: frozen, source: "screen" })]).toEqual([false, false, false]);
    expect(admit(devices, codeId, frozen, { label: "Mine" })).not.toBeNull();

    const id2 = startAndReserve(devices, revoked);
    expect(admit(devices, id2, revoked, { label: "Back" })).toBeNull();
    expect(admit(devices, id2, revoked, { label: "Back", unrevokes: [evidence.standingRevokes(revoked)[0]!.id] })).not.toBeNull();

    safety.append({ record: lockRecord(), got: "pc" });
    const viaRecover = await key();
    const id4 = startAndReserve(devices, viaRecover);
    expect(admit(devices, id4, viaRecover, { label: "Recovered", source: "recover" })).toBeNull();
    devices.releaseRedemption(id4, viaRecover);

    const onScreen = await key();
    const id3 = startAndReserve(devices, onScreen);
    const admitted = admit(devices, id3, onScreen, { label: "Screen" })!;
    const rows = JSON.parse(readFileSync(join(at, "devices.json"), "utf8")) as { devices: { id: string; origin?: { from: string } }[] };
    expect(rows.devices.find(r => r.id === admitted.id)?.origin?.from).toBe("pc");
    expect([devices.admits(await key(), { codeId: id3, key: onScreen, source: "screen" }), devices.admits(onScreen, { codeId: id3, key: onScreen, source: "screen" })]).toEqual([false, false]);

    const late = await key();
    const id5 = startAndReserve(devices, late);
    rmSync(join(at, "account-log.json"));
    mkdirSync(join(at, "account-log.json"));
    safety.append({ record: lockRecord("2".repeat(32), "unlock", "1".repeat(32)), got: "pc" });
    expect(admit(devices, id5, late, { label: "Late" })).toBeNull();
  });

  test("P13: a screen confirm naming a local Revoke ends it; a relay-started code never does", async () => {
    const { devices } = openStore();
    const { evidence } = devices as unknown as { evidence: RemovalEvidence };
    const gone = await key();
    devices.revoke(pairOne(devices, gone).device.id);
    const remote = devices.startPairing(Date.now(), { remote: true, startedBy: null, memberRequired: false, by: null });
    expect([devices.pairRelay(remote.code, "Again", gone), evidence.standingRevokes(gone).length]).toEqual([null, 1]);
    expect(admit(devices, startAndReserve(devices, gone), gone, { label: "Back", unrevokes: [evidence.standingRevokes(gone)[0]!.id] })).not.toBeNull();
    expect(evidence.standingRevokes(gone)).toEqual([]);
  });

  test("T71: a code takes five reservations at once, a sixth key is refused, and a release frees its place", async () => {
    const { devices } = openStore();
    const { code } = devices.startPairing();
    const keys = await Promise.all(Array.from({ length: 6 }, key));
    const ids = keys.slice(0, 5).map(k => reserve(devices, code, k));
    expect(devices.redeemCode(code, "code", keys[5]!)).toMatchObject({ ok: false, reason: "in_use" });
    devices.releaseRedemption(ids[0]!, keys[0]!);
    expect(devices.redeemCode(code, "code", keys[5]!)).toMatchObject({ ok: true });
  });

  test("T71, T72: a first-link code is redeemed; a proved key unconfirmed gets no row and no binding, and a confirmed one waits to link", async () => {
    const { devices } = openStore();
    const k = await key();
    const codeId = reserve(devices, devices.startAccountPairing("acct_1").code, k, "qr");
    expect([devices.list(null).length, devices.account()]).toEqual([0, null]);
    expect(admit(devices, codeId, k)).toMatchObject({ role: "watch" });
    expect([devices.list(null).length, devices.account()]).toEqual([0, null]);
  });

  test("T5: the relay code cooldown refuses redemption of a valid code", async () => {
    const { devices } = openStore();
    const named = await key(), now = Date.now();
    for (let i = 0; i < 4; i++) {
      const wrong = devices.startPairing(now).code === "000000" ? "000001" : "000000";
      for (let j = 0; j < 5; j++) expect(devices.redeemCode(wrong, "code", named, now)).toEqual({ ok: false, reason: "invalid_code" });
    }
    expect(() => devices.redeemCode(devices.startPairing(now).code, "code", named, now)).toThrow(PairingRateLimitedError);
  });

  test("T72: first-link confirmation reserves the join for the selected key", async () => {
    const { devices } = openStore();
    const [named, other] = [await key(), await key()];
    const { code, pairing } = devices.startAccountPairing("acct_1");
    const codeId = reserve(devices, code, named, "qr");
    const prior = devices.pairRelay(code, "Other", other)!;
    const waiting = admit(devices, codeId, named)!;
    expect(devices.redeemCode(code, "qr", other)).toMatchObject({ ok: false });
    expect([devices.pairRelay(code, "Other", other), linkWaiting(devices, prior.device.id, other)]).toEqual([null, null]);
    expect(linkWaiting(devices, waiting.id, named)).toMatchObject({ id: waiting.id, role: "drive" });
    expect(devices.accountPairingState(pairing.id)).toMatchObject({ state: "ended", ended: { why: "joined" }, joined: { device_id: waiting.id } });
  });

  test("P11: a first link keeping the screen-confirmed key passes a lock and its named Revoke", async () => {
    const { at, devices } = openStore();
    const named = await key();
    devices.revoke(pairOne(devices, named).device.id);
    const log = SafetyLog.open(at);
    const [revoke] = RemovalEvidence.open(at, log).standingRevokes(named);
    log.append({ record: lockRecord(), got: "pc" });
    const locked = store(at);
    expect(locked.admits(named)).toBe(false);
    const codeId = reserve(locked, locked.startAccountPairing("acct_1").code, named, "qr");
    expect(admit(locked, codeId, named)).toBeNull();
    const waiting = admit(locked, codeId, named, { unrevokes: [revoke!.id] })!;
    expect(linkWaiting(locked, waiting.id, named, await key())).toBeNull();
    expect(linkWaiting(locked, waiting.id, named)).toMatchObject({ id: waiting.id, role: "drive" });
    expect(locked.isTombstoned(named)).toBe(false);
  });

  test("P24: a first link keeping the recovered key journals the recovery actor", async () => {
    const { at, devices } = openStore();
    const named = await key();
    const waiting = reserveAccount(devices, named, { source: "recover", by: "alice" }).waiting!;
    expect(linkWaiting(devices, waiting.id, named)).toMatchObject({ id: waiting.id });
    expect(DeviceJournal.open(at).entries()).toContainEqual(expect.objectContaining({ kind: "admit", row: waiting.id, how: "recover", by: "alice" }));
  });

  test("T13: a first link can retry after its admission counter write fails", async () => {
    const { at, devices } = openStore();
    const named = await key();
    const { pairing, waiting } = reserveAccount(devices, named);
    const path = join(at, "account-pc.json");
    renameSync(path, `${path}.saved`);
    mkdirSync(path);
    try { expect(() => linkWaiting(devices, waiting!.id, named)).toThrow(); }
    finally { rmSync(path, { recursive: true }); renameSync(`${path}.saved`, path); }
    expect(devices.account()).toBeNull();
    expect(devices.accountPairingState(pairing.id)).toMatchObject({ state: "live", waiting: [{ id: waiting!.id }] });
    expect(linkWaiting(devices, waiting!.id, named)).toMatchObject({ id: waiting!.id, role: "drive" });
  });

  test("T71: every end of a code is heard, and a reservation it dropped is never confirmed after", async () => {
    const ends: string[] = [];
    const { devices } = openStore();
    devices.onPairingEnded(id => ends.push(id));
    const k = await key();
    const codeId = startAndReserve(devices, k);
    devices.endPairing();
    expect([ends, admit(devices, codeId, k)]).toEqual([[codeId], null]);
    const second = startAndReserve(devices, k);
    admit(devices, second, k);
    const third = startAndReserve(devices, await key());
    devices.revokeAll();
    expect(ends).toEqual([codeId, second, third]);
  });

  test("T71: a relay identity reset ends the open code, and the hook hears it", async () => {
    const ends: string[] = [];
    const f = relayFixture(false, { accountOpensAll: true });
    try {
      const devices = f.app.context.services.devices;
      devices.onPairingEnded(id => ends.push(id));
      const k = await key();
      const codeId = startAndReserve(devices, k);
      await f.app.context.services.relay.resetIdentity();
      expect([ends, admit(devices, codeId, k)]).toEqual([[codeId], null]);
    } finally { f.close(); }
  });

  test("T71: a code that runs out its ten minutes ends on the store's own clock, and the hook hears it with nobody looking", async () => {
    const ends: string[] = [];
    const { devices } = openStore();
    const clock = new TestClock();
    devices.useClock(clock);
    devices.onPairingEnded(id => ends.push(id));
    const k = await key();
    const codeId = startAndReserve(devices, k);
    clock.advance(10 * 60 * 1000 + 1);
    expect([ends, admit(devices, codeId, k)]).toEqual([[codeId], null]);
  });

  test("with the flag off, an expired code is recorded as main records it", () => {
    const { devices } = openStore(false);
    const clock = new TestClock();
    devices.useClock(clock);
    const { pairing: { id } } = devices.startAccountPairing("acct_1");
    clock.advance(10 * 60 * 1000 + 1);
    expect(devices.endPairing({ id })).toBe(true);
    expect(devices.accountPairingState(id)).toMatchObject({ state: "ended", ended: { why: "cancelled" } });
  });

  test("P24, T70: a key admitted by ovis recover is journalled as a recovery, by the OS user who ran it", async () => {
    const { at, devices } = openStore();
    const k = await key();
    admit(devices, startAndReserve(devices, k), k, { source: "recover", by: "alice" });
    const entries = (JSON.parse(readFileSync(join(at, "device-journal.json"), "utf8")) as { entries: { kind: string; how: string; by: string | null }[] }).entries;
    expect(entries.filter(e => e.kind === "admit")).toEqual([expect.objectContaining({ how: "recover", by: "alice" })]);
  });

  test("P13, T26: a key confirmed on the screen while the clock ran ahead, then revoked after it stepped back, stays out after a stop", async () => {
    const [at, k] = [dir(), await key()];
    await withSystemTime(() => {
      setSystemTime(new Date("2026-10-01T00:00:05.000Z"));
      const devices = store(at);
      const id = admit(devices, startAndReserve(devices, k), k)!.id;
      const kept = readFileSync(join(at, "devices.json"));
      setSystemTime(new Date("2026-10-01T00:00:00.000Z"));
      devices.revoke(id);
      writeFileSync(join(at, "devices.json"), kept, { mode: 0o600 });
      expect(store(at).has(id)).toBe(false);
    });
  });

  test("T26: a cookie paired after the gate closes is stamped after every row the store holds", async () => {
    const at = dir();
    await withSystemTime(async () => {
      setSystemTime(new Date("2026-10-01T00:00:05.000Z"));
      const devices = store(at);
      const relay = pairOne(devices, await key()).device.id;
      setSystemTime(new Date("2026-10-01T00:00:00.000Z"));
      const cookie = devices.pair(devices.startPairing().code, "Laptop", "drive")!;
      devices.match(cookie.token);
      const rows = (JSON.parse(readFileSync(join(at, "devices.json"), "utf8")) as { devices: { id: string; created_at: string }[] }).devices;
      const created = (id: string) => Date.parse(rows.find(r => r.id === id)!.created_at);
      expect(created(cookie.device.id)).toBeGreaterThan(created(relay));
    });
  });

  test("T26: first use of a first-pair cookie is stamped after prior Revoke evidence", async () => {
    const [at, relayKey] = [dir(), await key()];
    const ahead = Date.parse("2026-10-01T00:00:05.000Z");
    await withSystemTime(() => {
      setSystemTime(ahead);
      const earlier = store(at);
      earlier.revoke(pairOne(earlier, relayKey).device.id);
      const revoke = RemovalEvidence.open(at, SafetyLog.open(at)).standingRevokes(relayKey)[0]!;
      rmSync(join(at, "devices.json"));
      setSystemTime(ahead - 5_000);
      const devices = store(at);
      expect(devices.gated).toBe(false);
      const cookie = devices.pair(devices.startPairing().code, "Laptop", "drive")!;
      expect([devices.gated, devices.list(null).length, devices.match(cookie.token), devices.gated]).toEqual([false, 0, cookie.device, true]);
      const row = devices.list(null).find(listed => listed.id === cookie.device.id)!;
      expect(Date.parse(row.created_at)).toBeGreaterThan(Date.parse(revoke.at));
    });
  });
});
