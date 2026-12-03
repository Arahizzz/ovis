import { expect, it, spyOn } from "bun:test";
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, watch, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { rm } from "node:fs/promises";
import { Database } from "bun:sqlite";
import ts from "typescript-api";

import { claudeProcessSession, forgetClaudeSessions, processClaudeConfigDir } from "./claude-store.ts";
import { agentStartArgs } from "./claude-settings-file.ts";
import { codexRolloutPath, directoryKey, sameDirectory, storedCwdCondition } from "./codex.ts";
import { gjcSessionFile, storeRelative } from "./gjc-runtime.ts";
import { descendantArgv, windowsProcessTable } from "./windows-processes.ts";
import { windowsBridgeFiles, windowsHost } from "./remote-host.ts";
import { bridgeRegistry } from "./bridge.ts";
import type { SshConnection } from "./ssh.ts";
import { psQuote } from "./powershell.ts";
import { powershellNativeArgs, shellCommandLine } from "./shell-agent.ts";
import { REMOTE_BUNDLE_VERSION } from "../shared/machines.ts";
import { isAgyProcessName, windowsHolders } from "./agy-store.ts";
import { ancestorsToRepoRoot } from "./skills/walk.ts";
import { startInteractiveWindowsHerdr } from "./windows-herdr-start.ts";
import { tempDir, withEnv, withTempDir } from "./server-test-helpers.ts";

const onWindows = process.platform === "win32";
const noPsModuleEnv = (drop: string[] = ["psmodulepath"]) =>
  Object.fromEntries(Object.entries(process.env).filter(([name]) => !drop.includes(name.toLowerCase())));

function completeJson<T>(path: string): T | undefined {
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (error) { if (["ENOENT", "EBUSY", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined; throw error; }
  try { return JSON.parse(text) as T; }
  catch (error) { if (error instanceof SyntaxError) return undefined; throw error; }
}

function watchJson<T>(dir: string, path: string, ms: number): { result: Promise<T>; looked: () => Promise<void>; close: () => Promise<void> } {
  const watcher = watch(dir);
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const lookers: (() => void)[] = [];
  const result = new Promise<T>((resolve, reject) => {
    const look = (): boolean => {
      try { const v = completeJson<T>(path); if (v === undefined) return false; clearTimeout(deadline); resolve(v); }
      catch (e) { clearTimeout(deadline); reject(e); }
      return true;
    };
    deadline = setTimeout(() => { if (!look()) reject(new Error(`${path} was not written`)); }, ms);
    watcher.on("change", () => { look(); for (const looker of lookers.splice(0)) looker(); });
    look();
  });
  void result.catch(() => {});
  return {
    result,
    looked: () => Promise.race([new Promise<void>((r) => lookers.push(r)), result.then(() => {})]),
    close: async () => { clearTimeout(deadline); const closed = new Promise<void>((r) => watcher.once("close", r)); watcher.close(); await closed; },
  };
}

async function windowsPowerShell(script: string): Promise<string> {
  const encoded = Buffer.from(`$ProgressPreference = 'SilentlyContinue'; ${script}`, "utf16le").toString("base64");
  const child = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], { stdout: "pipe", stderr: "pipe", env: noPsModuleEnv() });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`powershell.exe exited with ${code}\nstdout: ${stdout}\nstderr: ${stderr}`);
  return stdout;
}

async function removeFixture(path: string, ms: number): Promise<void> {
  const removeBy = Date.now() + ms;
  for (;;) {
    try { await rm(path, { recursive: true, force: true }); return; }
    catch (error) {
      if (!["EBUSY", "ENOTEMPTY", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "") || Date.now() >= removeBy) throw error;
      await Bun.sleep(25);
    }
  }
}

const throwFailures = (failures: unknown[], msg: string) => {
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, msg);
};

it("waits past a half-written result until the whole file is renamed into place (#2165)", async () => {
  await withTempDir("ovis-result-wait-", async (root) => {
    const path = join(root, "result.json");
    const waiting = watchJson<{ pid: number }>(root, path, 15_000);
    try {
      let settled = false;
      void waiting.result.then(() => { settled = true; }, () => { settled = true; });
      const looked = waiting.looked();
      writeFileSync(path, '{"pid":');
      await looked; await Promise.resolve();
      expect(settled).toBe(false);
      writeFileSync(`${path}.tmp`, JSON.stringify({ pid: 7 }));
      renameSync(`${path}.tmp`, path);
      expect(await waiting.result).toEqual({ pid: 7 });
    } finally { await waiting.close(); }
  });
});

