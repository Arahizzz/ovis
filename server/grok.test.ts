import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ConversationPart, HerdrPane } from "../shared/protocol.ts";
import { darwinProcess } from "./claude-store.ts";
import { ConversationReadPending, forgetTranscriptState, HistoryChanged, transcriptPage, transcriptToolOutput } from "./conversation.ts";
import { grokImage, grokProjection, grokToolOutput, GrokUnavailable, parseGrokTranscript } from "./grok.ts";
import { grokActiveSession, grokHeldSessionsFromLsof, grokHeldTranscript, grokHomeFromEnvironment, grokLsofEvidence, grokPaneProcesses, grokTranscriptPath, isGrokExecutable, resolveGrokStore } from "./grok-store.ts";
import * as herdr from "./herdr/client.ts";
import { tempTracker, withEnv, writeFiles } from "./server-test-helpers.ts";

const session = "fictional-session";
const event = (update: object, extension = false) =>
  JSON.stringify({ timestamp: 1700000000, method: extension ? "_x.ai/session/update" : "session/update", params: { sessionId: session, update } }) + "\n";
const user = (index: number, text = `prompt ${index}`, meta = {}) =>
  event({ sessionUpdate: "user_message_chunk", content: { type: "text", text }, _meta: { promptIndex: index, modelId: "fictional-model", ...meta } });
const answer = (text = "fictional answer") => event({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const rewind = (target: number) => event({ sessionUpdate: "rewind_marker", target_prompt_index: target }, true);
const tool = (id = "call-1") => event({ sessionUpdate: "tool_call", toolCallId: id, title: "Read file", rawInput: { path: "fiction.txt" }, content: [], status: "pending" });
const update = (output: string, id = "call-1") =>
  event({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", content: [{ type: "content", content: { type: "text", text: output } }] });
const fixture = (name: string) => readFileSync(new URL(`./fixtures/grok/${name}.jsonl`, import.meta.url), "utf8");
const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const writeAt = (file: string, content: string, mtime?: number) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  if (mtime !== undefined) utimesSync(file, mtime, mtime);
};
const grokPane = (overrides: Partial<HerdrPane> = {}): HerdrPane => ({
  pane_id: "grok-fixture", agent: "grok", agent_status: "ready", focused: false,
  revision: 0, tab_id: "tab-fixture", terminal_id: "terminal-fixture", workspace_id: "workspace-fixture",
  ...overrides,
});
const reportedSession = (value = session) => ({ agent: "grok" as const, kind: "id" as const, source: "herdr:grok", value });

type Tool = Extract<ConversationPart, { kind: "tool" }>;
const tracker = tempTracker("herdr-grok-unit-");
let root: string, path: string;
beforeEach(() => {
  root = realpathSync(tracker.make());
  path = join(root, "sessions", "%2Ffiction", session, "updates.jsonl");
  mkdirSync(dirname(path), { recursive: true });
  forgetTranscriptState();
});
afterEach(() => { forgetTranscriptState(); tracker.cleanup(); });

const page = () => transcriptPage("grok-transcript", path);
const lastTool = () => page().turns.flatMap((t) => t.parts).find((p): p is Tool => p.kind === "tool")!;

function withFolderSwap<T>(foreignBody: string, shouldSwap: (openIdx: number) => boolean, run: () => T): { result?: T; error?: unknown; opens: number; swaps: number } {
  const folder = dirname(path), elsewhere = join(root, "elsewhere"), away = join(root, "away");
  writeAt(join(elsewhere, "updates.jsonl"), foreignBody);
  let opens = 0, swaps = 0;
  const real = fs.openSync;
  const spy = spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
    if (args[0] !== path || !shouldSwap(opens++)) return real(...args);
    swaps++;
    renameSync(folder, away);
    renameSync(elsewhere, folder);
    try { return real(...args); } finally { renameSync(folder, elsewhere); renameSync(away, folder); }
  }) as typeof fs.openSync);
  try { return { result: run(), opens, swaps }; } catch (error) { return { error, opens, swaps }; } finally { spy.mockRestore(); }
}

async function withGrokChild<T>(
  home: string,
  heldFiles: string[],
  fn: (ctx: { pid: number; executable: string; info: ReturnType<typeof spyOn<typeof herdr, "paneProcessInfo">> }) => Promise<T>,
  exeName = "grok",
): Promise<T> {
  const executable = join(home, exeName);
  copyFileSync(process.execPath, executable);
  const fds = heldFiles.map((f) => openSync(f, "r"));
  const child = spawn(executable, ["-e", "process.stdout.write('running\\n'); process.stdin.resume()"], {
    stdio: ["pipe", "pipe", "ignore", ...fds], env: { ...process.env, HOME: "/bridge-home", GROK_HOME: home },
  });
  const running = once(child.stdout!, "data", { signal: AbortSignal.timeout(10_000) });
  const info = spyOn(herdr, "paneProcessInfo").mockResolvedValue({
    pane_id: "grok-fixture", foreground_processes: [{ pid: child.pid!, name: "grok", argv: [executable] }],
  });
  try {
    await running;
    return await fn({ pid: child.pid!, executable, info });
  } finally {
    info.mockRestore();
    const exited = once(child, "exit", { signal: AbortSignal.timeout(2000) });
    child.kill();
    await exited;
    for (const fd of fds) closeSync(fd);
  }
}

