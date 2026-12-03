import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { platform, tmpdir, uptime } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";

import { COMMAND_ALIASES } from "./plugin-runtime.ts";
import { herdrStateDir } from "./plugin-state.ts";
import { savedPort } from "./plugin-port.ts";
import { mergeEnvLayers } from "../server/legacy-env.ts";
import { quietPort, REAL_PORTS } from "./quiet-port.ts";
import { readProcessBirth } from "../server/process-owner.ts";
import { builtVersion } from "../server/build-version.ts";
import { exportPublicKey, generateKeyPair } from "../shared/relay-e2ee.ts";
import { trustRefusal } from "../server/herdr-core/discovery.ts";
import { profileGroups } from "../server/herdr-discovery.ts";
import { decodeOffer, encodeOffer } from "../shared/relay-offer.ts";
import { newInvite } from "../shared/pc-invite.ts";
import { writeSaved } from "../app/electron/src/children.ts";
import { processStartSync } from "../shared/desktop-process.ts";
import { recordDesktopListener } from "../server/desktop-listener.ts";
import {
  APP_HEALTH, BRIDGE_HEALTH, createScratchPool, fakeHerdrSocket, gitInitCommit, installTestRelease, isAlive, jsonError,
  offRealPorts, parseSettingsFile, readAll, readUntil, ROOT, serveOffRealPorts, waitForFile, withEnv, within, withServer,
  writeExecutable, writeFakeTailscale, writeFile,
} from "./plugin.test-helpers.ts";

const GUARD = join(import.meta.dir, "real-ports-guard.ts");
const pool = createScratchPool("herdr-plugin-env-");
let scratch = "";
let configDir = "";

function portFor(env: Record<string, string | undefined>): string | null {
  const dir = env["HERDR_PLUGIN_CONFIG_DIR"] ?? configDir;
  const merged = mergeEnvLayers([env, ...["env", ".env"].map((n) => parseSettingsFile(join(dir, n)))]);
  if ((merged["PORT"] ?? "") !== "") return merged["PORT"]!;
  const config = merged["XDG_CONFIG_HOME"] || join(scratch, ".config");
  const kept = savedPort(join(merged["OVIS_STATE_DIR"] || join(config, "ovis"), "plugin-port")) ?? savedPort(join(config, "herdr-web-ui", "plugin-port"));
  return kept === null ? null : String(kept);
}

function launchEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const bin = join(scratch, "bin");
  const env: Record<string, string | undefined> = { ...process.env, PATH: `${bin}:${process.env["PATH"] ?? ""}`, HOME: scratch, HERDR_PLUGIN_STATE_DIR: join(scratch, "state") };
  for (const key of ["HERDR_PLUGIN_CONFIG_DIR", "PORT", "HOST", "OVIS_TOKEN", "OVIS_STATE_DIR", "XDG_CONFIG_HOME", "XDG_STATE_HOME"]) delete env[key];
  if (!("PORT" in extra)) env["PORT"] = String(quietPort());
  env["BUN_OPTIONS"] = `${process.env["BUN_OPTIONS"] ?? ""} --preload ${GUARD}`.trim();
  env["OVIS_TEST_REAL_PORTS_LOG"] = join(scratch, "real-ports.log");
  Object.assign(env, extra);
  for (const [key, value] of Object.entries(extra)) if (value === undefined) delete env[key];
  const port = portFor(env);
  if (port === null) throw new Error("a test leaves PORT out with no port kept: the command would ask 7317, where this PC's own Ovis answers");
  if (REAL_PORTS.includes(Number(port))) throw new Error(`a test hands the command PORT=${port}, a port this PC's own Ovis may be on`);
  return env;
}

function launch(command: string, extra: Record<string, string | undefined> = {}, more: { args?: string[]; stdin?: string; timeout?: number; preload?: string } = {}) {
  return Bun.spawn(["bun", ...more.preload === undefined ? [] : ["--preload", more.preload], "scripts/plugin.ts", command, ...more.args ?? []], {
    cwd: ROOT, env: launchEnv(extra), stdout: "pipe", stderr: "pipe",
    ...more.stdin === undefined ? {} : { stdin: new Blob([more.stdin]) },
    ...more.timeout === undefined ? {} : { timeout: more.timeout, killSignal: "SIGKILL" },
  });
}

