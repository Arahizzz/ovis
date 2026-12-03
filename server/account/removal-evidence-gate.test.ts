import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SafetyRecord } from "../../shared/account-records.ts";
import { tempTracker } from "../../shared/fs-test-helpers.ts";
import { DeviceStore } from "../devices.ts";
import { relayConnection, relayDevice, relayFixture } from "../relay/test-helpers.ts";
import { phone } from "./pairing.test-helpers.ts";
import { PcAccountState } from "./pc-binding.ts";
import { REMOVAL_FILE, RemovalEvidence } from "./removal-evidence.ts";
import { pcRecordId, SafetyLog } from "./safety-log.ts";

const AT = "2026-10-01T00:00:00.000Z";
const LATER = "2026-10-02T00:00:00.000Z";
const TOMBSTONES = "account-tombstones.json";
const PENDING = "account-tombstones.pending.json";

const temps = tempTracker("ovis-removal-gate-");
const fixtures: ReturnType<typeof relayFixture>[] = [];
afterEach(() => {
  setSystemTime();
  for (const fixture of fixtures.splice(0)) fixture.app.stop();
  temps.cleanup();
});

const stateDir = () => temps.make();
const key = async () => (await phone()).spki;
const row = (id: string, k: string, created_at = AT) => ({ id, label: "Phone", role: "drive", token_hash: "a".repeat(64), relay_public_key: k, created_at, last_seen_at: null });
const put = (dir: string, file: string, value: unknown) => writeFileSync(join(dir, file), typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
const tombstones = (list: unknown[]) => ({ v: 1, tombstones: list });
const revokesOf = (dir: string) => (JSON.parse(readFileSync(join(dir, REMOVAL_FILE), "utf8")) as { revokes: { id: string }[] }).revokes;
const damageDir = (path: string) => { rmSync(path, { recursive: true, force: true }); mkdirSync(path); };

function open(dir: string) {
  const log = SafetyLog.open(dir);
  return new DeviceStore(dir, null, null, { safety: log, pc: PcAccountState.open(dir), removals: RemovalEvidence.open(dir, log) });
}
function startAt(dir: string, accountOpensAll = true, sibling?: string) {
  const fixture = relayFixture(false, { stateDir: dir, accountOpensAll, ...(sibling ? { siblingStateDir: sibling } : {}) });
  fixtures.push(fixture);
  return fixture;
}
function stopAt(fixture: ReturnType<typeof relayFixture>) {
  fixture.app.stop();
  fixtures.splice(fixtures.indexOf(fixture), 1);
}
async function signsIn(fixture: ReturnType<typeof relayFixture>, device: Awaited<ReturnType<typeof relayDevice>>): Promise<boolean> {
  return (await relayConnection(fixture)).auth(device).then(() => true, () => false);
}
const pairOne = (devices: DeviceStore, k: string, label = "Phone") => devices.pairRelay(devices.startPairing().code, label, k)!.device.id;

function rePair(devices: DeviceStore, dir: string, k: string, label = "Again"): string {
  const { codeId } = devices.redeemCode(devices.startPairing().code, "code", k) as { codeId: string };
  return devices.admitConfirmed({ codeId, key: k, label, source: "screen", unrevokes: revokesOf(dir).map(r => r.id) })!.id;
}

function blockedSibling(dir: string) {
  const sibling = stateDir();
  put(sibling, "devices.json", "not json");
  return startAt(dir, true, sibling);
}

describe("removal evidence holds through crashes, siblings and damaged files (P13, T26, T48, S19)", () => {
  test.each([true, false] as const)("S19: a corrupt sibling tombstone store closes a PC (with paired device: %p)", async paired => {
    const [active, sibling] = [stateDir(), stateDir()];
    if (paired) put(active, "devices.json", { gate_closed_at: null, devices: [row("aaaaaaaaaaaaaaaa", await key())] });
    const damaged = join(sibling, TOMBSTONES);
    put(sibling, TOMBSTONES, "{broken");
    for (const dir of [active, sibling]) expect(existsSync(join(dir, "restamp.json"))).toBe(false);
    const devices = startAt(active, true, sibling).app.context.services.devices;
    expect(devices.failsClosed).toBe(true);
    expect(readFileSync(damaged, "utf8")).toBe("{broken");
    if (!paired) expect(devices.accountError).toBe(`Cannot read ${damaged}: account records are refused until it is restored or fixed.`);
  });

  test("P13, T48: a local Revoke stands beside a sibling's account tombstone of the same key; the revoked row stays out", async () => {
    const [active, sibling] = [stateDir(), stateDir()], k = await key();
    put(active, "devices.json", { gate_closed_at: AT, devices: [row("aaaaaaaaaaaaaaaa", k)] });
    put(active, TOMBSTONES, tombstones([{ key: k, account: "", record_id: "local", removed_at: LATER }]));
    put(sibling, TOMBSTONES, tombstones([{ key: k, account: "acct", record_id: "r".repeat(32), removed_at: LATER }]));
    expect(startAt(active, true, sibling).app.context.services.devices.has("aaaaaaaaaaaaaaaa")).toBe(false);
    expect(revokesOf(active)).toHaveLength(1);
  });

  test("T26: a stop between a re-pair's row and its unrevoke keeps the row; a stop before the row keeps the Revoke", async () => {
    const dir = stateDir(), k = await key(), devices = open(dir);
    devices.revoke(pairOne(devices, k));
    const revoked = readFileSync(join(dir, REMOVAL_FILE));
    const again = rePair(devices, dir, k);
    writeFileSync(join(dir, REMOVAL_FILE), revoked, { mode: 0o600 });
    expect(open(dir).has(again)).toBe(true);
    const before = stateDir(), other = open(before);
    other.revoke(pairOne(other, k));
    expect(open(before).isTombstoned(k)).toBe(true);
  });

  test.each([
    ["unparseable removal evidence", REMOVAL_FILE, "not json"],
    ["future-version removal evidence", REMOVAL_FILE, JSON.stringify({ v: 9, markers: [], revokes: [], unrevokes: [] })],
    ["unparseable pending tombstones", PENDING, "not json"],
  ] as const)("S19: %s is strict and kept byte for byte", (_case, file, text) => {
    const dir = stateDir();
    put(dir, file, text);
    expect([open(dir).failsClosed, readFileSync(join(dir, file), "utf8")]).toEqual([true, text]);
  });

  test("T26: a pending-only tombstone is written to the tombstone file once taken in, and an old local tombstone imports once", async () => {
    const dir = stateDir(), k = await key();
    put(dir, PENDING, tombstones([{ key: k, account: "", record_id: "local", removed_at: LATER }]));
    open(dir);
    expect(existsSync(join(dir, PENDING))).toBe(false);
    expect(readFileSync(join(dir, TOMBSTONES), "utf8")).toContain(k);
    open(dir);
    expect(revokesOf(dir)).toHaveLength(1);
  });

  test("S19: removal evidence others can write is not trusted", () => {
    if (process.platform === "win32") return;
    const dir = stateDir();
    open(dir);
    chmodSync(join(dir, REMOVAL_FILE), 0o666);
    expect(open(dir).failsClosed).toBe(true);
  });

  test("P13, S19: a Revoke made while the tombstone file is damaged stands as evidence, and its row stays out after a stop", async () => {
    const dir = stateDir(), k = await key(), devices = open(dir), id = pairOne(devices, k);
    const kept = readFileSync(join(dir, "devices.json"));
    damageDir(join(dir, TOMBSTONES));
    const damaged = open(dir);
    expect(damaged.failsClosed).toBe(true);
    damaged.revoke(id);
    expect(revokesOf(dir)).toHaveLength(1);
    writeFileSync(join(dir, "devices.json"), kept, { mode: 0o600 });
    rmSync(join(dir, TOMBSTONES), { recursive: true, force: true });
    expect(open(dir).has(id)).toBe(false);
    expect(revokesOf(dir)).toHaveLength(1);
  });

  test("P13: a Revoke is imported once: its own id is the one a restart reads it back under", async () => {
    const dir = stateDir(), devices = open(dir);
    devices.revoke(pairOne(devices, await key()));
    open(dir);
    expect(revokesOf(dir)).toHaveLength(1);
  });

  test("PB1: with the tombstone file damaged, a Revoke and a stop before its row goes leave that key refused at sign-in", async () => {
    const dir = stateDir(), first = startAt(dir, true), device = await relayDevice(first);
    const kept = readFileSync(join(dir, "devices.json"));
    stopAt(first);
    damageDir(join(dir, TOMBSTONES));
    const second = startAt(dir, true);
    second.app.context.services.devices.revoke(device.id);
    stopAt(second);
    writeFileSync(join(dir, "devices.json"), kept, { mode: 0o600 });
    expect(await signsIn(startAt(dir, true), device)).toBe(false);
  });

  test("PB3: a Revoke held only in main's tombstone file holds at the first flag-on start, though the pending file is damaged", async () => {
    const dir = stateDir(), before = startAt(dir, false), device = await relayDevice(before);
    const kept = readFileSync(join(dir, "devices.json"));
    before.app.context.services.devices.revoke(device.id);
    stopAt(before);
    writeFileSync(join(dir, "devices.json"), kept, { mode: 0o600 });
    put(dir, PENDING, "not json");
    expect(await signsIn(startAt(dir, true), device)).toBe(false);
  });

  test("PB4: a Revoke leaves a damaged pending file byte for byte", async () => {
    const dir = stateDir(), id = pairOne(open(dir), await key());
    put(dir, PENDING, "not json");
    open(dir).revoke(id);
    expect(readFileSync(join(dir, PENDING), "utf8")).toBe("not json");
  });

  test("with the flag off a damaged pending file is read as empty, as main reads it", () => {
    const dir = stateDir();
    put(dir, PENDING, "not json");
    expect(new DeviceStore(dir).accountError).toBeNull();
  });

  test("P13, rule 1: a Revoke made while the removal evidence cannot be trusted leaves a tombstone, which holds once the evidence file is deleted", async () => {
    if (process.platform === "win32") return;
    const dir = stateDir(), k = await key(), id = pairOne(open(dir), k);
    chmodSync(join(dir, REMOVAL_FILE), 0o666);
    open(dir).revoke(id);
    rmSync(join(dir, REMOVAL_FILE));
    expect(open(dir).isTombstoned(k)).toBe(true);
  });

  test("P13, G6: a Revoke made while the removal evidence cannot be trusted keeps its key out at relay sign-in after each repair", async () => {
    if (process.platform === "win32") return;
    const repairs: [(p: string, b: Buffer) => void, (p: string, b: Buffer) => void][] = [
      [p => chmodSync(p, 0o666), p => rmSync(p)],
      [p => chmodSync(p, 0o666), p => chmodSync(p, 0o600)],
      [p => writeFileSync(p, JSON.stringify({ v: 9 }), { mode: 0o600 }), (p, b) => writeFileSync(p, b, { mode: 0o600 })],
    ];
    for (const [damage, repair] of repairs) {
      const dir = stateDir(), first = startAt(dir, true), device = await relayDevice(first);
      stopAt(first);
      const path = join(dir, REMOVAL_FILE), before = readFileSync(path);
      damage(path, before);
      const damaged = startAt(dir, true);
      damaged.app.context.services.devices.revoke(device.id);
      stopAt(damaged);
      repair(path, before);
      const repaired = startAt(dir, true);
      expect([repaired.app.context.services.devices.isTombstoned(device.publicKey), await signsIn(repaired, device)]).toEqual([true, false]);
    }
  });

  test("PB2: with the tombstone file damaged, a Revoke takes every row of its key, and the second row's sign-in is refused", async () => {
    const dir = stateDir(), first = startAt(dir, true), one = await relayDevice(first);
    const second = pairOne(first.app.context.services.devices, one.publicKey, "Second");
    stopAt(first);
    damageDir(join(dir, TOMBSTONES));
    const damaged = startAt(dir, true);
    damaged.app.context.services.devices.revoke(one.id);
    stopAt(damaged);
    rmSync(join(dir, TOMBSTONES), { recursive: true, force: true });
    expect(await signsIn(startAt(dir, true), { ...one, id: second })).toBe(false);
  });

  test("P13: with the registry blocked, a row a local tombstone newer than it covers is refused at relay sign-in", async () => {
    const dir = stateDir(), first = startAt(dir, true), device = await relayDevice(first);
    stopAt(first);
    put(dir, TOMBSTONES, tombstones([{ key: device.publicKey, account: "", record_id: "local", removed_at: new Date(Date.now() + 60_000).toISOString() }]));
    const fixture = blockedSibling(dir);
    expect([fixture.app.context.services.devices.hasKey(device.publicKey), await signsIn(fixture, device)]).toEqual([false, false]);
  });

  test("P13: with the registry blocked, a row whose Revoke fell back to main's tombstone under untrusted evidence is refused at relay sign-in", async () => {
    if (process.platform === "win32") return;
    const dir = stateDir(), first = startAt(dir, true), device = await relayDevice(first);
    const kept = readFileSync(join(dir, "devices.json"));
    stopAt(first);
    chmodSync(join(dir, REMOVAL_FILE), 0o666);
    const damaged = startAt(dir, true);
    damaged.app.context.services.devices.revoke(device.id);
    stopAt(damaged);
    writeFileSync(join(dir, "devices.json"), kept, { mode: 0o600 });
    chmodSync(join(dir, REMOVAL_FILE), 0o600);
    expect(await signsIn(blockedSibling(dir), device)).toBe(false);
  });

  test("T26: a re-pair in the very millisecond of its Revoke is still later than it: a stop before the unrevoke keeps the row", async () => {
    const dir = stateDir(), k = await key();
    setSystemTime(new Date(AT));
    const devices = open(dir);
    devices.revoke(pairOne(devices, k));
    const revoked = readFileSync(join(dir, REMOVAL_FILE));
    const again = rePair(devices, dir, k);
    writeFileSync(join(dir, REMOVAL_FILE), revoked, { mode: 0o600 });
    expect(open(dir).has(again)).toBe(true);
  });

  test("P13: a Revoke made after the wall clock stepped back is still later than the row it revoked, which stays out after a stop", async () => {
    const dir = stateDir(), k = await key();
    setSystemTime(new Date("2026-10-01T00:00:05.000Z"));
    const devices = open(dir), id = pairOne(devices, k);
    const kept = readFileSync(join(dir, "devices.json"));
    setSystemTime(new Date(AT));
    devices.revoke(id);
    writeFileSync(join(dir, "devices.json"), kept, { mode: 0o600 });
    expect(open(dir).has(id)).toBe(false);
  });

  test("S19, P13: a time past year 9999 in a sibling's tombstone fails the PC closed; the revoked row stays out and the re-paired row is kept", async () => {
    const dir = stateDir(), first = startAt(dir, true), device = await relayDevice(first);
    const store = first.app.context.services.devices;
    store.revoke(device.id);
    const revoked = readFileSync(join(dir, REMOVAL_FILE));
    const again = rePair(store, dir, device.publicKey);
    stopAt(first);
    writeFileSync(join(dir, REMOVAL_FILE), revoked, { mode: 0o600 });
    const sibling = stateDir();
    put(sibling, TOMBSTONES, tombstones([{ key: await key(), account: "", record_id: "local", removed_at: "+010000-01-01T00:00:00.000Z" }]));
    const fixture = startAt(dir, true, sibling), devices = fixture.app.context.services.devices;
    expect([devices.failsClosed, devices.has(again), await signsIn(fixture, device)]).toEqual([true, true, false]);
  });

  test("with the flag off, a row a tombstone covers stays out whatever form its times take, as on main", async () => {
    for (const [created, removed] of [[AT, "not-a-time"], ["+010000-01-01T00:00:00.000Z", LATER]] as const) {
      const dir = stateDir(), k = await key();
      put(dir, "devices.json", { gate_closed_at: AT, devices: [row("aaaaaaaaaaaaaaaa", k, created)] });
      put(dir, TOMBSTONES, tombstones([{ key: k, account: "", record_id: "local", removed_at: removed }]));
      expect(new DeviceStore(dir).hasKey(k)).toBe(false);
    }
  });

  test("P13, T61: a removal arriving while the safety log cannot be read is taken in once it can be, outranking the forgets it held", async () => {
    const dir = stateDir(), k = await key();
    open(dir);
    expect(SafetyLog.open(dir).append({ record: { v: 1, id: pcRecordId(), kind: "forget", account: "acct", target: k, signer: "pc", signed_at: AT, signature: "" } as SafetyRecord, got: "pc" })).toMatchObject({ outcome: "applied" });
    const log = readFileSync(join(dir, "account-log.json"));
    put(dir, TOMBSTONES, tombstones([{ key: k, account: "acct", record_id: "r".repeat(32), removed_at: LATER }]));
    put(dir, "account-log.json", "not json");
    SafetyLog.open(dir).close();
    expect(open(dir).failsClosed).toBe(true);
    SafetyLog.open(dir).close();
    writeFileSync(join(dir, "account-log.json"), log, { mode: 0o600 });
    expect(open(dir).removedByAccount(k)).toBe(true);
  });
});
