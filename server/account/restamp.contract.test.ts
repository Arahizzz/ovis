import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import * as fs from "node:fs";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { accountDeviceId, newRecordId, signSafetyRecord } from "../../shared/account-records.ts";
import { tempTracker } from "../../shared/fs-test-helpers.ts";
import { isJsonObject } from "../http.ts";
import { createServer } from "../index.ts";
import { privateStateFs } from "../private-state.ts";
import { loadRelayIdentity, rotateRelayIdentity } from "../relay/identity.ts";
import { DeviceJournal } from "./device-journal.ts";
import { askRecovery } from "./recovery.ts";
import { parseEvidence, RemovalEvidence } from "./removal-evidence.ts";
import { SafetyLog } from "./safety-log.ts";

const NOW = Date.parse("2026-10-15T12:00:00.000Z");
const [DAY, HOUR] = [86_400_000, 3_600_000];
const stamp = (offset: number) => new Date(NOW + offset).toISOString();
const [FUTURE, REVOKED] = [stamp(2 * DAY), stamp(2 * DAY + 1)];
const [id, other, account] = ["a".repeat(16), "b".repeat(16), "acct_1"];
const key = () => generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ format: "der", type: "spki" }).toString("base64url");
type Row = { id: string; label: string; role: string; token_hash: string; relay_public_key: string; created_at: string; last_seen_at: null; account?: string; origin: { from: string; how: string; by: null; admit_no: number; at: string } };
const row = (created_at = FUTURE, k = key(), rowId = id, acct?: string): Row => ({
  id: rowId, label: "Phone", role: "drive", token_hash: "c".repeat(64), relay_public_key: k, created_at, last_seen_at: null,
  ...(acct === undefined ? {} : { account: acct }),
  origin: { from: "pc", how: "link", by: null, admit_no: Number.parseInt(rowId[0] ?? "0", 16) + 1, at: stamp(-DAY) },
});
const tomb = (k: string, removed_at: string, record_id = "local") => ({ key: k, account, removed_at, record_id });
const revoke = (k: string, at: string) => ({ id: createHash("sha256").update(`${k}\n${account}\n${at}`).digest("hex").slice(0, 32), key: k, account, at });
const pcState = (binding: unknown, first: unknown = null) => ({ v: 1, next_admit: 32, binding, clears: [], first, others_ever: true, gen: 0 });
const listedDevice = (server_id: string, k: string, label: string) => ({
  v: 1, account, server_id, version: 1, snapshot: "1".repeat(32),
  devices: [{ id: accountDeviceId(server_id, k), key: k, no: 2, label, confirmed_at: FUTURE, last_signin_day: null, origin: { from: "remote", how: "list", by: null, admit_no: 1, at: FUTURE }, state: "live", hold_until: null }],
});

const temps = tempTracker("ovis-restamp-");
const apps = new Set<ReturnType<typeof createServer>>();
const posix = test.skipIf(process.platform === "win32");
const dir = () => temps.make();
const pair = () => [dir(), dir()] as const;
let herdrSocket: string | undefined;

beforeEach(() => { setSystemTime(NOW); herdrSocket = process.env["HERDR_SOCKET"]; process.env["HERDR_SOCKET"] = join(dir(), "unused.sock"); });
afterEach(() => {
  setSystemTime();
  for (const app of apps) app.stop();
  apps.clear();
  if (herdrSocket === undefined) delete process.env["HERDR_SOCKET"]; else process.env["HERDR_SOCKET"] = herdrSocket;
  temps.cleanup();
});

