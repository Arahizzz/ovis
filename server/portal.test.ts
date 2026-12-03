import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../shared/fs-test-helpers.ts";
import type { PortalStatus } from "../shared/protocol.ts";
import { NO_PORTAL_AUTH, PORTAL_AUTH_PROBLEMS, type PortalAuth } from "../shared/portal.ts";
import { atLeast, authArgs, handlePortalRequest, PortalService, proofMatches, readyUrl, relayOrigin, shortReadyUrl } from "./portal.ts";

const root = tempDir("herdr-portal-");
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ADDRESS = "https://herdr-test-0123456789abcdef0123456789abcdef01234567.relay.example";
const RELAY = "https://relay.example";
const SHORT = "https://herdr-test.relay.example";
const open = { tokenSet: true, serveOnly: false };
const PROOF_FLAG = "auth-identity-proof string";
const SIGN_IN_FLAGS = ["auth string", "auth-allow value", "auth-identity-headers", PROOF_FLAG];
const OIDC_FLAGS = ["auth-oidc-issuer string", "auth-oidc-client-id string", "auth-oidc-client-secret string"];
const credential = (...allow: string[]): PortalAuth => ({ method: "credential", allow, issuer: null, client_id: null });
const OIDC: PortalAuth = { method: "oidc", allow: ["me@example.com", "@example.com"], issuer: "https://accounts.google.com", client_id: "client-1.apps.example" };
const SIWE_AUTH: PortalAuth = { method: "siwe", allow: ["0x52908400098527886E0F7030069857D2E4169EE7"], issuer: null, client_id: null };
const NO_SECRET = "secret=unset ovis=unset";
const SECRET = "client-secret-that-only-the-environment-holds";
const LINK = "credential-for-one-visitor-only";
const AMBIENT_PROOF = "an-ambient-proof-the-server-was-started-with";
const CHILD_MS = 20_000;
const CASE_MS = CHILD_MS + 10_000;
const PORTAL_URL = "http://127.0.0.1:7317/api/portal";
const OWN_HEADERS = { "x-herdr-update": "1", origin: "http://127.0.0.1:7317", "sec-fetch-site": "same-origin", "content-type": "application/json" };
const DEFAULT_SERVER = { port: 7317, ...open };

const argsOf = (seen: string[]) => seen.slice(0, -1);
const envOf = (seen: string[]) => seen.at(-1)!.replace(/ proof=\S+$/, "");
const proofOf = (seen: string[]) => { const m = /proof=(\S+)$/.exec(seen.at(-1)!)?.[1]; return !m || m === "unset" ? null : m; };
const flagValue = (seen: string[], name: string) => seen[seen.indexOf(name) + 1];
const stateDirPath = (prefix = "state-") => mkdtempSync(join(root, prefix));
const statePathOf = (stateDir: string) => join(stateDir, "portal", "state.json");
const identityPathOf = (stateDir: string) => join(stateDir, "portal", "identity.json");
const savedState = (stateDir: string): unknown => JSON.parse(readFileSync(statePathOf(stateDir), "utf8"));
const writeStateRaw = (stateDir: string, content: string): string => {
  mkdirSync(join(stateDir, "portal"), { recursive: true, mode: 0o700 });
  const path = statePathOf(stateDir);
  writeFileSync(path, content);
  return path;
};
const seedSavedPortal = (stateDir: string, overrides: Record<string, unknown> = {}) =>
  writeStateRaw(stateDir, JSON.stringify({ enabled: true, relay: RELAY, port: 7317, pid: process.pid, ...overrides }));
const errorCode = async (response: Response) => (await response.json() as { error: { code: string } }).error.code;
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

type StandInOptions = { version?: string; ready?: boolean; says?: string; ignoreTerm?: boolean; exitAfter?: boolean; flags?: string[]; issue?: "fail" };
type StandIn = { path: string; seen: () => string[]; pids: () => number[]; issued: () => string[] };

function standIn(options: StandInOptions = {}): StandIn {
  const dir = mkdtempSync(join(root, "bin-"));
  const [path, seen, pids, issued] = ["portal", "seen", "pids", "issued"].map((f) => join(dir, f)) as [string, string, string, string];
  const readLines = (file: string) => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
  writeFileSync(path, [
    "#!/bin/sh", 'case "$1" in',
    `  version) echo '${options.version ?? "v2.7.3"}' ;;`,
    "  expose)",
    `    [ "$2" = --help ] && { printf '%s\\n' 'Flags:' ${(options.flags ?? [...SIGN_IN_FLAGS, ...OIDC_FLAGS]).map((flag) => `'  -${flag}' '    \t'`).join(" ")}; exit 0; }`,
    `    echo $$ >> '${pids}'`,
    `    { printf '%s\\n' "$@"; echo "token=\${OVIS_TOKEN-unset} identity=\${IDENTITY_PATH-unset} secret=\${AUTH_OIDC_CLIENT_SECRET-unset} ovis=\${OVIS_PORTAL_OIDC_CLIENT_SECRET-unset} proof=\${AUTH_IDENTITY_PROOF-unset}"; } > '${seen}'`,
    "    id=''; previous=''; for arg in \"$@\"; do [ \"$previous\" = --identity-path ] && id=\"$arg\"; previous=\"$arg\"; done",
    "    [ -z \"$id\" ] || [ -f \"$id\" ] || echo '{\"fixture\":true}' > \"$id\"",
    options.ignoreTerm ? "    trap '' TERM" : "    trap 'exit 0' TERM",
    "    trap 'exit 3' USR1",
    options.says ? `    echo '${options.says}' >&2` : "    :",
    options.ready === false ? "    :" : `    echo '2026-10-11T00:00:00Z INF service ready at ${ADDRESS}:443 (short URL: ${SHORT}:443) address=0x0123 alias_url=${SHORT}:443 event=relay_status'`,
    options.exitAfter ? "    exit 3 ;;" : "    while :; do sleep 0.05; done ;;",
    "  auth)",
    `    printf '%s\\n' "$@" > '${issued}'`,
    options.issue === "fail"
      ? `    echo 'Credential: ${LINK}'; echo 'load tunnel identity: no such file' >&2; exit 1 ;;`
      : `    echo 'Credential: ${LINK}'; echo "Redeem URL: https://$3/_portal/auth/login#credential=${LINK}" ;;`,
    "  *) exit 2 ;;", "esac", "",
  ].join("\n"));
  chmodSync(path, 0o755);
  return { path, issued: () => readLines(issued), seen: () => readLines(seen), pids: () => readLines(pids).map(Number) };
}

const relay = (version = "v2.6.1"): typeof fetch =>
  (async (url: string | URL | Request) => String(url).endsWith("/sdk/domain")
    ? Response.json({ data: { protocol_version: "10", release_version: version } })
    : new Response(null, { status: 404 })) as unknown as typeof fetch;

async function until(service: PortalService, done: (status: PortalStatus) => boolean, what: string): Promise<PortalStatus> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const status = await service.status(open);
    if (done(status)) return status;
    if (Date.now() >= deadline) throw new Error(`Timed out: ${what} (phase ${status.phase}, error ${status.error})`);
    await Bun.sleep(20);
  }
}

async function gone(pid: number): Promise<boolean> {
  const deadline = Date.now() + 5_000;
  while (alive(pid) && Date.now() < deadline) await Bun.sleep(20);
  return !alive(pid);
}

async function bounded<T>(promise: Promise<T>, what: string, timeoutMs = 2_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`Timed out: ${what}`)), timeoutMs); }),
    ]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

async function waitFor(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!done()) {
    if (Date.now() >= deadline) throw new Error(`Timed out: ${what}`);
    await Bun.sleep(10);
  }
}

type ServiceOpts = { stateDir?: string; portal?: StandIn | StandInOptions; bin?: string | null; fetch?: typeof fetch; readyTimeoutMs?: number; stopGraceMs?: number };

function makeService(opts: ServiceOpts = {}) {
  const stateDir = opts.stateDir ?? stateDirPath();
  const portal = opts.portal && "path" in opts.portal ? opts.portal : opts.bin === undefined ? standIn(opts.portal) : undefined;
  const bin = opts.bin === null ? undefined : (opts.bin ?? portal?.path);
  const service = new PortalService({
    stateDir, fetch: opts.fetch ?? relay(),
    ...(bin !== undefined ? { bin } : {}),
    ...(opts.readyTimeoutMs !== undefined ? { readyTimeoutMs: opts.readyTimeoutMs } : {}),
    ...(opts.stopGraceMs !== undefined ? { stopGraceMs: opts.stopGraceMs } : {}),
  });
  return { stateDir, portal: portal!, service, identityPath: identityPathOf(stateDir) };
}

async function withService<T>(opts: ServiceOpts, fn: (ctx: ReturnType<typeof makeService>) => Promise<T>): Promise<T> {
  const ctx = makeService(opts);
  try { return await fn(ctx); } finally { await bounded(ctx.service.shutdown(), "Portal shutdown settled"); }
}

const startPortal = (service: PortalService, auth?: PortalAuth, port = 7317) =>
  service.start({ relay: RELAY, port, ...(auth ? { auth } : {}), ...open });

async function startRunning(service: PortalService, auth?: PortalAuth, port = 7317) {
  expect(startPortal(service, auth, port)).toBe("started");
  return until(service, (s) => s.phase === "running", "Portal was ready");
}

