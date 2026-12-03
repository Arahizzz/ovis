import { describe, expect, it } from "bun:test";
import { FakeAccountService, METHOD_SETTLE_MS, WEB_REDIRECT } from "../../../shared/account-service-fake.ts";
import { withPage } from "../page.fixture.ts";
import { setup } from "../relay/accountController.methods.test-helpers.ts";
import { accountMethods } from "../relay/accountMethods.ts";
import { withGlobals } from "../test-helpers.ts";
import { startDeviceSignIn } from "./deviceSignIn.ts";
import { nativeSignIn } from "./native.ts";
import { AccountService, offeredProviders, SignedOutError } from "./service.ts";
import { beginSignIn, finishSignIn, signInReturn } from "./signin.ts";
import { memoryAccountStore, memoryLock, type AccountProvider, type AccountSession, type AccountStore } from "./store.ts";

const SERVICE = "https://account.example", HOUR = 60 * 60_000;

function world({ emailLink = true as boolean | null } = {}) {
  let now = Date.parse("2026-11-20T12:00:00Z");
  const fake = new FakeAccountService(() => now);
  fake.emailLink = emailLink;
  fake.signInAs("github", "acct_made");
  fake.signInAs("google", "acct_new");
  fake.emailHolders = { google: "acct_made", apple: "acct_made" };
  fake.emailHints = { acct_made: "d***@example.com" };
  const starts: Record<string, unknown>[] = [], grants: Record<string, unknown>[] = [];
  const fetch = async (input: Request | string | URL, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(input, init);
    const path = new URL(req.url).pathname;
    if (req.method === "POST" && path.endsWith("/device")) starts.push(await req.clone().json() as Record<string, unknown>);
    if (req.method === "POST" && path === "/v1/token") grants.push(await req.clone().json() as Record<string, unknown>);
    return fake.fetch(req);
  };
  const redirect = async (provider: AccountProvider, store: AccountStore, options: Partial<Parameters<typeof beginSignIn>[1]> = {}) => {
    const start = await beginSignIn(provider, { store, service: SERVICE, redirectUri: WEB_REDIRECT, ...options } as Parameters<typeof beginSignIn>[1]);
    const returned = signInReturn(new URL((await fake.fetch(start)).headers.get("location") ?? "").hash)!;
    return { start: new URL(start), finish: () => finishSignIn(returned, { store, fetch }) };
  };
  const signIn = async (provider: AccountProvider, store = memoryAccountStore()) => ({
    session: await (await redirect(provider, store)).finish(), store,
    service: new AccountService({ store, fetch, lock: memoryLock(), now: () => now }),
  });
  return { fake, fetch, starts, grants, redirect, signIn, advance: (ms: number) => { now += ms; }, now: () => now };
}

async function withSignedOutController(fn: (ctx: {
  fixture: Awaited<ReturnType<typeof setup>>;
  opened: ReturnType<typeof Promise.withResolvers<string>>;
  first: ReturnType<Awaited<ReturnType<typeof setup>>["controller"]>;
  second: ReturnType<Awaited<ReturnType<typeof setup>>["controller"]>;
}) => Promise<void>) {
  await withPage(WEB_REDIRECT, async () => {
    const fixture = await setup();
    await fixture.store.set("session", undefined);
    const opened = Promise.withResolvers<string>(), first = fixture.controller(opened.resolve), second = fixture.controller();
    try { await fn({ fixture, opened, first, second }); } finally { first.dispose(); second.dispose(); }
  });
}

const withIosApple = <T,>(fake: FakeAccountService, fetch: typeof globalThis.fetch, fn: () => Promise<T>) => withGlobals({
  Capacitor: {
    isNativePlatform: () => true, getPlatform: () => "ios", PluginHeaders: [{ name: "OvisAuth" }],
    nativePromise: async (_p: string, _m: string, { nonce }: { nonce: string }) => ({ idToken: fake.appleIdToken("acct_apple", nonce) }),
  },
  fetch: Object.assign(fetch, { preconnect: () => {} }),
}, fn);

