import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as darwinProcess from "./darwin-process.ts";
import { Database } from "bun:sqlite";
import { appendFileSync, copyFileSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { basename, join, win32 } from "node:path";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as cmd from "./cmd.ts";
import * as piTree from "./pi-tree.ts";
import type { ConversationTurn, HerdrPane, SessionSnapshot } from "../shared/protocol.ts";
import { MAX_TURNS, parseOmpTranscript, withHcNotes } from "./transcript-records.ts";
import { turnStarts } from "./transcript-turns.ts";
import { claudeImageType } from "./claude-transcript.ts";
import { toolVerb } from "../src/lib/toolVerbs.ts";
import { continuesHistory } from "../src/lib/chatRows.ts";
import { agyCatalogRows, agyToolOutput, parseAgyTranscript } from "./agy.ts";
import * as filePool from "./file-pool.ts";
import * as agyStore from "./agy-store.ts";
import { agyStoreFromLocks } from "./agy-store.ts";
import * as herdr from "./herdr/client.ts";
import { forgetHistoryChains } from "./codex.ts";
import { DevinHistoryChanged } from "./devin.ts";
import * as devinSession from "./devin-session.ts";
import * as omo from "./omo.ts";
import * as gjcRuntime from "./gjc-runtime.ts";
import * as processStart from "./process-start.ts";
import * as runtime from "./herdr-core/runtime.ts";
import * as served from "./runtime/capabilities.ts";
import { HERDR_CORE } from "./runtime/capabilities.ts";
import { claudeProjectDir } from "./claude-store.ts";
import { launchedAgents } from "./launched-agents.ts";
import { tempTracker, withEnv, withTempDir, writeFiles } from "./server-test-helpers.ts";
import { agyTranscriptPage, claudePanePid, claudePaneSession, ConversationReadPending, ConversationUnavailable, devinSessionForPane, forgetPaneTranscriptState, forgetTranscriptState, gjcTranscriptPath, HistoryChanged, isDevinProcess, isOmoProcess, ompSessionStore, paneConversation, paneProcessRoots, paneRunsOmo, paneTranscript, parseClaudeTranscript, stoppedAgentJob, unwrapPastes, toolOutput, transcriptImage, transcriptImageAsync, transcriptPage, transcriptToolOutput, TRANSCRIPT_WINDOW_BYTES } from "./conversation.ts";

type SpyLike = { mockRestore(): void };

function spyTracker() {
  const spies: SpyLike[] = [];
  return {
    add<T extends SpyLike>(spy: T): T { spies.push(spy); return spy; },
    restore() { while (spies.length > 0) spies.pop()!.mockRestore(); },
  };
}

async function withSpies<T>(fn: (track: <S extends SpyLike>(spy: S) => S) => Promise<T> | T): Promise<T> {
  const spies = spyTracker();
  try { return await fn((s) => spies.add(s)); } finally { spies.restore(); }
}

async function withPlatform<T>(platform: NodeJS.Platform, fn: () => Promise<T> | T): Promise<T> {
  const saved = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: platform });
  try { return await fn(); } finally { Object.defineProperty(process, "platform", saved); }
}

function withTranscriptDir<T>(prefix: string, fn: (dir: string, file: string) => Promise<T>): Promise<T>;
function withTranscriptDir<T>(prefix: string, fn: (dir: string, file: string) => T): T;
function withTranscriptDir<T>(prefix: string, fn: (dir: string, file: string) => T | Promise<T>): T | Promise<T> {
  return withTempDir(prefix, (dir) => {
    let isAsync = false;
    try {
      const res = fn(dir, join(dir, "session.jsonl"));
      if (res instanceof Promise) { isAsync = true; return res.finally(() => forgetTranscriptState()); }
      return res;
    } finally { if (!isAsync) forgetTranscriptState(); }
  });
}

const jsonl = (...entries: unknown[]): string => entries.map((e) => (typeof e === "string" ? e : JSON.stringify(e))).join("\n");
const jsonlNl = (...entries: unknown[]): string => `${jsonl(...entries)}\n`;
const touchAhead = (path: string, seconds = 1): void => utimesSync(path, new Date(), new Date(Date.now() + seconds * 1000));
const uuidOf = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const claudePage = (path: string, opts?: Parameters<typeof transcriptPage>[2]) => transcriptPage("claude-transcript", path, opts);
const omoPage = (path: string, opts?: Parameters<typeof transcriptPage>[2]) => transcriptPage("omo-transcript", path, opts);
const codexPage = (path: string, opts?: Parameters<typeof transcriptPage>[2], home?: string) => transcriptPage("codex-transcript", path, opts, home);

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TINY_PNG = "iVBORw0KGgoAAAANSUhEUg==";
const TINY_GIF = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const pngBuf = (size: number): Buffer => { const b = Buffer.alloc(size); PNG_MAGIC.copy(b); return b; };
const cImg = (data: string, media_type = "image/png") => ({ type: "image", source: { type: "base64", media_type, data } });
const pngImg = (size: number) => cImg(pngBuf(size).toString("base64"));

const cUser = (content: unknown, extra?: Record<string, unknown>) => ({ type: "user", ...extra, message: { role: "user", content } });
const cAsst = (content: unknown, msgExtra?: Record<string, unknown>, extra?: Record<string, unknown>) =>
  ({ type: "assistant", ...extra, message: { role: "assistant", ...msgExtra, content: Array.isArray(content) ? content : [content] } });
const cText = (text: string) => ({ type: "text", text });
const cToolUse = (id: string, name: string, input: Record<string, unknown> = {}) => ({ type: "tool_use", id, name, input });
const cToolRes = (tool_use_id: string, content: unknown, is_error?: boolean) =>
  ({ type: "tool_result", tool_use_id, content, ...(is_error === undefined ? {} : { is_error }) });
const cSys = (subtype: string, content: string, extra?: Record<string, unknown>) => ({ type: "system", subtype, content, ...extra });
const cQueued = (prompt: string, attachmentExtra?: Record<string, unknown>, extra?: Record<string, unknown>) =>
  ({ type: "attachment", ...extra, attachment: { type: "queued_command", commandMode: "prompt", prompt, ...attachmentExtra } });

const oMsg = (role: string, content: unknown, extra?: Record<string, unknown>, msgExtra?: Record<string, unknown>) =>
  ({ type: "message", ...extra, message: { role, ...msgExtra, content } });
const oUser = (content: unknown, timestamp?: string, extra?: Record<string, unknown>) =>
  oMsg("user", typeof content === "string" ? [{ type: "text", text: content }] : content, { ...(timestamp ? { timestamp } : {}), ...extra });
const oAsst = (content: unknown, timestamp?: string, msgExtra?: Record<string, unknown>) =>
  oMsg("assistant", Array.isArray(content) ? content : [content], timestamp ? { timestamp } : undefined, msgExtra);
const oToolCall = (id: string, name: string, args: Record<string, unknown>, extra?: Record<string, unknown>) =>
  ({ type: "toolCall", id, name, arguments: args, ...extra });
const oToolRes = (toolCallId: string, content: string | unknown[], msgExtra?: Record<string, unknown>, extra?: Record<string, unknown>) =>
  oMsg("toolResult", typeof content === "string" ? [{ type: "text", text: content }] : content, extra, { toolCallId, ...msgExtra });
const oCustomMsg = (customType: string, content: unknown, extra?: Record<string, unknown>) =>
  ({ type: "custom_message", customType, content, ...extra });
const oCustom = (customType: string, extra?: Record<string, unknown>) => ({ type: "custom", customType, ...extra });
const oSession = (id = "s1", extra?: Record<string, unknown>) => ({ type: "session", version: 3, id, ...extra });

const toolParts = (turns: ConversationTurn[]) => turns.flatMap((t) => t.parts).filter((p) => p.kind === "tool");
const noticeTexts = (turns: ConversationTurn[]) => turns.flatMap((t) => t.parts).filter((p) => p.kind === "notice").map((p) => p.text);
const imageRefs = (turns: ConversationTurn[]) => turns.flatMap((t) => t.parts.flatMap((p) =>
  p.kind === "image" ? [p.ref] : p.kind === "tool" ? (p.images ?? []).map((i) => i.ref) : []));
const turnTexts = (turns: ConversationTurn[]) => turns.flatMap((t) => t.parts.flatMap((p) => (p.kind === "text" ? [p.text] : [])));
const promptTexts = (turns: ConversationTurn[]) => turnTexts(turns.filter((t) => t.role === "user"));
const partSummaries = (turns: ConversationTurn[]) =>
  turns.map((t) => t.parts.map((p) => (p.kind === "tool" ? `[${p.output}]` : p.kind === "text" || p.kind === "notice" ? p.text : p.kind)).join(" "));

function swapDuring<T>(folder: string, elsewhere: string, away: string, fn: () => T): T {
  renameSync(folder, away);
  renameSync(elsewhere, folder);
  try { return fn(); } finally { renameSync(folder, elsewhere); renameSync(away, folder); }
}

function spySwapOpenSync(targetPath: string, folder: string, elsewhere: string, away: string, shouldSwap: (open: number) => boolean = () => true) {
  const counts = { opens: 0, swaps: 0 };
  const { openSync } = fs;
  const spy = spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
    if (args[0] !== targetPath || !shouldSwap(counts.opens++)) return openSync(...args);
    counts.swaps++;
    return swapDuring(folder, elsewhere, away, () => openSync(...args));
  }) as typeof fs.openSync);
  return { counts, spy };
}

async function spawnWaitingBash(env: Record<string, string>, label: string): Promise<ReturnType<typeof Bun.spawn>> {
  const proc = Bun.spawn(["bash", "-c", "echo; read -r line"], { env: { PATH: process.env["PATH"] ?? "", ...env }, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  if ((await (proc.stdout as ReadableStream<Uint8Array>).getReader().read()).done) throw new Error(`${label} ended early`);
  return proc;
}

const DEVIN_SCHEMA = "CREATE TABLE sessions(id TEXT, working_directory TEXT, main_chain_id INTEGER, hidden INTEGER, model TEXT); CREATE TABLE message_nodes(session_id TEXT,node_id INTEGER,parent_node_id INTEGER,chat_message TEXT,created_at INTEGER); CREATE TABLE tool_call_state(session_id TEXT,tool_call_id TEXT,tool_call_json TEXT,tool_call_update_json TEXT)";

function createDevinDb(dbPath: string, populate: (db: Database) => void): void {
  const db = new Database(dbPath);
  try { db.exec(DEVIN_SCHEMA); populate(db); } finally { db.close(); }
}

it("sees an OmO below its own Windows pane shell, not below another pane's, with or without a supplied list", async () => {
  const shellOnly = { pane_id: "own-pane", shell_pid: 100, foreground_processes: [{ pid: 100, name: "powershell.exe", argv: ["powershell.exe"] }] };
  const shell = (pid: number) => ({ pid, parent: 1, path: "C:\\Windows\\powershell.exe", commandLine: "powershell.exe" });
  const omoProc = (pid: number, parent: number) => ({ pid, parent, path: "C:\\node.exe", commandLine: "node.exe C:\\node_modules\\omo-ai\\bin\\omo.js" });
  await withTempDir("herdr-omo-win-home-", (home) =>
    withEnv({ HOME: home, USERPROFILE: home }, () =>
      withPlatform("win32", () =>
        withSpies(async (track) => {
          const rpc = track(spyOn(herdr, "herdrRpc").mockResolvedValue({ process_info: shellOnly }));
          const table = track(spyOn(gjcRuntime, "recentProcessTable").mockResolvedValue([shell(100), omoProc(101, 100), shell(200), omoProc(201, 200)]));
          const alive = track(spyOn(processStart, "processAlive").mockReturnValue(true));
          track(spyOn(processStart, "processStartedAt").mockReturnValue(null));

          expect(await paneRunsOmo("own-pane")).toBe(true);
          expect(await paneRunsOmo("own-pane", shellOnly)).toBe(true);
          table.mockResolvedValue([shell(100), shell(200), omoProc(201, 200)]);
          expect(await paneRunsOmo("own-pane")).toBe(false);
          expect(await paneRunsOmo("own-pane", shellOnly)).toBe(false);
          table.mockResolvedValue([shell(100), { pid: 101, parent: 100, path: "C:\\claude.exe", commandLine: "claude.exe" }, omoProc(102, 101)]);
          expect(await paneRunsOmo("own-pane")).toBe(false);
          table.mockResolvedValue([shell(100), omoProc(101, 100)]);
          expect(await paneRunsOmo("own-pane")).toBe(true);
          alive.mockImplementation((pid: number) => pid !== 101);
          expect(await paneRunsOmo("own-pane")).toBe(false);
          expect(await paneRunsOmo("own-pane", shellOnly)).toBe(false);
          expect(rpc.mock.calls.map(([method, params]) => [method, params])).toContainEqual(["pane.process_info", { pane_id: "own-pane" }]);
          expect(rpc.mock.calls.every(([, params]) => (params as { pane_id?: string }).pane_id === "own-pane")).toBe(true);
          alive.mockReturnValue(true);
          rpc.mockClear();
          expect(await paneRunsOmo("own-pane", shellOnly)).toBe(true);
          expect(rpc).not.toHaveBeenCalled();
        }),
      ),
    ),
  );
});

it("labels only Claude's explicit end_turn text as final-answer evidence", () => {
  const entry = (stop_reason: string | null) => jsonl(cAsst(cText("Answer"), { stop_reason }));
  expect(parseClaudeTranscript(entry(null))[0]?.parts).toEqual([{ kind: "text", text: "Answer" }]);
  expect(parseClaudeTranscript(entry("tool_use"))[0]?.parts).toEqual([{ kind: "text", text: "Answer" }]);
  expect(parseClaudeTranscript(entry("end_turn"))[0]?.parts).toEqual([{ kind: "text", text: "Answer", phase: "final_answer" }]);
});

it("keeps a cached pre-final Claude page distinct from its appended final answer", () => {
  withTranscriptDir("claude-finish-proof-", (_dir, file) => {
    const rec = (stop_reason: string | null, text: string) => jsonlNl(cAsst(cText(text), { stop_reason }, { timestamp: "2026-10-19T01:00:00Z" }));
    writeFileSync(file, rec(null, "Partial answer"));
    const before = claudePage(file);
    expect(before.turns.at(-1)?.parts.at(-1)).toEqual({ kind: "text", text: "Partial answer" });
    expect(claudePage(file).turns).toEqual(before.turns);
    appendFileSync(file, rec("end_turn", "Final answer"));
    expect(claudePage(file).turns.at(-1)?.parts.at(-1)).toEqual({ kind: "text", text: "Final answer", phase: "final_answer" });
    expect(before.turns.at(-1)?.parts.at(-1)).toEqual({ kind: "text", text: "Partial answer" });
  });
});

it("says the transcript file's size on the newest page only, and again once it grows", () => {
  withTranscriptDir("transcript-bytes-", (_dir, file) => {
    const rec = (role: "user" | "assistant", text: string) => jsonlNl(role === "user"
      ? cUser([cText(text)], { timestamp: "2026-10-19T01:00:00Z" })
      : cAsst(cText(text), undefined, { timestamp: "2026-10-19T01:00:00Z" }));
    writeFileSync(file, rec("user", "first ask") + rec("assistant", "x".repeat(TRANSCRIPT_WINDOW_BYTES)) + rec("user", "next ask"));
    const newest = claudePage(file);
    expect(newest.transcript_bytes).toBe(fs.statSync(file).size);
    appendFileSync(file, rec("assistant", "next answer"));
    expect(claudePage(file).transcript_bytes).toBe(fs.statSync(file).size);
    expect(newest.cursor).not.toBeNull();
    expect(claudePage(file, { before: newest.cursor! }).transcript_bytes).toBeUndefined();
  });
});

describe("an agent the shell stopped as a job", () => {
  const tmp = tempTracker("stopped-job-proc-");
  const proc = tmp.make();
  const files: Record<string, string> = {};
  const addChild = (pid: number, comm: string, state: string, argv: string[], parent = 41000) => {
    files[`${pid}/stat`] = `${pid} (${comm}) ${state} ${parent} ${pid} 41000 34816 41000 4194304`;
    files[`${pid}/cmdline`] = argv.map((word) => `${word}\0`).join("");
  };
  for (const [pid, comm, state, argv, parent] of [
    [41001, "opencode", "T", ["/usr/bin/opencode"]], [41002, "opencode", "S", ["/usr/bin/opencode"]],
    [41003, "vim", "T", ["vim", "notes.md"]], [41004, "node", "T", ["node", "/home/u/.npm/bin/opencode"]],
    [41005, "x) T (y", "S", ["/usr/bin/x"]], [41006, "opencode", "T", ["/bin/sh", "/home/u/bin/opencode"]],
    [46001, "sh", "T", ["sh", "-c", "opencode; echo done"]], [46002, "opencode", "T", ["/usr/bin/opencode"]],
    [47001, "npm exec opencode", "T", ["node", "/usr/lib/node_modules/npm/bin/npx-cli.js", "opencode"]],
    [47002, "node", "T", ["node", "/home/u/.npm/_npx/1/node_modules/.bin/opencode"]],
    [47003, "opencode", "T", ["/home/u/.npm/_npx/1/node_modules/opencode-linux-x64/bin/opencode"]],
    [48001, "sh", "T", ["sh"]], [49001, "sh", "T", ["sh", "-c", "opencode"], 49000], [49002, "opencode", "T", ["/usr/bin/opencode"], 49001],
  ] as [number, string, string, string[], number?][]) addChild(pid, comm, state, argv, parent);
  const crowd = Array.from({ length: 300 }, (_, i) => 49100 + i);
  for (const pid of crowd) addChild(pid, "sleep", "S", ["sleep", "600"], 49000);
  for (const [pid, threads] of [
    [41000, { "41000": [41001] }], [42000, { "42000": [41002, 41003, 41005] }], [43000, { "43000": [], "43001": [41004] }],
    [45000, { "45000": [41006] }], [46000, { "46000": [46001] }], [46001, { "46001": [46002] }],
    [47000, { "47000": [47001] }], [47001, { "47001": [47002] }], [47002, { "47002": [47003] }],
    [48000, { "48000": [48001] }], [48001, { "48001": [48000, 48001] }], [49000, { "49000": [...crowd, 49001] }], [49001, { "49001": [49002] }],
  ] as [number, Record<string, number[]>][]) {
    for (const [thread, children] of Object.entries(threads)) files[`${pid}/task/${thread}/children`] = children.map((id) => `${id} `).join("");
  }
  writeFiles(proc, files);
  afterAll(() => tmp.cleanup());

  it.each([
    { shell: 41000, pid: undefined, found: true, case: "finds the agent as a stopped job of the shell when its stopped child is the agent" },
    { shell: 42000, pid: undefined, found: false, case: "finds the agent as a stopped job of the shell when the agent runs, and only another program or a lookalike name is stopped" },
    { shell: 43000, pid: undefined, found: true, case: "finds the agent as a stopped job of the shell when another thread started it, under an interpreter" },
    { shell: 44000, pid: undefined, found: false, case: "finds the agent as a stopped job of the shell when the shell is gone" },
    { shell: 45000, pid: undefined, found: true, case: "finds the agent as a stopped job of the shell when a script named after it runs under a shell" },
    { shell: 46000, pid: undefined, found: true, case: "finds the agent as a stopped job of the shell when a wrapper shell runs it as its child" },
    { shell: 47000, pid: undefined, found: true, case: "finds the agent as a stopped job of the shell when npx runs it a few processes down" },
    { shell: 48000, pid: undefined, found: false, case: "finds the agent as a stopped job of the shell when the children lists loop back to the shell" },
    { shell: 41000, pid: 41001, found: true, case: "counts only the pane's own OpenCode process once it is known, when the stopped OpenCode is that process" },
    { shell: 41000, pid: 41009, found: false, case: "counts only the pane's own OpenCode process once it is known, when the stopped OpenCode is another one than that process" },
    { shell: 49000, pid: 49002, found: true, case: "follows the pane's own OpenCode up to the shell when it is below that shell, past more processes than the walk reads" },
    { shell: 41000, pid: 49002, found: false, case: "follows the pane's own OpenCode up to the shell when it is below another shell" },
  ])("$case", async ({ shell, pid, found }) => {
    expect(await stoppedAgentJob(shell, "opencode", pid === undefined ? { proc } : { proc, pid })).toBe(found);
  });
});

describe("omo skill roots", () => {
  const spies = spyTracker();
  afterEach(() => spies.restore());

  it("finds the bundled plugin from a Windows canonical launcher path", async () => {
    const canonical = win32.join("C:\\Users\\demo", "node_modules", "omo-ai", "dist", "cli.js");
    const directory = fs.statSync(import.meta.dir);
    spies.add(spyOn(herdr, "herdrRpc").mockResolvedValue({ process_info: { foreground_processes: [{ pid: -1, argv: ["node", "/install/omo-ai/dist/cli.js"] }] } }));
    spies.add(spyOn(fs, "realpathSync").mockReturnValue(canonical));
    spies.add(spyOn(fs, "statSync").mockReturnValue(directory));
    expect((await paneProcessRoots("omo-windows-fixture", "pi")).omo?.pluginDir).toBe(win32.join(win32.dirname(win32.dirname(canonical)), "plugin"));
  });

  it("keeps the agent directory already resolved by process identity when cwd is missing", async () => {
    const agentDir = import.meta.dir;
    spies.add(spyOn(herdr, "herdrRpc").mockResolvedValue({ process_info: { foreground_processes: [{ pid: -1, argv: ["omo"] }] } }));
    spies.add(spyOn(omo, "omoProcessIdentity").mockReturnValue({ agentDir, heldIds: [], custom: false, held: false }));
    expect((await paneProcessRoots("omo-cwd-fixture", "omo")).omo?.agentDir).toBe(agentDir);
  });
});

describe("pane process roots", () => {
  const spies = spyTracker();
  afterEach(() => spies.restore());
  const mockRoots = (procs: unknown[], env: string[] | null = null) => {
    spies.add(spyOn(herdr, "herdrRpc").mockResolvedValue({ process_info: { foreground_processes: procs } }));
    const identity = spies.add(spyOn(omo, "omoProcessIdentity").mockReturnValue(null));
    const environ = spies.add(spyOn(omo, "processEnviron").mockReturnValue(env));
    return { identity, environ };
  };

  it("binds an omo pane to the omo process holding a session, not an omo-looking one listed before it", async () => {
    const { identity } = mockRoots([{ pid: 301, argv: ["/install/omo-ai/node_modules/claude-sdk/cli.js"], cwd: "/repo" }, { pid: 302, argv: ["omo"], cwd: "/repo" }]);
    identity.mockImplementation((proc) => ({ agentDir: "/fixture-agent", heldIds: proc.pid === 302 ? ["sess-1"] : [], custom: false, held: proc.pid === 302 }));
    const roots = await paneProcessRoots("omo-held-fixture", "claude");
    expect(roots.pid).toBe(302);
    expect(roots.omo?.held).toBeTrue();
    identity.mockImplementation(() => ({ agentDir: "/fixture-agent", heldIds: [], custom: false, held: false }));
    expect(await paneProcessRoots("omo-held-fixture", "claude")).toMatchObject({ pid: 301, omo: { held: false } });
  });

  it.each(["claude", "codex", "omp", "gjc", "pi", "opencode", "devin", "grok", "hermes", "agy", "letta"])(
    "reads %s's environment from its foreground executable",
    async (agent) => {
      const rpc = spies.add(spyOn(herdr, "paneProcessInfo").mockResolvedValue({
        pane_id: "process-fixture",
        foreground_processes: [{ pid: 101, name: "sh", argv: ["sh", "-c", agent], cwd: "/shell" }, { pid: 102, name: agent, argv: [`C:\\tools\\${agent}.exe`], cwd: "/agent" }],
      }));
      spies.add(spyOn(omo, "omoProcessIdentity").mockReturnValue(null));
      const environ = spies.add(spyOn(omo, "processEnviron").mockReturnValue(["AGENT_HOME=/fixture"]));
      expect(await paneProcessRoots("process-fixture", agent)).toMatchObject({ omo: null, environ: ["AGENT_HOME=/fixture"], pid: 102, cwd: "/agent" });
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(rpc).toHaveBeenCalledWith("process-fixture");
      expect(environ).toHaveBeenCalledWith(102);
    },
  );

  it("reads the environment of the bundled pi gentle-shell runs under node (#4198)", async () => {
    const recorded = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "herdr-0.9.5-gentle-shell-pane.json"), "utf8"));
    const front = recorded["pane.process_info"].process_info.foreground_processes[0];
    mockRoots(recorded["pane.process_info"].process_info.foreground_processes, ["PI_CODING_AGENT_DIR=/home/user/.gentle-shell/agent"]);
    expect(await paneProcessRoots("gentle-shell-fixture", "pi")).toMatchObject({
      omo: null, environ: ["PI_CODING_AGENT_DIR=/home/user/.gentle-shell/agent"], pid: front.pid, cwd: front.cwd,
    });
  });

  it("matches a runtime launcher but never an agent name in unrelated arguments", async () => {
    mockRoots([{ pid: 101, argv: ["echo", "codex"] }, { pid: 102, argv: ["node", "/tools/codex.js"], cwd: "/repo" }]);
    expect((await paneProcessRoots("runtime-fixture", "codex")).pid).toBe(102);
    expect(await paneProcessRoots("runtime-fixture", "claude")).toMatchObject({ omo: null, environ: null, pid: null, cwd: null });
  });

  it("reads an npm Codex's roots from its native child, not the node launcher listed before it", async () => {
    const { environ } = mockRoots([{ pid: 201, argv: ["node", "/tools/bin/codex"], cwd: "/launcher" }, { pid: 202, argv: ["/tools/vendor/x86_64-unknown-linux-musl/bin/codex"], cwd: "/native" }], ["CODEX_HOME=/fixture"]);
    expect(await paneProcessRoots("launcher-fixture", "codex")).toMatchObject({ pid: 202, cwd: "/native", environ: ["CODEX_HOME=/fixture"] });
    expect(environ).toHaveBeenCalledWith(202);
  });

  it("returns no process roots when the process probe fails", async () => {
    spies.add(spyOn(herdr, "herdrRpc").mockRejectedValue(new Error("fixture unavailable")));
    expect(await paneProcessRoots("missing-fixture", "pi")).toEqual({ omo: null, environ: null, pid: null, cwd: null });
  });
});

let mockedPanes: HerdrPane[] = [];
let mockedProcesses: { argv?: unknown }[] = [];

describe("Devin pane identity", () => {
  const spies = spyTracker();
  const CWD = "/synthetic/work";
  const pane = { pane_id: "pane-a", cwd: CWD, agent: "devin" } as HerdrPane;
  const shell = { pane_id: "pane-b", cwd: CWD, agent_session: { agent: "devin", kind: "id", value: "stale" } } as HerdrPane;
  const peer = { pane_id: "pane-b", cwd: CWD, agent: "devin" } as HerdrPane;
  const reported = { ...pane, agent_session: { agent: "devin", kind: "id", value: "one" } } as HerdrPane;
  const setMock = (panes: HerdrPane[], argv: unknown[]) => { mockedPanes = panes; mockedProcesses = [{ argv }]; };
  const devinRead = (paneId: string, dbPath: string, opts: Parameters<typeof paneConversation>[2] = {}) => paneConversation(paneId, undefined, opts, dbPath);
  const seedPairDb = (dbPath: string, sessions: string[], model: string | null = null) => createDevinDb(dbPath, (db) => {
    const insSess = db.query("INSERT INTO sessions VALUES (?, ?, 2, 0, ?)");
    const insNode = db.query("INSERT INTO message_nodes VALUES (?, ?, ?, ?, ?)");
    for (const s of sessions) {
      insSess.run(s, CWD, model);
      insNode.run(s, 1, null, JSON.stringify({ role: "user", content: sessions.length > 1 ? `${s} synthetic question` : "synthetic question" }), 1700000000);
      insNode.run(s, 2, 1, JSON.stringify({ role: "assistant", content: sessions.length > 1 ? `${s} synthetic answer` : "synthetic answer" }), 1700000001);
    }
  });
  const seedLinearDb = (dbPath: string, count: number, content: (n: number) => string) => createDevinDb(dbPath, (db) => {
    db.exec("PRAGMA synchronous = OFF; CREATE INDEX node_identity ON message_nodes(session_id, node_id)");
    db.query("INSERT INTO sessions VALUES ('one', ?, ?, 0, NULL)").run(CWD, count);
    const ins = db.query("INSERT INTO message_nodes VALUES ('one', ?, ?, ?, 1700000000)");
    db.transaction(() => { for (let n = 1; n <= count; n++) ins.run(n, n === 1 ? null : n - 1, JSON.stringify({ role: "user", content: content(n) })); })();
  });

  beforeEach(() => {
    spies.add(spyOn(herdr, "herdrRpc").mockImplementation(async (method: string) => {
      if (method !== "pane.process_info") throw new Error(`unexpected conversation fixture RPC: ${method}`);
      return { process_info: { foreground_processes: mockedProcesses.map((proc) => ({ ...proc, pid: 2147483647 })) } } as never;
    }));
    spies.add(spyOn(devinSession, "devinLockProof").mockImplementation(() => {
      const report = mockedPanes[0]?.agent_session, args = mockedProcesses[0]?.argv;
      const resumed = Array.isArray(args) && typeof args[1] === "string" && args[1].startsWith("--resume=") ? args[1].slice(9) : undefined;
      const id = report?.agent === "devin" && report.kind === "id" && typeof report.value === "string" ? report.value : resumed;
      if (!id) throw new ConversationUnavailable("no_session_id");
      return { session: id, binding: id };
    }));
    spies.add(spyOn(herdr, "sessionSnapshot").mockImplementation(async () => ({ panes: mockedPanes } as SessionSnapshot)));
  });
  afterEach(() => { spies.restore(); mockedPanes = []; mockedProcesses = []; forgetTranscriptState(); });

  it("never guesses a session from its directory or a stale shell agent_session", () => {
    expect(() => devinSessionForPane(pane, [pane], ["/bin/devin"])).toThrow(ConversationUnavailable);
    expect(() => devinSessionForPane(shell, [shell], ["/bin/devin", "--resume", "stale"])).toThrow(ConversationUnavailable);
  });

  it("names a fresh or continued session with no lock and no reported id as unverified, not a missing id", () => {
    for (const argv of [["/bin/devin"], ["/bin/devin", "--continue"]]) {
      expect(() => devinSessionForPane(pane, [pane, peer], argv)).toThrow(expect.objectContaining({ message: "no_session_id", diagnostic: "devin_current_session_unverified" }));
    }
    expect(() => devinSessionForPane(pane, [pane], ["/bin/devin", "--resume"])).toThrow(expect.objectContaining({ diagnostic: undefined }));
  });

  it("accepts only an exact reported or resumed identity and does not consider shell peers", () => {
    expect(devinSessionForPane(reported, [reported, shell], ["/bin/devin"])).toBe("one");
    expect(devinSessionForPane(pane, [pane, shell], ["/bin/devin", "--resume=two"])).toBe("two");
    for (const [target, panes, argv] of [
      [reported, [reported], ["/bin/devin", "--resume", "two"]],
      [reported, [reported], ["/bin/devin", "--resume=one", "-r", "two"]],
      [reported, [reported, { ...peer, agent_session: reported.agent_session }], ["/bin/devin"]],
      [pane, [pane], ["/bin/devin", "--", "--resume", "one"]],
      [pane, [pane], ["/bin/devin", "--resume"]],
    ] as [HerdrPane, HerdrPane[], string[]][]) expect(() => devinSessionForPane(target, panes, argv)).toThrow(ConversationUnavailable);
  });

  it("recognizes only Devin as the executable, not another argument", () => {
    for (const argv of [["/usr/bin/devin"], ["C:\\tools\\devin.exe"]]) expect(isDevinProcess(argv)).toBeTrue();
    for (const argv of [["node", "/tmp/devin"], ["sh", "-c", "devin --resume one"], ["/usr/bin/not-devin"]]) expect(isDevinProcess(argv)).toBeFalse();
  });

  it.skipIf(process.platform !== "linux")("reads a fresh Devin session from its live proof and rejects a session switch during the read", async () => {
    await withTempDir("herdr-devin-fresh-", async (root) => {
      const dbPath = join(root, "sessions.db");
      const freshPane = { pane_id: "pane-fresh", cwd: CWD, foreground_cwd: CWD, agent: "devin" } as HerdrPane;
      let calls = 0, switchDuringRead = false;
      spies.add(spyOn(devinSession, "devinLockProof").mockImplementation((pid, path) => {
        expect(pid).toBe(2147483647);
        expect(path).toBe(dbPath);
        const session = switchDuringRead && calls >= 2 ? "two" : "one";
        calls++;
        return { session, binding: JSON.stringify([pid, session]) };
      }));
      seedPairDb(dbPath, ["one", "two"]);
      setMock([freshPane], ["/usr/local/bin/devin"]);
      const answer = await devinRead(freshPane.pane_id, dbPath);
      expect(answer.source).toBe("devin-transcript");
      expect(answer.turns.map((turn) => ({ role: turn.role, parts: turn.parts }))).toEqual([
        { role: "user", parts: [{ kind: "text", text: "one synthetic question" }] },
        { role: "assistant", parts: [{ kind: "text", text: "one synthetic answer" }] },
      ]);
      expect(calls).toBe(4);
      calls = 0; switchDuringRead = true;
      await expect(devinRead(freshPane.pane_id, dbPath)).rejects.toMatchObject({ name: "ConversationUnavailable", message: "no_session_id" });
      expect(calls).toBe(4);
    });
  });

  it.skipIf(process.platform !== "linux")("keeps an explicitly named Devin session as chat when its lock cannot be read, and refuses one a read lock contradicts", async () => {
    await withTempDir("herdr-devin-explicit-", async (root) => {
      const dbPath = join(root, "sessions.db");
      let live: string | null = null;
      spies.add(spyOn(devinSession, "devinLockProof").mockImplementation((pid) => {
        if (live === "ambiguous") throw new ConversationUnavailable("no_session_id");
        if (live === null) throw new devinSession.DevinLockMissing();
        return { session: live, binding: JSON.stringify([pid, live]) };
      }));
      seedPairDb(dbPath, ["one", "two"]);
      const resumed = { pane_id: "pane-resumed", cwd: CWD, foreground_cwd: CWD, agent: "devin" } as HerdrPane;
      const reportedPane = { ...resumed, pane_id: "pane-reported", agent_session: { agent: "devin", kind: "id", value: "two" } } as HerdrPane;
      setMock([resumed], ["/usr/local/bin/devin", "--resume=one"]);
      expect((await devinRead(resumed.pane_id, dbPath)).turns[0]?.parts[0]).toEqual({ kind: "text", text: "one synthetic question" });
      setMock([reportedPane], ["/usr/local/bin/devin"]);
      expect((await devinRead(reportedPane.pane_id, dbPath)).turns[0]?.parts[0]).toEqual({ kind: "text", text: "two synthetic question" });
      setMock([resumed], ["/usr/local/bin/devin", "--resume=one"]);
      for (live of ["two", "ambiguous"]) await expect(devinRead(resumed.pane_id, dbPath)).rejects.toMatchObject({ name: "ConversationUnavailable", message: "no_session_id" });
    });
  });

  it("reads through paneConversation only with live executable and explicit session evidence", async () => {
    await withTempDir("herdr-devin-pane-", async (root) => {
      const dbPath = join(root, "sessions.db");
      const devinPane = { ...reported, foreground_cwd: CWD } as HerdrPane;
      seedPairDb(dbPath, ["one"], "synthetic-model");
      setMock([devinPane], ["/usr/local/bin/devin"]);
      const answer = await devinRead(devinPane.pane_id, dbPath);
      expect(answer.source).toBe("devin-transcript");
      expect(answer.turns.map((turn) => turn.parts[0])).toEqual([{ kind: "text", text: "synthetic question" }, { kind: "text", text: "synthetic answer" }]);
      setMock([devinPane], ["/usr/bin/vim", "/usr/local/bin/devin"]);
      await expect(devinRead(devinPane.pane_id, dbPath)).rejects.toThrow(ConversationUnavailable);
      setMock([{ ...devinPane, agent_session: undefined }], ["/usr/local/bin/devin"]);
      await expect(devinRead(devinPane.pane_id, dbPath)).rejects.toMatchObject({ name: "ConversationUnavailable", message: "no_session_id" });
      setMock([{ ...devinPane, agent_session: undefined }], ["/usr/local/bin/devin", "--resume=one"]);
      expect((await devinRead(devinPane.pane_id, dbPath)).turns).toEqual(answer.turns);
      let snapshots = 0;
      spies.add(spyOn(herdr, "sessionSnapshot").mockImplementation(async () => ({
        panes: [snapshots++ === 0 ? devinPane : { ...devinPane, agent_session: { agent: "devin", kind: "id", value: "two" } }],
      } as SessionSnapshot)));
      await expect(devinRead(devinPane.pane_id, dbPath)).rejects.toThrow(ConversationUnavailable);
    });
  });

  it("does not render Devin for a shell with a stale Devin session report", async () => {
    const shellPane = { pane_id: "pane-shell", cwd: CWD, agent_session: { agent: "devin", kind: "id", value: "one" } } as HerdrPane;
    setMock([shellPane], ["/usr/local/bin/devin"]);
    await expect(devinRead(shellPane.pane_id, "/missing/sessions.db")).rejects.toThrow(ConversationUnavailable);
  });

  it("rejects a herdr socket change during process discovery", async () => {
    await withEnv({ HERDR_SOCKET: "/synthetic/first.sock" }, async () => {
      spies.add(spyOn(herdr, "herdrRpc").mockImplementation(async () => {
        process.env.HERDR_SOCKET = "/synthetic/foreign.sock";
        return { process_info: { foreground_processes: [{ pid: 2147483647, argv: ["devin"] }] } } as never;
      }));
      await expect(paneTranscript(reported.pane_id, undefined, { panes: [reported] } as SessionSnapshot)).rejects.toThrow(ConversationUnavailable);
    });
  });

  it("falls back when the explicit store is inaccessible or malformed", async () => {
    await withTempDir("herdr-devin-unavailable-", async (root) => {
      setMock([reported], ["/usr/local/bin/devin"]);
      const malformedPath = join(root, "malformed.db");
      const db = new Database(malformedPath);
      try { db.exec("CREATE TABLE sessions(id TEXT)"); } finally { db.close(); }
      const oversizedPath = join(root, "oversized.db");
      seedLinearDb(oversizedPath, 5001, () => "synthetic");
      for (const path of [join(root, "missing.db"), malformedPath, oversizedPath]) await expect(devinRead(reported.pane_id, path)).rejects.toThrow(ConversationUnavailable);
    });
  });

  it("reads an omo that runs in a pane herdr still labels devin", async () => {
    spies.add(spyOn(omo, "omoSessionForPane").mockImplementation(async () => ({ path: null, pending: "synthetic-id" })));
    setMock([pane], ["node", "/home/u/.nvm/versions/node/v24.18.0/bin/omo"]);
    expect(await devinRead(pane.pane_id, "/missing/sessions.db")).toMatchObject({ source: "omo-transcript", turns: [], history_id: "unwritten:synthetic-id" });
  });

  it("forgets a pane's Devin history cache on pane teardown and test-suite reset", async () => {
    await withTempDir("herdr-devin-reset-", async (root) => {
      const dbPath = join(root, "sessions.db");
      const devinPane = { ...reported, foreground_cwd: CWD } as HerdrPane;
      seedLinearDb(dbPath, 120, (n) => `synthetic ${n}`);
      setMock([devinPane], ["/usr/local/bin/devin", "--resume", "one"]);
      const initial = await devinRead(devinPane.pane_id, dbPath);
      expect(typeof initial.cursor).toBe("string");
      expect((await devinRead(devinPane.pane_id, dbPath)).history_id).toBe(initial.history_id);
      expect((await devinRead(devinPane.pane_id, dbPath, { before: initial.cursor! })).turns.length).toBe(20);
      forgetPaneTranscriptState(devinPane.pane_id);
      const paneReset = await devinRead(devinPane.pane_id, dbPath);
      expect(paneReset.history_id).not.toBe(initial.history_id);
      await expect(devinRead(devinPane.pane_id, dbPath, { before: initial.cursor! })).rejects.toThrow(DevinHistoryChanged);
      forgetTranscriptState();
      const testReset = await devinRead(devinPane.pane_id, dbPath);
      expect(testReset.history_id).not.toBe(paneReset.history_id);
      await expect(devinRead(devinPane.pane_id, dbPath, { before: paneReset.cursor! })).rejects.toThrow(DevinHistoryChanged);
    });
  }, 15_000); // Seven awaited pane reads, including three complete ancestry/cache builds.
});

