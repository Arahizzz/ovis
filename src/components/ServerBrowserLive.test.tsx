import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { act, createElement } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { stubProperties } from "../lib/test-helpers.ts";
import { getTransport, setTransport, type Transport, type WebSocketLike } from "../lib/transport.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { MachineSessionsProvider } from "../lib/machineSessionContext.tsx";
import type { MachineSessionRegistry } from "../lib/machineSession.ts";
import { MAX_UPLOAD_BYTES, UPLOAD_CHUNK_BYTES } from "../../shared/browser-input.ts";
import { LIMITS_V1 } from "../../shared/relay-mux.ts";
import type { ServerMessage } from "../../shared/protocol.ts";
import { ServerBrowserLive } from "./ServerBrowserLive.tsx";

let page: Page;
let before: Transport;
let sockets: FakeSocket[];

class FakeSocket {
  readonly CONNECTING = 0 as const; readonly OPEN = 1 as const; readonly CLOSING = 2 as const; readonly CLOSED = 3 as const;
  readyState = 1; bufferedAmount = 0; binaryType: BinaryType = "blob";
  onopen: ((e: Event) => void) | null = null; onmessage: ((e: MessageEvent) => void) | null = null;
  onclose: ((e: CloseEvent) => void) | null = null; onerror: ((e: Event) => void) | null = null;
  readonly sent: string[] = [];
  constructor(readonly url: string) {}
  send(data: unknown) { this.sent.push(String(data)); }
  close() { this.readyState = 3; }
  addEventListener() {} removeEventListener() {} dispatchEvent() { return true; }
  async tell(data: string | ArrayBuffer) { await act(async () => { this.onmessage?.(new MessageEvent("message", { data })); }); }
}

const tab = { id: "T1", title: "Ovis test shop", address: "http://shop.localhost:47812/", owner: "p1", agent: "claude" };
const jpeg = () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9]).buffer;
const render = () => page.render(createElement(SettingsProvider, { children: createElement(ServerBrowserLive, { machineId: "p620", pcName: "P620", tab, onClose: () => {} }) }));
const setVisibility = async (state: "hidden" | "visible") => {
  stubProperties(page.window.document, { get visibilityState() { return state; } });
  await act(async () => { page.window.document.dispatchEvent(new page.window.Event("visibilitychange")); });
};

function pcSocket() {
  const handlers = new Set<(message: ServerMessage) => void>();
  const sent: unknown[] = [];
  let heard: ((input: unknown) => void) | null = null;
  const next = () => new Promise<unknown>((told) => { heard = told; });
  const socket = {
    controlsBrowser: () => true,
    on: (handler: (message: ServerMessage) => void) => { handlers.add(handler); return () => handlers.delete(handler); },
    browserControl: (tabId: string, action: string) => sent.push({ [action]: tabId }),
    browserInput: (_tabId: string, input: unknown) => { sent.push(input); heard?.(input); heard = null; },
  };
  const tell = (message: ServerMessage) => act(async () => { for (const handler of handlers) handler(message); });
  return { socket, sent, tell, next };
}

async function renderControlled(pc: ReturnType<typeof pcSocket>) {
  const sessions = { peek: (id: string) => id === "p620" ? { socket: pc.socket } : undefined, retainMachines: () => {}, closeAll: () => {} } as unknown as MachineSessionRegistry;
  await page.render(createElement(MachineSessionsProvider, {
    machineIds: [], sessions,
    children: createElement(SettingsProvider, { children: createElement(ServerBrowserLive, { machineId: "p620", pcName: "P620", tab, onClose: () => {} }) }),
  }));
}

async function setupControlledPicture(pc: ReturnType<typeof pcSocket>, takeControl = true) {
  await renderControlled(pc);
  await sockets[0]!.tell(jpeg());
  const picture = page.one<HTMLImageElement>(".browser-panel-live");
  Object.defineProperties(picture, { naturalWidth: { value: 1280 }, naturalHeight: { value: 800 } });
  picture.getBoundingClientRect = () => ({ left: 0, top: 0, width: 640, height: 600, right: 640, bottom: 600, x: 0, y: 0, toJSON: () => ({}) });
  if (takeControl) await pc.tell({ type: "browser-control", tab: "T1", holder: "you" });
  const layer = page.container.querySelector<HTMLElement>(".browser-panel-input");
  if (layer) layer.setPointerCapture = () => {};
  return { picture, layer };
}

