import { afterEach, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { UsageLoginFollowed, UsageLoginPrompt } from "../shared/usage-login.ts";
import type { UsageReport } from "../shared/protocol.ts";
import { createServer } from "./index.ts";
import { PtySession } from "./pty/session.ts";
import { tempTracker } from "./server-test-helpers.ts";
import { UsageLoginService } from "./usage-login.ts";
import { homeSignIn, UsageService, USAGE_PROVIDERS, type UsageContext } from "./usage.ts";

const dirs = tempTracker("ovis-login-outcome-");
const servers: ReturnType<typeof createServer>[] = [];
afterEach(() => { for (const s of servers.splice(0)) s.stop(); dirs.cleanup(); });

interface FixtureOptions {
  readonly platform?: NodeJS.Platform;
  readonly keychain?: UsageContext["keychain"];
  readonly timing?: { readonly leaseMs: number; readonly maxMs: number };
  readonly env?: Record<string, string>;
}

const claudeOauth = (token: string, expiresAt = 9_999_999_999_999) =>
  JSON.stringify({ claudeAiOauth: { accessToken: token, expiresAt, subscriptionType: "max" } });

const codexAuth = (email: string) => {
  const part = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
  return JSON.stringify({ tokens: { access_token: [part({ alg: "none" }), part({ exp: 9_999_999_999, "https://api.openai.com/profile": { email }, "https://api.openai.com/auth": { chatgpt_account_user_id: email } }), "sig"].join(".") } });
};

function fixture(options: FixtureOptions = {}) {
  const root = dirs.make(), bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), `#!${process.execPath}
import { join } from "node:path";
if (process.argv.includes("--help")) { console.log("login"); process.exit(0); }
const home = process.env.CLAUDE_CONFIG_DIR;
process.stdout.write(await Bun.file(${JSON.stringify(join(import.meta.dir, "fixtures/usage-login/claude.pty"))}).text());
for await (const code of console) {
  if (code === "fail") process.exit(1);
  if (code === "noop") process.exit(0);
  await Bun.write(join(home, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: \`fixture-\${crypto.randomUUID()}\`, expiresAt: code === "write-expired" ? 1 : 9999999999999, subscriptionType: "max" } }));
  if (code === "write-fail") process.exit(1);
  if (code === "write-kill") process.kill(process.pid, "SIGKILL");
  if (!await Bun.file(join(home, ".claude.json")).exists()) await Bun.write(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "added", emailAddress: "added@example.test" } }));
  if (code === "also-elsewhere") {
    await Bun.write(join(process.env.HOME, ".claude-unrelated", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "fixture-unrelated", expiresAt: 9999999999999 } }));
    await Bun.write(join(process.env.HOME, ".claude-unrelated", ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "unrelated", emailAddress: "unrelated@example.test" } }));
  }
  process.exit(0);
}`, { mode: 0o755 });
  writeFileSync(join(bin, "codex"), `#!${process.execPath}
import { join } from "node:path";
import { rmSync } from "node:fs";
if (process.argv.includes("--help")) { console.log("--device-auth"); process.exit(0); }
process.stdout.write(await Bun.file(${JSON.stringify(join(import.meta.dir, "fixtures/usage-login/codex-device.pty"))}).text());
const plan = await Bun.file(join(process.env.HOME, "codex-plan.json")).json();
const own = process.env.CODEX_HOME ?? join(process.env.HOME, ".codex");
for (const { dir, email } of plan.write) {
  const part = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const token = [part({ alg: "none" }), part({ exp: 9999999999, nonce: crypto.randomUUID(), "https://api.openai.com/profile": { email }, "https://api.openai.com/auth": { chatgpt_account_user_id: email } }), "sig"].join(".");
  await Bun.write(join(dir === "own" ? own : dir, "auth.json"), JSON.stringify({ tokens: { access_token: token } }));
}
for (const dir of plan.remove ?? []) rmSync(join(dir === "own" ? own : dir, "auth.json"), { force: true });
if (plan.ran) await Bun.write(join(process.env.HOME, "codex-ran"), "");
process.exit(plan.exit);`, { mode: 0o755 });
  for (const name of ["work", "home", "expired"]) {
    const dir = join(root, `.claude-${name}`);
    mkdirSync(dir);
    writeFileSync(join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: name, emailAddress: `${name}@example.test` } }));
    writeFileSync(join(dir, ".credentials.json"), claudeOauth(`fixture-${name}`, name === "expired" ? 1 : 9_999_999_999_999));
  }
  const ctx: UsageContext = {
    home: root, env: options.env ?? {}, platform: options.platform ?? "linux", now: () => 1_000,
    fetch: async () => Response.json({ five_hour: { utilization: 20 } }),
    keychain: options.keychain ?? (async () => ({ status: "missing" })), run: async () => null, has: () => false,
  };
  const start = () => {
    const login = new UsageLoginService(root, { PATH: bin }, ctx, options.timing);
    const server = createServer({
      port: 0, hostname: "127.0.0.1", token: "", stateDir: join(root, "state"),
      machines: false, registerBridge: false, sidecar: false, terminalAttach: false,
      herdrConfigPath: join(root, "herdr.toml"),
      usage: new UsageService(ctx, USAGE_PROVIDERS.filter((p) => p.id === "claude")), usageLogin: login,
    });
    servers.push(server);
    return { server, login, origin: `http://127.0.0.1:${server.port}` };
  };
  return { root, start };
}

