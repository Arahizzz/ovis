import { afterEach, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { appendFileSync, chmodSync, closeSync, mkdirSync, openSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { tempTracker } from "../shared/fs-test-helpers.ts";
import type { HerdrPane } from "../shared/protocol.ts";
import { forgetPaneTranscriptState, forgetTranscriptState, MAX_PAGE_PROMPTS, TRANSCRIPT_WINDOW_BYTES, transcriptPage, transcriptToolOutput } from "./conversation.ts";
import { recentProcessTable } from "./gjc-runtime.ts";
import * as herdr from "./herdr/client.ts";
import { kimiTranscriptForPane, kimiTranscriptPathForPane, kimiWireForPane, kimiWireForWindowsProcesses, parseKimiTranscript } from "./kimi.ts";
import { processStartedAt } from "./process-start.ts";
import { TOOL_OUTPUT_CHARS } from "./tool-output.ts";
import { turnStarts } from "./transcript-turns.ts";
import * as windowsProcesses from "./windows-processes.ts";
import { tryWindowsProcessTable, windowsTableWatermark, type ProcessRow } from "./windows-processes.ts";

const temps = tempTracker();
afterEach(() => { temps.cleanup(); forgetTranscriptState(); });
const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
const SHELL_PID = process.pid === 10_000 ? 10_001 : 10_000;
const TEST_PROCESS_START = 1_000;
const testProcessIdentity = process.platform === "linux" || process.platform === "darwin" ? undefined : {
  startUpperBound: (pid: number) => pid === process.pid ? TEST_PROCESS_START : null,
  program: (pid: number) => pid === process.pid ? String(TEST_PROCESS_START) : null,
};
const kimiWireForTestPane = (paneId: string, pids: number[], home: string) => kimiWireForPane(paneId, pids, home, testProcessIdentity);
let panes = 0;
const kimiWireForProcesses = (pids: number[], home: string) => kimiWireForTestPane(`w1:p${++panes}`, pids, home);
const liveLock = (pid = process.pid) => ({ version: 1, token: `${pid}:x`, pid, hostname: hostname(), startedAt: Date.now(), clientIdentity: "kimi_code_cli" });
const kimiPrompt = (content: unknown) => ({ type: "context.append_message", message: { role: "user", origin: { kind: "user" }, content } });
const kimiAnswer = (text: string) => ({ type: "context.append_loop_event", event: { type: "content.part", part: { type: "text", text } } });
const windowsKimiRows = (pid = process.pid, started = Date.now() - 10_000): ProcessRow[] => [
  { pid: SHELL_PID, parent: 0, path: "C:\\Windows\\PowerShell\\powershell.exe", commandLine: "powershell.exe", started: started - 1_000 },
  { pid, parent: SHELL_PID, path: "C:\\Tools\\kimi.exe", commandLine: "kimi.exe", started },
];

function kimiHome(...sessions: string[]) {
  const home = realpathSync(temps.make("kimi-home-"));
  const wire = (id: string) => join(home, ".kimi-code", "sessions", "wd_work_0123456789ab", id, "agents", "main", "wire.jsonl");
  for (const id of sessions) { mkdirSync(join(wire(id), ".."), { recursive: true }); writeFileSync(wire(id), ""); }
  const locks = join(home, ".kimi-code", "locks", "sessions");
  mkdirSync(locks, { recursive: true });
  return {
    home, wire,
    lock: (id: string, body: unknown) => writeFileSync(join(locks, `${id}.lock`), typeof body === "string" ? body : JSON.stringify(body)),
    unlock: (id: string) => rmSync(join(locks, `${id}.lock`)),
  };
}
function allPagedTexts(path: string, mapText = (t: string) => t): string[] {
  const shown = (page: ReturnType<typeof transcriptPage>) => page.turns.map((t) => t.parts.map((p) => p.kind === "text" ? mapText(p.text) : "").join(""));
  const newest = transcriptPage("kimi-transcript", path);
  const all = [...shown(newest)];
  for (let page = newest, n = 0; page.cursor && n < 5; n++) {
    page = transcriptPage("kimi-transcript", path, { before: page.cursor, history_id: page.history_id });
    all.unshift(...shown(page));
  }
  return all;
}
function setupHistory(home: string, wirePath: string, initial = jsonl([{ content: "hello" }]), cwd = "/work") {
  writeFileSync(join(wirePath, "..", "..", "..", "state.json"), JSON.stringify({ id: "session_a", version: 2, cwd }));
  const history = join(home, ".kimi-code", "user-history", `${createHash("md5").update(cwd).digest("hex")}.jsonl`);
  mkdirSync(join(history, ".."), { recursive: true });
  writeFileSync(history, initial);
  return history;
}
async function withWin32Probe(probeImpl: () => Promise<ProcessRow[] | null>, fn: (probe: ReturnType<typeof spyOn>) => Promise<void>) {
  const info = spyOn(herdr, "paneProcessInfo").mockImplementation(async (paneId) => ({ pane_id: paneId, shell_pid: SHELL_PID, foreground_processes: [{ pid: SHELL_PID, name: "powershell.exe", argv: ["powershell.exe"] }] }) as Awaited<ReturnType<typeof herdr.paneProcessInfo>>);
  const probe = spyOn(windowsProcesses, "tryWindowsProcessTable").mockImplementation(probeImpl);
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "win32" });
  try { await fn(probe); } finally { Object.defineProperty(process, "platform", platform); info.mockRestore(); probe.mockRestore(); }
}

