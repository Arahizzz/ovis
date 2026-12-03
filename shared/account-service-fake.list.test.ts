import { describe, expect, test } from "bun:test";
import { x25519 } from "@noble/curves/ed25519.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { canonicalBase64Url, entryFromText, entryHash, entryToText, readBody, signEntry, verifySignature, type EntryBody } from "./account-list-entry.ts";
import { kindBody, replayList, shownList, signCard, type ListKind, type Sealed } from "./account-list.ts";
import { inviteRedeemBytes, lineChallenge, lineProofBytes } from "./account-list-invite.ts";
import { linkBytes } from "./account-list-migrate.ts";
import type { ListPlace } from "./account-list-signers.ts";
import { newRecordId, pcAddSigningBytes, signSafetyRecord, type PcAddPurpose } from "./account-records.ts";
import { FakeAccountService, LIST_CLAIM_MS, type ListAttempt, type ListWrap } from "./account-service-fake.ts";
import { fromBase64Url, toBase64Url } from "./relay-pair-sas.ts";
import { answerServerChallenge, deriveServerId } from "./relay-server-proof.ts";

const BASE = "https://account.test";
const ACCOUNT = "acct_1";
const T0 = Date.UTC(2026, 10, 24, 12);
const MINUTE = 60_000;
const P256 = { name: "ECDSA", namedCurve: "P-256" } as const;
const ECDH = { name: "ECDH", namedCurve: "P-256" } as const;
const SIGN = { name: "ECDSA", hash: "SHA-256" } as const;
const AT0 = { seq: 0, list: "", prev: "" } as const;

const spki = async (key: CryptoKey) => toBase64Url(new Uint8Array(await crypto.subtle.exportKey("spki", key)));
interface Key { readonly key: string; readonly enc: string; readonly pair: CryptoKeyPair }
async function newKey(): Promise<Key> {
  const pair = await crypto.subtle.generateKey(P256, true, ["sign", "verify"]);
  return { key: await spki(pair.publicKey), enc: await spki((await crypto.subtle.generateKey(ECDH, true, ["deriveBits"])).publicKey), pair };
}
const newKeys = (n: number) => Promise.all(Array.from({ length: n }, newKey));
const machine = () => { const keys = x25519.keygen(); return { keys, serverId: deriveServerId(keys.publicKey), endpoint: bytesToHex(keys.publicKey) }; };
type Machine = ReturnType<typeof machine>;

const sealed = (epoch = 0): Sealed => ({ epoch, bytes: Uint8Array.from({ length: 60 }, (_, i) => i) });
const OPENS = (epoch: number) => (epoch + 10).toString(16).padStart(2, "0").repeat(32);
const WRAP = (n: number) => toBase64Url(new Uint8Array(113).fill(n));
const NONCE = (n: number) => toBase64Url(new Uint8Array(32).fill(n));
const rowOf = <Row>(rows: { readonly [name: string]: Row }, name: string): Row | undefined => (Object.hasOwn(rows, name) ? rows[name] : undefined);

async function sign(by: Key, place: { seq: number; list: string; prev: string }, kind: ListKind, issuedAt: number) {
  const entry = await signEntry(kindBody({ ...place, issued_at: issuedAt, signer: by.key }, kind), by.pair.privateKey);
  return { text: entryToText(entry), head: { seq: place.seq, hash: entryHash(entry.body) } };
}
async function chain(list: string, head: ListPlace, steps: readonly (readonly [Key, ListKind])[], issuedAt: number) {
  const texts: string[] = [];
  let at = head;
  for (const [by, kind] of steps) { const s = await sign(by, { seq: at.seq + 1, list, prev: at.hash }, kind, issuedAt); texts.push(s.text); at = s.head; }
  return { texts, head: at };
}

const cardOf = (key: Key, list: string, endpoint: string | null = null, invite: string | null = null) => signCard({ key: key.key, enc: key.enc, list, endpoint, invite }, key.pair.privateKey);
const genesisOf = (owner: Key, account = ACCOUNT): ListKind => ({ kind: "genesis", account, enc: owner.enc, opens: OPENS(0), sealed: sealed() });
const deviceOf = async (key: Key, list: string, rotates = false, card?: string, names: Sealed | null = sealed()): Promise<ListKind> =>
  ({ kind: "device", key: key.key, power: "full", role: "drive", until: null, enc: key.enc, card: card ?? await cardOf(key, list), sealed: names, rotates });
const pcOf = async (key: Key, list: string, endpoint: string): Promise<ListKind> => ({ kind: "pc", key: key.key, endpoint, enc: key.enc, card: await cardOf(key, list, endpoint), sealed: sealed() });
const inviteOf = (key: Key, exp: number, auto = true, uses = 1, names: Sealed | null = sealed()): ListKind => ({ kind: "invite", key: key.key, exp, uses, auto, sealed: names });
const joinOf = async (key: Key, list: string, endpoint: string, invite: Key, names: Sealed | null = sealed()): Promise<ListKind> =>
  ({ kind: "join", endpoint, pc: key.key, enc: key.enc, card: await cardOf(key, list, endpoint, invite.key), sealed: names });
const removeOf = (key: Key): ListKind => ({ kind: "remove", ends: key.key });
const epochOf = (epoch: number): ListKind => ({ kind: "epoch", epoch, opens: OPENS(epoch + 1), link: new Uint8Array(61) });
const carriedKey = (key: Key): ListKind => ({ kind: "carried", key: key.key, role: "drive", sealed: sealed() });
const carriedPc = (pc: Machine): ListKind => ({ kind: "carried", endpoint: pc.endpoint, sealed: sealed() });

async function linkOf(list: string, member: Key, device: Key, account = ACCOUNT) {
  const bytes = new Uint8Array(linkBytes({ account, list, key: member.key, device: device.key }));
  const by = async (k: Key) => toBase64Url(new Uint8Array(await crypto.subtle.sign(SIGN, k.pair.privateKey, bytes)));
  return { member: await by(member), device: await by(device) };
}
const lineProof = async (list: string, pc: Machine, card: Key, line: Key, account = ACCOUNT) =>
  toBase64Url(new Uint8Array(await crypto.subtle.sign(SIGN, line.pair.privateKey, lineProofBytes({ account, server_id: pc.serverId, list, card: { key: card.key, enc: card.enc, endpoint: pc.endpoint } }))));
const redeemOverLineChallenge = async (list: string, pc: Machine, card: Key, line: Key) =>
  toBase64Url(new Uint8Array(await crypto.subtle.sign(SIGN, line.pair.privateKey, inviteRedeemBytes({ account: ACCOUNT, server_id: pc.serverId, public_key: pc.endpoint, challenge_id: lineChallenge(list, { key: card.key, enc: card.enc, endpoint: pc.endpoint }) }))));

interface Answer {
  readonly now: number;
  readonly error?: { readonly code: string; readonly message?: string; readonly index?: number; readonly outcome?: string; readonly reason?: string | null; readonly head?: ListPlace; readonly list?: string };
  readonly list?: string | null | { readonly id: string; readonly head: ListPlace };
  readonly head?: ListPlace; readonly after?: number | null; readonly entries?: readonly string[]; readonly more?: boolean; readonly placed?: number;
  readonly wraps?: readonly { readonly epoch: number; readonly wrap: string }[];
  readonly claims?: readonly { readonly key: string; readonly enc: string; readonly card: string; readonly until: number }[];
  readonly posts?: readonly { readonly endpoint: string; readonly server_id: string; readonly key: string; readonly enc: string; readonly card: string; readonly until: number; readonly attempt: ListAttempt | null }[];
  readonly attempt?: ListAttempt | null; readonly key?: string; readonly endpoint?: string; readonly until?: number;
}
interface Called { readonly status: number; readonly body: Answer; readonly headers: Headers }
const refusal = (c: Called) => `${c.status} ${c.body.error?.code}`;
const errAt = (c: Called) => [refusal(c), c.body.error?.index];
const errInfo = (c: Called) => [refusal(c), c.body.error?.index, c.body.error?.outcome, c.body.error?.reason];
const errReason = (c: Called) => [refusal(c), c.body.error?.index, c.body.error?.reason ?? null];

async function world(opts: { opensAll?: boolean; migrate?: string } = {}) {
  let clock = T0;
  const service = new FakeAccountService(() => clock);
  service.listAccounts = "*";
  if (opts.opensAll) service.opensAll = true;
  if (opts.migrate !== undefined) service.listMigrateAccounts = opts.migrate;
  const owner = await newKey();
  const token = service.issueToken(ACCOUNT);
  const tok = (acct = ACCOUNT, device = false) => service.issueToken(acct, device ? { device: true } : undefined);
  const devTok = (acct = ACCOUNT) => tok(acct, true);
  const call = async (method: string, path: string, body?: unknown, bearer?: string): Promise<Called> => {
    const res = await service.fetch(new Request(BASE + path, {
      method, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
      headers: { "content-type": "application/json", ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }) },
    }));
    const text = await res.text();
    return { status: res.status, body: (text === "" ? {} : JSON.parse(text)) as Answer, headers: res.headers };
  };
  const tick = (ms: number) => { clock += ms; };
  const seconds = () => Math.floor(clock / 1000);
  const acct = (a = ACCOUNT) => service.accountList(a);
  const create = (body: Record<string, unknown>, bearer = token) => call("POST", "/v2/lists", body, bearer);
  const place = (list: string, entries: readonly string[], wWraps?: readonly ListWrap[], bearer = token) => call("POST", `/v2/lists/${list}/entries`, { entries, ...(wWraps === undefined ? {} : { wraps: wWraps }) }, bearer);
  const claim = async (list: string, key: Key, bearer = token, more: Record<string, unknown> = {}) => call("POST", `/v2/lists/${list}/claims`, { key: key.key, enc: key.enc, card: await cardOf(key, list), ...more }, bearer);
  const log = (list: string, q = "", bearer = token) => call("GET", `/v2/lists/${list}/log${q}`, undefined, bearer);
  const mine = (bearer = token) => call("GET", "/v2/lists/mine", undefined, bearer);
  const wraps = (list: string, member: string, bearer = token) => call("GET", `/v2/lists/${list}/wraps?member=${member}`, undefined, bearer);
  const claims = (list: string, bearer = token) => call("GET", `/v2/lists/${list}/claims`, undefined, bearer);
  const posts = (list: string, bearer = token) => call("GET", `/v2/lists/${list}/posts`, undefined, bearer);
  const delPc = (pc: Machine, bearer = token) => call("DELETE", `/v1/pcs/${pc.serverId}`, undefined, bearer);
  const inv = async (ttl = 600, auto = true, uses = 1, names: Sealed | null = sealed(), key?: Key) => inviteOf(key ?? await newKey(), seconds() + ttl, auto, uses, names);
  const proof = async (pc: Machine): Promise<Record<string, string>> => {
    const ch = (await call("POST", "/v1/pc/challenge", { server_id: pc.serverId, public_key: pc.endpoint })).body as unknown as { challenge_id: string; frame: string };
    return { server_id: pc.serverId, public_key: pc.endpoint, challenge_id: ch.challenge_id, proof: answerServerChallenge(ch.frame, pc.keys.secretKey, { server_id: pc.serverId, role: "account", connection_id: ch.challenge_id })! };
  };
  const pcCall = async (pc: Machine, path: string, body: Record<string, unknown>) => call("POST", path, { ...(await proof(pc)), ...body });
  const postKeys = async (pc: Machine, list: string, key: Key, more: Record<string, unknown> = {}) =>
    pcCall(pc, "/v2/pc/list/keys", { list, key: key.key, enc: key.enc, card: await cardOf(key, list, pc.endpoint), ...more });
  const listPc = async (pc = machine(), bearer = token) => { expect((await call("PUT", `/v1/pcs/${pc.serverId}`, { label: "tower", public_key: pc.endpoint, relay: "wss://relay.test" }, bearer)).status).toBe(200); return pc; };
  const pull = async (pc: Machine, withList = true) => (await pcCall(pc, "/v1/pc/mailbox", { ack: null, account: ACCOUNT, ...(withList ? { with_list: true } : {}) })).body as unknown as Record<string, unknown>;
  const keyProof = async (bearer: string, signer: Key, purpose: PcAddPurpose, list: string, slot = "") => {
    const ch = (await call("POST", "/v1/pcs/challenge", {}, bearer)).body as unknown as { challenge_id: string; challenge: string };
    return { challenge_id: ch.challenge_id, signature: toBase64Url(new Uint8Array(await crypto.subtle.sign(SIGN, signer.pair.privateKey, pcAddSigningBytes(purpose, ACCOUNT, list, slot, ch.challenge_id, ch.challenge)))) };
  };
  const start = async (wWraps: readonly ListWrap[] = [{ epoch: 0, member: owner.enc, wrap: WRAP(1) }]) => {
    const first = await sign(owner, AT0, genesisOf(owner), seconds());
    const made = await create({ entry: first.text, wraps: wWraps });
    expect(made.status).toBe(201);
    return { list: made.body.list as string, head: made.body.head!, first: first.text };
  };
  const append = async (list: string, head: ListPlace, steps: readonly (readonly [Key, ListKind])[], wWraps?: readonly ListWrap[], bearer = token, at = seconds()) => {
    const ch = await chain(list, head, steps, at);
    const res = await place(list, ch.texts, wWraps, bearer);
    expect(res.status).toBe(200);
    return { ...ch, res };
  };
  const tryAppend = async (list: string, head: ListPlace, steps: readonly (readonly [Key, ListKind])[], wWraps?: readonly ListWrap[], bearer = token, at = seconds()) =>
    place(list, (await chain(list, head, steps, at)).texts, wWraps, bearer);
  const addDevice = async (list: string, at: ListPlace, names: Sealed | null = sealed()) => {
    const key = await newKey();
    expect((await claim(list, key, tok())).status).toBe(200);
    return { key, head: (await append(list, at, [[owner, await deviceOf(key, list, false, undefined, names)]])).head };
  };
  const addPc = async (list: string, at: ListPlace) => {
    const pc = await listPc();
    const key = await newKey();
    expect((await postKeys(pc, list, key)).status).toBe(200);
    return { pc, key, head: (await append(list, at, [[owner, await pcOf(key, list, pc.endpoint)]])).head };
  };
  const redeemCall = async (pc: Machine, pool: Key, account = ACCOUNT): Promise<Called> => {
    const p = await proof(pc);
    const invite_signature = toBase64Url(new Uint8Array(await crypto.subtle.sign(SIGN, pool.pair.privateKey, inviteRedeemBytes({ account, server_id: pc.serverId, public_key: pc.endpoint, challenge_id: p.challenge_id! }))));
    return call("POST", "/v1/pc-invites/redeem", { invite_key: pool.key, invite_signature, relay: "wss://relay.test", label: "joined", ...p });
  };
  const redeem = async (pc: Machine, pool: Key) => { expect((await redeemCall(pc, pool)).status).toBe(200); };
  const counted = (key: string) => (service as unknown as { counters: Map<string, { count: number }> }).counters.get(key)?.count ?? 0;
  const staleSignIn = (key: Key) => { const b = tok(); service.registerSessionKey(b, key.key, "phone"); tick(11 * MINUTE); return b; };
  const signedIn = (key: Key, eligible = true) => { const b = tok(); if (!eligible) service.registerDevice(ACCOUNT, key.key, "device", false); service.registerSessionKey(b, key.key, "device"); return b; };
  const startLinked = async () => {
    const ownerReg = await newKey();
    const ownerTok = signedIn(ownerReg);
    const first = await sign(owner, AT0, genesisOf(owner), seconds());
    const made = await create({ entry: first.text, wraps: [{ epoch: 0, member: owner.enc, wrap: WRAP(1) }], link: await linkOf(first.head.hash, owner, ownerReg) }, ownerTok);
    expect(made.status).toBe(201);
    return { list: first.head.hash, head: made.body.head!, ownerReg, ownerTok };
  };
  const addLinked = async (list: string, at: ListPlace, { eligible = false, link = true } = {}) => {
    const [key, reg] = await newKeys(2) as [Key, Key];
    const bearer = signedIn(reg, eligible);
    expect((await claim(list, key, bearer, link ? { link: await linkOf(list, key, reg) } : {})).status).toBe(200);
    return { key, reg, bearer, head: (await append(list, at, [[owner, await deviceOf(key, list)]])).head };
  };
  const snapshotOf = async (pc: Machine) => {
    const read = await pcCall(pc, "/v1/pc/snapshot", { account: ACCOUNT });
    expect(read.status).toBe(200);
    const page = read.body as unknown as { devices: { key: string; eligible: boolean }[]; removed: { key: string }[] };
    return { eligible: Object.fromEntries(page.devices.map(({ key, eligible }) => [key, eligible])), removed: page.removed.map(({ key }) => key) };
  };
  const birthOf = async (first: Key, next: Key, carried: readonly ListKind[], account = ACCOUNT) => {
    const zero = await sign(first, AT0, genesisOf(first, account), seconds());
    const list = zero.head.hash;
    const run = await chain(list, zero.head, [...carried.map((k) => [first, k] as const), [first, await deviceOf(next, list, true)], [next, epochOf(0)]], seconds());
    return { list, entry: zero.text, entries: run.texts, head: run.head };
  };
  return { service, owner, token, tok, devTok, call, tick, seconds, acct, create, place, claim, log, mine, wraps, claims, posts, delPc, inv, proof, pcCall, postKeys, listPc, pull, keyProof, start, append, tryAppend, addDevice, addPc, redeemCall, redeem, counted, staleSignIn, signedIn, startLinked, addLinked, snapshotOf, birthOf };
}

