import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { ReactElement } from "react";
import { FakeAccountService } from "../../../shared/account-service-fake.ts";
import { RelayShell, type RelayShellProps } from "../../components/RelayShell.tsx";
import { shellAccountActions } from "../account/hostedSignIn.ts";
import { memoryAccountStore } from "../account/store.ts";
import { stubGlobals } from "../test-helpers.ts";
import type { ShellDeviceStore } from "./device.ts";
import { createShellTestPage } from "./shell.test.tsx";
import { mountRelayShell } from "./shell.tsx";

const SERVICE = "https://account.ovis.sh", ACCOUNT = "acct-test";
const noDevices: ShellDeviceStore = {
  async get() { return undefined; }, async list() { return []; }, async remove() {}, async removeRow() { return false; },
  async update(_id, change) { return change(undefined); },
};

async function until(holds: () => boolean, what: string): Promise<void> {
  for (let t = 0; t < 10_000; t++) { if (holds()) return; await Promise.resolve(); }
  throw new Error(`gave up waiting for ${what}`);
}

const switchTo = async (store: ReturnType<typeof memoryAccountStore>, fake: FakeAccountService, account = "acct-two") => {
  const mine = (await store.get("session"))!;
  await store.set("session", { ...mine, account, access_token: fake.issueToken(account), refresh_token: `refresh-${account}`, sign_in_id: "another-sign-in" });
};

