import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { dirname, join, win32 } from "node:path";
import { AmbiguousClaudeStore, claudeAttachArgs, claudeAttachedJob, claudeAttachSession, claudeForegroundSession, claudeJobSession, claudeProcessSession, claudeRestoredPaste, claudeSessionTempDir, claudeStoreKey, claudeStoreOf, claudeProjectDir, claudeTranscriptFile, claudeRecordOnlyIn, configDirInPsLine, darwinProcess, forgetClaudeSessions, herdrLaunchSource, hintedClaudeConfigDir, isClaudeProcess, paneClaudeSource, processClaudeConfigDir, processClaudeSource, processLaunchSource, procArgsEnvironment, windowsShellClaude } from "./claude-store.ts";
import { procStartTime } from "./darwin-process.ts";
import type { ProcessRow } from "./windows-processes.ts";
import { tempTracker, withEnv, writeFiles } from "./server-test-helpers.ts";

const NATIVE = process.platform === "linux" || process.platform === "darwin";
const SESSION = "0b8e6f0e-8d3f-4c1a-9a53-6c2b7a1d9e42";
const KEEP_ALIVE = "process.stdin.resume(); console.log('ready')";
const PATH_ENV = { PATH: process.env["PATH"] ?? "" };

const temps = tempTracker("ovis-claude-store-");
const children: { kill: () => void; exited: Promise<number> }[] = [];
afterEach(async () => {
  forgetClaudeSessions();
  for (const child of children.splice(0)) { child.kill(); await child.exited; }
  temps.cleanup();
});

