import { describe, expect, it } from "bun:test";
import { listView, signListEntry } from "../../../shared/account-list.ts";
import { entryFromText, readBody } from "../../../shared/account-list-entry.ts";
import type { ShellDeviceStore } from "../relay/device.ts";
import { listWorld, type WorldDevice } from "./accountList.test-helpers.ts";
import { accountList, type AccountList, type AccountListView } from "./accountList.ts";
import { deleteAccount } from "./deleteAccount.ts";
import { leaveAccount } from "./leave.ts";
import { allowDevice } from "./listAllow.ts";
import { deviceListKeys } from "./listKeys.ts";
import { forgetMembership, inList, leaveList, removeOthers, tidyOnRead, watchRemoval } from "./listLeave.ts";
import { removeFromList } from "./listRemoveDevice.ts";
import { memoryListLock } from "./listStore.ts";
import { SignedOutError, type AccountService } from "./service.ts";
import { memoryAccountStore, newKey, type AccountSession } from "./store.ts";

type World = ReturnType<typeof listWorld>;
const noWait = { wait: async () => {} };
const kinds = (texts: readonly string[]): string[] => texts.map((text) => readBody(entryFromText(text).body).kind);
const placements = (from: WorldDevice) => from.sent.filter((each) => each.route.endsWith("/entries"));
const isIn = (w: World, key: string): boolean => listView(w.held().state).devices.some((row) => row.key === key && row.ended === null);

async function signInAs(w: World, device: WorldDevice, account: string, signInId: string, label = "Dana's laptop"): Promise<AccountSession> {
  const session: AccountSession = { ...device.session, account, access_token: w.fake.issueToken(account), refresh_token: `refresh-${signInId}`, sign_in_id: signInId, signed_in_at: w.clock.now };
  const signInKey = await newKey();
  await device.store.set("session", session);
  await device.store.set("signin_key", { account, sign_in_id: signInId, key: signInKey, no: w.fake.registerSessionKey(session.access_token, signInKey.public_spki, label) });
  return session;
}

async function inTwoLists(w: World = listWorld()) {
  const device = await w.device({ label: "Dana's laptop" });
  expect(inList(await device.list.sync(), w.account)).toBe(true);
  const key = (await device.keys()).key;
  const other = await signInAs(w, device, "acct_other", "sign-in-other");
  expect(inList(await device.list.sync(), "acct_other")).toBe(true);
  await device.store.set("session", device.session);
  expect(inList(await device.list.sync(), w.account)).toBe(true);
  return { w, device, key, other };
}

async function twoDevices(w: World = listWorld()) {
  const first = await w.device({ label: "Dana's phone" });
  await first.list.sync();
  const second = await w.device({ label: "Dana's tablet" });
  await second.list.sync();
  const offer = await allowDevice(first.list, { key: (await second.keys()).key, label: "Dana's tablet", os: "android" }, noWait);
  if (!offer.allowed) throw new Error(offer.why);
  await second.list.adopt(offer.offer);
  return { w, first, second };
}

/** Waits a bounded while for what a listener started. */
async function settle(done: () => boolean): Promise<void> {
  for (let turns = 0; turns < 200 && !done(); turns += 1) await new Promise((resolve) => setTimeout(resolve, 5));
}

