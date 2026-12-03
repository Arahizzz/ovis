import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { act, createElement, useLayoutEffect, useState, type RefObject } from "react";
import type { Machine } from "../../shared/machines.ts";
import type { HerdrPane, HerdrWorkspace } from "../../shared/protocol.ts";
import { linksSomewhere, readLink, type AppLink, type CreateDraft } from "./deepLink.ts";
import { pageStartsInInbox, useInboxMode, type InboxMode } from "./inboxMode.ts";
import { openPage, type Page } from "./page.fixture.ts";
import type { SelectionMark } from "./selectionMark.ts";
import * as settingsHistory from "./settingsHistory.ts";
import * as sheetHistory from "./sheetHistory.ts";
import { useAddressBar } from "./useAddressBar.ts";
import { INBOX_FROM_KEY, useInbox } from "./useInbox.ts";

const loaded = { settings: { ...settingsHistory }, sheet: { ...sheetHistory } };
beforeAll(() => {
  mock.module("./settingsHistory.ts", () => ({ ...loaded.settings, settingsSteppedOff: () => false }));
  mock.module("./sheetHistory.ts", () => ({ ...loaded.sheet, sheetSteppedOff: () => false }));
});
afterAll(() => { mock.module("./settingsHistory.ts", () => loaded.settings); mock.module("./sheetHistory.ts", () => loaded.sheet); });

type Params = Parameters<typeof useAddressBar>[0];
type Snapshot = NonNullable<Machine["snapshot"]>;

const P1 = "?ws=w1-api&pane=p1&view=chat", P2 = "?ws=w2-docs&pane=p2&view=chat", LIST = "?app=inbox";
const thread = (pane: string) => `${LIST}&${pane.slice(1)}`;
const snapshot = {
  workspaces: [{ workspace_id: "w1", label: "api" }, { workspace_id: "w2", label: "docs" }],
  panes: [{ pane_id: "p1", workspace_id: "w1", focused: true }, { pane_id: "p2", workspace_id: "w2", focused: false }],
  layouts: [],
} as unknown as Snapshot;

