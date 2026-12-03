import { afterAll, afterEach, beforeAll, beforeEach, expect, it, jest, mock } from "bun:test";
import { act, createElement, useLayoutEffect, useReducer } from "react";
import { flushSync } from "react-dom";
import { openPage, type Page } from "./page.fixture.ts";
import type { Machine } from "../../shared/machines.ts";
import type { HerdrPane, HerdrWorkspace } from "../../shared/protocol.ts";
import { NAV_KEY, readLink, type AppLink, type CreateDraft } from "./deepLink.ts";
import { FILE_PREVIEW_KEY, sheetStep as sheetTraversal } from "./historyKeys.ts";
import type { SelectionMark } from "./selectionMark.ts";
import * as settingsHistory from "./settingsHistory.ts";
import * as sheetHistory from "./sheetHistory.ts";
import { popUnread, useAddressBar } from "./useAddressBar.ts";
import { INBOX_FROM_KEY } from "./useInbox.ts";

const loaded = { settings: { ...settingsHistory }, sheet: { ...sheetHistory } };
let sheetStep = false;
beforeAll(() => {
  mock.module("./settingsHistory.ts", () => ({ ...loaded.settings, settingsSteppedOff: () => false }));
  mock.module("./sheetHistory.ts", () => ({ ...loaded.sheet, sheetSteppedOff: () => sheetStep }));
});
afterAll(() => {
  mock.module("./settingsHistory.ts", () => loaded.settings);
  mock.module("./sheetHistory.ts", () => loaded.sheet);
});

type Params = Parameters<typeof useAddressBar>[0];
type Snapshot = NonNullable<Machine["snapshot"]>;
type Preview = NonNullable<Params["viewing"]>;

const P1 = "?ws=w1-api&pane=p1&view=chat", P2 = "?ws=w2-docs&pane=p2&view=chat";
const NEW_FIELDS = { cwd: null, name: "New", agent: null };
const FROM_INBOX = { [NAV_KEY]: true, [INBOX_FROM_KEY]: true };
const roster = (): Snapshot => ({
  workspaces: [{ workspace_id: "w1", label: "api" }, { workspace_id: "w2", label: "docs" }],
  panes: [{ pane_id: "p1", workspace_id: "w1", focused: true }, { pane_id: "p2", workspace_id: "w2", focused: false }],
  layouts: [],
}) as unknown as Snapshot;

let place: { machineId: string; paneId: string | null; newSessionOpen: boolean; newFields: Omit<CreateDraft, "kind"> | null; sidebarCollapsed: boolean; snapshot: Snapshot; viewing: Preview | null; linkLanded: boolean; inbox: { open: boolean; enabled: boolean }; dialogMachineId?: string; rosterOut?: boolean; mode?: boolean };
let inboxCalls: string[], reopenFiles: boolean, asked: Array<string | null>, writes: string[];
let entries: Array<{ state: object | null; url: URL }>, index: number, waiting: (() => void) | null;
let page: Page, redraw: (() => void) | undefined;

const refs = {
  selection: { current: { machineId: "local", paneId: null, generation: 0 } as SelectionMark },
  machines: { current: [] as Machine[] },
  selectTarget: { current: (_machineId: string, _paneId: string | null): void => {} },
  pendingFile: { current: null as string | null },
  pendingLink: { current: null as AppLink | null },
  pendingCreate: { current: null as CreateDraft | null },
  newSessionPending: { current: false },
  linkSince: { current: 0 },
  rosterSeq: { current: 0 },
};

