import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { accountDeviceId, newRecordId, signAccountRecord, signSafetyRecord } from "../../shared/account-records.ts";
import { parseAccountDevicesFile, type AccountDevicesFile } from "../../shared/account-snapshot.ts";
import { writePrivateState } from "../private-state.ts";
import { rotateRelayIdentity } from "../relay/identity.ts";
import { bounded, caughtUp, relayAccountFixture, relayConnection, relayFixture } from "../relay/test-helpers.ts";
import { ACCOUNT_DEVICES_FILE } from "./account-devices.ts";
import { phone } from "./pairing.test-helpers.ts";
import { applyAccountRecords } from "./records.ts";
import { recoveryActs } from "./recovery-acts.ts";

const account = "acct_1";
const at = "2026-01-01T00:00:00.000Z";
const options = { accountOpensAll: true, accountService: { url: "https://offline.test", fetch: async () => new Response(null, { status: 503 }) } };

type Removal = (pc: Awaited<ReturnType<typeof relayAccountFixture>>, target: string, serverId: string) => Promise<void>;

const cases: readonly [string, Removal][] = [
  ["T19, T37, P8: revoking the account row by ID closes its session and survives restart", async ({ fixture }, key, serverId) => {
    const { devices } = fixture.app.context.services;
    expect(devices.revoke(accountDeviceId(serverId, key))).toBe(true);
    expect(devices.isTombstoned(key)).toBe(true);
  }],
  ["T36, P8: signed removal closes the account session before persistence and survives restart", async ({ fixture, member }, key, serverId) => {
    const record = await signAccountRecord({ v: 1, kind: "remove", account, key, signer: member.publicKey, id: newRecordId(), issued_at: at }, member.keys.privateKey);
    expect(await applyAccountRecords(fixture.app.context.services.devices, [record], serverId)).toMatchObject([{ outcome: "applied" }]);
  }],
  ["T51, T64, P8: a block revokes the target session before persistence and survives restart", async ({ fixture, member }, target) => {
    const record = await signSafetyRecord({ v: 1, kind: "block", account, target, target_no: 2, signer: member.publicKey, signer_no: 1, signed_at: at, nonce: newRecordId() }, member.keys.privateKey);
    expect(await fixture.app.context.services.devices.applyBlock(record, "handed")).toMatchObject({ outcome: "applied" });
  }],
];

test.each(cases)("%s", async (_name, remove) => {
  const pc = await relayAccountFixture("drive", account, options);
  let fixture = pc.fixture;
  try {
    const { stateDir } = fixture;
    const serverId = rotateRelayIdentity(stateDir).server_id;
    const { keys, spki: publicKey } = await phone();
    const id = accountDeviceId(serverId, publicKey);
    const path = join(stateDir, ACCOUNT_DEVICES_FILE);
    writePrivateState(path, {
      v: 1, account, server_id: serverId, version: 1, snapshot: "1".padStart(32, "0"),
      devices: [{ id, key: publicKey, no: 2, label: "Laptop", confirmed_at: at, last_signin_day: new Date().toISOString().slice(0, 10),
        origin: { from: "remote", how: "list", by: null, admit_no: 1, at }, state: "live", hold_until: null }],
    } satisfies AccountDevicesFile);
    const persisted = () => parseAccountDevicesFile(JSON.parse(readFileSync(path, "utf8"))).devices.map(r => r.id);
    fixture.app.stop();
    fixture = relayFixture(false, { ...options, stateDir });
    caughtUp(fixture);
    const recover = recoveryActs({ releases: fixture.app.context.services.recoveryReleases!, logReadable: () => true, user: "owner" });
    expect(await recover({ act: "release", rows: [id] })).toEqual({ released: [id] });
    const link = await relayConnection(fixture, { serverId });
    expect(await link.auth({ id, publicKey, keys })).toMatchObject({ device_id: id });
    const disksAtClose: string[][] = [];
    const { devices } = fixture.app.context.services;
    devices.onRevoke(id, () => disksAtClose.push(persisted()));

    await remove({ ...pc, fixture }, publicKey, serverId);

    expect(disksAtClose).toEqual([[id]]);
    expect(await bounded(link.serverError)).toBe("auth_revoked");
    await bounded(link.closed);
    expect([devices.has(id), persisted()]).toEqual([false, []]);
    fixture.app.stop();
    fixture = relayFixture(false, { ...options, stateDir });
    expect(fixture.app.context.services.devices.has(id)).toBe(false);
  } finally { fixture.close(); }
});
