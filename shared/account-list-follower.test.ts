import { describe, expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join as joinPath } from "node:path";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { entryFromText, entryHash, entryToText, signEntry, type EntryBody, type SignerPower } from "./account-list-entry.ts";
import {
  ATTEMPT_ENTRIES_MAX, DEVICE_READ_SECONDS, FRESH_SECONDS, LIST_ENTRIES_MAX, LIST_SAVE_PREFIX, LOOSE_ENTRIES_MAX, READ_PAGES_MAX, PAGE_ENTRIES_MAX, PC_BUSY_READ_SECONDS, PC_READ_SECONDS, SESSION_WAIT_SECONDS,
  admitsSession, admittedDevices, compareHeads, followStep, gossipHead, heardHead, listCopy, memberClock, nextUntil, pcOfKey, pinList, readSave, servePage, shownDevices, shownPcs, standing, startRead, takePage, withClock, writeSave,
  type FollowRead, type FollowVerdict, type FollowerCopy, type FollowerSelf, type ListChanges, type ListHint, type ListPage, type ListPin, type PageResult,
} from "./account-list-follower.ts";
import { signingPlace, type ListPlace } from "./account-list-signers.ts";
import { kindBody, replayList, signCard, signGenesis, signListEntry, type EntryPlace, type ListKind, type ListRole, type ListSigner, type ListState, type WrittenEntry } from "./account-list.ts";
import { toBase64Url } from "./relay-pair-sas.ts";

const P256 = { name: "ECDSA", namedCurve: "P-256" } as const;
const ECDH = { name: "ECDH", namedCurve: "P-256" } as const;
const T0 = 1767225600;
const NOW = T0 + 86400;
const ACCOUNT = "TEST-ONLY-account";
const FAKE_HASH = "ab".repeat(32);
const PAD_HASH = "ef".repeat(32);
const EMPTY_CHANGES = { devices: { added: [], removed: [] }, pcs: { added: [], removed: [] } };
const ADDED: ListPin = { how: "added" };
const GENESIS: ListPin = { how: "genesis" };
const CARRIED: ListPin = { how: "carried" };

interface Key { readonly name: string; readonly key: string; readonly enc: string; readonly pair: CryptoKeyPair }
const spki = async (key: CryptoKey) => toBase64Url(new Uint8Array(await crypto.subtle.exportKey("spki", key)));
const named = new Map<string, string>();
async function newKey(name: string): Promise<Key> {
  const pair = await crypto.subtle.generateKey(P256, true, ["sign", "verify"]);
  const key = await spki(pair.publicKey);
  named.set(key, name);
  return { name, key, enc: await spki((await crypto.subtle.generateKey(ECDH, true, ["deriveBits"])).publicKey), pair };
}
const [owner, phone, tablet, browser, desk, tower, pool, box, mallory, eve] = await Promise.all(
  ["owner", "phone", "tablet", "browser", "desk", "tower", "pool", "box", "mallory", "eve"].map(newKey),
) as [Key, Key, Key, Key, Key, Key, Key, Key, Key, Key];
const spare: Key[] = [];
const spareKey = async (i: number) => { while (spare.length <= i) spare.push(await newKey(`spare${spare.length}`)); return at(spare, i); };
const E = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const at = <T>(items: readonly T[], i: number): T => { const x = items[i]; if (x === undefined) throw new Error(`no item ${i}`); return x; };
const who = (key: string) => named.get(key) ?? "?";

interface Log { readonly list: string; readonly texts: readonly string[]; readonly hashes: readonly string[] }
type Maker = (place: EntryPlace) => ListKind | Promise<ListKind>;
async function signed(log: Log | null, by: Key, body: EntryBody): Promise<Log> {
  const entry = await signEntry(body, by.pair.privateKey);
  const hash = entryHash(entry.body);
  return { list: log?.list ?? hash, texts: [...(log?.texts ?? []), entryToText(entry)], hashes: [...(log?.hashes ?? []), hash] };
}
const placeOf = (log: Log | null, by: Key): EntryPlace => ({ issued_at: T0 + 60 * (log?.texts.length ?? 0), list: log?.list ?? "", prev: log?.hashes.at(-1) ?? "", seq: log?.texts.length ?? 0, signer: by.key });
const start = (by: Key = owner, account = ACCOUNT) => signed(null, by, kindBody(placeOf(null, by), { kind: "genesis", account, enc: by.enc, opens: "0a".repeat(32), sealed: null }));
const add = async (log: Log, by: Key, maker: Maker, issued_at?: number) => { const p = { ...placeOf(log, by), ...(issued_at === undefined ? {} : { issued_at }) }; return signed(log, by, kindBody(p, await maker(p))); };
const addRaw = (log: Log, by: Key, raw: Pick<EntryBody, "kind" | "v"> & Partial<Pick<EntryBody, "adds" | "ends">>) => signed(log, by, { ...placeOf(log, by), own: [], ...raw });
async function grow(log: Log, steps: readonly (readonly [Key, Maker])[]) { let cur = log; for (const [by, m] of steps) cur = await add(cur, by, m); return cur; }
async function addEpochs(log: Log, by: Key, count: number, startIdx = 0) { let cur = log; for (let i = 0; i < count; i++) cur = await add(cur, by, epochOf(startIdx === -1 ? 0 : startIdx + i)); return cur; }

const cardFor = (k: Key, list: string, endpoint: string | null = null, invite: string | null = null) => signCard({ key: k.key, enc: k.enc, list, endpoint, invite }, k.pair.privateKey);
const deviceOf = (k: Key, power: SignerPower = "full", role: ListRole = "drive", until: number | null = null): Maker => async (p) => ({ kind: "device", key: k.key, power, role, until, enc: k.enc, sealed: null, rotates: false, card: await cardFor(k, p.list) });
const pcOf = (k: Key, n: number): Maker => async (p) => ({ kind: "pc", key: k.key, endpoint: E(n), enc: k.enc, sealed: null, card: await cardFor(k, p.list, E(n)) });
const inviteOf = (k: Key, uses = 3): Maker => (p) => ({ kind: "invite", key: k.key, exp: p.issued_at + 3600, uses, auto: true, sealed: null });
const joinOf = (k: Key, n: number, inv: Key): Maker => async (p) => ({ kind: "join", endpoint: E(n), pc: k.key, enc: k.enc, sealed: null, card: await cardFor(k, p.list, E(n), inv.key) });
const removeOf = (k: Key): Maker => () => ({ kind: "remove", ends: k.key });
const removePcOf = (n: number): Maker => () => ({ kind: "remove", endpoint: E(n) });
const carriedOf = (k: Key): Maker => () => ({ kind: "carried", key: k.key, role: "drive", sealed: null });
const carriedPcOf = (n: number): Maker => () => ({ kind: "carried", endpoint: E(n), sealed: null });
const epochOf = (current: number): Maker => () => ({ kind: "epoch", epoch: current, opens: "0b".repeat(32), link: new Uint8Array(61) });

const headOf = (log: Log): ListPlace => ({ seq: log.texts.length - 1, hash: at(log.hashes, log.texts.length - 1) });
const upTo = (log: Log, seq: number): Log => ({ list: log.list, texts: log.texts.slice(0, seq + 1), hashes: log.hashes.slice(0, seq + 1) });
const pageOf = (log: Log, after: number | null, limit = PAGE_ENTRIES_MAX): ListPage => { const from = after === null ? 0 : after + 1; return { list: log.list, after, entries: log.texts.slice(from, from + limit), head: headOf(log) }; };
const serves = (log: Log, limit = PAGE_ENTRIES_MAX) => (read: FollowRead): ListPage => pageOf(log, read.after, limit);

const DEVICE = (k: Key): FollowerSelf => ({ key: k.key, endpoint: null });
const PC = (k: Key, n: number): FollowerSelf => ({ key: k.key, endpoint: E(n) });
const DESK = PC(desk, 1);
const pinned = (log: Pick<Log, "list">, me: FollowerSelf, pin: ListPin, account = ACCOUNT): FollowerCopy => { const m = pinList(null, { account, list: log.list, me, pin }); if (!m.pinned) throw new Error(`not pinned: ${m.why}`); return m.copy; };
const allowedAt = (log: Log, seq = log.texts.length - 1): ListPin => ({ how: "allowed", seq, hash: at(log.hashes, seq) });

interface Read { readonly copy: FollowerCopy; readonly verdicts: readonly FollowVerdict[]; readonly last: PageResult; readonly changes: readonly ListChanges[]; readonly pages: number }
async function reads(copy: FollowerCopy, answer: (read: FollowRead) => ListPage | null, source: "service" | "peer" = "service", now = NOW, first: FollowRead = startRead(copy, source)): Promise<Read> {
  let held = copy, read: FollowRead | null = first, last: PageResult | null = null, pages = 0;
  const verdicts: FollowVerdict[] = [], changes: ListChanges[] = [];
  while (read !== null) {
    if (++pages > READ_PAGES_MAX) throw new Error("the read does not end");
    const page = answer(read);
    if (page === null) throw new Error("no page");
    last = await takePage(held, read, page, now);
    expect([last.copy.list, last.copy.account, last.copy.me, last.copy.pin]).toEqual([copy.list, copy.account, copy.me, copy.pin]);
    const again = await readSave(writeSave(last.copy));
    expect(again.read ? { read: true, rebuilt: again.rebuilt, same: writeSave(again.copy) === writeSave(last.copy) } : again).toEqual({ read: true, rebuilt: false, same: true });
    held = last.copy; verdicts.push(last.verdict); changes.push(last.changes); read = last.read;
  }
  if (last === null) throw new Error("no page was read");
  return { copy: held, verdicts, last, changes, pages };
}
const lastOf = (r: Read) => at(r.verdicts, r.verdicts.length - 1);
async function followed(log: Log, me: FollowerSelf, pin: ListPin, now = NOW) { const r = await reads(pinned(log, me, pin), serves(log), "service", now); expect(lastOf(r)).toBe("caught_up"); return r.copy; }
const followDesk = (log: Log, now = NOW) => followed(log, DESK, ADDED, now);
const followOwner = (log: Log, now = NOW) => followed(log, DEVICE(owner), GENESIS, now);
const takeAt = (copy: FollowerCopy, page: ListPage, after?: number | null, now = NOW, source: "service" | "peer" = "service") =>
  takePage(copy, after === undefined ? startRead(copy, source) : { ...startRead(copy, source), after }, page, now);
async function drain(copy: FollowerCopy, answer: (ask: FollowRead) => ListPage, maxPages = 4 * READ_PAGES_MAX, now = NOW) {
  let held = copy, ask: FollowRead | null = startRead(copy, "service"), last: PageResult | null = null, pages = 0;
  const verdicts: FollowVerdict[] = [];
  while (ask !== null && pages < maxPages) { last = await takePage(held, ask, answer(ask), now); [held, ask] = [last.copy, last.read]; verdicts.push(last.verdict); pages++; }
  return { copy: held, ask, last, verdicts, pages };
}
async function gossip(a: FollowerCopy, b: FollowerCopy, limit = PAGE_ENTRIES_MAX) {
  let [left, right] = [a, b];
  const said: string[] = [];
  for (let round = 0; round < 4; round++) {
    const before = [writeSave(left), writeSave(right)];
    for (const side of ["a", "b"] as const) {
      const [dst, src] = side === "a" ? [left, right] : [right, left];
      const cmp = compareHeads(dst, gossipHead(src));
      if (cmp.read !== null) {
        const r = await reads(dst, (ask) => servePage(src, ask, limit), "peer", NOW, cmp.read);
        if (side === "a") left = r.copy; else right = r.copy;
        said.push(`${side} ${cmp.verdict} ${lastOf(r)}`);
      }
    }
    if (writeSave(left) === before[0] && writeSave(right) === before[1]) break;
  }
  return { a: left, b: right, said };
}
const stateOf = (c: FollowerCopy) => { if (c.state === null) throw new Error("the copy holds no entry"); return c.state; };
const footingOf = (c: FollowerCopy) => stateOf(c).footing;
async function saved(c: FollowerCopy) { const r = await readSave(writeSave(c)); if (!r.read) throw new Error(`the save does not read: ${r.why}`); expect([r.copy, r.rebuilt]).toEqual([c, false]); return r.copy; }
const opens = (c: FollowerCopy, k: Key, now = NOW) => { const s = admitsSession(c, k.key, now); return s.role ?? s.why; };
const flipped = (t: string, i: number) => `${t.slice(0, i)}${t[i] === "A" ? "B" : "A"}${t.slice(i + 1)}`;
const swapSig = (body: string, sig: string) => `${body.split(".")[0]}.${sig.split(".")[1]}`;
const canonicalOf = (v: unknown): string => (Array.isArray(v) ? `[${v.map(canonicalOf).join(",")}]` : typeof v === "object" && v !== null
  ? `{${Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1)).map(([k, m]) => `${JSON.stringify(k)}:${canonicalOf(m)}`).join(",")}}` : JSON.stringify(v));
const saveSum = (body: string) => bytesToHex(sha256(utf8ToBytes(`${LIST_SAVE_PREFIX}${body}`)));
const rewritten = (text: string, change: (s: Record<string, unknown>) => void) => { const s = JSON.parse(text) as Record<string, unknown>; change(s); delete s["sum"]; return canonicalOf({ ...s, sum: saveSum(canonicalOf(s)) }); };
const behindLog = async (loose: number, stopSigner: Key = eve) => { const behind = await addRaw(BASE, owner, { kind: "later_kind", v: 2 }); return { behind, stopping: await addRaw(await addEpochs(behind, mallory, loose, -1), stopSigner, { kind: "later_kind", v: 2 }) }; };

const BASE = await grow(await start(), [[owner, deviceOf(phone)], [owner, pcOf(desk, 1)], [phone, inviteOf(pool)], [pool, joinOf(box, 2, pool)]]);
const OTHER = await grow(await start(mallory, "TEST-ONLY-other"), [[mallory, deviceOf(eve)]]);

