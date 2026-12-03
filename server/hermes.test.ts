import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withTempDir } from "../shared/fs-test-helpers.ts";
import type { ConversationPart, ConversationTurn } from "../shared/protocol.ts";
import { conversationFinishPresented } from "../src/lib/panePresentation.ts";
import { ConversationNotStarted, ConversationUnavailable, HistoryChanged, TRANSCRIPT_WINDOW_BYTES, type RecognizedConversation } from "./conversation.ts";
import { hermesLauncherArgv } from "./fixtures/hermes-installed-launcher.ts";
import {
  defaultHermesHome, forgetHermesTranscriptState, hermesBreadcrumbSession, hermesConversationPage, hermesDbPath,
  hermesHomeInPsLine, hermesTerminalId, hermesToolOutput, hermesToolSummary, hermesTranscriptForPane,
  isHermesProcess, parseHermesRows, processHermesHome, type HermesMessageRow,
} from "./hermes.ts";
import { toolSummary } from "./transcript-records.ts";

type ToolPart = Extract<ConversationPart, { kind: "tool" }>;
const row = (id: number, role: string, extra: Record<string, unknown> = {}): HermesMessageRow =>
  ({ id, role, content: null, tool_call_id: null, tool_calls: null, tool_name: null, reasoning: null, timestamp: 1700000000 + id, ...extra }) as HermesMessageRow;
const toolParts = (turns: readonly ConversationTurn[]): ToolPart[] =>
  turns.flatMap((t) => t.parts).filter((p): p is ToolPart => p.kind === "tool");

describe("hermes paths, processes, store, and breadcrumbs", () => {
  it("computes default homes across platforms and recognizes hermes processes", () => withTempDir("hermes-home-", (root) => {
    expect([defaultHermesHome("/test/home"), hermesDbPath("/test/home/.hermes")]).toEqual(["/test/home/.hermes", "/test/home/.hermes/state.db"]);
    const profile = join(root, "profile"), local = join(root, "local"), env = { LOCALAPPDATA: local };
    const store = (dir: string) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "state.db"), ""); };
    expect([defaultHermesHome(profile, env, "win32"), defaultHermesHome(profile, {}, "win32")]).toEqual([join(local, "hermes"), join(profile, "AppData", "Local", "hermes")]);
    store(join(profile, ".hermes"));
    expect(defaultHermesHome(profile, env, "win32")).toBe(join(profile, ".hermes"));
    store(join(local, "hermes"));
    expect([hermesDbPath(defaultHermesHome(profile, env, "win32")), defaultHermesHome(profile, { ...env, HERMES_HOME: join(root, "set") }, "win32"), defaultHermesHome(profile, env, "linux")])
      .toEqual([join(local, "hermes", "state.db"), join(root, "set"), join(profile, ".hermes")]);

    for (const yes of [
      { name: "hermes" }, { name: "hermes.exe" }, { argv0: "/home/riki/.local/bin/hermes" },
      { argv: ["C:\\Tools\\Hermes.EXE"] }, { name: "python", argv: ["python3", "/path/to/hermes", "chat"] },
      { name: "python", argv: ["python", "/home/riki/.hermes/hermes-agent/hermes"] },
    ]) expect(isHermesProcess(yes)).toBe(true);
    for (const no of [{ name: "node", argv0: "node" }, { name: "claude" }, { name: "bash" }]) expect(isHermesProcess(no)).toBe(false);

    expect([
      hermesHomeInPsLine("python hermes HERMES_HOME=/tmp/arg HOME=/Users/alice HERMES_HOME=/Users/alice/Hermes Profiles/work TERM=xterm"),
      hermesHomeInPsLine("hermes HOME=/Users/alice TERM=xterm"),
      hermesHomeInPsLine("hermes HERMES_HOME= HOME=/Users/alice"),
    ]).toEqual(["/Users/alice/Hermes Profiles/work", null, null]);
  }));

  it.skipIf(process.platform !== "linux" && process.platform !== "darwin")("reads HERMES_HOME from process env, caches it, and resolves installer launcher breadcrumbs", () => withTempDir("hermes-proc-", async (tempDir) => {
    const home = join(tempDir, "home"); mkdirSync(home);
    const child = Bun.spawn([process.execPath, "-e", "console.log('ready'); for await (const _ of Bun.stdin.stream()) {}"], { env: { ...process.env, HERMES_HOME: home }, stdin: "pipe", stdout: "pipe" });
    const argv = ["hermes", "--profile", "work"];
    try {
      await child.stdout.getReader().read();
      expect(await processHermesHome(child.pid, argv)).toBe(home);
      child.kill(); await child.exited;
      expect(await processHermesHome(child.pid, argv)).toBe(home);
    } finally { child.kill(); await child.exited; }

    // Breadcrumb resolution with Python foreground name and installer launcher argv
    const ready = Promise.withResolvers<void>();
    const ttyChild = Bun.spawn(["/bin/sh", "-c", "printf ready; exec cat"], { env: process.env, terminal: { cols: 80, rows: 24, data: () => ready.resolve() } });
    const path = join(tempDir, "herdr.sock");
    const socket = createServer((client) => {
      let input = "";
      client.on("data", (data) => {
        input += data.toString();
        if (!input.endsWith("\n")) return;
        const { id, method } = JSON.parse(input);
        const result = method === "pane.process_info"
          ? { process_info: { foreground_processes: [{ pid: ttyChild.pid, name: "Python", argv: hermesLauncherArgv }] } }
          : { agent: {} };
        client.end(`${JSON.stringify({ id, result })}\n`);
      });
    });
    const previous = process.env["HERDR_SOCKET"];
    try {
      await new Promise<void>((res, rej) => { socket.once("error", rej); socket.listen(path, res); });
      process.env["HERDR_SOCKET"] = path;
      await Promise.race([ready.promise, ttyChild.exited]);
      const terminalId = hermesTerminalId(ttyChild.pid);
      if (terminalId === null) throw new Error("The test process has no terminal");
      const markers = join(tempDir, "terminal-sessions"); mkdirSync(markers);
      writeFileSync(join(markers, terminalId), JSON.stringify({ session_id: "installed-session", cwd: tempDir, ts: Date.now() / 1000 }));
      const dbPath = join(tempDir, "state.db"); writeFileSync(dbPath, "");
      const pane = { agent: "hermes", agent_status: "idle", focused: true, pane_id: "p_1", revision: 0, tab_id: "tab", terminal_id: "term", workspace_id: "work" } as const;
      expect(await hermesTranscriptForPane(pane, tempDir, tempDir)).toEqual({ sessionId: "installed-session", dbPath });
    } finally {
      if (previous === undefined) delete process.env["HERDR_SOCKET"]; else process.env["HERDR_SOCKET"] = previous;
      socket.close(); ttyChild.kill(); await ttyChild.exited; ttyChild.terminal?.close();
    }
  }));

  it.skipIf(process.platform === "win32")("accepts only a current-process breadcrumb for the canonical cwd", () => withTempDir("hermes-crumb-", (tempDir) => {
    const sessionsDir = join(tempDir, "terminal-sessions"), project = join(tempDir, "project"), alias = join(tempDir, "project-link");
    mkdirSync(sessionsDir, { recursive: true }); mkdirSync(project); symlinkSync(project, alias, "dir");
    const crumbFile = join(sessionsDir, "tty-dev-pts-9"), startedAt = 1_791_449_000_000;
    writeFileSync(crumbFile, JSON.stringify({ session_id: "20261008_120000_abc123", cwd: project, ts: startedAt / 1000 }));
    expect([
      hermesBreadcrumbSession(tempDir, "tty-dev-pts-9", alias, startedAt),
      hermesBreadcrumbSession(tempDir, "tty-dev-pts-9", tempDir, startedAt),
      hermesBreadcrumbSession(tempDir, "tty-dev-pts-8", alias, startedAt),
    ]).toEqual(["20261008_120000_abc123", null, null]);
    for (const bad of [{ session_id: "stale", cwd: project, ts: startedAt / 1000 - 2 }, { session_id: "missing-time", cwd: project }]) {
      writeFileSync(crumbFile, JSON.stringify(bad));
      expect(hermesBreadcrumbSession(tempDir, "tty-dev-pts-9", alias, startedAt)).toBeNull();
    }
  }));
});

