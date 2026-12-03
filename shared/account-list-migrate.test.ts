import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join as joinPath } from "node:path";
import {
  LIST_LEVEL, admitsDevice, holdsPc, listView, namesFields, readNames, replayList, sealEpoch, signCard, signListEntry,
  type ListNames, type ListSigner, type ListState,
} from "./account-list.ts";
import { epochKeyCommitment, newEpochKey, nextEpoch, openSealed, sealFields, type EpochKey } from "./account-list-seal.ts";
import {
  LIST_LINK_PREFIX, LIST_NAMING_PREFIX, MIGRATION_ANSWER_SECONDS, MIGRATION_CARRIED_MAX, MIGRATION_KNOWN_SECONDS, MIGRATION_RUNNING_SECONDS, MIGRATION_WITNESS_SECONDS, MigrationError, addedItself, devicePlace,
  heirOf, heldNaming, heldOut, heldVouches, joinVerdict, migrationPlan, namingBytes, ownEvidence, pinVerdict, rekeys, signMigration, signNaming, signRotation, signVouch, standsFor, standsFor as heldBy, linkBytes,
  type JoinRefusal, type JoinVerdict, type KnownDevice, type KnownPc, type LetIn, type MigratingDevice, type MigrationKnown, type MigrationPlan, type MigrationSeals, type MigrationStart, type Naming,
  type PcAnswer, type PcHow, type PcWitness, type PinRefusal, type PinVerdict, type SignedNaming, type SignedVouch,
} from "./account-list-migrate.ts";
import { fromBase64Url, toBase64Url } from "./relay-pair-sas.ts";

const P256 = { name: "ECDSA", namedCurve: "P-256" } as const;
const ECDH = { name: "ECDH", namedCurve: "P-256" } as const;
const DAY = MIGRATION_WITNESS_SECONDS;
const RUN = MIGRATION_RUNNING_SECONDS;
const LATE = MIGRATION_ANSWER_SECONDS;
const T0 = 1767225600;
const ACCOUNT = "TEST-ONLY-account";
const OLD = { wall: 30 * DAY, ran: 30 * DAY };

const spki = async (key: CryptoKey) => toBase64Url(new Uint8Array(await crypto.subtle.exportKey("spki", key)));
async function signer(): Promise<ListSigner> {
  const pair = await crypto.subtle.generateKey(P256, true, ["sign", "verify"]);
  return { key: await spki(pair.publicKey), privateKey: pair.privateKey };
}
interface Device extends MigratingDevice { readonly label: string }
async function device(label: string): Promise<Device> {
  const enc = await spki((await crypto.subtle.generateKey(ECDH, true, ["deriveBits"])).publicKey);
  return { label, signIn: await signer(), member: await signer(), enc, names: { label, os: "ios" } };
}
const [phone, tablet, laptop, stranger] = [await device("Phone"), await device("Tablet"), await device("Laptop"), await device("Stranger")];
const E = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const names = (label: string): ListNames => ({ label, os: "linux" });
const keys = (one: Device) => ({ signIn: one.signIn.key, member: one.member.key });
const offCurve = (() => {
  const bytes = fromBase64Url(tablet.signIn.key);
  bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1;
  return toBase64Url(bytes);
})();
const signedInAgain = async (one: Device): Promise<Device> => ({ ...one, signIn: await signer() });

function sealer(): { readonly seals: MigrationSeals; readonly keys: Map<number, EpochKey>; readonly wrapped: string[][] } {
  const map = new Map<number, EpochKey>();
  const wrapped: string[][] = [];
  const current = (epoch: number) => {
    const key = map.get(epoch);
    if (!key) throw new Error(`no key of epoch ${epoch}`);
    return key;
  };
  return {
    keys: map, wrapped,
    seals: {
      async genesis(given) {
        const epoch = newEpochKey(0);
        map.set(0, epoch);
        const opens = epochKeyCommitment({ list: "", epoch });
        return { opens, sealed: given === null ? null : { epoch: 0, bytes: await sealFields({ place: { list: "", seq: 0 }, epoch, commitment: opens, fields: namesFields(given) }) } };
      },
      async names(place, epoch, given) {
        return { epoch: epoch.epoch, bytes: await sealFields({ place, epoch: current(epoch.epoch), commitment: epoch.opens, fields: namesFields(given) }) };
      },
      async next(list, epoch, members) {
        const made = await nextEpoch({ list, current: current(epoch), members });
        map.set(made.epoch.epoch, made.epoch);
        wrapped.push(made.wraps.map((w) => w.member));
        return { opens: made.commitment, link: made.link };
      },
    },
  };
}

const plan = (devices: readonly Device[], pcs: readonly number[] = []): Pick<MigrationPlan, "devices" | "pcs"> => ({
  devices: devices.map((one) => ({ key: one.signIn.key, names: one.names })),
  pcs: pcs.map((n) => ({ endpoint: E(n), names: names(`PC ${n}`) })),
});
async function replay(texts: readonly string[]): Promise<ListState> {
  const replayed = await replayList(texts, LIST_LEVEL, { saved: null });
  if (replayed.member === null || replayed.stopped !== null) throw new Error("the list does not replay");
  return replayed.member.state;
}
async function migrated(first: Device, carried: Pick<MigrationPlan, "devices" | "pcs">, at = T0) {
  const sealed = sealer();
  const made = await signMigration(ACCOUNT, carried, first, at, sealed.seals);
  return { texts: made.entries.map((entry) => entry.text), state: made.state, sealed, list: made.list };
}
async function allowDevice(state: ListState, who: { key: string; privateKey: CryptoKey; enc: string }, by: ListSigner, at: number, opts: { power?: "full" | "bound"; rotates?: boolean } = {}) {
  return signListEntry(state, {
    kind: "device", key: who.key, power: opts.power ?? "full", role: "drive", until: null, enc: who.enc, sealed: null, rotates: opts.rotates ?? false,
    card: await signCard({ key: who.key, enc: who.enc, list: state.list, endpoint: null, invite: null }, who.privateKey),
  }, by, at);
}
async function addPcEntry(state: ListState, who: Device, n: number, by: ListSigner, at: number) {
  return signListEntry(state, {
    kind: "pc", key: who.member.key, endpoint: E(n), enc: who.enc, sealed: null,
    card: await signCard({ key: who.member.key, enc: who.enc, list: state.list, endpoint: E(n), invite: null }, who.member.privateKey),
  }, by, at);
}
const removeMember = (state: ListState, ends: string, by: ListSigner, at: number) => signListEntry(state, { kind: "remove", ends }, by, at);
async function withOffCurveCarried() {
  const born = await signMigration(ACCOUNT, plan([]), phone, T0, sealer().seals);
  const good = await signListEntry(born.entries[0]!.state, { kind: "carried", key: tablet.signIn.key, role: "drive", sealed: null }, phone.signIn, T0);
  const bad = await signListEntry(good.state, { kind: "carried", key: offCurve, role: "drive", sealed: null }, phone.signIn, T0);
  return (await signRotation(bad.state, phone, T0, null)).state;
}

type Row = Device | readonly [Device, Partial<Pick<LetIn, "wall" | "ran" | "idle">>] | LetIn;
const rows = (given: readonly Row[]): LetIn[] => given.map((one) => ("key" in one ? one : "signIn" in one ? { key: one.signIn.key, ...OLD } : { key: one[0].signIn.key, ...OLD, ...one[1] }));
const witness = (given: readonly Row[], rest: Partial<Pick<PcWitness, "removed" | "account" | "vouched">> = {}): PcWitness =>
  ({ account: rest.account ?? ACCOUNT, rows: rows(given), removed: rest.removed ?? [], vouched: rest.vouched ?? [] });
const listed = (one: Device, eligible = true): KnownDevice => ({ key: one.signIn.key, eligible, names: one.names });
const says = (given: readonly Row[], rest: Partial<PcAnswer> = {}): PcAnswer => ({ account: ACCOUNT, pinned: null, admits: rows(given), removed: [], ...rest });
const pc = (n: number, answer: PcAnswer | null, rest: Partial<Pick<KnownPc, "how" | "known">> = {}): KnownPc =>
  ({ endpoint: E(n), how: rest.how ?? "none", known: rest.known === undefined ? 30 * DAY : rest.known, says: answer, names: names(`PC ${n}`) });
