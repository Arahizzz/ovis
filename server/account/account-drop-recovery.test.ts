import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { accountDeviceId, newRecordId, signAccountRecord } from "../../shared/account-records.ts";
import { parseAccountDevicesFile } from "../../shared/account-snapshot.ts";
import { privateStateFs, writePrivateState } from "../private-state.ts";
import { bounded, relayConnection, relayFixture } from "../relay/test-helpers.ts";
import { ACCOUNT_DEVICES_FILE } from "./account-devices.ts";
import { keyOf } from "./account-devices.test-helpers.ts";
import { DeviceJournal, JOURNAL_FILE, JOURNAL_MAX } from "./device-journal.ts";
import { ACCOUNT, createListedPc } from "./listed-pc.test-helpers.ts";
import { applyAccountRecords } from "./records.ts";
import { askRecovery } from "./recovery.ts";
import { REMOVAL_FILE, RemovalEvidence } from "./removal-evidence.ts";

const closes: (() => void)[] = [];
afterEach(() => { for (const close of closes.splice(0)) close(); });
const listedPc = () => createListedPc(close => closes.push(close));
const rows = (dir: string) => parseAccountDevicesFile(JSON.parse(readFileSync(join(dir, ACCOUNT_DEVICES_FILE), "utf8"))).devices;
const drops = (dir: string) => DeviceJournal.open(dir).entries().filter(e => e.kind === "drop")
  .map(({ kind, how, key, row, account }) => ({ kind, how, key, row, account }));
const startOffline = (dir: string) => relayFixture(false, { stateDir: dir, accountOpensAll: true, accountService: { url: "off" } });

function restartOffline(dir: string) {
  const restarted = startOffline(dir);
  restarted.app.stop();
  return restarted.app.context.services.devices;
}

function failReplacement(path: string, containing?: string) {
  const rename = privateStateFs.renameSync;
  return spyOn(privateStateFs, "renameSync").mockImplementation((from, to) => {
    if (to === path && (containing === undefined || readFileSync(from, "utf8").includes(containing))) throw new Error("replacement failed");
    rename(from, to);
  });
}

async function withFault<T>(path: string, fn: () => T | Promise<T>, containing?: string): Promise<T> {
  const fault = failReplacement(path, containing);
  try { return await fn(); } finally { fault.mockRestore(); }
}

async function leave({ fixture, device, serverId }: Awaited<ReturnType<typeof listedPc>>) {
  const record = await signAccountRecord({ v: 1, kind: "remove", account: ACCOUNT, signer: device.publicKey,
    key: device.publicKey, id: newRecordId(), issued_at: new Date().toISOString() }, device.keys.privateKey);
  return applyAccountRecords(fixture.app.context.services.devices, [record], serverId);
}

async function liveListedPc() {
  const pc = await listedPc();
  const dir = pc.fixture.stateDir;
  const path = join(dir, ACCOUNT_DEVICES_FILE);
  pc.fixture.app.stop();
  const file = parseAccountDevicesFile(JSON.parse(readFileSync(path, "utf8")));
  writePrivateState(path, { ...file, devices: file.devices.map(row => ({ ...row, state: "live" as const, hold_until: null })) });
  return { ...pc, dir, path, intent: join(dir, "revoke-all.json") };
}

async function expectAuthFailed(dir: string, serverId: string, device: Awaited<ReturnType<typeof listedPc>>["device"]) {
  const restarted = startOffline(dir);
  closes.push(() => restarted.close());
  const link = await relayConnection(restarted, { serverId });
  expect(await link.auth(device).then(() => "auth_ok", async () => await bounded(link.serverError))).toBe("auth_failed");
}

async function startFailedRevokeAll() {
  const pc = await liveListedPc();
  const live = startOffline(pc.dir).app;
  try {
    await withFault(join(pc.dir, REMOVAL_FILE), () => expect(() => live.context.services.devices.revokeAll()).toThrow("replacement failed"), pc.device.id);
  } finally { live.stop(); }
  return pc;
}

const RECOVERY_FILES = ["account-pc.json", REMOVAL_FILE, JOURNAL_FILE, "devices.json", "revoke-all.json", "account-tombstones.json"] as const;
const recoveryFiles = (dir: string) => Object.fromEntries(RECOVERY_FILES.map(n => {
  const p = join(dir, n);
  return [n, existsSync(p) ? readFileSync(p, "utf8") : null];
}));

