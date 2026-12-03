/**
 * Adding this PC to an account in one press (docs/account.md, "One press"): POST /api/account/one-press binds a PC in
 * no account to the account its local owner is signed in to, on the account service's word for that account alone.
 */
import { afterEach, expect, jest, spyOn, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bytesToHex } from "@noble/hashes/utils.js";
import { accountDeviceId, newRecordId, signAccountRecord, signSafetyRecord } from "../../shared/account-records.ts";
import { channelBinding, importPublicKey } from "../../shared/relay-e2ee.ts";
import { fromBase64Url, pairCommitment, pairDigits, randomPairNonce, toBase64Url } from "../../shared/relay-pair-sas.ts";
import { ACCOUNT_OPENS_ALL_FEATURE, FrameType, PAIR_INTENT_ACCOUNT, PAIR_SAS_FEATURE } from "../../shared/relay-mux.ts";
import { handleRequest, type ServerContext } from "../dispatch.ts";
import { createServer } from "../index.ts";
import { privateStateFs } from "../private-state.ts";
import { bounded, relayConnection, TestClock } from "../relay/test-helpers.ts";
import { tempTracker, withTestServer } from "../server-test-helpers.ts";
import { STALE_READ_MS } from "./account-devices.ts";
import { JOIN_HOLD_MS } from "./join-hold.ts";
import { pressOnce } from "./one-press.ts";
import { ask, firstPairingRead, linkRecord, memberRow, pairingPc, phone, provingDevice, sendLink, setUpFor, signedInWith, vouchFor, type Pc, type Phone } from "./pairing.test-helpers.ts";

const ACCOUNT_LISTING_ERRORS = "account-listing-errors-1";
const LISTING_CONFIRMED_MS = 60_000;
const listingFeatures = [ACCOUNT_LISTING_ERRORS];
const SVC = "https://account.test";
const SERVER_OPTS = { hostname: "127.0.0.1", token: "", tailscaleOwner: null, registerBridge: false, sidecar: false } as const;

const pcs: Pc[] = [];
const restarted: (() => Promise<void>)[] = [];
const temps = tempTracker("ovis-one-press-");
afterEach(async () => {
  for (const end of restarted.splice(0)) await end();
  for (const pc of pcs.splice(0)) await pc.close();
  temps.cleanup();
});