const known = (devices: readonly KnownDevice[], pcs: readonly KnownPc[], removed: readonly string[] = []): MigrationKnown =>
  ({ account: ACCOUNT, self: phone.signIn.key, member: phone.member.key, devices, removed, pcs });
const started = (start: MigrationStart): MigrationPlan => { if (!start.start) throw new Error(`no start: ${start.why}`); return start.plan; };
const pinWord = (verdict: PinVerdict): PinRefusal | "pin" => (verdict.pin ? "pin" : verdict.why);
const joinWord = (verdict: JoinVerdict): JoinRefusal | "pin" => (verdict.pin ? "pin" : verdict.why);
const noPin = (why: PinRefusal, waits = false, wait: number | null = null): PinVerdict => ({ pin: false, why, waits, wait });
const noJoin = (why: JoinRefusal, rest: Partial<{ waits: boolean; wait: number | null; pcs: string[] }> = {}): JoinVerdict =>
  ({ pin: false, why, waits: rest.waits ?? false, wait: rest.wait ?? null, pcs: rest.pcs ?? [] });

async function named(state: ListState, who: Device, session: string, endpoint = E(1)): Promise<Naming> {
  const signed = await signNaming(state, { member: who.member, session, endpoint });
  if (signed === null) throw new Error("nothing to name");
  const held = await heldNaming(ACCOUNT, endpoint, session, signed);
  if (held === null) throw new Error("the naming does not hold");
  return held;
}
const namedSignIn = (state: ListState, who: Device) => named(state, { ...who, member: who.signIn }, who.signIn.key);
async function vouches(state: ListState, ...who: Device[]): Promise<PcWitness["vouched"]> {
  const signed = await Promise.all(who.map((one) => signVouch(state, one)));
  return heldVouches(ACCOUNT, state.list, signed.flatMap((one) => (one === null ? [] : [one])));
}
const code = (run: () => Promise<unknown>) => run().then(() => null, (e: unknown) => (e instanceof MigrationError ? e.code : String(e)));

describe("a day, by a PC's own two clocks", () => {
  test("a key counts when it has been let in for a day by the wall clock AND the PC has run six hours with it let in", async () => {
    const made = await migrated(phone, plan([tablet]));
    const naming = await named(made.state, phone, phone.signIn.key);
    const word = (wall: number, ran: number) => pinVerdict(made.state, naming, witness([[phone, { wall, ran }]]));
    expect([DAY, RUN]).toEqual([86400, 21600]);
    expect(pinWord(word(DAY, RUN))).toBe("pin");
    expect(word(3 * DAY, 600)).toEqual(noPin("session_new", true, RUN - 600));
    expect(word(RUN, RUN)).toEqual(noPin("session_new", true, DAY - RUN));
    expect([pinWord(word(DAY - 1, RUN)), pinWord(word(DAY, RUN - 1))]).toEqual(["session_new", "session_new"]);
    for (const odd of [-1, Number.NaN, 1.5, "86400" as unknown as number]) expect([pinWord(word(odd, RUN)), pinWord(word(DAY, odd))]).toEqual(["session_unknown", "session_unknown"]);
    expect(pinWord(pinVerdict(made.state, naming, witness([phone, [phone, { wall: 60, ran: 60 }]])))).toBe("session_new");
  });
});

