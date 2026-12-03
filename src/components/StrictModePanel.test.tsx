import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from "bun:test";
import { act, type ComponentProps } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { stubProperties } from "../lib/test-helpers.ts";

import { SettingsProvider } from "../lib/settings.ts";
import type { LockState } from "../lib/account/lock.ts";
import { StrictModePanel, StrictModeSection, StrictUnlockAsk } from "./StrictModePanel.tsx";
import { AccessGate } from "./AccessGate.tsx";

let page: Page;

beforeEach(() => {
  page = openPage("http://127.0.0.1:7318/");
  page.window.innerWidth = 1440;
  stubProperties(page.window, {
    setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
    clearTimeout: (...args: Parameters<typeof clearTimeout>) => clearTimeout(...args),
  });
  page.mirrorGlobals(["HTMLElement"]);
});

afterEach(async () => {
  jest.useRealTimers();
  await page.close();
  mock.restore();
});

const body = () => document.body;
const text = (node: Element): string => node.textContent ?? "";
const bodyButtons = () => [...body().querySelectorAll<HTMLButtonElement>("button")];
const confirmationDialog = () => {
  const found = body().querySelectorAll('[role="alertdialog"]');
  if (found.length !== 1) throw new Error(`Expected one confirmation, found ${found.length}`);
  return found[0]!;
};
const confirmButton = () => {
  const found = [...confirmationDialog().querySelectorAll<HTMLButtonElement>("button")].filter((node) => text(node) === "Turn on strict mode");
  if (found.length !== 1) throw new Error(`Expected one confirmation button, found ${found.length}`);
  return found[0]!;
};

const unlocked: LockState = {
  bound: true, confirm: "available", locked: null, strict: false,
  preview: { rows: [{ id: "r1", label: "Galaxy S30", origin: { from: "remote", how: "list" }, file: "account" }, { id: "r2", label: "Old iPad", origin: null, file: "devices" }], grants: ["token", "tailscale"] },
};
const locked: LockState = { bound: true, confirm: "available", locked: "l1", strict: false };

describe("the strict-mode row", () => {
  const mount = async (state: LockState, local = true, asked: string[] = []) => {
    await page.render(<SettingsProvider><StrictModePanel state={state} local={local} onTurnOn={() => asked.push("on")} onTurnOff={(id) => asked.push(`off ${id}`)} /></SettingsProvider>);
    return { shown: text(body()), buttons: bodyButtons() };
  };
  const confirmation = async (): Promise<string> => {
    await act(async () => { page.one<HTMLButtonElement>('[role="switch"]').click(); });
    return text(confirmationDialog());
  };

  it("shows one row with its switch, names devices/caveats in confirmation, and turns on only when confirmed", async () => {
    const asked: string[] = [];
    const { shown, buttons } = await mount(unlocked, true, asked);
    expect([shown, buttons.map((b) => b.getAttribute("role"))]).toEqual(["Strict mode (Linux)", ["switch"]]);
    const dialog = await confirmation();
    expect(asked).toEqual([]);
    for (const part of ["Galaxy S30", "Old iPad", "Tailscale", "signed in to this computer", "older Ovis"]) expect(dialog).toContain(part);
    await act(async () => { confirmButton().click(); });
    expect(asked).toEqual(["on"]);
  });

  it.each([true, false])("T47: unlocking names the standing lock (bound: %s)", async (bound) => {
    const asked: string[] = [];
    const { buttons } = await mount({ ...locked, bound }, true, asked);
    expect(buttons.map((b) => [b.getAttribute("role"), b.getAttribute("aria-checked")])).toEqual([["switch", "true"]]);
    await act(async () => { buttons[0]!.click(); });
    expect(asked).toEqual(["off l1"]);
  });

  it("N4: while locked, says this PC is used through its desktop app or a terminal on it", async () => {
    const { shown } = await mount(locked);
    expect(shown).toContain("desktop app");
    expect(shown).toContain("terminal");
  });

  it.each([
    ["R10: remote window gets no switch", unlocked, false, []],
    ["P11: unsupported confirm (unlocked) mentions Linux", { ...unlocked, confirm: "unsupported" as const }, true, ["Linux"]],
    ["P11: unsupported confirm (locked) offers no switch", { ...locked, confirm: "unsupported" as const }, true, []],
    ["P12: unbound PC says it needs an account", { bound: false, confirm: "available" as const, locked: null, strict: false }, true, ["account"]],
  ])("%s", async (_name, state, local, contains) => {
    const { shown, buttons } = await mount(state, local);
    expect(buttons).toEqual([]);
    for (const part of contains) expect(shown).toContain(part);
  });
});

