import { describe, expect, it } from "bun:test";
import { FakeAccountService, WEB_REDIRECT } from "../../../shared/account-service-fake.ts";
import { withGlobals } from "../test-helpers.ts";
import { desktopSignIn, DesktopSignInNotWanted } from "./desktop.ts";
import { startDeviceSignIn } from "./deviceSignIn.ts";
import { AccountService, offeredProviders, parseAccountLimits, SignedOutError } from "./service.ts";
import { beginSignIn, finishSignIn, signInReturn } from "./signin.ts";
import { memoryAccountStore, memoryLock, type AccountProvider, type AccountStore } from "./store.ts";

const SERVICE = "https://account.example";

async function redirectSignIn(fake: FakeAccountService, provider: AccountProvider, store: AccountStore, link?: { linkToken: string; bearer?: string }) {
  const start = await beginSignIn(provider, { store, service: SERVICE, redirectUri: WEB_REDIRECT, ...(link ? { linkToken: link.linkToken } : {}) });
  const returned = signInReturn(new URL((await fake.fetch(start)).headers.get("location") ?? "").hash);
  if (returned === null) throw new Error("no sign-in came back");
  return finishSignIn(returned, { store, fetch: fake.fetch, ...(link?.bearer ? { bearer: link.bearer } : {}) });
}

async function linkToken(fake: FakeAccountService, bearer: string, provider: AccountProvider): Promise<string> {
  const answer = await fake.fetch(new Request(`${SERVICE}/v1/identities/link`, { method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body: JSON.stringify({ provider }) }));
  return (await answer.json() as { link_token: string }).link_token;
}

async function signedInEnv(opts: { account?: string; clock?: () => number } = {}) {
  const fake = new FakeAccountService(opts.clock);
  fake.signInAs("github", opts.account ?? "acct_1");
  const store = memoryAccountStore(), lock = memoryLock();
  const before = await redirectSignIn(fake, "github", store);
  const service = new AccountService({ store, fetch: fake.fetch, lock, now: opts.clock });
  const link = (provider: AccountProvider = "google") => service.addMethod(provider, (token, bearer) => redirectSignIn(fake, provider, store, { linkToken: token, bearer }));
  const pcsStatus = async (token?: string) => (await fake.fetch(new Request(`${SERVICE}/v1/pcs`, { headers: { authorization: `Bearer ${token}` } }))).status;
  return { fake, store, lock, before, service, link, pcsStatus };
}

describe("the sign-ins a service offers", () => {
  it("lists Google only when the service says it is set up for it, and filters the link page to those set up", async () => {
    const fake = new FakeAccountService();
    fake.offerSignIns(["github", "google"], ["github"]);
    expect(await offeredProviders(SERVICE, ["github"], { fetch: fake.fetch })).toEqual({ providers: ["github", "google"], listed: ["github", "google"], device: ["github"], page: [] });
    fake.offerLinkPage(["github", "google", "apple"]);
    expect((await offeredProviders(SERVICE, ["github"], { fetch: fake.fetch })).page).toEqual(["github", "google"]);
    fake.offerSignIns(["github"], ["github"]);
    expect(await offeredProviders(SERVICE, ["github"], { fetch: fake.fetch })).toEqual({ providers: ["github"], listed: ["github"], device: ["github"], page: [] });
  });

  it.each([
    ["404", ["github", "apple"], async () => new Response("", { status: 404 }), { providers: ["github", "apple"], listed: null, device: ["github"], page: [] }],
    ["offline", ["github"], async () => { throw new TypeError("offline"); }, { providers: ["github"], listed: null, device: ["github"], page: [] }],
    ["malformed", ["github"], async () => Response.json({ providers: ["gitlab"], device: "google" }), { providers: ["github"], listed: null, device: ["github"], page: [] }],
    ["empty", ["github"], async () => Response.json({ providers: [], device: [] }), { providers: ["github"], listed: [], device: ["github"], page: [] }],
  ] as [string, AccountProvider[], () => Promise<Response>, Awaited<ReturnType<typeof offeredProviders>>][])("keeps build list on %s response", async (_label, build, fetch, expected) => {
    expect(await offeredProviders(SERVICE, [...build], { fetch })).toEqual(expected);
  });
});