const WIRE = [
  { type: "metadata", protocol_version: "1.5", created_at: 1793439028458 },
  { type: "context.append_message", agentId: "main", message: { role: "user", content: [{ type: "text", text: "Sag Hallo" }] } },
  { type: "context.append_loop_event", agentId: "main", event: { type: "content.part", part: { type: "think", think: "ueberlege" } }, time: 1793439030000 },
  { type: "context.append_loop_event", agentId: "main", event: { type: "content.part", part: { type: "text", text: "Hallo!" } }, time: 1793439031000 },
  { type: "context.append_loop_event", agentId: "main", event: { type: "tool.call", toolCallId: "tool_1", name: "Bash", args: { command: "echo hi" }, display: { kind: "command", command: "echo hi" } }, time: 1793439032000 },
  { type: "context.append_loop_event", agentId: "main", event: { type: "tool.result", toolCallId: "tool_1", result: { output: "hi\n" } }, time: 1793439033000 },
  { type: "context.append_loop_event", agentId: "main", event: { type: "tool.call", toolCallId: "tool_2", name: "Read", args: { path: "/x" } }, time: 1793439034000 },
  { type: "context.append_loop_event", agentId: "main", event: { type: "tool.result", toolCallId: "tool_2", result: { output: "kaputt", isError: true } }, time: 1793439035000 },
  { type: "context.append_message", agentId: "main", message: { role: "user", content: "Und Tschau" } },
  { type: "context.append_loop_event", agentId: "main", event: { type: "content.part", part: { type: "text", text: "Tschau!" } }, time: 1793439036000 },
].map((r) => JSON.stringify(r)).join("\n");

