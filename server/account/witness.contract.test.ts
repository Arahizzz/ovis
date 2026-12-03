/**
 * A PC in an account records for how long it has let each of the account's keys in (docs/account.md, "How long a
 * key has been let in"): the rows of the account, never a pairing made at the PC, and nothing decides by it.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { JOIN_HOLD_MS } from "./join-hold.ts";
import { ACCOUNT, createListedPc } from "./listed-pc.test-helpers.ts";
import { ACCOUNT_WITNESS_FILE, type WitnessRecord } from "./witness.ts";

const closes: (() => void)[] = [];
afterEach(() => { for (const close of closes.splice(0)) close(); });

async function recordingPc() {
  const pc = await createListedPc((close) => closes.push(close));
  const { services } = pc.fixture.app.context;
  const path = join(pc.fixture.stateDir, ACCOUNT_WITNESS_FILE);
  const file = () => JSON.parse(readFileSync(path, "utf8")) as WitnessRecord;
  const letIn = () => {
    using _clock = spyOn(Date, "now").mockReturnValue(Date.now() + JOIN_HOLD_MS);
    expect(services.accountRows!.access(pc.device.id)).toEqual({ ok: true });
  };
  return { ...pc, services, path, file, letIn };
}

test("the key of an account row enters the record when the row leaves its hold, and a pairing made at the PC never does", async () => {
  const pc = await recordingPc();
  pc.services.accountWitness!.step();
  expect(pc.file()).toMatchObject({ v: 1, account: ACCOUNT, server_id: pc.serverId, keys: {} });
  pc.letIn();
  expect(pc.file().keys).toEqual({ [pc.device.publicKey]: { wall: 0, ran: 0, seen: null } });
  expect(pc.services.devices.hasKey(pc.member.publicKey)).toBe(true);
  if (process.platform !== "win32") expect(statSync(pc.path).mode & 0o777).toBe(0o600);
});

test("a row the account stops naming leaves the record, leaving the account removes it, and stop writes it once more", async () => {
  const pc = await recordingPc();
  pc.letIn();
  const before = pc.file().saved;
  {
    using _clock = spyOn(Date, "now").mockReturnValue(Date.now() + 90_000);
    pc.fixture.app.stop();
  }
  expect(pc.file().saved).toBeGreaterThan(before);

  const pc2 = await recordingPc();
  pc2.letIn();
  expect(Object.keys(pc2.file().keys)).toEqual([pc2.device.publicKey]);
  pc2.service.removeDevice(ACCOUNT, pc2.device.publicKey);
  expect(await pc2.services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
  expect(pc2.services.accountRows!.rows()).toEqual([]);
  expect(pc2.file().keys).toEqual({});

  expect(existsSync(pc2.path)).toBe(true);
  pc2.services.devices.revokeAll();
  pc2.services.accountWitness!.step();
  expect(pc2.services.devices.account()).toBeNull();
  expect(existsSync(pc2.path)).toBe(false);
});
