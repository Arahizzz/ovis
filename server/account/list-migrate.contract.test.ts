/**
 * A PC whose account was in use before it had a signed list (docs/account-list.md, "An account that was in use"): what
 * it tells a device of the keys it has let in, how it comes to follow the list a device names to it, what it does with
 * the rows of that list once it follows it, and the independent migration review findings/guards.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bytesToHex } from "@noble/hashes/utils.js";
import { signCard } from "../../shared/account-list.ts";
import { linkBytes, namingBytes, type SignedNaming, type SignedVouch } from "../../shared/account-list-migrate.ts";
import { accountDeviceId, exportAccountKey } from "../../shared/account-records.ts";
import { FakeAccountService } from "../../shared/account-service-fake.ts";
import { withTempDir } from "../../shared/fs-test-helpers.ts";
import { importPublicKey } from "../../shared/relay-e2ee.ts";
import { ACCOUNT_LIST_FEATURE, ACCOUNT_OPENS_ALL_FEATURE, FrameType } from "../../shared/relay-mux.ts";
import { toBase64Url } from "../../shared/relay-pair-sas.ts";
import { bounded, relayAccountFixture, relayConnection, relayDevice, relayFixture } from "../relay/test-helpers.ts";
import { JOIN_HOLD_MS } from "./join-hold.ts";
import { ACCOUNT_LIST_FILE, ACCOUNT_LIST_OWED_FILE, forgetList } from "./list-follow.ts";
import { ACCOUNT_LIST_VOUCHES_FILE, VOUCHES_PER_LIST_MAX } from "./list-vouches.ts";
import { testTime } from "./list.test-helpers.ts";
import { ACCOUNT, registerSnapshotPc } from "./listed-pc.test-helpers.ts";
import { accountServiceUrl } from "./mailbox.ts";
import { migrateTimeScale } from "./migrate-time.ts";
import { asSignIn, birthPlan, migratingDevice, MigratedList, scaled, signedInAgain, signIn, signInOutcome, type MigratingPhone } from "./migrate.test-helpers.ts";
import { ask } from "./pairing.test-helpers.ts";
import { ACCOUNT_WITNESS_FILE, AccountWitness, type WitnessedRow } from "./witness.ts";

const closes: (() => void)[] = [];
afterEach(() => { for (const close of closes.splice(0).reverse()) close(); });

const DAY_MS = 86_400_000;
const READ_EVERY_MS = 55 * 60_000;
const SLOW = 60_000;
const P256 = { name: "ECDSA", namedCurve: "P-256" } as const;
const SIGN = { name: "ECDSA", hash: "SHA-256" } as const;
const removedKey = (await migratingDevice("Old phone")).signIn.key;

async function accountInUse(options: { readonly scale?: number } = {}) {
  const time = testTime((fn) => closes.push(fn));
  const service = new FakeAccountService();
  service.opensAll = true;
  service.listAccounts = "*";
  service.listMigrateAccounts = "*";
  const reads = { log: 0 };
  const accountService = { url: "https://account.test", fetch: async (request: Request) => { if (new URL(request.url).pathname === "/v2/pc/list/log") reads.log += 1; return await service.fetch(request); } };
  const { fixture, member } = await scaled(options.scale, () => relayAccountFixture("drive", ACCOUNT, { accountOpensAll: true, accountService, accountListAddPollMs: 0, accountListTickMs: 0 }));
  closes.push(() => fixture.close());
  const serverId = await registerSnapshotPc(service, fixture);
  const { services } = fixture.app.context;
  services.devices.useClock(time.waits);
  const endpoint = bytesToHex(importPublicKey(services.relay.currentIdentity()!.public_key));
  const phone = await migratingDevice("Phone");
  const tablet = await migratingDevice("Tablet");
  for (const device of [phone, tablet]) signIn(service, ACCOUNT, device);
  expect(await services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
  time.advance(JOIN_HOLD_MS + 1_000);
  for (const device of [phone, tablet]) expect(services.accountRows!.access(accountDeviceId(serverId, device.signIn.key))).toEqual({ ok: true });
  const witness = services.accountWitness!;
  witness.step();
  const run = async (ms: number) => {
    for (let left = ms; left > 0; left -= READ_EVERY_MS) {
      time.advance(Math.min(left, READ_EVERY_MS));
      expect(await services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
      witness.step();
    }
  };
  await run(DAY_MS + 60_000);
  const list = services.accountList!;
  const pull = async () => { await services.accountMailbox.pull(); await list.settled(); };
  const signsIn = async (device: MigratingPhone, which: "signIn" | "member" = "signIn"): Promise<"drive" | "watch" | null> =>
    signInOutcome(await relayConnection(fixture, { serverId }), asSignIn(serverId, device, which));
  const rowOf = (key: string) => services.accountRows!.rows().find((row) => row.key === key) ?? null;
  const settle = async () => { list.tick(); await list.settled(); };
  return { time, service, fixture, member, serverId, services, endpoint, phone, tablet, witness, run, list, pull, signsIn, rowOf, settle, reads };
}
type Pc = Awaited<ReturnType<typeof accountInUse>>;

async function sessionOf(pc: Pc, device: MigratingPhone, which: "signIn" | "member" = "signIn") {
  const link = await relayConnection(pc.fixture, { serverId: pc.serverId });
  await link.auth(asSignIn(pc.serverId, device, which));
  return link;
}

type NameAnswer = { pinned: true; list: string } | { pinned: false; why: string; wait: number | null };
async function names(link: Awaited<ReturnType<typeof relayConnection>>, body: unknown): Promise<NameAnswer> {
  const answer = await ask(link, "/api/account/list/name", { method: "POST", body });
  expect(answer.status).toBe(200);
  return answer.body as NameAnswer;
}

async function admitOnPc(pc: Pc, device: MigratingPhone, removeOldKey?: string) {
  signIn(pc.service, ACCOUNT, device);
  if (removeOldKey) pc.service.removeDevice(ACCOUNT, removeOldKey);
  await pc.run(60_000);
  pc.time.advance(JOIN_HOLD_MS);
  expect(pc.services.accountRows!.access(accountDeviceId(pc.serverId, device.signIn.key))).toEqual({ ok: true });
}

async function bornList(pc: Pc, carried: readonly MigratingPhone[] = [pc.tablet], endpoints: readonly string[] = []) {
  const born = await MigratedList.born(pc.service, ACCOUNT, pc.phone, birthPlan(carried, endpoints), pc.time.seconds);
  await pc.pull();
  return born;
}

async function freshKey(): Promise<{ key: string; privateKey: CryptoKey }> {
  const pair = await crypto.subtle.generateKey(P256, false, ["sign", "verify"]);
  return { key: await exportAccountKey(pair.publicKey), privateKey: pair.privateKey };
}
const signBytes = async (privateKey: CryptoKey, bytes: Uint8Array) => toBase64Url(new Uint8Array(await crypto.subtle.sign(SIGN, privateKey, new Uint8Array(bytes))));

async function strangerNaming(list: string, session: string, endpoint: string): Promise<SignedNaming> {
  const signer = await freshKey();
  return { list, key: signer.key, signature: await signBytes(signer.privateKey, namingBytes({ account: ACCOUNT, list, key: signer.key, session, endpoint })) };
}

async function junkVouch(list: string): Promise<SignedVouch> {
  const [member, device] = [await freshKey(), await freshKey()];
  const bytes = linkBytes({ account: ACCOUNT, list, key: member.key, device: device.key });
  return { key: member.key, device: device.key, link: { member: await signBytes(member.privateKey, bytes), device: await signBytes(device.privateKey, bytes) } };
}

async function followsByMove() {
  const pc = await accountInUse();
  const born = await bornList(pc, [pc.tablet], [pc.endpoint]);
  expect(await names(await sessionOf(pc, pc.phone), { naming: await born.naming(pc.phone, pc.phone.signIn.key, pc.endpoint) })).toEqual({ pinned: true, list: born.id });
  await pc.settle();
  expect(pc.list.status()).toMatchObject({ pinned: true, standing: "in" });
  pc.time.advance(JOIN_HOLD_MS + 1_000);
  const hand = async (link: Awaited<ReturnType<typeof relayConnection>>, texts: readonly string[]) => {
    const after = born.head.seq - texts.length;
    born.serve();
    return await ask(link, "/api/account/list/page", { method: "POST", body: { list: born.id, after, entries: texts, head: born.head } });
  };
  const own = { headers: { origin: `http://127.0.0.1:${pc.fixture.app.port}`, "x-herdr-machine": "1", "content-type": "application/json" } };
  const local = async (path: string, body?: unknown) => {
    const answer = await fetch(`http://127.0.0.1:${pc.fixture.app.port}${path}`, body === undefined ? { headers: own.headers } : { method: "POST", ...own, body: JSON.stringify(body) });
    return { status: answer.status, body: await answer.json() as Record<string, unknown> };
  };
  return { ...pc, born, hand, local };
}

async function confirmOvisAdd(pc: Awaited<ReturnType<typeof followsByMove>>) {
  expect(pc.services.relay.setRelayAccount(ACCOUNT)).toBe(true);
  expect(await pc.local("/api/account/list/add", { account: ACCOUNT })).toMatchObject({ status: 200, body: { state: "waiting", list: pc.born.id } });
  const number = await pc.born.compare(pc.endpoint, pc.phone.member);
  await number.commit();
  expect((await pc.local("/api/account/list/add")).body).toMatchObject({ state: "waiting" });
  const digits = await number.reveal();
  expect((await pc.local("/api/account/list/add")).body).toMatchObject({ state: "number", digits });
  expect((await pc.local("/api/account/list/add/confirm", { digits })).body).toMatchObject({ state: "confirmed" });
}

type Card = { key: string; enc: string; card: string; endpoint: string; list: string };

describe("what a PC tells a device of its account before the account moves", () => {
  test("the keys it lets in through the account now, for how long by its two counters, and the keys it holds a removal against", async () => {
    const pc = await accountInUse();
    const guest = await relayDevice(pc.fixture);
    pc.services.devices.removeAccountKey(removedKey, ACCOUNT, { id: "b".repeat(32), issuedAt: new Date().toISOString() });
    const phone = await sessionOf(pc, pc.phone);
    const answer = await ask(phone, "/api/account/list/witness");
    expect(answer.status).toBe(200);
    const body = answer.body as { account: string; pinned: string | null; admits: { key: string; wall: number; ran: number; idle: number | null }[]; removed: string[] };
    expect([body.account, body.pinned, body.removed]).toEqual([ACCOUNT, null, [removedKey]]);
    expect(body.admits.map((row) => row.key).sort()).toEqual([pc.phone.signIn.key, pc.tablet.signIn.key].sort());
    for (const row of body.admits) {
      expect(row.wall).toBeGreaterThanOrEqual(86_400);
      expect(row.ran).toBeGreaterThanOrEqual(86_400);
    }
    expect(body.admits.find((row) => row.key === pc.phone.signIn.key)?.idle).toBeLessThan(86_400);
    const member = await relayConnection(pc.fixture, { serverId: pc.serverId });
    await member.auth(pc.member);
    expect((await ask(member, "/api/account/list/witness")).status).toBe(200);
    const outsider = await relayConnection(pc.fixture, { serverId: pc.serverId });
    await outsider.auth(guest);
    expect((await ask(outsider, "/api/account/list/witness")).status).toBe(403);
  }, SLOW);

  test("a key let in a moment ago is told with what it has; a row that waits for the account service is told as none", async () => {
    const pc = await accountInUse();
    const laptop = await migratingDevice("Laptop");
    signIn(pc.service, ACCOUNT, laptop);
    expect(await pc.services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    pc.time.advance(JOIN_HOLD_MS + 1_000);
    expect(pc.services.accountRows!.access(accountDeviceId(pc.serverId, laptop.signIn.key))).toEqual({ ok: true });
    await pc.run(60_000);
    const admits = (await ask(await sessionOf(pc, pc.phone), "/api/account/list/witness")).body as { admits: { key: string; wall: number; ran: number }[] };
    expect(admits.admits.find((row) => row.key === laptop.signIn.key)).toMatchObject({ wall: 60, ran: 60 });
    pc.time.advance(2 * 60 * 60_000);
    expect(pc.services.accountWitness!.admits()).toEqual({ account: ACCOUNT, admits: [] });
  }, SLOW);

  test("a staging run's factor multiplies what the PC tells, and says so in its status; the production service never takes it", async () => {
    const pc = await accountInUse({ scale: 60 });
    const phone = await sessionOf(pc, pc.phone);
    const told = (await ask(phone, "/api/account/list/witness")).body as { admits: { key: string; wall: number; ran: number }[] };
    const record = pc.witness.record()!.keys[pc.phone.signIn.key]!;
    expect(told.admits.find((row) => row.key === pc.phone.signIn.key)).toMatchObject({ wall: record.wall * 60, ran: record.ran * 60 });
    expect((await ask(phone, "/api/account/status")).body).toMatchObject({ migrate_time_scale: 60 });
    const production = scaled(60, () => relayFixture(false, { accountOpensAll: true, accountService: { url: "https://account.ovis.sh", fetch: pc.service.fetch } }));
    closes.push(() => production.close());
    expect(production.app.context.services.accountWitness!.scale).toBe(1);
  }, SLOW);

  test("a PC in its account whose rows cannot be read now has no answer, which is not an answer that nobody is let in", async () => {
    const pc = await accountInUse();
    const unread = spyOn(pc.witness, "admits").mockReturnValue(null);
    const answer = await ask(await sessionOf(pc, pc.phone), "/api/account/list/witness");
    expect([answer.status, (answer.body as { error: { code: string } }).error.code]).toEqual([503, "witness_unavailable"]);
    unread.mockRestore();
  }, SLOW);

  test("a PC in no account answers not_in_account", async () => {
    const fixture = relayFixture(false, { accountOpensAll: true });
    closes.push(() => fixture.close());
    const base = `http://127.0.0.1:${fixture.app.port}`;
    const answer = await fetch(`${base}/api/account/list/witness`, { headers: { origin: base } });
    expect([answer.status, ((await answer.json()) as { error: { code: string } }).error.code]).toEqual([409, "not_in_account"]);
  }, SLOW);
});

describe("a PC that follows no list, and a device of its account names one in its session", () => {
  test("the device that started the list names it in a session this PC has let in for a day: the PC follows it, and its rows are the list's", async () => {
    const pc = await accountInUse();
    const born = await bornList(pc);
    expect(pc.list.status().pinned).toBe(false);
    const phone = await sessionOf(pc, pc.phone);
    expect(await names(phone, { naming: await born.naming(pc.phone, pc.phone.signIn.key, pc.endpoint) })).toEqual({ pinned: true, list: born.id });
    await pc.settle();
    expect(pc.list.status()).toMatchObject({ pinned: true, standing: "in", list: born.id });
    expect(await bounded(phone.serverError, 2000)).toBe("auth_changed");
    pc.time.advance(JOIN_HOLD_MS + 1_000);
    expect(pc.services.accountRows!.rows().map((row) => row.key).sort()).toEqual([pc.phone.member.key, pc.tablet.signIn.key].sort());
    expect(await pc.signsIn(pc.phone, "member")).toBe("drive");
    expect(await pc.signsIn(pc.phone)).toBeNull();
    expect(await pc.signsIn(pc.tablet)).toBe("drive");
    expect((JSON.parse(readFileSync(join(pc.fixture.stateDir, ACCOUNT_LIST_FILE), "utf8")) as { want: string }).want).toBe(born.id);
    expect(await names(await sessionOf(pc, pc.phone, "member"), { naming: await born.naming(pc.phone, pc.phone.member.key, pc.endpoint) })).toEqual({ pinned: true, list: born.id });
  }, SLOW);

  test("its WELCOME says the list it follows to a client that knows of lists, and nothing to one that does not; a PC that follows none says nothing new", async () => {
    const pc = await accountInUse();
    const welcomes = async (features: readonly string[]) => {
      const link = await relayConnection(pc.fixture, { serverId: pc.serverId });
      const seen: Record<string, unknown>[] = [];
      link.onFrame = (frame) => { if (frame.type === FrameType.WELCOME) seen.push(frame.payload as unknown as Record<string, unknown>); };
      const first = await link.hello(features) as unknown as Record<string, unknown>;
      await link.flush();
      const all = [first, ...seen.filter((payload) => JSON.stringify(payload) !== JSON.stringify(first))];
      expect(link.frames.filter((frame) => frame.type === FrameType.WELCOME)).toHaveLength(all.length);
      return all;
    };
    const before = await welcomes([ACCOUNT_LIST_FEATURE]);
    expect(before.map((welcome) => Object.keys(welcome).sort())).toEqual([["features", "limits", "min_supported_client", "nonce", "protocol", "provisional", "relay_protocol", "server_version", "version"]]);
    const born = await bornList(pc);
    expect(await names(await sessionOf(pc, pc.phone), { naming: await born.naming(pc.phone, pc.phone.signIn.key, pc.endpoint) })).toMatchObject({ pinned: true });
    await pc.settle();
    const knows = await welcomes([ACCOUNT_LIST_FEATURE]);
    expect(knows.at(-1)).toMatchObject({ features: [ACCOUNT_LIST_FEATURE], list: born.id });
    expect(knows.at(-1)).not.toHaveProperty("provisional");
    expect((await welcomes([])).some((welcome) => "list" in welcome)).toBe(false);
  }, SLOW);

  test("a session this PC let in an hour ago names nothing yet, and says how long it waits; after a day it does", async () => {
    const pc = await accountInUse();
    const laptop = await migratingDevice("Laptop");
    await admitOnPc(pc, laptop);
    await pc.run(60 * 60_000);
    const born = await bornList(pc, [pc.tablet, laptop]);
    const body = { naming: await born.naming(laptop, laptop.signIn.key, pc.endpoint, "signIn") };
    const waiting = await names(await sessionOf(pc, laptop), body);
    expect(waiting).toMatchObject({ pinned: false, why: "session_new" });
    expect((waiting as { wait: number }).wait).toBeGreaterThan(80_000);
    expect(pc.list.status().pinned).toBe(false);
    await pc.run(DAY_MS);
    expect(await names(await sessionOf(pc, laptop), body)).toEqual({ pinned: true, list: born.id });
    await pc.settle();
    expect(pc.list.status()).toMatchObject({ pinned: true, standing: "in" });
  }, SLOW);

  test("a list started by a key this PC never let in is followed on nobody's word: not on a carried device's, and not in a pairing's session", async () => {
    const pc = await accountInUse();
    const born = await MigratedList.forged(pc.service, ACCOUNT, await migratingDevice("Stranger"), birthPlan([pc.phone, pc.tablet]), pc.time.seconds);
    await pc.pull();
    expect(await names(await sessionOf(pc, pc.phone), { naming: await born.naming(pc.phone, pc.phone.signIn.key, pc.endpoint, "signIn") })).toEqual({ pinned: false, why: "first_signer_unknown", wait: null });
    const member = await relayConnection(pc.fixture, { serverId: pc.serverId });
    await member.auth(pc.member);
    expect(await names(member, { naming: await born.naming(pc.phone, pc.member.publicKey, pc.endpoint, "signIn") })).toEqual({ pinned: false, why: "session_unknown", wait: null });
    expect(await names(await sessionOf(pc, pc.tablet), { naming: await born.naming(pc.phone, pc.tablet.signIn.key, pc.endpoint, "signIn") })).toEqual({ pinned: false, why: "session_other_device", wait: null });
    expect(await names(await sessionOf(pc, pc.tablet), { naming: await born.naming(pc.phone, pc.phone.signIn.key, pc.endpoint, "signIn") })).toEqual({ pinned: false, why: "naming_invalid", wait: null });
    expect(await names(await sessionOf(pc, pc.phone), { naming: await born.naming(pc.phone, pc.phone.signIn.key, "ab".repeat(32), "signIn") })).toEqual({ pinned: false, why: "naming_invalid", wait: null });
    expect(pc.list.status().pinned).toBe(false);
    expect(await pc.signsIn(pc.phone)).toBe("drive");
  }, SLOW);

  test("a device that signed in again names the list by its vouch, which the PC keeps for the next session", async () => {
    const pc = await accountInUse();
    const born = await bornList(pc);
    const again = await signedInAgain(pc.phone);
    await admitOnPc(pc, again, pc.phone.signIn.key);
    expect(pc.rowOf(pc.phone.signIn.key)).toBeNull();
    const naming = () => born.naming(again, again.signIn.key, pc.endpoint);
    expect(await names(await sessionOf(pc, again), { naming: await naming(), vouches: [await born.vouch(again)] })).toMatchObject({ pinned: false, why: "session_new" });
    expect(existsSync(join(pc.fixture.stateDir, ACCOUNT_LIST_VOUCHES_FILE))).toBe(true);
    await pc.run(DAY_MS);
    expect(await names(await sessionOf(pc, again), { naming: await naming() })).toEqual({ pinned: true, list: born.id });
    await pc.settle();
    expect(pc.list.status()).toMatchObject({ pinned: true, standing: "in" });
  }, SLOW);

  test("what the route takes: at most 16 vouches, only from a device's own session", async () => {
    const pc = await accountInUse();
    const born = await bornList(pc);
    const phone = await sessionOf(pc, pc.phone);
    const naming = await born.naming(pc.phone, pc.phone.signIn.key, pc.endpoint);
    expect((await ask(phone, "/api/account/list/name", { method: "POST", body: { naming, vouches: Array.from({ length: 17 }, () => ({ key: "k", device: "d", link: { member: "m", device: "d" } })) } })).status).toBe(400);
    expect((await ask(phone, "/api/account/list/name", { method: "POST", body: { vouches: [] } })).status).toBe(400);
    const base = `http://127.0.0.1:${pc.fixture.app.port}`;
    expect((await fetch(`${base}/api/account/list/name`, { method: "POST", headers: { origin: base, "x-herdr-machine": "1", "content-type": "application/json" }, body: JSON.stringify({ naming }) })).status).toBe(403);
    expect(pc.list.status().pinned).toBe(false);
    const other = await sessionOf(pc, pc.tablet);
    const statuses: number[] = [];
    for (let call = 0; call < 31; call++) statuses.push((await ask(other, "/api/account/list/name", { method: "POST", body: { naming } })).status);
    expect([statuses.slice(0, 30).every((s) => s === 200), statuses[30]]).toEqual([true, 429]);
  }, SLOW);
});

describe("the naming's bounds, and what the PC does not take for a list", () => {
  const tracked = (pc: Pc, lists: readonly string[]) => {
    const binding = (JSON.parse(readFileSync(join(pc.fixture.stateDir, "account-pc.json"), "utf8")) as { binding: { bind_id: string } }).binding;
    writeFileSync(join(pc.fixture.stateDir, ACCOUNT_LIST_VOUCHES_FILE), JSON.stringify({ v: 1, server_id: pc.serverId, bind_id: binding.bind_id, lists: Object.fromEntries(lists.map((list) => [list, []])) }), { mode: 0o600 });
  };

  test("a person at the PC named another list: a device's naming does not take its place", async () => {
    const pc = await accountInUse();
    const born = await bornList(pc);
    expect(await pc.list.wantList("ab".repeat(32))).toMatchObject({ status: { want: "ab".repeat(32) } });
    expect(await names(await sessionOf(pc, pc.phone), { naming: await born.naming(pc.phone, pc.phone.signIn.key, pc.endpoint) })).toEqual({ pinned: false, why: "named_here", wait: null });
  }, SLOW);

  test("a PC that tracks four lists already takes no fifth, and the lists it tracked go once it follows one", async () => {
    const pc = await accountInUse();
    const born = await bornList(pc);
    const others = ["a1", "b2", "c3", "d4"].map((two) => two.repeat(32));
    tracked(pc, others);
    const naming = async () => ({ naming: await born.naming(pc.phone, pc.phone.signIn.key, pc.endpoint) });
    expect(await names(await sessionOf(pc, pc.phone), await naming())).toEqual({ pinned: false, why: "lists_full", wait: null });
    tracked(pc, others.slice(0, 1));
    expect(await names(await sessionOf(pc, pc.phone), await naming())).toEqual({ pinned: true, list: born.id });
    const kept = JSON.parse(readFileSync(join(pc.fixture.stateDir, ACCOUNT_LIST_VOUCHES_FILE), "utf8")) as { lists: Record<string, unknown> };
    expect(Object.keys(kept.lists)).toEqual([born.id]);
  }, SLOW);

  test("one read of a named list each 30 seconds, and none that stops short of the head the service shows pins anything", async () => {
    const pc = await accountInUse();
    const born = await bornList(pc);
    pc.service.tamperList(born.id, { reader: { server_id: pc.serverId }, head: { seq: born.head.seq + 3, hash: "ab".repeat(32) } });
    const body = { naming: await born.naming(pc.phone, pc.phone.signIn.key, pc.endpoint) };
    const before = pc.reads.log;
    expect(await names(await sessionOf(pc, pc.phone), body)).toEqual({ pinned: false, why: "not_read", wait: null });
    const once = pc.reads.log;
    expect(once).toBeGreaterThan(before);
    expect(await names(await sessionOf(pc, pc.phone), body)).toEqual({ pinned: false, why: "not_read", wait: null });
    expect(pc.reads.log).toBe(once);
    pc.service.untamperList(born.id);
    pc.time.advance(31_000);
    expect(await names(await sessionOf(pc, pc.phone), body)).toEqual({ pinned: true, list: born.id });
    expect(pc.reads.log).toBeGreaterThan(once);
  }, SLOW);

  test("on a staging run the wait the PC tells is in its own seconds, the factor taken back out", async () => {
    const pc = await accountInUse({ scale: 60 });
    const laptop = await migratingDevice("Laptop");
    await admitOnPc(pc, laptop);
    await pc.run(10 * 60_000);
    const born = await bornList(pc, [pc.tablet, laptop]);
    const told = await names(await sessionOf(pc, laptop), { naming: await born.naming(laptop, laptop.signIn.key, pc.endpoint, "signIn") });
    expect(told).toMatchObject({ pinned: false, why: "session_new" });
    expect((told as { wait: number }).wait).toBeGreaterThan(13 * 60);
    expect((told as { wait: number }).wait).toBeLessThanOrEqual(86_400 / 60);
  }, SLOW);

  test("the vouches go when the PC leaves its account, and at a reset of its relay identity", async () => {
    const pc = await accountInUse();
    const born = await bornList(pc);
    const again = await signedInAgain(pc.phone);
    await admitOnPc(pc, again);
    await names(await sessionOf(pc, again), { naming: await born.naming(again, again.signIn.key, pc.endpoint), vouches: [await born.vouch(again)] });
    const file = join(pc.fixture.stateDir, ACCOUNT_LIST_VOUCHES_FILE);
    expect(existsSync(file)).toBe(true);
    pc.services.devices.revokeAll();
    pc.list.status();
    expect(existsSync(file)).toBe(false);
    writeFileSync(file, "{}");
    forgetList(pc.fixture.stateDir);
    expect(existsSync(file)).toBe(false);
  }, SLOW);

  test("the WELCOME names the list only to a client that offered account-list-1, whatever else it offered", async () => {
    const pc = await followsByMove();
    const link = await relayConnection(pc.fixture, { serverId: pc.serverId });
    const seen: Record<string, unknown>[] = [];
    link.onFrame = (frame) => { if (frame.type === FrameType.WELCOME) seen.push(frame.payload as unknown as Record<string, unknown>); };
    await link.hello([ACCOUNT_OPENS_ALL_FEATURE]);
    await link.flush();
    expect(seen.some((welcome) => "list" in welcome)).toBe(false);
  }, SLOW);

  test("the PC's witness answer counts against the caller's calls a minute, and an answer writes nothing the timer would not", async () => {
    const pc = await accountInUse();
    const phone = await sessionOf(pc, pc.phone);
    const file = join(pc.fixture.stateDir, ACCOUNT_WITNESS_FILE);
    const written = statSync(file).mtimeMs;
    const statuses: number[] = [];
    for (let call = 0; call < 31; call++) statuses.push((await ask(phone, "/api/account/list/witness")).status);
    expect([statuses.slice(0, 30).every((s) => s === 200), statuses[30]]).toEqual([true, 429]);
    expect(statSync(file).mtimeMs).toBe(written);
  }, SLOW);
});

describe("keys for a PC the list carried in as an endpoint", () => {
  test("a device that may add devices asks for the PC's card in its session, signs its pc entry and hands it over: the PC signs with its keys from then on", async () => {
    const pc = await followsByMove();
    expect(pc.list.allowRefusal()).toBe("needs_keys");
    expect(pc.list.summary()).toMatchObject({ needs_keys: true });
    expect(pc.list.status().reason).toContain("ovis add");
    const phone = await sessionOf(pc, pc.phone, "member");
    const asked = await ask(phone, "/api/account/list/card", { method: "POST", body: {} });
    expect(asked.status).toBe(200);
    const card = asked.body as Card;
    expect([card.endpoint, card.list]).toEqual([pc.endpoint, pc.born.id]);
    expect(pc.service.accountList(ACCOUNT)!.posts.find((post) => post.endpoint === pc.endpoint)).toMatchObject({ key: card.key, enc: card.enc, card: card.card });
    const entry = await pc.born.append({ kind: "pc", key: card.key, endpoint: card.endpoint, enc: card.enc, card: card.card, sealed: null }, pc.phone.member);
    const handed = await pc.hand(phone, [entry]);
    expect([handed.status, (handed.body as { verdict: string }).verdict]).toEqual([200, "caught_up"]);
    expect(pc.list.allowRefusal()).toBeNull();
    expect(pc.list.status().reason).toBeNull();
    expect(pc.list.summary()).not.toHaveProperty("needs_keys");
    expect((await ask(phone, "/api/account/list/card", { method: "POST", body: {} })).status).toBe(409);
  }, SLOW);

  test("a pc entry with its keys that another device signed is no key it signs with, and one with another key at its relay key: it says so", async () => {
    const pc = await followsByMove();
    const phone = await sessionOf(pc, pc.phone, "member");
    const card = (await ask(phone, "/api/account/list/card", { method: "POST", body: {} })).body as Card;
    const entry = await pc.born.append({ kind: "pc", key: card.key, endpoint: card.endpoint, enc: card.enc, card: card.card, sealed: null }, pc.tablet.signIn, "hold");
    expect((await pc.hand(await sessionOf(pc, pc.tablet), [entry])).status).toBe(200);
    expect(pc.list.status().pcs).toBe(1);
    expect(pc.list.allowRefusal()).toBe("needs_keys");
    expect(pc.list.summary()).toMatchObject({ needs_keys: true });
    expect(pc.list.status().reason).toContain("ovis add");
    expect(await pc.signsIn(pc.phone, "member")).toBe("drive");
  }, SLOW);

  test("such a PC is added by ovis add, its keys from the adder the person confirms", async () => {
    const pc = await followsByMove();
    const phone = await sessionOf(pc, pc.phone, "member");
    const card = (await ask(phone, "/api/account/list/card", { method: "POST", body: {} })).body as Card;
    const entry = await pc.born.append({ kind: "pc", key: card.key, endpoint: card.endpoint, enc: card.enc, card: card.card, sealed: null }, pc.tablet.signIn, "hold");
    expect((await pc.hand(phone, [entry])).status).toBe(200);
    expect(pc.services.relay.setRelayAccount(ACCOUNT)).toBe(true);
    expect((await pc.local("/api/account/list/add", { account: ACCOUNT })).status).toBe(200);
  }, SLOW);

  test("the card counts against the caller's calls a minute", async () => {
    const pc = await followsByMove();
    const phone = await sessionOf(pc, pc.phone, "member");
    const statuses: number[] = [];
    for (let call = 0; call < 31; call++) statuses.push((await ask(phone, "/api/account/list/card", { method: "POST", body: {} })).status);
    expect([statuses[0], statuses.slice(0, 30).includes(429), statuses[30]]).toEqual([200, false, 429]);
  }, SLOW);

  test("the list holds another key at this PC's relay key: the PC follows its list, signs nothing, and says so", async () => {
    const pc = await followsByMove();
    const other = await migratingDevice("Other");
    const card = await signCard({ key: other.member.key, enc: other.enc, list: pc.born.id, endpoint: pc.endpoint, invite: null }, other.memberPair.privateKey);
    const entry = await pc.born.append({ kind: "pc", key: other.member.key, endpoint: pc.endpoint, enc: other.enc, card, sealed: null }, pc.phone.member, "hold");
    expect((await pc.hand(await sessionOf(pc, pc.phone, "member"), [entry])).status).toBe(200);
    expect(pc.list.allowRefusal()).toBe("not_signer");
    expect(pc.list.summary()).not.toHaveProperty("needs_keys");
    expect(pc.list.status().reason).toContain("another key");
    expect(await pc.signsIn(pc.tablet)).toBe("drive");
  }, SLOW);

  test("who may ask for the card: a device the list holds with full power, to drive, over its own session", async () => {
    const pc = await followsByMove();
    const bound = await migratingDevice("Watch");
    await pc.born.append({ kind: "device", key: bound.member.key, power: "bound", role: "drive", until: null, enc: bound.enc, card: await pc.born.claim(bound), sealed: null, rotates: false }, pc.phone.member);
    await pc.pull();
    pc.time.advance(JOIN_HOLD_MS + 1_000);
    const refused = await ask(await sessionOf(pc, bound, "member"), "/api/account/list/card", { method: "POST", body: {} });
    expect([refused.status, (refused.body as { error: { code: string } }).error.code]).toEqual([403, "list_cannot_allow"]);
    const member = await relayConnection(pc.fixture, { serverId: pc.serverId });
    await member.auth(pc.member);
    expect((await ask(member, "/api/account/list/card", { method: "POST", body: {} })).status).toBe(403);
    expect((await pc.local("/api/account/list/card", {})).status).toBe(403);
    const unpinned = await accountInUse();
    expect((await ask(await sessionOf(unpinned, unpinned.phone), "/api/account/list/card", { method: "POST", body: {} })).status).toBe(409);
  }, SLOW);

  test("with nobody's evidence, the number at the PC gives it its keys: ovis add on a PC that follows its list with no key of its own", async () => {
    const pc = await followsByMove();
    await confirmOvisAdd(pc);
    const post = pc.service.accountList(ACCOUNT)!.posts.find((one) => one.endpoint === pc.endpoint)!;
    await pc.born.append({ kind: "pc", key: post.key, endpoint: pc.endpoint, enc: post.enc, card: post.card, sealed: null }, pc.phone.member);
    expect((await pc.local("/api/account/list/add")).body).toMatchObject({ state: "added", list: pc.born.id });
    expect(pc.list.allowRefusal()).toBeNull();
  }, SLOW);

  test("a confirmed add for its keys whose entry never comes ends as a timeout at its ten minutes, never added: the PC still lets nobody in", async () => {
    const pc = await followsByMove();
    await confirmOvisAdd(pc);
    const real = performance.now.bind(performance);
    const later = spyOn(performance, "now").mockImplementation(() => real() + 11 * 60_000);
    let state: unknown;
    try { state = (await pc.local("/api/account/list/add")).body; } finally { later.mockRestore(); }
    expect(state).toMatchObject({ state: "ended", why: "timeout" });
    expect(pc.list.allowRefusal()).toBe("needs_keys");
    expect(pc.list.summary()).toMatchObject({ needs_keys: true });
  }, SLOW);

  test("a PC that follows its list with no key of its own and lost its copy lets nobody in, and says to run ovis add", async () => {
    const pc = await followsByMove();
    pc.fixture.app.stop();
    rmSync(join(pc.fixture.stateDir, ACCOUNT_LIST_FILE));
    const again = scaled(undefined, () => relayFixture(false, { stateDir: pc.fixture.stateDir, accountOpensAll: true, accountService: { url: "https://account.test", fetch: pc.service.fetch } }));
    closes.push(() => again.app.stop());
    const { accountList, accountMailbox } = again.app.context.services;
    await accountMailbox.pull();
    await accountList!.settled();
    accountList!.tick();
    await accountList!.settled();
    expect(accountList!.status()).toMatchObject({ pinned: true, standing: "waiting" });
    expect(accountList!.summary()?.reason).toContain("ovis add");
    expect(await signInOutcome(await relayConnection(again, { serverId: pc.serverId }), asSignIn(pc.serverId, pc.tablet))).toBeNull();
  }, SLOW);
});

async function pinnedToBirth() {
  const pc = await accountInUse();
  const born = await bornList(pc);
  expect(await pc.list.wantList(born.id)).toMatchObject({ status: { pinned: false, want: born.id } });
  await born.addPostedPc(pc.endpoint, pc.phone.member);
  await pc.pull();
  expect(pc.list.status()).toMatchObject({ pinned: true, standing: "in", list: born.id });
  pc.time.advance(JOIN_HOLD_MS + 1_000);
  return { ...pc, born };
}

describe("after the pin, the rows the list makes", () => {
  test("a carried device that hands its place to its account key keeps its row on this PC: no removal, no hold, no notice", async () => {
    const pc = await pinnedToBirth();
    expect(await pc.signsIn(pc.tablet)).toBe("drive");
    const before = pc.rowOf(pc.tablet.signIn.key)!;
    const published = spyOn(pc.services.devices, "publish");
    const announced = spyOn(pc.services.devices, "announceListAdmissions");
    const open = await sessionOf(pc, pc.tablet);
    await pc.born.handOver(pc.tablet);
    await pc.pull();
    expect(await bounded(open.serverError, 2000)).toBe("auth_changed");
    expect(pc.rowOf(pc.tablet.member.key)).toMatchObject({ id: accountDeviceId(pc.serverId, pc.tablet.member.key), no: before.no, label: before.label, origin: before.origin, state: "live", hold_until: null });
    expect(pc.rowOf(pc.tablet.signIn.key)).toBeNull();
    expect(await pc.signsIn(pc.tablet, "member")).toBe("drive");
    expect(await pc.signsIn(pc.tablet)).toBeNull();
    expect(pc.services.devices.isTombstoned(pc.tablet.signIn.key)).toBe(false);
    expect(existsSync(join(pc.fixture.stateDir, ACCOUNT_LIST_OWED_FILE))).toBe(false);
    expect([published.mock.calls.length, announced.mock.calls.length]).toEqual([0, 0]);
  }, SLOW);

  test("a device the list removes after its hand-over is kept out here by every key it has been in by", async () => {
    const pc = await pinnedToBirth();
    await pc.born.handOver(pc.tablet);
    await pc.pull();
    await pc.born.remove(pc.tablet.member.key, pc.phone.member);
    await pc.pull();
    for (const key of [pc.tablet.member.key, pc.tablet.signIn.key]) expect(pc.services.devices.isTombstoned(key)).toBe(true);
  }, SLOW);

  test("a removal of a key the device handed over from that could not be kept is tried again, not skipped with the rest of its chain", async () => {
    const pc = await pinnedToBirth();
    await pc.born.handOver(pc.tablet);
    await pc.pull();
    const removeAccountKey = pc.services.devices.removeAccountKey.bind(pc.services.devices);
    let failed = false;
    const once = spyOn(pc.services.devices, "removeAccountKey").mockImplementation((key, ...rest) => {
      if (key === pc.tablet.signIn.key && !failed) { failed = true; throw new Error("disk full"); }
      return removeAccountKey(key, ...rest);
    });
    await pc.born.remove(pc.tablet.member.key, pc.phone.member);
    await pc.pull();
    expect([failed, pc.services.devices.isTombstoned(pc.tablet.member.key), pc.services.devices.isTombstoned(pc.tablet.signIn.key)]).toEqual([true, true, false]);
    await pc.settle();
    expect(pc.services.devices.isTombstoned(pc.tablet.signIn.key)).toBe(true);
    once.mockRestore();
  }, SLOW);

  test("a device this PC holds a removal against stays out by whichever of its keys it is in by", async () => {
    const pc = await pinnedToBirth();
    pc.services.devices.removeAccountKey(pc.tablet.signIn.key, ACCOUNT, { id: "a".repeat(32), issuedAt: new Date().toISOString() });
    await pc.pull();
    expect(await pc.signsIn(pc.tablet)).toBeNull();
    await pc.born.handOver(pc.tablet);
    await pc.pull();
    pc.time.advance(JOIN_HOLD_MS + 1_000);
    expect(pc.rowOf(pc.tablet.member.key)).toBeNull();
    expect(await pc.signsIn(pc.tablet, "member")).toBeNull();
    expect(pc.list.role(pc.tablet.member.key)).toBeNull();
  }, SLOW);

  test("a carried key that never handed over is let in only while the account's snapshot names it too", async () => {
    const pc = await pinnedToBirth();
    expect(await pc.signsIn(pc.tablet)).toBe("drive");
    const open = await sessionOf(pc, pc.tablet);
    pc.service.removeDevice(ACCOUNT, pc.tablet.signIn.key);
    await pc.pull();
    expect(await bounded(open.serverError, 2000)).toBe("auth_revoked");
    expect(await pc.signsIn(pc.tablet)).toBeNull();
    expect(pc.list.status().devices).toBe(2);
    expect(pc.services.devices.isTombstoned(pc.tablet.signIn.key)).toBe(false);
    expect(await pc.signsIn(pc.phone, "member")).toBe("drive");
    const registry = (pc.service as unknown as { registry(account: string): { devices: Map<string, { removed: boolean }>; version: number } }).registry(ACCOUNT);
    registry.devices.get(pc.tablet.signIn.key)!.removed = false;
    registry.version += 1;
    await pc.pull();
    pc.time.advance(JOIN_HOLD_MS + 1_000);
    expect(await pc.signsIn(pc.tablet)).toBe("drive");
  }, SLOW);

  test("after a restart such a key waits for the first whole read of the snapshot, and keeps its row: no new admission, no notice", async () => {
    const pc = await pinnedToBirth();
    expect(await pc.signsIn(pc.tablet)).toBe("drive");
    const before = pc.rowOf(pc.tablet.signIn.key)!;
    pc.fixture.app.stop();
    const reach = { away: true };
    const again = scaled(undefined, () => relayFixture(false, { stateDir: pc.fixture.stateDir, accountOpensAll: true, accountService: { url: "https://account.test", fetch: async (request: Request) => { if (reach.away) throw new Error("away"); return await pc.service.fetch(request); } } }));
    closes.push(() => again.app.stop());
    const { accountList, accountMailbox, accountRows, devices } = again.app.context.services;
    devices.useClock(pc.time.waits);
    const announced = spyOn(devices, "announceListAdmissions");
    await accountList!.settled();
    accountList!.tick();
    await accountList!.settled();
    const signsIn = async () => signInOutcome(await relayConnection(again, { serverId: pc.serverId }), asSignIn(pc.serverId, pc.tablet));
    expect(await signsIn()).toBeNull();
    expect(accountRows!.rows().find((row) => row.key === pc.tablet.signIn.key)).toMatchObject({ id: before.id, no: before.no });
    reach.away = false;
    await accountMailbox.pull();
    await accountList!.settled();
    expect(await signsIn()).toBe("drive");
    expect(accountRows!.rows().find((row) => row.key === pc.tablet.signIn.key)).toMatchObject({ id: before.id, origin: before.origin });
    expect(announced).not.toHaveBeenCalled();
  }, SLOW);
});

describe("migration review findings and guards", () => {
  async function tabletSignedInAgain() {
    const pc = await accountInUse();
    const born = await bornList(pc);
    await born.handOver(pc.tablet);
    await pc.pull();
    const again = await signedInAgain(pc.tablet);
    signIn(pc.service, ACCOUNT, again);
    await born.link(again);
    pc.service.removeDevice(ACCOUNT, pc.tablet.signIn.key);
    await pc.run(60_000);
    pc.time.advance(JOIN_HOLD_MS);
    expect(pc.services.accountRows!.access(accountDeviceId(pc.serverId, again.signIn.key))).toEqual({ ok: true });
    const removeHere = () => pc.services.devices.removeAccountKey(again.signIn.key, ACCOUNT, { id: "d".repeat(32), issuedAt: new Date().toISOString() });
    const phoneNames = async () => {
      expect(await names(await sessionOf(pc, pc.phone), { naming: await born.naming(pc.phone, pc.phone.signIn.key, pc.endpoint) })).toEqual({ pinned: true, list: born.id });
      await pc.settle();
      expect(pc.list.status()).toMatchObject({ pinned: true, standing: "in" });
      pc.time.advance(JOIN_HOLD_MS + 1_000);
    };
    return { ...pc, born, again, removeHere, phoneNames };
  }

  test("FINDING MEDIUM-1: a guest's pairing hands 64 links of made-up keys; the phone that signed in again then never gets the PC to follow", async () => {
    const pc = await accountInUse();
    const born = await bornList(pc);
    const again = await signedInAgain(pc.phone);
    await admitOnPc(pc, again, pc.phone.signIn.key);
    const guest = await relayDevice(pc.fixture);
    const link = await relayConnection(pc.fixture, { serverId: pc.serverId });
    await link.auth(guest);
    for (let request = 0; request < VOUCHES_PER_LIST_MAX / 16; request++) {
      const vouches = await Promise.all(Array.from({ length: 16 }, () => junkVouch(born.id)));
      expect(await names(link, { naming: await strangerNaming(born.id, guest.publicKey, pc.endpoint), vouches })).toEqual({ pinned: false, why: "session_unknown", wait: null });
    }
    const kept = JSON.parse(readFileSync(join(pc.fixture.stateDir, ACCOUNT_LIST_VOUCHES_FILE), "utf8")) as { lists: Record<string, unknown[]> };
    expect(kept.lists[born.id] ?? []).toHaveLength(0);
    await pc.run(DAY_MS);
    expect(await names(await sessionOf(pc, again), { naming: await born.naming(again, again.signIn.key, pc.endpoint), vouches: [await born.vouch(again)] })).toEqual({ pinned: true, list: born.id });
  }, SLOW);

  test("FINDING LOW-1: account.ovis.sh. (the same host, as a fully qualified name) takes the factor", () => {
    for (const url of ["https://ACCOUNT.ovis.sh:443/v1", "https://user@account.ovis.sh/", "https://account.ovis.sh./"]) {
      expect(migrateTimeScale(accountServiceUrl(url), "86400")).toBe(1);
    }
  });

  test("LOW-2: a naming of another list, even one that holds for nobody, is told the list this PC follows, which the device compares with its own", async () => {
    const pc = await followsByMove();
    expect(await names(await sessionOf(pc, pc.phone, "member"), { naming: await strangerNaming("ab".repeat(32), pc.phone.member.key, pc.endpoint) })).toEqual({ pinned: true, list: pc.born.id });
  }, SLOW);

  test("FINDING LOW-3: a device a member allowed a moment ago hands its place on, and stays in its join hold", async () => {
    const pc = await followsByMove();
    const late = await migratingDevice("Laptop");
    signIn(pc.service, ACCOUNT, late);
    const card = await pc.born.claim({ ...late, member: late.signIn, memberPair: late.signInPair });
    await pc.born.append({ kind: "device", key: late.signIn.key, power: "full", role: "drive", until: null, enc: late.enc, card, sealed: null, rotates: false }, pc.phone.member);
    await pc.born.claim(late);
    await pc.pull();
    expect(pc.rowOf(late.signIn.key)).toMatchObject({ state: "hold" });
    expect(await pc.signsIn(late)).toBeNull();
    await pc.born.handOver(late);
    await pc.pull();
    expect(await pc.signsIn(late, "member")).toBeNull();
    expect(pc.rowOf(late.member.key)?.state).toBe("hold");
  }, SLOW);

  test("FINDING MEDIUM-2: the person removes the tablet here by its new sign-in key, whose link the tablet never handed this PC; after the phone's naming the tablet stays out by its account key", async () => {
    const pc = await tabletSignedInAgain();
    pc.removeHere();
    expect(pc.services.devices.holdsRemoval(pc.again.signIn.key)).toBe(true);
    await pc.run(60_000);
    await pc.phoneNames();
    expect(await pc.signsIn(pc.again, "member")).toBeNull();
  }, SLOW);

  test("after the pin: the tablet signs in again, the person removes it here by that key, and the PC's next read of the list keeps it out by its account key", async () => {
    const pc = await accountInUse();
    const born = await bornList(pc);
    await born.handOver(pc.tablet);
    await pc.pull();
    expect(await names(await sessionOf(pc, pc.phone), { naming: await born.naming(pc.phone, pc.phone.signIn.key, pc.endpoint) })).toEqual({ pinned: true, list: born.id });
    await pc.settle();
    pc.time.advance(JOIN_HOLD_MS + 1_000);
    expect(await pc.signsIn(pc.tablet, "member")).toBe("drive");
    const again = await signedInAgain(pc.tablet);
    signIn(pc.service, ACCOUNT, again);
    await born.link(again);
    pc.services.devices.removeAccountKey(again.signIn.key, ACCOUNT, { id: "e".repeat(32), issuedAt: new Date().toISOString() });
    pc.time.advance(301_000);
    await pc.settle();
    expect(await pc.signsIn(pc.tablet, "member")).toBeNull();
  }, SLOW);

  test("the residual of M2: a service that withholds the link lets that device in by its account key", async () => {
    const pc = await tabletSignedInAgain();
    pc.service.tamperList(pc.born.id, { reader: { server_id: pc.serverId }, withholdLinks: [pc.again.member.key] });
    pc.removeHere();
    await pc.run(60_000);
    await pc.phoneNames();
    expect(await pc.signsIn(pc.again, "member")).toBe("drive");
  }, SLOW);

  test("no links read, no pin: a PC whose account service does not serve the list's links follows no naming yet", async () => {
    const pc = await tabletSignedInAgain();
    const served = pc.service.fetch.bind(pc.service);
    const older = spyOn(pc.service, "fetch").mockImplementation(async (input: Request | string | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      return new URL(request.url).pathname === "/v2/pc/list/links" ? Response.json({ error: { code: "not_found" } }, { status: 404 }) : await served(request);
    });
    expect(await names(await sessionOf(pc, pc.phone), { naming: await pc.born.naming(pc.phone, pc.phone.signIn.key, pc.endpoint) })).toEqual({ pinned: false, why: "not_read", wait: null });
    older.mockRestore();
    pc.time.advance(31_000);
    await pc.phoneNames();
  }, SLOW);

  test("GUARD: the same tablet named the list here once by its new key (its link kept): after the pin it stays out", async () => {
    const pc = await tabletSignedInAgain();
    expect(await names(await sessionOf(pc, pc.again), { naming: await pc.born.naming(pc.again, pc.again.signIn.key, pc.endpoint), vouches: [await pc.born.vouch(pc.again)] })).toMatchObject({ pinned: false, why: "session_new" });
    pc.removeHere();
    await pc.run(60_000);
    await pc.phoneNames();
    expect(await pc.signsIn(pc.again, "member")).toBeNull();
  }, SLOW);

  test("GUARD: a naming on a PC whose account has no list reads nothing in, writes no file and changes no row", async () => {
    const pc = await accountInUse();
    const rows = pc.services.accountRows!.rows().map((row) => row.key).sort();
    const nowhere = "ef".repeat(32);
    expect(await names(await sessionOf(pc, pc.phone), { naming: await strangerNaming(nowhere, pc.phone.signIn.key, pc.endpoint), vouches: [await junkVouch(nowhere)] })).toEqual({ pinned: false, why: "not_read", wait: null });
    expect(existsSync(join(pc.fixture.stateDir, ACCOUNT_LIST_VOUCHES_FILE))).toBe(false);
    expect(pc.services.accountRows!.rows().map((row) => row.key).sort()).toEqual(rows);
    expect(pc.list.status().pinned).toBe(false);
  }, SLOW);

  test("GUARD: a guest's pairing, a device let in an hour ago and a device the list does not hold as full name nothing", async () => {
    const pc = await accountInUse();
    const laptop = await migratingDevice("Laptop");
    await admitOnPc(pc, laptop);
    await pc.run(60 * 60_000);
    const born = await bornList(pc);
    const guest = await relayDevice(pc.fixture);
    const link = await relayConnection(pc.fixture, { serverId: pc.serverId });
    await link.auth(guest);
    expect(await names(link, { naming: await born.naming(pc.phone, guest.publicKey, pc.endpoint) })).toMatchObject({ pinned: false, why: "session_unknown" });
    expect(await names(await sessionOf(pc, laptop), { naming: await born.naming(pc.phone, laptop.signIn.key, pc.endpoint) })).toMatchObject({ pinned: false, why: "session_new" });
    await pc.run(DAY_MS);
    expect(await names(await sessionOf(pc, laptop), { naming: await born.naming(pc.phone, laptop.signIn.key, pc.endpoint) })).toMatchObject({ pinned: false, why: "session_other_device" });
    expect(await names(await sessionOf(pc, laptop), { naming: await strangerNaming(born.id, laptop.signIn.key, pc.endpoint) })).toMatchObject({ pinned: false, why: "not_member" });
    expect(pc.list.status().pinned).toBe(false);
  }, SLOW);

  test("GUARD: a removal this PC holds against the key that started the list keeps it unpinned, whoever names it", async () => {
    const pc = await accountInUse();
    const born = await bornList(pc);
    pc.services.devices.removeAccountKey(pc.phone.signIn.key, ACCOUNT, { id: "c".repeat(32), issuedAt: new Date().toISOString() });
    expect(await names(await sessionOf(pc, pc.tablet), { naming: await born.naming(pc.tablet, pc.tablet.signIn.key, pc.endpoint, "signIn") })).toEqual({ pinned: false, why: "first_signer_removed", wait: null });
    expect(pc.list.status().pinned).toBe(false);
  }, SLOW);

  test("GUARD: links of made-up keys never make a session a device's own, and a link of another list is no link here", async () => {
    const pc = await accountInUse();
    const born = await bornList(pc);
    const laptop = await migratingDevice("Laptop");
    await admitOnPc(pc, laptop);
    await pc.run(DAY_MS);
    const bytes = linkBytes({ account: ACCOUNT, list: born.id, key: pc.phone.member.key, device: laptop.signIn.key });
    const half: SignedVouch = { key: pc.phone.member.key, device: laptop.signIn.key, link: { member: await signBytes(laptop.signInPair.privateKey, bytes), device: await signBytes(laptop.signInPair.privateKey, bytes) } };
    const elsewhere = linkBytes({ account: ACCOUNT, list: "cd".repeat(32), key: pc.phone.member.key, device: laptop.signIn.key });
    const moved: SignedVouch = { key: pc.phone.member.key, device: laptop.signIn.key, link: { member: await signBytes(pc.phone.memberPair.privateKey, elsewhere), device: await signBytes(laptop.signInPair.privateKey, elsewhere) } };
    expect(await names(await sessionOf(pc, laptop), { naming: await born.naming(pc.phone, laptop.signIn.key, pc.endpoint), vouches: [half, moved] })).toMatchObject({ pinned: false, why: "session_other_device" });
    expect(pc.list.status().pinned).toBe(false);
  }, SLOW);

  test("GUARD: a W1 answer goes to the account's drive sessions only: a watch pairing of the member gets read_only", async () => {
    const pc = await accountInUse();
    const watcher = await relayDevice(pc.fixture, "watch");
    const link = await relayConnection(pc.fixture, { serverId: pc.serverId });
    await link.auth(watcher);
    const answer = await ask(link, "/api/account/list/witness");
    expect(answer.status).toBe(403);
    expect(JSON.stringify(answer.body)).not.toContain(pc.phone.signIn.key);
  }, SLOW);

  const witnessRecord = (stateDir: string, clocks: { wall: number; mono: number }, scale = 1) => {
    const rows: WitnessedRow[] = [{ key: "k".repeat(87), lets: true, seen: null }];
    return new AccountWitness({ stateDir, scope: () => ({ account: ACCOUNT, serverId: "s".repeat(16) }), rows: () => rows, wall: () => clocks.wall, mono: () => clocks.mono, scale });
  };

  test("GUARD: a wall clock set two days forward across a restart gives a day of wall time and no running time", () => {
    withTempDir("rvmpc-", (dir) => {
      const clocks = { wall: 1_800_000_000_000, mono: 1_000 };
      const first = witnessRecord(dir, clocks);
      first.step();
      clocks.wall += 60 * 60_000;
      clocks.mono += 60 * 60_000;
      first.step();
      first.stop();
      clocks.wall += 2 * DAY_MS;
      clocks.mono = 1_000;
      const second = witnessRecord(dir, clocks);
      second.step();
      clocks.wall += 60 * 60_000;
      clocks.mono += 60 * 60_000;
      const told = second.admits()!.admits[0]!;
      expect(told.ran).toBe(2 * 60 * 60);
      expect(told.wall).toBeLessThanOrEqual(DAY_MS / 1000 + 2 * 60 * 60 + 60);
    });
  });

  test("GUARD: the staging factor multiplies what was counted, and a key let in a moment ago still counts for nothing", () => {
    withTempDir("rvmpc-", (dir) => {
      expect(witnessRecord(dir, { wall: 1_800_000_000_000, mono: 1_000 }, 86_400).admits()!.admits[0]).toMatchObject({ wall: 0, ran: 0 });
    });
  });
});
