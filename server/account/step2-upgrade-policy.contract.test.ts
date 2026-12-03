import { expect, test } from "bun:test";
import { accountDeviceId, newRecordId, signSafetyRecord } from "../../shared/account-records.ts";
import { FakeAccountService } from "../../shared/account-service-fake.ts";
import { rotateRelayIdentity } from "../relay/identity.ts";
import { JOIN_HOLD_MS } from "./join-hold.ts";
import { ACCOUNT, registerSnapshotPc } from "./listed-pc.test-helpers.ts";
import { phone } from "./pairing.test-helpers.ts";
import {
  type AppServer, credentialStatus, matrixFetch, pairBrowser, pairMember,
  postSafetyRecord, relayDeviceStatus, startUpgraded, useV057, withApp, withWall,
} from "./step2-upgrade-v057.test-helpers.ts";

const suite = useV057("upgrade-policy-");

test.skipIf(!suite.available).each(["lock", "local-block", "snapshot-block", "standalone-freeze", "held-key"] as const)(
  "release standing policy survives upgrade, ending, and offline restart: %s", async policy => {
    const stateDir = suite.dir("pc-");
    const service = new FakeAccountService();
    service.opensAll = true;
    const serverId = await registerSnapshotPc(service, { stateDir }, rotateRelayIdentity(stateDir));
    const [owner, target, listed] = await Promise.all([phone(), phone(), phone()]);
    for (const [key, label] of [[owner.spki, "Owner"], [target.spki, "Target"], [listed.spki, "Listed phone"]] as const) {
      service.registerDevice(ACCOUNT, key, label);
    }
    const epoch = Date.now();
    let time = epoch;
    let online = true;
    const accountService = { url: "https://account.test", fetch: (request: Request) =>
      online ? service.fetch(request) : Promise.reject(new TypeError("fixture offline")) };
    const screen = () => {
      const stream = new TransformStream<Uint8Array, Uint8Array>();
      return { desktopOwner: { input: stream.readable, write: () => {} }, writer: stream.writable.getWriter() };
    };
    const confirm = async (app: AppServer, writer: WritableStreamDefaultWriter<Uint8Array>, response: Response) => {
      expect(response.status).toBe(202);
      const body: unknown = await response.json();
      if (typeof body !== "object" || body === null || !("confirm" in body) || typeof body.confirm !== "string") throw new Error("Missing screen confirmation");
      const answer = app.context.services.localConfirms?.answer(body.confirm);
      await writer.write(new TextEncoder().encode(`${JSON.stringify({ approve: body.confirm })}\n`));
      expect(await answer).toBe("approved");
    };
    await withWall(() => time, async () => {
      const { cookie, olderCookie, targetId } = await withApp(suite.release(stateDir), async old => {
        pairMember(old, "Owner", owner.spki, ACCOUNT, epoch - 3_000);
        const olderCookie = pairBrowser(old, "Older browser", epoch - 4_000).token;
        const targetId = pairMember(old, "Target", target.spki, ACCOUNT, epoch - 2_000);
        const cookie = pairBrowser(old, "Newer browser", epoch - 1_000).token;
        expect(await credentialStatus(old.port, cookie)).toBe(200);
        expect(await credentialStatus(old.port, olderCookie)).toBe(200);
        return { cookie, olderCookie, targetId };
      });
      const statuses = (port: number) => Promise.all([credentialStatus(port, cookie), credentialStatus(port, olderCookie)]);
      const block = await signSafetyRecord({ v: 1, kind: "block", account: ACCOUNT, signer: owner.spki, signer_no: 1,
        target: target.spki, target_no: 2, nonce: newRecordId(), signed_at: new Date(epoch).toISOString() }, owner.keys.privateKey);
      const listedId = accountDeviceId(serverId, listed.spki);
      const initialScreen = screen();
      let baseline: [number, number] = [0, 0];
      let lock: string | undefined;
      try {
        await withApp(suite.release(stateDir, { accountOpensAll: true, accountService, desktopOwner: initialScreen.desktopOwner }), async released => {
          expect(await released.context.services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
          switch (policy) {
            case "lock":
              await confirm(released, initialScreen.writer, await matrixFetch(released.port, "/api/account/lock", { body: {} }));
              lock = released.context.services.safetyLog?.state().locks[0]?.record.id;
              expect(lock).toBeDefined();
              break;
            case "local-block":
              expect((await matrixFetch(released.port, "/api/account/records", { body: { records: [block] } })).status).toBe(200);
              expect(released.context.services.devices.isTombstoned(target.spki)).toBe(true);
              break;
            case "snapshot-block":
              expect((await postSafetyRecord(service, ACCOUNT, block)).status).toBe(200);
              expect(await released.context.services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
              break;
            case "standalone-freeze": {
              const log = released.context.services.safetyLog;
              expect(log?.append({ got: "snapshot", record: { v: 1, kind: "freeze", account: ACCOUNT,
                id: `f:${block.id}`, target: target.spki, after: 2, signer: "service",
                signed_at: block.signed_at, signature: "" } }).outcome).toBe("applied");
              expect(log?.state().blocks).toHaveLength(0);
              expect(log?.state().freezes.map(entry => entry.record.id)).toEqual([`f:${block.id}`]);
              expect(await released.context.services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
              break;
            }
            case "held-key":
              expect(released.context.services.devices.sessionRow(listedId)).toBeNull();
              break;
          }
          baseline = await statuses(released.port);
          expect(baseline[0]).toBe(policy === "held-key" ? 200 : 401);
          if (policy === "lock" || policy === "snapshot-block" || policy === "standalone-freeze") expect(baseline[1]).toBe(401);
        });
      } finally { initialScreen.writer.releaseLock(); }

      // Unlike v0.5.7, the upgrade can place this older cookie by its own, non-quarantined pairing time.
      const expected: [number, number] = policy === "snapshot-block" ? [401, 200] : baseline;
      const nextScreen = screen();
      online = false;
      try {
        await withApp(startUpgraded(stateDir, { accountService, desktopOwner: nextScreen.desktopOwner }), async upgraded => {
          expect(await statuses(upgraded.port)).toEqual(expected);
          if (policy === "held-key") expect(upgraded.context.services.devices.sessionRow(listedId)).toBeNull();
          else if (policy === "lock") await confirm(upgraded, nextScreen.writer, await matrixFetch(upgraded.port, "/api/account/unlock", { body: { lock } }));
          else if (policy !== "standalone-freeze") {
            const lift = await signSafetyRecord({ v: 1, kind: "lift", account: ACCOUNT, signer: owner.spki, signer_no: 1,
              target: block.id, signed_at: new Date(epoch).toISOString() }, owner.keys.privateKey);
            for (const record of [block, lift]) expect((await postSafetyRecord(service, ACCOUNT, record)).status).toBe(200);
          }
        });
      } finally { nextScreen.writer.releaseLock(); }

      await withApp(startUpgraded(stateDir, { accountService }), async restarted => {
        expect(await statuses(restarted.port)).toEqual(expected);
        online = true;
        expect(await restarted.context.services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
        // The legacy member cannot order itself before a legacy-cut row, so its lift leaves that deny standing.
        expect(await statuses(restarted.port)).toEqual(expected);
        if (policy !== "held-key" && policy !== "standalone-freeze" && targetId) expect(restarted.context.services.devices.sessionRow(targetId)).toBeNull();
        if (policy === "standalone-freeze") {
          expect(restarted.context.services.safetyLog?.state().freezes.map(entry => entry.record.id)).toEqual([`f:${block.id}`]);
          expect(restarted.context.services.safetyLog?.state().blocks).toHaveLength(0);
        }
        if (policy === "held-key") {
          expect(restarted.context.services.devices.sessionRow(listedId)).toBeNull();
          time += JOIN_HOLD_MS + 1;
          expect(await relayDeviceStatus(stateDir, restarted, serverId, { id: listedId, publicKey: listed.spki, keys: listed.keys })).toBe(200);
        }
      });
    });
  }, 20_000,
);
