import { afterEach, beforeEach, expect, it, mock, spyOn } from "bun:test";
import { act, createElement, useEffect, type ComponentProps } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { stubProperties } from "../lib/test-helpers.ts";

import type { Machine } from "../../shared/machines.ts";
import type { PaneInfo, SessionSnapshot, WorkspaceInfo } from "../../shared/protocol.ts";
import type { AppActions } from "../lib/actions.ts";
import { SettingsProvider, SIDEBAR_FILTER_STORAGE_KEY } from "../lib/settings.ts";
import { useRosterState } from "../lib/useMachineRoster.ts";
import { installOtherPcs, OtherPcs, useAccountOtherPcs, type OtherPcEvents } from "../lib/relay/otherPcs.ts";
import { ACCOUNT_PCS_CHANGED_EVENT } from "../lib/account/myPcs.ts";
import { ACCOUNT_SESSION_EVENT } from "../lib/account/store.ts";
import { MachineSidebar } from "./MachineSidebar.tsx";

const actions = new Proxy({}, { get: () => () => {} }) as AppActions;
const activity = { seqs: () => new Map<string, number>(), status: (_machineId: string, pane: { agent_status?: PaneInfo["agent_status"] }) => pane.agent_status };
const workspace = (id: string): WorkspaceInfo =>
  ({ workspace_id: id, label: id, active_tab_id: `${id}:t1`, number: 1, tab_count: 1, pane_count: 1, focused: false, agent_status: "idle", worktree: null });
const pane = (id: string, workspaceId: string, extra: Partial<PaneInfo> = {}): PaneInfo =>
  ({ pane_id: id, workspace_id: workspaceId, tab_id: `${workspaceId}:t1`, terminal_id: `${id}:term`, revision: 1, focused: false, agent_status: "idle", ...extra });
const snapshotOf = (workspaces: string[], panes: PaneInfo[]): SessionSnapshot => ({
  protocol: 22, version: "test", layouts: [], agents: [],
  workspaces: workspaces.map(workspace),
  tabs: workspaces.map((id) => ({ tab_id: `${id}:t1`, workspace_id: id, label: "1", number: 1, pane_count: 1, focused: false, agent_status: "idle" })),
  panes,
});
const pc = (id: string, kind: Machine["kind"], name: string, snapshot: SessionSnapshot, state: Machine["state"] = "connected"): Machine =>
  ({ id, kind, name, enabled: true, state, snapshot, error: null, action_required: null, remote_ovis: null }) as unknown as Machine;

const desk = pc("local", "local", "Desk", snapshotOf(["api", "web"], [
  pane("api:claude", "api", { agent: "claude", title: "fix login", agent_status: "working" }),
  pane("web:pi", "web", { agent: "pi", title: "styles" }),
]));
const lab = pc("lab", "ssh", "Lab", snapshotOf(["docs"], [pane("docs:codex", "docs", { agent: "codex", title: "review", agent_status: "working" })]));
const desktopPcId = "a".repeat(32);

let page: Page;

beforeEach(() => {
  page = openPage();
  stubProperties(page.window.navigator, { platform: "Linux", userAgent: "test" });
  stubProperties(page.window, { innerWidth: 1280, innerHeight: 800, requestAnimationFrame: (run: FrameRequestCallback) => { run(0); return 1; }, cancelAnimationFrame: () => {} });
  page.mirrorGlobals(["localStorage", "HTMLElement"]);
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => Response.json({ error: "not a repository" }, { status: 404 }), { preconnect: globalThis.fetch.preconnect }));
});

afterEach(async () => { installOtherPcs(null); mock.restore(); await page.close(); });

