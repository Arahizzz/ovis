import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join as joinPath } from "node:path";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import {
  entryFromText, entryHash, entryToText, readBody, readFields, signEntry, writeFieldsUnder,
  type EntryBody, type HeldEntry, type SignerPower,
} from "./account-list-entry.ts";
import {
  CARD_SIGNATURE_CHARS, EPOCH_LINK_BYTES, INVITE_SECONDS_MAX, INVITE_USES_MAX, LIST_CARD_PREFIX, LIST_LEVEL, LIST_LEVEL_TABLE, LIST_READ_PREFIX, ListKindError, ListWriteError, ReadProofError,
  SEALED_MIN_BYTES, admitsDevice, cardBinding, cardBytes, cardHolds, checkReadProof, firstListState, holdsPc, inviteRefusal, isListKey, isListLabel, joinEntry, kindBody, listView, namesFields, readKind,
  lapsedRemovals, listClock, pcRemoval, readListState, readNames, readProofRefusal, replayList, rowsNamed, sealEpoch, shownList, signCard, signGenesis, signListEntries, signListEntry, signReadProof, takeEntry,
  wrapKeys,
  type EntryPlace, type ListCard, type ListCopy, type ListKind, type ListOutcome, type ListRole, type ListState, type ReadProof, type Sealed,
} from "./account-list.ts";
import { JoinLineSignError, readJoinLine, writeJoinLine, type JoinLine } from "./account-list-join.ts";
import { judgeEntry, listHead, readSignersState, signerPower, signingPlace } from "./account-list-signers.ts";
import { commitmentHolds, fromBase64Url, pairCommitment, pairDigits, toBase64Url } from "./relay-pair-sas.ts";

const P256 = { name: "ECDSA", namedCurve: "P-256" } as const;
const ECDH = { name: "ECDH", namedCurve: "P-256" } as const;
const SIGN = { name: "ECDSA", hash: "SHA-256" } as const;
const T0 = 1767225600;
const EXP = T0 + 14400;
const SEALED = Uint8Array.from({ length: 60 }, (_, i) => i);
const OPENS = (epoch: number) => (epoch + 10).toString(16).padStart(2, "0").repeat(32);
const LINK = (epoch: number) => new Uint8Array(EPOCH_LINK_BYTES).fill(epoch);
let sealedUnder = 0;
const sealed = (): Own => ({ epoch: String(sealedUnder), sealed: SEALED });
const SEAL: Sealed = { epoch: 0, bytes: SEALED };

interface Key { readonly name: string; readonly key: string; readonly enc: string; readonly pair: CryptoKeyPair }
const names = new Map<string, string>();
const spki = async (key: CryptoKey) => toBase64Url(new Uint8Array(await crypto.subtle.exportKey("spki", key)));
async function newKey(name: string): Promise<Key> {
  const pair = await crypto.subtle.generateKey(P256, true, ["sign", "verify"]);
  const [key, enc] = [await spki(pair.publicKey), await spki((await crypto.subtle.generateKey(ECDH, true, ["deriveBits"])).publicKey)];
  names.set(key, name);
  return { name, key, enc, pair };
}
const [owner, phone, tablet, desk, tower, pool, pool2, plain, late, stranger, other] =
  await Promise.all(["owner", "phone", "tablet", "desk", "tower", "pool", "pool2", "plain", "late", "stranger", "other"].map(newKey)) as [Key, Key, Key, Key, Key, Key, Key, Key, Key, Key, Key];
const E = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const machines = new Map<number, Key>();
async function machine(n: number): Promise<Key> {
  const made = machines.get(n) ?? await newKey(`machine${n}`);
  machines.set(n, made);
  return made;
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const must = <T>(value: T | null | undefined, message = "unexpected null"): T => {
  if (value == null) throw new Error(message);
  return value;
};
const at = <Item>(items: readonly Item[], index: number): Item => must(items[index], `no item ${index}`);
const roundTrip = (state: ListState, level = state.level) => readListState(clone(state), level);
const offCurve = (encoded: string): string => {
  const bytes = fromBase64Url(encoded);
  bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1;
  return toBase64Url(bytes);
};
const signer = (key: Key) => ({ key: key.key, privateKey: key.pair.privateKey });

type Own = Readonly<Record<string, string | Uint8Array>>;
interface Raw { readonly kind: string; readonly v?: number; readonly adds?: readonly [Key, SignerPower]; readonly ends?: Key; readonly own?: Own; readonly signedWith?: Key }
const fieldsOf = (values: Own, sort = true) =>
  (sort ? Object.entries(values).sort(([a], [b]) => (a < b ? -1 : 1)) : Object.entries(values))
    .map(([name, value]) => ({ name, value: typeof value === "string" ? utf8ToBytes(value) : value }));
const bodyOf = (raw: Raw, by: Key, place: { readonly seq: number; readonly list: string; readonly prev: string }): EntryBody => ({
  issued_at: T0 + 60 * place.seq, kind: raw.kind, list: place.list, prev: place.prev, seq: place.seq, signer: by.key, v: raw.v ?? 1,
  ...(raw.adds ? { adds: { key: raw.adds[0].key, power: raw.adds[1] } } : {}),
  ...(raw.ends ? { ends: raw.ends.key } : {}),
  own: fieldsOf(raw.own ?? {}),
});
interface Link { readonly text: string; readonly held: HeldEntry }
async function link(body: EntryBody, signedWith: Key, list: string | null): Promise<Link> {
  const entry = await signEntry(body, signedWith.pair.privateKey);
  const hash = entryHash(entry.body);
  return { text: entryToText(entry), held: { entry, body: readBody(entry.body), hash, list: list ?? hash } };
}
const genesis = (by: Key = owner, account = "TEST-ONLY-account"): Raw => ({ kind: "genesis", own: { account, enc: by.enc, epoch: "0", epoch_opens: OPENS(0), sealed: SEALED } });
const first = (raw: Raw = genesis(), by: Key = owner) => link(bodyOf(raw, by, { seq: 0, list: "", prev: "" }), raw.signedWith ?? by, null);
const next = (before: Link, by: Key, raw: Raw) =>
  link(bodyOf(raw, by, { seq: before.held.body.seq + 1, list: before.held.list, prev: before.held.hash }), raw.signedWith ?? by, before.held.list);
const LIST = (await first()).held.hash;
const atTime = (before: Link, by: Key, raw: Raw, issued_at: number) =>
  link({ ...bodyOf(raw, by, { seq: before.held.body.seq + 1, list: LIST, prev: before.held.hash }), issued_at }, by, LIST);
const genOpts = { kind: "genesis" as const, account: "TEST-ONLY-account", enc: owner.enc, opens: OPENS(0), sealed: SEAL };

const card = (key: Key, endpoint: string | null = null, more: Partial<ListCard> = {}) => signCard({ key: key.key, enc: key.enc, list: LIST, endpoint, invite: null, ...more }, key.pair.privateKey);
const device = async (key: Key, power: SignerPower = "full", role: ListRole = "drive", more: Own = {}): Promise<Raw> =>
  ({ kind: "device", adds: [key, power], own: { card: await card(key), enc: key.enc, role, ...sealed(), ...more } });
const pc = async (key: Key, n: number): Promise<Raw> => ({ kind: "pc", adds: [key, "full"], own: { card: await card(key, E(n)), enc: key.enc, endpoint: E(n), ...sealed() } });
const invite = (key: Key, uses: number | string = 5, auto: boolean | string = true, exp: number | string = EXP): Raw =>
  ({ kind: "invite", adds: [key, "bound"], own: { auto: typeof auto === "string" ? auto : auto ? "1" : "0", exp: String(exp), ...sealed(), uses: String(uses) } });
const join = async (n: number, as?: Key, by: Key = pool): Promise<Raw> => {
  const key = as ?? await machine(n);
  return { kind: "join", own: { card: await card(key, E(n), { invite: by.key }), enc: key.enc, endpoint: E(n), pc: key.key, ...sealed() } };
};
const remove = (key: Key): Raw => ({ kind: "remove", ends: key });
const removePc = (n: number): Raw => ({ kind: "remove", own: { endpoint: E(n) } });
const carried = (key: Key, role = "drive"): Raw => ({ kind: "carried", adds: [key, "full"], own: { role, ...sealed() } });
const carriedPc = (n: number): Raw => ({ kind: "carried", own: { endpoint: E(n), ...sealed() } });
const cardOf = (key: Key): Raw => ({ kind: "card", own: { enc: key.enc } });
const opening = (current: number): Raw => ({ kind: "epoch", own: { epoch: String(current), epoch_link: LINK(current + 1), epoch_opens: OPENS(current + 1) } });
const less = (raw: Raw, name: string): Raw => ({ ...raw, own: Object.fromEntries(Object.entries(raw.own ?? {}).filter(([f]) => f !== name)) });
const plus = (raw: Raw, own: Own = { note: "x" }): Raw => ({ ...raw, own: { ...raw.own, ...own } });
const bare = (raw: Raw): Raw => less(less(raw, "sealed"), "epoch");
const later = (v = 2, more: Partial<Raw> = {}): Raw => ({ kind: "later_kind", v, ...more });

const deviceKind = async (key: Key, more: Partial<Extract<ListKind, { kind: "device" }>> = {}): Promise<Extract<ListKind, { kind: "device" }>> =>
  ({ kind: "device", key: key.key, power: "full", role: "drive", until: null, enc: key.enc, card: await card(key), sealed: SEAL, rotates: false, ...more });
const pcKind = async (key: Key, n: number, more: Partial<Extract<ListKind, { kind: "pc" }>> = {}): Promise<Extract<ListKind, { kind: "pc" }>> =>
  ({ kind: "pc", key: key.key, endpoint: E(n), enc: key.enc, card: await card(key, E(n)), sealed: SEAL, ...more });
const inviteKind = (key: Key, more: Partial<Extract<ListKind, { kind: "invite" }>> = {}): Extract<ListKind, { kind: "invite" }> =>
  ({ kind: "invite", key: key.key, exp: EXP, uses: 1, auto: true, sealed: SEAL, ...more });
const epochKind = (state: ListState): ListKind => ({ kind: "epoch", epoch: state.epoch, opens: OPENS(state.epoch + 1), link: LINK(state.epoch + 1) });

const who = (key: string | null): string => (key === null ? "a proof" : names.get(key) ?? "?");
const pcName = (endpoint: string): string => `e${Number.parseInt(endpoint.slice(0, 2), 16)}`;
const said = (outcome: ListOutcome): string => ("code" in outcome ? `${outcome.outcome} ${outcome.code}` : outcome.outcome);
const seen = (state: ListState) => ({
  signers: Object.fromEntries(Object.entries(state.signers).map(([k, r]) => [who(k), `${r.power} ${r.as ?? "no name"} @${r.seq} by ${who(r.by)}${r.ended === null ? "" : ` ended@${r.ended}`}`])),
  devices: Object.fromEntries(Object.entries(state.devices).map(([k, r]) => [who(k), `${r.role}${r.until === null ? "" : ` until ${r.until - T0}`}${r.enc === null ? " no enc" : ""}${r.carried ? " carried" : ""}`])),
  pcs: Object.fromEntries(Object.entries(state.pcs).map(([e, r]) => [pcName(e), `${r.how}${r.key === null ? "" : ` ${who(r.key)}`} @${r.seq}${r.invite === null ? "" : ` with ${who(r.invite)}`}${r.removed === null ? "" : ` removed@${r.removed}`}`])),
  invites: Object.fromEntries(Object.entries(state.invites).map(([k, r]) => [who(k), `${r.joins} of ${r.uses}${r.auto ? " auto" : ""}`])),
});
const OWNER = "full device @0 by owner";
const verifyBody = async (entry: { readonly body: Uint8Array; readonly signature: Uint8Array }, key: string) =>
  await crypto.subtle.verify(SIGN, await crypto.subtle.importKey("spki", fromBase64Url(key) as Uint8Array<ArrayBuffer>, P256, false, ["verify"]), entry.signature as Uint8Array<ArrayBuffer>, entry.body as Uint8Array<ArrayBuffer>);

function deepFreeze<Value>(value: Value): Value {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const member of Object.values(value)) deepFreeze(member);
  }
  return value;
}
const only = <Row>(rows: { readonly [name: string]: Row }, wanted: readonly (string | null | undefined)[]): { [name: string]: Row } =>
  Object.fromEntries(Object.entries(rows).filter(([n]) => wanted.includes(n)));
const ownText = (body: EntryBody, name: string): string | null => {
  const field = body.own.find((i) => i.name === name);
  return field === undefined ? null : Buffer.from(field.value).toString("latin1");
};
function cutDown(state: ListState, body: EntryBody): ListState {
  const keys = [body.signer, body.adds?.key, body.ends, ownText(body, "pc")];
  const s = state.signers[body.signer];
  return {
    ...state,
    signers: only(state.signers, [...keys, s?.as === "invite" ? s.by : null, state.pcs[ownText(body, "endpoint") ?? ""]?.key]),
    devices: only(state.devices, keys), invites: only(state.invites, keys), pc_keys: only(state.pc_keys, keys),
    pcs: only(state.pcs, [ownText(body, "endpoint"), body.ends === undefined ? null : state.pc_keys[body.ends]]),
  };
}
const withoutNames = (state: ListState) => Object.fromEntries(Object.entries(state.signers).map(([k, { power, seq, by, ended }]) => [k, { power, seq, by, ended }]));
const PARTS = ["signers", "devices", "pcs", "pc_keys", "invites"] as const;
async function taken(state: ListState, held: HeldEntry) {
  const given = JSON.stringify(state);
  const whole = await takeEntry(deepFreeze(state), held);
  expect(JSON.stringify(state)).toBe(given);
  const cut = cutDown(state, held.body);
  expect(rowsNamed(state, held.body)).toEqual(cut);
  const onCut = await takeEntry(deepFreeze(cut), held);
  expect([onCut.outcome, onCut.state]).toEqual([whole.outcome, cutDown(whole.state, held.body)]);
  const merged = { ...onCut.state, ...Object.fromEntries(PARTS.map((p) => [p, { ...state[p], ...onCut.state[p] }])) };
  expect([merged as ListState, roundTrip(whole.state)]).toEqual([whole.state, whole.state]);
  const signers = judgeEntry(state, held).state;
  expect([whole.state.footing, whole.state.needs, whole.state.behind, withoutNames(whole.state)])
    .toEqual([signers.footing, signers.needs, signers.behind, { ...(readSignersState(clone(signers), signers.level)?.signers ?? {}) }]);
  return whole;
}

type Step = readonly [by: Key, what: Raw | Promise<Raw>];
interface Played { readonly links: readonly Link[]; readonly texts: readonly string[]; readonly states: readonly ListState[]; readonly said: readonly string[]; readonly state: ListState }
async function play(steps: readonly Step[], level = 1): Promise<Played> {
  let head = await first();
  let state = firstListState(head.held, level);
  const [links, states, told]: [Link[], ListState[], string[]] = [[head], [state], []];
  for (const [by, raw] of steps) {
    head = await next(head, by, await raw);
    const result = await taken(state, head.held);
    state = result.state;
    links.push(head);
    states.push(state);
    told.push(said(result.outcome));
  }
  const texts = links.map((i) => i.text);
  const replayed = await replayList(texts, level, { saved: null });
  expect([replayed.stopped, replayed.member?.state, replayed.took.slice(1).map((i) => said(i.outcome))]).toEqual([null, state, told]);
  return { links, texts, states, said: told, state };
}
const last = async (steps: readonly Step[], level = 1) => (await play(steps, level)).said.at(-1) ?? "";
const playState = async (steps: readonly Step[], level = 1) => (await play(steps, level)).state;
const playStopped = async (steps: readonly Step[], by: Key = stranger, raw: Raw = later()) => {
  const played = await play(steps);
  const stopped = (await takeEntry(played.state, (await next(at(played.links, played.links.length - 1), by, raw)).held)).state;
  return { ...played, stopped };
};
const copyOf = (played: Played): ListCopy => ({ entries: [...played.texts], state: played.state });
const tookSaid = (r: { readonly took: readonly { readonly outcome: ListOutcome }[] }, from = 0) => r.took.slice(from).map((i) => said(i.outcome));
const expectLast = async (cases: readonly (readonly [readonly Step[], string])[]) => { for (const [steps, want] of cases) expect(await last(steps)).toBe(want); };
const SERVICE = "https://accounts.ovis.test";
const lineOf = async (inv: Key, list: string | null = LIST): Promise<JoinLine> =>
  await readJoinLine(await writeJoinLine(SERVICE, "TEST-ONLY-account", list, inv.pair.privateKey), { service: SERVICE, followsLists: true });
const proofBytes = (values: Record<string, string>, prefix = LIST_READ_PREFIX) => writeFieldsUnder(prefix, fieldsOf(values, true));
const signRaw = async (body: Uint8Array, by: Key = pool) =>
  entryToText({ body, signature: new Uint8Array(await crypto.subtle.sign(SIGN, by.pair.privateKey, body as Uint8Array<ArrayBuffer>)) });
const proofErr = (text: string) => checkReadProof(text).then(() => null, (e: unknown) => { if (e instanceof ReadProofError) return e.code; throw e; });
type Loose = Record<string, Record<string, Record<string, unknown>>> & Record<string, unknown>;
const rowOf = (state: Loose, part: string, key: string): Record<string, unknown> => must(state[part]?.[key], `no ${part} row`);
const pcKeys = (s: Loose) => s.pc_keys as unknown as Record<string, string>;
const put = (s: Loose, part: string, value: unknown): void => { (s as Record<string, unknown>)[part] = value; };
const setR = (name: string, part: string, key: string, field: string, val: unknown): [string, (s: Loose) => void] =>
  [name, (s) => { rowOf(s, part, key)[field] = val; }];
const mutated = (state: ListState, change: (s: Loose) => void, level = 1): ListState | null => {
  const value = clone(state) as unknown as Loose;
  change(value);
  return readListState(value, level);
};
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}
const picker = (seed: number) => {
  const random = seeded(seed);
  return { random, pick: <Item>(items: readonly Item[]): Item => at(items, Math.floor(random() * items.length)) };
};

describe("the names an entry seals", () => {
  test("a name is 1 to 48 UTF-16 units, with no control character, no unpaired surrogate, and of white space only single spaces inside it", () => {
    for (const label of ["a", "Home laptop", "x".repeat(48), "집 노트북", "a b c", "😀".repeat(24)]) expect({ label, name: isListLabel(label) }).toEqual({ label, name: true });
    for (const label of ["", "x".repeat(49), "😀".repeat(25), " a", "a ", "a  b", "a\tb", "a\nb", "a\u0000b", "a\u007fb", "a\u00a0b", "a\u3000b", "\ufeffa", "a\u2028b", "\ud800", "a\udc00b"]) {
      expect({ label, name: isListLabel(label) }).toEqual({ label, name: false });
    }
  });
  test("names are the fields label and, when the OS is known, os, and read back as they were", () => {
    const fields = namesFields({ label: "Home laptop", os: "macos" });
    expect([fields, readNames(fields), namesFields({ label: "집 노트북", os: null }).map((i) => i.name), readNames(namesFields({ label: "집 노트북", os: null })), readFields(writeFieldsUnder("ovis-list/1", fields)).map((i) => i.name)])
      .toEqual([[{ name: "label", value: utf8ToBytes("Home laptop") }, { name: "os", value: utf8ToBytes("macos") }], { label: "Home laptop", os: "macos" }, ["label"], { label: "집 노트북", os: null }, ["label", "os"]]);
  });
  test("a writer refuses a label that is no name and an OS word nobody knows, and checks the label before it encodes it", () => {
    for (const bad of [{ label: "", os: null }, { label: " a", os: null }, { label: "\ud800", os: null }, { label: "a", os: "beos" }] as const) expect(() => namesFields(bad as { label: string; os: null })).toThrow(ListKindError);
  });
  test("a reader gives no names where no label is a name; an OS word or a field it does not know costs nothing else", () => {
    const f = (values: Own) => fieldsOf(values, false);
    expect([
      readNames(f({ label: "Desk", os: "beos" })), readNames(f({ label: "Desk", os: "linux", room: "attic" })),
      readNames(f({ label: "Desk", os: "linux", pad: new Uint8Array(200) })), namesFields({ label: "Desk", os: "linux" }).some((i) => i.name === "pad"),
    ]).toEqual([{ label: "Desk", os: null }, { label: "Desk", os: "linux" }, { label: "Desk", os: "linux" }, false]);
    for (const bad of [f({ pad: new Uint8Array(200) }), f({ os: "linux" }), f({ label: " Desk" }), f({ label: Uint8Array.from([0xff, 0xfe]) }), f({ label: Uint8Array.from([0xef, 0xbb, 0xbf, 0x61]) }), []]) expect(readNames(bad)).toBeNull();
  });
});

