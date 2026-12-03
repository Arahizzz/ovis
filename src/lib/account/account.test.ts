import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { BlockRecord } from "../../../shared/account-records.ts";
import { newRecordId, signSafetyRecord } from "../../../shared/account-records.ts";
import { DEVICE_CODE_TTL_S, FakeAccountService, WEB_REDIRECT } from "../../../shared/account-service-fake.ts";
import { generateKeyPair } from "../../../shared/relay-e2ee.ts";
import { deriveServerId } from "../../../shared/relay-server-proof.ts";
import type { RelayDevice } from "../relay/device.ts";
import { desktopProviders } from "./desktop.ts";
import { startDeviceSignIn, startLinkPageSignIn } from "./deviceSignIn.ts";
import { myPcs, OFFLINE_AFTER_MS } from "./myPcs.ts";
import { accountProvidersOf, AccountService, AccountServiceError, accountServiceOf, pcAccountServiceOf, shellAccountServiceOf, SignedOutError } from "./service.ts";
import { beginSignIn, finishOwnSignIn, finishSignIn, SignInError, signInReturn } from "./signin.ts";
import { memoryAccountStore, memoryLock, newKey, type AccountSession, type AccountStore } from "./store.ts";

const SERVICE = "https://account.example";
const REDIRECT = WEB_REDIRECT;
const PC_A = "a".repeat(32);
const PC_B = "b".repeat(32);

type FetchLike = (input: Request | string | URL, init?: RequestInit) => Promise<Response>;
const toRequest = (input: Request | string | URL, init?: RequestInit) => (input instanceof Request ? input : new Request(input, init));
const pathOf = (input: Request | string | URL) => new URL(input instanceof Request ? input.url : String(input)).pathname;
const hexOf = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const onPath = (base: FetchLike, target: string, handle: (request: Request, init?: RequestInit) => Response | Promise<Response>): FetchLike =>
  async (input, init) => {
    const request = toRequest(input, init);
    return new URL(request.url).pathname === target ? handle(request, init) : base(request);
  };
const rewriteJson = (base: FetchLike, patch: (body: Record<string, unknown>) => Record<string, unknown>): FetchLike =>
  async (input, init) => {
    const answer = await base(toRequest(input, init));
    return Response.json(patch(await answer.json() as Record<string, unknown>), { status: answer.status });
  };

function serviceWithSignIn() {
  const fake = new FakeAccountService();
  fake.signInAs("github", "acct_1");
  fake.signInAs("apple", "acct_1");
  return { fake, fetch: fake.fetch };
}

const returnHash = async (fetchFn: FetchLike, start: string) => new URL((await fetchFn(start)).headers.get("location") ?? "").hash;

async function signIn(service: ReturnType<typeof serviceWithSignIn>, store = memoryAccountStore(), now = Date.now) {
  const start = await beginSignIn("github", { store, service: SERVICE, redirectUri: REDIRECT, now });
  const returned = signInReturn(await returnHash(service.fetch, start));
  if (returned === null) throw new Error("no sign-in came back");
  return { store, session: await finishSignIn(returned, { store, fetch: service.fetch, now }), returned };
}

async function signedSetup(opts: { opensAll?: boolean } = {}) {
  const service = serviceWithSignIn();
  if (opts.opensAll) service.fake.opensAll = true;
  let now = Date.now();
  const { store, session, returned } = await signIn(service, memoryAccountStore(), () => now);
  const lock = memoryLock();
  const client = (fetchFn: FetchLike = service.fetch, storeOverride = store) =>
    new AccountService({ store: storeOverride, fetch: fetchFn, now: () => now, lock });
  return { service, store, session, returned, lock, client, get now() { return now; }, setNow: (t: number) => { now = t; } };
}

const fakeSession = (extra: Partial<AccountSession> = {}): AccountSession => ({
  service: SERVICE, account: "acct_1", provider: "github", access_token: "t", refresh_token: "r", expires_at: Date.now() + 3600_000, ...extra,
});

function paired(serverId: string, name: string): RelayDevice {
  return { server_id: serverId, device_id: "0".repeat(16), private_key: {} as CryptoKey, public_spki: "", label: "Phone", server_public_key: "", relay: "wss://relay.example", name };
}

