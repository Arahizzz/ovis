import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { act, createElement, type ComponentProps } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { stubProperties } from "../lib/test-helpers.ts";

import * as i18n from "../lib/i18n.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { ChatView } from "./ChatView.tsx";
import { loadChatTimeline } from "./chatTimelineLoader.ts";

class Scroller {
  clientHeight = 758;
  clientWidth = 600;
  scrollHeight = 2000;
  top = 0;
  get scrollTop(): number { return this.top; }
  set scrollTop(value: number) { this.top = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight)); }
}

let page: Page;
let scroller: Scroller;
let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;
const translateEnglish: i18n.Translate = (key, vars) => i18n.translate("en", key, vars);
const observers = new Set<TestResizeObserver>();
const listResize = Symbol.for("ovis.test.legendListResize");
class TestResizeObserver {
  readonly targets = new Set<Element>();
  constructor(readonly callback: (entries: readonly ResizeObserverEntry[]) => void) {}
  observe(target: Element) { this.targets.add(target); observers.add(this); }
  unobserve(target: Element) {
    this.targets.delete(target);
    if (this.targets.size === 0) observers.delete(this);
  }
  disconnect() { this.targets.clear(); observers.delete(this); }
}

const resize = (target: Element, height: number) => {
  const size = [{ blockSize: height, inlineSize: 600 }];
  const entries = [{ target, contentRect: new DOMRect(0, 0, 600, height), borderBoxSize: size, contentBoxSize: size, devicePixelContentBoxSize: size }];
  for (const observer of observers) if (observer.targets.has(target)) observer.callback(entries);
  const notify: unknown = Object.getOwnPropertyDescriptor(target, listResize)?.value;
  if (typeof notify === "function") notify(entries);
};
const box = () => page.one<HTMLDivElement>(".chat-view");
const scroll = () => {
  box().dispatchEvent(new page.window.Event("scroll") as unknown as Event);
  box().dispatchEvent(new page.window.Event("scrollend") as unknown as Event);
};
const jumps = () => page.container.querySelectorAll('[aria-label="Jump to latest"]');
const pointer = (type: string, clientY: number, clientX = 601) =>
  box().dispatchEvent(new page.window.PointerEvent(type, { bubbles: true, clientY, clientX, buttons: 1, button: 0, pointerType: "mouse" }) as unknown as Event);
const measure = (height: number) => {
  const row = page.one("[data-chat-row]");
  const targets = new Set([...observers].flatMap((observer) => [...observer.targets]));
  let target = row.parentElement;
  while (target !== null && target !== box() && !targets.has(target) && !Object.hasOwn(target, listResize)) target = target.parentElement;
  if (!target || target === box()) throw new Error("The list did not observe its item");
  resize(target, height);
};
const renderChat = (over: Partial<ComponentProps<typeof ChatView>> & { paneId: string }) =>
  page.render(createElement(SettingsProvider, null, createElement(ChatView, {
    refreshKey: 0, connected: true, ended: false, agent: null, agentStatus: "idle", ...over,
  })));
async function mountVirtualChat(paneId: string, pageScroll?: ComponentProps<typeof ChatView>["pageScroll"]) {
  await loadChatTimeline();
  fetchSpy.mockImplementation(Object.assign(async () => Response.json({ source: "grok-transcript", turns: [{ role: "assistant", parts: [{ kind: "text", text: "A transcript to read" }] }] }),
    { preconnect: globalThis.fetch.preconnect }));
  await renderChat({ paneId, pageScroll });
  box().style.lineHeight = "20px";
}

