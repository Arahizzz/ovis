import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, createElement, type RefObject } from "react";
import type { AppLink } from "./deepLink.ts";
import { openPage, type Page } from "./page.fixture.ts";
import { INBOX_FROM_KEY, INBOX_LIST_KEY, useInbox, useInboxShell, wayInOpensThread } from "./useInbox.ts";
import { QuestionReads } from "./useInboxQuestions.ts";
import { SummaryReads } from "./useInboxSummaries.ts";

const run = (fn: () => void) => act(async () => { fn(); });

describe("wayInOpensThread", () => {
  const lone = { hasRow: true, view: "chat", peek: false, drawnPanes: 1, splitShown: false } as const;

  it("opens a thread only for a lone chat pane with a row and no peek or split", () => {
    expect(wayInOpensThread(lone)).toBe(true);
    for (const change of [{ hasRow: false }, { view: "terminal" as const }, { peek: true }, { drawnPanes: 2 }, { splitShown: true }]) {
      expect(wayInOpensThread({ ...lone, ...change })).toBe(false);
    }
  });
});

describe("useInboxShell", () => {
  let page: Page, calls: string[], shell: ReturnType<typeof useInboxShell>;
  interface Place { inMode: boolean; shown: boolean; selectedPaneId: string | null; linkLanded: boolean; thread?: string | null; here?: string | null; wide?: boolean; open?: () => void; focusInput?: () => void }
  const BASE: Place = { inMode: false, shown: false, selectedPaneId: "p1", linkLanded: true };

  beforeEach(() => {
    page = openPage();
    calls = [];
    Object.defineProperty(page.window, "requestAnimationFrame", { configurable: true, value: () => 0 });
  });
  afterEach(async () => { await page.close(); });

  const runFrameImmediately = () => Object.defineProperty(page.window, "requestAnimationFrame", { configurable: true, value: (cb: () => void) => { cb(); return 0; } });

  function focusControl(className: string, call?: string) {
    const { document } = page.window;
    const header = document.createElement("header");
    header.className = "app-header";
    const button = document.createElement("button");
    button.className = className;
    if (call !== undefined) {
      const focus = button.focus.bind(button);
      Object.defineProperties(button, { getClientRects: { configurable: true, value: () => [{}] }, focus: { configurable: true, value: () => { calls.push(call); focus(); } } });
    }
    header.append(button); document.body.append(header);
    return button;
  }

  const show = () => { calls.push("show"); };
  const enter = () => { calls.push("enter"); };
  const setDrawerOpen = (o: boolean) => { calls.push(`drawer ${o}`); };
  const hideFile = () => { calls.push("hide file"); };
  const open = () => { calls.push("open"); };
  function Probe(place: Place) {
    shell = useInboxShell({ thread: null, ...place, here: () => place.here ?? null, show, enter, setDrawerOpen, hideFile });
    return null;
  }
  const draw = (patch: Partial<Place> = {}) => page.render(createElement(Probe, { ...BASE, ...patch }));

  it("enters inbox cleanly on desktop, wide windows, non-row panes, and phones", async () => {
    await draw(); expect(calls).toEqual([]);
    await run(() => shell.enterInbox());
    expect(calls).toEqual(["drawer false", "hide file", "enter", "show"]);

    calls = [];
    await draw({ here: "local:p1", wide: true, open });
    await run(() => shell.enterInbox());
    expect(calls).toEqual(["drawer false", "hide file", "enter", "show"]);
    await draw({ inMode: true, shown: true, here: "local:p1", wide: true, open });
    expect(calls.filter((c) => c === "open")).toEqual(["open"]);

    calls = [];
    await draw({ selectedPaneId: "p2", here: null, wide: true, open });
    await run(() => shell.enterInbox());
    await draw({ inMode: true, shown: true, selectedPaneId: "p2", here: null, wide: true, open });
    expect(calls).not.toContain("open");

    const classicOn = (p: string): Partial<Place> => ({ inMode: false, shown: false, selectedPaneId: p, here: `local:${p}`, open });
    const listOf = (p: string): Partial<Place> => ({ ...classicOn(p), inMode: true, shown: true });
    const threadOf = (p: string): Partial<Place> => ({ ...classicOn(p), inMode: true, thread: `local:${p}` });
    calls = [];
    await draw(classicOn("p1")); await run(() => shell.enterInbox()); await draw(listOf("p1"));
    expect(calls).not.toContain("open");
    await draw(threadOf("p1")); await draw(classicOn("p1")); calls = [];
    await run(() => shell.enterInbox()); await draw(listOf("p1"));
    expect(calls.filter((c) => c === "open")).toEqual(["open"]);
    await draw(threadOf("p1")); await draw(classicOn("p2")); calls = [];
    await run(() => shell.enterInbox()); await draw(listOf("p2"));
    expect(calls).not.toContain("open");
  });

  it("tracks returnTo across list/thread transitions, missing panes, and drawer closing", async () => {
    await draw({ inMode: true, thread: "local:p1" }); expect(shell.returnTo).toBeNull();
    await draw({ inMode: true, shown: true, thread: null }); expect(shell.returnTo).toBe("local:p1");
    await draw({ inMode: true, selectedPaneId: "p2", thread: "local:p2" }); expect(shell.returnTo).toBeNull();
    await draw({ selectedPaneId: "p2", thread: null });
    await draw({ inMode: true, shown: true, selectedPaneId: "p2", thread: null }); expect(shell.returnTo).toBeNull();

    await draw({ inMode: true, selectedPaneId: null, linkLanded: false, thread: null });
    await draw({ inMode: true, shown: true, selectedPaneId: "p9", thread: null }); expect(shell.returnTo).toBeNull();

    calls = [];
    await draw(); await draw({ inMode: true });
    expect(calls).toEqual(["drawer false"]);
  });

  it("shows the list for a mode with no pane once the page's link has landed", async () => {
    await draw({ inMode: true, selectedPaneId: null, linkLanded: false });
    expect(calls).toEqual(["drawer false"]);
    await draw({ inMode: true, selectedPaneId: null, linkLanded: true });
    expect(calls).toEqual(["drawer false", "show"]);
    await draw({ inMode: true, shown: true, selectedPaneId: null });
    await draw({ inMode: true, selectedPaneId: "p1" });
    expect(calls).toEqual(["drawer false", "show"]);
  });

  it("restores lost focus to classic toggle on exit and leaves existing focus alone", async () => {
    runFrameImmediately();
    focusControl("drawer-toggle", "focus toggle");
    const other = focusControl("other");
    await draw({ inMode: true, shown: true }); calls = [];
    await draw(); expect(calls).toEqual(["focus toggle"]);
    await draw({ inMode: true }); calls = [];
    await run(() => other.focus());
    await draw(); expect(calls).toEqual([]);
  });

  it("restores lost focus to thread Back on entry and leaves existing focus alone", async () => {
    runFrameImmediately();
    focusControl("inbox-back", "focus back");
    const other = focusControl("other");
    await draw({ inMode: true, thread: "local:p1" }); expect(calls).toEqual(["drawer false"]);
    await draw({ inMode: true, shown: true, thread: null }); calls = [];
    await draw({ inMode: true, thread: "local:p1" }); expect(calls).toEqual(["focus back"]);
    await draw({ inMode: true, selectedPaneId: "p2", thread: "local:p2" }); expect(calls).toEqual(["focus back"]);
    await draw({ inMode: true, shown: true, selectedPaneId: "p2", thread: null }); calls = [];
    await run(() => other.focus());
    await draw({ inMode: true, thread: "local:p1" }); expect(calls).toEqual([]);
  });

  it("focuses composer under fine pointer and Back under coarse pointer when opening a thread", async () => {
    runFrameImmediately();
    const back = focusControl("inbox-back", "focus back"), composer = focusControl("composer");
    let coarse = false;
    Object.defineProperty(page.window, "matchMedia", { configurable: true, value: (q: string) => ({ matches: q === "(pointer: coarse)" && coarse }) });
    const focusInput = () => { calls.push("focus input"); composer.focus(); };
    for (const pointer of ["fine", "coarse"] as const) {
      coarse = pointer === "coarse";
      await draw({ focusInput });
      await draw({ inMode: true, shown: true, focusInput });
      calls = [];
      await run(() => { back.blur(); composer.blur(); });
      await draw({ inMode: true, thread: "local:p1", focusInput });
      expect(calls).toEqual(pointer === "fine" ? ["focus input"] : ["focus back"]);
      await draw({ focusInput });
    }
  });
});