describe("a device that signs out or leaves", () => {
  it("puts itself out of the list, then forgets its account key and its copy: it comes back only as a new member", async () => {
    const { w, second } = await twoDevices();
    const before = await second.keys();
    expect(await leaveList(second.list, w.account, noWait)).toEqual({ removed: true });
    expect(kinds(w.held().entries)).toEqual(["genesis", "device", "remove"]);
    expect(readBody(entryFromText(w.held().entries[2]!).body).ends).toBe(before.key);
    await forgetMembership(second.store, second.list, second.session, null);
    expect([await second.store.get("session"), await second.lists.get("copy", w.account), await second.store.get("enc_key")]).toEqual([undefined, undefined, undefined]);
    const after = await second.keys();
    expect([after.key === before.key, after.enc.key === before.enc.key]).toEqual([false, false]);
    expect(second.list.view().status).toEqual({ at: "off" });
  });

  it("a borrowed browser, which may remove nobody else, puts itself out at sign-out", async () => {
    const w = listWorld();
    const first = await w.device({ label: "Dana's phone" });
    await first.list.sync();
    const browser = await w.device({ label: "Library browser" });
    await browser.list.sync();
    // the first device lets it in for a day: power bound, role drive, until a day from now
    await first.list.sync();
    const writer = first.list.writer()!;
    const own = await browser.keys();
    const claim = (await writer.service.listClaims(writer.list)).find((each) => each.key === own.key)!;
    const placed = await signListEntry(writer.state, { kind: "device", key: claim.key, power: "bound", role: "drive", until: writer.issued_at + 86_400, enc: claim.enc, card: claim.card, sealed: null, rotates: false },
      { key: writer.keys.key, privateKey: writer.keys.signs }, writer.issued_at);
    await writer.service.placeEntries(writer.list, [placed.text], []);
    await browser.list.adopt({ list: w.held().id, seq: 1, hash: w.held().head.hash });
    expect(browser.list.writer()).toBeNull();
    expect(await leaveList(browser.list, w.account, noWait)).toEqual({ removed: true });
    expect(kinds(w.held().entries)).toEqual(["genesis", "device", "remove"]);
    expect(readBody(entryFromText(w.held().entries[2]!).body).ends).toBe(own.key);
  });

  it("asks nothing of the list for an account that has none, and keeps its key", async () => {
    const w = listWorld();
    w.fake.listAccounts = "";
    const device = await w.device({ label: "Phone" });
    await device.list.sync();
    const key = (await device.keys()).key;
    expect(await leaveList(device.list, w.account, noWait)).toBeNull();
    expect(placements(device)).toHaveLength(0);
    expect((await device.keys()).key).toBe(key);
  });

  it("says why when the list cannot take its removal, and is still in it", async () => {
    const { w, second } = await twoDevices();
    w.fake.tamperList(w.held().id, { stopped: true });
    expect(await leaveList(second.list, w.account, noWait)).toEqual({ removed: false, why: "stopped", retryAfterMs: null, placed: 0 });
    expect(kinds(w.held().entries)).toEqual(["genesis", "device"]);
  });
});

describe("a device that another member removed", () => {
  it("hears it once from its own copy, and not for a view that shows it in", async () => {
    const { w, first, second } = await twoDevices();
    const heard: string[] = [];
    const stop = watchRemoval(second.list, (account) => heard.push(account));
    await second.list.sync();
    expect(heard).toEqual([]);
    expect(await removeFromList(first.list, { keys: [(await second.keys()).key], pcs: [] }, noWait)).toEqual({ removed: true });
    await second.list.sync();
    w.clock.now += 60_000;
    await second.list.sync();
    expect(heard).toEqual([w.account]);
    stop();
    expect(inList(second.list.view(), w.account)).toBe(false);
  });
});

describe("tidying while the list is read", () => {
  it("ends an invite that is past its time after a read, once, with nobody asking", async () => {
    const { w, first } = await twoDevices();
    const keys = await first.keys();
    const invite = await deviceListKeys(memoryAccountStore());
    const at = Math.floor(w.clock.now / 1000);
    const placed = await signListEntry(w.held().state, { kind: "invite", key: invite.key, exp: at + 900, uses: 1, auto: true, sealed: null }, { key: keys.key, privateKey: keys.signs }, at);
    await first.service.placeEntries(w.held().id, [placed.text], []);
    const stop = tidyOnRead(first.list);
    await first.list.sync();
    expect(kinds(w.held().entries).at(-1)).toBe("invite");
    w.clock.now += 16 * 60_000;
    await first.list.sync();
    await settle(() => kinds(w.held().entries).at(-1) === "epoch");
    expect(kinds(w.held().entries).slice(-3)).toEqual(["invite", "remove", "epoch"]);
    const sent = placements(first).length;
    w.clock.now += 60_000;
    await first.list.sync();
    await settle(() => false);
    expect(placements(first)).toHaveLength(sent);
    stop();
  });
});

