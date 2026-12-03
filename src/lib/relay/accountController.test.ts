import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from "bun:test";
import { act, createElement, type ReactElement } from "react";
import type { BlockRecord } from "../../../shared/account-records.ts";
import { exportPublicKey, generateKeyPair } from "../../../shared/relay-e2ee.ts";
import { deriveServerId } from "../../../shared/relay-server-proof.ts";
import { RelayShell, type RelayShellProps } from "../../components/RelayShell.tsx";
import { shellAccountActions, useHostedSignIn, type HostedSignIn } from "../account/hostedSignIn.ts";
import { keepKnownPcs } from "../account/knownPcs.ts";
import { indexedAccountStore, memoryAccountStore } from "../account/store.ts";
import { withRendered } from "../page.fixture.ts";
import { withGlobals } from "../test-helpers.ts";
import type { RelayDevice, ShellDeviceStore } from "./device.ts";
import { createShellTestPage } from "./shell.test.tsx";
import { mountRelayShell, type RelayShellMount } from "./shell.tsx";

const AP = "wss://relay-ap.ovis.sh";
const SERVICE = "https://account.ovis.sh";
const DAY_MS = 86_400_000;

const keyFor = () => { const pair = generateKeyPair(); return { server_id: deriveServerId(pair.publicKey), server_public_key: exportPublicKey(pair.publicKey), publicKey: pair.publicKey }; };
const pathOf = (input: RequestInfo | URL): string => new URL(input instanceof Request ? input.url : String(input)).pathname;
const bearerOf = (init?: RequestInit): string => new Headers(init?.headers).get("authorization") ?? "";
const sessionFor = (account = "acct-test", provider: "github" | "google" = "github", extra: { sign_in_id?: string } = {}) => ({
  service: SERVICE, account, provider,
  access_token: account === "acct-test" ? "access" : `access-${account}`,
  refresh_token: account === "acct-test" ? "refresh" : `refresh-${account}`,
  expires_at: Date.now() + 3_600_000, ...extra,
});
const pcRow = (server_id: string, label: string, over: Record<string, unknown> = {}) => ({
  server_id, label, added_at: new Date(Date.now() - DAY_MS).toISOString(), last_seen_at: new Date(Date.now() - 60_000).toISOString(), public_key: null, relay: AP, ...over,
});
const jsonOk = (body: unknown): Response => ({ status: 200, ok: true, json: async () => body }) as unknown as Response;
const jsonErr = (status: number, body: unknown = {}): Response => ({ status, ok: false, json: async () => body }) as unknown as Response;

async function until(holds: () => boolean, what: string): Promise<void> {
  for (let turn = 0; turn < 10_000; turn++) { if (holds()) return; await Promise.resolve(); }
  throw new Error(`gave up waiting for ${what}`);
}
const drain = async (): Promise<void> => { for (let turn = 0; turn < 500; turn++) await Promise.resolve(); };