function portalPost(
  action: string,
  service: PortalService | undefined,
  opts: { body?: unknown; headers?: Record<string, string>; server?: { port: number; tokenSet: boolean; serveOnly: boolean }; base?: string } = {},
) {
  const req = new Request(`${opts.base ?? PORTAL_URL}/${action}`, {
    method: "POST", headers: opts.headers ?? OWN_HEADERS, body: JSON.stringify(opts.body ?? { relay: "relay.example" }),
  });
  return handlePortalRequest(req, `/api/portal/${action}`, service, opts.server ?? DEFAULT_SERVER);
}

interface Internals {
  phase: PortalStatus["phase"];
  url: string | null;
  child: { pid: number } | null;
  launching: boolean;
  line(raw: string, child: unknown): void;
  exited(child: { pid: number }, code: number | null, request: unknown, operation: number): void;
  fail(text: string): void;
  save(change: { pid?: number | null }): void;
  launch(request: unknown, operation: number, recovery: unknown): Promise<void>;
  version(fresh?: boolean): Promise<string | null>;
  stopLeftover(pid: number | null): Promise<void>;
  processArgv(pid: number): Promise<string[] | null>;
}

function observe(service: PortalService, options: { refuseSave?: (pid: number) => boolean } = {}) {
  const internals = service as unknown as Internals;
  const waiters = new Set<() => void>();
  const events: string[] = [];
  const phases: string[] = [internals.phase];
  const launches: Promise<void>[] = [];
  const exposes: number[] = [];
  const earlierGone: boolean[] = [];
  const notify = () => {
    if (phases.at(-1) !== internals.phase) phases.push(internals.phase);
    for (const waiter of [...waiters]) waiter();
  };
  const orig = { line: internals.line.bind(service), exited: internals.exited.bind(service), fail: internals.fail.bind(service), save: internals.save.bind(service), launch: internals.launch.bind(service), spawn: Bun.spawn };
  const spies = [
    spyOn(internals, "line").mockImplementation((raw, child) => { const before = internals.url; orig.line(raw, child); if (before === null && internals.url !== null) events.push(`url:${(child as { pid: number }).pid}`); notify(); }),
    spyOn(internals, "exited").mockImplementation((child, code, request, operation) => { events.push(`exit:${child.pid}`); orig.exited(child, code, request, operation); notify(); }),
    spyOn(internals, "fail").mockImplementation((text) => { orig.fail(text); notify(); }),
    spyOn(internals, "save").mockImplementation((change) => {
      if (typeof change.pid === "number" && options.refuseSave?.(change.pid)) throw new Error("fixture: the disk is full");
      orig.save(change);
      if (typeof change.pid === "number") events.push(`save:${change.pid}`);
    }),
    spyOn(internals, "launch").mockImplementation((request, operation, recovery) => {
      const launched = orig.launch(request, operation, recovery);
      launches.push(launched.catch(() => undefined));
      return launched;
    }),
    spyOn(Bun, "spawn").mockImplementation(((command: string[], spawnOptions?: Parameters<typeof Bun.spawn>[1]) => {
      const expose = Array.isArray(command) && command[1] === "expose" && command[2] !== "--help";
      if (expose) earlierGone.push(exposes.every((pid) => !alive(pid)));
      const child = orig.spawn(command, spawnOptions);
      if (expose) { exposes.push(child.pid); events.push(`spawn:${child.pid}`); notify(); }
      return child;
    }) as typeof Bun.spawn),
  ];
  const when = (check: () => boolean, what: string): Promise<void> => bounded(new Promise<void>((resolve) => {
    const waiter = () => { if (!check()) return; waiters.delete(waiter); resolve(); };
    waiters.add(waiter);
    waiter();
  }), what, 10_000);
  const ready = (what = "Portal was ready") => when(() => internals.url !== null, what);
  const phase = (target: PortalStatus["phase"], what = `Portal entered ${target}`) => when(() => internals.phase === target, what);
  const crashAndRecover = async (what = "replacement was ready") => {
    const pid = internals.child!.pid;
    const back = when(() => internals.url !== null && internals.child?.pid !== pid, what);
    process.kill(pid, "SIGUSR1");
    await back;
    return pid;
  };
  return { internals, events, phases, launches, exposes, earlierGone, when, ready, phase, crashAndRecover, dispose: () => { for (const spy of spies) spy.mockRestore(); } };
}

function gatedRelay(gated: number) {
  const asked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const answer = relay();
  let calls = 0;
  const fetch = (async (input: string | URL | Request) => {
    if (++calls === gated) { asked.resolve(); await release.promise; }
    return answer(input);
  }) as unknown as typeof globalThis.fetch;
  return { fetch, asked, release };
}

async function withObserved<T>(
  opts: ServiceOpts & { refuseSave?: (pid: number) => boolean; authorize?: boolean },
  fn: (ctx: ReturnType<typeof makeService> & { watch: ReturnType<typeof observe> }) => Promise<T>,
): Promise<T> {
  return withService(opts, async (ctx) => {
    if (opts.authorize !== false) ctx.service.authorize(() => open);
    const watch = observe(ctx.service, { refuseSave: opts.refuseSave });
    try { return await fn({ ...ctx, watch }); } finally { watch.dispose(); }
  });
}

const inherited = { OVIS_TOKEN: "do-not-pass-this-on", IDENTITY_PATH: "/somewhere/else.json", OVIS_PORTAL_OIDC_CLIENT_SECRET: SECRET, AUTH_IDENTITY_PROOF: AMBIENT_PROOF };
const previous: Record<string, string | undefined> = {};
beforeEach(() => { for (const [k, v] of Object.entries(inherited)) { previous[k] = process.env[k]; process.env[k] = v; } });
afterEach(() => { for (const k of Object.keys(inherited)) { if (previous[k] === undefined) delete process.env[k]; else process.env[k] = previous[k]; } });

describe("what Portal is given and says", () => {
  it("takes one relay as an https origin, a bare host included, and nothing else", () => {
    expect(relayOrigin("relay.example")).toBe(RELAY);
    expect(relayOrigin(" https://relay.example/ ")).toBe(RELAY);
    expect(relayOrigin("https://relay.example:8443")).toBe("https://relay.example:8443");
    for (const refused of ["", "http://relay.example", "https://user:pass@relay.example", "https://relay.example/path", "https://relay.example/?x=1", "relay.example --hide", "relay.example,evil.example", "https://a.example,b.example", 7, null]) {
      expect(relayOrigin(refused)).toBeNull();
    }
  });

  it("reads the address off the ready line, without the default port", () => {
    expect(readyUrl(`2026-10-11T00:00:00Z INF service ready at ${ADDRESS}:443`)).toBe(ADDRESS);
    expect(readyUrl("2026-10-11T00:00:00Z WRN relay operation failed")).toBeNull();
  });

  it("reads the short address of a --name off the ready line, when Portal prints one", () => {
    expect(shortReadyUrl(`INF service ready at ${ADDRESS}:443 (short URL: ${SHORT}:443) address=0x0123 alias_url=${SHORT}:443`)).toBe(SHORT);
    for (const none of [`INF service ready at ${ADDRESS}:443`, `INF service ready at ${ADDRESS}:443 (short URL: http://plain.example)`, "WRN relay operation failed (short URL: https://x.example:443)"]) {
      expect(shortReadyUrl(none)).toBeNull();
    }
  });

  it("compares versions by number", () => {
    for (const [a, b, ok] of [["v2.6.1", "v2.6.1", true], ["v2.10.0", "v2.6.1", true], ["v2.6.0", "v2.6.1", false], ["devel", "v2.6.1", false]] as const) {
      expect(atLeast(a, b)).toBe(ok);
    }
  });
});