const mkDir = (prefix = "ovis-claude-") => temps.make(prefix);
const writeAt = (path: string, content: string): string => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); return path; };
const writeJson = (path: string, value: unknown): string => writeAt(path, JSON.stringify(value));
const writeJsonl = (path: string, ...entries: unknown[]): string => writeAt(path, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");

const spawnStandIn = async (env: Record<string, string | undefined>, script = KEEP_ALIVE) => {
  const child = Bun.spawn([process.execPath, "-e", script], { env: { ...PATH_ENV, ...env }, stdin: "pipe", stdout: "pipe" });
  children.push(child);
  await child.stdout.getReader().read();
  return child;
};

const liveProcStart = (pid: number): string | undefined => process.platform === "linux"
  ? readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").pop()?.split(" ")[19]
  : Bun.spawnSync(["/bin/ps", "-o", "lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }).stdout.toString().trim();

const WIN_STARTED = 1_791_384_794_216;
const CLAUDE_EXE = "C:\\Users\\u\\.local\\bin\\claude.exe";
const winFileTime = (ms: number): string => String((BigInt(ms) + 11_644_473_600_000n) * 10_000n + 8714n);
const writeWinRecord = (store: string, pid: number, patch: Record<string, unknown> = {}, started = WIN_STARTED) =>
  writeJson(join(store, "sessions", `${pid}.json`), { pid, sessionId: SESSION, procStart: winFileTime(started), kind: "interactive", ...patch });
const winRow = (pid: number, parent: number, path: string, commandLine: string, started = WIN_STARTED): ProcessRow => ({ pid, parent, path, commandLine, started });

const spyForeignUid = (isForeign: (path: string) => boolean) => {
  const original = fsPromises.lstat;
  return spyOn(fsPromises, "lstat").mockImplementation((async (path: string, options?: unknown) => {
    const info = await Reflect.apply(original, fsPromises, [path, options]);
    if (isForeign(path)) info.uid = typeof info.uid === "bigint" ? info.uid + 1n : info.uid + 1;
    return info;
  }) as typeof original);
};

const withChmod = async (target: string, mode: number, restore: number, fn: () => Promise<void>) => {
  chmodSync(target, mode);
  try { await fn(); } finally { chmodSync(target, restore); }
};

describe("macOS kernel process start", () => {
  it("keeps microseconds from the leading 64-bit Darwin timeval, not its padding", () => {
    const answer = new Uint8Array(32).fill(0xff), view = new DataView(answer.buffer, 8, 16);
    view.setBigInt64(0, 1792929600n, true);
    for (const [micros, expected] of [[1, 1792929600000001n], [2, 1792929600000002n], [-1, null], [1_000_000, null]] as const) {
      view.setInt32(8, micros, true);
      expect(procStartTime(answer.subarray(8, 24))).toBe(expected);
    }
    expect(procStartTime(answer.subarray(8, 23))).toBeNull();
    view.setInt32(8, 0, true);
    view.setBigInt64(0, 0n, true);
    expect(procStartTime(answer.subarray(8, 24))).toBeNull();
  });

  it.skipIf(process.platform !== "darwin")("reads a stable birth time for the live process from kern.proc.pid", () => {
    const started = darwinProcess.startTime(process.pid);
    expect(started).not.toBeNull();
    expect(started! > 0n && started! <= BigInt(Date.now()) * 1000n).toBe(true);
    expect(darwinProcess.startTime(process.pid)).toBe(started);
    expect(darwinProcess.startTime(0)).toBeNull();
  });
});

describe("isClaudeProcess", () => {
  it("knows native builds, case-insensitive APFS, and Windows process info, rejecting non-Claude processes", () => {
    const cases: [Parameters<typeof isClaudeProcess>[0], boolean][] = [
      [{ name: "2.1.302", argv0: "Claude", argv: ["Claude"] }, true],
      [{ name: "Claude Helper", argv: ["/Applications/Claude.app/Contents/MacOS/Claude Helper"] }, false],
      [{ name: "2.1.302", argv0: "Claude", argv: ["Other"] }, false],
      [{ name: "2.1.302", argv0: "Other", argv: ["Claude"] }, false],
      [{ name: "2.1.306", argv0: "claude", argv: ["claude"] }, true],
      [{ name: "2.1.999", argv0: "Claude", argv: ["Claude", "42"] }, true],
      [{ name: "claude.exe", argv0: CLAUDE_EXE, argv: [CLAUDE_EXE] }, true],
      [{ name: "claude" }, true],
      [{ name: "node", argv0: "claude" }, true],
      [{ name: "node", argv: ["/usr/local/bin/claude", "--resume"] }, true],
      [{ name: "claude-helper.exe", argv0: "C:\\tools\\claude-helper.exe" }, false],
      [{ name: "notclaude.exe", argv: ["C:\\tools\\notclaude.exe"] }, false],
      [{ name: "node", argv: ["/usr/bin/node", "claude"] }, false],
      [{ name: "Claude.EXE", argv0: "C:\\Tools\\Claude.EXE" }, true],
      [{ name: "node", argv: ["C:\\Tools\\CLAUDE"] }, true],
      [{ name: "Claude", argv: ["/usr/local/bin/Claude"] }, false],
    ];
    for (const [proc, expected] of cases) expect(isClaudeProcess(proc)).toBe(expected);
  });
});

describe("claudeProcessSession", () => {
  const nativeRecord = (patch: Record<string, unknown> = {}): string => {
    const home = mkDir("herdr-claude-pid-");
    writeJson(join(home, ".claude", "sessions", `${process.pid}.json`), { pid: process.pid, sessionId: SESSION, procStart: liveProcStart(process.pid), kind: "interactive", ...patch });
    return home;
  };

  it.skipIf(!NATIVE)("reads an exact live PID's session and rejects invalid, absent, torn, oversized, link or FIFO records", async () => {
    expect(await claudeProcessSession(nativeRecord(), process.pid)).toBe(SESSION);
    for (const patch of [{ pid: process.pid + 1 }, { procStart: "1" }, { procStart: null }, { kind: "sdk" }, { sessionId: "../../other" }, { sessionId: null }]) {
      expect(await claudeProcessSession(nativeRecord(patch), process.pid)).toBeNull();
    }
    const home = nativeRecord(), path = join(home, ".claude", "sessions", `${process.pid}.json`);
    rmSync(path);
    expect(await claudeProcessSession(home, process.pid)).toBeNull();
    for (const content of ["{", JSON.stringify({ padding: "x".repeat(16 * 1024) })]) {
      writeFileSync(path, content);
      expect(await claudeProcessSession(home, process.pid)).toBeNull();
    }
    expect(await claudeProcessSession(home, -1)).toBeNull();
    const target = join(home, "elsewhere.json");
    writeFileSync(target, readFileSync(join(nativeRecord(), ".claude", "sessions", `${process.pid}.json`)));
    rmSync(path);
    symlinkSync(target, path);
    expect(await claudeProcessSession(home, process.pid)).toBeNull();
    rmSync(path);
    expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
    const started = Date.now();
    expect(await claudeProcessSession(home, process.pid)).toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it.skipIf(!NATIVE || Boolean(process.env["CLAUDE_CONFIG_DIR"]))("reads the session a pane's one Claude process records, which /clear rewrites (#540)", async () => {
    const home = nativeRecord(), original = fsPromises.readFile;
    const read = spyOn(fsPromises, "readFile").mockImplementation((async (file: Parameters<typeof readFileSync>[0], ...args: unknown[]) =>
      file === `/proc/${process.pid}/environ` ? `HOME=${home}\0` : Reflect.apply(original, fsPromises, [file, ...args])) as typeof fsPromises.readFile);
    const darwin = process.platform === "darwin" ? spyOn(darwinProcess, "environment").mockReturnValue(`HOME=${home}\0`) : null;
    try {
      const claude = { pid: process.pid, name: "claude", argv0: null, argv: null };
      expect(await claudeForegroundSession([claude], home)).toBe(SESSION);
      const cleared = "1c9e7f0e-8d3f-4c1a-9a53-6c2b7a1d9e43", path = join(home, ".claude", "sessions", `${process.pid}.json`);
      writeJson(path, { ...JSON.parse(readFileSync(path, "utf8")), sessionId: cleared });
      expect(await claudeForegroundSession([claude], home)).toBe(cleared);
      for (const procs of [[], [claude, { ...claude, pid: process.pid + 1 }], [{ ...claude, name: "bash" }]]) expect(await claudeForegroundSession(procs, home)).toBeNull();
    } finally { darwin?.mockRestore(); read.mockRestore(); }
  });

  it.skipIf(process.platform !== "darwin")("reads it on a Mac whose locale puts the day first", () =>
    withEnv({ LC_ALL: "en_GB.UTF-8" }, async () => { expect(await claudeProcessSession(nativeRecord(), process.pid)).toBe(SESSION); }));
});

describe("a claude attach pane's job (#1645)", () => {
  const JOB = "dc5643bd", CREATED = "2020-01-01T00:00:00.000Z", STARTED = Date.parse("2020-01-10T00:00:00.000Z");
  const releaseClient = { ref: "release", behindOptions: false, byName: true };
  const store = () => { const dir = mkDir("ovis-claude-job-"); mkdirSync(join(dir, "jobs", JOB), { recursive: true }); return dir; };
  const statePath = (dir: string, id = JOB) => join(dir, "jobs", id, "state.json");
  const job = (dir: string, id: string, state: Record<string, unknown> | string) => writeAt(
    statePath(dir, id),
    typeof state === "string" ? state : JSON.stringify({
      state: "working", detail: "", template: "bg", intent: `task of ${id}`, sessionId: `${id}-6228-4376-a66c-ad9820b26f37`, cwd: "/work", createdAt: CREATED, updatedAt: CREATED, ...state,
    }),
  );
  let pidSeq = 5_000_000;
  const live = new Set<number>();
  const opened = async (dir: string, ref: string, byName = true, started: number | null = STARTED) => {
    const client = ++pidSeq;
    live.add(client);
    try { return await claudeAttachedJob(dir, client, { ref, behindOptions: false, byName }, async (of) => live.has(of) || of === process.pid ? started : STARTED + 60_000); }
    finally { live.delete(client); }
  };
  const assertRejectsLinkDirFifo = async (path: string, target: string, check: () => Promise<unknown>) => {
    symlinkSync(target, path);
    expect(await check()).toBeNull();
    rmSync(path);
    mkdirSync(path);
    expect(await check()).toBeNull();
    rmSync(path, { recursive: true });
    expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
    expect(await check()).toBeNull();
  };

  it("reads `attach` as Claude does: its first operand, and behind root options only with a whole id", () => {
    const first = (ref: string, byName = true) => ({ ref, behindOptions: false, byName });
    const behind = { ref: JOB, behindOptions: true, byName: false };
    for (const [argv, expected] of [
      [["claude", "attach", JOB], first(JOB)], [["/home/me/.local/bin/claude", "attach", JOB], first(JOB)],
      [["node", "/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js", "attach", JOB], first(JOB)],
      [["C:\\Program Files\\nodejs\\node.exe", "C:\\npm\\cli.js", "attach", JOB], first(JOB)],
      [["claude", "attach", "dc56"], first("dc56")], [["claude", "attach", "release notes"], first("release notes")],
      [["claude", "attach", "release", "notes"], first("release", false)],
    ] as const) expect(claudeAttachArgs([...argv])).toEqual(expected);
    for (const after of [["--debug"], ["-d"], ["--debug=api"], ["-d2e"], ["--debug-to-stderr", "--setting-sources", "user,project"], ["--setting-sources=user"]]) expect(claudeAttachArgs(["claude", "attach", "release", ...after])).toEqual(first("release"));
    for (const after of [["--verbose"], ["--setting-sources"], ["-d", "api,hooks"], ["--debug", "api"], ["--debug", "api", "notes"], ["-d", "--verbose"], ["--model", "opus"]]) expect(claudeAttachArgs(["claude", "attach", "release", ...after])).toEqual(first("release", false));
    for (const argv of [
      ["claude", "--model", "opus", "attach", JOB], ["claude", "--model=opus", "--dangerously-skip-permissions", "attach", JOB],
      ["claude", "--add-dir", "a", "b", "--verbose", "attach", JOB], ["claude", "--debug", "--verbose", "attach", JOB], ["claude", "-r", "./resumed.js", "attach", JOB],
    ]) expect(claudeAttachArgs(argv)).toEqual(behind);
    for (const argv of [
      ["claude", "--add-dir", "a", "attach", JOB], ["claude", "--debug", "attach", JOB], ["claude", "-r", "attach", JOB],
      ["claude", "--append-system-prompt", "attach", "deadbeef"], ["claude", "--model", "opus", "attach", "dc56"],
      ...["-p", "--bg", "--routine=nightly", "-cp", "--version", "--unknown-option"].map((opt) => ["claude", opt, "attach", JOB]),
      ["claude", "--exec", "x", "attach", JOB], ["claude", "--", "attach", JOB], ["claude", "prompt", "attach", JOB],
      ["claude", "attach", "--help"], ["claude", "attach", ""], ["claude", "attach"], ["claude", "--resume", SESSION], [], null,
    ]) expect(claudeAttachArgs(argv)).toBeNull();
  });

  it("opens jobs by unique id prefix or name, ignoring malformed, post-start, and terminal competing jobs", async () => {
    const d1 = store();
    job(d1, JOB, {});
    job(d1, "dc5fffff", {});
    for (const [root, ref, expected] of [[d1, "dc56", JOB], [d1, "dc5", null], [d1, "0bad", null], [d1, "0badc0de", "0badc0de"], [join(d1, "missing"), "dc56", null]] as const) expect(await opened(root, ref)).toBe(expected);

    const d2 = store();
    job(d2, JOB, { name: "Release notes draft" });
    job(d2, "aaaa2222", { name: "Fix login page", intent: "fix the page" });
    mkdirSync(join(d2, "jobs", "bbbb3333"));
    expect(await opened(d2, "release")).toBe(JOB);
    expect(await opened(d2, "  Release Notes Draft ")).toBe(JOB);
    expect(await opened(d2, "login page")).toBe("aaaa2222");
    expect(await opened(d2, "the page")).toBeNull();
    expect(await opened(d2, "release", false)).toBeNull();
    job(d2, "cccc4444", { name: "cafe" });
    expect(await opened(d2, "cafe")).toBeNull();
    job(d2, "dddd5555", { name: "Release v2" });
    expect(await opened(d2, "release")).toBeNull();
    rmSync(join(d2, "jobs", "dddd5555"), { recursive: true });
    for (const [state, opens] of [
      [{ state: "working" }, null], [{ state: "done", tempo: "idle" }, JOB], [{ state: "failed", tempo: "idle" }, JOB],
      [{ state: "stopped", tempo: "active" }, null], [{ state: "done", tempo: "idle", routine: "nightly" }, null],
      [{ state: "done", tempo: "idle", selfWake: true }, null], [{ state: "done", tempo: "idle", inFlight: { tasks: 0, queued: 0, kinds: ["session_cron"] } }, null],
      [{ state: "done", tempo: "idle", initialPrompt: " /loop check the release" }, null],
    ] as const) {
      job(d2, "eeee6666", { name: "Blog", intent: "write the release blog", ...state });
      expect(await opened(d2, "release")).toBe(opens);
    }

    const d3 = store();
    job(d3, JOB, { name: "Release notes", intent: 23 });
    expect(await opened(d3, "release")).toBeNull();
    job(d3, "aaaa2222", { name: "Release v2" });
    expect(await opened(d3, "release")).toBe("aaaa2222");
    for (const broken of [{ sessionId: undefined }, { template: undefined }, { createdAt: 1 }, { name: ["release"] }, { detail: null }, { displayIntent: 5 }, { routine: 5 }, { inFlight: { tasks: 0, queued: 0 } }, { inFlight: { tasks: "0", queued: 0, kinds: [] } }]) {
      job(d3, JOB, { name: "Release notes", ...broken });
      expect(await opened(d3, "release")).toBe("aaaa2222");
    }

    const d4 = store(), later = "2020-01-20T00:00:00.000Z";
    job(d4, JOB, { name: "Release notes" });
    job(d4, "aaaa2222", { name: "Release v2", createdAt: later });
    expect(await opened(d4, "release")).toBe(JOB);
    job(d4, "dc56ffff", { createdAt: later });
    expect(await opened(d4, "dc56")).toBe(JOB);
    rmSync(join(d4, "jobs", JOB), { recursive: true });
    expect(await opened(d4, "release")).toBeNull();
    expect(await opened(d4, "dc56")).toBeNull();
    job(d4, JOB, { name: "Release notes" });
    expect(await opened(d4, "release")).toBe(JOB);
    expect(await opened(d4, "release", true, null)).toBeNull();
    expect(await opened(d4, "dc5643", true, null)).toBeNull();
    expect(await opened(d4, JOB, true, null)).toBe(JOB);
    job(d4, "dc56ffff", "{");
    expect(await opened(d4, "dc56")).toBeNull();

    const d5 = store();
    job(d5, JOB, { name: "Release notes draft" });
    expect(await opened(d5, "release")).toBe(JOB);
    for (const raw of ["{", JSON.stringify({ name: "Other", output: "x".repeat(256 * 1024) })]) {
      job(d5, "aaaa2222", raw);
      expect(await opened(d5, "release")).toBeNull();
    }
    expect(await opened(d5, "dc56")).toBe(JOB);
  });

  it("remembers opened jobs per live client across renames, churn, start-time pruning and concurrent lookups", async () => {
    const dir = store(), at = (s: number) => async () => s;
    job(dir, JOB, { name: "Release notes draft" });
    expect(await claudeAttachedJob(dir, 4_242_424, releaseClient, at(STARTED))).toBe(JOB);
    job(dir, JOB, { name: "Changelog" });
    job(dir, "aaaa2222", { name: "Release v2" });
    expect(await claudeAttachedJob(dir, 4_242_424, releaseClient, at(STARTED))).toBe(JOB);
    expect(await claudeAttachedJob(dir, 4_242_425, releaseClient, at(STARTED))).toBe("aaaa2222");
    expect(await claudeAttachedJob(dir, 4_242_424, releaseClient, at(STARTED + 60_000))).toBe("aaaa2222");
    forgetClaudeSessions();
    expect(await claudeAttachedJob(dir, 4_242_424, releaseClient, at(STARTED))).toBe("aaaa2222");

    const d2 = store();
    job(d2, JOB, { name: "Release notes draft" });
    expect(await claudeAttachedJob(d2, process.pid, releaseClient, at(STARTED))).toBe(JOB);
    for (let other = 0; other < 300; other++) expect(await opened(d2, "dc56")).toBe(JOB);
    job(d2, JOB, { name: "Changelog" });
    job(d2, "aaaa2222", { name: "Release v2" });
    expect(await claudeAttachedJob(d2, process.pid, releaseClient, at(STARTED))).toBe(JOB);

    forgetClaudeSessions();
    const d3 = store(), starts = new Map<number, number | null>();
    job(d3, JOB, { name: "Release notes draft" });
    const startOf = async (of: number) => starts.has(of) ? starts.get(of)! : STARTED;
    for (let other = 1; other <= 256; other++) { starts.set(other, STARTED); expect(await claudeAttachedJob(d3, other, releaseClient, startOf, () => true)).toBe(JOB); }
    expect(await claudeAttachedJob(d3, 1000, releaseClient, startOf, () => true)).toBeNull();
    for (let other = 1; other <= 256; other++) starts.set(other, null);
    expect(await claudeAttachedJob(d3, 1001, releaseClient, startOf, () => true)).toBeNull();
    starts.set(7, STARTED + 60_000);
    expect(await claudeAttachedJob(d3, 1002, releaseClient, startOf, () => true)).toBe(JOB);

    forgetClaudeSessions();
    const d4 = store(), later = STARTED + 60_000;
    job(d4, JOB, { name: "Release notes draft" });
    for (let other = 1; other <= 256; other++) expect(await claudeAttachedJob(d4, other, releaseClient, at(STARTED), () => true)).toBe(JOB);
    const askedForPid1 = Promise.withResolvers<void>(), pid1Start = Promise.withResolvers<number>();
    const pruning = claudeAttachedJob(d4, 9999, releaseClient, async (of) => { if (of !== 1) return STARTED; askedForPid1.resolve(); return pid1Start.promise; }, () => true);
    await askedForPid1.promise;
    job(d4, JOB, { name: "Changelog" });
    job(d4, "aaaa2222", { name: "Release v2" });
    expect(await claudeAttachedJob(d4, 1, releaseClient, at(later), () => true)).toBe("aaaa2222");
    job(d4, "aaaa2222", { name: "Blog" });
    pid1Start.resolve(later);
    expect(await pruning).toBeNull();
    expect(await claudeAttachedJob(d4, 1, releaseClient, at(later), () => true)).toBe("aaaa2222");
  });

  it("reads job sessions and attach sessions, rejecting shell jobs, malformed states and I/O errors", async () => {
    const dir = store(), started = `${JOB}-6228-4376-a66c-ad9820b26f37`;
    job(dir, JOB, { name: "Release notes draft", sessionId: started, resumeSessionId: SESSION });
    job(dir, "aaaa2222", { name: "Shell", command: "sleep 100", sessionId: undefined });
    for (const [argv, expected] of [
      [["claude", "attach", "release"], { session: SESSION }], [["claude", "attach", JOB], { session: SESSION }],
      [["claude", "attach", "aaaa"], { session: null }], [["claude", "attach", "nothing"], { session: null }], [["claude", "--resume", SESSION], null],
    ] as const) expect(await claudeAttachSession(dir, process.pid, [...argv])).toEqual(expected);

    writeJson(statePath(dir), { sessionId: started, resumeSessionId: SESSION, state: "running" });
    expect(await claudeJobSession(dir, JOB)).toBe(SESSION);
    writeJson(statePath(dir), { sessionId: started });
    expect(await claudeJobSession(dir, JOB)).toBe(started);
    for (const state of [{ state: "running" }, { sessionId: "not-a-session" }, { resumeSessionId: "x", sessionId: SESSION }, null, []]) {
      writeJson(statePath(dir), state);
      expect(await claudeJobSession(dir, JOB)).toBeNull();
    }
    for (const raw of ["{", JSON.stringify({ sessionId: SESSION, output: "x".repeat(256 * 1024) })]) {
      writeFileSync(statePath(dir), raw);
      expect(await claudeJobSession(dir, JOB)).toBeNull();
    }
    expect(await claudeJobSession(dir, "0badc0de")).toBeNull();
    writeJson(statePath(dir), { sessionId: SESSION });
    const openedSpy = spyOn(fsPromises, "open").mockImplementation(async () => { throw Object.assign(new Error("EIO: i/o error, open"), { code: "EIO" }); });
    try { expect(await claudeJobSession(dir, JOB)).toBeNull(); expect(openedSpy).toHaveBeenCalled(); }
    finally { openedSpy.mockRestore(); }
  });

  it.skipIf(!NATIVE)("reads no link, directory or FIFO in a job state's place, without blocking", async () => {
    const d1 = store();
    job(d1, JOB, { name: "Release notes draft" });
    job(d1, "aaaa2222", { name: "Other" });
    const other = statePath(d1, "aaaa2222"), t1 = join(d1, "elsewhere.json");
    renameSync(other, t1);
    await assertRejectsLinkDirFifo(other, t1, () => opened(d1, "release"));
    const d2 = store(), t2 = writeJson(join(d2, "elsewhere.json"), { sessionId: SESSION });
    await assertRejectsLinkDirFifo(statePath(d2), t2, () => claudeJobSession(d2, JOB));
  });

  it.skipIf(Boolean(process.env["CLAUDE_CONFIG_DIR"]))("pins queued input to the session of the job an attach client opened (#1876)", async () => {
    const home = mkDir("ovis-claude-attach-home-"), dir = join(home, ".claude");
    job(dir, JOB, { sessionId: `${JOB}-6228-4376-a66c-ad9820b26f37`, resumeSessionId: SESSION });
    const child = await spawnStandIn({ HOME: home });
    const client = { pid: child.pid, name: "claude", argv0: "claude", argv: ["claude", "attach", JOB] };
    expect(await claudeForegroundSession([client], home)).toBe(SESSION);
    job(dir, JOB, { command: "sleep 100", sessionId: undefined });
    expect(await claudeForegroundSession([client], home)).toBeNull();
    expect(await claudeForegroundSession([client, { ...client, pid: process.pid + 1 }], home)).toBeNull();
  });

  it.skipIf(!NATIVE)("reads `attach` behind options only from a client whose environment is no background session's", async () => {
    const dir = store(), behind = ["claude", "--model", "opus", "attach", JOB];
    job(dir, JOB, { sessionId: SESSION });
    const background = await spawnStandIn({ CLAUDE_CODE_SESSION_KIND: "bg" });
    const plain = await spawnStandIn({ CLAUDE_CODE_SESSION_KIND: "interactive" });
    expect(await claudeAttachSession(dir, background.pid, behind)).toBeNull();
    expect(await claudeAttachSession(dir, plain.pid, behind)).toEqual({ session: SESSION });
    expect(await claudeAttachSession(dir, background.pid, ["claude", "attach", JOB])).toEqual({ session: SESSION });
    expect(await claudeAttachSession(dir, 5_999_999, behind)).toEqual({ session: null });
  });
});

describe("claudeProjectDir & claudeTranscriptFile", () => {
  const mkHome = (cwd = "/w/project") => {
    const dir = mkDir("herdr-claude-store-"), store = join(dir, ".claude"), projects = join(store, "projects"), folder = join(projects, claudeProjectDir(cwd));
    mkdirSync(projects, { recursive: true });
    return { dir, store, projects, folder };
  };
  const writeEmpty = (projects: string, project: string, id = SESSION) => writeAt(join(projects, project, `${id}.jsonl`), "{}\n");

  it("encodes cwds, hashes long paths, resolves sessions across cwds/stores, records proofs, and follows continued-in chains", async () => {
    for (const [cwd, encoded] of [
      ["/home/u/project", "-home-u-project"], ["/home/u/Development/test.com", "-home-u-Development-test-com"],
      ["/home/u/my_project", "-home-u-my-project"], ["/home/u/.dotfiles", "-home-u--dotfiles"],
      ["/home/u/문서/app", "-home-u----app"], ["/home/u/My Project", "-home-u-My-Project"],
    ] as const) expect(claudeProjectDir(cwd)).toBe(encoded);
    const longCwd = `/home/u/${"deep/".repeat(45)}project`;
    expect(claudeProjectDir(longCwd)).toBe(`${"-home-u-" + "deep-".repeat(38)}de-5cuwtt`);
    expect(claudeProjectDir(longCwd).length).toBe(207);

    for (const cwd of ["/w/example.com", "/w/my_project", "/w/My Project", "/w/문서/app", "/w/.dotfiles"]) {
      const { dir, projects } = mkHome();
      const path = writeEmpty(projects, claudeProjectDir(cwd));
      expect(await claudeTranscriptFile(dir, SESSION, [cwd])).toBe(path);
    }

    const h1 = mkHome(), path1 = writeEmpty(h1.projects, claudeProjectDir("/w/project")), proofs = new Map<string, string>();
    expect(await claudeTranscriptFile(h1.dir, SESSION, ["/w/project"], undefined, null, proofs)).toBe(path1);
    const proven = statSync(path1, { bigint: true });
    expect(proofs.get(path1)).toBe(`${proven.dev}:${proven.ino}`);

    const h2 = mkHome(), started = writeEmpty(h2.projects, claudeProjectDir("/w/started-here"));
    expect(await claudeTranscriptFile(h2.dir, SESSION, ["/w/moved-on", null, "/w/started-here"])).toBe(started);
    renameSync(join(h2.projects, claudeProjectDir("/w/started-here")), join(h2.projects, "-some-other-name"));
    expect(await claudeTranscriptFile(h2.dir, SESSION, ["/w/moved-on"])).toBe(join(h2.projects, "-some-other-name", `${SESSION}.jsonl`));
    rmSync(join(h2.projects, "-some-other-name"), { recursive: true });
    expect(await claudeTranscriptFile(h2.dir, SESSION, ["/w/moved-on"])).toBeNull();

    const s1 = mkHome(), s2 = mkHome();
    writeEmpty(s1.projects, "-elsewhere");
    expect(await claudeTranscriptFile(s1.dir, SESSION, ["/w/project"])).toBe(join(s1.projects, "-elsewhere", `${SESSION}.jsonl`));
    expect(await claudeTranscriptFile(s2.dir, SESSION, ["/w/project"])).toBeNull();
    expect(await claudeTranscriptFile(join(s2.dir, "missing"), SESSION, ["/w/project"])).toBeNull();
    expect(await claudeTranscriptFile(mkHome().dir, SESSION, ["/w/project"])).toBeNull();

    const c1 = mkHome(), continued = "11111111-1111-4111-8111-111111111111", activeId = "22222222-2222-4222-8222-222222222222";
    writeJsonl(join(c1.folder, `${SESSION}.jsonl`), { type: "last-prompt", sessionId: SESSION }, { type: "continued-in", sessionId: SESSION, continuedInSessionId: continued });
    writeJson(join(c1.folder, `${continued}.jsonl`), { type: "continued-in", sessionId: continued, continuedInSessionId: activeId });
    const active = writeJsonl(join(c1.folder, `${activeId}.jsonl`), { type: "user", message: { content: "Prompt after continue" } }, { type: "assistant", message: { content: [{ type: "text", text: "Answer after continue" }] } });
    expect(await claudeTranscriptFile(c1.dir, SESSION, ["/w/project"])).toBe(active);

    const c2 = mkHome(), other = "33333333-3333-4333-8333-333333333333", missing = "44444444-4444-4444-8444-444444444444";
    writeJson(join(c2.folder, `${other}.jsonl`), { type: "user", message: { content: "old" } });
    const original = join(c2.folder, `${SESSION}.jsonl`), cont = { type: "continued-in", sessionId: SESSION, continuedInSessionId: other };
    writeJsonl(original, cont, { type: "user", message: { content: "Newer prompt" } });
    expect(await claudeTranscriptFile(c2.dir, SESSION, ["/w/project"])).toBe(original);
    writeFileSync(original, `${JSON.stringify(cont)}\n${JSON.stringify({ type: "user", message: { content: "Newer prompt" } }).replace('"type"', '"\\u0074ype"')}`);
    expect(await claudeTranscriptFile(c2.dir, SESSION, ["/w/project"])).toBe(original);
    writeJson(original, { type: "continued-in", sessionId: SESSION, continuedInSessionId: missing });
    expect(await claudeTranscriptFile(c2.dir, SESSION, ["/w/project"])).toBe(original);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("reports an unreadable store and returns an unreadable transcript for its reader", async () => {
    const { dir, projects } = mkHome();
    await withChmod(projects, 0o000, 0o700, async () => { await expect(claudeTranscriptFile(dir, SESSION, [])).rejects.toThrow(); });
    const hit = writeEmpty(projects, "-readable"), locked = join(projects, "-locked");
    mkdirSync(locked);
    await withChmod(locked, 0o000, 0o700, async () => { expect(await claudeTranscriptFile(dir, SESSION, [])).toBe(hit); });
    forgetClaudeSessions();
    rmSync(hit);
    await withChmod(locked, 0o000, 0o700, async () => { await expect(claudeTranscriptFile(dir, SESSION, [])).rejects.toThrow(); });

    const u = mkHome(), orig = writeJson(join(u.folder, `${SESSION}.jsonl`), { type: "user", message: { content: "hi" } });
    await withChmod(orig, 0o000, 0o600, async () => { expect(await claudeTranscriptFile(u.dir, SESSION, ["/w/project"])).toBe(orig); });
  });

  describe("a /resume of a background session", () => {
    const PARKED = "e4159264-2222-4222-8222-222222222222", BG = "8b80137e-f8fe-4aaa-8bbb-cccccccccccc";
    const resumed = (folder: string, jobId = "8b80137e") => writeJsonl(
      join(folder, `${SESSION}.jsonl`),
      { type: "user", message: { content: "/resume" } },
      { type: "user", message: { content: `<local-command-stdout>Opening "title", running in the background (${jobId})</local-command-stdout>` } },
      { type: "continued-in", sessionId: SESSION, continuedInSessionId: PARKED },
    );

    it("follows unique job output to its transcript, respects state.json, and ignores missing/ambiguous/stale job ids", async () => {
      const h1 = mkHome(), orig1 = resumed(h1.folder), job1 = writeJson(join(h1.folder, `${BG}.jsonl`), { type: "user", message: { content: "real conversation prompt" } });
      expect(await claudeTranscriptFile(h1.dir, SESSION, ["/w/project"])).toBe(job1);
      writeFileSync(orig1, readFileSync(orig1, "utf8").replaceAll('":', '": '));
      expect(await claudeTranscriptFile(h1.dir, SESSION, ["/w/project"])).toBe(job1);

      const h2 = mkHome(), orig2 = resumed(h2.folder);
      expect(await claudeTranscriptFile(h2.dir, SESSION, ["/w/project"])).toBe(orig2);
      writeFiles(h2.folder, { [`${BG}.jsonl`]: "{}", "8b80137e-0000-4000-8000-000000000000.jsonl": "{}" });
      expect(await claudeTranscriptFile(h2.dir, SESSION, ["/w/project"])).toBe(orig2);

      const h3 = mkHome(), cont = { type: "continued-in", sessionId: SESSION, continuedInSessionId: PARKED };
      const orig3 = writeJsonl(join(h3.folder, `${SESSION}.jsonl`), { type: "user", message: { content: "<local-command-stdout>Opening, running in the background (8b80137e)</local-command-stdout>" } }, cont, cont);
      writeJson(join(h3.folder, `${BG}.jsonl`), { type: "user", message: { content: "earlier job" } });
      expect(await claudeTranscriptFile(h3.dir, SESSION, ["/w/project"])).toBe(orig3);

      const h4 = mkHome(), orig4 = resumed(h4.folder), job4 = writeAt(join(h4.folder, `${BG}.jsonl`), "{}"), state4 = join(h4.store, "jobs", "8b80137e", "state.json");
      writeJson(state4, { linkScanPath: join(h4.folder, "other.jsonl") });
      expect(await claudeTranscriptFile(h4.dir, SESSION, ["/w/project"])).toBe(orig4);
      writeJson(state4, { linkScanPath: job4 });
      expect(await claudeTranscriptFile(h4.dir, SESSION, ["/w/project"])).toBe(job4);
    });

    it.skipIf(!NATIVE)("reads the job's state bounded, and no FIFO in its place, without blocking (#1876)", async () => {
      const { dir, store, folder } = mkHome(), original = resumed(folder), job = writeAt(join(folder, `${BG}.jsonl`), "{}"), stateFile = join(store, "jobs", "8b80137e", "state.json");
      writeJson(stateFile, { linkScanPath: job, output: "x".repeat(256 * 1024) });
      expect(await claudeTranscriptFile(dir, SESSION, ["/w/project"])).toBe(original);
      rmSync(stateFile);
      expect(Bun.spawnSync(["mkfifo", stateFile]).exitCode).toBe(0);
      const started = Date.now();
      expect(await claudeTranscriptFile(dir, SESSION, ["/w/project"])).toBe(original);
      expect(Date.now() - started).toBeLessThan(2000);
    });
  });

  describe("a /branch (#2020)", () => {
    const BRANCH = "09512ed9-5df9-4105-954e-6597a3119b75", DEEPER = "55555555-5555-4555-8555-555555555555", OTHER = "66666666-6666-4666-8666-666666666666";
    const branched = (folder: string, id: string, from: string | null, prompt = "Reply with exactly the word ALPHA") => {
      const forkedFrom = from === null ? {} : { forkedFrom: { sessionId: from, messageUuid: "e92def5e-231f-4b62-9766-8c9c44012d9b" } };
      return writeJsonl(
        join(folder, `${id}.jsonl`),
        { parentUuid: null, type: "user", message: { role: "user", content: prompt }, uuid: "e92def5e-231f-4b62-9766-8c9c44012d9b", sessionId: id, ...forkedFrom },
        { type: "assistant", message: { content: [{ type: "text", text: "ALPHA" }] }, sessionId: id, ...forkedFrom },
        { type: "system", subtype: "local_command", content: "<local-command-stdout>Branched conversation.</local-command-stdout>", sessionId: id },
        { type: "user", message: { content: "Reply with exactly the word BRAVO" }, sessionId: id },
      );
    };
    const setup = () => {
      const base = mkHome(), original = branched(base.folder, SESSION, null);
      const find = (liveId: string | null, cwds = ["/w/project"], proofs?: Map<string, string>, session = SESSION) =>
        claudeTranscriptFile(base.dir, session, cwds, base.store, liveId, proofs);
      return { ...base, original, find };
    };

    it("follows valid branches and continuations in the checked project, drops proofs on branches, and rejects invalid/partial/foreign branches", async () => {
      const s1 = setup(), branch1 = branched(s1.folder, BRANCH, SESSION);
      expect(await s1.find(BRANCH)).toBe(branch1);
      expect(await s1.find(DEEPER)).toBe(s1.original);
      const deeper = branched(s1.folder, DEEPER, BRANCH);
      expect(await s1.find(DEEPER)).toBe(deeper);

      const s2 = setup(), plain = new Map<string, string>(), proofs = new Map<string, string>();
      expect(await s2.find(null, ["/w/project"], plain)).toBe(s2.original);
      expect(plain.has(s2.original)).toBe(true);
      const branch2 = branched(s2.folder, BRANCH, SESSION);
      expect(await s2.find(BRANCH, ["/w/project"], proofs)).toBe(branch2);
      expect(proofs.has(branch2)).toBe(false);

      const s3 = setup();
      expect(await s3.find(SESSION)).toBe(s3.original);
      expect(await s3.find(null)).toBe(s3.original);
      branched(s3.folder, OTHER, null);
      expect(await s3.find(OTHER)).toBe(s3.original);
      branched(s3.folder, BRANCH, OTHER);
      expect(await s3.find(BRANCH)).toBe(s3.original);
      branched(join(s3.projects, "-elsewhere"), DEEPER, SESSION);
      expect(await s3.find(DEEPER)).toBe(s3.original);
      expect(await s3.find("77777777-7777-4777-8777-777777777777")).toBe(s3.original);

      const s4 = setup(), branch4 = branched(s4.folder, BRANCH, SESSION);
      branched(join(s4.projects, claudeProjectDir("/w/first")), BRANCH, null);
      expect(await s4.find(BRANCH, ["/w/first", "/w/project"])).toBe(branch4);

      const s5 = setup(), CONTINUED = "88888888-8888-4888-8888-888888888888", branch5 = branched(s5.folder, BRANCH, SESSION);
      appendFileSync(branch5, JSON.stringify({ type: "continued-in", sessionId: BRANCH, continuedInSessionId: CONTINUED }) + "\n");
      const beside = branched(s5.folder, CONTINUED, null);
      branched(join(s5.projects, claudeProjectDir("/w/first")), CONTINUED, null);
      expect(await s5.find(BRANCH, ["/w/first", "/w/project"])).toBe(beside);
      expect(await s5.find(null, ["/w/first", "/w/project"], undefined, BRANCH)).toBe(join(s5.projects, claudeProjectDir("/w/first"), `${CONTINUED}.jsonl`));

      const s6 = setup(), first = JSON.stringify({ type: "user", message: { content: "hi" }, sessionId: BRANCH }).replace('"type"', '"\\u0074ype"');
      writeAt(join(s6.folder, `${BRANCH}.jsonl`), `${first}\n${JSON.stringify({ type: "user", message: { content: "again" }, sessionId: BRANCH, forkedFrom: { sessionId: SESSION } })}\n`);
      expect(JSON.parse(first).type).toBe("user");
      expect(await s6.find(BRANCH)).toBe(s6.original);

      const s7 = setup(), p7 = join(s7.folder, `${BRANCH}.jsonl`);
      writeJsonl(p7, { type: "file-history-snapshot", forkedFrom: { sessionId: SESSION } }, { type: "user", message: { content: "hi" }, sessionId: BRANCH });
      expect(await s7.find(BRANCH)).toBe(s7.original);
      forgetClaudeSessions();
      writeJsonl(p7, { type: "user", message: { content: "hi" }, sessionId: OTHER, forkedFrom: { sessionId: SESSION } });
      expect(await s7.find(BRANCH)).toBe(s7.original);

      const s8 = setup(), branch8 = branched(s8.folder, BRANCH, OTHER);
      expect(await s8.find(BRANCH)).toBe(s8.original);
      branched(s8.folder, BRANCH, SESSION, "Reply with exactly the word ALPHA, again");
      expect(await s8.find(BRANCH)).toBe(branch8);

      const s9 = setup(), p9 = join(s9.folder, `${BRANCH}.jsonl`);
      const rec = JSON.stringify({ type: "user", message: { content: "Prompt" }, sessionId: BRANCH, forkedFrom: { sessionId: SESSION } });
      writeFileSync(p9, rec);
      expect(await s9.find(BRANCH)).toBe(s9.original);
      branched(s9.folder, BRANCH, SESSION, "x".repeat(1024 * 1024 + 1));
      expect(await s9.find(BRANCH)).toBe(s9.original);
      writeFileSync(p9, `${rec}\n`);
      expect(await s9.find(BRANCH)).toBe(p9);
    });

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("keeps the reported transcript when an unreadable project sits beside a live session with no file (regression)", async () => {
      const { projects, original, find } = setup(), locked = join(projects, "-locked");
      mkdirSync(locked);
      await withChmod(locked, 0o000, 0o700, async () => { expect(await find("77777777-7777-4777-8777-777777777777")).toBe(original); });
    });
  });

  describe("a session a Claude started inside the pane reported (#3260)", () => {
    const OWN = "0c4d2a6e-3b1f-4e8a-9d27-5f6a7b8c9d01", CHILD = "1d5e3b7f-4c2a-4f9b-8e38-6a7b8c9d0e12";
    const written = (folder: string, id: string, entrypoint: string) => writeJsonl(
      join(folder, `${id}.jsonl`),
      { type: "user", message: { role: "user", content: "Reply OK" }, sessionId: id, entrypoint },
      { type: "assistant", message: { content: [{ type: "text", text: "OK" }] }, sessionId: id, entrypoint },
    );

    it("falls back to the pane's own CLI transcript when reported is missing or print-mode, without crossing projects", async () => {
      const h1 = mkHome(), own1 = written(h1.folder, OWN, "cli");
      expect(await claudeTranscriptFile(h1.dir, CHILD, ["/w/project"], h1.store, OWN)).toBe(own1);

      const h2 = mkHome(), child2 = written(h2.folder, CHILD, "sdk-cli"), own2 = written(h2.folder, OWN, "cli");
      expect(await claudeTranscriptFile(h2.dir, CHILD, ["/w/project"], h2.store, OWN)).toBe(own2);
      appendFileSync(child2, JSON.stringify({ type: "user", message: { content: "again" }, sessionId: CHILD, entrypoint: "cli" }) + "\n");
      forgetClaudeSessions();
      expect(await claudeTranscriptFile(h2.dir, CHILD, ["/w/project"], h2.store, OWN)).toBe(child2);

      const h3 = mkHome();
      written(join(h3.projects, claudeProjectDir("/w/other")), OWN, "cli");
      expect(await claudeTranscriptFile(h3.dir, CHILD, ["/w/project"], h3.store, OWN)).toBeNull();
      const rep3 = written(h3.folder, CHILD, "sdk-cli");
      expect(await claudeTranscriptFile(h3.dir, CHILD, ["/w/project"], h3.store, OWN)).toBe(rep3);

      const c1 = mkHome();
      expect(await claudeTranscriptFile(c1.dir, CHILD, ["/w/project"], c1.store, null)).toBeNull();
      expect(await claudeTranscriptFile(c1.dir, CHILD, ["/w/project"], c1.store, OWN)).toBeNull();
      const rep4 = written(c1.folder, CHILD, "cli");
      written(c1.folder, OWN, "cli");
      expect(await claudeTranscriptFile(c1.dir, CHILD, ["/w/project"], c1.store, OWN)).toBe(rep4);
      const c2 = mkHome(), printed = written(c2.folder, CHILD, "sdk-cli");
      written(c2.folder, OWN, "sdk-cli");
      expect(await claudeTranscriptFile(c2.dir, CHILD, ["/w/project"], c2.store, OWN)).toBe(printed);
      const c3 = mkHome(), plain = writeJsonl(join(c3.folder, `${CHILD}.jsonl`), { type: "user", message: { content: "hi" }, sessionId: CHILD });
      written(c3.folder, OWN, "cli");
      expect(await claudeTranscriptFile(c3.dir, CHILD, ["/w/project"], c3.store, OWN)).toBe(plain);
    });

    it.skipIf(process.platform === "win32")("never follows a link in place of the live transcript", async () => {
      const { dir, store, folder } = mkHome(), outside = written(join(dir, "elsewhere"), OWN, "cli");
      mkdirSync(folder, { recursive: true });
      symlinkSync(outside, join(folder, `${OWN}.jsonl`));
      expect(await claudeTranscriptFile(dir, CHILD, ["/w/project"], store, OWN)).toBeNull();
    });
  });

  it.skipIf(process.platform === "win32")("reads a store whose root is the user's own link to their own directory (#4866)", async () => {
    const home = realpathSync(mkDir("ovis-claude-linked-")), paneHome = join(home, "pane-home"), target = join(home, "dotfiles", "claude");
    const store = join(paneHome, ".claude"), cwd = join(home, "project");
    const transcript = join(store, "projects", claudeProjectDir(cwd), `${SESSION}.jsonl`);
    mkdirSync(join(target, "projects", claudeProjectDir(cwd)), { recursive: true });
    mkdirSync(paneHome);
    symlinkSync(target, store, "dir");
    writeFileSync(transcript, '{"type":"user"}\n');
    const original = fsPromises.lstat;
    let foreign = "";
    const ownership = spyOn(fsPromises, "lstat").mockImplementation((async (path: string, options?: unknown) => {
      const info = await Reflect.apply(original, fsPromises, [path, options]);
      if (path === foreign) info.uid = typeof info.uid === "bigint" ? info.uid + 1n : info.uid + 1;
      return info;
    }) as typeof original);
    const child = await spawnStandIn({ HOME: paneHome });
    try {
      expect(await claudeTranscriptFile(paneHome, SESSION, [cwd], store)).toBe(transcript);
      expect(await processClaudeConfigDir(child.pid, [], home)).toBe(store);
      for (const untrusted of [store, target]) {
        foreign = untrusted;
        forgetClaudeSessions();
        expect(await claudeTranscriptFile(paneHome, SESSION, [cwd], store)).toBeNull();
        expect(await processClaudeConfigDir(child.pid, [], home)).toBe(join(home, ".claude"));
      }
    } finally { ownership.mockRestore(); }
  });
});

describe("CLAUDE_CONFIG_DIR & store sources", () => {
  const standInPid = async (env: Record<string, string>) => (await spawnStandIn({ HOME: process.env["HOME"] ?? "", ...env })).pid;

  it("parses ps lines, resolves explicit stores, KERN_PROCARGS2, launch sources, defaults and route keys", async () => {
    for (const [line, expected] of [
      ["claude --resume HOME=/h CLAUDE_CONFIG_DIR=/Users/me/.cac/envs/work/.claude PATH=/bin", "/Users/me/.cac/envs/work/.claude"],
      ["claude CLAUDE_CONFIG_DIR=/a b/.claude", "/a b/.claude"], ["claude HOME=/h", null],
    ] as const) expect(configDirInPsLine(line)).toBe(expected);

    const h1 = mkDir("herdr-claude-dir-"), s1 = join(h1, "env", ".claude"), p1 = writeAt(join(s1, "projects", claudeProjectDir("/work/app"), `${SESSION}.jsonl`), "{}\n");
    expect(await claudeTranscriptFile(h1, SESSION, ["/work/app"])).toBeNull();
    expect(await claudeTranscriptFile(h1, SESSION, ["/work/app"], s1)).toBe(p1);

    const answer = (argc: number, words: string[]) => {
      const count = Buffer.alloc(4);
      count.writeInt32LE(argc);
      return new Uint8Array(Buffer.concat([count, Buffer.from("/usr/local/bin/claude\0\0\0\0"), ...words.map((w) => Buffer.from(`${w}\0`))]));
    };
    const lookalike = "NOTE=example CLAUDE_CONFIG_DIR=/Users/u/.claude-work";
    expect(procArgsEnvironment(answer(2, ["claude", "--resume", "PATH=/usr/bin", lookalike, "", "junk"]))).toEqual(["PATH=/usr/bin", lookalike]);
    expect(procArgsEnvironment(answer(2, ["claude", "CLAUDE_CONFIG_DIR=/x", "HOME=/Users/u"]))).toEqual(["HOME=/Users/u"]);
    expect(procArgsEnvironment(answer(3, ["claude"]))).toBeNull();
    expect(procArgsEnvironment(new Uint8Array([1, 0, 0, 0, 0x2f, 0x62, 0]).subarray(0, 6))).toBeNull();

    const store = mkDir(), home = mkDir(), envs: (string | null)[] = [];
    const envSpy = spyOn(darwinProcess, "environment").mockImplementation(() => envs.shift() ?? null);
    const spawnSpy = spyOn(Bun, "spawn").mockImplementation((() => ({ stdout: new Response("").body, exited: Promise.resolve(0), kill: () => {} })) as unknown as typeof Bun.spawn);
    try {
      for (const [environ, expected] of [
        [`PATH=/usr/bin\0CLAUDE_CONFIG_DIR=${store}\0HOME=${home}`, { state: "override", dir: store }],
        [`PATH=/usr/bin\0CLAUDE_CONFIG_DIR=\0HOME=${home}`, { state: "override", dir: "" }],
        [`PATH=/usr/bin\0NOTE=example CLAUDE_CONFIG_DIR=${store}\0HOME=${home}`, { state: "absent" }],
        [null, { state: "unreadable" }],
      ] as const) {
        forgetClaudeSessions();
        envs.push(environ);
        expect(await processClaudeSource(4242, ["claude"], home, "darwin")).toEqual(expected);
      }
    } finally { envSpy.mockRestore(); spawnSpy.mockRestore(); }

    const proc = mkDir();
    writeFiles(proc, { "41/environ": `PATH=/usr/bin\0CLAUDE_CONFIG_DIR=${store}\0`, "42/environ": "PATH=/usr/bin\0" });
    expect(await processLaunchSource(41, "linux", proc, {})).toEqual({ state: "override", dir: store });
    expect(await processLaunchSource(42, "linux", proc, { CLAUDE_CONFIG_DIR: store })).toEqual({ state: "absent" });
    expect(await processLaunchSource(43, "linux", proc, {})).toEqual({ state: "unreadable" });
    const darwinSpy = spyOn(darwinProcess, "environment").mockImplementation((pid: number) => pid === 41 ? `CLAUDE_CONFIG_DIR=${store}\0` : null);
    try {
      expect(await processLaunchSource(41, "darwin", proc, {})).toEqual({ state: "override", dir: store });
      expect(await processLaunchSource(43, "darwin", proc, { CLAUDE_CONFIG_DIR: store })).toEqual({ state: "unreadable" });
    } finally { darwinSpy.mockRestore(); }

    for (const platform of ["darwin", "win32"]) {
      expect(await herdrLaunchSource("/nowhere.sock", platform, "/proc", {})).toEqual({ state: "absent" });
      expect(await herdrLaunchSource("/nowhere.sock", platform, "/proc", { CLAUDE_CONFIG_DIR: store })).toEqual({ state: "override", dir: store });
      expect(await herdrLaunchSource("/nowhere.sock", platform, "/proc", { CLAUDE_CONFIG_DIR: join(store, "missing") })).toEqual({ state: "unreadable" });
    }

    expect(await paneClaudeSource([{ pid: 1, name: "bash", argv: ["bash"] }])).toBeNull();
    expect(await paneClaudeSource([{ pid: 2, name: "claude" }, { pid: 3, name: "claude" }])).toEqual({ state: "ambiguous" });
    expect((await claudeStoreOf(null, home, {}))?.env).toBeNull();
    expect((await claudeStoreOf(null, home, { CLAUDE_CONFIG_DIR: join(home, "server-store") }))?.env).toEqual({ CLAUDE_CONFIG_DIR: join(home, "server-store") });

    const profile = mkDir(), platDesc = Object.getOwnPropertyDescriptor(process, "platform")!;
    await withEnv({ HOME: undefined, USERPROFILE: profile }, async () => {
      try {
        Object.defineProperty(process, "platform", { value: "linux" });
        expect((await claudeStoreOf(null, undefined, {}))?.dir).toBe(".claude");
        Object.defineProperty(process, "platform", { value: "win32" });
        expect((await claudeStoreOf(null, undefined, {}))?.dir).toBe(join(profile, ".claude"));
      } finally { Object.defineProperty(process, "platform", platDesc); }
    });

    const routeHome = mkDir();
    mkdirSync(join(routeHome, ".claude"));
    const implicit = await claudeStoreOf({ state: "absent" }, routeHome, {});
    const explicit = await claudeStoreOf({ state: "override", dir: join(routeHome, ".claude") }, routeHome, {});
    const empty = await claudeStoreOf({ state: "override", dir: "" }, routeHome, {});
    expect([implicit?.dir, explicit?.dir, empty?.dir]).toEqual([join(routeHome, ".claude"), join(routeHome, ".claude"), join(routeHome, ".claude")]);
    expect([implicit?.env, explicit?.env, empty?.env]).toEqual([null, { CLAUDE_CONFIG_DIR: join(routeHome, ".claude") }, { CLAUDE_CONFIG_DIR: "" }]);
    expect(new Set([implicit?.key, explicit?.key, empty?.key]).size).toBe(3);
    expect(new Set([implicit?.place, explicit?.place, empty?.place]).size).toBe(1);
    expect(implicit?.place).not.toBe(implicit?.key);
    for (const key of [implicit?.key, explicit?.key, empty?.key]) expect(key).toMatch(/^[0-9a-f]{24}$/);
    symlinkSync(join(routeHome, ".claude"), join(routeHome, "link"));
    expect((await claudeStoreOf({ state: "override", dir: join(routeHome, "link") }, routeHome, {}))?.key).toBe(explicit?.key);
    expect(explicit?.key).not.toContain(routeHome);
  });

  it.skipIf(!NATIVE)("reads live process stores, overrides, untrusted ancestors, and unreadable environments", async () => {
    const dir = mkDir("herdr-claude-env-"), paneHome = join(dir, "pane-home");
    mkdirSync(join(paneHome, ".claude"), { recursive: true });
    const child = await spawnStandIn({ ...process.env, CLAUDE_CONFIG_DIR: dir });
    const bare = await spawnStandIn({ HOME: paneHome });
    expect(await processClaudeConfigDir(child.pid)).toBe(dir);
    expect(await processClaudeConfigDir(bare.pid, [], dir)).toBe(join(paneHome, ".claude"));

    const home = mkDir(), target = join(home, "target"), ancestor = join(home, "ancestor"), linkedHome = join(ancestor, "pane");
    mkdirSync(join(target, "pane", ".claude"), { recursive: true });
    symlinkSync(target, ancestor, "dir");
    let foreign = false;
    const ownership = spyForeignUid((path) => foreign && path === ancestor);
    try {
      const pid = await standInPid({ HOME: linkedHome });
      expect(await processClaudeConfigDir(pid, [], home)).toBe(join(linkedHome, ".claude"));
      foreign = true;
      expect(await processClaudeConfigDir(pid, [], home)).not.toBe(join(linkedHome, ".claude"));
    } finally { ownership.mockRestore(); }

    const override = mkDir();
    await withEnv({ CLAUDE_CONFIG_DIR: override }, async () => {
      expect(await processClaudeConfigDir(await standInPid({ HOME: join(home, "missing-pane-home") }), [], home)).toBe(override);
    });

    const store = mkDir();
    for (const [env, expected] of [
      [{ CLAUDE_CONFIG_DIR: store }, { state: "override", dir: store }],
      [{ CLAUDE_CONFIG_DIR: "" }, { state: "override", dir: "" }],
      [{}, { state: "absent" }],
      [{ NOTE: `example CLAUDE_CONFIG_DIR=${store}` }, { state: "absent" }],
    ] as const) expect(await processClaudeSource(await standInPid(env))).toEqual(expected);

    const gone = Bun.spawn([process.execPath, "-e", "0"]);
    await gone.exited;
    expect(await processClaudeSource(gone.pid, ["gone"])).toEqual({ state: "unreadable" });
    expect(await processClaudeSource(await standInPid({ CLAUDE_CONFIG_DIR: join(mkDir(), "missing") }))).toEqual({ state: "unreadable" });
    expect(await processClaudeSource(await standInPid({ CLAUDE_CONFIG_DIR: "relative/store" }))).toEqual({ state: "unreadable" });
    expect(await claudeStoreOf({ state: "unreadable" }, mkDir(), {})).toBeNull();
    expect(await processClaudeConfigDir(gone.pid, ["gone"])).toBeNull();
  });

  it.skipIf(process.platform === "win32")("rejects foreign ownership in a pane HOME store (#4618) and caches herdr socket env per inode", async () => {
    const home = mkDir("ovis-claude-ownership-"), paneHome = join(home, "pane-home"), store = join(paneHome, ".claude");
    const cwd = join(home, "project"), folder = join(store, "projects", claudeProjectDir(cwd)), transcript = writeAt(join(folder, `${SESSION}.jsonl`), '{"type":"user"}\n');
    let foreign = store;
    const ownership = spyForeignUid((path) => path === foreign);
    try {
      const child = await spawnStandIn({ HOME: paneHome });
      expect(await processClaudeConfigDir(child.pid, [], home)).toBe(join(home, ".claude"));
      foreign = transcript;
      expect(await processClaudeConfigDir(child.pid, [], home)).toBe(store);
      expect(await claudeTranscriptFile(home, SESSION, [cwd], store)).toBeNull();
      foreign = "";
      expect(await claudeTranscriptFile(home, SESSION, [cwd], store)).toBe(transcript);
      const outside = join(home, "outside-project");
      renameSync(folder, outside);
      symlinkSync(outside, folder, "dir");
      expect(await claudeTranscriptFile(home, SESSION, [cwd], store)).toBeNull();
    } finally { ownership.mockRestore(); }

    const proc = mkDir(), socket = "/run/herdr.sock";
    const table = (inode: number) => `Num RefCount Protocol Flags Type St Inode Path\n0000: 00000002 00000000 00010000 0001 01 ${inode} ${socket}\n`;
    writeFiles(proc, { "net/unix": table(4100), "77/environ": "HOME=/home/u\0PATH=/usr/bin\0" });
    mkdirSync(join(proc, "77", "fd"), { recursive: true });
    symlinkSync("socket:[4100]", join(proc, "77", "fd", "3"));
    expect(await herdrLaunchSource(socket, "linux", proc)).toEqual({ state: "absent" });
    rmSync(join(proc, "77"), { recursive: true });
    expect(await herdrLaunchSource(socket, "linux", proc)).toEqual({ state: "absent" });
    writeFileSync(join(proc, "net", "unix"), table(4200));
    expect(await herdrLaunchSource(socket, "linux", proc)).toEqual({ state: "unreadable" });
  });

  it.skipIf(process.platform !== "linux")("herdr's launch source is the environment of the server on its socket", async () => {
    const root = mkDir(), store = mkDir();
    const listen = (socket: string, env: Record<string, string>) =>
      spawnStandIn({ HOME: process.env["HOME"] ?? "", ...env }, `Bun.listen({ unix: ${JSON.stringify(socket)}, socket: { data() {} } }); ${KEEP_ALIVE}`);
    await listen(join(root, "exported.sock"), { CLAUDE_CONFIG_DIR: store });
    await listen(join(root, "none.sock"), {});
    expect(await herdrLaunchSource(join(root, "exported.sock"))).toEqual({ state: "override", dir: store });
    expect(await herdrLaunchSource(join(root, "none.sock"))).toEqual({ state: "absent" });
    expect(await herdrLaunchSource(join(root, "nobody.sock"))).toEqual({ state: "unreadable" });
  });
});

describe("Windows Claude store & shell discovery", () => {
  let savedConfigDir: string | undefined;
  beforeEach(() => { savedConfigDir = process.env["CLAUDE_CONFIG_DIR"]; delete process.env["CLAUDE_CONFIG_DIR"]; });
  afterEach(() => { if (savedConfigDir === undefined) delete process.env["CLAUDE_CONFIG_DIR"]; else process.env["CLAUDE_CONFIG_DIR"] = savedConfigDir; });

  describe("a Windows Claude's store", () => {
    const PID = 4242, PROC_START = winFileTime(WIN_STARTED);
    const table = async (): Promise<ProcessRow[]> => [winRow(PID, 1, CLAUDE_EXE, `"${CLAUDE_EXE}"`)];
    const winHome = () => { forgetClaudeSessions(); const dir = join(mkDir("herdr-claude-win-"), "User With Spaces"); mkdirSync(dir); return dir; };
    const record = (store: string, patch: Record<string, unknown> = {}) => writeWinRecord(store, PID, patch);
    const transcript = (store: string, cwd: string) => writeAt(join(store, "projects", claudeProjectDir(cwd), `${SESSION}.jsonl`), "{}\n");
    const storeOf = (dir: string, rows = table) => processClaudeConfigDir(PID, [CLAUDE_EXE], dir, "win32", rows);

    it("resolves default, case-variant, ~/.claude-* and live-over-stale PID records, handling ambiguity, aliases and misses", async () => {
      const d1 = winHome();
      record(join(d1, ".Claude-Work"));
      expect(await storeOf(d1)).toBe(join(d1, ".Claude-Work"));

      const d2 = winHome();
      record(join(d2, ".claude"));
      mkdirSync(join(d2, ".claude-second", "sessions"), { recursive: true });
      expect(await storeOf(d2)).toBe(join(d2, ".claude"));
      expect(await claudeProcessSession(d2, PID, join(d2, ".claude"), "win32", table)).toBe(SESSION);

      const d3 = winHome(), second = join(d3, ".claude-second"), cwd = "D:\\work\\my app";
      transcript(join(d3, ".claude"), cwd);
      const own = transcript(second, cwd);
      record(second);
      const found = await storeOf(d3);
      expect(found).toBe(second);
      expect(await claudeProcessSession(d3, PID, found!, "win32", table)).toBe(SESSION);
      expect(await claudeTranscriptFile(d3, SESSION, [cwd], found!)).toBe(own);

      const d4 = winHome();
      record(join(d4, ".claude"), { procStart: String(BigInt(PROC_START) - 10_000_000n) });
      record(join(d4, ".claude-work"));
      expect(await storeOf(d4)).toBe(join(d4, ".claude-work"));

      const d5 = winHome(), p5 = join(d5, ".claude-second", "sessions", `${PID}.json`);
      record(join(d5, ".claude-second"));
      for (const raw of ["{", JSON.stringify({ padding: "x".repeat(16 * 1024) })]) { writeFileSync(p5, raw); expect(await storeOf(d5)).toBeNull(); }
      record(join(d5, ".claude-second"));
      expect(await storeOf(d5, async () => [])).toBeNull();

      const d6 = winHome();
      writeFileSync(join(d6, ".claude-notes"), "a file, not a store");
      mkdirSync(join(d6, ".claude-empty"));
      mkdirSync(join(d6, ".claude-old", "sessions"), { recursive: true });
      expect(await storeOf(d6)).toBeNull();
      expect(await processClaudeConfigDir(PID, [CLAUDE_EXE], join(d6, "missing"), "win32", table)).toBeNull();
      record(join(d6, ".claude-second"));
      expect(await storeOf(d6)).toBe(join(d6, ".claude-second"));

      const d7 = winHome();
      record(join(d7, ".claude"));
      record(join(d7, ".claude-copy"));
      await expect(storeOf(d7)).rejects.toBeInstanceOf(AmbiguousClaudeStore);
      rmSync(join(d7, ".claude-copy"), { recursive: true });
      expect(await storeOf(d7)).toBe(join(d7, ".claude"));

      const d8 = winHome();
      record(join(d8, ".claude"));
      symlinkSync(join(d8, ".claude"), join(d8, "claude-link"));
      await withEnv({ CLAUDE_CONFIG_DIR: join(d8, "claude-link") }, async () => { expect(await storeOf(d8)).toBe(join(d8, "claude-link")); });

      const d9 = winHome();
      expect(await storeOf(d9)).toBeNull();
      record(join(d9, ".claude-second"));
      expect(await storeOf(d9)).toBe(join(d9, ".claude-second"));
    });

    it.each([
      ["another PID", { pid: PID + 4 }],
      ["a reused PID", { procStart: String(BigInt(PROC_START) + 10_000n) }],
      ["a start in another platform's form", { procStart: "Wed Oct  7 14:53:14 2026" }],
      ["an older record without a start", { procStart: null }],
      ["a noninteractive SDK session", { kind: "sdk" }],
      ["a path in place of a UUID", { sessionId: "..\\..\\other" }],
    ] satisfies [string, Record<string, unknown>][])("ignores a record with %s", async (_name, patch) => {
      const dir = winHome();
      record(join(dir, ".claude-second"), patch);
      expect(await storeOf(dir)).toBeNull();
      expect(await claudeProcessSession(dir, PID, join(dir, ".claude-second"), "win32", table)).toBeNull();
    });

    it("normalizes store keys and classifies store, override, ambiguous and exclusive record holders", async () => {
      const store = "C:\\Users\\u\\.claude";
      for (const id of [null, { dev: 7n, ino: 0n }]) {
        expect(claudeStoreKey(`\\\\?\\${store}`, id, win32)).toBe(claudeStoreKey(store, id, win32));
        expect(claudeStoreKey("\\\\?\\c:\\Users\\u\\.claude", id, win32)).toBe(claudeStoreKey(store, id, win32));
        expect(claudeStoreKey("C:\\Users\\u\\.Claude", id, win32)).not.toBe(claudeStoreKey(store, id, win32));
        expect(claudeStoreKey("C:\\Users\\u\\.claude-Work", id, win32)).not.toBe(claudeStoreKey("C:\\Users\\u\\.claude-work", id, win32));
        expect(claudeStoreKey("\\\\?\\UNC\\host\\share\\.claude", id, win32)).toBe(claudeStoreKey("\\\\host\\share\\.claude", id, win32));
        expect(claudeStoreKey(`${store}-work`, id, win32)).not.toBe(claudeStoreKey(store, id, win32));
      }
      expect(claudeStoreKey("C:\\a", { dev: 7n, ino: 42n }, win32)).toBe(claudeStoreKey("\\\\?\\D:\\b", { dev: 7n, ino: 42n }, win32));

      const d1 = winHome();
      record(join(d1, ".claude"));
      expect(await processClaudeSource(PID, [CLAUDE_EXE], d1, "win32", table)).toEqual({ state: "store", dir: join(d1, ".claude") });
      const def = await claudeStoreOf({ state: "store", dir: join(d1, ".claude") }, d1, {});
      expect(def?.env).toBeNull();
      expect(def?.dir).toBe(join(d1, ".claude"));
      forgetClaudeSessions();
      rmSync(join(d1, ".claude"), { recursive: true });
      record(join(d1, ".claude-second"));
      expect(await processClaudeSource(PID, [CLAUDE_EXE], d1, "win32", table)).toEqual({ state: "override", dir: join(d1, ".claude-second") });
      record(join(d1, ".claude-copy"));
      forgetClaudeSessions();
      expect(await processClaudeSource(PID, [CLAUDE_EXE], d1, "win32", table)).toEqual({ state: "ambiguous" });
      expect(await claudeStoreOf({ state: "ambiguous" }, d1, {})).toBeNull();

      const d2 = winHome(), work = join(d2, ".claude-work");
      record(work);
      expect(await claudeRecordOnlyIn(d2, PID, work, "win32", table)).toBe(true);
      record(join(d2, ".claude"));
      expect(await claudeRecordOnlyIn(d2, PID, work, "win32", table)).toBe(false);
      expect(await claudeRecordOnlyIn(d2, PID, join(d2, ".claude"), "win32", table)).toBe(false);
      expect(await processClaudeSource(PID, [CLAUDE_EXE], d2, "win32", table)).toEqual({ state: "ambiguous" });
    });

    it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("treats unreadable or symlinked records as potentially live", async () => {
      const d1 = winHome(), w1 = join(d1, ".claude-work");
      record(w1);
      record(join(d1, ".claude"));
      await withChmod(join(d1, ".claude", "sessions", `${PID}.json`), 0o000, 0o600, async () => {
        expect(await claudeRecordOnlyIn(d1, PID, w1, "win32", table)).toBe(false);
        expect(await processClaudeSource(PID, [CLAUDE_EXE], d1, "win32", table)).toEqual({ state: "ambiguous" });
      });

      const d2 = winHome(), w2 = join(d2, ".claude-work");
      record(w2);
      record(join(d2, "elsewhere"));
      mkdirSync(join(d2, ".claude", "sessions"), { recursive: true });
      symlinkSync(join(d2, "elsewhere", "sessions", `${PID}.json`), join(d2, ".claude", "sessions", `${PID}.json`));
      expect(await claudeRecordOnlyIn(d2, PID, w2, "win32", table)).toBe(false);
      expect(await processClaudeSource(PID, [CLAUDE_EXE], d2, "win32", table)).toEqual({ state: "ambiguous" });
      expect(await claudeProcessSession(d2, PID, join(d2, ".claude"), "win32", table)).toBeNull();
    });
  });

  describe("the Claude under a Windows pane's shell", () => {
    const SHELL = 6100, LAUNCHER = 6200, INNER = 6300, BESIDE = 6500;
    const chain: ProcessRow[] = [
      winRow(SHELL, 1, "C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "powershell.exe", WIN_STARTED - 60_000),
      winRow(6110, SHELL, "C:\\WINDOWS\\System32\\conhost.exe", "conhost.exe 0xffffffff", WIN_STARTED - 59_000),
      winRow(LAUNCHER, SHELL, CLAUDE_EXE, `"${CLAUDE_EXE}"`, WIN_STARTED - 1_000),
      winRow(INNER, LAUNCHER, CLAUDE_EXE, `"${CLAUDE_EXE}" --permission-mode auto`),
      winRow(6400, INNER, "C:\\Program Files\\nodejs\\node.exe", "node.exe mcp-server.js", WIN_STARTED + 2_000),
    ];
    const beside = winRow(BESIDE, SHELL, CLAUDE_EXE, `"${CLAUDE_EXE}"`);
    const record = (store: string, pid: number, started = WIN_STARTED) => writeWinRecord(store, pid, {}, started);
    const pids = async (dir: string, rows: readonly ProcessRow[] = chain, shell = SHELL) =>
      (await windowsShellClaude(shell, async () => [...rows], dir))?.map((e) => e.pid) ?? null;

    it("selects the active Claude under the shell across launcher chains, attach clients, nested/torn records, and single-read checks", async () => {
      const d1 = mkDir("herdr-claude-shell-");
      record(join(d1, ".claude"), INNER);
      expect(await windowsShellClaude(SHELL, async () => chain, d1)).toEqual([{ pid: INNER, argv: [CLAUDE_EXE, "--permission-mode", "auto"] }]);
      const d2 = mkDir("herdr-claude-shell-");
      record(join(d2, ".claude-work"), INNER);
      expect(await pids(d2)).toEqual([INNER]);

      for (const besideHasRecord of [false, true]) {
        const d = mkDir("herdr-claude-shell-"), rows = [...chain, beside];
        record(join(d, ".claude"), INNER);
        if (besideHasRecord) record(join(d, ".claude"), BESIDE);
        expect(await pids(d, rows)).toEqual([INNER, BESIDE]);
        const found = (await windowsShellClaude(SHELL, async () => rows, d))!;
        expect(await paneClaudeSource(found, d, "win32", async () => rows)).toEqual({ state: "ambiguous" });
      }

      const d3 = mkDir("herdr-claude-shell-");
      record(join(d3, ".claude"), INNER);
      expect(await pids(d3, [chain[0]!, winRow(LAUNCHER, SHELL, CLAUDE_EXE, `"${CLAUDE_EXE}" attach dc5643bd`, WIN_STARTED - 1_000), chain[3]!])).toEqual([LAUNCHER]);
      expect(await pids(d3, [...chain, winRow(6700, LAUNCHER, CLAUDE_EXE, `"${CLAUDE_EXE}" attach dc5643bd`, WIN_STARTED + 1_000)])).toEqual([INNER, 6700]);

      const nestedPrint = winRow(6600, 6400, CLAUDE_EXE, `"${CLAUDE_EXE}" -p hi`, WIN_STARTED + 3_000);
      for (const left of ['{"pid":62', JSON.stringify({ pid: INNER, sessionId: SESSION, procStart: "1", kind: "interactive" })]) {
        const d = mkDir("herdr-claude-shell-");
        record(join(d, ".claude"), nestedPrint.pid, WIN_STARTED + 3_000);
        writeFileSync(join(d, ".claude", "sessions", `${INNER}.json`), left);
        expect(await pids(d, [...chain, nestedPrint])).toEqual([INNER]);
      }

      const d4 = mkDir("herdr-claude-shell-");
      record(join(d4, ".claude"), INNER);
      let reads = 0;
      expect((await windowsShellClaude(SHELL, async () => { reads += 1; return [...chain]; }, d4))?.map((e) => e.pid)).toEqual([INNER]);
      expect(reads).toBe(1);
      const stores = spyOn(fsPromises, "readdir");
      try { expect(await pids(d4, chain.filter((e) => e.pid !== INNER))).toEqual([LAUNCHER]); expect(stores).not.toHaveBeenCalled(); }
      finally { stores.mockRestore(); }

      const d5 = mkDir("herdr-claude-shell-");
      expect(await pids(d5)).toEqual([LAUNCHER]);
      expect(await pids(d5, [...chain, beside])).toEqual([LAUNCHER, BESIDE]);
      record(join(d5, ".claude"), INNER, WIN_STARTED - 10_000);
      expect(await pids(d5)).toEqual([INNER]);
      expect(await paneClaudeSource([{ pid: INNER, argv: [CLAUDE_EXE] }], d5, "win32", async () => chain)).toEqual({ state: "unreadable" });

      const d6 = mkDir("herdr-claude-shell-"), lone = [chain[0]!, winRow(INNER, SHELL, CLAUDE_EXE, `"${CLAUDE_EXE}"`)];
      expect(await pids(d6, lone)).toEqual([INNER]);
      record(join(d6, ".claude"), INNER);
      expect(await pids(d6, lone)).toEqual([INNER]);
      expect(await pids(d6, chain, 99)).toEqual([]);
      expect(await pids(d6, [])).toBeNull();

      const d7 = mkDir("herdr-claude-shell-"), nested = winRow(6600, 6400, CLAUDE_EXE, `"${CLAUDE_EXE}"`, WIN_STARTED + 3_000);
      record(join(d7, ".claude"), INNER);
      record(join(d7, ".claude"), nested.pid, WIN_STARTED + 3_000);
      expect(await pids(d7, [...chain, nested])).toEqual([INNER]);

      const d8 = mkDir("herdr-claude-shell-");
      record(join(d8, ".claude"), 6400, WIN_STARTED + 2_000);
      record(join(d8, ".claude"), 6110, WIN_STARTED - 59_000);
      expect(await pids(d8)).toEqual([LAUNCHER]);
      record(join(d8, ".claude"), INNER);
      expect(await pids(d8)).toEqual([INNER]);
    });

    it("takes a record that cannot be read, or that two stores hold, for one its process may hold", async () => {
      const dir = mkDir("herdr-claude-shell-");
      record(join(dir, ".claude"), INNER);
      const unreadable = join(dir, ".claude", "sessions", `${INNER}.json`), open = fsPromises.open;
      const openedSpy = spyOn(fsPromises, "open").mockImplementation(((path, flags, mode) => path === unreadable
        ? Promise.reject(Object.assign(new Error("EIO: i/o error, open"), { code: "EIO" }))
        : open(path, flags, mode)) as typeof open);
      try {
        const found = (await windowsShellClaude(SHELL, async () => chain, dir))!;
        expect(found.map((e) => e.pid)).toEqual([INNER]);
        expect(await paneClaudeSource(found, dir, "win32", async () => chain)).toEqual({ state: "ambiguous" });
        expect(openedSpy).toHaveBeenCalledWith(unreadable, expect.anything());
      } finally { openedSpy.mockRestore(); }
      const copy = mkDir("herdr-claude-shell-");
      record(join(copy, ".claude"), INNER);
      record(join(copy, ".claude-copy"), INNER);
      const found = (await windowsShellClaude(SHELL, async () => chain, copy))!;
      expect(found.map((e) => e.pid)).toEqual([INNER]);
      expect(await paneClaudeSource(found, copy, "win32", async () => chain)).toEqual({ state: "ambiguous" });
    });
  });
});

describe("claudeSessionTempDir & hintedClaudeConfigDir", () => {
  const session = "6b93e6b7-7279-449a-b4ab-66e91f7a21d9";
  const transcript = `/home/u/.claude/projects/-home-u-project/${session}.jsonl`;
  const uid = process.getuid?.();

  it.skipIf(uid === undefined)("finds the session temp dir for the owning uid and rejects missing, foreign or non-session paths", async () => {
    const r1 = mkDir("claude-temp-"), dir = join(r1, `claude-${uid}`, "-home-u-project", session);
    mkdirSync(join(dir, "scratchpad"), { recursive: true });
    expect(await claudeSessionTempDir(transcript, [join(r1, "missing"), r1], uid)).toBe(dir);

    const r2 = mkDir("claude-temp-");
    expect(await claudeSessionTempDir(transcript, [r2], uid)).toBeNull();
    mkdirSync(join(r2, `claude-${uid! + 1}`, "-home-u-project", session), { recursive: true });
    expect(await claudeSessionTempDir(transcript, [r2], uid! + 1)).toBeNull();
    expect(await claudeSessionTempDir("/home/u/.claude/projects/-home-u-project/notes.jsonl", [r2], uid)).toBeNull();
    expect(await claudeSessionTempDir(transcript, [r2], undefined)).toBeNull();
  });

  it.skipIf(process.platform !== "linux")("hintedClaudeConfigDir takes hinted stores and rejects unreadable live processes", async () => {
    const root = mkDir("claude-hint-"), store = join(root, "store"), proc = join(root, "proc"), hinted = 4_000_000;
    mkdirSync(store);
    const gone = Bun.spawn(["true"]);
    await gone.exited;
    writeAt(join(proc, String(hinted), "environ"), `PATH=/usr/bin\0HERDR_AGENT=claude\0CLAUDE_CONFIG_DIR=${store}\0`);
    expect(await hintedClaudeConfigDir([{ pid: hinted }, { pid: gone.pid }], proc)).toBe(store);
    await expect(hintedClaudeConfigDir([{ pid: hinted }, { pid: process.pid }], proc)).rejects.toBeInstanceOf(AmbiguousClaudeStore);
    await expect(hintedClaudeConfigDir([{ pid: process.pid }], proc)).rejects.toBeInstanceOf(AmbiguousClaudeStore);
    expect(await hintedClaudeConfigDir([{ pid: gone.pid }], proc)).toBeNull();
  });
});

describe("claudeRestoredPaste (#3563)", () => {
  const SENT = "first line\nsecond line\nthird line", OTHER = "0b8e6f0e-8d3f-4c1a-9a53-6c2b7a1d9e43";
  let claude: { pid: number; name: string }[] = [];
  const prompt = (display: string, pastes: Record<string, unknown>[], sessionId = SESSION) => JSON.stringify({
    display, pastedContents: Object.fromEntries(pastes.map((p) => [String(p["id"]), p])), timestamp: Date.now(), project: "/p", sessionId,
  });
  const human = { type: "user", origin: { kind: "human" }, message: { role: "user", content: '\n\n<pasted_content id="1">...' }, sessionId: SESSION };
  let transcript: Record<string, unknown>[] = [];
  beforeEach(() => {
    transcript = [{ type: "user", origin: { kind: "human" }, message: { role: "user", content: "older" } }, { type: "assistant", message: { role: "assistant", content: [] } }, human, { type: "attachment" }, { type: "last-prompt", sessionId: SESSION }];
  });
  const sentPrompt = prompt("[Pasted text #1 +2 lines]", [{ id: 1, type: "text", content: SENT }]);

  const store = async (...lines: string[]): Promise<string> => {
    const home = mkDir("herdr-claude-paste-"), dir = join(home, ".claude");
    mkdirSync(join(dir, "sessions"), { recursive: true });
    const child = await spawnStandIn({ ...process.env, CLAUDE_CONFIG_DIR: dir });
    claude = [{ pid: child.pid, name: "claude" }];
    writeFiles(dir, {
      [`sessions/${child.pid}.json`]: JSON.stringify({ pid: child.pid, sessionId: SESSION, procStart: liveProcStart(child.pid), kind: "interactive" }),
      "history.jsonl": lines.map((l) => `${l}\n`).join(""),
      [`projects/-p/${SESSION}.jsonl`]: transcript.map((e) => `${JSON.stringify(e)}\n`).join(""),
    });
    return home;
  };

  it.skipIf(!NATIVE)("matches restored, wrapped, cached, and tab-expanded pastes", async () => {
    const h1 = await store(prompt("older", []), sentPrompt, prompt("another session's prompt", [], OTHER));
    expect(await claudeRestoredPaste(claude, "❯ [Pasted text #2 +2 lines]", SENT, h1)).toBe(true);
    expect(await claudeRestoredPaste(claude, "❯ [Pasted te\n  xt #2 +2 lines]", SENT, h1)).toBe(true);

    const h2 = await store(prompt("[Pasted text #4 +2 lines]", [{ id: 4, type: "text", contentHash: "d1fbcad1748085e5" }]));
    writeAt(join(h2, ".claude", "paste-cache", "d1fbcad1748085e5.txt"), SENT);
    expect(await claudeRestoredPaste(claude, "❯ [Pasted text #5 +2 lines]", SENT, h2)).toBe(true);
    expect(await claudeRestoredPaste(claude, "❯ [Pasted text #5 +2 lines]", `${SENT}!`, h2)).toBe(false);

    const h3 = await store(prompt("[Pasted text #1 +2 lines]", [{ id: 1, type: "text", content: "if x:\n    y\nz" }]));
    expect(await claudeRestoredPaste(claude, "❯ [Pasted text #2 +2 lines]", "if x:\n\ty\nz", h3)).toBe(true);
  });

  it.skipIf(!NATIVE)("refuses mismatched boxes, answered/partial/missing transcripts, and wrong processes", async () => {
    const cases: [string, string[], string, string][] = [
      ["a paste typed after it (a later number)", [sentPrompt], "❯ [Pasted text #3 +2 lines]", SENT],
      ["the very paste, never submitted back", [sentPrompt], "❯ [Pasted text #1 +2 lines]", SENT],
      ["other lines", [sentPrompt], "❯ [Pasted text #2 +5 lines]", SENT],
      ["another message", [sentPrompt], "❯ [Pasted text #2 +2 lines]", "something else\nwith\nlines"],
      ["words beside the paste", [sentPrompt], "❯ look [Pasted text #2 +2 lines]", SENT],
      ["a later prompt of the session", [sentPrompt, prompt("[Pasted text #2 +2 lines]", [])], "❯ [Pasted text #3 +2 lines]", SENT],
      ["a prompt of two pastes", [prompt("[Pasted text #1 +2 lines][Pasted text #2 +2 lines]", [{ id: 1, type: "text", content: SENT }, { id: 2, type: "text", content: SENT }])], "❯ [Pasted text #3 +2 lines]", SENT],
      ["only another session's prompt", [prompt("[Pasted text #1 +2 lines]", [{ id: 1, type: "text", content: SENT }], OTHER)], "❯ [Pasted text #2 +2 lines]", SENT],
      ["a paste cache name that is no hash", [prompt("[Pasted text #1 +2 lines]", [{ id: 1, type: "text", contentHash: "../sessions/x" }])], "❯ [Pasted text #2 +2 lines]", SENT],
    ];
    for (const [name, lines, box, sent] of cases) {
      expect({ name, restored: await claudeRestoredPaste(claude, box, sent, await store(...lines)) }).toEqual({ name, restored: false });
    }
    const hProc = await store(sentPrompt);
    expect(await claudeRestoredPaste([{ ...claude[0]!, name: "bash" }], "❯ [Pasted text #2 +2 lines]", SENT, hProc)).toBe(false);
    expect(await claudeRestoredPaste([...claude, ...claude], "❯ [Pasted text #2 +2 lines]", SENT, hProc)).toBe(false);
    rmSync(join(hProc, ".claude", "sessions"), { recursive: true });
    expect(await claudeRestoredPaste(claude, "❯ [Pasted text #2 +2 lines]", SENT, hProc)).toBe(false);

    transcript = [human, { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "done" }] } }, { type: "last-prompt", sessionId: SESSION }];
    expect(await claudeRestoredPaste(claude, "❯ [Pasted text #2 +2 lines]", SENT, await store(sentPrompt))).toBe(false);
    transcript = [human];
    const writing = await store(sentPrompt);
    appendFileSync(join(writing, ".claude", "projects", "-p", `${SESSION}.jsonl`), '{"type":"assistant","message":{"role":"assi');
    expect(await claudeRestoredPaste(claude, "❯ [Pasted text #2 +2 lines]", SENT, writing)).toBe(false);
    const missing = await store(sentPrompt);
    rmSync(join(missing, ".claude", "projects"), { recursive: true });
    expect(await claudeRestoredPaste(claude, "❯ [Pasted text #2 +2 lines]", SENT, missing)).toBe(false);
  });
});