type Host = ReturnType<ReturnType<typeof fixture>["start"]>;
const writeCodexPlan = (root: string, plan: object) => writeFileSync(join(root, "codex-plan.json"), JSON.stringify(plan));

async function beginFollow(host: Host, body: object) {
  const started = await fetch(`${host.origin}/api/usage/login`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, follow: true }),
  });
  expect(started.status).toBe(200);
  const { login_id: id }: UsageLoginFollowed = await started.json();
  const cookie = started.headers.get("set-cookie")?.split(";")[0] ?? "";
  const prompt = async (): Promise<UsageLoginPrompt> => (await fetch(`${host.origin}/api/usage/login/prompt?login=${id}`, { headers: { cookie } })).json();
  const post = (path: string, extra: object = {}) => fetch(`${host.origin}/api/usage/login/${path}`, {
    method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify({ login: id, ...extra }),
  });
  return { id, prompt, post };
}

async function completeCodexLogin(host: Host, body: object) {
  const login = await beginFollow(host, { ...body, provider: "codex" });
  await host.login.settled(login.id);
  const prompt = await login.prompt();
  expect(prompt.ended).toBe(true);
  return prompt;
}

async function untilCode(host: Host, body: object) {
  const login = await beginFollow(host, body);
  for (;;) {
    const changed = host.login.changed(login.id), current = await login.prompt();
    if (current.wants_code) return login;
    if (current.ended) throw new Error("The fixture exited before accepting a code");
    await changed;
  }
}

async function completeLogin(host: Host, body: object, code: string, beforeCode?: () => void) {
  const login = await untilCode(host, body);
  beforeCode?.();
  const ended = host.login.settled(login.id);
  expect((await login.post("code", { code })).status).toBe(204);
  await ended;
  return login.prompt();
}

function heldKeychain() {
  let armed = false;
  const asked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const keychain: UsageContext["keychain"] = async () => {
    if (!armed) return { status: "missing" };
    asked.resolve();
    await release.promise;
    return { status: "missing" };
  };
  return { keychain, arm: () => { armed = true; }, asked: asked.promise, release: () => release.resolve() };
}

function nextKill() {
  const killed = Promise.withResolvers<void>(), original = PtySession.prototype.kill;
  const spy = spyOn(PtySession.prototype, "kill").mockImplementation(function (this: PtySession) { killed.resolve(); return original.call(this); });
  return { killed: killed.promise, restore: () => spy.mockRestore() };
}

function keychainThen(before: Awaited<ReturnType<UsageContext["keychain"]>>) {
  let ran = false;
  const other = claudeOauth("fixture-work-keychain");
  const keychain: UsageContext["keychain"] = async (service) => !service.startsWith("Claude Code-credentials-") ? { status: "missing" }
    : ran ? { status: "found", value: other } : before;
  return { keychain, ran: () => { ran = true; } };
}