describe("a pin", () => {
  test("pin creation, uniqueness, form validation, and migrated key ordering", () => {
    const given = { account: ACCOUNT, list: BASE.list, me: DEVICE(phone), pin: CARRIED };
    const made = pinList(null, given);
    expect(made).toEqual({ pinned: true, copy: { account: ACCOUNT, list: BASE.list, me: DEVICE(phone), pin: CARRIED, entries: [], state: null, stop: null, read_at: null, seen_at: null, alarm: null } });
    if (!made.pinned) throw new Error("not pinned");
    expect([pinList(made.copy, given), pinList(made.copy, { ...given, list: OTHER.list })]).toEqual([{ pinned: false, why: "pinned" }, { pinned: false, why: "pinned" }]);

    const takes = (me: FollowerSelf, pin: unknown, more: object = {}) => pinList(null, { account: ACCOUNT, list: BASE.list, me, pin: pin as ListPin, ...more }).pinned;
    for (const pin of [GENESIS, CARRIED, { how: "allowed", seq: 3, hash: BASE.list }]) expect([takes(DEVICE(phone), pin), takes(DESK, pin)]).toEqual([true, false]);
    for (const pin of [ADDED, { how: "migrated", admitted: [owner.key] }, { how: "migrated", admitted: [] }]) expect([takes(DEVICE(phone), pin), takes(DESK, pin)]).toEqual([false, true]);
    for (const pin of [null, {}, { how: "other" }, { how: "genesis", seq: 1 }, { how: "allowed", seq: 0, hash: BASE.list }, { how: "allowed", seq: 1, hash: "x" }, { how: "allowed", seq: 1.5, hash: BASE.list }]) expect(takes(DEVICE(phone), pin)).toBe(false);
    for (const pin of [{ how: "migrated" }, { how: "migrated", admitted: ["x"] }, { how: "migrated", admitted: [owner.key, owner.key] }, { how: "added", admitted: [] }]) expect(takes(DESK, pin)).toBe(false);
    const sorted = pinList(null, { account: ACCOUNT, list: BASE.list, me: DESK, pin: { how: "migrated", admitted: [phone.key, owner.key].sort().reverse() } });
    expect([takes(DEVICE(phone), CARRIED, { account: "" }), takes(DEVICE(phone), CARRIED, { list: "0".repeat(63) }), takes({ key: "x", endpoint: null }, CARRIED),
      takes({ key: desk.key, endpoint: "X".repeat(64) }, ADDED), sorted.pinned && sorted.copy.pin]).toEqual([false, false, false, false, { how: "migrated", admitted: [phone.key, owner.key].sort() }]);
  });

  test("genesis, allowed, added, migrated, and foreign-list pin enforcement", async () => {
    const log0 = await start();
    const [gCopy, gOther] = [await followOwner(log0), await reads(pinned(log0, DEVICE(phone), GENESIS), serves(log0))];
    expect([standing(gCopy), gCopy.entries, opens(gCopy, owner), lastOf(gOther), standing(gOther.copy), gOther.copy.entries]).toEqual(["in", log0.texts, "drive", "not_my_list", "waiting", []]);

    const log = await add(BASE, owner, deviceOf(tablet));
    const longer = await add(log, owner, epochOf(0));
    const copy = pinned(log, DEVICE(tablet), allowedAt(log));
    const early = await reads(copy, serves(BASE));
    const there = await reads(early.copy, serves(longer));
    expect([standing(copy), lastOf(early), standing(early.copy), early.copy.read_at, shownPcs(early.copy), lastOf(there), standing(there.copy), there.copy.read_at, shownPcs(there.copy).map((r) => r.endpoint)])
      .toEqual(["waiting", "older", "waiting", null, [], "caught_up", "in", NOW, [E(1), E(2)]]);
    const alt = await add(await add(BASE, phone, deviceOf(tablet, "bound", "watch")), phone, epochOf(0));
    for (const limit of [1, 2, PAGE_ENTRIES_MAX]) {
      const wrong = await reads(copy, serves(alt, limit));
      const right = await reads(wrong.copy, serves(log));
      expect([lastOf(wrong), wrong.last.at, wrong.copy.entries, standing(wrong.copy), lastOf(right), standing(right.copy), opens(right.copy, tablet)])
        .toEqual(["stuck", 5, BASE.texts, "waiting", "caught_up", "in", "drive"]);
    }

    const before = upTo(BASE, 1);
    const waiting = await followDesk(before);
    const added = await reads(waiting, serves(BASE));
    const [taken, joined] = [await followDesk(await add(before, owner, pcOf(tower, 1))), await followed(BASE, PC(box, 2), ADDED)];
    const [removed, gone] = [await reads(joined, serves(await add(BASE, owner, removePcOf(2)))), await reads(added.copy, serves(await add(BASE, phone, removeOf(desk))))];
    expect([standing(waiting), opens(waiting, owner), pcOfKey(waiting, desk.key), standing(added.copy), opens(added.copy, owner), opens(added.copy, phone),
      added.changes.map((c) => [c.devices.added.map((r) => who(r.key)), c.pcs.added.map((r) => r.endpoint)]),
      standing(taken), opens(taken, owner), standing(joined), opens(joined, phone), lastOf(removed), standing(removed.copy), opens(removed.copy, phone), shownPcs(removed.copy),
      removed.last.changes.pcs.removed.map((r) => [r.endpoint, r.removed]), removed.last.changes.devices.removed.map((r) => who(r.key)), standing(gone.copy), opens(gone.copy, owner)])
      .toEqual(["waiting", "waiting", null, "in", "drive", "drive", [[["owner", "phone"], [E(1), E(2)]]], "waiting", "waiting", "in", "drive", "caught_up", "out", "out", [], [[E(1), null], [E(2), 5]], ["owner", "phone"], "out", "out"]);

    const mLog = await grow(await start(), [[owner, carriedOf(phone)], [owner, carriedOf(tablet)], [owner, carriedPcOf(1)], [owner, deviceOf(browser)]]);
    const forged = await grow(await start(mallory), [[mallory, carriedOf(phone)], [mallory, carriedPcOf(1)]]);
    const refused = await reads(pinned(forged, DESK, { how: "migrated", admitted: [owner.key, phone.key] }), serves(forged));
    const all3 = [owner.key, phone.key, tablet.key].sort();
    const [mCopy, unnamed] = [await followed(mLog, DESK, { how: "migrated", admitted: all3 }), await followed(upTo(mLog, 2), DESK, { how: "migrated", admitted: all3 })];
    const out = await reads(mCopy, serves(await add(mLog, owner, removePcOf(1))));
    expect([lastOf(refused), standing(refused.copy), refused.copy.entries, opens(refused.copy, phone), standing(mCopy), opens(mCopy, owner), opens(mCopy, phone), opens(mCopy, tablet), opens(mCopy, browser),
      standing(unnamed), opens(unnamed, owner), standing(out.copy), opens(out.copy, owner), standing(await followed(mLog, DEVICE(phone), CARRIED)), standing(await followed(mLog, DEVICE(browser), CARRIED))])
      .toEqual(["not_my_list", "waiting", [], "waiting", "in", "drive", "drive", "drive", "drive", "in", "drive", "out", "out", "in", "waiting"]);
    for (const limit of [1, 2, PAGE_ENTRIES_MAX]) {
      const s = await reads(pinned(mLog, DESK, { how: "migrated", admitted: [owner.key, phone.key].sort() }), serves(mLog, limit));
      expect([lastOf(s), standing(s.copy), opens(s.copy, owner), opens(s.copy, phone), opens(s.copy, tablet), admittedDevices(s.copy, NOW)]).toEqual(["caught_up", "waiting", "waiting", "waiting", "waiting", []]);
    }

    const mine = await followed(BASE, DEVICE(phone), CARRIED);
    for (const [c, page] of [[mine, pageOf(OTHER, 4)], [pinned(BASE, DEVICE(phone), CARRIED), { ...pageOf(OTHER, null), list: BASE.list }], [mine, { ...pageOf(OTHER, null), list: BASE.list }], [pinned(BASE, DEVICE(phone), CARRIED, "TEST-ONLY-third"), pageOf(BASE, null)]] as const) {
      const res = await takeAt(c, page, page.after ?? null);
      expect([res.verdict, res.copy]).toEqual(["not_my_list", { ...c, seen_at: NOW }]);
    }
    const foreign = await takeAt(mine, { ...pageOf(BASE, 4), entries: OTHER.texts.slice(1), head: { seq: 5, hash: at(OTHER.hashes, 1) } });
    expect([foreign.verdict, foreign.code, foreign.at, foreign.copy]).toEqual(["refused", "chain_broken", 5, mine]);
  });
});

