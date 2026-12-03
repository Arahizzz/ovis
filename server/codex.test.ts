import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { dlopen, FFIType, ptr } from "bun:ffi";
import { appendFileSync, chmodSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";
import { Database } from "bun:sqlite";
import { codexCallFailed, codexHistoryTail, codexHomeInPsLine, codexLastTurnEnd, codexPeersIn, codexRolloutPath, CodexStoreChanged, codexTurnEnd, createCodexTranscriptParser, footedShortTranscript, footedTailTranscript, forgetHistoryChains, interactiveCodexRollout, matchCodexFirstExchange, matchCodexTranscript, matchShortCodexAnswers, openCodexStore, parseCodexTranscript, processCodexHome, resumedThread, rolloutInsideStore, sameDirectory, storedCwdCondition, storedCwds, unansweredCodexQuestions, withoutVerbatimPrefix } from "./codex.ts";
import type { HerdrPane } from "../shared/protocol.ts";
import { splitTurn } from "../src/lib/workBlocks.ts";
import rolloutHeaders from "./fixtures/codex-rollout-headers.json";
import { tempTracker, withTempDir } from "./server-test-helpers.ts";

const ts = "2026-09-22T01:00:00.000Z";
const item = (payload: unknown, timestamp = ts) => ({ type: "response_item", timestamp, payload });
const event = (payload: unknown, timestamp = ts) => ({ type: "event_msg", timestamp, payload });
const message = (role: string, text: string, phase?: string) => item({
  type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }], ...(phase ? { phase } : {}),
});
const fnCall = (call_id: string, name: string, args: unknown) => item({ type: "function_call", call_id, name, arguments: typeof args === "string" ? args : JSON.stringify(args) });
const fnOut = (call_id: string, output: unknown) => item({ type: "function_call_output", call_id, output });
const customCall = (call_id: string, name: string, input: string) => item({ type: "custom_tool_call", call_id, name, input });
const customOut = (call_id: string, output: string) => item({ type: "custom_tool_call_output", call_id, output });
const jsonl = (...records: unknown[]) => records.map((r) => JSON.stringify(r)).join("\n");
const parse = (...records: unknown[]) => parseCodexTranscript(jsonl(...records));
const firstParts = (...records: unknown[]) => parse(...records)[0]?.parts;
const toolsOf = (text: string) => parseCodexTranscript(text).flatMap((t) => t.parts).filter((p) => p.kind === "tool");
const writeAt = (path: string, content: string): string => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); return path; };
const cand = (path: string, ...records: unknown[]) => ({ path, text: jsonl(...records) });

const temps = tempTracker("ovis-codex-test-");
afterEach(() => temps.cleanup());

const threadClock = ((): (() => number) | null => {
  const id = process.platform === "linux" ? 3 : process.platform === "darwin" ? 16 : null;
  if (id === null) return null;
  try {
    const { symbols } = dlopen(process.platform === "linux" ? "libc.so.6" : "libSystem.B.dylib", { clock_gettime: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 } });
    const time = new BigInt64Array(2);
    return () => {
      if (symbols.clock_gettime(id, ptr(time)) !== 0) throw new Error("clock_gettime(CLOCK_THREAD_CPUTIME_ID) failed");
      return Number(time[0]!) * 1000 + Number(time[1]!) / 1e6;
    };
  } catch { return null; }
})();

const cpuRatio = <K, T>(make: (input: K) => () => T, reference: K, subject: K): { result: T; ratio: number } => {
  const now = (): number => threadClock !== null ? threadClock() : (({ user, system }) => (user + system) / 1000)(process.cpuUsage());
  const runRef = make(reference), runSub = make(subject);
  runRef();
  const result = runSub();
  const shortest = threadClock === null ? 100 : 2;
  let runs = 1;
  const timed = (run: () => T): number => { const s = now(); for (let i = 0; i < runs; i += 1) run(); return now() - s; };
  while (timed(runRef) < shortest) runs *= 2;
  for (;; runs *= 2) {
    let leastRef = Infinity, leastSub = Infinity;
    for (let r = 0; r < 3; r += 1) { leastRef = Math.min(leastRef, timed(runRef)); leastSub = Math.min(leastSub, timed(runSub)); }
    if (leastRef >= shortest) return { result, ratio: leastSub / leastRef };
  }
};

describe("a Codex process's own store", () => {
  const spawnReady = (env: Record<string, string | undefined>) =>
    Bun.spawn([process.execPath, "-e", "process.stdin.resume(); console.log('up')"], { env, stdin: "pipe", stdout: "pipe" });

  it.skipIf(process.platform !== "linux" && process.platform !== "darwin")("reads CODEX_HOME from the process's environment, and nothing from one without it", async () => {
    const spacedDir = join(temps.make("codex-home-"), "harness codex test");
    mkdirSync(spacedDir, { recursive: true });
    const children = [
      spawnReady({ ...process.env, CODEX_HOME: tmpdir() }),
      spawnReady(Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "CODEX_HOME"))),
      spawnReady({ ...process.env, CODEX_HOME: spacedDir, AFTER_CODEX_HOME: "x" }),
    ] as const;
    try {
      for (const child of children) await child.stdout.getReader().read();
      expect(await processCodexHome(children[0].pid)).toBe(tmpdir());
      expect(await processCodexHome(children[1].pid)).toBeNull();
      expect(await processCodexHome(children[2].pid)).toBe(spacedDir);
    } finally { for (const child of children) { child.kill(); await child.exited; } }
  });

  it.skipIf(process.platform !== "linux" && process.platform !== "darwin")("keeps a process's store under its pid and argv, and reads it again for other arguments", async () => {
    const home = temps.make("herdr-codex-home-");
    const child = spawnReady({ ...process.env, CODEX_HOME: home });
    try {
      await child.stdout.getReader().read();
      expect(await processCodexHome(child.pid, ["codex", "--first"])).toBe(home);
      rmSync(home, { recursive: true, force: true });
      expect(await processCodexHome(child.pid, ["codex", "--first"])).toBe(home);
      expect(await processCodexHome(child.pid, ["codex", "--second"])).toBeNull();
      const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 30_001);
      try { expect(await processCodexHome(child.pid, ["codex", "--first"])).toBeNull(); }
      finally { clock.mockRestore(); }
    } finally { child.kill(); await child.exited; }
  });
});

describe("CODEX_HOME in a ps -E line", () => {
  it("takes the last assignment, keeps spaces in it, and ends it at the next variable", () => {
    for (const [line, expected] of [
      ["node /opt/codex/bin/codex.js --model x PATH=/usr/bin CODEX_HOME=/Users/alice/Codex Profiles/work TERM=xterm", "/Users/alice/Codex Profiles/work"],
      ["codex CODEX_HOME=/tmp/arg HOME=/Users/alice CODEX_HOME=/Users/alice/.codex-work", "/Users/alice/.codex-work"],
      ["codex exec HOME=/Users/alice TERM=xterm", null],
      ["codex CODEX_HOME= HOME=/Users/alice", null],
    ] as const) expect(codexHomeInPsLine(line)).toBe(expected);
  });
});

