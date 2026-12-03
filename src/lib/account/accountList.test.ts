import { beforeEach, describe, expect, it } from "bun:test";
import { sha256 } from "@noble/hashes/sha2.js";
import { hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { LIST_LEVEL, kindBody, listView, namesFields, replayList, sealEpoch, signCard, signListEntry, type ListKind } from "../../../shared/account-list.ts";
import { entryFromText, entryHash, entryToText, readBody, signEntry } from "../../../shared/account-list-entry.ts";
import { ATTEMPT_ENTRIES_MAX, LIST_SAVE_PREFIX } from "../../../shared/account-list-follower.ts";
import { openWrap, sealFields, wrapEpochKey, wrapFromText, wrapToText, type EpochKey } from "../../../shared/account-list-seal.ts";
import { pcAddSigningBytes } from "../../../shared/account-records.ts";
import { FakeAccountService, WEB_REDIRECT, type ListTamper } from "../../../shared/account-service-fake.ts";
import { generateKeyPair } from "../../../shared/relay-e2ee.ts";
import { fromBase64Url } from "../../../shared/relay-pair-sas.ts";
import { deriveServerId } from "../../../shared/relay-server-proof.ts";
import { askingPc, postPcKeys, type AskingPc } from "./accountList.test-helpers.ts";
import { accountList, NO_LIST_SECONDS, OFF_SECONDS, UNREACHED_SECONDS, type AccountList, type AccountListView, type GenesisMode } from "./accountList.ts";
import { deviceListKeys, type DeviceListKeys } from "./listKeys.ts";
import { readWraps } from "./listNames.ts";
import { LIST_RECORDS, memoryListLock, memoryListStore, type ListStore } from "./listStore.ts";
import { AccountService } from "./service.ts";
import { beginSignIn, finishSignIn, signInReturn } from "./signin.ts";
import { memoryAccountStore, memoryLock, newKey, type AccountSession, type AccountStore } from "./store.ts";

const ORIGIN = "https://account.example";
const ACCOUNT = "acct_owner";
const MINUTE = 60_000;

let now = 1_795_000_000_000;
let serviceOff = 0;
let fake: FakeAccountService;
let challenges: { challenge_id: string; challenge: string }[];

interface Sent { readonly method: string; readonly path: string; readonly body: Record<string, unknown> | null }
interface Wire { down: boolean; dropRequestOf: string | null; loseAnswerOf: string | null; answer: ((request: Request) => Response | null) | null }
interface Device {
  readonly store: AccountStore;
  readonly lists: ListStore;
  readonly session: AccountSession;
  readonly list: AccountList;
  readonly sent: Sent[];
  readonly wire: Wire;
  keys(): Promise<DeviceListKeys>;
}

const openWire = (): Wire => ({ down: false, dropRequestOf: null, loseAnswerOf: null, answer: null });
const nowSec = () => Math.floor(now / 1000);
const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const pathOf = (req: Request) => new URL(req.url).pathname;
const routesOf = (from: Device, since = 0) => from.sent.slice(since).map((e) => `${e.method} ${e.path}`);
const asked = (from: Device, route: string): number => from.sent.filter((e) => `${e.method} ${e.path.split("?")[0]}` === route).length;
const offView = (reached = true, account: string | null = ACCOUNT) => ({ account, status: { at: "off" as const }, reached, devices: [], pcs: [] });
const jsonErr = (status: number, code: string, extra: Record<string, unknown> = {}, bodyExtra: Record<string, unknown> = {}) =>
  Response.json({ error: { code, message: "x", ...extra }, ...bodyExtra }, { status });
const genesisEntryOf = (from: Device) => from.sent.find((e) => e.method === "POST" && e.path === "/v2/lists")!.body!.entry as string;

function wired(store: AccountStore, lists: ListStore, sent: Sent[], wire: Wire, options: { genesis: GenesisMode; linked: number; label: string; durable?: boolean }): AccountList {
  const fetch = async (input: Request | string | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;
    if (wire.down) throw new TypeError("the network is down");
    if (wire.dropRequestOf === route) { wire.dropRequestOf = null; throw new TypeError("the request never arrived"); }
    const text = request.method === "GET" ? "" : await request.clone().text();
    sent.push({ method: request.method, path: `${url.pathname}${url.search}`, body: text === "" ? null : JSON.parse(text) as Record<string, unknown> });
    const answer = wire.answer?.(request) ?? await fake.fetch(request);
    if (url.pathname === "/v1/pcs/challenge" && answer.ok) challenges.push(await answer.clone().json() as { challenge_id: string; challenge: string });
    if (wire.loseAnswerOf === route) { wire.loseAnswerOf = null; throw new TypeError("the answer was lost"); }
    return answer;
  };
  const service = new AccountService({ store, fetch, lock: memoryLock(), now: () => now });
  return accountList({
    service, accountStore: store, listStore: lists, lock: memoryListLock(), now: () => now,
    names: () => ({ label: options.label, os: "ios" }), linkedPcs: async () => options.linked, genesis: () => options.genesis, durable: async () => options.durable !== false,
  });
}

async function device(given: { genesis?: GenesisMode; register?: boolean; linked?: number; label?: string; code?: boolean; account?: string; durable?: boolean } = {}): Promise<Device> {
  const account = given.account ?? ACCOUNT;
  const options = { genesis: given.genesis ?? "first-device", linked: given.linked ?? 0, label: given.label ?? "Dana's phone", ...(given.durable === undefined ? {} : { durable: given.durable }) };
  const store = memoryAccountStore();
  const lists = memoryListStore();
  let session: AccountSession;
  if (given.code === true) {
    session = { service: ORIGIN, account, provider: "github", access_token: fake.issueToken(account, { device: true }), refresh_token: `r-${Math.random()}`, expires_at: now + 60 * MINUTE, sign_in_id: `code-${Math.random()}`, signed_in_at: now };
    await store.set("session", session);
  } else {
    fake.signInAs("github", account);
    const start = await beginSignIn("github", { store, service: ORIGIN, redirectUri: WEB_REDIRECT, now: () => now });
    const returned = signInReturn(new URL((await fake.fetch(start)).headers.get("location") ?? "").hash);
    if (returned === null) throw new Error("no sign-in came back");
    session = await finishSignIn(returned, { store, fetch: fake.fetch, now: () => now });
  }
  if (given.register !== false && given.code !== true) {
    const key = await newKey();
    await store.set("signin_key", { account: session.account, sign_in_id: session.sign_in_id!, key, no: fake.registerSessionKey(session.access_token, key.public_spki, options.label) });
  }
  const sent: Sent[] = [];
  const wire = openWire();
  return { store, lists, session, sent, wire, list: wired(store, lists, sent, wire, options), keys: () => deviceListKeys(store) };
}

function reloaded(from: Device, genesis: GenesisMode = "first-device"): Device {
  const sent: Sent[] = [];
  const wire = openWire();
  return { ...from, sent, wire, list: wired(from.store, from.lists, sent, wire, { genesis, linked: 0, label: "Dana's phone" }) };
}

const held = (account = ACCOUNT): NonNullable<ReturnType<FakeAccountService["accountList"]>> => {
  const list = fake.accountList(account);
  if (list === null) throw new Error("the account has no list");
  return list;
};
const following = (view: AccountListView) => {
  if (view.status.at !== "following") throw new Error(`the device is ${view.status.at}`);
  return view.status;
};
const tamper = (rule: ListTamper): void => fake.tamperList(held().id, rule);

function newPc(): { endpoint: string; server_id: string } {
  const key = generateKeyPair().publicKey;
  return { endpoint: toHex(key), server_id: deriveServerId(key) };
}

async function epochKey(of: Device): Promise<EpochKey> {
  const keys = await of.keys();
  const { id, state } = held();
  const wrap = readWraps(await of.lists.get("wraps", ACCOUNT), id, keys.enc.key).wraps.get(state.epoch);
  const opened = await openWrap({ list: id, epoch: state.epoch, commitment: state.epochs[state.epoch]!.opens, wrap: wrap === undefined ? null : wrapFromText(wrap), member: keys.enc });
  if (!opened.open) throw new Error(`the device holds no key of epoch ${state.epoch}: ${opened.why}`);
  return opened.value;
}

async function signed(by: DeviceListKeys | { key: string; signs: CryptoKey }, kind: (place: { list: string; seq: number }) => ListKind | Promise<ListKind>, at = held()): Promise<string> {
  const place = { list: at.id, seq: at.head.seq + 1 };
  const body = kindBody({ issued_at: nowSec(), list: at.id, prev: at.head.hash, seq: place.seq, signer: by.key }, await kind(place));
  return entryToText(await signEntry(body, by.signs));
}

async function otherHistory(by: DeviceListKeys | { key: string; signs: CryptoKey }, first: () => ListKind, list = held()): Promise<string[]> {
  const texts: string[] = [];
  let head = { seq: 0, hash: list.id };
  for (let index = 0; index <= ATTEMPT_ENTRIES_MAX; index += 1) {
    const text = await signed(by, index === 0 ? first : () => ({ kind: "carried", endpoint: newPc().endpoint, sealed: null }), { ...list, head });
    texts.push(text);
    head = { seq: head.seq + 1, hash: entryHash(entryFromText(text).body) };
  }
  return texts;
}

async function post(from: Device, entries: readonly string[], wraps: readonly { epoch: number; member: string; wrap: string }[] = []): Promise<Response> {
  return fake.fetch(`${ORIGIN}/v2/lists/${held().id}/entries`, {
    method: "POST", headers: { authorization: `Bearer ${(await from.store.get("session"))!.access_token}`, "content-type": "application/json" },
    body: JSON.stringify({ entries, ...(wraps.length === 0 ? {} : { wraps }) }),
  });
}

async function addPc(from: Device, label: string): Promise<AskingPc> {
  const pc = await askingPc();
  const { id, state } = held();
  const card = await postPcKeys(fake.fetch, ORIGIN, (await from.store.get("session"))!.access_token, pc, id);
  const keys = await from.keys();
  const where = sealEpoch(state, nowSec());
  if (where === null) throw new Error("No name may be sealed where the list stands");
  const key = await epochKey(from);
  const sealed = { epoch: where.epoch, bytes: await sealFields({ place: { list: id, seq: state.footing.seq + 1 }, epoch: key, commitment: where.opens, fields: namesFields({ label, os: "linux" }) }) };
  const written = await signListEntry(state, { kind: "pc", key: pc.key, endpoint: pc.endpoint, enc: pc.enc, card, sealed }, { key: keys.key, privateKey: keys.signs }, nowSec());
  const wrap = await wrapEpochKey({ list: id, epoch: key, member: pc.enc });
  const placed = await post(from, [written.text], [{ epoch: key.epoch, member: pc.enc, wrap: wrapToText(wrap!) }]);
  expect([placed.status, placed.ok ? null : await placed.text()]).toEqual([200, null]);
  return pc;
}

async function removePc(from: Device, pc: AskingPc): Promise<void> {
  const keys = await from.keys();
  const written = await signListEntry(held().state, { kind: "remove", ends: pc.key }, { key: keys.key, privateKey: keys.signs }, nowSec());
  expect((await post(from, [written.text])).status).toBe(200);
}

async function strangers(kind: (key: string, place: { list: string; seq: number }) => ListKind): Promise<string> {
  const stranger = await deviceListKeys(memoryAccountStore());
  return signed(stranger, (place) => kind(stranger.key, place));
}

async function started(given: Parameters<typeof device>[0] = {}): Promise<{ phone: Device; view: AccountListView }> {
  const phone = await device(given);
  return { phone, view: await phone.list.sync() };
}

async function withPc(label = "Desk"): Promise<{ phone: Device; desk: AskingPc; view: AccountListView }> {
  const { phone } = await started();
  const desk = await addPc(phone, label);
  return { phone, desk, view: await phone.list.sync() };
}

const syncAfter = (from: Device, deltaMs = 30_000) => { now += deltaMs; return from.list.sync(); };

async function startStranger(account = "acct_stranger") {
  const stranger = await device({ account, genesis: "always" });
  fake.listAccounts = "*";
  await stranger.list.sync();
  return held(account);
}

const reloadDown = (from: Device) => { const a = reloaded(from); a.wire.down = true; return a; };
const dropGenesis = async (given: Parameters<typeof device>[0] = {}) => { const p = await device(given); p.wire.dropRequestOf = "POST /v2/lists"; const lost = await p.list.sync(); return { phone: p, lost }; };
const loseGenesis = async () => { const p = await device(); p.wire.loseAnswerOf = "POST /v2/lists"; const lost = await p.list.sync(); return { phone: p, lost }; };
const serveLog = (list: string, entries: readonly string[], head: { seq: number; hash: string }, extra: Record<string, unknown> = {}): Wire["answer"] => (req) => {
  const p = pathOf(req);
  if (p === "/v2/lists/mine") return Response.json({ list, head, ...extra });
  return p === `/v2/lists/${list}/log` ? Response.json({ list, after: null, entries, head, more: false, ...extra }) : null;
};

beforeEach(() => {
  now = 1_795_000_000_000;
  challenges = [];
  serviceOff = 0;
  fake = new FakeAccountService(() => now + serviceOff);
  fake.opensAll = true;
  fake.listAccounts = ACCOUNT;
});

describe("an account the service keeps no list for", () => {
  it("is as before: one question, no key made, and nothing kept but when it was answered", async () => {
    fake.listAccounts = "";
    const { phone, view } = await started();
    expect(view).toEqual(offView());
    expect(routesOf(phone)).toEqual(["GET /v2/lists/mine"]);
    expect(await phone.store.get("enc_key")).toBeUndefined();
    for (const record of ["copy", "wraps", "genesis", "shadow"] as const) expect(await phone.lists.get(record, ACCOUNT)).toBeUndefined();
    expect([await phone.lists.get("asked", ACCOUNT), fake.accountList(ACCOUNT)]).toEqual([{ v: 1, off_at: nowSec() }, null]);
  });

  it("counts the day from when the answer came, not from when it was asked", async () => {
    fake.listAccounts = "";
    const phone = await device();
    phone.wire.answer = () => { now += 20_000; return null; };
    await phone.list.sync();
    phone.wire.answer = null;
    expect(await phone.lists.get("asked", ACCOUNT)).toEqual({ v: 1, off_at: Math.ceil(now / 1000) });
    expect(phone.list.due(true)).toBe((Math.ceil(now / 1000) + OFF_SECONDS) * 1000);
    now += OFF_SECONDS * 1000 - 1000;
    const again = reloaded(phone);
    await again.list.sync();
    expect(again.sent).toEqual([]);
  });

  it("is asked again where the time it kept of that answer is ahead of the clock, and keeps no such answer of a sign-in that could not be refreshed", async () => {
    fake.listAccounts = "";
    const { phone } = await started();
    now -= 2 * 60 * MINUTE;
    const again = reloaded(phone);
    await again.list.sync();
    expect(asked(again, "GET /v2/lists/mine")).toBe(1);
    const stale = await device({ account: "acct_stale" });
    await stale.store.set("session", { ...(await stale.store.get("session"))!, expires_at: now - 1000 });
    stale.wire.answer = (req) => pathOf(req) === "/v1/token" ? jsonErr(404, "not_found") : null;
    const view = await stale.list.sync().catch(() => null);
    expect([await stale.lists.get("asked", "acct_stale"), view === null || view.reached === false]).toEqual([undefined, true]);
  });

  it("is asked once a day at most, however often the app starts and whichever page asks", async () => {
    fake.listAccounts = "";
    const { phone } = await started();
    expect([phone.list.due(true), phone.list.due(false)]).toEqual([now + OFF_SECONDS * 1000, null]);
    await phone.list.sync();
    for (const later of [60 * MINUTE, OFF_SECONDS * 1000 - 60 * MINUTE - 1000]) {
      now += later;
      const again = reloaded(phone);
      expect([await again.list.sync(), again.sent]).toEqual([offView(), []]);
    }
    expect(asked(phone, "GET /v2/lists/mine")).toBe(1);
    now += 1000;
    fake.listAccounts = ACCOUNT;
    const next = reloaded(phone, "never");
    expect([(await next.list.sync()).status, asked(next, "GET /v2/lists/mine")]).toEqual([{ at: "none", why: "switched_off" }, 1]);
  });

  it("is as before for a device that is not signed in: nothing is asked", async () => {
    const phone = await device();
    await phone.store.set("session", undefined);
    expect([await phone.list.sync(), phone.sent]).toEqual([offView(true, null), []]);
  });
});

describe("an account service that answers the list's questions as it does not for any other", () => {
  const answers = (status: number, code: string) => (path: (pathname: string) => boolean) => (req: Request) =>
    path(pathOf(req)) ? jsonErr(status, code) : null;

  it("signs nobody out and refreshes no token, whatever it answers to which list the account has", async () => {
    for (const [status, code] of [[401, "unauthorized"], [403, "forbidden"], [500, "internal"], [429, "rate_limited"]] as const) {
      const phone = await device();
      const before = (await phone.store.get("session"))!;
      phone.wire.answer = answers(status, code)((p) => p === "/v2/lists/mine");
      expect([await phone.list.sync(), await phone.store.get("session"), routesOf(phone), await phone.store.get("enc_key")])
        .toEqual([offView(false), before, ["GET /v2/lists/mine"], undefined]);
    }
  });

  it("signs nobody out where it refuses the challenge for the proof of a claim: a device that waits, with an old sign-in, asks by itself", async () => {
    await started();
    const tablet = await device({ label: "Dana's tablet" });
    now += 11 * MINUTE;
    const before = (await tablet.store.get("session"))!;
    tablet.wire.answer = answers(401, "unauthorized")((p) => p === "/v1/pcs/challenge");
    expect((await tablet.list.sync()).status).toMatchObject({ at: "not_in", why: "not_mine" });
    expect([asked(tablet, "POST /v1/pcs/challenge"), await tablet.store.get("session"), asked(tablet, "POST /v1/token")]).toEqual([1, before, 0]);
  });

  it("signs by its own clock and never by the floor it saved, and knows when the two are far apart, also where another page saved the floor", async () => {
    const { phone } = await started();
    const own = nowSec();
    expect([phone.list.writer()!.clock, phone.list.writer()!.issued_at, phone.list.writer()!.adrift]).toEqual([own, own, false]);
    await phone.lists.set("times", ACCOUNT, { v: 1, list: held().id, read_at: own + 3600, seen_at: own + 3600 });
    await phone.list.sync();
    const writer = phone.list.writer()!;
    expect([writer.clock, writer.issued_at, writer.adrift]).toEqual([own, own, true]);
  });

  it("signs nobody out where it refuses the log or the wraps of a list the device follows: the copy stands", async () => {
    const { phone, view } = await started();
    await addPc(phone, "Desk");
    const before = (await phone.store.get("session"))!;
    const list = held().id;
    for (const route of ["log", "wraps"]) {
      const again = reloaded(phone);
      if (route === "wraps") await phone.lists.set("wraps", ACCOUNT, undefined);
      again.wire.answer = answers(401, "unauthorized")((p) => p === `/v2/lists/${list}/${route}`);
      const shown = await syncAfter(again);
      expect([await phone.store.get("session"), asked(again, "POST /v1/token")]).toEqual([before, 0]);
      expect(following(shown)).toMatchObject({ list, standing: "in" });
      expect(shown.devices.map((r) => r.key)).toEqual(view.devices.map((r) => r.key));
    }
  });

  it("is asked again a day later once it says the account has no list to keep: 404 is the one answer that says so", async () => {
    const phone = await device();
    phone.wire.answer = answers(404, "not_found")((p) => p.startsWith("/v2/"));
    expect([await phone.list.sync(), phone.list.due(true)]).toEqual([offView(), now + OFF_SECONDS * 1000]);
  });

  it("is asked less and less often while it does not answer: 5 minutes, 15, an hour, then every 6 hours", async () => {
    const phone = await device();
    phone.wire.answer = answers(500, "internal")((p) => p.startsWith("/v2/"));
    const waits: number[] = [];
    for (let round = 0; round < 6; round += 1) {
      expect((await phone.list.sync()).reached).toBe(false);
      waits.push((phone.list.due(true)! - now) / 1000);
      now = phone.list.due(true)!;
    }
    expect([waits, await phone.lists.get("asked", ACCOUNT)]).toEqual([[300, 900, 3600, 21600, 21600, 21600], undefined]);
    phone.wire.answer = null;
    expect(await phone.list.sync()).toMatchObject({ status: { at: "none", why: "not_new" }, reached: true });
    expect(phone.list.due(true)).toBe(now + NO_LIST_SECONDS * 1000);
  });

  it("waits longer too where it follows a list and the account service stops answering for it", async () => {
    const { phone } = await started();
    fake.listAccounts = "";
    const waits: number[] = [];
    for (let round = 0; round < 3; round += 1) {
      now = phone.list.due(true)!;
      const view = await phone.list.sync();
      expect([view.reached, following(view).standing]).toEqual([false, "in"]);
      waits.push((phone.list.due(true)! - now) / 1000);
    }
    expect([waits, await phone.lists.get("asked", ACCOUNT)]).toEqual([[300, 900, 3600], undefined]);
  });
});

describe("the first device of an account with nobody in it", () => {
  it("starts the list itself: entry 0 is its own, and every member and the account service take it", async () => {
    const { phone, view } = await started();
    const keys = await phone.keys();
    const list = held();
    expect(following(view)).toEqual({ at: "following", list: list.id, standing: "in", head: 0, read_at: nowSec(), trouble: null });
    expect([view.devices, view.pcs]).toEqual([[{ key: keys.key, self: true, power: "full", role: "drive", until: null, carried: false, name: { label: "Dana's phone", os: "ios" } }], []]);
    expect(list.entries).toHaveLength(1);
    const replayed = await replayList(list.entries, LIST_LEVEL, { saved: null, given: list.id });
    expect(listView(replayed.member!.state).devices.map((r) => [r.key, r.power, r.enc])).toEqual([[keys.key, "full", keys.enc.key]]);
    expect([readBody(entryFromText(list.entries[0]!).body).signer, listView(list.state).devices.map((r) => r.key), asked(phone, "POST /v2/lists")]).toEqual([keys.key, [keys.key], 1]);
  });

  it("sends the account service nothing that names the device or opens its name", async () => {
    const { phone } = await started({ label: "Kitchen tablet" });
    expect(JSON.stringify(phone.sent)).not.toContain("Kitchen");
    expect(atob(held().entries[0]!.split(".")[0]!.replace(/-/g, "+").replace(/_/g, "/"))).not.toContain("Kitchen");
    const genesis = phone.sent.find((e) => e.method === "POST" && e.path === "/v2/lists")!.body!;
    expect([Object.keys(genesis).sort(), genesis.wraps]).toEqual([["entry", "wraps"], [{ epoch: 0, member: (await phone.keys()).enc.key, wrap: expect.any(String) }]]);
  });

  it("starts none while the account has a PC, another device, or a sign-in that is not an app's own", async () => {
    const pc = newPc();
    const none = async (from: Device, why: Extract<AccountListView["status"], { at: "none" }>["why"]) => {
      expect([(await from.list.sync()).status, asked(from, "POST /v2/lists"), fake.accountList(ACCOUNT)]).toEqual([{ at: "none", why }, 0, null]);
    };
    await none(await device({ register: false }), "not_first_device");
    await none(await device({ linked: 1 }), "has_pcs");
    await none(await device(), "not_first_device");
    await none(await device({ genesis: "never" }), "switched_off");
    await none(await device({ code: true, genesis: "always" }), "not_own_sign_in");
    const old = await device({ account: "acct_in_use" });
    fake.listAccounts = "*";
    now += 10 * MINUTE;
    expect([(await old.list.sync()).status, asked(old, "POST /v2/lists"), fake.accountList("acct_in_use")]).toEqual([{ at: "none", why: "not_new" }, 0, null]);
    const registered = await device({ register: false });
    await registered.store.set("signin_key", { account: ACCOUNT, sign_in_id: registered.session.sign_in_id!, key: await newKey(), no: 1 });
    expect((await fake.fetch(`${ORIGIN}/v1/pcs/${pc.server_id}`, {
      method: "PUT", headers: { authorization: `Bearer ${fake.issueToken(ACCOUNT, { device: true })}`, "content-type": "application/json" },
      body: JSON.stringify({ label: "Desk", public_key: pc.endpoint, relay: "wss://relay.ovis.sh" }),
    })).ok).toBe(true);
    await none(registered, "has_pcs");
  });

  it("starts none where what the page stores may be cleared at any time: another device starts it", async () => {
    const tab = await device({ durable: false });
    expect([(await tab.list.sync()).status, asked(tab, "POST /v2/lists"), await tab.lists.get("genesis", ACCOUNT), fake.accountList(ACCOUNT)])
      .toEqual([{ at: "none", why: "storage" }, 0, undefined, null]);
    const forced = await device({ account: "acct_forced", durable: false, genesis: "always" });
    fake.listAccounts = "*";
    expect(following(await forced.list.sync()).standing).toBe("in");
  });

  it("starts none for a sign-in whose registered key is another sign-in's or another account's, or whose time is ahead of the clock", async () => {
    fake.listAccounts = "*";
    const other = await device({ account: "acct_gate_a" });
    await other.store.set("signin_key", { ...(await other.store.get("signin_key"))!, sign_in_id: "an-earlier-sign-in" });
    expect((await other.list.sync()).status).toEqual({ at: "none", why: "not_first_device" });
    const another = await device({ account: "acct_gate_b" });
    await another.store.set("signin_key", { ...(await another.store.get("signin_key"))!, account: "acct_someone_else" });
    expect((await another.list.sync()).status).toEqual({ at: "none", why: "not_first_device" });
    const ahead = await device({ account: "acct_gate_c" });
    await ahead.store.set("session", { ...(await ahead.store.get("session"))!, signed_in_at: now + 60 * MINUTE });
    expect((await ahead.list.sync()).status).toEqual({ at: "none", why: "not_new" });
  });

  it("starts one all the same where the developer's switch says so", async () => {
    await device();
    const { phone: second, view } = await started({ genesis: "always", linked: 2 });
    expect([following(view).standing, listView(held().state).devices.map((r) => r.key)]).toEqual(["in", [(await second.keys()).key]]);
  });

  it("sends no key proof from a sign-in that is new", async () => {
    const { phone } = await started();
    expect([asked(phone, "POST /v1/pcs/challenge"), "key_proof" in phone.sent.find((e) => e.path === "/v2/lists")!.body!]).toEqual([0, false]);
  });

  it("proves an old sign-in with its registered key over the list id, where the developer's switch starts a list", async () => {
    const phone = await device({ genesis: "always" });
    now += 11 * MINUTE;
    expect(following(await phone.list.sync()).standing).toBe("in");
    const proof = phone.sent.find((e) => e.method === "POST" && e.path === "/v2/lists")!.body!.key_proof as { challenge_id: string; signature: string };
    const issued = challenges.find((e) => e.challenge_id === proof.challenge_id)!;
    const key = await crypto.subtle.importKey("spki", new Uint8Array(fromBase64Url((await phone.store.get("signin_key"))!.key.public_spki)), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const bytes = pcAddSigningBytes("list-genesis", ACCOUNT, held().id, "", proof.challenge_id, issued.challenge);
    expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, new Uint8Array(fromBase64Url(proof.signature)), bytes)).toBe(true);
  });

  it("dates entry 0 by its own clock, whatever the account service says the time is, and says so where the service refuses that time", async () => {
    fake.listAccounts = "*";
    const here = nowSec();
    const run = async (off: number, account: string) => { serviceOff = off; return started({ account }); };
    for (const [off, account] of [[0, "acct_on_time"], [60 * MINUTE, "acct_behind"]] as const) {
      expect(following((await run(off, account)).view).standing).toBe("in");
      expect(readBody(entryFromText(held(account).entries[0]!).body).issued_at).toBe(here);
    }
    const { phone: from, view } = await run(-24 * 60 * MINUTE, "acct_ahead");
    expect([view.status, fake.accountList("acct_ahead"), readBody(entryFromText(genesisEntryOf(from)).body).issued_at]).toEqual([{ at: "none", why: "clock" }, null, here]);
  });

  it("signs another genesis after the account service refused the first as an entry, which it then never placed", async () => {
    const phone = await device();
    phone.wire.answer = (req) => req.method === "POST" && pathOf(req) === "/v2/lists"
      ? jsonErr(400, "entry_refused", { index: 0, outcome: "service", reason: "entry_invalid" }, { now: 1 }) : null;
    expect([(await phone.list.sync()).status, await phone.lists.get("genesis", ACCOUNT), fake.accountList(ACCOUNT)]).toEqual([{ at: "none", why: "refused" }, undefined, null]);
    const first = genesisEntryOf(phone);
    expect(await phone.lists.get("dropped", ACCOUNT)).toEqual({ v: 1, lists: [entryHash(entryFromText(first).body)] });
    phone.wire.answer = null;
    expect(following(await syncAfter(phone, NO_LIST_SECONDS * 1000)).standing).toBe("in");
    expect([held().entries.length, held().entries[0] !== first]).toEqual([1, true]);
  });

  it("keeps its entry 0 and counts the round as not reached where the account service is busy or fails, and makes the proof again where its challenge ran out", async () => {
    const phone = await device();
    const answers = [new Response("busy", { status: 429 }), new Response("down", { status: 503 })];
    phone.wire.answer = (req) => req.method === "POST" && pathOf(req) === "/v2/lists" ? answers.shift() ?? null : null;
    for (let tries = 0; tries < 2; tries += 1) {
      const view = await phone.list.sync();
      expect([view.reached, await phone.lists.get("dropped", ACCOUNT)]).toEqual([false, undefined]);
      expect(await phone.lists.get("genesis", ACCOUNT)).toBeDefined();
      now += 6 * 3600_000;
    }
    let spent = false;
    phone.wire.answer = (req) => !spent && req.method === "POST" && pathOf(req) === "/v2/lists" ? (spent = true, jsonErr(400, "challenge_invalid")) : null;
    const before = challenges.length;
    expect([following(await phone.list.sync()).standing, challenges.length - before, held().entries.length]).toEqual(["in", 2, 1]);
  });

  it("sends no entry 0 that was kept under a key the device no longer has", async () => {
    fake.listAccounts = "*";
    for (const field of ["key", "enc"] as const) {
      const account = `acct_kept_${field}`;
      const phone = await device({ account });
      phone.wire.dropRequestOf = "POST /v2/lists";
      await phone.list.sync();
      const kept = await phone.lists.get("genesis", account) as { entry: string } & Record<string, unknown>;
      await phone.lists.set("genesis", account, { ...kept, [field]: `${kept[field] as string}x` });
      expect([following(await phone.list.sync()).standing, held(account).entries[0] !== kept.entry]).toEqual(["in", true]);
    }
  });

  it("is told so, and starts nothing, when its sign-in is old and has no key to prove", async () => {
    const phone = await device({ register: false, genesis: "always" });
    now += 11 * MINUTE;
    expect([(await phone.list.sync()).status, fake.accountList(ACCOUNT)]).toEqual([{ at: "none", why: "session_not_fresh" }, null]);
  });
});