describe("taking pages", () => {
  const LONG = (async () => grow(BASE, [[owner, deviceOf(tablet, "bound", "watch")], [desk, deviceOf(browser, "bound", "drive", NOW + 3600)], [phone, removeOf(tablet)], [owner, epochOf(0)], [desk, removePcOf(2)], [browser, removeOf(browser)]]))();

  test("what a member holds never depends on where the pages were cut, and neither does who came and went in the end", async () => {
    const log = await LONG;
    const whole = await followDesk(log);
    expect(listCopy(whole)?.state).toEqual((await replayList(log.texts, 1, { saved: null })).member?.state as ListState);
    for (let limit = 1; limit <= log.texts.length; limit++) {
      const read = await reads(pinned(log, DESK, ADDED), serves(log, limit));
      const came = read.changes.flatMap((c) => c.devices.added.map((r) => who(r.key)));
      const went = read.changes.flatMap((c) => c.devices.removed.map((r) => who(r.key)));
      expect([[...new Set(read.verdicts.slice(0, -1))], lastOf(read), read.pages, read.copy, came.filter((n) => !went.includes(n)).sort(), went.length !== new Set(went).size || came.length !== new Set(came).size])
        .toEqual([limit < log.texts.length ? ["more"] : [], "caught_up", Math.ceil(log.texts.length / limit), whole, ["owner", "phone"], false]);
    }
    for (let held = 0; held < log.texts.length; held++) {
      const part = await followOwner(upTo(log, held));
      for (let after = 0; after <= held; after++) {
        const taken = await takeAt(part, pageOf(log, after), after);
        expect([taken.verdict, taken.copy.entries, taken.copy.state]).toEqual(["caught_up", log.texts, whole.state]);
      }
    }
  });

  test("unreached head is never caught up, and an older prefix changes nothing", async () => {
    const log = await LONG;
    const [part, fresh] = [upTo(log, 6), pinned(log, DEVICE(owner), GENESIS)];
    for (const [head, last] of [[{ seq: 10, hash: at(log.hashes, 10) }, "withheld"], [{ seq: 400, hash: FAKE_HASH }, "withheld"], [{ seq: 8, hash: at(log.hashes, 6) }, "withheld"],
      [{ seq: 6, hash: FAKE_HASH }, "stuck"], [{ seq: 6, hash: at(log.hashes, 5) }, "stuck"], [{ seq: 2, hash: at(log.hashes, 5) }, "stuck"]] as const) {
      for (const limit of [1, 3, PAGE_ENTRIES_MAX]) {
        const r = await reads(fresh, (ask) => ({ ...pageOf(part, ask.after, limit), head }));
        expect([r.verdicts.includes("caught_up"), lastOf(r), r.copy.read_at, r.copy.alarm, r.copy.entries, r.copy.entries.length > Math.min(head.seq, 6) - (last === "stuck" ? 1 : 0)])
          .toEqual([false, last, null, null, part.texts.slice(0, r.copy.entries.length), true]);
      }
    }
    const [held, copy] = [await followOwner(part), await followDesk(log, NOW - 500)];
    expect([(await reads(fresh, () => ({ entries: [], head: headOf(log) }))).verdicts, (await reads(held, () => ({ entries: [], head: headOf(log) }))).verdicts, opens(copy, tablet), opens(copy, browser), copy.read_at])
      .toEqual([["withheld"], ["withheld"], "removed", "removed", NOW - 500]);
    for (let seq = 0; seq < log.texts.length - 1; seq++) {
      const old = upTo(log, seq);
      for (const after of [log.texts.length - 1, null]) {
        const t = await takeAt(copy, pageOf(old, after), after);
        expect([t.verdict, t.copy, t.read]).toEqual(["older", { ...copy, seen_at: NOW }, null]);
      }
      expect(heardHead(copy, { list: log.list, head: headOf(old) }, NOW)).toEqual({ copy: { ...copy, seen_at: NOW }, verdict: "older" });
    }
    const again = await reads(copy, serves(log));
    expect([lastOf(again), again.copy.read_at]).toEqual(["caught_up", NOW]);
  });

  test("loose entries: ignored, capped at LOOSE_ENTRIES_MAX, replaced by member entry, and short-circuited on second continuation", async () => {
    const copy = await followDesk(BASE);
    const junk = await grow(BASE, [[mallory, deviceOf(mallory)], [mallory, pcOf(eve, 7)], [mallory, removeOf(phone)], [mallory, inviteOf(eve)], [eve, joinOf(mallory, 8, eve)]]);
    const shown = await reads(copy, serves(junk));
    const honest = await add(BASE, owner, deviceOf(tablet));
    const back = await reads(shown.copy, serves(honest));
    expect([lastOf(shown), shown.copy.entries.length, shown.copy.state, footingOf(shown.copy), opens(shown.copy, mallory), opens(shown.copy, phone), pcOfKey(shown.copy, eve.key), shownPcs(shown.copy).map((r) => r.endpoint),
      shown.last.changes, gossipHead(shown.copy), servePage(shown.copy, { list: BASE.list, after: 4 }, 10)?.entries, signingPlace(listCopy(shown.copy) ?? { entries: [], state: stateOf(copy) }, headOf(BASE)),
      back.verdicts, back.copy.entries, opens(back.copy, tablet), back.copy])
      .toEqual(["caught_up", junk.texts.length, copy.state, headOf(BASE), "never_added", "drive", null, [E(1), E(2)], EMPTY_CHANGES, { list: BASE.list, place: headOf(BASE) }, [],
        { list: BASE.list, prev: headOf(BASE).hash, seq: 5 }, ["asks_after", "caught_up"], honest.texts, "drive", await followDesk(honest)]);

    const exactJunk = await addEpochs(BASE, mallory, LOOSE_ENTRIES_MAX, -1);
    const [exact, over1] = [await reads(copy, serves(exactJunk)), await reads(copy, serves(await add(exactJunk, mallory, epochOf(0))))];
    expect([lastOf(exact), exact.copy.entries.length, lastOf(over1), over1.last.code, over1.copy.entries.length])
      .toEqual(["caught_up", BASE.texts.length + LOOSE_ENTRIES_MAX, "refused", "loose", BASE.texts.length + LOOSE_ENTRIES_MAX]);
    const bigJunk = await addEpochs(exactJunk, mallory, 9, -1);
    for (const limit of [5, PAGE_ENTRIES_MAX]) {
      const s = await reads(copy, serves(bigJunk, limit));
      const a = await reads(s.copy, serves(bigJunk, limit));
      expect([lastOf(s), s.last.code, s.copy.entries.length - BASE.texts.length, s.copy.state, lastOf(a), a.copy, a.pages, (await reads(s.copy, serves(honest))).copy.entries])
        .toEqual(["refused", "loose", LOOSE_ENTRIES_MAX, copy.state, "refused", s.copy, 1, honest.texts]);
    }

    const two = await addEpochs(BASE, mallory, 2, -1);
    const loose = (await reads(copy, serves(two))).copy;
    const w = await takeAt(loose, { ...pageOf(two, 4), head: { seq: 6, hash: FAKE_HASH } }, 4, NOW + 7);
    const [a, b] = [await addEpochs(BASE, eve, 2, -1), await addEpochs(BASE, tablet, 2, -1)];
    let asked = 0;
    const second = await reads(loose, (ask) => at([{ ...pageOf(a, ask.after), entries: [] }, pageOf(a, ask.after, 1), pageOf(b, ask.after, 1)], asked++));
    expect([w.verdict, w.read, w.copy, second.verdicts, second.pages, second.copy.entries, second.copy.state])
      .toEqual(["withheld", null, { ...loose, seen_at: NOW + 7 }, ["asks_after", "more", "asks_after"], 3, a.texts.slice(0, 6), copy.state]);
  });

  test("read bounds, page form validation, log_full, and single-character corruption healing", async () => {
    const log = await grow(BASE, [[owner, deviceOf(tablet)], [owner, epochOf(0)]]);
    const copy = await followDesk(upTo(log, 5));
    const drained = await drain(copy, (ask) => ((ask.after ?? 0) < 6 ? { entries: [at(log.texts, (ask.after ?? 0) + 1)], head: { seq: 60, hash: FAKE_HASH } } : { entries: [], head: { seq: 6, hash: FAKE_HASH } }));
    let long = BASE;
    for (let i = 0; i < READ_PAGES_MAX + 6; i++) long = await add(long, owner, deviceOf(await spareKey(i)));
    const first = await reads(await followDesk(BASE), serves(long, 1));
    const second = await reads(first.copy, serves(long, 1), "service", NOW + 30);
    expect([drained.pages <= 6, drained.ask, at(drained.verdicts, drained.verdicts.length - 1), drained.copy.entries, drained.copy.alarm, drained.copy.read_at,
      first.pages, lastOf(first), first.last.read, first.copy.entries.length, first.copy.read_at, first.verdicts.slice(0, -1).every((v) => v === "more"), second.pages, lastOf(second), second.copy.entries, second.copy.read_at])
      .toEqual([true, null, "stuck", log.texts.slice(0, 7), null, copy.read_at, READ_PAGES_MAX, "spent", null, BASE.texts.length + READ_PAGES_MAX, NOW, true, 6, "caught_up", long.texts, NOW + 30]);
    expect(takePage(copy, { ...startRead(copy, "service"), left: -1 }, pageOf(log, 5), NOW)).rejects.toThrow(RangeError);

    const ownerCopy = await followOwner(BASE);
    const read = startRead(ownerCopy, "service");
    const good = pageOf(BASE, 4);
    for (const page of [null, [], "page", { ...good, entries: "x" }, { ...good, entries: [1] }, { ...good, head: null }, { ...good, head: { seq: -1, hash: BASE.list } }, { ...good, head: { seq: 1, hash: "x" } },
      { ...good, after: 3 }, { ...good, after: null }, { ...good, after: "4" }, { ...good, after: 1.5 }]) {
      expect(await takePage(ownerCopy, read, page as ListPage, NOW)).toMatchObject({ verdict: "refused", code: "page_form", copy: ownerCopy, read: null });
    }
    expect(await takeAt(ownerCopy, pageOf(BASE, 9), 9)).toMatchObject({ verdict: "withheld", copy: ownerCopy, read: null });
    expect(takePage(ownerCopy, { ...read, list: OTHER.list }, good, NOW)).rejects.toThrow(RangeError);
    const overMax = await addEpochs(BASE, owner, PAGE_ENTRIES_MAX + 8, 0);
    const capped = await takeAt(ownerCopy, { list: overMax.list, after: 4, entries: overMax.texts.slice(5), head: headOf(overMax) });
    expect([capped.verdict, capped.copy.entries.length, capped.read?.after]).toEqual(["more", 5 + PAGE_ENTRIES_MAX, 4 + PAGE_ENTRIES_MAX]);

    const base0 = await followOwner(await start());
    const last = await signed({ list: base0.list, texts: Array.from({ length: LIST_ENTRIES_MAX - 2 }, () => ""), hashes: Array.from({ length: LIST_ENTRIES_MAX - 2 }, () => PAD_HASH) }, owner,
      kindBody({ issued_at: T0, list: base0.list, prev: PAD_HASH, seq: LIST_ENTRIES_MAX - 2, signer: owner.key }, { kind: "epoch", epoch: 0, opens: "0b".repeat(32), link: new Uint8Array(61) }));
    const filler = at(base0.entries, 0);
    const nearFull: FollowerCopy = { ...base0, entries: [filler, ...Array.from({ length: LIST_ENTRIES_MAX - 3 }, () => filler), at(last.texts, LIST_ENTRIES_MAX - 2)], state: { ...stateOf(base0), footing: headOf(last) } };
    const more = await grow(last, [[owner, epochOf(0)], [owner, epochOf(1)], [owner, epochOf(2)]]);
    const full = await takeAt(nearFull, pageOf(more, LIST_ENTRIES_MAX - 2));
    const fullAgain = await takeAt(full.copy, pageOf(more, LIST_ENTRIES_MAX - 1));
    expect([full.verdict, full.code, full.at, full.copy.entries.length, full.read, full.copy.read_at, stateOf(full.copy).epoch, fullAgain.verdict, fullAgain.code, fullAgain.copy])
      .toEqual(["refused", "log_full", LIST_ENTRIES_MAX, LIST_ENTRIES_MAX, null, nearFull.read_at, 1, "refused", "log_full", full.copy]);

    const longLog = await LONG;
    const whole = await followDesk(longLog);
    const said = new Map<string, number>();
    for (let held = 0; held < longLog.texts.length - 1; held += 3) {
      const part = held === 0 ? pinned(longLog, DESK, ADDED) : await followDesk(upTo(longLog, held));
      const page = pageOf(longLog, part.entries.length === 0 ? null : held);
      for (const [index, text] of page.entries.entries()) {
        for (const place of [0, 30, Math.floor(text.length / 2), text.length - 90, text.length - 40, text.length - 1]) {
          const taken = await takeAt(part, { ...page, entries: page.entries.map((e, o) => (o === index ? flipped(e, place) : e)) });
          const word = `${taken.verdict} ${taken.code ?? ""}`.trim();
          said.set(word, (said.get(word) ?? 0) + 1);
          expect([word.split(" ")[0], taken.copy.entries, taken.copy.read_at, (await reads(taken.copy, serves(longLog))).copy])
            .toEqual(["refused", longLog.texts.slice(0, Math.max((page.after ?? -1) + 1 + index, part.entries.length)), part.read_at, whole]);
        }
      }
    }
    expect([...said.keys()].sort()).toEqual(["refused entry_malformed", "refused signature_invalid"]);
  }, 30_000);

  test("behind member stops at unreadable entry, reports everyone gone, persists stop across save, and rejects unmet pin as stopped", async () => {
    const { behind, stopping } = await behindLog(0, mallory);
    const after = await add(stopping, owner, removeOf(phone));
    const copy = await followDesk(behind);
    const stopped = await reads(copy, serves(after));
    const kept = await saved(stopped.copy);
    const went = await reads(copy, serves(await addRaw(await add(behind, owner, removeOf(phone)), mallory, { kind: "later_kind", v: 2 })));
    const unmet = (await reads(pinned(stopping, PC(tower, 3), ADDED), serves(stopping))).copy;
    expect([standing(copy), stateOf(copy).behind, opens(copy, phone), lastOf(stopped), standing(stopped.copy), stopped.copy.entries, stopped.copy.stop, stateOf(stopped.copy).needs_replay,
      opens(stopped.copy, phone), opens(stopped.copy, owner), shownPcs(stopped.copy), pcOfKey(stopped.copy, desk.key),
      followStep(kept, NOW, { event: "tick", asked_at: null, busy: true }), followStep(kept, NOW, { event: "session", since: null }),
      lastOf(went), standing(went.copy), went.last.changes.devices.removed.map((r) => [who(r.key), r.ended]), went.last.changes.devices.added, went.last.changes.pcs.removed.map((r) => r.endpoint),
      standing(unmet), followStep(unmet, NOW, { event: "tick", asked_at: null, busy: true }), followStep(unmet, NOW, { event: "doorbell" })])
      .toEqual(["in", 5, "drive", "needs_newer_client", "stopped", behind.texts, at(stopping.texts, 6), { seq: 6, hash: at(stopping.hashes, 6) }, "stopped", "stopped", [], null,
        { do: "wait", until: null }, { do: "decide" }, "needs_newer_client", "stopped", [["owner", null], ["phone", 6]], [], [E(1), E(2)], "stopped", { do: "wait", until: null }, { do: "wait", until: null }]);
    for (const log of [after, behind, await add(behind, owner, deviceOf(tablet))]) { const r = await reads(kept, serves(log)); expect([lastOf(r), r.copy]).toEqual(["needs_newer_client", kept]); }
  });
});

