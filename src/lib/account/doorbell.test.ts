import { afterEach, describe, expect, it } from "bun:test";
import { newRecordId, signAccountRecord } from "../../../shared/account-records.ts";
import { FakeAccountService } from "../../../shared/account-service-fake.ts";
import { generateKeyPair } from "../../../shared/relay-e2ee.ts";
import { PAIR_APPROVAL_MS } from "../../../shared/relay-pair-sas.ts";
import { deriveServerId } from "../../../shared/relay-server-proof.ts";
import { stubGlobals } from "../test-helpers.ts";
import { answerAccountRing, syncAccountDoorbell } from "./doorbell.ts";
import { AccountService, sameSignIn } from "./service.ts";
import { memoryAccountStore, memoryLock, newKey, type AccountStore } from "./store.ts";

const SERVICE = "https://account.example", ACCOUNT = "acct_doorbell", ENDPOINT = "https://push.ovis.sh/v1/push/phone";
const KEYS = { p256dh: `B${"A".repeat(86)}`, auth: "A".repeat(22) };
const PUSH_METHODS = ["checkPermissions", "requestPermissions", "subscribe", "getSubscription", "unsubscribe", "subscribeAccount", "unsubscribeAccount", "takeRing"];

let restoreCap: (() => void) | undefined;
afterEach(() => { restoreCap?.(); restoreCap = undefined; });

function phoneApp({ permission = "granted", methods = PUSH_METHODS }: { permission?: string; methods?: readonly string[] } = {}) {
  const calls: { method: string; options: Record<string, unknown> | undefined }[] = [];
  let ring = false;
  restoreCap?.();
  restoreCap = stubGlobals({
    Capacitor: {
      isNativePlatform: () => true, getPlatform: () => "ios",
      PluginHeaders: [{ name: "OvisPush", methods: methods.map((name) => ({ name })) }],
      nativePromise: async (_p: string, method: string, options?: Record<string, unknown>) => {
        calls.push({ method, options });
        if (method === "checkPermissions" || method === "requestPermissions") return { notifications: permission };
        if (method === "subscribeAccount") return { subscription: { endpoint: ENDPOINT, expirationTime: null, keys: KEYS } };
        if (method === "takeRing") { const taken = ring; if (options?.keep !== true) ring = false; return { ring: taken }; }
        return {};
      },
    },
  });
  return { methods: () => calls.map(({ method }) => method), calls, tap: () => { ring = true; }, ringing: () => ring };
}

async function until(holds: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let t = 0; t < 10_000; t++) { if (await holds()) return; }
  throw new Error(`gave up waiting for ${what}`);
}

async function signedInStore(fake: FakeAccountService, name: string): Promise<AccountStore> {
  const store = memoryAccountStore();
  await store.set("session", { service: SERVICE, account: ACCOUNT, provider: "github", access_token: fake.issueToken(ACCOUNT), refresh_token: `r-${name}`, expires_at: Date.now() + 3_600_000 });
  return store;
}
const signedIn = async (fake: FakeAccountService, name: string) => new AccountService({ store: await signedInStore(fake, name), fetch: fake.fetch, lock: memoryLock() });
async function listedPc(service: AccountService, label: string): Promise<string> {
  const key = generateKeyPair().publicKey, serverId = deriveServerId(key);
  await service.putPc(serverId, { label, public_key: Array.from(key, (b) => b.toString(16).padStart(2, "0")).join(""), relay: "wss://relay.example" });
  return serverId;
}
async function selfRemoveRecord() {
  const key = await newKey();
  return signAccountRecord({ v: 1, kind: "remove", key: key.public_spki, signer: key.public_spki, account: ACCOUNT, issued_at: new Date().toISOString(), id: newRecordId() }, key.private_key);
}

