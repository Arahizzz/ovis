import { describe, expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  ListEntryError, entryFromText, entryHash, entryHolds, entryToText, firstState, isListHash, isListKeyEncoding, readFields, signEntry, verifySignature,
  type EntryBody, type HeldEntry, type ListRefusalCode, type SignerPower,
} from "./account-list-entry.ts";
import {
  firstSignersState as firstSignersStateOf, judgeEntry as judgeEntryOf, replayEntries as replayEntriesOf, shownEntries as shownEntriesOf,
  isBehind, listHead, readSignersState, signerPower, signingPlace,
  type KeyProof, type ListMember, type ListPlace, type ListStop, type PassedOverCode, type ShownAnswer, type SignerRow, type SignersState, type TakenEntry, type TakenOutcome,
} from "./account-list-signers.ts";
import { fromBase64Url, toBase64Url } from "./relay-pair-sas.ts";

const P256 = { name: "ECDSA", namedCurve: "P-256" } as const;
const SIGN = { name: "ECDSA", hash: "SHA-256" } as const;
const T0 = 1767225600;

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const must = <T>(value: T | null | undefined, message = "unexpected null"): T => { if (value == null) throw new Error(message); return value; };
const roundTrip = (state: SignersState, level = state.level) => readSignersState(clone(state), level);

const made = new Map<string, string>();
const readsAgain = (state: SignersState): boolean => { try { return roundTrip(state) !== null; } catch { return false; } };
const track = (label: string, state: SignersState, ok = true) => { if (ok) made.set(JSON.stringify(state), label); return state; };
const mayFollow = (state: SignersState, { body, list }: HeldEntry): boolean =>
  list === state.list && body.seq > state.footing.seq && [body.signer, body.adds?.key, body.ends].every((k) => k === undefined || isListKeyEncoding(k));
const firstSignersState: typeof firstSignersStateOf = (first, level) => track("firstSignersState", firstSignersStateOf(first, level));
const judgeEntry: typeof judgeEntryOf = (state, held, proof) => { const r = judgeEntryOf(state, held, proof); track("judgeEntry", r.state, readsAgain(state) && mayFollow(state, held)); return r; };
const shownEntries: typeof shownEntriesOf = async (member, ans, proof) => { const r = await shownEntriesOf(member, ans, proof); track("shownEntries", r.member.state, readsAgain(member.state)); return r; };
const replayEntries: typeof replayEntriesOf = async (entries, level, options) => { const r = await replayEntriesOf(entries, level, options); if (r.member !== null) track("replayEntries", r.member.state); return r; };

interface Key { readonly name: string; readonly key: string; readonly pair: CryptoKeyPair }
const names = new Map<string, string>();
async function newKey(name: string): Promise<Key> {
  const pair = await crypto.subtle.generateKey(P256, true, ["sign", "verify"]);
  const key = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)));
  names.set(key, name);
  return { name, key, pair };
}
const [owner, phone, watch, invite, late, service, stranger, machine, login] =
  await Promise.all(["owner", "phone", "watch", "invite", "late", "service", "stranger", "machine", "login"].map(newKey)) as [Key, Key, Key, Key, Key, Key, Key, Key, Key];

interface Link { readonly text: string; readonly seq: number; readonly hash: string; readonly list: string }
interface Draft { readonly kind?: string; readonly v?: number; readonly adds?: readonly [Key, SignerPower]; readonly ends?: Key; readonly change?: Partial<EntryBody>; readonly signedWith?: Key }
type Step = readonly [Key, Draft?];
async function sign(by: Key, body: EntryBody, signedWith: Key = by): Promise<Link> {
  const entry = await signEntry(body, signedWith.pair.privateKey);
  const hash = entryHash(entry.body);
  return { text: entryToText(entry), seq: body.seq, hash, list: body.seq === 0 ? hash : body.list };
}
const genesis = (by: Key = owner, v = 1) => sign(by, { issued_at: T0, kind: "genesis", list: "", prev: "", seq: 0, signer: by.key, v, own: [] });
const on = (before: Link, by: Key, draft: Draft = {}): Promise<Link> => sign(by, {
  issued_at: T0 + 60 * (before.seq + 1), kind: draft.kind ?? "remove", list: before.list, prev: before.hash, seq: before.seq + 1, signer: by.key, v: draft.v ?? 1,
  ...(draft.adds ? { adds: { key: draft.adds[0].key, power: draft.adds[1] } } : {}), ...(draft.ends ? { ends: draft.ends.key } : {}), own: [], ...draft.change,
}, draft.signedWith);
async function row(before: Link, ...steps: readonly Step[]): Promise<Link[]> {
  const links: Link[] = [];
  let head = before;
  for (const [by, draft] of steps) links.push(head = await on(head, by, draft));
  return links;
}
function badlySigned(link: Link): string {
  const entry = entryFromText(link.text);
  const signature = entry.signature.slice();
  signature[7] = (signature[7] ?? 0) ^ 1;
  return entryToText({ body: entry.body, signature });
}

const at = <T>(items: readonly T[], index: number): T => must(items[index], `no item ${index}`);
const last = <T>(items: readonly T[]): T => at(items, items.length - 1);
const texts = (links: readonly Link[]) => links.map((l) => l.text);
const toTexts = (items: readonly (Link | string)[]) => items.map((x) => (typeof x === "string" ? x : x.text));
const place = (link: Link): ListPlace => ({ seq: link.seq, hash: link.hash });
const rp = (entries: readonly (Link | string)[], level: number, saved: SignersState | null, proof?: KeyProof) =>
  replayEntries(toTexts(entries), level, proof ? { saved, proof } : { saved });
const replay = (links: readonly Link[], level = 1, proof?: KeyProof) => rp(links, level, null, proof);
async function memberOf(links: readonly Link[], level = 1, proof?: KeyProof): Promise<ListMember> {
  const { member, stopped } = await replay(links, level, proof);
  if (member === null || stopped !== null || member.entries.length !== links.length) throw new Error("the entries do not all hold");
  return member;
}
const stateOf = async (links: readonly Link[], level = 1, proof?: KeyProof) => (await memberOf(links, level, proof)).state;
const outcomesOf = async (links: readonly Link[], level = 1, proof?: KeyProof) => (await replay(links, level, proof)).took.map((t) => t.outcome);
const outcomeOf = async (links: readonly Link[], level = 1, proof?: KeyProof) => last(await outcomesOf(links, level, proof));
async function evalSteps(prefix: readonly Link[], steps: readonly Step[], level = 1, proof?: KeyProof) {
  const entries = await row(last(prefix), ...steps);
  const links = [...prefix, ...entries];
  const res = await replay(links, level, proof);
  const state = must(res.member).state;
  const outcomes = res.took.map((t) => t.outcome);
  return { entries, links, res, state, outcomes, tail: outcomes.slice(prefix.length), last: last(outcomes) };
}
const who = (state: SignersState) => Object.fromEntries(Object.entries(state.signers).filter(([, r]) => r.ended === null).map(([k, r]) => [names.get(k) ?? k, r.power]));
const madeOf = (state: SignersState) => Object.entries(state.signers).filter(([, r]) => r.by !== null).map(([k]) => names.get(k) ?? k);
const rowBy = (power: SignerPower, seqLink: Link, by: Key | null, ended: Link | null = null): SignerRow => ({ power, seq: seqLink.seq, by: by?.key ?? null, ended: ended?.seq ?? null });
const passedOver = (code: PassedOverCode): TakenOutcome => ({ outcome: "passed_over", code, loose: code === "signer_unknown" });
const reads = (power: SignerPower | null = "full", behind = false): TakenOutcome => ({ outcome: "reads", power, behind });
const add = (key: Key, power: SignerPower = "full", extra: Draft = {}): Draft => ({ kind: "device", adds: [key, power], ...extra });
const later = (v = 2, extra: Draft = {}): Draft => ({ kind: "later", v, ...extra });
const loginDraft = (v = 2, extra: Draft = {}): Draft => ({ kind: "later_login", v, ...extra });
const answer = (after: Link, shown: readonly Link[], head: ListPlace = place(shown.length > 0 ? last(shown) : after)): ShownAnswer => ({ after: after.seq, entries: texts(shown), head });
const quiet = { dropped_from: null, took: [], stopped: null, stuck: false, asks_after: null };
type StopCode = ListRefusalCode | "needs_replay";
const stuckAt = (seq: number, code: StopCode = "chain_broken"): { stopped: ListStop; stuck: boolean } => ({ stopped: { seq, code }, stuck: true });
const noMember = (seq: number, code: StopCode, stuck = true) => ({ member: null, took: [], stopped: { seq, code }, stuck });
const tookHashes = (r: { readonly took: readonly TakenEntry[] }) => r.took.map((t) => t.held.hash);
const expectShown = async (member: ListMember, ans: ShownAnswer, want: Partial<Awaited<ReturnType<typeof shownEntries>>> = {}, proof?: KeyProof) =>
  expect(await shownEntries(member, ans, proof)).toEqual({ ...quiet, member, ...want });
const expectTook = async (member: ListMember, ans: ShownAnswer, hashes: readonly string[], want: Partial<Awaited<ReturnType<typeof shownEntries>>>) => {
  const r = await shownEntries(member, ans);
  expect([tookHashes(r), { ...r, took: [] as readonly TakenEntry[] }]).toEqual([[...hashes], { ...quiet, member, ...want }]);
  return r;
};
function makeRng(initial: number) {
  let seed = initial;
  const next = (below: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor((seed / 2 ** 32) * below); };
  return { next, pick: <T>(items: readonly T[]): T => at(items, next(items.length)) };
}
async function whileVerifying<T>(meanwhile: () => void, work: () => Promise<T>): Promise<T> {
  const verify = crypto.subtle.verify.bind(crypto.subtle);
  let called = false;
  const changing = spyOn(crypto.subtle, "verify").mockImplementation(async (...args) => { const ok = await verify(...args); if (!called) meanwhile(); called = true; return ok; });
  try { const result = await work(); if (!called) throw new Error("no signature was verified"); return result; } finally { changing.mockRestore(); }
}
async function expectCutMatches<T extends { readonly took: readonly unknown[]; readonly dropped_from: number | null }>(
  getMember: () => Promise<ListMember>, after: number, entries: readonly string[], head: ListPlace,
  shape: (result: Awaited<ReturnType<typeof shownEntries>>) => T, whole: T, label: string, proof?: KeyProof,
): Promise<number> {
  for (let cut = 1; cut < entries.length; cut++) {
    const first = await shownEntries(await getMember(), { after, entries: entries.slice(0, cut), head }, proof);
    const second = first.stopped !== null || first.asks_after !== null ? null : await shownEntries(first.member, { after: after + cut, entries: entries.slice(cut), head }, proof);
    const inTwo = second === null ? shape(first) : { ...shape(second), took: [...shape(first).took, ...shape(second).took], dropped_from: first.dropped_from ?? second.dropped_from };
    expect([label, cut, inTwo]).toEqual([label, cut, whole]);
  }
  return Math.max(0, entries.length - 1);
}

const g = await genesis();
const [addPhone, addWatch, addInvite] = await row(g, [owner, add(phone)], [owner, add(watch, "bound")], [owner, { kind: "invite", adds: [invite, "bound"] }]) as [Link, Link, Link];
const base = [g, addPhone, addWatch, addInvite];
const everyone: Readonly<Record<string, SignerPower>> = { owner: "full", phone: "full", watch: "bound", invite: "bound" };
const otherList = (await genesis(phone)).hash;
const fell = await on(addInvite, owner, later());
const afterFell = await row(fell, [owner, add(late)], [invite, { kind: "join" }], [owner, { ends: phone }], [late, { ends: watch }], [late, {}]);
const behindLog = [...base, fell, ...afterFell];
const root = [g, addPhone];
const real = await row(addPhone, [owner, add(watch, "bound")], [phone, { kind: "invite", adds: [invite, "bound"] }], [owner, { ends: watch }], [phone, {}]);
const padding = await row(addPhone, [service, add(service)], [service, { ends: owner }], [service, add(late)]);
const fork = await row(g, [owner, add(late)], [owner, {}], [owner, {}], [owner, {}], [owner, {}], [owner, {}]);
const turnsOn = await on(addPhone, owner, later());
const enters = await on(turnsOn, login, loginDraft());
const byLogin = await row(enters, [login, add(late, "bound")], [login, { ends: phone }]);
const loginLog = [...root, turnsOn, enters, ...byLogin];
const letsIn = (power: SignerPower, key: Key = login, entry: Link = enters): KeyProof => (held) => (held.hash === entry.hash ? { key: key.key, power } : null);
const rises0 = await on(g, owner, later());
const key0 = await on(rises0, login, loginDraft());
const other0 = await on(rises0, owner, add(watch, "bound"));
const adds0 = await on(key0, login, add(watch));
const proof0 = letsIn("full", login, key0);

describe("the signers", () => {
  test("entry 0 makes its own signer the first signer, with power full", async () => {
    const { member, took } = await replay([g]);
    const m = must(member, "entry 0 does not hold");
    expect([m.state, Object.keys(m.state).sort(), took.map((t) => t.outcome), firstSignersState(at(took, 0).held, 1)]).toEqual([
      { level: 1, list: g.hash, footing: place(g), needs: 1, behind: null, signers: { [owner.key]: { power: "full", seq: 0, by: owner.key, ended: null } } },
      ["behind", "footing", "level", "list", "needs", "signers"], [reads()], m.state,
    ]);
  });
  test("every member keeps the signers from adds, power and ends alone, whatever the kind and whether it can read the entry", async () => {
    for (const draft of [{}, { kind: "genesis" }, { kind: "no_such_kind" }, { v: 2 }, { v: 999 }]) {
      const entries = await row(addInvite, [owner, { ...draft, adds: [late, "bound"] }], [phone, { ...draft, ends: watch }]);
      for (const level of [1, 2, 1000]) expect(who(await stateOf([...base, ...entries], level))).toEqual({ owner: "full", phone: "full", invite: "bound", late: "bound" });
    }
  });
  test("the state has one row for each key that was made a signer, never deleted: the entry that made it one, that entry's signer, and the entry that ended it", async () => {
    const entries = await row(addInvite, [phone, add(late)], [watch, add(stranger)], [phone, { ends: watch }], [watch, { ends: invite }], [phone, { ends: phone }], [late, { ends: owner }], [owner, { ends: late }]);
    const state = await stateOf([...base, ...entries]);
    expect([state.signers, who(state), signerPower(state, owner.key), signerPower(state, late.key), signerPower(state, stranger.key), signerPower(state, "toString")]).toEqual([
      { [owner.key]: rowBy("full", g, owner, at(entries, 5)), [phone.key]: rowBy("full", addPhone, owner, at(entries, 4)), [watch.key]: rowBy("bound", addWatch, owner, at(entries, 2)), [invite.key]: rowBy("bound", addInvite, owner), [late.key]: rowBy("full", at(entries, 0), phone) },
      { invite: "bound", late: "full" }, null, "full", null, null,
    ]);
  });
  test("only a row of its own counts: a name that every object answers to is no signer and has no row", async () => {
    const { took, member } = await replay(base);
    const [m, { held }] = [must(member, "entry 0 does not hold"), last(took)];
    for (const name of ["constructor", "toString", "hasOwnProperty", "valueOf", "__proto__"]) {
      const naming: HeldEntry = { ...held, body: { ...held.body, seq: held.body.seq + 1, signer: owner.key, adds: { key: name, power: "bound" } } };
      const judged = judgeEntry(m.state, naming);
      expect([name, signerPower(m.state, name), judged.outcome, signerPower(judged.state, name), Object.keys(judged.state.signers).length, judgeEntry(judged.state, { ...naming, body: { ...naming.body, seq: naming.body.seq + 1 } }).outcome])
        .toEqual([name, null, reads(), "bound", 5, passedOver("key_reused")]);
    }
  });
  test("a row is frozen when it is made, and so is every state, with its footing and its rows: writing through a state that a function gives throws, and changes no state it was given", async () => {
    const out = await on(addInvite, owner, { ends: watch });
    const { took, member } = await replay([...base, out]);
    const [m, firstState0, before] = [must(member), firstSignersState(at(took, 0).held, 1), await stateOf(base)];
    const after = judgeEntry(before, last(took).held).state;
    const kept = JSON.stringify(before);
    const copied: { ended: number | null; power: SignerPower } = after.signers[phone.key] ?? { ended: null, power: "bound" };
    expect(() => { copied.ended = 5; }).toThrow(TypeError);
    expect(() => { copied.power = "bound"; }).toThrow(TypeError);
    const shown = await shownEntries(await memberOf(base), answer(addInvite, [out]));
    const again = must(roundTrip(before), "the saved state does not read");
    expect([
      Object.values(firstState0.signers).map(Object.isFrozen),
      Object.entries(m.state.signers).map(([k, r]) => [names.get(k), r.ended, Object.isFrozen(r)]),
      after.signers === before.signers, after.signers[phone.key] === before.signers[phone.key], after.signers[phone.key], after.signers[watch.key] === before.signers[watch.key],
      Object.isFrozen(after.signers[watch.key]), before.signers[watch.key], JSON.stringify(before), Object.values(shown.member.state.signers).map(Object.isFrozen),
    ]).toEqual([
      [true], [["owner", null, true], ["phone", null, true], ["watch", 4, true], ["invite", null, true]],
      false, false, rowBy("full", addPhone, owner), false, true, rowBy("bound", addWatch, owner), kept, [true, true, true, true],
    ]);
    for (const state of [m.state, firstState0, before, after, shown.member.state, again]) expect([Object.isFrozen(state), Object.isFrozen(state.footing), Object.isFrozen(state.signers)]).toEqual([true, true, true]);
  });

  describe("an entry that carries adds and power", () => {
    test("is lawful when its signer is full and the key was never made a signer: the key is a signer with that power from the next entry on", async () => {
      const state = await stateOf(base);
      expect([who(state), madeOf(state), await outcomesOf(base), state.signers, who((await evalSteps(base, [[phone, add(late)], [late, { ends: watch }]])).state)]).toEqual([
        everyone, ["owner", "phone", "watch", "invite"], base.map(() => reads()),
        { [owner.key]: rowBy("full", g, owner), [phone.key]: rowBy("full", addPhone, owner), [watch.key]: rowBy("bound", addWatch, owner), [invite.key]: rowBy("bound", addInvite, owner) },
        { owner: "full", phone: "full", invite: "bound", late: "full" },
      ]);
    });
    test.each([
      ["a key does not sign the entry that adds it", [g], [[phone, add(phone)]], passedOver("signer_unknown"), { owner: "full" }],
      ["entry 0's own key is never made a signer again, also after it ended itself", base, [[owner, { ends: owner }], [phone, add(owner)]], passedOver("key_reused"), { phone: "full", watch: "bound", invite: "bound" }],
    ] as [string, readonly Link[], readonly Step[], TakenOutcome, Record<string, SignerPower>][])("%s", async (_, prefix, steps, wantOut, wantWho) => {
      const { last: out, state } = await evalSteps(prefix, steps);
      expect([out, who(state)]).toEqual([wantOut, wantWho]);
    });
    test("adds by a bound signer is passed over, and the key can still be added", async () => {
      for (const bound of [watch, invite]) {
        const { last: out, state, links } = await evalSteps(base, [[bound, add(late)]]);
        expect([out, who(state), madeOf(state).includes("late"), who((await evalSteps(links, [[owner, add(late)]])).state)])
          .toEqual([passedOver("signer_not_allowed"), everyone, false, { ...everyone, late: "full" }]);
      }
    });
    test("of a key that is a signer it is passed over, and the key keeps its power", async () => {
      for (const [key, power] of [[watch, "full"], [phone, "bound"], [owner, "bound"], [phone, "full"]] as const) {
        const { last: out, state } = await evalSteps(base, [[owner, add(key, power)]]);
        expect([out, who(state)]).toEqual([passedOver("key_reused"), everyone]);
      }
    });
    test("a key coming back: one that an adds made a signer and an ends ended is never made one again", async () => {
      const { entries, tail, state } = await evalSteps(base, [[owner, { ends: phone }], [owner, add(phone)], [owner, add(phone, "bound")], [phone, { ends: watch }]]);
      expect([tail, who(state), state.signers[phone.key]]).toEqual([[reads(), passedOver("key_reused"), passedOver("key_reused"), passedOver("signer_unknown")], { owner: "full", watch: "bound", invite: "bound" }, rowBy("full", addPhone, owner, at(entries, 0))]);
    });
  });

  describe("an entry that carries ends", () => {
    test("is lawful when its signer is full and the key is a signer: the key is no signer from the next entry on", async () => {
      for (const key of [watch, invite, owner]) {
        const { last: out, state, links } = await evalSteps(base, [[phone, { ends: key }]]);
        expect([out, who(state), (await evalSteps(links, [[key, {}]])).last]).toEqual([reads(), Object.fromEntries(Object.entries(everyone).filter(([n]) => n !== key.name)), passedOver("signer_unknown")]);
      }
    });
    test("is lawful when its signer is that key itself, full or bound", async () => {
      for (const [key, power] of [[watch, "bound"], [invite, "bound"], [phone, "full"], [owner, "full"]] as const) {
        const { last: out, state } = await evalSteps(base, [[key, { ends: key }]]);
        expect([out, key.name in who(state)]).toEqual([reads(power), false]);
      }
    });
    test("ends of another key by a bound signer is passed over", async () => {
      for (const [by, key] of [[watch, phone], [watch, invite], [invite, owner], [invite, watch]] as const) {
        const { last: out, state } = await evalSteps(base, [[by, { ends: key }]]);
        expect([out, who(state)]).toEqual([passedOver("signer_not_allowed"), everyone]);
      }
    });
    test("of a key that is no signer it is passed over: one never added, and one already ended", async () => {
      expect([(await evalSteps(base, [[owner, { ends: late }]])).last, (await evalSteps(base, [[owner, { ends: watch }], [owner, { ends: watch }]])).last]).toEqual([passedOver("already_out"), passedOver("already_out")]);
    });
    test.each([
      ["an ended key never signs again: out is out", [[owner, { ends: phone }], [phone, { ends: owner }], [phone, add(late)], [phone, { ends: phone }]], [passedOver("signer_unknown"), passedOver("signer_unknown"), passedOver("signer_unknown")], { owner: "full", watch: "bound", invite: "bound" }],
      ["the ends of the last full signer is lawful, and the list then takes no further change", [[owner, { ends: phone }], [owner, { ends: owner }], [watch, add(late)], [invite, { ends: watch }], [owner, add(late)]], [reads(), passedOver("signer_not_allowed"), passedOver("signer_not_allowed"), passedOver("signer_unknown")], { watch: "bound", invite: "bound" }],
    ] as [string, readonly Step[], TakenOutcome[], Record<string, SignerPower>][])("%s", async (_, steps, wantTail, wantWho) => {
      const { outcomes, state } = await evalSteps(base, steps);
      expect([outcomes.slice(5), who(state)]).toEqual([wantTail, wantWho]);
    });
  });

  describe("adds and ends are both judged on the state before the entry", () => {
    test("an entry in which both are lawful applies both", async () => {
      const { entries, state } = await evalSteps(base, [[owner, add(late, "bound", { ends: watch })]]);
      expect([who(state), state.signers[late.key], state.signers[watch.key], who((await evalSteps(base, [[owner, add(late, "full", { ends: owner })]])).state)])
        .toEqual([{ owner: "full", phone: "full", invite: "bound", late: "bound" }, rowBy("bound", at(entries, 0), owner), rowBy("bound", addWatch, owner, at(entries, 0)), { phone: "full", watch: "bound", invite: "bound", late: "full" }]);
    });
    test("an entry of which one is not lawful is passed over whole", async () => {
      const [endsNot, addsNot] = [await evalSteps(base, [[owner, add(late, "full", { ends: stranger })]]), await evalSteps(base, [[owner, add(phone, "full", { ends: watch })]])];
      expect([endsNot.last, who(endsNot.state), madeOf(endsNot.state).includes("late"), addsNot.last, who(addsNot.state)]).toEqual([passedOver("already_out"), everyone, false, passedOver("key_reused"), everyone]);
    });
    test("the key an entry adds is not yet a signer for that entry's ends", async () => {
      const { last: out, state } = await evalSteps(base, [[owner, add(late, "full", { ends: late })]]);
      expect([out, who(state)]).toEqual([passedOver("already_out"), everyone]);
    });
    test("the code is that of the first clause that is not lawful: its signer, then adds, then ends, in each the signer's power before the key", async () => {
      for (const [by, draft, code] of [[stranger, { adds: [phone, "full"], ends: late }, "signer_unknown"], [watch, { adds: [phone, "full"] }, "signer_not_allowed"], [watch, { adds: [late, "full"], ends: watch }, "signer_not_allowed"], [watch, { ends: late }, "signer_not_allowed"], [owner, { adds: [phone, "full"], ends: late }, "key_reused"], [owner, { adds: [late, "full"], ends: stranger }, "already_out"]] as [Key, Draft, PassedOverCode][]) {
        expect((await evalSteps(base, [[by, draft]])).last).toEqual(passedOver(code));
      }
    });
  });

  test("an entry signed by a key that no full signer added changes nothing: the service's own, a stranger's, one a machine made for itself", async () => {
    const plain = await stateOf(base);
    for (const by of [service, stranger, machine]) {
      const { entries, tail, state } = await evalSteps(base, [[by, add(by)], [by, { ends: owner }], [by, add(late)], [by, { v: 2 }]]);
      expect([tail, state]).toEqual([entries.map(() => passedOver("signer_unknown")), plain]);
    }
  });
  test("a key that only a passed-over entry named in adds is no signer", async () => {
    expect((await evalSteps(base, [[watch, add(late)], [late, { ends: owner }]])).last).toEqual(passedOver("signer_unknown"));
  });
});