type AuthCreds = Parameters<Awaited<ReturnType<typeof relayConnection>>["auth"]>[0];
const pathOf = (req: Request) => new URL(req.url).pathname;
const identityOf = (f: Pc) => f.app.context.services.relay.currentIdentity()!;
const mailboxOf = (f: { app: { context: { services: { accountMailbox: Pc["app"]["context"]["services"]["accountMailbox"] } } } }) => f.app.context.services.accountMailbox;
const pcJson = (dir: string) => JSON.parse(readFileSync(join(dir, "account-pc.json"), "utf8"));
const bindingOf = (dir: string) => pcJson(dir).binding;
const clearsOf = (dir: string) => pcJson(dir).clears as unknown[];
const completionChecks = (f: Pc) => f.account.requests.filter(p => p === "POST /v1/pc/complete").length;
const svcCall = (f: Pc, token: string, path: string, method: string, body?: unknown) =>
  f.account.fetch(new Request(`${SVC}${path}`, { method, headers: { authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
const pcPayload = (id: { public_key: string }, relay = "wss://relay.ovis.sh") =>
  ({ label: "PC", public_key: bytesToHex(importPublicKey(id.public_key)), relay });
const press = (f: Pc, account: string) =>
  f.local("/api/account/one-press", { method: "POST", headers: { "x-herdr-machine": "1" }, body: { account } });
const linkOf = (serverId: string, id: string, account: string, key: Phone) =>
  signAccountRecord({ v: 1, kind: "link", account, key: key.spki, server_id: serverId, device_id: id, old_key: key.spki,
    issued_at: new Date().toISOString(), id: newRecordId(), signer: key.spki }, key.keys.privateKey);
const authCreds = (id: string, key: Phone): AuthCreds => ({ id, keys: key.keys, publicKey: key.spki });

function offlineSwitch(onlyPath?: string) {
  let offline = false;
  return {
    setOffline(v: boolean) { offline = v; },
    accountFetch: async (req: Request, svc: Pc["account"]) =>
      offline && (!onlyPath || pathOf(req) === onlyPath) ? new Response(null, { status: 503 }) : svc.fetch(req),
  };
}

async function pc(options: Parameters<typeof pairingPc>[0] = {}): Promise<Pc> {
  const made = await pairingPc({ ...options, server: { accountOpensAll: true, ...options.server } });
  made.account.opensAll = true;
  made.account.completions = true;
  pcs.push(made);
  return made;
}

async function admitAt(f: Pc, account: string, twoStep: boolean | null = true, token = f.account.issueToken(account, { twoStep })): Promise<void> {
  const id = identityOf(f);
  const listed = await svcCall(f, token, `/v1/pcs/${id.server_id}`, "PUT", pcPayload(id));
  if (!listed.ok) throw new Error(`The PC was not listed: ${listed.status}`);
  const admitted = await svcCall(f, token, `/v1/pcs/${id.server_id}/admit`, "POST", {});
  if (!admitted.ok) throw new Error(`The PC was not admitted: ${admitted.status}`);
}

async function bindOnePress(f: Pc, account = "acct_1", twoStep: boolean | null = true): Promise<void> {
  await setUpFor(f, account);
  await admitAt(f, account, twoStep);
  expect((await press(f, account)).status).toBe(200);
}

async function removeListing(f: Pc, account = "acct_1", token = f.account.issueToken(account)): Promise<void> {
  expect((await svcCall(f, token, `/v1/pcs/${identityOf(f).server_id}`, "DELETE")).status).toBe(204);
}

async function putListing(f: Pc, account = "acct_1", token = f.account.issueToken(account)) {
  const id = identityOf(f);
  const res = await svcCall(f, token, `/v1/pcs/${id.server_id}`, "PUT", pcPayload(id, "wss://relay.test"));
  expect(res.status).toBe(200);
  return res.json() as Promise<{ pc: { server_id: string; admitted_at?: string | null; completed_at?: string | null } }>;
}

async function pairLocal(f: Pc, label = "Local") {
  const key = await phone();
  const device = f.devices.pairRelay(f.devices.startPairing().code, label, key.spki)!.device;
  return { key, device, creds: authCreds(device.id, key) };
}

async function signIn(f: Parameters<typeof relayConnection>[0], serverId: string, device: AuthCreds,
  features: readonly string[] = listingFeatures, required: readonly string[] = []): Promise<string> {
  const link = await relayConnection(f, { serverId });
  return link.auth(device, features, required).then(() => "admitted", () => bounded(link.serverError));
}

const accountOpen = (f: Parameters<typeof relayConnection>[0], serverId: string, device: AuthCreds, features: readonly string[] = listingFeatures) =>
  signIn(f, serverId, device, [ACCOUNT_OPENS_ALL_FEATURE, ...features], [ACCOUNT_OPENS_ALL_FEATURE]);

async function onePressPc(options: Parameters<typeof pc>[0] = {}, twoStep: boolean | null = null) {
  const f = await pc(options);
  const clock = new TestClock();
  f.devices.useClock(clock);
  await bindOnePress(f, "acct_1", twoStep);
  const token = f.account.issueToken("acct_1");
  const key = await phone();
  f.account.registerSessionKey(token, key.spki, "Phone");
  expect(await mailboxOf(f).readSnapshot()).toMatchObject({ committed: true });
  const serverId = identityOf(f).server_id;
  const id = accountDeviceId(serverId, key.spki);
  const future = Date.now() + JOIN_HOLD_MS + 1;
  const time = spyOn(Date, "now").mockImplementation(() => future);
  f.closes.push(() => time.mockRestore());
  const device = authCreds(id, key);
  expect(f.devices.sessionRow(id)?.role).toBe("drive");
  expect(f.stored().some(r => r.relay_public_key === key.spki)).toBe(false);
  return {
    f, device, serverId, clock, token,
    auth: (d: AuthCreds = device, feat: readonly string[] = listingFeatures) => signIn(f, serverId, d, feat),
    snap: () => mailboxOf(f).readSnapshot(),
    pull: () => mailboxOf(f).pull(),
    remove: () => removeListing(f, "acct_1", token),
    relist: async () => {
      const { pc: listed } = await putListing(f, "acct_1", token);
      expect([listed.server_id, listed.admitted_at ?? null, listed.completed_at ?? null]).toEqual([serverId, null, null]);
    },
  };
}

async function restartedFrom(f: Pc, options: { legacy?: boolean; receipt?: boolean; pull?: boolean; fetch?: (request: Request) => Promise<Response>; edit?: (state: { clears: Record<string, unknown>[] }) => void } = {}) {
  await f.app.stop();
  const stateDir = temps.make("ovis-upgrade-listing-");
  cpSync(f.stateDir, stateDir, { recursive: true });
  const path = join(stateDir, "account-pc.json");
  const state = JSON.parse(readFileSync(path, "utf8"));
  const { listing_id: listing, ...binding } = state.binding ?? {};
  if (options.legacy) writeFileSync(path, JSON.stringify({ ...state, binding }));
  if (options.edit) { options.edit(state); writeFileSync(path, JSON.stringify(state)); }
  if (options.receipt) writeFileSync(join(stateDir, "account-completion.json"), JSON.stringify({ account: binding.account, listing_id: listing }));
  const app = createServer({ ...SERVER_OPTS, stateDir, port: 0, accountOpensAll: true,
    accountService: { url: SVC, fetch: options.fetch ?? f.account.fetch } });
  const closes: (() => void)[] = [];
  restarted.push(async () => { for (const end of closes) end(); await app.stop(); });
  if (options.pull !== false) await app.context.services.accountMailbox.pull();
  return {
    stateDir, app, closes, close() {}, devices: app.context.services.devices,
    listing: listing as string, bindId: binding.bind_id as string,
    binding: () => bindingOf(stateDir), clears: () => clearsOf(stateDir),
    pull: () => app.context.services.accountMailbox.pull(),
  };
}

const updated = (f: Pc, options: Omit<NonNullable<Parameters<typeof restartedFrom>[1]>, "legacy"> = {}) =>
  restartedFrom(f, { ...options, legacy: true });

const mailboxSaying = (f: Pc, change: (body: Record<string, unknown>) => Record<string, unknown> | Response) => async (req: Request): Promise<Response> => {
  const answer = await f.account.fetch(req);
  if (pathOf(req) !== "/v1/pc/mailbox" || !answer.ok) return answer;
  const changed = change(await answer.json() as Record<string, unknown>);
  return changed instanceof Response ? changed : Response.json(changed);
};

async function pcWithLocalPhone(options: Parameters<typeof pc>[0] = {}) {
  const made = await onePressPc(options);
  const { key: local, device: paired, creds: mine } = await pairLocal(made.f);
  const reopen = async (from: Parameters<typeof relayConnection>[0] = made.f) => {
    const link = await relayConnection(from, { serverId: made.serverId });
    await link.auth(mine);
    return link;
  };
  const link = () => linkOf(made.serverId, paired.id, "acct_1", local);
  expect((await sendLink(await reopen(), await link())).status).toBe(200);
  expect(made.f.stored().find(r => r.id === paired.id)?.account).toBe("acct_1");
  return { ...made, local, paired, mine, reopen, link };
}

async function remoteJoin(f: Pc, serverId: string, approver: Awaited<ReturnType<typeof relayConnection>>, key: Phone): Promise<string> {
  f.app.context.services.relay.approvals.openWindow();
  const joiner = await relayConnection(f, { serverId });
  await joiner.hello([PAIR_SAS_FEATURE, PAIR_INTENT_ACCOUNT]);
  const binding = channelBinding(joiner.channel)!;
  const nonce = randomPairNonce();
  const challenge = Promise.withResolvers<string>(), outcome = Promise.withResolvers<string>();
  joiner.onFrame = frame => {
    if (frame.type === FrameType.PAIR_CHALLENGE) challenge.resolve(frame.payload.nonce);
    if (frame.type === FrameType.AUTH_OK) outcome.resolve("admitted");
    if (frame.type === FrameType.SESSION_ERROR) outcome.resolve(frame.payload.code);
  };
  joiner.mux.sendSession({ type: FrameType.PAIR_REQUEST, flags: 0, stream_id: 0,
    payload: { label: "Tablet", public_key: key.spki, commitment: toBase64Url(pairCommitment(binding, key.spki, nonce)) } });
  const digits = pairDigits(binding, key.spki, nonce, fromBase64Url(await bounded(challenge.promise)));
  const request = Promise.withResolvers<string>();
  const unsubscribe = f.app.context.services.relay.approvals.subscribeRemote(list => {
    const prompt = list.find(entry => entry.key === key.spki);
    if (prompt) request.resolve(prompt.id);
  });
  joiner.mux.sendSession({ type: FrameType.PAIR_REVEAL, flags: 0, stream_id: 0, payload: { nonce: toBase64Url(nonce) } });
  const id = await bounded(request.promise).finally(unsubscribe);
  expect((await ask(approver, "/api/relay/pairing", { method: "POST", body: { id, decision: "approve", digits } })).status).toBe(200);
  joiner.mux.sendSession({ type: FrameType.PAIR_CONFIRM, flags: 0, stream_id: 0, payload: { confirmed: true } });
  return bounded(outcome.promise);
}

async function approveKeyProof(f: Pc, writer: WritableStreamDefaultWriter<Uint8Array>) {
  const proof = await provingDevice(f, await f.offerCode());
  await proof.pending;
  const confirm = f.app.context.services.localConfirms!.pending().find(e => e.action.kind === "approve_key")!;
  const admitted = Promise.withResolvers<string>();
  proof.link.onFrame = frame => { if (frame.type === FrameType.AUTH_OK) admitted.resolve(frame.payload.device_id); };
  await writer.write(new TextEncoder().encode(`${JSON.stringify({ approve: confirm.id })}\n`));
  return { id: await bounded(admitted.promise), proof };
}

async function pcWithFirstLinkPhone() {
  const f = await pc();
  await setUpFor(f, "acct_1");
  const key = await phone();
  const paired = await signedInWith(f, await f.tabCode(), key);
  await vouchFor(f, "acct_1", key);
  expect((await sendLink(paired.session, await linkRecord(paired.id, "acct_1", key))).status).toBe(200);
  expect(f.stored().find(r => r.id === paired.id)).toMatchObject({ account: "acct_1", link_moved_key: false, origin: { from: "remote", how: "link", by: null } });
  const mine = authCreds(paired.id, key);
  const opens = async (from: Parameters<typeof relayConnection>[0] = f) =>
    (await relayConnection(from)).auth(mine).then(() => "admitted", () => "refused");
  return { f, key, mine, opens };
}

async function pcJustLinked() {
  const f = await pc();
  await setUpFor(f, "acct_1");
  const serverId = identityOf(f).server_id;
  const { key, device: paired, creds: mine } = await pairLocal(f, "Phone");
  await (await relayConnection(f, { serverId })).auth(mine);
  const session = await relayConnection(f, { serverId });
  await session.auth(mine);
  expect((await sendLink(session, await linkOf(serverId, paired.id, "acct_1", key))).status).toBe(200);
  expect(bindingOf(f.stateDir)).toMatchObject({ account: "acct_1" });
  return { f, serverId, again: () => signIn(f, serverId, mine, [ACCOUNT_OPENS_ALL_FEATURE]), list: () => putListing(f) };
}

async function removedLegacyClearPc() {
  const made = await pcWithLocalPhone();
  const old = await phone();
  const kept = made.f.devices.pairRelayApproved("Old", old.spki, { path: "code" })!.device;
  expect(made.f.devices.originOf(kept.id)).toMatchObject({ how: "digits", by: null });
  await made.remove();
  await made.snap();
  expect(made.f.devices.account()).toBeNull();
  return { ...made, old, kept };
}

async function deviceAuthStatus(app: ReturnType<typeof createServer>, stateDir: string, closes: (() => void)[], id: string, key: Phone) {
  const session = await relayConnection({ app, stateDir, closes, close() {} });
  return session.auth(authCreds(id, key)).then(async () => (await ask(session, "/api/devices")).status, () => 401);
}

test("removed PC: not_listed closes the open account session and keeps the local pairing", async () => {
  let refusal: unknown;
  const { f, device, serverId, remove, snap } = await onePressPc({ accountFetch: async (req, svc) => {
    const res = await svc.fetch(req);
    if (pathOf(req) === "/v1/pc/snapshot" && res.status === 403) refusal = await res.clone().json();
    return res;
  } });
  const local = await pairLocal(f);
  using audit = spyOn(console, "info").mockImplementation(() => {});
  const [link, second] = [await relayConnection(f, { serverId }), await relayConnection(f, { serverId })];
  expect(await link.auth(device)).toMatchObject({ role: "drive" });
  expect(await second.auth(device)).toMatchObject({ role: "drive" });
  await remove();
  await snap();
  expect(refusal).toMatchObject({ error: { code: "not_listed" } });
  expect(await bounded(link.serverError, 2000)).toBe("auth_revoked");
  await bounded(Promise.all([link.closed, second.closed]), 2000);
  expect([f.devices.serviceBinding(), f.devices.sessionRow(device.id)]).toEqual([null, null]);
  const next = await relayConnection(f, { serverId });
  await expect(next.auth(device)).rejects.toThrow("Relay closed before admission");
  expect(await next.serverError).toBe("auth_failed");
  expect(await (await relayConnection(f, { serverId })).auth(local.creds)).toMatchObject({ role: local.device.role });
  const time = expect.any(String);
  expect(audit.mock.calls.map(([line]) => JSON.parse(line))).toEqual(expect.arrayContaining([
    { time, event: "relay.session.accepted", role: "drive", origin: "account", device_no: expect.any(Number) },
    { time, event: "relay.session.closed", reason: "auth_revoked" },
    { time, event: "account.snapshot.refused", status: 403, reason: "not_listed" },
    { time, event: "account.binding.cleared", reason: "unlisted" },
    { time, event: "account.sessions.closed", count: 2 },
    { time, event: "relay.session.accepted", role: local.device.role, origin: "local-pairing", device_no: expect.any(Number) },
  ]));
});

test("removed PC: an idle PC learns of removal at the five-minute poll", async () => {
  jest.useFakeTimers();
  try {
    const { f, remove } = await onePressPc();
    await remove();
    jest.advanceTimersByTime(5 * 60_000);
    jest.useRealTimers();
    await mailboxOf(f).settle();
    expect(f.devices.account()).toBeNull();
  } finally { jest.useRealTimers(); }
});

test("removed PC: a grant after the last answer lapsed waits for the service, not the next periodic poll", async () => {
  let validating = false;
  const asked = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const { f, device, serverId, remove, clock } = await onePressPc({ accountFetch: async (req, svc) => {
    if (validating) { asked.resolve(); await resume.promise; }
    return svc.fetch(req);
  } });
  clock.advance(LISTING_CONFIRMED_MS);
  const next = await relayConnection(f, { serverId });
  validating = true;
  const verdict = next.auth(device).then(() => "admitted", () => next.serverError);
  try {
    expect(await bounded(Promise.race([asked.promise.then(() => "checking"), verdict]))).toBe("checking");
    await remove();
  } finally { resume.resolve(); }
  expect(await bounded(verdict)).toBe("auth_failed");
});

test("listing confirmation: an outage says so, clears nothing and cannot interrupt a local pairing", async () => {
  const net = offlineSwitch();
  const { f, device, clock, auth } = await onePressPc({ accountFetch: net.accountFetch });
  const local = await pairLocal(f);
  const binding = f.devices.serviceBinding();
  clock.advance(LISTING_CONFIRMED_MS);
  net.setOffline(true);
  using audit = spyOn(console, "info").mockImplementation(() => {});
  expect(await auth(local.creds, [])).toBe("admitted");
  expect([await auth(device, []), await auth()]).toEqual(["internal_error", "account_unreachable"]);
  expect(audit.mock.calls.map(([line]) => JSON.parse(line)).filter(l => l.event === "relay.session.closed").map(l => l.reason))
    .toEqual(["account_unreachable", "account_unreachable"]);
  expect([f.devices.serviceBinding(), f.devices.sessionRow(device.id)?.role]).toEqual([binding, "drive"]);
  net.setOffline(false);
  expect(await auth()).toBe("admitted");
});

test("listing confirmation: an account service that does not answer is an outage before the device's own 10 seconds run out", async () => {
  const asked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let hung = false;
  const { f, device, serverId, clock } = await onePressPc({ accountFetch: async (req, svc) => {
    if (hung) { asked.resolve(); await release.promise; }
    return svc.fetch(req);
  } });
  clock.advance(LISTING_CONFIRMED_MS);
  hung = true;
  const session = new TestClock();
  const link = await relayConnection(f, { serverId, clock: session });
  const verdict = link.auth(device, listingFeatures).then(() => "admitted", () => bounded(link.serverError));
  try {
    await bounded(asked.promise);
    session.advance(3_999);
    expect(await Promise.race([verdict, Promise.resolve("waiting")])).toBe("waiting");
    session.advance(1);
    expect(await verdict).toBe("account_unreachable");
  } finally { hung = false; release.resolve(); }
  expect(f.devices.serviceBinding()).not.toBeNull();
});

test("listing confirmation: a reconnect burst shares one check until exactly 60 monotonic seconds", async () => {
  const { f, clock, auth } = await onePressPc();
  clock.advance(LISTING_CONFIRMED_MS);
  const start = completionChecks(f);
  await Promise.all([auth(), auth(), auth()]);
  expect(completionChecks(f) - start).toBe(1);
  clock.advance(LISTING_CONFIRMED_MS - 1);
  expect([await auth(), completionChecks(f) - start]).toEqual(["admitted", 1]);
  clock.advance(1);
  expect([await auth(), completionChecks(f) - start]).toEqual(["admitted", 2]);
});

test("listing confirmation: neither an outage, a failed check nor a clock set back stretches a positive answer", async () => {
  const net = offlineSwitch();
  const { f, clock, auth } = await onePressPc({ accountFetch: net.accountFetch });
  clock.advance(LISTING_CONFIRMED_MS);
  expect(await auth()).toBe("admitted");
  net.setOffline(true);
  clock.advance(LISTING_CONFIRMED_MS - 1);
  expect(await auth()).toBe("admitted");
  clock.advance(1);
  expect([await auth(), await auth()]).toEqual(["account_unreachable", "account_unreachable"]);
  net.setOffline(false);
  const start = completionChecks(f);
  expect([await auth(), completionChecks(f) - start]).toEqual(["admitted", 1]);
  const wall = Date.now();
  const time = spyOn(Date, "now");
  time.mockImplementation(() => wall - 1);
  expect([await auth(), completionChecks(f) - start]).toEqual(["admitted", 2]);
  time.mockImplementation(() => wall + LISTING_CONFIRMED_MS);
  expect([await auth(), completionChecks(f) - start]).toEqual(["admitted", 3]);
});

test.each(["unbind", "listing_changed", "identity_reset"] as const)("listing confirmation: %s supersedes a warm grant", async why => {
  const { f, remove, relist, snap, auth } = await onePressPc();
  expect(await auth()).toBe("admitted");
  if (why === "unbind") f.devices.clearAccountBinding("unlisted", "account");
  else if (why === "identity_reset") await f.app.context.services.relay.resetIdentity();
  else { await remove(); await relist(); await snap(); }
  expect(f.devices.serviceBinding()).toBeNull();
  expect(await auth()).toBe(why === "identity_reset" ? "auth_failed" : "account_readd_required");
});

test("listing confirmation: a removal the PC has not read ends the account's sessions at the first sign-in after the 60 seconds", async () => {
  const { f, device, serverId, remove, relist, clock, auth } = await onePressPc();
  clock.advance(LISTING_CONFIRMED_MS);
  const open = await relayConnection(f, { serverId });
  expect(await open.auth(device, listingFeatures)).toMatchObject({ role: "drive" });
  await remove();
  await relist();
  clock.advance(LISTING_CONFIRMED_MS - 1);
  const within = await relayConnection(f, { serverId });
  expect(await within.auth(device, listingFeatures)).toMatchObject({ role: "drive" });
  clock.advance(1);
  expect(await auth()).toBe("account_readd_required");
  expect(f.devices.serviceBinding()).toBeNull();
  expect(clearsOf(f.stateDir).at(-1)).toMatchObject({ reason: "unlisted", by: "account" });
  expect(await accountOpen(f, serverId, device)).toBe("account_readd_required");
  expect(await bounded(open.serverError, 2000)).toBe("auth_revoked");
  await bounded(Promise.all([open.closed, within.closed]), 2000);
});

test("upgrade: a binding without a listing ID pins the listing of its kept completion receipt", async () => {
  const { f, device, serverId } = await onePressPc();
  const now = await updated(f, { receipt: true });
  expect(now.binding()).toMatchObject({ bind_id: now.bindId, listing_id: now.listing });
  expect(await signIn(now, serverId, device)).toBe("admitted");
});

const onPath = (p: string, make: () => Response) => (req: Request) => pathOf(req) === p ? make() : null;
test.each([
  ["a kept completion receipt is not spent by a pull whose read failed", true, false, onPath("/v1/pc/snapshot", () => new Response(null, { status: 503 }))],
  ["an outage for the kept receipt", true, true, onPath("/v1/pc/complete", () => new Response(null, { status: 503 }))],
  ["a hidden 404 for the kept receipt", true, true, onPath("/v1/pc/complete", () => Response.json({ error: { code: "not_found", message: "Unknown request" } }, { status: 404 }))],
  ["a 409 that names no changed listing for the kept receipt", true, true, onPath("/v1/pc/complete", () => Response.json({ error: { code: "try_again", message: "Send it again" } }, { status: 409 }))],
  ["a success with no completion time for the kept receipt", true, true, onPath("/v1/pc/complete", () => Response.json({}))],
  ["the account service down with nothing to ask about", false, true, () => new Response(null, { status: 503 })],
  ["a mailbox call that fails", false, true, onPath("/v1/pc/mailbox", () => new Response(null, { status: 503 }))],
  ["a mailbox call that does not parse", false, true, onPath("/v1/pc/mailbox", () => new Response("<html>", { status: 200 }))],
  ["a last page that does not parse", false, false, onPath("/v1/pc/snapshot", () => Response.json({ last: true }))],
  ["the test service omitting listing_admitted", false, true, null],
] as const)("upgrade: %s clears no binding, and pins once the service answers", async (_case, receipt, checkUnreachable, fail) => {
  const { f, device, serverId } = await onePressPc();
  let failing = true;
  if (fail === null) f.account.saysListingAdmitted = false;
  const now = await updated(f, { receipt, ...(fail ? { fetch: async req => (failing ? fail(req) : null) ?? f.account.fetch(req) } : {}) });
  expect(now.binding()).toEqual({ account: "acct_1", bind_id: now.bindId, service: true });
  expect(now.clears()).toEqual(clearsOf(f.stateDir));
  if (checkUnreachable) expect(await signIn(now, serverId, device)).toBe("account_unreachable");
  failing = false;
  if (fail === null) f.account.saysListingAdmitted = true;
  await now.pull();
  expect(now.binding()).toMatchObject({ bind_id: now.bindId, listing_id: now.listing });
  expect(await signIn(now, serverId, device)).toBe("admitted");
});

test.each([false, true] as const)("upgrade: with a relisted listing and no receipt the service confirms (receipt kept: %p) the PC leaves the account and says to add it again", async receipt => {
  const { f, device, serverId, remove, relist } = await onePressPc();
  const local = await pairLocal(f);
  await remove();
  await relist();
  const completions = completionChecks(f);
  const admissions = () => f.account.requests.filter(p => p === "POST /v1/pc/admission").length;
  const taken = admissions();
  const now = await updated(f, { receipt });
  expect([admissions(), now.binding(), now.devices.account(), completionChecks(f) - completions, now.devices.sessionRow(device.id)])
    .toEqual([taken, null, null, receipt ? 1 : 0, null]);
  expect([await signIn(now, serverId, device), await signIn(now, serverId, local.creds, [])]).toEqual(["account_readd_required", "admitted"]);
  expect([await accountOpen(now, serverId, device), await accountOpen(now, serverId, device, [])]).toEqual(["account_readd_required", "unsupported_extension"]);
  const stranger = await phone();
  expect([await accountOpen(now, serverId, authCreds(accountDeviceId(serverId, stranger.spki), stranger)), await accountOpen(now, serverId, { ...device, keys: stranger.keys })]).toEqual(["auth_failed", "auth_failed"]);
  await admitAt(f, "acct_1");
  expect(await pressOnce(now.app.context.services, "acct_1")).toEqual({ account: "acct_1" });
  expect(now.binding()).toMatchObject({ account: "acct_1", service: true, listing_id: expect.stringMatching(/^[0-9a-f]{32}$/) });
  expect(now.binding().listing_id).not.toBe(now.listing);
  expect(await accountOpen(now, serverId, device)).toBe("held");
  const held = Date.now();
  spyOn(Date, "now").mockImplementation(() => held + JOIN_HOLD_MS + 1);
  expect(await accountOpen(now, serverId, device)).toBe("admitted");
});

test.each([
  ["a sign-in with no two-step, on an account never used before", null],
  ["a two-step sign-in", true],
] as const)("upgrade: a PC its account added in one press (%s) stays in the account with no add: its binding pins the listing the service says it admitted", async (_case, twoStep) => {
  const { f, device, serverId } = await onePressPc({}, twoStep);
  const { creds: mine } = await pairLocal(f);
  using audit = spyOn(console, "info").mockImplementation(() => {});
  const now = await updated(f, { pull: false });
  expect(now.binding()).toEqual({ account: "acct_1", bind_id: now.bindId, service: true });
  await now.pull();
  expect(now.binding()).toEqual({ account: "acct_1", bind_id: now.bindId, service: true, listing_id: now.listing });
  const [pairedSession, accountSession] = [await relayConnection(now, { serverId }), await relayConnection(now, { serverId })];
  expect(await pairedSession.auth(mine)).toMatchObject({ role: "drive" });
  expect(await accountSession.auth(device, listingFeatures)).toMatchObject({ role: "drive" });
  await now.pull();
  await now.pull();
  const status = (await ask(pairedSession, "/api/account/status")).body as { account?: unknown; pc_add_required?: unknown };
  expect([status.account, status.pc_add_required, (await ask(accountSession, "/api/devices")).status]).toEqual(["acct_1", undefined, 200]);
  expect(now.clears()).toEqual(clearsOf(f.stateDir));
  expect(audit.mock.calls.map(c => String(c[0])).filter(l => l.includes("account.binding.cleared") || l.includes("account_readd_required"))).toEqual([]);
  const again = await restartedFrom({ ...f, stateDir: now.stateDir, app: now.app } as Pc);
  expect(again.binding()).toMatchObject({ bind_id: now.bindId, listing_id: now.listing });
  expect([await signIn(again, serverId, device), await signIn(again, serverId, mine, [])]).toEqual(["admitted", "admitted"]);
});

test.each([
  ["an account service from before the field, which omits it", (body: Record<string, unknown>) => { const { listing_admitted: _, ...old } = body; return old; }],
  ["a field that is no yes or no", (body: Record<string, unknown>) => ({ ...body, listing_admitted: "true" })],
  ["a yes beside a listing that does not parse", (body: Record<string, unknown>) => ({ ...body, listing_id: "the-first" })],
  ["a yes beside no listing", (body: Record<string, unknown>) => ({ ...body, listing_id: null, listing_admitted: true })],
  ["a yes that names no listing at all", (body: Record<string, unknown>) => { const { listing_id: _, ...rest } = body; return rest; }],
] as const)("upgrade: %s neither pins nor clears: the account's device is told the service gave no answer, a device paired at the PC opens it, and the binding pins once the service says", async (_case, change) => {
  const { f, device, serverId } = await onePressPc();
  const { creds: mine } = await pairLocal(f);
  let silent = true;
  const now = await updated(f, { fetch: req => silent ? mailboxSaying(f, change)(req) : f.account.fetch(req) });
  expect(now.binding()).toEqual({ account: "acct_1", bind_id: now.bindId, service: true });
  expect(now.clears()).toEqual(clearsOf(f.stateDir));
  expect([await signIn(now, serverId, device), await signIn(now, serverId, device, []), await signIn(now, serverId, mine, [])])
    .toEqual(["account_unreachable", "internal_error", "admitted"]);
  now.devices.staleAccountMembers();
  expect([await signIn(now, serverId, mine, []), await signIn(now, serverId, device)]).toEqual(["admitted", "account_unreachable"]);
  await now.pull();
  expect([now.binding(), now.devices.account()]).toEqual([{ account: "acct_1", bind_id: now.bindId, service: true }, "acct_1"]);
  silent = false;
  await now.pull();
  expect(now.binding()).toMatchObject({ bind_id: now.bindId, listing_id: now.listing });
  expect(await signIn(now, serverId, device)).toBe("admitted");
});

test("upgrade: while the service does not say, a device another device of the account approved waits, and a linked phone paired at the PC approves nothing for the account", async () => {
  const { f, serverId, mine, reopen } = await pcWithLocalPhone();
  const tablet = await phone();
  expect(await remoteJoin(f, serverId, await reopen(), tablet)).toBe("admitted");
  const approved = f.stored().find(r => r.relay_public_key === tablet.spki)!;
  expect(approved).toMatchObject({ member_approved_in: "acct_1" });
  f.account.saysListingAdmitted = false;
  const now = await updated(f);
  expect(now.binding()).toEqual({ account: "acct_1", bind_id: now.bindId, service: true });
  expect([await signIn(now, serverId, mine, []), await signIn(now, serverId, authCreds(approved.id, tablet))]).toEqual(["admitted", "account_unreachable"]);
  expect([now.devices.catchingUp(mine.id), now.devices.catchingUp(mine.id, false), now.devices.catchingUp(approved.id), now.devices.isAccountApprover(mine.id)])
    .toEqual([false, true, true, false]);
  f.account.saysListingAdmitted = true;
  await now.pull();
  expect([now.devices.catchingUp(mine.id, false), now.devices.catchingUp(approved.id), now.devices.isAccountApprover(mine.id)]).toEqual([false, false, true]);
  expect(await signIn(now, serverId, authCreds(approved.id, tablet))).toBe("admitted");
});

test.each([
  ["the listing a device wrote again", "string", async (t: Awaited<ReturnType<typeof onePressPc>>) => { await t.remove(); await t.relist(); }],
  ["no listing", "object", async (t: Awaited<ReturnType<typeof onePressPc>>) => { await t.remove(); }],
  ["a replacement listing another device admitted", "string", async (t: Awaited<ReturnType<typeof onePressPc>>) => { await t.remove(); await t.relist(); await admitAt(t.f, "acct_1"); }],
] as const)("upgrade: a no beside %s clears the binding, and the PC waits to be added again at the PC", async (_case, named, before) => {
  const made = await onePressPc();
  await before(made);
  const said: unknown[] = [];
  const now = await updated(made.f, { fetch: mailboxSaying(made.f, body => { said.push([typeof body.listing_id, body.listing_admitted]); return body; }) });
  expect(said.at(-1)).toEqual([named, false]);
  expect([now.binding(), now.devices.addAtPcRequired(), now.devices.sessionRow(made.device.id)]).toEqual([null, true, null]);
  expect(await signIn(now, made.serverId, made.device)).toBe("account_readd_required");
});

test("upgrade: a yes that comes back after the binding it was asked for is gone pins nothing", async () => {
  const { f, device, serverId } = await onePressPc();
  const held = Promise.withResolvers<void>(), asked = Promise.withResolvers<void>();
  let holding = false;
  const now = await updated(f, { pull: false, fetch: async req => {
    const answer = await f.account.fetch(req);
    if (holding && pathOf(req) === "/v1/pc/mailbox") { asked.resolve(); await held.promise; }
    return answer;
  } });
  const completions = completionChecks(f);
  holding = true;
  const refused = signIn(now, serverId, device);
  await bounded(asked.promise);
  holding = false;
  expect(now.devices.clearAccountBinding("unlisted", "account")).toBe(true);
  held.resolve();
  expect([await refused, now.binding(), completionChecks(f)]).toEqual(["account_readd_required", null, completions]);
});

test.each([
  ["an empty completed_at", { completed_at: "" }],
  ["a completed_at that is no time", { completed_at: "soon" }],
  ["a completed_at that only parses", { completed_at: "0" }],
  ["a completed_at on a day that does not exist", { completed_at: "2026-02-30T00:00:00.000Z" }],
  ["no completed_at", {}],
  ["a null body", null],
] as const)("listing confirmation: a completion answered 200 with %s confirms nothing", async (_case, body) => {
  let garbled = false;
  const { f, clock, auth, snap } = await onePressPc({ accountFetch: async (req, svc) => {
    const answer = await svc.fetch(req);
    return garbled && pathOf(req) === "/v1/pc/complete" && answer.ok ? Response.json(body) : answer;
  } });
  const binding = f.devices.serviceBinding();
  clock.advance(LISTING_CONFIRMED_MS);
  garbled = true;
  expect(await auth()).toBe("account_unreachable");
  expect(await snap()).toMatchObject({ committed: false });
  expect(f.devices.serviceBinding()).toBe(binding);
});

test("the completion receipt is kept until the service takes it or says its listing changed", async () => {
  let answer: (() => Response) | null = () => Response.json(null);
  const f = await pc({ accountFetch: async (req, svc) => answer !== null && pathOf(req) === "/v1/pc/complete" ? answer() : svc.fetch(req) });
  await bindOnePress(f, "acct_1", null);
  const kept = () => JSON.parse(readFileSync(join(f.stateDir, "account-completion.json"), "utf8"));
  const receipt = { account: "acct_1", listing_id: f.devices.serviceListing() };
  expect(kept()).toEqual(receipt);
  for (const next of [() => Response.json({ completed_at: "" }), () => Response.json({ error: { code: "try_again" } }, { status: 409 }), () => new Response(null, { status: 503 })]) {
    answer = next;
    await mailboxOf(f).pull();
    expect(kept()).toEqual(receipt);
  }
  answer = null;
  await mailboxOf(f).pull();
  expect(kept()).toBeNull();
});

test.each([
  ["no listing ID", (body: Record<string, unknown>) => { const { listing_id: _, ...rest } = body; return rest; }],
  ["a null listing ID", (body: Record<string, unknown>) => ({ ...body, listing_id: null })],
  ["a malformed listing ID", (body: Record<string, unknown>) => ({ ...body, listing_id: "L1" })],
] as const)("a press whose admission names %s binds nothing", async (_case, change) => {
  const f = await pc({ accountFetch: async (req, svc) => {
    const answer = await svc.fetch(req);
    return pathOf(req) === "/v1/pc/admission" && answer.ok ? Response.json(change(await answer.json())) : answer;
  } });
  await setUpFor(f, "acct_1");
  await admitAt(f, "acct_1", null);
  const pressed = await press(f, "acct_1");
  expect([pressed.status, pressed.body.error?.code, f.devices.account()]).toEqual([502, "listing_unnamed", null]);
});

test.each([
  ["with the account service down", () => true, true],
  ["whose reads fail while the listing is confirmed", (req: Request) => pathOf(req) === "/v1/pc/snapshot", false],
] as const)("listing confirmation: after a restart %s, a device from before the account codes keeps its key", async (_case, fail, checkUnreachable) => {
  const { f, device, serverId } = await onePressPc();
  const now = await restartedFrom(f, { fetch: async req => fail(req) ? new Response(null, { status: 503 }) : f.account.fetch(req) });
  expect([await signIn(now, serverId, device, []), await signIn(now, serverId, device, [ACCOUNT_OPENS_ALL_FEATURE])]).toEqual(["internal_error", "held"]);
  if (checkUnreachable) {
    expect(await signIn(now, serverId, device)).toBe("account_unreachable");
    expect(now.binding()).toMatchObject({ bind_id: now.bindId, listing_id: now.listing });
  }
});

test("one press: a listing replaced between the admission and the first read releases no account row", async () => {
  let replace: (() => Promise<void>) | null = null;
  const f = await pc({ accountFetch: async (req, svc) => {
    if (pathOf(req) === "/v1/pc/complete") return new Response(null, { status: 503 });
    const answer = await svc.fetch(req);
    if (pathOf(req) === "/v1/pc/admission" && replace !== null) { const run = replace; replace = null; await run(); }
    return answer;
  } });
  await setUpFor(f, "acct_1");
  await admitAt(f, "acct_1");
  const token = f.account.issueToken("acct_1"), key = await phone();
  f.account.registerSessionKey(token, key.spki, "Phone");
  replace = async () => { await removeListing(f, "acct_1", token); await putListing(f, "acct_1", token); };
  await press(f, "acct_1");
  expect(replace).toBeNull();
  expect(f.devices.has(accountDeviceId(identityOf(f).server_id, key.spki))).toBe(false);
});

test("a snapshot read whose listing is replaced before its last page releases nothing", async () => {
  let replace: (() => Promise<void>) | null = null;
  const { f, serverId, remove, relist, snap } = await onePressPc({ accountFetch: async (req, svc) => {
    if (replace !== null && pathOf(req) === "/v1/pc/snapshot" && (await req.clone().json()).page === 1) { const run = replace; replace = null; await run(); }
    return svc.fetch(req);
  } });
  const late = await phone();
  f.account.registerDevice("acct_1", late.spki, "Late");
  for (let i = 0; i < 100; i++) f.account.registerDevice("acct_1", (await phone()).spki, `Device ${i}`);
  replace = async () => { await remove(); await relist(); };
  expect(await snap()).toMatchObject({ committed: false });
  expect(replace).toBeNull();
  expect(f.devices.has(accountDeviceId(serverId, late.spki))).toBe(false);
});

test("listing confirmation: an AUTH_OK that leaves the queue after the 60 seconds admits nobody", async () => {
  const { f, device, serverId, clock, auth } = await onePressPc();
  clock.advance(LISTING_CONFIRMED_MS);
  const link = await relayConnection(f, { serverId });
  const mux = link.session.mux, enqueue = mux.enqueueControl.bind(mux);
  const queued = Promise.withResolvers<() => void>();
  mux.enqueueControl = (frame, ...rest) => frame.type === FrameType.AUTH_OK ? queued.resolve(() => enqueue(frame, ...rest)) : enqueue(frame, ...rest);
  const verdict = link.auth(device, listingFeatures).then(() => "admitted", () => bounded(link.serverError));
  const send = await bounded(queued.promise);
  clock.advance(LISTING_CONFIRMED_MS);
  send();
  expect([await verdict, await auth()]).toEqual(["timeout", "admitted"]);
});

test("listing confirmation: a later check that fails ends a warm answer", async () => {
  const net = offlineSwitch("/v1/pc/complete");
  const { clock, auth, snap } = await onePressPc({ accountFetch: net.accountFetch });
  clock.advance(LISTING_CONFIRMED_MS);
  expect(await auth()).toBe("admitted");
  net.setOffline(true);
  clock.advance(1_000);
  expect(await snap()).toMatchObject({ committed: false });
  expect(await auth()).toBe("account_unreachable");
});

test("removed PC: a signed-in phone paired at the PC that reopens its saved connection does not put the PC back", async () => {
  const { f, device, serverId, remove, relist, reopen, link, mine, snap, pull, auth } = await pcWithLocalPhone();
  await remove();
  await snap();
  expect(f.devices.account()).toBeNull();
  const again = await reopen();
  const refused = await sendLink(again, await link());
  expect([refused.status, refused.body.error?.code, bindingOf(f.stateDir)]).toEqual([409, "account_mismatch", null]);
  expect((await ask(again, "/api/account/status")).body).toMatchObject({ account: null, pc_add_required: true });
  expect(f.stored().find(r => r.id === mine.id)?.account).toBeUndefined();
  await relist();
  expect([await pull(), f.devices.account(), await auth()]).toEqual([0, null, "account_readd_required"]);
  const now = await restartedFrom(f);
  const reopened = await reopen(now);
  expect((await ask(reopened, "/api/account/status")).body).toMatchObject({ account: null, pc_add_required: true });
  expect([now.binding(), (await sendLink(reopened, await link())).status, await signIn(now, serverId, device)]).toEqual([null, 409, "account_readd_required"]);
});

test.each([
  ["a code this PC issued itself", true],
  ["a code a paired device asked for", false],
] as const)("removed PC: %s brings it into the account again: %p", async (_case, atPc) => {
  const { f, remove, reopen, link, local, paired, snap } = await pcWithLocalPhone();
  await remove();
  await snap();
  expect(f.devices.account()).toBeNull();
  f.devices.pairingForNoAccount(atPc ? null : paired.id, Date.now(), "acct_1");
  await vouchFor(f, "acct_1", local);
  expect([(await sendLink(await reopen(), await link())).status, f.devices.account(), (await f.status()).pc_add_required])
    .toEqual([atPc ? 200 : 409, atPc ? "acct_1" : null, atPc ? undefined : true]);
});

test.each(["first-link", "recover"] as const)("T56: the hour without a whole read keeps a %s phone linked with the same key and suspends its account authority", async how => {
  const f = await pc(), clock = new TestClock(), key = await phone();
  f.devices.useClock(clock);
  let id: string;
  if (how === "first-link") {
    await setUpFor(f, "acct_1");
    const paired = await signedInWith(f, await f.tabCode(), key);
    await vouchFor(f, "acct_1", key);
    expect((await sendLink(paired.session, await linkRecord(paired.id, "acct_1", key))).status).toBe(200);
    expect(f.stored().find(r => r.id === paired.id)).toMatchObject({ account: "acct_1", origin: { from: "remote", how: "link" } });
    id = paired.id;
  } else {
    const redeemed = f.devices.redeemCode(f.devices.startAccountPairing("acct_1").code, "qr", key.spki);
    if (!redeemed.ok) throw new Error("The recovered key did not reserve the code");
    const waiting = f.devices.admitConfirmed({ codeId: redeemed.codeId, key: key.spki, label: "Phone", source: "recover", by: "alice" })!;
    expect(f.devices.linkAccountKey(waiting.id, key.spki, key.spki, "acct_1", "", true)).toMatchObject({ id: waiting.id });
    expect(f.devices.originOf(waiting.id)).toMatchObject({ from: "recover" });
    id = waiting.id;
  }
  await firstPairingRead(f);
  const mine = authCreds(id, key), open = await relayConnection(f);
  await open.auth(mine);
  expect(f.devices.isAccountApprover(id)).toBe(true);
  f.account.opensAll = false;
  clock.advance(STALE_READ_MS);
  expect([f.devices.isAccountApprover(id), (await ask(open, "/api/health")).status]).toEqual([false, 200]);
  expect(await (await relayConnection(f)).auth(mine)).toMatchObject({ role: "drive" });
  if (how === "first-link") {
    f.account.opensAll = true;
    expect(await mailboxOf(f).readSnapshot()).toMatchObject({ committed: true });
    expect(f.devices.isAccountApprover(id)).toBe(true);
  }
});

test("update: a removal from before the add-at-the-PC rule whose state folder takes no write does not keep the PC from starting, and counts no approval", async () => {
  const { f, serverId, old, kept } = await removedLegacyClearPc();
  const rename = privateStateFs.renameSync;
  using _fault = spyOn(privateStateFs, "renameSync").mockImplementation((from, to) => {
    if (String(to).endsWith("/account-pc.json")) throw new Error("the folder takes no write");
    rename(from, to);
  });
  const now = await restartedFrom(f, { edit: state => { delete state.clears.at(-1)!["admits"]; } });
  expect([now.devices.addAtPcRequired(), now.devices.approvedAtPcSinceClear(kept.id)]).toEqual([true, false]);
  expect(await (await relayConnection(now, { serverId })).auth(authCreds(kept.id, old))).toMatchObject({ role: "drive" });
});

test("update: an account's removal from before the add-at-the-PC rule counts no approval from before this version first read it", async () => {
  const { f, serverId, old, kept } = await removedLegacyClearPc();
  const now = await restartedFrom(f, { edit: state => { delete state.clears.at(-1)!["admits"]; } });
  const linkAs = async (id: string, key: Phone) => {
    const session = await relayConnection(now, { serverId });
    await session.auth(authCreds(id, key));
    return (await sendLink(session, await linkOf(serverId, id, "acct_1", key))).status;
  };
  expect([await linkAs(kept.id, old), now.devices.account()]).toEqual([409, null]);
  const fresh = await phone();
  const approved = now.devices.pairRelayApproved("New", fresh.spki, { path: "code" })!.device;
  expect([await linkAs(approved.id, fresh), now.devices.account()]).toEqual([200, "acct_1"]);
});

test("listing confirmation: a join a member approves from afar makes no device while the listing cannot be confirmed", async () => {
  const net = offlineSwitch("/v1/pc/complete");
  const { f, serverId, clock, reopen } = await pcWithLocalPhone({ accountFetch: net.accountFetch });
  clock.advance(LISTING_CONFIRMED_MS);
  net.setOffline(true);
  const tablet = await phone();
  expect(await remoteJoin(f, serverId, await reopen(), tablet)).toBe("internal_error");
  expect(f.stored().some(r => r.relay_public_key === tablet.spki)).toBe(false);
  net.setOffline(false);
  expect(await remoteJoin(f, serverId, await reopen(), tablet)).toBe("admitted");
});

test("a snapshot whose listing cannot be confirmed still applies its blocks, and releases nothing", async () => {
  const net = offlineSwitch("/v1/pc/complete");
  const { f, device, serverId, token, snap } = await onePressPc({ accountFetch: net.accountFetch });
  const [target, late] = [await phone(), await phone()];
  f.account.registerDevice("acct_1", target.spki, "Target");
  expect(await snap()).toMatchObject({ committed: true });
  f.account.registerDevice("acct_1", late.spki, "Late");
  const block = await signSafetyRecord({ v: 1, kind: "block", account: "acct_1", target: target.spki, target_no: 2,
    signer: device.publicKey, signer_no: 1, signed_at: new Date().toISOString(), nonce: newRecordId() }, device.keys.privateKey);
  expect((await svcCall(f, token, "/v1/safety-records", "POST", { record: block })).status).toBeLessThan(300);
  net.setOffline(true);
  expect(await snap()).toMatchObject({ committed: false, denials: 1 });
  expect(f.app.context.services.safetyLog?.inForce.blocks.map(e => e.record.id)).toContain(block.id);
  expect(f.devices.has(accountDeviceId(serverId, late.spki))).toBe(false);
});

test("listing confirmation: a sign-in whose row starts to wait for a read while its listing is asked about is held, not refused", async () => {
  let atAsk: (() => void) | null = null;
  const { device, clock, auth } = await onePressPc({ accountFetch: async (req, svc) => {
    if (atAsk !== null && pathOf(req) === "/v1/pc/complete") { const run = atAsk; atAsk = null; run(); }
    return svc.fetch(req);
  } });
  clock.advance(STALE_READ_MS - 1_000);
  atAsk = () => clock.advance(1_000);
  const feat = [ACCOUNT_OPENS_ALL_FEATURE, ACCOUNT_LISTING_ERRORS];
  expect(await auth(device, feat)).toBe("held");
  expect(atAsk).toBeNull();
  expect(await auth(device, feat)).toBe("admitted");
});

test("listing confirmation: a yes that arrives after a later check failed is not kept", async () => {
  let held: { promise: Promise<void> } | null = null, offline = false;
  const reached = Promise.withResolvers<void>();
  const { clock, auth, snap } = await onePressPc({ accountFetch: async (req, svc) => {
    if (pathOf(req) !== "/v1/pc/complete") return svc.fetch(req);
    if (offline) return new Response(null, { status: 503 });
    const answer = await svc.fetch(req);
    if (held !== null) { const wait = held; held = null; offline = true; reached.resolve(); await wait.promise; }
    return answer;
  } });
  clock.advance(LISTING_CONFIRMED_MS);
  const release = Promise.withResolvers<void>();
  held = release;
  const first = auth();
  await bounded(reached.promise);
  expect(await snap()).toMatchObject({ committed: false });
  release.resolve();
  expect([await first, await auth()]).toEqual(["account_unreachable", "account_unreachable"]);
});

test("removed PC: a device whose digits the owner approves on the PC after it left brings it into the account again", async () => {
  const { f, serverId, remove, reopen, link, snap } = await pcWithLocalPhone();
  await remove();
  await snap();
  expect(f.devices.account()).toBeNull();
  const key = await phone(), approved = f.devices.pairRelayApproved("Tablet", key.spki, { path: "code" })!.device;
  expect(f.devices.originOf(approved.id)).toMatchObject({ how: "digits", by: null });
  expect((await sendLink(await reopen(), await link())).status).toBe(409);
  const session = await relayConnection(f, { serverId });
  await session.auth(authCreds(approved.id, key));
  expect([(await sendLink(session, await linkOf(serverId, approved.id, "acct_1", key))).status, f.devices.account()]).toEqual([200, "acct_1"]);
});

test("removed PC: a phone that paired with the PC's own first-link code and kept its key keeps its own access when the account removes the PC", async () => {
  const { f, mine, opens } = await pcWithFirstLinkPhone();
  await firstPairingRead(f);
  await mailboxOf(f).pull();
  await removeListing(f);
  await mailboxOf(f).pull();
  expect(f.devices.account()).toBeNull();
  expect(f.stored().find(r => r.id === mine.id)).toMatchObject({ role: "drive" });
  expect(f.stored().find(r => r.id === mine.id)?.account).toBeUndefined();
  expect([await opens(), await opens(await restartedFrom(f))]).toEqual(["admitted", "admitted"]);
});

test("upgrade: the clear of a binding without a listing ID keeps a phone that paired with the PC's own first-link code and kept its key", async () => {
  const { f, key, mine, opens } = await pcWithFirstLinkPhone();
  expect([f.devices.clearAccountBinding("unlisted", "account"), await opens()]).toEqual([true, "admitted"]);
  await admitAt(f, "acct_1");
  expect((await press(f, "acct_1")).status).toBe(200);
  const session = await relayConnection(f);
  await session.auth(mine);
  expect((await sendLink(session, await linkRecord(mine.id, "acct_1", key))).status).toBe(200);
  expect(f.stored().find(r => r.id === mine.id)).toMatchObject({ account: "acct_1", origin: { from: "remote", how: "link" } });
  await removeListing(f);
  await putListing(f);
  const now = await updated(f);
  expect([now.binding(), await opens(now), await opens(await restartedFrom({ ...f, stateDir: now.stateDir, app: now.app } as Pc))])
    .toEqual([null, "admitted", "admitted"]);
});

test("a PC a device's link just brought into the account stays in it while reads find no listing yet, then names its listing", async () => {
  const { f, again, list } = await pcJustLinked();
  expect(await again()).toBe("held");
  await mailboxOf(f).pull();
  expect([f.devices.account(), f.devices.addAtPcRequired()]).toEqual(["acct_1", false]);
  await list();
  await mailboxOf(f).pull();
  expect(await again()).toBe("admitted");
  expect(bindingOf(f.stateDir)).toMatchObject({ account: "acct_1", listing_id: expect.stringMatching(/^[0-9a-f]{32}$/) });
  expect(bindingOf(f.stateDir).listing_due).toBeUndefined();
});

test("a PC a device's link brought into the account that is still not listed ten minutes later leaves it", async () => {
  const { f } = await pcJustLinked();
  const linked = Date.now();
  const time = spyOn(Date, "now").mockImplementation(() => linked + 10 * 60_000 - 5_000);
  f.closes.push(() => time.mockRestore());
  await mailboxOf(f).pull();
  expect(f.devices.account()).toBe("acct_1");
  time.mockImplementation(() => linked + 10 * 60_000 + 1_000);
  await mailboxOf(f).pull();
  expect([f.devices.account(), f.devices.addAtPcRequired()]).toEqual([null, true]);
});

test("removed PC: restarting after a bare relist cannot release the old phone row", async () => {
  const { f, device, serverId, remove, relist } = await onePressPc();
  await f.app.stop();
  await remove();
  await relist();
  const now = await restartedFrom(f);
  expect(now.devices.sessionRow(device.id)).toBeNull();
  const next = await relayConnection(now, { serverId });
  await expect(next.auth(device)).rejects.toThrow("Relay closed before admission");
  expect(await next.serverError).toBe("auth_failed");
});

test("the owner's press binds a PC in no account to the account it is signed in to, and the account's devices are let in by its snapshot", async () => {
  const f = await pc();
  await setUpFor(f, "acct_1");
  await admitAt(f, "acct_1");
  const laptop = (await phone()).spki;
  f.account.registerDevice("acct_1", laptop, "Laptop");
  const pressed = await press(f, "acct_1");
  expect([pressed.status, pressed.body, f.devices.account(), f.devices.has(accountDeviceId(identityOf(f).server_id, laptop))])
    .toEqual([200, { account: "acct_1" }, "acct_1", true]);
  expect(await f.status()).toMatchObject({ account: "acct_1" });
  const again = await press(f, "acct_1");
  expect([again.status, again.body.error?.code]).toEqual([409, "in_account"]);
});

async function pcWithHook(path: string, hook: (f: Pc) => Promise<void> | void, afterFetch = false) {
  let armed = false;
  const f = await pc({ accountFetch: async (req, svc) => {
    if (armed && pathOf(req) === path) {
      armed = false;
      if (afterFetch) { const res = await svc.fetch(req); await hook(f); return res; }
      await hook(f);
    }
    return svc.fetch(req);
  } });
  return { f, arm: () => { armed = true; } };
}

test.each([
  ["no admission of that account", "acct_1", 404, "no_admission", async () => ({ f: await pc() }), async (f: Pc) => { await setUpFor(f, "acct_1"); }],
  ["named for another account", "acct_a", 409, "account_mismatch", async () => ({ f: await pc() }), async (f: Pc) => { await setUpFor(f, "acct_b"); await admitAt(f, "acct_a"); await admitAt(f, "acct_b"); }],
  ["admission by another account", "acct_a", 404, "no_admission", async () => ({ f: await pc() }), async (f: Pc) => { await setUpFor(f, "acct_a"); await admitAt(f, "acct_b"); }],
  ["service answer naming another account", "acct_1", 502, "account_mismatch", async () => ({ f: await pc({ accountFetch: async (req, svc) => {
    const answer = await svc.fetch(req);
    return pathOf(req) === "/v1/pc/admission" ? Response.json({ ...await answer.json() as object, account: "acct_other" }, { status: answer.status }) : answer;
  } }) }), async (f: Pc) => { await setUpFor(f, "acct_1"); await admitAt(f, "acct_1"); }],
  ["step-2 switch off", "acct_1", 404, "not_found", async () => ({ f: await pc({ server: { accountOpensAll: false } }) }), async (f: Pc) => { await setUpFor(f, "acct_1"); }],
  ["renamed while service answers", "acct_a", 409, "account_mismatch", () => pcWithHook("/v1/pc/admission", f => setUpFor(f, "acct_b")), async (f: Pc, arm?: () => void) => { await setUpFor(f, "acct_a"); await admitAt(f, "acct_a"); arm?.(); }],
  ["removed during first read", "acct_1", 409, "not_listed", () => pcWithHook("/v1/pc/snapshot", f => removeListing(f)), async (f: Pc, arm?: () => void) => { await setUpFor(f, "acct_1"); await admitAt(f, "acct_1"); arm?.(); }],
  ["PADD-1: Revoke all while waiting", "acct_1", 409, undefined, () => pcWithHook("/v1/pc/admission", f => { f.devices.revokeAll(); }), async (f: Pc, arm?: () => void) => { await setUpFor(f, "acct_1"); await admitAt(f, "acct_1"); arm?.(); }],
  ["PADD-1: relay identity reset while waiting", "acct_1", 409, "identity_changed", () => pcWithHook("/v1/pc/admission", async f => { await f.app.context.services.relay.resetIdentity(); }, true), async (f: Pc, arm?: () => void) => { await setUpFor(f, "acct_1"); await admitAt(f, "acct_1"); arm?.(); }],
] as const)("press refused (%s) binds nothing", async (name, account, status, code, make, prepare) => {
  const made = await make();
  const beforeId = identityOf(made.f).server_id;
  await prepare(made.f, "arm" in made ? (made as { arm: () => void }).arm : undefined);
  const pressed = await press(made.f, account);
  expect([pressed.status, made.f.devices.account()]).toEqual([status, null]);
  if (code !== undefined) expect(pressed.body.error?.code).toBe(code);
  if (name.includes("identity reset")) expect(identityOf(made.f).server_id).not.toBe(beforeId);
});

test("a device through the relay cannot press, and a watching one cannot either: nothing is bound", async () => {
  const f = await pc();
  await setUpFor(f, "acct_1");
  await admitAt(f, "acct_1");
  const serverId = identityOf(f).server_id;
  const relayed = async (role: "drive" | "watch") => {
    const res = await handleRequest(new Request("https://relay.ovis.invalid/api/account/one-press", {
      method: "POST", headers: { origin: "https://relay.ovis.invalid", "x-herdr-machine": "1", "content-type": "application/json" }, body: JSON.stringify({ account: "acct_1" }),
    }), { ...f.app.context, peer: { kind: "relay", device: { id: "aaaaaaaaaaaaaaaa", label: "Relay", role }, sessionId: "s", serverId, key: "" }, timeout: () => {} });
    return [res?.status, ((await res!.json()) as { error: { code: string } }).error.code];
  };
  expect([await relayed("drive"), await relayed("watch"), f.devices.account()]).toEqual([[403, "owner_only"], [403, "read_only"], null]);
});

test.each([["open LAN window", ""], ["LAN window holding the access token", "secret-token"]] as const)("a %s cannot press", async (_case, token) => {
  await withTestServer({ prefix: "ovis-one-press-lan-", token, tailscaleOwner: null, machines: false, sidecar: false, accountOpensAll: true }, async ({ server }) => {
    const base = `http://192.168.1.10:${server.port}`;
    const ctx: ServerContext = { ...server.context, requestIP: () => ({ address: "192.168.1.50" }), timeout: () => {}, upgrade: () => false };
    const headers: Record<string, string> = { host: `192.168.1.10:${server.port}`, origin: base, "x-herdr-machine": "1", "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
    const res = await handleRequest(new Request(`${base}/api/account/one-press`, { method: "POST", headers, body: JSON.stringify({ account: "acct_1" }) }), ctx);
    expect([res?.status, ((await res!.json()) as { error: { code: string } }).error.code, server.context.services.devices.account()]).toEqual([403, "owner_only", null]);
  });
});

test.each([
  ["snapshot answers 404 (step 2 turned off)", (f: Pc) => { f.account.opensAll = false; }],
  ["challenge answers 403 not_listed", null],
] as const)("a PC bound in one press keeps its account when %s", async (_case, disable) => {
  let refuseChallenge = false;
  const f = await pc({ accountFetch: async (req, svc) =>
    refuseChallenge && pathOf(req) === "/v1/pc/challenge" ? Response.json({ error: { code: "not_listed", message: "x" } }, { status: 403 }) : svc.fetch(req) });
  await bindOnePress(f);
  if (disable) disable(f); else refuseChallenge = true;
  await mailboxOf(f).readSnapshot();
  expect(f.devices.account()).toBe("acct_1");
});

test("service unlisting clears one-press status without a screen channel", async () => {
  const f = await pc({ server: { platform: "darwin" } });
  await bindOnePress(f);
  await removeListing(f);
  await mailboxOf(f).readSnapshot();
  expect(await f.status()).toMatchObject({ account: null });
});

test.skipIf(process.platform !== "linux").each(["herdr-web-ui", "ovis"])("sibling unlisting: offline restart from %s keeps only this PC's pairings", async restartFolder => {
  const screen = new TransformStream<Uint8Array, Uint8Array>(), writer = screen.writable.getWriter();
  const legacy = await memberRow("acct_1");
  const { account: _, ...plain } = legacy.row;
  const f = await pc({ rows: [plain], server: { desktopOwner: { input: screen.readable, write() {} } } });
  await bindOnePress(f);
  const { devices, accountMailbox } = f.app.context.services, serverId = identityOf(f).server_id;
  const listed = await phone();
  f.account.registerDevice("acct_1", listed.spki, "Listed only");
  expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
  const link = (id: string, key: string) => expect(devices.linkAccountKey(id, key, key, "acct_1")).not.toBeNull();
  link(plain.id, legacy.key.spki);
  const [code, localDigits, memberDigits, memberCode] = await Promise.all([phone(), phone(), phone(), phone()]);
  const coded = devices.pairRelay(devices.startPairing().code, "Local code", code.spki)!;
  link(coded.device.id, code.spki);
  const memberCoded = devices.pairRelay(devices.startPairing(Date.now(), { remote: true, startedBy: plain.id, memberRequired: true, by: null }).code, "Member code", memberCode.spki)!;
  link(memberCoded.device.id, memberCode.spki);
  expect(devices.originOf(memberCoded.device.id)).toMatchObject({ from: "remote", how: "member", by: legacy.key.spki });
  const digits = devices.pairRelayApproved("Local digits", localDigits.spki, { path: "account" })!;
  link(digits.device.id, localDigits.spki);
  const member = devices.pairRelayApproved("Member digits", memberDigits.spki, { path: "account", addedBy: plain.id })!;
  const { id: screened, proof } = await approveKeyProof(f, writer);
  link(screened, proof.device.spki);
  expect(devices.originOf(digits.device.id)).toMatchObject({ from: "remote", how: "digits", by: null });
  expect(devices.originOf(member.device.id)).toMatchObject({ from: "remote", how: "member", by: legacy.key.spki });
  await f.app.stop();
  const root = temps.make("unlisting-siblings-");
  try {
    const active = join(root, "herdr-web-ui"), sibling = join(root, "ovis");
    for (const dest of [active, sibling]) cpSync(f.stateDir, dest, { recursive: true });
    rmSync(join(sibling, "devices.json"));
    await withTestServer({ ...SERVER_OPTS, stateDir: active, siblingStateDir: sibling, accountService: { url: SVC, fetch: f.account.fetch } }, async ({ server: bound }) => {
      expect([bound.context.services.devices.account(), bound.context.services.devices.serviceBinding() !== null]).toEqual(["acct_1", true]);
      await removeListing(f);
      await bound.context.services.accountMailbox.readSnapshot();
      expect(bound.context.services.devices.account()).toBeNull();
    });
    const copies = (JSON.parse(readFileSync(join(sibling, "devices.json"), "utf8")) as { devices: { imported?: true; origin?: object }[] }).devices;
    expect(copies.length > 0 && copies.every(row => row.imported === true && row.origin === undefined)).toBe(true);
    const stateDir = join(root, restartFolder);
    await withTestServer({ ...SERVER_OPTS, stateDir, siblingStateDir: stateDir === active ? sibling : active, accountService: { url: "off" } }, async ({ server: offline, fetch: ownFetch }) => {
      const closes: (() => void)[] = [];
      try {
        const statuses: number[] = [];
        for (const [id, key] of [[plain.id, legacy.key], [coded.device.id, code], [memberCoded.device.id, memberCode], [screened, proof.device],
          [digits.device.id, localDigits], [member.device.id, memberDigits], [accountDeviceId(serverId, listed.spki), listed]] as const) {
          statuses.push(await deviceAuthStatus(offline, stateDir, closes, id, key));
        }
        const own = await ownFetch("/api/account/status");
        expect({ own: own.status, account: (await own.json()).account, statuses }).toEqual({ own: 200, account: null, statuses: [200, 200, 401, 200, 200, 401, 401] });
      } finally { for (const close of closes) close(); }
    });
  } finally { writer.releaseLock(); }
});

test.skipIf(process.platform !== "linux" || process.getuid?.() === 0).each(["writable", "read-only"])("sibling unlisting: re-added to the same account in that session, a restart gives the kept pairing no old membership (sibling %s at the unlisting)", async siblingAtUnlisting => {
  const screen = new TransformStream<Uint8Array, Uint8Array>(), writer = screen.writable.getWriter();
  try {
    const f = await pc({ server: { desktopOwner: { input: screen.readable, write() {} } } });
    await bindOnePress(f);
    const { id, proof } = await approveKeyProof(f, writer);
    await vouchFor(f, "acct_1", proof.device);
    expect((await sendLink(proof.link, await linkRecord(id, "acct_1", proof.device))).status).toBe(200);
    await f.app.stop();
    const root = temps.make("unlisting-readd-"), active = join(root, "herdr-web-ui"), sibling = join(root, "ovis");
    cpSync(f.stateDir, active, { recursive: true });
    mkdirSync(sibling, { mode: 0o700 });
    const opts = { ...SERVER_OPTS, stateDir: active, siblingStateDir: sibling, accountService: { url: SVC, fetch: f.account.fetch } };
    const membership = (dir: string) => (JSON.parse(readFileSync(join(dir, "devices.json"), "utf8")) as { devices: { id: string; account?: string }[] }).devices.find(r => r.id === id)?.account ?? null;
    await withTestServer(opts, async () => {});
    expect(membership(sibling)).toBe("acct_1");
    await withTestServer(opts, async ({ server: session, fetch: ownFetch }) => {
      if (siblingAtUnlisting === "read-only") chmodSync(sibling, 0o500);
      await removeListing(f);
      await session.context.services.accountMailbox.readSnapshot();
      chmodSync(sibling, 0o700);
      expect(session.context.services.devices.account()).toBeNull();
      await admitAt(f, "acct_1");
      expect((await ownFetch("/api/account/one-press", { method: "POST", headers: { "content-type": "application/json", "x-herdr-machine": "1" }, body: JSON.stringify({ account: "acct_1" }) })).status).toBe(200);
    });
    await withTestServer(opts, async ({ server: restarted }) => {
      expect({ bound: restarted.context.services.devices.account(), active: membership(active), sibling: membership(sibling), owed: existsSync(join(active, "account-sibling-strips.json")) })
        .toEqual({ bound: "acct_1", active: null, sibling: null, owed: false });
    });
  } finally { writer.releaseLock(); }
});

test.skipIf(process.platform !== "linux")("under a lock, a start from the closed-copy folder keeps the screen-approved phone in both folders", async () => {
  const screen = new TransformStream<Uint8Array, Uint8Array>(), writer = screen.writable.getWriter();
  try {
    const f = await pc({ server: { desktopOwner: { input: screen.readable, write() {} } } });
    await bindOnePress(f);
    const { id, proof } = await approveKeyProof(f, writer);
    expect(f.stored().find(r => r.id === id)).toMatchObject({ origin: { from: "pc" } });
    f.app.context.services.safetyLog!.appendLock({ account: "acct_1" });
    await f.app.stop();
    const root = temps.make("closed-copy-lock-"), active = join(root, "herdr-web-ui"), sibling = join(root, "ovis");
    cpSync(f.stateDir, active, { recursive: true });
    mkdirSync(join(sibling, "relay"), { recursive: true, mode: 0o700 });
    cpSync(join(active, "relay", "identity.json"), join(sibling, "relay", "identity.json"));
    const signIn = async (stateDir: string) => {
      let status = 0;
      await withTestServer({ ...SERVER_OPTS, stateDir, siblingStateDir: stateDir === active ? sibling : active, accountService: { url: SVC, fetch: f.account.fetch } }, async ({ server: app }) => {
        const closes: (() => void)[] = [];
        try { status = await deviceAuthStatus(app, stateDir, closes, id, proof.device); } finally { for (const close of closes) close(); }
      });
      return status;
    };
    const copy = (dir: string) => (JSON.parse(readFileSync(join(dir, "devices.json"), "utf8")) as { devices: { id: string; origin?: { from: string } }[] }).devices.find(r => r.id === id);
    const [own, fromCopy, ownAgain] = [await signIn(active), await signIn(sibling), await signIn(active)];
    expect({ own, fromCopy, ownAgain, active: copy(active)?.origin?.from, sibling: copy(sibling) === undefined ? "gone" : copy(sibling)?.origin ?? "no origin" })
      .toEqual({ own: 200, fromCopy: 200, ownAgain: 200, active: "pc", sibling: "no origin" });
  } finally { writer.releaseLock(); }
});

test.skipIf(process.platform !== "linux").each([false, true])("service unlisting keeps a locally paired linked phone through offline restart (locked: %s)", async locked => {
  const screen = new TransformStream<Uint8Array, Uint8Array>(), writer = screen.writable.getWriter();
  const f = await pc({ server: { desktopOwner: { input: screen.readable, write() {} } } });
  await setUpFor(f, "acct_1");
  await admitAt(f, "acct_1");
  const laptop = await phone();
  f.account.registerDevice("acct_1", laptop.spki, "Laptop");
  expect((await press(f, "acct_1")).status).toBe(200);
  const listedId = accountDeviceId(identityOf(f).server_id, laptop.spki);
  expect(f.devices.has(listedId)).toBe(true);
  const { id, proof: pairing } = await approveKeyProof(f, writer);
  await vouchFor(f, "acct_1", pairing.device);
  expect((await sendLink(pairing.link, await linkRecord(id, "acct_1", pairing.device))).status).toBe(200);
  expect(f.stored().find(d => d.id === id)).toMatchObject({ account: "acct_1", origin: { from: "pc" } });
  const lock = locked ? f.app.context.services.safetyLog!.appendLock({ account: "acct_1" }).id : null;
  await removeListing(f);
  await mailboxOf(f).readSnapshot();
  expect([f.devices.account(), f.devices.has(listedId)]).toEqual([null, false]);
  const atClear = f.stored().find(d => d.id === id);
  await f.app.context.services.relay.stop();
  await f.app.stop();
  try {
    await withTestServer({ ...SERVER_OPTS, stateDir: f.stateDir, accountService: { url: "off" } }, async ({ server: offline, baseUrl, fetch: ownFetch }) => {
      const closes: (() => void)[] = [];
      try {
        const local = await ownFetch("/api/devices");
        const pairedStatus = await deviceAuthStatus(offline, f.stateDir, closes, id, pairing.device);
        expect({ pairedStatus, local: local.status, account: atClear?.account, linked: atClear?.linked_at, stored: atClear?.id, err: offline.context.services.devices.accountError })
          .toEqual({ pairedStatus: 200, local: locked ? 403 : 200, account: undefined, linked: undefined, stored: id, err: null });
        const listed = await relayConnection({ stateDir: f.stateDir, app: offline, closes, close() {} });
        await expect(listed.auth(authCreds(listedId, laptop))).rejects.toThrow();
        if (lock !== null) {
          expect(await local.json()).toMatchObject({ error: { code: "locked" } });
          expect(await (await ownFetch("/api/account/lock")).json()).toMatchObject({ locked: lock, bound: false });
          expect((await ownFetch("/api/account/unlock", { method: "POST", headers: { origin: baseUrl, "x-herdr-machine": "1" }, body: JSON.stringify({ lock }) })).status).toBe(202);
        }
      } finally { for (const close of closes) close(); }
    });
  } finally { writer.releaseLock(); }
});

test.each([
  ["an account never used, signed in with Google whose two-step is unknown", "acct_new", async (): Promise<string | undefined> => undefined],
  ["an account whose only device key (revoked included) came before any PC", "acct_phone_first", async (f: Pc): Promise<string | undefined> => {
    const key = (await phone()).spki;
    f.account.registerDevice("acct_phone_first", key, "Old phone");
    f.account.removeDevice("acct_phone_first", key);
    return undefined;
  }],
  ["a device key the admitting sign-in registered itself", "acct_own", async (f: Pc): Promise<string | undefined> => {
    const token = f.account.issueToken("acct_own", { twoStep: null });
    f.account.registerSessionKey(token, (await phone()).spki, "This browser");
    return token;
  }],
] as const)("first-PC exemption: %s adds its first PC in one press", async (_case, account, before) => {
  const f = await pc();
  await setUpFor(f, account);
  await admitAt(f, account, null, await before(f));
  expect([(await press(f, account)).status, f.devices.account()]).toEqual([200, account]);
});

test("first-PC exemption: the same sign-in may repeat its admit before the PC reads it, and gets the same admission", async () => {
  const f = await pc();
  f.account.admitAsksTwoStep = true;
  await setUpFor(f, "acct_retry");
  const id = identityOf(f), token = f.account.issueToken("acct_retry", { twoStep: null });
  expect((await svcCall(f, token, `/v1/pcs/${id.server_id}`, "PUT", pcPayload(id))).ok).toBe(true);
  const first = await (await svcCall(f, token, `/v1/pcs/${id.server_id}/admit`, "POST", {})).json() as { admitted_at: string };
  const again = await svcCall(f, token, `/v1/pcs/${id.server_id}/admit`, "POST", {});
  expect([again.status, ((await again.json()) as { admitted_at: string }).admitted_at]).toEqual([200, first.admitted_at]);
  expect((await svcCall(f, f.account.issueToken("acct_retry", { twoStep: null }), `/v1/pcs/${id.server_id}/admit`, "POST", {})).status).toBe(403);
  expect((await press(f, "acct_retry")).status).toBe(200);
});

test("a not_listed that answers a read begun under an earlier binding never clears a binding made since", async () => {
  let rebind = false;
  const f = await pc({ accountFetch: async (req, svc) => {
    if (rebind && pathOf(req) === "/v1/pc/snapshot") {
      rebind = false;
      f.devices.clearAccountBinding("unlisted", "test");
      f.devices.bindByService("acct_1");
      return Response.json({ error: { code: "not_listed", message: "gone" } }, { status: 403 });
    }
    return svc.fetch(req);
  } });
  await bindOnePress(f);
  const first = f.devices.serviceBinding();
  rebind = true;
  await mailboxOf(f).readSnapshot();
  expect(f.devices.account()).toBe("acct_1");
  expect(f.devices.serviceBinding()).not.toBe(first);
});
