import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from "bun:test";
import { act, createElement } from "react";
import type { PaneScrollInfo } from "../../shared/protocol.ts";
import type { GhosttyTerminal } from "../lib/ghostty/terminal.ts";
import * as machineContext from "../lib/machineContext.tsx";
import { openPage, type Page } from "../lib/page.fixture.ts";
import * as settingsModule from "../lib/settings.ts";
import { SCROLL_POLL_BUSY_MS } from "../lib/terminalViewport.ts";
import { ViewportIntentGate } from "../lib/viewportIntent.ts";
import { TerminalViewportTools } from "./TerminalViewportTools.tsx";
import ORDERS from "./TerminalViewportTools.orders.json";

const ROWS = 24;
/** a page moves the viewport less one overlap row (pageScrollDistance) */
const PAGE = ROWS - 1;
const metrics = (max: number, offset = 0): PaneScrollInfo => ({ offset_from_bottom: offset, max_offset_from_bottom: max, viewport_rows: ROWS });

function openToolsPage(): Page {
  const page = openPage();
  Object.defineProperty(page.window.document, "visibilityState", { configurable: true, value: "visible" });
  jest.useFakeTimers();
  page.mirrorGlobals(["Event", "CustomEvent"]);
  page.stubGlobals({ ResizeObserver: class { observe() {} disconnect() {} } });
  spyOn(settingsModule, "useSettings").mockReturnValue({
    settings: settingsModule.DEFAULT_SETTINGS, resolvedLanguage: "en",
  } as ReturnType<typeof settingsModule.useSettings>);
  return page;
}

function makeSimpleTerminal(page: Page, onWriteParsed: (listener: () => void) => void): GhosttyTerminal {
  const disposable = { dispose() {} };
  const terminalElement = page.window.document.createElement("div");
  Object.defineProperty(terminalElement, "getClientRects", { configurable: true, value: () => [new page.window.DOMRect(0, 0, 800, 600)] });
  return {
    cols: 80, rows: ROWS, element: terminalElement,
    buffer: { active: { viewportY: 0, baseY: 0, getLine: () => undefined } },
    onWriteParsed: (listener: () => void) => { onWriteParsed(listener); return disposable; },
    onScroll: () => disposable, onRender: () => disposable, onResize: () => disposable,
  } as unknown as GhosttyTerminal;
}

describe("a page held for a scroll read on stale zero-history metrics", () => {
  let page: Page;
  let reads: ((scroll: PaneScrollInfo) => void)[] = [];
  let scrolledTo: number[] = [];
  let applicationPages: number[] = [];
  let output: () => void = () => {};
  const pageScroll: { current: ((direction: -1 | 1) => void) | null } = { current: null };

  beforeEach(async () => {
    reads = []; scrolledTo = []; applicationPages = []; pageScroll.current = null;
    page = openToolsPage();
    spyOn(machineContext, "useMachineApi").mockReturnValue({
      fetchPaneScroll: () => new Promise<PaneScrollInfo>((resolve) => { reads.push(resolve); }),
      scrollPane: async (_pane: string, offset: number) => { scrolledTo.push(offset); return metrics(273, offset); },
    } as unknown as ReturnType<typeof machineContext.useMachineApi>);
    const terminal = makeSimpleTerminal(page, (listener) => { output = listener; });
    await page.render(createElement(TerminalViewportTools, {
      viewportIntent: new ViewportIntentGate(), terminal, paneId: "w1:p1", pageScroll,
      onApplicationPage: (direction) => { applicationPages.push(direction); },
      enabled: true, interactive: true, search: null, onError: (message) => { throw new Error(message); },
    }));
    await answer(metrics(0));
    await act(async () => { output(); });
  });

  afterEach(async () => {
    jest.useRealTimers();
    await page.close();
    jest.restoreAllMocks();
  });

  async function answer(scroll: PaneScrollInfo) {
    const resolve = reads.shift();
    expect(resolve).toBeDefined();
    await act(async () => { resolve!(scroll); for (let turn = 0; turn < 10; turn++) await Promise.resolve(); });
  }
  const advance = (ms: number) => act(async () => { jest.advanceTimersByTime(ms); });
  async function drain(max = 273) {
    for (let step = 0; step < 20; step++) {
      await advance(250);
      while (reads.length) await answer(metrics(max, scrolledTo.at(-1) ?? 0));
    }
  }

  it.each([
    ["scrolls the shell's history once when the read began in time but returns after the hold", 1100, 273, [PAGE], []],
    ["does not scroll the history when the read that began in time returns seconds later", 3100, 273, [], []],
    ["sends the page to the program once when the read began in time but returns after the hold", 1100, 0, [], [-1]],
    ["sends nothing to the program when the read that began in time returns seconds later", 3100, 0, [], []],
  ] as const)("%s", async (_title, delayMs, max, expectedScroll, expectedApp) => {
    await act(async () => { pageScroll.current!(-1); });
    await advance(0);
    expect(reads).toHaveLength(1);
    await advance(delayMs);
    await answer(metrics(max));
    expect(scrolledTo).toEqual([...expectedScroll]);
    expect(applicationPages).toEqual([...expectedApp]);
    await drain(max);
    expect(scrolledTo).toEqual([...expectedScroll]);
    expect(applicationPages).toEqual([...expectedApp]);
  });

  it("drops the page when the read that answers it began after the hold expired", async () => {
    await act(async () => { pageScroll.current!(-1); });
    await advance(0);
    expect(reads).toHaveLength(1);
    await act(async () => { output(); });
    await advance(1100);
    await answer(metrics(273));
    await advance(250);
    expect(reads).toHaveLength(1);
    await answer(metrics(273));
    await drain();
    expect([scrolledTo, applicationPages]).toEqual([[], []]);
  });
});

