import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, createElement } from "react";
import type { AccountOs } from "../../shared/account-asker.ts";
import { listView, signCard } from "../../shared/account-list.ts";
import { readJoinLine } from "../../shared/account-list-join.ts";
import { FakeAccountService, PC_NEW_MS, WEB_REDIRECT } from "../../shared/account-service-fake.ts";
import { generateKeyPair } from "../../shared/relay-e2ee.ts";
import { deriveServerId } from "../../shared/relay-server-proof.ts";
import { accountList } from "../lib/account/accountList.ts";
import { askingPc, pcComparing, postPcKeys } from "../lib/account/accountList.test-helpers.ts";
import { keepShellAccount } from "../lib/account/hostedSignIn.ts";
import { makeInvite } from "../lib/account/listInvite.ts";
import { memoryListLock, memoryListStore } from "../lib/account/listStore.ts";
import { isNewAccountPc, type MyPc } from "../lib/account/myPcs.ts";
import { newPcNoticeKey } from "../lib/account/newPcNotice.ts";
import { setPageAccountList } from "../lib/account/pageList.ts";
import { readSeenPcs } from "../lib/account/seenPcs.ts";
import { AccountService } from "../lib/account/service.ts";
import { beginSignIn, finishSignIn, signInReturn } from "../lib/account/signin.ts";
import { memoryAccountStore, memoryLock, newKey, type AccountProvider, type AccountStore } from "../lib/account/store.ts";
import { translate } from "../lib/i18n.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { accountOpenablePcs } from "../lib/relay/pcPick.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { invitedTitle, listedWhen, UnconfirmedPcNotices } from "./UnconfirmedPcNotices.tsx";

const ORIGIN = "https://account.ovis.sh";
const ACCOUNT = "acct_owner";
const LABEL = "devswha-ThinkStation-P620";
const key = generateKeyPair().publicKey;
const PC = deriveServerId(key);
const MINUTE = 60_000;
const RAN_OUT = "This request ran out. To add this PC, start again on the PC.";

let page: Page;
let now = Date.now();
let fake: FakeAccountService;
let store: AccountStore;
let service: AccountService;
let signInsAgain: AccountProvider[] = [];

const textOf = (node: Element): string => node.textContent ?? "";
const buttonElements = () => [...page.container.querySelectorAll<HTMLButtonElement>('button:not([aria-label="Close"])')];
/** the card's worded buttons; its close (X) is `closes` */
const buttons = (): string[] => buttonElements().map((node) => textOf(node).trim());
const closes = () => [...page.container.querySelectorAll<HTMLButtonElement>('button[aria-label="Close"]')];
const digits = () => [...page.container.querySelectorAll(".relay-shell-digits")];
const cardsIdle = (): boolean => page.container.querySelector("[data-unconfirmed-pc] button:disabled") === null;
const cardsFor = (id: string) => [...page.container.querySelectorAll(`[data-unconfirmed-pc="${id}"]`)];
const text = (): string => [...page.container.querySelectorAll("div")].map(textOf).join(" ");
const admits = (): number => fake.requests.filter((line) => line === `POST /v1/pcs/${PC}/admit`).length;
const challenges = (): number => fake.requests.filter((line) => line === "POST /v1/pcs/challenge").length;
const errJson = (code: string, status: number, message = "x") => Response.json({ error: { code, message } }, { status });

const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
/** settles until `done` holds: a press's work (signing, the list's write) takes as many turns as the machine's load makes it */
const until = async (done: () => boolean, what: string): Promise<void> => {
  const deadline = Date.now() + 10_000;
  for (await settle(); !done(); await settle()) if (Date.now() > deadline) throw new Error(`still not so after 10 s: ${what}`);
};
const press = async (label: string): Promise<void> => {
  const found = buttonElements().filter((node) => textOf(node).trim() === label);
  if (found.length !== 1) throw new Error(`${found.length} buttons say ${label}`);
  await act(async () => found[0]!.click());
  await until(cardsIdle, "the card's press is done");
};
const focusWindow = async (): Promise<void> => { await act(async () => { page.window.dispatchEvent(new page.window.Event("focus")); }); await settle(); };

function useFetch(handler: (request: Request) => Promise<Response>): void {
  service = new AccountService({ store, lock: memoryLock(), now: () => now, fetch: (input, init) => handler(new Request(input, init)) });
}

async function signIn(provider: AccountProvider = "github"): Promise<void> {
  fake.signInAs(provider, ACCOUNT);
  const start = await beginSignIn(provider, { store, service: ORIGIN, redirectUri: WEB_REDIRECT, now: () => now });
  const returned = signInReturn(new URL((await fake.fetch(start)).headers.get("location") ?? "").hash);
  if (returned === null) throw new Error("no sign-in came back");
  await finishSignIn(returned, { store, fetch: fake.fetch, now: () => now });
}

/** the key this sign-in registered with the account service, kept as signInKey.ts keeps it */
async function registerKey(): Promise<void> {
  const session = (await store.get("session"))!;
  const made = await newKey();
  const no = fake.registerSessionKey(session.access_token, made.public_spki, "Phone");
  await store.set("signin_key", { account: ACCOUNT, sign_in_id: session.sign_in_id!, key: made, no });
}

async function putPc(token: string, pk: Uint8Array, label: string, extra: Record<string, unknown> = {}): Promise<string> {
  const id = deriveServerId(pk);
  const response = await fake.fetch(`${ORIGIN}/v1/pcs/${id}`, {
    method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ label, public_key: Buffer.from(pk).toString("hex"), relay: "wss://relay.ovis.sh", ...extra }),
  });
  expect(response.ok).toBe(true);
  return id;
}

/** a PC types its device code into the owner's account and lists itself: unconfirmed (PCL-1), naming its system when `os` is given */
const listedByDeviceCode = (os?: AccountOs, label = LABEL) =>
  putPc(fake.issueToken(ACCOUNT, { device: true }), key, label, os === undefined ? {} : { os });