describe("running Portal", () => {
  async function withHeldLeftover(
    opts: { failCleanup?: boolean; bin?: string | null },
    fn: (ctx: ReturnType<typeof makeService> & { release: { promise: Promise<void>; resolve: () => void }; resumed: Promise<void> }) => Promise<void>,
  ) {
    const stateDir = stateDirPath();
    seedSavedPortal(stateDir);
    const ctx = makeService({ stateDir, bin: opts.bin });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const cleanup = spyOn(ctx.service as unknown as Internals, "stopLeftover").mockImplementation(async () => {
      entered.resolve();
      await release.promise;
      if (opts.failCleanup) throw new Error("fixture cleanup failure");
    });
    const resumed = ctx.service.resume(DEFAULT_SERVER);
    const settled = resumed.catch(() => undefined);
    try {
      await bounded(entered.promise, "resume entered leftover cleanup");
      await fn({ ...ctx, release, resumed });
    } finally {
      release.resolve();
      await bounded(settled, "resume cleanup settled");
      cleanup.mockRestore();
    }
  }

  async function withUnrelatedChild(
    makeCommand: (portalDir: string, identityPath: string) => string[],
    check: (ctx: { service: PortalService; pid: number; internals: Internals }) => Promise<void>,
  ) {
    const stateDir = stateDirPath();
    const portalDir = join(stateDir, "portal");
    mkdirSync(portalDir, { recursive: true, mode: 0o700 });
    const unrelated = Bun.spawn(makeCommand(portalDir, identityPathOf(stateDir)), { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    writeFileSync(statePathOf(stateDir), JSON.stringify({ enabled: true, relay: RELAY, port: 7317, pid: unrelated.pid }));
    const service = new PortalService({ stateDir, fetch: relay() });
    try {
      const reader = unrelated.stdout.getReader();
      try {
        expect(new TextDecoder().decode((await bounded(reader.read(), "unrelated process executed its script", CHILD_MS)).value)).toBe("READY\n");
      } finally { reader.releaseLock(); }
      await check({ service, pid: unrelated.pid, internals: service as unknown as Internals });
    } finally {
      if (alive(unrelated.pid)) unrelated.kill("SIGTERM");
      await bounded(unrelated.exited, "unrelated process stopped", CHILD_MS);
    }
  }

  it("opens nothing without a token, or while tailscale serve is declared the only way in", async () => {
    const { portal, service } = makeService();
    expect(service.start({ relay: RELAY, port: 7317, tokenSet: false, serveOnly: false })).toBe("token_required");
    expect(service.start({ relay: RELAY, port: 7317, tokenSet: true, serveOnly: true })).toBe("serve_only");
    expect((await service.status({ tokenSet: false, serveOnly: false })).blocked).toBe("token_required");
    expect(portal.pids()).toEqual([]);
  });

  it("does not follow redirects when checking the relay version", async () => {
    const requests: RequestInit[] = [];
    const fetch = (async (_input: string | URL | Request, init?: RequestInit) => { requests.push(init ?? {}); return Response.json({ data: { release_version: "v2.6.1" } }); }) as unknown as typeof globalThis.fetch;
    await withService({ fetch }, async ({ service }) => {
      await startRunning(service);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.redirect).toBe("error");
      service.stop();
    });
  });

  it("exposes this server in routed mode on the one relay given, without a visitor's Tailscale login or this server's secrets", async () => {
    const { stateDir, portal, service, identityPath } = makeService();
    expect(startPortal(service)).toBe("started");
    expect(await until(service, (s) => s.phase !== "starting", "Portal was ready")).toMatchObject({ phase: "running", url: ADDRESS, short_url: SHORT, relay: RELAY });
    const seen = portal.seen();
    expect(seen[0]).toBe("expose");
    expect(flagValue(seen, "--http-route")).toBe("/=7317");
    expect(flagValue(seen, "--strip-request-header")).toBe("Tailscale-User-Login");
    expect(flagValue(seen, "--relays")).toBe(RELAY);
    expect(flagValue(seen, "--identity-path")).toBe(identityPath);
    expect(seen).toContain("--discovery=false");
    expect(seen).toContain("--hide");
    expect(envOf(seen)).toBe(`token=unset identity=unset ${NO_SECRET}`);
    expect(proofOf(seen)).toBeNull();
    expect(argsOf(seen).filter((line) => line.startsWith("--auth"))).toEqual([]);
    expect(seen.filter((_arg, i) => seen[i - 1] === "--strip-request-header")).toEqual(["Tailscale-User-Login", "X-Portal-User", "X-Portal-Auth"]);

    service.stop();
    expect((await until(service, (s) => s.phase === "idle", "Portal stopped")).url).toBeNull();
    expect(alive(portal.pids()[0]!)).toBe(false);
    const { service: next } = makeService({ stateDir, portal });
    await next.resume(DEFAULT_SERVER);
    expect(await next.status(open)).toMatchObject({ phase: "idle", relay: RELAY });
    expect(portal.pids()).toHaveLength(1);
  });

  it("creates the private identity directory before spawning Portal", async () => {
    await withService({}, async ({ stateDir, service }) => {
      const portalDir = join(stateDir, "portal");
      const spawn = Bun.spawn;
      const observed = spyOn(Bun, "spawn").mockImplementation(((command: string[], options?: Parameters<typeof Bun.spawn>[1]) => {
        if (Array.isArray(command) && command[1] === "expose" && command[2] !== "--help") {
          expect(existsSync(portalDir)).toBe(true);
          expect(statSync(portalDir).mode & 0o777).toBe(0o700);
        }
        return spawn(command, options);
      }) as typeof Bun.spawn);
      try {
        await startRunning(service);
        expect(observed).toHaveBeenCalled();
        service.stop();
        await until(service, (s) => s.phase === "idle", "Portal stopped");
      } finally { observed.mockRestore(); }
    });
  });

  it("ends with its server, and comes back with the next one", async () => {
    const { stateDir, portal, service: first } = makeService();
    await startRunning(first);
    await first.shutdown();
    expect(alive(portal.pids()[0]!)).toBe(false);
    await withService({ stateDir, portal }, async ({ service: next }) => {
      await next.resume(DEFAULT_SERVER);
      expect(await until(next, (s) => s.phase !== "starting", "the next Portal was ready")).toMatchObject({ phase: "running", url: ADDRESS });
    });
  });

  it("does not restart a resumed Portal after stop while leftover cleanup is pending", async () => {
    await withHeldLeftover({}, async ({ stateDir, portal, service, release, resumed }) => {
      service.stop();
      release.resolve();
      await bounded(resumed, "resume completed after stop");
      expect((await service.status(open)).phase).toBe("idle");
      expect(portal.pids()).toEqual([]);
      expect(savedState(stateDir)).toMatchObject({ enabled: false });
    });
  });

  it("waits for leftover cleanup during shutdown and permanently prevents a later start", async () => {
    await withHeldLeftover({}, async ({ portal, service, release, resumed }) => {
      let shutdownSettled = false;
      const stopped = service.shutdown().then(() => { shutdownSettled = true; });
      await Promise.resolve();
      expect(shutdownSettled).toBe(false);
      release.resolve();
      await bounded(stopped, "shutdown waited for leftover cleanup");
      await bounded(resumed, "resume completed after shutdown");
      expect(startPortal(service)).toBe("busy");
      expect((await service.status(open)).phase).toBe("idle");
      expect(portal.pids()).toEqual([]);
    });
  });

  it("still finishes shutdown when pending leftover cleanup fails", async () => {
    await withHeldLeftover({ failCleanup: true, bin: null }, async ({ service, release, resumed }) => {
      const failed = resumed.catch((error: unknown) => error);
      const stopped = service.shutdown();
      release.resolve();
      await bounded(stopped, "shutdown settled despite cleanup failure");
      expect(await failed).toMatchObject({ message: "fixture cleanup failure" });
      expect(startPortal(service)).toBe("busy");
    });
  });

  it("rejects damaged saved state without overwriting it or assuming no tunnel exists", async () => {
    for (const contents of ["{", "null", "{}", JSON.stringify({ enabled: true, relay: RELAY, port: 7317, pid: "invalid" }), JSON.stringify({ enabled: true, relay: null, port: null, pid: null })]) {
      const stateDir = stateDirPath();
      const path = writeStateRaw(stateDir, contents);
      const { service } = makeService({ stateDir, bin: null });
      await expect(service.resume({ port: 7317, tokenSet: false, serveOnly: false })).rejects.toThrow();
      expect(() => startPortal(service)).toThrow();
      expect(readFileSync(path, "utf8")).toBe(contents);
    }
    const stateDir = stateDirPath();
    mkdirSync(statePathOf(stateDir), { recursive: true });
    await expect(makeService({ stateDir, bin: null }).service.resume(DEFAULT_SERVER)).rejects.toThrow("Could not read saved Portal state");
  });

  it.each(["version", "relay"] as const)("rechecks cancellation after awaiting the %s before examining leftovers", async (stage) => {
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const fetch = stage === "relay"
      ? (async () => { started.resolve(); await gate.promise; return Response.json({ data: { protocol_version: "10", release_version: "v2.6.1" } }); }) as unknown as typeof globalThis.fetch
      : relay();
    const { portal, service } = makeService({ fetch });
    const internals = service as unknown as Internals;
    const version = stage === "version" ? spyOn(internals, "version").mockImplementation(async () => { started.resolve(); await gate.promise; return "v2.6.1"; }) : undefined;
    const leftover = spyOn(internals, "stopLeftover").mockResolvedValue();
    try {
      startPortal(service);
      await bounded(started.promise, `${stage} check started`);
      service.stop();
      gate.resolve();
      await waitFor(() => !internals.launching, "cancelled start settled");
      expect(leftover).not.toHaveBeenCalled();
      expect(portal.pids()).toEqual([]);
    } finally { gate.resolve(); version?.mockRestore(); leftover.mockRestore(); }
  });

  it("takes over from a Portal a server killed outright left running", async () => {
    const { stateDir, portal, service: first } = makeService();
    await startRunning(first);
    await withService({ stateDir, portal }, async ({ service: next }) => {
      await next.resume(DEFAULT_SERVER);
      expect(await until(next, (s) => s.phase !== "starting", "the next Portal was ready")).toMatchObject({ phase: "running" });
      const [left, own] = portal.pids();
      expect(alive(left!)).toBe(false);
      expect(alive(own!)).toBe(true);
    });
  });

  it("stops a Portal the last server left running even when it may not open the address itself", async () => {
    const { stateDir, portal, service: first } = makeService();
    await startRunning(first);
    const { service: tokenless } = makeService({ stateDir, portal });
    await tokenless.resume({ port: 7317, tokenSet: false, serveOnly: false });
    expect(await gone(portal.pids()[0]!)).toBe(true);
    expect((await tokenless.status({ tokenSet: false, serveOnly: false })).phase).toBe("idle");
    expect(portal.pids()).toHaveLength(1);
  });

  it("leaves alone the Portal of a server on another port", async () => {
    await withService({}, async ({ stateDir, portal, service: first }) => {
      await startRunning(first);
      const { service: other } = makeService({ stateDir, portal });
      await other.resume({ port: 7318, ...open });
      expect(alive(portal.pids()[0]!)).toBe(true);
      expect((await other.status(open)).phase).toBe("idle");
      const ownerState = savedState(stateDir);
      expect(ownerState).toMatchObject({ enabled: true, port: 7317 });
      other.stop();
      expect(savedState(stateDir)).toEqual(ownerState);
      expect(alive(portal.pids()[0]!)).toBe(true);
    });
  });

  it("refuses an explicit start from another port without changing the owning Portal state", async () => {
    await withService({}, async ({ stateDir, portal, service: first }) => {
      await startRunning(first);
      const pid = portal.pids()[0]!;
      const { service: other } = makeService({ stateDir, portal });
      const response = await portalPost("start", other, { base: "http://127.0.0.1:7318/api/portal", headers: { ...OWN_HEADERS, origin: "http://127.0.0.1:7318" }, server: { port: 7318, ...open } });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: "portal_state_in_use", message: expect.stringContaining("OVIS_STATE_DIR") } });
      expect(alive(pid)).toBe(true);
      expect(readFileSync(statePathOf(stateDir), "utf8")).toContain('"port":7317');
      expect(portal.pids()).toHaveLength(1);
    });
  });

  it("does not stop an unrelated process whose argv merely mentions expose and the identity path", async () => {
    await withUnrelatedChild((_dir, idPath) => ["sh", "-c", "echo READY; while :; do sleep 0.1; done", "sh", "expose", "--identity-path", idPath], async ({ service, pid }) => {
      await service.resume({ port: 7317, tokenSet: false, serveOnly: false });
      expect(alive(pid)).toBe(true);
    });
  }, CASE_MS);

  it("does not treat an arbitrary interpreter as a Portal script", async () => {
    let scriptPath = "";
    await withUnrelatedChild((portalDir, idPath) => {
      scriptPath = join(portalDir, "portal");
      writeFileSync(scriptPath, 'process.stdout.write("READY\\n"); await new Promise(() => {});\n');
      return [process.execPath, scriptPath, "expose", "--identity-path", idPath];
    }, async ({ service, pid, internals }) => {
      expect((await internals.processArgv(pid))?.slice(1, 3)).toEqual([scriptPath, "expose"]);
      await service.resume({ port: 7317, tokenSet: false, serveOnly: false });
      expect(alive(pid)).toBe(true);
    });
  }, CASE_MS);

  it("rejects resume when a live saved PID has unreadable identity", async () => {
    const stateDir = stateDirPath();
    seedSavedPortal(stateDir);
    const { service } = makeService({ stateDir, bin: null });
    const argv = spyOn(service as unknown as Internals, "processArgv").mockResolvedValue(null);
    try {
      await expect(service.resume(DEFAULT_SERVER)).rejects.toThrow("Could not verify the identity");
      expect(argv).toHaveBeenCalledWith(process.pid, expect.any(Number));
    } finally { argv.mockRestore(); }
  });

  it("rejects resume when termination of the recorded Portal fails", async () => {
    const stateDir = stateDirPath();
    seedSavedPortal(stateDir);
    const { service, identityPath } = makeService({ stateDir, bin: null });
    const argv = spyOn(service as unknown as Internals, "processArgv").mockResolvedValue(["/usr/bin/portal", "expose", "--identity-path", identityPath]);
    const origKill = process.kill.bind(process);
    const kill = spyOn(process, "kill").mockImplementation(((pid, signal) => {
      if (pid === process.pid && signal === 0) return true;
      if (pid === process.pid && signal === "SIGTERM") throw Object.assign(new Error("permission denied"), { code: "EPERM" });
      return origKill(pid, signal);
    }) as typeof process.kill);
    try {
      await expect(service.resume(DEFAULT_SERVER)).rejects.toThrow("permission denied");
      expect(kill).toHaveBeenCalledWith(process.pid, "SIGTERM");
    } finally { kill.mockRestore(); argv.mockRestore(); }
  });

  it("waits for the recorded PID to disappear after SIGKILL", async () => {
    const stateDir = stateDirPath();
    const pid = 987654321;
    seedSavedPortal(stateDir, { pid });
    const { service, identityPath } = makeService({ stateDir, bin: null, stopGraceMs: 0 });
    const argv = spyOn(service as unknown as Internals, "processArgv").mockResolvedValue(["/usr/bin/portal", "expose", "--identity-path", identityPath]);
    const origKill = process.kill.bind(process);
    let sentSigkill = false;
    let probesAfterSigkill = 0;
    const kill = spyOn(process, "kill").mockImplementation(((target, signal) => {
      if (target !== pid) return origKill(target, signal);
      if (signal === "SIGKILL") { sentSigkill = true; return true; }
      if (signal === "SIGTERM") return true;
      if (signal === 0) {
        if (sentSigkill && ++probesAfterSigkill === 3) throw Object.assign(new Error("gone"), { code: "ESRCH" });
        return true;
      }
      return origKill(target, signal);
    }) as typeof process.kill);
    try {
      await service.resume({ port: 7317, tokenSet: false, serveOnly: false });
      expect(sentSigkill).toBe(true);
      expect(probesAfterSigkill).toBe(3);
      expect(argv).toHaveBeenCalled();
    } finally { kill.mockRestore(); argv.mockRestore(); }
  });

  it.each([
    { name: "refuses a relay older than the tunnel needs before anything runs", opts: { fetch: relay("v2.6.0") }, says: "v2.6.1", spawned: false },
    { name: "gives up on a relay that never takes the tunnel, and says what Portal said", opts: { portal: { ready: false, says: "2026-10-11T00:00:00Z WRN lease registration failed" }, readyTimeoutMs: 300 }, says: "lease registration failed", spawned: true },
    { name: "stops a Portal a relay refused for good", opts: { portal: { ready: false, says: '2026-10-11T00:00:00Z ERR relay operation failed permanently error="name taken"' } }, says: "name taken", spawned: false },
  ])("$name", async ({ opts, says, spawned }) => {
    const { portal, service } = makeService(opts);
    startPortal(service);
    const status = await until(service, (s) => s.phase !== "starting", "the start ended");
    expect(status.phase).toBe("error");
    expect(status.error).toContain(says);
    if (spawned) expect(await gone(portal.pids()[0]!)).toBe(true);
    else if (opts.fetch) expect(portal.pids()).toEqual([]);
  });

  it("offers no start without a portal recent enough, and says which", async () => {
    const { portal: old, service: outdated } = makeService({ portal: { version: "v2.5.1" } });
    expect(await outdated.status(open)).toMatchObject({ version: "v2.5.1", usable: false });
    startPortal(outdated);
    expect((await until(outdated, (s) => s.phase !== "starting", "the start ended")).error).toContain("v2.5.1");
    expect(old.pids()).toEqual([]);
    expect(await makeService({ bin: join(root, "no-such-portal") }).service.status(open)).toMatchObject({ supported: true, version: null, usable: false });
  });

  it("tells of a Portal that ended on its own again after its one restart, in its last words", async () => {
    await withObserved({ portal: { exitAfter: true, says: "2026-10-11T00:00:00Z ERR listener closed" } }, async ({ portal, service, watch }) => {
      const ended = watch.phase("error", "Portal ended twice");
      startPortal(service);
      await ended;
      const status = await service.status(open);
      expect(status.error).toContain("again after one restart (exit 3)");
      expect(status.error).toContain("listener closed");
      expect(status.url).toBeNull();
      expect(portal.pids()).toHaveLength(2);
    });
  });

  it("kills a Portal that does not stop when asked", async () => {
    const { portal, service } = makeService({ portal: { ignoreTerm: true }, stopGraceMs: 200 });
    await startRunning(service);
    service.stop();
    await until(service, (s) => s.phase === "idle", "Portal was killed");
    expect(alive(portal.pids()[0]!)).toBe(false);
  });
});

