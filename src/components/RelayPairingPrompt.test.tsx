import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { act, createElement, StrictMode, type ReactNode } from "react";
import type { RelayPairingRequest } from "../../shared/protocol.ts";
import { translate } from "../lib/i18n.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { useFocusTrap } from "../lib/useFocusTrap.ts";
import { useListedApprovalPrompt } from "./PcDeviceApproval.tsx";
import {
  APPROVE_KEY_GUARD_MS, APPROVE_POINTER_GUARD_MS, INPUT_AGE_MAX_MS, RelayPairingPrompt,
  aroundDigits, deadlineOf, firstJoinPrompts, inputAge, pendingKeyPrompts, secondsLeft, takesFocus,
} from "./RelayPairingPrompt.tsx";

const AT = Date.parse("2026-11-10T00:00:00.000Z");
const request = (over: Partial<RelayPairingRequest> = {}): RelayPairingRequest => ({
  id: "p1", label: "Hako's iPhone", digits: "725403", expires_at: new Date(AT + 90_000).toISOString(), ...over,
});
const p2 = () => request({ id: "p2", label: "desk2" });
const p3 = () => request({ id: "p3", label: "desk3" });
const text = (node: Element): string => node.textContent ?? "";

function ListedApproval() {
  return <RelayPairingPrompt pairings={useListedApprovalPrompt(true)} />;
}