describe("whom the first device carries in", () => {
  test("a device that EVERY PC it knows, and that answered, has let in for a day; and the PCs it knows by its own record", () => {
    const start = migrationPlan(known([listed(phone), listed(tablet), listed(laptop)], [pc(1, says([phone, tablet, laptop])), pc(2, says([phone, tablet]))]), 0);
    expect(started(start)).toEqual({
      devices: [{ key: tablet.signIn.key, names: tablet.names }],
      pcs: [{ endpoint: E(1), names: names("PC 1") }, { endpoint: E(2), names: names("PC 2") }],
      left: { devices: [{ key: laptop.signIn.key, why: "unwitnessed" }], pcs: [] },
    });
  });

  test("no single PC adds a key: one the service planted on one PC, or put into the directory itself, carries nothing", () => {
    const one = migrationPlan(known([listed(phone), listed(stranger)], [pc(1, says([phone, stranger])), pc(2, says([phone]))]), 0);
    expect([started(one).devices, started(one).left.devices]).toEqual([[], [{ key: stranger.signIn.key, why: "unwitnessed" }]]);
    const fake = migrationPlan(known([listed(phone), listed(stranger)], [pc(1, says([phone])), pc(8, says([phone, stranger]), { known: null }), pc(9, says([phone, stranger]), { known: 3600 })]), 0);
    expect(started(fake).left).toEqual({ devices: [{ key: stranger.signIn.key, why: "unwitnessed" }], pcs: [{ endpoint: E(8), why: "unknown_pc" }, { endpoint: E(9), why: "unknown_pc" }] });
    expect(migrationPlan(known([listed(phone)], [pc(8, says([phone]), { known: null }), pc(9, says([phone]), { known: 6 * DAY }), pc(3, null)]), LATE)).toEqual({ start: false, why: "no_witness", wait: null });
    expect(started(migrationPlan(known([listed(phone), listed(tablet)], [pc(1, says([phone, tablet]), { known: null, how: "paired" })]), 0)).devices).toHaveLength(1);
    expect([MIGRATION_KNOWN_SECONDS, ownEvidence({ how: "none", known: 7 * DAY }), ownEvidence({ how: "none", known: 7 * DAY - 1 }), ownEvidence({ how: "none", known: null }), ownEvidence({ how: "paired", known: null }),
      ownEvidence({ how: "none", known: Number.NaN })]).toEqual([604800, true, false, false, true, false]);
    const hows: PcHow[] = ["paired", "added", "ssh", "window", "none"];
    expect([hows.map((how) => addedItself({ how })), hows.map((how) => ownEvidence({ how, known: null })), addedItself({ how: "other" as PcHow })]).toEqual([[true, true, true, true, false], [true, true, true, true, false], false]);
  });

  test("a key the PCs have let in for less than a day holds the start back; after a day it is carried in", () => {
    expect(migrationPlan(known([listed(phone), listed(stranger)], [pc(1, says([phone, [stranger, { wall: 3600, ran: 3600 }]])), pc(2, says([phone, stranger]))]), 0)).toEqual({ start: false, why: "too_new", wait: DAY - 3600 });
    expect(migrationPlan(known([listed(phone), listed(tablet)], [pc(1, says([phone, [tablet, { wall: DAY, ran: 60 }]])), pc(2, says([phone, [tablet, { wall: DAY - 60, ran: RUN }]]))]), 0)).toEqual({ start: false, why: "too_new", wait: RUN - 60 });
    expect(started(migrationPlan(known([listed(phone), listed(stranger)], [pc(1, says([phone, [stranger, { wall: DAY, ran: RUN }]]))]), 0)).devices.map((r) => r.key)).toEqual([stranger.signIn.key]);
  });

  test("a PC that does not answer is no yes: the start waits until every PC the device knows has answered, three days at most", () => {
    const silent = (tried: number) => migrationPlan(known([listed(phone), listed(stranger)], [pc(1, says([phone, stranger])), pc(2, null)]), tried);
    expect([MIGRATION_ANSWER_SECONDS, silent(0), silent(LATE - 60)]).toEqual([259200, { start: false, why: "pcs_silent", wait: LATE }, { start: false, why: "pcs_silent", wait: 60 }]);
    expect(started(migrationPlan(known([listed(phone), listed(stranger)], [pc(1, says([phone, stranger])), pc(2, says([phone]))]), 0)).left.devices).toEqual([{ key: stranger.signIn.key, why: "unwitnessed" }]);
    expect(started(silent(LATE)).devices.map((r) => r.key)).toEqual([stranger.signIn.key]);
    expect(migrationPlan(known([listed(phone)], [pc(1, says([phone])), pc(2, says([], { account: "TEST-ONLY-other" })), pc(3, null, { known: null })]), 0).start).toBe(true);
  });

  test("a device the service hides is not carried in, and nothing else changes", () => {
    const start = started(migrationPlan(known([listed(phone), listed(laptop)], [pc(1, says([phone, tablet, laptop]))]), 0));
    expect([start.devices.map((r) => r.key), start.left.devices]).toEqual([[laptop.signIn.key], []]);
  });

  test("a device that was removed the day before stays out: where the service says so, where this device blocked it, and where the service lists it again", () => {
    expect(started(migrationPlan(known([listed(phone), listed(tablet, false)], [pc(1, says([phone]))], [tablet.signIn.key]), 0)).left.devices).toEqual([{ key: tablet.signIn.key, why: "removed" }]);
    expect(started(migrationPlan(known([listed(phone), listed(tablet)], [pc(1, says([phone, tablet]))], [tablet.signIn.key]), 0)).left.devices).toEqual([{ key: tablet.signIn.key, why: "removed" }]);
    const relisted = migrationPlan(known([listed(phone), listed(tablet)], [pc(1, says([phone, tablet])), pc(2, says([phone], { removed: [tablet.signIn.key] }))]), 0);
    expect([started(relisted).devices, started(relisted).left.devices]).toEqual([[], [{ key: tablet.signIn.key, why: "removed_at_pc" }]]);
  });

  test("a key the service says no PC lets in, a key that is no key, and this device's own account key", () => {
    const start = started(migrationPlan(known([listed(phone), listed(tablet, false), { key: "no-key", eligible: true, names: null }, { key: offCurve, eligible: true, names: null }, { key: phone.member.key, eligible: true, names: null }],
      [pc(1, says([phone, tablet, { key: offCurve, ...OLD }, { key: phone.member.key, ...OLD }]))]), DAY));
    expect([start.devices, start.left.devices]).toEqual([[], [{ key: tablet.signIn.key, why: "not_eligible" }, { key: "no-key", why: "form" }, { key: offCurve, why: "form" }]]);
    const waiting = (tried: number) => migrationPlan(known([listed(phone), listed(tablet, false)], [pc(1, says([phone]))]), tried);
    expect([waiting(0), waiting(DAY - 60), waiting(DAY).start]).toEqual([{ start: false, why: "too_new", wait: DAY }, { start: false, why: "too_new", wait: 60 }, true]);
  });

  test("the device's own key is held to the same, and an answer for another account is no answer", () => {
    const cases: [MigrationKnown, string, number | null][] = [
      [known([listed(tablet)], [pc(1, says([phone, tablet]))]), "self_unlisted", null],
      [known([listed(phone, false)], [pc(1, says([phone]))]), "self_unlisted", null],
      [known([listed(phone)], [pc(1, says([phone]))], [phone.signIn.key]), "self_removed", null],
      [known([listed(phone)], [pc(1, says([phone])), pc(2, says([phone], { removed: [phone.signIn.key] }))]), "self_removed", null],
      [known([listed(phone)], [pc(1, says([phone])), pc(2, says([tablet]))]), "self_unwitnessed", null],
      [known([listed(phone)], [pc(1, says([[phone, { wall: 60, ran: 60 }]]))]), "too_new", DAY - 60],
      [known([listed(phone)], [pc(1, says([phone], { account: "TEST-ONLY-other" }))]), "no_witness", null],
    ];
    for (const [input, why, wait] of cases) expect(migrationPlan(input, 0)).toEqual({ start: false, why, wait } as MigrationStart);
  });

  test("a PC is carried in by this device's own record of it, answered or not, and one named twice once", () => {
    const start = started(migrationPlan(known([listed(phone)], [pc(1, says([phone])), pc(2, null), pc(2, null), pc(3, null, { known: null, how: "ssh" }), pc(5, says([phone]), { known: null }), { ...pc(6, says([phone])), endpoint: "not-a-relay-key" }]), LATE));
    expect([start.pcs.map((r) => r.endpoint), start.left.pcs]).toEqual([[E(1), E(2), E(3)], [{ endpoint: E(5), why: "unknown_pc" }, { endpoint: "not-a-relay-key", why: "form" }]]);
  });

  test("an account with more than a list carries in: the devices a PC saw in use last are kept", async () => {
    const many = await Promise.all(Array.from({ length: MIGRATION_CARRIED_MAX + 3 }, (_, i) => device(`Device ${i}`)));
    const keyOf = (i: number) => many[i]?.signIn.key ?? "";
    const idle = (i: number) => (i === 0 ? 365 * DAY : i === 1 ? null : i === 2 ? 31 * DAY : i);
    const answer = says([phone, ...many.map((one, i): LetIn => ({ key: one.signIn.key, ...OLD, idle: idle(i) }))]);
    const start = started(migrationPlan(known([listed(phone), ...many.map((one) => listed(one))], [pc(1, answer), pc(2, null)]), LATE));
    expect([start.devices.length, start.devices[0]?.key, start.pcs, start.left.devices.map((r) => r.key), start.left.pcs.map((r) => r.why)]).toEqual([
      MIGRATION_CARRIED_MAX, keyOf(3), [], [keyOf(0), keyOf(1), keyOf(2)], ["over_limit", "over_limit"],
    ]);
    expect(started(migrationPlan(known([listed(phone), listed(many[0]!), listed(many[5]!)], [pc(1, answer)]), 0)).devices.map((r) => r.key)).toEqual([keyOf(0), keyOf(5)]);
    const made = await migrated(phone, start);
    expect([made.texts.length, made.state.carrying, listView(made.state).devices.filter((r) => r.carried).length]).toEqual([MIGRATION_CARRIED_MAX + 3, false, MIGRATION_CARRIED_MAX]);
    expect(await code(() => signMigration(ACCOUNT, { devices: [...start.devices, { key: keyOf(0), names: null }], pcs: [] }, phone, T0, sealer().seals))).toBe("too_many");
  });
});

describe("the entries of a list that carries an account in", () => {
  test("one request: entry 0 by the sign-in key, the run, the hand-over to the member key, the next epoch; every entry counts", async () => {
    const made = await migrated(phone, plan([tablet, laptop], [1, 2]));
    expect((await replayList(made.texts, LIST_LEVEL, { saved: null })).took.map((i) => i.outcome.outcome)).toEqual(Array(7).fill("counts"));
    const state = await replay(made.texts);
    expect([state, state.list]).toEqual([made.state, made.list]);
    const view = listView(state);
    expect(view.devices.map((r) => [r.key, r.carried, r.ended, r.enc])).toEqual([
      [phone.signIn.key, false, 5, phone.enc], [tablet.signIn.key, true, null, null], [laptop.signIn.key, true, null, null], [phone.member.key, false, null, phone.enc],
    ]);
    expect(view.pcs.map((r) => [r.endpoint, r.how, r.key])).toEqual([[E(1), "carried", null], [E(2), "carried", null]]);
    expect([state.account, state.carrying, state.epoch, view.signers]).toEqual([ACCOUNT, false, 1, []]);
    expect([phone.signIn, tablet.signIn, laptop.signIn, phone.member, stranger.signIn].map((one) => admitsDevice(state, one.key, T0))).toEqual([null, "drive", "drive", "drive", null]);
    expect([holdsPc(state, E(1)), holdsPc(state, E(3)), sealEpoch(state, T0)?.epoch, made.sealed.wrapped]).toEqual([true, false, 1, [[phone.enc]]]);
  });

  test("each entry seals the name of the member it lets in, under the epoch that was current", async () => {
    const made = await migrated(phone, plan([tablet], [1]));
    const key = made.sealed.keys.get(0)!;
    const replayed = await replayList(made.texts, LIST_LEVEL, { saved: null });
    const labels: (string | null)[] = [];
    for (const { held } of replayed.took.slice(0, 4)) {
      const sealed = held.body.own.find((item) => item.name === "sealed")?.value;
      const opened = sealed === undefined ? null : await openSealed({ place: { list: held.body.seq === 0 ? "" : held.list, seq: held.body.seq }, epoch: key, sealed });
      labels.push(opened !== null && opened.open ? (readNames(opened.value)?.label ?? null) : null);
    }
    expect(labels).toEqual(["Phone", "Tablet", "PC 1", "Phone"]);
  });

  test("nothing is signed, entry 0 included, for a key off the curve, one of the device's own, a relay key out of form, or a device's own key that is none", async () => {
    const bad: ListSigner = { key: offCurve, privateKey: tablet.member.privateKey };
    const refused: [Pick<MigrationPlan, "devices" | "pcs">, Device][] = [
      [{ devices: [{ key: tablet.signIn.key, names: null }, { key: offCurve, names: null }], pcs: [] }, phone],
      [{ devices: [], pcs: [{ endpoint: "not-a-relay-key", names: null }] }, phone],
      [{ devices: [{ key: phone.member.key, names: null }], pcs: [] }, phone],
      [{ devices: [{ key: phone.signIn.key, names: null }], pcs: [] }, phone],
      [plan([]), { ...phone, member: bad }], [plan([]), { ...phone, enc: offCurve }], [plan([]), { ...phone, signIn: bad }],
    ];
    for (const [carried, first] of refused) {
      const sealed = sealer();
      expect(await code(() => signMigration(ACCOUNT, carried, first, T0, sealed.seals))).toBe("key_invalid");
      expect(sealed.keys.size).toBe(0);
    }
  });
});