describe("a card: the newcomer's own word for its encryption key", () => {
  const good: ListCard = { key: phone.key, enc: phone.enc, list: LIST, endpoint: null, invite: null };

  test("its bytes are the fields enc, key and list under ovis-list-card/1, for a PC endpoint too, and for a PC that joins by an invite that invite's key", () => {
    const enc = (vals: Own) => writeFieldsUnder(LIST_CARD_PREFIX, fieldsOf(vals, true));
    expect([cardBytes(good), cardBytes({ ...good, endpoint: E(1) }), cardBytes({ ...good, endpoint: E(1), invite: pool.key })])
      .toEqual([enc({ enc: phone.enc, key: phone.key, list: LIST }), enc({ enc: phone.enc, endpoint: E(1), key: phone.key, list: LIST }), enc({ enc: phone.enc, endpoint: E(1), invite: pool.key, key: phone.key, list: LIST })]);
    expect(() => cardBytes({ ...good, invite: pool.key })).toThrow(ListKindError);
  });
  test("the key signs it, and it holds for exactly what was signed", async () => {
    const signature = await signCard(good, phone.pair.privateKey);
    expect([signature.length, await cardHolds(good, signature), await cardHolds(good, await signCard(good, tablet.pair.privateKey))]).toEqual([CARD_SIGNATURE_CHARS, true, false]);
    for (const changed of [{ enc: tablet.enc }, { key: tablet.key }, { list: "0".repeat(64) }, { endpoint: E(1) }]) expect(await cardHolds({ ...good, ...changed }, signature)).toBe(false);
    const [ofPc, ofJoin] = [await signCard({ ...good, endpoint: E(1) }, phone.pair.privateKey), await signCard({ ...good, endpoint: E(1), invite: pool.key }, phone.pair.privateKey)];
    expect([await cardHolds({ ...good, endpoint: E(1) }, ofPc), await cardHolds(good, ofPc), await cardHolds({ ...good, endpoint: E(2) }, ofPc),
      await cardHolds({ ...good, endpoint: E(1), invite: pool.key }, ofJoin), await cardHolds({ ...good, endpoint: E(1) }, ofJoin), await cardHolds({ ...good, endpoint: E(1), invite: pool2.key }, ofJoin),
      await cardHolds({ ...good, endpoint: E(1), invite: pool.key }, ofPc)]).toEqual([true, false, false, true, false, false, false]);
  });
  test("a card or a signature out of its form holds nothing, and a writer refuses such a card", async () => {
    const signature = await signCard(good, phone.pair.privateKey);
    for (const text of ["", signature.slice(1), `${signature}A`, `${signature.slice(0, -1)}=`]) expect(await cardHolds(good, text)).toBe(false);
    for (const bad of [{ key: "x" }, { enc: "x" }, { list: "x" }, { endpoint: "x" }, { endpoint: E(171).toUpperCase() }, { endpoint: E(1), invite: "x" }]) {
      expect(await cardHolds({ ...good, ...bad }, signature)).toBe(false);
      expect(() => cardBytes({ ...good, ...bad })).toThrow(ListKindError);
    }
  });
  test("the numbers a person compares when adding a PC are bound to the card: another card, another binding, and digits that need both ends' nonces", () => {
    const ofPc: ListCard = { ...good, key: desk.key, enc: desk.enc, endpoint: E(1) };
    const binding = cardBinding(ofPc);
    const hex = Buffer.from(binding).toString("hex");
    expect([binding.length, hex]).toEqual([32, new Bun.CryptoHasher("sha256").update(cardBytes(ofPc)).digest("hex")]);
    const others = [{ key: tower.key }, { enc: tower.enc }, { endpoint: E(2) }, { list: "0".repeat(64) }, { endpoint: null }, { invite: pool.key }].map((c) => Buffer.from(cardBinding({ ...ofPc, ...c })).toString("hex"));
    const [np, nc] = [new Uint8Array(32).fill(7), new Uint8Array(32).fill(9)];
    const commitment = pairCommitment(binding, owner.key, np);
    expect([new Set(others).size, others.includes(hex), commitmentHolds(commitment, binding, owner.key, np), commitmentHolds(commitment, cardBinding({ ...ofPc, key: tower.key }), owner.key, np),
      pairDigits(binding, owner.key, np, nc) !== pairDigits(cardBinding({ ...ofPc, key: tower.key }), owner.key, np, nc)]).toEqual([6, false, true, false, true]);
    expect(pairDigits(binding, owner.key, np, nc)).toMatch(/^[0-9]{6}$/);
    expect(() => cardBinding({ ...ofPc, enc: "x" })).toThrow(ListKindError);
  });
  test("an encryption key is a key whose point is on the curve", () => {
    expect([isListKey(phone.enc), isListKey(offCurve(phone.enc)), isListKey(phone.enc.slice(1))]).toEqual([true, false, false]);
  });
});

describe("the kinds of level 1 and the state they build", () => {
  test("the level table: nine kinds, each at v 1", () => {
    expect([LIST_LEVEL, LIST_LEVEL_TABLE]).toEqual([1, { genesis: { 1: 1 }, device: { 1: 1 }, pc: { 1: 1 }, invite: { 1: 1 }, join: { 1: 1 }, remove: { 1: 1 }, carried: { 1: 1 }, card: { 1: 1 }, epoch: { 1: 1 } }]);
  });
  test("genesis: the list starts, and its signer is the first device, which drives and has its encryption key", async () => {
    const { state, links } = await play([]);
    expect([seen(state), state.list, state.footing, state.needs, state.behind, state.level, state.devices[owner.key]?.enc, readKind(at(links, 0).held.body), state.epoch, state.epochs]).toEqual([
      { signers: { owner: OWNER }, devices: { owner: "drive" }, pcs: {}, invites: {} },
      LIST, { seq: 0, hash: LIST }, 1, null, 1, owner.enc, genOpts, 0, [{ opens: OPENS(0), link: null, seq: 0 }],
    ]);
  });
  test("device: the key in adds is a device with its power, its role, its until and its encryption key", async () => {
    const { said: told, state } = await play([[owner, device(phone)], [phone, device(tablet, "bound", "watch", { until: String(T0 + 86400) })], [owner, device(late, "bound", "watch")]]);
    expect([told, seen(state), state.devices[tablet.key]]).toEqual([
      ["counts", "counts", "counts"],
      { signers: { owner: OWNER, phone: "full device @1 by owner", tablet: "bound device @2 by phone", late: "bound device @3 by owner" }, devices: { owner: "drive", phone: "drive", tablet: "watch until 86400", late: "watch" }, pcs: {}, invites: {} },
      { role: "watch", until: T0 + 86400, enc: tablet.enc, carried: false },
    ]);
  });
  test("pc: the key in adds is a PC at that relay key, a full signer, with its encryption key", async () => {
    const { said: told, state } = await play([[owner, pc(desk, 1)]]);
    expect([told, seen(state), state.pcs[E(1)], state.pc_keys]).toEqual([
      ["counts"], { signers: { owner: OWNER, desk: "full pc @1 by owner" }, devices: { owner: "drive" }, pcs: { e1: "added desk @1" }, invites: {} },
      { how: "added", key: desk.key, enc: desk.enc, seq: 1, invite: null, removed: null }, { [desk.key]: E(1) },
    ]);
  });
  test("a PC that a person added signs as a device does: it allows a device, adds a PC, places an invite and removes", async () => {
    const { said: told, state } = await play([[owner, pc(desk, 1)], [desk, device(phone)], [desk, pc(tower, 2)], [desk, invite(pool)], [desk, remove(owner)]]);
    expect([told, seen(state).signers]).toEqual([["counts", "counts", "counts", "counts", "counts"], { owner: `${OWNER} ended@5`, desk: "full pc @1 by owner", phone: "full device @2 by desk", tower: "full pc @3 by desk", pool: "bound invite @4 by desk" }]);
  });
  test("invite: the key in adds is an invite, with its exp, its uses, whether it needs a person, who placed it and no join yet", async () => {
    const { said: told, state } = await play([[owner, invite(pool, 3)], [owner, invite(plain, 1, false)]]);
    expect([told, seen(state), state.invites[pool.key]]).toEqual([
      ["counts", "counts"], { signers: { owner: OWNER, pool: "bound invite @1 by owner", plain: "bound invite @2 by owner" }, devices: { owner: "drive" }, pcs: {}, invites: { pool: "0 of 3 auto", plain: "0 of 1" } },
      { exp: EXP, uses: 3, joins: 0, auto: true },
    ]);
  });
  test("join: the PC at that relay key is in with its key, which is no signer, and one use is taken", async () => {
    const [{ said: told, state }, m1] = [await play([[owner, invite(pool)], [pool, join(1)]]), await machine(1)];
    expect([told, seen(state), state.pcs[E(1)], state.pc_keys, signerPower(state, m1.key)]).toEqual([
      ["counts", "counts"], { signers: { owner: OWNER, pool: "bound invite @1 by owner" }, devices: { owner: "drive" }, pcs: { e1: "joined machine1 @2 with pool" }, invites: { pool: "1 of 5 auto" } },
      { how: "joined", key: m1.key, enc: m1.enc, seq: 2, invite: pool.key, removed: null }, { [m1.key]: E(1) }, null,
    ]);
  });
  test("remove: with ends the device, the PC or the invite with that key is out; with endpoint a PC whose key is no signer is out; nothing is ever deleted", async () => {
    const { said: told, state } = await play([
      [owner, carriedPc(3)], [owner, device(phone)], [owner, pc(desk, 1)], [owner, invite(pool)], [pool, join(2)],
      [owner, remove(phone)], [owner, remove(desk)], [owner, remove(pool)], [owner, removePc(2)], [owner, removePc(3)],
    ]);
    expect([told, seen(state)]).toEqual([new Array<string>(10).fill("counts"), {
      signers: { owner: OWNER, phone: "full device @2 by owner ended@6", desk: "full pc @3 by owner ended@7", pool: "bound invite @4 by owner ended@8" },
      devices: { owner: "drive", phone: "drive" }, pcs: { e1: "added desk @3 removed@7", e2: "joined machine2 @5 with pool removed@9", e3: "carried @1 removed@10" }, invites: { pool: "1 of 5 auto" },
    }]);
  });
  test("carried: the first signer carries in a device, which has no encryption key yet, and a PC, which has no key yet", async () => {
    const { said: told, state, states } = await play([[owner, carried(phone)], [owner, carried(tablet)], [owner, carriedPc(1)]]);
    expect([told, seen(state), states.map((i) => i.carrying)]).toEqual([
      ["counts", "counts", "counts"],
      { signers: { owner: OWNER, phone: "full device @1 by owner", tablet: "full device @2 by owner" }, devices: { owner: "drive", phone: "drive no enc carried", tablet: "drive no enc carried" }, pcs: { e1: "carried @3" }, invites: {} },
      [true, true, true, true],
    ]);
  });
  test("card: a device that was carried in names its encryption key, once", async () => {
    const { said: told, state } = await play([[owner, carried(phone)], [phone, cardOf(phone)], [phone, cardOf(tablet)], [owner, cardOf(owner)], [owner, pc(desk, 1)], [desk, cardOf(desk)], [stranger, cardOf(stranger)]]);
    expect([told, seen(state).devices, state.devices[phone.key]?.enc]).toEqual([["counts", "counts", "no_effect enc_set", "no_effect enc_set", "counts", "no_effect signer_not_allowed", "passed_over signer_unknown"], { owner: "drive", phone: "drive carried" }, phone.enc]);
  });
  test("a key that is a signer without being a device signs a device that counts", async () => {
    const { said: told, state } = await play([[owner, { ...(await device(phone)), own: { note: "x" } }], [phone, device(tablet)]]);
    expect([told, seen(state).signers]).toEqual([["no_effect entry_invalid", "counts"], { owner: OWNER, phone: "full no name @1 by owner", tablet: "full device @2 by phone" }]);
  });
  test("the level table says which kinds a level reads: a kind it does not hold, and a form of a kind it does not hold, have no effect", async () => {
    expect([await last([[owner, { kind: "later_kind" }]]), await last([[owner, { ...(await device(phone)), v: 2 }]], 2), await last([[owner, genesis()]])])
      .toEqual(["no_effect entry_invalid", "no_effect entry_invalid", "no_effect entry_invalid"]);
  });
});

describe("a missing or an extra field, a value out of form: the kind has no effect (`entry_invalid`), and adds and ends have still applied", () => {
  const mk = (by: Key, base: () => Promise<Raw> | Raw) => ({
    less: (label: string, field: string): [string, () => Promise<Step>] => [label, async () => [by, less(await base(), field)]],
    plus: (label: string, own?: Own): [string, () => Promise<Step>] => [label, async () => [by, plus(await base(), own)]],
    patch: (label: string, patch: Partial<Raw>): [string, () => Promise<Step>] => [label, async () => [by, { ...(await base()), ...patch }]],
  });
  const [dev, pcB, invB, joinB, carB, cardB, epB] = [
    mk(owner, () => device(phone)), mk(owner, () => pc(desk, 1)), mk(owner, () => invite(pool2)),
    mk(pool, () => join(1)), mk(owner, () => carried(late)), mk(owner, () => cardOf(owner)), mk(owner, () => opening(0)),
  ];
  const cases: [string, () => Promise<Step>][] = [
    dev.less("device: no card", "card"), dev.less("device: no enc", "enc"), dev.less("device: no role", "role"),
    dev.less("device: an epoch with nothing sealed", "sealed"), dev.less("device: names sealed under no epoch", "epoch"),
    dev.plus("device: an epoch that is no number", { epoch: "00" }), dev.plus("device: one more field"),
    dev.plus("device: a role nobody has", { role: "admin" }), dev.plus("device: an until that is no number", { until: "01" }),
    dev.plus("device: an empty until", { until: "" }), dev.plus("device: an enc that is no key", { enc: phone.enc.slice(1) }),
    dev.plus("device: an enc whose point is off the curve", { enc: offCurve(phone.enc) }),
    ["device: a card of 85 characters", async () => [owner, plus(await device(phone), { card: (await card(phone)).slice(1) })]],
    ["device: a card in a second spelling", async () => [owner, plus(await device(phone), { card: `${(await card(phone)).slice(0, -1)}B` })]],
    dev.plus("device: a sealed value of 46 bytes", { sealed: new Uint8Array(46) }),
    ["device: ends of another key", async () => [owner, { ...(await device(late)), ends: tablet }]],
    dev.plus("device: an until with power full", { until: String(T0 + 86400) }), dev.plus("device: a watch role with power full", { role: "watch" }),
    ["carried: a device that watches", async () => [owner, carried(late, "watch")]],
    pcB.less("pc: no endpoint", "endpoint"), pcB.plus("pc: an endpoint in upper case", { endpoint: E(171).toUpperCase() }),
    pcB.plus("pc: an endpoint of 63 characters", { endpoint: E(1).slice(1) }), pcB.patch("pc: power bound", { adds: [desk, "bound"] }),
    pcB.plus("pc: a role", { role: "drive" }), pcB.patch("pc: ends", { ends: tablet }),
    invB.less("invite: no auto", "auto"), ["invite: an auto that is neither 0 nor 1", async () => [owner, invite(pool2, 5, "true")]],
    invB.less("invite: an epoch with nothing sealed", "sealed"), invB.plus("invite: one more field"), invB.patch("invite: ends", { ends: tablet }),
    joinB.less("join: no pc", "pc"), joinB.plus("join: a pc that is no key", { pc: "x" }),
    joinB.less("join: no card", "card"), joinB.less("join: no enc", "enc"), joinB.plus("join: one more field"),
    ["remove: neither ends nor endpoint", async () => [owner, { kind: "remove" }]], ["remove: ends and endpoint", async () => [owner, { ...removePc(1), ends: tablet }]],
    ["remove: one more field", async () => [owner, plus(removePc(1))]], ["remove: ends and a field", async () => [owner, { ...remove(tablet), own: { note: "x" } }]],
    carB.less("carried: a device with no role", "role"), carB.patch("carried: a device of power bound", { adds: [late, "bound"] }),
    carB.plus("carried: a device with an encryption key", { enc: late.enc }),
    ["carried: a PC with an epoch and nothing sealed", async () => [owner, less(carriedPc(4), "sealed")]],
    ["carried: neither a device nor a PC", async () => [owner, { kind: "carried", own: sealed() }]], carB.plus("carried: both a device and a PC", { endpoint: E(4) }),
    ["card: no enc", async () => [owner, { kind: "card" }]], cardB.plus("card: one more field"), cardB.patch("card: adds", { adds: [late, "full"] }),
    cardB.plus("card: names", sealed()), ["remove: names", async () => [owner, plus(removePc(1), sealed())]],
    epB.less("epoch: no link", "epoch_link"), epB.plus("epoch: a link of 60 bytes", { epoch_link: new Uint8Array(60) }),
    epB.plus("epoch: a link of 62 bytes", { epoch_link: new Uint8Array(62) }), epB.plus("epoch: an opening that is no hash", { epoch_opens: OPENS(1).toUpperCase() }),
    epB.less("epoch: no epoch", "epoch"), epB.plus("epoch: names", { sealed: SEALED }), epB.patch("epoch: adds", { adds: [late, "full"] }), epB.patch("epoch: ends", { ends: tablet }),
  ];
  const before = async (): Promise<Step[]> => [[owner, await device(tablet)], [owner, invite(pool)]];

  test.each(cases)("%s", async (_, step) => {
    const made = await step();
    const { said: told, state, links } = await play([...(await before()), made]);
    const body = at(links, 3).held.body;
    expect([told.at(-1), readKind(body), Object.keys(state.devices).length, Object.keys(state.pcs).length, Object.keys(state.invites).length, state.epoch])
      .toEqual(["no_effect entry_invalid", null, 2, 0, 1, 0]);
    if (body.adds !== undefined) expect(seen(state).signers[who(body.adds.key)]).toBe(`${body.adds.power} no name @3 by ${made[0].name}`);
    if (body.ends !== undefined) expect(state.signers[body.ends]?.ended).toBe(3);
  });

  test("readKind reads exactly the fields of a kind, whatever order a caller holds them in", async () => {
    const body = at((await play([[owner, device(phone)]])).links, 1).held.body;
    expect([readKind(body)?.kind, readKind({ ...body, own: [...body.own].reverse() })?.kind, readKind({ ...body, own: [...body.own, at([...body.own], 0)] })]).toEqual(["device", "device", null]);
  });
});

describe("a card that is not its key's: the kind has no effect (`card_invalid`), and the key is a signer with no name", () => {
  test("a device's card: by another key, for another encryption key, for another list, or a PC's", async () => {
    for (const sig of [signCard({ key: phone.key, enc: phone.enc, list: LIST, endpoint: null, invite: null }, tablet.pair.privateKey), card(phone, null, { enc: tablet.enc }), card(phone, null, { list: "0".repeat(64) }), card(phone, E(1))]) {
      const { said: told, state } = await play([[owner, plus(await device(phone), { card: await sig })]]);
      expect([told, seen(state).signers.phone, seen(state).devices]).toEqual([["no_effect card_invalid"], "full no name @1 by owner", { owner: "drive" }]);
    }
  });
  test("a PC's card: a device's, for another relay key, or one made to join by an invite; and a join's the same, or one made for a person or another invite", async () => {
    for (const sig of [card(desk), card(desk, E(2)), card(desk, E(1), { invite: pool.key })]) {
      const { said: told, state } = await play([[owner, plus(await pc(desk, 1), { card: await sig })]]);
      expect([told, seen(state).signers.desk, seen(state).pcs, state.pc_keys]).toEqual([["no_effect card_invalid"], "full no name @1 by owner", {}, {}]);
    }
    const m1 = await machine(1);
    for (const sig of [card(m1), card(m1, E(2), { invite: pool.key }), card(other, E(1), { invite: pool.key }), card(m1, E(1)), card(m1, E(1), { invite: pool2.key })]) {
      const { said: told, state } = await play([[owner, invite(pool)], [pool, plus(await join(1), { card: await sig })]]);
      expect([told.at(-1), seen(state).pcs, seen(state).invites]).toEqual(["no_effect card_invalid", {}, { pool: "0 of 5 auto" }]);
    }
  });
  test("a card made for one list lets nobody into another", async () => {
    const elsewhere = await first(genesis(owner, "TEST-ONLY-other-account"));
    expect(elsewhere.held.hash).not.toBe(LIST);
    const entry = await next(elsewhere, owner, await device(phone));
    expect(said((await takeEntry(firstListState(elsewhere.held, 1), entry.held)).outcome)).toBe("no_effect card_invalid");
  });
});

describe("an invite", () => {
  test("uses is a number from 1 to 256", async () => {
    for (const [uses, word] of [[0, "no_effect entry_invalid"], [1, "counts"], [256, "counts"], [257, "no_effect entry_invalid"], ["01", "no_effect entry_invalid"], ["", "no_effect entry_invalid"]] as const) {
      expect({ uses, word: await last([[owner, invite(pool, uses)]]) }).toEqual({ uses, word });
    }
    expect(INVITE_USES_MAX).toBe(256);
  });
  test("exp is at most issued_at and 7 days; no member judges it against a clock of its own", async () => {
    const issued = T0 + 60;
    expect([await last([[owner, invite(pool, 5, true, issued + INVITE_SECONDS_MAX)]]), await last([[owner, invite(pool, 5, true, issued + INVITE_SECONDS_MAX + 1)]]), (await play([[owner, invite(pool, 5, true, 1)], [pool, join(1)]])).said])
      .toEqual(["counts", "no_effect entry_invalid", ["counts", "no_effect invite_expired"]]);
  });
  test("power is bound: the key of an invite whose power is full stays a full signer with no name", async () => {
    const { said: told, state } = await play([[owner, { ...invite(pool), adds: [pool, "full"] }], [pool, join(1)]]);
    expect([told, seen(state).signers.pool, seen(state).invites]).toEqual([["no_effect entry_invalid", "no_effect invite_unknown"], "full no name @1 by owner", {}]);
  });
  test("an invite that needs a person lets no PC in by itself: its join has no effect, and the person's pc does", async () => {
    const { said: told, state } = await play([[owner, invite(plain, 1, false)], [plain, join(1)], [owner, pc(await machine(1), 1)]]);
    expect([told, seen(state).pcs, seen(state).invites]).toEqual([["counts", "no_effect invite_not_auto", "counts"], { e1: "added machine1 @3" }, { plain: "0 of 1" }]);
  });
});

