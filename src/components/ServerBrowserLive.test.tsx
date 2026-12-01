import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, createElement } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { getTransport, setTransport, type Transport, type WebSocketLike } from "../lib/transport.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { ServerBrowserLive } from "./ServerBrowserLive.tsx";

let page: Page;
let before: Transport;
let sockets: FakeSocket[];

/** the PC's live socket as the page sees it: what it was sent, and a way to speak for the PC */
class FakeSocket {
  readonly CONNECTING = 0 as const; readonly OPEN = 1 as const; readonly CLOSING = 2 as const; readonly CLOSED = 3 as const;
  readyState = 1;
  bufferedAmount = 0;
  binaryType: BinaryType = "blob";
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readonly sent: string[] = [];
  constructor(readonly url: string) {}
  send(data: unknown) { this.sent.push(String(data)); }
  close() { this.readyState = 3; }
  addEventListener() {}
  removeEventListener() {}
  dispatchEvent() { return true; }
  async tell(data: string | ArrayBuffer) { await act(async () => { this.onmessage?.(new MessageEvent("message", { data })); }); }
}

const tab = { id: "T1", title: "Ovis test shop", address: "http://shop.localhost:47812/", owner: "p1", agent: "claude" };
const jpeg = () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9]).buffer;
const render = () => page.render(createElement(SettingsProvider, { children: createElement(ServerBrowserLive, { machineId: "p620", pcName: "P620", tab, onClose: () => {} }) }));

beforeEach(() => {
  page = openPage();
  sockets = [];
  before = getTransport();
  setTransport({ ...before, openSocket: (url: string) => { const socket = new FakeSocket(url); sockets.push(socket); return socket as unknown as WebSocketLike; } });
});

afterEach(async () => {
  setTransport(before);
  await page.close();
});

test("watches another PC's tab through this server, acking each picture drawn where the PC asks for acks", async () => {
  await render();
  const [socket] = sockets;
  expect(new URL(socket!.url).pathname + new URL(socket!.url).search).toBe("/api/machines/p620/browser/live?tab=T1");
  expect(page.one(".browser-panel-holder").textContent).toContain("Claude Code is using it · P620");
  await socket!.tell(JSON.stringify({ type: "hello", ack: true }));
  await socket!.tell(jpeg());
  const picture = page.one<HTMLImageElement>(".browser-panel-live");
  expect(picture.src).toStartWith("blob:");
  await act(async () => { picture.dispatchEvent(new page.window.Event("load") as unknown as Event); });
  expect(socket!.sent).toEqual([JSON.stringify({ type: "ack" })]);
});

test("says nothing per picture through the relay, goes on after a pause with Keep watching, and says why a watch ended", async () => {
  await render();
  const [socket] = sockets;
  await socket!.tell(JSON.stringify({ type: "hello", ack: false }));
  await socket!.tell(jpeg());
  await act(async () => { page.one(".browser-panel-live").dispatchEvent(new page.window.Event("load") as unknown as Event); });
  expect(socket!.sent).toEqual([]);
  await socket!.tell(JSON.stringify({ type: "paused", reason: "idle" }));
  // a picture still on its way when the PC paused leaves Keep watching where it is
  await socket!.tell(jpeg());
  await act(async () => { page.one<HTMLButtonElement>(".browser-panel-holder button").click(); });
  expect(socket!.sent).toEqual([JSON.stringify({ type: "resume" })]);
  expect(page.container.querySelector(".browser-panel-holder button")).toBeNull();
  await socket!.tell(JSON.stringify({ type: "ended", reason: "time" }));
  expect(page.one('[role="status"]').textContent).toBe("Watching stopped after 30 minutes.");
});

test("closes the watch while the page is hidden, and opens a new one when it shows again", async () => {
  await render();
  const visibility = Object.getOwnPropertyDescriptor(page.window.document, "visibilityState");
  const setShown = async (state: "hidden" | "visible") => {
    Object.defineProperty(page.window.document, "visibilityState", { configurable: true, get: () => state });
    await act(async () => { page.window.document.dispatchEvent(new page.window.Event("visibilitychange")); });
  };
  try {
    await setShown("hidden");
    expect(sockets.map((socket) => socket.readyState)).toEqual([3]);
    await setShown("visible");
    expect(sockets.map((socket) => socket.readyState)).toEqual([3, 1]);
  } finally {
    if (visibility) Object.defineProperty(page.window.document, "visibilityState", visibility);
  }
});

test("hears nothing more from a watch it left: a late word of the closed one changes nothing", async () => {
  await render();
  const visibility = Object.getOwnPropertyDescriptor(page.window.document, "visibilityState");
  try {
    Object.defineProperty(page.window.document, "visibilityState", { configurable: true, get: () => "hidden" });
    await act(async () => { page.window.document.dispatchEvent(new page.window.Event("visibilitychange")); });
    Object.defineProperty(page.window.document, "visibilityState", { configurable: true, get: () => "visible" });
    await act(async () => { page.window.document.dispatchEvent(new page.window.Event("visibilitychange")); });
    const [left] = sockets;
    await left!.tell(JSON.stringify({ type: "ended", reason: "busy" }));
    expect(page.container.querySelector('[role="status"]')).toBeNull();
  } finally {
    if (visibility) Object.defineProperty(page.window.document, "visibilityState", visibility);
  }
});
