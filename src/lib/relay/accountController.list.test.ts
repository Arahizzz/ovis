import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from "bun:test";
import { act, createElement } from "react";
import { IDLE_MS, KEEPALIVE_PING, KEEPALIVE_PONG } from "../../../relay/core.ts";
import { bounded } from "../../../server/relay/test-helpers.ts";
import { entryFromText, readBody } from "../../../shared/account-list-entry.ts";
import { signListEntry } from "../../../shared/account-list.ts";
import { AccountListUnsupportedError, LIST_JOIN_PLACING_MS, ListMismatchError } from "../../../shared/relay-channel.ts";
import { exportPublicKey, generateKeyPair, openDaemonSecureChannel, type SecureChannel, type Transport } from "../../../shared/relay-e2ee.ts";
import { ACCOUNT_FEATURE, ACCOUNT_LIST_ALLOW, decodeFrame, encodeFrame, FrameType, LIMITS_V1, MuxProtocolError, RELAY_PROTOCOL, type MuxFrame } from "../../../shared/relay-mux.ts";
import { PAIR_APPROVAL_MS } from "../../../shared/relay-pair-sas.ts";
import { deriveServerId } from "../../../shared/relay-server-proof.ts";
import { usePcRemoval } from "../../components/usePcRemoval.tsx";
import { accountList, type AccountList, type AccountListView, type ListClaimState } from "../account/accountList.ts";
import { addListPc, listWorld, type WorldDevice } from "../account/accountList.test-helpers.ts";
import { allowDevice } from "../account/listAllow.ts";
import { deviceCard, deviceListKeys } from "../account/listKeys.ts";
import { removeListPc } from "../account/listRemove.ts";
import { memoryListLock, type ListStore } from "../account/listStore.ts";
import { setPageAccountList } from "../account/pageList.ts";
import type { DirectoryPc } from "../account/service.ts";
import { indexedAccountStore, memoryAccountStore, newKey, type AccountSession, type AccountStore } from "../account/store.ts";
import { signedInAccount } from "../account/useAccountPcs.ts";
import { withPage, type Page } from "../page.fixture.ts";
import { SettingsProvider } from "../settings.ts";
import { withGlobals } from "../test-helpers.ts";
import { createAccountController } from "./accountController.ts";
import { openRelayChannel, type RelaySocket } from "./channel.ts";
import type { RelayDevice, RelayDeviceStore, ShellDeviceStore } from "./device.ts";
import { accountOpenablePcs } from "./pcPick.ts";
import { notePcTap } from "./pcTap.ts";
import { mountRelayShell, type RelayShellMount } from "./shell.tsx";
import { createShellTestPage } from "./shell.test.tsx";
import { removedPcs } from "./shellState.ts";
import { RelayTransport } from "./transport.ts";

