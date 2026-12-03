import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { exportPublicKey, generateKeyPair } from "../../../shared/relay-e2ee.ts";
import { ACCOUNT_LIST_FEATURE, MuxProtocolError } from "../../../shared/relay-mux.ts";
import { deriveServerId } from "../../../shared/relay-server-proof.ts";
import type { AccountList, AccountListView } from "../account/accountList.ts";
import { pageAnswers } from "../account/listMigrate.ts";
import { memoryAccountStore, newKey, type AccountSession, type AccountStore } from "../account/store.ts";
import { withProperties } from "../test-helpers.ts";
import { createAccountController } from "./accountController.ts";
import type { RelayDevice, ShellDeviceStore } from "./device.ts";
import { createShellTestPage } from "./shell.test.tsx";
import type { RelayTransport } from "./transport.ts";

const SERVICE = "https://account.ovis.sh";
const LIST = "5c".repeat(32);
const DAY = 86400;
const NAMING = { naming: { list: LIST, key: "member", signature: "s".repeat(86) }, vouches: [] };
const session = (account: string): AccountSession => ({ service: SERVICE, account, provider: "github", access_token: `access-${account}`, refresh_token: `refresh-${account}`, expires_at: Date.now() + 3_600_000, sign_in_id: `sign-in-${account}`, signed_in_at: Date.now() });
const settle = async (): Promise<void> => { for (let turn = 0; turn < 30; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve)); };
type PcAnswer = NonNullable<ReturnType<typeof pageAnswers.get>>;
const witnessOf = (account: string, pinned: string | null = null, admits: PcAnswer["admits"] = []): PcAnswer => ({ account, pinned, admits, removed: [] });
const dirRow = (pc: ReturnType<typeof pcKeys>) => ({ server_id: pc.serverId, label: "Desk", added_at: "2026-11-24T00:00:00.000Z", last_seen_at: null, public_key: pc.endpoint, relay: "wss://relay.test", new_until: null, admitted_at: null, admitted_before_you: false });
const followingStatus = (extra: Record<string, unknown> = {}) => ({ at: "following" as const, list: LIST, standing: "in" as const, head: 4, read_at: 1, trouble: null, ...extra });
const movingStatus = (why: "pcs_silent" | "too_new" | "no_witness" | "sending", wait: number | null, asks: string[] = []) => ({ at: "none" as const, why: "moving" as const, move: { why, wait, asks } });
const viewOf = (account: string, status: AccountListView["status"], extra: Partial<AccountListView> = {}): AccountListView => ({ account, reached: true, status, devices: [], pcs: [], ...extra });

async function withFakeTimers(fn: () => Promise<void>) {
  jest.useFakeTimers();
  try { await fn(); } finally { jest.useRealTimers(); }
}

function pcKeys() {
  const pair = generateKeyPair();
  return { offerKey: exportPublicKey(pair.publicKey), endpoint: Array.from(pair.publicKey, (b) => b.toString(16).padStart(2, "0")).join(""), serverId: deriveServerId(pair.publicKey) };
}

function sessionOf(given: { readonly pinned?: boolean; readonly key?: string; readonly answers?: Record<string, unknown> }) {
  const asked: { method: string; path: string; body: unknown }[] = [];
  let closed = false;
  const opened = {
    server: { version: "1", relayProtocol: 1, features: given.pinned === true ? [ACCOUNT_LIST_FEATURE] : [] },
    deviceKey: given.key,
    fetch: async (path: string, init?: RequestInit) => {
      asked.push({ method: init?.method ?? "GET", path, body: typeof init?.body === "string" ? JSON.parse(init.body) : null });
      const said = given.answers?.[`${init?.method ?? "GET"} ${path}`];
      const held = said instanceof Promise ? await said : said;
      return held === undefined ? Response.json({ error: { code: "not_found" } }, { status: 404 }) : held instanceof Response ? held : Response.json(held);
    },
    close: () => { closed = true; },
  };
  return { opened: opened as unknown as RelayTransport, asked, routes: () => asked.map((c) => `${c.method} ${c.path}`), closed: () => closed };
}

