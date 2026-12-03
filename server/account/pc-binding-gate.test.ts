import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempTracker } from "../../shared/fs-test-helpers.ts";
import { DeviceStore } from "../devices.ts";
import { privateStateFs } from "../private-state.ts";
import { loadRelayIdentity } from "../relay/identity.ts";
import { relayFixture } from "../relay/test-helpers.ts";
import { ADMISSION_FILE } from "./admission-order.ts";
import { phone } from "./pairing.test-helpers.ts";
import { PcAccountState } from "./pc-binding.ts";

const ACCOUNT = "acct_1";
const dirs = tempTracker("ovis-pc-binding-gate-");
const fixtures: ReturnType<typeof relayFixture>[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); dirs.cleanup(); });

const stateDir = () => dirs.make();
const key = async () => (await phone()).spki;
const store = (dir: string) => new DeviceStore(dir, null, null, { pc: PcAccountState.open(dir) });
const pcFile = (dir: string) => JSON.parse(readFileSync(join(dir, ADMISSION_FILE), "utf8")) as Record<string, unknown> & { binding: { account: string; bind_id: string } | null; clears: unknown[]; next_admit: number; others_ever: boolean };
const copyPc = (from: string, to: string) => writeFileSync(join(to, ADMISSION_FILE), readFileSync(join(from, ADMISSION_FILE)), { mode: 0o600 });

function boundFolder(dir: string, account: string, first = "first") {
  const state = PcAccountState.open(dir);
  state.migrate(null, false);
  state.bind(account, first).commit();
  return state;
}
function start(dir: string, accountOpensAll: boolean, sibling?: string) {
  const fixture = relayFixture(false, { stateDir: dir, accountOpensAll, ...(sibling ? { siblingStateDir: sibling } : {}) });
  fixtures.push(fixture);
  return fixture.app.context.services.devices;
}
async function linked(devices: DeviceStore, account = ACCOUNT): Promise<{ id: string; key: string }> {
  const k = await key();
  const id = devices.pairRelay(devices.startPairing().code, "Phone", k)!.device.id;
  if (devices.linkAccountKey(id, k, k, account) === null) throw new Error("link failed");
  return { id, key: k };
}
async function linkedDir(account = ACCOUNT) {
  const dir = stateDir(), devices = store(dir);
  return { dir, devices, first: await linked(devices, account) };
}
function withFailingRename(dir: string, shouldFail: () => boolean, fn: () => void) {
  const rename = privateStateFs.renameSync;
  privateStateFs.renameSync = (from, to) => { if (to === join(dir, ADMISSION_FILE) && shouldFail()) throw new Error("simulated EIO"); return rename(from, to); };
  try { fn(); } finally { privateStateFs.renameSync = rename; }
}