const put = (d: string, file: string, value: unknown) => writeFileSync(join(d, file), JSON.stringify(value), { mode: 0o600 });
const bytes = (d: string, file: string) => readFileSync(join(d, file), "utf8");
const has = (d: string, file: string) => existsSync(join(d, file));
const pending = (d: string) => has(d, "restamp.json");
const registered = (d: string) => (JSON.parse(bytes(d, "devices.json")) as { devices: Row[] }).devices;
const tombstones = (d: string, ...list: ReturnType<typeof tomb>[]) => put(d, "account-tombstones.json", { v: 1, tombstones: list });
const evidence = (d: string) => parseEvidence(JSON.parse(bytes(d, "account-removed.json")));
const refusalsOf = (d: string) => DeviceJournal.open(d).entries().filter((e) => e.how === "restamp refused").map((e) => e.label);
function registry(d: string, ...devices: Row[]) {
  if (!has(d, "account-pc.json")) put(d, "account-pc.json", { v: 1, next_admit: 32 });
  put(d, "devices.json", { gate_closed_at: stamp(-DAY), devices });
}
function start(stateDir: string, siblingStateDir?: string) {
  const app = createServer({ stateDir, ...(siblingStateDir === undefined ? {} : { siblingStateDir }), accountOpensAll: true, port: 0, hostname: "127.0.0.1", tailscaleOwner: null, sidecar: false, machines: false });
  apps.add(app);
  return { devices: app.context.services.devices, stop() { app.stop(); apps.delete(app); } };
}
async function previewConfirm(d: string): Promise<string> {
  const preview = await askRecovery(d, { act: "restamp" });
  expect(preview).not.toHaveProperty("error");
  if (!isJsonObject(preview) || typeof preview.confirm !== "string") throw new Error("Expected a restamp preview");
  return preview.confirm;
}
async function queue(d: string) { expect(await askRecovery(d, { act: "restamp", confirm: await previewConfirm(d) })).toMatchObject({ queued: true }); }
async function startQueueStop(active: string, sibling?: string) { const r = start(active, sibling); await queue(active); r.stop(); }
async function queuedSingle(...rows: Row[]) { const active = dir(); registry(active, ...(rows.length ? rows : [row()])); await startQueueStop(active); return active; }
async function queuedPair(withTomb = false) {
  const [active, sibling] = pair();
  const first = row(), k = key();
  for (const f of [active, sibling]) { registry(f, first); if (withTomb) tombstones(f, tomb(k, REVOKED)); }
  await startQueueStop(active, sibling);
  return { active, sibling, first, k };
}
async function withRename<T>(intercept: (from: fs.PathLike, to: fs.PathLike, next: typeof privateStateFs.renameSync) => void, run: () => T): Promise<T> {
  const orig = privateStateFs.renameSync;
  privateStateFs.renameSync = (from, to) => intercept(from, to, orig);
  try { return await run(); } finally { privateStateFs.renameSync = orig; }
}
function failRename(path: string, run: () => void) {
  let hit = false;
  const orig = privateStateFs.renameSync;
  privateStateFs.renameSync = (from, to) => { if (to === path && !hit) { hit = true; throw new Error("interrupted private-state replacement"); } orig(from, to); };
  try { run(); } finally { privateStateFs.renameSync = orig; }
  return hit;
}

posix("restamp 1/12: a Revoke still denies, with one derived ID shared by both tombstone copies", async () => {
  const [active, sibling] = pair();
  const paired = row(), k = paired.relay_public_key, ended = key();
  const endedRevoke = revoke(ended, stamp(2 * DAY + 2));
  const unrevoke = { id: "e".repeat(32), revoke: endedRevoke.id, at: stamp(2 * DAY + 3), by: "pc" };
  registry(active, paired);
  for (const f of [active, sibling]) {
    tombstones(f, tomb(k, REVOKED));
    put(f, "account-removed.json", { v: 1, markers: [], revokes: [revoke(k, REVOKED), endedRevoke], unrevokes: [unrevoke] });
  }
  const closed = start(active, sibling);
  expect(closed.devices.failsClosed).toBe(true);
  const files = ["devices.json", "account-tombstones.json", "account-removed.json", "account-pc.json", "account-log.json"];
  const before = files.map((f) => bytes(active, f));
  await queue(active);
  expect(files.map((f) => bytes(active, f))).toEqual(before);
  closed.stop();
  const restarted = start(active, sibling);
  expect([restarted.devices.failsClosed, restarted.devices.hasKey(k)]).toEqual([false, false]);
  const endedAfter = revoke(ended, stamp(3));
  for (const f of [active, sibling]) {
    expect(evidence(f)?.revokes).toEqual([revoke(k, stamp(2)), endedAfter]);
    expect(evidence(f)?.unrevokes).toEqual([{ ...unrevoke, at: stamp(4), revoke: endedAfter.id }]);
    expect(bytes(f, "account-tombstones.json")).toContain(stamp(2));
  }
});

posix.each([
  ["restamp 1: refuse a new Revoke ID already occupied in the ledger", false, /collide/],
  ["r1 HIGH 4: an otherwise unoccupied ID named by a sibling Unrevoke is reserved", true, /collide|reserved/],
] as const)("%s", async (_name, viaSibling, message) => {
  const [active, sibling] = pair();
  const k = key();
  registry(active, row());
  tombstones(active, tomb(k, REVOKED));
  if (viaSibling) put(sibling, "account-removed.json", { v: 1, markers: [], revokes: [], unrevokes: [{ id: "e".repeat(32), revoke: revoke(k, stamp(2)).id, at: stamp(-DAY), by: "pc" }] });
  else put(active, "account-removed.json", { v: 1, markers: [], unrevokes: [], revokes: [revoke(k, REVOKED), { ...revoke(key(), stamp(-DAY)), id: revoke(k, stamp(2)).id }] });
  expect(start(active, viaSibling ? sibling : undefined).devices.failsClosed).toBe(true);
  expect(await askRecovery(active, { act: "restamp" })).toMatchObject({ error: expect.stringMatching(message) });
  expect(pending(active)).toBe(false);
});