describe("the four things a member does with one entry", () => {
  const head = addInvite;

  describe("an entry that does not hold stops it there", () => {
    test.each([
      ["in its form", "entry_malformed", async () => { const good = await on(head, owner, {}); return [`${good.text}=`, good.text.replace(".", ".."), good.text.slice(0, -1), "", ` ${good.text}`]; }],
      ["in its signature: a changed byte, a signature by another key", "signature_invalid", async () => [badlySigned(await on(head, owner, {})), (await on(head, owner, { signedWith: phone })).text]],
      ["in its place: a wrong seq or list, also when it names the head in prev", "chain_broken", async () => Promise.all([{ seq: head.seq + 2 }, { seq: head.seq }, { list: otherList }, { prev: "" }].map(async (change) => (await on(head, owner, { change })).text))],
    ] as [string, ListRefusalCode, () => Promise<string[]>][])("%s", async (_, code, makeBad) => {
      const member = await memberOf(base);
      for (const text of await makeBad()) await expectShown(member, { after: head.seq, entries: [text], head: place(head) }, { stopped: { seq: head.seq + 1, code } });
    });
    test("it takes neither that entry nor any after it, and goes on when it is shown one that holds", async () => {
      const [member, entries] = [await memberOf(base), await row(head, [owner, { ends: watch }], [phone, add(late)], [late, { ends: invite }])];
      const first = await shownEntries(member, { after: head.seq, entries: [at(entries, 0).text, badlySigned(at(entries, 1)), at(entries, 2).text], head: place(last(entries)) });
      const second = await shownEntries(first.member, answer(at(entries, 0), entries.slice(1)));
      expect([first.stopped, first.stuck, first.member, second.stopped, second.member]).toEqual([{ seq: 5, code: "signature_invalid" }, false, await memberOf([...base, at(entries, 0)]), null, await memberOf([...base, ...entries])]);
    });
  });

  describe("an entry that holds and is passed over", () => {
    test("is taken, and the head moves on", async () => {
      for (const by of [stranger, watch]) {
        const over = await on(head, by, add(late));
        const r = await shownEntries(await memberOf(base), answer(head, [over]));
        expect([listHead(r.member), r.member.entries, r.took.map((t) => t.outcome.outcome)]).toEqual([place(over), texts([...base, over]), ["passed_over"]]);
      }
    });
    test("has no effect: nobody in, nobody out, the member is not behind, and it does not count for what the list needs", async () => {
      const [plain, byS, bad] = [await stateOf(base), await evalSteps(base, [[stranger, later(9, { adds: [late, "full"], ends: owner })]]), await evalSteps(base, [[owner, later(9, { adds: [late, "full"], ends: stranger })]])];
      expect([byS.last, byS.state, bad.last, bad.state]).toEqual([passedOver("signer_unknown"), plain, passedOver("already_out"), { ...plain, footing: place(at(bad.entries, 0)) }]);
    });
    test("is loose when its signer is no signer for the member, and not when a signer signed it", async () => {
      const [loose, signed] = [await evalSteps(base, [[service, {}]]), await evalSteps(base, [[invite, { ends: owner }]])];
      expect([loose.last, loose.state.footing, signed.last, signed.state.footing])
        .toEqual([{ outcome: "passed_over", code: "signer_unknown", loose: true }, place(head), { outcome: "passed_over", code: "signer_not_allowed", loose: false }, place(at(signed.entries, 0))]);
    });
  });

  describe("an entry that holds, is not passed over, and whose v is above its level", () => {
    test("it cannot read: adds and ends have applied, and it is behind from this entry on when its signer is full", async () => {
      const { last: out, state } = await evalSteps(base, [[phone, later(2, { adds: [late, "bound"], ends: watch })]]);
      expect([out, who(state), state.behind, state.needs, isBehind(state)]).toEqual([{ outcome: "cannot_read", power: "full", behind: true }, { owner: "full", phone: "full", invite: "bound", late: "bound" }, 4, 2, true]);
    });
    test("signed by a bound signer it does not make the member behind, and its ends still applies", async () => {
      for (const bound of [watch, invite]) {
        const { last: out, state } = await evalSteps(base, [[bound, later(2, { ends: bound })]]);
        expect([out, state.behind, state.needs, isBehind(state), bound.name in who(state)]).toEqual([{ outcome: "cannot_read", power: "bound", behind: false }, null, 1, false, false]);
      }
    });
  });

  describe("an entry that holds, is not passed over, and whose v is at most its level", () => {
    test("it reads, whatever the kind: the entry is its kind's to judge", async () => {
      for (const kind of ["remove", "device", "genesis", "no_such_kind"]) {
        const { last: out, state } = await evalSteps(base, [[phone, { kind, ends: watch }]]);
        expect([out, isBehind(state)]).toEqual([reads(), false]);
      }
      expect((await evalSteps(base, [[invite, { kind: "join" }]])).last).toEqual(reads("bound"));
    });
    test("the level alone decides between reading and not: v L is read, v L + 1 is not", async () => {
      for (const level of [1, 2, 7]) {
        const zero = await genesis(owner, level);
        const [same, above] = [await on(zero, owner, later(level)), await on(zero, owner, later(level + 1))];
        expect([(await outcomeOf([zero, same], level)).outcome, (await outcomeOf([zero, above], level)).outcome, (await outcomeOf([zero, above], level + 1)).outcome]).toEqual(["reads", "cannot_read", "reads"]);
      }
    });
  });

  test("in the last three the head moves on", async () => {
    const entries = await row(head, [stranger, {}], [owner, later()], [phone, {}]);
    const result = await shownEntries(await memberOf(base), answer(head, entries));
    expect([result.took.map((t) => t.outcome.outcome), listHead(result.member)]).toEqual([["passed_over", "cannot_read", "reads"], place(last(entries))]);
  });
});

describe("behind", () => {
  test("the member is behind from the entry on that it cannot read and a full signer signed, and says that it needs an update", async () => {
    const state = await stateOf(behindLog);
    expect([state.behind, state.needs, isBehind(state), isBehind(await stateOf(base))]).toEqual([4, 2, true, false]);
  });
  test("it lets nobody new in: every entry after that one is read as by a member that is behind", async () => {
    const outcomes = await outcomesOf(behindLog);
    expect([outcomes.slice(0, 4), outcomes.slice(4)]).toEqual([base.map(() => reads()), [{ outcome: "cannot_read", power: "full", behind: true }, reads("full", true), reads("bound", true), reads("full", true), reads("full", true), reads("full", true)]]);
  });
  test("it keeps following the chain and the signers, also for keys that came in after it fell behind, and applies every removal", async () => {
    expect([who(await stateOf([...base, fell, at(afterFell, 0)])), who(await stateOf(behindLog)), listHead(await memberOf(behindLog))])
      .toEqual([{ ...everyone, late: "full" }, { owner: "full", invite: "bound", late: "full" }, place(last(afterFell))]);
  });
  test("a later kind signed by an unknown key, or by an invite's key, does not make it behind", async () => {
    for (const by of [stranger, service, invite, watch]) { const { state } = await evalSteps(base, [[by, later()]]); expect([state.behind, state.needs]).toEqual([null, 1]); }
  });
  test.each([
    ["a kind that its level does not define, written at v 1, does not make it behind, and its ends still applies", [[owner, later(1, { ends: phone })]], reads(), { owner: "full", watch: "bound", invite: "bound" }],
    ["a known kind at a higher v, signed by a drive device, makes it behind, and its adds still applies", [[owner, add(late, "full", { v: 2 })]], { outcome: "cannot_read", power: "full", behind: true }, { ...everyone, late: "full" }],
  ] as [string, readonly Step[], TakenOutcome, Record<string, SignerPower>][])("%s", async (_, steps, wantOut, wantWho) => {
    const { last: out, state } = await evalSteps(base, steps);
    expect([out, who(state)]).toEqual([wantOut, wantWho]);
  });
  test("with its level raised it replays every entry it kept, from entry 0, and is not behind", async () => {
    const member = await memberOf(behindLog);
    const updated = await replayEntries(member.entries, 2, { saved: member.state, given: member.state.list });
    expect([updated.stopped, updated.took.map((t) => t.outcome), updated.member])
      .toEqual([null, [reads(), reads(), reads(), reads(), reads(), reads(), reads("bound"), reads(), reads(), reads()], { entries: member.entries, state: { ...member.state, level: 2, behind: null } }]);
  });
});

describe("what a list needs", () => {
  test("is the highest v among its entries that are not passed over and that a full signer signed", async () => {
    const entries = await row(addInvite, [owner, later(3)], [watch, later(5)], [stranger, later(7)], [owner, later(4, { ends: stranger })], [phone, later(2)], [invite, later(6, { ends: invite })]);
    const needs: number[] = [];
    for (let count = 0; count <= entries.length; count++) needs.push((await stateOf([...base, ...entries.slice(0, count)])).needs);
    expect(needs).toEqual([1, 3, 3, 3, 3, 3, 3]);
  });
  test("full is judged after the entries before it: the entry in which a full signer ends itself counts, its next one does not", async () => {
    expect((await evalSteps(base, [[phone, later(4, { ends: phone })], [phone, later(9)]])).state.needs).toBe(4);
  });
  test("every reader works it out from its own copy, also from entries it cannot read: it is behind exactly when its level is below it", async () => {
    const entries = await row(addInvite, [owner, later(3)], [phone, later(2)]);
    for (const level of [1, 2, 3, 4]) { const s = await stateOf([...base, ...entries], level); expect([level, s.needs, isBehind(s), s.behind]).toEqual([level, 3, level < 3, level < 3 ? 4 : null]); }
  });
  test("entry 0 is the first that its first signer signed", async () => {
    const zero = await genesis(owner, 2);
    const [lower, same] = [await stateOf([zero], 1), await stateOf([zero], 2)];
    expect([await outcomesOf([zero], 1), lower.needs, lower.behind, same.needs, same.behind]).toEqual([[{ outcome: "cannot_read", power: "full", behind: true }], 2, 0, 2, null]);
  });
});

describe("loose entries and the footing", () => {
  test("the footing is the last entry it holds that is not loose, entry 0 at the least", async () => {
    expect([(await stateOf([g])).footing, (await stateOf([g, await on(g, service, {})])).footing, (await stateOf(root)).footing, (await stateOf([...root, ...padding])).footing, (await stateOf([...root, ...real])).footing])
      .toEqual([place(g), place(g), place(addPhone), place(addPhone), place(last(real))]);
  });
  test("the entries after the footing are all loose, and none of them had an effect", async () => {
    const member = await memberOf([...root, ...padding]);
    expect([member.state, (await outcomesOf([...root, ...padding])).slice(2), listHead(member)]).toEqual([await stateOf(root), padding.map(() => passedOver("signer_unknown")), place(last(padding))]);
  });
  test("an entry by a signer on top of loose entries makes them part of the list, and none of them is dropped", async () => {
    const onTop = await on(last(padding), owner, add(watch, "bound"));
    const result = await shownEntries(await memberOf([...root, ...padding]), answer(last(padding), [onTop]));
    expect([result.dropped_from, result.member.entries, result.member.state.footing, who(result.member.state)]).toEqual([null, texts([...root, ...padding, onTop]), place(onTop), { owner: "full", phone: "full", watch: "bound" }]);
    await expectShown(result.member, answer(addPhone, real, place(onTop)), stuckAt(2));
  });
  test("so does an entry that a signer signed and that is passed over for a field that is not lawful", async () => {
    const onTop = await on(last(padding), phone, { ends: stranger });
    const result = await shownEntries(await memberOf([...root, ...padding]), answer(last(padding), [onTop]));
    expect([result.took.map((t) => t.outcome), result.member.state]).toEqual([[passedOver("already_out")], { ...(await stateOf(root)), footing: place(onTop) }]);
  });
});

