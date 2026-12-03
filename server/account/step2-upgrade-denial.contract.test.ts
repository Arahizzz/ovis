import { expect, spyOn, test } from "bun:test";
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { accountDeviceId, newRecordId, signSafetyRecord } from "../../shared/account-records.ts";
import { FakeAccountService } from "../../shared/account-service-fake.ts";
import { parseSnapshotPage } from "../../shared/account-snapshot.ts";
import { relayIdentityPath, rotateRelayIdentity } from "../relay/identity.ts";
import { readDeviceRegistry } from "../devices.ts";
import { TestClock } from "../relay/test-helpers.ts";
import { provingDevice } from "./key-proof.test-helpers.ts";
import { askRecovery } from "./recovery.ts";
import { JOIN_HOLD_MS } from "./join-hold.ts";
import { ACCOUNT, registerSnapshotPc } from "./listed-pc.test-helpers.ts";
import { phone } from "./pairing.test-helpers.ts";
import {
  type AppServer, credentialStatus, matrixFetch, pairBrowser, pairMember,
  postSafetyRecord, relayDeviceStatus, startUpgraded, useV057, withApp, withWall,
} from "./step2-upgrade-v057.test-helpers.ts";

const suite = useV057("upgrade-denial-");
const day = 86_400_000;

async function fixture(history: "original" | "rollback", signer: "legacy" | "listed" = "legacy", siblingPhones: Awaited<ReturnType<typeof phone>>[] = []) {
  const stateDir = suite.dir("pc-");
  const sibling = siblingPhones.length ? suite.dir("sibling-") : undefined;
  const service = new FakeAccountService();
  service.opensAll = true;
  const serverId = await registerSnapshotPc(service, { stateDir }, rotateRelayIdentity(stateDir));
  const [owner, victim] = await Promise.all([phone(), phone()]);
  const member = signer === "legacy" ? owner : await phone();
  service.registerDevice(ACCOUNT, owner.spki, "Older signer");
  service.registerDevice(ACCOUNT, victim.spki, "Legacy target");
  const now = Date.now();
  let online = false;
  let omitKey: string | undefined;
  let mailboxCopy: typeof record | undefined;
  let acknowledged = false;
  const start = (desktopOwner?: { input: ReadableStream<Uint8Array>; write(line: string): void }) => startUpgraded(stateDir, {
    ...(sibling ? { siblingStateDir: sibling } : {}),
    ...(desktopOwner ? { platform: "linux", desktopOwner } : {}),
    accountService: { url: "https://account.test", fetch: async request => {
      if (!online) return Promise.reject(new TypeError("fixture offline"));
      const pendingMail = mailboxCopy && new URL(request.url).pathname === "/v1/pc/mailbox" ? mailboxCopy : undefined;
      const ack: unknown = pendingMail ? (await request.clone().json()).ack : null;
      const response = await service.fetch(request);
      if (response.ok && pendingMail) {
        if (ack === 1) { mailboxCopy = undefined; acknowledged = true; }
        else return Response.json({ ...await response.json(), records: [{ seq: 1, record: pendingMail }], more: false });
      }
      if (omitKey && new URL(request.url).pathname === "/v1/pc/snapshot" && response.ok) {
        const page = parseSnapshotPage(await response.json());
        return Response.json({ ...page, devices: page.devices.filter(row => row.key !== omitKey) });
      }
      return response;
    } },
  });
  const cookie = await withApp(suite.release(stateDir), async initial => {
    pairMember(initial, "Local member", member.spki, ACCOUNT, now - 3_000);
    const tok = pairBrowser(initial, "Unrelated browser", now - 1_000).token;
    expect(await credentialStatus(initial.port, tok)).toBe(200);
    return tok;
  });
  if (history === "rollback") await start().stop();
  const targetId = await withApp(suite.release(stateDir), async old => {
    const id = pairMember(old, "Legacy target", victim.spki, ACCOUNT, now + 2 * day);
    expect(await relayDeviceStatus(stateDir, old, serverId, { id, keys: victim.keys, publicKey: victim.spki }, suite.release.RelaySession)).toBe(200);
    expect(await credentialStatus(old.port, cookie)).toBe(200);
    return id;
  });
  const importedIds: string[] = [];
  if (sibling) {
    mkdirSync(join(sibling, "relay"), { recursive: true });
    copyFileSync(relayIdentityPath(stateDir), relayIdentityPath(sibling));
    await withApp(suite.release(sibling), other => {
      const store = other.context.services.devices;
      for (const key of siblingPhones) {
        const row = store.pairRelay(store.startPairing().code, "Sibling phone", key.spki);
        if (!row) throw new Error("Release sibling failed to pair");
        importedIds.push(row.device.id);
      }
    });
    await withApp(suite.release(stateDir, { siblingStateDir: sibling }), () => {
      const registry = readDeviceRegistry(join(stateDir, "devices.json"));
      if (registry.kind !== "ok") throw new Error("No release-merged registry");
      expect(importedIds.map(id => registry.devices.find(row => row.id === id)?.imported)).toEqual(siblingPhones.map(() => true));
    });
  }
  const record = await signSafetyRecord({ v: 1, kind: "block", account: ACCOUNT, signer: owner.spki, signer_no: 1,
    target: victim.spki, target_no: 2, nonce: newRecordId(), signed_at: new Date(now).toISOString() }, owner.keys.privateKey);
  return { stateDir, service, serverId, owner, victim, targetId, importedIds, cookie, record, start,
    deliverDuplicate: () => { mailboxCopy = record; }, acknowledged: () => acknowledged,
    omit: (key: string) => { omitKey = key; },
    connect: () => { online = true; }, disconnect: () => { online = false; } };
}