describe("deleting the account from the hosted shell", () => {
  let browser: ReturnType<typeof createShellTestPage>;
  let rendered: ReactElement[];
  const restores: Array<() => void> = [];
  beforeEach(() => { browser = createShellTestPage(); rendered = []; });
  afterEach(() => { for (const r of restores.splice(0).reverse()) r(); browser.dispose(); });

  const last = (): RelayShellProps => {
    let node = rendered.at(-1)!;
    while (node.type !== RelayShell) node = (node.props as { children: ReactElement }).children;
    return node.props as RelayShellProps;
  };
  const accountView = () => { const { state } = last(); return state.kind === "list" || state.kind === "empty" ? state.account ?? null : null; };
  const waitRefusal = () => until(() => { const v = accountView(); return v?.kind === "signed-in" && v.deleteError !== undefined; }, "refusal");

  async function signedInShell(
    clock: () => number = Date.now,
    provider: "github" | "apple" = "github",
    onDelete?: (store: ReturnType<typeof memoryAccountStore>, fake: FakeAccountService) => Promise<void>,
    beforeDelete?: () => Promise<void>,
  ) {
    const fake = new FakeAccountService(clock), accountStore = memoryAccountStore();
    await accountStore.set("session", { service: SERVICE, account: ACCOUNT, provider, access_token: fake.issueToken(ACCOUNT), refresh_token: "refresh", expires_at: clock() + 3_600_000 });
    await mountRelayShell({
      container: {} as HTMLElement, entryUrl: "https://app.ovis.sh/", shellVersion: "0.0.0-test", label: "Test phone",
      renderApp: () => { throw new Error("unused"); },
      createRoot: () => ({ render(el: ReactElement) { rendered.push(el); }, unmount() {} }),
      open: () => Promise.reject(new Error("unused")), checkPc: async () => ({ kind: "offline", reason: "relay" }), reload: async () => {},
      accountService: SERVICE, accountProviders: ["github", "apple"], accountStore, store: noDevices,
      accountFetch: async (input, init) => {
        const isDelete = new Request(input, init).method === "DELETE";
        if (beforeDelete && isDelete) await beforeDelete();
        const answer = await fake.fetch(input, init);
        if (onDelete && isDelete) await onDelete(accountStore, fake);
        return answer;
      },
    });
    await until(() => accountView()?.kind === "signed-in", "signed-in front page");
    return { fake, accountStore };
  }

  const stubNativeApple = (fake: FakeAccountService, to: string, opts: { nativePromise?: () => Promise<{ idToken: string }>; refresh?: string; onToken?: () => void } = {}) => {
    const tokened = Promise.withResolvers<void>();
    restores.push(stubGlobals({
      Capacitor: { isNativePlatform: () => true, getPlatform: () => "ios", PluginHeaders: [{ name: "OvisAuth" }], nativePromise: opts.nativePromise ?? (async () => ({ idToken: "apple-id-token" })) },
      fetch: Object.assign(async () => {
        opts.onToken?.(); tokened.resolve();
        return Response.json({ access_token: fake.issueToken(to), refresh_token: opts.refresh ?? `refresh-${to}`, expires_in: 3600, account: to, provider: "apple" });
      }, { preconnect: globalThis.fetch.preconnect }),
    }));
    return tokened.promise;
  };

  it("deletes a fresh account, signs out, and refuses stale browser sessions or active subscriptions", async () => {
    const { fake, accountStore } = await signedInShell();
    void shellAccountActions()?.deleteAccount();
    await until(() => accountView()?.kind === "signed-out", "signed-out");
    expect([fake.deleted(ACCOUNT), accountView(), await accountStore.get("session")]).toEqual([true, { kind: "signed-out", error: null, notice: "Your account was deleted." }, undefined]);

    let now = Date.now();
    const stale = await signedInShell(() => now);
    now += 11 * 60_000;
    void shellAccountActions()?.deleteAccount();
    await waitRefusal();
    expect([stale.fake.deleted(ACCOUNT), await stale.accountStore.get("session") !== undefined]).toEqual([false, true]);
    expect(accountView()).toMatchObject({ kind: "signed-in", error: null, deleteError: "To delete your account, sign out, sign in again, then delete it within ten minutes." });

    const sub = await signedInShell();
    sub.fake.subscribe(ACCOUNT);
    void shellAccountActions()?.deleteAccount();
    await waitRefusal();
    expect(sub.fake.deleted(ACCOUNT)).toBe(false);
    expect(accountView()).toMatchObject({ kind: "signed-in", error: null, deleteError: "Cancel your subscription first, then delete the account." });
  });

  it("handles cross-tab session changes before or during deletion", async () => {
    // signed in to another account before press
    const c1 = await signedInShell();
    await switchTo(c1.accountStore, c1.fake);
    const b1 = c1.fake.requests.length;
    const said1 = await shellAccountActions()?.deleteAccount();
    expect(c1.fake.requests.slice(b1)).not.toContain("DELETE /v1/account");
    expect([c1.fake.deleted(ACCOUNT), c1.fake.deleted("acct-two"), (await c1.accountStore.get("session"))?.account]).toEqual([false, false, "acct-two"]);
    expect(said1).toBe("Not deleted: you're signed in to another account. Sign in to the account you want to delete.");
    expect(accountView()).toMatchObject({ kind: "signed-in", error: null, deleteError: said1 });

    // signed in to another account while delete was in flight
    const c2 = await signedInShell(Date.now, "github", (store, svc) => switchTo(store, svc));
    const said2 = await shellAccountActions()?.deleteAccount();
    const readAfter = () => c2.fake.requests.slice(c2.fake.requests.indexOf("DELETE /v1/account") + 1).includes("GET /v1/pcs");
    await until(() => c2.fake.deleted(ACCOUNT) && readAfter() && (accountView() as { pcs?: unknown }).pcs != null, "delete settled");
    expect(said2).toBe("The previous account was deleted. You're now signed in to another account.");
    expect(accountView()).toMatchObject({ kind: "signed-in", deleteError: said2 });
    expect((await c2.accountStore.get("session"))?.account).toBe("acct-two");

    // signed out before press
    const c3 = await signedInShell();
    await c3.accountStore.set("session", undefined);
    const b3 = c3.fake.requests.length;
    await shellAccountActions()?.deleteAccount();
    expect(c3.fake.requests.slice(b3)).not.toContain("DELETE /v1/account");
    expect(accountView()?.kind).toBe("signed-out");
  });

  it.each(["after-delete", "before-delete"] as const)("keeps account key when a delete fails (%s) and next press sees sign-in gone", async (phase) => {
    let deletes = 0;
    const { fake, accountStore } = await signedInShell(
      Date.now, "github",
      phase === "after-delete" ? async () => { if (++deletes === 1) throw new TypeError("network lost"); } : undefined,
      phase === "before-delete" ? async () => { if (++deletes === 1) throw new TypeError("offline"); } : undefined,
    );
    const key = (await accountStore.key()).public_spki;
    await shellAccountActions()?.deleteAccount();
    expect(fake.deleted(ACCOUNT)).toBe(phase === "after-delete");
    if (phase === "after-delete") expect(accountView()).toMatchObject({ kind: "signed-in", deleteError: "The account could not be deleted. Try again." });
    else await accountStore.set("session", undefined);
    await shellAccountActions()?.deleteAccount();
    expect(accountView()).toMatchObject({ kind: "signed-out", error: "Your sign-in ended. Sign in again to see every PC of your account." });
    expect([await accountStore.get("session"), (await accountStore.key()).public_spki]).toEqual([undefined, key]);
  });

  describe("in the phone app, with a sign-in over ten minutes old", () => {
    const expiredApple = async (onDelete?: (s: ReturnType<typeof memoryAccountStore>, f: FakeAccountService) => Promise<void>) => {
      let now = Date.now();
      const ctx = await signedInShell(() => now, "apple", onDelete);
      now += 11 * 60_000;
      return ctx;
    };

    it("re-signs in place to delete same account, refuses another account, and skips if another tab replaced session", async () => {
      const ok = await expiredApple();
      const t1 = stubNativeApple(ok.fake, ACCOUNT);
      void shellAccountActions()?.deleteAccount();
      await t1;
      await until(() => accountView()?.kind === "signed-out", "signed-out");
      expect([ok.fake.deleted(ACCOUNT), ok.fake.requests.filter((l) => l === "DELETE /v1/account").length, await ok.accountStore.get("session")]).toEqual([true, 2, undefined]);

      const wrong = await expiredApple();
      const t2 = stubNativeApple(wrong.fake, "acct-other");
      void shellAccountActions()?.deleteAccount();
      await t2;
      await waitRefusal();
      expect([wrong.fake.deleted(ACCOUNT), wrong.fake.deleted("acct-other")]).toEqual([false, false]);
      expect(accountView()).toMatchObject({ error: null, deleteError: "You signed in to another account. Nothing was deleted." });

      const tab = await expiredApple((store, svc) => switchTo(store, svc));
      let reSigned = false;
      void stubNativeApple(tab.fake, ACCOUNT).then(() => { reSigned = true; });
      await shellAccountActions()?.deleteAccount();
      expect([reSigned, tab.fake.deleted(ACCOUNT), tab.fake.deleted("acct-two"), (await tab.accountStore.get("session"))?.account]).toEqual([false, false, false, "acct-two"]);
      expect(accountView()).toMatchObject({ kind: "signed-in", error: null });
    });

    it("cancels delete when user signs out while sign-in sheet is open or while storing the fresh sign-in", async () => {
      const c1 = await expiredApple();
      const sheet = Promise.withResolvers<{ idToken: string }>(), opened = Promise.withResolvers<void>();
      stubNativeApple(c1.fake, ACCOUNT, { refresh: "refresh-again", nativePromise: () => { opened.resolve(); return sheet.promise; } });
      let settled = false;
      void shellAccountActions()?.deleteAccount()?.then(() => { settled = true; });
      await opened.promise;
      shellAccountActions()?.signOut();
      await until(() => accountView()?.kind === "signed-out", "signed-out");
      sheet.resolve({ idToken: "apple-id-token" });
      await until(() => settled, "delete ended");
      expect([c1.fake.requests.filter((l) => l === "DELETE /v1/account").length, c1.fake.deleted(ACCOUNT), await c1.accountStore.get("session")]).toEqual([1, false, undefined]);
      expect(accountView()).toMatchObject({ kind: "signed-out", error: null });

      const c2 = await expiredApple();
      let installs = 0;
      const reached = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
      const updateMany = c2.accountStore.updateMany.bind(c2.accountStore);
      c2.accountStore.updateMany = async (names, change) => {
        if (names.some((n) => n === "session") && installs > 0 && --installs === 0) { reached.resolve(); await gate.promise; }
        return updateMany(names, change);
      };
      stubNativeApple(c2.fake, ACCOUNT, { refresh: "refresh-again", onToken: () => { installs = 2; } });
      const done = shellAccountActions()?.deleteAccount();
      await reached.promise;
      shellAccountActions()?.signOut();
      gate.resolve();
      await done;
      expect([c2.fake.requests.filter((l) => l === "DELETE /v1/account").length, c2.fake.deleted(ACCOUNT)]).toEqual([1, false]);
      expect((await c2.accountStore.get("session"))?.refresh_token).not.toBe("refresh-again");
    });
  });
});