describe("who may open the address", () => {
  it("builds each sign-in's arguments, with nothing a visitor or the secret could change", () => {
    expect(authArgs(NO_PORTAL_AUTH)).toEqual(["--strip-request-header", "X-Portal-User", "--strip-request-header", "X-Portal-Auth"]);
    expect(authArgs(credential())).toEqual(["--auth=credential", "--auth-identity-headers=true"]);
    expect(authArgs(credential("Alice Smith", "-bob", "--hide"))).toEqual(["--auth=credential", "--auth-identity-headers=true", "--auth-allow=Alice Smith", "--auth-allow=-bob", "--auth-allow=--hide"]);
    expect(authArgs(SIWE_AUTH)).toEqual(["--auth=siwe", "--auth-identity-headers=true", `--auth-allow=${SIWE_AUTH.allow[0]}`]);
    expect(authArgs(OIDC)).toEqual(["--auth=oidc", "--auth-identity-headers=true", "--auth-allow=me@example.com", "--auth-allow=@example.com", "--auth-oidc-issuer=https://accounts.google.com", "--auth-oidc-client-id=client-1.apps.example"]);
    for (const auth of [credential(), SIWE_AUTH, OIDC]) expect(authArgs(auth)).not.toContain("--strip-request-header");
  });

  it("gives the OIDC client secret to an OIDC Portal's environment only, and keeps it out of its arguments, the saved state and every answer", async () => {
    await withService({}, async ({ stateDir, portal, service }) => {
      const status = await startRunning(service, OIDC);
      const seen = portal.seen();
      expect(envOf(seen)).toBe(`token=unset identity=unset secret=${SECRET} ovis=unset`);
      expect(argsOf(seen).some((arg) => arg.includes(SECRET))).toBe(false);
      for (const arg of authArgs(OIDC)) expect(seen).toContain(arg);
      expect(seen).toContain("Tailscale-User-Login");
      expect(status).toMatchObject({ oidc_secret: true, auth: OIDC });
      expect(JSON.stringify(status)).not.toContain(SECRET);
      const saved = readFileSync(statePathOf(stateDir), "utf8");
      expect(saved).not.toContain(SECRET);
      expect(JSON.parse(saved)).toMatchObject({ enabled: true, auth: OIDC });
      service.stop();
    });
  });

  it("says whether the secret is set without saying what it is", async () => {
    const { service } = makeService();
    expect((await service.status(open)).oidc_secret).toBe(true);
    delete process.env["OVIS_PORTAL_OIDC_CLIENT_SECRET"];
    expect((await service.status(open)).oidc_secret).toBe(false);
    process.env["OVIS_PORTAL_OIDC_CLIENT_SECRET"] = "  ";
    expect((await service.status(open)).oidc_secret).toBe(false);
  });

  it("offers the sign-ins whose flags the installed Portal lists, and refuses to start one it does not", async () => {
    const offered = async (portal: StandInOptions) => (await makeService({ portal }).service.status(open)).auth_methods;
    for (const [opts, expected] of [
      [{}, ["credential", "siwe", "oidc"]],
      [{ flags: SIGN_IN_FLAGS }, ["credential", "siwe"]],
      [{ flags: [...SIGN_IN_FLAGS.filter((f) => f !== PROOF_FLAG), ...OIDC_FLAGS] }, []],
      [{ flags: [PROOF_FLAG, "auth-identity-headers", "auth-allow value"] }, []],
      [{ flags: ["auth string", PROOF_FLAG, "auth-allow value"] }, []],
      [{ flags: ["auth string", "auth-allow value"] }, []],
      [{ flags: [] }, []],
      [{ version: "v2.5.1" }, []],
    ] as [StandInOptions, PortalStatus["auth_methods"]][]) expect(await offered(opts)).toEqual(expected);
    expect((await makeService({ bin: join(root, "no-such-portal") }).service.status(open)).auth_methods).toEqual([]);

    for (const [flags, auth, said] of [
      [SIGN_IN_FLAGS, OIDC, "--auth oidc"],
      [[], credential(), "--auth credential"],
      [SIGN_IN_FLAGS.filter((f) => f !== PROOF_FLAG), credential(), "--auth credential"],
    ] as const) {
      const { portal, service } = makeService({ portal: { flags: [...flags] } });
      startPortal(service, auth);
      const status = await until(service, (s) => s.phase !== "starting", "the start ended");
      expect(status).toMatchObject({ phase: "error", url: null });
      expect(status.error).toContain(said);
      expect(portal.pids()).toEqual([]);
    }
  });

  it("keeps the choice across stops and restarts", async () => {
    const { stateDir, portal, service: first } = makeService();
    await startRunning(first, credential("alice", "bob"));
    expect(argsOf(portal.seen())).toEqual(expect.arrayContaining(["--auth=credential", "--auth-identity-headers=true", "--auth-allow=alice", "--auth-allow=bob"]));
    first.stop();
    await until(first, (s) => s.phase === "idle", "Portal stopped");
    expect((await first.status(open)).auth).toEqual(credential("alice", "bob"));

    await withService({ stateDir, portal }, async ({ service: next }) => {
      expect((await next.status(open)).auth.method).toBe("none");
      await next.resume(DEFAULT_SERVER);
      expect(await next.status(open)).toMatchObject({ phase: "idle", auth: credential("alice", "bob") });
      await startRunning(next);
      expect(portal.seen().some((arg) => arg.startsWith("--auth"))).toBe(false);
      expect(savedState(stateDir)).toMatchObject({ auth: { method: "none", allow: [] } });
    });

    await startRunning(first, SIWE_AUTH);
    await first.shutdown();
    await withService({ stateDir, portal }, async ({ service: resumed }) => {
      await resumed.resume(DEFAULT_SERVER);
      await until(resumed, (s) => s.phase === "running", "the resumed Portal was ready");
      expect(argsOf(portal.seen())).toEqual(expect.arrayContaining(["--auth=siwe", `--auth-allow=${SIWE_AUTH.allow[0]}`]));
    });
  });

  it("relaunches a sign-in it served with, with the same arguments", async () => {
    await withObserved({}, async ({ portal, service, watch }) => {
      const ready = watch.ready();
      startPortal(service, OIDC);
      await ready;
      await watch.crashAndRecover();
      expect(watch.exposes).toHaveLength(2);
      expect(portal.seen()).toEqual(expect.arrayContaining(authArgs(OIDC)));
      expect(envOf(portal.seen())).toBe(`token=unset identity=unset secret=${SECRET} ovis=unset`);
    });
  });

  it("starts a sign-in only on a Portal that binds it to its hosts (v2.7.3 or later, by semver)", async () => {
    for (const [version, runs] of [
      ["v2.7.2", false], ["v2.7.3-rc.1", false], ["v2.7.3junk", false],
      ["v02.7.3", false], ["v2.07.3", false], ["v2.7.3x", false], ["v2.7.3.4", false], ["v2.7.3+foo..bar", false],
      ["v2.7.1234567890", false], ["v2.7.4-", false], ["v2.7.4-rc.01", false],
      ["v2.7.3", true], ["v2.7.4-rc.1", true], ["v2.7.3+build.5", true], ["2.8.0", true],
    ] as const) {
      await withService({ portal: { version } }, async ({ portal, service }) => {
        startPortal(service, credential());
        const status = await until(service, (s) => s.phase !== "starting", `the start on ${version} ended`);
        if (runs) expect(status.phase).toBe("running");
        else {
          expect(status).toMatchObject({ phase: "error", url: null, error: `This PC has Portal ${version}; a sign-in needs Portal v2.7.3 or later. Update Portal, or start without a sign-in.` });
          expect(portal.pids()).toEqual([]);
        }
      });
    }
  });

  it("offers no sign-in in the panel on a Portal older than v2.7.3, and the panel's start of one never runs it", async () => {
    const { portal, service } = makeService({ portal: { version: "v2.7.2" } });
    expect(await service.status(open)).toMatchObject({ version: "v2.7.2", usable: true, auth_methods: [] });
    expect((await portalPost("start", service, { body: { relay: "relay.example", auth: credential() } })).status).toBe(202);
    const status = await until(service, (s) => s.phase !== "starting", "the start ended");
    expect(status).toMatchObject({ phase: "error", url: null });
    expect(status.error).toContain("a sign-in needs Portal v2.7.3 or later");
    expect(portal.pids()).toEqual([]);
  });

  it("says it could not read the Portal version when `portal version` gives none, and not installed only when there is no Portal", async () => {
    for (const [bin, said] of [
      [standIn({ version: "devel" }).path, "Could not read the Portal version on this PC."],
      [standIn({ version: "v2.7" }).path, "Could not read the Portal version on this PC."],
      [join(root, "no-such-portal"), "Portal is not installed on this PC."],
    ] as const) {
      for (const auth of [credential(), undefined]) {
        const { service } = makeService({ bin });
        startPortal(service, auth);
        const status = await until(service, (s) => s.phase !== "starting", "the start ended");
        expect(status.phase).toBe("error");
        expect(status.error).toStartWith(said);
      }
    }
  });

  it("still starts an older Portal without a sign-in", async () => {
    await withService({ portal: { version: "v2.6.1" } }, async ({ service }) => {
      startPortal(service);
      expect((await until(service, (s) => s.phase !== "starting", "the start ended")).phase).toBe("running");
    });
  });

  it("refuses the boot's resume of a saved sign-in on an older Portal once, without trying again", async () => {
    const stateDir = stateDirPath();
    seedSavedPortal(stateDir, { auth: credential("alice") });
    await withService({ stateDir, portal: { version: "v2.7.2" } }, async ({ portal, service }) => {
      const starts = spyOn(service, "start");
      try {
        await service.resume(DEFAULT_SERVER);
        const status = await until(service, (s) => s.phase !== "starting", "the resume ended");
        expect(status.phase).toBe("error");
        expect(status.error).toContain("a sign-in needs Portal v2.7.3 or later");
        expect(starts).toHaveBeenCalledTimes(1);
        expect(portal.pids()).toEqual([]);
      } finally { starts.mockRestore(); }
    });
  });

  it("does not relaunch a sign-in on a Portal that was replaced by an older one meanwhile", async () => {
    await withObserved({}, async ({ portal, service, watch }) => {
      const ready = watch.ready();
      startPortal(service, credential());
      await ready;
      writeFileSync(portal.path, readFileSync(portal.path, "utf8").replace("echo 'v2.7.3'", "echo 'v2.7.2'"));
      const ended = watch.phase("error", "the relaunch was refused");
      process.kill(watch.exposes[0]!, "SIGUSR1");
      await ended;
      expect(watch.exposes).toHaveLength(1);
      expect((await service.status(open)).error).toContain("It was not restarted: This PC has Portal v2.7.2; a sign-in needs Portal v2.7.3 or later.");
    });
  });

  it("refuses a sign-in no request could make before anything runs", async () => {
    await withService({}, async ({ portal, service }) => {
      const start = (auth: unknown) => portalPost("start", service, { body: { relay: "relay.example", auth } });
      const refused: [unknown, keyof typeof PORTAL_AUTH_PROBLEMS][] = [
        ["credential", "invalid"], [{ method: "saml" }, "invalid"], [{ method: "credential", allow: "alice" }, "invalid"],
        [{ method: "credential", allow: ["bad\u0001name"] }, "name"], [{ method: "credential", allow: ["x".repeat(257)] }, "name"],
        [{ method: "siwe", allow: [] }, "no_wallet"], [{ method: "siwe", allow: ["0x1234"] }, "wallet"],
        [{ method: "oidc", allow: [], issuer: "https://accounts.google.com", client_id: "c" }, "no_principal"],
        [{ method: "oidc", allow: ["me"], issuer: "https://accounts.google.com", client_id: "c" }, "principal"],
        [{ method: "oidc", allow: ["me@example.com"], issuer: "http://accounts.example", client_id: "c" }, "issuer"],
        [{ method: "oidc", allow: ["me@example.com"], issuer: "https://accounts.example/?x=1", client_id: "c" }, "issuer"],
        [{ method: "oidc", allow: ["me@example.com"], issuer: "https://accounts.example", client_id: "" }, "client_id"],
      ];
      for (const [auth, problem] of refused) {
        const response = await start(auth);
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ error: { code: "invalid_portal_auth", message: PORTAL_AUTH_PROBLEMS[problem] } });
      }
      expect(portal.pids()).toEqual([]);
      expect((await service.status(open)).phase).toBe("idle");
      expect((await start(undefined)).status).toBe(202);
      await until(service, (s) => s.phase === "running", "Portal was ready");
    });
  });

  it("does not take damaged saved sign-in settings for none", async () => {
    for (const auth of [{ method: "siwe", allow: [] }, { method: "saml" }, "credential", { method: "oidc", allow: ["me@example.com"], issuer: "http://x.example", client_id: "c" }]) {
      const stateDir = stateDirPath();
      seedSavedPortal(stateDir, { auth });
      await expect(makeService({ stateDir, bin: null }).service.resume(DEFAULT_SERVER)).rejects.toThrow("Saved Portal state is invalid");
    }
  });
});