beforeEach(() => {
  page = openPage();
  spyOn(i18n, "useT").mockReturnValue(translateEnglish);
  scroller = new Scroller();
  const proto = page.window.HTMLElement.prototype;
  const bounds = proto.getBoundingClientRect;
  const query = proto.querySelector;
  const nativeScrollTo = proto.scrollTo;
  const isScroller = (el: HTMLElement) => el.classList.contains("chat-view");
  const px = (dim: "clientHeight" | "clientWidth" | "scrollHeight") => ({
    configurable: true,
    get(this: HTMLElement) { return isScroller(this) || (dim === "scrollHeight" && this.classList.contains("chat-transcript-virtual")) ? scroller[dim] : 0; },
  });
  Object.defineProperties(proto, {
    scrollTo: { configurable: true, value(this: HTMLElement, options: ScrollToOptions) {
      if (!isScroller(this)) return nativeScrollTo.call(this, options.left ?? this.scrollLeft, options.top ?? this.scrollTop);
      if (options.behavior === "instant" && options.top !== undefined) this.scrollTop = options.top;
    } },
    onscrollend: { configurable: true, value: null },
    clientHeight: px("clientHeight"), clientWidth: px("clientWidth"), scrollHeight: px("scrollHeight"),
    scrollTop: { configurable: true, get(this: HTMLElement) { return isScroller(this) ? scroller.scrollTop : 0; }, set(this: HTMLElement, top: number) { if (isScroller(this)) scroller.scrollTop = top; } },
    getBoundingClientRect: { configurable: true, value(this: HTMLElement) {
      return isScroller(this) ? new page.window.DOMRect(0, 0, scroller.clientWidth, scroller.clientHeight) : bounds.call(this);
    } },
    querySelector: { configurable: true, value(this: HTMLElement, selector: string) {
      const escaped = /^\[data-chat-row="(.*)"\]$/.exec(selector)?.[1];
      if (escaped === undefined) return query.call(this, selector);
      const key = escaped.replace(/\\(.)/g, "$1");
      return [...this.querySelectorAll("[data-chat-row]")].find((node) => node.getAttribute("data-chat-row") === key) ?? null;
    } },
  });
  page.window.innerWidth = 1440;
  stubProperties(page.window, { requestAnimationFrame: () => 1, cancelAnimationFrame: () => {} });
  page.mirrorGlobals(["Node", "Element", "HTMLElement", "HTMLDivElement", "DOMRect", "CSS", "WheelEvent", "KeyboardEvent", "PointerEvent", "TouchEvent", "MutationObserver"]);
  page.stubGlobals({
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    ResizeObserver: TestResizeObserver,
    getSelection: page.window.getSelection.bind(page.window),
  });
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () =>
    Response.json({ source: "scrollback", scrollback: "A transcript to read", messages: [], truncated: false }),
  { preconnect: globalThis.fetch.preconnect }));
});

afterEach(async () => {
  await page.close();
  mock.restore();
});

test.each(["wheel", "touch", "key", "scrollbar", "scrollbar track click", "layout", "returned"] as const)(
  "%s during a shrink keeps the reader's scroll; layout alone follows",
  async (input) => {
    await renderChat({ paneId: `shrink-${input}` });
    await act(async () => { scroll(); });
    expect(scroller.scrollTop).toBe(1242);

    await act(async () => {
      const wheel = () => box().dispatchEvent(new page.window.WheelEvent("wheel", { deltaY: -190, bubbles: true }) as unknown as Event);
      const touch = (type: string, y: number) => box().dispatchEvent(new page.window.TouchEvent(type, { bubbles: true, touches: [new page.window.Touch({ identifier: 0, target: box() as never, clientY: y })] }) as unknown as Event);
      switch (input) {
        case "wheel": wheel(); break;
        case "touch": touch("touchstart", 200); touch("touchmove", 390); break;
        case "key": box().dispatchEvent(new page.window.KeyboardEvent("keydown", { key: "PageUp", keyCode: 33, bubbles: true }) as unknown as Event); break;
        case "scrollbar": pointer("pointerdown", 600); pointer("pointermove", 410); break;
        case "scrollbar track click": pointer("pointerdown", 20); pointer("pointerup", 20); break;
        case "layout": break;
        case "returned": wheel(); scroller.scrollTop -= 190; scroll(); scroller.scrollTop += 190; scroll(); break;
        default: input satisfies never;
      }
      scroller.clientHeight = 627;
      resize(box(), scroller.clientHeight);
      expect(scroller.scrollTop).toBe(1373);
      scroller.scrollTop -= input === "scrollbar track click" ? 20 : 190;
      scroll();
    });

    const follows = input === "layout" || input === "returned";
    expect([scroller.scrollTop, jumps().length]).toEqual([follows ? 1373 : input === "scrollbar track click" ? 1353 : 1183, follows ? 0 : 1]);
  },
);

test("a mounted Chat withdraws its card watch during Terminal peek and restores it on return", async () => {
  const changes: boolean[] = [];
  const render = (covered: boolean) => renderChat({ paneId: "peek-watch", covered, onConversationWatch: (_id, enabled) => { changes.push(enabled); } });
  await render(false);
  await render(true);
  expect(changes).toEqual([true, false]);
  await render(false);
  expect(changes).toEqual([true, false, true]);
});