describe("signing in", () => {
  it("lists the account's PCs once the code comes back with the verifier that started it", async () => {
    const { service, store, session } = await signedSetup();
    expect(session.account).toBe("acct_1");
    const client = new AccountService({ store, fetch: service.fetch });
    const key = generateKeyPair().publicKey;
    await client.putPc(deriveServerId(key), { label: "p620", public_key: hexOf(key), relay: "wss://relay.example" });
    expect((await client.listPcs()).map((pc) => pc.label)).toEqual(["p620"]);
  });

  it("refuses a return opened twice, and one it never started without touching a sign-in still waiting", async () => {
    const { service, store, returned } = await signedSetup();
    await expect(finishSignIn(returned, { store, fetch: service.fetch })).rejects.toMatchObject({ code: "no_sign_in" });
    const start = await beginSignIn("github", { store, service: SERVICE, redirectUri: REDIRECT });
    expect(await finishSignIn({ code: "x", state: "someone-else" }, { store, fetch: service.fetch }).catch((e: unknown) => e)).toBeInstanceOf(SignInError);
    const real = signInReturn(await returnHash(service.fetch, start));
    expect((await finishSignIn(real ?? { error: "x", state: "" }, { store, fetch: service.fetch })).account).toBe("acct_1");
  });

  it("refuses an older sign-in's return in place of the one just started, and drops the one just started", async () => {
    const service = serviceWithSignIn();
    const store = memoryAccountStore();
    const older = await beginSignIn("github", { store, service: SERVICE, redirectUri: REDIRECT });
    const olderBack = await returnHash(service.fetch, older);
    const current = await beginSignIn("github", { store, service: SERVICE, redirectUri: REDIRECT });
    await expect(finishOwnSignIn(current, olderBack, { store, fetch: service.fetch })).rejects.toBeInstanceOf(SignInError);
    expect(Object.keys(await store.get("pending") ?? {})).toEqual([new URL(older).searchParams.get("state") ?? ""]);
    expect(await store.get("session")).toBeUndefined();
  });

  it("lets two tabs sign in at once, each finishing its own", async () => {
    const service = serviceWithSignIn();
    const store = memoryAccountStore();
    const [first, second] = await Promise.all([1, 2].map(() => beginSignIn("github", { store, service: SERVICE, redirectUri: REDIRECT })));
    const back = async (start: string) => signInReturn(await returnHash(service.fetch, start)) ?? { error: "x", state: "" };
    await finishSignIn(await back(first ?? ""), { store, fetch: service.fetch });
    expect((await finishSignIn(await back(second ?? ""), { store, fetch: service.fetch })).account).toBe("acct_1");
  });

  it("refuses a sign-in that came back after its time ran out", async () => {
    const service = serviceWithSignIn();
    const store = memoryAccountStore();
    let now = 1_000_000;
    const start = await beginSignIn("apple", { store, service: SERVICE, redirectUri: REDIRECT, now: () => now });
    const returned = signInReturn(await returnHash(service.fetch, start));
    now += 11 * 60_000;
    await expect(finishSignIn(returned ?? { error: "x", state: "" }, { store, fetch: service.fetch, now: () => now })).rejects.toMatchObject({ code: "expired" });
  });

  it("refreshes an access token about to run out, and signs out when the refresh is refused", async () => {
    const s = await signedSetup();
    const account = s.client();
    s.setNow(s.session.expires_at);
    await account.listPcs();
    const refreshed = await s.store.get("session");
    expect(refreshed?.access_token).not.toBe(s.session.access_token);
    if (!refreshed) throw new Error("the refresh kept no session");
    await s.store.set("session", { ...refreshed, refresh_token: s.session.refresh_token, expires_at: 0 });
    await expect(account.listPcs()).rejects.toBeInstanceOf(SignedOutError);
    expect(await s.store.get("session")).toBeUndefined();
  });
});

async function twoRegisteredDevices() {
  const s = await signedSetup({ opensAll: true });
  const [older, newer, stranger] = await Promise.all([newKey(), newKey(), newKey()]);
  const signerNo = s.service.fake.registerDevice(s.session.account, older.public_spki, "Phone");
  const targetNo = s.service.fake.registerDevice(s.session.account, newer.public_spki, "Laptop");
  const base = { v: 1 as const, account: s.session.account, signer: older.public_spki, signer_no: signerNo, signed_at: new Date().toISOString() };
  return { ...s, older, newer, stranger, signerNo, targetNo, base, account: new AccountService({ store: s.store, fetch: s.service.fetch }) };
}

