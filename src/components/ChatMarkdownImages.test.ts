import { afterEach, beforeEach, expect, it } from "bun:test";
import { act, createElement, Profiler, type ReactElement } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { stubProperties } from "../lib/test-helpers.ts";

import type { FileInfo } from "../../shared/protocol.ts";
import type { GalleryImage } from "../lib/imageViewer.ts";
import { MachineContext } from "../lib/machineContext.tsx";
import { MAX_INLINE_IMAGE_BYTES } from "../lib/markdownImages.ts";
import { nativeTransport, setTransport } from "../lib/transport.ts";
import { OpenFileContext } from "../lib/filePaths.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { createSkillMatcher, type SkillMatcher } from "../lib/skillMentions.ts";
import { ChatMarkdownImages } from "./ChatMarkdownImages.tsx";
import { InlineMarkdown, Markdown } from "./Markdown.tsx";

let page: Page;
let requests: Array<{ url: URL; finish: (body: unknown, status?: number) => void }>;
let opened: GalleryImage[];
const onOpen = (image: GalleryImage) => { opened.push(image); };
const info = (path: string, size = 100): FileInfo => ({ path, name: path.split("/").pop()!, size, modified: "2026-10-30T00:00:00Z", mime: "image/png", kind: "image" });

interface DrawOpts {
  machine?: string; pane?: string; cwd?: string | null; connected?: boolean;
  text?: string; inline?: boolean; html?: boolean; skills?: SkillMatcher | null;
  onOpenFile?: (path: string) => void; onCommit?: () => void;
}
async function draw({
  machine = "local", pane = "w1:p1", cwd = "/project", connected = true,
  text = "![Diagram](./diagram.png)", inline = false, html = false, skills = null, onOpenFile, onCommit,
}: DrawOpts = {}) {
  const md = inline ? createElement(InlineMarkdown, { children: text }) : createElement(Markdown, { children: text, html, skills });
  let node: ReactElement = createElement(ChatMarkdownImages, { paneId: pane, cwd, connected, onOpen, children: md });
  if (onOpenFile) node = createElement(OpenFileContext.Provider, { value: onOpenFile, children: node });
  node = createElement(SettingsProvider, { children: createElement(MachineContext.Provider, { value: machine, children: node }) });
  if (onCommit) node = createElement(Profiler, { id: "image-failures", onRender: onCommit, children: node });
  await page.render(node);
}

const images = () => [...page.container.querySelectorAll("img")];
const buttons = () => [...page.container.querySelectorAll("button")];
const fireImage = (image: HTMLImageElement, type: "load" | "error") => act(async () => { Reflect.apply(image.dispatchEvent, image, [new page.window.Event(type)]); });
const answer = (index: number, body: unknown, status = 200) => act(async () => { requests[index]!.finish(body, status); });
const reconnect = async (opts: DrawOpts = {}) => { await draw({ ...opts, connected: false }); await draw({ ...opts, connected: true }); };

beforeEach(() => {
  page = openPage("http://test.local/");
  requests = [];
  opened = [];
  page.stubGlobals({
    ResizeObserver: page.window.ResizeObserver,
    fetch: (target: string) => new Promise<Response>((resolve) => {
      requests.push({ url: new URL(target, "http://test.local"), finish: (body, status = 200) => resolve(Response.json(body, { status })) });
    }),
  });
});

afterEach(async () => {
  await page.close();
  setTransport(nativeTransport);
});

it("uses shared transport for pane stats, resolves inline bytes once, and stats/opens on owning PC with real filename", async () => {
  const resources: string[] = [];
  let stats = 0;
  setTransport({
    ...nativeTransport, kind: "relay",
    fetch: (input, init) => { stats++; return nativeTransport.fetch(input, init); },
    resourceUrl: (path) => { resources.push(path); return "blob:transport-image"; },
  });
  await draw({ machine: "other-pc", pane: "w2:p4" });
  expect([stats, requests[0]!.url.pathname]).toEqual([1, "/api/machines/other-pc/fs/stat"]);
  await answer(0, info("/foreground/diagram.png"));
  const resource = new URL(resources[0]!, "http://test.local");
  expect([images()[0]!.getAttribute("src"), resources.length, resource.pathname, resource.searchParams.get("pane_id"), resource.searchParams.get("path")])
    .toEqual(["blob:transport-image", 1, "/api/machines/other-pc/fs/file", "w2:p4", "/foreground/diagram.png"]);

  await page.render(null);
  setTransport(nativeTransport);
  requests = [];
  const opts: DrawOpts = { machine: "other-pc", pane: "w2:p4", cwd: "/project/", text: "![Diagram](./out/chart%20%23%3F.png)" };
  await draw(opts);
  expect([requests[0]!.url.pathname, requests[0]!.url.searchParams.get("path"), requests[0]!.url.searchParams.get("pane_id"), images().length])
    .toEqual(["/api/machines/other-pc/fs/stat", "./out/chart #?.png", "w2:p4", 0]);
  await answer(0, info("/foreground/out/chart #?.png"));
  const src = new URL(images()[0]!.getAttribute("src")!, "http://test.local");
  expect([src.pathname, src.searchParams.get("pane_id"), src.searchParams.get("path")])
    .toEqual(["/api/machines/other-pc/fs/file", "w2:p4", "/foreground/out/chart #?.png"]);
  let focused = false;
  const button = buttons()[0]!;
  button.addEventListener("focus", () => { focused = true; });
  await act(async () => { button.click(); });
  expect([button.getAttribute("aria-label"), focused, opened]).toEqual(["Diagram", true, [{ src: images()[0]!.getAttribute("src")!, name: "Diagram", file: "chart #?.png" }]]);
  await draw(opts);
  expect(requests).toHaveLength(1);
});

