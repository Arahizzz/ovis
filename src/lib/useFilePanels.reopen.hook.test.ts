import { afterEach, beforeEach, expect, it } from "bun:test";
import { act, createElement } from "react";
import { FILE_PREVIEW_KEY, sheetStep } from "./historyKeys.ts";
import { openPage, type Page } from "./page.fixture.ts";
import { DEFAULT_SETTINGS } from "./settings.ts";
import { withProperties } from "./test-helpers.ts";
import { useFilePanels } from "./useFilePanels.ts";

let page: Page;
let panels: ReturnType<typeof useFilePanels>;
let entries: (object | null)[];
let index: number;

beforeEach(() => {
  page = openPage("http://localhost:7317/");
  page.mirrorGlobals(["HTMLElement"]);
  entries = [{ "ovis:nav": true }];
  index = 0;
  const go = (steps: number): void => {
    index += steps;
    page.window.dispatchEvent(new page.window.PopStateEvent("popstate", { state: entries[index] }));
  };
  Object.defineProperties(page.window.history, Object.getOwnPropertyDescriptors({
    get state() { return entries[index]; },
    replaceState: (next: object | null) => { entries[index] = next; },
    pushState: (next: object | null) => { entries.splice(index + 1); entries.push(next); index += 1; },
    go,
  }));
});

afterEach(async () => { await page.close(); });

async function mount(reopenFileOnReturn: boolean, filePanelAvailable = true): Promise<void> {
  function Probe() {
    panels = useFilePanels({ settings: { ...DEFAULT_SETTINGS, reopenFileOnReturn }, filePanelAvailable, selectedPaneId: "p1", selectedMachineId: "local" });
    return null;
  }
  await page.render(createElement(Probe));
}

const fileOn = (pane: string, path = `/r/${pane}.md`) => ({ path, paneId: pane, machineId: "local" });
const fileOf = (state: unknown): unknown => (state as Record<string, unknown> | undefined)?.[FILE_PREVIEW_KEY];
const go = (steps: number) => act(async () => { window.history.go(steps); });
const moveTo = (pane: string, kept: boolean) => act(async () => {
  if (kept) window.history.pushState({ "ovis:nav": true }, "");
  else window.history.replaceState({ "ovis:nav": true }, "");
  panels.restoreFile("local", pane);
});
const openAndLeave = async (pane: string, keep?: (machine: string, p: string) => boolean) => {
  await act(async () => { panels.openFile(fileOn(pane)); });
  let kept = false;
  await act(async () => { kept = panels.leaveFile(keep); });
  return kept;
};

it("off: a tab switch releases the file from its entry and the file never comes back", async () => {
  await mount(false);
  const kept = await openAndLeave("p1");
  await moveTo("p2", kept);
  await moveTo("p1", false);
  expect([kept, panels.viewing, entries.some((e) => fileOf(e) !== undefined)]).toEqual([false, null, false]);
});

it("on: the file's entry keeps it for Back, and a switch back opens it over the move's entry", async () => {
  await mount(true);
  const kept = await openAndLeave("p1");
  await moveTo("p2", kept);
  expect([kept, panels.viewing, fileOf(entries[1])]).toEqual([true, null, fileOn("p1")]);

  await moveTo("p1", true);
  expect([panels.viewing, fileOf(entries[index]), fileOf(entries[index - 1])]).toEqual([fileOn("p1"), fileOn("p1"), undefined]);

  await act(async () => { panels.closeFile(); });
  expect([panels.viewing, fileOf(entries[index])]).toEqual([null, undefined]);
  await moveTo("p1", true);
  expect(panels.viewing).toBeNull();
});

it("on: a file shown again by Back and closed there is not reopened by a later switch", async () => {
  await mount(true);
  await openAndLeave("p1");
  await moveTo("p2", true);
  await go(-1);
  expect(panels.viewing).toEqual(fileOn("p1"));
  await act(async () => { panels.closeFile(); });
  await moveTo("p1", true);
  expect(panels.viewing).toBeNull();
});

