import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { ReactElement } from "react";
import { FakeAccountService, WEB_REDIRECT } from "../../../shared/account-service-fake.ts";
import { exportPublicKey, generateKeyPair } from "../../../shared/relay-e2ee.ts";
import { encodeOffer, type RelayOffer } from "../../../shared/relay-offer.ts";
import { deriveServerId } from "../../../shared/relay-server-proof.ts";
import { RelayShell, type RelayShellProps } from "../../components/RelayShell.tsx";
import { beginSignIn, finishSignIn, signInReturn } from "../account/signin.ts";
import { memoryAccountStore, type AccountStore } from "../account/store.ts";
import { moveQueryToFragment } from "../pageQuery.ts";
import { stubGlobals, withGlobals } from "../test-helpers.ts";
import { bootRelayShell, takeEntryUrl } from "./boot.ts";
import type { ShellDeviceStore } from "./device.ts";
import { createShellTestPage } from "./shell.test.tsx";
import { mountRelayShell } from "./shell.tsx";

const SERVICE = "https://account.ovis.sh";
const ORIGIN = "https://app.ovis.sh";
const emptyStore: ShellDeviceStore = {
  get: async () => undefined, list: async () => [], remove: async () => {}, removeRow: async () => false, update: async (_id, change) => change(undefined),
};

let waiting: (() => void)[] = [];
const changed = (): void => { for (const wake of waiting.splice(0)) wake(); };
async function until(holds: () => boolean): Promise<void> {
  for (;;) { const next = new Promise<void>((r) => { waiting.push(r); }); if (holds()) return; await next; }
}
const providerOf = async (store: AccountStore, url: string) => (await store.get("pending"))?.[new URL(url).searchParams.get("state") ?? ""]?.provider;
const findShell = (node: ReactElement): RelayShellProps =>
  node.type === RelayShell ? node.props as RelayShellProps : findShell((node.props as { children: ReactElement }).children);

function addressBar(url: string) {
  const at = new URL(url), location = { href: at.href, pathname: at.pathname, search: at.search, hash: at.hash }, replaced: string[] = [];
  const history = { replaceState(_d: unknown, _u: string, next: string) { replaced.push(next); const m = new URL(next, at.origin); Object.assign(location, { href: m.href, pathname: m.pathname, search: m.search, hash: m.hash }); } };
  return { location, history, replaced };
}

function slowPendingStore() {
  const memory = memoryAccountStore(), gate = Promise.withResolvers<void>();
  let writing = false;
  const store: AccountStore = { ...memory, update: async (key, change) => { if (key === "pending" && !writing) { writing = true; changed(); await gate.promise; } return memory.update(key, change); } } as AccountStore;
  return { memory, store, writing: () => writing, release: () => gate.resolve() };
}

