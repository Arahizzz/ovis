import { expect, test } from "bun:test";
import { RecoveryReleases, type RecoveryCandidate, type RecoveryJournalEntry } from "./recovery.ts";
import { recoveryActs, type RecoverySeams } from "./recovery-acts.ts";

const [ROW, FROZEN, BLOCK] = ["0123456789abcdef", "fedcba9876543210", "a".repeat(64)];
const row = (id: string, extra: Partial<RecoveryCandidate> = {}): RecoveryCandidate => ({
  id, key: `key-${id}`, label: `Row ${id}`, origin: { from: "remote", how: "list" }, waiting: "catching_up",
  joinHold: false, held: false, openNotice: false, expired: false, covered: false, frozen: false, lastSeenAt: null, ...extra,
});

function setup(options: { logReadable?: boolean; failJournal?: boolean; rows?: RecoveryCandidate[]; withSeams?: boolean; fingerprint?: string; admitted?: boolean } = {}) {
  const journal: RecoveryJournalEntry[] = [], calls: string[] = [];
  const releases = new RecoveryReleases({ journal: entry => { if (options.failJournal) throw new Error("disk full"); journal.push(entry); } });
  releases.registerRecoverySource(() => options.rows ?? [row(ROW), row(FROZEN, { frozen: true }), row("aaaaaaaaaaaaaaaa", { waiting: null })]);
  const pending = { id: "0123456789abcdef0123456789abcdef", label: "Phone", fingerprint: options.fingerprint ?? "AB12-CD34" };
  const made: RecoverySeams = {
    pendingList: () => [pending], standing: () => [], accountStatus: () => ({ account: null, members: 0 }),
    admitPending: (id, fp) => id !== pending.id ? "unknown" : fp !== pending.fingerprint ? "mismatch"
      : (calls.push(`admit ${id} recover`), options.admitted === false ? null : { id: FROZEN, label: "Phone", role: "drive" }),
    removeKey: ({ target, user }) => { calls.push(`remove ${target} ${user}`); return { removed: [target] }; },
    appendLift: (block, forget, user) => { calls.push(`lift ${block} ${forget} ${user}`); return { outcome: "applied" }; },
    revokeAll: user => { calls.push(`revoke_all ${user}`); return ["a", "b"]; },
  };
  const acts = recoveryActs({ releases, logReadable: () => options.logReadable ?? true, user: "owner", ...(options.withSeams ? { seams: made } : {}) });
  return { acts, releases, journal, calls, pending, made };
}

test("T70: list names every waiting row and why it can or cannot be released", async () => {
  const answer = await setup().acts({ act: "list" }) as { rows: { id: string; refusal: string | null }[] };
  expect(answer.rows.map(e => [e.id, e.refusal])).toEqual([[ROW, null], [FROZEN, "frozen"]]);
});

test("T70: release lets in only releasable rows, journalled under this PC's user", async () => {
  const { acts, releases, journal } = setup();
  expect(await acts({ act: "release", rows: [ROW] })).toEqual({ released: [ROW] });
  expect(releases.releaseOf(ROW)).not.toBeNull();
  expect(journal[0]).toMatchObject({ kind: "release", by: "owner" });
  expect([await acts({ act: "release", rows: [FROZEN] }), await acts({ act: "release", rows: ["bbbbbbbbbbbbbbbb"] }), releases.releaseOf(FROZEN)])
    .toEqual([{ error: `${FROZEN} cannot be released: frozen` }, { error: "bbbbbbbbbbbbbbbb does not wait here" }, null]);
});

test.each([
  ["P23: nothing is released while the log cannot be read", { logReadable: false }, `${ROW} cannot be released: log_unreadable`],
  ["T70: a failed journal write releases nobody", { failJournal: true }, "nothing was released"],
] as const)("%s", async (_title, opts, expectedError) => {
  const { acts, releases } = setup(opts);
  expect((await acts({ act: "release", rows: [ROW] }) as { error?: string }).error).toContain(expectedError);
  expect(releases.releaseOf(ROW)).toBeNull();
});

