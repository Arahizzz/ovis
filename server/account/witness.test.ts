import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempTracker } from "../../shared/fs-test-helpers.ts";
import { privateStateFs } from "../private-state.ts";
import { ACCOUNT_WITNESS_FILE, AccountWitness, WITNESS_INTERVAL_MS, type WitnessedRow, type WitnessRecord } from "./witness.ts";

const [ACCOUNT, SERVER, PHONE, TABLET] = ["acct_1a2b3c4d5e6f", "a".repeat(32), "phone-key", "tablet-key"];
const [T0, MINUTE, HOUR] = [1_795_000_000_000, 60_000, 3_600_000];
const temps = tempTracker("witness-");
afterEach(() => temps.cleanup());

const lets = (key: string, seen: number | null = null): WitnessedRow => ({ key, lets: true, seen });
const waits = (key: string): WitnessedRow => ({ key, lets: false, seen: null });

function recording(stateDir = temps.make(), initial?: { rows?: WitnessedRow[] | null; wall?: number; scope?: { account: string | null; serverId: string } | null }) {
  const world = {
    wall: initial?.wall ?? T0, mono: 5_000,
    scope: (initial?.scope !== undefined ? initial.scope : { account: ACCOUNT as string | null, serverId: SERVER }) as { account: string | null; serverId: string } | null,
    rows: (initial?.rows !== undefined ? initial.rows : []) as WitnessedRow[] | null,
  };
  const witness = new AccountWitness({ stateDir, scope: () => world.scope, rows: () => world.rows, wall: () => world.wall, mono: () => world.mono });
  const path = join(stateDir, ACCOUNT_WITNESS_FILE);
  const file = () => JSON.parse(readFileSync(path, "utf8")) as WitnessRecord;
  return {
    stateDir, world, witness, path, file,
    phone: () => file().keys[PHONE],
    pass(ms: number, times = 1) { for (let i = 0; i < times; i++) { world.wall += ms; world.mono += ms; witness.step(); } },
    tick(wallDelta: number, monoDelta: number) { world.wall += wallDelta; world.mono += monoDelta; witness.step(); },
  };
}
function startedPhone(seen: number | null = null, stateDir = temps.make(), initial?: Parameters<typeof recording>[1]) {
  const made = recording(stateDir, { rows: [lets(PHONE, seen)], ...initial });
  made.witness.step();
  return made;
}
function withMutedConsole(run: (said: ReturnType<typeof spyOn>) => void) {
  const said = spyOn(console, "error").mockImplementation(() => undefined);
  try { run(said); } finally { said.mockRestore(); }
}