describe("two members and a service that shows them two things", () => {
  test("compareHeads, peer serving, gossip recovery of withheld removal and loose tails", async () => {
    const [short, long, none] = [await followOwner(upTo(BASE, 2)), await followDesk(BASE), pinned(BASE, DEVICE(phone), CARRIED)];
    const v = (c: FollowerCopy, theirs: unknown) => compareHeads(c, theirs as ReturnType<typeof gossipHead>).verdict;
    const expectedRead: FollowRead = { source: "peer", list: BASE.list, after: 2, back: false, left: READ_PAGES_MAX - 1, carry: null, common: 0, parted: null };
    expect([v(short, gossipHead(long)), v(long, gossipHead(short)), v(long, gossipHead(long)), v(none, gossipHead(long)), v(long, gossipHead(none)), v(none, gossipHead(none)),
      v(long, { list: BASE.list, place: { seq: 2, hash: FAKE_HASH } }), v(long, { list: BASE.list, place: { seq: 4, hash: at(BASE.hashes, 3) } }), v(long, { list: BASE.list, place: "x" }),
      v(long, { list: OTHER.list, place: null }), v(long, null), v(long, { list: OTHER.list, place: gossipHead(long).place }),
      compareHeads(long, gossipHead(short)).read, compareHeads(short, gossipHead(long)).read, compareHeads(long, { list: BASE.list, place: { seq: 3, hash: FAKE_HASH } }).read,
      compareHeads(long, { list: BASE.list, place: { seq: 0, hash: FAKE_HASH } }).read, compareHeads(long, { list: BASE.list, place: "x" } as unknown as ReturnType<typeof gossipHead>).read])
      .toEqual(["behind", "ahead", "same", "behind", "ahead", "same", "differs", "differs", "differs", "not_my_list", "not_my_list", "not_my_list", null, expectedRead, expectedRead, null, null]);

    const removed = await add(BASE, owner, removeOf(phone));
    for (const limit of [1, 2, PAGE_ENTRIES_MAX]) {
      const [pc, device] = [await followDesk(BASE, NOW - 500), await followOwner(removed)];
      const met = await gossip(pc, device, limit);
      const still = await reads(met.a, serves(BASE));
      expect([opens(pc, phone), met.said, opens(met.a, phone), gossipHead(met.a), gossipHead(met.b), met.a.read_at, met.a.alarm, met.b, lastOf(still), opens(still.copy, phone), still.copy.read_at])
        .toEqual(["drive", ["a behind caught_up"], "removed", gossipHead(device), gossipHead(device), NOW - 500, null, device, "older", "removed", NOW - 500]);
    }

    const real = await grow(BASE, [[owner, deviceOf(tablet)], [tablet, removeOf(phone)]]);
    const junk = await grow(BASE, [[mallory, deviceOf(mallory)], [mallory, removeOf(owner)], [mallory, epochOf(0)]]);
    for (const limit of [1, PAGE_ENTRIES_MAX]) {
      const [fooled, honest] = [(await reads(await followDesk(BASE), serves(junk))).copy, await followOwner(real)];
      const met = await gossip(fooled, honest, limit);
      expect([met.a.entries, met.b.entries, met.a.alarm, met.b.alarm, met.a.state]).toEqual([real.texts, real.texts, null, null, honest.state]);
    }
    const withTail = (await reads(await followDesk(real), serves(await grow(real, [[mallory, deviceOf(mallory)], [mallory, epochOf(0)]])))).copy;
    const head = headOf(real);
    expect([withTail.entries.length, servePage(withTail, { list: real.list, after: 3 }, 2), servePage(withTail, { list: real.list, after: null }, 3), servePage(withTail, { list: real.list, after: 5 }, 50),
      servePage(withTail, { list: real.list, after: 6 }, 50)?.entries, servePage(withTail, { list: real.list, after: 60 }, 50)?.entries, servePage(withTail, { list: real.list, after: 3 }, 0),
      servePage(pinned(real, DEVICE(phone), CARRIED), { list: real.list, after: null }, 5)])
      .toEqual([9, { list: real.list, after: 3, entries: real.texts.slice(4, 6), head }, { list: real.list, after: null, entries: real.texts.slice(0, 3), head }, { list: real.list, after: 5, entries: [at(real.texts, 6)], head }, [], [], null, null]);
    for (const bad of [null, { list: OTHER.list, after: 3 }, { list: real.list, after: -1 }, { list: real.list, after: "3" }, { list: real.list }]) expect(servePage(withTail, bad as FollowRead, 5)).toBeNull();
    const short3 = await followOwner(upTo(BASE, 3));
    const ask3 = startRead(short3, "peer");
    const page3 = servePage(withTail, ask3, 5)!;
    expect(await takePage(short3, ask3, { ...page3, after: 2 }, NOW)).toMatchObject({ verdict: "refused", code: "page_form", copy: short3 });
    expect(await takePage(short3, ask3, page3, NOW)).toMatchObject({ verdict: "caught_up", copy: { entries: real.texts, read_at: short3.read_at } });
  });

  test("forks via gossip, alarm freeze behavior, removed-key fork, and unsigned/forged non-forks", async () => {
    const [one, two] = [await grow(BASE, [[phone, deviceOf(tablet)], [tablet, epochOf(0)]]), await grow(BASE, [[owner, removeOf(phone)]])];
    for (const limit of [1, 2, PAGE_ENTRIES_MAX]) {
      const met = await gossip(await followDesk(one), await followOwner(two), limit);
      const again = await gossip(met.a, met.b, limit);
      expect([met.said.slice(0, 2), met.a.alarm, met.b.alarm, met.a.entries, met.b.entries, (await saved(met.a)).alarm?.seq, (await saved(met.b)).alarm?.seq, again.a, again.b]).toEqual([
        ["a differs fork", "b behind fork"],
        { code: "fork", source: "peer", seq: 5, by: owner.key, at: NOW, devices: [owner.key, phone.key, tablet.key].sort(), pcs: [E(1), E(2)] },
        { code: "fork", source: "peer", seq: 5, by: phone.key, at: NOW, devices: [owner.key], pcs: [E(1), E(2)] },
        one.texts, two.texts, 5, 5, met.a, met.b,
      ]);
    }
    const alarmed = (await gossip(await followDesk(upTo(one, 5)), await followOwner(two))).a;
    const later = await grow(upTo(one, 5), [[owner, deviceOf(browser)], [owner, pcOf(tower, 3)], [owner, removeOf(tablet)]]);
    const read = await reads(alarmed, serves(later));
    const calm = { ...read.copy, alarm: null };
    expect([opens(alarmed, owner), opens(alarmed, phone), opens(alarmed, tablet), lastOf(read), read.copy.entries, read.copy.alarm, opens(read.copy, browser), opens(read.copy, tablet), opens(read.copy, phone),
      pcOfKey(read.copy, tower.key), pcOfKey(read.copy, desk.key), shownPcs(read.copy).map((r) => r.endpoint), shownDevices(read.copy).map((r) => who(r.key)), opens(calm, browser), pcOfKey(calm, tower.key)])
      .toEqual(["drive", "drive", "drive", "caught_up", later.texts, alarmed.alarm, "frozen", "removed", "drive", null, E(1), [E(1), E(2)], ["owner", "phone"], "drive", E(3)]);

    const real = await grow(BASE, [[owner, removeOf(phone)], [owner, deviceOf(tablet)]]);
    const copy = await followDesk(real);
    const [other, padded] = [await grow(BASE, [[phone, removeOf(owner)]]), await grow(BASE, [[mallory, epochOf(0)], [phone, removeOf(owner)]])];
    const [shown, cut, none, led] = await Promise.all([takeAt(copy, pageOf(other, 4), 4), takeAt(copy, { ...pageOf(other, 4), entries: [at(other.texts, 5), "junk"] }, 4),
      takeAt(copy, { ...pageOf(other, 4), entries: ["junk", at(other.texts, 5)] }, 4), takeAt(copy, pageOf(padded, 4), 4)]);
    expect([shown.verdict, shown.at, shown.copy.alarm?.source, shown.copy.alarm?.by, shown.copy.entries, opens(shown.copy, owner), opens(shown.copy, phone),
      cut.verdict, cut.at, cut.copy.alarm?.by, none.verdict, none.copy.alarm, none.copy.entries, led.verdict, led.at, led.copy.alarm?.by])
      .toEqual(["fork", 5, "service", phone.key, real.texts, "drive", "removed", "fork", 5, phone.key, "stuck", null, real.texts, "fork", 5, phone.key]);

    const strangers = await grow(BASE, [[mallory, removeOf(owner)], [mallory, deviceOf(mallory)], [mallory, epochOf(0)]]);
    const forged = { ...strangers, texts: [...BASE.texts, swapSig(at((await add(BASE, owner, removeOf(desk))).texts, 5), at(strangers.texts, 5))] };
    for (const answer of [
      () => ({ entries: [], head: { seq: 3, hash: FAKE_HASH } }), () => ({ entries: [], head: { seq: 6, hash: FAKE_HASH } }),
      (r: FollowRead) => ({ ...pageOf(real, r.after), head: { seq: 3, hash: FAKE_HASH } }), serves(strangers), serves(strangers, 1),
      (r: FollowRead) => ({ ...pageOf(forged, r.after), head: { seq: 5, hash: FAKE_HASH } }), serves(await add(BASE, tablet, epochOf(0))),
      serves(await add(upTo(real, 5), phone, epochOf(0))), (r: FollowRead) => ({ entries: r.after === 6 ? [at(strangers.texts, 7)] : [], head: { seq: 99, hash: FAKE_HASH } }),
    ] as ((r: FollowRead) => ListPage)[]) {
      for (const source of ["service", "peer"] as const) {
        const res = await reads(copy, answer, source);
        expect([at(res.verdicts, 0), res.verdicts.every((x) => ["stuck", "more", "withheld"].includes(x)), res.copy, res.pages <= 6]).toEqual(["stuck", true, copy, true]);
      }
    }
    const more = await add(real, owner, epochOf(0));
    expect((await reads(copy, serves(more))).copy.entries).toEqual(more.texts);
  });

  test("the account service alone shows a member another history that a member signed: it looks under its footing for the place, and gets the alarm", async () => {
    const real = await grow(BASE, [[owner, removeOf(phone)], [owner, deviceOf(tablet)], [tablet, epochOf(0)], [owner, epochOf(1)]]);
    for (let parts = 4; parts <= 7; parts++) {
      let other = await add(upTo(real, parts - 1), owner, deviceOf(browser));
      for (let more = 0; more < 6; more++) {
        other = await add(other, browser, more === 0 ? deviceOf(eve) : epochOf(parts > 7 ? more + 1 : more - 1));
        for (const limit of [1, 3, PAGE_ENTRIES_MAX]) {
          const read = await reads(await followDesk(real), serves(other, limit));
          expect([lastOf(read), read.last.at, read.copy.alarm?.seq, who(read.copy.alarm?.by ?? ""), read.copy.entries, opens(read.copy, browser), opens(read.copy, eve), opens(read.copy, tablet), read.pages <= 12 + Math.ceil(8 / limit)])
            .toEqual(["fork", parts, parts, "owner", real.texts, "never_added", "never_added", "drive", true]);
        }
      }
    }
  }, 30_000);
});

describe("entries that a member signed and left behind", () => {
  const raced = (async () => ({ lost: await add(BASE, owner, epochOf(0)), log: await add(await add(BASE, phone, deviceOf(tablet)), owner, epochOf(0)) }))();
  const shows = (other: Log, limit = PAGE_ENTRIES_MAX) => (ask: FollowRead): ListPage =>
    ((ask.after ?? -1) < other.texts.length - 1 ? pageOf(other, ask.after, limit) : { list: other.list, after: ask.after, entries: [], head: headOf(other) });

  test("lost attempt (single or multi-entry up to ATTEMPT_ENTRIES_MAX) is refused without alarm; exceeding max or signed-on by another member is a fork", async () => {
    const { lost, log } = await raced;
    const pc = await followDesk(log);
    for (const limit of [1, 2, PAGE_ENTRIES_MAX]) {
      const r = await reads(pc, shows(lost, limit));
      expect([lastOf(r), r.last.code, r.last.at, r.copy, r.last.changes]).toEqual(["refused", "chain_broken", 5, pc, EMPTY_CHANGES]);
    }
    const later = await reads(pc, serves(await add(log, owner, deviceOf(browser))));
    const [lostPost, logPost] = [await grow(BASE, [[owner, removeOf(phone)], [owner, epochOf(0)]]), await grow(BASE, [[phone, deviceOf(tablet)], [owner, removeOf(phone)], [owner, epochOf(0)]])];
    const pcPost = await followDesk(logPost);
    for (const limit of [1, 2, PAGE_ENTRIES_MAX]) {
      const r = await reads(pcPost, shows(lostPost, limit));
      expect([lastOf(r), r.last.code, r.last.at, r.copy]).toEqual(["refused", "chain_broken", 5, pcPost]);
    }
    const maxPost = await addEpochs(upTo(logPost, 4), owner, ATTEMPT_ENTRIES_MAX, 0);
    const [whole, more] = [await takeAt(pcPost, pageOf(maxPost, 4), 4), await takeAt(pcPost, pageOf(await add(maxPost, owner, epochOf(ATTEMPT_ENTRIES_MAX)), 4), 4)];
    const other = await add(await add(lost, owner, pcOf(tower, 3)), tower, deviceOf(browser, "bound"));
    const alone = await reads(pc, shows(lost));
    const then = await reads(alone.copy, shows(other));
    expect([lastOf(later), later.copy.alarm, opens(later.copy, browser), whole.verdict, whole.code, whole.copy.alarm, more.verdict, more.at, more.copy.alarm?.by, lastOf(alone), alone.copy.alarm, lastOf(then), then.copy.alarm?.seq])
      .toEqual(["caught_up", null, "drive", "refused", "chain_broken", null, "fork", 5, owner.key, "refused", null, "fork", 5]);
    for (const limit of [1, 2, 3, PAGE_ENTRIES_MAX]) {
      const r = await reads(pc, shows(other, limit));
      expect([lastOf(r), r.last.at, r.copy.alarm?.seq, who(r.copy.alarm?.by ?? ""), r.copy.entries]).toEqual(["fork", 5, 5, "owner", log.texts]);
    }
    const [peer, fooled] = [await followOwner(other), await followed(lost, DEVICE(phone), allowedAt(lost, 1))];
    for (const limit of [1, PAGE_ENTRIES_MAX]) {
      const [m1, m2] = [await gossip(pc, peer, limit), await gossip(pc, fooled, limit)];
      expect([m1.a.alarm?.seq, m1.b.alarm?.seq, m2.a.alarm, m2.a.entries, m2.b.alarm?.seq, who(m2.b.alarm?.by ?? ""), m2.b.entries]).toEqual([5, 5, null, log.texts, 5, "phone", lost.texts]);
    }
  });

  test("non-attempts stay forks, loose/forged padding changes nothing, and later fork preserves first alarm", async () => {
    const { lost, log } = await raced;
    const [pc, short] = [await followDesk(log), await followDesk(await add(BASE, phone, deviceOf(tablet)))];
    const [onLoose, removed] = [await grow(BASE, [[mallory, epochOf(0)], [owner, epochOf(0)]]), await grow(BASE, [[owner, removeOf(phone)], [phone, epochOf(0)], [owner, epochOf(0)]])];
    const held = await followDesk(removed);
    const [never, stood, gone] = await Promise.all([takeAt(short, pageOf(lost, 4), 4), takeAt(pc, pageOf(onLoose, 4), 4), takeAt(held, pageOf(await add(BASE, phone, deviceOf(tablet)), 4), 4)]);
    const far = { seq: 90, hash: FAKE_HASH };
    const asked = await takeAt(pc, { ...pageOf(lost, 4), head: far }, 4);
    const nothing = await takePage(asked.copy, asked.read ?? startRead(pc, "service"), { entries: [], head: far }, NOW);
    const realT = await add(lost, owner, pcOf(tower, 3));
    const forged = swapSig(at((await add(realT, tower, epochOf(0))).texts, 7), at((await add(realT, mallory, epochOf(0))).texts, 7));
    const taken = await takeAt(pc, { list: log.list, after: 4, entries: [at(lost.texts, 5), at(realT.texts, 6), forged], head: { seq: 7, hash: FAKE_HASH } }, 4);
    expect([never.verdict, never.copy.alarm?.by, stood.verdict, stood.at, stood.copy.alarm?.by, footingOf(held).seq, gone.verdict, gone.at, gone.copy.alarm?.by,
      asked.verdict, asked.read?.after, asked.read?.carry?.texts, asked.copy, nothing.verdict, nothing.code, nothing.read, nothing.copy, taken.verdict, taken.code, taken.copy])
      .toEqual(["fork", owner.key, "fork", 5, owner.key, 7, "fork", 5, phone.key, "stuck", 5, [at(lost.texts, 5)], pc, "refused", "chain_broken", null, pc, "refused", "chain_broken", pc]);

    const padded = await grow(lost, [[mallory, deviceOf(mallory)], [mallory, epochOf(1)]]);
    for (const limit of [1, PAGE_ENTRIES_MAX]) { const r = await reads(pc, shows(padded, limit)); expect([lastOf(r), r.last.code, r.copy]).toEqual(["refused", "chain_broken", pc]); }
    for (const [other, verdict, by] of [
      [await grow(lost, [[mallory, epochOf(1)], [phone, epochOf(1)]]), "fork", "owner"],
      [await grow(BASE, [[mallory, epochOf(0)], [owner, epochOf(0)]]), "fork", "owner"],
      [await grow(BASE, [[mallory, epochOf(0)], [eve, epochOf(0)], [mallory, epochOf(0)], [phone, epochOf(0)]]), "fork", "phone"],
      [await grow(lost, [[mallory, epochOf(1)], [eve, epochOf(1)], [mallory, epochOf(1)]]), "refused", null],
      [await grow(BASE, [[mallory, epochOf(0)], [eve, epochOf(0)], [mallory, epochOf(0)]]), "stuck", null],
    ] as const) {
      for (const limit of [1, 2, 3, PAGE_ENTRIES_MAX]) {
        const r = await reads(pc, shows(other, limit));
        expect([lastOf(r), r.copy.alarm === null ? null : who(r.copy.alarm.by), r.copy.alarm?.seq ?? null, r.copy.entries]).toEqual([verdict, by, by === null ? null : 5, log.texts]);
      }
    }
    const [one, two] = [await grow(BASE, [[phone, deviceOf(tablet)]]), await grow(BASE, [[owner, removeOf(phone)]])];
    const first = await takeAt(await followDesk(one), pageOf(two, 4), 4);
    const later = await grow(one, [[owner, deviceOf(browser)], [owner, epochOf(0)]]);
    const next = await reads(first.copy, serves(later), "service", NOW + 100);
    const second = await takeAt(next.copy, pageOf(await grow(upTo(later, 5), [[owner, removeOf(phone)], [tablet, epochOf(0)]]), 5), 5, NOW + 200);
    expect([first.verdict, lastOf(next), opens(next.copy, browser, NOW + 100), second.verdict, second.at, second.copy.alarm, opens(second.copy, browser, NOW + 200)])
      .toEqual(["fork", "caught_up", "frozen", "fork", 6, first.copy.alarm, "frozen"]);
  });
});

