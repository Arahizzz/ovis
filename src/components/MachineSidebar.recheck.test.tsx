import { afterEach, beforeEach, expect, it, jest, mock, spyOn } from "bun:test";
import { act, createElement, type ComponentProps } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { stubProperties } from "../lib/test-helpers.ts";

import type { Machine } from "../../shared/machines.ts";
import type { AppActions } from "../lib/actions.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { MachineSidebar } from "./MachineSidebar.tsx";
import { RECHECK_HOLD_MS } from "./MachineOffLine.tsx";
import { getTransport, setTransport, type Transport } from "../lib/transport.ts";

const actions = new Proxy({}, { get: () => () => {} }) as AppActions;
const activity = { seqs: () => new Map<string, number>(), status: () => undefined };
const makePc = (id: string, kind: Machine["kind"], name: string, patch: Partial<Machine> = {}): Machine =>
  ({ id, kind, name, enabled: true, state: "reconnecting", snapshot: null, error: null, action_required: null, remote_ovis: null, ...patch }) as unknown as Machine;
const local = makePc("local", "local", "Desk", { state: "connected" });
const relayPc = (patch: Partial<Machine> = {}) => makePc("hh", "relay", "HostHatch", { error: "The PC did not answer through the relay", ...patch });
const sshPc = (patch: Partial<Machine> = {}) => makePc("hh", "ssh", "HostHatch", { error: "ssh: connect to host hh.example port 22: Connection refused", ...patch });
const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const mockFetch = (fn: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) => spyOn(globalThis, "fetch").mockImplementation(fn as typeof fetch);

let page: Page;
let transportBefore: Transport;

beforeEach(() => {
  page = openPage();
  transportBefore = getTransport();
  stubProperties(page.window.navigator, { platform: "Linux", userAgent: "test" });
  stubProperties(page.window, { innerWidth: 1280, innerHeight: 800, requestAnimationFrame: (run: FrameRequestCallback) => { run(0); return 1; }, cancelAnimationFrame: () => {} });
  stubProperties(page.window.HTMLElement.prototype, { offsetWidth: 200, offsetHeight: 100 });
  page.mirrorGlobals(["HTMLElement"]);
});

afterEach(async () => {
  jest.useRealTimers();
  setTransport(transportBefore);
  mock.restore();
  await page.close();
});

const renderSidebar = (machines: Machine[], extra: Partial<ComponentProps<typeof MachineSidebar>> = {}) =>
  page.render(createElement(SettingsProvider, null, createElement(MachineSidebar, {
    machines, selectedMachineId: "local", selectedPaneId: null, activity, actions,
    onSelect: () => {}, onNew: () => {}, onSetup: () => {}, onUsageLogin: () => {}, ...extra,
  })));
const mount = async (machines: Machine[], watching = false) => {
  await renderSidebar(machines, { watching });
  const offline = page.container.querySelector<HTMLButtonElement>('.machine-offline-toggle[aria-expanded="false"]');
  if (offline) await act(async () => { offline.click(); });
};
const recheckButtons = () => [...page.container.querySelectorAll<HTMLButtonElement>("button.machine-recheck")];
const laidOut = () => {
  stubProperties(page.window.HTMLElement.prototype, { clientWidth: 200, clientHeight: 800 });
  stubProperties(page.window, { requestAnimationFrame: () => 1 });
  spyOn(page.window.HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new page.window.DOMRect(0, 0, 200, 24));
};

