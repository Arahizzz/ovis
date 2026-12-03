import { afterEach, expect, spyOn, test } from "bun:test";
import { bytesToHex } from "@noble/hashes/utils.js";
import { accountDeviceId, newRecordId, signSafetyRecord } from "../../shared/account-records.ts";
import { FakeAccountService } from "../../shared/account-service-fake.ts";
import { parseSnapshotPage } from "../../shared/account-snapshot.ts";
import { importPublicKey } from "../../shared/relay-e2ee.ts";
import type { WsStream } from "../../shared/relay-mux-engine.ts";
import { ACCOUNT_OPENS_ALL_FEATURE, FrameType } from "../../shared/relay-mux.ts";
import { privateStateFs } from "../private-state.ts";
import { bounded, relayAccountFixture, relayConnection, TestClock } from "../relay/test-helpers.ts";
import { STALE_READ_MS } from "./account-devices.ts";
import { DeviceJournal } from "./device-journal.ts";
import { JOIN_HOLD_MS } from "./join-hold.ts";
import { ACCOUNT, createListedPc, registerSnapshotPc } from "./listed-pc.test-helpers.ts";
import { ask, phone } from "./pairing.test-helpers.ts";
import { PcAccountState } from "./pc-binding.ts";

const SVC = "https://account.test";
const pathOf = (req: Request) => new URL(req.url).pathname;
const closes: (() => void)[] = [];
afterEach(() => { for (const close of closes.splice(0).reverse()) close(); });

const freezeWall = (offset: number) => {
  const spy = spyOn(Date, "now").mockReturnValue(Date.now() + offset);
  closes.push(() => spy.mockRestore());
};

type AuthDevice = { id: string; keys: CryptoKeyPair; publicKey: string };
async function openAuth(fixture: Parameters<typeof relayConnection>[0], serverId: string, device: AuthDevice) {
  const link = await relayConnection(fixture, { serverId });
  return { link, answer: await link.auth(device, [ACCOUNT_OPENS_ALL_FEATURE]).then(() => "admitted", () => bounded(link.serverError)) };
}

async function clockedPc(opts: { wallOffset?: number; readSnapshot?: boolean } = {}) {
  const clock = new TestClock();
  const pc = await createListedPc(close => closes.push(close), clock);
  const { devices, accountMailbox } = pc.fixture.app.context.services;
  if (opts.wallOffset !== undefined) freezeWall(opts.wallOffset);
  if (opts.readSnapshot !== false) expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
  return { ...pc, clock, devices, accountMailbox, open: (d: AuthDevice = pc.device) => openAuth(pc.fixture, pc.serverId, d) };
}

async function deleteListing(service: FakeAccountService, serverId: string) {
  const headers = { authorization: `Bearer ${service.issueToken(ACCOUNT)}` };
  expect((await service.fetch(new Request(`${SVC}/v1/pcs/${serverId}`, { method: "DELETE", headers }))).status).toBe(204);
  return headers;
}

async function linkBoundPc(failing?: (req: Request, svc: FakeAccountService) => Promise<Response | undefined>) {
  const service = new FakeAccountService();
  service.opensAll = true;
  let armed = false;
  const { fixture, member } = await relayAccountFixture("drive", ACCOUNT, { accountOpensAll: true,
    accountService: { url: SVC, fetch: async req => (armed ? await failing?.(req, service) : undefined) ?? service.fetch(req) } });
  closes.push(() => fixture.close());
  const serverId = await registerSnapshotPc(service, fixture);
  const { keys, spki: publicKey } = await phone();
  service.registerDevice(ACCOUNT, publicKey, "Laptop");
  const { devices, accountMailbox } = fixture.app.context.services;
  service.completions = false;
  expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
  service.completions = true;
  freezeWall(JOIN_HOLD_MS + 1);
  const binding = () => PcAccountState.open(fixture.stateDir).binding();
  const listed = async () => ((await (await service.fetch(new Request(`${SVC}/v1/pcs`, { headers: { authorization: `Bearer ${service.issueToken(ACCOUNT)}` } }))).json()) as { pcs: { server_id: string; listing_id?: string }[] }).pcs.find(r => r.server_id === serverId)?.listing_id;
  return {
    fixture, member, device: { keys, publicKey, id: accountDeviceId(serverId, publicKey) }, service, serverId, devices, accountMailbox,
    setFailing: (v: boolean) => { armed = v; },
    open: (d: AuthDevice) => openAuth(fixture, serverId, d),
    binding, listed,
    clears: () => PcAccountState.open(fixture.stateDir).clears(),
  };
}