describe("the strict-mode section in Settings", () => {
  let requests: string[];
  let answer: LockState;
  let refuse: { status: number; code: string } | null;
  let refuseRead: boolean;

  type SectionAuth = ComponentProps<typeof StrictModeSection>["auth"];
  const localAuth: SectionAuth = { required: false, authenticated: true, via: "local", role: "drive", own_window: true };
  const mountSection = (offered = true, auth: SectionAuth = localAuth) =>
    page.render(<SettingsProvider><StrictModeSection offered={offered} auth={auth} /></SettingsProvider>);
  const mountUnlock = () => page.render(<SettingsProvider><StrictUnlockAsk /></SettingsProvider>);
  const mountGate = (over: Partial<ComponentProps<typeof AccessGate>> = {}) =>
    page.render(<SettingsProvider><AccessGate reason="locked" ownWindow={false} initialCode="" consumePairCode={() => ""} pairingUnconfirmed={false} onUnlocked={() => {}} {...over} /></SettingsProvider>);

  beforeEach(() => {
    requests = [];
    answer = unlocked;
    refuse = null;
    refuseRead = false;
    spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      requests.push(`${init?.method ?? "GET"} ${new URL(String(input instanceof Request ? input.url : input), "http://127.0.0.1:7318").pathname}`);
      if (init?.method !== "POST" && refuseRead) return Response.json({ error: { code: "locked", message: "locked" } }, { status: 403 });
      if (init?.method === "POST" && refuse !== null) return Response.json({ error: { code: refuse.code, message: refuse.code === "lock_removals_pending" ? "Repair this PC's state folder first: the devices this lock signs out are not written yet." : "refused" } }, { status: refuse.status });
      return init?.method === "POST" ? Response.json({ confirm: "c1" }, { status: 202 }) : Response.json(answer);
    }, { preconnect: globalThis.fetch.preconnect }));
  });

  const toggle = () => page.one<HTMLButtonElement>('[role="switch"]');
  const turnOn = async () => {
    await act(async () => { toggle().click(); });
    await act(async () => { confirmButton().click(); });
  };

  it("G5: on a PC that does not offer it, shows nothing and asks the PC nothing", async () => {
    await mountSection(false);
    expect([page.container.childNodes.length, [...body().childNodes].map((n) => n === page.container ? "mount" : n.nodeName), requests]).toEqual([0, ["mount"], []]);

    await mountSection(true);
    await act(async () => { toggle().click(); });
    expect(text(confirmationDialog())).toContain("Turn on strict mode?");
    await mountSection(false);
    expect([page.container.childNodes.length, [...body().childNodes].map((n) => n === page.container ? "mount" : n.nodeName), requests]).toEqual([0, ["mount"], ["GET /api/account/lock"]]);
  });

  it("T46, R10, Q20: reads state, asks PC screen on switch, and shows approve-by line and command", async () => {
    await mountSection();
    expect(text(body())).not.toContain("ovis confirm");
    await turnOn();
    expect(requests).toEqual(["GET /api/account/lock", "POST /api/account/lock", "GET /api/account/lock"]);
    const shown = text(body());
    expect(shown).toContain("Strict mode is not on yet");
    expect(shown).toContain("ovis confirm");
    expect(shown).toMatch(/\d{1,2}:\d{2}/);
  });

  it("T47: asking to turn it off says it stays on until approved on this PC's screen", async () => {
    answer = locked;
    await mountSection();
    await act(async () => { toggle().click(); });
    expect(requests).toContain("POST /api/account/unlock");
    expect(text(body())).toContain("Strict mode stays on");
    expect(text(body())).toContain("ovis confirm");
  });

  it("R10: the switch shows exactly where the server says this is the PC's own window", async () => {
    for (const [via, own] of [["local", true], ["token", true], ["token", false], ["tailscale", false], ["open", false], ["device", false], ["portal", false], ["relay", false]] as const) {
      await mountSection(true, { required: false, authenticated: true, via, role: "drive", ...(own ? { own_window: true } : {}) });
      expect({ via, own, buttons: bodyButtons().length }).toEqual({ via, own, buttons: own ? 1 : 0 });
      await page.render(null);
    }
  });

  it.each([
    ["replaces approve-by line on already_locked retry", unlocked, true, { status: 409, code: "already_locked" }, ["Strict mode changed already."], true],
    ["reports local_required refusal", unlocked, false, { status: 403, code: "local_required" }, ["Turn strict mode on or off in a browser on this PC itself."], false],
    ["keeps refusal after re-reading locked state", unlocked, false, { status: 409, code: "already_locked" }, ["Strict mode changed already."], false],
    ["reports lock_removals_pending with repair message on unlock", locked, false, { status: 409, code: "lock_removals_pending" }, ["Strict mode stays on until this PC finishes signing out the devices it ended. Try again shortly.", "Repair this PC's state folder first"], false],
  ])("refusal handling: %s", async (_name, initial, preTurnOn, err, expected, checkPreConfirm) => {
    answer = initial;
    await mountSection();
    if (preTurnOn) {
      await turnOn();
      if (checkPreConfirm) expect(text(body())).toContain("ovis confirm");
    }
    refuse = err;
    if (initial === unlocked && _name.includes("re-reading")) answer = locked;
    if (initial === locked) await act(async () => { toggle().click(); });
    else await turnOn();
    const shown = text(body());
    for (const part of expected) expect(shown).toContain(part);
    expect(shown).not.toContain("ovis confirm");
  });

  it("Q20: the approve-by time is taken before the request goes out, so a slow answer never shows a later time than the PC's", async () => {
    let now = Date.parse("2026-11-21T03:00:00.000Z");
    spyOn(Date, "now").mockImplementation(() => now);
    const reply = Promise.withResolvers<Response>();
    spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      requests.push(`${init?.method ?? "GET"} ${new URL(String(input instanceof Request ? input.url : input), "http://127.0.0.1:7318").pathname}`);
      return init?.method === "POST" ? reply.promise : Response.json(answer);
    }, { preconnect: globalThis.fetch.preconnect }));
    const sent = now;
    await mountSection();
    await turnOn();
    now += 90_000;
    await act(async () => { reply.resolve(Response.json({ confirm: "c1" }, { status: 202 })); });
    const by = (at: number) => new Date(at).toLocaleTimeString("en", { hour: "2-digit", minute: "2-digit" });
    const shown = text(body());
    expect(shown).toContain(by(sent + 120_000));
    expect(shown).not.toContain(by(sent + 210_000));
  });

  it("T47: StrictUnlockAsk unlocks, expires approve-by line after 2m, hides when unreadable, and refreshes on focus", async () => {
    answer = locked;
    jest.useFakeTimers();
    await mountUnlock();
    expect(bodyButtons().map(text)).toEqual(["Ask to turn strict mode off"]);
    await act(async () => { bodyButtons()[0]!.click(); });
    expect(requests).toContain("POST /api/account/unlock");
    expect(text(body())).toContain("Strict mode stays on until you approve turning it off");
    expect(text(body())).toContain("ovis confirm");
    await act(async () => { jest.advanceTimersByTime(120_000); });
    expect(text(body())).not.toContain("ovis confirm");

    answer = unlocked;
    const reads = requests.length;
    await act(async () => { page.window.dispatchEvent(new page.window.Event("focus")); });
    expect([requests.length, page.container.childNodes.length]).toEqual([reads + 1, 0]);

    await page.render(null);
    refuseRead = true;
    await mountUnlock();
    expect(page.container.childNodes).toHaveLength(0);
  });

  it("T47, N4: AccessGate shows unlock ask on own window without pairing, and static line with no controls elsewhere", async () => {
    answer = locked;
    let claimed = 0;
    await mountGate({ ownWindow: true, initialCode: "123456", consumePairCode: () => { claimed++; return "123456"; } });
    expect([bodyButtons().map(text), body().querySelectorAll("input").length, requests.filter((r) => r.includes("/api/devices/pair")), claimed])
      .toEqual([["Ask to turn strict mode off"], 0, [], 0]);

    await page.render(null);
    requests = [];
    await mountGate({ ownWindow: false, initialCode: "123456", consumePairCode: () => "123456" });
    expect([text(body()), body().querySelectorAll("button, input, form").length, requests])
      .toEqual(["This PC is in strict mode.", 0, []]);
  });
});
