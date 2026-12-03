import { describe, expect, test } from "bun:test";
import { newRecordId, signSafetyRecord, type DeviceLiftRecord } from "../../shared/account-records.ts";
import type { AccountSnapshotPage } from "../../shared/account-snapshot.ts";
import { phone, SERVER_ID } from "./pairing.test-helpers.ts";
import { readSnapshot, type PageAnswer, type ReadScope, type SnapshotPorts, type StagedRead } from "./snapshot-read.ts";

const ACCOUNT = "acct_1";
const [SNAP_A, SNAP_B, AT] = ["a".repeat(32), "b".repeat(32), "2026-11-05T01:02:03.456Z"];
const [older, newer, newest] = [await phone(), await phone(), await phone()];
const block = await signSafetyRecord({ v: 1, kind: "block", account: ACCOUNT, target: newer.spki, target_no: 2, signer: older.spki, signer_no: 1, signed_at: AT, nonce: newRecordId() }, older.keys.privateKey);
const lift = await signSafetyRecord({ v: 1, kind: "lift", account: ACCOUNT, target: block.id, signer: older.spki, signer_no: 1, signed_at: AT }, older.keys.privateKey);
const youngLift = await signSafetyRecord({ v: 1, kind: "lift", account: ACCOUNT, target: block.id, signer: newest.spki, signer_no: 3, signed_at: AT }, newest.keys.privateKey);

const page = (over: Partial<AccountSnapshotPage> = {}): AccountSnapshotPage => ({
  v: 1, snapshot: SNAP_A, account: ACCOUNT, server_id: SERVER_ID, version: 7, methods_version: 1, page: 0, last: true,
  devices: [{ key: older.spki, no: 1, eligible: true, label: "Phone" }], removed: [], blocks: [], lifts: [], freezes: [], ...over,
});
const answer = (over: Partial<AccountSnapshotPage> = {}): PageAnswer => ({ page: page(over) });

function pc(options: { lastVersion?: number | null; methods?: number | null; liftOk?: (lift: DeviceLiftRecord) => boolean; scope?: () => ReadScope | null } = {}) {
  const state = { gen: 10, lock: null as string | null, account: ACCOUNT, serverId: SERVER_ID };
  const events: string[] = [], committed: StagedRead[] = [], journaled: number[] = [];
  let methods = options.methods === undefined ? 1 : options.methods;
  const ports: SnapshotPorts = {
    scope: options.scope ?? (() => ({ account: state.account, serverId: state.serverId, gen: state.gen, lock: state.lock })),
    lastVersion: () => options.lastVersion === undefined ? 6 : options.lastVersion,
    knownBlocks: () => new Set(),
    deny: async record => { events.push(`deny ${(record as { id: string }).id === block.id ? "block" : (record as { id: string }).id}`); state.gen++; return true; },
    liftAuthority: async candidate => { events.push("lift checked"); return options.liftOk?.(candidate) ?? true; },
    commit: stage => { events.push("commit"); committed.push(stage); return stage.lifts.length; },
    methodsVersion: () => methods,
    journalMethod: version => { journaled.push(version); methods = version; },
    requestRead: () => { events.push("read requested"); },
  };
  return { ports, state, events, committed, journaled };
}

function serve(answers: readonly (PageAnswer | Error)[]) {
  const asked: (string | null)[] = [];
  let index = 0;
  const fetchPage = async (cursor: { snapshot: string | null; page: number }) => {
    asked.push(cursor.snapshot);
    const next = answers[index++];
    if (next === undefined) throw new Error("no more pages");
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetchPage, asked };
}
async function run(answers: readonly (PageAnswer | Error)[], opts?: Parameters<typeof pc>[0], maxPages?: number) {
  const machine = pc(opts), served = serve(answers);
  const outcome = await readSnapshot(served.fetchPage, machine.ports, maxPages);
  return { ...machine, ...served, outcome };
}