describe("verified email linking", () => {
  it("sets reauth/link params correctly for signed-out, sign-in-again, method-link, and device-removal flows", async () => {
    const { redirect, signIn, fake } = world();
    const { store, service } = await signIn("github");
    const { linkToken } = await service.startMethodLink("google");
    expect([
      (await redirect("google", store)).start.searchParams.has("reauth"),
      (await redirect("google", store, { linkToken })).start.searchParams.has("reauth"),
      (await redirect("google", store, { purpose: "remove-older-device" })).start.searchParams.get("reauth"),
      (await redirect("github", store, { purpose: "remove-older-device" })).start.searchParams.has("reauth"),
    ]).toEqual([false, false, "1", false]);

    const again = await redirect("github", store), adding = await redirect("google", store, { linkToken });
    expect([again.start.searchParams.has("link"), again.start.searchParams.has("create"), adding.start.searchParams.has("link"), fake.denied("acct_made", "google")])
      .toEqual([false, false, false, false]);
  });

  it.each(["github", "google", "apple"] as const)("asks for link=auto on signed-out %s sign-in", async (provider) => {
    const { redirect, signIn } = world();
    await signIn("github");
    const { start, finish } = await redirect(provider, memoryAccountStore());
    expect(start.searchParams.get("link")).toBe("auto");
    expect(await finish()).toMatchObject({ account: "acct_made", provider });
  });

  it("joins a new Google sign-in as settling, reports joined(), and blocks account-reshaping calls", async () => {
    const { signIn, now } = world();
    const made = await signIn("github"), joined = await signIn("google");
    const at = new Date(now()).toISOString(), settlesAt = new Date(now() + METHOD_SETTLE_MS).toISOString();
    expect(joined.session).toMatchObject({ account: "acct_made", provider: "google" });
    const list = await made.service.identities();
    expect(list.identities).toEqual([expect.objectContaining({ provider: "github" }), { provider: "google", added_at: at, how: "email", deniable_until: settlesAt }]);
    expect(list.history[0]).toEqual({ kind: "add", provider: "google", at, device_no: null, how: "email" });
    expect([await joined.service.joined(), await made.service.joined()]).toEqual([{ how: "email", at, settlesAt, methods: ["github", "google"], emailHint: "d***@example.com" }, null]);
    await expect(joined.service.removeIdentity("github")).rejects.toMatchObject({ status: 403, code: "method_settling", until: settlesAt });
    await expect(joined.service.signOutEverywhere()).rejects.toMatchObject({ status: 403, code: "method_settling", until: settlesAt });
  });

  it("handles device flow, offeredProviders emailLink flag, signed-in device, and email_unavailable", async () => {
    for (const [flag, want] of [[true, true], [false, undefined], [null, undefined]] as const) {
      expect((await offeredProviders(SERVICE, ["github"], { fetch: world({ emailLink: flag }).fake.fetch })).emailLink).toBe(want);
    }
    for (const offered of [true, false]) {
      const { fake, fetch, starts, signIn } = world({ emailLink: offered ? true : null });
      await signIn("github"); starts.length = 0; fake.offerLinkPage(["github", "google"]);
      const opts = { service: SERVICE, fetch, wait: async () => undefined, lock: memoryLock(), emailLink: offered };
      const dev = await startDeviceSignIn({ ...opts, store: memoryAccountStore(), provider: "google" }); fake.approveDevice(dev.userCode, "acct_new");
      const pg = await startDeviceSignIn({ ...opts, store: memoryAccountStore(), provider: "ovis" }); fake.approveOnLinkPage(pg.userCode, "acct_new", "google");
      expect(starts.map((b) => b.link ?? null)).toEqual(offered ? ["auto", "auto"] : [null, null]);
      expect(await dev.finish(new AbortController().signal)).toMatchObject({ account: offered ? "acct_made" : "acct_new", provider: "google" });
    }
    const w = world();
    const { store } = await w.signIn("github");
    await startDeviceSignIn({ service: SERVICE, fetch: w.fetch, store, wait: async () => undefined, lock: memoryLock(), emailLink: true, provider: "github" });
    expect(w.starts).toEqual([expect.not.objectContaining({ link: expect.anything() })]);

    w.fake.emailUnavailable.add("google");
    await expect((await w.redirect("google", memoryAccountStore())).finish()).rejects.toMatchObject({ name: "SignInError", code: "email_unavailable" });
    const started = await startDeviceSignIn({ service: SERVICE, fetch: w.fetch, store: memoryAccountStore(), wait: async () => undefined, lock: memoryLock(), emailLink: true, provider: "google" });
    w.fake.approveDevice(started.userCode, "acct_new");
    await expect(started.finish(new AbortController().signal)).rejects.toMatchObject({ name: "SignInError", code: "email_unavailable" });
  });
});

