import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { cleanUpAll, coreStops } from "./test-cleanup.ts";
import { coreFolder, IsolatedCore } from "./test-hc.ts";
import { buildBinary } from "./server-artifact.ts";
import { runOnPty, stopAllPtyRuns, type PtyRun } from "../tui/testing/pty.ts";
import { parseRecordedEnv, ROOT, writeExecutable, writeFile } from "./plugin.test-helpers.ts";

const HC = process.env["OVIS_TEST_HC_BIN"] ?? "";
const CASE_MS = 120_000;
const FIRST_FRAME_END = "\x1b[?2026l";
const ANSWERS: [query: string, answer: string][] = [["\x1b[c", "\x1b[?62;22c"], ["\x1b[?2026$p", "\x1b[?2026;2$y"]];
const FILE_ONLY = ["CANARY_GENERIC", "DOTENV_SECRET", "OVIS_TOKEN", "LOCAL_ONLY", "H1", "H4", "S1", "S2", "S3", "QUOTED", "EXPANDED", "EXPORTED", "BACKTICK", "CRLF_NAME",
  "DB_HOST", "DATABASE_URL", "DEFAULT_TOKEN", "TOKEN", "HC_SESSION", "TZ", "HC_API_KEY", "SHELL"];
const PLUGIN = join(ROOT, "scripts", "plugin.ts");

const cores: IsolatedCore[] = [];
const scratches: string[] = [];
let built = "";
let ending: Promise<void> | undefined;
const teardown = () => (ending ??= cleanUpAll([
  stopAllPtyRuns,
  ...coreStops(cores.splice(0)),
  () => { if (built) rmSync(built, { recursive: true, force: true }); },
  () => { for (const root of scratches.splice(0)) rmSync(root, { recursive: true, force: true }); },
]));
afterAll(teardown, CASE_MS);
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.once(signal, () => { void teardown().catch(() => undefined).finally(() => process.exit(128 + 15)); });

interface Scene {
  folder: { root: string; env: Record<string, string> };
  project: string;
  record: string;
  marker: string;
  env: Record<string, string>;
  mark: string;
}

function scene(extra: Record<string, string> = {}, repeated = true): Scene {
  const folder = coreFolder();
  const home = join(folder.root, "home");
  const project = join(folder.root, `proj${crypto.randomUUID().slice(0, 8)}`);
  const record = join(folder.root, "hc-start-env");
  const marker = join(project, "preload-pids");
  const settings = join(home, ".config", "ovis");
  mkdirSync(project);
  const standIn = join(folder.root, "hc-stand-in");
  writeExecutable(standIn, `#!/bin/sh
if [ "$1" = server ] && [ "$2" = start ]; then
  env > '${record}'
  [ "$HC_SOCKET" = '${folder.env["HC_SOCKET"]}' ] && [ -z "$HC_SESSION" ] || exit 9
  case "$XDG_CONFIG_HOME" in ''|'${folder.env["XDG_CONFIG_HOME"]}') ;; *) exit 9 ;; esac
fi
exec '${HC}' "$@"
`);
  writeFile(join(settings, "env"), `OVIS_HC_BIN=${standIn}\nHC_SOCKET=${folder.env["HC_SOCKET"]}\n`);
  const path = process.env["PATH"] ?? "/usr/bin:/bin";
  writeFile(join(project, ".env"), [
    "CANARY_GENERIC=x", "DOTENV_SECRET=y", "OVIS_TOKEN=z",
    "H1=a#b", "H4=pass#word123", "S1='$HOME'", "S2='pa$$word'", "S3='a$b'",
    'QUOTED="a b"', "EXPANDED=${HOME}/x", "export EXPORTED=e", "BACKTICK=`bt`", "CRLF_NAME=c\r",
    "DB_HOST=localhost", "DEFAULT_TOKEN=canary", "TOKEN=${TOKEN_OVERRIDE:-$DEFAULT_TOKEN}",
    `HC_SOCKET=${join(project, "file.sock")}`, "HC_SESSION=file", "TZ=UTC",
    "HC_API_KEY=canary", `XDG_CONFIG_HOME=${project}`, "SAMEVAL=same", "SHELL=/only/from/folder",
    ...(repeated ? [`PATH=${path}`, `HOME=${home}`, "TERM=xterm-256color"] : []),
    "",
  ].join("\n"));
  writeFile(join(project, ".env.local"), "LOCAL_ONLY=l\nDATABASE_URL=postgres://app:canary@$DB_HOST/app\n");
  writeFile(join(project, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
  writeFile(join(project, "preload.ts"), `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, process.pid + "\\n");\n`);
  const mark = crypto.randomUUID();
  const { HC_SESSION: _session, ...coreEnv } = folder.env;
  const tmp = join(folder.root, "tmp");
  mkdirSync(tmp);
  const env: Record<string, string> = {
    ...coreEnv, PATH: path, HOME: home, TERM: "xterm-256color", TMPDIR: tmp,
    SAMEVAL: "same", HERDR_TEST_SESSION: `plugin-tui-${process.pid}`, PLUGIN_TUI_MARK: mark,
    PORT: "1", HERDR_PLUGIN_CONFIG_DIR: settings, HERDR_PLUGIN_STATE_DIR: join(folder.root, "plugin-state"), ...extra,
  };
  for (const name of ["HOME", "TMPDIR", "HC_SOCKET", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "HERDR_PLUGIN_CONFIG_DIR", "HERDR_PLUGIN_STATE_DIR"]) expect(env[name]?.startsWith(`${folder.root}/`), name).toBe(true);
  expect(env["PORT"], "PORT").toBe("1");
  return { folder, project, record, marker, env, mark };
}

function launch(at: Pick<Scene, "project" | "env">, command: string): PtyRun {
  let tail = "";
  const run: PtyRun = runOnPty({
    command: ["sh", "-c", `cd '${at.project}' && exec ${command}`], env: at.env, cols: 100, rows: 30, deadlineMs: CASE_MS - 10_000,
    onData: (text) => {
      const window = tail + text;
      const asked: [at: number, answer: string][] = [];
      for (const [query, answer] of ANSWERS) {
        for (let pos = window.indexOf(query); pos !== -1; pos = window.indexOf(query, pos + 1)) if (pos + query.length > tail.length) asked.push([pos, answer]);
      }
      for (const [, answer] of asked.sort((a, b) => a[0] - b[0])) run.type(answer);
      tail = window.slice(-16);
    },
  });
  return run;
}

const environOf = (pid: number) => Object.fromEntries(readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter((e) => e.includes("=")).map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)]));
const argvOf = (pid: number) => readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");