describe("a join", () => {
  test("invite_unknown: the list holds no invite of its signer's key, whatever else that key is or was", () => expectLast([
    [[[owner, device(phone)], [phone, join(1)]], "no_effect invite_unknown"], [[[owner, device(tablet, "bound")], [tablet, join(1)]], "no_effect invite_unknown"],
    [[[owner, pc(desk, 2)], [desk, join(1)]], "no_effect invite_unknown"], [[[stranger, join(1)]], "passed_over invite_unknown"],
  ]));
  test("invite_revoked: after the invite's remove, by a full signer or by the holder of the line itself; the PCs that had joined stay", async () => {
    for (const by of [owner, pool]) {
      const { said: told, state } = await play([[owner, invite(pool)], [pool, join(1)], [by, remove(pool)], [pool, join(2)]]);
      expect([told, seen(state).pcs]).toEqual([["counts", "counts", "counts", "passed_over invite_revoked"], { e1: "joined machine1 @2 with pool" }]);
    }
  });
  test("invite_void: an invite dies with whoever placed it; the PCs already in stay", async () => {
    const { said: told, state } = await play([[owner, device(phone)], [phone, invite(pool)], [pool, join(1)], [owner, remove(phone)], [pool, join(2)]]);
    expect([told.slice(2), seen(state).pcs, inviteRefusal(state, pool.key)]).toEqual([["counts", "counts", "no_effect invite_void"], { e1: "joined machine1 @3 with pool" }, "invite_void"]);
  });
  test("invite_spent: a join past uses; twelve joins on uses 5, of which exactly five count", async () => {
    const { said: told, state } = await play([[owner, invite(pool, 5)], ...Array.from({ length: 12 }, (_, i): Step => [pool, join(i + 1)])]);
    expect([told.slice(1), Object.keys(state.pcs).length, seen(state).invites]).toEqual([[...new Array<string>(5).fill("counts"), ...new Array<string>(7).fill("no_effect invite_spent")], 5, { pool: "5 of 5 auto" }]);
  });
  test("endpoint_reused: a relay key comes in once, also after its PC was removed, with another invite, or as a person's PC", async () => {
    const [m1, again] = [await machine(1), await newKey("again")];
    const before: Step[] = [[owner, invite(pool)], [owner, invite(pool2)], [pool, join(1)]];
    for (const steps of [[...before, [pool, join(1, again)]], [...before, [pool2, join(1, again)]], [...before, [owner, removePc(1)], [pool, join(1, again)]], [...before, [owner, pc(again, 1)]], [[owner, pc(desk, 1)], [owner, pc(again, 1)]], [[owner, pc(desk, 1)], [owner, remove(desk)], [owner, pc(again, 1)]]] as Step[][]) {
      expect(await last(steps)).toBe("no_effect endpoint_reused");
    }
    expect(names.get(m1.key)).toBe("machine1");
  });
  test("key_reused: a PC's key comes in once, at one relay key, and a key that is or was a signer is no PC's", async () => {
    const m1 = await machine(1);
    const before: Step[] = [[owner, invite(pool)], [pool, join(1)]];
    for (const steps of [[...before, [pool, join(2, m1)]], [...before, [owner, removePc(1)], [pool, join(2, m1)]], [[owner, invite(pool)], [owner, device(phone)], [pool, join(1, phone)]], [[owner, invite(pool)], [owner, device(phone)], [owner, remove(phone)], [pool, join(1, phone)]], [[owner, invite(pool)], [pool, join(1, pool)]]] as Step[][]) {
      expect(await last(steps)).toBe("no_effect key_reused");
    }
    for (const entry of [device(m1), pc(m1, 2), Promise.resolve(invite(m1))]) {
      const { said: told, state } = await play([...before, [owner, entry]]);
      expect([told.at(-1), seen(state).signers.machine1, seen(state).pcs, Object.keys(state.devices).length, Object.keys(state.invites).length])
        .toEqual(["no_effect key_reused", `${(await entry).adds?.[1] ?? "full"} no name @3 by owner`, { e1: "joined machine1 @2 with pool" }, 1, 1]);
    }
  });
  test("the names keep their order: the invite's unknown, revoked, void, spent, then invite_not_auto, endpoint_reused, key_reused, card_invalid", async () => {
    const m1 = await machine(1);
    const spent: Step[] = [[owner, device(phone)], [phone, invite(pool, 1)], [pool, join(1)]];
    const reusedBadCard = plus(await join(1, m1), { card: await card(other, E(1)) });
    await expectLast([
      [[...spent, [pool, reusedBadCard]], "no_effect invite_spent"], [[...spent, [owner, remove(phone)], [pool, reusedBadCard]], "no_effect invite_void"],
      [[...spent, [owner, remove(phone)], [owner, remove(pool)], [pool, reusedBadCard]], "passed_over invite_revoked"],
      [[[owner, invite(plain, 5, false)], [owner, pc(desk, 1)], [plain, plus(await join(1, desk), { card: await card(other, E(1)) })]], "no_effect invite_not_auto"],
      [[[owner, invite(pool)], [pool, join(1)], [pool, reusedBadCard]], "no_effect endpoint_reused"],
      [[[owner, invite(pool)], [pool, join(1)], [pool, plus(await join(2, m1), { card: await card(other, E(2)) })]], "no_effect key_reused"],
    ]);
  });
  test("the entry's form stands before what the list holds, and who may sign before both", async () => expectLast([
    [[[owner, invite(pool, 1)], [pool, join(1)], [pool, plus(await join(2))]], "no_effect entry_invalid"],
    [[[stranger, plus(await join(2))]], "passed_over invite_unknown"], [[[stranger, { ...(await join(2)), v: 2 }]], "passed_over signer_unknown"],
  ]));
});

describe("the removals", () => {
  test("a full signer removes any device, itself and the first one too: the key is out for good, and keeps what it was", async () => {
    const { said: told, state } = await play([[owner, device(phone)], [phone, remove(owner)], [phone, remove(phone)]]);
    expect([told, seen(state).signers]).toEqual([["counts", "counts", "counts"], { owner: `${OWNER} ended@2`, phone: "full device @1 by owner ended@3" }]);
  });
  test("a bound device ends only itself, and an invite ends only itself", async () => {
    const before: Step[] = [[owner, device(phone)], [owner, device(tablet, "bound")], [owner, invite(pool)], [pool, join(1)], [owner, pc(desk, 2)]];
    for (const by of [tablet, pool]) {
      for (const what of [remove(phone), remove(owner), remove(desk), removePc(1), removePc(2)]) {
        const { said: told, state, states } = await play([...before, [by, what]]);
        expect([told.at(-1), seen(state)]).toEqual(["ends" in what ? "passed_over signer_not_allowed" : "no_effect signer_not_allowed", seen(at(states, 5))]);
      }
      expect(await last([...before, [by, remove(by)]])).toBe("counts");
    }
  });
  test("out is out: a removed key is never made a signer again, and the remove of a key that is no signer is passed over", () => {
    const before: Step[] = [[owner, device(phone)], [owner, remove(phone)]];
    return expectLast([
      [[...before, [owner, device(phone)]], "passed_over key_reused"], [[...before, [owner, carried(phone)]], "passed_over key_reused"],
      [[...before, [owner, pc(phone, 1)]], "passed_over key_reused"], [[...before, [owner, remove(phone)]], "passed_over already_out"],
      [[...before, [owner, remove(stranger)]], "passed_over already_out"], [[...before, [phone, remove(owner)]], "passed_over signer_unknown"],
    ]);
  });
  test("a PC that a person added goes with its key: ends puts it out, and its relay key alone does not", async () => {
    const before: Step[] = [[owner, pc(desk, 1)]];
    expect(await last([...before, [owner, removePc(1)]])).toBe("no_effect ends_needed");
    const { said: told, state } = await play([...before, [owner, remove(desk)], [owner, removePc(1)], [desk, device(phone)]]);
    expect([told, seen(state).pcs, signerPower(state, desk.key), holdsPc(state, E(1)), seen(await playState([...before, [desk, remove(desk)]])).pcs])
      .toEqual([["counts", "counts", "no_effect already_out", "passed_over signer_unknown"], { e1: "added desk @1 removed@2" }, null, false, { e1: "added desk @1 removed@2" }]);
  });
  test("a PC that was put out keeps its signer's row as a PC's, whatever is placed afterwards, and no PC that is in has its key", async () => {
    const { said: told, state } = await play([[owner, pc(desk, 1)], [owner, remove(desk)], [owner, invite(pool)]]);
    expect([told, state.signers[desk.key]?.as, state.signers[desk.key]?.ended, signerPower(state, desk.key), holdsPc(state, E(1)), Object.values(state.pcs).filter((r) => r.key === desk.key && r.removed === null).length, roundTrip(state)])
      .toEqual([["counts", "counts", "counts"], "pc", 2, null, false, 0, state]);
  });
  test("a PC is put out by any entry that ends its key, also one a member cannot read", async () => {
    const [{ said: told, state }, unknown] = [await play([[owner, pc(desk, 1)], [owner, later(2, { ends: desk })]]), await play([[owner, pc(desk, 1)], [owner, later(1, { ends: desk })]])];
    expect([told, seen(state).pcs, seen(state).signers.desk, unknown.said, seen(unknown.state).pcs])
      .toEqual([["counts", "cannot_read"], { e1: "added desk @1 removed@2" }, "full pc @1 by owner ended@2", ["counts", "no_effect entry_invalid"], { e1: "added desk @1 removed@2" }]);
  });
  test("a PC that joined or was carried is put out by its relay key, by a full signer, once", async () => {
    const { said: told, state } = await play([[owner, carriedPc(2)], [owner, invite(pool)], [pool, join(1)], [owner, device(phone)], [phone, removePc(1)], [phone, removePc(2)], [owner, removePc(1)], [owner, removePc(9)]]);
    expect([told.slice(4), seen(state).pcs]).toEqual([["counts", "counts", "no_effect already_out", "no_effect already_out"], { e1: "joined machine1 @3 with pool removed@5", e2: "carried @1 removed@6" }]);
  });
  test("the ends of the last full signer is lawful, and the list then takes no change but a bound key's end of itself", async () => {
    const { said: told, state } = await play([[owner, device(tablet, "bound")], [owner, invite(pool)], [owner, remove(owner)], [tablet, device(phone)], [pool, join(1)], [tablet, remove(tablet)], [pool, remove(pool)]]);
    expect([told, Object.values(state.signers).every((r) => r.ended !== null)]).toEqual([["counts", "counts", "counts", "passed_over signer_not_allowed", "no_effect invite_void", "counts", "counts"], true]);
  });
});

describe("those that were in before the list (carried)", () => {
  test("only the first signer carries anybody in", async () => {
    const before: Step[] = [[owner, device(phone)], [owner, pc(desk, 1)]];
    for (const by of [phone, desk]) {
      const { said: told, state } = await play([...before, [by, carried(late)], [by, carriedPc(2)]]);
      expect([told.slice(2), seen(state).signers.late, seen(state).devices.late, seen(state).pcs.e2]).toEqual([["no_effect signer_not_allowed", "no_effect signer_not_allowed"], `full no name @3 by ${by.name}`, undefined, undefined]);
    }
    expect(await last([[owner, device(tablet, "bound")], [tablet, carriedPc(2)]])).toBe("no_effect signer_not_allowed");
  });
  test("a relay key is carried in once", () => expectLast([[[[owner, carriedPc(1)], [owner, carriedPc(1)]], "no_effect endpoint_reused"], [[[owner, carried(phone)], [owner, carried(phone)]], "passed_over key_reused"]]));
  test("only right after entry 0: once a signer has signed anything that is no carried that counted, nobody is carried in", async () => {
    const closes: Step[] = [[owner, device(phone)], [owner, pc(desk, 1)], [owner, invite(pool)], [owner, opening(0)], [owner, remove(stranger)], [owner, cardOf(owner)], [owner, later()], [owner, carriedPc(1)], [owner, plus(carried(tablet), { note: "x" })]];
    for (const step of closes) {
      const start: Step[] = step[1] === at(closes, 7)[1] ? [[owner, carriedPc(1)]] : [];
      const { said: told, state, states } = await play([...start, step, [owner, bare(carried(late))], [owner, bare(carriedPc(5))]]);
      expect({ kind: (await step[1]).kind, told: told.slice(-2), late: seen(state).devices.late, pc: seen(state).pcs.e5, was: at(states, states.length - 3).carrying, signer: seen(state).signers.late })
        .toEqual({ kind: (await step[1]).kind, told: ["no_effect carried_late", "no_effect carried_late"], late: undefined, pc: undefined, was: false, signer: `full no name @${states.length - 2} by owner` });
    }
    const padded = await play([[owner, carried(phone)], [stranger, device(stranger)], [owner, carried(late)]]);
    expect([padded.said, padded.state.carrying, await last([[owner, carried(phone)], [phone, cardOf(phone)], [owner, carried(late)]]), await last([[owner, carried(phone)], [phone, carried(late)]])])
      .toEqual([["counts", "passed_over signer_unknown", "counts"], true, "no_effect carried_late", "no_effect signer_not_allowed"]);
  });
  test("a carried PC that is in gets its keys from a person's pc at its relay key, never from an invite's join; one that is out gets none", async () => {
    const [added, joined] = [await play([[owner, carriedPc(1)], [owner, pc(desk, 1)]]), await play([[owner, carriedPc(1)], [owner, invite(pool)], [pool, join(1)]])];
    expect([added.said, seen(added.state).pcs, added.state.pc_keys, joined.said.at(-1), seen(joined.state).pcs, seen(joined.state).invites, await last([[owner, carriedPc(1)], [owner, removePc(1)], [owner, pc(desk, 1)]])])
      .toEqual([["counts", "counts"], { e1: "added desk @2" }, { [desk.key]: E(1) }, "no_effect endpoint_reused", { e1: "carried @1" }, { pool: "0 of 5 auto" }, "no_effect endpoint_reused"]);
  });
  test("a device hands its place to a new key in one entry: the new key is in and the old one out", async () => {
    const rotation = { ...(await device(late)), ends: phone };
    const { said: told, state } = await play([[owner, carried(phone)], [phone, rotation], [phone, device(tablet)], [late, device(tablet)]]);
    expect([told, seen(state).signers]).toEqual([["counts", "counts", "passed_over signer_unknown", "counts"], { owner: OWNER, phone: "full device @1 by owner ended@2", late: "full device @2 by phone", tablet: "full device @4 by late" }]);
    expect(readKind(bodyOf(rotation, phone, { seq: 2, list: LIST, prev: LIST }))).toMatchObject({ kind: "device", rotates: true });
  });
});

