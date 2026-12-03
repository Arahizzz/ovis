import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { newRecordId, signSafetyRecord, type BlockRecord } from "../../shared/account-records.ts";
import { tempTracker } from "../../shared/fs-test-helpers.ts";
import { DeviceStore } from "../devices.ts";
import { bounded, deferred } from "../relay/test-helpers.ts";
import { ADMISSION_FILE } from "./admission-order.ts";
import { DeviceJournal } from "./device-journal.ts";
import { phone, SERVER_ID, type Phone } from "./pairing.test-helpers.ts";
import { PcAccountState } from "./pc-binding.ts";
import { RemovalEvidence } from "./removal-evidence.ts";
import { SafetyLog } from "./safety-log.ts";

const ACCOUNT = "acct_1";
const dirs = tempTracker("ovis-block-apply-");
afterEach(() => dirs.cleanup());

function open(dir: string): DeviceStore {
  const log = SafetyLog.open(dir);
  return new DeviceStore(dir, null, null, { safety: log, pc: PcAccountState.open(dir), removals: RemovalEvidence.open(dir, log), journal: DeviceJournal.open(dir, () => log.ensureFile()) });
}
function pc() {
  const dir = dirs.make(), devices = open(dir);
  return { dir, devices, log: (devices as unknown as { safety: SafetyLog }).safety };
}
async function member(devices: DeviceStore): Promise<Phone & { id: string }> {
  const k = await phone();
  const id = devices.pairRelay(devices.startPairing().code, "Phone", k.spki)!.device.id;
  devices.linkAccountKey(id, k.spki, k.spki, ACCOUNT);
  return { ...k, id };
}
async function pairPc() {
  const base = pc();
  return { ...base, older: await member(base.devices), target: await member(base.devices) };
}
async function tripletPc() {
  const base = await pairPc();
  return { ...base, newer: await member(base.devices) };
}
async function migratedMembers() {
  const dir = dirs.make("ovis-block-migration-");
  const created = ["2026-10-01T00:00:00.000Z", "2026-10-02T00:00:00.000Z", "2026-10-03T00:00:00.000Z"];
  const [older, target, newer] = await Promise.all([phone(), phone(), phone()]);
  const rows = [older, target, newer].map((m, i) => ({
    id: `legacy-${i}`, relay_public_key: m.spki, account: ACCOUNT, created_at: created[i],
    label: `Phone ${i}`, role: "drive", token_hash: String(i).repeat(64), last_seen_at: null,
  }));
  writeFileSync(join(dir, "devices.json"), JSON.stringify({ gate_closed_at: created[0], devices: rows }), { mode: 0o600 });
  return { dir, devices: open(dir), older, target, newer: { ...newer, id: "legacy-2" } };
}
const block = (target: string, by: Phone, claims = { target_no: 9, signer_no: 1 }): Promise<BlockRecord> =>
  signSafetyRecord({ v: 1, kind: "block", account: ACCOUNT, target, ...claims, signer: by.spki, signed_at: new Date().toISOString(), nonce: newRecordId() }, by.keys.privateKey) as Promise<BlockRecord>;
const closes = (devices: DeviceStore, id: string) => { const seen = { closed: false }; devices.onRevoke(id, () => { seen.closed = true; }); return seen; };
async function signIn(devices: DeviceStore, row: Phone & { id: string }, serverId = SERVER_ID) {
  const nonce = crypto.getRandomValues(new Uint8Array(32));
  const signature = Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, row.keys.privateKey,
    Buffer.concat([Buffer.from("ovis-relay-auth/1"), nonce, Buffer.from(serverId)]))).toString("base64url");
  return devices.matchRelay(row.id, nonce, signature, serverId);
}

