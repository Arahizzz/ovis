import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, createElement } from "react";
import { listView } from "../../shared/account-list.ts";
import { readJoinLine } from "../../shared/account-list-join.ts";
import { FakeAccountService, WEB_REDIRECT } from "../../shared/account-service-fake.ts";
import { exportPublicKey, generateKeyPair } from "../../shared/relay-e2ee.ts";
import { ACCOUNT_FEATURE, RELAY_PROTOCOL } from "../../shared/relay-mux.ts";
import type { RelayOffer } from "../../shared/relay-offer.ts";
import { deriveServerId } from "../../shared/relay-server-proof.ts";
import { accountList, type AccountList } from "../lib/account/accountList.ts";
import { askingPc, pcComparing, postPcKeys, type AskingPc } from "../lib/account/accountList.test-helpers.ts";
import { postedPcs, type PostedPc } from "../lib/account/listAdd.ts";
import { makeInvite } from "../lib/account/listInvite.ts";
import { deviceListKeys } from "../lib/account/listKeys.ts";
import { memoryListLock, memoryListStore, type ListStore } from "../lib/account/listStore.ts";
import { ACCOUNT_PCS_CHANGED_EVENT } from "../lib/account/myPcs.ts";
import { setPageAccountList } from "../lib/account/pageList.ts";
import { readSeenPcs } from "../lib/account/seenPcs.ts";
import { AccountService } from "../lib/account/service.ts";
import { beginSignIn, finishSignIn, signInReturn } from "../lib/account/signin.ts";
import { memoryAccountStore, memoryLock, newKey, type AccountStore } from "../lib/account/store.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { createAccountController } from "../lib/relay/accountController.ts";
import type { RelayDevice, ShellDeviceStore } from "../lib/relay/device.ts";
import { RelayTransport } from "../lib/relay/transport.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { withProperties } from "../lib/test-helpers.ts";
import { AddPcByNumber } from "./AddPcByNumber.tsx";
import { UnconfirmedPcNotices } from "./UnconfirmedPcNotices.tsx";

const ORIGIN = "https://account.ovis.sh";
const ACCOUNT = "acct_owner";

let page: Page;
let now = Date.now();
let fake: FakeAccountService;
let store: AccountStore;
let service: AccountService;
let changes = 0;