describe("the names an entry carries, and the epochs they are sealed under", () => {
  const [at0, at1] = [{ epoch: 0, opens: OPENS(0) }, { epoch: 1, opens: OPENS(1) }];

  test("an entry with no names counts as one with names does: a member that holds no key to seal them with still adds and removes", async () => {
    const { said: told, state } = await play([[owner, bare(carried(late))], [owner, bare(carriedPc(3))], [owner, bare(await device(phone))], [phone, bare(await pc(desk, 1))], [desk, bare(invite(pool))], [pool, bare(await join(2))]]);
    const head = await first(bare(genesis()));
    expect([told, Object.keys(state.devices).length, Object.keys(state.pcs).length, Object.keys(state.invites).length, readKind(head.held.body), firstListState(head.held, 1).epoch])
      .toEqual([new Array<string>(6).fill("counts"), 3, 3, 1, { ...genOpts, sealed: null }, 0]);
  });
  test("epoch: a full signer opens the epoch after the current one, with the commitment to its key and the link to the key before", async () => {
    const { said: told, state } = await play([[owner, pc(desk, 1)], [owner, opening(0)], [desk, opening(1)]]);
    expect([told, state.epoch, state.epochs]).toEqual([["counts", "counts", "counts"], 2, [{ opens: OPENS(0), link: null, seq: 0 }, { opens: OPENS(1), link: toBase64Url(LINK(1)), seq: 2 }, { opens: OPENS(2), link: toBase64Url(LINK(2)), seq: 3 }]]);
  });
  test("an epoch entry that names another epoch than the current one has no effect: of two members that open the next at once, one does", async () => {
    const { said: told, state } = await play([[owner, device(phone)], [owner, opening(0)], [phone, opening(0)], [phone, opening(2)], [phone, opening(1)]]);
    expect([told.slice(1), state.epoch]).toEqual([["counts", "no_effect epoch_other", "no_effect epoch_other", "counts"], 2]);
  });
  test("only a full signer opens an epoch: a bound device, an invite and a key nobody added do not", async () => {
    const { said: told, state } = await play([[owner, device(tablet, "bound")], [owner, invite(pool)], [tablet, opening(0)], [pool, opening(0)], [stranger, opening(0)]]);
    expect([told.slice(2), state.epoch]).toEqual([["no_effect signer_not_allowed", "no_effect signer_not_allowed", "passed_over signer_unknown"], 0]);
  });
  test("names sealed under another epoch than the current one: the entry has no effect, and what it adds is a signer with no name", async () => {
    const [stale, ahead] = [await device(phone), plus(await pc(desk, 1), { epoch: "2" })];
    sealedUnder = 1;
    const current = await device(late).finally(() => { sealedUnder = 0; });
    const { said: told, state } = await play([[owner, opening(0)], [owner, stale], [owner, ahead], [owner, current], [owner, bare(invite(pool))]]);
    const reused = await play([[owner, await pc(desk, 1)], [owner, opening(0)], [owner, await pc(tower, 1)], [owner, bare(await pc(late, 1))]]);
    expect([told, seen(state).signers, await last([[owner, opening(0)], [owner, plus(await device(phone), { role: "admin" })]]), reused.said, seen(reused.state).pcs]).toEqual([
      ["counts", "no_effect epoch_other", "no_effect epoch_other", "counts", "counts"],
      { owner: OWNER, phone: "full no name @2 by owner", desk: "full no name @3 by owner", late: "full device @4 by owner", pool: "bound invite @5 by owner" },
      "no_effect entry_invalid", ["counts", "counts", "no_effect epoch_other", "no_effect endpoint_reused"], { e1: "added desk @1" },
    ]);
  });
  test("a removal moves no epoch by itself, and an epoch is opened whether or not anybody was put out", async () => {
    const { said: told, state } = await play([[owner, device(phone)], [owner, remove(phone)], [owner, opening(0)], [owner, opening(1)]]);
    expect([told, state.epoch, state.epochs.map((r) => r.seq)]).toEqual([["counts", "counts", "counts", "counts"], 2, [0, 3, 4]]);
  });
  test("a member that is behind still follows the epochs", async () => {
    const { said: told, state } = await play([[owner, later()], [owner, opening(0)]]);
    expect([told, state.behind, state.epoch]).toEqual([["cannot_read", "counts"], 1, 1]);
  });
  test("the keys an epoch's key is wrapped to: the encryption key of each device and PC that is in, and the own key of each open invite a PC joins with by itself", async () => {
    const m2 = await machine(2);
    const [state, after] = [
      await playState([[owner, carried(late)], [owner, carriedPc(3)], [owner, device(phone)], [owner, pc(desk, 1)], [owner, invite(pool, 2)], [pool, join(2)], [owner, invite(plain, 1, false)], [owner, device(tablet, "bound")], [tablet, remove(tablet)], [owner, invite(pool2, 1)], [owner, remove(pool2)]]),
      await playState([[owner, carried(late)], [late, cardOf(late)], [owner, device(phone)], [owner, pc(desk, 1)], [owner, invite(pool, 1)], [pool, join(2)], [owner, remove(phone)], [owner, remove(desk)], [owner, removePc(2)]]),
    ];
    expect([wrapKeys(state, T0), wrapKeys(after, T0)]).toEqual([[owner.enc, phone.enc, desk.enc, pool.key, m2.enc], [owner.enc, late.enc]]);
  });
  test("an invite past its exp and a device past its until get no key, by the clock of whoever wraps; nobody is put out by that clock", async () => {
    const state = await playState([[owner, device(tablet, "bound", "drive", { until: String(T0 + 86400) })], [owner, invite(pool, 2, true, T0 + 900)], [owner, invite(pool2, 2, true, T0 + 7200)]]);
    expect([wrapKeys(state, T0), wrapKeys(state, T0 + 900), wrapKeys(state, T0 + 901), wrapKeys(state, T0 + 86399), wrapKeys(state, T0 + 86400), inviteRefusal(state, pool.key), signerPower(state, tablet.key), state.full_at, wrapKeys(state, 0)])
      .toEqual([[owner.enc, tablet.enc, pool.key, pool2.key], [owner.enc, tablet.enc, pool.key, pool2.key], [owner.enc, tablet.enc, pool2.key], [owner.enc, tablet.enc], [owner.enc], null, "bound", T0 + 180, [owner.enc, tablet.enc, pool.key, pool2.key]]);
  });
  test("a member that is behind wraps to no invite: it cannot tell whether one was spent since, and a wrap to a key that is out refuses its whole request", async () => {
    const m2 = await machine(2);
    const steps: Step[] = [[owner, device(phone)], [owner, invite(pool, 1)], [owner, invite(pool2, 1)], [owner, later()], [pool, join(2)]];
    const [playedBehind, reads] = [await play(steps), await playState(steps, 2)];
    const behind = playedBehind.state;
    expect([behind.behind, inviteRefusal(behind, pool.key), inviteRefusal(reads, pool.key), wrapKeys(reads, T0), wrapKeys(behind, T0), wrapKeys(at(playedBehind.states, 3), T0)])
      .toEqual([4, null, "invite_spent", [owner.enc, phone.enc, pool2.key, m2.enc], [owner.enc, phone.enc], [owner.enc, phone.enc, pool.key, pool2.key]]);
    for (const key of wrapKeys(behind, T0)) expect(wrapKeys(reads, T0)).toContain(key);
  });
  test("the epoch a writer seals under: the current one, and only when it was opened after the last entry that put a key out", async () => {
    const sealing = async (steps: readonly Step[], now = T0) => sealEpoch(await playState(steps), now);
    const before: Step[] = [[owner, carriedPc(3)], [owner, device(phone)], [owner, pc(desk, 1)], [owner, invite(pool)], [pool, join(2)], [owner, device(tablet, "bound")]];
    expect([await sealing([]), await sealing(before.slice(0, 5))]).toEqual([at0, at0]);
    for (const out of [[owner, remove(phone)], [owner, remove(desk)], [owner, remove(pool)], [pool, remove(pool)], [owner, removePc(2)], [owner, removePc(3)], [tablet, remove(tablet)]] as Step[]) {
      expect([await sealing([...before, out]), await sealing([...before, out, [owner, device(late)]]), await sealing([...before, out, [owner, opening(0)]])]).toEqual([null, null, at1]);
    }
    expect([
      await sealing([[owner, carried(phone)], [phone, { ...(await device(late)), ends: phone }]]),
      await sealing([[owner, device(phone)], [owner, later(2, { ends: phone })]]),
      await sealing([[owner, device(phone)], [owner, opening(0)], [owner, remove(phone)]]),
      await sealing([[owner, device(phone)], [phone, opening(0)], [owner, remove(phone)]]),
      await sealing([[owner, device(phone)], [phone, opening(0)], [owner, remove(phone)], [owner, opening(1)]]),
      await sealing([[owner, device(phone)], [owner, remove(stranger)], [owner, removePc(9)]]),
      await sealing([[owner, plus(await device(phone), { role: "admin" })], [owner, remove(phone)]]),
      await sealing([[owner, invite(plain, 1, false)], [owner, remove(plain)]]),
    ]).toEqual([null, null, null, null, { epoch: 2, opens: OPENS(2) }, at0, at0, at0]);
  });
  test("the holder of a line held the key too: nothing is sealed after the join that took an invite's last use, or past an invite's exp or a device's until, until the next epoch", async () => {
    const [spent, timed, revoked, both, seen2] = [
      await play([[owner, invite(pool, 2)], [pool, join(1)], [pool, join(2)], [owner, opening(0)]]),
      await play([[owner, invite(pool, 2, true, T0 + 900)], [owner, device(tablet, "bound", "drive", { until: String(T0 + 3600) })]]),
      await playState([[owner, invite(pool, 2, true, T0 + 900)], [owner, device(tablet, "bound", "drive", { until: String(T0 + 3600) })], [owner, remove(pool)], [owner, opening(0)]]),
      await playState([[owner, device(tablet, "bound", "drive", { until: String(T0 + 3600) })], [owner, remove(tablet)], [owner, opening(0)]]),
      await playState([[owner, invite(pool, 2, true, T0 + 100)], [owner, device(phone)]]),
    ];
    expect([
      sealEpoch(at(spent.states, 2), T0), sealEpoch(at(spent.states, 3), T0), sealEpoch(spent.state, T0),
      sealEpoch(timed.state, T0 + 900), sealEpoch(timed.state, T0 + 901), sealEpoch(at(timed.states, 1), T0 + 901),
      sealEpoch(revoked, T0 + 901), sealEpoch(revoked, T0 + 3599), sealEpoch(revoked, T0 + 3600),
      sealEpoch(both, T0 + 99999), seen2.full_at, inviteRefusal(seen2, pool.key), sealEpoch(seen2, 0),
    ]).toEqual([at0, null, at1, at0, null, null, at1, at1, null, at1, T0 + 120, "invite_expired", null]);
  });
  test("an invite that is void went out with whoever placed it: its exp holds nothing back once an epoch was opened after that end", async () => {
    const [voided, nameless, spent, revoked, open] = [
      await play([[owner, device(phone)], [phone, invite(pool, 2, true, T0 + 900)], [owner, remove(phone)], [owner, opening(0)]]),
      await play([[owner, plus(await device(phone), { role: "admin" })], [phone, invite(pool, 2, true, T0 + 900)], [owner, remove(phone)], [owner, opening(0)]]),
      await playState([[owner, invite(pool, 1, true, T0 + 900)], [pool, join(1)], [owner, opening(0)]]),
      await playState([[owner, invite(pool, 1, true, T0 + 900)], [owner, remove(pool)], [owner, opening(0)]]),
      await playState([[owner, invite(pool, 1, true, T0 + 900)], [owner, device(phone)], [owner, remove(phone)], [owner, opening(0)]]),
    ];
    expect([
      inviteRefusal(voided.state, pool.key), wrapKeys(voided.state, T0), sealEpoch(voided.state, T0 + 900), sealEpoch(voided.state, T0 + 901), sealEpoch(voided.state, T0 + 99999),
      lapsedRemovals(voided.state, T0 + 901), sealEpoch(at(voided.states, 3), T0), sealEpoch(at(voided.states, 3), T0 + 901),
      nameless.said, inviteRefusal(nameless.state, pool.key), sealEpoch(at(nameless.states, 2), T0), sealEpoch(at(nameless.states, 3), T0), sealEpoch(nameless.state, T0 + 901),
      sealEpoch(spent, T0 + 901), sealEpoch(revoked, T0 + 901), sealEpoch(open, T0 + 900), sealEpoch(open, T0 + 901),
    ]).toEqual(["invite_void", [owner.enc], at1, at1, at1, [], null, null, ["no_effect entry_invalid", "counts", "counts", "counts"], "invite_void", at0, null, at1, at1, at1, at1, null]);
  });
  test("a member that is stopped for a replay seals nothing", async () => {
    const { state, stopped } = await playStopped([[owner, later()]]);
    expect([sealEpoch(state, T0), stopped.needs_replay?.seq, sealEpoch(stopped, T0)]).toEqual([at0, 2, null]);
  });
});

describe("an invite's time is over by the list's own time, with no reader's clock", () => {
  test("a year later and several entries on, the holder of an old line joins nobody: a full signer has signed after its exp", async () => {
    const YEAR = 31536000;
    const head = await first();
    let linkCur = await next(head, owner, invite(pool, 1, true, T0 + 3600));
    let state = (await takeEntry(firstListState(head.held, 1), linkCur.held)).state;
    expect([state.full_at, inviteRefusal(state, pool.key), wrapKeys(state, T0 + 60)]).toEqual([T0 + 60, null, [owner.enc, pool.key]]);
    linkCur = await atTime(linkCur, owner, await device(phone), T0 + YEAR);
    state = (await takeEntry(state, linkCur.held)).state;
    const taken2 = await takeEntry(state, (await next(linkCur, pool, await join(1))).held);
    expect([state.full_at, inviteRefusal(state, pool.key), listView(state).invites.map((r) => r.refusal), wrapKeys(state, T0), said(taken2.outcome), holdsPc(taken2.state, E(1)), seen(taken2.state).invites, readProofRefusal(state, { key: pool.key, list: LIST, after: null, at: T0 })])
      .toEqual([T0 + YEAR, "invite_expired", ["invite_expired"], [owner.enc, phone.enc], "no_effect invite_expired", false, { pool: "0 of 1 auto" }, "invite_expired"]);
  });
  test("the join's own time proves nothing: only what a signer of power full signed moves the list's time", async () => {
    const { links, state } = await play([[owner, invite(pool, 3, true, T0 + 3600)]]);
    for (const issued_at of [0, T0 + 61, T0 + 99999999]) {
      const result = await takeEntry(state, (await atTime(at(links, 1), pool, await join(1), issued_at)).held);
      expect([said(result.outcome), result.state.full_at]).toEqual(["counts", T0 + 60]);
    }
    const others = await play([[owner, device(tablet, "bound")], [owner, invite(pool, 3, true, T0 + 3600)]]);
    for (const [by, raw] of [[tablet, remove(tablet)], [stranger, await device(stranger)], [owner, remove(stranger)]] as const) {
      expect((await takeEntry(others.state, (await atTime(at(others.links, 2), by, raw, T0 + 99999999)).held)).state.full_at).toBe(T0 + 120);
    }
    const after = (await takeEntry(others.state, (await atTime(at(others.links, 2), owner, later(), T0 + 7200)).held)).state;
    expect([after.full_at, inviteRefusal(after, pool.key)]).toEqual([T0 + 7200, "invite_expired"]);
  });
  test("exp itself is in time: a full signer's entry at exactly exp leaves the invite open, one second later ends it", async () => {
    const { links, state } = await play([[owner, invite(pool, 3, true, T0 + 3600)]]);
    for (const [issued_at, refusal] of [[T0 + 3600, null], [T0 + 3601, "invite_expired"]] as const) {
      expect(inviteRefusal((await takeEntry(state, (await atTime(at(links, 1), owner, opening(0), issued_at)).held)).state, pool.key)).toBe(refusal);
    }
    const ahead = await atTime(at(links, 1), owner, opening(0), T0 + 5000);
    const back = await atTime(ahead, owner, opening(1), T0 + 100);
    expect((await takeEntry((await takeEntry(state, ahead.held)).state, back.held)).state.full_at).toBe(T0 + 5000);
  });
});

describe("a signer with no name: seen, and put out with its key", () => {
  const nameless = async (power: SignerPower = "full") => await play([[owner, invite(pool)], [pool, join(2)], [owner, device(await machine(2), power)]]);

  test("the key of a PC that joined, added by a full signer's own entry, is a signer with no name: it is listed as one, and what it signs counts", async () => {
    const [m2, { said: told, state, links }] = [await machine(2), await nameless()];
    const view = listView(state);
    const ended = (await takeEntry(state, (await next(at(links, 3), owner, remove(m2))).held)).state;
    expect([told, seen(state).signers.machine2, seen(state).pcs, view.signers, view.pcs.map((r) => r.allows), view.devices.length, admitsDevice(state, m2.key, T0), said((await takeEntry(state, (await next(at(links, 3), m2, await device(stranger))).held)).outcome), listView(ended).signers])
      .toEqual([["counts", "counts", "no_effect key_reused"], "full no name @3 by owner", { e2: "joined machine2 @2 with pool" }, [{ key: m2.key, power: "full", seq: 3, by: owner.key }], [false], 1, null, "counts", []]);
  });
  test("such a PC is put out with its key: its relay key alone would leave the key a signer, and the end of the key puts the PC out", async () => {
    const [m2, { state, links }] = [await machine(2), await nameless()];
    const head = at(links, 3);
    expect(said((await takeEntry(state, (await next(head, owner, removePc(2))).held)).outcome)).toBe("no_effect ends_needed");
    for (const by of [owner, m2]) {
      const out = await takeEntry(state, (await next(head, by, remove(m2))).held);
      expect([said(out.outcome), seen(out.state).pcs, holdsPc(out.state, E(2)), signerPower(out.state, m2.key), roundTrip(out.state)])
        .toEqual(["counts", { e2: "joined machine2 @2 with pool removed@4" }, false, null, out.state]);
    }
    const bound = await nameless("bound");
    const self = await takeEntry(bound.state, (await next(at(bound.links, 3), m2, remove(m2))).held);
    const earlier = await play([[owner, invite(pool)], [pool, join(2)], [owner, removePc(2)], [owner, device(m2)], [owner, remove(m2)]]);
    expect([said(self.outcome), holdsPc(self.state, E(2)), earlier.said.slice(2), seen(earlier.state).pcs, pcRemoval(state, E(2))])
      .toEqual(["counts", false, ["counts", "no_effect key_reused", "counts"], { e2: "joined machine2 @2 with pool removed@3" }, [{ kind: "remove", ends: m2.key }, { kind: "remove", ends: pool.key }]]);
  });
  test("a saved state that says such a PC is in while its key is ended, or that the key has a name, is no state", async () => {
    const m2 = await machine(2);
    const state = await playState([[owner, invite(pool)], [pool, join(2)], [owner, device(m2)], [owner, remove(m2)]]);
    expect([roundTrip(state), mutated(state, (s) => { rowOf(s, "pcs", E(2)).removed = null; }), mutated(state, (s) => { rowOf(s, "signers", m2.key).as = "device"; })]).toEqual([state, null, null]);
  });
});

