import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { act, createElement, useLayoutEffect } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { stubProperties } from "../lib/test-helpers.ts";

import type { MyPc } from "../lib/account/myPcs.ts";
import { translate } from "../lib/i18n.ts";
import type { RelayShellState } from "../lib/relay/shellState.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { AddPcSheet, addPcPhase, addPcSteps, type AddPcSheetProps } from "./AddPcSheet.tsx";
import { RelayPairingPrompt } from "./RelayPairingPrompt.tsx";
import { relayFailureDetail, relayFailureText } from "./relayFailureText.ts";

const SERVER_ID = "b".repeat(32);
const OFFER = { v: 1 as const, server_id: SERVER_ID, server_public_key: "k", relay: "wss://relay.example", name: "desk2" };
const pcOf = (over: Partial<MyPc> = {}): MyPc => ({ server_id: SERVER_ID, name: "desk2", state: "needs-approval", last_seen_at: null, added_at: new Date().toISOString(), listed: true, paired: false, linked: false, join: { server_public_key: "k", relay: "wss://relay.example" }, ...over });
const expiredPc = () => pcOf({ added_at: new Date(Date.now() - 15 * 60_000).toISOString() });
const LIST: RelayShellState = { kind: "list", devices: [], account: { kind: "signed-in", provider: "github", error: null, pcs: [] } };
type FailedState = Extract<RelayShellState, { kind: "failed" }>;
type CompareState = Extract<RelayShellState, { kind: "compare" }>;
const failedState = (failure: FailedState["failure"], detail: string | null = null): FailedState => ({ kind: "failed", failure, name: "desk2", detail, server_id: SERVER_ID });
const compareState = (over: Partial<CompareState> = {}): CompareState => ({ kind: "compare", name: "desk2", digits: "123456", confirmed: false, ...over });
const readyState = (enrollment?: "pending" | "complete" | "failed"): RelayShellState => ({ kind: "ready", name: "desk2", server_id: SERVER_ID, ...(enrollment ? { enrollment } : {}) });