const textOf = (node: Element): string => node.textContent ?? "";
const buttonNodes = () => [...page.container.querySelectorAll("button")];
const buttons = (): string[] => buttonNodes().map((node) => textOf(node).trim());
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const press = async (label: string): Promise<void> => {
  const found = buttonNodes().filter((node) => textOf(node).trim() === label);
  if (found.length !== 1) throw new Error(`${found.length} buttons say ${label}`);
  await act(async () => { found[0]?.click(); });
  await settle();
};
const text = (): string => textOf(page.one('[data-testid="add-pc-number"]'));
/** Settles once `holds`, looking every 10 ms for two seconds at most: a wait for the PC runs on the real clock. */
const until = async (holds: () => boolean): Promise<void> => {
  for (let looks = 0; looks < 200 && !holds(); looks++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
};
const digitsShown = (): string => textOf(page.one('[class="relay-shell-digits"]')).replaceAll(" ", "");

beforeEach(() => {
  page = openPage("https://app.ovis.sh/");
  page.window.addEventListener(ACCOUNT_PCS_CHANGED_EVENT, () => { changes++; });
  page.mirrorGlobals(["Event", "CustomEvent", "HTMLElement", "Element", "Node", "localStorage", "sessionStorage"]);
  Object.defineProperty(page.window.document, "visibilityState", { configurable: true, value: "visible" });
  Object.defineProperty(page.window.navigator, "clipboard", { configurable: true, value: { writeText: async () => {} } });
  now = Date.now();
  fake = new FakeAccountService(() => now);
  fake.opensAll = true;
  fake.listAccounts = "*";
  fake.signInAs("github", ACCOUNT);
  store = memoryAccountStore();
  service = new AccountService({ store, fetch: fake.fetch, lock: memoryLock(), now: () => now });
  changes = 0;
});

afterEach(async () => {
  setPageAccountList(null);
  await page.close();
});

/**
 * This device is in its account's list, and a PC the account lists already (an own sign-in listed it, before the
 * account had a list) posted its keys and its card for that list.
 */
async function listedPc(): Promise<{ pc: AskingPc; play: ReturnType<typeof pcComparing>; list: AccountList; post: PostedPc; admits: () => number; opened: () => number; held: () => NonNullable<ReturnType<FakeAccountService["accountList"]>> }> {
  const start = await beginSignIn("github", { store, service: ORIGIN, redirectUri: WEB_REDIRECT });
  const returned = signInReturn(new URL((await fake.fetch(start)).headers.get("location") ?? "").hash);
  if (returned === null) throw new Error("no sign-in came back");
  await finishSignIn(returned, { store, fetch: fake.fetch });
  const session = (await store.get("session"))!;
  const made = await newKey();
  await store.set("signin_key", { account: ACCOUNT, sign_in_id: session.sign_in_id!, key: made, no: fake.registerSessionKey(session.access_token, made.public_spki, "Phone") });
  const pc = await askingPc();
  let play: ReturnType<typeof pcComparing> | undefined;
  // every comparison this device opened: an attempt with no reveal
  let opened = 0;
  // the PC answers as soon as the account service holds this device's commitment
  const service = new AccountService({ store, lock: memoryLock(), fetch: async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method === "POST" && new URL(request.url).pathname.endsWith("/attempt") && (await request.clone().json() as { reveal?: string }).reveal === undefined) opened++;
    const answer = await fake.fetch(request.clone());
    if (request.method === "POST" && new URL(request.url).pathname.endsWith("/attempt")) await play?.answer();
    return answer;
  } });
  const list = accountList({ service, accountStore: store, listStore: memoryListStore(), lock: memoryListLock(), genesis: () => "always", durable: async () => true, names: () => ({ label: "Phone", os: "ios" }) });
  await list.sync();
  const held = () => fake.accountList(ACCOUNT)!;
  await postPcKeys(fake.fetch, ORIGIN, fake.issueToken(ACCOUNT), pc, held().id);
  play = pcComparing({ fake, origin: ORIGIN } as unknown as Parameters<typeof pcComparing>[0], pc, held().id);
  const post = (await postedPcs(list)).find((each) => each.server_id === pc.server_id);
  if (post === undefined) throw new Error("the PC's post was not read");
  return { pc, play, list, post, held, opened: () => opened, admits: () => fake.requests.filter((line) => line === `POST /v1/pcs/${pc.server_id}/admit`).length };
}

async function mount(list: AccountList, post: PostedPc, more: { waitMs?: number; now?: () => number } = {}): Promise<{ closed: () => number; added: () => number }> {
  let closed = 0, added = 0;
  await page.render(createElement(SettingsProvider, { children: createElement(AddPcByNumber, { list, account: ACCOUNT, post, name: "Desk", onClose: () => { closed++; }, onAdded: () => { added++; }, ...more }) }));
  await settle();
  return { closed: () => closed, added: () => added };
}