type SidebarProps = ComponentProps<typeof MachineSidebar>;
const baseProps = (machines: Machine[], over: Partial<SidebarProps> = {}): SidebarProps => ({
  machines, selectedMachineId: "local", selectedPaneId: null, activity, actions,
  onSelect: () => {}, onNew: () => {}, onSetup: () => {}, onUsageLogin: () => {}, ...over,
});
const mount = (machines: Machine[], over: Partial<SidebarProps> = {}) => page.render(createElement(SettingsProvider, null, createElement(MachineSidebar, baseProps(machines, over))));
const mountWithRoster = (initial: Machine[], { desktop = false, ...over }: Partial<SidebarProps> & { desktop?: boolean } = {}) => {
  function Shell() {
    const { machines, setMachines } = useRosterState(desktop);
    useEffect(() => { setMachines(initial); }, [setMachines]);
    return createElement(MachineSidebar, baseProps(machines, over));
  }
  return page.render(createElement(SettingsProvider, null, createElement(Shell)));
};
const holdDesktopLinks = (value: Partial<NonNullable<SidebarProps["desktopKeyPcs"]>> = {}) => ({
  pcs: [{ server_id: desktopPcId, name: "Studio" }], status: new Map(), recheck: () => {}, signInAgain: null, ...value,
});
const makeOtherPcs = (over: Partial<ConstructorParameters<typeof OtherPcs>[0]> = {}) => new OtherPcs({
  open: async () => { throw new Error("not in this test"); }, events: () => () => {}, hidden: () => false,
  onVisibility: () => () => {}, setTimeout: () => () => {}, storage: null, foldKey: (id) => id, ...over,
});

it("uses a foldable driving group for an own-window PC and routes + to the matching PC for driving devices only", async () => {
  const studio: Machine = { ...pc("studio", "relay", "Studio", snapshotOf(["studio-ws"], [pane("studio:term", "studio-ws")])), view_only: true, own_window_drives: true, server_id: desktopPcId };
  await mountWithRoster([desk, studio], { desktop: true, desktopKeyPcs: holdDesktopLinks() });
  const group = page.one('section[aria-label="PC Studio"]');
  const title = page.one<HTMLButtonElement>('button[aria-label="Collapse Studio"]');
  expect([group.textContent?.includes("View only"), page.container.querySelector(`a[href="/s/${desktopPcId}/"]`), title.getAttribute("aria-expanded"), group.querySelector('li[data-workspace="studio-ws"]') !== null, page.container.querySelector(".machine-add-pc")])
    .toEqual([false, null, "true", true, null]);
  await act(async () => { title.click(); });
  expect([title.getAttribute("aria-expanded"), group.querySelector('li[data-workspace="studio-ws"]')]).toEqual(["false", null]);

  const asked: string[] = [];
  await mount([desk, lab], { watching: false, onNew: (id) => { asked.push(id); } });
  expect(page.container.querySelectorAll("button.machine-new").length).toBe(2);
  await act(async () => { page.one<HTMLButtonElement>('section[aria-label="PC Lab"] button[aria-label="New workspace · Lab"]').click(); });
  expect(asked).toEqual(["lab"]);
  await mount([desk, lab], { watching: true });
  expect(page.container.querySelector("button.machine-new")).toBeNull();
});

it("lists another PC of the hosted app as a folded tree whose + connects it and opens New workspace there", async () => {
  const laptopId = "b".repeat(32);
  const opened: string[] = [], asked: string[] = [];
  let events: OtherPcEvents | undefined;
  const others = makeOtherPcs({
    open: async (serverId) => {
      opened.push(serverId);
      return { kind: "relay", route: "relay", fetch: async () => Response.json({}), openSocket: () => ({}) as never, openEventSource: () => ({}) as never, resourceUrl: (p: string) => p, close: () => {} };
    },
    events: (_m, _t, told) => { events = told; return () => {}; },
  });
  installOtherPcs(others);
  others.setCandidates([{ server_id: laptopId, name: "Laptop", relay: "wss://relay.ovis.sh" }]);
  await mountWithRoster([desk], { onNew: (id) => { asked.push(id); } });
  const group = page.one('section[aria-label="PC Laptop"]');
  expect([page.one('button[aria-label="Expand Laptop"]').getAttribute("aria-expanded"), group.querySelector(".machine-dot"), group.classList.contains("is-offline"), opened]).toEqual(["false", null, false, []]);
  await act(async () => { page.one<HTMLButtonElement>('button[aria-label="New workspace · Laptop"]').click(); });
  expect([opened, asked]).toEqual([[laptopId], []]);
  await act(async () => {
    events!.live(true);
    events!.machines([pc("local", "local", "Laptop", snapshotOf(["laptop-ws"], [pane("laptop:term", "laptop-ws")]))]);
  });
  expect([asked, page.container.querySelector(`a[href="/s/${laptopId}/"]`), group.querySelector('li[data-workspace="laptop-ws"]') !== null]).toEqual([[`shell-pc-${laptopId}`], null, true]);
});