function screenPid(at: Scene): number {
  const pids = readdirSync("/proc").filter((name) => /^\d+$/.test(name)).map(Number).filter((pid) => {
    try {
      const argv = argvOf(pid);
      return argv[0] !== "/bin/sh" && readFileSync(`/proc/${pid}/environ`, "utf8").includes(`PLUGIN_TUI_MARK=${at.mark}`) && (argv.some((w) => w.endsWith("tui/main.ts")) || argv[1] === "tui");
    } catch { return false; }
  });
  expect(pids.length).toBe(1);
  return pids[0]!;
}

function shellOnly(at: Scene, env: Record<string, string>): void {
  expect(FILE_ONLY.filter((name) => name in env)).toEqual([]);
  expect(env["HC_SOCKET"]).toBe(at.folder.env["HC_SOCKET"]);
  expect([undefined, at.env["XDG_CONFIG_HOME"]]).toContain(env["XDG_CONFIG_HOME"]);
  expect(env["TMPDIR"]).toBe(at.env["TMPDIR"]);
  expect([env["PATH"], env["HOME"], env["TERM"]]).toEqual([at.env["PATH"], at.env["HOME"], at.env["TERM"]]);
}

async function detach(run: PtyRun) {
  run.type("\x02q");
  await run.until("detached from herdr-core", "the detach line");
  return run.exited;
}

async function startsACore(command: string, at = scene(), fallback = false) {
  const core = new IsolatedCore(HC, at.folder);
  cores.push(core);
  const run = launch(at, command);
  try {
    await run.until("[Y/n] ", "the question");
    run.type("y\r");
    await run.until(FIRST_FRAME_END, "the first frame");
    await run.until(basename(at.project), "the folder the command was typed in");
    const pid = screenPid(at);
    const screen = environOf(pid);
    const started = parseRecordedEnv(at.record);
    await core.adopt();
    const [corePid] = core.pids;
    if (corePid === undefined) throw new Error("started core did not report its pid");
    const serve = environOf(corePid);
    for (const env of [screen, started, serve]) {
      shellOnly(at, env);
      if (fallback) { expect(env).not.toHaveProperty("SAMEVAL"); expect(env).not.toHaveProperty("XDG_CONFIG_HOME"); }
    }
    expect(screen["OVIS_TUI_CWD"]).toBe(at.project);
    await detach(run);
    return { screen, core: started, serve, screenPid: pid, marker: existsSync(at.marker) ? readFileSync(at.marker, "utf8") : "" };
  } finally {
    await run.stop();
    await core.adopt();
  }
}

