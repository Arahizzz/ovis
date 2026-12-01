import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { BrowserCdpDoor } from "./browserCdp.ts";
import { grantedPanes, tokenOwner } from "../../../shared/browser-cdp-door.ts";

/**
 * The built-in browser's agent endpoint in a real Electron (Linux, without a display), driven by Playwright as an
 * agent's own browser tool would: a launch's token opens its own tabs only, a web page or another Host is refused,
 * blocked sites stay blocked, a command waits while the person holds the tab, and a token taken back ends the connection.
 */
const linux = process.platform === "linux";
const keyA = `claude-${"a".repeat(32)}`, keyB = `codex-${"b".repeat(32)}`;
const tokens = { a: "A".repeat(43), b: "B".repeat(43) };
let root: string;
let port: number;
let site: ReturnType<typeof Bun.serve>;
let run: ReturnType<typeof Bun.spawn<"pipe", "pipe", "ignore">>;
let lines: AsyncIterator<string>;

const PAGE = `<!doctype html><title>Form</title><h1>Hello</h1><input aria-label="Search"><button onclick="document.title = 'clicked'">Press me</button>`;

async function* stdoutLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  let buffered = "";
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    buffered += decoder.decode(chunk, { stream: true });
    let end: number;
    while ((end = buffered.indexOf("\n")) >= 0) {
      yield buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
    }
  }
}

async function until(prefix: string): Promise<string> {
  for (;;) {
    const next = await lines.next();
    if (next.done) throw new Error(`The harness ended before ${prefix}`);
    if (next.value.startsWith(prefix)) return next.value;
  }
}

async function harness(line: string): Promise<void> {
  run.stdin.write(`${line}\n`);
  await until(`DONE ${line}`);
}

async function tabIds(): Promise<number[]> {
  run.stdin.write("list\n");
  const listed = JSON.parse((await until("TABS ")).slice("TABS ".length)) as { id: number; profile: string }[];
  await until("DONE list");
  return listed.filter((tab) => tab.profile === "agent").map((tab) => tab.id);
}

const writeToken = (key: string, token: string, pane: string) => {
  writeFileSync(join(root, "tokens", `${key}.token`), token, { mode: 0o600 });
  writeFileSync(join(root, "tokens", `${key}.pane`), pane, { mode: 0o600 });
};
const connect = (token: string): Promise<Browser> => chromium.connectOverCDP(`http://127.0.0.1:${port}`, { headers: { Authorization: `Bearer ${token}` }, timeout: 20_000 });

beforeAll(async () => {
  if (!linux) return;
  root = mkdtempSync(join(tmpdir(), "ovis-browser-cdp-"));
  mkdirSync(join(root, "tokens"));
  writeToken(keyA, tokens.a, "pa");
  writeToken(keyB, tokens.b, "pb");
  site = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(PAGE, { headers: { "content-type": "text/html" } }) });
  const built = await Bun.build({ entrypoints: [join(import.meta.dir, "browserCdp.harness.ts")], outdir: join(root, "build"), target: "node", format: "cjs", external: ["electron"] });
  if (!built.success) throw new Error(built.logs.join("\n"));
  const electron = resolve(import.meta.dir, "..", "node_modules", "electron", "dist", "electron");
  run = Bun.spawn([electron, "--no-sandbox", "--ozone-platform=headless", "--disable-gpu", join(root, "build", "browserCdp.harness.js")], {
    env: { ...process.env, XDG_SESSION_TYPE: "x11", WAYLAND_DISPLAY: "", OVIS_TEST_ROOT: root, ELECTRON_ENABLE_LOGGING: "" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 120_000,
  });
  lines = stdoutLines(run.stdout)[Symbol.asyncIterator]();
  port = Number((await until("READY ")).slice("READY ".length));
}, 60_000);