describe("hermes message rows parsing", () => {
  it("formats attached pictures, preserves other hints, and computes Hermes/shared tool summaries", () => {
    const rows = JSON.parse(readFileSync(new URL("./fixtures/hermes-pictures-0.21.5-rows.json", import.meta.url), "utf8")) as HermesMessageRow[];
    const prompt = "Reply with one word: what color is the attached image? Then use your vision tool to look at ./blue.png and reply with its color in one word.";
    const user = (content: string) => parseHermesRows([{ ...rows[0]!, content }])[0]!.parts[0];
    const skill = readFileSync(new URL("./fixtures/skill-invocations/hermes.txt", import.meta.url), "utf8");
    expect([
      parseHermesRows(rows)[0]!.parts,
      user("Look\n\n[Image attached at: /tmp/a (1)/b c#2.png]\n[screenshot]"),
      user("Look\n\n[Image attached at: /tmp/a[b.png]\n[screenshot]"),
      user("```js\nLook\n```text\n\n[Image attached at: /tmp/a.png]\n[screenshot]"),
      user(`${skill}\n\n[Image attached at: /tmp/a.png]\n[screenshot]`),
    ]).toEqual([
      [{ kind: "text", text: `![red.png](/tmp/hermes-proj/red.png)\n\n${prompt}` }],
      { kind: "text", text: "![b c#2.png](/tmp/a%20%281%29/b%20c%232.png)\n\nLook" },
      { kind: "text", text: "![a[b.png](/tmp/a%5Bb.png)\n\nLook" },
      { kind: "text", text: "![a.png](/tmp/a.png)\n\n```js\nLook\n```text" },
      { kind: "text", text: "![a.png](/tmp/a.png)\n\n/probe-skill hello" },
    ]);
    for (const content of [
      "Look\n\n[Image attached: https://example.com/a.png]\n[screenshot]",
      "Look\n\n[Image attached at: relative/a.png]", "Look\n\n[Image attached at: C:\\pics\\a.png]",
      "Look\n\n[Image attached at: /tmp/a.png]\nmore words", "Look\n\n[Image attached at: /tmp/a.png]\n[screenshot]\n[screenshot]",
      "Look\n\n[Image attached at: /tmp/a.png]", "[Image attached at: /tmp/a.png]",
    ]) expect(user(content)).toEqual({ kind: "text", text: content });

    expect([
      hermesToolSummary("execute_code", { code: "\nprint('hello')\nprint('world')", file_path: "script.py" }),
      hermesToolSummary("write_file", { code: " \n ", file_path: "example.ts" }),
      hermesToolSummary("custom_tool", { description: "Do something" }),
      toolSummary("execute_code", { code: "print('hello')", file_path: "script.py" }),
      toolSummary("write_file", { code: "let x = 1;", path: "test.js" }),
      toolSummary("eval", { language: "js", code: "await check()", summary: "  Run the checks  " }),
      toolSummary("Bash", { command: "bun test", description: "Run the unit tests" }),
      toolSummary("Agent", { prompt: "Find the callers", description: "Find callers" }),
      toolSummary("eval", { code: "1", summary: "x".repeat(200) })?.length,
      toolSummary("Bash", { command: "bun test", description: " " }),
      toolSummary("mcp__notes__add", { summary: "Weekly notes", path: "notes.md" }),
    ]).toEqual(["print('hello')", "example.ts", "Do something", "script.py", "test.js", "Run the checks", "Run the unit tests", "Find callers", 120, "bun test", "notes.md"]);
  });

  it("marks a reply final only where Hermes recorded its stop, never mid-turn, compacted, summary or failed", () => {
    const call = JSON.stringify([{ id: "c1", type: "function", function: { name: "terminal", arguments: '{"command":"ls"}' } }]);
    const phases = (rows: HermesMessageRow[]) => parseHermesRows(rows).flatMap((t) => t.role === "assistant" ? t.parts.filter((p) => p.kind === "text").map((p) => p.kind === "text" ? p.phase ?? null : null) : []);
    const go = row(1, "user", { content: "go" });
    const reply = (id: number, content: string, extra: Record<string, unknown> = {}) => row(id, "assistant", { content, finish_reason: "stop", ...extra });
    const ended = [go, row(2, "assistant", { content: "Looking.", tool_calls: call, finish_reason: "tool_calls" }), row(3, "tool", { tool_call_id: "c1", content: "ok" }), reply(4, "All done.")];
    expect([
      phases(ended), phases(ended.slice(0, 3)),
      phases([...ended, row(5, "user", { content: "again" }), reply(6, "Second.")]),
      phases([go, reply(2, "First."), reply(3, "Second.")]),
      phases([go, reply(2, "Checked.", { finish_reason: "verify_hook_continue" })]),
      phases([go, row(2, "assistant", { content: "Running.", tool_calls: null, tool_calls_bytes: 5 * 1024 * 1024, finish_reason: "tool_calls" })]),
      phases([go, row(2, "assistant", { content: "Running.", tool_calls: null, tool_calls_bytes: 5 * 1024 * 1024 })]),
      phases([go, reply(2, "Done.", { tool_calls: "[]" })]),
      phases([go, reply(2, "Old.", { active: 0, compacted: 1 })]),
      phases([go, reply(2, "[CONTEXT COMPACTION — REFERENCE ONLY] …", { summary: 1 })]),
      phases([go, reply(2, "Failed.", { display_kind: "failed_turn" })]),
      phases([go, reply(2, "…", { display_kind: "hidden" })]),
      phases([go, row(2, "assistant", { content: "Partial." })]),
      conversationFinishPresented({ source: "hermes-transcript", turns: parseHermesRows(ended) }),
      conversationFinishPresented({ source: "hermes-transcript", turns: parseHermesRows(ended.slice(0, 3)) }),
    ]).toEqual([
      [null, "final_answer"], [null], [null, "final_answer", "final_answer"], [null, "final_answer"],
      [null], [null], [null], ["final_answer"], [null], [null], [null], [null], [null], true, false,
    ]);
  });

  it("unpacks batched tool_call rows, decodes terminal envelopes, and maps user/assistant/thinking/error turns", () => {
    const batch = (id: string, calls: unknown) => JSON.stringify([{ id, type: "function", function: { name: "tool_call", arguments: JSON.stringify({ calls }) } }]);
    const batchTurns = parseHermesRows([
      row(1, "user", { content: "plan it" }),
      row(2, "assistant", { tool_calls: batch("call-1", [{ name: "todo_list", arguments: { todos: [{ id: "a", content: "Write the test", status: "in_progress" }] } }]) }),
      row(3, "tool", { tool_call_id: "call-1", tool_name: "todo_list", content: JSON.stringify({ todos: [{ id: "a", content: "Write the test", status: "in_progress" }], revision: 1 }) }),
      row(4, "assistant", { tool_calls: batch("call-2", [{ name: "terminal", arguments: { command: "ls" } }]) }),
      row(5, "tool", { tool_call_id: "call-2", tool_name: "terminal", content: JSON.stringify({ output: "a.txt\nb.txt", exit_code: 0, error: null }) }),
      row(6, "assistant", { tool_calls: batch("call-3", [{ name: "connectors__a", arguments: {} }, { name: "connectors__b", arguments: '{"q":1}' }]) }),
      row(7, "tool", { tool_call_id: "call-3", tool_name: "tool_call", content: JSON.stringify({ results: [{ index: 0, name: "connectors__a", response: "first" }, { index: 1, name: "connectors__b", error: { code: "TOOL_ERROR", message: "no" } }], success_count: 1, error_count: 1, total_count: 2 }) }),
      row(8, "assistant", { tool_calls: batch("call-4", [{ name: "connectors__a", arguments: {} }, { name: "connectors__b", arguments: {} }]) }),
      row(9, "tool", { tool_call_id: "call-4", tool_name: "tool_call", content: JSON.stringify({ error: "too many calls" }) }),
      row(10, "assistant", { tool_calls: JSON.stringify([{ id: "call-cut", type: "function", function: { name: "tool_call", arguments: '{"calls":[{"name":"todo_l' } }]) }),
      row(11, "assistant", { tool_calls: batch("call-5", [{ arguments: {} }]) }),
    ]);
    const bTools = toolParts([batchTurns[1]!]);
    expect(bTools.map((p) => p.name)).toEqual(["todo_list", "terminal", "connectors__a", "connectors__b", "connectors__a", "connectors__b", "tool_call", "tool_call"]);
    expect(bTools[0]).toMatchObject({ name: "todo_list", input: JSON.stringify({ todos: [{ id: "a", content: "Write the test", status: "in_progress" }] }) });
    expect([bTools[0]!.output.includes('"revision":1'), bTools[1]!.output, bTools[2]!.output, bTools[2]!.error, bTools[3]!.output, bTools[3]!.error, bTools[4]!.output, bTools[5]!.output])
      .toEqual([true, "a.txt\nb.txt", "first", undefined, JSON.stringify({ code: "TOOL_ERROR", message: "no" }), true, JSON.stringify({ error: "too many calls" }), ""]);

    // Terminal envelopes
    const envTools = toolParts(parseHermesRows([
      row(1, "assistant", { tool_calls: JSON.stringify([["call-ok", "bash"], ["call-exit", "bash"], ["call-err", "terminal"], ["call-raw", "bash"], ["call-other", "web_search"]].map(([id, name]) => ({ id, function: { name, arguments: "{}" } }))) }),
      row(2, "tool", { tool_call_id: "call-ok", tool_name: "bash", content: JSON.stringify({ output: "command succeeded\n", exit_code: 0 }) }),
      row(3, "tool", { tool_call_id: "call-exit", tool_name: "bash", content: JSON.stringify({ output: "command failed\n", exit_code: 2 }) }),
      row(4, "tool", { tool_call_id: "call-err", tool_name: "terminal", content: JSON.stringify({ output: "timed out\n", exit_code: 0, error: "process timeout" }) }),
      row(5, "tool", { tool_call_id: "call-raw", tool_name: "bash", content: "not a json envelope" }),
      row(6, "tool", { tool_call_id: "call-other", tool_name: "web_search", content: JSON.stringify({ output: "json payload", exit_code: 0 }) }),
    ]));
    expect(envTools.map((t) => [t.output, t.error])).toEqual([
      ["command succeeded\n", undefined], ["command failed\n", true], ["timed out\n", true],
      ["not a json envelope", undefined], [JSON.stringify({ output: "json payload", exit_code: 0 }), undefined],
    ]);

    // Standard turn mapping & error tool
    const mapped = parseHermesRows([
      row(1, "user", { content: "Please check git status" }),
      row(2, "assistant", { content: "Checking status now.", tool_calls: JSON.stringify([{ id: "call_1", function: { name: "bash", arguments: '{"command":"git status"}' } }]), reasoning: "User wants repository status. I should run git status." }),
      row(3, "tool", { tool_call_id: "call_1", tool_name: "bash", content: "On branch main\nnothing to commit" }),
      row(4, "assistant", { content: "Working tree is clean." }),
    ]);
    expect([mapped.length, mapped[0]!.role, mapped[0]!.parts, mapped[1]!.role, mapped[1]!.parts[0], mapped[1]!.parts[2], mapped[1]!.parts[3]]).toEqual([
      2, "user", [{ kind: "text", text: "Please check git status" }], "assistant",
      { kind: "thinking", text: "User wants repository status. I should run git status." },
      { kind: "text", text: "Checking status now." }, { kind: "text", text: "Working tree is clean." },
    ]);
    expect(mapped[1]!.parts[1]).toMatchObject({ kind: "tool", name: "bash", summary: "git status", input: '{"command":"git status"}', output: "On branch main\nnothing to commit" });

    const errTurns = parseHermesRows([
      row(1, "assistant", { tool_calls: JSON.stringify([{ id: "call_bad", function: { name: "bash", arguments: '{"command":"false"}' } }]) }),
      row(2, "tool", { tool_call_id: "call_bad", tool_name: "bash", content: "Error: command failed with code 1" }),
    ]);
    expect(toolParts(errTurns)[0]?.error).toBe(true);
  });
});

