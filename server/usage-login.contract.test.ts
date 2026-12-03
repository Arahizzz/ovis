import { afterAll, beforeAll, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, existsSync, fstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import type { UsageLoginStarted } from "../shared/usage-login.ts";
import { createServer } from "./index.ts";
import { DEVICE_COOKIE } from "./auth.ts";
import { DeviceStore } from "./devices.ts";
import { paneClose, workspaceClose, workspaceCreate } from "./herdr/client.ts";
import * as herdr from "./herdr/client.ts";
import * as collector from "./collector.ts";
import { isJsonObject } from "./http.ts";
import { privateStateFs } from "./private-state.ts";
import { withTestServer, writeFiles } from "./server-test-helpers.ts";
import { UsageLoginService } from "./usage-login.ts";
import { UsageService, USAGE_PROVIDERS, type UsageContext } from "./usage.ts";

const root = mkdtempSync(join(tmpdir(), "usage-login-'quoted-"));
const bin = join(root, "bin");
let workspaceId: string;
let server: ReturnType<typeof createServer>;
let usage: UsageService;
let usageLogin: UsageLoginService;
const openedPanes: string[] = [];
const missedExit = Promise.withResolvers<string>();
const ctx: UsageContext = {
  home: root, env: {}, platform: "linux", now: Date.now,
  fetch: async () => Response.json({ five_hour: { utilization: 20 }, plan_type: "plus", rate_limit: {} }),
  run: async () => null, has: () => true, keychain: async () => ({ status: "missing" }),
};

beforeAll(async () => {
  mkdirSync(bin);
  for (const provider of ["claude", "codex", "agent", "gh", "grok", "opencode", "devin", "kimi"]) {
    writeFileSync(join(bin, provider), `#!${process.execPath}
import { renameSync } from "node:fs";
import { join } from "node:path";
const provider = ${JSON.stringify(provider)};
if (process.argv.includes("--help")) { console.log(provider === "claude" || process.env.TEST_LOGIN_NO_DEVICE ? "login" : "--device-auth"); process.exit(0); }
const variable = provider === "claude" ? "CLAUDE_CONFIG_DIR" : provider === "codex" ? "CODEX_HOME" : "HOME";
const home = process.env[variable] ?? join(process.env.HOME, provider === "codex" ? ".codex" : ".claude");
if (provider === "claude" && home.endsWith("-private")) {
  process.stdout.write(await Bun.file(${JSON.stringify(join(import.meta.dir, "fixtures/usage-login/claude.pty"))}).text());
  for await (const line of console) { await Bun.write(join(home, "pasted-code"), line); break; }
}
if (provider === "claude") {
  const path = join(home, ".credentials.json");
  const temporary = path + "." + process.pid + ".tmp";
  await Bun.write(temporary, JSON.stringify({ claudeAiOauth: { accessToken: "fixture-local-token:" + home } }));
  renameSync(temporary, path);
  if (!await Bun.file(join(home, ".claude.json")).exists()) await Bun.write(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "local-work", emailAddress: "work@example.test" } }));
} else if (provider === "codex") {
  const claims = Buffer.from(JSON.stringify({ "https://api.openai.com/profile": { email: "codex@example.test" } })).toString("base64url");
  await Bun.write(join(home, "auth.json"), JSON.stringify({ tokens: { access_token: "header." + claims + ".signature" } }));
}
const receipt = process.env.TEST_LOGIN_RECEIPT ?? join(${JSON.stringify(root)}, provider + "-receipt.json");
await Bun.write(receipt + ".tmp", JSON.stringify({ argv: process.argv.slice(2), home,
  ...(["claude", "codex"].includes(provider) ? { configured: process.env[variable] ?? null } : {}),
  ...(provider === "agent" ? { noOpenBrowser: process.env.NO_OPEN_BROWSER } : {}),
  ...(["gh", "opencode", "devin"].includes(provider) ? { configHome: process.env[provider === "gh" ? "XDG_CONFIG_HOME" : "XDG_DATA_HOME"] } : {}) }));
renameSync(receipt + ".tmp", receipt);
console.log("Signed in to the isolated fixture.");
if (process.env.TEST_LOGIN_HOLD) { await new Promise((resolve) => process.stdin.once("data", resolve)); process.exit(0); }
`, { mode: 0o755 });
  }
  workspaceId = (await workspaceCreate({ cwd: root, label: "usage-login-test" })).workspace.workspace_id;
  const subscribe = herdr.subscribeEvents;
  const startCollector = collector.startStatusCollector;
  const probeReady = Promise.withResolvers<void>();
  const delayed = spyOn(collector, "startStatusCollector").mockImplementation((handlers, overrides) => startCollector(handlers, {
    ...overrides,
    subscribe: (subscriptions, handlers, socketPath) => {
      if (!subscriptions.some((subscription) => subscription.type === "pane.exited")) return subscribe(subscriptions, handlers, socketPath);
      let live: ReturnType<typeof subscribe> | undefined;
      const probe = subscribe(subscriptions, {
        onStarted: () => probeReady.resolve(),
        onEvent: (frame) => {
          if (frame.data?.["type"] === "pane_exited" && typeof frame.data["pane_id"] === "string") {
            missedExit.resolve(frame.data["pane_id"]);
            probe.close();
            live = subscribe(subscriptions, handlers, socketPath);
          }
        },
        onError: handlers.onError,
      }, socketPath);
      return { close: () => { probe.close(); live?.close(); } };
    },
  }));
  try {
    server = createServer({
      port: 0, stateDir: mkdtempSync(join(root, "state-")), machines: false, registerBridge: false,
      sidecar: false, terminalAttach: false, usageLogin: usageLogin = new UsageLoginService(root, {
        ...process.env, PATH: bin, XDG_CONFIG_HOME: join(root, "xdg-config"), XDG_DATA_HOME: join(root, "xdg-data"),
      }, ctx),
      usage: usage = new UsageService(ctx, USAGE_PROVIDERS.filter((provider) => provider.id === "claude" || provider.id === "codex")),
    });
  } finally { delayed.mockRestore(); }
  await probeReady.promise;
});

afterAll(async () => {
  server?.stop();
  for (const pane of openedPanes) await paneClose(pane).catch(() => undefined);
  await workspaceClose(workspaceId);
  rmSync(root, { recursive: true, force: true });
});

const postJson = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const startOn = (instance: { readonly port: number }, body: unknown) =>
  postJson(`http://127.0.0.1:${instance.port}/api/usage/login`, body);
const start = (body: unknown) => startOn(server, body);
const trackPane = async (response: Response): Promise<UsageLoginStarted> => {
  const opened = await response.json() as UsageLoginStarted;
  openedPanes.push(opened.pane_id);
  return opened;
};
const statusAndCode = async (response: Response) => [response.status, response.status === 200 ? null : (await response.json()).error.code];
const readReceipt = (filename: string) => JSON.parse(readFileSync(join(root, filename), "utf8"));
const makeLocal = (home = root, env: Record<string, string | undefined> = { ...process.env, PATH: bin }, localCtx: UsageContext = { ...ctx, home }) => {
  const service = new UsageLoginService(home, env, localCtx);
  return {
    service,
    post: (body: unknown) => service.handle(new Request("http://localhost/api/usage/login", { method: "POST", body: JSON.stringify(body) })),
    get: (query = "") => service.handle(new Request(`http://localhost/api/usage/login${query}`)),
  };
};
const serveOn = (stateDir: string) => createServer({
  port: 0, stateDir, machines: false, registerBridge: false, sidecar: false, terminalAttach: false,
  usageLogin: new UsageLoginService(root, { ...process.env, PATH: bin }, ctx),
  usage: new UsageService(ctx, USAGE_PROVIDERS.filter((provider) => provider.id === "claude" || provider.id === "codex")),
});
const spyTrackTabCreate = () => {
  const realCreate = herdr.tabCreate;
  return spyOn(herdr, "tabCreate").mockImplementation(async (options: Parameters<typeof realCreate>[0]) => {
    const created = await realCreate(options);
    openedPanes.push(created.root_pane.pane_id);
    return created;
  });
};

async function loginEvent<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("private login event did not arrive")), 10_000);
    })]);
  } finally { clearTimeout(timer); }
}

