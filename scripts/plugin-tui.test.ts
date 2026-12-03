import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { writeSaved } from "../app/electron/src/children.ts";
import { processStartSync } from "../shared/desktop-process.ts";
import { recordDesktopListener } from "../server/desktop-listener.ts";
import { ENTRIES } from "../server/entries.ts";
import { DEFAULT_PORT } from "../shared/protocol.ts";
import { ovisServer } from "../tui/core/ovis-server.ts";
import { type Held, LEAVE, LEAVE_ALL } from "../tui/host/guard.ts";
import * as libc from "./libc.ts";
import { waiterCommand } from "./plugin-tui-waiter.ts";
import { importClosure, read } from "./source-scan.ts";
import { answersWithin, callerEnv, launchBareTui, launchTui, readLine, screenStart, shellEnv, systemParts, tuiEnv, WINDOWS_MESSAGE, type LaunchParts, type Probe } from "./plugin-tui.ts";
import { createScratchPool, parseRecordedEnv, ROOT, spawnText, writeExecutable, writeFile } from "./plugin.test-helpers.ts";

const pool = createScratchPool("ovis-plugin-tui-");
let scratch = "";
beforeEach(() => { scratch = pool.make(); });
afterEach(() => {
  for (const dir of [join(scratch, "config")]) if (existsSync(dir)) chmodSync(dir, 0o755);
  pool.cleanup();
});

const SAVED = new Uint8Array([1, 2, 3]);
const SOCKET = "/scratch/hc.sock";
const HOLD = "/scratch/held";
const HOME = "/nonexistent-home";
const APP_ORIGIN = `http://127.0.0.1:${DEFAULT_PORT}`;
const BASE_PATH = process.env["PATH"] ?? "/usr/bin:/bin";

type End = { code: number | null; signal: NodeJS.Signals | null };
interface Fake {
  readonly calls: string[];
  readonly codes: () => string[];
  readonly said: string[];
  readonly runs: { command: readonly string[]; env: Record<string, string>; cwd: string | undefined }[];
  readonly restored: Uint8Array[];
  readonly written: string[];
  readonly finds: { env: Record<string, string>; selector: Readonly<Record<string, string | undefined>> }[];
  readonly unheld: () => number;
  readonly handlers: Map<string, () => void>;
  readonly parts: LaunchParts;
}

function fake(opts: { flushed?: boolean[]; probes?: Probe[]; answer?: string | null; hc?: string | null; started?: number; answers?: boolean; end?: End | Promise<End>; held?: Held | null; over?: Partial<LaunchParts> } = {}): Fake {
  const calls: string[] = [], said: string[] = [], runs: Fake["runs"] = [], restored: Uint8Array[] = [], written: string[] = [], finds: Fake["finds"] = [];
  const handlers = new Map<string, () => void>();
  const probes = [...opts.probes ?? [{ kind: "core" } as const]];
  const flushed = [...opts.flushed ?? []];
  let unheld = 0;
  const parts: LaunchParts = {
    platform: "linux", isTty: true, caller: { HOME, HC_SOCKET: SOCKET, PATH: "/usr/bin" }, settings: {},
    screen: { command: ["screen"], cwd: "/install", file: null }, folder: "/home/me/project",
    probe: async (socket) => { calls.push(`probe ${socket}`); return probes.length > 1 ? probes.shift()! : probes[0]!; },
    answers: async (socket, ms) => { calls.push(`answers ${socket} within ${ms}`); return opts.answers ?? true; },
    findHc: async (env, selector) => { calls.push("find"); finds.push({ env, selector }); return opts.hc === undefined ? "/bin/hc" : opts.hc; },
    startCore: async (hc) => { calls.push(`start ${hc}`); return { code: opts.started ?? 0, err: opts.started ? "it broke\n" : "" }; },
    discard: () => { calls.push("discard"); return flushed.shift() ?? true; },
    show: (text) => { calls.push(text === " " ? "show space" : "show question"); return true; },
    line: () => { calls.push("line"); return opts.answer === undefined ? "" : opts.answer; },
    run: (command, run) => { calls.push(`run ${command.join(" ")}`); runs.push({ command, ...run }); return { exited: Promise.resolve(opts.end ?? { code: 0, signal: null }), kill: (sig) => { calls.push(`kill ${sig}`); } }; },
    holdFile: () => opts.held === null ? null : { path: HOLD, held: () => opts.held ?? "none", remove: () => { unheld++; } },
    terminal: { save: () => SAVED, restore: (s) => { restored.push(s); }, write: (b) => { written.push(b); } },
    on: (sig, handler) => { calls.push(`on ${sig}`); handlers.set(sig, handler); return () => { calls.push(`off ${sig}`); }; },
    err: (text) => { said.push(text); },
    ...opts.over,
  };
  return { calls, codes: () => said.flatMap((t) => [...t.matchAll(/^ovis tui: ([a-z_]+): /gm)].map((m) => m[1]!)), said, runs, restored, written, finds, unheld: () => unheld, handlers, parts };
}

const work = (calls: string[]) => calls.filter((c) => !/^(on|off) /.test(c));
const RAN = ["probe /scratch/hc.sock", "run screen"];
const ASKED = ["probe /scratch/hc.sock", "discard", "show question", "discard", "show space", "line"];
const START = [...ASKED, "find", "start /bin/hc", "answers /scratch/hc.sock within 30000"];
const STARTED = [...START, "run screen"];
const none: Probe = { kind: "none" };
const core: Probe = { kind: "core" };

