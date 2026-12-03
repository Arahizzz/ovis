import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { Pencil, Terminal } from "lucide-react";
import { act, createElement, type ComponentProps } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { stubProperties } from "../lib/test-helpers.ts";

import type { PaneInfo, SessionSnapshot, WorkspaceInfo } from "../../shared/protocol.ts";
import { AppLayoutContext, appLayoutOf, type LayoutOffer } from "../lib/machineContext.tsx";
import { SettingsProvider } from "../lib/settings.ts";
import { setSidebarPins } from "../lib/sidebarPins.ts";
import { TabStrip } from "./TabStrip.tsx";
import { paneDrag } from "../lib/paneDrag.ts";

const TUI = appLayoutOf({ version: "0.9.5", protocol: 22 });
const APP_CORE = appLayoutOf({ version: "0.1.17", protocol: 22, runtime: "herdr-core" });
const OVIS_CORE = appLayoutOf({ version: "0.1.17", protocol: 22, runtime: "herdr-core", layout: { rename: true, split: true, move: true, arrange: true, worktrees: true } });

const workspace = (id: string, tabs: number): WorkspaceInfo =>
  ({ workspace_id: id, label: id, active_tab_id: `${id}:t1`, number: 1, tab_count: tabs, pane_count: tabs, focused: false, agent_status: "idle", worktree: null });
const pane = (workspaceId: string, tabId: string, suffix = "p"): PaneInfo =>
  ({ pane_id: `${tabId}:${suffix}`, workspace_id: workspaceId, tab_id: tabId, terminal_id: `${tabId}:${suffix}:term`, revision: 1, focused: false, agent_status: "idle" });
const snapshot: SessionSnapshot = {
  protocol: 22, version: "test", workspaces: [workspace("w1", 2), workspace("w2", 1)], layouts: [], agents: [],
  tabs: [
    { tab_id: "w1:t1", workspace_id: "w1", label: "", number: 1, pane_count: 1, focused: true, agent_status: "idle" },
    { tab_id: "w1:t2", workspace_id: "w1", label: "", number: 2, pane_count: 1, focused: false, agent_status: "idle" },
    { tab_id: "w2:t1", workspace_id: "w2", label: "", number: 1, pane_count: 1, focused: false, agent_status: "idle" },
  ],
  panes: [pane("w1", "w1:t1"), pane("w1", "w1:t2"), pane("w2", "w2:t1")],
};