describe("the proof of a Portal with a sign-in", () => {
  const PROOF = /^[0-9a-f]{64}$/;

  it("matches only the proof itself, and a length that differs is no match rather than a throw", () => {
    const proof = "a1".repeat(32);
    expect(proofMatches(proof, proof)).toBe(true);
    for (const given of [null, "", "a", proof.slice(1), proof.slice(0, -1), `${proof}0`, `${proof}${proof}`, proof.replace(/.$/, "b"), proof.toUpperCase(), ` ${proof}`, "x".repeat(10_000)]) {
      expect(proofMatches(proof, given)).toBe(false);
    }
    for (const given of [null, "", proof]) expect(proofMatches(null, given)).toBe(false);
  });

  it("is made for a Portal with a sign-in and given to its environment alone: no argument, state, answer or log has it", async () => {
    await withService({}, async ({ stateDir, portal, service }) => {
      const logs = (["log", "info", "warn", "error"] as const).map((level) => spyOn(console, level).mockImplementation(() => undefined));
      try {
        expect(service.vouches(null)).toBe(false);
        await startRunning(service, credential());
        const proof = proofOf(portal.seen())!;
        expect(proof).toMatch(PROOF);
        expect(service.vouches(proof)).toBe(true);
        expect(service.vouches(AMBIENT_PROOF)).toBe(false);
        for (const wrong of [null, "", proof.slice(1), proof.slice(0, -1), `${proof}0`, "0".repeat(64), proof.toUpperCase()]) expect(service.vouches(wrong)).toBe(false);
        expect(argsOf(portal.seen()).some((arg) => arg.includes(proof))).toBe(false);
        expect(JSON.stringify(await service.status(open))).not.toContain(proof);
        expect(readFileSync(statePathOf(stateDir), "utf8")).not.toContain(proof);
        service.stop();
        await until(service, (s) => s.phase === "idle", "Portal stopped");
        expect(JSON.stringify(logs.flatMap((log) => log.mock.calls))).not.toContain(proof);
      } finally { for (const log of logs) log.mockRestore(); }
    });
  });

  it("is not made for a Portal without a sign-in, whatever an earlier one had", async () => {
    await withService({}, async ({ portal, service }) => {
      await startRunning(service, credential());
      const earlier = proofOf(portal.seen())!;
      service.stop();
      await until(service, (s) => s.phase === "idle", "Portal stopped");
      await startRunning(service);
      expect(proofOf(portal.seen())).toBeNull();
      for (const given of [null, "", earlier]) expect(service.vouches(given)).toBe(false);
    });
  });

  it("is a new one for each launch, and the one before stops counting", async () => {
    await withObserved({}, async ({ portal, service, watch }) => {
      const ready = watch.ready();
      startPortal(service, credential());
      await ready;
      const before = proofOf(portal.seen())!;
      expect(service.vouches(before)).toBe(true);
      await watch.crashAndRecover();
      const after = proofOf(portal.seen())!;
      expect(after).toMatch(PROOF);
      expect(after).not.toBe(before);
      expect(service.vouches(after)).toBe(true);
      expect(service.vouches(before)).toBe(false);
    });
  });

  it("stops counting with its Portal: when it is stopped, when the server shuts down, when it ends on its own, when it cannot be spawned", async () => {
    const { service: stopped } = makeService();
    const { portal: first, service: one } = makeService();
    await startRunning(one, credential());
    const stoppedProof = proofOf(first.seen())!;
    one.stop();
    expect(one.vouches(stoppedProof)).toBe(false);
    await until(one, (s) => s.phase === "idle", "Portal stopped");
    expect(stopped.vouches(stoppedProof)).toBe(false);

    const { portal: second, service: shut } = makeService();
    await startRunning(shut, credential());
    const shutProof = proofOf(second.seen())!;
    const done = shut.shutdown();
    expect(shut.vouches(shutProof)).toBe(false);
    await bounded(done, "Portal shutdown settled");

    const { portal: third, service: ended } = makeService({ portal: { exitAfter: true } });
    startPortal(ended, credential());
    await until(ended, (s) => s.phase === "error", "Portal ended");
    expect(ended.vouches(proofOf(third.seen()))).toBe(false);

    const { service: failing } = makeService();
    const spawn = Bun.spawn;
    let made: string | undefined;
    const refusing = spyOn(Bun, "spawn").mockImplementation(((command: string[], options?: Parameters<typeof Bun.spawn>[1]) => {
      if (Array.isArray(command) && command[1] === "expose" && command[2] !== "--help") {
        made = (options?.env as Record<string, string> | undefined)?.["AUTH_IDENTITY_PROOF"];
        throw new Error("fixture: cannot spawn");
      }
      return spawn(command, options);
    }) as typeof Bun.spawn);
    try {
      startPortal(failing, credential());
      expect((await until(failing, (s) => s.phase !== "starting", "the start ended")).error).toContain("fixture: cannot spawn");
      expect(made).toMatch(PROOF);
      expect(failing.vouches(made!)).toBe(false);
    } finally { refusing.mockRestore(); }
  });
});