describe("the Add-a-PC sheet", () => {
  let page: Page;
  let opener: HTMLButtonElement;
  let restored: number;
  let calls: { joins: unknown[][]; matches: unknown[][]; cancels: number; closes: number; pairs: number; retries: number; opens: number };

  beforeEach(() => {
    calls = { joins: [], matches: [], cancels: 0, closes: 0, pairs: 0, retries: 0, opens: 0 };
    page = openPage("https://app.ovis.example/");
    page.stubGlobals({ HTMLElement: page.window.HTMLElement, Event: page.window.Event, localStorage: page.window.localStorage, sessionStorage: page.window.sessionStorage, matchMedia: page.window.matchMedia.bind(page.window) });
    Object.assign(page.window, { setTimeout, clearTimeout });
    stubProperties(page.window, { innerWidth: 1280 });
    stubProperties(page.window.HTMLElement.prototype, { getAnimations: () => [] });
    opener = document.createElement("button");
    document.body.prepend(opener);
    opener.focus();
    restored = 0;
    opener.addEventListener("focus", () => { restored++; });
  });

  afterEach(async () => { jest.useRealTimers(); await page.close(); });

  const props = (mode: AddPcSheetProps["mode"], pc: MyPc, state: RelayShellState, extra: Partial<AddPcSheetProps> = {}): AddPcSheetProps => ({
    mode, pc, state,
    onJoin: (...args) => { calls.joins.push(args); }, onPair: () => { calls.pairs += 1; },
    onMatch: (...args) => { calls.matches.push(args); }, onRetry: () => { calls.retries += 1; },
    onOpenPc: () => { calls.opens += 1; }, onCancel: () => { calls.cancels += 1; }, onClose: () => { calls.closes += 1; },
    ...extra,
  });
  const show = (mode: AddPcSheetProps["mode"], pc: MyPc, state: RelayShellState, extra: Partial<AddPcSheetProps> = {}) =>
    page.render(createElement(SettingsProvider, { children: createElement(AddPcSheet, props(mode, pc, state, extra)) }));
  const text = (node: Element) => node.textContent ?? "";
  const elements = <E extends HTMLElement = HTMLElement>(selector: string): E[] => [...document.body.querySelectorAll<E>(selector)].filter((n) => !n.isSameNode(opener));
  const one = <E extends HTMLElement = HTMLElement>(selector: string): E => { const [el, ...rest] = elements<E>(selector); if (!el || rest.length) throw new Error(`Expected one element matching ${selector}`); return el; };
  const all = () => page.window.document.body.textContent ?? "";
  const phase = () => one('[role="dialog"]').getAttribute("data-add-pc-phase");
  const title = () => text(one('[class="modal-title"]'));
  const digitsText = () => text(one('[class="relay-shell-digits"]'));
  const buttonLabels = () => elements("button").map(text);
  const footerLabels = () => [...one("footer").querySelectorAll("button")].map(text);
  const problem = () => text(one('[class="add-pc-problem"]'));
  const sub = () => text(one('[class="add-pc-sub"]'));
  const steps = () => elements("li").map((i) => i.getAttribute("data-step"));
  const digitField = () => elements<HTMLInputElement>('input[name="digits"]');
  const click = async (label: string) => {
    const found = elements<HTMLButtonElement>("button").filter((i) => text(i) === label);
    expect(found.map(text)).toEqual([label]);
    await act(async () => { found[0]!.click(); });
  };
  const escape = async () => {
    const event = new page.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => { page.window.dispatchEvent(event); });
    return event.defaultPrevented;
  };

  it("marks the steps done in order, keeps join start idle until asked, and marks all four done on ready", () => {
    for (const [mode, p, failure, expected] of [
      ["new", "start", null, ["done", "running", "todo", "todo"]], ["new", "compare", null, ["done", "running", "todo", "todo"]],
      ["new", "approving", null, ["done", "done", "running", "todo"]], ["new", "ready", null, ["done", "done", "done", "done"]],
      ["join", "start", null, ["current", "todo", "todo", "todo"]], ["join", "connecting", null, ["running", "todo", "todo", "todo"]],
      ["join", "compare", null, ["done", "running", "todo", "todo"]], ["join", "ready", null, ["done", "done", "done", "done"]],
      ["join", "failed", "pc-offline", ["failed", "todo", "todo", "todo"]], ["join", "failed", "pair-declined", ["done", "done", "failed", "todo"]],
    ] as const) expect(addPcSteps(mode, p, failure)).toEqual([...expected]);
    expect(addPcSteps("new", "failed", "new-devices-refused")).toEqual(addPcSteps("new", "failed", "pair-declined"));
    expect(addPcSteps("join", "failed", "new-devices-refused")).toEqual(addPcSteps("join", "failed", "pair-declined"));
  });

  it("handles standalone join confirm/compare, The numbers match confirmation, and per-OS Allow copy", async () => {
    await show("join", pcOf(), { kind: "confirm", offer: OFFER, account: "listed", alone: true });
    expect([phase(), steps(), buttonLabels().sort()]).toEqual(["confirm", [], ["Ask to join", "Cancel"]]);
    await click("Ask to join");
    expect(calls.pairs).toBe(1);
    await show("join", pcOf(), compareState({ confirmed: true, challenge: 1, alone: true }));
    expect([phase(), title(), digitsText(), steps(), elements('[class="add-pc-bars"]'), buttonLabels(), elements<HTMLDetailsElement>("details").map((d) => d.open)])
      .toEqual(["compare", translate("en", "Approve it on {name}", { name: "desk2" }), "123 456", [], [], ["Cancel"], [false]]);
    await click("Cancel");
    expect([calls.cancels, calls.closes, calls.matches]).toEqual([1, 1, []]);

    for (const approveOn of [undefined, "mac"] as const) {
      calls.matches = [];
      const state = compareState({ challenge: 1, alone: true, ...(approveOn ? { approveOn } : {}) });
      await show("join", pcOf(), { ...state, confirmed: false });
      expect([phase(), digitsText(), elements('p[class="relay-shell-copy"]').map(text), buttonLabels()])
        .toEqual(["compare", "123 456", [translate("en", "Check that this number matches where you approve, then approve.")], ["Cancel", "The numbers match"]]);
      await click("The numbers match");
      expect(calls.matches).toEqual([[]]);
      await show("join", pcOf(), { ...state, confirmed: true });
      expect(buttonLabels()).toEqual(["Cancel"]);
      await page.render(null);
    }

    const lines = { mac: "Press [Allow] on your Mac", windows: "Press [Allow] on your PC", linux: "Press [Allow] on your Linux PC", pc: "Press [Allow] on your PC" } as const;
    for (const [approveOn, key] of Object.entries(lines) as [keyof typeof lines, string][]) {
      await show("join", pcOf(), compareState({ confirmed: true, challenge: 1, alone: true, approveOn }));
      expect([digitsText(), elements('p[class="relay-shell-copy"]').map(text), elements("details").length]).toEqual(["123 456", [translate("en", key)], 0]);
      await page.render(null);
    }
    await show("new", pcOf(), compareState({ confirmed: true, challenge: 1, approveOn: "mac" }));
    expect([phase(), digitsText(), all().includes(translate("en", lines.mac)), all().includes(translate("en", "Approve this device on {name} within 90 seconds to finish.", { name: "desk2" }))])
      .toEqual(["approving", "123 456", true, false]);
  });

  it("walks a new PC through typed join, wrong-number retry, and Ready", async () => {
    const pc = pcOf();
    const progress = () => elements('div[role="progressbar"]').map((n) => [Number(n.getAttribute("aria-valuenow")), n.getAttribute("aria-valuetext")]);
    await show("new", pc, LIST);
    expect([one('[role="dialog"]').getAttribute("aria-modal"), progress(), steps(), all().includes("Add desk2 to your account"), all().includes("Step 2 of 4")])
      .toEqual(["true", [[2, "Step 2 of 4"]], ["done", "running", "todo", "todo"], true, false]);
    await click("Add this PC");
    expect(calls.joins).toEqual([[pc, { typed: true }]]);

    await show("new", pc, { kind: "connecting", name: "desk2" });
    const waitStatus = one('[role="status"]');
    expect([waitStatus.querySelectorAll('[class="visually-hidden"]').length, text(waitStatus).includes("desk2")]).toEqual([0, true]);

    await show("new", pc, compareState({ typed: true, challenge: 1 }));
    expect([elements("h1").length, digitField().length, String(digitField()[0]!.className).includes("input"), elements("label").length, footerLabels(), steps(), all().includes("123 456")])
      .toEqual([0, 1, true, 1, ["Cancel", "Add this PC"], ["done", "running", "todo", "todo"], false]);

    const form = one<HTMLFormElement>("form"), field = one<HTMLInputElement>('input[name="digits"]');
    await page.type(field, "123 456");
    const submitForm = () => act(async () => { Reflect.apply(form.dispatchEvent, form, [new page.window.Event("submit", { bubbles: true, cancelable: true })]); });
    await submitForm();
    expect([calls.matches, field.value, one("footer").querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled]).toEqual([[["123456"]], "123 456", true]);
    await submitForm();
    expect(calls.matches).toHaveLength(1);

    await show("new", pc, compareState({ digits: "", typed: true, wrong: true, challenge: 1 }));
    expect([all().includes("That is not the number desk2 shows"), all().includes("Tap the PC again"), steps(), elements('button[data-action="retry"]').length])
      .toEqual([true, false, ["done", "running", "todo", "todo"], 1]);
    await click("Try again");
    expect(calls.retries).toBe(1);
    await show("new", pc, compareState({ digits: "654321", typed: true, challenge: 2 }));
    expect([digitField().length, all().includes("changed")]).toEqual([1, true]);

    await show("new", pc, compareState({ confirmed: true, challenge: 1 }));
    expect([steps(), footerLabels(), all().includes("90")]).toEqual([["done", "done", "running", "todo"], ["Cancel"], true]);

    await show("new", pc, readyState());
    expect([addPcPhase(pc, readyState()), steps(), progress()]).toEqual(["ready", ["done", "done", "done", "done"], [[4, "Step 4 of 4"]]]);
    await click("Open PC");
    expect(calls.opens).toBe(1);
  });

  it.each(["pending", "complete", "failed"] as const)("keeps Open PC available, reports %s enrollment, and Escape closes Ready without cancelling", async (enrollment) => {
    await show("new", pcOf(), readyState(enrollment));
    expect([
      all().includes("desk2 is ready to open on this device."),
      all().includes("In your account"),
      all().includes("Adding it to your account. Keep this open until it is done."),
      all().includes("Account setup is incomplete."),
    ]).toEqual([true, enrollment === "complete", enrollment === "pending", enrollment === "failed"]);
    if (enrollment === "failed") { await click("Try again"); expect(calls.retries).toBe(1); }
    await click("Open PC");
    expect(calls.opens).toBe(1);
    if (enrollment === "pending") { await escape(); expect(calls).toMatchObject({ closes: 1, cancels: 0 }); }
  });

  it("walks an account join through start, compare, 90-second wait, and refusal without naming unrelated paired PCs", async () => {
    const unrelated = pcOf({ server_id: "a".repeat(32), name: "Work MacBook", state: "paired", paired: true });
    const pc = expiredPc();
    await show("join", pc, { kind: "list", devices: [], account: { kind: "signed-in", provider: "github", error: null, pcs: [unrelated, pc] } });
    expect([
      title(), sub(), steps(), all().includes("Check the number on a device connected to desk2"),
      all().includes("Add window closed"), all().includes("Work MacBook"),
      elements('button[data-action="pair-qr"]').length, one("footer").parentElement?.lastChild === one("footer"),
    ]).toEqual([
      translate("en", "Get approved on a device you already use"),
      translate("en", "Open {name} in Ovis on a device you already use and approve there, or on {name} itself: Settings → PCs & devices, then type the number this device shows.", { name: "desk2" }),
      ["current", "todo", "todo", "todo"], true, false, false, 0, true,
    ]);
    expect(elements('button[data-sheet-primary="true"]')).toHaveLength(1);
    await click("Ask to join");
    expect(calls.joins).toEqual([[pc]]);

    await show("join", pc, compareState());
    const digits = one('[class="relay-shell-digits"]');
    expect([
      title(), sub(), sub().includes("Work MacBook"), all().includes("Check that this number matches where you approve, then approve."),
      text(digits), digits.getAttribute("aria-label"), digitField().length, steps(),
    ]).toEqual([
      translate("en", "Add this device to {name}", { name: "desk2" }),
      translate("en", "Approve this device on a device of your account connected to {name}, or on {name} itself: Settings → PCs & devices, then type the number this device shows.", { name: "desk2" }),
      false, true, "123 456", "1 2 3 4 5 6", 0, ["done", "running", "todo", "todo"],
    ]);
    await click("The numbers match");
    expect(calls.matches).toEqual([[]]);

    await show("join", pc, compareState({ confirmed: true }));
    expect([steps(), all().includes("Waiting up to 90 seconds for approval…"), all().includes("On a device of your account that is connected to desk2, or on desk2 itself")]).toEqual([["done", "done", "running", "todo"], true, true]);

    await show("join", pc, failedState("pair-declined"));
    expect([steps(), problem(), buttonLabels(), all().includes("Work MacBook"), all().includes("Open the link again")]).toEqual([["done", "done", "failed", "todo"], "Nobody approved this device for desk2", ["Close", "Try again"], false, false]);
    expect(all()).toContain("Nobody approved it within 90 seconds, or it was denied. Try again, and approve it on a device of your account that is connected to desk2 (keep desk2 open in Ovis there), or on desk2 itself if it shows this request. If it keeps failing, pair this device with a QR or code from desk2.");
    await click("Try again");
    await click("Close");
    expect(calls).toMatchObject({ closes: 1, cancels: 0, retries: 1 });
  });

  it("reports failure copy across new/join flows without raw close-codes or duplicated problem/subtitle text", async () => {
    const expired = expiredPc();
    const cases: Array<[AddPcSheetProps["mode"], MyPc, FailedState["failure"], string, string?, string?]> = [
      ["new", pcOf(), "pair-unavailable", "desk2 is no longer waiting to be added", "On desk2, open Settings → PCs & devices and keep that screen open (choose Keep waiting or Add this PC to my account if it shows one), then try again here. If it still refuses, wait a few minutes: it pauses after too many tries.", "Copy a new link"],
      ["new", expired, "pair-unavailable", "desk2 is no longer waiting to be added", undefined, "account member"],
      ["new", pcOf(), "pair-declined", "desk2 did not approve this device", "It was declined on desk2, or not approved within 90 seconds. Try again and press Approve on desk2. If desk2 showed no number, ask to join instead.", "Open the link again"],
      ["join", expired, "pair-unavailable", "desk2 cannot take this device yet", "desk2 did not take this request. It may not know this device yet (it learns your account's devices within a few minutes), or it is paused after too many tries. Wait a moment, then try again. If no device of your account uses desk2 yet, pair this device with a QR or code from desk2 instead.", "Copy a new link"],
      ["join", expired, "pair-declined", "Nobody approved this device for desk2"],
    ];
    for (const [mode, target, failure, expectedProblem, mustContain, mustNotContain] of cases) {
      await show(mode, target, failedState(failure));
      expect([problem(), buttonLabels()]).toEqual([expectedProblem, ["Close", "Try again"]]);
      if (mustContain) expect(all()).toContain(mustContain);
      if (mustNotContain) expect(all()).not.toContain(mustNotContain);
    }
    await click("Try again");
    expect(calls.retries).toBe(1);
    const { onRetry: _, ...noRetry } = props("new", pcOf(), failedState("pair-unavailable"));
    await page.render(createElement(SettingsProvider, { children: createElement(AddPcSheet, noRetry) }));
    expect(buttonLabels()).toEqual(["Close"]);

    for (const [mode, failure, contains] of [
      ["new", "pc-offline", ["Machine offline"]],
      ["new", "relay-unreachable", ["Could not reach this machine", "This device could not reach the relay. Check this device's network, then try again."]],
      ["join", "pc-offline", ["Machine offline", "Could not connect to desk2 through the relay."]],
    ] as const) {
      await show(mode, expired, failedState(failure));
      for (const s of contains) expect(all()).toContain(s);
      expect(all()).not.toContain("Add window closed");
    }
    for (const flow of ["new", "join"] as const) {
      expect(relayFailureText((k) => k, "new-devices-refused", "desk2", null, flow)).toEqual(relayFailureText((k) => k, "new-devices-refused", "desk2", null));
      await show(flow, expired, failedState("new-devices-refused"));
      expect([problem(), all().includes("Devices already added still connect."), all().includes("Add window closed"), buttonLabels().includes("Try again")])
        .toEqual(["desk2 cannot add new devices right now", true, false, true]);
    }
    for (const pc of [pcOf(), expired]) {
      await show("new", pc, LIST);
      expect([sub(), elements('[class="relay-shell-copy"]').length]).toEqual(["Type the number desk2 shows on its own screen, then approve there.", 0]);
    }

    await show("new", pcOf(), failedState("pc-offline", "The relay closed the connection (0)"));
    expect([phase(), steps(), all().includes("Machine offline"), all().includes("Could not connect to desk2 through the relay."), all().includes("The relay closed the connection (0)")])
      .toEqual(["failed", ["done", "failed", "todo", "todo"], true, true, false]);

    const normalize = (v: string) => v.trim().replace(/[.。]+$/, "");
    const states: RelayShellState[] = [
      LIST, { kind: "confirm", offer: OFFER }, { kind: "connecting", name: "desk2" },
      compareState({ typed: true, challenge: 1 }), compareState({ digits: "", typed: true, wrong: true, challenge: 1 }),
      compareState({ confirmed: true, challenge: 1 }), readyState(),
      failedState("pair-unavailable"), failedState("pc-offline"), failedState("pair-declined"),
    ];
    for (const [mode, target] of [["new", pcOf()], ["new", expired], ["join", expired]] as const) {
      for (const st of states) {
        await show(mode, target, st);
        const subText = sub();
        for (const p of elements('[class="add-pc-problem"]')) expect(normalize(text(p))).not.toBe(normalize(subText));
      }
    }
  });

  it("closes on Escape/scrim, restores focus even when opener becomes interactive after unmount, and supports Ask to join secondary action", async () => {
    await show("new", pcOf(), LIST);
    expect([await escape(), calls.closes, calls.cancels]).toEqual([true, 1, 0]);
    await show("new", pcOf(), compareState({ typed: true }));
    await escape();
    expect([calls.closes, calls.cancels]).toEqual([2, 1]);
    const scrim = one('[class="modal-scrim"]');
    await act(async () => {
      Reflect.apply(scrim.dispatchEvent, scrim, [new page.window.MouseEvent("mousedown", { bubbles: true })]);
      Reflect.apply(scrim.dispatchEvent, scrim, [new page.window.MouseEvent("mouseup", { bubbles: true })]);
    });
    expect([calls.closes, calls.cancels, restored]).toEqual([3, 2, 0]);
    await page.render(null);
    expect(restored).toBe(1);

    let inert = true;
    const focus = opener.focus.bind(opener);
    opener.focus = () => { if (!inert) focus(); };
    const Behind = ({ shown }: { shown: boolean }) => { useLayoutEffect(() => { inert = shown; }, [shown]); return null; };
    const screen = (shown: boolean) => createElement(SettingsProvider, { children: [shown && createElement(AddPcSheet, { key: "sheet", ...props("new", pcOf(), LIST) }), createElement(Behind, { key: "behind", shown })] });
    await page.render(screen(true));
    await act(async () => { opener.blur(); });
    await page.render(screen(false));
    expect(document.activeElement).toBe(opener);

    let asked = 0;
    await show("new", pcOf(), LIST, { onAskToJoin: () => { asked += 1; } });
    expect([sub(), footerLabels()]).toEqual(["Type the number desk2 shows on its own screen after you start Add, then approve there. If desk2 is already in your account, ask to join instead.", ["Cancel", "Ask to join", "Add this PC"]]);
    await click("Ask to join");
    expect([asked, calls.joins]).toEqual([1, []]);

    const typing = compareState({ digits: "", typed: true, challenge: 1 });
    await show("new", pcOf(), typing, { onAskToJoin: () => { asked += 1; } });
    expect([all().includes("desk2 shows no number? Ask to join instead."), footerLabels()]).toEqual([true, ["Cancel", "Ask to join", "Add this PC"]]);
    await click("Ask to join");
    expect([asked, calls.cancels, calls.closes]).toEqual([2, 2, 3]);
    await show("new", pcOf(), typing);
    expect([all().includes("desk2 shows no number? Ask to join instead."), footerLabels()]).toEqual([false, ["Cancel", "Add this PC"]]);
  });

  it("places primary action first on phone sheets across phases, uses device terminology in relayFailureText, and renders RelayPairingPrompt", async () => {
    const pc = pcOf();
    await show("new", pc, LIST);
    expect(footerLabels()).toEqual(["Cancel", "Add this PC"]);
    await page.render(null);

    const phoneMedia = (query: string) => ({ matches: query === "(max-width: 640px)", addEventListener() {}, removeEventListener() {} });
    (window as unknown as { matchMedia: typeof phoneMedia }).matchMedia = phoneMedia;
    jest.useFakeTimers();
    for (const [mode, state, expected] of [
      ["new", LIST, ["Add this PC", "Cancel"]], ["join", LIST, ["Ask to join", "Cancel"]],
      ["new", { kind: "confirm", offer: OFFER }, ["Pair", "Cancel"]], ["new", compareState({ typed: true, challenge: 1 }), ["Add this PC", "Cancel"]],
      ["join", compareState(), ["The numbers match", "Cancel"]], ["new", compareState({ digits: "", typed: true, wrong: true, challenge: 1 }), ["Try again", "Cancel"]],
      ["new", readyState(), ["Open PC", "Cancel"]], ["new", failedState("pc-offline"), ["Try again", "Close"]],
    ] as [AddPcSheetProps["mode"], RelayShellState, string[]][]) {
      await show(mode, pc, state);
      expect(footerLabels()).toEqual(expected);
    }
    await page.render(null);
    await act(async () => { jest.runAllTimers(); });

    const id = (s: string, vars?: Record<string, string | number>) => vars ? s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? "")) : s;
    expect(relayFailureText(id, "pair-declined", "desk2")).toMatchObject({ title: "desk2 did not approve this device", copy: "It was declined on the PC, or not approved within 90 seconds. Open the link again to compare new numbers.", retry: false });
    expect(relayFailureText(id, "pair-unavailable", "desk2")).toMatchObject({ title: "desk2 is not taking new devices right now", retry: false });
    expect(relayFailureText(id, "pair-unavailable", "desk2").copy).toContain("Copy a new link on the PC");
    for (const flow of ["new", "join"] as const) {
      expect([relayFailureText(id, "pair-unavailable", "desk2", null, flow).retry, relayFailureText(id, "pair-declined", "desk2", null, flow).retry]).toEqual([true, true]);
      for (const failure of ["not-added-yet", "pc-offline", "pc-unresponsive", "relay-unreachable", "needs-update", "revoked", "identity-changed", "code-expired", "bad-offer"] as const) {
        expect(relayFailureText(id, failure, "desk2", "x", flow)).toEqual(relayFailureText(id, failure, "desk2", "x"));
      }
    }
    expect([
      relayFailureText(id, "relay-unreachable", "desk2").copy, relayFailureText(id, "revoked", "desk2").title,
      relayFailureText(id, "pair-declined", "desk2", "The relay closed the connection (0)").detail,
      relayFailureText(id, "pc-offline", "desk2", "relay closed 4404").detail,
      relayFailureDetail("The relay closed the connection (1011)"), relayFailureDetail("relay closed 4404"),
    ]).toEqual([
      "This device could not reach the relay. Check this device's network, then try again.", "This device was removed from desk2",
      null, "relay closed 4404", null, "relay closed 4404",
    ]);

    await page.render(createElement(SettingsProvider, { children: createElement(RelayPairingPrompt, { pairings: [{ id: "p1", label: "Linux · Chrome", digits: "725403", expires_at: "" }] }) }));
    const buttons = elements("button");
    expect([buttons.length, buttons[0]!.getAttribute("aria-busy")]).toEqual([2, null]);
  });
});
