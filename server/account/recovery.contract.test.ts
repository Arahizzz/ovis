/**
 * `ovis recover` against a real server (device-row-states rows R11, T70, P23, S19).
 */
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { newRecordId, signSafetyRecord, type BlockRecord, type SafetyRecord } from "../../shared/account-records.ts";
import { bounded, relayConnection } from "../relay/test-helpers.ts";
import { JOURNAL_FILE } from "./device-journal.ts";
import { provingDevice as proveKey } from "./key-proof.test-helpers.ts";
import { ask, firstPairingRead, memberRow, pairingPc, phone, provingDevice, setUpFor, type Pc, type Phone } from "./pairing.test-helpers.ts";
import { PcAccountState } from "./pc-binding.ts";
import { askRecovery, RECOVER_DIR, RECOVER_SOCKET } from "./recovery.ts";
import { pcRecordId } from "./safety-log.ts";

const pcs: Pc[] = [];
afterEach(async () => { for (const pc of pcs.splice(0)) await pc.close(); });
const unix = process.platform !== "win32";
const UNREADABLE = { error: "This PC cannot read its safety log, so nothing is changed: log_unreadable" };
const ASOF_9 = { signer_no: 1, target_no: 9, after: 9, joined: 9, signer_removed: false };

async function pc(options: Parameters<typeof pairingPc>[0] = {}): Promise<Pc> {
  const made = await pairingPc({ ...options, server: { accountOpensAll: true, ...options.server } });
  pcs.push(made);
  return made;
}

async function memberPc(options: Parameters<typeof pairingPc>[0] = {}) {
  const member = await memberRow("acct_1");
  return { member, made: await pc({ rows: [member.row], ...options }) };
}

const recover = (made: Pc, act: Record<string, unknown>) => bounded(askRecovery(made.stateDir, act));
const journal = (made: Pc) => (JSON.parse(readFileSync(join(made.stateDir, JOURNAL_FILE), "utf8")) as { entries: { kind: string; how: string; row: string | null; label: string; by: string | null }[] }).entries;
const makeBlock = (account: string, signer: Phone, target: string, target_no = 9) =>
  signSafetyRecord({ v: 1, kind: "block", account, target, target_no, signer: signer.spki, signer_no: 1,
    signed_at: new Date().toISOString(), nonce: newRecordId() }, signer.keys.privateKey) as Promise<BlockRecord>;
const freezeRec = (account: string, id: string, target: string, after = 9, signed_at = new Date().toISOString()): SafetyRecord =>
  ({ v: 1, id, kind: "freeze", account, target, after, signer: "service", signed_at, signature: "" });
const registerWaitingRow = (made: Pc) => made.app.context.services.recoveryReleases!.registerRecoverySource(() => [{
  id: "0123456789abcdef", key: "key-a", label: "Phone", origin: { from: "remote", how: "list" }, waiting: "catching_up",
  joinHold: false, held: false, openNotice: false, expired: false, covered: false, frozen: false, lastSeenAt: null,
}]);

async function waitingDevice(made: Pc, key?: Phone) {
  const paired = key ? await proveKey(made, made.devices.startPairing().code, {}, key) : await provingDevice(made, await made.offerCode());
  await paired.pending;
  const listed = await recover(made, { act: "list" }) as { pending: { id: string; label: string; fingerprint: string }[] };
  return { paired, waiting: listed.pending.find(e => e.fingerprint === paired.fingerprint)! };
}

test.if(unix)("R11: with the flag on, the server answers ovis recover on its recovery socket", async () => {
  expect(await recover(await pc(), { act: "list" })).toEqual({ rows: [], pending: [], standing: [] });
});

test.if(unix)("R11: with the flag off, the server opens no recovery socket", async () => {
  expect(existsSync(join((await pc({ server: { accountOpensAll: false } })).stateDir, RECOVER_DIR, RECOVER_SOCKET))).toBe(false);
});

