import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from "bun:test";
import { act, createElement } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { stubProperties } from "../lib/test-helpers.ts";

import { HC_OTHER_WORKSPACE_ID } from "../../shared/machines.ts";
import type { SessionSnapshot, WorkspaceInfo } from "../../shared/protocol.ts";
import type { AppActions } from "../lib/actions.ts";
import { AppLayoutContext, appLayoutOf, type LayoutOffer, ReorderContext } from "../lib/machineContext.tsx";
import { SettingsProvider } from "../lib/settings.ts";
import { usageCounters } from "../lib/usageCounters.ts";
import { inactiveSidebarFilter, type SidebarFilter } from "../lib/sidebarFilter.ts";
import { SidebarFilterProvider } from "../lib/sidebarFilterContext.ts";
import { currentSidebarPins, setSidebarPins } from "../lib/sidebarPins.ts";
import { ReorderCoordinator } from "../lib/workspaceOrder.ts";
import { Sidebar } from "./Sidebar.tsx";

const TUI = appLayoutOf({ version: "0.9.5", protocol: 22 });
const APP_CORE = appLayoutOf({ version: "0.1.17", protocol: 22, runtime: "herdr-core" });
const OVIS_CORE = appLayoutOf({ version: "0.1.17", protocol: 22, runtime: "herdr-core", layout: { rename: true, split: true, move: true, arrange: true, worktrees: true } });

const worktree = (linked: boolean) => ({ is_linked_worktree: linked, repo_key: "r", repo_name: "r", checkout_path: "/test-project" }) as WorkspaceInfo["worktree"];
const workspace = (id: string, tree: WorkspaceInfo["worktree"] = null): WorkspaceInfo =>
  ({ workspace_id: id, label: id, active_tab_id: `${id}:t`, number: 1, tab_count: 1, pane_count: 1, focused: false, agent_status: "idle", worktree: tree });
const roster = (workspaces: WorkspaceInfo[]): SessionSnapshot => ({
  protocol: 22, version: "test", workspaces, layouts: [], agents: [],
  tabs: workspaces.map((w) => ({ tab_id: w.active_tab_id, workspace_id: w.workspace_id, label: w.label, number: 1, pane_count: 1, focused: false, agent_status: "idle" })),
  panes: workspaces.map((w) => ({ pane_id: `${w.workspace_id}:p`, workspace_id: w.workspace_id, tab_id: w.active_tab_id, terminal_id: `${w.workspace_id}:term`, revision: 1, focused: false, agent_status: "idle" })),
});
const withAgents = (shown: SessionSnapshot): SessionSnapshot => ({ ...shown, panes: shown.panes.map((e) => ({ ...e, agent: "claude" })) });
const actions = new Proxy({}, { get: () => () => {} }) as AppActions;
const urlOf = (input: string | URL | Request) => typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
const mockFetch = (fn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) =>
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(fn, { preconnect: globalThis.fetch.preconnect }));
const notFoundFetch = () => mockFetch(async () => Response.json({ error: "not_found" }, { status: 404 }));
const openTabSpy = () => {
  const opened: unknown[] = [];
  const spying = new Proxy({}, { get: (_, name) => name === "openNewTab" ? (target: unknown) => opened.push(target) : () => {} }) as AppActions;
  return { opened, spying };
};