describe("Grok native event adapter", () => {
  test("native activity follows thoughts, tools, completion and rewind without pane status", () => {
    const activity = () => grokProjection(path, statSync(path)).activity;
    writeFileSync(path, user(0));
    expect(activity()).toBe("working");
    for (const [chunk, expected] of [
      [event({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "fictional thought" } }), "thinking"],
      [tool(), "working"],
      [event({ sessionUpdate: "turn_completed" }), "idle"],
      [update("late background result"), "idle"],
      [user(1), "working"],
      [rewind(1), "idle"],
    ] as const) {
      appendFileSync(path, chunk);
      expect(activity()).toBe(expected);
      if (expected === "thinking") expect(page().turns).toHaveLength(1);
    }
  });

  test("replays an isolated native tool call and its two updates", () => {
    writeFileSync(path, fixture("native-tool"));
    const part = lastTool();
    expect(part.name).toBe("run_terminal_command");
    expect(JSON.parse(part.input).variant).toBe("Bash");
    expect(part.output).toBe("FICTIONAL_TOOL_OUTPUT\n");
    expect(page().turns.at(-1)!.parts.at(-1)).toEqual({ kind: "text", text: "FICTIONAL_AFTER_TOOL", phase: "final_answer" });
  });

  test("names the pictures a recorded 1.0.67 session sent and read, and reads each back by its digest", async () => {
    const recorded = fixture("pictures-1.0.67");
    const red = "grok-image:db47bba5fe6470a832370fa0ca3cbfd9194dd1e36eaa3d67fdd33bea01d4b66a";
    const blue = "grok-image:c75fe07b33afb7b182fa53cd500727a7cfa1699443a17d87d053d6536ad65438";
    const own = join(root, "sessions", "%2Ftmp%2Fgrok-proj", "01a19135-9ed8-7802-9f7f-c2c74a10a956", "updates.jsonl");
    const rewound = JSON.stringify({ timestamp: 1700000000, method: "_x.ai/session/update", params: { sessionId: "01a19135-9ed8-7802-9f7f-c2c74a10a956", update: { sessionUpdate: "rewind_marker", target_prompt_index: 0 } } }) + "\n";
    writeAt(own, recorded);
    const turns = transcriptPage("grok-transcript", own).turns;
    expect(turns.map((t) => t.role)).toEqual(["user", "assistant"]);
    expect(turns[0]!.parts.slice(1)).toEqual([{ kind: "image", media_type: "image/png", ref: red }]);
    expect(turns[1]!.parts.find((p) => p.kind === "tool")).toMatchObject({ name: "read_file", images: [{ media_type: "image/png", ref: blue }] });
    for (const ref of [red, blue]) {
      const image = await grokImage(own, ref);
      expect(image?.mediaType).toBe("image/png");
      expect(sha256(image!.bytes)).toBe(ref.slice("grok-image:".length));
    }
    expect(await grokImage(own, `grok-image:${"0".repeat(64)}`)).toBeNull();
    writeFileSync(own, recorded.replace('"content":{"type":"image","data"', '"content":{"type":"im\\u0061ge","data"'));
    forgetTranscriptState();
    expect(transcriptPage("grok-transcript", own).turns[0]!.parts.slice(1)).toEqual([{ kind: "image", media_type: "image/png", ref: red }]);
    expect((await grokImage(own, red))?.mediaType).toBe("image/png");
    for (const mutate of [
      () => appendFileSync(own, rewound),
      () => { writeFileSync(`${own}.next`, recorded.replace(/"type":"image","data":"[^"]*","mimeType":"image\/png"/, '"type":"text","text":"gone"')); renameSync(`${own}.next`, own); },
    ]) {
      writeFileSync(own, recorded);
      forgetTranscriptState();
      const reading = grokImage(own, red);
      mutate();
      expect(await reading).toBeNull();
    }
    writeFileSync(own, recorded);
    forgetTranscriptState();
    appendFileSync(own, rewound);
    expect(await grokImage(own, red)).toBeNull();
  });

  test("serves a real session file's picture but not a symlinked session file's", async () => {
    const recorded = fixture("pictures-1.0.67").replaceAll("01a19135-9ed8-7802-9f7f-c2c74a10a956", session);
    const ref = "grok-image:db47bba5fe6470a832370fa0ca3cbfd9194dd1e36eaa3d67fdd33bea01d4b66a";
    const real = join(realpathSync(dirname(path)), "real.jsonl");
    writeFileSync(real, recorded);
    symlinkSync(real, path);
    const image = await grokImage(real, ref);
    expect(image?.mediaType).toBe("image/png");
    expect(sha256(image!.bytes)).toBe(ref.slice("grok-image:".length));
    expect(await grokImage(path, ref)).toBeNull();
  });

  test("text chunks, hidden boundaries and synthetic prompts", () => {
    const turns = parseGrokTranscript(user(0, "hello ") + user(0, "world") + answer("one ") + answer("two") + user(1, "hidden", { hideFromScrollback: true }) + answer("separate answer") + user(2, "visible", { syntheticPrompt: true }));
    expect(turns.map((t) => t.parts)).toEqual([
      [{ kind: "text", text: "hello world" }], [{ kind: "text", text: "one two" }],
      [{ kind: "text", text: "separate answer" }], [{ kind: "text", text: "visible" }],
    ]);
    expect(turns[1]!.end_ts).toBe("2023-11-14T22:13:20.000Z");
  });

  test("omitted tool fields survive, present output replaces, and shrink removes expansion", () => {
    writeFileSync(path, user(0) + tool() + update("x".repeat(6000)));
    const first = lastTool();
    expect(first.output_size).toBe(6000);
    expect(grokToolOutput(path, first.output_ref!)).toBe("x".repeat(6000));
    appendFileSync(path, event({ sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "in_progress" }));
    expect(lastTool().input).toContain("fiction.txt");
    expect(lastTool().output_size).toBe(6000);
    const second = lastTool().output_ref!;
    appendFileSync(path, update("short"));
    expect(lastTool().output).toBe("short");
    expect(lastTool().output_ref).toBeUndefined();
    expect(lastTool().output_size).toBeUndefined();
    expect(grokToolOutput(path, second)).toBeNull();
  });

  test("unknown, cross-prompt, abandoned, malformed and mismatched-session updates fail", () => {
    for (const text of [
      user(0) + update("unknown"),
      user(0) + tool() + user(1) + update("late"),
      user(0) + tool() + rewind(0) + user(0) + update("abandoned"),
      user(0) + event({ sessionUpdate: "rewind_marker" }, true),
      user(0).replace(session, "other-session"),
    ]) {
      forgetTranscriptState();
      writeFileSync(path, text);
      expect(() => page()).toThrow();
    }
    expect(() => parseGrokTranscript(update("missing seed"))).toThrow(GrokUnavailable);
  });

  test("nullable raw fields preserve the call while an empty content array clears output", () => {
    const turns = parseGrokTranscript(user(0) + tool() + update("old") + event({ sessionUpdate: "tool_call_update", toolCallId: "call-1", name: "read_file" }) + event({ sessionUpdate: "tool_call_update", toolCallId: "call-1", name: null, rawInput: null, content: [] }));
    const part = turns.flatMap((t) => t.parts).find((p): p is Tool => p.kind === "tool")!;
    expect(part.name).toBe("read_file");
    expect(part.input).toContain("fiction.txt");
    expect(part.output).toBe("");
  });

  test("turn completion separates assistant activity without dropping earlier messages", () => {
    const turns = parseGrokTranscript(user(0) + answer("first") + event({ sessionUpdate: "turn_completed" }, true) + answer("later"));
    expect(turns.map((t) => t.parts)).toEqual([[{ kind: "text", text: "prompt 0" }], [{ kind: "text", text: "first", phase: "final_answer" }], [{ kind: "text", text: "later" }]]);
  });

  test("native tool metadata, search variants and historical diffs survive output replacement", () => {
    const native = event({ sessionUpdate: "tool_call", toolCallId: "edit-1", _meta: { "x.ai/tool": { name: "edit_file" } }, content: [{ type: "diff", path: "fiction.txt", oldText: "before", newText: "after" }] });
    writeFileSync(path, user(0) + native + update("completed", "edit-1"));
    const part = lastTool();
    expect(part.name).toBe("edit_file");
    expect(part.output).toBe("--- fiction.txt\nbefore\n+++ fiction.txt\nafter\ncompleted");
    expect(part.edits).toEqual([{ path: "fiction.txt", before: "before", after: "after" }]);
    const search = parseGrokTranscript(user(0) + event({ sessionUpdate: "tool_call", toolCallId: "search-1", kind: "search", rawInput: { variant: "XSearch" } }));
    expect((search[1]!.parts[0] as Tool).name).toBe("XSearch");
  });
});

describe("shared pager projection", () => {
  test("matches the fictional native session/load replay after nested rewinds", () => {
    writeFileSync(path, fixture("nested-rewind"));
    const visible = (turns: ReturnType<typeof parseGrokTranscript>) => turns.map(({ role, parts }) => ({ role, parts }));
    expect(visible(page().turns)).toEqual(visible(parseGrokTranscript(fixture("native-replay"))));
    expect(page().turns.filter((t) => t.role === "user")).toHaveLength(1);
  });

  test("ordinary append keeps identity; marker-only rewind invalidates even a cursor at new EOF", () => {
    const first = user(0) + answer();
    writeFileSync(path, first + user(1) + answer());
    const before = page();
    appendFileSync(path, answer("streamed"));
    expect(page().history_id).toBe(before.history_id);
    appendFileSync(path, rewind(1));
    const after = page();
    expect(after.history_id).not.toBe(before.history_id);
    expect(after.turns.map((t) => t.role)).toEqual(["user", "assistant"]);
    expect(() => transcriptPage("grok-transcript", path, { before: `${before.history_id}:${Buffer.byteLength(first)}` })).toThrow(HistoryChanged);
    appendFileSync(path, user(1, "replacement") + answer());
    expect(page().history_id).toBe(after.history_id);
  });

  test("nested 1,1,0 rewinds agree cold, warm and with empty history", () => {
    writeFileSync(path, user(0) + answer() + user(1) + answer()); page();
    appendFileSync(path, rewind(1) + user(1) + answer() + user(2) + answer()); page();
    appendFileSync(path, rewind(1) + user(1) + answer()); page();
    appendFileSync(path, rewind(0));
    expect(page().turns).toEqual([]);
    appendFileSync(path, user(0, "final active prompt") + answer());
    const warm = page();
    forgetTranscriptState();
    expect(page()).toEqual(warm);
    expect(warm.turns).toHaveLength(2);
  });

  test("irrelevant extension records between rewind and replacement do not reconnect discarded bytes", () => {
    writeFileSync(path, user(0) + answer() + user(1) + answer() + rewind(1) + event({ sessionUpdate: "background_tasks", tasks: [] }, true) + user(1, "replacement") + answer());
    expect(page().turns.filter((t) => t.role === "user").map((t) => t.parts)).toEqual([[{ kind: "text", text: "prompt 0" }], [{ kind: "text", text: "replacement" }]]);
  });

  test("older pages meet newest page with no duplicate turns, and stale pages cannot survive rewind", () => {
    writeFileSync(path, Array.from({ length: 130 }, (_, i) => user(i) + answer()).join(""));
    const newest = page();
    expect(newest.cursor).not.toBeNull();
    const older = transcriptPage("grok-transcript", path, { before: newest.cursor! });
    const oldest = transcriptPage("grok-transcript", path, { before: older.cursor! });
    const prompts = [...oldest.turns, ...older.turns, ...newest.turns].filter((t) => t.role === "user");
    expect(prompts).toHaveLength(130);
    expect(new Set(prompts.map((t) => JSON.stringify(t.parts))).size).toBe(130);
    appendFileSync(path, rewind(1));
    expect(() => transcriptPage("grok-transcript", path, { before: newest.cursor! })).toThrow(HistoryChanged);
  });

  test("partial UTF-8 writes are invisible until complete; metadata follows active prompts", () => {
    writeFileSync(path, user(0));
    const before = page();
    const bytes = Buffer.from(answer("hello 🌍"));
    const split = bytes.indexOf(Buffer.from("🌍")) + 2;
    appendFileSync(path, bytes.subarray(0, split));
    expect(page().turns).toEqual(before.turns);
    appendFileSync(path, bytes.subarray(split));
    expect(page().turns.at(-1)!.parts).toEqual([{ kind: "text", text: "hello 🌍" }]);
    expect(page().metadata.model).toBe("fictional-model");
  });

  test("folder swaps around opens reject foreign projections, unbind errors and drop foreign tool outputs", () => {
    writeFileSync(path, user(0, "the pane's prompt") + answer("the pane's answer"));
    const s1 = withFolderSwap(user(0, "FOREIGN prompt...") + answer("FOREIGN answer..."), (i) => i === 0, () => page());
    expect(s1.opens).toBeGreaterThan(0);
    expect(JSON.stringify(s1.error ?? s1.result)).not.toContain("FOREIGN");
    expect(s1.error).toBeInstanceOf(ConversationReadPending);

    forgetTranscriptState();
    const s2 = withFolderSwap("{ not a record\n", (i) => i === 0, () => grokProjection(path, statSync(path)));
    expect(s2.error).toBeInstanceOf(GrokUnavailable);
    expect(s2.swaps).toBe(1);
    expect(page().turns.flatMap((t) => t.parts)).toEqual([{ kind: "text", text: "the pane's prompt" }, { kind: "text", text: "the pane's answer" }]);

    forgetTranscriptState();
    writeFileSync(path, user(0) + tool() + update("own ".repeat(1500)));
    const ref = lastTool().output_ref!;
    expect(transcriptToolOutput("grok-transcript", path, ref)).toBe("own ".repeat(1500));
    forgetTranscriptState();
    const s3 = withFolderSwap(user(0) + tool() + update("FRGN".repeat(1500)), (i) => i > 0, () => transcriptToolOutput("grok-transcript", path, ref));
    expect(s3.opens).toBeGreaterThan(1);
    expect(s3.swaps).toBeGreaterThan(0);
    expect(s3.result).toBeNull();
  });

  test("truncation resets history and tool refs; refs cannot cross stores", () => {
    writeFileSync(path, user(0) + tool() + update("a".repeat(6000)));
    const first = page(); const ref = lastTool().output_ref!;
    const other = join(root, "other", session, "updates.jsonl");
    writeAt(other, user(0) + tool() + update("a".repeat(6000)));
    expect(grokToolOutput(other, ref)).toBeNull();
    writeFileSync(path, user(0));
    expect(page().history_id).not.toBe(first.history_id);
    expect(grokToolOutput(path, ref)).toBeNull();
  });
});

describe("exact store lookup", () => {
  test("discovery takes Grok's own executable, script behind bun/node, and rejects look-alikes", () => {
    expect(grokPaneProcesses({ foreground_processes: [{ pid: 11, argv: ["/usr/local/bin/grok"] }, { pid: 12, argv: ["/bin/sh"] }] }).map((p) => p.pid)).toEqual([11]);
    expect(grokPaneProcesses({})).toEqual([]);
    const accepted = [
      "grok", "/usr/local/bin/grok", "/usr/local/bin/grok (deleted)", "grok.exe", "GROK.EXE", "C:\\Grok\\grok.exe",
      "grok-1.0.50-linux-x86_64", "/home/user/.grok/downloads/grok-1.0.52-linux-x86_64",
      "/home/user/.grok/downloads/grok-1.0.52-linux-x86_64 (deleted)", "grok-1.0.52.exe",
      "grok.js", "grok.cjs", "grok.mjs", "grok.js.exe", "grok-2.0.0-darwin-arm64", "grok-statusline",
    ];
    for (const exe of accepted) {
      expect(isGrokExecutable(exe)).toBe(true);
      expect(grokPaneProcesses({ foreground_processes: [{ pid: 11, argv: [exe] }] })).toHaveLength(1);
    }
    for (const exe of ["/bin/sleep", "sleep", "grokker", "notgrok", "grok_cli", "grok.bak", "/opt/grok/bin/sleep", ""]) {
      expect(isGrokExecutable(exe)).toBe(false);
      expect(grokPaneProcesses({ foreground_processes: [{ pid: 11, argv: [exe] }] })).toEqual([]);
    }
    const procs = [
      { pid: 11, argv: ["/usr/bin/node", "/opt/grok/grok.js"] },
      { pid: 12, argv: ["bun", "/opt/grok/grok-statusline.mjs"] },
      { pid: 13, argv: ["C:\\bin\\node.exe", "C:\\bin\\grok.cjs"] },
      { pid: 14, argv: ["/bin/sh", "grok"] },
      { pid: 15, argv: ["node", "unrelated.js", "grok"] },
      { pid: 16, argv: ["node"] },
      { pid: 17, argv: null },
    ];
    expect(grokPaneProcesses({ foreground_processes: procs }).map((p) => p.pid)).toEqual([11, 12, 13]);
  });

  test.skipIf(process.platform !== "darwin" && (process.platform !== "linux" || !existsSync("/proc/self/fd"))).each([
    { name: "older files stay open", otherGroup: "group", otherSession: "older-session", otherMtime: 100, binds: true },
    { name: "/resume writes a newer session", otherGroup: "group", otherSession: "resumed-session", otherMtime: 300, binds: false },
    { name: "the reported id is held in two directories", otherGroup: "other-group", otherSession: session, otherMtime: 100, binds: false },
    { name: "held sessions have tied write times", otherGroup: "group", otherSession: "tied-session", otherMtime: 200, binds: false },
    { name: "the newest held events file is unlinked", otherGroup: "group", otherSession: "resumed-session", otherMtime: 300, binds: false, change: "unlink" },
    { name: "the newest held events file is renamed", otherGroup: "group", otherSession: "resumed-session", otherMtime: 300, binds: false, change: "rename" },
    { name: "a replacement reported file has a newer timestamp", otherGroup: "group", otherSession: "resumed-session", otherMtime: 300, binds: false, replacement: "current" },
    { name: "a replacement competing file has an older timestamp", otherGroup: "group", otherSession: "resumed-session", otherMtime: 300, binds: false, replacement: "other" },
    { name: "the newest held events file is renamed without its prefix", otherGroup: "group", otherSession: "resumed-session", otherMtime: 300, binds: false, change: "rename-away" },
    { name: "the newest held session's folder is renamed past the id filter", otherGroup: "group", otherSession: "resumed-session", otherMtime: 300, binds: false, change: "rename-folder" },
    { name: "an older held session's folder is renamed past the id filter", otherGroup: "group", otherSession: "older-session", otherMtime: 100, binds: false, change: "rename-folder" },
    { name: "an events-named file is held deeper in the store", otherGroup: "group", otherSession: "older-session", otherMtime: 100, binds: false, nested: true },
    { name: "a held events file is renamed in a folder renamed past the id filter", otherGroup: "group", otherSession: "older-session", otherMtime: 100, binds: false, change: "rename-both" },
    { name: "another file is held beside an older session's events file", otherGroup: "group", otherSession: "older-session", otherMtime: 100, binds: true, heldLock: "beside events.jsonl" },
    { name: "another file is held in a session folder with no events file", otherGroup: "group", otherSession: "older-session", otherMtime: 100, binds: false, heldLock: "alone" },
  ] as { name: string; otherGroup: string; otherSession: string; otherMtime: number; binds: boolean; change?: string; replacement?: string; nested?: boolean; heldLock?: string }[])(
    "resolves Herdr's session safely when $name",
    async (scenario) => {
      const home = realpathSync(root);
      const transcript = join(home, "sessions", "%2Ffiction", session, "updates.jsonl");
      const current = join(dirname(transcript), "events.jsonl");
      const other = join(home, "sessions", scenario.otherGroup, scenario.otherSession, "events.jsonl");
      const retained = join(home, "sessions", "group", "retained-session", "events.jsonl");
      const outside = join(home, "events.jsonl");
      writeAt(transcript, user(0));
      writeAt(current, "", 200);
      writeAt(other, "", scenario.otherMtime);
      writeAt(retained, "", 50);
      writeAt(outside, "", 400);
      const held = [current, other, retained, outside];
      if (scenario.heldLock !== undefined) {
        const lock = join(home, "sessions", "group", "closed-session", "updates.jsonl.lock");
        writeAt(lock, "");
        if (scenario.heldLock !== "alone") writeAt(join(dirname(lock), "events.jsonl"), "");
        const index = join(home, "sessions", "session_search.sqlite");
        writeAt(index, "");
        held.push(lock, index);
      }
      if (scenario.nested) {
        const nested = join(home, "sessions", "group", "older-session", "checkpoint", "events.jsonl");
        writeAt(nested, "", 100);
        held.push(nested);
      }
      const nativeStat = fs.statSync;
      let replaced = false;
      const stats = spyOn(fs, "statSync").mockImplementation(new Proxy(nativeStat, {
        apply(target, receiver, args) {
          const rep = scenario.replacement;
          const file = rep === "current" ? current : other;
          if (rep && !replaced && args[0] === file) { replaced = true; unlinkSync(file); writeAt(file, "", rep === "current" ? 400 : 100); }
          return Reflect.apply(target, receiver, args);
        },
      }));
      try {
        await withGrokChild(home, held, async () => {
          if (scenario.change === "unlink") unlinkSync(other);
          else if (scenario.change === "rename") renameSync(other, `${other}.old`);
          else if (scenario.change === "rename-away") renameSync(other, join(dirname(other), "old-events.jsonl"));
          else if (scenario.change === "rename-folder") renameSync(dirname(other), join(dirname(dirname(other)), ".archived-resumed"));
          else if (scenario.change === "rename-both") {
            renameSync(other, join(dirname(other), "old-events.jsonl"));
            renameSync(dirname(other), join(dirname(dirname(other)), ".archived-older"));
          }
          expect(await resolveGrokStore(grokPane({ agent_session: reportedSession() }))).toBe(scenario.binds ? transcript : null);
        });
      } finally { stats.mockRestore(); }
    },
  );

  test.skipIf(process.platform !== "linux" || !existsSync("/proc/self/fd")).each([[1, true], [2, false]] as const)(
    "reads the waiting call from the session Grok holds when it holds %i",
    async (sessions, binds) => {
      const home = realpathSync(root);
      const transcript = join(home, "sessions", "%2Ffiction", session, "updates.jsonl");
      const held = [join(dirname(transcript), "events.jsonl"), join(home, "sessions", "group", "other-session", "events.jsonl")].slice(0, sessions);
      for (const f of held) writeAt(f, "");
      writeAt(transcript, user(0));
      const pane = grokPane({ agent_status: "blocked" });
      await withGrokChild(home, held, async () => {
        expect(await resolveGrokStore(pane)).toBeNull();
        expect(await grokHeldTranscript(pane, undefined, "linux")).toBe(binds ? transcript : null);
      });
    },
  );

  test("custom home, hashed cwd names, symlinks, and pane environment rules", () => {
    const hashed = join(root, "sessions", "long-slug-abc123", session, "updates.jsonl");
    writeAt(hashed, user(0));
    expect(grokTranscriptPath(root, session)).toBe(hashed);
    writeFileSync(path, user(0));
    expect(grokTranscriptPath(root, session)).toBeNull();
    expect(grokTranscriptPath(root, "../escape")).toBeNull();
    rmSync(hashed);
    const external = join(root, "external");
    writeAt(join(external, "updates.jsonl"), user(0));
    rmSync(dirname(path), { recursive: true });
    symlinkSync(external, dirname(path));
    expect(grokTranscriptPath(root, session)).toBeNull();
    for (const [env, expected] of [
      ["HOME=/user\0GROK_HOME=/custom store\0", "/custom store"],
      ["HOME=/user\0", "/user/.grok"],
      ["USERPROFILE=/user\0", "/user/.grok"],
      ["HOME=/user\0GROK_HOME=relative\0", null],
    ] as const) expect(grokHomeFromEnvironment(env)).toBe(expected);
  });

  test("active_sessions.json selects strictly latest opened_at for matching pid and pid_start and rejects malformed or oversized files", () => {
    const home = realpathSync(root);
    const registry = join(home, "active_sessions.json");
    const entry = (o: Record<string, unknown> = {}) => ({ session_id: "01a21759-5ab0-71c1-829f-5e69f545fd48", pid: 487620, pid_start: 15502352, cwd: "/tmp/grokprobe", opened_at: "2026-11-26T10:14:21.720942887Z", ...o });
    const check = (data: unknown, pid = 487620, start = 15502352) => {
      writeFileSync(registry, typeof data === "string" ? data : JSON.stringify(data));
      return grokActiveSession(home, pid, start);
    };
    expect(grokActiveSession(home, 487620, 15502352)).toBeNull();
    expect(check([])).toBeNull();
    expect(check([
      entry({ session_id: "older-session" }),
      entry({ session_id: "newer-session", opened_at: "2026-11-26T10:17:37.758289633Z" }),
      entry({ session_id: "other-pid", pid: 487621, opened_at: "2026-11-26T12:00:00Z" }),
      entry({ session_id: "other-start", pid_start: 15502353, opened_at: "2026-11-26T12:00:00Z" }),
    ])).toBe("newer-session");
    expect(grokActiveSession(home, 487620, 99999999)).toBeNull();
    expect(grokActiveSession(home, 999999, 15502352)).toBeNull();
    expect(check([entry({ session_id: "a" }), entry({ session_id: "b", opened_at: "2026-11-26T10:14:21.720942888Z" })])).toBeNull();
    expect(check([entry({ session_id: "a", opened_at: "2026-11-26T10:14:21.720000000Z" }), entry({ session_id: "b", opened_at: "2026-11-26T19:14:21.72+09:00" })])).toBeNull();
    expect(check([entry({ session_id: "a", opened_at: "2026-11-26T10:14:21Z" }), entry({ session_id: "b", opened_at: "2026-11-26T10:14:21Z" }), entry({ session_id: "c", opened_at: "2026-11-26T10:14:22Z" })])).toBe("c");
    for (const bad of [
      "{not json", { session_id: "a" }, [null], [entry({ session_id: "../escape" })], [entry({ session_id: "" })],
      [entry({ pid: "487620" })], [entry({ pid: 0 })], [entry({ pid_start: -1 })], [entry({ pid_start: 1.5 })],
      [entry({ opened_at: "not-a-timestamp" })], [entry({ cwd: 123 })], [entry(), entry({ pid: 123, session_id: "../bad" })],
      `[${JSON.stringify(entry())}]${" ".repeat(1024 * 1024)}`,
    ]) expect(check(bad)).toBeNull();
  });

  test.skipIf(process.platform !== "linux" || !existsSync("/proc/self/fd"))(
    "falls back to active_sessions.json on Linux when herdr reports no session, keeps herdr priority, and still confirms via held writes",
    async () => {
      const home = realpathSync(root);
      const firstId = "01a21759-5ab0-71c1-829f-5e69f545fd48", secondId = "01a2175c-5884-7650-8dde-30650861708a";
      const firstTranscript = join(home, "sessions", "%2Ffiction", firstId, "updates.jsonl");
      const secondTranscript = join(home, "sessions", "%2Ffiction", secondId, "updates.jsonl");
      const firstEvents = join(dirname(firstTranscript), "events.jsonl");
      const secondEvents = join(dirname(secondTranscript), "events.jsonl");
      writeAt(firstTranscript, user(0)); writeAt(secondTranscript, user(0));
      writeAt(firstEvents, "", 100); writeAt(secondEvents, "", 200);
      const basePane = grokPane(), herdrReported = grokPane({ agent_session: reportedSession(firstId) });
      await withGrokChild(home, [firstEvents, secondEvents], async ({ pid, executable, info }) => {
        const statText = readFileSync(`/proc/${pid}/stat`, "utf8");
        const pidStart = Number(statText.slice(statText.lastIndexOf(") ") + 2).split(" ")[19]);
        const writeReg = (v: unknown) => writeFileSync(join(home, "active_sessions.json"), typeof v === "string" ? v : JSON.stringify(v));
        const row = (session_id: string, opened_at: string, start = pidStart) => ({ session_id, pid, pid_start: start, cwd: "/tmp/grokprobe", opened_at });
        writeReg([row(firstId, "2026-11-26T10:14:21.720942887Z"), row(secondId, "2026-11-26T10:17:37.758289633Z")]);
        expect(await resolveGrokStore(basePane)).toBe(secondTranscript);
        utimesSync(firstEvents, 300, 300);
        expect(await resolveGrokStore(basePane)).toBeNull();
        expect(await resolveGrokStore(herdrReported)).toBe(firstTranscript);
        utimesSync(firstEvents, 100, 100);
        expect(await resolveGrokStore(herdrReported)).toBeNull();
        for (const bad of [
          [row(secondId, "2026-11-26T10:17:37.758289633Z", pidStart + 1)],
          [row(firstId, "2026-11-26T10:17:37.758289633Z"), row(secondId, "2026-11-26T10:17:37.758289633Z")],
          "{broken",
        ]) { writeReg(bad); expect(await resolveGrokStore(basePane)).toBeNull(); }
        writeReg([row(secondId, "2026-11-26T10:17:37.758289633Z")]);
        expect(await resolveGrokStore(basePane)).toBe(secondTranscript);
        info.mockResolvedValueOnce({ pane_id: basePane.pane_id, foreground_processes: [{ pid, name: "grok", argv: [executable] }] })
          .mockResolvedValueOnce({ pane_id: basePane.pane_id, foreground_processes: [] });
        expect(await resolveGrokStore(basePane)).toBeNull();
      });
    },
  );

  test.skipIf(process.platform !== "linux" || !existsSync("/proc/self/fd"))(
    "resolves Grok behind an npm node/bun launcher both when listed with the native binary and when listed alone",
    async () => {
      const home = realpathSync(root);
      const transcript = join(home, "sessions", "%2Ffiction", session, "updates.jsonl");
      const events = join(dirname(transcript), "events.jsonl");
      writeAt(transcript, user(0)); writeAt(events, "");
      const executable = join(home, "grok-1.0.92");
      copyFileSync(process.execPath, executable);
      const launcherScript = `
        const { spawn } = require("node:child_process"), { openSync } = require("node:fs");
        const fd = openSync(process.env.TEST_EVENTS, "r"), children = [], count = Number(process.env.TEST_CHILD_COUNT || "1");
        let ready = 0;
        for (let i = 0; i < count; i++) {
          const child = spawn(process.env.TEST_GROK_EXE, ["-e", "process.stdout.write('ok\\\\n'); process.stdin.resume()"], {
            stdio: ["pipe", "pipe", "ignore", fd], detached: process.env.TEST_DETACHED === "1",
            env: { ...process.env, HOME: "/bridge-home", GROK_HOME: process.env.TEST_GROK_HOME },
          });
          children.push(child);
          child.stdout.once("data", () => { if (++ready === count) process.stdout.write(children.map((c) => c.pid).join(",") + "\\n"); });
        }
        if (count === 0) process.stdout.write("none\\n");
        process.on("SIGTERM", () => { for (const c of children) c.kill("SIGKILL"); process.exit(0); });
        process.stdin.resume();
      `;
      const basePane = grokPane(), reportedPane = grokPane({ agent_session: reportedSession() });
      const withLauncher = async (childCount: number, detached: boolean, fn: (l: { launcherPid: number; childPids: number[] }) => Promise<void>) => {
        const proc = spawn(process.execPath, ["-e", launcherScript], {
          stdio: ["pipe", "pipe", "ignore"],
          env: { ...process.env, TEST_EVENTS: events, TEST_GROK_EXE: executable, TEST_GROK_HOME: home, TEST_CHILD_COUNT: String(childCount), TEST_DETACHED: detached ? "1" : "0" },
        });
        const stop = async () => { const ex = once(proc, "exit", { signal: AbortSignal.timeout(3000) }); proc.kill("SIGTERM"); await ex.catch(() => proc.kill("SIGKILL")); };
        try {
          const [chunk] = await once(proc.stdout!, "data", { signal: AbortSignal.timeout(10_000) }) as [Buffer];
          const text = chunk.toString("utf8").trim();
          await fn({ launcherPid: proc.pid!, childPids: text === "none" ? [] : text.split(",").map(Number) });
        } finally { await stop(); }
      };
      const checkFg = async (foreground_processes: { pid: number; name: string; argv: string[] }[], expected: string | null) => {
        const spy = spyOn(herdr, "paneProcessInfo").mockResolvedValue({ pane_id: basePane.pane_id, foreground_processes });
        try {
          expect(await resolveGrokStore(basePane)).toBe(expected);
          expect(await resolveGrokStore(reportedPane)).toBe(expected);
          expect(await grokHeldTranscript(basePane, undefined, "linux")).toBe(expected);
        } finally { spy.mockRestore(); }
      };
      await withLauncher(1, false, async ({ launcherPid, childPids }) => {
        const childPid = childPids[0]!;
        const statText = readFileSync(`/proc/${childPid}/stat`, "utf8");
        const pidStart = Number(statText.slice(statText.lastIndexOf(") ") + 2).split(" ")[19]);
        writeFileSync(join(home, "active_sessions.json"), JSON.stringify([{ session_id: session, pid: childPid, pid_start: pidStart, cwd: "/tmp/grokprobe", opened_at: "2026-11-26T10:14:21.720942887Z" }]));
        const launcherProc = { pid: launcherPid, name: "node", argv: ["node", "/home/user/.local/bin/grok"] };
        await checkFg([launcherProc, { pid: childPid, name: "grok", argv: [executable] }], transcript);
        await checkFg([launcherProc], transcript);
      });
      for (const [count, detached] of [[0, false], [2, false], [1, true]] as const) {
        await withLauncher(count, detached, ({ launcherPid }) => checkFg([{ pid: launcherPid, name: "node", argv: ["node", "/home/user/.local/bin/grok"] }], null));
      }
    },
  );
});

describe("macOS held-file evidence", () => {
  const exe = "/usr/local/bin/grok-macos-aarch64";
  const pane = (value = session) => grokPane({ agent_session: reportedSession(value) });
  const identity = (file: string) => { const s = statSync(file); return { dev: s.dev, ino: s.ino, mtimeMs: s.mtimeMs }; };
  const record = (fd: string, file: string, id: { dev: number; ino: number } | null = null) =>
    [`f${fd}`, ...(id ? [`D0x${id.dev.toString(16)}`, `i${id.ino}`] : []), `n${file}`];
  const listing = (extra: string[] = [], executable = exe) =>
    ["p4242", ...record("txt", executable), ...record("txt", "/usr/lib/dyld"), ...extra].join("\n") + "\n";

  const place = (otherMtime: number, otherSession = "older-session", otherGroup = "group") => {
    const home = realpathSync(root);
    const transcript = join(home, "sessions", "%2Ffiction", session, "updates.jsonl");
    const current = join(dirname(transcript), "events.jsonl");
    const other = join(home, "sessions", otherGroup, otherSession, "events.jsonl");
    const retained = join(home, "sessions", "group", "retained-session", "events.jsonl");
    const outside = join(home, "events.jsonl");
    writeAt(transcript, user(0));
    writeAt(current, "", 200); writeAt(other, "", otherMtime); writeAt(retained, "", 50); writeAt(outside, "", 400);
    const files = [current, other, retained, outside].map((f) => record(String(10 + f.length), f, identity(f)));
    return { home, transcript, current, other, listing: listing([...record("cwd", other, identity(other)), ...record("mem", "/usr/lib/dyld"), ...files.flat()]) };
  };

  async function darwin(store: { home: string; listing: string }, options: {
    configured?: string; environment?: string | null; lsofExit?: number; stdout?: string;
    processes?: { pid: number; argv?: string[] | null }[]; platform?: string;
    sessionPane?: HerdrPane; throwOnSpawn?: boolean; executable?: string;
    microStarts?: (bigint | null)[]; recheckedProcesses?: { pid: number; argv?: string[] | null }[];
  } = {}) {
    const calls: string[][] = [], timeouts: (number | undefined)[] = [], environments: number[] = [];
    const microStarts = [...(options.microStarts ?? [1792929600000001n, 1792929600000001n, 1792929600000001n])];
    const startTime = spyOn(darwinProcess, "startTime").mockImplementation(() => microStarts.shift() ?? null);
    const info = spyOn(herdr, "paneProcessInfo").mockResolvedValue({
      pane_id: "grok-fixture", foreground_processes: (options.processes ?? [{ pid: 4242, argv: [exe] }]).map((p) => ({ name: "grok", ...p })),
    });
    if (options.recheckedProcesses) {
      info.mockResolvedValueOnce({ pane_id: "grok-fixture", foreground_processes: [{ pid: 4242, name: "grok", argv: [exe] }] })
        .mockResolvedValue({ pane_id: "grok-fixture", foreground_processes: options.recheckedProcesses.map((p) => ({ name: "grok", ...p })) });
    }
    const environment = spyOn(darwinProcess, "environment").mockImplementation((pid) => {
      environments.push(pid);
      return options.environment === undefined ? `HOME=/bridge-home\0GROK_HOME=${store.home}\0` : options.environment;
    });
    const spawned = spyOn(Bun, "spawn").mockImplementation(((argv: string[], opts: { timeout?: number }) => {
      calls.push(argv); timeouts.push(opts.timeout);
      if (options.throwOnSpawn) throw new Error("host failed");
      const text = options.stdout ?? (options.executable ? store.listing.replace(`n${exe}\n`, `n${options.executable}\n`) : store.listing);
      return { stdout: new Response(text).body, exited: Promise.resolve(options.lsofExit ?? 0), kill: () => {} };
    }) as unknown as typeof Bun.spawn);
    try {
      const result = await resolveGrokStore(options.sessionPane ?? pane(), options.configured, options.platform ?? "darwin");
      return { result, calls, timeouts, environments, askedProcessInfo: info.mock.calls.length > 0 };
    } finally { spawned.mockRestore(); environment.mockRestore(); info.mockRestore(); startTime.mockRestore(); }
  }

  test("lsof keeps the first txt executable, numeric descriptors, and enforces caps/inode bounds", () => {
    const text = [
      "p4242", "ftxt", "n/opt/grok-macos-aarch64 -> /usr/local/bin/grok-macos-aarch64", "ftxt", "n/usr/lib/dyld",
      "ftxt", "n/System/Library/Frameworks/SecErrorMessages.loctable", "fcwd", "D0xfe20", "i1", "n/tmp/cwd-events.jsonl",
      "frtd", "n/", "fmem", "n/usr/lib/dyld", "f4", "D0xfe20", "i65056", "n/tmp/sessions/group/sid/events.jsonl", "f5u", "n/tmp/no-device",
    ].join("\n") + "\n";
    const evidence = grokLsofEvidence(text);
    expect(evidence?.executable).toBe("/opt/grok-macos-aarch64 -> /usr/local/bin/grok-macos-aarch64");
    expect(evidence?.files).toEqual([
      { path: "/tmp/sessions/group/sid/events.jsonl", dev: 0xfe20, ino: 65056 },
      { path: "/tmp/no-device", dev: null, ino: null },
    ]);
    expect(grokLsofEvidence("n/tmp/orphan")).toBeNull();
    expect(grokLsofEvidence("f4\nn/a\nn/b")).toBeNull();
    const many = (n: number) => Array.from({ length: n }, () => "f1\nn/tmp/x\n").join("");
    expect(grokLsofEvidence(`ftxt\nn/bin/grok\n${many(4095)}`)).not.toBeNull();
    expect(grokLsofEvidence(`ftxt\nn/bin/grok\n${many(4096)}`)).toBeNull();
    expect(grokLsofEvidence("f4\nD0x1000012\ni1152921500312571448\nn/tmp/events.jsonl\n")?.files).toEqual([
      { path: "/tmp/events.jsonl", dev: 0x1000012, ino: null },
    ]);
  });

  test("a held events file must be the named inode", () => {
    const home = realpathSync(root);
    const current = join(home, "sessions", "%2Ffiction", session, "events.jsonl");
    writeFiles(dirname(current), { "updates.jsonl": user(0), "events.jsonl": "" });
    const stat = identity(current);
    expect(grokHeldSessionsFromLsof([{ path: current, dev: stat.dev, ino: stat.ino }], home)?.get(dirname(current))).toBe(stat.mtimeMs);
    for (const bad of [
      { path: current, dev: stat.dev + 1, ino: stat.ino }, { path: current, dev: stat.dev, ino: stat.ino + 1 },
      { path: current, dev: null, ino: stat.ino }, { path: `${current} (deleted)`, dev: stat.dev, ino: stat.ino },
      { path: `${current}.old`, dev: stat.dev, ino: stat.ino },
    ]) expect(grokHeldSessionsFromLsof([bad], home)).toBeNull();
    const external = join(home, "external-events.jsonl");
    writeFileSync(external, "");
    unlinkSync(current); symlinkSync(external, current);
    const link = identity(external);
    expect(grokHeldSessionsFromLsof([{ path: current, dev: link.dev, ino: link.ino }], home)).toBeNull();
  });

  test("binds Herdr's session when its held events file is strictly newest", async () => {
    const store = place(100);
    await withEnv({ HOME: "/bridge-home", GROK_HOME: "/bridge-grok" }, async () => {
      const { result, calls, timeouts, environments } = await darwin(store);
      expect(result).toBe(store.transcript);
      expect(calls).toEqual([["/usr/sbin/lsof", "-nPbw", "-a", "-p", "4242", "-FfDin"]]);
      expect(timeouts).toEqual([3000]);
      expect(environments).toEqual([4242]);
    });
  });

  test("uses HOME/.grok from the process and a configured home skips its environment", async () => {
    const userHome = join(realpathSync(root), "macos-user"), home = join(userHome, ".grok");
    const transcript = join(home, "sessions", "group", session, "updates.jsonl"), current = join(dirname(transcript), "events.jsonl");
    writeAt(transcript, user(0)); writeAt(current, "");
    const store = { home, listing: listing(record("4", current, identity(current))) };
    for (const [environment, expected] of [
      [`HOME=${userHome}\0`, transcript],
      [`NOTE=x GROK_HOME=/wrong\0HOME=${userHome}\0`, transcript],
      [`GROK_HOME=\0HOME=${userHome}\0`, transcript],
      [`GROK_HOME=relative\0HOME=${userHome}\0`, null],
      [`GROK_HOME=${join(userHome, "other")}\0`, null],
    ] as const) expect((await darwin(store, { environment })).result).toBe(expected);
    const configured = await darwin(store, { configured: home, environment: "GROK_HOME=/wrong\0" });
    expect(configured.result).toBe(transcript);
    expect(configured.environments).toEqual([]);
  });

  test.each([
    ["another held session is newer", 300, undefined, undefined],
    ["held write times tie", 200, undefined, undefined],
    ["the reported id is held twice", 100, session, "other-group"],
  ] as const)("stays on the terminal when %s", async (_name, mtime, otherSession, otherGroup) => {
    expect((await darwin(place(mtime, otherSession, otherGroup))).result).toBeNull();
  });

  test("does not select a different session or directory from held files", async () => {
    const store = place(100, "resumed-session");
    expect((await darwin(store)).result).toBe(store.transcript);
    const withoutReported = store.listing.split("\n").filter((l) => !l.endsWith(`${session}/events.jsonl`)).join("\n");
    expect((await darwin({ ...store, listing: withoutReported })).result).toBeNull();
    const elsewhere = join(store.home, "sessions", "other-group", session, "events.jsonl");
    writeAt(elsewhere, "", 200);
    const fd = String(10 + store.current.length);
    const movedHold = store.listing.replace(record(fd, store.current, identity(store.current)).join("\n"), record(fd, elsewhere, identity(elsewhere)).join("\n"));
    expect(movedHold).not.toBe(store.listing);
    expect((await darwin({ ...store, listing: movedHold })).result).toBeNull();
    writeAt(join(store.home, "sessions", "other-group", session, "updates.jsonl"), user(0));
    expect((await darwin(store)).result).toBeNull();
    rmSync(join(store.home, "sessions", "other-group"), { recursive: true });
    unlinkSync(store.transcript);
    expect((await darwin(store)).result).toBeNull();
  });

  test("deleted, renamed, and replaced held files stay on the terminal", async () => {
    const store = place(100);
    for (const file of [store.current, store.other]) {
      const stat = identity(file);
      const marker = `D0x${stat.dev.toString(16)}\ni${stat.ino}\nn${file}\n`;
      for (const mutated of [
        store.listing.replaceAll(`n${file}\n`, `n${file} (deleted)\n`),
        store.listing.replaceAll(`n${file}\n`, `n${file}.old\n`),
        store.listing.replaceAll(marker, `D0x${stat.dev.toString(16)}\ni${stat.ino + 1}\nn${file}\n`),
        store.listing.replaceAll(marker, `i${stat.ino}\nn${file}\n`),
        store.listing.replaceAll(marker, `D0x${stat.dev.toString(16)}\nn${file}\n`),
      ]) {
        expect(mutated).not.toBe(store.listing);
        expect((await darwin({ ...store, listing: mutated })).result).toBeNull();
      }
    }
    unlinkSync(store.other);
    expect((await darwin(store)).result).toBeNull();
  });

  test("rejects non-Grok txt, incomplete descriptors, PID reuse, failed/oversized reads, and timed-out lsof", async () => {
    const store = place(100);
    expect((await darwin(store, { executable: "/usr/lib/dyld" })).result).toBeNull();
    expect((await darwin(store, { executable: "/usr/local/bin/grok (deleted)" })).result).toBe(store.transcript);
    for (const tail of ["f99\n", "f99\nD0xfe20\ni42\n", "f99\nD0xfe20\ni42\nftxt\nn/usr/lib/dyld\n", "f99\nD0xfe20\ni42\nn/fixture"]) {
      expect((await darwin({ ...store, listing: store.listing + tail })).result).toBeNull();
    }
    for (const microStarts of [
      [1792929600000001n, 1792929601000001n], [null], [1792929600000001n, null],
      [1792929600000001n, 1792929600000002n], [1792929600000001n, 1792929600000001n, 1792929600000002n],
    ]) expect((await darwin(store, { microStarts })).result).toBeNull();
    for (const recheckedProcesses of [[], [{ pid: 4243, argv: [exe] }], [{ pid: 4242, argv: ["/bin/sh"] }]]) {
      expect((await darwin(store, { recheckedProcesses })).result).toBeNull();
    }
    for (const opts of [{ lsofExit: 1 }, { throwOnSpawn: true }, { environment: null }, { environment: "HOME=/does-not-exist\0GROK_HOME=relative\0" }]) {
      expect((await darwin(store, opts)).result).toBeNull();
    }
    const padding = `ftxt\nn/usr/lib/${"é".repeat(512 * 1024)}\n`;
    expect(new TextEncoder().encode(store.listing + padding).byteLength).toBeGreaterThan(1024 * 1024);
    expect((store.listing + padding).length).toBeLessThan(1024 * 1024);
    expect((await darwin(store, { stdout: store.listing + padding })).result).toBeNull();

    const native = Bun.spawn;
    const info = spyOn(herdr, "paneProcessInfo").mockResolvedValue({ pane_id: "grok-fixture", foreground_processes: [{ pid: 4242, name: "grok", argv: [exe] }] });
    const startTime = spyOn(darwinProcess, "startTime").mockReturnValue(1792929600000001n);
    const timeouts: (number | undefined)[] = [];
    const spawned = spyOn(Bun, "spawn").mockImplementation(((_argv: string[], opts: { timeout?: number }) => {
      timeouts.push(opts.timeout);
      return native(["/bin/sleep", "5"], { stdout: "pipe", stderr: "ignore", timeout: 50 });
    }) as unknown as typeof Bun.spawn);
    try {
      expect(await resolveGrokStore(pane(), store.home, "darwin")).toBeNull();
      expect(timeouts).toEqual([3000]);
    } finally { spawned.mockRestore(); info.mockRestore(); startTime.mockRestore(); }
  });

  test("windows, the wrong session source, and anything but one Grok process do not spawn", async () => {
    const store = place(100);
    const silent = async (platform: string, processes?: { pid: number; argv?: string[] | null }[], sessionPane = pane()) => {
      const found = await darwin(store, { platform, processes, sessionPane });
      expect(found.result).toBeNull();
      expect(found.calls).toEqual([]);
      if (platform !== "linux" && platform !== "darwin") expect(found.askedProcessInfo).toBe(false);
      return found;
    };
    await silent("win32");
    await silent("darwin", undefined, grokPane({ agent_session: { agent: "grok", kind: "id", source: "user", value: session } }));
    for (const procs of [[], [{ pid: 4, argv: [exe] }, { pid: 5, argv: ["grok"] }], [{ pid: 0, argv: [exe] }], [{ pid: 1.5, argv: [exe] }]]) {
      await silent("darwin", procs);
    }
    expect((await silent("linux", [{ pid: process.pid, argv: ["grok"] }])).askedProcessInfo).toBe(true);
  });

  test("prefers the native Grok executable over a node/bun launcher on macOS, including the re-check", async () => {
    const store = place(100);
    const launcherAndNative = [{ pid: 4241, argv: ["node", "/usr/local/bin/grok"] }, { pid: 4242, argv: [exe] }];
    const found = await darwin(store, { processes: launcherAndNative });
    expect(found.result).toBe(store.transcript);
    expect(found.calls).toEqual([["/usr/sbin/lsof", "-nPbw", "-a", "-p", "4242", "-FfDin"]]);
    expect((await darwin(store, { recheckedProcesses: [...launcherAndNative, { pid: 4243, argv: ["grok"] }] })).result).toBeNull();
  });
});
