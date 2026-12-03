import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { act, createElement } from "react";
import type { PairedDevice } from "../../shared/protocol.ts";
import type { AccountList, AccountListView } from "../lib/account/accountList.ts";
import * as Leave from "../lib/account/leave.ts";
import { setPageAccountList } from "../lib/account/pageList.ts";
import * as Service from "../lib/account/service.ts";
import * as Store from "../lib/account/store.ts";
import * as Api from "../lib/api.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import * as Relay from "../lib/relay.ts";
import { SettingsProvider } from "../lib/settings.ts";
import * as UseRelay from "../lib/useRelay.ts";

const MY_KEY = "my-key";
const LIST = "5c".repeat(32);
const NOW = Date.now();
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
const device = (id: string, extra: Partial<PairedDevice> = {}): PairedDevice => ({ id, label: id, role: "drive", created_at: "", last_seen_at: "", current: false, ...extra });
const listPc = (n: string, label: string, how: "added" | "carried" = "added", allows = how === "added") =>
  ({ endpoint: n.repeat(64), server_id: n.repeat(32), how, allows, name: { label, os: null }, seq: 1, by: null, new_at: null });
const unconfirmedPc = (ageMinutes: number, listing_id?: string) =>
  ({ server_id: "c".repeat(32), label: "Stranger", public_key: null, relay: null, added_at: ago(ageMinutes), last_seen_at: null, unconfirmed: true, ...(listing_id ? { listing_id } : {}) }) as Service.DirectoryPc;

let devices: PairedDevice[] = [];
let pcs: Service.DirectoryPc[] = [];
let waiting: Service.DirectoryPc[] = [];
let own = true;
const calls: string[] = [];
let deleteFails = false;
let refuseStale = false;
let readsFail = false;
let deviceReads = 0;
let posted: { server_id: string; endpoint?: string; key?: string }[] | Error = [];
let postsReading: () => void = () => {};
let inShell = false;
const SESSION = { account: "acct", provider: "github", service: "https://account.example", sign_in_id: "s", access_token: "a", refresh_token: "r", expires_at: NOW + 3_600_000 };

await mock.module("../lib/api.ts", () => ({ ...Api, fetchDevices: async () => { deviceReads++; if (readsFail) throw new Error("503 from the PC"); return devices; } }));
await mock.module("../lib/account/leave.ts", () => ({ ...Leave, removeFromAccount: async (options: { key: string }) => { calls.push(`disconnect ${options.key}`); return { remove: {}, unconfirmed: [], queued: [] }; } }));
await mock.module("../lib/account/store.ts", () => ({ ...Store, indexedAccountStore: { ...Store.indexedAccountStore, key: async () => ({ public_spki: MY_KEY }), get: async (name: string) => name === "session" ? SESSION : undefined } }));
class FakeService {
  async listPcs() { if (readsFail) throw new Error("503 from the service"); return pcs; }
  async ownSignIn() { return own; }
  async listUnconfirmedPcs() { return waiting; }
  async session() { return { account: "acct" }; }
  forSignIn(signIn: { sign_in_id?: string }) {
    return {
      deletePc: async (id: string, listing?: string) => {
        if (deleteFails) throw new Error("502 from the service");
        if (refuseStale && signIn.sign_in_id !== "fresh") throw new Service.AccountServiceError(403, "reauth_required", "Sign in again first");
        calls.push(`remove ${id}${listing === undefined ? "" : ` listing ${listing}`}`);
      },
    };
  }
}
await mock.module("../lib/account/service.ts", () => ({ ...Service, AccountService: FakeService }));
await mock.module("../lib/account/listRemove.ts", () => ({ removeListPc: async (_list: unknown, endpoint: string, options: { expect?: { account: string; list: string; key?: string } }) => { calls.push(`list-remove ${endpoint} for ${options.expect?.account} ${options.expect?.list}${options.expect?.key === undefined ? "" : ` ${options.expect.key}`}`); return { removed: true }; } }));
const ListAdd = await import("../lib/account/listAdd.ts");
await mock.module("../lib/account/listAdd.ts", () => ({ ...ListAdd, postedPcs: async () => { postsReading(); if (posted instanceof Error) throw posted; return posted; } }));
await mock.module("./AddPcByNumber.tsx", () => ({ AddPcByNumber: (props: { post: { server_id: string }; name: string; account: string; keys?: boolean; onAdded: () => void }) =>
  createElement("div", { "data-testid": "add-pc-number", "data-post": props.post.server_id, "data-name": props.name, "data-account": props.account, "data-keys": props.keys === true ? "yes" : "no", onClick: props.onAdded }) }));