it("lists account PCs without local pairing on a hosted PC page: open as folded tree, off in off fold, Add PC at end", async () => {
  const [hereId, deskId, cursorA, cursorB, winId] = ["c", "d", "e", "f", "0"].map((d) => d.repeat(32)) as [string, string, string, string, string];
  const meta = page.window.document.createElement("meta");
  meta.setAttribute("name", "ovis-shell");
  meta.setAttribute("content", "relay");
  page.window.document.head.append(meta);
  page.window.history.replaceState(null, "", `/s/${hereId}/`);
  const opened: string[] = [];
  const others = makeOtherPcs({
    open: async (serverId) => { opened.push(serverId); throw new Error("not in this test"); },
    account: {
      rows: () => [
        { server_id: deskId, name: "Desk", relay: "wss://relay.ovis.sh", open: true, off: false },
        { server_id: cursorA, name: "cursor", relay: "wss://relay.ovis.sh", open: true, off: true },
        { server_id: cursorB, name: "cursor", relay: "wss://relay.ovis.sh", open: false, off: true },
        { server_id: winId, name: "DESKTOP-K8DAINV", relay: "wss://relay.ovis.sh", open: false, off: true },
      ],
      read: async () => {},
    },
  });
  installOtherPcs(others);
  spyOn(console, "warn").mockImplementation(() => {});
  const laptop = pc("local", "local", "Laptop", snapshotOf(["laptop-ws"], [pane("laptop:term", "laptop-ws")]));
  const read = new Promise<void>((resolve) => { const stop = others.subscribe(() => { stop(); resolve(); }); });
  await mountWithRoster([laptop]);
  await act(async () => { await read; });
  expect([page.one('section[aria-label="PC Laptop"]').classList.contains("is-headerless"), page.one('section[aria-label="PC Desk"]').classList.contains("is-offline"), page.container.querySelector(`a[href="/s/${deskId}/"]`), opened])
    .toEqual([false, false, null, []]);
  const summary = page.one<HTMLButtonElement>(".machine-list .machine-offline-toggle");
  const offRows = [cursorA, cursorB, winId].map((id) => page.one(`a[href="/s/${id}/"]`).closest<HTMLElement>(".shell-pc")!);
  const tails = offRows.slice(0, 2).map((r) => r.querySelector(".machine-kind")?.textContent);
  const add = page.one<HTMLButtonElement>(".machine-list > button.machine-add-pc");
  expect([
    summary.textContent, summary.getAttribute("aria-expanded"),
    offRows.every((r) => r.closest("[hidden]") !== null),
    offRows.map((r) => r.querySelector(".visually-hidden")?.textContent),
    page.container.querySelector(".shell-pc-check, .shell-pc-off"),
    tails[0] !== tails[1], tails.every((t) => t?.startsWith("· ")),
    add.textContent, add.previousElementSibling?.querySelector(".shell-pcs") !== null,
  ]).toEqual(["3 PCs off", "false", true, ["Off", "Off", "Off"], null, true, true, "Add PC", true]);
});

