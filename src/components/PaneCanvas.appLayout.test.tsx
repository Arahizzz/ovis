import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { act, createElement } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { stubProperties } from "../lib/test-helpers.ts";

import type { HerdrPane, SessionSnapshot } from "../../shared/protocol.ts";
import { AppLayoutContext, appLayoutOf, type LayoutOffer } from "../lib/machineContext.tsx";
import { SettingsProvider } from "../lib/settings.ts";
import { setSidebarPins } from "../lib/sidebarPins.ts";
import { usageCounters } from "../lib/usageCounters.ts";
import type { RowMenuItem } from "./RowMenu.tsx";
import { PaneCanvas } from "./PaneCanvas.tsx";

const TUI = appLayoutOf({ version: "0.9.5", protocol: 22 });
const APP_CORE = appLayoutOf({ version: "0.1.17", protocol: 22, runtime: "herdr-core" });
const OVIS_CORE = appLayoutOf({ version: "0.1.17", protocol: 22, runtime: "herdr-core", layout: { rename: true, split: true, move: true, arrange: true, worktrees: true } });

const pane = (id: string, label?: string): HerdrPane =>
  ({ pane_id: id, workspace_id: "w1", tab_id: "t1", terminal_id: `${id}:term`, revision: 1, focused: id === "p1", agent_status: "idle", label }) as HerdrPane;
const snapshot: SessionSnapshot = {
  protocol: 22, version: "test", agents: [],
  workspaces: [{ workspace_id: "w1", label: "w1", active_tab_id: "t1", number: 1, tab_count: 1, pane_count: 2, focused: true, agent_status: "idle", worktree: null }],
  tabs: [{ tab_id: "t1", workspace_id: "w1", label: "", number: 1, pane_count: 2, focused: true, agent_status: "idle" }],
  panes: [pane("p1", "named"), pane("p2")],
  layouts: [{
    tab_id: "t1", workspace_id: "w1", focused_pane_id: "p1", zoomed: false, area: { x: 0, y: 0, width: 100, height: 40 },
    panes: [{ pane_id: "p1", focused: true, rect: { x: 0, y: 0, width: 50, height: 40 } }, { pane_id: "p2", focused: false, rect: { x: 50, y: 0, width: 50, height: 40 } }],
    splits: [{ id: "split_0_root", direction: "right", ratio: 0.5, rect: { x: 0, y: 0, width: 100, height: 40 } }],
  }],
};
const tabbed: SessionSnapshot = {
  ...snapshot,
  workspaces: [{ ...snapshot.workspaces[0]!, tab_count: 2, pane_count: 4 }, { ...snapshot.workspaces[0]!, workspace_id: "w2", label: "api", active_tab_id: "t2", number: 2, focused: false, tab_count: 1, pane_count: 1 }],
  tabs: [snapshot.tabs[0]!, { ...snapshot.tabs[0]!, tab_id: "t3", label: "logs", number: 2, focused: false }, { ...snapshot.tabs[0]!, tab_id: "t2", workspace_id: "w2", focused: false, pane_count: 1 }],
  panes: [pane("p1", "named"), pane("p2"), { ...pane("p3", "server"), workspace_id: "w2", tab_id: "t2" } as HerdrPane, { ...pane("p4", "tests"), tab_id: "t3" } as HerdrPane, { ...pane("p5", "watch"), tab_id: "t3" } as HerdrPane],
};
const movable: SessionSnapshot = {
  ...snapshot,
  workspaces: [{ ...snapshot.workspaces[0]!, pane_count: 1 }, { ...snapshot.workspaces[0]!, workspace_id: "w2", label: "w2", active_tab_id: "t2", number: 2, focused: false }],
  tabs: [{ ...snapshot.tabs[0]!, pane_count: 1 }, { ...snapshot.tabs[0]!, tab_id: "t2", workspace_id: "w2", focused: false }],
  panes: [pane("p1"), { ...pane("p3"), workspace_id: "w2", tab_id: "t2" } as HerdrPane],
  layouts: [],
};
const zoomed: SessionSnapshot = { ...snapshot, layouts: [{ ...snapshot.layouts[0]!, zoomed: true }] };
const mockFetch = (fn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) =>
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(fn, { preconnect: globalThis.fetch.preconnect }));

