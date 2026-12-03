import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { accountDeviceId, newRecordId, signAccountRecord, signSafetyRecord } from "../../shared/account-records.ts";
import { parseAccountDevicesFile } from "../../shared/account-snapshot.ts";
import { FakeAccountService } from "../../shared/account-service-fake.ts";
import { openRelayChannel } from "../../shared/relay-channel.ts";
import type { RelayDevice } from "../../shared/relay-device.ts";
import { ACCOUNT_OPENS_ALL_FEATURE } from "../../shared/relay-mux.ts";
import { withEnv } from "../../shared/fs-test-helpers.ts";
import { handleRequest } from "../dispatch.ts";
import { readDeviceRegistry } from "../devices.ts";
import { DirectCarrier } from "../relay/direct.ts";
import { rotateRelayIdentity, savedServerId } from "../relay/identity.ts";
import { bounded, deferred, relayConnection, TestClock } from "../relay/test-helpers.ts";
import { ACCOUNT_DEVICES_FILE, STALE_READ_MS } from "./account-devices.ts";
import { JOIN_HOLD_MS } from "./join-hold.ts";
import { ACCOUNT, registerSnapshotPc } from "./listed-pc.test-helpers.ts";
import { ask, phone } from "./pairing.test-helpers.ts";
import { PcAccountState } from "./pc-binding.ts";
import {
  type AppServer, credentialStatus, makeSiblingDirs, matrixFetch, pairBrowser, pairMember,
  relayDeviceStatus, startUpgraded, useV057, withApp, withWall,
} from "./step2-upgrade-v057.test-helpers.ts";

const boots = ["online", "offline-first", "offline-second"] as const;
const folders = ["one", "two"] as const;
const clocks = ["normal", "ahead", "revoked-ahead-corrected", "corrected-between-upgrade-boots"] as const;
const histories = ["none", "saved-step2-off", "rollback-pair"] as const;
const denialRoutes = ["local-revoke", "token-revoke", "tailscale-revoke", "mailbox-not-me"] as const;
const denialCells = clocks.flatMap(clock => denialRoutes.map(route => [clock, route, "proof-present"] as const));
const proofCells = ["proof-later", "target-not-listed", "signer-not-older"] as const;
const clockOrderCells = ["behind", "equal", "plus-24h", "plus-24h-1ms", "ahead-signer", "ahead-unrelated"] as const;
const cells = boots.flatMap(boot => folders.flatMap(folder => clocks.flatMap(clock => histories.map(history =>
  [boot, folder, clock, history] as const))));
const day = 86_400_000;
const suite = useV057("ovis-upgrade-matrix-");
const localPhone = (...args: Parameters<typeof pairBrowser>) => pairBrowser(...args).token;

test.skipIf(!suite.available).each(["token", "tailscale", "device"] as const)("an unbound upgraded PC lets its %s owner reset its relay identity", async via => {
  const stateDir = suite.dir("unbound-reset-");
  const token = await withApp(suite.release(stateDir), async released => {
    const tok = localPhone(released, "Owner browser", Date.now());
    expect(await credentialStatus(released.port, tok)).toBe(200);
    return tok;
  });
  const old = rotateRelayIdentity(stateDir);
  await withApp(startUpgraded(stateDir, {
    token: via === "token" ? "matrix-owner" : "", tailscaleOwner: "owner@example.com", accountOpensAll: undefined,
  }), async app => {
    const base = `http://127.0.0.1:${app.port}`;
    const headers = new Headers({ origin: base, "x-herdr-update": "1" });
    if (via === "token") headers.set("authorization", "Bearer matrix-owner");
    else {
      headers.set("x-forwarded-for", "100.64.0.9");
      headers.set(via === "device" ? "authorization" : "tailscale-user-login", via === "device" ? `Device ${token}` : "owner@example.com");
    }
    expect(await (await fetch(`${base}/api/health?scope=bridge`, { headers })).json()).toMatchObject({ auth: { via, role: "drive" } });
    expect((await fetch(`${base}/api/relay/reset-identity`, { method: "POST", headers })).status).toBe(200);
    expect(savedServerId(stateDir)).not.toBe(old.server_id);
  });
});

test.skipIf(!suite.available)("an unbound upgraded PC keeps its paired driving phone's revoke authority", async () => {
  const stateDir = suite.dir("unbound-revoke-");
  const now = Date.now();
  const { older, owner } = await withApp(suite.release(stateDir), async released => {
    const older = pairBrowser(released, "Older phone", now - 1000);
    expect(await credentialStatus(released.port, older.token)).toBe(200);
    const owner = pairBrowser(released, "Driving phone", now);
    expect(await credentialStatus(released.port, owner.token)).toBe(200);
    return { older, owner };
  });
  await withApp(startUpgraded(stateDir, { accountOpensAll: undefined }), async app => {
    const base = `http://127.0.0.1:${app.port}`;
    const headers = { authorization: `Device ${owner.token}`, origin: base, "x-forwarded-for": "100.64.0.9", "x-herdr-machine": "1" };
    const list = await fetch(`${base}/api/devices`, { headers });
    expect(list.status).toBe(200);
    const body = await list.json() as { devices: { id: string; remote_revoke?: string }[]; revoke_all?: string };
    expect(body.revoke_all).toBeUndefined();
    expect(body.devices.find(row => row.id === older.device.id)).not.toHaveProperty("remote_revoke");
    expect((await fetch(`${base}/api/devices/${older.device.id}`, { method: "DELETE", headers })).status).toBe(204);
    expect(await credentialStatus(app.port, older.token)).toBe(401);
    expect((await fetch(`${base}/api/devices/revoke-all`, { method: "POST", headers })).status).toBe(200);
    expect(await credentialStatus(app.port, owner.token)).toBe(401);
  });
});

