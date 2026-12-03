import { notePcTap } from "./pcTap.ts";
import { afterEach, beforeEach, expect, it, jest } from "bun:test";
import { createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FakeAccountService, WEB_REDIRECT } from "../../../shared/account-service-fake.ts";
import type { HoldState } from "../../../shared/account-devices-api.ts";
import { accountDeviceId } from "../../../shared/account-records.ts";
import { generateKeyPair } from "../../../shared/relay-e2ee.ts";
import { ACCOUNT_OPENS_ALL_FEATURE, encodeFrame, FrameType, MuxProtocolError, RELAY_PROTOCOL } from "../../../shared/relay-mux.ts";
import { deriveServerId } from "../../../shared/relay-server-proof.ts";
import { RelayShell, type RelayShellProps } from "../../components/RelayShell.tsx";
import { beginSignIn } from "../account/signin.ts";
import { isNewAccountPc, type MyPc } from "../account/myPcs.ts";
import type { AccountList, AccountListView } from "../account/accountList.ts";
import { SignedOutError } from "../account/service.ts";
import { memoryAccountStore } from "../account/store.ts";
import { SettingsProvider } from "../settings.ts";
import { nativeTransport, setTransport } from "../transport.ts";
import { accountOpenPeer, accountOpenRefusalFrame } from "./accountOpenPeer.fixture.ts";
import type { ShellDeviceStore } from "./device.ts";
import { createShellTestPage } from "./shell.test.tsx";
import { AccountListUnsupportedError, AccountOpenUnsupportedError } from "../../../shared/relay-channel.ts";
import { noteSession, readSeenPcs } from "../account/seenPcs.ts";
import { accountLaunchPcs, mountRelayShell, type RelayShellMount } from "./shell.tsx";
import { markRemovedPc, removedPcs } from "./shellState.ts";
import { openRelayTransport, RelayTransport } from "./transport.ts";

const SERVICE = "https://account.ovis.sh";
const APP = "https://app.ovis.sh";
const RELAY = "wss://relay.ovis.sh";
const LIST = "5c".repeat(32);
const LIST_HEAD = { seq: 4, hash: "4d".repeat(32) };
const JOIN_PLACE = { id: LIST, seq: 3, hash: "ab".repeat(32) };
const store: ShellDeviceStore = {
  get: async () => undefined, list: async () => [], remove: async () => {},
  removeRow: async () => false, update: async (_id, change) => change(undefined),
};

let browser: ReturnType<typeof createShellTestPage>;
beforeEach(() => { browser = createShellTestPage(); browser.setVisibility("hidden"); });
afterEach(() => { jest.useRealTimers(); setTransport(nativeTransport); browser.dispose(); });

type ListedOpts = {
  holds: boolean; in?: boolean; read?: () => void; waits?: boolean;
  adopted?: (offer: { list: string; seq: number; hash: string }, account?: string) => void;
  until?: () => number | null; shown?: () => number; out?: boolean;
  peer?: { readonly list: string; readonly head: { readonly seq: number; readonly hash: string } };
  account?: string; took?: () => void;
};
type OpenFn = (...args: [...Parameters<NonNullable<RelayShellMount["open"]>>, ReturnType<typeof generateKeyPair>]) => Promise<RelayTransport>;

async function accountPc({ release = true, loseRegistrationReply = false, newUntil = null, seen = true, label, phoneSheet = false, listed, admits = false, open }: {
  release?: boolean; loseRegistrationReply?: boolean; seen?: boolean; admits?: boolean;
  listed?: ListedOpts; newUntil?: string | null; label?: string; phoneSheet?: boolean; open: OpenFn;
}) {
  const identity = generateKeyPair();
  const serverId = deriveServerId(identity.publicKey);
  const entry = { server_id: serverId, label: "Desk", public_key: Buffer.from(identity.publicKey).toString("hex"), relay: RELAY, added_at: new Date().toISOString(), last_seen_at: seen ? new Date().toISOString() : null, new_until: newUntil };
  const accountStore = memoryAccountStore();
  const service = new FakeAccountService();
  service.signInAs("github", "acct_1");
  const started = await beginSignIn("github", { store: accountStore, service: SERVICE, redirectUri: WEB_REDIRECT });
  const returned = (await service.fetch(started)).headers.get("location");
  if (returned === null) throw new TypeError("Missing OAuth return");
  const requests: string[] = [], registrationKeys: string[] = [], registrationLabels: (string | undefined)[] = [], navigations: string[] = [];
  const navigated = Promise.withResolvers<string>(), appOpened = Promise.withResolvers<void>();
  let props: RelayShellProps | undefined, apps = 0;
  const waiting: (() => void)[] = [];
  const wake = (): void => { for (const resume of waiting.splice(0)) resume(); };
  const render = (node: ReactNode): void => {
    if (!isValidElement<{ readonly children?: ReactNode }>(node)) throw new TypeError("Missing shell");
    if (node.type === RelayShell && isValidElement<RelayShellProps>(node)) { props = node.props; wake(); return; }
    render(node.props.children);
  };
  const settled = async (holds: () => boolean): Promise<void> => {
    for (;;) {
      const next = new Promise<void>((resolve) => { waiting.push(resolve); });
      if (holds()) return;
      await next;
    }
  };
  let directoryHeld: Promise<void> = Promise.resolve();
  const holdDirectory = (): (() => void) => {
    const held = Promise.withResolvers<void>();
    directoryHeld = held.promise;
    return () => { directoryHeld = Promise.resolve(); held.resolve(); };
  };
  const fragmentListeners: { readonly load: number; readonly listener: EventListener }[] = [];
  let loads = 0;
  const listen = window.addEventListener.bind(window);
  window.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    if (type === "hashchange" && typeof listener === "function") fragmentListeners.push({ load: loads, listener });
    listen(type, listener, options);
  }) as typeof window.addEventListener;
  const memberKey = (await accountStore.key()).public_spki;
  const listReads: number[] = [];
  const listHeard: (() => void)[] = [];
  const listView = (): AccountListView => listed?.in === false ? { account: "acct_1", reached: true, status: listed.waits === true ? { at: "not_in", list: LIST, why: "not_mine", claim: "claimed" } : { at: "off" }, devices: [], pcs: [] }
    : listed?.out === true ? { account: "acct_1", reached: true, status: { at: "following", list: LIST, standing: "out", head: 2, read_at: 1, trouble: null }, devices: [], pcs: [] } : ({
    account: listed?.account ?? "acct_1", reached: true, status: { at: "following", list: LIST, standing: "in", head: 1, read_at: 1, trouble: null },
    devices: [{ key: memberKey, self: true, power: listed?.until === undefined ? "full" : "bound", role: "drive", until: listed?.until?.() ?? null, carried: false, name: null }],
    pcs: listed?.holds ? [{ endpoint: entry.public_key, server_id: serverId, how: "added", allows: true, name: { label: "Desk", os: null }, seq: 1, by: memberKey, new_at: null }] : [],
  });
  const accountList: AccountList | undefined = listed === undefined ? undefined : {
    sync: async () => { listReads.push(Date.now()); listed.read?.(); return listView(); }, follows: async () => true,
    view: listView, subscribe: (listener) => { listHeard.push(() => listener(listView())); return () => {}; }, holdsPc: () => listed.holds, pcOfKey: () => null, due: () => null,
    shadow: async () => null, dropNames: async () => {}, forget: async () => {}, pinnedElsewhere: async () => null, adopt: async (offer, account) => { listed.adopted?.(offer, account); return listView(); }, writer: () => null,
    placeAt: (seq) => listed.peer !== undefined && seq === listed.peer.head.seq ? listed.peer.head : null,
    holdsEntry: () => false, gossip: () => listed.peer === undefined ? null : { list: listed.peer.list, place: listed.peer.head },
    pageAfter: (after) => listed.peer === undefined ? null : { list: listed.peer.list, after, entries: ["entry"], head: listed.peer.head },
    compare: () => null, takeFromPeer: async () => { listed.took?.(); return null; }, knowsPc: () => listed.peer !== undefined,
    kept: async () => null, keep: async () => { throw new Error("nothing is signed in this test"); }, unkeep: async () => {}, waiting: async () => null, cancel: async () => "gone" as const,
    shown: () => listed.shown?.() ?? Math.floor(Date.now() / 1000),
  };
  const mountAt = (entryUrl: string) => { loads++; return mountRelayShell({
    container: Object.create(null), entryUrl, shellVersion: "1.0.0", store, accountStore, ...(label === undefined ? {} : { label }), ...(accountList === undefined ? {} : { accountList }),
    ...(new URL(entryUrl).pathname === "/" ? { navigatedSinceEntry: () => true } : {}),
    accountService: SERVICE, accountFetch: async (input, init) => {
      const path = new URL(input instanceof Request ? input.url : input).pathname;
      requests.push(path);
      switch (path) {
        case "/v1/pcs": await directoryHeld; return Response.json({ pcs: [entry] });
        case "/v1/admissions": if (admits && init?.method === "POST") return Response.json({ id: "adm-1" }); return service.fetch(input, init);
        case "/v1/devices/challenge": return release ? Response.json({ challenge_id: "12".repeat(16), challenge: "register-this-sign-in" }) : new Response(null, { status: 404 });
        case "/v1/devices": {
          const { key, label: named } = JSON.parse(String(init?.body)) as { key: string; label?: string };
          registrationKeys.push(key);
          registrationLabels.push(named);
          if (key !== registrationKeys[0]) return new Response(null, { status: 409 });
          if (loseRegistrationReply && registrationKeys.length === 1) throw new TypeError("Registration reply lost after commit");
          return Response.json({ no: 7, key });
        }
        default: return service.fetch(input, init);
      }
    },
    createRoot: () => ({ render, unmount() {} }),
    renderApp: () => { apps++; appOpened.resolve(); wake(); return { render() {}, unmount() {} }; },
    pendingPush: { get: async () => undefined, clear: async () => {} },
    checkPc: async () => ({ kind: "offline", reason: "relay" }),
    navigate: (path) => {
      navigations.push(path);
      navigated.resolve(path);
      const sheet = props?.sheetJoin != null && props.scoped && ["confirm", "connecting", "compare", "failed"].includes(props.state.kind);
      if (phoneSheet && sheet && path.startsWith("/s/")) { props!.onCancel(); props!.onBack(); }
      wake();
    },
    open: (offer, options) => { const opening = open(offer, options, identity); wake(); return opening; },
  }); };
  const land = (path: string): void => {
    const url = new URL(path, APP);
    Object.assign(window.location, { href: url.href, pathname: url.pathname, search: url.search, hash: url.hash });
    for (const { load, listener } of fragmentListeners) if (load === loads) listener(new Event("hashchange"));
  };
  await mountAt(`${APP}/${new URL(returned).hash}`);
  const current = (): RelayShellProps => { if (props === undefined) throw new TypeError("Missing shell props"); return props; };
  const action = (): "open" | "join" => {
    const { state } = current();
    if (state.kind !== "empty" || state.account?.kind !== "signed-in" || state.account.pcs === null) throw new TypeError("Missing signed-in directory");
    const row = state.account.pcs[0];
    return row?.accountOpen === true && !isNewAccountPc(row, Date.now()) ? "open" : "join";
  };
  const sheetRead = (): Promise<void> => settled(() => props?.state.kind === "confirm" && props.state.account === "listed");
  return { listMoved: () => { for (const tell of listHeard) tell(); }, accountStore, serverId, endpoint: entry.public_key, memberKey, listReads, requests, registrationKeys, registrationLabels, navigations, navigated: navigated.promise, appOpened: appOpened.promise, current, action, apps: () => apps, settled, sheetRead, land, holdDirectory, reload: () => mountAt(`${APP}/`), openPage: () => mountAt(`${APP}/s/${serverId}/`), follow: (path: string) => mountAt(`${APP}${path}`) };
}

