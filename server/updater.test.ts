import { afterEach, beforeEach, describe, expect, it, jest, setSystemTime } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { withEnv, withTempDir } from "../shared/fs-test-helpers.ts";
import { HERDR_SOCKET_PATH } from "../shared/protocol.ts";
import { latestTag, taggedVersion, type UpdateCommand } from "../shared/update.ts";
import { releaseSupervisor as launcherSupervisor } from "./managed.ts";
import { updateStateDir } from "./update-state.ts";
import { isReleaseFolder, NOTES_FILE_LIMIT, readNotesFile, RELEASE_FOLDER_REASON, runCommand, UPDATE_CHANNEL_FILE, updateChannel, Updater, type Release } from "./updater.ts";

let directory: string, upstream: string, root: string, stateDir: string;
let updater: Updater;
let steps: Array<string | null>;
const git = (cwd: string, ...args: string[]) => runCommand(cwd, ["git", ...args]);
const liveHerdr = existsSync(process.env["HERDR_SOCKET"] || HERDR_SOCKET_PATH);

async function commit(contents: string, failBuild = false) {
  writeFileSync(join(upstream, "build-fixture.ts"), failBuild ? "throw new Error('fixture build failure');" : `await Bun.write('dist/index.html', ${JSON.stringify(contents)});`);
  await git(upstream, "add", ".");
  await git(upstream, "commit", "-qm", contents);
  return git(upstream, "rev-parse", "HEAD");
}
async function release(contents: string, tag: string, options: { failBuild?: boolean; annotated?: boolean } = {}) {
  const revision = await commit(contents, options.failBuild);
  await git(upstream, "tag", ...(options.annotated ? ["-a", "-m", tag] : []), tag);
  return revision;
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "herdr-updater-"));
  upstream = join(directory, "upstream"); root = join(directory, "checkout"); stateDir = join(directory, "state");
  mkdirSync(upstream);
  await git(upstream, "init", "-q", "-b", "main");
  await git(upstream, "config", "user.email", "test@example.invalid");
  await git(upstream, "config", "user.name", "Updater test");
  writeFileSync(join(upstream, "package.json"), JSON.stringify({ name: "updater-fixture", scripts: { typecheck: "bun --eval 'process.exit(0)'", build: "bun build-fixture.ts" } }));
  writeFileSync(join(upstream, ".gitignore"), "node_modules/\ndist/\n");
  await runCommand(upstream, [process.execPath, "install"]);
  await commit("first");
  await git(directory, "clone", "-q", upstream, root);
  steps = [];
  updater = new Updater({ root, stateDir, autoUpdate: false, activate: async (_next, persist) => persist(), publish(status) { const step = status.step ?? null; if (steps.at(-1) !== step) steps.push(step); } });
  await updater.initialize();
});
afterEach(() => { updater?.stop(); rmSync(directory, { recursive: true, force: true }); });

function bridgePort(): number {
  for (let i = 0; i < 50; i++) {
    const port = 10_000 + Math.floor(Math.random() * 10_000);
    try { Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } }).stop(true); return port; } catch { }
  }
  throw new Error("no free port for the managed bridge");
}

async function managedFixture(supervisor?: string, slowHealth = false, home?: string) {
  updater.stop();
  mkdirSync(join(upstream, "server"), { recursive: true });
  const entry = `
    process.env.OVIS_ASSETS = require("node:path").join(import.meta.dir, "..");
    const { createServer } = await import(${JSON.stringify(join(import.meta.dir, "index.ts"))});
    const { connectUpdater } = await import(${JSON.stringify(join(import.meta.dir, "update-api.ts"))});
    ${slowHealth ? `
    const serve = Bun.serve; let slow = 6;
    Bun.serve = (options) => serve({ ...options, async fetch(request, server) {
      if (new URL(request.url).pathname === "/api/health" && slow-- > 0) await Bun.sleep(1200);
      return options.fetch.call(this, request, server);
    } });` : ""}
    const server = createServer({ updates: connectUpdater() });
    process.on('SIGTERM', () => { server.stop(); setTimeout(() => process.exit(0), 50); });
    process.on('disconnect', () => { server.stop(); process.exit(0); });
  `;
  writeFileSync(join(upstream, "server/index.ts"), entry);
  if (supervisor !== undefined) writeFileSync(join(upstream, "server/supervisor.ts"), supervisor);
  await commit("managed initial");
  await git(root, "pull", "--ff-only", "--quiet");
  const port = bridgePort(), origin = `http://127.0.0.1:${port}`, headers = { authorization: "Bearer test-managed-token", "x-herdr-update": "1" }, log = join(directory, "managed.log");
  const env: Record<string, string | undefined> = { ...process.env, PORT: String(port), HOST: "127.0.0.1", OVIS_STATE_DIR: stateDir, XDG_CONFIG_HOME: join(directory, "config"), OVIS_TOKEN: "test-managed-token", OVIS_AUTO_UPDATE: "0", SUPERVISOR_MARKER: join(directory, "marker") };
  if (home !== undefined) {
    for (const name of ["OVIS_STATE_DIR", "XDG_CONFIG_HOME"]) delete env[name];
    Object.assign(env, { HOME: home, HERDR_SOCKET: process.env["HERDR_SOCKET"] });
  }
  const launch = () => {
    appendFileSync(log, `--- launch at ${new Date().toISOString()} ---\n`);
    const output = openSync(log, "a");
    try { return Bun.spawn([process.execPath, "--eval", `import {runManaged} from ${JSON.stringify(join(import.meta.dir, "managed.ts"))}; await runManaged(${JSON.stringify(root)});`], { env, stdout: output, stderr: output }); }
    finally { closeSync(output); }
  };
  const readStatus = async () => { try { return await (await fetch(`${origin}/api/updates`, { headers })).json() as typeof updater.status; } catch { return null; } };
  const until = async (check: () => Promise<boolean>) => {
    const deadline = Date.now() + 12_000;
    while (!await check()) { if (Date.now() > deadline) throw new Error(`Managed update timeout: ${JSON.stringify(await readStatus())}`); await Bun.sleep(50); }
  };
  const request = async (command: string) => {
    const offered = command === "install" ? (await readStatus())?.latest_revision : undefined;
    const response = await fetch(`${origin}/api/updates/${command}`, offered === undefined ? { method: "POST", headers } : { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ expected_revision: offered }) });
    expect(response.status).toBe(202);
  };
  const health = async () => (await (await fetch(`${origin}/api/health`)).json()) as { web_ui: { revision: string; boot_id: string } };
  const explain = async (error: unknown): Promise<never> => {
    console.error(`managed update status: ${JSON.stringify(await readStatus())}`);
    console.error(`managed process output:\n${existsSync(log) ? readFileSync(log, "utf8").slice(-8000) : "(none)"}`);
    throw error;
  };
  const checkAndInstall = async (contents: string, tag: string) => {
    const target = await release(contents, tag);
    await request("check");
    await until(async () => (await readStatus())?.available === true);
    await request("install");
    return target;
  };
  return { launch, readStatus, until, request, health, origin, explain, checkAndInstall };
}

async function withManaged(run: (f: Awaited<ReturnType<typeof managedFixture>> & { handle: ReturnType<typeof Bun.spawn>; relaunch(): Promise<void> }) => Promise<void>, ...args: Parameters<typeof managedFixture>) {
  const f = await managedFixture(...args);
  let handle = f.launch();
  try { await run({ ...f, get handle() { return handle; }, async relaunch() { handle.kill("SIGTERM"); await handle.exited; handle = f.launch(); } }); }
  catch (error) { await f.explain(error); }
  finally { handle.kill("SIGTERM"); await handle.exited; }
}

async function runStandIn<T>(script: string, record: string, env: Record<string, string | undefined>): Promise<T> {
  const child = Bun.spawn([process.execPath, script], { env: { ...process.env, HOST: "127.0.0.1", OVIS_AUTO_UPDATE: "0", ...env }, stdout: "pipe", stderr: "pipe" });
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  try {
    expect(await child.exited).toBe(0);
    if (!existsSync(record)) throw new Error(`no record was written; the stand-in printed:\n${(await output).join("\n")}`);
    return JSON.parse(readFileSync(record, "utf8")) as T;
  } finally { clearTimeout(timer); }
}