describe("hermesConversationPage SQLite integration", () => {
  let tempDir: string, dbPath: string;
  const withDb = <T>(fn: (db: Database) => T, path = dbPath): T => {
    const db = new Database(path);
    try { return fn(db); } finally { db.close(); }
  };
  const populate = (count = 150) => withDb((db) => {
    db.query("INSERT INTO sessions (id, model, started_at) VALUES ('s', 'old-model', 1700000000)").run();
    const ins = db.query("INSERT INTO messages (session_id, role, content, timestamp) VALUES ('s', ?, ?, ?)");
    db.transaction(() => { for (let id = 1; id <= count; id++) ins.run(id % 2 ? "user" : "assistant", `Message ${id}`, 1700000000 + id); })();
  });
  const walkAll = (sessionId: string): RecognizedConversation[] => {
    const pages: RecognizedConversation[] = [];
    let page = hermesConversationPage(sessionId, dbPath);
    pages.push(page);
    while (page.cursor !== null) { page = hermesConversationPage(sessionId, dbPath, { before: page.cursor }); pages.push(page); }
    return pages;
  };
  const readConnectorBatch = (calls: unknown, entries: unknown[]) => {
    withDb((db) => {
      db.exec("DELETE FROM messages WHERE session_id = 'batch'; DELETE FROM sessions WHERE id = 'batch'; INSERT INTO sessions (id, started_at) VALUES ('batch', 1700000000)");
      db.query("INSERT INTO messages (session_id, role, tool_calls, timestamp) VALUES ('batch', 'assistant', ?, 1700000001)").run(JSON.stringify([{ id: "call_batch", function: { name: "tool_call", arguments: JSON.stringify({ calls }) } }]));
      db.query("INSERT INTO messages (session_id, role, content, tool_call_id, tool_name, timestamp) VALUES ('batch', 'tool', ?, 'call_batch', 'tool_call', 1700000002)").run(JSON.stringify({ results: entries, total_count: entries.length }));
    });
    forgetHermesTranscriptState();
    return toolParts(hermesConversationPage("batch", dbPath).turns);
  };

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "hermes-sqlite-test-"));
    dbPath = join(tempDir, "state.db");
    withDb((db) => db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, model TEXT, model_config TEXT, started_at REAL NOT NULL, input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0, reasoning_tokens INTEGER DEFAULT 0);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT, reasoning TEXT, timestamp REAL NOT NULL, active INTEGER NOT NULL DEFAULT 1, compacted INTEGER NOT NULL DEFAULT 0);
    `));
    forgetHermesTranscriptState();
  });
  afterEach(() => { forgetHermesTranscriptState(); rmSync(tempDir, { recursive: true, force: true }); });

  it("handles empty session, structured metadata/turns, invalid cursors, and nested reasoning settings", () => {
    withDb((db) => {
      db.query("INSERT INTO sessions (id, model, started_at) VALUES ('empty_session', 'test-model', 1700000000)").run();
      db.query("INSERT INTO sessions (id, model, model_config, started_at, input_tokens, output_tokens) VALUES ('s1', 'claude-3-7-sonnet', ?, 1700000000, 1500, 300)").run(JSON.stringify({ reasoning_effort: "high" }));
      db.query("INSERT INTO messages (session_id, role, content, timestamp) VALUES ('s1', 'user', 'Hello Hermes', 1700000001)").run();
      db.query("INSERT INTO messages (session_id, role, content, reasoning, timestamp) VALUES ('s1', 'assistant', 'Hello! How can I help you?', 'Thinking about greeting.', 1700000002)").run();
    });
    expect(() => hermesConversationPage("empty_session", dbPath)).toThrow(ConversationNotStarted);
    const res = hermesConversationPage("s1", dbPath);
    expect([res.source, res.history_id.startsWith("hermes:s1:"), res.metadata, res.cursor, res.turns.map((t) => [t.role, t.parts])]).toEqual([
      "hermes-transcript", true, { model: "claude-3-7-sonnet", reasoning_effort: "high" }, null,
      [["user", [{ kind: "text", text: "Hello Hermes" }]], ["assistant", [{ kind: "thinking", text: "Thinking about greeting." }, { kind: "text", text: "Hello! How can I help you?" }]]],
    ]);
    expect(() => hermesConversationPage("s1", dbPath, { before: "other:session:10" })).toThrow(HistoryChanged);

    withDb((db) => db.query("UPDATE sessions SET model_config = ?, input_tokens = 1000000, output_tokens = 100000 WHERE id = 's1'").run(JSON.stringify({ reasoning_config: { enabled: true, effort: "high" } })));
    expect(hermesConversationPage("s1", dbPath).metadata).toEqual({ model: "claude-3-7-sonnet", reasoning_effort: "high" });
    withDb((db) => db.query("UPDATE sessions SET model_config = ? WHERE id = 's1'").run(JSON.stringify({ reasoning_config: { enabled: false } })));
    expect(hermesConversationPage("s1", dbPath).metadata.reasoning_effort).toBe("off");
  });

  it("marks answers from finish_reason across pages, skips compacted/verify rows, and handles split-turn page boundaries", () => {
    withDb((db) => {
      db.exec("ALTER TABLE messages ADD COLUMN finish_reason TEXT; ALTER TABLE messages ADD COLUMN _compressed_summary INTEGER NOT NULL DEFAULT 0; ALTER TABLE messages ADD COLUMN display_kind TEXT");
      db.query("INSERT INTO sessions (id, model, started_at) VALUES ('s', 'm', 1700000000)").run();
      const ins = db.query("INSERT INTO messages (session_id, role, content, timestamp, finish_reason, active, compacted, _compressed_summary) VALUES ('s', ?, ?, ?, ?, ?, ?, ?)");
      ins.run("user", "old question", 1700000001, null, 0, 1, 0);
      ins.run("assistant", "old answer", 1700000002, "stop", 0, 1, 0);
      ins.run("assistant", "[CONTEXT COMPACTION — REFERENCE ONLY] summary", 1700000003, "stop", 1, 0, 1);
      for (let id = 4; id <= 250; id++) ins.run(id % 2 ? "assistant" : "user", `Message ${id}`, 1700000000 + id, id % 2 ? "stop" : null, 1, 0, 0);
      ins.run("user", "check it", 1700000251, null, 1, 0, 0);
      ins.run("assistant", "Checked.", 1700000252, "verify_hook_continue", 1, 0, 0);
    });
    const finals = (p: RecognizedConversation) => p.turns.flatMap((t) => t.parts.flatMap((pt) => pt.kind === "text" && pt.phase === "final_answer" ? [pt.text] : []));
    const pages = walkAll("s"), newest = pages[0]!, oldest = pages.at(-1)!;
    expect([finals(newest).at(-1), finals(newest).includes("Checked."), finals(oldest).includes("old answer"), finals(oldest).some((t) => t.startsWith("[CONTEXT COMPACTION")), finals(oldest).includes("Message 5")])
      .toEqual(["Message 249", false, false, false, true]);

    // Split turn across page boundary + correction outside cached page
    withDb((db) => {
      db.exec("INSERT INTO sessions (id, started_at) VALUES ('split', 1700000000)");
      const ins = db.query("INSERT INTO messages (session_id, role, content, timestamp, finish_reason) VALUES ('split', ?, ?, 1700000001, ?)");
      ins.run("user", "Go.", null); ins.run("assistant", "First.", "stop"); ins.run("assistant", "Last.", "stop");
      for (let i = 0; i < 99; i++) ins.run("user", `Later ${i}`, null);
    });
    const sn = hermesConversationPage("split", dbPath), so = hermesConversationPage("split", dbPath, { before: sn.cursor! });
    expect([so.turns.at(-1)?.parts, sn.turns[0]?.parts]).toEqual([[{ kind: "text", text: "First." }], [{ kind: "text", text: "Last.", phase: "final_answer" }]]);
    withDb((db) => db.exec("UPDATE messages SET content = ' ', reasoning = char(9), tool_calls = '[ ]' WHERE session_id = 'split' AND content = 'Last.'"));
    const corrected = hermesConversationPage("split", dbPath, { before: sn.cursor! });
    expect([corrected.turns.at(-1)?.parts, corrected.version !== so.version]).toEqual([[{ kind: "text", text: "First.", phase: "final_answer" }], true]);
  });

  it("pages long exchanges, polling, gap fills, cursor validation, boundary tool grouping, and wide tool splits", () => {
    withDb((db) => {
      db.query("INSERT INTO sessions (id, model, started_at) VALUES ('s_page', 'm', 1700000000)").run();
      const ins = db.query("INSERT INTO messages (session_id, role, content, tool_call_id, tool_calls, tool_name, timestamp) VALUES ('s_page', ?, ?, ?, ?, ?, ?)");
      db.transaction(() => {
        ins.run("user", "Start", null, null, null, 1700000001);
        for (let i = 1; i <= 200; i++) {
          ins.run("assistant", null, null, JSON.stringify([{ id: `call-${i}`, function: { name: "bash", arguments: JSON.stringify({ command: `echo ${i}` }) } }]), null, 1700000000 + i * 2);
          ins.run("tool", `result-${i}`, `call-${i}`, null, "bash", 1700000001 + i * 2);
        }
      })();
    });
    const pages = walkAll("s_page").reverse();
    expect(pages.map((p) => toolParts(p.turns).length)).toEqual([0, 50, 50, 50, 50]);
    expect(pages.flatMap((p) => p.turns).flatMap((t) => t.parts).map((p) => p.kind === "text" ? p.text : p.kind === "tool" ? `${p.summary}:${p.output}` : p.kind))
      .toEqual(["Start", ...Array.from({ length: 200 }, (_, i) => `echo ${i + 1}:result-${i + 1}`)]);

    // Held page poll, cursor validation, and appends + gap fill
    populate();
    const initial = hermesConversationPage("s", dbPath);
    hermesConversationPage("s", dbPath, { before: initial.cursor! });
    const polled = hermesConversationPage("s", dbPath, { from: initial.cursor! });
    expect([polled.turns, polled.cursor, hermesConversationPage("s", dbPath, { from: initial.cursor! }).version]).toEqual([initial.turns, initial.cursor, polled.version]);

    // Cursor validation on 150-row session before appending
    const id52 = withDb((db) => (db.query("SELECT id FROM messages WHERE session_id = 's' AND content = 'Message 52'").get() as { id: number }).id);
    const id101 = withDb((db) => (db.query("SELECT id FROM messages WHERE session_id = 's' AND content = 'Message 101'").get() as { id: number }).id);
    const prefix = `${initial.history_id}:`;
    expect([hermesConversationPage("s", dbPath, { from: `${prefix}${id52}` }).cursor, hermesConversationPage("s", dbPath, { before: `${prefix}${id52}` }).turns.at(-1)!.parts])
      .toEqual([`${prefix}${id52}`, [{ kind: "text", text: "Message 51" }]]);
    withDb((db) => db.query("UPDATE messages SET active = 0, compacted = 0 WHERE id = ?").run(id52));
    for (const opts of [{ before: initial.cursor!, since: "hermes:another-session:1" }, { from: `${prefix}-1` }, { from: `${prefix}9999` }, { from: `${prefix}${id52}` }, { before: initial.cursor!, since: `${prefix}${id101}` }, { before: initial.cursor!, since: `${prefix}not-a-number` }]) {
      expect(() => hermesConversationPage("s", dbPath, opts)).toThrow(HistoryChanged);
    }
    withDb((db) => db.query("UPDATE messages SET active = 1 WHERE id = ?").run(id52));
    forgetHermesTranscriptState();

    withDb((db) => {
      const ins = db.query("INSERT INTO messages (session_id, role, content, timestamp) VALUES ('s', ?, ?, ?)");
      db.transaction(() => { for (let id = 151; id <= 350; id++) ins.run(id % 2 ? "user" : "assistant", `Message ${id}`, 1700000000 + id); })();
    });
    const newest = hermesConversationPage("s", dbPath, { from: initial.cursor! });
    const between = hermesConversationPage("s", dbPath, { before: newest.cursor!, since: initial.cursor! });
    const first = hermesConversationPage("s", dbPath, { before: between.cursor!, since: initial.cursor! });
    expect([newest.turns[0]!.parts, newest.turns.at(-1)!.parts, first.cursor]).toEqual([[{ kind: "text", text: "Message 251" }], [{ kind: "text", text: "Message 350" }], initial.cursor]);
    expect([...first.turns, ...between.turns, ...newest.turns].flatMap((t) => t.parts).map((p) => p.kind === "text" ? p.text : ""))
      .toEqual(Array.from({ length: 300 }, (_, i) => `Message ${i + 51}`));

    // Wide 100-tool-call split
    withDb((db) => {
      db.query("INSERT INTO sessions (id, model, started_at) VALUES ('wide', 'm', 1700000000)").run();
      const ins = db.query("INSERT INTO messages (session_id, role, content, tool_call_id, tool_calls, tool_name, timestamp) VALUES ('wide', ?, ?, ?, ?, ?, ?)");
      const calls = Array.from({ length: 100 }, (_, i) => ({ id: `wide-${i + 1}`, function: { name: "bash", arguments: JSON.stringify({ command: `echo ${i + 1}` }) } }));
      db.transaction(() => {
        ins.run("user", "Start", null, null, null, 1700000001);
        ins.run("assistant", null, null, JSON.stringify(calls), null, 1700000002);
        for (let i = 1; i <= 100; i++) ins.run("tool", `result-${i}`, `wide-${i}`, null, "bash", 1700000002 + i);
      })();
    });
    const wn = hermesConversationPage("wide", dbPath), wo = hermesConversationPage("wide", dbPath, { before: wn.cursor! });
    expect([toolParts(wn.turns).length, toolParts(wo.turns).length]).toEqual([100, 100]);
  });

  it("keeps adjacent tool calls together at a page boundary, refreshes under WAL, and invalidates on DB replacement", () => {
    populate();
    withDb((db) => {
      db.query("UPDATE messages SET role = 'assistant', content = NULL, tool_calls = ? WHERE id = 49").run(JSON.stringify([
        { id: "boundary-a", function: { name: "bash", arguments: '{"command":"echo a"}' } },
        { id: "boundary-b", function: { name: "bash", arguments: '{"command":"echo b"}' } },
      ]));
      db.query("UPDATE messages SET role = 'tool', content = 'a', tool_call_id = 'boundary-a', tool_name = 'bash' WHERE id = 50").run();
      db.query("UPDATE messages SET role = 'tool', content = 'b', tool_call_id = 'boundary-b', tool_name = 'bash' WHERE id = 51").run();
    });
    const newest = hermesConversationPage("s", dbPath), older = hermesConversationPage("s", dbPath, { before: newest.cursor! });
    expect([toolParts(newest.turns).length, newest.turns.length, toolParts(older.turns).map((t) => ({ summary: t.summary, output: t.output }))])
      .toEqual([0, 99, [{ summary: "echo a", output: "a" }, { summary: "echo b", output: "b" }]]);

    // WAL open writer refresh
    withDb((db) => {
      db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_checkpoint(TRUNCATE)");
      const before = hermesConversationPage("s", dbPath), stat = statSync(dbPath);
      db.query("UPDATE sessions SET model = 'new-model' WHERE id = 's'").run();
      const meta = hermesConversationPage("s", dbPath);
      expect([statSync(dbPath).mtimeMs, statSync(dbPath).size, meta.metadata.model, meta.version !== before.version]).toEqual([stat.mtimeMs, stat.size, "new-model", true]);
      db.query("UPDATE messages SET content = 'Edited response' WHERE id = 150").run();
      const edited = hermesConversationPage("s", dbPath);
      expect([edited.turns.at(-1)!.parts, edited.version !== meta.version, edited.history_id]).toEqual([[{ kind: "text", text: "Edited response" }], true, before.history_id]);
    });

    // DB file replacement
    const before = hermesConversationPage("s", dbPath);
    const replacement = join(tempDir, "replacement.db");
    copyFileSync(dbPath, replacement); renameSync(replacement, dbPath);
    expect(hermesConversationPage("s", dbPath).history_id).not.toBe(before.history_id);
    expect(() => hermesConversationPage("s", dbPath, { from: before.cursor! })).toThrow(HistoryChanged);
  });

  it("scopes tool outputs, previews, connector batches, malformed args/records, and DB corruption", () => {
    // Connector batches: large previews, single-call error, JSON-string calls
    const names = ["connectors__files__read", "connectors__files__search"] as const;
    const response = "a".repeat(4500), error = { code: "TOOL_ERROR", message: "🦀".repeat(2200) };
    const tools = readConnectorBatch(names.map((name) => ({ name, arguments: {} })), [{ index: 1, name: names[1], error }, { index: 0, name: names[0], response }]);
    expect(tools.map((p) => ({ name: p.name, output: p.output.slice(0, 32), error: p.error, size: p.output_size }))).toEqual([
      { name: names[0], output: response.slice(0, 32), error: undefined, size: response.length },
      { name: names[1], output: JSON.stringify(error).slice(0, 32), error: true, size: JSON.stringify(error).length },
    ]);
    const expand = (maxChars: number) => tools.map((p) => p.output_ref && hermesToolOutput("batch", dbPath, p.output_ref, maxChars));
    expect([expand(2_000_000), expand(20)]).toEqual([[response, JSON.stringify(error)], [response.slice(0, 20), JSON.stringify(error).slice(0, 20)]]);
    const singleErr = { code: "TOOL_ERROR", message: "too many requests" };
    expect(readConnectorBatch([{ name: names[0], arguments: {} }], [{ index: 0, name: names[0], error: singleErr }])).toEqual([expect.objectContaining({ name: names[0], error: true, output: JSON.stringify(singleErr) })]);
    expect(readConnectorBatch(JSON.stringify([{ name: names[0], arguments: {} }]), [{ index: 0, name: names[0], response: "contents" }])).toEqual([expect.objectContaining({ name: names[0], output: "contents" })]);

    // Session-scoped tool output, 50kB preview, and cross-session reused call IDs
    const outputA = "output-a-".repeat(500), outputB = "output-b-".repeat(500), stored50k = "a".repeat(50_000);
    withDb((db) => {
      db.query("INSERT INTO sessions (id, model, started_at) VALUES ('s-a', 'm', 1700000100), ('s-b', 'm', 1700000200), ('s-prev', 'm', 1700000300)").run();
      db.query("INSERT INTO messages (session_id, role, tool_calls, timestamp) VALUES ('s-a', 'assistant', ?, 1700000101), ('s-b', 'assistant', ?, 1700000201)").run(JSON.stringify([{ id: "reused-call", function: { name: "bash", arguments: "{}" } }]), JSON.stringify([{ id: "reused-call", function: { name: "bash", arguments: "{}" } }]));
      db.query("INSERT INTO messages (session_id, role, content, tool_call_id, tool_name, timestamp) VALUES ('s-a', 'tool', ?, 'reused-call', 'bash', 1700000102), ('s-b', 'tool', ?, 'reused-call', 'bash', 1700000202)").run(outputA, outputB);
      db.query("INSERT INTO messages (session_id, role, tool_calls, timestamp) VALUES ('s-prev', 'assistant', ?, 1700000301)").run(JSON.stringify([{ id: "tool-preview", function: { name: "bash", arguments: '{"command":"echo"}' } }]));
      db.query("INSERT INTO messages (session_id, role, content, tool_call_id, tool_name, timestamp) VALUES ('s-prev', 'tool', ?, 'tool-preview', 'bash', 1700000302)").run(stored50k);
    });
    const refA = toolParts(hermesConversationPage("s-a", dbPath).turns)[0]!.output_ref!;
    const refB = toolParts(hermesConversationPage("s-b", dbPath).turns)[0]!.output_ref!;
    const prevTool = toolParts(hermesConversationPage("s-prev", dbPath).turns)[0]!;
    expect([
      refA !== refB, hermesToolOutput("s-a", dbPath, refA, 2_000_000), hermesToolOutput("s-b", dbPath, refB, 2_000_000),
      hermesToolOutput("s-a", dbPath, refA, 20), hermesToolOutput("s-a", dbPath, refB, 2_000_000),
      hermesToolOutput("s-b", dbPath, refA, 2_000_000), hermesToolOutput("s-a", dbPath, "reused-call", 2_000_000),
      hermesToolOutput("s-a", dbPath, "malformed:ref:extra", 2_000_000), hermesToolOutput("s-a", dbPath, "missing-call", 2_000_000),
      prevTool.output_size, prevTool.output, hermesToolOutput("s-prev", dbPath, prevTool.output_ref!, 2_000_000),
    ]).toEqual([true, outputA, outputB, outputA.slice(0, 20), null, null, null, null, null, 50_000, `${"a".repeat(4000)}\n… trimmed`, stored50k]);

    // Malformed tool arguments & malformed items / invalid timestamps
    withDb((db) => {
      db.query("INSERT INTO sessions (id, model, started_at) VALUES ('args', 'm', 1700000000), ('bad', 'm', 1700000000)").run();
      db.query("INSERT INTO messages (session_id, role, tool_calls, timestamp) VALUES ('args', 'assistant', ?, 1700000001)").run(JSON.stringify([
        { id: "c1", function: { name: "bash", arguments: null } }, { id: "c2", function: { name: "bash", arguments: [1, 2, 3] } },
        { id: "c3", function: { name: "bash", arguments: 42 } }, { id: "c4", function: { name: "bash", arguments: JSON.stringify({ command: "echo ok" }) } },
      ]));
      db.query("INSERT INTO messages (session_id, role, content, timestamp) VALUES ('bad', 'user', 'hi', ?)").run(1e25);
      db.query("INSERT INTO messages (session_id, role, tool_calls, timestamp) VALUES ('bad', 'assistant', ?, 1700000002)").run(JSON.stringify([null, "bad-item", 123, { id: "c-good", function: { name: "bash", arguments: '{"command":"ls"}' } }]));
    });
    const argTools = toolParts(hermesConversationPage("args", dbPath).turns);
    expect([argTools.map((t) => [t.name, t.input]), argTools[3]!.summary]).toEqual([[["bash", "null"], ["bash", "[1,2,3]"], ["bash", "42"], ["bash", '{"command":"echo ok"}']], "echo ok"]);
    const badPage = hermesConversationPage("bad", dbPath);
    expect([badPage.turns.length, badPage.turns[0]!.ts, badPage.turns[0]!.parts, toolParts([badPage.turns[1]!]).map((t) => t.summary)]).toEqual([2, null, [{ kind: "text", text: "hi" }], ["ls"]]);

    // Corrupt and incompatible schema DBs
    const corrupt = join(tempDir, "corrupt.db"), empty = join(tempDir, "empty-schema.db");
    writeFileSync(corrupt, "not a sqlite database");
    withDb((db) => db.exec("CREATE TABLE dummy (id INTEGER)"), empty);
    for (const p of [corrupt, empty]) {
      expect(() => hermesConversationPage("s", p)).toThrow(ConversationUnavailable);
      expect(hermesToolOutput("s", p, "c1", 1000)).toBeNull();
    }
  });

  it("clips oversized rows/reasoning/args and bounds pages by bytes (ASCII, UTF-8, and 2000-call exchange)", () => {
    withDb((db) => {
      db.query("INSERT INTO sessions (id, model, started_at) VALUES ('huge', 'm', 1700000000), ('large-fields', 'm', 1700000000), ('multi-mb', 'm', 1700000000), ('utf8', 'm', 1700000000), ('big-ex', 'm', 1700000000)").run();
      db.query("INSERT INTO messages (session_id, role, content, timestamp) VALUES ('huge', 'user', 'earlier prompt', 1700000001), ('huge', 'user', ?, 1700000002)").run("X".repeat(17 * 1024 * 1024));
      db.query("INSERT INTO messages (session_id, role, content, timestamp) VALUES ('large-fields', 'user', 'prompt', 1700000001)").run();
      db.query("INSERT INTO messages (session_id, role, content, reasoning, tool_calls, timestamp) VALUES ('large-fields', 'assistant', 'answer', ?, ?, 1700000002)")
        .run("r".repeat(TRANSCRIPT_WINDOW_BYTES + 1), JSON.stringify([{ id: "large-call", function: { name: "bash", arguments: "x".repeat(4 * 1024 * 1024) } }]));
      const insUser = db.query("INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, 'user', ?, ?)");
      const fiveMb = "M".repeat(5 * 1024 * 1024), sixMb = "🦀".repeat(1_500_000);
      db.transaction(() => {
        for (let i = 1; i <= 5; i++) insUser.run("multi-mb", `msg-${i}: ${fiveMb}`, 1700000000 + i);
        for (let i = 1; i <= 3; i++) insUser.run("utf8", `msg-${i}: ${sixMb}`, 1700000000 + i);
      })();
      const insBig = db.query("INSERT INTO messages (session_id, role, content, tool_call_id, tool_calls, tool_name, timestamp) VALUES ('big-ex', ?, ?, ?, ?, ?, ?)");
      const result50k = "r".repeat(50_000);
      db.transaction(() => {
        insBig.run("user", "Start big task", null, null, null, 1700000001);
        for (let i = 1; i <= 2000; i++) {
          insBig.run("assistant", null, null, JSON.stringify([{ id: `c-${i}`, function: { name: "bash", arguments: "{}" } }]), null, 1700000001 + i * 2);
          insBig.run("tool", result50k, `c-${i}`, null, "bash", 1700000002 + i * 2);
        }
      })();
    });

    const hugeN = hermesConversationPage("huge", dbPath), hugePart = hugeN.turns[0]!.parts[0];
    expect([hugeN.turns.length, hugePart?.kind === "text" && hugePart.text.endsWith("\n… trimmed"), hugePart?.kind === "text" && Buffer.byteLength(hugePart.text, "utf8") <= TRANSCRIPT_WINDOW_BYTES, Boolean(hugeN.cursor), hermesConversationPage("huge", dbPath, { before: hugeN.cursor! }).turns[0]!.parts[0]])
      .toEqual([1, true, true, true, { kind: "text", text: "earlier prompt" }]);

    const lfN = hermesConversationPage("large-fields", dbPath), thinking = lfN.turns[0]!.parts.find((p) => p.kind === "thinking");
    expect([lfN.turns.length, thinking?.kind === "thinking" && thinking.text.endsWith("\n… trimmed"), thinking?.kind === "thinking" && Buffer.byteLength(thinking.text, "utf8") <= TRANSCRIPT_WINDOW_BYTES, hermesConversationPage("large-fields", dbPath, { from: lfN.cursor! }).turns[0]!.parts])
      .toEqual([1, true, true, lfN.turns[0]!.parts]);
    expect(toolParts(lfN.turns)[0]).toMatchObject({ kind: "tool", name: "tool", input: "", output: "", arguments_omitted: true });

    const mbN = hermesConversationPage("multi-mb", dbPath), mbO = hermesConversationPage("multi-mb", dbPath, { before: mbN.cursor! });
    expect([mbN.turns.length, mbO.turns.length, [...mbO.turns, ...mbN.turns].map((t) => t.parts[0]?.kind === "text" ? t.parts[0].text.slice(0, 6) : "")])
      .toEqual([3, 2, ["msg-1:", "msg-2:", "msg-3:", "msg-4:", "msg-5:"]]);
    const uN = hermesConversationPage("utf8", dbPath);
    expect([uN.turns.length, hermesConversationPage("utf8", dbPath, { before: uN.cursor! }).turns.length]).toEqual([2, 1]);

    const bigPages = walkAll("big-ex");
    for (const p of bigPages) {
      expect(p.turns.length).toBeLessThanOrEqual(100);
      const bytes = p.turns.flatMap((t) => t.parts).reduce((s, pt) => s + (pt.kind === "text" || pt.kind === "thinking" ? Buffer.byteLength(pt.text, "utf8") : pt.kind === "tool" ? Buffer.byteLength(pt.output, "utf8") + Buffer.byteLength(pt.input, "utf8") : 0), 0);
      expect(bytes).toBeLessThanOrEqual(TRANSCRIPT_WINDOW_BYTES);
    }
    const refs = bigPages.flatMap((p) => toolParts(p.turns).map((t) => t.output_ref));
    expect([refs.length, new Set(refs).size]).toEqual([2000, 2000]);
  }, 20_000);
});