/** Yields `turns` turns of the event loop (single turn-wait helper for this file). */
const settle = async (turns = 20): Promise<void> => {
  for (let turn = 0; turn < turns; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
};

const SERVICE = "https://account.ovis.sh";
const OFF: AccountListView = { account: null, status: { at: "off" }, reached: true, devices: [], pcs: [] };
const row = (id: string): DirectoryPc => ({ server_id: id, label: "Desk", added_at: "2026-11-24T00:00:00.000Z", last_seen_at: null, public_key: null, relay: null, new_until: null, admitted_at: null, admitted_before_you: false });
const session = (account: string): AccountSession => ({ service: SERVICE, account, provider: "github", access_token: `access-${account}`, refresh_token: `refresh-${account}`, expires_at: Date.now() + 3_600_000, sign_in_id: `sign-in-${account}`, signed_in_at: Date.now() });
/** The waits of the code under test, run one at a time by the test: no clock passes. */
function useFakeWaits() {
  const real = globalThis.setTimeout;
  const pending: (() => void)[] = [];
  globalThis.setTimeout = ((run: () => void, ms?: number) => {
    if (ms === undefined || ms < 1000) return real(run, ms);
    pending.push(run);
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  return { next: async (): Promise<void> => { pending.shift()?.(); }, restore: (): void => { globalThis.setTimeout = real; } };
}

const empty: ShellDeviceStore = {
  get: async () => undefined, list: async () => [],
  remove: async () => {}, removeRow: async () => false,
  update: async () => { throw new Error("No pairing is made here"); },
};

/** what a device that follows the list of `account` and is in it shows */
const inList = (account: string): AccountListView => ({ account, reached: true, status: { at: "following", list: "5c".repeat(32), standing: "in", head: 0, read_at: 1, trouble: null }, devices: [], pcs: [] });

/** a list that only records what the shell asks of it */
function recordingList(): { list: AccountList; calls: string[]; heard: (() => void)[] } {
  const calls: string[] = [];
  const heard: (() => void)[] = [];
  const list: AccountList = {
    sync: async () => { calls.push("sync"); return OFF; },
    follows: async () => false,
    shown: () => Math.floor(Date.now() / 1000),
    view: () => OFF,
    subscribe: (listener) => { heard.push(() => listener(OFF)); return () => {}; },
    holdsPc: () => false,
    pcOfKey: () => null,
    due: () => null,
    shadow: async (account, directory, opens) => { calls.push(`shadow ${account} ${directory.map((pc) => pc.server_id).join(",")} opens:${[...opens ?? []].join(",")}`); return null; },
    dropNames: async (account) => { calls.push(`dropNames ${account}`); },
    forget: async (account) => { calls.push(`forget ${account}`); },
    pinnedElsewhere: async () => null,
    adopt: async (offer) => { calls.push(`adopt ${offer.list} ${offer.seq}`); return OFF; },
    writer: () => null,
    placeAt: () => null,
    holdsEntry: () => false,
    gossip: () => null,
    pageAfter: () => null,
    compare: () => null,
    takeFromPeer: async () => null,
    knowsPc: () => false,
    kept: async () => null, keep: async () => { throw new Error("nothing is signed in this test"); }, unkeep: async () => {}, waiting: async () => null, cancel: async () => "gone" as const,
  };
  return { list, calls, heard };
}

describe("the hosted shell and the account's signed list", () => {
  let browser: ReturnType<typeof createShellTestPage>;
  let accountStore: AccountStore;
  let directory: DirectoryPc[];
  let asked: string[];
  beforeEach(() => {
    browser = createShellTestPage();
    accountStore = memoryAccountStore();
    directory = [row("a1".repeat(16))];
    asked = [];
  });
  const made: { dispose(): void }[] = [];
  afterEach(() => { for (const each of made.splice(0)) each.dispose(); browser.dispose(); });

  const controller = (accountList?: AccountList | null, store: ShellDeviceStore = empty, changed: () => void = () => {}, open?: () => Promise<RelayTransport>) => kept(createAccountController({
    container: Object.create(null), entryUrl: "https://app.ovis.sh/", store, accountStore, accountService: SERVICE, ...(open === undefined ? {} : { open }),
    accountFetch: async (input) => {
      const { pathname } = new URL(new Request(input).url);
      asked.push(pathname);
      if (pathname === "/v1/admissions") return Response.json({}, { status: 201 });
      return pathname === "/v1/pcs" ? Response.json({ pcs: directory }) : Response.json({ error: { code: "not_found", message: "No such route" } }, { status: 404 });
    },
    renderApp: () => ({ render() {}, unmount() {} }),
    ...(accountList === undefined ? {} : { accountList }),
  }, { active: () => true, changed: async () => { changed(); }, outdated: () => new Set() }));
  /** every controller a test makes ends what it armed (its timer, its listeners) when the test does */
  const kept = <T extends { dispose(): void }>(account: T): T => { made.push(account); return account; };
  const signIn = async (account: string, no: number | null = 1): Promise<void> => {
    const signedIn = session(account);
    await accountStore.set("session", signedIn);
    await accountStore.set("signin_key", { account, sign_in_id: signedIn.sign_in_id!, key: await newKey(), no });
  };

  it("reads the list once per sign-in, after the directory, and holds each directory read against it", async () => {
    await signIn("acct-one");
    const { list, calls, heard } = recordingList();
    let viewed = "acct-one";
    list.view = () => inList(viewed);
    const account = controller(list);
    await account.refresh(true);
    await settle();
    expect(calls).toEqual(["sync", `shadow acct-one ${"a1".repeat(16)} opens:`]);
    // a later read of the directory compares again, and reads the list no second time: that is the list's own clock
    directory = [row("a1".repeat(16)), row("b2".repeat(16))];
    await account.refresh(false, true);
    await settle();
    expect(calls.slice(2)).toEqual([`shadow acct-one ${"a1".repeat(16)},${"b2".repeat(16)} opens:`]);
    // the list moved: compared again with the directory last read
    for (const tell of heard) tell();
    await settle();
    expect(calls.slice(3)).toEqual([`shadow acct-one ${"a1".repeat(16)},${"b2".repeat(16)} opens:`]);
    // another sign-in: its list is read at once
    viewed = "acct-two";
    await signIn("acct-two");
    await account.refresh(false, true);
    await settle();
    expect(calls.slice(4)).toEqual(["sync", `shadow acct-two ${"a1".repeat(16)},${"b2".repeat(16)} opens:`]);
  });

  for (const [status, says] of [[{ at: "newer_save" }, "newer"], [{ at: "damaged", why: "form" }, "damaged"]] as const) {
    it(`says that this device cannot read its list from the very first draw, and marks every row then (${says}) (M64)`, async () => {
      await signIn("acct-one");
      directory = [row("a1".repeat(16))];
      const { list } = recordingList();
      const unreadable = { account: "acct-one", reached: true, status, devices: [], pcs: [] } as unknown as AccountListView;
      let read = false;
      list.view = () => read ? unreadable : OFF;
      list.sync = async () => { read = true; return unreadable; };
      list.follows = async () => true;
      const lines: (string | undefined)[] = [];
      const marked: boolean[] = [];
      const account = controller(list, empty, () => {
        const { state } = account;
        if (state?.kind !== "signed-in" || state.pcs === null) return;
        lines.push(state.list);
        marked.push(state.pcs.every((pc) => pc.notInList === true));
      });
      await account.refresh(true);
      await settle();
      expect([lines[0], marked[0], lines.length > 0]).toEqual([says, true, true]);
    });
  }

  it("says that this device has not read its list yet where it holds a copy and no read ended, marks every row, and reads again at the next refresh", async () => {
    await signIn("acct-one");
    directory = [row("a1".repeat(16))];
    const { list, calls } = recordingList();
    // the page's rounds fail: no view of the account is ever there, and the device holds a copy
    let fails = true;
    list.view = () => fails ? OFF : inList("acct-one");
    list.sync = async () => { calls.push("sync"); if (fails) throw new DOMException("The quota has been exceeded.", "QuotaExceededError"); return inList("acct-one"); };
    list.follows = async () => true;
    const account = controller(list);
    await account.refresh(true);
    await settle();
    const first = account.state as { kind: string; list?: string; pcs: { notInList?: true }[] };
    expect([first.kind, first.list, first.pcs.every((pc) => pc.notInList === true), account.knowsList]).toEqual(["signed-in", "unread", true, true]);
    // the read is tried again with the next refresh, and once one ends the rows are the list's
    const reads = calls.filter((call) => call === "sync").length;
    fails = false;
    await account.refresh(false, true);
    await settle();
    expect(calls.filter((call) => call === "sync").length).toBeGreaterThan(reads);
    expect((account.state as { list?: string }).list).toBeUndefined();
  });

  it("gives the list key only while the sign-in it belongs to is the one in view: none from the moment a sign-out begins", async () => {
    await signIn("acct-one");
    const { list } = recordingList();
    const mine = (await accountStore.key()).public_spki;
    const held: AccountListView = { ...inList("acct-one"), devices: [{ key: mine, self: true, power: "full", role: "drive", until: null, carried: false, name: null }] };
    list.view = () => held;
    list.sync = async () => held;
    list.follows = async () => true;
    const account = controller(list);
    await account.refresh(true);
    await settle();
    expect(account.listKey?.public_spki).toBe(mine);
    // the person signs out: the list's own view goes only once the account service answered, the key at once
    account.signOut();
    expect([account.listKey, list.view().account]).toEqual([null, "acct-one"]);
  });

  it("draws nothing again when the list moves on an account that has none: only a list that is drawn from, or was, redraws the rows", async () => {
    await signIn("acct-one");
    directory = [row("a1".repeat(16))];
    const { list, heard } = recordingList();
    // the account service keeps no list for this account, and says so at the end of the page's first round
    const off: AccountListView = { account: "acct-one", reached: true, status: { at: "off" }, devices: [], pcs: [] };
    list.view = () => off;
    let draws = 0;
    const account = controller(list, empty, () => { draws += 1; });
    await account.refresh(true);
    await settle();
    const before = draws;
    for (const tell of heard) tell();
    await settle();
    expect(draws).toBe(before);
    // the device comes into a list: now its rows are the list's, and they are drawn
    list.view = () => inList("acct-one");
    for (const tell of heard) tell();
    await settle();
    expect(draws).toBeGreaterThan(before);
    // and when that list is gone again, once more, to take its rows back
    const after = draws;
    list.view = () => off;
    for (const tell of heard) tell();
    await settle();
    expect(draws).toBeGreaterThan(after);
    const last = draws;
    for (const tell of heard) tell();
    await settle();
    expect(draws).toBe(last);
  });

  it("stops following the list once it is disposed: no later round reads it", async () => {
    await signIn("acct-one");
    const { list, calls } = recordingList();
    let viewed = "acct-one";
    list.view = () => inList(viewed);
    const account = controller(list);
    await account.refresh(true);
    await settle();
    const reads = (): number => calls.filter((call) => call === "sync").length;
    expect(reads()).toBe(1);
    account.dispose();
    // what would begin a round: another sign-in, read by a refresh
    viewed = "acct-two";
    await signIn("acct-two");
    await account.refresh(false, true);
    await settle();
    expect(reads()).toBe(1);
  });

  it("compares nothing for a sign-in that ended while it read this device's pairings", async () => {
    await signIn("acct-one");
    const { list, calls, heard } = recordingList();
    // the read of the pairings that a comparison waits for, held by the test
    const reads: (() => void)[] = [];
    let holding = false;
    list.view = () => inList("acct-one");
    const account = controller(list, { ...empty, list: () => holding ? new Promise((resolve) => { reads.push(() => resolve([])); }) : Promise.resolve([]) });
    await account.refresh(true);
    await settle();
    const unhandled: unknown[] = [];
    const note = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", note);
    try {
      holding = true;
      for (const tell of heard) tell();
      await settle();
      expect(reads.length).toBe(1);
      holding = false;
      account.signOut();
      await settle();
      calls.length = 0;
      for (const release of reads) release();
      await settle();
    } finally { process.off("unhandledRejection", note); }
    expect([unhandled, calls.filter((call) => call.startsWith("shadow"))]).toEqual([[], []]);
  });

  it("compares nothing where the device is in no list of the account", async () => {
    await signIn("acct-one");
    const { list, calls, heard } = recordingList();
    const account = controller(list);
    await account.refresh(true);
    await settle();
    for (const tell of heard) tell();
    await settle();
    expect(calls.filter((call) => call.startsWith("shadow"))).toEqual([]);
  });

  it("reads the list again after a sign-out, so that nothing of the ended sign-in stays in view, and forgets what opens its names", async () => {
    await signIn("acct-one");
    const { list, calls } = recordingList();
    const account = controller(list);
    await account.refresh(true);
    await settle();
    calls.length = 0;
    account.signOut();
    await settle();
    // once, when the sign-in is gone from the store: not while it is still there. What opens the list's names goes
    // as the PCs' names do, and the copy stays: the device is still a member
    expect([...calls].sort()).toEqual(["dropNames acct-one", "sync"]);
    expect(await accountStore.get("session")).toBeUndefined();
  });

  it("changes nothing it draws or sends by the list: the same rows and the same requests with one and with none", async () => {
    await signIn("acct-one");
    const withList = controller(recordingList().list);
    await withList.refresh(true);
    await settle();
    const [drawn, sent] = [withList.state, [...asked]];
    asked = [];
    const without = controller(null);
    await without.refresh(true);
    await settle();
    expect(drawn).toMatchObject({ kind: "signed-in", error: null, pcs: [{ server_id: "a1".repeat(16) }] });
    expect(without.state).toEqual(drawn!);
    expect(without.directory).toEqual(withList.directory);
    expect(asked).toEqual(sent);
  });

  it("draws the PCs its list holds for a device that is in it, from the first draw on, and again when the list moves", async () => {
    await signIn("acct-one");
    const keys = [generateKeyPair().publicKey, generateKeyPair().publicKey, generateKeyPair().publicKey];
    const [held, rogue, unreached] = keys.map((key) => ({ endpoint: Array.from(key, (byte) => byte.toString(16).padStart(2, "0")).join(""), server_id: deriveServerId(key) }));
    const routed = (pc: { endpoint: string; server_id: string }): DirectoryPc => ({ ...row(pc.server_id), label: "The service's name", public_key: pc.endpoint, relay: "wss://relay.test", last_seen_at: new Date().toISOString() });
    directory = [routed(held!), routed(rogue!)];
    const listed = (pc: { endpoint: string; server_id: string }, label: string) => ({ ...pc, how: "added" as const, allows: true, name: { label, os: null }, seq: 1, by: null, new_at: null });
    const { list, heard } = recordingList();
    let view: AccountListView = { account: "acct-one", reached: true, status: { at: "following", list: "5c".repeat(32), standing: "in", head: 2, read_at: 1, trouble: null }, devices: [], pcs: [listed(held!, "Desk")] };
    // the list is read from this device's own store and the account service: it answers after the directory does
    let read = false;
    list.view = () => read ? view : OFF;
    list.sync = async () => { await settle(); read = true; return view; };
    list.follows = async () => true;
    const drawn: string[][] = [];
    const account = controller(list, empty, () => { const { state } = account; if (state?.kind === "signed-in" && state.pcs !== null) drawn.push(state.pcs.map((pc) => pc.server_id)); });
    await account.refresh(true);
    await settle();
    // never drawn by the account service's word alone: from the first draw on, the PC that only the directory names is marked
    expect(drawn.length).toBeGreaterThan(0);
    const marks = (pcs: readonly { server_id: string; byList?: true; notInList?: true }[]) => pcs.map((pc) => [pc.server_id, pc.byList === true ? "list" : pc.notInList === true ? "outside" : "plain"]);
    const rowsNow = () => marks((account.state as { pcs: { server_id: string; byList?: true; notInList?: true }[] }).pcs);
    expect(drawn.every((rows) => rows.length === 2)).toBe(true);
    expect(rowsNow().sort()).toEqual([[held!.server_id, "list"], [rogue!.server_id, "outside"]].sort());
    expect((account.state as { pcs: { server_id: string }[] }).pcs.find((pc) => pc.server_id === held!.server_id)).toMatchObject({ name: "Desk", byList: true, accountOpen: true, join: { relay: "wss://relay.test" } });
    expect((account.state as { list?: string }).list).toBeUndefined();
    // the list moved: a PC came in that the account service does not say how to reach
    view = { ...view, pcs: [...view.pcs, listed(unreached!, "Laptop")] };
    for (const tell of heard) tell();
    await settle();
    const laptop = (account.state as { pcs: { server_id: string; name: string; byList?: true; join?: unknown }[] }).pcs.find((pc) => pc.server_id === unreached!.server_id)!;
    expect([laptop.name, laptop.byList, laptop.join]).toEqual(["Laptop", true, undefined]);
    // put out of the list, this device goes by the account service's directory again, as a device of an account with no list does
    view = { ...view, status: { at: "following", list: "5c".repeat(32), standing: "out", head: 3, read_at: 1, trouble: null }, pcs: [] };
    for (const tell of heard) tell();
    await settle();
    expect(rowsNow().sort()).toEqual([[held!.server_id, "plain"], [rogue!.server_id, "plain"]].sort());
    // a copy that only a newer app reads: the directory's PCs, every one marked, and the view says why
    view = { ...view, status: { at: "newer_save" }, pcs: [] };
    for (const tell of heard) tell();
    await settle();
    expect([rowsNow().sort(), (account.state as { list?: string }).list]).toEqual([[[held!.server_id, "outside"], [rogue!.server_id, "outside"]].sort(), "newer"]);
    // read again, the line goes
    view = { ...view, status: { at: "following", list: "5c".repeat(32), standing: "in", head: 4, read_at: 1, trouble: null }, pcs: [listed(held!, "Desk")] };
    for (const tell of heard) tell();
    await settle();
    expect((account.state as { list?: string }).list).toBeUndefined();
  });

  /** A pairing this device just made with a PC of its account by the digits, which a member approved: its session, and what the PC answers. */
  async function approvedPairing(introductions: unknown[]) {
    const signedIn = await accountStore.get("session");
    const key = await accountStore.key();
    const serverId = "a1".repeat(16);
    const row: RelayDevice = { server_id: serverId, server_public_key: exportPublicKey(generateKeyPair().publicKey), relay: "wss://relay.test", device_id: "12".repeat(8), private_key: key.private_key, public_spki: key.public_spki, label: "Phone", account: signedIn!.account };
    const rows = new Map([[serverId, row]]);
    const store: ShellDeviceStore = {
      get: async (id) => rows.get(id), list: async () => [...rows.values()], remove: async (id) => { rows.delete(id); }, removeRow: async () => false,
      update: async (id, change) => { const next = change(rows.get(id)); rows.set(id, next); return next; },
    };
    const asked: string[] = [];
    const renewed: number[] = [];
    const fetch = async (path: string): Promise<Response> => {
      asked.push(`${path} ${renewed.length > 0 ? "signed in" : "not yet"}`);
      if (path === "/api/account/status") return Response.json({ account: signedIn!.account, unlinked: [], removals: [], enrolling: false });
      if (path === "/api/account/introduction") return Response.json(introductions.shift() ?? { pcs: [] });
      throw new TypeError(`Unexpected PC request: ${path}`);
    };
    const session = { server: { features: [ACCOUNT_FEATURE] }, fetch, renew: async () => { renewed.push(Date.now()); }, close() {} } as unknown as RelayTransport;
    return { serverId, store, session, asked, introductions: () => asked.filter((each) => each.startsWith("/api/account/introduction")) };
  }
  const place = { id: "5c".repeat(32), seq: 4, hash: "ab".repeat(32) };
  const waitingView = (): AccountListView => ({ account: "acct-one", status: { at: "not_in", list: "5c".repeat(32), why: "not_mine", claim: "claimed" }, reached: true, devices: [], pcs: [] });

  it("reads its place in the list from the introduction of the PC a member just let it in at, over the session that signed in, and takes the first one", async () => {
    await signIn("acct-one");
    const { list, calls } = recordingList();
    let view = waitingView();
    list.view = () => view;
    // the list reads the log up to that place itself, and finds this device in
    const inView: AccountListView = { account: "acct-one", reached: true, status: { at: "following", list: place.id, standing: "in", head: 4, read_at: 1, trouble: null }, devices: [], pcs: [] };
    list.adopt = async (offer) => { calls.push(`adopt ${offer.list} ${offer.seq} ${offer.hash}`); view = inView; return inView; };
    const pairing = await approvedPairing([{ pcs: [] }, { pcs: [], list: place }, { pcs: [], list: { ...place, seq: 9 } }]);
    const account = controller(list, pairing.store, () => {}, async () => pairing.session);
    const timers = useFakeWaits();
    try {
      const done = account.enroll(pairing.session, pairing.serverId, true, true);
      await settle();
      expect(calls.filter((call) => call.startsWith("adopt"))).toEqual([]);
      await timers.next();
      expect(await done).toMatchObject({ state: "complete" });
    } finally { timers.restore(); }
    // asked twice, never before the session signed in again, and not a third time once a place was taken
    expect(pairing.introductions()).toEqual(["/api/account/introduction signed in", "/api/account/introduction signed in"]);
    expect(calls.filter((call) => call.startsWith("adopt"))).toEqual([`adopt ${place.id} 4 ${place.hash}`]);
  });

  it("says nothing of the account while its own copy of the list does not show it in, though it was handed a place", async () => {
    await signIn("acct-one");
    const { list, calls } = recordingList();
    // the log ends one entry short of the place: the list keeps the place for its next read, and the device still waits
    list.view = waitingView;
    list.adopt = async (offer) => { calls.push(`adopt ${offer.list} ${offer.seq}`); return waitingView(); };
    const pairing = await approvedPairing([{ pcs: [], list: place }]);
    const account = controller(list, pairing.store, () => {}, async () => pairing.session);
    expect(await account.enroll(pairing.session, pairing.serverId, true, true)).toBe("local");
    expect(calls.filter((call) => call.startsWith("adopt"))).toEqual([`adopt ${place.id} 4`]);
  });

  it("hands a place to the list whatever this page drew of it so far, and after a pairing made with a code reads the introduction once, with no wait", async () => {
    await signIn("acct-one");
    const { list, calls } = recordingList();
    // the page has not read its list yet (a reload): the place is the list's to judge, and a list that is followed takes none
    const first = await approvedPairing([{ pcs: [], list: place }]);
    await controller(list, first.store, () => {}, async () => first.session).enroll(first.session, first.serverId, true, true);
    expect(calls.filter((call) => call.startsWith("adopt"))).toEqual([`adopt ${place.id} 4`]);
    // a pairing that is not one a member's approval made: the introduction is read once, as before, with no waiting
    // for another; a device that still waits to be let into the list takes the place that one read brings
    calls.length = 0;
    list.view = waitingView;
    const second = await approvedPairing([{ pcs: [] }, { pcs: [], list: place }]);
    await controller(list, second.store, () => {}, async () => second.session).enroll(second.session, second.serverId, true, false);
    expect(second.introductions().length).toBe(1);
    expect(calls.filter((call) => call.startsWith("adopt"))).toEqual([]);
  });

  it("asks a PC it is paired with for its place again at a later open, while it still waits to be let into the list", async () => {
    await signIn("acct-one");
    const { list, calls } = recordingList();
    // the member's Allow went through only after this device stopped asking: the PC carries the place now, and this
    // device opens the PC from its saved pairing
    list.view = waitingView;
    list.follows = async () => false;
    const later = await approvedPairing([{ pcs: [], list: place }]);
    await controller(list, later.store, () => {}, async () => later.session).enroll(later.session, later.serverId, false);
    expect(later.introductions().length).toBe(1);
    expect(calls.filter((call) => call.startsWith("adopt"))).toEqual([`adopt ${place.id} 4`]);
    // a device that follows its list asks no PC for a place at an open
    calls.length = 0;
    list.view = () => ({ account: "acct-one", reached: true, status: { at: "following", list: place.id, standing: "in", head: 4, read_at: 1, trouble: null }, devices: [], pcs: [] });
    const settledIn = await approvedPairing([{ pcs: [], list: place }]);
    await controller(list, settledIn.store, () => {}, async () => settledIn.session).enroll(settledIn.session, settledIn.serverId, false);
    // the introduction is read once, as at any open, and no place is taken from it
    expect([settledIn.introductions().length, calls.filter((call) => call.startsWith("adopt"))]).toEqual([1, []]);
  });

  it("takes no place for a pairing that was forgotten while the PC's answer was on its way", async () => {
    await signIn("acct-one");
    const { list, calls } = recordingList();
    list.view = waitingView;
    const pairing = await approvedPairing([{ pcs: [], list: place }]);
    // Forget, in another tab, between the request for the introduction and its answer
    const asks = pairing.session.fetch.bind(pairing.session);
    (pairing.session as { fetch: typeof asks }).fetch = async (path, init) => {
      const answer = await asks(path, init);
      if (path === "/api/account/introduction") await pairing.store.remove(pairing.serverId);
      return answer;
    };
    const ended = await controller(list, pairing.store, () => {}, async () => pairing.session).enroll(pairing.session, pairing.serverId, true, true).then(() => "enrolled", (error: unknown) => (error as Error).name);
    expect(ended).not.toBe("enrolled");
    expect(calls.filter((call) => call.startsWith("adopt"))).toEqual([]);
  });

  it("stops asking for its place when the pairing is forgotten", async () => {
    await signIn("acct-one");
    const { list, calls } = recordingList();
    list.view = waitingView;
    const pairing = await approvedPairing([]);
    const account = controller(list, pairing.store, () => {}, async () => pairing.session);
    const timers = useFakeWaits();
    try {
      const done = account.enroll(pairing.session, pairing.serverId, true, true).catch((error: unknown) => (error as Error).name);
      await settle();
      account.cancelEnrollment(pairing.serverId);
      expect(await done).toBe("AbortError");
      const asked = pairing.introductions().length;
      await timers.next();
      await settle();
      expect([pairing.introductions().length, calls.filter((call) => call.startsWith("adopt"))]).toEqual([asked, []]);
    } finally { timers.restore(); }
  });

  it("says which account is signed in before it read the account's PCs, and writes nothing to the stored sign-in for it", async () => {
    // a sign-in stored by an older build, with no id of its own: reading whose it is must not name it
    const { sign_in_id: _unnamed, ...legacy } = session("acct-one");
    await accountStore.set("session", legacy);
    const account = controller(null);
    expect(account.signedInAs).toBeUndefined();
    expect(await account.storedAccount()).toBe("acct-one");
    expect(await accountStore.get("session")).toEqual(legacy);
    expect(asked).toEqual([]);
  });

  it("brings its card to a join only for a claim of its key that stands by a read of the list made for that join", async () => {
    await signIn("acct-one");
    const LIST = "5c".repeat(32);
    const waits = (claim: ListClaimState, account = "acct-one"): AccountListView => ({ account, reached: true, status: { at: "not_in", list: LIST, why: "not_mine", claim }, devices: [], pcs: [] });
    const { list, calls } = recordingList();
    let drawn = waits("claimed");
    let read = waits("unclaimed");
    list.view = () => drawn;
    list.sync = async () => { calls.push("sync"); drawn = read; return read; };
    const account = controller(list);
    const offer = { v: 1 as const, server_id: "a1".repeat(16), server_public_key: exportPublicKey(generateKeyPair().publicKey), relay: "wss://relay.example" };
    const card = async () => (await account.prepare(offer, new AbortController().signal)).listCard;
    // the view drawn before this page slept shows a claim, which lapsed: the read for the join could not make it again
    expect(await card()).toBeUndefined();
    // a page whose first read had not landed shows none: the claim stands by the read the join waits for
    drawn = OFF;
    read = waits("claimed");
    expect(await card()).toMatchObject({ list: LIST });
    // the read finds this device signed in to another account meanwhile: no card for it
    read = waits("claimed", "acct-two");
    expect(await card()).toBeUndefined();
  });

  it("keeps the place a PC handed its join for the account the card was made for, also where the sign-in ended before it was taken", async () => {
    await signIn("acct-one");
    const LIST = "5c".repeat(32);
    const { list, calls } = recordingList();
    const waits: AccountListView = { account: "acct-one", reached: true, status: { at: "not_in", list: LIST, why: "not_mine", claim: "claimed" }, devices: [], pcs: [] };
    list.view = () => waits;
    list.sync = async () => waits;
    list.adopt = async (offer, account) => { calls.push(`adopt ${offer.list} ${offer.seq} for ${account}`); return OFF; };
    const account = controller(list);
    const offer = { v: 1 as const, server_id: "a1".repeat(16), server_public_key: exportPublicKey(generateKeyPair().publicKey), relay: "wss://relay.example" };
    expect((await account.prepare(offer, new AbortController().signal)).listCard).toMatchObject({ list: LIST });
    // the sign-in ends between the PC's answer and the place being taken
    await accountStore.set("session", undefined);
    await account.takePlace({ id: LIST, seq: 4, hash: "ab".repeat(32) });
    expect(calls.filter((call) => call.startsWith("adopt"))).toEqual([`adopt ${LIST} 4 for acct-one`]);
  });

  it("says the PC may open with the list key only where the account the page shows after the place was taken is the card's", async () => {
    await signIn("acct-one");
    const LIST = "5c".repeat(32);
    const { list } = recordingList();
    const waits: AccountListView = { account: "acct-one", reached: true, status: { at: "not_in", list: LIST, why: "not_mine", claim: "claimed" }, devices: [], pcs: [] };
    list.view = () => waits;
    list.sync = async () => waits;
    let elsewhere = false;
    // another tab signs in to another account while the place is taken
    list.adopt = async () => { if (elsewhere) await signIn("acct-two"); return OFF; };
    const account = controller(list);
    const offer = { v: 1 as const, server_id: "a1".repeat(16), server_public_key: exportPublicKey(generateKeyPair().publicKey), relay: "wss://relay.example" };
    expect((await account.prepare(offer, new AbortController().signal)).listCard).toMatchObject({ list: LIST });
    const place = { id: LIST, seq: 4, hash: "ab".repeat(32) };
    // the answer is the view's the read put up, which `listKey` gives its key for: the shell opens the PC with no other
    expect([await account.takePlace(place), account.signedInAs?.account]).toEqual([true, "acct-one"]);
    elsewhere = true;
    const opens = await account.takePlace(place);
    expect([opens, opens === (account.signedInAs?.account === "acct-one")]).toEqual([false, true]);
  });

  it("keeps no place a PC handed for a list no card of this page was made for: never under whichever account is signed in", async () => {
    await signIn("acct-one");
    const { list, calls } = recordingList();
    list.adopt = async (offer, account) => { calls.push(`adopt ${offer.list} for ${account}`); return OFF; };
    const account = controller(list);
    expect(await account.takePlace({ id: "5c".repeat(32), seq: 4, hash: "ab".repeat(32) })).toBe(false);
    expect(calls.filter((call) => call.startsWith("adopt"))).toEqual([]);
  });

  it("follows no list where a test gives its own account store or fetch and no list", async () => {
    await signIn("acct-one");
    const account = controller();
    await account.refresh(true);
    await settle();
    expect(asked.filter((path) => path.startsWith("/v2/"))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// P11b review: channel list card, keepalive, takePlace across account switches, and prepare guards
// ---------------------------------------------------------------------------------------------------------------------

describe("P11b review: channel list cards, keepalive and controller takePlace/prepare guards", () => {
  const ends: (() => void)[] = [];
  afterEach(() => { for (const end of ends.splice(0).reverse()) end(); jest.useRealTimers(); });

  const base64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

  class Carrier implements RelaySocket {
    binaryType: BinaryType = "arraybuffer";
    onmessage: RelaySocket["onmessage"] = null;
    onclose: RelaySocket["onclose"] = null;
    onerror: RelaySocket["onerror"] = null;
    closed = false;
    readonly sent: (string | ArrayBuffer)[] = [];
    get readyState(): number { return this.closed ? 3 : 1; }
    constructor(readonly daemon: Transport) {}
    send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
      if (this.closed) throw new Error("Socket closed");
      if (typeof data !== "string" && !(data instanceof ArrayBuffer)) throw new Error("Unexpected carrier type");
      this.sent.push(data);
      if (data === KEEPALIVE_PING) { queueMicrotask(() => this.deliver(KEEPALIVE_PONG)); return; }
      this.daemon.onmessage?.({ data, isBinary: typeof data !== "string" });
    }
    deliver(data: string | ArrayBuffer): void { if (!this.closed) this.onmessage?.(new MessageEvent("message", { data })); }
    close(code = 1000, reason = ""): void {
      if (this.closed) return;
      this.closed = true;
      this.daemon.onclose?.(code, reason);
      this.onclose?.(new CloseEvent("close", { code, reason }));
    }
  }

  function scriptedPc(pc: { features: readonly string[]; list?: string; ok?: Record<string, unknown> | null }) {
    const keys = generateKeyPair();
    let socket: Carrier;
    const daemon: Transport = {
      onmessage: null, onclose: null, onerror: null,
      send: (data) => socket.deliver(data),
      close: (code, reason) => { setImmediate(() => socket.close(code, reason)); },
    };
    socket = new Carrier(daemon);
    const ready = Promise.withResolvers<SecureChannel>();
    const send = (frame: MuxFrame) => ready.promise.then((channel) => channel.send(encodeFrame(frame).slice().buffer));
    const request = Promise.withResolvers<Record<string, unknown>>();
    const confirmed = Promise.withResolvers<number>();
    const authOk = (extra: Record<string, unknown>) => send({ type: FrameType.AUTH_OK, flags: 0, stream_id: 0, payload: { session_id: "ab".repeat(16), device_id: "cd".repeat(8), role: "drive", ...extra } as never });
    void openDaemonSecureChannel(daemon, { daemonKeyPair: keys, events: { onmessage: (data) => {
      const frame = decodeFrame(new Uint8Array(data as ArrayBuffer));
      if (frame.type === FrameType.HELLO) void send({ type: FrameType.WELCOME, flags: 0, stream_id: 0, payload: { protocol: "ovis-mux", version: 1,
        features: pc.features.filter((feature) => frame.payload.features.includes(feature)), limits: LIMITS_V1, nonce: base64url(new Uint8Array(32)), server_version: "0.4.21", relay_protocol: 1, min_supported_client: "0.4.20" } });
      if (frame.type === FrameType.PAIR_REQUEST) {
        request.resolve(frame.payload as unknown as Record<string, unknown>);
        void send({ type: FrameType.PAIR_CHALLENGE, flags: 0, stream_id: 0, payload: { nonce: base64url(new Uint8Array(32).fill(7)), ...(pc.list === undefined ? {} : { list: pc.list }) } });
      }
      if (frame.type === FrameType.PAIR_CONFIRM) {
        confirmed.resolve(socket.sent.length);
        if (pc.ok !== null) void authOk(pc.ok ?? {});
      }
    } } }).then((channel) => ready.resolve(channel), () => {});
    const offer = { v: 1 as const, server_id: "12".repeat(16), server_public_key: exportPublicKey(keys.publicKey), relay: "wss://relay.example" };
    ends.push(() => socket.close());
    return { socket, offer, request: bounded(request.promise), confirmed: confirmed.promise, answer: authOk };
  }

  function memoryDevices(): RelayDeviceStore & { rows: Map<string, RelayDevice> } {
    const rows = new Map<string, RelayDevice>();
    return {
      rows,
      get: async (id: string) => rows.get(id), list: async () => [...rows.values()],
      update: async (id: string, change: (current: RelayDevice | undefined) => RelayDevice) => { const next = change(rows.get(id)); rows.set(id, next); return next; },
      remove: async (id: string) => { rows.delete(id); },
    } as unknown as RelayDeviceStore & { rows: Map<string, RelayDevice> };
  }

  async function cardFor(list: string) {
    const accounts = memoryAccountStore();
    const keys = await deviceListKeys(accounts);
    return { key: await accounts.key(), listCard: { list, enc: keys.enc.key, card: (await deviceCard(keys, list)).card } };
  }

  function join(pc: ReturnType<typeof scriptedPc>, options: { key: Awaited<ReturnType<typeof cardFor>>["key"]; listCard?: Awaited<ReturnType<typeof cardFor>>["listCard"] }) {
    const store = memoryDevices();
    const told: (true | undefined)[] = [];
    const opening = openRelayChannel(pc.offer, { store, intent: "account", accountKey: options.key, ...(options.listCard === undefined ? {} : { listCard: options.listCard }),
      compare: async (_digits, _approveOn, intoList) => { told.push(intoList); },
      socket: () => { queueMicrotask(() => pc.socket.deliver(JSON.stringify({ type: "assigned", connection_id: "ab".repeat(16) }))); return pc.socket; } });
    void opening.catch(() => {});
    return { opening, store, told };
  }

  async function signInElsewhere(world: ReturnType<typeof listWorld>, device: WorldDevice, account: string): Promise<AccountSession> {
    const next: AccountSession = {
      service: world.origin, account, provider: "github", access_token: world.fake.issueToken(account), refresh_token: `refresh-${account}`,
      expires_at: world.clock.now + 86_400_000, sign_in_id: `sign-in-${account}-${Math.random()}`, signed_in_at: world.clock.now,
    };
    const key = await newKey();
    await device.store.set("session", next);
    await device.store.set("signin_key", { account, sign_in_id: next.sign_in_id!, key, no: world.fake.registerSessionKey(next.access_token, key.public_spki, "Tablet") });
    return next;
  }

  async function letInByCase1() {
    const w = listWorld("acct_a", Date.now());
    w.fake.listAccounts = "*";
    const member = await w.device({ label: "Phone" });
    await member.list.sync();
    const newcomer = await w.device({ label: "Tablet", genesis: "never" });
    expect((await newcomer.list.sync()).status).toMatchObject({ at: "not_in", why: "not_mine", claim: "claimed" });
    const allowed = await allowDevice(member.list, { key: (await newcomer.keys()).key, label: "Tablet", os: "android" }, { account: w.account });
    if (!allowed.allowed) throw new Error(`The member could not let the device in: ${allowed.why}`);
    return { w, member, newcomer, place: { id: allowed.offer.list, seq: allowed.offer.seq, hash: allowed.offer.hash } };
  }

  function pageOf(world: ReturnType<typeof listWorld>, device: WorldDevice) {
    const shell = createShellTestPage();
    ends.push(() => shell.dispose());
    const ctrl = createAccountController({
      container: Object.create(null), entryUrl: "https://app.ovis.sh/", store: empty, accountStore: device.store, accountService: world.origin,
      accountFetch: async (input, init) => world.fake.fetch(new Request(input, init)),
      renderApp: () => ({ render() {}, unmount() {} }), accountList: device.list,
    }, { active: () => true, changed: async () => {}, outdated: () => new Set() });
    ends.push(() => ctrl.dispose());
    return ctrl;
  }

  it("F1: writes nothing of account A's list under account B, whose sign-in another tab stored while the join waited", async () => {
    const { w, newcomer, place } = await letInByCase1();
    await signInElsewhere(w, newcomer, "acct_b");
    const page = pageOf(w, newcomer);
    await page.takePlace(place);
    const kept = await newcomer.lists.get("offer", "acct_b");
    newcomer.sent.length = 0;
    await newcomer.list.sync().catch(() => null);
    const asksForA = newcomer.sent.filter((each) => each.route.includes(place.id)).map((each) => each.route);
    expect({ kept, asksForA }).toEqual({ kept: undefined, asksForA: [] });
  });

  it("F1: keeps the place for account A so the device follows A's list once A is signed in again", async () => {
    const { w, member, newcomer, place } = await letInByCase1();
    const a = (await newcomer.store.get("session"))!;
    const page = pageOf(w, newcomer);
    const relay = generateKeyPair().publicKey;
    const X = deriveServerId(relay);
    await member.service.putPc(X, { label: "Desk", public_key: Buffer.from(relay).toString("hex"), relay: "wss://relay.test" });
    const offer = { v: 1 as const, server_id: X, server_public_key: exportPublicKey(relay), relay: "wss://relay.test" };
    expect((await page.prepare(offer, new AbortController().signal)).listCard).toMatchObject({ list: place.id });
    await signInElsewhere(w, newcomer, "acct_b");
    expect(await page.takePlace(place)).toBe(false);
    await newcomer.store.set("session", a);
    const view = await newcomer.list.sync().catch(() => null);
    expect(view?.status).toMatchObject({ at: "following", standing: "in" });
  });

  it("F2: keeps its relay socket from going idle while waiting for the PC's entry after PAIR_CONFIRM", async () => {
    jest.useFakeTimers();
    const LIST = "5c".repeat(32);
    const { key, listCard } = await cardFor(LIST);
    const pc = scriptedPc({ features: ["pair-sas", ACCOUNT_LIST_ALLOW], list: LIST, ok: null });
    const { opening } = join(pc, { key, listCard });
    let ended: unknown = null;
    void opening.then(() => { ended = "joined"; }, (error: unknown) => { ended = error; });
    const atConfirm = await bounded(pc.confirmed);
    jest.advanceTimersByTime(IDLE_MS);
    for (let i = 0; i < 50; i++) await Promise.resolve();
    expect(PAIR_APPROVAL_MS + 5_000 + LIST_JOIN_PLACING_MS).toBeGreaterThan(IDLE_MS);
    expect({ stillWaiting: ended === null, keptAlive: pc.socket.sent.length - atConfirm > 0 }).toEqual({ stillWaiting: true, keptAlive: true });
  });

  const LIST = "5c".repeat(32);
  const OTHER = "6d".repeat(32);

  it("G1: a PC that took the card and lets the device in naming no place is refused, and nothing is saved", async () => {
    const { key, listCard } = await cardFor(LIST);
    const pc = scriptedPc({ features: ["pair-sas", ACCOUNT_LIST_ALLOW], list: LIST, ok: {} });
    const { opening, store } = join(pc, { key, listCard });
    const error = await bounded(opening.then(() => null, (reason: unknown) => reason));
    expect(error instanceof MuxProtocolError && [error.code, error.message]).toEqual(["auth_failed", "list_refused"]);
    expect(store.rows.size).toBe(0);
  });

  it("G2: a PC whose challenge names another list ends the join before any digits reach the person", async () => {
    const { key, listCard } = await cardFor(LIST);
    const pc = scriptedPc({ features: ["pair-sas", ACCOUNT_LIST_ALLOW], list: OTHER, ok: {} });
    const { opening, told } = join(pc, { key, listCard });
    expect(await bounded(opening.then(() => null, (reason: unknown) => reason))).toBeInstanceOf(ListMismatchError);
    expect(told).toEqual([]);
  });

  it("G3: a place in another list than the card's is not taken, and nothing is saved", async () => {
    const { key, listCard } = await cardFor(LIST);
    const pc = scriptedPc({ features: ["pair-sas", ACCOUNT_LIST_ALLOW], list: LIST, ok: { list: { id: OTHER, seq: 3, hash: "ab".repeat(32) } } });
    const { opening, store } = join(pc, { key, listCard });
    expect(await bounded(opening.then(() => null, (reason: unknown) => reason))).toBeInstanceOf(ListMismatchError);
    expect(store.rows.size).toBe(0);
  });

  it("G4: a PC that does not select the feature is sent no card, its place is not taken, and the pairing is saved as before", async () => {
    const { key, listCard } = await cardFor(LIST);
    const pc = scriptedPc({ features: ["pair-sas"], ok: { list: { id: LIST, seq: 3, hash: "ab".repeat(32) } } });
    const { opening, store, told } = join(pc, { key, listCard });
    const channel = await bounded(opening);
    ends.push(() => channel.close());
    expect(Object.keys(await pc.request).filter((name) => name.startsWith("list_"))).toEqual([]);
    expect([channel.listPlace, store.rows.size, told]).toEqual([undefined, 1, [undefined]]);
  });

  it("G5: the comparison of a join the PC took the card for is told so, and the place is handed over with no pairing saved", async () => {
    const { key, listCard } = await cardFor(LIST);
    const place = { id: LIST, seq: 3, hash: "ab".repeat(32) };
    const pc = scriptedPc({ features: ["pair-sas", ACCOUNT_LIST_ALLOW], list: LIST, ok: { list: place } });
    const { opening, store, told } = join(pc, { key, listCard });
    const channel = await bounded(opening);
    ends.push(() => channel.close());
    expect(await pc.request).toMatchObject({ list_enc: listCard.enc, list_card: listCard.card });
    expect([channel.listPlace, store.rows.size, told]).toEqual([place, 0, [true]]);
  });

  const signedIn = (account: string, id: string): AccountSession => ({ service: SERVICE, account, provider: "github", access_token: `access-${id}`, refresh_token: `refresh-${id}`, expires_at: Date.now() + 3_600_000, sign_in_id: id, signed_in_at: Date.now() });
  const waiting: AccountListView = { account: "acct-one", reached: true, status: { at: "not_in", list: LIST, why: "not_mine", claim: "claimed" }, devices: [], pcs: [] };

  async function prepared(during: (accounts: AccountStore) => Promise<void>) {
    const accounts = memoryAccountStore();
    await accounts.set("session", signedIn("acct-one", "first"));
    const list = new Proxy({} as AccountList, { get: (_target, name) => {
      if (name === "sync") return async () => { await during(accounts); return waiting; };
      if (name === "view") return () => waiting;
      if (name === "subscribe") return () => () => {};
      if (name === "shown") return () => Math.floor(Date.now() / 1000);
      return () => null;
    } });
    const shell = createShellTestPage();
    ends.push(() => shell.dispose());
    const ctrl = createAccountController({
      container: Object.create(null), entryUrl: "https://app.ovis.sh/", store: empty, accountStore: accounts, accountService: SERVICE, accountList: list,
      accountFetch: async (input) => new URL(new Request(input).url).pathname === "/v1/admissions" ? Response.json({}, { status: 201 }) : Response.json({ pcs: [] }),
      renderApp: () => ({ render() {}, unmount() {} }),
    }, { active: () => true, changed: async () => {}, outdated: () => new Set() });
    ends.push(() => ctrl.dispose());
    const offer = { v: 1 as const, server_id: "a1".repeat(16), server_public_key: exportPublicKey(generateKeyPair().publicKey), relay: "wss://relay.example" };
    return (await ctrl.prepare(offer, new AbortController().signal)).listCard;
  }

  it("G8: brings its card where nothing changed, and none where another tab signed in again while the claim was read", async () => {
    expect(await prepared(async () => {})).toMatchObject({ list: LIST });
    expect(await prepared(async (accounts) => { await accounts.set("session", signedIn("acct-one", "second")); })).toBeUndefined();
  });

  it("G9: brings no card where another tab replaced this device's account key while the claim was read", async () => {
    expect(await prepared(async (accounts) => { await accounts.clear(() => true); })).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// P11 review: reload/full-disk guards, usePcRemoval, sidebar, revoked pairings, adrift Remove, key selection, waiting
// ---------------------------------------------------------------------------------------------------------------------

describe("P11 review: saved-copy guards, shell key selection, removal and waiting requests", () => {
  type World = ReturnType<typeof listWorld>;
  const noWait = { wait: async () => {} };

  class Admitted extends RelayTransport {
    override get server() { return { version: "1.0.0", relayProtocol: RELAY_PROTOCOL }; }
  }

  async function withShellPage<T>(run: (page: Page) => Promise<T>): Promise<T> {
    return withPage("https://app.ovis.sh/", async (page) => {
      const { window } = page;
      window.sessionStorage.setItem("ovis-launched", "1");
      const matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      Object.defineProperty(window, "matchMedia", { configurable: true, value: matchMedia });
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
      Object.defineProperty(window.document, "visibilityState", { configurable: true, value: "hidden" });
      Object.defineProperties(window.navigator, {
        languages: { configurable: true, value: ["en"] },
        userAgent: { configurable: true, value: "Mozilla/5.0 (X11; Linux x86_64)" },
        maxTouchPoints: { configurable: true, value: 0 },
      });
      page.mirrorGlobals(["localStorage", "sessionStorage"]);
      page.stubGlobals({ matchMedia });
      try { return await run(page); } finally { setPageAccountList(null); }
    });
  }

  const routedPc = (pc: { server_id: string; endpoint: string }, label: string): DirectoryPc => ({
    server_id: pc.server_id, label, added_at: new Date(Date.now() - 2 * 864e5).toISOString(), last_seen_at: new Date(Date.now() - 60_000).toISOString(),
    public_key: pc.endpoint, relay: "wss://relay.test", new_until: null, admitted_at: null, admitted_before_you: false,
  });
  const someKey = (): { server_id: string; endpoint: string } => {
    const key = generateKeyPair().publicKey;
    return { server_id: deriveServerId(key), endpoint: Buffer.from(key).toString("hex") };
  };
  const reloaded = (w: World, device: WorldDevice, lists: ListStore = device.lists): AccountList => accountList({
    service: device.service, accountStore: device.store, listStore: lists, lock: memoryListLock(), now: () => w.clock.now,
    names: () => ({ label: "Phone", os: "ios" }), linkedPcs: async () => 0, durable: async () => true,
  });
  const fullStore = (inner: ListStore): ListStore => ({
    get: (record, account) => inner.get(record, account),
    set: async () => { throw new DOMException("The quota has been exceeded.", "QuotaExceededError"); },
    swap: async () => { throw new DOMException("The quota has been exceeded.", "QuotaExceededError"); },
    drop: (account, copy) => inner.drop(account, copy),
    accounts: () => inner.accounts(),
  });

  async function makeAccount() {
    const w = listWorld("acct_owner", Date.now());
    const phone = await w.device({ label: "Phone" });
    await phone.list.sync();
    const desk = await addListPc(w, phone, "Desk");
    const rogue = someKey();
    const directory = [routedPc(desk, "PC"), routedPc(rogue, "Rogue")];
    return { w, phone, desk, rogue, directory };
  }

  const controllerOf = (w: World, phone: WorldDevice, list: AccountList, directory: readonly DirectoryPc[]) => createAccountController({
    container: Object.create(null), entryUrl: "https://app.ovis.sh/", store: empty, accountStore: phone.store, accountService: w.origin, accountList: list,
    accountFetch: async (input, init) => {
      const request = new Request(input, init);
      return new URL(request.url).pathname === "/v1/pcs" ? Response.json({ pcs: directory }) : w.fake.fetch(request);
    },
    renderApp: () => ({ render() {}, unmount() {} }),
  }, { active: () => true, changed: async () => {}, outdated: () => new Set() });

  const memoryShellStore = (saved: RelayDevice[]): ShellDeviceStore => ({
    async get(id) { return saved.find((device) => device.server_id === id); },
    async list() { return [...saved]; },
    async remove(id) { const at = saved.findIndex((device) => device.server_id === id); if (at >= 0) saved.splice(at, 1); },
    async removeRow(id, rowId) { const at = saved.findIndex((device) => device.server_id === id && device.device_id === rowId); if (at < 0) return false; saved.splice(at, 1); return true; },
    async update(id, change) { const next = change(saved.find((device) => device.server_id === id)); const at = saved.findIndex((device) => device.server_id === id); if (at >= 0) saved[at] = next; else saved.push(next); return next; },
  });

  it("HOLDS: on a reload whose list round succeeds, the PC that only the directory names is marked and never opens by itself", async () => {
    await withShellPage(async () => {
      const { w, phone, desk, rogue, directory } = await makeAccount();
      w.clock.now += 60_000;
      const ctrl = controllerOf(w, phone, reloaded(w, phone), directory);
      try {
        await ctrl.refresh(true);
        await settle(40);
        const state = ctrl.state;
        if (state?.kind !== "signed-in" || state.pcs === null) throw new TypeError("not drawn");
        expect(state.pcs.find((pc) => pc.server_id === rogue.server_id)).toMatchObject({ notInList: true });
        expect(accountOpenablePcs(state.pcs, { account: w.account, devices: [], now: Date.now() }).map((pc) => pc.server_id)).toEqual([desk.server_id]);
        expect(ctrl.listHolds(desk.server_id)).toBe(true);
      } finally { ctrl.dispose(); }
    });
  });

  it("F1: a reload whose first list round throws still marks the PC outside the list and never opens it by itself", async () => {
    await withShellPage(async () => {
      const { w, phone, desk, rogue, directory } = await makeAccount();
      w.clock.now += 60_000;
      const list = reloaded(w, phone, fullStore(phone.lists));
      const ctrl = controllerOf(w, phone, list, directory);
      try {
        await ctrl.refresh(true);
        await settle(40);
        const state = ctrl.state;
        if (state?.kind !== "signed-in" || state.pcs === null) throw new TypeError("not drawn");
        expect(await list.follows(w.account)).toBe(true);
        const opens = accountOpenablePcs(state.pcs, { account: w.account, devices: [], now: Date.now() }).map((pc) => pc.server_id);
        expect({ rogueMarked: state.pcs.find((pc) => pc.server_id === rogue.server_id)?.notInList === true, rogueOpensByItself: opens.includes(rogue.server_id), deskByListKey: ctrl.listHolds(desk.server_id) })
          .toEqual({ rogueMarked: true, rogueOpensByItself: false, deskByListKey: true });
      } finally { ctrl.dispose(); }
    });
  });

  it.each([
    ["before this page's first list round has ended", false],
    ["when this page's list rounds throw", true],
  ] as const)("F2: Remove of a PC the saved copy holds (%s) never falls back to the directory", async (_when, failing) => {
    await withShellPage(async (page) => {
      const { w, phone, desk } = await makeAccount();
      w.clock.now += 60_000;
      const list = reloaded(w, phone, failing ? fullStore(phone.lists) : phone.lists);
      setPageAccountList(list);
      if (failing) await list.sync().catch(() => undefined);
      const deleted: string[] = [];
      const told: string[] = [];
      const svc = { forSignIn: () => ({ deletePc: async (serverId: string) => { deleted.push(serverId); } }) } as unknown as Parameters<typeof usePcRemoval>[0];
      let hook: ReturnType<typeof usePcRemoval> | undefined;
      const Probe = () => { hook = usePcRemoval(svc, (_serverId, how) => { told.push(how); }); return null; };
      await page.render(createElement(SettingsProvider, { children: createElement(Probe) }));
      await act(async () => { await hook!.remove(phone.session, desk.server_id).catch(() => false); });
      const stillIn = (await phone.list.sync()).pcs.some((pc) => pc.endpoint === desk.endpoint);
      expect({ directoryDelete: deleted, toldDirectory: told.includes("directory"), shownRemovedButStillIn: told.length > 0 && stillIn })
        .toEqual({ directoryDelete: [], toldDirectory: false, shownRemovedButStillIn: false });
    });
  });

  it("F3: the sidebar's rows read before this page's first list round mark a PC outside the list", async () => {
    await withShellPage(async () => {
      const { w, phone, desk, rogue, directory } = await makeAccount();
      setPageAccountList(reloaded(w, phone));
      const spies = [
        spyOn(indexedAccountStore, "get").mockImplementation(phone.store.get),
        spyOn(indexedAccountStore, "update").mockImplementation(phone.store.update),
        spyOn(indexedAccountStore, "updateMany").mockImplementation(phone.store.updateMany),
        spyOn(indexedAccountStore, "set").mockImplementation(phone.store.set),
      ];
      try {
        await withGlobals({
          fetch: (async (input: Request | string | URL, init?: RequestInit) => {
            const request = new Request(input, init);
            return new URL(request.url).pathname === "/v1/pcs" ? Response.json({ pcs: directory }) : w.fake.fetch(request);
          }) as typeof fetch,
        }, async () => {
          const read = await signedInAccount().list();
          const rows = read?.pcs ?? [];
          expect({ rogueOutside: rows.find((pc) => pc.server_id === rogue.server_id)?.outside === true, deskOutside: rows.find((pc) => pc.server_id === desk.server_id)?.outside === true })
            .toEqual({ rogueOutside: true, deskOutside: false });
        });
      } finally { for (const spy of spies) spy.mockRestore(); }
    });
  });

  it.each([
    ["HOLDS: auth_failed", new MuxProtocolError("auth_failed", "Unknown device")],
    ["F4: account_list_required", new MuxProtocolError("account_list_required", "This PC lets devices of its account in by the account's signed list.")],
  ] as const)("a revoked pairing answered %s is told it was removed and its dead row is forgotten", async (_label, refusal) => {
    await withShellPage(async () => {
      const identity = generateKeyPair();
      const serverId = deriveServerId(identity.publicKey);
      const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
      const saved: RelayDevice[] = [{ server_id: serverId, server_public_key: exportPublicKey(identity.publicKey), relay: "wss://relay.ovis.sh", device_id: "row-1", private_key: key.privateKey, public_spki: "spki", label: "Phone", name: "Desk" }];
      const navigations: string[] = [];
      await mountRelayShell({
        container: Object.create(null), entryUrl: `https://app.ovis.sh/s/${serverId}/`, shellVersion: "1.0.0", label: "Phone", store: memoryShellStore(saved), accountService: null,
        createRoot: () => ({ render() {}, unmount() {} }), renderApp: () => ({ render() {}, unmount() {} }), pendingPush: { get: async () => undefined, clear: async () => {} },
        checkPc: async () => ({ kind: "offline", reason: "relay" }), reload: async () => {},
        navigate: (path) => { navigations.push(path); }, replace: (path) => { navigations.push(path); },
        open: (async () => { throw refusal; }) as unknown as RelayShellMount["open"],
      } as RelayShellMount);
      await settle(40);
      expect({ removed: removedPcs()[serverId], kept: saved.length, joins: navigations.filter((path) => path.includes("#offer=")).length }).toEqual({ removed: "removed", kept: 0, joins: 0 });
    });
  });

  it("F6: Remove signs no clean-up removal of a borrowed key while this device's clock reads more than ten minutes under its floor", async () => {
    const w = listWorld("acct_owner", Date.now());
    const first = await w.device({ label: "Phone" });
    await first.list.sync();
    const second = await w.device({ label: "Tablet", skew: 5 * 60_000 });
    await second.list.sync();
    const outcome = await allowDevice(first.list, { key: (await second.keys()).key, label: "Tablet", os: "android" }, noWait);
    if (!outcome.allowed) throw new Error(`not let in: ${outcome.why}`);
    await second.list.adopt(outcome.offer);
    const desk = await addListPc(w, first, "Desk");
    const browserDevice = await w.device({ label: "Borrowed browser" });
    await browserDevice.list.sync();
    const writer = first.list.writer()!;
    const browserKey = (await browserDevice.keys()).key;
    const claim = (await writer.service.listClaims(writer.list)).find((each) => each.key === browserKey)!;
    const borrowed = await signListEntry(writer.state, { kind: "device", key: claim.key, power: "bound", role: "drive", until: Math.floor(w.clock.now / 1000) + 180, enc: claim.enc, card: claim.card, sealed: null, rotates: false }, { key: writer.keys.key, privateKey: writer.keys.signs }, writer.issued_at);
    await writer.service.placeEntries(writer.list, [borrowed.text], []);
    w.clock.now += 2 * 60 * 60_000;
    await second.list.sync();
    w.clock.now -= 2 * 60 * 60_000;
    await second.list.sync();
    expect(second.list.writer()!.adrift).toBe(true);
    expect(await removeListPc(second.list, desk.endpoint, noWait)).toEqual({ removed: true });
    const sent = second.sent.filter((each) => each.route.endsWith("/entries")).at(-1)!.body!.entries as string[];
    const endsList = sent.map((text) => readBody(entryFromText(text).body)).flatMap((body) => body.kind === "remove" && "ends" in (body as unknown as Record<string, unknown>) ? [(body as unknown as { ends: string }).ends] : []);
    expect(endsList).not.toContain(browserKey);
  });

  async function listedPc(held: boolean, answer: (how: "list" | "sign-in" | "other") => Error | "admit" | null, heldAfterRead = held, paired = false, until: number | null = null) {
    let holds = held;
    const identity = generateKeyPair();
    const serverId = deriveServerId(identity.publicKey);
    notePcTap(serverId);
    const endpoint = Buffer.from(identity.publicKey).toString("hex");
    const pairingKey = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
    const saved: RelayDevice[] = paired ? [{ server_id: serverId, server_public_key: exportPublicKey(identity.publicKey), relay: "wss://relay.ovis.sh", device_id: "row-1", private_key: pairingKey.privateKey, public_spki: "spki", label: "Phone", name: "Desk" }] : [];
    const accounts = memoryAccountStore();
    await accounts.set("session", { service: SERVICE, account: "acct_1", provider: "github", access_token: "access", refresh_token: "refresh", expires_at: Date.now() + 3_600_000, sign_in_id: "sign-in-1", signed_in_at: Date.now() });
    await accounts.set("signin_key", { account: "acct_1", sign_in_id: "sign-in-1", no: 1, key: await newKey() });
    const memberKey = (await accounts.key()).public_spki;
    const view = () => ({ account: "acct_1", reached: true, status: { at: "following", list: "5c".repeat(32), standing: "in", head: 1, read_at: 1, trouble: null },
      devices: [{ key: memberKey, self: true, power: until === null ? "full" : "bound", role: "drive", until, carried: false, name: null }],
      pcs: holds ? [{ endpoint, server_id: serverId, how: "added", allows: true, name: { label: "Desk", os: null }, seq: 1, by: memberKey, new_at: null }] : [] });
    let reads = 0;
    const list = {
      sync: async () => { reads += 1; if (reads > 1) holds = heldAfterRead; return view(); }, follows: async () => true, view, subscribe: () => () => {}, holdsPc: () => holds, pcOfKey: () => null, due: () => null,
      shadow: async () => null, dropNames: async () => {}, forget: async () => {}, adopt: async () => view(), writer: () => null, placeAt: () => null, holdsEntry: () => false, gossip: () => null, pageAfter: () => null,
      kept: async () => null, keep: async () => { throw new Error("nothing is signed here"); }, unkeep: async () => {}, waiting: async () => null, cancel: async () => "gone" as const,
      shown: () => Math.floor(Date.now() / 1000),
    } as unknown as AccountList;
    const tried: string[] = [];
    const navigations: string[] = [];
    let opened = 0;
    const fatal: ((error: Error) => void)[] = [];
    const failures: string[] = [];
    await mountRelayShell({
      container: Object.create(null), entryUrl: `https://app.ovis.sh/s/${serverId}/`, shellVersion: "1.0.0", label: "Phone", store: memoryShellStore(saved), accountStore: accounts, accountList: list,
      accountService: SERVICE, accountProviders: ["github"],
      accountFetch: async (input) => new URL(input instanceof Request ? input.url : String(input)).pathname === "/v1/pcs"
        ? Response.json({ pcs: [{ ...routedPc({ server_id: serverId, endpoint }, "Desk"), relay: "wss://relay.ovis.sh" }] }) : new Response(null, { status: 404 }),
      createRoot: () => ({ render(node: unknown) {
        let at = node as { props?: { children?: unknown; state?: { kind: string; failure?: string } } } | undefined;
        while (at?.props !== undefined && at.props.state === undefined && at.props.children !== undefined) at = at.props.children as typeof at;
        if (at?.props?.state?.kind === "failed" && at.props.state.failure !== undefined) failures.push(at.props.state.failure);
      }, unmount() {} }), renderApp: () => { opened += 1; return { render() {}, unmount() {} }; },
      pendingPush: { get: async () => undefined, clear: async () => {} }, checkPc: async () => ({ kind: "offline", reason: "relay" }), reload: async () => {},
      navigate: (path) => { navigations.push(path); }, replace: (path) => { navigations.push(path); },
      open: (async (offer: ConstructorParameters<typeof RelayTransport>[0], options?: { accountListKey?: boolean; accountOpensAll?: boolean; onFatal?: (error: Error) => void }) => {
        const how = options?.accountListKey === true ? "list" : options?.accountOpensAll === true ? "sign-in" : "other";
        tried.push(how);
        const refusal = answer(how);
        if (refusal === "admit") { if (options?.onFatal) fatal.push(options.onFatal); return new Admitted(offer); }
        if (refusal !== null) throw refusal;
        throw new RangeError("stop here: the test looks only at the keys tried");
      }) as unknown as RelayShellMount["open"],
    } as RelayShellMount);
    for (let turn = 0; turn < 10 && navigations.length === 0; turn += 1) await settle(40);
    return { serverId, tried, navigations, saved, fatal, failures, opened: () => opened };
  }

  it("HOLDS (kills M6): a PC that wants the list key from the sign-in key and then says it follows no list gets each key once", async () => {
    await withShellPage(async () => {
      const run = await listedPc(true, (how) => how === "list" ? new AccountListUnsupportedError() : new MuxProtocolError("account_list_required", ""));
      expect(run.tried).toEqual(["list", "sign-in"]);
      expect(run.navigations.some((path) => path.includes("#offer="))).toBe(true);
    });
  });

  it("HOLDS (kills M5): a PC the copy did not name that wants the list key and then says it follows no list gets each key once", async () => {
    await withShellPage(async () => {
      const run = await listedPc(false, (how) => how === "list" ? new AccountListUnsupportedError() : new MuxProtocolError("account_list_required", ""), true);
      expect(run.tried).toEqual(["sign-in", "list"]);
      expect(run.navigations.some((path) => path.includes("#offer="))).toBe(true);
    });
  });

  it("F5: a saved pairing answered `account_list_required` opens with the list key when this device's list holds the PC", async () => {
    await withShellPage(async () => {
      const run = await listedPc(true, (how) => how === "list" ? "admit" : new MuxProtocolError("account_list_required", ""), true, true);
      expect({ tried: run.tried, joins: run.navigations.filter((path) => path.includes("#offer=")).length }).toEqual({ tried: ["other", "list"], joins: 0 });
    });
  });

  it("HOLDS: a saved pairing sent to the list key at a reconnect whose list key is then revoked keeps this device's own pairing", async () => {
    await withShellPage(async () => {
      let refuse = false;
      const run = await listedPc(true, (how) => how === "list" ? new MuxProtocolError("auth_revoked", "") : refuse ? new MuxProtocolError("account_list_required", "") : "admit", true, true);
      for (let turn = 0; turn < 10 && run.opened() === 0; turn += 1) await settle(40);
      refuse = true;
      run.fatal[0]!(new MuxProtocolError("account_list_required", ""));
      for (let turn = 0; turn < 10 && run.tried.length < 2; turn += 1) await settle(40);
      await settle(40);
      expect(run.tried).toEqual(["other", "list"]);
      expect(run.saved.map((device) => device.device_id)).toEqual(["row-1"]);
    });
  });

  it("HOLDS (kills M17): a borrowed device whose time is not over and whose list key a PC refuses is led to the join", async () => {
    await withShellPage(async () => {
      const run = await listedPc(true, () => new MuxProtocolError("auth_failed", ""), true, false, Math.floor(Date.now() / 1000) + 3600);
      expect(run.tried).toEqual(["list"]);
      expect(run.failures).not.toContain("list-time-over");
      expect(run.navigations.some((path) => path.includes("#offer="))).toBe(true);
    });
  });

  it("HOLDS (kills M40): a waiting request older than ten minutes is not let go while the forced log read cannot reach the service", async () => {
    const w = listWorld("acct_owner", Date.now());
    const first = await w.device({ label: "Phone" });
    await first.list.sync();
    const desk = await addListPc(w, first, "Desk");
    const second = await w.device({ label: "Tablet" });
    await second.list.sync();
    const newcomer = { key: (await second.keys()).key, label: "Tablet", os: "android" as const };
    w.fake.tamperList(w.held().id, { headMoved: true });
    expect(await allowDevice(first.list, newcomer, noWait)).toMatchObject({ allowed: false, why: "busy" });
    w.fake.untamperList(w.held().id);
    w.clock.now += 11 * 60_000;
    first.wire.answer = (request) => new URL(request.url).pathname.startsWith("/v2/lists") ? new Response(null, { status: 503 }) : null;
    expect(await removeListPc(first.list, desk.endpoint, noWait)).toMatchObject({ removed: false, why: "waiting" });
    expect(await first.list.waiting()).toMatchObject({ for: `allow:${newcomer.key}` });
  });

  it("HOLDS (kills M56): the Remove of one PC never sends the request kept for the Remove of another", async () => {
    const w = listWorld("acct_owner", Date.now());
    const first = await w.device({ label: "Phone" });
    await first.list.sync();
    const desk = await addListPc(w, first, "Desk");
    const laptop = await addListPc(w, first, "Laptop");
    w.fake.tamperList(w.held().id, { headMoved: true });
    expect(await removeListPc(first.list, desk.endpoint, noWait)).toMatchObject({ removed: false, why: "busy" });
    w.fake.untamperList(w.held().id);
    w.clock.now += 60_000;
    const outcome = await removeListPc(first.list, laptop.endpoint, noWait);
    const holds = (await first.list.sync()).pcs.map((pc) => pc.endpoint);
    expect(outcome.removed && holds.includes(laptop.endpoint)).toBe(false);
    expect(holds).toContain(desk.endpoint);
  });
});