describe("going back", () => {
  const padded = () => memberOf([...root, ...padding]);

  describe("it learns of another continuation", () => {
    test.each([
      ["when the first entry it is shown does not continue its head: it asks for the entries after its footing, and nothing changes yet", async () => [answer(last(padding), [last(real)]), answer(last(padding), [last(real), await on(last(real), owner, {})])], { asks_after: 1 }],
      ["when the answer's head lies at or before its own head with another hash than its own entry at that place", async () => [place(at(real, 2)), place(at(real, 1)), place(at(real, 0))].map((head) => ({ after: last(padding).seq, entries: [], head })), { asks_after: 1 }],
      ["not when the answer's head is its own entry at that place: the log is only shorter, and it keeps its loose entries", async () => [...[place(last(padding)), place(at(padding, 0)), place(addPhone), place(g)].map((head) => ({ after: last(padding).seq, entries: [], head })), { after: addPhone.seq, entries: [], head: place(addPhone) }], {}],
      ["and not from a head past its own, which says nothing about what it holds", async () => [{ after: last(padding).seq, entries: [], head: place(last(real)) }], {}],
    ] as [string, () => Promise<ShownAnswer[]>, Partial<Awaited<ReturnType<typeof shownEntries>>>][])("%s", async (_, makeAnswers, want) => {
      const member = await padded();
      for (const ans of await makeAnswers()) await expectShown(member, ans, want);
    });
    test("the head is held again after each entry: at a loose entry it has just taken, with another hash, it takes no further entry of that answer and goes back", async () => {
      const loose = await row(addPhone, [service, {}], [service, {}]);
      const [result, plain] = [await shownEntries(await memberOf(root), answer(addPhone, loose, place(at(real, 0)))), await shownEntries(await memberOf(root), answer(addPhone, loose, place(at(loose, 0))))];
      expect([result.took.map((i) => [i.held.hash, i.outcome.outcome]), { ...result, took: [] }, plain.asks_after, plain.stopped, plain.member])
        .toEqual([[[at(loose, 0).hash, "passed_over"]], { ...quiet, member: await memberOf([...root, at(loose, 0)]), asks_after: 1 }, null, null, await memberOf([...root, ...loose])]);
    });
    test("the head is not held again after an entry that is the same as its own: shown its true loose entry again and then the list's entry in the place of a stale one, it comes to that entry and takes it", async () => {
      const true2 = await on(addPhone, stranger, {});
      const [stale3, list3] = [await on(true2, service, {}), await on(true2, owner, add(watch, "bound"))];
      const [member, after] = [await memberOf([...root, true2, stale3]), await memberOf([...root, true2, list3])];
      expect([member.state.footing, listHead(member), after.state.footing]).toEqual([place(addPhone), place(stale3), place(list3)]);
      await expectTook(member, answer(addPhone, [true2, list3]), [list3.hash], { member: after, dropped_from: 3 });
      const first = await shownEntries(member, answer(addPhone, [true2], place(list3)));
      expect([first, { ...(await shownEntries(first.member, answer(true2, [list3]))), took: [] }]).toEqual([{ ...quiet, member }, { ...quiet, member: after, dropped_from: 3 }]);
    });
    test("nor after its own last entry: an answer that shows all its loose entries again and goes on, under a head that names another entry among them, is taken on, and the head is held after the entry it takes", async () => {
      const [member, onTop, lying] = [await padded(), await on(last(padding), owner, {}), place(at(real, 1))];
      await expectTook(member, answer(addPhone, [...padding, onTop], lying), [onTop.hash], { member: await memberOf([...root, ...padding, onTop]), ...stuckAt(3) });
      await expectShown(member, answer(addPhone, padding, lying));
      await expectShown(member, answer(last(padding), [onTop], lying), { asks_after: 1 });
    });
  });

  describe("it is shown the entries after its footing", () => {
    test("padding shown and then the true list: it follows the true list, and its state is as if it had never seen the padding", async () => {
      for (const count of [1, 2, 3]) {
        const member = await memberOf([...root, ...padding.slice(0, count)]);
        await expectShown(member, answer(last(padding.slice(0, count)), real.slice(count)), { asks_after: 1 });
        const r = await shownEntries(member, answer(addPhone, real));
        expect([r.dropped_from, r.stopped, tookHashes(r), r.member]).toEqual([2, null, real.map((l) => l.hash), await memberOf([...root, ...real])]);
      }
    });
    test("an entry that is the same entry as its own at that place changes nothing, whatever its signature", async () => {
      const member = await padded();
      await expectShown(member, answer(addPhone, padding));
      await expectShown(member, answer(addPhone, padding.slice(0, 2)));
      const first = entryFromText(at(padding, 0).text);
      const signedAgain = entryToText({ body: first.body, signature: new Uint8Array(await crypto.subtle.sign(SIGN, service.pair.privateKey, new Uint8Array(first.body))) });
      expect(signedAgain).not.toBe(at(padding, 0).text);
      await expectShown(member, { after: 1, entries: [signedAgain, badlySigned(at(padding, 1))], head: place(last(padding)) });
    });
    test("at the first place where it is another entry that holds there, it drops its own entries from that place on and takes what it is shown", async () => {
      const other = await row(at(padding, 0), [owner, add(watch, "bound")], [stranger, {}]);
      const r = await shownEntries(await padded(), answer(addPhone, [at(padding, 0), ...other]));
      expect([r.dropped_from, r.member.entries, r.took.map((t) => t.outcome), r.member.state.footing, who(r.member.state)])
        .toEqual([3, texts([...root, at(padding, 0), ...other]), [reads(), passedOver("signer_unknown")], place(at(other, 0)), { owner: "full", phone: "full", watch: "bound" }]);
    });
    test("it drops all of its own entries from that place on, also those past the head it is shown", async () => {
      const r = await shownEntries(await padded(), answer(addPhone, real.slice(0, 1)));
      expect([r.dropped_from, r.member]).toEqual([2, await memberOf([...root, at(real, 0)])]);
    });
    test("nothing it drops had an effect: a key that only a dropped entry named can still be added", async () => {
      const r = await shownEntries(await padded(), answer(addPhone, [await on(addPhone, owner, add(late, "bound"))]));
      expect([who(r.member.state), madeOf(r.member.state)]).toEqual([{ owner: "full", phone: "full", late: "bound" }, ["owner", "phone", "late"]]);
    });
    test("it is done entry by entry: after an entry that does not hold, its head stands at the last entry it took, and what it dropped stays dropped", async () => {
      const other = await row(at(padding, 0), [phone, {}], [owner, {}], [phone, {}]);
      const first = await shownEntries(await padded(), { after: 1, entries: [at(padding, 0).text, at(other, 0).text, badlySigned(at(other, 1)), at(other, 2).text], head: place(last(other)) });
      expect([first.stopped, first.dropped_from, first.member, (await shownEntries(first.member, answer(at(other, 0), other.slice(1)))).member])
        .toEqual([{ seq: 4, code: "signature_invalid" }, 3, await memberOf([...root, at(padding, 0), at(other, 0)]), await memberOf([...root, at(padding, 0), ...other])]);
    });
    test("after a page that breaks off, its own entries before the first place that differed stay", async () => {
      const member = await padded();
      await expectShown(member, answer(addPhone, padding.slice(0, 1), place(last(real))));
      const other = await row(at(padding, 0), [phone, {}]);
      const next = await shownEntries(member, answer(at(padding, 0), other));
      expect([next.dropped_from, next.member]).toEqual([3, await memberOf([...root, at(padding, 0), ...other])]);
    });
    test("an entry that does not hold in the place of a loose one stops it, and nothing is dropped", async () => {
      const member = await padded();
      for (const [text, code] of [[`${at(real, 0).text}=`, "entry_malformed"], [badlySigned(at(real, 0)), "signature_invalid"], [(await on(addPhone, owner, { change: { seq: 5 } })).text, "chain_broken"], [(await on(addPhone, owner, { change: { list: otherList } })).text, "chain_broken"]] as [string, ListRefusalCode][]) {
        await expectShown(member, { after: 1, entries: [text, at(real, 1).text], head: place(last(real)) }, { stopped: { seq: 2, code } });
      }
    });
    test("an entry further on that does not continue a loose entry before it makes it go back, as the first entry of an answer does", async () => {
      const [member, stray, loose] = [await padded(), await on(at(real, 0), owner, {}), await on(at(real, 0), service, {})];
      await expectShown(member, answer(addPhone, [at(padding, 0), stray]), { asks_after: 1 });
      await expectShown(member, answer(at(padding, 0), [stray]), { asks_after: 1 });
      const r = await shownEntries(await memberOf(root), answer(addPhone, [at(real, 0), loose, await on(at(real, 1), owner, {})]));
      expect([r.took.map((t) => [t.held.hash, t.outcome.outcome]), { ...r, took: [] }, r.member.state.footing, listHead(r.member)])
        .toEqual([[[at(real, 0).hash, "reads"], [loose.hash, "passed_over"]], { ...quiet, member: await memberOf([...root, at(real, 0), loose]), asks_after: 2 }, place(at(real, 0)), place(loose)]);
    });
    test("when a later page does not continue the entry it follows, it asks for the entries after its footing again", async () => {
      await expectShown(await padded(), answer(at(padding, 0), real.slice(1)), { asks_after: 1 });
    });
  });

  describe("it is shown another history under its footing", () => {
    test("the first entry after its footing does not continue the footing: it stops and says stuck, and keeps its head and its state", async () => {
      for (const links of [root, [...root, ...padding], [...root, ...real]]) {
        const member = await memberOf(links);
        const { seq } = member.state.footing;
        const shown = fork.slice(seq);
        await expectShown(member, { after: seq, entries: texts(shown), head: place(last(shown)) }, stuckAt(seq + 1));
      }
    });
    test("the answer's head lies at or before the footing with another hash than its own entry there", async () => {
      const member = await memberOf([...root, ...real]);
      for (const link of fork.slice(0, 5)) for (const after of [last(real).seq, at(real, 1).seq]) await expectShown(member, { after, entries: [], head: place(link) }, stuckAt(link.seq));
      await expectShown(await padded(), { after: last(padding).seq, entries: [], head: place(at(fork, 0)) }, stuckAt(1));
    });
    test("no member goes back under its footing: another entry in the place of one a signer signed is not taken, and nothing is dropped", async () => {
      const [member, own, other] = [await memberOf([...root, ...real]), place(last(real)), await row(addPhone, [owner, { ends: phone }], [owner, {}])];
      await expectShown(member, answer(addPhone, other, own), stuckAt(2));
      await expectShown(member, answer(at(real, 0), other.slice(1), own), stuckAt(3));
      await expectShown(member, answer(addPhone, other), stuckAt(3));
      await expectShown(member, answer(addPhone, real));
    });
    test("the footing moves with each entry it takes, also inside one answer: an entry further on that does not continue it stops the member at once, stuck", async () => {
      const [elsewhere, taken, member] = [await on(at(padding, 0), owner, {}), await memberOf([...root, at(real, 0)]), await memberOf([...root, ...real])];
      const [whole, first] = [await shownEntries(await memberOf(root), answer(addPhone, [at(real, 0), elsewhere])), await shownEntries(await memberOf(root), answer(addPhone, [at(real, 0)]))];
      expect([whole.took.map((i) => [i.held.hash, i.outcome.outcome]), { ...whole, took: [] }, taken.state.footing, listHead(taken), first.stopped, first.asks_after, first.member])
        .toEqual([[[at(real, 0).hash, "reads"]], { ...quiet, member: taken, ...stuckAt(3) }, place(at(real, 0)), place(at(real, 0)), null, null, taken]);
      await expectShown(first.member, answer(at(real, 0), [elsewhere]), stuckAt(3));
      await expectShown(member, answer(addPhone, [at(real, 0), elsewhere], place(last(real))), stuckAt(3));
      await expectShown(member, answer(addPhone, [at(real, 0), at(real, 1), await on(elsewhere, owner, {})], place(last(real))), stuckAt(4));
    });
    test("the answer's head is held against the footing as it stands after each entry it takes: at an entry it has just taken, with another hash, it stops there, stuck, and takes no further entry", async () => {
      const [other2, other3, baseM] = [place(at(padding, 0)), place(at(padding, 1)), await memberOf(root)];
      for (const shown of [real.slice(0, 2), real.slice(0, 3), real.slice(0, 1)]) await expectTook(baseM, answer(addPhone, shown, other2), [at(real, 0).hash], { member: await memberOf([...root, at(real, 0)]), ...stuckAt(2) });
      await expectTook(baseM, answer(addPhone, real.slice(0, 3), other3), [at(real, 0).hash, at(real, 1).hash], { member: await memberOf([...root, ...real.slice(0, 2)]), ...stuckAt(3) });
      for (const head of [place(at(real, 0)), place(at(real, 1)), place(at(real, 2))]) {
        expect(await shownEntries(baseM, answer(addPhone, real.slice(0, 3), head))).toMatchObject({ stopped: null, stuck: false, asks_after: null, member: await memberOf([...root, ...real.slice(0, 3)]) });
      }
    });
    test("once an entry by a signer has made its own loose entry part of the list, a head that names another entry there is another history under its footing: the stop names the head's place", async () => {
      const [member, onLoose] = [await memberOf([...root, ...padding.slice(0, 2)]), await on(at(padding, 0), owner, add(watch, "bound"))];
      const r = await expectTook(member, answer(addPhone, [at(padding, 0), onLoose, await on(onLoose, phone, {})], place(at(real, 0))), [onLoose.hash], { member: await memberOf([...root, at(padding, 0), onLoose]), dropped_from: 3, ...stuckAt(2) });
      expect([r.member.state.footing, listHead(r.member)]).toEqual([place(onLoose), place(onLoose)]);
    });
    test("asked after a place below its footing and shown another entry at the footing's own place, it stops there, stuck, also when the answer's head lies past its own", async () => {
      const [member, atFooting] = [await memberOf([...root, ...real]), await on(at(real, 2), owner, add(late))];
      const beyond = await on(atFooting, owner, {});
      expect([atFooting.seq, member.state.footing.seq, atFooting.hash === last(real).hash]).toEqual([5, 5, false]);
      for (const head of [place(beyond), place(atFooting)]) {
        await expectShown(member, { after: 4, entries: texts([atFooting, beyond]), head }, stuckAt(5));
        await expectShown(member, { after: 1, entries: texts([...real.slice(0, 3), atFooting]), head }, stuckAt(5));
      }
    });
    test("an entry that fails in more than that is no other history: it stops there, and is not stuck", async () => {
      const [member, elsewhere] = [await memberOf(root), at(fork, 0)];
      const bads = [await on(elsewhere, owner, { signedWith: phone }), await on(elsewhere, owner, { change: { seq: 3 } }), await on(elsewhere, owner, { change: { list: otherList } }), await on(addPhone, owner, { change: { prev: "" } })];
      for (const link of bads) await expectShown(member, { after: 1, entries: [link.text], head: { seq: 2, hash: link.hash } }, { stopped: { seq: 2, code: "chain_broken" } });
    });
    test("it lasts until it is shown its own history again", async () => {
      const member = await memberOf(root);
      const stuck = await shownEntries(member, answer(addPhone, fork.slice(1)));
      const again = await shownEntries(stuck.member, answer(addPhone, real));
      expect([stuck.stuck, stuck.member, again.stuck, again.stopped, again.member]).toEqual([true, member, false, null, await memberOf([...root, ...real])]);
    });
  });

  test("what a member does never depends on where an answer was cut: each answer here, cut in two at every place, ends as it does whole", async () => {
    const elsewhere = await on(at(padding, 0), owner, {});
    const [onElsewhere, loose, onReal, stray] = [await on(elsewhere, owner, {}), await on(at(real, 0), service, {}), await on(at(real, 1), owner, {}), await on(at(real, 0), owner, {})];
    const [onLoose, onTop] = [await row(at(padding, 0), [owner, add(watch, "bound")], [stranger, {}]), await row(last(padding), [owner, add(watch, "bound")], [phone, {}])];
    const [wrongSeq, wrongList, onPadding, true2] = [await on(at(real, 0), owner, { change: { seq: 9 } }), await on(at(real, 0), owner, { change: { list: otherList } }), await on(at(padding, 1), service, {}), await on(addPhone, stranger, {})];
    const [stale3, list3, withPadding] = [await on(true2, service, {}), await on(true2, owner, add(watch, "bound")), [...root, ...padding]];
    const cases: readonly (readonly [string, readonly Link[], Link, readonly string[], ListPlace, "stuck" | "asks" | "stopped" | "took"])[] = [
      ["another entry 3 after an entry it takes", root, addPhone, texts([at(real, 0), elsewhere]), place(elsewhere), "stuck"],
      ["another entry 4 after two entries it takes", root, addPhone, texts([at(real, 0), at(real, 1), onElsewhere]), place(onElsewhere), "stuck"],
      ["another entry 4 after its own entries under the footing", [...root, ...real], addPhone, texts([at(real, 0), at(real, 1), onElsewhere]), place(last(real)), "stuck"],
      ["an entry on another entry 2 after its own loose entry", withPadding, addPhone, texts([at(padding, 0), stray]), place(stray), "asks"],
      ["an entry on another entry 3 after a loose entry it takes", root, addPhone, texts([at(real, 0), loose, onReal]), place(onReal), "asks"],
      ["the true list in the place of its padding", withPadding, addPhone, texts(real), place(last(real)), "took"],
      ["other entries from the second place on", withPadding, addPhone, texts([at(padding, 0), ...onLoose]), place(last(onLoose)), "took"],
      ["entries on top of its loose entries", withPadding, last(padding), texts(onTop), place(last(onTop)), "took"],
      ["a signature that does not verify, further on", root, addPhone, [at(real, 0).text, at(real, 1).text, badlySigned(at(real, 2)), at(real, 3).text], place(last(real)), "stopped"],
      ["a wrong seq after an entry it takes", root, addPhone, texts([at(real, 0), wrongSeq, at(real, 1)]), place(at(real, 1)), "stopped"],
      ["another list after an entry it takes", root, addPhone, texts([at(real, 0), wrongList]), place(at(real, 1)), "stopped"],
      ["a head at the first entry it takes, with another hash", root, addPhone, texts(real.slice(0, 3)), place(at(padding, 0)), "stuck"],
      ["a head at the second entry it takes, with another hash", root, addPhone, texts(real.slice(0, 3)), place(at(padding, 1)), "stuck"],
      ["a head at the last entry it takes, with another hash", root, addPhone, texts(real.slice(0, 3)), place(at(padding, 2)), "stuck"],
      ["a head at a loose entry it takes, with another hash", root, addPhone, texts([...padding.slice(0, 2), onPadding]), place(at(real, 0)), "asks"],
      ["its true loose entry again, then the list's entry in the place of a stale one", [...root, true2, stale3], addPhone, texts([true2, list3]), place(list3), "took"],
      ["a head at its own loose entry, with another hash, once an entry by a signer has taken the place of the next", [...root, ...padding.slice(0, 2)], addPhone, texts([at(padding, 0), ...onLoose]), place(at(real, 0)), "stuck"],
    ];
    const cameTo = (result: Awaited<ReturnType<typeof shownEntries>>) => ({ ...result, took: result.took.map((i) => [i.held.hash, i.outcome.outcome]) });
    for (const [name, links, after, shown, head, end] of cases) {
      const whole = await shownEntries(await memberOf(links), { after: after.seq, entries: shown, head });
      expect([name, whole.stuck ? "stuck" : whole.stopped !== null ? "stopped" : whole.asks_after !== null ? "asks" : "took"]).toEqual([name, end]);
      await expectCutMatches(() => memberOf(links), after.seq, shown, head, cameTo, cameTo(whole), name);
    }
  });
  test("a lying service cannot turn its own entries into a member's footing", async () => {
    let [member, head] = [await memberOf(root), addPhone];
    for (let round = 0; round < 3; round++) {
      const more = await row(head, [service, add(service)], [service, { ends: owner }]);
      member = (await shownEntries(member, answer(head, more))).member;
      head = last(more);
      expect(member.state).toEqual(await stateOf(root));
    }
    expect([member.entries.length, (await shownEntries(member, answer(addPhone, real))).member]).toEqual([8, await memberOf([...root, ...real])]);
  });
  test("a state whose footing is not the member's own entry at that place is the caller's mistake", async () => {
    const [member, other] = [await memberOf([...root, ...real]), await on(at(real, 2), owner, {})];
    for (const footing of [{ seq: 6, hash: last(real).hash }, { seq: 5, hash: other.hash }, { seq: 4, hash: last(real).hash }]) {
      await expect(shownEntries({ entries: member.entries, state: { ...member.state, footing } }, answer(last(real), []))).rejects.toBeInstanceOf(RangeError);
    }
    await expect(shownEntries({ entries: member.entries.slice(0, 3), state: member.state }, answer(at(real, 0), []))).rejects.toBeInstanceOf(RangeError);
    await expectShown(member, answer(last(real), []));
  });
  test("a proof is handed a state of its own: what it keeps is as it was when it was asked, whatever a later entry of the same answer, or of the same replay, writes, and what it tries to write into it changes nothing", async () => {
    const entries = await row(addPhone, [owner, add(watch, "bound", { v: 2 })], [stranger, loginDraft()], [owner, add(late, "bound")], [stranger, loginDraft()]);
    for (const through of ["an answer", "a replay"] as const) {
      const [handed, written]: [SignersState[], boolean[]] = [[], []];
      const keeps: KeyProof = (_held, state) => { handed.push(state); written.push(Reflect.set(state.signers, stranger.key, { power: "full", seq: 0, by: null, ended: null })); return null; };
      const res = must(through === "an answer" ? (await shownEntries(await memberOf(root, 2), answer(addPhone, entries), keeps)).member : (await rp([...root, ...entries], 2, null, keeps)).member, "the rule was not asked twice");
      const [first, second] = [must(handed[0]), must(handed[1])];
      expect([through, handed.length, first.footing.seq, second.footing.seq, first.signers === second.signers, Object.keys(first.signers).map((k) => names.get(k)), Object.keys(second.signers).map((k) => names.get(k)), Object.isFrozen(first), Object.isFrozen(first.signers), written, signerPower(res.state, stranger.key)])
        .toEqual([through, 2, 2, 4, false, ["owner", "phone", "watch"], ["owner", "phone", "watch", "late"], true, true, [false, false], null]);
    }
  });
  test("an answer changes nothing it was given: the member's state and its rows stay as they were, also when they are frozen", async () => {
    const member = await memberOf(base);
    const before = JSON.stringify(member);
    Object.freeze(member.state.signers);
    Object.freeze(member.state);
    const entries = await row(addInvite, [owner, { ends: watch }], [phone, add(late)], [late, { ends: invite }]);
    const result = await shownEntries(member, answer(addInvite, entries));
    const kept = JSON.stringify(result.member);
    const more = await row(last(entries), [owner, { ends: late }], [phone, add(stranger, "bound")]);
    expect([JSON.stringify(member), result.member, who(result.member.state), who((await shownEntries(result.member, answer(last(entries), more))).member.state), JSON.stringify(result.member)])
      .toEqual([before, await memberOf([...base, ...entries]), { owner: "full", phone: "full", late: "full" }, { owner: "full", phone: "full", stranger: "bound" }, kept]);
  });
  test("an answer is taken as the member and the answer were handed over: changed while a signature is checked, they change nothing that comes back", async () => {
    const [shown, elsewhere] = [await row(addPhone, [phone, {}], [owner, {}]), "f".repeat(64)];
    const handed = async () => {
      const { entries, state } = await memberOf(root);
      return {
        member: { entries: [...entries], state: { ...state, footing: { ...state.footing }, signers: Object.fromEntries(Object.entries(state.signers).map(([k, r]) => [k, { ...r }])) } },
        answer: { after: addPhone.seq, entries: texts(shown), head: { ...place(last(shown)) } },
      };
    };
    const plain = await handed();
    const unchanged = await shownEntries(plain.member, plain.answer);
    expect(tookHashes(unchanged)).toEqual(shown.map((l) => l.hash));
    const changes: readonly (readonly [string, (given: Awaited<ReturnType<typeof handed>>) => void])[] = [
      ["the state's list id", ({ member }) => { member.state.list = elsewhere; }], ["the state's footing", ({ member }) => { member.state.footing.seq = 5; }],
      ["a row taken out of the state", ({ member }) => { delete member.state.signers[phone.key]; }], ["each row written", ({ member }) => { for (const r of Object.values(member.state.signers)) r.ended = 1; }],
      ["the answer's entries", ({ answer: a }) => { a.entries.length = 1; }], ["the answer's head", ({ answer: a }) => { a.head.hash = elsewhere; }],
    ];
    for (const [what, change] of changes) { const g2 = await handed(); expect([what, await whileVerifying(() => change(g2), () => shownEntries(g2.member, g2.answer))]).toEqual([what, unchanged]); }
  });
  test("a member's rows are read once, frozen ones too: a row whose power reads otherwise while a signature is checked is taken as it first read", async () => {
    const [byWatch, member] = [await on(addInvite, watch, add(late)), await memberOf(base)];
    const unchanged = await shownEntries(member, answer(addInvite, [byWatch]));
    const live: { power: SignerPower } = { power: "bound" };
    const r = Object.freeze(Object.defineProperty(rowBy("bound", addWatch, owner), "power", { get: () => live.power, enumerable: true }));
    const given = { entries: member.entries, state: { ...member.state, signers: { ...member.state.signers, [watch.key]: r } } };
    expect([unchanged.took.map((t) => t.outcome), Object.isFrozen(r), signerPower(given.state, watch.key), await whileVerifying(() => { live.power = "full"; }, () => shownEntries(given, answer(addInvite, [byWatch])))])
      .toEqual([[passedOver("signer_not_allowed")], true, "bound", unchanged]);
  });
  test("an answer that follows a place the member does not hold is the caller's mistake", async () => {
    const member = await memberOf(root);
    for (const after of [2, -1, 0.5, Number.NaN]) await expect(shownEntries(member, { after, entries: [], head: place(addPhone) })).rejects.toBeInstanceOf(RangeError);
  });
});