describe("what the Codex read of P13 found about leaving", () => {
  it("X3: a sign-out begun for one account signs nothing in another that another tab switched to", async () => {
    const w = listWorld();
    const device = await w.device({ label: "Dana's laptop" });
    await device.list.sync();
    const first = device.session;
    // the same browser signs in to a second account, whose list it starts with the same account key
    const other: AccountSession = { ...first, account: "acct_other", access_token: w.fake.issueToken("acct_other"), sign_in_id: "sign-in-other", signed_in_at: w.clock.now };
    const key = await newKey();
    await device.store.set("session", other);
    await device.store.set("signin_key", { account: "acct_other", sign_in_id: "sign-in-other", key, no: w.fake.registerSessionKey(other.access_token, key.public_spki, "Dana's laptop") });
    expect((await device.list.sync()).status).toMatchObject({ at: "following", standing: "in" });
    const theirs = w.fake.accountList("acct_other")!.entries.length;
    // back on the first account: the page shows it in that account's list
    await device.store.set("session", first);
    expect(inList(await device.list.sync(), w.account)).toBe(true);
    // the sign-out for the first account; another tab stores the second account's sign-in as it begins
    const tab = { ...device.list, sync: async () => { await device.store.set("session", other); return device.list.sync(); } };
    const outcome = await leaveList(tab, w.account, noWait);
    expect(outcome).toMatchObject({ removed: false, why: "changed" });
    expect(w.fake.accountList("acct_other")!.entries).toHaveLength(theirs);
    expect(kinds(w.held().entries)).toEqual(["genesis"]);
  });

  it("X3: a late clean-up for a sign-in that ended forgets nothing of the one that took its place", async () => {
    const { w, second } = await twoDevices();
    const departing = (await second.keys()).key;
    // signed in again since, with a new key that a member allowed
    await second.store.clear();
    const again = { ...second.session, access_token: w.fake.issueToken(w.account), sign_in_id: "sign-in-again" };
    await second.store.set("session", again);
    const replacement = (await second.keys()).key;
    await second.lists.set("copy", w.account, "a copy of the replacement");
    await forgetMembership(second.store, second.list, second.session, departing);
    expect(await second.store.get("session")).toEqual(again);
    expect((await second.keys()).key).toBe(replacement);
    expect(await second.lists.get("copy", w.account)).toBe("a copy of the replacement");
  });

  it("X6: a page that has not read its list yet goes by the copy it keeps, and puts itself out", async () => {
    const { w, second } = await twoDevices();
    // a new start of the app: this page's list has read nothing yet, and the copy is in the store
    const page = accountList({ service: second.service, accountStore: second.store, listStore: second.lists, lock: memoryListLock(), now: () => w.clock.now });
    expect(page.view().status).toEqual({ at: "off" });
    expect(await leaveList(page, w.account, noWait)).toEqual({ removed: true });
    expect(kinds(w.held().entries)).toEqual(["genesis", "device", "remove"]);
  });
});

describe("what the second Codex read of P13 found about leaving", () => {
  it("H2: forgetting one account's membership keeps the keys another account's saved copy is pinned to, and forgets only the leaving account's copy", async () => {
    const w = listWorld();
    const device = await w.device({ label: "Dana's laptop" });
    expect(inList(await device.list.sync(), w.account)).toBe(true);
    const key = (await device.keys()).key;
    // the same browser signs in to a second account and is in its list with the same account key
    const other: AccountSession = { ...device.session, account: "acct_other", access_token: w.fake.issueToken("acct_other"), sign_in_id: "sign-in-other", signed_in_at: w.clock.now };
    const signInKey = await newKey();
    await device.store.set("session", other);
    await device.store.set("signin_key", { account: "acct_other", sign_in_id: "sign-in-other", key: signInKey, no: w.fake.registerSessionKey(other.access_token, signInKey.public_spki, "Dana's laptop") });
    expect(inList(await device.list.sync(), "acct_other")).toBe(true);
    // it signs out of the second account: its sign-in is gone, and its membership there is forgotten
    await device.store.set("session", undefined);
    await forgetMembership(device.store, device.list, other, key);
    expect((await device.keys()).key).toBe(key);
    expect(await device.list.follows("acct_other")).toBe(false);
    expect(await device.list.follows(w.account)).toBe(true);
  });

  it("M4: forgets a copy of the account's list only where it is pinned to the key that left: a replacement member's copy stays", async () => {
    const { w, second } = await twoDevices();
    const departing = (await second.keys()).key;
    const saved = await second.lists.get("copy", w.account);
    expect(saved).toBeDefined();
    await second.list.forget(w.account, "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEanotherkeyofareplacementmember");
    expect(await second.lists.get("copy", w.account)).toBe(saved);
    await second.list.forget(w.account, departing);
    expect(await second.lists.get("copy", w.account)).toBeUndefined();
  });

  it("M3: a page whose own store cannot be read takes no path of a device in no list: nothing is signed, and it says it could not read", async () => {
    const { w, second } = await twoDevices();
    const page = accountList({ service: second.service, accountStore: second.store, listStore: second.lists, lock: memoryListLock(), now: () => w.clock.now });
    const unread = { ...page, follows: async () => { throw new DOMException("The store did not open", "UnknownError"); } };
    const before = w.held().entries.length;
    expect(await leaveList(unread, w.account, noWait)).toMatchObject({ removed: false, why: "unread" });
    expect(await removeOthers(unread, w.account, [], noWait)).toMatchObject({ removed: false, why: "unread" });
    expect(w.held().entries).toHaveLength(before);
  });

  it("M1: a self-removal the account service says it took counts only once this device's own read shows it", async () => {
    const { w, second } = await twoDevices();
    // the service answers the placement as taken and appends nothing
    second.wire.answer = (request) => request.method === "POST" && new URL(request.url).pathname.endsWith("/entries") ? Response.json({}) : null;
    expect(await leaveList(second.list, w.account, noWait)).toMatchObject({ removed: false, why: "refused" });
    expect(kinds(w.held().entries)).toEqual(["genesis", "device"]);
  });

  it("M1: where no read follows its own removal (the sign-in ended with it), whether it counted is not known", async () => {
    const { w, second } = await twoDevices();
    let ended = false;
    second.wire.answer = (request) => {
      if (ended) return Response.json({ error: { code: "unauthorized", message: "Signed out" } }, { status: 401 });
      if (request.method === "POST" && new URL(request.url).pathname.endsWith("/entries")) ended = true;
      return null;
    };
    expect(await leaveList(second.list, w.account, noWait)).toMatchObject({ removed: false, why: "unknown" });
    expect(kinds(w.held().entries)).toEqual(["genesis", "device", "remove"]);
  });

  it("CodeRabbit #4637: a forget begun with no member key named clears only the key it began with: a replacement made meanwhile stays", async () => {
    const { second } = await twoDevices();
    await second.store.set("session", undefined);
    let replacement: string | undefined;
    // while it looks at the other accounts' copies, another tab clears the store and makes a key of its own
    const page = { ...second.list, pinnedElsewhere: async () => {
      await second.store.clear();
      replacement = (await second.store.key()).public_spki;
      return null;
    } };
    await forgetMembership(second.store, page, second.session, null);
    expect((await second.store.key()).public_spki).toBe(replacement!);
  });
});