describe("a PC the account names that its signed list does not hold yet", () => {
  it("shows the number the PC shows, and signs the PC into the list at Add, with no admission asked for", async () => {
    const { pc, play, list, post, held, admits } = await listedPc();
    const told = await mount(list, post);
    expect(await play.digits()).toBe(digitsShown());
    expect(text()).toContain("Add this PC to your account?");
    expect(text()).toContain("Desk");
    expect(text()).toContain("Check that the PC shows this number and confirm it there, then Add");
    expect(buttons()).toEqual(["Cancel", "Not the same", "Add"]);
    // nothing is signed before the press
    expect(held().entries.length).toBe(1);
    await press("Add");
    expect([admits(), held().entries.length, told.added(), changes]).toEqual([0, 2, 1, 1]);
    expect(list.view().pcs.map((row) => [row.endpoint, row.name?.label])).toEqual([[pc.endpoint, "Desk"]]);
    // a number was compared on both screens: this device's own record of its PCs says that it added this one
    await settle();
    expect(readSeenPcs(ACCOUNT).pcs[pc.endpoint]).toEqual({ how: "added" });
  });

  it("keeps the number the PC confirmed when Add for that PC is pressed again or its post is read again: no second comparison, and Add then places the entry", async () => {
    // the order of the real presses: Add on the PC's row (the number shows), yes at the PC, then Add on the row again (as
    // Manage account's row button and My PCs' row each set the card again) or a read of the posts hands an equal post
    const { pc, play, list, post, held, opened } = await listedPc();
    const told = await mount(list, post);
    const digits = await play.digits();
    if (digits === null || digits === "mismatch") throw new Error("the PC shows no number");
    expect(digitsShown()).toBe(digits);
    expect(opened()).toBe(1);
    // the PC said yes to that number: it answers no new comparison from now on
    play.answer = async () => false;
    await page.render(createElement(SettingsProvider, { children: createElement(AddPcByNumber, { list, account: ACCOUNT, post: { ...post }, name: "Desk", onClose: () => {}, onAdded: () => {} }) }));
    await settle();
    expect([opened(), digitsShown()]).toEqual([1, digits]);
    expect(text()).not.toContain("Waiting for the PC");
    await press("Add");
    expect(held().entries.length).toBe(2);
    expect(list.view().pcs.map((row) => row.endpoint)).toEqual([pc.endpoint]);
    expect(told.closed()).toBe(0);
  });

  it("closes at Cancel while the number is shown, and adds nothing", async () => {
    const { list, post, held } = await listedPc();
    const told = await mount(list, post);
    expect([...page.container.querySelectorAll('[class="relay-shell-digits"]')]).toHaveLength(1);
    await press("Cancel");
    expect([told.closed(), told.added(), held().entries.length]).toEqual([1, 0, 1]);
  });

  it("adds nothing where the person says the numbers are not the same, and offers no other try", async () => {
    const { list, post, held } = await listedPc();
    const told = await mount(list, post);
    await press("Not the same");
    expect(text()).toContain("The numbers did not match. This PC was not added.");
    expect(buttons()).toEqual(["Close"]);
    expect([...page.container.querySelectorAll('[class="relay-shell-digits"]')]).toEqual([]);
    await press("Close");
    expect([held().entries.length, told.added(), told.closed()]).toEqual([1, 0, 1]);
    expect(readSeenPcs(ACCOUNT).pcs).toEqual({});
  });

  it("says so where the PC does not answer, shows no number, and asks again at Try again", async () => {
    const { play, list, post, held } = await listedPc();
    const answer = play.answer;
    play.answer = async () => false;
    await mount(list, post, { waitMs: 100 });
    await until(() => text().includes("The PC did not answer"));
    expect(text()).toContain("The PC did not answer. Start again on the PC.");
    expect([...page.container.querySelectorAll('[class="relay-shell-digits"]')]).toEqual([]);
    expect(buttons()).toEqual(["Close", "Try again"]);
    play.answer = answer;
    await press("Try again");
    await until(() => [...page.container.querySelectorAll('[class="relay-shell-digits"]')].length > 0);
    expect(await play.digits()).toBe(digitsShown());
    expect(held().entries.length).toBe(1);
  });

  it("writes the added record before the dialog says it is done: never while another tab holds the record", async () => {
    const { pc, list, post } = await listedPc();
    const locks = Promise.withResolvers<void>();
    await withProperties(page.window.navigator, { locks: { request: async (_name: string, work: () => Promise<void>) => { await locks.promise; return work(); } } }, async () => {
      try {
        const told = await mount(list, post);
        const add = buttonNodes().find((node) => textOf(node).trim() === "Add");
        if (!add) throw new Error("No Add button");
        await act(async () => { add.click(); });
        await settle();
        expect([list.view().pcs.map((row) => row.endpoint), told.added()]).toEqual([[pc.endpoint], 0]);
        locks.resolve();
        await settle();
        expect([told.added(), readSeenPcs(ACCOUNT).pcs[pc.endpoint]]).toEqual([1, { how: "added" }]);
      } finally { locks.resolve(); }
    });
  });

  it("asks for three numbers at most: after the third, no Try again", async () => {
    const { play, list, post, held, opened } = await listedPc();
    play.answer = async () => false;
    await mount(list, post, { waitMs: 100 });
    for (let more = 0; more < 2; more++) {
      await until(() => buttons().includes("Try again"));
      expect(buttons()).toEqual(["Close", "Try again"]);
      await press("Try again");
    }
    await until(() => text().includes("Too many tries"));
    expect(text()).toContain("Too many tries for this PC. Start again on the PC in a few minutes.");
    expect(buttons()).toEqual(["Close"]);
    expect([opened(), held().entries.length]).toEqual([3, 1]);
  });

  it("adds nothing at a press after the number ran out, whatever the timer did not draw yet", async () => {
    const { list, post, held } = await listedPc();
    let clock = Date.now();
    await mount(list, post, { now: () => clock });
    expect(buttons()).toEqual(["Cancel", "Not the same", "Add"]);
    clock += 121_000;
    await press("Add");
    expect(text()).toContain("That number ran out. Press Add for a new one; if the PC already said the numbers match, start again on the PC.");
    expect([held().entries.length, readSeenPcs(ACCOUNT).pcs]).toEqual([1, {}]);
  });
});