describe("S2-24 whole account reads (G1, T15, T52, T58, T60)", () => {
  test("G1: a whole read commits known device fields despite service extensions", async () => {
    const device = { key: older.spki, no: 1, label: "Phone", eligible: true, provider: "google", two_step: "set" } as const;
    const { outcome, committed } = await run([{ page: { ...page(), future_page: 2, devices: [{ ...device, two_step_set: true, future: 1 }] } }]);
    expect(outcome).toMatchObject({ committed: true });
    expect(committed.map(stage => stage.snapshot.devices)).toEqual([[device]]);
  });

  test("G1: partial, mixed or stale snapshots commit no widening or list drop", async () => {
    const first = answer({ last: false, blocks: [block] });
    const cases: { name: string; answers: (PageAnswer | Error)[]; reason: string; lastVersion?: number }[] = [
      { name: "mixed snapshot ids", answers: [first, answer({ page: 1, snapshot: SNAP_B, lifts: [lift] })], reason: "mixed_snapshot" },
      { name: "mixed methods version", answers: [first, answer({ page: 1, methods_version: 2 })], reason: "mixed_snapshot" },
      { name: "snapshot_gone", answers: [first, { snapshot_gone: true }], reason: "snapshot_gone" },
      { name: "a page fails", answers: [first, new Error("503")], reason: "page_failed" },
      { name: "no last page", answers: [first, answer({ page: 1, last: false }), answer({ page: 2, last: false })], reason: "incomplete" },
      { name: "pages out of order", answers: [first, answer({ page: 2 })], reason: "malformed" },
      { name: "another account", answers: [first, answer({ page: 1, account: "acct_2" })], reason: "scope_mismatch" },
      { name: "another relay identity", answers: [first, answer({ page: 1, server_id: "f".repeat(32) })], reason: "scope_mismatch" },
      { name: "older than the last snapshot applied", answers: [answer({ version: 5, blocks: [block] })], reason: "stale", lastVersion: 6 },
      { name: "a missing part is not an empty part", answers: [first, { page: { ...page({ page: 1 }), devices: undefined } }], reason: "malformed" },
      { name: "a key named twice across pages", answers: [first, answer({ page: 1 })], reason: "malformed" },
    ];
    for (const { name, answers, reason, lastVersion } of cases) {
      const { outcome, committed, events } = await run(answers, lastVersion === undefined ? {} : { lastVersion }, 3);
      expect({ name, got: outcome.committed ? "committed" : outcome.reason, committed }).toEqual({ name, got: reason, committed: [] });
      if (reason !== "stale") expect({ name, events }).toEqual({ name, events: ["deny block"] });
    }
  });

  test("G1: every later page is asked by the first page's snapshot id, and a whole read commits once", async () => {
    const devices = [{ key: older.spki, no: 1, eligible: true, label: "Phone" }, { key: newer.spki, no: 2, eligible: true, label: "Laptop" }, { key: newest.spki, no: 3, eligible: true, label: "Tablet" }];
    const { asked, outcome, committed } = await run([answer({ last: false, devices: [devices[0]!] }), answer({ page: 1, last: false, devices: [devices[1]!] }), answer({ page: 2, devices: [devices[2]!] })]);
    expect([asked, outcome, committed.map(s => s.snapshot.devices.map(d => d.no))])
      .toEqual([[null, SNAP_A, SNAP_A], { committed: true, snapshot: SNAP_A, denials: 0, liftsRefused: 0 }, [[1, 2, 3]]]);
  });

  test("G1: a binding, identity or lock that changed during the read throws the stage away", async () => {
    for (const change of ["account", "serverId", "lock"] as const) {
      const machine = pc();
      const outcome = await readSnapshot(async cursor => {
        if (cursor.snapshot === null) return answer({ last: false, devices: [], lifts: [lift] });
        if (change === "lock") machine.state.lock = "lock-1";
        else machine.state[change] = `${machine.state[change]}-changed`;
        return answer({ page: 1 });
      }, machine.ports);
      expect({ change, outcome, committed: machine.committed }).toEqual({ change, outcome: { committed: false, reason: "scope_changed", denials: 0 }, committed: [] });
    }
  });

  test("G1: a PC in no account reads nothing", async () => {
    const { outcome, asked } = await run([answer()], { scope: () => null });
    expect([outcome, asked]).toEqual([{ committed: false, reason: "unbound", denials: 0 }, []]);
  });

  test("T15: denials apply as they are read and a widening commits only at a validated unchanged generation", async () => {
    const { events, outcome, committed } = await run([answer({ last: false, devices: [], lifts: [lift] }), answer({ page: 1, blocks: [block] })]);
    expect([events, outcome, committed[0]?.lifts]).toEqual([["deny block", "lift checked", "commit"], { committed: true, snapshot: SNAP_A, denials: 1, liftsRefused: 0 }, [lift]]);
    const raced = pc();
    const racing = async (cursor: { snapshot: string | null }) => {
      if (cursor.snapshot === null) return answer({ last: false, devices: [], blocks: [block], lifts: [lift] });
      raced.state.gen += 1;
      return answer({ page: 1 });
    };
    expect([await readSnapshot(racing, raced.ports), raced.committed]).toEqual([{ committed: false, reason: "generation_changed", denials: 1 }, []]);
  });

  test("T52: a partial-read lift cannot thaw; a complete accepted lift still needs PC-local age authority", async () => {
    expect((await run([answer({ last: false, lifts: [lift] }), new Error("timeout")])).committed).toEqual([]);
    const whole = await run([answer({ lifts: [lift, youngLift] })], { liftOk: c => c.id === lift.id });
    expect([whole.outcome, whole.committed[0]?.lifts, whole.events]).toEqual([{ committed: true, snapshot: SNAP_A, denials: 0, liftsRefused: 1 }, [lift], ["lift checked", "lift checked", "commit"]]);
    const raced = pc();
    raced.ports.liftAuthority = async () => { raced.state.gen += 1; return true; };
    expect([await readSnapshot(serve([answer({ lifts: [lift] })]).fetchPage, raced.ports), raced.committed]).toEqual([{ committed: false, reason: "generation_changed", denials: 0 }, []]);
  });

  test("T58: committed method version change journals once and never treats a bell as authority", async () => {
    const machine = pc({ methods: 1 });
    await readSnapshot(serve([answer({ methods_version: 2 })]).fetchPage, machine.ports);
    await readSnapshot(serve([answer({ methods_version: 2, version: 8 })]).fetchPage, machine.ports);
    expect(machine.journaled).toEqual([2]);
    expect((await run([answer({ methods_version: 3, last: false, devices: [] }), answer({ page: 1, snapshot: SNAP_B, methods_version: 3 })], { methods: 1 })).journaled).toEqual([]);
    const rung = await run([new Error("service down")], { methods: 1 });
    expect([rung.journaled, rung.committed]).toEqual([[], []]);
  });
});