function expectDropped(dir: string, device: { id: string; publicKey: string }, how: "revoke_all" | "remove") {
  expect(drops(dir).filter(e => e.row === device.id)).toEqual([{ kind: "drop", how, key: device.publicKey, row: device.id, account: ACCOUNT }]);
  expect(rows(dir)).toEqual([]);
  if (how === "revoke_all") {
    expect(RemovalEvidence.open(dir, null).standingRevokes(device.publicKey)).toHaveLength(1);
    expect(existsSync(join(dir, "revoke-all.json"))).toBe(false);
  }
}

test("P8: an invalid listed count cannot finish recovery with a missing registry", async () => {
  const { fixture } = await listedPc();
  const dir = fixture.stateDir;
  fixture.app.stop();
  rmSync(join(dir, ACCOUNT_DEVICES_FILE));
  const intent = join(dir, "revoke-all.json");
  writePrivateState(intent, { id: "fixture", by: "pc", at: new Date().toISOString(), rows: [], listed: "1" });
  expect(restartOffline(dir).failsClosed).toBe(true);
  expect(existsSync(intent)).toBe(true);
});

test.each(["unreadable", "missing"] as const)("T41/S19/P8/P10: %s listed registry during Revoke-all recovery keeps intent and denies sign-in once restored", async mode => {
  const { dir, path, device, serverId } = await startFailedRevokeAll();
  if (mode === "unreadable") {
    const before = recoveryFiles(dir);
    chmodSync(path, 0o000);
    let strict = false;
    let files: Record<string, string | null> = {};
    try {
      const app = startOffline(dir).app;
      strict = app.context.services.devices.failsClosed;
      app.stop();
      files = recoveryFiles(dir);
    } finally { chmodSync(path, 0o600); }
    expect({ strict, files }).toEqual({ strict: true, files: before });
    restartOffline(dir);
    expectDropped(dir, device, "revoke_all");
  } else {
    const saved = readFileSync(path, "utf8");
    rmSync(path);
    restartOffline(dir);
    writeFileSync(path, saved, { mode: 0o600 });
  }
  await expectAuthFailed(dir, serverId, device);
});

test.each(["unparseable", "missing"] as const)("T41/S19/P8/P10: a new Revoke-all while listed registry is %s keeps intent and denies sign-in once restored", async mode => {
  const { dir, path, intent, device, member, serverId } = await liveListedPc();
  const original = readFileSync(path, "utf8");
  expect(existsSync(intent)).toBe(false);
  if (mode === "unparseable") writeFileSync(path, "{");
  else rmSync(path);
  const broken = startOffline(dir).app;
  try {
    if (mode === "unparseable") {
      expect(broken.context.services.devices.failsClosed).toBe(true);
      if (process.platform === "win32") expect(broken.context.services.devices.revokeAll()).toEqual([member.id]);
      else expect(await askRecovery(dir, { act: "revoke_all" })).toEqual({ revoked: 1 });
    } else {
      expect(broken.context.services.devices.revokeAll()).toEqual([member.id]);
      expect(broken.context.services.devices.failsClosed).toBe(true);
    }
    expect(broken.context.services.devices.list(null)).toEqual([]);
    expect(existsSync(intent)).toBe(true);
    if (mode === "missing") {
      writeFileSync(path, original, { mode: 0o600 });
      expect(broken.context.services.devices.revokeAll()).toEqual([]);
      expect(existsSync(intent)).toBe(true);
    }
  } finally { broken.stop(); }
  if (mode === "unparseable") writeFileSync(path, original, { mode: 0o600 });
  await expectAuthFailed(dir, serverId, device);
  expect(RemovalEvidence.open(dir, null).standingRevokes(device.publicKey)).toHaveLength(1);
});

test("T70: replaying the deferred listed denial does not revoke a later whole-read admission", async () => {
  const { fixture, service, device, serverId } = await listedPc();
  const dir = fixture.stateDir;
  const [path, intent] = [join(dir, ACCOUNT_DEVICES_FILE), join(dir, "revoke-all.json")];
  fixture.app.stop();
  const old = readFileSync(path, "utf8");
  rmSync(path);
  const missing = startOffline(dir).app;
  let deferred: string;
  try {
    missing.context.services.devices.revokeAll();
    deferred = readFileSync(intent, "utf8");
  } finally { missing.stop(); }

  writeFileSync(path, old);
  const online = relayFixture(false, { stateDir: dir, accountOpensAll: true, accountService: { url: "https://account.test", fetch: service.fetch } });
  const newer = keyOf("later-listed");
  const id = accountDeviceId(serverId, newer);
  try {
    const { devices, accountMailbox } = online.app.context.services;
    const owner = keyOf("later-owner");
    const paired = devices.pairRelay(devices.startPairing().code, "Owner", owner)!;
    devices.linkAccountKey(paired.device.id, owner, owner, ACCOUNT);
    service.registerDevice(ACCOUNT, newer, "New tablet");
    expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    expect(rows(dir).map(r => r.id)).toEqual([id]);
  } finally { online.app.stop(); }

  writeFileSync(intent, deferred);
  expect(restartOffline(dir).account()).toBe(ACCOUNT);
  expect(rows(dir).map(r => r.id)).toEqual([id]);
  const evidence = RemovalEvidence.open(dir, null);
  expect(evidence.standingRevokes(newer)).toEqual([]);
  expect(evidence.standingRevokes(device.publicKey)).toHaveLength(1);
});