it("parses wire.jsonl turns, pending tools, broken/null/wild lines, meta filtering, image prompts, and trimmed tool outputs", () => {
  const turns = parseKimiTranscript(WIRE);
  expect(turns.map((t) => t.role)).toEqual(["user", "assistant", "user", "assistant"]);
  expect([turns[0]!.parts, turns[1]!.ts, turns[1]!.parts[0], turns[2]!.parts, turns[3]!.parts]).toEqual([
    [{ kind: "text", text: "Sag Hallo" }], new Date(1793439030000).toISOString(), { kind: "thinking", text: "ueberlege" },
    [{ kind: "text", text: "Und Tschau" }], [{ kind: "text", text: "Tschau!" }],
  ]);
  expect(turns[1]!.parts.find((p) => p.kind === "tool" && p.name === "Bash")).toMatchObject({ kind: "tool", summary: "echo hi", input: JSON.stringify({ command: "echo hi" }), output: "hi\n", state: "ok", call_id: "tool_1" });
  expect(turns[1]!.parts.find((p) => p.kind === "tool" && p.name === "Read")).toMatchObject({ kind: "tool", summary: "Read", output: "kaputt", state: "error", error: true });
  const bytes = Buffer.from(WIRE), starts = turnStarts(bytes, "kimi-transcript");
  expect([starts.length, bytes.subarray(starts[0]!).toString("utf8").includes("Sag Hallo"), bytes.subarray(starts[1]!).toString("utf8").includes("Und Tschau")]).toEqual([2, true, true]);

  // Pending tool & broken line
  const pending = parseKimiTranscript(jsonl([{ type: "context.append_message", message: { role: "user", content: "x" } }, { type: "context.append_loop_event", event: { type: "tool.call", toolCallId: "tool_9", name: "Bash", args: { command: "sleep 9" } } }]));
  expect(pending[1]!.parts[0]).toMatchObject({ kind: "tool", state: "pending", output: "" });
  expect(parseKimiTranscript(`{not json}\n${JSON.stringify({ type: "context.append_message", message: { role: "user", content: "hi" } })}\n`)).toEqual([{ role: "user", ts: null, parts: [{ kind: "text", text: "hi" }] }]);

  // Meta traffic dropped
  const metaWire = jsonl([
    { type: "context.append_message", message: { role: "user", origin: { kind: "injection", variant: "system_reminder" }, content: [{ type: "text", text: "<system-reminder>x</system-reminder>" }] } },
    { type: "context.append_message", message: { role: "user", origin: { kind: "injection", variant: "agents_md" }, content: [{ type: "text", text: "# AGENTS.md" }] } },
    { type: "context.append_message", message: { role: "user", origin: { kind: "task", taskId: "bash-1", status: "completed" }, content: [{ type: "text", text: "<notification>" }] } },
    { type: "context.append_message", message: { role: "user", origin: { kind: "cron_job", jobId: "j1" }, content: [{ type: "text", text: "<cron-fire>" }] } },
    { type: "context.append_message", message: { role: "user", origin: { kind: "skill_activation" }, content: [{ type: "text", text: "skill" }] } },
    kimiPrompt([{ type: "text", text: "Echte Frage" }]),
    { ...kimiAnswer("Antwort"), agentId: "main", time: 1793439036000 },
  ]);
  const metaTurns = parseKimiTranscript(metaWire);
  expect([metaTurns.length, metaTurns[0], metaTurns[1]!.role, turnStarts(Buffer.from(metaWire), "kimi-transcript").length])
    .toEqual([2, { role: "user", ts: null, parts: [{ kind: "text", text: "Echte Frage" }] }, "assistant", 1]);

  // Image-only prompt paging
  const imgWire = jsonl([kimiPrompt("first"), kimiAnswer("one"), kimiPrompt([{ type: "image_url", imageUrl: { url: "file:///x.png" } }]), kimiAnswer("two")]);
  expect([parseKimiTranscript(imgWire).filter((t) => t.role === "user").length, turnStarts(Buffer.from(imgWire), "kimi-transcript").length]).toEqual([2, 2]);

  // Long tool result trimming
  const long = "x".repeat(TOOL_OUTPUT_CHARS * 3);
  const tools = parseKimiTranscript(jsonl([
    { type: "context.append_loop_event", event: { type: "tool.call", toolCallId: "tool_big", name: "Bash", args: { command: "big" } } },
    { type: "context.append_loop_event", event: { type: "tool.result", toolCallId: "tool_big", result: { output: long } } },
    { type: "context.append_loop_event", event: { type: "tool.call", toolCallId: "tool_small", name: "Bash", args: { command: "small" } } },
    { type: "context.append_loop_event", event: { type: "tool.result", toolCallId: "tool_small", result: { output: "ok" } } },
  ])).flatMap((t) => t.parts).filter((p) => p.kind === "tool");
  expect([tools.map((t) => [t.output_ref, t.output_size]), tools[0]!.output.endsWith("… trimmed"), tools[1]]).toEqual([
    [["tool_big", long.length], [undefined, undefined]], true, expect.objectContaining({ output: "ok", state: "ok" }),
  ]);

  // Null record and wild timestamp
  const wild = parseKimiTranscript([
    "null",
    JSON.stringify({ ...kimiAnswer("vorher"), time: 9e18 }),
    JSON.stringify({ type: "context.append_message", message: { role: "user", content: "hi" } }),
    JSON.stringify({ ...kimiAnswer("Antwort"), time: 1793439036000 }),
  ].join("\n"));
  expect(wild).toEqual([
    { role: "assistant", ts: null, parts: [{ kind: "text", text: "vorher" }] },
    { role: "user", ts: null, parts: [{ kind: "text", text: "hi" }] },
    { role: "assistant", ts: new Date(1793439036000).toISOString(), parts: [{ kind: "text", text: "Antwort" }] },
  ]);
});

it("serves no tool output from another wire log swapped into place around open", () => {
  const root = temps.make("kimi-swap-"), folder = join(root, "main"), elsewhere = join(root, "elsewhere"), away = join(root, "away"), path = join(folder, "wire.jsonl");
  mkdirSync(folder); mkdirSync(elsewhere);
  writeFileSync(path, WIRE);
  writeFileSync(join(elsewhere, "wire.jsonl"), WIRE.replace('"kaputt"', '"FRGNDT"'));
  expect(transcriptToolOutput("kimi-transcript", path, "tool_2")).toBe("kaputt");
  let swaps = 0;
  const real = fs.openSync;
  const spy = spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
    if (args[0] !== path) return real(...args);
    swaps++; renameSync(folder, away); renameSync(elsewhere, folder);
    try { return real(...args); } finally { renameSync(folder, elsewhere); renameSync(away, folder); }
  }) as typeof fs.openSync);
  let answered: string | null;
  try { answered = transcriptToolOutput("kimi-transcript", path, "tool_2"); } finally { spy.mockRestore(); }
  expect([swaps > 0, answered]).toEqual([true, null]);
});

