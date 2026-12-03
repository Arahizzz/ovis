import { afterEach, beforeEach, describe, expect, it, jest, setSystemTime, spyOn } from "bun:test";
import type { ReactElement } from "react";
import { FakeAccountService, WEB_REDIRECT } from "../../../shared/account-service-fake.ts";
import { exportPublicKey, generateKeyPair } from "../../../shared/relay-e2ee.ts";
import { decodeOffer, encodeOffer, type RelayOffer } from "../../../shared/relay-offer.ts";
import { deriveServerId } from "../../../shared/relay-server-proof.ts";
import { RelayShell, type RelayShellProps } from "../../components/RelayShell.tsx";
import { beginSignIn, finishSignIn, SIGN_IN_MS, signInReturn } from "../account/signin.ts";
import { memoryAccountStore, type AccountStore } from "../account/store.ts";
import { stubGlobals } from "../test-helpers.ts";
import type { RelayDevice, ShellDeviceStore } from "./device.ts";
import { createShellTestPage } from "./shell.test.tsx";
import { mountRelayShell } from "./shell.tsx";

const SERVICE = "https://account.ovis.sh";
const ORIGIN = "https://app.ovis.sh";

let waiting: (() => void)[] = [];
const changed = (): void => { for (const wake of waiting.splice(0)) wake(); };
async function until(holds: () => boolean): Promise<void> {
  for (;;) { const next = new Promise<void>((r) => { waiting.push(r); }); if (holds()) return; await next; }
}

const makeOffer = (over: Partial<RelayOffer> = {}): RelayOffer => {
  const key = generateKeyPair().publicKey;
  return { v: 1, server_id: deriveServerId(key), server_public_key: exportPublicKey(key), relay: "wss://relay.ovis.sh", name: "Desk", code: "123456", ...over };
};
const freezeTime = (): number => { const now = Date.now(); setSystemTime(new Date(now)); return now; };
const patchPending = (store: AccountStore, state: string, patch: (p: { offer: RelayOffer; at: number }) => { offer: RelayOffer; at: number }) =>
  store.update("pending", (cur) => ({ ...cur, [state]: { ...cur![state]!, pairing: patch(cur![state]!.pairing!) } }));

interface NativeAuth { readonly asked: string[]; release: () => void }