function codexKeychainHome(before: Awaited<ReturnType<UsageContext["keychain"]>>) {
  let root = "";
  const old = codexAuth("keychain@example.test");
  const keychain: UsageContext["keychain"] = async (service) => service !== "Codex Auth" ? { status: "missing" }
    : existsSync(join(root, "codex-ran")) ? { status: "found", value: old } : before;
  const made = fixture({ platform: "darwin", keychain });
  root = made.root;
  mkdirSync(join(root, ".codex"));
  writeFileSync(join(root, ".codex", "auth.json"), codexAuth("file@example.test"));
  writeCodexPlan(root, { write: [], remove: ["own"], ran: true, exit: 0 });
  return made;
}

it("re-authenticates the expired account in its own home and reports it signed in", async () => {
  const { root, start } = fixture(), host = start();
  const other = readFileSync(join(root, ".claude-work", ".credentials.json"), "utf8");
  expect((await completeLogin(host, { provider: "claude", account: "claude:expired" }, "success")).succeeded).toBe(true);
  const report: UsageReport = await (await fetch(`${host.origin}/api/usage`)).json();
  expect(report.providers.find((a) => a.key === "claude:expired")?.problem).toBeNull();
  expect(readFileSync(join(root, ".claude-work", ".credentials.json"), "utf8")).toBe(other);
});

it.each([
  ["does not report a failed re-login as successful just because other accounts exist", "claude:expired", "fail"],
  ["does not count an exit 0 that left the home's earlier sign-in as it was", "claude:work", "noop"],
  ["does not count a CLI a signal ended, even after it wrote a new sign-in", "claude:work", "write-kill"],
  ["does not count a CLI that wrote a new sign-in and then exited with an error", "claude:work", "write-fail"],
  ["does not count a new sign-in that has already expired", "claude:work", "write-expired"],
] as const)("%s", async (_label, account, code) => {
  expect((await completeLogin(fixture().start(), { provider: "claude", account }, code)).succeeded).toBe(false);
});

it("does not count a sign-in cancelled while its home is read after the CLI exited", async () => {
  const held = heldKeychain(), host = fixture({ platform: "darwin", keychain: held.keychain }).start();
  const login = await untilCode(host, { provider: "claude", account: "claude:work" });
  held.arm();
  const ended = host.login.settled(login.id);
  expect((await login.post("code", { code: "success" })).status).toBe(204);
  await held.asked;
  const kill = nextKill();
  try {
    const cancelled = login.post("cancel");
    await kill.killed;
    held.release();
    expect((await cancelled).status).toBe(204);
  } finally { kill.restore(); }
  await ended;
  expect((await login.prompt()).succeeded).toBe(false);
});

it("does not count a sign-in whose deadline passed while its home is read after the CLI exited", async () => {
  const held = heldKeychain(), host = fixture({ platform: "darwin", keychain: held.keychain, timing: { leaseMs: 30_000, maxMs: 3_000 } }).start();
  const login = await untilCode(host, { provider: "claude", account: "claude:work" });
  held.arm();
  const ended = host.login.settled(login.id), kill = nextKill();
  try {
    expect((await login.post("code", { code: "success" })).status).toBe(204);
    await held.asked;
    await kill.killed;
    held.release();
  } finally { kill.restore(); }
  await ended;
  expect((await login.prompt()).succeeded).toBe(false);
}, 15_000);

it("does not count a home whose earlier sign-in could not be read as newly signed in", async () => {
  let locked = true;
  const old = claudeOauth("fixture-work");
  const { root, start } = fixture({
    platform: "darwin",
    keychain: async (s) => s.startsWith("Claude Code-credentials-") && locked ? { status: "locked" } : s.startsWith("Claude Code-credentials-") ? { status: "found", value: old } : { status: "missing" },
  });
  rmSync(join(root, ".claude-work", ".credentials.json"));
  expect((await completeLogin(start(), { provider: "claude", account: "claude:work" }, "noop", () => { locked = false; })).succeeded).toBe(false);
});

it.each([
  ["does not count a home whose keychain was locked before, though its credential file read", { status: "locked" } as const],
  ["does not count a home whose keychain item was not a sign-in it could read before", { status: "found", value: "{not json" } as const],
])("%s", async (_label, before) => {
  const held = keychainThen(before);
  expect((await completeLogin(fixture({ platform: "darwin", keychain: held.keychain }).start(), { provider: "claude", account: "claude:work" }, "noop", held.ran)).succeeded).toBe(false);
});

