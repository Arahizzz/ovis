import { afterEach, expect, test } from "bun:test";
import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { bytesToHex } from "@noble/hashes/utils.js";
import { accountDeviceId } from "../../shared/account-records.ts";
import { tempDir } from "../../shared/fs-test-helpers.ts";
import { openRelayChannel, type RelayChannel } from "../../shared/relay-channel.ts";
import type { RelayDevice } from "../../shared/relay-device.ts";
import { channelBinding, importPublicKey } from "../../shared/relay-e2ee.ts";
import { ACCOUNT_FEATURE, ACCOUNT_LISTING_ERRORS, FrameType, PAIR_INTENT_ACCOUNT, PAIR_SAS_FEATURE } from "../../shared/relay-mux.ts";
import { decodeOffer } from "../../shared/relay-offer.ts";
import { fromBase64Url, pairCommitment, pairDigits, randomPairNonce, toBase64Url } from "../../shared/relay-pair-sas.ts";
import { readDeviceRegistry } from "../devices.ts";
import { createServer } from "../index.ts";
import { DirectCarrier } from "../relay/direct.ts";
import { loadRelayIdentity } from "../relay/identity.ts";
import { bounded, relayConnection } from "../relay/test-helpers.ts";
import { pressOnce } from "./one-press.ts";
import { ask, linkRecord, pairingPc, phone, sendLink, SERVER_ID, setUpFor, vouchFor, type Pc, type Phone } from "./pairing.test-helpers.ts";

const ACCOUNT = "acct_1";
const ends: (() => Promise<void>)[] = [];
afterEach(async () => { for (const end of ends.splice(0).reverse()) await end(); });

type Served = Parameters<typeof relayConnection>[0];
type Decision = (served: Served, key: Phone, digits: string) => Promise<void>;

async function compare(served: Served, key: Phone, decide: Decision): Promise<string> {
  const joiner = await relayConnection(served);
  await joiner.hello([PAIR_SAS_FEATURE, PAIR_INTENT_ACCOUNT]);
  const binding = channelBinding(joiner.channel)!;
  const nonce = randomPairNonce();
  const challenge = Promise.withResolvers<string>(), outcome = Promise.withResolvers<string>();
  joiner.onFrame = frame => {
    if (frame.type === FrameType.PAIR_CHALLENGE) challenge.resolve(frame.payload.nonce);
    if (frame.type === FrameType.AUTH_OK) outcome.resolve("admitted");
    if (frame.type === FrameType.SESSION_ERROR) outcome.resolve(frame.payload.code);
  };
  joiner.mux.sendSession({ type: FrameType.PAIR_REQUEST, flags: 0, stream_id: 0, payload: { label: "Phone 2", public_key: key.spki, commitment: toBase64Url(pairCommitment(binding, key.spki, nonce)) } });
  const digits = pairDigits(binding, key.spki, nonce, fromBase64Url(await bounded(challenge.promise)));
  joiner.mux.sendSession({ type: FrameType.PAIR_REVEAL, flags: 0, stream_id: 0, payload: { nonce: toBase64Url(nonce) } });
  await decide(served, key, digits);
  joiner.mux.sendSession({ type: FrameType.PAIR_CONFIRM, flags: 0, stream_id: 0, payload: { confirmed: true } });
  return bounded(outcome.promise);
}