describe("the sidebar on a PC the Herdr app lays out", () => {
  let page: Page;
  let pinsBefore: string[];
  let requested: string[];

  beforeEach(() => {
    page = openPage();
    stubProperties(page.window, { innerWidth: 1280, innerHeight: 800, requestAnimationFrame: () => 1, cancelAnimationFrame: () => {} });
    stubProperties(page.window.navigator, { platform: "Linux" });
    stubProperties(page.window.document, { visibilityState: "visible" });
    page.mirrorGlobals(["HTMLElement", "Element", "Node", "Event", "CustomEvent", "localStorage"]);
    requested = [];
    pinsBefore = currentSidebarPins();
    setSidebarPins([]);
  });

  afterEach(async () => {
    jest.useRealTimers();
    await page.close();
    setSidebarPins(pinsBefore);
    mock.restore();
  });

  async function draw(
    snapshot: SessionSnapshot, offer: LayoutOffer, online = false,
    given: { actions?: AppActions; watching?: boolean; filter?: SidebarFilter; selectedPaneId?: string | null; coordinator?: ReorderCoordinator } = {},
  ): Promise<ReorderCoordinator> {
    const coordinator = given.coordinator ?? new ReorderCoordinator();
    const selectedPaneId = "selectedPaneId" in given ? given.selectedPaneId! : (snapshot.workspaces[0] ? `${snapshot.workspaces[0].workspace_id}:p` : null);
    await page.render(createElement(SettingsProvider, null, createElement(SidebarFilterProvider, { value: { filter: given.filter ?? inactiveSidebarFilter(), reportBranches: () => {} } },
      createElement(AppLayoutContext.Provider, { value: offer }, createElement(ReorderContext.Provider, { value: coordinator },
        createElement(Sidebar, { snapshot, online, selectedPaneId, actions: given.actions ?? actions, watching: given.watching }))))));
    return coordinator;
  }

  const menuButtons = () => [...document.querySelectorAll<HTMLButtonElement>(".row-menu button[data-item]")];
  const menuItem = (id: string) => { const item = menuButtons().find((b) => b.getAttribute("data-item") === id); if (!item) throw new Error(`Missing menu item ${id}`); return item; };
  const pressMenu = (id: string) => act(async () => { menuItem(id).click(); });
  const menuOf = async (label: string) => { await act(async () => { page.one(`[aria-label="More for ${label}"]`).click(); }); return menuButtons().map((i) => i.getAttribute("data-item")); };
  const row = (id: string) => page.one(`[data-pane="${id}:p"]`);
  const keyPress = (key: string, altKey: boolean) => new window.KeyboardEvent("keydown", { key, altKey, bubbles: true, cancelable: true });
  const confirmButton = () => document.querySelector<HTMLButtonElement>(".confirm-dialog .btn-danger");
  const confirm = () => act(async () => { const b = confirmButton(); if (!b) throw new Error("Missing confirmation action"); b.click(); });
  const confirmError = () => document.querySelector(".confirm-dialog [role=alert]")?.textContent;
  const agentsUnder = (id: string) => [...page.container.querySelectorAll(`li[data-workspace="${id}"] li[data-agent-pane]`)].map((a) => a.getAttribute("data-agent-pane"));

  it.each([
    ["TUI", TUI, ["pin-workspace", "rename-workspace", "session-history", "close", "new-worktree", "open-worktree", "fold"], ["pin-workspace", "rename-workspace", "session-history", "close", "delete-worktree"]],
    ["APP_CORE", APP_CORE, ["pin-workspace", "session-history", "close", "fold"], ["pin-workspace", "session-history", "close"]],
    ["OVIS_CORE", OVIS_CORE, ["pin-workspace", "rename-workspace", "session-history", "close", "new-worktree", "open-worktree", "fold"], ["pin-workspace", "rename-workspace", "session-history", "close", "delete-worktree"]],
  ] as const)("offers the expected workspace menu items for %s", async (_name, offer, rootItems, childItems) => {
    await draw(roster([workspace("root", worktree(false)), workspace("child", worktree(true))]), offer);
    expect([await menuOf("root"), await menuOf("child")]).toEqual([[...rootItems], [...childItems]]);
  });

  it("handles locked pinned agent close guards, Close group confirmation snapshotting, and Other terminals no-rename (#2432, #2806)", async () => {
    page.window.localStorage.setItem("ovis:settings", JSON.stringify({ agentLocks: true, lockedAgents: ["local:child:p"] }));
    setSidebarPins(["local:child:p"]);
    await draw(roster([workspace("root", worktree(false)), workspace("child", worktree(true)), workspace("other")]), TUI);
    expect([await menuOf("root"), await menuOf("child"), (await menuOf("other")).includes("close")])
      .toEqual([["pin-workspace", "rename-workspace", "session-history", "new-worktree", "open-worktree", "fold"], ["pin-workspace", "rename-workspace", "session-history"], true]);

    await page.render(null);
    page.window.localStorage.setItem("ovis:settings", JSON.stringify({}));
    setSidebarPins([]);
    const group = [workspace("root", worktree(false)), workspace("child", worktree(true))];
    const closes: unknown[] = [];
    mockFetch(async (input, init) => { if (String(input).endsWith("/workspace/close")) closes.push(JSON.parse(String(init?.body))); return Response.json({ ok: true }); });
    const confirmAfter = async (shown: SessionSnapshot) => {
      await draw(roster(group), TUI);
      await menuOf("root");
      await pressMenu("close");
      await draw(shown, TUI);
      if (confirmButton()) await confirm();
      await page.render(null);
    };
    await confirmAfter(roster(group));
    expect(closes).toEqual([{ workspace_id: "root", close_group: true }]);
    closes.length = 0;
    page.window.localStorage.setItem("ovis:settings", JSON.stringify({ agentLocks: true, lockedAgents: ["local:late:p"] }));
    setSidebarPins(["local:late:p"]);
    await confirmAfter(roster([...group, workspace("late", worktree(true))]));
    page.window.localStorage.setItem("ovis:settings", JSON.stringify({}));
    setSidebarPins([]);
    await confirmAfter(roster([...group, workspace("late", worktree(true))]));
    expect(closes).toEqual([]);

    await draw(roster([workspace("root"), { ...workspace(HC_OTHER_WORKSPACE_ID), label: "Other terminals" }]), OVIS_CORE);
    expect([await menuOf("root"), await menuOf("Other terminals")]).toEqual([["pin-workspace", "rename-workspace", "session-history", "close"], ["pin-workspace", "session-history", "close"]]);
  });

  it("deletes the checkout the confirmation named, even when a later snapshot draws the workspace on another (#4211)", async () => {
    const at = (path: string, git_id: string) => ({ is_linked_worktree: true, repo_key: "r", repo_name: "r", repo_root: "/repo", checkout_path: path, git_id }) as WorkspaceInfo["worktree"];
    const removes: unknown[] = [];
    mockFetch(async (input, init) => {
      if (String(input).endsWith("/worktree/remove")) {
        removes.push(JSON.parse(String(init?.body)));
        return Response.json({ error: { code: "dirty_worktree_requires_force", message: "contains modified or untracked files" } }, { status: 404 });
      }
      return Response.json({ ok: true });
    });
    await draw(roster([workspace("root", worktree(false)), workspace("child", at("/checkouts/a", "1:2:3"))]), OVIS_CORE);
    await menuOf("child");
    await pressMenu("delete-worktree");
    await draw(roster([workspace("root", worktree(false)), workspace("child", at("/checkouts/b", "1:2:4"))]), OVIS_CORE);
    await confirm();
    expect({ error: confirmError(), action: confirmButton()?.textContent }).toEqual({ error: "contains modified or untracked files", action: "Delete anyway" });
    await confirm();
    expect([confirmError(), removes]).toEqual(["contains modified or untracked files", [
      { workspace_id: "child", expected_checkout: "/checkouts/a", expected_git_id: "1:2:3" },
      { workspace_id: "child", force: true, expected_checkout: "/checkouts/a", expected_git_id: "1:2:3" },
    ]]);
  });

  it.each([false, true])("counts empty list New workspace button and starts even when counting fails (failing=%s)", async (failing) => {
    const told: string[] = [], started: string[] = [];
    const counting = new Proxy({}, { get: (_, name) => name === "counted"
      ? (action: string, source: string) => { if (failing) throw new Error("storage full"); told.push(`${action}:${source}`); }
      : name === "openNewSession" ? () => started.push("new") : () => {} }) as AppActions;
    spyOn(console, "error").mockImplementation(() => {});
    await draw(roster([]), TUI, true, { actions: counting, selectedPaneId: null });
    await act(async () => { page.container.querySelectorAll<HTMLButtonElement>('button[class="btn"]')[0]!.click(); });
    expect([told, started]).toEqual([failing ? [] : ["new_workspace:button"], ["new"]]);
  });

  it("opens New tab from menu with usage counting, respects watching, and preserves repository fold when agent tree is off (#3772)", async () => {
    notFoundFetch();
    const { opened, spying } = openTabSpy();
    await draw(roster([workspace("a"), workspace("b")]), TUI, true, { actions: spying });
    expect(await menuOf("b")).toEqual(["pin-workspace", "new-tab", "rename-workspace", "session-history", "close"]);
    const told: string[] = [];
    spyOn(usageCounters, "paneUse").mockImplementation((name, machineId) => { told.push(`${name}@${machineId}`); });
    await pressMenu("new-tab");
    expect([opened, told]).toEqual([[{ machineId: "local", workspaceId: "b" }], ["new_tab_by_menu@local"]]);
    await page.render(null);
    await draw(roster([workspace("a"), workspace("b")]), TUI, true, { actions: spying, watching: true });
    expect(await menuOf("b")).not.toContain("new-tab");

    await page.render(null);
    opened.length = 0;
    page.window.localStorage.setItem("ovis:worktree-group-collapsed:local:r", "1");
    await draw(roster([workspace("root", worktree(false)), workspace("child", worktree(true))]), TUI, true, { actions: spying });
    expect(await menuOf("root")).toContain("new-tab");
    await pressMenu("new-tab");
    expect([opened, page.window.localStorage.getItem("ovis:worktree-group-collapsed:local:r")]).toEqual([[{ machineId: "local", workspaceId: "root" }], "1"]);
    expect(await menuOf("root")).toContain("fold");
    expect(menuItem("fold").textContent?.trim()).toBe("Expand");
  });

  it.each([
    ["without filter", undefined],
    ["while the sidebar filter is on", { query: "a", active: true, matches: 1, machines: new Map([["local", { shown: true, matched: false, workspaces: new Set(["a"]), matchedWorkspaces: new Set(["a"]), revealedWorkspaces: new Set(["a"]), panes: new Set(["a:p"]), matchedPanes: new Set<string>() }]]) }],
  ] as const)("unfolds a workspace's saved fold when New tab with agent… runs (%s)", async (_name, filter) => {
    page.window.localStorage.setItem("ovis:sidebar-agent-tree", "true");
    page.window.localStorage.setItem("ovis:workspace-agents-folded:local", JSON.stringify(["a"]));
    notFoundFetch();
    const { opened, spying } = openTabSpy();
    await draw(roster([workspace("a"), workspace("b")]), TUI, true, { actions: spying, filter });
    await menuOf("a");
    await pressMenu("new-tab");
    expect([opened, page.window.localStorage.getItem("ovis:workspace-agents-folded:local")]).toEqual([[{ machineId: "local", workspaceId: "a" }], JSON.stringify([])]);
  });

  it("offers Collapse/Expand per row with agent tree on, and handles folded repo aria-expanded/arrows under filter (#3771, #3884)", async () => {
    page.window.localStorage.setItem("ovis:sidebar-agent-tree", "true");
    notFoundFetch();
    await draw(withAgents(roster([workspace("a"), workspace("root", worktree(false)), workspace("child", worktree(true))])), TUI, true);
    expect([(await menuOf("a")).filter((id) => id === "fold"), menuItem("fold").textContent?.trim()]).toEqual([["fold"], "Collapse"]);
    await pressMenu("fold");
    expect([page.window.localStorage.getItem("ovis:workspace-agents-folded:local"), (await menuOf("a")).filter((id) => id === "fold"), menuItem("fold").textContent?.trim()]).toEqual([JSON.stringify(["a"]), ["fold"], "Expand"]);
    await pressMenu("new-tab");
    expect([page.window.localStorage.getItem("ovis:workspace-agents-folded:local"), (await menuOf("root")).filter((id) => id === "fold")]).toEqual([JSON.stringify([]), ["fold"]]);

    await page.render(null);
    page.window.localStorage.setItem("ovis:worktree-group-collapsed:local:r", "1");
    const filter: SidebarFilter = { query: "root", active: true, matches: 1, machines: new Map([["local", { shown: true, matched: false, workspaces: new Set(["root", "child"]), matchedWorkspaces: new Set(["root"]), revealedWorkspaces: new Set<string>(), panes: new Set(["root:p", "child:p"]), matchedPanes: new Set(["root:p"]) }]]) };
    await draw(withAgents(roster([workspace("root", worktree(false)), workspace("child", worktree(true))])), TUI, false, { filter });
    expect([agentsUnder("root"), row("root").getAttribute("aria-expanded")]).toEqual([["root:p"], "true"]);
    const arrow = (key: string) => act(async () => { row("root").dispatchEvent(keyPress(key, false)); });
    await arrow("ArrowLeft");
    expect([row("root").getAttribute("aria-expanded"), agentsUnder("root")]).toEqual(["false", []]);
    await arrow("ArrowRight");
    expect([row("root").getAttribute("aria-expanded"), agentsUnder("root")]).toEqual(["true", ["root:p"]]);
  });

  const keptRoot = new Set(["root"]);
  it.each<[string, string[], SidebarFilter | undefined]>([
    ["its repository is pinned", ["local:workspace:root"], undefined],
    ["only its worktree is pinned", ["local:workspace:child"], undefined],
    ["the filter keeps it without its worktrees", [], { query: "root", active: true, matches: 1, machines: new Map([["local", { shown: true, matched: false, workspaces: keptRoot, matchedWorkspaces: keptRoot, revealedWorkspaces: keptRoot, panes: new Set(["root:p"]), matchedPanes: new Set<string>() }]]) }],
  ])("folds/unfolds a repo row's agents from menu and row when %s (#3884)", async (_name, pins, filter) => {
    page.window.localStorage.setItem("ovis:sidebar-agent-tree", "true");
    setSidebarPins(pins);
    notFoundFetch();
    await draw(withAgents(roster([workspace("root", worktree(false)), workspace("child", worktree(true))])), TUI, true, { filter });
    expect(agentsUnder("root")).toEqual(["root:p"]);
    await act(async () => { row("root").click(); });
    expect(agentsUnder("root")).toEqual([]);
    await menuOf("root");
    expect(menuItem("fold").textContent?.trim()).toBe("Expand");
    await pressMenu("fold");
    expect(agentsUnder("root")).toEqual(["root:p"]);
    await act(async () => { row("root").click(); });
    await menuOf("root");
    await pressMenu("new-tab");
    expect([agentsUnder("root"), page.window.localStorage.getItem("ovis:worktree-group-collapsed:local:r")]).toEqual([["root:p"], null]);
  });

  it.each([
    ["TUI", TUI, "Alt+ArrowUp Alt+ArrowDown", 1, ["b", "a"], ["/api/worktree/list?workspace_id=a", "/api/worktree/list?workspace_id=b"]],
    ["APP_CORE", APP_CORE, null, 0, undefined, []],
  ] as const)("handles draggable, Alt+arrow reorder, and worktree probing on %s", async (_name, offer, shortcuts, calls, order, probed) => {
    mockFetch(async (input) => { requested.push(urlOf(input)); return Response.json({ error: "not_found" }, { status: 404 }); });
    const coordinator = await draw(roster([workspace("a"), workspace("b")]), offer, true);
    const reorder = spyOn(coordinator, "reorder").mockImplementation(async () => undefined);
    expect([row("a").getAttribute("draggable"), row("a").getAttribute("aria-keyshortcuts"), requested.filter((u) => u.includes("/api/worktree/list?")).sort()])
      .toEqual(["true", shortcuts, [...probed]]);
    await act(async () => row("a").dispatchEvent(keyPress("ArrowDown", true)));
    expect(reorder).toHaveBeenCalledTimes(calls);
    if (order) expect(reorder.mock.calls[0]![2]).toEqual([...order]);
  });

  const answerFor = (url: string, refusal: { code: string; message: string } | null): Response => {
    const listing = { source: { repo_key: "r", source_checkout_path: "/test-project" }, worktrees: [{ path: "/test-project", branch: "main", is_detached: false, open_workspace_id: "a" }] };
    if (url.startsWith("/api/worktree/inventory?")) return Response.json({ entries: [{ workspace_id: "a", ...(refusal ? { error: { status: 404, ...refusal } } : { listing }) }] });
    return refusal ? Response.json({ error: refusal }, { status: 404 }) : Response.json(listing);
  };
  const askedAbout = (id: string) => requested.filter((u) => u === `/api/worktree/list?workspace_id=${id}` || u === `/api/worktree/inventory?workspace_id=${id}`).length;
  const settle = async () => { for (let turn = 0; turn < 50; turn++) await act(async () => { await Promise.resolve(); }); };

  it.each([
    ["keeps asking after a dropped connection", { code: "closed", message: "herdr closed the connection" }, true],
    ["stops asking once a folder stops being a checkout", { code: "not_git_worktree", message: "not a git worktree" }, false],
  ] as const)("worktree polling %s (#2726)", async (_name, errorBody, recovers) => {
    let refusal: { code: string; message: string } | null = null;
    mockFetch(async (input) => { const url = urlOf(input); requested.push(url); return answerFor(url, refusal); });
    jest.useFakeTimers();
    await draw(roster([workspace("a")]), TUI, true);
    await settle();
    expect(askedAbout("a")).toBe(2);
    refusal = errorBody;
    await act(async () => { jest.advanceTimersByTime(30_000); });
    await settle();
    expect(askedAbout("a")).toBe(3);
    if (recovers) {
      refusal = null;
      await act(async () => { jest.advanceTimersByTime(30_000); });
      await settle();
      expect(askedAbout("a")).toBe(4);
    } else {
      for (let poll = 0; poll < 3; poll++) { await act(async () => { jest.advanceTimersByTime(30_000); }); await settle(); }
      expect(askedAbout("a")).toBe(3);
    }
  });
});