it("does not count a token another of the home's keychain queries already held", async () => {
  let ran = false, work = "";
  const keychain: UsageContext["keychain"] = async (service, account) => service !== work ? { status: "missing" }
    : account === "fixture-user" ? (ran ? { status: "missing" } : { status: "found", value: claudeOauth("fixture-keychain-a") })
    : { status: "found", value: claudeOauth("fixture-keychain-b") };
  const made = fixture({ platform: "darwin", keychain, env: { USER: "fixture-user" } });
  work = `Claude Code-credentials-${createHash("sha256").update(join(made.root, ".claude-work")).digest("hex").slice(0, 8)}`;
  expect((await completeLogin(made.start(), { provider: "claude", account: "claude:work" }, "noop", () => { ran = true; })).succeeded).toBe(false);
});

it.each([
  ["does not count a default Codex home whose keychain was locked before, though its auth.json read", { status: "locked" } as const],
  ["does not count a default Codex home whose keychain item was not JSON before, though its auth.json read", { status: "found", value: "{not json" } as const],
  ["does not count a token the default Codex home's keychain already held once the file is gone", { status: "found", value: codexAuth("keychain@example.test") } as const],
])("%s", async (_label, before) => {
  expect((await completeCodexLogin(codexKeychainHome(before).start(), { default: true, replace: true })).succeeded).toBe(false);
});

it("names the account this login signed in, not one another home gained meanwhile", async () => {
  const result = await completeLogin(fixture().start(), { provider: "claude", name: "added" }, "also-elsewhere");
  expect([result.succeeded, result.account]).toEqual([true, "added@example.test"]);
});

it.each([
  ["signs a Codex home that held only an API key in to its first account", JSON.stringify({ OPENAI_API_KEY: "fixture-api-key", tokens: null }), { default: true, replace: true }, "own", "first@example.test", true],
  ["reports a first Codex sign-in in its default home as signed in", null, { default: true }, "own", "first@example.test", true],
  ["signs a named Codex home in to its own account only", codexAuth("other@example.test"), { name: "team" }, "own", "team@example.test", true],
  ["does not credit a Codex home another sign-in wrote while this one failed", null, { name: "team" }, ".codex-elsewhere", "unrelated@example.test", false],
] as const)("%s", async (_label, existingAuth, body, targetDir, email, succeeded) => {
  const { root, start } = fixture();
  if (existingAuth !== null) { mkdirSync(join(root, ".codex")); writeFileSync(join(root, ".codex", "auth.json"), existingAuth); }
  writeCodexPlan(root, { write: [{ dir: targetDir === "own" ? "own" : join(root, targetDir), email }], exit: 0 });
  const result = await completeCodexLogin(start(), body);
  expect(result.succeeded).toBe(succeeded);
  if (succeeded) expect(result.account).toBe(email);
});

it("tells a home whose credential file will not read from one that holds none", async () => {
  const { root } = fixture();
  const ctx: UsageContext = { home: root, env: {}, platform: "linux", now: () => 1_000, fetch: async () => Response.json({}), keychain: async () => ({ status: "missing" }), run: async () => null, has: () => false };
  const dir = join(root, ".codex-damaged"), claudeDir = join(root, ".claude-mcp");
  mkdirSync(dir); mkdirSync(claudeDir);
  expect(await homeSignIn(ctx, "codex", { kind: "dir", dir })).toBeNull();
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "fixture-api-key", tokens: null }));
  expect(await homeSignIn(ctx, "codex", { kind: "dir", dir })).toBeNull();
  writeFileSync(join(claudeDir, ".credentials.json"), JSON.stringify({ mcpOAuth: { server: { accessToken: "fixture-mcp" } } }));
  expect(await homeSignIn(ctx, "claude", { kind: "dir", dir: claudeDir })).toBeNull();
  writeFileSync(join(dir, "auth.json"), "{not json");
  expect(await homeSignIn(ctx, "codex", { kind: "dir", dir })).toBe("unknown");
  writeFileSync(join(dir, "auth.json"), "x".repeat(2 * 1024 * 1024));
  expect(await homeSignIn(ctx, "codex", { kind: "dir", dir })).toBe("unknown");
});