describe("how a member writes: an entry is signed only when it counts on the writer's own state", () => {
  const refusal = (state: ListState, kind: ListKind, by: Key = owner) =>
    signListEntry(state, kind, signer(by), T0 + 600).then(() => "signed", (e: unknown) => (e instanceof ListWriteError ? (e.outcome === null ? "not written" : said(e.outcome)) : String(e)));
  const whyNot = (e: unknown): string => (e instanceof ListWriteError ? e.reason ?? (e.outcome === null ? "not written" : said(e.outcome)) : String(e));
  const written = (state: ListState, kind: ListKind, by: Key = owner, issued = T0 + 600) => signListEntry(state, kind, signer(by), issued).then(() => "signed", whyNot);
  const tryWrite = (state: ListState, kind: ListKind, by: Key, issued: number, onBehind?: () => void) =>
    signListEntry(state, kind, signer(by), issued).catch((e: unknown) => {
      if (e instanceof ListWriteError && e.reason === "behind") onBehind?.();
      if (e instanceof ListWriteError || e instanceof ListKindError) return null;
      throw e;
    });

  test("entry 0 is signed by its first device, and the list starts as every member reads it", async () => {
    const w = await signGenesis(genOpts, signer(owner), T0);
    expect([w.state.list, w.state.account, w.state.full_at, w.state.carrying, entryHash(w.entry.body), (await replayList([w.text], 1, { saved: null })).member?.state]).toEqual([LIST, "TEST-ONLY-account", T0, true, LIST, w.state]);
    await expect(signGenesis({ ...genOpts, account: "" }, signer(owner), T0)).rejects.toThrow(ListKindError);
    await expect(signGenesis(genOpts, { key: owner.key, privateKey: other.pair.privateKey }, T0)).rejects.toThrow(ListWriteError);
  });
  test("an entry that counts is signed on the writer's footing, and is the entry every member takes as counting", async () => {
    const played = await play([[owner, invite(pool)], [stranger, device(stranger)]]);
    const w = await signListEntry(played.state, await deviceKind(phone), signer(owner), T0 + 600);
    const body = readBody(w.entry.body);
    const shown = await shownList(copyOf(played), { after: 1, entries: [w.text], head: { seq: 2, hash: entryHash(w.entry.body) } });
    expect([body.seq, body.prev, body.list, body.signer, body.issued_at, tookSaid(shown), shown.dropped_from, shown.member.state])
      .toEqual([2, at(played.links, 1).held.hash, LIST, owner.key, T0 + 600, ["counts"], 2, w.state]);
  });
  test("the entry that would leave a signer with no name is never signed", async () => {
    const m2 = await machine(2);
    const state = await playState([[owner, invite(pool)], [pool, join(2)], [owner, device(tablet, "bound")], [owner, pc(desk, 1)]]);
    const checks: [ListKind, Key, string][] = [
      [await deviceKind(m2), owner, "no_effect key_reused"], [await pcKind(m2, 5), owner, "no_effect key_reused"], [inviteKind(m2), owner, "no_effect key_reused"],
      [await deviceKind(phone, { card: await card(other) }), owner, "no_effect card_invalid"], [await pcKind(tower, 1), owner, "no_effect endpoint_reused"],
      [await deviceKind(phone, { sealed: { epoch: 1, bytes: SEALED } }), owner, "no_effect epoch_other"], [{ kind: "carried", key: late.key, role: "drive", sealed: SEAL }, owner, "no_effect carried_late"],
      [await deviceKind(owner), owner, "passed_over key_reused"], [await deviceKind(phone), tablet, "passed_over signer_not_allowed"], [await deviceKind(phone), stranger, "passed_over signer_unknown"],
      [{ kind: "remove", endpoint: E(1) }, owner, "no_effect ends_needed"], [await deviceKind(phone), owner, "signed"], [{ kind: "remove", ends: tablet.key }, tablet, "signed"],
    ];
    for (const [kind, by, want] of checks) expect(await refusal(state, kind, by)).toBe(want);
  });
  test("nobody opens an epoch at will: an epoch is written only after an entry that put a key out, or took an invite's last use, since the current one opened", async () => {
    const why = async (steps: readonly Step[]) => { const s = await playState(steps); return await written(s, epochKind(s)); };
    expect([
      await why([]), await why([[owner, device(phone)], [owner, pc(desk, 1)], [owner, invite(pool, 2)], [pool, join(2)]]),
      await why([[owner, device(phone)], [owner, remove(phone)]]), await why([[owner, invite(pool, 1)], [pool, join(2)]]),
      await why([[owner, device(phone)], [owner, remove(phone)], [owner, opening(0)]]), (await play([[owner, opening(0)]])).said,
    ]).toEqual(["epoch_not_needed", "epoch_not_needed", "signed", "signed", "epoch_not_needed", ["counts"]]);
  });
  test("a time that is over calls for no epoch by itself: whoever is past its until or its exp is put out first, and the epoch follows that remove", async () => {
    const timed = await playState([[owner, device(tablet, "bound", "drive", { until: String(T0 + 3600) })], [owner, invite(pool, 2, true, T0 + 7200)], [owner, invite(plain, 2, false, T0 + 900)]]);
    const why = (s: ListState, t: number) => written(s, epochKind(s), owner, t);
    expect([sealEpoch(timed, T0 + 3599), await why(timed, T0 + 3599), lapsedRemovals(timed, T0 + 3599), sealEpoch(timed, T0 + 3600), await why(timed, T0 + 3600),
      await signListEntries(timed, [epochKind, epochKind], signer(owner), T0 + 3600).then(() => "signed", whyNot),
      lapsedRemovals(timed, T0 + 3600), lapsedRemovals(timed, T0 + 7200), lapsedRemovals(timed, T0 + 7201)]).toEqual([
      { epoch: 0, opens: OPENS(0) }, "epoch_not_needed", [], null, "epoch_no_use", "epoch_no_use",
      [{ kind: "remove", ends: tablet.key }], [{ kind: "remove", ends: tablet.key }], [{ kind: "remove", ends: tablet.key }, { kind: "remove", ends: pool.key }],
    ]);
    const [batch, half, seen2, { state, stopped }] = [
      await signListEntries(timed, [...lapsedRemovals(timed, T0 + 7201), epochKind], signer(owner), T0 + 7201),
      await signListEntries(timed, [{ kind: "remove", ends: tablet.key }, epochKind], signer(owner), T0 + 7201),
      await playState([[owner, invite(pool, 2, true, T0 + 100)], [owner, device(phone)]]),
      await playStopped([[owner, device(tablet, "bound", "drive", { until: String(T0 + 3600) })], [owner, later()]]),
    ];
    expect([
      batch.entries.map((i) => readBody(i.entry.body).kind), sealEpoch(batch.state, T0 + 7201), lapsedRemovals(batch.state, T0 + 7201), await why(batch.state, T0 + 7201),
      half.state.epoch, sealEpoch(half.state, T0 + 7201), await why(half.state, T0 + 7201), lapsedRemovals(half.state, T0 + 7201),
      inviteRefusal(seen2, pool.key), lapsedRemovals(seen2, 0), await why(seen2, 0), lapsedRemovals(state, T0 + 3600), lapsedRemovals(stopped, T0 + 3600),
    ]).toEqual([["remove", "remove", "epoch"], { epoch: 1, opens: OPENS(1) }, [], "epoch_not_needed", 1, null, "epoch_no_use", [{ kind: "remove", ends: pool.key }], "invite_expired", [{ kind: "remove", ends: pool.key }], "epoch_no_use", [{ kind: "remove", ends: tablet.key }], []]);
  });
  test("the returned footing hashes the entry that was signed, whatever the caller does to its bytes meanwhile", async () => {
    const [state, bytes, namesBuf, ownBuf, invited, m1, line] = [await playState([]), new Uint8Array(SEALED_MIN_BYTES), new Uint8Array(SEALED_MIN_BYTES), new Uint8Array(SEALED_MIN_BYTES), await playState([[owner, invite(pool, 2)]]), await machine(1), await lineOf(pool)];
    const [pEntry, pGen, pJoin] = [
      signListEntry(state, inviteKind(pool, { auto: false, sealed: { epoch: 0, bytes } }), signer(owner), T0 + 60),
      signGenesis({ ...genOpts, sealed: { epoch: 0, bytes: namesBuf } }, signer(owner), T0),
      joinEntry(line, { key: m1.key, privateKey: m1.pair.privateKey, enc: m1.enc, endpoint: E(1) }, invited, T0 + 120, { epoch: 0, bytes: ownBuf }),
    ];
    bytes[0] = namesBuf[0] = ownBuf[0] = 1;
    const [entry, genW, joined] = [await pEntry, await pGen, await pJoin];
    const shifty = { key: line.key, list: line.list, signJoin: async (body: EntryBody) => await line.signJoin({ ...body, issued_at: body.issued_at + 1 }) };
    expect([
      entry.state.footing.hash, (await replayList([(await first()).text, entry.text], 1, { saved: null })).member?.state,
      genW.state.list, genW.state.footing.hash, joined.state.footing.hash,
      await joinEntry(shifty, { key: m1.key, privateKey: m1.pair.privateKey, enc: m1.enc, endpoint: E(1) }, invited, T0 + 120, null).then(() => "signed", whyNot),
    ]).toEqual([entryHash(entry.entry.body), entry.state, entryHash(genW.entry.body), entryHash(genW.entry.body), entryHash(joined.entry.body), "not written"]);
  });
  test("a member that is behind signs nobody in: it writes a removal and the epoch after it, and nothing else (`behind`)", async () => {
    const [m2, m3] = [await machine(2), await machine(3)];
    const steps: Step[] = [[owner, carriedPc(1)], [owner, carried(late)], [owner, device(phone)], [owner, invite(pool, 3)], [owner, later()], [pool, join(2)]];
    const [played, reads] = [await play(steps), await playState(steps, 2)];
    const behind = played.state;
    const reused = await pcKind(m2, 1);
    expect([behind.behind, reads.behind, said((await takeEntry(behind, (await next(at(played.links, 6), owner, await pc(m2, 1))).held)).outcome), await written(reads, reused), await written(behind, reused)])
      .toEqual([5, null, "counts", "no_effect key_reused", "behind"]);
    for (const kind of [await deviceKind(tablet), await pcKind(desk, 1), await pcKind(desk, 7), inviteKind(pool2), { kind: "carried", key: tablet.key, role: "drive", sealed: SEAL }, { kind: "carried", endpoint: E(8), sealed: SEAL }] as ListKind[]) {
      expect({ kind: kind.kind, why: await written(behind, kind) }).toEqual({ kind: kind.kind, why: "behind" });
    }
    const batch = await signListEntries(behind, [{ kind: "remove", ends: phone.key }, epochKind], signer(owner), T0 + 600);
    const joining = { key: m3.key, privateKey: m3.pair.privateKey, enc: m3.enc, endpoint: E(3) };
    const turned: string[] = [];
    for (const turnsAfter of [0, 1, 2, 3]) {
      let asked = 0;
      const shifty = { ...reused, get kind() { asked++; return asked <= turnsAfter ? "remove" : "pc"; } } as unknown as ListKind;
      turned.push(await signListEntry(behind, shifty, signer(owner), T0 + 600).then((e) => `signed a ${readBody(e.entry.body).kind}`, (e: unknown) => (e instanceof ListKindError ? e.code : whyNot(e))));
    }
    const stopped = (await takeEntry(behind, (await next(at(played.links, 6), stranger, later())).held)).state;
    expect([
      await written(behind, { kind: "card", enc: late.enc }, late), await written(behind, epochKind(behind)),
      await written(behind, { kind: "remove", ends: phone.key }), await written(behind, { kind: "remove", endpoint: E(1) }),
      batch.entries.map((i) => readBody(i.entry.body).kind), batch.state.epoch, batch.state.behind,
      await signListEntries(behind, [{ kind: "remove", ends: phone.key }, await deviceKind(tablet)], signer(owner), T0 + 600).then(() => "signed", whyNot),
      await joinEntry(await lineOf(pool), joining, behind, T0 + 600, null).then(() => "signed", whyNot),
      await joinEntry(await lineOf(pool), joining, reads, T0 + 600, null).then(() => "signed", whyNot),
      turned, stopped.needs_replay === undefined, await written(stopped, { kind: "remove", ends: phone.key }),
    ]).toEqual(["behind", "epoch_not_needed", "signed", "signed", ["remove", "epoch"], 1, 5, "behind", "behind", "signed", ["behind", "entry_invalid", "signed a remove", "signed a remove"], false, "not written"]);
  });
  test("a writer that is stopped for a replay writes nothing, and a private key that is not the signer's signs nothing that leaves", async () => {
    const { stopped } = await playStopped([[owner, later()]]);
    expect(await refusal(stopped, await deviceKind(phone))).toBe("not written");
    await expect(signListEntry(await playState([]), await deviceKind(phone), { key: owner.key, privateKey: other.pair.privateKey }, T0 + 60)).rejects.toThrow(ListWriteError);
  });
  test("a PC that joined is put out in one batch: its relay key, the invite it joined with while that still lets a PC in, and the next epoch", async () => {
    const played = await play([[owner, invite(pool, 3)], [pool, join(1)], [owner, pc(desk, 2)]]);
    const { state } = played;
    expect([pcRemoval(state, E(1)), pcRemoval(state, E(2)), pcRemoval(state, E(9))]).toEqual([[{ kind: "remove", endpoint: E(1) }, { kind: "remove", ends: pool.key }], [{ kind: "remove", ends: desk.key }], []]);
    const batch = await signListEntries(state, [
      ...pcRemoval(state, E(1)),
      (after) => { expect(wrapKeys(after, T0)).toEqual([owner.enc, desk.enc]); return { kind: "epoch", epoch: after.epoch, opens: OPENS(1), link: LINK(1) }; },
    ], signer(owner), T0 + 600);
    const shown = await shownList(copyOf(played), { after: 3, entries: batch.entries.map((i) => i.text), head: { seq: 6, hash: entryHash(at(batch.entries, 2).entry.body) } });
    expect([
      batch.entries.map((i) => readBody(i.entry.body).seq), tookSaid(shown), shown.member.state,
      holdsPc(batch.state, E(1)), inviteRefusal(batch.state, pool.key), batch.state.epoch, sealEpoch(batch.state, T0),
      pcRemoval(await playState([[owner, invite(pool, 1)], [pool, join(1)]]), E(1)),
    ]).toEqual([[4, 5, 6], ["counts", "counts", "counts"], batch.state, false, "invite_revoked", 1, { epoch: 1, opens: OPENS(1) }, [{ kind: "remove", endpoint: E(1) }]]);
    await expect(signListEntries(state, [{ kind: "remove", endpoint: E(1) }, { kind: "remove", endpoint: E(1) }], signer(owner), T0 + 600)).rejects.toThrow(ListWriteError);
  });

  const allActors = [owner, phone, tablet, desk, tower, pool, pool2, plain, late, stranger, other];

  test("over generated histories of honest writers, of whom one is behind, a member that is behind holds exactly the PCs it held that a member reading everything still holds", async () => {
    let [promoted, removals, byBehind, refusedBehind, spentUnseen] = [0, 0, 0, 0, 0];
    for (let seed = 61; seed <= 84; seed++) {
      const { random, pick } = picker(seed);
      const genesis2 = await signGenesis(genOpts, signer(owner), T0, 2);
      const held = (entry: { readonly body: Uint8Array; readonly signature: Uint8Array }): HeldEntry => ({ entry, body: readBody(entry.body), hash: entryHash(entry.body), list: genesis2.state.list });
      let [full, behind] = [genesis2.state, firstListState(held(genesis2.entry), 1)];
      const place = async (entry: { readonly body: Uint8Array; readonly signature: Uint8Array }) => {
        const outcome = await takeEntry(full, held(entry));
        full = outcome.state;
        behind = (await takeEntry(behind, held(entry))).state;
        return said(outcome.outcome);
      };
      for (const kind of [{ kind: "carried", endpoint: E(1), sealed: SEAL }, { kind: "carried", endpoint: E(2), sealed: SEAL }, { kind: "carried", endpoint: E(3), sealed: SEAL }, { kind: "carried", key: phone.key, role: "drive", sealed: SEAL }, inviteKind(pool)] as ListKind[]) {
        await place((await signListEntry(full, kind, signer(owner), T0 + 30)).entry);
      }
      const fallsBehindAt = Math.floor(random() * 6);
      for (let step = 0; step < 70; step++) {
        const issued = T0 + 60 * (step + 1);
        const signers = allActors.filter((k) => signerPower(full, k.key) !== null);
        if (signers.length === 0) break;
        if (step === fallsBehindAt) {
          const by = signers.find((k) => signerPower(full, k.key) === "full");
          if (by === undefined) break;
          await place(await signEntry({ ...bodyOf(later(), by, { seq: full.footing.seq + 1, list: full.list, prev: full.footing.hash }), issued_at: issued }, by.pair.privateKey));
          continue;
        }
        const [by, about, n, writer] = [pick(signers), pick(allActors), 1 + Math.floor(random() * 6), random() < 0.4 ? behind : full];
        const namesVal: Sealed | null = sealEpoch(writer, issued) === null ? null : { epoch: writer.epoch, bytes: SEALED };
        const power: SignerPower = random() < 0.3 ? "bound" : "full";
        const pcM = async (): Promise<ListKind> => ({ kind: "pc", key: about.key, endpoint: E(n), enc: about.enc, card: await card(about, E(n), { list: full.list }), sealed: namesVal });
        const kinds: (() => Promise<ListKind> | ListKind)[] = [
          async () => deviceKind(about, { power, card: await card(about, null, { list: full.list }), sealed: namesVal }),
          pcM, pcM,
          () => ({ kind: "invite", key: about.key, exp: EXP, uses: 1 + Math.floor(random() * 2), auto: true, sealed: namesVal }),
          async () => ({ kind: "join", endpoint: E(n), pc: about.key, enc: about.enc, card: await card(about, E(n), { list: full.list, invite: by.key }), sealed: namesVal }),
          () => ({ kind: "remove", ends: about.key }), () => ({ kind: "remove", endpoint: E(n) }), () => ({ kind: "remove", endpoint: E(n) }),
          () => epochKind(writer),
        ];
        const kind = await pick(kinds)();
        const w = await tryWrite(writer, kind, by, issued, () => { refusedBehind++; });
        if (w === null) continue;
        const [before, where, wasBehind] = [behind, `seed ${seed} step ${step} ${by.name} ${kind.kind}${writer === behind ? " by the member of level 1" : ""}`, writer === behind && behind.behind !== null];
        expect({ where, told: await place(w.entry), same: JSON.stringify(writer === before ? behind : full) === JSON.stringify(w.state) }).toEqual({ where, told: "counts", same: true });
        if (wasBehind) { byBehind++; expect({ where, kind: kind.kind === "remove" || kind.kind === "epoch" }).toEqual({ where, kind: true }); }
        if (kind.kind === "remove") removals++;
        for (const key of wrapKeys(behind, issued)) expect({ where, key: key.slice(-8), wrapped: wrapKeys(full, issued).includes(key) }).toEqual({ where, key: key.slice(-8), wrapped: true });
        if (Object.keys(behind.invites).some((k) => inviteRefusal(behind, k) === null && inviteRefusal(full, k) === "invite_spent")) spentUnseen++;
        if (behind.behind !== null && kind.kind === "pc" && before.pcs[kind.endpoint] !== undefined && behind.pcs[kind.endpoint]?.how === "added") promoted++;
        for (const ep of Object.keys(behind.pcs)) expect({ where, endpoint: pcName(ep), held: holdsPc(behind, ep) }).toEqual({ where, endpoint: pcName(ep), held: holdsPc(full, ep) });
        for (const ep of Object.keys(full.pcs)) if (holdsPc(behind, ep)) expect({ where, endpoint: pcName(ep), held: holdsPc(full, ep) }).toEqual({ where, endpoint: pcName(ep), held: true });
        if (behind.behind !== null) for (const [ep, r] of Object.entries(full.pcs)) if (before.pcs[ep] === undefined && behind.pcs[ep] === undefined) expect({ where, endpoint: pcName(ep), since: r.seq >= behind.behind }).toEqual({ where, endpoint: pcName(ep), since: true });
      }
    }
    expect([promoted > 5, removals > 30, byBehind > 20, refusedBehind > 50, spentUnseen > 3]).toEqual([true, true, true, true, true]);
  }, 120_000);

  test("over generated histories of honest writers, no key is ever a signer with no name", async () => {
    let total = 0;
    for (let seed = 41; seed <= 50; seed++) {
      const { random, pick } = picker(seed);
      let state = (await signGenesis(genOpts, signer(owner), T0)).state;
      for (let step = 0; step < 150; step++) {
        const signers = allActors.filter((k) => signerPower(state, k.key) !== null);
        if (signers.length === 0) break;
        const [by, about, n] = [pick(signers), pick(allActors), 1 + Math.floor(random() * 6)];
        const namesVal: Sealed | null = sealEpoch(state, T0 + 60 * (step + 1)) === null ? null : { epoch: state.epoch, bytes: SEALED };
        const power: SignerPower = random() < 0.3 ? "bound" : "full";
        const kinds: (() => Promise<ListKind> | ListKind)[] = [
          () => deviceKind(about, { power, role: power === "bound" && random() < 0.5 ? "watch" : "drive", until: power === "bound" && random() < 0.5 ? T0 + 86400 : null, sealed: namesVal, rotates: random() < 0.1 }),
          () => pcKind(about, n, { sealed: namesVal }),
          () => ({ kind: "invite", key: about.key, exp: EXP, uses: 1 + Math.floor(random() * 2), auto: random() < 0.7, sealed: namesVal }),
          async () => ({ kind: "join", endpoint: E(n), pc: about.key, enc: about.enc, card: await card(about, E(n), { invite: by.key }), sealed: namesVal }),
          () => ({ kind: "remove", ends: about.key }), () => ({ kind: "remove", endpoint: E(n) }),
          () => ({ kind: "carried", key: about.key, role: "drive", sealed: namesVal }), () => ({ kind: "carried", endpoint: E(n), sealed: namesVal }),
          () => ({ kind: "card", enc: by.enc }), () => epochKind(state),
        ];
        const result = await tryWrite(state, await pick(kinds)(), by, T0 + 60 * (step + 1));
        if (result === null) continue;
        total++;
        state = result.state;
        expect({ seed, step, nameless: Object.values(state.signers).filter((r) => r.as === null).length, listed: listView(state).signers }).toEqual({ seed, step, nameless: 0, listed: [] });
      }
    }
    expect(total).toBeGreaterThan(100);
  }, 120_000);
});

describe("what a caller reads from a state", () => {
  test("the time a caller judges by is the latest of its own clock, the time it last saved and the list's own time", async () => {
    const { links, state } = await play([[owner, device(tablet, "bound", "drive", { until: String(T0 + 3600) })]]);
    const after = (await takeEntry(state, (await atTime(at(links, 1), owner, opening(0), T0 + 4000)).held)).state;
    expect([
      listClock(state, T0 + 500, null), listClock(state, T0 + 500, T0 + 900), listClock(state, 0, null), listClock(state, 0, T0 + 10),
      admitsDevice(state, tablet.key, listClock(state, 0, T0 + 3599)), admitsDevice(state, tablet.key, listClock(state, 0, T0 + 3600)),
      after.full_at, admitsDevice(after, tablet.key, 0), wrapKeys(after, 0), sealEpoch(after, 0),
    ]).toEqual([T0 + 500, T0 + 900, T0 + 60, T0 + 60, "drive", null, T0 + 4000, null, [owner.enc], null]);
  });
  test("a member that is stopped for a replay answers for nobody: no invite is open to it, and it lists nothing", async () => {
    const { state, stopped } = await playStopped([[owner, invite(pool)], [owner, later()]]);
    expect([inviteRefusal(state, pool.key), inviteRefusal(stopped, pool.key), readProofRefusal(stopped, { key: pool.key, list: LIST, after: null, at: T0 }), pcRemoval(stopped, E(1))])
      .toEqual([null, "invite_unknown", "invite_unknown", []]);
  });
  test("a PC lets a device in while its key is a signer and before its until, as what its role says", async () => {
    const state = await playState([[owner, device(phone, "bound", "watch")], [owner, device(tablet, "bound", "drive", { until: String(T0 + 86400) })], [owner, pc(desk, 1)], [owner, invite(pool)], [owner, device(late)], [owner, remove(late)]]);
    expect([admitsDevice(state, owner.key, T0), admitsDevice(state, phone.key, T0), admitsDevice(state, tablet.key, T0 + 86399), admitsDevice(state, tablet.key, T0 + 86400), admitsDevice(state, tablet.key, T0 + 90000), signerPower(state, tablet.key)])
      .toEqual(["drive", "watch", "drive", null, null, "bound"]);
    for (const key of [desk, pool, late, stranger]) expect(admitsDevice(state, key.key, T0)).toBeNull();
  });
  test("the devices, the PCs and the invites, each in the order it came in, those that are out among them", async () => {
    const state = await playState([[owner, carriedPc(3)], [owner, pc(desk, 1)], [owner, device(phone)], [owner, invite(pool, 1)], [pool, join(2)], [owner, remove(phone)], [owner, invite(plain, 1, false)]]);
    const view = listView(state);
    expect([
      view.stopped, view.signers,
      view.devices.map((r) => [who(r.key), r.power, r.role, r.seq, who(r.by), r.ended]),
      view.pcs.map((r) => [pcName(r.endpoint), r.how, r.allows, r.seq]),
      view.invites.map((r) => [who(r.key), r.joins, r.uses, r.auto, r.refusal]),
      holdsPc(state, E(1)), holdsPc(state, E(2)), holdsPc(state, E(3)), holdsPc(state, E(4)),
    ]).toEqual([
      false, [], [["owner", "full", "drive", 0, "owner", null], ["phone", "full", "drive", 3, "owner", 6]],
      [["e3", "carried", false, 1], ["e1", "added", true, 2], ["e2", "joined", false, 5]],
      [["pool", 1, 1, true, "invite_spent"], ["plain", 0, 1, false, null]], true, true, true, false,
    ]);
  });
  test("a PC that was put out allows nobody and is not in", async () => {
    const state = await playState([[owner, pc(desk, 1)], [owner, remove(desk)]]);
    expect([listView(state).pcs.map((r) => [r.allows, r.removed]), holdsPc(state, E(1))]).toEqual([[[false, 2]], false]);
  });
});