describe("what a caller hands in is read as its type names it, whatever carries its fields", () => {
  const getters = (data: object) => Object.fromEntries(Object.keys(data).map((n) => [n, { get: (): unknown => Reflect.get(data, n) }]));
  const carried: readonly (readonly [string, <T extends object>(data: T) => T])[] = [
    ["inherited", (data) => Object.create(Object.create(Object.prototype, getters(data)))],
    ["its own, not enumerable", (data) => Object.create(Object.prototype, getters(data))],
  ];
  test("an answer's head: one that names another entry under the footing stops the member, stuck", async () => {
    const [member, other] = [await memberOf([g]), { seq: 0, hash: otherList }];
    const stuck = await shownEntries(member, { after: 0, entries: [], head: other });
    expect([stuck.stuck, stuck.stopped]).toEqual([true, { seq: 0, code: "chain_broken" }]);
    for (const [how, as] of carried) expect([how, await shownEntries(member, { after: 0, entries: [], head: as(other) })]).toEqual([how, stuck]);
  });
  test("a member's state, its footing and its rows: an entry by a signer is read", async () => {
    const [member, next] = [await memberOf(root), await on(addPhone, phone, {})];
    const taken = await shownEntries(member, answer(addPhone, [next]));
    expect(taken.took.map((i) => i.outcome)).toEqual([reads()]);
    const { state } = member;
    for (const [how, as] of carried) {
      const states: readonly (readonly [string, SignersState])[] = [["its footing", { ...state, footing: as(state.footing) }], ["its rows", { ...state, signers: Object.fromEntries(Object.entries(state.signers).map(([k, r]) => [k, as(r)])) }], ["its state", as(state)]];
      for (const [what, given] of states) expect([how, what, await shownEntries({ entries: member.entries, state: given }, answer(addPhone, [next]))]).toEqual([how, what, taken]);
    }
  });
  test("a row that a state's rows hold as a property of their own that is not enumerable is a row: for an answer, for judgeEntry and for a saved state", async () => {
    const [member, next] = [await memberOf(root), await on(addPhone, phone, add(watch, "bound"))];
    const hidden = { ...member.state, signers: Object.defineProperty({ ...member.state.signers }, phone.key, { enumerable: false }) };
    const taken = await shownEntries(member, answer(addPhone, [next]));
    expect([Object.keys(hidden.signers).length, signerPower(hidden, phone.key), taken.took.map((i) => i.outcome), await shownEntries({ entries: member.entries, state: hidden }, answer(addPhone, [next])), judgeEntry(hidden, at(taken.took, 0).held).state.signers, readSignersState(hidden, member.state.level)])
      .toEqual([1, "full", [reads()], taken, taken.member.state.signers, member.state]);
  });
  test("judgeEntry: the state it gives has the level and the list of the one it was given, and a key it ends keeps the rest of its row", async () => {
    const [out, state] = [await on(addInvite, owner, { ends: watch }), await stateOf(base)];
    const { held } = last((await replay([...base, out])).took);
    const plain = judgeEntry(state, held);
    expect(plain.state.signers[watch.key]).toEqual(rowBy("bound", addWatch, owner, out));
    for (const [how, as] of carried) {
      expect([how, judgeEntry(as(state), held), judgeEntry({ ...state, signers: Object.fromEntries(Object.entries(state.signers).map(([k, r]) => [k, as(r)])) }, held).state.signers[watch.key]])
        .toEqual([how, plain, rowBy("bound", addWatch, owner, out)]);
    }
  });
});

describe("what a caller hands in is taken once, when it is handed over", () => {
  const isData = (value: unknown): value is object => typeof value === "object" && value !== null && !(value instanceof Uint8Array);
  function frozen<T>(value: T): T {
    if (!isData(value)) return value;
    const copy: T & object = Array.isArray(value) ? Object.assign([], value) : { ...value };
    for (const name of Object.keys(copy)) Reflect.set(copy, name, frozen(Reflect.get(copy, name)));
    return Object.freeze(copy);
  }
  function shifting<T extends object>(first: T, laterObj: T, turned: () => boolean): T {
    const [read, born, target]: [Set<string>, boolean, T] = [new Set(), turned(), Array.isArray(first) ? Object.assign([], first) : { ...first }];
    return new Proxy(target, {
      get(_target, name) {
        if (typeof name === "symbol") return Reflect.get(first, name);
        const [now, then] = read.has(name) || (!born && turned()) ? [laterObj, first] : [first, laterObj];
        read.add(name);
        const [value, other]: [unknown, unknown] = [Reflect.get(now, name), Reflect.get(then, name)];
        return isData(value) ? shifting(value, isData(other) ? other : value, turned) : value;
      },
    });
  }
  type Handed = <T extends object>(first: T, laterObj: T) => T;

  test("every function gives, for objects that read otherwise at each reading after the first, what it gives for plain frozen data of what they first read: so also when they read otherwise from the moment a signature is being checked", async () => {
    const more = await row(addInvite, [owner, add(late)], [phone, { ends: watch }]);
    const [a, tookA, otherZero] = [await memberOf(base), (await replay([...base, ...more])).took, await genesis(phone)];
    const others = [otherZero, ...(await row(otherZero, [phone, add(watch)], [phone, add(owner, "bound")], [watch, { v: 5 }], [phone, { ends: owner }], [watch, {}], [phone, {}], [watch, {}]))];
    const [b, tookB, shownA, shownB] = [await memberOf(others.slice(0, 5), 3), (await replay(others, 3)).took, answer(addInvite, more), answer(at(others, 4), others.slice(5))];
    const rises = await on(addInvite, owner, later());
    const [above, entersHere, behindYet] = [await memberOf([...base, rises], 2), await on(rises, login, loginDraft()), await stateOf([...base, rises])];
    const [byLoginHere, entersHeld] = [await on(entersHere, login, add(late, "bound")), at((await replay([...base, rises, entersHere], 2)).took, 5).held];
    let heard = 0;
    const lets = (handed: Handed): KeyProof => (held, state) => {
      if (!(held.hash === entersHere.hash && held.body.signer === login.key && state.level === 2 && state.footing.seq === rises.seq)) return null;
      heard++;
      return handed<NonNullable<ReturnType<KeyProof>>>({ key: login.key, power: "full" }, { key: stranger.key, power: "bound" });
    };
    const entry = (link: Link) => entryFromText(link.text);
    const calls: readonly (readonly [string, boolean, (handed: Handed) => unknown])[] = [
      ["signerPower", false, (h) => signerPower(h(a.state, b.state), watch.key)], ["isBehind", false, (h) => isBehind(h(a.state, b.state))],
      ["firstSignersState", false, (h) => firstSignersState(h(at(tookA, 0).held, at(tookB, 0).held), 1)],
      ["judgeEntry", false, (h) => judgeEntry(h(a.state, b.state), h(at(tookA, 4).held, at(tookB, 1).held))],
      ["judgeEntry, its state alone", false, (h) => judgeEntry(h(a.state, b.state), frozen(at(tookA, 4).held))],
      ["judgeEntry, its entry alone", false, (h) => judgeEntry(frozen(a.state), h(at(tookA, 4).held, at(tookB, 1).held))],
      ["judgeEntry, with a proof", false, (h) => judgeEntry(h(above.state, b.state), h(entersHeld, at(tookB, 1).held), lets(h))],
      ["judgeEntry, of a member that is behind", false, (h) => judgeEntry(h(behindYet, above.state), frozen(entersHeld))],
      ["listHead", false, (h) => listHead(h(a, b))], ["signingPlace", false, (h) => signingPlace(h(a, b), h(place(addInvite), place(at(others, 4))))],
      ["readSignersState", false, (h) => readSignersState(h(clone(a.state), clone(b.state)), 3)],
      ["shownEntries", true, (h) => shownEntries(h(a, b), h(shownA, shownB))],
      ["shownEntries, with a proof", true, (h) => shownEntries(h(above, b), h(answer(rises, [entersHere, byLoginHere]), shownB), lets(h))],
      ["shownEntries, shown its own entry again", false, (h) => shownEntries(h(a, b), h(answer(addWatch, [addInvite]), shownB))],
      ["replayEntries", true, (h) => replayEntries(h(texts([...base, ...more]), texts(others)), 1, h<{ given: string; saved: SignersState | null }>({ given: g.hash, saved: a.state }, { given: otherZero.hash, saved: b.state }))],
      ["replayEntries, with a proof", true, (h) => replayEntries(h(texts([...base, rises, entersHere, byLoginHere]), texts(others)), 2, h<{ saved: null; proof: KeyProof }>({ saved: null, proof: lets(h) }, { saved: null, proof: () => null }))],
      ["replayEntries, of what is no entry", false, (h) => replayEntries(h(["not an entry"], texts(others)), 1, h<{ saved: null; given?: string }>({ saved: null }, { saved: null, given: otherZero.hash }))],
      ["entryHolds", true, (h) => entryHolds(h(entry(addPhone), entry(at(others, 2))), h(at(tookA, 0).held, at(tookB, 1).held))],
      ["entryHolds, of an entry out of its place", false, (h) => entryHolds(h(entry(addWatch), entry(at(others, 2))), h(at(tookA, 0).held, at(tookB, 1).held))],
      ["firstState", true, (h) => firstState(h(entry(g), entry(otherZero)), g.hash)],
    ];
    const cameTo = async (work: () => unknown): Promise<unknown> => { try { return await work(); } catch (e) { return { thrown: e instanceof ListEntryError ? e.code : String(e) }; } };
    const [blind, differs]: [string[], string[]] = [[], []];
    for (const [name, verifies, call] of calls) {
      const plain = await cameTo(() => call((f) => frozen(f)));
      if (isDeepStrictEqual(await cameTo(() => call((_f, l) => frozen(l))), plain)) blind.push(name);
      if (!isDeepStrictEqual(await cameTo(() => call((f, l) => shifting(f, l, () => false))), plain)) differs.push(name);
      if (!verifies) continue;
      let turned = false;
      if (!isDeepStrictEqual(await cameTo(() => whileVerifying(() => { turned = true; }, async () => call((f, l) => shifting(f, l, () => turned)))), plain)) differs.push(`${name}, while a signature is checked`);
    }
    expect([{ blind, differs }, heard]).toEqual([{ blind: [], differs: [] }, 8]);
  });
});

describe("where a member signs", () => {
  test("only on its footing: the place after it, on its hash", async () => {
    expect(signingPlace(await memberOf([...root, ...real]), place(last(real)))).toEqual({ list: g.hash, prev: last(real).hash, seq: 6 });
  });
  test("when the head it is shown lies past its footing, it places nothing", async () => {
    const member = await memberOf([...root, ...padding]);
    expect([signingPlace(member, place(last(padding))), signingPlace(member, place(at(padding, 0))), signingPlace(await memberOf(root), place(at(real, 0)))]).toEqual([null, null, null]);
  });
  test("shown another entry at or under its footing, it places nothing: that is another history, which an answer stops as stuck", async () => {
    const [zero, other, member] = [await memberOf([g]), { seq: 0, hash: otherList }, await memberOf([...root, ...real])];
    expect(signingPlace(zero, other)).toBeNull();
    expect(await shownEntries(zero, { after: 0, entries: [], head: other })).toMatchObject(stuckAt(0));
    for (const link of fork.slice(0, 5)) expect([link.seq, signingPlace(member, place(link))]).toEqual([link.seq, null]);
    expect(signingPlace(member, place(at(real, 1)))).toEqual({ list: g.hash, prev: last(real).hash, seq: 6 });
    for (const seq of [-1, 0.5, Number.NaN]) expect([seq, signingPlace(member, { seq, hash: g.hash })]).toEqual([seq, null]);
  });
  test("with loose entries of its own and a log that ends at its footing, it signs on its footing; its entry takes their place when the log shows it", async () => {
    const [member, placed] = [await memberOf([...root, ...padding]), at(real, 0)];
    expect([signingPlace(member, place(addPhone)), (await shownEntries(member, { after: last(padding).seq, entries: [], head: place(placed) })).asks_after, (await shownEntries(member, answer(addPhone, [placed]))).member])
      .toEqual([{ list: g.hash, prev: addPhone.hash, seq: 2 }, 1, await memberOf([...root, placed])]);
  });
});