describe("the inbox mode in the history", () => {
  let page: Page, paneId: string | null, shell: { mode: InboxMode; inbox: ReturnType<typeof useInbox> };
  let entries: Array<{ state: object | null; url: URL }>, index: number, draw: () => void, setting: boolean, navigation: string | undefined;
  const refs = {
    selection: { current: { machineId: "local", paneId: null, generation: 0 } as SelectionMark },
    machines: { current: [] as Machine[] },
    selectTarget: { current: (_m: string, _p: string | null): void => {} },
    pendingFile: { current: null as string | null }, pendingLink: { current: null as AppLink | null }, pendingCreate: { current: null as CreateDraft | null },
    newSessionPending: { current: false }, linkSince: { current: 0 }, rosterSeq: { current: 0 }, drawerOpen: { current: false } as RefObject<boolean>,
  };

  function Probe({ link }: { link: AppLink | null }) {
    const [, setRev] = useState(0);
    draw = () => setRev((r) => r + 1);
    const mode = useInboxMode({ startsIn: () => pageStartsInInbox(setting, true, link) });
    const inbox = useInbox({ on: mode.on, initialLink: link, drawerOpenRef: refs.drawerOpen });
    shell = { mode, inbox };
    const machine = { id: "local", name: "workstation", kind: "local", enabled: true, state: "connected", error: null, snapshot } as Machine;
    const pane = snapshot.panes.find((c) => c.pane_id === paneId) as HerdrPane;
    refs.machines.current = [machine];
    useLayoutEffect(() => { refs.selection.current = { machineId: "local", paneId, generation: 0 }; }, [paneId]);
    useAddressBar({
      inbox, mode: { on: mode.on, lands: mode.at }, newSessionOpen: false, newSessionMachineId: "local", newFields: null, sidebarCollapsed: false,
      snapshot, selectedPaneId: paneId, selectedPane: pane, selectedWorkspace: snapshot.workspaces.find((w) => w.workspace_id === pane?.workspace_id) as HerdrWorkspace,
      selectedMachineId: "local", selectedMachine: machine, machines: refs.machines.current, machinesRef: refs.machines,
      viewing: null, leaveFile: () => false, restoreFile: () => {}, fileFromPop: () => 0, forgetLeftFiles: () => {}, openFile: () => {},
      locked: false, linkLanded: true, view: "chat", wideScreen: true, autoSelected: false, newTab: null,
      settingsOpen: false, settingsPage: null, settingsLinkPage: null, settingsLinkSection: null,
      pendingFile: refs.pendingFile, pendingLink: refs.pendingLink, pendingCreate: refs.pendingCreate, newSessionPending: refs.newSessionPending, linkSince: refs.linkSince, rosterSeq: refs.rosterSeq,
      selectTargetRef: refs.selectTarget, selectionRef: refs.selection, setLinkLanded: () => {}, setHeaderNote: () => {}, setNewSessionOpen: () => {},
    } as unknown as Params);
    return null;
  }

  beforeEach(() => {
    page = openPage("http://localhost:7317/"); setting = false; navigation = "navigate";
    refs.selectTarget.current = (_m, picked) => { if (picked !== null) { paneId = picked; shell.inbox.leave(); draw(); } };
    const write = (method: "pushState" | "replaceState") => (state: object | null, _u: string, url?: string): void => {
      const entry = { state, url: url === undefined ? entries[index]!.url : new URL(url, entries[index]!.url) };
      if (method === "pushState") { entries.splice(index + 1); entries.push(entry); index += 1; } else entries[index] = entry;
      page.window.happyDOM.setURL(entry.url.href);
    };
    const go = (steps: number): void => {
      index += steps;
      page.window.happyDOM.setURL(entries[index]!.url.href);
      page.window.dispatchEvent(new page.window.PopStateEvent("popstate", { state: entries[index]!.state }));
    };
    Object.defineProperty(page.window.performance, "getEntriesByType", { configurable: true, value: (k: string) => k === "navigation" && navigation !== undefined ? [{ type: navigation }] : [] });
    Object.defineProperties(page.window.history, Object.getOwnPropertyDescriptors({ get state() { return entries[index]!.state; }, pushState: write("pushState"), replaceState: write("replaceState"), go, back: () => go(-1) }));
  });
  afterEach(async () => { await page.close(); });

  async function open(addrs: string[], selected: string | null, state: object | null = null): Promise<void> {
    entries = addrs.map((search) => ({ state: null, url: new URL(`http://localhost:7317/${search}`) }));
    index = entries.length - 1; entries[index]!.state = state; paneId = selected;
    const search = entries[index]!.url.search;
    page.window.happyDOM.setURL(entries[index]!.url.href);
    await page.render(createElement(Probe, { link: linksSomewhere(search) ? readLink(search) : null }));
  }
  const addresses = () => entries.map((e) => e.url.search);
  const at = () => entries[index]!.url.search;
  const screen = () => `${!shell.mode.on ? "app" : shell.inbox.shown ? "list" : "thread"}:${paneId}`;
  const enter = () => act(async () => { shell.mode.enter(); shell.inbox.show(); });
  const leave = () => act(async () => { shell.mode.leave(); });
  const openRow = (p: string) => act(async () => { refs.selectTarget.current("local", p); });
  const go = (n: number) => act(async () => { window.history.go(n); });
  const inboxBack = () => act(async () => { shell.inbox.back(); });

  it("handles enter, row replacement with list floor, leave from list/thread, and Back/Forward roundtrips", async () => {
    await open([P1], "p1"); expect(screen()).toBe("app:p1");
    await enter(); expect([screen(), addresses()]).toEqual(["list:p1", [P1, LIST]]);
    await go(-1); expect([screen(), addresses()]).toEqual(["app:p1", [P1, LIST]]);
    await go(1); expect(screen()).toBe("list:p1");

    await openRow("p2");
    expect([screen(), addresses(), (entries[2]!.state as Record<string, unknown>)[INBOX_FROM_KEY]]).toEqual(["thread:p2", [P1, LIST, thread(P2)], true]);
    await openRow("p1");
    expect([screen(), addresses(), (entries[2]!.state as Record<string, unknown>)[INBOX_FROM_KEY]]).toEqual(["thread:p1", [P1, LIST, thread(P1)], true]);
    await go(-1); expect([screen(), at()]).toEqual(["list:p1", LIST]);
    await go(-1); expect(screen()).toBe("app:p1");
    await go(1); expect(screen()).toBe("list:p1");
    await go(1); expect([screen(), addresses()]).toEqual(["thread:p1", [P1, LIST, thread(P1)]]);

    await leave(); expect([screen(), addresses()]).toEqual(["app:p1", [P1, LIST, thread(P1), P1]]);
    await go(-1); expect(screen()).toBe("thread:p1");
    await go(-1); expect(screen()).toBe("list:p1");
    await leave(); expect([screen(), addresses()]).toEqual(["app:p1", [P1, LIST, P1]]);
    await go(-1); expect([screen(), addresses()]).toEqual(["list:p1", [P1, LIST, P1]]);
  });

  it("handles direct list/thread URLs and reload persistence", async () => {
    await open([LIST], "p1"); expect([screen(), addresses()]).toEqual(["list:p1", [LIST]]);
    await openRow("p2"); expect(addresses()).toEqual([LIST, thread(P2)]);
    await inboxBack(); expect([screen(), at()]).toEqual(["list:p2", LIST]);

    await page.render(null);
    await open([thread(P1)], "p1"); expect(screen()).toBe("thread:p1");
    await inboxBack(); expect([screen(), addresses()]).toEqual(["list:p1", [LIST]]);

    await page.render(null);
    await open([P1, LIST, thread(P2)], "p2"); expect(screen()).toBe("thread:p2");
    await page.render(null);
    await open([P1, LIST], "p1"); expect([screen(), addresses()]).toEqual(["list:p1", [P1, LIST]]);
  });

  it("starts in inbox on root or pane URL, stays in classic app after leave across reload/restore, and respects marked entries", async () => {
    setting = true;
    await open([""], "p1"); expect([screen(), addresses()]).toEqual(["list:p1", [LIST]]);
    await openRow("p2"); await go(-1);
    expect([screen(), index, addresses()]).toEqual(["list:p2", 0, [LIST, thread(P2)]]);

    await page.render(null);
    await open([P1], "p1"); expect([screen(), addresses()]).toEqual(["thread:p1", [thread(P1)]]);
    await inboxBack(); expect([screen(), addresses()]).toEqual(["list:p1", [LIST]]);

    await page.render(null);
    await open([""], "p1"); await leave();
    const left = addresses();
    expect([screen(), left]).toEqual(["app:p1", [LIST, P1]]);
    for (const [nav, addrs, st] of [["reload", left, entries[index]!.state], [undefined, left, { "ovis:nav": true }], ["reload", [P1], null]] as const) {
      await page.render(null); navigation = nav; await open([...addrs], "p1", st);
      expect([screen(), addresses()]).toEqual(["app:p1", [...addrs]]);
    }

    // marked entry from classic session does not auto-enter inbox on reload-as-navigate
    await page.render(null); setting = false; navigation = "navigate";
    await open([""], "p1"); expect([screen(), addresses()]).toEqual(["app:p1", [P1]]);
    const stood = entries[0]!.state;
    await page.render(null); setting = true; navigation = "navigate";
    await open([P1], "p1", stood); expect([screen(), addresses()]).toEqual(["app:p1", [P1]]);
    await page.render(null);
    await open([P1], "p1"); expect(screen()).toBe("thread:p1");
  });
});