describe("P12 review: UnconfirmedPcNotices, swapped keys and QR code guards", () => {
  const waitUntil = async (done: () => boolean, what: string): Promise<void> => {
    const deadline = Date.now() + 10_000;
    for (await settle(); !done(); await settle()) if (Date.now() > deadline) throw new Error(`still not so after 10 s: ${what}`);
  };
  const cardsIdle = (): boolean => [...page.container.querySelectorAll("[data-unconfirmed-pc]")].every((card) => card.querySelectorAll("button:disabled").length === 0);
  const pressWhere = async (find: (node: HTMLButtonElement) => boolean): Promise<void> => {
    const found = buttonNodes().filter(find);
    if (found.length !== 1) throw new Error(`${found.length} buttons match`);
    await act(async () => { found[0]!.click(); });
    await waitUntil(cardsIdle, "the card's press is done");
  };
  const pressCard = (label: string): Promise<void> => pressWhere((node) => textOf(node).trim() === label);
  const bodyText = (): string => page.container.textContent ?? "";
  const cardsFor = (serverId: string): number => page.container.querySelectorAll(`[data-unconfirmed-pc="${serverId}"]`).length;
  const focus = async (): Promise<void> => { await act(async () => { page.window.dispatchEvent(new page.window.Event("focus")); }); await settle(); };
  const admitsOf = (pc: AskingPc): number => fake.requests.filter((line) => line === `POST /v1/pcs/${pc.server_id}/admit`).length;

  async function signInAndRegister(): Promise<void> {
    fake.signInAs("github", ACCOUNT);
    const start = await beginSignIn("github", { store, service: ORIGIN, redirectUri: WEB_REDIRECT, now: () => now });
    const returned = signInReturn(new URL((await fake.fetch(start)).headers.get("location") ?? "").hash);
    if (returned === null) throw new Error("no sign-in came back");
    await finishSignIn(returned, { store, fetch: fake.fetch, now: () => now });
    const session = (await store.get("session"))!;
    const made = await newKey();
    await store.set("signin_key", { account: ACCOUNT, sign_in_id: session.sign_in_id!, key: made, no: fake.registerSessionKey(session.access_token, made.public_spki, "Phone") });
  }
  const pageList = (listStore: ListStore, svc: AccountService = service): AccountList => accountList({
    service: svc, accountStore: store, listStore, lock: memoryListLock(), now: () => now, genesis: () => "always", durable: async () => true, names: () => ({ label: "Phone", os: "ios" }),
  });
  async function mountCard(): Promise<void> {
    await page.render(null);
    await page.render(createElement(SettingsProvider, { children: createElement(UnconfirmedPcNotices, { service, now: () => now }) }));
    await settle();
  }
  function swappedKey(list: AccountList, swap: { on: boolean }, key: string): AccountList {
    return new Proxy(list, {
      get(target, prop) {
        if (prop === "writer") return (options?: { readonly self?: boolean }) => { const own = target.writer(options); return own === null || !swap.on ? own : { ...own, keys: { ...own.keys, key } }; };
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
  }
  async function listAccount(lies: { entries?: () => Response | null; deferPost?: true; ownListed?: true } = {}) {
    await signInAndRegister();
    const pc = await askingPc();
    let play: ReturnType<typeof pcComparing> | undefined;
    const carried: { value: Record<string, string> | null } = { value: null };
    service = new AccountService({ store, lock: memoryLock(), now: () => now, fetch: async (input: Request | string | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (request.method === "POST" && path.endsWith("/entries")) { const said = lies.entries?.(); if (said) return said; }
      const answer = await fake.fetch(request.clone());
      if (request.method === "POST" && path.endsWith("/attempt")) await play?.answer();
      if (carried.value !== null && request.method === "GET" && path.endsWith("/posts") && answer.ok) {
        const body = await answer.json() as { posts: Record<string, unknown>[] };
        return Response.json({ ...body, posts: body.posts.map((post) => post.endpoint === pc.endpoint ? { ...post, ...carried.value } : post) });
      }
      return answer;
    } });
    const list = pageList(memoryListStore());
    await list.sync();
    setPageAccountList(list);
    const held = () => fake.accountList(ACCOUNT)!;
    const postNow = async (): Promise<void> => { await postPcKeys(fake.fetch, ORIGIN, lies.ownListed ? fake.issueToken(ACCOUNT) : fake.issueToken(ACCOUNT, { device: true }), pc, held().id); };
    if (lies.deferPost !== true) await postNow();
    play = pcComparing({ fake, origin: ORIGIN } as unknown as Parameters<typeof pcComparing>[0], pc, held().id);
    return { pc, list, held, carried, postNow };
  }

  it("P12-F1: a device that holds its account's list, on a reload before its first read, admits no PC by the directory alone", async () => {
    await signInAndRegister();
    const lists = memoryListStore();
    await pageList(lists).sync();
    const pc = await askingPc();
    await postPcKeys(fake.fetch, ORIGIN, fake.issueToken(ACCOUNT, { device: true }), pc, fake.accountList(ACCOUNT)!.id);
    const reloaded = pageList(lists);
    expect(await reloaded.follows(ACCOUNT)).toBe(true);
    setPageAccountList(reloaded);
    await mountCard();
    await pressCard("Add");
    expect([admitsOf(pc), fake.accountList(ACCOUNT)!.entries.length]).toEqual([0, 1]);
    expect(bodyText()).not.toContain("New PC added to your account");
  });

  it("P12-F1b: a device of a list account waiting to be let in (`not_in`) admits no PC by the directory alone", async () => {
    await signInAndRegister();
    await pageList(memoryListStore()).sync();
    const id = fake.accountList(ACCOUNT)!.id;
    store = memoryAccountStore();
    service = new AccountService({ store, fetch: fake.fetch, lock: memoryLock(), now: () => now });
    await signInAndRegister();
    const second = pageList(memoryListStore());
    await second.sync();
    expect([second.view().account, second.view().status.at]).toEqual([ACCOUNT, "not_in"]);
    setPageAccountList(second);
    const pc = await askingPc();
    await postPcKeys(fake.fetch, ORIGIN, fake.issueToken(ACCOUNT, { device: true }), pc, id);
    await mountCard();
    await pressCard("Add");
    expect([admitsOf(pc), fake.accountList(ACCOUNT)!.entries.length]).toEqual([0, 1]);
    expect(bodyText()).not.toContain("New PC added to your account");
  });

  it("P12-F3: a card whose admission passed and whose entry the list did not take stays until the PC is in the list", async () => {
    let stopped = false;
    const { pc, list, held } = await listAccount({ entries: () => stopped ? Response.json({ error: { code: "list_stopped", message: "stopped" } }, { status: 503 }) : null });
    await mountCard();
    await pressCard("Add");
    stopped = true;
    await pressCard("Add");
    expect(bodyText()).toContain("The account service cannot change the list right now.");
    expect([admitsOf(pc), held().entries.length, list.view().pcs.length]).toEqual([1, 1, 0]);
    await focus();
    expect(cardsFor(pc.server_id)).toBe(1);
  });

  it("P12-F9: the number Add writes its `added` record before the card goes, as the invited Add does", async () => {
    const { pc, list } = await listAccount();
    const locks = Promise.withResolvers<void>();
    await withProperties(page.window.navigator, { locks: { request: async (_name: string, work: () => Promise<void>) => { await locks.promise; return work(); } } }, async () => {
      try {
        await mountCard();
        await pressCard("Add");
        const add = buttonNodes().find((node) => textOf(node).trim() === "Add")!;
        await act(async () => { add.click(); });
        await waitUntil(() => list.view().pcs.length > 0, "the PC is in the list");
        expect(list.view().pcs.map((row) => row.endpoint)).toEqual([pc.endpoint]);
        expect(cardsFor(pc.server_id)).toBe(1);
      } finally { locks.resolve(); }
    });
  });

  it("P12b-F6: the plain invite a PC joined with does not stay open after that PC was added by number", async () => {
    const { pc, list, held, carried } = await listAccount();
    const made = await makeInvite(list, { auto: false });
    if (!made.made) throw new Error(`no invite was made: ${made.why}`);
    await mountCard();
    const line = await readJoinLine(made.invite.line, { service: ORIGIN, followsLists: true });
    carried.value = { invite: made.invite.key, invite_proof: await line.signLineProof({ server_id: pc.server_id, card: pc }) };
    await pressCard("Add");
    if (bodyText().includes("Check that the PC shows this number")) await pressCard("Add");
    expect(list.view().pcs.map((row) => row.endpoint)).toEqual([pc.endpoint]);
    expect(listView(held().state).invites.map((row) => row.refusal)).not.toEqual([null]);
  });

  it("M60: a device whose copy of the list does not read says it cannot change the list, and admits nothing", async () => {
    await signInAndRegister();
    const lists = memoryListStore();
    await pageList(lists).sync();
    const id = fake.accountList(ACCOUNT)!.id;
    await lists.set("copy", ACCOUNT, "not a copy of a list");
    const damaged = pageList(lists);
    await damaged.sync();
    expect(damaged.view().status.at).toBe("damaged");
    setPageAccountList(damaged);
    const pc = await askingPc();
    await postPcKeys(fake.fetch, ORIGIN, fake.issueToken(ACCOUNT, { device: true }), pc, id);
    await mountCard();
    await pressCard("Add");
    expect(bodyText()).toContain("This device cannot change your account's list right now.");
    expect(admitsOf(pc)).toBe(0);
  });

  it("M65: the card's Add beside a number signs nothing where the member key is not the one the number was worked out with", async () => {
    const { pc, list, held } = await listAccount();
    const swap = { on: true };
    const stranger = (await deviceListKeys(memoryAccountStore())).key;
    setPageAccountList(swappedKey(list, swap, stranger));
    await mountCard();
    await pressCard("Add");
    expect(bodyText()).toContain("Check that the PC shows this number");
    swap.on = false;
    await pressCard("Add");
    expect([admitsOf(pc), held().entries.length]).toEqual([0, 1]);
  });

  it("M82: the Settings Add beside a number signs nothing where the member key is not the one the number was worked out with", async () => {
    const { pc, list, held } = await listAccount({ ownListed: true });
    const swap = { on: true };
    const stranger = (await deviceListKeys(memoryAccountStore())).key;
    const swapped = swappedKey(list, swap, stranger);
    const [post] = await postedPcs(swapped);
    if (post === undefined) throw new Error("no post");
    await page.render(createElement(SettingsProvider, { children: createElement(AddPcByNumber, { list: swapped, account: ACCOUNT, post, name: "PC", now: () => now, onClose: () => {}, onAdded: () => {} }) }));
    await until(() => page.container.querySelectorAll('[class="relay-shell-digits"]').length > 0);
    swap.on = false;
    await pressWhere((node) => textOf(node).trim() === "Add" && node.className === "btn btn-primary");
    expect(held().entries.length).toBe(1);
    expect(list.view().pcs.map((row) => row.endpoint)).not.toContain(pc.endpoint);
  });

  it("M70: the card is drawn again at the invite's end by its own timer, with no focus or list change", async () => {
    const { pc, list, carried, postNow } = await listAccount({ deferPost: true });
    const made = await makeInvite(list, { auto: false });
    if (!made.made) throw new Error(`no invite was made: ${made.why}`);
    now = (made.invite.exp - 60) * 1000;
    await postNow();
    const line = await readJoinLine(made.invite.line, { service: ORIGIN, followsLists: true });
    carried.value = { invite: made.invite.key, invite_proof: await line.signLineProof({ server_id: pc.server_id, card: pc }) };
    now = made.invite.exp * 1000 - 10;
    await mountCard();
    const title = (): string => textOf(page.one("[data-unconfirmed-pc]").querySelectorAll("span")[1]!);
    expect(title()).toBe("Add this PC to your account? (joined with your invite)");
    now = (made.invite.exp + 5) * 1000;
    const deadline = Date.now() + 5_000;
    while (title() !== "Add this PC to your account?" && Date.now() < deadline) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(title()).toBe("Add this PC to your account?");
  });

  it("M71: an account with no list: a press after the request's ten minutes admits nothing", async () => {
    await signInAndRegister();
    const pc = await askingPc();
    const token = fake.issueToken(ACCOUNT, { device: true });
    await fake.fetch(`${ORIGIN}/v1/pcs/${pc.server_id}`, { method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ label: "PC", public_key: pc.endpoint, relay: "wss://relay.test" }) });
    await mountCard();
    expect(bodyText()).toContain("Add this PC to your account?");
    now += 11 * 60_000;
    await pressCard("Add");
    expect(admitsOf(pc)).toBe(0);
    expect(fake.accountList(ACCOUNT)).toBeNull();
  });

  it("M101: a fresh pairing with a code that carries no account mark names no list to the PC and signs no entry", async () => {
    Object.defineProperties(page.window.navigator, {
      userAgent: { configurable: true, value: "Mozilla/5.0 (X11; Linux x86_64)" },
      maxTouchPoints: { configurable: true, value: 0 },
    });
    const identity = generateKeyPair();
    const offer: RelayOffer = { v: 1, server_id: deriveServerId(identity.publicKey), server_public_key: exportPublicKey(identity.publicKey), relay: "wss://relay.invalid" };
    const accountStore = memoryAccountStore();
    const svcFake = new FakeAccountService();
    svcFake.opensAll = true;
    svcFake.listAccounts = "*";
    const token = svcFake.issueToken("account");
    await accountStore.set("session", { service: "https://account.invalid", account: "account", provider: "github", access_token: token, refresh_token: "test", expires_at: Date.now() + 3_600_000, sign_in_id: "this-sign-in", signed_in_at: Date.now() });
    const registered = await newKey();
    await accountStore.set("signin_key", { account: "account", sign_in_id: "this-sign-in", key: registered, no: svcFake.registerSessionKey(token, registered.public_spki, "Phone") });
    const list = accountList({ service: new AccountService({ store: accountStore, fetch: svcFake.fetch, lock: memoryLock() }), accountStore, listStore: memoryListStore(), lock: memoryListLock(), genesis: () => "always", durable: async () => true, names: () => ({ label: "Phone", os: "ios" }) });
    await list.sync();
    expect(list.writer()).not.toBeNull();
    const own = await memoryAccountStore().key();
    const devices = new Map<string, RelayDevice>([[offer.server_id, { ...offer, device_id: "12".repeat(8), private_key: own.private_key, public_spki: own.public_spki, label: "Phone" }]]);
    const devStore: ShellDeviceStore = {
      get: async (id) => devices.get(id), list: async () => [...devices.values()], remove: async (id) => { devices.delete(id); },
      removeRow: async (id, row) => { if (devices.get(id)?.device_id !== row) return false; devices.delete(id); return true; },
      update: async (id, change, source) => { source?.assert(devices.get(source.serverId)); const next = change(devices.get(id)); devices.set(id, next); return next; },
    };
    let namings = 0;
    let linked = false;
    class Paired extends RelayTransport {
      override get server() { return { version: "1.0.0", relayProtocol: RELAY_PROTOCOL, features: [ACCOUNT_FEATURE] }; }
      override async renew() {}
      override async fetch(path: string) {
        switch (path) {
          case "/api/account/status": return Response.json({ account: linked ? "account" : null, unlinked: [], removals: [], enrolling: false });
          case "/api/account/list/named": namings += 1; return Response.json({ error: { code: "not_found" } }, { status: 404 });
          case "/api/account/link": linked = true; return Response.json({});
          case "/api/account/enroll": return Response.json({ results: [] });
          case "/api/account/introduction": return Response.json({ pcs: [] });
          default: return Response.json({ error: { code: "not_found" } }, { status: 404 });
        }
      }
    }
    const opened: RelayTransport[] = [];
    const open = async () => { const transport = new Paired(offer); opened.push(transport); return transport; };
    const controller = createAccountController({
      container: Object.create(null), entryUrl: "https://app.ovis.invalid", renderApp: () => { throw new TypeError("No app here"); },
      store: devStore, accountStore, accountService: "https://account.invalid", accountProviders: ["github"], open, accountList: list,
      accountFetch: async (input, init) => svcFake.fetch(input, init),
    }, { active: () => false, changed: async () => {}, outdated: () => new Set() });
    try {
      const consent = (await accountStore.get("session"))!;
      await controller.prepare({ ...offer, code: "123456" }, new AbortController().signal, consent);
      await controller.enroll(await open(), offer.server_id, true, false, { consent }).catch(() => undefined);
      expect(namings).toBe(0);
      expect(svcFake.accountList("account")!.entries.length).toBe(1);
    } finally {
      for (const transport of opened) transport.close();
    }
  });
});