const lines = jsonl(
  cUser("리팩터링 시작해줘", { timestamp: "2026-09-19T08:00:00.000Z" }),
  cAsst([cText("먼저 상태를 확인하겠습니다."), cToolUse("toolu_1", "Bash", { command: "git status --short", description: "check tree" })], undefined, { timestamp: "2026-09-19T08:00:02.000Z" }),
  cUser([cToolRes("toolu_1", "M src/app.ts")], { timestamp: "2026-09-19T08:00:03.000Z" }),
  cAsst([{ type: "thinking", thinking: "internal reasoning stays private" }, cText("변경된 파일이 하나입니다.")], undefined, { timestamp: "2026-09-19T08:00:05.000Z" }),
  cUser("<command-name>/help</command-name>", { timestamp: "2026-09-19T08:01:00.000Z" }),
);

describe("parseClaudeTranscript", () => {
  const info = (content: string, timestamp?: string, extra?: Record<string, unknown>) => cSys("informational", content, { ...(timestamp ? { timestamp } : {}), ...extra });
  const local = (content: string, timestamp = "2026-10-07T19:00:00.000Z", extra?: Record<string, unknown>) => cSys("local_command", content, { timestamp, ...extra });
  const claudeNotices = (entries: unknown[]) => noticeTexts(parseClaudeTranscript(jsonl(...entries)));
  const roleParts = (turns: ConversationTurn[], mode: "stop" | "stop-detail" | "notice-text" | "notice-source" = "notice-text") =>
    turns.map((t) => [t.role, t.parts.map((p) => {
      if (p.kind === "notice") return mode === "notice-text" ? p.text : `${p.source}: ${p.text}`;
      if (p.kind === "text" && (mode === "stop" || mode === "stop-detail")) return p.text;
      if (p.kind === "tool" && mode === "stop-detail") return `${p.kind}:${p.state}:${p.output}`;
      return p.kind;
    })]);

  it("restores the recorded explicit skill invocation while hiding its meta body and compact echo", async () => {
    const fixture = await Bun.file(join(import.meta.dir, "fixtures/skill-invocations/claude.jsonl")).text();
    const compact = jsonl(cUser("<command-message>compact</command-message>\n<command-name>/compact</command-name>\n<command-args></command-args>"));
    const users = parseClaudeTranscript(`${fixture}\n${compact}`).filter(({ role }) => role === "user");
    expect(users).toHaveLength(1);
    expect(users[0]?.parts).toEqual([
      { kind: "text", text: "/probe-skill hello" },
      { kind: "skill", skill: { name: "probe-skill", evidence: "invocation", status: "requested" } },
    ]);
  });

  it("builds user and merged assistant turns with folded tool results", () => {
    expect(parseClaudeTranscript(lines)).toEqual([
      { role: "user", ts: "2026-09-19T08:00:00.000Z", parts: [{ kind: "text", text: "리팩터링 시작해줘" }] },
      { role: "assistant", ts: "2026-09-19T08:00:02.000Z", end_ts: "2026-09-19T08:00:05.000Z", parts: [
        { kind: "text", text: "먼저 상태를 확인하겠습니다." },
        { kind: "tool", name: "Bash", summary: "check tree", input: expect.stringContaining("git status"), output: "M src/app.ts", call_id: "toolu_1", state: "ok" },
        { kind: "thinking", text: "internal reasoning stays private" },
        { kind: "text", text: "변경된 파일이 하나입니다." },
      ] },
    ]);
  });

  describe("native call id and state", () => {
    const prompt = cUser("plan it");
    const use = (id: string, input: Record<string, unknown> = { todos: [] }) => cAsst(cToolUse(id, "TodoWrite", input), { stop_reason: "tool_use" });
    const res = (id: string, content: unknown, isError?: boolean) => cUser([cToolRes(id, content, isError)]);
    const tools = (...entries: unknown[]) => toolParts(parseClaudeTranscript(jsonl(...entries)));

    it("pending call has native id and pending state", () => {
      expect(tools(prompt, use("toolu_a"))).toMatchObject([{ call_id: "toolu_a", state: "pending", output: "" }]);
    });
    it("empty successful result is ok", () => {
      const [part] = tools(prompt, use("toolu_a"), res("toolu_a", ""));
      expect(part).toMatchObject({ call_id: "toolu_a", state: "ok", output: "" });
      expect(part?.error).toBeFalsy();
    });
    it("explicit failed result is error", () => {
      expect(tools(prompt, use("toolu_a"), res("toolu_a", "", true))).toMatchObject([{ call_id: "toolu_a", state: "error", error: true }]);
      expect(tools(prompt, use("toolu_b"), res("toolu_b", "Error: exit code 1", false))).toMatchObject([{ call_id: "toolu_b", state: "ok" }]);
    });
    it("repeated identical calls retain distinct ids", () => {
      const parts = tools(prompt, use("toolu_a"), res("toolu_a", "same"), use("toolu_b"), res("toolu_b", "same"));
      expect(parts.map((p) => [p.call_id, p.state, p.input, p.output])).toEqual([
        ["toolu_a", "ok", parts[1]?.input ?? "", "same"],
        ["toolu_b", "ok", parts[0]?.input ?? "", "same"],
      ]);
    });
    it("append and full poll replacement preserve call id and update or omit state", () => {
      const first = [prompt, use("toolu_a"), use("toolu_b")];
      expect(tools(...first).map((p) => [p.call_id, p.state])).toEqual([["toolu_a", "pending"], ["toolu_b", "pending"]]);
      expect(tools(...first, res("toolu_a", ""), res("toolu_b", "denied", true)).map((p) => [p.call_id, p.state])).toEqual([["toolu_a", "ok"], ["toolu_b", "error"]]);
      expect(tools(prompt, use("toolu_c"), res("toolu_c", "x".repeat(5000)))[0]).toMatchObject({ call_id: "toolu_c", state: "ok", output_ref: "toolu_c", output_size: 5000 });
    });
  });

  it("shows a pasted text without Claude Code's paste wrapper, in string and block prompts", () => {
    const pasted = '\n\n<pasted_content id="6d8b">\n| a | b |\n\nsecond paragraph\n</pasted_content id="6d8b">\n';
    const turns = parseClaudeTranscript(jsonl(cUser(pasted), cUser([cText(`look at this${pasted}`)]), cUser('typed <\\pasted_content id="6d8b"> stays')));
    expect(turns.map((turn) => turn.parts[0])).toEqual([
      { kind: "text", text: "| a | b |\n\nsecond paragraph" },
      { kind: "text", text: "look at this\n\n| a | b |\n\nsecond paragraph" },
      { kind: "text", text: 'typed <\\pasted_content id="6d8b"> stays' },
    ]);
  });

  it("drops slash-command bookkeeping entries", () => {
    expect(parseClaudeTranscript(lines).some((turn) => turn.parts.some((part) => part.kind === "text" && part.text.includes("/clear")))).toBe(false);
  });

  it("shows what a slash command answered, and leaves its echo and an empty answer out", () => {
    const refusal = "/goal can't run while hooks are restricted (disableAllHooks or allowManagedHooksOnly is set in settings or by policy).";
    const turns = parseClaudeTranscript(jsonl(
      local("<command-name>/goal</command-name>\n<command-message>goal</command-message>\n<command-args>test</command-args>", "2026-10-07T19:00:00.000Z", { isMeta: false }),
      local(`<local-command-stdout>${refusal}</local-command-stdout>`, "2026-10-07T19:00:01.000Z", { isMeta: false }),
      local("<local-command-stdout></local-command-stdout>", "2026-10-07T19:00:02.000Z", { isMeta: false }),
      local("<local-command-stderr>\u001b[31mUnknown command: /gaol\u001b[39m</local-command-stderr>", "2026-10-07T19:00:03.000Z", { isMeta: false }),
      cSys("turn_duration", "<local-command-stdout>not a command's answer</local-command-stdout>"),
    ));
    expect(turns).toEqual([
      { role: "user", ts: "2026-10-07T19:00:01.000Z", parts: [{ kind: "notice", text: refusal, source: "local-command" }] },
      { role: "user", ts: "2026-10-07T19:00:03.000Z", parts: [{ kind: "notice", text: "Unknown command: /gaol", source: "local-command" }] },
    ]);
  });

  it("shows Claude Code's own notices, an unknown command's lines joined as one", () => {
    // Claude Code 2.1.294: an unknown command and its dropped arguments, 1ms apart, and no user turn
    const turns = parseClaudeTranscript(jsonl(
      info("Unknown command: /xyzabc", "2026-10-08T08:06:31.117Z", { level: "warning" }),
      info("Args from unknown skill: hello there", "2026-10-08T08:06:31.118Z", { level: "warning" }),
      info("Usage limit reached · continuing automatically at 4am · esc to cancel", "2026-10-08T09:00:00.000Z", { level: "warning" }),
      info("\u001b[2mUsage limit reset · continuing automatically\u001b[22m", "2026-10-08T13:00:00.000Z", { level: "warning" }),
      info("", "2026-10-08T13:00:01.000Z", { level: "warning" }),
    ));
    expect(turns).toEqual([
      { role: "user", ts: "2026-10-08T08:06:31.117Z", parts: [{ kind: "notice", text: "Unknown command: /xyzabc\nArgs from unknown skill: hello there", source: "informational" }] },
      { role: "user", ts: "2026-10-08T09:00:00.000Z", parts: [{ kind: "notice", text: "Usage limit reached · continuing automatically at 4am · esc to cancel", source: "informational" }] },
      { role: "user", ts: "2026-10-08T13:00:00.000Z", parts: [{ kind: "notice", text: "Usage limit reset · continuing automatically", source: "informational" }] },
    ]);
  });

  it("reads a stop as one quiet notice where it was, not as the person's words", () => {
    // as Claude Code (2.1.295 to 2.1.330) records a stop: one text block in the person's seat.
    const text = jsonl(
      cUser("run the tests", { timestamp: "2026-11-22T05:00:00.000Z" }),
      cAsst(cToolUse("t1", "Bash", { command: "bun test" }), { stop_reason: "tool_use" }, { timestamp: "2026-11-22T05:00:01.000Z" }),
      cUser([cToolRes("t1", "The user doesn't want to proceed with this tool use. The tool use was rejected.", true)], { timestamp: "2026-11-22T05:00:09.000Z" }),
      cUser([cText("[Request interrupted by user for tool use]")], { timestamp: "2026-11-22T05:00:09.001Z" }),
      cUser("go on", { timestamp: "2026-11-22T05:01:00.000Z" }),
      cAsst(cText("Running them"), { stop_reason: null }, { timestamp: "2026-11-22T05:01:02.000Z" }),
      cUser([cText("[Request interrupted by user]")], { timestamp: "2026-11-22T05:01:03.000Z" }),
      cUser("just the server ones", { timestamp: "2026-11-22T05:02:00.000Z" }),
      cAsst(cText("Done."), { stop_reason: "end_turn" }, { timestamp: "2026-11-22T05:02:05.000Z" }),
    );
    const turns = parseClaudeTranscript(text);
    expect(roleParts(turns, "stop")).toEqual([
      ["user", ["run the tests"]], ["assistant", ["tool"]], ["user", ["stopped: Stopped"]],
      ["user", ["go on"]], ["assistant", ["Running them"]], ["user", ["stopped: Stopped"]],
      ["user", ["just the server ones"]], ["assistant", ["Done."]],
    ]);
    expect([turns[2]!.ts, turns[5]!.ts]).toEqual(["2026-11-22T05:00:09.001Z", "2026-11-22T05:01:03.000Z"]);
    expect(turnStarts(Buffer.from(`${text}\n`), "claude-transcript")).toHaveLength(3);
  });

  it("keeps literal human prompts reading like a stop mark and settles dispatched Code Mode scripts on stop", () => {
    const text = jsonl(
      cUser("[Request interrupted by user]", { timestamp: "2026-11-22T06:00:00.000Z" }),
      cUser([cText("[Request interrupted by user]")], { timestamp: "2026-11-22T06:00:01.000Z", origin: { kind: "human" }, permissionMode: "default" }),
      cUser([cText("Why did it say:"), cText("[Request interrupted by user]")], { timestamp: "2026-11-22T06:00:02.000Z" }),
      cQueued("[Request interrupted by user]", { origin: { kind: "human" } }, { timestamp: "2026-11-22T06:00:03.000Z" }),
      cAsst(cToolUse("b1", "Bash", { command: "echo hi" }), { stop_reason: "tool_use" }, { timestamp: "2026-11-22T06:00:10.000Z" }),
      cUser([cToolRes("b1", "hi"), cText("[Request interrupted by user]")], { timestamp: "2026-11-22T06:00:11.000Z" }),
      cUser("run script", { timestamp: "2026-11-22T06:01:00.000Z", origin: { kind: "human" }, permissionMode: "default" }),
      cAsst(cToolUse("r1", "REPL", { code: "sleep 10" }), { stop_reason: "tool_use" }, { timestamp: "2026-11-22T06:01:01.000Z" }),
      cUser([cToolRes("r1", "(dispatched #1)")], { timestamp: "2026-11-22T06:01:02.000Z" }),
      cUser([cText("[Request interrupted by user]")], { timestamp: "2026-11-22T06:01:03.000Z" }),
    );
    expect(roleParts(parseClaudeTranscript(text), "stop-detail")).toEqual([
      ["user", ["[Request interrupted by user]"]],
      ["user", ["[Request interrupted by user]"]],
      ["user", ["Why did it say:\n[Request interrupted by user]"]],
      ["user", ["[Request interrupted by user]"]],
      ["assistant", ["tool:ok:hi"]],
      ["user", ["[Request interrupted by user]"]],
      ["user", ["run script"]],
      ["assistant", ["tool:ok:(dispatched #1)"]],
      ["user", ["stopped: Stopped"]],
    ]);
    expect(turnStarts(Buffer.from(`${text}\n`), "claude-transcript")).toHaveLength(5);
  });

  it("keeps a notice joined from long lines within the notice's length", () => {
    const [turn] = parseClaudeTranscript(jsonl(info("a".repeat(4000), "2026-10-08T08:06:31.117Z"), info("b".repeat(4000), "2026-10-08T08:06:31.118Z")));
    const text = (turn!.parts[0] as { text: string }).text;
    expect(turn!.parts).toHaveLength(1);
    expect(text.length).toBe(4001);
    expect(text.endsWith("\u2026")).toBe(true);
  });

  it("keeps a turn whole when Claude Code writes a notice while the agent works", () => {
    const turns = parseClaudeTranscript(jsonl(
      cUser("run it", { timestamp: "2026-10-08T08:00:00.000Z" }),
      cAsst(cToolUse("t1", "Bash", { command: "sleep 60" }), { stop_reason: "tool_use" }, { timestamp: "2026-10-08T08:00:01.000Z" }),
      info("Cross-session message held by the receiving session", "2026-10-08T08:00:20.000Z", { level: "warning" }),
      cUser([cToolRes("t1", "ok")], { timestamp: "2026-10-08T08:01:01.000Z" }),
      info("Cross-session message expired without approval", "2026-10-08T08:01:02.500Z", { level: "warning" }),
      cAsst(cText("Done."), { stop_reason: "end_turn" }, { timestamp: "2026-10-08T08:01:03.000Z" }),
      info("Unknown command: /xyzabc", "2026-10-08T08:02:00.000Z", { level: "warning" }),
    ));
    expect(roleParts(turns)).toEqual([
      ["user", ["text"]], ["user", ["Cross-session message held by the receiving session"]],
      ["user", ["Cross-session message expired without approval"]], ["assistant", ["tool", "text"]], ["user", ["Unknown command: /xyzabc"]],
    ]);
    expect(turns[3]!.end_ts).toBe("2026-10-08T08:01:03.000Z");
  });

  it("keeps a turn whole around a notice when the tool call's entry names no stop reason", () => {
    const turns = parseClaudeTranscript(jsonl(
      cUser("run"), cAsst(cToolUse("t", "Bash", { command: "sleep 60" }), { stop_reason: null }),
      info("Message held"), cUser([cToolRes("t", "ok")]), cAsst(cText("Done")), info("After the answer"),
    ));
    expect(roleParts(turns)).toEqual([["user", ["text"]], ["user", ["Message held"]], ["assistant", ["tool", "text"]], ["user", ["After the answer"]]]);
  });

  it("shows a refusal recorded both ways once also while the agent works, and keeps the turn whole", () => {
    const at = "2026-10-08T08:00:10.000Z";
    const infoRec = info("Message held", at);
    const localRec = local("<local-command-stderr>Message held</local-command-stderr>", at);
    const around = (notices: unknown[]) => roleParts(parseClaudeTranscript(jsonl(
      cUser("run", { timestamp: "2026-10-08T08:00:00.000Z" }),
      cAsst(cToolUse("t", "Bash", { command: "sleep 60" }), { stop_reason: "tool_use" }, { timestamp: "2026-10-08T08:00:01.000Z" }),
      ...notices,
      cUser([cToolRes("t", "ok")], { timestamp: "2026-10-08T08:01:00.000Z" }),
      cAsst(cText("Done"), { stop_reason: "end_turn" }, { timestamp: "2026-10-08T08:01:01.000Z" }),
    )), "notice-source");
    expect(around([infoRec, localRec])).toEqual([["user", ["text"]], ["user", ["informational: Message held"]], ["assistant", ["tool", "text"]]]);
    expect(around([localRec, infoRec])).toEqual([["user", ["text"]], ["user", ["local-command: Message held"]], ["assistant", ["tool", "text"]]]);
  });

  it("shows a refusal once when Claude Code records it both as a command's answer and as a notice", () => {
    const stderr = "<local-command-stderr>\u001b[31mUnknown command: /gaol\u001b[39m</local-command-stderr>";
    expect(claudeNotices([local(stderr, "2026-10-08T08:06:31.117Z"), info("Unknown command: /gaol", "2026-10-08T08:06:31.118Z"), info("Args from unknown skill: x", "2026-10-08T08:06:31.119Z")]))
      .toEqual(["Unknown command: /gaol", "Args from unknown skill: x"]);
    expect(claudeNotices([info("Unknown command: /gaol", "2026-10-08T08:06:31.117Z"), info("Args from unknown skill: x", "2026-10-08T08:06:31.118Z"), local(stderr, "2026-10-08T08:06:31.119Z")]))
      .toEqual(["Unknown command: /gaol\nArgs from unknown skill: x"]);
    expect(claudeNotices([local(stderr, "2026-10-08T08:06:31.117Z"), info("Unknown command: /gaol", "2026-10-08T08:07:31.118Z")])).toEqual(["Unknown command: /gaol", "Unknown command: /gaol"]);
    expect(claudeNotices([info("Message expired", "2026-10-08T08:06:31.117Z"), info("Message expired", "2026-10-08T08:06:31.118Z")])).toEqual(["Message expired\nMessage expired"]);
  });

  it("shows a bash-mode command with what it printed as one turn, which only the command opens", () => {
    const records = [
      cUser('<bash-input>echo "Hello"</bash-input>', { timestamp: "2026-10-27T03:00:00.000Z" }),
      cUser("<bash-stdout>  Hello\n    world\n</bash-stdout><bash-stderr></bash-stderr>", { timestamp: "2026-10-27T03:00:00.100Z" }),
      cUser("<bash-input>ls extra</bash-input>", { timestamp: "2026-10-27T03:00:01.000Z" }),
      cUser("<bash-stdout></bash-stdout><bash-stderr>\u001b[31mls: extra: No such file or directory\u001b[39m</bash-stderr>", { timestamp: "2026-10-27T03:00:01.100Z" }),
      cUser("<bash-input>sleep 60</bash-input>", { timestamp: "2026-10-27T03:00:02.000Z" }),
      cUser("Why does <bash-input>ls</bash-input> show here?", { timestamp: "2026-10-27T03:00:03.000Z" }),
      cUser("<bash-stdout> is the tag I mean", { timestamp: "2026-10-27T03:00:04.000Z" }),
    ];
    expect(parseClaudeTranscript(jsonl(...records))).toEqual([
      { role: "user", ts: "2026-10-27T03:00:00.000Z", parts: [{ kind: "shell", command: 'echo "Hello"', stdout: "  Hello\n    world", stderr: "" }] },
      { role: "user", ts: "2026-10-27T03:00:01.000Z", parts: [{ kind: "shell", command: "ls extra", stdout: "", stderr: "ls: extra: No such file or directory" }] },
      { role: "user", ts: "2026-10-27T03:00:02.000Z", parts: [{ kind: "shell", command: "sleep 60" }] },
      { role: "user", ts: "2026-10-27T03:00:03.000Z", parts: [{ kind: "text", text: "Why does <bash-input>ls</bash-input> show here?" }] },
      { role: "user", ts: "2026-10-27T03:00:04.000Z", parts: [{ kind: "text", text: "<bash-stdout> is the tag I mean" }] },
    ]);
    expect(turnStarts(Buffer.from(jsonl(...records)), "claude-transcript")).toHaveLength(5);
    expect(parseClaudeTranscript(jsonl(records[1]!))).toEqual([]);
  });

  it.each(
    [{ origin: { kind: "human" }, permissionMode: "default" }, { permissionMode: "default" }, { origin: { kind: "human" } }]
      .flatMap((provenance) => [false, true].map((array) => ({ provenance, array, shape: array ? "array" : "string", keys: Object.keys(provenance).join(" and ") }))),
  )("keeps bash tags literal in $shape prompts with $keys", ({ provenance, array }) => {
    for (const text of ["<bash-input>ls</bash-input>", "<bash-stdout>err</bash-stdout>"]) {
      const record = jsonl(cUser(array ? [cText(text)] : text, provenance));
      expect(parseClaudeTranscript(record)).toEqual([{ role: "user", ts: null, parts: [{ kind: "text", text }] }]);
      expect(turnStarts(Buffer.from(record), "claude-transcript")).toEqual([0]);
    }
  });

  it("keeps bash output tags literal in queued human prompts", () => {
    const text = "<bash-stdout>err</bash-stdout>";
    expect(parseClaudeTranscript(jsonl(cQueued(text, { origin: { kind: "human" } })))).toEqual([{ role: "user", ts: null, parts: [{ kind: "text", text }] }]);
  });

  it.each([
    { name: "literal tags in stdout", stdout: "before</bash-stdout><bash-stderr>fake error</bash-stderr><bash-stdout>after", stderr: "", ambiguous: true },
    { name: "literal tags in stderr", stdout: "", stderr: "before</bash-stderr><bash-stderr>after", ambiguous: false },
    { name: "stdout close in stderr (empty stdout)", stdout: "", stderr: "before</bash-stdout><bash-stderr>after", ambiguous: true },
    { name: "stdout close in stderr (plain)", stdout: "out", stderr: "x</bash-stdout>y", ambiguous: false },
    { name: "N1", stdout: "a</bash-stdout><bash-stderr>b", stderr: "", ambiguous: true },
    { name: "N2", stdout: 'user("<bash-stdout>Hello</bash-stdout><bash-stderr></bash-stderr>", 1)', stderr: "", ambiguous: true },
    { name: "N3", stdout: `572: user('<bash-input>echo "Hello"</bash-input>')\n573: user("<bash-stdout>  Hello</bash-stdout><bash-stderr></bash-stderr>")\n575: user("<bash-stdout></bash-stdout><bash-stderr>ls: extra</bash-stderr>")`, stderr: "", ambiguous: true },
    { name: "N4", stdout: '{"content":"<bash-stdout>x</bash-stdout><bash-stderr></bash-stderr>"}', stderr: "", ambiguous: true },
    { name: "N5", stdout: "o</bash-stdout><bash-stderr>p", stderr: "e", ambiguous: true },
    { name: "N6", stdout: "", stderr: "x</bash-stderr><bash-stdout>y", ambiguous: false },
    { name: "N7", stdout: "o", stderr: "a</bash-stderr><bash-stdout>b</bash-stdout><bash-stderr>c", ambiguous: true },
    { name: "H", stdout: "ok", stderr: "x</bash-stdout><bash-stderr>y", ambiguous: true },
    { name: "Codex R1", stdout: "before</bash-stdout><bash-stderr>after", stderr: "", ambiguous: true },
    { name: "Codex R2", stdout: "", stderr: "before</bash-stderr><bash-stdout>middle</bash-stdout><bash-stderr>after", ambiguous: true },
    { name: "empty-candidate collision", stdout: "x", stderr: "y</bash-stdout><bash-stderr>", ambiguous: true },
    { name: "ambiguous trailing whitespace", stdout: "x</bash-stdout>\n<bash-stderr>y", stderr: "z \n", ambiguous: true },
  ])("keeps deterministic bash output $name intact in one shell turn", ({ stdout, stderr, ambiguous }) => {
    const records = jsonl(cUser("<bash-input>printf tags</bash-input>"), cUser(`<bash-stdout>${stdout}</bash-stdout><bash-stderr>${stderr}</bash-stderr>`));
    expect(parseClaudeTranscript(records)).toEqual([{
      role: "user", ts: null,
      parts: [{ kind: "shell", command: "printf tags", stdout: ambiguous ? `${stdout}</bash-stdout><bash-stderr>${stderr}` : stdout, stderr: ambiguous ? "" : stderr }],
    }]);
    expect(turnStarts(Buffer.from(records), "claude-transcript")).toEqual([0]);
  });

  it("never fabricates stderr or loses payload characters across seeded bash tag pairs", () => {
    const pieces = ["<bash-stdout>", "</bash-stdout>", "<bash-stderr>", "</bash-stderr>", "one", "two"];
    for (const seed of [0x2176, 0xc0de]) {
      let state = seed;
      const next = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state; };
      const payload = () => Array.from({ length: next() % 9 }, () => pieces[next() % pieces.length]).join("");
      for (let i = 0; i < 512; i++) {
        const stdout = payload(), stderr = payload();
        const records = jsonl(cUser("<bash-input>printf tags</bash-input>"), cUser(`<bash-stdout>${stdout}</bash-stdout><bash-stderr>${stderr}</bash-stderr>`));
        const turns = parseClaudeTranscript(records);
        expect(turns).toHaveLength(1);
        const shell = turns[0]?.parts[0];
        if (shell?.kind !== "shell") throw new Error("Expected one shell card");
        expect(shell.stderr === "" || shell.stderr === stderr).toBe(true);
        const shown = `${shell.stdout ?? ""}${shell.stderr ?? ""}`;
        let at = 0;
        for (const ch of stdout + stderr) {
          const found = shown.indexOf(ch, at);
          expect(found).toBeGreaterThanOrEqual(at);
          at = found + 1;
        }
        expect(turnStarts(Buffer.from(records), "claude-transcript")).toEqual([0]);
      }
    }
  });

  it("attaches bash output to its shell across an informational notice", () => {
    const records = jsonl(cUser("<bash-input>ls</bash-input>"), info("Something"), cUser("<bash-stdout>README.md</bash-stdout><bash-stderr></bash-stderr>"));
    expect(parseClaudeTranscript(records).map((turn) => turn.parts)).toEqual([
      [{ kind: "shell", command: "ls", stdout: "README.md", stderr: "" }],
      [{ kind: "notice", text: "Something", source: "informational" }],
    ]);
  });

  it("shows a slash command's answer only as the whole entry, as text, and not past its length", () => {
    expect(claudeNotices([local("<command-name>/goal</command-name>\n<command-args>x <local-command-stdout>quoted</local-command-stdout></command-args>")])).toEqual([]);
    expect(claudeNotices([local("<local-command-stdout>\u001b]8;;https://example.test/?token=hidden\u0007open\u001b]8;;\u0007 done\u001b[2K\b</local-command-stdout>")])).toEqual(["open done"]);
    const long = claudeNotices([local(`<local-command-stdout>${"x".repeat(10_000)}</local-command-stdout>`)])[0]!;
    expect(long.length).toBe(4001);
    expect(long.endsWith("\u2026")).toBe(true);
  });

  it("strips an unterminated link, a charset switch, and shows both streams of one entry", () => {
    for (const [raw, expected] of [
      ["<local-command-stdout>done \u001b]8;;https://example.test/?token=hidden</local-command-stdout>", "done"],
      ["<local-command-stdout>\u001b(Bplain\u001b[m text</local-command-stdout>", "plain text"],
      ["<local-command-stdout>out</local-command-stdout>\n<local-command-stderr>err</local-command-stderr>", "out\nerr"],
      ["<local-command-stdout>Use </local-command-stdout> in this example.</local-command-stdout>", "Use </local-command-stdout> in this example."],
      ["<local-command-stdout>a </local-command-stdout> b</local-command-stdout>\n<local-command-stderr>err</local-command-stderr>", "a </local-command-stdout> b\nerr"],
    ] as const) expect(claudeNotices([local(raw)])).toEqual([expected]);
  });

  it("strips escapes in work linear in a malformed answer's length", () => {
    // Counted, not timed: the parse takes well under a millisecond, and two such timings divide into noise.
    const work = (line: string): number => {
      let steps = 0;
      const text = String.prototype;
      const { charCodeAt, indexOf, startsWith, slice } = text;
      const { exec } = RegExp.prototype;
      text.charCodeAt = function (this: string, index: number) { steps++; return charCodeAt.call(this, index); };
      text.indexOf = function (this: string, search: string, from = 0) {
        const found = indexOf.call(this, search, from);
        steps += (found === -1 ? this.length : found) - from + search.length;
        return found;
      };
      text.startsWith = function (this: string, search: string, from?: number) { steps += search.length; return startsWith.call(this, search, from); };
      text.slice = function (this: string, start?: number, end?: number) { const part = slice.call(this, start, end); steps += part.length; return part; };
      RegExp.prototype.exec = function (this: RegExp, input: string) { steps += input.length ** 2; return exec.call(this, input); };
      try { parseClaudeTranscript(line); }
      finally { Object.assign(text, { charCodeAt, indexOf, startsWith, slice }); RegExp.prototype.exec = exec; }
      return steps;
    };
    const make = (n: number, unit: string) => jsonl(local(`<local-command-stdout>${unit.repeat(n)}</local-command-stdout>`));
    for (const unit of ["\u001b]x", "</local-command-stdout> x"]) {
      expect(work(make(40_000, unit)) / work(make(20_000, unit))).toBeLessThan(2.5);
    }
  });

  it("keeps thinking blocks in transcript order", () => {
    expect(parseClaudeTranscript(lines)[1]?.parts.map((part) => part.kind)).toEqual(["text", "tool", "thinking", "text"]);
  });

  it("reads thinking that Claude Code displays as updates as narration in the work", () => {
    const entry = (thinkingDisplay: string | undefined, block: object) =>
      cAsst(block, { stop_reason: null }, { timestamp: "2026-10-14T07:00:00.000Z", ...(thinkingDisplay ? { thinkingDisplay } : {}) });
    const turns = parseClaudeTranscript(jsonl(
      cUser("measure the padding"),
      entry("updates", { type: "thinking", thinking: "", signature: "s" }),
      entry("updates", { type: "thinking", thinking: "The padding stays; measuring it next.", signature: "s" }),
      entry("updates", cToolUse("t", "Bash", { command: "true" })),
      entry(undefined, { type: "thinking", thinking: "private reasoning", signature: "s" }),
    ));
    expect(turns[1]?.parts.filter((part) => part.kind !== "tool")).toEqual([
      { kind: "text", text: "The padding stays; measuring it next.", phase: "commentary" },
      { kind: "thinking", text: "private reasoning" },
    ]);
  });

  it("survives a torn tail line while Claude is mid-append", () => {
    expect(parseClaudeTranscript(`${lines}\n{"type":"ass`).length).toBe(2);
  });

  it("trims a huge tool result instead of shipping megabytes to the browser", () => {
    const tool = toolParts(parseClaudeTranscript(jsonl(cAsst(cToolUse("t", "Read", { file_path: "/etc/big" })), cUser([cToolRes("t", "x".repeat(10_000))]))))[0];
    expect(tool ? tool.output.length : 0).toBeLessThanOrEqual(4100);
  });

  it("sums a NotebookEdit up by its notebook, so the row reads as an edit", () => {
    const tool = toolParts(parseClaudeTranscript(jsonl(cAsst(cToolUse("n", "NotebookEdit", { notebook_path: "/repo/analysis.ipynb", cell_id: "c1", new_source: "print(1)", edit_mode: "replace" })))))[0];
    if (!tool) throw new Error("expected a tool part");
    expect(tool.summary).toBe("/repo/analysis.ipynb");
    expect(toolVerb(tool, tool.summary)).toBe("Edited");
  });

  it("caps the turn list", () => {
    expect(parseClaudeTranscript(jsonl(...Array.from({ length: MAX_TURNS + 50 }, (_, i) => cUser(`m${i}`)))).length).toBe(MAX_TURNS);
  });

  it("returns nothing for an empty transcript", () => {
    expect(parseClaudeTranscript("")).toEqual([]);
  });

  it("shows a message the person sent while the agent was working", () => {
    const at = "2026-10-02T04:00:05.000Z";
    const transcript = jsonl(
      cUser("start", { timestamp: "2026-10-02T04:00:00.000Z" }),
      cAsst(cText("working"), undefined, { timestamp: "2026-10-02T04:00:02.000Z" }),
      { type: "queue-operation", operation: "enqueue", timestamp: at, content: "also fix the tests" },
      { type: "queue-operation", operation: "remove", timestamp: "2026-10-02T04:00:09.000Z", content: "also fix the tests", reason: "absorbed_mid_turn" },
      cQueued("also fix the tests", { timestamp: at, origin: { kind: "human" }, humanTurn: true }, { timestamp: at }),
      cQueued("<task-notification>\n<status>completed</status>\n</task-notification>", { timestamp: at, commandMode: "task-notification" }, { timestamp: at }),
      cQueued('<agent-message from="reviewer">\ndone\n</agent-message>', { timestamp: at, origin: { kind: "peer" }, isMeta: true }, { timestamp: at }),
      cAsst(cText("on it"), undefined, { timestamp: "2026-10-02T04:00:10.000Z" }),
    );
    expect(parseClaudeTranscript(transcript).map((turn) => [turn.role, turn.ts, turn.parts])).toEqual([
      ["user", "2026-10-02T04:00:00.000Z", [{ kind: "text", text: "start" }]],
      ["assistant", "2026-10-02T04:00:02.000Z", [{ kind: "text", text: "working" }]],
      ["user", at, [{ kind: "text", text: "also fix the tests" }]],
      ["assistant", "2026-10-02T04:00:10.000Z", [{ kind: "text", text: "on it" }]],
    ]);
  });

  const chainedUser = (uuid: string, parentUuid: string | null, content: unknown, timestamp = "2026-10-10T08:00:00.000Z") =>
    cUser(content, { uuid, parentUuid, timestamp });
  const chainedAsst = (text: string, timestamp = "2026-10-10T08:00:02.000Z") => cAsst(cText(text), undefined, { timestamp });

  it("drops a prompt cancelled before any reply when Claude Code re-sends it from the same parent", () => {
    expect(parseClaudeTranscript(jsonl(
      chainedUser("a35be47b", "07055903", "apple 2-87", "2026-10-10T08:00:00.000Z"),
      { type: "attachment", attachment: { type: "file-history-snapshot" } },
      { type: "last-prompt" },
      chainedUser("7477aa61", "07055903", "cherry 2", "2026-10-10T08:00:04.000Z"),
      chainedAsst("Cherry.", "2026-10-10T08:00:06.000Z"),
    ))).toEqual([
      { role: "user", ts: "2026-10-10T08:00:04.000Z", parts: [{ kind: "text", text: "cherry 2" }] },
      { role: "assistant", ts: "2026-10-10T08:00:06.000Z", end_ts: "2026-10-10T08:00:06.000Z", parts: [{ kind: "text", text: "Cherry." }] },
    ]);
  });

  it.each([
    {
      name: "keeps a prompt re-sent from the same parent when the first one was answered",
      entries: [chainedUser("u1", "p", "first"), chainedAsst("one answer"), chainedUser("u2", "p", "second", "2026-10-10T08:00:05.000Z")],
      expected: [["user", "first"], ["assistant", "one answer"], ["user", "second"]],
    },
    {
      name: "keeps an unanswered prompt when the next one hangs from another parent",
      entries: [chainedUser("u1", "p", "first"), chainedUser("u2", "q", "second", "2026-10-10T08:00:05.000Z")],
      expected: [["user", "first"], ["user", "second"]],
    },
    {
      name: "sees the cancelled prompt whether it was written as a string or as blocks",
      entries: [
        chainedUser("u1", "p", "string draft"), chainedUser("u2", "p", [cText("block resend")], "2026-10-10T08:00:03.000Z"), chainedAsst("answer", "2026-10-10T08:00:04.000Z"),
        chainedUser("u3", "a", [cText("block draft")], "2026-10-10T08:01:00.000Z"), chainedUser("u4", "a", "string resend", "2026-10-10T08:01:03.000Z"), chainedAsst("another", "2026-10-10T08:01:05.000Z"),
      ],
      expected: [["user", "block resend"], ["assistant", "answer"], ["user", "string resend"], ["assistant", "another"]],
    },
  ])("$name", ({ entries, expected }) => {
    expect(parseClaudeTranscript(jsonl(...entries)).map((t) => [t.role, t.parts[0]])).toEqual(expected.map(([role, text]) => [role, { kind: "text", text }]));
  });

  it("hides the cancelled prompt on the live page too once its re-send arrives", () => {
    withTranscriptDir("herdr-resend-page-", (_dir, path) => {
      const write = (...entries: unknown[]) => appendFileSync(path, jsonlNl(...entries));
      write(chainedUser("u0", "p0", "first ask"), chainedAsst("first answer"),
        chainedUser("a35be47b", "p1", "apple 2-87", "2026-10-10T08:01:00.000Z"),
        { type: "attachment", attachment: { type: "file-history-snapshot" } }, { type: "last-prompt" });
      expect(turnTexts(claudePage(path).turns)).toEqual(["first ask", "first answer", "apple 2-87"]);
      write(chainedUser("7477aa61", "p1", "cherry 2", "2026-10-10T08:01:04.000Z"), chainedAsst("Cherry.", "2026-10-10T08:01:06.000Z"));
      const warm = claudePage(path);
      expect(turnTexts(warm.turns)).toEqual(["first ask", "first answer", "cherry 2", "Cherry."]);
      forgetTranscriptState();
      expect(claudePage(path).turns).toEqual(warm.turns);
      write(chainedUser("u9", "p9", "next ask", "2026-10-10T08:02:00.000Z"));
      expect(turnTexts(claudePage(path).turns)).toEqual(["first ask", "first answer", "cherry 2", "Cherry.", "next ask"]);
    });
  });

  describe("a rewound Claude conversation", () => {
    // Claude Code 2.1.304, recorded: apple and banana answered, /rewind to before apple, Restore conversation, then "cherry" sent.
    const recorded = readFileSync(new URL("./fixtures/claude-rewind-2.1.304-fork.jsonl", import.meta.url), "utf8");
    const tmp = tempTracker("herdr-rewind-");
    afterEach(() => { tmp.cleanup(); forgetTranscriptState(); });
    const withFile = (content: string) => { const p = join(tmp.make(), "session.jsonl"); writeFileSync(p, content); return p; };
    const recLines = recorded.split("\n").filter(Boolean);
    const parsedEntries = recLines.map((line) => JSON.parse(line) as { type?: string; uuid?: string; parentUuid?: string | null; message?: { content?: unknown } });
    const forkIdx = recLines.findIndex((line) => line.includes('"content":"cherry"'));
    const appleAnswerUuid = parsedEntries.find((e) => e.type === "assistant")!.uuid!;
    const base = { isSidechain: false, userType: "external", cwd: "/p", sessionId: "s", version: "2.1.304", gitBranch: "", timestamp: "2026-10-20T10:00:00.000Z" };
    const recUser = (uuid: string, parentUuid: string | null, content: string) => cUser(content, { ...base, parentUuid, uuid });
    const recAsst = (uuid: string, parentUuid: string, text: string, extra?: Record<string, unknown>) =>
      cAsst(cText(text), { stop_reason: "end_turn" }, { ...base, timestamp: "2026-10-20T10:00:01.000Z", parentUuid, uuid, ...extra });

    it("hides the turns a restore left behind once the next prompt forks", () => {
      expect(promptTexts(claudePage(withFile(recorded)).turns)).toEqual(["cherry"]);
    });

    it("follows the fork on the live page, and a cold read agrees", () => {
      const path = withFile(jsonlNl(...recLines.slice(0, forkIdx)));
      expect(promptTexts(claudePage(path).turns)).toEqual(["apple", "banana"]);
      appendFileSync(path, jsonlNl(...recLines.slice(forkIdx)));
      const warm = claudePage(path);
      expect(promptTexts(warm.turns)).toEqual(["cherry"]);
      forgetTranscriptState();
      expect(claudePage(path).turns).toEqual(warm.turns);
    });

    it.each([16, 900 * 1024])("hides the turns a restore left behind when the next prompt is only a picture of %i bytes", (size) => {
      const path = join(tmp.make(), "session.jsonl");
      const picture = pngImg(size);
      const write = (from: number, to: number) => appendFileSync(path, jsonlNl(
        ...parsedEntries.slice(from, to).map((e) => (e.message?.content === "cherry" ? { ...e, message: { ...e.message, content: [picture] } } : e)),
      ));
      write(0, forkIdx);
      expect(promptTexts(claudePage(path).turns)).toEqual(["apple", "banana"]);
      write(forkIdx, parsedEntries.length);
      const warm = claudePage(path).turns;
      expect(promptTexts(warm)).toEqual([]);
      expect(warm[0]?.parts.map((part) => part.kind)).toEqual(["image"]);
      forgetTranscriptState();
      expect(claudePage(path).turns).toEqual(warm);
    });

    it("hides the turns a restore left behind when a screenshot prompt crosses a cold read's window", () => {
      const rows = [jsonl(cUser("apple", { uuid: uuidOf(0), parentUuid: null }))];
      let size = rows[0]!.length + 1, n = 1;
      for (; size < TRANSCRIPT_WINDOW_BYTES - 512 * 1024; n++) {
        rows.push(jsonl(cAsst(cText("x".repeat(200_000)), undefined, { uuid: uuidOf(n), parentUuid: uuidOf(n - 1) })));
        size += rows.at(-1)!.length + 1;
      }
      rows.push(jsonl(cUser("banana", { uuid: uuidOf(800), parentUuid: uuidOf(n - 1) })), jsonl(cAsst(cText("banana answered"), { stop_reason: "end_turn" }, { uuid: uuidOf(801), parentUuid: uuidOf(800) })));
      size += rows.at(-2)!.length + rows.at(-1)!.length + 2;
      rows.push(jsonl(cUser([pngImg(2 * 1024 * 1024)], { uuid: uuidOf(900), parentUuid: null })));
      expect(size + rows.at(-1)!.length).toBeGreaterThan(TRANSCRIPT_WINDOW_BYTES);
      rows.push(jsonl(cAsst(cText("cherry answered"), { stop_reason: "end_turn" }, { uuid: uuidOf(901), parentUuid: uuidOf(900) })));
      const path = withFile(`${rows.join("\n")}\n`);
      forgetTranscriptState();
      const turns = claudePage(path).turns;
      expect(promptTexts(turns)).toEqual([]);
      expect(turns.map((turn) => turn.parts.map((part) => (part.kind === "text" ? part.text : part.kind)))).toEqual([["image"], ["cherry answered"]]);
    });

    it("keeps the turns before a message rewound to in the middle", () => {
      const path = withFile(jsonlNl(...parsedEntries.map((e) => (e.message?.content === "cherry" ? { ...e, parentUuid: appleAnswerUuid } : e))));
      expect(promptTexts(claudePage(path).turns)).toEqual(["apple", "cherry"]);
    });

    it("a slash command's echo off the chain hides nothing when the conversation goes on from elsewhere", () => {
      const path = withFile(jsonlNl(
        recUser("q1", null, "q1"), recAsst("a1", "q1", "Alpha answered."),
        cSys("local_command", "<command-name>/context</command-name>\n            <command-message>context</command-message>\n            <command-args></command-args>", { ...base, parentUuid: "q1", level: "info", uuid: "echo" }),
        cSys("local_command", "<local-command-stdout>Context Usage</local-command-stdout>", { ...base, parentUuid: "echo", level: "info", uuid: "stdout" }),
        recUser("q2", "a1", "q2"), recAsst("a2", "q2", "Beta answered."),
      ));
      const turns = claudePage(path).turns;
      expect(promptTexts(turns)).toEqual(["q1", "q2"]);
      expect(turnTexts(turns.filter((t) => t.role === "assistant"))).toEqual(["Alpha answered.", "Beta answered."]);
    });

    it("follows a terminal restore continued through a slash command and an API error", () => {
      const path = withFile(jsonlNl(...recLines.slice(0, forkIdx)));
      expect(promptTexts(claudePage(path).turns)).toEqual(["apple", "banana"]);
      appendFileSync(path, jsonlNl(
        cSys("local_command", "<command-name>/context</command-name>", { ...base, parentUuid: appleAnswerUuid, uuid: "echo" }),
        cSys("local_command", "<local-command-stdout>Context Usage</local-command-stdout>", { ...base, parentUuid: "echo", uuid: "stdout" }),
        recUser("cherry", "stdout", "cherry"),
        cAsst(cText("Invalid API key"), { stop_reason: "stop_sequence" }, { ...base, parentUuid: "cherry", isApiErrorMessage: true, uuid: "refused" }),
      ));
      const warm = claudePage(path);
      expect(promptTexts(warm.turns)).toEqual(["apple", "cherry"]);
      forgetTranscriptState();
      expect(claudePage(path).turns).toEqual(warm.turns);
    });

    it("a record off the chain that opens no turn hides nothing", () => {
      const path = withFile(recorded);
      const first = claudePage(path);
      appendFileSync(path, jsonlNl(cSys("informational", "x", { parentUuid: null, isSidechain: false, uuid: "not-on-the-chain" })));
      expect(promptTexts(claudePage(path).turns)).toEqual(promptTexts(first.turns));
    });

    it("a send cancelled before any reply and sent again moves no history", () => {
      const path = withFile(jsonlNl(recUser("u1", null, "first"), recAsst("a1", "u1", "one"), recUser("u2", "a1", "cancelled"), { type: "last-prompt" }));
      const shown = claudePage(path);
      appendFileSync(path, jsonlNl(recUser("u3", "a1", "re-sent"), recAsst("a3", "u3", "two")));
      const after = claudePage(path);
      expect(after.history_id).toBe(shown.history_id);
      expect(promptTexts(after.turns)).toEqual(["first", "re-sent"]);
    });
  });

  describe("subagent notifications", () => {
    const tmp = tempTracker("herdr-subagent-page-");
    afterEach(() => { tmp.cleanup(); forgetTranscriptState(); });
    const block = (summary: string, extra = "<result>found two issues</result>") =>
      `<task-notification>\n<task-id>a1</task-id>\n<tool-use-id>toolu_1</tool-use-id>\n<status>completed</status>\n<summary>${summary}</summary>\n${extra}\n</task-notification>`;
    const carriers = (content: string, timestamp = "2026-10-05T00:01:00.000Z") => [
      { type: "queue-operation", operation: "enqueue", timestamp, content },
      cUser(content, { timestamp }),
      cQueued(content, { commandMode: "task-notification" }, { timestamp }),
    ];
    const read = (entries: unknown[], subagents?: Parameters<typeof parseClaudeTranscript>[2]) =>
      parseClaudeTranscript(jsonl(...entries), MAX_TURNS, subagents);
    const start = cUser("review it", { timestamp: "2026-10-05T00:00:00.000Z" });
    const taskCards = (turns: ConversationTurn[]) => turns.flatMap((turn) => turn.parts).filter((part) => part.kind === "task_result");

    it("deduplicates across settled/live boundaries without suppressing resumed completions or later pages", () => {
      const path = join(tmp.make(), "s1.jsonl");
      const write = (...entries: unknown[]) => appendFileSync(path, jsonlNl(...entries));
      const prompt = (n: number) => cUser(`prompt ${n}`, { timestamp: "2026-10-05T00:00:00.000Z" });
      const notices = carriers(block('Agent "Review" finished'));
      write(prompt(1), notices[0], prompt(2), notices[1]);
      expect(taskCards(claudePage(path).turns)).toHaveLength(1);
      write(notices[2]);
      expect(taskCards(claudePage(path).turns)).toHaveLength(1);
      write(prompt(3));
      const warm = claudePage(path);
      forgetTranscriptState();
      expect(claudePage(path).turns).toEqual(warm.turns);
      write(...carriers(block('Agent "Review" finished').replace("toolu_1", "toolu_2"), "2026-10-05T00:02:00.000Z"));
      expect(taskCards(claudePage(path).turns)).toHaveLength(2);
      write(cAsst(cText("answer")));
      expect(taskCards(claudePage(path).turns)).toHaveLength(2);
      for (let n = 4; n < MAX_TURNS + 4; n++) write(prompt(n));
      write(notices[1]);
      const newest = claudePage(path);
      expect(taskCards(newest.turns)).toHaveLength(1);
      const older = claudePage(path, { before: newest.cursor! });
      forgetTranscriptState();
      expect(claudePage(path).turns).toEqual(newest.turns);
      expect(claudePage(path, { before: newest.cursor! }).turns).toEqual(older.turns);
    });

    it("draws a queue-only completion before the active turn, but not its removal", () => {
      const content = block('Agent "Review the parser" finished');
      const turn = cAsst(cToolUse("toolu_1", "Agent"), { stop_reason: "tool_use" }, { timestamp: "2026-10-05T00:00:01.000Z" });
      const queued = { type: "queue-operation", operation: "enqueue", timestamp: "2026-10-05T00:01:00.000Z", content };
      const turns = read([start, turn, queued]);
      expect(turns.map((entry) => entry.parts.map((part) => part.kind).join())).toEqual(["text", "task_result", "tool"]);
      expect(turns[1]?.parts[0]).toMatchObject({ kind: "task_result", tasks: [{ id: "a1", status: "completed", result: "found two issues" }] });
      expect(taskCards(read([start, turn, { ...queued, operation: "remove" }]))).toEqual([]);
    });

    it("skips garbled lines and incomplete notification envelopes without a success card", () => {
      const content = block('Agent "Review the parser" finished').replace("</task-notification>", "");
      expect(parseClaudeTranscript(`null\n42\n{garbled\n${jsonl(start, cUser(content))}\n{"type":`)).toEqual(read([start]));
    });

    it("becomes one task_result however many records carry it, and starts a turn of its own", () => {
      const turns = read([
        start,
        cAsst(cText("started a reviewer"), undefined, { timestamp: "2026-10-05T00:00:01.000Z" }),
        ...carriers(block('Agent "Review the parser" finished')),
        cAsst(cText("it found two"), undefined, { timestamp: "2026-10-05T00:01:02.000Z" }),
      ], { subagents: new Map([["a1", { title: "Review parser fix", agent: "reviewer" }]]) });
      expect(turns.map((turn) => turn.role)).toEqual(["user", "assistant", "user", "assistant"]);
      expect(turns[2]).toEqual({ role: "user", ts: "2026-10-05T00:01:00.000Z", parts: [{ kind: "task_result", tasks: [{
        id: "a1", title: "Review parser fix", agent: "reviewer", model: null, status: "completed",
        duration_ms: null, turns: null, tool_calls: null, tokens: null, result: "found two issues",
      }] }] });
    });

    it("draws a notice that shares an entry with a tool's result once, before the turn still at work", () => {
      const notice = block('Agent "Review the parser" finished');
      const entries = [
        start,
        cAsst(cToolUse("toolu_9", "Bash", { command: "ls" }), undefined, { timestamp: "2026-10-05T00:00:01.000Z" }),
        cUser([cToolRes("toolu_9", "a.ts"), cText(notice)], { timestamp: "2026-10-05T00:01:00.000Z" }),
        cAsst(cText("finished"), { stop_reason: "end_turn" }, { timestamp: "2026-10-05T00:01:01.000Z" }),
      ];
      for (const turns of [read(entries), read([...entries, ...carriers(notice)])]) {
        expect(turns.map((turn) => turn.parts.map((part) => part.kind).join())).toEqual(["text", "task_result", "tool,text"]);
        const tool = turns[2]?.parts[0];
        expect(tool?.kind === "tool" ? tool.output : tool).toBe("a.ts");
      }
    });

    it("takes a page's card from the subagent's meta file alone, so it reads the same however the subagent's transcript has grown", () => {
      const root = tmp.make(), path = join(root, "s1.jsonl"), work = join(root, "s1", "subagents", "agent-a1.jsonl");
      writeFiles(root, {
        "s1/subagents/agent-a1.meta.json": JSON.stringify({ agentType: "reviewer", description: "Review parser fix", toolUseId: "toolu_1", requestShape: "background" }),
        "s1/subagents/agent-a1.jsonl": jsonlNl(cAsst([], { id: "m1" }, { timestamp: "2026-10-05T00:00:20.000Z" })),
        "s1.jsonl": jsonlNl(start, ...carriers(block('Agent "Review the parser" finished'))),
      });
      const card = () => { forgetTranscriptState(); return taskCards(claudePage(path).turns)[0]; };
      const before = card();
      expect(before?.tasks[0]).toMatchObject({ title: "Review parser fix", agent: "reviewer", turns: null, tokens: null, duration_ms: null });
      appendFileSync(work, jsonlNl(cAsst([], { id: "m2" }, { timestamp: "2026-10-05T00:09:00.000Z" })));
      expect(card()).toEqual(before);
    });

    it("reads no file for an id that a tool's output quoted with the tag", () => {
      const root = tmp.make(), path = join(root, "s1.jsonl");
      const quoted = block('Agent "Hostile" finished').replace("<task-id>a1", "<task-id>x/../../secret");
      writeFiles(root, {
        "s1/subagents/.keep": "",
        "secret.meta.json": JSON.stringify({ description: "SECRET", agentType: "x" }),
        "s1.jsonl": jsonlNl(start, cUser([cToolRes("t", quoted)], { timestamp: "2026-10-05T00:00:30.000Z" }), ...carriers(block('Agent "Real" finished'))),
      });
      const cards = taskCards(claudePage(path).turns);
      expect(JSON.stringify(cards)).not.toContain("SECRET");
      expect(cards).toHaveLength(1);
    });

    it("falls back to the summary's name and leaves out what no file told", () => {
      const turns = read(carriers(block('Agent "Security review" finished')));
      expect(turns).toHaveLength(1);
      expect(turns[0]?.parts).toEqual([{ kind: "task_result", tasks: [{ id: "a1", title: "Security review", agent: null, model: null, status: "completed", duration_ms: null, turns: null, tool_calls: null, tokens: null, result: "found two issues" }] }]);
    });

    it("counts a resumed agent's next notification, which carries another tool-use id", () => {
      const again = block('Agent "Review" finished').replace("toolu_1", "toolu_2");
      const turns = read([...carriers(block('Agent "Review" finished')), ...carriers(again, "2026-10-05T00:05:00.000Z")]);
      expect(turns.map((turn) => turn.ts)).toEqual(["2026-10-05T00:01:00.000Z", "2026-10-05T00:05:00.000Z"]);
    });

    it("cuts a long answer at the same limit as OmO's", () => {
      const part = read(carriers(block('Agent "Long" finished', `<result>${"x".repeat(16_001)}</result>`)))[0]?.parts[0];
      expect(part?.kind === "task_result" ? [part.tasks[0]?.result.length, part.tasks[0]?.result_cut] : part).toEqual([16_000, true]);
    });

    it("keeps a failed or stopped agent's status and hides a background command's notice", () => {
      const stopped = block('Agent "Cleanup" was stopped by Claude', "").replace("<status>completed", "<status>killed");
      const turns = read([...carriers(stopped), ...carriers(block('Background command "sleep 5" completed (exit code 0)', ""), "2026-10-05T00:02:00.000Z")]);
      expect(turns).toHaveLength(1);
      expect(turns[0]?.parts[0]).toMatchObject({ kind: "task_result", tasks: [{ title: "Cleanup", status: "cancelled", result: "" }] });
    });
  });

  it("preserves array user text, including mixed tool results, without exposing bookkeeping", () => {
    const turns = parseClaudeTranscript(jsonl(
      cAsst(cToolUse("t", "Read")),
      cUser([null, cToolRes("t", "result"), cText("Actual request")]),
      cUser([cText("<command-name>/clear</command-name>")]),
      cUser("internal reminder", { isMeta: true }),
      cUser("compacted context", { isCompactSummary: true }),
      null,
    ));
    expect(turns).toHaveLength(3);
    expect(turns[0]?.parts[0]).toMatchObject({ kind: "tool", output: "result" });
    expect(turns[1]?.parts).toEqual([{ kind: "text", text: "Actual request" }]);
    expect(turns[2]?.parts).toEqual([{ kind: "compact", text: "compacted context" }]);
  });
});