afterAll(async () => {
  if (!linux) return;
  run.stdin.write("quit\n");
  await run.exited;
  site.stop(true);
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!linux)("the built-in browser's agent endpoint in Electron", () => {
  it("answers only a launch's token, from this PC's own address, never a web page", async () => {
    const get = (path: string, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${port}${path}`, { headers });
    expect((await get("/json/version")).status).toBe(404);
    expect((await get("/json/version", { authorization: `Bearer ${"f".repeat(43)}` })).status).toBe(404);
    expect((await get("/json/version", { authorization: `Bearer ${tokens.a}`, origin: "https://example.com" })).status).toBe(404);
    expect((await get("/json/version", { authorization: `Bearer ${tokens.a}`, host: `ovis.example:${port}` })).status).toBe(404);
    const version = await (await get(`/${tokens.a}/json/version`)).json() as { webSocketDebuggerUrl: string };
    expect(version.webSocketDebuggerUrl).toBe(`ws://127.0.0.1:${port}/devtools/browser/${tokens.a}`);
    expect(statSync(join(root, "user-data", "browser", "cdp.json")).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(root, "user-data", "browser", "cdp.json"), "utf8"))).toEqual({ port });
  });

  it("lets Playwright drive its own tabs, opening them as agent tabs, and keeps blocked sites and another launch's tabs out", async () => {
    // as Playwright MCP is handed it (server/browser-cdp.ts): the token in the endpoint's path
    const a = await chromium.connectOverCDP(`http://127.0.0.1:${port}/${tokens.a}`, { timeout: 20_000 });
    try {
      const page = await a.contexts()[0]!.newPage();
      await page.goto(`http://a.localhost:${site.port}/form`);
      expect(await page.title()).toBe("Form");
      await page.getByLabel("Search").fill("typed by the agent");
      expect(await page.getByLabel("Search").inputValue()).toBe("typed by the agent");
      await page.getByRole("button", { name: "Press me" }).click();
      expect(await page.title()).toBe("clicked");
      const [driven] = await tabIds();
      expect(driven).toBeNumber();
      // the right panel's card of a tab an agent drives out of sight is still a picture of it
      run.stdin.write(`thumb ${driven}\n`);
      expect(Number((await until("THUMB ")).slice("THUMB ".length))).toBeGreaterThan(1000);
      await expect(page.goto(`http://b.localhost:${site.port}/`)).rejects.toThrow();
      const b = await connect(tokens.b);
      try {
        expect(b.contexts()[0]!.pages()).toHaveLength(0);
        expect(await (await fetch(`http://127.0.0.1:${port}/json/list`, { headers: { authorization: `Bearer ${tokens.b}` } })).json()).toEqual([]);
      } finally {
        await b.close();
      }
      expect(grantedPanes(join(root, "tokens")).sort((x, y) => x.pane.localeCompare(y.pane))).toEqual([{ pane: "pa", kind: "claude" }, { pane: "pb", kind: "codex" }]);
    } finally {
      await a.close();
    }
  }, 60_000);

  it("holds an agent's command while the person holds its tab, and goes on once they hand it back", async () => {
    const a = await connect(tokens.a);
    try {
      const page = a.contexts()[0]!.pages()[0] ?? await a.contexts()[0]!.newPage();
      const [id] = await tabIds();
      await harness(`hold ${id}`);
      let settled = false;
      const title = page.evaluate(() => document.title).finally(() => { settled = true; });
      // a round trip through the app's main process, after which an unheld command would have had its answer
      await tabIds();
      expect(settled).toBe(false);
      await harness(`release ${id}`);
      expect(typeof await title).toBe("string");
    } finally {
      await a.close();
    }
  }, 60_000);

  it("ends a connection whose token was taken back", async () => {
    const a = await connect(tokens.a);
    const ended = new Promise<void>((done) => a.once("disconnected", () => done()));
    rmSync(join(root, "tokens", `${keyA}.token`));
    await expect(a.contexts()[0]!.newPage()).rejects.toThrow();
    await ended;
    expect((await fetch(`http://127.0.0.1:${port}/json/version`, { headers: { authorization: `Bearer ${tokens.a}` } })).status).toBe(404);
  }, 60_000);
});

describe("the endpoint's tokens and port", () => {
  it("knows a token only with its pane beside it, and tells each holder's agent by its key", () => {
    const dir = mkdtempSync(join(tmpdir(), "ovis-cdp-tokens-"));
    try {
      writeFileSync(join(dir, `${keyA}.token`), tokens.a);
      writeFileSync(join(dir, `${keyA}.pane`), "w1-p1");
      writeFileSync(join(dir, "loose.token"), tokens.b);
      expect(tokenOwner(dir, tokens.a)).toEqual({ grant: keyA, pane: "w1-p1" });
      expect(tokenOwner(dir, tokens.b)).toBeNull();
      expect(tokenOwner(dir, "short")).toBeNull();
      expect(grantedPanes(dir)).toEqual([{ pane: "w1-p1", kind: "claude" }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("opens again on the port it had, and forgets it and every token only when turned off", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ovis-cdp-port-"));
    const portFile = join(dir, "browser", "cdp.json");
    mkdirSync(join(dir, "tokens"));
    writeFileSync(join(dir, "tokens", `${keyA}.token`), tokens.a);
    writeFileSync(join(dir, "tokens", `${keyA}.pane`), "p");
    try {
      const door = new BrowserCdpDoor(() => null, join(dir, "tokens"), portFile);
      await door.start();
      const first = door.address;
      expect(statSync(join(dir, "browser")).mode & 0o777).toBe(0o700);
      // the app quitting: its agents keep their tokens and endpoint
      door.stop(true);
      expect([existsSync(portFile), existsSync(join(dir, "tokens", `${keyA}.token`))]).toEqual([true, true]);
      const again = new BrowserCdpDoor(() => null, join(dir, "tokens"), portFile);
      await again.start();
      expect(again.address).toBe(first);
      again.stop();
      expect([existsSync(portFile), existsSync(join(dir, "tokens", `${keyA}.token`)), existsSync(join(dir, "tokens", `${keyA}.pane`))]).toEqual([false, false, false]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
