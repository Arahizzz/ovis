import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import { act, createElement, type ComponentProps } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { stubProperties } from "../lib/test-helpers.ts";

import { BrowserSidePanel, type BrowserSidePanelPane } from "./BrowserSidePanel.tsx";
import { useDesktopBrowser } from "../lib/desktopBrowser.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { getTransport, setTransport, type Transport } from "../lib/transport.ts";
import { RelayResourceTooLargeError } from "../lib/relay/resources.ts";
import { SETTINGS_STORAGE_KEY } from "../lib/themeBoot.ts";

let page: Page;
let transportBefore: Transport;
let pictures = 0;
const opened: number[] = [];

interface Stub {
  current: () => Promise<unknown>;
  onChange: (listener: (view: unknown) => void) => () => void;
  close: ReturnType<typeof jest.fn>;
  reveal: ReturnType<typeof jest.fn>;
  thumbnail: () => Promise<unknown>;
  agentPanes?: () => Promise<unknown>;
  tell: (view: unknown) => void;
}

function stub(current: () => Promise<unknown>): Stub {
  const listeners = new Set<(view: unknown) => void>();
  return {
    current,
    onChange: (l) => { listeners.add(l); return () => { listeners.delete(l); }; },
    close: jest.fn(),
    reveal: jest.fn(),
    thumbnail: async () => { pictures += 1; return "data:image/jpeg;base64,AAAA"; },
    tell: (v) => { for (const l of listeners) l(v); },
  };
}

const install = (bridge: Stub | undefined) => stubProperties(page.window, { ovisBrowser: bridge });
function Harness({ pane }: { pane: BrowserSidePanelPane | null }) {
  const browser = useDesktopBrowser();
  return browser === null ? null : createElement(BrowserSidePanel, { browser, pane, agentOf: (id) => id === "w1:p1" ? "claude" : null, onOpen: (tab) => opened.push(tab) });
}
const render = (pane: BrowserSidePanelPane | null = null) => page.render(createElement(SettingsProvider, { children: createElement(Harness, { pane }) }));
const renderServer = (server: NonNullable<ComponentProps<typeof BrowserSidePanel>["server"]>, extra: Partial<ComponentProps<typeof BrowserSidePanel>> = {}) =>
  page.render(createElement(SettingsProvider, { children: createElement(BrowserSidePanel, { browser: null, server, pane: null, agentOf: () => null, onOpen: () => {}, ...extra }) }));
const setVisibility = async (state: "hidden" | "visible", dispatch = false) => {
  stubProperties(page.window.document, { visibilityState: state });
  if (dispatch) await act(async () => { page.window.document.dispatchEvent(new page.window.Event("visibilitychange")); });
};

const view = {
  tabs: [
    { id: 1, profile: "mine", address: "https://mine.example/", title: "Mine", loading: false, held: false },
    { id: 2, profile: "agent", address: "https://agent.example/", title: "Agent tab", loading: false, held: false, owner: "w1:p1" },
  ],
  results: [{ id: "r1", kind: "download", name: "report.pdf", at: 1_700_000_000_000, bytes: 10, done: true, tab: 2, profile: "agent" }],
};
const emptyView = { tabs: [], results: [] };
const claudePane: BrowserSidePanelPane = { id: "w1:p1", agent: "claude", status: "idle" };
const startedMsg = "This Claude Code was started without the Ovis browser, so it uses its own browser tools. Start a new Claude Code from Ovis to give it this one.";

beforeEach(() => {
  page = openPage();
  transportBefore = getTransport();
  pictures = 0;
  opened.length = 0;
  jest.useFakeTimers();
});

afterEach(async () => {
  jest.useRealTimers();
  setTransport(transportBefore);
  await page.close();
  jest.restoreAllMocks();
});

test("shows nothing without the desktop app's bridge, or while main answers that the browser is off", async () => {
  install(undefined);
  await render();
  expect(page.container.childNodes).toHaveLength(0);
  await page.render(null);
  install(stub(async () => null));
  await render();
  expect(page.container.childNodes).toHaveLength(0);
});

test("follows main's changes, and keeps an off main sent over an older answer still on its way", async () => {
  let answer: (value: unknown) => void = () => {};
  const bridge = stub(() => new Promise((resolve) => { answer = resolve; }));
  install(bridge);
  await render();
  await act(async () => { bridge.tell(null); });
  await act(async () => { answer(view); });
  expect(page.container.childNodes).toHaveLength(0);
  await act(async () => { bridge.tell(view); });
  expect(page.container.querySelectorAll('[class="browser-side-card"]')).toHaveLength(1);
});

