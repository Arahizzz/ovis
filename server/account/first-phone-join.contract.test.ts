/**
 * The first phone of a new account: a PC added in one press has no account member yet, so its own window shows the join
 * with the digits to compare and its Allow lets the phone in; a PC with a member keeps the member's approval.
 */
import { afterEach, expect, test } from "bun:test";
import { bytesToHex } from "@noble/hashes/utils.js";
import { newRecordId, signSafetyRecord } from "../../shared/account-records.ts";
import { channelBinding, importPublicKey } from "../../shared/relay-e2ee.ts";
import { FrameType, PAIR_INTENT_ACCOUNT, PAIR_SAS_FEATURE, type MuxFrame } from "../../shared/relay-mux.ts";
import { fromBase64Url, pairCommitment, pairDigits, randomPairNonce, toBase64Url } from "../../shared/relay-pair-sas.ts";
import { bounded, deferred, relayConnection } from "../relay/test-helpers.ts";
import { firstPairingRead, memberRow, pairingPc, phone, vouchFor, type Link, type Pc, type Phone } from "./pairing.test-helpers.ts";

const pcs: Pc[] = [];
afterEach(async () => { for (const pc of pcs.splice(0)) await pc.close(); });

const TOKEN = "first-phone-token";
const own = { authorization: `Bearer ${TOKEN}` };
const remote = { ...own, "x-forwarded-for": "100.64.0.9", "x-forwarded-proto": "https" };
const terminal = (pc: Pc) => ({ ...own, "x-herdr-machine": "1", "x-herdr-update": "1", origin: `http://127.0.0.1:${pc.app.port}` });
const confirm = (link: Link) => link.mux.sendSession({ type: FrameType.PAIR_CONFIRM, flags: 0, stream_id: 0, payload: { confirmed: true } });

async function startedPc(platform: NodeJS.Platform, rows?: readonly { created_at: string }[]): Promise<Pc> {
  const made = await pairingPc({ ...(rows ? { rows } : {}), server: { accountOpensAll: true, platform, token: TOKEN }, startRelay: false });
  made.account.opensAll = true;
  pcs.push(made);
  expect((await made.local("/api/relay/start", { method: "POST", headers: { ...own, "x-herdr-update": "1" } })).status).toBe(200);
  return made;
}

async function boundPc(platform: NodeJS.Platform): Promise<Pc> {
  const made = await startedPc(platform), id = made.app.context.services.relay.currentIdentity()!;
  expect((await made.local("/api/account/relay-account", { method: "POST", headers: { ...own, "x-herdr-machine": "1" }, body: { account: "acct_1" } })).status).toBe(204);
  const token = made.account.issueToken("acct_1", { twoStep: true });
  const call = (path: string, method: string) => made.account.fetch(new Request(`https://account.test${path}`, { method, headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify(method === "PUT" ? { label: "PC", public_key: bytesToHex(importPublicKey(id.public_key)), relay: "wss://relay.ovis.sh" } : {}) }));
  await call(`/v1/pcs/${id.server_id}`, "PUT");
  await call(`/v1/pcs/${id.server_id}/admit`, "POST");
  expect((await made.local("/api/account/one-press", { method: "POST", headers: { ...own, "x-herdr-machine": "1" }, body: { account: "acct_1" } })).status).toBe(200);
  expect(made.devices.hasAccountApprover()).toBe(false);
  return made;
}

async function memberPc() {
  const member = await memberRow("acct_1"), pc = await startedPc("darwin", [member.row]);
  await firstPairingRead(pc);
  return { pc, member };
}