describe("private links", () => {
  const invite = (service: PortalService | undefined, body: unknown, headers = OWN_HEADERS) => portalPost("invite", service, { body, headers });
  const withRunning = <T>(auth: PortalAuth | undefined, portalOpts: StandInOptions, fn: (ctx: ReturnType<typeof makeService>) => Promise<T>) =>
    withService({ portal: portalOpts }, async (ctx) => { await startRunning(ctx.service, auth); return fn(ctx); });

  it("issues a link for this app's own identity and address, and hands it back once", async () => {
    await withRunning(credential(), {}, async ({ portal, service, stateDir, identityPath }) => {
      const spies = [spyOn(console, "error"), spyOn(console, "log")].map((s) => s.mockImplementation(() => undefined));
      try {
        const response = await invite(service, { name: " Alice Smith ", days: 7 });
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.json()).toEqual({ redeem_url: `${ADDRESS}/_portal/auth/login#credential=${LINK}` });
        expect(portal.issued()).toEqual(["auth", "issue", new URL(ADDRESS).host, "--subject=Alice Smith", "--expires=168h", "--identity-path", identityPath]);
        for (const [days, hours] of [[1, 24], [30, 720], [90, 2160]]) {
          await invite(service, { name: "bob", days });
          expect(portal.issued()).toContain(`--expires=${hours}h`);
        }
        expect(savedState(stateDir)).toMatchObject({ invites: [{ name: "Alice Smith", role: "watch" }, { name: "bob", role: "watch" }] });
        expect(service.roleFor("Alice Smith", "credential")).toBe("watch");
        expect(JSON.stringify(await service.status(open))).not.toContain(LINK);
        expect(readFileSync(statePathOf(stateDir), "utf8")).not.toContain(LINK);
        expect(JSON.stringify(spies.flatMap((s) => s.mock.calls))).not.toContain(LINK);
        service.stop();
      } finally { for (const s of spies) s.mockRestore(); }
    });
  });

  it("loads invitation roles across restarts without treating an unknown or legacy visitor as the owner", async () => {
    const stateDir = stateDirPath("roles-");
    const state = { enabled: false, relay: RELAY, port: 7317, pid: null, auth: credential() };
    writeStateRaw(stateDir, JSON.stringify({ ...state, invites: [{ name: "alice" }, { name: "owner-link", role: "drive" }] }));
    const service = new PortalService({ stateDir });
    await service.resume(DEFAULT_SERVER);
    expect([service.roleFor("alice", "credential"), service.roleFor("unknown", "credential"), service.roleFor("owner-link", "credential"), service.roleFor("owner-link", "oidc")])
      .toEqual(["watch", "watch", "drive", "watch"]);
    writeStateRaw(stateDir, JSON.stringify(state));
    const legacy = new PortalService({ stateDir });
    await legacy.resume(DEFAULT_SERVER);
    expect(legacy.roleFor("owner-link", "credential")).toBe("watch");
    writeStateRaw(stateDir, JSON.stringify({ ...state, invites: [{ name: "alice", role: "admin" }] }));
    await expect(new PortalService({ stateDir }).resume(DEFAULT_SERVER)).rejects.toThrow();
  });

  it("issues only while Portal runs with the private-link sign-in and its address is known", async () => {
    for (const auth of [undefined, SIWE_AUTH, OIDC]) {
      await withRunning(auth, {}, async ({ portal, service }) => {
        expect(await errorCode(await invite(service, { name: "alice", days: 30 }))).toBe("portal_not_credential");
        expect(portal.issued()).toEqual([]);
      });
    }
    expect(await errorCode(await invite(makeService().service, { name: "alice", days: 30 }))).toBe("portal_not_credential");
    await withRunning(credential(), {}, async ({ service }) => {
      service.stop();
      await until(service, (s) => s.phase === "idle", "Portal stopped");
      expect(await errorCode(await invite(service, { name: "alice", days: 30 }))).toBe("portal_not_credential");
    });
    expect(await errorCode(await invite(undefined, { name: "alice", days: 30 }))).toBe("portal_unsupported");
  });

  it("issues only for a name on the list when there is one, and only in the lengths offered", async () => {
    await withRunning(credential("alice", "bob smith"), {}, async ({ portal, service }) => {
      expect((await invite(service, { name: "bob smith", days: 30 })).status).toBe(200);
      expect(portal.issued()).toContain("--subject=bob smith");
      const unlisted = await invite(service, { name: "mallory", days: 30 });
      expect(unlisted.status).toBe(400);
      expect(await errorCode(unlisted)).toBe("invite_name_not_listed");
      for (const body of [{ days: 30 }, { name: "", days: 30 }, { name: "x".repeat(257), days: 30 }, { name: "김철수", days: 30 }, { name: "alice" }, { name: "alice", days: 2 }, { name: "alice", days: "30" }, { name: "alice", days: 0 }, "alice"]) {
        const response = await invite(service, body);
        expect(response.status, JSON.stringify(body)).toBe(400);
        expect(await errorCode(response)).toBe("invalid_invite");
      }
      expect(portal.issued()).toContain("--subject=bob smith");
    });
  });

  it("refuses anything but this app's own controls before issuing", async () => {
    await withRunning(credential(), {}, async ({ portal, service }) => {
      for (const headers of [{ ...OWN_HEADERS, "x-herdr-update": "0" }, { ...OWN_HEADERS, origin: "https://evil.example" }, { ...OWN_HEADERS, "sec-fetch-site": "cross-site" }]) {
        expect(await errorCode(await invite(service, { name: "alice", days: 30 }, headers))).toBe("invalid_portal_request");
      }
      expect(portal.issued()).toEqual([]);
    });
  });

  it("tells when Portal could not issue it, without a word of the link", async () => {
    await withRunning(credential(), { issue: "fail" }, async ({ service }) => {
      const response = await invite(service, { name: "alice", days: 30 });
      expect(response.status).toBe(502);
      const body = await response.json() as { error: { code: string; message: string } };
      expect(body.error.code).toBe("portal_invite_failed");
      expect(body.error.message).toContain("exit 1");
      expect(body.error.message).toContain("load tunnel identity: no such file");
      expect(JSON.stringify(body)).not.toContain(LINK);
    });
  });
});