it("keeps transport byte failures out of inline viewer controls and retries them after reconnect", async () => {
  const files: string[] = [], nestedControls: number[] = [];
  const bytes: Array<{ path: string; resolve: (url: string) => void; reject: (error: Error) => void }> = [];
  setTransport({ ...nativeTransport, kind: "relay", resourceUrl: (path) => new Promise<string>((resolve, reject) => { bytes.push({ path, resolve, reject }); }) });
  const opts: DrawOpts = {
    text: "Before ![Inline](./inline.png) after\n\n![Slot](./slot.png)\n\n![Good](./good.png)",
    onOpenFile: (path) => { files.push(path); },
    onCommit: () => { nestedControls.push(buttons().flatMap((b) => [...b.querySelectorAll("button, a, input")]).length); },
  };
  await draw(opts);
  for (const [i, p] of [[0, "/project/inline.png"], [1, "/project/slot.png"], [2, "/project/good.png"]] as const) await answer(i, info(p));
  await act(async () => { bytes[2]!.resolve("blob:good"); });
  const good = images()[0]!;
  await fireImage(good, "load");
  await act(async () => { bytes[0]!.reject(new TypeError("relay closed")); bytes[1]!.reject(new TypeError("relay closed")); });

  expect(nestedControls.length).toBeGreaterThan(0);
  expect([nestedControls.every((c) => c === 0), buttons().filter((n) => n.className === "markdown-image-open").length]).toEqual([true, 0]);
  const file = buttons().find((n) => n.className === "markdown-file")!;
  expect(file.querySelectorAll("button")).toHaveLength(0);
  await act(async () => { file.click(); });
  expect([files, opened, images()]).toEqual([["./inline.png"], [], [good]]);

  await reconnect(opts);
  expect([requests.length, bytes.length]).toEqual([5, 3]);
  await reconnect(opts);
  expect(requests).toHaveLength(5);
  await answer(3, info("/project/inline.png"));
  await answer(4, info("/project/slot.png"));
  expect([bytes.length, bytes.slice(3).map((b) => b.path)]).toEqual([5, bytes.slice(0, 2).map((b) => b.path)]);
  await reconnect(opts);
  expect([requests.length, bytes.length]).toEqual([5, 5]);
  await act(async () => { bytes[3]!.resolve("blob:inline"); bytes[4]!.reject(new TypeError("still closed")); });
  await reconnect(opts);
  expect(requests).toHaveLength(6);
  await answer(5, { error: { message: "busy" } }, 503);
  await act(async () => { buttons().find((n) => n.className === "btn markdown-image-retry")!.click(); });
  await answer(6, info("/project/slot.png"));
  expect(bytes).toHaveLength(6);
  await act(async () => { bytes[5]!.resolve("blob:slot"); });
  expect([images().length, images().find((n) => n.alt === "Good"), nestedControls.every((c) => c === 0)]).toEqual([3, good, true]);
});