describe("a member of a higher level, and a key that a later kind lets in on a proof of its own", () => {
  test("it holds the key as a signer from the next entry on, with the power that kind names, and applies what the key signs", async () => {
    const member = await memberOf(loginLog, 2, letsIn("full"));
    expect([who(member.state), madeOf(member.state), member.state.signers[login.key], Object.isFrozen(member.state.signers[login.key]), member.state.footing, member.state.signers[late.key], member.state.signers[phone.key], (await outcomesOf(loginLog, 2, letsIn("full"))).slice(3), who(await stateOf([...root, turnsOn, enters], 2, letsIn("bound"))), (await outcomesOf(loginLog, 2, letsIn("bound"))).slice(4)])
      .toEqual([{ owner: "full", login: "full", late: "bound" }, ["owner", "phone", "late"], rowBy("full", enters, null), true, place(last(byLogin)), rowBy("bound", at(byLogin, 0), login), rowBy("full", addPhone, owner, at(byLogin, 1)), [reads(null), reads(), reads()], { owner: "full", phone: "full", login: "bound" }, [passedOver("signer_not_allowed"), passedOver("signer_not_allowed")]]);
  });
  test("an older member is behind before the key appears, and stops at the key's first entry: it takes neither that entry nor any after it", async () => {
    const older = await replay(loginLog, 1);
    const [m, { held }] = [must(older.member, "entry 0 does not hold"), at((await replay([...root, turnsOn, enters], 2)).took, 3)];
    expect([older.stopped, m.entries, older.took.length, who(m.state), m.state.behind, m.state.footing, m.state.needs_replay, judgeEntry(m.state, held), (await outcomesOf(loginLog, 2)).slice(3), await stateOf(loginLog, 2)])
      .toEqual([{ seq: enters.seq, code: "needs_replay" }, texts([...root, turnsOn]), 3, { owner: "full", phone: "full" }, turnsOn.seq, place(turnsOn), place(enters), { outcome: { outcome: "stops", code: "needs_replay" }, state: m.state }, [passedOver("signer_unknown"), passedOver("signer_unknown"), passedOver("signer_unknown")], { ...(await stateOf([...root, turnsOn], 1)), level: 2, behind: null }]);
  });
  test("a proof is asked only for an entry of a level above 1 that the list already needs: where no signer signed an entry of that level before it, or it carries v 1, no member hears a proof, so the older member, which is not behind there, takes nothing that the other passes over", async () => {
    for (const v of [2, 1]) {
      const early = await on(addPhone, login, loginDraft(v));
      const [links, proof] = [[...root, early, ...(await row(early, [owner, { ends: login }], [owner, add(login)], [login, { ends: owner }]))], letsIn("full", login, early)];
      expect([v, isBehind(await stateOf(links, 1, proof))]).toEqual([v, false]);
      for (const level of [1, 2]) expect([v, level, (await outcomesOf(links, level, proof)).slice(2), who(await stateOf(links, level, proof))]).toEqual([v, level, [passedOver("signer_unknown"), passedOver("already_out"), reads(), reads()], { phone: "full", login: "full" }]);
    }
    expect([(await stateOf([...root, turnsOn], 1)).behind, (await outcomesOf([...root, turnsOn, enters], 2, letsIn("full")))[3]]).toEqual([turnsOn.seq, reads(null)]);
  });

  describe("a member that is behind goes on only while it holds what a member that reads everything holds", () => {
    const stop0 = async () => await shownEntries(await memberOf([g], 1), answer(g, [rises0, key0]));
    async function besideLevel2(links: readonly Link[], proof?: KeyProof) {
      const older = await replay(links, 1, proof);
      const om = must(older.member, "entry 0 does not hold");
      const far = om.entries.length;
      const newer = await replay(links.slice(0, far), 2, proof);
      if (newer.member === null || newer.stopped !== null) throw new Error("the member of level 2 does not take them all");
      const passed = (took: typeof older.took) => took.map(({ outcome }) => (outcome.outcome === "passed_over" ? outcome.code : "taken"));
      expect([passed(older.took), om.state.signers, om.state.footing]).toEqual([passed(newer.took), newer.member.state.signers, newer.member.state.footing]);
      return { far, stopped: older.stopped, signers: who(om.state) };
    }
    test.each([
      ["a key that a proof lets in ends itself, the owner adds it, and it ends the owner: the older member stops at the key's first entry, where a proof may let it in, and takes nothing after it", [...root, turnsOn, enters], [[login, { ends: login }], [owner, add(login)], [login, { ends: owner }]], 3, letsIn("full"), [reads(null), reads(), passedOver("key_reused"), passedOver("signer_unknown")], { far: 3, stopped: { seq: enters.seq, code: "needs_replay" }, signers: { owner: "full", phone: "full" } }],
      ["two devices end one key, and an entry that puts another key in its place lands after it has ended; the owner adds that key, and it ends the phone: the older member passes over and takes what the other does, to the end", [...root, turnsOn], [[owner, add(watch)], [owner, { ends: watch }], [phone, add(late, "bound", { ends: watch })], [owner, add(late)], [late, { ends: phone }]], 5, undefined, [passedOver("already_out"), reads(), reads()], { far: 8, stopped: null, signers: { owner: "full", late: "full" } }],
      ["a signer ends a key that never was a signer, then adds it and ends its own key in one entry, and signs again: the older member takes the removal as the other does, and passes over what the old key signs", [...root, turnsOn], [[owner, { ends: late }], [owner, add(late, "full", { ends: owner })], [owner, add(watch)]], 3, undefined, [passedOver("already_out"), reads(), passedOver("signer_unknown")], { far: 6, stopped: null, signers: { phone: "full", late: "full" } }],
    ] as [string, readonly Link[], readonly Step[], number, KeyProof | undefined, TakenOutcome[], { far: number; stopped: ListStop | null; signers: Record<string, SignerPower> }][])("%s", async (_, prefix, steps, sliceAt, proof, wantTail, wantBeside) => {
      const links = [...prefix, ...(await row(last(prefix), ...steps))];
      expect([(await outcomesOf(links, 2, proof)).slice(sliceAt), await besideLevel2(links, proof)]).toEqual([wantTail, wantBeside]);
    });
    test("a member that stopped for a replay stays stopped: shown another entry in the place where it stopped, it takes nothing and answers the same again; it places no entry to sign; its state, saved and read again, is still stopped; a replay keeps the stop unless it takes the entry at that place", async () => {
      const [stoppedAt, first]: [ListStop, Awaited<ReturnType<typeof shownEntries>>] = [{ seq: key0.seq, code: "needs_replay" }, await stop0()];
      expect([first.stopped, first.stuck, first.member.entries.length, first.member.state.needs_replay, signingPlace(first.member, place(rises0))]).toEqual([stoppedAt, true, 2, place(key0), null]);
      await expectShown(first.member, answer(rises0, [other0]), { stopped: stoppedAt, stuck: true });
      const [{ held }, loaded] = [at((await replay([g, rises0, other0], 2)).took, 2), must(roundTrip(first.member.state), "the saved state does not read")];
      expect([judgeEntry(first.member.state, held), loaded, Object.keys(loaded), (await shownEntries({ entries: first.member.entries, state: loaded }, answer(rises0, [other0]))).stopped])
        .toEqual([{ outcome: { outcome: "stops", code: "needs_replay" }, state: first.member.state }, first.member.state, ["level", "list", "footing", "needs", "behind", "signers", "needs_replay"], stoppedAt]);
      for (const level of [1, 2]) {
        const again = await rp(first.member.entries, level, loaded, proof0);
        const am = must(again.member);
        expect([level, again.stopped, again.stuck, am.state.needs_replay, signingPlace(am, place(rises0)), signerPower(am.state, owner.key), isBehind(am.state), (await shownEntries(am, answer(rises0, [other0]))).stopped])
          .toEqual([level, stoppedAt, true, place(key0), null, null, true, stoppedAt]);
      }
      const list = texts([g, rises0, key0]);
      const [updated, same] = [await rp(list, 2, loaded, proof0), await rp(list, 1, loaded)];
      const um = must(updated.member);
      expect([updated.stopped, um.state.needs_replay, last(updated.took).outcome, signingPlace(um, place(key0)), updated.stuck, signerPower(um.state, owner.key), isBehind(um.state), same.stopped, same.stuck, same.member?.state.needs_replay, same.member?.entries.length])
        .toEqual([null, undefined, reads(null), { list: g.hash, prev: key0.hash, seq: 3 }, false, "full", false, stoppedAt, true, place(key0), 2]);
    });
    test("a replay that brings another entry in the place where the member stopped is another history: it stops there, stuck, and keeps the stop, by the member's own level and by a higher one", async () => {
      const { member } = await stop0();
      const stop = member.state.needs_replay ?? null;
      expect(stop).toEqual(place(key0));
      for (const level of [1, 2]) {
        const again = await rp([g, rises0, other0], level, member.state, proof0);
        const am = must(again.member);
        expect([level, again.stopped, again.stuck, am.entries.length, am.state.needs_replay, signingPlace(am, listHead(am)), (await shownEntries(am, answer(rises0, [other0]))).took])
          .toEqual([level, { seq: 2, code: "chain_broken" }, true, 2, stop, null, []]);
      }
    });
    test("a member that stops in the place of a loose entry of its own drops that entry, as for any entry that holds there: its copy ends before the stop, and a replay of it by the same level leaves it stopped", async () => {
      const shown = await shownEntries(await memberOf([g, rises0, await on(rises0, stranger, {})], 1), answer(rises0, [key0]));
      const again = await rp(shown.member.entries, 1, must(roundTrip(shown.member.state)));
      const am = must(again.member);
      expect([shown.stopped, shown.stuck, again.stopped, again.stuck, am.state.needs_replay, signingPlace(am, place(rises0)), shown.dropped_from, shown.member.entries, am])
        .toEqual([{ seq: 2, code: "needs_replay" }, true, { seq: 2, code: "needs_replay" }, true, place(key0), null, 2, texts([g, rises0]), shown.member]);
    });
    test("a replay that is told a stop and cannot place an entry before that place makes no member: the stop stays with the member that the caller has saved, so no other history gets past it later", async () => {
      const [higher, asks] = await row(key0, [owner, later(3)], [machine, loginDraft()]) as [Link, Link];
      const second = await replay([g, rises0, key0, higher, asks], 2, proof0);
      const [stop, savedState] = [second.member?.state.needs_replay ?? null, second.member?.state ?? null];
      const [wrong, right] = [await rp([g, rises0, key0, higher, await on(higher, owner, add(watch, "bound"))], 3, savedState, proof0), await rp([g, rises0, key0, higher, asks], 3, savedState, proof0)];
      expect([second.stopped, stop, await rp([g, rises0, key0, higher], 1, savedState, proof0), wrong.stopped, wrong.stuck, wrong.member?.state.needs_replay, right.stopped, right.stuck, right.member?.state.needs_replay, right.member?.entries.length])
        .toEqual([{ seq: 4, code: "needs_replay" }, place(asks), noMember(4, "needs_replay"), { seq: 4, code: "chain_broken" }, true, stop, null, false, undefined, 5]);
    });
    test("a downgrade makes no state: a replay by a lower level that is told the stop and cannot place an entry before it gives no member, so the saved one stays; and while a member is stopped no reader answers a power, not for a key that its copy ended and not for any other", async () => {
      const [adds, rises, loose, ends, higher, asks] = await row(g, [owner, add(watch)], [owner, later()], [stranger, loginDraft()], [owner, { ends: watch }], [owner, later(3)], [machine, loginDraft()]) as [Link, Link, Link, Link, Link, Link];
      const log = [g, adds, rises, loose, ends, higher, asks];
      const second = await replay(log, 2);
      const saved = must(second.member);
      const { needs_replay: _stop, ...bare } = saved.state;
      const [shown, third] = [await shownEntries({ entries: saved.entries, state: must(roundTrip(bare)) }, answer(rises, await row(rises, [owner, add(late)], [watch, add(stranger)]))), await rp([...saved.entries, asks.text], 3, saved.state)];
      expect([second.stopped, saved.state.needs_replay, saved.entries.length, saved.state.signers[watch.key]?.ended, await rp(saved.entries, 1, saved.state), signerPower(saved.state, watch.key), signerPower(saved.state, owner.key), isBehind(saved.state), signingPlace(saved, listHead(saved)), shown.stopped, shown.stuck, shown.took, signerPower(shown.member.state, watch.key), third.stopped, third.member, third.member && signerPower(third.member.state, watch.key), third.member && signerPower(third.member.state, owner.key)])
        .toEqual([{ seq: 6, code: "needs_replay" }, place(asks), 6, ends.seq, noMember(6, "needs_replay"), null, null, true, null, { seq: 4, code: "chain_broken" }, true, [], null, null, await memberOf(log, 3), null, "full"]);
    });
    test("a lower build that replays a member that is not stopped makes no member of a shorter history: told the saved state, a level that cannot reach its footing gives no member, and the saved member stands", async () => {
      const second = await replay([g, rises0, key0, adds0], 2, proof0);
      const saved = must(second.member);
      const [shown, careless] = [await shownEntries(saved, answer(key0, [await on(key0, owner, add(late))]), proof0), await rp(saved.entries, 1, null, proof0)];
      expect([second.stopped, saved.state.footing, signerPower(saved.state, watch.key), await rp(saved.entries, 1, saved.state, proof0), shown.stopped, shown.stuck, shown.member, signerPower(shown.member.state, watch.key), (await rp(saved.entries, 2, saved.state, proof0)).member, (await rp(saved.entries, 3, saved.state, proof0)).member?.state.footing, careless.member?.state.footing, careless.member?.entries.length])
        .toEqual([null, place(adds0), "full", noMember(3, "needs_replay"), { seq: 3, code: "chain_broken" }, true, saved, "full", saved, place(adds0), place(rises0), 2]);
    });
    test("a saved state of a higher level, read back by a lower build, is stopped at its footing: it takes nothing, judges nothing, places nothing to sign and answers for no key, until a replay by a level that can reach that footing takes it; read by its own level or a higher one it is as it was", async () => {
      const saved = await memberOf([g, rises0, key0, adds0], 2, proof0);
      const lower = must(roundTrip(saved.state, 1), "the saved state does not read");
      const [member, next]: [ListMember, Link] = [{ entries: saved.entries, state: lower }, await on(adds0, owner, {})];
      const { held } = at((await replay([g, rises0, key0, adds0, next], 2, proof0)).took, 4);
      expect([saved.state.needs_replay, signerPower(saved.state, watch.key), lower.needs_replay, lower.level, lower.footing, lower.signers, signerPower(lower, watch.key), signerPower(lower, owner.key), isBehind(lower), signingPlace(member, listHead(member)), judgeEntry(lower, held).outcome, await rp(saved.entries, 1, lower, proof0), roundTrip(saved.state, 2), roundTrip(saved.state, 3), (await rp(saved.entries, 2, lower, proof0)).member])
        .toEqual([undefined, "full", place(adds0), 2, place(adds0), saved.state.signers, null, null, true, null, { outcome: "stops", code: "needs_replay" }, noMember(adds0.seq, "needs_replay"), saved.state, saved.state, saved]);
      await expectShown(member, answer(adds0, [next]), stuckAt(adds0.seq, "needs_replay"));
      expect(() => roundTrip(saved.state, 0)).toThrow(RangeError);
    });
    test("a replay must be told the member's saved state, or null for a first replay of a member that has none: one that is told nothing is refused, so no member comes back from a replay not stopped, or shorter, by an oversight", async () => {
      const { member } = await stop0();
      const stop = member.state.needs_replay ?? null;
      expect(stop).toEqual(place(key0));
      // @ts-expect-error A replay that is told nothing of the saved state does not compile, and is refused when it runs;
      await expect(replayEntries(member.entries, 1, {})).rejects.toBeInstanceOf(RangeError);
      // @ts-expect-error so is one that is handed no options at all,
      await expect(replayEntries(member.entries, 1)).rejects.toThrow();
      // @ts-expect-error and one that is handed a stop, or anything else that is no state.
      await expect(replayEntries(member.entries, 1, { saved: stop })).rejects.toBeInstanceOf(RangeError);
      await expect(rp(member.entries, 1, { ...member.state, behind: null })).rejects.toBeInstanceOf(RangeError);
      await expect(rp(member.entries.slice(0, 1), 1, member.state)).rejects.toBeInstanceOf(RangeError);
      const again = await rp(member.entries, 1, member.state);
      expect([again.stopped, again.stuck, again.member?.state.needs_replay]).toEqual([{ seq: 2, code: "needs_replay" }, true, stop]);
    });
  });

  test("what a login key signed is not loose for it, and it never drops it; the older member holds none of it, and stops again when it is shown it in the place of other entries", async () => {
    const [other, higher] = [await row(turnsOn, [service, {}], [service, {}], [service, {}], [service, {}]), await memberOf(loginLog, 2, letsIn("full"))];
    await expectShown(higher, answer(last(byLogin), other.slice(3)), stuckAt(6), letsIn("full"));
    await expectShown(higher, answer(turnsOn, other), stuckAt(3), letsIn("full"));
    const loose = await shownEntries(await memberOf([...root, turnsOn], 1), answer(turnsOn, other));
    expect([loose.stopped, loose.member, await shownEntries(loose.member, answer(turnsOn, [enters, ...byLogin]))])
      .toEqual([null, await memberOf([...root, turnsOn, ...other], 1), { ...quiet, dropped_from: enters.seq, member: { entries: texts([...root, turnsOn]), state: { ...loose.member.state, needs_replay: place(enters) } }, ...stuckAt(enters.seq, "needs_replay") }]);
  });
  test("the entry that lets the key in is part of the list for it: it is not dropped either", async () => {
    const higher = await memberOf([...root, turnsOn, enters], 2, letsIn("full"));
    expect(higher.state.footing).toEqual(place(enters));
    await expectShown(higher, answer(turnsOn, await row(turnsOn, [service, {}])), stuckAt(3), letsIn("full"));
  });
  test("an older member holds, where it stops, what the other holds there; after its update it replays its copy and the rest of the log, and holds what the other holds", async () => {
    const [older, higher] = [await replay(loginLog, 1), await memberOf(loginLog, 2, letsIn("full"))];
    const om = must(older.member);
    const updated = await rp(loginLog, 2, om.state, letsIn("full"));
    expect([om.state, updated.stopped, updated.member, signerPower(higher.state, phone.key)])
      .toEqual([{ ...(await stateOf([...root, turnsOn], 2)), level: 1, behind: turnsOn.seq, needs_replay: place(enters) }, null, higher, null]);
  });
  test("an update turns no entry that a member took loose: what it could not read it reads, and its rows and its footing are as they were", async () => {
    const links = [...root, turnsOn, ...(await row(turnsOn, [owner, add(watch, "bound")], [phone, later(2, { ends: watch })], [stranger, {}], [owner, {}]))];
    const older = await replay(links, 1);
    const om = must(older.member);
    const updated = await rp(om.entries, 2, om.state);
    expect([older.stopped, updated.took.map(({ outcome }) => outcome.outcome), older.took.map(({ outcome }) => outcome.outcome), must(updated.member).state])
      .toEqual([null, older.took.map(({ outcome }) => (outcome.outcome === "cannot_read" ? "reads" : outcome.outcome)), ["reads", "reads", "cannot_read", "reads", "cannot_read", "passed_over", "reads"], { ...om.state, level: 2, behind: null }]);
  });

  describe("a proof lets in the signer of its own entry only, and only a key that was never made a signer", () => {
    test("a proof that names another key than the signer of its entry lets nobody in: the entry is passed over, and loose", async () => {
      const [links, plain] = [[...root, turnsOn, enters], await stateOf([...root, turnsOn], 2)];
      for (const key of [stranger, late, phone, owner]) for (const power of ["full", "bound"] as const) expect([await outcomeOf(links, 2, letsIn(power, key)), await stateOf(links, 2, letsIn(power, key))]).toEqual([passedOver("signer_unknown"), plain]);
      expect([(await outcomesOf(loginLog, 2, letsIn("full", stranger))).slice(3), await stateOf(loginLog, 2, letsIn("full", stranger))])
        .toEqual([[passedOver("signer_unknown"), passedOver("signer_unknown"), passedOver("signer_unknown")], plain]);
    });
    test("a key that a proof made a signer and an ends ended does not come back by an adds either, as a key that an adds made does not: out is out", async () => {
      const { entries, tail, state } = await evalSteps([...root, turnsOn, enters], [[owner, { ends: login }], [owner, add(login)], [login, { ends: owner }]], 2, letsIn("full"));
      expect([tail, who(state), state.signers[login.key], state.footing]).toEqual([[reads(), passedOver("key_reused"), passedOver("signer_unknown")], { owner: "full", phone: "full" }, rowBy("full", enters, null, at(entries, 0)), place(at(entries, 1))]);
    });
    test("a key that a proof made a signer and an ends ended does not come back by a second proof: out is out", async () => {
      const [out, again, signs] = await row(enters, [owner, { ends: login }], [login, loginDraft()], [login, { ends: phone }]) as [Link, Link, Link];
      const proof: KeyProof = (held) => (held.hash === enters.hash || held.hash === again.hash ? { key: login.key, power: "full" } : null);
      const links = [...root, turnsOn, enters, out, again, signs];
      const state = await stateOf(links, 2, proof);
      expect([(await outcomesOf(links, 2, proof)).slice(3), state.signers[login.key], state.footing, who(state)])
        .toEqual([[reads(null), reads(), passedOver("signer_unknown"), passedOver("signer_unknown")], rowBy("full", enters, null, out), place(out), { owner: "full", phone: "full" }]);
    });
    test("a proof for a key that an adds made a signer and an ends ended lets nobody in, and its entry is loose: the footing stays, and the entry can be dropped", async () => {
      const [out, again] = await row(turnsOn, [owner, { ends: phone }], [phone, loginDraft()]) as [Link, Link];
      const [links, under] = [[...root, turnsOn, out, again], await stateOf([...root, turnsOn, out], 2)];
      for (const power of ["full", "bound"] as const) {
        const proof = letsIn(power, phone, again);
        const state = await stateOf(links, 2, proof);
        expect([await outcomeOf(links, 2, proof), state, state.footing, state.signers[phone.key]]).toEqual([passedOver("signer_unknown"), under, place(out), rowBy("full", addPhone, owner, out)]);
      }
      const [proof, other] = [letsIn("full", phone, again), await on(out, owner, {})];
      const r = await shownEntries(await memberOf(links, 2, proof), answer(out, [other]), proof);
      expect([r.dropped_from, r.stuck, r.stopped, listHead(r.member)]).toEqual([4, false, null, place(other)]);
    });
    test("a proof changes no key that is a signer: an entry that a signer signed is read as any entry of its signer's, and the key keeps its power", async () => {
      for (const [key, has, namedPower] of [[watch, "bound", "full"], [phone, "full", "bound"], [owner, "full", "bound"]] as const) {
        const byIt = await on(addInvite, key, loginDraft(1));
        const proof = letsIn(namedPower, key, byIt);
        const state = await stateOf([...base, byIt], 2, proof);
        expect([await outcomeOf([...base, byIt], 2, proof), state, state.footing, signerPower(state, key.key)]).toEqual([reads(has), await stateOf([...base, byIt], 2), place(byIt), has]);
      }
    });
  });

  test("an adds that names such a key is judged as it is written, whatever power the proof named: the key ends with the power of the adds", async () => {
    for (const power of ["full", "bound"] as const) {
      const named = await on(enters, owner, add(login, power));
      const links = [...root, turnsOn, enters, named];
      const [asFull, asBound] = [await stateOf(links, 2, letsIn("full")), await stateOf(links, 2, letsIn("bound"))];
      expect([signerPower(asFull, login.key), signerPower(asBound, login.key), madeOf(asFull), madeOf(asBound), asFull.signers[login.key], asFull.signers, (await replay(links, 1)).stopped])
        .toEqual([power, power, ["owner", "phone", "login"], ["owner", "phone", "login"], rowBy(power, named, owner), asBound.signers, { seq: enters.seq, code: "needs_replay" }]);
    }
  });
  test("a full signer, or the key itself, ends such a key as it ends any other", async () => {
    for (const by of [owner, login]) {
      const { entries, state } = await evalSteps([...root, turnsOn, enters], [[by, { ends: login }]], 2, letsIn("bound"));
      expect([who(state), state.signers[login.key]]).toEqual([{ owner: "full", phone: "full" }, rowBy("bound", enters, null, at(entries, 0))]);
    }
  });
  test("an entry that names such a key in adds and in ends applies both: the key is out, and is never made a signer again", async () => {
    const { entries, tail, state } = await evalSteps([...root, turnsOn, enters], [[owner, add(login, "full", { ends: login })], [owner, add(login)]], 2, letsIn("full"));
    expect([tail, who(state), madeOf(state), state.signers[login.key]]).toEqual([[reads(), passedOver("key_reused")], { owner: "full", phone: "full" }, ["owner", "phone", "login"], rowBy("full", at(entries, 0), owner, at(entries, 0))]);
  });
  test("a proof is handed bytes of its own: what it does to them, when it is asked or later, changes no entry that comes back and no entry it was judged from", async () => {
    const token = Uint8Array.from([7, 1, 7, 2, 7, 3]);
    const [rises, first, second] = await row(addInvite, [owner, later()], [login, loginDraft(2, { change: { own: [{ name: "token", value: token }] } })], [stranger, loginDraft(2, { change: { own: [{ name: "token", value: token }] } })]) as [Link, Link, Link];
    const handed: HeldEntry[] = [];
    const spoils: KeyProof = (held) => {
      handed.push(held);
      for (const { entry, body } of handed) for (const b of [entry.body, entry.signature, ...body.own.map((f) => f.value)]) b.fill(0);
      return held.hash === first.hash ? { key: login.key, power: "full" } : null;
    };
    const above = await memberOf([...base, rises], 2);
    const [shown, replayed] = [await shownEntries(above, answer(rises, [first, second]), spoils), await rp([...base, rises, first, second], 2, null, spoils)];
    for (const took of [shown.took, replayed.took.slice(base.length + 1)]) {
      expect(took.map(({ held, outcome }) => [outcome.outcome, entryToText(held.entry), entryHash(held.entry.body) === held.hash, held.body.own.map((f) => [f.name, [...f.value]])]))
        .toEqual([["reads", first.text, true, [["token", [...token]]]], ["passed_over", second.text, true, [["token", [...token]]]]]);
    }
    expect(handed.length).toBe(4);
    const { held } = at((await replay([...base, rises, first], 2)).took, base.length + 1);
    judgeEntry(above.state, held, spoils);
    expect([handed.length, entryToText(held.entry), [...at(held.body.own, 0).value]]).toEqual([5, first.text, [...token]]);
  });
  test("the proof is asked only for an entry of a level above 1 that the list already needs: for one that the member reads, whose signer has no row and that carries no adds and no ends; a member that is behind is not asked, and stops there", async () => {
    const asked: string[] = [];
    const never: KeyProof = (held) => { asked.push(held.hash); return null; };
    const out = await on(turnsOn, owner, { ends: phone });
    const entries = await row(out, [login, loginDraft()], [login, loginDraft(3)], [login, loginDraft(2, { adds: [late, "full"] })], [login, loginDraft(2, { ends: owner })], [owner, loginDraft()], [phone, loginDraft()], [stranger, loginDraft(1)], [stranger, loginDraft()], [owner, later(3)], [machine, loginDraft()]);
    const links = [...root, turnsOn, out, ...entries];
    const higher = await replay(links, 2, never);
    expect([asked, higher.stopped, higher.member?.state.behind, (await replay(links, 2, letsIn("full", machine, at(entries, 9)))).stopped])
      .toEqual([[at(entries, 0).hash, at(entries, 7).hash], { seq: at(entries, 9).seq, code: "needs_replay" }, at(entries, 8).seq, higher.stopped]);
    asked.length = 0;
    expect([asked, (await stateOf(links, 3, never)).behind]).toEqual([[at(entries, 0).hash, at(entries, 7).hash, at(entries, 9).hash], null]);
    asked.length = 0;
    const lower = await replay(links, 1, never);
    expect([asked, lower.stopped, lower.member !== null && isBehind(lower.member.state)]).toEqual([[], { seq: at(entries, 0).seq, code: "needs_replay" }, true]);
  });
});