describe("what a page costs, and what a read costs", () => {
  async function verifies<T>(call: () => Promise<T>) { const spy = spyOn(crypto.subtle, "verify"); try { return { result: await call(), count: spy.mock.calls.length }; } finally { spy.mockRestore(); } }

  test("signature verification counts per page, replay only on real fork, liar short-circuits, and logarithmic bisection", async () => {
    const real = await addEpochs(BASE, owner, 120, 0);
    const [copy, top] = [await followDesk(real), real.texts.length - 1];
    const alt = await add(upTo(real, top - 1), mallory, epochOf(0));
    const claimed = swapSig(at((await add(alt, owner, epochOf(0))).texts, top + 1), at((await add(alt, mallory, epochOf(0))).texts, top + 1));
    const [lostLog, forked, nextLog] = await Promise.all([add(upTo(real, top - 1), owner, epochOf(500)), grow(upTo(real, top - 1), [[owner, epochOf(500)], [phone, epochOf(501)]]), add(real, owner, epochOf(120))]);
    const crafted = await verifies(() => takeAt(copy, { list: real.list, after: top - 1, entries: [at(alt.texts, top), claimed], head: { seq: top + 1, hash: FAKE_HASH } }, top - 1));
    const left = await verifies(() => takeAt(copy, pageOf(lostLog, top - 1), top - 1));
    const proven = await verifies(() => takeAt(copy, pageOf(forked, top - 1), top - 1));
    const plain = await verifies(() => takeAt(copy, pageOf(nextLog, top)));
    expect([crafted.result.verdict, crafted.result.copy.alarm, crafted.count <= 2, left.result.verdict, left.result.code, left.count <= 2,
      proven.result.verdict, proven.result.read, proven.count > top, proven.count <= top + 7, plain.result.verdict, plain.count])
      .toEqual(["stuck", null, true, "refused", "chain_broken", true, "fork", null, true, true, "caught_up", 1]);

    const shortReal = await grow(BASE, [[owner, deviceOf(tablet)], [owner, epochOf(0)], [owner, epochOf(1)], [owner, epochOf(2)]]);
    const [shortCopy, sTop] = [await followDesk(shortReal), shortReal.texts.length - 1];
    const sAlt = await grow(upTo(shortReal, sTop - 1), [[mallory, epochOf(0)], [mallory, epochOf(0)]]);
    const fake = { seq: 99, hash: FAKE_HASH };
    for (const liar of [
      (ask: FollowRead) => (ask.after === sTop ? { list: shortReal.list, after: ask.after, entries: [at(sAlt.texts, sTop + 1)], head: fake } : { list: shortReal.list, after: ask.after, entries: shortReal.texts.slice((ask.after ?? -1) + 1), head: fake }),
      (ask: FollowRead) => { const a = ask.after ?? -1; return a === sTop ? { entries: [], head: { seq: sTop, hash: FAKE_HASH } } : { entries: shortReal.texts.slice(a + 1, a + 2), head: { seq: a + 1 >= sTop ? 3 : sTop, hash: FAKE_HASH } }; },
    ]) {
      const d = await drain(shortCopy, liar, 4 * READ_PAGES_MAX, NOW + 9);
      expect([d.pages <= 6, d.ask, d.last?.verdict, d.copy.entries, d.copy.read_at, d.copy.alarm]).toEqual([true, null, "stuck", shortReal.texts, shortCopy.read_at, null]);
    }
    const unchained = await Promise.all(Array.from({ length: shortReal.texts.length }, (_, i) => {
      const b: Log = { list: shortReal.list, texts: Array.from({ length: i + 1 }, () => ""), hashes: Array.from({ length: i + 1 }, () => PAD_HASH) };
      return signed(b, mallory, { ...placeOf(b, mallory), kind: "epoch", v: 1, own: [] });
    }));
    const uDrain = await drain(shortCopy, (ask) => ({ list: shortReal.list, after: ask.after, entries: [at(at(unchained, ask.after ?? 0).texts, (ask.after ?? 0) + 1)], head: fake }), 50);
    const bisected = await reads(await followDesk(await addEpochs(BASE, owner, 60, 0)), serves(await addEpochs(await add(BASE, owner, deviceOf(browser)), browser, 59, -1)));
    expect([uDrain.ask, uDrain.pages < 10, uDrain.copy, lastOf(bisected), bisected.copy.alarm?.seq, bisected.pages <= 10]).toEqual([null, true, { ...shortCopy, seen_at: NOW }, "fork", 5, true]);
  });
});

describe("verdicts, second-read edge cases, and key hand-over", () => {
  test("head before entries, stop/pin-loss change events, v2 entry 0, allowed-at-later-head, and loose-tail hints", async () => {
    const [log, baseCopy] = [await grow(BASE, [[owner, deviceOf(tablet)], [owner, epochOf(0)]]), await followDesk(BASE, NOW - 50)];
    const [beforeHead, oldEmpty] = [await takeAt(baseCopy, { ...pageOf(log, 4), head: headOf(upTo(log, 2)) }), await takeAt(baseCopy, { entries: [], head: headOf(upTo(log, 2)) })];
    const { behind, stopping } = await behindLog(0, mallory);
    const stopRes = await takeAt(await followDesk(behind), pageOf(stopping, 5));
    const log0 = await start();
    const migrated = await followed(log0, DESK, { how: "migrated", admitted: [owner.key] });
    const [carried, came] = [await takeAt(migrated, pageOf(await add(log0, owner, carriedOf(tablet)), 0)), await takeAt(await followDesk(upTo(BASE, 1)), pageOf(BASE, 1))];
    expect([beforeHead.verdict, beforeHead.code, beforeHead.at, beforeHead.copy.entries, beforeHead.changes.devices.added.map((r) => who(r.key)), opens(beforeHead.copy, tablet), beforeHead.copy.read_at, beforeHead.read,
      oldEmpty.verdict, oldEmpty.copy, stopRes.verdict, opens(stopRes.copy, phone), stopRes.changes.devices.removed.map((r) => who(r.key)), stopRes.changes.pcs.removed.map((r) => r.endpoint),
      standing(migrated), opens(migrated, owner), carried.verdict, standing(carried.copy), opens(carried.copy, owner), carried.changes.devices.removed.map((r) => who(r.key)), carried.changes.devices.added,
      came.changes.devices.added.map((r) => who(r.key)), came.changes.pcs.added.map((r) => r.endpoint), came.changes.devices.removed])
      .toEqual(["refused", "page_form", 2, log.texts, ["tablet"], "drive", NOW - 50, null, "older", { ...baseCopy, seen_at: NOW }, "needs_newer_client", "stopped", ["owner", "phone"], [E(1), E(2)],
        "in", "drive", "caught_up", "waiting", "waiting", ["owner"], [], ["owner", "phone"], [E(1), E(2)], []]);

    const v2First = await signed(null, owner, { ...placeOf(null, owner), kind: "genesis", v: 2, own: [] });
    const v2Taken = await takeAt(pinned(v2First, DEVICE(owner), GENESIS), pageOf(v2First, null));
    expect([v2Taken.verdict, v2Taken.copy.entries, v2Taken.copy.state, v2Taken.copy.stop, standing(v2Taken.copy)]).toEqual(["needs_newer_client", [], null, at(v2First.texts, 0), "stopped"]);
    for (const c of [v2Taken.copy, await saved(v2Taken.copy)]) {
      const again = await takeAt(c, pageOf(v2First, null));
      expect([standing(c), followStep(c, NOW, { event: "doorbell" }), followStep(c, NOW, { event: "tick", asked_at: null, busy: true }), shownPcs(c), opens(c, owner), again.verdict, again.copy])
        .toEqual(["stopped", { do: "wait", until: null }, { do: "wait", until: null }, [], "stopped", "needs_newer_client", c]);
    }
    const others = pinned(v2First, DEVICE(phone), GENESIS);
    const [notMine, migV2] = [await takeAt(others, pageOf(v2First, null)), await takeAt(pinned(v2First, DESK, { how: "migrated", admitted: [phone.key] }), pageOf(v2First, null))];
    const withStop = (text: string, stop: string) => rewritten(text, (s) => { s["stop"] = stop; });
    const on = await readSave(withStop(writeSave(pinned(BASE, DEVICE(owner), GENESIS)), at(BASE.texts, 0)));
    expect([notMine.verdict, notMine.copy.stop, standing(notMine.copy), followStep(notMine.copy, NOW, { event: "doorbell" }), migV2.verdict,
      await readSave(withStop(writeSave(v2Taken.copy), at(BASE.texts, 0))), await readSave(withStop(writeSave(others), at(v2First.texts, 0))), on.read && [on.rebuilt, on.copy.entries, on.copy.stop, standing(on.copy)]])
      .toEqual(["not_my_list", null, "waiting", { do: "read" }, "not_my_list", { read: false, why: "broken" }, { read: false, why: "broken" }, [true, [at(BASE.texts, 0)], null, "in"]]);

    const aLog = await grow(BASE, [[owner, deviceOf(tablet)], [owner, epochOf(0)], [owner, deviceOf(browser)]]);
    const aCopy = pinned(aLog, DEVICE(tablet), allowedAt(aLog, 7));
    const [aEarly, aOther, tLog] = [await reads(aCopy, serves(upTo(aLog, 5))), await reads(aCopy, serves(await grow(upTo(aLog, 6), [[mallory, epochOf(1)]]))), await add(BASE, owner, deviceOf(tablet))];
    const tCopy = await followed(tLog, DEVICE(tablet), allowedAt(tLog));
    const tSave = writeSave(tCopy);
    const tLive = await reads(pinned(tLog, DEVICE(tablet), { how: "allowed", seq: 5, hash: at(tLog.hashes, 4) }), serves(tLog));
    const oneL = await add(BASE, mallory, epochOf(0));
    const twoL = await add(oneL, mallory, epochOf(0));
    const lCopy = await followDesk(twoL, NOW);
    const heard = heardHead(lCopy, { list: twoL.list, head: headOf(oneL) }, NOW + 31);
    expect([lastOf(aEarly), standing(aEarly.copy), shownPcs(aEarly.copy), standing(aOther.copy), shownPcs(aOther.copy),
      await readSave(rewritten(tSave, (s) => { s["pin"] = { hash: at(tLog.hashes, 4), how: "allowed", seq: 5 }; })), lastOf(tLive), tLive.copy.entries, await readSave(tSave),
      heard.verdict, heard.copy.read_at, followStep(heard.copy, NOW + 31, { event: "session", since: null }),
      heardHead(lCopy, { list: twoL.list, head: headOf(BASE) }, NOW + 31).verdict, heardHead(lCopy, { list: twoL.list, head: headOf(twoL) }, NOW + 31)])
      .toEqual(["older", "waiting", [], "waiting", [], { read: false, why: "broken" }, "stuck", BASE.texts, { read: true, copy: tCopy, rebuilt: false },
        "older", NOW, { do: "read_and_wait", until: NOW + 36 }, "older", { copy: { ...lCopy, read_at: NOW + 31, seen_at: NOW + 31 }, verdict: "same" }]);
  });

  test("stopped text preserved against damaged replay, and page cuts do not affect behind-member stopping", async () => {
    const { behind, stopping } = await behindLog(0);
    const stopped = (await reads(await followDesk(behind), serves(stopping))).copy;
    const text = at(stopping.texts, 6);
    const again = await takeAt(stopped, { ...pageOf(stopping, 5), entries: [swapSig(text, at(BASE.texts, 1))] }, 5);
    expect([stopped.stop, again.verdict, again.copy.stop === text, again.copy, await readSave(writeSave(again.copy))]).toEqual([text, "needs_newer_client", true, stopped, { read: true, copy: stopped, rebuilt: false }]);
    for (const [loose, verdict, stands, kept] of [[LOOSE_ENTRIES_MAX, "needs_newer_client", "stopped", LOOSE_ENTRIES_MAX], [LOOSE_ENTRIES_MAX + 1, "refused", "in", LOOSE_ENTRIES_MAX], [LOOSE_ENTRIES_MAX + 4, "refused", "in", LOOSE_ENTRIES_MAX]] as const) {
      const pair = await behindLog(loose);
      const copy = await followDesk(pair.behind);
      const whole = await reads(copy, serves(pair.stopping));
      for (const limit of [1, 2, 3, 5, 16, 17, PAGE_ENTRIES_MAX]) {
        const r = await reads(copy, serves(pair.stopping, limit));
        const r2 = await reads(r.copy, serves(pair.stopping, limit));
        expect([lastOf(r), standing(r.copy), r.copy.entries.length - pair.behind.texts.length, r.copy, lastOf(r2), r2.copy]).toEqual([verdict, stands, kept, whole.copy, verdict, r.copy]);
      }
    }
  });

  test("two members whose histories part far under their footings both get the alarm in one read, whatever the page size", async () => {
    const common = await addEpochs(BASE, owner, 200 - BASE.texts.length, 0);
    let [one, two] = [common, common];
    for (let i = 0; i < 150; i++) { one = await add(one, i === 1 ? phone : owner, epochOf(1000 + i)); two = await add(two, i === 1 ? desk : owner, epochOf(2000 + i)); }
    const [a, b, bound] = [await followDesk(one), await followOwner(two), 2 * Math.ceil(Math.log2(one.texts.length)) + 4];
    for (const limit of [1, 3, PAGE_ENTRIES_MAX]) {
      const first = await reads(a, (ask) => servePage(b, ask, limit), "peer", NOW, compareHeads(a, gossipHead(b)).read ?? startRead(a, "peer"));
      const second = await reads(b, (ask) => servePage(a, ask, limit), "peer", NOW, compareHeads(b, gossipHead(a)).read ?? startRead(b, "peer"));
      expect([lastOf(first), first.copy.alarm?.seq, first.pages <= bound, lastOf(second), second.copy.alarm?.seq, second.pages <= bound]).toEqual(["fork", 200, true, "fork", 200, true]);
    }
    for (const other of [two, await grow(two, [[owner, epochOf(3000)], [owner, epochOf(3001)], [owner, epochOf(3002)]])]) {
      const served = await reads(a, serves(other, 1));
      expect([lastOf(served), served.copy.alarm?.seq, served.pages <= bound]).toEqual(["fork", 200, true]);
    }
    const looked = await reads(a, serves(await add(upTo(one, one.texts.length - 2), desk, epochOf(4000)), 1));
    expect([lastOf(looked), looked.copy.alarm?.seq, looked.pages]).toEqual(["fork", one.texts.length - 1, 2]);
  }, 120_000);

  test("device hand-over (rotates: true) stays in by new key and goes out when new key is removed", async () => {
    const signerOf = (k: Key): ListSigner => ({ key: k.key, privateKey: k.pair.privateKey });
    const follows = async (k: Key, pin: ListPin, list: string, w: readonly WrittenEntry[]) => {
      const r = await takeAt(pinned({ list }, DEVICE(k), pin), { list, after: null, entries: w.map((e) => e.text), head: at(w, w.length - 1).state.footing });
      expect(r.verdict).toBe("caught_up");
      return r.copy;
    };
    const [phoneFirst, phoneNow, tabletFirst, tabletNow] = [owner, phone, tablet, browser];
    const genesis = await signGenesis({ kind: "genesis", account: ACCOUNT, enc: phoneFirst.enc, opens: "0a".repeat(32), sealed: null }, signerOf(phoneFirst), T0);
    const list = genesis.state.list;
    const carried = await signListEntry(genesis.state, { kind: "carried", key: tabletFirst.key, role: "drive", sealed: null }, signerOf(phoneFirst), T0);
    const handOver = async (state: ListState, first: Key, now: Key, when: number) => signListEntry(state, { kind: "device", key: now.key, power: "full", role: "drive", until: null, enc: now.enc, sealed: null, rotates: true, card: await cardFor(now, list) }, signerOf(first), when);
    const phoneOver = await handOver(carried.state, phoneFirst, phoneNow, T0 + 60);
    const tabletOver = await handOver(phoneOver.state, tabletFirst, tabletNow, T0 + 120);
    const after = [genesis, carried, phoneOver, tabletOver];
    const [mine, theirs] = [await follows(phoneFirst, GENESIS, list, after), await follows(tabletFirst, CARRIED, list, after)];
    const removed = await signListEntry(tabletOver.state, { kind: "remove", ends: tabletNow.key }, signerOf(phoneNow), T0 + 180);
    const left = await signListEntry(removed.state, { kind: "remove", ends: phoneNow.key }, signerOf(phoneNow), T0 + 240);
    const gone = await follows(phoneFirst, GENESIS, list, [...after, removed, left]);
    const plain = await signListEntry(carried.state, { kind: "remove", ends: tabletFirst.key }, signerOf(phoneFirst), T0 + 60);
    expect([standing(await follows(phoneFirst, GENESIS, list, [genesis, carried])), standing(await follows(tabletFirst, CARRIED, list, [genesis, carried])),
      standing(mine), standing(theirs), mine.me.key, shownDevices(mine).map((r) => who(r.key)), opens(mine, phoneNow), opens(mine, phoneFirst), opens(mine, tabletNow), opens(mine, tabletFirst), standing(await saved(theirs)),
      standing(await follows(tabletFirst, CARRIED, list, [...after, removed])), standing(gone), shownPcs(gone), followStep(gone, NOW, { event: "tick", asked_at: null, busy: true }), standing(await follows(tabletFirst, CARRIED, list, [genesis, carried, plain]))])
      .toEqual(["in", "in", "in", "in", phoneFirst.key, ["phone", "browser"], "drive", "removed", "drive", "removed", "in", "out", "out", [], { do: "wait", until: null }, "out"]);
  });
});