it("discards a late answer from old PC, hides old bytes on pane/cwd change, and resolves relative/absolute/URI paths without cwd", async () => {
  await draw({ machine: "old" });
  await draw({ machine: "new" });
  await answer(1, info("/project/diagram.png"));
  await answer(0, info("/old/diagram.png"));
  expect(images()[0]!.getAttribute("src")!).toContain("/api/machines/new/");
  await draw({ machine: "new", pane: "w2:p2", cwd: "/next" });
  expect([images().length, requests[2]!.url.searchParams.get("path"), requests[2]!.url.searchParams.get("pane_id")]).toEqual([0, "./diagram.png", "w2:p2"]);
  await answer(2, info("/next/diagram.png"));
  expect(new URL(images()[0]!.getAttribute("src")!, "http://test.local").searchParams.get("pane_id")).toBe("w2:p2");

  await page.render(null);
  requests = [];
  await draw({ cwd: null });
  expect([requests[0]!.url.searchParams.get("path"), requests[0]!.url.searchParams.get("pane_id")]).toEqual(["./diagram.png", "w1:p1"]);
  await answer(0, info("/foreground/diagram.png"));
  expect(images()).toHaveLength(1);
  await draw({ cwd: null, text: "![Absolute](/tmp/a.png)\n\n![URI](file:///tmp/b%20c.png)" });
  expect(requests.slice(1).map(({ url }) => url.searchParams.get("path"))).toEqual(["/tmp/a.png", "/tmp/b c.png"]);
  await answer(1, info("/tmp/a.png"));
  await answer(2, info("/tmp/b c.png"));
  expect(images()).toHaveLength(2);
});

it("handles oversized downloads, lookup error fallbacks, authored links, and inline labels", async () => {
  await draw({ machine: "other-pc", pane: "w2:p4" });
  await answer(0, info("/project/diagram.png", MAX_INLINE_IMAGE_BYTES + 1));
  const url = new URL(page.one<HTMLAnchorElement>("a").getAttribute("href")!, "http://test.local");
  expect([images().length, buttons().length, url.pathname, url.searchParams.get("pane_id"), url.searchParams.get("download")])
    .toEqual([0, 0, "/api/machines/other-pc/fs/file", "w2:p4", "1"]);

  await page.render(null);
  requests = [];
  for (const [i, body, status] of [
    [0, { error: { message: "missing" } }, 404],
    [1, { error: { candidates: ["/one/a.png", "/two/a.png"] } }, 409],
    [2, { ...info("/project/a.png"), kind: "text" }, 200],
    [3, { error: { message: "denied" } }, 403],
  ] as const) {
    await draw({ text: `![Diagram](./${i}.png)` });
    await answer(i, body, status);
    expect([images().length, buttons().length]).toEqual([0, status === 404 ? 1 : 0]);
  }
  expect(requests.every(({ url: u }) => u.pathname === "/api/fs/stat")).toBe(true);

  await page.render(null);
  requests = [];
  await draw({ text: '<p><a href="https://example.com"><img src="./badge.png" alt="Badge"></a></p>', html: true });
  await answer(0, info("/project/badge.png"));
  expect([images().length, page.container.querySelectorAll("a").length, buttons().length]).toEqual([1, 1, 0]);
  await draw({ text: "![Label](./label.png)", inline: true });
  expect([requests.length, images().length, buttons().length]).toEqual([1, 0, 0]);
});

it("handles block and inline decode failures and retries failed image bytes after a fresh stat without remounting neighbors", async () => {
  await draw();
  await answer(0, info("/project/diagram.png"));
  await fireImage(images()[0]!, "error");
  expect([images().length, page.container.querySelectorAll('[class="image-slot is-failed"]').length]).toEqual([0, 1]);
  await act(async () => { buttons()[0]!.click(); });
  expect(opened[0]!.file).toBe("diagram.png");

  await page.render(null);
  requests = []; opened = [];
  const files: string[] = [];
  await draw({ text: "Before ![Broken](./broken.png) after", onOpenFile: (p) => { files.push(p); } });
  await answer(0, info("/project/broken.png"));
  await fireImage(images()[0]!, "error");
  expect([buttons().length, buttons()[0]!.className]).toEqual([1, "markdown-file"]);
  await act(async () => { buttons()[0]!.click(); });
  expect([files, opened]).toEqual([["./broken.png"], []]);

  await page.render(null);
  requests = [];
  const text = "![Good](./good.png)\n\n![Retry](./retry.png)";
  await draw({ text });
  await answer(0, info("/project/good.png"));
  await answer(1, info("/project/retry.png"));
  const good = images().find((n) => n.alt === "Good")!;
  await act(async () => {
    Reflect.apply(good.dispatchEvent, good, [new page.window.Event("load")]);
    const failed = images().find((n) => n.alt === "Retry")!;
    Reflect.apply(failed.dispatchEvent, failed, [new page.window.Event("error")]);
  });
  expect(images()).toHaveLength(1);
  await reconnect({ text });
  expect([images().length, requests.length, requests[2]!.url.searchParams.get("path")]).toEqual([1, 3, "./retry.png"]);
  await answer(2, info("/project/retry.png"));
  expect([images().length, images().find((n) => n.alt === "Good")]).toEqual([2, good]);
  await fireImage(images().find((n) => n.alt === "Retry")!, "load");
  expect(page.container.querySelectorAll('[class="image-slot is-failed"]')).toHaveLength(0);
});