async function withReceipt<T>(receipt: string, fn: (waitReceipt: () => Promise<void>) => Promise<T>, what = "login"): Promise<T> {
  const written = Promise.withResolvers<void>();
  const watcher = watch(root, (_event, filename) => { if (filename === receipt) written.resolve(); });
  const timer = setTimeout(() => written.reject(new Error(`${what} did not write ${receipt}`)), 10_000);
  try { return await fn(() => written.promise); } finally { clearTimeout(timer); watcher.close(); }
}

async function withExitWs<T>(fn: (ws: { waitExit: (paneId: string) => Promise<void>; hasExited: (paneId: string) => boolean; track: (paneId: string) => void }) => Promise<T>, onTimeout?: (error: Error) => void): Promise<T> {
  const connected = Promise.withResolvers<void>();
  const exits = new Set<string>();
  const waiters = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  let trackedPane: string | null = null;
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
  socket.onopen = () => connected.resolve();
  socket.onmessage = (event) => {
    if (typeof event.data !== "string") return;
    const frame: unknown = JSON.parse(event.data);
    if (isJsonObject(frame) && frame["type"] === "pane-exited" && typeof frame["pane_id"] === "string") {
      exits.add(frame["pane_id"]);
      waiters.get(frame["pane_id"])?.resolve();
    }
  };
  const timer = setTimeout(async () => {
    const screen = trackedPane
      ? await herdr.paneRead({ paneId: trackedPane, source: "visible", format: "text" }).then((read) => read.text.trimEnd(), (error: unknown) => `unreadable: ${String(error)}`)
      : "no pane was opened";
    const error = new Error(`pane ${trackedPane ?? "none"} did not exit; the pane shows:\n${screen}`);
    connected.reject(error);
    for (const waiter of waiters.values()) waiter.reject(error);
    onTimeout?.(error);
  }, 10_000);
  try {
    await connected.promise;
    return await fn({
      track: (paneId) => { trackedPane = paneId; },
      hasExited: (paneId) => exits.has(paneId),
      waitExit: (paneId) => {
        trackedPane = paneId;
        if (exits.has(paneId)) return Promise.resolve();
        const waiter = waiters.get(paneId) ?? Promise.withResolvers<void>();
        waiters.set(paneId, waiter);
        return waiter.promise;
      },
    });
  } finally { clearTimeout(timer); socket.close(); }
}

function expiredHome(provider: "claude" | "codex", dir: string, email: string): void {
  const past = Math.floor(Date.now() / 1000) - 3600;
  mkdirSync(join(root, dir), { recursive: true });
  if (provider === "claude") {
    writeFileSync(join(root, dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: `fixture-expired:${dir}`, expiresAt: past * 1000 } }));
    writeFileSync(join(root, dir === ".claude" ? ".claude.json" : join(dir, ".claude.json")), JSON.stringify({ oauthAccount: { accountUuid: `uuid-${email}`, emailAddress: email } }));
  } else {
    const claims = Buffer.from(JSON.stringify({ exp: past, "https://api.openai.com/profile": { email } })).toString("base64url");
    writeFileSync(join(root, dir, "auth.json"), JSON.stringify({ tokens: { access_token: `header.${claims}.signature` } }));
  }
}

const listed = async (fixture = false): Promise<{ key: string; account: string | null; problem: string | null }[]> => {
  if (fixture) { usage.invalidate("claude"); usage.invalidate("codex"); }
  return (await (await fetch(`http://127.0.0.1:${server.port}/api/usage`)).json()).providers;
};
const expiredAccount = async (provider: "claude" | "codex", dir: string, email: string) => {
  expiredHome(provider, dir, email);
  return (await listed(true)).find((entry) => entry.account === email)!;
};

async function fileWritten(path: string, what: string): Promise<void> {
  const seen = Promise.withResolvers<void>();
  const watcher = watch(dirname(path), (_event, filename) => { if (filename === basename(path) && existsSync(path)) seen.resolve(); });
  const timer = setTimeout(() => seen.reject(new Error(`${what} did not write its receipt`)), 10_000);
  try {
    if (existsSync(path)) seen.resolve();
    await seen.promise;
  } finally { clearTimeout(timer); watcher.close(); }
}

