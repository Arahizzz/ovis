import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { openPage, reactProps, type Page } from "../lib/page.fixture.ts";
import { stubProperties, withGlobals } from "../lib/test-helpers.ts";

import { SettingsProvider } from "../lib/settings.ts";
import { INSTALLER_COMMAND, PLUGIN_COMMANDS, RelayShellCardContent, TypedDigits } from "./RelayShellScreens.tsx";
import { CodeEntry, RelayShell, type RelayShellProps } from "./RelayShell.tsx";
import { PROVIDER_NAMES } from "./AccountPcs.tsx";
import { relayFailureText } from "./relayFailureText.ts";
import { translate, type Vars } from "../lib/i18n.ts";
import { endPairCodeComposition, typePairCode } from "../lib/pairCodeInput.ts";

const none = () => {};
const cancelBtn = () => createElement("button", { type: "button", className: "btn" }, "Cancel");
const baseProps = (state: RelayShellProps["state"], extra: Partial<RelayShellProps> = {}): RelayShellProps => ({
  state, scoped: true, iosTab: false,
  onPair: none, onRetry: none, onCancel: none, onBack: none, onForget: none,
  onUpdate: none, onMatch: none, onCodeStart: none, onCodeSubmit: none, onCodeMatch: none,
  ...extra,
});
const render = (node: ReturnType<typeof createElement>): string => renderToStaticMarkup(createElement(SettingsProvider, { children: node }));
const textOf = (node: Element): string => node.textContent ?? "";