describe("a device that was signed in before the list", () => {
  test("it learns from the list that it was carried in, and hands its place to its member key", async () => {
    const made = await migrated(phone, plan([tablet, laptop]));
    expect([devicePlace(made.state, keys(tablet)), devicePlace(made.state, keys(phone)), devicePlace(made.state, keys(stranger))]).toEqual([{ at: "carried", wait: false }, { at: "member" }, { at: "absent", wait: false }]);
    const rotated = await signRotation(made.state, tablet, T0 + 30, null);
    const state = await replay([...made.texts, rotated.text]);
    expect(state).toEqual(rotated.state);
    expect([devicePlace(state, keys(tablet)), admitsDevice(state, tablet.signIn.key, T0 + 60), admitsDevice(state, tablet.member.key, T0 + 60)]).toEqual([{ at: "member" }, null, "drive"]);
    expect(listView(state).devices.find((r) => r.key === tablet.member.key)).toMatchObject({ by: tablet.signIn.key, carried: false, enc: tablet.enc, power: "full" });
    expect(rekeys(made.state, state)).toEqual([{ from: tablet.signIn.key, to: tablet.member.key }]);
    expect([heirOf(state, tablet.signIn.key), heirOf(state, laptop.signIn.key), standsFor(state, phone.signIn.key), standsFor(state, laptop.signIn.key), standsFor(state, stranger.signIn.key)])
      .toEqual([tablet.member.key, null, phone.member.key, laptop.signIn.key, null]);
    expect([rekeys(null, state), rekeys({ ...made.state, needs_replay: { seq: 1, hash: "00".repeat(32) } }, state)]).toEqual([[], []]);
    expect([await code(() => signRotation(state, tablet, T0 + 90, null)), await code(() => signRotation(made.state, { ...tablet, member: phone.member }, T0 + 60, null))]).toEqual(["not_in", "has_member"]);
    for (const broken of [{ ...tablet, member: { key: offCurve, privateKey: tablet.member.privateKey } }, { ...tablet, enc: offCurve }]) expect(await code(() => signRotation(made.state, broken, T0 + 60, null))).toBe("key_invalid");
    expect(await code(() => signRotation({ ...made.state, needs_replay: { seq: 1, hash: "00".repeat(32) } }, tablet, T0 + 60, null))).toBe("stopped");
  });

  test("shown only the beginning of a birth, it waits and signs nothing, however old the beginning is", async () => {
    const made = await migrated(phone, plan([tablet, laptop]));
    const shown = await replay(made.texts.slice(0, 2));
    expect([devicePlace(shown, keys(tablet)), devicePlace(shown, keys(laptop)), devicePlace(shown, keys(phone))]).toEqual([{ at: "carried", wait: true }, { at: "absent", wait: true }, { at: "first" }]);
    expect([await code(() => signRotation(shown, tablet, T0 + 3600, null)), await code(() => signRotation(shown, tablet, T0 + 30 * DAY, null))]).toEqual(["run_open", "run_open"]);
    expect(joinWord(joinVerdict(shown, keys(tablet), [pc(1, says([phone, tablet]))], 0))).toBe("run_open");
  });

  test("a device that was removed is out, whichever of its keys the removal named; a device a member let in is a member", async () => {
    const made = await migrated(phone, plan([tablet, laptop]));
    expect(devicePlace((await removeMember(made.state, laptop.signIn.key, phone.member, T0 + 60)).state, keys(laptop))).toEqual({ at: "out" });
    const rotated = await signRotation(made.state, tablet, T0 + 60, null);
    const out = await removeMember(rotated.state, tablet.member.key, phone.member, T0 + 90);
    expect([devicePlace(out.state, keys(tablet)), standsFor(out.state, tablet.signIn.key), rekeys(rotated.state, out.state)]).toEqual([{ at: "out" }, null, []]);
    const added = await device("Added");
    const allowed = await allowDevice(made.state, { ...added.member, enc: added.enc }, phone.member, T0 + 60);
    expect(devicePlace(allowed.state, keys(added))).toEqual({ at: "member" });
  });
});

describe("a carried device follows a list it did not make only when the PCs it knows say who started it", () => {
  test("every PC it knows has let the first signer in for a day or is pinned to that very list; all must have answered, or three days passed", async () => {
    const made = await migrated(phone, plan([tablet, laptop], [1]));
    const ask = (pcs: readonly KnownPc[], tried = 0) => joinVerdict(made.state, keys(tablet), pcs, tried);
    expect(ask([pc(1, says([phone, tablet])), pc(2, says([], { pinned: made.list }))])).toEqual({ pin: true });
    expect(ask([pc(1, says([phone]), { known: null, how: "paired" })])).toEqual({ pin: true });
    expect(ask([pc(1, null), pc(8, says([phone]), { known: null }), pc(9, says([phone]), { known: 60 }), pc(7, says([phone], { account: "TEST-ONLY-other" }))], LATE)).toEqual(noJoin("no_answer", { waits: true }));
    expect(ask([pc(1, says([[phone, { wall: 3600, ran: 3600 }]])), pc(2, says([[phone, { wall: DAY, ran: 60 }]]))])).toEqual(noJoin("first_signer_new", { waits: true, wait: DAY - 3600 }));
    expect(ask([pc(1, null), pc(2, null)], 60)).toEqual(noJoin("pcs_silent", { waits: true, wait: LATE - 60, pcs: [E(1), E(2)] }));
    expect([ask([pc(1, says([phone])), pc(2, null)], 0), ask([pc(1, says([phone])), pc(2, null)], LATE - 60), ask([pc(1, says([phone])), pc(2, null)], LATE)])
      .toEqual([noJoin("pcs_silent", { waits: true, wait: LATE, pcs: [E(2)] }), noJoin("pcs_silent", { waits: true, wait: 60, pcs: [E(2)] }), { pin: true }]);
  });

  test("a list the account service started itself is refused by every device it shows it to, and said so", async () => {
    const forged = await migrated(stranger, plan([phone, tablet]));
    const ask = (pcs: readonly KnownPc[], tried = 0) => joinVerdict(forged.state, keys(tablet), pcs, tried);
    expect(ask([pc(1, says([phone, tablet]))])).toEqual(noJoin("first_signer_unknown", { pcs: [E(1)] }));
    expect(ask([pc(1, says([phone, tablet, stranger])), pc(2, says([phone, tablet]))])).toEqual(noJoin("first_signer_unknown", { pcs: [E(2)] }));
    expect(joinWord(ask([pc(1, says([], { pinned: forged.list })), pc(2, null)]))).toBe("pcs_silent");
    expect(joinWord(ask([pc(1, says([phone, tablet, [stranger, { wall: 3600, ran: 3600 }]]))]))).toBe("first_signer_new");
    expect(joinWord(ask([pc(1, says([phone, tablet, stranger]))]))).toBe("pin");
    const real = await migrated(phone, plan([tablet]));
    expect(joinVerdict(real.state, keys(tablet), [pc(1, says([phone])), pc(2, says([], { pinned: forged.list }))], 0)).toEqual(noJoin("other_list", { pcs: [E(2)] }));
    expect(joinVerdict(real.state, keys(tablet), [pc(1, says([phone], { removed: [phone.signIn.key] }))], 0)).toEqual(noJoin("first_signer_removed", { pcs: [E(1)] }));
    expect(joinWord(joinVerdict(real.state, keys(tablet), [pc(1, says([phone], { removed: [phone.member.key] }))], 0))).toBe("first_signer_removed");
    expect(joinWord(joinVerdict(real.state, keys(tablet), [pc(1, says([phone])), pc(2, says([phone], { removed: [phone.signIn.key] }))], 0))).toBe("first_signer_removed");
  });

  test("it is asked only of a device that was carried in, of a list this build can place, and never of one that carries a key off the curve", async () => {
    const made = await migrated(phone, plan([tablet]));
    const pcs = [pc(1, says([phone, tablet]))];
    expect([joinWord(joinVerdict(made.state, keys(laptop), pcs, 0)), joinWord(joinVerdict(made.state, keys(phone), pcs, 0)), joinWord(joinVerdict({ ...made.state, needs_replay: { seq: 1, hash: "00".repeat(32) } }, keys(tablet), pcs, 0))])
      .toEqual(["not_carried", "not_carried", "stopped"]);
    expect(joinWord(joinVerdict(made.state, keys(tablet), [pc(1, says([await signedInAgain(phone), tablet]))], 0))).toBe("first_signer_unknown");
    expect(joinVerdict(await withOffCurveCarried(), keys(tablet), pcs, 0)).toEqual(noJoin("carried_off_curve"));
  });
});