describe("the account's doorbell on a phone", () => {
  it("subscribes once when granted, skips when prompt, rings until sign-out, and removes before signOutEverywhere", async () => {
    const denied = phoneApp({ permission: "prompt" }), f0 = new FakeAccountService();
    await syncAccountDoorbell(await signedIn(f0, "phone"));
    expect([denied.methods().includes("subscribeAccount"), denied.methods().includes("requestPermissions"), f0.requests.includes("PUT /v1/push")]).toEqual([false, false, false]);

    const app = phoneApp(), fake = new FakeAccountService();
    const phone = await signedIn(fake, "phone"), laptop = await signedIn(fake, "laptop"), pc = await listedPc(laptop, "p620");
    await syncAccountDoorbell(phone);
    expect(app.calls.find((c) => c.method === "subscribeAccount")?.options).toEqual({ applicationServerKey: "BFakeVapidPublicKeyForTests" });
    expect(app.methods()).not.toContain("requestPermissions");
    await laptop.postAdmission(pc, "Tablet", (await newKey()).public_spki);
    expect(fake.rings().map((r) => r.endpoint)).toEqual([ENDPOINT]);
    await syncAccountDoorbell(phone);
    expect(fake.requests.filter((r) => r === "PUT /v1/push")).toHaveLength(1);
    await phone.signOut();
    expect(fake.requests).toContain("DELETE /v1/push");
    await syncAccountDoorbell(phone);
    expect(app.methods()).toContain("unsubscribeAccount");
    await laptop.postAdmission(pc, "Other tablet", (await newKey()).public_spki);
    expect(fake.rings()).toHaveLength(1);

    const f2 = new FakeAccountService(), st2 = await signedInStore(f2, "phone"), p2 = new AccountService({ store: st2, fetch: f2.fetch, lock: memoryLock() });
    await syncAccountDoorbell(p2);
    const gen = await st2.get("generation");
    await p2.signOutEverywhere();
    expect(f2.requests.filter((r) => r.endsWith("/v1/push") || r.endsWith("/v1/signout/all"))).toEqual(["PUT /v1/push", "DELETE /v1/push", "POST /v1/signout/all"]);
    expect([await st2.get("session"), await st2.get("doorbell")]).toEqual([undefined, undefined]);
    expect(await st2.get("generation")).not.toBe(gen);
  });

  it.each(["link", "again"] as const)("goes with a sign-in replaced via %s, ringing once and stopping on sign-out", async (replace) => {
    phoneApp();
    const fake = new FakeAccountService(), store = await signedInStore(fake, "phone");
    const phone = new AccountService({ store, fetch: fake.fetch, lock: memoryLock() }), laptop = await signedIn(fake, "laptop"), pc = await listedPc(laptop, "p620");
    await syncAccountDoorbell(phone);
    const before = (await store.get("session"))!, generation = (await store.get("generation"))!;
    const after = { ...before, access_token: fake.issueToken(ACCOUNT), refresh_token: `r-phone-${replace}`, sign_in_id: replace, sign_in_generation: generation };
    if (replace === "link") await phone.installMethodLink({ generation, session: before }, after);
    else expect(await AccountService.storeSignIn(store, after, { wanted: (c) => c !== undefined && sameSignIn(c, before), replacing: before, fetch: fake.fetch })).toBe(true);
    await syncAccountDoorbell(phone);
    await laptop.postAdmission(pc, "Tablet", (await newKey()).public_spki);
    expect(fake.rings()).toHaveLength(1);
    await phone.signOut();
    await laptop.postAdmission(pc, "Other tablet", (await newKey()).public_spki);
    expect(fake.rings()).toHaveLength(1);
  });

  it("coordinates in-flight PUT with self-removal, retries refused DELETE, and cleans up on mid-PUT sign-out", async () => {
    phoneApp();
    const f1 = new FakeAccountService(), st1 = await signedInStore(f1, "phone"), rec1 = await selfRemoveRecord();
    const putArrived = Promise.withResolvers<void>(), releasePut = Promise.withResolvers<void>(), calls: string[] = [];
    const p1 = new AccountService({ store: st1, fetch: async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/v1/push" && init?.method === "PUT") { putArrived.resolve(); await releasePut.promise; }
      calls.push(`${init?.method ?? "GET"} ${path}`);
      return path === "/v1/devices/remove" ? Response.json({ id: rec1.id }) : f1.fetch(input, init);
    } });
    const syncing = syncAccountDoorbell(p1);
    await putArrived.promise;
    const removing = p1.removeRegisteredDevice(rec1);
    try { await until(async () => await st1.get("doorbell") === undefined, "pending doorbell taken"); expect(calls).toEqual(["GET /v1/push/key"]); }
    finally { releasePut.resolve(); await Promise.all([syncing, removing]); }
    expect([calls.slice(1), await st1.get("session"), await st1.get("doorbell")]).toEqual([["PUT /v1/push", "DELETE /v1/push", "POST /v1/devices/remove"], undefined, undefined]);

    // refused DELETE leaves session and retries
    const f2 = new FakeAccountService(), st2 = await signedInStore(f2, "phone"), rec2 = await selfRemoveRecord(), writes: string[] = [];
    const p2 = new AccountService({ store: st2, fetch: async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (init?.method === "DELETE" || path === "/v1/devices/remove") writes.push(path);
      if (path === "/v1/push" && init?.method === "DELETE" && writes.length === 1) return Response.json({}, { status: 503 });
      return path === "/v1/devices/remove" ? Response.json({ id: rec2.id }) : f2.fetch(input, init);
    } });
    await syncAccountDoorbell(p2);
    await expect(p2.removeRegisteredDevice(rec2)).rejects.toMatchObject({ status: 503 });
    expect([await p2.session(), await st2.get("doorbell")]).toMatchObject([{ account: ACCOUNT }, { endpoint: ENDPOINT, confirmed: false }]);
    await p2.removeRegisteredDevice(rec2);
    expect([writes, await st2.get("session")]).toEqual([["/v1/push", "/v1/push", "/v1/devices/remove"], undefined]);

    // sign-out during PUT deletes subscription
    const f3 = new FakeAccountService(), answered = Promise.withResolvers<void>();
    let landed = false;
    const p3 = new AccountService({ store: await signedInStore(f3, "phone"), lock: memoryLock(), fetch: async (input, init) => {
      const res = await f3.fetch(input, init);
      if (init?.method === "PUT" && new URL(String(input)).pathname === "/v1/push") { landed = true; await answered.promise; }
      return res;
    } });
    const laptop = await signedIn(f3, "laptop"), pc = await listedPc(laptop, "p620");
    const s3 = syncAccountDoorbell(p3);
    await until(() => landed, "PUT at service");
    const out = p3.signOut();
    answered.resolve();
    await Promise.all([s3.catch(() => undefined), out]);
    expect(f3.requests.filter((r) => r.endsWith("/v1/push") || r.endsWith("/v1/signout"))).toEqual(["PUT /v1/push", "DELETE /v1/push", "POST /v1/signout"]);
    await laptop.postAdmission(pc, "Tablet", (await newKey()).public_spki);
    expect(f3.rings()).toEqual([]);
  });
});