class Admitted extends RelayTransport {
  override get server() { return { version: "1.0.0", relayProtocol: RELAY_PROTOCOL }; }
}

class LetIn extends Admitted {
  closes = 0;
  override get listPlace() { return JOIN_PLACE; }
  override close(): void { this.closes += 1; super.close(); }
}

class Pinned extends Admitted {
  readonly asked: string[] = [];
  constructor(offer: ConstructorParameters<typeof RelayTransport>[0], private readonly version = "1.0.0") { super(offer); }
  override get server() { return { version: this.version, relayProtocol: RELAY_PROTOCOL, features: ["account-list-1"] }; }
  override get followsList() { return true; }
  override get route() { return "relay" as const; }
  override async fetch(input: RequestInfo | URL): Promise<Response> {
    const path = String(input);
    this.asked.push(path);
    if (path === "/api/account/list/head") return Response.json({ list: LIST, place: { seq: 3, hash: "3c".repeat(32) }, asks: { list: LIST, after: 3 } });
    if (path === "/api/account/list/page") return Response.json({ verdict: "caught_up", list: LIST, place: LIST_HEAD });
    return new Response(null, { status: 404 });
  }
  override close(): void { this.asked.push("close"); super.close(); }
}

class HeldHead extends Pinned {
  held: { readonly promise: Promise<void> } | null = null;
  answered = false;
  override async fetch(input: RequestInfo | URL): Promise<Response> {
    const gate = this.held;
    if (String(input) !== "/api/account/list/head" || gate === null) return super.fetch(input);
    this.held = null;
    this.asked.push(String(input));
    await gate.promise;
    this.answered = true;
    return Response.json({ list: LIST, place: { seq: 7, hash: "7a".repeat(32) }, page: { list: LIST, after: 6, entries: ["entry"], head: { seq: 7, hash: "7a".repeat(32) } } });
  }
}