posix("restamp 2/3/10: keep own values below the floor, including a past pairing denied by a later removal", async () => {
  const active = dir();
  const [past, soon, ahead] = [row(stamp(-HOUR)), row(stamp(300_000), key(), other), row(FUTURE, key(), "d".repeat(16))];
  registry(active, past, soon, ahead);
  tombstones(active, tomb(past.relay_public_key, stamp(HOUR), "r"));
  await startQueueStop(active);
  expect(JSON.parse(bytes(active, "restamp.json"))).toMatchObject({ base: stamp(HOUR), mapping: [{ old: FUTURE, new: stamp(HOUR + 1) }] });
  const restarted = start(active);
  expect([restarted.devices.failsClosed, restarted.devices.hasKey(past.relay_public_key)]).toEqual([false, false]);
  expect([restarted.devices.list(null).find((d) => d.id === other)?.created_at, restarted.devices.list(null).find((d) => d.id === ahead.id)?.created_at]).toEqual([stamp(300_000), stamp(HOUR + 1)]);
});

posix.each([
  ["a malformed own timestamp", "not ISO", null, /malformed|ISO/i],
  ["an unreadable safety log", FUTURE, "account-log.json", /log/i],
  ["a non-own time more than a day ahead", FUTURE, "account-tombstones.json", /elsewhere|non-own/i],
] as const)("restamp 4/11: refuse %s", async (_name, at, file, message) => {
  const active = dir();
  registry(active, row(at));
  if (file === "account-log.json") put(active, file, false);
  if (file === "account-tombstones.json") tombstones(active, tomb(key(), stamp(DAY + 1), "r"));
  expect(start(active).devices.failsClosed).toBe(true);
  expect(await askRecovery(active, { act: "restamp" })).toMatchObject({ error: expect.stringMatching(message) });
  expect(pending(active)).toBe(false);
});

posix("restamp 5: resume a partial rewrite without changing the approved timestamps", async () => {
  for (const partial of [false, true]) {
    const active = dir(), k = key();
    registry(active, row());
    tombstones(active, tomb(k, REVOKED));
    await startQueueStop(active);
    if (partial) registry(active, ...registered(active).map((d) => ({ ...d, created_at: stamp(1) })));
    setSystemTime(NOW + 600_000);
    const restarted = start(active);
    expect([restarted.devices.failsClosed, restarted.devices.list(null)[0]?.created_at]).toEqual([false, stamp(1)]);
    expect(evidence(active)?.revokes).toEqual([{ ...revoke(k, stamp(2)), legacy_time: true }]);
    setSystemTime(NOW);
  }
});

posix("restamp 6: a later non-own time invalidates a plan without rewriting any timestamp", async () => {
  const active = await queuedSingle();
  const before = bytes(active, "devices.json");
  tombstones(active, tomb(key(), stamp(HOUR), "late"));
  const restarted = start(active);
  expect({ closed: restarted.devices.failsClosed, err: restarted.devices.accountError, devices: bytes(active, "devices.json"), pending: pending(active), refused: has(active, "restamp-refused.json"), journal: bytes(active, "device-journal.json") })
    .toMatchObject({ closed: true, err: expect.stringContaining("ovis recover --restamp again"), devices: before, pending: false, refused: true, journal: expect.stringContaining("restamp refused") });
  await queue(active);
  restarted.stop();
  const repaired = start(active);
  expect([repaired.devices.failsClosed, repaired.devices.list(null)[0]?.created_at]).toEqual([false, stamp(HOUR + 1)]);
});

posix.each(["newer", "non-own", "bad shape", "unsafe"] as const)("restamp 7: fail closed over a %s plan", async (damage) => {
  const active = await queuedSingle();
  const file = "restamp.json";
  const plan = JSON.parse(bytes(active, file));
  if (damage === "unsafe") { rmSync(join(active, file)); mkdirSync(join(active, file)); }
  else {
    if (damage === "newer") plan.mapping[0].new = stamp(3 * DAY);
    if (damage === "non-own") plan.mapping[0].field = "last_seen_at";
    if (damage === "bad shape") plan.extra = true;
    put(active, file, plan);
  }
  const before = bytes(active, "devices.json");
  const restarted = start(active);
  expect({ closed: restarted.devices.failsClosed, err: restarted.devices.accountError, devices: bytes(active, "devices.json"), pending: pending(active) })
    .toMatchObject({ closed: true, err: expect.stringContaining(file), devices: before, pending: true });
});

posix("restamp 8: the asked audit reaches disk before publishing the plan, and applied is recorded at startup", async () => {
  const active = dir();
  registry(active, row());
  const closed = start(active);
  let journalAtPublish = "";
  await withRename((from, to, next) => { if (to === join(active, "restamp.json")) journalAtPublish = bytes(active, "device-journal.json"); next(from, to); }, () => queue(active));
  expect(journalAtPublish).toContain("restamp asked");
  expect(journalAtPublish).not.toContain("restamp applied");
  closed.stop();
  start(active);
  expect([pending(active), has(active, "restamp-done.json")]).toEqual([false, true]);
  expect(bytes(active, "device-journal.json")).toContain("restamp applied");
});

posix("r1 HIGH 1: startup refuses a writable log without changing its mode or bytes", async () => {
  const active = await queuedSingle();
  const file = "account-log.json", before = bytes(active, file);
  chmodSync(join(active, file), 0o664);
  expect({ closed: start(active).devices.failsClosed, mode: statSync(join(active, file)).mode & 0o777, log: bytes(active, file), pending: pending(active) })
    .toEqual({ closed: true, mode: 0o664, log: before, pending: true });
});

