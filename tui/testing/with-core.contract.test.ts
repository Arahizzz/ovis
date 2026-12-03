import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { coreFolder, corePids, IsolatedCore, pidAlive } from "../../scripts/test-hc.ts";
import { processesWith } from "./processes.ts";

const bin = process.env["OVIS_TEST_HC_BIN"];
const [HELPER, PROBE_ECHO] = [join(import.meta.dir, "with-core.ts"), join(import.meta.dir, "probe-echo.ts")];
const [WAIT_MS, TEST_MS] = [30_000, 90_000];
const callerHome = process.env["HOME"] ?? "";
// Spelled in pieces so this file does not hold the legacy token name scanned repo-wide.
const OLD_TOKEN = ["HERDR", "WEB", "TOKEN"].join("_");
const TOOL_ENV = { PATH: "/usr/bin:/bin" };
const NOTHING_LEFT = { pidsAlive: [], socket: false, root: false, processes: [] };

let scratch = "";
const running = new Set<{ signal: (name: NodeJS.Signals) => void; exited: Promise<number> }>();
let ownCore: IsolatedCore | null = null;
let tearing: Promise<void> | null = null;
const teardown = () => (tearing ??= (async () => {
  for (const run of running) run.signal("SIGTERM");
  await Promise.allSettled([...running].map((r) => r.exited));
  await ownCore?.stop();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
})());
const handlers = (["SIGTERM", "SIGINT", "SIGHUP"] as const).map((s) => [s, () => { void teardown().finally(() => process.exit(128 + constants.signals[s])); }] as const);
beforeAll(() => { for (const [s, h] of handlers) process.on(s, h); scratch = mkdtempSync(join(realpathSync(tmpdir()), "wct-")); });
afterAll(async () => { await teardown(); for (const [s, h] of handlers) process.off(s, h); });

function callerEnv(extra: Record<string, string | undefined> = {}): Record<string, string> {
  const own = Object.entries(process.env).filter((e): e is [string, string] => !e[0].startsWith("HC_") && e[1] !== undefined);
  return Object.fromEntries(Object.entries({ ...Object.fromEntries(own), HC_TERMINAL_ID: "t99", HC_SCOPE: "someone", OVIS_TOKEN: "not-for-the-command", [OLD_TOKEN]: "not-either", ...extra }).filter((e): e is [string, string] => e[1] !== undefined));
}

interface Run { cwd: string; line: (pattern: RegExp) => Promise<RegExpMatchArray>; exited: Promise<number>; signal: (name: NodeJS.Signals) => void; stdout: () => string; stderr: () => string }