type HerdrState = { offset?: number; max?: number; alternateScreen?: boolean };
type OrderResult = { end: number; writes: number[]; program: string[] };
type OrderStep = { at: number } & (
  | { do: "read"; fail?: boolean }
  | { do: "wheel"; lines: number }
  | { do: "page"; direction: -1 | 1 }
  | { do: "output" | "resize" | "jumpToBottom" | "unmount" | "writeIfPending" | "writeAllPending" }
  | { do: "herdr"; state: HerdrState }
  | { do: "write"; fail?: boolean; bare?: boolean; moved?: HerdrState }
  | { do: "settle"; from: number; until: number; every: number }
  | { do: "settleSecondWrite"; from: number; until: number; every: number; writesFrom: number });
type Order = {
  id: string; title: string; start: Required<HerdrState>; steps: OrderStep[];
  main: OrderResult; fix?: OrderResult & { note: string };
};

function fakeHerdr(max: number, startOffset = 0) {
  let offset = startOffset, alternate = false;
  const reads: { resolve: (m: PaneScrollInfo) => void; reject: (error: Error) => void }[] = [];
  const writes: { target: number; resolve: (m: PaneScrollInfo) => void; reject: (error: Error) => void }[] = [];
  const targets: number[] = [];
  const current = (): PaneScrollInfo => alternate ? metrics(0, 0) : metrics(max, offset);
  const set = (state: HerdrState) => { offset = state.offset ?? offset; max = state.max ?? max; alternate = state.alternateScreen ?? alternate; };
  const nextWrite = () => {
    const write = writes.shift();
    if (!write) throw new Error("no scroll write is waiting");
    return write;
  };
  return {
    get offset() { return offset; },
    targets,
    enterAlternateScreen() { alternate = true; },
    set,
    api: {
      fetchPaneScroll: () => new Promise<PaneScrollInfo>((resolve, reject) => { reads.push({ resolve, reject }); }),
      scrollPane: (_pane: string, target: number) => {
        targets.push(target);
        return new Promise<PaneScrollInfo>((resolve, reject) => { writes.push({ target, resolve, reject }); });
      },
    },
    writing: () => writes.length > 0,
    answerWrite(moved?: HerdrState | null) {
      const write = nextWrite();
      if (!alternate) offset = Math.max(0, Math.min(max, write.target));
      if (moved) set(moved);
      write.resolve(moved === null ? null as unknown as PaneScrollInfo : current());
    },
    failWrite() { nextWrite().reject(new Error("herdr refused the scroll")); },
    answerReads() { for (const read of reads.splice(0)) read.resolve(current()); },
    failReads() { for (const read of reads.splice(0)) read.reject(new Error("herdr did not answer")); },
  };
}