describe("a device names its list to a PC inside its session", () => {
  test("what it says is its member key's word, bound to that PC and to the key the session is signed in with", async () => {
    const made = await migrated(phone, plan([tablet]));
    const signed = (await signNaming(made.state, { member: phone.member, session: phone.signIn.key, endpoint: E(1) }))!;
    expect(signed).toMatchObject({ list: made.list, key: phone.member.key });
    expect(new TextDecoder().decode(namingBytes({ account: ACCOUNT, list: made.list, key: phone.member.key, session: phone.signIn.key, endpoint: E(1) })).startsWith(LIST_NAMING_PREFIX)).toBe(true);
    expect(await heldNaming(ACCOUNT, E(1), phone.signIn.key, signed)).toEqual({ list: made.list, key: phone.member.key, session: phone.signIn.key });
    const changed = { ...signed, signature: `${signed.signature.startsWith("A") ? "B" : "A"}${signed.signature.slice(1)}` };
    for (const [acct, ep, sess, val] of [
      [ACCOUNT, E(2), phone.signIn.key, signed], [ACCOUNT, E(1), tablet.signIn.key, signed], ["TEST-ONLY-other", E(1), phone.signIn.key, signed],
      [ACCOUNT, E(1), phone.signIn.key, changed], [ACCOUNT, E(1), phone.signIn.key, { ...signed, list: "00".repeat(32) }],
      [ACCOUNT, "not-a-relay-key", phone.signIn.key, signed], [ACCOUNT, E(1), offCurve, signed], ["a b", E(1), phone.signIn.key, signed],
    ] as const) expect(await heldNaming(acct, ep, sess, val)).toBeNull();
    for (const odd of [null, "naming", 5, { ...signed, signature: 5 }, { ...signed, signature: signed.signature.slice(1) }, { ...signed, key: offCurve }, { ...signed, key: 7 }, { ...signed, list: 3 }]) {
      expect(await heldNaming(ACCOUNT, E(1), phone.signIn.key, odd as SignedNaming)).toBeNull();
    }
    for (const change of [{ account: "" }, { account: 5 }, { list: "00" }, { key: offCurve }, { session: "x" }, { session: null }, { endpoint: "E" }, { endpoint: 1 }]) {
      expect(() => namingBytes({ account: ACCOUNT, list: made.list, key: phone.member.key, session: phone.signIn.key, endpoint: E(1), ...change } as Parameters<typeof namingBytes>[0])).toThrow();
    }
    const out = await removeMember(made.state, phone.member.key, phone.member, T0 + 60);
    expect([
      await signNaming(made.state, { member: tablet.member, session: tablet.signIn.key, endpoint: E(1) }),
      await signNaming(out.state, { member: phone.member, session: phone.signIn.key, endpoint: E(1) }),
      await signNaming({ ...made.state, needs_replay: { seq: 1, hash: "00".repeat(32) } }, { member: phone.member, session: phone.signIn.key, endpoint: E(1) }),
    ]).toEqual([null, null, null]);
    const own = await signNaming(made.state, { member: tablet.signIn, session: tablet.signIn.key, endpoint: E(1) });
    expect(own === null ? null : await heldNaming(ACCOUNT, E(1), tablet.signIn.key, own)).toEqual({ list: made.list, key: tablet.signIn.key, session: tablet.signIn.key });
  });

  test("a vouch is the word of a sign-in key that a member key is its own device's", async () => {
    const made = await migrated(phone, plan([tablet]));
    const now = await signedInAgain(phone);
    const vouch = (await signVouch(made.state, now))!;
    expect(vouch).toMatchObject({ key: phone.member.key, device: now.signIn.key });
    const part = (text: string) => [0, 0, 0, text.length, ...new TextEncoder().encode(text)];
    expect([...linkBytes({ account: ACCOUNT, list: made.list, key: vouch.key, device: vouch.device })])
      .toEqual([...new TextEncoder().encode(LIST_LINK_PREFIX), ...part(ACCOUNT), ...part(made.list), ...part(vouch.key), ...part(vouch.device)]);
    expect([LIST_LINK_PREFIX, Object.keys(vouch).sort(), Object.keys(vouch.link).sort()]).toEqual(["ovis-list-link/1", ["device", "key", "link"], ["device", "member"]]);
    expect(await heldVouches(ACCOUNT, made.list, [vouch])).toEqual([{ key: phone.member.key, device: now.signIn.key }]);
    const other = await migrated(tablet, plan([phone]));
    const flip = (text: string) => `${text.startsWith("A") ? "B" : "A"}${text.slice(1)}`;
    const self = toBase64Url(new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, now.signIn.privateKey, new Uint8Array(linkBytes({ account: ACCOUNT, list: made.list, key: now.signIn.key, device: tablet.signIn.key }).slice()))));
    const junk = [null, "vouch", 5, { ...vouch, link: { ...vouch.link, device: flip(vouch.link.device) } }, { ...vouch, link: { ...vouch.link, member: flip(vouch.link.member) } },
      { ...vouch, link: { ...vouch.link, device: vouch.link.device.slice(1) } }, { ...vouch, link: { ...vouch.link, device: 5 } },
      { ...vouch, link: null }, { ...vouch, link: vouch.link.device }, { ...vouch, key: "no-key" }, { ...vouch, key: 5 }, { ...vouch, device: offCurve }, { ...vouch, device: {} },
      { key: now.signIn.key, device: now.signIn.key, link: { member: self, device: self } }] as unknown as SignedVouch[];
    expect([await heldVouches(ACCOUNT, other.list, [vouch]), await heldVouches("TEST-ONLY-other", made.list, [vouch]), await heldVouches(ACCOUNT, made.list, junk), await heldVouches(ACCOUNT, made.list, [...junk, vouch])])
      .toEqual([[], [], [], [{ key: phone.member.key, device: now.signIn.key }]]);
    for (const change of [{ account: "" }, { account: 5 }, { list: "00" }, { list: 7 }, { key: offCurve }, { key: 1 }, { device: offCurve }, { device: null }]) {
      expect(() => linkBytes({ account: ACCOUNT, list: made.list, key: vouch.key, device: vouch.device, ...change } as Parameters<typeof linkBytes>[0])).toThrow();
    }
    const forged = await signVouch(made.state, { signIn: { key: tablet.signIn.key, privateKey: phone.member.privateKey }, member: phone.member });
    expect(await heldVouches(ACCOUNT, made.list, forged === null ? [] : [forged])).toEqual([]);
    const out = await removeMember(made.state, phone.member.key, phone.member, T0 + 60);
    expect([await signVouch(made.state, tablet), await signVouch(out.state, now), await signVouch(made.state, { signIn: phone.member, member: phone.member }),
      await signVouch({ ...made.state, needs_replay: { seq: 1, hash: "00".repeat(32) } }, now)]).toEqual([null, null, null, null]);
  });
});