describe("PC decisions, monotonic clock, and read scheduling", () => {
  test("admitsSession roles/refusals, monotonic clock, service independence, and shownPcs/shownDevices/pcOfKey", async () => {
    const log = await grow(BASE, [[owner, deviceOf(tablet, "bound", "watch")], [desk, deviceOf(browser, "bound", "drive", NOW + 60)], [owner, removeOf(tablet)]]);
    const copy = await followDesk(log);
    expect([opens(copy, owner), opens(copy, phone), opens(copy, tablet), opens(copy, browser), opens(copy, browser, NOW + 59), opens(copy, browser, NOW + 60),
      opens(copy, desk), opens(copy, pool), opens(copy, box), opens(copy, mallory), admitsSession(copy, "constructor", NOW).why, admitsSession(copy, owner.key, NOW),
      nextUntil(copy, NOW), nextUntil(copy, NOW + 60), nextUntil(await followDesk(BASE), NOW), opens(await followDesk(upTo(log, 5)), tablet),
      admittedDevices(copy, NOW).map((r) => [who(r.key), r.role, r.until]), admittedDevices(copy, NOW + 60).map((r) => who(r.key)), admittedDevices(pinned(log, DESK, ADDED), NOW)])
      .toEqual(["drive", "drive", "removed", "drive", "drive", "expired", "never_added", "never_added", "never_added", "never_added", "never_added", { role: "drive", why: null },
        NOW + 60, null, null, "watch", [["owner", "drive", null], ["phone", "drive", null], ["browser", "drive", NOW + 60]], ["owner", "phone"], []]);

    const cLog = await grow(BASE, [[desk, deviceOf(browser, "bound", "drive", NOW + 60)]]);
    const cCopy = await followDesk(cLog);
    const later = await takeAt(cCopy, { entries: ["junk"], head: headOf(cLog) }, undefined, NOW + 100);
    const noted = withClock(cCopy, NOW + 61);
    const [restarted, strange, ahead] = [withClock(await saved(noted), NOW + 30), await reads(cCopy, serves(await add(cLog, mallory, epochOf(0), NOW + 900))), await reads(cCopy, serves(await add(cLog, owner, epochOf(0), NOW + 900)))];
    expect([cCopy.seen_at, memberClock(cCopy, NOW - 500), memberClock(cCopy, NOW + 5), opens(cCopy, browser, NOW - 500), later.verdict, later.copy.seen_at, later.copy.read_at,
      opens(later.copy, browser, NOW + 100), opens(later.copy, browser, NOW - 500), opens(later.copy, browser, 0), nextUntil(later.copy, 0), heardHead(cCopy, { list: OTHER.list, head: headOf(OTHER) }, NOW + 200).copy.seen_at,
      (await takeAt(later.copy, { entries: ["junk"], head: headOf(cLog) }, undefined, NOW - 9)).copy, heardHead(later.copy, { list: OTHER.list, head: headOf(OTHER) }, NOW - 9).copy === later.copy, (await saved(later.copy)).seen_at,
      opens(cCopy, browser, NOW + 61), opens(cCopy, browser, NOW + 59), noted.seen_at, opens(noted, browser, NOW + 59), withClock(noted, NOW + 5) === noted, { ...noted, seen_at: NOW },
      restarted.seen_at, opens(restarted, browser, NOW + 30), admittedDevices(restarted, NOW + 30).map((r) => who(r.key)), memberClock(noted, 0), memberClock(noted, NOW + 59), nextUntil(noted, NOW + 59),
      memberClock(strange.copy, NOW), opens(strange.copy, browser, NOW), memberClock(ahead.copy, NOW), opens(ahead.copy, browser, NOW), admittedDevices(ahead.copy, NOW).map((r) => who(r.key))])
      .toEqual([NOW, NOW, NOW + 5, "drive", "refused", NOW + 100, NOW, "expired", "expired", "expired", null, NOW + 200, later.copy, true, NOW + 100,
        "expired", "drive", NOW + 61, "expired", true, cCopy, NOW + 61, "expired", ["owner", "phone"], NOW + 61, NOW + 61, null, NOW, "drive", NOW + 900, "expired", ["owner", "phone"]]);
    expect(takeAt(cCopy, pageOf(cLog, 5), undefined, 1.5)).rejects.toThrow(RangeError);
    expect(() => withClock(cCopy, -1)).toThrow(RangeError);

    const sLog = await grow(BASE, [[owner, deviceOf(tablet)], [owner, removeOf(phone)]]);
    const [sCopy, keys] = [await followDesk(sLog), [owner, phone, tablet, mallory]];
    const held = keys.map((k) => opens(sCopy, k));
    expect(held).toEqual(["drive", "removed", "drive", "never_added"]);
    for (const read_at of [null, 0, NOW - 86400 * 365, NOW + 86400]) expect(keys.map((k) => opens({ ...sCopy, read_at }, k))).toEqual(held);
    for (const page of [{ entries: [], head: { seq: 99, hash: FAKE_HASH } }, pageOf(upTo(sLog, 2), 6), pageOf(upTo(sLog, 2), null), pageOf(OTHER, 6), { entries: ["junk"], head: headOf(sLog) },
      { entries: [], head: { seq: 2, hash: FAKE_HASH } }, pageOf(await add(sLog, mallory, removeOf(owner)), 6)] as ListPage[]) {
      const t = await takeAt(sCopy, page, undefined, NOW + 5000);
      expect([keys.map((k) => opens(t.copy, k, NOW + 5000)), t.copy.read_at === sCopy.read_at || t.verdict === "caught_up"]).toEqual([held, true]);
    }
    expect(followStep({ ...sCopy, read_at: 0 }, NOW, { event: "session", since: NOW - SESSION_WAIT_SECONDS })).toEqual({ do: "decide" });

    const pLog = await grow(await start(), [[owner, carriedPcOf(4)], [owner, deviceOf(phone)], [owner, pcOf(desk, 1)], [phone, inviteOf(pool)], [pool, joinOf(box, 2, pool)], [owner, pcOf(tower, 3)], [owner, removePcOf(2)]]);
    const [waiting, allowed, remDev, outDev] = await Promise.all([
      followed(pLog, DEVICE(phone), CARRIED), followed(pLog, DEVICE(phone), allowedAt(pLog, 2)),
      followed(await grow(pLog, [[owner, deviceOf(tablet)], [owner, removeOf(tablet)], [owner, deviceOf(browser, "bound", "watch", NOW + 5)]]), DEVICE(phone), allowedAt(pLog, 2)),
      followed(await add(pLog, phone, removeOf(phone)), DEVICE(phone), allowedAt(pLog, 2)),
    ]);
    expect([standing(waiting), shownPcs(waiting), shownDevices(waiting), shownPcs(allowed).map((r) => [r.endpoint, r.how, r.allows]),
      [desk, tower, box, phone, mallory].map((k) => pcOfKey(allowed, k.key)), pcOfKey(allowed, "constructor"), pcOfKey(await followed(BASE, DEVICE(phone), allowedAt(BASE, 1)), box.key),
      shownDevices(remDev).map((r) => [who(r.key), r.role, r.power]), standing(outDev), shownPcs(outDev), shownDevices(outDev), pcOfKey(outDev, desk.key)])
      .toEqual(["waiting", [], [], [[E(4), "carried", false], [E(1), "added", true], [E(3), "added", true]], [E(1), E(3), null, null, null], null, E(2),
        [["owner", "drive", "full"], ["phone", "drive", "full"], ["browser", "watch", "bound"]], "out", [], [], null]);
  });

  test("followStep tick/doorbell/session schedule and heardHead hints", async () => {
    const [pc, device] = [await followDesk(BASE), await followOwner(BASE)];
    const tick = (c: FollowerCopy, asked_at: number | null, busy: boolean) => followStep(c, NOW, { event: "tick", asked_at, busy });
    const sess = (read_at: number | null, since: number | null) => followStep({ ...pc, read_at }, NOW, { event: "session", since });
    const out = (await reads(pc, serves(await add(BASE, owner, removeOf(desk))))).copy;
    expect([
      [PC_READ_SECONDS, PC_BUSY_READ_SECONDS, DEVICE_READ_SECONDS, FRESH_SECONDS, SESSION_WAIT_SECONDS],
      [tick(pc, null, false), tick(pc, NOW - 300, false), tick(pc, NOW - 299, false), tick(pc, NOW - 30, true), tick(pc, NOW - 29, true), tick(pc, NOW + 50, false), tick({ ...pc, read_at: null }, NOW - 10, true)],
      [tick(device, null, true), tick(device, NOW - 30, true), tick(device, NOW - 29, true), tick(device, null, false), tick(device, NOW - 3000, false)],
      [followStep(pc, NOW, { event: "doorbell" }), followStep(device, NOW, { event: "doorbell" }), followStep(pinned(BASE, DEVICE(phone), CARRIED), NOW, { event: "doorbell" })],
      [tick(out, null, true), followStep(out, NOW, { event: "doorbell" }), followStep(out, NOW, { event: "session", since: null })],
      [sess(NOW, null), sess(NOW - 30, null), sess(NOW - 31, null), sess(null, null), sess(NOW + 9, null)],
      [sess(NOW - 31, NOW - 1), sess(NOW - 31, NOW - 4), sess(NOW - 31, NOW - 5), sess(NOW - 31, NOW - 500), sess(NOW - 31, NOW + 3), sess(NOW, NOW - 2)],
    ]).toEqual([
      [300, 30, 30, 30, 5],
      [{ do: "read" }, { do: "read" }, { do: "wait", until: NOW + 1 }, { do: "read" }, { do: "wait", until: NOW + 1 }, { do: "read" }, { do: "wait", until: NOW + 20 }],
      [{ do: "read" }, { do: "read" }, { do: "wait", until: NOW + 1 }, { do: "wait", until: null }, { do: "wait", until: null }],
      [{ do: "read" }, { do: "read" }, { do: "read" }], [{ do: "wait", until: null }, { do: "wait", until: null }, { do: "decide" }],
      [{ do: "decide" }, { do: "decide" }, { do: "read_and_wait", until: NOW + 5 }, { do: "read_and_wait", until: NOW + 5 }, { do: "read_and_wait", until: NOW + 5 }],
      [{ do: "wait", until: NOW + 4 }, { do: "wait", until: NOW + 1 }, { do: "decide" }, { do: "decide" }, { do: "decide" }, { do: "decide" }],
    ]);
    const [log, oldCopy] = [await add(BASE, owner, deviceOf(tablet)), await followDesk(BASE, NOW - 400)];
    const seen = { ...oldCopy, seen_at: NOW };
    const heard = (hint: unknown, held = oldCopy) => heardHead(held, hint as ListHint, NOW);
    expect([heard({ list: BASE.list, head: headOf(BASE) }), heard({ list: BASE.list, head: { seq: 2, hash: at(BASE.hashes, 2) } })]).toEqual([{ copy: { ...seen, read_at: NOW }, verdict: "same" }, { copy: seen, verdict: "older" }]);
    for (const [verdict, hints] of [["read", [{ list: BASE.list, head: headOf(log) }, { list: BASE.list, head: { seq: 4, hash: FAKE_HASH } }, { list: BASE.list, head: null }, { list: BASE.list, head: { seq: "4" } }]],
      ["not_my_list", ["x", { list: OTHER.list, head: headOf(BASE) }, { list: null }]], ["none", [null, undefined]]] as const) for (const h of hints) expect(heard(h)).toEqual({ copy: seen, verdict });
    const [peer, waiting] = [heard(gossipHead(oldCopy)), (await reads(pinned(log, DEVICE(tablet), allowedAt(log)), serves(BASE))).copy];
    expect([peer.verdict, peer.copy.read_at, heard({ list: BASE.list, head: headOf(BASE) }, pinned(BASE, DESK, ADDED)).verdict, heard({ list: BASE.list, head: headOf(BASE) }, waiting)])
      .toEqual(["read", oldCopy.read_at, "read", { copy: waiting, verdict: "older" }]);
  });
});

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => { state = (state + 0x6d2b79f5) >>> 0; let m = Math.imul(state ^ (state >>> 15), 1 | state); m = (m + Math.imul(m ^ (m >>> 7), 61 | m)) ^ m; return ((m ^ (m >>> 14)) >>> 0) / 4294967296; };
}