const holderButton = () => [...page.container.querySelectorAll<HTMLButtonElement>(".browser-panel-holder .btn")].at(-1)!;
const dispatchPointer = (layer: HTMLElement, type: string, init: { clientX?: number; clientY?: number; button?: number; buttons?: number; pointerType?: string }) =>
  layer.dispatchEvent(new page.window.PointerEvent(type, { bubbles: true, pointerId: 1, ...init }) as unknown as Event);

beforeEach(() => {
  page = openPage();
  sockets = [];
  before = getTransport();
  setTransport({ ...before, openSocket: (url: string) => { const socket = new FakeSocket(url); sockets.push(socket); return socket as unknown as WebSocketLike; } });
});

afterEach(async () => {
  setTransport(before);
  mock.restore();
  await page.close();
});

test("watches a tab with/without acks, resumes after pause, reports ended reason, and closes/reopens on visibility without leaking stale socket events", async () => {
  await render();
  const [s1] = sockets;
  const u = new URL(s1!.url);
  expect([u.pathname + u.search, page.one(".browser-panel-holder").textContent?.includes("Claude Code is using it · P620")]).toEqual(["/api/machines/p620/browser/live?tab=T1", true]);
  await s1!.tell(JSON.stringify({ type: "hello", ack: true }));
  await s1!.tell(jpeg());
  const picture = page.one<HTMLImageElement>(".browser-panel-live");
  expect(picture.src).toStartWith("blob:");
  await act(async () => { picture.dispatchEvent(new page.window.Event("load") as unknown as Event); });
  expect(s1!.sent).toEqual([JSON.stringify({ type: "ack" })]);

  await setVisibility("hidden");
  expect(sockets.map((s) => s.readyState)).toEqual([3]);
  await setVisibility("visible");
  expect(sockets.map((s) => s.readyState)).toEqual([3, 1]);
  await s1!.tell(JSON.stringify({ type: "ended", reason: "busy" }));
  expect(page.container.querySelector('[role="status"]')).toBeNull();

  const s2 = sockets[1]!;
  await s2.tell(JSON.stringify({ type: "hello", ack: false }));
  await s2.tell(jpeg());
  await act(async () => { page.one(".browser-panel-live").dispatchEvent(new page.window.Event("load") as unknown as Event); });
  expect(s2.sent).toEqual([]);
  await s2.tell(JSON.stringify({ type: "paused", reason: "idle" }));
  await s2.tell(jpeg());
  await act(async () => { page.one<HTMLButtonElement>(".browser-panel-holder button").click(); });
  expect([s2.sent, page.container.querySelector(".browser-panel-holder button")]).toEqual([[JSON.stringify({ type: "resume" })], null]);
  await s2.tell(JSON.stringify({ type: "ended", reason: "time" }));
  expect(page.one('[role="status"]').textContent).toBe("Watching stopped after 30 minutes.");
});