it("retries only failed stats across reconnects and supports manual 503 Retry recovery across reconnects", async () => {
  const text = Array.from({ length: 100 }, (_, i) => `![Image ${i}](./${i}.png)`).join("\n\n");
  await draw({ text, connected: false });
  for (let i = 0; i < 50; i++) await answer(i, info(`/project/${i}.png`));
  await answer(50, { error: { message: "offline" } }, 503);
  const sources = images().map((image) => image.getAttribute("src")!);
  for (let i = 0; i < 5; i++) await reconnect({ text });
  expect([requests.length, images().map((image) => image.getAttribute("src")!)]).toEqual([101, sources]);
  await answer(100, info("/project/50.png"));
  await answer(51, info("/project/51.png"));
  expect(images()).toHaveLength(52);

  await page.render(null);
  requests = [];
  await draw({ text: "First answer: ![Diagram](./diagram.png)" });
  await answer(0, { error: { message: "busy" } }, 503);
  expect([images().length, buttons()[0]!.textContent]).toEqual([0, "Try again"]);
  await draw({ text: "Updated answer: ![Diagram](./diagram.png)" });
  expect(requests).toHaveLength(1);
  await act(async () => { buttons()[0]!.click(); });
  expect([requests.length, buttons()[0]!.disabled]).toEqual([2, true]);
  await answer(1, info("/foreground/diagram.png"));
  expect([images().length, images()[0]!.getAttribute("src")!.includes("%2Fforeground%2Fdiagram.png")]).toEqual([1, true]);

  await page.render(null);
  requests = [];
  await draw();
  await answer(0, { error: { message: "busy" } }, 503);
  await act(async () => { buttons()[0]!.click(); });
  expect(buttons()[0]!.disabled).toBe(true);
  await reconnect();
  expect(requests).toHaveLength(2);
  await answer(1, { error: { message: "still busy" } }, 503);
  expect(buttons()[0]!.disabled).toBe(false);
  await act(async () => { buttons()[0]!.click(); });
  expect(requests).toHaveLength(3);
  await answer(2, info("/foreground/diagram.png"));
  expect(images()).toHaveLength(1);
});

it("keeps decoded images across cwd/skill updates and holds reopened image at its decoded size before stat", async () => {
  await draw({ cwd: null });
  await answer(0, info("/foreground/diagram.png"));
  const image = images()[0]!;
  await fireImage(image, "load");
  await draw({ cwd: "/stale-pane-hint" });
  expect([requests.length, images()[0]]).toEqual([1, image]);

  await page.render(null);
  requests = [];
  const text = "![Diagram](./diagram.png)\n\nRun /review next.";
  await draw({ text });
  await answer(0, info("/project/diagram.png"));
  const image2 = images()[0]!;
  await fireImage(image2, "load");
  const words = [...page.container.querySelectorAll("p")].at(-1)!;
  await draw({ text, skills: createSkillMatcher([{ name: "review", description: "", source: "skill" }]) });
  expect([page.container.querySelectorAll('[class="markdown-skill"]').length, [...page.container.querySelectorAll("p")].at(-1), images()[0], requests.length])
    .toEqual([1, words, image2, 1]);

  await page.render(null);
  requests = [];
  stubProperties(page.window.HTMLImageElement.prototype, { get complete() { return true; }, get naturalWidth() { return 240; }, get naturalHeight() { return 80; } });
  const slot = () => page.one<HTMLSpanElement>('span[class^="image-slot"]');
  const reopen = async (pane = "w1:p1") => { await page.render(null); await draw({ machine: "reopen-pc", pane }); };
  await draw({ machine: "reopen-pc" });
  await answer(0, info("/project/diagram.png"));
  expect(slot().className).toBe("image-slot");
  await reopen();
  expect([slot().className, images().length, requests.length, requests[1]!.url.pathname])
    .toEqual(["image-slot is-loading is-sized", 0, 2, "/api/machines/reopen-pc/fs/stat"]);
  expect({ "--image-width": slot().style.getPropertyValue("--image-width"), "--image-ratio": slot().style.getPropertyValue("--image-ratio") })
    .toMatchObject({ "--image-width": "240px", "--image-ratio": "240 / 80" });
  await reopen("w9:p9");
  expect(slot().className).toBe("image-slot is-loading");
});