test.each(["unallocated sequence", "transfer points to admission"] as const)("T41/S19/P8/P10: a contradictory drop receipt preserves the registry (%s)", async damage => {
  const { fixture, device } = await listedPc();
  const dir = fixture.stateDir;
  const [journalPath, evidencePath] = [join(dir, JOURNAL_FILE), join(dir, REMOVAL_FILE)];
  const unalloc = damage === "unallocated sequence";
  await withFault(unalloc ? journalPath : evidencePath, () => expect(() => fixture.app.context.services.devices.revoke(device.id)).toThrow("replacement failed"), unalloc ? undefined : '"journalled"');
  fixture.app.stop();
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  if (unalloc) {
    const evidence = JSON.parse(readFileSync(evidencePath, "utf8"));
    expect(evidence.row_drops).toMatchObject([{ row: device.id, how: "revoke" }]);
    evidence.row_drops[0].journalled = journal.next_seq;
    writeFileSync(evidencePath, JSON.stringify(evidence));
  } else {
    expect(journal.last_row_drop).toMatchObject({ row: device.id, how: "revoke" });
    const admit = DeviceJournal.open(dir).entries().find(e => e.kind === "admit" && e.row === device.id)!;
    journal.last_row_drop.journalled = admit.seq;
    writeFileSync(journalPath, JSON.stringify(journal));
  }
  const before = readFileSync(evidencePath, "utf8");
  expect(restartOffline(dir).failsClosed).toBe(true);
  expect(rows(dir).map(r => r.id)).toEqual([device.id]);
  expect(JSON.parse(readFileSync(evidencePath, "utf8"))).toEqual(JSON.parse(before));
});

test("T41/S19/P8/P10: an unwritable drop receipt starts strict and retries the original sequence", async () => {
  const { fixture, device, member } = await listedPc();
  const dir = fixture.stateDir;
  const journalPath = join(dir, JOURNAL_FILE);
  const fault = failReplacement(join(dir, REMOVAL_FILE), '"journalled"');
  try {
    expect(() => fixture.app.context.services.devices.revoke(device.id)).toThrow("replacement failed");
    fixture.app.stop();
    const written = DeviceJournal.open(dir).entries().at(-1);
    expect(written).toMatchObject({ kind: "drop", how: "revoke", row: device.id });
    const before = readFileSync(journalPath, "utf8");
    const strict = restartOffline(dir);
    expect(strict.list(null).map(r => r.id)).toContain(member.id);
    expect(strict.sessionRow(member.id)).toBeNull();
    expect(strict.accountError).not.toBeNull();
    expect(rows(dir).map(r => r.id)).toEqual([device.id]);
    fault.mockRestore();
    const { app } = startOffline(dir);
    try {
      const repaired = app.context.services.devices;
      expect(repaired.accountError).toBeNull();
      expect(repaired.sessionRow(member.id)?.key).toBe(member.publicKey);
      expect(repaired.catchingUp(member.id, false)).toBe(true);
      app.context.services.catchUp?.wholeRead();
      expect(repaired.catchingUp(member.id, false)).toBe(false);
      expect(repaired.sessionRow(member.id)?.key).toBe(member.publicKey);
    } finally { app.stop(); }
    expect(rows(dir)).toEqual([]);
    expect(JSON.parse(readFileSync(join(dir, REMOVAL_FILE), "utf8")).row_drops).toMatchObject([{ row: device.id, journalled: written?.seq }]);
    expect(readFileSync(journalPath, "utf8")).toBe(before);
  } finally { fault.mockRestore(); }
});