describe("the hosted shell's front page", () => {
  let browser: ReturnType<typeof createShellTestPage>;
  let rendered: ReactElement[];
  beforeEach(() => { browser = createShellTestPage(); rendered = []; });
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); browser.dispose(); });

  const deviceStore = (devices: RelayDevice[]): ShellDeviceStore => ({
    async get(id) { return devices.find((d) => d.server_id === id); },
    async list() { return [...devices]; },
    async remove(id) { const at = devices.findIndex((d) => d.server_id === id); if (at >= 0) devices.splice(at, 1); },
    async removeRow(id, row) { const at = devices.findIndex((d) => d.server_id === id && d.device_id === row); if (at < 0) return false; devices.splice(at, 1); return true; },
    async update(id, change) { const next = change(devices.find((d) => d.server_id === id)); const at = devices.findIndex((d) => d.server_id === id); if (at >= 0) devices[at] = next; else devices.push(next); return next; },
  });
  const mountAccount = (over: Partial<RelayShellMount>) => mountRelayShell({
    container: {} as HTMLElement, entryUrl: "https://app.ovis.sh/", shellVersion: "0.0.0-test", label: "Test phone",
    renderApp: () => { throw new Error("the app is not expected here"); },
    createRoot: () => ({ render(element: ReactElement) { rendered.push(element); }, unmount() {} }),
    open: () => Promise.reject(new Error("no connection is expected here")),
    checkPc: async () => ({ kind: "offline", reason: "relay" }), reload: async () => {},
    accountService: SERVICE, accountProviders: ["github"], store: deviceStore([]), ...over,
  });
  const storeWith = async (session = sessionFor()) => { const s = memoryAccountStore(); await s.set("session", session); return s; };
  const last = (): RelayShellProps => {
    let node = rendered.at(-1)!;
    while (node.type !== RelayShell) node = (node.props as { children: ReactElement }).children;
    return node.props as RelayShellProps;
  };
  const account = () => {
    const { state } = last();
    if ((state.kind !== "list" && state.kind !== "empty") || state.account?.kind !== "signed-in") throw new Error(`not the signed-in front page: ${state.kind}`);
    return state.account;
  };
  const waitPcs = (what = "the first read drawn") => until(() => rendered.length > 0 && account().pcs !== null, what);
  const visible = (next: "visible" | "hidden"): void => { browser.setVisibility(next); browser.page.dispatchEvent(new Event("visibilitychange")); };

  it("invalidates an in-flight directory read on sign-out, and reads for a native sign-in started over a stale read", async () => {
    const accountStore = await storeWith();
    const directory = Promise.withResolvers<Response>(), signout = Promise.withResolvers<Response>();
    let reads = 0;
    await mountAccount({
      accountStore,
      accountFetch: async (input) => pathOf(input) === "/v1/pcs" ? (++reads === 1 ? Response.json({ pcs: [] }) : directory.promise) : signout.promise,
    });
    last().onRefreshAccount?.();
    await until(() => reads === 2, "explicit retry");
    shellAccountActions()?.signOut();
    await drain();
    const count = rendered.length;
    directory.resolve(Response.json({ pcs: [pcRow(keyFor().server_id, "Late PC", { added_at: null, last_seen_at: null })] }));
    await drain();
    expect(rendered).toHaveLength(count);
    expect(last().state).toMatchObject({ account: { kind: "signed-out" } });
    signout.resolve(Response.json({}));
    await drain();

    // native sign-in while a pre-sign-out read is still in flight
    rendered = []; reads = 0;
    const store2 = await storeWith();
    const stale = Promise.withResolvers<Response>(), revoked = Promise.withResolvers<Response>(), tokened = Promise.withResolvers<void>();
    try {
      await mountAccount({
        accountProviders: ["github", "apple"], accountStore: store2,
        accountFetch: async (input) => {
          const p = pathOf(input);
          if (p === "/v1/devices/challenge" || p === "/v1/providers") return new Response(null, { status: 404 });
          if (p === "/v1/signout") return revoked.promise;
          return ++reads === 2 ? stale.promise : Response.json({ pcs: [] });
        },
      });
      last().onRefreshAccount?.();
      await until(() => reads === 2, "the read held over the sign-out");
      shellAccountActions()?.signOut();
      await withGlobals({
        Capacitor: { isNativePlatform: () => true, getPlatform: () => "ios", PluginHeaders: [{ name: "OvisAuth" }], nativePromise: async () => ({ idToken: "apple-id-token" }) },
        fetch: Object.assign(async () => { tokened.resolve(); return Response.json({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600, account: "acct-test", provider: "apple" }); }, { preconnect: globalThis.fetch.preconnect }),
      }, async () => {
        last().onSignIn?.("apple");
        await tokened.promise;
        await until(() => { const { state } = last(); return (state.kind === "list" || state.kind === "empty") && state.account?.kind === "signed-in" && state.account.pcs !== null; }, "the new sign-in's directory drawn");
        expect(reads).toBe(3);
      });
    } finally { revoked.resolve(new Response(null, { status: 204 })); stale.resolve(Response.json({ pcs: [] })); }
  });

  it("offers the service's providers, retains the tapped provider, ignores a second tap, and keeps a failed callback provider", async () => {
    await mountAccount({
      accountStore: memoryAccountStore(),
      accountFetch: async (input) => pathOf(input) === "/v1/providers" ? Response.json({ providers: ["github", "google", "apple"], device: ["github"] }) : Response.json({ pcs: [] }),
    });
    await until(() => last().accountProviders?.join() === "github,google,apple", "the service's providers");
    expect(last().state).toMatchObject({ account: { kind: "signed-out" } });

    const s2 = memoryAccountStore(), redirected = Promise.withResolvers<void>();
    await mountAccount({ accountProviders: ["github", "google"], accountStore: s2, openSignIn: () => { redirected.resolve(); } });
    last().onSignIn?.("google");
    last().onSignIn?.("github");
    await redirected.promise;
    expect(last().state).toMatchObject({ account: { kind: "signing-in", provider: "google" } });
    expect(Object.values(await s2.get("pending") ?? {}).map((p) => p.provider)).toEqual(["google"]);

    const s3 = memoryAccountStore();
    await s3.set("pending", { "state-google": { service: SERVICE, provider: "google", state: "state-google", verifier: "verifier-123", redirect_uri: "https://app.ovis.sh/", started_at: Date.now() } });
    await mountAccount({
      entryUrl: "https://app.ovis.sh/#code=bad-code&state=state-google", accountProviders: ["github", "google"], accountStore: s3,
      accountFetch: async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400, headers: { "content-type": "application/json" } }),
    });
    expect(last().state).toMatchObject({ account: { kind: "signed-out", provider: "google", error: "The sign-in did not finish. Try again." } });
  });

  it("refreshes on visibility and every 60 s while visible, never while hidden, and keeps rows through failed reads", async () => {
    jest.useFakeTimers();
    const desk = keyFor(), mini = keyFor(), nuc = keyFor();
    const directory = [pcRow(desk.server_id, "Desk PC"), pcRow(mini.server_id, "Mac mini"), pcRow(nuc.server_id, "nuc", { relay: "wss://relay.ovis.sh" })];
    let answer = () => jsonOk({ pcs: directory }), reads = 0;
    const accountFetch = async (input: RequestInfo | URL): Promise<Response> => {
      if (pathOf(input) !== "/v1/pcs") throw new Error(`unexpected request ${pathOf(input)}`);
      reads += 1;
      return answer();
    };
    const paired: RelayDevice = { server_id: desk.server_id, device_id: "0".repeat(16), private_key: {} as CryptoKey, public_spki: "spki", label: "Test phone", server_public_key: "k", relay: AP, name: "Desk PC" };
    const wantStates = [["Desk PC", "paired"], ["Mac mini", "needs-approval"], ["nuc", "needs-approval"]];

    browser.setVisibility("hidden");
    await mountAccount({ accountStore: await storeWith(), accountFetch, store: deviceStore([paired]) });
    await until(() => reads === 1 && rendered.length > 0 && account().pcs !== null, "the first read drawn");
    expect(account().pcs!.map((pc) => [pc.name, pc.state])).toEqual(wantStates);

    visible("hidden"); jest.advanceTimersByTime(180_000); await drain();
    expect(reads).toBe(1);

    visible("visible");
    await until(() => reads === 2, "the read on coming into view");
    const drawn = rendered.length;
    await until(() => rendered.length > drawn, "that read drawn");
    expect(account().pcs).toHaveLength(3);

    jest.advanceTimersByTime(59_999); await drain(); expect(reads).toBe(2);
    jest.advanceTimersByTime(1); await until(() => reads === 3, "the read at 60 s"); await drain();
    jest.advanceTimersByTime(60_000); await until(() => reads === 4, "the read at 120 s"); await drain();

    answer = () => jsonErr(500, { error: { code: "down" } });
    for (let read = 5; read <= 14; read++) {
      const before = last().state;
      jest.advanceTimersByTime(60_000);
      await until(() => reads === read && last().state !== before, `failed read ${read} drawn`);
      if (read === 5) expect(account().error).toContain("could not be reached");
      await drain();
    }
    expect(account().pcs!.map((pc) => [pc.name, pc.state])).toEqual(wantStates);

    answer = () => jsonOk({ pcs: directory });
    visible("hidden"); jest.advanceTimersByTime(600_000); await drain(); expect(reads).toBe(14);
    const shown = rendered.length;
    visible("visible");
    await until(() => reads === 15 && rendered.length > shown, "the read on coming back drawn");
    expect([account().error, account().pcs?.length]).toEqual([null, 3]);
  });

  it("keeps last listed PCs for offline loads and forgets them once cleared or signed out", async () => {
    const key = keyFor();
    const mac = pcRow(key.server_id, "hasang-uui-MacBookPro", { last_seen_at: new Date(Date.now() - 20 * 3_600_000).toISOString(), public_key: Buffer.from(key.publicKey).toString("hex") });
    let online = true;
    const accountFetch = async (input: RequestInfo | URL): Promise<Response> => {
      if (pathOf(input) !== "/v1/pcs") return new Response(null, { status: 404 });
      if (!online) throw new TypeError("Failed to fetch");
      return jsonOk({ pcs: [mac] });
    };
    const session = sessionFor(), accountStore = await storeWith(session);
    await mountAccount({ accountStore, accountFetch });
    await waitPcs();
    expect(account().pcs!.map((pc) => pc.name)).toEqual(["hasang-uui-MacBookPro"]);

    online = false; rendered = [];
    await mountAccount({ accountStore, accountFetch });
    await until(() => rendered.length > 0 && account().error !== null, "the failed read drawn");
    expect([account().pcs, account().known]).toEqual([[], [{ server_id: mac.server_id, name: "hasang-uui-MacBookPro" }]]);

    keepKnownPcs("acct-test", []);
    const drawn = rendered.length;
    visible("visible");
    await until(() => rendered.length > drawn && account().error !== null, "the next failed read drawn");
    expect(account().known).toBeUndefined();

    shellAccountActions()?.signOut(); await drain();
    rendered = [];
    await accountStore.set("session", session);
    await mountAccount({ accountStore, accountFetch });
    await until(() => rendered.length > 0 && account().error !== null, "the next failed read drawn");
    expect(account().known ?? []).toEqual([]);
  });

  it("deduplicates concurrent reads, preserves code-entry, handles Check again queuing, and signs out if session vanished", async () => {
    const directory = [pcRow(keyFor().server_id, "Desk PC")];
    let reads = 0;
    const held = Promise.withResolvers<void>();
    const accountFetch = async (input: RequestInfo | URL): Promise<Response> => {
      if (pathOf(input) === "/v1/providers") return new Response(null, { status: 404 });
      if (++reads === 1) await held.promise;
      return jsonOk({ pcs: directory });
    };
    const mounted = mountAccount({ accountStore: await storeWith(), accountFetch });
    await until(() => reads === 1 && rendered.length > 0 && account().pcs === null, "first read out");
    visible("visible"); await drain(); expect(reads).toBe(1);
    last().onCodeStart();
    await until(() => last().state.kind === "code-entry", "code entry");
    held.resolve(); await mounted; await drain();
    expect(last().state.kind).toBe("code-entry");

    // Check again while a background read is in flight queues one follow-up read and settles both
    rendered = []; reads = 0;
    const early = Promise.withResolvers<void>();
    const added = [pcRow(keyFor().server_id, "Desk PC", { added_at: new Date(Date.now() - 60_000).toISOString(), last_seen_at: new Date(Date.now() - 1_000).toISOString() })];
    const store2 = await storeWith();
    await mountAccount({
      accountStore: store2,
      accountFetch: async (input) => {
        if (pathOf(input) !== "/v1/pcs") throw new Error(`unexpected ${pathOf(input)}`);
        const r = ++reads;
        if (r === 2) await early.promise;
        return jsonOk({ pcs: r >= 3 ? added : [] });
      },
    });
    await until(() => reads === 1 && rendered.length > 0 && account().pcs?.length === 0, "empty account drawn");
    visible("visible");
    await until(() => reads === 2, "background read out");
    let settled = 0;
    for (let i = 0; i < 2; i++) void Promise.resolve(last().onRefreshAccount?.()).then(() => { settled += 1; });
    await drain();
    expect([reads, settled]).toEqual([2, 0]);
    early.resolve();
    await until(() => settled === 2, "both asks settled");
    expect([reads, account().pcs!.map((pc) => pc.name)]).toEqual([3, ["Desk PC"]]);
    for (const want of [4, 5]) { await last().onRefreshAccount?.(); expect(reads).toBe(want); }

    // session removed before next visibility refresh signs out
    await store2.set("session", undefined);
    visible("visible");
    await until(() => { const { state } = last(); return (state.kind === "list" || state.kind === "empty") && state.account?.kind === "signed-out"; }, "signed-out front page");
  });

  it("coalesces simultaneous visibility + timer refresh triggers into one read", async () => {
    jest.useFakeTimers();
    const directory = [pcRow(keyFor().server_id, "Desk PC")];
    let reads = 0;
    const held = Promise.withResolvers<void>();
    await mountAccount({
      accountStore: await storeWith(),
      accountFetch: async (input) => { if (pathOf(input) !== "/v1/pcs") throw new Error(`unexpected ${pathOf(input)}`); if (++reads > 1) await held.promise; return jsonOk({ pcs: directory }); },
    });
    await until(() => reads === 1 && rendered.length > 0 && account().pcs !== null, "first read drawn");
    visible("visible"); visible("visible");
    await until(() => reads >= 2, "visibility read"); await drain(); expect(reads).toBe(2);
    jest.advanceTimersByTime(60_000); await drain(); expect(reads).toBe(2);
    const drawn = rendered.length;
    held.resolve();
    await until(() => rendered.length > drawn, "read drawn"); await drain();
    expect([reads, account().pcs!.map((pc) => pc.name)]).toEqual([2, ["Desk PC"]]);
  });

  it("tracks another tab's replacement sign-in before read, during read, and when the replacement's read fails", async () => {
    const desk = keyFor();
    // Case 1: replaced before list asked
    const asked: string[] = [];
    const inner = await storeWith(sessionFor("acct-a", "github"));
    let updates = 0;
    const swappingStore: typeof inner = { ...inner, update: (async (name: Parameters<typeof inner.update>[0], change: Parameters<typeof inner.update>[1]) => {
      await inner.update(name, change);
      if (name === "session" && ++updates === 1) await inner.set("session", sessionFor("acct-b", "google"));
    }) as typeof inner.update };
    await mountAccount({
      accountProviders: ["github", "google"], accountStore: swappingStore,
      accountFetch: async (input, init) => {
        if (pathOf(input) === "/v1/providers") return new Response(null, { status: 404 });
        const b = bearerOf(init); asked.push(b);
        return jsonOk({ pcs: b.endsWith("acct-b") ? [pcRow(desk.server_id, "B's PC", { last_seen_at: null })] : [] });
      },
    });
    await waitPcs();
    expect([account().provider, account().pcs?.length, asked.every((b) => b.endsWith("acct-b"))]).toEqual(["google", 1, true]);

    // Case 2: replaced while A's read is in flight
    rendered = [];
    const held2 = Promise.withResolvers<void>();
    let asked2 = 0;
    const store2 = await storeWith(sessionFor("acct-a", "github", { sign_in_id: "id-acct-a" }));
    const mounted2 = mountAccount({
      accountProviders: ["github", "google"], accountStore: store2,
      accountFetch: async (_input, init) => {
        const forB = bearerOf(init).endsWith("acct-b"); asked2 += 1;
        if (!forB) await held2.promise;
        return jsonOk({ pcs: [pcRow(desk.server_id, forB ? "B's PC" : "A's PC", { last_seen_at: null })] });
      },
    });
    await until(() => asked2 === 1, "A asked");
    await store2.set("session", sessionFor("acct-b", "google", { sign_in_id: "id-acct-b" }));
    held2.resolve(); await mounted2; await waitPcs();
    expect([account().provider, account().pcs!.map((pc) => pc.name)]).toEqual(["google", ["B's PC"]]);

    // Case 3: replaced while refresh is in flight and B's read fails -> A's rows are cleared
    rendered = [];
    const held3 = Promise.withResolvers<void>();
    let asked3 = 0;
    const store3 = await storeWith(sessionFor("acct-a", "github", { sign_in_id: "id-acct-a" }));
    await mountAccount({
      accountProviders: ["github", "google"], accountStore: store3,
      accountFetch: async (input, init) => {
        if (pathOf(input) === "/v1/providers") return new Response(null, { status: 404 });
        asked3 += 1;
        if (bearerOf(init).endsWith("acct-b")) return jsonErr(503);
        if (asked3 === 2) await held3.promise;
        return jsonOk({ pcs: [pcRow(desk.server_id, "A's PC", { last_seen_at: null })] });
      },
    });
    await waitPcs();
    expect(account().pcs!.map((pc) => pc.name)).toEqual(["A's PC"]);
    visible("visible");
    await until(() => asked3 === 2, "second read");
    await store3.set("session", sessionFor("acct-b", "google", { sign_in_id: "id-acct-b" }));
    held3.resolve();
    await until(() => asked3 >= 3 && account().provider === "google" && account().error !== null, "B failed");
    expect(account().pcs).toEqual([]);
  });

  it("S32-1: a PC page's Sign out is the overview's: it ends the hosted sign-in and keeps every unsent block", async () => {
    const session = sessionFor("acct-test", "github", { sign_in_id: "s1" });
    const accountStore = await storeWith(session);
    await accountStore.set("unsent_blocks", { r1: { account: session.account, sign_in_id: "s1", records: [{ id: "r1" } as unknown as BlockRecord] } });
    spyOn(indexedAccountStore, "get").mockImplementation((name) => accountStore.get(name));
    const signedOut = Promise.withResolvers<void>();
    await mountAccount({
      accountStore,
      accountFetch: async (input, init) => {
        if (pathOf(input) !== "/v1/signout") return Response.json({ pcs: [] });
        expect(init?.method).toBe("POST");
        signedOut.resolve();
        return Response.json({});
      },
    });
    await waitPcs("signed-in front page");
    let hosted: HostedSignIn | null = null;
    const Probe = (): null => { hosted = useHostedSignIn(); return null; };
    await withRendered(createElement(Probe), async () => {
      expect(hosted).toMatchObject({ provider: "github" });
      await act(async () => { hosted!.signOut(); await signedOut.promise; });
    }, "https://app.ovis.sh/");
    await drain();
    expect([await accountStore.get("session"), Object.keys(await accountStore.get("unsent_blocks") ?? {})]).toEqual([undefined, ["r1"]]);
    expect(last().state).toMatchObject({ account: { kind: "signed-out" } });
  });
});