const releaseSupervisor = (broken = false) => broken ? "process.exit(3);\n" : `import { appendFileSync } from "node:fs";\nappendFileSync(process.env.SUPERVISOR_MARKER, "release\\n");\nconst { runSupervisor } = await import(${JSON.stringify(join(import.meta.dir, "supervisor.ts"))});\nawait runSupervisor(process.env.OVIS_SOURCE_ROOT);\n`;

function copySupervisor(into: string) {
  const transpiler = new Bun.Transpiler({ loader: "ts" }), repo = resolve(import.meta.dir, ".."), files = [join(import.meta.dir, "supervisor.ts")];
  for (const file of files) {
    const source = readFileSync(file, "utf8"), copy = join(into, relative(repo, file));
    mkdirSync(dirname(copy), { recursive: true }); writeFileSync(copy, source);
    for (const { path, kind } of transpiler.scanImports(source)) {
      if (kind !== "import-statement") continue;
      const imported = resolve(dirname(file), path);
      if (path.startsWith(".") && !files.includes(imported)) files.push(imported);
    }
  }
}

async function shallowPlugin(name = "plugin") {
  const plugin = join(directory, name);
  mkdirSync(plugin);
  await git(plugin, "init", "-q");
  await git(plugin, "remote", "add", "origin", `file://${upstream}`);
  await git(plugin, "fetch", "-q", "--depth", "1", "origin", "main");
  await git(plugin, "checkout", "-q", "FETCH_HEAD");
  return plugin;
}

class OfflineUnshallow extends Updater {
  fetches = 0; readonly timeouts: number[] = []; leaves: string[] = []; succeeds = false; failure = "unshallow fixture offline";
  protected async unshallowFetch(timeout: number, _run?: typeof runCommand): Promise<string> {
    this.fetches++; this.timeouts.push(timeout);
    const packDir = join(this.options.root, ".git", "objects", "pack");
    mkdirSync(packDir, { recursive: true });
    for (const name of this.leaves) { if (name.endsWith("/")) mkdirSync(join(packDir, name)); else writeFileSync(join(packDir, name), "half-written"); }
    if (this.succeeds) return "unshallow fixture done";
    throw new Error(this.failure);
  }
  realUnshallowFetch(timeout: number, run: typeof runCommand): Promise<string> { return super.unshallowFetch(timeout, run); }
}

class CancelledTagFetch extends Updater {
  fetches = 0;
  protected async tagFetch(): Promise<string> {
    this.fetches++;
    writeFileSync(join(this.options.root, ".git", "objects", "pack", `tmp_pack_${this.fetches}`), "half-written");
    return new Promise<string>((_, reject) => { this.controller.signal.addEventListener("abort", () => reject(new Error("Update cancelled")), { once: true }); });
  }
}

async function withOfflineShallow(fn: (ctx: { plugin: string; packDir: string; managed: OfflineUnshallow }) => Promise<void>, beforeInit?: (ctx: { plugin: string; packDir: string; managed: OfflineUnshallow }) => void, suffix = "") {
  if (!(await git(upstream, "tag", "--list", "v0.1.0"))) { await git(upstream, "tag", "v0.1.0", "HEAD"); await commit("unreleased"); }
  const plugin = await shallowPlugin(`plugin${suffix}`), packDir = join(plugin, ".git", "objects", "pack");
  const managed = new OfflineUnshallow({ root: plugin, stateDir: join(directory, `plugin-state${suffix}`), autoUpdate: false, pluginCheckout: true, publish() {}, activate: async (_next, persist) => persist() });
  const ctx = { plugin, packDir, managed };
  beforeInit?.(ctx);
  await managed.initialize();
  try { await fn(ctx); } finally { managed.stop(); }
}