describe("bare terminal screen selection", () => {
  it.each([
    { args: [], over: {}, expected: 0, calls: ["probe /scratch/hc.sock", "run screen"] },
    { args: ["--session", "work"], over: {}, expected: 0, calls: ["probe /run/test/herdr-core/work.sock", "run screen"] },
    { args: ["--session=work"], over: {}, expected: 0, calls: ["probe /run/test/herdr-core/work.sock", "run screen"] },
    { args: ["--session"], over: {}, expected: null, calls: [] },
    { args: [], over: { platform: "darwin" as const }, expected: 0, calls: ["probe /scratch/hc.sock", "run screen"] },
    { args: [], over: { platform: "win32" as const }, expected: null, calls: [] },
    { args: [], over: { isTty: false }, expected: null, calls: [] },
    { args: ["--session=work"], over: { isTty: false }, expected: null, calls: [] },
    ...["", "status", "tui", "--help", "--bogus", "--sessions"].map((arg) => ({ args: [arg], over: {}, expected: null, calls: [] })),
  ])("dispatches $args with $over", async ({ args, over, expected, calls }) => {
    const run = fake({ over: { caller: { HOME, HC_SOCKET: SOCKET, XDG_RUNTIME_DIR: "/run/test" }, ...over } });
    expect(await launchBareTui(args, run.parts)).toBe(expected);
    expect(run.calls.filter((c) => /^(probe|run|find|start|discard|line)/u.test(c))).toEqual([...calls]);
  });

  it.each([{ args: [] }, { args: ["--session=work"] }])("returns to status without asking when core does not answer ($args)", async ({ args }) => {
    const run = fake({ probes: [none] });
    expect(await launchBareTui(args, run.parts)).toBeNull();
    expect([run.calls.length, run.calls[0]?.startsWith("probe "), run.said]).toEqual([1, true, []]);
  });
});

