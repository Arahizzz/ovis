import { afterEach, beforeEach, describe, expect, it, jest, mock } from "bun:test";
import { act, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { openPage, reactProps, type Page } from "../lib/page.fixture.ts";
import { withGlobals } from "../lib/test-helpers.ts";
import type { AccountList } from "../lib/account/accountList.ts";
import { LIST_WRITE_WAITING_EVENT } from "../lib/account/listWrite.ts";
import type { MyPc } from "../lib/account/myPcs.ts";
import { setPageAccountList } from "../lib/account/pageList.ts";
import { endPairCodeComposition, typePairCode } from "../lib/pairCodeInput.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { signInLink } from "./ConnectPhoneDialog.tsx";
import { keyIdGroups } from "./KeyId.tsx";
import * as AccountJoinRequestsModule from "./AccountJoinRequests.tsx";
import { ADD_PC_FROM_KEY } from "./MachineSidebar.tsx";
import * as NewPcNoticesModule from "./NewPcNotices.tsx";
import { leaveAddEntry, RelayShell, type RelayShellProps } from "./RelayShell.tsx";
import * as UnconfirmedPcNoticesModule from "./UnconfirmedPcNotices.tsx";

const EXPECTED = "0123456789abcdef0123456789abcdef";
const RECEIVED = "01234567ffffcdef0123456789abeeee";
const none = () => {};
const props = (state: RelayShellProps["state"]): RelayShellProps => ({ state, scoped: true, iosTab: false, onPair: none, onRetry: none, onCancel: none, onBack: none, onForget: none, onUpdate: none, onMatch: none, onCodeStart: none, onCodeSubmit: none, onCodeMatch: none });
const deviceOf = (server_id: string, name: string, relay = "wss://relay.example") => ({ server_id, server_public_key: "k", relay, name, device_id: "0".repeat(16), label: "Phone" }) as unknown as Extract<RelayShellProps["state"], { kind: "list" }>["devices"][number];

let staticPage: Page | undefined;
afterEach(async () => {
  const page = staticPage;
  staticPage = undefined;
  await page?.close();
});

const render = (shown: RelayShellProps): string => {
  if (staticPage === undefined) {
    staticPage = openPage("https://app.ovis.sh/");
    staticPage.window.happyDOM.setViewport({ width: 390, height: 844 });
  }
  return renderToStaticMarkup(createElement(SettingsProvider, { children: createElement(RelayShell, shown) }));
};

describe("the front page's account part", () => {
  const pc = (server_id: string, name: string, state: "paired" | "needs-approval" | "offline" | "needs-update", paired = state === "paired") => ({ server_id, name, state, last_seen_at: null, added_at: null, listed: true, paired, linked: paired });
  const tabsOf = (html: string) => [...html.matchAll(/<button type="button" aria-pressed="(true|false)" data-tab="(\w+)">([^<]+)</g)].map(([, pressed, tab, label]) => [tab, label, pressed]);
  const panelOf = (html: string, tab: string): string => /<div class="connect-start-panel" data-tab-panel="(\w+)">/.exec(html)?.[1] === tab ? html.slice(html.indexOf(`data-tab-panel="${tab}"`)) : "";
  const viewOf = (html: string): string | null => /data-view="([\w-]+)"/.exec(shownOf(html))?.[1] ?? null;
  const titleOf = (html: string): string | undefined => html.match(/<h1[^>]*>([^<]+)<\/h1>/)?.[1];
  const rowsOf = (html: string) => [...html.matchAll(/<a class="relay-add-saved-pc" href="([^"]+)">([\s\S]*?)<\/a>/g)].map(([, href, inner]) => [href, inner!.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, " ").trim().replace(/\s+/g, " ")]);
  const ways = (html: string) => [...html.matchAll(/<button type="button" class="relay-add-way" data-action="([\w-]+)"/g)].map(([, action]) => action);
  const front = (state: RelayShellProps["state"], extra: Partial<RelayShellProps> = {}) => render({ ...props(state), scoped: false, onSignIn: none, ...extra });

  it("offers GitHub alone until the service is set up for Apple", () => {
    const html = front({ kind: "empty", account: { kind: "signed-out", error: null } });
    expect(html).toContain("Continue with GitHub");
    expect(html).not.toContain("Continue with Apple");
  });

  it("opens signed out with no PC saved here on Connect a PC: the three tabs, Ovis relay chosen, the sign-in inside it and no list", () => {
    const html = front({ kind: "empty", account: { kind: "signed-out", error: null } }, { accountProviders: ["github", "apple"] });
    expect(html).toContain('data-account-state="signed-out"');
    expect([viewOf(html), titleOf(html)]).toEqual(["add-pc", "Connect a PC"]);
    expect(html.match(/<h1/g)).toHaveLength(1);
    expect(html).not.toContain('aria-label="Back"');
    expect(tabsOf(html)).toEqual([["relay", "Ovis relay", "true"], ["tailscale", "Tailscale", "false"], ["ssh", "SSH", "false"]]);
    const relay = panelOf(html, "relay");
    const buttons = [...relay.matchAll(/<button type="button" class="([^"]+)"[^>]*>(?:<svg[\s\S]*?<\/svg>)?(Continue with [^<]+)</g)].map(([, kind, label]) => [kind, label]);
    expect(buttons).toEqual([["btn account-provider", "Continue with GitHub"], ["btn account-provider", "Continue with Apple"]]);
    expect(relay.indexOf("Continue with Apple")).toBeLessThan(relay.indexOf("First time? Your account is made right away."));
    expect(ways(relay)).toEqual([]);
    expect(relay).toMatch(/<button type="button" class="connect-address-link" data-action="add-code" aria-expanded="false">Pair with a code<\/button>/);
    for (const absent of ["Your PCs, anywhere.", "Sign in to your Ovis account", "Start without signing in", "relay-shell-pc", "relay-add-saved", "acct_"]) expect(html).not.toContain(absent);
  });

  it("opens signed out on My PCs once this device saved a PC, its pairings by their pages and Add PC under them, the sign-in behind it", () => {
    const two = front({ kind: "list", devices: [deviceOf("a".repeat(32), "p620"), deviceOf("b".repeat(32), "nuc")], account: { kind: "signed-out", error: null } });
    expect([viewOf(two), titleOf(two)]).toEqual(["my-pcs", "Your PCs"]);
    expect(rowsOf(two)).toEqual([[`/s/${"a".repeat(32)}/`, "p620 Relay"], [`/s/${"b".repeat(32)}/`, "nuc Relay"]]);
    expect(shownOf(two)).not.toContain("Continue with GitHub");
    expect(shownOf(two)).not.toContain("data-tab=");
    expect(two).toMatch(/<div class="my-pcs-add"><button type="button" class="btn btn-primary" data-action="add-pc">(<svg[\s\S]*?<\/svg>)?Add PC<\/button><\/div><\/div>/);
    expect(two).not.toContain("<details");
    const ended = front({ kind: "list", devices: [deviceOf("a".repeat(32), "p620")], account: { kind: "signed-out", error: "Your sign-in ended." } });
    expect(ended).toContain('role="alert">Your sign-in ended.');
    const accountless = render({ ...props({ kind: "list", devices: [deviceOf("a".repeat(32), "p620")] }), scoped: false });
    expect(accountless).toContain(`href="/s/${"a".repeat(32)}/"`);
    expect(viewOf(accountless)).toBeNull();
  });

  it("returns to Connect a PC after sign-out when nothing is saved here, and stays on My PCs when something is", () => {
    const devices = [deviceOf("a".repeat(32), "p620"), deviceOf("b".repeat(32), "nuc")];
    const signedIn = front({ kind: "list", devices, account: { kind: "signed-in", provider: "github", error: null, pcs: [pc("a".repeat(32), "p620", "paired")] } });
    expect(viewOf(signedIn)).toBe("my-pcs");
    expect(shownOf(signedIn)).not.toContain("Continue with GitHub");
    const after = front({ kind: "list", devices, account: { kind: "signed-out", error: null } });
    expect(viewOf(after)).toBe("my-pcs");
    expect(after).not.toContain("Sign out");
    const none_ = front({ kind: "empty", account: { kind: "signed-out", error: null } });
    expect(tabsOf(none_).map(([tab, , pressed]) => [tab, pressed])).toEqual([["relay", "true"], ["tailscale", "false"], ["ssh", "false"]]);
    expect(panelOf(none_, "relay")).toContain("Continue with GitHub");
  });

  it("opens signed in with no PC on My PCs with nothing listed, saying what to do on the PC, and Add PC", () => {
    const html = front({ kind: "empty", account: { kind: "signed-in", provider: "google", error: null, pcs: [] } });
    expect(html).toContain('data-account-state="signed-in"');
    expect([viewOf(html), titleOf(html)]).toEqual(["my-pcs", "Your PCs"]);
    expect(shownOf(html).match(/<h1/g)).toHaveLength(1);
    expect(shownOf(html)).not.toContain("data-tab=");
    expect(html).toContain("Sign in with the same account on the PC where Ovis runs");
    expect(rowsOf(html)).toEqual([]);
    expect(html).toContain('data-action="add-pc"');
    expect(shownOf(html)).not.toContain("Continue with");
  });

  it("says of a PC what this device found first: its Ovis too old, a check that found it off or on, then the account's word", () => {
    const join = { server_public_key: "k", relay: "wss://relay.example" };
    const outdated = Object.assign(deviceOf("a".repeat(32), "old-desk"), { observed_version: { version: "0.4.0", outdated: true } });
    const pcStatus = new Map([["a".repeat(32), { kind: "answered", route: "relay", rttMs: 40 }], ["c".repeat(32), { kind: "offline", reason: "pc" }], ["d".repeat(32), { kind: "answered", route: "relay", rttMs: 40 }]] as const);
    const account = { kind: "signed-in" as const, provider: "github" as const, error: null, pcs: [{ ...pc("c".repeat(32), "desk", "needs-approval"), join }, { ...pc("d".repeat(32), "attic", "offline"), join }] };
    const html = front({ kind: "list", devices: [outdated], account }, { pcStatus });
    expect(rowsOf(html)).toEqual([[`/s/${"a".repeat(32)}/`, "old-desk Relay Update needed"], [`/s/${"c".repeat(32)}/`, "desk Relay Off"], [`/s/${"d".repeat(32)}/`, "attic Relay On"]]);
    const out = front({ kind: "list", devices: [outdated], account: { kind: "signed-out", error: null } }, { pcStatus });
    expect(rowsOf(out)).toEqual([[`/s/${"a".repeat(32)}/`, "old-desk Relay Update needed"]]);
  });

  it("says of a PC that the account's list does not hold that it is not in the list yet, and of a list this device cannot read, above the rows", () => {
    const join = { server_public_key: "k", relay: "wss://relay.example" };
    const pcs = [{ ...pc("c".repeat(32), "desk", "needs-approval"), join, byList: true as const }, { ...pc("d".repeat(32), "old-box", "needs-approval"), join, notInList: true as const }];
    const html = front({ kind: "empty", account: { kind: "signed-in", provider: "github", error: null, pcs } });
    expect(rowsOf(html)).toEqual([[`/s/${"c".repeat(32)}/`, "desk Relay On"], [`/s/${"d".repeat(32)}/`, "old-box Relay Not in your account&#x27;s list yet On"]]);
    expect(html).not.toContain("data-list-unread");
    const marked = [{ ...pc("c".repeat(32), "desk", "needs-approval"), join, notInList: true as const }, { ...pc("d".repeat(32), "old-box", "needs-approval"), join, notInList: true as const }];
    const newer = front({ kind: "empty", account: { kind: "signed-in", provider: "github", error: null, pcs: marked, list: "newer" } });
    expect(newer).toContain("This device cannot read your account&#x27;s list. Update the app.");
    expect(rowsOf(newer).map(([, text]) => text)).toEqual(["desk Relay Not in your account&#x27;s list yet On", "old-box Relay Not in your account&#x27;s list yet On"]);
    const damaged = front({ kind: "empty", account: { kind: "signed-in", provider: "github", error: null, pcs: marked, list: "damaged" } });
    expect(damaged).toMatch(/data-list-unread="damaged"[^>]*>This device cannot read your account&#x27;s list\. Sign out and in again on this device, then allow it from another device\.</);
  });

  it("lists on My PCs this device's own PCs and then the account's it can open, each once, by way and state, whatever the address", () => {
    const devices = [deviceOf("a".repeat(32), "p620"), deviceOf("b".repeat(32), "nuc")];
    const pcStatus = new Map([["a".repeat(32), { kind: "answered", route: "relay", rttMs: 40 }], ["b".repeat(32), { kind: "offline", reason: "pc" }]] as const);
    const join = { server_public_key: "k", relay: "wss://relay.example" };
    const account = { kind: "signed-in" as const, provider: "github" as const, error: null, pcs: [pc("a".repeat(32), "p620", "paired"), { ...pc("c".repeat(32), "desk", "needs-approval"), join }, { ...pc("d".repeat(32), "attic", "offline"), join }, { ...pc("f".repeat(32), "old-box", "needs-update"), join }, pc("e".repeat(32), "keyless", "needs-approval")] };
    const html = front({ kind: "list", devices, account }, { pcStatus });
    expect(html).not.toContain("keyless");
    const failed = front({ kind: "list", devices, account: { ...account, error: "The account service did not answer." } }, { onRefreshAccount: none });
    expect(failed).toMatch(/role="alert">The account service did not answer\. <button[^>]*>Try again<\/button>/);
    expect(html).toContain('data-account-state="signed-in"');
    expect([viewOf(html), titleOf(html)]).toEqual(["my-pcs", "Your PCs"]);
    expect(shownOf(html)).not.toContain("data-tab=");
    expect(rowsOf(html)).toEqual([[`/s/${"a".repeat(32)}/`, "p620 Relay On"], [`/s/${"b".repeat(32)}/`, "nuc Relay Off"], [`/s/${"c".repeat(32)}/`, "desk Relay On"], [`/s/${"d".repeat(32)}/`, "attic Relay Off"], [`/s/${"f".repeat(32)}/`, "old-box Relay Update needed"]]);
    expect(html).not.toContain("Needs approval");
    (window.location as { hash: string }).hash = "#pcs";
    expect(front({ kind: "list", devices, account }, { pcStatus })).toBe(html);
  });

  it("opens a pairing link straight into pairing, without the sign-in", () => {
    const html = front({ kind: "confirm", offer: { v: 1, server_id: EXPECTED, server_public_key: "k", relay: "wss://relay.example", name: "Desk" } }, { accountProviders: ["github", "apple"] });
    expect(html).toContain('data-relay-state="confirm"');
    expect(html).toContain("Pair with Desk?");
    expect(html).not.toContain("Continue with GitHub");
    expect(html).not.toContain("Sign in to your Ovis account");
  });

  it("says how each saved PC answered the latest check, with Check now above the list", () => {
    const pcStatus = new Map([["a".repeat(32), { kind: "answered", route: "lan", rttMs: 9 }], ["b".repeat(32), { kind: "answered", route: "relay", relay: "wss://relay-ap.ovis.sh", rttMs: 148 }], ["c".repeat(32), { kind: "offline", reason: "pc" }]] as const);
    const html = render({ ...props({ kind: "list", devices: [deviceOf("a".repeat(32), "home"), deviceOf("b".repeat(32), "office"), deviceOf("c".repeat(32), "laptop")] }), scoped: false, pcStatus, onCheckPcs: none });
    const text = html.replace(/<[^>]+>/g, "");
    expect(text).toContain("homeAnswers · Same Wi-Fi, direct · 9 ms");
    expect(text).toContain("officeAnswers · Seoul relay · 148 ms");
    expect(html).toContain('<span class="connection-slow">148 ms</span>');
    expect(text).toContain("laptopMachine offlineIts Ovis relay or power is off, it has no network, or Ovis is not running on it.");
    expect(html.indexOf("Check now")).toBeLessThan(html.indexOf("home"));
    expect(text).not.toContain("Connected");
  });

  it("asks for the number the new PC shows instead of showing one, and says so when it was wrong", () => {
    const typed = render(props({ kind: "compare", name: "desk2", digits: "123456", confirmed: false, typed: true }));
    expect(typed).toContain("Type the number desk2 shows");
    expect(typed).not.toContain("123 456");
    expect(typed).toContain('name="digits"');
    const wrong = render(props({ kind: "compare", name: "desk2", digits: "", confirmed: false, typed: true, wrong: true }));
    expect(wrong).toContain("That is not the number desk2 shows");
    expect(wrong).not.toContain('name="digits"');
  });
});

describe("the hosted front page", () => {
  const pc = (server_id: string, name: string, state: MyPc["state"], over: Partial<MyPc> = {}): MyPc => ({ server_id, name, state, last_seen_at: null, added_at: null, listed: true, paired: state === "paired", linked: true, ...over });
  const AP = "wss://relay-ap.ovis.sh";
  const GLOBAL = "wss://relay.ovis.sh";
  const ids = { desk: "a".repeat(32), mac: "b".repeat(32), mini: "c".repeat(32), home: "d".repeat(32) };
  const four = (): MyPc[] => [
    pc(ids.desk, "Desk PC", "paired", { last_seen_at: new Date().toISOString() }),
    pc(ids.mac, "MacBook", "paired", { listed: false, linked: false }),
    pc(ids.mini, "Mac mini", "needs-approval", { added_at: new Date().toISOString(), join: { server_public_key: "k", relay: AP } }),
    pc(ids.home, "Home server", "offline", { paired: true, last_seen_at: new Date(Date.now() - 20 * 3_600_000).toISOString() }),
  ];
  const devices = () => [deviceOf(ids.desk, "Desk PC", AP), deviceOf(ids.mac, "MacBook", AP), deviceOf(ids.home, "Home server", GLOBAL)];
  const signedIn = (pcs: MyPc[] | null, extra: Partial<RelayShellProps> = {}): RelayShellProps => ({ ...props({ kind: "list", devices: devices(), account: { kind: "signed-in", provider: "github", error: null, pcs } }), scoped: false, onSignIn: none, ...extra });
  const signedOutEmpty = (extra: Partial<RelayShellProps> = {}): RelayShellProps => ({ ...props({ kind: "empty", account: { kind: "signed-out", error: null } }), scoped: false, onSignIn: none, ...extra });
  const signedInEmpty = (extra: Partial<RelayShellProps> = {}, provider: "google" | "github" = "google"): RelayShellProps => ({ ...props({ kind: "empty", account: { kind: "signed-in", provider, error: null, pcs: [] } }), scoped: false, onSignIn: none, ...extra });
  const macList = (extra: Partial<RelayShellProps> = {}): RelayShellProps => ({ ...props({ kind: "list", devices: [deviceOf(ids.mac, "hasang-uui-MacBookPro", AP)], account: { kind: "signed-out", error: null } }), scoped: false, onSignIn: none, onForgetSaved: none, ...extra });
  const miniCompare = (code = "ABCDE-12345") => ({ kind: "code-compare" as const, offer: { v: 1 as const, server_id: ids.mini, server_public_key: "k", relay: AP, code, name: "Mac mini" } });

  describe("in a browser", () => {
    let browser: Page;

    beforeEach(() => {
      browser = openPage("https://app.ovis.sh/");
      browser.window.happyDOM.settings.navigation.disableMainFrameNavigation = true;
      Object.defineProperty(browser.window.navigator, "onLine", { configurable: true, writable: true, value: true });
      Object.assign(browser.window.history, { pushState() {}, replaceState() {}, back() {} });
      Object.defineProperty(browser.window, "innerWidth", { configurable: true, value: 1440 });
      Object.defineProperty(browser.window, "requestAnimationFrame", { configurable: true, writable: true, value: () => 1 });
      const matchMedia = (query: string) => ({ media: query, matches: false, addEventListener() {}, removeEventListener() {} });
      Object.defineProperty(browser.window, "matchMedia", { configurable: true, writable: true, value: matchMedia });
      Object.defineProperty(browser.window, "setTimeout", { configurable: true, value: (...args: Parameters<typeof setTimeout>) => setTimeout(...args) });
      Object.defineProperty(browser.window, "clearTimeout", { configurable: true, value: clearTimeout });
      browser.mirrorGlobals(["localStorage", "sessionStorage", "HTMLElement", "HTMLInputElement", "IntersectionObserver", "Event", "CustomEvent"]);
      browser.stubGlobals({ matchMedia, requestAnimationFrame: () => 1, cancelAnimationFrame: () => {} });
    });

    afterEach(async () => {
      try {
        await browser.render(null);
        // Let the sheet leave its history entry while this window is still here.
        await act(async () => { for (let turn = 0; turn < 3; turn++) await new Promise((resolve) => setTimeout(resolve, 0)); });
      } finally {
        await browser.close();
      }
    });

    const draw = (shownProps: RelayShellProps) => browser.render(createElement(SettingsProvider, { children: createElement(RelayShell, shownProps) }));
    const mount = async (shownProps: RelayShellProps) => { await browser.render(null); await draw(shownProps); };
    const all = <E extends Element = HTMLElement,>(selector: string, root: Element = document.body): E[] => [...root.querySelectorAll<E>(selector)];
    const one = <E extends Element,>(what: string, found: E[]): E => { if (found.length !== 1) throw new Error(`${found.length} ${what} on screen`); return found[0]!; };
    const element = <E extends Element = HTMLElement,>(selector: string, root?: Element): E => one(selector, all<E>(selector, root));
    const dialogs = () => all('[role="dialog"]');
    const dialog = () => one("dialogs", dialogs());
    const textOf = (node: Element): string => node.textContent ?? "";
    const shown = (node: Element): boolean => node.closest("[hidden]") === null;
    const buttons = (label: string) => all("button").filter((node) => textOf(node).trim() === label && shown(node));
    const button = (label: string) => { const found = buttons(label); if (found.length !== 1) throw new Error(`${found.length} buttons say ${label}`); return found[0]!; };
    const click = async (node: Element) => { await act(async () => { (node as HTMLElement).click(); }); };
    const settleTurns = async (turns = 4) => { for (let turn = 0; turn < turns; turn += 1) await act(async () => { await Promise.resolve(); }); };
    const submit = async (form: Element, value: string) => {
      await browser.type(element<HTMLInputElement>('input:not([type="hidden"])', form), value);
      await act(async () => { Reflect.apply(form.dispatchEvent, form, [new browser.window.Event("submit", { bubbles: true, cancelable: true })]); });
    };
    const clickLink = (link: Element): boolean => {
      const event = new browser.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
      Reflect.apply(link.dispatchEvent, link, [event]);
      return event.defaultPrevented;
    };
    const trackFocus = (focused: string[]): void => {
      const focus = browser.window.HTMLElement.prototype.focus;
      Object.defineProperty(browser.window.HTMLElement.prototype, "focus", { configurable: true, value: function (this: HTMLElement, options?: FocusOptions) {
        focused.push(this.localName === "button" ? String(this.getAttribute("data-action") ?? this.getAttribute("aria-label")) : this.localName);
        Reflect.apply(focus, this, [options]);
      } });
    };
    const tab = (way: string) => one(`${way} tabs`, all<HTMLButtonElement>(`button[data-tab="${way}"]`).filter(shown));
    const panel = () => one("tab panels", all("div[data-tab-panel]").filter(shown)).getAttribute("data-tab-panel");
    const views = () => all("div[data-view]").filter(shown).map((node) => node.getAttribute("data-view"));
    const view = () => { const on = views(); if (on.length !== 1) throw new Error(`views on screen: ${on.join(", ")}`); return on[0]!; };
    const action = (name: string) => one(`${name} buttons`, all<HTMLButtonElement>(`button[data-action="${name}"]`).filter(shown));
    const back = () => all<HTMLButtonElement>('button[aria-label="Back"]').filter(shown);
    const title = () => textOf(one("h1 headings", all("h1").filter(shown)));
    const openAdd = async () => { expect(view()).toBe("my-pcs"); await click(action("add-pc")); expect([view(), title()]).toEqual(["add-pc", "Add PC"]); };
    const rowTexts = () => all("li[data-pc-way]").filter(shown).map((node) => [node.getAttribute("data-pc-way"), textOf(node)] as const);
    const statusShown = () => all("[data-opening]").filter(shown).map(textOf);
    const alertsShown = () => all('[role="alert"]').filter(shown).map(textOf);
    const savedRow = (way: string) => element<HTMLButtonElement>('button[class="relay-add-saved-pc"]', one(`li[data-pc-way="${way}"]`, all(`li[data-pc-way="${way}"]`).filter(shown)));
    const opensOf = (called: string[]) => called.filter((call) => call.startsWith("HerdrShell.open "));
    const forgetsOf = (called: string[]) => called.filter((call) => call.startsWith("HerdrShell.forget"));
    const typeCode = async (code: string) => {
      const line = action("add-code");
      expect([line.className, line.getAttribute("aria-expanded")]).toEqual(["connect-address-link", "false"]);
      expect(all<HTMLInputElement>('input[name="code"]')).toHaveLength(0);
      await click(line);
      const form = element<HTMLFormElement>("form[data-code-form]");
      const field = reactProps(element<HTMLInputElement>("input", form));
      expect([field.onInput, field.onCompositionEnd]).toEqual([typePairCode, endPairCodeComposition]);
      expect(all<HTMLButtonElement>('button[type="submit"]', form).map(textOf)).toEqual(["Pair"]);
      await submit(form, code);
    };
    const screen = (() => {
      const changed = new Map<(event: { matches: boolean }) => void, string>();
      let wideNow = false;
      const matching = (query: string): boolean => query === "(min-width: 1024px)" && wideNow;
      const install = (): void => {
        (window as unknown as { matchMedia: (query: string) => unknown }).matchMedia = (query: string) => ({
          get matches() { return matching(query); },
          addEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => { changed.set(listener, query); },
          removeEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => { changed.delete(listener); },
        });
      };
      return { install, set: (wide: boolean) => { wideNow = wide; for (const [listener, query] of [...changed]) listener({ matches: matching(query) }); } };
    })();
    const wide = () => { screen.install(); screen.set(true); };
    const many = (count: number) => Array.from({ length: count }, (_, index) => deviceOf(index.toString(16).padStart(2, "0").repeat(16), `pc-${index}`, AP));

    type PluginHeader = { name: string; methods?: readonly string[] };
    const makeApp = (headers: readonly PluginHeader[], answer: (method: string, options: Record<string, unknown>) => unknown, { platform = "android", recordKey = "url" }: { platform?: "android" | "ios"; recordKey?: "url" | "target" } = {}) => {
      const called: string[] = [];
      const value = {
        isNativePlatform: () => true, getPlatform: () => platform,
        PluginHeaders: headers.map(({ name, methods }) => methods ? { name, methods: methods.map((method) => ({ name: method })) } : { name }),
        nativePromise: async (plugin: string, method: string, options: Record<string, unknown> = {}) => {
          called.push(`${plugin}.${method}${typeof options[recordKey] === "string" ? ` ${options[recordKey]}` : ""}`);
          return await answer(method, options);
        },
      };
      return { called, value };
    };
    const app = (headers: readonly PluginHeader[], answer: (method: string, options: Record<string, unknown>) => unknown, opts?: { platform?: "android" | "ios"; recordKey?: "url" | "target" }) => {
      const { called, value } = makeApp(headers, answer, opts);
      Object.defineProperty(globalThis, "Capacitor", { configurable: true, value });
      return called;
    };
    const withApp = async (run: () => Promise<void>) => {
      const capacitor = Object.getOwnPropertyDescriptor(globalThis, "Capacitor");
      try { await run(); } finally {
        if (capacitor) Object.defineProperty(globalThis, "Capacitor", capacitor);
        else Reflect.deleteProperty(globalThis, "Capacitor");
      }
    };
    const withHerdr = async (methods: readonly string[], answer: (method: string, options: Record<string, unknown>) => unknown, run: (called: string[]) => Promise<void>, opts?: { platform?: "android" | "ios"; extra?: readonly PluginHeader[]; recordKey?: "url" | "target" }) => {
      const headers: PluginHeader[] = [{ name: "HerdrShell", methods }, ...(opts?.extra ?? [])];
      const { called, value } = makeApp(headers, answer, opts);
      await withGlobals({ Capacitor: value }, () => run(called));
    };

    const forgets = () => all<HTMLButtonElement>('button[data-action="forget-pc"]').filter(shown);
    const openers = () => all(':is(a, button)[class="relay-add-saved-pc"]').filter(shown);
    const forgetPcs = async () => { await click(action("account-menu")); await click(element<HTMLButtonElement>('button[data-item="forget-pcs"]')); };
    const moreWays = () => all<HTMLButtonElement>('button[data-action="more-ways"]').filter(shown);
    const wayButtons = () => all<HTMLButtonElement>('button[data-action="open-other-way"]').filter(shown);
    const wayLines = () => wayButtons().map((node) => [node.getAttribute("aria-label"), textOf(node)]);
    const tail = "https://macbookpro.tail1e211e.ts.net:17317", scope = `https://app.ovis.sh/s/${ids.mac}/`, desk = "https://desk.tail1e211e.ts.net", sshMac = "http://127.0.0.1:47317", lan = "http://192.168.0.5:7317";

    it("puts up the card of a change that still waits when another change is refused for it, and the card acts on that request alone", async () => {
      const first = { account: "acct", list: "5c".repeat(32), key: "member", on: { seq: 3, hash: "aa".repeat(32) }, place: { seq: 4, hash: "bb".repeat(32) }, for: "allow:k", at: 1 };
      const calls: string[] = [];
      let waits: typeof first | null = first;
      setPageAccountList({
        waiting: async () => waits, cancel: async (given: typeof first) => { calls.push(`cancel ${given.place.hash}`); },
        sync: async () => { calls.push("sync"); throw new Error("nothing is sent in this test"); },
        subscribe: () => () => {}, view: () => ({ account: null, reached: false, status: { at: "off" }, devices: [], pcs: [] }), writer: () => null,
      } as unknown as AccountList);
      const cards = () => all('[data-testid="list-allow-notice"]');
      const refusedElsewhere = async () => { await act(async () => { browser.window.dispatchEvent(new browser.window.Event(LIST_WRITE_WAITING_EVENT)); await Promise.resolve(); await Promise.resolve(); }); };
      try {
        await mount(signedInEmpty());
        expect(cards()).toHaveLength(0);
        await refusedElsewhere();
        expect(cards().map(textOf).join("")).toContain("An earlier change is still waiting");
        await act(async () => { button("Cancel").click(); await Promise.resolve(); await Promise.resolve(); });
        expect([calls, cards().length]).toEqual([[`cancel ${first.place.hash}`], 0]);
        await refusedElsewhere();
        waits = { ...first, place: { seq: 4, hash: "cc".repeat(32) }, for: "remove-pc:x" };
        await act(async () => { button("Try again").click(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
        expect([calls, cards().length]).toEqual([[`cancel ${first.place.hash}`], 0]);
      } finally { setPageAccountList(null); }
    });

    describe("a pairing's step frame", () => {
      const offer = { v: 1 as const, server_id: EXPECTED, server_public_key: "k", relay: "wss://relay.example", name: "Desk" };
      const backOf = () => all<HTMLButtonElement>('button[class="relay-step-back"]');
      const stepOf = () => all('div[class="relay-step-progress"]')[0]?.getAttribute("data-step") ?? null;

      it("cancels the pairing from its round Back on the confirm, the comparison and the connection, each named for what it does", async () => {
        const steps: [RelayShellProps["state"], string, number][] = [
          [{ kind: "confirm", offer, account: "unlisted" }, "Back", 1],
          [{ kind: "compare", name: "Desk", digits: "123456", confirmed: false }, "Back", 2],
          [{ kind: "connecting", name: "Desk", pairing: true }, "Cancel", 2],
          [{ kind: "connecting", name: "Desk", approved: true, pairing: true }, "Cancel", 3],
        ];
        for (const [state, label, step] of steps) {
          let cancelled = 0;
          await mount({ ...props(state), onCancel: () => { cancelled++; } });
          const backButtons = backOf();
          expect(backButtons.map((b) => b.getAttribute("aria-label"))).toEqual([label]);
          await click(backButtons[0]!);
          expect([cancelled, stepOf()]).toEqual([1, String(step)]);
          await browser.render(null);
        }
      });

      it("moves the focus to the heading when the press takes the focused button away", async () => {
        const focused: string[] = [];
        trackFocus(focused);
        await draw(props({ kind: "compare", name: "Desk", digits: "123456", confirmed: false }));
        expect(focused).toEqual([]);
        await draw(props({ kind: "compare", name: "Desk", digits: "123456", confirmed: true }));
        expect([focused, textOf(element("h1"))]).toEqual([["h1"], "Approve on the PC if it shows the same number"]);
      });

      it("drops the round Back once this phone confirmed the digits, leaving the comparison's own Cancel", async () => {
        let cancelled = 0;
        await mount({ ...props({ kind: "compare", name: "Desk", digits: "123456", confirmed: true }), onCancel: () => { cancelled++; } });
        expect([backOf(), stepOf()]).toEqual([[], "2"]);
        await click(button("Cancel"));
        expect(cancelled).toBe(1);
      });

      it("says the PC approved, on screen and to a screen reader, once the account steps go on", async () => {
        (window as unknown as { requestAnimationFrame: (run: () => void) => number }).requestAnimationFrame = (run) => { run(); return 1; };
        await mount(props({ kind: "connecting", name: "Desk", approved: true, pairing: true }));
        const said = "Approved. Desk opens in a moment.";
        expect(all('p[class="relay-shell-copy"]').map(textOf)).toEqual([said]);
        expect(textOf(element('[role="status"][class="visually-hidden"]'))).toBe(said);
        const bar = element('[role="progressbar"]');
        expect([bar.getAttribute("aria-label"), bar.getAttribute("aria-valuetext")]).toEqual(["Pair", "Step 3 of 3"]);
      });

      it("keeps the ready checkpoint on the card, offers no Back once the pairing failed, and draws the failure without a step", async () => {
        await mount(props({ kind: "ready", name: "Desk", server_id: EXPECTED, enrollment: "local" }));
        expect([all('[class="relay-step"]'), backOf(), stepOf()]).toEqual([[], [], null]);
        await mount(props({ kind: "failed", failure: "pair-declined", name: "Desk", detail: null, server_id: EXPECTED, pairing: true }));
        expect([backOf(), stepOf()]).toEqual([[], null]);
      });

      it("keeps a saved PC opening again on the card: no steps, no sheep, its own Cancel", async () => {
        let cancelled = 0;
        await mount({ ...props({ kind: "connecting", name: "Desk" }), onCancel: () => { cancelled++; } });
        expect([all('[class="relay-step"]'), all("span").filter((node) => String(node.className).startsWith("sheep-"))]).toEqual([[], []]);
        await click(button("Cancel"));
        expect(cancelled).toBe(1);
        await mount(props({ kind: "failed", failure: "pc-offline", name: "Desk", detail: null, server_id: EXPECTED }));
        expect([all('[class="relay-step"]'), all("span").filter((node) => String(node.className).startsWith("sheep-"))]).toEqual([[], []]);
      });
    });

    it("goes on in the sheet over the PC's own page for the join it started: the link's question, the digits, and the sheet's own Step 4 of 4 ready phase; a plain visit keeps the screens", async () => {
      const offer = { v: 1 as const, server_id: ids.mini, server_public_key: "k", relay: AP, name: "Mac mini" };
      let paired = 0, openedPc = 0;
      const typed: (string | undefined)[] = [];
      await mount({ ...props({ kind: "confirm", offer }), onPair: () => { paired += 1; }, sheetJoin: { mode: "new", server_id: ids.mini } });
      expect([dialog().getAttribute("data-add-pc-phase"), all("h1").length]).toEqual(["confirm", 0]);
      await click(button("Pair"));
      expect(paired).toBe(1);
      await mount({ ...props({ kind: "compare", name: "Mac mini", digits: "123456", confirmed: false, typed: true }), onMatch: (digits) => { typed.push(digits); }, sheetJoin: { mode: "new", server_id: ids.mini } });
      expect(dialog().getAttribute("data-add-pc-phase")).toBe("compare");
      await submit(element<HTMLFormElement>("form", dialog()), "123 456");
      expect(typed).toEqual(["123456"]);
      await mount({ ...props({ kind: "ready", name: "Mac mini", server_id: ids.mini }), onOpenPc: () => { openedPc += 1; }, sheetJoin: { mode: "new", server_id: ids.mini } });
      expect([dialog().getAttribute("data-add-pc-mode"), dialog().getAttribute("data-add-pc-phase")]).toEqual(["new", "ready"]);
      expect(all('div[role="progressbar"]', dialog()).map((n) => n.getAttribute("aria-valuenow"))).toEqual(["4"]);
      expect(all("li", dialog()).map((n) => n.getAttribute("data-step"))).toEqual(["done", "done", "done", "done"]);
      await click(button("Open PC"));
      expect(openedPc).toBe(1);
      await mount({ ...props({ kind: "confirm", offer }), sheetJoin: { mode: "join", server_id: ids.desk } });
      expect([dialogs().length, textOf(element("h1"))]).toEqual([0, "Pair with Mac mini?"]);
    });

    it("shows how the sheet's join failed in the sheet, with Try again, only for that PC, and suppresses raw close-code details in the RelayShell failure path", async () => {
      let retried = 0;
      const offline = { kind: "failed", failure: "pc-offline", name: "Mac mini", detail: "The relay closed the connection (0)" } as const;
      await mount({ ...props({ ...offline, server_id: ids.mini }), onRetry: () => { retried += 1; }, sheetJoin: { mode: "join", server_id: ids.mini } });
      expect(dialog().getAttribute("data-add-pc-phase")).toBe("failed");
      expect(textOf(dialog())).toContain("Machine offline");
      expect(textOf(dialog())).not.toContain("The relay closed the connection (0)");
      await click(button("Try again"));
      expect(retried).toBe(1);
      for (const state of [{ ...offline, server_id: ids.desk }, offline]) {
        await mount({ ...props(state), sheetJoin: { mode: "join", server_id: ids.mini } });
        expect([dialogs().length, textOf(element("h1"))]).toEqual([0, "Machine offline"]);
        expect(textOf(document.body)).not.toContain("The relay closed the connection (0)");
      }
      await mount({ ...props({ kind: "failed", failure: "identity-changed", name: "Mac mini", detail: null, server_id: ids.mini }), sheetJoin: { mode: "join", server_id: ids.mini } });
      expect(dialogs()).toHaveLength(0);
      expect(button("Forget this PC")).toBeDefined();
    });

    it("opens on the relay tab again after a sign-out that follows another tab and a sign-in", async () => {
      const signedOut = signedOutEmpty();
      await mount(signedOut);
      await click(tab("ssh"));
      expect(panel()).toBe("ssh");
      await draw(signedIn(four()));
      expect(view()).toBe("my-pcs");
      await draw(signedOut);
      expect([title(), panel(), tab("relay").getAttribute("aria-pressed")]).toEqual(["Connect a PC", "relay", "true"]);
    });

    it("opens Add PC from the end of My PCs, its Back returning to the list, and a sign-in made there lands on the list", async () => {
      const signedOut = { ...props({ kind: "list", devices: [deviceOf(ids.desk, "p620", AP)], account: { kind: "signed-out", error: null } }), scoped: false, onSignIn: none };
      await mount(signedOut);
      expect([title(), back().length]).toEqual(["Your PCs", 0]);
      await openAdd();
      expect([panel(), buttons("Continue with GitHub").length, all("[data-pc-way]").filter(shown).length]).toEqual(["relay", 1, 0]);
      await click(back()[0]!);
      expect(view()).toBe("my-pcs");
      await openAdd();
      await draw({ ...signedOut, state: { kind: "list", devices: [deviceOf(ids.desk, "p620", AP)], account: { kind: "signing-in", provider: "github" } } });
      expect(view()).toBe("add-pc");
      await draw(signedIn(four()));
      expect([view(), rowTexts().map(([way]) => way)]).toEqual(["my-pcs", ["relay", "relay", "relay", "relay"]]);
    });

    it("opens a typed address from the Tailscale tab's field, and from the SSH tab's behind Add by address, each with Connect", async () => {
      const opened: string[] = [];
      (window.location as unknown as { assign: (href: string) => void }).assign = (href) => { opened.push(href); };
      await mount(signedOutEmpty());
      for (const [way, typed] of [["tailscale", "my-pc.tailnet.ts.net"], ["ssh", "https://my-pc.example.com"]] as const) {
        await click(tab(way));
        expect(panel()).toBe(way);
        if (way === "ssh") { expect(all<HTMLInputElement>("input")).toHaveLength(0); await click(button("Add by address")); }
        expect([all<HTMLInputElement>("input").length, all<HTMLButtonElement>('button[class="btn account-provider"]').length]).toEqual([1, 0]);
        await submit(element<HTMLFormElement>("form"), typed);
      }
      expect(opened).toEqual(["https://my-pc.tailnet.ts.net/", "https://my-pc.example.com/"]);
    });

    it("keeps a code typed in the relay tab's folded field through its lookup and a failure to correct, and its Cancel clears it", async () => {
      const calls: string[] = [];
      const front: RelayShellProps = signedOutEmpty({ onCodeStart: () => { calls.push("start"); }, onCodeSubmit: (code) => { calls.push(`submit ${code}`); }, onCancel: () => { calls.push("cancel"); void draw(front); } });
      await mount(front);
      await typeCode("ABCDE-1234");
      expect(calls).toEqual(["start", "submit ABCDE-1234"]);
      const same = () => action("add-code").getAttribute("aria-expanded") === "true" && element<HTMLInputElement>("form[data-code-form] input") !== undefined;
      await draw({ ...front, state: { kind: "code-looking" } });
      expect([same(), view()]).toEqual([true, "add-pc"]);
      expect(textOf(element("[data-code-form]"))).toContain("Looking for the PC…");
      await draw({ ...front, state: { kind: "code-entry", failure: "not-a-code" } });
      expect([view(), same()]).toEqual(["add-pc", true]);
      expect(all('[role="alert"]').map(textOf)).toContain("A code has ten letters and digits, like 7K3QD-M2XHA.");
      await click(one("button", all<HTMLButtonElement>("button", element("[data-code-form]")).filter((node) => textOf(node) === "Cancel")));
      expect([calls.at(-1), title(), all("[data-code-form]").length]).toEqual(["cancel", "Connect a PC", 0]);
      await typeCode("ABCDE-12345");
      await draw({ ...front, state: miniCompare() });
      expect(all("h1").map(textOf)).toEqual(["Does Mac mini's screen show this ID?"]);
      await draw(front);
      expect(all("[data-code-form]")).toHaveLength(0);
    });

    it("reads the account's PCs again when a notice changed them (a PC confirmed or removed), so Your PCs shows it at once", async () => {
      let refreshed = 0;
      await mount(signedInEmpty({ onRefreshAccount: () => { refreshed += 1; } }));
      expect(refreshed).toBe(0);
      await act(async () => { browser.window.dispatchEvent(new browser.window.Event("ovis:account-pcs-changed")); });
      expect(refreshed).toBe(1);
    });

    it("pairs with a code from Add PC's relay tab, signed in with no PC: the lookup in the field, the PC it found in the pairing dialog, over the tabs it closes back to", async () => {
      const calls: string[] = [];
      const shownProps: RelayShellProps = signedInEmpty({ onCodeStart: () => { calls.push("start"); }, onCodeSubmit: (code: string) => { calls.push(`submit ${code}`); }, onCancel: () => { calls.push("cancel"); void draw(shownProps); } });
      await mount(shownProps);
      await openAdd();
      expect(panel()).toBe("relay");
      const relayText = textOf(element('[data-tab-panel="relay"]'));
      expect(relayText.indexOf("Turn on Ovis on the PC and sign in with the same account.")).toBe(0);
      expect(relayText).toContain("Pair with a code");
      await typeCode("ABCDE-12345");
      expect(calls).toEqual(["start", "submit ABCDE-12345"]);
      await draw({ ...shownProps, state: { kind: "code-looking" } });
      expect(dialogs()).toHaveLength(0);
      await draw({ ...shownProps, state: miniCompare() });
      expect(dialog().getAttribute("data-pair-dialog")).toBe("compare");
      await click(button("Cancel"));
      expect([calls.at(-1), dialogs().length, view(), all("[data-code-form]").length]).toEqual(["cancel", 0, "add-pc", 0]);
    });

    it("opens an account with no PC yet on My PCs' empty state, whose Add PC opens the tabs and comes back to it", async () => {
      await mount(signedInEmpty());
      expect(all("[data-approval-wait]")).toHaveLength(0);
      expect(textOf(element('[data-view="my-pcs"]'))).toContain("Sign in with the same account on the PC where Ovis runs");
      await openAdd();
      await click(back()[0]!);
      expect(view()).toBe("my-pcs");
    });

    it("tells of the account's news on My PCs (a new PC with its one-tap removal, a join request, a PC to confirm), and not on Add PC's tabs", async () => {
      const { NewPcNotices } = NewPcNoticesModule;
      const { AccountJoinRequests } = AccountJoinRequestsModule;
      const { UnconfirmedPcNotices } = UnconfirmedPcNoticesModule;
      await mock.module("./NewPcNotices.tsx", () => ({ NewPcNotices: () => <><span data-notice-probe="new-pc" /><NewPcNotices /></> }));
      await mock.module("./AccountJoinRequests.tsx", () => ({ AccountJoinRequests: () => <><span data-notice-probe="join-requests" /><AccountJoinRequests /></> }));
      await mock.module("./UnconfirmedPcNotices.tsx", () => ({ UnconfirmedPcNotices: (p: Parameters<typeof UnconfirmedPcNotices>[0]) => <><span data-notice-probe="unconfirmed-pc" /><UnconfirmedPcNotices {...p} /></> }));
      try {
        await mount(signedIn(four()));
        const notices = () => ["new-pc", "join-requests", "unconfirmed-pc"].map((name) => all(`[data-notice-probe="${name}"]`).filter(shown).length);
        expect(notices()).toEqual([1, 1, 1]);
        await openAdd();
        expect(notices()).toEqual([0, 0, 0]);
      } finally {
        await mock.module("./NewPcNotices.tsx", () => ({ NewPcNotices }));
        await mock.module("./AccountJoinRequests.tsx", () => ({ AccountJoinRequests }));
        await mock.module("./UnconfirmedPcNotices.tsx", () => ({ UnconfirmedPcNotices }));
      }
    });

    it("keeps My PCs and Add a PC side by side on a wide screen: the list on the left, the tabs always open on the right, no Add PC button", async () => {
      wide();
      await mount(signedIn(four()));
      expect(all("div[data-view]").map((node) => node.getAttribute("data-view"))).toEqual(["my-pcs", "add-pc"]);
      expect([all<HTMLButtonElement>('button[data-action="add-pc"]').length, back().length, panel()]).toEqual([0, 0, "relay"]);
      expect(all("h1").map(textOf)).toEqual(["Your PCs"]);
      expect(all("h2").map(textOf)).toContain("Add PC");
      await click(tab("ssh"));
      expect([panel(), rowTexts().length]).toEqual(["ssh", 4]);
    });

    it("keeps Connect a PC one centred card on a wide screen, signed out with nothing saved here", async () => {
      wide();
      await mount(signedOutEmpty());
      expect(all("div[data-view]").map((node) => [node.getAttribute("data-view"), node.className])).toEqual([["add-pc", "connect-add connect-add-front"]]);
      expect(title()).toBe("Connect a PC");
    });

    it("finds a PC by name past eight, says so when none matches, and on a wide screen keeps to the PCs on or off", async () => {
      const search = () => all<HTMLInputElement>('input[type="search"]');
      const listed = (count: number, extra: Partial<RelayShellProps> = {}) => ({ ...props({ kind: "list", devices: many(count), account: { kind: "signed-in", provider: "github", error: null, pcs: [] } }), scoped: false, onSignIn: none, ...extra }) satisfies RelayShellProps;
      await mount(listed(8));
      expect(search()).toHaveLength(0);
      const off = new Map(many(9).filter((_, index) => index % 2 === 1).map((item) => [item.server_id, { kind: "offline", reason: "pc" } as const]));
      await mount(listed(9, { pcStatus: off }));
      expect(search().map((node) => node.getAttribute("aria-label"))).toEqual(["Search PC names"]);
      expect(all<HTMLButtonElement>("button[data-show]")).toHaveLength(0);
      await browser.type(search()[0]!, "PC-1");
      expect(rowTexts().map(([, text]) => text.split("Relay")[0])).toEqual(["pc-1"]);
      await browser.type(search()[0]!, "zzz");
      expect(rowTexts()).toHaveLength(0);
      expect(textOf(element('[data-view="my-pcs"]'))).toContain("No PC matches.");
      wide();
      await mount(listed(9, { pcStatus: off }));
      const chips = () => all<HTMLButtonElement>("button[data-show]");
      expect(chips().map((node) => [textOf(node), node.getAttribute("aria-pressed")])).toEqual([["All", "true"], ["On", "false"], ["Off", "false"]]);
      await click(chips()[2]!);
      expect(rowTexts().map(([, text]) => text.split("Relay")[0])).toEqual(["pc-1", "pc-3", "pc-5", "pc-7"]);
    });

    it("says it is opening a PC of the phone app's own, with Cancel only where the app can stop it, and pressing it stops the open", async () => {
      for (const canCancel of [true, false]) {
        const opened = Promise.withResolvers<unknown>();
        await withHerdr(["getState", "open", ...(canCancel ? ["cancelOpen"] : [])], (method) =>
          method === "getState" ? { saved: [desk], names: { [desk]: "Desk" } } : method === "open" ? opened.promise : {},
        async (called) => {
          await mount(signedOutEmpty());
          await click(one('button[class="relay-add-saved-pc"]', all<HTMLButtonElement>('button[class="relay-add-saved-pc"]').filter(shown)));
          const status = () => all("[data-opening]").filter(shown);
          if (canCancel) {
            expect(status().map(textOf)).toEqual(["Opening desk.tail1e211e.ts.net…Cancel"]);
            await click(element("button", status()[0]!));
            expect(status()).toHaveLength(0);
            expect(called).toContain("HerdrShell.cancelOpen");
          } else {
            expect(status().map(textOf)).toEqual(["Opening desk.tail1e211e.ts.net…"]);
            await act(async () => { opened.resolve({}); await opened.promise; });
            expect(status()).toHaveLength(0);
            expect(called).not.toContain("HerdrShell.cancelOpen");
          }
          await browser.render(null);
        }, { platform: canCancel ? "android" : "ios" });
      }
    });

    it("opens one PC at a time: a second tap while the app is asked about Tailscale drops the first, one already opening holds the next, and leaving drops a late answer", async () => {
      let tailscale = Promise.withResolvers<{ on?: boolean }>();
      await withHerdr(["getState", "open", "tailscale", "cancelOpen"], (method) =>
        method === "getState" ? { saved: [desk, lan], names: { [desk]: "Desk" } } : method === "tailscale" ? tailscale.promise : method === "open" ? new Promise(() => {}) : {},
      async (called) => {
        await mount(signedOutEmpty());
        await click(savedRow("tailscale"));
        expect([statusShown(), opensOf(called)]).toEqual([["Opening desk.tail1e211e.ts.net…Cancel"], []]);
        await click(savedRow("address"));
        expect([opensOf(called), statusShown()]).toEqual([[`HerdrShell.open ${lan}/`], ["Opening 192.168.0.5:7317…Cancel"]]);
        await act(async () => { tailscale.resolve({ on: true }); await tailscale.promise; });
        expect(opensOf(called)).toEqual([`HerdrShell.open ${lan}/`]);
        await click(savedRow("tailscale"));
        expect([opensOf(called).length, called.filter((call) => call === "HerdrShell.tailscale").length]).toEqual([1, 1]);
        await browser.render(null);
        expect(called).toContain("HerdrShell.cancelOpen");
        tailscale = Promise.withResolvers<{ on?: boolean }>();
        await mount(signedOutEmpty());
        await click(savedRow("tailscale"));
        await browser.render(null);
        await act(async () => { tailscale.resolve({ on: true }); await tailscale.promise; });
        expect(opensOf(called)).toHaveLength(1);
      });
    });

    it("waits for the Tailscale answer only so long, takes only an explicit off as off, and says so when the app cannot open an address at all", async () => {
      for (const [mode, methods] of [["silent", ["getState", "open", "tailscale"]], ["unsaid", ["getState", "open", "tailscale"]], ["no-open", ["getState", "tailscale"]]] as const) {
        await withHerdr(methods, (method) =>
          method === "getState" ? { saved: [desk], names: {} } : method === "tailscale" ? (mode === "silent" ? new Promise(() => {}) : {}) : {},
        async (called) => {
          await mount(signedOutEmpty());
          await click(one('button[class="relay-add-saved-pc"]', all<HTMLButtonElement>('button[class="relay-add-saved-pc"]').filter(shown)));
          const settled = () => opensOf(called).length > 0 || alertsShown().length > 0;
          const deadline = Date.now() + 4_000;
          while (!settled()) {
            if (Date.now() > deadline) throw new Error(`${mode}: the open neither went ahead nor said why`);
            await act(async () => { await Promise.race([new Promise(() => {}), Bun.sleep(25)]); });
          }
          expect(all("[data-tailscale-off]")).toHaveLength(0);
          if (mode === "no-open") {
            expect(alertsShown()).toContain("This app cannot open a PC by its address. Update the Ovis app.");
            expect(opensOf(called)).toEqual([]);
          } else expect(called).toContain(`HerdrShell.open ${desk}/`);
          await browser.render(null);
        });
      }
    });

    it("shows the one open in progress in both panes on a wide screen, and Add a PC's own form opens nothing more meanwhile", async () => {
      wide();
      await withHerdr(["getState", "open", "cancelOpen"], (method) =>
        method === "getState" ? { saved: [lan], names: {} } : method === "open" ? new Promise(() => {}) : {},
      async (called) => {
        await mount(signedIn(four()));
        await click(savedRow("address"));
        await click(tab("tailscale"));
        await submit(element<HTMLFormElement>("form", element('[data-tab-panel="tailscale"]')), "other.tail1e211e.ts.net");
        expect(opensOf(called)).toEqual([`HerdrShell.open ${lan}/`]);
        expect(statusShown()).toEqual(["Opening 192.168.0.5:7317…Cancel", "Opening 192.168.0.5:7317…Cancel"]);
        await click(element<HTMLButtonElement>("button", element("[data-opening]", element('[data-tab-panel="tailscale"]'))));
        expect([called.filter((call) => call === "HerdrShell.cancelOpen").length, statusShown()]).toEqual([1, []]);
      });
    });

    it("says it is opening a PC scanned on the plain wait and on a removed PC's screen too", async () => {
      await withHerdr(["open", "cancelOpen"], (method) =>
        method === "scanBarcode" ? { ScanResult: desk } : method === "open" ? new Promise(() => {}) : {},
      async () => {
        for (const screenProps of [
          { ...props({ kind: "connecting", name: "Mac", pairing: true }), sheetJoin: { mode: "join" as const, server_id: ids.mini }, launchJoin: true },
          { ...props({ kind: "failed", failure: "revoked", name: "Mac", detail: null, server_id: ids.mini }), signedIn: true, onAskAgain: none },
        ]) {
          await mount(screenProps);
          await click(action("approval-wait-qr"));
          await act(async () => { await Promise.resolve(); });
          expect(all("[data-opening]").map(textOf)).toEqual(["Opening desk.tail1e211e.ts.net…Cancel"]);
        }
      }, { extra: [{ name: "CapacitorBarcodeScanner", methods: ["scanBarcode"] }] });
    });

    it("explains why the phone app could not open a PC from the app's reason, the Tailscale hint for a tailnet one, and tells of an SSH PC whose address another app took", async () => {
      await withHerdr(["getState", "open"], (method) => {
        if (method === "getState") return { saved: [desk], names: {}, kind: "ssh-port", failure: "127.0.0.1:41234" };
        if (method === "open") throw Object.assign(new Error("unknown-host"), { code: "unknown-host" });
        return {};
      }, async () => {
        await mount(signedOutEmpty());
        const alerts = () => all('[role="alert"]').map(textOf);
        expect(alerts().join(" ")).toContain("Another app on this phone took the address the SSH PC opens on (127.0.0.1:41234)");
        await click(element<HTMLButtonElement>('button[class="relay-add-saved-pc"]'));
        expect(alerts()).toContain("desk.tail1e211e.ts.net was not found. Check the name, or open the address Ovis shows under Settings → Devices and PCs → Add a connection on the PC. This is a Tailscale address, and Tailscale may be off on this phone: turn it on in the Tailscale app.");
        expect(alerts()).not.toContain("unknown-host");
      });
    });

    describe("with no internet on the device", () => {
      const offline = (off: boolean): void => {
        (navigator as { onLine?: boolean }).onLine = !off;
        browser.window.dispatchEvent(new browser.window.Event(off ? "offline" : "online"));
      };
      const unreached = "The account service could not be reached. The PCs this device is paired with still work.";
      const offlinePage = (extra: Partial<RelayShellProps> = {}): RelayShellProps => ({
        ...props({ kind: "empty", account: { kind: "signed-in", provider: "github", pcs: [], error: unreached, known: [{ server_id: ids.mac, name: "hasang-uui-MacBookPro" }] } }), scoped: false, onSignIn: none, ...extra,
      });

      it("says in one line that the phone is offline, with Try again, never that the account service is down, and lists every PC it knows", async () => {
        let opened = Promise.withResolvers<unknown>();
        let refreshed = 0, checked = 0;
        await withHerdr(["getState", "open", "tailscale"], (method) =>
          method === "getState" ? { saved: [tail], names: {} } : method === "tailscale" ? { on: true } : method === "open" ? opened.promise : {},
        async (called) => {
          try {
            offline(true);
            await mount(offlinePage({ onRefreshAccount: () => { refreshed++; }, onCheckPcs: () => { checked++; } }));
            expect(alertsShown()).toEqual(["This phone is not connected to the internet. Try again"]);
            expect(textOf(document.body)).not.toContain("account service");
            const relay = element<HTMLAnchorElement>("a", element('li[data-pc-way="relay"]'));
            expect([relay.getAttribute("href"), textOf(relay)]).toEqual([`/s/${ids.mac}/`, "hasang-uui-MacBookProRelay"]);
            let held = 0;
            await act(async () => { if (clickLink(relay)) held++; });
            expect(held).toBe(1);
            expect(alertsShown()).toContain("Connect this phone to the internet to open the PC.");
            await click(savedRow("tailscale"));
            expect(called.filter((call) => call.startsWith("HerdrShell.open ") || call === "HerdrShell.tailscale")).toEqual([]);
            expect(alertsShown().filter((text) => text.includes("not found") || text.includes("Tailscale may be off"))).toEqual([]);
            await click(button("Try again"));
            expect([refreshed, checked, called.filter((call) => call === "HerdrShell.getState").length]).toEqual([1, 1, 2]);
            await act(async () => { offline(false); });
            expect(alertsShown().filter((text) => text.includes("internet"))).toEqual([]);
            expect([refreshed, checked, called.filter((call) => call === "HerdrShell.getState").length]).toEqual([2, 2, 3]);
            expect(alertsShown()).toContain(`${unreached} Try again`);
            await click(savedRow("tailscale"));
            await act(async () => { await Promise.resolve(); });
            expect(opensOf(called)).toEqual([`HerdrShell.open ${tail}/`]);
            (navigator as { onLine?: boolean }).onLine = false;
            await act(async () => { opened.reject(Object.assign(new Error("unknown-host"), { code: "unknown-host" })); await opened.promise.catch(() => undefined); });
            expect(alertsShown()).toContain("Connect this phone to the internet to open the PC.");
            opened = Promise.withResolvers<unknown>();
          } finally { (navigator as { onLine?: boolean }).onLine = true; }
        });
      });

      it("opens nothing when the device went offline while the app was asked whether Tailscale is on, and ends that attempt", async () => {
        const tailscale = Promise.withResolvers<{ on?: boolean }>();
        await withHerdr(["getState", "open", "tailscale"], (method) =>
          method === "getState" ? { saved: [tail], names: {} } : method === "tailscale" ? tailscale.promise : method === "open" ? new Promise(() => {}) : {},
        async (called) => {
          try {
            await mount(offlinePage());
            await click(savedRow("tailscale"));
            expect(statusShown()).toHaveLength(1);
            (navigator as { onLine?: boolean }).onLine = false;
            await act(async () => { tailscale.resolve({ on: true }); await tailscale.promise; });
            expect([opensOf(called), statusShown()]).toEqual([[], []]);
            expect(alertsShown()).toContain("Connect this phone to the internet to open the PC.");
          } finally { (navigator as { onLine?: boolean }).onLine = true; }
        });
      });

      it("believes the account service over a WebView that says offline: its answer takes the line away and a row opens, asked again on each open", async () => {
        const meta = document.createElement("meta");
        meta.setAttribute("name", "ovis-account-service");
        meta.setAttribute("content", "https://account.example");
        document.head.append(meta);
        const asks: { readonly url: string; readonly answer: ReturnType<typeof Promise.withResolvers<Response>> }[] = [];
        const realFetch = globalThis.fetch;
        globalThis.fetch = Object.assign(async (input: Request | string | URL): Promise<Response> => {
          const answer = Promise.withResolvers<Response>();
          asks.push({ url: String(input), answer });
          return await answer.promise;
        }, { preconnect: realFetch.preconnect });
        const settle = async (ask: { readonly answer: ReturnType<typeof Promise.withResolvers<Response>> }, answered: boolean) => {
          await act(async () => {
            if (answered) ask.answer.resolve(new Response(null, { status: 200 }));
            else ask.answer.reject(new TypeError("Failed to fetch"));
            await ask.answer.promise.catch(() => undefined);
            for (let turn = 0; turn < 3; turn++) await Promise.resolve();
          });
        };
        const relayRow = () => element<HTMLAnchorElement>("a", element('li[data-pc-way="relay"]'));
        const assigned: string[] = [];
        (window.location as unknown as { assign: (href: string) => void }).assign = (href) => { assigned.push(href); };
        try {
          offline(true);
          await mount(offlinePage());
          expect(asks.map((ask) => ask.url)).toEqual(["https://account.example/v1/providers"]);
          await settle(asks[0]!, false);
          expect(alertsShown()).toEqual(["This device is not connected to the internet. Try again"]);
          await click(button("Try again"));
          expect(asks).toHaveLength(2);
          await settle(asks[1]!, true);
          expect(alertsShown().filter((text) => text.includes("internet"))).toEqual([]);
          let held = 0;
          await act(async () => { if (clickLink(relayRow())) held++; });
          expect([held, asks.length, assigned]).toEqual([1, 3, []]);
          await settle(asks[2]!, true);
          expect(assigned).toEqual([`/s/${ids.mac}/`]);
          await act(async () => { if (clickLink(relayRow())) held++; });
          await settle(asks[3]!, false);
          expect(assigned).toHaveLength(1);
          expect(alertsShown()).toContain("Connect this device to the internet to open the PC.");
        } finally { globalThis.fetch = realFetch; offline(false); }
      });

      it("says this device, in a browser, and opens nothing while it is offline", async () => {
        offline(true);
        try {
          await mount(offlinePage());
          expect(alertsShown()).toEqual(["This device is not connected to the internet. Try again"]);
          let held = 0;
          const relay = () => element<HTMLAnchorElement>("a", element('li[data-pc-way="relay"]'));
          await act(async () => { if (clickLink(relay())) held++; });
          expect(held).toBe(1);
          expect(alertsShown()).toContain("Connect this device to the internet to open the PC.");
          await act(async () => { offline(false); });
          await act(async () => { if (clickLink(relay())) held++; });
          expect(held).toBe(1);
        } finally { (navigator as { onLine?: boolean }).onLine = true; }
      });
    });

    it("goes back to the PC the phone app still has open while the person chooses another, marking it In use now, whatever way it connects", async () => {
      for (const [current, mark, canGoBack] of [[desk, "DeskTailscale", true], [`https://app.ovis.sh/s/${ids.home}/`, "Home serverRelay", true], [desk, "DeskTailscale", false]] as const) {
        await withHerdr(["getState", "open", ...(canGoBack ? ["backToCurrent"] : [])], (method) =>
          method === "getState" ? { saved: [desk], names: { [desk]: "Desk" }, choosing: true, current } : {},
        async (called) => {
          await mount(signedIn(four()));
          expect(rowTexts().map(([, text]) => text.replace(/Forget$/, ""))).toContain(`${mark}In use now`.replace("DeskTailscale", "DeskTailscaledesk.tail1e211e.ts.net"));
          const backs = all<HTMLButtonElement>("button[aria-label]").filter((node) => node.getAttribute("aria-label")?.startsWith("Back to "));
          expect(backs.length).toBe(canGoBack ? 1 : 0);
          if (canGoBack) { await click(backs[0]!); expect(called).toContain("HerdrShell.backToCurrent"); }
          await browser.render(null);
        });
      }
    });

    it("draws the front page's controls when the phone app does not answer what it saved, and lists what a late answer brings", async () => {
      await withApp(async () => {
        const answer = Promise.withResolvers<unknown>();
        let asked = 0;
        const setIos = (methods: string[]) => app([{ name: "HerdrShell", methods }], (method) => { if (method === "getState") { asked += 1; return answer.promise; } return {}; }, { platform: "ios" });
        setIos(["open"]);
        await mount(signedOutEmpty());
        expect([asked, view()]).toEqual([0, "add-pc"]);
        setIos(["getState", "open"]);
        await mount(signedOutEmpty());
        expect([asked, all("[data-view]").length]).toEqual([1, 0]);
        const deadline = Date.now() + 5_000;
        while (all("[data-view]").length === 0) {
          if (Date.now() > deadline) throw new Error("the front page stayed blank while the app did not answer");
          await act(async () => { await Promise.race([answer.promise, Bun.sleep(25)]); });
        }
        expect([view(), buttons("Continue with GitHub").length]).toEqual(["add-pc", 1]);
        await act(async () => { answer.resolve({ saved: [desk], names: {} }); await answer.promise; });
        expect([view(), rowTexts().map(([way]) => way)]).toEqual(["my-pcs", ["tailscale"]]);
      });
    });

    it("keeps a PC's own page on that PC's sign-in whatever the phone saved, and its Back on a relay with no accounts", async () => {
      await withHerdr(["getState", "open"], (method) => method === "getState" ? { saved: [desk], names: {} } : {}, async () => {
        await mount({ ...props({ kind: "empty", account: { kind: "signed-out", error: null } }), onSignIn: none });
        expect([view(), title(), buttons("Continue with GitHub").length]).toEqual(["add-pc", "Connect a PC", 1]);
        let backed = 0;
        await mount({ ...props({ kind: "empty" }), onBack: () => { backed += 1; } });
        expect(view()).toBe("add-pc");
        await click(back()[0]!);
        expect(backed).toBe(1);
      });
    });

    it("gives Add PC an entry of its own in the history, and moves the focus to its heading and back to Add PC", async () => {
      const pushed: unknown[] = [];
      (window.history as unknown as { pushState: (state: unknown) => void }).pushState = (state) => { pushed.push(state); };
      const focused: string[] = [];
      trackFocus(focused);
      await mount(signedIn(four()));
      expect(pushed).toHaveLength(0);
      await click(action("add-pc"));
      expect([view(), pushed.length, focused.at(-1)]).toEqual(["add-pc", 1, "h1"]);
      await click(back()[0]!);
      expect([view(), focused.at(-1)]).toEqual(["my-pcs", "add-pc"]);
      await click(action("add-pc"));
      await click(tab("ssh"));
      expect(pushed).toHaveLength(2);
    });

    it("keeps the code line beside the QR way in the phone app, signed out and signed in, both held while a sign-in is under way", async () => {
      await withApp(async () => {
        app([{ name: "CapacitorBarcodeScanner", methods: ["scanBarcode"] }], () => ({}));
        const ways = () => [action("scan-qr"), action("add-code")].map((node) => [node.getAttribute("data-action"), node.disabled === true]);
        await mount(signedOutEmpty());
        expect(ways()).toEqual([["scan-qr", false], ["add-code", false]]);
        await draw({ ...props({ kind: "empty", account: { kind: "signing-in", provider: "google" } }), scoped: false, onSignIn: none });
        expect(ways()).toEqual([["scan-qr", true], ["add-code", true]]);
        await mount(signedInEmpty());
        await openAdd();
        expect(ways()).toEqual([["scan-qr", false], ["add-code", false]]);
      });
    });

    it("offers Open Tailscale for a saved Tailscale PC while the phone app says Tailscale is off, instead of waiting for its open to fail", async () => {
      for (const on of [false, true]) {
        await withHerdr(["getState", "open", "tailscale", "openTailscale"], (method) =>
          method === "getState" ? { saved: [desk], names: { [desk]: "Desk" } } : method === "tailscale" ? { on } : {},
        async (called) => {
          await mount(signedOutEmpty());
          await click(element<HTMLButtonElement>('button[class="relay-add-saved-pc"]'));
          const card = () => all("[data-tailscale-off]");
          if (on) {
            expect(card()).toHaveLength(0);
            expect(called).toContain(`HerdrShell.open ${desk}/`);
          } else {
            expect(card().map(textOf)).toEqual(["Turn on Tailscale to connectOpen Tailscale"]);
            expect(opensOf(called)).toEqual([]);
            await click(element("button", card()[0]!));
            expect(called).toContain("HerdrShell.openTailscale");
          }
          await browser.render(null);
        });
      }
    });

    it("keeps the chosen tab, the list's search and an open in progress across the 1024 px line, both ways", async () => {
      screen.install();
      screen.set(false);
      await withHerdr(["getState", "open", "cancelOpen"], (method) =>
        method === "getState" ? { saved: [lan], names: {} } : method === "open" ? new Promise(() => {}) : {},
      async (called) => {
        await mount({ ...props({ kind: "list", devices: many(9), account: { kind: "signed-in", provider: "github", error: null, pcs: [] } }), scoped: false, onSignIn: none });
        const search = () => one("searches", all<HTMLInputElement>('input[type="search"]'));
        await browser.type(search(), "192");
        await click(savedRow("address"));
        await openAdd();
        await click(tab("ssh"));
        await act(async () => { screen.set(true); });
        expect([views(), panel(), search().value]).toEqual([["my-pcs", "add-pc"], "ssh", "192"]);
        await act(async () => { screen.set(false); });
        expect([view(), panel(), statusShown()]).toEqual(["add-pc", "ssh", ["Opening 192.168.0.5:7317…Cancel"]]);
        expect(called).not.toContain("HerdrShell.cancelOpen");
      });
    });

    it("leaves the pairing dialog the top of the history when the window narrows again under it, and gives Add PC its entry once the dialog closes", async () => {
      screen.install();
      screen.set(false);
      const pushed: unknown[] = [];
      (window.history as unknown as { pushState: (state: unknown) => void }).pushState = (state) => { pushed.push(state); };
      const front: RelayShellProps = signedInEmpty({ onCancel: () => { void draw(front); } });
      await mount(front);
      await openAdd();
      expect(pushed).toHaveLength(1);
      await act(async () => { screen.set(true); });
      await typeCode("ABCDE-12345");
      await draw({ ...front, state: miniCompare() });
      expect(dialog().getAttribute("data-pair-dialog")).toBe("compare");
      await act(async () => { screen.set(false); });
      expect(pushed).toHaveLength(1);
      await click(button("Cancel"));
      expect([dialogs().length, view(), pushed.length]).toEqual([0, "add-pc", 2]);
    });

    it("goes back from My PCs to the relay PC the app keeps open while the person chooses, signed out with nothing saved in this browser", async () => {
      const homeScope = `https://app.ovis.sh/s/${ids.home}/`;
      await withHerdr(["getState", "open", "backToCurrent"], (method) =>
        method === "getState" ? { saved: [homeScope], names: {}, choosing: true, current: homeScope } : {},
      async (called) => {
        await mount(signedOutEmpty());
        expect(view()).toBe("my-pcs");
        const backs = all<HTMLButtonElement>('button[aria-label="Back to this PC"]').filter(shown);
        expect(backs).toHaveLength(1);
        await click(backs[0]!);
        expect(called).toContain("HerdrShell.backToCurrent");
      });
    });

    it("marks only the scope the app keeps open on a self-hosted relay's origin, and names it on Back", async () => {
      const deskScope = `https://relay.example/s/${"e".repeat(32)}/`, laptopScope = `https://relay.example/s/${"f".repeat(32)}/`;
      await withHerdr(["getState", "open", "backToCurrent"], (method) =>
        method === "getState" ? { saved: [deskScope, laptopScope], names: { [deskScope]: "Desk", [laptopScope]: "Laptop" }, choosing: true, current: laptopScope } : {},
      async () => {
        await mount(signedIn(four()));
        expect(rowTexts().filter(([, text]) => text.includes("In use now")).map(([, text]) => text.split("Address")[0])).toEqual(["Laptop"]);
        expect(all<HTMLButtonElement>('button[aria-label="Back to Laptop"]').filter(shown)).toHaveLength(1);
      });
    });

    it("says a failed sign-in once on a wide screen, beside the sign-in it can try again", async () => {
      wide();
      await mount({ ...props({ kind: "list", devices: [deviceOf(ids.desk, "p620", AP)], account: { kind: "signed-out", error: "The sign-in did not finish." } }), scoped: false, onSignIn: none });
      const alerts = all('[role="alert"]').filter((node) => shown(node) && textOf(node).includes("The sign-in did not finish."));
      expect(alerts).toHaveLength(1);
      expect(all("*", element('[data-view="add-pc"]')).filter((node) => node === alerts[0])).toHaveLength(1);
    });

    it("keeps an open the person started in view when they go on to Add PC: its status follows, and only then does the app open it", async () => {
      const tailscale = Promise.withResolvers<{ on?: boolean }>();
      await withHerdr(["getState", "open", "tailscale", "cancelOpen"], (method) =>
        method === "getState" ? { saved: [desk], names: {} } : method === "tailscale" ? tailscale.promise : method === "open" ? new Promise(() => {}) : {},
      async (called) => {
        await mount(signedIn(four()));
        await click(savedRow("tailscale"));
        await openAdd();
        expect(statusShown()).toEqual(["Opening desk.tail1e211e.ts.net…Cancel"]);
        await act(async () => { tailscale.resolve({ on: true }); await tailscale.promise; });
        expect(called).toContain(`HerdrShell.open ${desk}/`);
        expect(statusShown()).toEqual(["Opening desk.tail1e211e.ts.net…Cancel"]);
      });
    });

    it("starts no open for a QR read after the control that scanned it is gone", async () => {
      const scanned = Promise.withResolvers<{ ScanResult: string }>();
      await withHerdr(["open"], (method) => method === "scanBarcode" ? scanned.promise : method === "open" ? new Promise(() => {}) : {}, async (called) => {
        await mount(signedOutEmpty());
        await click(action("scan-qr"));
        await click(tab("ssh"));
        await act(async () => { scanned.resolve({ ScanResult: desk }); await scanned.promise; });
        expect([opensOf(called), statusShown()]).toEqual([[], []]);
      }, { extra: [{ name: "CapacitorBarcodeScanner", methods: ["scanBarcode"] }] });
    });

    it("keeps an open running when the tab that started it gives way to another, on a wide screen", async () => {
      wide();
      await withHerdr(["getState", "open", "cancelOpen"], (method) => method === "getState" ? { saved: [], names: {} } : method === "open" ? new Promise(() => {}) : {}, async (called) => {
        await mount(signedIn(four()));
        await click(tab("tailscale"));
        await submit(element<HTMLFormElement>("form", element('[data-tab-panel="tailscale"]')), "other.tail1e211e.ts.net");
        await click(tab("ssh"));
        expect(called).not.toContain("HerdrShell.cancelOpen");
        expect(statusShown()).toEqual(["Opening other.tail1e211e.ts.net…Cancel", "Opening other.tail1e211e.ts.net…Cancel"]);
      });
    });

    it("ends an open the app never answers once its deadline passes, says why, and takes the next tap", async () => {
      jest.useFakeTimers();
      try {
        await withHerdr(["getState", "open"], (method) => method === "getState" ? { saved: [lan, "http://192.168.0.6:7317"], names: {} } : method === "open" ? new Promise(() => {}) : {}, async (called) => {
          await mount(signedOutEmpty());
          const rows = () => all('li[data-pc-way="address"]').map((node) => element<HTMLButtonElement>('button[class="relay-add-saved-pc"]', node));
          await click(rows()[0]!);
          expect(statusShown()).toEqual(["Opening 192.168.0.5:7317…"]);
          await click(rows()[1]!);
          expect(opensOf(called)).toHaveLength(1);
          await act(async () => { jest.advanceTimersByTime(30_000); });
          expect(statusShown()).toEqual([]);
          expect(alertsShown().join(" ")).toContain("192.168.0.5:7317 did not answer within 20 seconds.");
          await click(rows()[1]!);
          expect(opensOf(called)).toEqual([`HerdrShell.open ${lan}/`, "HerdrShell.open http://192.168.0.6:7317/"]);
        });
      } finally { jest.useRealTimers(); }
    });

    it("asks the app whether Tailscale is on, when it comes back, only from a Tailscale tab that is on screen", async () => {
      await withHerdr(["getState", "tailscale"], (method) => method === "getState" ? { saved: [], names: {} } : method === "tailscale" ? { on: true } : {}, async (called) => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
        await mount(signedIn(four()));
        await openAdd();
        await click(tab("tailscale"));
        const asked = () => called.filter((call) => call === "HerdrShell.tailscale").length;
        expect(asked()).toBe(1);
        await click(back()[0]!);
        await act(async () => { browser.window.document.dispatchEvent(new browser.window.Event("visibilitychange")); });
        expect(asked()).toBe(1);
        await openAdd();
        expect(asked()).toBe(2);
        await act(async () => { browser.window.document.dispatchEvent(new browser.window.Event("visibilitychange")); });
        expect(asked()).toBe(3);
      });
    });

    it("ends a code's lookup when the person leaves it: folding its field, Add PC's Back, another tab, the comparison's Cancel or a sign-in, after which its result changes nothing", async () => {
      const compare = miniCompare();
      const leave: (() => Promise<void>)[] = [() => click(action("add-code")), () => click(back()[0]!), () => click(tab("tailscale"))];
      for (const go of leave) {
        const calls: string[] = [];
        const page: RelayShellProps = signedInEmpty({ onCancel: () => { calls.push("cancel"); } });
        await mount(page);
        await openAdd();
        await typeCode("ABCDE-12345");
        await draw({ ...page, state: { kind: "code-looking" } });
        expect(element<HTMLInputElement>('input[name="code"]').readOnly).toBe(true);
        await go();
        expect(calls).toEqual(["cancel"]);
        await draw(page);
        await draw({ ...page, state: compare });
        expect(dialogs()).toHaveLength(0);
        await draw(page);
      }
      const calls: string[] = [];
      const page: RelayShellProps = signedInEmpty({ onCancel: () => { calls.push("cancel"); } });
      await mount(page);
      await openAdd();
      await typeCode("ABCDE-12345");
      await draw({ ...page, state: compare });
      expect(dialog().getAttribute("data-pair-dialog")).toBe("compare");
      await click(button("Cancel"));
      expect([calls, dialogs().length]).toEqual([["cancel"], 0]);
      const signed: string[] = [];
      const out: RelayShellProps = signedOutEmpty({ onSignIn: () => { signed.push("sign-in"); }, onCancel: () => { signed.push("cancel"); } });
      await mount(out);
      await typeCode("x");
      await draw({ ...out, state: { kind: "code-entry", failure: "not-a-code" } });
      expect(element<HTMLInputElement>('input[name="code"]').readOnly).toBe(false);
      await click(button("Continue with GitHub"));
      expect(signed).toEqual(["cancel", "sign-in"]);
    });

    it("moves the focus to Add PC's title when Add PC opens it, never when the window narrows under it", async () => {
      screen.install();
      screen.set(false);
      const focused: string[] = [];
      trackFocus(focused);
      await mount(signedIn(four()));
      await click(action("add-pc"));
      expect(focused.filter((each) => each === "h1")).toHaveLength(1);
      await act(async () => { screen.set(true); });
      await act(async () => { screen.set(false); });
      expect(focused.filter((each) => each === "h1")).toHaveLength(1);
    });

    it("keeps a failed sign-in in view on another tab, on a wide screen and on a phone, said once", async () => {
      const failing = { ...props({ kind: "list", devices: [deviceOf(ids.desk, "p620", AP)], account: { kind: "signed-out", error: "The sign-in did not finish." } }), scoped: false, onSignIn: none } satisfies RelayShellProps;
      const said = () => all('[role="alert"]').filter((node) => shown(node) && textOf(node).includes("The sign-in did not finish.")).length;
      wide();
      await mount(failing);
      expect(said()).toBe(1);
      await click(tab("tailscale"));
      expect(said()).toBe(1);
      screen.set(false);
      await mount(failing);
      expect(said()).toBe(1);
      await openAdd();
      expect(said()).toBe(1);
      await click(tab("ssh"));
      expect(said()).toBe(1);
    });

    it("never says Needs approval: an account PC this device is not let into yet is On or Off like any other", async () => {
      await mount(signedIn(four()));
      expect(rowTexts()).toEqual([["relay", "Desk PCRelayOn"], ["relay", "MacBookRelay"], ["relay", "Home serverRelayOff"], ["relay", "Mac miniRelayOn"]]);
      expect(textOf(document.body)).not.toContain("Needs approval");
    });

    it("lists the phone app's own PCs on My PCs after the relay's, each opened at its own address, Forget on a Tailscale or address one, and no list on the tabs", async () => {
      await withHerdr(["getState", "open", "forget"], (method) =>
        method === "getState" ? { saved: [desk, lan, "http://127.0.0.1:41234"], names: { [desk]: "Desk", "http://127.0.0.1:41234": "lab-linux" } } : {},
      async (called) => {
        await mount({ ...props({ kind: "list", devices: [deviceOf(ids.mac, "MacBook", AP)], account: { kind: "signed-out", error: null } }), scoped: false, onSignIn: none, onForgetSaved: none });
        expect(view()).toBe("my-pcs");
        expect(rowTexts()).toEqual([["relay", "MacBookRelay"], ["tailscale", "DeskTailscaledesk.tail1e211e.ts.net"], ["address", "192.168.0.5:7317Address"], ["ssh", "lab-linuxSSH127.0.0.1:41234"]]);
        expect(element<HTMLAnchorElement>('a[class="relay-add-saved-pc"]').getAttribute("href")).toBe(`/s/${ids.mac}/`);
        const rows = () => all("li[data-pc-way]").filter((node) => node.getAttribute("data-pc-way") !== "relay");
        for (const [index, opens] of [`${desk}/`, `${lan}/`, "http://127.0.0.1:41234/"].entries()) {
          await click(element("button.relay-add-saved-pc", rows()[index]!));
          expect(opensOf(called).at(-1)).toBe(`HerdrShell.open ${opens}`);
        }
        await forgetPcs();
        await click(element('button[data-action="forget-pc"]', element(`li[data-tailnet-pc="${desk}"]`)));
        expect(called).toContain(`HerdrShell.forget ${desk}`);
        expect(called.filter((call) => call === "HerdrShell.getState")).toHaveLength(2);
        await click(action("forget-done"));
        await openAdd();
        for (const way of ["tailscale", "ssh"]) {
          await click(tab(way));
          expect(all("[data-pc-way]").filter(shown)).toHaveLength(0);
        }
      });
    });

    it("scans a PC's QR from Add PC's relay tab in the phone app, and keeps the address field under Open Tailscale on the Tailscale tab while Tailscale is off", async () => {
      const assigned: string[] = [];
      (window.location as unknown as { assign: (href: string) => void }).assign = (href) => { assigned.push(href); };
      let tailscaleOn = true;
      await withHerdr(["getState", "tailscale", "openTailscale", "open"], (method) =>
        method === "getState" ? { saved: [desk, lan, "http://100.101.1.2:7317"], names: { [desk]: "Desk" } }
          : method === "tailscale" ? { on: tailscaleOn }
          : method === "scanBarcode" ? { ScanResult: `https://app.ovis.sh/s/${ids.mini}/#offer=abc` } : {},
      async (called) => {
        const page = signedInEmpty();
        await mount(page);
        expect(rowTexts().map(([way, text]) => [way, text.replace(/Forget$/, "")])).toEqual([["tailscale", "DeskTailscaledesk.tail1e211e.ts.net"], ["tailscale", "100.101.1.2:7317Tailscale"], ["address", "192.168.0.5:7317Address"]]);
        await openAdd();
        expect(all<HTMLButtonElement>('button[data-action="add-code"]')).toHaveLength(1);
        await click(action("scan-qr"));
        expect(assigned).toEqual([`https://app.ovis.sh/s/${ids.mini}/#offer=abc`]);
        await click(tab("tailscale"));
        expect([all<HTMLInputElement>("input").length, all("[data-tailnet-pc]").filter(shown).length]).toEqual([1, 0]);
        tailscaleOn = false;
        await mount(page);
        await openAdd();
        await click(tab("tailscale"));
        const tailscalePanel = element('[data-tab-panel="tailscale"]');
        const [card, field] = [element("[data-tailscale-off]", tailscalePanel), element("input", tailscalePanel)];
        expect(all("*", tailscalePanel).filter((node) => node === card || node === field)).toEqual([card, field]);
        await click(button("Open Tailscale"));
        expect(called).toContain("HerdrShell.openTailscale");
      }, { extra: [{ name: "CapacitorBarcodeScanner" }] });
    });

    it("opens an account PC's standing QR scanned from the relay tab, and still refuses another app's pairing link", async () => {
      const assigned: string[] = [];
      (window.location as unknown as { assign: (href: string) => void }).assign = (href) => { assigned.push(href); };
      let scanned = "";
      await withApp(async () => {
        app([{ name: "CapacitorBarcodeScanner" }], (method) => method === "scanBarcode" ? { ScanResult: scanned } : {});
        await mount(signedInEmpty());
        await openAdd();
        const scan = async (qr: string): Promise<string> => {
          scanned = qr;
          await click(action("scan-qr"));
          return all('[role="alert"]').map(textOf).join("");
        };
        expect(await scan(signInLink("https://app.ovis.sh", ids.mini, "github"))).toBe("");
        expect(await scan(signInLink("https://app.ovis.sh", ids.desk, null))).toBe("");
        expect(assigned).toEqual([`https://app.ovis.sh/s/${ids.mini}/#sign-in=github`, `https://app.ovis.sh/s/${ids.desk}/`]);
        expect(await scan(`https://other.example/s/${ids.mini}/#offer=abc`)).toBe("This pairing link is not this app's. Scan the QR code your PC shows.");
        for (const bad of ["/#sign-in=github", `/s/${ids.mini}/#pcs`, `/s/${ids.mini}/sw.js`, `/s/${ids.mini}/manifest.webmanifest#sign-in=github`, `/s/${ids.mini}/x/`, `/s/${ids.mini}//`, `/s/${ids.mini}/%2F`, `/s/${ids.mini}`,
          `/s/${ids.mini}/?pcs`, `/s/${ids.mini}/?next=1#sign-in=github`, `/s/${ids.mini}/#sign-in=`, `/s/${ids.mini}/#sign-in=unknown`, `/s/${ids.mini}/#sign-in=github&pcs`]) {
          expect(await scan(`https://app.ovis.sh${bad}`)).toBe("That is not an http or https address.");
        }
        expect(assigned).toHaveLength(2);
        expect(await scan(`https://someone@app.ovis.sh/s/${ids.mini}/#sign-in=google`)).toBe("");
        expect(assigned.at(-1)).toBe(`https://app.ovis.sh/s/${ids.mini}/#sign-in=google`);
      });
    });

    it("hands SSH from the SSH tab's first field to the phone app's own SSH screen, with Add by address under it, and offers no SSH in a browser", async () => {
      const shownProps = signedInEmpty();
      await mount(shownProps);
      await openAdd();
      await click(tab("ssh"));
      expect([all<HTMLInputElement>("input").length, button("Add by address").className]).toEqual([0, "connect-address-link"]);
      await withHerdr(["open", "openSshSetup"], () => ({}), async (called) => {
        await mount(shownProps);
        await openAdd();
        await click(tab("ssh"));
        expect([textOf(element("label")), element<HTMLInputElement>('input[name="address"]').placeholder]).toEqual(["SSH", "user@host"]);
        await submit(element<HTMLFormElement>("form"), "pi@192.168.0.20:2222");
        expect(called.filter((call) => call !== "HerdrShell.getState")).toEqual(["HerdrShell.openSshSetup pi@192.168.0.20:2222"]);
        expect(called.some((line) => line.startsWith("OvisSsh."))).toBe(false);
      }, { extra: [{ name: "OvisSsh", methods: ["add"] }], recordKey: "target" });
    });

    it("opens My PCs when asked by its address (/#add), and types a code in its Add PC signed out, coming back to it after", async () => {
      (window.location as { hash?: string }).hash = "#add";
      sessionStorage.setItem(ADD_PC_FROM_KEY, `/s/${ids.desk}/`);
      const shownProps = { ...props({ kind: "list", devices: [deviceOf(ids.desk, "p620", AP)], account: { kind: "signed-out", error: null } }), scoped: false, onSignIn: none, addEntry: true };
      await mount(shownProps);
      expect([title(), back().length]).toEqual(["Your PCs", 1]);
      await openAdd();
      await typeCode("ABCDE-12345");
      await draw({ ...shownProps, state: { kind: "code-entry", failure: "no-pc" } });
      expect([view(), all<HTMLInputElement>('input[name="code"]').length]).toEqual(["add-pc", 1]);
      await draw(shownProps);
      expect(view()).toBe("add-pc");
      await click(back()[0]!);
      expect([view(), back().length]).toEqual(["my-pcs", 1]);
    });

    it("takes a code typed in /#add's Add PC on to the pairing dialog once it found its PC, signed in too", async () => {
      (window.location as { hash?: string }).hash = "#add";
      const shownProps = { ...signedIn(four()), addEntry: true };
      await mount(shownProps);
      await openAdd();
      await typeCode("ABCDE-12345");
      await draw({ ...shownProps, state: miniCompare() });
      expect(dialog().getAttribute("data-pair-dialog")).toBe("compare");
    });

    it("marks on /#add the PC it was opened from In use now instead of its state, and its Back goes back to that PC, leaving My PCs without one", async () => {
      (window.location as { hash?: string }).hash = "#add";
      const went: string[] = [];
      (window.history as { back: () => void }).back = () => { went.push("back"); };
      sessionStorage.setItem(ADD_PC_FROM_KEY, `/s/${ids.home}/`);
      await mount({ ...signedIn(four()), addEntry: true });
      expect(title()).toBe("Your PCs");
      expect(rowTexts()).toEqual([["relay", "Desk PCRelayOn"], ["relay", "MacBookRelay"], ["relay", "Home serverRelayIn use now"], ["relay", "Mac miniRelayOn"]]);
      expect(sessionStorage.getItem(ADD_PC_FROM_KEY)).toBeNull();
      await click(back()[0]!);
      expect([went, back().length, title()]).toEqual([["back"], 0, "Your PCs"]);
      expect(rowTexts().map(([, text]) => text)).toContain("Home serverRelayOff");
    });

    it("carries no Forget on a row; the menu's Forget PCs, signed out too, puts Forget in place of each forgettable row's chevron, opens no row, and Done ends it", async () => {
      await withHerdr(["getState", "open", "forget"], (method) =>
        method === "getState" ? { saved: [desk, lan, "http://127.0.0.1:41234"], names: { [desk]: "Desk", "http://127.0.0.1:41234": "lab-linux" } } : {},
      async (called) => {
        const forgot: string[] = [];
        await mount({ ...props({ kind: "list", devices: [deviceOf(ids.mac, "MacBook", AP)], account: { kind: "signed-out", error: null } }), scoped: false, onSignIn: none, onForgetSaved: (serverId) => { forgot.push(serverId); } });
        expect([all<HTMLButtonElement>("button").filter((node) => textOf(node) === "Forget" && shown(node)).length, openers().length]).toEqual([0, 4]);
        await forgetPcs();
        expect(forgets().map((node) => node.getAttribute("aria-label"))).toEqual(["Forget MacBook", "Forget Desk", "Forget 192.168.0.5:7317"]);
        expect([openers().length, all('[class="relay-shell-pc-glyph"]').filter(shown).length]).toEqual([0, 0]);
        await click(forgets()[0]!);
        await click(forgets()[1]!);
        expect(forgot).toEqual([ids.mac]);
        expect(called).toContain(`HerdrShell.forget ${desk}`);
        await click(action("forget-done"));
        expect([forgets().length, openers().length, all<HTMLButtonElement>('button[data-action="add-pc"]').filter(shown).length]).toEqual([0, 4, 1]);
      });
    });

    it("asks once more, in the row, before it forgets the PC in use, and offers no Forget PCs with nothing to forget", async () => {
      await withApp(async () => {
        const called = app([{ name: "HerdrShell", methods: ["getState", "open", "forget", "backToCurrent"] }], (method) =>
          method === "getState" ? { saved: [desk, lan], names: { [desk]: "Desk" }, choosing: true, current: lan } : {});
        await mount(signedOutEmpty());
        await forgetPcs();
        const inUse = () => forgets().find((node) => node.getAttribute("aria-label") === "Forget 192.168.0.5:7317")!;
        const ask = () => all("[data-forget-ask]").filter(shown);
        await click(inUse());
        expect([forgetsOf(called), ask().map(textOf)]).toEqual([[], ["This is the PC in use now. Forget it?ForgetCancel"]]);
        await click(one("Cancel", all("button", ask()[0]!).filter((node) => textOf(node) === "Cancel")));
        expect([ask().length, forgetsOf(called)]).toEqual([0, []]);
        await click(inUse());
        await click(one("Forget", all("button", ask()[0]!).filter((node) => textOf(node) === "Forget")));
        expect(forgetsOf(called)).toEqual([`HerdrShell.forget ${lan}`]);
        app([{ name: "HerdrShell", methods: ["getState", "open", "forget"] }], (method) => method === "getState" ? { saved: ["http://127.0.0.1:41234"], names: {} } : {});
        await mount(signedOutEmpty());
        expect([view(), all<HTMLButtonElement>('button[data-action="account-menu"]').filter(shown).length]).toEqual(["my-pcs", 0]);
      });
    });

    it("says, in Forget PCs, in Forget's place, why a row has none: an account PC, an SSH PC", async () => {
      await withHerdr(["getState", "open", "forget"], (method) =>
        method === "getState" ? { saved: [desk, "http://127.0.0.1:41234"], names: { "http://127.0.0.1:41234": "lab-linux" } } : {},
      async () => {
        const mac = pc(ids.mac, "hasang-uui-MacBookPro", "paired", { paired: false, linked: false, last_seen_at: new Date().toISOString(), join: { server_public_key: "k", relay: AP } });
        await mount({ ...props({ kind: "empty", account: { kind: "signed-in", provider: "github", error: null, pcs: [mac] } }), scoped: false, onSignIn: none });
        const reasons = () => all("[data-kept]").filter(shown).map((node) => [node.getAttribute("data-kept"), textOf(node)]);
        expect(reasons()).toEqual([]);
        await forgetPcs();
        expect(forgets().map((node) => node.getAttribute("aria-label"))).toEqual(["Forget desk"]);
        expect(reasons()).toEqual([["account", "Account PC"], ["ssh", "SSH PC"]]);
        expect(all("[data-kept]").filter(shown).map((node) => node.parentElement?.className)).toEqual(["my-pc", "my-pc"]);
      });
    });

    it("claims no account PC is on while the account cannot be read", async () => {
      const mac = pc(ids.mac, "hasang-uui-MacBookPro", "paired", { paired: false, linked: false, last_seen_at: new Date().toISOString(), join: { server_public_key: "k", relay: AP } });
      const page = (error: string | null) => ({ ...props({ kind: "empty", account: { kind: "signed-in", provider: "github", error, pcs: [mac] } }), scoped: false, onSignIn: none });
      await mount(page(null));
      expect(rowTexts()).toEqual([["relay", "hasang-uui-MacBookProRelayOn"]]);
      await mount(page("The account service could not be reached. The PCs this device is paired with still work."));
      expect(rowTexts()).toEqual([["relay", "hasang-uui-MacBookProRelay"]]);
    });

    const lines = () => all("[data-way-line]").filter(shown).map((line) => {
      let after = line.nextElementSibling;
      while (after !== null && !after.matches("button, [data-kept], span")) after = after.nextElementSibling;
      return [line.getAttribute("data-way-line"), textOf(line), after === null ? "" : textOf(after)];
    });

    it("lists a PC saved by the relay and by its Tailscale address as one row, both ways tagged, always opened by the relay whatever loaded last", async () => {
      await withHerdr(["getState", "open", "forget", "tailscale"], (method) =>
        method === "getState" ? { saved: [tail, scope, desk], names: { [desk]: "hasang-uui-MacBookPro" }, ids: { [tail]: ids.mac } } : method === "tailscale" ? { on: true } : method === "open" ? new Promise(() => {}) : {},
      async (called) => {
        await mount(macList());
        expect(rowTexts()).toEqual([["relay", "hasang-uui-MacBookProRelay · Tailscale"], ["tailscale", "hasang-uui-MacBookProTailscaledesk.tail1e211e.ts.net"]]);
        expect([openers()[0]!.localName, openers()[0]!.getAttribute("href"), opensOf(called)]).toEqual(["a", `/s/${ids.mac}/`, []]);
      });
    });

    it("never lets an address that claims a relay PC's ID name it or give it a state", async () => {
      await withHerdr(["getState", "open", "forget", "backToCurrent"], (method) =>
        method === "getState" ? { saved: [tail], names: { [tail]: "not-the-mac" }, ids: { [tail]: ids.mac }, choosing: true, current: tail } : {},
      async () => {
        const unnamed = { ...deviceOf(ids.mac, "x", AP), name: undefined } as unknown as ReturnType<typeof deviceOf>;
        await mount({ ...props({ kind: "list", devices: [unnamed], account: { kind: "signed-out", error: null } }), scoped: false, onSignIn: none, onForgetSaved: none });
        expect([rowTexts(), openers()[0]!.getAttribute("href")]).toEqual([[["relay", "Unnamed PCRelay · Tailscale"]], `/s/${ids.mac}/`]);
      });
    });

    it("lists the ways of a row of several one to a line in Forget PCs, each forgotten on its own, or why not", async () => {
      await withApp(async () => {
        let called = app([{ name: "HerdrShell", methods: ["getState", "open", "forget"] }], (method) =>
          method === "getState" ? { saved: [tail], names: {}, ids: { [tail]: ids.mac } } : {});
        const forgot: string[] = [];
        await mount(macList({ onForgetSaved: (serverId) => { forgot.push(serverId); } }));
        await forgetPcs();
        expect(lines()).toEqual([["relay", "Relay", "Forget"], ["tailscale", "Tailscalemacbookpro.tail1e211e.ts.net:17317", "Forget"]]);
        expect(forgets().map((node) => node.getAttribute("aria-label"))).toEqual(["Forget hasang-uui-MacBookPro · Relay", "Forget hasang-uui-MacBookPro · Tailscale"]);
        await click(forgets()[1]!);
        expect([forgetsOf(called), forgot]).toEqual([[`HerdrShell.forget ${tail}`], []]);
        await click(forgets()[0]!);
        expect(forgot).toEqual([ids.mac]);

        called = app([{ name: "HerdrShell", methods: ["getState", "open", "forget"] }], (method) =>
          method === "getState" ? { saved: [sshMac], names: {}, ids: { [sshMac]: ids.mac } } : {});
        await mount(macList());
        await forgetPcs();
        expect(lines()).toEqual([["relay", "Relay", "Forget"], ["ssh", "SSH127.0.0.1:47317", "SSH PC"]]);

        called = app([{ name: "HerdrShell", methods: ["getState", "open", "forget"] }], (method) =>
          method === "getState" ? { saved: [tail], names: {}, ids: { [tail]: ids.mac } } : {});
        const mac = pc(ids.mac, "hasang-uui-MacBookPro", "paired", { paired: false, linked: false, last_seen_at: new Date().toISOString(), join: { server_public_key: "k", relay: AP } });
        await mount({ ...props({ kind: "empty", account: { kind: "signed-in", provider: "github", error: null, pcs: [mac] } }), scoped: false, onSignIn: none });
        await forgetPcs();
        expect(lines()).toEqual([["relay", "Relay", "Account PC"], ["tailscale", "Tailscalemacbookpro.tail1e211e.ts.net:17317", "Forget"]]);
        await click(forgets()[0]!);
        expect(forgetsOf(called)).toEqual([`HerdrShell.forget ${tail}`]);
      });
    });

    it("forgets one of two address ways of one ID at a time, each from its own line, the other staying", async () => {
      await withHerdr(["getState", "open", "forget"], (method) =>
        method === "getState" ? { saved: [tail, lan], names: {}, ids: { [tail]: ids.mac, [lan]: ids.mac } } : {},
      async (called) => {
        await mount(signedOutEmpty());
        await forgetPcs();
        expect(lines()).toEqual([["tailscale", "Tailscalemacbookpro.tail1e211e.ts.net:17317", "Forget"], ["address", "Address192.168.0.5:7317", "Forget"]]);
        await click(forgets()[1]!);
        expect([all("[data-forget-ask]").filter(shown).length, forgetsOf(called)]).toEqual([0, [`HerdrShell.forget ${lan}`]]);
      });
    });

    it("asks once more before it forgets the relay way of the PC in use, and only that way", async () => {
      await withHerdr(["getState", "open", "forget", "backToCurrent"], (method) =>
        method === "getState" ? { saved: [tail, scope], names: {}, ids: { [tail]: ids.mac }, choosing: true, current: scope } : {},
      async (called) => {
        const forgot: string[] = [];
        await mount(macList({ onForgetSaved: (serverId) => { forgot.push(serverId); } }));
        await forgetPcs();
        const ask = () => all("[data-forget-ask]").filter(shown);
        await click(forgets()[0]!);
        expect([ask().map(textOf), forgot]).toEqual([["This is the PC in use now. Forget it?ForgetCancel"], []]);
        await click(one("Forget", all("button", ask()[0]!).filter((node) => textOf(node) === "Forget")));
        expect([forgot, forgetsOf(called)]).toEqual([[ids.mac], []]);
      });
    });

    it("offers a row's other saved way by name when its open fails: a row of saved ways, and a relay PC's own page", async () => {
      await withApp(async () => {
        const called = app([{ name: "HerdrShell", methods: ["getState", "open"] }], (method, options) =>
          method === "getState" ? { saved: [tail, lan], names: {}, ids: { [tail]: ids.mac, [lan]: ids.mac } }
            : method === "open" && options.url === `${tail}/` ? Promise.reject(Object.assign(new Error("unknown-host"), { code: "unknown-host" })) : method === "open" ? new Promise(() => {}) : {});
        await mount(signedOutEmpty());
        expect(rowTexts()).toEqual([["tailscale", "macbookproTailscale · Addressmacbookpro.tail1e211e.ts.net:17317"]]);
        await click(openers()[0]!);
        await act(async () => { await Promise.resolve(); });
        expect(wayLines()).toEqual([["Open 192.168.0.5:7317 (Address)", "AddressOpen 192.168.0.5:7317"]]);
        await click(wayButtons()[0]!);
        expect(opensOf(called)).toEqual([`HerdrShell.open ${tail}/`, `HerdrShell.open ${lan}/`]);

        const again = app([{ name: "HerdrShell", methods: ["getState", "open"] }], (method) =>
          method === "getState" ? { saved: [tail], names: {}, ids: { [tail]: ids.mac } } : method === "open" ? new Promise(() => {}) : {});
        await mount(props({ kind: "failed", failure: "pc-offline", name: "hasang-uui-MacBookPro", detail: null, server_id: ids.mac }));
        await act(async () => { await Promise.resolve(); });
        expect(wayLines()).toEqual([["Open macbookpro.tail1e211e.ts.net:17317 (Tailscale)", "TailscaleOpen macbookpro.tail1e211e.ts.net:17317"]]);
        await click(wayButtons()[0]!);
        expect(opensOf(again)).toEqual([`HerdrShell.open ${tail}/`]);

        app([{ name: "HerdrShell", methods: ["getState", "open"] }], (method) => method === "getState" ? { saved: [tail], names: {}, ids: { [tail]: ids.mac } } : {});
        await mount(props({ kind: "failed", failure: "identity-changed", name: "hasang-uui-MacBookPro", detail: null, server_id: ids.mac }));
        expect(wayButtons()).toHaveLength(0);
      });
    });

    it("ends the other way's open of a Tailscale address in the Tailscale-off card while the phone's Tailscale is off: a relay PC's own page, and My PCs", async () => {
      await withApp(async () => {
        const card = () => all("[data-tailscale-off]").filter(shown);
        const called = app([{ name: "HerdrShell", methods: ["getState", "open", "tailscale", "openTailscale"] }], (method) =>
          method === "getState" ? { saved: [tail], names: {}, ids: { [tail]: ids.mac } } : method === "tailscale" ? { on: false } : method === "open" ? new Promise(() => {}) : {});
        await mount(props({ kind: "failed", failure: "pc-offline", name: "hasang-uui-MacBookPro", detail: null, server_id: ids.mac }));
        await settleTurns();
        expect(card()).toHaveLength(0);
        await click(wayButtons()[0]!);
        await settleTurns();
        expect([card().map(textOf), opensOf(called)]).toEqual([["Turn on Tailscale to connectOpen Tailscale"], []]);
        await click(element("button", card()[0]!));
        expect(called).toContain("HerdrShell.openTailscale");

        const again = app([{ name: "HerdrShell", methods: ["getState", "open", "tailscale", "openTailscale"] }], (method, options) =>
          method === "getState" ? { saved: [lan, tail], names: {}, ids: { [tail]: ids.mac, [lan]: ids.mac } } : method === "tailscale" ? { on: false }
            : method === "open" && options.url === `${lan}/` ? Promise.reject(Object.assign(new Error("unknown-host"), { code: "unknown-host" })) : method === "open" ? new Promise(() => {}) : {});
        await mount(signedOutEmpty());
        await click(openers()[0]!);
        await settleTurns();
        expect(wayButtons().map((node) => node.getAttribute("aria-label"))).toEqual(["Open macbookpro.tail1e211e.ts.net:17317 (Tailscale)"]);
        await click(wayButtons()[0]!);
        await settleTurns();
        expect([card().map(textOf), opensOf(again)]).toEqual([["Turn on Tailscale to connectOpen Tailscale"], [`HerdrShell.open ${lan}/`]]);
      });
    });

    it.each([["phone", false], ["wide", true]] as const)("lists a row's other saved ways behind its More ways, closed at first, each line its tag and whole host opening that way; the row still opens by the relay (%s)", async (_layout, screenWide) => {
      if (screenWide) wide();
      await withHerdr(["getState", "open", "forget", "tailscale"], (method) =>
        method === "getState" ? { saved: [tail, lan, desk], names: {}, ids: { [tail]: ids.mac, [lan]: ids.mac } } : method === "tailscale" ? { on: true } : method === "open" ? new Promise(() => {}) : {},
      async (called) => {
        await mount({ ...props({ kind: "list", devices: [deviceOf(ids.mac, "hasang-uui-MacBookPro", AP), deviceOf(ids.desk, "Desk PC", AP)], account: { kind: "signed-out", error: null } }), scoped: false, onSignIn: none, onForgetSaved: none });
        const rows = rowTexts();
        expect(rows).toEqual([["relay", "hasang-uui-MacBookProRelay · Tailscale · Address"], ["relay", "Desk PCRelay"], ["tailscale", "deskTailscaledesk.tail1e211e.ts.net"]]);
        expect(moreWays().map((node) => [node.getAttribute("aria-label"), node.getAttribute("aria-expanded")])).toEqual([["More ways to open hasang-uui-MacBookPro", "false"]]);
        expect(wayLines()).toEqual([]);
        const controlled = () => all("[id]").filter((node) => node.id === moreWays()[0]!.getAttribute("aria-controls")).map((node) => node.hidden);
        expect([controlled(), openers()[0]!.localName, openers()[0]!.getAttribute("href")]).toEqual([[true], "a", `/s/${ids.mac}/`]);
        await click(moreWays()[0]!);
        expect([moreWays()[0]!.getAttribute("aria-expanded"), controlled()]).toEqual(["true", [false]]);
        expect(wayLines()).toEqual([
          ["Open macbookpro.tail1e211e.ts.net:17317 (Tailscale)", "TailscaleOpen macbookpro.tail1e211e.ts.net:17317"],
          ["Open 192.168.0.5:7317 (Address)", "AddressOpen 192.168.0.5:7317"],
        ]);
        expect([opensOf(called), openers()[0]!.getAttribute("href")]).toEqual([[], `/s/${ids.mac}/`]);
        await click(wayButtons()[1]!);
        expect(opensOf(called)).toEqual([`HerdrShell.open ${lan}/`]);
        await click(moreWays()[0]!);
        expect([wayLines(), rowTexts()]).toEqual([[], rows]);
      });
    });

    it("lists, on a row of saved ways alone, the ways other than the one its tap opens", async () => {
      await withHerdr(["getState", "open", "forget", "tailscale"], (method) =>
        method === "getState" ? { saved: [lan, tail], names: {}, ids: { [tail]: ids.mac, [lan]: ids.mac } } : method === "tailscale" ? { on: true } : method === "open" ? new Promise(() => {}) : {},
      async (called) => {
        await mount(signedOutEmpty());
        await click(moreWays()[0]!);
        expect(wayLines()).toEqual([["Open macbookpro.tail1e211e.ts.net:17317 (Tailscale)", "TailscaleOpen macbookpro.tail1e211e.ts.net:17317"]]);
        await click(wayButtons()[0]!);
        await settleTurns();
        expect(opensOf(called)).toEqual([`HerdrShell.open ${tail}/`]);
      });
    });

    it("shows, on a row of saved ways alone, the way the app keeps open, whose row goes back to it, and lists the others under More ways", async () => {
      await withHerdr(["getState", "open", "forget", "tailscale", "backToCurrent"], (method) =>
        method === "getState" ? { saved: [lan, tail], names: {}, ids: { [tail]: ids.mac, [lan]: ids.mac }, choosing: true, current: tail } : method === "tailscale" ? { on: true } : method === "open" ? new Promise(() => {}) : {},
      async (called) => {
        await mount(signedOutEmpty());
        expect(rowTexts()).toEqual([["tailscale", "macbookproTailscale · Addressmacbookpro.tail1e211e.ts.net:17317In use now"]]);
        await click(moreWays()[0]!);
        expect(wayLines()).toEqual([["Open 192.168.0.5:7317 (Address)", "AddressOpen 192.168.0.5:7317"]]);
        await click(openers()[0]!);
        expect(called).toContain("HerdrShell.backToCurrent");
        expect(opensOf(called)).toEqual([]);
      });
    });

    it("ends a More ways line's open of a Tailscale address in the Tailscale-off card while the phone's Tailscale is off, as a Tailscale row does", async () => {
      await withHerdr(["getState", "open", "forget", "tailscale", "openTailscale"], (method) =>
        method === "getState" ? { saved: [tail], names: {}, ids: { [tail]: ids.mac } } : method === "tailscale" ? { on: false } : method === "open" ? new Promise(() => {}) : {},
      async (called) => {
        await mount(macList());
        await click(moreWays()[0]!);
        await click(wayButtons()[0]!);
        await settleTurns();
        expect([all("[data-tailscale-off]").filter(shown).map(textOf), opensOf(called)]).toEqual([["Turn on Tailscale to connectOpen Tailscale"], []]);
      });
    });

    it("offers Forget PCs in the signed-in menu too", async () => {
      await mount({ ...signedIn(four()), onForgetSaved: none });
      await forgetPcs();
      expect(forgets().map((node) => node.getAttribute("aria-label"))).toEqual(["Forget Desk PC", "Forget MacBook", "Forget Home server"]);
    });

    it("goes back to the PC in use when its row is tapped, as Back does, rather than opening that PC again", async () => {
      (window.location as { hash?: string }).hash = "#add";
      const went: string[] = [];
      (window.history as { back: () => void }).back = () => { went.push("back"); };
      sessionStorage.setItem(ADD_PC_FROM_KEY, `/s/${ids.home}/`);
      await mount({ ...signedIn(four()), addEntry: true });
      const inUse = () => element('[class="relay-add-saved-pc"]', one("li", all("li").filter((node) => textOf(node).includes("In use now"))));
      expect(inUse().localName).toBe("button");
      await click(inUse());
      expect(went).toEqual(["back"]);
      (window.location as { hash?: string }).hash = "";
      await withHerdr(["getState", "open", "backToCurrent"], (method) =>
        method === "getState" ? { saved: [desk], names: { [desk]: "Desk" }, choosing: true, current: desk } : {},
      async (called) => {
        await mount(signedIn(four()));
        await click(inUse());
        expect(called).toContain("HerdrShell.backToCurrent");
        expect(opensOf(called)).toEqual([]);
      });
    });

    it("says over the signed-out relay tab's sign-in what an account gives, and under its ways in that Tailscale and SSH need none", async () => {
      await mount(signedOutEmpty());
      const relay = textOf(element('[data-tab-panel="relay"]'));
      const at = (words: string) => relay.indexOf(words);
      expect(at("Reach your PCs from anywhere with your Ovis account")).toBeGreaterThanOrEqual(0);
      expect(at("Reach your PCs from anywhere with your Ovis account")).toBeLessThan(at("Continue with GitHub"));
      expect(at("Tailscale and SSH need no sign-in.")).toBeGreaterThan(at("Pair with a code"));
      await mount(signedIn(four()));
      await openAdd();
      const signedInRelay = textOf(element('[data-tab-panel="relay"]'));
      expect([signedInRelay.includes("Reach your PCs"), signedInRelay.includes("need no sign-in")]).toEqual([false, false]);
    });
  });
});

function shownOf(html: string): string {
  let out = html;
  for (let at = out.search(/<div [^>]*hidden=""/); at !== -1; at = out.search(/<div [^>]*hidden=""/)) {
    let depth = 0, end = at;
    for (const tag of out.slice(at).matchAll(/<div\b|<\/div>/g)) {
      depth += tag[0] === "</div>" ? -1 : 1;
      if (depth === 0) { end = at + tag.index + tag[0].length; break; }
    }
    out = out.slice(0, at) + out.slice(end);
  }
  return out;
}

const groupsOf = (html: string) => [...html.matchAll(/<span class="(key-id-group(?: key-id-differs)?)">([0-9a-f]{4})/g)].map(([, kind, group]) => [group, kind === "key-id-group key-id-differs"]);

describe("a key that is not the PC's", () => {
  it("splits an id into eight groups of four", () => {
    expect(keyIdGroups(EXPECTED)).toEqual(["0123", "4567", "89ab", "cdef", "0123", "4567", "89ab", "cdef"]);
  });

  it.each([
    ["forged", { kind: "forged", name: "Desk", mismatch: { expected: EXPECTED, received: RECEIVED, from: "link" } }],
    ["failed", { kind: "failed", failure: "identity-changed", name: "Desk", detail: null, mismatch: { expected: EXPECTED, received: RECEIVED, from: "saved" } }],
  ] as const)("shows the PC's id and the other key's, marking the groups that differ (%s)", (_kind, state) => {
    const html = render(props(state));
    expect(html).toContain('data-relay-state="identity-changed"');
    const [pcGroups, receivedGroups] = [groupsOf(html).slice(0, 8), groupsOf(html).slice(8)];
    expect(pcGroups.every(([, differs]) => differs === false)).toBe(true);
    expect(receivedGroups).toEqual([["0123", false], ["4567", false], ["ffff", true], ["cdef", false], ["0123", false], ["4567", false], ["89ab", false], ["eeee", true]]);
    expect(html.match(/visually-hidden">\s*differs</g)).toHaveLength(2);
  });

  it("never calls an id the PC's: each is labelled by where it came from", () => {
    const forged = render(props({ kind: "forged", name: "Desk", mismatch: { expected: EXPECTED, received: RECEIVED, from: "link" } }));
    expect(forged).not.toContain("This PC&#x27;s ID");
    expect(forged).toContain("ID this link names");
    expect(forged).toContain("ID of the key this link carries");
    const changed = render(props({ kind: "failed", failure: "identity-changed", name: "Desk", detail: null, mismatch: { expected: EXPECTED, received: RECEIVED, from: "saved" } }));
    expect(changed).toContain("ID this phone paired with");
    expect(changed).toContain("ID of the key this phone saved");
    expect(changed).not.toContain("this link carries");
  });

  it("says a key that does not parse is not a valid key, and still shows the PC's id", () => {
    const html = render(props({ kind: "forged", name: null, mismatch: { expected: EXPECTED, received: null, from: "link" } }));
    expect(html).toContain("Not a valid key");
    expect(groupsOf(html)).toHaveLength(8);
  });
});

describe("pairing with a typed code", () => {
  it("shows every group of the ID a code found before anything is paired", () => {
    const html = render(props({ kind: "code-compare", offer: { v: 1, server_id: EXPECTED, server_public_key: "k", relay: "wss://relay.example", code: "123456", name: "Desk" } }));
    for (const group of keyIdGroups(EXPECTED)) expect(html).toContain(`>${group}<`);
    expect(html).toContain("It matches");
    expect(html).toContain('data-relay-state="code-compare"');
  });

  it("keeps the code in its field only, names the current path without legacy parentheticals, and says why the last one gave no PC", () => {
    const html = render(props({ kind: "code-entry", failure: "no-pc" }));
    expect(html).toMatch(/<input[^>]*name="code"/);
    expect(html).not.toMatch(/<input[^>]*name="code"[^>]*value=/);
    expect(html).toContain("Settings → Devices and PCs → Add a connection → Ovis relay");
    expect(html).not.toContain("older Ovis");
    expect(html).toContain("No PC shows this code");
  });
});

describe("a pairing's step frame", () => {
  it("shows a typed comparison's waiting card without digits, which only the PC holds", () => {
    const html = render(props({ kind: "compare", name: "Desk", digits: "", confirmed: true, typed: true }));
    expect(html).toContain("Approve on the PC if it shows the same number");
    expect(html).not.toContain("relay-shell-digits");
    expect(html).toContain("Approve this device on Desk within 90 seconds to finish.");
  });
});

describe("Back from Add a PC opened by its address", () => {
  const history = () => { const calls: string[] = []; return { calls, back: () => { calls.push("back"); }, replaceState: (_state: unknown, _title: string, url?: string | URL | null) => { calls.push(`replace ${String(url)}`); } }; };
  it("goes back to the PC page that opened it, and otherwise stays, dropping #add", () => {
    const opened = history();
    leaveAddEntry(`/s/${"a".repeat(32)}/`, opened);
    expect(opened.calls).toEqual(["back"]);
    const linked = history();
    leaveAddEntry(null, linked);
    expect(linked.calls).toEqual(["replace /"]);
  });
});

describe("#16: the one plain screen a phone waits on after its sign-in", () => {
  const id = "a".repeat(32);
  const noTabsNoList = (html: string): void => {
    expect(shownOf(html)).not.toContain("data-tab=");
    for (const absent of ["New PC added to your account", "Needs approval", "add-pc-sheet"]) expect(html).not.toContain(absent);
  };

  it("names the PC and what to press there while the join a launch asked waits, with the number when it shows one", () => {
    const waiting = render({ ...props({ kind: "connecting", name: "Mac", pairing: true }), sheetJoin: { mode: "join", server_id: id }, launchJoin: true });
    expect(waiting).toContain('data-approval-wait="pc"');
    expect(waiting).toContain("Press [Allow] on Mac");
    expect(waiting).toContain("Or pair with a code");
    noTabsNoList(waiting);
    const first = render({ ...props({ kind: "compare", name: "Mac", digits: "123456", confirmed: true, alone: true, approveOn: "mac" }), sheetJoin: { mode: "join", server_id: id }, launchJoin: true });
    expect(first).toContain("Press [Allow] on Mac");
    expect(first).toContain("123 456");
    const typed = render({ ...props({ kind: "compare", name: "Mac", digits: "123456", confirmed: true, alone: true }), sheetJoin: { mode: "join", server_id: id }, launchJoin: true });
    expect(typed).toContain("Type this number on Mac");
    expect(typed).toContain("123 456");
  });
});

describe("#16 sweep, folded into My PCs: a signed-in front page with nothing on or nothing yet is My PCs, never a page of its own", () => {
  const id = "a".repeat(32);
  const mac = { server_id: id, name: "Mac", state: "offline" as const, last_seen_at: null, added_at: null, listed: true, paired: false, linked: false, join: { server_public_key: "k", relay: "wss://relay.example" } };
  const rows = (html: string) => [...html.matchAll(/<a class="relay-add-saved-pc" href="[^"]+">([\s\S]*?)<\/a>/g)].map(([, inner]) => inner!.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, " ").trim().replace(/\s+/g, " "));
  const signedIn = (pcs: MyPc[]) => ({ kind: "signed-in" as const, provider: "github" as const, error: null, pcs });
  const plain = (html: string): string | null => /data-approval-wait="([^"]+)"/.exec(html)?.[1] ?? null;
  const front = (state: RelayShellProps["state"], more: Partial<RelayShellProps> = {}) => render({ ...props(state), scoped: false, onSignIn: none, onWaitAgain: none, onFindPc: none, ...more });

  it("2: none of the account's PCs on lists them on My PCs as Off, with Check again (the sign-in's launch once more) over the list", () => {
    let asked = 0;
    const html = front({ kind: "empty", waitPc: true, offPc: "Mac", account: signedIn([mac]) }, { onWaitAgain: () => { asked += 1; } });
    expect([plain(html), rows(html), asked]).toEqual([null, ["Mac Relay Off"], 0]);
    expect(html).toContain('data-view="my-pcs"');
    expect(html).toContain("data-none-online");
    expect(html.indexOf("Check again")).toBeLessThan(html.indexOf("relay-add-saved-pc"));
    expect(html).not.toContain("Sign in with the same account on the PC where Ovis runs");
  });

  it("3, 4: the PC this device opened is off (its relay too): My PCs lists it Off, under No PC is online with Check again", () => {
    const html = front({ kind: "list", devices: [deviceOf(id, "Desk")], noneOnline: true, account: signedIn([]) }, { pcStatus: new Map([[id, { kind: "offline", reason: "pc" }]] as const) });
    expect([plain(html), rows(html)]).toEqual([null, ["Desk Relay Off"]]);
    expect(html).toContain('data-view="my-pcs"');
    expect(html).toContain("No PC is online");
  });

  it("10: an account with no PC yet is My PCs with nothing listed, saying to sign in on the PC, and Add PC", () => {
    const html = front({ kind: "empty", account: signedIn([]) });
    expect([plain(html), rows(html)]).toEqual([null, []]);
    expect(html).toContain('data-view="my-pcs"');
    expect(html).toContain("Sign in with the same account on the PC where Ovis runs");
    expect(html).toContain('data-action="add-pc"');
    expect(shownOf(html)).not.toContain("data-tab=");
    expect(html).not.toContain("Other ways to connect");
  });

  it("13: a front page the person chose (Cancel, Back) is the same My PCs", () => {
    expect(front({ kind: "empty", account: signedIn([]) })).toContain('data-view="my-pcs"');
  });

  it("5, 9: the join a launch asked ends in one line: declined or removed with Ask again, the PC off with Check again", () => {
    const failed = (failure: string) => render({ ...props({ kind: "failed", failure, name: "Mac", detail: null, server_id: id } as RelayShellProps["state"]), sheetJoin: { mode: "join", server_id: id }, launchJoin: true });
    for (const [failure, wait, actionName, has, absent] of [
      ["pair-declined", "declined", "ask-again", ["Not allowed. Ask again, then press [Allow] on Mac."], []],
      ["pair-unanswered", "unanswered", "ask-again", ["No answer from Mac"], ["Not allowed"]],
      ["revoked", "removed", "ask-again", ["This device was removed from Mac. Ask again to join it."], []],
      ["pair-unavailable", "refused", "ask-again", ["Mac cannot take this device yet"], ["Not allowed", "[Allow]"]],
      ["pc-offline", "off", "check-again", [], []],
    ] as const) {
      const html = failed(failure);
      expect(plain(html)).toBe(wait);
      expect(html).toContain(`data-action="${actionName}"`);
      for (const expected of has) expect(html).toContain(expected);
      for (const missing of absent) expect(html).not.toContain(missing);
    }
  });

  it("9: a signed-in device removed from a PC it had opened says so in one line, with Ask again", () => {
    const html = render({ ...props({ kind: "failed", failure: "revoked", name: "Mac", detail: null, server_id: id }), signedIn: true, onAskAgain: none });
    expect(plain(html)).toBe("removed");
    expect(html).toContain('data-action="ask-again"');
  });
});