describe("managed source updates with real Git repositories and builds", () => {
  it("enforces 10m release timeouts, 5m tagFetch timeout (#5056), timer non-user flags, and Bun typecheck", async () => {
    await release("second", "v0.2.0");
    const timers = jest.spyOn(globalThis, "setTimeout");
    const countMs = (ms: number) => timers.mock.calls.filter((c) => c[1] === ms).length;
    try {
      class Timed extends Updater {
        during: number | null = null;
        protected tagFetch(betas: string[]): Promise<string> { const b = countMs(5 * 60_000); const f = super.tagFetch(betas); this.during = countMs(5 * 60_000) - b; return f; }
      }
      const timed = new Timed({ ...updater.options, stateDir: join(directory, "timed-state") });
      try {
        await timed.initialize(); await timed.request("check");
        expect([timed.status.error, timed.status.available, timed.during, countMs(5 * 60_000)]).toEqual([null, true, 1, 1]);
      } finally { timed.stop(); }

      await updater.request("install");
      expect([updater.status.error, countMs(10 * 60_000), timers.mock.calls.some((c) => c[1] === 30_000)]).toEqual([null, 7, true]);
    } finally { timers.mockRestore(); }

    // Timer ticks run as non-user
    const flags: Array<boolean | undefined> = [];
    class Tick extends Updater { override async request(_c: UpdateCommand, byUser?: boolean) { flags.push(byUser); } }
    const tick = new Tick({ root, stateDir, autoUpdate: false, publish() {}, activate: async (_n, p) => p() });
    jest.useFakeTimers();
    try { tick.start(); jest.advanceTimersByTime(10_000 + 2 * 5 * 60_000); } finally { tick.stop(); jest.useRealTimers(); }
    expect([flags.length, flags.every((f) => !f)]).toEqual([3, true]);

    // Typecheck runs on Bun even with old node first on PATH (#596)
    mkdirSync(join(upstream, "tools"), { recursive: true });
    writeFileSync(join(upstream, "tools", "check-fixture"), "#!/usr/bin/env node\nif (typeof Bun === 'undefined') process.exit(42);\n", { mode: 0o755 });
    writeFileSync(join(upstream, "package.json"), JSON.stringify({ name: "updater-fixture", scripts: { typecheck: "./tools/check-fixture", build: "bun build-fixture.ts" } }));
    await release("third", "v0.3.0");
    const oldNode = join(directory, "old-node"); mkdirSync(oldNode);
    writeFileSync(join(oldNode, "node"), "#!/bin/sh\necho 'SyntaxError: Unexpected token ?' >&2\nexit 1\n", { mode: 0o755 });
    await withEnv({ PATH: `${oldNode}:${process.env["PATH"] ?? ""}` }, () => updater.request("install"));
    expect([updater.status.error, steps.includes("build")]).toEqual([null, true]);
  });

  it("checks, installs exact revision cleanly, and enforces symlinked/escaped state dir rules (#2029)", async () => {
    const original = await git(root, "rev-parse", "HEAD");
    writeFileSync(join(upstream, "CHANGELOG.md"), "# Changelog\n\n## [0.2.0] - 2026-10-07\n\n### Added\n- Second.\n");
    const target = await release("second", "v0.2.0");
    await updater.request("check");
    expect([updater.status.available, updater.notes, updater.status.current_revision, readdirSync(stateDir).filter((n) => n.startsWith("release-")).length, steps])
      .toEqual([true, { revision: target, releases: [{ version: "0.2.0", date: "2026-10-07", notes: "### Added\n- Second." }], omitted: 0 }, original, 0, [null]]);
    await updater.request("install");
    expect([updater.status.error, steps, updater.status.current_revision, updater.notes, readFileSync(join(updater.release!.directory, "dist/index.html"), "utf8"), await git(root, "rev-parse", "HEAD"), await git(root, "status", "--porcelain")])
      .toEqual([null, [null, "download", "dependencies", "typecheck", "build", "restart", null], target, { revision: null, releases: [], omitted: 0 }, "second", original, ""]);

    // Symlinked state dir resume + refusal of aliased/relative paths + keeping replaced release
    const linked = join(directory, "linked-state"); symlinkSync(stateDir, linked);
    const saved = JSON.parse(readFileSync(join(stateDir, "current.json"), "utf8")) as Release, relName = basename(saved.directory);
    for (const [rec, res] of [[stateDir, linked], [linked, stateDir]] as const) {
      writeFileSync(join(stateDir, "current.json"), JSON.stringify({ ...saved, directory: join(rec, relName) }));
      const r = new Updater({ ...updater.options, stateDir: res });
      expect((await r.initialize())?.directory).toBe(join(res, relName)); r.stop();
    }
    mkdirSync(join(saved.directory, "server")); writeFileSync(join(saved.directory, "server", "supervisor.ts"), "");
    const outside = join(directory, "outside"); mkdirSync(join(outside, "child"), { recursive: true });
    cpSync(saved.directory, join(outside, relName), { recursive: true });
    symlinkSync(join(outside, "child"), join(stateDir, "alias"));
    const aliased = [stateDir, "alias", "..", relName].join(sep);
    expect(await runCommand(aliased, ["pwd", "-P"])).toBe(realpathSync(join(outside, relName)));
    for (const recorded of [aliased, relative(process.cwd(), saved.directory)]) {
      writeFileSync(join(stateDir, "current.json"), JSON.stringify({ ...saved, directory: recorded }));
      const r = new Updater(updater.options);
      expect([(await r.initialize())?.directory, launcherSupervisor(root, stateDir)]).toEqual([root, null]); r.stop();
    }
    writeFileSync(join(stateDir, "current.json"), JSON.stringify(saved));
    const resumed = new Updater({ ...updater.options, stateDir: linked });
    expect([(await resumed.initialize())?.revision, launcherSupervisor(root, stateDir)]).toEqual([target, join(saved.directory, "server", "supervisor.ts")]);
    const third = await release("third", "v0.3.0");
    await resumed.request("install");
    expect([resumed.status.error, resumed.status.current_revision, existsSync(join(saved.directory, "package.json"))]).toEqual([null, third, true]);
    resumed.stop();
  });

  it("keeps offers stable across checks, drops when blocked mid-build or switching channels (#3325)", async () => {
    const target = await release("second", "v0.2.0");
    const pub: Array<{ phase: string; available: boolean }> = [];
    const watched = new Updater({ ...updater.options, publish(s) { pub.push({ phase: s.phase, available: s.available }); } });
    await watched.initialize(); await watched.request("check");
    expect(watched.status).toMatchObject({ available: true, latest_revision: target });
    pub.length = 0; await watched.request("check");
    expect([pub[0], pub.filter((s) => !s.available)]).toEqual([{ phase: "checking", available: true }, []]);
    await git(root, "remote", "set-url", "origin", join(directory, "missing")); await watched.request("check");
    expect(watched.status).toMatchObject({ phase: "error", available: false });
    await git(root, "remote", "set-url", "origin", upstream); await watched.request("check");
    expect(watched.status).toMatchObject({ phase: "idle", available: true });
    watched.stop();

    const building = new Updater({ ...updater.options, publish(s) { if (s.step === "build" && !existsSync(join(root, "local-change.txt"))) writeFileSync(join(root, "local-change.txt"), "x"); } });
    await building.initialize(); await building.request("install");
    expect([building.status.phase, building.status.blocked_reason?.includes("local changes"), building.status.available]).toEqual(["error", true, false]);
    building.stop();
    rmSync(join(root, "local-change.txt"));

    // Channel switch never flashes previous channel's offer
    const appState = join(directory, "app-state"); mkdirSync(appState); writeFileSync(join(appState, UPDATE_CHANNEL_FILE), "beta\n");
    const chPub: Array<{ channel: string | undefined; available: boolean }> = [];
    const switched = new Updater({ root, stateDir, autoUpdate: false, activate: async (_n, p) => p(), publish(s) { chPub.push({ channel: s.channel, available: s.available }); }, channel: () => updateChannel({}, appState) });
    await switched.initialize(); await release("beta", "beta/v0.2.1-beta.1"); await switched.request("check");
    expect(switched.status).toMatchObject({ channel: "beta", available: true });
    writeFileSync(join(appState, UPDATE_CHANNEL_FILE), "stable\n");
    chPub.length = 0; await switched.request("check");
    // Only v0.2.0 is on stable, so drop beta offer before check completes; verify clean switch with no beta-only offer
    const onlyBeta = new Updater({ root, stateDir: join(directory, "ch-state"), autoUpdate: false, activate: async (_n, p) => p(), publish() {}, channel: () => updateChannel({}, appState) });
    await onlyBeta.initialize();
    writeFileSync(join(appState, UPDATE_CHANNEL_FILE), "beta\n"); await onlyBeta.request("install");
    await release("beta2", "beta/v0.2.1-beta.2"); await onlyBeta.request("check");
    expect(onlyBeta.status).toMatchObject({ channel: "beta", available: true });
    const switchSeen: Array<{ channel: string | undefined; available: boolean }> = [];
    onlyBeta.options.publish = (s) => { switchSeen.push({ channel: s.channel, available: s.available }); };
    writeFileSync(join(appState, UPDATE_CHANNEL_FILE), "stable\n");
    await onlyBeta.request("check");
    expect(switchSeen.filter((s) => s.channel === "stable" && s.available)).toEqual([]);
    switched.stop(); onlyBeta.stop();
  });

  it("reads changelogs, release summaries, installed history, legacy inference, and oversized notes caps", async () => {
    const manifest = JSON.parse(readFileSync(join(upstream, "package.json"), "utf8")) as Record<string, unknown>;
    const cut = (version: string, sections: string[], summaries: Record<string, Record<string, Record<string, string[]>>> | null = null) => {
      writeFileSync(join(upstream, "package.json"), JSON.stringify({ ...manifest, version }));
      writeFileSync(join(upstream, "CHANGELOG.md"), `# Changelog\n\n${sections.map((v) => `## [${v}] - 2026-10-07\n\n### Added\n- Release ${v}.\n`).join("\n")}`);
      if (summaries) writeFileSync(join(upstream, "release-summaries.json"), JSON.stringify(summaries));
      else rmSync(join(upstream, "release-summaries.json"), { force: true });
    };
    cut("0.1.0", ["0.1.0"]); await commit("versioned"); await git(root, "pull", "--ff-only", "--quiet");
    let offered: unknown = null, told: unknown = null;
    const versioned = new Updater({ ...updater.options, publish(s) { if (s.available) offered = versioned.notes; if (s.current_version === "0.2.0" && told === null) told = versioned.installed; } });
    await versioned.initialize();
    const none = { revision: await git(root, "rev-parse", "HEAD"), version: null, previous_version: null, installed_at: null, releases: [], omitted: 0 };
    expect([versioned.status.current_version, versioned.installed]).toEqual(["0.1.0", none]);

    const summary = { en: { new: ["A second release."], fixed: ["The first one."] }, ko: { new: ["두 번째 릴리스."], fixed: ["첫 번째 릴리스."] } };
    cut("0.2.0", ["0.2.0", "0.1.0"], { "0.2.0": summary, "0.1.0": { en: { new: ["The first."] } } });
    const second = await release("second", "v0.2.0");
    await versioned.request("check");
    const brought = [{ version: "0.2.0", date: "2026-10-07", notes: "### Added\n- Release 0.2.0.", summary }];
    expect([versioned.notes, offered, versioned.installed]).toEqual([{ revision: second, releases: brought, omitted: 0 }, { revision: second, releases: brought, omitted: 0 }, none]);

    const before = Date.now();
    await versioned.request("install");
    expect([versioned.status.error, Date.parse(versioned.installed.installed_at!) >= before, told]).toEqual([null, true, versioned.installed]);
    expect(versioned.installed).toMatchObject({ revision: second, version: "0.2.0", previous_version: "0.1.0", releases: brought, omitted: 0 });
    const resumed = new Updater({ ...versioned.options, publish() {} }); await resumed.initialize();
    expect(resumed.installed).toEqual(versioned.installed);

    // Multi-release notes + stray release dir ignored + unreleased changelog ignored
    const stray = join(stateDir, "release-stray"); mkdirSync(stray); writeFileSync(join(stray, "package.json"), JSON.stringify({ version: "0.2.5" }));
    cut("0.3.0", ["0.3.0", "0.2.0", "0.1.0"]);
    const third = await release("third", "v0.3.0");
    writeFileSync(join(upstream, "CHANGELOG.md"), "# Changelog\n\n## [Unreleased]\n- Later.\n\n## [0.4.0] - 2026-10-07\n\n### Added\n- Release 0.4.0.\n");
    await commit("unreleased work");
    await resumed.request("install");
    expect(resumed.installed).toMatchObject({ revision: third, version: "0.3.0", previous_version: "0.2.0", releases: [{ version: "0.3.0", date: "2026-10-07", notes: "### Added\n- Release 0.3.0." }], omitted: 0 });
    const later = new Updater({ ...versioned.options, publish() {} }); await later.initialize();
    expect(later.installed).toEqual(resumed.installed);

    // Legacy current.json without previous_version/installed_at infers both, and oversized summary/changelog fall back safely
    const record = join(stateDir, "current.json");
    const { previous_version: _p, installed_at: _a, ...legacy } = JSON.parse(readFileSync(record, "utf8")) as Record<string, unknown>;
    writeFileSync(record, JSON.stringify(legacy));
    const inferred = new Updater({ ...versioned.options, publish() {} }); await inferred.initialize();
    expect([inferred.installed.version, inferred.installed.previous_version, Number.isFinite(Date.parse(inferred.installed.installed_at!))]).toEqual(["0.3.0", "0.2.0", true]);
    writeFileSync(join(inferred.release!.directory, "release-summaries.json"), JSON.stringify({ "0.3.0": { en: { new: ["x".repeat(2_100_000)] } } }));
    const unsummarized = new Updater({ ...versioned.options, publish() {} }); await unsummarized.initialize();
    expect(unsummarized.installed.releases).toEqual([{ version: "0.3.0", date: "2026-10-07", notes: "### Added\n- Release 0.3.0." }]);
    writeFileSync(join(inferred.release!.directory, "CHANGELOG.md"), `## [0.3.0]\n${"- x\n".repeat(600_000)}`);
    const untold = new Updater({ ...versioned.options, publish() {} }); await untold.initialize();
    expect(untold.installed).toMatchObject({ version: "0.3.0", previous_version: "0.2.0", releases: [], omitted: 0 });

    // Removed CHANGELOG.md produces empty releases cleanly
    await git(upstream, "rm", "-q", "CHANGELOG.md");
    const fourth = await release("fourth", "v0.4.0");
    await resumed.request("check");
    expect([resumed.status.error, resumed.status.latest_version, resumed.notes]).toEqual([null, "0.4.0", { revision: fourth, releases: [], omitted: 0 }]);
    for (const u of [versioned, resumed, later, inferred, unsummarized, untold]) u.stop();
  });

  it("refuses dirty/detached/diverged checkouts, release-folder launches (#1373), and supports shallow plugin checkouts", async () => {
    await commit("second");
    writeFileSync(join(root, "user-draft.txt"), "preserve");
    await updater.request("install");
    expect([updater.status.blocked_reason?.includes("local changes"), readFileSync(join(root, "user-draft.txt"), "utf8")]).toEqual([true, "preserve"]);
    rmSync(join(root, "user-draft.txt"));
    await git(root, "checkout", "--detach", "--quiet");
    await updater.request("install");
    expect(updater.status.blocked_reason).toContain("main");
    await git(root, "checkout", "main", "--quiet");

    // Release folder detection (#1373)
    const installed = join(updateStateDir(root, 7317, join(directory, "app-state")), "release-AbC123");
    mkdirSync(installed, { recursive: true });
    await git(installed, "clone", "-q", root, "."); await git(installed, "checkout", "-q", "--detach");
    expect([isReleaseFolder(installed), isReleaseFolder(root), isReleaseFolder(join(directory, "updates", "not-a-hash", "release-AbC123"))]).toEqual([true, false, false]);
    for (const pluginCheckout of [false, true]) {
      const launched = new Updater({ root: installed, stateDir: join(directory, "release-state"), autoUpdate: false, pluginCheckout, publish() {}, activate: async (_n, p) => p() });
      await launched.initialize(); expect(launched.status.blocked_reason).toBe(RELEASE_FOLDER_REASON);
      await launched.request("check"); expect(launched.status.blocked_reason).toBe(RELEASE_FOLDER_REASON);
      launched.stop();
    }

    // Shallow plugin checkout (ahead of release, update, restart, dirty/branched fallback)
    await git(upstream, "tag", "v0.1.0", "HEAD"); await commit("unreleased");
    const plugin = await shallowPlugin(), original = await git(plugin, "rev-parse", "HEAD"), pluginState = join(directory, "plugin-state");
    const make = (pluginCheckout: boolean) => new Updater({ root: plugin, stateDir: pluginState, autoUpdate: false, pluginCheckout, publish() {}, activate: async (_n, p) => p() });
    const outside = make(false); await outside.initialize(); expect(outside.status.blocked_reason).toContain("main"); outside.stop();
    const managed = make(true); await managed.initialize(); await managed.request("check");
    expect([managed.status.error, managed.status.blocked_reason, managed.status.latest_version, managed.status.available]).toEqual([null, null, "0.1.0", false]);
    const target = await release("third", "v0.2.0");
    await managed.request("check"); expect(managed.status.available).toBe(true);
    await managed.request("install");
    expect([managed.status.error, managed.status.current_revision, readFileSync(join(managed.release!.directory, "dist/index.html"), "utf8"), await git(plugin, "rev-parse", "HEAD"), await git(plugin, "status", "--porcelain")])
      .toEqual([null, target, "third", original, ""]);
    managed.stop();
    const restarted = make(false); expect((await restarted.initialize())?.revision).toBe(target); expect(restarted.status.blocked_reason).toContain("main"); restarted.stop();
    writeFileSync(join(plugin, "user-draft.txt"), "preserve");
    const edited = make(false); expect((await edited.initialize())?.directory).toBe(plugin); edited.stop();
    rmSync(join(plugin, "user-draft.txt")); await git(plugin, "checkout", "-q", "-b", "feature");
    const branched = make(false); expect((await branched.initialize())?.directory).toBe(plugin); branched.stop();

    // Diverged/orphan upstream
    await git(upstream, "checkout", "--orphan", "replacement", "--quiet"); await release("unrelated", "v9.0.0"); await git(upstream, "branch", "-M", "main");
    await updater.request("install");
    expect([updater.status.available, updater.status.blocked_reason?.includes("release history")]).toEqual([false, true]);
  });

  it("filters tags by channel, stamps beta build.json version, and parses channels/notes files", async () => {
    await commit("untagged work on main");
    await git(upstream, "tag", "remote-v9"); await git(upstream, "tag", "v1.0.0-rc1");
    await release("beta-early", "beta/v0.1.5-beta.3"); await git(upstream, "tag", "v0.3.0-beta.1");
    await updater.request("check");
    expect([updater.status.channel, updater.status.error, updater.status.available, updater.status.latest_version, await git(root, "for-each-ref", "refs/tags/beta/"), await git(root, "tag", "--list", "v0.3.0-beta.1")])
      .toEqual(["stable", null, false, null, "", "v0.3.0-beta.1"]);

    const v010 = await release("released", "v0.10.0", { annotated: true });
    await release("older", "v0.9.0"); await git(upstream, "reset", "-q", "--hard", v010);
    await updater.request("check");
    expect([updater.status.latest_version, updater.status.latest_revision, updater.status.available]).toEqual(["0.10.0", v010, true]);
    await updater.request("install");
    expect([updater.status.error, updater.status.current_revision]).toEqual([null, v010]);

    // Beta channel installs beta ten (with dist/build.json version stamp) then advances to stable
    const appState = join(directory, "app-state"); mkdirSync(appState);
    const beta = new Updater({ root, stateDir: join(directory, "beta-state"), autoUpdate: false, activate: async (_n, p) => p(), publish() {}, channel: () => updateChannel({}, appState) });
    await beta.initialize();
    await release("beta nine", "beta/v0.11.0-beta.9"); await release("rc", "v0.11.0-rc.1");
    writeFileSync(join(upstream, "build-fixture.ts"), `import { taggedVersion } from ${JSON.stringify(join(import.meta.dir, "..", "shared", "update.ts"))};\nconst tags = Bun.spawnSync(["git", "tag", "--points-at", "HEAD"]).stdout.toString().split("\\n");\nawait Bun.write("dist/build.json", JSON.stringify({ version: taggedVersion(tags) }));`);
    await git(upstream, "commit", "-qam", "beta ten"); await git(upstream, "tag", "beta/v0.11.0-beta.10");
    const newest = await git(upstream, "rev-parse", "HEAD");
    await beta.request("check");
    expect([beta.status.channel, beta.status.latest_version]).toEqual(["stable", "0.10.0"]);
    writeFileSync(join(appState, UPDATE_CHANNEL_FILE), "beta\n");
    await beta.request("install");
    expect([beta.status.error, beta.status.channel, beta.status.current_revision, beta.status.current_version]).toEqual([null, "beta", newest, "0.11.0-beta.10"]);
    const resumed = new Updater({ ...beta.options, publish() {} }); await resumed.initialize();
    expect(resumed.status.current_version).toBe("0.11.0-beta.10"); resumed.stop();
    const stable = await release("release", "v0.11.0");
    await beta.request("check");
    expect([beta.status.latest_version, beta.status.latest_revision, beta.status.available]).toEqual(["0.11.0", stable, true]);
    beta.stop();

    // Pure channel/tag/notes helpers
    const tags = ["v0.4.22", "beta/v0.4.23-beta.9", "beta/v0.4.23-beta.10", "v0.4.24-beta.1", "remote-v9", "v1.0.0-rc1", ""];
    expect([
      latestTag(tags, "stable"), latestTag(tags, "beta"), latestTag([...tags, "v0.4.23"], "beta"), latestTag(["beta/v0.4.23-beta.2"], "stable"),
      taggedVersion(["beta/v0.4.23-beta.2", "remote-v9", ""]), taggedVersion(["v0.4.23", "beta/v0.4.23-beta.2"]), taggedVersion(["remote-v9", ""]),
    ]).toEqual(["v0.4.22", "beta/v0.4.23-beta.10", "v0.4.23", undefined, "0.4.23-beta.2", "0.4.23", null]);
    withTempDir("ovis-channel-", (dir) => {
      expect(updateChannel({}, dir)).toBe("stable");
      writeFileSync(join(dir, UPDATE_CHANNEL_FILE), " Beta\n");
      expect([updateChannel({}, dir), updateChannel({ OVIS_UPDATE_CHANNEL: "stable" }, dir)]).toEqual(["beta", "stable"]);
      writeFileSync(join(dir, UPDATE_CHANNEL_FILE), "nightly");
      expect([updateChannel({}, dir), updateChannel({ OVIS_UPDATE_CHANNEL: "beta" }, dir)]).toEqual(["stable", "beta"]);
    });
    withTempDir("herdr-notes-file-", (dir) => {
      writeFileSync(join(dir, "small.md"), "## [0.1.0]\n- one\n");
      expect(readNotesFile(join(dir, "small.md"))).toBe("## [0.1.0]\n- one\n");
      writeFileSync(join(dir, "large.md"), Buffer.alloc(NOTES_FILE_LIMIT + 1, 0x78));
      expect(() => readNotesFile(join(dir, "large.md"))).toThrow(/not notes|too large/);
      symlinkSync(join(dir, "small.md"), join(dir, "link.md"));
      expect(() => readNotesFile(join(dir, "link.md"))).toThrow();
      if (spawnSync("mkfifo", [join(dir, "fifo.md")]).status === 0) expect(() => readNotesFile(join(dir, "fifo.md"))).toThrow(/not notes/);
      expect(() => readNotesFile(join(dir, "missing.md"))).toThrow();
    });
  });

  it("backs off failed unshallow fetches, honors user retries and 6h expiry, and sweeps tmp_pack_* safely (#1252)", async () => {
    await withOfflineShallow(async ({ managed }) => {
      await managed.request("check");
      expect([managed.fetches, managed.timeouts, managed.status.phase, managed.status.blocked_reason]).toEqual([1, [10 * 60_000], "error", null]);
      await managed.request("check");
      expect([managed.fetches, managed.status.error?.includes("not fully fetched")]).toEqual([1, true]);
      // User request bypasses backoff, then timer is held off again
      await managed.request("check", true);
      expect([managed.fetches, managed.status.error?.includes("unshallow fixture offline")]).toEqual([2, true]);
      await managed.request("check");
      expect([managed.fetches, managed.status.error?.includes("not fully fetched")]).toEqual([2, true]);
      // After 6h backoff expires, timer retries
      const start = Date.now();
      try { setSystemTime(start + 6 * 60 * 60_000 + 1_000); await managed.request("check"); } finally { setSystemTime(); }
      expect(managed.fetches).toBe(3);
      // realUnshallowFetch passes 10m timeout
      const runs: Array<{ argv: string[]; timeout?: number }> = [];
      await managed.realUnshallowFetch(10 * 60_000, (_cwd, argv, _s, timeout) => { runs.push({ argv, timeout }); return Promise.resolve("ok"); });
      expect(runs).toEqual([{ argv: ["git", "fetch", "--no-tags", "--unshallow", "origin"], timeout: 10 * 60_000 }]);
    }, undefined, "-backoff");

    // Cancelled tag fetch removes its own tmp_pack_*
    const own = join(directory, "tag-fetch-checkout"); await git(directory, "clone", "-q", upstream, own);
    const tagManaged = new CancelledTagFetch({ root: own, stateDir: join(directory, "tag-fetch-state"), autoUpdate: false, publish() {}, activate: async (_n, p) => p() });
    await tagManaged.initialize();
    const tagPackDir = join(own, ".git", "objects", "pack"), checking = tagManaged.request("check"), leftover = join(tagPackDir, "tmp_pack_1");
    const deadline = Date.now() + 10_000;
    while (!existsSync(leftover)) { if (Date.now() > deadline) throw new Error("the tag fetch never wrote its tmp_pack_*"); await Bun.sleep(25); }
    tagManaged.controller.abort(); await checking;
    expect([tagManaged.fetches, tagManaged.status.error?.includes("Update cancelled"), readdirSync(tagPackDir).filter((n) => n.startsWith("tmp_pack_")).length]).toEqual([1, true, 0]);
    tagManaged.stop();

    // tmp_pack_* cleanup scenarios across failed, pre-existing, stale, locked, non-tmp, successful, and unremovable
    await withOfflineShallow(async ({ packDir, managed }) => {
      const kept = readdirSync(packDir);
      await managed.request("check");
      const files = readdirSync(packDir);
      expect([managed.status.phase, managed.status.error?.includes("unshallow fixture offline"), files.includes("tmp_pack_old"), files.includes("tmp_pack_new"), files.includes("pack-while-fetching.pack"), kept.every((n) => files.includes(n))])
        .toEqual(["error", true, true, false, true, true]);
    }, ({ packDir, managed }) => {
      writeFileSync(join(packDir, "tmp_pack_old"), "earlier");
      managed.leaves = ["tmp_pack_new", "pack-while-fetching.pack"];
    }, "-fail");

    await withOfflineShallow(async ({ packDir, managed }) => {
      await managed.request("check");
      const files = readdirSync(packDir);
      expect([managed.status.error, files.includes("tmp_pack_stale"), files.includes("tmp_pack_fresh"), files.includes("tmp_pack_new")]).toEqual([null, false, true, true]);
    }, ({ packDir, managed }) => {
      const stale = join(packDir, "tmp_pack_stale"); writeFileSync(stale, "leaked");
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000); utimesSync(stale, twoHoursAgo, twoHoursAgo);
      writeFileSync(join(packDir, "tmp_pack_fresh"), "fresh");
      managed.leaves = ["tmp_pack_new"]; managed.succeeds = true;
    }, "-ok");

    await withOfflineShallow(async ({ packDir, managed }) => {
      await managed.request("check");
      expect([managed.status.error?.includes("File exists"), readdirSync(packDir).includes("tmp_pack_other_git")]).toEqual([true, true]);
      managed.failure = "git fetch --no-tags failed: error: cannot lock ref 'refs/tags/v0.1.0': is at 1 but expected 2";
      managed.leaves = ["tmp_pack_other_ref"];
      await managed.request("check", true);
      expect([managed.fetches, readdirSync(packDir).includes("tmp_pack_other_ref")]).toEqual([2, true]);
    }, ({ plugin, managed }) => {
      managed.leaves = ["tmp_pack_other_git"];
      managed.failure = `git fetch --no-tags failed: fatal: Unable to create '${plugin}/.git/shallow.lock': File exists.`;
    }, "-lock");

    await withOfflineShallow(async ({ managed }) => {
      await managed.request("check");
      expect([managed.status.phase, managed.status.error?.includes("unshallow fixture offline")]).toEqual(["error", true]);
    }, ({ managed }) => { managed.leaves = ["tmp_pack_new/"]; }, "-dir");
  });

  it("handles build/startup failures, auto-update coalescing, failed-auto persistence, revision pinning, and moved offers", async () => {
    const original = updater.release;
    await release("broken build", "v0.2.0", { failBuild: true });
    await updater.request("install");
    expect([updater.status.phase, updater.status.error?.includes("fixture build failure"), steps, updater.release, readdirSync(stateDir).filter((n) => n.startsWith("release-")).length])
      .toEqual(["error", true, [null, "download", "dependencies", "typecheck", "build", null], original, 0]);

    // Startup failure does not persist current.json, and auto-update does not retry failed release even across restart
    let attempts = 0;
    updater.options.autoUpdate = true;
    updater.options.activate = async () => { attempts++; throw new Error("health check failed; previous restored"); };
    await release("bad startup", "v0.3.0");
    await updater.request("check");
    expect([updater.release, updater.status.error?.includes("health check failed"), readdirSync(stateDir).includes("current.json"), attempts]).toEqual([original, true, false, 1]);
    await updater.request("check");
    expect([attempts, updater.status.error?.includes("previously failed")]).toEqual([1, true]);
    const resumed = new Updater(updater.options); await resumed.initialize();
    await resumed.request("check"); expect(attempts).toBe(1);
    await resumed.request("install"); expect(attempts).toBe(2);
    resumed.stop();

    // Auto-update coalescing & revision pinning
    let activations = 0;
    updater.options.activate = async (_r: Release, persist) => { activations++; persist(); };
    const autoTarget = await release("automatic", "v0.4.0");
    await Promise.all([updater.request("check"), updater.request("install"), updater.request("check")]);
    expect([activations, updater.status.current_revision]).toEqual([1, autoTarget]);
    updater.options.autoUpdate = false;
    const pinTarget = await release("accepted", "v0.5.0");
    await updater.request("check"); expect(updater.status.latest_revision).toBe(pinTarget);
    await updater.request("install", true, pinTarget);
    expect(updater.status).toMatchObject({ phase: "idle", error: null, error_code: null, current_revision: pinTarget });
    expect(await git(updater.release!.directory, "rev-parse", "HEAD")).toBe(pinTarget);

    // Never stages a moved offer
    const offered = await release("offered", "v0.6.0");
    let movedActs = 0;
    const reached = Promise.withResolvers<void>(), go = Promise.withResolvers<void>();
    class PausedDiscover extends Updater {
      protected async tagFetch(betas: string[]): Promise<string> { reached.resolve(); await go.promise; return super.tagFetch(betas); }
    }
    const published: Array<typeof updater.status> = [];
    const paused = new PausedDiscover({ root, stateDir: join(directory, "paused-state"), autoUpdate: false, publish(s) { published.push(s); }, activate: async (_n, p) => { movedActs++; p(); } });
    await paused.initialize();
    const installing = paused.request("install", true, offered);
    await reached.promise;
    const newer = await release("newer", "v0.7.0");
    go.resolve(); await installing;
    expect(paused.status).toMatchObject({ phase: "error", error_code: "update_offer_changed", latest_revision: newer, latest_version: "0.7.0", available: true });
    expect([paused.notes.revision, published.some((s) => s.phase === "building" || s.step), movedActs, paused.status.current_revision, readdirSync(join(directory, "paused-state")).filter((n) => n.startsWith("release-") || n === "failed.json")])
      .toEqual([newer, false, 0, await git(root, "rev-parse", "HEAD"), []]);
    const after = published.length; await Promise.resolve(); expect(published.length).toBe(after);
    await paused.request("check", true);
    expect(paused.status).toMatchObject({ phase: "idle", error: null, error_code: null, latest_revision: newer });
    paused.stop();
  });

  it("cancels an install during build, check, or in-flight tagFetch without marking it failed", async () => {
    const running = updater.status.current_revision;
    writeFileSync(join(upstream, "build-fixture.ts"), "await new Promise(() => {});");
    await git(upstream, "add", "."); await git(upstream, "commit", "-qm", "slow build"); await git(upstream, "tag", "v9.0.0");
    const offered = await git(upstream, "rev-parse", "HEAD");
    const building = Promise.withResolvers<void>();
    const watched = new Updater({ ...updater.options, publish(s) { if (s.step === "build") building.resolve(); } });
    await watched.initialize();
    try {
      expect(watched.cancel("11111111-2222-4333-8444-555555555555")).toBe(false);
      const install = watched.request("install", true, undefined, "11111111-2222-4333-8444-555555555555");
      await building.promise;
      expect([watched.cancel("99999999-2222-4333-8444-555555555555"), watched.cancel("11111111-2222-4333-8444-555555555555")]).toEqual([false, true]);
      await install;
      expect(watched.status).toMatchObject({ phase: "error", error_code: "update_cancelled", current_revision: running, available: true, install_cancellable: true });
      expect(existsSync(join(stateDir, "failed.json"))).toBe(false);
      (watched.options as { autoUpdate: boolean }).autoUpdate = true;
      await watched.request("check");
      expect([watched.status.phase, watched.status.current_revision]).toEqual(["idle", running]);
    } finally { watched.stop(); }

    // Cancel during checking before build
    const seen: Array<string | null> = [];
    let asked = false;
    const checkCancel: Updater = new Updater({ ...updater.options, publish(s) { seen.push(s.step ?? null); if (s.phase === "checking" && !asked) asked = checkCancel.cancel("11111111-2222-4333-8444-555555555555"); } });
    await checkCancel.initialize();
    try {
      await checkCancel.request("install", true, undefined, "11111111-2222-4333-8444-555555555555");
      expect([asked, seen.includes("build")]).toEqual([true, false]);
      expect(checkCancel.status).toMatchObject({ phase: "error", error_code: "update_cancelled", available: true });
    } finally { checkCancel.stop(); }

    // Cancel while tagFetch is stalled in flight
    const stalled = join(directory, "stalled-git"); mkdirSync(stalled);
    writeFileSync(join(stalled, "git"), `#!/bin/sh\ncase "$*" in *refs/tags/v*) exec sleep 600;; esac\nexec ${Bun.which("git")} "$@"\n`, { mode: 0o755 });
    const fetching = Promise.withResolvers<void>();
    class Watched extends Updater { protected tagFetch(betas: string[]): Promise<string> { const f = super.tagFetch(betas); fetching.resolve(); return f; } }
    const stalledUpdater = new Watched({ ...updater.options, stateDir: join(directory, "cancel-state") });
    await withEnv({ PATH: `${stalled}:${process.env["PATH"] ?? ""}` }, async () => {
      try {
        await stalledUpdater.initialize();
        const installing = stalledUpdater.request("install", true, offered, "install-1");
        await fetching.promise;
        expect(stalledUpdater.cancel("install-1")).toBe(true);
        await installing;
        expect(stalledUpdater.status).toMatchObject({ phase: "error", error_code: "update_cancelled" });
      } finally { stalledUpdater.stop(); }
    });
  });

  it("marks the bridge's update commands as the user's own, and hands an install its revision", async () => {
    const sRoot = mkdtempSync(join(directory, "supervisor-root-")), sState = mkdtempSync(join(directory, "supervisor-state-"));
    const record = join(directory, "supervisor-record.json"), script = join(directory, "supervisor-stand-in.ts"), offered = "a".repeat(40);
    writeFileSync(script, `
      import { mock } from "bun:test";
      import { writeFileSync } from "node:fs";
      const supervisor = ${JSON.stringify(join(import.meta.dir, "supervisor.ts"))}, updater = ${JSON.stringify(join(import.meta.dir, "updater.ts"))}, root = ${JSON.stringify(sRoot)}, record = ${JSON.stringify(record)};
      const calls: Array<[string, boolean | null, string | null]> = [], sent: unknown[] = [];
      let recorded = () => {}; const onInstall = new Promise<void>((r) => { recorded = r; });
      const { Updater } = await import(updater);
      class Recording extends Updater {
        override async initialize() { return { directory: root, revision: "0".repeat(40), source_revision: "0".repeat(40) }; }
        override start() {}
        override async request(command: string, byUser?: boolean, expectedRevision?: string) { calls.push([command, byUser ?? null, expectedRevision ?? null]); if (command === "install") recorded(); }
      }
      mock.module(updater, () => ({ Updater: Recording }));
      let ipc: (m: unknown) => void = () => {}, bootId = "";
      const realSpawn = Bun.spawn, realFetch = globalThis.fetch;
      Bun.spawn = ((_a: string[], o: { env: Record<string, string>; ipc: (m: unknown) => void }) => { bootId = o.env["OVIS_BOOT_ID"]!; ipc = o.ipc; return { exitCode: null, kill() {}, exited: Promise.resolve(0), send(m: unknown) { sent.push(m); } }; }) as unknown as typeof Bun.spawn;
      globalThis.fetch = (async () => ({ ok: true, json: async () => ({ web_ui: { boot_id: bootId } }) })) as unknown as typeof fetch;
      await (await import(supervisor)).runSupervisor(root);
      ipc({ type: "update-command", command: "check" });
      ipc({ type: "update-command", command: "install" });
      ipc({ type: "update-install-revision", expected_revision: ${JSON.stringify(offered)} });
      await Promise.race([onInstall, Bun.sleep(5_000)]); // fixed wait: nothing else ever arrives
      writeFileSync(record, JSON.stringify({ calls, sent }));
      Bun.spawn = realSpawn; globalThis.fetch = realFetch; process.exit(0);
    `);
    const told = await runStandIn<{ calls: unknown[]; sent: Array<{ type?: string; status?: { revision_bound_install?: unknown } }> }>(script, record, { PORT: "59999", OVIS_STATE_DIR: sState, XDG_CONFIG_HOME: join(sState, "config") });
    const statuses = told.sent.filter((m) => m.type === "update-status");
    expect([told.calls, statuses.length > 0, statuses.every((m) => m.status?.revision_bound_install === true)]).toEqual([[["check", true, null], ["install", true, offered]], true, true]);
  }, 20_000);

  it("takes a bridge by its own answer, or by the whole one when it predates the bridge-scope boot id, and tells it", async () => {
    const asked = async (older: boolean, herdrSocket?: string, runtime = "herdr") => {
      const sRoot = mkdtempSync(join(directory, "launch-root-")), sState = mkdtempSync(join(directory, "launch-state-"));
      const record = join(sState, "launch-record.json"), script = join(sState, "launch-stand-in.ts");
      writeFileSync(script, `
        import { mock } from "bun:test";
        import { writeFileSync } from "node:fs";
        const { Updater } = await import(${JSON.stringify(join(import.meta.dir, "updater.ts"))});
        class Idle extends Updater { override async initialize() { return { directory: ${JSON.stringify(sRoot)}, revision: "0".repeat(40), source_revision: "0".repeat(40) }; } override start() {} }
        mock.module(${JSON.stringify(join(import.meta.dir, "updater.ts"))}, () => ({ Updater: Idle }));
        const urls: string[] = [], sent: unknown[] = []; let bootId = "";
        Bun.spawn = ((_a: string[], o: { env: Record<string, string> }) => { bootId = o.env["OVIS_BOOT_ID"]!; return { exitCode: null, kill() {}, exited: new Promise(() => {}), send(m: unknown) { sent.push(m); } }; }) as unknown as typeof Bun.spawn;
        globalThis.fetch = (async (url: string) => {
          urls.push(new URL(url).search);
          const bridge = new URL(url).search === "?scope=bridge";
          return { ok: true, json: async () => bridge ? (${older} ? { ok: true } : { ok: true, web_ui: { boot_id: bootId }, runtime: ${JSON.stringify(runtime)} }) : { web_ui: { boot_id: bootId } } };
        }) as unknown as typeof fetch;
        await (await import(${JSON.stringify(join(import.meta.dir, "supervisor.ts"))})).runSupervisor(${JSON.stringify(sRoot)});
        writeFileSync(${JSON.stringify(record)}, JSON.stringify({ urls, sent })); process.exit(0);
      `);
      return runStandIn<{ urls: string[]; sent: Array<{ type?: string }> }>(script, record, { PORT: "59998", OVIS_STATE_DIR: sState, XDG_CONFIG_HOME: join(sState, "config"), HERDR_SOCKET: herdrSocket ?? join(sState, "no-herdr.sock") });
    };
    const [current, older] = [await asked(false), await asked(true)];
    expect([current.urls, current.sent.filter((m) => m.type === "bridge-accepted").length, older.urls, older.sent.filter((m) => m.type === "bridge-accepted").length])
      .toEqual([["?scope=bridge"], 1, ["?scope=bridge", ""], 1]);
    for (const runtime of ["herdr-core", "alt-runtime"]) expect((await asked(false, undefined, runtime)).urls).toEqual(["?scope=bridge", ""]);
    if (process.platform === "win32") return;
    const stale = join(mkdtempSync(join(directory, "stale-")), "herdr.sock");
    const holder = Bun.spawn([process.execPath, "-e", `Bun.listen({ unix: ${JSON.stringify(stale)}, socket: { data() {} } }); console.log("listening");`], { stdout: "pipe" });
    await holder.stdout.getReader().read(); holder.kill("SIGKILL"); await holder.exited;
    expect([existsSync(stale), (await asked(false, stale)).urls]).toEqual([true, ["?scope=bridge"]]);
    const live = join(mkdtempSync(join(directory, "live-")), "herdr.sock");
    const listener = Bun.listen({ unix: live, socket: { data() {} } });
    try { expect((await asked(false, live)).urls).toEqual(["?scope=bridge", ""]); } finally { listener.stop(true); }
  }, 60_000);

  it.skipIf(!liveHerdr)("restarts the real bridge over IPC, rolls back a failed boot, and resumes the saved release", () => withManaged(async ({ readStatus, until, health, checkAndInstall, relaunch }) => {
    await until(async () => (await readStatus())?.managed === true);
    expect((await readStatus())?.revision_bound_install).toBe(true);
    const target = await checkAndInstall("managed second", "v0.2.0");
    await until(async () => { const s = await readStatus(); return s?.current_revision === target && s.phase === "idle"; });
    expect([(await readStatus())?.error, (await health()).web_ui.revision]).toEqual([null, target]);
    writeFileSync(join(upstream, "server/index.ts"), "throw new Error('fixture startup failure');");
    await checkAndInstall("broken startup", "v0.3.0");
    await until(async () => (await readStatus())?.phase === "error");
    expect([(await readStatus())?.current_revision, (await readStatus())?.error?.includes("Previous version restored")]).toEqual([target, true]);
    await relaunch();
    await until(async () => (await readStatus())?.current_revision === target);
    expect((await readStatus())?.phase).toBe("idle");
  }), 30_000);

  it.skipIf(!liveHerdr)("hands over to the installed release's own supervisor", () => withManaged(async ({ readStatus, until, health, checkAndInstall, handle }) => {
    const marker = join(directory, "marker");
    await until(async () => (await readStatus())?.managed === true);
    expect(existsSync(marker)).toBe(false);
    const target = await checkAndInstall("handover", "v0.2.0");
    await until(async () => { const s = await readStatus(); return existsSync(marker) && s?.current_revision === target && s.phase === "idle"; });
    expect([readFileSync(marker, "utf8"), (await health()).web_ui.revision, (await readStatus())?.error]).toEqual(["release\n", target, null]);
    handle.kill("SIGTERM"); expect(await handle.exited).toBe(0);
  }, releaseSupervisor()), 30_000);

  it.skipIf(!liveHerdr || !process.env["HERDR_SOCKET"])("keeps an update installed when $HOME is a symlink", async () => {
    const volume = join(directory, "volume", "home"); mkdirSync(volume, { recursive: true });
    const home = join(directory, "home"); symlinkSync(volume, home); copySupervisor(upstream);
    await withManaged(async ({ readStatus, until, request, health, checkAndInstall, relaunch }) => {
      await until(async () => (await readStatus())?.managed === true);
      const target = await checkAndInstall("symlinked home", "v0.2.0");
      await until(async () => { const s = await readStatus(); return s?.current_revision === target && s.phase === "idle"; });
      expect((await health()).web_ui.revision).toBe(target);
      const checked = (await readStatus())?.checked_at ?? null;
      await request("check");
      await until(async () => { const s = await readStatus(); return (s?.checked_at ?? null) !== checked && s?.phase === "idle"; });
      expect((await readStatus())?.available).toBe(false);
      await relaunch();
      await until(async () => { const s = await readStatus(); return s?.current_revision === target && s.phase === "idle"; });
      expect((await health()).web_ui.revision).toBe(target);
    }, undefined, false, home);
  }, 45_000);

  it.skipIf(!liveHerdr)("installs an update asked for before the bridge's first health check has passed", () => withManaged(async ({ readStatus, until, health, checkAndInstall }) => {
    await until(async () => (await readStatus())?.managed === true);
    const target = await checkAndInstall("early", "v0.2.0");
    await until(async () => { const s = await readStatus(); return s?.current_revision === target && s.phase === "idle"; });
    expect([(await readStatus())?.error, (await health()).web_ui.revision]).toEqual([null, target]);
  }, undefined, true), 30_000);

  it.skipIf(!liveHerdr)("falls back to the previous supervisor when the new one cannot start", () => withManaged(async ({ readStatus, until, health, checkAndInstall, handle }) => {
    await until(async () => (await readStatus())?.managed === true);
    writeFileSync(join(upstream, "server/supervisor.ts"), releaseSupervisor(true));
    const target = await checkAndInstall("broken supervisor", "v0.2.0");
    await until(async () => (await readStatus())?.error?.includes("previous one") === true);
    expect([(await readStatus())?.current_revision, (await health()).web_ui.revision, handle.exitCode]).toEqual([target, target, null]);
  }), 30_000);

  it.skipIf(!liveHerdr)("tells over HTTP that the checkout was replaced under the running server", () => withManaged(async ({ readStatus, until, health }) => {
    await until(async () => /^[0-9a-f]{40}$/.test((await readStatus())?.current_revision ?? ""));
    const running = (await readStatus())?.current_revision, replaced = await commit("replaced checkout");
    await git(root, "pull", "--ff-only", "--quiet");
    expect((await readStatus())?.served_revision ?? null).toBeNull();
    mkdirSync(join(root, "dist"), { recursive: true });
    writeFileSync(join(root, "dist", "build.json"), JSON.stringify({ revision: replaced }));
    expect([(await readStatus())?.served_revision, (await readStatus())?.current_revision, (await health()).web_ui.revision]).toEqual([replaced, running!, running!]);
  }), 30_000);
});