const ompLines = jsonl(
  { type: "title", v: 1, title: "프로젝트 불편사항 패치" },
  oSession("01a0bdf7-b9e3-72bb-bad1-671dde7082f8"),
  oMsg("user", [cText("주소좀 줘봐")], { timestamp: "2026-09-20T08:39:00.000Z" }, { attribution: "user" }),
  oAsst([
    { type: "thinking", text: "internal reasoning stays private" },
    { type: "thinking", thinking: "alternate thinking field" },
    oToolCall("call_1", "bash", { command: "ss -tlnp", i: "Checking ports" }, { intent: "Checking ports" }),
  ], "2026-09-20T08:39:02.000Z"),
  oToolRes("call_1", "LISTEN 0 512 100.123.228.51:7317", { toolName: "bash", isError: false }, { timestamp: "2026-09-20T08:39:03.000Z" }),
  oAsst(cText("http://100.123.228.51:7317"), "2026-09-20T08:39:05.000Z"),
  oUser([{ type: "image", blob: "..." }], "2026-09-20T08:40:00.000Z"),
);

describe("parseOmpTranscript", () => {
  it("builds user and merged assistant turns with folded tool results", () => {
    expect(parseOmpTranscript(ompLines)).toEqual([
      { role: "user", ts: "2026-09-20T08:39:00.000Z", parts: [{ kind: "text", text: "주소좀 줘봐" }] },
      { role: "assistant", ts: "2026-09-20T08:39:02.000Z", end_ts: "2026-09-20T08:39:05.000Z", parts: [
        { kind: "thinking", text: "internal reasoning stays private" },
        { kind: "thinking", text: "alternate thinking field" },
        { kind: "tool", name: "bash", summary: "Checking ports", input: expect.stringContaining("ss -tlnp"), output: "LISTEN 0 512 100.123.228.51:7317" },
        { kind: "text", text: "http://100.123.228.51:7317" },
      ] },
    ]);
  });

  it("keeps thinking parts while ignoring title/session headers", () => {
    const rendered = JSON.stringify(parseOmpTranscript(ompLines));
    expect(rendered).toContain('"kind":"thinking","text":"internal reasoning stays private"');
    expect(rendered).toContain('"kind":"thinking","text":"alternate thinking field"');
    expect(rendered).not.toContain("프로젝트 불편사항 패치");
  });

  it("skips an image-only user part instead of an empty turn", () => {
    expect(parseOmpTranscript(ompLines).filter((turn) => turn.role === "user")).toHaveLength(1);
  });

  it("falls back to the first interesting argument when a toolCall has no intent", () => {
    const tool = toolParts(parseOmpTranscript(jsonl(oAsst(oToolCall("c", "read", { file_path: "/tmp/x" })))))[0];
    expect(tool?.summary ?? "").toBe("/tmp/x");
  });

  it("survives a torn tail line while omp is mid-append", () => {
    expect(parseOmpTranscript(`${ompLines}\n{"type":"mess`).length).toBe(2);
  });

  it("trims a huge tool result and caps the turn list", () => {
    const tool = toolParts(parseOmpTranscript(jsonl(oAsst(oToolCall("t", "bash", { command: "cat /etc/big" })), oToolRes("t", "x".repeat(10_000)))))[0];
    expect(tool ? tool.output.length : 0).toBeLessThanOrEqual(4100);
    expect(parseOmpTranscript(jsonl(...Array.from({ length: MAX_TURNS + 50 }, (_, i) => oUser(`m${i}`)))).length).toBe(MAX_TURNS);
  });
});

describe("omo transcript resolution", () => {
  it("recognizes omo from a pane's foreground processes, not from herdr's label", () => {
    for (const argv of [
      ["node", "/home/u/.nvm/versions/node/v24.18.0/bin/omo"],
      ["bun", "/home/u/lib/node_modules/omo-ai/bin/omo.js"],
      ["bun", "/home/u/lib/node_modules/omo-ai/node_modules/@code-yeongyu/senpi/dist/bundle/cli.js", "--extension", "/home/u/lib/node_modules/omo-ai/plugin"],
      ["/home/u/lib/node_modules/omo-ai/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude", "--output-format", "stream-json"],
    ]) expect(isOmoProcess(argv)).toBeTrue();
    for (const argv of [
      ["/home/u/.local/bin/claude"], ["omp"], ["node", "/home/u/omo-tools/watch.js"],
      ["printf", "%s\\n", "/home/u/.local/bin:/home/u/lib/node_modules/omo-ai/node_modules/.bin:/usr/bin"],
      ["printf", "%s\\n", "/usr/bin:/home/u/.nvm/versions/node/v24.18.0/bin/omo"],
    ]) expect(isOmoProcess(argv)).toBeFalse();
  });
});

describe("omp session store", () => {
  it("accepts the path herdr reports only inside the user's own store", () => {
    const home = "/home/u", store = "/home/u/.omp/agent/sessions";
    expect(ompSessionStore(`${store}/project/session.jsonl`, home)).toBe(store);
    for (const bad of [`${store}-evil/project/session.jsonl`, `${store}/../../../../etc/session.jsonl`, `${store}/project/notes.txt`, ".omp/agent/sessions/project/session.jsonl", undefined]) {
      expect(ompSessionStore(bad, home)).toBeNull();
    }
  });

  it("accepts an `omp --profile` store, and only its sessions directory", () => {
    const home = "/home/u", profiles = "/home/u/.omp/profiles", store = `${profiles}/personal/agent/sessions`;
    for (const good of [`${store}/-project/session.jsonl`, `${store}/session.jsonl`]) expect(ompSessionStore(good, home)).toBe(store);
    for (const bad of [
      `${profiles}/personal/agent/session.jsonl`, `${profiles}/personal/agent/logs/x/session.jsonl`,
      `${profiles}/personal/session.jsonl`, `${profiles}/session.jsonl`,
      `${profiles}/../agent/sessions-evil/x/session.jsonl`, `${profiles}/personal/agent/sessions/../../../../../etc/session.jsonl`,
      `${profiles}-evil/personal/agent/sessions/x/session.jsonl`,
    ]) expect(ompSessionStore(bad, home)).toBeNull();
  });

  it("accepts a Windows PC's native path, and refuses the same ways out", () => {
    const home = "C:\\Users\\u", store = "C:\\Users\\u\\.omp\\agent\\sessions";
    const session = `${store}\\project\\session.jsonl`;
    expect(ompSessionStore(session, home, win32)).toBe(store);
    expect(ompSessionStore(session.replaceAll("\\", "/"), home, win32)).toBe(store);
    const profile = "C:\\Users\\u\\.omp\\profiles\\work\\agent\\sessions";
    expect(ompSessionStore(`${profile}\\project\\session.jsonl`, home, win32)).toBe(profile);
    for (const bad of [
      `${store}-evil\\project\\session.jsonl`, `${store}\\..\\sessions-evil\\session.jsonl`,
      `${store}\\project\\..\\..\\..\\..\\session.jsonl`, `D:${session.slice(2)}`,
      `\\\\server\\share\\.omp\\agent\\sessions\\session.jsonl`, `${store}\\project\\notes.txt`,
      `C:\\Users\\u\\.omp\\profiles\\work\\session.jsonl`,
    ]) expect(ompSessionStore(bad, home, win32)).toBeNull();
  });
});