it("asks the server to try an off PC now on Check again, once per hold however often it is pressed or drawn again", async () => {
  jest.useFakeTimers();
  const asked: { url: string; method: string | undefined }[] = [];
  mockFetch(async (input, init) => {
    asked.push({ url: String(input), method: init?.method });
    return json({ error: { code: "machine_offline", message: "This PC is disconnected" } }, 503);
  });
  await mount([local, sshPc()]);
  expect([page.one('[class="machine-off"]').textContent?.includes("hh.example:22 refused the SSH connection"), recheckButtons()[0]?.textContent]).toEqual([true, "Check again"]);
  await act(async () => { recheckButtons()[0]!.click(); });
  await act(async () => { recheckButtons()[0]!.click(); });
  expect([asked, recheckButtons()[0]?.textContent, recheckButtons()[0]!.getAttribute("aria-disabled"), page.container.querySelectorAll('[class="machine-error"]').length])
    .toEqual([[{ url: expect.stringContaining("/api/machines/hh/session"), method: undefined }], "Checking…", "true", 0]);
  await page.render(null);
  await mount([local, sshPc()]);
  await act(async () => { recheckButtons()[0]!.click(); });
  expect(asked).toHaveLength(1);
  await act(async () => { jest.advanceTimersByTime(RECHECK_HOLD_MS - 1); });
  expect(recheckButtons()[0]!.getAttribute("aria-disabled")).toBe("true");
  await act(async () => { jest.advanceTimersByTime(1); });
  expect([recheckButtons()[0]?.textContent, recheckButtons()[0]!.getAttribute("aria-disabled")]).toEqual(["Check again", null]);
  await act(async () => { recheckButtons()[0]!.click(); });
  expect(asked).toHaveLength(2);
});

it("tells a failed ask on the off row, drops it when connected, and ignores stale earlier failures", async () => {
  mockFetch(async () => json({ error: { code: "remote_unavailable", message: "Temporary gateway error" } }, 502));
  const failures = () => [...page.container.querySelectorAll('p[role="alert"]')].map((n) => n.textContent);
  await mount([local, sshPc({ id: "gw" })]);
  await act(async () => { const [check] = recheckButtons(); check?.focus(); check?.click(); });
  expect(failures()).toEqual([expect.stringContaining("Temporary gateway error")]);
  await renderSidebar([local, sshPc({ id: "gw", state: "connected", error: null })]);
  expect([failures(), document.activeElement?.getAttribute("aria-label")]).toEqual([[], "Collapse HostHatch"]);
  await renderSidebar([local, sshPc({ id: "gw" })]);
  expect(failures()).toEqual([]);

  await page.render(null);
  jest.useFakeTimers();
  const first = Promise.withResolvers<Response>();
  let calls = 0;
  mockFetch(async () => (++calls === 1 ? first.promise : json({ error: { code: "machine_offline", message: "This PC is disconnected" } }, 503)));
  await mount([local, sshPc({ id: "late" })]);
  await act(async () => { recheckButtons()[0]!.click(); });
  await act(async () => { jest.advanceTimersByTime(RECHECK_HOLD_MS); });
  await act(async () => { recheckButtons()[0]!.click(); });
  await act(async () => { first.resolve(json({ error: { code: "remote_unavailable", message: "Temporary gateway error" } }, 502)); });
  expect([calls, failures().length]).toEqual([2, 0]);
});

