import { afterAll, afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { act, createElement, type ComponentProps, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { openPage, type Page } from "../lib/page.fixture.ts";

import { unitHerdrOnly } from "../../scripts/test-herdr.ts";
import { pairingPc } from "../../server/account/pairing.test-helpers.ts";
import { handleRelayRequest } from "../../server/relay/routes.ts";
import { exportPublicKey, generateKeyPair, importPublicKey } from "../../shared/relay-e2ee.ts";
import { decodeOffer, encodeOffer } from "../../shared/relay-offer.ts";
import type { ListAddState } from "../../shared/machines.ts";
import { deriveServerId } from "../../shared/relay-server-proof.ts";
import { CLOSE_ANSWER_MS, listNumberHeld, NAMING_MS } from "../lib/account/addThisPc.ts";
import { AccountServiceError, SignedOutError, type AccountService } from "../lib/account/service.ts";
import type { AccountSession } from "../lib/account/store.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { nativeTransport, setTransport } from "../lib/transport.ts";
import { ADDED_POLL_MS, ADDING_MS, AddThisPc, ANSWER_MS, REOPEN_MS, SIGNED_IN_RETRY_MS, WAITING_MS, type SignInAgain } from "./AccountSection.tsx";

// the real PC of realRelay reads no herdr: its status reads would put their timeouts on this suite's fake timer queue
afterAll(unitHerdrOnly());

const at = Date.parse("2026-11-10T03:00:00Z");
const MARKER = "ovis-add-pc-waiting";
const ACCOUNT = "acct_0123456789abcdef";
const keys = generateKeyPair();
const publicKey = exportPublicKey(keys.publicKey);
const SERVER = deriveServerId(importPublicKey(publicKey));
const offerOf = (key: string, name: string): string => encodeOffer({ v: 1, server_id: deriveServerId(importPublicKey(key)), server_public_key: key, relay: "wss://relay.ovis.sh", name }, "https://app.ovis.sh");
const otherKey = exportPublicKey(generateKeyPair().publicKey);
const OTHER_SERVER = deriveServerId(importPublicKey(otherKey));
const RELIST_MS = 9 * 60_000;
const ADD = "Add this PC to my account";
const ADD_OFF = "Add this PC to my account (relay off)";
const STOP = "Stop waiting";
const KEEP = "Keep waiting";
const WAIT = "On another device of your account, choose Add on desk.";
const ADDING = "Signed in. Adding this PC to your account…";
const LIST_FAIL = "This PC could not be listed in your account. Try again.";
const kept = (ago: number, listed = ago, over: Record<string, unknown> = {}): string => JSON.stringify({ name: "desk", until: at - ago + WAITING_MS, serverId: SERVER, account: ACCOUNT, listedAt: at - listed, ...over });

describe("AddThisPc", () => {
  let page: Page;
  const surfaces = new Map<HTMLDivElement, ReactNode>();
  let nextSurface: number;
  /**
   * what the PC answers: its account, whether it still waits for its first member's enrollment, how the link route
   * fails (null: it gives a link), and the route whose next request never gets an answer (null: every one is answered);
   * its relay (`relay`, what may block it, what a start comes to), whether it has the close route, its device gate,
   * how this browser is in (`via`: one in only through the open device gate is refused the PC's account, as
   * server/dispatch.ts refuses it), whether it is paired and its pairing cookie sticks, and whether its health answers
   */
  let pc: {
    account: string | null; enrolling: boolean; linkError: { status: number; code: string } | null; statusDown: boolean; offer: string; hang: string | null;
    relay: "on" | "off"; blocked: "serve_only" | null; start: "ok" | "off" | "broken"; closeMissing: boolean;
    gate: "open" | "closed"; via: "open" | "loopback" | "device"; paired: boolean; cookieSticks: boolean; healthDown: boolean;
    role: "drive" | "watch";
    healthId?: string | null;
    /** in its account, following its list with no key of its own in it (it came in as the account moved) */
    needsKeys?: boolean;
  };
  let signedIn: string | null;
  /** which sign-in of that account is stored: a sign-in again, or another one, stores the next */
  let signInNo: number;
  /** whether the account service admits this PC in one press (a fresh two-step sign-in), and what the PC answers the press with */
  /** `refusal`: the code the account service refuses a press with while `admits` is false */
  let onePress: { admits: boolean; pcStatus: number; opensAll: boolean; refusal: string };
  let admitted: string[];
  let asked: { path: string; localOnly: boolean }[];
  let directory: string[];
  let hidden: boolean;
  let tab: Page["window"]["sessionStorage"];
  let restore: (() => void)[];
  let puts: string[];
  /** what the account service answers a PUT with instead of listing the PC; null: it lists it */
  let putRefusal: AccountServiceError | null;
  /** the PCs the account lists, as GET /v1/pcs answers; null: none (the default, which no wait reads as a decline) */
  let listedNow: string[] | null;
  let relayRequest: ((path: string, init?: RequestInit) => Promise<Response>) | null;
  /**
   * this PC's add by the account's signed list (/api/account/list/add…): null answers 404, as a PC that follows no list;
   * `start`: what a POST answers (a state, or a refusal), after `started` ran; `now`: what a read answers; `calls`: what
   * was asked of it, in order, with the account this PC was named (POST /api/account/relay-account) at that moment
   */
  let byList: {
    start: ListAddState | { status: number; code: string }; started?: () => void | Promise<void>; now: ListAddState | null;
    calls: { what: string; body: Record<string, unknown> | null; named: string | null }[];
  } | null;
  let namedAs: string | null;
  /** this PC never answers a naming of its account (POST /api/account/relay-account) */
  let hangNaming: boolean;
  const loopbackFetch = globalThis.fetch;
  let held: { listPcs: Promise<void> | null; putPc: Promise<void> | null; session: Promise<void> | null; link: Promise<void> | null; start: Promise<void> | null; close: Promise<void> | null; press: Promise<void> | null };
  /** the account service; `bound` is the account of the one sign-in it acts for (forSignIn), which refuses once another is stored */
  const service = (bound?: string, boundSignIn?: string): AccountService => {
    const mine = (): void => { if (bound !== undefined && (signedIn !== bound || (boundSignIn !== undefined && boundSignIn !== `r-${signInNo}`))) throw new SignedOutError(); };
    return {
      listPcs: async () => { mine(); await held.listPcs; return (listedNow ?? []).map((id) => ({ server_id: id, label: "desk", added_at: new Date(at).toISOString(), last_seen_at: null, public_key: null, relay: null, new_until: null, admitted_at: null, admitted_before_you: false })); },
      putPc: async (id: string) => { mine(); directory.push("putPc"); puts.push(`${signedIn}/${id}`); await held.putPc; if (putRefusal !== null) throw putRefusal; },
      deletePc: async () => { mine(); directory.push("deletePc"); },
      admitPc: async () => { mine(); admitted.push(signedIn ?? ""); if (!onePress.admits) throw new AccountServiceError(403, onePress.refusal, "The sign-in was refused"); return { account: signedIn, new_until: new Date(at + 86_400_000).toISOString() }; },
      session: async () => { await held.session; return signedIn === null ? undefined : { account: signedIn, refresh_token: `r-${signInNo}` }; },
      forSignIn: (session: { account: string; refresh_token?: string }) => service(session.account, session.refresh_token),
    } as unknown as AccountService;
  };
  const hold = (what: "listPcs" | "putPc" | "session" | "link" | "start" | "close" | "press"): (() => void) => {
    let release!: () => void;
    held[what] = new Promise<void>((done) => { release = done; });
    return () => { held[what] = null; release(); };
  };

  function useFakeClock(): void {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(at));
  }

  beforeEach(async () => {
    surfaces.clear();
    nextSurface = 0;
    pc = { account: null, enrolling: false, linkError: null, statusDown: false, offer: offerOf(publicKey, "desk"), hang: null, relay: "on", blocked: null, start: "ok", closeMissing: false, gate: "closed", via: "loopback", paired: false, cookieSticks: true, healthDown: false, role: "drive" };
    signedIn = ACCOUNT;
    signInNo = 0;
    onePress = { admits: false, pcStatus: 200, opensAll: true, refusal: "session_not_fresh" };
    admitted = [];
    asked = [];
    directory = [];
    puts = [];
    putRefusal = null;
    listedNow = null;
    relayRequest = null;
    byList = null;
    namedAs = null;
    hangNaming = false;
    held = { listPcs: null, putPc: null, session: null, link: null, start: null, close: null, press: null };
    page = openPage();
    tab = page.window.sessionStorage;
    hidden = false;
    Object.defineProperty(page.window.document, "hidden", { configurable: true, get: () => hidden });
    page.mirrorGlobals(["location"]);
    const answer = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input instanceof Request ? input.url : input), "http://localhost");
      if (url.hostname === "127.0.0.1" && url.port !== "") return loopbackFetch(input, init);
      const path = url.pathname;
      asked.push({ path, localOnly: new Headers(init?.headers).get("x-ovis-local-only") === "1" });
      if (pc.hang === path) { pc.hang = null; return new Promise<Response>(() => {}); }
      if (path === "/api/account/status" && pc.via === "open") return Response.json({ error: { code: "owner_only", message: "Manage the account from this PC itself, or from a paired device." } }, { status: 403 });
      if (path === "/api/relay/link") await held.link;
      if (path === "/api/relay/start") await held.start;
      if (path === "/api/relay/link/close") await held.close;
      if (relayRequest !== null && (path === "/api/relay/link" || path === "/api/relay/link/close")) return relayRequest(path, init);
      if (path === "/api/account/status" && pc.statusDown) return Response.json({ error: { code: "internal", message: "restarting" } }, { status: 503 });
      if (path === "/api/account/status") return Response.json({ account: pc.account, unlinked: [], removals: [], adds: [], blocked: [], enrolling: pc.enrolling,
        ...(pc.needsKeys === true ? { list: { pinned_list: "f".repeat(64), standing: "in", reason: "no key of its own", needs_keys: true } } : {}) });
      if (path === "/api/relay/start" && pc.start === "broken") return Response.json({ error: { code: "internal", message: "broken" } }, { status: 500 });
      if (path === "/api/relay/start" && pc.start === "off") return Response.json({ phase: "off", relay: "wss://relay.ovis.sh", app: "https://app.ovis.sh", sessions: 0, blocked: null, error: null });
      if (path === "/api/relay/start") {
        if (pc.blocked === null) pc.relay = "on";
        return Response.json({ phase: pc.relay === "on" ? "connecting" : "off", relay: "wss://relay.ovis.sh", app: "https://app.ovis.sh", sessions: 0, blocked: pc.blocked, error: null }, { status: pc.blocked === null ? 200 : 409 });
      }
      if (path === "/api/relay/link/close" && !pc.closeMissing) return Response.json({ ok: true });
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : null;
      if (path === "/api/account/relay-account") namedAs = typeof body?.account === "string" ? body.account : null;
      if (path === "/api/account/relay-account" && hangNaming) return new Promise<Response>(() => {});
      if (byList !== null && path.startsWith("/api/account/list/add")) {
        byList.calls.push({ what: `${init?.method ?? "GET"} ${path}${url.search}`, body, named: namedAs });
        if (path === "/api/account/list/add/cancel") return Response.json(byList.now = { state: "ended", run: String(body?.run), account: ACCOUNT, why: "cancelled" });
        if (path === "/api/account/list/add/confirm") {
          const shown = byList.now;
          if (shown?.state !== "number" || shown.digits !== body?.digits || shown.run !== body?.run) return Response.json({ error: { code: "wrong_number", message: "not that number" } }, { status: 409 });
          return Response.json(byList.now = { state: "confirmed", run: shown.run, account: shown.account, list: shown.list, until: shown.until });
        }
        if (init?.method !== "POST") return Response.json(byList.now ?? { state: "none" });
        await byList.started?.();
        const start = byList.start;
        if ("code" in start) return Response.json({ error: { code: start.code, message: "refused" } }, { status: start.status });
        // a start that answers no_list leaves the PC holding no run: a read by the run asked before answers `replaced`
        byList.now = "run" in start ? start : { state: "replaced" };
        return Response.json(start);
      }
      if (path === "/api/account/relay-account" && onePress.admits) return new Response(null, { status: 204 });
      if (path === "/api/account/one-press") {
        await held.press;
        if (onePress.pcStatus !== 200) return Response.json({ error: { code: "not_found", message: "no such route" } }, { status: onePress.pcStatus });
        pc.account = ACCOUNT;
        return Response.json({ account: ACCOUNT });
      }
      if (path === "/api/health" && pc.healthDown) return Response.json({ error: { code: "internal", message: "restarting" } }, { status: 503 });
      if (path === "/api/health") {
        const id = pc.healthId === undefined ? decodeOffer(pc.offer)!.server_id : pc.healthId;
        return Response.json({ security: { pairing_gate: pc.gate, token_configured: false }, auth: { required: false, authenticated: true, via: pc.via, role: pc.role }, web_ui: { boot_id: "boot", revision: null, ...(id === null ? {} : { server_id: id }) } });
      }
      if (path === "/api/relay") return Response.json({ phase: pc.relay === "on" ? "online" : "off", relay: "wss://relay.ovis.sh", app: "https://app.ovis.sh", sessions: 0, blocked: null, error: null });
      if (path === "/api/devices") return Response.json({ devices: pc.paired ? [{ id: "dev_1", label: "this browser", current: true }] : [] });
      if (path === "/api/devices/pair/start") return Response.json({ code: "123456", expires_at: at + 60_000 });
      if (path === "/api/devices/pair") { pc.paired = pc.cookieSticks; if (pc.paired) pc.via = "device"; return Response.json({ ok: true }); }
      if (path === "/api/relay/link" && pc.relay === "off") return Response.json({ error: { code: "relay_off", message: "Start the relay before pairing." } }, { status: 409 });
      if (path === "/api/relay/link") return pc.linkError === null ? Response.json({ url: pc.offer, window_id: links().toString(16).padStart(32, "0") }) : Response.json({ error: { code: pc.linkError.code, message: "refused" } }, { status: pc.linkError.status });
      return Response.json({ error: { code: "not_found", message: "no such route" } }, { status: 404 });
    };
    setTransport({ ...nativeTransport, fetch: answer });
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(answer as typeof fetch);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    restore = [() => fetchSpy.mockRestore(), () => warn.mockRestore()];
    // Finish the page's initial load before counting application timers.
    await page.window.happyDOM.waitUntilComplete();
    useFakeClock();
  });
  afterEach(async () => {
    jest.useRealTimers();
    await page.close();
    setTransport(nativeTransport);
    for (const undo of restore) undo();
  });

  const unbound = (): AccountService => service();
  const settle = async (): Promise<void> => { await act(async () => { for (let turn = 0; turn < 200; turn++) await Promise.resolve(); }); };
  const advance = async (ms: number): Promise<void> => { act(() => { jest.advanceTimersByTime(ms); }); await settle(); };
  // The same page can show this action in welcome and Settings at once. Each copy can leave independently.
  const renderSurfaces = () => page.render([...surfaces].map(([surface, node]) => createPortal(node, surface, surface.id)));
  async function draw(node: ReactNode): Promise<HTMLDivElement> {
    const surface = page.container.ownerDocument.createElement("div");
    surface.id = `copy-${nextSurface++}`;
    page.container.after(surface);
    surfaces.set(surface, node);
    await renderSurfaces();
    await settle();
    return surface;
  }
  async function remove(surface: HTMLDivElement): Promise<void> {
    surfaces.delete(surface);
    await renderSurfaces();
    surface.remove();
  }
  const mount = (signedInAs: string | null = null, adds = true, extra: Partial<ComponentProps<typeof AddThisPc>> = {}): Promise<HTMLDivElement> => {
    let fresh = signedInAs === null ? null : { account: signedInAs, adds };
    const signedInHere = (): { account: string; adds: boolean } | null => { const taken = fresh; fresh = null; return taken; };
    return draw(createElement(SettingsProvider, { children: createElement(AddThisPc, { service: unbound, signedInHere, opensAll: () => onePress.opensAll, ...extra }) }));
  };
  const words = (surface: HTMLDivElement): string => [...surface.querySelectorAll("p")].map((node) => node.textContent ?? "").join("\n");
  /** A button as these tests name it: the relay-off offer reads like the plain one, and is told apart by its mark. */
  const named = (node: HTMLButtonElement): string => `${node.textContent}${node.dataset.relay === "off" ? " (relay off)" : ""}`;
  const press = async (surface: HTMLDivElement, label: string): Promise<void> => {
    const matches = [...surface.querySelectorAll("button")].filter((node) => named(node) === label);
    const [button] = matches;
    if (!button || matches.length !== 1) throw new Error(`Expected one button named ${label}, found ${matches.length}`);
    await act(async () => { button.click(); });
    await settle();
  };
  const buttons = (surface: HTMLDivElement): string[] => [...surface.querySelectorAll("button")].map(named);
  const paths = (): string[] => asked.map((request) => request.path);
  const countPath = (path: string): number => asked.filter((request) => request.path === path).length;
  const links = (): number => countPath("/api/relay/link");
  const closes = (): number => countPath("/api/relay/link/close");
  const passes = (): number => countPath("/api/account/relay-account");
  const windowPaths = (): string[] => asked.filter(({ path }) => path === "/api/relay/link" || path === "/api/relay/link/close").map(({ path }) => path);
  const marker = (): Record<string, unknown> | null => { const raw = tab.getItem(MARKER); return raw === null ? null : JSON.parse(raw) as Record<string, unknown>; };
  const setHostPage = (id: string): void => { page.stubGlobals({ location: { pathname: `/s/${id}/`, origin: "http://localhost" } }); };
  const blockStorage = (): void => { Object.defineProperty(window, "sessionStorage", { configurable: true, get() { throw new Error("blocked"); } }); };
  const show = async (value: boolean): Promise<void> => { hidden = value; await act(async () => { page.window.document.dispatchEvent(new page.window.Event("visibilitychange")); }); };
  const waitingFrom = async (extra: Partial<ComponentProps<typeof AddThisPc>> = {}): Promise<HTMLDivElement> => {
    const renderer = await mount(null, true, extra);
    await press(renderer, ADD);
    return renderer;
  };
  const withRelay = async (run: (relay: Awaited<ReturnType<typeof realRelay>>) => Promise<void>): Promise<void> => {
    const relay = await realRelay();
    try { await run(relay); } finally { await relay.close(); }
  };

  async function realRelay() {
    // Keep the fixture server's background tasks off the browser's fake timer queue.
    jest.useRealTimers();
    const fixture = await pairingPc();
    useFakeClock();
    const { context } = fixture.app;
    const base = `http://127.0.0.1:${fixture.app.port}`;
    relayRequest = (path, init) => {
      const headers = new Headers(init?.headers);
      headers.set("origin", base);
      return handleRelayRequest(new Request(base + path, { ...init, headers }), path, context, null, true, true);
    };
    pc.healthId = context.services.relay.currentIdentity()?.server_id ?? null;
    return {
      approvals: context.services.relay.approvals,
      copyLink: () => fixture.local("/api/relay/link", { method: "POST", headers: { "x-herdr-update": "1" } }),
      close: fixture.close,
    };
  }

  test("after the press it says what to do on any signed-in device, and keeps the wait for a reload", async () => {
    const renderer = await waitingFrom();
    expect(words(renderer)).toContain(WAIT);
    expect(buttons(renderer)).toEqual([STOP]);
    expect(directory).toEqual(["putPc"]);
    expect(marker()).toEqual({ name: "desk", until: at + WAITING_MS, serverId: SERVER, account: ACCOUNT, listedAt: at });
  });

  test("one press: when the account service admits this PC, the press adds it with no digits and no wait", async () => {
    onePress.admits = true;
    const renderer = await waitingFrom();
    expect(words(renderer)).toContain("Added");
    expect(words(renderer)).not.toContain(WAIT);
    expect([directory, admitted]).toEqual([["putPc"], [ACCOUNT]]);
    expect(paths()).toContain("/api/account/one-press");
    // the window the listing opened is closed again, and no wait is kept for a reload
    expect(paths()).toContain("/api/relay/link/close");
    expect(tab.getItem(MARKER)).toBeNull();
    await advance(REOPEN_MS);
    expect(links()).toBe(1);
  });

  test("a one press that answers after its attempt was given up clears no wait and closes no window a newer attempt owns", async () => {
    onePress.admits = true;
    const release = hold("press");
    const renderer = await mount(ACCOUNT);
    await advance(ADDING_MS);
    expect(buttons(renderer)).toEqual([ADD]);
    // a newer press waits with digits: its wait is kept, its window open
    onePress.admits = false;
    await press(renderer, ADD);
    expect(tab.getItem(MARKER)).not.toBeNull();
    const closedBefore = closes();
    onePress.pcStatus = 200;
    release();
    await settle();
    expect(tab.getItem(MARKER)).not.toBeNull();
    expect(closes()).toBe(closedBefore);
    expect(words(renderer)).toContain(WAIT);
  });

  test("PADD-5: a one-press success tells its owner once, so the account's list is read again", async () => {
    onePress.admits = true;
    let told = 0;
    const renderer = await waitingFrom({ onListed: () => { told++; } });
    expect(words(renderer)).toContain("Added");
    expect(told).toBe(1);
  });

  test.each([
    ["one press refused by the account service (no two-step sign-in, a stale sign-in, the daily cap) keeps today's digit wait, and the PC is never asked",
      () => {}, [ACCOUNT], false],
    ["a PC whose step-2 switch is off is never tried in one press: the account service is not asked, and the digit wait comes",
      () => { onePress.admits = true; onePress.opensAll = false; }, [], false],
    ["a PC without the one-press route (an older Ovis, or the step-2 switch off) keeps today's digit wait",
      () => { onePress.admits = true; onePress.pcStatus = 404; }, [ACCOUNT], true],
  ] as const)("%s", async (_name, setup, expectAdmitted, callsPc) => {
    setup();
    const renderer = await waitingFrom();
    expect([directory, admitted]).toEqual([["putPc"], [...expectAdmitted]]);
    expect(paths().includes("/api/account/one-press")).toBe(callsPc);
    expect(words(renderer)).toContain(WAIT);
    expect(buttons(renderer)).toEqual([STOP]);
  });

  describe("sign in again from the wait", () => {
    const OFFER = "Sign in again now to add it right away.";
    const NO_TWO_STEP = "This sign-in has no two-step sign-in.";
    const OTHER_WAYS = "Add this PC from another device of your account and approve the number it shows here, or scan this PC's QR code with your phone.";
    const TURN_ON = "To add it in one press, turn on two-step sign-in with your sign-in provider and sign in again.";
    /**
     * this page's own sign-in again, as these tests make it: `comes` says what the fresh sign-in comes to (a two-step
     * one or a plain one stored in the old one's place, another account's stored nowhere, a failure, no end yet, a
     * two-step one held until `release`, or a two-step one that another sign-in of the account replaces at once)
     */
    let comes: "two-step" | "plain" | "other" | "fail" | "open" | "held" | "replaced";
    let calls: { account: string; signal: AbortSignal }[];
    let installs: number;
    let release: () => void;
    /** stores the fresh sign-in in the old one's place, only while it is still wanted at that write */
    const install = (wanted: () => boolean): AccountSession | null => {
      if (!wanted()) return null;
      installs++;
      signInNo++;
      return { account: ACCOUNT, refresh_token: `r-${signInNo}` } as AccountSession;
    };
    const signInAgain: SignInAgain = (from, { signal, wanted }) => {
      calls.push({ account: from.account, signal });
      switch (comes) {
        case "two-step": onePress.admits = true; return Promise.resolve(install(wanted));
        case "plain": return Promise.resolve(install(wanted));
        case "other": return Promise.resolve(null);
        case "fail": return Promise.reject(new Error("no sign-in"));
        case "open": return new Promise<AccountSession | null>((_, reject) => signal.addEventListener("abort", () => reject(new DOMException("cancelled", "AbortError"))));
        case "held": return new Promise<AccountSession | null>((done) => { release = () => { onePress.admits = true; done(install(wanted)); }; });
        case "replaced": {
          onePress.admits = true;
          const fresh = install(wanted);
          signInNo++;
          return Promise.resolve(fresh);
        }
      }
    };
    const waitingWithOffer = (): Promise<HTMLDivElement> => waitingFrom({ signInAgain });
    beforeEach(() => { comes = "two-step"; calls = []; installs = 0; });
    const pressedOnce = (renderer: HTMLDivElement): void => {
      expect(admitted).toEqual([ACCOUNT]);
      expect(paths()).not.toContain("/api/account/one-press");
      expect(words(renderer)).not.toContain("Added");
    };

    test("Stop waiting in another copy of the screen while the sign-in is out: the fresh sign-in is not stored and nothing is pressed", async () => {
      comes = "held";
      const renderer = await waitingWithOffer();
      const other = await mount();
      expect(buttons(other)).toEqual([STOP]);
      await press(renderer, "Sign in again");
      await press(other, STOP);
      act(() => { release(); });
      await settle();
      expect(installs).toBe(0);
      pressedOnce(renderer);
    });

    test("Stop waiting in another copy before Sign in again is pressed here: no sign-in starts, nothing is stored or pressed", async () => {
      const renderer = await waitingWithOffer();
      const other = await mount();
      await press(other, STOP);
      // this copy has not polled since: it still shows the offer, and the press finds the wait gone
      await press(renderer, "Sign in again");
      await settle();
      expect(installs).toBe(0);
      pressedOnce(renderer);
      expect(buttons(renderer)).not.toContain("Sign in again");
    });

    test("a screen closed while its sign-in again is out stores nothing and presses nothing", async () => {
      comes = "held";
      const renderer = await waitingWithOffer();
      await press(renderer, "Sign in again");
      await remove(renderer);
      act(() => { release(); });
      await settle();
      expect(installs).toBe(0);
      // the screen is gone: what reached the service and the PC says it all (only the first, refused press)
      expect(admitted).toEqual([ACCOUNT]);
      expect(paths()).not.toContain("/api/account/one-press");
    });

    test("another sign-in of the account stored after the fresh one: the retry presses with no sign-in but the fresh one", async () => {
      comes = "replaced";
      const renderer = await waitingWithOffer();
      await press(renderer, "Sign in again");
      expect(installs).toBe(1);
      pressedOnce(renderer);
      expect(words(renderer)).toContain(WAIT);
    });

    test("the address answers for another PC once the sign-in is back: nothing is listed or pressed for that PC", async () => {
      comes = "held";
      const renderer = await waitingWithOffer();
      await press(renderer, "Sign in again");
      pc.offer = offerOf(otherKey, "other");
      act(() => { release(); });
      await settle();
      expect(puts).toEqual([`${ACCOUNT}/${SERVER}`]);
      pressedOnce(renderer);
      expect(buttons(renderer)).toEqual([STOP]);
    });

    test("a listing refused for an old sign-in with no key offers Sign in again here, then lists and adds with the fresh one", async () => {
      putRefusal = new AccountServiceError(403, "session_not_fresh", "Sign in again on this device first");
      const renderer = await waitingWithOffer();
      expect(words(renderer)).toContain("Sign in again to add it: your sign-in is more than ten minutes old.");
      expect(words(renderer)).not.toContain(LIST_FAIL);
      expect(buttons(renderer)).toEqual(["Sign in again"]);
      expect(admitted).toEqual([]);
      // the fresh sign-in lists the PC, and its one press adds it
      putRefusal = null;
      await press(renderer, "Sign in again");
      expect(calls.map((call) => call.account)).toEqual([ACCOUNT]);
      expect(installs).toBe(1);
      expect(puts).toEqual([`${ACCOUNT}/${SERVER}`, `${ACCOUNT}/${SERVER}`]);
      expect(admitted).toEqual([ACCOUNT]);
      expect(words(renderer)).toContain("Added");
    });

    test("a Sign in again for a refused listing that does not finish says so and offers it again", async () => {
      putRefusal = new AccountServiceError(403, "session_not_fresh", "Sign in again on this device first");
      comes = "fail";
      const renderer = await waitingWithOffer();
      await press(renderer, "Sign in again");
      expect(words(renderer)).toContain("The sign-in did not finish. Try again.");
      expect(buttons(renderer)).toEqual(["Sign in again"]);
      expect(puts).toEqual([`${ACCOUNT}/${SERVER}`]);
    });

    test("a one press refused for the sign-in itself offers to sign in again, beside Stop waiting", async () => {
      const renderer = await waitingWithOffer();
      expect(words(renderer)).toContain(WAIT);
      expect(words(renderer)).toContain(OFFER);
      expect(buttons(renderer)).toEqual(["Sign in again", STOP]);
      expect(calls).toEqual([]);
    });

    test("a fresh two-step sign-in adds the PC in one press, under the same account", async () => {
      const renderer = await waitingWithOffer();
      await press(renderer, "Sign in again");
      expect(calls.map((call) => call.account)).toEqual([ACCOUNT]);
      expect(admitted).toEqual([ACCOUNT, ACCOUNT]);
      expect(paths()).toContain("/api/account/one-press");
      expect(words(renderer)).toContain("Added");
      expect(tab.getItem(MARKER)).toBeNull();
    });

    test("a sign-in without two-step is told so and what works, and is offered no sign-in again", async () => {
      onePress.refusal = "two_step_required";
      const renderer = await waitingWithOffer();
      expect(admitted).toEqual([ACCOUNT]);
      expect(words(renderer)).toContain(WAIT);
      expect(words(renderer)).toContain(`${NO_TWO_STEP} ${OTHER_WAYS} ${TURN_ON}`);
      expect(words(renderer)).not.toContain(OFFER);
      expect(buttons(renderer)).toEqual([STOP]);
      expect(calls).toEqual([]);
    });

    test.each([
      ["still refused as not fresh", "session_not_fresh", `This PC was not added in one press. ${OTHER_WAYS}`],
      ["found to have no two-step", "two_step_required", `${NO_TWO_STEP} ${OTHER_WAYS} ${TURN_ON}`],
    ] as const)("a fresh sign-in that is %s goes back to the wait with no second offer, and says why", async (_case, refusal, said) => {
      comes = "plain";
      const renderer = await waitingWithOffer();
      onePress.refusal = refusal;
      await press(renderer, "Sign in again");
      expect(admitted).toEqual([ACCOUNT, ACCOUNT]);
      expect(words(renderer)).toContain(WAIT);
      expect(words(renderer)).toContain(said);
      expect(words(renderer)).not.toContain(OFFER);
      expect(buttons(renderer)).toEqual([STOP]);
    });

    test.each([
      ["another account's sign-in adds nothing: the plain wait goes on", "other", null],
      ["a failed sign-in adds nothing: the plain wait goes on, and the failure is said", "fail", "The sign-in did not finish. Try again."],
    ] as const)("%s", async (_name, outcome, extraWords) => {
      comes = outcome;
      const renderer = await waitingWithOffer();
      await press(renderer, "Sign in again");
      expect(admitted).toEqual([ACCOUNT]);
      expect(words(renderer)).toContain(WAIT);
      if (extraWords === null) expect(words(renderer)).not.toContain(OFFER);
      else expect(words(renderer)).toContain(extraWords);
      expect(buttons(renderer)).toEqual([STOP]);
    });

    test("Stop waiting still stops, also while the sign-in again is under way, which then adds nothing", async () => {
      comes = "open";
      const renderer = await waitingWithOffer();
      await press(renderer, "Sign in again");
      expect(words(renderer)).toContain("Finish signing in in your browser.");
      expect(buttons(renderer)).toEqual(["Cancel", STOP]);
      await press(renderer, STOP);
      expect(calls[0]!.signal.aborted).toBe(true);
      expect(buttons(renderer)).toEqual([ADD]);
      expect(tab.getItem(MARKER)).toBeNull();
      expect(admitted).toEqual([ACCOUNT]);
    });
  });

  test("tells its owner once when the press listed the PC, so the account's list is read again", async () => {
    const told: string[][] = [];
    const renderer = await mount(null, true, { onListed: () => { told.push([...directory]); }, opensAll: undefined });
    expect(told).toEqual([]);
    await press(renderer, ADD);
    expect(told).toEqual([["putPc"]]);
    await advance(REOPEN_MS);
    expect(told).toHaveLength(1);
  });

  test("opens the window again every 30 seconds, approve-here only, with no directory write", async () => {
    await waitingFrom();
    expect(links()).toBe(1);
    await advance(REOPEN_MS - 1);
    expect(links()).toBe(1);
    await advance(1);
    expect(links()).toBe(2);
    for (let tick = 0; tick < 3; tick++) await advance(REOPEN_MS);
    expect(links()).toBe(5);
    expect(asked.filter((request) => request.path === "/api/relay/link").every((request) => request.localOnly)).toBe(true);
    expect(directory).toEqual(["putPc"]);
    // (and the screen read once, before its offer, what this browser may do on the PC, then before every reopen which PC answers;
    // the one listing asked the PC for its own proof, then, named the account once more, whether it adds itself by the account's list)
    expect(new Set(paths())).toEqual(new Set(["/api/account/status", "/api/health", "/api/relay/link", "/api/account/pc-proof", "/api/account/relay-account", "/api/account/list/add"]));
    expect(countPath("/api/account/pc-proof")).toBe(1);
    expect(countPath("/api/health")).toBe(5);
    expect(passes()).toBe(2);
    expect(countPath("/api/account/list/add")).toBe(1);
  });

  test("goes on reopening after a refused attempt, as while Ovis restarts", async () => {
    const renderer = await waitingFrom();
    pc.linkError = { status: 503, code: "internal" };
    await advance(REOPEN_MS);
    pc.linkError = null;
    await advance(REOPEN_MS);
    expect(links()).toBe(3);
    expect(buttons(renderer)).toEqual([STOP]);
  });

  test("reopens nothing while the page is hidden, and at once when it shows again", async () => {
    await waitingFrom();
    await show(true);
    await settle();
    for (let tick = 0; tick < 4; tick++) await advance(REOPEN_MS);
    expect(links()).toBe(1);
    await show(false);
    await settle();
    expect(links()).toBe(2);
  });

  test("a periodic relist that sees the PC bind during its directory read ends the wait without writing", async () => {
    const renderer = await waitingFrom();
    // The hidden page still relists but neither polls membership nor reopens on its own.
    await show(true);
    const release = hold("listPcs");
    await advance(RELIST_MS);
    expect(links()).toBe(2);
    pc.account = ACCOUNT;
    release();
    await settle();
    expect(directory).toEqual(["putPc"]);
    expect(words(renderer)).toContain("Added");
    expect(buttons(renderer)).toEqual([]);
    expect(tab.getItem(MARKER)).toBeNull();
    expect(windowPaths()).toEqual(["/api/relay/link", "/api/relay/link", "/api/relay/link/close"]);
  });

  test("an Add press closes the window it opened if the PC binds during the directory read", async () => {
    const renderer = await mount();
    const release = hold("listPcs");
    await press(renderer, ADD);
    expect(links()).toBe(1);
    pc.account = ACCOUNT;
    release();
    await settle();
    expect(words(renderer)).toContain("Added");
    expect(directory).toEqual([]);
    expect(tab.getItem(MARKER)).toBeNull();
    expect(windowPaths()).toEqual(["/api/relay/link", "/api/relay/link/close"]);
  });

  test("a retry that finds membership leaves an independently opened codeless window open", () => withRelay(async (relay) => {
    const renderer = await mount();
    const release = hold("listPcs");
    await press(renderer, ADD);
    expect(relay.approvals.windowOpen()).toBe(true);
    pc.account = ACCOUNT;
    expect((await relay.copyLink()).status).toBe(200);
    release();
    await settle();
    expect(words(renderer)).toContain("Added");
    expect(relay.approvals.windowOpen()).toBe(true);
  }));

  test("a periodic relist finding membership closes its window even when session storage is blocked", () => withRelay(async (relay) => {
    blockStorage();
    const renderer = await waitingFrom();
    expect(buttons(renderer)).toEqual([STOP]);
    await show(true);
    const release = hold("listPcs");
    await advance(RELIST_MS);
    expect(links()).toBe(2);
    expect(relay.approvals.windowOpen()).toBe(true);
    pc.account = ACCOUNT;
    release();
    await settle();
    expect(words(renderer)).toContain("Added");
    expect(relay.approvals.windowOpen()).toBe(false);
  }));

  test("says by itself that the PC is in the account once a device added it, and then asks nothing more", async () => {
    const renderer = await waitingFrom();
    await advance(ADDED_POLL_MS);
    expect(buttons(renderer)).toEqual([STOP]);
    pc.account = ACCOUNT;
    await advance(ADDED_POLL_MS);
    expect(words(renderer)).toContain("Added");
    expect(words(renderer)).not.toContain("acct_");
    expect(buttons(renderer)).toEqual([]);
    expect(tab.getItem(MARKER)).toBeNull();
    const before = asked.length;
    await advance(WAITING_MS);
    expect(asked.length).toBe(before);
    expect(jest.getTimerCount()).toBe(0);
    expect(words(renderer)).toContain("Added");
  });

  test("a reloaded tab that was waiting goes on waiting and opens the window, without a press or a directory write", async () => {
    tab.setItem(MARKER, kept(20 * 60_000, 60_000));
    const renderer = await mount();
    expect(words(renderer)).toContain("choose Add on desk.");
    expect(links()).toBe(1);
    expect(asked.filter((request) => request.path === "/api/relay/link")[0]!.localOnly).toBe(true);
    expect(directory).toEqual([]);
    // the reload starts no new thirty minutes: the wait ends when the press's would have
    await advance(10 * 60_000);
    expect(words(renderer)).toContain("This PC stopped waiting after 30 minutes.");
  });

  test("a reloaded tab whose wait ran out, or whose marker is not one, offers the button and opens nothing", async () => {
    for (const stale of [kept(WAITING_MS + 1), kept(-60_000), "{", JSON.stringify({ name: 3, until: "soon" }), JSON.stringify({ name: "desk", until: at + 10 * 60_000 })]) {
      tab.setItem(MARKER, stale);
      const renderer = await mount();
      expect(buttons(renderer)).toEqual([ADD]);
      expect(tab.getItem(MARKER)).toBeNull();
    }
    expect(links()).toBe(0);
  });

  test("a reloaded tab finds the PC added meanwhile and says so", async () => {
    tab.setItem(MARKER, kept(20 * 60_000));
    pc.account = ACCOUNT;
    const renderer = await mount();
    expect(words(renderer)).toContain("Added");
    expect(tab.getItem(MARKER)).toBeNull();
    expect(links()).toBe(0);
  });

  test("a wait kept under another account, or with no sign-in now, is not taken up: the offer, and nothing opened or listed", async () => {
    for (const now of ["acct_someone_else", null]) {
      signedIn = now;
      tab.setItem(MARKER, kept(60_000));
      const renderer = await mount();
      expect(buttons(renderer)).toEqual([ADD]);
      expect(tab.getItem(MARKER)).toBeNull();
      await advance(RELIST_MS + REOPEN_MS);
    }
    expect(links()).toBe(0);
    expect(directory).toEqual([]);
  });

  test("a wait kept for another PC of the hosted app is not taken up on this one's page", async () => {
    setHostPage(OTHER_SERVER);
    tab.setItem(MARKER, kept(60_000));
    const renderer = await mount();
    expect(buttons(renderer)).toEqual([ADD]);
    expect(tab.getItem(MARKER)).toBeNull();
    await advance(RELIST_MS + REOPEN_MS);
    expect(links()).toBe(0);
    expect(directory).toEqual([]);
    tab.setItem(MARKER, kept(60_000));
    pc.account = ACCOUNT;
    expect((await mount()).childNodes).toHaveLength(0);
  });

  test.each([
    ["a wait kept for this PC of the hosted app goes on, on its own page", undefined],
    ["on the hosted app's page for the PC, which names it, a PC that does not say which PC it is still gets its window", null],
  ] as const)("%s", async (_name, healthId) => {
    setHostPage(SERVER);
    tab.setItem(MARKER, kept(60_000));
    pc.healthId = healthId;
    expect(buttons(await mount())).toEqual([STOP]);
    expect(links()).toBe(1);
  });

  test("an address that now answers for another PC ends the wait kept for the first, with no window opened on that PC and nothing listed", async () => {
    tab.setItem(MARKER, kept(60_000));
    pc.offer = offerOf(otherKey, "laptop");
    const renderer = await mount();
    expect(buttons(renderer)).toEqual([ADD]);
    expect(tab.getItem(MARKER)).toBeNull();
    // which PC answers was read from its health, which opens nothing
    expect(links()).toBe(0);
    await advance(RELIST_MS + REOPEN_MS);
    expect(links()).toBe(0);
    expect(directory).toEqual([]);
  });

  test("an address that changes PC between that read and the window ends the wait as before, once the window says so", async () => {
    tab.setItem(MARKER, kept(60_000));
    pc.offer = offerOf(otherKey, "laptop");
    pc.healthId = SERVER;
    const renderer = await mount();
    expect(buttons(renderer)).toEqual([ADD]);
    expect(tab.getItem(MARKER)).toBeNull();
    expect(links()).toBe(1);
    expect(directory).toEqual([]);
    // that request opened a window on the other PC, where no screen waits: closed again, after it was opened
    expect(windowPaths()).toEqual(["/api/relay/link", "/api/relay/link/close"]);
    await advance(RELIST_MS + REOPEN_MS);
    expect(windowPaths()).toHaveLength(2);
  });

  test("a reloaded tab whose address now answers for another PC, already in the account, does not say the PC that waited was added", async () => {
    tab.setItem(MARKER, kept(20 * 60_000));
    pc.offer = offerOf(otherKey, "laptop");
    pc.account = ACCOUNT;
    const renderer = await mount();
    expect(renderer.childNodes).toHaveLength(0);
    expect(tab.getItem(MARKER)).toBeNull();
    expect(links()).toBe(0);
  });

  test("an address that starts answering for another PC of the account under a waiting screen does not say the PC that waited was added", async () => {
    const renderer = await waitingFrom();
    pc.offer = offerOf(otherKey, "laptop");
    pc.account = ACCOUNT;
    await advance(ADDED_POLL_MS);
    expect(renderer.childNodes).toHaveLength(0);
    expect(tab.getItem(MARKER)).toBeNull();
    expect(links()).toBe(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  test("a PC that does not say which PC it is gets no window from a wait taken up again, and is not said to be added", async () => {
    tab.setItem(MARKER, kept(60_000));
    pc.healthId = null;
    const renderer = await mount();
    expect(buttons(renderer)).toEqual([STOP]);
    await advance(REOPEN_MS);
    expect(links()).toBe(0);
    pc.account = ACCOUNT;
    await advance(ADDED_POLL_MS);
    expect(buttons(renderer)).toEqual([STOP]);
    pc.healthId = undefined;
    await advance(ADDED_POLL_MS);
    expect(words(renderer)).toContain("Added");
  });

  test("a PC that joined another account than the one waited under does not say it is in yours", async () => {
    const renderer = await waitingFrom();
    pc.account = "acct_someone_else";
    await advance(ADDED_POLL_MS);
    expect(renderer.childNodes).toHaveLength(0);
    expect(tab.getItem(MARKER)).toBeNull();
    expect(jest.getTimerCount()).toBe(0);
    tab.setItem(MARKER, kept(60_000));
    expect((await mount()).childNodes).toHaveLength(0);
    expect(tab.getItem(MARKER)).toBeNull();
  });

  test("a sign-in that changed under a waiting screen ends the wait before the PC is listed again", async () => {
    const renderer = await waitingFrom();
    signedIn = "acct_someone_else";
    await advance(RELIST_MS);
    expect(buttons(renderer)).toEqual([ADD]);
    expect(directory).toEqual(["putPc"]);
    expect(tab.getItem(MARKER)).toBeNull();
  });

  test("lists the PC again nine minutes after it was last listed, also across a reload", async () => {
    tab.setItem(MARKER, kept(8 * 60_000));
    await mount();
    expect(directory).toEqual([]);
    await advance(60_000 - 1);
    expect(directory).toEqual([]);
    await advance(1);
    expect(directory).toEqual(["putPc"]);
    expect(marker()!.listedAt).toBe(at + 60_000);
    await advance(RELIST_MS - 1);
    expect(directory).toEqual(["putPc"]);
    await advance(1);
    expect(directory).toEqual(["putPc", "putPc"]);
  });

  test("a reloaded tab whose listing is already due lists the PC at once", async () => {
    tab.setItem(MARKER, kept(20 * 60_000, 9 * 60_000 + 30_000));
    await mount();
    await advance(0);
    expect(directory).toEqual(["putPc"]);
    expect(marker()!.listedAt).toBe(Date.now());
  });

  test("a listing that failed is tried again with the next reopen, not nine minutes later", async () => {
    await waitingFrom();
    pc.linkError = { status: 503, code: "internal" };
    await advance(RELIST_MS);
    expect(directory).toEqual(["putPc"]);
    pc.linkError = null;
    await advance(REOPEN_MS);
    expect(directory).toEqual(["putPc", "putPc"]);
  });

  test("a reloaded tab whose PC does not answer yet asks again and then goes on waiting", async () => {
    tab.setItem(MARKER, kept(60_000));
    pc.statusDown = true;
    const renderer = await mount();
    expect(renderer.childNodes).toHaveLength(0);
    expect(tab.getItem(MARKER)).not.toBeNull();
    await advance(ADDED_POLL_MS);
    expect(renderer.childNodes).toHaveLength(0);
    pc.statusDown = false;
    await advance(ADDED_POLL_MS);
    expect(buttons(renderer)).toEqual([STOP]);
    expect(links()).toBe(1);
  });

  test("a PC that does not answer on a page with no wait kept is not asked again", async () => {
    pc.statusDown = true;
    const renderer = await mount();
    expect(jest.getTimerCount()).toBe(0);
    expect(renderer.childNodes).toHaveLength(0);
  });

  test.each([
    ["a PC already in the signed-in account shows Added without opening or listing", null],
    ["a sign-in that just finished on a PC already in that account shows Added and lists nothing", ACCOUNT],
  ] as const)("%s", async (_name, signedInAs) => {
    pc.account = ACCOUNT;
    const renderer = await mount(signedInAs);
    expect(words(renderer)).toContain("Added");
    expect(buttons(renderer)).toEqual([]);
    expect(links()).toBe(0);
    expect(directory).toEqual([]);
  });

  test.each(["acct_other", null])("a bound PC shows no add status when signed in as %s", async (account) => {
    pc.account = ACCOUNT;
    signedIn = account;
    expect((await mount()).childNodes).toHaveLength(0);
  });

  test("stops after 30 minutes, and Keep waiting starts another 30", async () => {
    const renderer = await waitingFrom();
    await advance(WAITING_MS - 1);
    expect(buttons(renderer)).toEqual([STOP]);
    await advance(1);
    expect(words(renderer)).toBe("This PC stopped waiting after 30 minutes.");
    expect(buttons(renderer)).toEqual([KEEP]);
    expect(tab.getItem(MARKER)).toBeNull();
    expect(jest.getTimerCount()).toBe(0);
    const stopped = asked.length;
    await advance(WAITING_MS);
    expect(asked.length).toBe(stopped);
    await press(renderer, KEEP);
    expect(buttons(renderer)).toEqual([STOP]);
    expect(marker()).toEqual({ name: "desk", until: Date.now() + WAITING_MS, serverId: SERVER, account: ACCOUNT, listedAt: Date.now() });
    const opened = links();
    await advance(REOPEN_MS);
    expect(links()).toBe(opened + 1);
  });

  test("a page hidden through the end of its 30 minutes reopens nothing when it shows again", async () => {
    const renderer = await waitingFrom();
    await show(true);
    await advance(WAITING_MS);
    const opened = links();
    await show(false);
    await settle();
    expect(links()).toBe(opened);
    expect(buttons(renderer)).toEqual([KEEP]);
  });

  test("Stop waiting returns to the offer, forgets the wait, closes the window on the PC and reopens nothing more", async () => {
    const renderer = await waitingFrom();
    await press(renderer, STOP);
    expect(buttons(renderer)).toEqual([ADD]);
    expect(tab.getItem(MARKER)).toBeNull();
    expect(jest.getTimerCount()).toBe(0);
    expect(closes()).toBe(1);
    expect(asked.at(-1)!.path).toBe("/api/relay/link/close");
    const stopped = asked.length;
    await advance(REOPEN_MS * 2);
    expect(asked.length).toBe(stopped);
  });

  test("Stop waiting on an Ovis from before the close route stops all the same, without a word", async () => {
    pc.closeMissing = true;
    const renderer = await waitingFrom();
    const warned = (console.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls.length;
    await press(renderer, STOP);
    expect(buttons(renderer)).toEqual([ADD]);
    expect(words(renderer)).not.toContain("Try again");
    expect((console.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls.length).toBe(warned);
    expect(jest.getTimerCount()).toBe(0);
  });

  test("Stop waiting in one of two copies closes the window once: the copy that only follows closes nothing", async () => {
    const settings = await waitingFrom();
    const welcome = await mount();
    expect(buttons(welcome)).toEqual([STOP]);
    await press(settings, STOP);
    await advance(REOPEN_MS);
    expect(buttons(welcome)).toEqual([ADD]);
    expect(closes()).toBe(1);
  });

  test("a wait that ran out by itself closes nothing: only Stop waiting does", async () => {
    const renderer = await waitingFrom();
    await advance(WAITING_MS);
    expect(buttons(renderer)).toEqual([KEEP]);
    expect(closes()).toBe(0);
  });

  test("a sign-in that just finished here lists the PC once and waits, with no press", async () => {
    const renderer = await mount(ACCOUNT);
    expect(words(renderer).split("\n")[0]).toBe(WAIT);
    expect(words(renderer)).toContain("choose Add on desk.");
    expect(buttons(renderer)).toEqual([STOP]);
    expect(directory).toEqual(["putPc"]);
    expect(puts).toEqual([`${ACCOUNT}/${SERVER}`]);
    expect(links()).toBe(1);
    expect(marker()).toEqual({ name: "desk", until: at + WAITING_MS, serverId: SERVER, account: ACCOUNT, listedAt: at });
    // the wait is the pressed one's: reopened, approve-here only, and the relay was never asked to start
    await advance(REOPEN_MS);
    expect(links()).toBe(2);
    expect(asked.filter((request) => request.path === "/api/relay/link").every((request) => request.localOnly)).toBe(true);
    expect(paths()).not.toContain("/api/relay/start");
    expect(directory).toEqual(["putPc"]);
  });

  test("the wait a sign-in began is the pressed one's: it stops after 30 minutes, pauses under a hidden page and is listed again", async () => {
    const renderer = await mount(ACCOUNT);
    await show(true);
    await settle();
    for (let tick = 0; tick < 4; tick++) await advance(REOPEN_MS);
    expect(links()).toBe(1);
    await show(false);
    await settle();
    expect(links()).toBe(2);
    await advance(RELIST_MS - 4 * REOPEN_MS);
    expect(directory).toEqual(["putPc", "putPc"]);
    await advance(WAITING_MS);
    expect(buttons(renderer)).toEqual([KEEP]);
    expect(tab.getItem(MARKER)).toBeNull();
    const opened = links();
    await advance(REOPEN_MS * 2);
    expect(links()).toBe(opened);
  });

  test("a request another device of the account denied ends the wait: not added, not listed again, and asked anew only by a press", async () => {
    listedNow = [SERVER];
    const renderer = await mount(ACCOUNT);
    expect(buttons(renderer)).toEqual([STOP]);
    await advance(REOPEN_MS);
    expect(buttons(renderer)).toEqual([STOP]);
    // Deny on the phone removed the listing
    listedNow = [];
    await advance(REOPEN_MS);
    expect(words(renderer)).toContain("Another device of your account declined adding this PC.");
    expect(buttons(renderer)).toEqual([ADD]);
    expect(tab.getItem(MARKER)).toBeNull();
    await advance(RELIST_MS);
    expect(directory).toEqual(["putPc"]);
    await press(renderer, ADD);
    expect(directory).toEqual(["putPc", "putPc"]);
  });

  test("a sign-in that was already there lists nothing by itself: the offer and its button", async () => {
    const renderer = await mount();
    expect(buttons(renderer)).toEqual([ADD]);
    await advance(RELIST_MS);
    expect(links()).toBe(0);
    expect(directory).toEqual([]);
  });

  test("a sign-in that just finished is taken once: a later mount of the screen offers the button", async () => {
    let fresh: { account: string; adds: boolean } | null = { account: ACCOUNT, adds: true };
    const signedInHere = (): { account: string; adds: boolean } | null => { const taken = fresh; fresh = null; return taken; };
    for (const expected of [[STOP], [ADD]]) {
      tab.clear();
      const renderer = await mount(null, true, { signedInHere, opensAll: undefined });
      expect(buttons(renderer)).toEqual(expected);
      await remove(renderer);
    }
    expect(directory).toEqual(["putPc"]);
  });

  test("a sign-in replaced by another before the screen read it lists nothing under the other", async () => {
    signedIn = "acct_someone_else";
    const renderer = await mount(ACCOUNT);
    expect(buttons(renderer)).toEqual([ADD]);
    expect(links()).toBe(0);
    expect(directory).toEqual([]);
  });

  test("a sign-in that just finished while another copy already waits goes on with that wait, and lists nothing itself", async () => {
    const settings = await waitingFrom();
    const welcome = await mount(ACCOUNT);
    expect(buttons(welcome)).toEqual([STOP]);
    expect(words(welcome)).not.toContain(ADDING);
    expect(directory).toEqual(["putPc"]);
    expect(links()).toBe(2);
    await press(settings, STOP);
    await advance(REOPEN_MS);
    expect(buttons(welcome)).toEqual([ADD]);
    expect(directory).toEqual(["putPc"]);
  });

  test("another copy that began a wait while the sign-in was read is joined: the PC is listed once", async () => {
    const release = hold("session");
    const welcome = await mount(ACCOUNT);
    expect(welcome.childNodes).toHaveLength(0);
    tab.setItem(MARKER, kept(0));
    release();
    await settle();
    expect(buttons(welcome)).toEqual([STOP]);
    expect(links()).toBe(0);
    expect(directory).toEqual([]);
  });

  test("the wait a sign-in began is taken up by a copy showing the button, as a pressed one is", async () => {
    const settings = await mount();
    expect(buttons(settings)).toEqual([ADD]);
    const welcome = await mount(ACCOUNT);
    expect(buttons(welcome)).toEqual([STOP]);
    expect(buttons(settings)).toEqual([STOP]);
    expect(directory).toEqual(["putPc"]);
    expect(links()).toBe(1);
  });

  test("a wait left under another sign-in than the one that just finished is dropped, and the PC listed under the new one", async () => {
    tab.setItem(MARKER, kept(60_000, 60_000, { account: "acct_before" }));
    const renderer = await mount(ACCOUNT);
    expect(buttons(renderer)).toEqual([STOP]);
    expect(puts).toEqual([`${ACCOUNT}/${SERVER}`]);
    expect(marker()).toEqual({ name: "desk", until: at + WAITING_MS, serverId: SERVER, account: ACCOUNT, listedAt: at });
  });

  test("with the relay off the sign-in starts nothing: one button turns the relay on and lists", async () => {
    pc.relay = "off";
    const renderer = await mount(ACCOUNT);
    expect(buttons(renderer)).toEqual([ADD_OFF]);
    expect(words(renderer)).toBe("");
    expect(words(renderer)).not.toContain("closes the device gate");
    expect(paths()).not.toContain("/api/relay/start");
    expect(directory).toEqual([]);
    expect(tab.getItem(MARKER)).toBeNull();
    await press(renderer, ADD_OFF);
    expect(countPath("/api/relay/start")).toBe(1);
    expect(buttons(renderer)).toEqual([STOP]);
    expect(directory).toEqual(["putPc"]);
    expect(asked.filter((request) => request.path === "/api/relay/link").every((request) => request.localOnly)).toBe(true);
    expect(paths().indexOf("/api/relay/start")).toBeLessThan(paths().lastIndexOf("/api/relay/link"));
  });

  test("the relay-and-add button leaves the relay off when the PC has since bound", async () => {
    pc.relay = "off";
    const renderer = await mount(ACCOUNT, false);
    pc.account = ACCOUNT;
    await press(renderer, ADD_OFF);
    expect(countPath("/api/relay/start")).toBe(0);
    expect(words(renderer)).toContain("Added");
    expect(links()).toBe(0);
    expect(directory).toEqual([]);
  });

  test("a copy offering the relay button takes up the wait another copy begins", async () => {
    pc.relay = "off";
    const welcome = await mount(ACCOUNT);
    expect(buttons(welcome)).toEqual([ADD_OFF]);
    pc.relay = "on";
    const settings = await mount();
    await press(settings, ADD);
    expect(buttons(welcome)).toEqual([STOP]);
    expect(directory).toEqual(["putPc"]);
    expect(paths()).not.toContain("/api/relay/start");
  });

  test("the relay button says what the relay's switch says of the device gate it closes", async () => {
    pc.relay = "off";
    pc.gate = "open";
    expect(words(await mount(ACCOUNT))).toContain("Turning on the relay closes the device gate: a new browser then needs a pairing code or the access token.");
  });

  test("a relay that may not be turned on says why, and nothing is listed", async () => {
    pc.relay = "off";
    pc.blocked = "serve_only";
    const renderer = await mount(ACCOUNT);
    await press(renderer, ADD_OFF);
    expect(words(renderer)).toContain("Blocked: OVIS_TAILSCALE_SERVE_ONLY says tailscale serve is the only way in.");
    expect(buttons(renderer)).toEqual([ADD_OFF]);
    expect(directory).toEqual([]);
    expect(tab.getItem(MARKER)).toBeNull();
  });

  test("a browser in only because the device gate is open pairs itself before the relay closes that gate", async () => {
    pc.relay = "off";
    pc.gate = "open";
    const renderer = await mount(ACCOUNT);
    // the PC refuses such a browser its account, so the button is never offered to one: this one came to be in that way since
    pc.via = "open";
    await press(renderer, ADD_OFF);
    const seen = paths();
    expect(countPath("/api/devices/pair")).toBe(1);
    expect(seen.indexOf("/api/devices/pair/start")).toBeGreaterThan(-1);
    expect(seen.indexOf("/api/devices/pair")).toBeLessThan(seen.indexOf("/api/relay/start"));
    expect(buttons(renderer)).toEqual([STOP]);
    expect(directory).toEqual(["putPc"]);
  });

  test("a browser in another way than the open gate is not paired by the relay button", async () => {
    pc.relay = "off";
    pc.gate = "open";
    const renderer = await mount(ACCOUNT);
    await press(renderer, ADD_OFF);
    expect(asked.some((request) => request.path.startsWith("/api/devices"))).toBe(false);
    expect(buttons(renderer)).toEqual([STOP]);
  });

  test.each([
    ["a browser whose pairing did not stick leaves the relay off, says so, and nothing is listed",
      () => { pc.gate = "open"; pc.cookieSticks = false; }, () => { pc.via = "open"; },
      "Could not confirm this browser is paired. Check that cookies are enabled, then try again.", 1],
    ["the relay is not turned on while how this browser is in cannot be read",
      () => {}, () => { pc.healthDown = true; },
      "The relay could not be turned on. Try again.", null],
  ] as const)("%s", async (_name, beforeMount, afterMount, msg, expectedLinks) => {
    pc.relay = "off";
    beforeMount();
    const renderer = await mount(ACCOUNT);
    afterMount();
    await press(renderer, ADD_OFF);
    expect(words(renderer)).toContain(msg);
    expect(paths()).not.toContain("/api/relay/start");
    expect(buttons(renderer)).toEqual([ADD_OFF]);
    if (expectedLinks !== null) expect([links(), directory]).toEqual([expectedLinks, []]);
  });

  test.each([
    ["leaves the relay off", "off"],
    ["fails", "broken"],
  ] as const)("a relay start that %s says so, keeps the button and lists nothing", async (_why, start) => {
    pc.relay = "off";
    pc.start = start;
    const renderer = await mount(ACCOUNT);
    const opened = links();
    await press(renderer, ADD_OFF);
    expect(countPath("/api/relay/start")).toBe(1);
    expect([...renderer.querySelectorAll('p[role="alert"]')].map((node) => node.textContent)).toEqual(["The relay could not be turned on. Try again."]);
    expect(buttons(renderer)).toEqual([ADD_OFF]);
    expect([directory, links(), tab.getItem(MARKER)]).toEqual([[], opened, null]);
  });

  test("a browser the PC refuses its account (in only through the open device gate) is shown nothing after a sign-in, and asks once", async () => {
    pc.gate = "open";
    pc.via = "open";
    const renderer = await mount(ACCOUNT);
    expect(renderer.childNodes).toHaveLength(0);
    await advance(SIGNED_IN_RETRY_MS);
    expect(countPath("/api/account/status")).toBe(1);
    expect([jest.getTimerCount(), links(), directory]).toEqual([0, 0, []]);
  });

  test("another sign-in stored while the PC's window was being opened: nothing is listed under it, and the offer", async () => {
    const release = hold("link");
    const renderer = await mount(ACCOUNT);
    expect([words(renderer), buttons(renderer)]).toEqual([ADDING, []]);
    signedIn = "acct_someone_else";
    release();
    await settle();
    expect([puts, directory, tab.getItem(MARKER), buttons(renderer)]).toEqual([[], [], null, [ADD]]);
    expect(words(renderer)).not.toContain(ADDING);
    expect(words(renderer)).not.toContain("Try again");
  });

  test("the relay button lists only under the sign-in it was offered to: with another stored, the relay is not started and nothing is listed", async () => {
    pc.relay = "off";
    const renderer = await mount(ACCOUNT);
    expect(buttons(renderer)).toEqual([ADD_OFF]);
    signedIn = "acct_someone_else";
    await press(renderer, ADD_OFF);
    expect(paths()).not.toContain("/api/relay/start");
    expect([puts, buttons(renderer)]).toEqual([[], [ADD]]);
  });

  test("another sign-in stored while the relay was starting: the relay button lists nothing under it", async () => {
    pc.relay = "off";
    const renderer = await mount(ACCOUNT);
    const release = hold("start");
    await press(renderer, ADD_OFF);
    signedIn = "acct_someone_else";
    release();
    await settle();
    expect([countPath("/api/relay/start"), puts, tab.getItem(MARKER), buttons(renderer)]).toEqual([1, [], null, [ADD]]);
  });

  test("a listing after the sign-in that gets no answer is given up: the button again, and a late answer lists and keeps nothing", async () => {
    const release = hold("listPcs");
    const renderer = await mount(ACCOUNT);
    expect([words(renderer), buttons(renderer)]).toEqual([ADDING, []]);
    await advance(ADDING_MS);
    expect(buttons(renderer)).toEqual([ADD]);
    expect(words(renderer)).toContain(LIST_FAIL);
    release();
    await settle();
    expect([puts, tab.getItem(MARKER), buttons(renderer)]).toEqual([[], null, [ADD]]);
    await press(renderer, ADD);
    expect([buttons(renderer), puts]).toEqual([[STOP], [`${ACCOUNT}/${SERVER}`]]);
  });

  test.each([
    ["a PC that left the account (ovis logout) and gave no proof of its own here says to sign in on the PC",
      409, "pc_left", "This PC left the account; sign in on the PC to add it again", "Sign in on this PC to add it again"],
    ["a listing the account service refuses for an old sign-in with no key to prove says to sign in again, not to try again",
      403, "session_not_fresh", "Sign in again on this device first", "Sign in again to add it: your sign-in is more than ten minutes old."],
  ] as const)("%s", async (_name, status, code, msg, shown) => {
    putRefusal = new AccountServiceError(status, code, msg);
    const renderer = await mount(ACCOUNT);
    await settle();
    expect(puts).toEqual([`${ACCOUNT}/${SERVER}`]);
    expect(words(renderer)).toContain(shown);
    expect(words(renderer)).not.toContain(LIST_FAIL);
    expect(tab.getItem(MARKER)).toBeNull();
  });

  test("a PC that stops answering while the sign-in lists it gives the button back", async () => {
    pc.hang = "/api/relay/link";
    const renderer = await mount(ACCOUNT);
    expect(buttons(renderer)).toEqual([]);
    await advance(ADDING_MS);
    expect(buttons(renderer)).toEqual([ADD]);
    expect(words(renderer)).toContain(LIST_FAIL);
    expect(directory).toEqual([]);
  });

  test("a relay start that gets no answer gives the relay button back, and a late answer lists nothing", async () => {
    pc.relay = "off";
    const renderer = await mount(ACCOUNT);
    const release = hold("start");
    await press(renderer, ADD_OFF);
    expect([words(renderer), buttons(renderer)]).toEqual([ADDING, []]);
    await advance(ADDING_MS);
    expect(buttons(renderer)).toEqual([ADD_OFF]);
    expect(words(renderer)).toContain("The relay could not be turned on. Try again.");
    const opened = links();
    release();
    await settle();
    expect([links(), directory, buttons(renderer)]).toEqual([opened, [], [ADD_OFF]]);
  });

  test("a sign-in that just finished while the PC's account cannot be read is taken by that mount alone", async () => {
    pc.statusDown = true;
    let fresh: { account: string; adds: boolean } | null = { account: ACCOUNT, adds: true };
    const signedInHere = (): { account: string; adds: boolean } | null => { const taken = fresh; fresh = null; return taken; };
    const renderer = await mount(null, true, { signedInHere, opensAll: undefined });
    expect(renderer.childNodes).toHaveLength(0);
    expect(fresh).toBeNull();
    await remove(renderer);
    pc.statusDown = false;
    const reopened = await mount(null, true, { signedInHere, opensAll: undefined });
    expect(buttons(reopened)).toEqual([ADD]);
    await advance(RELIST_MS);
    expect([links(), directory]).toEqual([0, []]);
  });

  test("a sign-in that just finished is listed once the PC's account answers again", async () => {
    pc.statusDown = true;
    const renderer = await mount(ACCOUNT);
    expect(renderer.childNodes).toHaveLength(0);
    await advance(ADDED_POLL_MS);
    expect(links()).toBe(0);
    pc.statusDown = false;
    await advance(ADDED_POLL_MS);
    expect([buttons(renderer), directory]).toEqual([[STOP], ["putPc"]]);
  });

  test("past a minute without an answer the sign-in lists nothing any more: the PC is still asked, and the button comes once it answers", async () => {
    pc.statusDown = true;
    const renderer = await mount(ACCOUNT);
    await advance(SIGNED_IN_RETRY_MS);
    expect(renderer.childNodes).toHaveLength(0);
    pc.statusDown = false;
    await advance(REOPEN_MS);
    expect(buttons(renderer)).toEqual([ADD]);
    expect(words(renderer)).not.toContain(ADDING);
    await advance(SIGNED_IN_RETRY_MS);
    expect([links(), directory]).toEqual([0, []]);
  });

  test("a sign-in that just finished on a PC a device added meanwhile lists nothing and says it is added", async () => {
    pc.statusDown = true;
    const renderer = await mount(ACCOUNT);
    pc.statusDown = false;
    pc.account = ACCOUNT;
    await advance(ADDED_POLL_MS);
    expect(words(renderer)).toContain("Added");
    expect([buttons(renderer), links(), directory]).toEqual([[], 0, []]);
  });

  test("a listing after the sign-in that fails for another reason than the relay keeps the plain offer and its words", async () => {
    pc.linkError = { status: 503, code: "internal" };
    const renderer = await mount(ACCOUNT);
    expect(words(renderer)).toContain(LIST_FAIL);
    expect(buttons(renderer)).toEqual([ADD]);
    expect(paths()).not.toContain("/api/relay/start");
  });

  test("words a relay that is off, and keeps the offer", async () => {
    const renderer = await mount();
    pc.linkError = { status: 409, code: "relay_off" };
    await press(renderer, ADD);
    expect(words(renderer)).toContain("Turn on remote access through the Ovis relay above first.");
    expect([buttons(renderer), tab.getItem(MARKER)]).toEqual([[ADD], null]);
  });

  test("Stop waiting in one copy of the screen stops the other copy too: nothing reopened, listed or kept again", async () => {
    const welcome = await waitingFrom();
    const settings = await mount();
    expect(buttons(settings)).toEqual([STOP]);
    await advance(ADDED_POLL_MS);
    expect(buttons(welcome)).toEqual([STOP]);
    expect(tab.getItem(MARKER)).not.toBeNull();
    await press(settings, STOP);
    await advance(ADDED_POLL_MS);
    expect([buttons(welcome), jest.getTimerCount()]).toEqual([[ADD], 0]);
    const opened = links();
    await advance(RELIST_MS + REOPEN_MS);
    expect([links(), directory, tab.getItem(MARKER)]).toEqual([opened, ["putPc"], null]);
  });

  test("a copy whose wait another copy stopped lists nothing under a hidden page either, and keeps nothing again", async () => {
    tab.setItem(MARKER, kept(8 * 60_000));
    const welcome = await mount();
    const settings = await mount();
    await press(settings, STOP);
    await show(true);
    await advance(RELIST_MS);
    expect([directory, tab.getItem(MARKER), buttons(welcome)]).toEqual([[], null, [ADD]]);
  });

  test("a copy that waits says the PC was added, not the offer, when the other copy found it first", async () => {
    const welcome = await waitingFrom();
    const settings = await mount();
    pc.account = ACCOUNT;
    tab.removeItem(MARKER);
    await advance(ADDED_POLL_MS);
    for (const copy of [welcome, settings]) expect(words(copy)).toContain("Added");
  });

  test("a sign-out or another sign-in in another tab ends the wait with the next reopen, not nine minutes later", async () => {
    for (const now of [null, "acct_someone_else"]) {
      signedIn = ACCOUNT;
      const renderer = await waitingFrom();
      const opened = links();
      signedIn = now;
      await advance(REOPEN_MS);
      expect([buttons(renderer), links(), tab.getItem(MARKER)]).toEqual([[ADD], opened, null]);
      await advance(RELIST_MS);
      expect(links()).toBe(opened);
      await remove(renderer);
    }
    expect(directory).toEqual(["putPc", "putPc"]);
  });

  test("a reopen that never gets an answer does not hold the next ones", async () => {
    await waitingFrom();
    pc.hang = "/api/relay/link";
    await advance(REOPEN_MS);
    expect(links()).toBe(2);
    await advance(ANSWER_MS);
    await advance(2 * REOPEN_MS);
    expect(links()).toBeGreaterThanOrEqual(3);
  });

  test("a question about the account that never gets an answer does not hold the next ones", async () => {
    const renderer = await waitingFrom();
    pc.hang = "/api/account/status";
    await advance(ADDED_POLL_MS);
    pc.account = ACCOUNT;
    await advance(ANSWER_MS);
    expect(buttons(renderer)).toEqual([STOP]);
    await advance(ADDED_POLL_MS);
    expect(words(renderer)).toContain("Added");
  });

  test("a listing that never gets an answer is tried again", async () => {
    await waitingFrom();
    await advance(RELIST_MS - ADDED_POLL_MS);
    pc.hang = "/api/account/status";
    await advance(ADDED_POLL_MS - 1);
    expect(pc.hang).toBe("/api/account/status");
    await advance(1);
    expect(pc.hang).toBeNull();
    expect(directory).toEqual(["putPc"]);
    await advance(2 * REOPEN_MS);
    await advance(REOPEN_MS);
    expect(directory).toEqual(["putPc", "putPc"]);
  });

  test("says the other devices can open the PC only once the device that added it has enrolled it", async () => {
    const renderer = await waitingFrom();
    pc.account = ACCOUNT;
    pc.enrolling = true;
    await advance(ADDED_POLL_MS);
    expect(words(renderer)).toContain("Not finished yet: the device that added this PC is still setting it up. If it stopped, open this PC on that device and choose Try again.");
    expect(words(renderer)).not.toContain("Added");
    const opened = links();
    await advance(RELIST_MS);
    expect([links(), directory]).toEqual([opened, ["putPc"]]);
    expect(words(renderer)).not.toContain("Added");
    pc.enrolling = false;
    await advance(ADDED_POLL_MS);
    expect(words(renderer)).toContain("Added");
    expect(jest.getTimerCount()).toBe(0);
  });

  test("a reloaded tab finds the PC added but not enrolled yet, and says so until it is", async () => {
    tab.setItem(MARKER, kept(60_000));
    pc.account = ACCOUNT;
    pc.enrolling = true;
    const renderer = await mount();
    expect(words(renderer)).toContain("the device that added this PC is still setting it up");
    pc.enrolling = false;
    await advance(ADDED_POLL_MS);
    expect(words(renderer)).toContain("Added");
  });

  test("a PC whose first member left before enrolling it offers the button again", async () => {
    const renderer = await waitingFrom();
    pc.account = ACCOUNT;
    pc.enrolling = true;
    await advance(ADDED_POLL_MS);
    pc.account = null;
    await advance(ADDED_POLL_MS);
    expect(buttons(renderer)).toEqual([ADD]);
  });

  test("a PC added under the account that waited is not called yours once the tab is signed in to another", async () => {
    tab.setItem(MARKER, kept(60_000));
    pc.account = ACCOUNT;
    signedIn = "acct_someone_else";
    expect((await mount()).childNodes).toHaveLength(0);
    expect(tab.getItem(MARKER)).toBeNull();
    signedIn = null;
    tab.setItem(MARKER, kept(60_000));
    expect((await mount()).childNodes).toHaveLength(0);
    pc.account = null;
    signedIn = ACCOUNT;
    const renderer = await waitingFrom();
    signedIn = "acct_someone_else";
    pc.account = ACCOUNT;
    await advance(ADDED_POLL_MS);
    expect(renderer.childNodes).toHaveLength(0);
    expect(tab.getItem(MARKER)).toBeNull();
  });

  test("a reloaded tab whose PC answers only after the 30 minutes says the wait stopped", async () => {
    tab.setItem(MARKER, kept(WAITING_MS - 2 * ADDED_POLL_MS));
    pc.statusDown = true;
    const renderer = await mount();
    expect(renderer.childNodes).toHaveLength(0);
    await advance(2 * ADDED_POLL_MS);
    expect([words(renderer), buttons(renderer), tab.getItem(MARKER), jest.getTimerCount()]).toEqual(["This PC stopped waiting after 30 minutes.", [KEEP], null, 0]);
  });

  test("a press after a device added the PC through the window that outlived the wait lists nothing and says it is added", async () => {
    const renderer = await waitingFrom();
    await advance(WAITING_MS);
    expect(buttons(renderer)).toEqual([KEEP]);
    pc.account = ACCOUNT;
    const before = directory.length;
    await press(renderer, KEEP);
    expect(words(renderer)).toContain("Added");
    expect(directory.length).toBe(before);
    // the same after Stop waiting, and under another sign-in it is not called yours
    pc.account = null;
    const other = await waitingFrom();
    await press(other, STOP);
    pc.account = "acct_someone_else";
    const listed = directory.length;
    await press(other, ADD);
    expect([other.childNodes.length, directory.length]).toEqual([0, listed]);
  });

  test("a sign-in that changes while the PC is being listed again is never written to", async () => {
    const renderer = await waitingFrom();
    const release = hold("listPcs");
    await advance(RELIST_MS);
    signedIn = "acct_someone_else";
    release();
    await settle();
    expect(puts).toEqual([`${ACCOUNT}/${SERVER}`]);
    // the next reopen finds the other sign-in and ends the wait
    await advance(REOPEN_MS);
    expect([buttons(renderer), puts, tab.getItem(MARKER)]).toEqual([[ADD], [`${ACCOUNT}/${SERVER}`], null]);
  });

  test("an address that answers for another PC under a hidden page is not listed in its place", async () => {
    const renderer = await waitingFrom();
    await show(true);
    pc.offer = offerOf(otherKey, "laptop");
    await advance(RELIST_MS);
    expect([puts, directory, buttons(renderer), tab.getItem(MARKER)]).toEqual([[`${ACCOUNT}/${SERVER}`], ["putPc"], [ADD], null]);
  });

  test("a second copy that was still reading the sign-in when the first stopped the wait does not take it up", async () => {
    const welcome = await waitingFrom();
    const release = hold("session");
    const settings = await mount();
    await press(welcome, STOP);
    const opened = links();
    release();
    await settle();
    expect(buttons(settings)).toEqual([ADD]);
    await advance(2 * REOPEN_MS);
    expect([links(), tab.getItem(MARKER)]).toEqual([opened, null]);
  });

  test("Stop waiting while the PC is being listed again writes nothing to the directory", async () => {
    const renderer = await waitingFrom();
    const release = hold("listPcs");
    await advance(RELIST_MS);
    await press(renderer, STOP);
    release();
    await settle();
    expect([directory, buttons(renderer), tab.getItem(MARKER)]).toEqual([["putPc"], [ADD], null]);
  });

  test("Stop waiting in the other copy while this one lists the PC again writes nothing either", async () => {
    tab.setItem(MARKER, kept(8 * 60_000));
    const welcome = await mount();
    const settings = await mount();
    const release = hold("listPcs");
    await advance(60_000);
    await press(settings, STOP);
    release();
    await settle();
    await advance(ADDED_POLL_MS);
    expect([directory, buttons(welcome), tab.getItem(MARKER)]).toEqual([[], [ADD], null]);
  });

  test("a copy showing the button takes up the wait begun in the other copy, and goes on with it when that one closes", async () => {
    const welcome = await mount();
    pc.linkError = { status: 409, code: "relay_off" };
    await press(welcome, ADD);
    pc.linkError = null;
    const settings = await mount();
    await press(settings, ADD);
    expect([buttons(welcome), directory]).toEqual([[STOP], ["putPc"]]);
    await remove(settings);
    const opened = links();
    await advance(REOPEN_MS);
    expect(links()).toBe(opened + 1);
    pc.account = ACCOUNT;
    await advance(ADDED_POLL_MS);
    expect(words(welcome)).toContain("Added");
    expect(tab.getItem(MARKER)).toBeNull();
  });

  test("a copy showing the button does not take up a wait begun under another sign-in than the one stored", async () => {
    const welcome = await mount();
    tab.setItem(MARKER, kept(0, 0, { account: "acct_someone_else" }));
    const { keepAddPcWaiting, readAddPcWaiting } = await import("../lib/account/addThisPc.ts");
    act(() => { keepAddPcWaiting(readAddPcWaiting()); });
    await settle();
    expect(buttons(welcome)).toEqual([ADD]);
  });

  test("a copy whose wait the other copy replaced with a new one goes on with the new one", async () => {
    const welcome = await waitingFrom();
    const settings = await mount();
    await press(settings, STOP);
    await advance(1_000);
    await press(settings, ADD);
    await advance(ADDED_POLL_MS);
    expect(buttons(welcome)).toEqual([STOP]);
    await press(welcome, STOP);
    await advance(ADDED_POLL_MS);
    expect([buttons(settings), jest.getTimerCount()]).toEqual([[ADD], 0]);
  });

  test("two copies waiting on one wait list the PC again once, not once each", async () => {
    await waitingFrom();
    const settings = await mount();
    await advance(RELIST_MS);
    expect(directory).toEqual(["putPc", "putPc"]);
    expect(marker()!.listedAt).toBe(at + RELIST_MS);
    await advance(RELIST_MS);
    expect(directory).toEqual(["putPc", "putPc", "putPc"]);
    await remove(settings);
    await advance(RELIST_MS);
    expect(directory).toEqual(["putPc", "putPc", "putPc", "putPc"]);
  });

  test("a sign-in whose button did not say it adds the PC lists and opens nothing, though the relay is on: the offer", async () => {
    const renderer = await mount(ACCOUNT, false);
    expect(buttons(renderer)).toEqual([ADD]);
    expect(words(renderer)).not.toContain(ADDING);
    await advance(ADDING_MS);
    expect([links(), directory, tab.getItem(MARKER)]).toEqual([0, [], null]);
    await press(renderer, ADD);
    expect(buttons(renderer)).toEqual([STOP]);
  });

  test("a sign-in whose button did not say it adds the PC, with the relay off, is offered the one button for both", async () => {
    pc.relay = "off";
    const renderer = await mount(ACCOUNT, false);
    expect([buttons(renderer), links()]).toEqual([[ADD_OFF], 0]);
    expect(paths()).not.toContain("/api/relay/start");
    await press(renderer, ADD_OFF);
    expect([buttons(renderer), puts]).toEqual([[STOP], [`${ACCOUNT}/${SERVER}`]]);
  });

  test("a device that only watches this PC is shown nothing: no listing after its sign-in, and no offer", async () => {
    pc.role = "watch";
    for (const adds of [true, false]) expect((await mount(ACCOUNT, adds)).childNodes).toHaveLength(0);
    expect((await mount()).childNodes).toHaveLength(0);
    await advance(ADDING_MS);
    expect([links(), directory]).toEqual([0, []]);
  });

  test("a sign-in is not listed by itself while what this browser may do on the PC cannot be read: the offer", async () => {
    pc.healthDown = true;
    const renderer = await mount(ACCOUNT);
    expect([buttons(renderer), links(), directory]).toEqual([[ADD], 0, []]);
  });

  test("given up with the PC's entry already on its way: the window is closed, the PC is not told the account, and the screen says it may be listed", async () => {
    const release = hold("putPc");
    const renderer = await mount(ACCOUNT);
    expect([words(renderer), puts]).toEqual([ADDING, [`${ACCOUNT}/${SERVER}`]]);
    await advance(ADDING_MS);
    expect(buttons(renderer)).toEqual([ADD]);
    expect(words(renderer)).toContain("This PC may not have been listed in your account. Try again.");
    expect(words(renderer)).not.toContain("could not be listed");
    expect(closes()).toBe(1);
    release();
    await settle();
    expect([passes(), closes(), tab.getItem(MARKER), buttons(renderer)]).toEqual([0, 1, null, [ADD]]);
  });

  test("given up while the PC's window was still being opened: the window is closed once it does open", async () => {
    const release = hold("link");
    const renderer = await mount(ACCOUNT);
    await advance(ADDING_MS);
    expect(buttons(renderer)).toEqual([ADD]);
    expect(words(renderer)).toContain(LIST_FAIL);
    expect(closes()).toBe(0);
    release();
    await settle();
    expect([closes(), asked.at(-1)!.path, directory]).toEqual([1, "/api/relay/link/close", []]);
  });

  test("a late window of an attempt given up is left open once the person pressed the button since", async () => {
    const release = hold("link");
    const renderer = await mount(ACCOUNT);
    await advance(ADDING_MS);
    await press(renderer, ADD);
    release();
    await settle();
    expect([buttons(renderer), closes(), puts]).toEqual([[STOP], 0, [`${ACCOUNT}/${SERVER}`]]);
  });

  test("a listing refused for another sign-in after the window opened closes that window", async () => {
    const release = hold("link");
    const renderer = await mount(ACCOUNT);
    signedIn = "acct_someone_else";
    release();
    await settle();
    expect([buttons(renderer), closes(), puts]).toEqual([[ADD], 1, []]);
  });

  test("a screen closed while the sign-in lists the PC drops the listing: nothing written or kept, the window closed, and the next screen offers the button", async () => {
    const release = hold("link");
    const renderer = await mount(ACCOUNT);
    expect(words(renderer)).toBe(ADDING);
    await remove(renderer);
    release();
    await settle();
    expect([puts, directory, tab.getItem(MARKER), closes()]).toEqual([[], [], null, 1]);
    expect(buttons(await mount())).toEqual([ADD]);
  });

  test("a screen closed while the relay button starts the relay lists nothing when the relay answers", async () => {
    pc.relay = "off";
    const renderer = await mount(ACCOUNT);
    const release = hold("start");
    await press(renderer, ADD_OFF);
    await remove(renderer);
    const opened = links();
    release();
    await settle();
    expect([links(), puts, tab.getItem(MARKER)]).toEqual([opened, [], null]);
  });

  test("a pressed listing goes on when its screen closes, as before: the wait is kept for the next screen", async () => {
    const release = hold("link");
    const renderer = await mount();
    await press(renderer, ADD);
    await remove(renderer);
    release();
    await settle();
    expect([puts, closes()]).toEqual([[`${ACCOUNT}/${SERVER}`], 0]);
    expect(tab.getItem(MARKER)).not.toBeNull();
  });

  test("Stop waiting while a reopen is on its way closes the window that reopen opens late", async () => {
    const renderer = await waitingFrom();
    const release = hold("link");
    await advance(REOPEN_MS);
    expect(links()).toBe(2);
    await press(renderer, STOP);
    expect(closes()).toBe(1);
    // the reopen reaches the PC after the close, and opens a window nobody waits on: closed again
    release();
    await settle();
    expect([closes(), asked.at(-1)!.path, buttons(renderer)]).toEqual([2, "/api/relay/link/close", [ADD]]);
  });

  test("a late reopen after Stop waiting is left open once the person pressed the button again", async () => {
    const renderer = await waitingFrom();
    const release = hold("link");
    await advance(REOPEN_MS);
    await press(renderer, STOP);
    release();
    await press(renderer, ADD);
    await settle();
    expect([buttons(renderer), closes()]).toEqual([[STOP], 1]);
  });

  test.each([
    ["Stop waiting after a listing that got no answer in time closes the window that listing opens late", true, false],
    ["Stop waiting while a listing asks for the window closes the window it opens late, also when the account's directory never answers", false, true],
  ] as const)("%s", async (_name, waitBeforeStop, hangDir) => {
    const renderer = await waitingFrom();
    await show(true);
    await advance(RELIST_MS - 1);
    const release = hold("link");
    await advance(1);
    expect(links()).toBe(2);
    if (waitBeforeStop) await advance(2 * REOPEN_MS);
    await press(renderer, STOP);
    expect(closes()).toBe(1);
    if (hangDir) hold("listPcs");
    release();
    await settle();
    if (hangDir) await advance(2 * REOPEN_MS);
    expect([links(), closes(), asked.at(-1)!.path, directory, buttons(renderer)]).toEqual([2, 2, "/api/relay/link/close", ["putPc"], [ADD]]);
  });

  test("a wait begun right after Stop waiting asks for its window only once that close was answered", async () => {
    const renderer = await waitingFrom();
    const release = hold("close");
    await press(renderer, STOP);
    expect(closes()).toBe(1);
    // the close is still on its way: a window asked for now could be the one it closes
    await press(renderer, ADD);
    expect([links(), directory]).toEqual([1, ["putPc"]]);
    release();
    await settle();
    expect([links(), directory, buttons(renderer), closes()]).toEqual([2, ["putPc", "putPc"], [STOP], 1]);
    expect(asked.at(-1)!.path).not.toBe("/api/relay/link/close");
    expect(paths().lastIndexOf("/api/relay/link")).toBeGreaterThan(paths().lastIndexOf("/api/relay/link/close"));
  });

  test("a close that never gets an answer holds the next wait's window for a minute, not for good", async () => {
    const renderer = await waitingFrom();
    pc.hang = "/api/relay/link/close";
    await press(renderer, STOP);
    await press(renderer, ADD);
    await advance(CLOSE_ANSWER_MS - 1);
    expect(links()).toBe(1);
    await advance(1);
    expect([links(), buttons(renderer)]).toEqual([2, [STOP]]);
  });

  test("works without a tab storage, only not resumed", async () => {
    blockStorage();
    const renderer = await waitingFrom();
    expect(buttons(renderer)).toEqual([STOP]);
    await advance(REOPEN_MS);
    expect(links()).toBe(2);
  });

  describe("an account that keeps a signed list: the PC starts its add by the list first, as `ovis add` does", () => {
    const RUN = "0123456789abcdef";
    const NEXT = "fedcba9876543210";
    const LIST = "f".repeat(64);
    const running = (run = RUN): ListAddState => ({ state: "waiting", run, account: ACCOUNT, list: LIST, until: new Date(at + 10 * 60_000).toISOString() });
    const starts = (): number => byList!.calls.filter(({ what }) => what === "POST /api/account/list/add").length;
    const cancels = (): { what: string; body: Record<string, unknown> | null; named: string | null }[] => byList!.calls.filter(({ what }) => what === "POST /api/account/list/add/cancel");
    beforeEach(() => { byList = { start: running(), now: null, calls: [] }; });

    test("the press starts the PC's add under the account named to it just before, and nothing is pressed once", async () => {
      // a one press the account service would admit: on an account with a list it is never asked
      onePress.admits = true;
      const renderer = await waitingFrom();
      expect(byList!.calls[0]).toEqual({ what: "POST /api/account/list/add", body: { account: ACCOUNT }, named: ACCOUNT });
      expect(admitted).toEqual([]);
      expect(paths()).not.toContain("/api/account/one-press");
      expect(words(renderer)).toContain(WAIT);
      expect([buttons(renderer), directory]).toEqual([[STOP], ["putPc"]]);
      expect(marker()).toEqual({ name: "desk", until: at + WAITING_MS, serverId: SERVER, account: ACCOUNT, listedAt: at, run: RUN });
    });

    test("a sign-in that just finished here starts the same add, and presses nothing once", async () => {
      onePress.admits = true;
      const renderer = await mount(ACCOUNT);
      expect([starts(), admitted]).toEqual([1, []]);
      expect(words(renderer)).toContain(WAIT);
    });

    test("Stop waiting gives the PC's add up by its run", async () => {
      const renderer = await waitingFrom();
      await press(renderer, STOP);
      expect(cancels()).toEqual([{ what: "POST /api/account/list/add/cancel", body: { run: RUN }, named: ACCOUNT }]);
      expect([buttons(renderer), tab.getItem(MARKER)]).toEqual([[ADD], null]);
    });

    test("a tab reloaded while it waited gives up the run it kept on Stop waiting", async () => {
      tab.setItem(MARKER, kept(60_000, 60_000, { run: RUN }));
      const renderer = await mount();
      expect([buttons(renderer), starts()]).toEqual([[STOP], 0]);
      await press(renderer, STOP);
      expect(cancels().map(({ body }) => body)).toEqual([{ run: RUN }]);
    });

    test("no_list: the one press is taken as today, after the PC said the account keeps no list", async () => {
      byList!.start = { state: "no_list", account: ACCOUNT };
      onePress.admits = true;
      const renderer = await waitingFrom();
      expect(words(renderer)).toContain("Added");
      expect([admitted, tab.getItem(MARKER)]).toEqual([[ACCOUNT], null]);
      expect(paths().indexOf("/api/account/one-press")).toBeGreaterThan(paths().indexOf("/api/account/list/add"));
    });

    test("no_list with the one press refused: today's digit wait, kept as before with no run", async () => {
      byList!.start = { state: "no_list", account: ACCOUNT };
      const renderer = await waitingFrom();
      expect(words(renderer)).toContain(WAIT);
      expect(admitted).toEqual([ACCOUNT]);
      expect(marker()).toEqual({ name: "desk", until: at + WAITING_MS, serverId: SERVER, account: ACCOUNT, listedAt: at });
      await advance(ADDED_POLL_MS);
      expect([starts(), byList!.calls.map(({ what }) => what)]).toEqual([1, ["POST /api/account/list/add"]]);
    });

    test.each([
      ["503 account_unavailable: says the account service could not be reached and offers the button again, never one press",
        503, "account_unavailable", "The account service could not be reached, so this PC was not added. Try again.", true],
      ["409 account_mismatch says so in its own words, and nothing is pressed once",
        409, "account_mismatch", "This PC was set up for another account. Sign in to that one, or add this PC again.", false],
      ["409 list_removed says the PC comes back only as a new PC",
        409, "list_removed", "This PC was removed from this Ovis account. It can come back only as a new PC: on the PC, reset its relay identity, then add it again.", false],
    ] as const)("%s", async (_name, status, code, msg, retries) => {
      byList!.start = { status, code };
      onePress.admits = true;
      const renderer = await waitingFrom();
      expect(words(renderer)).toContain(msg);
      expect([buttons(renderer), admitted, tab.getItem(MARKER)]).toEqual([[ADD], [], null]);
      expect(paths()).not.toContain("/api/account/one-press");
      if (retries) {
        byList!.start = running();
        await press(renderer, ADD);
        expect(starts()).toBe(2);
        expect(words(renderer)).toContain(WAIT);
      }
    });

    test("409 in_account from a PC that joined the account meanwhile says Added", async () => {
      byList!.start = { status: 409, code: "in_account" };
      byList!.started = () => { pc.account = ACCOUNT; };
      const renderer = await waitingFrom();
      expect(words(renderer)).toContain("Added");
      expect(buttons(renderer)).toEqual([]);
    });

    describe("a PC in its account that the account's move left with no key of its own in the list", () => {
      const KEYS = "This PC is in your account, but holds no key of its own in your account's list yet: it came in as your account moved, so it cannot let a new device in.";
      const KEYS_BTN = "Add this PC to my account's list";
      const KEYS_WAIT = "On another device of your account, open Manage account → PCs and choose Add for this PC, then compare the number it shows with the one here.";
      beforeEach(() => { pc.account = ACCOUNT; pc.needsKeys = true; });

      test("offers the add for its keys in words of its own, and the press starts the add by the list with nothing listed and no window opened", async () => {
        const renderer = await mount();
        expect(words(renderer)).toContain(KEYS);
        expect(words(renderer)).not.toContain("Added");
        expect(buttons(renderer)).toEqual([KEYS_BTN]);
        await press(renderer, KEYS_BTN);
        expect(byList!.calls[0]).toEqual({ what: "POST /api/account/list/add", body: { account: ACCOUNT }, named: ACCOUNT });
        expect(words(renderer)).toContain(KEYS_WAIT);
        expect(buttons(renderer)).toEqual([STOP]);
        // the device whose number was confirmed signs its keys: the PC holds them, and the window says Added
        byList!.now = { state: "added", run: RUN, account: ACCOUNT, list: LIST };
        pc.needsKeys = false;
        await advance(ADDED_POLL_MS);
        expect(words(renderer)).toContain("Added");
        // nothing of the old way: no listing in the directory, no pairing window, no one press
        expect([directory, links(), admitted]).toEqual([[], 0, []]);
        expect(paths()).not.toContain("/api/account/one-press");
      });

      test("a wait for this PC's add that finds it in the account with no key of its own in the list offers its keys, never Added", async () => {
        pc.account = null;
        pc.needsKeys = false;
        const renderer = await waitingFrom();
        expect(words(renderer)).toContain(WAIT);
        // the PC came into the account by a move of its list meanwhile, with no key of its own there
        pc.account = ACCOUNT;
        pc.needsKeys = true;
        await advance(ADDED_POLL_MS);
        expect(words(renderer)).not.toContain("Added");
        expect(words(renderer)).toContain(KEYS);
        expect(buttons(renderer)).toEqual([KEYS_BTN]);
      });

      test("a second press while the first start of its add is on its way starts nothing and gives up nothing", async () => {
        let release!: () => void;
        const wait = new Promise<void>((resolve) => { release = resolve; });
        byList!.started = () => wait;
        const renderer = await mount();
        await press(renderer, KEYS_BTN);
        await press(renderer, KEYS_BTN);
        release();
        await settle();
        expect([starts(), cancels(), buttons(renderer)]).toEqual([1, [], [STOP]]);
        expect(words(renderer)).toContain(KEYS_WAIT);
      });

      test("never says Added while this PC still says it needs keys, whatever its add answered: the offer stays", async () => {
        const renderer = await mount();
        await press(renderer, KEYS_BTN);
        byList!.now = { state: "added", run: RUN, account: ACCOUNT, list: LIST };
        await advance(ADDED_POLL_MS);
        expect(words(renderer)).not.toContain("Added");
        expect(words(renderer)).toContain(KEYS);
        expect(buttons(renderer)).toEqual([KEYS_BTN]);
      });

      test("Stop waiting gives that add up by its run and offers it again; an add the PC ends says why", async () => {
        const renderer = await mount();
        await press(renderer, KEYS_BTN);
        await press(renderer, STOP);
        expect([cancels().map(({ body }) => body), buttons(renderer)]).toEqual([[{ run: RUN }], [KEYS_BTN]]);
        byList!.now = null;
        await press(renderer, KEYS_BTN);
        byList!.now = { state: "ended", run: RUN, account: ACCOUNT, why: "cancelled" };
        await advance(ADDED_POLL_MS);
        expect(words(renderer)).toContain("The numbers were not the same, so nothing was added.");
        expect([buttons(renderer), links()]).toEqual([[KEYS_BTN], 0]);
      });

      test("a PC that holds its keys says Added, and one signed in to another account is offered nothing", async () => {
        pc.needsKeys = false;
        expect(words(await mount())).toContain("Added");
        pc.needsKeys = true;
        signedIn = "acct_other";
        const other = await mount();
        expect(buttons(other)).toEqual([]);
        expect(words(other)).not.toContain(KEYS);
      });
    });

    test.each([
      ["an add the PC ends (the numbers were not the same) ends the wait and says why",
        "cancelled", "The numbers were not the same, so nothing was added. If the device that adds this PC showed another number, something stood between the two: try once more, and if they differ again, do not add it."],
      ["three numbers none confirmed end the wait with the card's own sentence",
        "attempts", "Too many tries for this PC. Start again on the PC in a few minutes."],
    ] as const)("%s", async (_name, why, msg) => {
      const renderer = await waitingFrom();
      byList!.now = { state: "ended", run: RUN, account: ACCOUNT, why };
      await advance(ADDED_POLL_MS);
      expect(byList!.calls.map(({ what }) => what)).toContain(`GET /api/account/list/add?run=${RUN}`);
      expect(words(renderer)).toContain(msg);
      expect([buttons(renderer), tab.getItem(MARKER)]).toEqual([[ADD], null]);
    });

    test("an add whose ten minutes ran out is started again while the wait runs, and Stop waiting gives up the new one", async () => {
      const renderer = await waitingFrom();
      byList!.now = { state: "ended", run: RUN, account: ACCOUNT, why: "timeout" };
      byList!.start = running(NEXT);
      await advance(ADDED_POLL_MS);
      expect([starts(), marker()!.run]).toEqual([2, NEXT]);
      expect(words(renderer)).toContain(WAIT);
      await press(renderer, STOP);
      expect(cancels().map(({ body }) => body)).toEqual([{ run: NEXT }]);
    });

    test("an add started again after Stop waiting gave the wait up is given up too", async () => {
      const renderer = await waitingFrom();
      byList!.now = { state: "ended", run: RUN, account: ACCOUNT, why: "timeout" };
      byList!.start = running(NEXT);
      let release!: () => void;
      byList!.started = () => new Promise<void>((done) => { release = done; });
      await advance(ADDED_POLL_MS);
      expect(starts()).toBe(2);
      await press(renderer, STOP);
      release();
      await settle();
      expect([cancels().map(({ body }) => body), buttons(renderer)]).toEqual([[{ run: RUN }, { run: NEXT }], [ADD]]);
    });

    test("Stop waiting gives up the run the tab keeps for the wait, which another copy may have started again", async () => {
      const renderer = await waitingFrom();
      tab.setItem(MARKER, JSON.stringify({ ...marker()!, run: NEXT }));
      await press(renderer, STOP);
      expect(cancels().map(({ body }) => body)).toEqual([{ run: NEXT }]);
    });

    test("a PC that never answers the naming of its account holds the add for NAMING_MS at most", async () => {
      hangNaming = true;
      const renderer = await waitingFrom();
      expect(starts()).toBe(0);
      await advance(NAMING_MS);
      expect(starts()).toBe(1);
      expect(words(renderer)).toContain(WAIT);
    });

    test("an add whose ten minutes ran out is not started again once the address answers for another PC: the wait ends", async () => {
      const renderer = await waitingFrom();
      pc.healthId = OTHER_SERVER;
      byList!.now = { state: "ended", run: RUN, account: ACCOUNT, why: "timeout" };
      byList!.start = running(NEXT);
      await advance(ADDED_POLL_MS);
      expect([starts(), buttons(renderer), tab.getItem(MARKER)]).toEqual([1, [ADD], null]);
    });

    test("the old way stays shut while the add by the list runs: the window the listing opened is closed, and the wait opens none", async () => {
      await waitingFrom();
      // the listing asked for the window (the PC's relay key comes with it), and the press closed it once the PC said its add runs
      expect([links(), closes()]).toEqual([1, 1]);
      expect(paths().lastIndexOf("/api/relay/link/close")).toBeGreaterThan(paths().indexOf("/api/account/list/add"));
      // no reopening every 30 seconds while it waits
      await advance(3 * REOPEN_MS);
      expect(links()).toBe(1);
      // the relist keeps the listing in the account, and closes at once the window it had to open for it
      await advance(RELIST_MS - 3 * REOPEN_MS);
      expect([directory, links(), closes()]).toEqual([["putPc", "putPc"], 2, 2]);
    });

    test("a wait begun by the list never opens the old window again where a restart of its add answers no_list: it asks the list again", async () => {
      await waitingFrom();
      expect(links()).toBe(1);
      // the run's ten minutes are over; the PC is asked to start it again, and answers no_list (its account service did not
      // name the list at that moment), which is no word that the account keeps none
      byList!.now = { state: "ended", run: RUN, account: ACCOUNT, why: "timeout" };
      byList!.start = { state: "no_list", account: ACCOUNT };
      await advance(ADDED_POLL_MS);
      expect(starts()).toBe(2);
      for (let round = 0; round < 3; round++) await advance(REOPEN_MS);
      // no window again, and the add by the list asked for again, a round apart
      expect([links(), starts()]).toEqual([1, 5]);
      expect(paths()).not.toContain("/api/account/one-press");
      // once the PC names the list again, the wait follows the new run
      byList!.start = running(NEXT);
      await advance(REOPEN_MS);
      expect([marker()!.run, links()]).toEqual([NEXT, 1]);
    });

    test("a wait begun by the list whose add could not be started again ends at its thirty minutes saying so, with no window left open", async () => {
      const renderer = await waitingFrom();
      byList!.now = { state: "ended", run: RUN, account: ACCOUNT, why: "timeout" };
      byList!.start = { state: "no_list", account: ACCOUNT };
      await advance(ADDED_POLL_MS);
      await advance(WAITING_MS);
      expect(words(renderer)).toContain("This PC could not be added by your account's list in time. Try again.");
      expect([buttons(renderer), tab.getItem(MARKER), closes()]).toEqual([[ADD], null, links()]);
    });

    test("the wait shows the PC's number where the person pressed Add this PC, and The numbers match confirms it for its run", async () => {
      const renderer = await waitingFrom();
      byList!.now = { state: "number", run: RUN, account: ACCOUNT, list: LIST, digits: "482913", until: new Date(at + 120_000).toISOString() };
      await advance(ADDED_POLL_MS);
      expect(words(renderer)).toContain("This PC is being added to your account. Does the device adding it show 482 913?");
      expect(buttons(renderer)).toEqual(["The numbers match", "Cancel", STOP]);
      // the window's own prompt leaves this number to the wait while the wait shows it: one place takes the yes
      expect(listNumberHeld(RUN)).toBe(true);
      await press(renderer, "The numbers match");
      expect(byList!.calls.filter(({ what }) => what === "POST /api/account/list/add/confirm").map(({ body }) => body)).toEqual([{ run: RUN, digits: "482913" }]);
      // confirmed: the number goes, and the wait goes on until the device's entry adds the PC
      await advance(ADDED_POLL_MS);
      expect(words(renderer)).not.toContain("482 913");
      expect([buttons(renderer), listNumberHeld(RUN)]).toEqual([[STOP], false]);
    });

    test("Cancel beside the PC's number says the numbers were not the same, and the wait ends", async () => {
      const renderer = await waitingFrom();
      byList!.now = { state: "number", run: RUN, account: ACCOUNT, list: LIST, digits: "482913", until: new Date(at + 120_000).toISOString() };
      await advance(ADDED_POLL_MS);
      await press(renderer, "Cancel");
      expect(cancels().map(({ body }) => body)).toEqual([{ run: RUN }]);
      await advance(ADDED_POLL_MS);
      expect(words(renderer)).toContain("The numbers were not the same, so nothing was added.");
      expect(buttons(renderer)).toEqual([ADD]);
    });

    test("a relist keeps the run the tab holds for the wait (another copy started it again), and Stop waiting gives that run up", async () => {
      const renderer = await waitingFrom();
      // another copy of the screen started the add again: the tab holds its new run for the same wait
      tab.setItem(MARKER, JSON.stringify({ ...marker()!, run: NEXT }));
      await advance(RELIST_MS);
      expect([directory, marker()!.run]).toEqual([["putPc", "putPc"], NEXT]);
      await press(renderer, STOP);
      expect(cancels().map(({ body }) => body)).toEqual([{ run: NEXT }]);
    });

    test("the PC joins by its list: the wait says Added", async () => {
      const renderer = await waitingFrom();
      pc.account = ACCOUNT;
      byList!.now = { state: "added", run: RUN, account: ACCOUNT, list: LIST };
      await advance(ADDED_POLL_MS);
      expect(words(renderer)).toContain("Added");
      expect(tab.getItem(MARKER)).toBeNull();
    });
  });
});
