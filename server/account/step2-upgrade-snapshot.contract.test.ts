import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { accountDeviceId, newRecordId, signSafetyRecord } from "../../shared/account-records.ts";
import { FakeAccountService } from "../../shared/account-service-fake.ts";
import { parseAccountDevicesFile } from "../../shared/account-snapshot.ts";
import { rotateRelayIdentity } from "../relay/identity.ts";
import { bounded, deferred } from "../relay/test-helpers.ts";
import { ACCOUNT_DEVICES_FILE } from "./account-devices.ts";
import { JOIN_HOLD_MS } from "./join-hold.ts";
import { ACCOUNT, registerSnapshotPc } from "./listed-pc.test-helpers.ts";
import { phone } from "./pairing.test-helpers.ts";
import {
  credentialStatus, matrixFetch, pairBrowser, pairMember, startUpgraded, useV057, withApp, withWall,
} from "./step2-upgrade-v057.test-helpers.ts";

const suite = useV057("ovis-upgrade-snapshot-");

test.skipIf(!suite.available).each(["first-page-denial", "owner-revoke-during-read"] as const)("upgraded snapshot interruption=%s", async interruption => {
  const stateDir = suite.dir("pc-");
  const service = new FakeAccountService();
  service.opensAll = true;
  const serverId = await registerSnapshotPc(service, { stateDir }, rotateRelayIdentity(stateDir));
  const [owner, victim, candidate] = await Promise.all([phone(), phone(), phone()]);
  for (const [key, label] of [[owner.spki, "Owner"], [victim.spki, "Victim"]] as const) service.registerDevice(ACCOUNT, key, label);
  const { survivor, victimId } = await withApp(suite.release(stateDir), async old => {
    const now = Date.now();
    const ownerId = pairMember(old, "Owner", owner.spki, ACCOUNT, now - 2_000);
    const victimId = pairMember(old, "Victim", victim.spki, ACCOUNT, now - 1_000);
    expect(old.context.services.devices.sessionRow(ownerId)?.key).toBe(owner.spki);
    expect(old.context.services.devices.sessionRow(victimId)?.key).toBe(victim.spki);
    const survivor = pairBrowser(old, "Unrelated browser phone", now - 3_000).token;
    expect(await credentialStatus(old.port, survivor)).toBe(200);
    return { survivor, victimId };
  });

  const pageReady = deferred<void>();
  const resume = deferred<void>();
  let serving = false;
  let interrupt = false;
  let pageOneBlock: Awaited<ReturnType<typeof signSafetyRecord>> | null = null;
  const candidateId = accountDeviceId(serverId, candidate.spki);
  const path = join(stateDir, ACCOUNT_DEVICES_FILE);
  const candidateOnDisk = () => existsSync(path) && parseAccountDevicesFile(JSON.parse(readFileSync(path, "utf8")))
    .devices.some(row => row.id === candidateId);
  const start = () => startUpgraded(stateDir, {
    accountService: { url: "https://account.test", fetch: async request => {
      if (!serving) throw new TypeError("PC offline");
      if (new URL(request.url).pathname !== "/v1/pc/snapshot" || !interrupt) return service.fetch(request);
      const body = await request.clone().json() as { page?: number };
      if ((body.page ?? 0) > 0) return new Response(null, { status: 503 });
      const page = await service.fetch(request);
      if (!page.ok) return page;
      pageReady.resolve();
      if (interruption === "owner-revoke-during-read") {
        await resume.promise;
        return page;
      }
      return Response.json({ ...await page.json(), last: false, blocks: pageOneBlock ? [pageOneBlock] : [] });
    } },
  });
  try {
    await withApp(start(), async app => {
      const { devices, accountMailbox } = app.context.services;
      expect(devices.sessionRow(victimId)?.key).toBe(victim.spki);
      await accountMailbox.pull();
      serving = true;
      expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
      expect(candidateOnDisk()).toBe(false);
      service.registerDevice(ACCOUNT, candidate.spki, "Eligible newcomer");
      interrupt = true;
      if (interruption === "first-page-denial") {
        pageOneBlock = await signSafetyRecord({ v: 1, kind: "block", account: ACCOUNT, target: victim.spki,
          target_no: 2, signer: owner.spki, signer_no: 1, signed_at: new Date().toISOString(), nonce: newRecordId() }, owner.keys.privateKey);
        service.removeDevice(ACCOUNT, victim.spki);
      }
      const read = accountMailbox.readSnapshot();
      await bounded(pageReady.promise);
      if (interruption === "owner-revoke-during-read") {
        expect((await matrixFetch(app.port, `/api/devices/${victimId}`, { method: "DELETE" })).status).toBe(204);
        resume.resolve();
      }
      expect(await read).toMatchObject({ committed: false });
      expect(devices.sessionRow(victimId)).toBeNull();
      expect(devices.isTombstoned(victim.spki)).toBe(true);
      expect(devices.sessionRow(candidateId)).toBeNull();
      expect(candidateOnDisk()).toBe(false);
      expect(await credentialStatus(app.port, survivor)).toBe(200);
    });
  } finally { resume.resolve(); }

  interrupt = false;
  serving = false;
  await withApp(start(), async restored => {
    const { devices, accountMailbox } = restored.context.services;
    expect(devices.sessionRow(victimId)).toBeNull();
    expect(candidateOnDisk()).toBe(false);
    serving = true;
    expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    // A page-one ordered block can intentionally put later account numbers behind a freeze.
    expect(candidateOnDisk()).toBe(interruption !== "first-page-denial");
    await withWall(Date.now() + JOIN_HOLD_MS + 1, () => {
      expect(devices.sessionRow(candidateId)?.key ?? null).toBe(interruption === "first-page-denial" ? null : candidate.spki);
    });
    expect(devices.sessionRow(victimId)).toBeNull();
    expect(await credentialStatus(restored.port, survivor)).toBe(200);
  });
}, 20_000);