let heldLaunches = 0;
function holdLogins() {
  const realCreate = herdr.tabCreate;
  const receipts: string[] = [];
  const open = (options: Parameters<typeof realCreate>[0]) => {
    const receipt = join(root, `held-${++heldLaunches}.json`);
    receipts.push(receipt);
    return realCreate({ ...options, env: { ...options.env, TEST_LOGIN_HOLD: "1", TEST_LOGIN_RECEIPT: receipt } });
  };
  const create = spyOn(herdr, "tabCreate").mockImplementation(open);
  return { create, open, launched: (n: number) => fileWritten(receipts[n]!, `held sign-in ${n}`) };
}

const finishLogin = (paneId: string) => withExitWs(async ({ waitExit }) => {
  await herdr.paneSendKeys(paneId, ["Enter"]);
  await waitExit(paneId);
});

async function finishLoginInHerdr(paneId: string): Promise<void> {
  const started = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<void>();
  const subscription = herdr.subscribeEvents([{ type: "pane.exited" }], {
    onStarted: () => started.resolve(),
    onEvent: (frame) => { if (frame.data?.["type"] === "pane_exited" && frame.data["pane_id"] === paneId) ended.resolve(); },
    onError: (error) => { started.reject(error); ended.reject(error); },
  });
  const timer = setTimeout(() => { const error = new Error(`herdr did not say the sign-in in ${paneId} ended`); started.reject(error); ended.reject(error); }, 10_000);
  try {
    await started.promise;
    await herdr.paneSendKeys(paneId, ["Enter"]);
    await ended.promise;
  } finally { clearTimeout(timer); subscription.close(); }
}

for (const provider of ["claude", "codex"] as const) {
  it(`starts ${provider} in an isolated credential home when the account name is valid`, async () => {
    const receipt = `${provider}-receipt.json`;
    await withExitWs(async ({ waitExit, track }) => {
      await withReceipt(receipt, async (waitReceipt) => {
        await fetch(`http://127.0.0.1:${server.port}/api/usage`);
        const response = await start({ provider, name: "work" });
        expect(response.status).toBe(200);
        const opened = await trackPane(response);
        track(opened.pane_id);
        await waitReceipt();
        if (provider === "claude") expect(await missedExit.promise).toBe(opened.pane_id);
        await waitExit(opened.pane_id);
        expect(opened.pane_id).toBeString();
        expect(readReceipt(receipt)).toEqual({
          argv: provider === "claude" ? ["auth", "login"] : ["login", "--device-auth"],
          home: join(root, `.${provider}-work`), configured: join(root, `.${provider}-work`),
        });
        expect((await listed()).map((entry) => entry.account)).toContain(provider === "claude" ? "work@example.test" : "codex@example.test");
      });
    }, (error) => { if (provider === "claude") missedExit.reject(error); });
  });
}

it("follows a sign-in in the server's own terminal: no herdr pane, on any device, ever holds its address", async () => {
  const response = await start({ provider: "claude", name: "private", follow: true });
  expect(response.status).toBe(200);
  const started = await response.json() as Record<string, unknown>;
  expect(started).not.toHaveProperty("pane_id");
  const login = started["login_id"] as string;
  const signIn = { cookie: (response.headers.get("set-cookie") ?? "").split(";")[0]! };
  const prompt = async (): Promise<Record<string, unknown>> => await (await fetch(`http://127.0.0.1:${server.port}/api/usage/login/prompt?login=${login}`, { headers: signIn })).json() as Record<string, unknown>;
  let shown: Record<string, unknown>;
  for (;;) {
    const changed = usageLogin.changed(login);
    shown = await prompt();
    if (shown["wants_code"] === true) break;
    if (shown["ended"]) throw new Error("private login ended before asking for its code");
    await loginEvent(changed);
  }
  const state = /state=([\w-]+)/.exec(String(shown["url"]))?.[1];
  expect(state).toBeString();
  const panes = (await herdr.sessionSnapshot()).panes;
  const screens = await Promise.all(panes.map((pane) => herdr.paneRead({ paneId: pane.pane_id, source: "recent_unwrapped", lines: 500 }).then((read) => read.text, () => "")));
  expect(screens.filter((text) => text.includes(state!))).toEqual([]);
  const codes = ["fixture-code#fixture-state", "second-code#fixture-state"];
  const sent = await Promise.all(codes.map((code) => postJson(`http://127.0.0.1:${server.port}/api/usage/login/code`, { login, code }, signIn)));
  const typed = codes.filter((_, index) => sent[index]!.status === 204);
  expect(typed).toHaveLength(1);
  await loginEvent(usageLogin.settled(login));
  expect((await prompt())["ended"]).toBe(true);
  expect(readFileSync(join(root, ".claude-private", "pasted-code"), "utf8")).toBe(typed[0]!);
});