test("lists agent tabs only, opens one large from its card, closes one with x and shows a kept file in its folder", async () => {
  const bridge = stub(async () => view);
  install(bridge);
  await render();
  expect([
    [...page.container.querySelectorAll('[class="browser-side-card"]')].map((c) => c.getAttribute("aria-label")),
    page.one('[class="browser-side-card"] [class="browser-side-card-title"]').textContent,
  ]).toEqual([["Claude Code"], "Claude Code"]);
  await act(async () => { page.one('[class="browser-side-card"] [class="browser-side-card-open"]').click(); });
  expect(opened).toEqual([2]);
  await act(async () => { page.one('[class="browser-side-card"] [aria-label="Close tab"]').click(); });
  expect(bridge.close).toHaveBeenCalledWith(2);
  await act(async () => { page.one('[class="browser-side-result"]').click(); });
  expect(bridge.reveal).toHaveBeenCalledWith("r1");
});

test("takes card pictures on a timer, stops on unmount, drops after 3 misses, and respects visibility", async () => {
  install(stub(async () => view));
  await render();
  const first = pictures;
  await act(async () => { jest.advanceTimersByTime(8_000); });
  expect(pictures).toBe(first + 2);
  await page.render(null);
  await act(async () => { jest.advanceTimersByTime(8_000); });
  expect(pictures).toBe(first + 2);

  const bridge = stub(async () => view);
  let answer: string | null = "data:image/jpeg;base64,AAAA";
  bridge.thumbnail = async () => answer;
  install(bridge);
  await render();
  const imgs = () => page.one('[class="browser-side-card-shot"]').querySelectorAll("img").length;
  expect(imgs()).toBe(1);
  answer = null;
  await act(async () => { jest.advanceTimersByTime(8_000); });
  expect(imgs()).toBe(1);
  await act(async () => { jest.advanceTimersByTime(4_000); });
  expect(imgs()).toBe(0);

  await page.render(null);
  pictures = 0;
  install(stub(async () => view));
  await setVisibility("hidden");
  await render();
  await act(async () => { jest.advanceTimersByTime(8_000); });
  expect(pictures).toBe(0);
  await setVisibility("visible", true);
  expect(pictures).toBe(1);
});

test.each([
  ["Claude pane asks once per status", { id: "w1:p1", agent: "claude", status: "working" as const }, 1],
  ["non-Claude pane asks nothing", { id: "w1:p2", agent: "codex", status: "working" as const }, 0],
])("artifacts fetch: %s", async (_name, pane, calls) => {
  const fetch = jest.spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => Response.json({ artifacts: [] }), globalThis.fetch));
  install(stub(async () => view));
  await render(pane);
  if (calls === 0) expect(fetch.mock.calls.map(([input]) => String(input))).toEqual(["/api/browser/steps"]);
  // the cards' picture timer and the agents' steps run on; the pages are still asked for once, however long the panel stays
  await act(async () => { jest.advanceTimersByTime(600_000); });
  expect(fetch.mock.calls.filter(([input]) => !String(input).includes("/browser/steps"))).toHaveLength(calls);
});

test.each([
  ["no agent configured", null, "Settings → Browser", false],
  ["Claude configured to browse here", { agentBrowserTools: { claude: "ovis", codex: "playwright" } }, "Claude Code browses here from its next start. Ask it to open a page.", true],
])("empty tabs hint when %s", async (_name, settings, expected, exact) => {
  if (settings) page.window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  install(stub(async () => emptyView));
  await render();
  const line = page.one(".browser-side-section:last-of-type .browser-side-empty").textContent;
  if (exact) expect(line).toBe(expected); else expect(line).toContain(expected);
});