await mock.module("../lib/useRelay.ts", () => ({ ...UseRelay, inRelayShell: () => inShell }));
await mock.module("../lib/relay.ts", () => ({ ...Relay, loadRelayShell: async () => ({ forgetSavedPc: async (id: string) => { calls.push(`forget pairing ${id}`); } }) }));

const { AccountManageLists } = await import("./AccountManage.tsx");
const { HostedAccountGroup } = await import("./AccountHead.tsx");
const { RelayShell } = await import("./RelayShell.tsx");
const { keepShellAccount } = await import("../lib/account/hostedSignIn.ts");

const textOf = (node: Element): string => node.textContent ?? "";
type ShellAccount = NonNullable<Parameters<typeof keepShellAccount>[0]>;
const setShellAccount = (overrides: Partial<ShellAccount> = {}) => keepShellAccount({
  signOut() {}, signOutEverywhere: async () => null, leave: async () => ({ left: true, message: null }), deleteAccount: async () => null, ...overrides,
});

function mockAccountList(opts: {
  pcs?: AccountListView["pcs"];
  devices?: AccountListView["devices"];
  head?: number;
  state?: () => unknown;
  canWrite?: () => boolean;
} = {}) {
  let view: AccountListView = {
    account: "acct", reached: true,
    status: { at: "following", list: LIST, standing: "in", head: opts.head ?? 2, read_at: 1, trouble: null },
    devices: opts.devices ?? [], pcs: opts.pcs ?? [],
  };
  const heard: (() => void)[] = [];
  const defaultState = { signers: {}, devices: {}, pcs: {}, invites: {} };
  setPageAccountList({
    view: () => view,
    subscribe: (listener: () => void) => { heard.push(listener); return () => {}; },
    writer: () => (opts.canWrite ? opts.canWrite() : true) ? { account: "acct", list: LIST, keys: { key: "member-key" }, state: opts.state ? opts.state() : defaultState } : null,
  } as unknown as AccountList);
  return {
    view: () => view,
    set: (next: AccountListView) => { view = next; },
    notify: () => act(async () => { for (const tell of heard) tell(); }),
  };
}