const approvedAtPc: Decision = async (served) => {
  const { approvals } = served.app.context.services.relay;
  for (let turn = 0; turn < 400; turn++) {
    const own = approvals.ownJoins()[0], shown = approvals.list()[0];
    if (own) { if (approvals.decideOwn(own.id, true) === "typed_only") throw new Error("The card took no Approve"); return; }
    if (shown) { expect(approvals.decide(shown.id, true)).toBe(true); return; }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error("The PC's own window was shown no join");
};
const localApprove = (served: Served, key: Phone) => {
  served.app.context.services.relay.approvals.openWindow(undefined, { localOnly: true });
  return compare(served, key, approvedAtPc);
};

async function startedAgain(f: Pc, from: Served): Promise<Served> {
  await from.app.stop();
  const stateDir = tempDir("ovis-readd-");
  cpSync(from.stateDir, stateDir, { recursive: true });
  const app = createServer({ stateDir, port: 0, hostname: "127.0.0.1", token: "", tailscaleOwner: null, registerBridge: false, sidecar: false,
    accountOpensAll: true, accountService: { url: "https://account.test", fetch: f.account.fetch } });
  const closes: (() => void)[] = [];
  ends.push(async () => { for (const end of closes) end(); await app.stop(); rmSync(stateDir, { recursive: true, force: true }); });
  await app.context.services.accountMailbox.pull();
  return { stateDir, app, closes, close() {} };
}

async function signIn(served: Served, id: string, key: Phone): Promise<string> {
  const link = await relayConnection(served);
  return link.auth({ id, keys: key.keys, publicKey: key.spki }).then(() => "admitted", () => bounded(link.serverError));
}

async function listedAndAdmitted(f: Pc): Promise<string> {
  const identity = f.app.context.services.relay.currentIdentity()!;
  const headers = { authorization: `Bearer ${f.account.issueToken(ACCOUNT, { twoStep: true })}` };
  const call = (path: string, method: string, body: unknown) => f.account.fetch(new Request(`https://account.test${path}`, { method, headers, body: JSON.stringify(body) }));
  expect((await call(`/v1/pcs/${identity.server_id}`, "PUT", { label: "PC", public_key: bytesToHex(importPublicKey(identity.public_key)), relay: "wss://relay.ovis.sh" })).ok).toBe(true);
  expect((await call(`/v1/pcs/${identity.server_id}/admit`, "POST", {})).ok).toBe(true);
  return identity.server_id;
}

async function onePressPc() {
  const f = await pairingPc({ server: { accountOpensAll: true } });
  ends.push(() => f.close());
  f.account.opensAll = f.account.completions = true;
  await setUpFor(f, ACCOUNT);
  const listed = await listedAndAdmitted(f);
  expect((await f.local("/api/account/one-press", { method: "POST", headers: { "x-herdr-machine": "1" }, body: { account: ACCOUNT } })).status).toBe(200);
  return { f, listed };
}

async function setupTwoPhones() {
  const { f, listed } = await onePressPc();
  const [first, second, third] = [await phone(), await phone(), await phone()];
  const paired = f.devices.pairRelay(f.devices.startPairing().code, "Phone 1", first.spki)!.device;
  const reopen = async () => { const link = await relayConnection(f); await link.auth({ id: paired.id, keys: first.keys, publicKey: first.spki }); return link; };
  expect((await sendLink(await reopen(), await linkRecord(paired.id, ACCOUNT, first))).status).toBe(200);
  const approver = await reopen();
  f.app.context.services.relay.approvals.openWindow();
  expect(await compare(f, second, async (_served, key, digits) => {
    const asked = Promise.withResolvers<string>();
    const stop = f.app.context.services.relay.approvals.subscribeRemote(list => { const p = list.find(e => e.key === key.spki); if (p) asked.resolve(p.id); });
    const id = await bounded(asked.promise).finally(stop);
    expect((await ask(approver, "/api/relay/pairing", { method: "POST", body: { id, decision: "approve", digits } })).status).toBe(200);
  })).toBe("admitted");
  return { f, listed, first, second, third, paired };
}

async function unlistPc(f: Pc, listed: string) {
  expect((await f.account.fetch(new Request(`https://account.test/v1/pcs/${listed}`, { method: "DELETE", headers: { authorization: `Bearer ${f.account.issueToken(ACCOUNT)}` } }))).status).toBe(204);
  await f.app.context.services.accountMailbox.pull();
  expect(f.devices.account()).toBeNull();
}

async function own(served: Served, path: string, headers: Record<string, string>, body?: unknown): Promise<{ status: number; body: { url?: string; account?: string | null; pc_add_required?: boolean } }> {
  const base = `http://127.0.0.1:${served.app.port}`;
  const res = await fetch(base + path, { method: body === undefined && path === "/api/account/status" ? "GET" : "POST",
    headers: { origin: base, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  return { status: res.status, body: text === "" ? {} : JSON.parse(text) };
}

function rowsOf(served: Served, key: Phone) {
  const registry = readDeviceRegistry(join(served.stateDir, "devices.json"));
  return (registry.kind === "ok" ? registry.devices : []).filter(r => r.relay_public_key === key.spki);
}

async function pairAndLinkWithCode(served: Served, code: string, key: Phone) {
  const made = await (await relayConnection(served)).pair(code, key.spki);
  const fresh = await relayConnection(served);
  await fresh.auth({ id: made.device_id, keys: key.keys, publicKey: key.spki });
  return { made, linked: await sendLink(fresh, await linkRecord(made.device_id, ACCOUNT, key)) };
}

async function appSignIn(served: Served, id: string, key: Phone): Promise<{ channel: RelayChannel; ended: Promise<string> } | string> {
  const identity = loadRelayIdentity(served.stateDir);
  const direct = new DirectCarrier({ identity, services: served.app.context.services, port: served.app.port, addresses: () => ["127.0.0.1"], preferredPort: 0, peerAllowed: () => true });
  await direct.start();
  ends.push(() => direct.stop());
  const offer = { v: 1 as const, server_id: identity.server_id, server_public_key: identity.public_key, relay: "wss://relay.example.test" };
  let saved: RelayDevice | undefined = { ...offer, device_id: id, private_key: key.keys.privateKey, public_spki: key.spki, label: "Phone 2" };
  const codeOf = (error: unknown) => (error as { code?: string }).code ?? String(error);
  const ended = Promise.withResolvers<string>();
  try {
    const channel = await bounded(openRelayChannel(offer, {
      store: { get: async () => saved, update: async (_id, change) => (saved = change(saved)), list: async () => saved ? [saved] : [], remove: async () => { saved = undefined; } },
      socket: () => new WebSocket(`ws://127.0.0.1:${direct.port}/v1/ws?v=1`),
      onClose: error => ended.resolve(codeOf(error)),
    }));
    ends.push(async () => channel.close());
    return { channel, ended: ended.promise };
  } catch (error) { return codeOf(error); }
}

const restartCases = [["the PC was started again after it left", true], ["the PC kept running", false]] as const;

test.each(restartCases)("a device the removal cut off gets back in by digits approved at the PC, once the PC is added again (%s)", async (_case, restart) => {
  const { f, listed, first, second, third, paired } = await setupTwoPhones();
  const id = accountDeviceId(SERVER_ID, second.spki);
  expect(f.stored().find(r => r.id === id)).toMatchObject({ member_approved_in: ACCOUNT });
  expect(await signIn(f, id, second)).toBe("admitted");

  await unlistPc(f, listed);
  expect([f.stored().some(r => r.id === id), await signIn(f, paired.id, first)]).toEqual([false, "admitted"]);

  const served = restart ? await startedAgain(f, f) : f;
  const { devices, relay, accountMailbox } = served.app.context.services;
  await listedAndAdmitted(f);
  expect([await pressOnce({ devices, relay, accountMailbox }, ACCOUNT), devices.account()]).toEqual([{ account: ACCOUNT }, ACCOUNT]);

  const posted = await f.account.fetch(new Request("https://account.test/v1/admissions", { method: "POST", headers: { authorization: `Bearer ${f.account.issueToken(ACCOUNT)}` },
    body: JSON.stringify({ server_id: listed, label: "Phone 2", key: second.spki }) }));
  expect(posted.ok).toBe(true);
  expect([await localApprove(served, second), await signIn(served, id, second)]).toEqual(["admitted", "admitted"]);

  const gone = devices.pairRelayApproved("Phone 3", third.spki, { path: "code", id: accountDeviceId(SERVER_ID, third.spki) })!.device;
  expect(devices.revoke(gone.id)).toBe(true);
  const later = await startedAgain(f, served);
  expect([await signIn(later, id, second), await signIn(later, gone.id, third), later.app.context.services.devices.has(gone.id), await localApprove(later, second)])
    .toEqual(["admitted", "auth_failed", false, "admitted"]);
});

test("a comparison approved at the PC for a key whose row was written but never answered lets that row in, and a removed key's stays refused", async () => {
  const f = await pairingPc({ server: { accountOpensAll: true } });
  ends.push(() => f.close());
  const key = await phone(), id = accountDeviceId(SERVER_ID, key.spki);
  expect(f.devices.pairRelayApproved("Phone", key.spki, { path: "code", id })?.device.id).toBe(id);
  expect([await localApprove(f, key), f.stored().filter(r => r.relay_public_key === key.spki).length, f.devices.revoke(id), await signIn(f, id, key)])
    .toEqual(["admitted", 1, true, "auth_failed"]);
});

test.each(restartCases)("a phone paired at the PC that scans the PC's own QR code after the PC left its account keeps a pairing and puts the PC back in the account (%s)", async (_case, restart) => {
  const { f, listed } = await onePressPc();
  const key = await phone();
  expect(await localApprove(f, key)).toBe("admitted");
  const [paired] = rowsOf(f, key);
  const session = await relayConnection(f);
  await session.auth({ id: paired!.id, keys: key.keys, publicKey: key.spki });
  expect((await sendLink(session, await linkRecord(paired!.id, ACCOUNT, key))).status).toBe(200);
  expect(rowsOf(f, key)).toMatchObject([{ id: paired!.id, account: ACCOUNT }]);

  await unlistPc(f, listed);
  expect(await signIn(f, paired!.id, key)).toBe("admitted");

  const served = restart ? await startedAgain(f, f) : f;
  const { devices } = served.app.context.services;
  expect((await own(served, "/api/account/status", {})).body).toMatchObject({ account: null, pc_add_required: true });
  expect((await own(served, "/api/account/relay-account", { "x-herdr-machine": "1" }, { account: ACCOUNT })).status).toBe(204);
  if (restart) expect((await own(served, "/api/relay/start", { "x-herdr-update": "1" })).status).toBe(200);
  const code = decodeOffer((await own(served, "/api/relay/offer", { "x-herdr-update": "1", "x-ovis-no-account-only": "1" })).body.url ?? "")!.code!;

  const open = await relayConnection(served);
  await open.auth({ id: paired!.id, keys: key.keys, publicKey: key.spki });
  const removed: string[] = [];
  devices.onRemoved(e => removed.push(e.device_id));

  await vouchFor(f, ACCOUNT, key, { server: served.app.context.services.relay.currentIdentity()! });
  const { made, linked } = await pairAndLinkWithCode(served, code, key);
  expect([linked.status, linked.body.error?.code, devices.account(), await signIn(served, made.device_id, key)]).toEqual([200, undefined, ACCOUNT, "admitted"]);
  expect((await own(served, "/api/account/status", {})).body).toMatchObject({ account: ACCOUNT });
  expect(rowsOf(served, key)).toMatchObject([{ id: made.device_id, account: ACCOUNT }]);
  expect([await bounded(open.serverError), await signIn(served, paired!.id, key), removed]).toEqual(["auth_changed", "auth_failed", []]);

  const later = await startedAgain(f, served);
  expect([await signIn(later, made.device_id, key), later.app.context.services.devices.account()]).toEqual(["admitted", ACCOUNT]);
});

test("a device that pairs again with the PC's QR code takes the place of no row that only watches: its link is refused, and that row stays", async () => {
  const f = await pairingPc({ server: { accountOpensAll: true } });
  ends.push(() => f.close());
  const key = await phone();
  const watching = f.devices.pairRelayApproved("Other PC", key.spki, { path: "vouched" })?.device;
  expect(watching?.role).toBe("watch");
  await setUpFor(f, ACCOUNT);
  const code = await f.tabCode();
  await vouchFor(f, ACCOUNT, key);
  const { linked } = await pairAndLinkWithCode(f, code, key);
  expect([linked.status, linked.body.error?.code, f.devices.account()]).toEqual([409, "key_in_use", null]);
  expect(rowsOf(f, key)).toMatchObject([{ id: watching!.id, role: "watch" }]);
});

test("a device the account's removal of the PC cut off is told to add the PC again: on its open page, at its next sign-in and after the PC starts again", async () => {
  const { f, listed, first, second, third, paired } = await setupTwoPhones();
  const [row] = rowsOf(f, second);
  const revoked = f.devices.pairRelay(f.devices.startPairing().code, "Phone 3", third.spki)!.device;
  expect(f.devices.revoke(revoked.id)).toBe(true);
  const page = await appSignIn(f, row!.id, second);
  if (typeof page === "string") throw new Error(`Phone 2 was refused: ${page}`);
  expect(page.channel.role).toBe("drive");

  const reconnecting = await relayConnection(f);
  const greeting = await reconnecting.hello([ACCOUNT_FEATURE, ACCOUNT_LISTING_ERRORS]);
  await unlistPc(f, listed);
  expect(rowsOf(f, second)).toEqual([]);
  await bounded(page.ended);

  const signature = Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, second.keys.privateKey,
    Buffer.concat([Buffer.from("ovis-relay-auth/1"), Buffer.from(greeting.nonce, "base64url"), Buffer.from(SERVER_ID)]))).toString("base64url");
  reconnecting.mux.sendSession({ type: FrameType.AUTH, flags: 0, stream_id: 0, payload: { scheme: "device-key", device_id: row!.id, signature } });
  expect([await bounded(reconnecting.serverError), await appSignIn(f, row!.id, second)]).toEqual(["account_readd_required", "account_readd_required"]);

  const later = await startedAgain(f, f);
  expect([await appSignIn(later, row!.id, second), await appSignIn(later, row!.id, await phone()), await appSignIn(later, revoked.id, third)])
    .toEqual(["account_readd_required", "auth_failed", "auth_failed"]);
  const kept = await appSignIn(later, paired.id, first);
  expect(typeof kept === "string" ? kept : kept.channel.role).toBe("drive");
});