function Probe() {
  const [, refresh] = useReducer((v: number) => v + 1, 0);
  redraw = refresh;
  const { machineId, paneId, newSessionOpen, newFields, sidebarCollapsed, snapshot, viewing, linkLanded, inbox, dialogMachineId, rosterOut, mode } = place;
  const machine = { id: machineId, name: "workstation", kind: "local", enabled: true, state: "connected", error: null, snapshot } as Machine;
  const pane = snapshot.panes.find((c) => c.pane_id === paneId) as HerdrPane;
  refs.machines.current = rosterOut ? [] : [machine];
  useLayoutEffect(() => { refs.selection.current = { machineId, paneId, generation: 0 }; }, [machineId, paneId]);
  useAddressBar({
    inbox: {
      shown: inbox.open && inbox.enabled, enabled: inbox.enabled,
      show: () => { inboxCalls.push("show"); place.inbox = { ...place.inbox, open: true }; draw(); },
      leave: () => { inboxCalls.push("leave"); place.inbox = { ...place.inbox, open: false }; draw(); },
    },
    mode: mode === undefined ? undefined : { on: mode, lands: () => new URLSearchParams(window.location.search).get("app") === "inbox" },
    newSessionOpen, newSessionMachineId: dialogMachineId ?? machineId, newFields, sidebarCollapsed, snapshot, selectedPaneId: paneId, selectedPane: pane,
    selectedWorkspace: snapshot.workspaces.find((w) => w.workspace_id === pane?.workspace_id) as HerdrWorkspace,
    selectedMachineId: machineId, selectedMachine: machine, machines: refs.machines.current, machinesRef: refs.machines,
    viewing, leaveFile: () => { place.viewing = null; draw(); return reopenFiles; },
    restoreFile: () => {}, fileFromPop: () => 0, forgetLeftFiles: () => {}, openFile: () => {},
    locked: false, linkLanded, view: "chat", wideScreen: true, autoSelected: false, newTab: null,
    settingsOpen: false, settingsPage: null, settingsLinkPage: null, settingsLinkSection: null,
    pendingFile: refs.pendingFile, pendingLink: refs.pendingLink, pendingCreate: refs.pendingCreate, newSessionPending: refs.newSessionPending, linkSince: refs.linkSince, rosterSeq: refs.rosterSeq,
    selectTargetRef: refs.selectTarget, selectionRef: refs.selection,
    setLinkLanded: () => {}, setHeaderNote: () => {},
    setNewSessionOpen: (open: boolean) => { place.newSessionOpen = open; draw(); },
  } as unknown as Params);
  return null;
}

const draw = (): void => { redraw?.(); };
const drawNow = (): void => { flushSync(draw); };
const update = (fn: () => void): Promise<void> => act(async () => { fn(); draw(); });

beforeEach(() => {
  page = openPage("http://localhost:7317/");
  redraw = undefined;
  place = { machineId: "local", paneId: "p2", newSessionOpen: false, newFields: null, sidebarCollapsed: false, snapshot: roster(), viewing: null, linkLanded: true, inbox: { open: false, enabled: false } };
  inboxCalls = []; reopenFiles = true; sheetStep = false; asked = []; writes = []; entries = []; waiting = null;
  refs.selectTarget.current = (_m, paneId) => { asked.push(paneId); if (paneId !== null) { place.paneId = paneId; draw(); } };
  refs.pendingCreate.current = null; refs.newSessionPending.current = false;
  const write = (method: "pushState" | "replaceState") => (state: object | null, _unused: string, url?: string): void => {
    const entry = { state, url: url === undefined ? entries[index]!.url : new URL(url, entries[index]!.url) };
    if (method === "pushState") { entries.splice(index + 1); entries.push(entry); index += 1; } else entries[index] = entry;
    writes.push(`${method} ${index} ${entry.url.search}`);
  };
  const { window: browser } = page, location = browser.location;
  Object.defineProperty(browser, "location", { configurable: true, get: () => entries[index]?.url ?? location });
  Object.defineProperties(browser.history, {
    state: { configurable: true, get: () => entries[index]?.state ?? null },
    pushState: { configurable: true, writable: true, value: write("pushState") },
    replaceState: { configurable: true, writable: true, value: write("replaceState") },
    go: { configurable: true, writable: true, value: (steps: number) => {
      index += steps;
      const event = new browser.PopStateEvent("popstate", { state: entries[index]!.state });
      Object.defineProperty(browser, "event", { configurable: true, writable: true, value: event });
      try { browser.dispatchEvent(event); } finally { Reflect.deleteProperty(browser, "event"); }
    } },
  });
  window.addEventListener("popstate", () => { if (waiting === null) return; waiting(); waiting = null; drawNow(); });
});