function listIn(view: () => AccountListView, naming: AccountList["naming"] = undefined) {
  const listeners: ((view: AccountListView) => void)[] = [];
  let synced = 0;
  const list = {
    sync: async () => { synced += 1; return view(); }, follows: async () => false, view, subscribe: (l: (v: AccountListView) => void) => { listeners.push(l); return () => {}; },
    holdsPc: () => false, pcOfKey: () => null, due: () => null, shadow: async () => null, dropNames: async () => {}, forget: async () => {}, pinnedElsewhere: async () => null, adopt: async () => view(),
    writer: () => null, placeAt: () => null, holdsEntry: () => false, gossip: () => null, pageAfter: () => null, compare: () => null, knowsPc: () => false, takeFromPeer: async () => null,
    kept: async () => null, keep: async () => { throw new Error("nothing is signed here"); }, unkeep: async () => {}, waiting: async () => null, cancel: async () => "gone" as const, shown: () => Math.floor(Date.now() / 1000),
    ...(naming === undefined ? {} : { naming }),
  } as AccountList;
  return { list, tell: () => { for (const l of listeners) l(view()); }, synced: () => synced };
}

describe("the shell's sessions and the move of an account onto its list", () => {
  let browser: ReturnType<typeof createShellTestPage>;
  let accountStore: AccountStore;
  const made: { dispose(): void }[] = [];
  beforeEach(() => { browser = createShellTestPage(); accountStore = memoryAccountStore(); });
  afterEach(() => { for (const each of made.splice(0)) each.dispose(); browser.dispose(); });

  const empty: ShellDeviceStore = { get: async () => undefined, list: async () => [], remove: async () => {}, removeRow: async () => false, update: async () => { throw new Error("no pairing here"); } };

  const controller = (list: AccountList, store: ShellDeviceStore, open?: (offer: unknown, options: Record<string, unknown>) => Promise<RelayTransport>, pcs: unknown[] | (() => Promise<unknown[]>) = [], inApp = false) => {
    const made_ = createAccountController({
      container: Object.create(null), entryUrl: "https://app.ovis.sh/", store, accountStore, accountService: SERVICE, accountList: list,
      ...(open === undefined ? {} : { open: open as never }),
      accountFetch: async (input) => new URL(new Request(input).url).pathname === "/v1/pcs" ? Response.json({ pcs: typeof pcs === "function" ? await pcs() : pcs }) : Response.json({ error: { code: "not_found" } }, { status: 404 }),
      renderApp: () => ({ render() {}, unmount() {} }),
    }, { active: () => !inApp, changed: async () => {}, outdated: () => new Set() });
    made.push(made_);
    return made_;
  };

  const signIn = async (account: string): Promise<string> => {
    const signedIn = session(account);
    await accountStore.set("session", signedIn);
    const key = await newKey();
    await accountStore.set("signin_key", { account, sign_in_id: signedIn.sign_in_id!, key, no: 2 });
    return key.public_spki;
  };

  const seedSeen = (account: string, pcs: ReturnType<typeof pcKeys>[]) => {
    const at = Math.floor(Date.now() / 1000) - 40 * DAY;
    globalThis.localStorage.setItem(`ovis:seen-pcs:${account}`, JSON.stringify({ v: 1, account, pcs: Object.fromEntries(pcs.map((p) => [p.endpoint, { since: at, last: at, how: "paired" }])) }));
  };

  const pairedPc = async (account: string) => {
    const pc = pcKeys();
    seedSeen(account, [pc]);
    const paired = { server_id: pc.serverId, device_id: "dev-1", private_key: (await newKey()).private_key, public_spki: "spki", label: "Phone", server_public_key: pc.offerKey, relay: "wss://relay.test" } as RelayDevice;
    const store: ShellDeviceStore = { ...empty, get: async (id) => (id === pc.serverId ? paired : undefined), list: async () => [paired] };
    return { pc, store };
  };

  const refreshAndTell = async (account: ReturnType<typeof controller>, tell: () => void) => {
    await account.refresh(true);
    await settle();
    tell();
    await settle();
  };

  it("a device that follows its moved list names it, with its vouch, to a PC that follows none", async () => {
    const signedIn = await signIn("acct-named");
    const pc = pcKeys();
    seedSeen("acct-named", [pc]);
    let named: unknown = null;
    const { list } = listIn(() => viewOf("acct-named", followingStatus()), async (given) => { named = given; return NAMING; });
    const account = controller(list, empty);
    const unpinned = sessionOf({ key: signedIn });
    await account.sessionOpened(unpinned.opened, pc.offerKey);
    expect([named, unpinned.routes()]).toEqual([{ account: "acct-named", session: signedIn, endpoint: pc.endpoint, signIn: signedIn }, ["POST /api/account/list/name"]]);
    const pinned = sessionOf({ key: signedIn, pinned: true });
    await account.sessionOpened(pinned.opened, pc.offerKey);
    expect(pinned.asked).toEqual([]);
  });

  it("a PC neither the account's directory nor this device's own record knows is named nothing and asked nothing (review U1)", async () => {
    const signedIn = await signIn("acct-stranger");
    const pc = pcKeys();
    let named = 0;
    for (const status of [followingStatus(), movingStatus("pcs_silent", 60)]) {
      const { list } = listIn(() => viewOf("acct-stranger", status), async () => { named += 1; return NAMING; });
      const one = sessionOf({ key: signedIn, answers: { "GET /api/account/list/witness": witnessOf("acct-other") } });
      await controller(list, empty).sessionOpened(one.opened, pc.offerKey);
      expect(one.asked).toEqual([]);
    }
    expect(named).toBe(0);
    const { list } = listIn(() => viewOf("acct-stranger", followingStatus()), async () => { named += 1; return NAMING; });
    const account = controller(list, empty, undefined, [dirRow(pc)]);
    await account.refresh(true);
    await settle();
    const listed = sessionOf({ key: signedIn });
    await account.sessionOpened(listed.opened, pc.offerKey);
    expect([named, listed.routes()]).toEqual([1, ["POST /api/account/list/name"]]);
  });

  it("a device in no moved list, and one with no list, says nothing to any PC", async () => {
    const signedIn = await signIn("acct-quiet");
    const pc = pcKeys();
    for (const status of [{ at: "off" as const }, { at: "none" as const, why: "not_new" as const }]) {
      const { list } = listIn(() => viewOf("acct-quiet", status), async () => null);
      const one = sessionOf({ key: signedIn });
      await controller(list, empty).sessionOpened(one.opened, pc.offerKey);
      expect(one.asked).toEqual([]);
    }
  });

  it("while it waits on its PCs, each PC its record knows is asked over a session of its own, and the list read again", async () => {
    await signIn("acct-asks");
    const { pc, store } = await pairedPc("acct-asks");
    const said = witnessOf("acct-asks");
    const asking = sessionOf({ answers: { "GET /api/account/list/witness": said } });
    const opened: unknown[] = [];
    const { list, tell, synced } = listIn(() => viewOf("acct-asks", movingStatus("pcs_silent", 60, [pc.endpoint])));
    const account = controller(list, store, async (offer) => { opened.push(offer); return asking.opened; });
    await refreshAndTell(account, tell);
    expect([opened.length, asking.routes(), asking.closed(), pageAnswers.get("acct-asks", pc.endpoint), synced() > 0])
      .toEqual([1, ["GET /api/account/list/witness"], true, said, true]);
    tell();
    await settle();
    expect(opened).toHaveLength(1);
  });

  it("asks a PC through the account with this sign-in's key where the directory names it, before any saved pairing", async () => {
    const signedIn = await signIn("acct-through");
    const { pc, store } = await pairedPc("acct-through");
    const asking = sessionOf({ answers: { "GET /api/account/list/witness": witnessOf("acct-through") } });
    const opened: { offer: { server_id: string; server_public_key: string }; options: Record<string, unknown> }[] = [];
    const { list, tell } = listIn(() => viewOf("acct-through", movingStatus("pcs_silent", 60, [pc.endpoint])));
    const account = controller(list, store, async (offer, options) => { opened.push({ offer: offer as never, options }); return asking.opened; }, [dirRow(pc)]);
    await refreshAndTell(account, tell);
    expect(opened).toHaveLength(1);
    expect(opened[0]!.offer).toMatchObject({ server_id: pc.serverId, server_public_key: pc.offerKey });
    expect(opened[0]!.options.accountOpensAll).toBe(true);
    expect(await (opened[0]!.options.store as ShellDeviceStore).get(pc.serverId)).toMatchObject({ public_spki: signedIn });
  });

  it("a carried device whose hand-over is not placed yet signs in to a PC of its list with its sign-in key, the key the list holds for it (R-E)", async () => {
    const signedIn = await signIn("acct-carried");
    const pc = pcKeys();
    let selfKey = signedIn;
    const { list } = listIn(() => viewOf("acct-carried", followingStatus(), {
      devices: [{ key: selfKey, self: true, power: "full", role: "drive", until: null, carried: true, name: null }],
      pcs: [{ endpoint: pc.endpoint, server_id: pc.serverId, how: "carried", allows: false, name: null, seq: 2, by: null, new_until: null, new_at: null } as never],
    }));
    const account = controller(list, empty);
    await account.refresh(true);
    await settle();
    expect([account.listKey?.public_spki, account.listHolds(pc.serverId), account.listSays(pc.serverId)]).toEqual([signedIn, true, "holds"]);
    selfKey = (await accountStore.key()).public_spki;
    expect(account.listKey?.public_spki).toBe(selfKey);
    selfKey = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE5lhuexKpDRsxAK4WTOjTQTjBurzk0iGngvCpNGetUiwtppuB-SgVWvMwkHCQe6FNPoAzLJZntcFyjzv0sk82Bg";
    expect(account.listKey).toBeNull();
  });

  it("an ask in the background that gets no answer keeps the answer a session heard meanwhile (astra-migapp 5)", async () => {
    await signIn("acct-kept");
    const { pc, store } = await pairedPc("acct-kept");
    const heard = witnessOf("acct-kept", "ab".repeat(32));
    const silent = sessionOf({});
    const { list, tell } = listIn(() => viewOf("acct-kept", movingStatus("pcs_silent", 60, [pc.endpoint])));
    const account = controller(list, store, async () => { pageAnswers.set("acct-kept", pc.endpoint, heard); return silent.opened; });
    await refreshAndTell(account, tell);
    expect([silent.asked.map((o) => o.path), pageAnswers.get("acct-kept", pc.endpoint)]).toEqual([["/api/account/list/witness"], heard]);
  });

  it("a PC whose answer is why the move waits is asked again: an answer kept from before says nothing of now (astra-migapp, others)", async () => {
    const signedIn = await signIn("acct-again");
    const { pc, store } = await pairedPc("acct-again");
    pageAnswers.set("acct-again", pc.endpoint, witnessOf("acct-again"));
    const fresh = witnessOf("acct-again", null, [{ key: signedIn, wall: 90_000, ran: 30_000, idle: null }]);
    const asking = sessionOf({ answers: { "GET /api/account/list/witness": fresh } });
    const { list, tell } = listIn(() => viewOf("acct-again", movingStatus("too_new", 600)));
    await refreshAndTell(controller(list, store, async () => asking.opened), tell);
    expect([asking.asked.map((o) => o.path), pageAnswers.get("acct-again", pc.endpoint)]).toEqual([["/api/account/list/witness"], fresh]);
  });

  it("an account that waits on no PC opens no session to any in the background, whatever its PCs (review R02)", async () => {
    await signIn("acct-still");
    const { store } = await pairedPc("acct-still");
    const opened: unknown[] = [];
    for (const status of [{ at: "off" as const }, { at: "none" as const, why: "not_new" as const }, followingStatus(), movingStatus("sending", null)]) {
      const { list, tell } = listIn(() => viewOf("acct-still", status));
      await refreshAndTell(controller(list, store, async (offer) => { opened.push(offer); return sessionOf({}).opened; }), tell);
    }
    expect(opened).toEqual([]);
  });

  it("a PC asked again for why the device waits is asked once in ten minutes at most (review R04)", async () => {
    await signIn("acct-paced");
    const { pc, store } = await pairedPc("acct-paced");
    const opened: unknown[] = [];
    const said = witnessOf("acct-paced");
    const { list, tell } = listIn(() => viewOf("acct-paced", movingStatus("too_new", 600)));
    await refreshAndTell(controller(list, store, async (offer) => { opened.push(offer); return sessionOf({ answers: { "GET /api/account/list/witness": said } }).opened; }), tell);
    tell();
    await settle();
    expect([opened.length, pageAnswers.get("acct-paced", pc.endpoint)]).toEqual([1, said]);
  });

  const inThePcsApp = async (account: string, status: () => AccountListView["status"], said: unknown) => {
    await signIn(account);
    const { pc, store } = await pairedPc(account);
    const { list, tell, synced } = listIn(() => viewOf(account, status()));
    const asked: string[] = [];
    const ctrl = controller(list, store, async () => {
      const one = sessionOf({ answers: { "GET /api/account/list/witness": said } });
      const fetch = one.opened.fetch.bind(one.opened);
      return Object.assign(one.opened, { fetch: (path: string, init?: RequestInit) => { asked.push(path); return fetch(path, init); } });
    }, [], true);
    await ctrl.refresh(true);
    await settle();
    const app = sessionOf({ answers: { "GET /api/account/list/witness": said } });
    await ctrl.sessionOpened(app.opened, pc.offerKey);
    expect(app.asked).toEqual([]);
    return { pc, tell, synced, asked };
  };

  it("F9: while a PC's app is open, the PCs are still asked in the background once the device waits on them", async () => {
    let status: AccountListView["status"] = { at: "none", why: "not_new" };
    const said = witnessOf("acct-in-app");
    const held = await inThePcsApp("acct-in-app", () => status, said);
    status = movingStatus("pcs_silent", 60, [held.pc.endpoint]);
    held.tell();
    await settle();
    expect([held.asked, pageAnswers.get("acct-in-app", held.pc.endpoint), held.synced() > 0]).toEqual([["/api/account/list/witness"], said, true]);
  });

  it("F9: a plan that comes out the same every round asks its PC again once the wait it told has run out, and no sooner than the re-ask gap", () => withFakeTimers(async () => {
    let status: AccountListView["status"] = { at: "none", why: "not_new" };
    const held = await inThePcsApp("acct-repeats", () => status, witnessOf("acct-repeats"));
    status = movingStatus("too_new", 900);
    held.tell();
    await settle();
    expect(held.asked).toHaveLength(1);
    const read = held.synced();
    jest.advanceTimersByTime(890_000);
    await settle();
    expect(held.asked).toHaveLength(1);
    jest.advanceTimersByTime(20_000);
    await settle();
    expect([held.asked.length, held.synced() > read]).toEqual([2, true]);
    status = movingStatus("no_witness", null);
    held.tell();
    await settle();
    expect(held.asked).toHaveLength(2);
    jest.advanceTimersByTime(590_000);
    await settle();
    expect(held.asked).toHaveLength(2);
    jest.advanceTimersByTime(20_000);
    await settle();
    expect(held.asked).toHaveLength(3);
  }));

  it("F9: the list's first round on a page comes before the directory: a PC the device also paired with is still asked through the account, not over the pairing it refuses", async () => {
    await signIn("acct-first-round");
    const { pc, store } = await pairedPc("acct-first-round");
    const { list, tell } = listIn(() => viewOf("acct-first-round", movingStatus("no_witness", null, [pc.endpoint])));
    const round = list.sync;
    Object.assign(list, { sync: async () => { tell(); return round(); } });
    const said = witnessOf("acct-first-round");
    const opened: { accountOpensAll: boolean }[] = [];
    const account = controller(list, store, async (_offer, options) => {
      opened.push({ accountOpensAll: options.accountOpensAll === true });
      return sessionOf(options.accountOpensAll === true ? { answers: { "GET /api/account/list/witness": said } } : {}).opened;
    }, [dirRow(pc)], true);
    await account.refresh(true);
    await settle();
    expect([opened, pageAnswers.get("acct-first-round", pc.endpoint)]).toEqual([[{ accountOpensAll: true }], said]);
  });

  it("#4723 review T8: a controller disposed while its read of the directory is under way asks no PC when that read ends", async () => {
    await signIn("acct-disposed-read");
    const { store } = await pairedPc("acct-disposed-read");
    const { list } = listIn(() => viewOf("acct-disposed-read", movingStatus("pcs_silent", 60)));
    const directory = Promise.withResolvers<unknown[]>();
    const opened: unknown[] = [];
    const account = controller(list, store, async (offer) => { opened.push(offer); return sessionOf({}).opened; }, () => directory.promise);
    const read = account.refresh(true);
    await settle();
    account.dispose();
    directory.resolve([]);
    await read;
    await settle();
    expect(opened).toEqual([]);
  });

  it("#4723 review T9: on the front page a refresh every minute asks the PC again only once the wait the plan told has run out", () => withFakeTimers(async () => {
    await signIn("acct-front-told");
    const { store } = await pairedPc("acct-front-told");
    const { list, tell } = listIn(() => viewOf("acct-front-told", movingStatus("too_new", 900)));
    const opened: unknown[] = [];
    await refreshAndTell(controller(list, store, async (offer) => { opened.push(offer); return sessionOf({ answers: { "GET /api/account/list/witness": witnessOf("acct-front-told") } }).opened; }), tell);
    expect(opened).toHaveLength(1);
    for (let m = 1; m <= 14; m++) { jest.advanceTimersByTime(60_000); await settle(); }
    expect(opened).toHaveLength(1);
    for (let m = 15; m <= 17; m++) { jest.advanceTimersByTime(60_000); await settle(); }
    expect(opened).toHaveLength(2);
  }));

  const waitingAsked = async (name: string) => {
    await signIn(name);
    const { store } = await pairedPc(name);
    const { list, tell } = listIn(() => viewOf(name, movingStatus("no_witness", null)));
    const opened: unknown[] = [];
    const ctrl = controller(list, store, async (offer) => { opened.push(offer); return sessionOf({ answers: { "GET /api/account/list/witness": witnessOf(name) } }).opened; });
    await refreshAndTell(ctrl, tell);
    expect(opened).toHaveLength(1);
    return { ctrl, opened };
  };

  it("#4713 M3: a disposed controller asks no PC again on its clock", () => withFakeTimers(async () => {
    const { ctrl, opened } = await waitingAsked("acct-disposed");
    ctrl.dispose();
    jest.advanceTimersByTime(3_600_000);
    await settle();
    expect(opened).toHaveLength(1);
  }));

  it("#4713 M2: once the device signs out, its clock asks none of the old account's PCs, even while its list still shows the move", () => withFakeTimers(async () => {
    const { ctrl, opened } = await waitingAsked("acct-signed-out");
    ctrl.signOut();
    jest.advanceTimersByTime(3_600_000);
    await settle();
    expect(opened).toHaveLength(1);
  }));

  it("#4713 M3: on a hidden page the clock asks nothing, and asks once the page is shown again", () => withFakeTimers(async () => {
    let state: DocumentVisibilityState = "visible";
    await withProperties(document, { get visibilityState() { return state; } }, async () => {
      const { opened } = await waitingAsked("acct-hidden");
      state = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      jest.advanceTimersByTime(30 * 60_000);
      await settle();
      expect(opened).toHaveLength(1);
      state = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      await settle();
      expect(opened).toHaveLength(2);
    });
  }));

  const movedSetup = async (
    account: string,
    open: (ctx: { signedIn: string; pc: ReturnType<typeof pcKeys> }, offer: unknown, options: Record<string, unknown>) => Promise<RelayTransport>,
    naming: AccountList["naming"] = async () => NAMING,
    pcs?: (pc: ReturnType<typeof pcKeys>) => unknown[],
  ) => {
    const signedIn = await signIn(account);
    const { pc, store } = await pairedPc(account);
    const { list, tell } = listIn(() => viewOf(account, followingStatus()), naming);
    const ctrl = controller(list, store, (offer, options) => open({ signedIn, pc }, offer, options), pcs ? pcs(pc) : [dirRow(pc)], true);
    await refreshAndTell(ctrl, tell);
    return { ctrl, pc, signedIn };
  };

  const movedWithPairing = async (account: string, answers: { pinned: string | null }[], nameAnswer: unknown = { pinned: false, why: "session_new", wait: 60 }) => {
    const named: unknown[] = [];
    const opened: { accountOpensAll: boolean; asked: () => string[] }[] = [];
    const { pc, signedIn } = await movedSetup(account, async ({ signedIn: key }, _offer, options) => {
      const said = answers[Math.min(opened.length, answers.length - 1)]!;
      const one = sessionOf({ key, answers: { "GET /api/account/list/witness": witnessOf(account, said.pinned), "POST /api/account/list/name": nameAnswer } });
      opened.push({ accountOpensAll: options.accountOpensAll === true, asked: one.routes });
      return one.opened;
    }, async (given) => { named.push(given); return NAMING; });
    return { pc, signedIn, named, opened };
  };

  it("F10: after its move, a device names its list over a session through the account to a PC it is paired with, never over the pairing", async () => {
    const { pc, signedIn, named, opened } = await movedWithPairing("acct-name-way", [{ pinned: null }]);
    expect([opened.map((o) => o.accountOpensAll), opened[0]!.asked(), named])
      .toEqual([[true], ["GET /api/account/list/witness", "POST /api/account/list/name"], [{ account: "acct-name-way", session: signedIn, endpoint: pc.endpoint, signIn: signedIn }]]);
  });

  it("F10: a PC that says it follows the list is named nothing more, and asked again only on the gap", () => withFakeTimers(async () => {
    const { opened } = await movedWithPairing("acct-name-done", [{ pinned: null }, { pinned: LIST }]);
    expect(opened).toHaveLength(1);
    jest.advanceTimersByTime(11 * 60_000);
    await settle();
    expect([opened.length, opened[1]!.asked()]).toEqual([2, ["GET /api/account/list/witness"]]);
    jest.advanceTimersByTime(60 * 60_000);
    await settle();
    expect(opened).toHaveLength(2);
  }));

  const leftUp = async (opened: { asked: () => string[] }[], hours: number) => {
    for (let step = 0; step < hours * 6; step++) { jest.advanceTimersByTime(10 * 60_000 + 1_000); await settle(); }
    return { sessions: opened.length, named: opened.filter((o) => o.asked().includes("POST /api/account/list/name")).length };
  };

  it("#4723 naming review L1: a PC that refuses the naming for a cause no wait changes is named once in this run of the page", () => withFakeTimers(async () => {
    for (const why of ["first_signer_unknown", "first_signer_removed", "named_here", "lists_full", "removed"]) {
      const { opened } = await movedWithPairing(`acct-l1-${why}`, [{ pinned: null }], { pinned: false, why, wait: null });
      expect(await leftUp(opened, 3)).toEqual({ sessions: 1, named: 1 });
    }
  }));

  it("#4723 naming review L1: a refusal with a wait is named again only once that wait is over, and on the gap after it", () => withFakeTimers(async () => {
    const { opened } = await movedWithPairing("acct-l1-wait", [{ pinned: null }], { pinned: false, why: "session_new", wait: 3_600 });
    expect([opened.length, await leftUp(opened, 0.5), await leftUp(opened, 0.7)]).toEqual([1, { sessions: 1, named: 1 }, { sessions: 2, named: 2 }]);
  }));

  it("#4723 naming review L1: a PC that follows another list, or answers no witness, is named nothing and not asked again in this run", () => withFakeTimers(async () => {
    const other = await movedWithPairing("acct-l1-other", [{ pinned: "6d".repeat(32) }]);
    expect(await leftUp(other.opened, 2)).toEqual({ sessions: 1, named: 0 });
  }));

  const witnessFirst = async (account: string, first: () => Response | "lost") => {
    const opened: { asked: () => string[] }[] = [];
    await movedSetup(account, async ({ signedIn: key }) => {
      const said = opened.length === 0 ? first() : witnessOf(account);
      const one = sessionOf({ key, answers: { ...(said === "lost" ? {} : { "GET /api/account/list/witness": said }), "POST /api/account/list/name": { pinned: true, list: LIST } } });
      opened.push({ asked: one.routes });
      if (said !== "lost") return one.opened;
      const fetch = one.opened.fetch.bind(one.opened);
      return Object.assign(one.opened, { fetch: async (path: string, init?: RequestInit) => { await fetch(path, init); throw new TypeError("the carrier dropped"); } });
    });
    return opened;
  };

  it("#4723 naming review (closure): a witness that asks to be asked later, is over its budget or is lost on the way is asked again on the gap", () => withFakeTimers(async () => {
    for (const [name, first] of [
      ["503", () => Response.json({ error: { code: "witness_unavailable" } }, { status: 503 })],
      ["429", () => Response.json({ error: { code: "rate_limited" } }, { status: 429 })],
      ["lost", () => "lost" as const],
    ] as const) {
      const opened = await witnessFirst(`acct-l1-again-${name}`, first);
      expect(opened.map((o) => o.asked())).toEqual([["GET /api/account/list/witness"]]);
      expect((await leftUp(opened, 0.25)).named).toBe(1);
    }
  }));

  it("#4723 naming review (closure): a PC with no witness route, or one that says the session is no account's, is named nothing more in this run", () => withFakeTimers(async () => {
    for (const [name, first] of [
      ["404", () => Response.json({ error: { code: "not_found" } }, { status: 404 })],
      ["403", () => Response.json({ error: { code: "account_required" } }, { status: 403 })],
    ] as const) {
      expect(await leftUp(await witnessFirst(`acct-l1-final-${name}`, first), 2)).toEqual({ sessions: 1, named: 0 });
    }
  }));

  const namingHeld = async (account: string, hold: "naming" | "witness") => {
    const [naming, witness] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const sessions: ReturnType<typeof sessionOf>[] = [];
    const { ctrl } = await movedSetup(account, async ({ signedIn: key }) => {
      const one = sessionOf({ key, answers: {
        "GET /api/account/list/witness": hold === "witness" ? witness.promise.then(() => Response.json(witnessOf(account))) : witnessOf(account),
        "POST /api/account/list/name": { pinned: true, list: LIST },
      } });
      sessions.push(one);
      return one.opened;
    }, async () => { if (hold === "naming") await naming.promise; return NAMING; });
    return { ctrl, sessions, release: () => { naming.resolve(); witness.resolve(); } };
  };

  it("#4735 review U12: a controller disposed while the naming is signed opens no session and names nothing", async () => {
    const { ctrl, sessions, release } = await namingHeld("acct-u12-naming", "naming");
    ctrl.dispose();
    release();
    await settle();
    expect(sessions).toEqual([]);
  });

  it("#4735 review U12: a controller disposed while its session asks the witness closes that session and names nothing", async () => {
    const { ctrl, sessions, release } = await namingHeld("acct-u12-witness", "witness");
    expect(sessions).toHaveLength(1);
    ctrl.dispose();
    expect(sessions[0]!.closed()).toBe(true);
    release();
    await settle();
    expect(sessions[0]!.routes()).toEqual(["GET /api/account/list/witness"]);
  });

  it("F10: a PC the directory gives no way through the account is named nothing over its pairing", async () => {
    const signedIn = await signIn("acct-name-paired-only");
    const { store } = await pairedPc("acct-name-paired-only");
    const { list, tell } = listIn(() => viewOf("acct-name-paired-only", followingStatus()), async () => NAMING);
    const opened: unknown[] = [];
    await refreshAndTell(controller(list, store, async (offer) => { opened.push(offer); return sessionOf({ key: signedIn }).opened; }, [], true), tell);
    expect(opened).toEqual([]);
  });

  it("a carried device that follows its list without a doubt asks only the PCs that have not agreed yet", async () => {
    await signIn("acct-check");
    const [one, two] = [pcKeys(), pcKeys()];
    seedSeen("acct-check", [one, two]);
    const pairings = [one, two].map((pc) => ({ server_id: pc.serverId, device_id: "dev-1", private_key: null, public_spki: "spki", label: "Phone", server_public_key: pc.offerKey, relay: "wss://relay.test" }) as unknown as RelayDevice);
    const store: ShellDeviceStore = { ...empty, get: async (id) => pairings.find((r) => r.server_id === id), list: async () => pairings };
    pageAnswers.set("acct-check", one.endpoint, witnessOf("acct-check", LIST));
    pageAnswers.set("acct-check", two.endpoint, witnessOf("acct-check"));
    const opened: { server_public_key: string }[] = [];
    const { list, tell } = listIn(() => viewOf("acct-check", followingStatus({ asks: [two.endpoint] })));
    await refreshAndTell(controller(list, store, async (offer) => { opened.push(offer as never); return sessionOf({}).opened; }), tell);
    expect(opened.map((o) => o.server_public_key)).toEqual([two.offerKey]);
  });

  it("a PC that lets the account's devices in by the list alone is asked again in the background with the list key (#4652)", async () => {
    await signIn("acct-listed");
    const pc = pcKeys();
    seedSeen("acct-listed", [pc]);
    const member = (await accountStore.key()).public_spki;
    const { list, tell } = listIn(() => viewOf("acct-listed", followingStatus({ asks: [pc.endpoint] }), {
      devices: [{ key: member, self: true, power: "full", role: "drive", until: null, carried: true, name: null }],
    }));
    const said = witnessOf("acct-listed", LIST);
    const opened: { listKey: boolean; key: string | undefined }[] = [];
    const account = controller(list, empty, async (offer, options) => {
      const store = options.store as ShellDeviceStore;
      opened.push({ listKey: options.accountListKey === true, key: (await store.get((offer as { server_id: string }).server_id))?.public_spki });
      if (options.accountListKey !== true) throw new MuxProtocolError("account_list_required", "the PC lets the account's devices in by its list");
      return sessionOf({ answers: { "GET /api/account/list/witness": said } }).opened;
    }, [dirRow(pc)]);
    await refreshAndTell(account, tell);
    expect([opened.map((o) => o.listKey), opened[1]!.key, pageAnswers.get("acct-listed", pc.endpoint)]).toEqual([[false, true], member, said]);
  });
});
