import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { act, createElement, type ReactElement } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { stubProperties } from "../lib/test-helpers.ts";

import type { PaneInfo, SessionSnapshot, WorkspaceInfo } from "../../shared/protocol.ts";
import type { AppActions } from "../lib/actions.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { inactiveSidebarFilter, sidebarFilter, type SidebarFilter } from "../lib/sidebarFilter.ts";
import { SidebarFilterProvider } from "../lib/sidebarFilterContext.ts";
import { currentSidebarPins, setSidebarPins, sidebarPinKey } from "../lib/sidebarPins.ts";
import { PanePressContext } from "../lib/paneSubmitContext.ts";
import { Sidebar } from "./Sidebar.tsx";

const workspace = (id: string, tabs: number): WorkspaceInfo =>
  ({ workspace_id: id, label: id, active_tab_id: `${id}:t1`, number: 1, tab_count: tabs, pane_count: 1, focused: false, agent_status: "idle", worktree: null });
const pane = (id: string, workspaceId: string, tab: string, extra: Partial<PaneInfo> = {}): PaneInfo =>
  ({ pane_id: id, workspace_id: workspaceId, tab_id: `${workspaceId}:${tab}`, terminal_id: `${id}:term`, revision: 1, focused: false, agent_status: "idle", ...extra });
const snapshot: SessionSnapshot = {
  protocol: 22, version: "test", layouts: [], agents: [],
  workspaces: [workspace("api", 2), workspace("web", 1)],
  tabs: [
    { tab_id: "api:t1", workspace_id: "api", label: "1", number: 1, pane_count: 2, focused: false, agent_status: "idle" },
    { tab_id: "api:t2", workspace_id: "api", label: "2", number: 2, pane_count: 1, focused: false, agent_status: "idle" },
    { tab_id: "web:t1", workspace_id: "web", label: "1", number: 1, pane_count: 1, focused: false, agent_status: "idle" },
  ],
  panes: [
    pane("api:claude", "api", "t1", { agent: "claude", title: "fix login", agent_status: "working" }),
    pane("api:shell", "api", "t1"),
    pane("api:codex", "api", "t2", { agent: "codex", label: "review", agent_status: "blocked" }),
    pane("web:pi", "web", "t1", { agent: "pi", title: "styles" }),
  ],
};
const machines = [{ id: "local", name: "Host", snapshot }];