posix("r1 HIGH 2: clock-blocked sibling merge does not coalesce away a separate local denial", async () => {
  const [active, sibling] = pair();
  const paired = row();
  registry(active, paired);
  tombstones(active, tomb(paired.relay_public_key, REVOKED));
  tombstones(sibling, tomb(paired.relay_public_key, stamp(HOUR), "service-removal"));
  const closed = start(active, sibling);
  expect(closed.devices.failsClosed).toBe(true);
  await queue(active);
  closed.stop();
  const repaired = start(active, sibling);
  expect([repaired.devices.failsClosed, repaired.devices.hasKey(paired.relay_public_key)]).toEqual([false, false]);
  expect(evidence(active)?.revokes).toContainEqual({ ...revoke(paired.relay_public_key, stamp(HOUR + 2)), legacy_time: true, untrusted_time: true });
  expect(evidence(active)?.markers[0]?.removals.map(({ id }) => id)).toContain("service-removal");
});

posix.each([false, true])("r1 HIGH 3: stale two-folder plan rolls back; interrupt rollback=%p", async (interrupt) => {
  const { active, sibling, k } = await queuedPair(true);
  expect(failRename(join(sibling, "devices.json"), () => start(active, sibling).stop())).toBe(true);
  expect([registered(active)[0]?.created_at, registered(sibling)[0]?.created_at]).toEqual([stamp(1), FUTURE]);
  expect(bytes(active, "account-tombstones.json")).toContain(stamp(2));
  tombstones(sibling, tomb(k, REVOKED), tomb(key(), stamp(HOUR), "late-removal"));
  if (interrupt) {
    expect(failRename(join(active, "account-tombstones.json"), () => { const s = start(active, sibling); expect(s.devices.failsClosed).toBe(true); s.stop(); })).toBe(true);
    expect([pending(active) || has(active, "restamp-rollback.json"), registered(active)[0]?.created_at]).toEqual([true, FUTURE]);
    expect(bytes(active, "account-tombstones.json")).toContain(stamp(2));
  }
  const refused = start(active, sibling);
  expect([refused.devices.failsClosed, registered(active)[0]?.created_at, registered(sibling)[0]?.created_at, has(active, "restamp-refused.json")]).toEqual([true, FUTURE, FUTURE, true]);
  expect(refused.devices.accountError).toContain("A time from elsewhere changed");
  expect([bytes(active, "account-tombstones.json"), bytes(sibling, "account-tombstones.json")]).toEqual([expect.stringContaining(REVOKED), expect.stringContaining(stamp(HOUR))]);
  await queue(active);
  refused.stop();
  expect(start(active, sibling).devices.failsClosed).toBe(false);
});

posix("r1 HIGH 3: starting the sibling completes the other folder's plan", async () => {
  const { active, sibling } = await queuedPair();
  expect([start(sibling, active).devices.failsClosed, has(active, "restamp-done.json"), registered(sibling)[0]?.created_at]).toEqual([false, true, stamp(1)]);
});

posix("r1 MEDIUM: a waiting signed block contributes to the comparison floor", async () => {
  const active = dir();
  registry(active, row());
  const closed = start(active);
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const signer = Buffer.from(await crypto.subtle.exportKey("spki", kp.publicKey)).toString("base64url");
  const block = await signSafetyRecord({ v: 1, kind: "block", account, target: key(), signer, target_no: 2, signer_no: 1, signed_at: stamp(HOUR), nonce: newRecordId() }, kp.privateKey);
  if (block.kind !== "block") throw new Error("Expected a signed block fixture");
  expect(SafetyLog.open(active).wait({ record: block, got: "mailbox", signer_removed: false })).toBe(true);
  await queue(active);
  expect(JSON.parse(bytes(active, "restamp.json"))).toMatchObject({ base: stamp(HOUR) });
  closed.stop();
});

posix.each([
  ["r1 MEDIUM: confirmation refuses a newly conflicting sibling binding", "sibling_binding", /bind.*two accounts/i],
  ["r1 LOW: confirmation cannot overwrite a newer on-disk journal", "journal", /journal/i],
  ["confirmation refuses a pending binding to a different account without writing the journal", "pending_binding", /pending.*bind/i],
] as const)("%s", async (_name, kind, message) => {
  const [active, sibling] = pair();
  registry(active, kind === "pending_binding" ? row(FUTURE, key(), id, account) : row());
  if (kind === "sibling_binding") put(active, "account-pc.json", pcState({ account, bind_id: "a".repeat(32) }));
  start(active, kind === "journal" ? undefined : sibling);
  const confirm = await previewConfirm(active);
  if (kind === "sibling_binding") put(sibling, "account-pc.json", pcState({ account: "other_account", bind_id: "b".repeat(32) }));
  if (kind === "journal") DeviceJournal.open(active).append({ kind: "account", how: "independent audit", key: null, no: null, row: null, by: "pc", account: null, label: "independent audit" });
  if (kind === "pending_binding") put(sibling, "account-pc.json", pcState({ account: "other_account", bind_id: "f".repeat(32), pending: true }, { key: key(), list_key: null }));
  const journalPath = join(active, "device-journal.json");
  const beforeJournal = existsSync(journalPath) ? readFileSync(journalPath, "utf8") : null;
  expect(await askRecovery(active, { act: "restamp", confirm })).toMatchObject({ error: expect.stringMatching(message) });
  if (kind !== "sibling_binding") expect(existsSync(journalPath) ? readFileSync(journalPath, "utf8") : null).toBe(beforeJournal);
  expect(pending(active)).toBe(false);
});