test.skipIf(!suite.available).each(cells)("boot=%s folders=%s clock=%s history=%s", async (boot, folder, clock, history) => {
  const stateDir = suite.dir("cell-");
  const active = join(stateDir, "active");
  const other = join(stateDir, "sibling");
  mkdirSync(active);
  if (folder === "two") mkdirSync(other);
  const service = new FakeAccountService();
  const serverId = await registerSnapshotPc(service, { stateDir: active }, rotateRelayIdentity(active));
  const [trusted, revoked, newcomer] = await Promise.all([phone(), phone(), phone()]);
  service.registerDevice(ACCOUNT, trusted.spki, "Existing relay phone");
  const now = Date.now();
  const ahead = now + 2 * day;
  const cookies: Record<string, string> = {};
  let relayId!: string;
  let revokedId: string | undefined;
  await withApp(suite.release(active), async old => {
    const { devices } = old.context.services;
    relayId = pairMember(old, "Existing relay phone", trusted.spki, ACCOUNT, now);
    expect(devices.sessionRow(relayId)?.key).toBe(trusted.spki);
    cookies.original = localPhone(old, "Existing browser phone", clock === "ahead" ? ahead : now);
    if (clock === "revoked-ahead-corrected" || clock === "corrected-between-upgrade-boots") {
      const gone = devices.pairRelay(devices.startPairing(now).code, "Owner revoked", revoked.spki, now);
      if (!gone) throw new Error("v0.5.7 could not pair the second relay phone");
      revokedId = gone.device.id;
      expect(devices.sessionRow(revokedId)?.key).toBe(revoked.spki);
      await withWall(ahead, async () => {
        expect((await matrixFetch(old.port, `/api/devices/${revokedId}`, { method: "DELETE" })).status).toBe(204);
      });
      expect(devices.isTombstoned(revoked.spki)).toBe(true);
    }
    expect(await credentialStatus(old.port, cookies.original)).toBe(200);
  });

  const start = (online: boolean) => startUpgraded(active, {
    ...(folder === "two" ? { siblingStateDir: other } : {}),
    accountService: { url: "https://account.test", fetch: async request => {
      if (!online) throw new TypeError("matrix PC offline");
      return await service.fetch(request);
    } },
  });

  if (clock === "corrected-between-upgrade-boots") {
    await withWall(ahead, () => withApp(start(false), async first => {
      expect(await credentialStatus(first.port, cookies.original!)).toBe(200);
      expect(first.context.services.devices.sessionRow(relayId)?.key).toBe(trusted.spki);
      expect(first.context.services.devices.isTombstoned(revoked.spki)).toBe(true);
    }));
  }

  if (history === "saved-step2-off") {
    service.opensAll = true;
    await withApp(start(true), async optedOut => {
      if (clock === "normal") expect(await optedOut.context.services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
      service.opensAll = false;
      service.reportsStep2Off = true;
      await optedOut.context.services.accountMailbox.readSnapshot();
    });
    expect(PcAccountState.open(active).serviceStep2Off()).toBe(true);
  } else if (history === "rollback-pair") {
    await start(false).stop();
    await withApp(suite.release(active), async rollback => {
      cookies.rollback = localPhone(rollback, "Phone paired during rollback", now + 1);
      for (const token of Object.values(cookies)) expect(await credentialStatus(rollback.port, token)).toBe(200);
    });
  }

  if (boot === "offline-second") await start(false).stop();
  service.registerDevice(ACCOUNT, newcomer.spki, "Eligible newcomer");
  service.opensAll = history !== "saved-step2-off";
  try {
    await withApp(start(boot === "online"), async upgraded => {
      const { accountMailbox, devices } = upgraded.context.services;
      const shouldAdmit = boot === "online" && history !== "saved-step2-off";
      const reconciled = boot === "online" ? await accountMailbox.readSnapshot() : null;
      const credentials = Object.fromEntries(await Promise.all(Object.entries(cookies).map(async ([label, token]) =>
        [label, await credentialStatus(upgraded.port, token)])));
      const relayStatus = devices.sessionRow(relayId)?.key === trusted.spki
        ? await relayDeviceStatus(active, upgraded, serverId, { id: relayId, keys: trusted.keys, publicKey: trusted.spki })
        : null;
      const newcomerId = accountDeviceId(serverId, newcomer.spki);
      const accountFile = join(active, ACCOUNT_DEVICES_FILE);
      const savedNewcomer = () => existsSync(accountFile)
        ? parseAccountDevicesFile(JSON.parse(readFileSync(accountFile, "utf8"))).devices.find(row => row.id === newcomerId)
        : undefined;
      const beforeHold = savedNewcomer();
      const joinedBeforeExpiry = devices.sessionRow(newcomerId);
      const joinedAfterExpiry = await withWall(Date.now() + JOIN_HOLD_MS + 1, () => devices.sessionRow(newcomerId));
      // Absence and a temporary hold are different. An eligible key is admitted only by a successful read.
      expect({
        credentials, relayStatus,
        unknownCookie: await credentialStatus(upgraded.port, "never-paired"),
        reconciliation: reconciled?.committed ?? false,
        newcomerBeforeExpiry: beforeHold?.state ?? null,
        hadHoldDeadline: beforeHold?.hold_until != null,
        joinedBeforeExpiry: joinedBeforeExpiry?.key ?? null,
        joinedAfterExpiry: joinedAfterExpiry?.key ?? null,
        newcomerAfterExpiry: savedNewcomer()?.state ?? null,
        revokedSession: revokedId === undefined ? null : devices.sessionRow(revokedId),
        tombstone: revokedId === undefined || devices.isTombstoned(revoked.spki),
      }, devices.accountError ?? undefined).toEqual({
        credentials: Object.fromEntries(Object.keys(cookies).map(label => [label, 200])),
        relayStatus: 200, unknownCookie: 401, reconciliation: shouldAdmit,
        newcomerBeforeExpiry: shouldAdmit ? "hold" : null, hadHoldDeadline: shouldAdmit,
        joinedBeforeExpiry: null, joinedAfterExpiry: shouldAdmit ? newcomer.spki : null,
        newcomerAfterExpiry: shouldAdmit ? "live" : null,
        revokedSession: null, tombstone: true,
      });
    });
  } finally { rmSync(stateDir, { recursive: true, force: true }); }
}, 20_000);

const siblingCells = (["A", "B"] as const).flatMap(first =>
  (["keep-both", "delete-since-merge"] as const).map(history => [first, history] as const));

test.skipIf(!suite.available).each(siblingCells)("populated siblings first=%s history=%s", async (first, history) => {
  const { a, b, identity } = makeSiblingDirs(suite.root, "siblings-");
  const folders = { A: a, B: b };
  expect(savedServerId(b)).toBe(identity.server_id);
  const owner = await phone();
  const now = Date.now();
  const pair = (folder: "A" | "B") => withApp(suite.release(folders[folder]), async app => {
    if (folder === "A") pairMember(app, "Account member", owner.spki, ACCOUNT, now);
    const credential = pairBrowser(app, `${folder}'s browser phone`, now);
    expect(await credentialStatus(app.port, credential.token)).toBe(200);
    return credential;
  });
  const credentials = { A: await pair("A"), B: await pair("B") };
  const second = first === "A" ? "B" : "A";
  const query = (app: AppServer) => Promise.all([credentialStatus(app.port, credentials.A.token), credentialStatus(app.port, credentials.B.token)]);
  const siblingOf = (folder: "A" | "B") => folders[folder === "A" ? "B" : "A"];
  for (const folder of [first, first, second] as const) {
    await withApp(suite.release(folders[folder], { siblingStateDir: siblingOf(folder) }), async app => {
      expect(await query(app)).toEqual([200, 200]);
    });
  }
  if (history === "delete-since-merge") {
    const victim = credentials[second];
    await withApp(suite.release(folders[first]), async deleting => {
      expect(await credentialStatus(deleting.port, victim.token)).toBe(200);
      expect(deleting.context.services.devices.revoke(victim.device.id)).toBe(true);
      expect(await credentialStatus(deleting.port, victim.token)).toBe(401);
    });
    // The last ordinary merge still lists the row; do not run a released merge again
    // before upgrading, since it would propagate the deletion and remove the stale twin.
    const stale = readDeviceRegistry(join(folders[second], "devices.json"));
    expect(stale.kind === "ok" && stale.devices.some(row => row.id === victim.device.id)).toBe(true);
  }
  const outcomes: number[][] = [];
  for (const folder of [first, second] as const) {
    outcomes.push(await withApp(startUpgraded(folders[folder], { siblingStateDir: siblingOf(folder) }), query));
  }
  const expected = [
    history === "delete-since-merge" && second === "A" ? 401 : 200,
    history === "delete-since-merge" && second === "B" ? 401 : 200,
  ];
  expect(outcomes).toEqual([expected, expected]);
}, 20_000);

test.skipIf(!suite.available).each(["several-boots", "fresh-then-stale", "configured-off"] as const)("outage history=%s", async history => {
  const stateDir = suite.dir("outage-");
  const service = new FakeAccountService();
  service.opensAll = true;
  const serverId = await registerSnapshotPc(service, { stateDir }, rotateRelayIdentity(stateDir));
  const [member, newcomer] = await Promise.all([phone(), phone()]);
  service.registerDevice(ACCOUNT, member.spki, "Account member");
  service.registerDevice(ACCOUNT, newcomer.spki, "Eligible account-only phone");
  const newcomerId = accountDeviceId(serverId, newcomer.spki);
  const cookie = await withApp(suite.release(stateDir), async old => {
    const at = Date.now();
    pairMember(old, "Account member", member.spki, ACCOUNT, at);
    const tok = localPhone(old, "Existing browser phone", at);
    expect(await credentialStatus(old.port, tok)).toBe(200);
    return tok;
  });
  let available = history === "fresh-then-stale";
  const start = () => startUpgraded(stateDir, {
    accountService: history === "configured-off" ? { url: "off" } : {
      url: "https://account.test", fetch: request => available ? service.fetch(request) : Promise.reject(new TypeError("matrix PC offline")),
    },
  });
  if (history === "several-boots") {
    for (let boot = 0; boot < 2; boot++) {
      await withApp(start(), async app => {
        expect(await credentialStatus(app.port, cookie)).toBe(200);
        expect(app.context.services.devices.sessionRow(newcomerId)).toBeNull();
        expect(existsSync(join(stateDir, ACCOUNT_DEVICES_FILE))).toBe(false);
      });
    }
  }
  const clock = new TestClock();
  const epoch = Date.now();
  await withWall(() => epoch + clock.now(), () => withApp(start(), async app => {
    const { devices, accountMailbox } = app.context.services;
    devices.useClock(clock);
    expect(await credentialStatus(app.port, cookie)).toBe(200);
    if (history !== "fresh-then-stale") {
      expect(devices.sessionRow(newcomerId)).toBeNull();
      expect(existsSync(join(stateDir, ACCOUNT_DEVICES_FILE))).toBe(false);
    }
    if (history === "configured-off") return;
    available = true;
    expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    clock.advance(JOIN_HOLD_MS + 1);
    expect(devices.sessionRow(newcomerId)?.key).toBe(newcomer.spki);
    if (history === "fresh-then-stale") {
      available = false;
      expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: false });
      clock.advance(STALE_READ_MS);
      expect(devices.sessionRow(newcomerId)).toBeNull();
      expect(await credentialStatus(app.port, cookie)).toBe(200);
      available = true;
      expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
      expect(devices.sessionRow(newcomerId)?.key).toBe(newcomer.spki);
    }
    expect(await credentialStatus(app.port, cookie)).toBe(200);
  }));
});