describe("two that start a list at once", () => {
  it("make one list: the other device follows none of it, and never sends a second", async () => {
    const [first, second] = [await device(), await device({ genesis: "always" })];
    const [a, b] = await Promise.all([first.list.sync(), second.list.sync()]);
    const list = held();
    const [won, lost, loser] = a.status.at === "following" ? [a, b, second] : [b, a, first];
    expect(following(won)).toMatchObject({ list: list.id, standing: "in", trouble: null });
    expect(lost).toEqual({ account: ACCOUNT, status: { at: "not_in", list: list.id, why: "not_mine", claim: "claimed" }, reached: true, devices: [], pcs: [] });
    expect([list.entries.length, await loser.lists.get("copy", ACCOUNT)]).toEqual([1, undefined]);
    const before = loser.sent.length;
    expect((await syncAfter(loser, NO_LIST_SECONDS * 1000)).status).toEqual({ at: "not_in", list: list.id, why: "not_mine", claim: "claimed" });
    expect([routesOf(loser, before), asked(loser, "POST /v2/lists"), asked(loser, `GET /v2/lists/${list.id}/log`), held().id])
      .toEqual([["GET /v2/lists/mine", `POST /v2/lists/${list.id}/claims`], 1, 1, list.id]);
  });

  it("make one list when they are two pages of one device with no lock between them", async () => {
    const page = await device();
    const [a, b] = await Promise.all([page.list.sync(), reloaded(page).list.sync()]);
    const list = held();
    expect([list.entries.length, following(a).list, following(b).list, following(a).standing, following(b).standing]).toEqual([1, list.id, list.id, "in", "in"]);
    expect([a.devices[0]!.name, b.devices[0]!.name]).toEqual([{ label: "Dana's phone", os: "ios" }, { label: "Dana's phone", os: "ios" }]);
  });

  it("signs no second genesis after a lost answer: the list the account service took is found to be its own", async () => {
    const { phone, lost } = await loseGenesis();
    expect([lost.status, lost.reached]).toEqual([{ at: "off" }, false]);
    const list = held();
    const view = await reloaded(phone).list.sync();
    expect(following(view)).toMatchObject({ list: list.id, standing: "in" });
    expect([view.devices[0]!.name, held().entries, await phone.lists.get("genesis", ACCOUNT)]).toEqual([{ label: "Dana's phone", os: "ios" }, list.entries, undefined]);
  });

  it("sends the same genesis again after a request that never arrived, from a page that remembers nothing", async () => {
    const { phone, lost } = await dropGenesis();
    expect([lost.reached, fake.accountList(ACCOUNT)]).toEqual([false, null]);
    const kept = await phone.lists.get("genesis", ACCOUNT) as { list: string; entry: string };
    const again = reloaded(phone);
    expect([following(await again.list.sync()).standing, held().id, held().entries, genesisEntryOf(again)]).toEqual(["in", kept.list, [kept.entry], kept.entry]);
  });

  it("sends the genesis it signed again when its next round comes, though the sign-in is no longer new by then", async () => {
    const { phone, lost } = await dropGenesis();
    expect(lost.reached).toBe(false);
    const kept = await phone.lists.get("genesis", ACCOUNT) as { list: string; entry: string };
    now += 10 * MINUTE;
    expect(phone.list.due(true)!).toBeLessThanOrEqual(now);
    expect([following(await phone.list.sync()).standing, held().id, held().entries]).toEqual(["in", kept.list, [kept.entry]]);
    fake.listAccounts = "*";
    expect((await syncAfter(await device({ account: "acct_late" }), 10 * MINUTE)).status).toEqual({ at: "none", why: "not_new" });
  });

  it("forgets the genesis it signed once the account has another list", async () => {
    const first = await device();
    const { phone: second } = await dropGenesis({ genesis: "always" });
    expect(await second.lists.get("genesis", ACCOUNT)).toBeDefined();
    await first.list.sync();
    expect([(await second.list.sync()).status, await second.lists.get("genesis", ACCOUNT)])
      .toEqual([{ at: "not_in", list: held().id, why: "not_mine", claim: "claimed" }, undefined]);
  });
});