describe("Settings > Appearance > Agents under workspaces (#773)", () => {
  let page: Page;
  let pinsBefore: string[];
  let selected: string[];
  const actions = new Proxy({}, { get: (_, k) => k === "selectPane" ? (id: string) => { selected.push(id); } : () => {} }) as AppActions;

  beforeEach(() => {
    page = openPage();
    page.mirrorGlobals(["localStorage", "HTMLElement"]);
    selected = [];
    pinsBefore = currentSidebarPins();
    setSidebarPins([]);
    spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => Response.json({ error: "not a repository" }, { status: 404 }), { preconnect: globalThis.fetch.preconnect }));
  });

  afterEach(async () => {
    mock.restore();
    setSidebarPins(pinsBefore);
    await page.close();
  });

  async function draw({
    online = true, selectedPaneId = "web:pi", filter = inactiveSidebarFilter(), shown = snapshot,
    actionsShown = actions, watching = false, onPress,
  }: {
    online?: boolean; selectedPaneId?: string; filter?: SidebarFilter; shown?: SessionSnapshot;
    actionsShown?: AppActions; watching?: boolean; onPress?: (machineId: string, paneId: string) => void;
  } = {}): Promise<void> {
    let body: ReactElement = createElement(Sidebar, { snapshot: shown, online, selectedPaneId, actions: actionsShown, watching });
    if (onPress) body = createElement(PanePressContext.Provider, { value: onPress, children: body });
    await page.render(createElement(SettingsProvider, null, createElement(SidebarFilterProvider, { value: { filter, reportBranches: () => {} } }, body)));
  }

  const enableTree = () => page.window.localStorage.setItem("ovis:sidebar-agent-tree", "true");
  const tree = () => [...page.container.querySelectorAll("li[data-workspace]")].map((row) =>
    [row.getAttribute("data-workspace"), ...[...row.querySelectorAll("li[data-agent-pane]")].map((a) => a.getAttribute("data-agent-pane"))]);
  const agentButton = (id: string) => page.one<HTMLButtonElement>(`li[data-agent-pane="${id}"] .workspace-agent-select`);
  const rowOf = (id: string) => page.one(`li[data-workspace="${id}"]`);
  const selectOf = (id: string) => page.one<HTMLButtonElement>(`li[data-workspace="${id}"] [class="pane-select workspace-select"]`);
  const text = (node: Element) => node.textContent ?? "";
  const key = (target: HTMLElement, name: string) => act(async () => {
    Reflect.apply(target.dispatchEvent, target, [new page.window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })]);
  });

  it("gates tree on setting, names agents with tab/live name/restore error/context ring, selects agent, and marks selected row", async () => {
    await draw();
    expect(tree()).toEqual([["api"], ["web"]]);
    await page.render(null);
    enableTree();
    await draw();
    expect([
      tree(),
      text(agentButton("api:claude")).includes("fix login"),
      [...agentButton("api:claude").querySelectorAll('[class="workspace-agent-place"]')].map(text),
      [...agentButton("api:codex").querySelectorAll('[class="workspace-agent-title"]')].map(text),
      [...agentButton("api:codex").querySelectorAll("[data-status]")].map((n) => n.getAttribute("data-status")),
      [...agentButton("web:pi").querySelectorAll('[class="workspace-agent-place"]')],
    ]).toEqual([[["api", "api:claude", "api:codex"], ["web", "web:pi"]], true, ["Tab 1"], ["review"], ["blocked"], []]);
    await act(async () => agentButton("api:codex").click());
    expect(selected).toEqual(["api:codex"]);

    // live names + restore error + context ring + selection highlight
    const agent = (paneId: string, name: string) => ({ pane_id: paneId, agent: "claude", display_agent: "Claude Code", name, agent_status: "idle" as const, focused: false, revision: 1, workspace_id: "web", tab_id: "web:t1", terminal_id: `${paneId}:term` });
    const marked: SessionSnapshot = {
      ...snapshot,
      panes: [
        ...snapshot.panes.map((e) => e.pane_id === "api:codex" ? { ...e, restore_error: "session gone" } : e.pane_id === "api:claude" ? { ...e, context: { used: 120_000, window: 200_000 } } : e),
        pane("web:other", "web", "t1", { agent: "pi", title: "styles" }),
      ],
      agents: [agent("web:pi", "Maru"), agent("web:other", "Dori")],
    };
    const rings = () => [...agentButton("api:claude").querySelectorAll('[data-testid="context-left"]')].map((n) => n.getAttribute("aria-label"));
    await draw({ shown: marked, selectedPaneId: "api:codex" });
    expect([
      [...agentButton("web:pi").querySelectorAll('[class="workspace-agent-place"]')].map(text),
      [...agentButton("web:other").querySelectorAll('[class="workspace-agent-place"]')].map(text),
      agentButton("web:pi").title.includes("Maru"),
      [...agentButton("api:codex").querySelectorAll("[data-status]")].map((n) => n.getAttribute("data-status")),
      rings(),
      rowOf("api").className.includes("is-selected"),
      rowOf("api").className.includes("has-selected-agent"),
      agentButton("api:codex").getAttribute("aria-current"),
      agentButton("api:claude").getAttribute("aria-current"),
    ]).toEqual([["Maru"], ["Dori"], true, ["restore-error"], [], true, true, "true", null]);

    await page.render(null);
    page.window.localStorage.setItem("ovis:sidebar-context", "true");
    await draw({ shown: marked, selectedPaneId: "api:shell" });
    expect([rings(), rowOf("api").className.includes("has-selected-agent")]).toEqual([["Context 40% left · 120k of 200k tokens"], false]);
  });

  it("folds/unfolds agents via click & keyboard, persists per PC, avoids conversation preload, and handles shell-only/off/offline rows", async () => {
    enableTree();
    const pressed: string[] = [];
    await draw({ selectedPaneId: "api:codex", onPress: (_m, paneId) => { pressed.push(paneId); } });
    const firePointerDown = (target: HTMLElement) => act(async () => {
      Reflect.apply(target.dispatchEvent, target, [new page.window.PointerEvent("pointerdown", { bubbles: true, button: 0 })]);
    });
    await firePointerDown(selectOf("api"));
    await firePointerDown(agentButton("api:claude"));
    expect([pressed, selectOf("api").getAttribute("aria-expanded")]).toEqual([["api:claude"], "true"]);

    await act(async () => selectOf("api").click());
    expect([
      selected, tree(), selectOf("api").getAttribute("aria-expanded"), rowOf("api").className.includes("has-selected-agent"),
      [...selectOf("api").querySelectorAll("[data-status]")].map((n) => n.getAttribute("data-status")),
      [...rowOf("api").querySelectorAll('[class="workspace-fold-count"]')].map(text),
      JSON.parse(page.window.localStorage.getItem("ovis:workspace-agents-folded:local")!),
    ]).toEqual([[], [["api"], ["web", "web:pi"]], "false", true, ["blocked"], ["+2"], ["api"]]);

    await page.render(null);
    await draw({ selectedPaneId: "api:codex" });
    expect(tree()).toEqual([["api"], ["web", "web:pi"]]);
    for (const [ws, keyName, expected] of [
      ["api", "ArrowLeft", [["api"], ["web", "web:pi"]]],
      ["api", "ArrowRight", [["api", "api:claude", "api:codex"], ["web", "web:pi"]]],
      ["web", "Enter", [["api", "api:claude", "api:codex"], ["web"]]],
      ["web", " ", [["api", "api:claude", "api:codex"], ["web", "web:pi"]]],
    ] as const) {
      await key(selectOf(ws), keyName);
      expect(tree()).toEqual(expected.map((r) => [...r]));
    }
    expect([selected, JSON.parse(page.window.localStorage.getItem("ovis:workspace-agents-folded:local")!)]).toEqual([[], []]);
  });

  it("opens a shell-only workspace, every row when the setting is off, and disables offline agents", async () => {
    const shells: SessionSnapshot = {
      ...snapshot, workspaces: [...snapshot.workspaces, workspace("ops", 1)],
      tabs: [...snapshot.tabs, { tab_id: "ops:t1", workspace_id: "ops", label: "1", number: 1, pane_count: 1, focused: false, agent_status: "idle" }],
      panes: [...snapshot.panes, pane("ops:shell", "ops", "t1")],
    };
    enableTree();
    await draw({ shown: shells });
    expect(selectOf("ops").getAttribute("aria-expanded")).toBeNull();
    await act(async () => selectOf("ops").click());
    expect(selected).toEqual(["ops:shell"]);

    await draw({ online: false });
    expect([agentButton("api:codex").disabled, [...agentButton("api:codex").querySelectorAll("[data-status]")].map((n) => n.getAttribute("data-status")), page.container.querySelector('li[data-agent-pane="api:codex"] .row-menu-toggle')])
      .toEqual([true, ["unknown"], null]);

    await page.render(null);
    page.window.localStorage.setItem("ovis:sidebar-agent-tree", "false");
    page.window.localStorage.setItem("ovis:workspace-agents-folded:local", JSON.stringify(["api"]));
    await draw({ shown: shells });
    expect(selectOf("api").getAttribute("aria-expanded")).toBeNull();
    await act(async () => selectOf("api").click());
    expect(selected).toEqual(["ops:shell", "api:claude"]);
  });

  it("reveals matching agents under folded workspaces during filter, keeps selected as context, and restores fold after", async () => {
    enableTree();
    page.window.localStorage.setItem("ovis:workspace-agents-folded:local", JSON.stringify(["api", "gone"]));
    await draw({ online: false, selectedPaneId: "web:pi", filter: sidebarFilter("review", machines, { machineId: "local", paneId: "web:pi" }, (w) => w) });
    expect([
      tree(),
      page.one('li[data-agent-pane="api:codex"]').className.includes("is-filter-context"),
      page.one('li[data-agent-pane="web:pi"]').className.includes("is-filter-context"),
    ]).toEqual([[["api", "api:codex"], ["web", "web:pi"]], false, true]);
    await page.render(null);
    await draw();
    expect(tree()).toEqual([["api"], ["web", "web:pi"]]);
    await act(async () => selectOf("web").click());
    expect(JSON.parse(page.window.localStorage.getItem("ovis:workspace-agents-folded:local")!).sort()).toEqual(["api", "web"]);
  });

  describe("an agent row's menu (#4250)", () => {
    let asked: string[];
    const tabActions = (watching = false) => new Proxy({}, { get: (_, k) => {
      if (k === "selectPane") return (id: string) => { selected.push(id); };
      if (k === "renameTabOf" || k === "closeTabOf") return watching ? null : ({ machineId, paneId }: { machineId: string; paneId: string }) => { asked.push(`${String(k)} ${machineId} ${paneId}`); };
      if (k === "openNewTab") return ({ machineId, workspaceId }: { machineId: string; workspaceId: string }) => { asked.push(`openNewTab ${machineId} ${workspaceId}`); };
      if (k === "moveTabToWorkspace") return async ({ machineId, tabId, workspaceId, notice }: { machineId: string; tabId: string; workspaceId: string; notice?: boolean }) => { asked.push(`moveTabToWorkspace ${machineId} ${tabId} ${workspaceId} ${notice}`); };
      return () => {};
    } }) as AppActions;
    const openMenu = (paneId: string) => act(async () => { page.one<HTMLButtonElement>(`li[data-agent-pane="${paneId}"] .row-menu-toggle`).click(); });
    const items = () => [...page.window.document.body.querySelectorAll("[data-item]")] as unknown as HTMLButtonElement[];
    const itemIds = () => items().map((n) => n.getAttribute("data-item"));
    const item = (id: string) => items().find((n) => n.getAttribute("data-item") === id)!;

    beforeEach(() => {
      asked = [];
      enableTree();
      stubProperties(page.window, { matchMedia: (query: string) => ({ matches: query !== "(pointer: coarse)", addEventListener() {}, removeEventListener() {} }) });
    });

    it("offers tab items from ⋯ and desktop contextmenu, moves to workspace, handles locked/watching/split-pane guards", async () => {
      await draw({ actionsShown: tabActions() });
      await openMenu("api:codex");
      expect(itemIds()).toEqual(["move-workspace", "new-agent-tab", "rename-tab", "close-tab"]);
      for (const actionId of ["rename-tab", "close-tab", "new-agent-tab"]) {
        if (items().length === 0) await openMenu("api:codex");
        await act(async () => item(actionId).click());
      }
      await openMenu("api:codex");
      await act(async () => item("move-workspace").click());
      expect(itemIds()).toEqual(["workspace:web"]);
      await act(async () => item("workspace:web").click());
      expect([asked, selected]).toEqual([["renameTabOf local api:codex", "closeTabOf local api:codex", "openNewTab local api", "moveTabToWorkspace local api:t2 web true"], []]);

      // split tab Close count + locked pane guard + watching disabled items
      await openMenu("api:claude");
      expect([itemIds(), item("close-tab").textContent?.includes("Close tab (2 panes)")]).toEqual([["new-agent-tab", "rename-tab", "close-tab"], true]);

      await page.render(null);
      setSidebarPins([sidebarPinKey("local", "api:shell")]);
      page.window.localStorage.setItem("ovis:settings", JSON.stringify({ agentLocks: true, lockedAgents: [sidebarPinKey("local", "api:shell")] }));
      await draw({ actionsShown: tabActions() });
      await openMenu("api:claude");
      expect(itemIds()).toEqual(["new-agent-tab", "rename-tab"]);

      await page.render(null);
      setSidebarPins([]);
      await draw({ actionsShown: tabActions(true), watching: true });
      await openMenu("api:codex");
      expect(items().map((n) => [n.getAttribute("data-item"), n.getAttribute("aria-disabled")])).toEqual([["move-workspace", "true"], ["new-agent-tab", "true"]]);

      // desktop right-click popover
      asked = [];
      await page.render(null);
      stubProperties(page.window, { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), requestAnimationFrame: () => 1 });
      stubProperties(page.window.HTMLElement.prototype, { clientWidth: 200, clientHeight: 800 });
      spyOn(page.window.HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new page.window.DOMRect(0, 0, 200, 24));
      await draw({ actionsShown: tabActions() });
      await act(async () => { page.one('li[data-agent-pane="web:pi"]').dispatchEvent(new page.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }) as unknown as Event); });
      expect(itemIds()).toEqual(["move-workspace", "new-agent-tab", "rename-tab", "close-tab"]);
      await act(async () => item("rename-tab").click());
      expect(asked).toEqual(["renameTabOf local web:pi"]);
    });
  });
});