describe("a tapped ring", () => {
  async function ringWorld(clockFn?: () => number) {
    const app = phoneApp(), fake = new FakeAccountService(clockFn);
    const phone = await signedIn(fake, "phone"), laptop = await signedIn(fake, "laptop"), paired = await listedPc(laptop, "p620");
    await laptop.postAdmission(paired, "Tablet", (await newKey()).public_spki);
    return { app, fake, phone, laptop, paired };
  }

  it("opens the paired PC with a waiting join, skips already-open or expired joins, keeps ring during/after failure, and consumes empty reads", async () => {
    let clock = Date.now();
    const { app, phone, laptop, paired } = await ringWorld(() => clock);
    const elsewhere = await listedPc(laptop, "office");
    clock += 1_000;
    await laptop.postAdmission(elsewhere, "Tablet", (await newKey()).public_spki);
    const opened: string[] = [];
    const answer = (here: string | null) => answerAccountRing({ service: phone, devices: async () => [{ server_id: paired }], here: () => here, open: (id) => opened.push(id), now: () => clock });
    await answer(null); expect(opened).toEqual([]);
    app.tap(); await answer(null); expect(opened).toEqual([paired]);
    app.tap(); await answer(paired); expect(opened).toEqual([paired]);
    clock += PAIR_APPROVAL_MS;
    app.tap(); await answer(null); expect(opened).toEqual([paired]);

    // stays ringing while deciding and across failed device reads; empty read consumes it
    const w2 = await ringWorld(), devices = Promise.withResolvers<readonly { server_id: string }[]>(), o2: string[] = [];
    let read = false, told = 0, reachable = false;
    w2.app.tap();
    const answering = answerAccountRing({ service: w2.phone, devices: () => { read = true; return devices.promise; }, here: () => null, open: (id) => o2.push(id), ringing: () => { told++; } });
    await until(() => read, "read devices");
    expect([w2.app.ringing(), told]).toEqual([true, 1]);
    devices.resolve([{ server_id: w2.paired }]);
    await answering;
    expect([o2, w2.app.ringing()]).toEqual([[w2.paired], false]);

    const retry = () => answerAccountRing({ service: w2.phone, devices: async () => { if (!reachable) throw new Error("store down"); return [{ server_id: w2.paired }]; }, here: () => null, open: (id) => o2.push(id) });
    w2.app.tap();
    await expect(retry()).rejects.toThrow("store down");
    expect(w2.app.ringing()).toBe(true);
    reachable = true; await retry();
    expect([o2, w2.app.ringing()]).toEqual([[w2.paired, w2.paired], false]);
    w2.app.tap();
    await answerAccountRing({ service: w2.phone, devices: async () => [], here: () => null, open: (id) => o2.push(id) });
    expect([o2.length, w2.app.ringing()]).toEqual([2, false]);
  });
});