describe("the tab strip on a PC the Herdr app lays out", () => {
  let page: Page;
  let media: { matches: boolean; addEventListener(): void; removeEventListener(): void };
  let requested: string[];

  beforeEach(() => {
    page = openPage();
    requested = [];
    media = { matches: false, addEventListener() {}, removeEventListener() {} };
    stubProperties(page.window, { matchMedia: () => media, innerWidth: 1280, innerHeight: 800, requestAnimationFrame: () => 1, cancelAnimationFrame: () => {} });
    stubProperties(page.window.navigator, { platform: "Linux" });
    stubProperties(page.window.document, { visibilityState: "visible" });
    page.mirrorGlobals(["HTMLElement", "Element", "Node", "Event", "CustomEvent", "CSS", "localStorage", "requestAnimationFrame", "cancelAnimationFrame"]);
  });

  afterEach(async () => {
    paneDrag.cancel();
    setSidebarPins([]);
    mock.restore();
    await page.close();
  });

  type StripOverrides = Partial<ComponentProps<typeof TabStrip>>;
  async function draw(offer: LayoutOffer, ws: WorkspaceInfo | null = snapshot.workspaces[0]!, beside?: WorkspaceInfo, over: StripOverrides = {}) {
    const shownSnap = over.snapshot ?? snapshot;
    const stripNode = (shown: WorkspaceInfo) => createElement(TabStrip, {
      snapshot: shownSnap, workspace: shown, selectedPane: over.selectedPane ?? shownSnap.panes[0]!,
      onSelectPane: () => {}, onNewTab: () => {}, onNewTerminal: async () => {}, onMoveToWorkspace: async () => {}, ...over,
    });
    await page.render(createElement(SettingsProvider, null, createElement(AppLayoutContext.Provider, { value: offer }, ws && stripNode(ws), beside && stripNode(beside))));
  }

  const tab = (id = "w1:t1") => page.one<HTMLButtonElement>(`[data-tab-id="${id}"]`);
  const strip = () => page.one('[role="tablist"]');
  const input = () => page.one<HTMLInputElement>('[class="input tab-strip-rename"]');
  const renameFields = () => page.container.querySelectorAll('[class="input tab-strip-rename"]').length;
  const mouse = (node: HTMLElement, type: string, init: MouseEventInit = {}) => act(async () => { node.dispatchEvent(new window.MouseEvent(type, { bubbles: true, cancelable: true, ...init })); });
  const contextMenu = (node: HTMLElement, clientX = 0, clientY = 0, pointerType = "") => act(async () => { node.dispatchEvent(new window.PointerEvent("contextmenu", { clientX, clientY, pointerType, bubbles: true, cancelable: true })); });
  const menu = () => page.window.document.querySelector(".row-menu, .row-sheet");
  const menuButtons = () => [...document.querySelectorAll<HTMLButtonElement>(".row-menu button[data-item], .row-sheet button[data-item]")];
  const menuIds = () => menuButtons().map((i) => i.getAttribute("data-item"));
  const pressMenu = (id: string) => act(async () => { const item = menuButtons().find((b) => b.getAttribute("data-item") === id); if (!item) throw new Error(`Missing menu item ${id}`); item.click(); });
  const menuOf = async () => { await contextMenu(tab()); return menuIds(); };
  const fireKey = (node: HTMLElement, key: string, modifiers: KeyboardEventInit = {}) => { node.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...modifiers })); };
  const keyDown = (pressed: string, modifiers: KeyboardEventInit = {}) => act(async () => { strip().querySelector<HTMLElement>('[role="tab"][data-tab-id="w1:t1"]')?.focus(); fireKey(strip(), pressed, modifiers); });
  const renameKey = (pressed: "Enter" | "Escape") => act(async () => { fireKey(input(), pressed, { keyCode: pressed === "Enter" ? 13 : 27 }); });
  const doubleClick = (node = tab()) => mouse(node, "dblclick");
  const pointer = (node: HTMLElement, type: string, init: PointerEventInit = {}) => { node.dispatchEvent(new window.PointerEvent(type, { bubbles: true, cancelable: true, ...init })); };
  const mockFetch = () => spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (req: string | URL | Request) => {
    requested.push(typeof req === "string" ? req : req instanceof URL ? req.href : req.url);
    return Response.json({ tabs: [{ tab_id: "w1:t2" }, { tab_id: "w1:t1" }] });
  }, { preconnect: globalThis.fetch.preconnect }));

  it.each<[string, LayoutOffer, string[], string, number, string, string[]]>([
    ["TUI", TUI, ["move-right", "move-workspace", "new-agent-tab", "rename-tab", "close-tab"], "Shift+F10 Alt+Shift+ArrowLeft Alt+Shift+ArrowRight", 1, "true", ["/api/tab/move"]],
    ["APP_CORE", APP_CORE, ["new-agent-tab", "close-tab"], "Shift+F10", 0, "false", []],
    ["OVIS_CORE", OVIS_CORE, ["move-right", "move-workspace", "new-agent-tab", "rename-tab", "close-tab"], "Shift+F10 Alt+Shift+ArrowLeft Alt+Shift+ArrowRight", 1, "true", ["/api/tab/move"]],
  ])("exposes expected menu, shortcuts, rename, and move for %s", async (_name, offer, items, shortcuts, fields, busy, urls) => {
    mockFetch();
    await draw(offer);
    expect([await menuOf(), tab().getAttribute("aria-keyshortcuts")]).toEqual([items, shortcuts]);
    await doubleClick();
    expect(renameFields()).toBe(fields);
    if (fields) await renameKey("Escape");
    await keyDown("F2");
    expect(renameFields()).toBe(fields);
    if (fields) await renameKey("Escape");
    await keyDown("ArrowRight", { altKey: true, shiftKey: true });
    expect([strip().getAttribute("aria-busy"), requested]).toEqual([busy, urls]);
  });

  it.each([
    ["a locked pinned agent", "local:w1:t1:p", false],
    ["a locked pane left out of the list (DAG viewer)", "local:w1:t1:dag", true],
  ] as const)("offers no Close tab for a tab holding %s, and Delete/middle-click close nothing (#2432)", async (_name, lockId, addViewer) => {
    const shown = addViewer ? { ...snapshot, panes: [...snapshot.panes, { ...pane("w1", "w1:t1", "dag"), label: "DAG · s" } as PaneInfo] } : snapshot;
    page.window.localStorage.setItem("ovis:settings", JSON.stringify({ agentLocks: true, lockedAgents: [lockId] }));
    setSidebarPins([lockId]);
    mockFetch();
    await draw(TUI, shown.workspaces[0]!, undefined, { snapshot: shown });
    expect(await menuOf()).toEqual(["move-right", "move-workspace", "new-agent-tab", "rename-tab"]);
    await keyDown("Delete");
    await mouse(tab(), "auxclick", { button: 1 });
    expect(requested).toEqual([]);
  });

  it("preserves inline rename drafts across Escape, split changes, strip moves, and turn reopens; drops on unmount or workspace switch", async () => {
    mockFetch();
    await draw(TUI);
    await doubleClick();
    const saved = input().value;
    await page.type(input(), "Escape draft survives");
    await renameKey("Escape");
    expect([renameFields(), requested]).toEqual([0, []]);
    await doubleClick();
    expect(input().value).toBe("Escape draft survives");
    await renameKey("Enter");
    expect([renameFields(), requested]).toEqual([0, ["/api/tab/rename"]]);

    // split view drafts survive other half switching
    for (const initialBeside of [undefined, snapshot.workspaces[0]!] as const) {
      await draw(TUI, snapshot.workspaces[0]!, initialBeside);
      const first = () => page.container.querySelectorAll<HTMLButtonElement>('[data-tab-id="w1:t1"]')[0]!;
      await doubleClick(first());
      await page.type(input(), "keep me");
      await renameKey("Escape");
      await draw(TUI, snapshot.workspaces[0]!, { ...snapshot.workspaces[0]!, workspace_id: "w-other" });
      await doubleClick(first());
      expect(input().value).toBe("keep me");
      await renameKey("Enter");
    }

    // survives strip move, drops on unmount or workspace switch
    await draw(TUI);
    await doubleClick();
    await page.type(input(), "moving");
    await renameKey("Escape");
    await draw(TUI, null, snapshot.workspaces[0]!);
    await doubleClick();
    expect(input().value).toBe("moving");
    await renameKey("Escape");
    await draw(TUI, null);
    await draw(TUI);
    await doubleClick();
    expect(input().value).toBe(saved);
    await page.type(input(), "left behind");
    await renameKey("Escape");
    await draw(TUI, { ...snapshot.workspaces[0]!, workspace_id: "w-other" });
    await draw(TUI);
    await doubleClick();
    expect(input().value).toBe(saved);

    // turn reopen keeps sent name before herdr confirms
    await page.type(input(), "Sent name");
    await renameKey("Enter");
    await doubleClick();
    expect(input().value).toBe("Sent name");
    await draw(TUI, null);
    media.matches = true;
    await draw(TUI);
    expect(input().value).toBe("Sent name");
    await renameKey("Enter");
    expect(renameFields()).toBe(0);
  });

  it("names a phone's open split tab for its open pane, lists panes once, and updates label live", async () => {
    const lead = { ...pane("w1", "w1:t1"), agent: "claude" } as PaneInfo;
    const shell = { ...pane("w1", "w1:t1", "q"), label: "build shell" } as PaneInfo;
    const split = (label: string): SessionSnapshot => ({ ...snapshot, tabs: snapshot.tabs.map((e) => e.tab_id === "w1:t1" ? { ...e, label, pane_count: 2 } : e), panes: [lead, shell, ...snapshot.panes.slice(1)] });
    const paneActions = () => [{ id: "pane:w1:t1:p", label: "lead", icon: Terminal, run() {} }, { id: "rename", label: "Rename pane", icon: Pencil, run() {} }];
    const picked: string[] = [];
    const drawSplit = (shown: SessionSnapshot) => draw(TUI, shown.workspaces[0]!, undefined, { snapshot: shown, selectedPane: shell, onSelectPane: (id) => { picked.push(id); }, onMoveToWorkspace: undefined, paneActions });
    const chip = () => tab().querySelector('[class="tab-strip-label"]')?.textContent;
    const marks = () => tab().querySelectorAll('[class="tab-strip-agent"]').length;
    const wide = window.matchMedia;
    window.matchMedia = (q: string) => ({ ...media, matches: q.includes("(max-width: 768px)") && !q.includes("max-height") }) as unknown as MediaQueryList;

    await drawSplit(split(""));
    expect([chip(), marks()]).toEqual(["build shell", 0]);
    await mouse(tab(), "click", { detail: 1 });
    expect(menuIds()).toEqual(["pane:w1:t1:p", "pane:w1:t1:q", "rename", "move-right", "new-agent-tab", "rename-tab", "close-tab"]);
    await pressMenu("pane:w1:t1:p");
    await mouse(tab(), "click", { detail: 1 });
    expect(picked).toEqual(["w1:t1:p"]);
    await drawSplit(split("deploy"));
    expect([chip(), menu()?.getAttribute("aria-label")]).toEqual(["deploy", "deploy"]);
    window.matchMedia = wide;
    await page.render(null);
    await drawSplit(split(""));
    expect([chip(), marks()]).toEqual(["Tab 1", 1]);
  });

  it("moves a single-pane tab dropped onto another workspace row, honors Move-to-workspace guards, and cancels on Escape", async () => {
    const moved: Array<{ tabId: string; workspaceId: string }> = [];
    let pointerElement: Element | null = null;
    stubProperties(page.window.document, { elementFromPoint: () => pointerElement });
    const machine = Object.assign(document.createElement("div"), { className: "machine-workspaces" });
    machine.dataset["machine"] = "local";
    document.body.append(machine);
    const fakeWorkspaceRow = (wsId: string): Element => {
      const group = Object.assign(document.createElement("div"), { className: "workspace-group" });
      group.dataset["workspace"] = wsId;
      const header = Object.assign(document.createElement("div"), { className: "workspace-header" });
      group.append(header);
      machine.replaceChildren(group);
      return header;
    };
    const drawForDrag = (offer: LayoutOffer, { shown = snapshot, closable = true, splitDrag = true }: { shown?: SessionSnapshot; closable?: boolean; splitDrag?: boolean } = {}) =>
      draw(offer, shown.workspaces[0]!, undefined, { snapshot: shown, splitDrag, closable, onMoveToWorkspace: async (tabId, workspaceId) => { moved.push({ tabId, workspaceId }); } });

    let nextPointer = 1;
    const startDrag = async (clientX = 40, clientY = 120) => {
      const pointerId = nextPointer++;
      await act(async () => {
        stubProperties(tab(), { setPointerCapture: () => {}, hasPointerCapture: () => true, releasePointerCapture: () => {} });
        pointer(tab(), "pointerdown", { pointerType: "mouse", button: 0, ctrlKey: false, isPrimary: true, pointerId, clientX: 40, clientY: 5 });
      });
      await act(async () => { pointer(tab(), "pointermove", { pointerId, clientX, clientY }); });
      return () => act(async () => { pointer(tab(), "pointerup", { pointerId, clientX, clientY }); });
    };
    const splitSnapshot: SessionSnapshot = { ...snapshot, panes: [...snapshot.panes, pane("w1", "w1:t1", "second")] };
    const hit = { machineId: "local", workspaceId: "w2" };
    for (const [offer, opts, targetWs, action, expectedTarget, expectedMoved] of [
      [TUI, {}, "w1", "drop", undefined, []],
      [TUI, {}, "w2", "escape", hit, []],
      [TUI, {}, "w2", "drop", hit, [{ tabId: "w1:t1", workspaceId: "w2" }]],
      [OVIS_CORE, {}, "w2", "drop", hit, [{ tabId: "w1:t1", workspaceId: "w2" }]],
      [APP_CORE, {}, "w2", "drop", undefined, []],
      [TUI, { closable: false }, "w2", "drop", undefined, []],
      [TUI, { shown: splitSnapshot }, "w2", "drop", undefined, []],
    ] as const) {
      moved.length = 0;
      await drawForDrag(offer, opts);
      pointerElement = fakeWorkspaceRow(targetWs);
      const release = await startDrag();
      expect(paneDrag.snapshot()?.workspaceTarget).toEqual(expectedTarget);
      if (action === "escape") { await act(async () => { window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", cancelable: true })); }); expect(paneDrag.snapshot()).toBeNull(); }
      await release();
      expect(moved).toEqual([...expectedMoved]);
    }

    moved.length = 0;
    await drawForDrag(TUI);
    pointerElement = fakeWorkspaceRow("w2");
    let release = await startDrag();
    expect(paneDrag.snapshot()?.workspaceTarget).toEqual(hit);
    await drawForDrag(TUI, { shown: splitSnapshot });
    expect(paneDrag.snapshot()?.workspaceTarget).toBeUndefined();
    await release();
    expect(moved).toEqual([]);

    await drawForDrag(TUI);
    release = await startDrag();
    expect(paneDrag.snapshot()?.workspaceTarget).toEqual(hit);
    await drawForDrag(TUI, { splitDrag: false });
    expect(paneDrag.snapshot()).toBeNull();
    await release();
    expect(moved).toEqual([]);

    await drawForDrag(TUI, { splitDrag: false });
    release = await startDrag(80, 5);
    expect(page.container.querySelectorAll('[class*="is-dragging"]')).toHaveLength(1);
    await release();
  });

  it("hands phone typing to the picked pane's visible tab field, re-selects current pane, and keeps touch long-press handoff", async () => {
    const [t1a, t1b, t2a, t2b] = [pane("w1", "w1:t1", "a"), pane("w1", "w1:t1", "b"), pane("w1", "w1:t2", "a"), pane("w1", "w1:t2", "b")];
    const splitSnap = (layouts: SessionSnapshot["layouts"]): SessionSnapshot => ({
      ...snapshot, layouts,
      tabs: snapshot.tabs.map((e) => e.tab_id === "w1:t1" || e.tab_id === "w1:t2" ? { ...e, pane_count: 2 } : e),
      panes: [t1a, t1b, t2a, t2b, snapshot.panes[2]!],
    });
    const picked: string[] = [], focused: string[] = [];
    for (const id of [t1a.pane_id, t1b.pane_id, t2a.pane_id, t2b.pane_id]) {
      const frame = Object.assign(document.createElement("div"), { className: "pane-frame" });
      frame.dataset["layoutPane"] = id;
      const shell = Object.assign(document.createElement("div"), { className: "terminal-input" });
      const field = document.createElement("textarea");
      field.style.visibility = "visible";
      field.addEventListener("focus", () => { focused.push(id); });
      shell.append(field); frame.append(shell); document.body.append(frame);
    }
    const typingField = document.createElement("textarea");
    const typingFrame = Object.assign(document.createElement("div"), { className: "pane-frame" });
    typingFrame.append(typingField); document.body.append(typingFrame);
    window.matchMedia = (q: string) => ({ ...media, matches: q.includes("(max-width: 768px)") }) as unknown as MediaQueryList;
    const drawSnap = (shown: SessionSnapshot, selectedPane: PaneInfo) =>
      draw(TUI, shown.workspaces[0]!, undefined, { snapshot: shown, selectedPane, onSelectPane: (id) => { picked.push(id); }, onMoveToWorkspace: undefined });
    const zoom = (tabId: string, focusedPaneId: string) => ({ tab_id: tabId, workspace_id: "w1", zoomed: true, focused_pane_id: focusedPaneId, area: { x: 0, y: 0, width: 100, height: 100 }, panes: [], splits: [] });

    for (const [layouts, trigger, pickId, expectedFocus] of [
      [[], () => mouse(tab(), "click", { detail: 1 }), t1a.pane_id, [t1a.pane_id]],
      [[zoom("w1:t1", t1a.pane_id), zoom("w1:t2", t2b.pane_id)], () => contextMenu(tab("w1:t2"), 120, 48, "touch"), t2a.pane_id, [t2b.pane_id]],
      [[zoom("w1:t1", t1a.pane_id)], () => contextMenu(tab("w1:t2"), 120, 48, "touch"), t2a.pane_id, [t2a.pane_id]],
      [[zoom("w1:t1", t1a.pane_id)], () => contextMenu(tab("w1:t2"), 0, 0, ""), t2a.pane_id, []],
    ] as const) {
      picked.length = 0; focused.length = 0;
      await drawSnap(splitSnap([...layouts]), t1a);
      await act(async () => { typingField.focus(); pointer(strip(), "pointerdown", { pointerType: "touch" }); });
      await trigger();
      await pressMenu(`pane:${pickId}`);
      expect([picked, focused]).toEqual([[pickId], [...expectedFocus]]);
    }
  });
});