describe("history scrolls by every wheel line while the view's own writes are slow, and page keys go where they did", () => {
  let page: Page;

  beforeEach(() => { page = openToolsPage(); });

  afterEach(async () => {
    jest.useRealTimers();
    await page.close();
    jest.restoreAllMocks();
  });

  async function mount(herdr: ReturnType<typeof fakeHerdr>, onApplicationWheel?: (lines: number) => boolean) {
    spyOn(machineContext, "useMachineApi").mockReturnValue(herdr.api as unknown as ReturnType<typeof machineContext.useMachineApi>);
    const written: (() => void)[] = [], resized: (() => void)[] = [], wheeled: (() => void)[] = [];
    const listener = () => ({ dispose() {} });
    const rect = { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 };
    const terminalElement = page.window.document.createElement("div");
    const screen = page.window.document.createElement("div");
    screen.className = "xterm-screen";
    terminalElement.append(screen);
    Object.defineProperty(terminalElement, "getClientRects", { configurable: true, value: () => [rect] });
    Object.defineProperty(screen, "getBoundingClientRect", { configurable: true, value: () => rect });
    const addListener = terminalElement.addEventListener.bind(terminalElement);
    Object.defineProperty(terminalElement, "addEventListener", { configurable: true, value: (type: string, callback: () => void) => {
      if (type === "wheel") wheeled.push(callback);
      addListener(type, callback);
    } });
    const terminal = {
      element: terminalElement, cols: 80, rows: ROWS,
      buffer: { active: { viewportY: 0, baseY: 0, getLine: () => undefined } },
      onWriteParsed: (callback: () => void) => { written.push(callback); return { dispose() {} }; },
      onScroll: listener, onRender: listener, onResize: (callback: () => void) => { resized.push(callback); return { dispose() {} }; },
    } as unknown as GhosttyTerminal;
    const lineScroll: { current: ((lines: number) => void) | null } = { current: null };
    const pageScroll: { current: ((direction: -1 | 1) => void) | null } = { current: null };
    const errors: string[] = [], programPages: number[] = [], programKeys: string[] = [];
    let start = 0;
    Object.defineProperty(page.container, "getBoundingClientRect", { configurable: true, value: () => rect });
    await page.render(createElement(TerminalViewportTools, {
      viewportIntent: new ViewportIntentGate(), terminal, paneId: "w1:p1", lineScroll, pageScroll,
      onApplicationPage: (direction: -1 | 1) => { programPages.push(direction); programKeys.push(`${direction}@${Date.now() - start}`); },
      ...(onApplicationWheel ? { onApplicationWheel } : {}),
      enabled: true, interactive: true, search: null, onError: (message: string) => { errors.push(message); },
    }));
    start = Date.now();
    const at = (ms: number) => act(async () => { if (start + ms > Date.now()) jest.advanceTimersByTime(start + ms - Date.now()); });
    return {
      errors, programPages, programKeys, at,
      wheel: (lines: number) => act(async () => { lineScroll.current!(lines); }),
      wheelEvent: (lines: number) => act(async () => { for (const cb of wheeled) cb(); lineScroll.current!(lines); }),
      page: (direction: -1 | 1) => act(async () => { pageScroll.current!(direction); }),
      jumpToBottom: () => act(async () => { page.one('[aria-label="Jump to bottom"]').click(); }),
      output: () => act(async () => { for (const cb of written) cb(); }),
      answerWrite: (moved?: HerdrState | null) => act(async () => { herdr.answerWrite(moved); }),
      failWrite: () => act(async () => { herdr.failWrite(); }),
      answerReads: () => act(async () => { herdr.answerReads(); }),
      failReads: () => act(async () => { herdr.failReads(); }),
      resize: () => act(async () => { for (const cb of resized) cb(); }),
      unmount: () => page.render(null),
      async answerAll(until: number) {
        while (herdr.writing()) await act(async () => { herdr.answerWrite(); });
        for (let ms = Date.now() - start + 100; ms <= until; ms += 100) {
          await at(ms);
          await act(async () => { herdr.answerReads(); });
          while (herdr.writing()) await act(async () => { herdr.answerWrite(); });
        }
      },
    };
  }

  /** Starts a wheel gesture, holds lines at 310+ ms, then answers the first two writes at 350 and 400 ms. */
  async function wheelAndHold(max: number, startOffset: number, step: number, held: [number, number][]) {
    const herdr = fakeHerdr(max, startOffset);
    const view = await mount(herdr);
    await view.answerReads();
    await view.at(10); await view.wheelEvent(step); await view.output();
    await view.at(100); await view.wheelEvent(step);
    for (const [ms, lines] of held) { await view.at(ms); await view.wheelEvent(lines); }
    await view.at(350); await view.answerWrite(); await view.output();
    await view.at(400); await view.answerWrite(); await view.output();
    return { herdr, view };
  }

  async function pageAfterSwitch(herdr: ReturnType<typeof fakeHerdr>) {
    const view = await mount(herdr);
    await view.answerReads();
    await view.at(10); await view.page(-1); await view.output();
    await view.at(200); herdr.enterAlternateScreen(); await view.output();
    await view.at(300); await view.page(-1);
    return view;
  }

  async function wheelAndPageDuringWrite(herdr: ReturnType<typeof fakeHerdr>) {
    const view = await mount(herdr);
    await view.answerReads();
    await view.at(10); await view.answerReads(); await view.wheel(3); await view.output();
    await view.at(10 + SCROLL_POLL_BUSY_MS + 50); await view.wheel(3); await view.page(-1);
    await view.at(400);
    return view;
  }

  async function mountAppWheel({ alternate = true, take = true, read = true } = {}) {
    const herdr = fakeHerdr(300);
    if (alternate) herdr.enterAlternateScreen();
    const asked: number[] = [];
    const view = await mount(herdr, (lines) => { asked.push(lines); return take; });
    if (read) await view.answerReads();
    return { herdr, view, asked };
  }

  it("applies every wheel line asked while the view's writes outlast the busy cadence, though the wheel keeps reads waiting past the hold", async () => {
    const herdr = fakeHerdr(300);
    const view = await mount(herdr);
    await view.answerReads();
    let asked = 0;
    const wheel = async () => { asked += 3; await view.wheel(3); };
    await view.at(10); await wheel();
    expect(herdr.writing()).toBe(true);
    await view.output();
    await view.at(100); await wheel();
    await view.at(10 + SCROLL_POLL_BUSY_MS + 40); await wheel();
    for (let ms = 350; ms <= 1500; ms += 50) {
      await view.at(ms); await wheel();
      if (herdr.writing()) await view.answerWrite();
      await view.output();
    }
    await view.answerAll(3000);
    expect([herdr.offset, herdr.targets.at(-1), view.errors]).toEqual([asked, asked, []]);
  });

  it("holds a line and a page on stale metrics while nothing of the view is in flight, until a read", async () => {
    const herdr = fakeHerdr(300);
    const view = await mount(herdr);
    await view.answerReads();
    await view.output();
    await view.at(10 + SCROLL_POLL_BUSY_MS + 40); await view.wheel(3); await view.page(-1);
    await view.at(10 + SCROLL_POLL_BUSY_MS + 50);
    expect(herdr.targets).toEqual([]);
    await view.answerAll(3000);
    expect(herdr.offset).toBe(herdr.targets[0]! + 3);
    expect(view.programPages).toEqual([]);
  });

  it("gives a page key pressed during a write past the program's switch to its alternate screen to the program after a read", async () => {
    const herdr = fakeHerdr(300);
    const view = await pageAfterSwitch(herdr);
    await view.answerAll(3000);
    expect([herdr.targets, view.programPages]).toEqual([[herdr.targets[0]!], [-1]]);
  });

  it("drops that page key when the write is answered only after the hold has passed", async () => {
    const herdr = fakeHerdr(300);
    const view = await pageAfterSwitch(herdr);
    await view.at(3000);
    await view.answerAll(6000);
    expect([herdr.targets, view.programPages]).toEqual([[herdr.targets[0]!], []]);
  });

  it("gives that page key to the program after a read when the write fails", async () => {
    const herdr = fakeHerdr(300);
    const view = await pageAfterSwitch(herdr);
    await view.at(400); await view.failWrite();
    await view.answerAll(3000);
    expect([view.errors.length, view.programPages]).toEqual([1, [-1]]);
  });

  it("gives that page key to the program after a read though Jump to bottom comes before the write's answer", async () => {
    const herdr = fakeHerdr(300);
    const view = await mount(herdr);
    await view.answerReads();
    await view.at(10); await view.page(-1); await view.output();
    await view.at(20); await view.answerWrite();
    await view.at(30); await view.page(-1); await view.output();
    await view.at(150); herdr.enterAlternateScreen(); await view.output();
    await view.at(300); await view.page(-1);
    await view.at(350); await view.jumpToBottom();
    await view.answerAll(3000);
    expect([herdr.targets, view.programPages]).toEqual([[23, 46, 0], [-1]]);
  });

  it("gives a page key pressed with a wheel line during a write the page path after a read, though the next write would outlast its hold", async () => {
    const herdr = fakeHerdr(300);
    const view = await wheelAndPageDuringWrite(herdr);
    await view.answerWrite();
    await view.at(1100);
    await view.answerAll(4000);
    expect([herdr.targets, herdr.offset]).toEqual([[3, 26, 29], 29]);
  });

  it("applies a wheel line asked on stale metrics during a write that fails, after a read", async () => {
    const herdr = fakeHerdr(300);
    const view = await mount(herdr);
    await view.answerReads();
    await view.at(10); await view.wheel(3); await view.output();
    await view.at(10 + SCROLL_POLL_BUSY_MS + 40); await view.wheel(3);
    await view.failWrite();
    await view.answerAll(3000);
    expect([view.errors.length, herdr.offset]).toEqual([1, 3]);
  });

  it("applies a line held with a page after the page, from where herdr's view moved before the answer", async () => {
    const herdr = fakeHerdr(300);
    const view = await wheelAndPageDuringWrite(herdr);
    await view.answerWrite({ offset: 12 });
    await view.answerAll(3000);
    expect([herdr.targets, herdr.offset]).toEqual([[3, 35, 38], 38]);
  });

  it("applies a line held with a page after the page, though the write's answer carries no metrics", async () => {
    const herdr = fakeHerdr(300);
    const view = await wheelAndPageDuringWrite(herdr);
    await view.answerWrite(null);
    await view.answerAll(3000);
    expect(herdr.offset).toBe(29);
  });

  it("leaves held lines that would pass the top to the read, which knows how far the history has grown, as main", async () => {
    const { herdr, view } = await wheelAndHold(100, 93, 3, [[310, 5]]);
    await view.at(425); herdr.set({ max: 120 }); await view.output();
    await view.at(450); await view.wheelEvent(3);
    await view.at(500); await view.answerWrite(); await view.output();
    await view.answerAll(2500);
    expect(herdr.offset).toBe(105);
  });

  it("leaves held lines that would pass the top to the read, so a PageDown in between lands as on main", async () => {
    const { herdr, view } = await wheelAndHold(100, 91, 3, [[310, 3]]);
    await view.at(450); await view.wheelEvent(3); await view.output();
    await view.at(720); await view.page(1);
    await view.at(750); await view.answerWrite();
    await view.answerAll(2500);
    expect(herdr.offset).toBe(80);
  });

  it("leaves held lines against a later line's direction to the read, so the view first moves the way of that line", async () => {
    const { herdr, view } = await wheelAndHold(300, 50, 3, [[310, 3], [320, 3]]);
    await view.at(450); await view.wheelEvent(-3);
    await view.at(500); await view.answerWrite();
    expect(herdr.offset).toBe(53);
    await view.answerAll(1500);
    expect(herdr.offset).toBe(59);
  });

  it("leaves held lines to the read while a write is out, so its failure cannot drop them", async () => {
    const { herdr, view } = await wheelAndHold(300, 50, 3, [[310, 3]]);
    await view.at(450); await view.page(1);
    await view.at(460); await view.wheelEvent(3);
    await view.at(500); await view.failWrite();
    await view.answerAll(1500);
    expect(view.errors).toHaveLength(1);
    expect({ end: herdr.offset, writes: herdr.targets }).toEqual({ end: 59, writes: [53, 56, 33, 59] });
  });

  it("gives a page key to the program when main does, after a wheel whose held lines reached the bottom", async () => {
    const { herdr, view } = await wheelAndHold(100, 20, -3, [[310, -3], [320, -3], [330, -3], [340, -3]]);
    await view.at(450); await view.wheelEvent(-3);
    await view.at(900); await view.output();
    await view.at(1400); await view.answerWrite(); await view.output();
    expect(herdr.targets).toEqual([17, 14, 0]);
    await view.at(1650); await view.answerReads();
    await view.at(1700); await view.output();
    await view.at(1800); herdr.enterAlternateScreen(); await view.output();
    await view.at(2000); await view.answerReads();
    await view.at(2050); await view.page(-1);
    expect(view.programKeys).toEqual(["-1@2050"]);
  });

  it("hands wheel lines to the program when herdr keeps no history and the program takes them", async () => {
    const { herdr, view, asked } = await mountAppWheel();
    await view.at(10); await view.wheel(3);
    await view.at(20); await view.wheel(-3);
    await view.answerAll(3000);
    expect([asked, herdr.targets, view.errors]).toEqual([[3, -3], [], []]);
  });

  it("does not hand the program a wheel whose held lines cancelled out before the read", async () => {
    const { view, asked } = await mountAppWheel({ read: false });
    await view.at(10); await view.wheel(3);
    await view.at(20); await view.wheel(-3);
    await view.answerAll(3000);
    expect(asked).toEqual([]);
  });

  it("reads before handing the program a wheel on stale zero-history metrics, and scrolls the history it left", async () => {
    const { herdr, view, asked } = await mountAppWheel();
    await view.at(10); herdr.set({ alternateScreen: false }); await view.output();
    await view.at(10 + SCROLL_POLL_BUSY_MS + 40); await view.wheel(3);
    await view.answerAll(3000);
    expect([asked, herdr.offset, view.errors]).toEqual([[], 3, []]);
  });

  it("hands the program a wheel held on stale metrics while it repaints, after the read", async () => {
    const { herdr, view, asked } = await mountAppWheel();
    await view.at(10); await view.output();
    await view.at(10 + SCROLL_POLL_BUSY_MS + 40); await view.wheel(3); await view.output();
    await view.answerAll(3000);
    expect([asked, herdr.targets]).toEqual([[3], []]);
  });

  it("reads before handing the program a wheel when the program left its screen right after the read", async () => {
    const { herdr, view, asked } = await mountAppWheel({ read: false });
    await view.at(100); await view.answerReads();
    herdr.set({ alternateScreen: false }); await view.output();
    await view.at(200); await view.wheel(3);
    await view.answerAll(3000);
    expect([asked, herdr.offset]).toEqual([[], 3]);
  });

  it("keeps handing the program wheel lines while it repaints after each, without a read", async () => {
    const { herdr, view, asked } = await mountAppWheel();
    for (const ms of [100, 200, 300, 400]) { await view.at(ms); await view.wheel(3); await view.at(ms + 10); await view.output(); }
    expect([asked, herdr.targets]).toEqual([[3, 3, 3, 3], []]);
  });

  it("scrolls herdr's history without asking the program while there is history", async () => {
    const { herdr, view, asked } = await mountAppWheel({ alternate: false });
    await view.at(10); await view.wheel(3);
    await view.answerAll(3000);
    expect([asked, herdr.offset]).toEqual([[], 3]);
  });

  it("keeps a wheel line on herdr's path when the program does not take it", async () => {
    const { herdr, view, asked } = await mountAppWheel({ take: false });
    await view.at(10); await view.wheel(3);
    await view.answerAll(3000);
    expect([asked, herdr.targets, view.errors]).toEqual([[3], [0], []]);
  });

  async function runOrder(order: Order): Promise<OrderResult> {
    const herdr = fakeHerdr(order.start.max);
    herdr.set(order.start);
    const view = await mount(herdr);
    const answerWrites = async () => { while (herdr.writing()) await view.answerWrite(); };
    for (const step of order.steps) {
      await view.at(step.at);
      switch (step.do) {
        case "read": await (step.fail ? view.failReads() : view.answerReads()); break;
        case "wheel": await view.wheel(step.lines); break;
        case "page": await view.page(step.direction); break;
        case "output": await view.output(); break;
        case "resize": await view.resize(); break;
        case "jumpToBottom": await view.jumpToBottom(); break;
        case "unmount": await view.unmount(); break;
        case "herdr": herdr.set(step.state); break;
        case "write": await (step.fail ? view.failWrite() : view.answerWrite(step.bare ? null : step.moved)); break;
        case "writeIfPending": if (herdr.writing()) await view.answerWrite(); break;
        case "writeAllPending": await answerWrites(); break;
        case "settle":
          for (let ms = step.from; ms <= step.until; ms += step.every) { await view.at(ms); await view.answerReads(); await answerWrites(); }
          break;
        case "settleSecondWrite":
          for (let ms = step.from; ms <= step.until; ms += step.every) {
            await view.at(ms); await view.answerReads();
            if (ms >= step.writesFrom) await answerWrites();
          }
          break;
      }
    }
    return { end: herdr.offset, writes: herdr.targets, program: view.programKeys };
  }

  for (const order of ORDERS as Order[]) {
    const { note, ...fix } = order.fix ?? { note: "", ...order.main };
    it(`${order.id} ${note ? `differs from main in view movement only (${note})` : "as on main"}: ${order.title}`, async () => {
      const result = await runOrder(order);
      expect(result.program).toEqual(order.main.program);
      expect(result).toEqual(fix);
    });
  }
});