describe("gjc sessions", () => {
  const tmp = tempTracker("herdr-gjc-");
  afterEach(() => { tmp.cleanup(); forgetTranscriptState(); });

  it("does not infer a session from cwd, even if there is only one file", async () => {
    const home = tmp.make();
    const rel = ".gjc/agent/sessions/v2-abc";
    writeFiles(home, {
      [`${rel}/only.jsonl`]: jsonlNl({ type: "session", version: 5, cwd: "/home/u/project" }),
      [`${rel}/.gjc-managed-session-scope.v2.json`]: JSON.stringify({ canonicalPath: "/home/u/project" }),
    });
    const mtime = new Date("2026-09-20T00:00:00.000Z");
    utimesSync(join(home, rel, "only.jsonl"), mtime, mtime);
    await expect(gjcTranscriptPath("w9999:p9999", "/home/u/project", home)).rejects.toThrow(ConversationUnavailable);
  });

  it("carries each tool call's own id, so a rewind that calls the same tool again is no continuation", () => {
    const path = join(tmp.make("herdr-gjc-ids-"), "session.jsonl");
    const read = (id: string, at: string, file: string, text: string[] = []) =>
      oAsst([...text.map(cText), oToolCall(id, "read", { path: file })], at, { stopReason: "toolUse" });
    const opening = [oUser("Read the files.", "2026-10-25T00:00:00.000Z"), read("c1", "2026-10-25T00:00:01.000Z", "src/alpha.ts", ["Reading."])];
    const page = (records: unknown[]) => { writeFileSync(path, jsonlNl(...records)); forgetTranscriptState(); return transcriptPage("gjc-transcript", path); };
    const shown = page([...opening, read("c2", "2026-10-25T00:00:02.000Z", "src/beta.ts")]);
    expect(shown.turns.at(-1)!.parts.flatMap((part) => (part.kind === "tool" ? [part.call_id] : []))).toEqual(["c1", "c2"]);
    expect(continuesHistory(shown, page([...opening, read("c2", "2026-10-25T00:00:02.000Z", "src/beta.ts")]))).toBe(true);
    expect(continuesHistory(shown, page([...opening, read("c3", "2026-10-25T00:00:05.000Z", "src/beta.ts")]))).toBe(false);
  });

  const failure = (at: string, errorMessage: string) => oAsst([], at, { stopReason: "error", errorMessage });
  const ircSet = (attributed: boolean) => [
    ["irc:incoming", "[IRC `0-WindowsPaths` → you]\n\nMy bash is restricted...", { observationId: "incoming-1", from: "0-WindowsPaths", message: "My bash is restricted..." }],
    ["irc:autoreply", "[IRC you → `0-WindowsPaths` (auto)]\n\nI will handle it.", { observationId: "reply-1", to: "0-WindowsPaths", reply: "I will handle it." }],
    ["irc:relay", "[IRC `you` → `0-WindowsPaths`]\n\nI will handle it.", { observationId: "relay-1", from: "you", to: "0-WindowsPaths", body: "I will handle it.", kind: "reply" }],
  ].map(([customType, content, details]) => oCustomMsg(customType as string, content, {
    display: true, ...(attributed ? { details, attribution: "agent", timestamp: "2026-10-01T00:00:01.000Z" } : {}),
  }));

  const ircQuote = "[IRC `0-WindowsPaths` → you]\n\nA quoted example, not an internal delivery.";
  const literalAnswer = "[Answer to question sample]\nKeep this heading", headerAnswer = "[Answer to question sample]\n";

  it.each<{ name: string; entries: unknown[]; expected: ConversationTurn["parts"][] }>([
    {
      name: "shows a failed request's error instead of an empty answer",
      entries: [oUser("hi", "2026-09-25T00:00:00.000Z"), failure("2026-09-25T00:00:01.000Z", "401 Authentication Failed")],
      expected: [[{ kind: "text", text: "hi" }], [{ kind: "text", text: "Error: 401 Authentication Failed", failed: true }]],
    },
    {
      name: "keeps each failed request apart from the attempt that followed it in the same turn",
      entries: [
        oUser("hi", "2026-09-25T00:00:00.000Z"), failure("2026-09-25T00:00:01.000Z", "503 overloaded"),
        failure("2026-09-25T00:00:05.000Z", "Connection error."), oAsst(cText("hello"), "2026-09-25T00:00:09.000Z", { stopReason: "stop" }),
      ],
      expected: [[{ kind: "text", text: "hi" }], [
        { kind: "text", text: "Error: 503 overloaded", failed: true },
        { kind: "text", text: "Error: Connection error.", failed: true },
        { kind: "text", text: "hello", phase: "final_answer" },
      ]],
    },
    {
      name: "hides IRC deliveries a gjc build older than their attribution wrote (#1541)",
      entries: [oUser("coordinate with the other pane", "2026-10-01T00:00:00.000Z"), ...ircSet(false), oAsst(cText("Done."), "2026-10-01T00:00:02.000Z")],
      expected: [[{ kind: "text", text: "coordinate with the other pane" }], [{ kind: "text", text: "Done." }]],
    },
    {
      name: "preserves literal [Answer to question ...] text when the shared parser has no OmO ask context",
      entries: [literalAnswer, headerAnswer, [cText("[Answer to question sample]"), cText("Keep this heading")]].map((c) => oMsg("user", c, { timestamp: "2026-10-01T00:00:00.000Z" })),
      expected: [[{ kind: "text", text: literalAnswer }], [{ kind: "text", text: headerAnswer }], [{ kind: "text", text: literalAnswer }]],
    },
    {
      name: "keeps user-attributed IRC records and ordinary notices whose text quotes IRC",
      entries: [oCustomMsg("irc:incoming", ircQuote, { attribution: "user", display: true }), oCustomMsg("async-result", ircQuote, { attribution: "agent", display: true })],
      expected: [[{ kind: "notice", text: ircQuote, source: "irc:incoming" }], [{ kind: "notice", text: ircQuote, source: "async-result" }]],
    },
    {
      name: "says which kind of notice the runtime delivered, and nothing where the runtime named none",
      entries: [
        oCustomMsg("omo-model-profile:unavailable", "Model profile unavailable\nFalling back to the default.", { display: true, timestamp: "2026-10-01T00:00:00.000Z" }),
        { type: "custom_message", display: true, timestamp: "2026-10-01T00:00:00.000Z", content: "<system-notice>unnamed</system-notice>" },
      ],
      expected: [
        [{ kind: "notice", text: "Model profile unavailable\nFalling back to the default.", source: "omo-model-profile:unavailable" }],
        [{ kind: "notice", text: "unnamed" }],
      ],
    },
  ])("$name", ({ entries, expected }) => {
    expect(parseOmpTranscript(jsonl(...entries)).map((turn) => turn.parts)).toEqual(expected);
  });

  it("carries the token counts a compaction record states, and none it does not", () => {
    const card = (extra: Record<string, unknown>) => parseOmpTranscript(jsonl({
      type: "compaction", id: "c1", parentId: "u1", timestamp: "2026-09-25T00:00:02.000Z", summary: "folded", firstKeptEntryId: "u1", ...extra,
    })).at(-1)?.parts;
    expect(card({ tokensBefore: 761969, details: { schema: "senpi.compaction.summary.v1", tokenEstimate: 736131, structuralYield: { savedTokens: 493241, savingsRatio: 0.65, tokensBefore: 761969 }, origin: "core-route" }, fromHook: true }))
      .toEqual([{ kind: "compact", text: "folded", tokens_before: 761969, tokens_saved: 493241 }]);
    expect(card({ tokensBefore: 0, tokensAfter: 7189, method: "handoff" })).toEqual([{ kind: "compact", text: "folded", tokens_after: 7189 }]);
    expect(card({ tokensBefore: "many", details: { structuralYield: { savedTokens: -3 } } })).toEqual([{ kind: "compact", text: "folded" }]);
  });

  it("hides agent-attributed IRC deliveries without hiding quoted user text or adding a page boundary", () => {
    const quoted = "I saw these messages in the transcript:\n[IRC `0-WindowsPaths` → you]\nMy bash is restricted...\n[IRC you → `0-WindowsPaths` (auto)]";
    const path = join(tmp.make("herdr-gjc-irc-"), "session.jsonl");
    writeFileSync(path, jsonlNl(oUser(quoted, "2026-10-01T00:00:00.000Z"), ...ircSet(true), oAsst(cText("I will handle it."), "2026-10-01T00:00:02.000Z")));
    expect(transcriptPage("gjc-transcript", path).turns).toEqual([
      { role: "user", ts: "2026-10-01T00:00:00.000Z", parts: [{ kind: "text", text: quoted }] },
      { role: "assistant", ts: "2026-10-01T00:00:02.000Z", end_ts: "2026-10-01T00:00:02.000Z", parts: [{ kind: "text", text: "I will handle it." }] },
    ]);
  });

  it("ends a turn at a background result gjc delivers, so the answer before it stays the answer", () => {
    const text = jsonl(
      oUser("run it in the background", "2026-10-01T00:00:00.000Z"),
      oAsst(cText("Started; here is the summary."), "2026-10-01T00:00:01.000Z"),
      oCustomMsg("async-result", "<system-notice>\nBackground job bg_1 has completed.\nPASS all\n</system-notice>", { display: true, timestamp: "2026-10-01T00:05:00.000Z" }),
      oAsst(cText("CI is green."), "2026-10-01T00:05:02.000Z"),
      oCustomMsg("async-result", "<system-notice>hidden</system-notice>", { display: false, timestamp: "2026-10-01T00:06:00.000Z" }),
      oCustom("workflow-intent-diff", { data: { route: "direct" } }),
      oAsst(cText("Still green."), "2026-10-01T00:06:01.000Z"),
    );
    expect(parseOmpTranscript(text)).toEqual([
      { role: "user", ts: "2026-10-01T00:00:00.000Z", parts: [{ kind: "text", text: "run it in the background" }] },
      { role: "assistant", ts: "2026-10-01T00:00:01.000Z", end_ts: "2026-10-01T00:00:01.000Z", parts: [{ kind: "text", text: "Started; here is the summary." }] },
      { role: "user", ts: "2026-10-01T00:05:00.000Z", parts: [{ kind: "notice", text: "Background job bg_1 has completed.\nPASS all", source: "async-result" }] },
      { role: "assistant", ts: "2026-10-01T00:05:02.000Z", end_ts: "2026-10-01T00:06:01.000Z", parts: [{ kind: "text", text: "CI is green." }, { kind: "text", text: "Still green." }] },
    ]);
  });

  it("ends a turn at an answer that stopped, so a hidden wake-up's work does not fold that answer away", () => {
    // omo 5.x: a monitor notification (display:false) wakes the agent after its final answer
    const text = jsonl(
      oUser("review #368", "2026-10-05T22:09:00.000Z"),
      oAsst(oToolCall("c1", "read", { path: "a.ts" }), "2026-10-05T22:09:15.000Z", { stopReason: "toolUse" }),
      oToolRes("c1", "ok", undefined, { timestamp: "2026-10-05T22:09:16.000Z" }),
      oAsst([{ type: "thinking", thinking: "done" }, cText("The full review.")], "2026-10-05T22:14:54.000Z", { stopReason: "stop" }),
      oCustomMsg("senpi-monitor:notification", "<system-reminder>READY</system-reminder>", { display: false, timestamp: "2026-10-05T22:14:54.500Z" }),
      oAsst([{ type: "thinking", thinking: "nothing new" }, cText("Nothing new to do.")], "2026-10-05T22:14:58.000Z", { stopReason: "stop" }),
    );
    const turns = parseOmpTranscript(text);
    expect(turns.map((turn) => turn.role)).toEqual(["user", "assistant", "assistant"]);
    expect(turns[1]!.parts.at(-1)).toEqual({ kind: "text", text: "The full review.", phase: "final_answer" });
    expect(turns[2]).toEqual({ role: "assistant", ts: "2026-10-05T22:14:58.000Z", end_ts: "2026-10-05T22:14:58.000Z", parts: [{ kind: "thinking", text: "nothing new" }, { kind: "text", text: "Nothing new to do.", phase: "final_answer" }] });
  });
});

const omoUser = (ts: string, text: string) => jsonl(oUser(text, ts));
const omoSpawn = (ts: string, id: string, input: Record<string, unknown>, details: Record<string, unknown>) => jsonl(
  oAsst(oToolCall(id, "task", { run_in_background: true, ...input }), ts),
  oToolRes(id, "Started task (running).", { toolName: "task", details: { status: "running", mode: "spawn", ...details } }, { timestamp: ts }),
);
const completion = (fields: Record<string, unknown>) => ({ continuation_hint: "Use task_send to continue.", ...fields });
const omoWake = (ts: string, tasks: Record<string, unknown>[]) => jsonl(
  oCustomMsg("omo-senpi:wake", "task completion …", { display: false, timestamp: ts, details: [{ customType: "senpi-task.completion", details: tasks }] }),
);