it("binds live locks across normal and managed stores, ignores invalid/ambiguous locks, and forgets closed pane proof", () => {
  const { home, wire, lock, unlock } = kimiHome("session_a", "session_b");
  lock("session_a", liveLock());
  expect([kimiWireForProcesses([process.pid], home), kimiWireForProcesses([process.pid + 1_000_000], home)]).toEqual([wire("session_a"), null]);
  unlock("session_a"); lock("session_b", liveLock());
  expect(kimiWireForProcesses([process.pid], home)).toBe(wire("session_b"));
  // Ambiguous dual locks -> null
  lock("session_a", liveLock());
  expect(kimiWireForProcesses([process.pid], home)).toBeNull();

  // Managed workspace store
  const managed = kimiHome();
  const mPath = join(managed.home, ".kimi-code", "sessions", "wm_6f1c2d3e-0000-4000-8000-000000000000", "session_w", "agents", "main", "wire.jsonl");
  mkdirSync(join(mPath, ".."), { recursive: true }); writeFileSync(mPath, "");
  managed.lock("session_w", liveLock());
  expect(kimiWireForProcesses([process.pid], managed.home)).toBe(mPath);

  // Closed pane proof forgotten
  const closed = kimiHome("session_a");
  closed.lock("session_a", liveLock());
  const lookup = () => kimiWireForTestPane("closed-pane", [process.pid], closed.home);
  expect(lookup()).toBe(closed.wire("session_a"));
  closed.unlock("session_a");
  expect(lookup()).toBe(closed.wire("session_a"));
  forgetPaneTranscriptState("closed-pane");
  expect(lookup()).toBeNull();

  // Crashed, foreign host, broken, and pre-start locks all ignored
  const bad = kimiHome("session_old", "session_far");
  bad.lock("session_old", { ...liveLock(), startedAt: 1 });
  bad.lock("session_far", { ...liveLock(), hostname: `${hostname()}-elsewhere` });
  bad.lock("session_null", "null");
  bad.lock("session_junk", "{");
  expect(kimiWireForProcesses([process.pid], bad.home)).toBeNull();
  const early = kimiHome("session_old");
  early.lock("session_old", { ...liveLock(), startedAt: testProcessIdentity === undefined ? processStartedAt(process.pid)! : TEST_PROCESS_START - 1 });
  expect(kimiWireForProcesses([process.pid], early.home)).toBeNull();
});