/** another PC the account already has, listed by an own sign-in: the account is no longer never-used */
const listedByItsOwnSignIn = () => putPc(fake.issueToken(ACCOUNT), generateKeyPair().publicKey, "Desk");

async function mount(more: { numberWaitMs?: number } = {}): Promise<void> {
  await page.render(null);
  await page.render(createElement(SettingsProvider, {
    children: createElement(UnconfirmedPcNotices, {
      service, now: () => now, onSignInAgain: (provider: AccountProvider) => { signInsAgain.push(provider); }, ...more,
    }),
  }));
  await settle();
}

const setupCard = async (os?: AccountOs): Promise<void> => { await signIn(); await listedByDeviceCode(os); await mount(); };

beforeEach(async () => {
  page = openPage("https://app.ovis.sh/");
  page.mirrorGlobals(["localStorage", "sessionStorage", "Event"]);
  now = Date.now();
  fake = new FakeAccountService(() => now);
  fake.opensAll = true;
  fake.signInAs("github", ACCOUNT);
  store = memoryAccountStore();
  service = new AccountService({ store, fetch: fake.fetch, lock: memoryLock(), now: () => now });
  signInsAgain = [];
});

afterEach(async () => {
  setPageAccountList(null);
  keepShellAccount(null);
  await page.close();
});

describe("closing the card of a PC the account lists unconfirmed", () => {
  const cards = () => [...page.container.querySelectorAll("div[data-unconfirmed-pc]")].map((node) => node.getAttribute("data-unconfirmed-pc"));

  it("hides it on this device for good, while the PC stays in the account unconfirmed", async () => {
    await setupCard();
    expect(cards()).toEqual([PC]);
    expect(closes()).toHaveLength(1);
    await act(async () => { closes()[0]!.click(); });
    expect(cards()).toEqual([]);
    // read again (focus) and drawn anew (a reload): still closed
    await act(async () => { page.window.dispatchEvent(new page.window.Event("focus")); });
    await mount();
    expect(cards()).toEqual([]);
    // nothing was asked of the account service: the PC is listed as before, and removable from Manage account
    expect((await service.forSignIn((await store.get("session"))!).listUnconfirmedPcs()).map((pc) => pc.server_id)).toEqual([PC]);
    expect(fake.requests.some((line) => line.startsWith("DELETE "))).toBe(false);
  });

  it("shows the card again for a new listing: the same PC listing itself anew, or another PC", async () => {
    await setupCard();
    await act(async () => { closes()[0]!.click(); });
    expect(cards()).toEqual([]);
    // another PC types a sign-in code into the account
    const otherId = await putPc(fake.issueToken(ACCOUNT, { device: true }), generateKeyPair().publicKey, "Laptop");
    await mount();
    expect(cards()).toEqual([otherId]);
    // the closed PC's listing is ended, and it lists itself again: a new listing, told of anew
    const listing = fake.pcs(ACCOUNT).find((pc) => pc.server_id === PC)!;
    listing.listing_id = "f".repeat(32);
    listing.added_at = new Date(now).toISOString();
    await mount();
    expect(cards().sort()).toEqual([PC, otherId].sort());
  });
});

describe("when a PC was listed", () => {
  const at = new Date(2026, 10, 25, 22, 36).getTime();
  it("says the time alone on the same day", () => {
    const said = listedWhen(at, new Date(2026, 10, 25, 23, 50).getTime(), "en");
    expect(said).toContain("10:36");
    expect(said).not.toContain("Nov");
  });
  it("says the date beside the time on any other day, the year only in another year", () => {
    expect(listedWhen(at, new Date(2026, 10, 26, 9, 0).getTime(), "en")).toMatch(/^Nov 25.*10:36/);
    expect(listedWhen(at, new Date(2026, 10, 26, 9, 0).getTime(), "ko")).toMatch(/^11월 25일 .*10:36$/);
    expect(listedWhen(at, new Date(2027, 0, 2, 9, 0).getTime(), "en")).toContain("2026");
  });
});