posix.each([false, true])("r1 MEDIUM: audit is already on disk when archiving a plan; refuse=%p", async (invalidated) => {
  const active = await queuedSingle();
  if (invalidated) tombstones(active, tomb(key(), stamp(HOUR), "late-removal"));
  const label = invalidated ? "restamp refused" : "restamp applied";
  const archive = join(active, invalidated ? "restamp-refused.json" : "restamp-done.json");
  let recorded = false;
  await withRename((from, to, next) => { if (to === archive) recorded = bytes(active, "device-journal.json").includes(label); next(from, to); }, () => start(active));
  expect([recorded, existsSync(archive)]).toEqual([true, true]);
});

posix("r1 MEDIUM: Windows startup does not consume or alter a queued plan", async () => {
  const active = await queuedSingle();
  const before = bytes(active, "restamp.json");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "win32" });
  try { expect(start(active).devices.failsClosed).toBe(true); } finally { Object.defineProperty(process, "platform", platform); }
  expect(bytes(active, "restamp.json")).toBe(before);
  expect(bytes(active, "devices.json")).toContain(FUTURE);
});

posix("r1 LOW: a new own timestamp invalidates the plan without losing the new value", async () => {
  const first = row();
  const active = await queuedSingle(first);
  registry(active, first, row(stamp(2 * DAY + 5), key(), other));
  const before = bytes(active, "devices.json");
  expect([start(active).devices.failsClosed, bytes(active, "devices.json"), has(active, "restamp-refused.json")]).toEqual([true, before, true]);
  await queue(active);
});

posix("r1 HIGH 3b: rollback does not overwrite a value that the plan never wrote", async () => {
  const [first, second] = [row(), row(REVOKED, key(), other)];
  const active = await queuedSingle(first, second);
  const independent = stamp(2 * DAY + 8);
  registry(active, { ...first, created_at: stamp(1) }, { ...second, created_at: independent });
  expect([start(active).devices.failsClosed, registered(active).map((d) => d.created_at)]).toEqual([true, [FUTURE, independent]]);
});

posix("r1 MEDIUM: the startup plan is read before the sibling identity and relay state", async () => {
  const [active, sibling] = pair();
  registry(active, row());
  await startQueueStop(active, sibling);
  const watch = spyOn(fs, "readFileSync");
  let reads: unknown[];
  try { start(active, sibling); reads = watch.mock.calls.map(([p]) => p); } finally { watch.mockRestore(); }
  const plan = reads.indexOf(join(active, "restamp.json"));
  expect({ planSeen: plan >= 0, identityAfter: reads.indexOf(join(sibling, "relay", "identity.json")) > plan, relayAfter: reads.indexOf(join(active, "relay", "pairing-window.json")) > plan })
    .toEqual({ planSeen: true, identityAfter: true, relayAfter: true });
});

posix("r2 H2a: a future own time in the sibling ledger closes admission but permits recovery", async () => {
  const [active, sibling] = pair();
  registry(active, row(stamp(-HOUR)));
  put(sibling, "account-removed.json", { v: 1, markers: [], revokes: [revoke(key(), REVOKED)], unrevokes: [] });
  const closed = start(active, sibling);
  expect({ closed: closed.devices.failsClosed, reason: closed.devices.accountError }).toEqual({ closed: true, reason: expect.stringMatching(/time.*future/i) });
  await queue(active);
});

posix("r2 H2b: both ledgers hold both standing denials before tombstone publication", async () => {
  const [active, sibling] = pair();
  const paired = row(), k = paired.relay_public_key;
  registry(active, paired);
  tombstones(active, tomb(k, REVOKED));
  tombstones(sibling, tomb(k, stamp(HOUR), "service-removal"));
  await startQueueStop(active, sibling);
  const publications = new Set<string>();
  const projections = [active, sibling].map((f) => join(f, "account-tombstones.json"));
  await withRename((from, to, next) => {
    if (typeof to === "string" && projections.includes(to) && readFileSync(from, "utf8").includes("service-removal")) {
      for (const f of [active, sibling]) {
        const ledger = RemovalEvidence.open(f, SafetyLog.open(f));
        expect(ledger.standingRevokes(k)).toContainEqual({ ...revoke(k, stamp(HOUR + 2)), legacy_time: true, untrusted_time: true });
        expect(ledger.standingMarkers(k).flatMap(({ standing }) => standing.map(({ id }) => id))).toContain("service-removal");
      }
      publications.add(to);
    }
    next(from, to);
  }, () => start(active, sibling));
  expect(publications).toEqual(new Set(projections));
});