test.if(unix)("P23: while the log cannot be read, ovis recover still lists, and releases nothing", async () => {
  const made = await pc({ startRelay: false, prepare: dir => { writeFileSync(join(dir, "account-log.json"), "not json", { mode: 0o600 }); } });
  registerWaitingRow(made);
  const listed = await recover(made, { act: "list" }) as { rows: { id: string; refusal: string | null }[] };
  expect(listed.rows.map(r => [r.id, r.refusal])).toEqual([["0123456789abcdef", "log_unreadable"]]);
  expect(await recover(made, { act: "release", rows: ["0123456789abcdef"] })).toEqual({ error: "0123456789abcdef cannot be released: log_unreadable" });
  expect(made.app.context.services.recoveryReleases!.releaseOf("0123456789abcdef")).toBeNull();
});

test.if(unix)("P23/T37/T69/T70/P22: every write refuses a log that turns unreadable after start without changing state", async () => {
  const { member, made } = await memberPc({ server: { platform: "linux" } });
  const releases = made.app.context.services.recoveryReleases!;
  registerWaitingRow(made);
  expect(await recover(made, { act: "release", rows: ["0123456789abcdef"] })).toEqual({ released: ["0123456789abcdef"] });
  const { waiting } = await waitingDevice(made);
  const activeRelease = releases.releaseOf("0123456789abcdef"), beforeRows = made.stored(), beforeJournal = journal(made);
  const logPath = join(made.stateDir, "account-log.json");
  writeFileSync(logPath, "not json", { mode: 0o600 });

  for (const action of [
    { act: "remove", targets: [member.row.id] }, { act: "lift", blocks: ["a".repeat(64)] }, { act: "revoke_all" },
    { act: "admit", pending: waiting.id, fingerprint: waiting.fingerprint }, { act: "undo", rows: null },
  ]) expect(await recover(made, action)).toEqual(UNREADABLE);

  const missing = "fedcba9876543210";
  expect(await recover(made, { act: "release", rows: [missing] })).toEqual({ error: `${missing} cannot be released: log_unreadable` });
  const listed = await recover(made, { act: "list" }) as { rows: { refusal: string | null }[]; pending: unknown[] };
  expect([listed.rows.map(r => r.refusal), listed.pending, made.stored(), journal(made), readFileSync(logPath, "utf8"), releases.releaseOf("0123456789abcdef")])
    .toEqual([["log_unreadable"], [waiting], beforeRows, beforeJournal, "not json", activeRelease]);
});

test.if(unix)("T37: remove of a named key over the socket ends its row and records the removal", async () => {
  const { member, made } = await memberPc();
  expect(await recover(made, { act: "remove", targets: [member.row.id] })).toEqual({ removed: [member.row.id] });
  expect(made.stored().some(r => r.id === member.row.id)).toBe(false);
});

test.if(unix)("T69: a lift of a block this log does not hold is refused, and changes nothing", async () => {
  const { made } = await memberPc();
  expect(((await recover(made, { act: "lift", blocks: ["a".repeat(64)] })) as { error?: string }).error).toContain("was not lifted");
});

test.if(unix)("T69: a lift recorded in the safety log is reported even if its journal write fails", async () => {
  const made = await pc({ startRelay: false }), log = made.app.context.services.safetyLog!, id = `f:${"a".repeat(64)}`;
  expect(log.append({ record: freezeRec("acct_1", id, (await phone()).spki), got: "snapshot" }).outcome).toBe("applied");
  mkdirSync(join(made.stateDir, JOURNAL_FILE));
  const result = await recover(made, { act: "lift", blocks: [id] });
  expect(log.state().freezes).toEqual([]);
  expect(result).toMatchObject({ lifted: [id], error: expect.stringContaining("could not be journalled") });
});

test.if(unix)("the owner's recovery socket reports the account and member count without changing them", async () => {
  const { member, made } = await memberPc({ startRelay: false });
  expect([await recover(made, { act: "account_status" }), made.stored().map(r => r.id)]).toEqual([{ account: "acct_1", members: 1 }, [member.row.id]]);
});