afterEach(async () => { await page.close(); });

async function mount(addresses: string[], beforeDraw?: () => Promise<void>): Promise<void> {
  entries = addresses.map((search) => ({ state: null, url: new URL(`http://localhost:7317/${search}`) }));
  index = entries.length - 1;
  await beforeDraw?.();
  await page.render(createElement(Probe));
  writes = [];
}
const addresses = (): string[] => entries.map((e) => e.url.search);
const back = (): Promise<void> => act(async () => { window.history.go(-1); });
const forward = (): Promise<void> => act(async () => { window.history.go(1); });
const attachNavigation = () => Object.defineProperty(window, "navigation", { value: { get currentEntry() { return { key: String(index) }; } } });

it("says a popstate is unread only while it is being dispatched and the handler has not read it", () => {
  const pop = new Event("popstate");
  expect([popUnread(undefined, null), popUnread(undefined, pop), popUnread(pop, null), popUnread(pop, new Event("popstate")), popUnread(pop, pop), popUnread(new Event("click"), null)])
    .toEqual([false, false, true, true, false, false]);
});

it("Back with nothing waiting selects the entry's pane and writes nothing", async () => {
  await mount([P1, P2]);
  await back();
  expect([asked, writes, addresses()]).toEqual([["p1"], [], [P1, P2]]);
});

it("keeps a parameter it does not own through a move between panes, a lens change and Back", async () => {
  place.paneId = "p1";
  await mount([`?app=inbox&${P1.slice(1)}`]);
  await update(() => { place.paneId = "p2"; });
  expect(writes).toEqual([`pushState 1 ?app=inbox&${P2.slice(1)}`]);
  await back();
  expect([asked, addresses()]).toEqual([["p1"], [`?app=inbox&${P1.slice(1)}`, `?app=inbox&${P2.slice(1)}`]]);
});

it("Back selects the entry's pane while a roster is waiting to be drawn", async () => {
  await mount([P1, P2]);
  waiting = () => { place.snapshot = roster(); };
  await back();
  expect([asked, place.paneId, writes, addresses()]).toEqual([["p1"], "p1", [], [P1, P2]]);
});

it("Back off the New workspace dialog's entry closes it while its fields are on their way to the address", async () => {
  const held = `${P1}&new=workspace&name=Held`;
  Object.assign(place, { paneId: "p1", newSessionOpen: true, newFields: { cwd: null, name: "Held", agent: null } });
  await mount([P1, held]);
  waiting = () => { place.newFields = { cwd: "/home/demo/api", name: "Held", agent: "codex" }; };
  await back();
  expect([place.newSessionOpen, addresses()]).toEqual([false, [P1, held]]);
});

it("writes New workspace's fields onto the dialog's entry once the sheets' way back is over, never onto the entry under it", async () => {
  let pending = false, over: (() => void) | null = null;
  mock.module("./sheetHistory.ts", () => ({
    ...loaded.sheet, sheetSteppedOff: () => sheetStep, sheetTraversalPending: () => pending,
    onSheetTraversalOver: (listener: () => void) => { over = listener; return () => { over = null; }; },
  }));
  try {
    place.paneId = "p1";
    await mount([P1]);
    pending = true;
    await update(() => { place.newSessionOpen = true; place.newFields = { cwd: "/updated", name: null, agent: null }; });
    expect(addresses()).toEqual([P1]);
    window.history.pushState({ "ovis:sheet": "sheet-1" }, "");
    pending = false;
    await act(async () => { over?.(); });
    expect(addresses()[0]).toBe(P1);
    expect(readLink(addresses()[1]!).create).toMatchObject({ kind: "workspace", cwd: "/updated" });
  } finally {
    mock.module("./sheetHistory.ts", () => ({ ...loaded.sheet, sheetSteppedOff: () => sheetStep }));
  }
});