test.skipIf(!suite.available).each(["release-default", "release-opt-in", "head-off-on", "rollback-after-read"] as const)(
  "install flag history=%s", async history => {
    const stateDir = suite.dir("flags-");
    const service = new FakeAccountService();
    service.opensAll = true;
    await registerSnapshotPc(service, { stateDir }, rotateRelayIdentity(stateDir));
    const owner = await phone();
    service.registerDevice(ACCOUNT, owner.spki, "Account member");
    const start = () => startUpgraded(stateDir, {
      accountOpensAll: undefined, accountService: { url: "https://account.test", fetch: service.fetch },
    });
    try {
      await withEnv({ OVIS_ACCOUNT_OPENS_ALL: history === "release-opt-in" ? "1" : undefined }, async () => {
        const { surviving, other } = await withApp(suite.release(stateDir, {
          accountOpensAll: undefined,
          ...(history === "release-opt-in" ? { accountService: { url: "https://account.test", fetch: service.fetch } } : {}),
        }), async released => {
          expect(released.context.services.devices.opensAll()).toBe(history === "release-opt-in");
          const at = Date.now();
          pairMember(released, "Account member", owner.spki, ACCOUNT, at);
          const surviving = localPhone(released, "Existing browser phone", at);
          const other = pairBrowser(released, "Another browser phone", at);
          if (history === "release-opt-in") expect(await released.context.services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
          expect(await credentialStatus(released.port, surviving)).toBe(200);
          expect(await credentialStatus(released.port, other.token)).toBe(200);
          return { surviving, other };
        });
        delete process.env["OVIS_ACCOUNT_OPENS_ALL"];
        let offOrRollback: string | undefined;
        if (history === "head-off-on" || history === "rollback-after-read") {
          await withApp(start(), async online => {
            expect(online.context.services.devices.opensAll()).toBe(true);
            expect(await online.context.services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
            expect(await credentialStatus(online.port, surviving)).toBe(200);
          });
          if (history === "head-off-on") process.env["OVIS_ACCOUNT_OPENS_ALL"] = "0";
          await withApp(history === "head-off-on" ? start() : suite.release(stateDir, { accountOpensAll: undefined }), async off => {
            expect(off.context.services.devices.opensAll()).toBe(false);
            expect(await credentialStatus(off.port, surviving)).toBe(200);
            offOrRollback = localPhone(off, "Paired while Step 2 is off", Date.now());
            expect(await credentialStatus(off.port, offOrRollback)).toBe(200);
            expect(off.context.services.devices.revoke(other.device.id)).toBe(true);
            expect(await credentialStatus(off.port, other.token)).toBe(401);
          });
          delete process.env["OVIS_ACCOUNT_OPENS_ALL"];
        }
        await withApp(start(), async final => {
          expect(final.context.services.devices.opensAll()).toBe(true);
          expect(await final.context.services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
          expect(await credentialStatus(final.port, surviving)).toBe(200);
          expect(await credentialStatus(final.port, other.token)).toBe(offOrRollback === undefined ? 200 : 401);
          if (offOrRollback !== undefined) expect(await credentialStatus(final.port, offOrRollback)).toBe(200);
        });
      });
    } finally { rmSync(stateDir, { recursive: true, force: true }); }
  }, 15_000,
);

const provenanceCells = [
  ["unlinked", "relay", false], ["unlinked", "direct", true],
  ["same-key", "relay", true], ["same-key", "direct", false],
  ["moved-key", "relay", false], ["moved-key", "direct", true],
  ["signed-add", "relay", true], ["signed-add", "direct", false],
  ["watch", "relay", false], ["watch", "direct", true],
] as const;

const bindingCells = (["never-bound", "named-empty", "last-member-revoked", "member-bound", "service-bound"] as const)
  .flatMap(binding => (["ordinary-403", "not-listed-403"] as const).map(refusal => [binding, refusal] as const));

test.skipIf(!suite.available).each(bindingCells)("PC binding history=%s snapshot=%s", async (binding, refusal) => {
  const stateDir = suite.dir("binding-");
  const service = new FakeAccountService();
  service.opensAll = true;
  const serverId = await registerSnapshotPc(service, { stateDir }, rotateRelayIdentity(stateDir));
  const newer = await phone();
  service.registerDevice(ACCOUNT, newer.spki, "Eligible newcomer");
  const credential = await withApp(suite.release(stateDir), async old => {
    const tok = localPhone(old, "Existing browser phone", Date.now());
    expect(await credentialStatus(old.port, tok)).toBe(200);
    if (binding === "last-member-revoked" || binding === "member-bound") {
      const id = pairMember(old, "Member", (await phone()).spki, ACCOUNT);
      if (binding === "last-member-revoked") expect(old.context.services.devices.revoke(id)).toBe(true);
    }
    return tok;
  });
  let online = true;
  let reads = 0;
  const start = () => startUpgraded(stateDir, {
    accountService: { url: "https://account.test", fetch: async request => {
      if (!online) throw new TypeError("matrix PC offline");
      if (new URL(request.url).pathname === "/v1/pc/snapshot") {
        reads++;
        return Response.json({ error: { code: refusal === "not-listed-403" ? "not_listed" : "forbidden", message: refusal } }, { status: 403 });
      }
      return service.fetch(request);
    } },
  });
  if (binding === "service-bound") {
    const pc = PcAccountState.open(stateDir);
    pc.migrate(null, true);
    pc.bindByService(ACCOUNT);
  }
  const newcomerId = accountDeviceId(serverId, newer.spki);
  const previous = binding === "member-bound" || binding === "service-bound" ? ACCOUNT : null;
  // a PC stands in its account on the account's listing of it, however it was bound
  const expected = previous !== null && refusal === "not-listed-403" ? null : previous;
  try {
    await withApp(start(), async app => {
      const { devices, accountMailbox } = app.context.services;
      if (binding === "named-empty") devices.startPairing(Date.now(), { remote: false, startedBy: null, memberRequired: false, account: ACCOUNT });
      expect(devices.account()).toBe(previous);
      expect((await accountMailbox.readSnapshot())?.committed ?? false).toBe(false);
      expect(reads > 0).toBe(previous !== null);
      expect(devices.account()).toBe(expected);
      expect(await credentialStatus(app.port, credential)).toBe(200);
    });
    online = false;
    await withApp(start(), async restarted => {
      const { devices } = restarted.context.services;
      expect(devices.account()).toBe(expected);
      expect(await credentialStatus(restarted.port, credential)).toBe(200);
      expect(devices.sessionRow(newcomerId)).toBeNull();
      expect(existsSync(join(stateDir, ACCOUNT_DEVICES_FILE))).toBe(false);
    });
  } finally { rmSync(stateDir, { recursive: true, force: true }); }
});

test.skipIf(!suite.available).each(provenanceCells)("credential provenance=%s carrier=%s negotiation=%s", async (provenance, carrier, negotiating) => {
  const stateDir = suite.dir("provenance-");
  const identity = rotateRelayIdentity(stateDir);
  const [owner, original] = await Promise.all([phone(), phone()]);
  const current = provenance === "moved-key" ? await phone() : original;
  const role = provenance === "watch" ? "watch" : "drive";
  const member = provenance === "same-key" || provenance === "moved-key" || provenance === "signed-add";
  const check = async (app: AppServer, id: string, released: boolean) => {
    if (carrier === "relay") {
      const closes: (() => void)[] = [];
      try {
        const link = await relayConnection({ stateDir, app, closes, close: () => {} }, {
          serverId: identity.server_id,
        }, released ? suite.release.RelaySession : undefined);
        expect((await link.auth({ id, keys: current.keys, publicKey: current.spki }, negotiating ? [ACCOUNT_OPENS_ALL_FEATURE] : [])).role).toBe(role);
        expect((await ask(link, "/api/devices")).status).toBe(200);
        if (role === "watch") expect((await ask(link, "/api/preferences", { method: "PUT", body: { settings: {} } })).status).toBe(403);
      } finally { for (const close of closes) close(); }
      return;
    }
    const Carrier = released ? suite.release.DirectCarrier : DirectCarrier;
    const direct = new Carrier({ identity, services: app.context.services, port: app.port,
      addresses: () => ["127.0.0.1"], preferredPort: 0, peerAllowed: () => true });
    await direct.start();
    try {
      const offer = { v: 1 as const, server_id: identity.server_id, server_public_key: identity.public_key, relay: "wss://relay.example.test" };
      let saved: RelayDevice | undefined = { ...offer, device_id: id, private_key: current.keys.privateKey,
        public_spki: current.spki, label: "Test phone" };
      const channel = await bounded(openRelayChannel(offer, {
        // The old release does not negotiate Step 2 unless the account has opted in.
        accountOpensAll: negotiating && !released,
        store: { get: async () => saved, update: async (_id, change) => (saved = change(saved)),
          list: async () => saved ? [saved] : [], remove: async () => { saved = undefined; } },
        socket: () => new WebSocket(`ws://127.0.0.1:${direct.port}/v1/ws?v=1`),
      }));
      try {
        expect(channel.role).toBe(role);
        const request = (target: string, method: "GET" | "PUT") => {
          const response = deferred<number>();
          const stream = channel.mux.openHttp({ target, method, headers: [], body: "none" });
          stream.onHeaders = ({ status }) => { if (status >= 200) response.resolve(status); };
          stream.onDispose = error => { if (error) response.reject(error); };
          return bounded(response.promise);
        };
        expect(await request("/api/devices", "GET")).toBe(200);
        if (role === "watch") expect(await request("/api/preferences", "PUT")).toBe(403);
      } finally { channel.close(); }
    } finally { await direct.stop(); }
  };
  try {
    const id = await withApp(suite.release(stateDir), async release => {
      const { devices } = release.context.services;
      const at = Date.now();
      pairMember(release, "Account member", owner.spki, ACCOUNT, at);
      let rowId: string;
      if (provenance === "signed-add") {
        const addition = await signAccountRecord({ v: 1, kind: "add", account: ACCOUNT, key: current.spki, signer: owner.spki,
          role, label: "Signed add", issued_at: new Date(at).toISOString(), id: newRecordId() }, owner.keys.privateKey);
        expect(await suite.release.applyAccountRecords(devices, [addition], identity.server_id)).toMatchObject([{ outcome: "applied" }]);
        rowId = accountDeviceId(identity.server_id, current.spki);
      } else {
        const row = devices.pairRelay(devices.startPairing(at).code, "Test phone", original.spki, at);
        if (!row) throw new Error("v0.5.7 did not pair the test phone");
        rowId = row.device.id;
        if (member && !devices.linkAccountKey(rowId, original.spki, current.spki, ACCOUNT)) throw new Error("v0.5.7 did not link the test phone");
        if (role === "watch") devices.update(rowId, { role });
      }
      await check(release, rowId, true);
      expect(devices.isMemberOf(rowId, ACCOUNT)).toBe(member);
      return rowId;
    });
    await withApp(startUpgraded(stateDir), async upgraded => {
      await check(upgraded, id, false);
      const { devices } = upgraded.context.services;
      expect(devices.isMemberOf(id, ACCOUNT)).toBe(member);
      expect(devices.isAccountApproverSession(id, current.spki)).toBe(false);
    });
  } finally { rmSync(stateDir, { recursive: true, force: true }); }
}, 15_000);

test.skipIf(!suite.available).each([
  ...denialCells,
  ...proofCells.map(proof => ["ahead", "mailbox-not-me", proof] as const),
  ...clockOrderCells.map(clock => [clock, "mailbox-not-me", "proof-present"] as const),
])(
  "denial clock=%s route=%s service-order=%s", async (clock, route, proof) => {
    const stateDir = suite.dir("deny-");
    const service = new FakeAccountService();
    service.opensAll = true;
    const serverId = await registerSnapshotPc(service, { stateDir }, rotateRelayIdentity(stateDir));
    const [owner, victim] = await Promise.all([phone(), phone()]);
    const now = Date.now();
    const ahead = now + 2 * day;
    const signerAt = clock === "ahead-signer" ? ahead : now - 3_000;
    const affectedAt = clock === "ahead" ? ahead
      : clock === "behind" ? now - day
        : clock === "equal" ? signerAt
          : clock === "plus-24h" ? now + day
            : clock === "plus-24h-1ms" ? now + day + 1 : now - 2_000;
    const noDeny = proof === "signer-not-older" || proof === "target-not-listed"
      || clock === "ahead-signer" || clock === "equal" || clock === "behind";
    const mailbox = route === "mailbox-not-me";
    const { signerId, targetId, targetCookie, unrelated, newerUnrelated } = await withApp(suite.release(stateDir), async release => {
      const oldDevices = release.context.services.devices;
      const signerId = pairMember(release, "Drive signer", owner.spki, ACCOUNT, signerAt);
      let targetId: string;
      let targetCookie: string | undefined;
      if (mailbox) {
        targetId = pairMember(release, "Not me target", victim.spki, ACCOUNT, affectedAt);
        expect(oldDevices.sessionRow(targetId)?.key).toBe(victim.spki);
      } else {
        const paired = pairBrowser(release, "Revoke target", affectedAt);
        targetId = paired.device.id;
        targetCookie = paired.token;
        expect(await credentialStatus(release.port, targetCookie)).toBe(200);
      }
      const unrelated = localPhone(release, "Untouched legacy phone", clock === "ahead-unrelated" ? ahead : now - 4_000);
      expect(await credentialStatus(release.port, unrelated)).toBe(200);
      let newerUnrelated: string | undefined;
      if (mailbox && (clock === "ahead" || clock === "plus-24h-1ms")) {
        newerUnrelated = localPhone(release, "Untouched newer legacy phone", now - 1_000);
        expect(await credentialStatus(release.port, newerUnrelated)).toBe(200);
      }
      if (clock === "revoked-ahead-corrected" || clock === "corrected-between-upgrade-boots") {
        const gone = await phone();
        const id = pairMember(release, "Previously revoked phone", gone.spki, ACCOUNT, now - 500);
        await withWall(ahead, () => { expect(oldDevices.revoke(id)).toBe(true); });
        expect(oldDevices.isTombstoned(gone.spki)).toBe(true);
      }
      return { signerId, targetId, targetCookie, unrelated, newerUnrelated };
    });

    const olderNo = proof === "signer-not-older" ? 2 : 1;
    const targetNo = proof === "signer-not-older" ? 1 : 2;
    if (olderNo === 2) service.registerDevice(ACCOUNT, victim.spki, "Not me target");
    expect(service.registerDevice(ACCOUNT, owner.spki, "Older drive signer")).toBe(olderNo);
    if (mailbox && olderNo === 1 && proof !== "target-not-listed") {
      expect(service.registerDevice(ACCOUNT, victim.spki, "Not me target")).toBe(targetNo);
    }
    const record = mailbox ? await signSafetyRecord({
      v: 1, kind: "block", account: ACCOUNT, signer: owner.spki, signer_no: olderNo,
      target: victim.spki, target_no: targetNo, nonce: newRecordId(), signed_at: new Date(now).toISOString(),
    }, owner.keys.privateKey) : null;
    const stagedAdd = proof === "proof-later" ? await signAccountRecord({
      v: 1, kind: "add", account: ACCOUNT, key: victim.spki, signer: owner.spki, label: "Same target add",
      role: "drive", issued_at: new Date(now).toISOString(), id: newRecordId(),
    }, owner.keys.privateKey) : null;
    let reachable = false;
    let offered = false;
    let acknowledged = false;
    let snapshotAvailable = proof !== "proof-later";
    const start = () => startUpgraded(stateDir, {
      token: route === "tailscale-revoke" ? "" : "matrix-owner",
      accountService: { url: "https://account.test", fetch: async request => {
        if (!reachable) throw new TypeError("matrix PC offline");
        const pathname = new URL(request.url).pathname;
        if (pathname === "/v1/pc/snapshot" && !snapshotAvailable) return new Response(null, { status: 503 });
        if (pathname !== "/v1/pc/mailbox" || !offered) return service.fetch(request);
        const requestBody = await request.clone().json() as { ack?: number | null };
        const response = await service.fetch(request);
        if (!response.ok) return response;
        if ((requestBody.ack ?? 0) >= 1) acknowledged = true;
        return Response.json({ ...await response.json() as object, records: acknowledged ? [] : [
          { seq: 1, record }, ...(stagedAdd ? [{ seq: 2, record: stagedAdd }] : []),
        ] });
      } },
    });
    if (clock === "corrected-between-upgrade-boots") await withWall(ahead, () => start().stop());
    const boundary = clock === "plus-24h" || clock === "plus-24h-1ms" ? spyOn(Date, "now").mockReturnValue(now) : null;
    let app: AppServer;
    try { app = start(); } finally { boundary?.mockRestore(); }
    const closes: (() => void)[] = [];
    const link = () => relayConnection({ stateDir, app, closes, close: () => {} }, { serverId });
    const target = { id: targetId, publicKey: victim.spki, keys: victim.keys };
    try {
      let stoppedEarly = false;
      try {
        expect(await credentialStatus(app.port, unrelated)).toBe(200);
        if (newerUnrelated) expect(await credentialStatus(app.port, newerUnrelated)).toBe(200);
        const { devices, accountMailbox, safetyLog } = app.context.services;
        await accountMailbox.pull();
        reachable = true;
        if (proof !== "proof-later") expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
        const signerLink = await link();
        await signerLink.auth({ id: signerId, publicKey: owner.spki, keys: owner.keys });
        expect((await ask(signerLink, "/api/devices")).status).toBe(200);
        if (mailbox && record) {
          const live = await link();
          await live.auth(target);
          expect((await ask(live, "/api/devices")).status).toBe(200);
          offered = true;
          await accountMailbox.pull();
          const pending = () => safetyLog?.waitingBlocks().map(item => item.record) ?? [];
          if (proof === "proof-later") {
            expect(pending()).toContainEqual(record);
            expect(devices.isTombstoned(victim.spki)).toBe(false);
            expect((await ask(live, "/api/devices")).status).toBe(200);
            expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: false });
            snapshotAvailable = true;
            expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
            expect(devices.sessionRow(accountDeviceId(serverId, victim.spki))).toBeNull();
          }
          if (noDeny) {
            expect(devices.isTombstoned(victim.spki)).toBe(false);
            expect((await ask(live, "/api/devices")).status).toBe(200);
            if (proof === "target-not-listed") {
              expect(pending()).toContainEqual(record);
              const status = await fetch(`http://127.0.0.1:${app.port}/api/devices`, { headers: { authorization: "Bearer matrix-owner" } });
              expect(status.status).toBe(200);
              const { devices: shown } = await status.json() as { devices: { id: string; not_me_waiting?: true }[] };
              expect(shown.filter(row => row.not_me_waiting).map(row => row.id)).toEqual([targetId]);
            }
            expect(await credentialStatus(app.port, unrelated)).toBe(200);
            if (newerUnrelated) expect(await credentialStatus(app.port, newerUnrelated)).toBe(200);
            stoppedEarly = true;
          } else {
            expect(safetyLog?.receipt(record.id)?.outcome).toBe("applied");
            expect(devices.isTombstoned(victim.spki)).toBe(true);
            expect(pending()).not.toContainEqual(record);
            expect(acknowledged).toBe(true);
            await live.closed;
            await expect((await link()).auth(target)).rejects.toThrow();
          }
        } else {
          if (!targetCookie) throw new Error("Expected the release's browser credential");
          expect(await credentialStatus(app.port, targetCookie)).toBe(200);
          const base = `http://127.0.0.1:${app.port}`;
          const headers: Record<string, string> = {
            origin: base, "x-herdr-machine": "1",
            ...(route === "tailscale-revoke" ? { "tailscale-user-login": "owner@example.test" } : { authorization: "Bearer matrix-owner" }),
            ...(route !== "local-revoke" ? { "x-forwarded-for": "100.64.0.9" } : {}),
          };
          const result = await handleRequest(new Request(`${base}/api/devices/${targetId}`, { method: "DELETE", headers }), {
            ...app.context, requestIP: () => ({ address: "127.0.0.1" }), timeout: () => {},
            services: { ...app.context.services,
              identityOf: async () => ({ owner: "owner@example.test", soleLogin: null, dnsName: null, tailnetIp: null, tagged: false }),
            },
          });
          expect(result?.status).toBe(204);
          expect(await credentialStatus(app.port, targetCookie)).toBe(401);
        }
        if (!stoppedEarly) {
          expect((await ask(signerLink, "/api/devices")).status).toBe(200);
          // A normal ordered Not me still freezes unordered keys; this control is distinct
          // from the target-only exception tested with a quarantined target.
          expect(await credentialStatus(app.port, unrelated)).toBe(clock === "ahead-unrelated" ? 401 : 200);
          if (newerUnrelated) expect(await credentialStatus(app.port, newerUnrelated)).toBe(200);
        }
      } finally {
        for (const close of closes) close();
        await app.stop();
      }
      if (stoppedEarly) return;
      reachable = false;
      await withApp(start(), async reopened => {
        expect(await credentialStatus(reopened.port, unrelated)).toBe(clock === "ahead-unrelated" ? 401 : 200);
        if (newerUnrelated) expect(await credentialStatus(reopened.port, newerUnrelated)).toBe(200);
        if (targetCookie) expect(await credentialStatus(reopened.port, targetCookie)).toBe(401);
        else {
          expect(reopened.context.services.devices.isTombstoned(victim.spki)).toBe(true);
          expect(reopened.context.services.devices.sessionRow(targetId)).toBeNull();
        }
        expect(reopened.context.services.devices.sessionRow(signerId)?.key).toBe(owner.spki);
      });
    } finally { rmSync(stateDir, { recursive: true, force: true }); }
  }, 12_000,
);