describe("the PC's prompt for a device waiting for approval", () => {
  let page: Page;
  let decided: [string, unknown][];
  let settings: HTMLElement;
  let opener: HTMLElement;
  let shift: number;
  let strict: boolean;
  let inert: boolean;
  let focusCalls: WeakMap<HTMLElement, number>;
  let scrollCalls: WeakMap<HTMLElement, number>;
  let nativeFocus: (this: HTMLElement) => void;

  function Held() {
    const ref = useFocusTrap<HTMLElement>(true);
    ref.current = settings;
    return null;
  }
  const makeNode = (tag: string, parent: Element = document.body): HTMLElement => {
    const node = document.createElement(tag);
    node.tabIndex = -1;
    parent.append(node);
    return node;
  };
  const inSettings = (tag = "button") => makeNode(tag, settings);
  const setActive = (node: HTMLElement) => {
    if (node === document.body && document.activeElement instanceof HTMLElement) document.activeElement.blur();
    else nativeFocus.call(node);
  };
  const draw = (node: ReactNode) => {
    const tree = <><Held />{node}</>;
    return page.render(strict ? <StrictMode>{tree}</StrictMode> : tree);
  };

  beforeEach(async () => {
    page = openPage("http://127.0.0.1:7421/");
    page.mirrorGlobals(["HTMLElement", "Element", "Node", "Event", "CustomEvent"]);
    decided = [];
    inert = false;
    shift = 0;
    strict = false;
    focusCalls = new WeakMap();
    scrollCalls = new WeakMap();
    nativeFocus = window.HTMLElement.prototype.focus;
    Object.defineProperties(window.HTMLElement.prototype, {
      focus: { configurable: true, value(this: HTMLElement) {
        focusCalls.set(this, (focusCalls.get(this) ?? 0) + 1);
        if (!inert || !this.matches(".relay-pairing-prompt")) nativeFocus.call(this);
      } },
      scrollIntoView: { configurable: true, value(this: HTMLElement) {
        scrollCalls.set(this, (scrollCalls.get(this) ?? 0) + 1);
        if (this.parentElement?.matches(".relay-pairing-layer")) this.parentElement.scrollTop += shift;
      } },
    });
    // React restores the pre-commit focus; a body without tabindex cannot take it in a browser.
    Object.defineProperty(document.body, "focus", { configurable: true, value: () => {} });
    settings = makeNode("div");
    settings.setAttribute("aria-modal", "true");
    opener = inSettings();
    setActive(opener);
    page.stubGlobals({ fetch: async (input: unknown, init?: RequestInit) => {
      decided.push([new URL(String(input), "http://127.0.0.1:7421").pathname, init?.body === undefined ? null : JSON.parse(String(init.body))]);
      expect(init?.method).toBe("POST");
      return new Response(null, { status: 204 });
    } });
    await draw(null);
    jest.useFakeTimers();
    jest.setSystemTime(AT);
  });

  afterEach(async () => {
    jest.useRealTimers();
    await page.close();
  });

  const element = (pairings: RelayPairingRequest[]) => createElement(SettingsProvider, null, createElement(RelayPairingPrompt, { pairings }));
  const show = async (pairings: RelayPairingRequest[]) => { await draw(element(pairings)); return page.container; };
  const prompts = (root: HTMLElement = page.container) => [...root.querySelectorAll<HTMLElement>('div[data-testid="relay-pairing-prompt"]')];
  const one = (root: Element, selector: string): HTMLElement => {
    const found = root.querySelectorAll<HTMLElement>(selector);
    if (found.length !== 1 || !found[0]) throw new Error(`Expected one element matching ${selector}`);
    return found[0];
  };
  const sentence = (prompt: HTMLElement) => text(one(prompt, `span[id="${prompt.getAttribute("aria-labelledby")}"]`));
  const left = (prompt: HTMLElement) => text(one(prompt, '[data-testid="relay-pairing-left"]')).trim();
  const focusEvent = (node: HTMLElement, type: "focusin" | "focusout", relatedTarget: HTMLElement | null) =>
    act(async () => { node.dispatchEvent(new window.FocusEvent(type, { bubbles: true, relatedTarget })); });
  const advance = (ms: number) => act(async () => { jest.advanceTimersByTime(ms); });
  const click = (button: HTMLButtonElement, { detail, timeStamp }: { detail: number; timeStamp?: number }) => act(async () => {
    const event = new window.MouseEvent("click", { bubbles: true, cancelable: true, detail });
    Object.defineProperty(event, "timeStamp", { value: timeStamp ?? performance.now() });
    button.dispatchEvent(event);
  });

  const SENTENCE = "{name} wants to add this PC to your account. Type {digits} on {name}, or check that {name} shows the same number, then press Approve here.";
  /** a click a pointer made; one a key made has detail 0, the second of a double-click 2 */
  const POINTER = { detail: 1 };
  const KEY = { detail: 0 };
  const SECOND_CLICK = { detail: 2 };
  const approveOf = (prompt: HTMLElement) => prompt.querySelectorAll("button")[0]!;
  const declineOf = (prompt: HTMLElement) => prompt.querySelectorAll("button")[1]!;
  const approved = () => decided.map(([, body]) => (body as { id: string }).id);

  it("a listed card survives a failed poll and updates when the PC answers again", async () => {
    let status = 503;
    let label = "First phone";
    page.stubGlobals({ fetch: async () => Response.json({
      required: true, requests: [{ request: label, key: "key", label, at: new Date(AT).toISOString() }],
    }, { status }) });
    await draw(<SettingsProvider><ListedApproval /></SettingsProvider>);
    expect(prompts()).toHaveLength(0);
    for (const [nextStatus, nextLabel, expected] of [[200, "First phone", "First phone"], [503, "First phone", "First phone"], [200, "Second phone", "Second phone"]] as const) {
      status = nextStatus;
      label = nextLabel;
      await advance(5000);
      expect(text(one(page.container, '[data-own-window="listed"]'))).toContain(expected);
    }
  });

  it("a listed card reports a refused Allow and sends Decline without the legacy Allow field", async () => {
    const row = { request: "a".repeat(32), key: "key", label: "Phone", at: new Date(AT).toISOString() };
    let waiting = true;
    page.stubGlobals({ fetch: async (input: unknown, init?: RequestInit) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        decided.push([path, body]);
        if (body.request === row.request) return new Response(null, { status: 409 });
        if (body.decline === row.request) waiting = false;
      }
      return Response.json({ required: false, requests: waiting ? [row] : [] });
    } });
    await draw(<SettingsProvider><ListedApproval /></SettingsProvider>);
    const prompt = one(page.container, '[data-own-window="listed"]');
    jest.setSystemTime(AT + APPROVE_POINTER_GUARD_MS + 1);
    await click(approveOf(prompt), POINTER);
    expect(one(prompt, '[role="alert"]').textContent).toContain("409");
    const decline = [...prompt.querySelectorAll("button")].find((button) => text(button) === "Decline");
    if (!decline) throw new Error("Missing Decline");
    await click(decline, POINTER);
    expect(decided).toEqual([["/api/account/approval", { key: row.key, request: row.request }], ["/api/account/approval", { key: row.key, decline: row.request }]]);
    expect(prompts()).toHaveLength(0);
  });

  it("tells the owner to type the number on the other device when this PC waits to be added", async () => {
    const [prompt] = prompts(await show([request({ local_only: true })]));
    expect(sentence(prompt!)).toBe("Hako's iPhone wants to add this PC to your account. Type 725 403 on Hako's iPhone, or check that Hako's iPhone shows the same number, then press Approve here.");
    expect(text(one(prompt!, "strong"))).toBe("725 403");
    expect(prompt!.getAttribute("data-local-only")).toBe("true");
  });

  it("keeps the whole sentence whatever the asking device calls itself", async () => {
    for (const label of ["Hako's iPhone\u0000", "\u0000", "{digits}", "a {digits} b {name} c", "$& $1 $`"]) {
      const [prompt] = prompts(await show([request({ local_only: true, label })]));
      const drawn = sentence(prompt!);
      const [before, after] = SENTENCE.split("{digits}").map((part) => part.replaceAll("{name}", () => label));
      expect(drawn).toBe(`${before}725 403${after}`);
      expect(drawn.startsWith(`${label} wants to add this PC to your account. Type 725 403 on ${label}, or check`)).toBe(true);
      expect(drawn.endsWith(`or check that ${label} shows the same number, then press Approve here.`)).toBe(true);
      expect([...prompt!.querySelectorAll("strong")].map(text)).toEqual(["725 403"]);
      await draw(null);
      setActive(opener);
    }
    expect(aroundDigits("a {name} {digits} b {name}", "{digits}")).toEqual(["a {digits} ", " b {digits}"]);
    expect(aroundDigits("no place for them {name}", "x")).toEqual(["no place for them x ", ""]);
    const [compared] = prompts(await show([request({ label: "x\u0000{digits}{name}" })]));
    expect(sentence(compared!)).toBe("x\u0000{digits}{name} wants to pair through the relay. Approve it only if its screen shows 725 403");
  });

  it("asks to compare the digits when the other device shows them", async () => {
    const [prompt] = prompts(await show([request()]));
    expect(sentence(prompt!)).toBe("Hako's iPhone wants to pair through the relay. Approve it only if its screen shows 725 403");
    expect(prompt!.getAttribute("data-local-only")).toBeNull();
    expect([...prompt!.querySelectorAll('[data-testid="relay-pairing-check"]')]).toHaveLength(0);
    await draw(element([request({ local_only: false })]));
    expect(sentence(prompts()[0]!)).toContain("Approve it only if its screen shows");
  });

  it("counts the seconds left down from expires_at and stops at 0", async () => {
    await show([request()]);
    expect(left(prompts()[0]!)).toBe("90 s left");
    for (const [ms, expected] of [[1000, "89 s left"], [88_000, "1 s left"], [1000, "0 s left"], [30_000, "0 s left"]] as const) {
      await advance(ms);
      expect(left(prompts()[0]!)).toBe(expected);
    }
  });

  it("counts from what the PC said is left, not from a clock that differs from the PC's", async () => {
    const fast = request({ expires_at: new Date(AT - 30_000).toISOString(), left_ms: 90_000 });
    await show([fast]);
    expect(left(prompts()[0]!)).toBe("90 s left");
    await advance(60_000);
    expect(left(prompts()[0]!)).toBe("30 s left");
    await draw(element([{ ...fast, left_ms: 30_000 }, request({ id: "p2", label: "desk2", expires_at: new Date(AT - 30_000 + 60_000).toISOString(), left_ms: 90_000 })]));
    expect(prompts().map(left)).toEqual(["30 s left", "90 s left"]);
    await advance(31_000);
    expect(prompts().map(left)).toEqual(["0 s left", "59 s left"]);
    const slow = request({ id: "p3", expires_at: new Date(Date.now() + 210_000).toISOString(), left_ms: 90_000 });
    await draw(element([slow]));
    expect(prompts().map(left)).toEqual(["90 s left"]);
    expect(deadlineOf(slow, Date.now() + 5000)).toBe(Date.now() + 90_000);
    expect(deadlineOf(request({ left_ms: Number.NaN }), AT)).toBe(AT + 90_000);
    expect(deadlineOf(request({ left_ms: -1 }), AT)).toBe(AT + 90_000);
  });

  it("shows no time for a request without one it can read", async () => {
    const root = await show([request({ expires_at: "" })]);
    expect([...root.querySelectorAll('[data-testid="relay-pairing-left"]')]).toEqual([]);
    expect([deadlineOf(request({ expires_at: "" }), AT), secondsLeft(AT + 1, AT), secondsLeft(AT - 5000, AT)]).toEqual([null, 1, 0]);
  });

  it("is a named group, not a dialog, in a layer labelled for devices", async () => {
    const root = await show([request()]);
    const [prompt] = prompts(root);
    expect([prompt!.getAttribute("role"), prompt!.getAttribute("aria-modal"), prompt!.tabIndex]).toEqual(["group", null, -1]);
    expect([...root.querySelectorAll('[role="alertdialog"], [role="dialog"]')]).toEqual([]);
    expect(String(prompt!.className).split(" ")).toContain("relay-pairing-prompt");
    expect(sentence(prompt!)).toContain("Hako's iPhone");
    expect(one(prompt!, '[data-testid="relay-pairing-left"]').getAttribute("aria-live")).toBe("off");
    const layer = one(root, ".relay-pairing-layer");
    expect([layer.getAttribute("aria-label"), layer.getAttribute("aria-live")]).toEqual(["Devices waiting for approval", "assertive"]);
  });

  it("takes the focus from a dialog on the prompt itself, never on Approve, and gives it back when the prompt goes", async () => {
    await show([request()]);
    const node = prompts()[0]!;
    expect([document.activeElement, node.getAttribute("data-testid"), focusCalls.get(node) ?? 0]).toEqual([node, "relay-pairing-prompt", 1]);
    await advance(3000);
    await draw(element([request(), p2()]));
    expect([focusCalls.get(node) ?? 0, document.activeElement]).toEqual([1, node]);
    setActive(document.body);
    await draw(element([p2()]));
    const second = prompts()[0]!;
    expect(second).not.toBe(node);
    expect(document.activeElement).toBe(second);
    setActive(document.body);
    await draw(null);
    expect([document.activeElement, focusCalls.get(opener) ?? 0]).toEqual([opener, 1]);
  });

  it("keeps the focus it took when development runs its effects twice", async () => {
    strict = true;
    await draw(null);
    await show([request()]);
    expect(document.activeElement).toBe(prompts()[0]!);
    setActive(document.body);
    await draw(null);
    expect(document.activeElement).toBe(opener);
  });

  it("leaves the focus in a field the person is typing in, a terminal's included", async () => {
    for (const field of [makeNode("textarea"), Object.assign(makeNode("div"), { contentEditable: "true" }), inSettings("input"), inSettings("iframe"), inSettings("embed"), inSettings("object")]) {
      setActive(field);
      await show([request()]);
      expect([focusCalls.get(prompts()[0]!) ?? 0, document.activeElement]).toEqual([0, field]);
      await draw(element([request(), p2()]));
      await draw(element([p2()]));
      expect(document.activeElement).toBe(field);
      await draw(null);
      expect([document.activeElement, focusCalls.get(field) ?? 0]).toEqual([field, 0]);
    }
  });

  it("takes the focus only where the prompt could not be reached otherwise", () => {
    expect([takesFocus(null), takesFocus(document.body), takesFocus(inSettings())]).toEqual([true, true, true]);
    for (const blocked of [
      makeNode("button", Object.assign(makeNode("div"), { ariaModal: "true" })),
      makeNode("button", Object.assign(document.createElement("dialog"), { open: true })),
      ...["iframe", "embed", "object"].map((frame) => inSettings(frame)),
      makeNode("button"), makeNode("textarea"), inSettings("select"),
    ]) expect(takesFocus(blocked)).toBe(false);
  });

  it("takes nothing, and gives nothing back, when the prompt refuses the focus", async () => {
    inert = true;
    await show([request()]);
    expect([focusCalls.get(prompts()[0]!) ?? 0, document.activeElement]).toEqual([1, opener]);
    setActive(makeNode("button"));
    await draw(element([p2()]));
    setActive(document.body);
    await draw(null);
    expect([document.activeElement, focusCalls.get(opener) ?? 0]).toEqual([document.body, 0]);
  });

  it("leaves the focus where the person moved it meanwhile", async () => {
    await show([request(), p2()]);
    const elsewhere = makeNode("button");
    await focusEvent(prompts()[0]!, "focusout", elsewhere);
    setActive(elsewhere);
    await draw(element([p2()]));
    expect(document.activeElement).toBe(elsewhere);
    await draw(null);
    expect([document.activeElement, focusCalls.get(opener) ?? 0]).toEqual([elsewhere, 0]);
  });

  it("gives the focus back to the stop Tab brought it from", async () => {
    const field = inSettings("input");
    const last = inSettings();
    setActive(field);
    await show([request()]);
    const node = prompts()[0]!;
    expect(document.activeElement).toBe(field);
    await act(async () => { setActive(last); setActive(node); });
    await focusEvent(node, "focusin", node);
    await focusEvent(node, "focusout", null);
    setActive(document.body);
    await draw(null);
    expect([document.activeElement, focusCalls.get(last) ?? 0, focusCalls.get(field) ?? 0]).toEqual([last, 1, 0]);
    const terminal = makeNode("textarea");
    setActive(terminal);
    await show([request()]);
    await focusEvent(prompts()[0]!, "focusin", terminal);
    setActive(document.body);
    await draw(null);
    expect([document.activeElement, focusCalls.get(terminal) ?? 0]).toEqual([document.body, 0]);
  });

  it("does not approve by a key in the first second, which was typed before the prompt was there", async () => {
    await show([request()]);
    const approve = () => approveOf(prompts()[0]!);
    await click(approve(), KEY);
    await advance(APPROVE_KEY_GUARD_MS - 1);
    await click(approve(), KEY);
    expect(decided).toEqual([]);
    await advance(1);
    await draw(element([request(), p2()]));
    await click(approveOf(prompts()[1]!), KEY);
    expect(decided).toEqual([]);
    await click(approve(), KEY);
    expect(decided).toEqual([["/api/relay/pairing", { id: "p1", decision: "approve" }]]);
    await advance(APPROVE_POINTER_GUARD_MS);
    await click(approveOf(prompts()[1]!), POINTER);
    expect(decided[1]).toEqual(["/api/relay/pairing", { id: "p2", decision: "approve" }]);
  });

  it("does not approve by a key in the first second after the focus was handed to the prompt", async () => {
    await show([request(), p2()]);
    setActive(prompts()[1]!);
    await advance(5000);
    await click(approveOf(prompts()[1]!), KEY);
    expect(approved()).toEqual(["p2"]);
    setActive(document.body);
    await draw(element([request()]));
    expect(document.activeElement).toBe(prompts()[0]!);
    await advance(50);
    await click(approveOf(prompts()[0]!), KEY);
    await advance(APPROVE_KEY_GUARD_MS - 51);
    await click(approveOf(prompts()[0]!), KEY);
    expect(approved()).toEqual(["p2"]);
    await advance(1);
    await click(approveOf(prompts()[0]!), KEY);
    expect(approved()).toEqual(["p2", "p1"]);
  });

  it("does not approve by a key in the first second after the focus came into the prompt from outside it", async () => {
    const field = inSettings("input");
    setActive(field);
    await show([request(), p2()]);
    await advance(5000);
    const first = prompts()[0]!;
    setActive(first);
    await focusEvent(first, "focusin", field);
    await click(approveOf(prompts()[0]!), KEY);
    await advance(APPROVE_KEY_GUARD_MS - 1);
    await focusEvent(prompts()[0]!, "focusin", prompts()[0]!);
    await click(approveOf(prompts()[0]!), KEY);
    expect(approved()).toEqual([]);
    await focusEvent(prompts()[1]!, "focusin", prompts()[0]!);
    await click(approveOf(prompts()[1]!), KEY);
    expect(approved()).toEqual([]);
    await click(approveOf(prompts()[1]!), POINTER);
    expect(approved()).toEqual(["p2"]);
    await advance(1);
    await click(approveOf(prompts()[0]!), KEY);
    expect(approved()).toEqual(["p2", "p1"]);
  });

  it("counts the guards to when the key or the click was made, not to when the page got to it", async () => {
    const ago = (ms: number): number => performance.now() - ms;
    const stamped = (target: HTMLElement, event: Event, ms: number) => act(async () => {
      Object.defineProperty(event, "timeStamp", { value: ago(ms) });
      target.dispatchEvent(event);
    });
    await show([request(), p2(), p3()]);
    const [first, second, third] = prompts().map(approveOf);
    await advance(APPROVE_KEY_GUARD_MS);
    await click(first!, { ...KEY, timeStamp: ago(600) });
    await click(first!, { ...POINTER, timeStamp: ago(600) });
    expect(approved()).toEqual([]);
    await stamped(second!, new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }), 600);
    await click(second!, { ...KEY, timeStamp: ago(0) });
    await stamped(second!, new window.PointerEvent("pointerdown", { bubbles: true }), 600);
    await click(second!, { ...POINTER, timeStamp: ago(0) });
    expect(approved()).toEqual([]);
    await click(second!, { ...KEY, timeStamp: ago(0) });
    expect(approved()).toEqual(["p2"]);
    await click(third!, { ...POINTER, timeStamp: ago(400) });
    await click(first!, { ...KEY, timeStamp: ago(0) });
    expect(approved()).toEqual(["p2", "p3", "p1"]);
  });

  it("takes an input to be at most five seconds old, and one that does not say as made now", () => {
    expect([inputAge(1000, 1600), inputAge(1000, 60_000), inputAge(2000, 1600)]).toEqual([600, INPUT_AGE_MAX_MS, 0]);
    for (const none of [undefined, 0, -1, Number.NaN, "12"]) expect(inputAge(none, 1600)).toBe(0);
  });

  it("does not approve the prompt that moved up into the place of the one just approved", async () => {
    await show([request(), p2(), p3()]);
    await advance(5000);
    await click(approveOf(prompts()[0]!), POINTER);
    expect(approved()).toEqual(["p1"]);
    setActive(document.body);
    await draw(element([p2(), p3()]));
    for (const prompt of prompts()) for (const gesture of [SECOND_CLICK, KEY, POINTER]) await click(approveOf(prompt), gesture);
    await advance(APPROVE_POINTER_GUARD_MS - 1);
    for (const prompt of prompts()) await click(approveOf(prompt), POINTER);
    expect(approved()).toEqual(["p1"]);
    await advance(1);
    await click(approveOf(prompts()[1]!), POINTER);
    expect(approved()).toEqual(["p1", "p3"]);
  });

  it("never approves by the second click of a double-click, and by no click in a prompt's first half second", async () => {
    await show([request()]);
    const approve = approveOf(prompts()[0]!);
    await click(approve, POINTER);
    await advance(APPROVE_POINTER_GUARD_MS - 1);
    await click(approve, POINTER);
    expect(decided).toEqual([]);
    await advance(60_000);
    for (const detail of [2, 3]) await click(approve, { detail });
    expect(decided).toEqual([]);
    await click(approve, POINTER);
    expect(approved()).toEqual(["p1"]);
  });

  it("starts a prompt's guards again where it moved to, and leaves the ones that stayed", async () => {
    const field = makeNode("textarea");
    setActive(field);
    const [first, second, third] = [request(), p2(), p3()];
    await show([first, second, third]);
    await advance(5000);
    await draw(element([first, second]));
    await click(approveOf(prompts()[1]!), POINTER);
    expect(approved()).toEqual(["p2"]);
    await draw(element([first, third]));
    await advance(5000);
    await draw(element([third]));
    await click(approveOf(prompts()[0]!), POINTER);
    await click(approveOf(prompts()[0]!), KEY);
    expect([approved(), document.activeElement]).toEqual([["p2"], field]);
    await advance(APPROVE_KEY_GUARD_MS);
    await click(approveOf(prompts()[0]!), KEY);
    expect(approved()).toEqual(["p2", "p3"]);
  });

  it("brings the prompt it gives the focus to into view, and starts every guard again when that moved the stack", async () => {
    const [first, second, third] = [request(), p2(), p3()];
    await show([first, second, third]);
    expect(document.activeElement).toBe(prompts()[0]!);
    expect(prompts().map((prompt) => scrollCalls.get(prompt) ?? 0)).toEqual([1, 0, 0]);
    setActive(prompts()[2]!);
    await advance(5000);
    await click(approveOf(prompts()[2]!), KEY);
    expect(approved()).toEqual(["p3"]);
    shift = -40;
    scrollCalls = new WeakMap();
    setActive(document.body);
    await draw(element([first, second]));
    expect(document.activeElement).toBe(prompts()[0]!);
    expect(prompts().map((prompt) => scrollCalls.get(prompt) ?? 0)).toEqual([1, 0]);
    await click(approveOf(prompts()[1]!), POINTER);
    expect(approved()).toEqual(["p3"]);
    await advance(APPROVE_POINTER_GUARD_MS);
    await click(approveOf(prompts()[1]!), POINTER);
    expect(approved()).toEqual(["p3", "p2"]);
  });

  it("does not scroll to a prompt that refused the focus", async () => {
    inert = true;
    await show([request()]);
    expect(scrollCalls.get(prompts()[0]!) ?? 0).toBe(0);
  });

  it("asks this PC's own window to allow the first phone of a PC with no member, beside its digits, and decides it there", async () => {
    const asked = new Date(AT).toISOString();
    const [prompt, ...more] = prompts(await show(firstJoinPrompts([
      { id: "j1", label: "Android · Chrome", asked_at: asked, left_ms: 60_000, digits: "725403" },
      // a join a member could approve is typed in Settings, never tapped here
      { id: "j2", label: "Tablet", asked_at: asked, left_ms: 60_000 },
    ])));
    expect(more).toEqual([]);
    expect(sentence(prompt!)).toContain("Android · Chrome");
    expect([...prompt!.querySelectorAll("strong")].map(text)).toEqual(["725 403"]);
    expect(left(prompt!)).toBe("60 s left");
    expect([...prompt!.querySelectorAll('[data-testid="relay-pairing-check"]')].map(text)).toEqual([` · ${translate("en", "Allow only if your phone shows this number")}`]);
    expect([...prompt!.querySelectorAll("button")].map(text)).toEqual(["Allow", "Decline"]);
    await click(declineOf(prompt!), KEY);
    await advance(APPROVE_POINTER_GUARD_MS);
    await click(approveOf(prompt!), POINTER);
    expect(decided).toEqual([["/api/relay/join", { id: "j1", decision: "decline" }], ["/api/relay/join", { id: "j1", decision: "approve" }]]);
  });

  it("shows this PC's own window a key a QR or code pairing waits with, beside its fingerprint, with a button that has the PC open its confirm page and Decline", async () => {
    const key = { id: "a".repeat(32), label: "Pixel 9", fingerprint: "K7QF-29XM", via: "relay" as const, redeemed_at: new Date(AT).toISOString(), slots: { used: 1, of: 3 } };
    const [prompt] = prompts(await show(pendingKeyPrompts([key])));
    expect(sentence(prompt!)).toContain("Pixel 9");
    expect([...prompt!.querySelectorAll("strong")].map(text)).toEqual(["K7QF-29XM"]);
    expect([...prompt!.querySelectorAll('[data-testid="relay-pairing-left"], [data-testid="relay-pairing-check"]')]).toHaveLength(0);
    expect([...prompt!.querySelectorAll("button")].map(text)).toEqual(["Confirm on this PC", "Decline"]);
    await act(async () => { approveOf(prompt!).click(); });
    await act(async () => { declineOf(prompt!).click(); });
    expect(decided).toEqual([["/api/account/confirm-page", null], ["/api/devices/pending/decline", { id: "a".repeat(32) }]]);
  });

  it("still approves and declines through decideRelayPairing", async () => {
    const [first, second] = prompts(await show([request(), request({ id: "p2", label: "desk2", local_only: true })]));
    await click(declineOf(second!), KEY);
    await advance(APPROVE_POINTER_GUARD_MS);
    await click(approveOf(first!), POINTER);
    expect(decided).toEqual([["/api/relay/pairing", { id: "p2", decision: "decline" }], ["/api/relay/pairing", { id: "p1", decision: "approve" }]]);
  });
});