it("binds prompt, code and cancel to the paired device even after another driver reads the lock file", async () => {
  const stateDir = mkdtempSync(join(root, "owner-state-"));
  const devices = new DeviceStore(stateDir);
  const pair = (label: string, role: "drive" | "watch") => {
    const paired = devices.pair(devices.startPairing().code, label, role);
    if (!paired) throw new Error("fixture pairing failed");
    devices.match(paired.token);
    return `${DEVICE_COOKIE}=${paired.token}`;
  };
  const [owner, other, watcher] = [pair("Owner", "drive"), pair("Other driver", "drive"), pair("Watcher", "watch")];
  const service = new UsageLoginService(root, { PATH: bin }, ctx);
  try {
    await withTestServer({ stateDir, token: "fixture-only", machines: false, registerBridge: false, sidecar: false, terminalAttach: false, usageLogin: service }, async (app) => {
      const hdr = (cookie: string) => ({ cookie, origin: app.baseUrl, "content-type": "application/json" });
      const post = (path: string, cookie: string, body: unknown) => app.fetch(`/api/usage/login${path}`, { method: "POST", headers: hdr(cookie), body: JSON.stringify(body) });
      const response = await post("", owner, { provider: "claude", name: "owner-private", follow: true });
      expect(response.status).toBe(200);
      const { login_id: login } = await response.json() as { login_id: string };
      const ownerBrowser = `${owner}; ${(response.headers.get("set-cookie") ?? "").split(";")[0]}`;
      const file = await app.fetch(`/api/fs/file?path=${encodeURIComponent(join(stateDir, "usage-logins.json"))}`, { headers: hdr(other) });
      expect(file.status).toBe(200);
      const saved = await file.text();
      expect(saved).not.toContain(login);
      const lock = (JSON.parse(saved) as { logins: { launch: string }[] }).logins[0]?.launch;
      expect(lock).toBeString();
      for (const id of [lock, login]) expect((await app.fetch(`/api/usage/login/prompt?login=${id}`, { headers: hdr(other) })).status).toBe(404);
      for (const endpoint of ["/code", "/cancel"]) {
        expect((await post(endpoint, other, { login, code: "never-typed" })).status).toBe(404);
        expect((await post(endpoint, watcher, { login, code: "never-typed" })).status).toBe(403);
      }
      expect((await app.fetch(`/api/usage/login/prompt?login=${login}`, { headers: hdr(watcher) })).status).toBe(403);
      expect((await app.fetch(`/api/usage/login/prompt?login=${login}`, { headers: hdr(ownerBrowser) })).status).toBe(200);
      expect((await post("/cancel", ownerBrowser, { login })).status).toBe(204);
    });
  } finally { await service.stopAll(); }
});

it("lets no other browser signed in with the server's token reach a sign-in, even with its id", async () => {
  const service = new UsageLoginService(root, { PATH: bin }, ctx);
  try {
    await withTestServer({ token: "fixture-only", machines: false, registerBridge: false, sidecar: false, terminalAttach: false, usageLogin: service }, async (app) => {
      const hdr = (extra: Record<string, string> = {}) => ({ authorization: "Bearer fixture-only", origin: app.baseUrl, "content-type": "application/json", ...extra });
      const response = await app.fetch("/api/usage/login", { method: "POST", headers: hdr(), body: JSON.stringify({ provider: "claude", name: "token-private", follow: true }) });
      expect(response.status).toBe(200);
      const { login_id: login } = await response.json() as { login_id: string };
      const starter = { cookie: (response.headers.get("set-cookie") ?? "").split(";")[0]! };
      expect((await app.fetch(`/api/usage/login/prompt?login=${login}`, { headers: hdr() })).status).toBe(404);
      for (const endpoint of ["/code", "/cancel"]) {
        expect((await app.fetch(`/api/usage/login${endpoint}`, { method: "POST", headers: hdr(), body: JSON.stringify({ login, code: "never-typed" }) })).status).toBe(404);
      }
      expect((await app.fetch(`/api/usage/login/prompt?login=${login}`, { headers: hdr(starter) })).status).toBe(200);
      expect((await app.fetch("/api/usage/login/cancel", { method: "POST", headers: hdr(starter), body: JSON.stringify({ login }) })).status).toBe(204);
    });
  } finally { await service.stopAll(); }
});

it("rejects shell syntax and traversal when an account name is not a short slug", async () => {
  const before = readdirSync(root);
  const responses = await Promise.all(["../escape", "x;touch bad", "$(id)", "a'b", "UPPER", "", "a".repeat(33)].map((name) => start({ provider: "claude", name })));
  expect(responses.map((response) => response.status)).toEqual(Array(7).fill(400));
  expect(readdirSync(root)).toEqual(before);
});