test("takes control, forwards clicks/IME/keys/paste/size-guard, gives back on Stop or unmount while unanswered", async () => {
  const pc = pcSocket();
  await setupControlledPicture(pc, false);
  expect(holderButton().textContent).toBe("Take control");
  await act(async () => { holderButton().click(); });
  expect(pc.sent).toEqual([{ take: "T1" }]);
  await pc.tell({ type: "browser-control", tab: "T1", holder: "you" });
  expect(page.one(".browser-panel-holder").textContent).toContain("You have control · the agent waits");

  const layer = page.one(".browser-panel-input");
  layer.setPointerCapture = () => {};
  const keys = page.one<HTMLTextAreaElement>(".browser-panel-keys");
  await act(async () => {
    for (const type of ["pointerdown", "pointerup"]) dispatchPointer(layer, type, { clientX: 320, clientY: 100, button: 0 });
    const composed = (type: string, data: string) => Object.defineProperty(new page.window.CompositionEvent(type, { bubbles: true }), "data", { value: data }) as unknown as Event;
    keys.dispatchEvent(composed("compositionupdate", "하"));
    keys.dispatchEvent(composed("compositionend", "한"));
    for (const type of ["keydown", "keyup"]) keys.dispatchEvent(new page.window.KeyboardEvent(type, { bubbles: true, key: "Enter", code: "Enter" }) as unknown as Event);
  });
  const press = { x: 0.5, y: 0.25, button: "left", clicks: 1, modifiers: 0 };
  expect(pc.sent.slice(1)).toEqual([
    { kind: "mouse", type: "pressed", ...press }, { kind: "mouse", type: "released", ...press },
    { kind: "compose", text: "하", start: 1, end: 1 }, { kind: "insert", text: "한" },
    { kind: "key", type: "down", key: "Enter", code: "Enter", text: "", modifiers: 0 }, { kind: "key", type: "up", key: "Enter", code: "Enter", text: "", modifiers: 0 },
  ]);

  const paste = (text: string) => act(async () => {
    keys.dispatchEvent(Object.defineProperty(new page.window.Event("paste", { bubbles: true, cancelable: true }), "clipboardData", { value: { getData: () => text } }) as unknown as Event);
  });
  const fits = "x".repeat(LIMITS_V1.max_ws_message_bytes - 100);
  await paste(fits);
  expect([pc.sent.at(-1), page.container.querySelector('[role="alert"]')]).toEqual([{ kind: "insert", text: fits }, null]);
  const sentBefore = pc.sent.length;
  await paste('"'.repeat(LIMITS_V1.max_ws_message_bytes * 0.6));
  expect([pc.sent.length, page.container.querySelector('[role="alert"]') !== null]).toEqual([sentBefore, true]);
  await paste("short");
  expect([pc.sent.at(-1), page.container.querySelector('[role="alert"]')]).toEqual([{ kind: "insert", text: "short" }, null]);

  await act(async () => { holderButton().click(); });
  expect(pc.sent.at(-1)).toEqual({ give: "T1" });

  // unmount while Take control is unanswered still gives back control
  await page.render(createElement("div"));
  const pc2 = pcSocket();
  await renderControlled(pc2);
  await act(async () => { holderButton().click(); });
  expect(pc2.sent).toEqual([{ take: "T1" }]);
  await page.render(createElement("div"));
  expect(pc2.sent).toEqual([{ take: "T1" }, { give: "T1" }]);
});

test("clamps off-picture release, converts touch swipe to wheel while tap clicks, and throttles hover moves", async () => {
  const pc = pcSocket();
  const { layer } = await setupControlledPicture(pc);
  const pointer = (type: string, clientX: number, clientY: number, pointerType = "mouse") =>
    dispatchPointer(layer!, type, { clientX, clientY, button: 0, buttons: type === "pointerup" ? 0 : 1, pointerType });
  await act(async () => { pointer("pointerdown", 320, 100); pointer("pointerup", 320, 500); });
  expect(pc.sent.slice(-2)).toEqual([
    { kind: "mouse", type: "pressed", x: 0.5, y: 0.25, button: "left", clicks: 1, modifiers: 0 },
    { kind: "mouse", type: "released", x: 0.5, y: 1, button: "left", clicks: 1, modifiers: 0 },
  ]);
  let mark = pc.sent.length;
  await act(async () => { pointer("pointerdown", 320, 300, "touch"); pointer("pointermove", 320, 250, "touch"); pointer("pointerup", 320, 250, "touch"); });
  expect(pc.sent.slice(mark)).toEqual([{ kind: "wheel", x: 0.5, y: 0.625, dx: 0, dy: 100, modifiers: 0 }]);
  mark = pc.sent.length;
  await act(async () => { pointer("pointerdown", 160, 100, "touch"); pointer("pointerup", 160, 100, "touch"); });
  expect(pc.sent.slice(mark).map((i) => (i as { type: string }).type)).toEqual(["pressed", "released"]);

  const hover = (clientX: number, clientY: number) => dispatchPointer(layer!, "pointermove", { clientX, clientY, button: -1, buttons: 0, pointerType: "mouse" });
  mark = pc.sent.length;
  const moved = pc.next();
  await act(async () => { hover(320, 500); hover(160, 100); hover(320, 200); });
  expect([await moved, pc.sent.length]).toEqual([{ kind: "mouse", type: "moved", x: 0.5, y: 0.5, button: "none", clicks: 0, modifiers: 0 }, mark + 1]);

  mark = pc.sent.length;
  await act(async () => { hover(160, 100); pointer("pointerdown", 320, 100); });
  expect(pc.sent.slice(mark)).toEqual([
    { kind: "mouse", type: "moved", x: 0.25, y: 0.25, button: "none", clicks: 0, modifiers: 0 },
    { kind: "mouse", type: "pressed", x: 0.5, y: 0.25, button: "left", clicks: 1, modifiers: 0 },
  ]);
  await act(async () => { pointer("pointerup", 320, 100); });
  mark = pc.sent.length;
  await act(async () => { hover(160, 100); hover(320, 500); pointer("pointerdown", 320, 100); });
  expect(pc.sent.slice(mark).map((i) => (i as { type: string }).type)).toEqual(["pressed"]);
});