it("on: a closed tab's file gives its place up before the oldest live one is forgotten", async () => {
  await mount(true);
  for (let pane = 0; pane < 10; pane++) { await openAndLeave(`p${pane}`); await moveTo("elsewhere", true); }
  await openAndLeave("p10", (_m, pane) => pane !== "p5");
  await moveTo("elsewhere", true);
  await moveTo("p0", true);
  expect(panels.viewing).toEqual(fileOn("p0"));
});

it("on: the file of a tab that just closed, or one opened for another pane than the one shown, is released", async () => {
  await mount(true);
  const kept1 = await openAndLeave("p1", (_m, pane) => pane !== "p1");
  expect([kept1, fileOf(entries[index])]).toEqual([false, undefined]);
  await moveTo("p1", true);
  expect(panels.viewing).toBeNull();

  await act(async () => { panels.openFile(fileOn("p2")); });
  let kept2 = true;
  await act(async () => { kept2 = panels.leaveFile(undefined, false); });
  expect([kept2, fileOf(entries[index])]).toEqual([false, undefined]);
  await moveTo("p2", true);
  expect(panels.viewing).toBeNull();
});

it("on: a remembered tab that closes is forgotten, so a later pane with its id opens no file", async () => {
  await mount(true);
  await openAndLeave("p1");
  await moveTo("p2", true);
  await act(async () => { panels.forgetLeftFiles((_m, pane) => pane !== "p1"); });
  await moveTo("p1", true);
  expect(panels.viewing).toBeNull();
});

it("on: keeps the files of the ten panes left last", async () => {
  await mount(true);
  for (let pane = 0; pane <= 10; pane++) { await openAndLeave(`p${pane}`); await moveTo("elsewhere", true); }
  await moveTo("p0", true);
  expect(panels.viewing).toBeNull();
  await moveTo("p10", true);
  expect(panels.viewing).toEqual(fileOn("p10"));
});

const DIFF = { machineId: "local", paneId: "p1", directory: "/r", path: "b.md", oldPath: null, scope: "workspace" as const, base: null, head: null, comparison: null };

async function openKind(kind: "file" | "diff" | "web") {
  await mount(false, kind !== "web");
  await act(async () => {
    if (kind === "file") panels.openFile(fileOn("p1"));
    else if (kind === "diff") panels.openDiff(DIFF);
    else expect(panels.openWebPage("http://localhost:3000/report", DEFAULT_SETTINGS.webLinks !== "panel", "local")).toBe(true);
  });
  return () => kind === "file" ? panels.viewing : kind === "diff" ? panels.diffViewing : panels.webPage;
}

it.each(["file", "diff", "web"] as const)("does not show again a %s whose entry a sheet goes onto to take for its own", async (kind) => {
  const current = await openKind(kind);
  expect(current()).not.toBeNull();
  await go(-1);
  expect(current()).toBeNull();
  if (kind === "file") expect(fileOf(entries[1])).toEqual(fileOn("p1"));

  await withProperties(sheetStep, { taking: () => true }, () => go(1));
  expect(current()).toBeNull();
  if (kind !== "diff") {
    await go(-1);
    await go(1);
    expect(current()).toEqual(kind === "file" ? fileOn("p1") : expect.anything());
    expect(current()).not.toBeNull();
  }
});

it.each(["file", "diff", "web"] as const)("keeps a %s as it is while a Back that a sheet refused goes and comes back", async (kind) => {
  const current = await openKind(kind);
  const shown = current();
  expect(shown).not.toBeNull();
  const held = [...entries];

  await withProperties(sheetStep, { holds: () => true }, async () => {
    await go(-1);
    expect(current()).toBe(shown);
    await go(1);
  });
  expect(current()).toBe(shown);
  if (kind === "file") expect(panels.fileFromPop()).toBe(0);
  if (kind === "web") expect([held.length, entries]).toEqual([2, held]);

  await go(-1);
  expect(current()).toBeNull();
});