test.if(unix)("T70: revoke-all over the socket ends every row", async () => {
  const { made } = await memberPc();
  expect([await recover(made, { act: "revoke_all" }), made.stored()]).toEqual([{ revoked: 1 }, []]);
});

test.if(unix)("P23: while the log cannot be read, remove, lift, revoke-all and admit all refuse", async () => {
  const made = await pc({ startRelay: false, prepare: dir => { writeFileSync(join(dir, "account-log.json"), "not json", { mode: 0o600 }); } });
  for (const act of [
    { act: "remove", targets: ["0123456789abcdef"] }, { act: "lift", blocks: ["a".repeat(64)] }, { act: "revoke_all" },
    { act: "admit", pending: "0123456789abcdef0123456789abcdef", fingerprint: "AB12-CD34" },
  ]) expect(await recover(made, act)).toEqual(UNREADABLE);
});

test.if(unix)("P22: admit of a device that does not wait here admits nobody", async () => {
  expect(await recover(await pc(), { act: "admit", pending: "0123456789abcdef0123456789abcdef", fingerprint: "AB12-CD34" })).toEqual({ error: "No such device waits here" });
});

for (const later of ["different block", "different freeze", "same freeze", "targeted freeze", "same block after freeze", "different block after freeze"] as const)
test.if(unix).each(["new", "existing"] as const)(`recovery of a %s key is scoped to its admission: ${later}`, async history => {
  const account = "acct_1", { member, made } = await memberPc({ server: { platform: "linux" } }), key = await phone();
  const old = history === "existing" ? made.devices.pairRelay(made.devices.startPairing().code, "Old phone", key.spki)! : null;
  const log = made.app.context.services.safetyLog!;
  const appendBlock = (record: BlockRecord) => expect(log.append({ got: "handed", record, asof: { signer_no: 0, target_no: 0, joined: 0, after: 0, signer_removed: false } }).outcome).toBe("applied");
  const original = await makeBlock(account, member.key, (await phone()).spki, 2);
  if (later.endsWith("after freeze")) {
    expect(log.append({ got: "snapshot", record: freezeRec(account, `f:${original.id}`, original.target, 1, original.signed_at) }).outcome).toBe("applied");
  } else appendBlock(original);
  await firstPairingRead(made);
  if (old) expect(made.devices.catchingUp(old.device.id)).toBe(true);
  const { waiting } = await waitingDevice(made, key);
  expect(await recover(made, { act: "admit", pending: waiting.id, fingerprint: waiting.fingerprint })).toHaveProperty("admitted");
  const id = made.stored().find(r => r.relay_public_key === key.spki)!.id;
  const status = async () => {
    const link = await relayConnection(made);
    return bounded(link.auth({ id, keys: key.keys, publicKey: key.spki }).then(async () => (await ask(link, "/api/devices")).status, () => 401));
  };
  const immediately = await status();
  await firstPairingRead(made);
  const afterRead = await status();
  if (later === "same block after freeze") appendBlock(original);
  else if (later === "different block" || later === "different block after freeze") appendBlock(await makeBlock(account, member.key, (await phone()).spki, 2));
  else expect(log.append({ got: "snapshot", record: freezeRec(account, `f:${later === "different freeze" ? "a".repeat(64) : original.id}`,
    later === "targeted freeze" ? key.spki : original.target, 1, original.signed_at) }).outcome).toBe("applied");
  await firstPairingRead(made);
  expect([immediately, afterRead, await status()]).toEqual([200, 200, later === "same freeze" || later === "same block after freeze" ? 200 : 401]);
});

test.if(unix)("recover --admit cannot undo a local Revoke of the exact waiting key", async () => {
  const { made } = await memberPc({ server: { platform: "linux" } }), key = await phone();
  const old = made.devices.pairRelay(made.devices.startPairing().code, "Phone", key.spki)!;
  const { waiting } = await waitingDevice(made, key);
  expect(made.devices.removeKey({ target: key.spki, by: "local" })).toEqual({ removed: [old.device.id] });
  expect(await recover(made, { act: "admit", pending: waiting.id, fingerprint: waiting.fingerprint })).not.toHaveProperty("admitted");
  expect([made.devices.isTombstoned(key.spki), made.devices.sessionRow(old.device.id)]).toEqual([true, null]);
});