describe("OmO background task results", () => {
  it("draws the background tasks an OmO wake reports as one card in the user's seat, titled by the call that started them", () => {
    const turns = parseOmpTranscript(jsonl(
      omoUser("2026-10-05T00:00:00.000Z", "look into it"),
      omoSpawn("2026-10-05T00:00:01.000Z", "c1", { description: "record location", task_summary: "Find where task records live", subagent_type: "explore", prompt: "TASK: find" }, { task_id: "st_1", task_summary: "Find where task records live" }),
      omoSpawn("2026-10-05T00:00:02.000Z", "c2", { tasks: [{ task_summary: "Read shots 1-7", prompt: "a" }, { description: "shots 8-14", prompt: "b" }] }, { items: [{ task_id: "st_2", task_summary: "Read shots 1-7" }, { task_id: "st_3" }] }),
      omoWake("2026-10-05T00:01:00.000Z", [
        completion({ task_id: "st_1", name: "st_1", status: "completed", agent_type: "explore", resolved_model: { display: "lab/luna" }, model: "lab/luna-raw", duration_ms: 58_350, run_stats: { turns: 6, tool_calls: 14, total_tokens: 210_304 }, final_response: "**Found** it." }),
        completion({ task_id: "st_2", name: "st_2", status: "error", category: "visual-engineering", model: "lab/kimi", duration_ms: 9087, run_stats: { turns: 0, tool_calls: 0 }, final_response: "Invalid native tool call event order" }),
        completion({ task_id: "st_3", name: "st_3", status: "cancelled", category: "quick" }),
        completion({ task_id: "st_4", name: "named-run", status: "completed", final_response: "x".repeat(16_005) }),
      ]),
      oAsst(cText("The record lives in .omo."), "2026-10-05T00:01:02.000Z"),
    ));
    expect(turns.map((turn) => turn.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(turns[2]).toEqual({ role: "user", ts: "2026-10-05T00:01:00.000Z", parts: [{ kind: "task_result", tasks: [
      { id: "st_1", title: "Find where task records live", agent: "explore", model: "lab/luna", status: "completed", duration_ms: 58_350, turns: 6, tool_calls: 14, tokens: 210_304, result: "**Found** it." },
      { id: "st_2", title: "Read shots 1-7", agent: "visual-engineering", model: "lab/kimi", status: "failed", duration_ms: 9087, turns: 0, tool_calls: 0, tokens: null, result: "Invalid native tool call event order" },
      { id: "st_3", title: "quick", agent: "quick", model: null, status: "cancelled", duration_ms: null, turns: null, tool_calls: null, tokens: null, result: "" },
      { id: "st_4", title: "named-run", agent: null, model: null, status: "completed", duration_ms: null, turns: null, tool_calls: null, tokens: null, result: "x".repeat(16_000), result_cut: true },
    ] }] });
    expect(turns[1]!.parts.map((part) => (part.kind === "tool" ? part.summary : part.kind))).toEqual(["Find where task records live", "Read shots 1-7 · shots 8-14"]);
  });

  it("leaves a wake that reports no task result to the runtime", () => {
    const text = jsonl(
      omoUser("2026-10-05T00:00:00.000Z", "watch the build"),
      oCustomMsg("omo-senpi:wake", "monitor fired", { display: false, timestamp: "2026-10-05T00:01:00.000Z", details: [{ customType: "senpi-monitor:notification", details: [{ line: "READY" }] }] }),
      oCustomMsg("omo-senpi:wake", "empty", { display: false, timestamp: "2026-10-05T00:01:01.000Z", details: [{ customType: "senpi-task.completion", details: [{ name: "no id", status: "completed" }] }] }),
    );
    expect(parseOmpTranscript(text).map((turn) => turn.parts.map((part) => part.kind))).toEqual([["text"]]);
  });

  it("draws a task reported twice in one wake once, as its later report", () => {
    const ended = parseOmpTranscript(jsonl(
      omoUser("2026-10-05T00:00:00.000Z", "go"),
      omoWake("2026-10-05T00:01:00.000Z", [
        completion({ task_id: "st_1", name: "st_1", status: "completed", agent_type: "explore", final_response: "first" }),
        completion({ task_id: "st_2", name: "st_2", status: "completed", agent_type: "explore", final_response: "other" }),
        completion({ task_id: "st_1", name: "st_1", status: "error", agent_type: "explore", final_response: "again" }),
      ]),
    ))[1]?.parts[0];
    expect(ended?.kind === "task_result" ? ended.tasks.map((task) => `${task.id} ${task.status} ${task.result}`) : ended).toEqual(["st_1 failed again", "st_2 completed other"]);
  });
});

describe("OmO goal continuation and waits", () => {
  const continuation = (ts: string, objective: string) => oCustomMsg("goal-continuation",
    `Continue working toward the active thread goal.\n\n<untrusted_objective>\n${objective}\n</untrusted_objective>\n\nUsage so far:\n- Tokens used: 120`,
    { display: false, timestamp: ts, details: { ticketId: "t1" } });
  const turnStart = (ts: string, cause: string) => oCustom("engine-turn-start", { data: { customType: cause }, timestamp: ts });
  const warmup = (ts: string, phase: string, dueAtMs: number) => oCustom("goal-cache-warmup", {
    timestamp: ts,
    data: { phase, goalId: "g1", delayMs: 270_000, dueAtMs, iteration: 1, activeMonitorCount: 3, wakeSources: { "omo-dag": 1, "omo-wake-queue": 4, "senpi-codemode": 0, "senpi-task": 2, "terminal-background-sessions": 1, "terminal-monitors": 3 } },
  });
  const final = (ts: string, text: string) => oAsst(cText(text), ts, { stopReason: "stop" });
  const due = Date.parse("2026-10-05T00:06:30.000Z");

  it("draws a turn OmO started to continue its goal as a notice in the user's seat, with the goal's objective", () => {
    const turns = parseOmpTranscript(jsonl(
      omoUser("2026-10-05T00:00:00.000Z", "set a goal"), final("2026-10-05T00:01:00.000Z", "Waiting for CI."),
      turnStart("2026-10-05T00:02:00.000Z", "goal-continuation"), continuation("2026-10-05T00:02:00.000Z", "Ship the &lt;ver&gt; guard &amp; its test"),
      final("2026-10-05T00:03:00.000Z", "CI is green."),
    ));
    expect(turns.map((turn) => turn.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(turns[2]).toEqual({ role: "user", ts: "2026-10-05T00:02:00.000Z", parts: [{ kind: "notice", text: "Ship the <ver> guard & its test", source: "goal-continuation" }] });
  });

  it("shows the goal waiting on background work while it is the conversation's last word, with when it resumes and what it waits on", () => {
    const waiting = [omoUser("2026-10-05T00:00:00.000Z", "go"), final("2026-10-05T00:02:00.000Z", "Started the checks."), warmup("2026-10-05T00:02:00.000Z", "scheduled", due)];
    expect(parseOmpTranscript(jsonl(...waiting)).at(-1)).toEqual({ role: "user", ts: "2026-10-05T00:02:00.000Z", parts: [{
      kind: "goal_wait", due_at: "2026-10-05T00:06:30.000Z", waiting_on: { tasks: 2, monitors: 3, terminals: 1, dags: 1, cells: 0 },
    }] });
    const kinds = (entries: unknown[]) => parseOmpTranscript(jsonl(...entries)).map((turn) => turn.parts[0]?.kind);
    expect(kinds([...waiting, warmup("2026-10-05T00:06:30.000Z", "resumed", due)])).toEqual(["text", "text"]);
    expect(kinds([...waiting, turnStart("2026-10-05T00:03:00.000Z", "senpi-monitor:notification")])).toEqual(["text", "text"]);
    expect(kinds([...waiting, final("2026-10-05T00:03:00.000Z", "A check failed.")])).toEqual(["text", "text", "text"]);
    expect(kinds([...waiting, oAsst([], "2026-10-05T00:03:00.000Z")])).toEqual(["text", "text", "goal_wait"]);
    const again = parseOmpTranscript(jsonl(...waiting, warmup("2026-10-05T00:03:00.000Z", "scheduled", due + 60_000)));
    expect(again.map((turn) => turn.parts[0]?.kind)).toEqual(["text", "text", "goal_wait"]);
    expect(again.at(-1)?.parts[0]).toMatchObject({ due_at: "2026-10-05T00:07:30.000Z" });
  });
});

describe("transcript pages", () => {
  const tmp = tempTracker("herdr-pages-");
  afterEach(() => { forgetTranscriptState(); tmp.cleanup(); });
  const temp = () => tmp.make();
  const claudeTurn = (n: number) => jsonl(
    cUser(`prompt ${n}`, { timestamp: `2026-09-23T00:00:${String(n % 60).padStart(2, "0")}.000Z` }),
    cAsst(cToolUse(`t${n}`, "Bash", { command: `echo ${n}` })),
    cUser([cToolRes(`t${n}`, `out ${n}`)]),
    cAsst(cText(`answer ${n}`)),
  );
  const labelTurns = (turns: ConversationTurn[]) => turns.map((t) => t.parts.map((p) => (p.kind === "notice" ? `${p.source}|${p.text}` : p.kind === "text" ? p.text : p.kind)).join(" "));

  const peerEnv = (body: string, attrs = ' from-name="FUSION"') => `<cross-session-message${attrs}>\n${body}\n</cross-session-message>`;
  const peerOrg = (msg_id: string, body: string, name?: string, from = "uds:x") => ({ kind: "peer", from, msg_id, ...(name ? { name } : {}), body });

  it("shows another session's message as its own notice turn, so the work it starts is not appended to the answer before it", () => {
    const path = join(temp(), "peer.jsonl");
    const attrs = ' from="uds:x" from-name="FUSION" from-mode="bypass"';
    writeFileSync(path, jsonlNl(
      cUser("deck status?", { timestamp: "2026-10-08T03:04:00.000Z" }), cAsst(cText("the deck is done")),
      cUser(`Another Claude session sent a message:\n${peerEnv("R18 is ready", attrs)}`, { isMeta: true, timestamp: "2026-10-08T03:05:01.000Z", origin: peerOrg("m1", "R18 is ready", "FUSION") }),
      cAsst(cText("recorded both decisions")),
      cQueued(peerEnv("coordinates sent", attrs), { origin: peerOrg("m2", "coordinates sent", "FUSION") }, { timestamp: "2026-10-08T03:06:00.000Z" }),
      cAsst(cText("rebuilt slide 4")), cUser("<local-command-caveat>x</local-command-caveat>", { isMeta: true }),
    ));
    const page = claudePage(path);
    expect(page.turns.map((turn, i) => [turn.role, labelTurns(page.turns)[i]])).toEqual([
      ["user", "deck status?"], ["assistant", "the deck is done"], ["user", "peer:FUSION|R18 is ready"],
      ["assistant", "recorded both decisions"], ["user", "peer:FUSION|coordinates sent"], ["assistant", "rebuilt slide 4"],
    ]);
  });

  it("shows hc's notes (a child's report, hc's word on a child that exited) as notices in any agent's chat, not as the person's prompt", () => {
    const path = join(temp(), "hc-notes.jsonl"), human = { kind: "human" };
    writeFileSync(path, jsonlNl(
      cUser("<hc>t3m hub-repair-hc exited (signal 1). Read: hc read t3m</hc>", { timestamp: "2026-11-17T03:04:00.000Z", origin: human, permissionMode: "bypassPermissions" }),
      cAsst(cText("reading t3m")),
      cQueued('<hc from="t2q try2-cmd">done: /tmp/x.md</hc>', { origin: human }, { timestamp: "2026-11-17T03:05:00.000Z" }),
      cAsst(cText("noted")),
      cUser("<hc>t3m exited</hc> why this format?", { timestamp: "2026-11-17T03:06:00.000Z", origin: human, permissionMode: "bypassPermissions" }),
    ));
    const codex: ConversationTurn[] = [
      '<hc from="t45 lead" reach="hc send t45 when done or stuck">\nReview x.rs\n</hc>',
      '<hc from="t7 review">The prompt was <hc>hello</hc></hc>',
      "<hc>a</hc> and <hc>b</hc>",
      "<hc>t3 exited (signal 1)</hc>\n<hc>t4 is blocked (waiting)</hc>",
      '<hc from="t7 review">Example: </hc>\n<hc from="t4 docs">done</hc>',
      '<hc from="t7 review">see <hc>hello</hc bogus></hc>',
    ].map((text) => ({ role: "user", ts: null, parts: [{ kind: "text", text }] }));
    expect(labelTurns(withHcNotes([...claudePage(path).turns, ...codex]))).toEqual([
      "hc|t3m hub-repair-hc exited (signal 1). Read: hc read t3m", "reading t3m", "peer:t2q try2-cmd|done: /tmp/x.md", "noted", "<hc>t3m exited</hc> why this format?",
      "peer:t45 lead|Review x.rs", "peer:t7 review|The prompt was <hc>hello</hc>", "<hc>a</hc> and <hc>b</hc>",
      "hc|t3 exited (signal 1)", "hc|t4 is blocked (waiting)", '<hc from="t7 review">Example: </hc>\n<hc from="t4 docs">done</hc>', "peer:t7 review|see <hc>hello</hc bogus>",
    ]);
  });

  it("shows one notice for a delivery Claude recorded twice, and says 'another session' for an unnamed sender", () => {
    const path = join(temp(), "peer-echo.jsonl"), origin = peerOrg("m7", "R18 is ready", "FUSION");
    writeFileSync(path, jsonlNl(
      cUser("deck status?", { timestamp: "2026-10-08T03:04:00.000Z" }), cAsst(cText("working on it")),
      cQueued(peerEnv("R18 is ready"), { origin }, { timestamp: "2026-10-08T03:05:00.000Z" }),
      cUser(`Another Claude session sent a message:\n${peerEnv("R18 is ready")}`, { isMeta: true, timestamp: "2026-10-08T03:05:01.000Z", origin }),
      cAsst(cText("noted")),
      cUser(`Another Claude session sent a message:\n${peerEnv("ping", "")}`, { isMeta: true, timestamp: "2026-10-08T03:06:00.000Z", origin: peerOrg("m8", "ping", undefined, "uds:y") }),
    ));
    expect(labelTurns(claudePage(path).turns)).toEqual(["deck status?", "working on it", "peer:FUSION|R18 is ready", "noted", "peer:|ping"]);
  });

  it("pages back across other sessions' messages without gaps or overlaps", () => {
    const path = join(temp(), "peer-pages.jsonl");
    const peer = (n: number) => jsonl(
      n % 2 === 0
        ? cUser(`Another Claude session sent a message:\n${peerEnv(`reply ${n}`)}`, { isMeta: true, timestamp: "2026-10-08T00:00:00.000Z", origin: peerOrg(`m${n}`, `reply ${n}`, "FUSION") })
        : cQueued(peerEnv(`reply ${n}`), { origin: peerOrg(`m${n}`, `reply ${n}`, "FUSION") }, { timestamp: "2026-10-08T00:00:00.000Z" }),
      cAsst(cText(`handled ${n}`)),
    );
    writeFileSync(path, jsonlNl(...Array.from({ length: 120 }, (_, n) => (n % 3 === 0 ? peer(n) : claudeTurn(n)))));
    const seen: string[] = [];
    let page = claudePage(path);
    for (let pages = 0; ; pages++) {
      expect(pages).toBeLessThan(20);
      seen.unshift(...partSummaries(page.turns));
      if (!page.cursor) break;
      page = claudePage(path, { before: page.cursor });
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.filter((text) => text.startsWith("reply ")).length).toBe(40);
    expect(seen.filter((text) => text.startsWith("prompt ")).length).toBe(80);
  });

  const endedTitles = (page: { turns: ConversationTurn[] }): unknown => {
    const ended = page.turns.at(-1)?.parts[0];
    return ended?.kind === "task_result" ? ended.tasks.map((task) => task.title) : ended;
  };
  const doneWake = (ts: string, task_id = "st_1") => omoWake(ts, [completion({ task_id, name: task_id, status: "completed", agent_type: "explore", final_response: "done" })]);
  const spawning = (taskId: string) => jsonlNl(
    omoUser("2026-10-05T00:00:00.000Z", "start it"),
    omoSpawn("2026-10-05T00:00:01.000Z", "c1", { task_summary: "Survey the repo", subagent_type: "explore", prompt: "go" }, { task_id: taskId, task_summary: "Survey the repo" }),
  );
  const pollPastFirstTurn = (path: string) => {
    for (let n = 0; n < MAX_TURNS / 2 + 2; n += 1) {
      expect(omoPage(path).turns.length).toBeGreaterThan(0);
      appendFileSync(path, `${omoUser(`2026-10-05T00:${String(10 + Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}.000Z`, `prompt ${n}`)}\n`);
    }
    expect(omoPage(path).turns[0]?.parts[0]).toEqual({ kind: "text", text: "prompt 2" });
    appendFileSync(path, `${doneWake("2026-10-05T00:20:00.000Z")}\n`);
    return endedTitles(omoPage(path));
  };

  it("titles a background task that ends a prompt after the one that started it, live and cold alike", () => {
    const root = temp(), path = join(root, "omo.jsonl"), cold = join(root, "cold.jsonl");
    writeFileSync(path, spawning("st_1"));
    expect(omoPage(path).turns).toHaveLength(2);
    appendFileSync(path, `${omoUser("2026-10-05T00:02:00.000Z", "meanwhile, something else")}\n`);
    expect(omoPage(path).turns).toHaveLength(3);
    appendFileSync(path, `${doneWake("2026-10-05T00:03:00.000Z")}\n`);
    copyFileSync(path, cold);
    for (const file of [path, cold]) expect(endedTitles(omoPage(file))).toEqual(["Survey the repo"]);
  });

  it("keeps OmO's goal wait only while it is the newest page's last turn, live and cold alike", () => {
    const root = temp(), path = join(root, "omo.jsonl"), cold = join(root, "cold.jsonl");
    writeFileSync(path, jsonlNl(
      omoUser("2026-10-05T00:00:00.000Z", "watch it"),
      oAsst(cText("watching"), "2026-10-05T00:00:30.000Z", { stopReason: "stop" }),
      oCustom("goal-cache-warmup", { timestamp: "2026-10-05T00:01:00.000Z", data: { phase: "scheduled", dueAtMs: Date.parse("2026-10-05T00:05:00.000Z"), wakeSources: { "terminal-monitors": 1 } } }),
    ));
    expect(omoPage(path).turns.map((turn) => turn.parts[0]?.kind)).toEqual(["text", "text", "goal_wait"]);
    appendFileSync(path, `${omoUser("2026-10-05T00:02:00.000Z", "something else")}\n`);
    copyFileSync(path, cold);
    for (const file of [path, cold]) expect(omoPage(file).turns.map((turn) => turn.parts[0]?.kind)).toEqual(["text", "text", "text"]);
  });

  // Shared OmO ask-user builders
  const omoTs = (mmss: string) => `2026-10-05T00:${mmss}.000Z`;
  const omoAsk = (id: string, ts: string, tool: "ask_user_question" | "request_user_input" = "ask_user_question", waitForAnswer = false, extraArgs: Record<string, unknown> = {}) =>
    oAsst(oToolCall(id, tool, { waitForAnswer, ...extraArgs }), ts, { stopReason: "toolUse" });
  const omoAskOpen = (id: string, ts1: string, ts2: string, tool: "ask_user_question" | "request_user_input" = "ask_user_question", extraArgs: Record<string, unknown> = {}) =>
    [omoAsk(id, ts1, tool, false, extraArgs), oToolRes(id, "Accepted", { details: { accepted: true, status: "pending" } }, { timestamp: ts2 })];
  const omoAskSettlement = (id: string, status: string, ts: string) => oCustom("ask-user:settlement", { timestamp: ts, data: { requestId: id, status } });
  const omoRawUser = (content: unknown, ts: string, extra?: Record<string, unknown>) => oMsg("user", content, { timestamp: ts, ...extra });

  it("preserves literal [Answer to question ...] lines across non-OmO sources and OmO sessions without a matching open ask", () => {
    const root = temp();
    const tree = (rows: Record<string, unknown>[]) => {
      let parentId: string | null = null;
      return jsonlNl(oSession("s1", { timestamp: "2026-10-01T00:00:00.000Z" }), ...rows.map((row, index) => {
        const id = `e${index + 1}`, entry = { id, parentId, timestamp: "2026-10-01T00:00:00.000Z", ...row };
        parentId = id;
        return entry;
      }));
    };
    const u = (content: unknown) => oMsg("user", content);
    const ask = oAsst(oToolCall("sample", "ask_user_question", { waitForAnswer: false }), undefined, { stopReason: "toolUse" });
    const literal = "[Answer to question sample]\nKeep this heading", headerOnly = "[Answer to question sample]\n";
    const twoBlocks = [cText("[Answer to question sample]"), cText("Keep this heading")];
    const nonOmoLines = tree([u("first prompt"), ask, u(literal), u(twoBlocks), u(headerOnly)]);
    const omoLines = tree([u("first prompt"), u(literal), u(twoBlocks), u(headerOnly)]);
    for (const source of ["pi-transcript", "omp-transcript", "gjc-transcript", "cmd-transcript", "omo-transcript"] as const) {
      const path = join(root, `${source}.jsonl`);
      writeFileSync(path, source === "omo-transcript" ? omoLines : nonOmoLines);
      const newest = transcriptPage(source, path, { prompts: 1 });
      expect(newest.turns.map((turn) => turn.parts)).toEqual([[{ kind: "text", text: headerOnly }]]);
      expect(newest.cursor).not.toBeNull();
      const older = transcriptPage(source, path, { before: newest.cursor!, prompts: 2 });
      expect(older.turns.map((turn) => turn.parts)).toEqual([[{ kind: "text", text: literal }], [{ kind: "text", text: literal }]]);
    }
  });

  it("strips matched OmO late answer frames and resolves OmO 5.1.81 user-word blocks across live, cold, and older pages", () => {
    const root = temp(), path = join(root, "omo-answers.jsonl");
    const q = { questions: [{ id: "q", header: "Next step", question: "What next?" }] };
    const u = (content: unknown, at: string) => omoRawUser(content, omoTs(at));
    const typedAnswer = jsonl(u([
      cText("[Answer to question toolu_01]\nThe user responded: (see [The user's comment for question toolu_01] below)\nNext step: (see [The user's answer to Next step for question toolu_01] below)"),
      cText("[The user's comment for question toolu_01]"),
      cText("Keep (see [The user's answer to Next step for question toolu_01] below) literal"),
      cText("[The user's answer to Next step for question toolu_01]"),
      cText("Compare on the device"),
    ], "02:00"));
    const expectedTyped = "The user responded: Keep (see [The user's answer to Next step for question toolu_01] below) literal\nNext step: Compare on the device";

    writeFileSync(path, jsonlNl(
      u("start", "00:00"),
      ...omoAskOpen("toolu_01", omoTs("00:01"), omoTs("00:02"), "ask_user_question", q),
      omoAsk("toolu_done", omoTs("00:03"), "ask_user_question", true, q), oToolRes("toolu_done", "Done", { details: { status: "answered" } }, { timestamp: omoTs("00:04") }),
      ...omoAskOpen("toolu_02", omoTs("00:05"), omoTs("00:06"), "request_user_input", q),
      ...omoAskOpen("toolu_skill", omoTs("00:07"), omoTs("00:08"), "ask_user_question", q),
      ...omoAskOpen("toolu_empty", omoTs("00:09"), omoTs("00:10"), "ask_user_question", q),
      oAsst(cText("Working while you decide."), omoTs("00:11"), { stopReason: "stop" }),
      u("intervening prompt", "01:00"),
      oAsst(cText("Still working."), omoTs("01:05"), { stopReason: "stop" }),
      omoAskSettlement("toolu_01", "answered", omoTs("01:59")),
    ));
    expect(omoPage(path, { prompts: 1 }).turns[0]?.parts).toEqual([{ kind: "text", text: "intervening prompt" }]);
    appendFileSync(path, typedAnswer);
    expect(omoPage(path, { prompts: 1 }).turns.map((turn) => turn.parts)).toEqual([[{ kind: "text", text: expectedTyped }]]);

    const quotedSettled = "[Answer to question toolu_01]\nWhy did I answer that?";
    const quotedDone = "[Answer to question toolu_done]\nLiteral quote";
    const skillBody = '<skill name="review" location="/skills/review/SKILL.md">\nPRIVATE\n</skill>\n\nkeep raw';
    appendFileSync(path, `\n${jsonlNl(
      u(quotedSettled, "02:10"), u(quotedDone, "02:15"),
      u([cText("[Answer to question toolu_02]"), cText("ordinary second block")], "02:20"),
      u("[Answer to question toolu_02]\nNext step: compare on the device", "02:25"),
      u(`[Answer to question toolu_skill]\n${skillBody}`, "02:30"),
      u("[Answer to question toolu_empty]\n", "02:35"), u("final prompt", "02:40"),
    )}`);

    const cold = join(root, "omo-answers-cold.jsonl");
    copyFileSync(path, cold);
    for (const file of [path, cold]) {
      const last = omoPage(file, { prompts: 1 });
      expect(last.turns.map((turn) => turn.parts)).toEqual([[{ kind: "text", text: "final prompt" }]]);
      const older = omoPage(file, { before: last.cursor!, prompts: 7 });
      expect(older.turns.map((turn) => turn.parts)).toEqual([
        expectedTyped, quotedSettled, quotedDone, "[Answer to question toolu_02]\nordinary second block",
        "Next step: compare on the device", skillBody, "[Answer to question toolu_empty]\n",
      ].map((text) => [{ kind: "text", text }]));
    }

    const cleared = join(root, "omo-cleared.jsonl"), afterClear = "[Answer to question toolu_before]\nStill literal after clear";
    writeFileSync(cleared, jsonlNl(u("before", "00:00"), omoAsk("toolu_before", omoTs("00:01")), oCustom("context_clear", { timestamp: omoTs("01:00") }), u(afterClear, "02:00")));
    expect(omoPage(cleared).turns.map((turn) => turn.parts)).toEqual([[{ kind: "text", text: afterClear }]]);
  });

  it("handles OmO held extension-user-message answers, interactive quotes, cancelled settlements, non-OmO labels, same-path source isolation, and selected-option collisions", () => {
    const path = join(temp(), "omo-edge.jsonl");
    const u = (content: unknown, at: string, extra?: Record<string, unknown>) => omoRawUser(content, omoTs(at), extra);
    const held = (content: unknown, at: string) => oCustomMsg("extension-user-message", content, { display: true, timestamp: omoTs(at) });
    const interactiveQuote = "[Answer to question q_open]\nKeep this interactive quote";
    const cancelledQuote = "[Answer to question q_cancel]\nKeep this literal note";
    writeFileSync(path, jsonlNl(
      u("start", "00:00"),
      ...omoAskOpen("q_open", omoTs("00:01"), omoTs("00:02")),
      ...omoAskOpen("q_cancel", omoTs("00:03"), omoTs("00:04")), omoAskSettlement("q_cancel", "cancelled", omoTs("00:05")),
      ...omoAskOpen("q_skip", omoTs("00:06"), omoTs("00:07")), omoAskSettlement("q_skip", "cancelled", omoTs("00:08")),
      ...omoAskOpen("q_held_sel", omoTs("00:09"), omoTs("00:10")),
      ...omoAskOpen("q_held_txt", omoTs("00:11"), omoTs("00:12")),
      u(interactiveQuote, "01:00", { inputSource: "interactive" }),
      u([cText("[Answer to question q_open]\nSee (see [Appendix A] below)"), cText("[Appendix A]"), cText("Should not resolve")], "01:02"),
      u(cancelledQuote, "01:04"), u("[Answer to question q_skip]\nThe user dismissed the question.", "01:06"),
      u([cText("[Answer to question q_open]\nA: (see [The user's answer to B for question q_open] below)\nB: (see [The user's answer to B for question q_open] below)"), cText("[The user's answer to B for question q_open]"), cText("typed")], "01:08"),
      held("[Answer to question q_held_sel]\nNext: Option A", "01:10"),
      held([cText("[Answer to question q_held_txt]\nNext: (see [The user's answer to Next for question q_held_txt] below)"), cText("[The user's answer to Next for question q_held_txt]"), cText("Typed during hold")], "01:20"),
    ));

    const ompFirst = transcriptPage("omp-transcript", path, { prompts: 10 });
    expect(ompFirst.turns.some((turn) => turn.parts[0]?.kind === "text" && turn.parts[0].text.startsWith("[Answer to question q_skip]\n"))).toBe(true);
    const omoAfterOmp = omoPage(path, { prompts: 10 });
    expect(omoAfterOmp.turns.slice(2).map((turn) => turn.parts)).toEqual([
      interactiveQuote,
      "[Answer to question q_open]\nSee (see [Appendix A] below)\n[Appendix A]\nShould not resolve",
      cancelledQuote,
      "The user dismissed the question.",
      "A: (see [The user's answer to B for question q_open] below)\nB: typed",
      "Next: Option A",
      "Next: Typed during hold",
    ].map((text) => [{ kind: "text", text }]));
    forgetTranscriptState();
    expect(omoPage(path, { prompts: 10 }).turns.slice(2)).toEqual(omoAfterOmp.turns.slice(2));
    expect(transcriptPage("omp-transcript", path, { prompts: 10 }).turns).toEqual(ompFirst.turns);
  });

  it("keeps a task's title when the newest page moves past the turn that started it, while the file is watched", () => {
    const path = join(temp(), "omo.jsonl");
    writeFileSync(path, spawning("st_1"));
    expect(pollPastFirstTurn(path)).toEqual(["Survey the repo"]);
  });

  it("keeps the last observed task title when many prompts arrive between polls", () => {
    const path = join(temp(), "omo.jsonl");
    writeFileSync(path, spawning("st_1"));
    omoPage(path);
    for (let n = 0; n < MAX_TURNS / 2 + 2; n++) {
      appendFileSync(path, `${omoUser(`2026-10-05T00:10:${String(n % 60).padStart(2, "0")}.000Z`, `prompt ${n}`)}\n`);
    }
    appendFileSync(path, `${doneWake("2026-10-05T00:20:00.000Z")}\n`);
    expect(endedTitles(omoPage(path))).toEqual(["Survey the repo"]);
  });

  it("never titles a task from another file that had the same inode", () => {
    const root = temp(), gone = join(root, "gone.jsonl"), path = join(root, "omo.jsonl");
    writeFileSync(gone, spawning("st_1"));
    omoPage(gone);
    appendFileSync(gone, `${omoUser("2026-10-05T00:02:00.000Z", "meanwhile, something else")}\n`);
    omoPage(gone);
    linkSync(gone, path);
    writeFileSync(path, spawning("st_2"));
    expect(pollPastFirstTurn(path)).toEqual(["explore"]);
  });

  it("titles a wake read before the call that names its task as a cold read does, on every poll", () => {
    const root = temp(), path = join(root, "omo.jsonl"), cold = join(root, "cold.jsonl");
    writeFileSync(path, jsonlNl(
      omoUser("2026-10-05T00:00:00.000Z", "start it"),
      doneWake("2026-10-05T00:00:01.000Z"),
      omoSpawn("2026-10-05T00:00:02.000Z", "c1", { task_summary: "Survey the repo", subagent_type: "explore", prompt: "go" }, { task_id: "st_1", task_summary: "Survey the repo" }),
    ));
    const titles = (page: { turns: ConversationTurn[] }) => page.turns.flatMap((turn) => turn.parts.flatMap((part) => (part.kind === "task_result" ? part.tasks.map((task) => task.title) : [])));
    expect(titles(omoPage(path))).toEqual(["explore"]);
    appendFileSync(path, jsonlNl(oAsst(cText("noted"), "2026-10-05T00:00:03.000Z")));
    copyFileSync(path, cold);
    expect(titles(omoPage(path))).toEqual(titles(omoPage(cold)));
  });

  it("reads a growing file's newest page incrementally, exactly as a cold read of it", () => {
    const root = temp(), path = join(root, "session.jsonl");
    const whole = Buffer.from(jsonlNl(...Array.from({ length: 80 }, (_, n) => claudeTurn(n))));
    writeFileSync(path, whole.subarray(0, 1000));
    for (let at = 1000, step = 1; at < whole.length; step = (step * 7) % 997 + 1) {
      appendFileSync(path, whole.subarray(at, at + step * 23));
      at += step * 23;
      const cold = join(root, `cold-${at}.jsonl`);
      copyFileSync(path, cold);
      const live = claudePage(path), reference = claudePage(cold);
      rmSync(cold);
      expect(partSummaries(live.turns)).toEqual(partSummaries(reference.turns));
      expect(live.metadata).toEqual(reference.metadata);
      expect(live.cursor?.split(":").at(-1)).toBe(reference.cursor?.split(":").at(-1));
    }
  });

  it("pages back through a long conversation without gaps, overlaps or split turns", () => {
    const path = join(temp(), "session.jsonl");
    const whole = jsonl(...Array.from({ length: 120 }, (_, n) => claudeTurn(n)));
    writeFileSync(path, `${whole}\n`);
    const newest = claudePage(path);
    expect(newest.turns).toHaveLength(MAX_TURNS);
    expect(partSummaries(newest.turns)[0]).toBe("prompt 70");
    expect(newest.cursor).not.toBeNull();
    const middle = claudePage(path, { before: newest.cursor! });
    expect(partSummaries(middle.turns)[0]).toBe("prompt 20");
    const first = claudePage(path, { before: middle.cursor! });
    expect(first.cursor).toBeNull();
    expect(partSummaries([...first.turns, ...middle.turns, ...newest.turns])).toEqual(partSummaries(parseClaudeTranscript(whole, Infinity)));
    expect(partSummaries(middle.turns).at(-1)).toBe("[out 69] answer 69");
  });

  it("keeps a held start while it is inside the newest page, then fills the turns it moved past a page at a time", () => {
    const path = join(temp(), "session.jsonl");
    const sixty = jsonl(...Array.from({ length: 60 }, (_, n) => claudeTurn(n)));
    writeFileSync(path, `${sixty}\n`);
    const held = claudePage(path).cursor!;
    writeFileSync(path, `${sixty}\n${jsonlNl(cAsst(cText("still working")))}`);
    const growing = claudePage(path, { from: held });
    expect(growing.cursor).toBe(held);
    expect(partSummaries(growing.turns).at(-1)).toBe("[out 59] answer 59 still working");
    appendFileSync(path, jsonlNl(...Array.from({ length: 10 }, (_, n) => claudeTurn(60 + n))));
    const newest = claudePage(path, { from: held });
    expect(newest.cursor).not.toBe(held);
    expect(partSummaries(newest.turns)[0]).toBe("prompt 20");
    const gap = claudePage(path, { before: newest.cursor!, since: held });
    expect(gap.cursor).toBe(held);
    expect(partSummaries(gap.turns)[0]).toBe("prompt 10");
    expect(partSummaries(gap.turns).at(-1)).toBe("[out 19] answer 19");
    for (const cursor of ["another-file:10", `${held.split(":")[0]}:999999999`, "garbage"]) {
      expect(() => claudePage(path, { before: cursor })).toThrow(HistoryChanged);
    }
    expect(() => claudePage(path, { before: held, since: newest.cursor! })).toThrow(HistoryChanged);
  });

  it("reads one window for the newest page even when no turn starts in it; an older page reaches the turn's start", () => {
    const path = join(temp(), "session.jsonl");
    const prompt = jsonl(cUser("run the long job")), output = jsonl(cAsst(cText("y".repeat(1024 * 1024))));
    writeFileSync(path, `${claudeTurn(0)}\n${prompt}\n${Array.from({ length: 20 }, () => output).join("\n")}\n`);
    const size = Buffer.byteLength(`${claudeTurn(0)}\n${prompt}\n`) + 20 * (Buffer.byteLength(output) + 1);
    const newest = claudePage(path);
    expect(size - Number(newest.cursor!.split(":").at(-1))).toBeLessThanOrEqual(16 * 1024 * 1024);
    expect(newest.turns.every((turn) => turn.role === "assistant")).toBe(true);
    const older = claudePage(path, { before: newest.cursor! });
    expect(partSummaries(older.turns).slice(0, 3)).toEqual(["prompt 0", "[out 0] answer 0", "run the long job"]);
  });

  const codexChain = ({ parentCount = 80, liveCount = 3, writeParent = true, extraTask }: { parentCount?: number; liveCount?: number; writeParent?: boolean; extraTask?: number } = {}) => {
    const home = join(temp(), "codex"), thread = "01a0a337-19e8-7712-92f5-aa0883392afd";
    const task = (n: number, said = "prompt ") => jsonl(
      { type: "event_msg", timestamp: "2026-09-23T00:00:00.000Z", payload: { type: "task_started" } },
      { type: "response_item", timestamp: "2026-09-23T00:00:00.000Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: `${said}${n}` }] } },
      { type: "response_item", timestamp: "2026-09-23T00:00:01.000Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `answer ${n}` }] } },
    );
    const meta = (extra = {}) => jsonl({ type: "session_meta", payload: { source: "cli", thread_source: "user", ...extra } });
    const day = join(home, "sessions", "2026", "09", "15");
    mkdirSync(day, { recursive: true });
    mkdirSync(join(home, "sessions", "2026", "09", "23"), { recursive: true });
    const parentName = `rollout-2026-09-15T12-58-12-${thread}.jsonl`, parent = join(day, parentName);
    const kept = `${meta()}\n${Array.from({ length: parentCount }, (_, n) => task(n)).join("\n")}\n`;
    if (writeParent) writeFileSync(parent, `${kept}${extraTask === undefined ? "" : `${task(extraTask)}\n`}`);
    const live = join(home, "sessions", "2026", "09", "23", `rollout-2026-09-23T10-46-43-${thread}_01a0cbf1-9b0e-7383-a345-80974b279c68.jsonl`);
    writeFileSync(live, `${meta({ history_base: { thread_id: thread, end_ordinal_exclusive: kept.split("\n").length - 1, end_byte_offset: Buffer.byteLength(kept) } })}\n${Array.from({ length: liveCount }, (_, n) => task(parentCount + n)).join("\n")}\n`);
    const foreign = `${meta()}\n${Array.from({ length: 80 }, (_, n) => task(n, "FOREIGN")).join("\n")}\n`;
    forgetHistoryChains();
    return { home, thread, day, parent, parentName, live, kept, foreign, task };
  };

  it("refuses a cursor once the rollouts before the live file change, instead of pointing at other turns", () => {
    const { home, parent, live, kept } = codexChain({ parentCount: 20, liveCount: 60, writeParent: false });
    const newest = codexPage(live, {}, home);
    expect(partSummaries(codexPage(live, { before: newest.cursor! }, home).turns)[0]).toBe("prompt 20");
    writeFileSync(parent, kept);
    forgetHistoryChains();
    expect(() => codexPage(live, { before: newest.cursor! }, home)).toThrow(HistoryChanged);
    expect(() => codexPage(live, { from: newest.cursor! }, home)).toThrow(HistoryChanged);
    const again = codexPage(live, {}, home);
    expect(partSummaries([...codexPage(live, { before: again.cursor! }, home).turns, ...again.turns])[0]).toBe("prompt 0");
  });

  it("looks a remembered chain up again once a rollout in it is archived, instead of failing every read", () => {
    const { home, parent, parentName, live } = codexChain();
    mkdirSync(join(home, "archived_sessions"), { recursive: true });
    const before = codexPage(live, {}, home);
    expect(partSummaries(before.turns)[0]).toBe("prompt 33");
    expect(before.cursor).not.toBeNull();
    renameSync(parent, join(home, "archived_sessions", parentName));
    expect(partSummaries(codexPage(live, {}, home).turns)).toEqual(["prompt 80", "answer 80", "prompt 81", "answer 81", "prompt 82", "answer 82"]);
    expect(() => codexPage(live, { before: before.cursor! }, home)).toThrow(HistoryChanged);
  });

  it.each([
    { name: "answers nothing from another rollout that a folder swap puts at a parent rollout's path around its opens", putEarlier: false },
    { name: "never resolves a Codex chain to another conversation's rollout because a folder swap hid the parent around its open", putEarlier: true },
  ])("$name", ({ putEarlier }) => {
    const { home, thread, day, parent, live, foreign } = codexChain();
    if (putEarlier) writeFiles(home, { [`sessions/2026/09/14/rollout-2026-09-14T12-58-12-${thread}.jsonl`]: foreign });
    const elsewhere = join(temp(), "15"), away = join(temp(), "away");
    writeFiles(elsewhere, { [basename(parent)]: putEarlier ? "not a rollout\n" : foreign });
    const { counts, spy } = spySwapOpenSync(parent, day, elsewhere, away);
    let answer: unknown;
    try { answer = codexPage(live, {}, home); }
    catch (error) { answer = error; }
    finally { spy.mockRestore(); }
    expect(counts.swaps).toBeGreaterThan(0);
    expect(JSON.stringify(answer)).not.toContain("FOREIGN");
    expect(answer).toBeInstanceOf(ConversationReadPending);
  });

  it("reads no replacement of a Codex parent rollout its remembered chain was resolved without", () => {
    const { home, parent, live, task } = codexChain();
    expect(partSummaries(codexPage(live, {}, home).turns)[0]).toBe("prompt 33");
    const next = `${parent}.next`;
    writeFileSync(next, `${jsonl({ type: "event_msg", payload: { type: "not_a_rollout" } })}\n${Array.from({ length: 80 }, (_, n) => task(n, "FOREIGN")).join("\n")}\n${"\n".repeat(256)}`);
    renameSync(next, parent);
    let after: unknown;
    try { after = codexPage(live, {}, home); } catch (error) { after = error; }
    expect(JSON.stringify(after)).not.toContain("FOREIGN");
    expect(partSummaries((after as { turns: ConversationTurn[] }).turns)).toEqual(["prompt 80", "answer 80", "prompt 81", "answer 81", "prompt 82", "answer 82"]);
  });

  it("pages across the rollouts a backtracked Codex conversation continues", () => {
    const { home, live } = codexChain({ parentCount: 60, liveCount: 10, extraTask: 999 });
    const newest = codexPage(live, {}, home);
    expect(partSummaries(newest.turns)[0]).toBe("prompt 20");
    const older = codexPage(live, { before: newest.cursor! }, home);
    expect(older.cursor).toBeNull();
    expect(partSummaries([...older.turns, ...newest.turns])).toEqual(Array.from({ length: 70 }, (_, n) => [`prompt ${n}`, `answer ${n}`]).flat());
  });
});

describe("tool calls that failed", () => {
  it("keeps Claude's is_error and omp's isError on the call they answer", () => {
    const claude = parseClaudeTranscript(jsonl(
      cAsst([cToolUse("t1", "Bash", { command: "false" }), cToolUse("t2", "Bash", { command: "true" })], undefined, { timestamp: "2026-09-27T00:00:00Z" }),
      cUser([cToolRes("t1", "exit 1", true), cToolRes("t2", "")]),
    ));
    expect(toolParts(claude).map((part) => part.error === true)).toEqual([true, false]);
    const omp = parseOmpTranscript(jsonl(
      oAsst(oToolCall("c1", "bash", { command: "false" }), "2026-09-27T00:00:00Z"),
      oToolRes("c1", "exit 1", { isError: true }),
    ));
    expect(toolParts(omp).map((part) => part.error === true)).toEqual([true]);
  });
});

describe("images and compactions in a Claude transcript", () => {
  it("names a pasted image by its entry and block, and never carries its data", () => {
    const turns = parseClaudeTranscript(jsonl(
      cUser([cImg("iVBORw0KGgo="), cText("what is this?"), cImg("PHN2Zz4=", "image/svg+xml")], { uuid: "11111111-2222-3333-4444-555555555555", timestamp: "2026-09-27T00:00:00Z" }),
      cUser([cImg("/9j/", "image/jpeg")], { uuid: "66666666-2222-3333-4444-555555555555" }),
    ));
    expect(turns.map((turn) => turn.parts)).toEqual([
      [{ kind: "image", media_type: "image/png", ref: "11111111-2222-3333-4444-555555555555:0" }, { kind: "text", text: "what is this?" }],
      [{ kind: "image", media_type: "image/jpeg", ref: "66666666-2222-3333-4444-555555555555:0" }],
    ]);
    expect(JSON.stringify(turns)).not.toContain("iVBOR");
  });

  it("names a picture a tool returned by its entry, its result and its place there, and never carries its data", () => {
    const turns = parseClaudeTranscript(jsonl(
      cUser("open both shots", { uuid: "00000000-2222-3333-4444-555555555555" }),
      cAsst([cToolUse("toolu_a", "Read", { file_path: "a.txt" }), cToolUse("toolu_b", "Read", { file_path: "b.png" })], { stop_reason: "tool_use" }),
      cUser([
        cToolRes("toolu_a", "plain text"),
        cToolRes("toolu_b", [cText("read b.png"), cImg(TINY_PNG), cImg("PHN2Zz4=", "image/svg+xml"), cImg("PHN2Zz4=")]),
      ], { uuid: "77777777-2222-3333-4444-555555555555" }),
    ));
    expect(toolParts(turns).map((tool) => [tool.output, tool.images])).toEqual([
      ["plain text", undefined],
      ["read b.png", [{ media_type: "image/png", ref: "77777777-2222-3333-4444-555555555555:1:1" }]],
    ]);
    expect(JSON.stringify(turns)).not.toContain(TINY_PNG);
  });

  it("opens a turn at a prompt that is only a picture, as at a text one", () => {
    const records = [
      cUser("first", { uuid: "11111111-2222-3333-4444-555555555555" }),
      cAsst(cText("one"), { stop_reason: "end_turn" }),
      cUser([cImg(TINY_PNG)], { uuid: "22222222-2222-3333-4444-555555555555" }),
      cAsst(cText("two"), { stop_reason: "end_turn" }),
      cUser([cImg("PHN2Zz4=")], { uuid: "33333333-2222-3333-4444-555555555555" }),
    ].map((r) => JSON.stringify(r));
    expect(turnStarts(Buffer.from(records.join("\n")), "claude-transcript")).toEqual([0, records[0]!.length + records[1]!.length + 2]);
  });

  it("keeps a tool's result on the page of its call when a picture shares the result's record", () => {
    withTranscriptDir("herdr-image-", (_dir, path) => {
      const pic = cImg(TINY_PNG);
      const text = jsonl(
        cUser("read it", { uuid: "11111111-2222-3333-4444-555555555555" }),
        cAsst(cToolUse("toolu_r", "Read", { file_path: "a.png" }), { stop_reason: "tool_use" }),
        cUser([cToolRes("toolu_r", [cText("Read output"), pic]), pic], { uuid: "22222222-2222-3333-4444-555555555555" }),
        cAsst(cText("done"), { stop_reason: "end_turn" }),
      );
      writeFileSync(path, `${text}\n`);
      const page = claudePage(path).turns;
      expect(page).toEqual(parseClaudeTranscript(text));
      expect(toolParts(page)[0]).toMatchObject({ output: "Read output", images: [{ media_type: "image/png", ref: "22222222-2222-3333-4444-555555555555:0:1" }] });
    });
  });

  it("marks where a compaction folded the conversation, with its summary", () => {
    const turns = parseClaudeTranscript(jsonl(
      cUser("before", { timestamp: "2026-09-27T00:00:00Z" }),
      cUser("This session is being continued. Summary: X", { isCompactSummary: true, timestamp: "2026-09-27T01:00:00Z" }),
    ));
    expect(turns.at(-1)).toEqual({ role: "user", ts: "2026-09-27T01:00:00Z", parts: [{ kind: "compact", text: "This session is being continued. Summary: X" }] });
  });
});

describe("transcriptImage", () => {
  const tmp = tempTracker("herdr-image-");
  afterEach(() => { tmp.cleanup(); forgetTranscriptState(); });
  const imgFile = (...entries: unknown[]) => {
    const dir = tmp.make(), path = join(dir, "session.jsonl");
    writeFileSync(path, jsonlNl(...entries));
    return { dir, path };
  };
  const readCall = (n: number, toolId: unknown, extra?: Record<string, unknown>, inputExtra?: Record<string, unknown>) =>
    cAsst(cToolUse(toolId as string, "Read", { file_path: "a.png", ...inputExtra }), { stop_reason: "tool_use" }, { uuid: uuidOf(n), ...extra });

  it("decodes the image a ref names, and nothing else", () => {
    const uuid = "11111111-2222-3333-4444-555555555555";
    const { dir, path } = imgFile(
      cUser([cText("x")], { uuid: "99999999-2222-3333-4444-555555555555" }),
      cUser([cImg(PNG_MAGIC.toString("base64")), cText("what?"), cImg("PHN2Zz4=", "image/svg+xml")], { uuid }),
    );
    const image = transcriptImage(path, `${uuid}:0`);
    expect(image?.mediaType).toBe("image/png");
    expect(Buffer.from(image!.bytes).equals(PNG_MAGIC)).toBe(true);
    for (const bad of [`${uuid}:1`, `${uuid}:2`, "99999999-2222-3333-4444-555555555555:0", "../../etc/passwd:0"]) expect(transcriptImage(path, bad)).toBeNull();
    expect(transcriptImage(join(dir, "missing.jsonl"), `${uuid}:0`)).toBeNull();
  });

  it("decodes a tool's picture by its place in the result, and only a picture the page would name", () => {
    const uuid = "77777777-2222-3333-4444-555555555555";
    const png = Buffer.concat([PNG_MAGIC, Buffer.from([0, 0, 0, 13])]);
    const huge = png.toString("base64") + "A".repeat(Math.ceil(8 * 1024 * 1024 * 4 / 3));
    const { path } = imgFile(
      cAsst(cToolUse("toolu_b", "Read", { file_path: "b.png" }), { stop_reason: "tool_use" }),
      cUser([
        cToolRes("toolu_a", "plain text"),
        cToolRes("toolu_b", [cText("read b.png"), cImg(png.toString("base64")), cImg("PHN2Zz4="), cImg(huge)]),
      ], { uuid }),
    );
    const read = transcriptImage(path, `${uuid}:1:1`);
    expect(read?.mediaType).toBe("image/png");
    expect(Buffer.from(read!.bytes).equals(png)).toBe(true);
    expect(toolParts(parseClaudeTranscript(readFileSync(path, "utf8")))[0]?.images).toEqual([{ media_type: "image/png", ref: `${uuid}:1:1` }]);
    for (const ref of [`${uuid}:1:0`, `${uuid}:0:0`, `${uuid}:1:9`, `${uuid}:1`, `${uuid}:1:2`, `${uuid}:1:3`, `${uuid}:1:1:0`, `${uuid}:1:x`]) expect(transcriptImage(path, ref)).toBeNull();
    appendFileSync(path, jsonlNl(cUser("<command-name>/clear</command-name>")));
    expect(transcriptImage(path, `${uuid}:1:1`)).toBeNull();
  });

  it("serves only the pictures of the branch the page shows, from the entry it draws", () => {
    const pic = (data: string) => cImg(data, data.startsWith("R0lG") ? "image/gif" : "image/png");
    const res = (n: number, parent: number, call: number, data: string, extra?: Record<string, unknown>) =>
      cUser([cToolRes(`toolu_${call}`, [cText("Read output"), pic(data)])], { uuid: uuidOf(n), parentUuid: uuidOf(parent), ...extra });
    const ans = (n: number, parent: number) => cAsst(cText(`answer ${n}`), { stop_reason: "end_turn" }, { uuid: uuidOf(n), parentUuid: uuidOf(parent) });
    const { path } = imgFile(
      cUser("look at the old shot", { uuid: uuidOf(1), parentUuid: null }),
      readCall(2, "toolu_2", { parentUuid: uuidOf(1) }), res(3, 2, 2, TINY_PNG), ans(4, 3),
      cUser([pic(TINY_PNG)], { uuid: uuidOf(5), parentUuid: null }),
      readCall(6, "toolu_6", { parentUuid: uuidOf(5) }), res(7, 6, 6, TINY_GIF, { isMeta: true }), res(7, 6, 6, TINY_PNG), ans(8, 7),
    );
    expect(imageRefs(claudePage(path).turns)).toEqual([`${uuidOf(5)}:0`, `${uuidOf(7)}:0:1`]);
    expect(transcriptImage(path, `${uuidOf(5)}:0`)?.mediaType).toBe("image/png");
    expect(transcriptImage(path, `${uuidOf(7)}:0:1`)?.mediaType).toBe("image/png");
    expect(transcriptImage(path, `${uuidOf(3)}:0:1`)).toBeNull();
  });

  it("serves a tool's picture only from a result the page draws, one that answers a call it shows", () => {
    const pic = cImg(TINY_PNG);
    const res = (toolId: string, withPicture = true) => cToolRes(toolId, withPicture ? [cText("Read output"), pic] : "text only");
    const u = (n: number, content: unknown[]) => cUser(content, { uuid: uuidOf(n) });
    const { path } = imgFile(
      cUser("read the shots", { uuid: uuidOf(1) }),
      readCall(2, "toolu_a"), u(3, [res("toolu_a")]),
      u(4, [res("toolu_none")]), u(5, [res("toolu_a")]),
      readCall(6, "toolu_b"), u(7, [res("toolu_b", false), res("toolu_b")]),
      readCall(8, "toolu_c", { isMeta: true }), u(9, [res("toolu_c")]),
      cAsst(cText("done"), { stop_reason: "end_turn" }, { uuid: uuidOf(10) }),
    );
    expect(imageRefs(claudePage(path).turns)).toEqual([`${uuidOf(3)}:0:1`]);
    expect(transcriptImage(path, `${uuidOf(3)}:0:1`)?.mediaType).toBe("image/png");
    for (const ref of [`${uuidOf(4)}:0:1`, `${uuidOf(5)}:0:1`, `${uuidOf(7)}:1:1`, `${uuidOf(9)}:0:1`]) expect(transcriptImage(path, ref)).toBeNull();
  });

  it("judges a tool's picture by every record the page reads, whatever its size or its call's id", () => {
    const u = (n: number, toolId: string, pictures: unknown[]) => cUser([cToolRes(toolId, pictures)], { uuid: uuidOf(n) });
    const raw = jsonlNl(
      cUser("read the shots", { uuid: uuidOf(1) }),
      readCall(2, "toolu_big"), u(3, "toolu_big", [pngImg(5 * 1024 * 1024), pngImg(5 * 1024 * 1024)]),
      u(4, "toolu_big", [pngImg(16)]),
      readCall(5, 7), u(6, "7", [pngImg(16)]),
      readCall(7, 'toolu_"x'), u(8, 'toolu_"x', [pngImg(16)]),
      readCall(11, "toolu_e"), u(12, "toolu_e", [pngImg(16)]),
      cAsst(cText("done"), { stop_reason: "end_turn" }, { uuid: uuidOf(10) }),
      cUser([pngImg(16)], { uuid: uuidOf(13) }),
    ).replace('"id":"toolu_e"', '"id":"toolu_\\u0065"').replace(`"uuid":"${uuidOf(13)}"`, `"uuid":"\\u0030${uuidOf(13).slice(1)}"`);
    const path = join(tmp.make(), "session.jsonl");
    writeFileSync(path, raw);
    expect(readFileSync(path, "utf8")).toContain('"id":"toolu_\\u0065"');
    const refs = imageRefs(claudePage(path).turns);
    expect(refs).toEqual([`${uuidOf(3)}:0:0`, `${uuidOf(3)}:0:1`, `${uuidOf(6)}:0:0`, `${uuidOf(8)}:0:0`, `${uuidOf(12)}:0:0`, `${uuidOf(13)}:0`]);
    for (const ref of refs) expect(transcriptImage(path, ref)?.mediaType).toBe("image/png");
    expect(transcriptImage(path, `${uuidOf(4)}:0:0`)).toBeNull();
  });

  it("reads a picture's record a window at a time, never the transcript whole", async () => {
    await withSpies((track) => {
      const alloc = track(spyOn(Buffer, "alloc"));
      const path = join(tmp.make(), "session.jsonl"), png = pngBuf(1_200_000);
      const filler = (n: number, size: number) => jsonl(cAsst(cText("x".repeat(size)), { stop_reason: "end_turn" }, { uuid: uuidOf(n) }));
      const recLines: string[] = [jsonl(cUser("read the shot", { uuid: uuidOf(1) }))];
      for (let n = 0; n < 20; n += 1) recLines.push(filler(100 + n, 1024 * 1024));
      recLines.push(jsonl(readCall(2, "toolu_a")));
      const record = jsonl({ type: "user", message: { role: "user", content: [cToolRes("toolu_a", [cText("Read output"), cImg(png.toString("base64"))])] }, uuid: uuidOf(3) });
      const before = recLines.join("\n").length + 1;
      const idEnd = (pad: number) => before + filler(99, pad).length + 1 + record.indexOf(uuidOf(3)) + uuidOf(3).length;
      const edge = Math.ceil((idEnd(0) - 3) / (1024 * 1024)) * 1024 * 1024;
      recLines.push(filler(99, edge + 3 - idEnd(0)), record);
      const transcript = `${recLines.join("\n")}\n`;
      writeFileSync(path, transcript);
      expect((transcript.indexOf(uuidOf(3)) + uuidOf(3).length) % (1024 * 1024)).toBe(3);
      expect(transcript.length).toBeGreaterThan(TRANSCRIPT_WINDOW_BYTES + 1024 * 1024);
      alloc.mockClear();
      const image = transcriptImage(path, `${uuidOf(3)}:0:1`);
      expect(image?.mediaType).toBe("image/png");
      expect(Buffer.from(image!.bytes).equals(png)).toBe(true);
      expect(Math.max(...alloc.mock.calls.map(([size]) => Number(size)))).toBeLessThan(transcript.length - 1024 * 1024);
    });
  });

  it("reads a record's cut strings as JSON does: their escapes, their marks, their spelling", () => {
    const small = pngBuf(16).toString("base64"), pad = "x".repeat(2048);
    const call = (n: number, toolId: unknown) => jsonl(readCall(n, toolId, undefined, { pad }));
    const res = (n: number, toolId: string, data = small) => jsonl(cUser([cToolRes(toolId, [cImg(data)])], { uuid: uuidOf(n) }));
    const escaped = pngBuf(1_500_000);
    const escapedText = [...escaped.toString("base64")].map((ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
    const { path } = imgFile(
      cUser("read the shots", { uuid: uuidOf(1) }),
      jsonl(cUser([cImg(small), cText(pad)], { uuid: uuidOf(2) })).replace(pad, `${pad}\\q`),
      call(3, "toolu_\u0000cut:0"), res(4, "toolu_\u0000cut:0"),
      call(5, "toolu_esc"), res(6, "toolu_esc").replace(`"data":"${small}"`, `"data":"${escapedText}"`),
      call(7, "toolu_n"), "null", res(8, "toolu_n"),
      call(9, 1000).replace('"id":1000', '"id":1e3'), res(10, "1000"),
      call(12, 1000).replace('"id":1000', '"id":1e400'), res(13, "Infinity"),
      call(14, `\uFEFF${"a".repeat(1024)}`), res(15, "a".repeat(1024)),
      cAsst(cText("done"), { stop_reason: "end_turn" }, { uuid: uuidOf(11) }),
    );
    const refs = imageRefs(claudePage(path).turns);
    expect(refs).toEqual([`${uuidOf(4)}:0:0`, `${uuidOf(6)}:0:0`, `${uuidOf(8)}:0:0`, `${uuidOf(10)}:0:0`, `${uuidOf(13)}:0:0`]);
    for (const ref of refs) expect(transcriptImage(path, ref)?.mediaType).toBe("image/png");
    expect(transcriptImage(path, `${uuidOf(15)}:0:0`)).toBeNull();
    expect(Buffer.from(transcriptImage(path, `${uuidOf(6)}:0:0`)!.bytes).equals(escaped)).toBe(true);
    expect(transcriptImage(path, `${uuidOf(2)}:0`)).toBeNull();
  });

  it("serves nothing a record it cannot hold could decide, rather than guess", () => {
    const pic = cImg(TINY_PNG);
    const { path } = imgFile(
      cUser("read the shot", { uuid: uuidOf(1) }), readCall(2, "toolu_a"),
      cUser([{ ...cToolRes("toolu_a", [pic]), pad: Array.from({ length: 4200 }, () => "x".repeat(1023)) }], { uuid: uuidOf(3) }),
      cUser([cToolRes("toolu_a", [pic])], { uuid: uuidOf(4) }),
    );
    expect(imageRefs(claudePage(path).turns)).toEqual([`${uuidOf(3)}:0:0`]);
    expect(transcriptImage(path, `${uuidOf(4)}:0:0`)).toBeNull();
  });

  it("holds a window, a record's shape and the picture, never a record whole however large", async () => {
    await withSpies((track) => {
      const alloc = track(spyOn(Buffer, "alloc"));
      const png = pngBuf(300_000), pad = "x".repeat(20 * 1024 * 1024);
      const { path } = imgFile(
        cUser("read the shot", { uuid: uuidOf(1) }),
        readCall(2, "toolu_a", undefined, { pad }),
        cUser([cToolRes("toolu_a", [cText(pad), cImg(png.toString("base64"))])], { uuid: uuidOf(3) }),
      );
      expect(transcriptImage(path, `${uuidOf(3)}:0:1`)?.mediaType).toBe("image/png");
      alloc.mockClear();
      expect(Buffer.from(transcriptImage(path, `${uuidOf(3)}:0:1`)!.bytes).equals(png)).toBe(true);
      expect(Math.max(...alloc.mock.calls.map(([size]) => Number(size)))).toBeLessThanOrEqual(1024 * 1024);
    });
  });

  it("takes a picture up to the endpoint's size exactly, its padding left out", () => {
    expect(claudeImageType(pngImg(8 * 1024 * 1024))).toBe("image/png");
    expect(claudeImageType(pngImg(8 * 1024 * 1024 + 1))).toBeNull();
  });
});

describe("a cut tool output and the whole of it", () => {
  const omoRes = (id: string, content: string | { type: string; text: string }[]) => jsonlNl(oToolRes(id, content));

  it("keeps the call id of an output cut for the page, and finds the whole one by it", () => {
    withTempDir("herdr-output-", (dir) => {
      const long = "x".repeat(9_000);
      const claude = jsonl(
        cAsst([cToolUse("toolu_long", "Bash", { command: "big" }), cToolUse("toolu_short", "Bash", { command: "small" })], undefined, { timestamp: "2026-09-27T00:00:00Z" }),
        cUser([cToolRes("toolu_long", long), cToolRes("toolu_short", "ok")]),
      );
      const tools = toolParts(parseClaudeTranscript(claude));
      expect(tools.map((tool) => [tool.output_ref, tool.output_size])).toEqual([["toolu_long", 9_000], [undefined, undefined]]);
      expect(tools[0]!.output.length).toBeLessThan(4_100);
      writeFiles(dir, {
        "claude.jsonl": claude,
        "omp.jsonl": omoRes("call_1", long),
        "codex.jsonl": jsonl({ type: "response_item", payload: { type: "function_call_output", call_id: "call_x", output: long } }),
        "kimi.jsonl": jsonl(
          { type: "context.append_loop_event", event: { type: "tool.call", toolCallId: "tool_long", name: "Bash", args: { command: "big" } } },
          { type: "context.append_loop_event", event: { type: "tool.result", toolCallId: "tool_long", result: { output: long } } },
        ),
      });
      const claudePath = join(dir, "claude.jsonl"), omp = join(dir, "omp.jsonl"), codex = join(dir, "codex.jsonl"), kimi = join(dir, "kimi.jsonl");
      expect(transcriptToolOutput("claude-transcript", claudePath, "toolu_long")).toBe(long);
      expect(transcriptToolOutput("claude-transcript", claudePath, "toolu_none")).toBeNull();
      expect(transcriptToolOutput("claude-transcript", claudePath, "../etc")).toBeNull();
      expect(transcriptToolOutput("omp-transcript", omp, "call_1")).toBe(long);
      expect(transcriptToolOutput("omo-transcript", omp, "call_1")).toBe(long);
      appendFileSync(omp, omoRes("call_2", "x".repeat(17 * 1024 * 1024)));
      expect(transcriptToolOutput("omo-transcript", omp, "call_2")).toBeNull();
      expect(transcriptToolOutput("codex-transcript", codex, "call_x")).toBe(long);
      expect(transcriptToolOutput("kimi-transcript", kimi, "tool_long")).toBe(long);
      expect(transcriptToolOutput("kimi-transcript", kimi, "tool_none")).toBeNull();
    });
  });

  it("returns the exact OMO output budget across decoded chunks and content blocks", () => {
    withTempDir("herdr-omo-output-", (dir) => {
      const path = join(dir, "session.jsonl");
      const first = "한\\\n".repeat(300_000), second = "z".repeat(1_500_000);
      for (const [id, content, expected] of [
        ["single", [cText("x".repeat(3_000_000))], `${"x".repeat(2_000_000)}\n… trimmed`],
        ["large", [cText(first), cText(second)], `${(first + second).slice(0, 2_000_000)}\n… trimmed`],
        ["exact", [cText("x".repeat(2_000_000))], "x".repeat(2_000_000)],
        ["over", [cText("x".repeat(2_000_001))], `${"x".repeat(2_000_000)}\n… trimmed`],
      ] as [string, { type: string; text: string }[], string][]) {
        writeFileSync(path, omoRes(id, content));
        expect(transcriptToolOutput("omo-transcript", path, id)).toBe(expected);
      }
    });
  });

  it("ignores records outside the OMO tail and resets output on context clear", () => {
    withTempDir("herdr-omo-tail-", (dir) => {
      const path = join(dir, "session.jsonl");
      writeFileSync(path, omoRes("old", "old output") + omoRes("huge", "x".repeat(17 * 1024 * 1024)) + omoRes("recent", "recent output"));
      expect(transcriptToolOutput("omo-transcript", path, "old")).toBeNull();
      expect(transcriptToolOutput("omo-transcript", path, "huge")).toBeNull();
      expect(transcriptToolOutput("omo-transcript", path, "recent")).toBe("recent output");
      appendFileSync(path, jsonlNl(oCustom("context_clear")));
      expect(transcriptToolOutput("omo-transcript", path, "recent")).toBeNull();
      appendFileSync(path, omoRes("recent", "after clear"));
      expect(transcriptToolOutput("omo-transcript", path, "recent")).toBe("after clear");
    });
  });

  it("reads a whole OMO record that starts exactly where the tail window does", () => {
    withTempDir("herdr-omo-edge-", (dir) => {
      const path = join(dir, "session.jsonl");
      writeFileSync(path, `${"x".repeat(64 * 1024 - 1)}\n${omoRes("edge", "at the edge")}`);
      fs.truncateSync(path, TRANSCRIPT_WINDOW_BYTES + 64 * 1024 - 1);
      appendFileSync(path, "\n");
      expect(transcriptToolOutput("omo-transcript", path, "edge")).toBe("at the edge");
    });
  });

  it("bounds total OMO output reads to the transcript tail", async () => {
    await withTempDir("herdr-omo-io-", (dir) => withSpies((track) => {
      const path = join(dir, "session.jsonl");
      writeFileSync(path, omoRes("old", "outside"));
      fs.truncateSync(path, 128 * 1024 * 1024);
      appendFileSync(path, `\n${omoRes("recent", "inside")}`);
      const original = fs.readSync;
      let bytes = 0;
      track(spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
        const got = original(...args); bytes += got; return got;
      }) as typeof fs.readSync));
      for (const [id, expected] of [["recent", "inside"], ["old", null]] as const) {
        bytes = 0;
        expect(transcriptToolOutput("omo-transcript", path, id)).toBe(expected);
        expect(bytes).toBeGreaterThan(0);
        expect(bytes).toBeLessThanOrEqual(2 * TRANSCRIPT_WINDOW_BYTES + 1024);
      }
    }));
  });
});

it("preserves literal paste lookalikes, partial wrappers and mismatched ids", () => {
  for (const text of [
    '<pasted_content id="a">\nverbatim\n</pasted_content id="b">',
    "<pasted_content>\nverbatim\n</pasted_content>",
    '<pasted_content id="a">verbatim</pasted_content id="a">',
    '<pasted_content id="a">\nunfinished',
    "\n\nordinary prompt\n",
  ]) expect(unwrapPastes(text)).toBe(text);
  expect(unwrapPastes('before\n<pasted_content id="a_1">\r\nfirst\r\n</pasted_content id="a_1">\nafter')).toBe("before\nfirst\nafter");
});

it("incrementally reads one growing Codex task across split UTF-8, partial records and a rewrite", () => {
  withTempDir("herdr-codex-growing-", (root) => {
    const path = join(root, "live.jsonl"), cold = join(root, "cold.jsonl");
    const records = [
      { type: "event_msg", payload: { type: "task_started" } },
      { type: "event_msg", timestamp: "2026-09-27T00:00:00Z", payload: { type: "user_message", message: "한글 👋" } },
      { type: "turn_context", payload: { model: "model-a", effort: "high" } },
      ...Array.from({ length: 30 }, (_, n) => [
        { type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: `c${n}`, arguments: '{"cmd":"ls"}' } },
        { type: "response_item", payload: { type: "function_call_output", call_id: `c${n}`, output: "x".repeat(5000) } },
      ]).flat(),
      { type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "끝났어요" }] } },
    ];
    const whole = Buffer.from(jsonl(...records));
    writeFileSync(path, "");
    for (let at = 0, step = 1; at < whole.length; step = (step * 13) % 571 + 1) {
      const next = whole.subarray(at, at + step * 7);
      appendFileSync(path, next); at += next.length;
      writeFileSync(cold, whole.subarray(0, at));
      const live = codexPage(path), reference = codexPage(cold);
      expect(live.turns).toEqual(reference.turns);
      expect(live.metadata).toEqual(reference.metadata);
    }
    const original = codexPage(path);
    writeFileSync(path, whole.toString("utf8").replace("model-a", "model-b"));
    touchAhead(path);
    expect(codexPage(path).metadata.model).toBe("model-b");
    expect(original.metadata.model).toBe("model-a");
    writeFileSync(path, jsonl(...records.slice(0, 2)));
    expect(codexPage(path).turns).toHaveLength(1);
  });
});

const seqPrompt = (n: number, text = `prompt ${n}`) =>
  jsonlNl(cUser(text, { uuid: `u${n}`, parentUuid: n ? `u${n - 1}` : null, timestamp: "2026-11-06T00:00:00.000Z" }));
const NULL_IMG = "00000000-0000-0000-0000-000000000000:0";

it("keeps a transcript's history_id across a touch that leaves its bytes alone", () => {
  withTranscriptDir("herdr-claude-touch-", (_root, path) => {
    const id = () => claudePage(path).history_id;
    writeFileSync(path, seqPrompt(0, "alpha") + seqPrompt(1, "bravo"));
    const base = id();
    touchAhead(path, 1); expect(id()).toBe(base);
    appendFileSync(path, seqPrompt(2, "charlie")); expect(id()).toBe(base);
    touchAhead(path, 2); expect(id()).toBe(base);
    writeFileSync(path, readFileSync(path, "utf8").replace("alpha", "alphA"));
    touchAhead(path, 3);
    const rewritten = id();
    expect(rewritten).not.toBe(base);
    touchAhead(path, 4); expect(id()).toBe(rewritten);
    forgetTranscriptState(); expect(id()).toBe(base);
  });
});

it("keeps a transcript's history_id across a touch after an image lookup saw it grow", async () => {
  await withTranscriptDir("herdr-claude-touch-image-", async (_root, path) => {
    const id = () => claudePage(path).history_id;
    writeFileSync(path, seqPrompt(0));
    const base = id();
    appendFileSync(path, seqPrompt(1));
    expect(await transcriptImageAsync(path, NULL_IMG)).toBeNull();
    touchAhead(path);
    expect(id()).toBe(base);
  });
});

it("changes a transcript's history_id when its first bytes are rewritten while it grows", async () => {
  await withTranscriptDir("herdr-claude-grow-rewrite-", async (_root, path) => {
    const id = () => claudePage(path).history_id;
    writeFileSync(path, seqPrompt(0, "alpha") + seqPrompt(1, "bravo"));
    const base = id();
    writeFileSync(path, seqPrompt(0, "ALPHA") + seqPrompt(1, "bravo") + seqPrompt(2, "charlie"));
    const grown = id();
    expect(grown).not.toBe(base);
    writeFileSync(path, seqPrompt(0, "alpha") + seqPrompt(1, "bravo") + seqPrompt(2, "charlie"));
    touchAhead(path);
    const restored = id();
    expect(restored).not.toBe(grown);
    writeFileSync(path, seqPrompt(0, "ALPHA") + seqPrompt(1, "bravo") + seqPrompt(2, "charlie") + seqPrompt(3, "delta"));
    expect(await transcriptImageAsync(path, NULL_IMG)).toBeNull();
    expect(id()).not.toBe(restored);
  });
});

/**
 * A link can be made here (Windows wants a privilege for one) and an open can refuse it (O_NOFOLLOW,
 * which Windows does not have: there the transcript readers follow links alike).
 */
const linksRefused = fs.constants.O_NOFOLLOW !== undefined && withTempDir("herdr-link-probe-", (probe) => {
  try { symlinkSync(probe, join(probe, "link")); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "EPERM") return false; throw error; }
});

it.skipIf(!linksRefused)("never digests a transcript reached through a link, so its touch counts as a rewrite", () => {
  withTranscriptDir("herdr-claude-touch-link-", (root, link) => {
    const path = join(root, "target.jsonl");
    writeFileSync(path, seqPrompt(0, "alpha"));
    symlinkSync(path, link);
    const base = claudePage(link).history_id;
    touchAhead(path);
    expect(claudePage(link).history_id).not.toBe(base);
  });
});

describe("a page read that settles its transcript's revision off the event loop", () => {
  const tmp = tempTracker("herdr-settle-");
  const spies = spyTracker();
  let root: string, path: string;
  const pane = { pane_id: "cmd-settle", agent: "cmd", agent_status: "idle", cwd: "" } as HerdrPane;
  let snapshots: { mock: { calls: unknown[] } };
  const sessionHead = (id = "cmd-settle") => jsonlNl(oSession(id));
  const msg = (id: string, parentId: string | null, content: string) => jsonlNl(oMsg("user", content, { id, parentId }));
  const omoResLine = (id: string, text: string) => jsonlNl(oToolRes(id, text));
  const readPane = (opts?: Parameters<typeof paneConversation>[2]) => paneConversation(pane.pane_id, undefined, opts);

  beforeEach(() => {
    root = tmp.make();
    path = join(root, "session.jsonl");
    writeFileSync(path, sessionHead() + msg("u1", null, "hello"));
    pane.cwd = root;
    snapshots = spies.add(spyOn(herdr, "sessionSnapshot").mockResolvedValue({ panes: [pane], agents: [pane] } as unknown as SessionSnapshot));
    spies.add(spyOn(cmd, "cmdTranscriptPath").mockResolvedValue({ path }));
    spies.add(spyOn(herdr, "herdrRpc").mockResolvedValue({ process_info: { foreground_processes: [] } } as never));
  });
  afterEach(() => { spies.restore(); forgetTranscriptState(); tmp.cleanup(); });

  const wrapOpen = (onHandle?: (handle: fsp.FileHandle) => Promise<void> | void, onBefore?: () => Promise<void> | void) => {
    const { open } = fsp;
    return spies.add(spyOn(fsp, "open").mockImplementation((async (...args: Parameters<typeof fsp.open>) => {
      if (args[0] === path && onBefore) await onBefore();
      const handle = await open(...args);
      if (args[0] === path && onHandle) await onHandle(handle);
      return handle;
    }) as typeof fsp.open));
  };

  const holdFirstStat = () => {
    const { lstat } = fsp;
    const gate = Promise.withResolvers<void>(), holding = Promise.withResolvers<void>();
    let first = true;
    const hold = async <T>(stats: T): Promise<T> => { if (first) { first = false; holding.resolve(); await gate.promise; } return stats; };
    spies.add(spyOn(fsp, "lstat").mockImplementation((async (...args: Parameters<typeof fsp.lstat>) => {
      const stats = await lstat(...args);
      return args[0] === path ? hold(stats) : stats;
    }) as typeof fsp.lstat));
    wrapOpen((handle) => {
      const stat = handle.stat.bind(handle);
      handle.stat = (async (...rest: Parameters<typeof stat>) => hold(await stat(...rest))) as typeof handle.stat;
    });
    return { holding: holding.promise, release: () => gate.resolve() };
  };

  const appendOnSecondStat = (shouldAppend: (writes: number) => boolean) => {
    const state = { writes: 0 };
    const spy = wrapOpen((handle) => {
      const stat = handle.stat.bind(handle);
      let stats = 0;
      handle.stat = (async (...rest: Parameters<typeof stat>) => {
        const taken = await stat(...rest);
        if (++stats === 2 && shouldAppend(state.writes)) {
          state.writes++;
          appendFileSync(path, msg(`w${state.writes}`, state.writes === 1 ? "u1" : `w${state.writes - 1}`, "more"));
        }
        return taken;
      }) as typeof handle.stat;
    });
    return { state, spy };
  };

  const onFirstClose = (action: () => void) => {
    const state = { count: 0 };
    wrapOpen((handle) => {
      const close = handle.close.bind(handle);
      handle.close = (async () => { await close(); if (state.count++ === 0) action(); }) as typeof handle.close;
    });
    return state;
  };

  const folders = (own: string, foreign?: string) => {
    mkdirSync(join(root, "project"));
    path = join(root, "project", "session.jsonl");
    writeFileSync(path, own);
    if (foreign !== undefined) { mkdirSync(join(root, "elsewhere")); writeFileSync(join(root, "elsewhere", "session.jsonl"), foreign); }
    spies.add(spyOn(cmd, "cmdTranscriptPath").mockResolvedValue({ path }));
  };

  const swapOpens = (shouldSwap: (open: number) => boolean = () => true) => {
    const { counts, spy } = spySwapOpenSync(path, join(root, "project"), join(root, "elsewhere"), join(root, "away"), shouldSwap);
    spies.add(spy);
    return counts;
  };

  const setupOmoPane = (paneId: string, content: string, otherContent?: string) => {
    const omoPane = { pane_id: paneId, agent: "pi", agent_status: "idle", cwd: root } as HerdrPane;
    const other = join(root, "other.jsonl");
    writeFileSync(path, content);
    if (otherContent !== undefined) writeFileSync(other, otherContent);
    const session = spies.add(spyOn(omo, "omoSessionForPane").mockResolvedValue({ path, pending: null }));
    spies.add(spyOn(herdr, "sessionSnapshot").mockResolvedValue({ panes: [omoPane], agents: [omoPane] } as unknown as SessionSnapshot));
    spies.add(spyOn(herdr, "herdrRpc").mockResolvedValue({ process_info: { foreground_processes: [{ argv: ["node", "/home/u/.nvm/versions/node/v24.18.0/bin/omo"] }] } } as never));
    return { omoPane, other, session };
  };

  const linkTranscript = () => {
    const target = join(root, "target.jsonl");
    fs.renameSync(path, target);
    symlinkSync(target, path);
    return target;
  };

  it("keeps the newer revision when an older stat of the transcript answers last", async () => {
    const base = await readPane();
    const stat = holdFirstStat(), older = readPane();
    await stat.holding;
    appendFileSync(path, msg("u2", "u1", "again"));
    const newer = await readPane();
    expect(newer.history_id).toBe(base.history_id);
    stat.release();
    expect((await older).history_id).toBe(base.history_id);
    expect((await readPane({ since: newer.cursor! })).history_id).toBe(base.history_id);
  });

  it.each([
    { name: "records nothing for a pane closed while its transcript settled", mode: "close" as const, extra: 0 },
    { name: "records nothing for a pane closed while its transcript settled, however many panes close after it", mode: "close" as const, extra: 200 },
    { name: "answers nothing from a pane bound to another transcript while its transcript settled", mode: "rebind-seen" as const, extra: 0 },
    { name: "answers nothing from a pane rebound while its transcript settled, though nothing in Ovis looked at the pane meanwhile", mode: "rebind" as const, extra: 0 },
    { name: "answers nothing from a herdr session left while its transcript settled", mode: "socket" as const, extra: 0 },
  ])("$name", async ({ mode, extra }) => {
    const other = join(root, "other.jsonl");
    if (mode.startsWith("rebind")) writeFileSync(other, sessionHead("cmd-other") + msg("o1", null, "elsewhere"));
    const stat = holdFirstStat(), read = readPane();
    await stat.holding;
    if (mode === "close") {
      forgetPaneTranscriptState(pane.pane_id);
      for (let i = 0; i < extra; i++) forgetPaneTranscriptState(`cmd-closed-${i}`);
    } else if (mode === "socket") {
      spies.add(spyOn(herdr, "herdrSocketPath").mockReturnValue(join(root, "other-session.sock")));
    } else {
      spies.add(spyOn(cmd, "cmdTranscriptPath").mockResolvedValue({ path: other }));
      if (mode === "rebind-seen") expect((await paneTranscript(pane.pane_id)).path).toBe(other);
    }
    stat.release();
    await expect(read).rejects.toMatchObject({ name: "ConversationUnavailable", message: "no_session_id" });
  });

  it("asks herdr for the pane twice per read: to resolve it, and again once its transcript settled", async () => {
    await readPane();
    appendFileSync(path, msg("u2", "u1", "again"));
    const before = snapshots.mock.calls.length;
    await readPane();
    expect(snapshots.mock.calls.length - before).toBe(2);
  });

  it("parses an actively written transcript only once its revision settled", async () => {
    const base = await readPane();
    const parses = spies.add(spyOn(piTree, "piAbandonedTurns"));
    const { state } = appendOnSecondStat((w) => w < 2);
    const answer = await readPane();
    expect(state.writes).toBe(2);
    expect(answer.history_id).toBe(base.history_id);
    expect(parses).toHaveBeenCalledTimes(1);
  });

  it("never answers the old history for a transcript rewritten in place and grown that keeps growing through every settle", async () => {
    const base = await readPane();
    writeFileSync(path, sessionHead() + msg("u1", null, "HELLO, rewritten"));
    const { state, spy } = appendOnSecondStat(() => true);
    expect(await readPane().catch((e: unknown) => e)).toBeInstanceOf(ConversationReadPending);
    expect(state.writes).toBe(3);
    spy.mockRestore();
    expect((await readPane()).history_id).not.toBe(base.history_id);
  });

  it("answers a transcript written to through every settle of two polls on the second, under another history", async () => {
    const base = await readPane();
    const { state } = appendOnSecondStat(() => true);
    await expect(readPane()).rejects.toBeInstanceOf(ConversationReadPending);
    expect((await readPane()).history_id).not.toBe(base.history_id);
    expect(state.writes).toBe(6);
  });

  it("answers a transcript written to through every settle under one history after its first pending poll, and sees a rewrite once writes stop", async () => {
    const base = await readPane();
    let writing = true;
    const { state } = appendOnSecondStat(() => writing);
    const polls: (string | "pending")[] = [];
    for (let poll = 0; poll < 5; poll++) {
      try { polls.push((await readPane()).history_id); }
      catch (error) { if (!(error instanceof ConversationReadPending)) throw error; polls.push("pending"); }
    }
    expect(state.writes).toBe(15);
    const answered = polls.findIndex((poll) => poll !== "pending");
    expect(answered).toBeGreaterThanOrEqual(0);
    expect(answered).toBeLessThanOrEqual(1);
    const history = polls[answered] ?? "";
    expect(history).not.toBe(base.history_id);
    expect(polls.slice(answered)).toEqual(polls.slice(answered).map(() => history));
    writing = false;
    expect((await readPane()).history_id).toBe(history);
    writeFileSync(path, `${sessionHead()}${msg("u1", null, "HELLO, rewritten")}${"x".repeat(4096)}\n`);
    expect((await readPane()).history_id).not.toBe(history);
  });

  it("never digests another agent's transcript that a folder swapped in after authorization puts at the path", async () => {
    folders(sessionHead() + msg("u1", null, "hello"), sessionHead("cmd-foreign") + msg("f1", null, "another agent's secret"));
    const project = join(root, "project"), elsewhere = join(root, "elsewhere"), away = join(root, "away");
    const foreign = fs.statSync(join(elsewhere, "session.jsonl")).ino;
    const base = await readPane();
    let swapped = false, swaps = 0;
    const swap = () => { if (swaps++ > 0) return; renameSync(project, away); renameSync(elsewhere, project); swapped = true; };
    const read: number[] = [];
    const { lstat } = fsp, { statSync } = fs;
    spies.add(spyOn(fsp, "lstat").mockImplementation((async (...args: Parameters<typeof fsp.lstat>) => { if (args[0] === path) swap(); return lstat(...args); }) as typeof fsp.lstat));
    wrapOpen(async (handle) => {
      const { ino } = await handle.stat(), reading = handle.read.bind(handle);
      handle.read = ((...rest: Parameters<typeof reading>) => { read.push(ino); return reading(...rest); }) as typeof handle.read;
    }, swap);
    spies.add(spyOn(fs, "statSync").mockImplementation(((...args: Parameters<typeof fs.statSync>) => {
      if (swapped && args[0] === path) { swapped = false; renameSync(project, elsewhere); renameSync(away, project); }
      return statSync(...args);
    }) as typeof fs.statSync));
    const answer = await readPane();
    expect(swaps).toBeGreaterThan(0);
    expect(read).not.toContain(foreign);
    expect(answer.history_id).toBe(base.history_id);
    expect(JSON.stringify(answer.turns)).not.toContain("secret");
  });

  it.each([
    {
      name: "answers nothing from another agent's transcript that a folder swap puts at the path between the settle and the page read",
      foreign: true,
      mutate: () => { renameSync(join(root, "project"), join(root, "away")); renameSync(join(root, "elsewhere"), join(root, "project")); },
    },
    {
      name: "answers a pending read, not the new file, when the agent replaces its transcript by atomic rename between the settle and the page read",
      foreign: false,
      mutate: () => {
        const next = join(root, "project", "session.jsonl.tmp");
        writeFileSync(next, sessionHead() + msg("u1", null, "hello") + msg("u2", "u1", "rewritten"));
        renameSync(next, path);
      },
    },
    {
      name: "never answers another session's transcript renamed over the pane's own in its folder between the settle and the page read",
      foreign: false,
      mutate: () => {
        const other = join(root, "project", "other-session.jsonl");
        writeFileSync(other, sessionHead("cmd-foreign") + msg("f1", null, "another session's secret"));
        renameSync(other, path);
      },
    },
  ])("$name", async ({ foreign, mutate }) => {
    folders(sessionHead() + msg("u1", null, "hello"), foreign ? sessionHead("cmd-foreign") + msg("f1", null, "another agent's secret") : undefined);
    await readPane();
    const state = onFirstClose(mutate);
    await expect(readPane()).rejects.toBeInstanceOf(ConversationReadPending);
    expect(state.count).toBe(1);
  });

  it.each([
    {
      name: "answers nothing from another agent's transcript that a folder swap puts at the path only while the page read opens it",
      own: () => sessionHead("cmd-ownses") + msg("u1", null, "the pane's own words"),
      foreign: () => sessionHead("cmd-foreig") + msg("u1", null, "PI FOREIGN SECRET..."),
      shouldSwap: () => true,
    },
    {
      name: "answers nothing from another agent's branch index that a folder swap puts at the path for an open after the verified one",
      own: () => sessionHead("cmd-ownses") + msg("u1", null, "own words ".repeat(30)),
      foreign: () => sessionHead("cmd-foreig") + jsonlNl({ type: "branch_summary", id: "s1", parentId: null, summary: "PI FOREIGN SECRET" }, oMsg("user", "hi", { id: "u2", parentId: "s1" })),
      shouldSwap: (open: number) => open > 0,
    },
  ])("$name", async ({ own, foreign, shouldSwap }) => {
    folders(own(), foreign());
    const counts = swapOpens(shouldSwap);
    const answer: unknown = await readPane().catch((error: unknown) => error);
    expect(counts.swaps).toBeGreaterThan(0);
    expect(JSON.stringify(answer)).not.toContain("FOREIGN");
    expect(answer).toBeInstanceOf(ConversationReadPending);
  });

  it.skipIf(process.platform !== "linux")("is pending, never waits, where a folder swap puts a FIFO at the path for an open after the verified one", async () => {
    folders(sessionHead("cmd-ownses") + msg("u1", null, "own words"), "");
    rmSync(join(root, "elsewhere", "session.jsonl"));
    execFileSync("mkfifo", [join(root, "elsewhere", "session.jsonl")]);
    const counts = swapOpens((open) => open > 0);
    await expect(readPane()).rejects.toBeInstanceOf(ConversationReadPending);
    expect(counts.swaps).toBeGreaterThan(0);
  });

  it("answers no tool output from another agent's transcript that a folder swap puts at the path around the lookup's opens", async () => {
    const res = (id: string, text: string) => sessionHead(id) + jsonlNl(oToolRes("call_1", text, undefined, { id: "a1", parentId: null }));
    folders(res("cmd-ownses", "the pane's own output"), res("cmd-foreig", "PI FOREIGN SECRET...."));
    expect(await toolOutput(pane.pane_id, "call_1")).toBe("the pane's own output");
    const counts = swapOpens(() => true);
    expect(await toolOutput(pane.pane_id, "call_1")).toBeNull();
    expect(counts.swaps).toBeGreaterThan(0);
  });

  it("settles again off the event loop a transcript touched between its settle and its page read", async () => {
    const base = await readPane();
    const { statSync } = fs;
    const order: string[] = [];
    let touched = false;
    const timer = Promise.withResolvers<void>();
    spies.add(spyOn(fs, "statSync").mockImplementation(((...args: Parameters<typeof fs.statSync>) => {
      if (!touched && args[0] === path) {
        touched = true;
        touchAhead(path);
        setTimeout(() => { order.push("timer"); timer.resolve(); }, 0);
      }
      return statSync(...args);
    }) as typeof fs.statSync));
    wrapOpen(undefined, async () => { if (touched) await timer.promise; });
    const answer = await readPane();
    order.push("answered");
    expect(order).toEqual(["timer", "answered"]);
    expect(answer.history_id).toBe(base.history_id);
  });

  it.each([
    { name: "answers no tool output for an OmO pane closed while its transcript settled", paneId: "omo-settle", first: "x".repeat(9_000), mode: "forget" as const },
    { name: "answers no tool output for an OmO pane seen bound to another session while its transcript settled", paneId: "omo-rebound", first: "old session", mode: "rebind-seen" as const },
    { name: "answers no tool output for an OmO pane rebound while its transcript settled, though nothing in Ovis looked at the pane meanwhile", paneId: "omo-unseen", first: "old session", mode: "rebind-unseen" as const },
    { name: "answers no tool output, not an error, for an OmO transcript replaced by rename while it settled", paneId: "omo-replaced", first: "old file", mode: "rename" as const },
  ])("$name", async ({ paneId, first, mode }) => {
    const { omoPane, other, session } = setupOmoPane(paneId, omoResLine("call_1", first), omoResLine("call_2", "new session"));
    expect(await toolOutput(omoPane.pane_id, "call_1")).toBe(first);
    const stat = holdFirstStat(), output = toolOutput(omoPane.pane_id, "call_1");
    await stat.holding;
    if (mode === "forget") forgetPaneTranscriptState(omoPane.pane_id);
    else if (mode === "rename") { writeFileSync(`${path}.next`, omoResLine("call_1", "new file")); renameSync(`${path}.next`, path); }
    else {
      session.mockResolvedValue({ path: other, pending: null });
      if (mode === "rebind-seen") expect((await paneTranscript(omoPane.pane_id)).path).toBe(other);
    }
    stat.release();
    expect(await output).toBeNull();
  });

  it("answers no tool output for an OmO pane another read saw bound to another session while it was resolved for the last time", async () => {
    const { omoPane, other, session } = setupOmoPane("omo-last", omoResLine("call_1", "old session"), omoResLine("call_2", "new session"));
    expect(await toolOutput(omoPane.pane_id, "call_1")).toBe("old session");
    const last = Promise.withResolvers<{ path: string; pending: null }>(), began = Promise.withResolvers<void>();
    session.mockResolvedValueOnce({ path, pending: null }).mockImplementationOnce(() => { began.resolve(); return last.promise; });
    const output = toolOutput(omoPane.pane_id, "call_1");
    await began.promise;
    session.mockResolvedValue({ path: other, pending: null });
    expect((await paneTranscript(omoPane.pane_id)).path).toBe(other);
    last.resolve({ path, pending: null });
    expect(await output).toBeNull();
    session.mockResolvedValue({ path, pending: null });
    expect(await toolOutput(omoPane.pane_id, "call_1")).toBe("old session");
  });

  it.skipIf(!linksRefused)("never opens a transcript reached through a link off the event loop", async () => {
    const target = linkTranscript(), opened: unknown[] = [];
    const { open } = fsp;
    spies.add(spyOn(fsp, "open").mockImplementation((async (...args: Parameters<typeof fsp.open>) => { opened.push(args[0]); return open(...args); }) as typeof fsp.open));
    const base = (await readPane()).history_id;
    touchAhead(target);
    expect((await readPane()).history_id).not.toBe(base);
    expect(opened).not.toContain(path);
  });

  it.skipIf(!linksRefused)("settles a transcript reached through a link once per read, not once per settle it may take", async () => {
    const { statSync } = fs;
    let checks = 0;
    spies.add(spyOn(fs, "statSync").mockImplementation(((...args: Parameters<typeof fs.statSync>) => {
      if (args[0] === path && new Error().stack?.includes("stillAuthorized")) checks++;
      return statSync(...args);
    }) as typeof fs.statSync));
    const target = linkTranscript(), linked = await readPane();
    touchAhead(target);
    checks = 0;
    expect((await readPane()).history_id).not.toBe(linked.history_id);
    expect(checks).toBe(2);
  });

  it.skipIf(!linksRefused)("never answers a linked transcript's old history once it is rewritten in place and grown", async () => {
    const target = linkTranscript(), base = await readPane();
    writeFileSync(target, sessionHead() + msg("u1", null, "HELLO, rewritten"));
    expect((await readPane()).history_id).not.toBe(base.history_id);
  });

  it.skipIf(!linksRefused)("answers a transcript replaced by a link to itself and appended to, under another history", async () => {
    const base = await readPane(), target = linkTranscript();
    appendFileSync(target, msg("u2", "u1", "again"));
    const answer = await readPane();
    expect(answer.history_id).not.toBe(base.history_id);
    expect((await readPane()).history_id).toBe(answer.history_id);
  });

  it("lets the event loop run while a page read digests a touched transcript", async () => {
    const gate = Promise.withResolvers<void>(), holding = Promise.withResolvers<string>();
    try {
      const base = (await readPane()).history_id;
      touchAhead(path);
      wrapOpen(undefined, async () => { holding.resolve("held"); await gate.promise; });
      let settled = false;
      const pending = readPane().finally(() => { settled = true; });
      expect(await Promise.race([holding.promise, pending.then(() => "answered", () => "failed")])).toBe("held");
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(settled).toBe(false);
      gate.resolve();
      expect((await pending).history_id).toBe(base);
    } finally { gate.resolve(); }
  });
});

it("expands inherited Codex tool output without exposing output discarded by a backtrack", () => {
  withTempDir("herdr-tool-history-", (home) => {
    const dir = "sessions/2026/09/30", thread = "11111111-1111-4111-8111-111111111111";
    const line = (type: string, payload: unknown) => jsonlNl({ type, payload });
    const meta = (extra = {}) => line("session_meta", { id: thread, source: "cli", thread_source: "user", ...extra });
    const long = "inherited output ".repeat(1000);
    const kept = meta() + line("event_msg", { type: "user_message", message: "earlier request" })
      + line("response_item", { type: "function_call", name: "exec_command", call_id: "kept", arguments: "{}" })
      + line("response_item", { type: "function_call_output", call_id: "kept", output: long });
    writeFiles(home, {
      [`${dir}/rollout-2026-09-30T01-00-00-${thread}.jsonl`]: kept + line("response_item", { type: "function_call_output", call_id: "discarded", output: "discarded output" }),
      [`${dir}/rollout-2026-09-30T01-00-01-${thread}_1.jsonl`]: meta({ history_base: { thread_id: thread, end_ordinal_exclusive: 4, end_byte_offset: Buffer.byteLength(kept) } })
        + line("response_item", { type: "function_call_output", call_id: "current", output: "current output" }),
    });
    const parent = join(home, dir, `rollout-2026-09-30T01-00-00-${thread}.jsonl`), leaf = join(home, dir, `rollout-2026-09-30T01-00-01-${thread}_1.jsonl`);
    expect(toolParts(codexPage(leaf, {}, home).turns).some((p) => p.output_ref === "kept")).toBe(true);
    expect(transcriptToolOutput("codex-transcript", leaf, "kept", home)).toBe(long);
    expect(transcriptToolOutput("codex-transcript", leaf, "current", home)).toBe("current output");
    expect(transcriptToolOutput("codex-transcript", leaf, "discarded", home)).toBeNull();
    rmSync(parent);
    mkdirSync(parent);
    expect(transcriptToolOutput("codex-transcript", leaf, "current", home)).toBe("current output");
  });
});

describe("Agy native ledger through shared paging", () => {
  const SESSION = "00000000-0000-4000-8000-000000000001";
  const FOOTER = " ? for shortcuts   Gemini 3.8 Flash \u00b7 high\n";
  const tmp = tempTracker("herdr-agy-unit-");
  const spies = spyTracker();
  let root: string, path: string, db: Database;

  const row = (step_index: number, type: string, content = "", extra = {}) => jsonlNl({ step_index, type, status: "DONE", created_at: "2026-01-01T00:00:00Z", content, ...extra });
  const add = (index: number, type: string, content = "", extra = {}) => { db.query("INSERT OR REPLACE INTO steps(idx) VALUES (?)").run(index); appendFileSync(path, row(index, type, content, extra)); };
  const page = () => agyTranscriptPage(path);
  const pageErr = () => page().catch((e: unknown) => e);
  const conv = (paneId: string, opts?: Parameters<typeof paneConversation>[2]) => paneConversation(paneId, undefined, opts);
  const convErr = (paneId: string, opts?: Parameters<typeof paneConversation>[2]) => conv(paneId, opts).catch((e: unknown) => e);
  const expectActivity = async (expected: "idle" | "thinking" | "working") => expect((await page()).activity).toBe(expected);
  const duringCatalog = (call: number, during: () => void) => {
    let calls = 0;
    const spy = spies.add(spyOn(filePool, "fileTask").mockImplementation(async (task) => {
      if (task.op !== "agy-catalog") throw new Error(`unexpected ${task.op}`);
      if (++calls === call) during();
      return agyCatalogRows(task.path) as never;
    }));
    return { spy, reset: () => { calls = 0; } };
  };
  const mockAgyPane = (paneId: string, opts: {
    session?: string; status?: string; resolvedPath?: string | null; withScroll?: boolean;
    scroll?: () => Record<string, unknown> | undefined;
    foreground?: () => unknown[];
    onRead?: () => string;
  } = {}) => {
    const pane = { pane_id: paneId, cwd: root, foreground_cwd: root, agent: "agy", agent_status: opts.status ?? "idle" } as HerdrPane;
    const session = opts.session ?? SESSION;
    spies.add(spyOn(herdr, "sessionSnapshot").mockImplementation(async () => ({ panes: [pane], agents: [], layouts: [], tabs: [], workspaces: [], protocol: 1, version: "test" }) as unknown as SessionSnapshot));
    const store = opts.resolvedPath === null ? undefined : spies.add(spyOn(agyStore, "resolveAgyStore").mockResolvedValue({ root, session, path: opts.resolvedPath ?? path, pid: 2, started: "test" }));
    const hasPaneGet = Boolean(opts.scroll || opts.onRead || opts.withScroll);
    spies.add(spyOn(herdr, "herdrRpc").mockImplementation(async (method: string) => (hasPaneGet && method === "pane.get"
      ? { pane: opts.scroll ? { ...pane, ...(opts.scroll() ? { scroll: opts.scroll() } : {}) } : { ...pane, scroll: { offset_from_bottom: 0, max_offset_from_bottom: 10, viewport_rows: 40 } } }
      : { process_info: { foreground_processes: opts.foreground ? opts.foreground() : [] } }) as never));
    if (opts.onRead) spies.add(spyOn(herdr, "paneRead").mockImplementation(async () => ({ text: opts.onRead!() }) as never));
    return { pane, store };
  };

  beforeEach(() => {
    root = tmp.make();
    path = join(root, "brain", SESSION, ".system_generated", "logs", "transcript_full.jsonl");
    mkdirSync(join(path, ".."), { recursive: true });
    mkdirSync(join(root, "conversations"));
    db = new Database(join(root, "conversations", `${SESSION}.db`));
    db.exec("PRAGMA synchronous = OFF; CREATE TABLE steps(idx INTEGER PRIMARY KEY, status INTEGER NOT NULL DEFAULT 3)");
    writeFileSync(path, "");
    forgetTranscriptState();
  });
  afterEach(() => { spies.restore(); db.close(); forgetTranscriptState(); tmp.cleanup(); });

  it("tracks native turn boundaries without treating each DONE tool step as completion", async () => {
    await expectActivity("idle");
    add(0, "USER_INPUT", "fictional request"); add(1, "EPHEMERAL_MESSAGE", "hidden context");
    await expectActivity("working");
    add(2, "PLANNER_RESPONSE", "", { thinking: "saved reasoning", tool_calls: [{ name: "run_command", args: { CommandLine: "echo fiction" } }] });
    add(3, "GENERIC", "fictional output"); add(4, "EPHEMERAL_MESSAGE", "hidden context");
    await expectActivity("working");
    expect(JSON.stringify((await page()).turns)).not.toContain("saved reasoning");
    add(5, "PLANNER_RESPONSE", "More work", { tool_calls: [{ name: "view_file", args: { AbsolutePath: "/fiction.txt" } }] });
    add(6, "GENERIC", "another output");
    await expectActivity("working");
    add(7, "PLANNER_RESPONSE", "Finished", { tool_calls: [] });
    await expectActivity("idle");
    add(8, "GENERIC", "late result"); add(9, "EPHEMERAL_MESSAGE", "late context");
    await expectActivity("idle");
    add(10, "SYSTEM_MESSAGE", "<SYSTEM_MESSAGE>background task finished</SYSTEM_MESSAGE>");
    await expectActivity("idle");
    add(11, "PLANNER_RESPONSE", "Woke up and finished", { tool_calls: [] });
    await expectActivity("idle");
    add(12, "USER_INPUT", "next turn");
    await expectActivity("working");
    db.exec("DELETE FROM steps WHERE idx >= 12");
    await expectActivity("idle");
    forgetTranscriptState();
    await expectActivity("idle");
  });

  it("ends activity when the person denies a tool, as Agy 1.5.19 then ends the turn", async () => {
    const denied = (what: string) => ({ status: "ERROR", error: `permission check failed for ${what}: user denied permission to run command:\n${what}\nDo not attempt to circumvent this denial.` });
    add(0, "USER_INPUT", "remove the flag");
    add(1, "PLANNER_RESPONSE", "", { tool_calls: [{ name: "run_command", args: { CommandLine: "rm a1.flag" } }] });
    await expectActivity("working");
    add(2, "GENERIC", "Encountered error in step execution: permission check failed", denied("rm a1.flag"));
    await expectActivity("idle");
    forgetTranscriptState();
    await expectActivity("idle");
    add(3, "USER_INPUT", "try a command");
    add(4, "PLANNER_RESPONSE", "", { tool_calls: [{ name: "run_command", args: { CommandLine: "false" } }] });
    add(5, "GENERIC", "Encountered error in step execution", { status: "ERROR", error: "command exited with status 1" });
    await expectActivity("working");
    add(6, "PLANNER_RESPONSE", "", { tool_calls: [{ name: "run_command", args: { CommandLine: "rm a1.flag" } }] });
    add(7, "GENERIC", "Encountered error in step execution: permission check failed", denied("rm a1.flag"));
    await expectActivity("idle");
    add(8, "PLANNER_RESPONSE", "", { tool_calls: [{ name: "view_file", args: { AbsolutePath: "/fiction.txt" } }] });
    await expectActivity("working");
    add(9, "GENERIC", "Encountered error in step execution", { status: "ERROR", error: 'permission check failed for write_file "/fiction.txt": user denied permission for write_file(/fiction.txt)' });
    await expectActivity("idle");
  });

  it("ends activity at the checkpoint a bare /compact writes, as Agy 1.5.19 answers it with nothing else", async () => {
    const request = (text: string) => `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nfictional\n</ADDITIONAL_METADATA>`;
    add(0, "USER_INPUT", request("/compact")); await expectActivity("working");
    add(1, "CHECKPOINT", "# Resuming from a compaction"); await expectActivity("idle");
    add(2, "USER_INPUT", request("/compact then list the files"));
    add(3, "CHECKPOINT", "# Resuming from a compaction"); await expectActivity("working");
  });

  it("ends activity when the person stops a reply, which Agy 1.5.19 keeps only in its database", async () => {
    add(0, "USER_INPUT", "write a long poem");
    db.exec("INSERT INTO steps(idx, status) VALUES (1, 1)");
    const working = await page();
    expect(working.activity).toBe("working");
    db.exec("UPDATE steps SET status = 6 WHERE idx = 1");
    const stopped = await page();
    expect(stopped.activity).toBe("idle");
    expect(stopped.version).not.toBe(working.version);
    forgetTranscriptState(); await expectActivity("idle");
    add(2, "USER_INPUT", "try again"); await expectActivity("working");
    db.exec("DELETE FROM steps WHERE idx >= 2"); await expectActivity("idle");
    db.exec("INSERT INTO steps(idx, status) VALUES (2, 6)"); await expectActivity("idle");
    db.exec("DELETE FROM steps WHERE idx >= 2");
    add(2, "USER_INPUT", "try again");
    add(3, "PLANNER_RESPONSE", "", { tool_calls: [{ name: "run_command", args: { CommandLine: "sleep 99" } }] });
    add(4, "GENERIC", "Tool is running as a background task", { status: "RUNNING" });
    db.exec("UPDATE steps SET status = 6 WHERE idx = 4");
    await expectActivity("working");
  });

  it("does not complete activity from a partial, unadmitted or unfinished planner answer", async () => {
    add(0, "USER_INPUT", "one"); add(1, "PLANNER_RESPONSE", "", { thinking: "saved reasoning" });
    await expectActivity("working");
    add(2, "PLANNER_RESPONSE", "unfinished", { status: "RUNNING" });
    await expectActivity("working");
    db.exec("INSERT INTO steps(idx) VALUES (3)");
    const final = row(3, "PLANNER_RESPONSE", "complete");
    appendFileSync(path, final.slice(0, -2));
    await expectActivity("working");
    appendFileSync(path, final.slice(-2));
    await expectActivity("idle");
    appendFileSync(path, row(4, "USER_INPUT", "export ahead of DB"));
    await expectActivity("idle");
    db.exec("INSERT INTO steps(idx) VALUES (4)");
    await expectActivity("working");
    forgetTranscriptState();
    await expectActivity("working");
  });

  it("renders native messages, multiple planner calls and independent results without guessed pairing", async () => {
    add(0, "USER_INPUT", "<USER_REQUEST>Keep <USER_REQUEST>literal</USER_REQUEST> tags</USER_REQUEST>\n<ADDITIONAL_METADATA>hidden</ADDITIONAL_METADATA>");
    add(1, "EPHEMERAL_MESSAGE", "hidden context");
    add(2, "PLANNER_RESPONSE", "Checking", { tool_calls: [{ name: "run_command", args: { CommandLine: "echo fiction" } }, { name: "view_file", args: { AbsolutePath: "/fiction.txt" } }] });
    add(3, "GENERIC", "independent output");
    add(4, "CHECKPOINT", "not a result");
    add(5, "USER_INPUT", "next");
    const turns = (await page()).turns;
    expect(turns[0]!.parts).toEqual([{ kind: "text", text: "Keep <USER_REQUEST>literal</USER_REQUEST> tags" }]);
    expect(turns[1]!.parts.map((p) => (p.kind === "tool" ? [p.name, p.summary, p.output] : p.kind === "text" ? p.text : p.kind))).toEqual([
      "Checking", ["run_command", "echo fiction", ""], ["view_file", "/fiction.txt", ""], ["Tool output", "Step 3", "independent output"],
    ]);
    expect(turns[2]!.role).toBe("user");
  });

  it("keeps paging and refs stable on append, then rejects them on a DB-only idle rewind", async () => {
    db.transaction(() => { for (let i = 0; i < 51; i++) { add(i * 2, "USER_INPUT", `prompt ${i}`); add(i * 2 + 1, "GENERIC", "x".repeat(5000)); } })();
    const first = await page();
    expect(first.cursor).not.toBeNull();
    const older = await agyTranscriptPage(path, { before: first.cursor! });
    const tool = toolParts(first.turns)[0]!;
    expect(await agyToolOutput(path, tool.output_ref!)).toBe("x".repeat(5000));
    add(102, "USER_INPUT", "append");
    expect((await page()).history_id).toBe(first.history_id);
    expect(await agyTranscriptPage(path, { before: first.cursor! })).toEqual(older);
    db.exec("DELETE FROM steps WHERE idx >= 4");
    const rewound = await page();
    expect(rewound.turns).toHaveLength(4);
    expect(rewound.history_id).not.toBe(first.history_id);
    expect(await agyTranscriptPage(path, { before: first.cursor! }).catch((e: unknown) => e)).toBeInstanceOf(HistoryChanged);
    expect(await agyToolOutput(path, tool.output_ref!)).toBeNull();
    forgetTranscriptState();
    expect((await page()).turns).toEqual(rewound.turns.map((turn) => ({ ...turn, parts: turn.parts.map((part) => (part.kind === "tool" ? { ...part, output_ref: expect.any(String) } : part)) })));
  });

  it("replays repeated/backward indices and allows database-only rows", async () => {
    add(0, "USER_INPUT", "one"); add(1, "PLANNER_RESPONSE", "old");
    db.query("INSERT INTO steps(idx) VALUES (?)").run(2);
    add(3, "USER_INPUT", "two"); add(4, "PLANNER_RESPONSE", "discard");
    const before = await page();
    add(3, "USER_INPUT", "replacement");
    expect((await page()).turns.map((t) => t.parts[0])).toEqual([{ kind: "text", text: "one" }, { kind: "text", text: "old", phase: "final_answer" }, { kind: "text", text: "replacement" }]);
    const revision = (await page()).history_id;
    expect(revision).not.toBe(before.history_id);
    add(4, "PLANNER_RESPONSE", "new");
    expect((await page()).history_id).toBe(revision);
    add(3, "USER_INPUT", "equal repeat");
    expect((await page()).history_id).not.toBe(revision);
    const warm = (await page()).turns;
    forgetTranscriptState();
    expect((await page()).turns).toEqual(warm);
  });

  it("ignores an incomplete tail and does not settle a running row", async () => {
    add(0, "USER_INPUT", "one");
    db.query("INSERT INTO steps(idx) VALUES (1)").run();
    const text = row(1, "PLANNER_RESPONSE", "complete");
    appendFileSync(path, text.slice(0, -3));
    expect((await page()).turns).toHaveLength(1);
    appendFileSync(path, text.slice(-3));
    expect((await page()).turns).toHaveLength(2);
    add(2, "PLANNER_RESPONSE", "unfinished", { status: "RUNNING" });
    expect(JSON.stringify((await page()).turns)).not.toContain("unfinished");
    add(2, "PLANNER_RESPONSE", "finished");
    expect(JSON.stringify((await page()).turns)).toContain("finished");
  });

  it("admits a ledger tail when the DB catches up without changing older cursors", async () => {
    add(0, "USER_INPUT", "first");
    const initial = await page();
    appendFileSync(path, row(1, "PLANNER_RESPONSE", "lagged"));
    expect((await page()).turns).toHaveLength(1);
    db.exec("INSERT INTO steps(idx) VALUES (1)");
    const caughtUp = await page();
    expect(caughtUp.history_id).toBe(initial.history_id);
    expect(caughtUp.turns).toHaveLength(2);
    add(2, "PLANNER_RESPONSE", "partial", { status: "RUNNING" });
    const running = await page();
    add(2, "PLANNER_RESPONSE", "complete");
    expect((await page()).history_id).toBe(running.history_id);
    expect((await agyTranscriptPage(path, { from: `${initial.history_id}:0` })).turns).toHaveLength(2);
  });

  it("never resurrects an observed rewind when replacement DB indices precede their ledger rows", async () => {
    add(0, "USER_INPUT", "kept"); add(1, "GENERIC", "removed".repeat(1000));
    const before = await page();
    db.exec("DELETE FROM steps WHERE idx=1");
    const cut = await page();
    db.exec("INSERT INTO steps(idx) VALUES (1)");
    expect((await page()).turns).toEqual(cut.turns);
    expect((await page()).history_id).toBe(cut.history_id);
    add(1, "GENERIC", "replacement");
    expect(JSON.stringify((await page()).turns)).toContain("replacement");
    expect(JSON.stringify((await page()).turns)).not.toContain("removed");
    const part = before.turns[1]!.parts[0]!;
    if (part.kind !== "tool") throw new Error("missing tool");
    expect(await agyToolOutput(path, part.output_ref!)).toBeNull();
  });

  it("does not hide later turns behind an unfinished or unknown-status historical row", async () => {
    add(0, "USER_INPUT", "first");
    add(1, "GENERIC", "unfinished", { status: "UNKNOWN" });
    expect((await page()).turns).toHaveLength(1);
    add(2, "USER_INPUT", "later"); add(3, "PLANNER_RESPONSE", "answer");
    expect((await page()).turns.map((t) => t.parts[0])).toEqual([{ kind: "text", text: "first" }, { kind: "text", text: "later" }, { kind: "text", text: "answer", phase: "final_answer" }]);
  });

  it("uses the same assistant boundaries in full and paged replay around a skipped user row", async () => {
    add(0, "USER_INPUT", "first"); add(1, "PLANNER_RESPONSE", "before");
    add(2, "USER_INPUT", "hidden", { status: "UNKNOWN" }); add(3, "PLANNER_RESPONSE", "after");
    const full = parseAgyTranscript(row(0, "USER_INPUT", "first") + row(1, "PLANNER_RESPONSE", "before") + row(2, "USER_INPUT", "hidden", { status: "UNKNOWN" }) + row(3, "PLANNER_RESPONSE", "after"));
    expect((await page()).turns).toEqual(full);
    expect(full).toHaveLength(2);
  });

  it("continues a bounded cold scan on the next poll", async () => {
    add(0, "USER_INPUT", "start");
    for (let i = 1; i <= 34; i++) add(i, "EPHEMERAL_MESSAGE", "x".repeat(1024 * 1024));
    add(35, "USER_INPUT", "end");
    expect(await pageErr()).toBeInstanceOf(ConversationUnavailable);
    expect((await page()).turns.at(-1)!.parts[0]).toEqual({ kind: "text", text: "end" });
  });

  it("preserves standalone literal user wrapper text", async () => {
    add(0, "USER_INPUT", "<USER_REQUEST>literal</USER_REQUEST>");
    expect((await page()).turns[0]!.parts[0]).toEqual({ kind: "text", text: "<USER_REQUEST>literal</USER_REQUEST>" });
  });

  it.skipIf(process.platform === "win32")("canonicalizes held locks and never chooses among sessions or unheld files", () => {
    const one = join(root, "presence", `${SESSION}.lock`), two = join(root, "presence", "00000000-0000-4000-8000-000000000002.lock");
    writeFiles(root, { [`presence/${SESSION}.lock`]: "", "presence/00000000-0000-4000-8000-000000000002.lock": "" });
    expect(agyStoreFromLocks([])).toBeNull();
    expect(agyStoreFromLocks([one, two])).toBeNull();
    expect(agyStoreFromLocks([one])?.path).toBe(path);
    symlinkSync(join(root, "presence"), join(root, "alias"));
    const link = join(root, "linked-root"); symlinkSync(root, link);
    expect(agyStoreFromLocks([join(link, "presence", basename(one))])?.path).toBe(path);
  });

  it("keeps output refs when the ledger's state is forgotten while its catalog is read", async () => {
    add(0, "USER_INPUT", "one"); add(1, "GENERIC", "x".repeat(5000));
    duringCatalog(1, () => forgetTranscriptState());
    expect(await agyToolOutput(path, toolParts((await page()).turns)[0]!.output_ref!)).toBe("x".repeat(5000));
  });

  it("passes busy file threads through to both Agy routes, so they answer 503 and not a missing output", async () => {
    add(0, "USER_INPUT", "one"); add(1, "GENERIC", "x".repeat(5000));
    const tool = toolParts((await page()).turns)[0]!;
    spies.add(spyOn(filePool, "fileTask").mockRejectedValue(new filePool.FileBusyError("every file thread is busy")));
    expect(await pageErr()).toBeInstanceOf(filePool.FileBusyError);
    expect(await agyToolOutput(path, tool.output_ref!).catch((e: unknown) => e)).toBeInstanceOf(filePool.FileBusyError);
  });

  it("rejects a page whose ledger is cut while its catalog is read again", async () => {
    add(0, "USER_INPUT", "one");
    duringCatalog(2, () => writeFileSync(path, ""));
    expect(await pageErr()).toBeInstanceOf(ConversationUnavailable);
  });

  it("rejects a page that took a stop the ledger gained a line for while its catalog was read", async () => {
    add(0, "USER_INPUT", "one");
    add(1, "PLANNER_RESPONSE", "", { tool_calls: [{ name: "run_command", args: { CommandLine: "sleep 99" } }] });
    const { spy } = duringCatalog(1, () => {
      db.query("INSERT INTO steps(idx, status) VALUES (2, 6)").run();
      appendFileSync(path, row(2, "GENERIC", "Tool is running as a background task", { status: "RUNNING" }));
    });
    expect(await pageErr()).toBeInstanceOf(ConversationUnavailable);
    spy.mockRestore();
    await expectActivity("working");
  });

  it("reads a longer in-place Agy ledger rewrite after a WAL checkpoint", async () => {
    db.exec("PRAGMA journal_mode=WAL");
    add(0, "USER_INPUT", "old");
    const initial = await page();
    expect(initial.turns[0]?.parts[0]).toEqual({ kind: "text", text: "old" });
    const inode = fs.statSync(path).ino;
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    writeFileSync(path, row(0, "USER_INPUT", "a longer replacement prompt"));
    expect(fs.statSync(path).ino).toBe(inode);
    const rewritten = await page();
    expect(rewritten.history_id).not.toBe(initial.history_id);
    expect(rewritten.turns[0]?.parts[0]).toEqual({ kind: "text", text: "a longer replacement prompt" });
  });

  it("reads a growing Agy ledger with a rewritten prefix and unchanged old tail", async () => {
    db.exec("PRAGMA journal_mode=WAL");
    add(0, "USER_INPUT", "old");
    const hidden = "x".repeat(32), tail = row(2, "PLANNER_RESPONSE", "tail");
    appendFileSync(path, row(1, "EPHEMERAL_MESSAGE", hidden));
    add(2, "PLANNER_RESPONSE", "tail");
    const initial = await page(), inode = fs.statSync(path).ino, oldTail = fs.statSync(path).size - Buffer.byteLength(tail);
    db.exec("INSERT INTO steps(idx) VALUES (3); PRAGMA wal_checkpoint(TRUNCATE)");
    const prefix = row(0, "USER_INPUT", "new longer") + row(1, "EPHEMERAL_MESSAGE", hidden.slice(7));
    expect(Buffer.byteLength(prefix)).toBe(oldTail);
    writeFileSync(path, prefix + tail + row(3, "USER_INPUT", "next"));
    expect(fs.statSync(path).ino).toBe(inode);
    for (let read = 0; read < 2; read++) {
      const rewritten = await page();
      expect(rewritten.history_id).not.toBe(initial.history_id);
      expect(rewritten.turns.map((turn) => turn.parts[0])).toEqual([{ kind: "text", text: "new longer" }, { kind: "text", text: "tail", phase: "final_answer" }, { kind: "text", text: "next" }]);
    }
  });

  it("distinguishes unreadable database from verified empty history", async () => {
    add(0, "USER_INPUT", "one");
    await page();
    db.exec("DROP TABLE steps");
    expect(await pageErr()).toBeInstanceOf(ConversationUnavailable);
  });

  it("falls back when the transcript path cannot be inspected", async () => {
    const loop = join(root, "loop"); symlinkSync(loop, loop);
    const { pane } = mockAgyPane("agy-pane", { session: "test", resolvedPath: loop });
    await expect(paneTranscript(pane.pane_id, undefined, { panes: [pane] } as SessionSnapshot)).rejects.toMatchObject({ name: "ConversationUnavailable", message: "transcript_missing" });
  });

  it("keeps the unwritten greeting while Agy works on its first turn before flushing the JSONL ledger", async () => {
    rmSync(path);
    const { pane } = mockAgyPane("agy-first-turn", { status: "working" });
    const greeting = await conv(pane.pane_id);
    expect(greeting).toMatchObject({ source: "agy-transcript", turns: [], history_id: `unwritten:${SESSION}` });
    db.query("INSERT INTO steps(idx) VALUES (0)").run();
    expect(await conv(pane.pane_id, { history_id: greeting.history_id })).toMatchObject({ source: "agy-transcript", turns: [], history_id: `unwritten:${SESSION}` });
    writeFileSync(path, row(0, "USER_INPUT", "first prompt"));
    expect((await conv(pane.pane_id)).turns).toHaveLength(1);
    rmSync(path);
    for (const mutate of [() => {}, () => { forgetTranscriptState(); db.query("INSERT INTO steps(idx) VALUES (1)").run(); }, () => { forgetTranscriptState(); db.exec("DELETE FROM steps"); db.query("INSERT INTO steps(idx) VALUES (500)").run(); }]) {
      mutate();
      expect(await convErr(pane.pane_id)).toMatchObject({ name: "ConversationUnavailable", message: "transcript_missing" });
    }
  });

  it("does not greet on a cold Agy read with only catalog step zero and no ledger", async () => {
    rmSync(path); db.query("INSERT INTO steps(idx) VALUES (0)").run();
    const { pane } = mockAgyPane("agy-cold", { session: "test", status: "working" });
    await expect(conv(pane.pane_id)).rejects.toMatchObject({ name: "ConversationUnavailable", message: "transcript_missing" });
  });

  it("records nothing for a pane forgotten while its status row was read", async () => {
    add(0, "USER_INPUT", "one");
    let forget = true;
    const { pane } = mockAgyPane("agy-forgotten", { onRead: () => { if (forget) forgetPaneTranscriptState("agy-forgotten"); return FOOTER; } });
    expect(await convErr(pane.pane_id)).toMatchObject({ name: "ConversationUnavailable", message: "no_session_id" });
    forget = false; db.exec("DELETE FROM steps"); rmSync(path);
    expect(await conv(pane.pane_id)).toMatchObject({ history_id: `unwritten:${SESSION}`, turns: [] });
  });

  it("names no model on an unwritten conversation's greeting, whose screen may already show another conversation", async () => {
    rmSync(path);
    const other = join(root, "other.jsonl"); writeFileSync(other, row(0, "USER_INPUT", "other session"));
    const { pane, store } = mockAgyPane("agy-unwritten-switch", {
      onRead: () => { store!.mockResolvedValue({ root, session: "other", path: other, pid: 3, started: "other" }); return " ? for shortcuts   Gemini 4 Hydrogen \u00b7 medium\n"; },
    });
    const greeting = await conv(pane.pane_id);
    expect(greeting).toMatchObject({ history_id: `unwritten:${SESSION}`, turns: [], screen: true, metadata: { model: null, reasoning_effort: null } });
    expect(JSON.stringify(greeting)).not.toContain("Gemini 4 Hydrogen");
  });

  it("reads the live status row after a conversation exists, and not a scrolled frame", async () => {
    add(0, "USER_INPUT", "one");
    let offset = 0;
    const { pane } = mockAgyPane("agy-model", { scroll: () => ({ offset_from_bottom: offset, max_offset_from_bottom: 10, viewport_rows: 40 }), onRead: () => FOOTER });
    const shown = await conv(pane.pane_id);
    expect(shown.turns).toHaveLength(1);
    expect(shown.metadata).toMatchObject({ model: "Gemini 3.8 Flash", reasoning_effort: "high" });
    expect(shown.screen).toBe(true);
    offset = 4;
    const scrolled = await conv(pane.pane_id);
    expect(scrolled.screen).toBe(true);
    expect(scrolled.metadata?.model ?? null).toBeNull();
    expect(scrolled.metadata?.reasoning_effort ?? null).toBeNull();
  });

  it("falls back to the agy transcript model when scroll info is absent (herdr-core) and lets the live status row override it", async () => {
    add(0, "USER_INPUT", "<USER_REQUEST>\nhey\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 4 Neon (Medium).\n</USER_SETTINGS_CHANGE>");
    add(1, "PLANNER_RESPONSE", "Hi", { model: "gemini-4-neon-medium" });
    let hasScroll = false;
    const { pane } = mockAgyPane("agy-model-fallback", {
      session: "00000000-0000-4000-8000-000000000002",
      scroll: () => (hasScroll ? { offset_from_bottom: 0, max_offset_from_bottom: 10, viewport_rows: 40 } : undefined),
      onRead: () => FOOTER,
    });
    expect((await conv(pane.pane_id)).metadata).toMatchObject({ model: "Gemini 4 Neon", reasoning_effort: "medium" });
    hasScroll = true;
    expect((await conv(pane.pane_id)).metadata).toMatchObject({ model: "Gemini 3.8 Flash", reasoning_effort: "high" });
  });

  it("refuses a conversation whose pane was forgotten or rebound while its status row was read", async () => {
    add(0, "USER_INPUT", "one");
    const other = join(root, "other.jsonl"); writeFileSync(other, row(0, "USER_INPUT", "other session"));
    let during: "show" | "forget" | "rebind" | "switch" = "show";
    const { pane, store } = mockAgyPane("agy-model-closed", { withScroll: true });
    spies.add(spyOn(herdr, "paneRead").mockImplementation(async () => {
      if (during === "forget") forgetPaneTranscriptState(pane.pane_id);
      if (during === "rebind") { store!.mockResolvedValue({ root, session: "other", path: other, pid: 3, started: "other" }); await paneTranscript(pane.pane_id); }
      if (during === "switch") { store!.mockResolvedValue({ root, session: "other", path: other, pid: 3, started: "other" }); return { text: " ? for shortcuts   Gemini 4 Hydrogen \u00b7 medium\n" } as never; }
      return { text: FOOTER } as never;
    }));
    expect((await conv(pane.pane_id)).metadata).toMatchObject({ model: "Gemini 3.8 Flash", reasoning_effort: "high" });
    for (const [mode, message, model] of [["forget", "no_session_id", "Gemini 3.8 Flash"], ["rebind", "no_session_path", "Gemini 3.8 Flash"], ["switch", "no_session_path", "Gemini 4 Hydrogen"]] as const) {
      if (mode !== "forget") { forgetTranscriptState(); store!.mockResolvedValue({ root, session: SESSION, path, pid: 2, started: "test" }); }
      during = mode;
      const error = await convErr(pane.pane_id);
      expect(error).toMatchObject({ name: "ConversationUnavailable", message });
      expect(JSON.stringify(error)).not.toContain(model);
    }
  });

  it("retries a transient mid-turn catalog race and answers 503 ConversationReadPending instead of dropping chat", async () => {
    add(0, "USER_INPUT", "one"); add(1, "PLANNER_RESPONSE", "answer");
    const { pane } = mockAgyPane("agy-race", { status: "working" });
    const initial = await conv(pane.pane_id);
    expect(initial.turns).toHaveLength(2);
    const { spy: transient } = duringCatalog(1, () => { throw new Error("transient WAL copy race"); });
    expect((await conv(pane.pane_id, { history_id: initial.history_id })).turns).toHaveLength(2);
    transient.mockRestore();
    const ongoing = spies.add(spyOn(filePool, "fileTask").mockRejectedValue(new Error("ongoing WAL write")));
    const catalog = join(root, "conversations", `${SESSION}.db`);
    utimesSync(catalog, new Date(), new Date());
    await expect(conv(pane.pane_id, { history_id: initial.history_id })).rejects.toBeInstanceOf(ConversationReadPending);
    await expect(conv(pane.pane_id, { history_id: "other-dev-ino-agy-0" })).rejects.toBeInstanceOf(HistoryChanged);
    await expect(conv(pane.pane_id, { from: "other-dev-ino-agy-0:0" })).rejects.toBeInstanceOf(HistoryChanged);
    for (const offsetMs of [-60_000, 86_400_000]) {
      const t = new Date(Date.now() + offsetMs);
      utimesSync(catalog, t, t);
      expect(await convErr(pane.pane_id, { history_id: initial.history_id })).toMatchObject({ name: "ConversationUnavailable", message: "transcript_missing" });
    }
    ongoing.mockRestore();
    rmSync(catalog);
    expect(await convErr(pane.pane_id, { history_id: initial.history_id })).toMatchObject({ name: "ConversationUnavailable", message: "transcript_missing" });
  });

  it("never retries a failed catalog race into a ledger renamed over the one it authorized", async () => {
    add(0, "USER_INPUT", "one"); add(1, "PLANNER_RESPONSE", "answer");
    const { pane } = mockAgyPane("agy-replaced", { status: "working" });
    const initial = await conv(pane.pane_id);
    expect(initial.turns).toHaveLength(2);
    const other = `${path}.other`;
    const ctl = duringCatalog(1, () => { renameSync(other, path); throw new Error("transient WAL copy race"); });
    utimesSync(join(root, "conversations", `${SESSION}.db`), new Date(), new Date());
    writeFileSync(other, row(0, "USER_INPUT", "OTHER SESSION SECRET") + row(1, "PLANNER_RESPONSE", "OTHER SESSION SECRET"));
    const held = await convErr(pane.pane_id, { history_id: initial.history_id });
    expect(JSON.stringify(held)).not.toContain("OTHER SESSION SECRET");
    expect(held).toBeInstanceOf(HistoryChanged);
    ctl.reset();
    writeFileSync(other, row(0, "USER_INPUT", "THIRD SESSION SECRET") + row(1, "PLANNER_RESPONSE", "THIRD SESSION SECRET"));
    const fresh = await convErr(pane.pane_id);
    expect(JSON.stringify(fresh)).not.toContain("THIRD SESSION SECRET");
    expect(fresh).toBeInstanceOf(ConversationReadPending);
  });

  it.skipIf(!linksRefused).each(["different inode", "same inode"])("leaves an unpaged Agy read pending when a symlink to the %s replaces its ledger", async (target) => {
    add(0, "USER_INPUT", "one");
    const other = `${path}.other`; writeFileSync(other, row(0, "USER_INPUT", "other"));
    const { pane } = mockAgyPane("agy-symlink-race", { session: "test", status: "working" });
    duringCatalog(1, () => {
      if (target === "same inode") renameSync(path, other); else rmSync(path);
      symlinkSync(other, path);
      throw new Error("transient WAL copy race");
    });
    await expect(conv(pane.pane_id)).rejects.toBeInstanceOf(ConversationReadPending);
    await expect(conv(pane.pane_id)).rejects.toMatchObject({ name: "ConversationUnavailable", message: "transcript_missing" });
  });

  it.skipIf(process.platform === "win32")("greets an Agy started in the terminal on its unused start screen", async () => {
    const screen = [
      "❯ agy", "", "       ▄▀▀▄         Antigravity CLI 1.4.4", "      ▀▀▀▀▀▀        user@example.test (Demo plan    )",
      "     ▀▀▀▀▀▀▀▀       Gemini 3.8 Flash (High)", "    ▄▀▀     ▀▀▄      /tmp/project", "   ▄▀▀       ▀▀▄", "",
      " ────────────────────────────────────────", " >", " ────────────────────────────────────────",
      " ? for shortcuts   Gemini 3.8 Flash · high",
    ].join("\n");
    let currentScreen = screen, argv = ["agy"], scrolledUp = 0, afterFirstRead: string | null = null;
    const { pane } = mockAgyPane("agy-greet", {
      resolvedPath: null,
      scroll: () => ({ offset_from_bottom: scrolledUp, max_offset_from_bottom: 10, viewport_rows: 40 }),
      foreground: () => [{ pid: process.pid, name: "agy", argv }],
      onRead: () => { const text = currentScreen; if (afterFirstRead !== null) currentScreen = afterFirstRead; return text; },
    });
    const greeting = await conv(pane.pane_id);
    expect(greeting).toMatchObject({ source: "agy-transcript", turns: [], cursor: null, screen: true, metadata: { model: "Gemini 3.8 Flash", reasoning_effort: "high" } });
    expect(greeting.history_id).toStartWith(`unwritten:agy:${pane.pane_id}:${process.pid}:`);
    afterFirstRead = screen.replace(" >", " > hello\n\n \u2726 Hi there\n\n \u2500\u2500\u2500\u2500\n >").replace("Gemini 3.8 Flash \u00b7 high", "Gemini 4 Hydrogen \u00b7 medium");
    expect((await conv(pane.pane_id)).metadata).toMatchObject({ model: "Gemini 3.8 Flash", reasoning_effort: "high" });
    afterFirstRead = null; currentScreen = screen;
    for (const mutate of [
      () => { argv = ["agy", "--continue"]; },
      () => { argv = ["agy"]; scrolledUp = 2; },
      () => { scrolledUp = 0; currentScreen = screen.replace(" >", " > hello\n\n ✦ Hi there\n\n ────────────────────────────────────────\n >"); },
    ]) { mutate(); await expect(conv(pane.pane_id)).rejects.toBeInstanceOf(ConversationUnavailable); }
  });
});

describe("a Codex pane that reported no session yet", () => {
  const FRESH = [
    "  >_ OpenAI Codex (v0.163.0-alpha.10.2)", "     /tmp/project", "", "› Ask Codex to do anything", "",
    "  GPT-6.1-Sol low · /tmp/project", "  ? for shortcuts              ⚠ 3 warnings · f2 to view",
  ].join("\n");
  const THREADS_DDL = "CREATE TABLE threads (id TEXT, rollout_path TEXT, cwd TEXT, source TEXT, created_at INTEGER, updated_at INTEGER, archived INTEGER DEFAULT 0, agent_role TEXT";
  const spies = spyTracker();
  afterEach(() => { spies.restore(); forgetTranscriptState(); });

  const mockCodexPane = (pane: HerdrPane, opts: { scroll?: () => number; foreground: () => unknown[]; screen: (source?: string) => string }) => {
    spies.add(spyOn(herdr, "sessionSnapshot").mockImplementation(async () => ({ panes: [pane] }) as SessionSnapshot));
    spies.add(spyOn(herdr, "herdrRpc").mockImplementation(async (method: string) => (method === "agent.get" ? { agent: { agent: "codex" } }
      : method === "pane.get" ? { pane: { ...pane, scroll: { offset_from_bottom: opts.scroll?.() ?? 0, max_offset_from_bottom: 30, viewport_rows: 40 } } }
      : { process_info: { foreground_processes: opts.foreground() } }) as never));
    spies.add(spyOn(herdr, "paneRead").mockImplementation(async ({ source }) => ({ text: opts.screen(source) }) as never));
  };

  it("stands in with the terminal, carrying the model Codex's own status line states", async () => {
    await withTempDir("herdr-codex-fresh-", async (root) => {
      const pane = { pane_id: "codex-fresh", cwd: root, foreground_cwd: root, agent: "codex", agent_status: "idle" } as HerdrPane;
      let screen = FRESH, scrolledUp = 0;
      mockCodexPane(pane, { scroll: () => scrolledUp, foreground: () => [{ argv: ["codex"] }], screen: () => screen });
      const ask = (opts?: Parameters<typeof paneConversation>[2]) => paneConversation(pane.pane_id, join(root, ".codex"), opts);
      await expect(ask()).rejects.toMatchObject({ name: "ConversationUnavailable", screen: { model: "gpt-6.1-sol", reasoning_effort: "low" } });
      screen = FRESH.replace("GPT-6.1-Sol low", "GPT-6-Sol high");
      await expect(ask()).rejects.toMatchObject({ screen: { model: "gpt-6-sol", reasoning_effort: "high" } });
      for (const setup of [
        () => { scrolledUp = 3; },
        () => { scrolledUp = 0; screen = "  >_ OpenAI Codex (v0.163.0)\n  Select Model and Effort\n› 1. GPT-6.1-Sol (default) (current)\n  GPT-6-Sol high · /tmp/project"; },
        () => { screen = "$ "; },
      ]) {
        setup();
        const err = await ask().catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ConversationUnavailable);
        expect((err as ConversationUnavailable).screen).toBeUndefined();
      }
      screen = FRESH;
      expect(((await ask({ before: "x:0" }).catch((e: unknown) => e)) as ConversationUnavailable).screen).toBeUndefined();
    });
  });

  it.skipIf(process.platform === "win32")("greets a Codex started in the terminal on no conversation, and only that one", async () => {
    await withTempDir("herdr-codex-greet-", async (root) => {
      const home = join(root, ".codex"); mkdirSync(home);
      const pane = { pane_id: "codex-greet", cwd: root, foreground_cwd: root, agent: "codex", agent_status: "done" } as HerdrPane;
      let screen = FRESH, argv = ["codex"], above = "", scrolledUp = 0;
      mockCodexPane(pane, { scroll: () => scrolledUp, foreground: () => [{ pid: process.pid, argv }], screen: (src) => (src === "detection" ? `${above}${screen}` : screen) });
      const ask = () => paneConversation(pane.pane_id, home).catch((e: unknown) => e);
      const greeting = await ask() as Awaited<ReturnType<typeof paneConversation>>;
      const expectGreet = async () => expect(await ask()).toMatchObject({ history_id: greeting.history_id });
      const expectUnavail = async () => expect(await ask()).toBeInstanceOf(ConversationUnavailable);
      expect(greeting).toMatchObject({ source: "codex-transcript", turns: [], cursor: null, screen: true, metadata: { model: "gpt-6.1-sol", reasoning_effort: "low" } });
      expect(greeting.history_id).toStartWith("unwritten:codex:");
      above = "\u2022 old output from a previous program\n"; await expectGreet();
      above = ""; scrolledUp = 3;
      const scrolled = await ask();
      expect(scrolled).toBeInstanceOf(ConversationUnavailable);
      expect((scrolled as ConversationUnavailable).screen).toBeUndefined();
      scrolledUp = 0;
      const db = new Database(join(home, "state_5.sqlite"));
      db.exec(`${THREADS_DDL})`);
      db.query("INSERT INTO threads (id, rollout_path, cwd, source, created_at, updated_at) VALUES ('old', '/nowhere.jsonl', ?, 'cli', 1, 2)").run(root);
      await expectGreet();
      for (const bad of [["codex", "resume"], ["codex", "fork", "--last"]]) { argv = bad; await expectUnavail(); }
      argv = ["codex"]; screen = FRESH.replace("\u203a Ask Codex", "\u203a hello\n\n\u2022 Hi there\n\n\u203a Ask Codex"); await expectUnavail();
      screen = FRESH; pane.agent_status = "working"; await expectUnavail();
      pane.agent_status = "done";
      const now = Math.floor(Date.now() / 1000);
      db.query("UPDATE threads SET updated_at = ? WHERE id = 'old'").run(now); await expectUnavail();
      db.query("UPDATE threads SET updated_at = 2").run();
      db.query("INSERT INTO threads (id, rollout_path, cwd, source, created_at, updated_at) VALUES ('new', '/nowhere-2.jsonl', ?, 'cli', ?, ?)").run(root, now, now);
      await expectUnavail();
      db.query("UPDATE threads SET cwd = '/elsewhere' WHERE id = 'new'").run();
      db.query("INSERT INTO threads (id, rollout_path, cwd, source, created_at, updated_at, agent_role) VALUES ('sub', '/sub.jsonl', ?, 'cli', ?, ?, 'worker')").run(root, now, now);
      db.query("INSERT INTO threads (id, rollout_path, cwd, source, created_at, updated_at) VALUES ('exec', '/exec.jsonl', ?, 'exec', ?, ?)").run(root, now, now);
      await expectGreet();
      db.exec("ALTER TABLE threads ADD COLUMN first_user_message TEXT");
      db.query("UPDATE threads SET cwd = ?, first_user_message = '' WHERE id = 'new'").run(root); await expectGreet();
      db.query("UPDATE threads SET first_user_message = 'hi' WHERE id = 'new'").run(); await expectUnavail();
      await withTempDir("herdr-codex-greet-alias-", async (aliasDir) => {
        const alias = join(aliasDir, "link"); symlinkSync(root, alias);
        pane.cwd = alias; pane.foreground_cwd = alias;
        try { await expectUnavail(); } finally { pane.cwd = root; pane.foreground_cwd = root; }
      });
      await withTempDir("herdr-codex-greet-fg-", async (elsewhere) => {
        db.query("UPDATE threads SET cwd = ? WHERE id = 'new'").run(elsewhere);
        await expectGreet();
        pane.foreground_cwd = elsewhere;
        try { await expectUnavail(); } finally { pane.foreground_cwd = root; }
      });
      db.close();
      writeFileSync(join(home, "state_5.sqlite"), "not a database"); await expectUnavail();
      rmSync(join(home, "state_5.sqlite")); symlinkSync(join(home, "state_5.sqlite"), join(home, "state_5.sqlite")); await expectUnavail();
    });
  });

  it.skipIf(process.platform === "win32")("greets a terminal Codex only in the store its own environment places for certain", async () => {
    await withTempDir("herdr-codex-home-", async (root) => {
      const own = join(root, "own"), fallback = join(root, "fallback");
      mkdirSync(own); mkdirSync(fallback);
      const pane = { pane_id: "codex-home", cwd: root, foreground_cwd: root, agent: "codex", agent_status: "done" } as HerdrPane;
      const children: Bun.Subprocess[] = [];
      let codexes: { pid: number; argv: string[] }[] = [];
      const started = async (...homes: (string | Record<string, string | undefined>)[]) => {
        codexes = await Promise.all(homes.map(async (home) => {
          const set = typeof home === "string" ? { CODEX_HOME: home } : home;
          const env = Object.fromEntries(Object.entries({ ...process.env, ...set }).filter((entry): entry is [string, string] => entry[1] !== undefined));
          const child = Bun.spawn([process.execPath, "-e", "console.log('ready'); setTimeout(() => {}, 60_000)"], { cwd: root, env, stdout: "pipe" });
          children.push(child);
          const reader = child.stdout.getReader();
          for (let said = ""; !said.includes("ready");) {
            const { value, done } = await reader.read();
            if (done) throw new Error("the stand-in Codex exited before it ran");
            said += new TextDecoder().decode(value);
          }
          reader.releaseLock();
          return { pid: child.pid, argv: ["codex"] };
        }));
      };
      mockCodexPane(pane, { foreground: () => codexes, screen: () => FRESH });
      const ask = () => paneConversation(pane.pane_id).catch((e: unknown) => e);
      const begun = (store: string) => {
        const db = new Database(join(store, "state_5.sqlite")), now = Math.floor(Date.now() / 1000);
        db.exec(`${THREADS_DDL}, first_user_message TEXT)`);
        db.query("INSERT INTO threads (id, rollout_path, cwd, source, created_at, updated_at, first_user_message) VALUES ('begun', '/nowhere.jsonl', ?, 'cli', ?, ?, 'hi')").run(root, now, now);
        db.close();
      };
      try {
        await withEnv({ CODEX_HOME: fallback }, async () => {
          await started(own);
          const greeting = await ask() as Awaited<ReturnType<typeof paneConversation>>;
          expect(greeting).toMatchObject({ source: "codex-transcript", turns: [], cursor: null });
          expect(greeting.history_id).toStartWith("unwritten:codex:");
          const relative = join(root, "rel"); mkdirSync(relative); begun(relative);
          for (const homes of [["rel"], [join(root, "missing")], [own, "rel"]]) { await started(...homes); expect(await ask()).toBeInstanceOf(ConversationUnavailable); }
          const user = join(root, "user"); mkdirSync(join(user, ".codex"), { recursive: true });
          await started({ CODEX_HOME: undefined, HOME: user });
          expect(await ask()).toMatchObject({ history_id: expect.stringMatching(/^unwritten:codex:/) });
          begun(join(user, ".codex"));
          expect(await ask()).toBeInstanceOf(ConversationUnavailable);
          for (const env of [{ CODEX_HOME: undefined, HOME: undefined }, { CODEX_HOME: undefined, HOME: "user" }]) {
            await started(env); expect(await ask()).toBeInstanceOf(ConversationUnavailable);
          }
        });
      } finally {
        for (const child of children) child.kill();
        await Promise.all(children.map((child) => child.exited));
      }
    });
  });
});