describe("signing in from a marked pairing's failure screen", () => {
  let browser: ReturnType<typeof createShellTestPage>;
  const restores: Array<() => void> = [];
  beforeEach(() => { browser = createShellTestPage(); });
  afterEach(() => { for (const r of restores.splice(0).reverse()) r(); jest.restoreAllMocks(); setSystemTime(); browser.dispose(); waiting = []; });

  function nativeApp(fake: FakeAccountService, refuse = false): NativeAuth {
    const auth: NativeAuth = { asked: [], release: () => {} };
    const gate = new Promise<void>((r) => { auth.release = r; });
    restores.push(stubGlobals({
      fetch: fake.fetch as typeof fetch,
      Capacitor: {
        isNativePlatform: () => true, PluginHeaders: [{ name: "OvisAuth" }],
        nativePromise: async (_plugin: string, _method: string, options: { url: string }) => {
          auth.asked.push(options.url); changed(); await gate;
          return refuse
            ? { url: `ovis://account/callback?error=access_denied&state=${new URL(options.url).searchParams.get("state")}` }
            : { url: (await fake.fetch(options.url)).headers.get("location") };
        },
      },
    }));
    return auth;
  }

  function page(entryUrl: string, accountStore: AccountStore, fake: FakeAccountService, opened: RelayOffer[], signIns: string[], navigated: string[] = [], saved: RelayDevice[] = [], accountFetch: typeof fetch = fake.fetch as typeof fetch) {
    let props: RelayShellProps | undefined;
    const drawn: RelayShellProps["state"][] = [], devices = [...saved];
    const store: ShellDeviceStore = {
      get: async (id) => devices.find((d) => d.server_id === id), list: async () => [...devices],
      remove: async () => {}, removeRow: async () => false, update: async (_id, change) => change(undefined),
    };
    const find = (node: ReactElement): RelayShellProps => node.type === RelayShell ? node.props as RelayShellProps : find((node.props as { children: ReactElement }).children);
    const mounted = mountRelayShell({
      container: {} as HTMLElement, entryUrl, shellVersion: "0.0.0-test", label: "Test phone", store, accountStore, accountService: SERVICE, accountFetch,
      renderApp: () => { throw new Error("the app is not expected here"); },
      createRoot: () => ({ render(el: ReactElement) { props = find(el); drawn.push(props.state); changed(); }, unmount() {} }),
      open: async (offer) => { opened.push(offer); changed(); throw new Error("stopped after the pairing began"); },
      openSignIn: (url) => { signIns.push(url); changed(); },
      navigate: (path) => { navigated.push(path); changed(); },
      checkPc: async () => ({ kind: "offline", reason: "relay" }), reload: async () => {},
    });
    const current = (): RelayShellProps => { if (!props) throw new TypeError("not rendered"); return props; };
    const failure = (): string | null => { const { state } = current(); return state.kind === "failed" ? state.failure : null; };
    return { mounted, current, failure, navigated, drawn };
  }

  async function stoppedForSignIn(options: { native?: boolean; refuse?: boolean; beforeSignIn?: () => void } = {}) {
    const scannedOffer = makeOffer({ admission: 1 }), fake = new FakeAccountService();
    fake.offerSignIns(["github", "google"], ["github", "google"]);
    fake.signInAs("google", "acct_1");
    const native = options.native ? nativeApp(fake, options.refuse) : null;
    const accountStore = memoryAccountStore(), opened: RelayOffer[] = [], signIns: string[] = [], scannedAt = Date.now();
    const first = page(encodeOffer(scannedOffer, ORIGIN), accountStore, fake, opened, signIns);
    await first.mounted;
    await until(() => first.current().state.kind === "confirm" && !("account" in first.current().state));
    first.current().onPair();
    await until(() => first.failure() === "sign-in-first");
    await until(() => first.current().accountProviders?.join() === "github,google");
    options.beforeSignIn?.();
    first.current().onSignIn?.("google");
    await until(() => signIns.length === 1 || (native?.asked.length ?? 0) === 1);
    const started = signIns[0] ?? native?.asked[0] ?? "", state = new URL(started).searchParams.get("state") ?? "";
    const returnUrl = async () => (await fake.fetch(started)).headers.get("location") ?? "";
    const handOnly = async (url: string) => { const f = page(url, accountStore, fake, opened, []); await f.mounted; await until(() => f.navigated.length === 1); return f; };
    const comeBack = async (url: string, beforePcPage?: () => void) => {
      const front = await handOnly(url); beforePcPage?.();
      const pcSignIns: string[] = [];
      const pcPage = page(new URL(front.navigated[0]!, ORIGIN).href, accountStore, fake, opened, pcSignIns);
      await pcPage.mounted;
      return { front, pcPage, pcSignIns };
    };
    const scanAgain = async (scanned: RelayOffer) => {
      const later = page(encodeOffer(scanned, ORIGIN), accountStore, fake, opened, []);
      await later.mounted; await until(() => later.current().state.kind !== "connecting"); return later;
    };
    return { offer: scannedOffer, scannedAt, fake, accountStore, opened, first, native, state, returnUrl, comeBack, handOnly, scanAgain, deniedUrl: () => `${ORIGIN}/#error=access_denied&state=${state}` };
  }

  it("goes on with the pairing on the PC's own page after a web sign-in, and pairs only on Add and pair", async () => {
    const { offer, accountStore, opened, first, state, returnUrl, comeBack } = await stoppedForSignIn();
    expect(first.current().state).toMatchObject({ kind: "failed", failure: "sign-in-first", account: { kind: "signing-in", provider: "google" } });
    expect((await accountStore.get("pending"))?.[state]?.pairing?.offer).toEqual(offer);
    expect([...browser.sessionStore.keys()].filter((k) => k !== "ovis-launched")).toEqual([]);
    const { front, pcPage } = await comeBack(await returnUrl());
    expect(front.current().state.kind).not.toBe("confirm");
    const link = new URL(front.navigated[0]!, ORIGIN);
    expect([link.pathname, decodeOffer(link.href)]).toEqual([`/s/${offer.server_id}/`, offer]);
    await until(() => { const { state: now } = pcPage.current(); return now.kind === "confirm" && now.account === "unlisted"; });
    expect(pcPage.current().state).toMatchObject({ kind: "confirm", offer });
    expect([pcPage.current().scoped, await accountStore.get("pending"), opened]).toEqual([true, {}, []]);
    pcPage.current().onPair();
    await until(() => opened.length === 1);
    expect(opened[0]).toMatchObject({ server_id: offer.server_id, code: "123456" });
  });

  it("brings a refused web sign-in to the PC's own page with provider & original scan time, and consumes the note once", async () => {
    const scanTime = freezeTime();
    const { offer, accountStore, opened, state, comeBack, scanAgain, deniedUrl } = await stoppedForSignIn();
    expect((await accountStore.get("pending"))?.[state]?.pairing?.at).toBe(scanTime);
    const { pcPage, pcSignIns } = await comeBack(deniedUrl(), () => { setSystemTime(new Date(scanTime + 30_000)); });
    await until(() => { const { state: now } = pcPage.current(); return now.kind === "failed" && now.account?.kind === "signed-out" && now.account.error !== null; });
    expect(pcPage.current().state).toMatchObject({ failure: "sign-in-first", account: { kind: "signed-out", provider: "google" } });
    expect([pcPage.current().scoped, await accountStore.get("pending"), opened, browser.sessionStore.has("ovis-pairing-return")]).toEqual([true, {}, [], false]);
    pcPage.current().onSignIn?.("github");
    await until(() => pcSignIns.length === 1);
    const again = new URL(pcSignIns[0]!).searchParams.get("state") ?? "";
    expect((await accountStore.get("pending"))?.[again]?.pairing?.at).toBe(scanTime);
    const later = await scanAgain(offer);
    await until(() => later.current().state.kind === "confirm");
    expect(later.current().state).toMatchObject({ kind: "confirm", offer });
  });

  it.each(["expired-record", "expired-return", "forged-record"] as const)("rejects %s on the PC page without pairing", async (mode) => {
    const start = freezeTime();
    const { offer, accountStore, opened, state, returnUrl, comeBack, scanAgain } = await stoppedForSignIn();
    if (mode === "expired-record") await patchPending(accountStore, state, (p) => ({ ...p, at: p.at - SIGN_IN_MS - 1 }));
    if (mode === "forged-record") {
      const other = exportPublicKey(generateKeyPair().publicKey);
      await patchPending(accountStore, state, (p) => ({ offer: { ...p.offer, server_public_key: other }, at: p.at - SIGN_IN_MS - 1 }));
    }
    const { pcPage } = await comeBack(await returnUrl(), mode === "expired-return" ? () => { setSystemTime(new Date(start + 2 * 60_000)); } : undefined);
    if (mode === "forged-record") {
      await until(() => pcPage.current().state.kind === "forged");
      expect(browser.sessionStore.has("ovis-pairing-return")).toBe(false);
      const later = await scanAgain(offer);
      await until(() => later.current().state.kind === "confirm");
      expect(later.failure()).toBeNull();
    } else {
      await until(() => pcPage.failure() === "scan-expired");
      expect(pcPage.current().state).toMatchObject({ server_id: offer.server_id, name: "Desk" });
      expect([pcPage.current().scoped, pcPage.drawn.some((d) => d.kind === "confirm")]).toEqual([true, false]);
    }
    expect(opened).toEqual([]);
  });

  it("counts the code's time from scan (not provider tap) and clears pairing-return note on other PC, new QR, bare page, or timeout", async () => {
    let pressedAt = 0;
    const t0 = await stoppedForSignIn({ beforeSignIn: () => { pressedAt = Date.now() + 5 * 60_000; setSystemTime(new Date(pressedAt)); } });
    const at = (await t0.accountStore.get("pending"))?.[t0.state]?.pairing?.at ?? 0;
    expect(at >= t0.scannedAt && at < pressedAt).toBe(true);
    setSystemTime();

    // another PC's scan drops note; original PC asks afresh
    const t1 = await stoppedForSignIn();
    await t1.handOnly(t1.deniedUrl());
    expect(browser.sessionStore.has("ovis-pairing-return")).toBe(true);
    const other = makeOffer({ name: "Lab", code: "654321", admission: 1 });
    expect((await t1.scanAgain(other)).current().state).toMatchObject({ kind: "confirm", offer: other });
    expect(browser.sessionStore.has("ovis-pairing-return")).toBe(false);
    expect((await t1.scanAgain(t1.offer)).current().state).toMatchObject({ kind: "confirm", offer: t1.offer });

    // bare PC page drops note
    const t2 = await stoppedForSignIn();
    await t2.handOnly(t2.deniedUrl());
    await page(`${ORIGIN}/s/${t2.offer.server_id}/`, t2.accountStore, t2.fake, t2.opened, []).mounted;
    expect(browser.sessionStore.has("ovis-pairing-return")).toBe(false);
    expect((await t2.scanAgain(t2.offer)).failure()).toBeNull();

    // stopped navigation: same link expires after 2 min, new QR code is a fresh scan
    const start = freezeTime();
    const t3 = await stoppedForSignIn();
    await t3.handOnly(t3.deniedUrl());
    setSystemTime(new Date(start + 2 * 60_000));
    const sameLink = await t3.scanAgain(t3.offer);
    await until(() => sameLink.failure() === "scan-expired");
    expect(browser.sessionStore.has("ovis-pairing-return")).toBe(false);
    const newCode = await t3.scanAgain({ ...t3.offer, code: "999999" });
    expect([newCode.current().state.kind, newCode.failure()]).toEqual(["confirm", null]);
  });

  it("judges a web return by its own sign-in even if another tab signed in meanwhile", async () => {
    const { fake, accountStore, opened, comeBack, deniedUrl } = await stoppedForSignIn();
    const other = await beginSignIn("github", { store: accountStore, service: SERVICE, redirectUri: WEB_REDIRECT });
    await finishSignIn(signInReturn(new URL((await fake.fetch(other)).headers.get("location") ?? "").hash)!, { store: accountStore, fetch: fake.fetch });
    expect(await accountStore.get("session")).toBeDefined();
    const { pcPage } = await comeBack(deniedUrl());
    await until(() => pcPage.failure() === "sign-in-first");
    expect(pcPage.current().state).toMatchObject({ account: { kind: "signed-out", provider: "google" } });
    expect([pcPage.drawn.some((d) => d.kind === "confirm"), opened]).toEqual([false, []]);
  });

  it("starts no sign-in for an expired scan and marks new pairing vs saved reopen screens", async () => {
    const start = freezeTime();
    const fake = new FakeAccountService();
    fake.offerSignIns(["github", "google"], ["github", "google"]);
    const accountStore = memoryAccountStore(), signIns: string[] = [];
    const scan = page(encodeOffer(makeOffer({ admission: 1 }), ORIGIN), accountStore, fake, [], signIns);
    await scan.mounted;
    await until(() => scan.current().state.kind === "confirm" && !("account" in scan.current().state));
    scan.current().onPair();
    await until(() => scan.failure() === "sign-in-first");
    setSystemTime(new Date(start + SIGN_IN_MS + 1));
    const drawsRandom = spyOn(crypto, "getRandomValues");
    scan.current().onSignIn?.("google");
    expect(drawsRandom).not.toHaveBeenCalled();
    await until(() => scan.failure() === "scan-expired");
    expect([signIns, Object.keys((await accountStore.get("pending")) ?? {})]).toEqual([[], []]);

    // pairing vs reopen mark
    setSystemTime();
    const fresh = makeOffer();
    const p1 = page(encodeOffer(fresh, ORIGIN), accountStore, fake, [], []);
    await p1.mounted; await until(() => p1.current().state.kind === "confirm" && !("account" in p1.current().state));
    p1.current().onPair(); await until(() => p1.current().state.kind === "failed");
    expect(p1.drawn.filter((s) => s.kind === "connecting" || s.kind === "failed").map((s) => "pairing" in s && s.pairing)).toEqual([true, true]);
    const key = await accountStore.key();
    const saved: RelayDevice = { server_id: fresh.server_id, device_id: "12".repeat(8), private_key: key.private_key, public_spki: key.public_spki, label: "Phone", server_public_key: fresh.server_public_key, relay: fresh.relay, name: "Desk" };
    const reopen = page(`${ORIGIN}/s/${fresh.server_id}/`, accountStore, fake, [], [], [], [saved]);
    await reopen.mounted; await until(() => reopen.current().state.kind === "failed");
    const shown = reopen.drawn.filter((s) => s.kind === "connecting" || s.kind === "failed");
    expect([shown.length > 0, shown.some((s) => "pairing" in s)]).toEqual([true, false]);
  });

  it("hands off immediately while directory waits, but drops handoff if another PC's link opens during token exchange", async () => {
    const t1 = await stoppedForSignIn();
    const holdsDir = (async (input: RequestInfo | URL, init?: RequestInit) =>
      new URL(String(input instanceof Request ? input.url : input)).pathname === "/v1/pcs" ? new Promise<Response>(() => {}) : t1.fake.fetch(input as string, init)) as typeof fetch;
    const f1 = page(await t1.returnUrl(), t1.accountStore, t1.fake, t1.opened, [], [], [], holdsDir);
    await until(() => f1.navigated.length === 1);
    expect([new URL(f1.navigated[0]!, ORIGIN).pathname, browser.sessionStore.has("ovis-pairing-return")]).toEqual([`/s/${t1.offer.server_id}/`, true]);

    const t2 = await stoppedForSignIn();
    const held = Promise.withResolvers<void>();
    let trading = false;
    const holdsToken = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input instanceof Request ? input.url : input)).pathname === "/v1/token") { trading = true; changed(); await held.promise; }
      return t2.fake.fetch(input as string, init);
    }) as typeof fetch;
    const f2 = page(await t2.returnUrl(), t2.accountStore, t2.fake, t2.opened, [], [], [], holdsToken);
    await until(() => trading);
    const other = makeOffer({ name: "Lab", code: "654321" }), link = new URL(encodeOffer(other, ORIGIN));
    Object.assign(window.location, { href: link.href, hash: link.hash });
    window.dispatchEvent(new Event("hashchange"));
    await until(() => { const { state } = f2.current(); return state.kind === "confirm" && state.offer.server_id === other.server_id; });
    held.resolve(); await f2.mounted;
    expect([f2.navigated, browser.sessionStore.has("ovis-pairing-return"), t2.offer.server_id !== other.server_id]).toEqual([[], false, true]);
    expect(f2.current().state).toMatchObject({ kind: "confirm", offer: other });
    expect(await t2.accountStore.get("session")).toBeDefined();
  });

  it.each(["confirm-in-place", "pair-expired", "retry-expired", "refused-expired"] as const)("native app sign-in sheet: %s", async (mode) => {
    const start = freezeTime();
    const { offer, accountStore, opened, first, native } = await stoppedForSignIn({ native: true, refuse: mode === "refused-expired" });
    if (mode === "confirm-in-place") {
      expect(first.current().state).toMatchObject({ failure: "sign-in-first", account: { kind: "signing-in", provider: "google" } });
      native!.release();
      await until(() => { const { state } = first.current(); return state.kind === "confirm" && state.account === "unlisted"; });
      expect(first.current().state).toMatchObject({ offer });
      expect([first.current().scoped, await accountStore.get("pending"), opened]).toEqual([true, {}, []]);
      return;
    }
    if (mode === "refused-expired") {
      setSystemTime(new Date(start + SIGN_IN_MS + 1));
      native!.release();
      await until(() => first.failure() === "scan-expired");
      expect(opened).toEqual([]);
      return;
    }
    native!.release();
    await until(() => { const { state } = first.current(); return state.kind === "confirm" && state.account === "unlisted"; });
    if (mode === "retry-expired") {
      first.current().onPair();
      await until(() => first.current().state.kind === "failed" && first.failure() !== "scan-expired");
      expect(opened).toHaveLength(1);
    }
    setSystemTime(new Date(start + SIGN_IN_MS + 1));
    if (mode === "pair-expired") first.current().onPair(); else first.current().onRetry();
    await until(() => first.failure() === "scan-expired");
    expect(opened).toHaveLength(mode === "retry-expired" ? 1 : 0);
  });
});