describe("a device that gave up the entry 0 it signed", () => {
  it("never follows the list of that entry, whoever names it later and after a reload too", async () => {
    const [first, second] = [await device(), await device({ genesis: "always" })];
    const [a] = await Promise.all([first.list.sync(), second.list.sync()]);
    const loser = a.status.at === "following" ? second : first;
    const real = held().id;
    expect((await loser.list.sync()).status).toMatchObject({ at: "not_in", list: real, why: "not_mine" });
    const mine = genesisEntryOf(loser);
    const id = entryHash(entryFromText(mine).body);
    expect([id !== real, await loser.lists.get("genesis", ACCOUNT), await loser.lists.get("dropped", ACCOUNT)]).toEqual([true, undefined, { v: 1, lists: [id] }]);
    const page = reloaded(loser, "always");
    page.wire.answer = serveLog(id, [mine], { seq: 0, hash: id }, { now: nowSec() });
    expect((await page.list.sync()).status).toMatchObject({ at: "not_in", list: id, why: "not_mine" });
    expect([await loser.lists.get("copy", ACCOUNT), asked(page, `GET /v2/lists/${id}/log`)]).toEqual([undefined, 0]);
    page.wire.answer = null;
    expect((await syncAfter(page, NO_LIST_SECONDS * 1000)).status).toMatchObject({ at: "not_in", list: real, why: "not_mine" });
  });
});