test("shows another PC's server browser tabs with pictures, opens a tab large, and downloads results with relay errors", async () => {
  jest.useRealTimers();
  const asked: string[] = [];
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: string | URL | Request) => {
    asked.push(new URL(String(input), "http://localhost").pathname);
    return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), { headers: { "content-type": "image/jpeg" } });
  }, { preconnect: globalThis.fetch.preconnect }));
  const tabs = [{ id: "T1", title: "Ovis test shop", address: "http://shop.localhost:47812/", owner: "w1:p1", agent: "claude" }];
  await renderServer({ machineId: "p620", name: "P620", tabs });
  const shown = () => page.container.querySelector('article[aria-label="Claude Code"] img');
  await act(() => shown() !== null ? Promise.resolve() : new Promise<void>((done, failed) => {
    const timer = setTimeout(() => { watch.disconnect(); failed(new Error("no picture")); }, 5000);
    const watch = new page.window.MutationObserver(() => { if (shown() !== null) { clearTimeout(timer); watch.disconnect(); done(); } });
    watch.observe(page.container as unknown as Parameters<typeof watch.observe>[0], { childList: true, subtree: true });
  }));
  const card = page.one('article[aria-label="Claude Code"]');
  expect([page.one("#browser-side-tabs").textContent?.includes("P620"), card.textContent?.includes("Ovis test shop"), card.querySelector(".browser-side-card-close"), card.querySelector("button"), [...asked].sort()])
    .toEqual([true, true, null, null, ["/api/machines/p620/browser/steps", "/api/machines/p620/browser/tabs/T1/picture"]]);
  expect(card.querySelector("img")?.getAttribute("src")).toStartWith("data:image/jpeg;base64,");

  // opening server tab large
  const openedServer: string[] = [];
  await renderServer({ machineId: "p620", name: "P620", tabs: [{ ...tabs[0]!, owner: null }] }, { onOpenServer: (id) => openedServer.push(id) });
  await act(async () => { page.one<HTMLButtonElement>('article[aria-label="Claude Code"] .browser-side-card-open').click(); });
  expect([openedServer, page.container.querySelector('article[aria-label="Claude Code"] .browser-side-card-close')]).toEqual([["T1"], null]);

  // server downloads + relay errors
  const saved: string[] = [];
  spyOn(page.window.HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { saved.push(`${new URL(this.href).pathname} ${this.download}`); });
  const results = [
    { id: "G1", name: "report.txt", at: 1_700_000_000_000, bytes: 19, done: true, agent: "claude" },
    { id: "G2", name: "big.zip", at: 1_700_000_000_000, bytes: null, done: false, agent: "claude" },
  ];
  await renderServer({ machineId: "p620", name: "P620", tabs: [], results });
  const rows = [...page.container.querySelectorAll<HTMLButtonElement>(".browser-side-result")];
  expect(rows.map((r) => [r.textContent, r.disabled])).toEqual([["report.txt", false], ["big.zip", true]]);
  await act(async () => { rows[0]!.click(); });
  expect([saved, page.container.querySelector('[role="alert"]')]).toEqual([["/api/machines/p620/browser/results/G1 report.txt"], null]);

  setTransport({ ...transportBefore, kind: "relay", resourceUrl: async () => { throw new TypeError("no route"); } });
  await act(async () => { rows[0]!.click(); await Promise.resolve(); });
  expect(page.one('[role="alert"]').textContent).toBe("Could not save it");

  setTransport({ ...transportBefore, kind: "relay", resourceUrl: async () => { throw new RelayResourceTooLargeError(); } });
  await act(async () => { rows[0]!.click(); await Promise.resolve(); });
  expect(page.one('[role="alert"]').textContent).toBe("Too large to save through the relay: save it on that PC");
});

/** the PC's steps answer (`panes`, or a status where it tells none) and no pages of a Claude pane */
const answerSteps = (panes: unknown[] | number) => spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: string | URL | Request) =>
  !String(input).includes("/browser/steps") ? Response.json({ artifacts: [] }) : typeof panes === "number" ? new Response(null, { status: panes }) : Response.json({ panes }), { preconnect: globalThis.fetch.preconnect }));