describe("recovering Portal", () => {
  it("recovers exactly once after a ready child exits", async () => {
    const gate = gatedRelay(2);
    try {
      await withObserved({ fetch: gate.fetch }, async ({ stateDir, identityPath, portal, service, watch }) => {
        const ready = watch.ready("the first Portal was ready");
        expect(startPortal(service)).toBe("started");
        await ready;
        const [first] = watch.exposes;
        const identity = readFileSync(identityPath, "utf8");
        const recovering = watch.phase("recovering", "the recovery began");
        process.kill(first!, "SIGUSR1");
        await recovering;
        await bounded(gate.asked.promise, "the relay was asked again");
        expect(await service.status(open)).toMatchObject({ phase: "recovering", url: null, error: null, relay: RELAY });
        expect(watch.exposes).toEqual([first!]);

        const replaced = watch.ready("the replacement was ready");
        gate.release.resolve();
        await replaced;
        const [, second] = watch.exposes;
        expect(watch.exposes).toHaveLength(2);
        expect(watch.earlierGone).toEqual([true, true]);
        expect(alive(first!)).toBe(false);
        expect(await service.status(open)).toMatchObject({ phase: "running", url: ADDRESS, relay: RELAY, error: null });
        const seen = portal.seen();
        expect([flagValue(seen, "--relays"), flagValue(seen, "--http-route"), flagValue(seen, "--identity-path")]).toEqual([RELAY, "/=7317", identityPath]);
        expect(readFileSync(identityPath, "utf8")).toBe(identity);
        expect(savedState(stateDir)).toEqual({ enabled: true, relay: RELAY, port: 7317, pid: second, auth: NO_PORTAL_AUTH });
        expect(watch.events.indexOf(`save:${second}`)).toBeGreaterThan(watch.events.indexOf(`spawn:${second}`));
        expect(watch.events.indexOf(`save:${second}`)).toBeLessThan(watch.events.indexOf(`url:${second}`));
        expect(watch.phases).toEqual(["idle", "starting", "running", "recovering", "running"]);

        const failed = watch.phase("error", "the replacement's exit was an error");
        process.kill(second!, "SIGUSR1");
        await failed;
        const status = await service.status(open);
        expect(status).toMatchObject({ phase: "error", url: null });
        expect(status.error).toContain("again after one restart (exit 3)");
        expect(watch.launches).toHaveLength(2);
        expect(watch.exposes).toHaveLength(2);
        expect(portal.pids()).toEqual(watch.exposes);
      });
    } finally { gate.release.resolve(); }
  });

  it("does not restart a child that never reached ready", async () => {
    await withObserved({ portal: { ready: false, exitAfter: true, says: "2026-10-11T00:00:00Z ERR listener closed" } }, async ({ portal, service, watch }) => {
      const failed = watch.phase("error", "the start ended");
      startPortal(service);
      await failed;
      const status = await service.status(open);
      expect(status.error).toContain("Portal stopped on its own (exit 3).");
      expect(status.error).toContain("listener closed");
      expect(status.url).toBeNull();
      expect(watch.launches).toHaveLength(1);
      expect(portal.pids()).toHaveLength(1);
    });
  });

  it("cancels recovery when stopped during relay verification", async () => {
    for (const hold of ["relay", "version", "proof"] as const) {
      for (const action of ["stop", "shutdown"] as const) {
        const gate = gatedRelay(hold === "relay" ? 2 : 0);
        const held = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        try {
          await withObserved({ fetch: gate.fetch }, async ({ stateDir, service, watch }) => {
            const { internals } = watch;
            const [origVersion, origStop] = [internals.version.bind(service), internals.stopLeftover.bind(service)];
            let [fresh, proofs] = [0, 0];
            const versionSpy = spyOn(internals, "version").mockImplementation(async (isFresh) => {
              if (isFresh && ++fresh === 2 && hold === "version") { held.resolve(); await release.promise; }
              return origVersion(isFresh);
            });
            const proofSpy = spyOn(internals, "stopLeftover").mockImplementation(async (pid) => {
              if (++proofs === 2 && hold === "proof") { held.resolve(); await release.promise; }
              return origStop(pid);
            });
            try {
              const ready = watch.ready();
              startPortal(service);
              await ready;
              const [first] = watch.exposes;
              process.kill(first!, "SIGUSR1");
              await bounded(hold === "relay" ? gate.asked.promise : held.promise, `the relaunch held at the ${hold}`);
              expect(internals.phase).toBe("recovering");
              const stopped = action === "stop" ? (service.stop(), Promise.resolve()) : service.shutdown();
              gate.release.resolve();
              release.resolve();
              await bounded(stopped, `${action} settled`);
              await bounded(watch.launches[1]!, "the cancelled relaunch settled");
              expect(watch.exposes).toEqual([first!]);
              expect(await service.status(open)).toMatchObject({ phase: "idle", url: null, error: null });
              expect(savedState(stateDir)).toEqual({ enabled: action === "shutdown", relay: RELAY, port: 7317, pid: first, auth: NO_PORTAL_AUTH });
            } finally { versionSpy.mockRestore(); proofSpy.mockRestore(); }
          });
        } finally { gate.release.resolve(); release.resolve(); }
      }
    }
  });

  it("rechecks exposure and saved identity before recovery", async () => {
    type Case = { name: string; at: "exit" | "spawn"; change: (c: { guards: typeof open; stateDir: string; identityPath: string; authorize: boolean }) => void; says: string };
    const rewrite = (stateDir: string, change: Record<string, unknown>) => writeFileSync(statePathOf(stateDir), JSON.stringify({ ...(savedState(stateDir) as object), ...change }));
    const cases: Case[] = [
      { name: "no recovery authority", at: "exit", change: (c) => { c.authorize = false; }, says: "no authority" },
      { name: "token removed", at: "exit", change: (c) => { c.guards.tokenSet = false; }, says: "OVIS_TOKEN" },
      { name: "token removed before the spawn", at: "spawn", change: (c) => { c.guards.tokenSet = false; }, says: "OVIS_TOKEN" },
      { name: "serve-only", at: "exit", change: (c) => { c.guards.serveOnly = true; }, says: "OVIS_TAILSCALE_SERVE_ONLY" },
      { name: "serve-only before the spawn", at: "spawn", change: (c) => { c.guards.serveOnly = true; }, says: "OVIS_TAILSCALE_SERVE_ONLY" },
      { name: "saved port changed", at: "exit", change: (c) => rewrite(c.stateDir, { port: 7318 }), says: "saved state changed" },
      { name: "saved relay changed before the spawn", at: "spawn", change: (c) => rewrite(c.stateDir, { relay: "https://other.example" }), says: "saved state changed" },
      { name: "saved pid taken over before the spawn", at: "spawn", change: (c) => rewrite(c.stateDir, { pid: 987654321 }), says: "saved state changed" },
      { name: "saved sign-in loosened", at: "exit", change: (c) => rewrite(c.stateDir, { auth: credential() }), says: "sign-in settings" },
      { name: "saved sign-in changed before the spawn", at: "spawn", change: (c) => rewrite(c.stateDir, { auth: credential("mallory") }), says: "sign-in settings" },
      { name: "saved sign-in removed", at: "exit", change: (c) => rewrite(c.stateDir, { auth: NO_PORTAL_AUTH }), says: "sign-in settings" },
      { name: "identity changed", at: "exit", change: (c) => writeFileSync(c.identityPath, '{"other":true}'), says: "identity file" },
      { name: "identity removed before the spawn", at: "spawn", change: (c) => rmSync(c.identityPath), says: "identity file" },
    ];
    for (const testCase of cases) {
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      try {
        await withObserved({ authorize: false }, async ({ stateDir, identityPath, service, watch }) => {
          const context = { guards: { ...open }, stateDir, identityPath, authorize: true };
          const origStop = watch.internals.stopLeftover.bind(service);
          let proofs = 0;
          const proofSpy = spyOn(watch.internals, "stopLeftover").mockImplementation(async (pid) => {
            if (++proofs === 2 && testCase.at === "spawn") { held.resolve(); await release.promise; }
            return origStop(pid);
          });
          service.authorize(() => context.authorize ? context.guards : (undefined as unknown as typeof open));
          try {
            const ready = watch.ready(`${testCase.name}: Portal was ready`);
            startPortal(service, credential("alice"));
            await ready;
            const [first] = watch.exposes;
            const failed = watch.phase("error", `${testCase.name}: the recovery was refused`);
            if (testCase.at === "exit") testCase.change(context);
            process.kill(first!, "SIGUSR1");
            if (testCase.at === "spawn") {
              await bounded(held.promise, `${testCase.name}: the relaunch reached its last wait`);
              testCase.change(context);
              release.resolve();
            }
            await failed;
            const status = await service.status(open);
            expect(status.url).toBeNull();
            expect(status.error).toContain("Portal stopped on its own (exit 3). It was not restarted:");
            expect(status.error).toContain(testCase.says);
            expect(watch.exposes).toEqual([first!]);
            expect(watch.events.filter((e) => e.startsWith("url:"))).toEqual([`url:${first}`]);
          } finally { proofSpy.mockRestore(); }
        });
      } finally { release.resolve(); }
    }
  });

  it("kills a replacement whose PID cannot be recorded", async () => {
    let refuse = false;
    await withObserved({ refuseSave: () => refuse }, async ({ stateDir, service, watch }) => {
      const ready = watch.ready();
      startPortal(service);
      await ready;
      const [first] = watch.exposes;
      refuse = true;
      const failed = watch.phase("error", "the unrecorded replacement failed");
      process.kill(first!, "SIGUSR1");
      await failed;
      const [, second] = watch.exposes;
      expect(second).toBeNumber();
      expect(alive(second!)).toBe(false);
      expect(watch.events).not.toContain(`url:${second}`);
      expect(watch.internals.child).toBeNull();
      const status = await service.status(open);
      expect(status).toMatchObject({ phase: "error", url: null });
      expect(status.error).toContain("could not record its process");
      expect(savedState(stateDir)).toEqual({ enabled: true, relay: RELAY, port: 7317, pid: first, auth: NO_PORTAL_AUTH });
      expect(watch.exposes).toHaveLength(2);
      expect(watch.launches).toHaveLength(2);
    });
  });

  it("resets recovery on an explicit new start and boot resume", async () => {
    const stateDir = stateDirPath();
    const portal = standIn();
    await withObserved({ stateDir, portal }, async ({ service, watch }) => {
      let ready = watch.ready();
      startPortal(service);
      await ready;
      await watch.crashAndRecover("the first start");
      const idle = watch.phase("idle", "Portal stopped");
      service.stop();
      await idle;
      ready = watch.ready("Portal was ready again");
      expect(startPortal(service)).toBe("started");
      await ready;
      await watch.crashAndRecover("the explicit new start");
      expect(watch.exposes).toHaveLength(4);
      expect(watch.launches).toHaveLength(4);
    });
    await withObserved({ stateDir, portal }, async ({ service: next, watch: nextWatch }) => {
      const ready = nextWatch.ready("the resumed Portal was ready");
      await next.resume(DEFAULT_SERVER);
      await ready;
      await nextWatch.crashAndRecover("the resumed Portal");
      expect(nextWatch.exposes).toHaveLength(2);
      expect(await next.status(open)).toMatchObject({ phase: "running", url: ADDRESS });
    });
    expect(portal.pids()).toHaveLength(6);
  });
});