describe("catching up", () => {
  it("takes what the log shows after its own head: a PC that came in, by its relay key and its sealed name, and one that went", async () => {
    const { phone } = await started();
    const [desk, laptop] = [await addPc(phone, "Desk in the study"), await addPc(phone, "Laptop")];
    const view = await syncAfter(phone);
    expect(following(view)).toMatchObject({ head: 2, standing: "in", trouble: null, read_at: nowSec() });
    const by = (await phone.keys()).key;
    expect(view.pcs).toEqual([
      { endpoint: desk.endpoint, server_id: desk.server_id, how: "added", allows: true, name: { label: "Desk in the study", os: "linux" }, seq: 1, by, new_at: null },
      { endpoint: laptop.endpoint, server_id: laptop.server_id, how: "added", allows: true, name: { label: "Laptop", os: "linux" }, seq: 2, by, new_at: null },
    ]);
    expect([phone.list.holdsPc(desk.endpoint), phone.list.holdsPc(newPc().endpoint)]).toEqual([true, false]);
    expect([phone.list.pcOfKey(desk.key), phone.list.pcOfKey(laptop.key), phone.list.pcOfKey(by)]).toEqual([desk.endpoint, laptop.endpoint, null]);
    await removePc(phone, desk);
    const after = await phone.list.sync();
    expect([after.pcs.map((pc) => pc.endpoint), phone.list.holdsPc(desk.endpoint), phone.list.pcOfKey(desk.key), deriveServerId(hexToBytes(laptop.endpoint))])
      .toEqual([[laptop.endpoint], false, null, after.pcs[0]!.server_id]);
  });

  it("asks for the log only when the head it is told is not its own", async () => {
    const { phone } = await started();
    const before = phone.sent.length;
    await syncAfter(phone);
    expect(routesOf(phone, before)).toEqual(["GET /v2/lists/mine"]);
    await addPc(phone, "Desk");
    const then = phone.sent.length;
    await phone.list.sync();
    expect(routesOf(phone, then)).toEqual(["GET /v2/lists/mine", `GET /v2/lists/${held().id}/log?after=0`]);
  });

  it("comes to the same list however the account service cuts its pages", async () => {
    const { phone } = await started();
    for (const label of ["One", "Two", "Three", "Four", "Five"]) await addPc(phone, label);
    const whole = await reloaded(phone).list.sync();
    const fresh = reloaded({ ...phone, lists: memoryListStore() });
    tamper({ pages: [0, 1, 3] });
    const paged = await fresh.list.sync();
    expect(paged.pcs).toEqual(whole.pcs);
    expect(following(paged)).toMatchObject({ head: 5, trouble: null });
    expect(asked(fresh, `GET /v2/lists/${held().id}/log`)).toBeGreaterThan(2);
  });

  it("is due every 30 seconds in front, not at all behind, and every five minutes while it follows nothing", async () => {
    const { phone } = await started();
    expect([phone.list.due(true), phone.list.due(false)]).toEqual([now + 30_000, null]);
    now += 31_000;
    expect(phone.list.due(true)).toBe(now);
    const { phone: waiting } = await started();
    expect([waiting.list.due(true), waiting.list.due(false)]).toEqual([now + NO_LIST_SECONDS * 1000, null]);
  });

  it("asks again in five minutes where the account service did not answer, and in a day where it keeps no list for the account", async () => {
    const phone = await device();
    phone.wire.down = true;
    expect([await phone.list.sync(), phone.list.due(true), phone.list.due(false)]).toEqual([offView(false), now + NO_LIST_SECONDS * 1000, null]);
    phone.wire.down = false;
    fake.listAccounts = "";
    expect([(await phone.list.sync()).reached, phone.list.due(true), phone.list.due(false)]).toEqual([true, now + OFF_SECONDS * 1000, null]);
  });

  it("runs one more round for whoever asks while one is under way: the sign-in may have changed under it", async () => {
    const phone = await device();
    const signedIn = (await phone.store.get("session"))!;
    await phone.store.set("session", undefined);
    const first = phone.list.sync();
    await phone.store.set("session", signedIn);
    const [second, third] = [phone.list.sync(), phone.list.sync()];
    expect([(await first).account, following(await second).standing, await third, asked(phone, "GET /v2/lists/mine")]).toEqual([null, "in", await second, 2]);
  });

  it("writes its copy only when the list moved, and keeps when it last read it in full, and the floor of its clock, in a small record beside it", async () => {
    const phone = await device();
    let writes = 0;
    const swap = phone.lists.swap.bind(phone.lists);
    phone.lists.swap = async (record, account, expected, value) => { const ok = await swap(record, account, expected, value); if (record === "copy" && ok) writes += 1; return ok; };
    await phone.list.sync();
    expect(writes).toBe(1);
    const copy = await phone.lists.get("copy", ACCOUNT);
    for (let round = 0; round < 3; round += 1) await syncAfter(phone);
    expect([writes, await phone.lists.get("copy", ACCOUNT), await phone.lists.get("times", ACCOUNT)])
      .toEqual([1, copy, { v: 1, list: held().id, read_at: nowSec(), seen_at: nowSec() }]);
    const read = nowSec();
    phone.wire.down = true;
    await syncAfter(phone);
    expect([writes, (await phone.lists.get("times", ACCOUNT) as { read_at: number }).read_at]).toEqual([1, read]);
    const again = reloaded(phone);
    again.wire.down = true;
    expect(following(await again.list.sync()).read_at).toBe(read);
    phone.wire.down = false;
    await addPc(phone, "Desk");
    await syncAfter(phone, 5 * MINUTE);
    expect(writes).toBe(2);
    await phone.lists.set("times", ACCOUNT, { v: 1, list: "ef".repeat(32), read_at: 9_999_999_999, seen_at: 9_999_999_999 });
    const other = reloaded(phone);
    other.wire.down = true;
    expect(following(await other.list.sync()).read_at).toBe(nowSec());
  });

  it("tells who listens of each view that differs, and of none that does not", async () => {
    const phone = await device();
    const heard: AccountListView[] = [];
    const stop = phone.list.subscribe((view) => heard.push(view));
    await phone.list.sync();
    await syncAfter(phone);
    expect([heard.map((v) => v.status.at), heard.map((v) => following(v).read_at)]).toEqual([["following", "following"], [Math.floor((now - 30_000) / 1000), nowSec()]]);
    stop();
    await addPc(phone, "Desk");
    await phone.list.sync();
    expect(heard).toHaveLength(2);
  });
});