test("T56: a failed service past one hour closes account-only sessions and refuses their sign-ins and requests", async () => {
  const clock = new TestClock(), epoch = Date.now();
  let correction = 0;
  const time = spyOn(Date, "now").mockImplementation(() => epoch + clock.now() + correction);
  closes.push(() => time.mockRestore());
  const pc = await createListedPc(close => closes.push(close));
  const { devices, accountMailbox } = pc.fixture.app.context.services;
  devices.useClock(clock);
  clock.advance(JOIN_HOLD_MS);
  const schedule = clock.setTimeout.bind(clock);
  spyOn(clock, "setTimeout").mockImplementation((fire, ms) => schedule(fire, ms === STALE_READ_MS ? ms - 1 : ms));
  expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
  const session = await relayConnection(pc.fixture, { serverId: pc.serverId, websocket: pc.fixture.app.context.services.core.socketHandlers });
  await session.auth(pc.device, [ACCOUNT_OPENS_ALL_FEATURE]);
  const socket = session.openSocket();
  await socket.opened;
  await socket.until(m => m.type === "features");
  expect((await ask(session, "/api/account/status")).status).toBe(200);
  const errors: string[] = [];
  session.onFrame = frame => { if (frame.type === FrameType.SESSION_ERROR) errors.push(frame.payload.code); };
  pc.service.opensAll = false;

  clock.advance(STALE_READ_MS - 1);
  correction = 60_000;
  await accountMailbox.pull();
  expect((await ask(session, "/api/account/status")).status).toBe(200);
  correction = -1;
  clock.advance(1);
  expect(await bounded(socket.closed)).toMatchObject({ code: 1008 });
  expect([devices.canDrive(pc.device.id), await bounded(session.serverError)]).toEqual([false, "auth_changed"]);
  await session.flush();
  expect(errors).toEqual(["auth_changed"]);
  await expect(ask(session, "/api/account/status")).rejects.toThrow();
  const refused = await relayConnection(pc.fixture, { serverId: pc.serverId });
  let hold: unknown;
  refused.onFrame = frame => { if (frame.type === FrameType.SESSION_ERROR) hold = frame.payload.hold; };
  void refused.auth(pc.device, [ACCOUNT_OPENS_ALL_FEATURE]).catch(() => undefined);
  expect([await bounded(refused.serverError), hold]).toEqual(["held", { reason: "catching_up" }]);

  pc.service.opensAll = true;
  expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
  const recovered = await openAuth(pc.fixture, pc.serverId, pc.device);
  expect([recovered.answer, (await ask(recovered.link, "/api/account/status")).status]).toEqual(["admitted", 200]);
});

test("T56: a failed service past one hour also ends an account member kept in devices.json, and the PC keeps its account", async () => {
  const pc = await clockedPc({ wallOffset: JOIN_HOLD_MS + 1, readSnapshot: false });
  const { devices, accountMailbox, clock } = pc;
  expect(devices.pairRelayApproved("Laptop", pc.device.publicKey, { path: "account", addedBy: pc.member.id, id: pc.device.id })?.device.id).toBe(pc.device.id);
  expect(devices.accountOnly(pc.device.id)).toBe(true);
  expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
  const { link: session } = await pc.open();
  expect((await ask(session, "/api/health")).status).toBe(200);
  pc.service.opensAll = false;
  await accountMailbox.pull();
  clock.advance(STALE_READ_MS - 1);
  expect((await ask(session, "/api/health")).status).toBe(200);
  clock.advance(1);
  expect([await bounded(session.serverError), devices.sessionRow(pc.device.id), devices.account()]).toEqual(["auth_changed", null, ACCOUNT]);
  expect((await pc.open()).answer).toBe("held");
  await (await relayConnection(pc.fixture, { serverId: pc.serverId })).auth(pc.member);
  const late = await phone(), lateId = accountDeviceId(pc.serverId, late.spki);
  expect(devices.pairRelayApproved("Late", late.spki, { path: "account", addedBy: pc.member.id, id: lateId })?.device.id).toBe(lateId);
  expect([devices.sessionRow(lateId), (await pc.open({ id: lateId, keys: late.keys, publicKey: late.spki })).answer]).toEqual([null, "held"]);

  pc.service.opensAll = true;
  expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
  const recovered = await pc.open();
  expect([recovered.answer, (await ask(recovered.link, "/api/health")).status]).toEqual(["admitted", 200]);
});