// herdr's detection read of a short screen reaches up into the history above it (herdr 0.9.5): what an
// agent drew there before is not what its screen shows now, so it never names the model (#2163 review)
describe("a model drawn only in the history above the live screen", () => {
  const CODEX_FRAME = "  >_ OpenAI Codex (v0.163.0)\n\n\u203a Ask Codex to do anything\n\n  GPT-6.1-Sol low \u00b7 /tmp/project\n  ? for shortcuts\n";
  const homes = { HOME: process.env["HOME"], CLAUDE_CONFIG_DIR: process.env["CLAUDE_CONFIG_DIR"] };
  const tmp = tempTracker("herdr-screen-history-");
  const spies = spyTracker();
  let root: string;
  beforeEach(() => {
    root = tmp.make();
    mkdirSync(join(root, ".codex"));
    process.env["HOME"] = root;
    process.env["CLAUDE_CONFIG_DIR"] = join(root, ".claude");
  });
  afterEach(() => {
    spies.restore();
    for (const agent of ["claude", "codex", "gjc"]) launchedAgents.forget(`screen-history-${agent}`);
    forgetTranscriptState();
    for (const [name, value] of Object.entries(homes)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    tmp.cleanup();
  });

  const shown = (agent: string, status: string, history: string, live: string, scrolls: ([number, number] | null | "fail")[] = [[0, 30]]): string => {
    const pane = { pane_id: `screen-history-${agent}`, cwd: root, foreground_cwd: root, agent, agent_status: status } as HerdrPane;
    spies.add(spyOn(herdr, "sessionSnapshot").mockResolvedValue({ panes: [pane] } as SessionSnapshot));
    spies.add(spyOn(herdr, "herdrRpc").mockImplementation(async (method: string) => {
      if (method === "agent.get") return { agent: { agent } } as never;
      if (method === "pane.get") {
        const scroll = scrolls.length > 1 ? scrolls.shift()! : scrolls[0]!;
        if (scroll === "fail") throw new herdr.HerdrError("connect_failed", "fixture: pane.get failed");
        return { pane: { ...pane, ...(scroll === null ? {} : { scroll: { offset_from_bottom: scroll[0], max_offset_from_bottom: scroll[1], viewport_rows: 40 } }) } } as never;
      }
      if (method === "pane.process_info") return { process_info: { foreground_processes: [] } } as never;
      throw new Error(`unexpected RPC: ${method}`);
    }));
    spies.add(spyOn(herdr, "paneRead").mockImplementation(async ({ source }) => ({ text: source === "detection" ? history + live : live }) as never));
    return pane.pane_id;
  };

  it("names no model from an older Claude banner while the live screen asks to trust a folder", async () => {
    const id = shown("claude", "blocked", " \u2590\u259b\u2588\u2588\u2588\u259c\u258c   Claude Code v2.1.296\n\u259d\u259c\u2588\u2588\u2588\u2588\u2588\u259b\u2598  Haiku 5.5 \u00b7 Claude Max\n",
      "Accessing workspace\nIs this a project you created or one you trust?\n\u276f 1. Yes, I trust this folder\n");
    launchedAgents.launched(id, "claude");
    expect((await paneConversation(id, join(root, ".codex"))).metadata?.model).toBeNull();
  });

  it("names no model from an older Codex footer above a cleared live screen", async () => {
    const id = shown("codex", "working", "  >_ OpenAI Codex (v0.163.0)\n\n\u203a Ask Codex to do anything\n\n  GPT-6-Luna medium \u00b7 /tmp/project\n  ? for shortcuts\n", "\n\n\n\n\n\n\n");
    const answer = await paneConversation(id, join(root, ".codex")).catch((e: unknown) => e);
    expect(answer).toBeInstanceOf(ConversationUnavailable);
    expect((answer as ConversationUnavailable).screen).toBeUndefined();
  });

  it("names the model only when the viewport stayed at the bottom, with the same history, around its read", async () => {
    const cases: [([number, number] | null | "fail")[], string | null][] = [
      [[[0, 30], [0, 30]], "gpt-6.1-sol"], [[[3, 30], [0, 30]], null], [[[0, 30], [3, 30]], null],
      [[[0, 30], [0, 31]], null], [[null, [0, 30]], null], [[[0, 30], null], null],
      [["fail", "fail"], null], [[[0, 30], "fail"], null],
    ];
    for (const [scrolls, expected] of cases) {
      const id = shown("codex", "working", "", CODEX_FRAME, [...scrolls]);
      const answer = await paneConversation(id, join(root, ".codex")).catch((e: unknown) => e);
      spies.restore();
      expect((answer as ConversationUnavailable).screen?.model ?? null).toBe(expected);
    }
  });

  it("names no model a start screen states when herdr reports no scroll", async () => {
    const screens = [
      { agent: "claude", frame: " \u2590\u259b\u2588\u2588\u2588\u259c\u258c   Claude Code v2.1.296\n\u259d\u259c\u2588\u2588\u2588\u2588\u2588\u259b\u2598  Haiku 5.5 \u00b7 Claude Max\n\u276f Try a task\n", model: "claude-haiku-5-5", effort: null },
      { agent: "codex", frame: CODEX_FRAME, model: "gpt-6.1-sol", effort: "low" },
      { agent: "gjc", frame: " \u2b22 opus-5.5 \u00b7 \u25c9 xhigh \u00b7 1.5% / main / project\n\u2502 > Type your message... \u2502\n", model: "claude-opus-5-5", effort: "xhigh" },
    ];
    for (const { agent, frame, model, effort } of screens) {
      for (const [scroll, metadata] of [[[0, 30], { model, reasoning_effort: effort }], [null, { model: null, reasoning_effort: null }]] as [[number, number] | null, { model: string | null; reasoning_effort: string | null }][]) {
        const id = shown(agent, "idle", "", frame, [scroll]);
        launchedAgents.launched(id, agent);
        expect(await paneConversation(id, join(root, ".codex"))).toMatchObject({ turns: [], screen: true, metadata });
        launchedAgents.forget(id);
        spies.restore();
      }
    }
    const terminal = shown("codex", "working", "", CODEX_FRAME, [null]);
    const answer = await paneConversation(terminal, join(root, ".codex")).catch((e: unknown) => e);
    expect(answer).toBeInstanceOf(ConversationUnavailable);
    expect((answer as ConversationUnavailable).screen).toBeUndefined();
  });
});

function setupClaudeStore(home: string, session: string, subCwd = "work", pidRecord?: { pid: number; procStart: string }) {
  const cwd = join(home, subCwd);
  const relTranscript = `.claude/projects/${claudeProjectDir(cwd)}/${session}.jsonl`;
  const files: Record<string, string> = { [relTranscript]: "" };
  if (pidRecord) files[`.claude/sessions/${pidRecord.pid}.json`] = JSON.stringify({ pid: pidRecord.pid, kind: "interactive", sessionId: session, procStart: pidRecord.procStart });
  writeFiles(home, files);
  return { cwd, transcript: join(home, relTranscript), pidFile: pidRecord ? join(home, ".claude", "sessions", `${pidRecord.pid}.json`) : "" };
}

const winFileTime = (ms: number) => String((BigInt(ms) + 11_644_473_600_000n) * 10_000n);
const WIN_SHELL_INFO = { shell_pid: 3244, foreground_processes: [{ pid: 3244, name: "pwsh.exe", argv: ["C:\\Program Files\\PowerShell\\7\\pwsh.exe"] }] };
const WIN_PWSH_PROC = (started: number) => ({ pid: 3244, parent: 900, path: "C:\\Program Files\\PowerShell\\7\\pwsh.exe", commandLine: "pwsh.exe", started: started - 60_000 });
const mockAgentRpc = (track: <S extends SpyLike>(s: S) => S, processInfo: unknown, agent: unknown = {}) =>
  track(spyOn(herdr, "herdrRpc").mockImplementation((async (method: string) => (method === "agent.get" ? { agent } : { process_info: processInfo })) as unknown as typeof herdr.herdrRpc));

// herdr-core names only the shell in front on Windows, with no session hook: Claude below it is found in the process table (#2896)
it("finds the Claude below a Windows pane's shell and its session by the PID record", async () => {
  const started = 1_793_000_000_000;
  await withTempDir("claude-win32-shell-", (home) => {
    const { cwd, transcript } = setupClaudeStore(home, "5c7e1f40-2d1b-4f9e-8a3c-6b5d4e3f2a10", "work", { pid: 10108, procStart: winFileTime(started) });
    return withEnv({ HOME: home, USERPROFILE: home }, () => withPlatform("win32", () => withSpies(async (track) => {
      mockAgentRpc(track, WIN_SHELL_INFO);
      track(spyOn(gjcRuntime, "recentProcessTable").mockResolvedValue([
        WIN_PWSH_PROC(started), { pid: 10108, parent: 3244, path: "C:\\Users\\demo\\.local\\bin\\claude.exe", commandLine: "claude", started },
      ]));
      const found = await claudePaneSession({ pane_id: "claude-win32", cwd, foreground_cwd: cwd } as HerdrPane);
      expect(found?.path).toBe(transcript);
      expect(found?.pid).toBe(10108);
    })));
  });
});

async function claudeStandIns(count: number): Promise<{ leader: number; pids: number[]; start: (pid: number) => string; stop: () => void }> {
  const one = "(exec -a claude bash -c 'echo $$; read -r line' <&3)";
  const job = Bun.spawn(["bash", "-c", `exec 3<&0; ${Array.from({ length: count }, () => `${one} &`).join(" ")} wait`], { env: { PATH: process.env["PATH"] ?? "" }, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const reader = job.stdout.getReader();
  let text = "";
  while (text.split("\n").length <= count) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`the stand-ins ended early: ${text}`);
    text += new TextDecoder().decode(value);
  }
  const pids = text.trim().split("\n").map(Number);
  const start = (pid: number) => { const stat = readFileSync(`/proc/${pid}/stat`, "utf8"); return stat.slice(stat.lastIndexOf(") ") + 2).split(" ")[19]!; };
  return { leader: job.pid, pids, start, stop: () => { for (const pid of [...pids, job.pid]) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } } } };
}