describe("after a reload", () => {
  it("holds the same list from what it saved, names and all, with the account service away", async () => {
    const { phone, view: before } = await withPc();
    const again = reloadDown(phone);
    expect([await again.list.sync(), again.sent]).toEqual([{ ...before, reached: false }, []]);
    again.wire.down = false;
    await addPc(phone, "Laptop");
    expect([(await again.list.sync()).pcs.map((pc) => pc.name?.label), (await again.keys()).enc.key]).toEqual([["Desk", "Laptop"], (await phone.keys()).enc.key]);
  });

  it("keeps a list that the account service no longer answers for: off the switch is the service being away", async () => {
    const { phone, view: before } = await withPc();
    fake.listAccounts = "";
    const view = await reloaded(phone).list.sync();
    expect([view.pcs, view.devices, view.reached, following(view).trouble]).toEqual([before.pcs, before.devices, false, null]);
  });

  it("reports a save that does not read, and puts nothing in its place", async () => {
    const { phone } = await started();
    const saved = await phone.lists.get("copy", ACCOUNT) as string;
    const damaged = saved.replace(/"read_at":\d+|"read_at":null/, '"read_at":7');
    await phone.lists.set("copy", ACCOUNT, damaged);
    const again = reloaded(phone);
    expect([await again.list.sync(), await phone.lists.get("copy", ACCOUNT), asked(again, "POST /v2/lists"), again.list.due(true)])
      .toEqual([{ account: ACCOUNT, status: { at: "damaged", why: "sum" }, reached: true, devices: [], pcs: [] }, damaged, 0, null]);
    await phone.lists.set("copy", ACCOUNT, { not: "a save" });
    expect((await reloaded(phone).list.sync()).status).toEqual({ at: "damaged", why: "form" });
    const later = saved.replace(/"v":1\}$/, '"v":2}');
    expect(later).not.toBe(saved);
    await phone.lists.set("copy", ACCOUNT, later);
    const older = reloaded(phone);
    expect([(await older.list.sync()).status, await phone.lists.get("copy", ACCOUNT), older.list.due(true), asked(older, "POST /v2/lists")])
      .toEqual([{ at: "newer_save" }, later, null, 0]);
    await again.list.forget(ACCOUNT);
    expect([await phone.lists.get("copy", ACCOUNT), following(await again.list.sync()).standing]).toEqual([undefined, "in"]);
  });

  it("takes a save whose state another build wrote: the entries are the truth, and the save is written again as this build writes it", async () => {
    const { phone, view: before } = await withPc();
    const saved = await phone.lists.get("copy", ACCOUNT) as string;
    const canonical = (value: unknown): string => Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
      : typeof value === "object" && value !== null ? `{${Object.keys(value).sort().map((n) => `${JSON.stringify(n)}:${canonical((value as Record<string, unknown>)[n])}`).join(",")}}`
      : JSON.stringify(value);
    const { sum: _sum, ...body } = JSON.parse(saved) as { sum: string; state: { pcs: Record<string, unknown> } };
    const other = { ...body, state: { ...body.state, pcs: {}, pc_keys: {} } };
    const changed = canonical({ ...other, sum: toHex(sha256(utf8ToBytes(LIST_SAVE_PREFIX + canonical(other)))) });
    expect(changed).not.toBe(saved);
    await phone.lists.set("copy", ACCOUNT, changed);
    const again = reloaded(phone);
    again.wire.down = true;
    expect([await again.list.sync(), await phone.lists.get("copy", ACCOUNT)]).toEqual([{ ...before, reached: false }, saved]);
  });

  it("drops what it saved under an account key it no longer has: with a new key it is another device, in no list", async () => {
    const { phone } = await started();
    const session = (await phone.store.get("session"))!;
    await phone.store.clear((kept) => kept.account === session.account);
    const again = reloaded(phone);
    expect([(await again.list.sync()).status, await phone.lists.get("copy", ACCOUNT), asked(again, "POST /v2/lists")])
      .toEqual([{ at: "not_in", list: held().id, why: "not_mine", claim: "claimed" }, undefined, 0]);
  });
});