describe("a link that opens the hosted shell on a provider's sign-in (#sign-in=<provider>)", () => {
  let browser: ReturnType<typeof createShellTestPage>;
  const restores: Array<() => void> = [];
  beforeEach(() => { browser = createShellTestPage(); });
  afterEach(() => { for (const r of restores.splice(0).reverse()) r(); browser.dispose(); waiting = []; });

  const service = (offered: readonly ("github" | "google")[] = ["github", "google"]) => {
    const fake = new FakeAccountService();
    fake.offerSignIns([...offered], [...offered]);
    fake.signInAs("github", "acct_1");
    return fake;
  };
  const mountOptions = (fake: FakeAccountService, accountStore: AccountStore, signIns: string[], accountFetch: typeof fetch = fake.fetch as typeof fetch) => ({
    shellVersion: "0.0.0-test", label: "Test phone", store: emptyStore, accountStore, accountService: SERVICE, accountFetch, accountProviders: ["github" as const],
    createRoot: () => ({ render(el: ReactElement) { findShell(el); }, unmount() {} }),
    open: async () => { throw new Error("no pairing is expected here"); },
    openSignIn: (url: string) => { signIns.push(url); changed(); },
    navigate: () => {}, checkPc: async () => ({ kind: "offline" as const, reason: "relay" as const }), reload: async () => {},
  });
  const load = (bar: ReturnType<typeof addressBar>, fake: FakeAccountService, accountStore: AccountStore, signIns: string[], accountFetch: typeof fetch = fake.fetch as typeof fetch, page: { navigate?: (p: string) => void; drawn?: RelayShellProps[] } = {}) =>
    mountRelayShell({
      container: {} as HTMLElement, entryUrl: takeEntryUrl(bar), renderApp: () => { throw new Error("the app is not expected here"); },
      ...mountOptions(fake, accountStore, signIns, accountFetch),
      ...(page.navigate ? { navigate: page.navigate } : {}),
      ...(page.drawn ? { createRoot: () => ({ render(el: ReactElement) { page.drawn!.push(findShell(el)); changed(); }, unmount() {} }) } : {}),
    });
  const returnOf = async (fake: FakeAccountService, started: string) => `${ORIGIN}/${new URL((await fake.fetch(started)).headers.get("location") ?? "").hash}`;
  const heldProviders = (fake: FakeAccountService) => {
    const gate = Promise.withResolvers<void>();
    let asked = false;
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input instanceof Request ? input.url : input)).pathname === "/v1/providers") { asked = true; changed(); await gate.promise; }
      return fake.fetch(input as string, init);
    }) as typeof globalThis.fetch;
    return { fetch, release: () => gate.resolve(), asked: () => asked };
  };
  const signInElsewhere = async (fake: FakeAccountService, store: AccountStore) => {
    const begun = await beginSignIn("github", { store, service: SERVICE, redirectUri: WEB_REDIRECT });
    await finishSignIn(signInReturn(new URL((await fake.fetch(begun)).headers.get("location") ?? "").hash)!, { store, fetch: fake.fetch });
  };
  const scanned = (): RelayOffer => {
    const key = generateKeyPair().publicKey;
    return { v: 1, server_id: deriveServerId(key), server_public_key: exportPublicKey(key), relay: "wss://relay.ovis.sh", name: "Desk", code: "123456" };
  };
  const arrive = (offer: RelayOffer) => { const link = new URL(encodeOffer(offer, ORIGIN)); Object.assign(window.location, { href: link.href, hash: link.hash }); window.dispatchEvent(new Event("hashchange")); };
  const control = async (fake: FakeAccountService, signIns: string[], before: number) => {
    const store = memoryAccountStore();
    await load(addressBar(`${ORIGIN}/#sign-in=github`), fake, store, signIns);
    await until(() => signIns.length > before);
    expect([signIns.length, await providerOf(store, signIns.at(-1)!)]).toEqual([before + 1, "github"]);
  };

  it("starts a provider's sign-in once with PKCE, strips entry from address, ignores reload/query/unoffered/signed-in", async () => {
    const fake = service(), accountStore = memoryAccountStore(), signIns: string[] = [];
    const bar = addressBar(`${ORIGIN}/#sign-in=google`);
    await load(bar, fake, accountStore, signIns);
    await until(() => signIns.length === 1);
    const started = new URL(signIns[0]!), state = started.searchParams.get("state") ?? "";
    expect([started.searchParams.get("code_challenge_method"), bar.replaced, bar.location.hash]).toEqual(["S256", ["/"], ""]);
    const pending = await accountStore.get("pending");
    expect(Object.keys(pending ?? {})).toEqual([state]);
    expect(pending?.[state]).toMatchObject({ provider: "google" });
    expect(pending?.[state]).not.toHaveProperty("pairing");
    // reload does not restart; other fragments preserved
    await load(bar, fake, accountStore, signIns);
    const other = addressBar(`${ORIGIN}/#pane=w1:p1`); takeEntryUrl(other); expect(other.replaced).toEqual([]);
    await control(fake, signIns, 1);

    // query-only ignored, both strips query & fragment, moveQueryToFragment drops sign-in
    const s2: string[] = [], store2 = memoryAccountStore();
    const both = addressBar(`${ORIGIN}/?sign-in=github#sign-in=github`);
    await load(both, fake, store2, s2);
    await until(() => s2.length === 1);
    expect([both.location.hash, both.location.search]).toEqual(["", ""]);
    await load(both, fake, store2, s2);
    const queryOnly = addressBar(`${ORIGIN}/?sign-in=github`);
    await load(queryOnly, fake, store2, s2);
    expect(queryOnly.location.hash).toBe("");
    await control(fake, s2, 1);
    const older = { location: { pathname: "/", search: "?sign-in=github&pane=w1%3Ap1" }, history: { state: null, replaceState(_d: unknown, _u: string, next: string) { older.moved = next; } }, moved: "" };
    moveQueryToFragment(older);
    expect(older.moved).toBe("/#pane=w1%3Ap1");

    // unoffered providers ignored, offered starts; already signed-in ignored
    const onlyGh = service(["github"]), s3: string[] = [], st3 = memoryAccountStore();
    for (const p of ["google", "gitlab", "", "github"]) await load(addressBar(`${ORIGIN}/#sign-in=${p}`), onlyGh, st3, s3);
    await until(() => s3.length > 0);
    expect([s3.length, await providerOf(st3, s3[0]!), Object.keys((await st3.get("pending")) ?? {}).length]).toEqual([1, "github", 1]);

    const signedIn = memoryAccountStore(), s4: string[] = [];
    await signInElsewhere(fake, signedIn);
    await load(addressBar(`${ORIGIN}/#sign-in=github`), fake, signedIn, s4);
    await control(fake, s4, 0);
    expect(Object.keys((await signedIn.get("pending")) ?? {})).toEqual([]);
  });

  it.each(["other-tab-during-providers", "popstate-during-providers", "offer-during-providers", "offer-during-write", "other-tab-during-write", "empty-providers"] as const)(
    "starts nothing on %s",
    async (scenario) => {
      const fake = service(), signIns: string[] = [];
      if (scenario === "empty-providers") {
        const none = (async (input: RequestInfo | URL, init?: RequestInit) =>
          new URL(String(input instanceof Request ? input.url : input)).pathname === "/v1/providers" ? Response.json({ providers: [], device: [] }) : fake.fetch(input as string, init)) as typeof fetch;
        await load(addressBar(`${ORIGIN}/#sign-in=github`), fake, memoryAccountStore(), signIns, none);
      } else if (scenario.endsWith("-during-providers")) {
        const store = memoryAccountStore(), held = heldProviders(fake);
        const loading = load(addressBar(`${ORIGIN}/#sign-in=google`), fake, store, signIns, held.fetch);
        await until(held.asked);
        if (scenario === "other-tab-during-providers") await signInElsewhere(fake, store);
        else if (scenario === "popstate-during-providers") window.dispatchEvent(new Event("popstate"));
        else arrive(scanned());
        held.release(); await loading;
        if (scenario === "other-tab-during-providers") expect(Object.keys((await store.get("pending")) ?? {})).toEqual([]);
      } else {
        const slow = slowPendingStore();
        await load(addressBar(`${ORIGIN}/#sign-in=google`), fake, slow.store, signIns);
        await until(slow.writing);
        if (scenario === "offer-during-write") arrive(scanned()); else await signInElsewhere(fake, slow.memory);
        slow.release();
      }
      await control(fake, signIns, 0);
    },
  );

  it("starts nothing when Back or offer arrives during boot, or in native app when another tab signs in during write", async () => {
    const fake = service(), signIns: string[] = [];
    for (const arrival of [() => window.dispatchEvent(new Event("popstate")), () => arrive(scanned())]) {
      const entry = new URL(`${ORIGIN}/#sign-in=github`);
      Object.assign(window.location, { href: entry.href, pathname: "/", search: "", hash: entry.hash });
      const loading = Promise.withResolvers<void>();
      let mounted: Promise<void> | undefined;
      const options = mountOptions(fake, memoryAccountStore(), signIns);
      bootRelayShell({ querySelector: () => null, dataset: {} } as unknown as HTMLElement, () => { throw new Error("unused"); }, (async () => {
        await loading.promise;
        return { mountRelayShell: (mount: Parameters<typeof mountRelayShell>[0]) => { mounted = mountRelayShell({ ...mount, ...options }); changed(); return mounted; } };
      }) as unknown as Parameters<typeof bootRelayShell>[2]);
      arrival(); loading.resolve();
      await until(() => mounted !== undefined); await mounted;
    }
    await control(fake, signIns, 0);

    const opened: string[] = [];
    restores.push(stubGlobals({
      Capacitor: {
        isNativePlatform: () => true, PluginHeaders: [{ name: "OvisAuth" }],
        nativePromise: async (_p: string, m: string, o: { url: string }) => { if (m === "authenticate") { opened.push(o.url); changed(); } return new Promise(() => {}); },
      },
    }));
    const slow = slowPendingStore();
    await load(addressBar(`${ORIGIN}/#sign-in=google`), fake, slow.store, []);
    await until(slow.writing);
    await signInElsewhere(fake, slow.memory);
    slow.release();
    await load(addressBar(`${ORIGIN}/#sign-in=github`), fake, memoryAccountStore(), []);
    await until(() => opened.length > 0);
    expect([opened.length, new URL(opened[0]!).pathname.includes("github")]).toEqual([1, true]);
  });

  describe("on a PC's own page this device has no pairing for", () => {
    const accountPc = (label: string, seenAgo: number) => {
      const pair = generateKeyPair();
      return { server_id: deriveServerId(pair.publicKey), label, added_at: new Date(Date.now() - 864e5).toISOString(), last_seen_at: new Date(Date.now() - seenAgo).toISOString(), public_key: Buffer.from(pair.publicKey).toString("hex"), relay: "wss://relay.ovis.sh" };
    };
    const listing = (fake: FakeAccountService, pcs: readonly object[]) => (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      return url.pathname === "/v1/pcs" && (init?.method ?? "GET") === "GET" ? Response.json({ pcs }) : fake.fetch(input as string, init);
    }) as typeof fetch;

    it("returns to that PC's page after auto or manual sign-in, and stays on front page if refused", async () => {
      const fake = service(), other = accountPc("Other", 60_000), target = accountPc("Scanned", 10 * 60_000);
      const fetchPcs = listing(fake, [other, target]), accountStore = memoryAccountStore(), signIns: string[] = [];
      await load(addressBar(`${ORIGIN}/s/${target.server_id}/#sign-in=google`), fake, accountStore, signIns, fetchPcs);
      await until(() => signIns.length === 1);
      expect(await providerOf(accountStore, signIns[0]!)).toBe("google");
      const went: string[] = [];
      await load(addressBar(await returnOf(fake, signIns[0]!)), fake, accountStore, [], fetchPcs, { navigate: (p) => went.push(p) });
      expect(went).toEqual([`/s/${target.server_id}/`]);

      // a later plain sign-in does not carry that PC
      const later: string[] = [], stLater = memoryAccountStore(), elsewhere: string[] = [];
      await load(addressBar(`${ORIGIN}/#sign-in=github`), fake, stLater, later, fetchPcs);
      await until(() => later.length === 1);
      await load(addressBar(await returnOf(fake, later[0]!)), fake, stLater, [], fetchPcs, { navigate: (p) => elsewhere.push(p) });
      expect(elsewhere.filter((p) => p === `/s/${target.server_id}/`)).toEqual([]);

      // no provider named -> draws sign-in, button press returns to PC
      const s2 = memoryAccountStore(), si2: string[] = [], drawn: RelayShellProps[] = [], went2: string[] = [];
      await load(addressBar(`${ORIGIN}/s/${target.server_id}/`), fake, s2, si2, fetchPcs, { drawn });
      expect(drawn.at(-1)!.state).toMatchObject({ kind: "empty", account: { kind: "signed-out" } });
      expect(si2).toEqual([]);
      drawn.at(-1)!.onSignIn!("github");
      await until(() => si2.length === 1);
      await load(addressBar(await returnOf(fake, si2[0]!)), fake, s2, [], fetchPcs, { navigate: (p) => went2.push(p) });
      expect(went2).toEqual([`/s/${target.server_id}/`]);

      // refused stays on front page
      const s3 = memoryAccountStore(), si3: string[] = [], went3: string[] = [];
      await load(addressBar(`${ORIGIN}/s/${target.server_id}/#sign-in=github`), fake, s3, si3, fetchPcs);
      await until(() => si3.length === 1);
      const state = new URL(si3[0]!).searchParams.get("state") ?? "";
      await load(addressBar(`${ORIGIN}/#error=access_denied&state=${state}`), fake, s3, [], fetchPcs, { navigate: (p) => went3.push(p) });
      expect(went3).toEqual([]);
    });

    it("a sign-in that finishes on the page itself (the phone app's sheet) joins that PC once the account's PCs are read", async () => {
      const fake = service(), other = accountPc("Other", 60_000), target = accountPc("Scanned", 10 * 60_000);
      const fetchPcs = listing(fake, [other, target]);
      await withGlobals({
        Capacitor: {
          isNativePlatform: () => true, PluginHeaders: [{ name: "OvisAuth" }],
          nativePromise: async (_p: string, m: string, o: { url: string }) => m === "authenticate" ? { url: (await fake.fetch(o.url)).headers.get("location") ?? "" } : {},
        },
        fetch: Object.assign(fetchPcs, { preconnect: globalThis.fetch.preconnect }),
      }, async () => {
        const went: string[] = [];
        await load(addressBar(`${ORIGIN}/s/${target.server_id}/#sign-in=github`), fake, memoryAccountStore(), [], fetchPcs, { navigate: (p) => { went.push(p); changed(); } });
        await until(() => went.length > 0);
        expect(went).toEqual([expect.stringMatching(new RegExp(`^/s/${target.server_id}/#offer=`))]);
      });
    });
  });
});