describe("over generated histories, with a service that lies", () => {
  interface World { readonly log: Log; readonly devices: readonly Key[]; readonly out: readonly Key[]; readonly pcs: number; readonly epoch: number }
  async function history(random: () => number, length: number, first = 0) {
    let w: World = { log: await grow(await start(), [[owner, deviceOf(phone)], [owner, pcOf(desk, 1)]]), devices: [owner, phone], out: [], pcs: 1, epoch: 0 };
    const worlds: World[] = [w];
    let used = first;
    while (w.log.texts.length < length) {
      const [by, way, others] = [at(w.devices, Math.floor(random() * w.devices.length)), random(), w.devices.filter((k) => k !== owner)];
      if (way < 0.45) { const k = await spareKey(used++); w = { ...w, log: await add(w.log, by, deviceOf(k)), devices: [...w.devices, k] }; }
      else if (way < 0.7 && others.length > 0) { const k = at(others, Math.floor(random() * others.length)); w = { ...w, log: await add(w.log, by === k ? owner : by, removeOf(k)), devices: w.devices.filter((x) => x !== k), out: [...w.out, k] }; }
      else if (way < 0.85) { const k = await spareKey(used++); w = { ...w, log: await add(w.log, by, pcOf(k, 10 + w.pcs)), pcs: w.pcs + 1 }; }
      else w = { ...w, log: await add(w.log, by, epochOf(w.epoch)), epoch: w.epoch + 1 };
      worlds.push(w);
    }
    return { worlds, used };
  }

  test("no member lets in a key that no member added, a removal once seen is never undone, a footing never goes back, and a restart from the save holds the same", async () => {
    const said = new Map<string, number>();
    for (let seed = 1; seed <= 6; seed++) {
      const random = seeded(seed), pick = (n: number) => Math.floor(random() * n);
      const { worlds, used } = await history(random, 26);
      const real = at(worlds, worlds.length - 1).log, forkAt = 6 + pick(8), fKey = await spareKey(used);
      const forked = await grow(upTo(real, forkAt), [[owner, deviceOf(fKey)], [fKey, epochOf(at(worlds, Math.max(0, forkAt - 2)).epoch)]]);
      const everAdded = new Set([...worlds.flatMap((w) => w.devices), fKey].map((k) => k.key)), outsiders = [mallory, eve];
      const junk = await grow(upTo(real, 3 + pick(real.texts.length - 4)), [[mallory, deviceOf(mallory)], [mallory, removeOf(owner)], [mallory, pcOf(eve, 9)], [mallory, inviteOf(eve)]]);
      const members: FollowerCopy[] = [pinned(real, DESK, ADDED), pinned(real, DEVICE(phone), allowedAt(real, 1)), pinned(real, DEVICE(owner), GENESIS)];
      const gone: Set<string>[] = members.map(() => new Set()), everyKey = [...new Set([...everAdded, ...outsiders.map((k) => k.key), desk.key])];
      const check = async (index: number, where: string) => {
        const copy = at(members, index);
        for (const key of everyKey) {
          const v = admitsSession(copy, key, NOW);
          if (v.role !== null) expect({ where, key: who(key), added: everAdded.has(key) }).toEqual({ where, key: who(key), added: true });
          if (v.why === "removed") at(gone, index).add(key);
          if (at(gone, index).has(key)) expect({ where, key: who(key), role: v.role }).toEqual({ where, key: who(key), role: null });
        }
        for (const k of outsiders) expect({ where, key: k.name, pc: pcOfKey(copy, k.key), shown: shownPcs(copy).some((r) => r.key === k.key) }).toEqual({ where, key: k.name, pc: null, shown: false });
        members[index] = await saved(copy);
      };
      for (let step = 0; step < 36; step++) {
        const index = pick(members.length), copy = at(members, index), footing = copy.state?.footing ?? null, limit = 1 + pick(6), part = upTo(real, 2 + pick(real.texts.length - 2));
        const lies: readonly [string, (r: FollowRead) => ListPage][] = [
          ["honest", serves(real, limit)], ["a part as the whole", serves(part, limit)],
          ["a false head", (r) => ({ ...pageOf(part, r.after, limit), head: random() < 0.5 ? { seq: pick(60), hash: FAKE_HASH } : { seq: pick(real.texts.length), hash: at(real.hashes, pick(real.texts.length)) } })],
          ["its own entries", serves(junk, limit)],
          ["a changed character", (r) => { const p = pageOf(real, r.after, limit), hit = pick(Math.max(1, p.entries.length)); return { ...p, entries: p.entries.map((t, o) => (o === hit ? flipped(t, pick(t.length)) : t)) }; }],
          ["another list", (r) => (random() < 0.5 ? pageOf(OTHER, r.after) : { ...pageOf(OTHER, r.after), list: real.list })],
          ["another history a member signed", serves(forked, limit)], ["the head of another history and nothing else", (r) => ({ ...pageOf(forked, r.after, limit), entries: [] })],
        ];
        const [name, answer] = at(lies, pick(8)), where = `seed ${seed} step ${step} member ${index}: ${name}`;
        const read = await reads(copy, answer);
        members[index] = read.copy;
        const word = `${name}: ${lastOf(read)}`;
        said.set(word, (said.get(word) ?? 0) + 1);
        await check(index, where);
        const after = at(members, index).state?.footing ?? null;
        if (footing !== null) expect([(after?.seq ?? -1) >= footing.seq, at(at(members, index).entries, footing.seq) === at(copy.entries, footing.seq)]).toEqual([true, true]);
        if (after !== null) { const mine = at(members, index).entries.slice(0, after.seq + 1); expect([real, forked].some((l) => l.texts.slice(0, mine.length).join() === mine.join())).toBe(true); }
        if (random() < 0.3) {
          const other = (index + 1 + pick(members.length - 1)) % members.length, met = await gossip(at(members, index), at(members, other), limit);
          [members[index], members[other]] = [met.a, met.b];
          for (const w of met.said) said.set(`met: ${w.split(" ")[2]}`, (said.get(`met: ${w.split(" ")[2]}`) ?? 0) + 1);
          await check(index, `${where}, then met ${other}`); await check(other, `${where}, then met by ${index}`);
          expect(JSON.stringify(gossipHead(met.a)) === JSON.stringify(gossipHead(met.b)) || (met.a.alarm !== null && met.b.alarm !== null)).toBe(true);
        }
      }
      for (const i of members.keys()) members[i] = (await reads(at(members, i), serves(real))).copy;
      for (const i of members.keys()) for (const j of members.keys()) if (j > i) { const met = await gossip(at(members, i), at(members, j)); [members[i], members[j]] = [met.a, met.b]; }
      const world = at(worlds, worlds.length - 1);
      for (const [i, copy] of members.entries()) {
        await check(i, `seed ${seed} at the end, member ${i}`);
        if (copy.alarm !== null) continue;
        expect(copy.entries.slice(0, real.texts.length)).toEqual([...real.texts]);
        if (i === 0) expect([...everAdded].filter((k) => admitsSession(copy, k, NOW).role !== null).map(who).sort()).toEqual(world.devices.map((k) => k.name).sort());
      }
    }
    if (process.env["LIST_HISTORIES"]) console.log([...said].sort().map(([w, c]) => `${c} ${w}`).join("\n"));
    expect([...new Set([...said.keys()].filter((w) => !w.startsWith("met: ")).map((w) => w.split(": ")[1]))].sort()).toEqual(expect.arrayContaining(["caught_up", "fork", "not_my_list", "older", "refused", "stuck", "withheld"]));
    expect([...said.keys()].filter((w) => w.startsWith("met: ")).sort()).toEqual(expect.arrayContaining(["met: caught_up", "met: fork"]));
  }, 240_000);

  test("two members that the service shows different parts and different lies come to one list when they meet, whatever the page size", async () => {
    for (let seed = 11; seed <= 16; seed++) {
      const random = seeded(seed), pick = (n: number) => Math.floor(random() * n);
      const real = at((await history(random, 22, 40)).worlds, 19).log;
      let junk = upTo(real, 4 + pick(10));
      for (let i = 0; i < 1 + pick(5); i++) junk = await add(junk, mallory, i % 2 === 0 ? deviceOf(mallory) : removeOf(owner));
      const a = (await reads(pinned(real, DESK, ADDED), serves(random() < 0.5 ? junk : upTo(real, 3 + pick(18)), 1 + pick(5)))).copy;
      const b = (await reads(pinned(real, DEVICE(owner), GENESIS), serves(upTo(real, 3 + pick(19)), 1 + pick(5)))).copy;
      const met = await gossip(a, b, 1 + pick(7)), further = Math.max(footingOf(a).seq, footingOf(b).seq);
      expect([gossipHead(met.a), met.a.alarm, met.b.alarm, footingOf(met.a).seq, met.a.entries.slice(0, further + 1), stateOf(met.a)])
        .toEqual([gossipHead(met.b), null, null, further, real.texts.slice(0, further + 1), stateOf(met.b)]);
    }
  }, 120_000);
});