describe("a device whose account key was made anew under a page that stays open", () => {
  it("drops the copy it holds, as a page loaded again does: no view under the key it no longer has", async () => {
    const { phone, view } = await withPc();
    expect(view.pcs.length).toBe(1);
    const session = (await phone.store.get("session"))!;
    await phone.store.clear((kept) => kept.account === session.account);
    expect(await syncAfter(phone)).toMatchObject({ status: { at: "not_in", list: held().id, why: "not_mine" }, devices: [], pcs: [] });
    expect(await phone.lists.get("copy", ACCOUNT)).toBeUndefined();
  });
});

describe("a device that is far behind", () => {
  it("keeps every page it took when a later one does not come, and goes on from there at its next round", async () => {
    const { phone } = await started();
    for (const label of ["One", "Two", "Three", "Four", "Five"]) await addPc(phone, label);
    tamper({ pages: [1, 2, 3, 4] });
    let logs = 0;
    phone.wire.answer = (req) => { if (pathOf(req).endsWith("/log") && ++logs % 3 === 0) throw new DOMException("timed out", "TimeoutError"); return null; };
    const heads: number[] = [];
    for (let round = 0; round < 3 && heads.at(-1) !== 5; round += 1) {
      const view = await syncAfter(phone);
      const saved = JSON.parse(await phone.lists.get("copy", ACCOUNT) as string) as { entries: string[] };
      expect(following(view).head).toBe(saved.entries.length - 1);
      heads.push(following(view).head);
      if (following(view).head < 5) expect(phone.list.due(true)).toBe(now);
    }
    expect([heads, phone.list.view().pcs.map((pc) => pc.name?.label)]).toEqual([[2, 4, 5], ["One", "Two", "Three", "Four", "Five"]]);
  });

  it("counts a round whose first page did not come as one that did not reach the account service", async () => {
    const { phone } = await started();
    await addPc(phone, "Desk");
    phone.wire.answer = (req) => { if (pathOf(req).endsWith("/log")) throw new DOMException("timed out", "TimeoutError"); return null; };
    const view = await syncAfter(phone);
    expect([view.reached, following(view).head, phone.list.due(true)]).toEqual([false, 0, (nowSec() + UNREACHED_SECONDS[0]!) * 1000]);
  });

  it("goes by the copy it saved where the account service's answer does not read, on a page loaded again too", async () => {
    const { phone, view: before } = await withPc();
    const again = reloaded(phone);
    again.wire.answer = () => new Response('{"list":"', { status: 200, headers: { "content-type": "application/json" } });
    const view = await syncAfter(again);
    expect([view.reached, view.status.at, view.pcs, again.list.due(true)]).toEqual([false, "following", before.pcs, (nowSec() + UNREACHED_SECONDS[0]!) * 1000]);
  });

  it("counts a request that timed out as a round that did not reach the account service, and throws nothing", async () => {
    const { phone } = await started();
    phone.wire.answer = () => { throw new DOMException("timed out", "TimeoutError"); };
    const view = await syncAfter(phone);
    expect([view.reached, following(view).standing]).toEqual([false, "in"]);
  });
});

describe("two pages of a browser with no Web Locks", () => {
  it("never save one copy over a newer one: the second page reads what the first saved, the alarm with it", async () => {
    const { phone } = await withPc();
    const fork = await otherHistory(await phone.keys(), () => ({ kind: "carried", endpoint: newPc().endpoint, sealed: null }), held());
    const [a, b] = [reloaded(phone), reloaded(phone)];
    const [gate, waiting] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    b.wire.answer = ((req: Request) => pathOf(req) === "/v2/lists/mine"
      ? (waiting.resolve(), gate.promise.then(() => { b.wire.answer = null; return fake.fetch(req); })) : null) as unknown as Wire["answer"];
    const later = syncAfter(b);
    await waiting.promise;
    tamper({ fork });
    expect(following(await a.list.sync()).trouble).toBe("fork");
    fake.untamperList(held().id);
    await addPc(phone, "Laptop");
    gate.resolve();
    expect(following(await later).trouble).toBe("fork");
    expect(JSON.parse(await phone.lists.get("copy", ACCOUNT) as string).alarm).not.toBeNull();
    const c = reloaded(phone);
    c.wire.down = true;
    expect(following(await c.list.sync()).trouble).toBe("fork");
  });
});

describe("a leave or a deletion of the account", () => {
  it("ends the round under way instead of waiting for it, and that round writes and shows nothing after", async () => {
    const { phone } = await started();
    await addPc(phone, "Desk");
    const hung = Promise.withResolvers<void>();
    phone.wire.answer = ((req: Request) => pathOf(req).endsWith("/log")
      ? new Promise<Response>((_, reject) => { hung.resolve(); req.signal.addEventListener("abort", () => reject(req.signal.reason as Error)); }) : null) as unknown as Wire["answer"];
    const round = syncAfter(phone);
    await hung.promise;
    await Promise.race([phone.list.forget(ACCOUNT), new Promise((_, reject) => setTimeout(() => reject(new Error("the forget waited for the round")), 2_000))]);
    await round;
    for (const record of LIST_RECORDS) expect(await phone.lists.get(record, ACCOUNT)).toBeUndefined();
    expect(phone.list.view()).toEqual(offView(true, null));
  });
});

describe("a sign-in that changes under a round", () => {
  it("publishes nothing of the account the round began with", async () => {
    const { phone } = await started();
    await addPc(phone, "Desk");
    const told: AccountListView[] = [];
    phone.list.subscribe((view) => told.push(view));
    const other = { ...(await phone.store.get("session"))!, account: "acct_other", sign_in_id: "another-sign-in", refresh_token: "another-refresh-token" };
    phone.wire.answer = (req) => { if (pathOf(req).endsWith("/log")) void phone.store.set("session", other); return null; };
    const logs = asked(phone, `GET /v2/lists/${held().id}/log`);
    const view = await syncAfter(phone);
    expect([asked(phone, `GET /v2/lists/${held().id}/log`), view, told.filter((e) => e.account === ACCOUNT)]).toEqual([logs + 1, offView(true, null), []]);
  });
});