async function started(opts?: { opensAll?: boolean; migrate?: string }) {
  const w = await world(opts);
  return { w, ...(await w.start()) };
}
async function birthWorld(opts: { opensAll?: boolean; extraPhones?: number; withPc?: boolean } = {}) {
  const w = await world({ opensAll: opts.opensAll, migrate: ACCOUNT });
  const [first, next, ...phones] = await newKeys(2 + (opts.extraPhones ?? 1)) as [Key, Key, ...Key[]];
  const [firstTok, phoneToks] = [w.signedIn(first), phones.map((p) => w.signedIn(p))];
  const pc = opts.withPc ? await w.listPc() : undefined;
  const born = await w.birthOf(first, next, [...phones.map(carriedKey), ...(pc ? [carriedPc(pc)] : [])]);
  expect((await w.create({ entry: born.entry, entries: born.entries }, firstTok)).status).toBe(201);
  return { w, first, firstTok, next, phones, phoneToks, pc, born, list: born.list, head: born.head };
}

describe("the fake account service's list routes (Part D)", () => {
  describe("the switch and what every answer carries", () => {
    test("off the switch every route answers 404, with_list says null, and the list is kept", async () => {
      const { w, list } = await started();
      const pc = await w.listPc();
      w.service.listAccounts = "acct_2,acct_3";
      for (const [m, p] of [["GET", "/v2/lists/mine"], ["POST", "/v2/lists"], ["GET", `/v2/lists/${list}/log`], ["GET", `/v2/lists/${list}/wraps?member=x`],
        ["POST", `/v2/lists/${list}/entries`], ["POST", `/v2/lists/${list}/claims`], ["GET", `/v2/lists/${list}/claims`], ["GET", `/v2/lists/${list}/posts`]] as const) {
        const ans = await w.call(m, p, m === "POST" ? {} : undefined, w.token);
        expect([refusal(ans), typeof ans.body.now]).toEqual(["404 not_found", "number"]);
      }
      for (const [p, body] of [["/v2/pc/list", { account: ACCOUNT }], ["/v2/pc/list/log", { list }], ["/v2/pc/list/wraps", { list, member: w.owner.enc }],
        ["/v2/pc/list/entries", { list, entries: ["x.y"] }], ["/v2/pc/list/keys", { list, key: "k", enc: "e", card: "c".repeat(86) }]] as const) {
        expect(refusal(await w.pcCall(pc, p, body))).toBe("404 not_found");
      }
      expect([refusal(await w.call("GET", "/v2/lists/mine")), (await w.pull(pc)).list]).toEqual(["404 not_found", null]);
      w.service.listAccounts = ` acct_2, ${ACCOUNT} `;
      expect([(await w.mine()).body.list, ((await w.pull(pc)).list as { id: string }).id]).toEqual([list, list]);
      w.service.listAccounts = "";
      expect(refusal(await w.mine())).toBe("404 not_found");
    });

    test("every answer carries now and no-store; bad bodies, auth, routes, and foreign lists are refused", async () => {
      const { w, list } = await started();
      const [m, stranger] = [await w.mine(), w.tok("acct_2")];
      expect([m.body.now, m.headers.get("cache-control")]).toEqual([w.seconds(), "no-store"]);
      for (const [ans, expected] of [
        [await w.call("GET", "/v2/lists/mine"), "401 unauthorized"], [await w.mine("nope"), "401 unauthorized"],
        [await w.call("GET", "/v2/lists/other", undefined, w.token), "404 not_found"], [await w.call("PUT", `/v2/lists/${list}/entries`, {}, w.token), "404 not_found"],
        [await w.call("POST", `/v2/lists/${list}/entries`, "{", w.token), "400 invalid_json"],
        [await w.call("POST", `/v2/lists/${list}/entries`, { entries: ["x"], extra: 1 }, w.token), "400 invalid_request"],
        [await w.call("POST", `/v2/lists/${list}/entries`, { entries: [] }, w.token), "400 invalid_request"],
        [await w.call("POST", `/v2/lists/${list}/entries`, { entries: Array(17).fill("x") }, w.token), "400 invalid_request"],
        [await w.call("POST", `/v2/lists/${list}/entries`, { entries: ["x".repeat(600 * 1024)] }, w.token), "413 too_large"],
        [await w.log("0".repeat(64)), "404 not_found"], [await w.log("short"), "404 not_found"], [await w.log(list, "", stranger), "404 not_found"],
      ] as const) expect(refusal(ans)).toBe(expected);
      expect([(await w.log(list, "", w.devTok())).status, (await w.mine(stranger)).body.list]).toEqual([200, null]);
    });
  });

  describe("POST /v2/lists: the genesis", () => {
    test("starts the account's one list with its wrap, handles races & list_exists, and deletes with the account", async () => {
      const w = await world();
      expect((await w.mine()).body).toEqual({ now: w.seconds(), list: null });
      const { list, head, first } = await w.start();
      expect<unknown>([list, head, (await w.mine()).body, (await w.wraps(list, w.owner.enc)).body.wraps, w.acct()?.wraps])
        .toEqual([entryHash(entryFromText(first).body), { seq: 0, hash: list }, { now: w.seconds(), list, head }, [{ epoch: 0, wrap: WRAP(1) }], [{ epoch: 0, member: w.owner.enc, wrap: WRAP(1) }]]);
      const again = await w.create({ entry: first });
      const other = await sign(await newKey(), AT0, genesisOf(w.owner), w.seconds());
      expect([refusal(again), again.body.error?.list, again.body.error?.head, refusal(await w.create({ entry: other.text }))]).toEqual(["409 list_exists", list, head, "409 list_exists"]);
      const racer = w.tok("acct_2");
      const zeros = await Promise.all((await newKeys(2)).map((by) => sign(by, AT0, genesisOf(by, "acct_2"), w.seconds())));
      const raced = await Promise.all(zeros.map(({ text }) => w.create({ entry: text }, racer)));
      const list2 = w.acct("acct_2")?.id;
      expect([raced.map(({ status }) => status).sort(), raced.find((r) => r.status === 409)?.body.error?.list, raced.find((r) => r.status === 201)?.body.list,
        (await w.call("DELETE", "/v1/account", undefined, w.token)).status, w.acct()]).toEqual([[201, 409], list2, list2, 204, null]);
    });

    test("refuses non-genesis, malformed/forged entries, wrong account, and invalid wraps; deduplicates duplicate wraps", async () => {
      const w = await world();
      const { owner } = w;
      const post = (entry: string, wrapsArg?: unknown) => w.create({ entry, ...(wrapsArg === undefined ? {} : { wraps: wrapsArg }) });
      const good = await sign(owner, AT0, genesisOf(owner), w.seconds());
      const flipped = entryFromText(good.text);
      const changed = new Uint8Array(flipped.body);
      changed[20] = changed[20]! ^ 1;
      const second = await sign(owner, { seq: 1, list: good.head.hash, prev: good.head.hash }, await w.inv(), w.seconds());
      const card = await sign(owner, AT0, { kind: "card", enc: owner.enc }, w.seconds());
      expect([errAt(await post("not an entry")), refusal(await post(`${good.text}=`)), refusal(await post(entryToText({ body: changed, signature: flipped.signature }))),
        refusal(await post(second.text)), refusal(await post((await sign(owner, AT0, genesisOf(owner, "acct_2"), w.seconds())).text)), errInfo(await post(card.text))])
        .toEqual([["400 entry_malformed", 0], "400 entry_malformed", "400 signature_invalid", "400 chain_broken", "403 account_mismatch", ["400 entry_refused", 0, "no_effect", "entry_invalid"]]);
      for (const [wList, index] of [
        [[{ epoch: 0, member: owner.enc, wrap: WRAP(1) }, { epoch: 1, member: owner.enc, wrap: WRAP(2) }], 1],
        [[{ epoch: 1, member: owner.enc, wrap: WRAP(1) }], 0], [[{ epoch: 0, member: owner.key, wrap: WRAP(1) }], 0],
        [[{ epoch: 0, member: owner.enc, wrap: WRAP(1).slice(1) }], 0], [[{ epoch: 0, member: owner.enc, wrap: `${WRAP(1).slice(0, -1)}=` }], 0],
      ] as const) expect(errAt(await post(good.text, wList))).toEqual(["400 wrap_invalid", index]);
      expect([refusal(await post(good.text, [{ epoch: 0, member: owner.enc }])), refusal(await w.create({ entry: good.text, account: ACCOUNT })), w.acct(),
        (await post(good.text, [{ epoch: 0, member: owner.enc, wrap: WRAP(1) }, { epoch: 0, member: owner.enc, wrap: WRAP(2) }])).status,
        (await w.wraps(good.head.hash, owner.enc)).body.wraps]).toEqual(["400 invalid_request", "400 invalid_request", null, 201, [{ epoch: 0, wrap: WRAP(1) }]]);
    });

    test("the second lock: own sign-in, not frozen, fresh or proving its registered key", async () => {
      const w = await world({ opensAll: true });
      const genesis = await sign(w.owner, AT0, genesisOf(w.owner), w.seconds());
      const list = genesis.head.hash;
      const post = (bearer: string, more: Record<string, unknown> = {}) => w.create({ entry: genesis.text, ...more }, bearer);
      expect(refusal(await post(w.devTok()))).toBe("403 own_sign_in_required");
      const frozen = w.tok();
      w.service.registerSessionKey(frozen, (await newKey()).key, "frozen");
      const reg = (w.service as unknown as { registry(a: string): { freezes: { block: string; target: string; after: number }[] } }).registry(ACCOUNT);
      reg.freezes.push({ block: "b", target: "t", after: 0 });
      expect(refusal(await post(frozen))).toBe("403 frozen");
      reg.freezes.length = 0;
      const before = w.tok();
      const [elder, target, phone] = await newKeys(3) as [Key, Key, Key];
      const [elderNo, targetNo] = [w.service.registerDevice(ACCOUNT, elder.key, "elder"), w.service.registerDevice(ACCOUNT, target.key, "target")];
      w.tick(1000);
      const block = await signSafetyRecord({ v: 1, account: ACCOUNT, signed_at: new Date(T0).toISOString(), kind: "block", target: target.key, target_no: targetNo, signer: elder.key, signer_no: elderNo, nonce: newRecordId() }, elder.pair.privateKey);
      expect((await w.call("POST", "/v1/safety-records", { record: block }, w.token)).status).toBe(200);
      w.tick(1000);
      const after = w.tok();
      const elsewhere = (await sign(w.owner, AT0, genesisOf(w.owner, "acct_2"), w.seconds())).text;
      const probe = (b: string) => w.create({ entry: elsewhere }, b);
      const lift = await signSafetyRecord({ v: 1, account: ACCOUNT, signed_at: new Date(T0).toISOString(), kind: "lift", target: block.id, signer: elder.key, signer_no: elderNo }, elder.pair.privateKey);
      expect([refusal(await probe(after)), refusal(await probe(before)), (await w.call("POST", "/v1/safety-records", { record: lift }, w.token)).status, refusal(await probe(after))])
        .toEqual(["403 frozen", "403 account_mismatch", 200, "403 account_mismatch"]);
      const stale = w.staleSignIn(phone);
      for (const more of [{}, { key_proof: await w.keyProof(stale, phone, "list-claim", list) }, { key_proof: await w.keyProof(stale, phone, "list-genesis", OPENS(4)) },
        { key_proof: await w.keyProof(stale, phone, "list-genesis", list, "x") }, { key_proof: await w.keyProof(stale, await newKey(), "list-genesis", list) }]) {
        expect(refusal(await post(stale, more))).toBe("403 session_not_fresh");
      }
      const spent = await w.keyProof(stale, phone, "list-genesis", list);
      const other = await sign(w.owner, AT0, genesisOf(w.owner), w.seconds() + 1);
      expect([refusal(await w.create({ entry: other.text, key_proof: spent }, stale)), refusal(await post(stale, { key_proof: spent })),
        refusal(await post(stale, { key_proof: { challenge_id: "0".repeat(32) } })), (await post(stale, { key_proof: await w.keyProof(stale, phone, "list-genesis", list) })).status])
        .toEqual(["403 session_not_fresh", "400 challenge_invalid", "400 invalid_request", 201]);
    });
  });

  describe("which list, the log, and mailbox with_list", () => {
    test("PC discovery, log access, removed-from-directory access, proof checks, rate limit, and mailbox with_list", async () => {
      const w = await world({ opensAll: true });
      const [pc, asking] = [await w.listPc(), await w.listPc(machine(), w.devTok())];
      expect([(await w.pcCall(pc, "/v2/pc/list", { account: ACCOUNT })).body.list, (await w.pull(pc)).list]).toEqual([null, null]);
      const { list, head } = await w.start();
      expect([(await w.pcCall(pc, "/v2/pc/list", { account: ACCOUNT })).body, (await w.pcCall(asking, "/v2/pc/list", { account: ACCOUNT })).body.list,
        refusal(await w.pcCall(asking, "/v2/pc/list/log", { list })), refusal(await w.pcCall(machine(), "/v2/pc/list", { account: ACCOUNT })),
        (await w.pcCall(pc, "/v2/pc/list/log", { list })).body.entries?.length, (await w.pull(pc)).list, (await w.pull(asking)).list, "list" in await w.pull(pc, false)])
        .toEqual([{ now: w.seconds(), list, head }, list, "404 not_found", "404 not_found", 1, { id: list, head }, null, false]);
      const key = await newKey();
      expect((await w.postKeys(pc, list, key)).status).toBe(200);
      const added = await w.append(list, head, [[w.owner, await pcOf(key, list, pc.endpoint)], [w.owner, removeOf(key)]]);
      expect((await w.delPc(pc)).status).toBe(204);
      expect([(await w.pcCall(pc, "/v2/pc/list", { account: ACCOUNT })).body.head, (await w.pcCall(pc, "/v2/pc/list/log", { list, after: 0 })).body.entries,
        refusal(await w.pcCall(pc, "/v2/pc/list/log", { list, limit: 0 })), refusal(await w.call("POST", "/v2/pc/list/log", { ...(await w.proof(pc)), server_id: asking.serverId, list })),
        refusal(await w.call("POST", "/v2/pc/list/log", { ...(await w.proof(pc)), proof: "{}", list }))])
        .toEqual([added.head, added.texts, "400 invalid_request", "400 server_key_mismatch", "401 proof_invalid"]);

      // per-server_id PC rate limit; off-switch spends nothing
      const rl = await started();
      const rPc = await rl.w.listPc();
      rl.w.service.listLimits.pcCallsPerMinute = 0;
      expect(refusal(await rl.w.pcCall(rPc, "/v2/pc/list", { account: ACCOUNT }))).toBe("429 rate_limited");
      rl.w.tick(MINUTE);
      rl.w.service.listLimits.pcCallsPerMinute = 2;
      rl.w.service.listAccounts = "";
      const kept = await rl.w.proof(rPc);
      expect(refusal(await rl.w.call("POST", "/v2/pc/list/log", { ...kept, list: rl.list }))).toBe("404 not_found");
      rl.w.service.listAccounts = "*";
      expect([(await rl.w.call("POST", "/v2/pc/list/log", { ...kept, list: rl.list })).status, (await rl.w.pcCall(rPc, "/v2/pc/list", { account: ACCOUNT })).status]).toEqual([200, 200]);
      const limited = await rl.w.pcCall(rPc, "/v2/pc/list/log", { list: rl.list });
      expect([refusal(limited), limited.headers.get("retry-after"), (await rl.w.pcCall(machine(), "/v2/pc/list", { account: ACCOUNT })).status]).toEqual(["429 rate_limited", "60", 404]);
      rl.w.tick(MINUTE);
      expect((await rl.w.pcCall(rPc, "/v2/pc/list/log", { list: rl.list })).status).toBe(200);
    });

    test("log paging, query validation, and exact text preservation (malleated signature is not the same text)", async () => {
      const { w, list, head: h0, first } = await started();
      const texts: string[] = [];
      let at = h0;
      for (let i = 0; i < 5; i++) {
        const one = await w.append(list, at, [[w.owner, await w.inv()]]);
        expect(one.res.body).toEqual({ now: w.seconds(), list, head: one.head, placed: 1 });
        texts.push(...one.texts);
        at = one.head;
      }
      const all = [first, ...texts];
      const page = await w.log(list, "?after=1&limit=2");
      expect([(await w.log(list)).body, page.body.after, page.body.entries, page.body.more, (await w.log(list, "?after=5")).body, (await w.log(list, "?after=99")).body])
        .toEqual([{ now: w.seconds(), list, after: null, entries: all, head: at, more: false }, 1, all.slice(2, 4), true,
          expect.objectContaining({ entries: [], more: false }), expect.objectContaining({ entries: [], more: false, head: at })]);
      for (const q of ["?after=-1", "?after=01", "?after=x", "?limit=0", "?limit=257", "?limit=1&x=1", "?after="]) expect(refusal(await w.log(list, q))).toBe("400 invalid_request");
      const n = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
      const entry = entryFromText(texts[0]!);
      const twin = new Uint8Array(entry.signature);
      twin.set(hexToBytes((n - BigInt(`0x${bytesToHex(entry.signature.subarray(32))}`)).toString(16).padStart(64, "0")), 32);
      expect([refusal(await w.place(list, [entryToText({ body: entry.body, signature: twin })])), (await w.log(list, "?after=0&limit=1")).body.entries]).toEqual(["409 head_moved", [texts[0]!]]);
    });
  });

  describe("POST /v2/lists/{list}/entries: placing", () => {
    test("batch atomicity, idempotent replays (placed 0), head_moved, and concurrent writers race", async () => {
      const { w, list, head } = await started();
      const [a, b] = await newKeys(2) as [Key, Key];
      await w.claim(list, b);
      const batch = await w.append(list, head, [[w.owner, inviteOf(a, w.seconds() + 600)], [w.owner, await deviceOf(b, list)]]);
      const stale = await w.tryAppend(list, head, [[w.owner, await w.inv()]]);
      const more = await chain(list, batch.head, [[w.owner, await w.inv()]], w.seconds());
      const ahead = await chain(list, more.head, [[w.owner, await w.inv()]], w.seconds());
      expect([batch.res.body.placed, batch.res.body.head, (await w.place(list, batch.texts)).body, (await w.place(list, batch.texts.slice(1))).body.placed,
        refusal(stale), stale.body.error?.head, refusal(await w.place(list, [batch.texts[1]!, ...more.texts])), refusal(await w.place(list, ahead.texts)), w.acct()?.head])
        .toEqual([2, batch.head, { now: w.seconds(), list, head: batch.head, placed: 0 }, 0, "409 head_moved", batch.head, "409 head_moved", "409 head_moved", batch.head]);

      const { w: r, list: rList, head: rHead } = await started();
      const [p1, p2, x] = await newKeys(3) as [Key, Key, Key];
      await r.claim(rList, p1);
      await r.claim(rList, p2, r.tok());
      const long = await chain(rList, rHead, [[r.owner, await deviceOf(p1, rList)], [r.owner, await deviceOf(p2, rList)], [r.owner, await r.inv()]], r.seconds());
      const short = await chain(rList, rHead, [[r.owner, inviteOf(x, r.seconds() + 600)]], r.seconds());
      const [slow, quick] = await Promise.all([r.place(rList, long.texts, [{ epoch: 0, member: p1.enc, wrap: WRAP(7) }]), r.place(rList, short.texts, [{ epoch: 0, member: x.key, wrap: WRAP(9) }])]);
      const winner = slow.status === 200 ? long : short;
      expect([[slow.status, quick.status].sort(), r.acct()?.head, (slow.status === 409 ? slow : quick).body.error?.head, r.acct()!.wraps.map((row) => row.wrap)])
        .toEqual([[200, 409], winner.head, winner.head, slow.status === 200 ? [WRAP(1), WRAP(7)] : [WRAP(1), WRAP(9)]]);
    });

    test("per-entry validation, epoch_stale, service clock (issued_at_ahead & expired join)", async () => {
      const { w, list, head } = await started();
      const good = await chain(list, head, [[w.owner, await w.inv()], [w.owner, await w.inv()]], w.seconds());
      const broken = await sign(w.owner, { seq: 2, list, prev: head.hash }, await w.inv(), w.seconds());
      const other = await sign(w.owner, { seq: 1, list: OPENS(3), prev: head.hash }, await w.inv(), w.seconds());
      const forged = entryFromText(good.texts[1]!);
      const sig = new Uint8Array(forged.signature);
      sig[40] = sig[40]! ^ 1;
      expect([errAt(await w.place(list, [good.texts[0]!, "x.y"])), errAt(await w.place(list, [good.texts[0]!, broken.text])), errAt(await w.place(list, [other.text])),
        errAt(await w.place(list, [good.texts[0]!, entryToText({ body: forged.body, signature: sig })]))])
        .toEqual([["400 entry_malformed", 1], ["400 chain_broken", 1], ["400 chain_broken", 0], ["400 signature_invalid", 1]]);

      const [stranger, phone] = await newKeys(2) as [Key, Key];
      for (const [steps, expected] of [
        [[[w.owner, await w.inv()], [stranger, await w.inv()]], ["400 entry_refused", 1, "passed_over", "signer_unknown"]],
        [[[w.owner, await w.inv()], [w.owner, await w.inv(600, true, 1, sealed(1))]], ["400 entry_refused", 1, "no_effect", "epoch_other"]],
        [[[w.owner, await deviceOf(phone, list, false, await cardOf(stranger, list))]], ["400 entry_refused", 0, "no_effect", "card_invalid"]],
        [[[w.owner, carriedKey(phone)]], ["400 entry_refused", 0, "service", "carried_not_open"]],
        [[[w.owner, await w.inv()], [w.owner, carriedKey(phone)]], ["400 entry_refused", 1, "no_effect", "carried_late"]],
      ] as const) expect(errInfo(await w.tryAppend(list, head, steps))).toEqual([...expected]);
      const raised: EntryBody = { issued_at: w.seconds(), kind: "later_kind", list, prev: head.hash, seq: 1, signer: w.owner.key, v: 2, own: [] };
      expect([errInfo(await w.place(list, [entryToText(await signEntry(raised, w.owner.pair.privateKey))])), w.acct()?.entries.length]).toEqual([["400 entry_refused", 0, "cannot_read", null], 1]);

      // epoch_stale after removal
      await w.claim(list, phone);
      const added = await w.append(list, head, [[w.owner, await deviceOf(phone, list)], [w.owner, removeOf(phone)]]);
      expect(errInfo(await w.tryAppend(list, added.head, [[w.owner, await w.inv()]]))).toEqual(["400 entry_refused", 0, "service", "epoch_stale"]);
      const nameless = await w.append(list, added.head, [[w.owner, await w.inv(600, true, 1, null)]]);
      await w.append(list, nameless.head, [[w.owner, epochOf(0)], [w.owner, await w.inv(600, true, 1, sealed(1))]]);

      // service clock: issued_at_ahead and join after invite exp
      const { w: c, list: cList, head: cHead } = await started();
      expect(errInfo(await c.tryAppend(cList, cHead, [[c.owner, await c.inv(1200)]], undefined, c.token, c.seconds() + 601))).toEqual(["400 entry_refused", 0, "service", "issued_at_ahead"]);
      const ok = await c.append(cList, cHead, [[c.owner, await c.inv(900)]], undefined, c.token, c.seconds() + 600);
      const [pool, pcKey] = await newKeys(2) as [Key, Key];
      const invited = await c.append(cList, ok.head, [[c.owner, inviteOf(pool, c.seconds() + 700)]]);
      const pc = await c.listPc(machine(), c.devTok());
      const [named, joined] = [await chain(cList, invited.head, [[pool, await joinOf(pcKey, cList, pc.endpoint, pool)]], c.seconds()), await chain(cList, invited.head, [[pool, await joinOf(pcKey, cList, pc.endpoint, pool, null)]], c.seconds())];
      c.tick(701_000);
      expect([errAt(await c.pcCall(pc, "/v2/pc/list/entries", { list: cList, entries: named.texts })), errAt(await c.pcCall(pc, "/v2/pc/list/entries", { list: cList, entries: joined.texts }))])
        .toEqual([["409 invite_expired", 0], ["409 invite_expired", 0]]);
      const dated = await c.append(cList, invited.head, [[c.owner, await c.inv(600, true, 1, null)]], undefined, c.tok());
      const late = await chain(cList, dated.head, [[pool, await joinOf(pcKey, cList, pc.endpoint, pool, null)]], c.seconds());
      expect(errInfo(await c.pcCall(pc, "/v2/pc/list/entries", { list: cList, entries: late.texts }))).toEqual(["400 entry_refused", 0, "no_effect", "invite_expired"]);
    });

    test("size limits, addition budgets (10m & daily), signer removal counter isolation, and push ring", async () => {
      const { w, list, head } = await started();
      const d1 = await w.addDevice(list, head);
      const d2 = await w.addDevice(list, d1.head);
      const d3 = await w.addDevice(list, d2.head);
      w.service.listLimits.removalsOnlyFrom = 4;
      expect(refusal(await w.tryAppend(list, d3.head, [[w.owner, await w.inv()]]))).toBe("409 list_full");
      const rem1 = await w.append(list, d3.head, [[w.owner, removeOf(d1.key)], [w.owner, epochOf(0)]]);
      w.service.listLimits.closedFrom = 6;
      expect(refusal(await w.tryAppend(list, rem1.head, [[w.owner, removeOf(d2.key)]]))).toBe("409 list_full");
      Object.assign(w.service.listLimits, { closedFrom: 1e9, removalsOnlyFrom: 1e9, stateChars: 10 });
      expect(refusal(await w.tryAppend(list, rem1.head, [[w.owner, await w.inv(600, true, 1, null)]]))).toBe("409 list_full");
      const both = await chain(list, rem1.head, [[w.owner, removeOf(d2.key)], [w.owner, epochOf(1)]], w.seconds());
      w.service.listLimits.stateHardChars = 10;
      expect(refusal(await w.place(list, both.texts))).toBe("409 list_full");
      Object.assign(w.service.listLimits, { stateHardChars: 1e9, stateChars: 1e9, additionsPerWindow: 4 });
      expect((await w.place(list, both.texts)).status).toBe(200);
      const fourth = await w.append(list, both.head, [[w.owner, await w.inv(600, true, 1, null)]]);
      w.tick(MINUTE);
      const over = await chain(list, fourth.head, [[w.owner, await w.inv(600, true, 1, null)]], w.seconds());
      const budget = await w.place(list, over.texts);
      expect([refusal(budget), budget.headers.get("retry-after")]).toEqual(["429 entry_budget", String(9 * 60)]);
      w.tick(9 * MINUTE);
      expect((await w.place(list, over.texts)).status).toBe(200);
      w.service.listLimits.additionsPerDay = 5;
      const daily = await w.tryAppend(list, over.head, [[w.owner, await w.inv(600, true, 1, null)]]);
      expect([refusal(daily), daily.headers.get("retry-after")]).toEqual(["429 entry_budget", String(24 * 3600 - 10 * 60)]);

      const { w: r, list: rList, head: rHead } = await started();
      const sub = { endpoint: "https://push.test/other", keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) } };
      expect([(await r.call("PUT", "/v1/push", sub, r.tok())).status, (await r.call("PUT", "/v1/push", { ...sub, endpoint: "https://push.test/mine" }, r.token)).status]).toEqual([204, 204]);
      const [phone, tablet] = await newKeys(2) as [Key, Key];
      await r.claim(rList, phone);
      await r.claim(rList, tablet, r.tok());
      const added = await r.append(rList, rHead, [[r.owner, await deviceOf(phone, rList)], [r.owner, await deviceOf(tablet, rList)]]);
      expect(r.service.rings().map((ring) => ring.endpoint)).toEqual(["https://push.test/other"]);
      while ((await r.mine()).status === 200);
      expect(refusal(await r.tryAppend(rList, added.head, [[r.owner, epochOf(0)], [r.owner, await r.inv()]]))).toBe("429 rate_limited");
      const removed = await r.append(rList, added.head, [[r.owner, removeOf(phone)], [r.owner, epochOf(0)]]);
      expect(refusal(await r.tryAppend(rList, removed.head, [[await newKey(), removeOf(tablet)]]))).toBe("429 rate_limited");
      r.service.listLimits.removalsPerWindow = 1;
      const second = await chain(rList, removed.head, [[r.owner, removeOf(tablet)]], r.seconds());
      expect(refusal(await r.place(rList, second.texts))).toBe("429 rate_limited");
      r.tick(10 * MINUTE);
      expect((await r.place(rList, second.texts)).status).toBe(200);
    });
  });

  describe("wraps & second lock", () => {
    test("wraps store only with placed batch, for current epoch & active wrapKeys (including open auto invite until exp), and once", async () => {
      const { w, list, head } = await started();
      const [phone, pool] = await newKeys(2) as [Key, Key];
      await w.claim(list, phone);
      const added = await chain(list, head, [[w.owner, await deviceOf(phone, list)]], w.seconds());
      expect([errAt(await w.place(list, added.texts, [{ epoch: 0, member: phone.enc, wrap: WRAP(2) }, { epoch: 0, member: (await newKey()).enc, wrap: WRAP(3) }])), w.acct()?.entries.length, (await w.wraps(list, phone.enc)).body.wraps])
        .toEqual([["400 wrap_invalid", 1], 1, []]);
      expect([(await w.place(list, added.texts, [{ epoch: 0, member: phone.enc, wrap: WRAP(2) }, { epoch: 0, member: phone.enc, wrap: WRAP(4) }])).status, (await w.wraps(list, phone.enc)).body.wraps])
        .toEqual([200, [{ epoch: 0, wrap: WRAP(2) }]]);
      const removal = await chain(list, added.head, [[w.owner, removeOf(phone)], [w.owner, epochOf(0)]], w.seconds());
      expect([refusal(await w.place(list, removal.texts, [{ epoch: 1, member: phone.enc, wrap: WRAP(5) }])), refusal(await w.place(list, removal.texts, [{ epoch: 0, member: w.owner.enc, wrap: WRAP(5) }])),
        (await w.place(list, removal.texts, [{ epoch: 1, member: w.owner.enc, wrap: WRAP(6) }])).status, refusal(await w.call("GET", `/v2/lists/${list}/wraps`, undefined, w.token))])
        .toEqual(["400 wrap_invalid", "400 wrap_invalid", 200, "400 invalid_request"]);
      const expectedWraps = [{ epoch: 0, wrap: WRAP(1) }, { epoch: 1, wrap: WRAP(6) }];
      const pc = await w.listPc();
      expect([(await w.wraps(list, w.owner.enc)).body.wraps, (await w.pcCall(pc, "/v2/pc/list/wraps", { list, member: w.owner.enc })).body.wraps, refusal(await w.pcCall(machine(), "/v2/pc/list/wraps", { list, member: w.owner.enc }))])
        .toEqual([expectedWraps, expectedWraps, "404 not_found"]);

      const { w: w2, list: l2, head: h2 } = await started();
      const invited = await w2.append(l2, h2, [[w2.owner, inviteOf(pool, w2.seconds() + 60)]], [{ epoch: 0, member: pool.key, wrap: WRAP(3) }]);
      w2.tick(61_000);
      const p2 = await newKey();
      await w2.claim(l2, p2);
      const later = await chain(l2, invited.head, [[w2.owner, await deviceOf(p2, l2, false, undefined, null)]], w2.seconds());
      expect([errAt(await w2.place(l2, later.texts, [{ epoch: 0, member: pool.key, wrap: WRAP(4) }])), (await w2.place(l2, later.texts, [{ epoch: 0, member: p2.enc, wrap: WRAP(4) }])).status]).toEqual([["400 wrap_invalid", 0], 200]);
    });

    test("device claim lifecycle, claim card/auth/takeover rules, and new-PC listing in a list account", async () => {
      const { w, list, head } = await started({ opensAll: true });
      const [phone, tablet, next] = await newKeys(3) as [Key, Key, Key];
      const added = await chain(list, head, [[w.owner, await deviceOf(phone, list)]], w.seconds());
      expect(errAt(await w.place(list, added.texts))).toEqual(["403 not_claimed", 0]);
      const claimed = await w.claim(list, phone, w.tok());
      expect([claimed.body, w.acct()?.claims.map((c) => c.key), (await w.claims(list)).body.claims])
        .toEqual([{ now: w.seconds(), key: phone.key, until: Math.floor((T0 + LIST_CLAIM_MS) / 1000) }, [phone.key], [{ key: phone.key, enc: phone.enc, card: expect.any(String), until: claimed.body.until! }]]);
      w.tick(LIST_CLAIM_MS + 1000);
      expect([refusal(await w.place(list, added.texts)), (await w.claims(list)).body.claims]).toEqual(["403 not_claimed", []]);
      const fresh = w.tok();
      expect([(await w.claim(list, phone, fresh)).status, (await w.call("POST", "/v1/signout", undefined, fresh)).status, refusal(await w.place(list, added.texts)),
        (await w.claim(list, phone, w.tok())).status, (await w.place(list, added.texts)).status, (await w.claims(list)).body.claims]).toEqual([200, 204, "403 not_claimed", 200, 200, []]);
      const rotated = await chain(list, added.head, [[w.owner, await deviceOf(next, list, true)]], w.seconds());
      expect([refusal(await w.place(list, rotated.texts)), (await w.claim(list, next, w.tok())).status, (await w.place(list, rotated.texts)).status]).toEqual(["403 not_claimed", 200, 200]);

      const { w: w2, list: l2 } = await started({ opensAll: true });
      for (const [ans, expected] of [
        [await w2.claim(l2, phone, w2.token, { card: await cardOf(tablet, l2) }), "400 card_invalid"],
        [await w2.claim(l2, phone, w2.token, { card: await cardOf(phone, l2, "ab".repeat(32)) }), "400 card_invalid"],
        [await w2.claim(l2, phone, w2.devTok()), "403 own_sign_in_required"],
        [await w2.call("POST", `/v2/lists/${l2}/claims`, { key: phone.key, enc: phone.enc }, w2.token), "400 invalid_request"],
      ] as const) expect(refusal(ans)).toBe(expected);
      const reg = await newKey();
      const stale = w2.staleSignIn(reg);
      const kp = await w2.keyProof(stale, reg, "list-claim", l2, phone.key);
      expect([refusal(await w2.claim(l2, phone, stale)), (await w2.claim(l2, phone, stale, { key_proof: kp })).status, refusal(await w2.claim(l2, phone, stale, { key_proof: kp }))]).toEqual(["403 session_not_fresh", 200, "400 challenge_invalid"]);
      const other = w2.tok();
      w2.tick(1000);
      expect([(await w2.claim(l2, tablet, other)).status, (await w2.claims(l2)).body.claims?.map((c) => c.key), (await w2.claim(l2, phone, other)).status, (await w2.claims(l2)).body.claims?.map((c) => c.key),
        refusal(await w2.claim(l2, phone, other, { card: "A".repeat(85) })), refusal(await w2.call("POST", `/v2/lists/${l2}/claims`, { key: "nokey", enc: phone.enc, card: await cardOf(phone, l2) }, other))])
        .toEqual([200, [phone.key, tablet.key], 200, [phone.key], "400 invalid_request", "400 invalid_request"]);

      // listing a new PC in a list account always requires fresh sign-in or key proof
      const w3 = await world();
      w3.service.listProofRequired = false;
      const put = (pc: Machine, bearer: string, more: Record<string, unknown> = {}) => w3.call("PUT", `/v1/pcs/${pc.serverId}`, { label: "tower", public_key: pc.endpoint, relay: "wss://relay.test", ...more }, bearer);
      const reg3 = await newKey();
      const old = w3.staleSignIn(reg3);
      expect((await put(machine(), old)).status).toBe(200);
      expect((await w3.create({ entry: (await sign(w3.owner, AT0, genesisOf(w3.owner), w3.seconds())).text }, w3.tok())).status).toBe(201);
      const freshPc = machine();
      expect([refusal(await put(freshPc, old)), w3.service.pcs(ACCOUNT).some((row) => row.server_id === freshPc.serverId)]).toEqual(["403 session_not_fresh", false]);
      w3.service.opensAll = true;
      expect([(await put(freshPc, old, { key_proof: await w3.keyProof(old, reg3, "list", freshPc.serverId) })).status, (await put(freshPc, old)).status, (await put(machine(), w3.devTok())).status]).toEqual([200, 200, 200]);
    });

    test("pc post lifecycle, number-comparison attempt flow & rate limit, and join PC-route/redeem lock", async () => {
      const { w, list, head } = await started();
      const [pc, [key, otherKey]] = [machine(), await newKeys(2) as [Key, Key]];
      expect(refusal(await w.postKeys(pc, list, key))).toBe("404 not_found");
      await w.listPc(pc);
      expect(refusal(await w.postKeys(pc, list, key, { card: await cardOf(key, list) }))).toBe("400 card_invalid");
      const added = await chain(list, head, [[w.owner, await pcOf(key, list, pc.endpoint)]], w.seconds());
      const open = (body: Record<string, unknown> = {}) => w.call("POST", `/v2/lists/${list}/posts/${pc.endpoint}/attempt`, { key: key.key, adder: w.owner.key, commitment: NONCE(1), ...body }, w.token);
      const atPc = (body: Record<string, unknown> = {}) => w.pcCall(pc, "/v2/pc/list/attempt", { list, ...body });
      expect([errAt(await w.place(list, added.texts)), refusal(await open())]).toEqual([["403 not_posted", 0], "409 post_changed"]);
      const posted = await w.postKeys(pc, list, key);
      expect([w.acct()?.posts.map((p) => [p.endpoint, p.key]), posted.body, (await w.posts(list)).body.posts, (await atPc()).body.attempt])
        .toEqual([[[pc.endpoint, key.key]], { now: w.seconds(), endpoint: pc.endpoint, key: key.key, until: Math.floor((T0 + LIST_CLAIM_MS) / 1000) },
          [{ endpoint: pc.endpoint, server_id: pc.serverId, key: key.key, enc: key.enc, card: expect.any(String), until: posted.body.until!, attempt: null }], null]);
      expect((await open()).body).toMatchObject({ endpoint: pc.endpoint, key: key.key, attempt: { adder: w.owner.key, commitment: NONCE(1), nonce: null, reveal: null } });
      expect([refusal(await open({ reveal: NONCE(9) })), refusal(await atPc({ commitment: NONCE(1) })), refusal(await atPc({ commitment: NONCE(2), nonce: NONCE(5) })),
        (await atPc({ commitment: NONCE(1), nonce: NONCE(5) })).body.attempt, (await atPc({ commitment: NONCE(1), nonce: NONCE(5) })).status, refusal(await atPc({ commitment: NONCE(1), nonce: NONCE(6) })),
        (await open({ commitment: NONCE(1), reveal: NONCE(9) })).body.attempt, (await open({ commitment: NONCE(1), reveal: NONCE(9) })).status, refusal(await open({ commitment: NONCE(1), reveal: NONCE(8) })),
        (await w.posts(list)).body.posts?.[0]])
        .toEqual(["409 attempt_changed", "400 invalid_request", "409 attempt_changed", expect.objectContaining({ nonce: NONCE(5) }), 200, "409 attempt_changed",
          { adder: w.owner.key, commitment: NONCE(1), nonce: NONCE(5), reveal: NONCE(9) }, 200, "409 attempt_changed", expect.objectContaining({ attempt: expect.objectContaining({ reveal: NONCE(9) }) })]);
      expect([(await w.postKeys(pc, list, key)).status, (await atPc()).body.attempt, (await w.postKeys(pc, list, otherKey)).status, (await atPc()).body.attempt, refusal(await open())])
        .toEqual([200, expect.objectContaining({ reveal: NONCE(9) }), 200, null, "409 post_changed"]);
      expect((await w.postKeys(pc, list, key)).status).toBe(200);
      for (let i = 2; i <= 6; i++) expect((await open()).status).toBe(200);
      const spent = await open();
      expect([refusal(spent), spent.headers.get("retry-after"), refusal(await open({ commitment: NONCE(3) })),
        refusal(await w.call("POST", `/v2/lists/${list}/posts/${pc.endpoint}/attempt`, { key: key.key, adder: w.owner.key, commitment: "short" }, w.token)),
        refusal(await w.pcCall(machine(), "/v2/pc/list/attempt", { list })), (await atPc()).body.attempt !== null])
        .toEqual(["429 attempts_spent", "600", "429 attempts_spent", "400 invalid_request", "404 not_found", true]);
      w.tick(LIST_CLAIM_MS + 1000);
      expect([refusal(await w.place(list, added.texts)), (await w.postKeys(pc, list, key)).status, (await atPc()).body.attempt, (await w.delPc(pc, w.tok())).status, refusal(await w.place(list, added.texts))])
        .toEqual(["403 not_posted", 200, null, 204, "403 not_posted"]);
      await w.listPc(pc, w.tok());
      expect([(await w.place(list, added.texts)).status, (await w.posts(list)).body.posts]).toEqual([200, []]);

      const { w: w2, list: l2, head: h2 } = await started();
      const [pool, pcKey, spare] = await newKeys(3) as [Key, Key, Key];
      const invited = await w2.append(l2, h2, [[w2.owner, inviteOf(pool, w2.seconds() + 600)]]);
      const jPc = await w2.listPc(machine(), w2.devTok());
      const joined = await chain(l2, invited.head, [[pool, await joinOf(pcKey, l2, jPc.endpoint, pool)]], w2.seconds());
      expect([errAt(await w2.pcCall(jPc, "/v2/pc/list/entries", { list: l2, entries: joined.texts })), errAt(await w2.place(l2, joined.texts)),
        refusal(await w2.pcCall(machine(), "/v2/pc/list/entries", { list: l2, entries: joined.texts })), refusal(await w2.pcCall(machine(), "/v2/pc/list/entries", { list: l2, entries: ["x.y"] }))])
        .toEqual([["403 not_redeemed", 0], ["403 pc_proof_required", 0], "404 not_found", "404 not_found"]);
      expect((await w2.delPc(jPc, w2.tok())).status).toBe(204);
      await w2.redeem(jPc, pool);
      expect((await w2.delPc(jPc, w2.tok())).status).toBe(204);
      await w2.listPc(jPc, w2.devTok());
      expect(errAt(await w2.pcCall(jPc, "/v2/pc/list/entries", { list: l2, entries: joined.texts }))).toEqual(["403 not_listed", 0]);
      expect((await w2.delPc(jPc, w2.tok())).status).toBe(204);
      await w2.listPc(jPc, w2.tok());
      expect((await w2.pcCall(jPc, "/v2/pc/list/entries", { list: l2, entries: joined.texts })).body).toMatchObject({ head: joined.head, placed: 1 });
      const again = await w2.append(l2, joined.head, [[w2.owner, inviteOf(spare, w2.seconds() + 600, true, 1, null)]]);
      const second = await chain(l2, again.head, [[spare, await joinOf(await newKey(), l2, machine().endpoint, spare, null)]], w2.seconds());
      const invBatch = await chain(l2, again.head, [[w2.owner, await w2.inv()]], w2.seconds());
      expect([refusal(await w2.pcCall(jPc, "/v2/pc/list/entries", { list: l2, entries: second.texts })), refusal(await w2.pcCall(jPc, "/v2/pc/list/entries", { list: l2, entries: ["x.y"] })),
        refusal(await w2.pcCall(jPc, "/v2/pc/list/entries", { list: l2, entries: invBatch.texts }))]).toEqual(["403 pc_proof_required", "400 entry_malformed", "403 sign_in_required"]);
    });
  });

  describe("the account service review's reproducing cases (PR 73) the fake refuses too", () => {
    test("R1, R1b, R1c: device-code listings never lock a pc entry or join without own-sign-in Add or redeem", async () => {
      for (const age of [0, 120 * MINUTE]) {
        const { w, list, head } = await started({ opensAll: true });
        const a = await w.addPc(list, head);
        const tokenA = w.devTok();
        w.tick(age);
        const [machineB, keyB] = [await w.listPc(machine(), tokenA), await newKey()];
        expect((await w.postKeys(machineB, list, keyB)).status).toBe(200);
        const entry = await chain(list, a.head, [[a.key, await pcOf(keyB, list, machineB.endpoint)]], w.seconds());
        const wraps = [{ epoch: 0, member: keyB.enc, wrap: WRAP(5) }];
        expect([errAt(await w.pcCall(a.pc, "/v2/pc/list/entries", { list, entries: entry.texts, wraps })), refusal(await w.place(list, entry.texts, wraps, tokenA)), w.acct()?.head,
          (await w.call("POST", `/v1/pcs/${machineB.serverId}/admit`, {}, w.tok())).status, (await w.pcCall(a.pc, "/v2/pc/list/entries", { list, entries: entry.texts, wraps })).status])
          .toEqual([["403 not_posted", 0], "403 own_sign_in_required", a.head, age === 0 ? 200 : 409, age === 0 ? 200 : 403]);
      }
      const { w, list, head } = await started();
      const pool = await newKey();
      const invited = await w.append(list, head, [[w.owner, inviteOf(pool, w.seconds() + 600)]]);
      const q = await w.listPc(machine(), w.devTok());
      const join = await chain(list, invited.head, [[pool, await joinOf(await newKey(), list, q.endpoint, pool)]], w.seconds());
      expect([errAt(await w.pcCall(q, "/v2/pc/list/entries", { list, entries: join.texts })), w.acct()?.head]).toEqual([["403 not_redeemed", 0], invited.head]);
    });

    test("R2, R2b, R3: removal counter replay safety and epoch_not_needed / epoch_no_use gates", async () => {
      const { w, list, head } = await started();
      const d1 = await w.addDevice(list, head);
      const d2 = await w.addDevice(list, d1.head);
      const d3 = await w.addDevice(list, d2.head);
      const removals = () => w.counted(`removals:${w.owner.key}:${ACCOUNT}`);
      const requests = () => w.counted(`requests:${ACCOUNT}`);
      const bare = await w.append(list, d3.head, [[w.owner, removeOf(d1.key)]]);
      const pair = await w.append(list, bare.head, [[w.owner, removeOf(d2.key)], [w.owner, epochOf(0)]]);
      const [typed, own] = [w.devTok(), w.tok()];
      const answers = new Set<string>();
      for (const batch of [bare.texts, pair.texts.slice(1), pair.texts]) {
        for (let i = 0; i < 10; i++) { const by = i % 2 === 0 ? typed : own; const ans = await w.place(list, batch, undefined, by); answers.add(`${by === typed ? "device code" : "own"}: ${ans.status} ${ans.body.error?.code ?? `placed ${ans.body.placed}`}`); }
      }
      const next = await chain(list, pair.head, [[w.owner, removeOf(d3.key)]], w.seconds());
      expect([[...answers].sort(), refusal(await w.place(list, next.texts, undefined, typed)), removals()]).toEqual([["device code: 403 own_sign_in_required", "own: 200 placed 0"], "403 own_sign_in_required", 2]);
      const before = requests();
      const refused = await w.tryAppend(list, pair.head, [[w.owner, removeOf(d3.key)], [w.owner, epochOf(1)], [w.owner, epochOf(2)]]);
      expect([refused.body.error?.reason, removals(), requests(), (await w.place(list, next.texts)).status, removals(), requests()]).toEqual(["epoch_not_needed", 2, before + 1, 200, 3, before + 1]);
      await w.append(list, next.head, [[w.owner, epochOf(1)]]);
      expect([removals(), requests()]).toEqual([3, before + 2]);

      // R3
      const { w: w3, list: l3, head: h3 } = await started();
      const a = await w3.addPc(l3, h3);
      const send = (texts: readonly string[]) => w3.pcCall(a.pc, "/v2/pc/list/entries", { list: l3, entries: texts });
      const flood = await chain(l3, a.head, Array.from({ length: 16 }, (_, i) => [a.key, epochOf(i)] as const), w3.seconds());
      for (const ans of [await send(flood.texts), await send(flood.texts.slice(0, 1)), await w3.place(l3, flood.texts.slice(0, 1))]) expect(errInfo(ans)).toEqual(["400 entry_refused", 0, "service", "epoch_not_needed"]);
      const phone = await w3.addDevice(l3, a.head);
      expect(errReason(await send((await chain(l3, phone.head, [[a.key, removeOf(phone.key)], [a.key, epochOf(0)], [a.key, epochOf(1)]], w3.seconds())).texts))).toEqual(["400 entry_refused", 2, "epoch_not_needed"]);
      const once = await chain(l3, phone.head, [[a.key, removeOf(phone.key)], [a.key, epochOf(0)]], w3.seconds());
      expect([(await send(once.texts)).status, (await send((await chain(l3, once.head, [[a.key, epochOf(1)]], w3.seconds())).texts)).body.error?.reason]).toEqual([200, "epoch_not_needed"]);
      const pool = await newKey();
      const invited = await w3.append(l3, once.head, [[w3.owner, inviteOf(pool, w3.seconds() + 60, true, 1, sealed(1))]]);
      const other = await w3.addDevice(l3, invited.head, sealed(1));
      w3.tick(2 * MINUTE);
      expect(errInfo(await send((await chain(l3, other.head, [[a.key, epochOf(1)]], w3.seconds())).texts))).toEqual(["400 entry_refused", 0, "service", "epoch_no_use"]);
      const gone = await chain(l3, other.head, [[a.key, removeOf(other.key)], [a.key, epochOf(1)]], w3.seconds());
      expect((await send(gone.texts)).status).toBe(200);
      const end = await chain(l3, gone.head, [[a.key, removeOf(pool)], [a.key, epochOf(2)]], w3.seconds());
      expect((await send(end.texts)).status).toBe(200);
      await w3.addDevice(l3, end.head, null);
    });

    test("R4, R5, R7, R9, R10, R11, R12, R13, R14: opacity, atomicity, timestamps, reveals, proofs, and cross-account isolation", async () => {
      const { w, list, head } = await started({ opensAll: true });
      const phone = await w.addDevice(list, head);
      // R4 & R13
      const [outsider, invKey] = [machine(), await newKey()];
      const fake = await sign(invKey, { seq: 40, list, prev: "0".repeat(64) }, await joinOf(await newKey(), list, outsider.endpoint, invKey), w.seconds());
      const atHead = await chain(list, phone.head, [[invKey, await joinOf(await newKey(), list, outsider.endpoint, invKey)]], w.seconds());
      for (const batch of [[fake.text], atHead.texts, ["no entry"]]) {
        const ans = await w.pcCall(outsider, "/v2/pc/list/entries", { list, entries: batch });
        expect([ans.status, ans.body.error]).toEqual([404, { code: "not_found", message: "Unknown request" }]);
      }
      expect([refusal(await w.pcCall(outsider, "/v2/pc/list/entries", { list: "0".repeat(64), entries: [fake.text] })),
        refusal(await w.pcCall(outsider, "/v2/pc/list/keys", { list, key: (await newKey()).key, enc: (await newKey()).enc, card: "A".repeat(86) }))]).toEqual(["404 not_found", "404 not_found"]);

      // R7
      const far = w.seconds() + 10 * 365 * 86400;
      for (const ans of [await w.tryAppend(list, phone.head, [[w.owner, removeOf(phone.key)]], undefined, w.token, far), await w.tryAppend(list, phone.head, [[w.owner, await w.inv(900)]], undefined, w.token, w.seconds() + 11 * 60)]) {
        expect(errInfo(ans)).toEqual(["400 entry_refused", 0, "service", "issued_at_ahead"]);
      }
      await w.append(list, phone.head, [[w.owner, await w.inv(900)]], undefined, w.token, w.seconds() + 9 * 60);
      const first2 = await newKey();
      const futureGen = await sign(first2, AT0, { ...genesisOf(first2, "acct_2"), sealed: null } as ListKind, far);
      expect([errReason(await w.create({ entry: futureGen.text }, w.tok("acct_2"))), w.acct("acct_2")]).toEqual([["400 entry_refused", 0, "issued_at_ahead"], null]);

      // R9, R12, R14
      const [rPc, staleCopied] = [machine(), w.tok()];
      const attemptPath = `/v2/lists/${list}/posts/${rPc.endpoint}/attempt`;
      w.tick(120 * MINUTE);
      for (let i = 0; i < 8; i++) expect(refusal(await w.call("POST", attemptPath, { key: (await newKey()).key, adder: (await newKey()).key, commitment: NONCE(i + 1) }, staleCopied))).toBe("409 post_changed");
      expect(w.counted(`list_attempts:${rPc.endpoint}:${ACCOUNT}`)).toBe(0);
      await w.listPc(rPc, w.tok());
      const keys = await newKey();
      expect((await w.postKeys(rPc, list, keys)).status).toBe(200);
      for (let i = 0; i < 8; i++) expect((await w.call("POST", attemptPath, { key: (await newKey()).key, adder: w.owner.key, commitment: NONCE(i + 1) }, staleCopied)).status).toBe(409);
      const attBody = { key: keys.key, adder: w.owner.key, commitment: NONCE(9) };
      const otherTok = w.tok();
      expect([(await w.call("POST", attemptPath, attBody, w.tok())).status, w.counted(`list_attempts:${rPc.endpoint}:${ACCOUNT}`),
        (await w.pcCall(rPc, "/v2/pc/list/attempt", { list, commitment: NONCE(9), nonce: NONCE(2) })).status,
        (await w.call("POST", attemptPath, { ...attBody, reveal: NONCE(3) }, w.tok())).status,
        refusal(await w.call("POST", attemptPath, { ...attBody, reveal: NONCE(4) }, otherTok)),
        (await w.call("POST", attemptPath, { ...attBody, reveal: NONCE(3) }, otherTok)).body.attempt,
        (await w.pcCall(rPc, "/v2/pc/list/attempt", { list })).body.attempt,
        refusal(await w.create({ entry: (await sign(w.owner, AT0, genesisOf(w.owner), w.seconds())).text }, staleCopied))])
        .toEqual([200, 1, 200, 200, "409 attempt_changed", expect.objectContaining({ reveal: NONCE(3) }), expect.objectContaining({ nonce: NONCE(2), reveal: NONCE(3) }), "409 list_exists"]);

      // R11
      const { w: w11, list: l11, head: h11 } = await started({ opensAll: true });
      const a = await w11.addPc(l11, h11);
      const [reg, pool, dev] = await newKeys(3) as [Key, Key, Key];
      const copied = w11.staleSignIn(reg);
      w11.tick(110 * MINUTE);
      const signed = await chain(l11, a.head, [[a.key, inviteOf(pool, w11.seconds() + 600)]], w11.seconds());
      await w11.claim(l11, dev, w11.tok());
      const plain = await chain(l11, a.head, [[w11.owner, await deviceOf(dev, l11)]], w11.seconds());
      const pf = (purpose: string, slot: string) => w11.keyProof(copied, reg, purpose as PcAddPurpose, "", slot);
      expect([
        refusal(await w11.place(l11, signed.texts, undefined, copied)), w11.acct()?.head,
        errReason(await w11.tryAppend(l11, a.head, [[w11.owner, await w11.inv()], [w11.owner, await w11.inv()]], undefined, w11.tok())),
        refusal(await w11.call("POST", `/v2/lists/${l11}/entries`, { entries: plain.texts, key_proof: await pf("invite-auto", pool.key) }, w11.tok())),
        refusal(await w11.call("POST", `/v2/lists/${l11}/entries`, { entries: signed.texts, key_proof: await pf("invite", pool.key) }, copied)),
        refusal(await w11.call("POST", `/v2/lists/${l11}/entries`, { entries: signed.texts, key_proof: await pf("invite-auto", dev.key) }, copied)),
        (await w11.call("POST", `/v2/lists/${l11}/entries`, { entries: signed.texts, key_proof: await pf("invite-auto", pool.key) }, copied)).status,
      ]).toEqual(["403 session_not_fresh", a.head, ["400 entry_refused", 1, "invite_alone"], "400 invalid_request", "403 session_not_fresh", "403 session_not_fresh", 200]);

      // R5 & R10
      const { w: w5, list: l5, head: h5 } = await started();
      const [p5, gone, yOwner, who] = await newKeys(4) as [Key, Key, Key, Key];
      expect((await w5.claim(l5, p5, w5.tok())).status).toBe(200);
      const f1 = await sign(w5.owner, { seq: h5.seq + 1, list: l5, prev: h5.hash }, await deviceOf(p5, l5), w5.seconds());
      const f2 = await sign(w5.owner, { seq: f1.head.seq + 1, list: l5, prev: f1.head.hash }, await w5.inv(4000), w5.seconds() + 3600);
      expect(errReason(await w5.place(l5, [f1.text, f2.text], [{ epoch: 0, member: p5.enc, wrap: WRAP(2) }]))).toEqual(["400 entry_refused", 1, "issued_at_ahead"]);
      const held = w5.acct()!;
      expect([held.entries.length, held.wraps.length, held.claims.length]).toEqual([1, 1, 1]);
      await w5.claim(l5, gone);
      const addGone = await w5.append(l5, h5, [[w5.owner, await deviceOf(gone, l5)]]);
      await w5.append(l5, addGone.head, [[w5.owner, removeOf(gone)], [w5.owner, epochOf(0)], [w5.owner, await deviceOf(p5, l5, false, undefined, sealed(1))]]);
      const yToken = w5.tok("acct_2");
      const yGenesis = await sign(yOwner, AT0, genesisOf(yOwner, "acct_2"), w5.seconds());
      const y = (await w5.create({ entry: yGenesis.text }, yToken)).body.list as string;
      const pc = await w5.listPc();
      expect([refusal(await w5.postKeys(pc, y, who)), (await w5.postKeys(pc, l5, who)).status,
        refusal(await w5.tryAppend(y, yGenesis.head, [[yOwner, await pcOf(who, y, pc.endpoint)]], undefined, yToken)), refusal(await w5.log(y)), refusal(await w5.claims(y))])
        .toEqual(["404 not_found", 200, "403 not_posted", "404 not_found", "404 not_found"]);
    });
  });

  describe("tamper mode: each lie is served", () => {
    async function told() {
      const { w, list, head, first } = await started();
      const [phone, phoneToken] = [await newKey(), w.tok()];
      await w.claim(list, phone, phoneToken);
      const placed = await w.append(list, head, [[w.owner, await w.inv()], [w.owner, await deviceOf(phone, list)]], [{ epoch: 0, member: phone.enc, wrap: WRAP(2) }]);
      const more = await w.append(list, placed.head, [[w.owner, await w.inv()]]);
      return { w, list, all: [first, ...placed.texts, ...more.texts], head: more.head, phone, phoneToken };
    }

    test.each([
      ["inject, wraps, flipEntry, and flipWrap", async () => {
        const { w, list, all, head, phone } = await told();
        const [stranger, invited] = await newKeys(2) as [Key, Key];
        const injected = await chain(list, head, [[stranger, inviteOf(invited, w.seconds() + 600)]], w.seconds());
        w.service.tamperList(list, { inject: injected.texts });
        const served = await w.log(list);
        const replayed = await replayList(served.body.entries!, 1, { saved: null });
        expect([served.body.entries, served.body.head, replayed.stopped, replayed.member?.state.signers[stranger.key], replayed.member?.state.signers[invited.key], replayed.member?.state.invites[invited.key], w.acct()?.entries])
          .toEqual([[...all, ...injected.texts], injected.head, null, undefined, undefined, undefined, all]);
        w.service.untamperList(list);
        w.service.tamperList(list, { wraps: [{ epoch: 0, member: phone.enc, wrap: WRAP(66) }] });
        expect((await w.wraps(list, phone.enc)).body.wraps).toEqual([{ epoch: 0, wrap: WRAP(66) }]);
        w.service.untamperList(list);
        w.service.tamperList(list, { flipEntry: { seq: 2 }, flipWrap: { member: phone.enc, epoch: 0, byte: 0 } });
        const flipped = await w.log(list);
        const stopped = (await replayList(flipped.body.entries!, 1, { saved: null })).stopped;
        const wrap = (await w.wraps(list, phone.enc)).body.wraps![0]!.wrap;
        expect([flipped.body.entries?.filter((t, i) => t !== all[i]).length, stopped?.seq, ["signature_invalid", "entry_malformed"].includes(stopped?.code ?? ""),
          Array.from(fromBase64Url(wrap)).filter((b, i) => b !== fromBase64Url(WRAP(2))[i]).length]).toEqual([1, 2, true, 1]);
      }],
      ["withholdAfter (scoped & global) and head tampering", async () => {
        const { w, list, all, head, phoneToken } = await told();
        w.service.tamperList(list, { reader: { token: phoneToken }, withholdAfter: 1 });
        const lied = await w.log(list, "", phoneToken);
        const pc = await w.listPc();
        w.service.tamperList(list, { reader: { server_id: pc.serverId }, withholdAfter: 2 });
        expect([lied.body.entries, lied.body.head?.seq, lied.body.more, (await w.mine(phoneToken)).body.head?.seq, (await w.log(list)).body.entries,
          ((await w.pull(pc)).list as { head: ListPlace }).head.seq, (await w.pcCall(pc, "/v2/pc/list/log", { list })).body.entries])
          .toEqual([all.slice(0, 2), 1, false, 1, all, 2, all.slice(0, 3)]);
        w.service.untamperList(list);
        const member = (await replayList(all, 1, { saved: null })).member!;
        w.service.tamperList(list, { withholdAfter: 1 });
        const served = await w.log(list, "?after=3");
        const shown = await shownList(member, { after: 3, entries: served.body.entries!, head: served.body.head! });
        expect([(await w.log(list)).body.entries, served.body.entries, served.body.head?.seq, shown.member.entries, shown.stuck]).toEqual([all.slice(0, 2), [], 1, all, false]);
        w.service.untamperList(list);
        const beyond = { seq: head.seq + 5, hash: "ab".repeat(32) };
        w.service.tamperList(list, { head: beyond });
        const high = await w.log(list);
        expect([high.body.entries, high.body.head, high.body.more, (await w.mine()).body.head]).toEqual([all, beyond, false, beyond]);
        w.service.untamperList(list);
        w.service.tamperList(list, { head: { seq: 1, hash: entryHash(entryFromText(all[1]!).body) } });
        expect([(await w.mine()).body.head?.seq, (await w.log(list)).body.entries]).toEqual([1, all]);
      }],
      ["fork, pages, listId, and answerList", async () => {
        const { w, list, all, head, phoneToken } = await told();
        const ours = await w.append(list, head, [[w.owner, await w.inv()]]);
        const theirs = await chain(list, head, [[w.owner, await w.inv()]], w.seconds());
        w.service.tamperList(list, { reader: { token: phoneToken }, fork: theirs.texts });
        const [toPhone, toOwner] = [await w.log(list, "", phoneToken), await w.log(list)];
        expect([toPhone.body.entries, toPhone.body.head, toOwner.body.entries, toOwner.body.head]).toEqual([[...all, ...theirs.texts], theirs.head, [...all, ...ours.texts], ours.head]);
        for (const entries of [toPhone.body.entries!, toOwner.body.entries!]) expect((await replayList(entries, 1, { saved: null })).stopped).toBeNull();
        w.service.untamperList(list);
        w.service.tamperList(list, { pages: [0, 2] });
        const pages: (readonly string[])[] = [];
        for (let after: number | null = null, more = true; more;) { const p: Called = await w.log(list, after === null ? "" : `?after=${after}`); pages.push(p.body.entries!); after = (after ?? -1) + p.body.entries!.length; more = p.body.more!; }
        expect([pages.map((p) => p.length), pages.flat()]).toEqual([[1, 2, 2], [...all, ...ours.texts]]);
        w.service.untamperList(list);
        const pc = await w.listPc();
        const wrong = OPENS(9);
        w.service.tamperList(list, { listId: wrong });
        expect([(await w.mine()).body.list, (await w.pcCall(pc, "/v2/pc/list", { account: ACCOUNT })).body.list, ((await w.pull(pc)).list as { id: string }).id, (await w.log(list)).body.list, w.acct()?.id]).toEqual([wrong, wrong, wrong, list, list]);
        w.service.untamperList(list);
        const stranger = await newKey();
        const foreign = await sign(stranger, AT0, genesisOf(stranger, "acct_2"), w.seconds());
        const made = await w.create({ entry: foreign.text }, w.tok("acct_2"));
        w.service.tamperList(list, { answerList: made.body.list as string });
        const served = await w.log(list);
        expect([served.body.list, served.body.entries, (await w.mine()).body.list, (await replayList(served.body.entries!, 1, { saved: null, given: list })).stopped?.code]).toEqual([list, [foreign.text], made.body.list, "list_mismatch"]);
      }],
      ["headMoved, dropWraps, rebuilding, and stopped", async () => {
        const { w, list, head } = await told();
        w.service.tamperList(list, { headMoved: true });
        const batch = await chain(list, head, [[w.owner, await w.inv()]], w.seconds());
        for (let i = 0; i < 3; i++) { const r = await w.place(list, batch.texts); expect([refusal(r), r.body.error?.head]).toEqual(["409 head_moved", head]); }
        expect(w.acct()?.head).toEqual(head);
        w.service.untamperList(list);
        w.service.tamperList(list, { dropWraps: true });
        const tablet = await newKey();
        await w.claim(list, tablet);
        const added = await w.append(list, head, [[w.owner, await deviceOf(tablet, list)]], [{ epoch: 0, member: tablet.enc, wrap: WRAP(3) }]);
        expect([w.acct()?.head, (await w.wraps(list, tablet.enc)).body.wraps, w.acct()?.wraps.some((r) => r.member === tablet.enc)]).toEqual([added.head, [], false]);
        w.service.untamperList(list);
        const [confirmed, pcRow] = [await w.listPc(), await w.addPc(list, added.head)];
        expect((await w.delPc(pcRow.pc, w.tok())).status).toBe(204);
        const nextBatch = await chain(list, pcRow.head, [[w.owner, await w.inv()]], w.seconds());
        w.service.tamperList(list, { rebuilding: true });
        const busy = await w.place(list, nextBatch.texts);
        expect([refusal(busy), busy.headers.get("retry-after"), refusal(await w.pcCall(pcRow.pc, "/v2/pc/list/log", { list })), (await w.pcCall(confirmed, "/v2/pc/list/log", { list })).status])
          .toEqual(["503 list_rebuilding", "1", "503 list_rebuilding", 200]);
        w.service.untamperList(list);
        w.service.tamperList(list, { stopped: true });
        expect([refusal(await w.place(list, nextBatch.texts)), refusal(await w.pcCall(pcRow.pc, "/v2/pc/list", { account: ACCOUNT }))]).toEqual(["503 list_stopped", "503 list_stopped"]);
        w.service.untamperList(list);
        expect((await w.place(list, nextBatch.texts)).status).toBe(200);
      }],
    ])("%s", async (_name, run) => { await run(); });
  });

  describe("S2: the link, the snapshot, one invite, wraps with no entry (D11)", () => {
    test("D11.2's vector & link validation across genesis, claim, /links, link_taken, rotation, and removed-key drop", async () => {
      const vector = {
        account: "TEST-ONLY-account", list: "1e02680cc5e01ec2c5c7ebaf0a37a1007dd79352492b040879f664cfc142d54c",
        key: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE5lhuexKpDRsxAK4WTOjTQTjBurzk0iGngvCpNGetUiwtppuB-SgVWvMwkHCQe6FNPoAzLJZntcFyjzv0sk82Bg",
        device: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEVMfhqT7llP9gRR8DB4RLbsL-kQmlkQnKxvJUV6DKvpBKDyennnEbD6f1HOM687iSzBnjcltJ9OLFSM_Tcbr2rw",
      };
      const member = canonicalBase64Url("kCfnXvVzpgmrcZ2AnxdsTl2XM_JV-2xWQwnmfQ1eUtA1VqiFxWFChAUe5Lu5FBdWFK_EpbV637LNW0pE77Grig")!;
      const device = canonicalBase64Url("aqWL_uCE1CQy0sJiiBk_kzmmjM8Z-r6OY0uM9wxp5sGJ1we7IeDKSmjqkZm6_-iS-qhVAgbuFy4kdQhat4eCQg")!;
      const bytes = linkBytes(vector);
      expect([bytes.length, bytesToHex(bytes.slice(0, 16)), await verifySignature(bytes, member, vector.key), await verifySignature(bytes, device, vector.device),
        await verifySignature(bytes, member, vector.device), await verifySignature(bytes, device, vector.key), await verifySignature(linkBytes({ ...vector, key: vector.device, device: vector.key }), member, vector.key)])
        .toEqual([357, "6f7669732d6c6973742d6c696e6b2f31", true, true, false, false, false]);

      const w = await world();
      const [ownerReg, phone, phoneReg, laterReg, stranger] = await newKeys(5) as [Key, Key, Key, Key, Key];
      const ownerTok = w.signedIn(ownerReg);
      const first = await sign(w.owner, AT0, genesisOf(w.owner), w.seconds());
      const list = first.head.hash;
      const good = await linkOf(list, w.owner, ownerReg);
      const make = (link: unknown, bearer = ownerTok) => w.create({ entry: first.text, link }, bearer);
      expect([refusal(await make(good.member)), refusal(await make({ member: good.member })), refusal(await make({ member: good.member, device: good.member })),
        refusal(await make(good, w.signedIn(await newKey()))), refusal(await make(good, w.token)), w.acct(), (await make(good)).status, w.acct()?.links])
        .toEqual(["400 link_unsigned", "400 invalid_request", "400 link_invalid", "400 link_invalid", "400 link_invalid", null, 201, [{ key: w.owner.key, device: ownerReg.key }]]);
      const phoneTok = w.signedIn(phoneReg);
      expect([refusal(await w.claim(list, phone, phoneTok, { link: (await linkOf(list, phone, phoneReg)).member })), refusal(await w.claim(list, phone, phoneTok, { link: await linkOf(list, phone, ownerReg) })),
        (await w.claim(list, phone, phoneTok, { link: await linkOf(list, phone, phoneReg) })).status, w.acct()?.links.length]).toEqual(["400 link_unsigned", "400 link_invalid", 200, 1]);
      await w.append(list, first.head, [[w.owner, await deviceOf(phone, list)]]);
      expect(w.acct()?.links).toContainEqual({ key: phone.key, device: phoneReg.key });
      const links = (key: string, link: unknown, bearer: string) => w.call("POST", `/v2/lists/${list}/links`, { key, link }, bearer);
      const laterTok = w.signedIn(laterReg);
      expect([refusal(await links(phone.key, (await linkOf(list, phone, laterReg)).member, laterTok)), refusal(await links(phone.key, await linkOf(list, phone, phoneReg), laterTok)),
        refusal(await links(stranger.key, await linkOf(list, stranger, laterReg), laterTok)), refusal(await links("no key", good, laterTok)), refusal(await links(phone.key, good, w.devTok()))])
        .toEqual(["400 link_unsigned", "400 link_invalid", "409 not_member", "400 invalid_request", "403 own_sign_in_required"]);
      expect([(await links(phone.key, await linkOf(list, phone, laterReg), laterTok)).body, w.acct()?.links])
        .toEqual([expect.objectContaining({ key: phone.key, linked: true }), [{ key: w.owner.key, device: ownerReg.key }, { key: phone.key, device: laterReg.key }]]);

      const w2 = await world();
      const { list: l2, head: h2 } = await w2.startLinked();
      const d1 = await w2.addLinked(l2, h2);
      const d2 = await w2.addLinked(l2, d1.head, { link: false });
      expect(refusal(await w2.call("POST", `/v2/lists/${l2}/links`, { key: d2.key.key, link: await linkOf(l2, d2.key, d1.reg) }, d1.bearer))).toBe("409 link_taken");
      const [next, d3, d3Reg] = await newKeys(3) as [Key, Key, Key];
      const d3Tok = w2.signedIn(d3Reg);
      expect((await w2.claim(l2, d3, d3Tok, { link: await linkOf(l2, d3, d3Reg) })).status).toBe(200);
      w2.service.removeDevice(ACCOUNT, d3Reg.key);
      const addedD3 = await w2.append(l2, d2.head, [[w2.owner, await deviceOf(d3, l2)]]);
      expect([w2.acct()?.links.some((r) => r.key === d3.key), (await w2.claim(l2, next, d1.bearer, { link: await linkOf(l2, next, d1.reg) })).status]).toEqual([false, 200]);
      await w2.append(l2, addedD3.head, [[d1.key, await deviceOf(next, l2, true)]]);
      const lnks = w2.acct()!.links;
      expect([lnks.some((r) => r.key === d1.key.key), lnks.find((r) => r.key === next.key)?.device,
        (await w2.call("POST", `/v2/lists/${l2}/links`, { key: d2.key.key, link: await linkOf(l2, d2.key, d2.reg) }, d2.bearer)).status]).toEqual([false, d1.reg.key, 200]);
    });

    test("snapshot eligibility chain, tamper states, removal sign-out, and wraps with no entry", async () => {
      const w = await world({ opensAll: true });
      const { list, head, ownerReg } = await w.startLinked();
      const pc = await w.listPc();
      const phone = await w.addLinked(list, head);
      const bare = await w.addLinked(list, phone.head, { link: false });
      const stranger = await newKey();
      w.signedIn(stranger, false);
      const snap = await w.snapshotOf(pc);
      expect([snap.eligible[ownerReg.key], snap.eligible[phone.reg.key], snap.eligible[bare.reg.key], snap.eligible[stranger.key]]).toEqual([true, true, false, false]);
      w.service.listAccounts = "";
      expect((await w.snapshotOf(pc)).eligible[phone.reg.key]).toBe(true);
      w.service.listAccounts = "*";
      w.service.tamperList(list, { stopped: true });
      expect((await w.snapshotOf(pc)).eligible[phone.reg.key]).toBe(false);
      w.service.untamperList(list);
      w.service.tamperList(list, { rebuilding: true });
      const busy = await w.pcCall(pc, "/v1/pc/snapshot", { account: ACCOUNT });
      expect([refusal(busy), busy.headers.get("retry-after")]).toEqual(["503 list_rebuilding", "1"]);
      w.service.untamperList(list);
      // wraps with no entry (PUT /wraps & /v2/pc/list/wraps/put)
      const putW = (wList: unknown, bearer: string) => w.call("PUT", `/v2/lists/${list}/wraps`, { wraps: wList }, bearer);
      const mineW = { epoch: 0, member: phone.key.enc, wrap: WRAP(7) };
      expect([refusal(await putW([mineW], w.token)), refusal(await putW([], phone.bearer)), errAt(await putW([mineW, { ...mineW, epoch: 1 }], phone.bearer)),
        (await putW([mineW], phone.bearer)).body, (await putW([{ ...mineW, wrap: WRAP(8) }, { epoch: 0, member: w.owner.enc, wrap: WRAP(8) }], phone.bearer)).body, (await w.wraps(list, phone.key.enc)).body.wraps])
        .toEqual(["403 not_linked", "400 invalid_request", ["400 wrap_invalid", 1], expect.objectContaining({ list, stored: 1 }), expect.objectContaining({ stored: 0 }), [{ epoch: 0, wrap: WRAP(7) }]]);
      const a = await w.addPc(list, bare.head);
      const d2 = await w.addLinked(list, a.head);
      const theirs = [{ epoch: 0, member: d2.key.enc, wrap: WRAP(9) }];
      expect([(await w.pcCall(a.pc, "/v2/pc/list/wraps/put", { list, wraps: theirs })).body, refusal(await w.pcCall(await w.listPc(), "/v2/pc/list/wraps/put", { list, wraps: theirs }))])
        .toEqual([expect.objectContaining({ list, stored: 1 }), "404 not_found"]);
      // rotation keeps sign-in; removal signs out linked device; elder removal drops downstream eligibility
      const next = await newKey();
      expect((await w.claim(list, next, phone.bearer, { link: await linkOf(list, next, phone.reg) })).status).toBe(200);
      const rotated = await w.append(list, d2.head, [[phone.key, await deviceOf(next, list, true)]]);
      expect((await w.mine(phone.bearer)).status).toBe(200);
      await w.append(list, rotated.head, [[w.owner, removeOf(next)], [w.owner, removeOf(bare.key)]]);
      const afterOut = await w.snapshotOf(pc);
      expect([refusal(await w.mine(phone.bearer)), (await w.mine(bare.bearer)).status, afterOut.removed.includes(phone.reg.key), phone.reg.key in afterOut.eligible, afterOut.removed.includes(bare.reg.key), afterOut.eligible[d2.reg.key]])
        .toEqual(["401 unauthorized", 200, true, false, false, true]);
      w.service.removeDevice(ACCOUNT, ownerReg.key);
      expect((await w.snapshotOf(pc)).eligible[d2.reg.key]).toBe(false);
    });

    test("list invite <-> service invite bridge, error gates, revocation on remove, and one-press admission refusal", async () => {
      const wp = await world({ opensAll: true });
      const prePc = await wp.listPc(machine(), wp.devTok());
      const takeAdm = (who = prePc) => wp.pcCall(who, "/v1/pc/admission", { account: ACCOUNT });
      expect([(await wp.call("POST", `/v1/pcs/${prePc.serverId}/admit`, {}, wp.tok())).status, (await takeAdm()).status]).toEqual([200, 200]);
      await wp.start();
      expect([refusal(await takeAdm()), refusal(await takeAdm(await wp.listPc()))]).toEqual(["409 list_add", "404 no_admission"]);

      const { w, list, head } = await started();
      const [pool, unused, used, brief] = await newKeys(4) as [Key, Key, Key, Key];
      const pc = machine();
      expect([(await w.call("POST", "/v1/pc-invites", { invite_key: pool.key, auto: true }, w.tok())).status, refusal(await w.redeemCall(pc, pool))]).toEqual([200, "409 invite_not_in_list"]);
      const invited = await w.append(list, head, [[w.owner, inviteOf(pool, w.seconds() + 600)]]);
      const shown = async () => ((await w.call("GET", "/v1/pc-invites", undefined, w.token)).body as unknown as { invites: { auto: boolean; expires_at: string; yours: boolean; used_at: string | null }[] }).invites;
      expect(await shown()).toHaveLength(1);
      w.service.tamperList(list, { rebuilding: true });
      expect(refusal(await w.redeemCall(pc, pool))).toBe("503 list_rebuilding");
      w.service.untamperList(list);
      expect((await w.redeemCall(pc, pool)).status).toBe(200);
      const plain = await w.append(list, invited.head, [[w.owner, await w.inv(300, false, 1, null)]]);
      expect((await shown()).find((i) => !i.auto)).toMatchObject({ expires_at: new Date((w.seconds() + 300) * 1000).toISOString(), yours: true, used_at: null });
      const hA = (await w.append(list, plain.head, [[w.owner, inviteOf(unused, w.seconds() + 600, true, 1, null)]])).head;
      const hB = (await w.append(list, hA, [[w.owner, inviteOf(used, w.seconds() + 600, true, 1, null)]])).head;
      await w.redeem(machine(), used);
      const hC = (await w.append(list, hB, [[w.owner, removeOf(unused)], [w.owner, removeOf(used)]])).head;
      expect([(await shown()).filter((i) => i.auto).map((i) => i.used_at !== null), refusal(await w.redeemCall(machine(), unused))]).toEqual([[true, true], "400 invite_invalid"]);
      await w.append(list, hC, [[w.owner, inviteOf(brief, w.seconds() + 600, true, 1, null)], [w.owner, removeOf(brief)]]);
      expect(refusal(await w.redeemCall(machine(), brief))).toBe("400 invite_invalid");

      const { w: w2, list: l2, head: h2 } = await started();
      const one = (kind: ListKind) => w2.tryAppend(l2, h2, [[w2.owner, kind]]);
      const [madeKey, devKey] = await newKeys(2) as [Key, Key];
      w2.signedIn(devKey);
      expect((await w2.call("POST", "/v1/pc-invites", { invite_key: madeKey.key, auto: false }, w2.tok())).status).toBe(200);
      expect([errReason(await one(await w2.inv(901))), errReason(await one(await w2.inv(600, true, 2))),
        refusal(await one(inviteOf(madeKey, w2.seconds() + 600, true))), refusal(await one(inviteOf(devKey, w2.seconds() + 600)))])
        .toEqual([["400 entry_refused", 0, "exp_too_late"], ["400 entry_refused", 0, "uses_one"], "409 invite_key_used", "409 invite_key_used"]);
      w2.tick(5 * MINUTE);
      expect(errReason(await one(inviteOf(madeKey, w2.seconds() + 700, false)))).toEqual(["400 entry_refused", 0, "exp_too_late"]);
      (w2.service as unknown as { admitTimes: Map<string, number[]> }).admitTimes.set(ACCOUNT, [T0, T0, T0]);
      const capped = await one(await w2.inv(600));
      expect([refusal(capped), Number(capped.headers.get("retry-after")) > 0]).toEqual(["429 pc_add_cap", true]);
      for (let i = 0; i < 4; i++) expect((await w2.call("POST", "/v1/pc-invites", { invite_key: (await newKey()).key }, w2.tok())).status).toBe(200);
      expect([refusal(await one(await w2.inv(600, false))), w2.acct()?.head]).toEqual(["409 invites_full", h2]);
    });
  });

  describe("the one-request birth, hand-over, carried self-links, completion, line proof, and migration tamper", () => {
    test("one-request birth: switch, validation, commit, and list_exists replay", async () => {
      const w = await world();
      const [first, phone, next, waiting, tablet, late, typed] = await newKeys(7) as [Key, Key, Key, Key, Key, Key, Key];
      const firstTok = w.signedIn(first);
      expect((await w.mine(firstTok)).body).not.toHaveProperty("migrate");
      const offBorn = await w.birthOf(first, next, []);
      expect(errReason(await w.create({ entry: offBorn.entry, entries: offBorn.entries }, firstTok))).toEqual(["400 entry_refused", 1, "carried_not_open"]);
      w.service.listMigrateAccounts = ACCOUNT;
      expect((await w.mine(firstTok)).body).toMatchObject({ list: null, migrate: true });
      for (const body of [{ entries: offBorn.entries.slice(0, 1) }, { entries: Array<string>(67).fill(offBorn.entries[0]!) },
        { entries: offBorn.entries, key_proof: { challenge_id: "0".repeat(32), signature: "A".repeat(86) } }]) {
        expect(refusal(await w.create({ entry: offBorn.entry, ...body }, firstTok))).toBe("400 invalid_request");
      }
      const send = (born: { entry: string; entries: readonly string[] }, more: Record<string, unknown> = {}) => w.create({ entry: born.entry, entries: born.entries, ...more }, firstTok);
      const waitingTok = w.signedIn(waiting, false);
      const byWaiting = await w.birthOf(waiting, next, []);
      expect([errReason(await send(await w.birthOf(await newKey(), next, []))), errReason(await w.create({ entry: byWaiting.entry, entries: byWaiting.entries }, waitingTok))])
        .toEqual([["400 entry_refused", 0, "first_signer"], ["403 not_carried", 0, null]]);
      w.signedIn(phone);
      w.signedIn(tablet);
      w.signedIn(late, false);
      w.service.registerSessionKey(w.devTok(), typed.key, "typed");
      const zero = await sign(first, AT0, genesisOf(first), w.seconds());
      const zList = zero.head.hash;
      for (const [steps, expected] of [
        [[[first, await deviceOf(next, zList, true)], [next, epochOf(0)], [next, removeOf(first)]], ["400 entry_refused", 3, "birth_shape"]],
        [[[first, carriedKey(phone)], [first, epochOf(0)]], ["400 entry_refused", 2, "birth_shape"]],
        [[[first, carriedKey(phone)], [first, carriedKey(tablet)]], ["400 entry_refused", 3, "birth_shape"]],
        [[[first, carriedKey(late)], [first, carriedKey(phone)]], ["400 entry_refused", 3, "birth_shape"]],
      ] as const) expect(errReason(await send({ entry: zero.text, entries: (await chain(zList, zero.head, steps, w.seconds())).texts }))).toEqual([...expected]);
      const typedPc = await w.listPc(machine(), w.devTok());
      for (const [carried, idx] of [[[carriedKey(phone), carriedKey(late)], 2], [[carriedKey(typed)], 1], [[carriedPc(machine())], 1], [[carriedPc(typedPc)], 1]] as const) {
        expect(errReason(await send(await w.birthOf(first, next, carried)))).toEqual(["403 not_carried", idx, null]);
      }
      const pc = await w.listPc();
      const born = await w.birthOf(first, next, [carriedKey(phone), carriedPc(pc)]);
      expect([errReason(await send(born, { wraps: [{ epoch: 0, member: next.enc, wrap: WRAP(1) }] })), errReason(await send(born, { link: await linkOf(born.list, next, phone) })), w.acct()])
        .toEqual([["400 wrap_invalid", 0, null], ["400 link_invalid", undefined, null], null]);
      const made = await send(born, { wraps: [{ epoch: 1, member: next.enc, wrap: WRAP(1) }], link: await linkOf(born.list, next, first) });
      const held = w.acct()!;
      const again = await send({ entry: born.entry, entries: born.entries.slice(0, 2) });
      expect([made.status, made.body.list, made.body.head, held.head.seq, held.state.epoch, held.state.carrying, held.links, held.wraps,
        rowOf(held.state.devices, phone.key)?.carried, rowOf(held.state.pcs, pc.endpoint)?.how, refusal(again), again.body.error?.list])
        .toEqual([201, born.list, born.head, 4, 1, false, [{ key: next.key, device: first.key }], [{ epoch: 1, member: next.enc, wrap: WRAP(1) }], true, "carried", "409 list_exists", born.list]);
      expect((await w.mine(firstTok)).body).not.toHaveProperty("migrate");
    });

    test("later hand-over, non-carried rotation claim, and carried self-link/relink/snapshot chain", async () => {
      const b1 = await birthWorld({ extraPhones: 2 });
      const [phone, tablet] = b1.phones as [Key, Key];
      const [phoneTok, tabletTok] = b1.phoneToks as [string, string];
      expect((await b1.w.call("PUT", `/v2/lists/${b1.list}/wraps`, { wraps: [{ epoch: 1, member: b1.next.enc, wrap: WRAP(3) }] }, phoneTok)).body).toMatchObject({ stored: 1 });
      b1.w.service.listLimits.additionsPerWindow = 0;
      const [phone2, other] = await newKeys(2) as [Key, Key];
      const handOver = await chain(b1.list, b1.head, [[phone, await deviceOf(phone2, b1.list, true, undefined, sealed(1))]], b1.w.seconds());
      const link = await linkOf(b1.list, phone2, phone);
      const plain = await chain(b1.list, b1.head, [[b1.next, await deviceOf(other, b1.list, false, undefined, sealed(1))]], b1.w.seconds());
      expect([refusal(await b1.w.call("POST", `/v2/lists/${b1.list}/entries`, { entries: plain.texts, link }, b1.firstTok)), (await b1.w.claim(b1.list, other, b1.firstTok)).status,
        refusal(await b1.w.call("POST", `/v2/lists/${b1.list}/entries`, { entries: plain.texts, link }, b1.firstTok)), refusal(await b1.w.place(b1.list, handOver.texts, undefined, b1.firstTok))])
        .toEqual(["403 not_claimed", 200, "400 invalid_request", "403 not_claimed"]);
      expect((await b1.w.call("POST", `/v2/lists/${b1.list}/entries`, { entries: handOver.texts, link }, phoneTok)).body).toMatchObject({ head: handOver.head, placed: 1 });
      expect(b1.w.acct()?.links).toContainEqual({ key: phone2.key, device: phone.key });
      await b1.w.append(b1.list, handOver.head, [[b1.next, removeOf(tablet)]], undefined, b1.firstTok);
      expect([refusal(await b1.w.mine(tabletTok)), (await b1.w.mine(phoneTok)).status]).toEqual(["401 unauthorized", 200]);

      const { w: wP, list: lP, head: hP } = await started();
      const [pA, pB] = await newKeys(2) as [Key, Key];
      const pATok = wP.signedIn(pA);
      expect((await wP.claim(lP, pA, pATok)).status).toBe(200);
      const aP = await wP.append(lP, hP, [[wP.owner, await deviceOf(pA, lP)]]);
      const rot = await chain(lP, aP.head, [[pA, await deviceOf(pB, lP, true, undefined, null)]], wP.seconds());
      expect([refusal(await wP.place(lP, rot.texts, undefined, pATok)), (await wP.claim(lP, pB, pATok)).status, (await wP.place(lP, rot.texts, undefined, pATok)).status]).toEqual(["403 not_claimed", 200, 200]);

      const b2 = await birthWorld();
      const [[c2], [c2Tok], sec] = [b2.phones as [Key], b2.phoneToks as [string], await newKey()];
      expect((await b2.w.claim(b2.list, sec, c2Tok, { link: await linkOf(b2.list, sec, c2) })).status).toBe(200);
      const a2 = await b2.w.append(b2.list, b2.head, [[c2, await deviceOf(sec, b2.list, false, undefined, null)]], undefined, c2Tok);
      expect([b2.w.acct()?.links.some((r) => r.key === sec.key), refusal(await b2.w.call("POST", `/v2/lists/${b2.list}/links`, { key: sec.key, link: await linkOf(b2.list, sec, c2) }, c2Tok))]).toEqual([false, "409 link_taken"]);
      await b2.w.append(b2.list, a2.head, [[b2.next, removeOf(c2)]], undefined, b2.firstTok);
      expect(refusal(await b2.w.mine(c2Tok))).toBe("401 unauthorized");

      const b3 = await birthWorld();
      const [[c3], [c3Tok], elsewhere] = [b3.phones as [Key], b3.phoneToks as [string], await newKey()];
      const elsewhereTok = b3.w.signedIn(elsewhere);
      expect([(await b3.w.call("POST", `/v2/lists/${b3.list}/links`, { key: c3.key, link: await linkOf(b3.list, c3, elsewhere) }, elsewhereTok)).status,
        refusal(await b3.w.call("PUT", `/v2/lists/${b3.list}/wraps`, { wraps: [{ epoch: 1, member: b3.next.enc, wrap: WRAP(3) }] }, c3Tok))]).toEqual([200, "403 not_linked"]);
      await b3.w.append(b3.list, b3.head, [[b3.next, removeOf(c3)]], undefined, b3.firstTok);
      expect([refusal(await b3.w.mine(elsewhereTok)), refusal(await b3.w.mine(c3Tok))]).toEqual(["401 unauthorized", "401 unauthorized"]);

      const b4 = await birthWorld({ opensAll: true, withPc: true });
      const [[c4], [d4, d4Reg]] = [b4.phones as [Key], await newKeys(2) as [Key, Key]];
      const d4Tok = b4.w.signedIn(d4Reg, false);
      expect((await b4.w.claim(b4.list, d4, d4Tok, { link: await linkOf(b4.list, d4, d4Reg) })).status).toBe(200);
      await b4.w.append(b4.list, b4.head, [[c4, await deviceOf(d4, b4.list, false, undefined, sealed(1))]]);
      expect((await b4.w.snapshotOf(b4.pc!)).eligible[d4Reg.key]).toBe(true);
      b4.w.service.removeDevice(ACCOUNT, c4.key);
      expect((await b4.w.snapshotOf(b4.pc!)).eligible[d4Reg.key]).toBe(false);
    });

    test("PC completion on mailbox pull and plain-invite line proof validation", async () => {
      const { w } = await started({ opensAll: true });
      const complete = async (pc: Machine, listing: string) => {
        const scope = { account: ACCOUNT, listing_id: listing };
        const ch = (await w.call("POST", "/v1/pc/challenge", { server_id: pc.serverId, public_key: pc.endpoint, completion: scope })).body as unknown as { challenge_id: string; frame: string };
        return w.call("POST", "/v1/pc/complete", { server_id: pc.serverId, ...scope, challenge_id: ch.challenge_id, proof: answerServerChallenge(ch.frame, pc.keys.secretKey, { server_id: pc.serverId, role: "account", connection_id: `pc-complete/1:${ACCOUNT}:${listing}:${ch.challenge_id}` }) });
      };
      const pullListing = async (pc: Machine) => ((await w.pcCall(pc, "/v1/pc/mailbox", { ack: null, account: ACCOUNT, with_listing_id: true })).body as unknown as { listing_id: string | null }).listing_id;
      const listingOf = (pc: Machine) => w.service.pcs(ACCOUNT).find((r) => r.server_id === pc.serverId)!.listing_id!;
      const [pc, typed] = [await w.listPc(), await w.listPc(machine(), w.devTok())];
      expect([refusal(await complete(pc, listingOf(pc))), refusal(await w.pcCall(pc, "/v1/pc/admission", { account: ACCOUNT })), await pullListing(pc), (await complete(pc, listingOf(pc))).status,
        await pullListing(typed), refusal(await complete(typed, listingOf(typed)))])
        .toEqual(["409 listing_changed", "404 no_admission", listingOf(pc), 200, null, "409 listing_changed"]);

      // plain-invite line proof
      const { w: wp, list, head } = await started();
      const [line, key, stranger, other] = await newKeys(4) as [Key, Key, Key, Key];
      await wp.append(list, head, [[wp.owner, inviteOf(line, wp.seconds() + 600, false, 1, null)]]);
      const pPc = await wp.listPc();
      const post = (more: Record<string, unknown> = {}) => wp.postKeys(pPc, list, key, more);
      const getPosts = async () => ((await wp.posts(list)).body.posts ?? []) as unknown as Record<string, unknown>[];
      const good = await lineProof(list, pPc, key, line);
      for (const over of [{ invite: line.key }, { invite_proof: good }, { invite: "not a key", invite_proof: good }, { invite: line.key, invite_proof: 7 }]) expect(refusal(await post(over))).toBe("400 invalid_request");
      expect(refusal(await post({ invite: stranger.key, invite_proof: await lineProof(list, pPc, key, stranger) }))).toBe("409 invite_not_in_list");
      for (const bad of [await lineProof(list, pPc, key, other), await lineProof(list, machine(), key, line), await lineProof(list, pPc, key, line, "acct_2"),
        await lineProof(list, pPc, other, line), await redeemOverLineChallenge(list, pPc, other, line), await redeemOverLineChallenge(list, pPc, key, line), "A".repeat(86)]) {
        expect(refusal(await post({ invite: line.key, invite_proof: bad }))).toBe("400 invite_proof_invalid");
      }
      expect(await getPosts()).toEqual([]);
      const posted = await post({ invite: line.key, invite_proof: good });
      expect([posted.status, posted.body.key, await getPosts(), (await post()).status]).toEqual([200, key.key, [expect.objectContaining({ endpoint: pPc.endpoint, key: key.key, invite: line.key, invite_proof: good })], 200]);
      const plain = await getPosts();
      expect([plain.length, Object.hasOwn(plain[0] ?? {}, "invite"), Object.hasOwn(plain[0] ?? {}, "invite_proof")]).toEqual([1, false, false]);
      const { w: w2, list: l2, head: h2 } = await started();
      const inv2 = await w2.append(l2, h2, [[w2.owner, inviteOf(line, w2.seconds() + 600, false, 1, null)]]);
      const pc2 = await w2.listPc();
      await w2.append(l2, inv2.head, [[w2.owner, removeOf(line)]]);
      expect([refusal(await w2.postKeys(pc2, l2, key, { invite: line.key, invite_proof: await lineProof(l2, pc2, key, line) })), (await w2.posts(l2)).body.posts]).toEqual(["409 invite_not_in_list", []]);
    });

    test.each([
      ["forgeBirth: service answers a birth of its own carrying registered keys & PCs", async () => {
        const w = await world();
        const phone = await newKey();
        w.signedIn(phone);
        const pc = await w.listPc();
        const forged = await w.service.forgeBirth(ACCOUNT, { endpoints: [pc.endpoint] });
        const served = await w.log(forged);
        const replayed = await replayList(served.body.entries!, 1, { saved: null });
        const state = replayed.member!.state;
        const signer = readBody(entryFromText(served.body.entries![0]!).body).signer;
        expect([(await w.mine()).body.list, replayed.stopped, state.epoch, state.carrying, rowOf(state.devices, phone.key)?.carried, rowOf(state.pcs, pc.endpoint)?.how, signer === phone.key, signer === w.owner.key])
          .toEqual([forged, null, 1, false, true, "carried", false, false]);
      }],
      ["withholdAfter on a birth serves partial prefixes at epoch 0", async () => {
        const { w, list } = await birthWorld();
        for (const [after, epoch] of [[1, 0], [2, 0]] as const) {
          w.service.untamperList(list);
          w.service.tamperList(list, { withholdAfter: after });
          const served = await w.log(list);
          expect([served.body.entries!.length, served.body.head?.seq, (await replayList(served.body.entries!, 1, { saved: null })).member?.state.epoch]).toEqual([after + 1, after, epoch]);
        }
      }],
      ["withholdAnswer: placement and birth store state while throwing; retry answers placed 0 / list_exists", async () => {
        const { w, list, head } = await started({ migrate: "*" });
        w.service.tamperAccount(ACCOUNT, { withholdAnswer: true });
        const [phone, other] = await newKeys(2) as [Key, Key];
        expect((await w.claim(list, phone)).status).toBe(200);
        const added = await chain(list, head, [[w.owner, await deviceOf(phone, list)]], w.seconds());
        await expect(w.place(list, added.texts)).rejects.toThrow("withheld");
        const otherTok = w.tok("acct_2");
        w.service.registerSessionKey(otherTok, other.key, "first");
        w.service.tamperAccount("acct_2", { withholdAnswer: true });
        const born = await w.birthOf(other, await newKey(), [], "acct_2");
        await expect(w.create({ entry: born.entry, entries: born.entries }, otherTok)).rejects.toThrow("withheld");
        expect([w.acct()?.head, w.acct("acct_2")?.head]).toEqual([added.head, born.head]);
        w.service.untamperAccount(ACCOUNT);
        w.service.untamperAccount("acct_2");
        expect([(await w.place(list, added.texts)).body.placed, refusal(await w.create({ entry: born.entry, entries: born.entries }, otherTok))]).toEqual([0, "409 list_exists"]);
      }],
      ["eligibleAgain: removed key appears eligible in snapshot until untampered", async () => {
        const w = await world({ opensAll: true });
        const [pc, phone] = [await w.listPc(), await newKey()];
        w.signedIn(phone);
        w.service.removeDevice(ACCOUNT, phone.key);
        expect((await w.snapshotOf(pc)).removed).toEqual([phone.key]);
        w.service.tamperAccount(ACCOUNT, { eligibleAgain: [phone.key] });
        const lied = await w.snapshotOf(pc);
        expect([lied.eligible[phone.key], lied.removed]).toEqual([true, []]);
        w.service.untamperAccount(ACCOUNT);
        expect((await w.snapshotOf(pc)).removed).toEqual([phone.key]);
      }],
    ])("%s", async (_name, run) => { await run(); });
  });
});