async function withClaudeStandIn<T>(count: number, fn: (ctx: { leader: number; pids: number[]; home: string; cwd: string; transcript: string }) => Promise<T>): Promise<T> {
  const job = await claudeStandIns(count);
  try {
    return await withTempDir("claude-job-", (home) => {
      const { cwd, transcript } = setupClaudeStore(home, "6d1f2e3a-4b5c-4d6e-8f70-81a2b3c4d5e6", "work", { pid: job.pids[0]!, procStart: job.start(job.pids[0]!) });
      return withEnv({ HOME: home, CLAUDE_CONFIG_DIR: undefined }, () => fn({ leader: job.leader, pids: job.pids, home, cwd, transcript }));
    });
  } finally { job.stop(); }
}

describe.skipIf(process.platform !== "linux")("a Claude a sandbox wrapper runs outside the pane's job (#3931)", () => {
  const SESSION = "6d1f2e3a-4b5c-4d6e-8f70-81a2b3c4d5e6";

  async function wrapped(stores: readonly string[], reported: string | null, cap = served.HERDR) {
    return withTempDir("claude-wrapped-", async (home) => {
      const cwd = join(home, "work"), transcript = join(home, "project-store", "projects", claudeProjectDir(cwd), `${SESSION}.jsonl`);
      writeFiles(home, { [`project-store/projects/${claudeProjectDir(cwd)}/${SESSION}.jsonl`]: "" });
      const wrappers: ReturnType<typeof Bun.spawn>[] = [];
      try {
        for (const dir of stores) {
          mkdirSync(join(home, dir), { recursive: true });
          wrappers.push(await spawnWaitingBash({ HOME: home, HERDR_AGENT: "claude", CLAUDE_CONFIG_DIR: join(home, dir) }, "the wrapper stand-in"));
        }
        return await withEnv({ HOME: home, CLAUDE_CONFIG_DIR: undefined }, () => withSpies(async (track) => {
          mockAgentRpc(track,
            { pane_id: "w1:p1", shell_pid: 1, foreground_processes: wrappers.map((w) => ({ pid: w.pid, name: "bash", argv: ["bash", "/opt/sandbox/claude-wrapped"] })) },
            reported === null ? {} : { agent_session: { agent: "claude", source: "herdr:claude", kind: "id", value: reported } },
          );
          track(spyOn(served, "capabilities").mockReturnValue(cap));
          return { found: (await claudePaneSession({ pane_id: "w1:p1", cwd, foreground_cwd: cwd } as HerdrPane))?.path ?? null, transcript };
        }));
      } finally { for (const w of wrappers) w.kill("SIGKILL"); }
    });
  }

  it.each([
    { name: "reads the reported session in the store the hinted wrapper hands Claude", stores: ["project-store", "project-store"], reported: SESSION, cap: served.HERDR, matches: true },
    { name: "binds none when the hinted processes name two stores: either could be a guess", stores: ["project-store", "other-store"], reported: SESSION, cap: served.HERDR, matches: false },
    { name: "binds none when herdr has no session reported: the wrapper is no Claude whose PID record could say", stores: ["project-store"], reported: null, cap: served.HERDR, matches: false },
    { name: "takes no hint on herdr-core, which names the job's leader alone: a process below it may name another store", stores: ["project-store"], reported: SESSION, cap: HERDR_CORE, matches: false },
  ])("$name", async ({ stores, reported, cap, matches }) => {
    const { found, transcript } = await wrapped(stores, reported, cap);
    expect(found).toBe(matches ? transcript : null);
  });
});