async function run(command: string, extra: Record<string, string | undefined> = {}, more: { args?: string[]; stdin?: string; timeout?: number; preload?: string } = {}) {
  const child = launch(command, extra, more);
  const [out, err, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { out, err, exitCode };
}

const writeManaged = (body: string, root = join(scratch, "root")) => { writeFile(join(root, "server", "managed.ts"), body); return root; };
const keepPort = (port: number | string) => writeFile(join(scratch, ".config", "ovis", "plugin-port"), `${port}\n`);
const birthOf = (pid: number) => { const r = readProcessBirth(pid); return r.state === "identified" ? r.birth : null; };
const fakeEarlierBirth = () => ({ platform: process.platform, value: process.platform === "linux" ? `${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}:1` : "Thu Jan 1 00:00:00 1970" });

function recordStarted(dir: string, pid: number): void {
  const reading = readProcessBirth(pid);
  if (reading.state !== "identified") throw new Error(`no birth for ${pid}: ${reading.state}`);
  writeFile(join(dir, "server.pid"), `${pid}\n`);
  writeFile(join(dir, "server.owner"), JSON.stringify({ pid, birth: reading.birth }));
}

beforeEach(() => {
  scratch = pool.make();
  configDir = join(scratch, "config");
  mkdirSync(configDir);
  writeExecutable(join(scratch, "bin", "herdr"), `#!/bin/sh\n[ "$1 $2" = "plugin config-dir" ] && echo "${configDir}"\n`);
});

afterEach(() => {
  const reached = existsSync(join(scratch, "real-ports.log")) ? readFileSync(join(scratch, "real-ports.log"), "utf8") : "";
  pool.cleanup();
  expect(reached, "a command went for a port this PC's own Ovis may be on, and the guard stopped it").toBe("");
});

describe("the launch helper", () => {
  it("keeps stand-ins and commands off REAL_PORTS and stops child processes on 7317", () => {
    const handedOut = [37317, 47317, 40000], stopped: number[] = [];
    const server = offRealPorts(() => { const port = handedOut.shift()!; return { port, stop: () => { stopped.push(port); } }; });
    expect({ port: server.port, stopped, left: handedOut }).toEqual({ port: 40000, stopped: [37317, 47317], left: [] });

    const port = Number(launchEnv()["PORT"]);
    expect(Number.isInteger(port) && port > 0 && !REAL_PORTS.includes(port)).toBe(true);
    for (const real of REAL_PORTS) expect(() => launchEnv({ PORT: String(real) })).toThrow(`PORT=${real}`);
    expect(() => launchEnv({ PORT: undefined })).toThrow("no port kept");
    expect(() => launchEnv({ PORT: "" })).toThrow("no port kept");
    writeFileSync(join(configDir, ".env"), "PORT=7421\n");
    expect(() => launchEnv()).toThrow("PORT=7421");
    writeFileSync(join(configDir, ".env"), "PORT=\n");
    expect(() => launchEnv({ PORT: "1" })).toThrow("no port kept");
    rmSync(join(configDir, ".env"));
    keepPort(7317);
    expect(() => launchEnv({ PORT: undefined })).toThrow("PORT=7317");

    const env = launchEnv();
    const script = `const child = Bun.spawnSync([process.execPath, "-e", "Bun.serve({ hostname: '127.0.0.1', port: 7317, fetch: () => new Response() })"]); process.exit(child.exitCode);`;
    const tried = Bun.spawnSync(["bun", "-e", script], { cwd: ROOT, env, stdout: "pipe", stderr: "pipe" });
    expect(tried.exitCode).not.toBe(0);
    expect(readFileSync(env["OVIS_TEST_REAL_PORTS_LOG"]!, "utf8")).toContain("serving on port 7317");
    rmSync(env["OVIS_TEST_REAL_PORTS_LOG"]!);
  });
});

describe("plugin settings, version, and herdr socket", () => {
  it.each([
    [".env", { ".env": "PORT=1\n" }, ["down http://127.0.0.1:1", "config: $CFG/.env"], []],
    ["legacy env", { env: "PORT=2\n" }, ["down http://127.0.0.1:2", "config: $CFG/env"], []],
    [".env wins over env", { env: "PORT=2\nOVIS_TOKEN=old-secret\nHOST=127.0.0.1\n", ".env": "PORT=1\nOVIS_TOKEN=new-secret\nHOST=127.0.0.1\n" }, ["down http://127.0.0.1:1", "config: $CFG/env, $CFG/.env", "set PORT, OVIS_TOKEN; .env wins"], ["secret"]],
    ["none", {}, ["config: none (settings go in $SCR/.config/ovis/env)"], []],
  ] as const)("reads settings (%s)", async (_label, files, has, lacks) => {
    for (const [name, body] of Object.entries(files)) writeFileSync(join(configDir, name), body);
    const res = await run("status");
    expect(res.exitCode, res.err).toBe(0);
    for (const s of has) expect(res.out).toContain(s.replaceAll("$CFG", configDir).replaceAll("$SCR", scratch));
    for (const s of lacks) expect(res.out).not.toContain(s);
  });

  it("reports checkout, installed release, and beta build versions", async () => {
    const root = join(scratch, "checkout");
    writeFile(join(root, "package.json"), JSON.stringify({ version: "0.4.1" }));
    gitInitCommit(root);
    const state = join(scratch, "app-state");
    expect((await run("status", { HERDR_PLUGIN_ROOT: root, OVIS_STATE_DIR: state, PORT: "1" })).out).toContain("version: 0.4.1\n");

    installTestRelease(root, 1, state, "", { version: "0.4.9" });
    expect((await run("status", { HERDR_PLUGIN_ROOT: root, OVIS_STATE_DIR: state, PORT: "1" })).out).toContain("version: 0.4.9\n");

    installTestRelease(root, 1, state, "", { version: "0.4.9", stamped: "0.4.10-beta.2" });
    const env = { HERDR_PLUGIN_ROOT: root, OVIS_STATE_DIR: state, PORT: "1" };
    expect((await run("status", env)).out).toContain("version: 0.4.10-beta.2\n");
    expect(await run("--version", env)).toMatchObject({ exitCode: 0, out: "0.4.10-beta.2\n" });
  });

  it("passes HERDR_SOCKET_PATH through and lets .env HERDR_SOCKET win", async () => {
    const seen = async () => {
      const root = writeManaged(`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(join(scratch, "seen"))}, process.env.HERDR_SOCKET ?? "unset");\n`);
      await run("start", { HERDR_PLUGIN_ROOT: root, HERDR_SOCKET_PATH: "/herdr/own.sock", PORT: String(quietPort()) });
      return readFileSync(join(scratch, "seen"), "utf8");
    };
    expect(await seen()).toBe("/herdr/own.sock");
    writeFileSync(join(configDir, ".env"), "HERDR_SOCKET=/named/session.sock\n");
    expect(await seen()).toBe("/named/session.sock");
  });
});

describe.skipIf(process.platform === "win32")("the Rust launcher", () => {
  const fakeLauncher = () => {
    const p = join(scratch, "ovis-launcher");
    writeExecutable(p, `#!/bin/sh\n[ $# -eq 0 ] && { echo "Usage: ovis-launcher PLAN" >&2; exit 2; }\nprintf '%s\\n' "$@" > ${JSON.stringify(join(scratch, "launcher-argv"))}\nexit 1\n`);
    return p;
  };
  const servingLauncher = () => {
    const server = join(scratch, "serving.ts"), launcher = join(scratch, "ovis-launcher");
    writeFile(server, `require("node:fs").writeFileSync(${JSON.stringify(join(scratch, "launcher-pid"))}, String(process.pid));\nBun.serve({ hostname: "127.0.0.1", port: Number(process.env.PORT), fetch: () => Response.json(${JSON.stringify(APP_HEALTH)}) });\n`);
    writeExecutable(launcher, `#!/bin/sh\n[ $# -eq 0 ] && { echo "Usage: ovis-launcher PLAN" >&2; exit 2; }\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(server)}\n`);
    return launcher;
  };

  it("falls back to TS launcher on Rust launcher failure and skips it when OVIS_NATIVE_LAUNCHER=0", async () => {
    const root = writeManaged(`require("node:fs").writeFileSync(${JSON.stringify(join(scratch, "managed-ran"))}, ""); process.exit(1);\n`);
    const started = await run("start", { HERDR_PLUGIN_ROOT: root, OVIS_LAUNCHER_BIN: fakeLauncher(), PORT: String(quietPort()) });
    expect(readFileSync(join(scratch, "launcher-argv"), "utf8").trim().split("\n")).toEqual([process.execPath, join(root, "server", "launch-plan.ts")]);
    expect(existsSync(join(scratch, "managed-ran"))).toBe(true);
    expect(started.out).toContain("stopped before Ovis answered; starting the TypeScript launcher instead");
    expect(readFileSync(join(scratch, "state", "server.log"), "utf8")).toContain("start: the Rust launcher");

    rmSync(join(scratch, "launcher-argv")); rmSync(join(scratch, "managed-ran"));
    await run("start", { HERDR_PLUGIN_ROOT: root, OVIS_LAUNCHER_BIN: fakeLauncher(), OVIS_NATIVE_LAUNCHER: "0", PORT: String(quietPort()) });
    expect([existsSync(join(scratch, "launcher-argv")), existsSync(join(scratch, "managed-ran"))]).toEqual([false, true]);
  }, 30_000);

  it("hands over from TS launcher and rejects unrecorded pid handover", async () => {
    const handed = join(scratch, "handed");
    const root = writeManaged([
      `const env = { ...process.env, OVIS_LAUNCHER_BIN: ${JSON.stringify(servingLauncher())} };`,
      `delete env.OVIS_NATIVE_LAUNCHER;`,
      `const handover = Bun.spawn([process.execPath, ${JSON.stringify(join(ROOT, "scripts", "plugin.ts"))}, "launcher-handover", String(process.pid)], { env, stdio: ["ignore", "inherit", "inherit"] });`,
      `const code = await handover.exited;`,
      `require("node:fs").writeFileSync(${JSON.stringify(handed)}, String(code));`,
      `process.exit(code);`,
    ].join("\n"));
    const port = String(quietPort());
    expect((await run("start", { HERDR_PLUGIN_ROOT: root, OVIS_NATIVE_LAUNCHER: "0", OVIS_LAUNCHER_BIN: undefined, PORT: port })).exitCode).toBe(0);
    await waitForFile(handed);
    expect(readFileSync(handed, "utf8")).toBe("0");
    const launcherPid = Number(readFileSync(join(scratch, "launcher-pid"), "utf8"));
    expect(Number(readFileSync(join(scratch, "state", "server.pid"), "utf8"))).toBe(launcherPid);
    expect(readFileSync(join(scratch, "state", "server.log"), "utf8")).toContain(`The Rust launcher (pid ${launcherPid}) runs Ovis in place of the TypeScript launcher`);
    const stopped = await run("stop", { HERDR_PLUGIN_ROOT: root, PORT: port });
    expect([stopped.exitCode, stopped.out, isAlive(launcherPid)]).toEqual([0, `stopped Ovis (pid ${launcherPid})\n`, false]);

    const bad = await run("launcher-handover", { OVIS_LAUNCHER_BIN: servingLauncher() }, { args: [String(process.pid)] });
    expect(bad.exitCode).toBe(1);
    expect(bad.err).toContain(`pid ${process.pid} is not the Ovis server`);
    expect([isAlive(Number(readFileSync(join(scratch, "launcher-pid"), "utf8"))), existsSync(join(scratch, "state", "server.pid"))]).toEqual([false, false]);
  }, 30_000);
});

describe("server.log", () => {
  const failedStart = (body: string) => run("start", { HERDR_PLUGIN_ROOT: writeManaged(`${body}\nprocess.exit(1);\n`), PORT: String(quietPort()) });
  const state = (n: string) => join(scratch, "state", n);
  const shown = (err: string) => err.slice(err.indexOf("ends with:\n") + "ends with:\n".length).trimEnd().split("\n");

  it("rotates when stopped and appends while recorded pid is alive", async () => {
    writeFile(state("server.log"), "older run\n");
    writeFile(state("server.log.1"), "oldest run\n");
    const s1 = await failedStart(`console.log("this run");`);
    expect([s1.exitCode, readFileSync(state("server.log.1"), "utf8")]).toEqual([1, "older run\n"]);
    expect(readFileSync(state("server.log"), "utf8")).toStartWith("this run\n");
    expect(readFileSync(state("server.log"), "utf8")).toContain("start: the server stopped (exit 1)");

    rmSync(state("server.log.1"));
    writeFile(state("server.log"), "live run\n");
    writeFile(state("server.pid"), `${process.pid}\n`);
    await failedStart(`console.log("this run");`);
    expect(readFileSync(state("server.log"), "utf8")).toStartWith("live run\nthis run\n");
    expect(existsSync(state("server.log.1"))).toBe(false);
  }, 30_000);

  it.each([
    ["drops cut leading line", `process.stdout.write("x".repeat(100_000) + "\\nline 0\\nline 1\\n");`, ["line 0", "line 1"]],
    ["truncates single oversized line", `process.stdout.write("x".repeat(100_000) + "end\\n");`, [`${"x".repeat(64 * 1024 - 4)}end`]],
    ["shows last 15 lines", `console.log(Array.from({ length: 40 }, (_, i) => "line " + i).join("\\n"));`, Array.from({ length: 15 }, (_, i) => `line ${i + 25}`)],
  ])("tail output: %s", async (_name, body, expected) => {
    const res = await failedStart(body);
    expect([res.exitCode, shown(res.err)]).toEqual([1, expected]);
  }, 30_000);
});

describe("starts at the same moment", () => {
  const recordedSleeper = (birth: (pid: number) => unknown) => {
    const server = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    writeFile(join(scratch, "state", "server.pid"), `${server.pid}\n`);
    writeFile(join(scratch, "state", "server.owner"), JSON.stringify({ pid: server.pid, birth: birth(server.pid!) }));
    const root = writeManaged(`require("node:fs").writeFileSync(${JSON.stringify(join(scratch, "spawned"))}, ""); process.exit(1);\n`);
    return { server, root };
  };
  const holdLock = async (guardOnly = false) => {
    const lock = join(scratch, "state", "lifecycle.lock");
    mkdirSync(join(scratch, "state"), { recursive: true });
    const mod = JSON.stringify(join(ROOT, "server", "owner-guard.ts"));
    const say = `require("node:fs").writeSync(1, "HOLDING\\n")`;
    const script = guardOnly
      ? `const { withOwnerGuard } = await import(${mod}); withOwnerGuard(${JSON.stringify(lock)}, () => { ${say}; require("node:fs").readSync(0, Buffer.alloc(1), 0, 1, null); });`
      : `const { acquireOwnerDirectory } = await import(${mod}); const lease = acquireOwnerDirectory(${JSON.stringify(lock)}, { running: "x", starting: "x" }); ${say}; require("node:fs").readSync(0, Buffer.alloc(1), 0, 1, null); lease.release();`;
    const holder = Bun.spawn([process.execPath, "-e", script], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    await readUntil(holder.stdout.getReader(), "HOLDING", "the lock holder");
    return { release: async () => { holder.stdin.write("\n"); holder.stdin.end(); await holder.exited; }, kill: () => holder.kill("SIGKILL") };
  };

  it("open one server between concurrent starts, whose record stop finds", async () => {
    const control = join(scratch, "control.sock");
    const servers: { pid: number; socket: { write(data: string): number } }[] = [], listeners: (() => void)[] = [];
    let open = false;
    const listener = Bun.listen<undefined>({ unix: control, socket: {
      data(socket, chunk) { servers.push({ pid: Number(String(chunk).trim()), socket }); if (open) socket.write("go\n"); for (const fn of listeners) fn(); },
    } });
    const serversUp = (n: number) => new Promise<void>((resolve) => { const check = () => { if (servers.length >= n) resolve(); }; listeners.push(check); check(); });
    const root = writeManaged(`
      const go = Promise.withResolvers<void>();
      const socket = await Bun.connect({ unix: ${JSON.stringify(control)}, socket: { data() { go.resolve(); } } });
      socket.write(process.pid + "\\n");
      await go.promise;
      try { Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.PORT), fetch: () => Response.json(${JSON.stringify({ ...APP_HEALTH, bridge_protocol: 1 })}) }); }
      catch { console.log("the port is taken"); process.exit(1); }
    `);
    const port = String(quietPort());
    try {
      const first = launch("start", { HERDR_PLUGIN_ROOT: root, PORT: port });
      await within(serversUp(1), "the first start's server", 15_000);
      const second = launch("start", { HERDR_PLUGIN_ROOT: root, PORT: port });
      const reader = second.stdout.getReader();
      const waits = readUntil(reader, "another start or stop of Ovis is running", "second start");
      await within(Promise.race([waits, serversUp(2)]), "the second start to wait or spawn", 15_000);
      open = true;
      for (const s of servers) s.socket.write("go\n");
      const [firstOut, firstCode] = await within(Promise.all([new Response(first.stdout).text(), first.exited]), "the first start", 15_000);
      const [secondCode, secondOut] = await within(Promise.all([second.exited, waits.then((prefix) => readAll(reader, prefix))]), "the second start", 15_000);
      expect(servers).toHaveLength(1);
      const pid = servers[0]!.pid;
      expect([firstCode, secondCode], `${firstOut}\n${secondOut}`).toEqual([0, 0]);
      expect(secondOut).toContain(`Ovis already running at http://127.0.0.1:${port}`);
      expect(readFileSync(join(scratch, "state", "server.pid"), "utf8")).toBe(`${pid}\n`);
      const stopped = await run("stop", { HERDR_PLUGIN_ROOT: root, PORT: port });
      expect([stopped.exitCode, stopped.out.includes(`stopped Ovis (pid ${pid})`)], stopped.err).toEqual([0, true]);
      if (existsSync("/proc/self/stat")) {
        const stat = (() => { try { return readFileSync(`/proc/${pid}/stat`, "utf8"); } catch { return null; } })();
        expect(stat === null ? "gone" : stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]).toMatch(/^(gone|Z)$/);
      } else expect(isAlive(pid)).toBe(false);
    } finally {
      for (const { pid } of servers) try { process.kill(-pid, "SIGKILL"); } catch {}
      listener.stop(true);
    }
  }, 60_000);

  it.each([
    ["matching live birth", birthOf, false, false, false],
    ["matching birth with mtime before boot", birthOf, false, true, false],
    ["birth_unknown while live", () => undefined, true, false, false],
    ["birth_unknown from before boot", () => undefined, true, true, true],
    ["mismatched birth (recycled pid)", fakeEarlierBirth, false, false, true],
  ] as const)("recorded sleeper owner check: %s", async (_label, birthFn, unknown, oldTime, shouldSpawn) => {
    const { server, root } = recordedSleeper(birthFn);
    const ownerFile = join(scratch, "state", "server.owner");
    if (unknown) writeFileSync(ownerFile, JSON.stringify({ pid: server.pid, birth_unknown: true }));
    if (oldTime) { const t = (Date.now() - uptime() * 1000) / 1000 - 3600; utimesSync(ownerFile, t, t); }
    try {
      const started = await run("start", { HERDR_PLUGIN_ROOT: root, PORT: String(quietPort()) });
      expect(existsSync(join(scratch, "spawned"))).toBe(shouldSpawn);
      expect(started.exitCode).toBe(1);
      if (shouldSpawn) {
        if (!unknown) expect(started.err).toContain("the server stopped (exit 1)");
      } else {
        expect(started.err).toContain(`Ovis (pid ${server.pid}) is still running but does not answer`);
        expect(readFileSync(join(scratch, "state", "server.pid"), "utf8")).toBe(`${server.pid}\n`);
        if (oldTime && !unknown) {
          const stopped = await run("stop", { HERDR_PLUGIN_ROOT: root, PORT: "1" });
          expect([stopped.out.includes(`stopped Ovis (pid ${server.pid})`), isAlive(server.pid!)]).toEqual([true, false]);
        }
      }
    } finally { try { process.kill(-server.pid!, "SIGKILL"); } catch {} }
  }, 30_000);

  it.skipIf(platform() === "win32" || process.getuid?.() === 0)("fails immediately on unwritable state dir and handles legacy plugin dir lock", async () => {
    const dir = join(scratch, "state");
    mkdirSync(dir); chmodSync(dir, 0o500);
    try {
      const t0 = Date.now(), stopped = await run("stop");
      expect(stopped.exitCode).toBe(1);
      expect(stopped.err).toContain(`could not stop Ovis: ${join(dir, "lifecycle.lock.guard")} could not be opened`);
      expect(stopped.out).not.toContain("waiting for it to finish");
      expect(Date.now() - t0).toBeLessThan(10_000);
    } finally { chmodSync(dir, 0o700); }

    const plugins = join(scratch, "plugins"), legacy = join(plugins, "devswha.herdr-web-ui"), current = join(plugins, "devswha.ovis");
    const server = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    try {
      recordStarted(legacy, server.pid!);
      const stopped = await run("stop", { HERDR_PLUGIN_STATE_DIR: current, PORT: "1" });
      expect([stopped.exitCode, existsSync(join(current, "lifecycle.lock.guard")), existsSync(join(legacy, "lifecycle.lock.guard"))], stopped.err).toEqual([0, true, false]);
    } finally { try { process.kill(-server.pid!, "SIGKILL"); } catch {} }
  });

  it.skipIf(platform() !== "linux" || !Bun.which("setsid"))("replaces an exited unreaped zombie server", async () => {
    const parent = spawn("sh", ["-c", `setsid sh -c 'echo $$; exec sleep 0.2' & exec sleep 30`], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      const pid = Number(await new Promise<string>((resolve) => parent.stdout!.once("data", (c) => resolve(String(c).trim()))));
      const reading = readProcessBirth(pid);
      expect(reading.state).toBe("identified");
      const stat = () => readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ")[0];
      for (const deadline = Date.now() + 5_000; stat() !== "Z" && Date.now() < deadline;) await Bun.sleep(20);
      expect(stat()).toBe("Z");
      writeFile(join(scratch, "state", "server.pid"), `${pid}\n`);
      writeFile(join(scratch, "state", "server.owner"), JSON.stringify({ pid, birth: reading.state === "identified" ? reading.birth : null }));
      const root = writeManaged(`require("node:fs").writeFileSync(${JSON.stringify(join(scratch, "spawned"))}, ""); process.exit(1);\n`);
      const started = await run("start", { HERDR_PLUGIN_ROOT: root, PORT: String(quietPort()) });
      expect([started.err.includes("is still running"), existsSync(join(scratch, "spawned"))]).toEqual([false, true]);
    } finally { parent.kill("SIGKILL"); }
  }, 30_000);

  it("handles guard non-blocking, moved plugin-port, stop --if-down, and unrecordable server stop", async () => {
    const gHolder = await holdLock(true);
    try {
      const stop = launch("stop", { PORT: "1" });
      await readUntil(stop.stdout.getReader(), "waiting for it to finish", "stop");
      await gHolder.release();
      expect(await stop.exited).toBe(0);
    } finally { gHolder.kill(); }

    keepPort(quietPort());
    const lHolder = await holdLock();
    const { server, root } = recordedSleeper(birthOf);
    rmSync(join(scratch, "state", "server.pid"));
    await withServer(() => Response.json(APP_HEALTH), async (ours) => {
      try {
        const start = launch("start", { HERDR_PLUGIN_ROOT: root, PORT: undefined });
        const reader = start.stdout.getReader();
        const prefix = await readUntil(reader, "waiting for it to finish", "waiting start");
        keepPort(ours.port!);
        writeFileSync(join(scratch, "state", "server.pid"), `${server.pid}\n`);
        await lHolder.release();
        const [code, out] = await Promise.all([start.exited, readAll(reader, prefix)]);
        expect([code, out.includes(`already running at http://127.0.0.1:${ours.port}`), existsSync(join(scratch, "spawned"))]).toEqual([0, true, false]);
      } finally { lHolder.kill(); process.kill(-server.pid!, "SIGKILL"); }
    });

    // stop --if-down when server comes up while waiting vs plain stop
    const lHolder2 = await holdLock();
    let up = false;
    const { server: srv2 } = recordedSleeper(birthOf);
    await withServer(() => up ? Response.json(APP_HEALTH) : new Response("starting", { status: 503 }), async (ours) => {
      try {
        const stop = launch("stop", { PORT: String(ours.port) }, { args: ["--if-down"] });
        const reader = stop.stdout.getReader();
        const prefix = await readUntil(reader, "waiting for it to finish", "stop --if-down");
        up = true;
        await lHolder2.release();
        const [code, out] = await Promise.all([stop.exited, readAll(reader, prefix)]);
        expect([code, out.includes(`Ovis already running at http://127.0.0.1:${ours.port}`), isAlive(srv2.pid!)]).toEqual([0, true, true]);
        expect(readFileSync(join(scratch, "state", "server.pid"), "utf8")).toBe(`${srv2.pid}\n`);
        const plain = await run("stop", { PORT: String(ours.port) });
        expect([plain.exitCode, plain.out.includes(`stopped Ovis (pid ${srv2.pid})`), isAlive(srv2.pid!)]).toEqual([0, true, false]);
      } finally { lHolder2.kill(); try { process.kill(-srv2.pid!, "SIGKILL"); } catch {} }
    });

    // stop --if-down when bridge answers while herdr is down (#4006)
    const { server: srv3 } = recordedSleeper(birthOf);
    await withServer((req) => new URL(req.url).searchParams.get("scope") === "bridge" ? Response.json(BRIDGE_HEALTH) : Response.json({ ok: false, error: { message: "herdr is not running" } }, { status: 503 }), async (ours) => {
      try {
        const stopped = await run("stop", { PORT: String(ours.port) }, { args: ["--if-down"] });
        expect([stopped.exitCode, isAlive(srv3.pid!), readFileSync(join(scratch, "state", "server.pid"), "utf8")]).toEqual([0, true, `${srv3.pid}\n`]);
      } finally { try { process.kill(-srv3.pid!, "SIGKILL"); } catch {} }
    });

    // stop spawned server when server.owner cannot be written
    rmSync(join(scratch, "state"), { recursive: true, force: true });
    mkdirSync(join(scratch, "state", "server.owner"), { recursive: true });
    const hangRoot = writeManaged("setInterval(() => {}, 1 << 30);\n");
    let pid = 0;
    try {
      const started = await run("start", { HERDR_PLUGIN_ROOT: hangRoot, PORT: String(quietPort()) });
      const rec = existsSync(join(scratch, "state", "server.pid")) ? Number(readFileSync(join(scratch, "state", "server.pid"), "utf8").trim()) : 0;
      pid = Number(started.err.match(/could not record the server it started \(pid (\d+)\)/)?.[1] ?? rec);
      expect(pid, started.err).toBeGreaterThan(0);
      expect([isAlive(pid), started.exitCode, started.err.includes("it was stopped"), existsSync(join(scratch, "state", "server.pid"))]).toEqual([false, 1, true, false]);
    } finally { if (pid > 0) try { process.kill(-pid, "SIGKILL"); } catch {} }
  }, 60_000);
});

describe("port", () => {
  it("uses kept plugin-port unless .env PORT wins", async () => {
    keepPort(3);
    expect((await run("status", { PORT: undefined })).out).toContain("down http://127.0.0.1:3");
    writeFileSync(join(configDir, ".env"), "PORT=1\n");
    expect((await run("status", { PORT: undefined })).out).toContain("down http://127.0.0.1:1");
  });

  it.each([
    ["404", () => new Response(null, { status: 404 }), true],
    ["200 HTML", () => new Response("<html>not us</html>", { headers: { "content-type": "text/html" } }), false],
    ["bridge {ok:true}", (r: Request) => new URL(r.url).searchParams.get("scope") === "bridge" ? Response.json({ ok: true }) : jsonError("unavailable", 503, "not us"), false],
    ["bridge 503", (r: Request) => new URL(r.url).searchParams.get("scope") === "bridge" ? Response.json(BRIDGE_HEALTH, { status: 503 }) : jsonError("unavailable", 503, "not us"), false],
    ["both health ok:true", () => Response.json({ ok: true }), false],
  ] as const)("refuses occupied port from stranger (%s)", async (_name, handler, checkLog) => {
    await withServer(handler, async (s) => {
      writeFileSync(join(configDir, ".env"), `PORT=${s.port}\n`);
      const started = await run("start");
      expect(started.exitCode).toBe(1);
      expect(started.out).not.toContain("already running");
      expect(started.err).not.toContain("Ovis is running");
      expect(started.err).toContain(`port ${s.port} on 127.0.0.1 cannot be opened`);
      if (checkLog) {
        expect(started.err).toContain(`Set another PORT in ${join(configDir, ".env")}`);
        expect(readFileSync(join(scratch, "state", "server.log"), "utf8")).toContain(`start: port ${s.port} on 127.0.0.1 cannot be opened`);
        expect([existsSync(join(scratch, "state", "server.pid")), existsSync(join(scratch, ".config", "ovis", "plugin-port"))]).toEqual([false, false]);
      }
    });
  });

  it("follows a start moving to another port, keeps port when herdr is down (#428), and detects herdr recovery", async () => {
    await withServer(() => Response.json(APP_HEALTH), async (ours) => {
      await withServer(() => { keepPort(ours.port!); return new Response(null, { status: 404 }); }, async (stranger) => {
        keepPort(stranger.port!);
        writeFile(join(scratch, "state", "server.pid"), `${process.pid}\n`);
        const started = await run("start", { PORT: undefined });
        expect([started.exitCode, started.out.includes(`already running at http://127.0.0.1:${ours.port}`)]).toEqual([0, true]);
        expect([readFileSync(join(scratch, "state", "server.pid"), "utf8"), readFileSync(join(scratch, ".config", "ovis", "plugin-port"), "utf8")]).toEqual([`${process.pid}\n`, `${ours.port}\n`]);
      });
    });

    await withServer((req) => new URL(req.url).searchParams.get("scope") === "bridge" ? Response.json(BRIDGE_HEALTH) : jsonError("connect_failed", 502, "herdr socket unreachable"), async (ours) => {
      keepPort(ours.port!);
      writeFile(join(scratch, "state", "server.pid"), `${process.pid}\n`);
      const started = await run("start", { HERDR_PLUGIN_ROOT: scratch, PORT: undefined });
      expect([started.exitCode, started.out.includes("instead")]).toEqual([1, false]);
      expect(started.err).toContain(`Ovis is running at http://127.0.0.1:${ours.port} (pid ${process.pid}) but cannot reach herdr: herdr socket unreachable`);
      expect([readFileSync(join(scratch, ".config", "ovis", "plugin-port"), "utf8"), readFileSync(join(scratch, "state", "server.pid"), "utf8")]).toEqual([`${ours.port}\n`, `${process.pid}\n`]);
    });

    let afterBridge = -1;
    await withServer((req) => {
      if (new URL(req.url).searchParams.get("scope") === "bridge") { afterBridge = 0; return Response.json(BRIDGE_HEALTH); }
      if (afterBridge >= 0 && afterBridge++ >= 1) return Response.json(APP_HEALTH);
      return jsonError("connect_failed", 502, "herdr socket unreachable");
    }, async (ours) => {
      keepPort(ours.port!);
      writeFile(join(scratch, "state", "server.pid"), `${process.pid}\n`);
      const started = await run("start", { HERDR_PLUGIN_ROOT: scratch, PORT: undefined });
      expect([started.exitCode, started.err.includes("cannot reach herdr"), started.out.includes(`Ovis already running at http://127.0.0.1:${ours.port}`)]).toEqual([0, false, true]);
    });
  }, 60_000);
});

describe("stop and hand-run state dir", () => {
  it("handles desktop command refusal, legacy plugin id stop, bare pid file, recycled pid, and process group wait", async () => {
    const desk = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    try {
      writeFile(join(scratch, "state", "server.pid"), `${desk.pid}\n`);
      const s1 = await run("stop", { OVIS_DESKTOP_COMMAND: "1", PORT: "1" });
      expect([s1.exitCode, s1.out, s1.err, isAlive(desk.pid!)]).toEqual([1, "", "The Ovis app stops its own server: quit the app from its menu or tray.\n", true]);
      rmSync(join(scratch, "state", "server.pid"));
      const s2 = await run("start", { OVIS_DESKTOP_COMMAND: "1", PORT: "1" });
      expect([s2.exitCode, s2.err, existsSync(join(scratch, "state", "server.pid"))]).toEqual([1, "The Ovis app starts its own server: open the app.\n", false]);
    } finally { try { process.kill(-desk.pid!, "SIGKILL"); } catch {} }

    const plugins = join(scratch, "plugins"), legacy = join(plugins, "devswha.herdr-web-ui");
    const legSrv = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    try {
      recordStarted(legacy, legSrv.pid!);
      const stopped = await run("stop", { HERDR_PLUGIN_STATE_DIR: join(plugins, "devswha.ovis"), PORT: "1" });
      expect([stopped.exitCode, existsSync(join(legacy, "server.pid")), isAlive(legSrv.pid!)], stopped.err).toEqual([0, false, false]);
    } finally { try { process.kill(-legSrv.pid!, "SIGKILL"); } catch {} }

    const other = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    try {
      writeFile(join(scratch, "state", "server.pid"), `${other.pid}\n`);
      expect([(await run("stop", { PORT: "1" })).exitCode, isAlive(other.pid!)]).toEqual([1, true]);
      writeFile(join(scratch, "state", "server.owner"), JSON.stringify({ pid: other.pid, birth: fakeEarlierBirth() }));
      const rec = await run("stop", { PORT: "1" });
      expect([rec.exitCode, isAlive(other.pid!), existsSync(join(scratch, "state", "server.pid"))], rec.err).toEqual([0, true, false]);
      expect(rec.out).toContain(`Ovis is not running (pid ${other.pid} now belongs to another process)`);
    } finally { try { process.kill(-other.pid!, "SIGKILL"); } catch {} }

    const slow = spawn("sh", ["-c", "trap 'sleep 1; exit 0' TERM; while :; do sleep 0.1; done"], { detached: true, stdio: "ignore" });
    recordStarted(join(scratch, "state"), slow.pid!);
    const t0 = Date.now(), stopped = await run("stop");
    expect([stopped.exitCode, stopped.out.includes(`stopped Ovis (pid ${slow.pid})`), existsSync(join(scratch, "state", "server.pid"))], stopped.err).toEqual([0, true, false]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
    expect(() => process.kill(-slow.pid!, 0)).toThrow();
  }, 30_000);

  it.skipIf(platform() !== "linux" || !Bun.which("setsid"))("counts an exited, unreaped server as gone on stop", async () => {
    const parent = spawn("sh", ["-c", `setsid sh -c 'echo $$; exec sleep 0.2' & exec sleep 30`], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      const pid = Number(await new Promise<string>((resolve) => parent.stdout!.once("data", (c) => resolve(String(c).trim()))));
      const stat = () => readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ")[0];
      for (const deadline = Date.now() + 5_000; stat() !== "Z" && Date.now() < deadline;) await Bun.sleep(20);
      expect(stat()).toBe("Z");
      expect(() => process.kill(-pid, 0)).not.toThrow();
      recordStarted(join(scratch, "state"), pid);
      const t0 = Date.now(), stopped = await run("stop");
      expect([stopped.exitCode, stopped.out.includes(`stopped Ovis (pid ${pid})`), existsSync(join(scratch, "state", "server.pid"))], stopped.err).toEqual([0, true, false]);
      expect(Date.now() - t0).toBeLessThan(5_000);
    } finally { parent.kill("SIGKILL"); }
  }, 30_000);

  it("resolves hand-run state dir across XDG, legacy checkout, and platforms", async () => {
    const legacy = () => join(scratch, ".local", "state", "herdr-web-ui");
    const managed = (base = join(scratch, ".local", "state")) => join(base, "herdr", "plugins", "devswha.ovis");
    const byHand = (extra: Record<string, string | undefined> = {}) => run("status", { HERDR_PLUGIN_STATE_DIR: undefined, PORT: "1", ...extra });

    writeFile(join(managed(join(scratch, "state-home")), "server.pid"), `${process.pid}\n`);
    expect((await byHand({ XDG_STATE_HOME: join(scratch, "state-home") })).out).toContain(`down http://127.0.0.1:1 (pid ${process.pid})`);

    writeFile(join(legacy(), "server.pid"), "999999999\n");
    writeFile(join(managed(), "server.pid"), `${process.pid}\n`);
    expect((await byHand()).out).toContain(`(pid ${process.pid})`);

    const other = Bun.spawn(["sleep", "30"]);
    try {
      writeFile(join(legacy(), "server.pid"), `${other.pid}\n`);
      expect((await byHand()).out).toContain(`(pid ${other.pid})`);
    } finally { other.kill(); }

    rmSync(managed(), { recursive: true, force: true });
    writeFile(join(legacy(), "server.pid"), `${process.pid}\n`);
    expect((await byHand()).out).toContain(`(pid ${process.pid})`);

    expect(herdrStateDir({ XDG_STATE_HOME: "/x" }, "linux", "/h")).toBe(join("/x", "herdr"));
    expect(herdrStateDir({}, "darwin", "/h")).toBe(join("/h", ".local", "state", "herdr"));
    expect(herdrStateDir({ LOCALAPPDATA: "C:/L" }, "win32", "/h")).toBe(join("C:/L", "herdr"));
    expect(herdrStateDir({ USERPROFILE: "C:/U" }, "win32", "/h")).toBe(join("C:/U", "AppData", "Local", "herdr"));
  });
});

describe("ovis join, desktop approvals, and token logout", () => {
  it("validates invites from file, stdin, env, and rejects bad/mismatched ones before contacting server", async () => {
    const env = { HOST: "127.0.0.1", PORT: "1", OVIS_STATE_DIR: join(scratch, "app-state") };
    const line = (await newInvite("https://account.ovis.sh", "acct_1", null)).line;
    const payload = line.slice("ovis-join:1:".length);
    const file = join(scratch, "invite");
    writeFile(file, `${line}\n`, 0o600);
    for (const [args, stdin] of [[["--invite-file", file, "--json"], undefined], [["-", "--json"], ` ${line}\n`]] as const) {
      const res = await run("join", env, { args: [...args], ...stdin === undefined ? {} : { stdin } });
      expect([args, res.exitCode]).toEqual([args, 13]);
      expect(JSON.parse(res.out)).toMatchObject({ ok: false, error: "not_running" });
      expect(res.err).toContain("Ovis is not running on this PC.");
      for (const t of [res.out, res.err]) expect(t).not.toContain(payload.slice(-60));
    }
    writeFileSync(file, `ovis-invite:1:acct_1:${"Q".repeat(42)}w\n`);
    const wrong = await run("join", env, { args: ["--invite-file", file] });
    expect([wrong.exitCode, wrong.out.includes("That is not an Ovis invite")]).toEqual([3, true]);
    writeFileSync(file, `${(await newInvite("https://account.test", "acct_1", null)).line}\n`);
    const elsewhere = await run("join", env, { args: ["--invite-file", file, "--json"] });
    expect([elsewhere.exitCode, (JSON.parse(elsewhere.out) as { error: string }).error]).toEqual([3, "invite_invalid"]);
    expect((await run("join", env, { args: [] })).exitCode).toBe(2);
    expect((await run("join", { ...env, OVIS_INVITE: line }, { args: ["--json"] })).exitCode).toBe(13);
  });

  it("does not send a desktop approval request after listener withdrawal during health", async () => {
    const record = join(scratch, "desktop.json");
    const withdraw = recordDesktopListener(record, process.pid);
    const requests: string[] = [];
    try {
      await withServer((req) => {
        const path = new URL(req.url).pathname;
        requests.push(path);
        if (path === "/api/health") { withdraw(); return Response.json(APP_HEALTH); }
        return Response.json({ pairings: [], joins: [] });
      }, async (server) => {
        writeSaved(record, { port: Number(server.port), server: { pid: process.pid, ready: true, bun: process.execPath, started: processStartSync(process.pid) } });
        const result = await run("approve", { PORT: String(server.port), OVIS_DESKTOP_COMMAND: "1", OVIS_DESKTOP_COMMAND_RECORD: record });
        expect([requests, result.exitCode]).toEqual([["/api/health"], 1]);
      });
    } finally { withdraw(); }
  });

  it.skipIf(process.platform === "win32").each(["restart", "proxy"] as const)("keeps a typed desktop approval on the original local server (%s)", async (scenario) => {
    const record = join(scratch, "desktop.json");
    const direct: string[] = [], proxied: string[] = [];
    const answer = (seen: string[]) => async (req: Request) => {
      switch (new URL(req.url).pathname) {
        case "/api/health": return Response.json(APP_HEALTH);
        case "/api/relay/pairings": return Response.json({ pairings: [] });
        case "/api/relay/joins": return Response.json({ joins: [{ id: "j1", label: "Fixture phone" }] });
        case "/api/relay/join": seen.push(await req.text()); return new Response(null, { status: 204 });
        default: return new Response(null, { status: 404 });
      }
    };
    const server = serveOffRealPorts({ hostname: "127.0.0.1", port: 0, fetch: answer(direct) });
    const proxy = serveOffRealPorts({ hostname: "127.0.0.1", port: 0, fetch: answer(proxied) });
    const next = scenario === "restart" ? Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { env: process.env, stdin: "ignore" }) : null;
    const save = (pid: number) => { writeSaved(record, { port: server.port, server: { pid, ready: true, bun: process.execPath, started: processStartSync(pid) } }); return recordDesktopListener(record, pid); };
    let withdraw = save(process.pid), out = "", typed = false, reply: ReturnType<typeof setTimeout> | undefined;
    const child = Bun.spawn([process.execPath, "scripts/plugin.ts", "approve"], {
      cwd: ROOT, timeout: 6_000, killSignal: "SIGKILL",
      env: launchEnv({ PORT: String(server.port), OVIS_DESKTOP_COMMAND: "1", OVIS_DESKTOP_COMMAND_RECORD: record, ...(scenario === "proxy" ? { HTTP_PROXY: proxy.url.origin, http_proxy: proxy.url.origin, NO_PROXY: "", no_proxy: "" } : {}) }),
      terminal: { cols: 80, rows: 24, data(terminal, bytes) {
        out += new TextDecoder().decode(bytes);
        if (typed || !out.endsWith("leave it waiting: ")) return;
        typed = true;
        if (next !== null) { withdraw(); withdraw = save(next.pid); }
        reply = setTimeout(() => terminal.write("123456\n"), 1_550);
      } },
    });
    try {
      const exit = await child.exited;
      expect(typed, out).toBe(true);
      expect({ direct, proxied, exit }, out).toEqual({ direct: scenario === "proxy" ? ['{"id":"j1","digits":"123456"}'] : [], proxied: [], exit: scenario === "proxy" ? 0 : 1 });
    } finally {
      clearTimeout(reply); child.terminal?.close();
      if (next !== null) { next.kill(); await next.exited; }
      withdraw(); await server.stop(true); await proxy.stop(true);
    }
  }, 8_000);

  it.skipIf(process.platform === "win32").each([["ASCII", "logout-fixture-token"], ["Unicode", "logout-fixture-🔒"]] as const)("logout reads a healthy %s token-protected server without printing the token", async (_enc, token) => {
    const { pairingPc } = await import("../server/account/pairing.test-helpers.ts");
    const unix = join(scratch, "herdr.sock");
    const herdr = fakeHerdrSocket(unix, { end: true });
    try {
      await withEnv({ HERDR_SOCKET: unix }, async () => {
        const pc = await pairingPc({ startRelay: false, server: { token, accountOpensAll: true } });
        try {
          expect(await pc.local("/api/health")).toMatchObject({ status: 200, body: { ok: true, auth: { reason: "token_required" } } });
          expect((await pc.local("/api/account/status")).status).toBe(401);
          const res = await run("logout", { HOST: "127.0.0.1", PORT: String(pc.app.port), OVIS_STATE_DIR: pc.stateDir, OVIS_TOKEN: token, OVIS_PROFILE: undefined, OVIS_PREVIEW: undefined, OVIS_ACCOUNT_OPENS_ALL: "1", BUN_CONFIG_VERBOSE_FETCH: "curl" }, { timeout: 5_000 });
          expect([res.exitCode, res.out.includes(token), res.err.includes(token), res.out.includes("This PC is in no Ovis account.")], res.out + res.err).toEqual([0, false, false, true]);
        } finally { await pc.close(); }
      });
    } finally { herdr.stop(true); }
  });
});

describe("the devices status lists apart", () => {
  const GROUPS = { unlinked: [{ id: "6a1f0c9e2b7d4a10", label: "Old phone" }], own_word: [{ id: "0d4c1b7a9e2f3c58", label: "Tab\u001b]0;let\u0007let" }, { id: "1e5d2c8b0a3f4d69", label: "Laptop" }] };
  const baseEnv = () => ({ HOST: "127.0.0.1", HERDR_PLUGIN_CONFIG_DIR: configDir, OVIS_STATE_DIR: join(scratch, "app-state"), OVIS_TOKEN: "" });
  const devLines = (out: string) => out.split("\n").filter((l) => /^(relay )?devices /.test(l));
  const notice = (out: string) => out.split("\n").filter((l) => l.startsWith("account devices: "));

  async function statusAnswering(answers: readonly Record<string, unknown>[], token: string) {
    writeFileSync(join(configDir, ".env"), "PORT=9\n");
    const asked = join(scratch, "asked");
    rmSync(asked, { force: true });
    const plugin = JSON.stringify(join(ROOT, "scripts", "plugin.ts"));
    const child = Bun.spawn([process.execPath, "-e", `import { appendFileSync } from "node:fs";
const answers = ${JSON.stringify(answers)};
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  appendFileSync(${JSON.stringify(asked)}, \`\${new URL(request.url).pathname} \${request.headers.get("authorization") ?? "none"}\\n\`);
  return Response.json(answers.length > 1 ? answers.shift() : answers[0]);
};
process.argv = [process.execPath, ${plugin}, "status"];
await (await import(${plugin})).runPlugin();`], { cwd: ROOT, stdout: "pipe", stderr: "pipe", env: launchEnv({ ...baseEnv(), OVIS_TOKEN: token }) });
    const [out, err, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect([exitCode, out.split("\n")[0]], err).toEqual([0, "running http://127.0.0.1:9"]);
    return { out, asked: readFileSync(asked, "utf8") };
  }

  it("formats --json for running, down, and strict/unreadable account state", async () => {
    const serverId = "0123456789abcdef0123456789abcdef";
    await withServer((req) => {
      const p = new URL(req.url).pathname;
      if (p === "/api/health") return Response.json({ ...APP_HEALTH, account_devices: { unlinked: [], own_word: [] }, relay: { phase: "connecting" } });
      if (p === "/api/account/status") return Response.json({ account: null, members: 0, waiting_for_add: true });
      if (p === "/api/relay") return Response.json({ phase: "connecting", blocked: null, server_id: serverId });
      return new Response(null, { status: 404 });
    }, async (s) => {
      writeFileSync(join(configDir, ".env"), `PORT=${s.port}\n`);
      const res = await run("status", { ...baseEnv(), OVIS_TOKEN: "the-token" }, { args: ["--json"] });
      expect([res.exitCode, res.out.split("\n").length, res.out.includes("the-token")], res.err).toEqual([0, 2, false]);
      const said = JSON.parse(res.out) as Record<string, unknown>;
      expect({ ...said, version: typeof said["version"] }).toEqual({ version: "string", running: true, server_id: serverId, relay: { on: true, connected: false, phase: "connecting" }, account: null, account_known: true, waiting_for_add: true, problem: null });
    });

    const down = await run("status", { HOST: "127.0.0.1", PORT: "1", OVIS_STATE_DIR: join(scratch, "app-state") }, { args: ["--json"] });
    const downObj = JSON.parse(down.out) as Record<string, unknown>;
    expect([down.exitCode, { ...downObj, version: typeof downObj["version"] }]).toEqual([0, { version: "string", running: false, server_id: null, relay: null, account: null, account_known: false, waiting_for_add: null, problem: null }]);

    const WHY = "This PC cannot read /home/me/.herdr/account-pc.json (EACCES)";
    await withServer((req) => {
      const p = new URL(req.url).pathname;
      if (p === "/api/health") return Response.json({ ...APP_HEALTH, auth: { required: true, authenticated: false, reason: "strict" }, relay: { phase: "online" } });
      if (p === "/api/account/status") return Response.json({ error: { code: "strict", message: "This PC cannot read its safety log", reason: WHY } }, { status: 403 });
      return new Response(null, { status: 404 });
    }, async (s) => {
      writeFileSync(join(configDir, ".env"), `PORT=${s.port}\n`);
      expect(JSON.parse((await run("status", baseEnv(), { args: ["--json"] })).out)).toMatchObject({ account: null, account_known: false, problem: WHY });
    });
  });

  it("prints device groups, short account id, empty groups, and auth-refusal notices without leaking tokens", async () => {
    const asked: (string | null)[] = [];
    await withServer((req) => {
      if (new URL(req.url).pathname !== "/api/health") return new Response(null, { status: 404 });
      asked.push(req.headers.get("authorization"));
      return Response.json({ ...APP_HEALTH, account_devices: GROUPS });
    }, async (s) => {
      writeFileSync(join(configDir, ".env"), `PORT=${s.port}\n`);
      const res = await run("status", baseEnv());
      expect([res.exitCode, devLines(res.out), asked], res.err).toEqual([0, [
        "relay devices outside the account: Old phone (6a1f0c9e2b7d4a10)",
        "devices that joined the account on their own word: Tab]0;letlet (0d4c1b7a9e2f3c58), Laptop (1e5d2c8b0a3f4d69)",
      ], [null]]);
    });

    await withServer((req) => {
      const p = new URL(req.url).pathname;
      if (p === "/api/account/status") return Response.json({ account: "acct_0123456789abcdef", members: 2 });
      return p === "/api/health" ? Response.json({ ...APP_HEALTH, account_devices: { unlinked: [], own_word: [] } }) : new Response(null, { status: 404 });
    }, async (s) => {
      writeFileSync(join(configDir, ".env"), `PORT=${s.port}\n`);
      const res = await run("status", baseEnv());
      expect(res.out.split("\n").filter((l) => l.startsWith("account: "))).toEqual(["account: acct_0123456 (2 devices)"]);
      expect(devLines(res.out)).toEqual(["relay devices outside the account: none", "devices that joined the account on their own word: none"]);
    });

    asked.length = 0;
    await withServer((req) => { asked.push(req.headers.get("authorization")); return new URL(req.url).pathname === "/api/health" ? Response.json(APP_HEALTH) : new Response(null, { status: 404 }); }, async (s) => {
      writeFileSync(join(configDir, ".env"), `PORT=${s.port}\n`);
      const res = await run("status", { ...baseEnv(), OVIS_TOKEN: "the-token" });
      expect([res.out.split("\n")[0], devLines(res.out), asked]).toEqual([`running http://127.0.0.1:${s.port}`, [], [null]]);
    });

    const tok = await statusAnswering([{ ...APP_HEALTH, auth: { required: true, authenticated: false, reason: "token_required" } }, { ...APP_HEALTH, account_devices: GROUPS }], "the-token");
    expect([tok.asked, devLines(tok.out), notice(tok.out).length, notice(tok.out)[0]?.includes("token"), tok.out.includes("the-token")]).toEqual(["/api/health none\n", [], 1, true, false]);

    const ctrl = await statusAnswering([{ ...APP_HEALTH, account_devices: { unlinked: [{ id: "6a1f0c9e\n2b7d4a10", label: "Old phone" }], own_word: [{ id: "0d4c1b7a\u001b[2J9e2f3c58", label: "Tab" }] } }], "");
    expect(devLines(ctrl.out)).toEqual(["relay devices outside the account: Old phone (6a1f0c9e2b7d4a10)", "devices that joined the account on their own word: Tab (0d4c1b7a[2J9e2f3c58)"]);

    for (const auth of [{ required: true, authenticated: false, reason: "pairing_required" }, { required: false, authenticated: true, via: "open", role: "drive" }]) {
      const r = await statusAnswering([{ ...APP_HEALTH, auth }], "");
      expect([r.asked, devLines(r.out), notice(r.out).length, notice(r.out)[0]?.includes("token")]).toEqual(["/api/health none\n", [], 1, false]);
    }
  });
});

describe("add, login, CLI flags, and Step 2 commands", () => {
  it("aliases add/login to link and forwards commands to an installed release", async () => {
    expect(COMMAND_ALIASES).toEqual({ add: "link", login: "link" });
    await withServer((req) => {
      const p = new URL(req.url).pathname;
      if (p === "/api/health") return Response.json(APP_HEALTH);
      if (p === "/api/account/status") return Response.json({ account: "acct_1", unlinked: [], removals: [], adds: [], blocked: [] });
      return new Response(null, { status: 404 });
    }, async (s) => {
      writeFileSync(join(configDir, ".env"), `PORT=${s.port}\n`);
      const env = { HOST: "127.0.0.1", HERDR_PLUGIN_ROOT: ROOT, HERDR_PLUGIN_CONFIG_DIR: configDir, OVIS_STATE_DIR: join(scratch, "app-state"), OVIS_TOKEN: "" };
      for (const name of ["link", "add", "login"]) {
        const res = await run(name, env);
        expect([name, res.out, res.exitCode], res.err).toEqual([name, "This PC is already in an Ovis account (acct_1).\n", 0]);
      }
      installTestRelease(ROOT, s.port!, join(scratch, "app-state"), 'console.log("active release", process.argv.slice(2).join(" "));');
      for (const name of ["add", "login"]) {
        const res = await run(name, env);
        expect([res.out, res.exitCode], res.err).toEqual(["active release link\n", 0]);
      }
      installTestRelease(ROOT, s.port!, join(scratch, "app-state"), 'console.log("active release", process.argv.slice(2).join(" ")); process.exit(3);');
      const later = await run("a-later-command", env);
      expect([later.out, later.exitCode], later.err).toEqual(["active release a-later-command\n", 3]);
    });
  });

  it("takes code back when output pipe closes (broken pipe)", async () => {
    const key = generateKeyPair();
    const calls: string[] = [];
    let codes = 0, cancelled: (() => void) | null = null;
    const taken = new Promise<void>((resolve) => { cancelled = resolve; });
    await withServer((req) => {
      const p = new URL(req.url).pathname;
      if (p === "/api/health") return Response.json(APP_HEALTH);
      calls.push(`${req.method} ${p}`);
      if (p === "/api/relay") return Response.json({ phase: "online", blocked: null });
      const soon = new Date(Date.now() + 1_000).toISOString();
      if (p === "/api/relay/code") return Response.json({ code: `ABCD-EFGH-J${++codes}`, expires_at: soon, server_id: "0123456789abcdef0123456789abcdef" });
      if (p === "/api/relay/offer") return Response.json({ url: encodeOffer({ v: 1, server_id: "0123456789abcdef0123456789abcdef", server_public_key: exportPublicKey(key.publicKey), relay: "wss://relay.ovis.sh", code: "123456" }, "https://app.ovis.sh"), expires_at: soon });
      if (p === "/api/devices/pair/cancel") { cancelled?.(); return Response.json({ ok: true, cancelled: true }); }
      return new Response(null, { status: 404 });
    }, async (s) => {
      writeFileSync(join(configDir, ".env"), `PORT=${s.port}\n`);
      const child = Bun.spawn(["sh", "-c", "bun scripts/plugin.ts link --code | head -n 2"], {
        cwd: ROOT, stdout: "pipe", stderr: "pipe",
        env: launchEnv({ HOST: "127.0.0.1", HERDR_PLUGIN_ROOT: ROOT, HERDR_PLUGIN_CONFIG_DIR: configDir, OVIS_STATE_DIR: join(scratch, "app-state"), OVIS_TOKEN: "" }),
      });
      try {
        const outcome = await within(Promise.race([taken.then(() => "taken back"), child.exited.then(() => "left valid")]), "broken pipe cancel", 15_000);
        expect([outcome, calls.filter((c) => c === "POST /api/relay/offer").length], await new Response(child.stderr).text()).toEqual(["taken back", 2]);
      } finally { child.kill(); await child.exited; }
    });
  }, 30_000);

  it("handles --help, --version, unknown commands/flags, bare invocation, and Step 2 flags", async () => {
    const env = { HERDR_PLUGIN_CONFIG_DIR: configDir };
    const unk = await run("constructor", { ...env, OVIS_ACCOUNT_OPENS_ALL: "1" });
    expect([unk.exitCode, unk.out, unk.err]).toEqual([2, "", "ovis: unknown command constructor\nRun ovis --help for the commands.\n"]);
    const help = await run("--help", { ...env, OVIS_ACCOUNT_OPENS_ALL: "1" });
    expect([help.exitCode, help.err]).toEqual([0, ""]);
    for (const line of ["  login      Add this PC to your Ovis account (also: add)", "  logout     ", "  recover    ", "  confirm    "]) expect(help.out).toContain(line);

    expect(await run("stop", env, { args: ["--help"] })).toMatchObject({ exitCode: 0, out: "Usage: ovis stop\n\nStop Ovis on this PC\n" });
    expect(await run("login", env, { args: ["--aprove"] })).toMatchObject({ exitCode: 2, out: "", err: "ovis login: unknown flag --aprove\nRun ovis login --help for what it takes.\n" });
    expect(await run("--version", env)).toMatchObject({ exitCode: 0, out: `${builtVersion(ROOT)}\n` });

    const bare = Bun.spawn(["bun", "scripts/plugin.ts"], { cwd: ROOT, env: launchEnv({ ...env, PORT: String(quietPort()) }), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    expect([await bare.exited, (await new Response(bare.stdout).text()).split(" ")[0]]).toEqual([0, "down"]);

    for (const cmd of ["recover", "confirm"]) {
      const off = await run(cmd, { ...env, OVIS_ACCOUNT_OPENS_ALL: "0" });
      expect([off.exitCode, off.err]).toEqual([2, `ovis: unknown command ${cmd}\nRun ovis --help for the commands.\n`]);
      expect((await run("--help", { ...env, OVIS_ACCOUNT_OPENS_ALL: "0" })).out).not.toContain(cmd);
    }

    const state = join(scratch, "app-state");
    mkdirSync(state, { recursive: true, mode: 0o700 });
    writeFile(join(state, "local-confirm.json"), JSON.stringify({ port: 41234 }), 0o600);
    for (const flag of [undefined, "1", "", "false"]) {
      const res = await run("confirm", { ...env, OVIS_ACCOUNT_OPENS_ALL: flag, OVIS_STATE_DIR: state, DISPLAY: undefined, WAYLAND_DISPLAY: undefined });
      expect({ code: res.exitCode, out: res.out }).toEqual({ code: process.platform === "linux" ? 0 : 1, out: expect.stringContaining(process.platform === "linux" ? "http://127.0.0.1:41234/" : "Linux") });
    }

    const opened = join(scratch, "opened");
    writeExecutable(join(scratch, "bin", "xdg-open"), `#!/bin/sh\nprintf '%s\\n' "$@" >> "${opened}"\n`);
    const way = await run("confirm", { ...env, OVIS_ACCOUNT_OPENS_ALL: "1", OVIS_STATE_DIR: state, DISPLAY: undefined, WAYLAND_DISPLAY: "wayland-0" });
    if (process.platform === "linux") {
      expect(way.exitCode).toBe(0);
      await waitForFile(opened, () => existsSync(opened) && readFileSync(opened, "utf8").endsWith("\n"));
      expect(readFileSync(opened, "utf8")).toBe("http://127.0.0.1:41234/\n");
    } else expect(way.exitCode).toBe(1);

    writeFileSync(join(configDir, ".env"), "OVIS_ACCOUNT_OPENS_ALL=1\n");
    const rec = await run("recover", { ...env, OVIS_ACCOUNT_OPENS_ALL: "0" });
    expect(rec.exitCode).toBe(1);
    expect(rec.out).toMatch(/recovery socket|desktop app/);
  }, 30_000);
});

describe.skipIf(platform() === "win32")("a machine profile, under the fleet preview", () => {
  type Call = { door: "socket" | "tcp"; call: string; host: string | null; origin: string | null };
  const homes: string[] = [];
  const walked = () => {
    const parent = platform() === "win32" || trustRefusal(realpathSync(tmpdir()), profileGroups(), true) === null ? tmpdir() : "/tmp";
    const home = mkdtempSync(join(parent, "ovis-plugin-profile-"));
    homes.push(home);
    return home;
  };
  afterEach(() => { for (const h of homes.splice(0)) { chmodSync(h, 0o700); rmSync(h, { recursive: true, force: true }); } });

  const TOKEN = "plugin-profile-test-token";
  const ENGINE_DOWN = { ok: true, auth: { required: false, authenticated: true, via: "local", role: "drive" }, machine_profile: { engine: "herdr", runtime_down: true, reason: "herdr is not running for the selected session" } };

  function profilePc(record: Record<string, unknown> | string = { door: 1 }, more: { owner?: (path: string) => Response | undefined; at?: string; named?: string; tcp?: true | Record<string, unknown>; linked?: true; folderMode?: number; parentMode?: number } = {}) {
    const calls: Call[] = [], bearers: string[] = [];
    const home = walked(), state = join(home, "state");
    mkdirSync(join(state, "serve.lock"), { recursive: true, mode: 0o700 });
    chmodSync(state, 0o700);
    const own = join(realpathSync(state), "serve.sock");
    const socket = more.at ?? (more.linked ? join(home, "elsewhere.sock") : own);
    mkdirSync(dirname(socket), { recursive: true });
    rmSync(socket, { force: true });
    const seen = (door: Call["door"], req: Request) => {
      const p = new URL(req.url).pathname;
      calls.push({ door, call: `${req.method} ${p}`, host: req.headers.get("host"), origin: req.headers.get("origin") });
      bearers.push(`${door} ${req.method} ${p} ${req.headers.has("authorization") ? "with" : "without"} authorization`);
      return p;
    };
    const owner = Bun.serve({ unix: socket, fetch(req) {
      const p = seen("socket", req);
      const instead = more.owner?.(p);
      if (instead !== undefined) return instead;
      if (p === "/api/health") return Response.json({ ...APP_HEALTH, auth: { required: false, authenticated: true, via: "local", role: "drive" }, machine_profile: { engine: "herdr", runtime_down: false, reason: null } });
      if (p === "/api/account/status") return Response.json({ account: "acct_1", unlinked: [], removals: [], adds: [], blocked: [] });
      if (p === "/api/relay/pairings") return Response.json({ pairings: [] });
      return new Response(null, { status: 404 });
    } });
    chmodSync(socket, 0o600);
    if (more.linked) symlinkSync(socket, own);
    const tcp = serveOffRealPorts({ hostname: "127.0.0.1", port: 0, fetch(req) {
      if (seen("tcp", req) === "/api/health") return Response.json(more.tcp === undefined ? { ok: true } : more.tcp === true ? APP_HEALTH : more.tcp);
      return jsonError("unauthorized", 401, "Unauthorized");
    } });
    writeFileSync(join(state, "serve.lock", "http.json"), typeof record === "string" ? record : JSON.stringify({ port: tcp.port, hostname: "127.0.0.1", socket: more.named ?? (more.linked ? own : socket), ...record }));
    if (more.folderMode !== undefined) chmodSync(state, more.folderMode);
    if (more.parentMode !== undefined) chmodSync(home, more.parentMode);
    const settings = (lines = "") => writeFileSync(join(configDir, ".env"), `PORT=${tcp.port}\n${lines}`);
    settings();
    const env: Record<string, string | undefined> = { HOST: "127.0.0.1", HERDR_PLUGIN_ROOT: ROOT, HERDR_PLUGIN_CONFIG_DIR: configDir, OVIS_STATE_DIR: state, OVIS_TOKEN: TOKEN, OVIS_PROFILE: "machine", OVIS_PREVIEW: "fleet" };
    return { calls, bearers, port: tcp.port!, socket, state, home, env, settings, stop: async () => { await owner.stop(true); await tcp.stop(true); } };
  }

  const printed = (pc: { socket: string }, ...runs: { out: string; err: string }[]) => {
    const text = runs.map((r) => r.out + r.err).join("");
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(pc.socket);
    return text;
  };

  it("uses owner socket for status/add/pair, sticks to it after record deletion, and omits bearer token", async () => {
    const pc = profilePc();
    try {
      const s = await run("status", pc.env), a = await run("add", pc.env), p = await run("pair", pc.env, { args: ["--approve"] });
      expect([s.out.split("\n")[0], a.out, a.exitCode, p.out, p.exitCode]).toEqual([`running http://127.0.0.1:${pc.port}`, "This PC is already in an Ovis account (acct_1).\n", 0, "No device is waiting to pair.\n", 0]);
      printed(pc, s, a, p);
    } finally { await pc.stop(); }
    expect(pc.calls).toEqual([
      { door: "socket", call: "GET /api/health", host: "localhost", origin: null },
      { door: "socket", call: "GET /api/health", host: "localhost", origin: null },
      { door: "socket", call: "GET /api/account/status", host: "localhost", origin: null },
      { door: "socket", call: "GET /api/health", host: "localhost", origin: null },
      { door: "socket", call: "GET /api/relay/pairings", host: "localhost", origin: "http://localhost" },
      { door: "socket", call: "GET /api/relay/joins", host: "localhost", origin: "http://localhost" },
    ]);

    let record = "";
    const sticky: ReturnType<typeof profilePc> = profilePc({ door: 1 }, { owner: (p) => {
      if (p === "/api/health") rmSync(join(sticky.state, "serve.lock", "http.json"), { force: true });
      if (p === "/api/devices/pair/start") return Response.json({ code: "123456", expires_at: new Date(Date.now() + 600_000).toISOString() });
      return undefined;
    } });
    record = readFileSync(join(sticky.state, "serve.lock", "http.json"), "utf8");
    try {
      for (const [cmd, args] of [["pair", ["--approve"]], ["add", []]] as const) {
        writeFileSync(join(sticky.state, "serve.lock", "http.json"), record);
        printed(sticky, await run(cmd, sticky.env, { args: [...args] }));
      }
    } finally { await sticky.stop(); }
    expect(sticky.calls.filter((c) => c.door === "tcp")).toEqual([]);
    expect(sticky.calls.map((c) => c.call)).toEqual(["GET /api/health", "GET /api/relay/pairings", "GET /api/relay/joins", "GET /api/health", "GET /api/account/status"]);

    const authPc = profilePc({ door: 1 }, { tcp: true });
    try {
      for (const [cmd, args] of [["status", []], ["add", []], ["pair", ["--approve"]]] as const) printed(authPc, await run(cmd, authPc.env, { args: [...args] }));
      expect([authPc.bearers.filter((b) => b.startsWith("tcp")), authPc.bearers.filter((b) => b.includes(" with "))]).toEqual([[], []]);
      expect(authPc.bearers).toContain("socket GET /api/account/status without authorization");
      expect(authPc.bearers).toContain("socket GET /api/relay/pairings without authorization");
      authPc.bearers.length = 0;
      for (const cmd of ["add", "pair"]) printed(authPc, await run(cmd, { ...authPc.env, OVIS_PROFILE: undefined }));
      expect(authPc.bearers).toEqual([
        "tcp GET /api/health without authorization", "tcp GET /api/account/status with authorization",
        "tcp GET /api/health without authorization", "tcp POST /api/devices/pair/start with authorization",
      ]);
    } finally { await authPc.stop(); }
  }, 60_000);

  it("reads OVIS_PREVIEW/OVIS_PROFILE file-over-env, and validates record, switches, and socket permissions", async () => {
    for (const [label, change, lines, door] of [
      ["both in file", { OVIS_PREVIEW: undefined, OVIS_PROFILE: undefined }, "OVIS_PREVIEW=fleet\nOVIS_PROFILE=machine\n", "socket"],
      ["file preview wins", { OVIS_PREVIEW: "other" }, "OVIS_PREVIEW=fleet\n", "socket"],
      ["file clears preview", {}, "OVIS_PREVIEW=\n", "tcp"],
      ["file changes profile", {}, "OVIS_PROFILE=other\n", "tcp"],
    ] as [string, Record<string, string | undefined>, string, "socket" | "tcp"][]) {
      const pc = profilePc();
      try {
        pc.settings(lines);
        const s = await run("status", { ...pc.env, ...change });
        expect([label, s.out.split("\n")[0], pc.calls.map((c) => c.door)]).toEqual([label, `${door === "socket" ? "running" : "down"} http://127.0.0.1:${pc.port}`, [door]]);
        printed(pc, s);
      } finally { await pc.stop(); }
    }

    const elsewhere = join(scratch, "elsewhere", "serve.sock"), linked = join(scratch, "linked-state");
    const ways: [string, Record<string, string | undefined>, Record<string, unknown> | string | null, Parameters<typeof profilePc>[1]?][] = [
      ["socket outside state", {}, { door: 1 }, { at: elsewhere }],
      ["relative socket path", {}, { door: 1 }, { at: elsewhere, named: relative(ROOT, elsewhere) }],
      ["socket via symlinked state", {}, { door: 1 }, { named: join(linked, "serve.sock") }],
      ["no preview", { OVIS_PREVIEW: undefined }, { door: 1 }],
      ["preview list without fleet", { OVIS_PREVIEW: "fleets" }, { door: 1 }],
      ["no profile", { OVIS_PROFILE: undefined }, { door: 1 }],
      ["another profile", { OVIS_PROFILE: "machines" }, { door: 1 }],
      ["no door", {}, {}],
      ["door 2", {}, { door: 2 }],
      ["non-string socket", {}, { door: 1, socket: 7 }],
      ["invalid JSON", {}, "{door: 1"],
      ["missing record", {}, null],
      ["0777 folder with tcp health", {}, { door: 1 }, { folderMode: 0o777, tcp: true }],
      ["linked socket in 0700", {}, { door: 1 }, { linked: true }],
      ["linked socket in 0777", {}, { door: 1 }, { linked: true, folderMode: 0o777 }],
      ["parent 0777", {}, { door: 1 }, { parentMode: 0o777 }],
    ];
    for (const [label, change, record, where] of ways) {
      const pc = profilePc(record ?? "", where);
      if (record === null) rmSync(join(pc.state, "serve.lock", "http.json"));
      rmSync(linked, { force: true }); symlinkSync(pc.state, linked);
      try {
        const env = { ...pc.env, ...change };
        const s = await run("status", env), a = await run("add", env);
        expect([label, s.out.split("\n")[0], a.err, a.exitCode]).toEqual([label, `down http://127.0.0.1:${pc.port}`, `Ovis is not running at http://127.0.0.1:${pc.port}; start it first\n`, 1]);
        printed(pc, s, a);
      } finally { await pc.stop(); }
      const both = !("OVIS_PREVIEW" in change) && !("OVIS_PROFILE" in change);
      expect([label, pc.calls]).toEqual([label, both ? [] : [
        { door: "tcp", call: "GET /api/health", host: `127.0.0.1:${pc.port}`, origin: null },
        { door: "tcp", call: "GET /api/health", host: `127.0.0.1:${pc.port}`, origin: null },
      ]]);
    }
  }, 120_000);

  it("handles FIFO/oversized records, symlinks, hiding .env state dir, engine-down, and socket 401", async () => {
    const pc = profilePc();
    try {
      const recFile = join(pc.state, "serve.lock", "http.json");
      const own = JSON.stringify({ port: pc.port, hostname: "127.0.0.1", socket: join(realpathSync(pc.state), "serve.sock"), door: 1 });
      writeFileSync(recFile, `${own}${" ".repeat(4096)}`);
      expect((await run("status", pc.env)).out.split("\n")[0]).toBe(`down http://127.0.0.1:${pc.port}`);
      rmSync(recFile);
      expect(Bun.spawnSync(["mkfifo", "-m", "600", recFile]).exitCode).toBe(0);
      expect((await run("status", pc.env, { timeout: 20_000 })).out.split("\n")[0]).toBe(`down http://127.0.0.1:${pc.port}`);
      rmSync(recFile); writeFileSync(recFile, own);
      expect((await run("status", pc.env)).out.split("\n")[0]).toBe(`running http://127.0.0.1:${pc.port}`);

      const linked = join(scratch, "linked-state");
      symlinkSync(pc.state, linked);
      expect((await run("status", { ...pc.env, OVIS_STATE_DIR: linked })).out.split("\n")[0]).toBe(`running http://127.0.0.1:${pc.port}`);

      mkdirSync(join(pc.home, "sub", "deeper"), { recursive: true });
      symlinkSync(join(pc.home, "sub", "deeper"), join(pc.home, "via"));
      expect((await run("status", { ...pc.env, OVIS_STATE_DIR: `${join(pc.home, "via")}/../${basename(pc.state)}` })).out.split("\n")[0]).toBe(`running http://127.0.0.1:${pc.port}`);

      const other = join(pc.home, "other-state");
      pc.settings(`OVIS_STATE_DIR=${other}\n`);
      const s = await run("status", pc.env), a = await run("add", pc.env), p = await run("pair", pc.env, { args: ["--approve"] });
      const wayOut = `${join(configDir, ".env")} sets OVIS_STATE_DIR to ${other}, which wins over ${pc.state}. Run it with that profile's HERDR_PLUGIN_CONFIG_DIR, or set the same OVIS_STATE_DIR in the file.\n`;
      const stopped = `Ovis is not running at http://127.0.0.1:${pc.port}; start it first\n${wayOut}`;
      expect([s.out.split("\n")[0], s.err, a.err, a.exitCode, p.err, p.exitCode]).toEqual([`down http://127.0.0.1:${pc.port}`, wayOut, stopped, 1, stopped, 1]);
      printed(pc, s, a, p);
      pc.settings(`OVIS_STATE_DIR=${pc.state}\n`);
      expect((await run("status", pc.env)).out.split("\n")[0]).toBe(`running http://127.0.0.1:${pc.port}`);
    } finally { await pc.stop(); }

    const downPc = profilePc({ door: 1 }, { owner: (p) => p === "/api/health" ? Response.json(ENGINE_DOWN) : undefined });
    try {
      const s = await run("status", downPc.env), a = await run("add", downPc.env);
      expect(s.out.split("\n").slice(0, 2)).toEqual([`running http://127.0.0.1:${downPc.port}`, "engine: down (herdr is not running for the selected session)"]);
      expect([a.out, a.exitCode]).toEqual(["This PC is already in an Ovis account (acct_1).\n", 0]);
      printed(downPc, s, a);
    } finally { await downPc.stop(); }
    expect(downPc.calls.map((c) => `${c.door} ${c.call}`)).toEqual(["socket GET /api/health", "socket GET /api/health", "socket GET /api/account/status"]);

    const tcpDown = profilePc({ door: 1 }, { tcp: ENGINE_DOWN });
    try {
      const env = { ...tcpDown.env, OVIS_PREVIEW: undefined };
      const s = await run("status", env), a = await run("add", env);
      expect([s.out.split("\n")[0], s.out.includes("engine:"), a.err, a.exitCode]).toEqual([`down http://127.0.0.1:${tcpDown.port}`, false, `Ovis is not running at http://127.0.0.1:${tcpDown.port}; start it first\n`, 1]);
    } finally { await tcpDown.stop(); }
    expect(tcpDown.calls.map((c) => `${c.door} ${c.call}`)).toEqual(["tcp GET /api/health", "tcp GET /api/health"]);

    const unauth = profilePc({ door: 1 }, { owner: () => jsonError("unauthorized", 401, "Unauthorized") });
    try {
      const s = await run("status", unauth.env), a = await run("add", unauth.env);
      expect([s.out.split("\n")[0], a.err, a.exitCode]).toEqual([`down http://127.0.0.1:${unauth.port}`, `Ovis is not running at http://127.0.0.1:${unauth.port}; start it first\n`, 1]);
      printed(unauth, s, a);
    } finally { await unauth.stop(); }
    expect(unauth.calls.map((c) => `${c.door} ${c.call}`)).toEqual(["socket GET /api/health", "socket GET /api/health"]);
  }, 60_000);

  it("refuses pair/phone-setup/phone/start side effects on profile, and reaches a real machine profile server", async () => {
    const pairing = (p: string): Response | undefined => p === "/api/devices/pair/start" ? Response.json({ code: "123456", expires_at: new Date(Date.now() + 600_000).toISOString() })
      : p === "/api/access" ? Response.json({ tailscale: { state: "running", serving_url: null, serve_command: "tailscale serve --bg --https=7317 http://127.0.0.1:1" } }) : undefined;
    const pc = profilePc({ door: 1 }, { owner: pairing });
    const tsCalls = join(scratch, "tailscale-calls");
    writeFakeTailscale(join(scratch, "bin"), tsCalls);
    try {
      for (const [cmd, code] of [["pair", 1], ["phone-setup", 0]] as const) {
        const r = await run(cmd, pc.env), text = printed(pc, r);
        expect([cmd, r.exitCode, text.includes("link --code"), text.includes(" add "), text.includes("tailscale serve"), text.includes("open the app's address"), text.includes("Pairing code"), text.includes("App on this PC")]).toEqual([cmd, code, true, true, false, false, false, false]);
      }
      const phone = await run("phone", pc.env), text = printed(pc, phone);
      expect([phone.exitCode, text.includes("link --code"), text.includes("tailscale serve"), existsSync(tsCalls)]).toEqual([0, true, false, false]);
    } finally { await pc.stop(); }
    expect(pc.calls).toEqual([]);

    const root = writeManaged(`require("node:fs").writeFileSync(${JSON.stringify(join(scratch, "spawned"))}, ""); process.exit(1);\n`);
    const badFolder = profilePc({ door: 1 }, { folderMode: 0o777 });
    const asked: string[] = [];
    await withServer((req) => { asked.push(new URL(req.url).pathname); return Response.json(new URL(req.url).searchParams.get("scope") === "bridge" ? BRIDGE_HEALTH : APP_HEALTH); }, async (app) => {
      try {
        writeFileSync(join(configDir, ".env"), `PORT=${app.port}\n`);
        const s = await run("start", badFolder.env);
        expect([s.exitCode, s.out.includes("already running"), s.err.includes("ovis-server serve"), existsSync(join(scratch, "state", "server.pid"))]).toEqual([1, false, true, false]);
      } finally { await badFolder.stop(); }
    });
    expect([asked, badFolder.calls]).toEqual([[], []]);

    const absent = profilePc("");
    try {
      rmSync(join(absent.state, "serve.lock", "http.json"));
      writeFileSync(join(configDir, ".env"), `PORT=${quietPort()}\n`);
      const s = await run("start", { ...absent.env, HERDR_PLUGIN_ROOT: root }, { timeout: 20_000 });
      expect([s.exitCode, s.err.includes("ovis-server serve"), existsSync(join(scratch, "spawned")), existsSync(join(scratch, "state", "server.pid"))]).toEqual([1, true, false, false]);
    } finally { await absent.stop(); }

    const running = profilePc();
    try {
      const s = await run("start", { ...running.env, HERDR_PLUGIN_ROOT: root }, { timeout: 20_000 });
      expect([s.exitCode, s.out.startsWith("Ovis already running at "), existsSync(join(scratch, "spawned"))]).toEqual([0, true, false]);
    } finally { await running.stop(); }

    const { createServer } = await import("../server/index.ts");
    const { RelayService } = await import("../server/relay/service.ts");
    const { FakeAccountService } = await import("../shared/account-service-fake.ts");
    const state = join(walked(), "state");
    mkdirSync(state, { mode: 0o700 });
    const herdr = fakeHerdrSocket(join(scratch, "herdr.sock"));
    try {
      await withEnv({ HERDR_SOCKET: join(scratch, "herdr.sock") }, async () => {
        const account = new FakeAccountService();
        const server = offRealPorts(() => createServer({ profile: "machine", stateDir: state, port: 0, hostname: "127.0.0.1", tailscaleOwner: null, sidecar: false, relay: new RelayService({ stateDir: state, relay: "wss://relay.invalid" }), accountService: { url: "https://account.test", fetch: account.fetch } }));
        try {
          const socket = join(realpathSync(state), "serve.sock");
          writeFile(join(state, "serve.lock", "http.json"), JSON.stringify({ port: server.port, hostname: "127.0.0.1", socket, door: 1 }));
          writeFileSync(join(configDir, ".env"), `PORT=${server.port}\nOVIS_PREVIEW=fleet\nOVIS_PROFILE=machine\n`);
          const env = { HOST: "127.0.0.1", HERDR_PLUGIN_ROOT: ROOT, HERDR_PLUGIN_CONFIG_DIR: configDir, OVIS_STATE_DIR: state, OVIS_TOKEN: TOKEN, OVIS_ACCOUNT_SERVICE_URL: "https://account.test" };
          const status = await run("status", env);
          expect(status.out.split("\n")[0], status.err).toBe(`running http://127.0.0.1:${server.port}`);
          const add = await run("add", env, { args: ["--print"] });
          expect([add.out, add.exitCode], add.err).toEqual(["Adding this PC needs a terminal: the QR code and the code to type are a key to this PC, so they are never written to a pipe, a file or a log. Run ovis add in a terminal (over ssh, run ssh -t).\n", 1]);
          printed({ socket }, status, add);
          herdr.stop(true); rmSync(join(scratch, "herdr.sock"), { force: true });
          const down = await run("status", env);
          expect(down.out.split("\n").slice(0, 2), down.err).toEqual([`running http://127.0.0.1:${server.port}`, "engine: down (herdr is not running for the selected session)"]);
          writeFileSync(join(state, "serve.lock", "http.json"), JSON.stringify({ port: server.port, hostname: "127.0.0.1", socket }));
          expect((await run("status", env)).out.split("\n")[0]).toBe(`down http://127.0.0.1:${server.port}`);
        } finally { await server.stop(); }
      });
    } finally { herdr.stop(true); }
  }, 90_000);
});

describe("pair --approve", () => {
  const FIRST_ASKED_AT = "2026-11-24T09:41:00.000Z";
  const firstAsked = (label: string) => `${label} asks to open this PC (from Ovis account acct_1a2b3c4, asked at 09:41)`;
  const ptySkip = platform() === "win32" || Bun.which("script") === null;

  function atTerminal(port: number, extra: Record<string, string> = {}) {
    const command = platform() === "darwin" ? "script -q /dev/null bun scripts/plugin.ts pair --approve" : "script -qfec 'bun scripts/plugin.ts pair --approve' /dev/null";
    const child = Bun.spawn(["sh", "-c", `cat | ${command}`], { cwd: ROOT, env: launchEnv({ PORT: String(port), ...extra }), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    let screen = "";
    const reading = (async () => { for await (const chunk of child.stdout) screen += Buffer.from(chunk).toString(); })();
    return {
      child, get screen() { return screen; },
      type: (t: string) => { child.stdin.write(t); child.stdin.flush(); },
      shows: async (text: string) => {
        for (const deadline = Date.now() + 20_000; !screen.includes(text);) {
          if (Date.now() > deadline) throw new Error(`the terminal never showed ${JSON.stringify(text)}: ${JSON.stringify(screen)}`);
          await Bun.sleep(25);
        }
      },
      close: async () => { try { child.stdin.end(); } catch {} child.kill(); await reading.catch(() => undefined); },
    };
  }

  function joinServer(opts: { refusal?: "locked" | "strict"; first?: boolean; answer?: (body: { id: string; digits: string }) => Response | undefined } = {}) {
    const typed: { body: unknown; machine: string | null }[] = [];
    const server = serveOffRealPorts({ hostname: "127.0.0.1", port: 0, idleTimeout: 60, async fetch(req) {
      const p = new URL(req.url).pathname;
      if (p === "/api/health") return Response.json(APP_HEALTH);
      if (opts.refusal && p.startsWith("/api/relay/")) return jsonError(opts.refusal, 403, "refused");
      if (p === "/api/relay/pairings") return Response.json({ pairings: [] });
      if (p === "/api/relay/joins") return Response.json({ joins: opts.first
        ? [{ id: "f1", label: "Pixel", asked_at: FIRST_ASKED_AT, left_ms: 80_000, digits: "482913" }, { id: "f2", label: "Galaxy", asked_at: FIRST_ASKED_AT, left_ms: 80_000, digits: "555666" }]
        : [{ id: "j1", label: "Galaxy Tab", asked_at: new Date().toISOString(), left_ms: 60_000 }] });
      if (p === "/api/account/status" && opts.first) return Response.json({ account: "acct_1a2b3c4d5e6f", members: 0 });
      if (p === "/api/relay/join") {
        const body = await req.json() as { id: string; digits: string };
        typed.push({ body, machine: req.headers.get("x-herdr-machine") });
        return opts.answer?.(body) ?? Response.json({ ok: true });
      }
      return new Response(null, { status: 404 });
    } });
    return { server, typed };
  }

  it("handles non-terminal pairings, members joins, locked/strict refusals, first joins, and empty queue", async () => {
    const decisions: unknown[] = [];
    await withServer(async (req) => {
      const p = new URL(req.url).pathname;
      if (p === "/api/health") return Response.json(APP_HEALTH);
      if (p === "/api/relay/pairings") return Response.json({ pairings: [{ id: "p1", label: "Phone one", digits: "111222" }, { id: "p2", label: "Phone two", digits: "333444" }] });
      if (p === "/api/relay/pairing") { decisions.push(await req.json()); return Response.json({ ok: true }); }
      return new Response(null, { status: 404 });
    }, async (s) => {
      const res = await run("pair", { PORT: String(s.port) }, { args: ["--approve"], stdin: "222\n444\n" });
      expect([res.exitCode, res.out, decisions], res.err).toEqual([1, "This is not run in a terminal, so no request can be answered here. Nothing was declined: the requests keep waiting. Run this in a terminal to answer them (over ssh, run ssh -t).\n", []]);
    });

    const j1 = joinServer();
    try {
      const res = await run("pair", { PORT: String(j1.server.port) }, { args: ["--approve"], stdin: "123456\n" });
      expect([res.exitCode, res.out.includes("not run in a terminal"), j1.typed]).toEqual([1, true, []]);
    } finally { await j1.server.stop(true); }

    for (const refusal of ["locked", "strict"] as const) {
      const j = joinServer({ refusal });
      try {
        const res = await run("pair", { PORT: String(j.server.port) }, { args: ["--approve"], stdin: "123456\n" });
        expect([res.exitCode, (res.out + res.err).includes(refusal === "locked" ? "This PC is locked" : "safety log"), j.typed]).toEqual([1, true, []]);
      } finally { await j.server.stop(true); }
    }

    const jf = joinServer({ first: true });
    try {
      const res = await run("pair", { PORT: String(jf.server.port), TZ: "UTC" }, { args: ["--approve"], stdin: "482913\n" });
      expect([res.exitCode, res.out.includes(`${firstAsked("Pixel")}. Run ovis approve in a terminal on this PC and type the six digits Pixel shows.\n`), res.out.includes("This is not run in a terminal"), res.out.includes("No device is waiting"), jf.typed]).toEqual([1, true, true, false, []]);
    } finally { await jf.server.stop(true); }

    await withServer((req) => {
      const p = new URL(req.url).pathname;
      return p === "/api/health" ? Response.json(APP_HEALTH) : p === "/api/relay/pairings" ? Response.json({ pairings: [] }) : new Response(null, { status: 404 });
    }, async (s) => {
      const res = await run("pair", { PORT: String(s.port) }, { args: ["--approve"], stdin: "" });
      expect([res.out, res.exitCode], res.err).toEqual(["No device is waiting to pair.\n", 0]);
    });
  }, 30_000);

  it.skipIf(ptySkip)("discards typed-ahead digits at a real terminal before the question showed", async () => {
    const decisions: unknown[] = [];
    let asked = () => {};
    const typedAhead = new Promise<void>((resolve) => { asked = resolve; });
    await withServer(async (req) => {
      const p = new URL(req.url).pathname;
      if (p === "/api/health") return Response.json(APP_HEALTH);
      if (p === "/api/relay/pairings") { await typedAhead; return Response.json({ pairings: [{ id: "p1", label: "Phone one", digits: "111222" }] }); }
      if (p === "/api/relay/pairing") { decisions.push(await req.json()); return Response.json({ ok: true }); }
      return new Response(null, { status: 404 });
    }, async (s) => {
      const terminal = atTerminal(s.port!);
      try {
        terminal.type("222"); await terminal.shows("222"); asked();
        await terminal.shows("press Enter to decline: ");
        // fixed wait: a line counts only a second and a half after its question showed, by the command's own clock
        await Bun.sleep(1_700);
        terminal.type("\n");
        await terminal.shows("Declined.");
        expect([decisions, terminal.screen.includes("That line answered nothing")]).toEqual([[{ id: "p1", decision: "decline" }], false]);
        terminal.child.stdin.end();
        expect(await terminal.child.exited).toBe(0);
      } finally { await terminal.close(); }
    }, { idleTimeout: 60 });
  }, 40_000);

  it.skipIf(ptySkip)("#28: approves a members join with six digits at a real terminal", async () => {
    const { server, typed } = joinServer();
    const terminal = atTerminal(server.port!);
    try {
      await terminal.shows("Galaxy Tab"); await terminal.shows(": ");
      // fixed wait: a line counts only a second and a half after its question showed, by the command's own clock
      await Bun.sleep(1_700);
      terminal.type("123456\n");
      await terminal.shows("Approved");
      expect(typed).toEqual([{ body: { id: "j1", digits: "123456" }, machine: "1" }]);
      terminal.child.stdin.end();
      expect(await terminal.child.exited).toBe(0);
    } finally { await terminal.close(); await server.stop(true); }
  }, 40_000);

  it.skipIf(ptySkip)("approves and skips first joins at a real terminal without showing digits", async () => {
    const { server, typed } = joinServer({ first: true });
    const terminal = atTerminal(server.port!, { TZ: "UTC" });
    try {
      await terminal.shows(`${firstAsked("Pixel")}. Type the six digits Pixel shows (one wrong entry ends this request), or press Enter to skip: `);
      expect(terminal.screen).not.toMatch(/482|913/);
      // fixed wait: a line counts only a second and a half after its question showed, by the command's own clock
      await Bun.sleep(1_700);
      terminal.type("482913\n");
      await terminal.shows("Pixel is let in; it opens this PC in a moment.");
      await terminal.shows("Galaxy shows (one wrong entry ends this request), or press Enter to skip: ");
      // fixed wait: as above, for the next question
      await Bun.sleep(1_700);
      terminal.type("\n");
      await terminal.shows("Galaxy is left waiting until its time runs out.");
      expect(typed.map((t) => t.body)).toEqual([{ id: "f1", digits: "482913" }]);
      terminal.child.stdin.end();
      expect(await terminal.child.exited).toBe(0);
    } finally { await terminal.close(); await server.stop(true); }
  }, 40_000);

  it.skipIf(ptySkip)("reports wrong digits for a first join at a real terminal", async () => {
    const { server, typed } = joinServer({ first: true, answer: (b) => b.id === "f1" ? jsonError("wrong_digits", 409, "Those are not the digits the new device shows; it was not let in.") : undefined });
    const terminal = atTerminal(server.port!);
    try {
      await terminal.shows("Pixel shows (one wrong entry ends this request), or press Enter to skip: ");
      // fixed wait: a line counts only a second and a half after its question showed, by the command's own clock
      await Bun.sleep(1_700);
      terminal.type("000000\n");
      await terminal.shows("That is not the number Pixel shows, so it was not let in. To try again, have Pixel ask again, then run ovis approve again.");
      expect([terminal.screen.includes("Pixel is let in"), typed.map((t) => t.body)]).toEqual([false, [{ id: "f1", digits: "000000" }]]);
    } finally { await terminal.close(); await server.stop(true); }
  }, 40_000);
});

describe("pair timeouts and relay offer", () => {
  const FAKE_CLOCK = `const armed = new WeakMap();
AbortSignal.timeout = (ms) => { const c = new AbortController(); armed.set(c.signal, { ms, c }); return c.signal; };
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const limit = init.signal ? armed.get(init.signal) : undefined;
  const headers = new Headers(init.headers);
  if (limit) headers.set("x-test-limit", String(limit.ms));
  const response = await realFetch(input, { ...init, headers });
  if (limit && response.headers.get("x-test-past-limit") === "1") limit.c.abort(new DOMException("The operation timed out.", "TimeoutError"));
  return response;
};`;

  it("enforces 15s/5s limits on pair --approve, pair start, and /api/access", async () => {
    const preload = join(scratch, "fake-clock.ts");
    writeFileSync(preload, FAKE_CLOCK);
    const lateServer = (late: string, answer: (p: string) => Response | undefined = () => undefined, reached = () => {}) => {
      const limits: Record<string, string | null> = {};
      return { limits, fetch(req: Request) {
        const p = new URL(req.url).pathname;
        limits[p] = req.headers.get("x-test-limit");
        if (p === "/api/health") return Response.json(APP_HEALTH);
        if (p === late) { reached(); return new Response(new ReadableStream({ start(b) { b.enqueue(new TextEncoder().encode("{")); } }), { headers: { "content-type": "application/json", "x-test-past-limit": "1" } }); }
        return answer(p) ?? new Response(null, { status: 404 });
      } };
    };

    const s1 = lateServer("/api/relay/pairings");
    await withServer(s1.fetch, async (s) => {
      const r = await run("pair", { PORT: String(s.port) }, { args: ["--approve"], stdin: "", timeout: 10_000, preload });
      expect([r.exitCode, r.out, s1.limits["/api/relay/pairings"], r.err]).toEqual([1, "", "15000", `Ovis at http://127.0.0.1:${s.port} did not answer in time; try again\n`]);
    });

    let made = 0;
    const s2 = lateServer("/api/devices/pair/start", undefined, () => { made++; });
    await withServer(s2.fetch, async (s) => {
      const r = await run("pair", { PORT: String(s.port), OVIS_CLI_NAME: undefined }, { timeout: 10_000, preload });
      expect([r.exitCode, r.out, s2.limits["/api/devices/pair/start"], made, r.err.includes("run ovis pair again")]).toEqual([1, "", "5000", 1, true]);
    });

    const s3 = lateServer("/api/access", (p) => p === "/api/devices/pair/start" ? Response.json({ code: "123456", expires_at: "2030-01-01T00:00:00.000Z" }) : undefined);
    await withServer(s3.fetch, async (s) => {
      const r = await run("pair", { PORT: String(s.port) }, { timeout: 10_000, preload });
      expect([r.exitCode, s3.limits["/api/access"], r.out.includes("Pairing code: 123 456"), r.out.includes("open the app's address")], r.err).toEqual([0, "5000", true, true]);
    });
  }, 30_000);

  it.each(["online", "off", "missing", "malformed", "bad-offer"] as const)("pair relay offer (%s)", async (phase) => {
    const key = generateKeyPair();
    let offerRequests = 0;
    await withServer((req, server) => {
      const p = new URL(req.url).pathname;
      if (p === "/api/health") return Response.json(APP_HEALTH);
      if (p === "/api/devices/pair/start") return Response.json({ code: "123456", expires_at: "2030-01-01T00:00:00.000Z" });
      if (p === "/api/access") return Response.json({ tailscale: { serving_url: null } });
      if (p === "/api/relay") {
        if (phase === "missing") return new Response("not found", { status: 404 });
        if (phase === "malformed") return new Response("{", { headers: { "content-type": "application/json" } });
        return Response.json({ phase: phase === "bad-offer" ? "online" : phase });
      }
      if (p === "/api/relay/offer") {
        offerRequests++;
        expect([req.method, req.headers.get("x-herdr-update"), req.headers.get("origin")]).toEqual(["POST", "1", `http://127.0.0.1:${server.port}`]);
        if (phase === "bad-offer") return Response.json({ url: "https://app.ovis.sh/#offer=not-valid" });
        return Response.json({ url: encodeOffer({ v: 1, server_id: "0123456789abcdef0123456789abcdef", server_public_key: exportPublicKey(key.publicKey), relay: "wss://relay.ovis.sh", code: "123456" }, "https://app.ovis.sh"), expires_at: "2030-01-01T00:00:00.000Z" });
      }
      return new Response(null, { status: 404 });
    }, async (s) => {
      const r = await run("pair", { PORT: String(s.port) });
      expect(r.exitCode, r.err).toBe(0);
      if (phase === "online") {
        const printedUrl = r.out.split("\n").find((l) => l.includes("#offer="));
        expect(printedUrl).toBeString();
        const offer = decodeOffer(printedUrl!);
        const m = /Pairing code: (\d{3}) (\d{3})/.exec(r.out);
        expect([offer?.code, m?.[1] + m?.[2], offerRequests, r.out.slice(r.out.indexOf(printedUrl!) + printedUrl!.length).includes("█")]).toEqual(["123456", "123456", 1, true]);
      } else if (phase === "off") {
        expect([r.out.includes("#offer="), r.out.match(/To turn on Ovis relay:/g)?.length, offerRequests]).toEqual([false, 1, 0]);
      } else if (phase === "missing") {
        expect([r.out.includes("Ovis relay"), r.out.includes("To turn on Ovis relay:"), offerRequests]).toEqual([false, false, 0]);
      } else {
        expect([r.err.includes("Could not read Ovis relay pairing:"), r.out.includes("#offer=")]).toEqual([true, false]);
      }
    });
  });
});

describe("a command handed on to the release the app updated to", () => {
  const posix = it.skipIf(process.platform === "win32");
  const plugin = JSON.stringify(join(ROOT, "scripts", "plugin.ts"));
  const releaseScript = join("release-test", "scripts", "plugin.ts");

  function handOn(command: string, { fail = false, group = false, given = join(scratch, "app-state"), settings = "" } = {}) {
    const port = quietPort();
    writeFileSync(join(configDir, ".env"), `PORT=${port}\n${settings}`);
    const pidFile = join(scratch, "release-pid"), notes = join(scratch, "notes"), releaseEnv = join(scratch, "release-env");
    installTestRelease(ROOT, port, join(scratch, "app-state"), `import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => process.exit(3)); process.on("SIGHUP", () => process.exit(4)); process.on("SIGINT", () => process.exit(6));
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); console.log("up"); setInterval(() => {}, 1 << 30);`);
    const child = Bun.spawn([process.execPath, "-e", `import { appendFileSync } from "node:fs";
const spawn = Bun.spawn;
Bun.spawn = (argv, options) => {
  if (!String(argv[1]).endsWith(${JSON.stringify(releaseScript)})) return spawn(argv, options);
  appendFileSync(${JSON.stringify(notes)}, \`spawn \${process.listenerCount("SIGTERM")} \${process.listenerCount("SIGHUP")}\\n\`);
  appendFileSync(${JSON.stringify(releaseEnv)}, JSON.stringify({ state: options.env.OVIS_STATE_DIR, given: options.env.OVIS_PLUGIN_GIVEN_STATE_DIR }));
  ${fail ? 'throw new Error("the release cannot start");' : "return spawn(argv, options);"}
};
process.argv = [process.execPath, ${plugin}, ${JSON.stringify(command)}];
try { await (await import(${plugin})).runPlugin(); } catch (error) { appendFileSync(${JSON.stringify(notes)}, \`threw \${error.message}\\n\`); }
process.kill(process.pid, "SIGTERM"); setInterval(() => {}, 1_000);`], {
      cwd: ROOT, stdout: "pipe", stderr: Bun.file(join(scratch, "stderr")), detached: group,
      env: launchEnv({ HOST: "127.0.0.1", HERDR_PLUGIN_ROOT: ROOT, HERDR_PLUGIN_CONFIG_DIR: configDir, OVIS_STATE_DIR: given, OVIS_TOKEN: "" }),
    });
    const released = () => existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
    return {
      child, released,
      notes: () => existsSync(notes) ? readFileSync(notes, "utf8") : "",
      releaseEnv: () => existsSync(releaseEnv) ? JSON.parse(readFileSync(releaseEnv, "utf8")) as unknown : null,
      said: () => existsSync(join(scratch, "stderr")) ? readFileSync(join(scratch, "stderr"), "utf8") : "",
      [Symbol.dispose]: () => { child.kill("SIGKILL"); if (released() > 0 && isAlive(released())) process.kill(released(), "SIGKILL"); },
    };
  }

  posix("passes settings env and original OVIS_STATE_DIR to release", async () => {
    using r = handOn("a-later-command", { given: join(scratch, "given-state"), settings: `OVIS_STATE_DIR=${join(scratch, "app-state")}\n` });
    expect(new TextDecoder().decode((await within(r.child.stdout.getReader().read(), "release never started")).value), r.said()).toBe("up\n");
    expect(r.releaseEnv()).toEqual({ state: join(scratch, "app-state"), given: join(scratch, "given-state") });
  }, 30_000);

  posix.each(["link", "phone-setup", "a-later-command"])("%s forwards SIGTERM/SIGHUP/SIGINT, group Ctrl+C, and cleans listeners on spawn failure", async (command) => {
    for (const [signal, exit] of [["SIGTERM", 3], ["SIGHUP", 4], ["SIGINT", 6]] as const) {
      using r = handOn(command);
      expect(new TextDecoder().decode((await within(r.child.stdout.getReader().read(), "release never started")).value)).toBe("up\n");
      r.child.kill(signal);
      const code = await within(r.child.exited, "command never exited");
      expect({ notes: r.notes(), code, releaseLeft: isAlive(r.released()) }, r.said()).toEqual({ notes: "spawn 1 1\n", code: exit, releaseLeft: false });
      rmSync(join(scratch, "notes"), { force: true });
    }
    {
      using r = handOn(command, { group: true });
      expect(new TextDecoder().decode((await within(r.child.stdout.getReader().read(), "release never started")).value)).toBe("up\n");
      process.kill(-r.child.pid, "SIGINT");
      const code = await within(r.child.exited, "command never exited");
      expect({ code, releaseLeft: isAlive(r.released()) }, r.said()).toEqual({ code: 6, releaseLeft: false });
      rmSync(join(scratch, "notes"), { force: true });
    }
    {
      using r = handOn(command, { fail: true });
      await within(r.child.exited, "command never exited");
      expect({ notes: r.notes(), signal: r.child.signalCode }, r.said()).toEqual({ notes: "spawn 1 1\nthrew the release cannot start\n", signal: "SIGTERM" });
    }
  }, 60_000);
});

describe("a checkout whose packages are not installed", () => {
  async function withoutPackages(): Promise<string> {
    const copy = join(scratch, "checkout");
    const built = await Bun.build({ entrypoints: [join(ROOT, "scripts", "plugin.ts")], target: "bun", packages: "external", metafile: true });
    for (const input of Object.keys(built.metafile!.inputs)) {
      const to = join(copy, relative(ROOT, resolve(input)));
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(resolve(input), to);
    }
    mkdirSync(join(copy, "node_modules"));
    return copy;
  }

  async function runIn(copy: string, args: string[], port: number) {
    const child = Bun.spawn([process.execPath, join("scripts", "plugin.ts"), ...args], {
      cwd: copy, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      env: launchEnv({ PORT: String(port), HOST: "127.0.0.1", HERDR_PLUGIN_ROOT: copy, HERDR_PLUGIN_CONFIG_DIR: configDir, OVIS_STATE_DIR: join(scratch, "app-state"), OVIS_TOKEN: "" }),
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { out, err, code };
  }

  it("loads status/stop and fails package-needing commands before mutating anything", async () => {
    const copy = await withoutPackages();
    const port = quietPort();
    for (const [cmd, said] of [["status", `down http://127.0.0.1:${port}\n`], ["stop", "Ovis is not running\n"]] as const) {
      const { out, err, code } = await runIn(copy, [cmd], port);
      expect({ cmd, code, first: out.split("\n")[0] + "\n" }, err).toEqual({ cmd, code: 0, first: said });
    }
    if (process.platform === "win32") return;
    const changes: string[] = [];
    const tsCalls = join(scratch, "tailscale-calls");
    writeFakeTailscale(join(scratch, "bin"), tsCalls);
    await withServer((req) => {
      const p = new URL(req.url).pathname;
      if (req.method !== "GET") changes.push(`${req.method} ${p}`);
      if (p === "/api/health") return Response.json(APP_HEALTH);
      if (p === "/api/access") return Response.json({ tailscale: { serving_url: "https://pc.example.ts.net", serve_command: null } });
      if (p === "/api/devices/pair/start") return Response.json({ code: "123456", expires_at: new Date(Date.now() + 600_000).toISOString() });
      if (p === "/api/relay/pairings") return Response.json({ pairings: [] });
      return new Response(null, { status: 404 });
    }, async (s) => {
      for (const args of [["pair"], ["phone-setup"], ["phone"], ["link"], ["pair", "--approve"]]) {
        const { err, code } = await runIn(copy, args, s.port!);
        expect({ args, failed: code !== 0, missing: /Cannot find (package|module)/.test(err) }, err).toEqual({ args, failed: true, missing: true });
      }
      const published = existsSync(tsCalls) ? readFileSync(tsCalls, "utf8").split("\n").filter((l) => l.startsWith("serve --yes")) : [];
      expect({ changes, published }).toEqual({ changes: [], published: [] });
    });
  }, 60_000);
});
