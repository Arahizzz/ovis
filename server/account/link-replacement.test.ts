import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempTracker } from "../../shared/fs-test-helpers.ts";
import { DeviceStore, readDeviceRegistry, ReplacementNeedsAppError } from "../devices.ts";
import { DeviceJournal } from "./device-journal.ts";
import { phone } from "./pairing.test-helpers.ts";
import { PcAccountState } from "./pc-binding.ts";
import { RemovalEvidence } from "./removal-evidence.ts";
import { SafetyLog } from "./safety-log.ts";

const [ACCOUNT, FIVE_MINUTES] = ["acct_1", 5 * 60_000];
const temps = tempTracker("ovis-link-replacement-");
afterEach(() => temps.cleanup());

const key = async () => (await phone()).spki;
function open(dir: string) {
  const log = SafetyLog.open(dir), pc = PcAccountState.open(dir);
  return { pc, devices: new DeviceStore(dir, null, null, { safety: log, pc, removals: RemovalEvidence.open(dir, log), journal: DeviceJournal.open(dir, () => log.ensureFile()) }) };
}
const pc = () => { const dir = temps.make(); return { dir, ...open(dir) }; };
const row = (dir: string, id: string) => { const r = readDeviceRegistry(join(dir, "devices.json")); return r.kind === "ok" ? r.devices.find((d) => d.id === id) : undefined; };
async function screenApproved(devices: DeviceStore) {
  const k = await key(), redeemed = devices.redeemCode(devices.startPairing().code, "code", k);
  if (!redeemed.ok) throw new Error(redeemed.reason);
  return { id: devices.admitConfirmed({ codeId: redeemed.codeId, key: k, label: "Phone", source: "screen" })!.id, key: k };
}
const startMove = (d: DeviceStore, id: string, from: string, to: string) => d.linkAccountKey(id, from, to, ACCOUNT, "", false, true);
const confirm = (d: DeviceStore, id: string, k: string, at?: number) => d.replaceConfirmed({ row: id, key: k, source: "screen" }, at);

test("flag off: a key move preserves a legacy registry's null gate timestamp", async () => {
  const dir = temps.make("ovis-legacy-link-"), path = join(dir, "devices.json"), [old, next] = [await key(), await key()];
  const device = { id: "0011223344556677", label: "Phone", role: "drive", token_hash: "a".repeat(64), relay_public_key: old, created_at: "2026-10-01T00:00:00.000Z", last_seen_at: null };
  writeFileSync(path, JSON.stringify({ gate_closed_at: null, devices: [device] }), { mode: 0o600 });
  const store = new DeviceStore(dir);
  expect([store.linkAccountKey(device.id, old, next, ACCOUNT)?.id, store.gated]).toEqual([device.id, true]);
  expect(readDeviceRegistry(path)).toMatchObject({ gateClosedAt: null, devices: [{ id: device.id, relay_public_key: next }] });
});