describe("a member that is behind", () => {
  const before = async (): Promise<Step[]> => [[owner, await device(phone)], [owner, invite(pool)], [pool, await join(1)], [owner, later()]];

  test("an entry that its kind's rule counts still counts, and the state takes nothing in: nobody new is let in", async () => {
    const { said: told, state } = await play([...(await before()), [owner, device(late)], [late, invite(pool2)], [pool, join(2)], [owner, pc(desk, 3)]]);
    expect([told.slice(3), seen(state), state.level, state.needs, state.behind]).toEqual([
      ["cannot_read", "counts", "counts", "counts", "counts"],
      { signers: { owner: OWNER, phone: "full device @1 by owner", pool: "bound invite @2 by owner", late: "full no name @5 by owner", pool2: "bound no name @6 by late", desk: "full no name @8 by owner" }, devices: { owner: "drive", phone: "drive" }, pcs: { e1: "joined machine1 @3 with pool" }, invites: { pool: "1 of 5 auto" } },
      1, 2, 4,
    ]);
  });
  test("it keeps its devices and applies every removal, also one signed by a device added after it fell behind", async () => {
    const { said: told, state } = await play([...(await before()), [owner, device(late)], [late, removePc(1)], [late, remove(pool)], [phone, remove(owner)], [late, remove(phone)]]);
    expect([told.slice(4), seen(state)]).toEqual([
      new Array<string>(5).fill("counts"),
      { signers: { owner: `${OWNER} ended@8`, phone: "full device @1 by owner ended@9", pool: "bound invite @2 by owner ended@7", late: "full no name @5 by owner" }, devices: { owner: "drive", phone: "drive" }, pcs: { e1: "joined machine1 @3 with pool removed@6" }, invites: { pool: "1 of 5 auto" } },
    ]);
  });
  test("a carried PC that is in gets its keys from a member that is behind too, so both put it out by the same entry", async () => {
    const promoted: Step[] = [[owner, carriedPc(1)], [owner, later()], [owner, pc(desk, 1)]];
    const [behind, reads] = [await play(promoted), await play(promoted, 2)];
    expect([behind.said, behind.state.behind, seen(behind.state).pcs, seen(behind.state).signers.desk, behind.state.pc_keys, seen(reads.state).pcs])
      .toEqual([["counts", "cannot_read", "counts"], 2, { e1: "added desk @3" }, "full pc @3 by owner", { [desk.key]: E(1) }, seen(behind.state).pcs]);
    for (const level of [1, 2]) {
      const [byKey, byRelay, plainCarried] = [await play([...promoted, [owner, remove(desk)]], level), await play([...promoted, [owner, removePc(1)]], level), await play([[owner, carriedPc(1)], [owner, later()], [owner, removePc(1)]], level)];
      expect({ level, k: [byKey.said.at(-1), seen(byKey.state).pcs, holdsPc(byKey.state, E(1))], r: [byRelay.said.at(-1), holdsPc(byRelay.state, E(1))], p: [plainCarried.said.at(-1), holdsPc(plainCarried.state, E(1))] })
        .toEqual({ level, k: ["counts", { e1: "added desk @3 removed@4" }, false], r: ["no_effect ends_needed", true], p: ["counts", false] });
    }
    const [fresh, m1, joins, beforeBehind, invited] = [await playState([[owner, carriedPc(1)], [owner, later()], [owner, pc(desk, 2)], [owner, device(phone)]]), await machine(1), await play([[owner, invite(pool)], [owner, later()], [pool, join(1)]]), await playState([[owner, invite(pool)], [pool, join(1)], [owner, later()]]), await playState([[owner, carriedPc(1)], [owner, later()], [owner, invite(pool)]])];
    expect([seen(fresh).pcs, seen(fresh).signers.desk, seen(fresh).signers.phone, roundTrip(behind.state), joins.said.at(-1), seen(joins.state).pcs, roundTrip(beforeBehind), seen(invited).signers.pool])
      .toEqual([{ e1: "carried @1" }, "full no name @3 by owner", "full no name @4 by owner", behind.state, "counts", {}, beforeBehind, "bound no name @3 by owner"]);
    expect([
      mutated(fresh, (s) => { rowOf(s, "signers", phone.key).as = "device"; }),
      mutated(joins.state, (s) => { (s.pcs ?? {})[E(1)] = { how: "joined", key: m1.key, enc: m1.enc, seq: 3, invite: pool.key, removed: null }; pcKeys(s)[m1.key] = E(1); rowOf(s, "invites", pool.key).joins = 1; }),
      mutated(joins.state, (s) => { (s.pcs ?? {})[E(4)] = { how: "carried", key: null, enc: null, seq: 3, invite: null, removed: null }; }),
      mutated(invited, (s) => { rowOf(s, "signers", pool.key).as = "invite"; (s.invites ?? {})[pool.key] = { exp: EXP, uses: 5, joins: 0, auto: true }; }),
    ]).toEqual([null, null, null, null]);
    const refused: [string, (s: Loose) => void][] = [
      setR("the key's row has no name", "signers", desk.key, "as", null), setR("the key's row is a device's", "signers", desk.key, "as", "device"),
      ["the key's row is a PC's and no PC has the key", (s) => { delete s.pcs?.[E(1)]; delete s.pc_keys?.[desk.key]; }],
      ["the key names another relay key", (s) => { pcKeys(s)[desk.key] = E(2); }], ["the key names no relay key", (s) => { delete s.pc_keys?.[desk.key]; }],
      setR("the PC's row says it joined", "pcs", E(1), "how", "joined"),
      ["the PC's row says it was carried in there", (s) => { Object.assign(rowOf(s, "pcs", E(1)), { how: "carried", key: null, enc: null }); }],
      setR("the PC's row stands at another place than its key's", "pcs", E(1), "seq", 2),
    ];
    for (const [name, change] of refused) expect({ name, state: mutated(behind.state, change) }).toEqual({ name, state: null });
  });
  test("known limit: a member that is behind does not know the keys of PCs that joined after it fell behind", async () => {
    const steps: Step[] = [[owner, carriedPc(1)], [owner, invite(pool)], [owner, later()], [pool, join(2)], [owner, pc(await machine(2), 1)], [owner, removePc(1)]];
    const [reads, behind] = [await play(steps, 2), await play(steps)];
    expect([reads.said.slice(3), holdsPc(reads.state, E(1)), behind.said.slice(3), holdsPc(behind.state, E(1)), holdsPc((await replayList(behind.texts, 2, { saved: behind.state })).member?.state ?? behind.state, E(1))])
      .toEqual([["counts", "no_effect key_reused", "counts"], false, ["counts", "counts", "no_effect ends_needed"], true, false]);
  });
  test("the keys of a carried PC are the one thing a member that is behind takes in: every check of a pc still decides it", async () => {
    const start: Step[] = [[owner, carriedPc(1)], [owner, device(tablet, "bound")], [owner, later()]];
    const told = async (step: Step, more: readonly Step[] = []) => { const p = await play([...start, ...more, step]); return [p.said.at(-1), seen(p.state).pcs.e1]; };
    const checks: [Step, readonly Step[], [string, string]][] = [
      [[owner, pc(desk, 1)], [], ["counts", "added desk @4"]], [[tablet, pc(desk, 1)], [], ["passed_over signer_not_allowed", "carried @1"]],
      [[stranger, pc(desk, 1)], [], ["passed_over signer_unknown", "carried @1"]], [[owner, plus(await pc(desk, 1), { note: "x" })], [], ["no_effect entry_invalid", "carried @1"]],
      [[owner, plus(await pc(desk, 1), { card: await card(desk, E(2)) })], [], ["no_effect card_invalid", "carried @1"]], [[owner, plus(await pc(desk, 1), { epoch: "1" })], [], ["no_effect epoch_other", "carried @1"]],
      [[owner, pc(tablet, 1)], [], ["passed_over key_reused", "carried @1"]], [[owner, pc(desk, 1)], [[owner, removePc(1)]], ["no_effect endpoint_reused", "carried @1 removed@4"]],
      [[owner, pc(tower, 1)], [[owner, pc(desk, 1)]], ["no_effect endpoint_reused", "added desk @4"]],
    ];
    for (const [step, more, want] of checks) expect(await told(step, more)).toEqual(want);
    const fresh = await play([...start, [owner, pc(desk, 2)]]);
    expect([fresh.said.at(-1), seen(fresh.state).pcs, holdsPc(fresh.state, E(2))]).toEqual(["counts", { e1: "carried @1" }, false]);
  });
  test("a state that a higher level wrote is stopped only until this level's replay reaches its footing: the member is then behind, and lets nobody new in", async () => {
    const higher = await play([[owner, device(phone)], [owner, later()]], 2);
    const read = must(roundTrip(higher.state, 1), "the higher level's state does not read");
    expect([read.needs_replay, admitsDevice(read, phone.key, T0), listView(read).stopped]).toEqual([higher.state.footing, null, true]);
    const replayed = await replayList(higher.texts, 1, { saved: read });
    const state = must(replayed.member?.state);
    const [added, unplaced] = [await takeEntry(state, (await next(at(higher.links, 2), owner, await device(late))).held), await next(at(higher.links, 2), stranger, later())];
    const stopped = await replayList([...higher.texts, unplaced.text], 1, { saved: read });
    const again = await replayList([...higher.texts, unplaced.text], 1, { saved: stopped.member?.state ?? null });
    expect([
      replayed.stopped, replayed.stuck, state.needs_replay, state.level, state.behind, state.needs, tookSaid(replayed),
      admitsDevice(state, phone.key, T0), said(added.outcome), seen(added.state).signers.late, admitsDevice(added.state, late.key, T0),
      stopped.stopped, stopped.stuck, stopped.member?.state.needs_replay, stopped.member?.entries.length, again.stuck, again.member?.state.needs_replay,
    ]).toEqual([null, false, undefined, 1, 2, 2, ["counts", "counts", "cannot_read"], "drive", "counts", "full no name @3 by owner", null, { seq: 3, code: "needs_replay" }, true, { seq: 3, hash: unplaced.held.hash }, 3, true, { seq: 3, hash: unplaced.held.hash }]);
  });
  test("a carried device's card counts while the member is behind, and the member takes no encryption key from it", async () => {
    const { said: told, state } = await play([[owner, carried(phone)], [owner, later()], [phone, cardOf(phone)]]);
    expect([told, state.behind, state.devices[phone.key], wrapKeys(state, T0), (await playState([[owner, carried(phone)], [phone, cardOf(phone)]])).devices[phone.key]?.enc])
      .toEqual([["counts", "cannot_read", "counts"], 2, { role: "drive", until: null, enc: null, carried: true }, [owner.enc], phone.enc]);
  });
  test("with its level raised it replays to the full state", async () => {
    const lower = await play([...(await before()), [owner, device(late)], [late, invite(pool2)], [pool2, join(3, undefined, pool2)], [pool, join(2)], [late, removePc(1)]]);
    const raised = await replayList(lower.texts, 2, { saved: lower.state });
    expect([lower.said.slice(3), tookSaid(raised, 4), raised.member && seen(raised.member.state), raised.member?.state.level, raised.member?.state.needs, raised.member?.state.behind]).toEqual([
      ["cannot_read", "counts", "counts", "no_effect invite_unknown", "counts", "counts"],
      ["no_effect entry_invalid", "counts", "counts", "counts", "counts", "counts"],
      { signers: { owner: OWNER, phone: "full device @1 by owner", pool: "bound invite @2 by owner", late: "full device @5 by owner", pool2: "bound invite @6 by late" }, devices: { owner: "drive", phone: "drive", late: "drive" }, pcs: { e1: "joined machine1 @3 with pool removed@9", e3: "joined machine3 @7 with pool2", e2: "joined machine2 @8 with pool" }, invites: { pool: "2 of 5 auto", pool2: "1 of 5 auto" } },
      2, 2, null,
    ]);
  });
  test("an entry it cannot read does nothing of its kind, and adds and ends have applied; only a full signer's makes it behind", async () => {
    const [higher, ending] = [await play([[owner, { ...(await device(phone)), v: 2 }]]), await play([[owner, device(phone)], [owner, invite(pool)], [pool, later(2, { ends: pool })], [stranger, later()], [owner, device(tablet, "bound")]])];
    expect([higher.said, seen(higher.state).signers.phone, higher.state.behind, higher.state.needs, ending.said, seen(ending.state).signers.pool, seen(ending.state).signers.tablet, ending.state.behind])
      .toEqual([["cannot_read"], "full no name @1 by owner", 1, 2, ["counts", "counts", "cannot_read", "passed_over signer_unknown", "counts"], "bound invite @2 by owner ended@3", "bound device @5 by owner", null]);
  });
});

describe("a member from entry 0", () => {
  test("no entry, an entry 0 that does not hold, and one that is not the list it was given", async () => {
    const [forged, head] = [await first({ ...genesis(), signedWith: other }), await first()];
    expect([
      await replayList([], 1, { saved: null }), await replayList([forged.text], 1, { saved: null }),
      (await replayList([head.text], 1, { saved: null, given: "0".repeat(64) })).stopped, (await replayList([head.text], 1, { saved: null, given: LIST })).member?.state.list,
    ]).toEqual([{ member: null, took: [], stopped: null, stuck: false }, { member: null, took: [], stopped: { seq: 0, code: "signature_invalid" }, stuck: false }, { seq: 0, code: "list_mismatch" }, LIST]);
  });
  test("a member follows a list only when its entry 0 is a genesis it can read: anything else stops it at entry 0 with entry_invalid", async () => {
    const bads: Raw[] = [
      { kind: "device", own: {} }, less(genesis(), "enc"), less(genesis(), "sealed"), less(genesis(), "epoch"), less(genesis(), "epoch_opens"), plus(genesis()),
      plus(genesis(), { account: "a".repeat(65) }), plus(genesis(), { account: "" }), plus(genesis(), { epoch: "1" }), plus(genesis(), { epoch_opens: "x" }),
      { ...genesis(), v: 2 }, { kind: "later_kind" }, plus(genesis(), { sealed: new Uint8Array(SEALED_MIN_BYTES - 1) }),
    ];
    for (const raw of bads) {
      const head = await first(raw);
      expect(() => firstListState(head.held, 1)).toThrow(ListKindError);
      expect(await replayList([head.text, (await next(head, owner, await device(phone))).text], 1, { saved: null })).toEqual({ member: null, took: [], stopped: { seq: 0, code: "entry_invalid" }, stuck: false });
    }
  });
  test("it takes each entry it is given, entry 0 first, and stops at one that does not hold with what it took before", async () => {
    const { links, texts, states } = await play([[owner, device(phone)], [phone, invite(pool)]]);
    const forged = await next(at(links, 2), pool, { ...(await join(1)), signedWith: other });
    const replayed = await replayList([...texts, forged.text, (await next(forged, pool, await join(2))).text], 1, { saved: null });
    expect([replayed.stopped, replayed.member?.state, replayed.member?.entries.length, replayed.took.length]).toEqual([{ seq: 3, code: "signature_invalid" }, at(states, 2), 3, 3]);
  });
  test("a loose entry has no effect of its kind either, and is no footing", async () => {
    const { state, links, texts, said: told } = await play([[owner, invite(pool)], [stranger, device(stranger)], [stranger, pc(other, 7)], [stranger, carriedPc(8)]]);
    expect([told.slice(1), seen(state).signers, seen(state).pcs, state.footing, signingPlace({ entries: texts, state }, listHead({ entries: texts.slice(0, 2), state }))])
      .toEqual([["passed_over signer_unknown", "passed_over signer_unknown", "passed_over signer_unknown"], { owner: OWNER, pool: "bound invite @1 by owner" }, {}, { seq: 1, hash: at(links, 1).held.hash }, { list: LIST, prev: at(links, 1).held.hash, seq: 2 }]);
  });
  test("a replay is told the member's saved state and never gives a shorter history than that", async () => {
    const { texts, state } = await play([[owner, device(phone)], [phone, invite(pool)]]);
    expect((await replayList(texts, 1, { saved: state })).member?.state).toEqual(state);
    await expect(replayList(texts.slice(0, 2), 1, { saved: state })).rejects.toThrow(RangeError);
  });
});

describe("going back, on the signers' shownEntries", () => {
  test("padding of kinds that would let somebody in, and then the true list: its state is as if it had never seen the padding", async () => {
    const played = await play([[owner, invite(pool)]]);
    const head = at(played.links, 1);
    const p0 = await next(head, stranger, await device(stranger));
    const p1 = await next(p0, stranger, await join(9, stranger));
    const p2 = await next(p1, stranger, await pc(other, 8));
    const t0 = await next(head, pool, await join(1));
    const t1 = await next(t0, owner, await device(phone));
    const member = copyOf(played);
    const padded = await shownList(member, { after: 1, entries: [p0, p1, p2].map((i) => i.text), head: { seq: 4, hash: p2.held.hash } });
    const back = await shownList(padded.member, { after: 1, entries: [t0.text, t1.text], head: { seq: 3, hash: t1.held.hash } });
    const clean = must((await replayList([...member.entries, t0.text, t1.text], 1, { saved: null })).member);
    expect([
      tookSaid(padded), padded.member.state, padded.member.entries.length, padded.stopped, padded.asks_after,
      back.dropped_from, tookSaid(back), back.stopped, back.stuck, back.member.state, back.member.entries, listHead(back.member), seen(back.member.state),
    ]).toEqual([
      ["passed_over signer_unknown", "passed_over invite_unknown", "passed_over signer_unknown"], played.state, 5, null, null,
      2, ["counts", "counts"], null, false, clean.state, clean.entries, { seq: 3, hash: t1.held.hash },
      { signers: { owner: OWNER, pool: "bound invite @1 by owner", phone: "full device @3 by owner" }, devices: { owner: "drive", phone: "drive" }, pcs: { e1: "joined machine1 @2 with pool" }, invites: { pool: "1 of 5 auto" } },
    ]);
  });
  test("another history under its footing stops it, and it keeps its state; an entry that does not hold stops it there", async () => {
    const played = await play([[owner, invite(pool)], [pool, join(1)]]);
    const { links, state } = played;
    const member = copyOf(played);
    const [otherThree, forged, good] = [
      await next(await next(at(links, 1), pool, await join(2)), pool, await join(3)),
      await next(at(links, 2), pool, { ...(await join(2)), signedWith: other }),
      await next(at(links, 2), pool, await join(2)),
    ];
    const show1 = (e: Link) => shownList(member, { after: 2, entries: [e.text], head: { seq: 3, hash: e.held.hash } });
    const [stuck, stopped, went] = await Promise.all([show1(otherThree), show1(forged), show1(good)]);
    expect([stuck.stopped, stuck.stuck, stuck.member.state, stuck.took, stopped.stopped, stopped.stuck, stopped.member.state, tookSaid(went), seen(went.member.state).pcs])
      .toEqual([{ seq: 3, code: "chain_broken" }, true, state, [], { seq: 3, code: "signature_invalid" }, false, state, ["counts"], { e1: "joined machine1 @2 with pool", e2: "joined machine2 @3 with pool" }]);
  });
  test("a member that is behind stops at an entry it cannot place, keeps the stop, and answers for nobody until it replays", async () => {
    const played = await play([[owner, device(phone)], [owner, pc(desk, 1)], [owner, later()]]);
    const { links, state } = played;
    const entry = await next(at(links, 3), stranger, later());
    const shown = await shownList(copyOf(played), { after: 3, entries: [entry.text], head: { seq: 4, hash: entry.held.hash } });
    const stopped = shown.member.state;
    const replayed = await replayList(shown.member.entries, 1, { saved: stopped });
    expect([
      shown.stopped, shown.stuck, shown.took, stopped.needs_replay, admitsDevice(state, owner.key, T0), holdsPc(state, E(1)), listView(state).pcs.map((r) => r.allows),
      admitsDevice(stopped, owner.key, T0), holdsPc(stopped, E(1)), listView(stopped), wrapKeys(stopped, T0), sealEpoch(stopped, T0),
      said((await takeEntry(state, entry.held)).outcome), roundTrip(stopped), replayed.stuck, replayed.stopped, replayed.member?.state,
    ]).toEqual([
      { seq: 4, code: "needs_replay" }, true, [], { seq: 4, hash: entry.held.hash }, "drive", true, [true],
      null, false, { stopped: true, devices: [], pcs: [], invites: [], signers: [] }, [], null,
      "stops needs_replay", stopped, true, { seq: 4, code: "needs_replay" }, stopped,
    ]);
  });
});