it("re-reads account PCs on show, account/session events, blur/focus, background visibility, and initial unfocused focus", async () => {
  let reads = 0;
  const others = makeOtherPcs({ account: { rows: () => [], read: async () => { reads += 1; } } });
  stubProperties(page.window.document, { hasFocus: () => true });
  function Probe({ shown }: { shown: boolean }) { useAccountOtherPcs(others, shown); return null; }
  await page.render(createElement(Probe, { shown: false }));
  await page.render(createElement(Probe, { shown: false }));
  expect(reads).toBe(1);
  await page.render(createElement(Probe, { shown: true }));
  expect(reads).toBe(2);
  for (const [ev, expected] of [[ACCOUNT_PCS_CHANGED_EVENT, 3], [ACCOUNT_SESSION_EVENT, 4], ["focus", 4]] as const) {
    await act(async () => { page.window.dispatchEvent(new page.window.Event(ev)); });
    expect(reads).toBe(expected);
  }
  await act(async () => { page.window.dispatchEvent(new page.window.Event("blur")); page.window.dispatchEvent(new page.window.Event("focus")); });
  expect(reads).toBe(5);

  for (const [initialState, focused, trigger] of [["hidden", true, "visibilitychange"], ["visible", false, "focus"]] as const) {
    await page.render(null);
    reads = 0;
    let state: DocumentVisibilityState = initialState;
    stubProperties(page.window.document, { get visibilityState() { return state; }, hasFocus: () => focused });
    await page.render(createElement(Probe, { shown: false }));
    expect(reads).toBe(1);
    state = "visible";
    const target = trigger === "visibilitychange" ? page.window.document : page.window;
    await act(async () => { target.dispatchEvent(new page.window.Event(trigger)); });
    expect(reads).toBe(2);
  }
});

it("folds unreachable groups and off links together, supports Check again, and reveals/re-folds matches under filter", async () => {
  const checked: string[] = [];
  const unreachable: Machine = { ...lab, state: "reconnecting", error: "ssh: connect to host lab port 22: No route to host" };
  await mount([desk, unreachable], {
    desktopKeyPcs: holdDesktopLinks({ status: new Map([[desktopPcId, { kind: "offline", reason: "pc" }]]), recheck: (id) => { checked.push(id); } }),
  });
  const summary = page.one<HTMLButtonElement>('.machine-list .machine-offline-toggle[aria-expanded="false"]');
  const group = page.one('section[aria-label="PC Lab"]');
  const link = page.one(`a[href="/s/${desktopPcId}/"]`);
  expect([summary.textContent, group.hidden, link.closest("[hidden]") !== null, summary.parentElement?.nextElementSibling]).toEqual(["2 PCs off", true, true, group]);
  await act(async () => { summary.click(); });
  expect([summary.getAttribute("aria-expanded"), group.hidden, link.closest("[hidden]")]).toEqual(["true", false, null]);
  const check = page.one<HTMLButtonElement>(".shell-pc-check");
  expect(check.textContent).toBe("Check again");
  await act(async () => { check.click(); });
  expect(checked).toEqual([desktopPcId]);

  await page.render(null);
  const nas: Machine = { ...pc("nas", "relay", "NAS", snapshotOf(["media"], [])), state: "reconnecting", error: "The PC did not answer through the relay" };
  page.window.localStorage.setItem(SIDEBAR_FILTER_STORAGE_KEY, "true");
  await mount([desk, nas]);
  const nasGroup = page.one('section[aria-label="PC NAS"]');
  expect(nasGroup.hidden).toBe(true);
  const field = page.one<HTMLInputElement>(".sidebar-filter-input");
  await page.type(field, "NAS");
  expect([nasGroup.hidden, page.one(".machine-offline-toggle").getAttribute("aria-expanded")]).toEqual([false, "true"]);
  await page.type(field, "");
  expect(nasGroup.hidden).toBe(true);
});