async function dialogOverList(): Promise<string> {
  Object.assign(place, { newSessionOpen: true, newFields: NEW_FIELDS, inbox: { open: true, enabled: true } });
  window.addEventListener("popstate", () => { if (refs.newSessionPending.current) window.history.pushState({ "ovis:sheet": "sheet-1" }, ""); });
  await mount(["", ""]);
  await act(async () => { draw(); });
  expect(addresses()[0]).toBe("");
  expect(addresses()[1]).toContain("new=workspace");
  return addresses()[1]!;
}

it("Back while New workspace's create is in flight over the list leaves it open, its entry made again saying its address (the sheet's push simulated)", async () => {
  const dialog = await dialogOverList();
  refs.newSessionPending.current = true;
  await back();
  expect([place.newSessionOpen, index, addresses()]).toEqual([true, 1, ["", dialog]]);
});

it("Back once New workspace's create has settled closes it onto the list's entry, after a Back it refused while in flight (the sheet's push simulated)", async () => {
  const dialog = await dialogOverList();
  refs.newSessionPending.current = true;
  await back();
  expect(place.newSessionOpen).toBe(true);
  refs.newSessionPending.current = false;
  await back();
  expect([place.newSessionOpen, index, addresses(), window.location.search]).toEqual([false, 0, ["", dialog], ""]);
});

it("writes the place held back over the entry landed on, once, when that entry leads nowhere else", async () => {
  place.paneId = "p1";
  await mount([P1, P1]);
  waiting = () => { place.sidebarCollapsed = true; };
  await back();
  expect([asked, writes, addresses()]).toEqual([[], [`replaceState 0 ${P1}&sidebar=hidden`], [`${P1}&sidebar=hidden`, P1]]);
});

it("replaces the entry landed on, and pushes nothing over it, when a waiting move to that entry's own pane is drawn first", async () => {
  await mount([P1, P2]);
  waiting = () => { place.paneId = "p1"; place.sidebarCollapsed = true; };
  await back();
  expect([asked, writes, addresses()]).toEqual([[], [`replaceState 0 ${P1}&sidebar=hidden`], [`${P1}&sidebar=hidden`, P2]]);
});

it("takes no file off a later entry after a move that kept a file was drawn while Back was landing", async () => {
  const file: Preview = { path: "README.md", paneId: "p1", machineId: "local" };
  Object.assign(place, { paneId: "p1", viewing: file });
  await mount([P2, `${P1}&file=README.md`]);
  entries[1]!.state = { [FILE_PREVIEW_KEY]: file };
  waiting = () => { place.paneId = "p2"; };
  await back();
  expect([place.viewing, writes]).toEqual([null, []]);
  const opened = { [FILE_PREVIEW_KEY]: { path: "notes.md", paneId: "p2", machineId: "local" } };
  await update(() => { window.history.pushState(opened, ""); place.viewing = opened[FILE_PREVIEW_KEY]; });
  expect([addresses(), entries[index]!.state]).toEqual([[P2, `${P2}&file=notes.md`], opened]);
});

it("writes at once what a listener after the handler changes: the entry is read by then", async () => {
  place.paneId = "p1";
  await mount([P1, P1]);
  let during: string[] = [];
  window.addEventListener("popstate", () => { place.sidebarCollapsed = true; drawNow(); during = [...writes]; });
  await back();
  expect(during).toEqual([`replaceState 0 ${P1}&sidebar=hidden`]);
  expect(writes).toEqual(during);
});

it("keeps the other pane's entry intact when a sheet's refused Back does not return", async () => {
  attachNavigation();
  await mount([P1, P2]);
  sheetStep = true; await back(); sheetStep = false;
  expect([asked, window.location.search]).toEqual([[], P1]);
  await update(() => { place.snapshot = roster(); });
  expect([writes, addresses()]).toEqual([[], [P1, P2]]);
  await forward();
  expect(addresses()).toEqual([P1, P2]);
});

it("writes the file URL on a new entry after a sheet's refused Back does not return", async () => {
  attachNavigation();
  await mount([P1, P2]);
  sheetStep = true; await back(); sheetStep = false;
  expect(window.location.search).toBe(P1);
  const preview = { path: "README.md", paneId: "p2", machineId: "local" };
  await update(() => { window.history.pushState({ [FILE_PREVIEW_KEY]: preview }, ""); place.viewing = preview; });
  expect(addresses()).toEqual([P1, `${P2}&file=README.md`]);
});