describe("a key approved on this PC's screen is replaced only by a confirm of its own (P22, T7, T11, T72, T59)", () => {
  test("T7: a link that moves a screen-approved key changes nothing at once: the new key waits as a replacement", async () => {
    const { dir, devices } = pc(), approved = await screenApproved(devices), before = row(dir, approved.id)!, next = await key();
    startMove(devices, approved.id, approved.key, next);
    expect(row(dir, approved.id)).toEqual(before);
    expect(devices.pendingReplacement(approved.id)).toMatchObject({ key: next, account: ACCOUNT });
  });

  test("T72: the replacement takes the row only by its own confirm; the row keeps pc with how link and a new number", async () => {
    const { dir, devices, pc: state } = pc(), approved = await screenApproved(devices), next = await key();
    startMove(devices, approved.id, approved.key, next);
    expect(confirm(devices, approved.id, await key())).toBeNull();
    expect(confirm(devices, approved.id, next)).toMatchObject({ id: approved.id });
    expect(row(dir, approved.id)).toMatchObject({ relay_public_key: next, account: ACCOUNT, origin: { from: "pc", how: "link", admit_no: 2 } });
    expect([state.account(), devices.pendingReplacement(approved.id), confirm(devices, approved.id, next)]).toEqual([ACCOUNT, null, null]);
  });

  test("T72: a second link while one waits replaces it with a new challenge, and only the newest key can be confirmed", async () => {
    const { devices } = pc(), approved = await screenApproved(devices), [first, second] = [await key(), await key()];
    startMove(devices, approved.id, approved.key, first);
    const firstChallenge = devices.pendingReplacement(approved.id)!.challenge;
    startMove(devices, approved.id, approved.key, second);
    expect(devices.pendingReplacement(approved.id)).toMatchObject({ key: second, challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    expect([devices.pendingReplacement(approved.id)!.challenge !== firstChallenge, confirm(devices, approved.id, first)]).toEqual([true, null]);
  });

  test("P22: declined, unanswered for five minutes, or a restart: the replacement is dropped and the approved key stays", async () => {
    const { dir, devices } = pc(), approved = await screenApproved(devices), next = await key();
    startMove(devices, approved.id, approved.key, next);
    devices.declineReplacement(approved.id);
    expect(devices.pendingReplacement(approved.id)).toBeNull();

    startMove(devices, approved.id, approved.key, next);
    const { at } = devices.pendingReplacement(approved.id)!;
    expect([confirm(devices, approved.id, next, at + FIVE_MINUTES + 1), devices.pendingReplacement(approved.id)]).toEqual([null, null]);

    startMove(devices, approved.id, approved.key, next);
    expect(open(dir).devices.pendingReplacement(approved.id)).toBeNull();
    expect(row(dir, approved.id)).toMatchObject({ relay_public_key: approved.key, origin: { from: "pc" } });
  });

  test("T7: an app that cannot compare a replacement is refused and nothing changes: no replacement waits, the old key stays", async () => {
    const { dir, devices } = pc(), approved = await screenApproved(devices), before = row(dir, approved.id)!;
    expect(() => devices.linkAccountKey(approved.id, approved.key, "MFkw" + "A".repeat(87), ACCOUNT)).toThrow(ReplacementNeedsAppError);
    expect([devices.pendingReplacement(approved.id), row(dir, approved.id)]).toEqual([null, before]);
  });

  test("T11: a link that moves a key of a row not approved on the screen admits the new key with a number of its own", async () => {
    const { dir, devices } = pc(), [old, next] = [await key(), await key()];
    const id = devices.pairRelay(devices.startPairing().code, "Phone", old)!.device.id;
    devices.linkAccountKey(id, old, next, ACCOUNT);
    expect(devices.pendingReplacement(id)).toBeNull();
    expect(row(dir, id)).toMatchObject({ relay_public_key: next, origin: { from: "remote", how: "link", admit_no: 2 } });
  });

  test("T59: no link sets the first device's list key: it stays empty this release, so T67 never applies", async () => {
    const { devices, pc: state } = pc(), k = await key();
    devices.linkAccountKey(devices.pairRelay(devices.startPairing().code, "Phone", k)!.device.id, k, k, ACCOUNT);
    expect(state.first()).toEqual({ key: k, list_key: null });
    const approved = await screenApproved(devices), next = await key();
    startMove(devices, approved.id, approved.key, next);
    confirm(devices, approved.id, next);
    expect(state.first()).toEqual({ key: k, list_key: null });
  });

  test("T7, T72: a row waiting to link that links with another key joins nobody until that key is confirmed on this PC's screen", async () => {
    const { dir, devices } = pc(), [first, next] = [await key(), await key()];
    const id = devices.pairRelay(devices.startAccountPairing(ACCOUNT).code, "Phone", first)!.device.id;
    expect(() => devices.linkAccountKey(id, first, next, ACCOUNT)).toThrow(ReplacementNeedsAppError);
    expect(startMove(devices, id, first, next)).toMatchObject({ id });
    expect([row(dir, id), devices.account()]).toEqual([undefined, null]);
    expect(devices.pendingReplacement(id)).toMatchObject({ key: next, account: ACCOUNT });
    expect(confirm(devices, id, first)).toBeNull();
    expect(confirm(devices, id, next)).toMatchObject({ id });
    expect(row(dir, id)).toMatchObject({ relay_public_key: next, account: ACCOUNT, origin: expect.objectContaining({ from: "pc" }) });
    expect(devices.account()).toBe(ACCOUNT);
  });

  test("T7: a declined or expired replacement of a waiting row admits nobody, and the same-key link still joins", async () => {
    const { dir, devices } = pc(), first = await key();
    const id = devices.pairRelay(devices.startAccountPairing(ACCOUNT).code, "Phone", first)!.device.id;
    startMove(devices, id, first, await key());
    devices.declineReplacement(id);
    expect(devices.pendingReplacement(id)).toBeNull();
    expect(devices.linkAccountKey(id, first, first, ACCOUNT)).toMatchObject({ id });
    expect(row(dir, id)).toMatchObject({ relay_public_key: first, account: ACCOUNT });
  });
});