describe.skipIf(HC === "" || process.platform !== "linux")("ovis tui hands the screen and a core it starts the shell's environment", () => {
  let driver = "";
  beforeAll(async () => {
    built = mkdtempSync(join(process.env["TMPDIR"] ?? tmpdir(), "ovis-tui-binary-"));
    await buildBinary("linux-x64", join(built, "ovis-server"));
    driver = join(built, "fallback.ts");
    writeFileSync(driver, `if (process.argv[2] === "tui") process.argv.splice(2, 1), await import(${JSON.stringify(join(ROOT, "scripts", "tui-entry.ts"))});
else process.exit(await (await import(${JSON.stringify(join(ROOT, "scripts", "plugin-tui.ts"))})).runTui([], () => null));
`);
    await buildBinary("linux-x64", join(built, "fallback"), driver);
  }, CASE_MS);

  it.each([
    ["source", () => `bun '${PLUGIN}' tui`, false, true],
    ["compiled", () => `'${join(built, "ovis-server")}' plugin tui`, false, true],
    ["fallback from source", () => `bun '${driver}'`, true, false],
    ["fallback compiled", () => `'${join(built, "fallback")}'`, true, false],
  ] as const)("dotenv canary (%s): none of the folder's .env names or preload reach the screen", async (_label, cmd, fallback, checkPreload) => {
    const { screenPid: pid, marker } = await startsACore(cmd(), scene({}, !fallback), fallback);
    if (checkPreload) expect(marker.split("\n")).not.toContain(String(pid));
  }, CASE_MS);

  it.each(["source", "compiled"])("bare ovis from %s joins an already running core without asking to start it", async (entry) => {
    const at = scene();
    const core = new IsolatedCore(HC, at.folder);
    cores.push(core);
    await core.start();
    const run = launch(at, entry === "source" ? `bun '${PLUGIN}'` : `'${join(built, "ovis-server")}' plugin`);
    try {
      await run.until(FIRST_FRAME_END, "the first frame");
      await run.until(basename(at.project), "the folder the command was typed in");
      expect(run.output()).not.toContain("[Y/n]");
      expect(environOf(screenPid(at))["OVIS_TUI_SERVER"]).toBe("http://127.0.0.1:1");
      expect(existsSync(at.record)).toBe(false);
      expect(await detach(run)).toBe(0);
    } finally { await run.stop(); }
  }, CASE_MS);

  it("kernel copy keeps a shell value that the folder repeats", async () => {
    const { screen, core, serve } = await startsACore(`bun '${PLUGIN}' tui`);
    expect([screen["SAMEVAL"], core["SAMEVAL"], serve["SAMEVAL"]]).toEqual(["same", "same", "same"]);
  }, CASE_MS);

  it("from a pane of another core: strips pane vars from started core, keeps own-pane refusal vars in screen", async () => {
    const at = scene({ HC_TERMINAL_ID: "t-other", HC_TERMINAL_SOCKET: join(process.env["TMPDIR"] ?? tmpdir(), "no-such-other-core.sock"), HC_SCOPE: "other-scope" });
    const { screen, core } = await startsACore(`bun '${PLUGIN}' tui`, at);
    expect(["HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_SCOPE"].filter((name) => name in core)).toEqual([]);
    expect([screen["HC_TERMINAL_ID"], screen["HC_TERMINAL_SOCKET"], screen["HC_SCOPE"]]).toEqual([at.env["HC_TERMINAL_ID"], at.env["HC_TERMINAL_SOCKET"], undefined]);
  }, CASE_MS);

  it("a core already listens: no question, and screen has shell env without Ovis server settings", async () => {
    const at = scene({ OVIS_OPENAI_API_KEY: "canary", OVIS_PORTAL_OIDC_CLIENT_SECRET: "canary" });
    const core = new IsolatedCore(HC, at.folder);
    cores.push(core);
    await core.start();
    const run = launch(at, `bun '${PLUGIN}' tui`);
    try {
      await run.until(FIRST_FRAME_END, "the first frame");
      expect(run.output()).not.toContain("[Y/n]");
      const screen = environOf(screenPid(at));
      shellOnly(at, screen);
      expect(Object.keys(screen).filter((name) => name.startsWith("OVIS_")).sort()).toEqual(["OVIS_TUI_CWD", "OVIS_TUI_HOLD", "OVIS_TUI_SERVER"]);
      expect(existsSync(at.record)).toBe(false);
      await detach(run);
    } finally { await run.stop(); }
  }, CASE_MS);

  it("keys typed before the question are no answer to it: nothing starts until answered after", async () => {
    const at = scene();
    const core = new IsolatedCore(HC, at.folder);
    cores.push(core);
    const run = launch(at, `bun '${PLUGIN}' tui`);
    try {
      run.type("y\r\r");
      await run.until("[Y/n] ", "the question");
      for (const deadline = Date.now() + 2_000; Date.now() < deadline && !existsSync(at.record);) await Bun.sleep(25);
      expect(existsSync(at.record)).toBe(false);
      run.type("n\r");
      await run.until("hc server start", "the start command");
      await run.exited;
      expect([existsSync(at.record), existsSync(core.socket)]).toEqual([false, false]);
    } finally {
      await run.stop();
      await core.adopt();
    }
  }, CASE_MS);
});