async function startJoin(pc: Pc) {
  const device = await phone(), approvals = pc.app.context.services.relay.approvals;
  const found = deferred<void>();
  const stop = approvals.subscribe(() => { if (approvals.ownJoins().length > 0) found.resolve(); });
  if (approvals.ownJoins().length > 0) found.resolve();
  const waiting = bounded(found.promise).finally(stop);
  await vouchFor(pc, "acct_1", device);
  const link = await relayConnection(pc);
  const frames: MuxFrame[] = [];
  let heard: (() => void) | undefined;
  link.onFrame = frame => { frames.push(frame); heard?.(); };
  const next = async (type: number): Promise<MuxFrame> => {
    for (;;) {
      const i = frames.findIndex(f => f.type === type || f.type === FrameType.SESSION_ERROR);
      if (i >= 0) return frames.splice(i, 1)[0]!;
      const arrived = deferred<void>();
      heard = arrived.resolve;
      await bounded(arrived.promise);
    }
  };
  await link.hello([PAIR_SAS_FEATURE, PAIR_INTENT_ACCOUNT]);
  const binding = channelBinding(link.channel)!, nonce = randomPairNonce();
  link.mux.sendSession({ type: FrameType.PAIR_REQUEST, flags: 0, stream_id: 0,
    payload: { label: "Android · Chrome", public_key: device.spki, commitment: toBase64Url(pairCommitment(binding, device.spki, nonce)) } });
  const challenge = await next(FrameType.PAIR_CHALLENGE);
  if (challenge.type !== FrameType.PAIR_CHALLENGE) throw new Error(`The join was refused: ${JSON.stringify(challenge.payload)}`);
  link.mux.sendSession({ type: FrameType.PAIR_REVEAL, flags: 0, stream_id: 0, payload: { nonce: toBase64Url(nonce) } });
  const digits = pairDigits(binding, device.spki, nonce, fromBase64Url(challenge.payload.nonce));
  await waiting;
  return { device, link, next, challenge: challenge.payload, digits };
}