describe("a saved state: plain data that can be stored and loaded", () => {
  let played: Promise<ListState> | null = null;
  const saved = (): Promise<ListState> => (played ??= playState([
    [owner, carried(late)], [owner, carriedPc(3)], [owner, device(phone)], [owner, device(tablet, "bound", "watch", { until: String(T0 + 86400) })],
    [owner, pc(desk, 1)], [owner, invite(pool, 2)], [pool, join(2)], [owner, invite(plain, 1, false)], [owner, remove(tablet)], [owner, opening(0)],
  ]));
  const changed = async (change: (s: Loose) => void): Promise<ListState | null> => mutated(await saved(), change);
  const epochRow = (s: Loose, epoch: number): Record<string, unknown> => must((s.epochs as unknown as Record<string, unknown>[])[epoch], `no epoch ${epoch}`);

  test("is JSON values only, and reads again as it was saved", async () => {
    const state = await saved();
    const text = JSON.stringify(state);
    const read = readListState(JSON.parse(text), 1);
    expect([read, JSON.stringify(read), Object.keys(state).sort(), state.account, state.carrying, state.full_at])
      .toEqual([state, text, ["account", "behind", "carrying", "devices", "epoch", "epochs", "footing", "full_at", "invites", "level", "list", "needs", "pc_keys", "pcs", "signers"], "TEST-ONLY-account", false, T0 + 600]);
  });
  test("anything that is no state of the signers, or lacks a part, is null", async () => {
    for (const value of [null, 1, "x", [], {}]) expect(readListState(value, 1)).toBeNull();
    for (const part of ["signers", "devices", "pcs", "pc_keys", "invites", "footing", "list", "epoch", "epochs", "account", "full_at", "carrying"]) expect(await changed((s) => { delete s[part]; })).toBeNull();
    for (const part of ["devices", "pcs", "pc_keys", "invites"]) expect(await changed((s) => { put(s, part, []); })).toBeNull();
    expect(await changed((s) => { put(s, "epochs", {}); })).toBeNull();
  });
  test("a state that does not agree with itself is null", async () => {
    const m2 = await machine(2);
    const rowBad: [string, string, string, string, unknown][] = [
      ["an as nobody is", "signers", phone.key, "as", "machine"], ["a first signer that is no device", "signers", owner.key, "as", null],
      ["a PC that is no full signer", "signers", tablet.key, "as", "pc"], ["an invite that is no bound signer", "signers", phone.key, "as", "invite"],
      ["a role nobody has", "devices", phone.key, "role", "admin"], ["an until that is no number", "devices", tablet.key, "until", "soon"],
      ["no encryption key on a device that was not carried", "devices", phone.key, "enc", null], ["an encryption key that is no key", "devices", phone.key, "enc", "x"],
      ["a how nobody is", "pcs", E(1), "how", "found"], ["a PC a person added whose key is no PC", "signers", desk.key, "as", null],
      ["a PC a person added that is out while its key is not", "pcs", E(1), "removed", 7], ["a PC a person added at another place than its key's", "pcs", E(1), "seq", 4],
      ["a PC that joined with no invite", "pcs", E(2), "invite", null], ["a PC that joined with a key that is no invite", "pcs", E(2), "invite", phone.key],
      ["a PC that joined before its invite was placed", "pcs", E(2), "seq", 4], ["a PC that joined with no key", "pcs", E(2), "key", null],
      ["a carried PC with a key", "pcs", E(3), "key", m2.key], ["a PC removed before it came in", "pcs", E(3), "removed", 2], ["a PC past the footing", "pcs", E(3), "seq", 99],
      ["joins that are not the PCs that joined", "invites", pool.key, "joins", 2], ["uses below its joins", "invites", pool.key, "uses", 0],
      ["uses past 256", "invites", pool.key, "uses", 257], ["an auto that is no boolean", "invites", pool.key, "auto", "1"], ["a join on an invite that needs a person", "invites", pool.key, "auto", false],
      ["a device of power full that watches", "devices", phone.key, "role", "watch"], ["a device of power full with an until", "devices", phone.key, "until", T0 + 9],
    ];
    const epBad: [string, number, string, unknown][] = [
      ["an epoch 0 that entry 0 did not open", 0, "seq", 1], ["an epoch 0 with a link", 0, "link", toBase64Url(LINK(1))],
      ["a later epoch with no link", 1, "link", null], ["a link of another length", 1, "link", toBase64Url(new Uint8Array(60))],
      ["an opening that is no hash", 1, "opens", "x"], ["an epoch opened past the footing", 1, "seq", 99], ["an epoch opened before the one before it", 1, "seq", 0],
    ];
    const topBad: [string, string, unknown][] = [
      ["an account that is no account's id", "account", "a b"], ["a time that is no number", "full_at", "now"],
      ["carrying still, in a list that holds more than what was carried in", "carrying", true], ["an epoch that is not the last one opened", "epoch", 0], ["no epoch at all", "epochs", []],
    ];
    const changes: [string, (s: Loose) => void][] = [
      ...rowBad.map(([n, p, k, f, v]) => setR(n, p, k, f, v)),
      ...epBad.map(([n, e, f, v]): [string, (s: Loose) => void] => [n, (s) => { epochRow(s, e)[f] = v; }]),
      ...topBad.map(([n, f, v]): [string, (s: Loose) => void] => [n, (s) => { put(s, f, v); }]),
      ["a signer's row with no as", (s) => { delete rowOf(s, "signers", phone.key).as; }], ["a device with no row among the devices", (s) => { delete s.devices?.[phone.key]; }],
      ["a device's row for a key that is no device", (s) => { (s.devices ?? {})[pool.key] = { role: "drive", until: null, enc: phone.enc, carried: false }; }],
      ["a relay key out of form", (s) => { (s.pcs ?? {}).e = rowOf(s, "pcs", E(1)); }], ["two PCs with one key", (s) => { (s.pcs ?? {})[E(9)] = { ...rowOf(s, "pcs", E(2)) }; }],
      ["a PC's key missing from pc_keys", (s) => { delete s.pc_keys?.[m2.key]; }], ["a pc_keys member for no PC", (s) => { pcKeys(s)[phone.key] = E(1); }],
      ["a pc_keys member at another relay key", (s) => { pcKeys(s)[m2.key] = E(1); }], ["an invite with no row among the invites", (s) => { delete s.invites?.[pool.key]; }],
      ["an invite's row for a key that is no invite", (s) => { (s.invites ?? {})[phone.key] = { exp: EXP, uses: 1, joins: 0, auto: true }; }],
      ["no account", (s) => { delete (s as Record<string, unknown>).account; }], ["no word on whether anybody may still be carried in", (s) => { delete (s as Record<string, unknown>).carrying; }],
      ["a device's row moved onto an invite's key", (s) => { (s.devices ?? {})[pool.key] = rowOf(s, "devices", phone.key); delete s.devices?.[phone.key]; }],
    ];
    for (const [name, change] of changes) expect({ name, state: await changed(change) }).toEqual({ name, state: null });
    expect(await changed(() => undefined)).toEqual(await saved());
  });
  test("an invite's uses cover the PCs that joined with it, and no two PCs stand at one place", async () => {
    const [m1, state, mixed] = [await machine(1), await playState([[owner, invite(pool, 2)], [pool, join(1)], [pool, join(2)]]), await playState([[owner, carriedPc(3)], [owner, invite(pool, 2)], [pool, join(1)]])];
    const off = offCurve(m1.key);
    expect([
      roundTrip(state), mutated(state, (s) => { rowOf(s, "invites", pool.key).uses = 1; }),
      mutated(state, (s) => { rowOf(s, "pcs", E(2)).seq = rowOf(s, "pcs", E(1)).seq; }),
      roundTrip(mixed), mutated(mixed, (s) => { rowOf(s, "pcs", E(1)).seq = 1; }),
      mutated(state, (s) => { rowOf(s, "pcs", E(1)).key = off; pcKeys(s)[off] = E(1); delete pcKeys(s)[m1.key]; }),
    ]).toEqual([state, null, null, mixed, null, null]);
  });
  test("the first device is entry 0's signer: it drives, has no until, was carried in by nobody and has its encryption key", async () => {
    const state = await playState([[owner, device(tablet, "bound", "watch", { until: String(T0 + 86400) })]]);
    for (const [name, patch] of [["it watches", { role: "watch" }], ["it has an until", { until: T0 + 9 }], ["it was carried in", { carried: true }], ["it was carried in and has no encryption key", { carried: true, enc: null }]] as const) {
      expect({ name, state: mutated(state, (s) => Object.assign(rowOf(s, "devices", owner.key), patch)) }).toEqual({ name, state: null });
    }
    expect(roundTrip(state)?.devices[tablet.key]).toEqual({ role: "watch", until: T0 + 86400, enc: tablet.enc, carried: false });
  });
  test("a PC joined while whoever placed its invite was a signer: a row that says it joined after that is no state", async () => {
    const state = await playState([[owner, device(phone)], [phone, invite(pool)], [pool, join(1)], [owner, remove(phone)]]);
    expect([roundTrip(state), mutated(state, (s) => { rowOf(s, "pcs", E(1)).seq = 4; })]).toEqual([state, null]);
  });
  test("a PC that a person added is a signer of power full: a bound signer with no name that a saved state calls a PC is no state", async () => {
    const [state, full] = [await playState([[owner, plus(await device(phone, "bound"), { role: "admin" })]]), await playState([[owner, plus(await device(phone), { role: "admin" })]])];
    const markPc = (s: Loose) => {
      rowOf(s, "signers", phone.key).as = "pc";
      (s.pcs ?? {})[E(9)] = { how: "added", key: phone.key, enc: phone.enc, seq: 1, invite: null, removed: null };
      pcKeys(s)[phone.key] = E(9);
    };
    expect([seen(state).signers.phone, mutated(state, markPc), mutated(full, markPc) !== null]).toEqual(["bound no name @1 by owner", null, true]);
  });
  test("while somebody may still be carried in, a saved state holds nothing but what the first signer carried in", async () => {
    const [state, closed] = [await playState([[owner, carried(phone)], [owner, carriedPc(1)]]), await playState([[owner, carried(phone)], [owner, device(late)]])];
    expect([state.carrying, roundTrip(state), closed.carrying, roundTrip(closed), mutated(closed, (s) => put(s, "carrying", true))]).toEqual([true, state, false, closed, null]);
  });
  test("carrying cannot already be closed at footing zero: no entry has closed it", async () => {
    const [state, loose, used, one] = [await playState([]), await playState([[stranger, device(late)]]), await playState([[owner, device(phone)]]), await next(await first(), owner, carried(phone))];
    expect([
      roundTrip(state), mutated(state, (s) => put(s, "carrying", false)),
      said((await takeEntry({ ...state, carrying: false }, one.held)).outcome), said((await takeEntry(state, one.held)).outcome),
      loose.footing.seq, loose.carrying, roundTrip(loose), used.footing.seq, used.carrying, roundTrip(used),
    ]).toEqual([state, null, "no_effect carried_late", "counts", 0, true, loose, 1, false, used]);
  });
  test("behind: while it is behind it lets nobody new in, so no named row stands at or past that place", async () => {
    const state = await playState([[owner, device(phone)], [owner, later()], [owner, device(late)]]);
    expect([state.behind, seen(state).signers.late, roundTrip(state), mutated(state, (s) => { rowOf(s, "signers", late.key).as = "device"; (s.devices ?? {})[late.key] = { role: "drive", until: null, enc: late.enc, carried: false }; })])
      .toEqual([2, "full no name @3 by owner", state, null]);
  });
  test("a state that a higher level wrote is read back stopped at its footing", async () => {
    const higher = must((await replayList((await play([[owner, device(phone)]])).texts, 2, { saved: null })).member?.state);
    const read = roundTrip(higher, 1);
    expect([read?.needs_replay, read === null ? null : admitsDevice(read, phone.key, T0)]).toEqual([higher.footing, null]);
  });
});

describe("writing an entry of one of the kinds (kindBody)", () => {
  const place: EntryPlace = { issued_at: T0 + 60, list: LIST, prev: LIST, seq: 1, signer: owner.key };

  test("each kind is written at v 1 with exactly its fields, and reads again as it was given", async () => {
    const m1 = await machine(1);
    const kinds: ListKind[] = [
      await deviceKind(phone), await deviceKind(tablet, { power: "bound", role: "watch", until: T0 + 86400, sealed: { epoch: 3, bytes: SEALED } }),
      await deviceKind(late, { sealed: null, rotates: true }), await pcKind(desk, 1), await pcKind(desk, 1, { sealed: null }),
      inviteKind(pool, { uses: 5 }), inviteKind(plain, { auto: false, sealed: null }),
      { kind: "join", endpoint: E(1), pc: m1.key, enc: m1.enc, card: await card(m1, E(1)), sealed: SEAL },
      { kind: "join", endpoint: E(1), pc: m1.key, enc: m1.enc, card: await card(m1, E(1)), sealed: null },
      { kind: "remove", ends: phone.key }, { kind: "remove", endpoint: E(1) },
      { kind: "carried", key: phone.key, role: "drive", sealed: SEAL }, { kind: "carried", endpoint: E(1), sealed: null },
      { kind: "card", enc: owner.enc }, { kind: "epoch", epoch: 0, opens: OPENS(1), link: LINK(1) },
    ];
    for (const kind of kinds) {
      const body = kindBody(place, kind);
      expect([body.kind, body.v, body.seq, body.signer, readKind(body), readKind(readBody((await signEntry(body, owner.pair.privateKey)).body))]).toEqual([kind.kind, 1, 1, owner.key, kind, kind]);
    }
    const first0 = kindBody({ issued_at: T0, list: "", prev: "", seq: 0, signer: owner.key }, genOpts);
    expect([entryHash((await signEntry(first0, owner.pair.privateKey)).body), kindBody(place, at(kinds, 2)).ends]).toEqual([LIST, owner.key]);
  });
  test("the fields of an entry as it is signed, in their order", async () => {
    const entry = await signEntry(kindBody(place, await pcKind(desk, 1)), owner.pair.privateKey);
    expect(readFields(entry.body).map((i) => i.name)).toEqual(["adds", "card", "enc", "endpoint", "epoch", "issued_at", "kind", "list", "power", "prev", "sealed", "seq", "signer", "v"]);
  });
  test("what no member would read as that kind is refused as entry_invalid", async () => {
    const good = await card(phone);
    const dev = await deviceKind(phone, { card: good });
    const refused: ListKind[] = [
      { ...genOpts, account: "" }, { ...genOpts, enc: "x" }, { ...genOpts, opens: "x" }, { ...genOpts, sealed: { epoch: 1, bytes: SEALED } },
      { ...dev, card: good.slice(1) }, { ...dev, role: "admin" as ListRole }, { ...dev, power: "bound", until: -1 }, { ...dev, until: T0 + 9 }, { ...dev, role: "watch" },
      { kind: "carried", key: phone.key, role: "watch" as "drive", sealed: SEAL },
      { ...dev, sealed: { epoch: 0, bytes: new Uint8Array(46) } }, { ...dev, sealed: { epoch: -1, bytes: SEALED } },
      { kind: "pc", key: desk.key, endpoint: "x", enc: desk.enc, card: good, sealed: SEAL },
      inviteKind(pool, { uses: 0 }), inviteKind(pool, { exp: T0 + 60 + INVITE_SECONDS_MAX + 1 }),
      { kind: "join", endpoint: E(1), pc: "x", enc: desk.enc, card: good, sealed: SEAL },
      { kind: "remove", endpoint: E(171).toUpperCase() }, { kind: "carried", endpoint: "x", sealed: SEAL }, { kind: "card", enc: "x" },
      { kind: "epoch", epoch: 0, opens: "x", link: LINK(1) }, { kind: "epoch", epoch: 0, opens: OPENS(1), link: new Uint8Array(60) },
    ];
    for (const kind of refused) expect(() => kindBody(place, kind)).toThrow(ListKindError);
  });
});

describe("the invite's proof for reading", () => {
  const proofOf = (more: Partial<ReadProof> = {}): ReadProof => ({ key: pool.key, list: LIST, after: null, at: T0 + 600, ...more });
  const signed = (values: Record<string, string>, by: Key = pool, prefix = LIST_READ_PREFIX) => signRaw(proofBytes(values, prefix), by);
  const fields = { after: "", at: String(T0 + 600), key: pool.key, list: LIST };

  test("the holder of the line makes it with the invite's key: one text as an entry is, a body ovis-list-read/1 with the fields after, at, key and list", async () => {
    const line = await lineOf(pool);
    for (const proof of [proofOf(), proofOf({ after: 7 }), proofOf({ after: 0 })]) {
      const text = await signReadProof(line, { after: proof.after, at: proof.at });
      expect([await checkReadProof(text), Buffer.from(entryFromText(text).body.subarray(0, 16)).toString()]).toEqual([proof, "ovis-list-read/1"]);
    }
    expect(await proofErr(await signed(fields))).toBeNull();
  });
  test("a proof whose form fails is proof_malformed, and one whose signature fails is signature_invalid, its form asked first", async () => {
    const { after: _after, ...noAfter } = fields;
    for (const text of [await signed(noAfter), await signed({ ...fields, note: "x" }), await signed({ ...fields, at: "" }), await signed({ ...fields, at: "01" }), await signed({ ...fields, after: "x" }),
      await signed({ ...fields, key: "x" }), await signed({ ...fields, list: "" }), await signed(fields, pool, "ovis-list/1"), "x", `${await signed(fields)}=`, await signed({ ...fields, at: "" }, other)]) {
      expect(await proofErr(text)).toBe("proof_malformed");
    }
    expect(await proofErr(await signed(fields, other))).toBe("signature_invalid");
    await expect(signReadProof(await lineOf(pool), { after: -1, at: T0 })).rejects.toThrow(ReadProofError);
    await expect(signReadProof(await lineOf(pool, null), { after: null, at: T0 })).rejects.toThrow(ReadProofError);
  });
  test("what the list holds of its invite, after its form and its signature: the first of invite_unknown, invite_revoked, invite_void, invite_spent", async () => {
    const { states } = await play([[owner, device(phone)], [phone, invite(pool, 1)], [pool, join(1)], [owner, remove(phone)], [pool, remove(pool)]]);
    const [open, spent, voided, revoked] = [at(states, 2), at(states, 3), at(states, 4), at(states, 5)];
    expect([readProofRefusal(open, proofOf()), readProofRefusal(open, proofOf({ list: "0".repeat(64) })), readProofRefusal(open, proofOf({ key: phone.key })), readProofRefusal(spent, proofOf()), readProofRefusal(voided, proofOf()), readProofRefusal(revoked, proofOf())])
      .toEqual([null, "invite_unknown", "invite_unknown", "invite_spent", "invite_void", "invite_revoked"]);
  });
});

describe("a PC joins with the line it was given", () => {
  const joining = async (n: number) => { const key = await machine(n); return { key: key.key, privateKey: key.pair.privateKey, enc: key.enc, endpoint: E(n) }; };

  test("the PC hands over its own keys: the join is built here on the state the PC read, signed by the line, and it counts", async () => {
    const [played, line, pc1] = [await play([[owner, invite(pool, 2)]]), await lineOf(pool), await joining(1)];
    const w = await joinEntry(line, pc1, played.state, T0 + 120, SEAL);
    const shown = await shownList(copyOf(played), { after: 1, entries: [w.text], head: { seq: 2, hash: entryHash(w.entry.body) } });
    const body = readBody(w.entry.body);
    const bare2 = await joinEntry(line, await joining(2), w.state, T0 + 180, null);
    expect([tookSaid(shown), seen(shown.member.state).pcs, shown.stopped, w.state, body.kind, body.signer, body.list, body.prev, body.seq, body.adds, body.ends])
      .toEqual([["counts"], { e1: "joined machine1 @2 with pool" }, null, shown.member.state, "join", pool.key, LIST, played.state.footing.hash, 2, undefined, undefined]);
    expect(readKind(body)).toMatchObject({ kind: "join", endpoint: E(1), pc: pc1.key, enc: pc1.enc, sealed: SEAL });
    expect(readKind(readBody(bare2.entry.body))).toMatchObject({ kind: "join", sealed: null });
  });
  test("the card in it is the PC's own, for this list, this relay key and this invite: no card comes from outside", async () => {
    const [state, line, pc1] = [await playState([[owner, invite(pool, 2)]]), await lineOf(pool), await joining(1)];
    const kind = readKind(readBody((await joinEntry(line, pc1, state, T0 + 120, null)).entry.body));
    if (kind === null || kind.kind !== "join") throw new Error("no join");
    expect(await cardHolds({ key: pc1.key, enc: pc1.enc, list: LIST, endpoint: E(1), invite: pool.key }, kind.card)).toBe(true);
    const refused = await joinEntry(line, { ...pc1, privateKey: other.pair.privateKey }, state, T0 + 120, null).then(() => null, (e: unknown) => e);
    expect(refused).toBeInstanceOf(ListWriteError);
    expect((refused as ListWriteError).outcome).toEqual({ outcome: "no_effect", code: "card_invalid" });
  });
  test("a join that would not count on the list as the PC read it is not signed: the invite is not open, or the relay key is taken", async () => {
    const line = await lineOf(pool);
    const outcome = async (steps: readonly Step[], n = 1, issued = T0 + 600) =>
      await joinEntry(line, await joining(n), await playState(steps), issued, null).then(() => "signed", (e: unknown) => (e instanceof ListWriteError && e.outcome !== null ? said(e.outcome) : String(e)));
    const cases: [Step[], string][] = [
      [[[owner, invite(pool, 1)]], "signed"], [[], "passed_over invite_unknown"],
      [[[owner, invite(pool, 1)], [pool, join(2)]], "no_effect invite_spent"], [[[owner, invite(pool, 1)], [owner, remove(pool)]], "passed_over invite_revoked"],
      [[[owner, invite(pool, 2, false)]], "no_effect invite_not_auto"], [[[owner, invite(pool, 2)], [pool, join(1)]], "no_effect endpoint_reused"],
      [[[owner, invite(pool, 2, true, T0 + 100)], [owner, device(phone)]], "no_effect invite_expired"],
    ];
    for (const [steps, want] of cases) expect(await outcome(steps)).toBe(want);
  });
  test("a line that names no list or another list joins by no entry, and values out of their form are refused", async () => {
    const [state, pc1] = [await playState([[owner, invite(pool, 2)]]), await joining(1)];
    for (const [line, pcInfo] of [[await lineOf(pool, null), pc1], [await lineOf(pool, "0".repeat(64)), pc1], [await lineOf(pool), { ...pc1, endpoint: "x" }], [await lineOf(pool), { ...pc1, enc: "x" }]] as const) {
      await expect(joinEntry(line, pcInfo, state, T0, null)).rejects.toThrow(ListKindError);
    }
  });
  test("the line signs no body but the join of its own key on its own list, which adds no key and ends none", async () => {
    const line = await lineOf(pool);
    const at1 = { seq: 1, list: LIST, prev: LIST };
    const good = bodyOf(await join(1), pool, at1);
    expect(await verifyBody(await line.signJoin(good), pool.key)).toBe(true);
    const refused: EntryBody[] = [
      { ...good, adds: { key: stranger.key, power: "full" } }, { ...good, adds: { key: stranger.key, power: "bound" } }, { ...good, ends: owner.key },
      { ...good, signer: owner.key }, { ...good, list: "0".repeat(64) }, { ...good, list: "", prev: "", seq: 0 }, { ...good, kind: "JOIN" },
      ...[await device(stranger), invite(stranger), remove(owner), opening(0), { kind: "later_kind" }].map((r) => bodyOf(r, pool, at1)),
    ];
    for (const body of refused) await expect(line.signJoin(body)).rejects.toThrow(JoinLineSignError);
    let reads = 0;
    const entry = await line.signJoin({ ...good, get kind() { reads++; return reads === 1 ? "join" : "device"; } }).catch((e: unknown) => e);
    if (!(entry instanceof Error)) expect(readBody((entry as { body: Uint8Array }).body).kind).toBe("join");
    await expect((await lineOf(pool, null)).signJoin({ ...good, list: "" })).rejects.toThrow(JoinLineSignError);
  });
  test("the line signs no proof for reading but that of its own key and its own list", async () => {
    const line = await lineOf(pool);
    const own = { after: "", at: String(T0), key: pool.key, list: LIST };
    expect((await line.signRead(proofBytes(own))).length).toBe(64);
    for (const bytes of [proofBytes({ ...own, key: owner.key }), proofBytes({ ...own, list: "0".repeat(64) }), proofBytes(own, "ovis-list/1"), proofBytes(own, "ovis-invite-redeem/1"), utf8ToBytes("ovis-list-read/1x"), new Uint8Array()]) {
      await expect(line.signRead(bytes)).rejects.toThrow(JoinLineSignError);
    }
    await expect((await lineOf(pool, null)).signRead(proofBytes({ ...own, list: "" }))).rejects.toThrow(JoinLineSignError);
  });
  test("the line signs only a proof for reading that its own checker reads: the four fields, each in its form", async () => {
    const line = await lineOf(pool);
    const own = { after: "", at: String(T0), key: pool.key, list: LIST };
    const { after: _a, ...noAfter } = own;
    const { at: _t, ...noAt } = own;
    const refused: Record<string, string>[] = [
      { key: pool.key, list: LIST }, noAfter, noAt, { ...own, note: "x" },
      ...["", "01", "x", "-1", "1".repeat(16), `\uFEFF${T0}`].map((atVal) => ({ ...own, at: atVal })),
      ...["x", "01", "-1", "\uFEFF", "\uFEFF7"].map((after) => ({ ...own, after })),
      { ...own, key: `\uFEFF${pool.key}` }, { ...own, list: `\uFEFF${LIST}` },
    ];
    for (const values of refused) {
      const bytes = proofBytes(values);
      const signed = await line.signRead(bytes).then((signature) => entryToText({ body: bytes, signature }), (e: unknown) => e);
      expect({ values, refused: signed instanceof JoinLineSignError, signCode: (signed as JoinLineSignError).code, checkCode: await proofErr(await signRaw(bytes)) })
        .toEqual({ values, refused: true, signCode: "not_signed", checkCode: "proof_malformed" });
    }
    await expect(line.signRead(writeFieldsUnder(LIST_READ_PREFIX, fieldsOf({ after: Uint8Array.of(0xff), at: String(T0), key: pool.key, list: LIST }, true)))).rejects.toThrow(JoinLineSignError);
    for (const values of [own, { ...own, after: "0" }, { ...own, after: "7" }, { ...own, at: "0" }, { ...own, at: "9".repeat(15) }]) {
      const bytes = proofBytes(values);
      expect((await checkReadProof(entryToText({ body: bytes, signature: await line.signRead(bytes) }))).key).toBe(pool.key);
    }
  });
});