posix.each(["origin", "sibling"] as const)("r2 H3a: a missing %s cannot terminate a partial two-folder rewrite", async (missing) => {
  const { active, sibling } = await queuedPair(true);
  expect(failRename(join(sibling, "account-tombstones.json"), () => start(active, sibling).stop())).toBe(true);
  expect(registered(sibling)[0]?.created_at).toBe(stamp(1));
  const moved = join(dir(), "missing");
  const [unavailableDir, availableDir] = missing === "origin" ? [active, sibling] : [sibling, active];
  renameSync(unavailableDir, moved);
  try {
    const unavailable = start(availableDir);
    expect(unavailable.devices.failsClosed).toBe(true);
    unavailable.stop();
    const origin = missing === "origin" ? moved : active;
    expect([has(origin, "restamp-refused.json"), pending(origin) || has(origin, "restamp-rollback.json")]).toEqual([false, true]);
  } finally { renameSync(moved, unavailableDir); }
  expect(start(active, sibling).devices.failsClosed).toBe(true);
  for (const f of [active, sibling]) { expect(registered(f)[0]?.created_at).toBe(FUTURE); expect(bytes(f, "account-tombstones.json")).toContain(REVOKED); }
});

posix("r2 H3b: an independent non-future value keeps both startup directions closed until confirmed", async () => {
  const { active, sibling, first } = await queuedPair();
  for (const f of [active, sibling]) registry(f, { ...first, created_at: stamp(-HOUR) });
  const initial = start(active, sibling);
  expect(initial.devices.failsClosed).toBe(true);
  initial.stop();
  const before = [active, sibling].map((f) => bytes(f, "devices.json"));
  const next = start(sibling, active);
  expect([next.devices.failsClosed, [active, sibling].map((f) => bytes(f, "devices.json"))]).toEqual([true, before]);
  await queue(sibling);
  next.stop();
  expect(start(active, sibling).devices.failsClosed).toBe(false);
});

posix("r2 H3c: a local-only approved repair does not involve a foreign sibling", async () => {
  const [active, foreign] = pair();
  loadRelayIdentity(active);
  loadRelayIdentity(foreign);
  registry(active, row());
  registry(foreign, row(REVOKED));
  const before = bytes(foreign, "devices.json");
  await startQueueStop(active, foreign);
  const repaired = start(active, foreign);
  expect({ err: repaired.devices.accountError, closed: repaired.devices.failsClosed, foreign: bytes(foreign, "devices.json") }).toEqual({ err: null, closed: false, foreign: before });
});

posix("r2 H3d: ordinary journal trimming does not evict a pending approval", async () => {
  const active = dir();
  registry(active, row());
  const closed = start(active);
  await queue(active);
  for (let i = 0; i < 1_000; i++) closed.devices.journalEvent({ kind: "account", how: "owner action", key: null, no: null, row: null, by: "pc", account: null, label: `action ${i}` });
  expect(DeviceJournal.open(active).entries().some((e) => e.how === "restamp asked")).toBe(false);
  closed.stop();
  expect([start(active).devices.accountError, has(active, "restamp-done.json")]).toEqual([null, true]);
});

posix.each([false, true])("r2 M2: a row disagreeing with its binding refuses the repair; after queue=%p", async (queued) => {
  const active = dir();
  const first = row(FUTURE, key(), id, account);
  registry(active, first);
  put(active, "account-pc.json", pcState({ account, bind_id: "a".repeat(32) }));
  const running = start(active);
  const confirm = await previewConfirm(active);
  if (queued) { expect(await askRecovery(active, { act: "restamp", confirm })).toMatchObject({ queued: true }); running.stop(); }
  registry(active, { ...first, account: "other_account" });
  if (queued) {
    expect([start(active).devices.failsClosed, registered(active)[0]?.created_at, has(active, "restamp-done.json")]).toEqual([true, FUTURE, false]);
  } else {
    expect(await askRecovery(active, { act: "restamp", confirm })).toMatchObject({ error: expect.stringMatching(/bind|member/i) });
    expect(pending(active)).toBe(false);
  }
});

posix("r2 M3: a trusted retryable clock refusal is audited once before returning", async () => {
  const active = await queuedSingle();
  setSystemTime(NOW - 2 * DAY);
  for (let attempt = 0; attempt < 2; attempt++) {
    const refused = start(active);
    expect(refused.devices.accountError).toContain("too far behind");
    refused.stop();
    expect(pending(active)).toBe(true);
  }
  expect(refusalsOf(active)).toEqual([expect.stringContaining("too far behind")]);
});