describe("RelayShellScreens", () => {
  let page: Page;
  let copiedText: string[];
  const buttons = (label: string) => [...page.container.querySelectorAll("button")].filter((node) => textOf(node).trim() === label);
  const mount = (node: ReturnType<typeof createElement>) => page.render(createElement(SettingsProvider, { children: node }));
  const codeEntry = (over: Partial<ComponentProps<typeof CodeEntry>> = {}) =>
    createElement(CodeEntry, { failure: null, looking: false, onSubmit: none, back: cancelBtn(), ...over });
  const typedDigits = (over: Partial<ComponentProps<typeof TypedDigits>> = {}) =>
    createElement(TypedDigits, { pc: "Desk PC", onSubmit: none, cancel: cancelBtn(), ...over });

  beforeEach(() => {
    page = openPage();
    copiedText = [];
    stubProperties(page.window.navigator, { languages: ["en"] });
    stubProperties(page.window.navigator.clipboard, { writeText: async (text: string) => { copiedText.push(text); } });
  });

  afterEach(async () => { await page.close(); });

  it("applies the system .input class, visible labels, and keeps the uncontrolled DOM input across lookup failures", async () => {
    const codeHtml = render(codeEntry({ failure: "no-pc" }));
    expect(codeHtml).toMatch(/<label[^>]*class="relay-shell-field-label"[^>]*for="[^"]+"/);
    expect(codeHtml).toMatch(/<input[^>]*class="input relay-shell-code-input"/);
    expect(codeHtml).toMatch(/<p[^>]*class="account-error"[^>]*role="alert"/);
    expect(codeHtml).toContain("Settings → PCs &amp; devices");
    expect(codeHtml).not.toContain("older Ovis");

    const digitsHtml = render(typedDigits());
    expect(digitsHtml).toMatch(/<label[^>]*class="relay-shell-field-label"/);
    expect(digitsHtml).toMatch(/<input[^>]*class="input relay-shell-code-input"/);

    const compactHtml = render(typedDigits({ compact: true }));
    expect(compactHtml).not.toContain("<h1");
    expect(compactHtml).not.toContain("relay-shell-copy");

    const submitted: string[] = [];
    const onSubmit = (code: string) => { submitted.push(code); };
    await mount(codeEntry({ onSubmit }));
    const inputBefore = page.one<HTMLInputElement>("input");
    await page.type(inputBefore, "7K3QD-M2XHA");
    await act(async () => { page.one("form").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); });
    expect([submitted, inputBefore.value]).toEqual([["7K3QD-M2XHA"], "7K3QD-M2XHA"]);

    await mount(codeEntry({ looking: true, onSubmit }));
    expect([page.one<HTMLInputElement>("input"), reactProps(inputBefore).onInput, reactProps(inputBefore).onCompositionEnd])
      .toEqual([inputBefore, typePairCode, endPairCodeComposition]);

    await mount(codeEntry({ failure: "wrong", onSubmit }));
    const inputAfter = page.one<HTMLInputElement>("input");
    expect([inputAfter, inputAfter.value]).toEqual([inputBefore, "7K3QD-M2XHA"]);
  });

  it("puts up Update the app with the store page of the app's platform, and leaves for front page by Cancel when unscoped", async () => {
    for (const [platform, storeUrl] of [["android", "https://play.google.com/store/apps/details?id=sh.ovis.app"], ["ios", "https://apps.apple.com/app/id6824664162"]] as const) {
      const html = render(createElement(RelayShell, baseProps({ kind: "app-outdated", name: "Desk PC", platform })));
      for (const part of ['data-relay-state="app-outdated"', ">Update the app</h1>", "Desk PC needs a newer version of this app.", `href="${storeUrl}"`, ">Open the store</a>", ">Back</button>"]) {
        expect(html).toContain(part);
      }
      expect(html).not.toContain("Try again");
    }
    const unknown = render(createElement(RelayShell, baseProps({ kind: "app-outdated", name: "Desk PC", platform: null })));
    expect(unknown).not.toContain("Open the store");
    expect(unknown).toContain(">Back</button>");

    const cancelled: string[] = [];
    await mount(createElement(RelayShellCardContent, {
      props: baseProps({ kind: "app-outdated", name: "Desk PC", platform: null }, { scoped: false, onCancel: () => cancelled.push("cancel"), onBack: () => cancelled.push("back") }),
    }));
    const back = buttons("Back");
    expect(back).toHaveLength(1);
    await act(async () => { back[0]!.click(); });
    expect(cancelled).toEqual(["cancel"]);
  });

  it("renders Copy buttons for both manual update command blocks and updates to Copied on click", async () => {
    await mount(createElement(RelayShellCardContent, {
      props: baseProps({ kind: "outdated", name: "Desk PC", serverVersion: "0.4.0", minVersion: "0.5.0", update: { phase: "manual" } }),
    }));
    const copyBtns = buttons("Copy");
    expect(copyBtns).toHaveLength(2);
    await act(async () => { copyBtns[0]!.click(); });
    expect([copiedText, buttons("Copied").length]).toEqual([[INSTALLER_COMMAND], 1]);
    await act(async () => { copyBtns[1]!.click(); });
    expect(copiedText).toEqual([INSTALLER_COMMAND, PLUGIN_COMMANDS]);
  });

  it("keeps the sign-in column mounted during signing-in with the busy provider marked, and the way past it held too", () => {
    const signing = baseProps({ kind: "empty", account: { kind: "signing-in", provider: "google" } }, { scoped: false, onSignIn: none });
    const html = render(createElement(RelayShell, { ...signing, accountProviders: ["github", "google", "apple"] }));
    expect(html).toContain('data-tab-panel="relay"');
    expect(html).toContain('data-provider="google" aria-busy="true" disabled=""');
    expect(html).toMatch(/data-action="add-code" disabled=""/);
    withGlobals({ Capacitor: { isNativePlatform: () => true, PluginHeaders: [{ name: "CapacitorBarcodeScanner" }], nativePromise: async () => ({}) } }, () => {
      expect(render(createElement(RelayShell, signing))).toMatch(/data-action="scan-qr" disabled=""/);
    });
  });

  describe("the confirm before a link's PC is paired with", () => {
    const offer = { v: 1 as const, server_id: "0123456789abcdef0123456789abcdef", server_public_key: "key", relay: "wss://relay.ovis.sh", name: "Desk PC" };
    const confirm = (account?: "checking" | "unlisted" | "listed", pressed?: "unlisted" | "listed" | "own"): string =>
      render(createElement(RelayShellCardContent, { props: baseProps({ kind: "confirm", offer, ...(account ? { account } : {}), ...(pressed ? { pressed } : {}) }) }));
    const pcId = '<span class="key-id" role="group" aria-label="ID of the PC this link names"><span class="key-id-group">0123</span>';

    it.each([
      ["signed out, pairs with own key", undefined, undefined,
        ["Pair with Desk PC?", "This device gets a key of its own for Desk PC.", '<button type="button" class="btn btn-primary">Pair</button>'],
        ["account", pcId]],
      ["signed in unlisted, adds PC to account and shows PC ID", "unlisted" as const, undefined,
        ['<h1 class="relay-shell-title">Add Desk PC to your account?</h1>', "Pairing adds this PC to your Ovis account, so every device of your account can open it. Pair only with a PC you are setting up yourself.", pcId, '<button type="button" class="btn btn-primary">Add and pair</button>'],
        ["Pair with Desk PC?", "a key of its own"]],
      ["signed in listed, joins with account key", "listed" as const, undefined,
        ["Pair with Desk PC?", "This device joins Desk PC with your account&#x27;s key. The PC lists it under Settings → PCs &amp; devices, where it can be removed.", '<button type="button" class="btn btn-primary">Pair</button>'],
        ["a key of its own", "Add Desk PC to your account?"]],
      ["checking sign-in, claims neither and disables confirm", "checking" as const, undefined,
        ["Pair with Desk PC?", '<button type="button" class="btn btn-primary" disabled="" aria-busy="true">Pair</button>', '<p class="relay-shell-detail" role="status">Checking your account…</p>'],
        ["a key of its own", "your account&#x27;s key", "to your account"]],
      ["checking after unlisted press, holds Add and pair wording", "checking" as const, "unlisted" as const,
        ['<h1 class="relay-shell-title">Add Desk PC to your account?</h1>', "Pairing adds this PC to your Ovis account", pcId, '<button type="button" class="btn btn-primary" disabled="" aria-busy="true">Add and pair</button>', '<p class="relay-shell-detail" role="status">Checking your account…</p>'],
        ["Pair with Desk PC?"]],
      ["checking after listed press, holds Join wording", "checking" as const, "listed" as const,
        ["Pair with Desk PC?", "This device joins Desk PC with your account&#x27;s key.", 'disabled="" aria-busy="true">Pair</button>', "Checking your account…"],
        []],
      ["checking after own press, holds own-key wording", "checking" as const, "own" as const,
        ["This device gets a key of its own for Desk PC.", 'disabled="" aria-busy="true">Pair</button>'],
        ["account"]],
    ])("%s", (_name, account, pressed, mustContain, mustNotContain) => {
      const html = confirm(account, pressed);
      for (const s of mustContain) expect(html).toContain(s);
      for (const s of mustNotContain) expect(html).not.toContain(s);
    });
  });

  it("clears the uncontrolled TypedDigits input when a fresh challenge number arrives", async () => {
    await mount(typedDigits({ challenge: 1 }));
    await page.type(page.one<HTMLInputElement>("input"), "123456");
    expect(page.one<HTMLInputElement>("input").value).toBe("123456");
    await mount(typedDigits({ challenge: 2 }));
    expect(page.one<HTMLInputElement>("input").value).toBe("");
  });

  describe("the inline sign-in of a marked pairing", () => {
    const en = (key: string, vars?: Vars): string => translate("en", key, vars);
    const failed = { kind: "failed" as const, failure: "sign-in-first" as const, name: "Desk", detail: null, server_id: "a".repeat(32) };
    const offered = { onSignIn: none, accountProviders: ["github", "google"] as const };
    const draw = async (state: RelayShellProps["state"], extra: Partial<RelayShellProps> = {}) => {
      await page.render(null);
      await mount(createElement(RelayShellCardContent, { props: baseProps(state, extra) }));
    };
    const providerButtons = () => [...page.container.querySelectorAll<HTMLButtonElement>("button[data-provider]")];

    it("offers providers, handles signing-in/refusal/no-sign-in/scan-expired, and folds Add-and-pair PC ID under Details", async () => {
      const pressed: string[] = [];
      await draw(failed, { ...offered, onSignIn: (p) => { pressed.push(p); } });
      const btns = providerButtons();
      expect([btns.map((b) => b.getAttribute("data-provider")), btns.map(textOf), btns.filter((b) => b.classList.contains("btn-primary"))])
        .toEqual([["github", "google"], [PROVIDER_NAMES.github, PROVIDER_NAMES.google], []]);
      await act(async () => { btns[1]!.click(); });
      expect([pressed, [...page.container.querySelectorAll("a")].map((l) => l.getAttribute("href"))]).toEqual([["google"], ["https://ovis.sh/privacy/"]]);

      await draw({ ...failed, account: { kind: "signing-in", provider: "google" } }, offered);
      expect(providerButtons().map((b) => [b.getAttribute("data-provider"), b.getAttribute("aria-busy"), b.disabled])).toEqual([["github", null, true], ["google", "true", true]]);
      await draw({ ...failed, account: { kind: "signed-out", error: "refused", provider: "google" } }, offered);
      expect(page.container.querySelectorAll('button[data-action="retry-signin"]')).toHaveLength(1);

      await draw(failed);
      expect([providerButtons(), [...page.container.querySelectorAll('[class="relay-shell-copy"]')].map(textOf)]).toEqual([[], [relayFailureText(en, "sign-in-first", "Desk").copy]]);
      await draw({ kind: "failed", failure: "scan-expired", name: "Desk", detail: null }, offered);
      expect([providerButtons(), textOf(page.one("h1"))]).toEqual([[], relayFailureText(en, "scan-expired", "Desk").title]);

      const offer = { v: 1 as const, server_id: "a3f9c2e17b4d5a6c8e9f0b1d2c3a4e5f", server_public_key: "key", relay: "wss://relay.example", name: "Desk", code: "123456" };
      const confirm = (account: "unlisted" | "listed") => render(createElement(RelayShellCardContent, { props: baseProps({ kind: "confirm", offer, account }) }));
      const adding = confirm("unlisted");
      expect(adding).toContain('<span class="relay-step-card-name">Desk</span><span class="relay-step-card-detail">Your Ovis account</span>');
      expect(adding).toMatch(/<details class="relay-step-details"><summary>Details<\/summary><p class="relay-shell-code-id">/);
      expect(adding).not.toMatch(/<details[^>]*open/);
      expect(adding).toContain("a3f9");
      expect(confirm("listed")).not.toContain("relay-step-details");
    });
  });
});