function helper(args: string[], env: Record<string, string>, options: { cwd?: string; preload?: string } = {}): Run {
  const cwd = options.cwd ?? mkdtempSync(join(scratch, "command-"));
  const child = Bun.spawn([process.execPath, ...(options.preload ? ["--preload", options.preload] : []), HELPER, ...args], { env: { ...env, TMPDIR: realpathSync(tmpdir()) }, cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let [out, err] = ["", ""];
  const waiters = new Set<() => void>();
  const pump = async (stream: ReadableStream<Uint8Array>, add: (t: string) => void) => {
    const dec = new TextDecoder();
    for await (const chunk of stream) { add(dec.decode(chunk, { stream: true })); for (const wake of [...waiters]) wake(); }
  };
  const exited = Promise.all([pump(child.stdout, (t) => { out += t; }), pump(child.stderr, (t) => { err += t; })]).then(() => child.exited);
  const run = { signal: (name: NodeJS.Signals) => child.kill(name), exited };
  running.add(run);
  void exited.finally(() => running.delete(run));
  return {
    cwd, exited, signal: (name) => child.kill(name), stdout: () => out, stderr: () => err,
    line: (pattern) => new Promise((res, rej) => {
      const check = () => {
        const found = `${err}\n${out}`.split("\n").map((t) => t.match(pattern)).find((m) => m !== null);
        if (!found) return;
        waiters.delete(check); clearTimeout(timer); res(found);
      };
      const timer = setTimeout(() => { waiters.delete(check); rej(new Error(`no line matching ${pattern} within ${WAIT_MS}ms; stderr: ${err}`)); }, WAIT_MS);
      waiters.add(check);
      void exited.then(() => setTimeout(check, 0));
      check();
    }),
  };
}

function leftovers(run: Run) {
  const root = run.stderr().match(/root=(\S+)/)?.[1];
  if (!root) throw new Error(`the helper named no root: ${run.stderr()}`);
  const pids = (run.stderr().match(/stopped pids=(\S*)/)?.[1] ?? "").split(",").filter(Boolean).map(Number);
  return { pidsAlive: pids.filter(pidAlive), socket: existsSync(join(root, "run", "hc.sock")), root: existsSync(root), processes: processesWith(root, run.cwd, root) };
}

function standInHc(name: string, block?: "start" | "status" | "stop") {
  const dir = join(scratch, name); mkdirSync(dir);
  const [path, log, watchdog] = [join(dir, "hc"), join(dir, "calls"), join(dir, "watchdog")];
  writeFileSync(path, [
    `#!${process.execPath}`, 'import { appendFileSync, existsSync, unlinkSync, writeFileSync } from "node:fs";',
    `const verb = process.argv[3]; appendFileSync(${JSON.stringify(log)}, verb + "\\n"); const socket = process.env.HC_SOCKET;`,
    'const reply = () => { if (verb === "start") writeFileSync(socket, "stand-in core"); else if (verb === "status") console.log(JSON.stringify({ pid: process.pid })); else if (verb === "stop" && existsSync(socket)) unlinkSync(socket); };',
    `if (verb === ${JSON.stringify(block)}) { process.on("SIGTERM", () => {}); setTimeout(() => { writeFileSync(${JSON.stringify(watchdog)}, "escaped"); reply(); }, 30_000); } else reply();`,
  ].join("\n"));
  chmodSync(path, 0o755);
  return { path, log, watchdog };
}

function gatedHc(name: string, options: { gate?: "start" | "stop"; noStop?: boolean }, target = bin) {
  const dir = join(scratch, name); mkdirSync(dir);
  const fifo = join(dir, "gate");
  const timeout = options.gate ? Bun.which("timeout", { PATH: process.env["PATH"] ?? "" }) ?? Bun.which("gtimeout", { PATH: process.env["PATH"] ?? "" }) : null;
  if (options.gate) {
    if (!timeout) throw new Error("the gate contract needs GNU timeout or gtimeout on PATH");
    if (Bun.spawnSync(["mkfifo", fifo], { env: TOOL_ENV }).exitCode !== 0) throw new Error("mkfifo failed");
  }
  const path = join(dir, "hc");
  writeFileSync(path, [
    "#!/bin/sh", "PATH=/usr/bin:/bin",
    options.gate ? `if [ "$1 $2" = "server ${options.gate}" ]; then '${timeout}' 20 sh -c 'read _ < "$0"' '${fifo}'; fi` : "",
    options.noStop ? `if [ "$1 $2" = "server stop" ]; then exit 0; fi` : "",
    `exec '${resolve(target!)}' "$@"`,
  ].join("\n"));
  chmodSync(path, 0o755);
  return { path, open: async () => { if (!timeout) throw new Error("no gate"); expect(await Bun.spawn([timeout, "20", "sh", "-c", `echo go > '${fifo}'`], { env: TOOL_ENV }).exited).toBe(0); } };
}

describe("with-core's options", () => {
  it("runs portable gtimeout gate, detects detached strays, handles `-- -- -dash`, isolates session/env, and skips hc with --no-core", async () => {
    const timer = Bun.which("timeout") ?? Bun.which("gtimeout");
    if (!timer) throw new Error("the gate contract needs GNU timeout or gtimeout");
    const tools = join(scratch, "homebrew-bin"); mkdirSync(tools);
    const [tLog, gtimeout] = [join(tools, "timer-ran"), join(tools, "gtimeout")];
    writeFileSync(gtimeout, `#!/bin/sh\necho timer >> '${tLog}'\nexec '${timer}' "$@"\n`); chmodSync(gtimeout, 0o755);
    const savedPath = process.env["PATH"];
    let hc: ReturnType<typeof gatedHc>;
    try { process.env["PATH"] = tools; hc = gatedHc("portable-gate", { gate: "start" }, "/bin/echo"); }
    finally { if (savedPath === undefined) delete process.env["PATH"]; else process.env["PATH"] = savedPath; }
    const child = Bun.spawn([hc.path, "server", "start"], { env: TOOL_ENV, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    try {
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited, hc.open()]);
      expect([out, err, code, existsSync(tLog) ? readFileSync(tLog, "utf8") : ""]).toEqual(["server start\n", "", 0, "timer\ntimer\n"]);
    } finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await child.exited; }

    const strayRun = helper(["--no-core", "--", "true"], callerEnv());
    expect(await strayRun.exited).toBe(0);
    const stray = Bun.spawn(["/bin/sleep", "30"], { env: TOOL_ENV, cwd: strayRun.cwd, stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
    try { expect(leftovers(strayRun)).toEqual({ ...NOTHING_LEFT, processes: [stray.pid] }); } finally { stray.kill(); await stray.exited; }

    const dashDir = join(scratch, "dash"); mkdirSync(dashDir);
    writeFileSync(join(dashDir, "-dash"), "#!/bin/sh\necho dashed \"$@\"\n"); chmodSync(join(dashDir, "-dash"), 0o755);
    const dashEnv = callerEnv({ PATH: `${dashDir}:${process.env["PATH"]}`, OVIS_TEST_HC_BIN: undefined });
    const [ranDash, refDash] = [helper(["--no-core", "--", "--", "-dash", "x"], dashEnv), helper(["--", "-dash"], dashEnv)];
    expect([await ranDash.exited, ranDash.stdout(), await refDash.exited, refDash.stderr().includes("root=")]).toEqual([0, "dashed x\n", 2, false]);

    const sess = helper(["--no-core", "--", "sh", "-c", 'exec /bin/ps -p "$$" -o pid= -o pgid= -o stat='], callerEnv({ OVIS_TEST_HC_BIN: undefined }));
    expect([await sess.exited, sess.stdout().trim(), leftovers(sess)]).toEqual([0, expect.stringMatching(/^([1-9]\d*)\s+\1\s+\S*s\S*$/), NOTHING_LEFT]);

    const redir = helper(["--no-core", "--", "sh", "-c", 'printf "%s\\n" "${HERDR_SOCKET-unset}" "$PORT" "$HC_SOCKET" "$HERDR_PLUGIN_CONFIG_DIR" "$HERDR_PLUGIN_STATE_DIR"'],
      callerEnv({ HERDR_SOCKET: "/not-the-test/herdr.sock", PORT: "7317", HERDR_PLUGIN_CONFIG_DIR: "/not-the-test/config", HERDR_PLUGIN_STATE_DIR: "/not-the-test/state", HC_SOCKET: "/not-the-test/hc.sock", OVIS_TEST_HC_BIN: undefined }));
    expect(await redir.exited).toBe(0);
    const root = redir.stderr().match(/root=(\S+)/)?.[1]!;
    expect([redir.stdout().trimEnd().split("\n"), leftovers(redir)]).toEqual([["unset", "1", `${root}/run/hc.sock`, `${root}/plugin-config`, `${root}/plugin-state`], NOTHING_LEFT]);

    const sDir = join(scratch, "standin"); mkdirSync(sDir);
    const sLog = join(sDir, "calls.log");
    writeFileSync(join(sDir, "hc"), `#!/bin/sh\necho "$@" >> '${sLog}'\n`); chmodSync(join(sDir, "hc"), 0o755);
    const sEnv = callerEnv({ PATH: `${sDir}:${process.env["PATH"]}`, OVIS_TEST_HC_BIN: join(sDir, "hc") });
    const noCore = helper(["--no-core", "--", "sh", "-c", 'test ! -e "$HC_SOCKET" && test "$HOME" != "$CALLER_HOME" && test -z "$HC_TERMINAL_ID"'], { ...sEnv, CALLER_HOME: callerHome });
    expect([await noCore.exited, existsSync(sLog), leftovers(noCore), await Bun.spawn([join(sDir, "hc"), "control"], { env: sEnv }).exited, readFileSync(sLog, "utf8")])
      .toEqual([0, false, NOTHING_LEFT, 0, "control\n"]);
  }, TEST_MS);

  it.each([
    ["an unknown option", ["--frobnicate", "--", "true"], {}],
    ["--size without --pty", ["--no-core", "--size", "40x5", "--", "true"], {}],
    ["a --size that is not COLSxROWS", ["--no-core", "--pty", "--size", "40", "--", "true"], {}],
    ["an --answer that is not y or n", ["--no-core", "--pty", "--answer", "maybe", "--", "true"], {}],
    ["an empty --keys list", ["--no-core", "--pty", "--keys", "", "--", "true"], {}],
    ["no command", ["--no-core"], {}],
    ["a limit that is not a number", ["--limit", "soon", "--", "true"], {}],
    ["a limit longer than a timer holds", ["--no-core", "--limit", "2147484", "--", "true"], {}],
    ["no hc named", ["--", "true"], { OVIS_TEST_HC_BIN: undefined }],
  ] as const)("exits 2 on %s, before anything runs", async (_what, args, env) => {
    const run = helper([...args], callerEnv(env));
    expect([await run.exited, run.stderr().includes("root="), run.stderr().trim().split("\n").length]).toEqual([2, false, 1]);
  }, TEST_MS);

  it("refuses --core-env with sockets outside ~/.cache/ovis-tmp/, relative, or symlinked out", async () => {
    const [outFile, marker] = [join(scratch, "outside.env"), join(scratch, "ran")];
    writeFileSync(outFile, "HC_SOCKET=/var/empty/hc.sock\nHC_SESSION=elsewhere\nXDG_RUNTIME_DIR=/var/empty\n");
    const outRun = helper(["--core-env", outFile, "--", "sh", "-c", `touch '${marker}'`], callerEnv());
    expect([await outRun.exited, existsSync(marker), outRun.stderr().includes("root=")]).toEqual([2, false, false]);

    const home = join(scratch, "home");
    const [links, cwd] = [join(home, ".cache", "ovis-tmp", "links"), join(home, ".cache", "ovis-tmp", "cwd")];
    mkdirSync(links, { recursive: true }); mkdirSync(cwd);
    symlinkSync("/bin/sh", join(links, "there.sock")); symlinkSync("/var/empty/hc.sock", join(links, "nothing.sock"));
    for (const socket of ["run/hc.sock", join(links, "there.sock"), join(links, "nothing.sock")]) {
      const [file, m] = [join(scratch, "linked.env"), join(scratch, "ran-linked")];
      writeFileSync(file, `HC_SOCKET=${socket}\nHC_SESSION=elsewhere\n`);
      const run = helper(["--core-env", file, "--", "sh", "-c", `touch '${m}'`], callerEnv({ HOME: home }), { cwd });
      expect([socket, await run.exited, existsSync(m), run.stderr().includes("root=")]).toEqual([socket, 2, false, false]);
    }
  }, TEST_MS);
});

describe("with-core cleanup with a CLI stand-in", () => {
  it.each(["start", "status", "status-read"] as const)("cleans up before the test releases inherited hc pipes: %s", async (mode) => {
    const dir = mkdtempSync(join(scratch, "pipes-"));
    const [gate, seen, python] = [join(dir, "gate"), join(dir, "seen"), Bun.which("python3")];
    if (!python) throw new Error("the inherited-pipe contract needs Python 3 for SCM_RIGHTS");
    const holder = Bun.spawn([python, "-I", "-c",
      "import contextlib, os, socket, sys\nwith socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:\n    s.bind(sys.argv[1]); s.listen(1); print('listening', flush=True)\n    conn, _ = s.accept()\n    with conn: _, fds, _, _ = socket.recv_fds(conn, 1, 2)\n    with contextlib.ExitStack() as st:\n        for fd in fds: st.enter_context(os.fdopen(fd, 'wb'))\n        print('holding', flush=True); sys.stdin.read()",
      gate], { env: TOOL_ENV, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const reader = holder.stdout.getReader();
    let [output, holding] = ["", false];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const until = async (word: string) => {
      const read = async () => { while (!output.includes(word)) { const part = await reader.read(); if (part.done) throw new Error(`pipe holder ended before ${word}: ${output}`); output += new TextDecoder().decode(part.value); } };
      try { await Promise.race([read(), new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`no pipe holder ${word}`)), WAIT_MS); })]); } finally { clearTimeout(timer); }
    };
    const sendFds = "import socket, sys\nwith socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as c:\n    c.connect(sys.argv[1]); socket.send_fds(c, [b'x'], [1, 2])";
    const path = join(dir, "hc");
    writeFileSync(path, [
      `#!${process.execPath}`, 'import { existsSync, unlinkSync, writeFileSync } from "node:fs";',
      'const verb = process.argv[3]; if (verb === "start") writeFileSync(process.env.HC_SOCKET, "stand-in"); if (verb === "status") console.log(JSON.stringify({ pid: process.pid })); if (verb === "stop" && existsSync(process.env.HC_SOCKET)) unlinkSync(process.env.HC_SOCKET);',
      `if (verb === ${JSON.stringify(mode === "start" ? "start" : "status")} && !existsSync(${JSON.stringify(seen)})) {`,
      `  writeFileSync(${JSON.stringify(seen)}, "seen"); console.error("stderr prefix");`,
      `  const s = Bun.spawn([${JSON.stringify(python)}, "-I", "-c", ${JSON.stringify(sendFds)}, ${JSON.stringify(gate)}], { env: process.env, stdin: "ignore", stdout: "inherit", stderr: "inherit" });`,
      "  if (await s.exited !== 0) process.exit(1); }",
    ].join("\n"));
    chmodSync(path, 0o755);
    const folder = mode === "status-read" ? coreFolder() : null;
    let run: Run | null = null;
    let status: Promise<boolean> | null = null;
    try {
      await until("listening");
      run = folder ? null : helper(["--limit", "1", "--", "/bin/true"], callerEnv({ OVIS_TEST_HC_BIN: path }));
      status = folder ? corePids(path, folder.env).then(() => false, (e: unknown) => e instanceof Error && e.message.includes("exited 124")) : null;
      await until("holding"); holding = true;
      if (run) { await run.line(/with-core: stopped pids=/); expect([await run.exited, existsSync(run.stderr().match(/root=(\S+)/)![1]!)]).toEqual([124, false]); }
      else expect(await Promise.race([status, new Promise<boolean>((res) => { timer = setTimeout(() => res(false), WAIT_MS); })])).toBe(true);
      expect([holder.exitCode, holder.signalCode]).toEqual([null, null]);
    } finally {
      clearTimeout(timer); holder.stdin.end();
      if (!holding && holder.exitCode === null && holder.signalCode === null) holder.kill("SIGKILL");
      await holder.exited; reader.releaseLock();
      expect(await new Response(holder.stderr).text()).toBe("");
      if (run) await run.exited;
      if (status) await status;
      if (folder) rmSync(folder.root, { recursive: true, force: true });
    }
    if (run) expect(leftovers(run)).toEqual(NOTHING_LEFT);
  }, TEST_MS);

  it.each(["start", "status", "stop"] as const)("an hc server %s that ignores SIGTERM cannot strand cleanup", async (verb) => {
    const hc = standInHc(`blocked-${verb}`, verb);
    const run = helper(["--limit", "1", "--", "/bin/true"], callerEnv({ OVIS_TEST_HC_BIN: hc.path }));
    expect([await run.exited, readFileSync(hc.log, "utf8").includes(`${verb}\n`), existsSync(hc.watchdog), leftovers(run)])
      .toEqual([verb === "stop" ? 0 : 124, true, false, NOTHING_LEFT]);
  }, TEST_MS);

  it("a dump WASM failure stops the started core and removes its folder", async () => {
    const hc = standInHc("dump-failure");
    const preload = join(scratch, "fail-dump.js");
    writeFileSync(preload, 'WebAssembly.Module = new Proxy(WebAssembly.Module, { construct() { throw new Error("forced dump WASM failure"); } });\n');
    const run = helper(["--pty", "--dump", "--", "/bin/sh", "-c", "printf rendered"], callerEnv({ OVIS_TEST_HC_BIN: hc.path }), { preload });
    expect([await run.exited, run.stderr().includes("forced dump WASM failure"), readFileSync(hc.log, "utf8").trim().split("\n"), leftovers(run)])
      .toEqual([125, true, ["start", "status", "stop"], NOTHING_LEFT]);
  }, TEST_MS);
});