describe("a saved state", () => {
  test("is plain data: JSON saves it, readSignersState reads it again, and the member goes on from it", async () => {
    const member = await memberOf([...base, fell]);
    const saved = JSON.stringify(member.state);
    const loaded = must(readSignersState(JSON.parse(saved), member.state.level), "the saved state does not read");
    const fromLoaded = await shownEntries({ entries: member.entries, state: loaded }, answer(fell, afterFell));
    expect([loaded, JSON.stringify(loaded), Object.values(loaded.signers).map(Object.isFrozen), fromLoaded, fromLoaded.member])
      .toEqual([member.state, saved, Object.keys(member.state.signers).map(() => true), await shownEntries(member, answer(fell, afterFell)), await memberOf(behindLog)]);
  });
  test("a state of a higher level reads again: a row that a proof made, and one whose key came in and went in one entry", async () => {
    const [both, added, byItself] = [await on(enters, owner, add(login, "bound", { ends: login })), await row(at(byLogin, 0), [owner, add(login, "bound")]), await on(enters, login, add(login, "bound"))];
    const [laterState, itself] = [await stateOf([...root, turnsOn, enters, at(byLogin, 0), ...added], 2, letsIn("full")), await stateOf([...root, turnsOn, enters, byItself], 2, letsIn("full"))];
    expect([laterState.signers[late.key], laterState.signers[login.key], itself.signers[login.key]]).toEqual([rowBy("bound", at(byLogin, 0), login), rowBy("bound", at(added, 0), owner), rowBy("bound", byItself, login)]);
    for (const state of [await stateOf(loginLog, 2, letsIn("full")), await stateOf([...root, turnsOn, enters, both], 2, letsIn("full")), laterState, itself]) {
      const saved = JSON.stringify(state);
      const read = readSignersState(JSON.parse(saved), state.level);
      expect([read, JSON.stringify(read)]).toEqual([state, saved]);
    }
  });
  test("members it does not name are left out, also those of a state that begins with it", async () => {
    const state = await stateOf(base);
    expect(readSignersState({ ...state, head: place(addInvite), first_signer: owner.key, footing: { ...state.footing, text: "x" }, signers: Object.fromEntries(Object.entries(state.signers).map(([k, r]) => [k, { ...r, as: "device", label: "x" }])) }, state.level)).toEqual(state);
  });
  test("anything that has not its form, or does not agree with itself, is null", async () => {
    const { state } = await evalSteps(base, [[owner, later(3)], [owner, { ends: watch }]]);
    expect([readSignersState(state, state.level), state.level, state.needs, state.behind, state.footing.seq, state.signers[watch.key]?.ended]).toEqual([state, 1, 3, 4, 5, 5]);
    const [hash, first] = ["ab".repeat(32), state.signers[owner.key]];
    const withRow = (key: Key, change: object): unknown => ({ ...state, signers: { ...state.signers, [key.key]: { ...state.signers[key.key], ...change } } });
    const withPhoneInvite = (ended: number | null) => ({ ...state, signers: { ...state.signers, [phone.key]: { ...state.signers[phone.key], ended }, [invite.key]: { ...state.signers[invite.key], by: phone.key } } });
    const broken: readonly unknown[] = [
      null, undefined, "state", 7, [], [state],
      ...[0, 1.5, "1", -1, 2 ** 53, 3].map((level) => ({ ...state, level })), ...[hash.toUpperCase(), "", 7].map((list) => ({ ...state, list })),
      ...[null, { seq: -1, hash }, { seq: 5, hash: "x" }, { seq: "5", hash }].map((footing) => ({ ...state, footing })),
      { ...state, footing: { seq: 0, hash }, behind: 0, signers: { [owner.key]: first } }, ...[0, "3", 1].map((needs) => ({ ...state, needs })),
      ...[null, 6, -1, 1.5, "4", undefined].map((behind) => ({ ...state, behind })), ...[null, "x", [], [first], {}].map((signers) => ({ ...state, signers })),
      { ...state, signers: { ...state.signers, x: rowBy("bound", addPhone, owner) } }, ...[null, "full", []].map((bad) => ({ ...state, signers: { ...state.signers, [late.key]: bad } })),
      ...[{ power: "admin" }, { power: undefined }, { seq: -1 }, { seq: 1.5 }, { seq: "1" }, { seq: 6 }, { by: "x" }, { by: undefined }, { by: 7 }, { by: "constructor" }, { by: "__proto__" }, { by: stranger.key }, { by: null }, { by: watch.key }, { ended: -1 }, { ended: "2" }, { ended: undefined }, { ended: 0 }, { ended: 6 }, { seq: 0, by: phone.key }].map((c) => withRow(phone, c)),
      withRow(invite, { by: watch.key }), withRow(invite, { by: invite.key }), withPhoneInvite(2),
      ...[{ by: phone.key }, { by: null }, { power: "bound" }, { seq: 1 }].map((c) => withRow(owner, c)),
    ];
    for (const value of broken) expect([value, readSignersState(value, 3)]).toEqual([value, null]);
    for (const name of Object.keys(state)) expect([name, readSignersState(Object.fromEntries(Object.entries(state).filter(([k]) => k !== name)), 3)]).toEqual([name, null]);
    for (const change of [{ ended: 1 }, { ended: 5 }, { seq: 5, ended: 5 }, { power: "bound" }]) { const value: unknown = withRow(phone, change); expect([change, readSignersState(value, state.level) as unknown]).toEqual([change, value]); }
    for (const ended of [null, 3]) { const value: unknown = withPhoneInvite(ended); expect([ended, readSignersState(value, state.level) as unknown]).toEqual([ended, value]); }
  });
  test("a stop at its footing is that very entry: one that names another hash in that place does not read", async () => {
    const lower = must(roundTrip(await stateOf(base, 2), 1), "the saved state does not read");
    expect([lower.needs_replay, lower.footing]).toEqual([place(addInvite), place(addInvite)]);
    for (const level of [1, 2, 3]) expect([level, roundTrip(lower, level), readSignersState({ ...lower, needs_replay: { seq: addInvite.seq, hash: addPhone.hash } }, level)]).toEqual([level, lower, null]);
  });
});

describe("one entry judged", () => {
  test("an entry of another list is the caller's mistake: judgeEntry refuses it, and no footing moves onto it", async () => {
    const elsewhere = await genesis(phone);
    const [{ held }, state] = [at((await replay([elsewhere, await on(elsewhere, phone, {})])).took, 1), await stateOf(base)];
    expect([held.list === state.list, signerPower(state, phone.key)]).toEqual([false, "full"]);
    expect(() => judgeEntry(state, held)).toThrow(RangeError);
  });
  test("an entry at or under the state's footing is the caller's mistake too: judgeEntry refuses it, and the footing does not move back onto it", async () => {
    const { member, took } = await replay(base);
    const { state } = must(member);
    expect(state.footing.seq).toBe(base.length - 1);
    for (const { held } of took) expect(() => judgeEntry(state, held)).toThrow(RangeError);
    const next = await on(last(base), owner, {});
    expect(judgeEntry(state, await entryHolds(entryFromText(next.text), last(took).held)).state.footing).toEqual(place(next));
  });
});

describe("a level", () => {
  test("is a whole number from 1 for every function that makes a state, as it is for readSignersState: any other is the caller's mistake, and no state is made", async () => {
    const [member, { held }, next] = [await memberOf(base), at((await replay([g])).took, 0), at((await replay([...base, await on(addInvite, owner, {})])).took, base.length).held];
    for (const level of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      const state = { ...member.state, level };
      expect([level, readSignersState(state, 3)]).toEqual([level, null]);
      await expect(rp(base, level, null)).rejects.toBeInstanceOf(RangeError);
      await expect(rp([], level, null)).rejects.toBeInstanceOf(RangeError);
      expect(() => firstSignersState(held, level)).toThrow(RangeError);
      expect(() => judgeEntry(state, next)).toThrow(RangeError);
      await expect(shownEntries({ entries: member.entries, state }, answer(addInvite, []))).rejects.toBeInstanceOf(RangeError);
    }
    for (const level of [1, 2, 1000, Number.MAX_SAFE_INTEGER]) {
      const [first, replayed] = [firstSignersState(held, level), await stateOf(base, level)];
      expect([level, first.level, replayed.level, roundTrip(first, level), roundTrip(replayed, level)]).toEqual([level, level, level, first, replayed]);
    }
  });
});

describe("replaying from entry 0", () => {
  test("no entry, an entry 0 that does not hold, and one that is not the list it was given", async () => {
    expect([
      await rp([], 1, null), await rp([`${g.text}=`, addPhone.text], 1, null), await rp([addPhone.text], 1, null),
      await replayEntries(texts(root), 1, { saved: null, given: "ab".repeat(32) }), (await replayEntries(texts(root), 1, { saved: null, given: g.hash })).member,
    ]).toEqual([{ member: null, took: [], stopped: null, stuck: false }, noMember(0, "entry_malformed", false), noMember(0, "chain_broken", false), noMember(0, "list_mismatch", false), await memberOf(root)]);
  });
  test("told the saved state, a replay that begins with another entry 0 than the saved member's is of another list: it makes no member, and names list_mismatch", async () => {
    const saved = await memberOf([g]);
    expect([saved.state.footing, await rp([await genesis(phone)], 1, saved.state), (await rp([g], 1, saved.state)).member]).toEqual([place(g), noMember(0, "list_mismatch"), saved]);
  });
  test("told the saved state, a replay in which an entry under the saved footing does not hold makes no member: those are not the member's entries, and what comes before that entry is a shorter history than its own", async () => {
    const saved = await memberOf(base);
    const past = await rp([...texts(base), badlySigned(await on(addInvite, owner, {}))], 1, saved.state);
    expect([saved.state.footing, await rp([g.text, addPhone.text, badlySigned(addWatch), addInvite.text], 1, saved.state), past.member, past.stopped, past.stuck])
      .toEqual([place(addInvite), noMember(2, "signature_invalid"), saved, { seq: 4, code: "signature_invalid" }, false]);
  });
  test("told the saved state, a replay that brings another entry at the saved footing, one that holds, is another history under it: it makes no member, and names chain_broken", async () => {
    const saved = await memberOf(base);
    expect(await rp([g, addPhone, addWatch, await on(addWatch, owner, add(late, "bound"))], 1, saved.state)).toEqual(noMember(3, "chain_broken"));
  });
  test("it stops at the first entry that does not hold and keeps the ones before it", async () => {
    const r = await rp([...base, at(real, 0), at(real, 1)], 1, null);
    expect([r.stopped, r.member]).toEqual([{ seq: 4, code: "chain_broken" }, await memberOf(base)]);
  });
  test("a replay never goes back: an entry that does not continue the one before it stops it there, also after a loose entry, and its result names the stop", async () => {
    const [loose2, signed2, on3] = [await on(addPhone, stranger, {}), await on(addPhone, phone, {}), await on(await on(addPhone, owner, add(watch, "bound")), owner, {})];
    const [replayed, afterSigned] = [await rp([...root, loose2, on3], 1, null), await rp([...root, signed2, on3], 1, null)];
    expect([replayed.stopped, replayed.took.length, replayed.member, replayed.took.map((t) => t.outcome.outcome), afterSigned.stopped, afterSigned.stuck, afterSigned.took.length, Object.keys(afterSigned).sort()])
      .toEqual([{ seq: 3, code: "chain_broken" }, 3, await memberOf([...root, loose2]), ["reads", "reads", "passed_over"], { seq: 3, code: "chain_broken" }, false, 3, ["member", "stopped", "stuck", "took"]]);
    expect(await shownEntries(await memberOf(root), answer(addPhone, [loose2, on3]))).toMatchObject({ stopped: null, stuck: false, asks_after: 1 });
    expect(await shownEntries(await memberOf(root), answer(addPhone, [signed2, on3]))).toMatchObject({ ...stuckAt(3), asks_after: null });
  });
  test("a replay's proof is read once: another put in its place while a signature is checked decides nothing", async () => {
    const [list, never]: [string[], KeyProof] = [texts([...root, turnsOn, enters]), () => null];
    const unchanged = await rp(list, 2, null, never);
    expect([last(unchanged.took).outcome, last((await rp(list, 2, null, letsIn("full"))).took).outcome]).toEqual([passedOver("signer_unknown"), reads(null)]);
    const options: { saved: null; proof: KeyProof } = { saved: null, proof: never };
    expect(await whileVerifying(() => { options.proof = letsIn("full"); }, () => replayEntries(list, 2, options))).toEqual(unchanged);
  });

  test("over random lists, a replay by a member that reads every entry either takes every entry it was given or names where it stopped: exactly where the envelope says that an entry does not hold on the one before it", async () => {
    const { next, pick } = makeRng(20261115);
    async function firstFault(list: readonly string[]): Promise<ListStop | null> {
      let before: HeldEntry | null = null;
      for (const [seq, text] of list.entries()) {
        try { const e = entryFromText(text); before = before === null ? (await firstState(e)).first : await entryHolds(e, before); }
        catch (e) { if (!(e instanceof ListEntryError)) throw e; return { seq, code: e.code }; }
      }
      return null;
    }
    const FAULTS = { prev: "chain_broken", seq: "chain_broken", list: "chain_broken", signature: "signature_invalid", form: "entry_malformed" } as const;
    const [insiders, counts] = [[owner, phone, watch], { lists: 0, whole: 0, stopped: 0, prevAfterLoose: 0, prevAfterSigned: 0 }];
    for (let round = 0; round < 150; round++) {
      const links: Link[] = [g, addPhone, addWatch];
      for (let i = 0, len = 2 + next(6); i < len; i++) {
        const by = next(3) === 0 ? pick([stranger, service]) : pick(insiders);
        const draft: Draft = next(4) === 0 ? later() : next(3) === 0 ? { ends: pick([watch, invite, late]) } : next(3) === 0 ? add(pick([invite, late, machine]), pick(["full", "bound"] as const)) : {};
        links.push(await on(last(links), by, draft));
      }
      const list = texts(links);
      let [fault, atPlace]: [keyof typeof FAULTS | null, number] = [null, -1];
      if (next(3) > 0) {
        atPlace = 3 + next(links.length - 3);
        fault = pick(["prev", "prev", "prev", "seq", "list", "signature", "form"] as const);
        const [before, by, elsewhere] = [at(links, atPlace - 1), pick(insiders), await on(at(links, atPlace - 2), owner, add(login, "bound"))];
        const put = fault === "prev" ? await on(elsewhere, by, {}) : fault === "seq" ? await on(before, by, { change: { seq: atPlace + 1 } }) : fault === "list" ? await on(before, by, { change: { list: otherList } }) : fault === "signature" ? await on(before, by, { signedWith: stranger }) : await on(before, by, {});
        list[atPlace] = fault === "form" ? `${put.text}=` : put.text;
      }
      const [level, stop] = [2 + (round % 2), await firstFault(list)];
      expect([round, stop]).toEqual([round, fault === null ? null : { seq: atPlace, code: FAULTS[fault] }]);
      const result = await rp(list, level, null);
      const taken = stop === null ? list.length : stop.seq;
      expect([round, result.stopped, result.member?.entries.length, result.took.length]).toEqual([round, stop, taken, taken]);
      if (stop !== null) expect([round, result.member]).toEqual([round, (await rp(list.slice(0, stop.seq), level, null)).member]);
      counts.lists++;
      counts[stop === null ? "whole" : "stopped"]++;
      const beforeIt = fault === "prev" ? result.took[atPlace - 1]?.outcome : undefined;
      if (beforeIt !== undefined) counts[beforeIt.outcome === "passed_over" && beforeIt.loose ? "prevAfterLoose" : "prevAfterSigned"]++;
    }
    expect([counts.lists, counts.whole, counts.stopped, counts.prevAfterLoose + counts.prevAfterSigned, counts.prevAfterLoose >= 13]).toEqual([150, 44, 106, 51, true]);
  }, 60_000);

  test("judgeEntry turns on no row but those the entry names: on those rows alone it gives the same outcome and the same rows", async () => {
    const { took } = await replay([...base, ...(await row(addInvite, [stranger, { ends: owner }], [owner, later(2, { adds: [late, "full"], ends: watch })], [invite, { kind: "join" }], [watch, {}], [late, add(phone)], [phone, { ends: phone }], [late, { ends: stranger }], [invite, { ends: invite }]))]);
    let state = firstSignersState(at(took, 0).held, 1);
    for (const { held } of took.slice(1)) {
      const { signer, adds, ends } = held.body;
      const namedKeys = [signer, ...(adds ? [adds.key] : []), ...(ends === undefined ? [] : [ends])];
      const keepNamed = (rows: SignersState["signers"]) => Object.fromEntries(Object.entries(rows).filter(([k]) => namedKeys.includes(k)));
      const [whole, onNamed] = [judgeEntry(state, held), judgeEntry({ ...state, signers: keepNamed(state.signers) }, held)];
      expect([onNamed.outcome, { ...onNamed.state, signers: {} }, onNamed.state.signers]).toEqual([whole.outcome, { ...whole.state, signers: {} }, keepNamed(whole.state.signers)]);
      state = whole.state;
    }
    expect(took.map((t) => t.outcome.outcome)).toEqual(["reads", "reads", "reads", "reads", "passed_over", "cannot_read", "reads", "passed_over", "passed_over", "reads", "passed_over", "reads"]);
  });

  test("judgeEntry gives the state that replaying gives, entry by entry", async () => {
    const { took, member } = await replay([...base, ...(await row(addInvite, [stranger, {}], [owner, later(2, { ends: watch })], [invite, { kind: "join" }], [phone, add(late)]))]);
    let state = firstSignersState(at(took, 0).held, 1);
    for (const taken of took.slice(1)) { const judged = judgeEntry(state, taken.held); expect(judged.outcome).toEqual(taken.outcome); state = judged.state; }
    expect([took.length, state]).toEqual([8, must(member).state]);
  });

  test("the envelope's vectors stop a member where the envelope says, and it takes every entry of the ones that hold", async () => {
    const dir = join(import.meta.dir, "account-list-vectors", "envelope");
    const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
    const stopped: string[] = [];
    for (const file of files) {
      const vector = JSON.parse(readFileSync(join(dir, file), "utf8")) as { given_list?: string; entries: { text: string }[]; expect: { stops?: ListStop } };
      const result = await replayEntries(vector.entries.map((e) => e.text), 1, vector.given_list === undefined ? { saved: null } : { saved: null, given: vector.given_list });
      const { stops } = vector.expect;
      if (stops === undefined) expect([file, result.stopped, result.member?.entries.length]).toEqual([file, null, vector.entries.length]);
      else { stopped.push(file); expect([file, result.stopped, result.member?.entries.length ?? 0]).toEqual([file, stops, stops.seq]); }
    }
    expect([stopped.length > 30, files.length > stopped.length]).toEqual([true, true]);
  });
});