test("gives each agent one card: the page of its newest step pictured, one line of what it does, its earlier steps folded behind it", async () => {
  const now = Date.now();
  const news = { tabs: [
    { id: 2, profile: "agent", address: "https://news.example/item?id=1", title: "First post", loading: false, held: false, owner: "w1:p1" },
    { id: 3, profile: "agent", address: "https://news.example/", title: "News", loading: false, held: false, owner: "w1:p1" },
    { id: 4, profile: "agent", address: "http://localhost:3000/", title: "My app", loading: false, held: false, owner: "w1:p2" },
  ], results: [] };
  const asked = answerSteps([
    { pane: "w1:p1", agent: "claude", steps: [
      { at: now - 5_000, call: "snapshot", target: null, title: "First post", address: "https://news.example/item" },
      { at: now - 9_000, call: "click", target: "First post", title: "News", address: "https://news.example/item" },
      { at: now - 12_000, call: "open", target: null, title: "News", address: "https://news.example/" },
    ] },
    { pane: "w1:p2", agent: "codex", steps: [{ at: now - 600_000, call: "type", target: "Email", title: "My app", address: "http://localhost:3000/" }] },
  ]);
  install(stub(async () => news));
  await render();
  await act(async () => {});
  expect(asked.mock.calls.map(([input]) => String(input))).toEqual(["/api/browser/steps"]);
  const cards = [...page.container.querySelectorAll("article.browser-side-card")];
  expect(cards.map((card) => card.getAttribute("aria-label"))).toEqual(["Claude Code", "Codex"]);
  const [claude, codex] = cards as [HTMLElement, HTMLElement];
  const lines = (card: Element) => [...card.querySelectorAll(".browser-side-card-line")].map((line) => line.textContent);
  expect(lines(claude)).toEqual(["Reading First post"]);
  expect(claude.querySelector(".browser-side-card-status")?.textContent).toBe("Using the browser");
  expect(claude.querySelector(".browser-side-card-tab")?.textContent).toBe("News");
  const fold = claude.querySelector<HTMLButtonElement>("button.browser-side-card-doing")!;
  expect(fold.getAttribute("aria-expanded")).toBe("false");
  await act(async () => { fold.click(); });
  expect(fold.getAttribute("aria-expanded")).toBe("true");
  expect(lines(claude)).toEqual(["Reading First post", "Clicking “First post” on News", "Opening News"]);
  // the picture is of the tab of its newest step, and opens it large
  await act(async () => { claude.querySelector<HTMLButtonElement>(".browser-side-card-open")!.click(); });
  expect(opened).toEqual([2]);
  // one step is no fold, and one long ago is no longer using the browser
  expect(lines(codex)).toEqual(["Typing in “Email” on My app"]);
  expect(codex.querySelector("button.browser-side-card-doing")).toBeNull();
  expect(codex.querySelector(".browser-side-card-status")).toBeNull();
});

test("pictures the tab of the newest step by its id, two tabs at one address told apart, and no other tab's picture meanwhile", async () => {
  jest.useRealTimers();
  let newest = "T1";
  let letGo: () => void = () => {};
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: string | URL | Request) => {
    const path = new URL(String(input), "http://localhost").pathname;
    if (path.endsWith("/browser/steps")) return Response.json({ panes: [{ pane: "w1:p1", agent: "claude", steps: [{ at: Date.now(), call: "tab_select", target: null, title: `Order ${newest}`, address: "https://shop.test/order", tab: newest }] }] });
    const tab = /tabs\/(T\d)\/picture$/.exec(path)?.[1];
    // the second tab's picture comes only once let go
    if (tab === "T2") await new Promise<void>((done) => { letGo = done; });
    return new Response(new Uint8Array([0xff, 0xd8, tab === "T1" ? 1 : 2, 0xff, 0xd9]), { headers: { "content-type": "image/jpeg" } });
  }, { preconnect: globalThis.fetch.preconnect }));
  const openedServer: string[] = [];
  const tabs = ["T1", "T2"].map((id) => ({ id, title: `Order ${id}`, address: "https://shop.test/order", owner: "w1:p1", agent: "claude" }));
  await renderServer({ machineId: "p620", name: "P620", tabs }, { onOpenServer: (id) => openedServer.push(id) });
  const picture = () => page.container.querySelector<HTMLImageElement>("article.browser-side-card img")?.getAttribute("src") ?? null;
  // the pictures and the steps come on their own, outside any act: the card is watched until it shows what is awaited
  const shows = (check: () => boolean) => check() ? Promise.resolve() : new Promise<void>((done, failed) => {
    const timer = setTimeout(() => { watch.disconnect(); failed(new Error("never shown")); }, 5000);
    const watch = new page.window.MutationObserver(() => { if (check()) { clearTimeout(timer); watch.disconnect(); done(); } });
    watch.observe(page.container as unknown as Parameters<typeof watch.observe>[0], { childList: true, subtree: true, attributes: true, characterData: true });
  });
  await shows(() => picture() === "data:image/jpeg;base64,/9gB/9k=");
  // the agent moves to the other tab at the same address: the card follows it by its id, its picture not yet come
  newest = "T2";
  await act(async () => { page.window.document.dispatchEvent(new page.window.Event("visibilitychange")); });
  await shows(() => page.one(".browser-side-card-line").textContent === "Switching to Order T2");
  expect(picture()).toBeNull();
  await act(async () => { page.one<HTMLButtonElement>(".browser-side-card-open").click(); });
  expect(openedServer).toEqual(["T2"]);
  letGo();
  await shows(() => picture() === "data:image/jpeg;base64,/9gC/9k=");
});