describe("a command that times out or is cancelled", () => {
  const signalChild = (name: string, handler: string, started: string, extra = "") => {
    const script = join(directory, name);
    writeFileSync(script, `import { writeFileSync } from "node:fs";\nprocess.on("SIGTERM", () => { ${handler} });\nwriteFileSync(${JSON.stringify(started)}, "started");\n${extra}\nsetInterval(() => {}, 1000);`);
    return script;
  };
  const alive = (pid: number) => {
    try { process.kill(pid, 0); } catch { return false; }
    const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
    return state !== "" && !state.startsWith("Z");
  };
  const awaitFile = async (file: string) => {
    const deadline = Date.now() + 10_000;
    while (!existsSync(file)) { if (Date.now() > deadline) throw new Error(`${file} never appeared`); await Bun.sleep(25); }
  };

  it("enforces deadline, sends SIGTERM on timeout/cancel, SIGKILL after grace, and kills surviving group members", async () => {
    const start = Date.now();
    await expect(runCommand(root, [process.execPath, "--eval", "setInterval(() => {}, 1000)"], undefined, 100)).rejects.toThrow("timed out");
    expect(Date.now() - start).toBeLessThan(2000);

    // Timeout -> SIGTERM
    const termMarker = join(directory, "terminated"), termStarted = join(directory, "term-started");
    const termRun = runCommand(directory, [process.execPath, signalChild("term-handler.ts", `writeFileSync(${JSON.stringify(termMarker)}, "ended"); process.exit(0);`, termStarted)], undefined, 1_000);
    await awaitFile(termStarted);
    await expect(termRun).rejects.toThrow("timed out");
    expect(existsSync(termMarker)).toBe(true);

    // Cancel -> SIGTERM
    const cancelMarker = join(directory, "cancelled"), cancelStarted = join(directory, "cancel-started"), cancelCtrl = new AbortController();
    const cancelRun = runCommand(directory, [process.execPath, signalChild("cancel-handler.ts", `writeFileSync(${JSON.stringify(cancelMarker)}, "ended"); process.exit(0);`, cancelStarted)], cancelCtrl.signal, 30_000);
    await awaitFile(cancelStarted); cancelCtrl.abort();
    await expect(cancelRun).rejects.toThrow("Update cancelled");
    expect(existsSync(cancelMarker)).toBe(true);

    // Ignores SIGTERM -> SIGKILL after grace
    const pidFile = join(directory, "ignoring.pid"), ignStarted = join(directory, "ignoring-started");
    const ignRun = runCommand(directory, [process.execPath, signalChild("ignoring.ts", "", ignStarted, `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`)], undefined, 1_000, 300);
    ignRun.catch(() => {});
    await awaitFile(ignStarted);
    try {
      const ended = await Promise.race([ignRun.then(() => "ended", (e) => e.message), Bun.sleep(3_000).then(() => null)]);
      expect(ended).toContain("timed out");
      expect(() => process.kill(Number(readFileSync(pidFile, "utf8")), 0)).toThrow();
    } finally {
      const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
      if (pid > 0) { try { process.kill(pid, "SIGKILL"); } catch { } }
    }

    // Group member ignoring SIGTERM killed when parent closes
    const helperPid = join(directory, "helper.pid"), helperStarted = join(directory, "helper-started");
    const helper = signalChild("helper.ts", "", helperStarted, `writeFileSync(${JSON.stringify(helperPid)}, String(process.pid));`);
    const parent = join(directory, "parent.ts");
    writeFileSync(parent, `import { spawn } from "node:child_process";\nspawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(helper)}], { stdio: "ignore" }).unref();\nprocess.on("SIGTERM", () => process.exit(0));\nsetInterval(() => {}, 1000);`);
    const grpCtrl = new AbortController();
    const grpRun = runCommand(directory, [process.execPath, parent], grpCtrl.signal, 30_000, 60_000);
    grpRun.catch(() => {});
    await awaitFile(helperStarted); await awaitFile(helperPid);
    const pid = Number(readFileSync(helperPid, "utf8"));
    try {
      grpCtrl.abort();
      await expect(grpRun).rejects.toThrow("Update cancelled");
      const deadline = Date.now() + 5_000;
      while (alive(pid)) { if (Date.now() > deadline) throw new Error("the helper outlived the command"); await Bun.sleep(25); }
    } finally { try { process.kill(pid, "SIGKILL"); } catch { } }
  }, 20_000);
});