test.each(["identity reset", "local Revoke"] as const)("P8/T41/P10: pending Revoke-all owns the listed row before %s", async action => {
  const { fixture, device } = await listedPc();
  const dir = fixture.stateDir;
  const { devices, relay } = fixture.app.context.services;
  await withFault(join(dir, REMOVAL_FILE), () => expect(() => devices.revokeAll()).toThrow("replacement failed"), device.id);
  expect(existsSync(join(dir, "revoke-all.json"))).toBe(true);
  expect(rows(dir).map(r => r.id)).toEqual([device.id]);
  expect(RemovalEvidence.open(dir, null).standingRevokes(device.publicKey)).toEqual([]);
  if (action === "identity reset") await relay.resetIdentity();
  else devices.revoke(device.id);
  fixture.app.stop();
  restartOffline(dir);
  restartOffline(dir);
  expectDropped(dir, device, "revoke_all");
});

test.each(["identity reset", "journalled Revoke-all"] as const)("P8/T41/P10/T44: %s preserves a signed leave's pending drop", async action => {
  const pc = await listedPc();
  const { fixture, device } = pc;
  const dir = fixture.stateDir;
  await withFault(join(dir, JOURNAL_FILE), async () => expect(leave(pc)).rejects.toThrow("replacement failed"));
  expect(rows(dir).map(r => r.id)).toEqual([device.id]);
  expect(drops(dir)).toEqual([]);
  if (action === "identity reset") await fixture.app.context.services.relay.resetIdentity();
  else fixture.app.context.services.devices.revokeAll();
  fixture.app.stop();
  restartOffline(dir);
  restartOffline(dir);
  expectDropped(dir, device, "remove");
});

test.each(["last listed row", "still-listed sibling"] as const)("P8/T41/P10: leave then Revoke-all during one outage (%s)", async scenario => {
  const pc = await listedPc();
  const { fixture, device, serverId, service } = pc;
  const { accountMailbox, devices } = fixture.app.context.services;
  const dir = fixture.stateDir;
  const siblingKey = keyOf("sibling");
  const sibling = accountDeviceId(serverId, siblingKey);
  const expected = [{ kind: "drop" as const, how: "remove", key: device.publicKey, row: device.id, account: ACCOUNT }];
  if (scenario === "still-listed sibling") {
    service.registerDevice(ACCOUNT, siblingKey, "Sibling");
    expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    expected.push({ kind: "drop", how: "revoke_all", key: siblingKey, row: sibling, account: ACCOUNT });
  }
  await withFault(join(dir, JOURNAL_FILE), async () => {
    await expect(leave(pc)).rejects.toThrow("replacement failed");
    try { devices.revokeAll(); } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("replacement failed")) throw error;
    }
    expect(rows(dir).map(r => r.id)).toEqual(expected.map(e => e.row));
    expect(drops(dir)).toEqual([]);
  });
  fixture.app.stop();
  restartOffline(dir);
  restartOffline(dir);
  expect(drops(dir).filter(e => e.row === device.id || e.row === sibling)).toEqual(expected);
  expect(rows(dir)).toEqual([]);
});

test("P8/T41/P10: offline Revoke recovery allocates no new drop after the original is trimmed", async () => {
  const { fixture, device, member } = await listedPc();
  const dir = fixture.stateDir;
  await withFault(join(dir, ACCOUNT_DEVICES_FILE), () => expect(() => fixture.app.context.services.devices.revoke(device.id)).toThrow("replacement failed"));
  expect(rows(dir).map(r => r.id)).toEqual([device.id]);
  const original = DeviceJournal.open(dir).entries().at(-1);
  expect(original).toMatchObject({ kind: "drop", how: "revoke", row: device.id });
  fixture.app.stop();
  const path = join(dir, JOURNAL_FILE);
  const doc = JSON.parse(readFileSync(path, "utf8"));
  const link = { kind: "account", how: "link", key: member.publicKey, row: member.id, account: ACCOUNT, no: null, label: "", by: null } as const;
  const fill = Array.from({ length: JOURNAL_MAX - doc.entries.length - (doc.closed?.length ?? 0) }, (_, i) => ({
    ...link, seq: doc.next_seq + i, id: i.toString(16).padStart(32, "0"), at: new Date().toISOString(),
  }));
  writeFileSync(path, JSON.stringify({ ...doc, next_seq: doc.next_seq + fill.length, entries: [...doc.entries, ...fill] }));
  const journal = DeviceJournal.open(dir);
  for (let i = fill.length; i < JOURNAL_MAX; i++) journal.append(link);
  const retained = DeviceJournal.open(dir).entries();
  expect(retained[0]?.seq).toBe(doc.next_seq);
  expect(retained.some(e => e.id === original?.id)).toBe(false);
  restartOffline(dir);
  expect(rows(dir)).toEqual([]);
  expect(drops(dir).filter(e => e.row === device.id)).toEqual([]);
  expect(DeviceJournal.open(dir).entries().at(-1)?.seq).toBe(retained.at(-1)?.seq);
});