describe.skipIf(process.platform === "win32")("the small terminal waiter", () => {
  const runWaiter = (command: string, hold = "", input = "") =>
    spawnText(waiterCommand(["/bin/sh", "-c", command], hold), { env: { PATH: "/usr/bin:/bin", A: "x=y z" }, cwd: scratch, stdin: input });

  it("preserves stdin, exported values, and exit status", async () => {
    const res = await runWaiter('read line; printf "%s %s" "$A" "$line"; exit 3', "", "typed\n");
    expect([res.exitCode, res.out]).toEqual([3, "x=y z typed"]);
  });

  it.each([["0", ""], ["1", LEAVE], ["2", LEAVE_ALL]])("after a crash undoes only recorded modes (%s)", async (held, undo) => {
    const dir = mkdtempSync(join(scratch, "held-"));
    const path = join(dir, "held");
    writeFileSync(path, held);
    const res = await runWaiter("kill -KILL $$", path);
    expect([res.exitCode, res.out, existsSync(dir)]).toEqual([137, undo, false]);
  });

  it.each([["SIGTERM", 143], ["SIGHUP", 129]] as const)("forwards %s immediately after ignored SIGINT", async (signal, status) => {
    for (let round = 0; round < 20; round++) {
      const child = Bun.spawn(waiterCommand(["/bin/sh", "-c", "echo up; exec /bin/sleep 15"], ""), { env: { PATH: "/usr/bin:/bin" }, cwd: scratch, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
      const reader = child.stdout.getReader();
      try {
        expect(new TextDecoder().decode((await reader.read()).value)).toBe("up\n");
        child.kill("SIGINT");
        child.kill(signal);
        expect(await child.exited).toBe(status);
      } finally {
        reader.releaseLock();
        if (child.exitCode === null && child.signalCode === null) child.kill(signal);
        await child.exited;
      }
    }
  }, 30_000);
});

describe("the launch decision table", () => {
  it.each([
    ["win32 runs nothing", { over: { platform: "win32" as const } }, [], 1, [], []],
    ["a core answers: the screen, nothing asked", {}, [], 0, RAN, []],
    ["on macOS too", { over: { platform: "darwin" as const } }, [], 0, RAN, []],
    ["the screen's exit code is the launcher's", { end: { code: 3, signal: null } }, [], 3, RAN, []],
    ["no core, Enter: hc found, core started, screen runs", { probes: [none] }, [], 0, STARTED, []],
    ["no core, y", { probes: [none], answer: "y" }, [], 0, STARTED, []],
    ["no core, Yes with blanks", { probes: [none], answer: " Yes " }, [], 0, STARTED, []],
    ["started core never answers in time: no screen", { probes: [none], answers: false }, [], 1, START, ["no_answer"]],
    ["Enter typed ahead that cannot be flushed: no_core", { probes: [none], flushed: [false], answer: "" }, [], 1, ["probe /scratch/hc.sock", "discard"], ["no_core"]],
    ["Enter arriving during question write cannot be flushed: no_core", { probes: [none], flushed: [true, false], answer: "" }, [], 1, ASKED.slice(0, 4), ["no_core"]],
    ["no core, n", { probes: [none], answer: "n" }, [], 1, ASKED, ["no_core"]],
    ["no core, no", { probes: [none], answer: "no" }, [], 1, ASKED, ["no_core"]],
    ["no core, other answer", { probes: [none], answer: "maybe" }, [], 1, ASKED, ["no_core"]],
    ["no core, input ended", { probes: [none], answer: null }, [], 1, ASKED, ["no_core"]],
    ["not a terminal, no core", { probes: [none], over: { isTty: false } }, [], 1, ["probe /scratch/hc.sock"], ["no_core"]],
    ["not a terminal, a core", { over: { isTty: false } }, [], 1, ["probe /scratch/hc.sock"], ["not_a_terminal"]],
    ["no hc program", { probes: [none], hc: null }, [], 1, [...ASKED, "find"], ["no_hc"]],
    ["hc server start fails", { probes: [none], started: 3 }, [], 1, [...ASKED, "find", "start /bin/hc"], ["start_failed"]],
    ["connect fails otherwise", { probes: [{ kind: "failed" as const, code: "closed", reason: "EACCES" }] }, [], 1, ["probe /scratch/hc.sock"], ["closed"]],
    ["-h goes straight to screen", { over: { isTty: false } }, ["-h"], 0, ["run screen -h"], []],
    ["-V and wrong argument too", {}, ["-V", "--bad"], 0, ["run screen -V --bad"], []],
  ] as [string, Parameters<typeof fake>[0], string[], number, string[], string[]][])("%s", async (_, opts, argv, exit, calls, codes) => {
    const run = fake(opts);
    expect([await launchTui(argv, run.parts), work(run.calls), run.codes()]).toEqual([exit, calls, codes]);
    if (opts?.over?.platform === "win32") expect(run.said).toEqual([WINDOWS_MESSAGE]);
  });

  it.each([
    ["a line sent with Enter", "y\n", "y"],
    ["an empty line: Enter alone", "\n", ""],
    ["only the first of two lines", "n\nyes\n", "n"],
    ["end of input with nothing typed", "", null],
    ["space cut short by EOF", " ", null],
    ["y cut short by EOF", "y", null],
  ])("reads as an answer only a newline-terminated line: %s", (_, typed, line) => {
    const bytes = Buffer.from(typed);
    let at = 0;
    expect(readLine((one) => at === bytes.length ? 0 : ((one[0] = bytes[at++]!), 1))).toBe(line);
  });

  it("handles unreadable terminal, answersWithin polling/timeout, and OVIS_TUI_BIN deprecation", async () => {
    expect(readLine(() => { throw Object.assign(new Error("EIO"), { code: "EIO" }); })).toBeNull();

    const asked: string[] = [];
    const replies: Probe[] = [none, { kind: "failed", code: "closed", reason: "ECONNRESET" }, core];
    expect(await answersWithin(async (s) => { asked.push(s); return replies.shift()!; }, SOCKET, 600_000)).toBe(true);
    expect(asked).toEqual([SOCKET, SOCKET, SOCKET]);

    let count = 0;
    const from = performance.now();
    expect(await answersWithin(async () => { count++; return none; }, SOCKET, 150)).toBe(false);
    expect(performance.now() - from).toBeGreaterThanOrEqual(150);
    expect(count).toBeGreaterThanOrEqual(1);

    for (const over of [{ caller: { HOME, HC_SOCKET: SOCKET, OVIS_TUI_BIN: "/opt/ovis-tui" } }, { settings: { OVIS_TUI_BIN: "~/ovis-tui" } }]) {
      const run = fake({ over });
      expect([await launchTui([], run.parts), run.codes(), work(run.calls)]).toEqual([0, ["tui_bin_unused"], RAN]);
    }
  });
});

describe("core choice", () => {
  const caller = { HC_SOCKET: "/run/me/caller.sock", HC_SESSION: "caller", PATH: "/usr/bin" };
  const settings = { HC_SOCKET: "/run/me/settings.sock", HC_SESSION: "ovis" };
  const picked = (env: Record<string, string | undefined>) => ({ HC_SOCKET: env["HC_SOCKET"], HC_SESSION: env["HC_SESSION"] });

  it.each([
    ["flag over everything, clearing HC_SOCKET", "work", caller, settings, { HC_SOCKET: undefined, HC_SESSION: "work" }],
    ["caller socket over settings", null, { HC_SOCKET: "/run/me/caller.sock" }, settings, { HC_SOCKET: "/run/me/caller.sock", HC_SESSION: undefined }],
    ["caller session over settings", null, { HC_SESSION: "caller" }, settings, { HC_SOCKET: undefined, HC_SESSION: "caller" }],
    ["settings when caller names no core", null, { PATH: "/usr/bin" }, settings, settings],
    ["session in settings alone", null, {}, { HC_SESSION: "ovis" }, { HC_SOCKET: undefined, HC_SESSION: "ovis" }],
    ["hc default when nobody names one", null, { PATH: "/usr/bin" }, {}, { HC_SOCKET: undefined, HC_SESSION: undefined }],
  ] as const)("%s", async (_, session, from, set, expected) => {
    const run = fake({ over: { caller: { HOME, XDG_RUNTIME_DIR: "/run/test", ...from }, settings: set } });
    expect(await launchTui(session === null ? [] : ["--session", session], run.parts)).toBe(0);
    expect(picked(run.runs[0]!.env)).toEqual(expected);
  });

  it("resolves relative sockets, strips OVIS_TOKEN, and passes local server origin", async () => {
    const rel = fake({ over: { caller: { HOME, HC_SOCKET: "./relative.sock" } } });
    expect([await launchTui([], rel.parts), work(rel.calls), rel.runs[0]?.env["HC_SOCKET"]]).toEqual([0, ["probe /home/me/project/relative.sock", "run screen"], "/home/me/project/relative.sock"]);

    const flagged = fake({ over: { caller: { HOME, HC_SOCKET: SOCKET, XDG_RUNTIME_DIR: "/run/test", OVIS_TOKEN: "secret", PATH: "/usr/bin" } } });
    expect([await launchTui(["--session", "work"], flagged.parts), work(flagged.calls)]).toEqual([0, ["probe /run/test/herdr-core/work.sock", "run screen"]]);
    expect(flagged.runs[0]!.env).toEqual({ HOME, HC_SESSION: "work", XDG_RUNTIME_DIR: "/run/test", PATH: "/usr/bin", OVIS_TUI_CWD: "/home/me/project", OVIS_TUI_HOLD: HOLD, OVIS_TUI_SERVER: APP_ORIGIN });

    const fromSet = fake({ over: { caller: { HOME, XDG_RUNTIME_DIR: "/run/test" }, settings: { HC_SESSION: "ovis", OVIS_TOKEN: "secret" } } });
    expect([await launchTui([], fromSet.parts), work(fromSet.calls)]).toEqual([0, ["probe /run/test/herdr-core/ovis.sock", "run screen"]]);
    expect(fromSet.runs[0]!.env).toEqual({ HOME, HC_SESSION: "ovis", XDG_RUNTIME_DIR: "/run/test", OVIS_TUI_CWD: "/home/me/project", OVIS_TUI_HOLD: HOLD, OVIS_TUI_SERVER: APP_ORIGIN });

    writeFileSync(join(scratch, "plugin-port"), "17551\n");
    for (const [set, addr] of [[{ OVIS_STATE_DIR: scratch }, "http://127.0.0.1:17551"], [{ OVIS_STATE_DIR: scratch, HOST: "0.0.0.0", PORT: "18555" }, "http://127.0.0.1:18555"], [{ OVIS_STATE_DIR: scratch, HOST: "example.test", PORT: "18555" }, ""]] as const) {
      const run = fake({ over: { settings: set, caller: { HOME, HC_SOCKET: SOCKET, OVIS_TUI_SERVER: "http://evil.test:80" } } });
      expect([await launchTui([], run.parts), run.runs[0]?.env["OVIS_TUI_SERVER"]]).toEqual([0, addr]);
    }
  });

  it("handles unverified and restarted desktop listeners for worktree actions", async () => {
    const record = join(scratch, "desktop.json");
    writeFileSync(record, JSON.stringify({ port: 18555, server: null }));
    const unverified = fake({ over: { caller: { HOME, HC_SOCKET: SOCKET, PORT: "18555", OVIS_DESKTOP_COMMAND: "1", OVIS_DESKTOP_COMMAND_RECORD: record } } });
    expect([await launchTui([], unverified.parts), unverified.runs[0]?.env["OVIS_TUI_SERVER"]]).toEqual([0, ""]);
    const env0 = unverified.runs[0]?.env ?? {};
    expect(await ovisServer(env0["OVIS_TUI_SERVER"] ?? null, undefined, env0).createWorktree("w1", "worktree/a")).toMatchObject({ ok: false, code: "ovis_desktop_not_running" });

    const seen: string[] = [];
    const http = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
      seen.push(new URL(req.url).pathname);
      return Response.json({ ok: true, path: "/p", forced: false, workspace_id: "w2", pane_id: "p1", branch: "worktree/a", already_open: false });
    } });
    const next = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { env: process.env, stdin: "ignore" });
    const save = (pid: number) => { writeSaved(record, { port: Number(http.port), server: { pid, ready: true, bun: process.execPath, started: processStartSync(pid) } }); return recordDesktopListener(record, pid); };
    const withdraw = save(process.pid);
    try {
      const run = fake({ over: { caller: { HOME, HC_SOCKET: SOCKET, PORT: String(http.port), OVIS_DESKTOP_COMMAND: "1", OVIS_DESKTOP_COMMAND_RECORD: record } } });
      expect(await launchTui([], run.parts)).toBe(0);
      const env = run.runs[0]?.env ?? {};
      const server = ovisServer(env["OVIS_TUI_SERVER"] ?? null, undefined, env);
      expect(await server.removeWorktree("w1")).toMatchObject({ ok: true });
      const withdrawNext = save(next.pid);
      try {
        const results = await Promise.all([server.createWorktree("w1", "worktree/a"), server.removeWorktree("w1")]);
        expect(seen).toEqual(["/api/worktree/remove-checked"]);
        for (const r of results) expect(r).toMatchObject({ ok: false, code: "ovis_desktop_changed" });
      } finally { withdrawNext(); }
    } finally {
      withdraw(); next.kill(); await next.exited; await http.stop(true);
    }
  });

  it.each([
    ["caller socket", [], { HC_SOCKET: "/run/me/hc.sock" }, {}, "HC_SOCKET=/run/me/hc.sock hc server start"],
    ["flag over inherited socket", ["--session", "work"], { HC_SOCKET: "/run/me/hc.sock" }, {}, "env -u HC_SOCKET HC_SESSION=work hc server start"],
    ["settings session", [], {}, { HC_SESSION: "ovis" }, "HC_SESSION=ovis hc server start"],
    ["hc default", [], {}, {}, "hc server start"],
    ["path with spaces and quote", [], { HC_SOCKET: "/run/my core/it's.sock" }, {}, "HC_SOCKET='/run/my core/it'\\''s.sock' hc server start"],
  ])("prints exact start command for %s", async (_, argv, c, s, command) => {
    const run = fake({ probes: [none], answer: "n", over: { caller: { HOME, XDG_RUNTIME_DIR: "/run/test", ...c }, settings: s } });
    expect(await launchTui(argv, run.parts)).toBe(1);
    expect(run.said.join("").split("\n")[1]).toBe(`  ${command}`);
  });
});