describe("hosted sign-in, Not me, and iOS Apple", () => {
  it("requests link=auto without create and reports email_unavailable", async () => {
    await withSignedOutController(async ({ fixture, opened, first, second }) => {
      fixture.fake.emailLink = true; fixture.fake.emailUnavailable.add("google");
      first.signIn("google");
      const url = await opened.promise;
      expect([new URL(url).searchParams.get("link"), new URL(url).searchParams.has("create")]).toEqual(["auto", false]);
      await second.load(signInReturn(await fixture.callback(url)));
      expect(second.state).toMatchObject({ kind: "signed-out", error: "Could not check your email. Try again." });
    });
  });

  it.each(["error=existing_account&existing_provider=github", "error=no_account"])("ends as cancelled when older service answers %s", async (answer) => {
    await withSignedOutController(async ({ fixture, opened, first, second }) => {
      first.signIn("google");
      const state = new URL(await opened.promise).searchParams.get("state");
      await second.load(signInReturn(`#${answer}&state=${state}`));
      expect(second.state).toMatchObject({ kind: "signed-out", error: "The sign-in was cancelled.", provider: "google" });
      expect([await fixture.store.get("pending"), await fixture.store.get("session")]).toEqual([{}, undefined]);
    });
  });

  it("Not me removes email-linked method, invalidates unredeemed codes, falls back after settling, and refuses invalid cases", async () => {
    const w1 = world();
    const made = await w1.signIn("github"), joined = await w1.signIn("google"), pending = await w1.redirect("google", memoryAccountStore());
    await made.service.notMe("google");
    const list = await made.service.identities();
    expect(list.identities.map((i) => i.provider)).toEqual(["github"]);
    expect(list.history[0]).toMatchObject({ kind: "remove", provider: "google", how: "not_me" });
    await expect(joined.service.identities()).rejects.toBeInstanceOf(SignedOutError);
    await expect(pending.finish()).rejects.toThrow();
    expect([w1.fake.denied("acct_made", "google"), (await w1.signIn("google")).session.account]).toEqual([true, "acct_new"]);

    for (const { target, status, code, late, device } of [
      { target: "github" as const, status: 409, code: "not_auto", late: false, device: false },
      { target: "google" as const, status: 409, code: "settled", late: true, device: false },
      { target: "google" as const, status: 403, code: "web_sign_in_required", late: false, device: true },
    ]) {
      const w = world();
      await w.signIn("github"); await w.signIn("google");
      if (late) w.advance(METHOD_SETTLE_MS + HOUR);
      const caller = device
        ? await (async () => { const s = memoryAccountStore(); await s.set("session", { service: SERVICE, account: "acct_made", provider: "github", sign_in_id: "device", access_token: w.fake.issueToken("acct_made", { device: true }), refresh_token: "r", expires_at: Date.now() + HOUR } satisfies AccountSession); return new AccountService({ store: s, fetch: w.fetch, lock: memoryLock() }); })()
        : (await w.signIn("github")).service;
      await expect(caller.notMe(target)).rejects.toMatchObject({ status, code });
    }

    const w2 = world();
    await w2.signIn("github"); await w2.signIn("google"); w2.advance(METHOD_SETTLE_MS + HOUR);
    const settled = await w2.signIn("github");
    const methods = accountMethods(settled.service, { store: settled.store, service: SERVICE, open: () => {}, changed: async () => {}, refresh: async () => {}, register: async () => {} });
    await methods.notMe("google", settled.session);
    expect(methods.last).toMatchObject({ account: "acct_made", provider: "google", error: null });
    const l2 = await settled.service.identities();
    expect([l2.identities.map((i) => i.provider), w2.fake.denied("acct_made", "google")]).toEqual([["github"], true]);
    expect(l2.history[0]).toEqual(expect.not.objectContaining({ how: expect.anything() }));
  });

  it("links Sign in with Apple by token email and lets later email sign-ins join an Apple-created account", async () => {
    const w1 = world();
    await w1.signIn("github"); w1.grants.length = 0;
    const s1 = await withIosApple(w1.fake, w1.fetch as typeof globalThis.fetch, () => nativeSignIn("apple", { store: memoryAccountStore(), service: SERVICE }));
    expect(w1.grants).toEqual([{ grant_type: "apple_id_token", id_token: expect.any(String), nonce: expect.any(String), link: "auto" }]);
    expect(s1).toMatchObject({ account: "acct_made", provider: "apple" });

    const w2 = world();
    w2.fake.emailHolders = { google: "acct_apple" };
    expect(await withIosApple(w2.fake, w2.fetch as typeof globalThis.fetch, () => nativeSignIn("apple", { store: memoryAccountStore(), service: SERVICE }))).toMatchObject({ account: "acct_apple", provider: "apple" });
    expect((await w2.signIn("google")).session).toMatchObject({ account: "acct_apple", provider: "google" });
  });
});