test("opens file picker once per chooser ticket, enforces 200 MB cap, and uploads chosen files in chunks", async () => {
  const pc = pcSocket();
  const opened = spyOn(page.window.HTMLInputElement.prototype, "click");
  const asked: string[] = [];
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const body = init?.body;
    asked.push(`${init?.method} ${String(input)} ${typeof body === "string" ? body : (body as Blob).size}`);
    return new Response(null, { status: 204 });
  }, { preconnect: globalThis.fetch.preconnect }));

  await renderControlled(pc);
  await pc.tell({ type: "browser-control", tab: "T1", holder: "you" });
  await pc.tell({ type: "browser-file-chooser", tab: "T1", ticket: "K", multiple: true });
  expect([opened.mock.calls.length, page.container.textContent?.includes("The page asks for files.")]).toEqual([1, true]);
  await sockets[0]!.tell(jpeg());
  await sockets[0]!.tell(jpeg());
  await setVisibility("hidden");
  expect(opened).toHaveBeenCalledTimes(1);

  const picker = page.one<HTMLInputElement>('input[type="file"]');
  const pick = async (files: File[]) => {
    Object.defineProperty(picker, "files", { configurable: true, value: files });
    await act(async () => { picker.dispatchEvent(new page.window.Event("change", { bubbles: true }) as unknown as Event); });
  };
  const huge = new page.window.File(["x"], "huge.bin") as unknown as File;
  Object.defineProperty(huge, "size", { value: MAX_UPLOAD_BYTES + 1 });
  await pick([huge]);
  expect([asked, page.one('[role="alert"]').textContent]).toEqual([[], "At most 200 MB of files can be sent."]);

  await pick([new page.window.File([new Uint8Array(UPLOAD_CHUNK_BYTES + 1)], "big.bin") as unknown as File, new page.window.File([], "empty.txt") as unknown as File]);
  const files = "/api/machines/p620/browser/tabs/T1/files";
  expect(asked).toEqual([
    `PUT ${files}/0?ticket=K&name=big.bin&offset=0 ${UPLOAD_CHUNK_BYTES}`,
    `PUT ${files}/0?ticket=K&name=big.bin&offset=${UPLOAD_CHUNK_BYTES} 1`,
    `PUT ${files}/1?ticket=K&name=empty.txt&offset=0 0`,
    `POST ${files}?ticket=K ${JSON.stringify({ sizes: [UPLOAD_CHUNK_BYTES + 1, 0] })}`,
  ]);
  expect(page.container.textContent).not.toContain("The page asks for files.");

  await pc.tell({ type: "browser-file-chooser", tab: "T1", ticket: "L", multiple: false });
  expect(opened).toHaveBeenCalledTimes(2);
});