describe("signals and the terminal", () => {
  it("ignores SIGINT, forwards SIGTERM/SIGHUP, and cleans up on spawn failure", async () => {
    let end!: (v: End) => void;
    const run = fake({ end: new Promise<End>((resolve) => { end = resolve; }) });
    const ran = launchTui([], run.parts);
    for (let t = 0; t < 50 && !run.calls.includes("run screen"); t++) await Promise.resolve();
    expect(run.calls).toEqual(["probe /scratch/hc.sock", "on SIGINT", "on SIGTERM", "on SIGHUP", "run screen"]);
    run.handlers.get("SIGINT")!(); run.handlers.get("SIGTERM")!(); run.handlers.get("SIGHUP")!();
    end({ code: 143, signal: null });
    expect([await ran, run.calls.slice(5), run.written]).toEqual([143, ["kill SIGTERM", "kill SIGHUP", "off SIGINT", "off SIGTERM", "off SIGHUP"], []]);

    const fail = fake({ over: { run: () => { throw new Error("ENOENT"); } } });
    expect([await launchTui([], fail.parts), fail.codes()]).toEqual([1, ["start_failed"]]);
    expect(fail.calls.filter((c) => c.startsWith("off ")).sort()).toEqual(["off SIGHUP", "off SIGINT", "off SIGTERM"]);
  });

  const realRun = (script: string, held?: Held | null) =>
    fake({ ...(held === undefined ? {} : { held }), over: { screen: { command: ["/bin/sh", "-c", script], cwd: scratch, file: null }, run: systemParts({}, scratch).run } });

  it.skipIf(process.platform === "win32").each([
    ["none", "none", []],
    ["modes", "modes", [LEAVE]],
    ["modes+watch", "modes+watch", [LEAVE_ALL]],
    ["no hold file", null, []],
  ] as const)("after SIGKILL restores settings and undoes held modes (%s)", async (_, held, written) => {
    const run = realRun("kill -KILL $$", held);
    expect([await launchTui([], run.parts), run.restored, run.written, run.unheld()]).toEqual([137, [SAVED], [...written], held === null ? 0 : 1]);
  });

  it.skipIf(process.platform === "win32")("writes nothing after clean exit and initializes hold file cleanly", async () => {
    for (const [script, code] of [["exit 0", 0], ["exit 143", 143]] as const) {
      const run = realRun(script, "modes");
      expect([await launchTui([], run.parts), run.restored, run.written, run.unheld()]).toEqual([code, [], [], 1]);
    }
    const hold = systemParts({ TMPDIR: scratch }, scratch).holdFile()!;
    try { expect([dirname(dirname(hold.path)), existsSync(hold.path), hold.held()]).toEqual([scratch, true, "none"]); }
    finally { hold.remove(); }
  });

  it.skipIf(process.platform === "win32").each([
    ["shell temp folder", () => scratch],
    ["relative folder", () => relative(process.cwd(), scratch)],
    ["missing folder", () => join(scratch, "no-such-folder")],
  ])("creates and cleans hold file when TMPDIR is %s", async (_, temp) => {
    const system = systemParts({ TMPDIR: temp() }, scratch);
    const screen = `import { openHold } from ${JSON.stringify(join(ROOT, "tui", "host", "hold.ts"))}; openHold(process.env.OVIS_TUI_HOLD)("modes+watch"); process.kill(process.pid, "SIGKILL");`;
    let hold = "";
    const run = fake({ over: { screen: { command: [process.execPath, "-e", screen], cwd: scratch, file: null }, run: system.run, holdFile: () => { const m = system.holdFile(); hold = m?.path ?? ""; return m; } } });
    expect([await launchTui([], run.parts), run.written, isAbsolute(hold), existsSync(dirname(hold))]).toEqual([137, [LEAVE_ALL], true, false]);
    expect(readdirSync(scratch).filter((n) => n.startsWith("ovis-tui-"))).toEqual([]);
  });
});