describe("over generated histories", () => {
  const actors = [owner, phone, tablet, desk, tower, pool, pool2, plain, late];
  const outsiders = [stranger, other];
  const membership = (state: ListState) => ({
    signers: Object.entries(state.signers).filter(([k]) => signerPower(state, k) !== null).map(([k, r]) => `${who(k)} ${r.power} ${r.as}`).sort(),
    devices: Object.keys(state.devices).filter((k) => admitsDevice(state, k, T0) !== null).map((k) => `${who(k)} ${admitsDevice(state, k, T0)}`).sort(),
    pcs: Object.keys(state.pcs).filter((ep) => holdsPc(state, ep)).map((ep) => `${pcName(ep)} ${state.pcs[ep]?.how} ${who(state.pcs[ep]?.key ?? null)}`).sort(),
    invites: Object.keys(state.invites).filter((k) => inviteRefusal(state, k) === null).map(who).sort(),
  });
  async function anyEntry(random: () => number, state: ListState): Promise<Step> {
    const pick = <Item>(items: readonly Item[]): Item => at(items, Math.floor(random() * items.length));
    const everyone = [...actors, ...outsiders];
    const insiders = everyone.filter((k) => signerPower(state, k.key) !== null);
    const [by, about, n] = [insiders.length > 0 && random() < 0.6 ? pick(insiders) : pick(random() < 0.15 ? outsiders : everyone), pick(everyone), 1 + Math.floor(random() * 12)];
    const power: SignerPower = random() < 0.25 ? "bound" : "full";
    sealedUnder = random() < 0.9 ? state.epoch : state.epoch + 1;
    if (state.carrying && random() < 0.6) {
      const made = random() < 0.5 ? carried(about) : carriedPc(n);
      sealedUnder = 0;
      return [owner, made];
    }
    const makers: (() => Promise<Raw> | Raw)[] = [
      () => opening(random() < 0.8 ? state.epoch : state.epoch + 1),
      async () => bare(await device(about, power)),
      () => device(about, power, (power === "bound" || random() < 0.1) && random() < 0.5 ? "watch" : "drive", (power === "bound" || random() < 0.1) && random() < 0.5 ? { until: String(T0 + 86400) } : {}),
      () => pc(about, n),
      () => invite(about, 1 + Math.floor(random() * 3), random() < 0.7, random() < 0.3 ? T0 + 60 * (state.footing.seq + 4) : EXP),
      async () => join(n, random() < 0.5 ? await machine(n) : about, random() < 0.8 ? by : about),
      () => remove(about), () => removePc(n), () => carried(about), () => carriedPc(n), () => cardOf(about),
      async () => ({ ...(await device(about)), ends: by }), async () => plus(await device(about), { card: await card(other) }),
      () => ({ kind: "later_kind", adds: [about, power] }), () => ({ kind: "later_kind", ends: about }),
    ];
    const made = state.signers[by.key]?.as === "invite" && random() < 0.6 ? join(n, undefined, by) : random() < 0.05 ? remove(by) : pick(makers)();
    return [by, await Promise.resolve(made).finally(() => { sealedUnder = 0; })];
  }

  test("nobody comes in but by a full signer's entry, or by the join of an open invite that a full signer placed; a bound key changes nothing but its own end; out is out", async () => {
    const happened = new Map<string, number>();
    for (let seed = 1; seed <= 30; seed++) {
      const random = seeded(seed);
      let head = await first();
      let state = firstListState(head.held, 1);
      const out = { keys: new Set<string>(), endpoints: new Set<string>(), pcKeys: new Set<string>() };
      for (let step = 0; step < 70; step++) {
        const [by, raw] = await anyEntry(random, state);
        const [before, power, was] = [state, signerPower(state, by.key), membership(state)];
        head = await next(head, by, await raw);
        const result = await taken(before, head.held);
        state = result.state;
        const [now, where, word, body] = [membership(state), `seed ${seed} step ${step} ${by.name} ${(await raw).kind} ${said(result.outcome)}`, `${power ?? "nobody"}: ${(await raw).kind} ${said(result.outcome)}`, head.held.body];
        happened.set(word, (happened.get(word) ?? 0) + 1);
        const came = (part: keyof typeof now) => now[part].filter((i) => !was[part].includes(i));
        const left = (part: keyof typeof now) => was[part].filter((i) => !now[part].includes(i));
        if (power === null) {
          expect({ where, now, epoch: state.epoch, footing: state.footing }).toEqual({ where, now: was, epoch: before.epoch, footing: before.footing });
        } else if (power === "bound") {
          const joined = body.kind === "join" && result.outcome.outcome === "counts";
          expect({ where, came: [came("signers"), came("devices"), came("invites")], pcs: came("pcs").length, leftPcs: left("pcs").filter((i) => i.split(" ")[2] !== by.name), epoch: state.epoch, leftInv: left("invites").filter((n) => n !== by.name) })
            .toEqual({ where, came: [[], [], []], pcs: joined ? 1 : 0, leftPcs: [], epoch: before.epoch, leftInv: [] });
          for (const item of [...left("signers"), ...left("devices")]) expect({ where, item: item.split(" ")[0] }).toEqual({ where, item: by.name });
          if (joined) {
            const placer = before.signers[by.key]?.by ?? "";
            expect({ where, placed: before.signers[placer]?.power, auto: before.invites[by.key]?.auto, signer: signerPower(state, ownText(body, "pc") ?? ""), inTime: before.full_at <= (before.invites[by.key]?.exp ?? -1) })
              .toEqual({ where, placed: "full", auto: true, signer: null, inTime: true });
          }
        }
        if (body.kind === "carried" && result.outcome.outcome === "counts") expect({ where, by: by.name, carrying: before.carrying }).toEqual({ where, by: "owner", carrying: true });
        if (!(body.kind === "carried" && result.outcome.outcome === "counts") && power !== null) expect({ where, carrying: state.carrying }).toEqual({ where, carrying: false });
        for (const [k, r] of Object.entries(state.devices)) if (state.signers[k]?.power === "full") expect({ where, role: r.role, until: r.until }).toEqual({ where, role: "drive", until: null });
        expect({ where, time: state.full_at >= before.full_at }).toEqual({ where, time: true });
        for (const k of out.keys) expect({ where, key: who(k), power: signerPower(state, k), admitted: admitsDevice(state, k, T0) }).toEqual({ where, key: who(k), power: null, admitted: null });
        for (const ep of out.endpoints) expect({ where, endpoint: pcName(ep), held: holdsPc(state, ep) }).toEqual({ where, endpoint: pcName(ep), held: false });
        for (const k of out.pcKeys) {
          const r = state.signers[k];
          expect({ where, key: who(k), pcs: Object.values(state.pcs).filter((i) => i.key === k && i.removed === null).length, named: r !== undefined && r.as !== null && r.as !== "pc" }).toEqual({ where, key: who(k), pcs: 0, named: false });
          if (r?.as === "pc") expect({ where, key: who(k), power: signerPower(state, k) }).toEqual({ where, key: who(k), power: null });
        }
        for (const [k, r] of Object.entries(state.signers)) if (r.ended !== null) out.keys.add(k);
        for (const [ep, r] of Object.entries(state.pcs)) if (r.removed !== null) { out.endpoints.add(ep); if (r.key !== null) out.pcKeys.add(r.key); }
        for (const r of Object.values(state.pcs)) {
          if (r.how !== "joined" || r.key === null) continue;
          const s = state.signers[r.key];
          if (s !== undefined) expect({ where, as: s.as, after: s.seq > r.seq, by: state.signers[s.by ?? ""]?.power }).toEqual({ where, as: null, after: true, by: "full" });
        }
      }
    }
    if (process.env["LIST_HISTORIES"]) console.log([...happened].sort().map(([w, c]) => `${c} ${w}`).join("\n"));
    for (const word of ["full: device counts", "full: pc counts", "full: invite counts", "bound: join counts", "full: remove counts", "bound: remove counts", "full: carried counts", "full: epoch counts",
      "bound: device passed_over signer_not_allowed", "bound: remove passed_over signer_not_allowed", "bound: epoch no_effect signer_not_allowed", "nobody: device passed_over signer_unknown",
      "nobody: join passed_over invite_unknown", "full: device passed_over key_reused", "full: device no_effect card_invalid", "full: device no_effect epoch_other", "full: epoch no_effect epoch_other"]) {
      expect({ word, times: (happened.get(word) ?? 0) > 0 }).toEqual({ word, times: true });
    }
  }, 120_000);

  test("a lying service's entries on top of a member's list never add anybody, and the member's state is as if it had never been shown them", async () => {
    for (let seed = 21; seed <= 26; seed++) {
      const { pick } = picker(seed);
      const played = await play([[owner, device(phone)], [owner, pc(desk, 1)], [owner, invite(pool, 3)], [pool, join(2)], [phone, device(tablet, "bound")]]);
      const { links, state } = played;
      const member = copyOf(played);
      const padding: Link[] = [];
      for (let i = 0; i < 8; i++) {
        const by = pick(outsiders);
        const makers: (() => Promise<Raw> | Raw)[] = [() => device(by), () => device(stranger, "full", "drive"), () => pc(other, 6), () => invite(by), () => join(5, by), () => remove(phone), () => removePc(2), () => carried(by), () => carriedPc(4), () => cardOf(by)];
        padding.push(await next(padding.at(-1) ?? at(links, 5), by, await pick(makers)()));
      }
      const head = at(padding, padding.length - 1);
      const shown = await shownList(member, { after: 5, entries: padding.map((i) => i.text), head: { seq: head.held.body.seq, hash: head.held.hash } });
      const honest = await next(at(links, 5), owner, await device(late));
      const [back, clean] = [await shownList(shown.member, { after: 5, entries: [honest.text], head: { seq: 6, hash: honest.held.hash } }), await replayList([...member.entries, honest.text], 1, { saved: null })];
      expect([
        shown.took.every((i) => i.outcome.outcome === "passed_over" && i.outcome.loose), shown.member.state, shown.stopped,
        signingPlace(shown.member, { seq: 5, hash: at(links, 5).held.hash }), back.dropped_from, back.member.state, back.member.entries,
      ]).toEqual([true, state, null, { list: LIST, prev: at(links, 5).held.hash, seq: 6 }, 6, clean.member?.state ?? null, clean.member?.entries ?? []]);
    }
  }, 120_000);

  test("whatever an entry carries, it reads as no kind or as one that is written back to the same fields", async () => {
    const { random, pick } = picker(99);
    const m1 = await machine(1);
    const bases: Raw[] = [genesis(), await device(phone), await device(tablet, "bound", "watch", { until: String(T0 + 9) }), { ...(await device(late)), ends: owner }, await pc(desk, 1), invite(pool), invite(plain, 1, false), await join(1), remove(phone), removePc(1), carried(phone), carriedPc(1), cardOf(owner), opening(0)];
    const values: (string | Uint8Array)[] = ["", "0", "1", "01", "drive", "x", E(1), E(171).toUpperCase(), phone.key, phone.enc, m1.key, OPENS(1), SEALED, new Uint8Array(46), LINK(1), new Uint8Array(60), await card(phone)];
    const fieldNames = ["account", "auto", "card", "enc", "endpoint", "epoch", "epoch_link", "epoch_opens", "exp", "pc", "role", "sealed", "until", "uses", "note"];
    let read = 0;
    for (let round = 0; round < 3000; round++) {
      let raw = pick(bases);
      for (let change = Math.floor(random() * 3); change > 0; change--) {
        const way = random();
        raw = way < 0.4 ? less(raw, pick(fieldNames)) : way < 0.8 ? plus(raw, { [pick(fieldNames)]: pick(values) }) : way < 0.9 ? { ...raw, adds: [pick([phone, late]), pick(["full", "bound"] as const)] } : { ...raw, ends: pick([owner, phone]) };
      }
      const body = bodyOf(raw, owner, { seq: 1, list: LIST, prev: LIST });
      const kind = readKind(body);
      if (kind === null) continue;
      read++;
      const again = kindBody({ issued_at: body.issued_at, list: body.list, prev: body.prev, seq: body.seq, signer: body.signer }, kind);
      expect([again, readKind(again)]).toEqual([body, kind]);
    }
    expect(read).toBeGreaterThan(300);
  });

  test("what a member holds never depends on where an honest answer was cut", async () => {
    const { links, texts, state } = await play([[owner, carriedPc(3)], [owner, device(phone)], [owner, pc(desk, 1)], [desk, invite(pool, 2)], [pool, join(2)], [phone, device(tablet, "bound", "watch")], [desk, remove(phone)], [tablet, remove(tablet)]]);
    const [head, start] = [{ seq: links.length - 1, hash: at(links, links.length - 1).held.hash }, { entries: [at(texts, 0)], state: firstListState(at(links, 0).held, 1) }];
    for (let size = 1; size <= texts.length; size++) {
      let member: ListCopy = start;
      for (let after = 0; after < texts.length - 1; after += size) {
        const shown = await shownList(member, { after, entries: texts.slice(after + 1, after + 1 + size), head });
        expect([shown.stopped, shown.stuck]).toEqual([null, false]);
        member = shown.member;
      }
      expect({ size, state: member.state, entries: member.entries }).toEqual({ size, state, entries: texts });
    }
  });
});

describe("the vectors of kinds/, card/ and names/", () => {
  const DIR = joinPath(import.meta.dir, "account-list-vectors");
  const load = <Vector>(folder: string): Vector[] => readdirSync(joinPath(DIR, folder)).filter((f) => f.endsWith(".json")).sort().map((f) => JSON.parse(readFileSync(joinPath(DIR, folder, f), "utf8")) as Vector);
  interface KindsVector {
    readonly name: string; readonly level: number; readonly keys: Readonly<Record<string, { readonly pkcs8: string; readonly spki: string }>>;
    readonly entries: readonly { readonly fields: Readonly<Record<string, string>>; readonly text: string; readonly hash: string }[];
    readonly expect: { readonly outcomes: readonly string[]; readonly state: ListState } | { readonly stops: { readonly seq: number; readonly code: string }; readonly outcomes?: readonly string[]; readonly state?: ListState };
  }
  const kinds = load<KindsVector>("kinds");

  test("kinds/: there is a vector for each kind, each refusal's name and each way a member stops", () => {
    const outcomes = new Set(kinds.flatMap((v) => [...(v.expect.outcomes ?? []), ...("stops" in v.expect ? [`stops ${v.expect.stops.code}`] : [])]));
    const kept = kinds.filter((v) => "stops" in v.expect && v.expect.state !== undefined).map((v) => ("stops" in v.expect ? v.expect.stops.code : ""));
    expect(kept.sort()).toEqual(["needs_replay", "signature_invalid"]);
    for (const word of ["counts", "cannot_read", "no_effect entry_invalid", "no_effect invite_unknown", "no_effect invite_void", "no_effect invite_spent", "no_effect invite_not_auto",
      "no_effect invite_expired", "no_effect carried_late", "no_effect signer_not_allowed", "no_effect already_out", "no_effect ends_needed", "no_effect endpoint_reused", "no_effect key_reused",
      "no_effect card_invalid", "no_effect enc_set", "no_effect epoch_other", "passed_over signer_unknown", "passed_over signer_not_allowed", "passed_over key_reused", "passed_over already_out",
      "passed_over invite_unknown", "passed_over invite_revoked", "stops entry_invalid", "stops needs_replay", "stops signature_invalid"]) {
      expect({ word, there: outcomes.has(word) }).toEqual({ word, there: true });
    }
    expect([...new Set(kinds.flatMap((v) => v.entries.map((e) => e.fields.kind)))].sort()).toEqual(expect.arrayContaining(Object.keys(LIST_LEVEL_TABLE).sort()));
    expect(kinds.length).toBeGreaterThanOrEqual(30);
    for (const vector of kinds) expect(Object.keys(vector.keys).every((n) => n.startsWith("TEST-ONLY-"))).toBe(true);
  });

  test.each(kinds.map((v) => [`kinds/${v.name}`, v] as const))("%s", async (_, vector) => {
    for (const entry of vector.entries) {
      const read = entryFromText(entry.text);
      expect([entryHash(read.body), Object.fromEntries(readFields(read.body).map((i) => [i.name, i.name === "sealed" ? toBase64Url(i.value) : Buffer.from(i.value).toString("latin1")]))]).toEqual([entry.hash, { ...entry.fields }]);
    }
    const replayed = await replayList(vector.entries.map((e) => e.text), vector.level, { saved: null });
    const { outcomes: wanted, state: wantedState } = vector.expect;
    expect(replayed.stopped).toEqual(("stops" in vector.expect ? vector.expect.stops : null) as typeof replayed.stopped);
    if (wanted === undefined || wantedState === undefined) { expect([replayed.member, replayed.took]).toEqual([null, []]); return; }
    expect([tookSaid(replayed, 1), replayed.member?.state, replayed.member?.entries, roundTrip(wantedState, vector.level)])
      .toEqual([[...wanted], wantedState, vector.entries.slice(0, wanted.length + 1).map((e) => e.text), wantedState]);
  });

  test("kinds/: the same entries, taken by a member that is behind and by one that reads everything, put a carried PC that got its keys out alike", async () => {
    const [behind, reads] = ["behind-carried-pc-gets-its-keys", "behind-carried-pc-gets-its-keys-read"].map((n) => kinds.find((v) => v.name === n));
    if (behind === undefined || reads === undefined || "stops" in behind.expect || "stops" in reads.expect) throw new Error("the pair is missing");
    const ep = Object.keys(reads.expect.state.pcs)[0] ?? "";
    expect([behind.level, reads.level, behind.entries.map((e) => e.text), behind.expect.outcomes, reads.expect.outcomes, behind.expect.state.behind, reads.expect.state.behind, behind.expect.state.pcs, holdsPc(behind.expect.state, ep), holdsPc(reads.expect.state, ep), reads.expect.state.pcs[ep]?.removed])
      .toEqual([1, 2, reads.entries.map((e) => e.text), ["counts", "cannot_read", "counts", "no_effect ends_needed", "counts"], ["counts", "no_effect entry_invalid", "counts", "no_effect ends_needed", "counts"], 2, null, reads.expect.state.pcs, false, false, 5]);
    for (const vector of [behind, reads]) {
      const earlier = await replayList(vector.entries.slice(0, 5).map((e) => e.text), vector.level, { saved: null });
      expect(earlier.member !== null && holdsPc(earlier.member.state, ep)).toBe(true);
    }
  });

  interface CardVector { readonly name: string; readonly card: ListCard; readonly bytes?: string; readonly binding?: string; readonly signature: string; readonly expect: { readonly holds: boolean } }
  test.each(load<CardVector>("card").map((v) => [`card/${v.name}`, v] as const))("%s", async (_, vector) => {
    if (vector.bytes !== undefined) expect([toBase64Url(cardBytes(vector.card)), Buffer.from(cardBinding(vector.card)).toString("hex")]).toEqual([vector.bytes, vector.binding ?? ""]);
    expect(await cardHolds(vector.card, vector.signature)).toBe(vector.expect.holds);
  });

  interface NamesVector { readonly name: string; readonly fields: readonly { readonly name: string; readonly value: string }[]; readonly expect: { readonly names: { readonly label: string; readonly os: string | null } | null; readonly written: boolean } }
  test.each(load<NamesVector>("names").map((v) => [`names/${v.name}`, v] as const))("%s", (_, vector) => {
    const read = readNames(vector.fields.map(({ name, value }) => ({ name, value: fromBase64Url(value) })));
    expect(read).toEqual(vector.expect.names as typeof read);
    expect(read !== null && JSON.stringify(namesFields(read).map(({ name, value }) => ({ name, value: toBase64Url(value) }))) === JSON.stringify(vector.fields)).toBe(vector.expect.written);
  });
});
