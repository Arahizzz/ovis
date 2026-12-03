import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { accountDeviceId, newRecordId, signAccountRecord } from "../../shared/account-records.ts";
import { FakeAccountService } from "../../shared/account-service-fake.ts";
import { JOIN_HOLD_MS } from "./join-hold.ts";
import { ACCOUNT, registerSnapshotPc } from "./listed-pc.test-helpers.ts";
import { phone } from "./pairing.test-helpers.ts";
import { RemovalEvidence } from "./removal-evidence.ts";
import {
  credentialStatus, makeSiblingDirs, matrixFetch, pairBrowser, pairMember,
  startUpgraded, useV057, withApp, withWall,
} from "./step2-upgrade-v057.test-helpers.ts";

const suite = useV057("ovis-upgrade-revoke-");

test.skipIf(!suite.available).each(["all", "re-pair", "re-pair-standing-removal"] as const)("upgrade revoke history=%s", async action => {
  const { a, b, identity } = makeSiblingDirs(suite.root);
  const service = new FakeAccountService();
  service.opensAll = true;
  const serverId = await registerSnapshotPc(service, { stateDir: a }, identity);
  const [member, listed] = await Promise.all([phone(), phone()]);
  service.registerDevice(ACCOUNT, member.spki, "Released relay phone");
  service.registerDevice(ACCOUNT, listed.spki, "Listed phone");
  const idForList = accountDeviceId(serverId, listed.spki);
  const { relayId, cookie } = await withApp(suite.release(a), async old => {
    const relayId = pairMember(old, "Released relay phone", member.spki, ACCOUNT);
    expect(old.context.services.devices.sessionRow(relayId)?.key).toBe(member.spki);
    const cookie = pairBrowser(old, "Released browser phone").token;
    expect(await credentialStatus(old.port, cookie)).toBe(200);
    return { relayId, cookie };
  });
  await suite.release(a, { siblingStateDir: b }).stop();

  const start = (stateDir: string, online: boolean) => startUpgraded(stateDir, {
    siblingStateDir: stateDir === a ? b : a,
    accountService: { url: "https://account.test", fetch: request => online ? service.fetch(request) : Promise.reject(new TypeError("offline")) },
  });
  const replacement = await withApp(start(a, true), async app => {
    const { devices, accountMailbox } = app.context.services;
    expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    await withWall(Date.now() + JOIN_HOLD_MS + 1, () => { expect(devices.sessionRow(idForList)?.key).toBe(listed.spki); });
    expect(devices.sessionRow(relayId)?.key).toBe(member.spki);
    expect(await credentialStatus(app.port, cookie)).toBe(200);
    const revoke = await matrixFetch(app.port, `/api/devices/${action === "all" ? "revoke-all" : relayId}`, { method: action === "all" ? "POST" : "DELETE" });
    expect(revoke.status).toBe(action === "all" ? 200 : 204);
    await revoke.arrayBuffer();
    expect(devices.sessionRow(relayId)).toBeNull();
    expect(await credentialStatus(app.port, cookie)).toBe(action === "all" ? 401 : 200);
    if (action === "all") { expect(devices.sessionRow(idForList)).toBeNull(); return undefined; }
    if (action === "re-pair-standing-removal") {
      const remove = { id: newRecordId(), issuedAt: new Date().toISOString() };
      const signed = await signAccountRecord({ v: 1, kind: "remove", account: ACCOUNT,
        key: member.spki, signer: member.spki, id: remove.id, issued_at: remove.issuedAt }, member.keys.privateKey);
      if (signed.kind !== "remove") throw new Error("Wrong signed record");
      expect(devices.removeAccountKey(member.spki, ACCOUNT, { ...remove, signed })).toBe(true);
    }
    const revokes = RemovalEvidence.open(a, null).standingRevokes(member.spki);
    expect(revokes).toHaveLength(1);
    const redeemed = devices.redeemCode(devices.startPairing().code, "code", member.spki);
    if (!("codeId" in redeemed)) throw new Error("Could not redeem owner-issued code");
    const replaced = devices.admitConfirmed({
      codeId: redeemed.codeId, key: member.spki, label: "Repaired phone", source: "screen", unrevokes: revokes.map(r => r.id),
    })?.id;
    expect(replaced !== undefined).toBe(action === "re-pair");
    expect(devices.isTombstoned(member.spki)).toBe(action === "re-pair-standing-removal");
    return replaced;
  });
  for (const stateDir of [b, a]) {
    for (const mode of ["upgraded", "released"] as const) {
      await withApp(
        mode === "upgraded" ? start(stateDir, false) : suite.release(stateDir, { siblingStateDir: stateDir === a ? b : a }),
        async next => {
          const { devices } = next.context.services;
          expect(devices.sessionRow(relayId)).toBeNull();
          expect(await credentialStatus(next.port, cookie)).toBe(action === "all" ? 401 : 200);
          expect(await credentialStatus(next.port, "never-paired")).toBe(401);
          if (action === "all") expect(devices.sessionRow(idForList)).toBeNull();
          if (replacement !== undefined) {
            // An explicit re-pair restores the credential, not the other folder's Step 2 admission order.
            if (mode === "upgraded" && stateDir === b) {
              expect(devices.has(replacement)).toBe(true);
              expect(devices.sessionRow(replacement)).toBeNull();
            } else expect(devices.sessionRow(replacement)?.key, `${stateDir} in ${mode}`).toBe(member.spki);
          } else expect(devices.isTombstoned(member.spki)).toBe(true);
        },
      );
    }
  }
  const registry: { gate_closed_at: string | null } = JSON.parse(readFileSync(join(a, "devices.json"), "utf8"));
  expect(registry.gate_closed_at).not.toBeNull();
}, 20_000);