describe("the vectors of signers/ and unreadable/", () => {
  const SIGNERS = [
    "signer-unknown", "signer-service-key", "signer-ended", "signer-machine-key", "adds-by-bound", "adds-key-again", "ends-other-by-bound", "ends-self", "ends-not-a-signer",
    "adds-and-ends-one-entry", "ends-last-full", "signer-not-device", "loose-one-then-list", "loose-several-then-list", "loose-same-again", "loose-under-signer", "loose-head-before",
    "footing-other-history", "footing-head-before", "head-other-at-shown-entry", "loose-same-then-list", "loose-not-at-higher-level",
  ];
  const SIGNERS_SECOND = [
    "seq-wrong-after-footing", "other-list-after-footing", "prev-other-after-footing", "footing-replaced", "head-before-footing-no-entry", "head-before-past-footing",
    "same-entry-other-signature", "forged-in-place-of-loose", "proof-entry-not-loose", "proof-cannot-change-made-key", "adds-and-ends-one-key", "proof-names-another-key",
    "proof-key-ended-stays-out", "proof-for-ended-adds-key", "adds-for-ended-proof-key", "device-out-of-form-signs", "took-every-name",
  ];
  const UNREADABLE = ["later-kind-by-drive-device", "later-kind-by-unknown-key", "later-kind-by-invite-key", "later-kind-v1", "known-kind-higher-v", "needs-from-copy", "remove-after-later-kind", "remove-by-device-added-after", "replay-after-update"];
  const UNREADABLE_SECOND = ["adds-and-ends-one-key-level-1", "needs-passed-over", "replay-by-a-lower-level"];
  const GOING_BACK = [...SIGNERS.slice(12), ...SIGNERS_SECOND.slice(0, 8)];
  const SHOWS = [...GOING_BACK, "adds-and-ends-one-key-level-1", "replay-by-a-lower-level"];
  const ASKS_AFTER: Readonly<Record<string, number>> = { "head-before-past-footing": 1 };
  interface VectorEntry { fields: [string, string][]; body: string; signature: string; text: string; hash: string }
  interface Vector {
    name: string; keys: Record<string, { pkcs8: string; spki: string }>; entries: VectorEntry[];
    shown?: { entries: VectorEntry[]; head: ListPlace }; lets_in?: { seq: number; key: string; power: SignerPower }[]; replay?: { level: number };
    expect: { took: { seq: number; outcome: TakenOutcome["outcome"]; code?: PassedOverCode }[]; state: SignersState; head?: ListPlace; stops?: ListStop; stuck?: boolean; replay?: { member: SignersState | null; stops: ListStop | null; stuck: boolean } };
  }
  const load = (folder: string) => {
    const dir = join(import.meta.dir, "account-list-vectors", folder);
    const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
    return { files, vectors: files.map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as Vector) };
  };
  const [signers, unreadable] = [load("signers"), load("unreadable")];
  const vectors = [...signers.vectors, ...unreadable.vectors];
  const named = (name: string): Vector => must(vectors.find((i) => i.name === name), `no vector ${name}`);
  const [GENERATED, GENERATED_SEED] = [150, 20261118];
  const fieldOf = (entry: VectorEntry, name: string) => new Map(entry.fields).get(name);
  const shownAfter = (shown: NonNullable<Vector["shown"]>, entriesLength: number) => (shown.entries[0] === undefined ? entriesLength - 1 : Number(fieldOf(shown.entries[0], "seq")) - 1);
  const proofOf = (vector: Vector): KeyProof => (held) => { const f = vector.lets_in?.find((i) => i.seq === held.body.seq); return f ? { key: f.key, power: f.power } : null; };
  const verifyVec = (item: VectorEntry) => verifySignature(fromBase64Url(item.body), fromBase64Url(item.signature), fieldOf(item, "signer") ?? "");
  async function run(vector: Vector, level = vector.expect.state.level) {
    const held = await rp(vector.entries.map((e) => e.text), level, null, proofOf(vector));
    if (held.member === null || held.stopped !== null) throw new Error(`${vector.name}: its entries do not all hold`);
    const { shown } = vector;
    if (shown === undefined) return { member: held.member, took: held.took, shown: null };
    return { member: held.member, took: held.took, shown: await shownEntries(held.member, { after: shownAfter(shown, held.member.entries.length), entries: shown.entries.map((e) => e.text), head: shown.head }, proofOf(vector)) };
  }

  test("there is one file for every vector named, and no other", () => {
    expect([signers.files, unreadable.files]).toEqual([[...SIGNERS, ...SIGNERS_SECOND].map((n) => `${n}.json`).sort(), [...UNREADABLE, ...UNREADABLE_SECOND].map((n) => `${n}.json`).sort()]);
    for (const set of [signers, unreadable]) for (const [i, v] of set.vectors.entries()) expect(`${v.name}.json`).toBe(set.files[i] ?? "");
  });
  test.each(vectors.map((vector) => [vector.name, vector] as const))("%s", async (_name, vector) => {
    const { member, took, shown } = await run(vector);
    const { expect: expected } = vector;
    expect([
      readSignersState(expected.state, expected.state.level),
      took.slice(1).map(({ held, outcome }) => ({ seq: held.body.seq, outcome: outcome.outcome, ...(outcome.outcome === "passed_over" ? { code: outcome.code } : {}) })),
      expected.took.map((i) => i.seq),
    ]).toEqual([expected.state, expected.took, vector.entries.slice(1).map((_, i) => i + 1)]);
    for (const item of expected.took) expect(Object.keys(item)).toEqual(item.outcome === "passed_over" ? ["seq", "outcome", "code"] : ["seq", "outcome"]);
    if (shown === null) {
      expect([SHOWS.includes(vector.name), Object.keys(expected), member.state, member.entries.length]).toEqual([false, ["took", "state"], expected.state, vector.entries.length]);
    } else {
      expect([SHOWS.includes(vector.name), Object.keys(vector.shown ?? {}), Object.keys(expected), expected.head !== undefined, listHead(shown.member), shown.member.state, shown.stopped, shown.stuck, shown.asks_after]).toEqual([
        true, ["entries", "head"], [...(shown.stopped === null ? ["took", "head", "state"] : ["took", "head", "state", "stops", "stuck"]), ...(vector.replay === undefined ? [] : ["replay"])],
        true, expected.head ?? { seq: -1, hash: "" }, expected.state, expected.stops ?? null, expected.stuck ?? false, ASKS_AFTER[vector.name] ?? null,
      ]);
      if (vector.replay !== undefined) {
        const again = await rp(shown.member.entries, vector.replay.level, shown.member.state, proofOf(vector));
        expect({ member: again.member?.state ?? null, stops: again.stopped, stuck: again.stuck }).toEqual(expected.replay ?? { member: null, stops: null, stuck: false });
      }
    }
  });
  test("adds-for-ended-proof-key at level 1: behind from entry 1, the member stops at the key's first entry, for which a proof may be asked; as far as it goes it holds what the member of level 2 holds", async () => {
    const vector = named("adds-for-ended-proof-key");
    const list = vector.entries.map((e) => e.text);
    const [older, newer] = [await rp(list, 1, null, proofOf(vector)), await rp(list.slice(0, 2), 2, null, proofOf(vector))];
    expect([older.stopped, older.member?.entries.length, older.member?.state.signers, older.member?.state.footing]).toEqual([{ seq: 2, code: "needs_replay" }, 2, newer.member?.state.signers, newer.member?.state.footing]);
  });
  test("every vector, taken by a member of every level from 1 to the highest that it or one of its entries names: as far as a member goes it has passed over what a member of a higher level has, and holds the same rows and the same footing; it stops short of the other only for a replay", async () => {
    const faults: string[] = [];
    let [pairs, short] = [0, 0];
    const trace = (took: readonly TakenEntry[]) => took.map(({ held, outcome }) => `${held.hash} ${outcome.outcome === "passed_over" ? outcome.code : "taken"}`);
    const holds = ({ signers: s, footing, needs }: SignersState) => ({ signers: s, footing, needs });
    for (const vector of vectors) {
      const [list, proof, { shown }] = [vector.entries.map((e) => e.text), proofOf(vector), vector];
      const top = Math.max(vector.expect.state.level, ...[...vector.entries, ...(shown?.entries ?? [])].map((e) => Number(fieldOf(e, "v"))));
      for (let low = 1; low < top; low++) for (let high = low + 1; high <= top; high++) {
        pairs++;
        const where = `${vector.name}, level ${low} beside level ${high}`;
        const lower = await rp(list, low, null, proof);
        const lm = must(lower.member, `${vector.name}: entry 0 does not hold`);
        const far = lm.entries.length;
        if (lower.stopped !== null) { short++; if (lower.stopped.code !== "needs_replay" || !isBehind(lm.state)) faults.push(`${where}: the lower member stops, and not for a replay`); }
        const higher = await rp(list.slice(0, far), high, null, proof);
        if (higher.member === null || higher.stopped !== null || !isDeepStrictEqual([trace(lower.took), holds(lm.state)], [trace(higher.took), holds(higher.member.state)])) { faults.push(`${where}: their own copies differ`); continue; }
        if (shown === undefined || far < list.length) continue;
        const show = (m: ListMember) => shownEntries(m, { after: shownAfter(shown, far), entries: shown.entries.map((e) => e.text), head: shown.head }, proof);
        const [below, above] = [await show(lm), await show(higher.member)];
        if (below.stopped?.code === "needs_replay") {
          short++;
          if (!isBehind(below.member.state) || !isDeepStrictEqual(trace(below.took), trace(above.took).slice(0, below.took.length))) faults.push(`${where}: before it stops for a replay, the lower member takes the answer otherwise`);
          continue;
        }
        const ends = (r: typeof below) => [trace(r.took), r.stopped, r.stuck, r.asks_after, r.dropped_from, r.member.entries, holds(r.member.state)];
        if (!isDeepStrictEqual(ends(below), ends(above))) faults.push(`${where}: the answer ends otherwise`);
      }
    }
    expect([faults, pairs > 0, short > 0]).toEqual([[], true, true]);
  });
  test("every entry of a vector is its text, hashes to its hash and shows its fields; every key it names is a TEST ONLY pair of its own", async () => {
    const encoder = new TextEncoder();
    for (const vector of vectors) {
      const known = Object.values(vector.keys).map((k) => k.spki);
      const namedKeys = [...Object.entries(vector.expect.state.signers).flatMap(([k, r]) => (r.by === null ? [k] : [k, r.by])), ...(vector.lets_in ?? []).map((i) => i.key)];
      for (const item of [...vector.entries, ...(vector.shown?.entries ?? [])]) {
        const entry = entryFromText(item.text);
        expect([item.text, entryHash(entry.body), readFields(entry.body).map(({ name, value }) => [name, new TextDecoder().decode(value)])]).toEqual([`${item.body}.${item.signature}`, item.hash, item.fields]);
        namedKeys.push(...item.fields.filter(([n]) => n === "signer" || n === "adds" || n === "ends").map(([, v]) => v));
      }
      expect([namedKeys.length > 2, new Set(namedKeys).size, namedKeys.every((k) => known.includes(k))]).toEqual([true, known.length, true]);
      for (const [name, { pkcs8, spki }] of Object.entries(vector.keys)) {
        const privateKey = await crypto.subtle.importKey("pkcs8", new Uint8Array(fromBase64Url(pkcs8)), P256, false, ["sign"]);
        const message = encoder.encode(vector.name);
        expect([name.startsWith("TEST-ONLY-"), isListKeyEncoding(spki), await verifySignature(message, new Uint8Array(await crypto.subtle.sign(SIGN, privateKey, message)), spki)]).toEqual([true, true, true]);
      }
    }
  });
  const outcomes = async (name: string) => (await run(named(name))).took.map(({ outcome }) => (outcome.outcome === "passed_over" ? outcome.code : `${outcome.outcome}${outcome.behind ? " behind" : ""}`));
  test("signers/: each entry that is passed over, and why", async () => {
    const expected: [string, string[]][] = [
      ["signer-unknown", ["reads", "signer_unknown", "reads"]], ["signer-service-key", ["reads", "signer_unknown", "signer_unknown"]],
      ["signer-ended", ["reads", "reads", "reads", "signer_unknown"]], ["signer-machine-key", ["reads", "reads", "reads", "signer_unknown"]],
      ["adds-by-bound", ["reads", "reads", "signer_not_allowed"]], ["adds-key-again", ["reads", "reads", "reads", "key_reused", "reads", "key_reused"]],
      ["ends-other-by-bound", ["reads", "reads", "reads", "signer_not_allowed"]], ["ends-self", ["reads", "reads", "reads"]],
      ["ends-not-a-signer", ["reads", "already_out", "reads", "reads", "already_out"]], ["adds-and-ends-one-entry", ["reads", "reads", "already_out", "reads"]],
      ["ends-last-full", ["reads", "reads", "reads", "signer_not_allowed", "signer_unknown"]], ["signer-not-device", ["reads", "reads", "reads"]],
    ];
    for (const [name, list] of expected) expect([name, await outcomes(name)]).toEqual([name, list]);
  });
  test("signer-not-device: a device entry that is out of its kind's form still makes its key a signer, and that key's adds applies", () => {
    const { entries, expect: expected } = named("signer-not-device");
    const [first, outOfForm, byIt] = entries.map((e) => new Map(e.fields)) as [Map<string, string>, Map<string, string>, Map<string, string>];
    expect([outOfForm.get("kind"), outOfForm.get("power"), [...outOfForm.keys()].filter((n) => !["adds", "issued_at", "kind", "label", "list", "power", "prev", "seq", "signer", "v"].includes(n)).length, byIt.get("signer"), expected.state.signers]).toEqual([
      "device", "full", 1, outOfForm.get("adds") ?? "", {
        [first.get("signer") ?? ""]: { power: "full", seq: 0, by: first.get("signer") ?? "", ended: null },
        [outOfForm.get("adds") ?? ""]: { power: "full", seq: 1, by: first.get("signer") ?? "", ended: null },
        [byIt.get("adds") ?? ""]: { power: "bound", seq: 2, by: outOfForm.get("adds") ?? "", ended: null },
      },
    ]);
  });
  test("unreadable/: what a member of the vector's level does with each entry", async () => {
    const b = "reads behind";
    const expected: [string, string[]][] = [
      ["later-kind-by-drive-device", ["reads", "reads", "reads", "reads", "reads", "cannot_read behind", b, b, b, b, b]], ["replay-after-update", new Array<string>(11).fill("reads")],
      ["later-kind-by-unknown-key", ["reads", "reads", "signer_unknown", "reads"]], ["later-kind-by-invite-key", ["reads", "reads", "cannot_read"]],
      ["later-kind-v1", ["reads", "reads", "reads"]], ["known-kind-higher-v", ["reads", "cannot_read behind"]],
      ["needs-from-copy", ["reads", "reads", "cannot_read behind", "cannot_read behind", "signer_unknown", "cannot_read behind"]],
      ["remove-after-later-kind", ["reads", "reads", "cannot_read behind", b]], ["remove-by-device-added-after", ["reads", "reads", "cannot_read behind", b, b]],
    ];
    for (const [name, list] of expected) expect([name, await outcomes(name)]).toEqual([name, list]);
    expect([named("replay-after-update").entries, named("later-kind-by-drive-device").expect.state.level, named("replay-after-update").expect.state.level]).toEqual([named("later-kind-by-drive-device").entries, 1, 2]);
  });
  test("going back: what each vector's member holds, drops and takes", async () => {
    const rows: readonly (readonly [string, number, number, number | null, number, number, boolean])[] = [
      ["loose-one-then-list", 3, 1, 2, 2, 4, false], ["loose-several-then-list", 5, 1, 2, 4, 6, false], ["loose-same-again", 4, 1, null, 0, 4, false],
      ["loose-under-signer", 4, 1, null, 1, 5, false], ["loose-head-before", 5, 1, 2, 2, 4, false], ["footing-other-history", 3, 2, null, 0, 3, true],
      ["footing-head-before", 3, 2, null, 0, 3, true], ["loose-not-at-higher-level", 4, 3, null, 0, 4, true], ["seq-wrong-after-footing", 3, 2, null, 1, 4, false],
      ["other-list-after-footing", 3, 2, null, 1, 4, false], ["prev-other-after-footing", 3, 2, null, 1, 4, true], ["head-other-at-shown-entry", 3, 2, null, 1, 4, true],
      ["loose-same-then-list", 4, 2, 3, 1, 4, false], ["footing-replaced", 3, 2, null, 0, 3, true], ["head-before-footing-no-entry", 3, 2, null, 0, 3, true],
      ["head-before-past-footing", 4, 1, null, 0, 4, false], ["same-entry-other-signature", 4, 1, null, 0, 4, false], ["forged-in-place-of-loose", 3, 1, null, 0, 3, false],
    ];
    for (const [name, held, footing, dropped, took, now, stuck] of rows) {
      const { member, shown } = await run(named(name));
      const s = must(shown, `${name} shows nothing`);
      expect([name, member.entries.length, member.state.footing.seq, s.dropped_from, s.took.length, s.member.entries.length, s.stuck]).toEqual([name, held, footing, dropped, took, now, stuck]);
    }
    expect([named("loose-same-again").shown?.entries, named("loose-under-signer").expect.state.footing.seq, named("loose-not-at-higher-level").expect.state.level]).toEqual([named("loose-same-again").entries.slice(2), 4, 2]);
  });
  test("the head of each answer: the last entry it shows, but for the one that names another entry than it shows; four lie before the member's own head", () => {
    for (const name of GOING_BACK) {
      const { shown, entries } = named(name);
      const s = must(shown, `${name} shows nothing`);
      const lastShown = s.entries.at(-1);
      if (lastShown !== undefined && name !== "head-other-at-shown-entry") expect([name, s.head]).toEqual([name, { seq: Number(fieldOf(lastShown, "seq")), hash: lastShown.hash }]);
      expect([name, s.head.seq < entries.length - 1]).toEqual([name, ["loose-head-before", "footing-head-before", "head-before-footing-no-entry", "head-before-past-footing"].includes(name)]);
    }
    const stop = named("footing-head-before");
    const sh = must(stop.shown);
    expect([sh.entries, stop.expect.stops, stop.expect.stuck, sh.head.seq < stop.expect.state.footing.seq, sh.head.hash !== at(stop.entries, sh.head.seq).hash])
      .toEqual([[], { seq: sh.head.seq, code: "chain_broken" }, true, true, true]);
  });
  test("the state after going back is as if the member had never seen the loose entries", async () => {
    for (const name of ["loose-one-then-list", "loose-several-then-list", "loose-head-before"]) {
      const vector = named(name);
      const clean = await rp([...vector.entries.slice(0, 2), ...(vector.shown?.entries ?? [])].map((e) => e.text), 1, null);
      expect([name, clean.stopped, clean.member?.state]).toEqual([name, null, vector.expect.state]);
    }
  });
  test("the three vectors of an entry that fails right after one the member has just taken: only the one that fails in its prev alone is stuck", async () => {
    const [bySeq, byList, byPrev] = [named("seq-wrong-after-footing"), named("other-list-after-footing"), named("prev-other-after-footing")];
    const list = at(byPrev.entries, 0).hash;
    for (const [vector, wrong, stuck] of [[bySeq, "seq", false], [byList, "list", false], [byPrev, "prev", true]] as const) {
      const [third, fourth] = [must(vector.shown?.entries[0]), must(vector.shown?.entries[1])];
      const outOfOrder = [fieldOf(fourth, "seq") === "4" ? "" : "seq", fieldOf(fourth, "list") === list ? "" : "list", fieldOf(fourth, "prev") === third.hash ? "" : "prev"].join("");
      expect([vector.name, vector.entries.map((i) => i.hash), third.hash, vector.expect.head, vector.expect.state, vector.expect.stops, vector.expect.state.footing, await verifyVec(fourth), outOfOrder, vector.expect.stuck])
        .toEqual([vector.name, byPrev.entries.map((i) => i.hash), at(byPrev.shown?.entries ?? [], 0).hash, { seq: 3, hash: third.hash }, byPrev.expect.state, { seq: 4, code: "chain_broken" }, { seq: 3, hash: third.hash }, true, wrong, stuck]);
    }
    expect(isListHash(fieldOf(at(byPrev.shown?.entries ?? [], 1), "prev") ?? "")).toBe(true);
  });
  test("head-other-at-shown-entry: its head names another entry than the one it shows there; whole and cut in two, the member takes that entry, stops at the head's place, stuck, and takes no further entry", async () => {
    const vector = named("head-other-at-shown-entry");
    const { member, shown: whole } = await run(vector);
    const [w, s] = [must(whole), must(vector.shown)];
    const [third, fourth] = [must(s.entries[0]), must(s.entries[1])];
    const cameTo = (r: Awaited<ReturnType<typeof shownEntries>>) => ({ ...r, took: tookHashes(r) });
    const honest = await shownEntries(member, { after: 2, entries: [third.text, fourth.text], head: { seq: 4, hash: fourth.hash } });
    expect([fieldOf(third, "seq"), fieldOf(fourth, "seq"), fieldOf(fourth, "prev") === third.hash, await verifyVec(third), await verifyVec(fourth), s.head.seq, s.head.hash === third.hash, isListHash(s.head.hash), listHead(w.member), w.member.state.footing, cameTo(await shownEntries(member, { after: 2, entries: [third.text], head: s.head })), honest.stopped, honest.stuck, honest.asks_after, cameTo(honest).took])
      .toEqual(["3", "4", true, true, true, 3, false, true, { seq: 3, hash: third.hash }, { seq: 3, hash: third.hash }, cameTo(w), null, false, null, [third.hash, fourth.hash]]);
    expect(cameTo(w)).toMatchObject({ took: [third.hash], ...stuckAt(3), asks_after: null, dropped_from: null });
  });
  test("loose-same-then-list: the answer shows the member's entry 2 again and names as its head another entry 3 than its own; whole and cut in two, the member ends on that entry", async () => {
    const vector = named("loose-same-then-list");
    const { member, shown: whole } = await run(vector);
    const [w, s] = [must(whole), must(vector.shown)];
    const [second, third] = [must(s.entries[0]), must(s.entries[1])];
    const ends = (r: Awaited<ReturnType<typeof shownEntries>>) => [r.stopped, r.stuck, r.asks_after, listHead(r.member), r.member.state.footing];
    const first = await shownEntries(member, { after: 1, entries: [second.text], head: s.head }, proofOf(vector));
    expect([member.state.level, member.state.footing.seq, member.entries.length, second.hash === at(vector.entries, 2).hash, third.hash === at(vector.entries, 3).hash, s.head, ends(w), w.dropped_from, tookHashes(w), first.took.length, first.dropped_from, first.asks_after, first.stopped, first.member, ends(await shownEntries(first.member, { after: 2, entries: [third.text], head: s.head }, proofOf(vector)))])
      .toEqual([2, 2, 4, true, false, { seq: 3, hash: third.hash }, [null, false, null, s.head, s.head], 3, [third.hash], 0, null, null, null, member, ends(w)]);
  });
  test("an honest answer is never caught by its head: each answer whose head is the last entry it shows ends the same under a head that lies past everything, and cut in two at every place", async () => {
    const honest = GOING_BACK.filter((n) => { const { shown } = named(n); return shown !== undefined && shown.entries.at(-1)?.hash === shown.head.hash; });
    expect([honest, honest.length]).toEqual([GOING_BACK.filter((n) => !["footing-head-before", "head-before-footing-no-entry", "head-before-past-footing", "head-other-at-shown-entry"].includes(n)), 14]);
    const far = { seq: 1000, hash: "ab".repeat(32) };
    const cameTo = (r: Awaited<ReturnType<typeof shownEntries>>) => ({ ...r, took: tookHashes(r) });
    let cuts = 0;
    for (const name of honest) {
      const vector = named(name);
      const { member, shown: whole } = await run(vector);
      const [w, s] = [must(whole), must(vector.shown)];
      const [shownTexts, after, proof] = [s.entries.map((e) => e.text), shownAfter(s, member.entries.length), proofOf(vector)];
      expect([name, cameTo(await shownEntries(member, { after, entries: shownTexts, head: far }, proof))]).toEqual([name, cameTo(w)]);
      cuts += await expectCutMatches(async () => member, after, shownTexts, s.head, cameTo, cameTo(w), name, proof);
    }
    expect(cuts).toBe(11);
  });
  test("same-entry-other-signature and forged-in-place-of-loose are what their names say", async () => {
    const same = named("same-entry-other-signature");
    for (const [i, shownEntry] of (same.shown?.entries ?? []).entries()) {
      const own = at(same.entries, i + 2);
      expect([shownEntry.hash, shownEntry.body, shownEntry.signature === own.signature, await verifyVec(own), await verifyVec(shownEntry)]).toEqual([own.hash, own.body, false, true, true]);
    }
    const forged = at(named("forged-in-place-of-loose").shown?.entries ?? [], 0);
    expect([same.shown?.entries.length, await verifyVec(forged), forged.hash]).toEqual([2, false, at(named("footing-replaced").shown?.entries ?? [], 0).hash]);
  });
  test("the three cases of a proof that lets nobody in: each entry is passed over, and the footing stays under it", () => {
    for (const [name, atPlace] of [["proof-names-another-key", 2], ["proof-key-ended-stays-out", 4], ["proof-for-ended-adds-key", 4]] as const) {
      const { entries, lets_in, expect: expected } = named(name);
      expect([name, entries.length - 1, lets_in?.some((i) => i.seq === atPlace), at(expected.took, atPlace - 1), expected.state.footing.seq, expected.state.level, expected.state.signers[fieldOf(at(entries, atPlace), "signer") ?? ""]?.ended ?? "no row"])
        .toEqual([name, atPlace, true, { seq: atPlace, outcome: "passed_over", code: "signer_unknown" }, atPlace - 1, 2, name === "proof-names-another-key" ? "no row" : 3]);
    }
  });
  test("loose-not-at-higher-level: a member of level 1 holds what the login key signed as loose entries", async () => {
    const lower = await rp(named("loose-not-at-higher-level").entries.map((e) => e.text), 1, null);
    expect([lower.member?.state.footing.seq, Object.keys(lower.member?.state.signers ?? {}).length, lower.member?.state.behind]).toEqual([1, 1, 1]);
  });

  async function vectorKeys(): Promise<Map<string, Key>> {
    const keys = new Map<string, Key>();
    for (const vector of vectors) for (const [name, { pkcs8, spki }] of Object.entries(vector.keys)) {
      if (keys.has(name)) continue;
      keys.set(name, { name, key: spki, pair: { privateKey: await crypto.subtle.importKey("pkcs8", new Uint8Array(fromBase64Url(pkcs8)), P256, false, ["sign"]), publicKey: await crypto.subtle.importKey("spki", new Uint8Array(fromBase64Url(spki)), P256, true, ["verify"]) } });
    }
    return keys;
  }

  test("generated histories, the same in every run, each taken by every level below the one that reads everything, as a replay, as answers, and after loose entries that the log has since replaced, and saved and read back by every lower build, which replays it: a member that has not stopped holds the signers and the footing of a member that reads everything and holds the same entries; a member that has stopped places no entry to sign, takes none and answers for no key, through answers, a saved state and replays, also by a lower level, until a replay takes the entry it stopped at; and no member answers a power for a key that its copy has ended", async () => {
    const keys = await vectorKeys();
    const keyOf = (name: string): Key => must(keys.get(`TEST-ONLY-${name}`), `the vectors have no key ${name}`);
    const [first, others, nobody] = [keyOf("owner"), ["device", "watch", "late-device", "login", "machine-own", "invite"].map(keyOf), keyOf("service")];
    const everyKey = [first, ...others, nobody].map((k) => k.key);
    const { next, pick } = makeRng(GENERATED_SEED);
    const counts = { cases: 0, free: 0, members: 0, stopped: 0, stoppedAtLoose: 0, downgrades: 0, noMember: 0, lowered: 0, loweredNoMember: 0, behindToTheEnd: 0, letIn: 0, endedProofKeyAdded: 0, keysEnded: 0, races: 0, looseReplaced: 0 };
    for (let round = 0; round < GENERATED; round++) {
      const [here, lets] = [`seed ${GENERATED_SEED}, case ${round}`, new Map<string, SignerPower>()];
      const proof: KeyProof = (held) => { const p = lets.get(held.hash); return p === undefined ? null : { key: held.body.signer, power: p }; };
      const [insiders, log, asks]: [Key[], Link[], number[]] = [[first], [await genesis(first)], []];
      let [namedDraft, top]: [Draft | null, number] = [null, 1];
      const entry = async (v: number, ending: readonly Key[]) => {
        const [what, added] = [next(9), pick(others)];
        const draft: Draft = what < 2 ? later(v) : what < 4 ? add(added, pick(["full", "full", "bound"] as const), { v }) : what === 4 ? { v, ends: pick(ending) } : what === 5 ? add(added, "full", { v, ends: pick(ending) }) : what === 6 && namedDraft !== null ? namedDraft : loginDraft(Math.max(2, v));
        const asksProof = draft.kind === "later_login";
        const by = asksProof || next(5) === 0 ? pick(others) : pick(insiders);
        if (draft === namedDraft) counts.races++;
        namedDraft = draft.adds !== undefined || draft.ends !== undefined ? draft : null;
        if (draft.adds !== undefined) insiders.push(draft.adds[0]);
        if (asksProof) asks.push(log.length);
        const link = await on(last(log), by, draft);
        log.push(link);
        top = Math.max(top, draft.v ?? 1);
        if (!asksProof || next(5) >= 3) return;
        lets.set(link.hash, next(3) === 0 ? "bound" : "full");
        insiders.push(by);
        if (next(2) === 1) return;
        counts.endedProofKeyAdded++;
        namedDraft = null;
        for (const [signer, step] of [[first, { ends: by }], [first, add(by)], [by, { ends: first }]] as const) log.push(await on(last(log), signer, step));
      };
      if (round % 3 === 2) {
        counts.free++;
        for (let len = 4 + next(7); len > 0; len--) await entry(next(3) === 0 ? 2 : next(4) === 0 ? 3 : 1, [...insiders, ...others]);
        if (top === 1) log.push(await on(last(log), first, later()));
        top = Math.max(top, 2);
      } else {
        const rises = 2 + next(2);
        for (let needs = 1; needs <= rises; needs++) {
          if (needs > 1) log.push(await on(last(log), first, later(needs)));
          for (let len = (needs === 1 ? 0 : 1) + next(2); len > 0; len--) await entry(1 + next(needs), needs < rises ? [...insiders.slice(1), ...others] : [...insiders, ...others]);
        }
        top = rises;
      }
      const [byHash, list, logHead, read] = [new Map(log.map((l) => [l.hash, l])), texts(log), place(last(log)), new Map<string, { member: ListMember; took: readonly TakenEntry[] }>()];
      const rpOf = (entries: readonly string[], lvl: number, saved: SignersState | null) => replayEntriesOf(entries, lvl, { saved, proof });
      const upToDate = async (entries: readonly string[]) => {
        const key = `${entries.length} ${last(entries)}`;
        let found = read.get(key);
        if (found === undefined) {
          const { member, took, stopped } = await rpOf(entries, top, null);
          if (member === null || stopped !== null || isBehind(member.state)) throw new Error(`${here}: the member that reads everything does not take these ${entries.length} entries`);
          read.set(key, found = { member, took });
        }
        return found;
      };
      const endedBy = (took: readonly TakenEntry[]) => took.flatMap(({ held, outcome }) => (held.body.ends !== undefined && outcome.outcome !== "passed_over" ? [held.body.ends] : []));
      const whole = await upToDate(list);
      if (whole.took.some(({ outcome }) => outcome.outcome === "reads" && outcome.power === null)) counts.letIn++;
      counts.keysEnded += new Set(endedBy(whole.took)).size;

      const beside = async (member: ListMember, where: string) => {
        counts.members++;
        const { state } = member;
        const { member: other, took } = await upToDate(member.entries);
        expect([where, state.signers, state.footing, state.needs, roundTrip(state)]).toEqual([where, other.state.signers, other.state.footing, other.state.needs, state]);
        for (const key of endedBy(took)) expect([where, key, signerPower(state, key), signerPower(other.state, key)]).toEqual([where, key, null, null]);
        const places = signingPlace(member, listHead(member));
        if (state.needs_replay === undefined) expect([where, places, everyKey.map((k) => signerPower(state, k))]).toEqual([where, signingPlace({ entries: member.entries, state: other.state }, listHead(member)), everyKey.map((k) => signerPower(other.state, k))]);
        else expect([where, places, isBehind(state), everyKey.filter((k) => signerPower(state, k) !== null)]).toEqual([where, null, true, []]);
      };

      const stopped = async (member: ListMember, level: number, where: string) => {
        counts.stopped++;
        const { entries, state } = member;
        const stop = must(state.needs_replay, `${where}: not stopped`);
        const stoppedAt = must(byHash.get(stop.hash), `${where}: not stopped at an entry of this case`);
        const [stays, head]: [ListStop, ListPlace] = [{ seq: stop.seq, code: "needs_replay" }, listHead(member)];
        const other = await on({ text: last(entries), seq: head.seq, hash: head.hash, list: state.list }, first, { kind: "later" });
        const nothing: Awaited<ReturnType<typeof shownEntriesOf>> = { ...quiet, member, stopped: stays, stuck: true };
        expect([where, entries.length, signingPlace(member, head), signingPlace(member, logHead), judgeEntryOf(state, await entryHolds(entryFromText(other.text), last((await upToDate(entries)).took).held), proof), await rpOf(entries, level, state)])
          .toEqual([where, stop.seq, null, null, { outcome: { outcome: "stops", code: "needs_replay" }, state }, { member, took: expect.anything(), stopped: stays, stuck: true }]);
        for (const shown of [[stoppedAt.text], [other.text], list.slice(stop.seq)]) expect([where, await shownEntriesOf(member, { after: head.seq, entries: shown, head: logHead }, proof)]).toEqual([where, nothing]);
        const higher = await rpOf(entries, top, state);
        const hm = must(higher.member, `${where}: the replay holds no entry`);
        expect([where, higher.stopped, higher.stuck, hm.state.needs_replay, (await shownEntriesOf(hm, { after: head.seq, entries: list.slice(stop.seq), head: logHead }, proof)).member]).toEqual([where, stays, true, stop, hm]);
        await beside(hm, `${where}, replayed by the level that reads everything`);
        for (let lower = 1; lower < level; lower++) for (const given of [entries, [...entries, stoppedAt.text]]) {
          const below = await rpOf(given, lower, state);
          counts.downgrades++;
          expect([where, lower, roundTrip(state, lower), below.stopped, below.stuck]).toEqual([where, lower, state, stays, true]);
          if (below.member === null) { counts.noMember++; expect([where, lower, below.took]).toEqual([where, lower, []]); }
          else { expect([where, lower, below.member.entries, below.member.state.needs_replay]).toEqual([where, lower, entries, stop]); await beside(below.member, `${where}, replayed by level ${lower}`); }
        }
        for (const by of new Set([level, top])) {
          const wrong = await rpOf([...entries, other.text], by, state);
          expect([where, by, wrong.stopped, wrong.stuck, wrong.member?.entries, wrong.member?.state.needs_replay]).toEqual([where, by, { seq: stop.seq, code: "chain_broken" }, true, entries, stop]);
        }
        const on2 = await rpOf([...entries, stoppedAt.text], top, state);
        const om2 = must(on2.member, `${where}: the replay holds no entry`);
        expect([where, await rpOf([...entries, stoppedAt.text], level, state), on2.stopped, on2.stuck, om2.state.needs_replay])
          .toEqual([where, { member, took: expect.anything(), stopped: stays, stuck: true }, null, false, undefined]);
        await beside(om2, `${where}, gone on`);
        const caught = await shownEntriesOf(om2, { after: om2.state.footing.seq, entries: list.slice(om2.state.footing.seq + 1), head: logHead }, proof);
        expect([where, caught.stopped, caught.asks_after, caught.member]).toEqual([where, null, null, whole.member]);
      };

      const lowered = async (member: ListMember, from: number, where: string) => {
        for (let lower = 1; lower < from; lower++) {
          const reloaded = must(roundTrip(member.state, lower), `${where}: the saved state does not read by level ${lower}`);
          expect([where, lower, reloaded.needs_replay, reloaded.level, reloaded.footing, reloaded.signers, (await rpOf(member.entries, from, reloaded)).member])
            .toEqual([where, lower, member.state.footing, member.state.level, member.state.footing, member.state.signers, member]);
          await beside({ entries: member.entries, state: reloaded }, `${where}, read by level ${lower}`);
          const below = await rpOf(member.entries, lower, reloaded);
          counts.lowered++;
          if (below.member === null) { counts.loweredNoMember++; expect([where, lower, below.took, below.stuck, below.stopped?.code]).toEqual([where, lower, [], true, "needs_replay"]); }
          else { expect([where, lower, below.member.state.footing, below.member.state.signers]).toEqual([where, lower, member.state.footing, member.state.signers]); await beside(below.member, `${where}, replayed by level ${lower}`); }
        }
      };
      await lowered(whole.member, top, `${here}, the member that reads everything`);

      for (let level = 1; level < top; level++) {
        const where = `${here}, level ${level} beside ${top}`;
        const own = await rpOf(list, level, null);
        const om = must(own.member, `${where}: entry 0 does not hold`);
        await beside(om, `${where}, a replay`);
        const stop = om.state.needs_replay;
        expect([where, own.stopped, own.stuck, om.entries.length]).toEqual(stop === undefined ? [where, null, false, list.length] : [where, { seq: stop.seq, code: "needs_replay" }, true, stop.seq]);
        if (stop !== undefined) await stopped(om, level, `${where}, a replay`);
        else { if (isBehind(om.state)) counts.behindToTheEnd++; await lowered(om, level, `${where}, a replay`); }

        let { member } = await rpOf(list.slice(0, 1), level, null);
        while (member !== null && member.entries.length < list.length && member.state.needs_replay === undefined) {
          const from = member.entries.length;
          const ans = await shownEntriesOf(member, { after: from - 1, entries: list.slice(from, from + 1 + next(3)), head: logHead }, proof);
          expect([where, ans.asks_after, ans.dropped_from, ans.stopped === null || ans.stopped.code === "needs_replay"]).toEqual([where, null, null, true]);
          await beside(member = ans.member, `${where}, as answers, at ${ans.member.entries.length}`);
        }
        expect([`${where}, as answers`, member]).toEqual([`${where}, as answers`, om]);

        const from = asks.length > 0 && next(2) === 0 ? pick(asks) : 1 + next(log.length - 1);
        const loose: Link[] = [];
        for (let count = 1 + next(2); count > 0; count--) { const l = await on(loose.length > 0 ? last(loose) : at(log, from - 1), nobody, next(2) === 0 ? {} : loginDraft()); loose.push(l); byHash.set(l.hash, l); }
        const whereLoose = `${where}, loose entries from ${from}`;
        const hm = must((await rpOf([...list.slice(0, from), ...texts(loose)], level, null)).member, `${where}: entry 0 does not hold`);
        await beside(hm, whereLoose);
        const shown = await shownEntriesOf(hm, { after: hm.state.footing.seq, entries: list.slice(hm.state.footing.seq + 1), head: logHead }, proof);
        const heldStop = hm.state.needs_replay;
        if (heldStop === undefined) { expect([whereLoose, shown.asks_after, shown.member]).toEqual([whereLoose, null, om]); if (shown.dropped_from !== null) counts.looseReplaced++; }
        else { expect([whereLoose, shown.took, shown.member]).toEqual([whereLoose, [], hm]); if (loose.some((l) => l.hash === heldStop.hash)) { counts.stoppedAtLoose++; await stopped(hm, level, `${whereLoose}, stopped at one of them`); } }
      }
      counts.cases++;
    }
    expect(counts).toEqual({ cases: GENERATED, free: 50, members: 1975, stopped: 148, stoppedAtLoose: 53, downgrades: 80, noMember: 26, lowered: 278, loweredNoMember: 81, behindToTheEnd: 88, letIn: 44, endedProofKeyAdded: 53, keysEnded: 55, races: 25, looseReplaced: 148 });
  }, 120_000);
});

describe("every state that a test of this file was given", () => {
  test("reads again from its saved form, as it was", async () => {
    await memberOf(base);
    expect(made.size).toBeGreaterThan(0);
    const unread = [...made].filter(([saved]) => !isDeepStrictEqual(readSignersState(JSON.parse(saved), JSON.parse(saved).level), JSON.parse(saved))).map(([saved, maker]) => [maker, saved]);
    expect(unread).toEqual([]);
  });
});