for (const [provider, dir] of [["claude", ".claude-team"], ["claude", ".claude"], ["codex", ".codex-team"]] as const) {
  it(`signs in to an expired ${provider} account again in its own credential home ${dir}`, async () => {
    const expired = await expiredAccount(provider, dir, `again${dir}@example.test`);
    expect(expired.problem).toBe("expired");
    const before = readdirSync(root).filter((name) => name.startsWith(`.${provider}`)).sort();
    const receipt = `${provider}-receipt.json`;
    const inherited = join(root, `.${provider}-inherited`);
    const realCreate = herdr.tabCreate;
    const create = spyOn(herdr, "tabCreate").mockImplementation((options: Parameters<typeof realCreate>[0]) =>
      realCreate({ ...options, env: { [provider === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"]: inherited, ...options.env } }));
    try {
      await withExitWs(async ({ waitExit, track }) => {
        await withReceipt(receipt, async (waitReceipt) => {
          const response = await start({ provider, account: expired.key });
          expect(response.status).toBe(200);
          const opened = await trackPane(response);
          track(opened.pane_id);
          await waitReceipt();
          await waitExit(opened.pane_id);
          expect(readReceipt(receipt)).toEqual({
            argv: provider === "claude" ? ["auth", "login"] : ["login", "--device-auth"], home: join(root, dir),
            configured: dir === ".claude" ? null : join(root, dir),
          });
          expect(existsSync(inherited)).toBe(false);
          expect(readdirSync(root).filter((name) => name.startsWith(`.${provider}`)).sort()).toEqual(before);
          const after = await listed();
          if (provider === "claude") expect(after.find((entry) => entry.key === expired.key)?.problem).toBeNull();
          else expect(after.some((entry) => entry.problem === "expired")).toBe(false);
        }, "sign-in again");
      });
    } finally { create.mockRestore(); }
  });
}

it("signs in again to a Codex home named by a relative CODEX_HOME where this server found it", async () => {
  const dir = join(root, ".relative-codex");
  expiredHome("codex", ".relative-codex", "relative@example.test");
  const expired = readFileSync(join(dir, "auth.json"), "utf8");
  const relativeHome = relative(process.cwd(), dir);
  const relativeCtx = { ...ctx, env: { CODEX_HOME: relativeHome } };
  const key = (await new UsageService(relativeCtx, USAGE_PROVIDERS.filter((provider) => provider.id === "codex")).report())
    .providers.find((entry) => entry.account === "relative@example.test")!.key;
  const local = makeLocal(root, { ...process.env, PATH: bin }, relativeCtx);
  await withReceipt("codex-receipt.json", async (waitReceipt) => {
    const response = await local.post({ provider: "codex", account: key });
    expect(response.status).toBe(200);
    await trackPane(response);
    await waitReceipt();
    expect(readReceipt("codex-receipt.json")).toMatchObject({ home: relativeHome, configured: relativeHome });
    expect(readFileSync(join(dir, "auth.json"), "utf8")).not.toBe(expired);
  }, "sign-in again");
});

for (const [provider, variable] of [["codex", "CODEX_HOME"], ["claude", "CLAUDE_CONFIG_DIR"]] as const) {
  it(`signs in again in a ${variable} directory literally named default, not in the default home`, async () => {
    const cwd = mkdtempSync(join(root, "named-default-"));
    const email = `named-default-${provider}@example.test`;
    expiredHome(provider, join(relative(root, cwd), "default"), email);
    const credentials = join(cwd, "default", provider === "claude" ? ".credentials.json" : "auth.json");
    const expired = readFileSync(credentials, "utf8");
    const previous = process.cwd();
    process.chdir(cwd);
    try {
      await withReceipt(`${provider}-receipt.json`, async (waitReceipt) => {
        const homeCtx = { ...ctx, home: cwd, env: { [variable]: "default" } };
        const key = (await new UsageService(homeCtx, USAGE_PROVIDERS.filter((entry) => entry.id === provider)).report())
          .providers.find((entry) => entry.account === email)!.key;
        const response = await makeLocal(cwd, { ...process.env, PATH: bin }, homeCtx).post({ provider, account: key });
        expect(response.status).toBe(200);
        await trackPane(response);
        await waitReceipt();
        expect(readReceipt(`${provider}-receipt.json`)).toMatchObject({ home: "default", configured: "default" });
        expect(readFileSync(credentials, "utf8")).not.toBe(expired);
        expect(existsSync(join(cwd, provider === "claude" ? ".claude" : ".codex"))).toBe(false);
      }, "sign-in again");
    } finally { process.chdir(previous); }
  });
}

it("starts one sign-in again when two arrive at once for an account, also once its tab moved, and another once it ended", async () => {
  const { key } = await expiredAccount("claude", ".claude-race", "race@example.test");
  const { create, launched } = holdLogins();
  const elsewhere = (await workspaceCreate({ cwd: root, label: "usage-login-moved" })).workspace.workspace_id;
  try {
    const raced = await Promise.all([start({ provider: "claude", account: key }), start({ provider: "claude", account: key })]);
    const results = await Promise.all(raced.map(statusAndCode));
    expect(results.map(([status]) => status).sort()).toEqual([200, 409]);
    expect(results.find(([status]) => status === 409)?.[1]).toBe("login_in_progress");
    const pane = (await trackPane(raced.find((response) => response.status === 200)!)).pane_id;
    expect(await statusAndCode(await start({ provider: "claude", account: key }))).toEqual([409, "login_in_progress"]);
    const moved = (await herdr.paneMoveToNewTab(pane, elsewhere, null)).pane.pane_id;
    openedPanes.push(moved);
    expect(moved).not.toBe(pane);
    expect(await statusAndCode(await start({ provider: "claude", account: key }))).toEqual([409, "login_in_progress"]);
    await finishLogin(moved);
    const again = await start({ provider: "claude", account: key });
    expect(again.status).toBe(200);
    await trackPane(again);
    expect(create).toHaveBeenCalledTimes(2);
    await launched(1);
  } finally { create.mockRestore(); await workspaceClose(elsewhere).catch(() => undefined); }
});

it("keeps a home taken across a server restart while its sign-in still runs in its tab, and frees it once that ended", async () => {
  const { key } = await expiredAccount("claude", ".claude-restart", "restart@example.test");
  const stateDir = mkdtempSync(join(root, "restart-state-"));
  const { create, launched } = holdLogins();
  const before = serveOn(stateDir);
  const beside = serveOn(stateDir);
  let after: ReturnType<typeof createServer> | undefined;
  try {
    const first = await startOn(before, { provider: "claude", account: key });
    expect(first.status).toBe(200);
    const pane = (await trackPane(first)).pane_id;
    await launched(0);
    expect(await statusAndCode(await startOn(beside, { provider: "claude", account: key }))).toEqual([409, "login_in_progress"]);
    beside.stop();
    before.stop();
    after = serveOn(stateDir);
    expect(await statusAndCode(await startOn(after, { provider: "claude", account: key }))).toEqual([409, "login_in_progress"]);
    expect(create).toHaveBeenCalledTimes(1);
    await finishLoginInHerdr(pane);
    const later = await startOn(after, { provider: "claude", account: key });
    expect(later.status).toBe(200);
    await trackPane(later);
    await launched(1);
  } finally { before.stop(); beside.stop(); after?.stop(); create.mockRestore(); }
});

it("starts one sign-in when two servers on one state dir are asked for one home at once", async () => {
  const { key } = await expiredAccount("claude", ".claude-two-servers", "two-servers@example.test");
  const stateDir = mkdtempSync(join(root, "two-servers-state-"));
  const { create, open, launched } = holdLogins();
  const opening = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  create.mockImplementationOnce(async (options) => { opening.resolve(); await gate.promise; return open(options); });
  const [first, second] = [serveOn(stateDir), serveOn(stateDir)];
  let answer: Promise<Response> | undefined;
  try {
    answer = startOn(first, { provider: "claude", account: key });
    await opening.promise;
    expect(await statusAndCode(await startOn(second, { provider: "claude", account: key }))).toEqual([409, "login_in_progress"]);
    gate.resolve();
    const started = await answer;
    expect(started.status).toBe(200);
    await trackPane(started);
    expect(create).toHaveBeenCalledTimes(1);
    await launched(0);
  } finally {
    gate.resolve();
    const late = await answer?.catch(() => undefined);
    if (late?.ok && !late.bodyUsed) await trackPane(late);
    first.stop(); second.stop(); create.mockRestore();
  }
});

for (const damage of ["corrupt", "unreadable"] as const) {
  it.skipIf(damage === "unreadable" && (process.platform === "win32" || process.getuid?.() === 0))(`refuses a sign-in while the state file of running sign-ins is ${damage}, rather than reading it as empty`, async () => {
    const stateDir = mkdtempSync(join(root, `${damage}-state-`));
    const saved = join(stateDir, "usage-logins.json");
    writeFileSync(saved, damage === "corrupt" ? "{broken" : JSON.stringify({ logins: [] }));
    if (damage === "unreadable") chmodSync(saved, 0);
    const local = makeLocal();
    local.service.persistTo(stateDir);
    const { create } = holdLogins();
    try {
      const response = await local.post({ provider: "claude", name: `${damage}-state` });
      const body = await response.json();
      if (response.status === 200) openedPanes.push((body as UsageLoginStarted).pane_id);
      expect([response.status, body.error?.code ?? null]).toEqual([409, "login_state_unreadable"]);
      expect(create).not.toHaveBeenCalled();
      expect(existsSync(join(root, `.claude-${damage}-state`))).toBe(false);
    } finally { create.mockRestore(); chmodSync(saved, 0o600); }
  });
}

for (const failure of ["refused", "not synced"] as const) {
  it.skipIf(failure === "not synced" && process.platform === "win32")(`closes the tab and sends no login when the record of that tab as the home's holder is ${failure}`, async () => {
    const stateDir = mkdtempSync(join(root, "unrecorded-state-"));
    const local = makeLocal();
    local.service.persistTo(stateDir);
    let renames = 0;
    let directorySyncs = 0;
    const realRename = privateStateFs.renameSync;
    const realSync = privateStateFs.fsyncSync;
    const rename = spyOn(privateStateFs, "renameSync").mockImplementation((from, to) => {
      if (failure === "refused" && ++renames === 2) throw Object.assign(new Error("fixture: no space left on device"), { code: "ENOSPC" });
      realRename(from, to);
    });
    const sync = spyOn(privateStateFs, "fsyncSync").mockImplementation((fd) => {
      if (failure === "not synced" && fstatSync(fd).isDirectory() && ++directorySyncs === 2) throw Object.assign(new Error("fixture: i/o error"), { code: "EIO" });
      realSync(fd);
    });
    const sent = spyOn(herdr, "paneSendText");
    const { create } = holdLogins();
    const name = failure === "refused" ? "unrecorded" : "unsynced";
    try {
      const response = await local.post({ provider: "claude", name });
      const opened = (await (create.mock.results[0]!.value as ReturnType<typeof herdr.tabCreate>)).root_pane.pane_id;
      openedPanes.push(opened);
      expect(response.status).toBe(500);
      expect(sent.mock.calls.filter(([pane]) => pane === opened)).toEqual([]);
      expect(await herdr.paneGet(opened).then(() => "open", () => "closed")).toBe("closed");
      expect(JSON.parse(readFileSync(join(stateDir, "usage-logins.json"), "utf8"))).toEqual({ logins: [] });
      expect(existsSync(join(root, `.claude-${name}`))).toBe(false);
    } finally { rename.mockRestore(); sync.mockRestore(); sent.mockRestore(); create.mockRestore(); }
  });
}

it("refuses once, without looking again and again, when a crashed launch's entry cannot be replaced, and signs in once it can", async () => {
  const stateDir = mkdtempSync(join(root, "full-disk-state-"));
  writeFileSync(join(stateDir, "usage-logins.json"), JSON.stringify({ logins: [
    { home: `claude:${join(realpathSync(root), ".claude-full-disk")}`, launch: "crashed", pid: process.pid, at: 0 },
  ] }));
  const local = makeLocal();
  local.service.persistTo(stateDir);
  let writes = 0;
  const realRename = privateStateFs.renameSync;
  const rename = spyOn(privateStateFs, "renameSync").mockImplementation((from, to) => {
    if (++writes <= 20) throw Object.assign(new Error("fixture: no space left on device"), { code: "ENOSPC" });
    realRename(from, to);
  });
  const { create, launched } = holdLogins();
  try {
    expect((await local.post({ provider: "claude", name: "full-disk" })).status).toBe(500);
    expect(writes).toBe(1);
    expect(create).not.toHaveBeenCalled();
    rename.mockRestore();
    const started = await local.post({ provider: "claude", name: "full-disk" });
    expect(started.status).toBe(200);
    await trackPane(started);
    await launched(0);
  } finally { rename.mockRestore(); create.mockRestore(); }
});

it("frees a home after a restart when its sign-in ended while no server ran, even when its pane ID now names another tab", async () => {
  const { key } = await expiredAccount("claude", ".claude-restart-gone", "restart-gone@example.test");
  const stateDir = mkdtempSync(join(root, "restart-gone-state-"));
  const plainTab = herdr.tabCreate;
  const { create, launched } = holdLogins();
  const before = serveOn(stateDir);
  let after: ReturnType<typeof createServer> | undefined;
  try {
    const first = await startOn(before, { provider: "claude", account: key });
    expect(first.status).toBe(200);
    await launched(0);
    before.stop();
    await paneClose((await first.json() as UsageLoginStarted).pane_id);
    const other = (await plainTab({ cwd: root, label: "usage-login-other", workspaceId })).root_pane.pane_id;
    openedPanes.push(other);
    const saved = join(stateDir, "usage-logins.json");
    const state: { logins: { pane: string }[] } = JSON.parse(readFileSync(saved, "utf8"));
    expect(state.logins).toHaveLength(1);
    writeFileSync(saved, JSON.stringify({ ...state, logins: state.logins.map((login) => ({ ...login, pane: other })) }));
    after = serveOn(stateDir);
    const again = await startOn(after, { provider: "claude", account: key });
    expect(again.status).toBe(200);
    await trackPane(again);
    await launched(1);
  } finally { before.stop(); after?.stop(); create.mockRestore(); }
});

for (const alias of [false, true]) {
  it(`refuses Sign in again while Add account's sign-in into that home is still open${alias ? ", reached through a symlinked CODEX_HOME" : ""}`, async () => {
    const home = mkdtempSync(join(root, "one-login-"));
    const homeCtx = { ...ctx, home, env: alias ? { CODEX_HOME: join(home, "alias") } : {} };
    const local = makeLocal(home, { ...process.env, PATH: bin }, homeCtx);
    const { create, launched } = holdLogins();
    try {
      const added = await local.post({ provider: "codex", name: "new" });
      expect(added.status).toBe(200);
      const pane = (await trackPane(added)).pane_id;
      await launched(0);
      if (alias) symlinkSync(join(home, ".codex-new"), join(home, "alias"));
      const key = (await new UsageService(homeCtx, USAGE_PROVIDERS.filter((entry) => entry.id === "codex")).report()).providers[0]!.key;
      expect(await statusAndCode(await local.post({ provider: "codex", account: key }))).toEqual([409, "login_in_progress"]);
      await finishLogin(pane);
      const later = await local.post({ provider: "codex", account: key });
      expect(later.status).toBe(200);
      await trackPane(later);
      expect(create).toHaveBeenCalledTimes(2);
      await launched(1);
    } finally { create.mockRestore(); }
  });
}

it("refuses to sign in again to one account signed in in two credential homes, rather than guess which", async () => {
  expiredHome("claude", ".claude-dup-a", "dup@example.test");
  expiredHome("claude", ".claude-dup-b", "dup@example.test");
  const rows = (await listed(true)).filter((entry) => entry.account === "dup@example.test");
  expect(rows.length).toBe(1);
  const create = spyTrackTabCreate();
  try {
    expect(await statusAndCode(await start({ provider: "claude", account: rows[0]!.key }))).toEqual([409, "account_ambiguous"]);
    expect(create).not.toHaveBeenCalled();
  } finally { create.mockRestore(); }
});

it("refuses a sign-in when it cannot tell which credential home it would write", async () => {
  const home = mkdtempSync(join(root, "unreadable-"));
  const homeCtx = { ...ctx, home, env: { CODEX_HOME: join(home, "alias") } };
  const local = makeLocal(home, { ...process.env, PATH: bin }, homeCtx);
  const { create, launched } = holdLogins();
  try {
    const added = await local.post({ provider: "codex", name: "new" });
    expect(added.status).toBe(200);
    await trackPane(added);
    await launched(0);
    symlinkSync(join(home, ".codex-new"), join(home, "alias"));
    const key = (await new UsageService(homeCtx, USAGE_PROVIDERS.filter((entry) => entry.id === "codex")).report()).providers[0]!.key;
    const refuse = (): never => { throw Object.assign(new Error("fixture: permission denied"), { code: "EACCES" }); };
    const denied = spyOn(fs, "realpathSync").mockImplementation(Object.assign(refuse, { native: refuse }));
    let again: Response;
    let another: Response;
    try {
      again = await local.post({ provider: "codex", account: key });
      another = await local.post({ provider: "codex", name: "other" });
    } finally { denied.mockRestore(); }
    expect(await statusAndCode(again)).toEqual([409, "credential_home_unreadable"]);
    expect(await statusAndCode(another)).toEqual([409, "credential_home_unreadable"]);
    expect(existsSync(join(home, ".codex-other"))).toBe(false);
    expect(create).toHaveBeenCalledTimes(1);
  } finally { create.mockRestore(); }
});

it("frees the home when the login command could not be sent to its new tab", async () => {
  const { key } = await expiredAccount("codex", ".codex-unsent", "unsent@example.test");
  const send = spyOn(herdr, "paneSendText").mockRejectedValueOnce(new Error("fixture send failed"));
  const create = spyTrackTabCreate();
  let failed: Response;
  try { failed = await start({ provider: "codex", account: key }); } finally { send.mockRestore(); create.mockRestore(); }
  expect(failed.status).toBe(500);
  const { create: held, launched } = holdLogins();
  try {
    const retried = await start({ provider: "codex", account: key });
    expect(retried.status).toBe(200);
    await trackPane(retried);
    await launched(0);
  } finally { held.mockRestore(); }
});

it("refuses to sign in again to an account this PC does not list, without opening a tab", async () => {
  expiredHome("claude", ".claude-refuse", "refuse@example.test");
  expiredHome("claude", ".claude-swap", "before@example.test");
  const shown = await listed(true);
  const key = shown.find((entry) => entry.account === "refuse@example.test")!.key;
  const stale = shown.find((entry) => entry.account === "before@example.test")!.key;
  expiredHome("claude", ".claude-swap", "after@example.test");
  const before = readdirSync(root).sort();
  const create = spyOn(herdr, "tabCreate");
  const workspace = spyOn(herdr, "workspaceCreate");
  try {
    const unknown = await Promise.all([
      { provider: "claude", account: "claude:nobody" }, { provider: "codex", account: "codex:cliproxy:hub-account" },
      { provider: "claude", account: ".claude-refuse" }, { provider: "claude", account: join(root, ".claude-refuse") },
      { provider: "claude", account: "../../etc" }, { provider: "claude", account: "claude@../../etc" },
      { provider: "codex", account: key }, { provider: "claude", account: stale },
    ].map(start));
    const malformed = await Promise.all([
      { provider: "claude", account: 5 }, { provider: "claude", account: null },
      { provider: "claude", account: "x".repeat(257) }, { provider: "claude", account: key, name: "refuse" },
      { provider: "opencode", account: key, replace: true }, { provider: "opencode", account: "opencode@0123456789ab" },
      { provider: "cursor", account: "cursor:c1" }, { provider: "antigravity", account: "antigravity@keychain" },
    ].map(start));
    expect(unknown.map((response) => response.status)).toEqual(unknown.map(() => 404));
    expect(await Promise.all(unknown.map(async (response) => (await response.json()).error.code))).toEqual(unknown.map(() => "account_not_found"));
    expect(malformed.map((response) => response.status)).toEqual(malformed.map(() => 400));
    expect(create).not.toHaveBeenCalled();
    expect(workspace).not.toHaveBeenCalled();
    expect(readdirSync(root).sort()).toEqual(before);
  } finally { create.mockRestore(); workspace.mockRestore(); }
});

it("rejects an existing credential home when its name is reused", async () => {
  mkdirSync(join(root, ".claude-existing"));
  expect((await start({ provider: "claude", name: "existing" })).status).toBe(409);
});

for (const provider of ["claude", "codex"] as const) {
  it(`allows retrying ${provider} with the same name when creating the sign-in tab fails`, async () => {
    const home = mkdtempSync(join(root, "retry-"));
    const local = makeLocal(home, { PATH: bin });
    const create = spyOn(herdr, "tabCreate").mockRejectedValueOnce(new Error("fixture tab creation failed"));
    let failed: Response;
    try { failed = await local.post({ provider, name: "retry" }); } finally { create.mockRestore(); }
    expect(failed.status).toBe(500);
    expect(existsSync(join(home, `.${provider}-retry`))).toBe(false);
    const retried = await local.post({ provider, name: "retry" });
    expect(retried.status).toBe(200);
    await trackPane(retried);
  });
}

it("preserves credentials written before a sign-in launch fails", async () => {
  const home = mkdtempSync(join(root, "preserve-"));
  const credentials = join(home, ".claude-preserve", ".credentials.json");
  const local = makeLocal(home, { PATH: bin });
  const create = spyOn(herdr, "tabCreate").mockImplementationOnce(async () => {
    writeFileSync(credentials, "fixture-existing-credentials");
    throw new Error("fixture tab creation failed after credentials were written");
  });
  try {
    expect((await local.post({ provider: "claude", name: "preserve" })).status).toBe(500);
    expect(readFileSync(credentials, "utf8")).toBe("fixture-existing-credentials");
  } finally { create.mockRestore(); }
});

for (const [provider, cli, argv] of [
  ["cursor", "agent", ["login"]],
  ["copilot", "gh", ["auth", "login", "--hostname", "github.com"]],
  ["grok", "grok", ["login", "--device-auth"]],
  ["opencode", "opencode", ["auth", "login"]],
  ["devin", "devin", ["auth", "login"]],
  ["kimi", "kimi", ["login"]],
] as const) {
  it(`starts ${provider} with official argv and the discovery home when no named homes are supported`, async () => {
    const receipt = `${cli}-receipt.json`;
    await withReceipt(receipt, async (waitReceipt) => {
      const response = await start({ provider });
      expect(response.status).toBe(200);
      const opened = await trackPane(response);
      await waitReceipt();
      expect(opened.device_auth).toBe(provider === "grok");
      expect(readReceipt(receipt)).toEqual({
        argv, home: root,
        ...(provider === "cursor" ? { noOpenBrowser: "1" } : {}),
        ...(provider === "copilot" ? { configHome: join(root, "xdg-config") } : provider === "opencode" || provider === "devin" ? { configHome: join(root, "xdg-data") } : {}),
      });
      expect(readdirSync(root).some((name) => name.startsWith(`.${provider}-`))).toBe(false);
    });
  });
}

it("lists every advertised provider in discovery order without requesting upstream usage", async () => {
  const local = makeLocal(root, { PATH: bin }, { ...ctx, fetch: async () => { throw new Error("upstream usage requested"); } });
  const result = await (await local.get("?providers=claude,codex,cursor,copilot,grok,antigravity,opencode,devin,kimi")).json();
  expect(result.providers.map((provider: { id: string }) => provider.id)).toEqual(["claude", "codex", "cursor", "copilot", "grok", "antigravity", "opencode", "devin", "kimi"]);
  expect(result.providers.filter((provider: { separate_home: boolean }) => provider.separate_home).map((provider: { id: string }) => provider.id)).toEqual(["claude", "codex"]);
});

it("reports an unavailable CLI instead of opening a dead sign-in tab", async () => {
  expect(await statusAndCode(await makeLocal(root, { PATH: "" }, ctx).post({ provider: "cursor" }))).toEqual([409, "cli_unavailable"]);
});

it("omits device auth when the installed Grok help does not list it", async () => {
  const local = makeLocal(root, { PATH: bin, TEST_LOGIN_NO_DEVICE: "1" }, ctx);
  await withReceipt("grok-receipt.json", async (waitReceipt) => {
    const response = await local.post({ provider: "grok" });
    expect(response.status).toBe(200);
    const opened = await trackPane(response);
    await waitReceipt();
    expect(opened.device_auth).toBe(false);
    expect(readReceipt("grok-receipt.json").argv).toEqual(["login"]);
  });
});

it("rejects unknown providers and names for single-home providers before launching a tab", async () => {
  const bodies = [{ provider: "unknown" }, { provider: "constructor" }, { provider: "grok;id" },
    ...["cursor", "copilot", "grok", "opencode", "devin"].flatMap((provider) => ["work", "../escape", "$(id)"].map((name) => ({ provider, name })))];
  expect((await Promise.all(bodies.map(start))).map((response) => response.status)).toEqual(bodies.map(() => 400));
});

const seedOpencodeHome = (prefix: string, key = "fixture-go") => {
  const home = mkdtempSync(join(root, prefix));
  writeFiles(home, { ".local/share/opencode/auth.json": JSON.stringify({ "opencode-go": { type: "api", key } }) });
  return home;
};

it("requires explicit replacement when a single-home sign-in exists", async () => {
  const home = seedOpencodeHome("existing-");
  expect(await statusAndCode(await makeLocal(home, { PATH: bin }).post({ provider: "opencode" }))).toEqual([409, "account_confirmation_required"]);
});

it("lists an existing sign-in without returning its key or fetching provider usage", async () => {
  const home = seedOpencodeHome("metadata-", "fixture-secret-metadata");
  const local = makeLocal(home, { PATH: bin }, { ...ctx, home, fetch: async () => { throw new Error("upstream usage requested"); } });
  const response = await local.get("?provider=opencode");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ accounts: [null] });
});

it("opens the sign-in tab when replacement was explicitly confirmed", async () => {
  const home = seedOpencodeHome("confirmed-");
  const response = await makeLocal(home, { PATH: bin }).post({ provider: "opencode", replace: true });
  expect(response.status).toBe(200);
  await trackPane(response);
});

it("rejects Antigravity login when no standalone command is supported", async () => {
  expect(await statusAndCode(await start({ provider: "antigravity" }))).toEqual([409, "login_not_supported"]);
});
