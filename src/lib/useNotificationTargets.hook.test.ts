import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, createElement, useRef, useState } from "react";
import type { Machine } from "../../shared/machines.ts";
import type { AppLink, LinkNote } from "./deepLink.ts";
import { linkTarget, type NotificationTarget } from "./notificationTarget.ts";
import { openPage, type Page } from "./page.fixture.ts";
import { getTransport, setTransport } from "./transport.ts";
import { useNotificationTargets, useSelectTarget } from "./useSelection.ts";

describe("a desktop link's landing", () => {
  let page: Page;
  let take: (target: NotificationTarget) => void;
  let pending: { current: AppLink | null };
  let selected: [string, string | null, string | undefined][];
  let waits: number;
  let landings: number;

  const roster = [{
    id: "local", state: "connected",
    snapshot: {
      workspaces: [{ workspace_id: "3", label: "alpha", active_tab_id: "3:1" }, { workspace_id: "4", label: "beta", active_tab_id: "4:1" }],
      panes: [{ pane_id: "t1", workspace_id: "3", focused: true }, { pane_id: "t3", workspace_id: "4", focused: true }],
      layouts: [],
    },
  }] as unknown as Machine[];

  beforeEach(() => { page = openPage(); selected = []; waits = 0; landings = 0; });
  afterEach(async () => { await page.close(); });

  async function mount(machines: Machine[]): Promise<void> {
    function Probe() {
      const machinesRef = useRef(machines), pendingLink = useRef<AppLink | null>(null), pendingFile = useRef<string | null>(null);
      pending = pendingLink;
      const selectionHint = useRef(null), linkSince = useRef(0), rosterSeq = useRef(0);
      const [, setLinkLanded] = useState(true), [, setLinkTick] = useState(0);
      const selectTargetRef = useRef((machineId: string, paneId: string | null, view?: string) => { selected.push([machineId, paneId, view]); pendingLink.current = null; });
      take = useNotificationTargets({
        machinesRef, selectTargetRef, selectionHint, pendingLink, pendingFile, setLinkLanded, linkSince, rosterSeq, setLinkTick,
        load: async () => {}, onLinkWait: () => { waits += 1; }, onLanding: () => { landings += 1; },
      } as Parameters<typeof useNotificationTargets>[0]).takeNotificationTarget;
      return null;
    }
    await page.render(createElement(Probe));
  }

  it.each([
    ["listed pane in link workspace", roster, "?ws=4-beta&pane=t3&view=terminal", [["local", "t3", "terminal"]], null, 0],
    ["pane in another workspace waits", roster, "?ws=3&pane=t3&view=terminal", [["local", null, undefined]], { machine: "local", workspace: "3", pane: "t3" }, 1],
    ["before roster arrives waits", [], "?ws=4-beta&pane=t3", [["local", null, undefined]], { workspace: "4", workspaceSlug: "beta", pane: "t3" }, 1],
    ["offline cached roster waits", [{ ...roster[0]!, state: "disconnected" }] as Machine[], "?ws=4-beta&pane=t3", [["local", null, undefined]], { workspace: "4", workspaceSlug: "beta", pane: "t3" }, 1],
  ] as const)("%s", async (_name, machines, query, wantSelected, wantPending, wantWaits) => {
    await mount(machines as Machine[]);
    await act(async () => { take(linkTarget(query)!); });
    expect([selected, waits]).toEqual([wantSelected as unknown as typeof selected, wantWaits]);
    if (wantPending === null) expect(pending.current).toBeNull();
    else expect(pending.current).toMatchObject(wantPending);
  });

  it("takes a link to the same pane id under another slug as a new place, and the same link once", async () => {
    await mount([]);
    await act(async () => { take(linkTarget("?ws=3-alpha&pane=t3")!); });
    await act(async () => { take(linkTarget("?ws=3-alpha&pane=t3")!); });
    expect(selected).toHaveLength(1);
    await act(async () => { take(linkTarget("?ws=3-beta&pane=t3")!); });
    expect([selected.length, pending.current?.workspaceSlug]).toEqual([2, "beta"]);
  });

  it("has what lies over the pane give way to a link that waits, once though the link comes again (#3971)", async () => {
    await mount(roster);
    await act(async () => { take(linkTarget("?ws=3&pane=t3&view=terminal")!); });
    await act(async () => { take(linkTarget("?ws=3&pane=t3&view=terminal")!); });
    expect([waits, landings]).toEqual([1, 1]);
  });

  it("lands a tapped notification as before: a listed pane by its id", async () => {
    await mount(roster);
    await act(async () => { take({ machine_id: "local", pane_id: "t3", view: "chat", workspace_id: "3" }); });
    expect([selected, waits]).toEqual([[["local", "t3", "chat"]], 0]);
  });
});