function noCore(): Pick<Scene, "project" | "env" | "record"> & { root: string } {
  const root = mkdtempSync(join(process.env["TMPDIR"] ?? tmpdir(), "ovis-tui-ask-"));
  scratches.push(root);
  for (const sub of ["home", "run", "settings", "project"]) mkdirSync(join(root, sub));
  const record = join(root, "hc-started");
  const standIn = join(root, "hc");
  writeExecutable(standIn, `#!/bin/sh\ncase "$1" in\n  --version) echo 'hc 0.1.18' ;;\n  server) : > '${record}'; exit 7 ;;\n  *) exit 9 ;;\nesac\n`);
  writeFile(join(root, "settings", "env"), `OVIS_HC_BIN=${standIn}\n`);
  return {
    root, record, project: join(root, "project"),
    env: {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: join(root, "home"), TERM: "xterm-256color", TMPDIR: root, XDG_RUNTIME_DIR: join(root, "run"),
      HC_SOCKET: join(root, "run", "none.sock"), HERDR_TEST_SESSION: `plugin-tui-${process.pid}`,
      PORT: "1", HERDR_PLUGIN_CONFIG_DIR: join(root, "settings"), HERDR_PLUGIN_STATE_DIR: join(root, "plugin-state"),
    },
  };
}

describe.skipIf(process.platform !== "linux")("ovis tui takes only a line sent after its question for an answer", () => {
  it("a space the end of input cuts short (Space, Ctrl+D, Ctrl+D) is no line: nothing starts", async () => {
    const at = noCore();
    const run = launch(at, `bun '${PLUGIN}' tui`);
    try {
      await run.until("[Y/n] ", "the question");
      run.type(" \x04\x04");
      await run.exited;
      expect(existsSync(at.record)).toBe(false);
      expect(run.output()).toContain("ovis tui: no_core: ");
    } finally { await run.stop(); }
  }, CASE_MS);

  it("an Enter arriving between discard and question is no answer: nothing starts", async () => {
    const at = noCore();
    const driver = join(at.root, "gap.ts");
    writeFile(driver, `import { FFIType } from "bun:ffi";
import { callerEnv, kernelEnv, launchTui, systemParts } from ${JSON.stringify(join(ROOT, "scripts", "plugin-tui.ts"))};
import { openLibc } from ${JSON.stringify(join(ROOT, "tui", "host", "libc.ts"))};
const caller = callerEnv({ kernel: kernelEnv, env: process.env, cwd: process.cwd() });
const parts = systemParts(caller, caller.HOME ?? "/");
const libc = openLibc({ poll: { args: [FFIType.ptr, FFIType.u64, FFIType.i32], returns: FFIType.i32 } });
if (libc === null) throw new Error("no C library to wait for the terminal's input with");
let first = true;
process.exit(await launchTui([], { ...parts, discard: () => {
  const done = parts.discard();
  if (first) {
    first = false;
    process.stderr.write("DISCARDED " + done + "\\n");
    const stdin = new Uint8Array(8);
    new DataView(stdin.buffer).setInt16(4, 1, true);
    libc.symbols.poll(stdin, 1, ${CASE_MS});
  }
  return done;
} }));
`);
    const run = launch(at, `bun '${driver}'`);
    try {
      await run.until("DISCARDED true", "the launcher's first discard");
      run.type("\r");
      await run.until("[Y/n] ", "the question");
      run.type("n\r");
      await run.exited;
      expect(existsSync(at.record)).toBe(false);
      expect(run.output()).toContain("ovis tui: no_core: ");
    } finally { await run.stop(); }
  }, CASE_MS);
});