describe("what a PC checks before it follows the list a device named", () => {
  test("it follows when the session's key is the naming device's own, let in through the account for a day, and it knows who started the list", async () => {
    const made = await migrated(phone, plan([tablet, laptop], [1]));
    expect(pinVerdict(made.state, await named(made.state, phone, phone.signIn.key), witness([phone]))).toEqual({ pin: true, admitted: [phone.signIn.key, tablet.signIn.key, laptop.signIn.key].sort() });
    const byTablet = await namedSignIn(made.state, tablet);
    expect([pinVerdict(made.state, byTablet, witness([phone, tablet])).pin, pinVerdict(made.state, byTablet, witness([tablet]))]).toEqual([true, noPin("first_signer_unknown")]);
    expect(pinWord(pinVerdict(made.state, byTablet, witness([phone, tablet, stranger])))).toBe("pin");
  });

  test("a PC that was off, or took the release weeks after the move, follows the next time a device it knows opens it", async () => {
    const made = await migrated(phone, plan([tablet, laptop], [1]));
    const rotated = await signRotation(made.state, tablet, T0 + DAY, null);
    const state = (await removeMember(rotated.state, laptop.signIn.key, tablet.member, T0 + 2 * DAY)).state;
    const [phoneNow, tabletNow] = [await signedInAgain(phone), await signedInAgain(tablet)];
    const naming = await named(state, tabletNow, tabletNow.signIn.key);
    const bothVouched = await vouches(state, phoneNow, tabletNow);
    expect(pinVerdict(state, naming, witness([phoneNow, tabletNow], { vouched: bothVouched }))).toMatchObject({ pin: true });
    expect([phone, tablet, laptop].map((one) => heldBy(state, one.signIn.key))).toEqual([phone.member.key, tablet.member.key, null]);
    expect(pinVerdict(state, naming, witness([phoneNow, tabletNow], { vouched: await vouches(state, phoneNow) }))).toEqual(noPin("session_other_device"));
    expect(pinVerdict(state, naming, witness([phoneNow, tabletNow], { vouched: await vouches(state, tabletNow) }))).toEqual(noPin("first_signer_unknown"));
    expect(pinVerdict(state, naming, witness([[phoneNow, { wall: 3600, ran: 3600 }], tabletNow], { vouched: bothVouched }))).toEqual(noPin("first_signer_new", true, DAY - 3600));
    expect(pinWord(pinVerdict(state, naming, witness([phone, [phoneNow, { wall: 3600, ran: 3600 }], tabletNow], { vouched: bothVouched })))).toBe("pin");
    expect(pinVerdict(state, naming, witness([[phone, { wall: 7200, ran: 7200 }], [phoneNow, { wall: 3600, ran: 3600 }], tabletNow], { vouched: bothVouched }))).toEqual(noPin("first_signer_new", true, DAY - 7200));
    const gone = await removeMember(state, phone.member.key, tablet.member, T0 + 3 * DAY);
    expect(pinVerdict(gone.state, await named(gone.state, tabletNow, tabletNow.signIn.key), witness([tabletNow], { vouched: await vouches(gone.state, tabletNow) }))).toMatchObject({ pin: true });
  });

  test("a list whose first signer is out is followed only when the PC can place every signer that is in", async () => {
    const [added, desk] = [await device("Added"), await device("Desk")];
    const made = await migrated(phone, plan([tablet, laptop]));
    const left = await removeMember(made.state, phone.member.key, phone.member, T0 + 60);
    expect([pinWord(pinVerdict(left.state, await namedSignIn(left.state, tablet), witness([tablet, laptop]))), pinVerdict(left.state, await namedSignIn(left.state, tablet), witness([tablet]))]).toEqual(["pin", noPin("first_signer_unknown")]);

    const rotated = await signRotation(made.state, tablet, T0 + 30, null);
    const allowed = await allowDevice(rotated.state, { ...added.member, enc: added.enc }, tablet.member, T0 + 40);
    const gone = await removeMember(allowed.state, phone.member.key, phone.member, T0 + 60);
    expect(pinWord(pinVerdict(gone.state, await named(gone.state, tablet, tablet.signIn.key), witness([tablet, laptop])))).toBe("pin");

    const byPhone = await allowDevice(made.state, { ...added.member, enc: added.enc }, phone.member, T0 + 40);
    const then = await removeMember(byPhone.state, phone.member.key, phone.member, T0 + 60);
    expect(pinVerdict(then.state, await namedSignIn(then.state, tablet), witness([tablet, laptop]))).toEqual(noPin("first_signer_unknown"));
    expect(pinWord(pinVerdict(then.state, await namedSignIn(then.state, tablet), witness([tablet, laptop, added], { vouched: await vouches(then.state, added) })))).toBe("pin");

    const forged = await migrated(stranger, plan([phone, tablet]));
    const out = await removeMember((await addPcEntry(forged.state, desk, 9, stranger.member, T0 + 30)).state, stranger.member.key, stranger.member, T0 + 60);
    expect(pinVerdict(out.state, await namedSignIn(out.state, tablet), witness([phone, tablet]))).toEqual(noPin("first_signer_unknown"));
    const bare = await removeMember(forged.state, stranger.member.key, stranger.member, T0 + 60);
    expect(pinWord(pinVerdict(bare.state, await namedSignIn(bare.state, tablet), witness([phone, tablet])))).toBe("pin");
    expect(pinVerdict(forged.state, await namedSignIn(forged.state, tablet), witness([phone, tablet]))).toEqual(noPin("first_signer_unknown"));

    const pcByTablet = await addPcEntry((await signRotation(forged.state, tablet, T0 + 30, null)).state, desk, 9, tablet.member, T0 + 40);
    const clean = await removeMember(pcByTablet.state, stranger.member.key, stranger.member, T0 + 60);
    expect(pinWord(pinVerdict(clean.state, await named(clean.state, tablet, tablet.signIn.key), witness([phone, tablet])))).toBe("pin");

    expect(pinWord(pinVerdict(left.state, await namedSignIn(left.state, tablet), witness([tablet], { removed: [laptop.signIn.key] })))).toBe("pin");
    const laptopOver = await signRotation(made.state, laptop, T0 + 30, null);
    const after = await removeMember((await allowDevice(laptopOver.state, { ...added.member, enc: added.enc }, laptop.member, T0 + 40)).state, phone.member.key, phone.member, T0 + 60);
    expect(pinVerdict(after.state, await namedSignIn(after.state, tablet), witness([tablet], { removed: [laptop.signIn.key] }))).toEqual(noPin("first_signer_unknown"));
    const laptopOnly = await removeMember(laptopOver.state, phone.member.key, phone.member, T0 + 60);
    expect(pinWord(pinVerdict(laptopOnly.state, await namedSignIn(laptopOnly.state, tablet), witness([tablet], { removed: [laptop.signIn.key] })))).toBe("pin");

    const line = await signer();
    const voided = await removeMember((await signListEntry(made.state, { kind: "invite", key: line.key, exp: T0 + 900, uses: 1, auto: true, sealed: null }, phone.member, T0 + 30)).state, phone.member.key, phone.member, T0 + 60);
    const open = await signListEntry(gone.state, { kind: "invite", key: line.key, exp: T0 + 900, uses: 1, auto: true, sealed: null }, tablet.member, T0 + 90);
    expect([listView(voided.state).invites.map((r) => r.refusal), pinWord(pinVerdict(voided.state, await namedSignIn(voided.state, tablet), witness([tablet, laptop]))),
      listView(open.state).invites.map((r) => r.refusal), pinWord(pinVerdict(open.state, await named(open.state, tablet, tablet.signIn.key), witness([tablet, laptop])))])
      .toEqual([["invite_void"], "pin", [null], "pin"]);
    expect(pinVerdict(left.state, await namedSignIn(left.state, tablet), witness([tablet, laptop], { removed: [phone.signIn.key] }))).toEqual(noPin("first_signer_removed"));
  });

  test("a session never carries another device's naming: a guest's pairing, a borrowed browser, any row of the PC", async () => {
    const forged = await migrated(stranger, plan([]));
    const guest = await device("Guest");
    const carried = await named(forged.state, stranger, guest.signIn.key);
    expect(pinVerdict(forged.state, carried, witness([phone, tablet]))).toEqual(noPin("session_unknown"));
    expect(pinVerdict(forged.state, carried, witness([guest]))).toEqual(noPin("session_other_device"));
    const made = await migrated(phone, plan([tablet, laptop]));
    expect(pinVerdict(made.state, await named(made.state, phone, laptop.signIn.key), witness([phone, tablet, laptop]))).toEqual(noPin("session_other_device"));
    const lie = await heldVouches(ACCOUNT, forged.list, [await signVouch(forged.state, { signIn: guest.signIn, member: stranger.member })].flatMap((one) => (one === null ? [] : [one])));
    expect([lie.length, pinWord(pinVerdict(forged.state, carried, witness([guest], { vouched: lie }))), pinWord(pinVerdict(forged.state, carried, witness([[guest, { wall: 3600, ran: 3600 }]], { vouched: lie })))])
      .toEqual([1, "pin", "session_new"]);
  });

  test("a device that was fooled into a list names it in vain: the PC does not know who started it", async () => {
    const forged = await migrated(stranger, plan([tablet]));
    expect(pinVerdict(forged.state, await namedSignIn(forged.state, tablet), witness([phone, tablet]))).toEqual(noPin("first_signer_unknown"));
    const rotated = await signRotation(forged.state, tablet, T0 + 60, null);
    expect(pinVerdict(rotated.state, await named(rotated.state, tablet, tablet.signIn.key), witness([phone, tablet]))).toEqual(noPin("first_signer_unknown"));
  });

  test("the breached service: its own genesis, a planted key under a day, a planted key over a day", async () => {
    const forged = await migrated(stranger, plan([phone, tablet]));
    const naming = await named(forged.state, stranger, stranger.signIn.key);
    expect(pinVerdict(forged.state, naming, witness([phone, tablet]))).toEqual(noPin("session_unknown"));
    expect(pinVerdict(forged.state, naming, witness([phone, tablet, [stranger, { wall: 3600, ran: 3600 }]]))).toEqual(noPin("session_new", true, DAY - 3600));
    expect(pinWord(pinVerdict(forged.state, naming, witness([phone, tablet, stranger])))).toBe("pin");
    const borrowed = await signNaming(forged.state, { member: stranger.member, session: phone.signIn.key, endpoint: E(1) });
    expect(borrowed === null ? null : await heldNaming(ACCOUNT, E(1), stranger.signIn.key, borrowed)).toBeNull();
  });

  test("a key the PC let in once and dropped names nothing: it opens no session", async () => {
    const forged = await migrated(tablet, plan([phone]));
    expect(pinWord(pinVerdict(forged.state, await named(forged.state, tablet, tablet.signIn.key), witness([phone, laptop])))).toBe("session_unknown");
  });

  test("a removal this PC holds follows the device to the key it handed over to, and to the key it signs in with now", async () => {
    const made = await migrated(phone, plan([tablet, laptop]));
    const rotated = await signRotation(made.state, tablet, T0 + 60, null);
    const tabletNow = await signedInAgain(tablet);
    const blocked = witness([phone, tabletNow], { removed: [tablet.signIn.key], vouched: await vouches(rotated.state, tabletNow) });
    const tabletNaming = await named(rotated.state, tabletNow, tabletNow.signIn.key);
    expect(pinVerdict(rotated.state, tabletNaming, blocked)).toEqual(noPin("removed"));
    expect([heldOut(rotated.state, blocked, tablet.member.key), heldOut(rotated.state, blocked, tablet.signIn.key), heldOut(rotated.state, blocked, phone.member.key), heldOut(rotated.state, { removed: [], vouched: [] }, tablet.member.key)])
      .toEqual([true, true, false, false]);
    for (const key of [tabletNow.signIn.key, tablet.member.key]) {
      expect(pinWord(pinVerdict(rotated.state, tabletNaming, witness([phone, tabletNow], { removed: [key], vouched: blocked.vouched })))).toBe("removed");
    }
    const byLaptop = await namedSignIn(rotated.state, laptop);
    expect(pinVerdict(rotated.state, byLaptop, witness([phone, laptop], { removed: [phone.signIn.key] }))).toEqual(noPin("first_signer_removed"));
    expect(pinVerdict(rotated.state, byLaptop, witness([phone, laptop], { removed: [phone.member.key] }))).toEqual(noPin("first_signer_removed"));
    expect(heldOut(rotated.state, { removed: [phone.signIn.key], vouched: [] }, phone.member.key)).toBe(true);
    expect(pinWord(pinVerdict(rotated.state, byLaptop, witness([phone, laptop], { removed: [tablet.signIn.key] })))).toBe("pin");
  });

  test("the refusals, the first that applies", async () => {
    const made = await migrated(phone, plan([tablet]));
    const naming = await named(made.state, phone, phone.signIn.key);
    const out = await removeMember(made.state, phone.member.key, phone.member, T0 + 60);
    const byTablet = await namedSignIn(made.state, tablet);
    const shown = await replay(made.texts.slice(0, 2));
    const cases: [ListState, Naming, PcWitness, PinVerdict][] = [
      [{ ...made.state, needs_replay: { seq: 2, hash: "00".repeat(32) } }, naming, witness([phone]), noPin("stopped")],
      [made.state, naming, witness([phone], { account: "TEST-ONLY-other" }), noPin("other_account")],
      [made.state, { ...naming, list: "00".repeat(32) }, witness([phone]), noPin("other_list")],
      [made.state, naming, witness([phone], { removed: [phone.signIn.key] }), noPin("removed")],
      [made.state, naming, witness([tablet]), noPin("session_unknown")],
      [out.state, naming, witness([phone]), noPin("not_member")],
      [made.state, { ...naming, key: stranger.member.key }, witness([phone]), noPin("not_member")],
      [made.state, byTablet, witness([[phone, { wall: DAY, ran: 60 }], tablet]), noPin("first_signer_new", true, RUN - 60)],
      [shown, { list: made.list, key: phone.signIn.key, session: phone.signIn.key }, witness([phone]), noPin("run_open", true)],
    ];
    for (const [st, nm, wit, want] of cases) expect(pinVerdict(st, nm, wit)).toEqual(want);
  });

  test("a list that carries in a key that is no point of the curve is followed by no PC", async () => {
    const state = await withOffCurveCarried();
    expect(listView(state).devices.some((r) => r.key === offCurve && r.carried)).toBe(true);
    expect(pinVerdict(state, await named(state, phone, phone.signIn.key), witness([phone, { key: offCurve, ...OLD }]))).toEqual(noPin("carried_off_curve"));
    expect(standsFor(state, offCurve)).toBeNull();
  });

  test("two devices that start at once: the service keeps one list, and each PC follows the list its devices name", async () => {
    const [a, b] = [await migrated(phone, plan([tablet])), await migrated(tablet, plan([phone]))];
    expect(a.list === b.list).toBe(false);
    expect([devicePlace(a.state, keys(tablet)), joinWord(joinVerdict(a.state, keys(tablet), [pc(1, says([phone, tablet]))], 0))]).toEqual([{ at: "carried", wait: false }, "pin"]);
    expect([pinWord(pinVerdict(a.state, await named(a.state, phone, phone.signIn.key), witness([phone, tablet]))), pinWord(pinVerdict(b.state, await named(b.state, tablet, tablet.signIn.key), witness([phone, tablet])))]).toEqual(["pin", "pin"]);
    expect(joinVerdict(a.state, keys(tablet), [pc(1, says([], { pinned: b.list }))], 0)).toMatchObject({ why: "other_list", pcs: [E(1)] });
  });
});