posix("r3 H2b: a journal-ended pairing cannot end the sibling's local Revoke", () => {
  const [active, sibling] = pair();
  const paired = row(stamp(-HOUR)), k = paired.relay_public_key;
  put(active, "account-pc.json", { v: 1, next_admit: 32 });
  const running = start(active);
  running.devices.journalEvent({ kind: "remove", how: "pc", key: k, no: null, row: paired.id, label: paired.label, by: "pc", account: null });
  running.stop();
  registry(active, paired);
  tombstones(sibling, tomb(k, stamp(-DAY)));
  const restarted = start(active, sibling), denied = revoke(k, stamp(-DAY));
  expect({ keyOut: !restarted.devices.hasKey(k), standing: RemovalEvidence.open(active, null).standingRevokes(k), ended: evidence(active)?.unrevokes.some((u) => u.revoke === denied.id) })
    .toEqual({ keyOut: true, standing: [{ ...denied, legacy_time: true }], ended: false });
});

posix("r3 H2a: without a plan the previous identity's listed time is ignored like ordinary startup", () => {
  const foreignIdentity = loadRelayIdentity(dir()).server_id, k = key();
  const startWithList = (withSibling: boolean) => {
    const active = dir();
    loadRelayIdentity(active);
    put(active, "account-devices.json", listedDevice(foreignIdentity, k, "Previous phone"));
    const { devices } = start(active, withSibling ? dir() : undefined);
    return { closed: devices.failsClosed, reason: devices.accountError, rows: JSON.parse(bytes(active, "account-devices.json")).devices };
  };
  const normal = startWithList(false);
  expect(normal).toEqual({ closed: false, reason: null, rows: [] });
  expect(startWithList(true)).toEqual(normal);
});

posix("r3 H3c: a malformed plan for a provably foreign PC does not close this PC", () => {
  const [active, foreign] = pair();
  loadRelayIdentity(active);
  loadRelayIdentity(foreign);
  writeFileSync(join(foreign, "restamp.json"), "{broken", { mode: 0o600 });
  const normal = start(active);
  expect(normal.devices.accountError).toBeNull();
  normal.stop();
  const restarted = start(active, foreign);
  expect({ closed: restarted.devices.failsClosed, reason: restarted.devices.accountError, foreign: bytes(foreign, "restamp.json") }).toEqual({ closed: false, reason: null, foreign: "{broken" });
});

posix.each([false, true])("r3 M2: a pending link gets the ordinary sibling binding verdict; after queue=%p", async (queued) => {
  const [[active, sibling], [control, controlSibling]] = [pair(), pair()];
  const first = row(FUTURE, key(), id, account);
  const binding = { account, bind_id: "a".repeat(32) };
  const [bound, unbound, pendingBinding] = [pcState(binding, { key: first.relay_public_key, list_key: null }), pcState(null), pcState({ ...binding, pending: true }, { key: first.relay_public_key, list_key: null })];
  registry(control, { ...first, created_at: stamp(-HOUR) });
  put(control, "account-pc.json", pendingBinding);
  put(controlSibling, "account-pc.json", unbound);
  const ordinary = start(control, controlSibling);
  expect(ordinary.devices.accountError).toContain("binds it to no account");
  ordinary.stop();

  registry(active, first);
  put(active, "account-pc.json", bound);
  put(sibling, "account-pc.json", unbound);
  const running = start(active, sibling);
  const confirm = await previewConfirm(active);
  if (queued) { expect(await askRecovery(active, { act: "restamp", confirm })).toMatchObject({ queued: true }); running.stop(); }
  put(active, "account-pc.json", pendingBinding);
  put(sibling, "account-pc.json", unbound);
  if (queued) {
    const before = bytes(active, "devices.json");
    expect(start(active, sibling).devices.accountError).toContain("binds it to no account");
    expect([bytes(active, "devices.json"), pending(active)]).toEqual([before, true]);
  } else {
    expect(await askRecovery(active, { act: "restamp", confirm })).toMatchObject({ error: expect.stringContaining("binds it to no account") });
    expect(pending(active)).toBe(false);
  }
});

posix("r3 L9b: changing a folder's filesystem device number does not invalidate its approved repair", async () => {
  const { active, sibling } = await queuedPair();
  const ids = [active, sibling].map((f) => { expect(statSync(join(f, "restamp-folder-id.json")).mode & 0o777).toBe(0o600); return bytes(f, "restamp-folder-id.json"); });
  expect([ids.every((v) => /^[0-9a-f]{32}$/.test(JSON.parse(v))), new Set(ids).size]).toEqual([true, 2]);
  const stat = fs.statSync;
  const hook = spyOn(fs, "statSync").mockImplementation(((...args: Parameters<typeof stat>) => {
    const result = stat(...args);
    if (result && (args[0] === active || args[0] === sibling)) result.dev = typeof result.dev === "bigint" ? result.dev + 1n : result.dev + 1;
    return result;
  }) as typeof stat);
  try {
    expect([start(active, sibling).devices.accountError, has(active, "restamp-done.json")]).toEqual([null, true]);
    for (const f of [active, sibling]) expect(registered(f)[0]?.created_at).toBe(stamp(1));
    expect([active, sibling].map((f) => bytes(f, "restamp-folder-id.json"))).toEqual(ids);
  } finally { hook.mockRestore(); }
});