it("offers no Check again for connected, off relay, or watch-only PCs, and reports lost relay carrier with Retry", async () => {
  await mount([local, relayPc({ state: "connected", error: null })]);
  expect(recheckButtons()).toHaveLength(0);
  await page.render(null);
  await mount([local, relayPc()]);
  expect([recheckButtons().length, page.container.querySelectorAll('[class="machine-off"]').length, page.one('[class^="machine-dot"]').getAttribute("title"), page.one('[class="machine-state visually-hidden"]').textContent])
    .toEqual([0, 0, "The PC is not answering", "The PC is not answering"]);
  await page.render(null);
  await mount([local, sshPc()], true);
  expect([recheckButtons().length, page.one('[class="machine-off"]').textContent?.includes("refused the SSH connection")]).toEqual([0, true]);

  await page.render(null);
  let retried = 0;
  const at = Date.now() - 120_000;
  stubProperties(page.window, { requestAnimationFrame: () => 1 });
  const openLost = async () => {
    await renderSidebar([local], { carrierLost: { at, retry: () => { retried++; } } });
    const mark = page.one('section[aria-label="PC Desk"] header button.machine-lost');
    const words = [mark.getAttribute("aria-label"), page.one('[class="machine-state visually-hidden"]').textContent];
    await act(async () => { (mark as HTMLButtonElement).click(); });
    return words;
  };
  const note = () => page.container.ownerDocument.querySelector(".machine-menu-note")?.textContent;
  expect([await openLost(), note()]).toEqual([["Could not reach this machine", "Could not reach this machine"], "Checked 2 min ago."]);
  await page.render(null);
  setTransport({ ...transportBefore, unreached: "pc" });
  expect([await openLost(), note()]).toEqual([["The PC is not answering", "The PC is not answering"], "The relay answered, but the PC did not. Checked 2 min ago."]);
  await act(async () => { [...page.container.ownerDocument.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((i) => i.textContent?.includes("Retry"))!.click(); });
  expect(retried).toBe(1);
});

it("draws view-only PCs, names connection ways, and opens PC menus via contextmenu, keyboard, screen-reader, and Ctrl+click", async () => {
  await mount([local, relayPc({ state: "connected", error: null, view_only: true })]);
  const group = page.one('section[aria-label="PC HostHatch"]');
  expect(group.textContent).toContain("View only");
  laidOut();
  await act(async () => { group.querySelector<HTMLElement>(".machine-header")!.dispatchEvent(new page.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }) as unknown as Event); });
  expect(document.querySelector<HTMLButtonElement>('[data-item="new"]')?.getAttribute("aria-disabled")).toBe("true");

  await page.render(null);
  const pcs = [
    local,
    relayPc({ id: "a", name: "Through", state: "connected", error: null, route: "relay" }),
    relayPc({ id: "b", name: "Tailnet", state: "connected", error: null, route: "direct", direct_via: "tailscale" }),
    relayPc({ id: "c", name: "Home", state: "connected", error: null, route: "direct", direct_via: "lan" }),
    sshPc({ id: "d", name: "Box" }),
  ];
  await mount(pcs);
  expect(pcs.map((m) => page.one(`section[aria-label="PC ${m.name}"]`).querySelector("[data-way]")?.textContent ?? null))
    .toEqual([null, "Relay", "Tailscale", "Same Wi-Fi", "SSH"]);
  const boxHeader = page.one('section[aria-label="PC Box"]').querySelector<HTMLElement>(".machine-header")!;
  expect([...boxHeader.querySelectorAll("button")].map((b) => [b.className, b.tabIndex])).toEqual([["machine-title", 0], ["visually-hidden machine-menu-reader", -1]]);
  await act(async () => { boxHeader.querySelector<HTMLButtonElement>("button.machine-title")!.dispatchEvent(new page.window.KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true }) as unknown as Event); });
  const items = [...document.querySelectorAll<HTMLElement>("[data-item]")].map((i) => i.dataset["item"]);
  expect([items[0], items.includes("remove")]).toEqual(["new", true]);

  await page.render(null);
  await mount([local, relayPc({ id: "e", name: "Older", state: "connected", error: null, route: "direct" })]);
  const olderHeader = page.one('section[aria-label="PC Older"]').querySelector<HTMLElement>(".machine-header")!;
  expect(olderHeader.querySelector("[data-way]")).toBeNull();
  await act(async () => { olderHeader.querySelector<HTMLButtonElement>(".machine-menu-reader")!.click(); });
  expect([document.querySelector(".machine-menu-state")?.textContent, olderHeader.querySelector(".machine-title")!.getAttribute("aria-haspopup")])
    .toEqual(["Connected \u00b7 Direct connection", null]);

  await page.render(null);
  await mount([local, sshPc({ id: "d", name: "Box", state: "connected", error: null, server_id: `0105${"a".repeat(28)}` }), sshPc({ id: "e", name: "Box", state: "connected", error: null, server_id: `29c6${"b".repeat(28)}` })]);
  const title2 = page.container.querySelectorAll('section[aria-label="PC Box"]')[1]!.querySelector<HTMLButtonElement>("button.machine-title")!;
  await act(async () => { title2.dispatchEvent(new page.window.KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true }) as unknown as Event); });
  await act(async () => { document.querySelector<HTMLElement>('[data-item="remove"]')!.click(); });
  expect(document.querySelector('[role="alertdialog"]')!.textContent).toStartWith("Remove PC Box · 29c6?");

  await page.render(null);
  await mount([local, sshPc({ id: "d", name: "Box", state: "connected", error: null })]);
  const title = page.one('section[aria-label="PC Box"]').querySelector<HTMLButtonElement>("button.machine-title")!;
  const folded = title.getAttribute("aria-expanded");
  await act(async () => { title.dispatchEvent(new page.window.MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true, button: 0, clientX: 10, clientY: 10 }) as unknown as Event); });
  expect([document.querySelector('[data-item="new"]') !== null, title.getAttribute("aria-expanded")]).toEqual([true, folded]);
});