describe("what a second reader found", () => {
  test("a birth is whole only with its epoch entry: without it everybody waits, and nobody signs at the place kept for it", async () => {
    const made = await migrated(phone, plan([tablet]));
    const prefix = await replay(made.texts.slice(0, -1));
    expect([prefix.carrying, prefix.epoch]).toEqual([false, 0]);
    expect([devicePlace(prefix, keys(tablet)), devicePlace(prefix, keys(laptop)), devicePlace(made.state, keys(tablet))]).toEqual([{ at: "carried", wait: true }, { at: "absent", wait: true }, { at: "carried", wait: false }]);
    expect(await code(() => signRotation(prefix, tablet, T0 + 60, null))).toBe("run_open");
    expect(joinWord(joinVerdict(prefix, keys(tablet), [pc(1, says([phone, tablet]))], 0))).toBe("run_open");
    const naming = { list: made.list, key: phone.member.key, session: phone.signIn.key };
    expect([pinWord(pinVerdict(prefix, naming, witness([phone]))), pinWord(pinVerdict(made.state, naming, witness([phone])))]).toEqual(["run_open", "pin"]);
  });

  test("only a key that was carried in is a carried device: one that an ordinary entry let in is in, and asks nothing", async () => {
    const made = await migrated(phone, plan([tablet]));
    const allowed = await allowDevice(made.state, { ...laptop.signIn, enc: laptop.enc }, phone.member, T0 + 60, { power: "bound" });
    expect([listView(allowed.state).devices.find((r) => r.key === laptop.signIn.key)?.carried, devicePlace(allowed.state, keys(laptop)), joinWord(joinVerdict(allowed.state, keys(laptop), [pc(1, says([phone, laptop]))], 0))])
      .toEqual([false, { at: "member" }, "not_carried"]);
  });

  test("a removal against a sign-in key that vouched for a member key keeps that member out after the pin as before it", async () => {
    const made = await migrated(phone, plan([tablet]));
    const rotated = await signRotation(made.state, tablet, T0 + 60, null);
    const tabletNow = await signedInAgain(tablet);
    const held = { removed: [tabletNow.signIn.key], vouched: await vouches(rotated.state, tabletNow) };
    expect(pinWord(pinVerdict(rotated.state, await named(rotated.state, tabletNow, tabletNow.signIn.key), witness([phone, tabletNow], held)))).toBe("removed");
    expect([heldOut(rotated.state, held, tablet.member.key), heldOut(rotated.state, held, tablet.signIn.key), heldOut(rotated.state, held, phone.member.key), heldOut(rotated.state, { removed: held.removed, vouched: [] }, tablet.member.key)])
      .toEqual([true, true, false, false]);
  });

  test("a device asks about every key the first device has been in by, as a PC does", async () => {
    const made = await migrated(phone, plan([tablet]));
    const next = await signer();
    const again = await allowDevice(made.state, { ...next, enc: phone.enc }, phone.member, T0 + 60, { rotates: true });
    expect(joinVerdict(again.state, keys(tablet), [pc(1, says([phone, tablet], { removed: [next.key] }))], 0)).toMatchObject({ why: "first_signer_removed", pcs: [E(1)] });
    expect(pinWord(pinVerdict(again.state, await namedSignIn(again.state, tablet), witness([phone, tablet], { removed: [next.key] })))).toBe("first_signer_removed");
  });

  test("a PC that answers for another account is no PC of this one: it is carried nowhere", () => {
    const start = started(migrationPlan(known([listed(phone)], [pc(1, says([phone])), pc(2, says([], { account: "TEST-ONLY-other" }), { how: "paired" })]), 0));
    expect([start.pcs.map((r) => r.endpoint), start.left.pcs]).toEqual([[E(1)], [{ endpoint: E(2), why: "other_account" }]]);
  });

  test("the device's own encryption key is its own too: it is carried in as nobody", async () => {
    const sealed = sealer();
    expect(await code(() => signMigration(ACCOUNT, { devices: [{ key: phone.enc, names: null }], pcs: [] }, phone, T0, sealed.seals))).toBe("key_invalid");
    expect(sealed.keys.size).toBe(0);
  });
});