describe("Manage account's devices and PCs", () => {
  let page: Page;
  let warn: typeof console.warn;

  beforeEach(() => {
    warn = console.warn;
    console.warn = () => {};
    calls.length = 0;
    deleteFails = false;
    refuseStale = false;
    readsFail = false;
    deviceReads = 0;
    waiting = [];
    own = true;
    posted = [];
    postsReading = () => {};
    inShell = false;
    devices = [
      device("me", { current: true, account: "acct", account_key: MY_KEY, connection: { route: "relay", rtt_ms: 9 } as PairedDevice["connection"] }),
      device("Lost phone", { account: "acct", account_key: "phone-key" }),
      device("Other account", { account: "other", account_key: "x-key" }),
      device("Cookie browser"),
    ];
    pcs = [
      { server_id: "a".repeat(32), label: "Desk", public_key: null, relay: null, added_at: ago(60 * 24 * 300), last_seen_at: ago(2) },
      { server_id: "b".repeat(32), label: "Dead box", public_key: null, relay: null, added_at: ago(60), last_seen_at: ago(30) },
    ] as Service.DirectoryPc[];
    page = openPage("https://pc.example/");
    page.mirrorGlobals(["HTMLElement", "Event"]);
    Object.defineProperty(page.window, "requestAnimationFrame", { configurable: true, value: () => 1 });
    page.window.cancelAnimationFrame = () => {};
    page.window.innerWidth = 1440;
    page.window.innerHeight = 900;
  });

  afterEach(async () => {
    setPageAccountList(null);
    keepShellAccount(null);
    inShell = false;
    posted = [];
    postsReading = () => {};
    await page.close();
    console.warn = warn;
  });

  const body = () => document.body;
  const mount = async (props: { watching?: boolean; onLeave?: () => Promise<void> } = {}): Promise<HTMLElement> => {
    await page.render(createElement(SettingsProvider, { children: createElement(AccountManageLists, { account: "acct", watching: props.watching ?? false, ...(props.onLeave ? { onLeave: props.onLeave } : {}) }) }));
    return body();
  };
  const one = <E extends Element = HTMLElement,>(root: Element, selector: string): E => {
    const matches = root.querySelectorAll<E>(selector);
    if (matches.length !== 1) throw new Error(`Expected 1 element matching ${selector}, found ${matches.length}`);
    return matches[0]!;
  };
  const rows = (root: HTMLElement, list: string) => [...one(root, `[data-testid="${list}"]`).querySelectorAll("li")].map(textOf);
  const action = (root: HTMLElement, name: string) => one(root, `button[data-action="${name}"]`);
  const clickAction = (root: HTMLElement, name: string) => act(async () => { action(root, name).click(); });
  const dialog = (root: HTMLElement) => one(root, '[role="alertdialog"]');
  const pressConfirm = (root: HTMLElement, label: string) => act(async () => {
    const button = [...dialog(root).querySelectorAll("button")].find((node) => textOf(node) === label);
    if (!button) throw new Error(`Missing confirmation button: ${label}`);
    button.click();
  });
  const sheets = (root: HTMLElement) => [...root.querySelectorAll('div[data-testid="manage-account"]')];

  it("lists the account's other devices on this PC, one line each, and disconnects one after a single confirm", async () => {
    const root = await mount();
    expect(rows(root, "account-devices")).toEqual(["OfflineLost phoneDisconnect"]);
    await clickAction(root, "disconnect-device");
    expect(textOf(dialog(root))).toContain("Disconnect Lost phone?");
    expect(calls).toEqual([]);
    await pressConfirm(root, "Disconnect");
    expect(calls).toEqual(["disconnect phone-key"]);
    expect([...root.querySelectorAll('[role="alertdialog"]')]).toHaveLength(0);
  });

  it("lists a PC a sign-in code listed and no one added, whose card may be closed, and removes that listing after one confirm, forgetting no pairing", async () => {
    inShell = true;
    waiting = [unconfirmedPc(60 * 24, "l1")];
    const root = await mount();
    expect(rows(root, "account-pcs")).toEqual(["OnlineDesk", "OfflineDead boxRemove", "Stranger · Not added: listed with a sign-in codeRemove"]);
    await act(async () => { one(one(root, "[data-unconfirmed-pc-row]"), "button").click(); });
    expect(textOf(dialog(root))).toContain("Stranger was listed in your account with a sign-in code and never added.");
    await pressConfirm(root, "Remove");
    expect(calls).toEqual([`remove ${"c".repeat(32)} listing l1`]);
  });

  it("removes the listing it was asked for by the account service alone, even once the account's list holds that PC (another device added it meanwhile)", async () => {
    waiting = [unconfirmedPc(60, "l1")];
    const root = await mount();
    await act(async () => { one(one(root, "[data-unconfirmed-pc-row]"), "button").click(); });
    mockAccountList({ pcs: [listPc("c", "Stranger")] });
    await pressConfirm(root, "Remove");
    expect(calls).toEqual([`remove ${"c".repeat(32)} listing l1`]);
  });

  it("offers no Remove for a waiting PC the account service names no listing of, which only a removal of the whole PC could end", async () => {
    waiting = [unconfirmedPc(60)];
    const root = await mount();
    expect(rows(root, "account-pcs").at(-1)).toBe("Stranger · Not added: listed with a sign-in code");
  });

  it("lists no unconfirmed PC for a device code's sign-in, which removes none", async () => {
    own = false;
    waiting = [unconfirmedPc(5)];
    const root = await mount();
    expect(rows(root, "account-pcs")).toEqual(["OnlineDesk", "OfflineDead boxRemove"]);
  });

  it("offers Remove on an offline PC whatever its age, never on one heard from lately, and removes it after one confirm", async () => {
    const root = await mount();
    expect(rows(root, "account-pcs")).toEqual(["OnlineDesk", "OfflineDead boxRemove"]);
    await clickAction(root, "remove-pc");
    expect(textOf(dialog(root))).toContain("Remove Dead box from your account?");
    await pressConfirm(root, "Remove");
    expect(calls).toEqual([`remove ${"b".repeat(32)}`]);
  });

  it("on an account with a list, removes a PC by an entry of the list and keeps this device's own pairing with it; a PC with no way to it is removable, and the rows follow the list", async () => {
    const list = mockAccountList({ pcs: [listPc("c", "Laptop"), listPc("a", "Desk")] });
    inShell = true;
    pcs = [{ ...pcs[0]!, public_key: "a".repeat(64), relay: "wss://relay.example" }, pcs[1]!] as Service.DirectoryPc[];
    const root = await mount();
    expect(rows(root, "account-pcs")).toEqual(["OfflineLaptopRemove", "OnlineDeskRemove", "OfflineDead box · Not in your account's list yet · Add it from that PC (ovis add, or Add this PC to my account there); update an Ovis older than 0.5.10 firstRemove"]);
    const removes = () => [...root.querySelectorAll<HTMLButtonElement>('button[data-action="remove-pc"]')];
    await act(async () => { removes()[0]!.click(); });
    expect(textOf(dialog(root))).toContain("Remove Laptop from your account?");
    await pressConfirm(root, "Remove");
    expect(calls).toEqual([`list-remove ${"c".repeat(64)} for acct ${LIST} member-key`]);
    list.set({ ...list.view(), pcs: [] });
    await list.notify();
    expect(rows(root, "account-pcs").some((row) => row.includes("Laptop"))).toBe(false);
    calls.length = 0;
    await act(async () => { removes().at(-1)!.click(); });
    await pressConfirm(root, "Remove");
    expect(calls).toEqual([`remove ${"b".repeat(32)}`]);
  });

  it("offers Remove for a running PC the account's list holds, through the same confirm, which says it comes back only as a new PC", async () => {
    mockAccountList({ pcs: [listPc("a", "Desk")] });
    pcs = [{ ...pcs[0]!, public_key: "a".repeat(64), relay: "wss://relay.example" }] as Service.DirectoryPc[];
    const root = await mount();
    expect(rows(root, "account-pcs")).toEqual(["OnlineDeskRemove"]);
    await clickAction(root, "remove-pc");
    expect(textOf(dialog(root))).toContain("Remove Desk from your account?");
    expect(textOf(dialog(root))).toContain("Desk leaves your account's list on every device, and your account's devices no longer open it; a device paired with Desk itself still does. It comes back to your account only as a new PC, added again on Desk.");
    await pressConfirm(root, "Remove");
    expect(calls).toEqual([`list-remove ${"a".repeat(64)} for acct ${LIST} member-key`]);
  });

  it("a row drawn as the list's never leaves through the account service: with the list no longer followed at the press, nothing is removed, and it says why", async () => {
    const list = mockAccountList({ pcs: [listPc("a", "Desk")] });
    pcs = [{ ...pcs[0]!, public_key: "a".repeat(64), relay: "wss://relay.example" }] as Service.DirectoryPc[];
    const root = await mount();
    expect(rows(root, "account-pcs")).toEqual(["OnlineDeskRemove"]);
    list.set({ ...list.view(), status: { at: "damaged", why: "sum" } });
    await clickAction(root, "remove-pc");
    await pressConfirm(root, "Remove");
    expect(calls).toEqual([]);
    expect(textOf(one(dialog(root), '[role="alert"]'))).toBe("This device cannot use your account's list right now, so the PC was not removed. Try again in a moment.");
  });

  it("the question keeps the list row it was asked for: a PC another member put out meanwhile is not removed through the account service, and no pairing is forgotten", async () => {
    const list = mockAccountList({ pcs: [listPc("c", "Laptop")] });
    inShell = true;
    pcs = [{ ...pcs[1]!, server_id: "c".repeat(32), label: "Laptop", public_key: "c".repeat(64) }] as Service.DirectoryPc[];
    const root = await mount();
    await act(async () => { [...root.querySelectorAll<HTMLButtonElement>('button[data-action="remove-pc"]')][0]!.click(); });
    expect(textOf(dialog(root))).toContain("Remove Laptop from your account?");
    list.set({ ...list.view(), pcs: [] });
    await list.notify();
    await pressConfirm(root, "Remove");
    expect(calls).toEqual([`list-remove ${"c".repeat(64)} for acct ${LIST} member-key`]);
  });

  it("on a row the list does not hold yet, offers Add for a PC that posted its keys for the list and says to update one that did not", async () => {
    let writes = true;
    mockAccountList({ pcs: [listPc("a", "Desk")], canWrite: () => writes });
    pcs = [{ ...pcs[0]!, public_key: "a".repeat(64), relay: "wss://relay.example" }, pcs[1]!,
      { server_id: "d".repeat(32), label: "Old box", public_key: null, relay: null, added_at: ago(60), last_seen_at: ago(1) }] as Service.DirectoryPc[];
    posted = [{ server_id: "b".repeat(32) }];
    const root = await mount();
    expect(rows(root, "account-pcs")).toEqual(["OnlineDeskRemove", "OfflineDead box · Not in your account's list yetAddRemove", "OnlineOld box · Not in your account's list yet · Add it from that PC (ovis add, or Add this PC to my account there); update an Ovis older than 0.5.10 first"]);
    await clickAction(root, "add-pc");
    const number = one(root, '[data-testid="add-pc-number"]');
    expect([number.getAttribute("data-post"), number.getAttribute("data-name"), number.getAttribute("data-account")]).toEqual(["b".repeat(32), "Dead box", "acct"]);
    await act(async () => { number.click(); });
    expect([...root.querySelectorAll('[data-testid="add-pc-number"]')]).toEqual([]);
    await page.render(null);
    expect(rows(await mount({ watching: true }), "account-pcs")).toEqual(["OnlineDesk", "OfflineDead box · Not in your account's list yet", "OnlineOld box · Not in your account's list yet"]);
    for (const unread of [() => { posted = new Error("503 from the service"); }, () => { posted = []; writes = false; }]) {
      unread();
      await page.render(null);
      expect(rows(await mount(), "account-pcs")).toEqual(["OnlineDeskRemove", "OfflineDead box · Not in your account's list yetRemove", "OnlineOld box · Not in your account's list yet"]);
    }
  });

  it("on a row of a PC the move carried in with no key of its own, says so, offers Add for its keys once it posted, and leaves to its signer the PC only that device can finish", async () => {
    const state = {
      level: 1, list: LIST, footing: { seq: 4, hash: "h".repeat(43) }, needs: 1, behind: null,
      signers: { "f-key": { power: "full", seq: 3, by: "tablet-key", ended: null, as: "pc" } }, devices: {}, invites: {},
      pcs: { ["e".repeat(64)]: { how: "carried", key: null, enc: null, seq: 1, invite: null, removed: null }, ["f".repeat(64)]: { how: "added", key: "f-key", enc: "f-enc", seq: 3, invite: null, removed: null } },
    };
    mockAccountList({
      head: 4, state: () => state,
      devices: [{ key: "tablet-key", name: { label: "Tablet", os: null } } as unknown as AccountListView["devices"][number]],
      pcs: [listPc("a", "Desk"), listPc("e", "Mover", "carried", false), listPc("f", "Held")],
    });
    pcs = ["a", "e", "f"].map((n, index) => ({ server_id: n.repeat(32), label: ["Desk", "Mover", "Held"][index], public_key: n.repeat(64), relay: "wss://relay.example", added_at: ago(60 * 24 * 300), last_seen_at: ago(1) })) as Service.DirectoryPc[];
    expect(rows(await mount(), "account-pcs")).toEqual(["OnlineDeskRemove", "OnlineMover · No key of its own in your account's list yet · Run ovis add on that PC to give it one, and compare the number with this deviceRemove", "OnlineHeldRemove"]);
    posted = [{ server_id: "e".repeat(32), endpoint: "e".repeat(64), key: "e-key" }, { server_id: "f".repeat(32), endpoint: "f".repeat(64), key: "f-key" }];
    await page.render(null);
    const root = await mount();
    expect(rows(root, "account-pcs")).toEqual(["OnlineDeskRemove", "OnlineMover · No key of its own in your account's list yetAddRemove", "OnlineHeld · Only Tablet can finish giving it its keys: compare the number on TabletRemove"]);
    await clickAction(root, "add-pc");
    const number = one(root, '[data-testid="add-pc-number"]');
    expect([number.getAttribute("data-post"), number.getAttribute("data-name"), number.getAttribute("data-keys")]).toEqual(["e".repeat(32), "Mover", "yes"]);
  });

  it("classifies the posts by the list as it stands once they are read: a PC another member put out meanwhile is offered no Add", async () => {
    const carried = (removed: number | null) => ({ level: 1, list: LIST, footing: { seq: 4, hash: "h".repeat(43) }, needs: 1, behind: null, signers: {}, devices: {}, invites: {},
      pcs: { ["e".repeat(64)]: { how: "carried", key: null, enc: null, seq: 1, invite: null, removed } } });
    let state = carried(null);
    mockAccountList({ head: 4, pcs: [listPc("e", "Mover", "carried", false)], state: () => state });
    pcs = [{ server_id: "e".repeat(32), label: "Mover", public_key: "e".repeat(64), relay: "wss://relay.example", added_at: ago(60), last_seen_at: ago(1) }] as Service.DirectoryPc[];
    posted = [{ server_id: "e".repeat(32), endpoint: "e".repeat(64), key: "e-key" }];
    postsReading = () => { state = carried(6); };
    const root = await mount();
    expect([...root.querySelectorAll('button[data-action="add-pc"]')]).toEqual([]);
  });

  it("keeps the confirm up with a retry line when the removal fails", async () => {
    deleteFails = true;
    const root = await mount();
    await clickAction(root, "remove-pc");
    await pressConfirm(root, "Remove");
    expect(textOf(one(dialog(root), '[role="alert"]'))).toBe("Dead box could not be removed. Try again.");
  });

  it("PCR-1: a removal that wants a fresh sign-in closes the confirm, and Sign in again removes that PC with the fresh sign-in", async () => {
    refuseStale = true;
    const signInsAgain: string[] = [];
    setShellAccount({ freshSignIn: async (from) => { signInsAgain.push(from.account); return { ...SESSION, sign_in_id: "fresh" } as Store.AccountSession; } });
    const root = await mount();
    await clickAction(root, "remove-pc");
    await pressConfirm(root, "Remove");
    expect([...root.querySelectorAll('[role="alertdialog"]')]).toHaveLength(0);
    expect(textOf(one(root, `[data-pc-removal="${"b".repeat(32)}"]`))).toContain("Sign in again to remove it: your sign-in is more than ten minutes old.");
    expect(calls).toEqual([]);
    await act(async () => { [...root.querySelectorAll("button")].find((node) => textOf(node) === "Sign in again")!.click(); });
    expect(signInsAgain).toEqual(["acct"]);
    expect(calls).toEqual([`remove ${"b".repeat(32)}`]);
    expect(root.querySelectorAll("[data-pc-removal]")).toHaveLength(0);
  });

  it("says the lists could not be read rather than show an empty account", async () => {
    readsFail = true;
    const root = await mount();
    expect(rows(root, "account-devices")).toEqual(["Devices could not be loaded."]);
    expect(rows(root, "account-pcs")).toEqual(["PCs could not be loaded."]);
  });

  it("offers a watching device no PC removal", async () => {
    const root = await mount({ watching: true });
    expect([...root.querySelectorAll<HTMLButtonElement>('button[data-action="remove-pc"]')]).toHaveLength(0);
  });

  it("lets this device leave the account from its own row, after a confirm, where the page offers it", async () => {
    let left = 0;
    const root = await mount({ onLeave: async () => { left++; } });
    expect(rows(root, "account-devices")[0]).toBe("This deviceDisconnect");
    await clickAction(root, "leave-account");
    expect(left).toBe(0);
    await pressConfirm(root, "Disconnect");
    expect(left).toBe(1);
  });

  type Leave = (shown?: unknown) => Promise<{ readonly left: boolean; readonly message: string | null }>;
  type Everywhere = (asked?: unknown) => Promise<string | null>;
  const hosted = (leave: Leave = async () => ({ left: true, message: null }), signOutEverywhere: Everywhere = async () => null) =>
    ({ provider: "github" as const, account: "acct", signOut() {}, leave, deleteAccount: async () => null, signOutEverywhere });
  const group = (signIn: ReturnType<typeof hosted> | null) => createElement(SettingsProvider, { children: createElement(HostedAccountGroup, { signIn }) });
  const openSheet = async (signIn: ReturnType<typeof hosted>): Promise<HTMLElement> => {
    await page.render(group(signIn));
    await clickAction(body(), "manage-account");
    return body();
  };
  const listDevice = (key: string, self: boolean) => ({ key, self, power: "full" as const, role: "drive" as const, until: null, carried: false, name: { label: key, os: null } });

  it("names the account by the start of its ID, as ovis status does, for ovis add --account", async () => {
    const root = await openSheet({ ...hosted(), account: "acct_0123456789abcdef" });
    expect(textOf(one(root, 'div[data-account-id="true"]'))).toBe("Account IDacct_0123456");
  });

  it("signs every device out from Manage account after one short confirm that says PCs stay", async () => {
    let asked = 0;
    const root = await openSheet(hosted(undefined, async () => { asked++; return null; }));
    expect(textOf(action(root, "sign-out-everywhere"))).toBe("Sign out every device");
    await clickAction(root, "sign-out-everywhere");
    expect(asked).toBe(0);
    expect(textOf(one(root, '[data-testid="sign-out-everywhere-says"]'))).toBe("Every browser and app is signed out of the account. Devices paired with a PC can still open it, so cut off a lost device with Disconnect.");
    expect(action(root, "sign-out-everywhere").getAttribute("data-confirm")).toBe("sign-out-everywhere");
    await clickAction(root, "sign-out-everywhere");
    expect(asked).toBe(1);
  });

  it("H1: Sign out every device passes the devices its question named and the list it was asked in, not what the list shows at the press", async () => {
    const shown = mockAccountList({ devices: [listDevice("member-key", true), listDevice("Tablet", false)] });
    let asked: unknown = null;
    const root = await openSheet(hosted(undefined, async (question?: unknown) => { asked = question; return null; }));
    await clickAction(root, "sign-out-everywhere");
    shown.set({ ...shown.view(), devices: [...shown.view().devices, listDevice("Newcomer", false)] });
    await shown.notify();
    await clickAction(root, "sign-out-everywhere");
    expect(asked).toEqual({ confirmed: ["Tablet"], shown: { account: "acct", scope: { account: "acct", list: LIST, member: "member-key" } } });
  });

  it("H1: Disconnect passes the account, the list and the member key its question was drawn for", async () => {
    mockAccountList({ devices: [listDevice("member-key", true), listDevice("Tablet", false)] });
    let asked: unknown = null;
    const root = await openSheet(hosted(async (question?: unknown) => { asked = question; return { left: true, message: null }; }));
    await clickAction(root, "leave-account");
    await pressConfirm(root, "Disconnect");
    expect(asked).toEqual({ account: "acct", scope: { account: "acct", list: LIST, member: "member-key" } });
  });

  it("keeps the sheet up with the reason when every device could not be signed out", async () => {
    const root = await openSheet(hosted(undefined, async () => "Could not sign out every device. Try again."));
    await clickAction(root, "sign-out-everywhere");
    await clickAction(root, "sign-out-everywhere");
    expect(sheets(root)).toHaveLength(1);
    expect([...root.querySelectorAll('[role="alert"]')].map(textOf)).toContain("Could not sign out every device. Try again.");
    expect(textOf(action(root, "sign-out-everywhere"))).toBe("Sign out every device");
  });

  const leaveFromSheet = async (leave: Leave): Promise<HTMLElement> => {
    const root = await openSheet(hosted(leave));
    await clickAction(root, "leave-account");
    await pressConfirm(root, "Disconnect");
    return root;
  };

  it("keeps the sheet and its confirm up with the error when this device could not leave the account", async () => {
    const root = await leaveFromSheet(async () => ({ left: false, message: "This device could not leave the account. Try again." }));
    expect(textOf(one(dialog(root), '[role="alert"]'))).toBe("This device could not leave the account. Try again.");
    expect(sheets(root)).toHaveLength(1);
  });

  it("names the PCs that kept this device in the sheet after a partial leave whose sign-in went before its outcome came", async () => {
    const outcome = Promise.withResolvers<{ left: boolean; message: string | null }>();
    const root = await leaveFromSheet(() => outcome.promise);
    await page.render(group(null));
    expect(sheets(root)).toHaveLength(1);
    await act(async () => { outcome.resolve({ left: true, message: "These PCs still have it, so revoke it on them: Desk" }); });
    expect([...root.querySelectorAll('[role="alertdialog"]')]).toHaveLength(0);
    expect(sheets(root)).toHaveLength(1);
    expect(textOf(one(sheets(root)[0]!, '[role="alert"]'))).toBe("These PCs still have it, so revoke it on them: Desk");
  });

  const startScreen = async (): Promise<HTMLElement> => {
    const none = () => {};
    await page.render(createElement(SettingsProvider, { children: createElement(RelayShell, {
      state: { kind: "list", devices: [], account: { kind: "signed-in", provider: "github", error: null, pcs: [] } },
      scoped: false, iosTab: false, onSignIn: none, onPair: none, onRetry: none, onCancel: none, onBack: none, onForget: none, onUpdate: none, onMatch: none, onCodeStart: none, onCodeSubmit: none, onCodeMatch: none,
    }) }));
    return body();
  };
  const menuItem = (root: HTMLElement, id: string) => one(root, `button[data-item="${id}"]`);

  it("keeps the signed-in start screen's account in its ⋮ menu: who is signed in, Manage account and Sign out, and no link under the tabs", async () => {
    let signedOut = 0;
    setShellAccount({ signOut: () => { signedOut += 1; } });
    const root = await startScreen();
    expect([...root.querySelectorAll('button[data-action="manage-account"]')]).toHaveLength(0);
    await clickAction(root, "account-menu");
    const menu = one(root, '[role="menu"]');
    expect(textOf(menu)).toContain("Signed in with GitHub");
    expect([...menu.querySelectorAll("button")].map((node) => node.getAttribute("data-item"))).toEqual(["manage-account", "sign-out"]);
    await act(async () => { menuItem(root, "sign-out").click(); });
    expect(signedOut).toBe(1);
  });

  it("opens Manage account from the signed-in start screen with no PC open, and removes an offline PC through the account service", async () => {
    setShellAccount();
    const root = await startScreen();
    await clickAction(root, "account-menu");
    await act(async () => { menuItem(root, "manage-account").click(); });
    expect(deviceReads).toBe(0);
    expect(rows(root, "account-devices")).toEqual(["This deviceDisconnect"]);
    expect(rows(root, "account-pcs")).toEqual(["OnlineDesk", "OfflineDead boxRemove"]);
    await clickAction(root, "remove-pc");
    await pressConfirm(root, "Remove");
    expect(calls).toEqual([`remove ${"b".repeat(32)}`]);
  });

  it("closes the sheet once this device left everywhere", async () => {
    const root = await leaveFromSheet(async () => ({ left: true, message: null }));
    expect(sheets(root)).toHaveLength(0);
  });
});
