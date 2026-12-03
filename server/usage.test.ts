import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { tempDir } from "../shared/fs-test-helpers.ts";
import type { UsageReport } from "../shared/protocol.ts";
import { FRESH_MS, handleStatuslineRequest, handleUsageRequest, MAX_READ_BYTES, MIN_REFRESH_MS, RETRY_MS, runCommand, USAGE_PROVIDERS, UsageHttpError, UsageService, type KeychainRead, type UsageContext, type UsageProvider } from "./usage.ts";
import { installStatusline } from "./statusline-install.ts";
import { STALE_MS } from "./statusline.ts";
import { UsageLoginService } from "./usage-login.ts";

const NOW = Date.parse("2026-09-29T12:00:00Z");
const HOUR = 3600_000;
const CODEX_USAGE = "https://chatgpt.com/backend-api/wham/usage";
const CODEX_RESETS = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
const CLAUDE_USAGE = "https://api.anthropic.com/api/oauth/usage";
const COPILOT_USAGE = "https://api.github.com/copilot_internal/user";
const GROK_USAGE = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const CURSOR_USAGE = "https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage";
const OPENCODE_USAGE = "https://opencode.ai/zen/go/v1/usage";
const GH_STATUS_CMD = "gh auth status --hostname github.com --json hosts";
const GH_TOKEN_CMD = "gh auth token --hostname github.com";

type Reply = { status?: number; body?: unknown; raw?: string; error?: Error; headers?: Record<string, string>; gate?: Promise<void> };

let home: string;
let now: number;
let replies: Map<string, Reply>;
let requests: Array<{ url: string; init: RequestInit }>;
let keychain: Map<string, KeychainRead>;
let commands: Map<string, string>;
let commandCalls: string[][];
let absent: Set<string>;

const jwt = (claims: Record<string, unknown>) => ["e30", Buffer.from(JSON.stringify(claims)).toString("base64url"), "sig"].join(".");
const only = (id: string) => USAGE_PROVIDERS.filter((p) => p.id === id);
const write = (path: string, value: unknown) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
};
const authHeaders = () => requests.map((r) => new Headers(r.init.headers).get("authorization"));
const authHeader = (i = 0) => authHeaders()[i];

function context(platform: NodeJS.Platform = "linux", overrides: Partial<UsageContext> = {}): UsageContext {
  return {
    home, platform, env: { USER: "me" }, now: () => now,
    async fetch(url, init) {
      requests.push({ url, init });
      const reply = replies.get(url);
      if (!reply) throw new Error(`unexpected request ${url}`);
      await reply.gate;
      if (reply.error) throw reply.error;
      return new Response(reply.raw ?? JSON.stringify(reply.body ?? {}), { status: reply.status ?? 200, headers: reply.headers });
    },
    keychain: async (service, account) => keychain.get(`${service}|${account ?? ""}`) ?? { status: "missing" },
    run: async (argv) => { commandCalls.push(argv); return commands.get(argv.join(" ")) ?? null; },
    has: (command) => !absent.has(command),
    ...overrides,
  };
}

const reportFor = (id: string, platform: NodeJS.Platform = "linux", overrides: Partial<UsageContext> = {}) =>
  new UsageService(context(platform, overrides), only(id)).report();
const providerFor = async (id: string, platform: NodeJS.Platform = "linux", overrides: Partial<UsageContext> = {}) =>
  (await reportFor(id, platform, overrides)).providers[0];

async function quietWarn<T>(fn: () => Promise<T>): Promise<T> {
  const warn = console.warn;
  console.warn = () => {};
  try { return await fn(); } finally { console.warn = warn; }
}

function signInCodex(exp = NOW / 1000 + HOUR / 1000, dir = ".codex", user = "user-1", email = "me@example.com") {
  write(join(home, dir, "auth.json"), {
    tokens: {
      access_token: jwt({ exp, "https://api.openai.com/auth": { chatgpt_plan_type: "plus", chatgpt_account_user_id: `${user}__acct-1` }, "https://api.openai.com/profile": { email } }),
      account_id: "acct-1", refresh_token: "r",
    },
  });
}

const codexReply = (used = 77, extra: Record<string, unknown> = {}): Reply => ({
  body: {
    plan_type: "pro",
    rate_limit: {
      primary_window: { used_percent: 12, limit_window_seconds: 18_000, reset_at: NOW / 1000 + 3600 },
      secondary_window: { used_percent: used, limit_window_seconds: 604_800, reset_after_seconds: 7200 },
    },
    ...extra,
  },
});

function signInClaude(opts: { token?: string; expiresAt?: number | null; dir?: string; uuid?: string; email?: string; plan?: string; keychainOnly?: boolean; kcService?: string } = {}) {
  const oauth: Record<string, unknown> = { accessToken: opts.token ?? "k" };
  if (opts.expiresAt !== null) oauth["expiresAt"] = opts.expiresAt ?? (NOW + HOUR);
  if (opts.plan) oauth["subscriptionType"] = opts.plan;
  if (opts.keychainOnly || opts.kcService) {
    keychain.set(opts.kcService ?? "Claude Code-credentials|me", { status: "found", value: JSON.stringify({ claudeAiOauth: oauth }) });
  }
  if (!opts.keychainOnly) write(join(home, opts.dir ?? ".claude", ".credentials.json"), { claudeAiOauth: oauth });
  if (opts.uuid || opts.email) {
    const target = opts.dir ? join(home, opts.dir, ".claude.json") : join(home, ".claude.json");
    write(target, { oauthAccount: { ...(opts.uuid ? { accountUuid: opts.uuid } : {}), ...(opts.email ? { emailAddress: opts.email } : {}) } });
  }
}

function writeStatusline(payload: Record<string, unknown>, mtime = NOW) {
  const path = join(home, ".herdr", "statusline-last.json");
  write(path, payload);
  utimesSync(path, new Date(mtime), new Date(mtime));
  return path;
}

const opencodeDir = () => join(home, ".local", "share", "opencode");
const resetOpencode = () => rmSync(opencodeDir(), { recursive: true, force: true });
const opencodeOauth = (metadata: Record<string, unknown> | null = { server: "https://console.opencode.ai", accountID: "acc_1", email: "me@example.com", orgID: "wrk_1", orgName: "Personal" }, expires = NOW + 24 * HOUR) =>
  ({ type: "oauth", methodID: "device", refresh: "oc_refresh", access: "oc_access", expires, ...(metadata ? { metadata } : {}) });

function opencodeStore(rows: Array<{ id?: string; integration?: string; label?: string; value: unknown; active?: number | null; updated?: number }>, dir = opencodeDir(), v1 = false) {
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "opencode.db"));
  db.exec("create table credential (id text primary key, integration_id text, label text, value text, active integer, time_created integer, time_updated integer)");
  if (!v1) db.exec("create table session_v2 (id text primary key)");
  const insert = db.query("insert into credential values (?, ?, ?, ?, ?, ?, ?)");
  rows.forEach((row, i) => insert.run(row.id ?? `cred_${i}`, row.integration ?? "opencode-go", row.label ?? "OpenCode Go", JSON.stringify(row.value), row.active === undefined ? 1 : row.active, i, row.updated ?? i));
  db.close();
}

const copilotFetch = (replyFor: (auth: string) => { status?: number; body?: unknown }): UsageContext["fetch"] => async (target, init) => {
  requests.push({ url: target, init });
  const res = replyFor((init.headers as Record<string, string>)["authorization"] ?? "");
  return new Response(JSON.stringify(res.body ?? {}), { status: res.status ?? 200 });
};