it("holds nothing once the dispatch is over, though the handler never heard the pop", async () => {
  await mount([P1, P2], async () => { window.addEventListener("popstate", (e) => { e.stopImmediatePropagation(); }); });
  waiting = () => { place.snapshot = roster(); };
  await back();
  expect([asked, writes]).toEqual([[], []]);
  await update(() => { place.sidebarCollapsed = true; });
  expect(writes).toEqual([`replaceState 0 ${P2}&sidebar=hidden`]);
});

it("writes the list's place with no pane, and leaving it for the pane under it pushes one entry marked as from the list", async () => {
  place.inbox = { open: true, enabled: true };
  await mount([P2]);
  expect(addresses()).toEqual([""]);
  await update(() => { place.inbox = { ...place.inbox, open: false }; });
  expect([writes, entries[1]!.state]).toEqual([[`pushState 1 ${P2}`], FROM_INBOX]);
});

it("pushes the pane opened from the list though nothing was written while the list showed", async () => {
  Object.assign(place, { linkLanded: false, inbox: { open: true, enabled: true } });
  await mount([""]);
  await update(() => { place.linkLanded = true; place.paneId = "p1"; place.inbox = { ...place.inbox, open: false }; });
  expect([writes, entries[1]!.state]).toEqual([[`pushState 1 ${P1}`], FROM_INBOX]);
});

it("Back onto the list's entry shows the list and Forward its pane again, writing nothing", async () => {
  Object.assign(place, { paneId: "p1", inbox: { open: false, enabled: true } });
  await mount(["", P1]);
  entries[1]!.state = FROM_INBOX;
  await back();
  expect([inboxCalls, asked, writes]).toEqual([["show"], [], []]);
  await forward();
  expect([inboxCalls, asked, writes, addresses()]).toEqual([["show", "leave"], [], [], ["", P1]]);
});

it("Forward from the list onto another pane selects it and pushes nothing", async () => {
  Object.assign(place, { paneId: "p1", inbox: { open: false, enabled: true } });
  await mount(["", P1]);
  entries[1]!.state = FROM_INBOX;
  await back();
  await update(() => { place.paneId = "p2"; });
  expect(writes).toEqual([]);
  await forward();
  expect([asked, inboxCalls, addresses(), entries.length]).toEqual([["p1"], ["show", "leave"], ["", P1], 2]);
});

it("in the inbox mode another thread takes the thread's entry and keeps its mark, so Back still shows the list", async () => {
  const LIST = "?app=inbox", thread = (p: string) => `${LIST}&${p.slice(1)}`;
  Object.assign(place, { paneId: "p1", mode: true, inbox: { open: false, enabled: true } });
  await mount([LIST, thread(P1)]);
  entries[1]!.state = FROM_INBOX;
  await update(() => { place.paneId = "p2"; });
  expect([writes, entries[1]!.state, addresses()]).toEqual([[`replaceState 1 ${thread(P2)}`], FROM_INBOX, [LIST, thread(P2)]]);
  await back();
  expect(inboxCalls).toEqual(["show"]);
});

it("outside the inbox mode a move between two panes opened from the list is still an entry", async () => {
  Object.assign(place, { paneId: "p1", mode: false, inbox: { open: false, enabled: true } });
  await mount(["", P1]);
  entries[1]!.state = FROM_INBOX;
  await update(() => { place.paneId = "p2"; });
  expect(writes).toEqual([`pushState 2 ${P2}`]);
});

it("Back from the app onto the inbox mode's list shows the list, though no list was enabled as last drawn", async () => {
  Object.assign(place, { paneId: "p2", mode: false, inbox: { open: false, enabled: false } });
  await mount(["?app=inbox", P2]);
  await back();
  expect([inboxCalls, asked, writes]).toEqual([["show"], [], []]);
});