it("gives every Windows-only case a budget sized for a busy hosted runner (#2104)", () => {
  const file = ts.createSourceFile(import.meta.path, readFileSync(import.meta.path, "utf8"), ts.ScriptTarget.Latest);
  const cases: { name: string; budget: number | undefined }[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isCallExpression(node.expression) && node.expression.expression.getText(file) === "it.skipIf") {
      const [name, , budget] = node.arguments;
      cases.push({ name: name!.getText(file), budget: budget && ts.isNumericLiteral(budget) ? Number(budget.text) : undefined });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  expect(cases.length).toBeGreaterThan(10);
  expect(cases.filter(({ budget }) => budget === undefined || budget < 30_000)).toEqual([]);
});

it.skipIf(!onWindows)("waits when Windows accepts an interactive task without running it, but rejects a failed launcher", async () => {
  const root = tempDir("ovis-desktop-not-run-"), marker = join(root, "unexpected-child"), script = join(root, "child.ts");
  writeFileSync(script, `await Bun.write(${JSON.stringify(marker)}, 'launched');`);
  const spawn = Bun.spawn.bind(Bun);
  let failedResult = false;
  const failures: unknown[] = [];
  const intercepted = spyOn(Bun, "spawn").mockImplementation(((command: string[], options: Parameters<typeof Bun.spawn>[1]) => {
    const args = [...command], encoded = args.indexOf("-EncodedCommand") + 1;
    let source = Buffer.from(args[encoded]!, "base64").toString("utf16le").replace("try { $running = $registered.Run($null) }", "try { $running = $null }");
    if (failedResult) source = source.replace("$deadline = [DateTime]::UtcNow.AddSeconds(30)", "$registered = [pscustomobject]@{ State = 3; LastTaskResult = 1 }; $deadline = [DateTime]::UtcNow.AddSeconds(30)");
    args[encoded] = Buffer.from(source, "utf16le").toString("base64");
    return spawn(args, options);
  }) as typeof Bun.spawn);
  try {
    expect(await startInteractiveWindowsHerdr(process.execPath, [script], join(root, "herdr.log"))).toBe("waiting_login");
    expect([existsSync(marker), readdirSync(root).filter((n) => n.startsWith("herdr-start-"))]).toEqual([false, []]);
    failedResult = true;
    await expect(startInteractiveWindowsHerdr(process.execPath, [script], join(root, "herdr.log"))).rejects.toThrow("exited before reading its payload");
    expect([existsSync(marker), readdirSync(root).filter((n) => n.startsWith("herdr-start-"))]).toEqual([false, []]);
  } catch (e) { failures.push(e); }
  intercepted.mockRestore();
  try { rmSync(root, { recursive: true, force: true }); } catch (e) { failures.push(e); }
  throwFailures(failures, "Desktop wait test and cleanup failed");
}, 30_000);

it.skipIf(!onWindows)("starts a desktop child outside the launcher, preserving quoted arguments and private environment, or waits without launching", async () => {
  const root = tempDir("ovis-desktop start 한글-");
  const registry = join(root, "physical registry"), legacy = join(root, "legacy registry");
  mkdirSync(registry); symlinkSync(registry, legacy, "junction");
  const resultPath = join(root, "result.json"), stopPath = join(root, "stop"), stoppedPath = join(root, "stopped.json"), consolePath = join(root, "launcher-console.json"), script = join(root, "child with spaces.ts");
  const sentinel = 'private-launch-sentinel-"&%!\n한글';
  const previous = process.env["OVIS_START_TEST_SECRET"];
  const waiting = watchJson<{ pid: number; secret: string; args: string[]; session: number; priority: number }>(root, resultPath, 15_000);
  writeFileSync(script, `import { watch, existsSync, renameSync, writeFileSync } from 'node:fs';
import { dlopen, FFIType } from 'bun:ffi';
const { symbols } = dlopen('kernel32.dll', { ProcessIdToSessionId: { args: [FFIType.u32, FFIType.ptr], returns: FFIType.i32 }, GetCurrentProcess: { args: [], returns: FFIType.ptr }, GetPriorityClass: { args: [FFIType.ptr], returns: FFIType.u32 } });
const session = new Uint32Array(1); if (!symbols.ProcessIdToSessionId(process.pid, session)) throw new Error('no session');
const stop = () => { if (!existsSync(${JSON.stringify(stopPath)})) return; writeFileSync(${JSON.stringify(`${stoppedPath}.tmp`)}, '{}'); renameSync(${JSON.stringify(`${stoppedPath}.tmp`)}, ${JSON.stringify(stoppedPath)}); process.exit(0); };
watch(${JSON.stringify(root)}, stop); stop(); setTimeout(() => process.exit(0), 55_000);
writeFileSync(${JSON.stringify(`${resultPath}.tmp`)}, JSON.stringify({pid:process.pid, secret:process.env.OVIS_START_TEST_SECRET, args:process.argv.slice(2), session:session[0], priority:symbols.GetPriorityClass(symbols.GetCurrentProcess())}));
renameSync(${JSON.stringify(`${resultPath}.tmp`)}, ${JSON.stringify(resultPath)});
`);
  process.env["OVIS_START_TEST_SECRET"] = sentinel;
  const failures: unknown[] = [];
  let child: "none" | "running" | "unknown" = "unknown";
  const spawn = Bun.spawn.bind(Bun);
  const intercepted = spyOn(Bun, "spawn").mockImplementation(((command: string[], options: Parameters<typeof Bun.spawn>[1]) => {
    const launched = spawn(command, { ...options, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const stdin = launched.stdin;
    if (!stdin || typeof stdin === "number") throw new Error("The desktop launcher needs a payload pipe");
    return new Proxy(launched, {
      get(target, key) {
        if (key !== "stdin") return Reflect.get(target, key);
        return {
          write(text: string) {
            const payload = JSON.parse(text);
            payload.launcher = `import * as probeFS from 'node:fs'; import { dlopen as probeDlopen, FFIType as probeType } from 'bun:ffi';
const probeKernel = probeDlopen('kernel32.dll', { GetStartupInfoW: { args: [probeType.ptr], returns: probeType.void }, GetConsoleWindow: { args: [], returns: probeType.ptr } });
const probeUser = probeDlopen('user32.dll', { IsWindowVisible: { args: [probeType.ptr], returns: probeType.i32 } });
const probeInfo = Buffer.alloc(104); probeKernel.symbols.GetStartupInfoW(probeInfo); const probeWindow = probeKernel.symbols.GetConsoleWindow();
probeFS.writeFileSync(${JSON.stringify(consolePath)}, JSON.stringify({ flags: probeInfo.readUInt32LE(60), show: probeInfo.readUInt16LE(64), visible: Boolean(probeWindow && probeUser.symbols.IsWindowVisible(probeWindow)) }));
probeUser.close(); probeKernel.close();\n` + payload.launcher;
            return stdin.write(JSON.stringify(payload));
          },
          end: () => stdin.end(),
        };
      },
    });
  }) as typeof Bun.spawn);
  try {
    const started = await startInteractiveWindowsHerdr(process.execPath, [script, "argument with spaces & 한글", 'a "quoted" value'], join(legacy, "herdr.log"));
    if (started === "waiting_login") { child = "none"; expect(existsSync(resultPath)).toBe(false); }
    else {
      const result = await waiting.result; child = "running";
      const lc = JSON.parse(readFileSync(consolePath, "utf8")) as { flags: number; show: number; visible: boolean };
      expect([lc.flags & 1, lc.show, lc.visible, result.priority, result.secret, result.args]).toEqual([1, 0, false, 0x20, sentinel, ["argument with spaces & 한글", 'a "quoted" value']]);
      expect(result.session).toBeGreaterThan(0);
      expect(() => process.kill(result.pid, 0)).not.toThrow();
    }
    expect(readdirSync(registry).filter((n) => n.startsWith("herdr-start-"))).toEqual([]);
  } catch (e) { failures.push(e); }
  intercepted.mockRestore();
  try {
    await waiting.close();
    if (previous === undefined) delete process.env["OVIS_START_TEST_SECRET"]; else process.env["OVIS_START_TEST_SECRET"] = previous;
    const acknowledged = child === "running" ? watchJson<Record<string, never>>(root, stoppedPath, 20_000) : undefined;
    writeFileSync(stopPath, "");
    if (acknowledged) { try { await acknowledged.result; child = "none"; } finally { await acknowledged.close(); } }
    if (child !== "none") throw new Error(`${root} is kept with its stop file: a child that did not say it stopped may still run or start`);
    await rm(legacy, { force: true, recursive: true });
    await removeFixture(root, 20_000);
  } catch (e) { failures.push(e); }
  throwFailures(failures, "Desktop startup test and cleanup failed");
}, 60_000);

it.skipIf(!onWindows)("stops skill discovery at the user's home whatever its letter case", () => {
  withTempDir("herdr-home-case-", (home) => {
    withEnv({ USERPROFILE: home.toLowerCase() }, () => {
      mkdirSync(join(home, ".git"));
      const cwd = join(home.toUpperCase(), "work", "sub");
      mkdirSync(cwd, { recursive: true });
      expect([ancestorsToRepoRoot(cwd), ancestorsToRepoRoot(home.toUpperCase()), ancestorsToRepoRoot(dirname(home).toUpperCase())]).toEqual([[cwd], [], []]);
    });
  });
}, 30_000);

it.skipIf(!onWindows)("finds this process holding an open file through Restart Manager, then observes its release", () => {
  withTempDir("herdr-agy-native-", (root) => {
    const path = join(root, "conversation.lock");
    let fd: number | undefined;
    try {
      fd = openSync(path, "w+");
      expect(windowsHolders(path)).toContain(process.pid);
      closeSync(fd); fd = undefined;
      const after = windowsHolders(path);
      expect(after).not.toBeNull();
      expect(after!).not.toContain(process.pid);
    } finally { if (fd !== undefined) closeSync(fd); }
  });
}, 30_000);

it.skipIf(!onWindows)("recognizes Windows Agy executable names and full paths regardless of letter case", () => {
  for (const [name, expected] of [
    ["agy.exe", true], ["AGY.ExE", true], ["C:\\Programs\\Antigravity\\AgY.eXe", true],
    ["c:\\PROGRAMS\\ANTIGRAVITY\\AGY.EXE", true], ["C:\\Programs\\agyx.exe", false],
  ] as const) expect(isAgyProcessName(name)).toBe(expected);
}, 30_000);

it.skipIf(!onWindows)("keeps the bridges in the migration junction's target, read without going through it (release QA 7c)", async () => {
  const home = realpathSync(tempDir("ovis-bridge-registry-")), legacy = join(home, ".config", "herdr-web-ui");
  try {
    withEnv({ USERPROFILE: home }, () => {
      expect(bridgeRegistry()).toBe(join(legacy, "bridges"));
      const target = join(home, ".config", "ovis");
      mkdirSync(target, { recursive: true }); symlinkSync(target, legacy, "junction");
      expect(bridgeRegistry()).toBe(join(target, "bridges"));
    });
  } finally {
    if (existsSync(legacy)) rmSync(legacy);
    await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}, 30_000);

for (const migrated of [false, true]) {
  it.skipIf(!onWindows)(`writes the Windows bridge launcher and reads startup status with migration junction=${migrated}`, async () => {
    const home = realpathSync(tempDir("ovis-registry-native-")), legacy = join(home, ".config", "herdr-web-ui");
    const target = migrated ? join(home, "physical [%TEMP%] registry's folder") : legacy, registry = join(target, "bridges");
    const session = migrated ? "web-qa" : undefined, files = windowsBridgeFiles(session);
    const runPowerShell = async (script: string) =>
      (await windowsPowerShell(`[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false; $env:USERPROFILE=${psQuote(home)}; $env:APPDATA=${psQuote(home)}; $env:LOCALAPPDATA=${psQuote(home)}; $env:XDG_CONFIG_HOME=''; ${script}`)).replaceAll("\r\n", "\n").trim();
    const ssh = { runPowerShell } as unknown as SshConnection;
    const failures: unknown[] = [];
    try {
      mkdirSync(registry, { recursive: true });
      if (migrated) { mkdirSync(join(home, ".config")); symlinkSync(target, legacy, "junction"); }
      const inspection = await windowsHost.inspect(ssh, session);
      expect(inspection.registryDir).toBe(join(legacy, "bridges"));
      const descriptor = { pid: 2147483647, port: 1, token: "fixture", socket_path: "C:\\Users\\홍길동\\herdr.sock", bridge_protocol: 1, bundle_version: REMOTE_BUNDLE_VERSION };
      writeFileSync(join(registry, "fixture[1].json"), JSON.stringify(descriptor));
      expect([await windowsHost.descriptors(ssh), (await windowsHost.inspect(ssh, session)).descriptors]).toEqual([[descriptor], [descriptor]]);
      await windowsHost.stop(ssh, descriptor.pid);
      expect(existsSync(join(registry, "fixture[1].json"))).toBe(false);
      mkdirSync(inspection.runtimeDir, { recursive: true });
      const standIn = join(home, "stand-in.ts"), startedPath = join(home, "started.json");
      writeFileSync(standIn, `import { renameSync, writeFileSync, writeSync } from "node:fs";\nwriteSync(1, "bridge log line\\n");\nwriteFileSync(${JSON.stringify(`${startedPath}.tmp`)}, JSON.stringify({ session: process.env.HERDR_REMOTE_SESSION ?? "", cwd: process.cwd(), entry: process.argv[2] }));\nrenameSync(${JSON.stringify(`${startedPath}.tmp`)}, ${JSON.stringify(startedPath)});\n`);
      expect(Bun.spawnSync([process.execPath, "build", "--compile", standIn, "--outfile", join(inspection.runtimeDir, "ovis-server.exe")], { stdout: "ignore", stderr: "inherit" }).exitCode).toBe(0);
      writeFileSync(join(registry, files.status), "interactive_failed: stale attempt");
      const started = watchJson<{ session: string; cwd: string; entry: string }>(home, startedPath, 30_000);
      try {
        await windowsHost.start(ssh, { session, herdrPath: "C:\\herdr.exe", inspection });
        const result = await started.result.catch((error: unknown) => {
          let log: string;
          try { log = readFileSync(join(registry, files.log), "utf8"); } catch (e) { log = `not read: ${(e as Error).message}`; }
          throw new Error(`${(error as Error).message}\nbridge log: ${log}`, { cause: error });
        });
        expect(result).toEqual({ session: session ?? "", cwd: home, entry: "remote" });
      } finally { await started.close(); }
      const launcher = readFileSync(join(registry, files.launcher), "utf8");
      expect(launcher.startsWith("@echo off\r\n")).toBe(true);
      expect(launcher).toContain(`set "HERDR_REMOTE_SESSION=${session ?? ""}"`);
      expect(launcher.toLowerCase()).not.toContain(legacy.toLowerCase());
      expect(readFileSync(join(registry, files.log), "utf8")).toContain("bridge log line");
      expect(existsSync(join(registry, files.status))).toBe(false);
      writeFileSync(join(registry, files.status), "interactive_failed: this attempt");
      expect(await windowsHost.startupNotice!(ssh, session)).toBe("this attempt");
    } catch (e) { failures.push(e); }
    try {
      if (migrated && existsSync(legacy)) await runPowerShell(`[IO.Directory]::Delete(${psQuote(legacy)})`);
      await removeFixture(home, 20_000);
    } catch (e) { failures.push(e); }
    throwFailures(failures, "Bridge start test and cleanup failed");
  }, 90_000);
}

it.skipIf(!onWindows)("installs with native tar when PATH shadows tar, and preserves the runtime after bad extraction", async () => {
  const home = realpathSync(tempDir("herdr-bundle-native-")), runtime = join(home, "herdr-web-ui", `remote-v${REMOTE_BUNDLE_VERSION}`);
  const runPowerShell = async (script: string) =>
    (await windowsPowerShell(`$env:LOCALAPPDATA=${psQuote(home)}; $env:PATH=${psQuote(join(home, "shadow"))}+';'+$env:PATH; ${script}`)).trim();
  const ssh = { runPowerShell, upload: async (src: string, dst: string) => copyFileSync(src, dst) } as unknown as SshConnection;
  try {
    mkdirSync(join(home, "input"), { recursive: true });
    const standIn = join(home, "stand-in.ts");
    writeFileSync(standIn, `process.exit(process.argv[2] === "remote" && process.argv[3] === "--help" && process.argv.length === 4 ? 0 : 2);`);
    expect(Bun.spawnSync([process.execPath, "build", "--compile", standIn, "--outfile", join(home, "input", "ovis-server.exe")], { stdout: "ignore", stderr: "inherit" }).exitCode).toBe(0);
    mkdirSync(join(home, "shadow")); writeFileSync(join(home, "shadow", "tar.exe"), "not a Windows executable");
    await runPowerShell(`& "$env:SystemRoot\\System32\\tar.exe" -czf ${psQuote(join(home, "bundle.tgz"))} -C ${psQuote(join(home, "input"))} .; if ($LASTEXITCODE -ne 0) { throw 'fixture archive failed' }`);
    const manifest = join(home, "manifest.json");
    const writeManifest = async () => writeFileSync(manifest, JSON.stringify({ version: REMOTE_BUNDLE_VERSION, assets: { "win32-x64": { url: "bundle.tgz", sha256: createHash("sha256").update(new Uint8Array(await Bun.file(join(home, "bundle.tgz")).arrayBuffer())).digest("hex") } } }));
    await writeManifest();
    await withEnv({ OVIS_BUNDLE_MANIFEST: manifest }, async () => {
      await windowsHost.installBundle(ssh, "win32-x64", AbortSignal.timeout(60_000));
      expect(existsSync(join(runtime, "ovis-server.exe"))).toBe(true);
      const target = realpathSync(runtime);
      writeFileSync(join(home, "bundle.tgz"), "invalid archive with a valid manifest checksum");
      await writeManifest();
      await expect(windowsHost.installBundle(ssh, "win32-x64", AbortSignal.timeout(60_000))).rejects.toThrow();
      expect([realpathSync(runtime), existsSync(join(home, "herdr-web-ui", "install.lock")), existsSync(join(home, "herdr-web-ui", `install.${process.pid}`))]).toEqual([target, false, false]);
    });
  } finally {
    if (existsSync(runtime)) await runPowerShell(`[IO.Directory]::Delete(${psQuote(runtime)})`);
    rmSync(home, { recursive: true, force: true });
  }
}, 120_000);

it.skipIf(!onWindows)("reads this PC's process table: this process, its parent, when it started and what it runs", async () => {
  const rows = await windowsProcessTable(30_000);
  const self = rows.find((r) => r.pid === process.pid);
  expect(self).toBeDefined();
  expect([self!.parent, typeof self!.started, (self!.path ?? "").toLowerCase().includes("bun")]).toEqual([process.ppid, "number", true]);
  expect(self!.started!).toBeLessThanOrEqual(Date.now() + 2000);
  expect(self!.started!).toBeGreaterThan(Date.now() - 24 * 60 * 60 * 1000);
  expect(descendantArgv(rows, process.ppid).some((argv) => (argv[0] ?? "").toLowerCase() === (self!.path ?? "").toLowerCase())).toBe(true);
}, 40_000);

it.skipIf(!onWindows)("keeps a session file inside its store on a real Windows file system", () => {
  withTempDir("herdr-gjc-native-", (raw) => {
    const home = realpathSync(raw), root = join(home, ".gjc", "agent", "sessions"), store = join(root, "v2-project");
    mkdirSync(join(store, "2026-10-01_session"), { recursive: true });
    const session = join(store, "2026-10-01_session.jsonl");
    writeFileSync(session, "{}\n"); writeFileSync(join(store, "2026-10-01_session", "task.jsonl"), "{}\n");
    const lower = session[0]!.toLowerCase() + session.slice(1), upper = session[0]!.toUpperCase() + session.slice(1);
    expect([root.includes("\\"), gjcSessionFile(root, session), gjcSessionFile(root, lower), gjcSessionFile(root, upper), gjcSessionFile(root, join(store, "2026-10-01_session", "task.jsonl")), storeRelative(root, session)])
      .toEqual([true, session, lower, upper, session, ["v2-project", "2026-10-01_session.jsonl"]]);
    for (const outside of [`${root}-evil\\v2-project\\session.jsonl`, `${root}\\..\\sessions-evil\\v2-project\\session.jsonl`, `\\\\server\\share\\session.jsonl`, root]) {
      expect([storeRelative(root, outside), gjcSessionFile(root, outside)]).toEqual([null, null]);
    }
  });
}, 30_000);

it.skipIf(!onWindows)("reads a Codex rollout path stored with the \\\\?\\ prefix, and still keeps it inside the store", () => {
  withTempDir("herdr-codex-native-", (raw) => {
    const root = realpathSync(raw), home = join(root, "With Spaces", ".codex"), day = join(home, "sessions", "2026", "10", "05");
    mkdirSync(day, { recursive: true });
    const path = join(day, "rollout.jsonl"), outside = join(root, "other.jsonl");
    const meta = JSON.stringify({ type: "session_meta", payload: { source: "cli", thread_source: "user" } });
    writeFileSync(path, meta); writeFileSync(outside, meta);
    expect([codexRolloutPath(`\\\\?\\${path}`, home), codexRolloutPath(path, home), codexRolloutPath(`\\\\?\\${outside}`, home), codexRolloutPath(`\\\\?\\${home}\\sessions\\..\\..\\..\\other.jsonl`, home)])
      .toEqual([path, path, null, null]);
  });
}, 30_000);

it.skipIf(!onWindows)("finds Codex's thread under the on-disk casing when herdr reports another spelling of the directory (#740)", () => {
  withTempDir("herdr-codex-cwd-", (raw) => {
    const root = realpathSync.native(raw);
    mkdirSync(join(root, "Recorde")); mkdirSync(join(root, "Other"));
    const reported = join(root, "recorde"), canonical = realpathSync.native(reported);
    const db = new Database(":memory:");
    try {
      expect(directoryKey(reported)).not.toBe(directoryKey(canonical));
      db.run("CREATE TABLE threads (id TEXT, cwd TEXT)");
      db.run("INSERT INTO threads VALUES (?, ?)", ["own", `\\\\?\\${canonical}`]);
      const { where, params } = storedCwdCondition(reported);
      expect(db.query<{ id: string }, string[]>(`SELECT id FROM threads WHERE ${where}`).all(...params)).toEqual([{ id: "own" }]);
      expect([sameDirectory(reported, canonical), sameDirectory(reported, join(root, "Other"))]).toEqual([true, false]);
    } finally { db.close(); }
  });
}, 30_000);

it.skipIf(!onWindows)("finds a Claude's own store from the start it records, which the process table repeats", async () => {
  await withTempDir("herdr-claude-native-", async (raw) => {
    const home = realpathSync(raw);
    await withEnv({ CLAUDE_CONFIG_DIR: undefined }, async () => {
      try {
        const session = "0b8e6f0e-8d3f-4c1a-9a53-6c2b7a1d9e42";
        const procStart = Bun.spawnSync(["powershell", "-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${process.pid}).StartTime.ToFileTimeUtc()`], { stdin: "ignore", stderr: "ignore" }).stdout.toString().trim();
        expect(procStart).toMatch(/^\d+$/);
        const user = join(home, "User With Spaces"), store = join(user, ".claude-second");
        mkdirSync(join(store, "sessions"), { recursive: true }); mkdirSync(join(user, ".claude", "sessions"), { recursive: true });
        const record = (start: string) => writeFileSync(join(store, "sessions", `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: session, procStart: start, kind: "interactive" }));
        record(String(BigInt(procStart) + 10_000n));
        expect(await claudeProcessSession(user, process.pid, store)).toBeNull();
        record(procStart);
        expect([await claudeProcessSession(user, process.pid, store), await processClaudeConfigDir(process.pid, [process.execPath], user)]).toEqual([session, store]);
      } finally { forgetClaudeSessions(); }
    });
  });
}, 30_000);

it.skipIf(!onWindows)("gives Claude Code a settings file whose path an npm install's PowerShell shim passes on intact, where the JSON loses its quotes (#2232)", async () => {
  await withTempDir("ovis-claude-settings-native-", async (raw) => {
    const root = realpathSync(raw), json = JSON.stringify({ ultracode: true }), dir = join(root, "claude settings");
    const started = agentStartArgs("claude", ["--settings", json], { platform: "win32", dir }), path = started[1]!;
    expect([started[0], dirname(path), readFileSync(path, "utf8"), agentStartArgs("claude", ["--settings", json], { platform: "win32", dir })]).toEqual(["--settings", dir, json, started]);
    const seen = join(root, "argv.jsonl"), program = join(root, "argv.ts"), shim = join(root, "claude.ps1");
    writeFileSync(program, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`);
    writeFileSync(shim, `\uFEFF& ${psQuote(process.execPath)} ${psQuote(program)} $args\n`);
    const script = [path, json].map((v) => `& ${psQuote(shim)} '--settings' ${psQuote(v)}`).join("\n");
    const child = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { stdout: "ignore", stderr: "pipe", env: noPsModuleEnv() });
    const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(stderr);
    const runs = readFileSync(seen, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l) as string[]);
    expect([runs.length, runs[0], runs[1]![0]]).toEqual([2, ["--settings", path], "--settings"]);
    expect(runs[1]![1]).not.toBe(json);
  });
}, 30_000);

it.skipIf(!onWindows)("runs nothing an argument holds when herdr-core's PowerShell start reaches a .cmd agent, and passes what it lets through intact (#3084, #3092)", async () => {
  await withTempDir("ovis-cmd-agent-", async (raw) => {
    const root = realpathSync(raw), seen = join(root, "argv.jsonl"), program = join(root, "argv.ts");
    writeFileSync(program, `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(2)) + "\\n");\n`);
    const [npm, called, delayed] = ["npm", "call", "delayed"].map((d) => { const p = join(root, d); mkdirSync(p); return p; }) as [string, string, string];
    writeFileSync(join(npm, "claude.cmd"), ["@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", `SET "_prog=${process.execPath}"`,
      `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "${program}" %*`, ""].join("\r\n"));
    writeFileSync(join(called, "claude.cmd"), `@call "${join(npm, "claude.cmd")}" %*\r\n`);
    writeFileSync(join(delayed, "claude.cmd"), `@setlocal EnableDelayedExpansion\r\n@call "${join(npm, "claude.cmd")}" %*\r\n`);
    const settings = "C:\\Users\\R&D\\AppData\\Local\\ovis\\claude settings\\a.json";
    const passed = [["--settings", settings], ["a & echo x> pwned"], ["a | echo x> pwned"], ["a > pwned"], ["a < b > pwned"]];
    const cases = [...passed, ['x"', "a & echo x> pwned & rem"], ['"', " & echo x> pwned & rem "], ["--append-system-prompt", 'a 12" screen', "--settings", settings], ["a&cd>pwned"], ["a ^& echo x> pwned"], ["a & echo %OS%> pwned"], ["a & !OS!"], ["!Q!", "a & echo x> pwned & rem"]];
    const env = noPsModuleEnv(["path", "psmodulepath"]);
    const shells = ["powershell", ...(Bun.which("pwsh") ? ["pwsh"] as const : [])] as const;
    const letThrough: { shell: string; started: string[][] }[] = [];
    for (const shell of shells) {
      for (const dir of [npm, called, delayed]) {
        const lines: string[] = [], started: string[][] = [];
        for (const args of cases) { try { lines.push(shellCommandLine("powershell", "claude", powershellNativeArgs(shell, args))); started.push(args); } catch { continue; } }
        rmSync(seen, { force: true });
        const child = Bun.spawn([`${shell}.exe`, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(lines.join("\n"), "utf16le").toString("base64")],
          { cwd: root, stdout: "ignore", stderr: "pipe", env: { ...env, Q: '"', Path: `${dir};${process.env["Path"] ?? process.env["PATH"] ?? ""}` } });
        const [stderr] = await Promise.all([new Response(child.stderr).text(), child.exited]);
        const runs = existsSync(seen) ? readFileSync(seen, "utf8").trim().split(/\r?\n/).map((t) => JSON.parse(t) as string[]) : [];
        expect({ shell, dir, ran: readdirSync(root).filter((n) => n.startsWith("pwned")) }).toEqual({ shell, dir, ran: [] });
        expect({ shell, dir, runs, stderr: runs.length === started.length ? "" : stderr }).toEqual({ shell, dir, runs: started, stderr: "" });
        if (dir === npm) letThrough.push({ shell, started });
      }
    }
    expect(letThrough).toEqual(shells.map((shell) => ({ shell, started: passed })));
  });
}, 120_000);
