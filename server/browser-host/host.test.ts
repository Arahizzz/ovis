import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { chromeProgram } from "./chrome.ts";
import { IDLE_MS, MAX_AGENT_TABS, PICTURE_WIDTH, ServerBrowser } from "./host.ts";
import { DIRECT, RELAY } from "./live.ts";

/** a JPEG's width, from its frame header */
function jpegWidth(bytes: Uint8Array): number {
  for (let at = 2; at + 9 < bytes.length;) {
    const marker = bytes[at + 1]!, length = (bytes[at + 2]! << 8) | bytes[at + 3]!;
    if (marker >= 0xc0 && marker <= 0xc2) return (bytes[at + 7]! << 8) | bytes[at + 8]!;
    at += 2 + length;
  }
  return 0;
}

/**
 * A server's own browser in a real headless Chrome of this PC, driven by Playwright as an agent's browser tool would be
 * (connectOverCDP on the endpoint, the token in its path): a launch sees its own tabs only, blocked sites and Ovis's
 * own ports stay out for every request of a page, nothing reaches past its tabs, and the browser stops when unused.
 */
const program = chromeProgram(process.platform, process.env);
const OWN = process.platform === "darwin"
  ? Object.values(networkInterfaces()).flat().find((each) => each?.family === "IPv4" && !each.internal)?.address ?? "127.0.0.2"
  : "127.0.0.2";
const keyA = `claude-${"a".repeat(32)}`, keyB = `codex-${"b".repeat(32)}`;
const tokens = { a: "A".repeat(43), b: "B".repeat(43) };
const LARGEST = 64 * 1024, KEPT = 3;
const PAGE = `<!doctype html><title>Form</title><input aria-label="Search"><button onclick="document.title = 'clicked'">Press me</button>`;
let root: string, site: ReturnType<typeof Bun.serve>, own: ReturnType<typeof Bun.serve>, host: ServerBrowser;
let enabled = true, clock = 0, port: number;

const siteUrl = (path: string, sub = "a") => `http://${sub}.localhost:${site.port}${path}`;
const tabId = async (path: string) => (await host.tabs()).find((tab) => tab.address === siteUrl(path))!.id;
const resultNames = async () => (await host.results()).map((each) => each.name);
const writeToken = (key: string, token: string, pane: string) => {
  writeFileSync(join(root, "tokens", `${key}.token`), token, { mode: 0o600 });
  writeFileSync(join(root, "tokens", `${key}.pane`), pane, { mode: 0o600 });
};
const connect = (token: string): Promise<Browser> => chromium.connectOverCDP(`http://127.0.0.1:${port}/${token}`, { timeout: 30_000 });
async function withBrowser<T>(token: string, fn: (browser: Browser) => Promise<T>): Promise<T> {
  const browser = await connect(token);
  try { return await fn(browser); } finally { await browser.close(); }
}
const withPage = <T>(fn: (page: Page, browser: Browser) => Promise<T>) =>
  withBrowser(tokens.a, async (browser) => fn(await browser.contexts()[0]!.newPage(), browser));

function watchTab(id: string, limits: typeof DIRECT, timeoutMs = 10_000) {
  const got: (string | Uint8Array)[] = [];
  let heard: () => void = () => {};
  const viewer = host.viewer(id, limits);
  viewer.open({ send: (message) => { got.push(message); heard(); }, close: () => {}, getBufferedAmount: () => 0 });
  const until = (told: () => boolean) => told() ? Promise.resolve() : new Promise<void>((done, failed) => {
    const timer = setTimeout(() => failed(new Error(`not told: ${JSON.stringify(got.map((each) => typeof each === "string" ? each : each.length))}`)), timeoutMs);
    heard = () => { if (told()) { clearTimeout(timer); done(); } };
  });
  return { viewer, got, next: (count: number) => until(() => got.length >= count), until };
}