it("navigates shown rows with ArrowDown/Up across PCs and Agents, skips off-PC agents, ignores modifiers or non-rows, and steps through tree agents when the Agents list is hidden", async () => {
  stubProperties(page.window.Element.prototype, {
    getClientRects(this: Element) { return this.closest("[hidden]") === null ? [new page.window.DOMRect(0, 0, 200, 24)] : []; },
  });
  const workspaceRow = (id: string) => page.one(`li[data-workspace="${id}"] .workspace-select`);
  const focused = (): string | null => {
    const r = document.activeElement;
    return r?.closest("li[data-pane]")?.getAttribute("data-pane") ?? r?.closest("li[data-workspace]")?.getAttribute("data-workspace") ?? r?.className ?? null;
  };
  const press = async (key: string, modifiers: Pick<KeyboardEventInit, "altKey" | "ctrlKey" | "metaKey" | "shiftKey"> = {}) => {
    let taken = false;
    await act(async () => { taken = !document.activeElement!.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...modifiers })); });
    return taken;
  };
  const step = async (key: "ArrowDown" | "ArrowUp", count: number) => {
    const out: (string | null)[] = [];
    for (let i = 0; i < count; i++) { expect(await press(key)).toBe(true); out.push(focused()); }
    return out;
  };

  await mount([desk, lab]);
  await act(async () => workspaceRow("api").focus());
  expect(await step("ArrowDown", 4)).toEqual(["web", "docs", "api:claude", "docs:codex"]);
  expect([await press("ArrowDown"), focused()]).toEqual([false, "docs:codex"]);
  expect(await step("ArrowUp", 4)).toEqual(["api:claude", "docs", "web", "api"]);
  expect([await press("ArrowUp"), focused()]).toEqual([false, "api"]);

  await act(async () => workspaceRow("web").focus());
  for (const modifier of ["altKey", "ctrlKey", "metaKey", "shiftKey"] as const) {
    for (const key of ["ArrowDown", "ArrowUp"]) {
      await press(key, { [modifier]: true });
      expect([modifier, key, focused()]).toEqual([modifier, key, "web"]);
    }
  }
  const manage = page.one('section[aria-label="PC Lab"] button.machine-menu-reader');
  await act(async () => manage.focus());
  expect([await press("ArrowDown"), await press("ArrowUp"), document.activeElement]).toEqual([false, false, manage]);

  await page.render(null);
  const nas = pc("nas", "relay", "NAS", snapshotOf(["media"], [pane("media:opencode", "media", { agent: "opencode", title: "sync" })]));
  page.window.localStorage.setItem("ovis:agents-resting-open", "1");
  await mount([desk, { ...lab, state: "reconnecting" }, nas]);
  expect([...page.container.querySelectorAll("li[data-pane]:not([hidden])")].map((r) => [r.getAttribute("data-pane"), r.querySelector(".agent-select")!.hasAttribute("disabled")]))
    .toEqual([["api:claude", false], ["web:pi", false], ["docs:codex", true], ["media:opencode", false]]);
  await act(async () => page.one<HTMLElement>('li[data-pane="web:pi"] .agent-select').focus());
  expect([await press("ArrowDown"), focused(), await press("ArrowUp"), focused()]).toEqual([true, "media:opencode", true, "web:pi"]);

  await page.render(null);
  page.window.localStorage.removeItem("ovis:agents-resting-open");
  page.window.localStorage.setItem("ovis:sidebar-agent-tree", "true");
  page.window.localStorage.setItem("ovis:sidebar-hide-agents-list", "true");
  await mount([desk]);
  await act(async () => workspaceRow("api").focus());
  const row = () => document.activeElement?.closest("li[data-agent-pane]")?.getAttribute("data-agent-pane") ?? focused();
  const down: (string | null)[] = [];
  for (let i = 0; i < 3; i++) {
    expect(await press("ArrowDown")).toBe(true);
    down.push(row());
  }
  expect(down).toEqual(["api:claude", "web", "web:pi"]);
  expect(await press("ArrowUp")).toBe(true);
  expect(row()).toBe("web");
});