test.skipIf(!suite.available).each([
  ["original", "none"], ["rollback", "none"], ["original", "present"], ["rollback", "present"],
] as const)(
  "service-produced target-only block: history=%s independent-freeze=%s", async (history, freeze) => {
    const independent = freeze === "present";
    const pc = await fixture(history);
    await withApp(pc.start(), async app => {
      expect(await credentialStatus(app.port, pc.cookie)).toBe(200);
      if (independent) {
        const other = await phone();
        const no = pc.service.registerDevice(ACCOUNT, other.spki, "Independent blocked key");
        const record = await signSafetyRecord({ v: 1, kind: "block", account: ACCOUNT, signer: pc.owner.spki, signer_no: 1,
          target: other.spki, target_no: no, nonce: newRecordId(), signed_at: new Date().toISOString() }, pc.owner.keys.privateKey);
        expect((await postSafetyRecord(pc.service, ACCOUNT, record)).status).toBe(200);
      }
      expect((await postSafetyRecord(pc.service, ACCOUNT, pc.record)).status).toBe(200);
      pc.connect();
      expect(await app.context.services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
      expect({
        targetDenied: app.context.services.devices.isTombstoned(pc.victim.spki),
        survivor: await credentialStatus(app.port, pc.cookie),
      }).toEqual({ targetDenied: true, survivor: independent ? 401 : 200 });
      expect(app.context.services.devices.sessionRow(pc.targetId)).toBeNull();
    });
    pc.disconnect();
    await withApp(pc.start(), async restarted => {
      expect(await credentialStatus(restarted.port, pc.cookie)).toBe(independent ? 401 : 200);
      expect(restarted.context.services.devices.isTombstoned(pc.victim.spki)).toBe(true);
      expect(restarted.context.services.devices.sessionRow(pc.targetId)).toBeNull();
    });
  }, 15_000,
);

async function rebind(pc: Awaited<ReturnType<typeof fixture>>, app: AppServer, omitted: string) {
  expect(app.context.services.devices.clearAccountBinding("unlisted", "account")).toBe(true);
  pc.omit(omitted);
  expect((await matrixFetch(app.port, "/api/account/relay-account", { body: { account: ACCOUNT } })).status).toBe(204);
  expect((await pc.service.fetch(new Request(`https://account.test/v1/pcs/${pc.serverId}/admit`, {
    method: "POST", headers: { authorization: `Bearer ${pc.service.issueToken(ACCOUNT, { twoStep: true })}` }, body: "{}",
  }))).status).toBe(200);
  expect((await matrixFetch(app.port, "/api/account/one-press", { body: { account: ACCOUNT } })).status).toBe(200);
}

test.skipIf(!suite.available).each([
  ["session", "mailbox-copy"], ["session", "single"], ["handed", "single"], ["pc", "single"],
] as const)("a reconciled denial takes its exact target regardless of first delivery: %s / %s", async (first, delivery) => {
  const pc = await fixture("original");
  pc.omit(pc.victim.spki);
  await withApp(pc.start(), async app => {
    pc.connect();
    const { devices, accountMailbox, safetyLog } = app.context.services;
    expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    expect(await devices.applyBlock(pc.record, first)).toMatchObject({ outcome: "refused", reason: "unknown_target" });
    if (delivery === "mailbox-copy") {
      pc.deliverDuplicate();
      await accountMailbox.pull();
      expect(pc.acknowledged()).toBe(true);
    }
    expect(safetyLog?.waitingBlocks().map(entry => entry.record.id)).toEqual([pc.record.id]);
    pc.omit("");
    expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    const target = await relayDeviceStatus(pc.stateDir, app, pc.serverId, { id: pc.targetId, keys: pc.victim.keys, publicKey: pc.victim.spki });
    expect({ pending: safetyLog?.waitingBlocks().map(entry => entry.record.id), receipt: safetyLog?.receipt(pc.record.id)?.outcome,
      target, unrelated: await credentialStatus(app.port, pc.cookie) }).toEqual({ pending: [], receipt: "applied", target: 401, unrelated: 200 });
  });
}, 15_000);

test.skipIf(!suite.available)("a companion freeze still covers a newer account row before and after clock correction", async () => {
  const pc = await fixture("original");
  const newer = await phone();
  expect(pc.service.registerDevice(ACCOUNT, newer.spki, "Newer account phone")).toBeGreaterThan(pc.record.target_no);
  const now = Date.now();
  const wall = spyOn(Date, "now").mockReturnValue(now);
  try {
    await withApp(pc.start(), async app => {
      pc.connect();
      const { accountMailbox, devices, safetyLog } = app.context.services;
      expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
      wall.mockReturnValue(now + JOIN_HOLD_MS + 1);
      const id = accountDeviceId(pc.serverId, newer.spki);
      expect(devices.sessionRow(id)?.key).toBe(newer.spki);
      expect(safetyLog?.append({ got: "snapshot", record: pc.record, asof: {
        signer_no: pc.record.signer_no, target_no: pc.record.target_no, after: null, joined: null, signer_removed: false, target_only: true,
      } }).outcome).toBe("applied");
      expect(safetyLog?.append({ got: "snapshot", record: {
        v: 1, kind: "freeze", account: ACCOUNT, id: `f:${pc.record.id}`, target: pc.record.target,
        after: pc.record.target_no, signer: "service", signed_at: pc.record.signed_at, signature: "",
      } }).outcome).toBe("applied");
      const results = [];
      for (const at of [now + 3 * day, now + JOIN_HOLD_MS + 1]) {
        wall.mockReturnValue(at);
        results.push({ cookie: await credentialStatus(app.port, pc.cookie), numbered: devices.admitsFromList(newer.spki, ACCOUNT),
          listed: devices.sessionRow(id) !== null });
      }
      expect(results).toEqual(Array(2).fill({ cookie: 200, numbered: false, listed: false }));
    });
  } finally { wall.mockRestore(); }
}, 15_000);

test.skipIf(!suite.available || process.platform !== "linux")("a service companion freeze preserves the owner's exact key decisions", async () => {
  const [approvedCopy, otherCopy] = await Promise.all([phone(), phone()]);
  const pc = await fixture("original", "legacy", [approvedCopy, otherCopy]);
  const [approvedId, otherId] = pc.importedIds;
  if (!approvedId || !otherId) throw new Error("Missing release import");
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  const writer = stream.writable.getWriter();
  const closes: (() => void)[] = [];
  try {
    await withApp(pc.start({ input: stream.readable, write() {} }), async app => {
      const local = { stateDir: pc.stateDir, app, closes, close() {} };
      const { accountMailbox, devices, localConfirms, safetyLog } = app.context.services;
      const [relay, screen, newScreen, recovered, priorRecovery] = await Promise.all([phone(), phone(), phone(), phone(), phone()]);
      const confirm = async (key: typeof screen, via: "screen" | "recover") => {
        const pending = await provingDevice(local, devices.startPairing().code, { serverId: pc.serverId }, key);
        await pending.pending;
        const request = localConfirms?.pending().find(entry => entry.action.kind === "approve_key" && entry.action.fingerprint === pending.fingerprint);
        if (!request || request.action.kind !== "approve_key") throw new Error("No matching PC screen confirmation");
        if (via === "recover") {
          expect(await askRecovery(pc.stateDir, { act: "admit", pending: request.action.pending, fingerprint: pending.fingerprint })).toHaveProperty("admitted");
        } else {
          const answer = localConfirms?.answer(request.id);
          await writer.write(new TextEncoder().encode(`${JSON.stringify({ approve: request.id })}\n`));
          expect(await answer).toBe("approved");
        }
        const row = devices.list(null).find(entry => devices.relayKeyOf(entry.id) === key.spki);
        if (!row) throw new Error("Owner decision did not write a device row");
        expect(devices.originOf(row.id)?.from).toBe(via === "screen" ? "pc" : "recover");
        return row.id;
      };
      const signedStatus = (key: typeof screen, id: string) =>
        relayDeviceStatus(pc.stateDir, app, pc.serverId, { id, keys: key.keys, publicKey: key.spki });
      const relayRow = devices.pairRelay(devices.startPairing().code, "Ordinary phone", relay.spki);
      if (!relayRow) throw new Error("Ordinary pairing failed");
      const screenId = await confirm(screen, "screen");
      const priorId = await confirm(priorRecovery, "recover");
      for (const key of [relay, screen, newScreen, recovered, priorRecovery, approvedCopy, otherCopy]) expect(pc.service.registerDevice(ACCOUNT, key.spki, "Numbered phone")).toBeGreaterThan(pc.record.target_no);
      pc.connect();
      expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
      for (const [key, id] of [[relay, relayRow.device.id], [screen, screenId], [priorRecovery, priorId], [approvedCopy, approvedId], [otherCopy, otherId]] as const) {
        expect(await signedStatus(key, id)).toBe(200);
      }
      expect((await postSafetyRecord(pc.service, ACCOUNT, pc.record)).status).toBe(200);
      expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
      expect(safetyLog?.inForce.freezes.find(entry => entry.record.id === `f:${pc.record.id}`)?.targetOnlyCompanion).toBe(true);
      expect(await signedStatus(approvedCopy, approvedId)).toBe(401);
      expect(await signedStatus(otherCopy, otherId)).toBe(401);
      expect(await confirm(approvedCopy, "screen")).toBe(approvedId);
      const newId = await confirm(newScreen, "screen");
      const recoverId = await confirm(recovered, "recover");
      expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
      expect({ existingScreen: await signedStatus(screen, screenId), newScreen: await signedStatus(newScreen, newId),
        recovered: await signedStatus(recovered, recoverId), relay: await signedStatus(relay, relayRow.device.id),
        priorRecovery: await signedStatus(priorRecovery, priorId), cookie: await credentialStatus(app.port, pc.cookie),
        approvedCopy: await signedStatus(approvedCopy, approvedId), otherCopy: await signedStatus(otherCopy, otherId) })
        .toEqual({ existingScreen: 200, newScreen: 200, recovered: 200, relay: 401, priorRecovery: 401, cookie: 200, approvedCopy: 200, otherCopy: 401 });
    });
  } finally {
    for (const close of closes) close();
    writer.releaseLock();
  }
  pc.disconnect();
  await withApp(pc.start(), async restarted => {
    for (const [key, id, status] of [[approvedCopy, approvedId, 200], [otherCopy, otherId, 401]] as const) {
      expect(await relayDeviceStatus(pc.stateDir, restarted, pc.serverId, { id, keys: key.keys, publicKey: key.spki })).toBe(status);
    }
  });
}, 20_000);

test.skipIf(!suite.available).each(["signer", "target"] as const)(
  "a previous binding's %s pin cannot authorize a target-only block", async missing => {
    const pc = await fixture("original");
    await withApp(pc.start(), async app => {
      pc.connect();
      const { devices, accountMailbox } = app.context.services;
      expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
      await rebind(pc, app, missing === "signer" ? pc.owner.spki : pc.victim.spki);
      // A new binding needs a fresh member link. Only the order pin is intentionally missing here.
      const signer = devices.list(null).find(row => devices.relayKeyOf(row.id) === pc.owner.spki);
      if (!signer) throw new Error("Missing original signer credential");
      expect(devices.linkAccountKey(signer.id, pc.owner.spki, pc.owner.spki, ACCOUNT)).not.toBeNull();
      expect(await devices.applyBlock(pc.record, "mailbox")).toMatchObject({ outcome: "refused", reason: "unknown_target" });
      expect(devices.isTombstoned(pc.victim.spki)).toBe(false);
      expect(app.context.services.safetyLog?.waitingBlocks().map(entry => entry.record.id)).toContain(pc.record.id);
    });
  }, 15_000,
);

test.skipIf(!suite.available).each(["proof-present", "proof-later"] as const)(
  "rollback target gets an exact-key denial without acquiring authority: %s", async proof => {
    const pc = await fixture("rollback");
    await withApp(pc.start(), async app => {
      const { devices, accountMailbox, safetyLog } = app.context.services;
      expect(devices.sessionRow(pc.targetId)?.key).toBe(pc.victim.spki);
      expect(devices.isAccountApproverSession(pc.targetId, pc.victim.spki)).toBe(false);
      if (proof === "proof-present") {
        pc.connect();
        expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
      }
      const receipt = await devices.applyBlock(pc.record, "mailbox");
      if (proof === "proof-later") {
        expect(receipt).toMatchObject({ outcome: "refused", reason: "unknown_target" });
        expect(safetyLog?.waitingBlocks().map(entry => entry.record.id)).toContain(pc.record.id);
        const shown = await fetch(`http://127.0.0.1:${app.port}/api/devices`, { headers: { authorization: "Bearer matrix-owner" } });
        const { devices: rows } = await shown.json() as { devices: { id: string; not_me_waiting?: true }[] };
        expect(rows.filter(row => row.not_me_waiting).map(row => row.id)).toEqual([pc.targetId]);
        pc.connect();
        expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
      }
      expect(safetyLog?.receipt(pc.record.id)?.outcome).toBe("applied");
      expect(devices.isTombstoned(pc.victim.spki)).toBe(true);
      expect(devices.sessionRow(pc.targetId)).toBeNull();
      expect(await credentialStatus(app.port, pc.cookie)).toBe(200);
    });
  }, 15_000,
);

test.skipIf(!suite.available).each(["hold", "expired", "service-off", "live"] as const)(
  "target-only denial checks the list signer's owning store: %s", async standing => {
    const pc = await fixture("original", "listed");
    const clock = new TestClock();
    const epoch = Date.now();
    await withWall(() => epoch + clock.now(), () => withApp(pc.start(), async app => {
      const { devices, accountMailbox } = app.context.services;
      devices.useClock(clock);
      pc.connect();
      expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
      if (standing !== "hold") clock.advance(JOIN_HOLD_MS + 1);
      if (standing === "expired") {
        clock.advance(61 * day);
        expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
      }
      if (standing === "service-off") {
        pc.service.opensAll = false;
        pc.service.reportsStep2Off = true;
        await accountMailbox.readSnapshot();
      }
      // Do not call sessionRow on the signer first: access must inspect expiry itself.
      expect((await devices.applyBlock(pc.record, "mailbox")).outcome).toBe(standing === "live" ? "applied" : "refused");
      expect(devices.isTombstoned(pc.victim.spki)).toBe(standing === "live");
      expect(devices.sessionRow(accountDeviceId(pc.serverId, pc.owner.spki))?.key ?? null).toBe(standing === "live" ? pc.owner.spki : null);
      expect(await credentialStatus(app.port, pc.cookie)).toBe(200);
    }));
  }, 15_000,
);

test.skipIf(!suite.available).each(["hold", "expired", "frozen", "live"] as const)(
  "an owner sees a pending Not me only from a live member: %s", async standing => {
    const pc = await fixture("original", "listed");
    pc.omit(pc.victim.spki);
    const now = Date.now();
    const wall = spyOn(Date, "now").mockReturnValue(now);
    try {
      await withApp(pc.start(), async app => {
        pc.connect();
        const { devices, accountMailbox } = app.context.services;
        expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
        if (standing !== "hold") wall.mockReturnValue(now + JOIN_HOLD_MS + 1);
        if (standing === "expired") {
          wall.mockReturnValue(now + 61 * day);
          expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
        }
        if (standing === "frozen") {
          expect(app.context.services.safetyLog?.append({ got: "snapshot", record: {
            v: 1, kind: "freeze", id: `f:${"c".repeat(64)}`, account: ACCOUNT, target: pc.owner.spki,
            after: 1, signer: "service", signed_at: new Date(now).toISOString(), signature: "",
          } }).outcome).toBe("applied");
        }
        expect((await devices.applyBlock(pc.record, "mailbox")).outcome).toBe("refused");
        expect([...devices.pendingNotMeRows()]).toEqual(standing === "live" ? [pc.targetId] : []);
      });
    } finally { wall.mockRestore(); }
  }, 15_000,
);