describe("a PC the account lists unconfirmed", () => {
  it("is named only by the name it gave itself, quoted, with when and why, and offers Add and No under ten minutes", async () => {
    await setupCard();
    expect(text()).toContain(`Name the PC gave itself: "${LABEL}"`);
    expect(text()).toContain("A PC was added to your account with a sign-in code at ");
    expect(text()).toContain("Add it only if you started adding that PC yourself and entered the code it showed. If someone else gave you the code, or you did not start this, press No.");
    // the label is never said as a fact: only inside its quotes
    expect(text().split(`"${LABEL}"`).join("")).not.toContain(LABEL);
    expect(buttons()).toEqual(["Add", "No"]);
  });

  it("says the request ran out once the listing is older than ten minutes, and offers only No, which removes it", async () => {
    await listedByDeviceCode();
    now += 11 * MINUTE;
    await signIn();
    await mount();
    expect(text()).toContain(`Name the PC gave itself: "${LABEL}"`);
    expect(text()).toContain(RAN_OUT);
    expect(text()).not.toContain("Add this PC to your account?");
    expect(buttons()).toEqual(["No"]);
    await press("No");
    expect(fake.requests).toContain(`DELETE /v1/pcs/${PC}`);
    expect(fake.pcs(ACCOUNT)).toEqual([]);
  });

  it("says who is asking under the PC's name, the system and the place the account service saw, and the time left", async () => {
    fake.requestPlace = { country: "KR", city: "Seoul" };
    await signIn();
    await listedByDeviceCode("linux");
    now += 3 * MINUTE + 10_000;
    await mount();
    expect(text()).toContain(`Name the PC gave itself: "${LABEL}"Linux · Seoul, South Korea`);
    expect(text()).toContain("Expires in 7 min");
    expect(buttons()).toEqual(["Add", "No"]);
  });

  it("names only what the account service knows of who is asking, and nothing when it knows nothing", async () => {
    await setupCard("macos");
    expect(text()).toContain(`"${LABEL}"macOS`);
    expect(text()).not.toContain("macOS ·");
    fake.pcAddProofs = false;
    await mount();
    expect(text()).not.toContain("macOS");
    expect(text()).not.toContain("Expires in");
  });

  it.each([
    ["one a sign-in code listed while Step 2 was off (asking_until null: no window applies, and it may be a PC in use)", () => { fake.opensAll = false; }],
    ["one from an account service that names no window (no asking_until)", () => { fake.pcAddProofs = false; }],
  ] as const)("keeps the card as it was for %s: Add and No for ten minutes, then Remove from my account, never that a request ran out", async (_what, setUp) => {
    await signIn();
    setUp();
    await listedByDeviceCode();
    fake.opensAll = true;
    await mount();
    expect(buttons()).toEqual(["Add", "No"]);
    expect(text()).not.toContain("Expires in");
    now += 11 * MINUTE;
    await mount();
    expect(buttons()).toEqual(["Remove from my account"]);
    expect(text()).not.toContain("This request ran out");
    expect(text()).toContain(`Name the PC gave itself: "${LABEL}"`);
  });

  it("never says more than ten minutes are left, whatever the two clocks say", async () => {
    await signIn();
    await listedByDeviceCode();
    // the account service's clock runs three minutes ahead of this device's
    const row = fake.pcs(ACCOUNT)[0]!;
    row.added_at = new Date(now + 3 * MINUTE).toISOString();
    row.asking_since = now + 3 * MINUTE;
    await mount();
    expect(text()).toContain("Expires in 10 min");
  });

  it("shows the name the PC gave itself as one plain line, with no bidi controls", async () => {
    await signIn();
    await listedByDeviceCode(undefined, "desk\u202etxt.exe");
    await mount();
    expect(text()).toContain('Name the PC gave itself: "desktxt.exe"');
  });

  it("goes by the account service's own window: past its asking_until the request ran out, whatever this device's clock says of the listing", async () => {
    await signIn();
    await listedByDeviceCode();
    // the listing's window runs from the sign-in that made it; here that sign-in was made five minutes before it listed
    fake.pcs(ACCOUNT)[0]!.asking_since = now - 5 * MINUTE;
    now += 6 * MINUTE;
    await mount();
    expect(text()).toContain(RAN_OUT);
    expect(buttons()).toEqual(["No"]);
  });

  it("turns to the request ran out when the account service answers listing_expired to Add", async () => {
    await signIn();
    await listedByDeviceCode();
    useFetch((request) => new URL(request.url).pathname.endsWith("/admit") ? Promise.resolve(errJson("listing_expired", 409)) : fake.fetch(request));
    await mount();
    await press("Add");
    expect(text()).toContain(RAN_OUT);
    expect(text()).not.toContain("The PC could not be added.");
    expect(buttons()).toEqual(["No"]);
  });

  it("reads the listing again when the account service answers listing_changed to Add, and shows the one there now", async () => {
    await signIn();
    await listedByDeviceCode();
    let refuse = true;
    useFetch((request) => {
      if (refuse && new URL(request.url).pathname.endsWith("/admit")) { refuse = false; return Promise.resolve(errJson("listing_changed", 409)); }
      return fake.fetch(request);
    });
    await mount();
    const reads = fake.requests.filter((line) => line === "GET /v1/pcs").length;
    await press("Add");
    expect(fake.requests.filter((line) => line === "GET /v1/pcs").length).toBeGreaterThan(reads + 1);
    expect(text()).not.toContain("The PC could not be added.");
    expect(buttons()).toEqual(["Add", "No"]);
  });

  it("an own sign-in made days ago adds the PC with its registered key in one press: no Sign in again", async () => {
    await signIn();
    await registerKey();
    now += 3 * 24 * 60 * MINUTE;
    await listedByDeviceCode();
    await mount();
    await press("Add");
    expect([admits(), challenges()]).toEqual([1, 1]);
    expect(text()).not.toContain("Sign in again");
    expect(fake.pcs(ACCOUNT)[0]?.listed_by_device).toBe(false);
    expect(text()).toContain(`New PC added to your account: ${LABEL}`);
  });

  it("a fresh sign-in adds as before: no challenge is asked", async () => {
    await signIn();
    await registerKey();
    await listedByDeviceCode();
    await mount();
    await press("Add");
    expect([admits(), challenges()]).toEqual([1, 0]);
    expect(text()).toContain(`New PC added to your account: ${LABEL}`);
  });

  it("with an account service from before key proofs, an old sign-in with a key still gets Sign in again, asked once", async () => {
    fake.pcAddProofs = false;
    await signIn();
    await registerKey();
    now += 3 * 24 * 60 * MINUTE;
    await listedByDeviceCode();
    await mount();
    await press("Add");
    expect(text()).toContain("Sign in again to add it: your sign-in is more than ten minutes old.");
    expect(buttons()).toContain("Sign in again");
    expect(admits()).toBe(1);
    expect(fake.pcs(ACCOUNT)[0]?.listed_by_device).toBe(true);
  });

  it("an own sign-in of any age says No: the listing goes, with no Sign in again", async () => {
    await signIn();
    now += 3 * 24 * 60 * MINUTE;
    await listedByDeviceCode();
    await mount();
    await press("No");
    expect(text()).not.toContain("Sign in again");
    expect(fake.pcs(ACCOUNT)).toEqual([]);
  });

  it("PCR-1: with an account service from before, a removal from a sign-in older than ten minutes removes nothing, and says to sign in again", async () => {
    fake.pcAddProofs = false;
    await listedByDeviceCode();
    await signIn();
    now += 11 * MINUTE;
    await mount();
    await press("Remove from my account");
    expect(text()).toContain("Sign in again to remove it: your sign-in is more than ten minutes old.");
    expect(fake.pcs(ACCOUNT)).toHaveLength(1);
    // no sign-in in place here (no app, no PC window, no hosted shell): nothing to press but the removal again
    expect(buttons()).toEqual(["Remove from my account"]);
  });

  it("PCR-1: with an account service from before, Sign in again signs in fresh in place and removes the same PC", async () => {
    fake.pcAddProofs = false;
    await listedByDeviceCode();
    await signIn();
    now += 11 * MINUTE;
    keepShellAccount({
      signOut() {}, signOutEverywhere: async () => null, leave: async () => ({ left: true, message: null }), deleteAccount: async () => null,
      freshSignIn: async () => { await signIn(); return (await store.get("session")) ?? null; },
    });
    await mount();
    await press("Remove from my account");
    expect(fake.pcs(ACCOUNT)).toHaveLength(1);
    await press("Sign in again");
    expect(fake.requests.filter((request) => request === `DELETE /v1/pcs/${PC}`)).toHaveLength(2);
    expect(fake.pcs(ACCOUNT)).toEqual([]);
  });

  it("admits the PC with this own sign-in on Add: listed as the account's, new for 24 hours, told as new, and never opened by itself", async () => {
    await setupCard();
    let changed = 0;
    window.addEventListener("ovis:account-pcs-changed", () => { changed += 1; });
    await press("Add");
    // the account's PCs are read again wherever they are listed (the front page's Your PCs among them)
    expect(changed).toBeGreaterThan(0);
    // the account's admission, which the PC then takes with its own key's proof (ovis add waits for it): no confirm PUT
    expect(admits()).toBe(1);
    expect(fake.requests.filter((line) => line === `PUT /v1/pcs/${PC}`)).toHaveLength(1);
    expect(fake.pcs(ACCOUNT)[0]?.admitted_at).toBe(new Date(now).toISOString());
    const [listed] = await service.forSignIn((await service.session())!).listPcs();
    expect(listed?.server_id).toBe(PC);
    expect(listed?.unconfirmed).toBeUndefined();
    expect(Date.parse(listed!.new_until!)).toBe(now + PC_NEW_MS);
    expect(isNewAccountPc(listed!, now)).toBe(true);
    const row: MyPc = { server_id: PC, name: LABEL, state: "needs-approval", last_seen_at: new Date(now).toISOString(), added_at: listed!.added_at, new_until: listed!.new_until,
      listed: true, paired: false, linked: false, accountOpen: true, join: { server_public_key: "k", relay: "wss://relay.ovis.sh" } };
    expect(accountOpenablePcs([row], { account: ACCOUNT, devices: [], now })).toEqual([]);
    // the new-PC card with its one-tap removal takes the question's place
    expect(text()).toContain(`New PC added to your account: ${LABEL}`);
    expect(buttons()).toContain("I didn't add this");
    expect(buttons()).not.toContain("Add");
    // One press, with no number compared and no QR code scanned, proves nothing about whose PC it is
    await settle();
    expect(readSeenPcs(ACCOUNT).pcs).toEqual({});
  });

  it("keeps the new-PC card closed under the service's admission time, not this device's clock", async () => {
    await signIn();
    await listedByDeviceCode();
    // the admit's answer takes a second to come back: this device's clock has moved on by then
    useFetch(async (request) => {
      const answer = await fake.fetch(request);
      if (new URL(request.url).pathname.endsWith("/admit")) now += 1_000;
      return answer;
    });
    await mount();
    await press("Add");
    const close = closes();
    expect(close).toHaveLength(1);
    await act(async () => { close[0]!.click(); });
    // the directory's own row names the same admission, so the card closed here is closed for it too
    const [row] = await service.forSignIn((await service.session())!).listPcs();
    expect(row?.admitted_at).toBe(new Date(now - 1_000).toISOString());
    expect(localStorage.getItem(newPcNoticeKey(ACCOUNT, row!))).toBe("1");
  });

  it("removes the listing from the account on No and hides it, for good after a reload", async () => {
    await setupCard();
    await press("No");
    expect(fake.requests).toContain(`DELETE /v1/pcs/${PC}`);
    expect(fake.pcs(ACCOUNT)).toEqual([]);
    expect(buttons()).toEqual([]);
    await mount();
    expect(buttons()).toEqual([]);
    expect(text()).not.toContain(LABEL);
  });

  it("says why a sign-in too old cannot add it, signs in again on Sign in again, and adds it after", async () => {
    await signIn();
    now += 11 * MINUTE;
    await listedByDeviceCode();
    await mount();
    await press("Add");
    expect(text()).toContain("Sign in again to add it: your sign-in is more than ten minutes old.");
    expect(fake.pcs(ACCOUNT)[0]?.listed_by_device).toBe(true);
    // asked once, and refused
    expect(admits()).toBe(1);
    await press("Sign in again");
    expect(signInsAgain).toEqual(["github"]);
    // the sign-in comes back as a page load: the add it was for goes on by itself, once
    await signIn();
    await mount();
    expect(admits()).toBe(2);
    expect(fake.pcs(ACCOUNT)[0]?.listed_by_device).toBe(false);
    expect(text()).toContain(`New PC added to your account: ${LABEL}`);
    await mount();
    expect(admits()).toBe(2);
  });

  it("admits the PC for a sign-in without two-step in a used account (a Google sign-in never says): Add is offered from the start", async () => {
    await signIn("google");
    await listedByItsOwnSignIn();
    await listedByDeviceCode();
    await mount();
    expect(buttons()).toEqual(["Add", "No"]);
    expect(text()).toContain("Add this PC to your account?");
    expect(text()).not.toContain("two-step");
    await press("Add");
    expect(admits()).toBe(1);
    expect(fake.pcs(ACCOUNT).find((pc) => pc.server_id === PC)?.listed_by_device).toBe(false);
    expect(text()).toContain(`New PC added to your account: ${LABEL}`);
  });

  it("says when the account added as many PCs as it may today, and admits nothing", async () => {
    await signIn();
    // three PCs added in one press today, the most an account adds in a day
    const token = fake.issueToken(ACCOUNT);
    for (let i = 0; i < 3; i++) {
      const id = await putPc(token, generateKeyPair().publicKey, `Desk ${i}`);
      expect((await fake.fetch(`${ORIGIN}/v1/pcs/${id}/admit`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" })).ok).toBe(true);
    }
    await listedByDeviceCode();
    await mount();
    await press("Add");
    expect(text()).toContain("This account has added as many PCs as it can today. Try again later.");
    expect(text()).not.toContain("The PC could not be added.");
    expect(buttons()).toEqual(["Add", "No"]);
    expect(fake.pcs(ACCOUNT).find((pc) => pc.server_id === PC)?.listed_by_device).toBe(true);
  });

  it("says a refused or failed admit could not add the PC, and keeps Add and No", async () => {
    await signIn();
    await listedByDeviceCode();
    useFetch((request) => new URL(request.url).pathname.endsWith("/admit") ? Promise.resolve(errJson("internal_error", 500, "down")) : fake.fetch(request));
    await mount();
    await press("Add");
    expect(text()).toContain("The PC could not be added. Try again.");
    expect(buttons()).toEqual(["Add", "No"]);
    expect(fake.pcs(ACCOUNT)[0]?.listed_by_device).toBe(true);
  });

  it("says what an account service that still asks for two-step answered, never to sign in again, and admits nothing", async () => {
    fake.admitAsksTwoStep = true;
    await signIn();
    await listedByItsOwnSignIn();
    await listedByDeviceCode();
    await mount();
    await press("Add");
    expect(text()).toContain("This account has no two-step sign-in to add it here. Add it with the number on the PC's screen.");
    expect(buttons()).not.toContain("Sign in again");
    expect(buttons()).toContain("No");
    expect(fake.pcs(ACCOUNT).find((pc) => pc.server_id === PC)?.listed_by_device).toBe(true);
    expect(text()).toContain(`Name the PC gave itself: "${LABEL}"`);
  });

  /** another device said No to the listing this card shows, and the PC listed itself again: a new listing behind the same card */
  async function replacedBehindTheCard(): Promise<string> {
    const shown = fake.pcs(ACCOUNT)[0]!.listing_id!;
    expect((await fake.fetch(`${ORIGIN}/v1/pcs/${PC}`, { method: "DELETE", headers: { authorization: `Bearer ${fake.issueToken(ACCOUNT)}` } })).status).toBe(204);
    await listedByDeviceCode();
    expect(fake.pcs(ACCOUNT)[0]!.listing_id).not.toBe(shown);
    return shown;
  }

  /** the account service as this device calls it, each write to /v1/pcs recorded with what it named */
  function recorded(): { method: string; url: URL; body: Record<string, unknown> | null }[] {
    const sent: { method: string; url: URL; body: Record<string, unknown> | null }[] = [];
    useFetch(async (request) => {
      const url = new URL(request.url);
      if (request.method !== "GET" && url.pathname.startsWith("/v1/pcs/")) {
        const raw = await request.clone().text();
        sent.push({ method: request.method, url, body: raw === "" ? null : JSON.parse(raw) as Record<string, unknown> });
      }
      return fake.fetch(request);
    });
    return sent;
  }

  it("account#67: Add admits only the listing its card showed: a replacement is not admitted, and the card shows it as it is now", async () => {
    fake.completions = true;
    await signIn();
    await listedByDeviceCode();
    const sent = recorded();
    await mount();
    await replacedBehindTheCard();
    await press("Add");
    // the admit names no listing, so the listing is read first: one that is not the card's is not admitted
    expect(sent).toEqual([]);
    expect(admits()).toBe(0);
    expect(fake.pcs(ACCOUNT)[0]?.listed_by_device).toBe(true);
    expect(text()).not.toContain("The PC could not be added.");
    expect(text()).not.toContain("New PC added to your account");
    expect(buttons()).toEqual(["Add", "No"]);
  });

  it("an Add refused as the sign-in's age because the listing was replaced meanwhile reads the listing again, and asks no sign-in", async () => {
    fake.completions = true;
    await signIn();
    await listedByDeviceCode();
    useFetch(async (request) => {
      // a key proof signs the listing it read: another one in its place by the time it arrives is refused as session_not_fresh
      if (new URL(request.url).pathname.endsWith("/admit")) { await replacedBehindTheCard(); return errJson("session_not_fresh", 403); }
      return fake.fetch(request);
    });
    await mount();
    await press("Add");
    expect(text()).not.toContain("Sign in again");
    expect(buttons()).toEqual(["Add", "No"]);
    expect(fake.pcs(ACCOUNT)[0]?.listed_by_device).toBe(true);
  });

  it("account#67: No names the listing its card showed: a replacement is not removed, and the card shows it as it is now", async () => {
    fake.completions = true;
    await signIn();
    await listedByDeviceCode();
    const sent = recorded();
    await mount();
    const shown = await replacedBehindTheCard();
    await press("No");
    expect(sent.filter((each) => each.method === "DELETE").map((each) => `${each.url.pathname}${each.url.search}`)).toEqual([`/v1/pcs/${PC}?listing_id=${shown}`]);
    expect(fake.pcs(ACCOUNT)).toHaveLength(1);
    expect(fake.pcs(ACCOUNT)[0]!.listing_id).not.toBe(shown);
    expect(fake.requests.lastIndexOf("GET /v1/pcs")).toBeGreaterThan(fake.requests.lastIndexOf(`DELETE /v1/pcs/${PC}`));
    expect(text()).not.toContain("The PC could not be removed.");
    expect(buttons()).toEqual(["Add", "No"]);
  });

  it.each([
    ["no listing (an older Ovis saved it)", {}],
    ["another listing", { listing_id: "0".repeat(32) }],
  ] as const)("C1: an Add kept across Sign in again for %s never confirms the listing there now: it waits for a fresh press", async (_saved, kept) => {
    fake.completions = true;
    await signIn();
    await listedByDeviceCode();
    sessionStorage.setItem("ovis:confirm-pc", JSON.stringify({ account: ACCOUNT, server_id: PC, ...kept }));
    await mount();
    expect(fake.requests.filter((line) => line === `PUT /v1/pcs/${PC}`)).toHaveLength(1);
    expect(admits()).toBe(0);
    expect(fake.pcs(ACCOUNT)[0]?.listed_by_device).toBe(true);
    expect(buttons()).toEqual(["Add", "No"]);
  });

  it("offers nothing to press to a device code's sign-in", async () => {
    await listedByDeviceCode();
    const token = fake.issueToken(ACCOUNT, { device: true });
    await store.set("session", { account: ACCOUNT, service: ORIGIN, provider: "github", sign_in_id: "device", access_token: token, refresh_token: "r", expires_at: now + 60 * MINUTE });
    await mount();
    expect(buttons()).toEqual([]);
    expect(fake.requests.filter((line) => line.startsWith("PUT ") || line.startsWith("DELETE "))).toHaveLength(1);
  });
});

describe("a PC that asks to be added to an account with a signed list", () => {
  /** what the account service carries with a PC's post, for a PC that joined with an invite: the invite's key and the line's own signature */
  let carried: { invite: string; invite_proof: string; key?: string; enc?: string; card?: string } | null = null;
  const listStopped = () => errJson("list_stopped", 503, "stopped");

  async function listAccount(lies: {
    admit?: () => Response;
    noPosts?: boolean;
    entries?: () => Response | null | Promise<Response | null>;
    onAdmit?: () => void;
    onPosts?: () => Response | undefined;
    deferPost?: true;
  } = {}) {
    fake.listAccounts = "*";
    carried = null;
    await signIn();
    await registerKey();
    const pc = await askingPc();
    let play: ReturnType<typeof pcComparing> | undefined;
    const opened: string[] = [];
    useFetch(async (request) => {
      const path = new URL(request.url).pathname;
      if (lies.admit !== undefined && path.endsWith("/admit")) return lies.admit();
      if (lies.noPosts && request.method === "GET" && path.endsWith("/posts")) return Response.json({ posts: [] });
      if (request.method === "GET" && path.endsWith("/posts")) { const said = lies.onPosts?.(); if (said !== undefined) return said; }
      if (lies.onAdmit !== undefined && request.method === "POST" && path.endsWith("/admit")) { const answer = await fake.fetch(request.clone()); if (answer.ok) lies.onAdmit(); return answer; }
      if (request.method === "POST" && path.endsWith("/entries")) { const said = await lies.entries?.(); if (said) return said; }
      if (request.method === "POST" && path.endsWith("/attempt") && (await request.clone().json() as { reveal?: string }).reveal === undefined) opened.push(path);
      const answer = await fake.fetch(request.clone());
      if (request.method === "POST" && path.endsWith("/attempt")) await play?.answer();
      if (carried !== null && request.method === "GET" && path.endsWith("/posts") && answer.ok) {
        const body = await answer.json() as { posts: Record<string, unknown>[] };
        return Response.json({ ...body, posts: body.posts.map((post) => post.endpoint === pc.endpoint ? { ...post, ...carried } : post) });
      }
      return answer;
    });
    const list = accountList({ service, accountStore: store, listStore: memoryListStore(), lock: memoryListLock(), now: () => now, genesis: () => "always", durable: async () => true, names: () => ({ label: "Phone", os: "ios" }) });
    await list.sync();
    setPageAccountList(list);
    const held = () => fake.accountList(ACCOUNT)!;
    const postNow = async (): Promise<void> => { await postPcKeys(fake.fetch, ORIGIN, fake.issueToken(ACCOUNT, { device: true }), pc, held().id); };
    if (lies.deferPost !== true) await postNow();
    play = pcComparing({ fake, origin: ORIGIN } as unknown as Parameters<typeof pcComparing>[0], pc, held().id);
    const pcAdmits = (): number => fake.requests.filter((line) => line === `POST /v1/pcs/${pc.server_id}/admit`).length;
    return { pc, play, list, held, pcAdmits, postNow, opened: () => opened.length };
  }

  /** An invite this device made, and the line's own proof for `target` (default: `pc`), carried with the PC's post. */
  async function invitedBy(
    list: Awaited<ReturnType<typeof listAccount>>["list"],
    target: Awaited<ReturnType<typeof listAccount>>["pc"],
  ) {
    const made = await makeInvite(list, { auto: false });
    if (!made.made) throw new Error(`no invite was made: ${made.why}`);
    const line = await readJoinLine(made.invite.line, { service: ORIGIN, followsLists: true });
    carried = { invite: made.invite.key, invite_proof: await line.signLineProof({ server_id: target.server_id, card: target }) };
    return { invite: made.invite, line };
  }

  const digitsShown = (): string => textOf(page.one('[class="relay-shell-digits"]')).replaceAll(" ", "");
  const title = (): string => textOf(page.one("[data-unconfirmed-pc]").querySelectorAll("span")[1]!);

  it("shows the number both screens have before anything is added, and signs the PC into the list at the second Add", async () => {
    const { pc, play, list, held, pcAdmits } = await listAccount();
    await mount();
    await press("Add");
    expect(await play.digits()).toBe(digitsShown());
    expect(text()).toContain("Check that the PC shows this number and confirm it there, then Add");
    expect(buttons()).toEqual(["Add", "Not the same"]);
    expect([pcAdmits(), held().entries.length]).toEqual([0, 1]);
    await press("Add");
    expect([pcAdmits(), held().entries.length]).toEqual([1, 2]);
    expect(list.view().pcs.map((row) => [row.endpoint, row.name?.label])).toEqual([[pc.endpoint, "PC"]]);
    // a number was compared on both screens: this device's own record of its PCs says that it added this one
    await settle();
    expect(readSeenPcs(ACCOUNT).pcs[pc.endpoint]).toEqual({ how: "added" });
    expect(cardsFor(pc.server_id)).toEqual([]);
  });

  it("adds nothing where the person says the numbers are not the same", async () => {
    const { held, pcAdmits } = await listAccount();
    await mount();
    await press("Add");
    await press("Not the same");
    expect(text()).toContain("The numbers did not match. This PC was not added.");
    expect([pcAdmits(), held().entries.length]).toEqual([0, 1]);
    expect(readSeenPcs(ACCOUNT).pcs).toEqual({});
    expect(digits()).toEqual([]);
  });

  it("adds a PC that joined with this account's invite at one press, with no number, where the line itself signed for it, and ends the invite", async () => {
    const { pc, list, held, pcAdmits } = await listAccount();
    await invitedBy(list, pc);
    await mount();
    expect(text()).toContain("Add this PC to your account? (joined with your invite)");
    const before = held().entries.length;
    await press("Add");
    expect(digits()).toEqual([]);
    expect([pcAdmits(), held().entries.length - before]).toEqual([1, 2]);
    expect(list.view().pcs.map((row) => row.endpoint)).toEqual([pc.endpoint]);
    expect(listView(held().state).invites.map((row) => row.refusal)).toEqual(["invite_revoked"]);
    await settle();
    expect(readSeenPcs(ACCOUNT).pcs[pc.endpoint]).toEqual({ how: "invited" });
  });

  it("says whose invite the PC joined with: this device's, another device's by its name, or the account's where no name can be read", () => {
    const t = (k: string, vars?: Record<string, string | number>): string => translate("en", k, vars);
    const members = [{ key: "mine", self: true, name: { label: "Dana's Mac" } }, { key: "phone", self: false, name: { label: "Dana's phone" } }, { key: "unnamed", self: false, name: null }];
    expect(invitedTitle(t, { by: "mine" }, members)).toBe("Add this PC to your account? (joined with your invite)");
    expect(invitedTitle(t, { by: "phone" }, members)).toBe("Add this PC to your account? (joined with the invite from Dana's phone)");
    for (const by of ["unnamed", "gone", null]) expect(invitedTitle(t, { by }, members)).toBe("Add this PC to your account? (joined with an invite of your account)");
  });

  it("is drawn again when the line's proof comes after the card, and when the invite is over: it says so only while it holds", async () => {
    const { pc, list } = await listAccount();
    await mount();
    expect(title()).toBe("Add this PC to your account?");
    const { invite } = await invitedBy(list, pc);
    await focusWindow();
    expect(title()).toBe("Add this PC to your account? (joined with your invite)");
    expect(text()).not.toContain("entered the code it showed");
    now = (invite.exp + 1) * 1000;
    await focusWindow();
    expect(title()).toBe("Add this PC to your account?");
  });

  it("signs for the card that was shown and no other: a post with other keys under the same relay key is drawn again, and nothing is added at that press", async () => {
    const { pc, list, held, pcAdmits } = await listAccount();
    const { invite, line } = await invitedBy(list, pc);
    await mount();
    expect(title()).toBe("Add this PC to your account? (joined with your invite)");
    // the PC posted again, with other keys and a proof of the line for them, after the card was drawn
    const other = await askingPc();
    const card = await signCard({ key: other.key, enc: other.enc, list: held().id, endpoint: pc.endpoint, invite: null }, other.signs);
    carried = { invite: invite.key, invite_proof: await line.signLineProof({ server_id: pc.server_id, card: { key: other.key, enc: other.enc, endpoint: pc.endpoint } }), key: other.key, enc: other.enc, card };
    const before = held().entries.length;
    await press("Add");
    expect([pcAdmits(), held().entries.length]).toEqual([0, before]);
    expect(list.view().pcs).toEqual([]);
  });

  it("writes the invited record before the card goes: a card is never dismissed while the record waits for another tab", async () => {
    const { pc, list } = await listAccount();
    const locks = Promise.withResolvers<void>();
    Object.defineProperty(page.window.navigator, "locks", { value: { request: async (_name: string, work: () => Promise<void>) => { await locks.promise; return work(); } }, configurable: true });
    await invitedBy(list, pc);
    await mount();
    const add = buttonElements().filter((node) => textOf(node).trim() === "Add")[0]!;
    await act(async () => { void add.click(); });
    await until(() => list.view().pcs.length > 0, "the PC is in the list");
    expect(list.view().pcs.map((row) => row.endpoint)).toEqual([pc.endpoint]);
    expect(cardsFor(pc.server_id)).toHaveLength(1);
    locks.resolve();
    await until(cardsIdle, "the Add is done");
    expect(readSeenPcs(ACCOUNT).pcs[pc.endpoint]).toEqual({ how: "invited" });
    expect(cardsFor(pc.server_id)).toEqual([]);
  });

  it("ends the invite at the account service too once its PC was added at one press, and stays with Try again where the list did not take the entry", async () => {
    let stopped = false;
    const { pc, list, held, pcAdmits } = await listAccount({ entries: () => stopped ? listStopped() : null });
    await invitedBy(list, pc);
    stopped = true;
    await mount();
    await press("Add");
    expect(text()).toContain("is not in your account's list yet. Try again.");
    await focusWindow();
    expect(cardsFor(pc.server_id)).toHaveLength(1);
    stopped = false;
    await press("Try again");
    expect([pcAdmits(), list.view().pcs.map((row) => row.endpoint), listView(held().state).invites.map((row) => row.refusal)]).toEqual([1, [pc.endpoint], ["invite_revoked"]]);
    expect(readSeenPcs(ACCOUNT).pcs[pc.endpoint]).toEqual({ how: "invited" });
    await settle();
    const open = await (await fake.fetch(`${ORIGIN}/v1/pc-invites`, { headers: { authorization: `Bearer ${fake.issueToken(ACCOUNT)}` } })).json() as { invites: unknown[] };
    expect(open.invites).toEqual([]);
  });

  it("stops offering the one-press Add at the invite's end by its own clock, also where the posts cannot be read then", async () => {
    let down = false;
    const { pc, list, postNow } = await listAccount({ deferPost: true, onPosts: () => down ? errJson("unavailable", 503, "") : undefined });
    const { invite } = await invitedBy(list, pc);
    now = (invite.exp - 60) * 1000;
    await postNow();
    now = invite.exp * 1000 - 10;
    await mount();
    expect(title()).toBe("Add this PC to your account? (joined with your invite)");
    down = true;
    now = (invite.exp + 5) * 1000;
    const deadline = Date.now() + 5_000;
    while (title() !== "Add this PC to your account?" && Date.now() < deadline) await settle();
    expect(title()).toBe("Add this PC to your account?");
  });

  it("offers no Try again on a kept card whose invite ended after the admission: only No, which removes the PC", async () => {
    let end: (() => void) | null = null;
    const { pc, list, held } = await listAccount({ onAdmit: () => end?.() });
    const { invite } = await invitedBy(list, pc);
    end = () => { now = (invite.exp + 5) * 1000; };
    await mount();
    await press("Add");
    expect(text()).toContain(RAN_OUT);
    expect(buttons()).toEqual(["No"]);
    expect(held().state.pcs[pc.endpoint]).toBeUndefined();
  });

  it("adds nothing where the number ran out while the press looked up the PC's invite", async () => {
    let late = false;
    const { pc, held, pcAdmits } = await listAccount({ onPosts: () => { if (late) now += 121_000; return undefined; } });
    await mount();
    await press("Add");
    expect(buttons()).toEqual(["Add", "Not the same"]);
    late = true;
    await press("Add");
    expect(text()).toContain("That number ran out. Press Add for a new one; if the PC already said the numbers match, start again on the PC.");
    expect([pcAdmits(), held().entries.length, readSeenPcs(ACCOUNT).pcs[pc.endpoint]]).toEqual([0, 1, undefined]);
  });

  it("asks for the number, as for any PC that asks, where the invite's proof is another PC's", async () => {
    const { list } = await listAccount();
    await invitedBy(list, await askingPc());
    await mount();
    expect(text()).not.toContain("joined with your invite");
    await press("Add");
    expect(text()).toContain("Check that the PC shows this number and confirm it there, then Add");
    expect(list.view().pcs).toEqual([]);
  });

  it("asks for three numbers at most per card, counted across Not the same: then only No is offered", async () => {
    const { held, pcAdmits, opened } = await listAccount();
    await mount();
    for (let round = 0; round < 3; round++) {
      await press("Add");
      expect(buttons()).toEqual(["Add", "Not the same"]);
      await press("Not the same");
    }
    expect(text()).toContain("Too many tries for this PC. Start again on the PC in a few minutes.");
    expect(buttons()).toEqual(["No"]);
    expect([opened(), pcAdmits(), held().entries.length]).toEqual([3, 0, 1]);
  });

  it("adds nothing at a press after the number ran out, whatever the timer did not draw yet", async () => {
    const { held, pcAdmits } = await listAccount();
    await mount();
    await press("Add");
    expect(buttons()).toEqual(["Add", "Not the same"]);
    now += 121_000;
    await press("Add");
    expect(text()).toContain("That number ran out. Press Add for a new one; if the PC already said the numbers match, start again on the PC.");
    expect([pcAdmits(), held().entries.length]).toEqual([0, 1]);
  });

  it("turns to the request ran out where the account service answers listing_expired to the Add beside the number", async () => {
    const { held } = await listAccount({ admit: () => errJson("listing_expired", 409) });
    await mount();
    await press("Add");
    await press("Add");
    expect(text()).toContain(RAN_OUT);
    expect(text()).not.toContain("The PC could not be added. Try again.");
    expect(held().entries.length).toBe(1);
  });

  it("never falls through to the directory's admission alone where the account has a list and the PC's post is gone", async () => {
    const { held, pcAdmits } = await listAccount({ noPosts: true });
    await mount();
    await press("Add");
    expect(text()).toContain("The PC did not answer. Start again on the PC.");
    expect([pcAdmits(), held().entries.length]).toEqual([0, 1]);
  });

  it("stays, once the account admitted the PC and the list did not take its entry, and Try again places it with no second admission", async () => {
    let stopped = true;
    const { pc, list, held, pcAdmits } = await listAccount({ entries: () => stopped ? listStopped() : null });
    await mount();
    await press("Add");
    await press("Add");
    expect(text()).toContain("The account service cannot change the list right now.");
    expect(text()).toContain("is not in your account's list yet. Try again.");
    expect(buttons()).toEqual(["Try again", "No"]);
    await focusWindow();
    expect(cardsFor(pc.server_id)).toHaveLength(1);
    stopped = false;
    await press("Try again");
    expect([pcAdmits(), held().entries.length, list.view().pcs.map((row) => row.endpoint)]).toEqual([1, 2, [pc.endpoint]]);
    expect(readSeenPcs(ACCOUNT).pcs[pc.endpoint]).toEqual({ how: "added" });
    expect(cardsFor(pc.server_id)).toEqual([]);
  });

  it("keeps what it places across a read of the account's PCs that comes while the entry goes out: Try again stays", async () => {
    let stopped = true;
    const { pc, list } = await listAccount({ entries: async () => {
      if (!stopped) return null;
      await act(async () => { page.window.dispatchEvent(new page.window.Event("focus")); });
      for (let turns = 0; turns < 50; turns++) await new Promise((resolve) => setTimeout(resolve, 0));
      return listStopped();
    } });
    await mount();
    await press("Add");
    await press("Add");
    const deadline = Date.now() + 5_000;
    while (!text().includes("The account service cannot change the list right now.") && Date.now() < deadline) await settle();
    expect(cardsFor(pc.server_id)).toHaveLength(1);
    expect(buttons()).toEqual(["Try again", "No"]);
    stopped = false;
    await press("Try again");
    expect(list.view().pcs.map((row) => row.endpoint)).toEqual([pc.endpoint]);
  });

  it("removes the admitted PC from the account at No on a card kept after the list did not take its entry", async () => {
    const { pc } = await listAccount({ entries: listStopped });
    await mount();
    await press("Add");
    await press("Add");
    expect(buttons()).toEqual(["Try again", "No"]);
    await press("No");
    expect([fake.pcs(ACCOUNT).map((row) => row.server_id), cardsFor(pc.server_id)]).toEqual([[], []]);
  });

  it("says so where the PC does not answer, and shows no number", async () => {
    const { play, held, pcAdmits } = await listAccount();
    play.answer = async () => false;
    await mount({ numberWaitMs: 0 });
    await press("Add");
    expect(text()).toContain("The PC did not answer. Start again on the PC.");
    expect(digits()).toEqual([]);
    expect([pcAdmits(), held().entries.length]).toEqual([0, 1]);
  });
});