posix("r3 L9b: a changed relay identity does not inherit the folder's approved repair", async () => {
  const active = dir();
  loadRelayIdentity(active);
  registry(active, row());
  await startQueueStop(active);
  const before = bytes(active, "devices.json");
  rotateRelayIdentity(active);
  expect(start(active).devices.accountError).toContain("relay identity changed");
  expect([bytes(active, "devices.json"), pending(active)]).toEqual([before, true]);
});

posix("without a plan, an unreadable sibling gates the registry, not the whole account, also on standalone restart", () => {
  const [active, sibling] = pair();
  writeFileSync(join(sibling, "devices.json"), "{broken", { mode: 0o600 });
  for (const candidate of [sibling, undefined]) {
    const running = start(active, candidate);
    expect({ registryGated: running.devices.gated, accountClosed: running.devices.failsClosed }).toEqual({ registryGated: true, accountClosed: false });
    running.stop();
  }
  expect(JSON.parse(bytes(active, "devices.json"))).toMatchObject({ placeholder: true, devices: [] });
});

posix("an approved restamp refuses an unreadable sibling registry without publishing a repair", async () => {
  const [active, sibling] = pair();
  registry(active, row());
  await startQueueStop(active, sibling);
  writeFileSync(join(sibling, "devices.json"), "{broken", { mode: 0o600 });
  const files = ["devices.json", "account-pc.json", "account-devices.json", "account-log.json", "account-removed.json",
    "account-tombstones.json", "account-tombstones.pending.json", "restamp.json", "restamp-participant.json", "restamp-rollback.json", "restamp-done.json", "restamp-refused.json"];
  const repairState = () => [active, sibling].flatMap((f) => files.map((file) => (has(f, file) ? bytes(f, file) : null)));
  const before = repairState();
  const refused = start(active, sibling);
  expect([refused.devices.failsClosed, repairState()]).toEqual([true, before]);
  expect(refused.devices.accountError).toContain(join(sibling, "devices.json"));
  expect(refusalsOf(active)).toEqual([expect.stringContaining(join(sibling, "devices.json"))]);
});

posix.each(["preview", "confirmation", "replay"] as const)("restamp %s refuses two accounts that only disagree after the registries merge", async (phase) => {
  const [active, sibling] = pair();
  const future = row();
  registry(active, future);
  const running = start(active, sibling);
  const introduce = () => {
    for (const f of [active, sibling]) put(f, "account-pc.json", { v: 1, next_admit: 32 });
    registry(active, future, row(stamp(-HOUR), key(), other, account));
    registry(sibling, future, row(stamp(-HOUR), key(), "d".repeat(16), "other_account"));
  };
  const disagreement = expect.stringMatching(/devices name.*account/i);
  if (phase === "preview") { introduce(); expect(await askRecovery(active, { act: "restamp" })).toMatchObject({ error: disagreement }); return; }
  const confirm = await previewConfirm(active);
  if (phase === "confirmation") {
    introduce();
    expect(await askRecovery(active, { act: "restamp", confirm })).toMatchObject({ error: disagreement });
    expect(pending(active)).toBe(false);
    return;
  }
  expect(await askRecovery(active, { act: "restamp", confirm })).toMatchObject({ queued: true });
  running.stop();
  introduce();
  expect([start(active, sibling).devices.accountError, registered(active)[0]?.created_at, has(active, "restamp-done.json")]).toEqual([disagreement, FUTURE, false]);
});

posix.each([false, true])("restamp keeps the working phone when ordinary merge drops conflicting twins; imported copy became native=%p", async (becameNative) => {
  const [active, sibling] = pair();
  const phone = row(FUTURE, key(), id, account);
  registry(active, phone);
  await startQueueStop(active, sibling);
  const twin = row(stamp(-HOUR), key(), other, "other_account");
  registry(active, phone, twin);
  registry(sibling, ...(becameNative ? [phone] : registered(sibling)), { ...twin, relay_public_key: key() });
  const restarted = start(active, sibling);
  if (becameNative) {
    expect([restarted.devices.failsClosed, has(active, "restamp-refused.json"), registered(sibling).find((d) => d.id === phone.id)?.created_at]).toEqual([true, true, FUTURE]);
    return;
  }
  expect({ err: restarted.devices.accountError, has: restarted.devices.hasKey(phone.relay_public_key), ids: registered(active).map((d) => d.id) }).toEqual({ err: null, has: true, ids: [phone.id] });
});

posix("a promoted list row cannot close the clock gate on its working paired phone", () => {
  const [active, sibling] = pair();
  const { server_id } = loadRelayIdentity(active);
  const phone = row(stamp(-HOUR), key(), id, account);
  registry(sibling, phone);
  put(active, "account-devices.json", listedDevice(server_id, phone.relay_public_key, "Phone"));
  const { devices } = start(active, sibling);
  expect({ err: devices.accountError, has: devices.hasKey(phone.relay_public_key), rows: JSON.parse(bytes(active, "account-devices.json")).devices }).toEqual({ err: null, has: true, rows: [] });
});