describe("Codex conversation records", () => {
  it("hides memory citations before pairing display/model answers in either order", () => {
    const citation = "<oai-mem-citation>\n<citation_entries>\nMEMORY.md:1-2|note=[context]\n</citation_entries>\n<rollout_ids>\nthread-id\n</rollout_ids>\n</oai-mem-citation>";
    for (const reverse of [false, true]) {
      const pair = [message("assistant", `Done\n${citation}`, "final_answer"), event({ type: "agent_message", message: "Done" })];
      if (reverse) pair.reverse();
      expect(parse(...pair)).toEqual([{ role: "assistant", ts, end_ts: ts, parts: [{ kind: "text", text: "Done", phase: "final_answer" }] }]);
    }
  });

  it("hides multiple and unfinished memory blocks without dropping surrounding prose", () => {
    expect(firstParts(
      message("assistant", "Before<oai-mem-citation>one</oai-mem-citation> after<oai-mem-citation>two</oai-mem-citation>", "final_answer"),
      event({ type: "agent_message", message: "Next\n<oai-mem-citation>unfinished" }),
      message("assistant", "<oai-mem-citation>metadata only</oai-mem-citation>"),
    )).toEqual([{ kind: "text", text: "Before after", phase: "final_answer" }, { kind: "text", text: "Next" }]);
    expect(parse(message("assistant", "<oai-mem-citation>unfinished"))).toEqual([]);
  });

  it("preserves memory markup quoted by a user or returned by a tool", () => {
    const text = "<oai-mem-citation>quoted metadata</oai-mem-citation>";
    const turns = parse(message("user", text), fnCall("read", "read", "{}"), fnOut("read", text));
    expect(turns[0]?.parts).toEqual([{ kind: "text", text }]);
    expect(turns[1]?.parts[0]).toMatchObject({ kind: "tool", output: text });
  });

  it("preserves literal memory tags in inline code, code fences, and container-scoped quotes/lists", () => {
    const hidden = "<oai-mem-citation>actual metadata</oai-mem-citation>";
    for (const text of [
      "Match the literal tag `<oai-mem-citation>` in the parser.\nKeep this explanatory paragraph.",
      "The block is `<oai-mem-citation>sample</oai-mem-citation>`.",
      "Use `` `<oai-mem-citation>` `` to quote the tag.",
      "A backslash inside code is literal: `<oai-mem-citation>\\` and prose follows.",
      "Example:\n```xml\n<oai-mem-citation>sample</oai-mem-citation>\n```\nExplanation follows.",
      "Example:\n  ~~~~xml\n<oai-mem-citation>sample</oai-mem-citation>\n  ~~~\nStill code.\n  ~~~~~\nExplanation follows.",
      "Example:\n````xml\n<oai-mem-citation>sample</oai-mem-citation>\n```\nStill code.\n````\nExplanation follows.",
      "An unfinished example:\n```xml\n<oai-mem-citation>literal tag",
      "An unfinished example:\n~~~xml\n<oai-mem-citation>literal tag",
    ]) expect(firstParts(message("assistant", text, "final_answer"))).toEqual([{ kind: "text", text, phase: "final_answer" }]);

    const example = "Before `<oai-mem-citation>` after\n~~~xml\n<oai-mem-citation>sample</oai-mem-citation>\n~~~\nDone";
    const response = `<oai-mem-citation>first</oai-mem-citation>${example}\n<oai-mem-citation>unfinished`;
    for (const reverse of [false, true]) {
      const pair = [message("assistant", response, "final_answer"), event({ type: "agent_message", message: example })];
      if (reverse) pair.reverse();
      expect(firstParts(...pair)).toEqual([{ kind: "text", text: example, phase: "final_answer" }]);
    }
    for (const [input, expected] of [
      ["Before\n<oai-mem-citation>hidden</oai-mem-citation>\n```xml\n<oai-mem-citation>literal</oai-mem-citation>\n```\n<oai-mem-citation>also hidden</oai-mem-citation>\nAfter", "Before\n\n```xml\n<oai-mem-citation>literal</oai-mem-citation>\n```\n\nAfter"],
      ["Before<oai-mem-citation>\n~~~xml\n`unclosed\n</oai-mem-citation>After\n<oai-mem-citation>hidden too</oai-mem-citation>", "BeforeAfter"],
      [`> > \`\`\`xml\n> > <oai-mem-citation>literal tag\n> Parent quote\n> ${hidden}`, "> > ```xml\n> > <oai-mem-citation>literal tag\n> Parent quote\n>"],
      [`> \`\`\`xml\r\n> <oai-mem-citation>literal tag\r\nOutside\r\n${hidden}`, "> ```xml\r\n> <oai-mem-citation>literal tag\r\nOutside"],
    ] as const) expect(firstParts(message("assistant", input))).toEqual([{ kind: "text", text: expected }]);

    for (const block of [
      "> ```xml\n> <oai-mem-citation>literal tag\n> explanation",
      "> > ~~~xml\n> > <oai-mem-citation>literal tag\n> > explanation",
      "> > ```xml\n> > <oai-mem-citation>literal tag\n> > ```\n> Quote continues.",
      "- Example:\n  ```xml\n  <oai-mem-citation>literal tag\n  explanation",
      "- ~~~xml\n  <oai-mem-citation>literal tag\n  ~~~\n  Item continues.",
      "1. Example:\n   - ```xml\n     <oai-mem-citation>literal tag\n     explanation",
      "> - Example:\n>   ```xml\n>   <oai-mem-citation>literal tag\n>   explanation",
    ]) expect(firstParts(message("assistant", `${block}\nOutside\n${hidden}`))).toEqual([{ kind: "text", text: `${block}\nOutside` }]);

    for (const text of [
      "An unmatched ` delimiter.\n<oai-mem-citation>hidden</oai-mem-citation>",
      "An escaped \\` delimiter.\n<oai-mem-citation>hidden</oai-mem-citation>\nA second \\` delimiter.",
      "First `\n\n<oai-mem-citation>hidden</oai-mem-citation>\n\nSecond `",
    ]) expect(firstParts(message("assistant", text))).toEqual([{ kind: "text", text: text.replace("<oai-mem-citation>hidden</oai-mem-citation>", "").trimEnd() }]);
  });

  it("bounds citation parsing with many unmatched backtick lengths", () => {
    const text = "Unmatched delimiters: " + Array.from({ length: 1000 }, (_, i) => "`".repeat(i + 1) + " x ").join("");
    const { result, ratio } = cpuRatio((ticks: boolean) => {
      const transcript = jsonl(message("assistant", `${ticks ? text : text.replaceAll("`", "'")}<oai-mem-citation>hidden</oai-mem-citation>`));
      return () => parseCodexTranscript(transcript);
    }, false, true);
    expect(result[0]?.parts).toEqual([{ kind: "text", text: text.trimEnd() }]);
    expect(ratio).toBeLessThan(20);
  }, 30_000);

  it("hides injected context, metadata, developer messages and complete AGENTS envelopes while preserving real requests", () => {
    const turns = parse(
      { type: "session_meta", payload: { base_instructions: "internal system prompt" } },
      message("developer", "internal developer prompt"),
      message("user", "# AGENTS.md instructions for /project\n<INSTRUCTIONS>internal rules</INSTRUCTIONS>\n<environment_context>cwd</environment_context>"),
      message("user", "<environment_context>cwd</environment_context>"),
      item({ type: "message", role: "user", content: [null, { type: "input_text", text: "<environment_context>cwd</environment_context>" }, { type: "input_text", text: "Fix chat" }] }),
      event({ type: "user_message", kind: "internal", message: "injected reminder" }),
      event({ type: "token_count", info: { total: 10 } }),
      message("assistant", "Fixed", "final_answer"),
    );
    expect(turns).toHaveLength(2);
    expect(turns[0]?.parts).toEqual([{ kind: "text", text: "Fix chat" }]);
    expect(turns[1]?.parts).toEqual([{ kind: "text", text: "Fixed", phase: "final_answer" }]);

    for (const newline of ["\n", "\r\n"]) {
      const injected = ["# AGENTS.md instructions", "", "<INSTRUCTIONS>", "Synthetic rules", "</INSTRUCTIONS>"].join(newline);
      const t = parse(message("user", injected), event({ type: "user_message", message: injected }), message("user", "Check fixture"), message("assistant", "Ready", "final_answer"));
      expect(t.map((x) => x.role)).toEqual(["user", "assistant"]);
      expect(t[0]?.parts).toEqual([{ kind: "text", text: "Check fixture" }]);
    }
    for (const text of [
      "# AGENTS.md instructions\nExplain this",
      "# AGENTS.md instructions-extra\n<INSTRUCTIONS>example</INSTRUCTIONS>",
      "# AGENTS.md instructions\nexample</INSTRUCTIONS>",
      "# AGENTS.md instructions\n<INSTRUCTIONS>example</INSTRUCTIONS>\nPlease explain why this rule is wrong.",
      "# AGENTS.md instructions for /project\n<INSTRUCTIONS>example</INSTRUCTIONS>\nPlease explain.",
    ]) for (const record of [message("user", text), event({ type: "user_message", message: text })]) {
      expect(firstParts(record)).toEqual([{ kind: "text", text }]);
    }
  });

  it("pairs duplicate display/model records in either order, keeps repeated prompts and separate turns", () => {
    for (const reverse of [false, true]) {
      const pair = [message("user", "continue"), event({ type: "user_message", message: "continue" })];
      if (reverse) pair.reverse();
      const turns = parse(...pair, event({ type: "agent_message", message: "Done" }), message("assistant", "Done", "final_answer"), message("user", "continue"), message("user", "continue"));
      expect(turns.map((turn) => turn.role)).toEqual(["user", "assistant", "user", "user"]);
      expect(turns[1]?.parts).toEqual([{ kind: "text", text: "Done", phase: "final_answer" }]);
    }
    expect(parse(message("user", "continue"), event({ type: "user_message", message: "continue" }, "2026-09-22T01:00:02.000Z"))).toHaveLength(2);
  });

  it("folds matched tool output and commentary, retains reasoning summaries, uses task timestamps and bounds output", () => {
    const turns = parse(
      message("user", "Check"), message("assistant", "Checking", "commentary"),
      fnCall("read", "exec_command", { cmd: "git status" }), customCall("patch", "apply_patch", "*** Begin Patch\n*** End Patch"),
      customOut("patch", "applied"), fnOut("read", [{ type: "text", text: "clean" }]), fnOut("unknown", "not a chat message"),
      message("assistant", "Verifying", "commentary"), message("assistant", "All fixed", "final_answer"),
    );
    const split = splitTurn(turns[1]!.parts);
    expect(split.work.map((part) => part.kind)).toEqual(["text", "tool", "tool", "text"]);
    expect(split.work[1]).toMatchObject({ summary: "git status", output: "clean" });
    expect(split.work[2]).toMatchObject({ name: "apply_patch", output: "applied" });
    expect(split.answer).toEqual([{ kind: "text", text: "All fixed", phase: "final_answer" }]);

    const reasoned = parse(
      item({ type: "reasoning", summary: [{ type: "summary_text", text: "Considering options" }], encrypted_content: "secret" }),
      item({ type: "message", role: "assistant", channel: "analysis", content: [{ type: "output_text", text: "Analysis text" }] }),
      message("assistant", "Answer", "final_answer"),
    );
    expect(reasoned[0]?.parts.map((part) => part.kind)).toEqual(["thinking", "thinking", "text"]);
    expect(JSON.stringify(reasoned)).not.toContain("secret");

    const timed = parse(
      event({ type: "task_started", started_at: ts }), message("user", "Check"),
      item({ type: "message", role: "assistant", content: [{ type: "output_text", text: "Done" }], phase: "final_answer" }, "2026-09-22T01:00:06.000Z"),
      event({ type: "task_complete" }, "2026-09-22T01:00:07.000Z"), event({ type: "user_message", message: "Next" }, "2026-09-22T02:00:00.000Z"),
    );
    expect(timed[1]).toMatchObject({ ts, end_ts: "2026-09-22T01:00:07.000Z" });

    const text = jsonl(null, 1, { type: "response_item", payload: null }, fnCall("c", "exec_command", "{bad json"), fnOut("c", "x".repeat(10_000)));
    const part = parseCodexTranscript(`${text}\n{"type":`)[0]?.parts[0];
    expect(part?.kind === "tool" ? part.output.length : 0).toBeGreaterThan(4000);
    expect(part?.kind === "tool" ? part.output.length : 0).toBeLessThan(4100);
    expect(parse(...Array.from({ length: 150 }, (_, i) => message("user", `request ${i}`)))).toHaveLength(100);
  });
});

describe("Codex queued questions (request_user_input_async)", () => {
  const ask = (callId: string, questions: unknown[]) => fnCall(callId, "request_user_input_async", { questions });
  const reply = (...answers: { callId: string; index: number; question: string; answer: string }[]) => message("user",
    `<send_user_message_question_reply>\n${JSON.stringify(answers.map((a) => ({ answer: a.answer, question: a.question, questionItemId: JSON.stringify(["request_user_input_async", a.callId, a.index]) })))}\n</send_user_message_question_reply>`);
  const asked = ask("call_a", [{ title: "Which dataset?", options: ["LM-O", "YCB-V"] }, { title: "Any notes?" }]);

  it("shows only what was answered, and the questions asked as the tool's summary", () => {
    const turns = parse(
      message("user", "Clean up the outputs"), asked, fnOut("call_a", '{"accepted":true}'),
      reply({ callId: "call_a", index: 0, question: "Which dataset?", answer: "YCB-V" }),
      reply({ callId: "call_a", index: 1, question: "Any notes?", answer: "keep the logs" }, { callId: "call_b", index: 0, question: "Split?", answer: "test" }),
      message("user", "<send_user_message_question_reply>not json</send_user_message_question_reply>"),
    );
    expect(turns.filter((t) => t.role === "user").map((t) => t.parts[0])).toEqual([
      { kind: "text", text: "Clean up the outputs" }, { kind: "text", text: "YCB-V" },
      { kind: "text", text: "keep the logs\ntest" }, { kind: "text", text: "<send_user_message_question_reply>not json</send_user_message_question_reply>" },
    ]);
    expect(turns[1]!.parts[0]).toMatchObject({ kind: "tool", name: "request_user_input_async", summary: "Which dataset? · Any notes?" });
  });

  it("scans a rollout once concurrently and tracks incrementally appended questions", () => withTempDir("ovis-codex-questions-", async (dir) => {
    const p1 = writeAt(join(dir, "concurrent.jsonl"), `${jsonl(message("user", "go"), ask("call_x", [{ title: "First?", options: ["a"] }]))}\n`);
    await unansweredCodexQuestions(p1);
    appendFileSync(p1, `${jsonl(ask("call_y", [{ title: "Second?", options: ["b"] }]))}\n`);
    const [one, two] = await Promise.all([unansweredCodexQuestions(p1), unansweredCodexQuestions(p1)]);
    expect(one.map((q) => q.title)).toEqual(["First?", "Second?"]);
    expect(two).toEqual(one);
    expect((await unansweredCodexQuestions(p1)).map((q) => q.title)).toEqual(["First?", "Second?"]);

    const p2 = writeAt(join(dir, "append.jsonl"), `${jsonl(message("user", "go"), asked)}\n`);
    expect(await unansweredCodexQuestions(p2)).toEqual([{ key: "call_a:0", title: "Which dataset?", options: ["LM-O", "YCB-V"] }, { key: "call_a:1", title: "Any notes?", options: [] }]);
    const splitAsk = JSON.stringify(ask("call_b", [{ title: "Split?", options: [{ label: "train" }, { label: "test" }] }]));
    appendFileSync(p2, `${jsonl(reply({ callId: "call_a", index: 0, question: "Which dataset?", answer: "LM-O" }))}\n${splitAsk.slice(0, 40)}`);
    expect((await unansweredCodexQuestions(p2)).map((q) => q.key)).toEqual(["call_a:1"]);
    appendFileSync(p2, `${splitAsk.slice(40)}\n`);
    expect(await unansweredCodexQuestions(p2)).toEqual([{ key: "call_a:1", title: "Any notes?", options: [] }, { key: "call_b:0", title: "Split?", options: ["train", "test"] }]);
  }));
});

describe("Codex rollout resolution", () => {
  const mkCodexDay = (prefix: string) => {
    const root = realpathSync(temps.make(prefix)), home = join(root, "codex"), day = join(home, "sessions", "2026", "10", "20");
    mkdirSync(day, { recursive: true });
    return { root, home, day };
  };

  it("reads the thread a TUI was resumed on from its command line", () => {
    const thread = "01a0a337-19e8-7712-92f5-aa0883392afd";
    for (const [argvs, expected] of [
      [[["node", "/usr/bin/codex", "resume", thread, "--yolo"], ["/vendor/codex", "resume"]], thread],
      [[["codex", "resume", "--last"], ["codex"]], null], [[["codex", "exec", "resume"]], null], [[], null],
    ] as const) expect(resumedThread(argvs.map((a) => [...a]))).toBe(expected);
  });

  it("accepts files inside the store, checks symlink targets, and rejects traversal, subagents and cut headers", () => {
    const { root, home, day } = mkCodexDay("herdr-codex-path-");
    const sessions = join(home, "sessions");
    const path = writeAt(join(sessions, "rollout.jsonl"), JSON.stringify({ type: "session_meta", payload: { source: "cli", thread_source: "user" } }));
    const outside = writeAt(join(root, "other.jsonl"), "");
    symlinkSync(outside, join(sessions, "escape.jsonl"));
    expect(codexRolloutPath(path, home)).toBe(path);
    for (const c of [outside, join(sessions, "escape.jsonl"), join(sessions, "missing.jsonl"), sessions]) expect(codexRolloutPath(c, home)).toBeNull();
    for (const payload of [{ source: { subagent: { parent_thread_id: "parent" } } }, { source: "cli", thread_source: "subagent" }]) {
      writeFileSync(path, JSON.stringify({ type: "session_meta", payload }));
      expect(codexRolloutPath(path, home)).toBeNull();
    }

    const thread = "01a0d000-0000-7000-8000-0000000000bb", other = "01a0d000-0000-7000-8000-0000000000cc";
    const header = `${JSON.stringify({ type: "session_meta", payload: { id: thread, session_id: thread, source: "cli" } })}\n`;
    const real = writeAt(join(day, `rollout-2026-10-20T09-00-00-${thread}.jsonl`), header);
    const alias = join(day, `rollout-2026-10-20T09-00-00-${other}.jsonl`);
    symlinkSync(real, alias);
    expect(codexRolloutPath(alias, home)).toBe(real);
    const outsideValid = writeAt(join(root, `rollout-2026-10-20T09-00-00-${thread}.jsonl`), header);
    symlinkSync(outsideValid, join(day, "escape.jsonl"));
    expect(codexRolloutPath(outsideValid, home)).toBeNull();
    expect(codexRolloutPath(join(day, "escape.jsonl"), home)).toBeNull();

    const check = (body: string) => { writeFileSync(real, body); return codexRolloutPath(real, home); };
    const padded = (padding: number, marker: boolean) => `${JSON.stringify({ type: "session_meta", payload: { id: thread, source: "cli", base_instructions: { text: "i".repeat(padding) }, ...(marker ? { thread_source: "subagent" } : {}) } })}\n{"type":"event_msg"}\n`;
    const line = JSON.stringify({ type: "session_meta", payload: { id: thread, source: "cli" } });
    for (const [body, expected] of [
      [padded(200 * 1024, false), real], [padded(200 * 1024, true), null], [padded(256 * 1024, true), null], [padded(256 * 1024, false), null],
      [`${line.padEnd(256 * 1024 - 1, " ")}\n{"type":"event_msg"}\n`, real], [`${line.padEnd(256 * 1024, " ")}\n{"type":"event_msg"}\n`, null],
      [`${line.padEnd(256 * 1024 + 1, " ")}\n`, null], [`${line.padEnd(256 * 1024, " ")}{"parent_thread_id":"${thread}"}\n`, null], [line.padEnd(256 * 1024 - 1, " "), real],
    ] as const) expect(check(body)).toBe(expected);
  });

  it("the live reader takes each fixture rollout header and validates canonical filename UUIDs", () => {
    const { root, home, day } = mkCodexDay("herdr-codex-eligible-");
    for (const fixture of rolloutHeaders.cases) {
      const path = writeAt(join(day, fixture.file), `${JSON.stringify({ type: "session_meta", payload: fixture.payload }).replaceAll('"{{CWD}}"', JSON.stringify(root))}\n`);
      expect([fixture.name, interactiveCodexRollout(fixture.payload, fixture.file)]).toEqual([fixture.name, fixture.interactive]);
      expect([fixture.name, codexRolloutPath(path, home)]).toEqual([fixture.name, fixture.interactive ? path : null]);
    }
    const thread = "01a0d000-0000-7000-8000-0000000000bb", other = "01a0d000-0000-7000-8000-0000000000cc";
    const name = `rollout-2026-10-20T09-00-00-${thread}.jsonl`;
    for (const [payload, expected, file = name] of [
      [{ id: thread, session_id: thread }, true],
      [{ id: thread.toUpperCase(), session_id: thread }, true, name.toUpperCase().replace(".JSONL", ".jsonl")],
      [{ id: other, session_id: thread }, false], [{ id: thread, session_id: other }, false], [{ session_id: other }, false],
      [{ id: thread }, true, `rollout-2026-10-20T09-00-00-${thread}_${other}.jsonl`], [{ id: other }, false, `rollout-2026-10-20T09-00-00-${thread}_${other}.jsonl`],
      [{ id: "legacy" }, true, "rollout-legacy.jsonl"], [{ id: thread, session_id: thread.toUpperCase() }, true, "rollout-legacy.jsonl"],
      [{ id: thread, session_id: other }, false, "rollout-legacy.jsonl"], [{ id: 7 }, false, "rollout-legacy.jsonl"],
      [{ id: thread, session_id: thread, parent_thread_id: other }, false], [{ id: thread, session_id: thread, agent_role: "" }, false],
      [{ id: thread, session_id: thread, forked_from_id: other, source: "cli", thread_source: "user", history_base: { thread_id: other, end_ordinal_exclusive: 3, end_byte_offset: 400 } }, true],
    ] as [unknown, boolean, string?][]) expect(interactiveCodexRollout(payload, file)).toBe(expected);
    for (const payload of [{ id: 1 }, { id: "" }, { id: "not-a-thread" }, { id: [thread] }, { session_id: { id: thread } }, { id: null }, { id: null, session_id: thread }, { id: thread, session_id: null }, [], "header", null, undefined]) {
      expect([payload, interactiveCodexRollout(payload, name)]).toEqual([payload, false]);
    }
  });

  it("handles Windows verbatim prefixes, store boundaries, SQLite cwd index queries, and peer matching (#518, #587)", () => {
    expect(withoutVerbatimPrefix("\\\\?\\D:\\work\\app")).toBe("D:\\work\\app");
    expect(withoutVerbatimPrefix("\\\\?\\UNC\\host\\share\\app")).toBe("\\\\host\\share\\app");
    for (const p of ["D:\\work\\app", "\\\\host\\share\\app", "/home/user/app", "relative\\\\?\\app", "", "\\\\?\\Volume{0a1b}\\codex", "\\\\?\\GLOBALROOT\\Device\\x", "\\\\?\\out.jsonl"]) expect(withoutVerbatimPrefix(p)).toBe(p);
    for (const [input, expected] of [
      ["D:\\work\\app", ["D:\\work\\app", "\\\\?\\D:\\work\\app"]], ["\\\\?\\D:\\work\\app", ["D:\\work\\app", "\\\\?\\D:\\work\\app"]],
      ["\\\\host\\share\\app", ["\\\\host\\share\\app", "\\\\?\\UNC\\host\\share\\app"]], ["/home/user/app", ["/home/user/app", "/home/user/app"]],
      ["\\\\.\\pipe\\x", ["\\\\.\\pipe\\x", "\\\\.\\pipe\\x"]],
    ] as const) expect(storedCwds(input)).toEqual([...expected]);

    const root = "D:\\codex\\sessions", rollout = `${root}\\2026\\10\\10\\rollout.jsonl`;
    for (const [r, c, p] of [
      [`\\\\?\\${root}`, rollout, win32], [root, `\\\\?\\${rollout}`, win32], ["\\\\?\\UNC\\host\\share\\codex\\sessions", "\\\\host\\share\\codex\\sessions\\x.jsonl", win32],
      ["\\\\?\\c:\\codex\\sessions", "C:\\codex\\sessions\\x.jsonl", win32], ["/home/u/.codex/sessions", "/home/u/.codex/sessions/x.jsonl", posix],
    ] as const) expect(rolloutInsideStore(r, c, p)).toBe(true);
    for (const o of ["D:\\codex\\other.jsonl", "\\\\?\\D:\\codex\\sessions\\..\\other.jsonl", "E:\\codex\\sessions\\x.jsonl", root]) expect(rolloutInsideStore(`\\\\?\\${root}`, o, win32)).toBe(false);
    for (const o of ["C:\\codex\\Sessions\\other.jsonl", "C:\\Codex\\sessions\\other.jsonl", "C:\\codex\\sessions2\\x.jsonl"]) {
      expect(rolloutInsideStore("\\\\?\\C:\\codex\\sessions", o, win32)).toBe(false);
      expect(rolloutInsideStore("C:\\codex\\sessions", o, win32)).toBe(false);
    }
    for (const o of ["/home/u/.codex/x.jsonl", "/home/u/.codex/sessions", "/home/u/.Codex/sessions/x.jsonl", "/home/u/.codex/sessions2/x.jsonl", "/home/u/.codex/sessions/../x.jsonl"]) expect(rolloutInsideStore("/home/u/.codex/sessions", o, posix)).toBe(false);

    const db = new Database(":memory:");
    try {
      db.run("CREATE TABLE threads (id TEXT, cwd TEXT, archived INTEGER, updated_at_ms INTEGER)");
      db.run("CREATE INDEX idx_threads_archived_cwd_updated_at_ms ON threads(archived, cwd, updated_at_ms DESC, id DESC)");
      const rows: [string, string][] = [["a", "\\\\?\\d:\\work\\app"], ["b", "d:\\work\\app"], ["c", "D:\\work\\app2"], ["d", "/home/u/app"], ["e", "/home/u/App"], ["f", "\\\\?\\UNC\\host\\share\\app"], ["g", "\\\\?\\d:\\Work\\app"], ["h", "D:\\WORK\\APP"]];
      for (let n = 0; n < 33; n++) rows.push([`x${String(n).padStart(2, "0")}`, "D:\\work\\App"]);
      for (const [id, cwd] of rows) db.run("INSERT INTO threads VALUES (?, ?, 0, ?)", [id, cwd, id.startsWith("x") ? 2 : 1]);
      const ids = (cwd: string) => { const { where, params } = storedCwdCondition(cwd); return db.query<{ id: string }, string[]>(`SELECT id FROM threads WHERE ${where} ORDER BY updated_at_ms DESC, id LIMIT 32`).all(...params).map((r) => r.id).sort(); };
      for (const [cwd, expected] of [
        ["D:\\work\\app", ["a", "b"]], ["\\\\?\\D:\\work\\app", ["a", "b"]], ["d:\\work\\app", ["a", "b"]],
        ["\\\\host\\share\\app", ["f"]], ["\\\\HOST\\share\\app", []], ["/home/u/app", ["d"]], ["/home/u/APP", []],
      ] as const) expect(ids(cwd)).toEqual([...expected]);
      expect(ids("D:\\work\\App")).toHaveLength(32);
      expect(ids("D:\\work\\App").every((id) => id.startsWith("x"))).toBe(true);
      for (const cwd of ["D:\\work\\app", "/home/u/app"]) {
        const { where, params } = storedCwdCondition(cwd);
        const plan = db.query<{ detail: string }, string[]>(`EXPLAIN QUERY PLAN SELECT id FROM threads WHERE ${where} AND archived = 0 ORDER BY updated_at_ms DESC LIMIT 33`).all(...params).map((r) => r.detail).join("\n");
        expect(plan).toMatch(/SEARCH threads USING (?:COVERING )?INDEX idx_threads_archived_cwd_updated_at_ms \(archived=\? AND cwd=\?\)/);
      }
    } finally { db.close(); }

    const pane = (pane_id: string, cwd: string | null, agent = "codex") => ({ pane_id, workspace_id: "w", tab_id: "t", terminal_id: pane_id, agent, agent_status: "idle", cwd, focused: false, revision: 0 }) as HerdrPane;
    const panes = [pane("self", "D:\\work\\app"), pane("drive", "d:\\work\\app"), pane("prefixed", "\\\\?\\d:\\work\\app"), pane("sibling", "D:\\work\\App"), pane("unknown", null), pane("shell", "D:\\work\\app", "shell")];
    expect(codexPeersIn(panes, "self", "D:\\work\\app").map((p) => p.pane_id)).toEqual(["drive", "prefixed"]);
    expect(codexPeersIn([pane("self", "/home/u/app"), pane("posix", "/home/u/App"), pane("twin", "/home/u/app")], "self", "/home/u/app").map((p) => p.pane_id)).toEqual(["twin"]);
    expect(sameDirectory("d:\\work\\app", "\\\\?\\D:\\work\\app")).toBe(true);
    expect(sameDirectory("D:\\work\\app", "D:\\Work\\app")).toBe(false);
  });

  type Cut = { thread: string; ordinal: number; byte: number };
  const chainStore = () => {
    const home = join(temps.make("herdr-codex-chain-"), "codex");
    const rollout = (day: string, name: string, id: string, records: unknown[], base?: Cut) => {
      const header = { type: "session_meta", payload: { source: "cli", thread_source: "user", ...(base ? { history_base: { thread_id: base.thread, end_ordinal_exclusive: base.ordinal, end_byte_offset: base.byte } } : {}) } };
      const lines = [header, ...records].map((r) => `${JSON.stringify(r)}\n`);
      const path = writeAt(join(home, "sessions", "2026", "09", day, name), lines.join(""));
      const first = base?.ordinal ?? 0;
      return { path, size: Buffer.byteLength(lines.join("")), cutBefore: (index: number): Cut => ({ thread: id, ordinal: first + 1 + index, byte: Buffer.byteLength(lines.slice(0, index + 1).join("")) }) };
    };
    const texts = (path: string, budget = 1024 * 1024) =>
      parseCodexTranscript(codexHistoryTail(path, budget, home)).map((t) => t.parts.map((p) => p.kind === "text" ? p.text : "").join(""));
    return { rollout, texts };
  };
  const parent = "01a09a35-5c5f-7830-94f7-4a1854613531", thread = "01a0a337-19e8-7712-92f5-aa0883392afd";

  it("reads paginated rollouts through forks, backtracks, archives, and missing cuts", () => {
    const s1 = chainStore();
    const forked = s1.rollout("13", `rollout-2026-09-13T18-59-43-${parent}.jsonl`, parent, [message("user", "parent question"), message("assistant", "parent answer")]);
    const original = s1.rollout("15", `rollout-2026-09-15T12-58-12-${thread}.jsonl`, thread, [message("user", "첫 질문"), message("assistant", "첫 답"), message("user", "discarded"), message("assistant", "discarded answer")], forked.cutBefore(2));
    s1.rollout("24", `rollout-2026-09-24T09-00-00-${thread}_01a0cc00-0000-7000-8000-000000000000.jsonl`, thread, [message("user", "future")]);
    const seg1 = s1.rollout("23", `rollout-2026-09-23T10-46-43-${thread}_01a0cbf1-9b0e-7383-a345-80974b279c68.jsonl`, thread, [message("user", "다시 묻기"), message("assistant", "새 답")], original.cutBefore(2));
    expect(s1.texts(seg1.path)).toEqual(["parent question", "parent answer", "첫 질문", "첫 답", "다시 묻기", "새 답"]);
    expect(s1.texts(seg1.path, seg1.size + Buffer.byteLength(JSON.stringify(message("assistant", "첫 답"))) + 11)).toEqual(["첫 답", "다시 묻기", "새 답"]);

    const s2 = chainStore();
    const turns = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => [message("user", `${prefix}${i}? ${"x".repeat(200)}`), message("assistant", `${prefix}${i}.`)]).flat();
    const first = s2.rollout("15", `rollout-2026-09-15T12-00-00-${thread}.jsonl`, thread, turns("a", 6));
    const second = s2.rollout("20", `rollout-2026-09-20T12-00-00-${thread}_01a0c000-0000-7000-8000-000000000001.jsonl`, thread, turns("b", 2), first.cutBefore(8));
    const third = s2.rollout("21", `rollout-2026-09-21T12-00-00-${thread}_01a0c000-0000-7000-8000-000000000002.jsonl`, thread, turns("c", 1), first.cutBefore(4));
    const fourth = s2.rollout("22", `rollout-2026-09-22T12-00-00-${thread}_01a0c000-0000-7000-8000-000000000003.jsonl`, thread, turns("d", 1), second.cutBefore(2));
    expect(second.size).toBeGreaterThan(first.cutBefore(4).byte);
    const ans = (p: string) => s2.texts(p).filter((t) => t.endsWith("."));
    expect(ans(second.path)).toEqual(["a0.", "a1.", "a2.", "a3.", "b0.", "b1."]);
    expect(ans(third.path)).toEqual(["a0.", "a1.", "c0."]);
    expect(ans(fourth.path)).toEqual(["a0.", "a1.", "a2.", "a3.", "b0.", "d0."]);

    const s3 = chainStore();
    const earlier = s3.rollout("22", `rollout-2026-09-22T12-00-00-${thread}.jsonl`, thread, [message("user", "earlier question"), message("assistant", "earlier answer")]);
    const seg3 = s3.rollout("23", `rollout-2026-09-23T12-00-00-${thread}_01a0cbf1-9b0e-7383-a345-80974b279c68.jsonl`, thread, [message("user", "later question"), message("assistant", "later answer")], { thread, ordinal: 3, byte: earlier.size });
    forgetHistoryChains();
    expect(s3.texts(seg3.path)).toEqual(["earlier question", "earlier answer", "later question", "later answer"]);
    const archive = join(earlier.path, "..", "..", "..", "..", "..", "archived_sessions");
    mkdirSync(archive, { recursive: true });
    renameSync(earlier.path, join(archive, `rollout-2026-09-22T12-00-00-${thread}.jsonl`));
    expect(s3.texts(seg3.path)).toEqual(["later question", "later answer"]);

    const s4 = chainStore(), other = "01a0d000-0000-7000-8000-00000000000a";
    const pending = [message("user", "earlier question"), message("assistant", "earlier answer")];
    const byte = Buffer.byteLength([{ type: "session_meta", payload: { source: "cli", thread_source: "user" } }, ...pending].map((r) => `${JSON.stringify(r)}\n`).join(""));
    const seg4 = s4.rollout("23", `rollout-2026-09-23T12-00-00-${thread}.jsonl`, thread, [message("user", "later question"), message("assistant", "later answer")], { thread: other, ordinal: 3, byte });
    expect(s4.texts(seg4.path)).toEqual(["later question", "later answer"]);
    s4.rollout("22", `rollout-2026-09-22T12-00-00-${other}.jsonl`, other, pending);
    expect(s4.texts(seg4.path)).toEqual(["later question", "later answer"]);
    forgetHistoryChains();
    expect(s4.texts(seg4.path)).toEqual(["earlier question", "earlier answer", "later question", "later answer"]);
  });

  const answer = "The chat parser now reads native session records, removes internal context, and keeps assistant commentary inside the expandable work section.";
  const recordedScreen = "\r\n  >_ OpenAI Codex (v0.163.0)\r\n     /private/tmp/kiro2420-qa/proj\r\n\r\n\r\n› Write one paragraph of about 90 words about a ferryman named Oskar on the Elbe who counts swans at noon, with three\r\n  invented dates.\r\n\r\n\r\n• At noon, Oskar the ferryman rested his oars beside the Elbe and counted the swans as they drifted past: one, two,\r\n  then seven, whenever a ripple made him lose his place. He kept a little calendar in his coat, marked with three dates\r\n  nobody else had heard of: 31 Frostwake, 8 Swanrise, and 46 Lanternfall. Each was a day he swore the river had changed\r\n  its tune. When the last white neck slipped beneath the bridge, Oskar smiled, shut the calendar, and rowed toward the\r\n  far bank, carrying his strange year with him.\r\n\r\n  Worked for 4s • 7:05 PM                                                                                              \r\n\r\n\r\n\r\n› Ask Codex to do anything\r\n\r\n  GPT-6-Luna low · /private/tmp/kiro2420-qa/proj · Write Oskar’s Elbe paragraph\r\n  ← for agents · ? for shortcuts";
  const recordedAnswer = "At noon, Oskar the ferryman rested his oars beside the Elbe and counted the swans as they drifted past: one, two, then seven, whenever a ripple made him lose his place. He kept a little calendar in his coat, marked with three dates nobody else had heard of: 31 Frostwake, 8 Swanrise, and 46 Lanternfall. Each was a day he swore the river had changed its tune. When the last white neck slipped beneath the bridge, Oskar smiled, shut the calendar, and rowed toward the far bank, carrying his strange year with him.";

  it("matches substantial assistant answers, footers, and rendered file links without false positives", () => {
    const baseCands = [cand("correct", message("assistant", answer, "final_answer")), cand("newer-unrelated", message("assistant", "Another conversation"))];
    expect(matchCodexTranscript(`• ${answer.replaceAll(" ", "\n  ")}`, baseCands)).toBe("correct");
    expect(matchCodexTranscript("Different pane", baseCands)).toBeNull();
    expect(matchCodexTranscript(answer, [...baseCands, { ...baseCands[0]!, path: "ambiguous-copy" }])).toBeNull();
    expect(matchCodexTranscript("Done", [cand("short", message("assistant", "Done"))])).toBeNull();
    expect(matchCodexTranscript(answer, [cand("user", message("user", answer))])).toBeNull();
    expect(matchCodexTranscript(`${answer}\nOpenAI Codex (v1.0)\nNew session`, [cand("old", message("assistant", answer))])).toBeNull();

    const turn = (id: string, prompt: string, reply: string) => [
      event({ type: "item_completed", turn_id: id, item: { type: "UserMessage", content: [{ type: "text", text: prompt }] } }),
      message("assistant", reply, "final_answer"),
      event({ type: "task_complete", turn_id: id, last_agent_message: reply }),
    ];
    const prompt = "Write one paragraph of about 90 words about a ferryman named Oskar on the Elbe who counts swans at noon, with three invented dates.";
    const own = cand("own", ...turn("t1", prompt, recordedAnswer));
    const other = cand("other", message("assistant", "Another conversation's answer, long enough to be looked for on any screen that shows it."));
    const shownAs = (t: string) => `\u2022 ${t.replaceAll("\n", "\n  ")}`;
    const footer = "  Worked for 4s \u2022 7:05 PM";
    const idle = "\u203a Ask Codex to do anything\n\n  GPT-6-Luna low \u00b7 ~/proj\n  \u2190 for agents \u00b7 ? for shortcuts";
    const ultra = idle.replace("\u203a", "\u00bb").replace("low", "ultra");
    const done = (t: string, below = footer, composer = idle) => `\u203a ${prompt}\n\n${shownAs(t)}\n\n${below}\n\n${composer}`;
    const plainTwin = cand("plain-twin", ...turn("r2", prompt, recordedAnswer));
    const second = "A second answer of this pane, long enough to be looked for on any screen that shows it.";
    const twoTurns = `${done(recordedAnswer, footer, "")}\n\u203a Second prompt\n\n${shownAs(second)}\n\n${footer}\n\n${idle}`.replace("\n\n\n\u203a Second", "\n\n\u203a Second");
    const starred = "The ferryman kept every count in one ledger column he called base*value, beside the river's tide table.";
    const literal = `${recordedAnswer}\n\n${footer.trim()}`;

    expect(matchCodexTranscript(recordedScreen, [other, own])).toBe("own");
    for (const below of ["  Worked for <1s \u2022 11:19", "  Worked for 2m 14s \u2022 16:11", "  Worked for 0s", "  Worked for 4s \u2022 Oct 29 at 7:05 PM"]) {
      expect(matchCodexTranscript(done(recordedAnswer, below), [own])).toBe("own");
    }
    expect(matchCodexTranscript(done(recordedAnswer, footer, "\u203a\n  GPT-6-Luna low \u00b7 ~/proj"), [own])).toBe("own");
    expect(matchCodexTranscript(done(recordedAnswer, footer, ultra), [own])).toBe("own");
    expect(matchCodexTranscript(done(recordedAnswer, footer, ultra.replace("Ask Codex to do anything", "Another conversation's answer, long enough to be looked for on any screen that shows it.")), [other])).toBeNull();
    expect(matchCodexTranscript(recordedScreen, [own], new Set(), new Map(), false, new Set(["another-own"]))).toBeNull();
    expect(matchCodexTranscript(recordedScreen, [own], new Set(), new Map(), false, new Set(["own"]))).toBe("own");
    for (const cands of [
      [own, cand("twin", ...turn("t2", prompt, recordedAnswer))],
      [cand("elsewhere", ...turn("t9", "Something else entirely", recordedAnswer))],
      [cand("moved-on", ...turn("t3", prompt, recordedAnswer), ...turn("t4", "A later question", "A later answer, long enough to be looked for on a screen."))],
      [cand("unfinished", message("assistant", recordedAnswer))],
      [cand("unasked", message("assistant", recordedAnswer), event({ type: "task_complete", turn_id: "u", last_agent_message: recordedAnswer }))],
      [cand("own-bold", ...turn("r1", prompt, recordedAnswer.replace("31 Frostwake", "**31 Frostwake**"))), plainTwin],
      [cand("own-code", ...turn("r3", prompt, recordedAnswer.replace("31 Frostwake", "`31 Frostwake`"))), plainTwin],
      [cand("own-cut", message("assistant", recordedAnswer), event({ type: "task_complete", turn_id: "r4", last_agent_message: recordedAnswer })), plainTwin],
      [cand("own-steered", event({ type: "item_completed", turn_id: "r5", item: { type: "UserMessage", content: [{ type: "text", text: "First thought." }] } }), ...turn("r5", prompt, recordedAnswer)), plainTwin],
      [cand("spaced-prompt", ...turn("s1", prompt.replace("the Elbe", "theElbe"), recordedAnswer))],
      [cand("spaced-answer", ...turn("s2", prompt, recordedAnswer.replace("the Elbe", "theElbe")))],
    ]) expect(matchCodexTranscript(recordedScreen, cands)).toBeNull();
    expect(matchCodexTranscript(done(recordedAnswer.replace("46 Lanternfall", "462 Lanternfall")), [cand("squared", ...turn("r6", prompt, recordedAnswer.replace("46 Lanternfall", "46\u00b2 Lanternfall")))])).toBeNull();
    expect(matchCodexTranscript(twoTurns, [cand("crossed", ...turn("x", prompt, second))])).toBeNull();
    expect(matchCodexTranscript(twoTurns, [cand("own2", ...turn("y", "Second prompt", second))])).toBe("own2");
    expect(matchCodexTranscript(done(starred.replace("*", "")), [cand("starred", ...turn("u3", prompt, starred))])).toBeNull();
    expect(matchCodexTranscript(done(starred), [cand("starred", ...turn("u3", prompt, starred))])).toBe("starred");
    expect(matchCodexTranscript(done(recordedAnswer), [own, cand("ends-in-it", message("assistant", literal))])).toBe("ends-in-it");
    expect(matchCodexTranscript(done(recordedAnswer), [own, cand("ends-in-it", ...turn("t5", prompt, literal))])).toBe("ends-in-it");
    expect(matchCodexTranscript(done(recordedAnswer), [own, cand("recorded-only", event({ type: "item_completed", turn_id: "t6", item: { type: "UserMessage", content: [{ type: "text", text: prompt }] } }), event({ type: "task_complete", turn_id: "t6", last_agent_message: literal }))])).toBeNull();
    expect(matchCodexTranscript(done(recordedAnswer), [cand("folded-prompt", ...turn("n1", prompt.replace("Oskar", "\uff2fskar"), recordedAnswer))])).toBeNull();
    expect(matchCodexTranscript(done(recordedAnswer), [cand("folded-answer", ...turn("n2", prompt, recordedAnswer.replace("swans", "swan\u017f")))])).toBeNull();
    for (const shown of [
      done(recordedAnswer, footer, `\u203a Next question\n\n\u2022 Working (3s \u2022 esc to interrupt)\n\n${idle}`),
      done(recordedAnswer, footer, "\u203a Ask Codex to do anything\n  Working (3s \u2022 esc to interrupt)"),
      done(recordedAnswer, footer, "\u203a Next question\n\n  GPT-6-Luna low \u00b7 ~/proj"),
      done(recordedAnswer, footer, "\u203a Ask Codex to do anything"),
      `${done(recordedAnswer)}\n\nToken usage so far: total=10,360\nuser@host proj % codex`,
      `${done(recordedAnswer)}\n\n  >_ OpenAI Codex (v0.163.0)\n\n${idle}`,
      done(recordedAnswer, "  Worked for 4s \u2022 31:05 PM"),
      done(recordedAnswer, "  Worked for 4s \u2022 this is part of the answer"),
      done(recordedAnswer, "  Worked for 4s \u2022\n  7:05 PM"),
      `\u203a ${prompt}\n\n${shownAs(recordedAnswer)}\n${footer}\n\n${idle}`,
      `\u203a ${prompt}\n\n${shownAs(recordedAnswer)}\n\n${footer}\n  and more of the answer\n\n${idle}`,
    ]) expect(matchCodexTranscript(shown, [own])).toBeNull();

    const linkedCands = [cand("linked", message("assistant", `${answer} [The report](/home/user/repo/output/test/REPORT.md)`, "final_answer"))];
    expect(matchCodexTranscript(`• ${answer} The report (output/test/REPORT.md)`, linkedCands)).toBe("linked");
    expect(matchCodexTranscript(`• See the report (REPORT.md) for the numbers. ${answer}`, [cand("middle", message("assistant", `See [the report](/home/user/repo/REPORT.md) for the numbers. ${answer}`))])).toBe("middle");
    expect(matchCodexTranscript("• The report (output/test/REPORT.md)", linkedCands)).toBeNull();
    for (const target of ["/home/user/My Project/Daily notes/report.md", "C:/Users/User/My Project/report.md", "C:\\Users\\User\\My Project\\report.md", "</home/user/My Project/Daily notes/report.md>", "<C:/Users/User/My Project/report.md>", "<C:\\Users\\User\\My Project\\report.md>"]) {
      const c = [cand("own", message("assistant", `${answer} [Daily report](${target})`, "final_answer"))];
      const screen = `• ${answer} Daily report (Daily notes/report.md)`;
      expect(matchCodexTranscript(screen, c)).toBe("own");
      expect(matchCodexTranscript(screen, [...c, { ...c[0]!, path: "copy" }])).toBeNull();
      expect(matchCodexTranscript("• Daily report (Daily notes/report.md)", c)).toBeNull();
    }
    const filename = "report (old) with detailed quarterly analysis and supporting documentation for project milestones.md";
    const parenCands = [cand("own", message("assistant", `${answer} [Daily report](</home/user/My Project/${filename}>)`, "final_answer"))];
    expect(matchCodexTranscript(`• Daily report (${filename})`, parenCands)).toBeNull();
    expect(matchCodexTranscript(`• ${answer} Daily report (${filename})`, parenCands)).toBe("own");
    for (const newline of ["\n", "\r", "\r\n"]) {
      for (const target of [`/home/user/My Project${newline}Daily notes/report.md`, `</home/user/My Project${newline}Daily notes/report (old).md>`]) {
        const lit = `${answer} [Daily report](${target})`, c = [cand("own", message("assistant", lit, "final_answer"))];
        expect(matchCodexTranscript(`• ${answer} Daily report`, c)).toBeNull();
        expect(matchCodexTranscript(`• ${lit.replace(/\r?\n/g, "\n  ")}`, c)).toBe("own");
      }
    }
    for (const target of ["/home/user/My Project/Daily notes/report.md", "</home/user/My Project/Daily notes/report.md>", "</home/user/My Project/Daily notes/report (old).md)"]) {
      const lit = `${answer} [Daily report](${target}`, c = [cand("own", message("assistant", lit, "final_answer"))];
      expect(matchCodexTranscript(`• ${answer} Daily report`, c)).toBeNull();
      expect(matchCodexTranscript(`• ${lit}`, c)).toBe("own");
    }
  });

  const short = [
    "세 사진을 확인하고 한 장으로 합칠게요. 이미지 편집을 위해 imagegen 스킬을 사용할게요.",
    "세 화면이 모두 보이도록, 올려주신 순서대로 가로로 나란히 배치할게요.",
    "imagegen으로 세 사진을 올려주신 순서대로 가로로 합쳤어요.\n\n[합친 이미지 다운로드](/home/user/repo/.ovis/combined-20261002.png)",
  ];
  const shortRollout = jsonl(message("user", "이거 세개 사진 합처서 하나의 이미지로 만들어줘."), message("assistant", short[0]!, "commentary"), message("assistant", short[1]!, "commentary"), message("assistant", short[2]!, "final_answer"));
  const shortScreen = [
    "› 이거 세개 사진 합처서 하나의 이미지로 만들어줘.",
    "• 세 사진을 확인하고 한 장으로 합칠게요. 이미지 편집을 위해 imagegen\n  스킬을 사용할게요.",
    "• 세 화면이 모두 보이도록, 올려주신 순서대로 가로로 나란히 배치할게요.",
    "• imagegen으로 세 사진을 올려주신 순서대로 가로로 합쳤어요.\n\n  합친 이미지 다운로드 (.herdr-web-ui/combined-20261002.png)",
  ];
  const asked = "Work through the fixture task";
  const answered = (...texts: string[]) => jsonl(message("user", asked), ...texts.map((t) => message("assistant", t)));
  const bullets = (...texts: string[]) => [`› ${asked}`, ...texts.map((t) => `• ${t}`)].join("\n");
  const looked = "I'll look at the file and run the tests.", changed = "I'll make the change and verify the result.";
  const migrated = "The migration script now rewrites every legacy record in place.", inspect = "I'll inspect the file and run the tests.";

  it("matches short-answer sessions by newest answers, handling failed turns, forks, links, prompts and cuts", () => {
    const failedTurn = jsonl(message("user", "Retry"), event({ type: "task_complete", turn_id: "t", last_agent_message: null, error: { message: "You've hit your usage limit." } }));
    const otherLong = cand("other", message("assistant", answer, "final_answer"));
    expect(matchShortCodexAnswers([...shortScreen, "› Retry", "■ You've hit your usage limit.", "› Retry", "■ You've hit your usage limit."].join("\n\n"), [{ path: "short", text: `${shortRollout}\n${failedTurn}\n${failedTurn}` }, otherLong])).toBe("short");

    const shortCands = [{ path: "short", text: shortRollout }, otherLong];
    expect(matchCodexTranscript(shortScreen.join("\n\n"), shortCands)).toBeNull();
    expect(matchShortCodexAnswers(shortScreen.join("\n\n"), shortCands)).toBe("short");
    expect(matchShortCodexAnswers(shortScreen.slice(0, 3).join("\n\n"), shortCands)).toBe("short");
    for (const s of [shortScreen[2]!, [shortScreen[3], shortScreen[2], shortScreen[1]].join("\n\n"), shortScreen.slice(0, 2).join("\n\n")]) expect(matchShortCodexAnswers(s, shortCands)).toBeNull();

    const shared = [{ path: "one", text: shortRollout }, cand("two", message("user", "다시 해줘"), ...short.map((t) => message("assistant", t)))];
    expect(matchShortCodexAnswers(shortScreen.join("\n\n"), shared)).toBeNull();
    expect(matchShortCodexAnswers(`${shortScreen.join("\n\n")}\nOpenAI Codex (v1.0)\nNew session`, [shared[0]!])).toBeNull();

    const fixes = Array.from({ length: 8 }, (_, i) => `Fixed test ${i}.`);
    const forkCands = [{ path: "parent", text: answered(looked, changed) }, { path: "fork", text: answered(looked, changed, ...fixes) }];
    expect(matchCodexTranscript(bullets(looked, changed, ...fixes), forkCands)).toBeNull();
    expect(matchShortCodexAnswers(bullets(looked, changed, ...fixes), forkCands)).toBeNull();

    const linkOnlyCands = [{ path: "linked", text: answered("[Open the project report](/other/0.md)\n[Download the updated image](/other/1.md)\n[Review the verification results](/other/2.md)") }];
    const linkOnlyScreen = "• Open the project report (my/0.md)\n  Download the updated image (my/1.md)\n  Review the verification results (my/2.md)";
    expect(matchCodexTranscript(linkOnlyScreen, linkOnlyCands)).toBeNull();
    expect(matchShortCodexAnswers(linkOnlyScreen, linkOnlyCands)).toBeNull();
    expect(matchCodexTranscript(bullets(looked, changed, answer), [{ path: "real", text: answered(looked, changed, answer) }, { path: "unrelated", text: answered(looked, changed) }])).toBe("real");

    const readShort = (...texts: string[]) => matchShortCodexAnswers(bullets(...texts), [{ path: "short", text: answered(...texts) }]);
    expect(readShort("The build finished without errors.", "All checks on the feature branch pass now.")).toBeNull();
    expect(readShort("The build finished without errors.", "All checks on the feature branch pass again.")).toBe("short");
    expect(readShort("Updated the docs", migrated)).toBeNull();
    expect(readShort("Updated the README", migrated)).toBe("short");
    expect(readShort("The tests have passed.", "Tests passed. The tests have passed.", "Ha, the tests passed; these have passed.")).toBeNull();

    expect(matchShortCodexAnswers(bullets(`Sure. ${inspect}`, `Sure. ${changed}`, "Done.", "Done."), [{ path: "wrong", text: answered(inspect, changed) }, { path: "real", text: answered(`Sure. ${inspect}`, `Sure. ${changed}`, "Done.", "Done.") }])).toBeNull();

    const later = Array.from({ length: 51 }, () => [message("user", "continue"), message("assistant", "Done.")]).flat();
    const parentCand = { path: "parent", text: answered(inspect, changed) };
    expect(matchShortCodexAnswers([bullets(inspect, changed), ...Array.from({ length: 51 }, () => "› continue\n• Done.")].join("\n"), [parentCand, cand("fork", message("assistant", inspect), message("assistant", changed), ...later)])).toBeNull();
    expect(matchShortCodexAnswers(bullets(inspect, changed), [parentCand, { path: "fork", text: answered("Done."), cut: true }])).toBeNull();
    expect(matchShortCodexAnswers(bullets(inspect, changed), [parentCand, { path: "fork", text: answered("Done.") }])).toBe("parent");

    const linked = ["The [build results](reports/build-results.md) are ready for review.", "All [feature branch checks](reports/check-results.md) passed the verification."];
    expect(matchShortCodexAnswers("› The build results?\n• are ready for review.\n› All feature branch checks?\n• passed the verification.\n› next\n• Done.\n› next\n• Done.", [{ path: "linked", text: answered(...linked) }, { path: "own", text: answered("are ready for review.", "passed the verification.", "Done.", "Done.") }])).toBeNull();
    expect(matchShortCodexAnswers("• The build results (reports/build-results.md) are ready for review.\n• All feature branch checks (reports/check-results.md) passed the verification.", [{ path: "linked", text: answered(...linked) }])).toBeNull();
    const report = ["The build finished without errors this time.", "All checks on the feature branch pass again.", "Here is [the image](out/merged.png)."];
    expect(matchShortCodexAnswers(bullets(report[0]!, report[1]!, "Here is the image (out/merged.png)."), [{ path: "report", text: answered(...report) }])).toBe("report");

    const live = ["The [build results](/repo/reports/build.md) are ready for review.", "All [feature checks](/repo/reports/check.md) passed verification."];
    const older = ["The build results (reports/build.md) are ready for review.", "All feature checks (reports/check.md) passed verification."];
    const olderScreen = bullets(...older), olderCand = { path: "older", text: answered(...older) };
    expect(matchShortCodexAnswers(olderScreen, [olderCand])).toBe("older");
    expect(matchShortCodexAnswers(olderScreen, [olderCand, { path: "live", text: answered(...live) }])).toBeNull();
    const terse = ["[Build](/repo/reports/feature-branch-build-results.md)", "[Checks](/repo/reports/feature-branch-check-results.md)"];
    const shownTerse = ["Build (reports/feature-branch-build-results.md)", "Checks (reports/feature-branch-check-results.md)"];
    expect(matchShortCodexAnswers(bullets(...shownTerse), [{ path: "older", text: answered(...shownTerse) }, { path: "live", text: answered(...terse) }])).toBeNull();
    expect(matchShortCodexAnswers(olderScreen, [olderCand, { path: "live", text: answered(...live, ...Array.from({ length: 220 }, () => "Done.")) }])).toBeNull();
    expect(matchShortCodexAnswers(olderScreen, [olderCand, { path: "else", text: answered("See [the notes](docs/notes.md) for the migration plan.") }])).toBe("older");

    const texts = ["The build finished without errors this time.", "All checks on the feature branch pass again."];
    const only = { path: "only", text: answered(...texts) };
    expect(matchShortCodexAnswers(bullets(...texts), [only])).toBe("only");
    expect(matchShortCodexAnswers(texts.map((t) => `• ${t}`).join("\n"), [only])).toBeNull();
    expect(matchShortCodexAnswers(`  ↳ ${asked}\n${texts.map((t) => `• ${t}`).join("\n")}`, [only])).toBeNull();
    expect(matchShortCodexAnswers(bullets(...texts), [only])).toBe("only");
    expect(matchShortCodexAnswers(bullets(...texts), [{ ...only, cut: true }])).toBeNull();
    expect(matchShortCodexAnswers(bullets(...texts), [only, { path: "other", text: answered("Done."), cut: true }])).toBeNull();

    const replies = ["The condition evaluates to true in this example.", "All checks on the feature branch pass again."];
    const rollout = (prompt: string) => jsonl(message("user", prompt), ...replies.map((t) => message("assistant", t)));
    const pScreen = (...p: string[]) => [`› ${p[0]}`, ...p.slice(1).map((l) => `  ${l}`), ...replies.map((t) => `• ${t}`)].join("\n");
    for (const [said, shown] of [["Check whether a < b for these inputs", "Check whether a > b for these inputs"], ["Check the branch named feature-one", "Check the branch named feature_one"]] as const) {
      expect(matchShortCodexAnswers(pScreen(shown), [{ path: "peer", text: rollout(said) }])).toBeNull();
      expect(matchShortCodexAnswers(pScreen(said), [{ path: "peer", text: rollout(said) }])).toBe("peer");
    }
    expect(matchShortCodexAnswers(pScreen("Check the branch named feature-one, then compare", "a < b against the release branch"), [{ path: "own", text: rollout("Check the branch named feature-one, then compare a < b against the release branch") }])).toBe("own");

    const first = ["The build finished without errors.", "All checks on the feature branch pass again."], second = ["Updated the README", migrated];
    const disjoint = [{ path: "first", text: answered(...first) }, { path: "second", text: answered(...second) }];
    expect(matchShortCodexAnswers(bullets(first[0]!, second[0]!, first[1]!, second[1]!), disjoint)).toBeNull();
    expect(matchShortCodexAnswers(bullets(second[0]!, second[1]!), disjoint)).toBe("second");
  });

  it.each([
    ["many unclosed links", 32, (v: boolean) => answered(...Array.from({ length: 5 }, () => v ? "](".repeat(4000) : `](${"a".repeat(7997)})`)), 10],
    ["many links in a large answer", 8, (v: boolean) => answered(v ? "[abcdefghijklmnop](/a)".repeat(40_000) : `${"[abcdefghijklmnop] /a)".repeat(39_999)}[abcdefghijklmnop](/a)`), 20],
  ] as const)("reads short answers in bounded time with %s", (_label, count, makeText, maxRatio) => {
    const screen = Array.from({ length: 400 }, () => "q".repeat(120)).join("\n");
    const { result, ratio } = cpuRatio((subject: boolean) => {
      const text = makeText(subject);
      const candidates = Array.from({ length: count }, (_, i) => ({ path: `cand-${i}`, text }));
      return () => matchShortCodexAnswers(screen, candidates);
    }, false, true);
    expect(result).toBeNull();
    expect(ratio).toBeLessThan(maxRatio);
  }, 30_000);
});

describe("Codex submitted first exchange", () => {
  const started = Date.parse("2026-10-03T00:00:00Z");
  const prompt = "Check fixture", answer = "The fixture is ready for inspection.";
  const screen = `OpenAI Codex (v1.0)\n\n› ${prompt}\n\n• ${answer}\n\n› `;
  const row = (path = "new", createdAtMs = started, firstUserMessage = prompt, reply = answer) => ({
    path, createdAtMs, firstUserMessage, text: jsonl(message("user", firstUserMessage), message("assistant", reply, "final_answer")),
  });

  it("matches valid first exchanges including wrapping, Ultra composer, greetings, tiny replies, footers and notices", () => {
    expect(matchCodexFirstExchange(screen, [row()], started)).toBe("new");
    expect(matchCodexFirstExchange(screen.replace(prompt, "Check\n  fixture"), [row()], started)).toBe("new");
    expect(matchCodexFirstExchange(screen, [row(), row("old", started - 60_000, "Other fixture", "Different answer")], started)).toBe("new");
    const ultra = screen.replace(/\u203a $/, "\u00bb Ask Codex to do anything\n\n  GPT-6-Sol ultra \u00b7 ~/proj\n  \u2190 for agents \u00b7 ? for shortcuts");
    expect(matchCodexFirstExchange(ultra, [row()], started)).toBe("new");
    expect(matchCodexFirstExchange(ultra.replace("Ask Codex to do anything", "a draft"), [row()], started)).toBe("new");

    const greeting = screen.replace(prompt, "hello"), own = row("new", started, "hello");
    expect(matchCodexFirstExchange(greeting, [own], started)).toBe("new");
    expect(matchCodexFirstExchange(greeting, [own, row("old", started - 60_000, "hello")], started)).toBeNull();
    expect(matchCodexFirstExchange(greeting.replace("hello", " "), [{ ...own, firstUserMessage: " " }], started)).toBeNull();

    for (const reply of ["42", "Ready", "Y"]) expect(matchCodexFirstExchange(screen.replace(answer, reply), [row("new", started, prompt, reply)], started)).toBe("new");
    expect(matchCodexFirstExchange(screen.replace(answer, ""), [row("new", started, prompt, "")], started)).toBeNull();
    expect(matchCodexFirstExchange(screen.replace(answer, "42"), [row("new", started, prompt, "42"), row("old", started - 1, prompt, "42")], started)).toBeNull();

    for (const footer of ["Worked for <1s • 11:19", "Worked for 1s • 11:11 AM", "Worked for 2m 14s • 16:11", "Worked for 0s"]) {
      const completed = screen.replace(answer, `${answer}\n\n  ${footer}`);
      expect(matchCodexFirstExchange(completed, [row()], started)).toBe("new");
      expect(matchCodexFirstExchange(completed, [row(), row("old", started - 1)], started)).toBeNull();
    }
    for (const notice of ["Model changed to gpt-5", "Unrecognized command '/wat'", "Working directory changed to /tmp"]) {
      expect(matchCodexFirstExchange(screen.replace(`› ${prompt}`, `• ${notice}\n\n› ${prompt}`), [row()], started)).toBe("new");
    }
  });

  it("rejects mismatched punctuation, bad structure, competing evidence, bad timestamps and unknown footers", () => {
    for (const shown of [
      screen.replace(prompt, "Check-fixture"), screen.replace(prompt, "Check fixture again"),
      screen.replace(answer, "The fixture is ready"), screen.replace(answer, "Ready"),
      `OpenAI Codex (v1.0)\n› ${prompt}`, screen.replace(`› ${prompt}`, `    › ${prompt}`),
      screen.replace(`› ${prompt}`, `• Earlier output\n› ${prompt}`), screen.replace(`› ${prompt}`, `› Earlier prompt\n• Earlier reply\n› ${prompt}`),
      screen.slice(screen.indexOf("›")), `${screen}\nOpenAI Codex (v1.0)\n› Other fixture`,
    ]) expect(matchCodexFirstExchange(shown, [row()], started)).toBeNull();

    const old = { ...row("old", started - 60_000, "Original request", "Original reply"), text: jsonl(message("user", "Original request"), message("assistant", "Original reply"), message("user", prompt), message("assistant", answer)) };
    for (const rows of [[row(), old], [old], [row(), row("old", started - 60_000, prompt, `${answer} More details.`)], [row(), row("other")]]) expect(matchCodexFirstExchange(screen, rows, started)).toBeNull();
    for (const time of [started - 1, Infinity, NaN]) expect(matchCodexFirstExchange(screen, [row("new", time)], started)).toBeNull();
    for (const time of [Infinity, NaN]) expect(matchCodexFirstExchange(screen, [row()], time)).toBeNull();
    expect(matchCodexFirstExchange(screen, [{ ...row(), firstUserMessage: "" }], started)).toBeNull();

    for (const suffix of ["Worked for a while on this.", "Worked for 1s • unknown time", "Worked for 1s • 11:11 AM\nMore answer text", "Worked for 1s • Oct 29 at 7:05 PM"]) {
      expect(matchCodexFirstExchange(screen.replace(answer, `${answer}\n\n${suffix}`), [row()], started)).toBeNull();
    }
    const literalFooter = "Worked for 1s • 11:11 AM";
    expect(matchCodexFirstExchange(screen.replace(answer, literalFooter), [row("new", started, prompt, literalFooter)], started)).toBe("new");
    const literal = `${answer}\n\n${literalFooter}`, completed = screen.replace(answer, literal);
    expect(matchCodexFirstExchange(completed, [row(), row("old", started - 1, prompt, literal)], started)).toBeNull();
    expect(matchCodexFirstExchange(completed, [row("new", started, prompt, literal)], started)).toBe("new");
    expect(matchCodexFirstExchange(completed, [row("new", started, prompt, literal), row("old", started - 1)], started)).toBeNull();
  });
});

describe("Codex tool calls, call ids, state and incremental parsing", () => {
  const plan = (id: string) => fnCall(id, "update_plan", { plan: [{ step: "Read", status: "completed" }] });

  it("detects failed tool outputs and summarizes apply_patch by its files", () => {
    for (const [output, failed] of [
      ["Chunk ID: 1\nWall time: 0.0 seconds\nProcess exited with code 1\nOutput:\n", true],
      ["Process exited with code 0\nOutput:\nok", false],
      ['{"output":"boom","metadata":{"exit_code":2}}', true],
      ["Script failed\nError: x", true],
      ["apply_patch verification failed: Failed to find expected lines in /x", true],
      ["Script completed\nProcess exited with code 1", false],
      ['{"accepted":true}', false],
    ] as const) expect(codexCallFailed(output)).toBe(failed);

    const patch = "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** End Patch\n";
    const tools = toolsOf(jsonl(customCall("p", "apply_patch", patch), customOut("p", "Success. Updated the following files:\nM src/a.ts"), fnCall("c", "exec_command", { cmd: "false" }), fnOut("c", "Process exited with code 1\nOutput:\n")));
    expect(tools.map((t) => [t.summary, t.error === true])).toEqual([["src/a.ts", false], ["false", true]]);
  });

  it("tracks call_id and pending/completed state across function calls, custom tools, duplicates and incremental polls", () => {
    expect(toolsOf(jsonl(message("user", "Plan"), plan("call_a"), fnOut("call_other", "Plan updated")))).toMatchObject([{ call_id: "call_a", state: "pending", output: "" }]);
    for (const output of ["Plan updated", "", "Error: plan update failed", "Process exited with code 1\nOutput:\n"]) {
      const [part] = toolsOf(jsonl(message("user", "Plan"), plan("call_a"), fnOut("call_a", output)));
      expect(part).toMatchObject({ call_id: "call_a" });
      expect(part && "state" in part).toBe(false);
    }
    for (const output of ["applied", "", "apply_patch verification failed: Failed to find expected lines"]) {
      const [part] = toolsOf(jsonl(customCall("call_p", "apply_patch", "*** Begin Patch\n*** End Patch"), customOut("call_p", output)));
      expect(part).toMatchObject({ call_id: "call_p" });
      expect(part && "state" in part).toBe(false);
    }
    const parts = toolsOf(jsonl(message("user", "Plan"), plan("call_a"), fnOut("call_a", "Plan updated"), plan("call_b"), fnOut("call_b", "Plan updated")));
    expect(parts.map((p) => p.kind === "tool" && p.call_id)).toEqual(["call_a", "call_b"]);
    expect(parts[0]?.kind === "tool" && parts[1]?.kind === "tool" && [parts[0].input === parts[1].input, parts[0].output === parts[1].output]).toEqual([true, true]);

    const parser = createCodexTranscriptParser();
    const first = jsonl(message("user", "Plan"), plan("call_a"), plan("call_b"));
    parser.write(first);
    const pending = parser.snapshot();
    const ids = (turns: ReturnType<typeof parseCodexTranscript>) => turns.flatMap((t) => t.parts).flatMap((p) => p.kind === "tool" ? [[p.call_id, p.state ?? "omitted"]] : []);
    expect(ids(pending)).toEqual([["call_a", "pending"], ["call_b", "pending"]]);
    const second = jsonl(fnOut("call_a", ""));
    expect(ids(parser.snapshot(second))).toEqual([["call_a", "omitted"], ["call_b", "pending"]]);
    parser.write(second);
    expect(ids(parser.snapshot())).toEqual([["call_a", "omitted"], ["call_b", "pending"]]);
    expect(parser.snapshot()).toEqual(parseCodexTranscript(`${first}\n${second}`));
    expect(ids(pending)).toEqual([["call_a", "pending"], ["call_b", "pending"]]);
    const long = toolsOf(jsonl(plan("call_c"), fnOut("call_c", "x".repeat(5000))))[0];
    expect(long).toMatchObject({ call_id: "call_c", output_ref: "call_c", output_size: 5000 });
    expect(long && "state" in long).toBe(false);
  });

  it("pairs citations, duplicates and tool results across incremental writes without mutating earlier snapshots", () => {
    const p1 = createCodexTranscriptParser();
    const text = "Match `<oai-mem-citation>` literally.\nThe answer continues.";
    p1.write(jsonl(event({ type: "agent_message", message: text })));
    const earlier = p1.snapshot();
    const response = jsonl(message("assistant", `${text}\n<oai-mem-citation>internal metadata</oai-mem-citation>`, "final_answer"));
    const expected: ReturnType<typeof parseCodexTranscript> = [{ role: "assistant", ts, end_ts: ts, parts: [{ kind: "text", text, phase: "final_answer" }] }];
    expect(p1.snapshot(response)).toEqual(expected);
    expect(earlier[0]?.parts).toEqual([{ kind: "text", text }]);
    expect(p1.snapshot()).toEqual(earlier);
    p1.write(response);
    expect(p1.snapshot()).toEqual(expected);

    const p2 = createCodexTranscriptParser();
    const first = jsonl(event({ type: "task_started" }), message("user", "Inspect"), fnCall("long", "exec_command", { cmd: "pwd" }));
    p2.write(first);
    const previous = p2.snapshot(), previousJSON = JSON.stringify(previous);
    const second = jsonl(fnOut("long", "done"), event({ type: "agent_message", message: "Finished" }));
    p2.write(second);
    const final = jsonl(message("assistant", "Finished", "final_answer"), event({ type: "task_complete" }));
    expect(p2.snapshot(final)).toEqual(parseCodexTranscript(`${first}\n${second}\n${final}`));
    expect(JSON.stringify(previous)).toBe(previousJSON);
    expect(p2.snapshot()).toEqual(parseCodexTranscript(`${first}\n${second}`));
    p2.write(final);
    expect(p2.snapshot()).toEqual(parseCodexTranscript(`${first}\n${second}\n${final}`));
    expect(p2.snapshot().at(-1)?.parts.at(-1)).toMatchObject({ phase: "final_answer", text: "Finished" });
  });
});

describe("Codex's store, read whether or not a Codex holds it (#2444)", () => {
  const made = (home: string) => {
    const writer = new Database(join(home, "state_5.sqlite"));
    writer.exec("PRAGMA journal_mode = WAL; CREATE TABLE threads (id TEXT, note TEXT); INSERT INTO threads (id) VALUES ('t1');");
    return writer;
  };
  const withOpened = (home: string, fn: (opened: ReturnType<typeof openCodexStore>) => void) => {
    const opened = openCodexStore(home);
    try { fn(opened); } finally { opened.db.close(); }
  };

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("reads a WAL-mode store left with no -wal or -shm, making nothing beside it", () => {
    const home = temps.make("ovis-codex-store-");
    made(home).close();
    expect(readdirSync(home)).toEqual(["state_5.sqlite"]);
    chmodSync(home, 0o555);
    try {
      expect(() => new Database(join(home, "state_5.sqlite"), { readonly: true, create: false }).query("SELECT id FROM threads").all()).toThrow();
      withOpened(home, ({ db, immutable, settled }) => {
        expect(immutable).toBe(true);
        expect(db.query("SELECT id FROM threads").all()).toEqual([{ id: "t1" }]);
        expect(settled).not.toThrow();
      });
      expect(readdirSync(home)).toEqual(["state_5.sqlite"]);
    } finally { chmodSync(home, 0o755); }
  });

  it("refuses what it read once a Codex wrote the store (open or checkpointed-and-closed)", () => {
    for (const checkpoint of [false, true]) {
      const home = temps.make("ovis-codex-store-");
      made(home).close();
      withOpened(home, (opened) => {
        expect(opened.db.query("SELECT id FROM threads").all()).toEqual([{ id: "t1" }]);
        const writer = new Database(join(home, "state_5.sqlite"));
        try {
          if (checkpoint) {
            writer.query("INSERT INTO threads VALUES ('t2', ?)").run("x".repeat(64 * 1024));
            writer.exec("PRAGMA wal_checkpoint(TRUNCATE);");
            writer.close();
            expect(readdirSync(home)).toEqual(["state_5.sqlite"]);
          } else {
            writer.exec("INSERT INTO threads (id) VALUES ('t2')");
          }
          expect(opened.settled).toThrow(CodexStoreChanged);
        } finally { if (!checkpoint) writer.close(); }
      });
    }
  });

  it.each([false, true])("reads an open store with uncheckpointed rows (symlinked=%p)", (linked) => {
    if (linked && process.platform === "win32") return;
    const home = temps.make("ovis-codex-store-"), target = linked ? temps.make("ovis-codex-store-target-") : home;
    const writer = made(target);
    try {
      if (linked) symlinkSync(join(target, "state_5.sqlite"), join(home, "state_5.sqlite"));
      writer.exec("PRAGMA wal_autocheckpoint = 0; INSERT INTO threads (id) VALUES ('t2');");
      if (linked) expect(readdirSync(home)).toEqual(["state_5.sqlite"]);
      withOpened(home, ({ db, immutable, settled }) => {
        expect(immutable).toBe(false);
        expect(db.query("SELECT id FROM threads ORDER BY id").all()).toEqual([{ id: "t1" }, { id: "t2" }]);
        expect(settled).not.toThrow();
      });
    } finally { writer.close(); }
  });

  it.skipIf(process.platform === "win32")("refuses what it read once the link to the store was pointed at another store", () => {
    const home = temps.make("ovis-codex-store-"), first = temps.make("ovis-codex-store-a-"), second = temps.make("ovis-codex-store-b-");
    made(first).close();
    made(second).close();
    const link = join(home, "state_5.sqlite");
    symlinkSync(join(first, "state_5.sqlite"), link);
    withOpened(home, (opened) => {
      expect(opened.db.query("SELECT id FROM threads").all()).toEqual([{ id: "t1" }]);
      rmSync(link);
      symlinkSync(join(second, "state_5.sqlite"), link);
      expect(opened.settled).toThrow(CodexStoreChanged);
    });
  });
});

const shortTurn = (turn: string, prompt: string, answer: string): string => jsonl(
  event({ type: "item_completed", turn_id: turn, item: { type: "UserMessage", content: [{ type: "input_text", text: prompt }] } }),
  event({ type: "task_complete", turn_id: turn, last_agent_message: answer }),
);
const codexTurnScreen = (asked: string | null, body: readonly string[], options: { footer?: string; hint?: string; title?: string } = {}): string => [
  ...(asked === null ? [] : ["  >_ OpenAI Codex (v0.164.0)", "     /tmp/proj", "", `› ${asked}`, ""]),
  ...body, "", options.footer ?? "  Worked for 12s • 7:05 PM", "", "", "",
  "› Ask Codex to do anything", "",
  `  GPT-6-Luna low · /tmp/proj · ${options.title ?? "Write a script"}`,
  `  ${options.hint ?? "← for agents · ? for shortcuts"}`,
].join("\n");
const shortAnswerScreen = (prompt: string, answer: string, options: { hook?: boolean; hint?: string } = {}): string =>
  codexTurnScreen(prompt, ["", `• ${answer}`, ...(options.hook ? ["", "  ↳ Hook · Stop completed", "  ran the project's stop-check"] : [])], { footer: "  Worked for 1s • 7:05 PM", title: "Reply with one word", hint: options.hint });
const finishedOn = (answer: string): string => JSON.stringify(event({ type: "task_complete", last_agent_message: answer }));

describe("a Codex pane whose last answer is shorter than 64 letters and digits (#3262 case 2)", () => {
  const prompt = "Do not run any tools. Reply with just the word ok and nothing else.";
  const path = "/tmp/rollouts/short.jsonl", other = "/tmp/rollouts/other.jsonl";
  const owners = new Set([path]), both = new Set([path, other]);
  const candidates = [{ path, text: shortTurn("t1", prompt, "ok") }];
  const okScreen = shortAnswerScreen(prompt, "ok");

  it.each([
    ["footed last finished turn", okScreen, candidates, owners, path],
    ["past a Stop hook's message", shortAnswerScreen(prompt, "ok", { hook: true }), candidates, owners, path],
    ["split pane with cut hint row", shortAnswerScreen(prompt, "ok", { hint: "← for agents · ? for shortcu" }), candidates, owners, path],
    ["another finished on the same word", okScreen, [...candidates, { path: other, text: shortTurn("t9", "Say ok.", "ok") }], both, null],
    ["another read shows no prompt", okScreen, [...candidates, { path: other, text: JSON.stringify({ timestamp: ts, type: "session_meta", payload: { id: "t", cwd: "/tmp/proj" } }) }], both, null],
    ["answer shaped like a hook row beside plain ok", okScreen.replace("• ok\n", "• ok\n\n  ↳ Hook · Stop completed\n  extra\n"), [{ path, text: shortTurn("t1", prompt, "ok\n\n↳ Hook · Stop completed\nextra") }, { path: other, text: shortTurn("t9", prompt, "ok") }], both, null],
    ["answer long enough for matchCodexTranscript", shortAnswerScreen(prompt, "The migration rewrote every legacy record in place, and all of the remaining verification steps completed."), [{ path, text: shortTurn("t1", prompt, "The migration rewrote every legacy record in place, and all of the remaining verification steps completed.") }], owners, null],
    ["last turn answered another word", okScreen, [{ path, text: shortTurn("t1", prompt, "done") }], owners, null],
    ["last turn was asked another prompt", okScreen, [{ path, text: shortTurn("t1", "Say ok.", "ok") }], owners, null],
    ["conversation not owned by folder", okScreen, candidates, new Set<string>(), null],
  ] as const)("footedShortTranscript: %s", (_label, screen, cands, own, expected) => {
    expect(footedShortTranscript(screen, [...cands], own)).toBe(expected);
  });

  it("handles wrapped prompts/answers, punctuation mismatches, rival turns, unfinished screens and whole-read checks", () => {
    const long = "Reply with just the word ok about electroencephalography and nothing else.";
    expect(footedShortTranscript(shortAnswerScreen(long, "ok").replace(`› ${long}`, "› Reply with just the word ok about electroencephalo\n  graphy and nothing else."), [{ path, text: shortTurn("t1", long, "ok") }], owners)).toBe(path);
    expect(footedShortTranscript(shortAnswerScreen(prompt, "electroencephalography").replace("• electroencephalography", "• electroencephalo\n  graphy"), [{ path, text: shortTurn("t1", prompt, "electroencephalography") }], owners)).toBe(path);
    expect(footedShortTranscript(shortAnswerScreen(prompt, "The fixture is ready for inspection.").replace("• The fixture is ready for inspection.", "• The fixture is ready\n  for inspection."), [{ path, text: shortTurn("t1", prompt, "The fixture is ready for inspection.") }], owners)).toBe(path);
    expect(footedShortTranscript(shortAnswerScreen(prompt, "a < b"), [{ path, text: shortTurn("t1", prompt, "a > b") }], owners)).toBeNull();
    expect(footedShortTranscript(shortAnswerScreen("Is a < b? Reply ok.", "ok"), [{ path, text: shortTurn("t1", "Is a > b? Reply ok.", "ok") }], owners)).toBeNull();
    for (const theirs of [shortTurn("t9", prompt, "[ok](/tmp/proj/ok)"), shortTurn("t9", prompt, "ok").split("\n")[0]!, shortTurn("t9", prompt, "ok\n\n↳ Hook · Stop completed\nextra")]) {
      expect(footedShortTranscript(okScreen, [...candidates, { path: other, text: theirs }], both)).toBeNull();
    }
    expect(footedShortTranscript(okScreen.replace("  Worked for 1s • 7:05 PM", ""), candidates, owners)).toBeNull();
    expect(footedShortTranscript(`${okScreen}\n$ codex\n  >_ OpenAI Codex (v0.164.0)\n     /tmp/proj\n\n› Ask Codex to do anything\n\n  GPT-6-Luna low · /tmp/proj\n  ← for agents · ? for shortcuts`, candidates, owners)).toBeNull();
    const started = { path: other, text: JSON.stringify({ timestamp: ts, type: "session_meta", payload: { id: "t", cwd: "/tmp/proj" } }) };
    expect(footedShortTranscript(okScreen, [...candidates, started], both)).toBeNull();
    expect(footedShortTranscript(okScreen, [...candidates, started], both, (read) => read === other)).toBe(path);
    expect(footedShortTranscript(okScreen, [...candidates, { path: other, text: `${started.text}\n${JSON.stringify(event({ type: "task_started", turn_id: "t9" }))}` }], both, () => true)).toBeNull();
  });
});

describe("a Codex pane whose last answer the screen never shows whole (#3262 case 1)", () => {
  const script = Array.from({ length: 60 }, (_, at) => `value_${at} = compute_step(${at}) + carried_${at}`).join("\n");
  const fenced = `\`\`\`python\n${script}\n\`\`\``;
  const tail = script.split("\n").slice(-14).map((line) => `  ${line}`);
  const path = "/tmp/rollouts/aa.jsonl", other = "/tmp/rollouts/bb.jsonl";
  const candidates = [{ path, text: finishedOn(fenced) }];
  const owners = new Set([path]), both = new Set([path, other]);
  const asked = "Print a Python script of about 60 lines in one fenced code block and nothing else.";
  const elsewhere = (...records: Record<string, unknown>[]) => ({ path: other, text: [...records.map((payload) => JSON.stringify(event(payload))), finishedOn("Unrelated.")].join("\n") });
  const tailScreen = codexTurnScreen(null, tail);

  it.each([
    ["scrolled-off tail", tailScreen, candidates, owners, path],
    ["wrapped scrolled-off tail", codexTurnScreen(null, tail.flatMap((l) => [l.slice(0, 24), `  ${l.slice(24)}`])), candidates, owners, path],
    ["Ultra idle composer", tailScreen.replace("› Ask Codex to do anything", "» Ask Codex to do anything").replace("GPT-6-Luna low", "GPT-6-Luna ultra"), candidates, owners, path],
    ["Ultra non-idle draft", tailScreen.replace("› Ask Codex to do anything", "» and then").replace("GPT-6-Luna low", "GPT-6-Luna ultra"), candidates, owners, null],
    ["different answer on screen", codexTurnScreen(null, tail.map((l) => l.replace(/compute_step/g, "describe_page"))), candidates, owners, null],
    ["earlier Codex above new header", [tailScreen.split("\n› Ask Codex")[0], "$ codex", "  >_ OpenAI Codex (v0.164.0)", "     /tmp/proj", "", "› Ask Codex to do anything", "", "  GPT-6-Luna low · /tmp/proj", "  ← for agents · ? for shortcuts"].join("\n"), candidates, owners, null],
    ["scrolled tail below prompt header", codexTurnScreen(asked, tail), candidates, owners, null],
    ["scrolled tail below earlier turn", `• An earlier answer.\n\n  Worked for 3s • 7:01 PM\n\n${tailScreen}`, candidates, owners, null],
    ["two candidates finished on same text", tailScreen, [{ path: other, text: finishedOn(fenced) }, ...candidates], both, null],
    ["conversation not owned by folder", tailScreen, candidates, new Set<string>(), null],
    ["unfinished turn without footer", tailScreen.replace("  Worked for 12s • 7:05 PM", ""), candidates, owners, null],
    ["draft in standard composer", tailScreen.replace("› Ask Codex to do anything", "› and then"), candidates, owners, null],
    ["answer too short to tell", codexTurnScreen(null, tail.slice(-1)), candidates, owners, null],
  ] as const)("footedTailTranscript: %s", (_label, screen, cands, own, expected) => {
    expect(footedTailTranscript(screen, [...cands], own)).toBe(expected);
  });

  it("handles whole code blocks, tool-like starts, operator diffs, quoted output, competing reads, fences and lists", () => {
    const short = script.split("\n").slice(0, 8), answer = `Here is the script:\n\n\`\`\`python\n${short.join("\n")}\n\`\`\``;
    const codeScreen = codexTurnScreen(asked, ["• Here is the script:", "", ...short.map((l) => `  ${l}`)]);
    const own = (reply: string, prompt = asked) => [{ path, text: shortTurn("t1", prompt, reply) }];
    expect(matchCodexTranscript(codeScreen, own(answer))).toBeNull();
    expect(footedTailTranscript(codeScreen, own(answer), owners)).toBe(path);
    for (const [s, c, o] of [
      [codeScreen.replace("• Here is the script:", "• Note. Here is the script:"), own(answer), owners],
      [codeScreen, own(`Note.\n\n${answer}`), owners], [codeScreen, own(answer.replace("Here is the script:\n\n", "")), owners],
      [codeScreen, own(answer, "Print the script once more."), owners], [codeScreen, [{ path, text: finishedOn(answer) }], owners],
      [codeScreen, [...own(answer), { path: other, text: shortTurn("t9", asked, "Here is [the script](/tmp/proj/script.py).") }], both],
    ] as const) expect(footedTailTranscript(s, [...c], o)).toBeNull();

    const said = "Ran the full test suite and verified that all checks pass successfully across the migrated legacy records and reports.";
    const toolLikeScreen = codexTurnScreen(asked, [`• ${said}`]);
    expect(matchCodexTranscript(toolLikeScreen, [{ path, text: finishedOn(said) }])).toBeNull();
    expect(footedTailTranscript(toolLikeScreen, [{ path, text: shortTurn("t1", asked, said) }], owners)).toBeNull();
    expect(footedTailTranscript(toolLikeScreen.replace("• Ran the full", "• We ran the full"), [{ path, text: shortTurn("t1", asked, `We r${said.slice(1)}`) }], owners)).toBe(path);

    const strict = Array.from({ length: 12 }, (_, at) => `if (check_permission(user_${at}) && is_admin(user_${at})) { execute_sensitive_operation(${at}); }`);
    const strictCand = [{ path, text: finishedOn(`\`\`\`js\n${strict.join("\n")}\n\`\`\``) }];
    expect(footedTailTranscript(codexTurnScreen(null, strict.map((l) => `  ${l}`)), strictCand, owners)).toBe(path);
    expect(footedTailTranscript(codexTurnScreen(null, strict.map((l) => `  ${l.replace("&&", "||")}`)), strictCand, owners)).toBeNull();

    const quoted = `Another agent proposed this, answer yes or no:\n${tail.join("\n")}`;
    const toolLines = ["• Ran cat notes.txt", `  └ ${tail[0]!.trim()}`, ...tail.slice(1).map((l) => `  ${l}`)];
    for (const s of [codexTurnScreen(quoted, ["• Yes."]), codexTurnScreen("Show the notes", [...toolLines, "", "• Yes."]), codexTurnScreen(quoted, []).replace("\n\n\n  Worked", "\n\n  Worked"), codexTurnScreen("Show the notes", toolLines)]) {
      expect(footedTailTranscript(s, candidates, owners)).toBeNull();
    }
    for (const rec of [{ type: "agent_message", message: fenced }, { type: "user_message", message: `Review this:\n${script}` }, { type: "item_completed", turn_id: "t3", item: { type: "CommandExecution", aggregated_output: script } }]) {
      expect(footedTailTranscript(tailScreen, [...candidates, elsewhere(rec)], both)).toBeNull();
    }
    expect(footedTailTranscript(tailScreen, [...candidates, elsewhere()], both)).toBe(path);
    expect(footedTailTranscript(tailScreen, [...candidates, { path: other, text: `${finishedOn("Unrelated.")}\n${JSON.stringify(event({ type: "task_started", turn_id: "t4" }))}` }], both)).toBeNull();
    expect(footedTailTranscript(tailScreen, [{ path, text: `${finishedOn(fenced)}\n${JSON.stringify(event({ type: "user_message", message: "And now?" }))}` }], owners)).toBeNull();

    const checkAns = "Run the fast checks from the repository root before every push, with a temp folder of your own:\n\n```bash\nmkdir -p $HOME/.cache/ovis-tmp/checks && TMPDIR=$HOME/.cache/ovis-tmp/checks bun run check fast\n```";
    const checkScreen = codexTurnScreen("How do I run the fast checks?", ["• Run the fast checks from the repository root before every push, with a temp folder of your own:", "", "  mkdir -p $HOME/.cache/ovis-tmp/checks && TMPDIR=$HOME/.cache/ovis-tmp/checks bun run check fast"]);
    const checkOwn = [{ path, text: shortTurn("t1", "How do I run the fast checks?", checkAns) }];
    expect(footedTailTranscript(checkScreen, checkOwn, owners)).toBe(path);
    expect(footedTailTranscript(checkScreen, [...checkOwn, elsewhere({ type: "agent_message", message: checkAns })], both)).toBeNull();
    expect(footedTailTranscript(checkScreen, [...checkOwn, { path: other, text: finishedOn(checkAns) }], owners)).toBeNull();

    const items = Array.from({ length: 40 }, (_, at) => `${"abcdefghij"[at % 10]}${"klmnopqrst"[(at * 3) % 10]} region read`);
    const counted = items.map((x, at) => `${at + 1}. ${x}`);
    const listScreen = codexTurnScreen(null, counted.slice(-30).map((r) => `  ${r}`)), relayed = [{ path, text: finishedOn(counted.join("\n")) }];
    expect(footedTailTranscript(listScreen, relayed, owners)).toBe(path);
    expect(footedTailTranscript(listScreen, [...relayed, elsewhere({ type: "agent_message", message: items.map((x) => `1. ${x}`).join("\n") })], both)).toBeNull();

    const steps = Array.from({ length: 40 }, (_, at) => `run step ${"abcdefghij"[at % 10]}${"klmnopqrst"[(at * 7) % 10]} of the check`);
    const blocks = codexTurnScreen(null, steps.slice(-30).map((r) => `  ${r}`)), plain = [{ path, text: finishedOn(steps.join("\n\n")) }];
    expect(footedTailTranscript(blocks, plain, owners)).toBe(path);
    expect(footedTailTranscript(blocks, [...plain, elsewhere({ type: "agent_message", message: steps.map((s) => `\`\`\`sh\n${s}\n\`\`\``).join("\n") })], both)).toBeNull();
  });
});

describe("a Codex turn that ended in an error", () => {
  const recorded = readFileSync(new URL("./fixtures/codex-usage-limit-0.167.0-rollout.jsonl", import.meta.url), "utf8");

  it("shows failed request errors, ignores sub-agent/clean/interrupted turns, and reads codexLastTurnEnd from the file end", async () => {
    const turns = parseCodexTranscript(recorded);
    expect(turns.map((t) => t.role)).toEqual(["user", "assistant"]);
    expect(turns[1]!.parts).toEqual([{ kind: "text", failed: true, text: "Error: You\u2019ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Nov 13th, 2026 6:05 PM." }]);
    expect(codexTurnEnd(`${jsonl(event({ type: "task_complete", turn_id: "sub", root_turn_id: "main", last_agent_message: null, error: { message: "Sub-agent failed" } }))}\n`)).toBeNull();
    expect(JSON.stringify(parse(event({ type: "task_started", turn_id: "main" }), message("user", "Hi"), event({ type: "task_complete", turn_id: "subagent", last_agent_message: null, error: { message: "Sub-agent failed" } })))).not.toContain("Sub-agent failed");
    const doneEvt = event({ type: "task_complete", last_agent_message: "Done", error: null });
    expect(parse(message("user", "Hi"), message("assistant", "Done"), doneEvt).at(-1)!.parts).toEqual([{ kind: "text", text: "Done" }]);

    // Codex 0.171.0: Esc before the model produced any text, retaining only the relevant rollout entries.
    const interrupted = parseCodexTranscript(readFileSync(new URL("./fixtures/codex-interrupted-0.171.0-rollout.jsonl", import.meta.url), "utf8"));
    expect(interrupted.map(({ parts }) => parts)).toEqual([
      [{ kind: "text", text: "Write the numbers from 1 to 400, one per line, as plain text. Do not run any commands." }],
      [{ kind: "notice", text: "Stopped", source: "stopped" }],
    ]);
    expect(interrupted[1]).toMatchObject({ role: "user", ts: "2026-12-02T13:15:41.894Z" });
    for (const { childStarted, ...abort } of [
      { turn_id: "main", reason: "replaced" },
      { turn_id: "child", reason: "interrupted" },
      { turn_id: "child", root_turn_id: "main", reason: "interrupted", childStarted: true },
    ]) {
      const started = [event({ type: "task_started", turn_id: "main" }), ...childStarted ? [event({ type: "task_started", turn_id: "child", root_turn_id: "main" })] : []];
      expect(parse(...started, message("user", "Hi"), event({ type: "turn_aborted", ...abort })).map(({ parts }) => parts)).toEqual([[{ kind: "text", text: "Hi" }]]);
    }
    expect(parse(
      event({ type: "task_started", turn_id: "main", root_turn_id: "main" }), message("user", "Hi"),
      event({ type: "task_started", turn_id: "child", root_turn_id: "main" }),
      event({ type: "turn_aborted", turn_id: "main", root_turn_id: "main", reason: "interrupted" }),
    ).map(({ parts }) => parts)).toEqual([[{ kind: "text", text: "Hi" }], [{ kind: "notice", text: "Stopped", source: "stopped" }]]);

    const done = jsonl(doneEvt);
    expect(codexTurnEnd(recorded)).toBe("failed");
    expect(codexTurnEnd(`${recorded}${done}\n`)).toBe("answered");
    expect(codexTurnEnd(`${recorded}${jsonl(event({ type: "turn_aborted", reason: "interrupted" }))}\n`)).toBe("answered");
    expect(codexTurnEnd(`${recorded}${jsonl(event({ type: "task_started", turn_id: "next" }))}\n`)).toBe("running");
    const started = jsonl(event({ type: "task_started", turn_id: "main" }), event({ type: "task_complete", turn_id: "main", last_agent_message: "Done", error: null }));
    expect(codexTurnEnd(`${started}\n${jsonl(event({ type: "task_complete", turn_id: "sub", last_agent_message: null, error: { message: "Sub-agent failed" } }))}\n`)).toBe("answered");
    await withTempDir("codex-failed-", async (dir) => {
      const path = writeAt(join(dir, "rollout.jsonl"), `${"x".repeat(4096)}\n${recorded}`);
      expect(await codexLastTurnEnd(path, 2048)).toBe("failed");
      appendFileSync(path, `${done}\n`);
      expect(await codexLastTurnEnd(path, 2048)).toBe("answered");
    });
  });
});