describe("an account service that lies", () => {
  const members = (view: AccountListView) => ({ devices: view.devices, pcs: view.pcs });

  it("gets no key in by writing entries of its own: a device, a PC, a removal", async () => {
    const { phone, view, desk } = await withPc();
    const pc = newPc();
    for (const lie of [
      await strangers((key) => ({ kind: "carried", key, role: "drive", sealed: null })),
      await strangers(() => ({ kind: "carried", endpoint: pc.endpoint, sealed: null })),
      await strangers(() => ({ kind: "remove", endpoint: desk.endpoint })),
    ]) {
      tamper({ inject: [lie] });
      const shown = await syncAfter(phone);
      expect([members(shown), phone.list.holdsPc(pc.endpoint)]).toEqual([members(view), false]);
      expect(following(shown)).toMatchObject({ standing: "in", trouble: "unsigned" });
      fake.untamperList(held().id);
    }
    const laptop = await addPc(phone, "Laptop");
    const honest = await syncAfter(phone);
    expect(honest.pcs.map((r) => r.endpoint)).toEqual([desk.endpoint, laptop.endpoint]);
    expect(following(honest)).toMatchObject({ head: 2, trouble: null });
  });

  it("hides a removal by withholding the tail, and takes nobody out or in by it", async () => {
    const { phone, view, desk } = await withPc();
    tamper({ withholdAfter: 1 });
    await removePc(phone, desk);
    const shown = await syncAfter(phone);
    expect(members(shown)).toEqual(members(view));
    expect(following(shown)).toMatchObject({ head: 1, trouble: null });
    fake.untamperList(held().id);
    expect((await syncAfter(phone)).pcs).toEqual([]);
  });

  it("changes nothing by naming an old head, and the device does not count it as a full read", async () => {
    const { phone, view } = await withPc();
    tamper({ head: { seq: 0, hash: held().id } });
    const shown = await syncAfter(phone);
    expect(members(shown)).toEqual(members(view));
    expect(following(shown)).toMatchObject({ head: 1, read_at: following(view).read_at, trouble: null });
  });

  it("is caught showing another history that a member signed: nobody of it comes in, and the alarm stays until a person resets it", async () => {
    const { phone, view, desk } = await withPc();
    const other = newPc();
    const fork = await otherHistory(await phone.keys(), () => ({ kind: "carried", endpoint: other.endpoint, sealed: null }), held());
    const onward = await addPc(phone, "Laptop");
    tamper({ fork });
    const shown = await syncAfter(phone);
    expect([members(shown), phone.list.holdsPc(other.endpoint)]).toEqual([members(view), false]);
    expect(following(shown)).toMatchObject({ head: 1, standing: "in", trouble: "fork" });
    expect(following(await reloaded(phone).list.sync()).trouble).toBe("fork");
    fake.untamperList(held().id);
    const honest = await syncAfter(phone);
    expect(following(honest)).toMatchObject({ head: 2, trouble: "fork" });
    expect(honest.pcs.map((r) => r.endpoint)).toEqual([desk.endpoint]);
    await removePc(phone, desk);
    expect((await syncAfter(phone)).pcs).toEqual([]);
    await phone.list.forget(ACCOUNT);
    const reset = await phone.list.sync();
    expect(following(reset)).toMatchObject({ head: 3, trouble: null });
    expect(reset.pcs.map((r) => r.endpoint)).toEqual([onward.endpoint]);
  });

  it("keeps the alarm of another history with its copy: a page loaded again still says so, with the account service away", async () => {
    const { phone } = await withPc();
    tamper({ fork: await otherHistory(await phone.keys(), () => ({ kind: "carried", endpoint: newPc().endpoint, sealed: null }), held()) });
    expect(following(await syncAfter(phone)).trouble).toBe("fork");
    expect(following(await reloadDown(phone).list.sync()).trouble).toBe("fork");
  });

  it("is caught showing another history that nobody signed under what the device holds", async () => {
    const { phone, view } = await withPc();
    const list = held();
    const lie = await signed(await deviceListKeys(memoryAccountStore()), () => ({ kind: "remove", endpoint: "ab".repeat(32) }), { ...list, head: { seq: 0, hash: list.id } });
    tamper({ fork: [lie] });
    const shown = await syncAfter(phone);
    expect(members(shown)).toEqual(members(view));
    expect(following(shown)).toMatchObject({ head: 1, standing: "in", trouble: "stuck" });
    fake.untamperList(held().id);
    expect(following(await syncAfter(phone))).toMatchObject({ head: 1, trouble: null });
  });

  it("is caught changing an entry: nothing from it on is taken", async () => {
    const { phone, view } = await withPc();
    await addPc(phone, "Laptop");
    tamper({ flipEntry: { seq: 2 } });
    const shown = await syncAfter(phone);
    expect(members(shown)).toEqual(members(view));
    expect(following(shown)).toMatchObject({ head: 1, trouble: "refused" });
    fake.untamperList(held().id);
    expect(following(await syncAfter(phone))).toMatchObject({ head: 2, trouble: null });
  });

  it("is caught naming another list for the account, and is no hint where it names none: the device keeps the one it follows, and goes on reading it", async () => {
    const { phone, view, desk } = await withPc();
    const mine = held().id;
    const mineIs = (answer: unknown) => (req: Request) => pathOf(req) === "/v2/lists/mine" ? Response.json(answer) : null;
    phone.wire.answer = mineIs({ list: null, now: 1 });
    const logsBefore = asked(phone, `GET /v2/lists/${mine}/log`);
    const none = await syncAfter(phone);
    expect(members(none)).toEqual(members(view));
    expect(following(none)).toMatchObject({ list: mine, standing: "in", trouble: null });
    expect([asked(phone, "POST /v2/lists"), asked(phone, `GET /v2/lists/${mine}/log`) > logsBefore]).toEqual([1, true]);
    const theirs = await startStranger();
    phone.wire.answer = mineIs({ list: theirs.id, head: theirs.head, now: 1 });
    const other = await syncAfter(phone);
    expect([members(other), asked(phone, `GET /v2/lists/${theirs.id}/log`)]).toEqual([members(view), 0]);
    expect(following(other)).toMatchObject({ list: mine, trouble: "other_list" });
    await removePc(phone, desk);
    const read = await syncAfter(phone);
    expect([read.pcs, following(read).trouble, following(read).head]).toEqual([[], "other_list", 2]);
    phone.wire.answer = null;
    expect(following(await syncAfter(phone)).trouble).toBeNull();
  });

  it("counts a round as not reached where it names another list and the device's own log does not answer, and waits longer", async () => {
    const { phone, view } = await withPc();
    const theirs = await startStranger();
    phone.wire.answer = (req) => {
      const p = pathOf(req);
      return p === "/v2/lists/mine" ? Response.json({ list: theirs.id, head: theirs.head, now: 1 }) : p.endsWith("/log") ? new Response("away", { status: 503 }) : null;
    };
    const other = await syncAfter(phone);
    expect([other.reached, following(other).trouble, members(other), phone.list.due(true)]).toEqual([false, "other_list", members(view), (nowSec() + UNREACHED_SECONDS[0]!) * 1000]);
  });

  it("is caught answering with another list's log under this list's id: none of it is taken", async () => {
    const { phone, view } = await withPc();
    const mine = held().id;
    const theirs = await startStranger();
    const lie = serveLog(mine, theirs.entries, theirs.head);
    phone.wire.answer = lie;
    const shown = await syncAfter(phone);
    expect(members(shown)).toEqual(members(view));
    expect(following(shown)).toMatchObject({ head: 1, standing: "in" });
    expect(following(shown).trouble).not.toBeNull();
    const fresh = reloaded({ ...phone, lists: memoryListStore() });
    fresh.wire.answer = lie;
    expect([await fresh.list.sync(), await fresh.lists.get("copy", ACCOUNT)])
      .toEqual([{ account: ACCOUNT, status: { at: "not_in", list: mine, why: "unread", claim: "unclaimed" }, reached: true, devices: [], pcs: [] }, undefined]);
    fresh.wire.answer = null;
    expect(following(await syncAfter(fresh, NO_LIST_SECONDS * 1000))).toMatchObject({ list: mine, standing: "in" });
    phone.wire.answer = null;
    tamper({ answerList: theirs.id });
    const named = await syncAfter(phone);
    expect([members(named), asked(phone, `GET /v2/lists/${theirs.id}/log`)]).toEqual([members(view), 0]);
    expect(following(named)).toMatchObject({ list: mine, head: 1, standing: "in", trouble: "stuck" });
  });

  it("lets a PC in only by a member's signature, also where it drops its own second lock", async () => {
    const { phone, desk } = await withPc();
    const keys = await phone.keys();
    const pc = newPc();
    const [signing, enc] = [await deviceListKeys(memoryAccountStore()), await deviceListKeys(memoryAccountStore())];
    const card = (list: string) => signCard({ key: signing.key, enc: enc.enc.key, list, endpoint: pc.endpoint, invite: null }, signing.signs);
    tamper({ inject: [await strangers(() => ({ kind: "carried", endpoint: pc.endpoint, sealed: null }))] });
    await syncAfter(phone);
    expect([phone.list.holdsPc(pc.endpoint), phone.list.pcOfKey(signing.key)]).toEqual([false, null]);
    fake.untamperList(held().id);
    tamper({ inject: [await signed(keys, async () => ({ kind: "pc", key: signing.key, endpoint: pc.endpoint, enc: enc.enc.key, card: await card(held().id), sealed: null }))] });
    const shown = await syncAfter(phone);
    expect(shown.pcs.map((r) => [r.endpoint, r.how, r.allows, r.name])).toEqual([[desk.endpoint, "added", true, { label: "Desk", os: "linux" }], [pc.endpoint, "added", true, null]]);
    expect([phone.list.holdsPc(pc.endpoint), phone.list.pcOfKey(signing.key), phone.list.pcOfKey(keys.key), following(shown).trouble]).toEqual([true, pc.endpoint, null, null]);
  });

  it("is caught handing over a key to the names that is not the list's: the names stay shut, and who is in does not change", async () => {
    const { phone, view } = await withPc();
    const keys = await phone.keys();
    await phone.lists.set("wraps", ACCOUNT, undefined);
    const forged = await wrapEpochKey({ list: held().id, epoch: { epoch: 0, key: new Uint8Array(32).fill(9) }, member: keys.enc.key });
    tamper({ wraps: [{ epoch: 0, member: keys.enc.key, wrap: wrapToText(forged!) }] });
    const again = reloaded(phone);
    const shown = await again.list.sync();
    expect([shown.pcs.map((r) => [r.endpoint, r.name]), shown.devices.map((r) => [r.key, r.name])])
      .toEqual([view.pcs.map((r) => [r.endpoint, null]), view.devices.map((r) => [r.key, null])]);
    expect(following(shown)).toMatchObject({ standing: "in", trouble: "wrong_key" });
    expect(readWraps(await phone.lists.get("wraps", ACCOUNT), held().id, keys.enc.key).wraps.size).toBe(0);
    fake.untamperList(held().id);
    expect([following(await syncAfter(again)).trouble, asked(again, `GET /v2/lists/${held().id}/wraps`)]).toEqual(["wrong_key", 1]);
    const honest = await syncAfter(again, NO_LIST_SECONDS * 1000);
    expect([members(honest), following(honest).trouble]).toEqual([members(view), null]);
  });

  it("hides the names by spoiling a wrap, which is no evidence: rows without names, and no alarm", async () => {
    const { phone, view } = await withPc();
    const keys = await phone.keys();
    await phone.lists.set("wraps", ACCOUNT, undefined);
    tamper({ flipWrap: { member: keys.enc.key, epoch: 0 } });
    const shown = await reloaded(phone).list.sync();
    expect(shown.pcs.map((r) => [r.endpoint, r.name])).toEqual(view.pcs.map((r) => [r.endpoint, null]));
    expect(following(shown)).toMatchObject({ standing: "in", trouble: null });
  });

  it("withholds entry 0 of the list it names: the device follows nothing, keeps its genesis, and asks again", async () => {
    const { phone } = await loseGenesis();
    const mine = held().id;
    const again = reloaded(phone);
    again.wire.answer = (req) => pathOf(req) === `/v2/lists/${mine}/log` ? Response.json({ list: mine, after: null, entries: [], head: { seq: 0, hash: mine }, more: true }) : null;
    expect([(await again.list.sync()).status, again.list.due(true)]).toEqual([{ at: "not_in", list: mine, why: "unread", claim: "unclaimed" }, now + NO_LIST_SECONDS * 1000]);
    expect(await phone.lists.get("genesis", ACCOUNT)).toBeDefined();
    again.wire.answer = null;
    const view = await syncAfter(again, NO_LIST_SECONDS * 1000);
    expect(following(view)).toMatchObject({ list: mine, standing: "in" });
    expect(view.devices[0]!.name).toEqual({ label: "Dana's phone", os: "ios" });
  });

  it("names a list whose entry 0 is of a later build's form: the device says it needs a newer app, and follows nothing", async () => {
    const phone = await device({ genesis: "never" });
    const keys = await phone.keys();
    const body = kindBody({ issued_at: 1, list: "", prev: "", seq: 0, signer: keys.key }, { kind: "genesis", account: ACCOUNT, enc: keys.enc.key, opens: "ab".repeat(32), sealed: null });
    const later = await signEntry({ ...body, v: 2 }, keys.signs);
    const [text, list] = [entryToText(later), entryHash(later.body)];
    phone.wire.answer = serveLog(list, [text], { seq: 0, hash: list });
    expect([await phone.list.sync(), await phone.lists.get("copy", ACCOUNT)])
      .toEqual([{ account: ACCOUNT, status: { at: "not_in", list, why: "needs_newer_client", claim: "unclaimed" }, reached: true, devices: [], pcs: [] }, undefined]);
  });

  it("shows a new device another account's list, or one a stranger started, and the device follows neither", async () => {
    const phone = await device({ genesis: "never" });
    await started({ genesis: "always" });
    expect([await phone.list.sync(), await phone.lists.get("copy", ACCOUNT), phone.list.holdsPc("ab".repeat(32))])
      .toEqual([{ account: ACCOUNT, status: { at: "not_in", list: held().id, why: "not_mine", claim: "claimed" }, reached: true, devices: [], pcs: [] }, undefined, false]);
  });
});