test.if(unix)("a copied screen origin is not a screen confirmation on this PC", async () => {
  const member = await memberRow("acct_1"), copy = await memberRow("acct_1");
  const imported = { ...copy.row, imported: true, origin: { from: "pc", how: "link", by: null, admit_no: 2, at: copy.row.created_at } };
  const made = await pc({ rows: [member.row, imported], server: { platform: "linux" }, prepare(dir) {
    const state = PcAccountState.open(dir);
    state.migrate("acct_1", true);
    state.admit("pc", "link", null, Date.now()); state.admit("pc", "link", null, Date.now());
  } });
  const { safetyLog, devices } = made.app.context.services;
  expect(devices.admits(copy.key.spki, undefined, { retainId: copy.row.id })).toBe(true);
  expect(safetyLog!.append({ got: "snapshot", record: freezeRec("acct_1", `f:${"b".repeat(64)}`, member.key.spki, 1) }).outcome).toBe("applied");
  expect(devices.admits(copy.key.spki, undefined, { retainId: copy.row.id })).toBe(false);
});

test.if(unix).each(["block", "freeze"] as const)("P23/T70: admit leaves a waiting key targeted by a standing %s untouched", async kind => {
  const { member, made } = await memberPc({ server: { platform: "linux" } });
  const { paired, waiting } = await waitingDevice(made), log = made.app.context.services.safetyLog!;
  const block = await makeBlock("acct_1", member.key, paired.device.spki);
  const receipt = kind === "block"
    ? log.append({ record: block, got: "handed", asof: ASOF_9 })
    : log.append({ record: freezeRec("acct_1", `f:${block.id}`, paired.device.spki, 9, block.signed_at), got: "snapshot" });
  expect(receipt.outcome).toBe("applied");
  const before = made.stored();
  expect(await recover(made, { act: "admit", pending: waiting.id, fingerprint: waiting.fingerprint })).toEqual({
    error: `New phone cannot be admitted while ${kind} ${receipt.id} stands: lift it first with ovis recover --lift ${receipt.id}`,
  });
  expect(made.stored()).toEqual(before);
  expect(await recover(made, { act: "list" })).toMatchObject({ pending: [waiting] });
});

test.if(unix)("P22/T70: the fingerprint the terminal showed admits the waiting device once, with origin recover; a wrong one admits nobody", async () => {
  const { made } = await memberPc({ server: { platform: "linux" } }), { paired, waiting } = await waitingDevice(made);
  expect(waiting.label).toBe("New phone");
  const wrong = `${waiting.fingerprint[0] === "0" ? "1" : "0"}${waiting.fingerprint.slice(1)}`;
  expect(await recover(made, { act: "admit", pending: waiting.id, fingerprint: wrong })).toEqual({ error: "The fingerprint does not match the waiting device" });
  expect(made.stored().some(r => r.relay_public_key === paired.device.spki)).toBe(false);
  const admitted = await recover(made, { act: "admit", pending: waiting.id, fingerprint: waiting.fingerprint }) as { admitted: string };
  const row = made.stored().find(r => r.relay_public_key === paired.device.spki) as { id: string; origin?: { from: string } } | undefined;
  expect([row?.id, row?.origin?.from]).toEqual([admitted.admitted, "recover"]);
  expect(await recover(made, { act: "admit", pending: waiting.id, fingerprint: waiting.fingerprint })).toEqual({ error: "No such device waits here" });
});

test.if(unix)("P22: while the PC is locked, the right fingerprint admits nobody, and the waiting device is gone", async () => {
  const { made } = await memberPc({ server: { platform: "linux" } }), { paired, waiting } = await waitingDevice(made);
  made.app.context.services.safetyLog!.append({ record: { v: 1, id: pcRecordId(), kind: "lock", account: "acct_1", target: null, signer: "pc", signed_at: new Date().toISOString(), signature: "" } as SafetyRecord, got: "pc" });
  expect(await recover(made, { act: "admit", pending: waiting.id, fingerprint: waiting.fingerprint })).toEqual({ error: "This PC refused to admit the key (locked, frozen, or its log cannot be read)" });
  expect([made.stored().some(r => r.relay_public_key === paired.device.spki), ((await recover(made, { act: "list" })) as { pending: unknown[] }).pending]).toEqual([false, []]);
});