test("T56: a request at the monotonic hour is refused before timer delivery", async () => {
  const pc = await clockedPc({ wallOffset: JOIN_HOLD_MS });
  const { link: session } = await pc.open();
  expect((await ask(session, "/api/health")).status).toBe(200);
  using _elapsed = spyOn(pc.clock, "now").mockReturnValue(STALE_READ_MS);
  await expect(ask(session, "/api/health")).rejects.toThrow();
  expect(await bounded(session.serverError)).toBe("auth_changed");
});

test("T56: a failed method journal leaves the previous read deadline in force", async () => {
  const { devices, accountMailbox, clock, device } = await clockedPc();
  const closedAt: number[] = [];
  devices.onRevoke(device.id, () => closedAt.push(clock.now()));
  clock.advance(STALE_READ_MS - 1);
  const page = accountMailbox.snapshotPage.bind(accountMailbox);
  spyOn(accountMailbox, "snapshotPage").mockImplementation(async (...args) => {
    const result = await page(...args);
    if (!("page" in result)) return result;
    const parsed = parseSnapshotPage(result.page);
    return { page: { ...parsed, methods_version: parsed.methods_version + 1 } };
  });
  using fault = spyOn(DeviceJournal.prototype, "append").mockImplementationOnce(() => { throw new Error("journal unavailable"); });
  expect([await accountMailbox.readSnapshot(), fault.mock.calls[0]?.[0].kind]).toEqual([null, "method"]);
  clock.advance(1);
  expect(closedAt).toEqual([STALE_READ_MS]);
});

test("a waiting block that fails closed during list admission cannot renew whole-read freshness", async () => {
  const { devices, accountMailbox, clock, member, service } = await clockedPc();
  clock.advance(1);
  const { spki } = await phone();
  const record = await signSafetyRecord({ v: 1, kind: "block", account: ACCOUNT, target: spki, target_no: 3,
    signer: member.publicKey, signer_no: 1, signed_at: new Date().toISOString(), nonce: newRecordId() }, member.keys.privateKey);
  expect(await devices.applyBlock(record, "mailbox")).toMatchObject({ reason: "unknown_target" });
  service.registerDevice(ACCOUNT, spki, "Phone");
  const rename = privateStateFs.renameSync;
  using _fault = spyOn(privateStateFs, "renameSync").mockImplementation((from, to) => {
    if (String(to).endsWith("/account-log.json")) throw new Error("unwritable safety log");
    rename(from, to);
  });
  const outcome = await accountMailbox.readSnapshot();
  expect([devices.failsClosed, devices.openNotices().some(e => e.key === spki), outcome?.committed ?? false]).toEqual([true, false, false]);
  expect([...clock.tasks.values()].map(t => t.at)).not.toContain(1 + STALE_READ_MS);
});

test("T56: a page delivered after server shutdown starts no new deadline", async () => {
  const { fixture, accountMailbox, clock } = await clockedPc();
  const fetched = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>();
  const page = accountMailbox.snapshotPage.bind(accountMailbox);
  spyOn(accountMailbox, "snapshotPage").mockImplementationOnce(async (...args) => {
    const result = await page(...args);
    fetched.resolve();
    await deliver.promise;
    return result;
  });
  const reading = accountMailbox.readSnapshot();
  await bounded(fetched.promise);
  fixture.app.stop();
  expect(clock.tasks.size).toBe(0);
  deliver.resolve();
  expect([(await bounded(reading))?.committed, clock.tasks.size]).toEqual([false, 0]);
});

test("T56: a server-originated WebSocket frame also checks elapsed freshness", async () => {
  const { fixture, serverId, device, clock } = await clockedPc({ wallOffset: JOIN_HOLD_MS });
  const opened = Promise.withResolvers<WsStream>();
  const link = await relayConnection(fixture, { serverId, onWs: s => { s.accept(); opened.resolve(s); } });
  await link.auth(device, [ACCOUNT_OPENS_ALL_FEATURE]);
  const socket = link.openSocket();
  await socket.opened;
  const server = await bounded(opened.promise);
  server.send(JSON.stringify({ type: "pong" }));
  await link.flush();
  expect(socket.messages).toHaveLength(1);
  spyOn(clock, "now").mockReturnValue(STALE_READ_MS);
  server.send(JSON.stringify({ type: "pong" }));
  await link.flush();
  expect(socket.messages).toHaveLength(1);
});