describe("P13 review: leaveList, forgetMembership, tidyOnRead, deleteAccount and leaveAccount", () => {
  it("G1: a self-removal whose answer was lost, on a device the removal signed out, ends 'unknown', never thrown", async () => {
    const { w, second: tablet } = await twoDevices();
    const own = (await tablet.keys()).key;
    let ended = false;
    tablet.wire.answer = async (request) => {
      if (ended) return Response.json({ error: { code: "unauthorized", message: "Signed out" } }, { status: 401 });
      if (request.method === "POST" && new URL(request.url).pathname.endsWith("/entries")) {
        await w.fake.fetch(request);
        ended = true;
        throw new TypeError("the connection dropped before the answer");
      }
      return null;
    };
    let outcome: unknown;
    try { outcome = await leaveList(tablet.list, w.account, noWait); } catch (error) { outcome = { threw: error instanceof Error ? error.name : String(error) }; }
    expect(kinds(w.held().entries)).toEqual(["genesis", "device", "remove"]);
    expect(isIn(w, own)).toBe(false);
    expect(outcome).toMatchObject({ removed: false, why: "unknown" });
  });

  it("G3: a self-removal whose read after the placement throws SignedOutError is 'unknown'", async () => {
    const { w, second: tablet } = await twoDevices();
    let posted = false;
    tablet.wire.answer = (request) => {
      if (request.method === "POST" && new URL(request.url).pathname.endsWith("/entries")) posted = true;
      return null;
    };
    const page: AccountList = { ...tablet.list, sync: async (options) => { if (posted) throw new SignedOutError(); return tablet.list.sync(options); } };
    expect(await leaveList(page, w.account, noWait)).toMatchObject({ removed: false, why: "unknown" });
    expect(kinds(w.held().entries)).toEqual(["genesis", "device", "remove"]);
  });

  it("G4: a store that says it keeps a copy but whose read shows no copy of that account is 'unread'", async () => {
    const { w, second: tablet } = await twoDevices();
    const cold = accountList({ service: tablet.service, accountStore: tablet.store, listStore: tablet.lists, lock: memoryListLock(), now: () => w.clock.now });
    const none: AccountListView = { account: null, reached: false, status: { at: "off" }, devices: [], pcs: [] } as unknown as AccountListView;
    const page: AccountList = { ...cold, follows: async () => true, sync: async () => none };
    const before = w.held().entries.length;
    expect(await leaveList(page, w.account, noWait)).toMatchObject({ removed: false, why: "unread" });
    expect(await removeOthers(page, w.account, [], noWait)).toMatchObject({ removed: false, why: "unread" });
    expect(w.held().entries).toHaveLength(before);
  });

  it("G5: a device another member already put out leaves as removed, and signs nothing more", async () => {
    const { w, first: phone, second: tablet } = await twoDevices();
    expect(await removeFromList(phone.list, { keys: [(await tablet.keys()).key], pcs: [] }, noWait)).toEqual({ removed: true });
    await tablet.list.sync();
    const before = w.held().entries.length;
    expect(await leaveList(tablet.list, w.account, noWait)).toEqual({ removed: true });
    expect(w.held().entries).toHaveLength(before);
  });

  it("G6: a sign-out or Sign out every device drawn for another member key of the same list signs nothing", async () => {
    const { w, first: phone, second: tablet } = await twoDevices();
    const writer = phone.list.writer()!;
    const shown = { account: writer.account, list: writer.list, member: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEanotherkeythequestionwasdrawnfor" };
    const before = w.held().entries.length;
    expect(await leaveList(phone.list, w.account, { ...noWait, scope: shown })).toMatchObject({ removed: false, why: "changed" });
    expect(await removeOthers(phone.list, w.account, [(await tablet.keys()).key], { ...noWait, scope: shown })).toMatchObject({ removed: false, why: "changed" });
    expect(w.held().entries).toHaveLength(before);
  });

  it("G7: a look at the other copies that fails keeps the keys (forgetMembership)", async () => {
    const w = listWorld();
    const device = await w.device({ label: "Dana's laptop" });
    await device.list.sync();
    const key = (await device.keys()).key;
    const page: AccountList = { ...device.list, pinnedElsewhere: async () => { throw new DOMException("The store did not open", "UnknownError"); } };
    await device.store.set("session", undefined);
    await forgetMembership(device.store, page, device.session, key);
    expect((await device.keys()).key).toBe(key);
  });

  it("G8: where another account's copy holds the key, a late forget for a replaced sign-in keeps the replacement's copy", async () => {
    const { w, device, key } = await inTwoLists();
    const again: AccountSession = { ...device.session, access_token: w.fake.issueToken(w.account), refresh_token: "refresh-again", sign_in_id: "sign-in-again", signed_in_at: w.clock.now };
    await device.store.set("session", again);
    expect(await device.list.follows(w.account)).toBe(true);
    await forgetMembership(device.store, device.list, device.session, key);
    expect(await device.store.get("session")).toEqual(again);
    expect(await device.list.follows(w.account)).toBe(true);
  });

  it("G9: another account's copy that does not read, or is out of form, counts as holding the key", async () => {
    for (const junk of ["not a copy", 42]) {
      const w = listWorld();
      const device = await w.device({ label: "Dana's laptop" });
      await device.list.sync();
      const key = (await device.keys()).key;
      await device.lists.set("copy", "acct_other", junk);
      await device.store.set("session", undefined);
      await forgetMembership(device.store, device.list, device.session, key);
      expect((await device.keys()).key).toBe(key);
    }
  });

  it("G10: another account's copy pinned to another key does not keep this key: a sign-out forgets it", async () => {
    const w = listWorld();
    const phone = await w.device({ label: "Dana's phone" });
    await phone.list.sync();
    const device = await w.device({ label: "Dana's laptop" });
    await signInAs(w, device, "acct_other", "sign-in-other");
    expect(inList(await device.list.sync(), "acct_other")).toBe(true);
    await device.store.clear();
    await signInAs(w, device, w.account, device.session.sign_in_id!);
    await device.store.set("session", device.session);
    await device.list.sync();
    const key = (await device.keys()).key;
    const offer = await allowDevice(phone.list, { key, label: "Dana's laptop", os: "linux" }, noWait);
    if (!offer.allowed) throw new Error(offer.why);
    expect(inList(await device.list.adopt(offer.offer), w.account)).toBe(true);
    await device.store.set("session", undefined);
    await forgetMembership(device.store, device.list, device.session, key);
    expect((await device.keys()).key).not.toBe(key);
  });

  it("G18: another account's copy that shows this key out does not keep it: a sign-out forgets it", async () => {
    const { w, device, key } = await inTwoLists();
    const member = await w.device({ label: "Other phone" });
    await signInAs(w, member, "acct_other", "sign-in-member", "Other phone");
    await member.list.sync();
    const other2: AccountSession = { ...device.session, account: "acct_other", access_token: w.fake.issueToken("acct_other"), refresh_token: "refresh-other-2", sign_in_id: "sign-in-other-2", signed_in_at: w.clock.now };
    await device.store.set("session", other2);
    await device.list.sync();
    const offer = await allowDevice(device.list, { key: (await member.keys()).key, label: "Other phone", os: "android" }, noWait);
    if (!offer.allowed) throw new Error(offer.why);
    await member.list.adopt(offer.offer);
    expect(await removeFromList(member.list, { keys: [key], pcs: [] }, noWait)).toEqual({ removed: true });
    expect((await device.list.sync()).status).toMatchObject({ at: "following", standing: "out" });
    await device.store.set("session", device.session);
    expect(inList(await device.list.sync(), w.account)).toBe(true);
    await device.store.set("session", undefined);
    await forgetMembership(device.store, device.list, device.session, key);
    expect((await device.keys()).key).not.toBe(key);
  });

  it("G11: leaveAccount keeps the key where the look at other accounts' copies fails", async () => {
    const accountStore = memoryAccountStore();
    const key = (await accountStore.key()).public_spki;
    const from: AccountSession = { service: "https://account.example", account: "acct_owner", provider: "github", access_token: "access-a", refresh_token: "refresh-a", expires_at: Date.now() + 3600_000, sign_in_id: "sign-in-a" };
    await accountStore.set("session", from);
    const forSignIn = { listPcs: async () => [], postRecord: async () => {}, signOut: async () => {} };
    const service = { forSignIn: () => forSignIn } as unknown as AccountService;
    const relayStore: ShellDeviceStore = { get: async () => undefined, list: async () => [], remove: async () => {}, removeRow: async () => false, update: async () => { throw new Error("no pairing here"); } };
    await leaveAccount({ service, accountStore, relayStore, session: from, keeps: async () => { throw new DOMException("The store did not open", "UnknownError"); } });
    expect((await accountStore.key()).public_spki).toBe(key);
  });

  it("G12: the quiet tidy-up is not used up by a read that did not reach the account service", async () => {
    const w = listWorld();
    const first = await w.device({ label: "Dana's phone" });
    const view = await first.list.sync();
    let heard: ((view: AccountListView) => void) | null = null;
    let looked = 0;
    const page: AccountList = { ...first.list, subscribe: (listener) => { heard = listener; return () => {}; }, writer: (options) => { looked += 1; return first.list.writer(options); } };
    const stop = tidyOnRead(page);
    try {
      heard!({ ...view, reached: false });
      expect(looked).toBe(0);
      heard!(view);
      expect(looked).toBe(1);
    } finally { stop(); }
  });

  it("F-M5: a browser in two accounts' lists that signed out of one is out there for good, and no Allow of it is offered", async () => {
    const { w, device: laptop, key } = await inTwoLists();
    const phone = await w.device({ label: "Dana's phone" });
    await phone.list.sync();
    const offer = await allowDevice(laptop.list, { key: (await phone.keys()).key, label: "Dana's phone", os: "android" }, noWait);
    if (!offer.allowed) throw new Error(offer.why);
    await phone.list.adopt(offer.offer);
    expect(await leaveList(laptop.list, w.account, noWait)).toEqual({ removed: true });
    await laptop.store.set("session", undefined);
    await forgetMembership(laptop.store, laptop.list, laptop.session, key);
    await signInAs(w, laptop, w.account, "sign-in-again");
    await laptop.list.sync();
    expect((await laptop.keys()).key).toBe(key);
    expect((await laptop.list.sync()).status).toMatchObject({ at: "following", standing: "out" });
    expect((await phone.service.listClaims(w.held().id)).some((claim) => claim.key === key)).toBe(false);
    expect(await allowDevice(phone.list, { key, label: "Dana's laptop", os: "linux" }, noWait)).toMatchObject({ allowed: false, why: "removed" });
  });

  it("F-H1: Delete account keeps the account key where another account's saved list still holds this device by it", async () => {
    const { w, device, key } = await inTwoLists();
    expect(w.fake.accountList("acct_other")!.state.signers[key]?.ended).toBeNull();
    await deleteAccount({ service: device.service, accountStore: device.store, session: device.session, keeps: (held) => device.list.pinnedElsewhere(w.account, held).then((other) => other !== null) });
    await device.list.forget(w.account);
    expect(await device.list.follows("acct_other")).toBe(true);
    expect((await device.keys()).key).toBe(key);
  });
});