beforeEach(() => {
  home = tempDir("herdr-usage-");
  now = NOW;
  replies = new Map();
  requests = [];
  keychain = new Map();
  commands = new Map();
  commandCalls = [];
  absent = new Set();
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("providers", () => {
  it("lists nothing when no CLI is signed in, and asks no one", async () => {
    expect(await new UsageService(context("darwin")).report()).toEqual({ server_time: expect.any(String), providers: [] });
    expect(requests).toEqual([]);
  });

  it("reads Codex windows with the account header and names them by length", async () => {
    signInCodex();
    replies.set(CODEX_USAGE, codexReply());
    expect((await reportFor("codex")).providers).toEqual([{
      id: "codex", key: "codex:user-1__acct-1", account: "me@example.com", plan: "pro", problem: null, checked_at: new Date(NOW).toISOString(),
      windows: [
        { kind: "session", scope: null, used_percent: 12, resets_at: new Date(NOW + HOUR).toISOString(), starts_at: new Date(NOW - 4 * HOUR).toISOString() },
        { kind: "week", scope: null, used_percent: 77, resets_at: new Date(NOW + 2 * HOUR).toISOString(), starts_at: new Date(NOW + 2 * HOUR - 7 * 24 * HOUR).toISOString() },
      ],
    }]);
    const headers = requests[0]!.init.headers as Record<string, string>;
    expect(headers["authorization"]).toStartWith("Bearer ");
    expect(headers["chatgpt-account-id"]).toBe("acct-1");
  });

  it("prefers the Claude keychain item on macOS and reads the scoped weekly limits", async () => {
    signInClaude({ token: "k", plan: "max", keychainOnly: true });
    signInClaude({ token: "file" });
    replies.set(CLAUDE_USAGE, { body: {
      five_hour: { utilization: 42, resets_at: "2026-09-29T14:00:00.000Z" },
      seven_day: { utilization: 63.44, resets_at: "2026-10-03T00:00:00Z" },
      seven_day_opus: null,
      seven_day_sonnet: { utilization: 5, resets_at: null },
    } });
    const usage = await providerFor("claude", "darwin");
    expect(authHeader()).toBe("Bearer k");
    expect(usage!.plan).toBe("max");
    expect(usage!.windows).toEqual([
      { kind: "session", scope: null, used_percent: 42, resets_at: "2026-09-29T14:00:00.000Z", starts_at: "2026-09-29T09:00:00.000Z" },
      { kind: "week", scope: null, used_percent: 63.4, resets_at: "2026-10-03T00:00:00.000Z", starts_at: "2026-09-26T00:00:00.000Z" },
      { kind: "week", scope: "Sonnet", used_percent: 5, resets_at: null, starts_at: null },
    ]);
  });

  it.each([
    { name: "reads Claude's extra usage in its currency, against its monthly cap", body: { five_hour: { utilization: 42, resets_at: null }, extra_usage: { is_enabled: true, monthly_limit: 1539, used_credits: 1219, utilization: 79.2, currency: "EUR" } }, credits: { kind: "spend", currency: "EUR", used: 12.19, limit: 15.39, used_percent: 79.2 } },
    { name: "lists no Claude credits when extra usage is off", body: { five_hour: { utilization: 42, resets_at: null }, extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null } }, credits: undefined },
    { name: "reads Claude's uncapped extra usage as spend with no limit, in yen without cents", body: { extra_usage: { is_enabled: true, monthly_limit: null, used_credits: 830, utilization: null, currency: "JPY" } }, credits: { kind: "spend", currency: "JPY", used: 830, limit: null, used_percent: null } },
  ])("$name", async ({ body, credits }) => {
    signInClaude();
    replies.set(CLAUDE_USAGE, { body });
    const usage = await providerFor("claude");
    expect(requests.map((r) => r.url)).toEqual([CLAUDE_USAGE]);
    if (credits) expect(usage!.credits).toEqual(credits);
    else expect(usage).not.toHaveProperty("credits");
    expect(usage).not.toHaveProperty("resets");
  });

  it("reads Codex's credit balance and its limit resets with the soonest expiry", async () => {
    signInCodex();
    replies.set(CODEX_USAGE, codexReply(77, { credits: { has_credits: true, unlimited: false, balance: "31.84" }, rate_limit_reset_credits: { available_count: 2 } }));
    replies.set(CODEX_RESETS, { body: { available_count: 2, credits: [
      { id: "r1", reset_type: "codex_rate_limits", status: "available", granted_at: "2026-09-20T00:00:00Z", expires_at: new Date(NOW + 30 * HOUR).toISOString() },
      { id: "r2", reset_type: "codex_rate_limits", status: "available", granted_at: "2026-09-21T00:00:00Z", expires_at: new Date(NOW + 8 * HOUR).toISOString() },
      { id: "r3", reset_type: "codex_rate_limits", status: "redeemed", granted_at: "2026-09-19T00:00:00Z", expires_at: new Date(NOW + HOUR).toISOString() },
    ] } });
    const usage = await providerFor("codex");
    expect(usage!.credits).toEqual({ kind: "balance", balance: 31.84, unlimited: false });
    expect(usage!.resets).toEqual({ available: 2, expires_at: new Date(NOW + 8 * HOUR).toISOString() });
    expect((requests[1]!.init.headers as Record<string, string>)["chatgpt-account-id"]).toBe("acct-1");
  });

  it("keeps Codex's reset count when the list of resets cannot be read, and asks for it only when one is left", async () => {
    signInCodex();
    replies.set(CODEX_USAGE, codexReply(77, { credits: { has_credits: false, unlimited: true, balance: null }, rate_limit_reset_credits: { available_count: 1 } }));
    replies.set(CODEX_RESETS, { status: 500 });
    const service = new UsageService(context(), only("codex"));
    const [usage] = (await service.report()).providers;
    expect(usage!.problem).toBeNull();
    expect(usage!.credits).toEqual({ kind: "balance", balance: null, unlimited: true });
    expect(usage!.resets).toEqual({ available: 1, expires_at: null });
    requests.length = 0;
    now += FRESH_MS;
    replies.set(CODEX_USAGE, codexReply(77, { credits: { has_credits: false, unlimited: false, balance: "0" }, rate_limit_reset_credits: { available_count: 0 } }));
    const [later] = (await service.report()).providers;
    expect(requests.map((r) => r.url)).toEqual([CODEX_USAGE]);
    expect(later).not.toHaveProperty("credits");
    expect(later).not.toHaveProperty("resets");
  });

  it("keeps a fresh Codex reading when its list of resets answers 429", async () => {
    signInCodex();
    replies.set(CODEX_USAGE, codexReply(77, { rate_limit_reset_credits: { available_count: 1 } }));
    replies.set(CODEX_RESETS, { status: 429, headers: { "retry-after": "3600" } });
    const usage = await providerFor("codex");
    expect(usage!.problem).toBeNull();
    expect(usage!.windows.map((w) => w.used_percent)).toEqual([12, 77]);
    expect(usage!.resets).toEqual({ available: 1, expires_at: null });
  });

  it("keeps the last credits and resets through a failed read, as it keeps the windows", async () => {
    signInCodex();
    replies.set(CODEX_USAGE, codexReply(77, { credits: { has_credits: true, unlimited: false, balance: "12" }, rate_limit_reset_credits: { available_count: 1 } }));
    replies.set(CODEX_RESETS, { body: { available_count: 1, credits: [] } });
    const service = new UsageService(context(), only("codex"));
    await service.report();
    now += FRESH_MS;
    replies.set(CODEX_USAGE, { status: 500 });
    await quietWarn(async () => {
      const [usage] = (await service.report()).providers;
      expect(usage!.problem).toBe("failed");
      expect(usage!.credits).toEqual({ kind: "balance", balance: 12, unlimited: false });
      expect(usage!.resets).toEqual({ available: 1, expires_at: null });
    });
  });

  it("reads Claude's windows from the status line Claude's own payload keeps, asking an endpoint that refuses only once", async () => {
    signInClaude({ token: "k", plan: "max", uuid: "uuid-1", keychainOnly: true });
    writeStatusline({ _herdr: { account: { id: "uuid-1" } }, session_id: "s", model: { display_name: "Opus 5.5" }, rate_limits: {
      five_hour: { used_percentage: 17, resets_at: (NOW + 2 * HOUR) / 1000 },
      seven_day: { used_percentage: 64, resets_at: (NOW + 48 * HOUR) / 1000 },
    } });
    replies.set(CLAUDE_USAGE, { status: 403, body: { error: { message: "Request not allowed" } } });
    const service = new UsageService(context("darwin"), only("claude"));
    const [usage] = (await service.report()).providers;
    expect(requests).toHaveLength(1);
    now += FRESH_MS;
    expect((await service.report()).providers[0]).toMatchObject({ problem: null, windows: [{ used_percent: 17 }, { used_percent: 64 }] });
    expect(requests).toHaveLength(1);
    expect(usage).toMatchObject({ problem: null, plan: "max", windows: [
      { kind: "session", scope: null, used_percent: 17, resets_at: new Date(NOW + 2 * HOUR).toISOString(), starts_at: new Date(NOW + 2 * HOUR - 5 * HOUR).toISOString() },
      { kind: "week", scope: null, used_percent: 64, resets_at: new Date(NOW + 48 * HOUR).toISOString(), starts_at: new Date(NOW + 48 * HOUR - 7 * 24 * HOUR).toISOString() },
    ] });
  });

  it("uses only the captured account's local limits, falling back for other or unknown accounts", async () => {
    signInClaude({ token: "personal", uuid: "personal" });
    signInClaude({ token: "work", dir: ".claude-work", uuid: "work" });
    writeStatusline({ _herdr: { account: { id: "work" } }, rate_limits: { five_hour: { used_percentage: 17 } } });
    replies.set(CLAUDE_USAGE, { body: { five_hour: { utilization: 42 } } });
    expect((await reportFor("claude")).providers.map((u) => [u.key, u.windows[0]?.used_percent])).toEqual([["claude:personal", 42], ["claude:work", 17]]);
    expect(authHeaders()).toEqual(["Bearer personal", "Bearer work"]);
    requests.length = 0;
    writeStatusline({ rate_limits: { five_hour: { used_percentage: 99 } } });
    expect((await reportFor("claude")).providers.map((u) => u.windows[0]?.used_percent)).toEqual([42, 42]);
    expect(requests).toHaveLength(2);
  });

  it("falls back to the Claude endpoint when every captured usage window has reset", async () => {
    signInClaude({ uuid: "a" });
    writeStatusline({ _herdr: { account: { id: "a" } }, rate_limits: { five_hour: { used_percentage: 99, resets_at: NOW / 1000 } } }, NOW - 60_000);
    replies.set(CLAUDE_USAGE, { body: { five_hour: { utilization: 1 } } });
    expect((await providerFor("claude"))?.windows[0]?.used_percent).toBe(1);
    expect(requests).toHaveLength(1);
  });

  it("invalidates a cached local reading at its reset instead of waiting for the report TTL", async () => {
    signInClaude({ uuid: "a" });
    writeStatusline({ _herdr: { account: { id: "a" } }, rate_limits: { five_hour: { used_percentage: 99, resets_at: (NOW + 60_000) / 1000 } } });
    replies.set(CLAUDE_USAGE, { body: { five_hour: { utilization: 1 } } });
    const service = new UsageService(context(), only("claude"));
    expect((await service.report()).providers[0]?.windows[0]?.used_percent).toBe(99);
    expect(requests).toHaveLength(1);
    now += 60_000;
    expect((await service.report()).providers[0]?.windows[0]?.used_percent).toBe(1);
    expect(requests).toHaveLength(2);
  });

  it("accepts matched local Claude limits with an expired token but never sends that token", async () => {
    signInClaude({ token: "expired", expiresAt: NOW - HOUR, uuid: "a" });
    const path = writeStatusline({ _herdr: { account: { id: "a" } }, rate_limits: { five_hour: { used_percentage: 17 } } });
    const usage = await providerFor("claude");
    expect(usage).toMatchObject({ problem: null, windows: [{ used_percent: 17 }] });
    rmSync(path);
    expect((await providerFor("claude"))?.problem).toBe("expired");
    expect(requests).toEqual([]);
  });

  it("takes a capture hours old over the endpoint while its windows stand, and asks the endpoint once one started over", async () => {
    signInClaude({ uuid: "a" });
    const taken = NOW - 4 * HOUR;
    const capture = (fiveHourResets: number, at = taken) => writeStatusline({
      _herdr: { account: { id: "a" } },
      rate_limits: { five_hour: { used_percentage: 17, resets_at: fiveHourResets / 1000 }, seven_day: { used_percentage: 30, resets_at: (NOW + 48 * HOUR) / 1000 } },
    }, at);
    capture(NOW + HOUR);
    replies.set(CLAUDE_USAGE, { body: { five_hour: { utilization: 42 } } });
    expect(await providerFor("claude")).toMatchObject({ problem: null, checked_at: new Date(taken).toISOString(), windows: [{ used_percent: 17 }, { used_percent: 30 }] });
    expect(requests).toHaveLength(1);
    capture(NOW - 60_000);
    expect(await providerFor("claude")).toMatchObject({ problem: null, checked_at: new Date(NOW).toISOString(), windows: [{ used_percent: 42 }] });
    expect(requests).toHaveLength(2);
    replies.set(CLAUDE_USAGE, { status: 403, body: { error: { message: "Request not allowed" } } });
    expect(await providerFor("claude")).toMatchObject({ problem: null, checked_at: new Date(taken).toISOString(), windows: [{ used_percent: 30 }] });
    expect(requests).toHaveLength(3);
    replies.set(CLAUDE_USAGE, { body: { five_hour: { utilization: 42 } } });
    capture(NOW - 1000, NOW - 60_000);
    expect((await providerFor("claude"))?.windows[0]?.used_percent).toBe(42);
    expect(requests).toHaveLength(4);
  });

  it("asks the endpoint beside a fresh status line for a model's own week, refreshing at STALE_MS and dropping at reset (#4908)", async () => {
    signInClaude({ expiresAt: NOW + 24 * HOUR, uuid: "a" });
    const capture = (fiveHour: number) => writeStatusline({
      _herdr: { account: { id: "a" } },
      rate_limits: { five_hour: { used_percentage: fiveHour, resets_at: (now + HOUR) / 1000 }, seven_day: { used_percentage: 64, resets_at: (NOW + 96 * HOUR) / 1000 } },
    }, now);
    const fable = (percent: number, reset = NOW + 96 * HOUR): Reply => ({ body: { five_hour: { utilization: 99 }, seven_day: { utilization: 99 },
      limits: [{ kind: "weekly_scoped", percent, resets_at: new Date(reset).toISOString(), scope: { model: { display_name: "Fable" } } }] } });
    replies.set(CLAUDE_USAGE, fable(79));
    capture(17);
    const service = new UsageService(context(), only("claude"));
    const windows = async () => (await service.report()).providers[0]!.windows.map((w) => [w.scope, w.used_percent]);
    expect(await windows()).toEqual([[null, 17], [null, 64], ["Fable", 79]]);
    expect(requests).toHaveLength(1);
    now += FRESH_MS; capture(18);
    expect(await windows()).toEqual([[null, 18], [null, 64], ["Fable", 79]]);
    expect(requests).toHaveLength(1);
    now = NOW + STALE_MS; capture(19); replies.set(CLAUDE_USAGE, fable(81));
    expect(await windows()).toEqual([[null, 19], [null, 64], ["Fable", 81]]);
    expect(requests).toHaveLength(2);

    now = NOW; requests.length = 0; capture(17);
    replies.set(CLAUDE_USAGE, fable(99, NOW + 60_000));
    const s2 = new UsageService(context(), only("claude"));
    expect((await s2.report()).providers[0]!.windows.map((w) => w.scope)).toEqual([null, null, "Fable"]);
    now += 60_000;
    expect((await s2.report()).providers[0]!.windows.map((w) => w.scope)).toEqual([null, null]);
    expect(requests).toHaveLength(1);
  });

  it("shows a status-line reading that comes during a 429's backoff, without asking the endpoint, and keeps the offer meanwhile", async () => {
    signInClaude({ expiresAt: NOW + 2 * HOUR, uuid: "a" });
    replies.set(CLAUDE_USAGE, { status: 429, headers: { "retry-after": "3600" } });
    const service = new UsageService(context(), only("claude"));
    expect((await service.report()).providers[0]).toMatchObject({ problem: "rate_limited", statusline_offer: true });
    now += MIN_REFRESH_MS;
    expect((await service.report(true)).providers[0]).toMatchObject({ problem: "rate_limited", statusline_offer: true });
    writeStatusline({ _herdr: { account: { id: "a" } }, rate_limits: { five_hour: { used_percentage: 37, resets_at: (NOW + HOUR) / 1000 } } }, now);
    now += MIN_REFRESH_MS;
    expect((await service.report(true)).providers[0]).toMatchObject({ problem: null, windows: [{ used_percent: 37 }] });
    expect(requests).toHaveLength(1);
  });

  it("asks the endpoint over a capture whose window names no reset once it is minutes old", async () => {
    signInClaude({ uuid: "a" });
    writeStatusline({ _herdr: { account: { id: "a" } }, rate_limits: { five_hour: { used_percentage: 96 } } }, NOW - 30 * 60_000);
    replies.set(CLAUDE_USAGE, { body: { five_hour: { utilization: 4 } } });
    expect((await providerFor("claude"))?.windows[0]?.used_percent).toBe(4);
    expect(requests).toHaveLength(1);
  });

  it("reads again when a capture grows too old, and keeps what only the endpoint gives beside it", async () => {
    signInClaude({ expiresAt: NOW + 8 * HOUR, uuid: "a" });
    replies.set(CLAUDE_USAGE, { body: {
      seven_day: { utilization: 20, resets_at: new Date(NOW + 48 * HOUR).toISOString() },
      seven_day_opus: { utilization: 100, resets_at: new Date(NOW + 48 * HOUR).toISOString() },
      extra_usage: { is_enabled: true, monthly_limit: 2000, used_credits: 1321, utilization: 66, currency: "USD" },
    } });
    const service = new UsageService(context(), only("claude"));
    await service.report();
    now += FRESH_MS;
    writeStatusline({ _herdr: { account: { id: "a" } }, rate_limits: { seven_day: { used_percentage: 17, resets_at: (NOW + 48 * HOUR) / 1000 } } }, now - (6 * HOUR - 60_000));
    const [merged] = (await service.report()).providers;
    expect(merged!.windows.map((w) => [w.scope, w.used_percent])).toEqual([[null, 17], ["Opus", 100]]);
    expect(merged!.credits).toMatchObject({ kind: "spend", used: 13.21 });
    expect(requests).toHaveLength(1);
    now += 61_000;
    expect((await service.report()).providers[0]!.windows[0]!.used_percent).toBe(20);
    expect(requests).toHaveLength(2);
  });

  it("names what a failed Claude read ran into, and offers the status line for it and for a 429", async () => {
    signInClaude();
    const read = async (reply: Reply) => { replies.set(CLAUDE_USAGE, reply); return providerFor("claude"); };
    await quietWarn(async () => {
      expect(await read({ status: 529, body: { type: "error", error: { type: "overloaded_error" } } })).toMatchObject({ problem: "failed", failure: "upstream", statusline_offer: true });
      expect(await read({ raw: "<!DOCTYPE html><title>Just a moment...</title>" })).toMatchObject({ problem: "failed", failure: "bad_response", statusline_offer: true });
      expect(await read({ error: new DOMException("The operation timed out.", "TimeoutError") })).toMatchObject({ problem: "failed", failure: "timeout" });
      expect(await read({ error: Object.assign(new TypeError("Unable to connect"), { code: "ECONNREFUSED" }) })).toMatchObject({ problem: "failed", failure: "network" });
      const notFound = await read({ status: 404 });
      expect(notFound).toMatchObject({ problem: "failed", statusline_offer: true });
      expect(notFound).not.toHaveProperty("failure");
      expect(await read({ status: 429, headers: { "retry-after": "60" } })).toMatchObject({ problem: "rate_limited", statusline_offer: true });
      installStatusline({ home });
      expect(await read({ status: 529 })).not.toHaveProperty("statusline_offer");
    });
  });

  it("offers the status line for a 403 to a token that has not expired, never for a real expiry or once it is on", async () => {
    signInClaude({ uuid: "a" });
    replies.set(CLAUDE_USAGE, { status: 403, body: { error: { message: "Request not allowed" } } });
    expect(await providerFor("claude")).toMatchObject({ problem: "expired", statusline_offer: true });
    replies.set(CLAUDE_USAGE, { status: 401, body: {} });
    expect(await providerFor("claude")).not.toHaveProperty("statusline_offer");
    replies.set(CLAUDE_USAGE, { status: 403, body: { error: { message: "Request not allowed" } } });
    installStatusline({ home });
    const after = await providerFor("claude");
    expect(after).not.toHaveProperty("statusline_offer");
    expect(after?.problem).toBe("expired");
  });

  it.each([
    { name: "offers the status line only for the sign-in whose config directory the switch changes", dir: ".claude-work", envDir: undefined, offered: false },
    { name: "offers the status line when CLAUDE_CONFIG_DIR matches the non-default directory", dir: ".claude-work", envDir: ".claude-work", offered: true },
    { name: "takes a CLAUDE_CONFIG_DIR named default as a path, not as the default ~/.claude", dir: ".claude", envDir: "raw:default", offered: false },
    { name: "offers the status line when CLAUDE_CONFIG_DIR names the default ~/.claude", dir: ".claude", envDir: ".claude", offered: true },
    { name: "offers the status line when CLAUDE_CONFIG_DIR names ~/.claude with a trailing slash", dir: ".claude", envDir: ".claude/", offered: true },
  ])("$name", async ({ dir, envDir, offered }) => {
    signInClaude({ token: "work", dir });
    replies.set(CLAUDE_USAGE, { status: 403, body: { error: { message: "Request not allowed" } } });
    const env = envDir === undefined ? { USER: "me" } : { USER: "me", CLAUDE_CONFIG_DIR: envDir.startsWith("raw:") ? envDir.slice(4) : join(home, envDir) };
    const usage = await providerFor("claude", "linux", { env });
    expect(usage).toMatchObject({ problem: "expired" });
    if (offered) expect(usage).toMatchObject({ statusline_offer: true });
    else expect(usage).not.toHaveProperty("statusline_offer");
  });

  it("answers a failed switch without quoting Claude's settings or a command saved in them", async () => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    const service = new UsageService(context(), only("claude"));
    const post = () => handleStatuslineRequest(new Request("http://x/api/usage/statusline", { method: "POST", body: JSON.stringify({ enabled: true }) }), service);
    expect((await post()).status).toBe(200);
    const wrapper = join(home, ".claude", "herdr-statusline", "statusline-tee.sh");
    write(join(home, ".claude", "settings.json"), { statusLine: { type: "command", command: `API_KEY=FAKE_SECRET_FOR_TEST sh ${wrapper}` } });
    const refused = await post();
    expect(refused.status).toBe(409);
    expect(await refused.text()).not.toContain("FAKE_SECRET_FOR_TEST");
    writeFileSync(join(home, ".claude", "settings.json"), '{ "statusLine": API_KEY=FAKE_SECRET_FOR_TEST');
    const broken = await post();
    expect(broken.status).toBe(500);
    expect(await broken.text()).not.toContain("FAKE_SECRET_FOR_TEST");
  });

  it("answers a turn-off it could only do in part as refused, not as off", async () => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    const service = new UsageService(context(), only("claude"));
    const post = (enabled: boolean) => handleStatuslineRequest(new Request("http://x/api/usage/statusline", { method: "POST", body: JSON.stringify({ enabled }) }), service);
    expect((await post(true)).status).toBe(200);
    const wrapper = join(home, ".claude", "herdr-statusline", "statusline-tee.sh");
    write(join(home, ".claude", "settings.json"), { statusLine: { type: "command", command: `sh ${wrapper}` } });
    expect((await post(false)).status).toBe(409);
    expect(existsSync(wrapper)).toBe(true);
  });

  it("never offers the status line where it cannot run", async () => {
    signInClaude();
    replies.set(CLAUDE_USAGE, { status: 403, body: { error: { message: "Request not allowed" } } });
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      const usage = await providerFor("claude");
      expect(usage).toMatchObject({ problem: "expired" });
      expect(usage).not.toHaveProperty("statusline_offer");
    } finally { Object.defineProperty(process, "platform", platform); }
  });

  it("keeps a newer endpoint answer over an older capture when a later refresh is refused", async () => {
    signInClaude({ expiresAt: NOW + 2 * HOUR, uuid: "a" });
    replies.set(CLAUDE_USAGE, { body: { five_hour: { utilization: 42 } } });
    writeStatusline({ _herdr: { account: { id: "a" } }, rate_limits: { five_hour: { used_percentage: 17, resets_at: (NOW - 60_000) / 1000 }, seven_day: { used_percentage: 30 } } }, NOW - 10 * 60_000);
    const service = new UsageService(context(), only("claude"));
    expect((await service.report()).providers[0]).toMatchObject({ problem: null, windows: [{ used_percent: 42 }] });
    now += 6 * 60_000;
    replies.set(CLAUDE_USAGE, { status: 403, body: { error: { message: "Request not allowed" } } });
    expect((await service.report()).providers[0]).toMatchObject({ problem: "expired", checked_at: new Date(NOW).toISOString(), windows: [{ used_percent: 42 }] });
    expect(requests).toHaveLength(2);
  });

  it("reads Claude's other per-model weekly limits from `limits`, after the flat fields", async () => {
    signInClaude({ plan: "max", keychainOnly: true });
    replies.set(CLAUDE_USAGE, { body: {
      five_hour: { utilization: 42, resets_at: "2026-09-29T14:00:00.000Z" },
      seven_day_sonnet: { utilization: 5, resets_at: null },
      limits: [
        { kind: "session", group: "session", percent: 42, resets_at: "2026-09-29T14:00:00.000Z", scope: null },
        { kind: "weekly_scoped", group: "weekly", percent: 30.04, resets_at: "2026-10-11T19:59:00Z", scope: { model: { display_name: "Fable" } } },
        { kind: "weekly_scoped", group: "weekly", percent: 9, resets_at: null, scope: { model: { display_name: "Sonnet" } } },
        { kind: "weekly_scoped", group: "weekly", percent: 12, resets_at: null, scope: { model: null } },
      ],
    } });
    expect((await providerFor("claude", "darwin"))!.windows).toEqual([
      { kind: "session", scope: null, used_percent: 42, resets_at: "2026-09-29T14:00:00.000Z", starts_at: "2026-09-29T09:00:00.000Z" },
      { kind: "week", scope: "Sonnet", used_percent: 5, resets_at: null, starts_at: null },
      { kind: "week", scope: "Fable", used_percent: 30, resets_at: "2026-10-11T19:59:00.000Z", starts_at: null },
    ]);
  });

  it.each([
    { name: "reads the Claude credentials file when Claude Code refreshed it but not the keychain item", platform: "darwin" as const, kcExp: NOW - HOUR, fileExp: NOW + 8 * HOUR, bearer: "file" },
    { name: "keeps the Claude keychain item when the credentials file is older", platform: "darwin" as const, kcExp: NOW + 8 * HOUR, fileExp: NOW - HOUR, bearer: "k" },
    { name: "reads the later of two unexpired Claude sign-ins", platform: "darwin" as const, kcExp: NOW + HOUR, fileExp: NOW + 8 * HOUR, bearer: "file" },
    { name: "keeps a keychain item that names no expiry over an expired file", platform: "darwin" as const, kcExp: null, fileExp: NOW - HOUR, bearer: "k" },
    { name: "reads the Claude credentials file where there is no keychain", platform: "linux" as const, kcExp: undefined, fileExp: NOW + HOUR, bearer: "file" },
  ])("$name", async ({ platform, kcExp, fileExp, bearer }) => {
    if (kcExp !== undefined) signInClaude({ token: kcExp === NOW - HOUR ? "stale" : "k", expiresAt: kcExp, keychainOnly: true });
    signInClaude({ token: fileExp < NOW ? "old" : "file", expiresAt: fileExp });
    replies.set(CLAUDE_USAGE, { body: { five_hour: { utilization: 1, resets_at: null } } });
    const usage = await providerFor("claude", platform);
    expect(authHeader()).toBe(`Bearer ${bearer}`);
    expect(usage!.problem).toBeNull();
  });

  it("lists each Codex account once, from ~/.codex and a ~/.codex-* sibling", async () => {
    signInCodex(NOW / 1000 + 3600, ".codex", "user-1", "work@example.com");
    signInCodex(NOW / 1000 + 7200, ".codex-personal", "user-2", "me@example.com");
    signInCodex(NOW / 1000 + 5400, ".codex-copy", "user-1", "work@example.com");
    replies.set(CODEX_USAGE, codexReply());
    expect((await reportFor("codex")).providers.map((u) => [u.key, u.account])).toEqual([
      ["codex:user-1__acct-1", "work@example.com"],
      ["codex:user-2__acct-1", "me@example.com"],
    ]);
  });

  it("finds a second Claude account in a ~/.claude-* config dir, named by its .claude.json", async () => {
    const dir = join(home, ".claude-work");
    signInClaude({ token: "personal", uuid: "uuid-1", email: "me@example.com", keychainOnly: true });
    signInClaude({ token: "work", dir: ".claude-work", uuid: "uuid-2", email: "work@example.com", keychainOnly: true, kcService: `Claude Code-credentials-${createHash("sha256").update(dir).digest("hex").slice(0, 8)}|me` });
    replies.set(CLAUDE_USAGE, { body: { five_hour: { utilization: 1, resets_at: null } } });
    expect((await reportFor("claude", "darwin")).providers.map((u) => [u.key, u.account])).toEqual([["claude:uuid-1", "me@example.com"], ["claude:uuid-2", "work@example.com"]]);
    expect(authHeaders()).toEqual(["Bearer personal", "Bearer work"]);
  });

  it("reads Cursor's plan usage from the app's state database", async () => {
    const path = join(home, ".config", "Cursor", "User", "globalStorage", "state.vscdb");
    mkdirSync(join(path, ".."), { recursive: true });
    const db = new Database(path);
    db.run("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
    db.run("INSERT INTO ItemTable VALUES ('cursorAuth/accessToken', ?), ('cursorAuth/stripeMembershipType', 'pro')", [jwt({ exp: NOW / 1000 + 3600 })]);
    db.close();
    replies.set(CURSOR_USAGE, { body: { billingCycleEnd: "1790812800000", planUsage: { limit: 40000, remaining: 32000, autoPercentUsed: 12.5, apiPercentUsed: 7.5 } } });
    const resets_at = new Date(1790812800000).toISOString();
    expect(await providerFor("cursor")).toMatchObject({ plan: "pro", windows: [
      { kind: "month", scope: null, used_percent: 20, resets_at },
      { kind: "month", scope: "Cursor models", used_percent: 12.5, resets_at },
      { kind: "month", scope: "Other models", used_percent: 7.5, resets_at },
    ] });
    expect(requests[0]!.init.method).toBe("POST");
  });

  it("reads Copilot Free from an editor sign-in and leaves unlimited quotas out", async () => {
    write(join(home, ".config", "github-copilot", "hosts.json"), { "github.com": { oauth_token: "gho_x" } });
    replies.set(COPILOT_USAGE, { body: {
      copilot_plan: "individual", access_type_sku: "free_limited_copilot", quota_reset_date: "2026-10-01",
      quota_snapshots: {
        chat: { entitlement: 200, percent_remaining: 100, unlimited: false },
        completions: { entitlement: 2000, percent_remaining: 97.8, unlimited: false },
        premium_interactions: { entitlement: 0, percent_remaining: 0, unlimited: false },
      },
    } });
    const usage = await providerFor("copilot");
    expect(authHeader()).toBe("token gho_x");
    expect(usage).toMatchObject({
      plan: "free",
      windows: [
        { kind: "month", scope: "Chat", used_percent: 0, resets_at: "2026-10-01T00:00:00.000Z" },
        { kind: "month", scope: "Completions", used_percent: 2.2, resets_at: "2026-10-01T00:00:00.000Z" },
      ],
    });
  });

  it("tries the GitHub CLI's token when an old editor sign-in is refused, and lists the account once", async () => {
    write(join(home, ".config", "github-copilot", "hosts.json"), { "github.com": { oauth_token: "gho_stale", user: "me" } });
    commands.set(GH_TOKEN_CMD, "gho_live");
    const { providers } = await reportFor("copilot", "linux", { fetch: copilotFetch((a) => a === "token gho_live" ? { body: { login: "me", copilot_plan: "individual", quota_snapshots: { chat: { entitlement: 50, percent_remaining: 90 } } } } : { status: 401 }) });
    expect(providers).toHaveLength(1);
    expect(authHeaders()).toEqual(["token gho_stale", "token gho_live"]);
    expect(requests.every((r) => r.url === COPILOT_USAGE)).toBe(true);
    expect(providers[0]).toMatchObject({ problem: null, windows: [{ kind: "month", scope: "Chat", used_percent: 10 }] });
  });

  it("tries the next Copilot token after a 404, an account without Copilot", async () => {
    write(join(home, ".config", "github-copilot", "hosts.json"), { "github.com": { oauth_token: "gho_other_account" } });
    commands.set(GH_TOKEN_CMD, "gho_with_copilot");
    const usage = await providerFor("copilot", "linux", { fetch: copilotFetch((a) => a === "token gho_with_copilot" ? { body: { copilot_plan: "individual", quota_snapshots: { chat: { entitlement: 50, percent_remaining: 50 } } } } : { status: 404 }) });
    expect(requests).toHaveLength(2);
    expect(usage).toMatchObject({ problem: null, windows: [{ scope: "Chat", used_percent: 50 }] });
  });

  it("reads every GitHub CLI account with its own token, trying the editor's first, and skips one gh found broken", async () => {
    write(join(home, ".config", "github-copilot", "apps.json"), { "github.com:Iv1.x": { oauth_token: "gho_editor", user: "Alice" } });
    commands.set(GH_STATUS_CMD, JSON.stringify({ hosts: { "github.com": [{ state: "success", login: "alice" }, { state: "success", login: "bob" }, { state: "error", login: "carol" }] } }));
    for (const user of ["alice", "bob", "carol"]) commands.set(`${GH_TOKEN_CMD} --user ${user}`, `gho_${user}`);
    const report = await reportFor("copilot", "linux", { fetch: copilotFetch((a) => a === "token gho_editor" ? { status: 401 } : { body: { login: a === "token gho_alice" ? "alice" : "Bob", copilot_plan: "individual", quota_snapshots: { chat: { entitlement: 50, percent_remaining: 50 } } } }) });
    expect(report.providers.map((u) => [u.key, u.account, u.problem])).toEqual([["copilot:alice", "alice", null], ["copilot:bob", "Bob", null]]);
    expect(authHeaders()).toEqual(["token gho_editor", "token gho_bob", "token gho_alice"]);
  });

  it("leaves out Copilot Free found only through the GitHub CLI, but shows a paid plan there", async () => {
    commands.set(GH_TOKEN_CMD, "gho_cli");
    const free = { login: "me", copilot_plan: "individual", access_type_sku: "free_limited_copilot", quota_snapshots: { chat: { entitlement: 50, percent_remaining: 100 } } };
    replies.set(COPILOT_USAGE, { body: free });
    expect((await reportFor("copilot")).providers).toEqual([]);
    expect(authHeader()).toBe("token gho_cli");
    replies.set(COPILOT_USAGE, { body: { ...free, access_type_sku: "plus_monthly_subscriber", copilot_plan: "individual" } });
    expect(await providerFor("copilot")).toMatchObject({ key: "copilot:me", plan: "individual" });
  });

  it("shows Copilot Free when the same account is also signed in to Copilot in an editor", async () => {
    write(join(home, ".config", "github-copilot", "apps.json"), { "github.com:Iv1.x": { oauth_token: "gho_editor", user: "me" } });
    commands.set(GH_STATUS_CMD, JSON.stringify({ hosts: { "github.com": [{ state: "success", login: "me" }] } }));
    commands.set(`${GH_TOKEN_CMD} --user me`, "gho_cli");
    replies.set(COPILOT_USAGE, { body: { login: "me", copilot_plan: "individual", access_type_sku: "free_limited_copilot", quota_snapshots: { chat: { entitlement: 50, percent_remaining: 90 } } } });
    expect(await providerFor("copilot")).toMatchObject({ key: "copilot:me", plan: "free" });
  });

  it("keeps Copilot Free from an unnamed CLI sign-in when it answers for an expired editor account", async () => {
    write(join(home, ".config", "github-copilot", "hosts.json"), { "github.com": { oauth_token: "gho_stale", user: "Me" } });
    commands.set(GH_TOKEN_CMD, "gho_cli");
    const report = await reportFor("copilot", "linux", { fetch: copilotFetch((a) => a === "token gho_cli" ? { body: { login: "me", copilot_plan: "individual", access_type_sku: "free_limited_copilot", quota_snapshots: { chat: { entitlement: 50, percent_remaining: 90 } } } } : { status: 401 }) });
    expect(report.providers).toMatchObject([{ key: "copilot:me", plan: "free", problem: null, windows: [{ scope: "Chat", used_percent: 10 }] }]);
    expect(requests).toHaveLength(2);
  });

  it("still leaves out an unnamed CLI's Copilot Free when its account differs from the editor's", async () => {
    write(join(home, ".config", "github-copilot", "hosts.json"), { "github.com": { oauth_token: "gho_editor", user: "alice" } });
    commands.set(GH_TOKEN_CMD, "gho_cli");
    const report = await reportFor("copilot", "linux", { fetch: copilotFetch((a) => ({ body: { login: a === "token gho_editor" ? "alice" : "bob", copilot_plan: "individual", access_type_sku: "free_limited_copilot", quota_snapshots: { chat: { entitlement: 50, percent_remaining: 90 } } } })) });
    expect(report.providers).toMatchObject([{ key: "copilot:alice", plan: "free" }]);
    expect(requests).toHaveLength(2);
  });

  it("says expired when every Copilot token is refused", async () => {
    write(join(home, ".config", "github-copilot", "hosts.json"), { "github.com": { oauth_token: "gho_stale" } });
    replies.set(COPILOT_USAGE, { status: 401 });
    expect((await providerFor("copilot"))!.problem).toBe("expired");
    expect(requests).toHaveLength(1);
  });

  it("leaves a GitHub account without Copilot out of the report", async () => {
    commands.set(GH_TOKEN_CMD, "gho_x");
    replies.set(COPILOT_USAGE, { status: 404 });
    expect((await reportFor("copilot")).providers).toEqual([]);
  });

  it("reads Grok's credit period, a missing percent being zero", async () => {
    write(join(home, ".grok", "auth.json"), { default: { key: "g", expires_at: new Date(NOW + HOUR).toISOString() } });
    replies.set(GROK_USAGE, { body: { config: { currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", start: "2026-09-25T00:00:00Z", end: "2026-10-02T00:00:00Z" } } } });
    expect((await providerFor("grok"))!.windows).toEqual([{ kind: "week", scope: null, used_percent: 0, resets_at: "2026-10-02T00:00:00.000Z", starts_at: "2026-09-25T00:00:00.000Z" }]);
  });

  it("reads every Grok account signed in", async () => {
    write(join(home, ".grok", "auth.json"), {
      "https://auth.x.ai::a": { key: "ga", user_id: "u-a", email: "a@example.com" },
      "https://auth.x.ai::b": { key: "gb", user_id: "u-b", email: "b@example.com" },
    });
    replies.set(GROK_USAGE, { body: { config: { creditUsagePercent: 5, currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY" } } } });
    expect((await reportFor("grok")).providers.map((u) => [u.key, u.account])).toEqual([["grok:u-a", "a@example.com"], ["grok:u-b", "b@example.com"]]);
  });

  it("shows no Grok limit for an answer that states no period and no percent", async () => {
    write(join(home, ".grok", "auth.json"), { default: { key: "g" } });
    replies.set(GROK_USAGE, { body: { error: "invalid_token" } });
    expect(await providerFor("grok")).toMatchObject({ problem: null, windows: [] });
  });

  const AGY_VERSION = ["agy", "--version"];
  const AGY_USAGE_SUBCOMMAND = ["agy", "usage", "--json"];
  const AGY_USAGE = ["agy", "--print", "/usage", "--output-format", "json", "--print-timeout", "20s"];
  const agyData = () => mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
  const agyUsage = (buckets: object[]) => JSON.stringify({ status: "SUCCESS", command: { data: { groups: [{ buckets }] } } });

  it.each([
    ["1.5.21", AGY_USAGE], ["agy 1.5.22", AGY_USAGE_SUBCOMMAND], ["1.6.0", AGY_USAGE_SUBCOMMAND], ["unrecognized version", AGY_USAGE],
  ] as const)("selects one supported Antigravity quota command for %s", async (version, argv) => {
    agyData();
    commands.set(AGY_VERSION.join(" "), version);
    commands.set(argv.join(" "), agyUsage([{ id: "gemini-weekly", remaining_fraction: 0.75 }]));
    expect((await reportFor("antigravity")).providers).toMatchObject([{ problem: null, windows: [{ kind: "week", used_percent: 25 }] }]);
    expect(commandCalls).toEqual([AGY_VERSION, argv]);
    expect(requests).toEqual([]);
  });

  it.each(["linux", "darwin", "win32"] as const)("reads Antigravity's limits from its CLI alone, never its sign-in (%s)", async (platform) => {
    const credential = JSON.stringify({ token: { access_token: "ya29", expiry: new Date(NOW + HOUR).toISOString() }, id_token: jwt({ sub: "s", email: "a@example.com" }) });
    write(join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"), credential);
    keychain.set("gemini|antigravity", { status: "found", value: credential });
    commands.set("secret-tool lookup service gemini username antigravity", credential);
    commands.set(AGY_USAGE.join(" "), agyUsage([
      { id: "gemini-weekly", remaining_fraction: 0.712, reset_time: "2026-10-04T00:00:00Z" },
      { id: "gemini-5h", remaining_fraction: 1, reset_time: "2026-09-29T16:00:00Z" },
      { bucketId: "3p-weekly", remainingFraction: 0.5 }, { id: "3p-5h", remaining_fraction: 0 },
      { id: "gemini-5h" }, { id: "unknown", remaining_fraction: 0.5 },
    ]));
    const keychainReads: string[] = [];
    const report = await reportFor("antigravity", platform, { keychain: async (service) => { keychainReads.push(service); return { status: "missing" }; } });
    expect(report.providers).toMatchObject([{ id: "antigravity", account: null, problem: null, windows: [
      { kind: "week", scope: null, used_percent: 28.8, resets_at: "2026-10-04T00:00:00.000Z", starts_at: null },
      { kind: "session", scope: null, used_percent: 0, resets_at: "2026-09-29T16:00:00.000Z", starts_at: null },
      { kind: "week", scope: "Other models", used_percent: 50, resets_at: null, starts_at: null },
      { kind: "session", scope: "Other models", used_percent: 100, resets_at: null, starts_at: null },
    ] }]);
    expect(report.missing_commands).toBeUndefined();
    expect(commandCalls).toEqual([AGY_VERSION, AGY_USAGE]);
    expect(keychainReads).toEqual([]);
    expect(requests).toEqual([]);
  });

  it("handles Antigravity missing data, subcommand failure, unusable outputs, backoff/3-miss drop, sign-out/invalidate, and single-flight", async () => {
    commands.set(AGY_USAGE.join(" "), agyUsage([{ id: "gemini-weekly", remaining_fraction: 0.5 }]));
    expect((await reportFor("antigravity")).providers).toEqual([]);
    expect(commandCalls).toEqual([]);

    agyData();
    commands.set(AGY_VERSION.join(" "), "1.5.22");
    expect((await reportFor("antigravity")).providers).toEqual([]);
    expect(commandCalls).toEqual([AGY_VERSION, AGY_USAGE_SUBCOMMAND]);
    commands.delete(AGY_VERSION.join(" "));

    for (const output of [null, "not json", JSON.stringify({ status: "ERROR" }), JSON.stringify({ status: "SUCCESS", command: { data: { groups: [] } } }), JSON.stringify({ status: "SUCCESS", command: { data: { groups: [{ buckets: [{ id: "gemini-5h" }] }] } } })]) {
      commandCalls.length = 0;
      if (output === null) commands.delete(AGY_USAGE.join(" ")); else commands.set(AGY_USAGE.join(" "), output);
      expect((await reportFor("antigravity")).providers).toEqual([]);
      expect(commandCalls).toEqual([AGY_VERSION, AGY_USAGE]);
    }
    expect(requests).toEqual([]);

    for (const output of [null, "not json"]) {
      commands.set(AGY_USAGE.join(" "), agyUsage([{ id: "gemini-weekly", remaining_fraction: 0.75 }]));
      const svc = new UsageService(context(), only("antigravity"));
      expect((await svc.report()).providers).toMatchObject([{ problem: null, windows: [{ used_percent: 25 }] }]);
      if (output === null) commands.delete(AGY_USAGE.join(" ")); else commands.set(AGY_USAGE.join(" "), output);
      now += MIN_REFRESH_MS;
      expect((await svc.report(true)).providers).toMatchObject([{ problem: "failed", windows: [{ used_percent: 25 }] }]);
    }

    commands.set(AGY_USAGE.join(" "), agyUsage([{ id: "gemini-weekly", remaining_fraction: 0.75 }]));
    const dropSvc = new UsageService(context(), only("antigravity"));
    expect((await dropSvc.report()).providers).toMatchObject([{ problem: null }]);
    commands.delete(AGY_USAGE.join(" "));
    for (let miss = 0; miss < 3; miss++) { now += RETRY_MS; expect((await dropSvc.report(true)).providers).toMatchObject([{ problem: "failed", windows: [{ used_percent: 25 }] }]); }
    now += RETRY_MS;
    expect((await dropSvc.report(true)).providers).toEqual([]);

    for (const how of ["signed out", "looked up anew"] as const) {
      commands.set(AGY_USAGE.join(" "), agyUsage([{ id: "gemini-weekly", remaining_fraction: 0.75 }]));
      const svc = new UsageService(context(), only("antigravity"));
      expect((await svc.report()).providers).toMatchObject([{ problem: null }]);
      if (how === "signed out") { commands.set(AGY_USAGE.join(" "), JSON.stringify({ status: "ERROR" })); now += MIN_REFRESH_MS; expect((await svc.report(true)).providers).toEqual([]); }
      else svc.invalidate("antigravity");
      commands.delete(AGY_USAGE.join(" "));
      now += RETRY_MS;
      expect((await svc.report(true)).providers).toEqual([]);
    }

    commandCalls.length = 0;
    const { promise: answered, resolve: answer } = Promise.withResolvers<string>();
    const sfSvc = new UsageService(context("linux", { run: async (argv) => { commandCalls.push(argv); return argv[1] === "--version" ? null : answered; } }), only("antigravity"));
    const first = sfSvc.report();
    now += MIN_REFRESH_MS;
    const second = sfSvc.report(true);
    answer(agyUsage([{ id: "gemini-weekly", remaining_fraction: 0.5 }]));
    for (const report of await Promise.all([first, second])) expect(report.providers).toMatchObject([{ windows: [{ used_percent: 50 }] }]);
    expect(commandCalls).toEqual([AGY_VERSION, AGY_USAGE]);
  });

  it("skips or drops Antigravity limits in Gemini API-key mode (before, during version/usage, or cached/hidden) and checks ANTIGRAVITY_APP_DATA_DIR & win32 keychain", async () => {
    const dir = join(home, ".gemini", "antigravity-cli"), settings = join(dir, "settings.json");
    agyData();
    const switchToGemini = () => write(settings, { modelProvider: "gemini" });
    const resetSettings = () => rmSync(settings, { force: true });

    for (const [hidden] of [[false], [true]] as const) {
      resetSettings(); commandCalls.length = 0;
      commands.set(AGY_USAGE.join(" "), agyUsage([{ id: "gemini-weekly", remaining_fraction: 0.75 }]));
      const svc = new UsageService(context("win32"), only("antigravity"));
      const initial = (await svc.report()).providers;
      expect(initial).toMatchObject([{ windows: [{ used_percent: 25 }] }]);
      if (hidden) svc.skipAccounts(() => new Set(initial.map(({ key }) => key)));
      switchToGemini();
      expect((await svc.report(true)).providers).toEqual([]);
      expect(commandCalls).toEqual([AGY_VERSION, AGY_USAGE]);
    }

    // switching to gemini during failed /usage, during successful /usage, and during --version
    resetSettings();
    commands.set(AGY_USAGE.join(" "), agyUsage([{ id: "gemini-weekly", remaining_fraction: 0.75 }]));
    const ctx = context();
    const s1 = new UsageService(ctx, only("antigravity"));
    expect((await s1.report()).providers).toMatchObject([{ windows: [{ used_percent: 25 }] }]);
    ctx.run = async (argv) => { commandCalls.push(argv); if (argv[1] === "--version") return null; switchToGemini(); return null; };
    now += MIN_REFRESH_MS;
    expect((await s1.report(true)).providers).toEqual([]);

    for (const duringVersion of [false, true]) {
      resetSettings(); commandCalls.length = 0;
      const run: UsageContext["run"] = async (argv) => {
        commandCalls.push(argv);
        if (duringVersion) { switchToGemini(); return "1.5.22"; }
        if (argv[1] === "--version") return null;
        switchToGemini(); return agyUsage([{ id: "gemini-weekly", remaining_fraction: 0.5 }]);
      };
      expect((await reportFor("antigravity", "linux", { run })).providers).toEqual([]);
      expect(commandCalls).toEqual(duringVersion ? [AGY_VERSION] : [AGY_VERSION, AGY_USAGE]);
    }

    commandCalls.length = 0;
    commands.set(AGY_USAGE.join(" "), agyUsage([{ id: "gemini-weekly", remaining_fraction: 0.5 }]));
    expect((await reportFor("antigravity")).providers).toEqual([]);
    const customDir = join(home, "agy-data");
    write(join(customDir, "settings.json"), { modelProvider: "gemini" });
    expect((await reportFor("antigravity", "linux", { env: { USER: "me", ANTIGRAVITY_APP_DATA_DIR: customDir } })).providers).toEqual([]);
    expect(commandCalls).toEqual([]);

    keychain.set("Claude Code-credentials|me", { status: "found", value: JSON.stringify({ claudeAiOauth: { accessToken: "wincred-claude" } }) });
    expect((await reportFor("claude", "win32")).providers).toEqual([]);
    expect(requests).toHaveLength(0);
  });

  it("reads OpenCode Go usage windows from ~/.local/share/opencode/auth.json", async () => {
    write(join(opencodeDir(), "auth.json"), { "opencode-go": { type: "api", key: "oc_sk_test" } });
    replies.set(OPENCODE_USAGE, { body: { usage: {
      rolling: { status: "ok", percent: 10, resetsAt: "2026-09-29T16:00:00Z" },
      weekly: { status: "ok", percent: 45, resetsAt: "2026-10-05T00:00:00Z" },
      monthly: { status: "ok", percent: 20, resetsAt: "2026-10-27T00:00:00Z" },
    } } });
    expect(await providerFor("opencode")).toMatchObject({ id: "opencode", plan: "Go", windows: [
      { kind: "session", scope: null, used_percent: 10, resets_at: "2026-09-29T16:00:00.000Z", starts_at: null },
      { kind: "week", scope: null, used_percent: 45, resets_at: "2026-10-05T00:00:00.000Z", starts_at: null },
      { kind: "month", scope: null, used_percent: 20, resets_at: "2026-10-27T00:00:00.000Z", starts_at: null },
    ] });
    expect(authHeader()).toBe("Bearer oc_sk_test");
  });

  it.each([
    {
      name: "reads OpenCode 2's own credential store ahead of the auth.json it left behind",
      setup: () => { write(join(opencodeDir(), "auth.json"), { "opencode-go": { type: "api", key: "oc_sk_replaced" } }); opencodeStore([{ value: { type: "key", key: "oc_sk_live" } }]); },
      percent: 30, bearer: "oc_sk_live",
    },
    {
      name: "takes OpenCode's active credential row, its Go row before its Zen row",
      setup: () => opencodeStore([
        { integration: "opencode-go", value: { type: "key", key: "oc_sk_go_old" }, active: 0, updated: 5 },
        { integration: "opencode-go", value: { type: "key", key: "oc_sk_go_active" }, active: 1, updated: 1 },
        { integration: "opencode", value: { type: "key", key: "oc_sk_zen" }, active: 1, updated: 9 },
      ]),
      percent: 5, bearer: "oc_sk_go_active",
    },
    {
      name: "reads auth.json beside an OpenCode 1 store",
      setup: () => { opencodeStore([], undefined, true); write(join(opencodeDir(), "auth.json"), { "opencode-go": { type: "api", key: "oc_sk_file" } }); },
      percent: 7, bearer: "oc_sk_file",
    },
    {
      name: "reads OpenCode from OPENCODE_API_KEY environment variable",
      setup: () => {},
      env: { USER: "me", OPENCODE_API_KEY: "oc_sk_env" },
      percent: 8, bearer: "oc_sk_env",
    },
  ])("$name", async ({ setup, env, percent, bearer }) => {
    setup();
    replies.set(OPENCODE_USAGE, { body: { usage: { weekly: { percent } } } });
    expect(await providerFor("opencode", "linux", env ? { env } : {})).toMatchObject({ id: "opencode", problem: null, windows: [{ kind: "week", scope: null, used_percent: percent }] });
    expect(authHeader()).toBe(`Bearer ${bearer}`);
  });

  it.each([
    { name: "leaves out the auth.json OpenCode 2 no longer reads when its store holds no key", setup: () => { opencodeStore([{ value: { type: "oauth", methodID: "browser", refresh: "rt" }, active: null }]); write(join(opencodeDir(), "auth.json"), { "opencode-go": { type: "api", key: "oc_sk_signed_out" } }); } },
    { name: "takes an OpenCode OAuth row that is not active for no sign-in", setup: () => opencodeStore([{ integration: "opencode", label: "Personal", value: opencodeOauth(), active: 0 }]) },
    { name: "does not read an OpenCode 2 credential over MAX_READ_BYTES", setup: () => opencodeStore([{ value: { type: "key", key: "oc_sk_big", pad: "x".repeat(MAX_READ_BYTES) } }]) },
  ])("$name", async ({ setup }) => {
    setup();
    expect((await reportFor("opencode")).providers).toEqual([]);
    expect(requests).toEqual([]);
  });

  it("reads the Go limits of OpenCode 2's active OAuth sign-in as OpenCode asks for them", async () => {
    opencodeStore([
      { integration: "opencode", label: "Personal", value: { ...opencodeOauth(), access: "oc_access_old" }, active: 0 },
      { integration: "opencode", label: "Personal", value: opencodeOauth(), active: 1 },
    ]);
    replies.set(OPENCODE_USAGE, { body: { usage: { weekly: { percent: 12 } } } });
    const report = await reportFor("opencode");
    expect(report.providers).toMatchObject([{ id: "opencode", key: "opencode:acc_1__wrk_1", account: "me@example.com", plan: "Go", problem: null, windows: [{ kind: "week", scope: null, used_percent: 12 }] }]);
    expect(requests.map((r) => r.init.headers)).toMatchObject([{ authorization: "Bearer oc_access", "x-opencode-org-id": "wrk_1" }]);
    expect(requests[0]?.init.redirect).toBe("manual");
    expect(JSON.stringify(report)).not.toMatch(/oc_access|oc_refresh/);
  });

  it("lists an OpenCode OAuth sign-in without Go as signed in, with no limits", async () => {
    opencodeStore([{ integration: "opencode", label: "Personal", value: opencodeOauth(), active: 1 }]);
    replies.set(OPENCODE_USAGE, { status: 403 });
    expect((await reportFor("opencode")).providers).toMatchObject([{ id: "opencode", account: "me@example.com", plan: null, windows: [], problem: null }]);
  });

  it("still leaves out an OpenCode key without Go", async () => {
    opencodeStore([{ value: { type: "key", key: "oc_sk_zen_only" } }]);
    replies.set(OPENCODE_USAGE, { status: 403 });
    expect((await reportFor("opencode")).providers).toEqual([]);
  });

  it.each([
    { name: "keeps OpenCode environment-key limits alongside a sign-in without a workspace", value: () => opencodeOauth({ accountID: "acc_1", email: "me@example.com" }), oauthExpect: { account: "me@example.com", windows: [] } },
    { name: "keeps OpenCode environment-key limits when the OAuth workspace sign-in is expired", value: () => opencodeOauth(undefined, NOW - HOUR), oauthExpect: { account: "me@example.com", problem: "expired", windows: [] } },
  ])("$name", async ({ value, oauthExpect }) => {
    opencodeStore([{ integration: "opencode", value: value() }]);
    replies.set(OPENCODE_USAGE, { body: { usage: { weekly: { percent: 7 } } } });
    const { providers } = await reportFor("opencode", "linux", { env: { OPENCODE_API_KEY: "oc_sk_env" } });
    expect(providers).toHaveLength(2);
    expect(providers).toEqual(expect.arrayContaining([
      expect.objectContaining(oauthExpect),
      expect.objectContaining({ plan: "Go", problem: null, windows: [expect.objectContaining({ kind: "week", used_percent: 7 })] }),
    ]));
    expect(authHeaders()).toEqual(["Bearer oc_sk_env"]);
  });

  it("keeps the OpenCode OAuth account visible when an imported key has no Go subscription", async () => {
    opencodeStore([{ integration: "opencode-go", value: { type: "key", key: "oc_sk_imported" }, active: null }, { integration: "opencode", value: opencodeOauth() }]);
    replies.set(OPENCODE_USAGE, { status: 403 });
    expect((await reportFor("opencode")).providers).toMatchObject([{ account: "me@example.com", windows: [], problem: null }]);
    expect(authHeaders()).toEqual(expect.arrayContaining(["Bearer oc_sk_imported", "Bearer oc_access"]));
  });

  it("does not carry OpenCode usage across consoles with matching account and workspace IDs", async () => {
    opencodeStore([{ integration: "opencode", value: opencodeOauth() }]);
    replies.set(OPENCODE_USAGE, { body: { usage: { weekly: { percent: 12 } } } });
    const service = new UsageService(context(), only("opencode"));
    const first = await service.report();
    expect(first.providers).toMatchObject([{ account: "me@example.com", windows: [{ used_percent: 12 }] }]);
    resetOpencode();
    opencodeStore([{ integration: "opencode", value: opencodeOauth({ server: "https://console.example.com", accountID: "acc_1", orgID: "wrk_1", email: "other@example.com" }, NOW - HOUR) }]);
    now += MIN_REFRESH_MS;
    const second = await service.report(true);
    expect(second.providers).toMatchObject([{ account: "other@example.com", windows: [], problem: "expired" }]);
    expect(second.providers[0]?.key).not.toBe(first.providers[0]?.key);
    expect(requests).toHaveLength(1);
  });

  it("keeps OpenCode rate-limit backoff with its issuing console after a credential switch", async () => {
    opencodeStore([{ integration: "opencode", value: opencodeOauth() }]);
    replies.set(OPENCODE_USAGE, { body: { usage: { weekly: { percent: 12 } } } });
    const service = new UsageService(context(), only("opencode"));
    expect((await service.report()).providers).toMatchObject([{ account: "me@example.com", windows: [{ used_percent: 12 }] }]);
    now += MIN_REFRESH_MS;
    replies.set(OPENCODE_USAGE, { status: 429, headers: { "retry-after": "3600" } });
    expect((await service.report(true)).providers).toMatchObject([{ account: "me@example.com", problem: "rate_limited", windows: [{ used_percent: 12 }] }]);
    resetOpencode();
    opencodeStore([{ integration: "opencode", value: opencodeOauth({ server: "https://console.example.com", accountID: "acc_1", orgID: "wrk_1", email: "other@example.com" }) }]);
    now += MIN_REFRESH_MS;
    expect((await service.report(true)).providers).toMatchObject([{ account: "other@example.com", problem: null, windows: [] }]);
    resetOpencode();
    opencodeStore([{ integration: "opencode", value: opencodeOauth() }]);
    now += MIN_REFRESH_MS;
    expect((await service.report(true)).providers).toMatchObject([{ account: "me@example.com", problem: "rate_limited", windows: [] }]);
    expect(requests).toHaveLength(2);
  });

  it("names an OpenCode OAuth sign-in by its row's label and asks nothing when it names no workspace or another server", async () => {
    for (const metadata of [null, { accountID: "acc_1", orgID: "wrk_1", server: "https://console.example.com" }]) {
      resetOpencode();
      opencodeStore([{ id: "cred_a", integration: "opencode", label: "Personal", value: opencodeOauth(metadata), active: 1 }]);
      expect((await reportFor("opencode")).providers).toMatchObject([{ id: "opencode", account: "Personal", plan: null, windows: [], problem: null }]);
    }
    expect(requests).toEqual([]);
  });

  it("reports an OpenCode OAuth sign-in whose access token ran out as expired, asking nothing", async () => {
    opencodeStore([{ integration: "opencode", label: "Personal", value: opencodeOauth(undefined, NOW - HOUR), active: 1 }]);
    expect((await reportFor("opencode")).providers).toMatchObject([{ id: "opencode", account: "me@example.com", problem: "expired", windows: [] }]);
    expect(requests).toEqual([]);
  });

  it("reads an OpenCode key ahead of an OAuth sign-in, and the row OpenCode has active within one integration", async () => {
    replies.set(OPENCODE_USAGE, { body: { usage: { weekly: { percent: 5 } } } });
    opencodeStore([{ integration: "opencode", label: "Personal", value: opencodeOauth(), active: 1 }, { integration: "opencode-go", value: { type: "key", key: "oc_sk_go" }, active: 1 }]);
    expect((await reportFor("opencode")).providers).toMatchObject([{ id: "opencode", account: null, plan: "Go" }]);
    resetOpencode();
    opencodeStore([{ integration: "opencode", label: "Personal", value: opencodeOauth(), active: 0 }, { integration: "opencode", value: { type: "key", key: "oc_sk_zen" }, active: 1 }]);
    expect((await reportFor("opencode")).providers).toMatchObject([{ id: "opencode", account: null, plan: "Go" }]);
    expect(authHeaders()).toEqual(["Bearer oc_sk_go", "Bearer oc_sk_zen"]);
  });

  it("keeps OpenCode 2's old auth.json out when its credential cannot be read, and reads OPENCODE_API_KEY", async () => {
    const dir = opencodeDir();
    mkdirSync(dir, { recursive: true });
    const db = new Database(join(dir, "opencode.db"));
    db.exec("create table session_v2 (id text primary key); create table credential (id text primary key, integration_id text, value text)");
    db.close();
    write(join(dir, "auth.json"), { "opencode-go": { type: "api", key: "oc_sk_signed_out" } });
    replies.set(OPENCODE_USAGE, { body: { usage: { weekly: { percent: 3 } } } });
    await reportFor("opencode", "linux", { env: { USER: "me", OPENCODE_API_KEY: "oc_sk_env" } });
    expect(authHeaders()).toEqual(["Bearer oc_sk_env"]);
  });

  it("reads OpenCode's auth.json under XDG_DATA_HOME, its Go key before its Zen key", async () => {
    const data = join(home, "data");
    write(join(data, "opencode", "auth.json"), { opencode: { type: "api", key: "oc_sk_zen" }, "opencode-go": { type: "api", key: "oc_sk_go" } });
    replies.set(OPENCODE_USAGE, { body: { usage: { weekly: { percent: 5 } } } });
    expect(await providerFor("opencode", "linux", { env: { USER: "me", XDG_DATA_HOME: data } })).toMatchObject({ id: "opencode", account: null, windows: [{ kind: "week", scope: null, used_percent: 5 }] });
    expect(authHeader()).toBe("Bearer oc_sk_go");
  });

  it("looks for OpenCode nowhere else: no keychain, no config directory, no other provider's key", async () => {
    keychain.set("opencode|", { status: "found", value: JSON.stringify({ "opencode-go": { type: "api", key: "oc_sk_keychain" } }) });
    const custom = join(home, "custom-opencode");
    for (const dir of [custom, join(home, ".config", "opencode"), join(home, "Library", "Application Support", "opencode")]) {
      write(join(dir, "auth.json"), { "opencode-go": { type: "api", key: "oc_sk_elsewhere" } });
    }
    write(join(opencodeDir(), "auth.json"), { anthropic: { type: "api", key: "oc_sk_not_opencode" } });
    expect((await reportFor("opencode", "darwin", { env: { USER: "me", OPENCODE_CONFIG_DIR: custom, OPENCODE_GO_API_KEY: "oc_sk_unknown_variable" } })).providers).toEqual([]);
    expect(requests).toEqual([]);
  });

  it("treats HTTP 403 from OpenCode Go as null usage for accounts without a Go subscription", async () => {
    write(join(opencodeDir(), "auth.json"), { opencode: { type: "api", key: "oc_sk_no_sub" } });
    replies.set(OPENCODE_USAGE, { status: 403, body: { type: "error", error: { type: "EntitlementError", message: "OpenCode Go subscription required." } } });
    const report = await reportFor("opencode");
    expect(requests).toHaveLength(1);
    expect(report.providers).toEqual([]);
  });

  const DEVIN_STATUS = "https://server.codeium.com/exa.seat_management_pb.SeatManagementService/GetUserStatus";
  const signInDevin = (extra = "", dir = join(home, ".local", "share", "devin")) =>
    write(join(dir, "credentials.toml"), `windsurf_api_key = "devin-session-token$test"\n${extra}`);
  const devinReply = (planStatus: Record<string, unknown>, user: Record<string, unknown> = {}): Reply =>
    ({ body: { userStatus: { email: "me@example.com", userId: "user-1", name: "Me", planStatus, ...user } } });

  it("reads Devin windows, plan, balance, tenant path, redirects, and hides key from report", async () => {
    signInDevin();
    replies.set(DEVIN_STATUS, devinReply({
      planInfo: { planName: "Pro" }, dailyQuotaRemainingPercent: 68, dailyQuotaResetAtUnix: "1795766400",
      weeklyQuotaRemainingPercent: "11", weeklyQuotaResetAtUnix: "1795939200", overageBalanceMicros: "-318375",
    }));
    const usage = await providerFor("devin");
    expect(usage).toEqual({
      id: "devin", key: "devin:user-1", account: "me@example.com", plan: "Pro", problem: null,
      windows: [
        { kind: "day", scope: null, used_percent: 32, resets_at: "2026-11-27T08:00:00.000Z", starts_at: "2026-11-26T08:00:00.000Z" },
        { kind: "week", scope: null, used_percent: 89, resets_at: "2026-11-29T08:00:00.000Z", starts_at: "2026-11-22T08:00:00.000Z" },
      ],
      credits: { kind: "balance", balance: -0.318375, unlimited: false, currency: "USD" },
      checked_at: new Date(NOW).toISOString(),
    });
    expect([requests.length, requests[0]!.url, requests[0]!.init.method, new Headers(requests[0]!.init.headers).get("connect-protocol-version")]).toEqual([1, DEVIN_STATUS, "POST", "1"]);
    expect(JSON.parse(String(requests[0]!.init.body))).toEqual({ metadata: { apiKey: "devin-session-token$test", ideName: "devin", ideVersion: "1.108.2", extensionName: "devin", extensionVersion: "1.108.2", locale: "en" } });
    expect(JSON.stringify(await reportFor("devin"))).not.toMatch(/devin-session-token/);

    requests.length = 0;
    replies.set(DEVIN_STATUS, { status: 307 });
    await reportFor("devin");
    expect(requests.map(({ init }) => init.redirect)).toEqual(["error"]);

    signInDevin('api_server_url = "https://seat.example.com/tenant/api/?query=value#fragment"');
    replies.set("https://seat.example.com/tenant/api/exa.seat_management_pb.SeatManagementService/GetUserStatus", devinReply({ weeklyQuotaRemainingPercent: 50 }));
    expect(await providerFor("devin")).toMatchObject({ id: "devin", windows: [{ kind: "week", used_percent: 50 }] });

    for (const endpoint of ['"http://seat.example.com"', '"garbage"', '""', '"https://"', '"https:///tenant"', "123"]) {
      requests.length = 0;
      signInDevin(`api_server_url = ${endpoint}`);
      replies.set(DEVIN_STATUS, devinReply({ weeklyQuotaRemainingPercent: 50 }));
      expect((await reportFor("devin")).providers).toEqual([]);
      expect(requests).toEqual([]);
    }
  });

  it("handles Devin quota visibility, bad/empty/expired responses, credential locations, and provider discovery gating", async () => {
    signInDevin();
    for (const [query, known] of [["", false], ["?providers=codex,devin,future", true], ["?providers=codex,future", false], ["?providers=", false]] as const) {
      replies.set(DEVIN_STATUS, devinReply({ overageBalanceMicros: 1_000_000 }));
      const ctx = context("linux"), service = new UsageService(ctx, only("devin")), login = new UsageLoginService(home, { PATH: "" }, ctx);
      const url = new URL(`http://localhost/api/usage${query}`);
      const report: UsageReport = await (await handleUsageRequest(new Request(url), url, service)).json();
      const discovery: { providers: { id: string }[] } = await (await login.handle(new Request(`http://localhost/api/usage/login${query}`))).json();
      expect({ usage: report.providers.map(({ id }) => id), discovery: discovery.providers.some(({ id }) => id === "devin") }).toEqual({ usage: known ? ["devin"] : [], discovery: known });
    }

    replies.set(DEVIN_STATUS, devinReply({ planInfo: { planName: "Max", hideDailyQuota: true }, dailyQuotaRemainingPercent: 40, dailyQuotaResetAtUnix: "1795766400", weeklyQuotaResetAtUnix: "1795939200" }));
    expect((await providerFor("devin"))!.windows).toEqual([{ kind: "week", scope: null, used_percent: 100, resets_at: "2026-11-29T08:00:00.000Z", starts_at: "2026-11-22T08:00:00.000Z" }]);
    replies.set(DEVIN_STATUS, devinReply({ planInfo: { planName: "Max", hideDailyQuota: true }, dailyQuotaRemainingPercent: 40, dailyQuotaResetAtUnix: "1795766400" }));
    expect((await providerFor("devin"))!.windows).toEqual([{ kind: "week", scope: null, used_percent: 60, resets_at: null, starts_at: null }]);
    replies.set(DEVIN_STATUS, devinReply({ dailyQuotaResetAtUnix: "1795766400" }));
    expect((await providerFor("devin"))!.windows).toEqual([{ kind: "day", scope: null, used_percent: 100, resets_at: "2026-11-27T08:00:00.000Z", starts_at: "2026-11-26T08:00:00.000Z" }]);
    replies.set(DEVIN_STATUS, devinReply({ dailyQuotaRemainingPercent: "unavailable", dailyQuotaResetAtUnix: "1795766400", weeklyQuotaRemainingPercent: 40 }));
    expect((await providerFor("devin"))?.windows.map(({ kind, used_percent }) => ({ kind, used_percent }))).toEqual([{ kind: "week", used_percent: 60 }]);
    for (const hideDailyQuota of [false, true]) {
      replies.set(DEVIN_STATUS, devinReply({ planInfo: { hideWeeklyQuota: true, hideDailyQuota }, dailyQuotaRemainingPercent: 40, weeklyQuotaRemainingPercent: 50 }));
      expect((await providerFor("devin"))?.windows.map(({ kind }) => kind)).toEqual(hideDailyQuota ? [] : ["day"]);
    }
    for (const body of [{}, { userStatus: null }, { userStatus: [] }]) {
      replies.set(DEVIN_STATUS, { body });
      expect(await providerFor("devin")).toMatchObject({ id: "devin", problem: "failed", failure: "bad_response", windows: [] });
    }
    replies.set(DEVIN_STATUS, devinReply({ planInfo: { planName: "Pro" } }));
    expect(await providerFor("devin")).toMatchObject({ id: "devin", key: "devin:user-1", account: "me@example.com", plan: "Pro", windows: [], problem: null });
    replies.set(DEVIN_STATUS, { status: 401 });
    expect(await providerFor("devin")).toMatchObject({ id: "devin", problem: "expired", windows: [] });

    requests.length = 0;
    write(join(home, ".local", "share", "devin", "credentials.toml"), 'api_server_url = "https://server.codeium.com"');
    write(join(home, ".local", "share", "devin", "credentials.toml.bak"), 'windsurf_api_key = "devin-session-token$old"');
    expect((await reportFor("devin")).providers).toEqual([]);
    expect(requests).toEqual([]);

    signInDevin("", join(home, "xdg", "devin"));
    replies.set(DEVIN_STATUS, devinReply({ weeklyQuotaRemainingPercent: 25 }));
    expect(await providerFor("devin", "linux", { env: { XDG_DATA_HOME: join(home, "xdg") } })).toMatchObject({ id: "devin", problem: null });
    for (const configured of [true, false]) {
      const appData = join(home, "custom-roaming"), env = { APPDATA: configured ? appData : undefined, XDG_DATA_HOME: join(home, "xdg") };
      signInDevin("", join(configured ? appData : join(home, "AppData", "Roaming"), "devin"));
      expect(await providerFor("devin", "win32", { env })).toMatchObject({ id: "devin", problem: null });
    }
  });
});

it.skipIf(process.platform === "win32")("runs Antigravity usage via absolute PATH (stopping at deadline), install dir off PATH, and usage subcommand", async () => {
  const usageMod = JSON.stringify(join(import.meta.dir, "usage.ts"));
  const runChild = async (code: string, env: Record<string, string>) => {
    const child = Bun.spawn([process.execPath, "-e", code], { cwd: home, env, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
    const out = await new Response(child.stdout).json();
    expect(await child.exited).toBe(0);
    return out;
  };
  const stub = (file: string, script: string) => { write(file, `#!/bin/sh\n${script}\n`); chmodSync(file, 0o700); };

  stub(join(home, "relative-bin", "agy"), "echo relative");
  stub(join(home, "absolute-bin", "agy"), `if [ "$1" != "--print" ]; then exit 1; fi\nif [ "$2" = "/usage" ]; then echo absolute; exit 0; fi\ntrap '' TERM\n/bin/sleep 0.4\necho past-deadline`);
  expect(await runChild(
    `import { systemUsageContext } from ${usageMod}; const ctx = systemUsageContext(); console.log(JSON.stringify({ answer: await ctx.run(["agy", "--print", "/usage"]), late: await ctx.run(["agy", "--print", "/usage-test-timeout"], 100) }));`,
    { PATH: ["relative-bin", join(home, "absolute-bin")].join(delimiter), HOME: home, ANTIGRAVITY_APP_DATA_DIR: home },
  )).toEqual({ answer: "absolute", late: null });

  stub(join(home, ".local", "bin", "agy"), '[ "$1" = "--print" ] && [ "$2" = "/usage" ] && echo "installed outside PATH"');
  expect(await runChild(
    `import { systemUsageContext } from ${usageMod}; console.log(JSON.stringify(await systemUsageContext().run(["agy", "--print", "/usage"])));`,
    { PATH: join(home, "empty-path"), HOME: home, SHELL: "/bin/false" },
  )).toBe("installed outside PATH");

  const bin = join(home, "bin");
  stub(join(bin, "agy"), `case "$*" in\n  --version) echo 'agy 1.5.22' ;;\n  'usage --json') echo '{"status":"SUCCESS","command":{"data":{"groups":[{"buckets":[{"id":"gemini-weekly","remaining_fraction":0.75}]}]}}}' ;;\n  *) exit 1 ;;\nesac`);
  expect(await runChild(
    `import { systemUsageContext, UsageService, USAGE_PROVIDERS } from ${usageMod}; console.log(JSON.stringify((await new UsageService(systemUsageContext(), USAGE_PROVIDERS.filter((p) => p.id === "antigravity")).report()).providers));`,
    { PATH: bin, HOME: home, ANTIGRAVITY_APP_DATA_DIR: home },
  )).toMatchObject([{ id: "antigravity", problem: null, windows: [{ kind: "week", used_percent: 25 }] }]);
});

describe("the service", () => {
  const acct = (id: string, source = id, label = id) => ({ source, token: `token-${id}`, expiresAt: null, account: { id, label } });
  const fakeProvider = (
    signIns: () => Array<{ source: string; token: string; expiresAt: number | null; account?: { id: string; label: string | null } }>,
    opts: { id?: UsageProvider["id"]; reads?: string[]; read?: UsageProvider["read"] } = {},
  ): UsageProvider => ({
    id: opts.id ?? "copilot",
    signIns: async () => signIns(),
    read: opts.read ?? (async (_ctx, signIn) => { opts.reads?.push(signIn.token); return { plan: "pro", windows: [] }; }),
  });

  it("never sends an expired token, and says the sign-in expired", async () => {
    signInCodex(NOW / 1000 - 60);
    expect(await providerFor("codex")).toEqual({ id: "codex", key: "codex:user-1__acct-1", account: "me@example.com", plan: "plus", windows: [], problem: "expired", checked_at: null });
    expect(requests).toEqual([]);
  });

  it("names a keychain it cannot read instead of hiding the provider", async () => {
    keychain.set("Claude Code-credentials|me", { status: "locked" });
    expect(await providerFor("claude", "darwin")).toMatchObject({ id: "claude", problem: "locked", windows: [] });
    expect(requests).toEqual([]);
  });

  it("answers from its cache until FRESH_MS, and a forced refresh only after MIN_REFRESH_MS", async () => {
    signInCodex(NOW / 1000 + 24 * 3600);
    replies.set(CODEX_USAGE, codexReply());
    const service = new UsageService(context(), only("codex"));
    await service.report();
    now += MIN_REFRESH_MS - 1;
    await service.report(true);
    expect(requests).toHaveLength(1);
    now += 1;
    await service.report(true);
    expect(requests).toHaveLength(2);
    now += FRESH_MS - 1;
    await service.report();
    expect(requests).toHaveLength(2);
    now += 1;
    await service.report();
    expect(requests).toHaveLength(3);
  });

  it("shares one pass between concurrent callers", async () => {
    signInCodex();
    replies.set(CODEX_USAGE, codexReply());
    const service = new UsageService(context(), only("codex"));
    const [a, b] = await Promise.all([service.report(), service.report()]);
    expect(a).toBe(b);
    expect(requests).toHaveLength(1);
  });

  it("runs a refresh that arrives during a plain pass after it, so a cached provider is asked again", async () => {
    signInCodex(NOW / 1000 + 24 * 3600);
    signInClaude({ token: "c", expiresAt: NOW + 24 * HOUR });
    replies.set(CODEX_USAGE, codexReply());
    replies.set(CLAUDE_USAGE, { status: 500 });
    const service = new UsageService(context(), [...only("claude"), ...only("codex")]);
    await quietWarn(async () => {
      await service.report();
      now += RETRY_MS;
      const gate = Promise.withResolvers<void>();
      replies.set(CLAUDE_USAGE, { body: { five_hour: { utilization: 1, resets_at: null } }, gate: gate.promise });
      const plain = service.report();
      const forced = service.report(true);
      expect(forced).not.toBe(plain);
      gate.resolve();
      await Promise.all([plain, forced]);
      expect(requests.filter((r) => r.url === CODEX_USAGE)).toHaveLength(2);
    });
  });

  it("keeps the last numbers through a refused token and a rate limit, and waits out Retry-After", async () => {
    signInCodex(NOW / 1000 + 24 * 3600);
    replies.set(CODEX_USAGE, codexReply(50));
    const service = new UsageService(context(), only("codex"));
    const first = (await service.report()).providers[0]!;
    now += FRESH_MS;
    replies.set(CODEX_USAGE, { status: 401 });
    expect((await service.report()).providers[0]).toEqual({ ...first, problem: "expired" });
    now += RETRY_MS;
    replies.set(CODEX_USAGE, { status: 429, headers: { "retry-after": "600" } });
    expect((await service.report()).providers[0]).toEqual({ ...first, problem: "rate_limited" });
    const asked = requests.length;
    now += 599_000;
    await service.report(true);
    expect(requests).toHaveLength(asked);
    now += 1000;
    replies.set(CODEX_USAGE, codexReply(60));
    const recovered = (await service.report()).providers[0]!;
    expect(recovered.problem).toBeNull();
    expect(recovered.windows[1]!.used_percent).toBe(60);
  });

  it("drops an account whose sign-in is gone, and finds a new one at the next search", async () => {
    signInCodex(NOW / 1000 + 24 * 3600);
    replies.set(CODEX_USAGE, codexReply());
    const service = new UsageService(context(), only("codex"));
    expect((await service.report()).providers).toHaveLength(1);
    rmSync(join(home, ".codex"), { recursive: true });
    signInCodex(NOW / 1000 + 24 * 3600, ".codex-other", "user-2", "other@example.com");
    now += FRESH_MS;
    expect((await service.report()).providers.map((u) => u.account)).toEqual(["other@example.com"]);
  });

  it("stops looking up a provider's sign-ins once every account it lists is hidden or removed, until one is shown again", async () => {
    let searches = 0;
    const copilot = fakeProvider(() => { searches += 1; return ["a", "b", "none"].map((id) => acct(id)); }, {
      read: async (_ctx, signIn) => signIn.token === "token-none" ? null : { plan: "pro", windows: [] },
    });
    let skipped = new Set(["copilot:a"]);
    const service = new UsageService(context(), [copilot]);
    service.skipAccounts(() => skipped);
    await service.report();
    now += FRESH_MS;
    await service.report();
    expect(searches).toBe(2);
    skipped = new Set(["copilot:a", "copilot:b"]);
    now += FRESH_MS;
    const report = await service.report(true);
    expect(searches).toBe(2);
    expect(report.providers.map((u) => u.key)).toEqual(["copilot:a", "copilot:b"]);
    skipped = new Set(["copilot:a"]);
    await service.report(true);
    expect(searches).toBe(3);
  });

  it("still finds a provider's accounts the first time, whatever the hidden list names", async () => {
    let searches = 0;
    const service = new UsageService(context(), [fakeProvider(() => { searches += 1; return [acct("new")]; })]);
    service.skipAccounts(() => new Set(["copilot:old"]));
    expect((await service.report()).providers.map((u) => u.key)).toEqual(["copilot:new"]);
    expect(searches).toBe(1);
  });

  it("keeps a fully hidden Copilot unread when another provider's sign-in ends", async () => {
    commands.set(GH_STATUS_CMD, JSON.stringify({ hosts: { "github.com": [{ state: "success", login: "alice" }] } }));
    commands.set(`${GH_TOKEN_CMD} --user alice`, "gho_alice");
    replies.set(COPILOT_USAGE, { body: { login: "alice", copilot_plan: "individual", quota_snapshots: { chat: { entitlement: 50, percent_remaining: 50 } } } });
    let claudeSearches = 0;
    const claude = fakeProvider(() => { claudeSearches += 1; return []; }, { id: "claude", read: async () => null });
    const service = new UsageService(context(), [...only("copilot"), claude]);
    service.skipAccounts(() => new Set(["copilot:alice"]));
    const tokenReads = () => commandCalls.filter((argv) => argv.slice(0, 3).join(" ") === "gh auth token").length;
    await service.report();
    expect(tokenReads()).toBe(1);
    service.invalidate("claude");
    await service.report();
    expect([tokenReads(), claudeSearches]).toEqual([1, 2]);
  });

  it.each([
    { name: "asks the usage endpoint nothing for a provider's hidden accounts when its own sign-in ends", initiallyHidden: true, expectedReads: ["token-b", "token-b"] },
    { name: "asks the usage endpoint nothing for an account hidden since the last report when its provider's sign-in ends", initiallyHidden: false, expectedReads: ["token-a", "token-b", "token-b"] },
  ])("$name", async ({ initiallyHidden, expectedReads }) => {
    const reads: string[] = [];
    let skipped = initiallyHidden ? new Set(["copilot:a"]) : new Set<string>();
    const service = new UsageService(context(), [fakeProvider(() => ["a", "b"].map((id) => acct(id)), { reads })]);
    service.skipAccounts(() => skipped);
    await service.report();
    skipped = new Set(["copilot:a"]);
    service.invalidate("copilot");
    const report = await service.report();
    expect(reads).toEqual([...expectedReads]);
    expect(report.providers.map((u) => u.key)).toEqual(["copilot:a", "copilot:b"]);
  });

  it.each([
    ["fails", () => { throw new Error("gh did not answer"); }],
    ["leaves the hidden account out", () => ["b"]],
  ])("asks the usage endpoint nothing for a hidden account after its provider's search %s once", async (_name, failed) => {
    const reads: string[] = [];
    let failing = false;
    const service = new UsageService(context(), [fakeProvider(() => (failing ? failed() : ["a", "b"]).map((id) => acct(id)), { reads })]);
    service.skipAccounts(() => new Set(["copilot:a"]));
    await service.report();
    service.invalidate("copilot");
    failing = true;
    await service.report();
    failing = false;
    now += FRESH_MS;
    const report = await service.report();
    expect(reads.filter((t) => t === "token-a")).toEqual([]);
    expect(report.providers.map((u) => u.key)).toEqual(["copilot:a", "copilot:b"]);
  });

  it("asks the usage endpoint nothing for a hidden account found at a new place, keeping one entry for it", async () => {
    let place = 0;
    const reads: string[] = [];
    const service = new UsageService(context(), [fakeProvider(() => [{ source: `place-${place}`, token: `token-${place}`, expiresAt: null, account: { id: "a", label: "a" } }], { reads })]);
    service.skipAccounts(() => new Set(["copilot:a"]));
    await service.report();
    for (place = 1; place <= 3; place++) { service.invalidate("copilot"); await service.report(); }
    expect(reads).toEqual([]);
    expect([...service["entries"].keys()]).toEqual(["copilot|place-3"]);
  });

  it("drops a hidden account's kept reading once a search has not found it for a report (#3391)", async () => {
    let account = 0;
    const reads: string[] = [];
    const hidden = new Set<string>();
    const service = new UsageService(context(), [fakeProvider(() => [acct(`a${account}`, `place-${account}`)], { reads })]);
    service.skipAccounts(() => hidden);
    await service.report();
    for (account = 1; account <= 50; account++) { hidden.add(`copilot:a${account - 1}`); service.invalidate("copilot"); await service.report(); }
    expect(reads).toHaveLength(51);
    expect([...service["entries"].keys()].sort()).toEqual(["copilot|place-49", "copilot|place-50"]);
  });

  it.each([
    { name: "keeps a hidden account unread when it is found again the search after it went missing", signIn: () => acct("a"), expected: ["token-a"] },
    { name: "keeps a hidden sign-in that names no account unread when it comes back the search after it went missing", signIn: () => ({ source: "auth", token: "token-auth", expiresAt: null }), expected: ["token-auth"] },
  ])("$name", async ({ signIn, expected }) => {
    let present = true;
    const reads: string[] = [];
    const service = new UsageService(context(), [fakeProvider(() => present ? [signIn()] : [], { reads })]);
    const [first] = (await service.report()).providers;
    service.skipAccounts(() => new Set([first!.key]));
    for (const found of [false, true, false, true]) { present = found; service.invalidate("copilot"); await service.report(); }
    expect(reads).toEqual([...expected]);
  });

  it("looks a provider up at once when an account it dropped while hidden is shown again", async () => {
    let present = true;
    let skipped = new Set(["copilot:a"]);
    const service = new UsageService(context(), [fakeProvider(() => present ? [acct("a"), acct("b")] : [acct("b")])]);
    await service.report();
    service.skipAccounts(() => skipped);
    present = false;
    for (let round = 0; round < 2; round++) { service.invalidate("copilot"); await service.report(); }
    expect([...service["entries"].keys()]).toEqual(["copilot|b"]);
    present = true;
    skipped = new Set();
    now += MIN_REFRESH_MS;
    expect((await service.report()).providers.map((u) => u.account).sort()).toEqual(["a", "b"]);
  });

  it.each([
    ["names its account", true],
    ["names no account (the reading does)", false],
  ])("never reads a hidden account that returns after another took its place, when the sign-in %s", async (_name, named) => {
    const people = { alice: { token: "token-alice", id: "alice" }, bob: { token: "token-bob", id: "bob" } };
    let at: keyof typeof people = "alice";
    const reads: string[] = [];
    const service = new UsageService(context(), [fakeProvider(
      () => [{ source: "place", token: people[at].token, expiresAt: null, ...(named ? { account: { id: people[at].id, label: people[at].id } } : {}) }],
      { read: async (_ctx, signIn) => { reads.push(signIn.token); const p = Object.values(people).find((c) => c.token === signIn.token)!; return { plan: "pro", windows: [], account: { id: p.id, label: p.id } }; } },
    )]);
    await service.report();
    service.skipAccounts(() => new Set(["copilot:alice"]));
    let report: UsageReport | undefined;
    for (const next of ["bob", "alice", "bob", "alice"] as const) { at = next; service.invalidate("copilot"); report = await service.report(); }
    expect(reads).toEqual(["token-alice", "token-bob", "token-bob"]);
    expect(report!.providers.map((u) => [u.key, u.checked_at])).toEqual([["copilot:alice", null]]);
  });

  it("reads another sign-in found at a hidden place when neither names an account", async () => {
    let token = "token-alice";
    const reads: string[] = [];
    const service = new UsageService(context(), [fakeProvider(() => [{ source: "x", token, expiresAt: null }], { id: "opencode", reads })]);
    const [alice] = (await service.report()).providers;
    service.skipAccounts(() => new Set([alice!.key]));
    token = "token-bob";
    service.invalidate("opencode");
    await service.report();
    expect(reads).toEqual(["token-alice", "token-bob"]);
  });

  it("never reads a hidden account that names none when it moves as another takes its old place", async () => {
    let round = 0;
    const reads: string[] = [];
    const service = new UsageService(context(), [fakeProvider(
      () => round === 0 ? [{ source: "x", token: "token-alice", expiresAt: null }] : [{ source: "y", token: "token-alice", expiresAt: null }, { source: "x", token: "token-bob", expiresAt: null }],
      { read: async (_ctx, signIn) => { reads.push(signIn.token); return { plan: "pro", windows: [], account: { id: signIn.token, label: signIn.token } }; } },
    )]);
    await service.report();
    service.skipAccounts(() => new Set(["copilot:token-alice"]));
    round = 1;
    service.invalidate("copilot");
    await service.report();
    expect(reads).toEqual(["token-alice", "token-bob"]);
  });

  it("never reads an account the hidden list names, even with no reading kept for it", async () => {
    const reads: string[] = [];
    const service = new UsageService(context(), [fakeProvider(() => [acct("a"), acct("b")], { reads })]);
    service.skipAccounts(() => new Set(["copilot:a"]));
    expect((await service.report()).providers.map((u) => u.key).sort()).toEqual(["copilot:a", "copilot:b"]);
    expect(reads).toEqual(["token-b"]);
  });

  it("does not look a fully hidden provider up when an account of the same name elsewhere is shown again", async () => {
    let searches = 0;
    let skipped = new Set(["copilot:a", "copilot:cliproxy:hub"]);
    const service = new UsageService(context(), [fakeProvider(() => { searches += 1; return [acct("a")]; })]);
    service.skipAccounts(() => skipped);
    await service.report();
    skipped = new Set(["copilot:a"]);
    now += MIN_REFRESH_MS;
    await service.report();
    expect(searches).toBe(1);
  });

  it("looks a provider up again and reads it anew as soon as one of its accounts is shown again", async () => {
    let searches = 0;
    let skipped = new Set(["copilot:a"]);
    const service = new UsageService(context(), [fakeProvider(() => { searches += 1; return [acct("a")]; })]);
    service.skipAccounts(() => skipped);
    await service.report();
    skipped = new Set();
    now += MIN_REFRESH_MS;
    const [shown] = (await service.report()).providers;
    expect(searches).toBe(2);
    expect(shown!.checked_at).toBe(new Date(now).toISOString());
  });

  it("reads only the account shown again, not its provider's accounts still hidden", async () => {
    const reads: string[] = [];
    let skipped = new Set(["copilot:a", "copilot:b"]);
    const service = new UsageService(context(), [fakeProvider(() => [acct("a"), acct("b")], { reads })]);
    service.skipAccounts(() => skipped);
    await service.report();
    skipped = new Set(["copilot:b"]);
    now += FRESH_MS;
    await service.report();
    expect(reads).toEqual(["token-a"]);
  });

  it("searches a provider with one hidden and one visible account once per FRESH_MS", async () => {
    let searches = 0;
    let skipped = new Set<string>();
    const service = new UsageService(context(), [fakeProvider(() => { searches++; return [acct("a"), acct("b")]; })]);
    service.skipAccounts(() => skipped);
    await service.report();
    skipped = new Set(["copilot:a"]);
    now += FRESH_MS;
    await service.report();
    now += 1000;
    await service.report();
    now += 1000;
    await service.report();
    expect(searches).toBe(2);
  });

  it("reads a hidden account's place anew once it holds another account's sign-in", async () => {
    const holders = new Map([["x", "alice"], ["y", "carol"]]);
    const service = new UsageService(context(), [fakeProvider(() => [...holders].map(([s, id]) => acct(id, s, `${id}@example.test`)))]);
    service.skipAccounts(() => new Set(["copilot:alice"]));
    await service.report();
    holders.set("x", "bob");
    now += FRESH_MS;
    expect((await service.report()).providers.map((u) => u.account)).toEqual(["bob@example.test", "carol@example.test"]);
  });

  it("marks a failed request and asks again after RETRY_MS", async () => {
    signInCodex(NOW / 1000 + 24 * 3600);
    replies.set(CODEX_USAGE, { status: 500 });
    const service = new UsageService(context(), only("codex"));
    await quietWarn(async () => {
      const [failed] = (await service.report()).providers;
      expect(failed).toMatchObject({ problem: "failed", failure: "upstream" });
      expect(failed).not.toHaveProperty("statusline_offer");
      now += RETRY_MS;
      replies.set(CODEX_USAGE, codexReply());
      expect((await service.report()).providers[0]!.problem).toBeNull();
    });
  });
});

describe("bounded reads", () => {
  it("treats a credential file over MAX_READ_BYTES as no sign-in", async () => {
    write(join(home, ".codex", "auth.json"), JSON.stringify({ tokens: { access_token: jwt({ exp: NOW / 1000 + 3600 }) }, pad: "x".repeat(MAX_READ_BYTES) }));
    expect((await reportFor("codex")).providers).toEqual([]);
    expect(requests).toEqual([]);
  });

  it("reads an answer over MAX_READ_BYTES as a failure, not a report", async () => {
    signInCodex();
    replies.set(CODEX_USAGE, { body: { plan_type: "pro", pad: "x".repeat(MAX_READ_BYTES) } });
    await quietWarn(async () => {
      expect(await providerFor("codex")).toMatchObject({ problem: "failed", failure: "bad_response" });
    });
  });

  it("bounds commands by their supplied timeout and keeps successful output", async () => {
    expect(await runCommand([process.execPath, "-e", "setInterval(() => {}, 1000)"], 100)).toBeNull();
    expect(await runCommand([process.execPath, "-e", "console.log('ok')"], 5000)).toBe("ok");
  });

  it("gives up on a command whose output passes MAX_READ_BYTES", async () => {
    expect(await runCommand([process.execPath, "-e", `process.stdout.write(Buffer.alloc(${MAX_READ_BYTES + 1}))`])).toBeNull();
    expect(await runCommand([process.execPath, "-e", "process.stdout.write(Buffer.alloc(3))"])).toBe("\0\0\0");
  });
});

describe("GET /api/usage", () => {
  it("answers the report uncached and refuses other methods", async () => {
    signInCodex();
    replies.set(CODEX_USAGE, codexReply());
    const service = new UsageService(context(), only("codex"));
    const response = await handleUsageRequest(new Request("http://x/api/usage"), new URL("http://x/api/usage"), service);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(((await response.json()) as UsageReport).providers[0]!.id).toBe("codex");
    expect((await handleUsageRequest(new Request("http://x/api/usage", { method: "POST" }), new URL("http://x/api/usage"), service)).status).toBe(405);
  });
});

describe("accounts across reads (review fixes)", () => {
  const fake = (found: () => Array<Record<string, unknown>>, answer: (token: string) => unknown): UsageProvider => ({
    id: "codex",
    signIns: async () => found() as never,
    read: async (_ctx, signIn) => { const reply = answer(signIn.token); if (reply instanceof Error) throw reply; return reply as never; },
  });
  const win = (used: number) => ({ kind: "session" as const, scope: "5h", used_percent: used, resets_at: null, starts_at: null });

  it("does not show the previous account's numbers when the same place now holds another account's failing sign-in", async () => {
    let signIn = { source: "/home/me/.codex", token: "alice-token", expiresAt: null, account: { id: "alice", label: "alice@example.com" } };
    const service = new UsageService(context(), [fake(() => [signIn], (t) => t === "alice-token" ? { plan: "plus", windows: [win(40)] } : new UsageHttpError(401, null))]);
    expect((await service.report()).providers.map((u) => [u.key, u.account])).toEqual([["codex:alice", "alice@example.com"]]);
    signIn = { source: "/home/me/.codex", token: "bob-token", expiresAt: null, account: { id: "bob", label: "bob@example.com" } };
    now += FRESH_MS;
    expect((await service.report(true)).providers[0]).toMatchObject({ key: "codex:bob", account: "bob@example.com", problem: "expired", windows: [], plan: null });
  });

  it("keeps a 429's wait for the account when its sign-in moves to another place", async () => {
    let place = "/home/me/.codex";
    let asked = 0;
    const service = new UsageService(context(), [fake(() => [{ source: place, token: "t", expiresAt: null, account: { id: "acct", label: null } }], () => { asked++; return new UsageHttpError(429, HOUR); })]);
    expect((await service.report()).providers[0]!.problem).toBe("rate_limited");
    place = "/home/me/.codex-work";
    now += MIN_REFRESH_MS;
    expect((await service.report(true)).providers[0]!.problem).toBe("rate_limited");
    expect(asked).toBe(1);
  });

  it("numbers sign-ins of one provider that name no account, and never shows where they were found", async () => {
    const service = new UsageService(context(), [fake(() => [{ source: "/home/me/.codex-a", token: "a", expiresAt: null }, { source: "/home/me/.codex-b", token: "b", expiresAt: null }], () => ({ plan: null, windows: [win(10)] }))]);
    const { providers } = await service.report();
    expect(providers.map((u) => u.account).sort()).toEqual(["#1", "#2"]);
    expect(JSON.stringify(providers)).not.toContain("/home/me");
  });

  it("reads a GitHub CLI sign-in that comes from GH_TOKEN without a per-user lookup", async () => {
    const status = JSON.stringify({ hosts: { "github.com": [{ state: "success", login: "alice", tokenSource: "GH_TOKEN" }] } });
    commands.set(GH_STATUS_CMD, status);
    commands.set("gh auth status --json hosts", status);
    commands.set(GH_TOKEN_CMD, "gho_env");
    replies.set(COPILOT_USAGE, { body: { login: "alice", copilot_plan: "individual", quota_snapshots: { chat: { entitlement: 50, percent_remaining: 50 } } } });
    expect((await reportFor("copilot")).providers.map((u) => [u.key, u.problem])).toEqual([["copilot:alice", null]]);
    expect(authHeader()).toBe("token gho_env");
  });

  it("asks each editor token of no known login on its own", async () => {
    write(join(home, ".config", "github-copilot", "apps.json"), { "github.com:Iv1.a": { oauth_token: "gho_a" }, "github.com:Iv1.b": { oauth_token: "gho_b" } });
    const report = await reportFor("copilot", "linux", { fetch: copilotFetch((a) => ({ body: { login: a === "token gho_a" ? "alice" : "bob", copilot_plan: "individual", quota_snapshots: { chat: { entitlement: 50, percent_remaining: 50 } } } })) });
    expect(report.providers.map((u) => u.key).sort()).toEqual(["copilot:alice", "copilot:bob"]);
  });
});