describe("the pane canvas on a PC the Herdr app lays out", () => {
  let page: Page;
  let phone = false;
  let changed = () => {};
  let actionsRef: { current: ((target: HerdrPane, options?: { counted?: boolean }) => RowMenuItem[]) | null } = { current: null };

  beforeEach(() => {
    page = openPage();
    phone = false;
    changed = () => {};
    const media = { get matches() { return phone; }, addEventListener() {}, removeEventListener() {} };
    stubProperties(page.window, { matchMedia: () => media, requestAnimationFrame: () => 1, cancelAnimationFrame: () => {} });
    stubProperties(page.window.navigator, { platform: "Linux" });
    stubProperties(page.window.document, { visibilityState: "visible" });
    page.mirrorGlobals(["localStorage", "HTMLElement"]);
  });

  afterEach(async () => {
    await page.close();
    setSidebarPins([]);
    mock.restore();
  });

  const actions = (target: HerdrPane) => actionsRef.current!(target);
  const pressUntilChanged = (button: HTMLButtonElement) => act(async () => {
    const told = Promise.withResolvers<void>();
    changed = () => told.resolve();
    button.click();
    await told.promise;
    changed = () => {};
  });
  async function draw(offer: LayoutOffer, drawn: SessionSnapshot = snapshot, watching = false, renderPane: Parameters<typeof PaneCanvas>[0]["renderPane"] = () => null): Promise<(target: HerdrPane) => string[]> {
    actionsRef = { current: null };
    await page.render(createElement(SettingsProvider, null, createElement(AppLayoutContext.Provider, { value: offer },
      createElement(PaneCanvas, {
        snapshot: drawn, pane: drawn.panes[0] as HerdrPane, selectedPaneId: "p1", onSelect: () => {}, onChanged: () => changed(), renderPane, actionsRef,
        onNewTab: () => {}, onNewTerminal: async () => {}, onMoveToWorkspace: async () => {}, watching,
      }))));
    return (target) => actionsRef.current!(target).map((item) => item.id);
  }

  const dividers = () => page.container.querySelectorAll('[role="separator"]').length;
  const bringRows = () => [...document.querySelectorAll<HTMLButtonElement>('.row-menu button[data-item^="bring:"]')];
  const openBring = (target: HerdrPane) => act(async () => { actions(target).find((item) => item.id === "bring-pane")!.run(); });
  const click = (button: HTMLButtonElement, detail: number) => act(async () => {
    button.dispatchEvent(new page.window.MouseEvent("click", { bubbles: true, cancelable: true, detail }) as unknown as MouseEvent);
  });
  const zoomButtons = () => [...page.container.querySelectorAll<HTMLButtonElement>('button[class="icon-button pane-frame-zoom"]')];
  const closeButtons = () => [...page.container.querySelectorAll<HTMLButtonElement>('button[class="icon-button pane-frame-close"]')];
  const frameOf = (id: string) => page.one(`section[data-layout-pane="${id}"]`);
  const headButtons = (id: string) => [...frameOf(id).querySelectorAll("button")].map((b) => b.className);
  const asking = () => document.querySelectorAll('[class="modal confirm-dialog"]');
  const captureJson = (suffix: string, answer: object) => {
    const bodies: unknown[] = [];
    mockFetch(async (input, init) => {
      if (String(input).endsWith(suffix) && typeof init?.body === "string") bodies.push(JSON.parse(init.body));
      return Response.json(answer);
    });
    return bodies;
  };
  const lockPanes = (ids: string[]) => {
    page.window.localStorage.setItem("ovis:settings", JSON.stringify({ agentLocks: true, lockedAgents: ids }));
    setSidebarPins(ids);
  };

  it("offers desktop TUI, own_tab OVIS_CORE, and APP_CORE menus, dividers, and clears actionsRef on unmount", async () => {
    const tui = await draw(TUI);
    expect([tui(snapshot.panes[0] as HerdrPane), tui(snapshot.panes[1] as HerdrPane), dividers(), page.container.querySelectorAll('[class="pane-frame-head"]').length])
      .toEqual([["rename", "clear-name", "split-right", "split-down", "zoom", "close"], ["rename", "swap-focused", "split-right", "split-down", "zoom", "close"], 1, 2]);
    expect(actionsRef.current).not.toBeNull();
    await page.render(null);
    expect(actionsRef.current).toBeNull();

    const own: SessionSnapshot = { ...snapshot, panes: [{ ...pane("p1", "named"), own_tab: true }, pane("p2")] };
    const ovis = await draw(OVIS_CORE, own);
    expect([ovis(own.panes[0] as HerdrPane), ovis(own.panes[1] as HerdrPane)])
      .toEqual([["rename", "clear-name", "zoom", "close"], ["rename", "swap-focused", "split-right", "split-down", "zoom", "close"]]);

    const core = await draw(APP_CORE);
    expect([core(snapshot.panes[0] as HerdrPane), core(snapshot.panes[1] as HerdrPane), dividers()]).toEqual([["close"], ["close"], 0]);
  });

  it("brings a pane of another tab right, closes picker if pane moves, and shows bridge error on cross_tab", async () => {
    const itemsOf = await draw(TUI, tabbed);
    expect(itemsOf(tabbed.panes[1] as HerdrPane)).toEqual(["rename", "swap-focused", "split-right", "split-down", "bring-pane", "zoom", "close"]);
    const bodies = captureJson("/pane/move", { ok: true, changed: true, reason: null });
    await openBring(tabbed.panes[1] as HerdrPane);
    expect(bringRows().map((r) => [r.dataset["item"], r.querySelector(".menu-item-main")?.textContent, r.querySelector(".menu-item-hint")?.textContent]))
      .toEqual([["bring:p4", "tests", "logs"], ["bring:p5", "watch", "logs"], ["bring:p3", "server", "api"]]);
    await pressUntilChanged(bringRows()[2]!);
    expect([bodies, page.container.querySelector(".pane-canvas-error")]).toEqual([[{ pane_id: "p3", target_pane_id: "p2", side: "right" }], null]);

    await openBring(tabbed.panes[1] as HerdrPane);
    expect(bringRows()).toHaveLength(3);
    await draw(TUI, { ...tabbed, panes: tabbed.panes.map((i) => i.pane_id === "p2" ? { ...i, tab_id: "t3" } as HerdrPane : i) });
    expect(bringRows()).toHaveLength(0);

    await draw(TUI, tabbed);
    captureJson("/pane/move", { ok: true, changed: false, reason: "cross_tab" });
    await openBring(tabbed.panes[1] as HerdrPane);
    await pressUntilChanged(bringRows()[0]!);
    expect(page.container.querySelector(".pane-canvas-error")?.textContent).toContain("This PC's bridge does not offer this yet");
  });

  it.each<[string, LayoutOffer, SessionSnapshot]>([
    ["no other tab", TUI, snapshot],
    ["APP_CORE", APP_CORE, tabbed],
    ["own_tab pane on OVIS_CORE", OVIS_CORE, { ...tabbed, panes: [{ ...tabbed.panes[0]!, own_tab: true }, ...tabbed.panes.slice(1)] }],
  ])("omits Bring pane here… when %s", async (_name, offer, snap) => {
    expect((await draw(offer, snap))(snap.panes[0] as HerdrPane)).not.toContain("bring-pane");
  });

  it.each<[string, LayoutOffer, SessionSnapshot, string[]]>([
    ["cramped split tab on TUI", TUI, snapshot, ["pane:p1", "pane:p2", "rename", "clear-name", "close", "new-terminal", "new-agent-tab", "rename-tab", "close-tab"]],
    ["lone one-pane tab on TUI", TUI, movable, ["rename", "close", "new-terminal", "move-workspace", "new-agent-tab", "rename-tab", "close-tab"]],
    ["lone one-pane tab on APP_CORE", APP_CORE, movable, ["close", "new-terminal", "new-agent-tab", "close-tab"]],
    ["lone one-pane tab on OVIS_CORE", OVIS_CORE, movable, ["rename", "close", "new-terminal", "move-workspace", "new-agent-tab", "rename-tab", "close-tab"]],
  ])("gives phone %s the expected menu", async (_name, offer, snap, expected) => {
    phone = true;
    expect((await draw(offer, snap))(snap.panes[0] as HerdrPane)).toEqual(expected);
    if (snap === snapshot) {
      expect([...page.container.querySelectorAll('[class="pane-frame-head"]')].map((h) => h.parentElement?.getAttribute("data-layout-pane"))).toEqual(["p2"]);
    }
  });

  it("handles Zoom/Unzoom title buttons, mouse focus handoff, Close title order, and omits buttons on phone/APP_CORE (#2037)", async () => {
    const expectedHead = ["icon-button pane-frame-menu", "icon-button pane-frame-zoom", "icon-button pane-frame-close"];
    const focused: string[] = [];
    await draw(TUI, snapshot, false, (target) => target === null ? null : createElement("textarea", {
      className: "xterm-helper-textarea", onFocus: () => focused.push(`${target.pane_id} terminal`),
    }));
    expect([zoomButtons().map((b) => b.getAttribute("aria-label")), headButtons("p1"), headButtons("p2"), closeButtons().map((b) => [b.getAttribute("aria-label"), b.title])])
      .toEqual([["Zoom pane", "Zoom pane"], expectedHead, expectedHead, [["Close pane", "Close pane"], ["Close pane", "Close pane"]]]);
    const bodies = captureJson("", { zoomed: true });
    await click(zoomButtons()[1]!, 1);
    await act(async () => { page.one('[data-layout-pane="p2"] textarea').blur(); });
    await click(zoomButtons()[1]!, 0);
    expect([bodies[0], focused]).toEqual([{ pane_id: "p2", mode: "on" }, ["p2 terminal"]]);

    await page.render(null);
    await draw(TUI, zoomed);
    expect([frameOf("p1").className.includes("is-single"), zoomButtons().filter((b) => b.getAttribute("aria-label") === "Unzoom pane").length, headButtons("p1")]).toEqual([false, 1, expectedHead]);

    for (const [isPhone, offer] of [[true, TUI], [false, APP_CORE]] as const) {
      phone = isPhone;
      await page.render(null);
      await draw(offer);
      expect([zoomButtons().length, closeButtons().length]).toEqual([0, 0]);
    }
  });

  it.each<[string, "idle" | "working" | "blocked", number, unknown[], number, number | undefined]>([
    ["idle pane single click closes immediately", "idle", 1, [{ pane_id: "p2" }], 0, undefined],
    ["idle pane double click ignores second press", "idle", 2, [], 0, undefined],
    ["working agent asks confirmation and keeps focus", "working", 1, [], 1, 1],
    ["blocked agent asks confirmation and keeps focus", "blocked", 1, [], 1, 1],
  ])("title Close button: %s", async (_name, agent_status, detail, expectedBodies, expectedConfirm, expectedFocus) => {
    const snap: SessionSnapshot = { ...snapshot, panes: [snapshot.panes[0]!, { ...snapshot.panes[1]!, agent_status }] };
    await draw(TUI, snap);
    const bodies = captureJson("/pane/close", {});
    const button = closeButtons()[1]!;
    const focus = spyOn(button, "focus");
    await click(button, detail);
    expect([bodies, asking().length]).toEqual([expectedBodies, expectedConfirm]);
    if (expectedFocus !== undefined) expect(focus.mock.calls.length).toBe(expectedFocus);
  });

  it("closes no second pane until roster drops the first, then confirms last (#3286)", async () => {
    await draw(TUI);
    const bodies = captureJson("/pane/close", {});
    const closeOf = (id: string) => actions(snapshot.panes.find((i) => i.pane_id === id)!).find((i) => i.id === "close")!;
    await act(async () => { closeOf("p2").run(); });
    await act(async () => { closeOf("p1").run(); });
    await act(async () => { closeOf("p2").run(); });
    expect([bodies, asking().length]).toEqual([[{ pane_id: "p2" }], 0]);
    const after: SessionSnapshot = { ...snapshot, panes: [snapshot.panes[0]!] };
    await page.render(createElement(SettingsProvider, null, createElement(AppLayoutContext.Provider, { value: TUI },
      createElement(PaneCanvas, { snapshot: after, pane: after.panes[0] as HerdrPane, selectedPaneId: "p1", onSelect: () => {}, onChanged: () => {}, renderPane: () => null, actionsRef }))));
    await act(async () => { actions(after.panes[0]!).find((i) => i.id === "close")!.run(); });
    expect([bodies, asking().length]).toEqual([[{ pane_id: "p2" }], 1]);
  });

  it("handles locked pinned agents, Unlock, watch-only disables, and menu usage counting (#2432, #2977)", async () => {
    phone = true;
    lockPanes(["local:p1", "local:p9"]);
    const itemsOf = await draw(TUI);
    expect(itemsOf(snapshot.panes[0] as HerdrPane)).toEqual(["pane:p1", "pane:p2", "rename", "clear-name", "unlock", "new-terminal", "new-agent-tab", "rename-tab"]);
    expect([itemsOf(snapshot.panes[1] as HerdrPane).includes("close"), itemsOf(snapshot.panes[1] as HerdrPane).includes("close-tab")]).toEqual([true, false]);

    phone = false;
    await page.render(null);
    await draw(TUI, snapshot, true);
    expect([closeButtons().map((b) => b.disabled), actions(snapshot.panes[0] as HerdrPane).find((i) => i.id === "unlock")?.disabled]).toEqual([[true], true]);

    await page.render(null);
    const unlockedItems = await draw(TUI);
    expect([headButtons("p1"), headButtons("p2").includes("icon-button pane-frame-close")]).toEqual([["icon-button pane-frame-menu", "icon-button pane-frame-zoom"], true]);
    const unlock = actions(snapshot.panes[0] as HerdrPane).find((i) => i.id === "unlock");
    expect(unlock?.disabled).toBeFalsy();
    await act(async () => unlock!.run());
    expect([unlockedItems(snapshot.panes[0] as HerdrPane).includes("close"), JSON.parse(page.window.localStorage.getItem("ovis:settings") ?? "{}").lockedAgents]).toEqual([true, ["local:p9"]]);

    setSidebarPins([]);
    page.window.localStorage.removeItem("ovis:settings");
    await page.render(null);
    await draw(TUI, snapshot, true);
    expect(closeButtons().map((b) => b.disabled)).toEqual([true, true]);

    await page.render(null);
    await draw(OVIS_CORE);
    const told: string[] = [];
    const counting = spyOn(usageCounters, "paneUse").mockImplementation((name) => { told.push(name); });
    const close = (options?: { counted?: boolean }) => actionsRef.current!(snapshot.panes[1] as HerdrPane, options).find((i) => i.id === "close")!;
    await act(async () => { close({ counted: false }).run(); });
    expect(told).toEqual([]);
    counting.mockImplementation(() => { throw new Error("storage full"); });
    spyOn(console, "error").mockImplementation(() => {});
    await act(async () => { expect(() => close().run()).not.toThrow(); });
    counting.mockImplementation((name) => { told.push(name); });
    await act(async () => { close().run(); });
    expect(told).toEqual(["close_pane_by_menu"]);
  });
});