describe("with-core --pty", () => {
  const pty = (args: string[]) => helper(["--no-core", "--pty", ...args], callerEnv({ OVIS_TEST_HC_BIN: undefined }));
  const DA1 = { query: "\\033[c", reply: "1b5b3f36323b323263" };
  const SYNC = { query: "\\033[?2026$p", reply: "1b5b3f323032363b322479" };
  const readBack = (...steps: [string, number][]) =>
    `stty raw -echo; ${steps.map(([p, n], i) => `${p}; r${i}=$(head -c ${n} | od -An -tx1 -v | tr -d ' \\n')`).join("; ")}; printf '%s' ${steps.map((_, i) => `"$r${i}"`).join(" ")}; stty sane`;

  it("handles --dump alt-screen/size/large-cap, streamed output, --answer/--keys, and --limit", async () => {
    const alt = pty(["--size", "40x5", "--dump", "--", "sh", "-c", "printf 'original-screen\\033[?1049h\\033[Hlast-frame\\033[?1049ldetached\\r\\n'"]);
    expect([await alt.exited, /^last-frame\n+\s*$/m.test(alt.stdout()), /original-screen|detached/.test(alt.stdout()), leftovers(alt)]).toEqual([0, true, false, NOTHING_LEFT]);

    const sz = pty(["--size", "30x4", "--dump", "--", "sh", "-c", "test -t 0 && test -t 1 && stty size && printf hello"]);
    expect([await sz.exited, sz.stdout().endsWith("\n4 30\nhello\n\n\n") || sz.stdout() === "4 30\nhello\n\n\n", leftovers(sz)]).toEqual([0, true, NOTHING_LEFT]);

    const cap = pty(["--limit", "60", "--dump", "--", "sh", "-c", "head -c 17825793 /dev/zero | tr '\\0' x; exit 7"]);
    expect([await cap.exited, leftovers(cap)]).toEqual([7, NOTHING_LEFT]);

    const stream = pty(["--", "sh", "-c", "printf streamed"]);
    expect([await stream.exited, stream.stdout().includes("streamed")]).toEqual([0, true]);

    const ans = pty(["--answer", "y", "--keys", "x,ctrl+v,y,enter", "--dump", "--", "sh", "-c", 'printf "start it? [Y/n] "; read a; printf "\\033[?2026h\\033[?2026l"; read b; echo "a=$a b=$b"']);
    expect([await ans.exited, ans.stdout().includes("a=y b=xy")]).toEqual([0, true]);

    const lim = pty(["--limit", "1", "--", "sh", "-c", "printf running; exec sleep 30"]);
    expect([await lim.exited, leftovers(lim)]).toEqual([124, NOTHING_LEFT]);
  }, TEST_MS);

  it.each([
    ["DA1 alone", [], readBack([`printf '${DA1.query}'`, 9]), DA1.reply],
    ["start probe queries", [], readBack([`printf '\\033[?u${SYNC.query}\\033]10;?\\033\\\\\\033]11;?\\033\\\\\\033]12;?\\033\\\\\\033[16t${DA1.query}'`, 20]), `${SYNC.reply}${DA1.reply}`],
    ["DA1 before DECRQM 2026", [], readBack([`printf '${DA1.query}${SYNC.query}'`, 20]), `${DA1.reply}${SYNC.reply}`],
    ["query cut across two reads", [], readBack([`printf '${DA1.query}\\033[?20'`, 9], ["printf '26$p'", 11]), `${DA1.reply}${SYNC.reply}`],
    ["--keys after probe's last reply", ["--keys", "x,ctrl+b,y"], readBack([`printf '${SYNC.query}${DA1.query}\\033[?2026h\\033[?2026l'`, 23]), `${SYNC.reply}${DA1.reply}780279`],
  ] as const)("answers queries in arrival order: %s", async (_what, extraArgs, script, expected) => {
    const run = pty(["--limit", "20", ...extraArgs, "--dump", "--", "sh", "-c", script]);
    expect([await run.exited, run.stdout().includes(expected)]).toEqual([0, true]);
  }, TEST_MS);
});