test.if(unix)("T69/P24: a lift at the PC ends the block, and the journal says recover and this PC's user", async () => {
  const made = await pc(), [signer, target] = [await phone(), await phone()];
  for (const key of [signer, target]) made.devices.linkAccountKey(made.devices.pairRelay(made.devices.startPairing().code, "Phone", key.spki)!.device.id, key.spki, key.spki, "acct_1");
  await firstPairingRead(made);
  const block = await makeBlock("acct_1", signer, target.spki);
  await made.devices.applyBlock(block, "handed");
  expect([await recover(made, { act: "lift", blocks: [block.id] }), made.app.context.services.safetyLog!.state().blocks]).toEqual([{ lifted: [block.id] }, []]);
  expect(journal(made).filter(e => e.kind === "lift")).toEqual([expect.objectContaining({ how: "recover", label: block.id, by: userInfo().username })]);
});

test.if(unix)("T69: a lift ends an active block under the PC's former account", async () => {
  const made = await pc(), [signer, target] = [await phone(), await phone()], log = made.app.context.services.safetyLog!;
  await setUpFor(made, "acct_1");
  const block = await makeBlock("acct_old", signer, target.spki);
  expect(log.append({ record: block, got: "handed", asof: ASOF_9 }).outcome).toBe("applied");
  expect(log.state().blocks.map(e => e.record.id)).toEqual([block.id]);
  expect([await recover(made, { act: "lift", blocks: [block.id] }), log.state().blocks]).toEqual([{ lifted: [block.id] }, []]);
  expect(journal(made).filter(e => e.kind === "lift")).toEqual([expect.objectContaining({ label: block.id, account: "acct_old" })]);
});

test.if(unix)("T70/E48: the list names each standing block and freeze once, and the listed freeze ID can be lifted", async () => {
  const account = "acct_old", { member, made } = await memberPc(), [target, frozen] = [await phone(), await phone()];
  const block = await makeBlock(account, member.key, target.spki), freezeId = `f:${"c".repeat(64)}`, log = made.app.context.services.safetyLog!;
  expect(log.append({ record: block, got: "handed", asof: ASOF_9 }).outcome).toBe("applied");
  expect(log.append({ record: freezeRec(account, freezeId, frozen.spki, 9, block.signed_at), got: "snapshot" }).outcome).toBe("applied");
  const standingBlock = { kind: "block", id: block.id, target: target.spki, account, signer: member.key.spki };
  expect(await recover(made, { act: "list" })).toMatchObject({ standing: [standingBlock, { kind: "freeze", id: freezeId, target: frozen.spki, account, signer: "service" }] });
  expect(await recover(made, { act: "lift", blocks: [freezeId] })).toEqual({ lifted: [freezeId] });
  expect(await recover(made, { act: "list" })).toMatchObject({ standing: [standingBlock] });
  expect(journal(made).filter(e => e.kind === "lift")).toEqual([expect.objectContaining({ how: "recover", label: freezeId, account })]);
});

test.if(unix)("T37/P24: remove and revoke-all are journalled with recover and this PC's user", async () => {
  const [first, second] = [await memberRow("acct_1"), await memberRow("acct_1")], made = await pc({ rows: [first.row, second.row] });
  await recover(made, { act: "remove", targets: [first.row.id] });
  await recover(made, { act: "revoke_all" });
  const lines = journal(made).filter(e => e.kind === "remove");
  expect(lines.map(e => e.row)).toEqual(expect.arrayContaining([first.row.id, second.row.id]));
  expect(lines.every(e => e.how === "recover" && e.by === userInfo().username)).toBe(true);
});