it("handles Windows Kimi binding, console-host exclusion, missing metadata/table, and table probe parsing", async () => {
  const { home, wire, lock, unlock } = kimiHome("session_a", "session_sep");
  const rows = windowsKimiRows(), started = rows[1]!.started!;
  lock("session_a", { ...liveLock(), startedAt: started + 1 });
  expect(kimiWireForWindowsProcesses("win:p1", SHELL_PID, rows, home)).toBe(wire("session_a"));
  unlock("session_a");
  // Idle binding survives lock removal, missing start/exec metadata, and unavailable table
  const missingStart: ProcessRow[] = [rows[0]!, { pid: rows[1]!.pid, parent: rows[1]!.parent, path: rows[1]!.path, commandLine: rows[1]!.commandLine }];
  const missingExec: ProcessRow[] = [rows[0]!, { pid: rows[1]!.pid, parent: rows[1]!.parent, path: null, commandLine: null, started }];
  expect([
    kimiWireForWindowsProcesses("win:p1", SHELL_PID, rows, home),
    kimiWireForWindowsProcesses("win:p1", SHELL_PID, missingStart, home),
    kimiWireForWindowsProcesses("win:p1", SHELL_PID, rows, home),
    kimiWireForWindowsProcesses("win:p1", SHELL_PID, missingExec, home),
    kimiWireForWindowsProcesses("win:p1", SHELL_PID, null, home),
    kimiWireForWindowsProcesses("win:p1", SHELL_PID, rows, home),
  ]).toEqual([wire("session_a"), null, wire("session_a"), null, null, wire("session_a")]);

  // Script-run node.exe Kimi with null commandLine keeps idle binding
  const nodeRows: ProcessRow[] = [rows[0]!, { pid: process.pid, parent: SHELL_PID, path: "C:\\Program Files\\nodejs\\node.exe", commandLine: '"C:\\Program Files\\nodejs\\node.exe" C:\\Tools\\kimi.js', started }];
  const missingNodeCmd: ProcessRow[] = [rows[0]!, { pid: process.pid, parent: SHELL_PID, path: "C:\\Program Files\\nodejs\\node.exe", commandLine: null, started }];
  lock("session_a", { ...liveLock(), startedAt: started + 1 });
  expect(kimiWireForWindowsProcesses("win:node", SHELL_PID, nodeRows, home)).toBe(wire("session_a"));
  unlock("session_a");
  expect([kimiWireForWindowsProcesses("win:node", SHELL_PID, missingNodeCmd, home), kimiWireForWindowsProcesses("win:node", SHELL_PID, nodeRows, home)]).toEqual([null, wire("session_a")]);

  // Pre-start lock and pane without Kimi refused
  lock("session_a", { ...liveLock(), startedAt: started - 1 });
  expect([kimiWireForWindowsProcesses("win:p2", SHELL_PID, rows, home), kimiWireForWindowsProcesses("win:p3", SHELL_PID, [rows[0]!], home)]).toEqual([null, null]);
  unlock("session_a");

  // Separate console host excluded, arg mention allowed
  const hostPid = [SHELL_PID + 50, SHELL_PID + 51].find((p) => p !== process.pid)!;
  lock("session_sep", { ...liveLock(process.pid), startedAt: started + 10 });
  const hosts: [string | null, string | null][] = [
    ["C:\\Windows\\System32\\conhost.exe", "conhost.exe 0x4"],
    [null, "\\??\\C:\\Windows\\System32\\conhost.exe 0x4"],
    [null, '"C:\\Windows\\System32\\conhost.exe" 0x4'],
    ["C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal\\OpenConsole.exe", "OpenConsole.exe --headless"],
    [null, '"C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal\\OpenConsole.exe" --headless'],
  ];
  for (const [i, [path, commandLine]] of hosts.entries()) {
    expect(kimiWireForWindowsProcesses(`win:sep-${i}`, SHELL_PID, [...rows, { pid: hostPid, parent: process.pid, path, commandLine, started: started + 5 }], home)).toBeNull();
  }
  expect(kimiWireForWindowsProcesses("win:arg-conhost", SHELL_PID, [...rows, { pid: hostPid, parent: process.pid, path: null, commandLine: "cmd.exe /c echo C:\\Windows\\System32\\conhost.exe", started: started + 5 }], home)).toContain("session_sep");

  // tryWindowsProcessTable parsing
  expect(await tryWindowsProcessTable(1_000, [process.execPath, "-e", "console.log('[]')"])).toEqual([]);
  for (const script of ["console.log('not json')", "console.log('null')", "console.log('{}')", "console.log('[{}]')", "", "process.exit(1)"]) {
    expect(await tryWindowsProcessTable(1_000, [process.execPath, "-e", script])).toBeNull();
  }
});

