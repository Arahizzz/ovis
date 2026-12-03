import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { bytesToHex } from "@noble/hashes/utils.js";
import { FakeAccountService } from "../../shared/account-service-fake.ts";
import { importPublicKey } from "../../shared/relay-e2ee.ts";
import { leaveAccount } from "../../src/lib/account/leave.ts";
import { AccountService } from "../../src/lib/account/service.ts";
import { beginSignIn, finishOwnSignIn } from "../../src/lib/account/signin.ts";
import type { RelayDevice, ShellDeviceStore } from "../../src/lib/relay/device.ts";
import { memoryAccountStore } from "../../src/lib/account/store.ts";
import { readDeviceRegistry } from "../devices.ts";
import { savedServerId, type RelayIdentity } from "../relay/identity.ts";
import { ACCOUNT, registerSnapshotPc } from "./listed-pc.test-helpers.ts";
import { PcAccountState } from "./pc-binding.ts";
import {
  type AppServer, credentialStatus, makeSiblingDirs, matrixFetch, pairBrowser, pairMember,
  relayDeviceStatus, startUpgraded, useV057, withApp,
} from "./step2-upgrade-v057.test-helpers.ts";

const suite = useV057("upgrade-turnover-");
const SERVICE = "https://account.test";

async function listPc(service: FakeAccountService, account: string, identity: RelayIdentity) {
  const token = service.issueToken(account, { twoStep: true });
  const call = (path: string, method: string, body: unknown) => service.fetch(new Request(`${SERVICE}${path}`, {
    method, headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
  expect((await call(`/v1/pcs/${identity.server_id}`, "PUT", { label: "PC",
    public_key: bytesToHex(importPublicKey(identity.public_key)), relay: "wss://relay.ovis.sh" })).ok).toBe(true);
  return call;
}

async function releasedPc(browserOnlySibling = false) {
  const { a, b, identity } = makeSiblingDirs(suite.root, "pc-", !browserOnlySibling);
  const folders = { a, b };
  const service = new FakeAccountService();
  service.opensAll = true;
  await registerSnapshotPc(service, { stateDir: a }, identity);
  const accountStore = memoryAccountStore();
  const key = await accountStore.key();
  service.registerDevice(ACCOUNT, key.public_spki, "Account phone");
  const cookies: string[] = [];
  let deleted: { id: string; token: string } | undefined;
  let importedId = "";
  let memberId = "";
  for (const folder of ["a", "b"] as const) {
    await withApp(suite.release(folders[folder]), async old => {
      if (folder === "a") memberId = pairMember(old, "Account phone", key.public_spki, ACCOUNT);
      const browser = pairBrowser(old, `Browser ${folder}`);
      expect(await credentialStatus(old.port, browser.token)).toBe(200);
      cookies.push(browser.token);
      if (folder === "b") {
        importedId = browser.device.id;
        if (browserOnlySibling) {
          const other = pairBrowser(old, "Browser to revoke");
          expect(await credentialStatus(old.port, other.token)).toBe(200);
          deleted = { id: other.device.id, token: other.token };
        }
      }
    });
  }
  await withApp(suite.release(a, { siblingStateDir: b }), async merged => {
    for (const cookie of cookies) expect(await credentialStatus(merged.port, cookie)).toBe(200);
  });
  let online = true;
  const start = () => startUpgraded(a, {
    siblingStateDir: b,
    accountService: { url: SERVICE, fetch: request => online ? service.fetch(request) : Promise.reject(new TypeError("offline")) },
  });
  return { folders, identity, service, accountStore, key, cookies, memberId, importedId, deleted, start, offline: () => { online = false; } };
}

const memberStatus = (pc: Awaited<ReturnType<typeof releasedPc>>, app: AppServer, serverId: string) =>
  relayDeviceStatus(pc.folders.a, app, serverId, {
    id: pc.memberId, keys: { privateKey: pc.key.private_key } as CryptoKeyPair, publicKey: pc.key.public_spki,
  });

test.skipIf(!suite.available).each(["sign-out", "leave"] as const)("released phone account %s keeps exactly what the user chose", async action => {
  const pc = await releasedPc();
  try {
    await withApp(pc.start(), async app => {
      const { accountMailbox } = app.context.services;
      expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
      expect(await memberStatus(pc, app, pc.identity.server_id)).toBe(200);
      await pc.accountStore.set("session", { service: SERVICE, account: ACCOUNT, provider: "github",
        access_token: pc.service.issueToken(ACCOUNT), refresh_token: "r", expires_at: Date.now() + 3_600_000 });
      const account = new AccountService({ store: pc.accountStore, fetch: pc.service.fetch });
      const saved = new Map<string, RelayDevice>([[pc.identity.server_id, { server_id: pc.identity.server_id,
        server_public_key: pc.identity.public_key, relay: "wss://relay.ovis.sh", device_id: pc.memberId,
        private_key: pc.key.private_key, public_spki: pc.key.public_spki, label: "Account phone", account: ACCOUNT }]]);
      const phone: ShellDeviceStore = {
        get: async id => saved.get(id), list: async () => [...saved.values()], remove: async id => { saved.delete(id); },
        removeRow: async (id, deviceId) => saved.get(id)?.device_id === deviceId && saved.delete(id),
        update: async (id, change) => { const next = change(saved.get(id)); saved.set(id, next); return next; },
      };
      if (action === "sign-out") await account.signOut();
      else {
        const session = await account.session();
        if (!session) throw new Error("Missing account session");
        expect((await leaveAccount({ service: account, accountStore: pc.accountStore, relayStore: phone, session })).unconfirmed).toEqual([]);
      }
      await accountMailbox.pull();
      expect(await memberStatus(pc, app, pc.identity.server_id)).toBe(action === "leave" ? 401 : 200);
      for (const cookie of pc.cookies) expect(await credentialStatus(app.port, cookie)).toBe(200);
    });
    pc.offline();
    await withApp(pc.start(), async restarted => {
      expect(await memberStatus(pc, restarted, pc.identity.server_id)).toBe(action === "leave" ? 401 : 200);
      for (const cookie of pc.cookies) expect(await credentialStatus(restarted.port, cookie)).toBe(200);
    });
  } finally { rmSync(pc.folders.a, { recursive: true, force: true }); }
}, 20_000);

test.skipIf(!suite.available).each([ACCOUNT, "acct_other"] as const)("PC browser signs out and back into %s without rebinding its PC", async next => {
  const pc = await releasedPc();
  let binding: ReturnType<PcAccountState["binding"]>;
  const pcAccount = async (port: number) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/account/status`, { headers: { authorization: "Bearer matrix-owner" } });
    expect(response.status).toBe(200);
    return (await response.json() as { account: string | null }).account;
  };
  await withApp(pc.start(), async app => {
    binding = PcAccountState.open(pc.folders.a).binding();
    const browserStore = memoryAccountStore();
    const client = new AccountService({ store: browserStore, fetch: pc.service.fetch });
    const redirectUri = `http://127.0.0.1:${app.port}/callback`;
    const signIn = async (account: string) => {
      pc.service.signInAs("github", account);
      const started = await beginSignIn("github", { store: browserStore, service: SERVICE, redirectUri });
      const location = (await pc.service.fetch(started)).headers.get("location");
      if (!location) throw new Error("No return to the PC browser");
      const back = new URL(location);
      expect(back.origin + back.pathname).toBe(redirectUri);
      return finishOwnSignIn(started, back.search, { store: browserStore, fetch: pc.service.fetch });
    };
    const post = (path: string, account: string) => matrixFetch(app.port, path, {
      body: { account }, headers: { "content-type": "application/json" },
    });
    expect(binding?.account).toBe(ACCOUNT);
    expect((await signIn(ACCOUNT)).account).toBe(ACCOUNT);
    expect((await post("/api/account/relay-account", ACCOUNT)).status).toBe(204);
    expect(await pcAccount(app.port)).toBe(ACCOUNT);
    await client.signOut();
    expect(await client.session()).toBeUndefined();
    expect(await pcAccount(app.port)).toBe(ACCOUNT);
    expect((await signIn(next)).account).toBe(next);
    expect((await client.session())?.account).toBe(next);
    expect((await post("/api/account/relay-account", next)).status).toBe(204);
    const press = await post("/api/account/one-press", next);
    expect(press.status).toBe(409);
    expect(await press.json()).toMatchObject({ error: { code: "in_account" } });
    expect(await app.context.services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
    expect(await pcAccount(app.port)).toBe(ACCOUNT);
    // the same binding, now with the listing its account rows are let in under
    expect(PcAccountState.open(pc.folders.a).binding()).toMatchObject({ ...binding });
    for (const cookie of pc.cookies) expect(await credentialStatus(app.port, cookie)).toBe(200);
  });
  pc.offline();
  await withApp(pc.start(), async restarted => {
    expect(await pcAccount(restarted.port)).toBe(ACCOUNT);
    expect(PcAccountState.open(pc.folders.a).binding()).toMatchObject({ ...binding });
    expect(await memberStatus(pc, restarted, pc.identity.server_id)).toBe(200);
    for (const cookie of pc.cookies) expect(await credentialStatus(restarted.port, cookie)).toBe(200);
  });
}, 20_000);

test.skipIf(!suite.available).each([[ACCOUNT, "shared"], ["acct_other", "shared"], [ACCOUNT, "browser-only"]] as const)(
  "identity reset and a real one-press rebind to %s preserve imported cookies: %s sibling", async (next, sibling) => {
  const pc = await releasedPc(sibling === "browser-only");
  try {
    await withApp(pc.start(), async app => {
      const { accountMailbox, devices, relay } = app.context.services;
      const registry = readDeviceRegistry(join(pc.folders.a, "devices.json"));
      if (registry.kind !== "ok") throw new Error("Missing merged registry");
      expect(registry.devices.find(row => row.id === pc.importedId)?.imported).toBe(true);
      expect(savedServerId(pc.folders.b)).toBe(sibling === "browser-only" ? undefined : pc.identity.server_id);
      if (pc.deleted) expect(await credentialStatus(app.port, pc.deleted.token)).toBe(200);
      expect(await accountMailbox.readSnapshot()).toMatchObject({ committed: true });
      pc.service.opensAll = false;
      pc.service.reportsStep2Off = true;
      await accountMailbox.readSnapshot();
      expect(PcAccountState.open(pc.folders.a).serviceStep2Off()).toBe(true);
      const oldBinding = PcAccountState.open(pc.folders.a).binding()?.bind_id;
      await relay.resetIdentity();
      const identity = relay.currentIdentity();
      if (!identity) throw new Error("Reset produced no identity");
      expect(devices.account()).toBeNull();
      expect(devices.sessionRow(pc.memberId)).toBeNull();
      for (const cookie of pc.cookies) expect(await credentialStatus(app.port, cookie)).toBe(200);
      pc.service.opensAll = true;
      pc.service.reportsStep2Off = false;
      const call = await listPc(pc.service, next, identity);
      expect((await matrixFetch(app.port, "/api/account/relay-account", { body: { account: next } })).status).toBe(204);
      expect((await call(`/v1/pcs/${identity.server_id}/admit`, "POST", {})).ok).toBe(true);
      const pressed = await matrixFetch(app.port, "/api/account/one-press", { body: { account: next } });
      expect([pressed.status, await pressed.json()]).toEqual([200, { account: next }]);
      const state = PcAccountState.open(pc.folders.a);
      expect(state.binding()?.bind_id).not.toBe(oldBinding);
      expect(state.serviceStep2Off()).toBe(false);
      expect(devices.account()).toBe(next);
      expect(await memberStatus(pc, app, identity.server_id)).toBe(401);
      for (const cookie of pc.cookies) expect(await credentialStatus(app.port, cookie)).toBe(200);
    });
    if (pc.deleted) {
      await withApp(suite.release(pc.folders.b), async other => {
        expect(other.context.services.devices.revoke(pc.deleted!.id)).toBe(true);
        expect(await credentialStatus(other.port, pc.deleted!.token)).toBe(401);
      });
    }
    pc.offline();
    await withApp(pc.start(), async restarted => {
      expect(restarted.context.services.devices.account()).toBe(next);
      expect(PcAccountState.open(pc.folders.b).serviceStep2Off()).toBe(false);
      if (pc.deleted) {
        expect(await credentialStatus(restarted.port, pc.deleted.token)).toBe(401);
        expect(restarted.context.services.devices.list(null).some(row => row.id === pc.deleted?.id)).toBe(false);
      }
      expect(await Promise.all(pc.cookies.map(cookie => credentialStatus(restarted.port, cookie)))).toEqual([200, 200]);
    });
  } finally { rmSync(pc.folders.a, { recursive: true, force: true }); }
}, 20_000);