describe("the PC's account binding holds through upgrades, siblings and failures (P12, T13, T59, T67)", () => {
  test("P21: S2-03's account-pc.json, as main writes it, is read with the flag on and off, and the upgrade binds the rows' account", async () => {
    for (const flag of [false, true]) {
      const dir = stateDir();
      writeFileSync(join(dir, ADMISSION_FILE), JSON.stringify({ v: 1, next_admit: 1 }), { mode: 0o600 });
      const devices = start(dir, flag);
      expect(() => devices.startPairing()).not.toThrow();
      expect(devices.failsClosed).toBe(false);
    }
  });

  test("P12, T59: a bind_id either folder lists among its clears never stands, and two standing accounts fail closed", () => {
    const [a, b, c, d] = [stateDir(), stateDir(), stateDir(), stateDir()];
    const one = boundFolder(a, ACCOUNT);
    copyPc(a, b);
    one.clear("unlisted", "account");
    expect([start(b, true, a).account(), pcFile(b).clears.length]).toEqual([null, 1]);
    boundFolder(c, "acct_a", "acct_a");
    boundFolder(d, "acct_b", "acct_b");
    expect(start(c, true, d).failsClosed).toBe(true);
  });

  test("P12, T48: a clear in the active folder survives starting its sibling alone after merge", () => {
    const [a, b] = [stateDir(), stateDir()];
    const active = boundFolder(a, ACCOUNT);
    copyPc(a, b);
    expect(active.clear("unlisted", "account")).toBe(true);
    const merged = start(a, true, b);
    expect([merged.failsClosed, merged.account(), start(b, true).account()]).toEqual([false, null, null]);
  });

  test("T13: a failure after the member row is on disk takes nothing back: the binding and the count stand", async () => {
    const dir = stateDir(), devices = store(dir), k = await key();
    const id = devices.pairRelay(devices.startAccountPairing(ACCOUNT).code, "First", k)!.device.id;
    devices.onPaired(() => { throw new Error("notification failed"); });
    try { devices.linkAccountKey(id, k, k, ACCOUNT); } catch { /* notification failure */ }
    expect([pcFile(dir).binding?.account, pcFile(dir).next_admit, store(dir).failsClosed]).toEqual([ACCOUNT, 2, false]);
  });

  test("T13: a stop between the binding and the member row leaves the PC in no account at the next start", async () => {
    const dir = stateDir(), devices = store(dir), k = await key();
    devices.pairRelay(devices.startPairing().code, "First", k);
    PcAccountState.open(dir).bind(ACCOUNT, k);
    expect(store(dir).account()).toBeNull();
  });

  test("T67, H2: a second account row sets others_ever, and a PC that had devices is never a first-device PC", async () => {
    const { dir, devices } = await linkedDir();
    expect(pcFile(dir).others_ever).toBe(false);
    await linked(devices);
    expect([pcFile(dir).others_ever, PcAccountState.open(dir).othersEver()]).toEqual([true, true]);
    const used = stateDir(), before = new DeviceStore(used);
    before.pair(before.startPairing().code, "Former", "drive");
    before.revokeAll();
    store(used);
    expect(pcFile(used).others_ever).toBe(true);
  });

  test("T59: Revoke all that cannot clear the binding does not report success", async () => {
    const { dir, devices } = await linkedDir();
    withFailingRename(dir, () => true, () => expect(() => devices.revokeAll()).toThrow());
    expect(devices.failsClosed).toBe(true);
  });

  test("S19: a binding whose account is not a string is damage, not a PC in no account", () => {
    const dir = stateDir();
    writeFileSync(join(dir, ADMISSION_FILE), JSON.stringify({ v: 1, next_admit: 1, binding: { bind_id: "a".repeat(32) }, clears: [], first: null, others_ever: false }), { mode: 0o600 });
    expect(PcAccountState.open(dir).strict).not.toBeNull();
  });

  test("P12, S19: after both folders migrated, a sibling's standing binding is this folder's too, and rows of an account the PC is not in fail closed", async () => {
    const [a, { dir: b }, c] = [stateDir(), await linkedDir("acct_x"), stateDir()];
    store(a);
    expect(PcAccountState.open(a).account()).toBeNull();
    const devices = start(a, true, b);
    expect(devices.account()).toBe("acct_x");
    expect(() => devices.startPairing()).not.toThrow();
    store(c);
    writeFileSync(join(c, "devices.json"), readFileSync(join(b, "devices.json")), { mode: 0o600 });
    expect(store(c).failsClosed).toBe(true);
  });

  test("T67, H2: a member a signed add brings in sets others_ever", async () => {
    const { dir, devices, first } = await linkedDir();
    devices.addAccountDevice({ id: "b".repeat(16), key: await key(), label: "Added", role: "drive", account: ACCOUNT, addedBy: first.id });
    expect(pcFile(dir).others_ever).toBe(true);
  });

  test("S19: a PC already strict clears no binding it cannot write, and Revoke all and an identity reset still go through", async () => {
    const { dir } = await linkedDir();
    writeFileSync(join(dir, ADMISSION_FILE), JSON.stringify({ ...pcFile(dir), next_admit: 1 }), { mode: 0o600 });
    const strict = store(dir);
    expect(strict.failsClosed).toBe(true);
    expect(() => strict.revokeAll()).not.toThrow();
    expect(strict.clearAccountBinding("identity_reset", "pc")).toBe(false);
  });

  test("T13: a first link whose binding cannot be made to stand is no success, and a pending binding whose row is on disk stands at the next start", async () => {
    const dir = stateDir(), devices = store(dir), k = await key();
    const id = devices.pairRelay(devices.startPairing().code, "First", k)!.device.id;
    let writes = 0;
    withFailingRename(dir, () => ++writes === 2, () => expect(() => devices.linkAccountKey(id, k, k, ACCOUNT)).toThrow());
    expect([devices.failsClosed, store(dir).account()]).toEqual([true, ACCOUNT]);
  });

  test("P12: a folder taking its sibling's standing binding takes the key that first bound it too", async () => {
    const [a, { dir: b, first }] = [stateDir(), await linkedDir("acct_x")];
    store(a);
    start(a, true, b);
    expect(PcAccountState.open(a).first()?.key).toBe(first.key);
  });

  test("P12: only a binding of this PC's own relay identity counts: another identity's folder is no sibling of it", () => {
    const [a, b] = [stateDir(), stateDir()];
    for (const [dir, account] of [[a, "acct_a"], [b, "acct_b"]] as const) { boundFolder(dir, account, account); loadRelayIdentity(dir); }
    const devices = start(a, true, b);
    expect([devices.failsClosed, devices.account()]).toEqual([false, "acct_a"]);
  });

  test.each([
    ["P12: Revoke all with the flag off clears the binding the flag-on PC left, so the next flag-on start is in no account", false],
    ["P12: an identity reset with the flag off clears the binding the flag-on PC left", true],
  ] as const)("%s", async (_title, resetIdentity) => {
    const { dir } = await linkedDir();
    if (!resetIdentity) new DeviceStore(dir).revokeAll();
    else {
      const f = relayFixture(false, { stateDir: dir, accountOpensAll: false });
      try { await f.app.context.services.relay.resetIdentity(); } finally { f.app.stop(); }
    }
    expect(store(dir).account()).toBeNull();
  });
});