test("in the desktop app, whose tab numbers are not the ids its agents see, pictures and opens the tab of the newest step by its address and title", async () => {
  const orders = { tabs: [11, 12].map((id) => ({ id, profile: "agent", address: `https://shop.test/orders?id=${id}`, title: `Order ${id}`, loading: false, held: false, owner: "w1:p1" })), results: [] };
  answerSteps([{ pane: "w1:p1", agent: "claude", steps: [{ at: Date.now(), call: "tab_select", target: null, title: "Order 12", address: "https://shop.test/orders", tab: "ovis-tab-12" }] }]);
  install(stub(async () => orders));
  await render();
  await act(async () => {});
  expect(page.one(".browser-side-card-line").textContent).toBe("Switching to Order 12");
  await act(async () => { page.one<HTMLButtonElement>(".browser-side-card-open").click(); });
  expect(opened).toEqual([12]);
  expect(page.one(".browser-side-card-tab").textContent).toBe("Order 11");
});

test("pictures the tab the agent is on after it closed another", async () => {
  const pages = { tabs: [1, 2, 3].map((id) => ({ id, profile: "agent", address: `https://p${id}.test/`, title: `P${id}`, loading: false, held: false, owner: "w1:p1" })), results: [] };
  answerSteps([{ pane: "w1:p1", agent: "claude", steps: [
    { at: Date.now(), call: "tab_close", target: null, title: "", address: "", tab: null },
    { at: Date.now() - 1000, call: "tab_select", target: null, title: "P1", address: "https://p1.test/", tab: "ovis-tab-1" },
  ] }]);
  install(stub(async () => pages));
  await render();
  await act(async () => {});
  expect(page.one(".browser-side-card-line").textContent).toBe("Closing a tab");
  await act(async () => { page.one<HTMLButtonElement>(".browser-side-card-open").click(); });
  expect(opened).toEqual([1]);
});

test("tells a card's page where its PC tells no steps, as an older one", async () => {
  answerSteps(404);
  install(stub(async () => view));
  await render();
  await act(async () => {});
  const card = page.one("article.browser-side-card");
  expect([...card.querySelectorAll(".browser-side-card-line")].map((line) => line.textContent)).toEqual(["Agent tab"]);
  expect(card.querySelector("time")).toBeNull();
});

test.each([
  ["started without Ovis browser", "ovis", [{ pane: "w2-p1", kind: "claude" }], startedMsg],
  ["started with Ovis browser", "ovis", [{ pane: "w1:p1", kind: "claude" }], null],
  ["configured for playwright", "playwright", [{ pane: "w1:p1", kind: "claude" }], null],
])("status notice when agent is %s", async (_name, tool, panes, expected) => {
  page.window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ agentBrowserTools: { claude: tool } }));
  install({ ...stub(async () => emptyView), agentPanes: async () => panes });
  await render(claudePane);
  await act(async () => {});
  expect(page.container.querySelector('[role="status"]')?.textContent ?? null).toBe(expected);
});

test("does not use the previous pane's browser lookup while the selected pane's lookup is pending", async () => {
  page.window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ agentBrowserTools: { codex: "ovis" } }));
  const next = Promise.withResolvers<{ pane: string; kind: string }[]>();
  let reply = Promise.resolve<{ pane: string; kind: string }[]>([]);
  install({ ...stub(async () => emptyView), agentPanes: () => reply });
  const status = () => page.container.querySelector('[role="status"]')?.textContent ?? null;
  await render({ id: "p1", agent: "codex", status: "idle" });
  expect(status()).not.toBeNull();
  reply = next.promise;
  await render({ id: "p2", agent: "codex", status: "idle" });
  expect(status()).toBeNull();
  await act(async () => { next.resolve([{ pane: "p2", kind: "codex" }]); });
  expect(status()).toBeNull();
});
