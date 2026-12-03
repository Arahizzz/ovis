/**
 * A relay pairing that proves its key (device-row-states rows T71, T72, S31; S2-13), end to end through a relay session.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MuxEngine } from "../../shared/relay-mux-engine.ts";
import { FrameType, KEY_PROOF_FEATURE } from "../../shared/relay-mux.ts";
import { bounded, deferred, relayConnection, TestClock } from "../relay/test-helpers.ts";
import { JOURNAL_FILE } from "./device-journal.ts";
import { keyProofPc, provingDevice } from "./key-proof.test-helpers.ts";
import { memberRow, pair, pairingPc, phone, setUpFor, vouchFor, type Pc } from "./pairing.test-helpers.ts";

const pcs: Pc[] = [];
afterEach(async () => { for (const p of pcs.splice(0)) await p.close(); });

async function pc(accountOpensAll = true, platform: NodeJS.Platform = "linux") {
  const made = await keyProofPc(accountOpensAll, platform);
  pcs.push(made);
  return made;
}
type ProofPc = Awaited<ReturnType<typeof pc>>;

const prompts = (made: ProofPc) => (made.screen.told.at(-1)?.pending ?? []).filter((e) => e.action.kind === "approve_key");
const hasKey = (made: Pc, spki: string) => made.stored().some((r) => r.relay_public_key === spki);
const pendingList = async (made: Pc) => (await made.local("/api/devices/pending")).body.pending;

async function startPending(made: ProofPc, code?: string) {
  const paired = await provingDevice(made, code ?? await made.offerCode());
  return Object.assign(paired, { pendingPayload: (await paired.pending).payload });
}
async function openPairFrame(made: Pc, code: string, opts: { features?: readonly string[]; label?: string; conn?: Parameters<typeof relayConnection>[1]; waitChallenge?: boolean } = {}) {
  const device = await phone(), link = await relayConnection(made, opts.conn), challenged = deferred<void>();
  if (opts.waitChallenge) link.onFrame = (f) => { if (f.type === FrameType.KEY_CHALLENGE) challenged.resolve(); };
  await link.hello(opts.features ?? [KEY_PROOF_FEATURE]);
  link.mux.sendSession({ type: FrameType.PAIR, flags: 0, stream_id: 0, payload: { code, label: opts.label ?? "New phone", public_key: device.spki } });
  if (opts.waitChallenge) await bounded(challenged.promise);
  return { device, link };
}
async function approveAndWait(made: ProofPc, paired: Awaited<ReturnType<typeof startPending>>, confirmId: string) {
  const admitted = deferred<void>();
  paired.link.onFrame = (f) => { if (f.type === FrameType.AUTH_OK) admitted.resolve(); };
  made.screen.approve(confirmId);
  await bounded(admitted.promise);
}

test("T71/T72: the device proves its key, waits, and is let in only when the PC's screen approves that key", async () => {
  const made = await pc(true), paired = await startPending(made);
  expect([paired.pendingPayload, hasKey(made, paired.device.spki)]).toEqual([{}, false]);
  const asked = made.screen.keyConfirm();
  expect(asked?.action).toEqual({ kind: "approve_key", pending: expect.any(String), fingerprint: paired.fingerprint });
  await approveAndWait(made, paired, asked!.id);
  expect(hasKey(made, paired.device.spki)).toBe(true);
});

test("T72: a decline on the screen ends the pairing and lets nobody in", async () => {
  const made = await pc(true), paired = await startPending(made);
  made.screen.decline(made.screen.keyConfirm()!.id);
  expect([await bounded(paired.link.serverError), hasKey(made, paired.device.spki)]).toEqual(["auth_failed", false]);
});

test("T71: an app that does not offer the proof is refused with a code an app from before it already shows, not left waiting", async () => {
  const made = await pc(true);
  const { link } = await openPairFrame(made, await made.offerCode(), { features: [], label: "Old app" });
  expect(await bounded(link.serverError)).toBe("unsupported_version");
});

test("T71: with the release flag off, pairing is today's: no challenge, the device is let in", async () => {
  const made = await pc(false), link = await relayConnection(made), types: number[] = [];
  link.onFrame = (f) => { types.push(f.type); };
  expect((await link.pair(await made.offerCode(), (await phone()).spki)).device_id).toMatch(/^[0-9a-f]{16}$/);
  expect(types).not.toContain(FrameType.KEY_CHALLENGE);
});

test("T71: on Linux, a pairing waits for the screen even when no screen path answers, and is never let in by its code alone", async () => {
  const made = await pairingPc({ rows: [(await memberRow("acct_1")).row], server: { accountOpensAll: true, platform: "linux" } });
  pcs.push(made);
  const paired = await provingDevice(made, await made.offerCode());
  await paired.pending;
  expect(hasKey(made, paired.device.spki)).toBe(false);
});

test("T71: on a PC with no screen proof (macOS, Windows), pairing is today's, flag on or off", async () => {
  for (const platform of ["darwin", "win32"] as const) {
    const made = await pairingPc({ server: { accountOpensAll: true, platform } });
    pcs.push(made);
    expect((await (await relayConnection(made)).pair(await made.offerCode(), (await phone()).spki)).device_id).toMatch(/^[0-9a-f]{16}$/);
  }
});

test("T72/S31: a device that goes away before it proves its key gives the code's use back, and its relay link counted it as pairing", async () => {
  const made = await pc(), code = await made.offerCode();
  const { device, link } = await openPairFrame(made, code, { waitChallenge: true });
  expect(link.session.pairing).toBe(true);
  link.stop();
  await bounded(link.closed);
  expect(made.devices.redeemCode(code, "code", device.spki)).toMatchObject({ ok: true });
});

test("T72/S31: a proved device waiting for the screen counts as pairing, and once it goes away it is no longer listed", async () => {
  const made = await pc(), paired = await startPending(made);
  expect(paired.link.session.pairing).toBe(true);
  paired.link.stop();
  await bounded(paired.link.closed);
  expect(await pendingList(made)).toEqual([]);
});

test("T71/T72: a decline is journalled as a drop that names the device's key and name", async () => {
  const made = await pc(), paired = await startPending(made);
  made.screen.decline(made.screen.keyConfirm()!.id);
  await bounded(paired.link.serverError);
  const entries = (JSON.parse(readFileSync(join(made.stateDir, JOURNAL_FILE), "utf8")) as { entries: { kind: string; key: string | null; label: string }[] }).entries;
  expect(entries.filter((e) => e.kind === "drop")).toEqual([expect.objectContaining({ key: paired.device.spki, label: "New phone" })]);
});

test("S31/T71: while one proved device waits for the screen, a second device with the same code gets its own challenge", async () => {
  const made = await pc(), code = await made.offerCode();
  await startPending(made, code);
  await startPending(made, code);
  expect(await pendingList(made)).toHaveLength(2);
});

test("T71: a code that ends (cancelled here) drops the devices that wait on it", async () => {
  const made = await pc(), code = await made.offerCode(), paired = await startPending(made, code);
  expect([made.devices.endPairing({ code }), await pendingList(made), await bounded(paired.link.serverError)]).toEqual([true, [], "auth_failed"]);
});

test("a first-link QR on an unbound Linux PC keeps Step 1's account-vouched first link", async () => {
  const made = await pairingPc({ server: { accountOpensAll: true, platform: "linux" } });
  pcs.push(made);
  await setUpFor(made, "acct_1");
  const key = await phone();
  await vouchFor(made, "acct_1", key);
  expect(await pair(made, await made.tabCode(), key)).not.toHaveProperty("error");
  expect(made.app.context.services.localConfirms).toBeUndefined();
});

test("T5/T71: a PC whose code pairing is paused for too many wrong codes starts no key proof", async () => {
  const made = await pc(), code = await made.offerCode();
  for (let i = 0; i < 20; i++) made.devices.noteRelayFailure("code");
  const { link } = await openPairFrame(made, code);
  expect([await bounded(link.serverError), made.screen.keyConfirm()]).toEqual(["auth_failed", undefined]);
});

test("T71: a relay pass that lets in no new device starts no key proof and puts nothing on the screen", async () => {
  const made = await pc(), code = await made.offerCode(), asked = deferred<void>();
  const { device } = await openPairFrame(made, code, { conn: { refuseNewDevice: () => { asked.resolve(); return true; } } });
  await bounded(asked.promise);
  expect([await pendingList(made), made.screen.keyConfirm()]).toEqual([[], undefined]);
  expect(made.devices.redeemCode(code, "code", device.spki)).toMatchObject({ ok: true });
});

test("S31/T72: a device that goes away before its proof frees its slot: five other devices can still wait on the code", async () => {
  const made = await pc(), code = await made.offerCode();
  const { link: gone } = await openPairFrame(made, code, { label: "Gone", waitChallenge: true });
  gone.stop();
  await bounded(gone.closed);
  for (let i = 0; i < 5; i++) await startPending(made, code);
  expect(await pendingList(made)).toHaveLength(5);
});

test.each([
  ["T71/T72: Revoke all while a prompt is up withdraws it; approving it then admits nobody and writes no row", "revoke"],
  ["T71/T72: a relay identity reset while a prompt is up withdraws it; approving it then admits nobody", "reset"],
  ["T71/T72: a device that goes away withdraws its prompt", "gone"],
  ["T71/T72: a code that runs out drops the devices waiting on it and withdraws their prompts, with nobody looking", "expire"],
] as const)("%s", async (_name, cause) => {
  const made = await pc();
  const clock = cause === "expire" ? new TestClock() : null;
  if (clock) made.devices.useClock(clock);
  const paired = await startPending(made);
  expect(prompts(made)).toHaveLength(1);
  const stale = made.screen.keyConfirm()!;
  if (cause === "revoke") made.devices.revokeAll();
  else if (cause === "reset") await made.app.context.services.relay.resetIdentity();
  else if (cause === "gone") { paired.link.stop(); await bounded(paired.link.closed); }
  else clock!.advance(10 * 60_000 + 1);
  expect(prompts(made)).toEqual([]);
  if (cause === "revoke" || cause === "reset") {
    made.screen.approve(stale.id);
    if (cause === "revoke") expect(await bounded(paired.link.serverError)).toBe("auth_failed");
    expect(hasKey(made, paired.device.spki)).toBe(false);
  } else if (cause === "expire") {
    expect([await bounded(paired.link.serverError), await pendingList(made)]).toEqual(["auth_failed", []]);
  }
});

test("S31/T71: admitting one of two devices on a code withdraws the other's prompt, and approving that stale prompt admits nobody", async () => {
  const made = await pc(), code = await made.offerCode();
  const [first, second] = [await startPending(made, code), await startPending(made, code)];
  const current = prompts(made);
  await approveAndWait(made, first, current.find((e) => e.action.fingerprint === first.fingerprint)!.id);
  expect([await bounded(second.link.serverError), prompts(made)]).toEqual(["auth_failed", []]);
  made.screen.approve(current.find((e) => e.action.fingerprint === second.fingerprint)!.id);
  expect(hasKey(made, second.device.spki)).toBe(false);
});

test("S13-1: a code that ends after the proof is published, before the relay goes on, sends no KEY_PENDING and puts no prompt up", async () => {
  const made = await pc(), code = await made.offerCode(), sent: number[] = [];
  const asks = spyOn(made.app.context.services.localConfirms!, "request");
  const send = MuxEngine.prototype.sendSession;
  const outbound = spyOn(MuxEngine.prototype, "sendSession").mockImplementation(function (this: MuxEngine, frame) { sent.push(frame.type); return send.call(this, frame); });
  const stop = made.app.context.services.pendingRedemptions!.onChange(() => { stop(); queueMicrotask(() => queueMicrotask(() => { made.devices.endPairing({ code }); })); });
  try {
    const paired = await provingDevice(made, code);
    expect([await bounded(paired.link.serverError), sent.includes(FrameType.KEY_PENDING), made.screen.keyConfirm(), await pendingList(made)]).toEqual(["auth_failed", false, undefined, []]);
    expect(asks).not.toHaveBeenCalled();
  } finally { outbound.mockRestore(); asks.mockRestore(); }
});