describe("the Portal endpoint", () => {
  it("answers the status without caching, and offers nothing without the service", async () => {
    const response = await handlePortalRequest(new Request(PORTAL_URL), "/api/portal", undefined, DEFAULT_SERVER);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ supported: false });
    expect(await errorCode(await portalPost("stop", undefined))).toBe("portal_unsupported");
  });

  it("starts and stops Portal only for this app's own controls, and starts it only with a token", async () => {
    const { portal, service } = makeService();
    for (const headers of [{ ...OWN_HEADERS, "x-herdr-update": "0" }, { ...OWN_HEADERS, origin: "https://evil.example" }, { ...OWN_HEADERS, "sec-fetch-site": "cross-site" }]) {
      expect(await errorCode(await portalPost("start", service, { headers }))).toBe("invalid_portal_request");
    }
    for (const relayInput of ["http://relay.example", "relay.example,evil.example"]) {
      expect(await errorCode(await portalPost("start", service, { body: { relay: relayInput } }))).toBe("invalid_relay");
    }
    expect(await errorCode(await portalPost("start", service, { server: { ...DEFAULT_SERVER, tokenSet: false } }))).toBe("token_required");
    expect(await errorCode(await portalPost("start", service, { server: { ...DEFAULT_SERVER, serveOnly: true } }))).toBe("serve_only");
    expect(portal.pids()).toEqual([]);

    expect((await portalPost("start", service)).status).toBe(202);
    expect(await until(service, (s) => s.phase !== "starting", "Portal was ready")).toMatchObject({ phase: "running", relay: RELAY });
    expect((await portalPost("stop", service, { body: {} })).status).toBe(202);
    await until(service, (s) => s.phase === "idle", "Portal stopped");
    expect((await handlePortalRequest(new Request(PORTAL_URL, { method: "DELETE" }), "/api/portal", service, DEFAULT_SERVER)).status).toBe(405);
    expect((await portalPost("install", service)).status).toBe(405);
  });

  it("answers recovering without an address, refuses a start meanwhile and lets Stop end it", async () => {
    const gate = gatedRelay(2);
    try {
      await withObserved({ fetch: gate.fetch }, async ({ service, watch }) => {
        const status = async () => await (await handlePortalRequest(new Request(PORTAL_URL), "/api/portal", service, DEFAULT_SERVER)).json() as PortalStatus;
        const ready = watch.ready();
        expect((await portalPost("start", service)).status).toBe(202);
        await ready;
        expect(await status()).toMatchObject({ phase: "running", url: ADDRESS });
        process.kill(watch.exposes[0]!, "SIGUSR1");
        await bounded(gate.asked.promise, "the relaunch asked the relay");
        expect(await status()).toMatchObject({ phase: "recovering", url: null, error: null, relay: RELAY });
        expect(await errorCode(await portalPost("start", service))).toBe("portal_busy");
        expect((await portalPost("stop", service, { body: {} })).status).toBe(202);
        gate.release.resolve();
        await bounded(watch.launches[1]!, "the cancelled relaunch settled");
        expect(await status()).toMatchObject({ phase: "idle", url: null, error: null });
        expect(watch.exposes).toHaveLength(1);
      });
    } finally { gate.release.resolve(); }
  });
});