describe("when a sign-in ends", () => {
  it("forgets what opens the names and keeps its copy: it is the same member at the next sign-in, and asks for the keys again", async () => {
    const { phone, view: before } = await withPc();
    const copy = await phone.lists.get("copy", ACCOUNT);
    const told: AccountListView[] = [];
    phone.list.subscribe((view) => told.push(view));
    await phone.list.dropNames(ACCOUNT);
    expect([await phone.lists.get("wraps", ACCOUNT), await phone.lists.get("genesis", ACCOUNT), await phone.lists.get("copy", ACCOUNT)]).toEqual([undefined, undefined, copy]);
    const closed = { ...before, devices: before.devices.map((r) => ({ ...r, name: null })), pcs: before.pcs.map((r) => ({ ...r, name: null })) };
    expect([phone.list.view(), told]).toEqual([closed, [closed]]);
    await phone.list.dropNames("acct_other");
    expect(told.length).toBe(1);
    const away = reloaded(phone);
    away.wire.down = true;
    const unnamed = await away.list.sync();
    expect([unnamed.devices.map((r) => [r.key, r.name]), unnamed.pcs.map((r) => [r.endpoint, r.name])])
      .toEqual([before.devices.map((r) => [r.key, null]), before.pcs.map((r) => [r.endpoint, null])]);
    const again = reloaded(phone);
    expect([await syncAfter(again), asked(again, `GET /v2/lists/${held().id}/wraps`)]).toEqual([{ ...before, status: { ...following(before), read_at: nowSec() } }, 1]);
  });

  it("forgets a genesis that was not seen placed, and signs no other when the account service took it", async () => {
    const { phone } = await loseGenesis();
    const mine = held().id;
    await phone.list.dropNames(ACCOUNT);
    const again = reloaded(phone);
    const view = await again.list.sync();
    expect(following(view)).toMatchObject({ list: mine, standing: "in" });
    expect([view.devices[0]!.name, asked(again, "POST /v2/lists"), held().entries.length]).toEqual([{ label: "Dana's phone", os: "ios" }, 0, 1]);
  });
});

describe("what a device keeps for an account", () => {
  it("is forgotten whole on a person's reset", async () => {
    const { phone } = await withPc();
    await phone.list.shadow(ACCOUNT, [], new Set());
    await phone.list.forget(ACCOUNT);
    for (const record of LIST_RECORDS) expect(await phone.lists.get(record, ACCOUNT)).toBeUndefined();
    expect(phone.list.view()).toEqual(offView(true, null));
  });

  it("holds no private key and no epoch key: the save, the wraps and the record of differences are text and numbers", async () => {
    const { phone } = await withPc();
    await phone.list.shadow(ACCOUNT, [], new Set());
    const hex = toHex((await epochKey(phone)).key);
    const plain = (kept: unknown): void => {
      expect(kept).toBeDefined();
      const text = JSON.stringify(kept);
      for (const secret of [hex, "Desk", "Dana"]) expect(text).not.toContain(secret);
      expect(JSON.parse(text)).toEqual(kept);
    };
    for (const record of ["copy", "wraps", "shadow"] as const) plain(await phone.lists.get(record, ACCOUNT));
    fake.listAccounts = "*";
    const waiting = await device({ account: "acct_waiting" });
    waiting.wire.dropRequestOf = "POST /v2/lists";
    await waiting.list.sync();
    plain(await waiting.lists.get("genesis", "acct_waiting"));
  });

  it("records where the list and the directory differ, for the account in view only", async () => {
    const { phone, desk } = await withPc();
    const row = (id: string) => ({ server_id: id, label: "x", added_at: "2026-11-24T00:00:00.000Z", last_seen_at: null, public_key: null, relay: null, new_until: null, admitted_at: null, admitted_before_you: false });
    const stray = newPc();
    expect(await phone.list.shadow(ACCOUNT, [row(desk.server_id), row(stray.server_id)], new Set([stray.server_id])))
      .toMatchObject({ compared: 1, differed: 1, last: { both: 1, list_only: [], service_only: [{ server_id: stray.server_id, seen: false, opens: true }] } });
    expect(await phone.list.shadow("acct_other", [], new Set())).toBeNull();
  });

  it("counts every comparison, also two that are made at once", async () => {
    const { phone } = await started();
    await Promise.all([1, 2, 3].map(() => phone.list.shadow(ACCOUNT, [], new Set())));
    expect(await phone.lists.get("shadow", ACCOUNT)).toMatchObject({ compared: 3 });
  });
});