test("T70: undo ends releases, and an act the contract does not parse is refused", async () => {
  const { acts, releases } = setup();
  await acts({ act: "release", rows: [ROW] });
  expect(await acts({ act: "undo", rows: null })).toMatchObject({ releases: [expect.any(String)] });
  expect([releases.releaseOf(ROW), await acts({ act: "release", rows: ["not-a-row-id"] }), await acts({ act: "remove", targets: [ROW] })])
    .toEqual([null, { error: "Invalid recovery action" }, { error: "remove is not available on this PC yet" }]);
});

test("T70/E46: a row already released is not released again, so an undo still ends every session the first release let in", async () => {
  const { acts, releases } = setup();
  expect(await acts({ act: "release", rows: [ROW] })).toEqual({ released: [ROW] });
  const closed: string[] = [];
  releases.watch(releases.releaseOf(ROW)!, () => { closed.push("first"); });
  expect(await acts({ act: "release", rows: [ROW] })).toEqual({ error: `${ROW} is released already` });
  await acts({ act: "undo", rows: null });
  expect(closed).toEqual(["first"]);
});

test("T70: list says when this PC last saw each waiting row", async () => {
  const answer = await setup({ rows: [row(ROW, { lastSeenAt: "2026-11-19T10:00:00.000Z" })] }).acts({ act: "list" }) as { rows: { last_seen_at: string | null }[] };
  expect(answer.rows[0]!.last_seen_at).toBe("2026-11-19T10:00:00.000Z");
});

test("P22/T70: admit lets in the waiting key only when the fingerprint the terminal showed is that key's, with origin recover", async () => {
  const { acts, calls, pending } = setup({ withSeams: true });
  expect(await acts({ act: "admit", pending: pending.id, fingerprint: "ZZ99-ZZ99" })).toEqual({ error: "The fingerprint does not match the waiting device" });
  expect(calls.filter(c => c.startsWith("admit"))).toEqual([]);
  expect([await acts({ act: "admit", pending: pending.id, fingerprint: "AB12-CD34" }), calls.at(-1)]).toEqual([{ admitted: FROZEN }, `admit ${pending.id} recover`]);
});

test("P22: an admission the PC refuses (locked, strict, frozen) admits nobody", async () => {
  const { acts, pending } = setup({ withSeams: true, admitted: false });
  expect(await acts({ act: "admit", pending: pending.id, fingerprint: "AB12-CD34" })).toEqual({ error: "This PC refused to admit the key (locked, frozen, or its log cannot be read)" });
});

test("T37/T69/T70: remove, lift and revoke-all go through this PC's own seams", async () => {
  const { acts, calls } = setup({ withSeams: true });
  expect([await acts({ act: "remove", targets: [ROW] }), await acts({ act: "lift", blocks: [BLOCK] }), await acts({ act: "revoke_all" }), calls])
    .toEqual([{ removed: [ROW] }, { lifted: [BLOCK] }, { revoked: 2 }, [`remove ${ROW} owner`, `lift ${BLOCK} false owner`, "revoke_all owner"]]);
});

test("T69: lift reports earlier successes when a later ID is refused", async () => {
  const { acts, made } = setup({ withSeams: true }), unknown = `f:${"b".repeat(64)}`;
  made.appendLift = id => ({ outcome: id === BLOCK ? "applied" : "refused" });
  expect(await acts({ act: "lift", blocks: [BLOCK, unknown] })).toEqual({ lifted: [BLOCK], error: `${unknown} was not lifted: refused` });
});

test("P23: while the log cannot be read, every act that writes refuses, and list still answers", async () => {
  const { acts, calls, pending } = setup({ withSeams: true, logReadable: false });
  for (const act of [{ act: "remove", targets: [ROW] }, { act: "lift", blocks: [BLOCK] }, { act: "revoke_all" }, { act: "admit", pending: pending.id, fingerprint: "AB12-CD34" }]) {
    expect(await acts(act)).toEqual({ error: "This PC cannot read its safety log, so nothing is changed: log_unreadable" });
  }
  expect(calls).toEqual([]);
  expect(await acts({ act: "list" })).toHaveProperty("rows");
});