describe("the shell's environment", () => {
  const SHELL = { PATH: "/usr/bin", HOME: "/home/me", SHELLV: "shell" };

  it("drops cross-file/nested-default dotenv vars, optional routing vars, and prefers kernel env", async () => {
    writeFileSync(join(scratch, ".env"), ["DB_HOST=localhost", "DEFAULT_TOKEN=tok_123", "TOKEN=${TOKEN_OVERRIDE:-$DEFAULT_TOKEN}", 'WINDIR="C:\\repos\\app"', "TZ=UTC", "HC_API_KEY=canary", "PATH=/wrong", "HOME=/wrong", "TERM=dumb"].join("\n"));
    writeFileSync(join(scratch, ".env.local"), "DATABASE_URL=postgres://app:canary@$DB_HOST/app\n");
    const shell = { PATH: BASE_PATH, HOME: scratch, TERM: "xterm-256color", PORT: "1", HERDR_PLUGIN_CONFIG_DIR: join(scratch, "config"), HC_SOCKET: join(scratch, "hc.sock"), HERDR_TEST_SESSION: "row60-repro", XDG_RUNTIME_DIR: join(scratch, "run") };
    const { out, err, exitCode } = await spawnText([process.execPath, "-e", `import { callerEnv } from ${JSON.stringify(join(ROOT, "scripts", "plugin-tui.ts"))};
const names = ["DB_HOST", "DEFAULT_TOKEN", "TOKEN", "WINDIR", "TZ", "HC_API_KEY", "DATABASE_URL"];
console.log(JSON.stringify({ loaded: names.filter(n => Object.hasOwn(process.env, n)), caller: callerEnv({ kernel: () => null, env: process.env, cwd: process.cwd() }) }));`], { cwd: scratch, env: shell });
    expect(exitCode, err).toBe(0);
    const { loaded, caller } = JSON.parse(out);
    expect(loaded).toEqual(["DB_HOST", "DEFAULT_TOKEN", "TOKEN", "WINDIR", "TZ", "HC_API_KEY", "DATABASE_URL"]);
    const { PATH: _p, HOME: _h, TERM: _t, ...unnamed } = shell;
    expect(caller).toMatchObject(unnamed);
    expect([...loaded, "PATH", "HOME", "TERM"].filter((n: string) => Object.hasOwn(caller, n))).toEqual([]);

    const optEnv = { HC_SOCKET: "/scratch/file.sock", HC_SESSION: "file", TZ: "UTC", TMPDIR: "/file", HC_API_KEY: "canary", XDG_CONFIG_HOME: "/file-config", LC_SECRET: "canary" };
    expect(shellEnv({ kernel: null, env: { ...SHELL, ...optEnv }, dotenv: [Object.entries(optEnv).map(([k, v]) => `${k}=${v}`).join("\n")] })).toEqual(SHELL);
    expect(shellEnv({ kernel: "PATH=/usr/bin\0HOME=/home/me\0DOUBLE=shell\0EMPTY=\0WITH_EQ=a=b\0", env: { ...SHELL, FROM_FILE: "x" }, dotenv: ["FROM_FILE=x\n"] }))
      .toEqual({ PATH: "/usr/bin", HOME: "/home/me", DOUBLE: "shell", EMPTY: "", WITH_EQ: "a=b" });
  });

  it.each([
    ["cross-file reference", "K=$LOWER\n"], ["nested default", "K=${MISSING:-${OTHER:-$HOME}}\n"],
    ["single quotes", "K='pa$$word'\n"], ["carriage returns", 'K="a\\r\\nb"\r\n'],
    ["non-ASCII blanks", "K=\u00a0value\u3000\n"], ["Unicode line separator", "K=a\u2028b\n"],
    ["empty braces", "K=${}\n"], ["unquoted comment", "K=value#comment\n"],
    ["quoted multiline", 'K="first\nsecond"\n'], ["BOM, export and colon", "\ufeff export K : value\r\n"],
    ["lone CR", "OTHER=value\rK=value\r"], ["line break before delimiter", "export\nK\n = value\n"],
    ["dotted and dashed key", "K=other\nk.dash-key=value\n"],
  ])("fallback drops name regardless of value: %s", (_, dotenv) => {
    expect(shellEnv({ kernel: null, env: { ...SHELL, K: "a different shell value", "k.dash-key": "shell" }, dotenv: [dotenv] }))
      .toEqual(dotenv.includes("k.dash-key") ? SHELL : { ...SHELL, "k.dash-key": "shell" });
  });

  it.each(["PATH", "HOME", "TERM", "USER", "LOGNAME", "SHELL"])("fallback drops %s when file names it and keeps it otherwise", (name) => {
    expect(shellEnv({ kernel: null, env: { [name]: "/only/from/folder", OTHER: "shell" }, dotenv: [`${name}=/only/from/folder\n`] })).toEqual({ OTHER: "shell" });
    expect(shellEnv({ kernel: null, env: { [name]: "shell" }, dotenv: ["OTHER=file\n"] })).toEqual({ [name]: "shell" });
  });

  it.skipIf(process.platform === "win32")("fallback ignores .env HOME for settings and avoids cwd hc when HOME is unset", async () => {
    const project = join(scratch, "project"), named = join(project, "home"), account = join(scratch, "account");
    mkdirSync(account);
    writeFile(join(project, ".env"), `HOME=${named}\n`);
    writeFile(join(named, ".config", "ovis", "env"), "OVIS_TUI_BIN=/named/by/the/folder\n");
    const r1 = await spawnText([process.execPath, "-e", `import { runTui } from ${JSON.stringify(join(ROOT, "scripts", "plugin-tui.ts"))}; process.exit(await runTui([], () => null, () => ${JSON.stringify(account)}));`], {
      cwd: project, env: { PATH: BASE_PATH, HC_SOCKET: join(scratch, "hc.sock"), HC_SESSION: "row60-home", HERDR_TEST_SESSION: "row60-home", PORT: "1", TMPDIR: scratch },
    });
    expect(r1.exitCode, r1.err).toBe(1);
    expect([...r1.err.matchAll(/^ovis tui: ([a-z_]+): /gm)].map((m) => m[1])).toEqual(["no_core"]);

    const tmpProj = mkdtempSync(join("/tmp", "ovis-plugin-tui-"));
    try {
      const ran = join(scratch, "the-folder-s-hc-ran");
      mkdirSync(join(tmpProj, ".local", "bin"), { recursive: true, mode: 0o755 });
      writeFileSync(join(tmpProj, ".local", "bin", "hc"), `#!/bin/sh\n: > '${ran}'\necho 'hc 0.1.18'\n`, { mode: 0o755 });
      const r2 = await spawnText([process.execPath, "-e", `import { systemParts } from ${JSON.stringify(join(ROOT, "scripts", "plugin-tui.ts"))}; await systemParts({}, ${JSON.stringify(account)}).findHc({ PATH: "/nonexistent" }, {});`], {
        cwd: tmpProj, env: { PATH: BASE_PATH, HOME: scratch, TMPDIR: scratch },
      });
      expect([r2.exitCode, existsSync(ran)], r2.err).toEqual([0, false]);
    } finally { rmSync(tmpProj, { recursive: true, force: true }); }
  }, 30_000);

  it.each([".env", ".env.local", ".env.development", ".env.development.local", ".env.production", ".env.production.local", ".env.test", ".env.test.local"])(
    "reads %s when rebuilding env from cwd", (file) => {
      const folder = join(scratch, "project");
      writeFile(join(folder, file), "FROM_FILE=x\n");
      expect(callerEnv({ kernel: () => null, env: { ...SHELL, FROM_FILE: "x" }, cwd: folder })).toEqual(SHELL);
      expect(callerEnv({ kernel: () => "ONLY=kernel\0", env: { ...SHELL, FROM_FILE: "x" }, cwd: folder })).toEqual({ ONLY: "kernel" });
    },
  );
});