describe("a vouch is the word of both keys", () => {
  test("a sign-in key this PC put out cannot hang its removal on somebody else's member key", async () => {
    const made = await migrated(phone, plan([tablet]));
    const bytes = linkBytes({ account: ACCOUNT, list: made.list, key: phone.member.key, device: stranger.signIn.key });
    const alone = toBase64Url(new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, stranger.signIn.privateKey, new Uint8Array(bytes))));
    const forged = [
      { key: phone.member.key, device: stranger.signIn.key, link: { device: alone } },
      { key: phone.member.key, device: stranger.signIn.key, link: { device: alone, member: alone } },
      { key: phone.member.key, device: stranger.signIn.key, link: { device: alone, member: 5 } },
      { key: phone.member.key, device: stranger.signIn.key, link: alone },
    ] as unknown as SignedVouch[];
    const vouched = await heldVouches(ACCOUNT, made.list, forged);
    expect(vouched).toEqual([]);
    const held = witness([phone, tablet], { removed: [stranger.signIn.key], vouched });
    expect([pinWord(pinVerdict(made.state, await named(made.state, phone, phone.signIn.key), held)), pinWord(pinVerdict(made.state, await namedSignIn(made.state, tablet), held)), heldOut(made.state, held, phone.member.key)]).toEqual(["pin", "pin", false]);
    const own = (await signVouch(made.state, await signedInAgain(phone)))!;
    const variants = [own, { ...own, link: { device: own.link.device, member: own.link.device } }, { ...own, link: { device: own.link.member, member: own.link.member } }];
    expect([own.link.device === own.link.member, ...(await Promise.all(variants.map(async (v) => (await heldVouches(ACCOUNT, made.list, [v])).length)))])
      .toEqual([false, 1, 0, 0]);
  });
});

describe("the vectors of migrate/", () => {
  const DIR = joinPath(import.meta.dir, "account-list-vectors", "migrate");
  interface Vector {
    readonly name: string; readonly keys: Readonly<Record<string, { readonly pkcs8: string; readonly spki: string }>>;
    readonly pc?: { readonly entries: readonly string[]; readonly endpoint: string; readonly session: string; readonly naming: SignedNaming; readonly vouches: readonly SignedVouch[]; readonly witness: Omit<PcWitness, "vouched">; readonly expect: PinVerdict };
    readonly device?: { readonly known: MigrationKnown; readonly tried: number; readonly expect: MigrationStart };
    readonly join?: { readonly entries: readonly string[]; readonly keys: { readonly signIn: string; readonly member: string }; readonly pcs: readonly KnownPc[]; readonly tried: number; readonly expect: JoinVerdict };
  }
  const vectors = readdirSync(DIR).filter((file) => file.endsWith(".json")).sort().map((file) => JSON.parse(readFileSync(joinPath(DIR, file), "utf8")) as Vector);
  const state = async (entries: readonly string[]) => {
    const replayed = await replayList(entries, LIST_LEVEL, { saved: null });
    if (replayed.member === null) throw new Error("the vector's list does not replay");
    return replayed.member.state;
  };

  test("there is a vector for each answer a PC, a first device and a carried device can give", () => {
    const pcs = new Set<string>(vectors.flatMap((v) => (v.pc === undefined ? [] : [pinWord(v.pc.expect)])));
    expect(["pin", "other_account", "other_list", "carried_off_curve", "removed", "session_unknown", "session_new", "not_member", "session_other_device", "first_signer_removed", "first_signer_unknown", "first_signer_new", "run_open"].filter((w) => !pcs.has(w))).toEqual([]);
    const starts = new Set<string>(vectors.flatMap((v) => (v.device === undefined ? [] : [v.device.expect.start ? "start" : v.device.expect.why])));
    expect(["start", "self_unlisted", "self_removed", "no_witness", "pcs_silent", "self_unwitnessed", "too_new"].filter((w) => !starts.has(w))).toEqual([]);
    const joins = new Set<string>(vectors.flatMap((v) => (v.join === undefined ? [] : [joinWord(v.join.expect)])));
    expect(["pin", "run_open", "carried_off_curve", "not_carried", "no_answer", "pcs_silent", "other_list", "first_signer_removed", "first_signer_unknown", "first_signer_new"].filter((w) => !joins.has(w))).toEqual([]);
    for (const v of vectors) expect(Object.keys(v.keys).every((name) => name.startsWith("TEST-ONLY-"))).toBe(true);
  });

  test.each(vectors)("migrate/$name", async (vector) => {
    if (vector.pc !== undefined) {
      const held = await heldNaming(vector.pc.witness.account, vector.pc.endpoint, vector.pc.session, vector.pc.naming);
      if (held === null) throw new Error("the vector's naming does not hold");
      const listedState = await state(vector.pc.entries);
      const vouched = await heldVouches(vector.pc.witness.account, listedState.list, vector.pc.vouches);
      expect(vouched.length).toBe(vector.pc.vouches.length);
      expect(pinVerdict(listedState, held, { ...vector.pc.witness, vouched })).toEqual(vector.pc.expect);
    }
    if (vector.device !== undefined) expect(migrationPlan(vector.device.known, vector.device.tried)).toEqual(vector.device.expect);
    if (vector.join !== undefined) expect(joinVerdict(await state(vector.join.entries), vector.join.keys, vector.join.pcs, vector.join.tried)).toEqual(vector.join.expect);
  });
});