/** `method`'s answer on a connection of its own, `before` sent ahead of it as they are */
async function raw(method: string, before: string[] = []): Promise<string> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/devtools/browser/${tokens.a}`);
  try {
    await new Promise((open, failed) => { socket.onopen = open; socket.onerror = failed; });
    const answer = new Promise<{ error?: { message: string } }>((heard) => { socket.onmessage = (event) => heard(JSON.parse(String(event.data))); });
    for (const text of before) socket.send(text);
    socket.send(JSON.stringify({ id: 1, method }));
    return (await answer).error?.message ?? "answered";
  } finally { socket.close(); }
}

beforeAll(async () => {
  if (program === null) return;
  root = mkdtempSync(join(tmpdir(), "ovis-server-browser-"));
  mkdirSync(join(root, "tokens"), { mode: 0o700 });
  writeToken(keyA, tokens.a, "pa");
  writeToken(keyB, tokens.b, "pb");
  const html = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });
  const attach = (name: string, type: string, body: BodyInit) =>
    new Response(body, { headers: { "content-type": type, "content-disposition": `attachment; filename=${name}` } });
  site = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/report.txt") return attach("report.txt", "text/plain", "the agent's report\n");
    if (path === "/slow.bin") return attach("slow.bin", "application/octet-stream", new ReadableStream({ start: (c) => c.enqueue(new Uint8Array(1024)), pull: () => new Promise(() => {}) }));
    if (path === "/huge.bin") return attach("huge.bin", "application/octet-stream", new Uint8Array(LARGEST * 2));
    if (path === "/alert") return html("<!doctype html><title>Alert</title><script>alert('Saved!')</script><p>after the alert</p>");
    if (path === "/confirm") return html(`<!doctype html><title>Delete</title><button onclick="document.title = confirm('Delete everything?') ? 'deleted' : 'kept'">Delete</button>`);
    if (path === "/framed") return html(`<!doctype html><title>Framed</title><iframe src="/inner"></iframe>`);
    if (path === "/inner") return html(`<!doctype html><a id="get" href="/report.txt">report</a>`);
    return html(PAGE);
  } });
  own = Bun.serve({ port: 0, hostname: OWN, fetch: () => html(PAGE) });
  host = new ServerBrowser({
    dir: join(root, "browser"), tokensDir: join(root, "tokens"), program: () => program, enabled: () => enabled, now: () => clock, maxDownloadBytes: LARGEST, maxDownloads: KEPT,
    rules: { policy: () => ({ blocked: ["b.localhost"], ovis: [] }), ownAddresses: () => [OWN] },
  });
  await host.start();
  port = host.door.address!;
});

afterAll(async () => {
  if (program === null) return;
  await host.stop(false);
  site.stop(true);
  own.stop(true);
  // Windows lets go of the profile once the browser's last helper process ended, a moment after the browser itself
  const deadline = Date.now() + 10_000;
  for (;;) {
    try { rmSync(root, { recursive: true, force: true }); return; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EBUSY" || Date.now() > deadline) throw error;
      await Bun.sleep(25);
    }
  }
});

describe.skipIf(program === null)("a server's own browser behind the agents' endpoint", () => {
  it("starts the browser only when an agent comes, and answers only a launch's token", async () => {
    expect(host.started).toBe(false);
    expect((await fetch(`http://127.0.0.1:${port}/json/version`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${port}/json/version`, { headers: { authorization: `Bearer ${tokens.a}`, origin: "https://example.com" } })).status).toBe(404);
    expect(host.started).toBe(false);
    const version = await (await fetch(`http://127.0.0.1:${port}/${tokens.a}/json/version`)).json() as { Browser: string; webSocketDebuggerUrl: string };
    expect(version.Browser).toMatch(/Chrome|Edg/);
    expect(version.webSocketDebuggerUrl).toBe(`ws://127.0.0.1:${port}/devtools/browser/${tokens.a}`);
    expect(host.started).toBe(true);
  }, 60_000);

  it("lets Playwright drive its own tabs and keeps another launch's tabs, blocked sites and Ovis's ports out", () => withPage(async (page) => {
    await page.goto(siteUrl("/form"));
    expect(await page.title()).toBe("Form");
    await page.getByLabel("Search").fill("typed by the agent");
    await page.getByRole("button", { name: "Press me" }).click();
    expect(await page.title()).toBe("clicked");
    const visit = async (url: string) => {
      await Promise.all([page.waitForEvent("load"), page.evaluate((target) => { location.href = target; }, url)]);
      return page.title();
    };
    expect(await visit(siteUrl("/again"))).toBe("Form");
    expect(await visit(siteUrl("/", "b"))).not.toBe("Form");
    expect(await visit(`http://${OWN}:${own.port}/`)).not.toBe("Form");
    expect(await page.content()).toContain("Ovis does not load this address");
    expect(await visit(`http://localhost:${port}/${tokens.a}/json/version`)).not.toContain("webSocketDebuggerUrl");
    expect(await page.content()).not.toContain("webSocketDebuggerUrl");
    await expect(page.goto(siteUrl("/", "b"))).rejects.toThrow();
    await expect(page.goto("file:///etc/hostname")).rejects.toThrow();
    await withBrowser(tokens.b, async (b) => {
      expect(b.contexts()[0]!.pages()).toHaveLength(0);
      expect(await (await fetch(`http://127.0.0.1:${port}/json/list`, { headers: { authorization: `Bearer ${tokens.b}` } })).json()).toEqual([]);
      expect(await (await fetch(`http://127.0.0.1:${port}/json/list`, { headers: { authorization: `Bearer ${tokens.a}` } })).json()).toHaveLength(1);
    });
  }), 60_000);

  it("lists the agents' tabs for the right panel without their query, and pictures each small", async () => {
    expect(await host.picture("nothing")).toBeNull();
    await withPage(async (page) => {
      await page.goto(siteUrl("/cards?token=secret#part"));
      const listed = (await host.tabs()).find((tab) => tab.address === siteUrl("/cards"));
      expect(listed).toMatchObject({ owner: "pa", agent: "claude" });
      expect(listed!.title === "" || listed!.title === "Form").toBe(true);
      const picture = await host.picture(listed!.id);
      expect(picture?.type).toBe("image/jpeg");
      expect(jpegWidth(new Uint8Array(await picture!.arrayBuffer()))).toBeLessThanOrEqual(PICTURE_WIDTH);
      const started = page.waitForEvent("console", (said) => said.text() === "busy");
      const busy = page.evaluate(() => { console.log("busy"); const until = Date.now() + 4500; while (Date.now() < until); });
      await started;
      const asked = performance.now();
      expect(await host.picture(listed!.id)).toBeNull();
      expect(performance.now() - asked).toBeLessThan(5000);
      await busy;
    });
  }, 60_000);

  it("draws a watched tab's pictures one taken at a time, for at most four viewers, and tells them when the tab goes", () => withPage(async (page) => {
    await page.goto(siteUrl("/live"));
    await page.evaluate(() => { let n = 0; setInterval(() => { document.title = String(n++); document.body.style.background = n % 2 ? "#fff" : "#eee"; }, 50); });
    const id = await tabId("/live");
    const watchers = [0, 1, 2, 3, 4].map(() => watchTab(id, DIRECT));
    expect(watchers[4]!.got).toEqual([JSON.stringify({ type: "hello", ack: true }), JSON.stringify({ type: "ended", reason: "busy" })]);
    const [first] = watchers;
    await first!.next(2);
    const shot = first!.got[1] as Uint8Array;
    expect([shot[0], shot[1]]).toEqual([0xff, 0xd8]);
    await watchers[1]!.next(2);
    expect(first!.got).toHaveLength(2);
    first!.viewer.message(JSON.stringify({ type: "ack" }));
    await first!.next(3);
    expect(first!.got[2]).toBeInstanceOf(Uint8Array);
    await page.close();
    for (const each of watchers.slice(0, 4)) await each.until(() => each.got.at(-1) === JSON.stringify({ type: "ended", reason: "closed" }));
  }), 60_000);

  it("gives a viewer of a page that does not change its last picture, and ends a relay watch of one too large at the smallest", () => withPage(async (page) => {
    await page.goto(siteUrl("/still"));
    const id = await tabId("/still");
    const first = watchTab(id, DIRECT, 20_000), second = watchTab(id, DIRECT, 20_000);
    await first.until(() => first.got.some((each) => typeof each !== "string"));
    await second.until(() => second.got.some((each) => typeof each !== "string"));
    first.viewer.close();
    second.viewer.close();
    await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 1280; canvas.height = 800;
      document.body.replaceChildren(canvas);
      const draw = () => {
        const ctx = canvas.getContext("2d")!, img = ctx.createImageData(1280, 800);
        for (let at = 0; at < img.data.length; at++) img.data[at] = Math.random() * 256;
        ctx.putImageData(img, 0, 0);
        requestAnimationFrame(draw);
      };
      draw();
    });
    const relayed = watchTab(id, { ...RELAY, maxFrameBytes: 4096 }, 20_000);
    await relayed.until(() => relayed.got.includes(JSON.stringify({ type: "ended", reason: "large" })));
    expect(relayed.got.filter((each) => typeof each !== "string" && each.length > 4096)).toEqual([]);
  }), 90_000);

  it("keeps what an agent's tab downloads on this PC for the right panel, and cancels one past the largest", () => withPage(async (page) => {
    await page.goto(siteUrl("/form"));
    const click = (href: string) => page.evaluate((target) => { const a = document.createElement("a"); a.href = target; document.body.append(a); a.click(); }, href);
    const begin = async (href: string) => { const begun = page.waitForEvent("download"); await click(href); return begun; };
    expect(await (await begin(siteUrl("/report.txt"))).failure()).toBeNull();
    const [result] = await host.results();
    expect(result).toMatchObject({ name: "report.txt", done: true, bytes: 19, owner: "pa", agent: "claude" });
    expect(await Bun.file((await host.resultFile(result!.id))!.path).text()).toBe("the agent's report\n");
    expect(await (await begin(siteUrl("/huge.bin"))).failure()).toBeString();
    expect(await resultNames()).toEqual(["report.txt"]);
    expect(await Bun.file(await (await begin(siteUrl("/report.txt"))).path()).text()).toBe("the agent's report\n");
    await page.goto(siteUrl("/framed"));
    const framed = page.waitForEvent("download");
    await page.frames().find((frame) => frame.url().endsWith("/inner"))!.click("#get");
    expect(await (await framed).failure()).toBeNull();
    const made = page.waitForEvent("download");
    await page.evaluate(() => { const a = document.createElement("a"); a.href = "data:text/plain,made%20here"; a.download = "made.txt"; document.body.append(a); a.click(); });
    expect(await (await made).failure()).toBeNull();
    expect(await resultNames()).toEqual(["made.txt", "report.txt", "report.txt"]);
    await begin(siteUrl("/slow.bin"));
    expect(await resultNames()).toEqual(["slow.bin", "made.txt", "report.txt"]);
    await begin(siteUrl("/slow.bin?2"));
    await begin(siteUrl("/slow.bin?3"));
    expect(await (await begin(siteUrl("/slow.bin?4"))).failure()).toBeString();
    expect(await resultNames()).toEqual(["slow.bin", "slow.bin", "slow.bin"]);
  }), 60_000);

  it("answers a page's dialogs at once, never OK to a confirm, so neither the agent nor the tab's picture waits on one", () => withPage(async (page) => {
    const met: string[] = [];
    page.on("dialog", (dialog) => { met.push(`${dialog.type()}: ${dialog.message()}`); });
    const within = <T>(done: Promise<T>) => Promise.race([done, new Promise<never>((_, failed) => setTimeout(() => failed(new Error("the page waited on its dialog")), 10_000))]);
    await page.goto(siteUrl("/alert"));
    expect(await within(page.evaluate(() => document.body.textContent))).toBe("after the alert");
    expect(await within(host.picture(await tabId("/alert")))).not.toBeNull();
    await page.goto(siteUrl("/confirm"));
    await page.getByRole("button", { name: "Delete" }).click();
    expect(await within(page.evaluate(() => document.title))).toBe("kept");
    expect(met).toEqual(["alert: Saved!", "confirm: Delete everything?"]);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/devtools/browser/${tokens.a}`);
    await new Promise((open, failed) => { ws.onopen = open; ws.onerror = failed; });
    let next = 0, heard: (() => void) | null = null;
    const answers = new Map<number, (m: { result?: unknown; error?: { message: string } }) => void>();
    const events: { method: string; sessionId?: string }[] = [];
    ws.onmessage = (event) => {
      const m = JSON.parse(String(event.data)) as { id?: number; method?: string; sessionId?: string; result?: unknown; error?: { message: string } };
      if (m.id !== undefined) answers.get(m.id)?.(m);
      else if (m.method) { events.push({ method: m.method, sessionId: m.sessionId }); heard?.(); }
    };
    const call = (method: string, params: object = {}, sessionId?: string) => new Promise<{ result?: unknown; error?: { message: string } }>((done) => {
      const id = ++next;
      answers.set(id, done);
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
    try {
      const { targetInfos } = (await call("Target.getTargets")).result as { targetInfos: { targetId: string; url: string }[] };
      const { sessionId } = (await call("Target.attachToTarget", { targetId: targetInfos.find((info) => info.url === siteUrl("/confirm"))!.targetId, flatten: true })).result as { sessionId: string };
      await call("Page.enable", {}, sessionId);
      const closed = new Promise<void>((done) => { heard = () => { if (events.some((each) => each.method === "Page.javascriptDialogClosed" && each.sessionId === sessionId)) done(); }; });
      await page.evaluate(() => { setTimeout(() => alert("Again"), 0); });
      await within(closed);
      expect(await call("Page.handleJavaScriptDialog", { accept: true }, sessionId)).toMatchObject({ result: {} });
    } finally { ws.close(); }
  }), 60_000);

  it("refuses what reaches past a launch's tabs: closing the browser, a new profile, more tabs than its share", () => withBrowser(tokens.a, async (a) => {
    for (const method of ["Browser.close", "Target.createBrowserContext", "Target.attachToBrowserTarget"]) expect(await raw(method)).toMatch(/not offered/);
    expect(await raw("Browser.getVersion", ["null", "5", "[]"])).toBe("answered");
    await expect(a.newContext()).rejects.toThrow();
    const context = a.contexts()[0]!, before = context.pages().length;
    const asked = await Promise.allSettled(Array.from({ length: MAX_AGENT_TABS + 4 }, () => context.newPage()));
    expect(asked.filter((each) => each.status === "fulfilled")).toHaveLength(MAX_AGENT_TABS - before);
    for (const each of asked) if (each.status === "rejected") expect(String(each.reason)).toMatch(/most tabs/);
    await expect(context.newPage()).rejects.toThrow(/most tabs/);
    expect(host.started).toBe(true);
  }), 60_000);

  it("ends a connection whose token was taken back, and closes that launch's tabs", async () => {
    const a = await connect(tokens.a);
    const ended = new Promise<void>((done) => a.once("disconnected", () => done()));
    rmSync(join(root, "tokens", `${keyA}.token`));
    await expect(a.contexts()[0]!.newPage()).rejects.toThrow();
    await ended;
    await host.sweep();
    writeToken(keyA, tokens.a, "pa");
    await withBrowser(tokens.a, async (again) => { expect(again.contexts()[0]!.pages()).toHaveLength(0); });
  }, 60_000);

  it("closes the browser once nothing used it for a while, or when the setting goes off, and starts it again for the next agent", async () => {
    await host.sweep();
    clock += IDLE_MS;
    await host.sweep();
    expect(host.started).toBe(false);
    await withBrowser(tokens.a, async () => { expect(host.started).toBe(true); });
    enabled = false;
    await host.sweep();
    expect(host.started).toBe(false);
    expect((await fetch(`http://127.0.0.1:${port}/json/version`, { headers: { authorization: `Bearer ${tokens.a}` } })).status).toBe(404);
    enabled = true;
  }, 60_000);
});