// The poll's pace under steady output, counted on the real component: herdr-core answers every read with no scroll
// position, and a view with none to follow reads no more often than one following the bottom (#5047).
describe("the scroll poll's pace while output flows", () => {
  let page: Page;
  let reads = 0;
  let output: () => void = () => {};
  let answer: () => Promise<PaneScrollInfo | null> = async () => null;

  async function readsOver10s(answered: () => Promise<PaneScrollInfo | null>): Promise<number> {
    answer = answered;
    const terminal = makeSimpleTerminal(page, (listener) => { output = listener; });
    await page.render(createElement(TerminalViewportTools, {
      viewportIntent: new ViewportIntentGate(), terminal, paneId: "w1:p1",
      enabled: true, interactive: true, search: null, onError: () => {},
    }));
    const tick = () => act(async () => { output(); jest.advanceTimersByTime(100); for (let turn = 0; turn < 10; turn++) await Promise.resolve(); });
    for (let step = 0; step < 30; step++) await tick();
    const before = reads;
    for (let step = 0; step < 100; step++) await tick();
    return reads - before;
  }

  beforeEach(() => {
    reads = 0;
    page = openToolsPage();
    spyOn(machineContext, "useMachineApi").mockReturnValue({
      fetchPaneScroll: () => { reads++; return answer(); },
      scrollPane: async () => null,
    } as unknown as ReturnType<typeof machineContext.useMachineApi>);
  });

  afterEach(async () => {
    jest.useRealTimers();
    await page.close();
    jest.restoreAllMocks();
  });

  it("reads a pane the server keeps no scroll position for no more often than one following the bottom", async () => {
    const bottom = await readsOver10s(async () => metrics(100));
    const none = await readsOver10s(async () => null);
    expect(bottom).toBeLessThan(10_000 / SCROLL_POLL_BUSY_MS / 2);
    expect(none).toBeLessThanOrEqual(bottom);
  });

  it("keeps the busy cadence while reads fail", async () => {
    const failing = await readsOver10s(async () => { throw new Error("offline"); });
    expect(failing).toBeGreaterThanOrEqual(10_000 / SCROLL_POLL_BUSY_MS / 2);
  });
});