it("coalesces Windows probes, shares recent table, retries misses, and honors freshAfter watermark", async () => {
  const { home, wire, lock, unlock } = kimiHome("session_a");
  const rows = windowsKimiRows();
  lock("session_a", { ...liveLock(), startedAt: rows[1]!.started! + 1 });
  let table: ProcessRow[] | null = rows;
  await withWin32Probe(async () => table, async (probe) => {
    const pane = { pane_id: "win:route" } as HerdrPane;
    expect(await kimiTranscriptPathForPane(pane, home)).toBe(wire("session_a"));
    unlock("session_a"); table = null;
    expect(await kimiTranscriptPathForPane(pane, home)).toBeNull();
    table = rows;
    expect([await kimiTranscriptPathForPane(pane, home), probe.mock.calls.length]).toEqual([wire("session_a"), 3]);
  });

  // Coalescing concurrent probes + warm discovery reuse
  forgetTranscriptState();
  lock("session_a", { ...liveLock(), startedAt: rows[1]!.started! + 1 });
  const pending = Promise.withResolvers<ProcessRow[] | null>();
  await withWin32Probe(() => pending.promise, async (probe) => {
    const calls = [1, 2, 3, 4].map((n) => kimiTranscriptPathForPane({ pane_id: `win:conc-${n}` } as HerdrPane, home));
    await Promise.resolve(); await Promise.resolve();
    pending.resolve(rows);
    expect(await Promise.all(calls)).toEqual([wire("session_a"), wire("session_a"), wire("session_a"), wire("session_a")]);
    expect(await kimiTranscriptPathForPane({ pane_id: "win:conc-1" } as HerdrPane, home, { fresh: false })).toBe(wire("session_a"));
    expect(probe).toHaveBeenCalledTimes(1);
  });

  // Shared table with OmO/GJC, cached miss retry, watermark, out-of-order late probe
  forgetTranscriptState();
  const shellOnly: ProcessRow[] = [{ pid: SHELL_PID, parent: 0, path: "C:\\Windows\\PowerShell\\powershell.exe", commandLine: "powershell.exe", started: Date.now() - 20_000 }];
  const started1 = Date.now() - 10_000, rows1 = windowsKimiRows(process.pid, started1), rows2 = windowsKimiRows(process.pid, started1 + 500);
  let sharedTable: ProcessRow[] = shellOnly;
  await withWin32Probe(async () => sharedTable, async (probe) => {
    expect([await recentProcessTable(), probe.mock.calls.length]).toEqual([shellOnly, 1]);
    sharedTable = rows1;
    lock("session_a", { ...liveLock(), startedAt: started1 + 1 });
    const first = await kimiTranscriptForPane({ pane_id: "win:shared" } as HerdrPane, home, { fresh: false });
    expect([first, probe.mock.calls.length]).toEqual([{ path: wire("session_a"), owner: `${process.pid}:${started1}` }, 2]);
    expect(await kimiTranscriptForPane({ pane_id: "win:shared-2" } as HerdrPane, home, { fresh: false })).toEqual(first);
    expect(probe).toHaveBeenCalledTimes(2);

    const oldProbe = Promise.withResolvers<ProcessRow[] | null>();
    let call = 0;
    probe.mockImplementation(() => (++call === 1 ? oldProbe.promise : Promise.resolve(rows2)));
    lock("session_a", { ...liveLock(), startedAt: started1 + 501 });
    const older = kimiTranscriptForPane({ pane_id: "win:older" } as HerdrPane, home, { fresh: true });
    await Promise.resolve(); await Promise.resolve();
    const newer = await kimiTranscriptForPane({ pane_id: "win:shared" } as HerdrPane, home, { fresh: true, freshAfter: windowsTableWatermark() });
    expect([newer, newer?.owner !== first?.owner]).toEqual([{ path: wire("session_a"), owner: `${process.pid}:${started1 + 500}` }, true]);
    oldProbe.resolve(rows1); await older; expect(call).toBe(2);

    const staleProbe = Promise.withResolvers<ProcessRow[] | null>();
    probe.mockImplementationOnce(() => staleProbe.promise).mockResolvedValue(rows2);
    const staleReq = kimiTranscriptForPane({ pane_id: "win:unrelated" } as HerdrPane, home, { fresh: true });
    await Promise.resolve(); await Promise.resolve();
    expect(await kimiTranscriptForPane({ pane_id: "win:oo-race" } as HerdrPane, home, { fresh: true, freshAfter: windowsTableWatermark() })).toEqual(newer);
    unlock("session_a"); staleProbe.resolve(shellOnly);
    expect([await staleReq, await kimiTranscriptForPane({ pane_id: "win:oo-race" } as HerdrPane, home, { fresh: false })]).toEqual([null, newer]);
  });
});