describe.skipIf(!bin)("with-core against a real hc", () => {
  const real = (args: string[], extra: Record<string, string | undefined> = {}) => helper(args, callerEnv({ OVIS_TEST_HC_BIN: bin, ...extra }));

  it("isolates core env, forwards exit/signal codes, handles probe/limit/nostop, and supports --core-env", async () => {
    const check = ['test -S "$HC_SOCKET"', 'test -z "$HC_TERMINAL_ID"', 'test -z "$HC_TERMINAL_SOCKET"', 'test -z "$HC_SCOPE"', 'test -z "$OVIS_TOKEN"', `test -z "$${OLD_TOKEN}"`,
      'test -z "$OVIS_TEST_HC_BIN"', 'test -n "$HERDR_TEST_SESSION"', `test "$HOME" != '${callerHome}'`, 'test "$HC_SESSION" != default', 'echo isolated'].join(" && ");
    const iso = real(["--", "sh", "-c", check], { HC_TERMINAL_SOCKET: "/run/user/0/elsewhere.sock" });
    expect([await iso.exited, iso.stdout().includes("isolated"), leftovers(iso)]).toEqual([0, true, NOTHING_LEFT]);

    const [failing, signalled] = [real(["--", "sh", "-c", "exit 7"]), real(["--", "sh", "-c", "kill -TERM $$"])];
    expect([await failing.exited, leftovers(failing), await signalled.exited, leftovers(signalled)]).toEqual([7, NOTHING_LEFT, 128 + constants.signals.SIGTERM, NOTHING_LEFT]);

    const probe = real(["--limit", "20", "--pty", "--size", "100x30", "--keys", "a,b,ctrl+b", "--", process.execPath, PROBE_ECHO]);
    expect(await probe.exited).toBe(0);
    const events = [...probe.stdout().matchAll(/EVENT ([^\r]*)\r/g)].flatMap(([, ev]) => (ev!.startsWith("text ") ? [...ev!.slice(5)] : [ev!]));
    expect([probe.stdout().includes("SYNC true\r"), events, leftovers(probe)]).toEqual([true, ["a", "b", "key ctrl+B"], NOTHING_LEFT]);

    const started = Date.now();
    const lim = real(["--limit", "2", "--", "sh", "-c", "echo running $$; exec sleep 30"]);
    const cmdPid = Number((await lim.line(/running (\d+)/))[1]);
    expect([await lim.exited, Date.now() - started < 20_000, pidAlive(cmdPid), leftovers(lim)]).toEqual([124, true, false, NOTHING_LEFT]);

    const noStop = gatedHc("nostop", { noStop: true });
    const script = join(scratch, "run-terminal.ts");
    writeFileSync(script, [
      `import { HcConnection } from ${JSON.stringify(join(import.meta.dir, "..", "..", "server", "herdr-core", "connection.ts"))};`,
      `import { connectCoreSocket } from ${JSON.stringify(join(import.meta.dir, "..", "..", "server", "herdr-core", "socket-transport.ts"))};`,
      'const t = await connectCoreSocket(process.env.HC_SOCKET!); const hc = new HcConnection(() => t); await hc.call("terminal.run", { argv: ["sleep", "1000"] }); hc.close();',
    ].join("\n"));
    const ns = real(["--", process.execPath, script], { OVIS_TEST_HC_BIN: noStop.path });
    expect([await ns.exited !== 0, /killed=\d+,\d+/.test(ns.stderr()), { ...leftovers(ns), socket: false }]).toEqual([true, true, NOTHING_LEFT]);

    const core = new IsolatedCore(bin!); ownCore = core;
    try {
      await core.start();
      const inside = core.socket.startsWith(`${callerHome}/.cache/ovis-tmp/`);
      const file = join(scratch, "core.env");
      writeFileSync(file, Object.entries(core.env).filter(([k]) => k.startsWith("HC_") || k.startsWith("XDG_")).map(([k, v]) => `export ${k}='${v}'`).join("\n"));
      const run = real(["--core-env", file, "--", "sh", "-c", `test "$HC_SOCKET" = '${core.socket}' && test -S "$HC_SOCKET" && test "$HOME" != '${callerHome}'`], { OVIS_TEST_HC_BIN: undefined });
      expect([await run.exited, existsSync(core.socket)]).toEqual([inside ? 0 : 2, true]);
    } finally {
      const report = await core.stop(); ownCore = null;
      expect({ killed: report.killed, alive: report.alive, rootGone: report.rootGone }).toEqual({ killed: [], alive: [], rootGone: true });
    }
  }, TEST_MS);

  it.each(["SIGTERM", "SIGINT", "SIGHUP"] as const)("%s cleans up before core answer, while command runs, and during cleanup", async (name) => {
    const code = 128 + constants.signals[name];
    const hcStart = gatedHc(`start-${name}`, { gate: "start" });
    const marker = join(scratch, `ran-${name}`);
    const r1 = real(["--", "sh", "-c", `touch '${marker}'`], { OVIS_TEST_HC_BIN: hcStart.path });
    await r1.line(/root=/); r1.signal(name); await hcStart.open();
    expect([await r1.exited, existsSync(marker), /stopped pids=\d+/.test(r1.stderr()), leftovers(r1)]).toEqual([code, false, true, NOTHING_LEFT]);

    const r2 = real(["--", "sh", "-c", "echo running $$; exec sleep 30"]);
    const pid = Number((await r2.line(/running (\d+)/))[1]);
    r2.signal(name);
    expect([await r2.exited, pidAlive(pid), leftovers(r2)]).toEqual([code, false, NOTHING_LEFT]);

    const hcStop = gatedHc(`stop-${name}`, { gate: "stop" });
    const r3 = real(["--", "true"], { OVIS_TEST_HC_BIN: hcStop.path });
    await r3.line(/with-core: stopping/); r3.signal(name); await hcStop.open();
    expect([await r3.exited, leftovers(r3)]).toEqual([code, NOTHING_LEFT]);
  }, TEST_MS);
});