test.each(["removed", "removed and listed again"] as const)("a PC bound by a device's link leaves its account when the account's listing of it is %s, and a pairing made here stays", async how => {
  const pc = await createListedPc(close => closes.push(close));
  const { devices, accountMailbox, relay } = pc.fixture.app.context.services;
  freezeWall(JOIN_HOLD_MS + 1);
  expect(devices.serviceBinding()).toBeNull();
  await accountMailbox.pull();
  const open = (d: AuthDevice) => openAuth(pc.fixture, pc.serverId, d).then(r => r.answer);
  expect(await open(pc.device)).toBe("admitted");
  const identity = relay.currentIdentity()!;
  const headers = await deleteListing(pc.service, pc.serverId);
  if (how === "removed and listed again") {
    expect((await pc.service.fetch(new Request(`${SVC}/v1/pcs/${pc.serverId}`, { method: "PUT", headers,
      body: JSON.stringify({ label: "PC", public_key: bytesToHex(importPublicKey(identity.public_key)), relay: "wss://relay.test" }) }))).status).toBe(200);
  }
  await accountMailbox.pull();
  expect([devices.account(), devices.addAtPcRequired(), await open(pc.device), await open(pc.member)]).toEqual([null, true, "auth_failed", "admitted"]);
  await accountMailbox.pull();
  expect([devices.account(), await open(pc.device)]).toEqual([null, "auth_failed"]);
});

test("update: a PC bound by a link that its account lists keeps its account, its rows and its sessions, with nothing done by anyone", async () => {
  const pc = await linkBoundPc();
  expect([pc.binding()?.account, pc.binding()?.listing_id]).toEqual([ACCOUNT, undefined]);
  await pc.accountMailbox.pull();
  const listing = await pc.listed();
  expect(listing).toMatch(/^[0-9a-f]{32}$/);
  expect(pc.binding()).toMatchObject({ account: ACCOUNT, listing_id: listing });
  const [account, own] = [await pc.open(pc.device), await pc.open(pc.member)];
  expect([account.answer, own.answer]).toEqual(["admitted", "admitted"]);
  for (let i = 0; i < 3; i++) await pc.accountMailbox.pull();
  expect([(await ask(account.link, "/api/health")).status, (await ask(own.link, "/api/health")).status, pc.devices.addAtPcRequired(), pc.clears()])
    .toEqual([200, 200, false, []]);
  expect(pc.binding()).toMatchObject({ account: ACCOUNT, listing_id: listing });
});

test.each([
  ["the account service is down", async () => new Response(null, { status: 503 })],
  ["its snapshot does not parse", async (req: Request) => pathOf(req) === "/v1/pc/snapshot" ? Response.json({ last: true }) : undefined],
  ["its mailbox does not parse", async (req: Request) => pathOf(req) === "/v1/pc/mailbox" ? Response.json({ listing_id: "f".repeat(32) }) : undefined],
  ["its mailbox names a listing that is no listing ID", async (req: Request, svc: FakeAccountService) =>
    pathOf(req) === "/v1/pc/mailbox" ? Response.json({ ...await (await svc.fetch(req)).json() as object, listing_id: "L1" }) : undefined],
  ["its mailbox names another listing in an answer that does not parse", async (req: Request) => pathOf(req) === "/v1/pc/mailbox" ? Response.json({ listing_id: "e".repeat(32), records: "none" }) : undefined],
] as const)("update: a PC bound by a link clears nothing when %s at its first read, and names its listing at the next", async (_case, failing) => {
  const pc = await linkBoundPc(failing);
  pc.setFailing(true);
  for (let i = 0; i < 2; i++) await pc.accountMailbox.pull();
  expect([pc.devices.account(), pc.binding()?.listing_id, pc.clears(), pc.devices.addAtPcRequired()]).toEqual([ACCOUNT, undefined, [], false]);
  expect([(await pc.open(pc.member)).answer, (await pc.open(pc.device)).answer]).toEqual(["admitted", "admitted"]);
  pc.setFailing(false);
  await pc.accountMailbox.pull();
  expect(pc.binding()).toMatchObject({ account: ACCOUNT, listing_id: await pc.listed() });
  expect((await pc.open(pc.device)).answer).toBe("admitted");
});

test("update: a PC bound by a link that its account no longer lists leaves it at its first read, and a pairing made here stays", async () => {
  const pc = await linkBoundPc();
  await deleteListing(pc.service, pc.serverId);
  await pc.accountMailbox.pull();
  expect([pc.devices.account(), pc.devices.addAtPcRequired(), (await pc.open(pc.member)).answer, (await pc.open(pc.device)).answer])
    .toEqual([null, true, "admitted", "auth_failed"]);
});