async function polled(done: () => boolean, ms = 5_000): Promise<void> {
  const end = performance.now() + ms;
  while (!done()) {
    if (performance.now() > end) throw new Error("timed out");
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
}

const flushMicrotasks = async (turns = 500): Promise<void> => { for (let turn = 0; turn < turns; turn++) await Promise.resolve(); };
const inADay = (): string => new Date(Date.now() + 23 * 60 * 60_000).toISOString();
const refused = (code: string, hold?: HoldState) => Object.assign(new MuxProtocolError("protocol_error", "PC refused"), { code, ...(hold === undefined ? {} : { hold }) });
const authFailedFrame = () => encodeFrame({ type: FrameType.SESSION_ERROR, stream_id: 0, flags: 0, payload: { code: "auth_failed", message: "" } });
const renderShell = (props: RelayShellProps) => renderToStaticMarkup(createElement(SettingsProvider, null, createElement(RelayShell, props)));
const offerPath = (serverId: string) => expect.stringContaining(`/s/${serverId}/#offer=`);
type WirePeerOpts = Omit<Parameters<typeof accountOpenPeer>[1], "features"> & { readonly features?: readonly string[] };
const wireOpen = (peerOpts: WirePeerOpts): OpenFn =>
  (offer, options, identity) => openRelayTransport(offer, { ...options, socket: () => accountOpenPeer(identity, { provisional: true, ...peerOpts, features: peerOpts.features ?? [ACCOUNT_OPENS_ALL_FEATURE] }) });
const cameBy = async (offer: Parameters<NonNullable<RelayShellMount["open"]>>[0], options: Parameters<NonNullable<RelayShellMount["open"]>>[1]) => {
  const device = await options?.store?.get(offer.server_id);
  return { how: options?.accountListKey === true ? "list" : options?.accountOpensAll === true ? "sign-in" : "other", key: device?.public_spki, id: device?.device_id };
};

async function newPcSheet(run: Awaited<ReturnType<typeof accountPc>>): Promise<string> {
  await run.openPage();
  const path = run.navigations.at(-1);
  if (path === undefined || !path.startsWith(`/s/${run.serverId}/#offer=`)) throw new TypeError("Missing the PC's join sheet");
  run.land(path);
  await run.sheetRead();
  return path;
}

it.each([
  ["a newly added account PC", inADay],
  ["an account PC whose new window does not parse", () => "garbage"],
])("A3: %s is marked New, its page waits for a press, and the press signs in with the account key", async (_case, newUntil) => {
  const attempts: boolean[] = [];
  const pressed = Promise.withResolvers<void>();
  const run = await accountPc({
    newUntil: newUntil(),
    open: async (_offer, options) => { attempts.push(options?.accountOpensAll === true); pressed.resolve(); throw new RangeError("Stop after observing the requested connection"); },
  });
  const action = run.action();
  await run.openPage();
  expect(attempts).toEqual([]);
  const path = run.navigations[0];
  if (path === undefined) throw new TypeError("Missing the PC's join screen");
  await run.follow(path);
  expect(run.current().state.kind).toBe("confirm");
  await run.sheetRead();
  expect(attempts).toEqual([]);
  expect(run.apps()).toBe(0);
  run.current().onPair();
  await pressed.promise;
  expect(attempts).toEqual([true]);
  expect(action).toBe("join");
});

it("a press on a new PC's sheet opens it by the account key when the PC lets this device in; a reload asks for the press again", async () => {
  const attempts: boolean[] = [];
  const run = await accountPc({ newUntil: inADay(), open: async (offer, options) => { attempts.push(options?.accountOpensAll === true); return new Admitted(offer); } });
  const sheet = await newPcSheet(run);
  expect({ attempts, apps: run.apps() }).toEqual({ attempts: [], apps: 0 });
  run.current().onPair();
  await run.appOpened;
  expect({ attempts, apps: run.apps(), navigations: run.navigations }).toEqual({ attempts: [true], apps: 1, navigations: [sheet] });
  expect(browser.sessionStore.has("ovis-confirmed-pc")).toBe(false);
  await run.openPage();
  expect({ attempts, apps: run.apps(), navigations: run.navigations.length }).toEqual({ attempts: [true], apps: 1, navigations: 2 });
  await run.follow(run.navigations[1]!);
  await run.sheetRead();
  expect({ attempts, apps: run.apps(), screen: run.current().state.kind }).toEqual({ attempts: [true], apps: 1, screen: "confirm" });
});

it("a launch's join card for a new PC asks the PC by a join and never by the account key", async () => {
  const attempts: boolean[] = [];
  const asked = Promise.withResolvers<void>();
  const run = await accountPc({ newUntil: inADay(), open: async (_offer, options) => { attempts.push(options?.accountOpensAll === true); asked.resolve(); throw new RangeError("Stop at the join"); } });
  browser.sessionStore.set("ovis-launch-join", run.serverId);
  await run.openPage();
  await run.follow(run.navigations[0]!);
  await asked.promise;
  expect({ attempts, apps: run.apps() }).toEqual({ attempts: [false], apps: 0 });
});

it.each([
  ["not_listed, twice", () => refused("not_listed"), 2],
  ["admission", () => refused("admission"), 1],
  ["auth_failed (a key the PC does not list)", () => new MuxProtocolError("auth_failed", ""), 1],
  ["a PC without the account's way in", () => new AccountOpenUnsupportedError(), 1],
] as const)("a new PC that refuses the pressed account sign-in (%s) gets the join the press asked for, on the same sheet, with no second press", async (_case, refusal, tries) => {
  const attempts: boolean[] = [];
  const run = await accountPc({ newUntil: inADay(), phoneSheet: true, open: async (_offer, options) => {
    attempts.push(options?.accountOpensAll === true);
    if (options?.accountOpensAll === true) throw refusal();
    throw new RangeError("Stop at the join");
  } });
  const sheet = await newPcSheet(run);
  run.current().onPair();
  await run.settled(() => attempts.length === tries + 1);
  expect({ attempts, navigations: run.navigations, apps: run.apps(), removed: removedPcs()[run.serverId], confirmed: browser.sessionStore.has("ovis-confirmed-pc") }).toEqual({
    attempts: [...Array(tries).fill(true), false], navigations: [sheet], apps: 0, removed: undefined, confirmed: false,
  });
});

it("a device its new PC removed gets only the join a press sent before, once: the PC's refusal of it ends the press, and nothing asks again by itself", async () => {
  const attempts: ("account" | "join")[] = [];
  let shownForApproval = 0;
  const run = await accountPc({ newUntil: inADay(), phoneSheet: true, open: async (_offer, options) => {
    attempts.push(options?.accountOpensAll === true ? "account" : "join");
    if (options?.accountOpensAll === true) throw new MuxProtocolError("auth_failed", "");
    await options?.compare?.("123456");
    shownForApproval++;
    throw new MuxProtocolError("auth_failed", "");
  } });
  markRemovedPc(run.serverId, "removed");
  const sheet = await newPcSheet(run);
  jest.useFakeTimers();
  run.current().onPair();
  await run.settled(() => { const { state } = run.current(); return state.kind === "failed" && state.failure === "pair-declined"; });
  expect(browser.sessionStore.has("ovis-confirmed-pc")).toBe(false);
  jest.advanceTimersByTime(30 * 60_000);
  await flushMicrotasks();
  expect({ attempts, shownForApproval, apps: run.apps(), navigations: run.navigations, removed: removedPcs()[run.serverId] }).toEqual({
    attempts: ["account", "join"], shownForApproval: 1, apps: 0, navigations: [sheet], removed: "removed",
  });
  await run.openPage();
  expect(attempts).toHaveLength(2);
});

it("wire: a new PC that does not list this device's key answers auth_failed, and the press goes on to the join", async () => {
  let auths = 0, joins = 0;
  const wire = wireOpen({ auth: () => { auths++; return authFailedFrame(); } });
  const run = await accountPc({ newUntil: inADay(), phoneSheet: true, open: (offer, options, identity) => {
    if (options?.accountOpensAll !== true) { joins++; throw new RangeError("Stop at the join"); }
    return wire(offer, options, identity);
  } });
  const sheet = await newPcSheet(run);
  run.current().onPair();
  await run.settled(() => joins === 1);
  expect({ auths, joins, navigations: run.navigations, removed: removedPcs()[run.serverId] }).toEqual({ auths: 1, joins: 1, navigations: [sheet], removed: undefined });
});

it("a new PC that holds the pressed account sign-in shows its hold, then opens when the PC lets this device in", async () => {
  const delay = 3_000;
  let until = "";
  const attempts: boolean[] = [];
  const run = await accountPc({ newUntil: inADay(), open: async (offer, options) => {
    attempts.push(options?.accountOpensAll === true);
    if (attempts.length === 1) throw refused("held", { reason: "join_hold", until });
    return new Admitted(offer);
  } });
  await newPcSheet(run);
  jest.useFakeTimers();
  until = new Date(Date.now() + delay).toISOString();
  run.current().onPair();
  await run.settled(() => { const { state } = run.current(); return state.kind === "connecting" && state.hold !== undefined; });
  expect(attempts).toEqual([true]);
  jest.advanceTimersByTime(delay);
  await run.appOpened;
  expect({ attempts, apps: run.apps(), navigations: run.navigations.length }).toEqual({ attempts: [true, true], apps: 1, navigations: 1 });
});

it("a PC past its 24 hours that answers its page's account sign-in with auth_failed, after it let this device in before, says this device was removed, as before", async () => {
  let attempts = 0;
  const run = await accountPc({ open: async () => { attempts++; throw new MuxProtocolError("auth_failed", ""); } });
  await noteSession("acct_1", run.endpoint, "none");
  await run.openPage();
  expect({ attempts, state: run.current().state, navigations: run.navigations, removed: removedPcs()[run.serverId] }).toEqual({
    attempts: 1, state: expect.objectContaining({ kind: "failed", failure: "revoked", server_id: run.serverId }), navigations: [], removed: "removed",
  });
});

it.each([
  ["answers its page's account sign-in with auth_failed, and never let this device in", () => new MuxProtocolError("auth_failed", "")],
  ["whose account sign-in was refused at its load", () => refused("admission")],
] as const)("a PC past its 24 hours (%s) leads to the join sheet and sends the join on press", async (_what, error) => {
  const attempts: boolean[] = [];
  const run = await accountPc({ open: async (_offer, options) => {
    attempts.push(options?.accountOpensAll === true);
    if (options?.accountOpensAll === true) throw error();
    throw new RangeError("Stop at the join");
  } });
  await run.openPage();
  expect({ attempts, navigations: run.navigations, removed: removedPcs()[run.serverId], confirmed: browser.sessionStore.has("ovis-confirmed-pc") }).toEqual({
    attempts: [true], navigations: [offerPath(run.serverId)], removed: undefined, confirmed: false,
  });
  run.land(run.navigations[0]!);
  await run.sheetRead();
  expect(attempts).toEqual([true]);
  run.current().onPair();
  await run.settled(() => attempts.length === 2);
  expect(attempts).toEqual([true, false]);
});

it("Ask again on the line that says this device was removed asks that PC to let it join, at once: it does not open the PC by the account key again", async () => {
  const attempts: boolean[] = [];
  const run = await accountPc({ open: async (_offer, options) => {
    attempts.push(options?.accountOpensAll === true);
    if (options?.accountOpensAll === true) throw new MuxProtocolError("auth_failed", "");
    throw new RangeError("Stop at the join");
  } });
  await noteSession("acct_1", run.endpoint, "none");
  await run.openPage();
  expect(run.current().state).toEqual(expect.objectContaining({ kind: "failed", failure: "revoked" }));
  run.current().onAskAgain?.();
  expect(run.navigations).toEqual([offerPath(run.serverId)]);
  expect(browser.sessionStore.get("ovis-launch-join")).toBe(run.serverId);
  run.land(run.navigations[0]!);
  await run.settled(() => attempts.length === 2);
  expect(attempts).toEqual([true, false]);
});

it("a new PC opened by the press that later ends its session with auth_failed says this device was removed, and asks to join by nothing", async () => {
  let fatal: ((error: Error) => void) | undefined;
  const attempts: boolean[] = [];
  const run = await accountPc({ newUntil: inADay(), open: async (offer, options) => { attempts.push(options?.accountOpensAll === true); fatal = options?.onFatal; return new Admitted(offer); } });
  const sheet = await newPcSheet(run);
  run.current().onPair();
  await run.appOpened;
  if (fatal === undefined) throw new TypeError("the open session was given no way to end");
  fatal(new MuxProtocolError("auth_failed", ""));
  await run.settled(() => run.current().state.kind === "failed");
  await flushMicrotasks();
  expect({ attempts, state: run.current().state, navigations: run.navigations, removed: removedPcs()[run.serverId] }).toEqual({
    attempts: [true], state: expect.objectContaining({ kind: "failed", failure: "revoked", server_id: run.serverId }), navigations: [sheet], removed: "removed",
  });
});

it("a press made while the sheet's page still reads the account's PCs waits for them, then signs in by the account key", async () => {
  const attempts: boolean[] = [];
  const run = await accountPc({ newUntil: inADay(), open: async (offer, options) => { attempts.push(options?.accountOpensAll === true); return new Admitted(offer); } });
  await run.openPage();
  const release = run.holdDirectory();
  run.land(run.navigations[0]!);
  await run.settled(() => { const { state } = run.current(); return state.kind === "confirm" && state.account === "checking"; });
  run.current().onPair();
  await flushMicrotasks();
  expect(attempts).toEqual([]);
  release();
  await run.appOpened;
  expect({ attempts, apps: run.apps(), navigations: run.navigations.length }).toEqual({ attempts: [true], apps: 1, navigations: 1 });
});

it("a press on a new PC's sheet with no registered key here sends the join, as before", async () => {
  const attempts: boolean[] = [];
  const asked = Promise.withResolvers<void>();
  const run = await accountPc({ release: false, newUntil: inADay(), open: async (_offer, options) => { attempts.push(options?.accountOpensAll === true); asked.resolve(); throw new RangeError("Stop at the join"); } });
  await newPcSheet(run);
  run.current().onPair();
  await asked.promise;
  expect(attempts).toEqual([false]);
});

it("T34, P18: a normal sign-in opens a listed unpaired PC as its registered account row", async () => {
  const admissions: { feature: boolean | undefined; row: string | null | undefined; key: string | undefined }[] = [];
  const run = await accountPc({ open: async (offer, options) => {
    const row = await options?.store?.get(offer.server_id);
    admissions.push({ feature: options?.accountOpensAll, row: row?.device_id, key: row?.public_spki });
    return new Admitted(offer);
  } });
  const key = await run.accountStore.get("signin_key");
  const action = run.action();
  await run.openPage();
  expect({ number: key?.no, action, admissions, apps: run.apps(), navigations: run.navigations }).toEqual({
    number: 7, action: "open",
    admissions: key ? [{ feature: true, row: accountDeviceId(run.serverId, key.key.public_spki), key: key.key.public_spki }] : [],
    apps: 1, navigations: [],
  });
});

it("writes a session the PC let this device into in the device's own record of its PCs, by the PC's relay key, and nothing for one it refused", async () => {
  let endpoint = "";
  const before = Math.floor(Date.now() / 1000);
  const run = await accountPc({ open: async (offer, _options, identity) => { endpoint = Buffer.from(identity.publicKey).toString("hex"); return new Admitted(offer); } });
  await run.openPage();
  await run.settled(() => Object.keys(readSeenPcs("acct_1").pcs).length > 0);
  const kept = readSeenPcs("acct_1");
  expect(Object.keys(kept.pcs)).toEqual([endpoint]);
  expect(kept.pcs[endpoint]).toMatchObject({ how: "none" });
  expect(kept.pcs[endpoint]!.since).toBeGreaterThanOrEqual(before);
  expect(kept.pcs[endpoint]!.last).toBe(kept.pcs[endpoint]!.since!);
  const rejected = await accountPc({ open: async () => { throw new MuxProtocolError("auth_failed", ""); } });
  await rejected.openPage();
  await rejected.settled(() => rejected.navigations.length > 0 || rejected.current().state.kind === "failed");
  expect(Object.keys(readSeenPcs("acct_1").pcs)).toEqual([endpoint]);
});

it("T34: a sign-in on the hosted page registers its key under this device's name, which the PC's notice and lists then show", async () => {
  const run = await accountPc({ label: "Chrome (Android)", open: () => { throw new TypeError("no PC opens in this test"); } });
  expect(run.registrationLabels).toEqual(["Chrome (Android)"]);
});

it("C3: a reload of the join card a launch put up, not pressed yet, asks again and opens nothing by the account's key", async () => {
  const run = await accountPc({ open: () => { throw new TypeError("nothing may open before the press"); } });
  browser.sessionStore.set("ovis-launch-join", run.serverId);
  await run.openPage();
  expect({ apps: run.apps(), navigations: run.navigations }).toEqual({ apps: 0, navigations: [offerPath(run.serverId)] });
  expect(browser.sessionStore.get("ovis-launch-join")).toBe(run.serverId);
  await run.reload();
  expect(browser.sessionStore.get("ovis-launch-join")).toBe(run.serverId);
  const click = new Event("click");
  Object.defineProperty(click, "target", { value: { closest: () => ({ getAttribute: () => `/s/${run.serverId}/` }) } });
  browser.page.dispatchEvent(click);
  expect(browser.sessionStore.has("ovis-launch-join")).toBe(false);
});

it.each([
  ["with no release", { release: false, open: () => { throw new TypeError("nothing opens before the number"); } }],
  ["that does not take the account's way in", { open: async () => { throw new AccountOpenUnsupportedError(); } }],
] as const)("a just-added PC %s opens on its own page as a new PC, typing its number", async (_what, opts) => {
  const run = await accountPc({ seen: false, ...opts });
  await run.openPage();
  expect(run.navigations).toEqual([offerPath(run.serverId)]);
  expect(JSON.parse(browser.sessionStore.get("ovis-add-pc-sheet") ?? "null")).toMatchObject({ mode: "new", server_id: run.serverId, alone: true });
  expect(browser.sessionStore.get("ovis-typed-join")).toBe(run.serverId);
});

it("P18: an account service without the release only receives the challenge probe and still offers Join", async () => {
  const run = await accountPc({ release: false, open: () => { throw new TypeError("Join must wait for confirmation"); } });
  expect(run.action()).toBe("join");
  expect(run.requests.filter((path) => path.startsWith("/v1/devices"))).toEqual(["/v1/devices/challenge"]);
  expect(await run.accountStore.get("signin_key")).toBeUndefined();
  await run.openPage();
  expect(run.navigations).toEqual([expect.stringContaining(`/s/${run.serverId}/#`)]);
});

it.each([
  ["account_unreachable", "account-unreachable", "Desk could not reach your Ovis account"],
  ["account_readd_required", "account-readd", "Add Desk to your account again"],
] as const)("listing confirmation: %s says why on the PC's page, with Try again, and starts no pairing", async (code, failure, title) => {
  let attempts = 0;
  const run = await accountPc({ open: async () => { attempts++; throw refused(code); } });
  await run.openPage();
  expect(run.current().state).toMatchObject({ kind: "failed", failure });
  const screen = renderShell(run.current());
  expect(screen).toContain(title);
  expect(screen).toContain("Try again");
  expect({ attempts, navigations: run.navigations, key: (await run.accountStore.get("signin_key"))?.no }).toEqual({ attempts: 1, navigations: [], key: 7 });
});

it.each([
  ["account_unreachable", "account-unreachable"],
  ["account_readd_required", "account-readd"],
] as const)("listing confirmation wire: %s in answer to AUTH reaches a client that offered the feature", async (code, failure) => {
  const offered: boolean[] = [];
  const run = await accountPc({ open: wireOpen({
    hello: (frame) => { offered.push(frame.payload.features.includes("account-listing-errors-1")); },
    auth: () => accountOpenRefusalFrame(code, code),
  }) });
  await run.openPage();
  const state = run.current().state;
  expect<object>({ offered, screen: state.kind === "failed" ? state.failure : state.kind, navigations: run.navigations }).toEqual({ offered: [true], screen: failure, navigations: [] });
});

it.each([
  ["reloading", async (run: Awaited<ReturnType<typeof accountPc>>) => { await run.reload(); expect(run.action()).toBe("open"); await run.openPage(); expect(run.apps()).toBe(1); }],
  ["refreshing the same shell", async (run: Awaited<ReturnType<typeof accountPc>>) => { await run.current().onRefreshAccount?.(); expect(run.action()).toBe("open"); }],
] as const)("P18, T34: %s after a lost registration reply opens the PC with the same sign-in key", async (_how, recover) => {
  const run = await accountPc({ loseRegistrationReply: true, open: async (offer) => new Admitted(offer) });
  const pending = await run.accountStore.get("signin_key");
  if (pending === undefined) throw new TypeError("Missing pending registration");
  expect(pending.no).toBeNull();
  await recover(run);
  expect(run.registrationKeys).toEqual([pending.key.public_spki, pending.key.public_spki]);
});

it.each([false, true])("G5: an old PC (provisional WELCOME: %s) gets no account AUTH and offers pairing", async (provisional) => {
  let auths = 0;
  const run = await accountPc({ open: wireOpen({ features: [], provisional, auth: () => { auths++; return authFailedFrame(); } }) });
  await run.openPage();
  expect({ auths, navigation: run.navigations, state: run.current().state.kind }).toEqual({ auths: 0, navigation: [offerPath(run.serverId)], state: "connecting" });
});

it.each([
  ["not_listed", [true, true]],
  ["admission", [true]],
] as const)("T34, G5: %s offers the same PC's pairing path after the allowed account attempts", async (code, expected) => {
  const attempts: (boolean | undefined)[] = [];
  const run = await accountPc({ open: async (_offer, options) => { attempts.push(options?.accountOpensAll); throw refused(code); } });
  await run.openPage();
  expect({ attempts, navigation: run.navigations, apps: run.apps() }).toEqual({ attempts: [...expected], navigation: [offerPath(run.serverId)], apps: 0 });
});

it("T34, T53, P17: the held device shows the PC's deadline and retries when it expires", async () => {
  const delay = 4_321;
  const expired = Promise.withResolvers<boolean | undefined>();
  let attempts = 0, until = "";
  const run = await accountPc({ open: async (_offer, options) => {
    if (++attempts === 1) throw refused("held", { reason: "join_hold", until });
    expired.resolve(options?.accountOpensAll);
    throw refused("admission");
  } });
  jest.useFakeTimers();
  until = new Date(Date.now() + delay).toISOString();
  await run.openPage();
  expect(run.current().state.kind).toBe("connecting");
  const screen = renderShell(run.current());
  expect(screen).toContain('class="join-wait"');
  expect(screen).toContain("opens in 5 s");
  jest.advanceTimersByTime(delay - 1);
  expect(attempts).toBe(1);
  jest.advanceTimersByTime(1);
  expect(await expired.promise).toBe(true);
});

it.each<HoldState>([{ reason: "catching_up" }, { reason: "join_hold", until: null }])("P7, T53: a temporary hold without a deadline retries: $reason", async (hold) => {
  let attempts = 0;
  const run = await accountPc({ open: async (offer) => { if (++attempts === 1) throw refused("held", hold); return new Admitted(offer); } });
  jest.useFakeTimers();
  await run.openPage();
  jest.advanceTimersByTime(999);
  expect({ kind: run.current().state.kind, attempts }).toEqual({ kind: "connecting", attempts: 1 });
  jest.advanceTimersByTime(1);
  await run.appOpened;
  expect({ attempts, apps: run.apps(), navigations: run.navigations }).toEqual({ attempts: 2, apps: 1, navigations: [] });
});

it("T53: a hold deadline already past on this clock backs off rather than reconnecting immediately", async () => {
  let attempts = 0, until = "";
  const run = await accountPc({ open: async () => { if (++attempts <= 2) throw refused("held", { reason: "join_hold", until }); throw refused("admission"); } });
  jest.useFakeTimers();
  until = new Date(Date.now() - 1_000).toISOString();
  await run.openPage();
  for (const [advance, expected] of [[999, 1], [1, 2], [1_999, 2], [1, 3]] as const) {
    jest.advanceTimersByTime(advance);
    await flushMicrotasks(100);
    expect(attempts).toBe(expected);
  }
});

it.each([
  { code: "not_listed", auths: 2, screen: "connecting", pair: true },
  { code: "admission", auths: 1, screen: "connecting", pair: true },
  { code: "held", hold: { reason: "catching_up" }, auths: 1, screen: "connecting", pair: false },
  { code: "held", hold: { reason: "frozen", block: "b".repeat(64) }, auths: 1, screen: "connecting", pair: false },
  { code: "auth_revoked", auths: 1, screen: "revoked", pair: false },
] as const)("T34, G5, P7 wire: $code follows the decoded code, not the message 'held'", async (scenario) => {
  let auths = 0;
  const run = await accountPc({ open: wireOpen({ auth: () => { auths++; return accountOpenRefusalFrame(scenario.code, "held", "hold" in scenario ? scenario.hold : undefined); } }) });
  jest.useFakeTimers();
  await run.openPage();
  const state = run.current().state;
  expect({ auths, screen: state.kind === "failed" ? state.failure : state.kind, navigation: run.navigations }).toEqual({
    auths: scenario.auths, screen: scenario.screen, navigation: scenario.pair ? [offerPath(run.serverId)] : [],
  });
});

it("T53, P17 wire: a held refusal whose notice is not published yet reaches the shell as a hold with no deadline", async () => {
  const run = await accountPc({ open: wireOpen({ auth: () => accountOpenRefusalFrame("held", "", { reason: "join_hold", until: null }) }) });
  jest.useFakeTimers();
  await run.openPage();
  expect(run.current().state).toMatchObject({ kind: "connecting", hold: { reason: "join_hold", until: null } });
});

it("OD3, T53, P17 wire: a held device asks again within a second, so when the PC lets it in early (It's me) the app opens before the deadline", async () => {
  const rows: string[] = [];
  let until = "";
  const run = await accountPc({ open: wireOpen({ auth: (frame) => {
    const device_id = frame.payload.device_id;
    rows.push(device_id);
    return rows.length === 1
      ? accountOpenRefusalFrame("held", "", { reason: "join_hold", until })
      : encodeFrame({ type: FrameType.AUTH_OK, stream_id: 0, flags: 0, payload: { device_id, session_id: "cd".repeat(16), role: "drive" } });
  } }) });
  const key = await run.accountStore.get("signin_key");
  if (key === undefined) throw new TypeError("Missing registered key");
  const row = accountDeviceId(run.serverId, key.key.public_spki);
  jest.useFakeTimers();
  until = new Date(Date.now() + 10_000).toISOString();
  await run.openPage();
  expect({ rows, apps: run.apps() }).toEqual({ rows: [row], apps: 0 });
  jest.advanceTimersByTime(999);
  expect({ rows, apps: run.apps() }).toEqual({ rows: [row], apps: 0 });
  expect(run.current().state).toMatchObject({ kind: "connecting", hold: { reason: "join_hold", until } });
  jest.advanceTimersByTime(1);
  await run.appOpened;
  expect({ rows, apps: run.apps(), navigations: run.navigations }).toEqual({ rows: [row, row], apps: 1, navigations: [] });
});

it("T34 wire: the shell stays Connecting until the decoded hold deadline, then retries AUTH", async () => {
  const delay = 900;
  let until = "";
  const rows: string[] = [];
  const run = await accountPc({ open: wireOpen({ auth: (frame) => {
    rows.push(frame.payload.device_id);
    return rows.length === 1 ? accountOpenRefusalFrame("held", "", { reason: "join_hold", until }) : accountOpenRefusalFrame("admission", "");
  } }) });
  jest.useFakeTimers();
  until = new Date(Date.now() + delay).toISOString();
  await run.openPage();
  expect(run.current().state).toMatchObject({ kind: "connecting", hold: { reason: "join_hold", until } });
  jest.advanceTimersByTime(delay - 1);
  expect(rows).toHaveLength(1);
  jest.advanceTimersByTime(1);
  expect(await run.navigated).toContain(`/s/${run.serverId}/#offer=`);
  const key = await run.accountStore.get("signin_key");
  if (key === undefined) throw new TypeError("Missing registered key");
  expect(rows).toEqual(Array(2).fill(accountDeviceId(run.serverId, key.key.public_spki)));
});

it("a PC the account's signed list holds is opened with the key that list holds for this device, the account key", async () => {
  const came: Awaited<ReturnType<typeof cameBy>>[] = [];
  const run = await accountPc({ listed: { holds: true }, open: async (offer, options) => { came.push(await cameBy(offer, options)); return new Admitted(offer); } });
  await run.openPage();
  await run.appOpened;
  expect(came).toEqual([{ how: "list", key: run.memberKey, id: accountDeviceId(run.serverId, run.memberKey) }]);
  expect(run.registrationKeys[0]).not.toBe(run.memberKey);
});

it("a PC the list holds that follows no list itself is opened the way from before, once", async () => {
  const came: string[] = [];
  const run = await accountPc({ listed: { holds: true }, open: async (offer, options) => {
    const { how } = await cameBy(offer, options);
    came.push(how);
    if (how === "list") throw new AccountListUnsupportedError();
    return new Admitted(offer);
  } });
  await run.openPage();
  await run.appOpened;
  expect([came, run.apps()]).toEqual([["list", "sign-in"], 1]);
});

it("a PC that only the account service names stays a row, marked, that nothing opens by itself: a tap opens it the way from before", async () => {
  const came: string[] = [];
  const run = await accountPc({ listed: { holds: false }, open: async (offer, options) => { came.push((await cameBy(offer, options)).how); return new Admitted(offer); } });
  await run.settled(() => { const { state } = run.current(); return state.kind === "empty" && state.account?.kind === "signed-in" && state.account.pcs !== null; });
  const { state } = run.current();
  expect(state.kind === "empty" && state.account?.kind === "signed-in" ? state.account.pcs : null).toMatchObject([{ server_id: run.serverId, notInList: true, paired: false }]);
  expect([came, run.navigations, run.apps()]).toEqual([[], [], 0]);
  notePcTap(run.serverId);
  await run.openPage();
  await run.appOpened;
  expect([came, run.apps()]).toEqual([["sign-in"], 1]);
});

it("the page of such a PC that no press led to opens nothing: a reload, a restored tab or the app starting again puts up the sheet, and its press opens the PC", async () => {
  const came: string[] = [];
  const run = await accountPc({ listed: { holds: false }, open: async (offer, options) => { came.push((await cameBy(offer, options)).how); return new Admitted(offer); } });
  await run.openPage();
  const path = run.navigations[0];
  if (path === undefined) throw new TypeError("Missing the PC's join screen");
  expect([came, run.apps()]).toEqual([[], 0]);
  notePcTap("ab".repeat(16));
  await run.openPage();
  expect([came, run.apps(), run.navigations.length]).toEqual([[], 0, 2]);
  await run.follow(path);
  await run.sheetRead();
  expect([came, run.apps()]).toEqual([[], 0]);
  run.current().onPair();
  await run.appOpened;
  expect([came, run.apps()]).toEqual([["sign-in"], 1]);
});

it.each([
  ["follows this device's list though the device's copy does not name it", false],
  ["says it lets devices in by the list and is read for", true],
] as const)("a PC that %s is opened with the list key once it says so", async (_what, needsRead) => {
  const came: string[] = [];
  const listed: ListedOpts = needsRead
    ? { holds: false, in: false, read: () => { if (came.length > 0) { listed.in = true; listed.holds = true; } } }
    : { holds: false };
  const run = await accountPc({ listed, open: async (offer, options) => {
    const { how } = await cameBy(offer, options);
    came.push(how);
    if (how !== "list") throw new MuxProtocolError("account_list_required", "");
    return new Admitted(offer);
  } });
  notePcTap(run.serverId);
  await run.openPage();
  await run.appOpened;
  expect([came, run.apps()]).toEqual([["sign-in", "list"], 1]);
  if (needsRead) expect(run.listReads.length).toBeGreaterThanOrEqual(1);
});

it.each([
  ["wants the list key from a device in no list", { holds: false, in: false }, "account_list_required", "sign-in"],
  ["refuses the list key of a device it does not hold", { holds: true }, "auth_failed", "list"],
] as const)("a PC that %s leads to the join, and nothing says the device was removed", async (_what, listed, code, expectedHow) => {
  const came: string[] = [];
  const run = await accountPc({ listed, open: async (offer, options) => { came.push((await cameBy(offer, options)).how); throw new MuxProtocolError(code, ""); } });
  await run.openPage();
  await run.settled(() => run.current().state.kind === "failed" || run.navigations.length > 0);
  expect(came).toEqual([expectedHow]);
  expect(run.navigations[0]).toStartWith(`/s/${run.serverId}/#offer=`);
  expect(removedPcs()[run.serverId]).toBeUndefined();
});

it("a PC that begins to let devices in by the list under an open session is opened again with the list key, by itself", async () => {
  const came: string[] = [], fatal: ((error: Error) => void)[] = [];
  const again = Promise.withResolvers<void>();
  const listed: ListedOpts = { holds: false, in: false, read: () => { if (fatal.length > 0) { listed.in = true; listed.holds = true; } } };
  const run = await accountPc({ listed, open: async (offer, options) => {
    came.push((await cameBy(offer, options)).how);
    if (options?.onFatal) fatal.push(options.onFatal);
    if (came.length === 2) again.resolve();
    return new Admitted(offer);
  } });
  await run.openPage();
  await run.appOpened;
  expect([came, run.apps()]).toEqual([["sign-in"], 1]);
  fatal[0]!(new MuxProtocolError("account_list_required", ""));
  await again.promise;
  await run.settled(() => run.apps() === 2);
  expect([came, run.apps()]).toEqual([["sign-in", "list"], 2]);
  expect(removedPcs()[run.serverId]).toBeUndefined();
});

it("a PC of the list that follows none yet, opened the way from before, is opened with the list key by itself once it pins: the one retry is each sign-in's own", async () => {
  const came: string[] = [], fatal: ((error: Error) => void)[] = [];
  const again = Promise.withResolvers<void>();
  let pinned = false;
  const run = await accountPc({ listed: { holds: true }, open: async (offer, options) => {
    const { how } = await cameBy(offer, options);
    came.push(how);
    if (!pinned && how === "list") throw new AccountListUnsupportedError();
    if (pinned && how !== "list") throw new MuxProtocolError("account_list_required", "");
    if (options?.onFatal) fatal.push(options.onFatal);
    if (pinned) again.resolve();
    return new Admitted(offer);
  } });
  await run.openPage();
  await run.appOpened;
  expect([came, run.apps()]).toEqual([["list", "sign-in"], 1]);
  pinned = true;
  fatal[0]!(new MuxProtocolError("account_list_required", ""));
  await again.promise;
  await run.settled(() => run.apps() === 2);
  expect([came, run.apps(), run.navigations]).toEqual([["list", "sign-in", "list"], 2, []]);
});

it("a session opened with the list key ends when this device's own copy holds that PC no more: it is not opened again by itself, and the screen says what the list says", async () => {
  const came: string[] = [], closed: string[] = [];
  const listed = { holds: true };
  const run = await accountPc({ listed, open: async (offer, options) => {
    came.push((await cameBy(offer, options)).how);
    const opened = new Admitted(offer);
    const close = opened.close.bind(opened);
    opened.close = () => { closed.push("closed"); close(); };
    return opened;
  } });
  await run.openPage();
  await run.appOpened;
  expect([came, run.apps()]).toEqual([["list"], 1]);
  listed.holds = false;
  run.listMoved();
  await run.settled(() => run.current().state.kind === "failed");
  expect(run.current().state).toMatchObject({ kind: "failed", failure: "list-removed" });
  expect([came, closed]).toEqual([["list"], ["closed"]]);
  expect(removedPcs()[run.serverId]).toBeUndefined();
});

it("a session the shell owns tells the PC where the list stands whatever screen shows: a PC that must be updated first is told too", async () => {
  let opened: Pinned | undefined;
  const run = await accountPc({ listed: { holds: true, peer: { list: LIST, head: LIST_HEAD } }, open: async (offer) => { opened = new Pinned(offer, "0.1.0"); return opened; } });
  await run.openPage();
  await run.settled(() => run.current().state.kind === "outdated");
  expect(run.apps()).toBe(0);
  await polled(() => opened?.asked.includes("/api/account/list/page") === true);
  expect(opened!.asked.filter((path) => path.startsWith("/api/account/list/"))).toEqual(["/api/account/list/head", "/api/account/list/page"]);
});

it("a device that learns the PC it has open was put out ends its use of it at once, and hands that PC the removal before it closes the session", async () => {
  let opened: Pinned | undefined;
  const listed: ListedOpts = { holds: true, peer: { list: LIST, head: LIST_HEAD } };
  const run = await accountPc({ listed, open: async (offer) => { opened = new Pinned(offer); return opened; } });
  await run.openPage();
  await run.appOpened;
  await polled(() => opened?.asked.includes("/api/account/list/page") === true);
  const before = opened!.asked.length;
  listed.holds = false;
  listed.peer = { list: LIST, head: { seq: 5, hash: "5e".repeat(32) } };
  run.listMoved();
  await run.settled(() => run.current().state.kind === "failed");
  expect(run.current().state).toMatchObject({ kind: "failed", failure: "list-removed" });
  await polled(() => opened!.asked.includes("close"));
  expect(opened!.asked.slice(before)).toEqual(["/api/account/list/head", "/api/account/list/page", "close"]);
});

it("a device that learns the PC it has open was put out ends the exchange it had under way: a late answer of that PC is not taken", async () => {
  let opened: HeldHead | undefined, took = 0;
  const listed: ListedOpts = { holds: true, peer: { list: LIST, head: LIST_HEAD }, took: () => { took += 1; } };
  const run = await accountPc({ listed, open: async (offer) => { opened = new HeldHead(offer); return opened; } });
  await run.openPage();
  await run.appOpened;
  await polled(() => opened?.asked.includes("/api/account/list/page") === true);
  const gate = Promise.withResolvers<void>();
  opened!.held = gate;
  listed.peer = { list: LIST, head: { seq: 5, hash: "5e".repeat(32) } };
  run.listMoved();
  await polled(() => opened!.held === null);
  listed.holds = false;
  listed.peer = { list: LIST, head: { seq: 6, hash: "6f".repeat(32) } };
  run.listMoved();
  await run.settled(() => run.current().state.kind === "failed");
  await polled(() => opened!.asked.includes("close"));
  gate.resolve();
  await polled(() => opened!.answered);
  for (let turn = 0; turn < 20; turn += 1) await new Promise<void>((resolve) => { setImmediate(resolve); });
  expect(took).toBe(0);
});

it("a session opened with the list key is compared for the account it was opened for: while the page's list stands for another, the PC is told nothing", async () => {
  let opened: Pinned | undefined;
  const listed: ListedOpts = { holds: true, peer: { list: LIST, head: LIST_HEAD } };
  const run = await accountPc({ listed, open: async (offer) => { listed.account = "acct_2"; opened = new Pinned(offer); return opened; } });
  await run.openPage();
  await run.appOpened;
  expect(opened!.asked.filter((path) => path.startsWith("/api/account/list/"))).toEqual([]);
  delete listed.account;
  listed.peer = { list: LIST, head: { seq: 5, hash: "5e".repeat(32) } };
  run.listMoved();
  await polled(() => opened!.asked.includes("/api/account/list/head"));
});

it("a session opened with the list key ends when this device's own copy holds this device no more, and leads to the join: nothing says the PC removed it", async () => {
  const came: string[] = [];
  const listed: ListedOpts = { holds: true };
  const run = await accountPc({ listed, open: async (offer, options) => { came.push((await cameBy(offer, options)).how); return new Admitted(offer); } });
  await run.openPage();
  await run.appOpened;
  listed.out = true;
  run.listMoved();
  await run.navigated;
  expect([came, run.navigations.some((path) => path.includes("#offer="))]).toEqual([["list"], true]);
  expect(removedPcs()[run.serverId]).toBeUndefined();
});

it("a launch asks to join no PC that this device's list of the account does not hold: its row waits for a tap", () => {
  const row = (id: string, more: Partial<MyPc> = {}): MyPc => ({ server_id: id, name: id, state: "needs-approval", last_seen_at: new Date().toISOString(), added_at: null, listed: true, paired: false, linked: false, join: { server_public_key: "k", relay: RELAY }, ...more });
  expect(accountLaunchPcs([row("outside", { notInList: true }), row("held", { byList: true }), row("plain")]).map((pc) => pc.server_id).sort()).toEqual(["held", "plain"]);
});

it("a PC the list put out while this device was on its way to it is not opened the way from before", async () => {
  const came: string[] = [];
  const listed = { holds: true };
  const run = await accountPc({ listed, open: async (offer, options) => {
    came.push((await cameBy(offer, options)).how);
    listed.holds = false;
    throw new AccountListUnsupportedError();
  } });
  await run.openPage();
  await run.settled(() => run.navigations.length > 0 || run.current().state.kind === "failed");
  expect([came, run.apps()]).toEqual([["list"], 0]);
});

it("a list key that the PC refuses after it was let in leads to the join, and nothing says the PC removed the device", async () => {
  const came: string[] = [], fatal: ((error: Error) => void)[] = [];
  const run = await accountPc({ listed: { holds: true }, open: async (offer, options) => {
    came.push((await cameBy(offer, options)).how);
    if (options?.onFatal) fatal.push(options.onFatal);
    return new Admitted(offer);
  } });
  await run.openPage();
  await run.appOpened;
  expect(came).toEqual(["list"]);
  fatal[0]!(new MuxProtocolError("auth_failed", ""));
  await run.settled(() => run.navigations.length > 0);
  expect(run.navigations[0]).toStartWith(`/s/${run.serverId}/#offer=`);
  expect(removedPcs()[run.serverId]).toBeUndefined();
});

it("a join through a PC pinned to the list brings this device's card, waits for its person's press of The numbers match, takes the place it is handed, and opens the PC anew with the list key", async () => {
  const opens: { how: string; intent: unknown; list: unknown }[] = [], adopted: unknown[] = [];
  let matched = false;
  const listed: ListedOpts = { holds: false, in: false, waits: true, adopted: (offer) => { adopted.push(offer); listed.in = true; listed.holds = true; } };
  const run = await accountPc({ release: false, newUntil: inADay(), listed, admits: true, open: async (offer, options) => {
    const { how } = await cameBy(offer, options);
    opens.push({ how, intent: options?.intent, list: options?.listCard?.list });
    if (how !== "list") { await options?.compare?.("123456", "pc", true); matched = true; return new LetIn(offer); }
    return new Admitted(offer);
  } });
  await newPcSheet(run);
  run.current().onPair();
  await run.settled(() => run.current().state.kind === "compare");
  expect(run.current().state).toMatchObject({ kind: "compare", digits: "123456", confirmed: false, alone: true, approveOn: "pc" });
  await Promise.resolve();
  expect(matched).toBe(false);
  run.current().onMatch?.();
  expect(run.current().state).toMatchObject({ kind: "compare", digits: "123456", confirmed: true, alone: true, approveOn: "pc" });
  await run.settled(() => opens.length === 2);
  await run.appOpened;
  expect(opens).toEqual([{ how: "other", intent: "account", list: LIST }, { how: "list", intent: undefined, list: undefined }]);
  expect(adopted).toEqual([{ list: LIST, seq: 3, hash: JOIN_PLACE.hash }]);
  expect(matched).toBe(true);
  expect(run.apps()).toBe(1);
});

it("a join through a PC pinned to the list keeps its place for the account its card was made for, and opens the PC with no key of another account signed in meanwhile", async () => {
  const opens: string[] = [], adopted: unknown[] = [];
  const listed: ListedOpts = { holds: false, in: false, waits: true, adopted: (offer, account) => { adopted.push([offer, account]); } };
  const run: Awaited<ReturnType<typeof accountPc>> = await accountPc({ release: false, newUntil: inADay(), listed, admits: true, open: async (offer, options) => {
    const { how } = await cameBy(offer, options);
    opens.push(how);
    if (how !== "other") return new Admitted(offer);
    await options?.compare?.("123456", undefined, true);
    const session = (await run.accountStore.get("session"))!;
    await run.accountStore.set("session", { ...session, account: "acct_2", sign_in_id: "another-tab" });
    return new LetIn(offer);
  } });
  await newPcSheet(run);
  run.current().onPair();
  await run.settled(() => run.current().state.kind === "compare");
  run.current().onMatch?.();
  await run.settled(() => adopted.length === 1 && run.current().state.kind !== "compare");
  expect([adopted, opens, run.apps()]).toEqual([[[{ list: LIST, seq: 3, hash: JOIN_PLACE.hash }, "acct_1"]], ["other"], 0]);
});

it("a join through a PC pinned to the list closes its session as soon as it is handed its place, and goes to the front page where the sign-in ended while it took it", async () => {
  const closedAt: number[] = [];
  let joined: LetIn | undefined;
  const listed: ListedOpts = { holds: false, in: false, waits: true, adopted: () => { closedAt.push(joined?.closes ?? -1); throw new SignedOutError(); } };
  const unhandled: unknown[] = [];
  const note = (reason: unknown): void => { unhandled.push(reason); };
  process.on("unhandledRejection", note);
  try {
    const run = await accountPc({ release: false, newUntil: inADay(), listed, admits: true, open: async (offer, options) => {
      await options?.compare?.("123456", undefined, true);
      joined = new LetIn(offer);
      return joined;
    } });
    await newPcSheet(run);
    run.current().onPair();
    await run.settled(() => run.current().state.kind === "compare");
    run.current().onMatch?.();
    await run.settled(() => closedAt.length === 1 && run.current().state.kind !== "compare");
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect([closedAt, joined?.closes, unhandled]).toEqual([[1], 1, []]);
    expect(run.current().state.kind).not.toBe("failed");
    expect(run.apps()).toBe(0);
  } finally {
    process.off("unhandledRejection", note);
  }
});

it.each([
  ["whose own time in the list is over", false],
  ["whose clock was set back after its time ran out", true],
] as const)("a device %s is told that, when the PC ends its session: nobody removed it, and nothing is forgotten", async (_what, clockBack) => {
  const fatal: ((error: Error) => void)[] = [];
  const now = Math.floor(Date.now() / 1000);
  let until = now + 3600;
  const listed: ListedOpts = clockBack ? { holds: true, until: () => until, shown: () => now + 7200 } : { holds: true, until: () => until };
  const run = await accountPc({ listed, open: async (offer, options) => {
    if (options?.onFatal) fatal.push(options.onFatal);
    return new Admitted(offer);
  } });
  await run.openPage();
  await run.appOpened;
  if (!clockBack) until = Math.floor(Date.now() / 1000) - 1;
  fatal[0]!(new MuxProtocolError("auth_revoked", ""));
  await run.settled(() => run.current().state.kind === "failed");
  expect(run.current().state).toMatchObject({ kind: "failed", failure: "list-time-over" });
  expect(removedPcs()[run.serverId]).toBeUndefined();
  if (!clockBack) expect(run.navigations).toEqual([]);
});