describe("useInbox", () => {
  let page: Page, inbox: ReturnType<typeof useInbox>, phone: boolean, backs: number;
  const drawerOpenRef: RefObject<boolean> = { current: false };
  const paneLink: AppLink = { machine: "local", workspace: "w1", pane: "p1", view: "chat", settings: null };

  const resetPage = async (isPhone = true) => {
    if (page) await page.close();
    page = openPage(); phone = isPhone; backs = 0; drawerOpenRef.current = false;
    Object.defineProperty(page.window, "matchMedia", { configurable: true, value: () => ({ matches: phone, addEventListener() {}, removeEventListener() {} }) });
    Object.defineProperty(page.window.history, "back", { configurable: true, value: () => { backs += 1; } });
  };
  beforeEach(() => resetPage(true));
  afterEach(async () => { await page.close(); });

  async function mount(on: boolean, initialLink: AppLink | null = null) {
    function Probe() { inbox = useInbox({ on, initialLink, drawerOpenRef }); return null; }
    await page.render(createElement(Probe));
  }

  it("opens cold with stable readers and opening count across leave/show, and works at desktop widths", async () => {
    await mount(true);
    expect([inbox.enabled, inbox.shown, inbox.cold, inbox.coveredRef.current, inbox.focus.opening]).toEqual([true, true, true, true, 1]);
    const qReads = inbox.questionReads, sReads = inbox.summaryReads, taken = inbox.focus.taken;
    expect(qReads).toBeInstanceOf(QuestionReads);
    expect(sReads).toBeInstanceOf(SummaryReads);
    await run(() => inbox.leave());
    expect([inbox.shown, inbox.cold, inbox.coveredRef.current, inbox.focus.opening]).toEqual([false, false, false, 1]);
    await run(() => inbox.show());
    expect([inbox.shown, inbox.cold, inbox.focus.opening]).toEqual([true, false, 2]);
    await run(() => inbox.show());
    expect([inbox.focus.opening, inbox.focus.taken, inbox.questionReads, inbox.summaryReads]).toEqual([2, taken, qReads, sReads]);

    await resetPage(false);
    await mount(true);
    expect([inbox.enabled, inbox.shown, inbox.cold]).toEqual([true, true, true]);
    await run(() => inbox.leave());
    expect([inbox.enabled, inbox.shown]).toEqual([true, false]);
  });

  it("stays off when disabled, starts closed on a pane link, and covers pane when drawer opens", async () => {
    await mount(false);
    await run(() => inbox.show());
    expect([inbox.enabled, inbox.shown]).toEqual([false, false]);

    await mount(true, paneLink);
    expect([inbox.enabled, inbox.shown, inbox.focus.opening]).toEqual([true, false, 0]);
    drawerOpenRef.current = true;
    expect(inbox.coveredRef.current).toBe(true);
    await run(() => inbox.back());
    expect(inbox.focus.opening).toBe(1);
  });

  it("persists filter, search and scroll in sessionStorage and falls back on malformed data", async () => {
    page.window.sessionStorage.setItem(INBOX_LIST_KEY, JSON.stringify({ filter: "blocked", query: "pay", scroll: 120 }));
    await mount(true);
    expect([inbox.filter, inbox.query, inbox.scroll.current]).toEqual(["blocked", "pay", 120]);
    await run(() => inbox.setFilter("done"));
    expect(JSON.parse(page.window.sessionStorage.getItem(INBOX_LIST_KEY) ?? "null")).toEqual({ filter: "done", query: "pay", scroll: 120 });
    inbox.scroll.current = 300;
    await run(() => page.window.dispatchEvent(new page.window.Event("pagehide")));
    expect(JSON.parse(page.window.sessionStorage.getItem(INBOX_LIST_KEY) ?? "null")).toEqual({ filter: "done", query: "pay", scroll: 300 });

    await resetPage(true);
    page.window.sessionStorage.setItem(INBOX_LIST_KEY, JSON.stringify({ filter: "everything", query: 4, scroll: -5 }));
    await mount(true);
    expect([inbox.filter, inbox.query, inbox.scroll.current]).toEqual(["all", "", 0]);
  });

  it("opens in place without history entry, and deduplicates history.back() until popstate, pageshow, or show", async () => {
    await mount(true, paneLink);
    page.window.history.replaceState({ other: true }, "");
    await run(() => inbox.back());
    expect([inbox.shown, backs]).toEqual([true, 0]);

    for (const resume of [
      () => run(() => page.window.dispatchEvent(new page.window.Event("popstate"))),
      () => run(() => page.window.dispatchEvent(new page.window.Event("pageshow"))),
      async () => { await run(() => inbox.show()); await run(() => inbox.leave()); },
    ]) {
      await resetPage(true);
      await mount(true, paneLink);
      page.window.history.replaceState({ [INBOX_FROM_KEY]: true }, "");
      await run(() => { inbox.back(); inbox.back(); });
      expect([backs, inbox.shown]).toEqual([1, false]);
      await run(() => inbox.back());
      expect(backs).toBe(1);
      await resume();
      await run(() => inbox.back());
      expect(backs).toBe(2);
    }
  });
});