describe("a desktop link to a pane the cached roster lacks", () => {
  const transport = getTransport();
  let page: Page;
  let take: (target: NotificationTarget) => void;
  let pick: (machineId: string, paneId: string | null) => void;
  let shown: { pane: string | null; note: LinkNote | "copied" | null };
  let misses: number;
  let reads: number;
  let landed: Promise<void>;

  const gamma = "ovis-367b423f-b9d6-4055-8a21-95d49868783e";
  const snapshot = {
    workspaces: [{ workspace_id: "3", label: "alpha", active_tab_id: "3:1" }, { workspace_id: "4", label: "beta", active_tab_id: "4:1" }, { workspace_id: gamma, label: "gamma", active_tab_id: `${gamma}:1` }],
    panes: [{ pane_id: "t1", workspace_id: "3", focused: false }, { pane_id: "t2", workspace_id: "3", focused: true }, { pane_id: "t4", workspace_id: "4", focused: true }, { pane_id: "t5", workspace_id: gamma, focused: true }],
    layouts: [], focused_pane_id: "t4",
  };
  const machines = [{ id: "local", name: "This PC", kind: "local", enabled: true, state: "connected", error: null, snapshot }] as unknown as Machine[];

  const answer = (read: "roster" | "fails"): void => {
    setTransport({ ...transport, async fetch() { reads += 1; if (read === "fails") throw new TypeError("network error"); return Response.json({ snapshot }); } });
  };

  beforeEach(() => { page = openPage(); misses = 0; reads = 0; });
  afterEach(async () => { await page.close(); setTransport(transport); });

  async function mount(): Promise<void> {
    const settled = Promise.withResolvers<void>();
    landed = settled.promise;
    let waiting = false;
    const noop = () => {};
    function Probe() {
      const [selectedMachineId, setSelectedMachineId] = useState("local");
      const [selectedPaneId, setSelectedPaneId] = useState<string | null>("t1");
      const [headerNote, setHeaderNote] = useState<LinkNote | "copied" | null>(null);
      const [linkTick, setLinkTick] = useState(0);
      const [, setLinkLandedState] = useState(true);
      const setLinkLanded = (value: boolean) => { setLinkLandedState(value); if (!value) waiting = true; else if (waiting) settled.resolve(); };
      const machinesRef = useRef(machines), pendingLink = useRef<AppLink | null>(null), pendingFile = useRef<string | null>(null);
      const selectionHint = useRef(null), linkSince = useRef(0), rosterSeq = useRef(0), selectionSince = useRef(0), movingPanes = useRef(new Set<string>());
      const selectedMachine = machines.find((m) => m.id === selectedMachineId);
      const { selectTargetRef, selectTarget } = useSelectTarget({
        selectedMachineId, setConnected: noop, setConnectedBefore: noop, setSelectedMachineId, setSelectedPaneId, setAutoSelected: noop,
        setDrawerOpen: noop, setOutputStopped: noop, setNotificationViewTarget: noop, setTerminalPeek: noop, pendingLink, pendingFile,
        setLinkLanded, selectionHint, selectionSince, rosterSeq, snapshot: selectedMachine?.snapshot ?? null, selectedMachine, selectedPaneId,
        setHeaderNote, linkTick, movingPanes, onLinkMiss: () => { misses += 1; },
      } as Parameters<typeof useSelectTarget>[0]);
      take = useNotificationTargets({
        machinesRef, selectTargetRef, selectionHint, pendingLink, pendingFile, setLinkLanded, linkSince, rosterSeq, setLinkTick, load: async () => {},
      } as Parameters<typeof useNotificationTargets>[0]).takeNotificationTarget;
      pick = selectTarget;
      shown = { pane: selectedPaneId, note: headerNote };
      return null;
    }
    await page.render(createElement(Probe));
  }

  async function open(query: string): Promise<void> {
    await act(async () => { take(linkTarget(query)!); });
    await act(async () => { await landed; });
  }

  it.each([
    ["fails -> fallback silently", "fails", "?ws=9-gone&pane=t99", true, { pane: "t4", note: null }, 0, true],
    ["fails -> workspace silently", "fails", "?ws=3-alpha&pane=t99", true, { pane: "t2", note: null }, 0, true],
    ["roster -> workspace-closed", "roster", "?ws=9-gone&pane=t99", true, { pane: "t4", note: "workspace-closed" }, 1, true],
    ["roster -> hyphenated id with slug", "roster", `?ws=${gamma}-gamma&pane=t99`, true, { pane: "t5", note: "pane-closed" }, 1, true],
    ["roster -> hyphenated id without slug", "roster", `?ws=${gamma}&pane=t99`, true, { pane: "t5", note: "pane-closed" }, 1, true],
    ["roster -> renamed hyphenated workspace live pane", "roster", `?ws=${gamma}-alpha&pane=t5`, false, { pane: "t5", note: null }, 0, false],
    ["roster -> unknown hyphenated id", "roster", "?ws=ovis-00000000-0000-4000-8000-000000000000-gone&pane=t99", true, { pane: "t4", note: "workspace-closed" }, 1, true],
    ["listed pane skips fetch", "fails", "?ws=3-alpha&pane=t2", false, { pane: "t2", note: null }, 0, false],
  ] as const)("%s", async (_name, mode, query, waitLanded, wantShown, wantMisses, wantRead) => {
    answer(mode);
    await mount();
    if (waitLanded) await open(query); else await act(async () => { take(linkTarget(query)!); });
    expect([shown, misses, reads > 0]).toEqual([wantShown, wantMisses, wantRead]);
  });

  it.each([
    ["same link again on failed read", "fails", () => linkTarget(`?ws=${gamma}-gamma&pane=t99`)!, { pane: "t5", note: "pane-closed" }, true],
    ["listed link selects another pane", "roster", () => linkTarget("?ws=3-alpha&pane=t2")!, { pane: "t2", note: "pane-closed" }, false],
    ["tapped notification second delivery fails", "fails", () => ({ machine_id: "local", pane_id: "t99", view: "chat" as const, workspace_id: gamma }), { note: "pane-closed" }, false],
    ["tapped notification listed pane", "roster", () => ({ machine_id: "local", pane_id: "t2", view: "chat" as const, workspace_id: "3" }), { pane: "t2", note: "pane-closed" }, false],
  ] as const)("keeps a landing's note through %s", async (_name, secondMode, secondTarget, wantShown, expectRead) => {
    answer("roster");
    await mount();
    await open(`?ws=${gamma}-gamma&pane=t99`);
    expect(shown).toEqual({ pane: "t5", note: "pane-closed" });
    const asked = reads;
    answer(secondMode);
    await act(async () => { take(secondTarget()); });
    expect(shown).toMatchObject(wantShown);
    if (expectRead) expect(reads).toBeGreaterThan(asked);
  });

  it("keeps a landing's note when the user picks the pane already shown, and takes it away when they pick another", async () => {
    answer("roster");
    await mount();
    await open(`?ws=${gamma}-gamma&pane=t99`);
    expect(shown).toEqual({ pane: "t5", note: "pane-closed" });
    await act(async () => { pick("local", "t5"); });
    expect(shown).toEqual({ pane: "t5", note: "pane-closed" });
    await act(async () => { pick("local", "t2"); });
    expect(shown).toEqual({ pane: "t2", note: null });
  });
});