async function http(pc: Pc, path: string, headers: Record<string, string>, body?: unknown) {
  const base = `http://127.0.0.1:${pc.app.port}`;
  const res = await fetch(base + path, body === undefined ? { headers } : {
    method: "POST", headers: { origin: base, "x-herdr-update": "1", "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, body: text === "" ? {} : JSON.parse(text) as { joins?: { id: string; label: string; digits?: string; held_why?: string; list_held?: boolean }[]; held_why?: string | null; error?: { code: string } } };
}

async function expectKeptOut(pc: Pc, device: Phone, link: Link, next: (t: number) => Promise<MuxFrame>, message: string) {
  confirm(link);
  expect(await next(FrameType.AUTH_OK)).toMatchObject({ type: FrameType.SESSION_ERROR, payload: { code: "auth_failed", message } });
  expect(pc.devices.hasKey(device.spki)).toBe(false);
}

test.each([["darwin", "mac"], ["win32", "windows"]] as const)("on %s, a PC with no member shows its first phone's join in its own window, and Allow lets the phone in", async (platform, os) => {
  const pc = await boundPc(platform), { device, link, next, challenge, digits } = await startJoin(pc);
  expect(challenge.approve_on).toBe(os);
  const listed = await http(pc, "/api/relay/joins", own);
  expect([listed.status, pc.app.context.services.relay.approvals.remoteList()]).toEqual([200, []]);
  expect(listed.body.joins).toEqual([expect.objectContaining({ label: "Android · Chrome", digits })]);
  const allowed = await http(pc, "/api/relay/join", own, { id: listed.body.joins![0]!.id, decision: "approve" });
  expect([allowed.status, allowed.body.held_why]).toEqual([200, null]);
  confirm(link);
  expect([(await next(FrameType.AUTH_OK)).type, pc.devices.hasKey(device.spki)]).toEqual([FrameType.AUTH_OK, true]);
});

test.each(["darwin", "win32"] as const)("on %s, Decline in the PC's own window refuses the first phone", async platform => {
  const pc = await boundPc(platform), { device, next } = await startJoin(pc);
  const listed = await http(pc, "/api/relay/joins", own);
  expect((await http(pc, "/api/relay/join", own, { id: listed.body.joins![0]!.id, decision: "decline" })).status).toBe(200);
  const ended = await next(FrameType.AUTH_OK);
  expect([ended.type === FrameType.SESSION_ERROR ? ended.payload.code : ended.type, pc.devices.hasKey(device.spki)]).toEqual(["auth_failed", false]);
});

test.each(["darwin", "win32"] as const)("on %s, a window that is not the PC's own neither sees the first phone's join nor decides it", async platform => {
  const pc = await boundPc(platform), { digits } = await startJoin(pc), approvals = pc.app.context.services.relay.approvals;
  const seen = await http(pc, "/api/relay/joins", remote);
  expect([seen.status, seen.text.includes(digits), approvals.list()]).toEqual([403, false, []]);
  const id = approvals.ownJoins()[0]!.id;
  expect((await http(pc, "/api/relay/join", remote, { id, decision: "approve" })).status).toBe(403);
  expect((await http(pc, "/api/relay/pairing", remote, { id, decision: "approve" })).status).not.toBe(200);
  expect(approvals.ownJoins()).toHaveLength(1);
});

test("#16: a members join waits in the PC's own window for the typed number, one wrong entry ends it, and a locked PC lists nothing", async () => {
  const { pc } = await memberPc(), { device, next, digits } = await startJoin(pc);
  const listed = await http(pc, "/api/relay/joins", own);
  expect(listed.body.joins).toEqual([expect.objectContaining({ label: "Android · Chrome" })]);
  const typed = await http(pc, "/api/relay/join", own, { id: listed.body.joins![0]!.id, digits: digits === "000000" ? "111111" : "000000" });
  expect([typed.status, typed.body.error?.code, pc.app.context.services.relay.approvals.ownJoins()]).toEqual([409, "wrong_digits", []]);
  const ended = await next(FrameType.AUTH_OK);
  expect([ended.type === FrameType.SESSION_ERROR ? ended.payload.code : ended.type, pc.devices.hasKey(device.spki)]).toEqual(["auth_failed", false]);
  pc.app.context.services.safetyLog!.appendLock({ account: "acct_1" });
  const locked = await http(pc, "/api/relay/joins", own);
  expect([locked.status, locked.body.error?.code, (await http(pc, "/api/relay/join", own, { id: "x", digits: "123456" })).status]).toEqual([403, "locked", 403]);
});

test("#28: ovis approve, at this PC's terminal, lists a members join without its digits and lets it in with the six digits typed", async () => {
  const { pc } = await memberPc(), { device, link, next, digits } = await startJoin(pc);
  const listed = await http(pc, "/api/relay/joins", terminal(pc));
  expect([listed.status, listed.text.includes(digits)]).toEqual([200, false]);
  expect(listed.body.joins).toEqual([expect.objectContaining({ label: "Android · Chrome" })]);
  expect((await http(pc, "/api/relay/join", terminal(pc), { id: listed.body.joins![0]!.id, digits })).status).toBe(200);
  confirm(link);
  expect([(await next(FrameType.AUTH_OK)).type, pc.devices.hasKey(device.spki)]).toEqual([FrameType.AUTH_OK, true]);
});

test("#28: a members join the terminal lists is still a member's card, with three candidates, and the member's right pick decides it", async () => {
  const { pc, member } = await memberPc(), { digits } = await startJoin(pc), approvals = pc.app.context.services.relay.approvals;
  expect((await http(pc, "/api/relay/joins", terminal(pc))).body.joins).toHaveLength(1);
  const [card] = approvals.remoteList();
  expect(card!.choices).toHaveLength(3);
  expect(card!.choices).toContain(digits);
  expect(approvals.decideRemote(card!.id, true, digits, { id: member.row.id, label: "Account phone", role: "drive" }).outcome).toBe("decided");
  expect((await http(pc, "/api/relay/joins", terminal(pc))).body.joins).toEqual([]);
});

test("a PC with an account member keeps the member's approval: its own window gets no digits to tap, and the member is asked", async () => {
  const { pc } = await memberPc(), approvals = pc.app.context.services.relay.approvals;
  expect(pc.devices.hasAccountApprover()).toBe(true);
  const { challenge } = await startJoin(pc);
  expect(challenge.approve_on).toBeUndefined();
  const listed = await http(pc, "/api/relay/joins", own);
  expect([listed.body.joins?.length, approvals.remoteList().length]).toEqual([1, 1]);
  expect(listed.body.joins![0]).not.toHaveProperty("digits");
  expect((await http(pc, "/api/relay/join", own, { id: listed.body.joins![0]!.id, decision: "approve" })).status).not.toBe(200);
  expect(approvals.ownJoins()).toHaveLength(1);
});

const addFreeze = (pc: Pc, target: string) =>
  expect(pc.app.context.services.safetyLog!.append({ got: "snapshot", record: { v: 1, kind: "freeze", id: `f:${"a".repeat(64)}`, account: "acct_1", target, after: 1, signer: "service", signed_at: new Date().toISOString(), signature: "" } }).outcome).toBe("applied");

const keptOut: readonly [string, string, string, (pc: Pc, device: Phone) => Promise<void>][] = [
  ["block", "block", "list_held_here", async pc => {
    const [signer, target] = await Promise.all([phone(), phone()]);
    const record = await signSafetyRecord({ v: 1, kind: "block", account: "acct_1", target: target.spki, target_no: 2, signer: signer.spki, signer_no: 1, signed_at: new Date().toISOString(), nonce: newRecordId() }, signer.keys.privateKey);
    expect(pc.app.context.services.safetyLog!.append({ record, got: "handed", asof: { signer_no: 1, target_no: 2, after: 2, joined: 2, signer_removed: false } }).outcome).toBe("applied");
  }],
  ["freeze", "freeze", "list_held_here", async pc => { addFreeze(pc, (await phone()).spki); }],
  ["freeze + hold", "freeze", "list_held_here", async (pc, device) => { addFreeze(pc, (await phone()).spki); pc.app.context.services.accountHolds.hold([device.spki]); }],
  ["account_hold", "account_hold", "kept_out_account_hold", async (pc, device) => { pc.app.context.services.accountHolds.hold([device.spki]); }],
  ["account_removed", "account_removed", "kept_out_account_removed", async (pc, device) => { pc.devices.removeAccountKey(device.spki, "acct_1", { id: newRecordId(), issuedAt: new Date().toISOString() }); }],
];

test.each(keptOut)("a first join of a key this PC keeps out (%s) is named so to ovis approve, and the device approved anyway hears why", async (_label, why, heard, make) => {
  const pc = await boundPc("darwin"), { device, link, next, digits } = await startJoin(pc);
  await make(pc, device);
  const listed = await http(pc, "/api/relay/joins", terminal(pc));
  expect(listed.body.joins).toEqual([expect.objectContaining({ digits, held_why: why })]);
  expect(listed.body.joins![0]!.list_held).toBe(why === "block" || why === "freeze" ? true : undefined);
  expect((await http(pc, "/api/relay/join", terminal(pc), { id: listed.body.joins![0]!.id, digits })).status).toBe(200);
  await expectKeptOut(pc, device, link, next, heard);
});

test("a hold that comes after ovis approve read the joins is named in the approval's own answer, and the device hears it", async () => {
  const pc = await boundPc("darwin"), { device, link, next, digits } = await startJoin(pc);
  const listed = await http(pc, "/api/relay/joins", terminal(pc));
  expect(listed.body.joins![0]!.held_why).toBeUndefined();
  pc.app.context.services.accountHolds.hold([device.spki]);
  const approved = await http(pc, "/api/relay/join", terminal(pc), { id: listed.body.joins![0]!.id, digits });
  expect([approved.status, approved.body.held_why]).toEqual([200, "account_hold"]);
  await expectKeptOut(pc, device, link, next, "kept_out_account_hold");
});

test("a members join a member approved from afar, whose key the account holds before it confirms, hears that hold", async () => {
  const { pc, member } = await memberPc(), { device, link, next, digits } = await startJoin(pc);
  const approvals = pc.app.context.services.relay.approvals;
  expect(approvals.decideRemote(approvals.remoteList()[0]!.id, true, digits, { id: member.row.id, label: "Account phone", role: "drive" }).outcome).toBe("decided");
  pc.app.context.services.accountHolds.hold([device.spki]);
  await expectKeptOut(pc, device, link, next, "kept_out_account_hold");
});