it("keeps idle session for the same process only, and drops on /new, /sessions, /resume, split lines, or unreadable history", () => {
  const { home, wire, lock, unlock } = kimiHome("session_a", "session_b");
  lock("session_a", liveLock());
  expect(kimiWireForTestPane("w9:p1", [process.pid], home)).toBe(wire("session_a"));
  unlock("session_a");
  expect([
    kimiWireForTestPane("w9:p1", [process.pid], home), kimiWireForTestPane("w9:p2", [process.pid], home),
    kimiWireForTestPane("w9:p1", [process.pid + 1_000_000], home), kimiWireForTestPane("w9:p1", [process.pid], home),
  ]).toEqual([wire("session_a"), null, null, null]);
  lock("session_a", liveLock()); expect(kimiWireForTestPane("w9:p3", [process.pid], home)).toBe(wire("session_a"));
  unlock("session_a"); lock("session_a", { ...liveLock(), pid: process.ppid });
  expect(kimiWireForTestPane("w9:p3", [process.pid], home)).toBeNull();
  unlock("session_a"); lock("session_a", liveLock()); expect(kimiWireForTestPane("w9:p1", [process.pid], home)).toBe(wire("session_a"));
  unlock("session_a"); lock("session_b", liveLock()); expect(kimiWireForTestPane("w9:p1", [process.pid], home)).toBe(wire("session_b"));

  // /new while idle drops session
  const fNew = kimiHome("session_a");
  fNew.lock("session_a", liveLock()); expect(kimiWireForTestPane("w8:p1", [process.pid], fNew.home)).toBe(fNew.wire("session_a"));
  fNew.unlock("session_a"); expect(kimiWireForTestPane("w8:p1", [process.pid], fNew.home)).toBe(fNew.wire("session_a"));
  const later = new Date(Date.now() + 5_000);
  mkdirSync(join(fNew.wire("session_a"), "..", "..", "..", "..", "session_b"));
  utimesSync(join(fNew.wire("session_a"), "..", "..", "..", ".."), later, later);
  expect(kimiWireForTestPane("w8:p1", [process.pid], fNew.home)).toBeNull();

  // /resume and /sessions (including lingering lock, split writes, and oversized history)
  const fHist = kimiHome("session_a", "session_b");
  const history = setupHistory(fHist.home, fHist.wire("session_a"));
  const touch = (p: string, ms: number) => { const t = new Date(Date.now() + ms); utimesSync(p, t, t); };
  const read = (pane = "w7:p1") => kimiWireForTestPane(pane, [process.pid], fHist.home);
  fHist.lock("session_a", liveLock()); expect(read()).toBe(fHist.wire("session_a"));
  fHist.unlock("session_a");
  appendFileSync(history, jsonl([{ content: "/help" }, { content: "a prompt not sent yet" }]));
  expect(read()).toBe(fHist.wire("session_a"));
  appendFileSync(history, jsonl([{ content: "/resume session_b" }]));
  expect([read(), read()]).toEqual([null, null]);
  fHist.lock("session_b", liveLock()); expect(read()).toBe(fHist.wire("session_b"));
  fHist.unlock("session_b");

  fHist.lock("session_a", liveLock()); expect(read("w6:p1")).toBe(fHist.wire("session_a"));
  appendFileSync(history, jsonl([{ content: "/sessions" }])); touch(history, 500); touch(fHist.wire("session_a"), 1_000);
  expect(read("w6:p1")).toBe(fHist.wire("session_a"));
  appendFileSync(history, jsonl([{ content: "/sessions" }])); touch(history, 1_500);
  expect(read("w6:p1")).toBeNull();
  fHist.unlock("session_a"); expect(read("w6:p1")).toBeNull();
  fHist.lock("session_a", { ...liveLock(), startedAt: Date.now() + 1_000 }); expect(read("w6:p1")).toBe(fHist.wire("session_a"));
  fHist.unlock("session_a"); expect(read("w6:p1")).toBe(fHist.wire("session_a"));
  appendFileSync(history, '{"content":"/resu'); expect(read("w6:p1")).toBe(fHist.wire("session_a"));
  appendFileSync(history, 'me session_b"}\n'); expect(read("w6:p1")).toBeNull();
  fHist.lock("session_a", { ...liveLock(), startedAt: Date.now() + 2_000 }); expect(read("w6:p1")).toBe(fHist.wire("session_a"));
  appendFileSync(history, jsonl([{ content: "/sessions" }, { content: "x".repeat(1024 * 1024) }])); touch(history, 3_000);
  expect(read("w6:p1")).toBeNull();
  fHist.unlock("session_a"); expect(read("w6:p1")).toBeNull();

  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const fPerm = kimiHome("session_a"), h = setupHistory(fPerm.home, fPerm.wire("session_a"), "");
    fPerm.lock("session_a", liveLock()); expect(kimiWireForTestPane("w5:p1", [process.pid], fPerm.home)).toBe(fPerm.wire("session_a"));
    fPerm.unlock("session_a"); chmodSync(h, 0o000);
    try { expect(kimiWireForTestPane("w5:p1", [process.pid], fPerm.home)).toBeNull(); } finally { chmodSync(h, 0o600); }
  }
});

it.skipIf(process.platform !== "linux")("without a lock, binds the main wire log the process holds open, never a sub-agent's", () => {
  const { home, wire } = kimiHome("session_m");
  const sub = join(wire("session_m"), "..", "..", "sub1", "wire.jsonl");
  mkdirSync(join(sub, ".."), { recursive: true }); writeFileSync(sub, "");
  const subFd = openSync(sub, "r");
  try {
    expect(kimiWireForProcesses([process.pid], home)).toBeNull();
    const mainFd = openSync(wire("session_m"), "r");
    try { expect(kimiWireForProcesses([process.pid], home)).toBe(wire("session_m")); } finally { closeSync(mainFd); }
  } finally { closeSync(subFd); }
});