describe("blocks and freezes on the PC (P16, P21, T51)", () => {
  test("T51: a stored block receipt does not authenticate a different signature", async () => {
    const { devices, older: signer, target } = await pairPc();
    const record = await block(target.spki, signer);
    expect(await devices.applyBlock(record, "handed")).toMatchObject({ outcome: "applied" });
    expect(await devices.applyBlock({ ...record, signature: (await block(target.spki, signer)).signature }, "handed"))
      .toEqual({ outcome: "refused", id: record.id, reason: "record_invalid" });
  });

  test("T51: concurrent deliveries of one verified block share one receipt and one commit", async () => {
    const { devices, log, older: signer, target } = await pairPc();
    const record = await block(target.spki, signer), gen = devices.gen();
    const verifying = deferred<void>(), release = deferred<void>(), verify = crypto.subtle.verify.bind(crypto.subtle);
    let started = 0;
    const spy = spyOn(crypto.subtle, "verify").mockImplementation(async (...args) => { if (++started === 2) verifying.resolve(); await release.promise; return verify(...args); });
    const delivered = Promise.all([devices.applyBlock(record, "handed"), devices.applyBlock(record, "mailbox")]);
    try {
      await bounded(verifying.promise, 1000);
      release.resolve();
      const receipt = { outcome: "applied", id: record.id, n: 1 } as const;
      expect([await delivered, log.entries().length, devices.gen()]).toEqual([[receipt, receipt], 1, gen + 1]);
    } finally { release.resolve(); spy.mockRestore(); await delivered; }
  });

  test("P16: blocking the middle migrated row closes the newer relay session and refuses sign-in", async () => {
    const { dir, devices, older, target, newer } = await migratedMembers();
    expect(await signIn(devices, newer)).not.toBeNull();
    const session = closes(devices, newer.id);
    expect(await devices.applyBlock(await block(target.spki, older), "handed")).toMatchObject({ outcome: "applied" });
    expect([session.closed, await signIn(devices, newer), await signIn(open(dir), newer)]).toEqual([true, null, null]);
  });

  test("P23: an older migrated signer remains eligible after blocking a newer migrated key", async () => {
    const { devices, older, target } = await migratedMembers();
    expect(devices.admits(older.spki)).toBe(true);
    expect(await devices.applyBlock(await block(target.spki, older), "handed")).toMatchObject({ outcome: "applied" });
    expect(devices.admits(older.spki)).toBe(true);
  });

  test("P16: a newer key confirmed on the PC screen keeps its session and admission", async () => {
    const { devices, older, target } = await pairPc();
    const screen = await phone();
    const reserved = devices.redeemCode(devices.startPairing().code, "code", screen.spki);
    if (!reserved.ok) throw new Error(`Code reservation failed: ${reserved.reason}`);
    const row = devices.admitConfirmed({ codeId: reserved.codeId, key: screen.spki, label: "Screen", source: "screen" })!;
    const session = closes(devices, row.id);
    expect(await signIn(devices, { ...screen, id: row.id })).not.toBeNull();
    expect(await devices.applyBlock(await block(target.spki, older), "handed")).toMatchObject({ outcome: "applied" });
    expect([session.closed, devices.admits(screen.spki)]).toEqual([false, true]);
    expect(await signIn(devices, { ...screen, id: row.id })).not.toBeNull();
  });

  test("P8: a failed generation write refuses the block and its retry while strict", async () => {
    const { dir, devices, older, target, newer } = await tripletPc();
    const record = await block(target.spki, older), sessions = [closes(devices, target.id), closes(devices, newer.id)];
    const generation = devices.gen(), path = join(dir, ADMISSION_FILE);
    renameSync(path, `${path}.saved`);
    mkdirSync(path);
    expect(await devices.applyBlock(record, "handed")).toMatchObject({ outcome: "refused", id: record.id });
    expect([devices.gen(), devices.failsClosed, devices.sessionRow(older.id), sessions.map(s => s.closed)]).toEqual([generation, true, null, [true, true]]);
    expect(await devices.applyBlock(record, "mailbox")).toMatchObject({ outcome: "refused", id: record.id });
    rmSync(path, { recursive: true });
    renameSync(`${path}.saved`, path);
    const reopened = open(dir);
    expect(await reopened.applyBlock(record, "mailbox")).toMatchObject({ outcome: "applied", id: record.id });
    expect(reopened.gen()).toBe(generation + 1);
  });

  test("T51: one verified block marks the target and freezes only eligible newer rows without locking", async () => {
    const { devices, log, older, target, newer } = await tripletPc();
    const sessions = { target: closes(devices, target.id), newer: closes(devices, newer.id), older: closes(devices, older.id) };
    const record = await block(target.spki, older);
    expect(await devices.applyBlock(record, "handed")).toEqual({ outcome: "applied", id: record.id, n: 1 });
    expect([devices.has(target.id), devices.removedByAccount(target.spki), devices.has(newer.id), log.state().locked, sessions])
      .toEqual([false, true, true, false, { target: { closed: true }, newer: { closed: true }, older: { closed: false } }]);
    expect(await signIn(devices, newer)).toBeNull();
    expect(await signIn(devices, older)).not.toBeNull();
    expect([devices.admits((await phone()).spki), devices.admits(older.spki)]).toEqual([false, true]);
    expect(await devices.applyBlock(record, "mailbox")).toEqual({ outcome: "applied", id: record.id, n: 1 });
  });

  test("T51: an older or ambiguous duplicate prevents the entire unauthorized operation", async () => {
    const { devices, log, older: target, target: signer } = await pairPc();
    const second = devices.pairRelayApproved("New", target.spki, { path: "account", addedBy: signer.id })!;
    expect(await devices.applyBlock(await block(target.spki, signer), "handed")).toMatchObject({ outcome: "refused", reason: "signer_not_older" });
    expect([log.entries().length, devices.has(target.id) && devices.has(second.device.id)]).toEqual([0, true]);

    const [victim, late] = [await member(devices), await member(devices)];
    expect(await devices.applyBlock(await block(victim.spki, late, { target_no: 99, signer_no: 1 }), "handed")).toMatchObject({ outcome: "refused", reason: "signer_not_older" });
    expect(devices.has(victim.id)).toBe(true);
    expect(await devices.applyBlock(await block(victim.spki, await phone()), "handed")).toMatchObject({ outcome: "refused", reason: "signer_not_member" });
    const forged = { ...(await block(late.spki, victim)), signature: (await block(late.spki, victim)).signature };
    expect(await devices.applyBlock(forged, "handed")).toMatchObject({ outcome: "refused", reason: "record_invalid" });
    expect(log.entries()).toHaveLength(0);
  });

  test("T64: both row types lose affected streams in the apply turn even if a registry write fails", async () => {
    const { dir, devices, older, target } = await pairPc();
    const added = devices.pairRelayApproved("Added", (await phone()).spki, { path: "account", addedBy: older.id })!.device.id;
    const sessions = { target: closes(devices, target.id), added: closes(devices, added) };
    rmSync(join(dir, "devices.json"));
    mkdirSync(join(dir, "devices.json"));
    const record = await block(target.spki, older);
    expect(await devices.applyBlock(record, "handed")).toMatchObject({ outcome: "applied", id: record.id });
    expect([sessions, devices.sessionRow(target.id), devices.sessionRow(added)]).toEqual([{ target: { closed: true }, added: { closed: true } }, null, null]);
  });

  test("T66: a pre-admission block stales the staged read or sign-in before a stream opens", async () => {
    const { devices, older, target } = await pairPc();
    const verify = crypto.subtle.verify.bind(crypto.subtle), held = deferred<void>();
    const spy = spyOn(crypto.subtle, "verify").mockImplementation(async (alg, pub, sig, data) => {
      if (Buffer.from(data as ArrayBuffer).subarray(0, 17).toString() === "ovis-relay-auth/1") await held.promise;
      return verify(alg, pub, sig, data);
    });
    try {
      const pending = signIn(devices, target);
      expect(await devices.applyBlock(await block(target.spki, older), "handed")).toMatchObject({ outcome: "applied" });
      held.resolve();
      expect(await pending).toBeNull();
    } finally { spy.mockRestore(); }
  });

  test("S22: a frozen cookie row signs in nowhere", async () => {
    const { devices, older, target } = await pairPc();
    const laptop = devices.pair(devices.startPairing().code, "Laptop", "drive")!;
    devices.match(laptop.token);
    expect(devices.match(laptop.token)).not.toBeNull();
    expect(await devices.applyBlock(await block(target.spki, older), "handed")).toMatchObject({ outcome: "applied" });
    expect([devices.has(laptop.device.id), devices.match(laptop.token)]).toEqual([true, null]);
  });

  test("P24: a block in the log whose marker was never written still denies its target after a restart", async () => {
    const { dir, log, older, target } = await pairPc();
    log.append({ record: await block(target.spki, older), got: "handed", asof: { signer_no: 1, target_no: 2, after: 2, joined: 2, signer_removed: false } });
    const reopened = open(dir);
    expect([reopened.removedByAccount(target.spki), reopened.has(target.id)]).toEqual([true, false]);
  });
});