describe("the save", () => {
  type SavedState = { signers: Record<string, { ended: number | null }>; devices: Record<string, unknown>; footing: ListPlace } & Record<string, unknown>;
  const stateIn = (s: Record<string, unknown>) => s["state"] as SavedState;

  test("canonical JSON + checksum, corruption/version rejection, state rebuilds, broken/form matrix, off-curve alarm, stop upgrade, and mid-read restart", async () => {
    const baseCopy = await followDesk(BASE), baseText = writeSave(baseCopy), baseObj = JSON.parse(baseText) as Record<string, unknown>;
    const { sum: written, ...rest } = baseObj;
    const empty = pinned(BASE, DEVICE(tablet), allowedAt(BASE));
    expect([Object.keys(baseObj), baseObj["v"], baseObj["level"], baseObj["list"], baseObj["entries"], baseObj["footing"], baseObj["read_at"],
      baseText === canonicalOf(baseObj), written, await readSave(baseText), await readSave(writeSave(empty))])
      .toEqual([["account", "alarm", "entries", "footing", "level", "list", "me", "pin", "read_at", "seen_at", "state", "stop", "sum", "v"],
        1, 1, BASE.list, [...BASE.texts], { hash: headOf(BASE).hash, seq: 4 }, NOW, true, saveSum(canonicalOf(rest)),
        { read: true, copy: baseCopy, rebuilt: false }, { read: true, copy: empty, rebuilt: false }]);
    expect(writeSave(empty)).toContain(`"entries":[],"footing":null,"level":1,"list":"${BASE.list}"`);

    const why = async (s: string) => { const r = await readSave(s); return r.read ? "read" : r.why; };
    for (const [s, expected] of [["", "form"], ["{", "form"], ["null", "form"], ["[]", "form"], [baseText.slice(0, -1), "form"], [` ${baseText}`, "form"],
      [baseText.replace(`"v":1`, `"v":1,"w":1`), "form"], [baseText.replace(`"account"`, `"Account"`), "form"], [baseText.replace(`"v":1`, `"v":2`), "version"],
      [rewritten(baseText, (o) => { o["v"] = 2; o["later"] = true; }), "version"], [baseText.replace(`"v":1`, `"v":0`), "form"],
      [JSON.stringify(JSON.parse(baseText), null, 1), "form"], [JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(baseText) as object).reverse())), "form"]] as const) expect(await why(s)).toBe(expected);
    const whys = new Set<string>();
    for (let i = 0; i < baseText.length; i += Math.max(1, Math.floor(baseText.length / 400))) { const r = await readSave(flipped(baseText, i)); expect(r.read).toBe(false); if (!r.read) whys.add(r.why); }
    expect([...whys].sort()).toEqual(["form", "sum"]);

    const log = await grow(BASE, [[owner, deviceOf(tablet)], [owner, removeOf(phone)]]), copy = await followDesk(log), text = writeSave(copy);
    for (const change of [
      (s: Record<string, unknown>) => { at(Object.values(stateIn(s).signers).filter((r) => r.ended !== null), 0).ended = null; },
      (s: Record<string, unknown>) => { stateIn(s).devices[mallory.key] = { role: "drive", until: null, enc: mallory.enc, carried: false }; },
      (s: Record<string, unknown>) => { (stateIn(s).signers as Record<string, unknown>)[mallory.key] = { power: "full", seq: 1, by: owner.key, ended: null, as: "device" }; },
      (s: Record<string, unknown>) => { delete stateIn(s)["full_at"]; },
      (s: Record<string, unknown>) => { stateIn(s)["later"] = { 1: "x" }; },
      (s: Record<string, unknown>) => { stateIn(s)["pcs"] = []; },
      (s: Record<string, unknown>) => { s["state"] = { v: 7 }; },
      (s: Record<string, unknown>) => { s["state"] = null; },
    ]) {
      const r = await readSave(rewritten(text, change));
      expect(r).toEqual({ read: true, copy, rebuilt: true });
      if (r.read) expect([opens(r.copy, phone), opens(r.copy, tablet), opens(r.copy, mallory)]).toEqual(["removed", "drive", "never_added"]);
    }
    const rebuilt = await readSave(rewritten(text, (s) => { s["state"] = { v: 7 }; }));
    expect([rebuilt.read && writeSave(rebuilt.copy), await readSave(rewritten(text, () => undefined)), await readSave(rewritten(text, (s) => { s["level"] = 3; stateIn(s)["level"] = 3; }))])
      .toEqual([text, { read: true, copy, rebuilt: false }, { read: true, copy, rebuilt: true }]);

    const brokenChanges: ((s: Record<string, unknown>) => void)[] = [
      (s) => { (s["entries"] as string[]).pop(); }, (s) => { (s["entries"] as string[]).length = 6; },
      (s) => { s["footing"] = { hash: FAKE_HASH, seq: 6 }; }, (s) => { s["footing"] = { hash: at(log.hashes, 6), seq: 7 }; },
      (s) => { s["footing"] = null; }, (s) => { (s["entries"] as string[])[3] = at(OTHER.texts, 1); },
      (s) => { (s["entries"] as string[])[2] = flipped(at(log.texts, 2), 40); }, (s) => { (s["entries"] as string[])[2] = flipped(at(log.texts, 2), at(log.texts, 2).length - 40); },
      (s) => { const e = s["entries"] as string[]; [e[3], e[4]] = [at(e, 4), at(e, 3)]; }, (s) => { (s["entries"] as string[]).push("junk"); },
      (s) => { s["list"] = OTHER.list; }, (s) => { s["account"] = "TEST-ONLY-other"; }, (s) => { s["stop"] = at(log.texts, 1); }, (s) => { s["entries"] = []; },
    ];
    const formChanges: ((s: Record<string, unknown>) => void)[] = [
      (s) => { s["pin"] = GENESIS; }, (s) => { s["pin"] = { how: "added", seq: 1 }; }, (s) => { s["read_at"] = "now"; },
      (s) => { s["me"] = { endpoint: E(1), key: "x" }; }, (s) => { s["me"] = { endpoint: E(1), key: desk.key, name: "desk" }; },
      (s) => { s["footing"] = { hash: at(log.hashes, 6), seq: 6, v: 1 }; }, (s) => { s["level"] = 0; },
      (s) => { s["alarm"] = { at: NOW, code: "fork", devices: [], pcs: [], seq: 3, source: "peer" }; },
      (s) => { s["alarm"] = { at: NOW, by: owner.key, code: "fork", devices: [owner.key, owner.key], pcs: [], seq: 3, source: "peer" }; },
    ];
    for (const c of brokenChanges) expect(await why(rewritten(text, c))).toBe("broken");
    for (const c of formChanges) expect(await why(rewritten(text, c))).toBe("form");

    const junk = await grow(log, [[mallory, deviceOf(mallory)], [mallory, removeOf(owner)]]), loose = (await reads(copy, serves(junk))).copy;
    const alarm = { at: NOW, by: mallory.key, code: "fork", devices: [mallory.key], pcs: [E(9)], seq: 30, source: "peer" };
    const [asOwner, migrated] = [writeSave(await followOwner(log)), writeSave(await followed(log, DESK, { how: "migrated", admitted: [owner.key] }))];
    expect([loose.entries.length, footingOf(loose).seq,
      await readSave(rewritten(writeSave(loose), (s) => { s["footing"] = { hash: at(junk.hashes, 8), seq: 8 }; })),
      await readSave(rewritten(writeSave(loose), (s) => { s["footing"] = { hash: at(junk.hashes, 8), seq: 8 }; s["level"] = 2; })),
      await readSave(rewritten(writeSave(loose), (s) => { s["footing"] = { hash: at(junk.hashes, 3), seq: 3 }; })),
      await readSave(rewritten(text, (s) => { s["alarm"] = alarm; })),
      await readSave(rewritten(asOwner, (s) => { s["me"] = { endpoint: null, key: phone.key }; })),
      await readSave(rewritten(migrated, (s) => { s["pin"] = { admitted: [phone.key], how: "migrated" }; }))])
      .toEqual([9, 6, { read: false, why: "broken" }, { read: false, why: "version" }, { read: true, copy: loose, rebuilt: true },
        { read: true, copy: { ...copy, alarm } as FollowerCopy, rebuilt: false }, { read: false, why: "broken" }, { read: false, why: "broken" }]);

    const bytes = Uint8Array.from(atob(owner.key.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1;
    const offCurve = toBase64Url(bytes), head = await grow(await start(), [[owner, () => ({ kind: "carried", key: offCurve, role: "drive", sealed: null })], [owner, pcOf(desk, 1)]]);
    const ocPc = await followDesk(await add(head, owner, deviceOf(phone))), ocFork = await takeAt(ocPc, pageOf(await grow(head, [[owner, epochOf(0)], [desk, epochOf(1)]]), 2), 2);
    expect([shownDevices(ocPc).map((r) => r.key).includes(offCurve), ocFork.verdict, ocFork.copy.alarm?.devices.includes(offCurve), await readSave(writeSave(ocFork.copy))]).toEqual([true, "fork", true, { read: true, copy: ocFork.copy, rebuilt: false }]);

    const { behind, stopping } = await behindLog(0, mallory), stopped = (await reads(await followDesk(behind), serves(stopping))).copy, sText = writeSave(stopped);
    const sRebuilt = await readSave(rewritten(sText, (s) => { s["state"] = null; })), next = await add(BASE, owner, deviceOf(tablet));
    const upgraded = await readSave(rewritten(writeSave(baseCopy), (s) => { s["stop"] = at(next.texts, 5); }));
    const among = (level: number) => rewritten(sText, (s) => { (s["entries"] as string[]).push(s["stop"] as string); s["stop"] = null; s["level"] = level; });
    expect([await readSave(sText), sRebuilt, sRebuilt.read && [standing(sRebuilt.copy), opens(sRebuilt.copy, owner)],
      upgraded.read && [upgraded.rebuilt, upgraded.copy.entries, upgraded.copy.stop, standing(upgraded.copy), opens(upgraded.copy, tablet), footingOf(upgraded.copy)],
      await readSave(rewritten(sText, (s) => { s["stop"] = at(BASE.texts, 2); })), await readSave(among(2)), await readSave(among(1))])
      .toEqual([{ read: true, copy: stopped, rebuilt: false }, { read: true, copy: stopped, rebuilt: true }, ["stopped", "stopped"],
        [true, next.texts, null, "in", "drive", headOf(next)], { read: false, why: "broken" }, { read: false, why: "version" }, { read: false, why: "broken" }]);

    const rLog = await grow(BASE, [[owner, deviceOf(tablet)], [mallory, deviceOf(mallory)], [mallory, epochOf(0)]]);
    const rReal = await grow(upTo(rLog, 5), [[tablet, removeOf(phone)], [owner, epochOf(0)], [owner, pcOf(tower, 3)]]);
    const straight = await reads((await reads(pinned(rLog, DESK, ADDED), serves(rLog, 2))).copy, serves(rReal, 2));
    let cur = pinned(rLog, DESK, ADDED);
    for (const served of [rLog, rReal]) for (let r: FollowRead | null = startRead(cur, "service"); r !== null;) { const t: PageResult = await takePage(await saved(cur), r, pageOf(served, r.after, 2), NOW); [cur, r] = [await saved(t.copy), t.read]; }
    expect([cur, cur.entries, opens(cur, phone), pcOfKey(cur, tower.key)]).toEqual([straight.copy, rReal.texts, "removed", E(3)]);
  });
});

describe("the vectors of save/", () => {
  const DIR = joinPath(import.meta.dir, "account-list-vectors", "save");
  interface SaveVector {
    readonly name: string; readonly keys: Readonly<Record<string, { readonly pkcs8: string; readonly spki: string }>>; readonly save: string; readonly now: number;
    readonly expect: { readonly reads: { readonly rebuilt: boolean; readonly account: string; readonly list: string; readonly me: FollowerSelf; readonly pin: ListPin; readonly head: ListPlace | null; readonly footing: ListPlace | null; readonly standing: string; readonly stop: boolean; readonly alarm: { readonly seq: number; readonly by: string } | null; readonly read_at: number | null; readonly seen_at: number | null; readonly opens: Readonly<Record<string, string>> } } | { readonly refused: string };
  }
  const vectors = readdirSync(DIR).filter((f) => f.endsWith(".json")).sort().map((f) => JSON.parse(readFileSync(joinPath(DIR, f), "utf8")) as SaveVector);

  test("there is a vector for each pin, each standing, each refusal and a save that is rebuilt", () => {
    const pins = new Set(vectors.flatMap((v) => ("reads" in v.expect ? [v.expect.reads.pin.how] : [])));
    const standings = new Set(vectors.flatMap((v) => ("reads" in v.expect ? [v.expect.reads.standing] : [])));
    const refusals = new Set(vectors.flatMap((v) => ("refused" in v.expect ? [v.expect.refused] : [])));
    expect([[...pins].sort(), [...standings].sort(), [...refusals].sort()]).toEqual([["added", "allowed", "carried", "genesis", "migrated"], ["in", "out", "stopped", "waiting"], ["broken", "form", "sum", "version"]]);
    expect(vectors.filter((v) => "reads" in v.expect && v.expect.reads.rebuilt).length).toBeGreaterThanOrEqual(2);
    for (const v of vectors) expect(Object.keys(v.keys).every((n) => n.startsWith("TEST-ONLY-"))).toBe(true);
  });

  test.each(vectors.map((v) => [v.name, v] as const))("save/%s", async (_name, vector) => {
    const read = await readSave(vector.save);
    if ("refused" in vector.expect) { expect(read).toEqual({ read: false, why: vector.expect.refused as "form" }); return; }
    if (!read.read) throw new Error(`the save does not read: ${read.why}`);
    const { copy } = read, expected = vector.expect.reads, last = copy.entries.at(-1);
    const head = last === undefined ? null : { seq: copy.entries.length - 1, hash: entryHash(entryFromText(last).body) };
    expect<unknown>({ rebuilt: read.rebuilt, account: copy.account, list: copy.list, me: copy.me, pin: copy.pin, head, footing: copy.state?.footing ?? null, standing: standing(copy), stop: copy.stop !== null, alarm: copy.alarm === null ? null : { seq: copy.alarm.seq, by: copy.alarm.by }, read_at: copy.read_at, seen_at: copy.seen_at })
      .toEqual({ rebuilt: expected.rebuilt, account: expected.account, list: expected.list, me: expected.me, pin: expected.pin, head: expected.head, footing: expected.footing, standing: expected.standing, stop: expected.stop, alarm: expected.alarm, read_at: expected.read_at, seen_at: expected.seen_at });
    for (const [name, word] of Object.entries(expected.opens)) {
      const said = admitsSession(copy, at(Object.entries(vector.keys).filter(([k]) => k === name), 0)[1].spki, vector.now);
      expect<unknown>({ name, opens: said.role ?? said.why }).toEqual({ name, opens: word });
    }
    const again = writeSave(copy);
    expect([again !== vector.save, await readSave(again)]).toEqual([read.rebuilt, { read: true, copy, rebuilt: false }]);
  });
});