test("the open terminal preview follows the end when only the background wait footer appears", async () => {
  fetchSpy.mockImplementation(Object.assign(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("pane/conversation?")) return Response.json({ source: "scrollback", turns: [], unavailable: "unreadable" });
    if (url.includes("pane/read?")) return Response.json({ read: { text: "Terminal output" } });
    return Response.json({ commands: [], prompt: null });
  }, { preconnect: globalThis.fetch.preconnect }));
  const render = (backgroundWait: boolean) => renderChat({ paneId: "fallback-background-wait", agent: "claude", backgroundWait });
  await render(false);
  await act(async () => {
    const details = page.one<HTMLDetailsElement>(".chat-terminal-fallback");
    details.open = true;
    const toggle = details.ownerDocument.createEvent("Event");
    toggle.initEvent("toggle");
    details.dispatchEvent(toggle);
  });
  expect(page.one(".chat-terminal-fallback pre").textContent).toBe("Terminal output");

  const node = box();
  Object.defineProperties(node, {
    scrollHeight: { get: () => scroller.scrollHeight + (node.querySelector(".chat-activity-line") === null ? 0 : 24) },
    scrollTop: { get: () => scroller.top, set: (top: number) => { scroller.top = Math.max(0, Math.min(top, node.scrollHeight - node.clientHeight)); } },
  });
  const gap = () => node.scrollHeight - node.clientHeight - node.scrollTop;
  await act(async () => { node.scrollTop = node.scrollHeight; scroll(); });
  expect(gap()).toBe(0);
  await render(true);
  expect([page.one(".chat-activity-line").textContent, gap()]).toEqual(["Waiting for background tasks…", 0]);
});

test("handles first-open clamp catch-up, downward scrollbar track click, and one-pixel selection trim", async () => {
  scroller.scrollHeight = 1200;
  await mountVirtualChat("first-open");
  await act(async () => {
    scroller.scrollHeight = scroller.clientHeight; scroller.scrollTop = 0; scroll();
    scroller.scrollHeight = 1200; scroller.scrollTop = scroller.scrollHeight;
    scroller.scrollHeight = 2000; scroll();
  });
  expect([scroller.scrollTop, jumps().length]).toEqual([1242, 0]);

  await page.render(null);
  scroller = new Scroller();
  scroller.scrollTop = scroller.scrollHeight;
  await mountVirtualChat("scrollbar-track-down");
  await act(async () => { scroll(); });
  await act(async () => {
    scroller.scrollHeight += 600;
    for (const type of ["pointerdown", "pointerup"]) {
      const event = new page.window.PointerEvent(type, { clientX: 601, clientY: scroller.clientHeight - 1, button: 0, buttons: type === "pointerdown" ? 1 : 0, pointerType: "mouse" });
      Object.defineProperty(event, "target", { get: () => box() });
      page.window.document.dispatchEvent(event);
    }
    scroller.scrollTop += 100; scroll();
  });
  expect([scroller.scrollTop, jumps().length]).toEqual([1342, 0]);

  await page.render(null);
  scroller = new Scroller();
  scroller.scrollTop = scroller.scrollHeight;
  await mountVirtualChat("selection-trim");
  await act(async () => { pointer("pointerdown", 20, 10); scroller.scrollHeight += 61; scroll(); });
  await act(async () => { scroller.scrollHeight -= 1; scroller.scrollTop -= 1; scroll(); });
  expect([scroller.scrollTop, jumps().length]).toEqual([1241, 0]);
});

test.each(["wheel", "input-less"] as const)(
  "a late virtual list correction keeps following, but %s scrolling leaves the end",
  async (input) => {
    scroller.scrollTop = scroller.scrollHeight;
    await mountVirtualChat(`late-list-correction-${input}`);
    await act(async () => { scroll(); });
    expect(scroller.scrollTop).toBe(1242);

    await act(async () => { measure(121); scroller.scrollTop -= 61; });
    expect([jumps().length, scroller.scrollTop]).toEqual([0, 1242]);

    if (input === "wheel") {
      await act(async () => {
        box().dispatchEvent(new page.window.WheelEvent("wheel", { deltaY: -190, bubbles: true }) as unknown as Event);
        scroller.scrollTop -= 61;
        scroll();
      });
    } else {
      await act(async () => { scroller.scrollTop -= 30; scroll(); });
      expect(jumps()).toHaveLength(0);
      await act(async () => { scroller.scrollTop -= 31; scroll(); });
    }
    expect([jumps().length, scroller.scrollTop]).toEqual([1, 1181]);
  },
);

test.each(["from the bottom", "clamped at the history start"] as const)(
  "pane PageUp %s leaves the reader away through a list measurement",
  async (start) => {
    const pageScroll: { current: ((direction: -1 | 1) => void) | null } = { current: null };
    scroller.scrollTop = scroller.scrollHeight;
    await mountVirtualChat(`page-up-${start}`, pageScroll);
    if (pageScroll.current === null) throw new Error("Chat paging did not mount");
    await act(async () => { scroll(); });
    expect(scroller.scrollTop).toBe(1242);

    await act(async () => {
      if (start === "clamped at the history start") scroller.scrollTop = 0;
      pageScroll.current?.(-1);
    });
    const paged = start === "from the bottom" ? 504 : 0;
    expect([scroller.scrollTop, jumps().length]).toEqual([paged, 1]);
    await act(async () => { measure(121); });
    expect([scroller.scrollTop, jumps().length]).toEqual([paged, 1]);
  },
);