test.each([
  ["its mailbox does not answer", async (req: Request) => pathOf(req) === "/v1/pc/mailbox" ? new Response(null, { status: 503 }) : undefined],
  ["its mailbox names no listing", async (req: Request, svc: FakeAccountService) =>
    pathOf(req) === "/v1/pc/mailbox" ? Response.json({ ...await (await svc.fetch(req)).json() as object, listing_id: null }) : undefined],
] as const)("a PC bound by a link lets no new device of the account in while %s, and keeps its account", async (_case, failing) => {
  const pc = await linkBoundPc(failing);
  await pc.accountMailbox.pull();
  expect(pc.binding()?.listing_id).toBe(await pc.listed());
  const late = await phone(), lateId = accountDeviceId(pc.serverId, late.spki);
  pc.service.registerDevice(ACCOUNT, late.spki, "Late");
  pc.setFailing(true);
  await pc.accountMailbox.pull();
  expect(await pc.accountMailbox.readSnapshot()).toMatchObject({ committed: false });
  expect([pc.devices.has(lateId), pc.devices.account()]).toEqual([false, ACCOUNT]);
  pc.setFailing(false);
  await pc.accountMailbox.pull();
  expect(pc.devices.has(lateId)).toBe(true);
});

test("a read of its own asks which listing the account names now: one named at an earlier pull lets nobody in", async () => {
  const pc = await linkBoundPc();
  await pc.accountMailbox.pull();
  await deleteListing(pc.service, pc.serverId);
  await registerSnapshotPc(pc.service, pc.fixture, pc.fixture.app.context.services.relay.currentIdentity()!);
  const late = await phone();
  pc.service.registerDevice(ACCOUNT, late.spki, "Late");
  await pc.accountMailbox.readSnapshot();
  expect([pc.devices.has(accountDeviceId(pc.serverId, late.spki)), pc.devices.account()]).toEqual([false, null]);
});

test("a read that may not widen still drops the listed devices its snapshot says the account removed", async () => {
  const pc = await linkBoundPc(async req => pathOf(req) === "/v1/pc/mailbox" ? new Response(null, { status: 503 }) : undefined);
  await pc.accountMailbox.pull();
  const open = await pc.open(pc.device);
  expect(open.answer).toBe("admitted");
  pc.service.removeDevice(ACCOUNT, pc.device.publicKey);
  pc.setFailing(true);
  await pc.accountMailbox.pull();
  expect([pc.devices.has(pc.device.id), await bounded(open.link.serverError), (await pc.open(pc.device)).answer, pc.devices.account()])
    .toEqual([false, "auth_revoked", "auth_failed", ACCOUNT]);
});

test("a read of its own takes no listing from a mailbox answer the pull would reject", async () => {
  const pc = await linkBoundPc(async req => pathOf(req) === "/v1/pc/mailbox" ? Response.json({ listing_id: "e".repeat(32), records: "invalid" }) : undefined);
  await pc.accountMailbox.pull();
  const listing = await pc.listed();
  pc.setFailing(true);
  await pc.accountMailbox.readSnapshot();
  expect(pc.binding()).toMatchObject({ account: ACCOUNT, listing_id: listing });
  expect(pc.clears()).toEqual([]);
});

test("a mailbox answer asked for one binding names no listing for the binding that replaced it meanwhile", async () => {
  const asked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const pc = await linkBoundPc(async (req, svc) => {
    if (pathOf(req) !== "/v1/pc/mailbox") return undefined;
    pc.setFailing(false);
    const answer = await (await svc.fetch(req)).json() as object;
    asked.resolve();
    await release.promise;
    return Response.json({ ...answer, listing_id: "a".repeat(32) });
  });
  pc.setFailing(true);
  const pull = pc.accountMailbox.pull();
  await bounded(asked.promise);
  const before = pc.binding()?.bind_id;
  expect(pc.devices.clearAccountBinding("revoke_all", "pc")).toBe(true);
  const fresh = await phone();
  const paired = pc.devices.pairRelay(pc.devices.startPairing().code, "Phone", fresh.spki)!.device;
  expect(pc.devices.linkAccountKey(paired.id, fresh.spki, fresh.spki, ACCOUNT)).not.toBeNull();
  expect(pc.binding()?.bind_id).not.toBe(before);
  release.resolve();
  await pull;
  expect(pc.binding()).toMatchObject({ account: ACCOUNT });
  expect(pc.binding()?.listing_id).not.toBe("a".repeat(32));
  await pc.accountMailbox.pull();
  expect([pc.devices.account(), pc.binding()?.listing_id]).toEqual([ACCOUNT, await pc.listed()]);
});