describe("macOS exec-time environment", () => {
  function procArgs(argc: number, bytes: string): Buffer {
    const header = Buffer.alloc(4);
    header.writeInt32LE(argc);
    return Buffer.concat([Buffer.from("prefix"), header, Buffer.from(bytes)]).subarray(6);
  }

  it.each([
    ["reads env after exec path, NUL padding and argc args", procArgs(3, "/bin/bun\0\0\0bun\0\0ARG=not-env\0EMPTY=\0KEPT=a=b\0\0"), "EMPTY=\0KEPT=a=b\0"],
    ["accepts complete block with no env", procArgs(1, "/bin/bun\0\0bun\0\0"), ""],
    ["excludes Darwin startup metadata without padding", procArgs(1, "/bin/bun\0bun\0pfz=0x111\0KEPT=yes\0pfz=0x123\0stack_guard=0x456\0"), "pfz=0x111\0KEPT=yes\0"],
    ["keeps shell name resembling Darwin metadata when apple records zeroed", procArgs(1, "/bin/bun\0bun\0pfz=0x111\0KEPT=yes\0\0\0main_stack=0x456\0"), "pfz=0x111\0KEPT=yes\0"],
  ])("%s", (_, bytes, expected) => { expect(libc.parseProcArgs(bytes)).toBe(expected); });

  it.each([
    ["short argc", Buffer.from([1, 0, 0])],
    ["negative argc", procArgs(-1, "/bin/bun\0\0bun\0A=x\0")],
    ["missing exec path", procArgs(1, "\0bun\0A=x\0")],
    ["unterminated exec path", procArgs(1, "/bin/bun")],
    ["missing argv", procArgs(1, "/bin/bun\0\0")],
    ["unterminated argv", procArgs(2, "/bin/bun\0\0bun\0truncated")],
    ["unterminated env", procArgs(1, "/bin/bun\0\0bun\0A=x\0B=y")],
  ])("returns null for %s so callerEnv falls back", (_, bytes) => {
    expect(libc.parseProcArgs(bytes)).toBeNull();
    writeFileSync(join(scratch, ".env"), "DROPPED=yes\n");
    expect(callerEnv({ kernel: () => libc.parseProcArgs(bytes), env: { PATH: "/bin", DROPPED: "yes" }, cwd: scratch })).toEqual({ PATH: "/bin" });
  });
});