it("Back from an inbox mode thread onto the app's own start shows no list, though one was enabled as last drawn", async () => {
  Object.assign(place, { paneId: "p1", mode: true, inbox: { open: false, enabled: true } });
  await mount(["", `?app=inbox&${P1.slice(1)}`]);
  await back();
  expect(inboxCalls).toEqual([]);
});

it("opens the list in place by a replace, and a window widened past a phone's leaves it by a replace", async () => {
  Object.assign(place, { paneId: "p1", inbox: { open: false, enabled: true } });
  await mount([P1]);
  await update(() => { place.inbox = { ...place.inbox, open: true }; });
  await update(() => { place.inbox = { ...place.inbox, enabled: false }; });
  await update(() => { place.inbox = { ...place.inbox, enabled: true }; });
  expect([writes, entries.length]).toEqual([["replaceState 0 ", `replaceState 0 ${P1}`, "replaceState 0 "], 1]);
});

it("with no list on this screen, Back onto a place with no pane shows nothing", async () => {
  place.paneId = "p1";
  await mount(["", P1]);
  await back();
  expect([inboxCalls, asked, writes]).toEqual([[], [], []]);
});

it("leaves the list alone on a Settings entry and on a sheet's step off its entry", async () => {
  Object.assign(place, { paneId: "p1", inbox: { open: false, enabled: true } });
  await mount(["", P1]);
  entries[0]!.state = { "ovis:settings": { page: null, keyBar: false, depth: 1 } };
  await back();
  sheetStep = true; await forward();
  expect([inboxCalls, asked]).toEqual([[], []]);
});

it("keeps the newly listed pane's address when a closed sheet's Back is still landing", async () => {
  place.paneId = "p1";
  const listed = roster();
  place.snapshot = { ...listed, panes: listed.panes.slice(0, 1) };
  const traversal = { ...sheetTraversal }, pending: { land?: () => void } = {}, history = window.history;
  history.back = () => { const target = index - 1; pending.land = () => history.go(target - index); };
  try {
    let sheets = loaded.sheet;
    const modulePath = "./sheetHistory.ts?address-bar-sheet-back";
    await mount([P1], async () => { sheets = await import(modulePath); mock.module("./sheetHistory.ts", () => sheets); });
    const sheet = sheets.enterSheet(() => {}, null);
    await update(() => { place.paneId = "p2"; });
    jest.useFakeTimers();
    try { sheets.leaveSheet(sheet); jest.advanceTimersByTime(0); } finally { jest.useRealTimers(); }
    expect(pending.land).toBeDefined();
    await update(() => { place.snapshot = roster(); });
    await act(async () => { pending.land?.(); });
    expect([window.location.search, addresses(), asked]).toEqual([P2, [P1, P2], []]);
  } finally {
    mock.module("./sheetHistory.ts", () => ({ ...loaded.sheet, sheetSteppedOff: () => sheetStep }));
    Object.assign(sheetTraversal, traversal);
  }
});

it("pushes a row opened from the list over the list's entry while a file is still up, not in its place", async () => {
  Object.assign(place, { viewing: { path: "README.md", paneId: "p2", machineId: "local" }, inbox: { open: true, enabled: true } });
  await mount([""]);
  reopenFiles = false;
  await update(() => { place.paneId = "p1"; place.inbox = { ...place.inbox, open: false }; });
  expect([writes, addresses(), entries[1]!.state]).toEqual([[`pushState 1 ${P1}`], ["", P1], FROM_INBOX]);
});

it("takes the New workspace dialog off its entry once it closes, before the pane it made is listed", async () => {
  Object.assign(place, { newSessionOpen: true, newFields: NEW_FIELDS, inbox: { open: true, enabled: true } });
  await mount([""]);
  await act(async () => { draw(); });
  expect(addresses()[0]).toContain("new=workspace");
  await update(() => { Object.assign(place, { newSessionOpen: false, newFields: null, paneId: "p3", inbox: { ...place.inbox, open: false } }); });
  expect(addresses()).toEqual([""]);
  const listed = roster();
  listed.panes.push({ pane_id: "p3", workspace_id: "w1", focused: false } as unknown as HerdrPane);
  await update(() => { place.snapshot = listed; });
  expect(addresses()).toEqual(["", "?ws=w1-api&pane=p3&view=chat"]);
});