// herdr-core names only the first process of the foreground job: a launcher in front of Claude hid it (#3009)
describe.skipIf(process.platform !== "linux")("a Claude herdr-core does not name in front (#3009)", () => {
  it("reads a pane's default Claude transcript even when the server has a different store (#4618)", async () => {
    await withClaudeStandIn(1, ({ pids, home, cwd, transcript }) => {
      const serverStore = join(home, "server-store"); mkdirSync(serverStore, { recursive: true });
      return withEnv({ CLAUDE_CONFIG_DIR: serverStore }, () => withSpies(async (track) => {
        mockAgentRpc(track, { foreground_processes: [{ pid: pids[0]!, name: "claude", argv: ["claude"] }] });
        expect((await claudePaneSession({ pane_id: "default-claude-store", cwd, foreground_cwd: cwd } as HerdrPane))?.path).toBe(transcript);
      }));
    });
  });

  it.each([
    { name: "finds the one Claude a launcher runs, and its session by the PID record", count: 1 },
    { name: "binds none when two Claudes run below the foreground: which one the pane shows cannot be told", count: 2 },
  ])("$name", async ({ count }) => {
    await withClaudeStandIn(count, ({ leader, pids, cwd, transcript }) => withSpies(async (track) => {
      mockAgentRpc(track, { pane_id: "t1", shell_pid: 1, foreground_processes: [{ pid: leader, name: "bun", argv: ["bun", "launch.ts"] }] });
      track(spyOn(served, "capabilities").mockReturnValue(HERDR_CORE));
      const found = await claudePaneSession({ pane_id: "t1", cwd, foreground_cwd: cwd } as HerdrPane);
      expect(found === null ? null : [found.path, found.pid]).toEqual(count === 1 ? [transcript, pids[0]!] : null);
    }));
  });

  const OWN = { HOME: "/home/u", XDG_RUNTIME_DIR: "/run/user/1000", XDG_CONFIG_HOME: "/nonexistent/config" };

  it.each([
    { name: "shows the conversation of the local terminal an `hc attach <t>` tab views", word: "t2", resolved: "t2", clientEnv: OWN, matches: true },
    { name: "follows no `hc attach` word hc resolves to another terminal's address, as a name", word: "review", resolved: "t2", clientEnv: OWN, matches: false },
    { name: "follows no `hc attach` whose client reaches another core", word: "t2", resolved: "t2", clientEnv: { ...OWN, HC_SESSION: "other" }, matches: false },
  ])("$name", async ({ word, resolved, clientEnv, matches }) => {
    await withClaudeStandIn(1, async ({ pids, cwd, transcript }) => {
      const client = await spawnWaitingBash(clientEnv, "the hc client stand-in");
      try {
        await withSpies(async (track) => {
          track(spyOn(herdr, "herdrRpc").mockImplementation((async (method: string, params: { pane_id?: string }) => {
            if (method === "agent.get") return { agent: {} };
            if (params.pane_id === "t3") return { process_info: { pane_id: "t3", shell_pid: 1, foreground_processes: [{ pid: client.pid, name: "hc", argv: ["/usr/local/bin/hc", "attach", word] }] } };
            return { process_info: { pane_id: resolved, shell_pid: 1, foreground_processes: [{ pid: pids[0]!, name: "claude", argv: ["claude"] }] } };
          }) as unknown as typeof herdr.herdrRpc));
          track(spyOn(served, "capabilities").mockReturnValue(HERDR_CORE));
          track(spyOn(runtime, "coreSocketPath").mockReturnValue("/run/user/1000/herdr-core/default.sock"));
          const found = await claudePaneSession({ pane_id: "t3", cwd, foreground_cwd: cwd } as HerdrPane);
          expect(found === null ? null : [found.path, found.pid]).toEqual(matches ? [transcript, pids[0]!] : null);
        });
      } finally { client.kill("SIGKILL"); }
    });
  });
});

// the native claude.exe the shell started can run the session in a child claude.exe, and only that child writes the PID record
it("finds a Windows pane's session by the child claude.exe holding the PID record, not the one its shell started", async () => {
  const started = 1_793_000_000_000, exe = "C:\\Users\\demo\\.local\\bin\\claude.exe";
  await withTranscriptDir("claude-win32-launcher-", (home) => {
    const { cwd, transcript, pidFile } = setupClaudeStore(home, "7d9f3a52-4e2c-4b1a-9c5d-8e7f6a5b4c32", "work", { pid: 20108, procStart: winFileTime(started) });
    const pane = { pane_id: "claude-win32-launcher", agent: "claude", cwd, foreground_cwd: cwd } as HerdrPane;
    return withEnv({ HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: undefined }, () => withPlatform("win32", () => withSpies(async (track) => {
      mockAgentRpc(track, WIN_SHELL_INFO);
      const table = track(spyOn(gjcRuntime, "recentProcessTable").mockResolvedValue([
        WIN_PWSH_PROC(started),
        { pid: 20107, parent: 3244, path: exe, commandLine: `"${exe}"`, started: started - 1_000 },
        { pid: 20108, parent: 20107, path: exe, commandLine: `"${exe}" --permission-mode auto`, started },
      ]));
      const found = await claudePaneSession(pane);
      expect(found?.path).toBe(transcript);
      expect(found?.pid).toBe(20108);
      expect(await claudePanePid(pane)).toBe(20108);
      expect(await paneTranscript(pane.pane_id, undefined, { panes: [pane] } as unknown as SessionSnapshot)).toMatchObject({ source: "claude-transcript", path: transcript });
      for (const other of ["linux", "darwin"] as const) {
        await withPlatform(other, async () => {
          table.mockClear();
          expect(await claudePaneSession(pane)).toBeNull();
          expect(await claudePanePid(pane)).toBeNull();
          expect(table).not.toHaveBeenCalled();
        });
      }
      rmSync(pidFile);
      expect(await claudePaneSession(pane)).toBeNull();
      expect(await claudePanePid(pane)).toBe(20107);
    })));
  });
});

it("reads a Claude pane's process start from the kernel on macOS, with no ps for it", async () => {
  const session = "0b9d6a52-7a5e-4f8e-9a51-2f3c4d5e6f70";
  await withTempDir("claude-darwin-start-", (home) => {
    const { cwd } = setupClaudeStore(home, session, "project");
    return withEnv({ HOME: home }, () => withPlatform("darwin", () => withSpies(async (track) => {
      mockAgentRpc(track, { foreground_processes: [{ pid: 4242, name: "claude", argv: ["claude"] }] }, { agent_session: { value: session } });
      const blocking = track(spyOn(Bun, "spawnSync"));
      track(spyOn(darwinProcess, "darwinStartTime").mockReturnValue(1_000_000n));
      const awaited = track(spyOn(Bun, "spawn"));
      const found = await claudePaneSession({ pane_id: "claude-darwin", cwd } as HerdrPane);
      expect(found?.pid).toBe(4242);
      expect(found?.startedAt).toBe(1_000);
      expect((awaited.mock.calls as unknown as [string[]][]).filter(([argv]) => argv.includes("etime="))).toEqual([]);
      expect(blocking).not.toHaveBeenCalled();
    })));
  });
});

it("serves no Claude tool output from another transcript that a folder swap puts at the path around the lookup's open", async () => {
  await withTempDir("claude-output-swap-", (root) => withSpies((track) => {
    const folder = join(root, "project"), elsewhere = join(root, "elsewhere"), away = join(root, "away"), path = join(folder, "session.jsonl");
    const transcript = (result: string) => jsonlNl(cAsst(cToolUse("toolu_1", "Bash"), undefined, { uuid: "a1", parentUuid: null }), cUser([cToolRes("toolu_1", result)], { uuid: "u1", parentUuid: "a1" }));
    writeFiles(root, { "project/session.jsonl": transcript("the pane's own output"), "elsewhere/session.jsonl": transcript("FOREIGN SECRET OUTPUT") });
    expect(transcriptToolOutput("claude-transcript", path, "toolu_1")).toBe("the pane's own output");
    let swaps = 0;
    const swapped = <T>(read: () => T): T => { swaps++; return swapDuring(folder, elsewhere, away, read); };
    const { openSync, readFileSync: origReadFileSync } = fs;
    track(spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof fs.openSync>) => (args[0] === path ? swapped(() => openSync(...args)) : openSync(...args))) as typeof fs.openSync));
    track(spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => (args[0] === path ? swapped(() => origReadFileSync(...args)) : origReadFileSync(...args))) as typeof fs.readFileSync));
    expect(transcriptToolOutput("claude-transcript", path, "toolu_1")).toBeNull();
    expect(swaps).toBeGreaterThan(0);
  }));
});