describe("the record of how long this PC has let each key in through its account", () => {
  test("a key enters at nothing when its row first lets it in, and both counters grow with the time it stays in", () => {
    const made = recording();
    made.witness.step();
    expect(made.file()).toEqual({ v: 1, account: ACCOUNT, server_id: SERVER, saved: T0 / 1000, keys: {} });
    made.world.rows = [lets(PHONE, 1_794_990_000)];
    made.pass(MINUTE);
    expect(made.file().keys).toEqual({ [PHONE]: { wall: 0, ran: 0, seen: 1_794_990_000 } });
    made.pass(4 * MINUTE, 2);
    expect(made.file()).toMatchObject({ saved: (T0 + 9 * MINUTE) / 1000, keys: { [PHONE]: { wall: 480, ran: 480, seen: 1_794_990_000 } } });
    made.world.rows = [lets(PHONE, 1_794_990_000), lets(TABLET)];
    made.pass(MINUTE, 2);
    expect(made.file().keys).toEqual({ [PHONE]: { wall: 600, ran: 600, seen: 1_794_990_000 }, [TABLET]: { wall: 60, ran: 60, seen: null } });
  });

  test("the file is the owner's alone to read, and the record answers what it holds", () => {
    const made = startedPhone();
    made.pass(MINUTE);
    if (process.platform !== "win32") expect(statSync(made.path).mode & 0o777).toBe(0o600);
    expect(made.witness.record()).toEqual(made.file());
  });

  test("the wall clock set forward gives a key the time the PC ran and a minute, never the jump; set back, it takes nothing away", () => {
    const made = startedPhone();
    made.tick(48 * HOUR, MINUTE);
    expect(made.phone()).toMatchObject({ wall: 120, ran: 60 });
    made.tick(-12 * HOUR, MINUTE);
    expect(made.phone()).toMatchObject({ wall: 120, ran: 120 });
  });

  test("across a restart the time the PC was off counts by the wall clock, a day at most, and not as time it ran", () => {
    const made = startedPhone();
    made.pass(HOUR);
    made.witness.stop();
    expect(made.phone()).toMatchObject({ wall: 3600, ran: 3600 });
    const again = startedPhone(null, made.stateDir, { wall: T0 + 4 * HOUR });
    expect(again.file()).toMatchObject({ saved: (T0 + 4 * HOUR) / 1000, keys: { [PHONE]: { wall: 4 * 3600, ran: 3600 } } });
    again.witness.stop();
    const late = startedPhone(null, made.stateDir, { wall: T0 + 4 * HOUR + 30 * 24 * HOUR });
    expect(late.phone()).toMatchObject({ wall: 4 * 3600 + 86_400, ran: 3600 });
    late.witness.stop();
    expect(startedPhone(null, made.stateDir, { wall: T0 }).phone()).toMatchObject({ wall: 4 * 3600 + 86_400, ran: 3600 });
  });

  test("a row that only waits is no break and counts no time; one that stops standing leaves, and starts at nothing when it is let in again", () => {
    const made = recording(temps.make(), { rows: [lets(PHONE), lets(TABLET)] });
    made.witness.step();
    made.pass(HOUR);
    made.world.rows = [waits(PHONE), lets(TABLET)];
    made.pass(HOUR, 2);
    expect(made.file().keys).toMatchObject({ [PHONE]: { wall: 3600, ran: 3600 }, [TABLET]: { wall: 3 * 3600, ran: 3 * 3600 } });
    made.world.rows = [lets(PHONE), lets(TABLET)];
    made.pass(HOUR, 2);
    expect(made.phone()).toMatchObject({ wall: 2 * 3600, ran: 2 * 3600 });
    made.world.rows = [lets(PHONE)];
    made.witness.step();
    expect(Object.keys(made.file().keys)).toEqual([PHONE]);
    made.world.rows = [lets(PHONE), lets(TABLET)];
    made.pass(HOUR);
    expect(made.file().keys[TABLET]).toEqual({ wall: 0, ran: 0, seen: null });
  });

  test("rows that cannot be read change nothing and count no time", () => {
    const made = startedPhone();
    made.pass(HOUR);
    made.world.rows = null;
    made.pass(HOUR);
    expect(made.phone()).toMatchObject({ wall: 3600, ran: 3600 });
    made.world.rows = [lets(PHONE)];
    made.pass(HOUR, 2);
    expect(made.phone()).toMatchObject({ wall: 2 * 3600, ran: 2 * 3600 });
  });

  test("the record goes with the account and the relay identity: another of either starts it anew, and a PC in no account keeps none", () => {
    const made = startedPhone();
    made.pass(HOUR);
    made.world.scope = null;
    made.pass(MINUTE);
    expect(made.phone()).toMatchObject({ wall: 3600, ran: 3600 });
    made.world.scope = { account: ACCOUNT, serverId: "b".repeat(32) };
    made.pass(MINUTE);
    expect(made.file()).toMatchObject({ server_id: "b".repeat(32), keys: { [PHONE]: { wall: 0, ran: 0 } } });
    made.pass(HOUR);
    made.world.scope = { account: "acct_other0000001", serverId: "b".repeat(32) };
    made.pass(MINUTE);
    expect(made.file()).toMatchObject({ account: "acct_other0000001", keys: { [PHONE]: { wall: 0, ran: 0 } } });
    made.world.scope = { account: null, serverId: "b".repeat(32) };
    made.world.rows = [];
    made.pass(MINUTE);
    expect([existsSync(made.path), made.witness.record()]).toEqual([false, null]);

    const other = startedPhone();
    other.pass(HOUR);
    other.witness.stop();
    const reset = startedPhone(null, other.stateDir, { scope: { account: ACCOUNT, serverId: "c".repeat(32) }, wall: T0 + 2 * HOUR });
    expect(reset.file()).toMatchObject({ server_id: "c".repeat(32), keys: { [PHONE]: { wall: 0, ran: 0 } } });
  });

  test("a file that does not read as the record starts it anew: that only delays", () => {
    const base = { v: 1, account: ACCOUNT, server_id: SERVER, saved: T0 / 1000 };
    for (const text of ["{", JSON.stringify({ ...base, v: 2, keys: {} }), JSON.stringify({ ...base, keys: { [PHONE]: { wall: -1, ran: 0, seen: null } } }), JSON.stringify({ ...base, keys: { [PHONE]: { wall: 90_000, ran: "90000", seen: null } } })]) {
      const made = recording(temps.make(), { rows: [lets(PHONE)] });
      writeFileSync(made.path, text);
      made.witness.step();
      expect(made.file().keys).toEqual({ [PHONE]: { wall: 0, ran: 0, seen: null } });
    }
  });

  test("a write that fails loses nothing the PC still runs with: the next one holds the whole time", () => {
    const made = startedPhone();
    withMutedConsole((said) => {
      const failing = spyOn(privateStateFs, "renameSync").mockImplementation(() => { throw new Error("disk full"); });
      try { made.pass(HOUR, 2); expect(made.phone()).toMatchObject({ wall: 0, ran: 0 }); expect(said).toHaveBeenCalledTimes(1); }
      finally { failing.mockRestore(); }
    });
    made.pass(HOUR);
    expect(made.phone()).toMatchObject({ wall: 3 * 3600, ran: 3 * 3600 });
  });

  test("rows that throw when they are read break nothing: the record says so once and goes on", () => {
    const made = startedPhone(), rows = made.world.rows;
    withMutedConsole((said) => {
      Object.defineProperty(made.world, "rows", { configurable: true, get() { throw new Error("no rows"); } });
      try { made.pass(HOUR, 2); expect(said).toHaveBeenCalledTimes(1); }
      finally { Object.defineProperty(made.world, "rows", { configurable: true, writable: true, value: rows }); }
    });
    made.pass(HOUR, 2);
    expect(made.phone()).toMatchObject({ wall: 3600, ran: 3600 });
  });

  test("time in which the rows could not be read is not given back as time the PC was off at the next start", () => {
    const made = startedPhone();
    made.pass(HOUR);
    made.world.rows = null;
    made.pass(HOUR, 5);
    made.witness.stop();
    expect(made.file()).toMatchObject({ saved: (T0 + 6 * HOUR) / 1000, keys: { [PHONE]: { wall: 3600, ran: 3600 } } });
    expect(startedPhone(null, made.stateDir, { wall: T0 + 6 * HOUR + MINUTE }).phone()).toMatchObject({ wall: 3660, ran: 3600 });
  });

  test("a record that could not be deleted when the PC left its account is deleted at a later step", () => {
    const made = startedPhone();
    made.world.scope = { account: null, serverId: SERVER };
    made.world.rows = [];
    withMutedConsole((said) => {
      const failing = spyOn(privateStateFs, "unlinkSync").mockImplementation(() => { throw Object.assign(new Error("busy"), { code: "EBUSY" }); });
      try { made.pass(MINUTE, 2); expect(existsSync(made.path)).toBe(true); expect(said).toHaveBeenCalledTimes(1); }
      finally { failing.mockRestore(); }
    });
    made.pass(MINUTE);
    expect(existsSync(made.path)).toBe(false);
    made.pass(MINUTE);
    expect(made.witness.record()).toBeNull();
  });

  test("it takes the time at least every five minutes while it runs, and once more when it stops", () => {
    expect(WITNESS_INTERVAL_MS).toBeLessThanOrEqual(5 * MINUTE);
    const made = startedPhone();
    made.world.wall += 2 * MINUTE;
    made.world.mono += 2 * MINUTE;
    made.witness.stop();
    expect(made.file()).toMatchObject({ saved: (T0 + 2 * MINUTE) / 1000, keys: { [PHONE]: { wall: 120, ran: 120 } } });
  });
});

describe("what the record tells a device of its account (admits)", () => {
  test("rows that cannot be read are no answer, not an answer that nobody is let in", () => {
    const made = startedPhone();
    expect(made.witness.admits()?.admits.map((r) => r.key)).toEqual([PHONE]);
    made.world.rows = null;
    expect(made.witness.admits()).toBeNull();
  });

  test("how long ago a key was last used is read now, from the newest use the rows know", () => {
    const made = startedPhone(T0 / 1000 - 100);
    expect(made.witness.admits()?.admits[0]?.idle).toBe(100);
    made.world.wall += 2 * MINUTE;
    made.world.mono += 2 * MINUTE;
    expect(made.witness.admits()?.admits[0]?.idle).toBe(220);
    made.world.rows = [lets(PHONE, T0 / 1000 + 100)];
    expect(made.witness.admits()?.admits[0]?.idle).toBe(20);
  });
});