it("with the list off, leaves the New workspace dialog's entry as it was once it closes before the pane it made is listed", async () => {
  Object.assign(place, { machineId: "remote", paneId: null, newSessionOpen: true, newFields: NEW_FIELDS });
  await mount([""]);
  await act(async () => { draw(); });
  const dialog = addresses()[0]!;
  expect(dialog).toContain("machine=remote"); expect(dialog).toContain("new=workspace");
  writes = [];
  await update(() => { Object.assign(place, { newSessionOpen: false, newFields: null, paneId: "p3" }); });
  expect([writes, addresses()]).toEqual([[], [dialog]]);
});

it("with the list shown, the New workspace dialog opened for another PC writes that PC, and closing it returns the list's address", async () => {
  place.inbox = { open: true, enabled: true };
  await mount([""]);
  await update(() => { Object.assign(place, { newSessionOpen: true, dialogMachineId: "remote", newFields: NEW_FIELDS }); });
  const dialog = readLink(addresses()[0]!);
  expect([dialog.machine, dialog.create, dialog.pane, entries.length]).toEqual(["remote", { kind: "workspace", ...NEW_FIELDS }, null, 1]);
  await update(() => { place.newSessionOpen = false; place.newFields = null; });
  expect([addresses(), writes.every((w) => w.startsWith("replaceState 0 "))]).toEqual([[""], true]);
});

it("with the list offered and a thread shown, the New workspace dialog opened for another PC writes the selected PC and pane, as with the list off", async () => {
  place.inbox = { open: false, enabled: true };
  await mount([P2]);
  await update(() => { Object.assign(place, { newSessionOpen: true, dialogMachineId: "remote", newFields: NEW_FIELDS }); });
  const dialog = readLink(addresses()[0]!);
  expect([dialog.machine, dialog.pane, dialog.create, entries.length]).toEqual(["local", "p2", { kind: "workspace", ...NEW_FIELDS }, 1]);
});

it.each<[string, boolean]>([
  ["Back onto an entry that names only an absolute file keeps the list closed and the file in the address", false],
  ["Back onto an entry that names only an absolute file before the PCs are in keeps the list closed and the file in the address", true],
])("%s", async (_name, rosterOut) => {
  const fileOnly = "?file=%2Ftmp%2Fnotes.txt";
  Object.assign(place, { paneId: "p1", rosterOut, inbox: { open: false, enabled: true } });
  await mount([fileOnly, P1]);
  entries[1]!.state = FROM_INBOX;
  waiting = () => { place.viewing = { path: "/tmp/notes.txt", paneId: null, machineId: "local" }; };
  await back();
  expect([inboxCalls, place.inbox.open]).toEqual([[], false]);
  if (rosterOut) {
    expect(addresses()).toEqual([fileOnly, P1]);
    await update(() => { place.rosterOut = false; });
  }
  expect(readLink(addresses()[0]!).file).toBe("/tmp/notes.txt");
});

it.each<[string, boolean]>([
  ["Back from the shown list onto an entry that names only an absolute file leaves the list over that entry, adding none", false],
  ["Back from the shown list onto an entry that names only an absolute file before the PCs are in leaves the list over that entry, adding none", true],
])("%s", async (_name, rosterOut) => {
  const fileOnly = "?file=%2Ftmp%2Fnotes.txt";
  Object.assign(place, { paneId: "p1", rosterOut, inbox: { open: true, enabled: true } });
  await mount([fileOnly, ""]);
  waiting = () => { place.viewing = { path: "/tmp/notes.txt", paneId: null, machineId: "local" }; };
  await back();
  expect(inboxCalls).toEqual(["leave"]);
  if (rosterOut) {
    expect([writes, addresses()]).toEqual([[], [fileOnly, ""]]);
    await update(() => { place.rosterOut = false; });
  }
  expect([writes, addresses()]).toEqual([[`replaceState 0 ${P1}&file=%2Ftmp%2Fnotes.txt`], [`${P1}&file=%2Ftmp%2Fnotes.txt`, ""]]);
});