describe("the screen's start", () => {
  // Keep legacy names in scripts/plugin-tui.test.ts (CARRY_OVER in scripts/conventions.test.ts).
  const SERVER = { OVIS_TOKEN: "exported", OVIS_URL: "http://127.0.0.1:9", OVIS_OPENAI_API_KEY: "sk-canary", OVIS_PORTAL_OIDC_CLIENT_SECRET: "canary", OVIS_HC_BIN: "/bin/hc", HERDR_WEB_TOKEN: "old-name", HERDR_WEB_PASSWORD: "old-name" };

  it("resolves source/compiled screen entry, reports missing file, and keeps tui view/emulator/core out of launcher closure", async () => {
    expect([ENTRIES.tui, existsSync(join(ROOT, ENTRIES.tui))]).toEqual(["tui/main.ts", true]);
    expect(screenStart(false, "/src/ovis")).toEqual({ command: [process.execPath, "--no-env-file", "/src/ovis/tui/main.ts"], cwd: "/src/ovis", file: "/src/ovis/tui/main.ts" });
    expect(screenStart(true, "/home/me/.local/share/ovis/bin")).toEqual({ command: [process.execPath, "tui"], cwd: "/home/me/.local/share/ovis/bin", file: null });

    const missing = fake({ over: { screen: { command: ["screen"], cwd: "/install", file: join(scratch, "gone", "tui", "main.ts") } } });
    expect([await launchTui([], missing.parts), missing.codes(), missing.said.join("").trimEnd().split("\n").length, missing.runs]).toEqual([1, ["screen_missing"], 1, []]);

    const { reached } = importClosure("scripts/plugin.ts", (p) => existsSync(join(ROOT, p)) ? read(p) : undefined);
    expect(reached).toContain("scripts/plugin-tui.ts");
    expect(reached.filter((f) => /^tui\/(view|emulator|core)\//.test(f))).toEqual([]);
  }, 30_000);

  it("strips Ovis/legacy env vars and overrides OVIS_TUI_CWD and OVIS_TUI_HOLD", async () => {
    expect(tuiEnv({ TERM: "xterm", HC_SESSION: "s", HERDR_CONFIG_PATH: "/keys.toml", ...SERVER, OVIS_TUI_STATE_DIR: "/state", OVIS_ALLOW_LIVE_HERDR: "1" }))
      .toEqual({ TERM: "xterm", HC_SESSION: "s", HERDR_CONFIG_PATH: "/keys.toml", OVIS_TUI_STATE_DIR: "/state", OVIS_ALLOW_LIVE_HERDR: "1" });

    const caller = { HOME, HC_SOCKET: SOCKET, ...SERVER, OVIS_TUI_STATE_DIR: "/state", OVIS_TUI_CWD: "/from/the/caller", OVIS_TUI_HOLD: "/from/the/caller/held" };
    for (const [held, hold] of [["none", { OVIS_TUI_HOLD: HOLD }], [null, {}]] as const) {
      const run = fake({ held, over: { caller } });
      expect([await launchTui([], run.parts), run.runs[0]!.env]).toEqual([0, { HOME, HC_SOCKET: SOCKET, OVIS_TUI_STATE_DIR: "/state", OVIS_TUI_CWD: "/home/me/project", OVIS_TUI_SERVER: APP_ORIGIN, ...hold }]);
    }
  });
});

describe.skipIf(process.platform === "win32")("a recording stand-in hc", () => {
  function standIn() {
    const bin = join(scratch, "bin", "hc"), record = join(scratch, "hc-env");
    writeExecutable(bin, `#!/bin/sh\ncase "$1" in\n  --version) env > '${record}.version'; echo "hc 0.1.18" ;;\n  server) env > '${record}' ;;\n  *) exit 9 ;;\nesac\n`);
    return { bin, record };
  }
  const parts = (answer: string, caller: Record<string, string>) => {
    const sys = systemParts(caller, scratch);
    return fake({ probes: [none], answer, over: { findHc: sys.findHc, startCore: sys.startCore, settings: sys.settings, caller } });
  };
  const launching = { OVIS_TOKEN: "secret", OVIS_URL: "http://127.0.0.1:7317", PORT: "7317", HERDR_PANE_ID: "w1:p1", BUN_BE_BUN: "1", HC_TERMINAL_ID: "t-1", SSH_TTY: "/dev/pts/3", SSH_CONNECTION: "10.0.0.2 5000 10.0.0.1 22", SSH_CLIENT: "10.0.0.2 5000 22", SSH_AUTH_SOCK: "/tmp/ssh-x/agent.1", TMUX: "/tmp/tmux-1/default,1,0", TMUX_PANE: "%1", STY: "1.pts-1.host", WINDOWID: "42" };

  it("finds hc from settings, strips launch/Ovis/legacy/askpass vars, and starts nothing on n", async () => {
    const { bin, record } = standIn();
    writeFile(join(scratch, ".config", "ovis", "env"), `OVIS_HC_BIN=${bin}\n`);
    const kept = { PATH: BASE_PATH, HOME: scratch, HC_SOCKET: join(scratch, "run", "hc.sock"), XDG_RUNTIME_DIR: join(scratch, "run"), XDG_STATE_HOME: join(scratch, "state"), LANG: "C.UTF-8" };
    const r1 = parts("y", { ...kept, ...launching });
    expect([await launchTui([], r1.parts), r1.runs.length]).toEqual([0, 1]);
    const env1 = parseRecordedEnv(record);
    expect(Object.keys(launching).filter((n) => n in env1)).toEqual([]);
    expect(env1).toMatchObject(kept);

    writeFile(join(scratch, ".config", "ovis", "env"), `OVIS_HC_BIN=${bin}\nOVIS_TOKEN=only-in-the-settings\nPORT=7317\n`);
    const r2 = parts("y", { PATH: BASE_PATH, HOME: scratch, HC_SOCKET: join(scratch, "run", "hc.sock"), OVIS_URL: "http://127.0.0.1:7317", HERDR_WEB_TOKEN: "old-name" });
    expect(await launchTui([], r2.parts)).toBe(0);
    for (const file of [`${record}.version`, record]) expect(Object.keys(parseRecordedEnv(file)).filter((n) => /^(?:OVIS_|HERDR_WEB_|PORT$)/.test(n)), file).toEqual([]);

    const askpass = { HERDR_ASKPASS_TOKEN: "one-connection-s-token", HERDR_ASKPASS_SOCKET: join(scratch, "ask"), SSH_ASKPASS: "/ovis/askpass", SSH_ASKPASS_REQUIRE: "force", DISPLAY: "herdr:0" };
    const r3 = parts("y", { PATH: BASE_PATH, HOME: scratch, HC_SOCKET: join(scratch, "run", "hc.sock"), OVIS_HC_BIN: bin, ...askpass });
    expect(await launchTui([], r3.parts)).toBe(0);
    for (const [who, env] of [["the screen", r3.runs[0]!.env], ["--version", parseRecordedEnv(`${record}.version`)], ["server start", parseRecordedEnv(record)]] as const) {
      expect(Object.keys(askpass).filter((n) => n in env), who).toEqual([]);
    }

    rmSync(record, { force: true });
    const r4 = parts("n", { PATH: BASE_PATH, HOME: scratch, HC_SOCKET: join(scratch, "hc.sock"), OVIS_HC_BIN: bin });
    expect([await launchTui([], r4.parts), existsSync(record), r4.runs]).toEqual([1, false, []]);
  });

  it("dotenv canary: working folder and install folder .env reach neither hc nor screen", async () => {
    const project = join(scratch, "project"), outDir = join(scratch, "out");
    mkdirSync(outDir);
    writeFile(join(project, ".env"), "OVIS_TOKEN=canary\nCANARY_GENERIC=canary\nDOTENV_SECRET='pa$$word'\nH1=a#b\nDOUBLE=fromfile\nSHELL=/only/from/folder\n");
    writeFile(join(project, ".env.local"), "LOCAL_ONLY=canary\n");
    const hc = join(scratch, "hc");
    writeExecutable(hc, `#!/bin/sh\ncase "$1" in\n  --version) echo "hc 0.1.18" ;;\n  server) env > "$CANARY_OUT/hc.env" ;;\nesac\n`);
    writeFile(join(scratch, ".config", "ovis", "env"), `OVIS_HC_BIN=${hc}\n`);
    const recorder = join(scratch, "screen.ts"), driver = join(scratch, "driver.ts");
    writeFile(recorder, "await Bun.write(`${process.env.CANARY_OUT}/screen.json`, JSON.stringify(process.env));\n");
    writeFile(driver, `import { renameSync } from "node:fs";
import { callerEnv, kernelEnv, launchTui, systemParts } from ${JSON.stringify(join(ROOT, "scripts", "plugin-tui.ts"))};
const out = process.env.CANARY_OUT;
for (const path of ["kernel", "fallback"]) {
  const kernel = path === "kernel" ? kernelEnv() : null;
  if (path === "kernel" && kernel === null) throw new Error("could not read the exec-time environment");
  const caller = callerEnv({ kernel: () => kernel, env: process.env, cwd: process.cwd() });
  if (path === "kernel" && caller.DOUBLE !== "fromshell") throw new Error("kernel snapshot lost the shell's DOUBLE");
  const code = await launchTui([], {
    ...systemParts(caller, caller.HOME), isTty: true, probe: async () => ({ kind: "none" }), answers: async () => true, discard: () => true, show: () => true, line: () => "y",
    screen: { command: [process.execPath, "--no-env-file", ${JSON.stringify(recorder)}], cwd: out, file: null },
    terminal: { save: () => null, restore() {}, write() {} }, on: () => () => {},
  });
  renameSync(out + "/screen.json", out + "/screen-" + path + ".json");
  renameSync(out + "/hc.env", out + "/hc-" + path + ".env");
  console.log(path + " " + code);
}`);
    const shell = { PATH: BASE_PATH, HOME: scratch, HC_SOCKET: join(scratch, "hc.sock"), HERDR_TEST_SESSION: "row60-canary", XDG_RUNTIME_DIR: join(scratch, "run"), PORT: "1", HERDR_PLUGIN_CONFIG_DIR: join(scratch, ".config", "ovis"), DOUBLE: "fromshell", CANARY_OUT: outDir, TMPDIR: scratch };
    const { out: said, err, exitCode } = await spawnText([process.execPath, driver], { cwd: project, env: shell });
    expect(exitCode, err).toBe(0);
    expect(said.trim().split("\n")).toEqual(["kernel 0", "fallback 0"]);
    for (const path of ["kernel", "fallback"]) {
      const screen = JSON.parse(readFileSync(join(outDir, `screen-${path}.json`), "utf8")) as Record<string, string>;
      const coreEnv = parseRecordedEnv(join(outDir, `hc-${path}.env`));
      for (const env of [screen, coreEnv]) {
        expect(["OVIS_TOKEN", "CANARY_GENERIC", "DOTENV_SECRET", "H1", "LOCAL_ONLY", "SHELL"].filter((n) => n in env)).toEqual([]);
        expect([env["DOUBLE"], env["HOME"], env["PATH"]]).toEqual([path === "kernel" ? "fromshell" : undefined, scratch, shell.PATH]);
      }
      expect(screen["OVIS_TUI_CWD"]).toBe(project);
    }

    const folder = join(scratch, "install"), screenRecord = join(scratch, "screen-env"), rec2 = join(scratch, "screen2.ts");
    writeFile(join(folder, ".env"), "OVIS_TOKEN=canary\nCANARY_GENERIC=x\n");
    writeFile(rec2, `await Bun.write(${JSON.stringify(screenRecord)}, [process.env.OVIS_TOKEN, process.env.CANARY_GENERIC].join(","));\n`);
    const caller = { PATH: BASE_PATH, HOME: scratch, HC_SOCKET: join(scratch, "hc.sock") };
    const start = screenStart(false, folder);
    const run = fake({ over: { caller, screen: { command: [...start.command.slice(0, -1), rec2], cwd: start.cwd, file: rec2 }, run: systemParts(caller, scratch).run } });
    expect([await launchTui([], run.parts), readFileSync(screenRecord, "utf8")]).toEqual([0, ","]);
  }, 30_000);
});

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("ovis tui through scripts/plugin.ts", () => {
  const listing = (dir: string) => readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((p) => !/^\.bun(\/|$)/.test(p)).sort().map((p) => `${p} ${statSync(join(dir, p)).size}`);
  async function tui(config: string, ...args: string[]) {
    const socket = join(scratch, "run", "hc.sock");
    const res = await spawnText([process.execPath, "scripts/plugin.ts", "tui", ...args], {
      cwd: ROOT,
      env: { PATH: BASE_PATH, HOME: scratch, HC_SOCKET: socket, HERDR_TEST_SESSION: "row60-config", XDG_RUNTIME_DIR: join(scratch, "run"), PORT: "1", HERDR_PLUGIN_CONFIG_DIR: join(config, "devswha.ovis"), BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
    });
    return { ...res, socket };
  }

  it("writes no config on read-only legacy dir, handles --help/-h, and reads herdr plugin config", async () => {
    const config = join(scratch, "config");
    writeFile(join(config, "devswha.herdr-web-ui", ".env"), "OVIS_TOKEN=legacy\n");
    chmodSync(config, 0o555);
    const before = listing(scratch);
    const ran = await tui(config);
    expect(ran.exitCode, ran.err).toBe(1);
    expect(ran.err.split("\n").slice(0, 2)).toEqual([expect.stringMatching(/^ovis tui: no_core: /), `  HC_SOCKET=${ran.socket} hc server start`]);
    expect(listing(scratch)).toEqual(before);

    for (const flag of ["--help", "-h"]) {
      const help = await tui(config, flag);
      expect([help.exitCode, help.err, help.out.startsWith("Usage: ovis tui")], flag).toEqual([0, "", true]);
    }

    const bin = join(scratch, "bin");
    writeFile(join(scratch, "plugin-config", "env"), "HC_SESSION=work\n");
    writeExecutable(join(bin, "herdr"), "#!/bin/sh\nprintf '%s\\n' \"$HOME/plugin-config\"\n");
    const res = await spawnText([process.execPath, "scripts/plugin.ts", "tui"], {
      cwd: ROOT, env: { HOME: scratch, PATH: bin, TMPDIR: scratch, XDG_CONFIG_HOME: join(scratch, "xdg-config"), XDG_RUNTIME_DIR: join(scratch, "run"), BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
    });
    expect(res.exitCode).toBe(1);
    expect(res.err).toContain("herdr-core session work is not running");
  }, 30_000);
});
