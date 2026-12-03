import { afterEach, describe, expect, test } from "bun:test";
import { FakeAccountService } from "../../shared/account-service-fake.ts";
import { tempTracker } from "../../shared/fs-test-helpers.ts";
import { DeviceStore } from "../devices.ts";
import { rotateRelayIdentity } from "../relay/identity.ts";
import { ACCOUNT, registerSnapshotPc } from "./listed-pc.test-helpers.ts";
import { AccountMailbox } from "./mailbox.ts";
import { phone } from "./pairing.test-helpers.ts";
import { readSnapshot, type SnapshotPorts, type StagedRead } from "./snapshot-read.ts";

const dirs = tempTracker("s2-24-fetch-");
afterEach(() => dirs.cleanup());

const spki = async () => (await phone()).spki;

async function setup(opensAll: boolean, devices: number, wired = true) {
  const stateDir = dirs.make();
  const identity = rotateRelayIdentity(stateDir);
  const service = new FakeAccountService();
  service.opensAll = opensAll;
  await registerSnapshotPc(service, { stateDir }, identity);
  for (let i = 0; i < devices; i++) service.registerDevice(ACCOUNT, await spki(), `Device ${i + 1}`);
  const committed: StagedRead[] = [], bodies: Record<string, unknown>[] = [];
  const used = [{ key: await spki(), day: "2026-11-20" }];
  const ports: SnapshotPorts = {
    scope: () => ({ account: ACCOUNT, serverId: identity.server_id, gen: 0, lock: null }),
    lastVersion: () => null, knownBlocks: () => new Set(), deny: async () => false, liftAuthority: async () => false,
    commit: stage => { committed.push(stage); return stage.lifts.length; },
    methodsVersion: () => null, journalMethod: () => {}, requestRead: () => {},
  };
  const mailbox = new AccountMailbox({
    devices: new DeviceStore(stateDir), identity: () => identity, service: "https://account.test",
    fetch: async (request: Request) => {
      if (new URL(request.url).pathname === "/v1/pc/snapshot") bodies.push(await request.clone().json() as Record<string, unknown>);
      return await service.fetch(request);
    },
    ...(wired ? { snapshot: { account: () => ACCOUNT, ports: () => ports, used: () => used } } : {}),
  });
  return { service, mailbox, ports, committed, identity, used, bodies };
}

describe("S2-24 the PC reads the account's snapshot with a proof of its relay key (G1)", () => {
  test("G1: a whole read of several pages comes back through the PC's own proof and commits once", async () => {
    const pc = await setup(true, 250);
    expect((await readSnapshot(c => pc.mailbox.snapshotPage(ACCOUNT, c), pc.ports)).committed).toBe(true);
    expect(pc.committed).toHaveLength(1);
    expect(pc.committed[0]!.snapshot.devices.map(d => d.no)).toEqual(Array.from({ length: 250 }, (_, i) => i + 1));
    expect(pc.committed[0]!.snapshot.server_id).toBe(pc.identity.server_id);
  });

  test("G1: a snapshot the service no longer holds throws the read away", async () => {
    const pc = await setup(true, 150);
    const outcome = await readSnapshot(async c => { if (c.page === 1) pc.service.dropSnapshots(); return await pc.mailbox.snapshotPage(ACCOUNT, c); }, pc.ports);
    expect([outcome, pc.committed]).toEqual([{ committed: false, reason: "snapshot_gone", denials: 0 }, []]);
  });

  test("G1: a service with the release flag off has no snapshot, so nothing is committed", async () => {
    const pc = await setup(false, 1);
    expect([await readSnapshot(c => pc.mailbox.snapshotPage(ACCOUNT, c), pc.ports), pc.committed]).toEqual([{ committed: false, reason: "page_failed", denials: 0 }, []]);
  });

  test("G1: a mailbox the server gave no snapshot ports (release flag off) never reads a snapshot", async () => {
    const off = await setup(true, 3, false);
    expect([await off.mailbox.readSnapshot(), off.service.requests.some(r => r.includes("/v1/pc/snapshot"))]).toEqual([null, false]);
    const on = await setup(true, 3);
    expect(await on.mailbox.readSnapshot()).toMatchObject({ committed: true });
    expect(on.committed.map(s => s.snapshot.devices.length)).toEqual([3]);
  });

  test("P9: page 0 of a read carries the days this PC saw keys used, and no later page does", async () => {
    const pc = await setup(true, 150);
    expect(await pc.mailbox.readSnapshot()).toMatchObject({ committed: true });
    expect(pc.bodies.map(b => b.used ?? null)).toEqual([pc.used, null]);
  });
});
