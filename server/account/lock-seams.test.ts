import { afterEach, describe, expect, test } from "bun:test";
import { tempTracker } from "../../shared/fs-test-helpers.ts";
import { DeviceStore } from "../devices.ts";
import { DeviceJournal } from "./device-journal.ts";
import { phone } from "./pairing.test-helpers.ts";
import { PcAccountState } from "./pc-binding.ts";
import { RemovalEvidence } from "./removal-evidence.ts";
import { SafetyLog } from "./safety-log.ts";

const dirs = tempTracker("ovis-lock-seams-");
afterEach(() => dirs.cleanup());

const key = async () => (await phone()).spki;
function open() {
  const dir = dirs.make();
  const log = SafetyLog.open(dir);
  const devices = new DeviceStore(dir, null, null, { safety: log, pc: PcAccountState.open(dir), removals: RemovalEvidence.open(dir, log), journal: DeviceJournal.open(dir, () => log.ensureFile()) });
  return { devices, log };
}

describe("what the lock asks of the rows (P11, T46)", () => {
  test("T46: turning the lock on ends every row not confirmed on this PC's screen, with its sessions, in that turn", async () => {
    const { devices } = open();
    const remote = devices.pairRelay(devices.startPairing().code, "Phone", await key())!.device.id;
    const screen = await key();
    const { codeId } = devices.redeemCode(devices.startPairing().code, "code", screen) as { codeId: string };
    const local = devices.admitConfirmed({ codeId, key: screen, label: "Laptop", source: "screen" })!.id;
    expect([devices.originOf(remote)?.from, devices.originOf(local)?.from, devices.originOf("0000000000000000")]).toEqual(["remote", "pc", null]);
    let closed = false;
    devices.onRevoke(remote, () => { closed = true; });
    expect([devices.endUnlockedRows(), closed, devices.has(remote), devices.has(local)]).toEqual([[remote], true, false, true]);
  });

  test("P11: the lock and its unlock are written by the log itself, under the PC's binding, and never without one", () => {
    const log = SafetyLog.open(dirs.make());
    expect(log.appendLock(null)).toMatchObject({ outcome: "refused", code: "record_invalid" });
    const locked = log.appendLock({ account: "acct_1" });
    expect([locked.outcome, log.inForce.locked]).toEqual(["applied", true]);
    expect([log.appendUnlock(locked.id, { account: "acct_1" }).outcome, log.inForce.locked]).toEqual(["applied", false]);
  });

  test("T46: a lock on disk keeps every row not confirmed on this screen out, whether or not its teardown ran", async () => {
    const { devices, log } = open();
    const remote = devices.pairRelay(devices.startPairing().code, "Phone", await key())!.device.id;
    log.appendLock({ account: "acct_1" });
    expect([devices.sessionRow(remote), devices.pairRelay(devices.startPairing().code, "Tablet", await key())]).toEqual([null, null]);
  });
});