describe("signing in with Google", () => {
  it("signs in through redirect PKCE and device flow", async () => {
    const fake = new FakeAccountService();
    fake.signInAs("google", "acct_g");
    expect(await redirectSignIn(fake, "google", memoryAccountStore())).toMatchObject({ account: "acct_g", provider: "google" });
    const started = await startDeviceSignIn({ service: SERVICE, store: memoryAccountStore(), fetch: fake.fetch, provider: "google", wait: async () => undefined, lock: memoryLock() });
    expect(started.verificationUri).toBe("https://www.google.com/device");
    fake.approveDevice(started.userCode, "acct_g");
    expect(await started.finish(new AbortController().signal)).toMatchObject({ account: "acct_g", provider: "google" });
    expect(fake.requests).toContain("POST /v1/signin/google/device");
  });
});

describe("sign-in methods", () => {
  it("adds Google to the signed-in account on purpose, keeps the account, and ends the sign-in it replaced", async () => {
    const { fake, before, service, link, pcsStatus } = await signedInEnv();
    const after = await link("google");
    expect(after).toMatchObject({ account: "acct_1", provider: "google" });
    expect((await service.identities()).identities.map((i) => i.provider).sort()).toEqual(["github", "google"]);
    expect(fake.requests).toContain("POST /v1/signout");
    expect(await pcsStatus(before.access_token)).toBe(401);
  });

  it("never joins a Google identity another account already has, and leaves both accounts as they were", async () => {
    const { fake, store, service, link } = await signedInEnv();
    fake.signInAs("google", "acct_other");
    await redirectSignIn(fake, "google", memoryAccountStore());
    await expect(link("google")).rejects.toMatchObject({ code: "in_use" });
    expect([(await service.identities()).identities.map((i) => i.provider), (await store.get("session"))?.account]).toEqual([["github"], "acct_1"]);
  });

  it("removes a method while another remains, and refuses to remove the last one", async () => {
    const { service, link } = await signedInEnv();
    await link("google");
    await service.removeIdentity("github");
    const { identities, history } = await service.identities();
    expect(identities.map((i) => i.provider)).toEqual(["google"]);
    expect(history).toEqual([
      { kind: "remove", provider: "github", at: expect.any(String), device_no: null },
      { kind: "add", provider: "google", at: expect.any(String), device_no: null },
    ]);
    await expect(service.removeIdentity("google")).rejects.toMatchObject({ status: 409, code: "last_identity" });
  });

  it("links nothing until the link's own sign-in redeems the code, so another account or sign-in adds nobody", async () => {
    const { fake, before: attackerSession, service: attackerService } = await signedInEnv({ account: "acct_attacker" });
    const token = await linkToken(fake, attackerSession.access_token, "google");
    // victim without attacker token
    fake.signInAs("google", "acct_victim");
    await expect(redirectSignIn(fake, "google", memoryAccountStore(), { linkToken: token })).rejects.toMatchObject({ code: "invalid_grant" });
    expect((await attackerService.identities()).identities.map((i) => i.provider)).toEqual(["github"]);
    expect((await redirectSignIn(fake, "google", memoryAccountStore())).account).toBe("acct_victim");
    // another sign-in of the same account
    const freshToken = await linkToken(fake, attackerSession.access_token, "google");
    const otherSameAccount = await redirectSignIn(fake, "github", memoryAccountStore());
    await expect(redirectSignIn(fake, "google", memoryAccountStore(), { linkToken: freshToken, bearer: otherSameAccount.access_token })).rejects.toMatchObject({ code: "invalid_grant" });
  });

  it("refuses a spent link token instead of signing in plainly, and keeps the session and the account", async () => {
    const { fake, store, before, service } = await signedInEnv();
    await expect(service.addMethod("google", async (token, bearer) => {
      await redirectSignIn(fake, "google", memoryAccountStore(), { linkToken: token, bearer });
      return redirectSignIn(fake, "google", store, { linkToken: token, bearer });
    })).rejects.toMatchObject({ code: "expired" });
    expect(await store.get("session")).toEqual(before);
  });

  it("ends and refuses an answer for another account, keeping the session it had", async () => {
    const { fake, store, before, service } = await signedInEnv();
    fake.signInAs("google", "acct_other");
    await expect(service.addMethod("google", () => redirectSignIn(fake, "google", memoryAccountStore()))).rejects.toMatchObject({ code: "invalid_answer" });
    expect([await store.get("session"), fake.requests.filter((r) => r === "POST /v1/signout").length]).toEqual([before, 1]);
  });

  it("adds a method from the desktop app through its loopback return, redeemed with the account's token", async () => {
    const fake = new FakeAccountService();
    fake.signInAs("github", "acct_1");
    const store = memoryAccountStore();
    const bridge = {
      service: SERVICE, start: async () => "http://127.0.0.1:4567/callback",
      open: async (url: string) => new URL((await fake.fetch(url)).headers.get("location") ?? "").search.slice(1),
    };
    await withGlobals({ fetch: Object.assign(fake.fetch, { preconnect: globalThis.fetch.preconnect }) }, async () => {
      const before = await desktopSignIn("github", bridge, store);
      const key = await store.key();
      const oldKey = { key, account: before.account, sign_in_id: before.sign_in_id!, no: fake.registerSessionKey(before.access_token, key.public_spki, "Desktop") };
      await store.set("signin_key", oldKey);
      const service = new AccountService({ store, fetch: fake.fetch, lock: memoryLock() });
      const after = await service.addMethod("google", (token, bearer) => desktopSignIn("google", bridge, store, { linkToken: token, bearer }));
      expect(after).toMatchObject({ account: "acct_1", provider: "google" });
      expect(after.sign_in_id).not.toBe(before.sign_in_id);
      expect((await fake.fetch(`${SERVICE}/v1/pcs`, { headers: { authorization: `Bearer ${before.access_token}` } })).status).toBe(401);
      expect(await store.get("signin_key")).toEqual(oldKey);
    });
  });

  it("opens no provider page for a desktop sign-in no longer wanted, and keeps no pending record of it", async () => {
    const store = memoryAccountStore(), opened: string[] = [];
    const bridge = { service: SERVICE, start: async () => "http://127.0.0.1:4567/callback", open: async (url: string) => { opened.push(url); return ""; } };
    await expect(desktopSignIn("github", bridge, store, undefined, async () => false)).rejects.toBeInstanceOf(DesktopSignInNotWanted);
    expect([opened, Object.keys(await store.get("pending") ?? {})]).toEqual([[], []]);
  });

  it("asks for a fresh sign-in to add or remove a method once over ten minutes old, and lists methods with no name", async () => {
    let now = Date.now();
    const { fake, store, service, link } = await signedInEnv({ clock: () => now });
    await link("google");
    expect((await service.identities()).identities).toEqual([{ provider: "github", added_at: expect.any(String) }, { provider: "google", added_at: expect.any(String) }]);
    now += 11 * 60_000;
    await expect(service.removeIdentity("github")).rejects.toMatchObject({ status: 403, code: "reauth_required" });
    await expect(service.addMethod("apple", async () => { throw new Error("no sign-in should start"); })).rejects.toMatchObject({ code: "reauth_required" });
    await redirectSignIn(fake, "google", store);
    await service.removeIdentity("github");
    expect((await service.identities()).identities.map((i) => i.provider)).toEqual(["google"]);
  });

  it("stores nothing and ends the new sign-in when the account was signed out while the link finished", async () => {
    const { fake, store, lock, service, pcsStatus } = await signedInEnv();
    let linked: Awaited<ReturnType<typeof redirectSignIn>> | undefined;
    await expect(service.addMethod("google", async (token, bearer) => {
      linked = await redirectSignIn(fake, "google", store, { linkToken: token, bearer });
      await new AccountService({ store, fetch: fake.fetch, lock }).signOut();
      return linked;
    })).rejects.toBeInstanceOf(SignedOutError);
    expect([await store.get("session"), await pcsStatus(linked?.access_token)]).toEqual([undefined, 401]);
  });
});

describe("the account's limits", () => {
  it("reads them from the session's own service, and none when it reports none", async () => {
    const { fake, service } = await signedInEnv();
    await expect(service.limits()).rejects.toMatchObject({ status: 404 });
    fake.setLimits("acct_1", { plan: "personal", pcs_max: 3, data_cap_bytes: 5_000, data_used_bytes: 500, data_metering: "on" });
    expect(await service.limits()).toEqual({ plan: "personal", pcs_max: 3, data_cap_bytes: 5_000, data_used_bytes: 500 });
  });

  it.each([
    [{ plan: "personal", pcs_max: 3, data_cap_bytes: 5_000, data_used_bytes: 1_000, data_metering: "off" }, { plan: "personal", pcs_max: 3, data_cap_bytes: 5_000 }],
    [{ plan: "p".repeat(40), pcs_max: 3 }, { plan: `${"p".repeat(31)}…`, pcs_max: 3 }],
    [{ plan: "", pcs_max: 3 }, null],
    [{ plan: "personal", pcs_max: -1 }, null],
    [null, null],
  ])("parseAccountLimits(%o) -> %o", (input, expected) => {
    expect(parseAccountLimits(input)).toEqual(expected);
  });
});