it("handles /undo across single, cached, multi-page, unterminated, and oversized windows, plus newest model metadata", () => {
  const undoText = jsonl([kimiPrompt("one"), kimiAnswer("A1"), kimiPrompt("two"), kimiAnswer("A2"), { type: "context.undo", count: 1 }, kimiPrompt("two-fixed"), kimiAnswer("A3")]);
  expect(parseKimiTranscript(undoText).map((t) => `${t.role}:${t.parts.map((p) => p.kind === "text" ? p.text : "").join("")}`))
    .toEqual(["user:one", "assistant:A1", "user:two-fixed", "assistant:A3"]);

  const path = kimiHome("session_u").wire("session_u");
  const prompt = (text: string) => kimiPrompt([{ type: "text", text }]);
  const undo = (count: number) => [{ type: "agent.switched", turns: count, branch: "b1", base: { branch: "main", line: 1 } }, { type: "context.undo", agentId: "main", count }, { type: "context.undone", turns: count }];
  const texts = () => transcriptPage("kimi-transcript", path).turns.map((t) => t.parts.map((p) => p.kind === "text" ? p.text : "").join(""));
  writeFileSync(path, jsonl([prompt("one"), kimiAnswer("A1"), prompt("two"), kimiAnswer("A2"), ...undo(2)]));
  expect(texts()).toEqual([]);
  forgetTranscriptState();
  writeFileSync(path, jsonl([prompt("one"), kimiAnswer("A1"), prompt("two"), kimiAnswer("A2")]));
  expect(texts()).toEqual(["one", "A1", "two", "A2"]);
  appendFileSync(path, jsonl([...undo(2), prompt("new"), kimiAnswer("A3")]));
  expect(texts()).toEqual(["new", "A3"]);
  forgetTranscriptState(); expect(texts()).toEqual(["new", "A3"]);

  // Multi-page and unterminated undo
  const turns = Array.from({ length: MAX_PAGE_PROMPTS + 10 }, (_, i) => kimiPrompt(`turn ${i}`));
  const pPath = kimiHome("session_p").wire("session_p");
  writeFileSync(pPath, jsonl([...turns, { type: "context.undo", count: turns.length - 5 }, kimiPrompt("after")]));
  expect(allPagedTexts(pPath)).toEqual(["turn 0", "turn 1", "turn 2", "turn 3", "turn 4", "after"]);
  const nPath = kimiHome("session_n").wire("session_n");
  writeFileSync(nPath, jsonl(turns) + JSON.stringify({ type: "context.undo", count: turns.length - 5 }));
  expect(allPagedTexts(nPath)).toEqual(["turn 0", "turn 1", "turn 2", "turn 3", "turn 4"]);

  // Oversized prompt across window boundary
  const wPath = kimiHome("session_w").wire("session_w");
  const keep = JSON.stringify(kimiPrompt("keep")) + "\n";
  const pad = JSON.stringify({ type: "padding", text: "x".repeat(TRANSCRIPT_WINDOW_BYTES - keep.length - 70_000 - 40) }) + "\n";
  writeFileSync(wPath, keep + pad + JSON.stringify(kimiPrompt("y".repeat(100 * 1024))) + "\n" + jsonl([{ type: "context.undo", count: 1 }]) + JSON.stringify(kimiPrompt("after")) + "\n");
  const all = allPagedTexts(wPath, (t) => t.slice(0, 5));
  expect([all[0], all.at(-1)]).toEqual(["keep", "after"]);

  // Newest model between head and newest page
  const mPath = kimiHome("session_m").wire("session_m");
  const req = (model: string, kind = "loop") => ({ type: "llm.request", agentId: "main", kind, provider: "kimi", model, thinkingEffort: "high", toolSelect: true, systemPromptHash: "h", toolsHash: "t", messageCount: 1 });
  writeFileSync(mPath, jsonl([req("first"), kimiPrompt("start"), { type: "padding", text: "x".repeat(70 * 1024) }, req("second"), req("summarizer", "compaction"), ...Array.from({ length: 130 }, (_, i) => kimiPrompt(`turn ${i}`))]));
  const page = transcriptPage("kimi-transcript", mPath);
  expect([typeof page.cursor, page.metadata]).toEqual(["string", { model: "second", reasoning_effort: "high" }]);
  forgetTranscriptState();
  expect(transcriptPage("kimi-transcript", mPath).metadata).toEqual({ model: "second", reasoning_effort: "high" });
  appendFileSync(mPath, jsonl([req("third")]));
  expect(transcriptPage("kimi-transcript", mPath).metadata.model).toBe("third");
});