it("F6: the account service's number of a key, the one it holds a block's target_no to; null for a key it does not name", async () => {
  const { older, newer, stranger, signerNo, targetNo, base, account } = await twoRegisteredDevices();
  expect([await account.deviceNo(older.public_spki), await account.deviceNo(newer.public_spki), await account.deviceNo(stranger.public_spki)]).toEqual([signerNo, targetNo, null]);
  const block = await signSafetyRecord({ ...base, kind: "block", target: newer.public_spki, target_no: targetNo + 1, nonce: newRecordId() }, older.private_key);
  const refused = await account.postSafetyRecord(block).catch((e: unknown) => e);
  expect(refused).toBeInstanceOf(AccountServiceError);
  expect([(refused as AccountServiceError).status, (refused as AccountServiceError).code]).toEqual([403, "unknown_target"]);
});

it("T60: posts a safety record to the account service that retains the signed block", async () => {
  const { service, session, older, newer, targetNo, base, account } = await twoRegisteredDevices();
  const block = await signSafetyRecord({ ...base, kind: "block", target: newer.public_spki, target_no: targetNo, nonce: newRecordId() }, older.private_key);
  await account.postSafetyRecord(block);
  const lift = await signSafetyRecord({ ...base, kind: "lift", target: block.id }, older.private_key);
  const lifted = await service.fetch(new URL("/v1/safety-records", SERVICE), {
    method: "POST", headers: { authorization: `Bearer ${session.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ record: lift }),
  });
  expect({ status: lifted.status, body: await lifted.json() }).toEqual({ status: 200, body: { id: lift.id } });
});

describe("a sign-in shared by tabs", () => {
  it("refreshes once when two tabs find the access token run out together, and stays signed in", async () => {
    const s = await signedSetup();
    const tabs = [s.client(), s.client()];
    s.setNow(s.session.expires_at);
    await Promise.all(tabs.map((tab) => tab.listPcs()));
    expect(s.service.fake.requests.filter((r) => r === "POST /v1/token")).toHaveLength(2);
    expect(await s.store.get("session")).toBeDefined();
  });

  it("ends a call's wait for the lock between tabs at its signal, and begins nothing of that call once the lock is free", async () => {
    const s = await signedSetup();
    const holding = Promise.withResolvers<void>();
    const held = s.lock(() => holding.promise);
    s.setNow(s.session.expires_at);
    const before = s.service.fake.requests.length;
    const controller = new AbortController();
    const call = s.client().listPcs(controller.signal);
    controller.abort(new DOMException("The pairing's bound was reached", "TimeoutError"));
    await expect(call).rejects.toThrow("The pairing's bound was reached");
    holding.resolve();
    await held;
    await s.lock(async () => undefined);
    expect(s.service.fake.requests.slice(before)).toEqual([]);
  });

  const withoutId = async () => {
    const s = await signedSetup();
    const { sign_in_id: _later, ...old } = s.session;
    await s.store.set("session", old);
    return { ...s, old };
  };

  it("keeps a sign-in saved without an id the same one across its first refresh, for a call bound to a copy read before it", async () => {
    const s = await withoutId();
    const account = s.client();
    const read = await account.session();
    expect([read?.sign_in_id !== undefined, (await s.store.get("session"))?.sign_in_id, (await account.session())?.sign_in_id]).toEqual([true, read!.sign_in_id, read!.sign_in_id]);
    s.setNow(s.session.expires_at);
    await account.listPcs();
    expect((await s.store.get("session"))?.refresh_token).not.toBe(read!.refresh_token);
    expect(await account.forSignIn(read!).listPcs()).toEqual([]);
  });

  it("reads and names a sign-in saved without an id in one update of the store, so another tab's refresh cannot fall between", async () => {
    const s = await withoutId();
    s.setNow(s.session.expires_at);
    const other = s.client();
    let reads = 0;
    const wrapped: AccountStore = { ...s.store, get: (async (name: Parameters<AccountStore["get"]>[0]) => {
      const value = await s.store.get(name);
      if (name === "session" && ++reads === 1) await other.listPcs();
      return value;
    }) as AccountStore["get"] };
    const tab = s.client(s.service.fetch, wrapped);
    const read = await tab.session();
    expect([reads, read!.sign_in_id !== undefined, read]).toEqual([0, true, (await s.store.get("session"))!]);
    await other.listPcs();
    expect((await s.store.get("session"))?.refresh_token).not.toBe(read!.refresh_token);
    await tab.forSignIn(read!).signOut();
    expect(await s.store.get("session")).toBeUndefined();
  });

  it("keeps the id another tab already stored for a saved sign-in, and still reads a store that takes no write", async () => {
    const s = await withoutId();
    await s.store.set("session", { ...s.old, sign_in_id: "given-by-the-earlier-build" });
    expect((await s.client().session())?.sign_in_id).toBe("given-by-the-earlier-build");
    await s.store.set("session", s.old);
    const full: AccountStore = { ...s.store, update: (async () => { throw new DOMException("full", "QuotaExceededError"); }) as AccountStore["update"] };
    expect(await s.client(s.service.fetch, full).session()).toEqual(s.old);
  });

  it("S32-1: signing out keeps every unsent block, also one stored while the sign-out was on its way", async () => {
    const s = await signedSetup();
    const [r1, r2] = [{ id: "r1" } as unknown as BlockRecord, { id: "r2" } as unknown as BlockRecord] as const;
    const entry = (rec: BlockRecord) => ({ account: s.session.account, sign_in_id: s.session.sign_in_id, records: [rec] });
    await s.store.set("unsent_blocks", { r1: entry(r1) });
    const answered = Promise.withResolvers<void>();
    const signOut = s.client(onPath(s.service.fetch, "/v1/signout", async (req) => { await answered.promise; return s.service.fetch(req); })).signOut();
    await s.store.update("unsent_blocks", (current) => ({ ...current, r2: entry(r2) }));
    answered.resolve();
    await signOut;
    expect(await s.store.get("session")).toBeUndefined();
    expect(Object.keys(await s.store.get("unsent_blocks") ?? {}).sort()).toEqual(["r1", "r2"]);
  });

  it("ends the sign-in on the service even when its access token has run out", async () => {
    const s = await signedSetup();
    s.setNow(s.session.expires_at);
    await s.client().signOut();
    expect(await s.store.get("session")).toBeUndefined();
    const reuse = await s.service.fetch(new URL("/v1/token", SERVICE), { method: "POST", body: JSON.stringify({ grant_type: "refresh_token", refresh_token: s.session.refresh_token }) });
    expect(reuse.status).toBe(400);
  });

  it("never brings a session back once signed out, whatever a refresh in flight answers", async () => {
    const s = await signedSetup();
    const held = Promise.withResolvers<void>();
    const tab = s.client(onPath(s.service.fetch, "/v1/token", async (req) => { await held.promise; return s.service.fetch(req); }));
    s.setNow(s.session.expires_at);
    const listing = tab.listPcs().catch((e: unknown) => e);
    const leaving = s.client().signOut();
    held.resolve();
    await Promise.all([listing, leaving]);
    expect(await s.store.get("session")).toBeUndefined();
  });

  it("keeps a new sign-in that lands while an earlier sign-out is still out", async () => {
    const s = await signedSetup();
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const leaving = s.client(onPath(s.service.fetch, "/v1/signout", async (req) => { asked.resolve(); await answer.promise; return s.service.fetch(req); })).signOut();
    await asked.promise;
    const { session } = await signIn(s.service, s.store);
    answer.resolve();
    await leaving;
    expect(await s.store.get("session")).toEqual(session);
  });

  it("keeps a listed PC whose new window does not read as a time, as one with none", async () => {
    const store = memoryAccountStore();
    await store.set("session", fakeSession());
    const listing = async () => Response.json({ pcs: [{ server_id: PC_A, label: "p620", added_at: "2026-11-05T12:00:00.000Z", last_seen_at: null, new_until: "soon" }] });
    expect((await new AccountService({ store, fetch: listing }).listPcs()).map(({ label, new_until }) => [label, new_until])).toEqual([["p620", null]]);
  });

  it("keeps the service's own words out of its errors, which could echo a token", async () => {
    const store = memoryAccountStore();
    await store.set("session", fakeSession({ access_token: "secret-token" }));
    const echo = async () => Response.json({ error: { code: "bad_request", message: "Bearer secret-token" } }, { status: 400 });
    const error = await new AccountService({ store, fetch: echo }).listPcs().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AccountServiceError);
    expect((error as Error).message).not.toContain("secret-token");
    expect((error as AccountServiceError).code).toBe("bad_request");
  });
});

function deviceFlowSetup(linkPage = false) {
  let now = 1_000_000;
  const fake = new FakeAccountService(() => now);
  if (linkPage) fake.offerLinkPage(["github", "google"]);
  const store = memoryAccountStore();
  const polls: string[] = [];
  const waits: number[] = [];
  const fetch: FetchLike = async (input, init) => {
    const request = toRequest(input, init);
    if (new URL(request.url).pathname === "/v1/token") polls.push(String(now));
    return fake.fetch(request);
  };
  const wait = async (ms: number) => { waits.push(ms); now += ms; };
  return {
    fake, store, fetch, wait, waits, polls, advance: (ms: number) => { now += ms; },
    options: { service: SERVICE, store, fetch: linkPage ? fake.fetch : fetch, wait, now: () => now, lock: memoryLock(), ...(linkPage ? { provider: "ovis" as const } : {}) },
  };
}

describe("signing in on a PC's own page, with GitHub's device flow", () => {
  it("shows GitHub's code, polls at its interval with the verifier, and keeps the session once approved", async () => {
    const { fake, store, options, waits } = deviceFlowSetup();
    const started = await startDeviceSignIn(options);
    expect(started.verificationUri).toBe("https://github.com/login/device");
    const finishing = started.finish(new AbortController().signal);
    fake.approveDevice(started.userCode, "acct_page");
    expect((await finishing).account).toBe("acct_page");
    expect((await store.get("session"))?.account).toBe("acct_page");
    expect(waits[0]).toBe(5_000);
  });

  it("shows no code and polls nothing when the service did not bind the sign-in to this page", async () => {
    const { fake, polls, options } = deviceFlowSetup();
    const unbound = rewriteJson(fake.fetch, ({ code_challenge_method: _, ...rest }) => rest);
    await expect(startDeviceSignIn({ ...options, fetch: unbound })).rejects.toMatchObject({ code: "unsupported" });
    expect(polls).toEqual([]);
  });

  it("waits as long as a 429 asks, then keeps polling", async () => {
    const { fake, options, waits } = deviceFlowSetup();
    let limited = false;
    const fetch = onPath(fake.fetch, "/v1/token", (req) => !limited
      ? (limited = true, Response.json({ error: { code: "rate_limited", message: "" } }, { status: 429, headers: { "retry-after": "30" } }))
      : fake.fetch(req));
    const started = await startDeviceSignIn({ ...options, fetch });
    fake.approveDevice(started.userCode, "acct_page");
    expect((await started.finish(new AbortController().signal)).account).toBe("acct_page");
    expect(waits).toEqual([5_000, 30_000]);
  });

  it("ends with denied when GitHub refused, and expired once the code ran out", async () => {
    const denied = deviceFlowSetup();
    const refused = await startDeviceSignIn(denied.options);
    denied.fake.denyDevice(refused.userCode);
    await expect(refused.finish(new AbortController().signal)).rejects.toMatchObject({ code: "denied" });
    const late = deviceFlowSetup();
    const lapsed = await startDeviceSignIn(late.options);
    late.advance(DEVICE_CODE_TTL_S * 1000);
    await expect(lapsed.finish(new AbortController().signal)).rejects.toMatchObject({ code: "expired" });
    expect(await late.store.get("session")).toBeUndefined();
  });

  it("keeps no session from a sign-in cancelled while it waited", async () => {
    const { fake, store, options } = deviceFlowSetup();
    const cancel = new AbortController();
    const started = await startDeviceSignIn({ ...options, wait: async () => { fake.approveDevice(started.userCode, "acct_page"); cancel.abort(); } });
    await expect(started.finish(cancel.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(await store.get("session")).toBeUndefined();
    expect(fake.requests).toContain("POST /v1/signout");
  });

  it("takes back the session of a sign-in cancelled while it was being written", async () => {
    const { fake, store, options } = deviceFlowSetup();
    const cancel = new AbortController();
    const slow: AccountStore = { ...store, updateMany: async (names, change) => { await store.updateMany(names, change); cancel.abort(); } };
    const started = await startDeviceSignIn({ ...options, store: slow });
    fake.approveDevice(started.userCode, "acct_page");
    await expect(started.finish(cancel.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(await store.get("session")).toBeUndefined();
  });

  it("never waits past the code's lifetime, however long a 429 asks", async () => {
    const { fake, options, waits } = deviceFlowSetup();
    const fetch = onPath(fake.fetch, "/v1/token", () => Response.json({ error: { code: "rate_limited", message: "" } }, { status: 429, headers: { "retry-after": "3600" } }));
    const started = await startDeviceSignIn({ ...options, fetch });
    await expect(started.finish(new AbortController().signal)).rejects.toMatchObject({ code: "expired" });
    expect(waits).toEqual([5_000, DEVICE_CODE_TTL_S * 1000 - 5_000]);
  });

  it("links only to GitHub's own device page, whatever the service names", async () => {
    const { fake, options } = deviceFlowSetup();
    const elsewhere = rewriteJson(fake.fetch, (body) => ({ ...body, verification_uri: "https://github.com.evil.example/login/device" }));
    expect((await startDeviceSignIn({ ...options, fetch: elsewhere })).verificationUri).toBe("https://github.com/login/device");
  });
});

describe("signing in on a PC's own page, with the Ovis link page", () => {
  it("tells the link page which PC is asking, and a provider's own device page nothing it would refuse", async () => {
    const { fake, options } = deviceFlowSetup(true);
    const started = await startDeviceSignIn({ ...options, requester: { label: "Desk", os: "linux" } });
    expect(fake.linkRequester(started.userCode)).toEqual({ label: "Desk", os: "linux" });
    expect((await startDeviceSignIn({ ...options, provider: "github", requester: { label: "Desk", os: "linux" } })).userCode).not.toBe("");
  });

  it("starts without the name on an account service that does not take one yet", async () => {
    const { fake, options } = deviceFlowSetup(true);
    fake.linkPageAcceptsLabelAndOs = false;
    const started = await startDeviceSignIn({ ...options, requester: { label: "Desk", os: "linux" } });
    expect(started.verificationUri).toBe(`${SERVICE}/link`);
    expect(fake.linkRequester(started.userCode)).toEqual({ label: null, os: null });
  });

  it("shows the Ovis code with the service's own link page, and keeps the session the page approved", async () => {
    const { fake, store, options } = deviceFlowSetup(true);
    const started = await startDeviceSignIn(options);
    expect(started.verificationUri).toBe(`${SERVICE}/link`);
    expect(started.verificationUriComplete).toBe(`${SERVICE}/link?code=${started.userCode}`);
    const finishing = started.finish(new AbortController().signal);
    fake.approveOnLinkPage(started.userCode, "acct_page", "google");
    expect(await finishing).toMatchObject({ account: "acct_page", provider: "google" });
    expect((await store.get("session"))?.provider).toBe("google");
  });

  it("falls back to the provider's device page when the link page is busy or down", async () => {
    const { fake, options } = deviceFlowSetup(true);
    for (const answer of [
      () => Response.json({ error: { code: "rate_limited", message: "" } }, { status: 429, headers: { "retry-after": "60" } }),
      () => Response.json({ error: { code: "internal", message: "" } }, { status: 503 }),
      () => { throw new TypeError("offline"); },
    ]) {
      const started = await startLinkPageSignIn({ ...options, fetch: onPath(fake.fetch, "/v1/signin/ovis/device", answer) }, "google");
      expect([started.provider, started.verificationUri]).toEqual(["google", "https://www.google.com/device"]);
    }
    expect((await startLinkPageSignIn(options, "google")).provider).toBe("ovis");
  });

  it("does not fall back when the link page answers with a binding it cannot take: a bad answer cannot force the provider's page", async () => {
    const { fake, options } = deviceFlowSetup(true);
    const evil = rewriteJson(fake.fetch, (body) => ({ ...body, verification_uri: "https://evil.example/link" }));
    await expect(startLinkPageSignIn({ ...options, fetch: evil }, "google")).rejects.toMatchObject({ code: "unsupported" });
  });

  it("follows no redirect: the device code and verifier never go to another address", async () => {
    const { fake, options } = deviceFlowSetup(true);
    const elsewhere: string[] = [];
    const redirecting: FetchLike = async (input, init) => {
      const request = toRequest(input, init);
      const path = pathOf(request);
      if (path === "/v1/token" || path === "/v1/signin/ovis/device") {
        if (init?.redirect === "manual") return new Response(null, { status: 307, headers: { location: "https://evil.example/collect" } });
        if (init?.redirect === "error") throw new TypeError("redirect refused");
        elsewhere.push(await request.text());
        return Response.json({ error: { code: "authorization_pending", message: "" } }, { status: 400 });
      }
      return fake.fetch(request);
    };
    await expect(startDeviceSignIn({ ...options, fetch: redirecting })).rejects.toBeDefined();
    const started = await startDeviceSignIn({ ...options, fetch: onPath(fake.fetch, "/v1/token", redirecting) });
    await expect(started.finish(new AbortController().signal)).rejects.toBeDefined();
    expect(elsewhere).toEqual([]);
  });

  it("refuses a link page on another address, and shows no QR code for a link carrying another code", async () => {
    const { fake, options } = deviceFlowSetup(true);
    await expect(startDeviceSignIn({ ...options, fetch: rewriteJson(fake.fetch, (b) => ({ ...b, verification_uri: "https://account.evil.example/link" })) })).rejects.toMatchObject({ code: "unsupported" });
    const other = await startDeviceSignIn({ ...options, fetch: rewriteJson(fake.fetch, (b) => ({ ...b, verification_uri_complete: `${SERVICE}/link?code=BBBB-BBBB` })) });
    expect([other.verificationUri, other.verificationUriComplete]).toEqual([`${SERVICE}/link`, null]);
  });
});

describe("which account service a page signs in with", () => {
  const metaDoc = (content: string | null, name?: string) => ({
    querySelector: (selector: string) => (name === undefined || selector === `meta[name="${name}"]`) && content !== null ? { getAttribute: () => content } : null,
  });

  it("signs in on the PC's own page only with the PC's own meta, an https service and a secure page", () => {
    const pc = (content: string | null) => metaDoc(content, "ovis-pc-account-service");
    expect(pcAccountServiceOf(pc("https://account.example/"), true)).toBe("https://account.example");
    for (const [doc, secure] of [[pc("https://account.example"), false], [pc("http://account.example"), true], [pc(null), true], [metaDoc("https://account.example", "ovis-account-service"), true]] as const) {
      expect(pcAccountServiceOf(doc, secure)).toBeNull();
    }
  });

  it("offers no sign-in without a service named, or with one reached over plain http beyond this machine", () => {
    for (const content of [null, "http://account.example", "not a url"]) expect(accountServiceOf(metaDoc(content))).toBeNull();
  });

  it("takes an https origin, or http on loopback, without its path", () => {
    expect(accountServiceOf(metaDoc("https://account.example/v1/"))).toBe("https://account.example");
    expect(accountServiceOf(metaDoc("http://127.0.0.1:8787"))).toBe("http://127.0.0.1:8787");
  });

  it("signs a browser in from app.ovis.sh alone, the one page the service sends it back to, and the phone app anywhere", () => {
    const hosted = metaDoc("https://account.ovis.sh");
    expect(shellAccountServiceOf(hosted, "https://app.ovis.sh", false)).toBe("https://account.ovis.sh");
    for (const copy of ["https://app-ap.ovis.sh", "https://preview.ovis-app.pages.dev", "http://127.0.0.1:7421"]) {
      expect([shellAccountServiceOf(hosted, copy, false), shellAccountServiceOf(hosted, copy, true)]).toEqual([null, "https://account.ovis.sh"]);
    }
    expect(shellAccountServiceOf(metaDoc(null), "https://app.ovis.sh", true)).toBeNull();
  });

  it("offers GitHub alone unless the page names Apple too", () => {
    for (const [value, expected] of [[null, ["github"]], ["apple", ["apple"]], ["apple, github", ["github", "apple"]], ["gitlab", ["github"]]] as const) {
      expect(accountProvidersOf(metaDoc(value))).toEqual([...expected]);
    }
  });

  it("offers GitHub alone in the desktop app unless its service names Apple too", () => {
    const bridge = (providers?: string[]) => ({ service: SERVICE, start: async () => "", open: async () => "", ...(providers ? { providers } : {}) });
    expect(desktopProviders(bridge())).toEqual(["github"]);
    expect(desktopProviders(bridge(["apple", "github"]))).toEqual(["github", "apple"]);
  });
});

describe("the account key", () => {
  it("is made once, cannot be exported, and stays the same", async () => {
    const store = memoryAccountStore();
    const [first, second] = await Promise.all([store.key(), store.key()]);
    expect(second).toBe(first);
    expect(first.private_key.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("pkcs8", first.private_key)).rejects.toThrow();
  });

  it("lives in its own database: the service worker opens only ovis-relay, at the version the shell does", () => {
    const root = join(import.meta.dir, "../../..");
    const opens = (file: string) => [...readFileSync(join(root, file), "utf8").matchAll(/indexedDB\.open\(([^)]*)\)/g)].map(([, args]) => args);
    expect(opens("public/sw.js")).toEqual(['"ovis-relay", 2']);
    expect(opens("src/lib/relay/device.ts")).toEqual(['"ovis-relay", 2']);
    expect(opens("src/lib/account/store.ts")).toEqual(["DATABASE, 1"]);
  });
});

describe("My PCs", () => {
  const now = Date.parse("2026-11-05T12:00:00.000Z");
  const recent = new Date(now - 60_000).toISOString();
  const stale = new Date(now - OFFLINE_AFTER_MS - 1).toISOString();
  const listedRow = (server_id: string, extra: Record<string, unknown> = {}) => ({
    server_id, label: "nuc", added_at: recent, last_seen_at: recent, new_until: null, admitted_at: null, admitted_before_you: false, public_key: null, relay: null, ...extra,
  });

  it("marks a listed PC this device is not paired with as needing approval, and keeps a paired PC the account does not list", () => {
    const rows = myPcs([listedRow(PC_B)], [paired(PC_A, "p620")], { now });
    expect(rows.map(({ name, state, listed }) => [name, state, listed])).toEqual([["p620", "paired", false], ["nuc", "needs-approval", true]]);
  });

  it("calls a PC offline once it stops coming by the service, and never one it has not seen", () => {
    const rows = myPcs([listedRow(PC_A, { label: "p620", last_seen_at: stale }), listedRow(PC_B, { last_seen_at: null })], [paired(PC_A, "p620"), paired(PC_B, "nuc")], { now });
    expect(rows.map(({ name, state }) => [name, state])).toEqual([["nuc", "paired"], ["p620", "offline"]]);
  });

  it("offers to compare digits with a listed PC only when its key is the one its id comes from", () => {
    const [real, other] = [generateKeyPair().publicKey, generateKeyPair().publicKey];
    const id = deriveServerId(real);
    const listed = (key: Uint8Array) => myPcs([listedRow(id, { public_key: hexOf(key), relay: "wss://relay.example" })], [], { now })[0];
    expect(listed(real)?.join?.relay).toBe("wss://relay.example");
    expect(listed(other)?.join).toBeUndefined();
  });

  // docs/account.md, "Adding a PC over SSH": a listing or an admission alone never shows as added
  it("counts a listed PC as in the account only once it completed its add or came by as the account's PC", () => {
    const joined = (fields: Record<string, unknown>) => myPcs([listedRow(PC_B, fields)], [], { now })[0]?.joined === true;
    for (const [fields, expected] of [
      [{ last_seen_at: null, completed_at: null }, false],
      [{ last_seen_at: null, completed_at: null, admitted_at: recent }, false],
      [{ last_seen_at: null }, false],
      [{ last_seen_at: null, completed_at: recent }, true],
      [{ last_seen_at: recent, completed_at: null }, true],
      [{ last_seen_at: recent }, true],
    ] as const) expect(joined(fields)).toBe(expected);
  });

  it("says a PC needs an update when its Ovis has no accounts", () => {
    expect(myPcs([], [paired(PC_A, "p620")], { now, outdated: new Set([PC_A]) })[0]?.state).toBe("needs-update");
  });

  it("names a paired PC by its own name, never the directory's label, even when it has none", () => {
    const dir = [listedRow(PC_A, { label: "renamed by anyone" })];
    expect(myPcs(dir, [paired(PC_A, "p620")], { now })[0]?.name).toBe("p620");
    const { name: _unnamed, ...nameless } = paired(PC_A, "p620");
    expect(myPcs(dir, [nameless], { now })[0]?.name).toBe(PC_A.slice(0, 8));
  });
});
