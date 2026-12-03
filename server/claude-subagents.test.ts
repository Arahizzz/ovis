import { afterEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, chmodSync, copyFileSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import type { HerdrPane, OmoTask } from "../shared/protocol.ts";
import { BackgroundWait, WAIT_LIMIT_MS } from "./background-wait.ts";
import { ClaudeSubagentStatus, DETAIL_LIMITS, LOOP_HOLD_MS, backgroundAgentDetail, backgroundCommand, claudeSubagentState, detailIo, claudeSubagents, forgetSubagents, lineNotifications, plain, readLines, remember, subagentDetails, taskNotification, validDetailId, wholeClaudeSubagents, within } from "./claude-subagents.ts";
import { scanClaudeTasks } from "./claude-task-scan.ts";
import { commandHistory, commandHistorySize, holdCommandHistory, waitCommandHistory, watchCommandHistory } from "./claude-command-history.ts";
import { runFileTask } from "./file-tasks.ts";
import { tempTracker, writeFiles } from "./server-test-helpers.ts";

const temps = tempTracker("herdr-subagents-");
const activeStatuses: ClaudeSubagentStatus[] = [];
afterEach(() => {
  for (const status of activeStatuses.splice(0)) status.stop();
  temps.cleanup();
  forgetSubagents();
});

const SESSION = "11111111-1111-4111-8111-111111111111";
const NOW = Date.parse("2026-10-06T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const at = (minutes: number): string => new Date(NOW - 60 * 60 * 1000 + minutes * 60 * 1000).toISOString();
const json = (value: unknown): string => `${JSON.stringify(value)}\n`;
const touch = (path: string, time: number | Date): void => { const d = time instanceof Date ? time : new Date(time); utimesSync(path, d, d); };

const noticeBlock = (id: string, opts: { status?: string; toolUseId?: string | null; summary?: string; result?: string | null } = {}): string => [
  "<task-notification>", `<task-id>${id}</task-id>`,
  ...(opts.toolUseId === null ? [] : [`<tool-use-id>${opts.toolUseId ?? `toolu_${id}`}</tool-use-id>`]),
  `<status>${opts.status ?? "completed"}</status>`,
  ...(opts.summary === undefined ? [] : [`<summary>${opts.summary}</summary>`]),
  ...(opts.result == null ? [] : [`<result>${opts.result}</result>`]),
  "</task-notification>",
].join("\n");

const makePane = (id = "p1", agent: string | null = "claude", sessionId: string | null = "s1", agentStatus = "idle"): HerdrPane => ({
  pane_id: id, agent, cwd: "/work", agent_status: agentStatus, focused: false, revision: 1,
  ...(sessionId === null ? {} : { agent_session: { agent: agent ?? "", kind: "id", source: "hook", value: sessionId } }),
}) as HerdrPane;

type StatusOptions = ConstructorParameters<typeof ClaudeSubagentStatus>[0];
const makeStatus = (options: Partial<StatusOptions> & Pick<StatusOptions, "resolve">): ClaudeSubagentStatus => {
  const status = new ClaudeSubagentStatus({ onChange: () => undefined, now: () => NOW, ...options });
  activeStatuses.push(status);
  return status;
};
const statusFor = (s: Session, options: Partial<StatusOptions> = {}, startedAt: number | null = null): ClaudeSubagentStatus =>
  makeStatus({ resolve: async () => ({ path: s.path, startedAt }), ...options });

function session() {
  const root = temps.make();
  const project = join(root, "projects", "p");
  const path = join(project, `${SESSION}.jsonl`);
  const sessionDir = join(project, SESSION);
  const dir = join(sessionDir, "subagents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, json({ type: "user", timestamp: at(0), message: { role: "user", content: "go" } }));
  const metaPath = (id: string) => join(dir, `agent-${id}.meta.json`);
  const filePath = (id: string) => join(dir, `agent-${id}.jsonl`);
  const parent = (entry: unknown) => appendFileSync(path, json(entry));
  const user = (minute: number, content: unknown, extra: object = {}) => parent({ type: "user", timestamp: at(minute), message: { role: "user", content }, ...extra });
  const assistant = (minute: number, content: unknown[], extra: object = {}) => parent({ type: "assistant", timestamp: at(minute), message: { role: "assistant", content }, ...extra });
  const answer = (minute: number, content: unknown[] = [{ type: "text", text: "checked" }], extra: object = {}) =>
    parent({ type: "assistant", isSidechain: false, timestamp: at(minute), message: { role: "assistant", stop_reason: content.some((b) => (b as { type?: string }).type === "tool_use") ? "tool_use" : "end_turn", content }, ...extra });
  const hooksRan = (minute: number, extra: object = {}) =>
    parent({ type: "system", subtype: "stop_hook_summary", isSidechain: false, hookCount: 1, hookInfos: [{ command: "node stop-hook.mjs", durationMs: 86 }], hookErrors: [], preventedContinuation: false, stopReason: "", hasOutput: false, level: "suggestion", timestamp: at(minute), ...extra });
  const turnDuration = (minute: number, extra: object = {}) => parent({ type: "system", subtype: "turn_duration", isSidechain: false, timestamp: at(minute), ...extra });
  return {
    project, sessionDir, dir, path, metaPath, filePath, parent, user, assistant, answer, hooksRan, turnDuration,
    rest: (minute: number) => { hooksRan(minute); turnDuration(minute); },
    fire: (minute: number, extra: object = {}) => parent({ type: "system", subtype: "scheduled_task_fire", timestamp: at(minute), taskKind: "loop", taskId: "591b6f5a", ...extra }),
    firedAt: (ms: number | null) => parent({ type: "system", subtype: "scheduled_task_fire", ...(ms === null ? {} : { timestamp: new Date(ms).toISOString() }), taskKind: "loop", taskId: "591b6f5a" }),
    toolUse: (minute: number, id: string, name: string, input: object = {}) => assistant(minute, [{ type: "tool_use", id, name, input }]),
    toolResult: (minute: number, toolUseId: string, content: unknown, extra: object = {}, itemExtra: object = {}) => user(minute, [{ type: "tool_result", tool_use_id: toolUseId, content, ...itemExtra }], extra),
    agent(id: string, opts: { description?: string; type?: string; toolUseId?: string; shape?: string; steps?: [number, number][] } = {}) {
      writeFileSync(metaPath(id), JSON.stringify({ agentType: opts.type ?? "reviewer", description: opts.description ?? `task ${id}`, toolUseId: opts.toolUseId ?? `toolu_${id}`, spawnDepth: 1, requestShape: opts.shape ?? "background" }));
      const file = filePath(id);
      writeFileSync(file, "");
      for (const [minute, output] of opts.steps ?? [[1, 10], [2, 20]]) this.work(id, minute, output);
      return file;
    },
    work(id: string, minute: number, output: number, tools = 1) {
      const file = filePath(id);
      appendFileSync(file, json({ isSidechain: true, sessionId: SESSION, agentId: id, type: "user", timestamp: at(minute), message: { role: "user", content: "x" } }));
      appendFileSync(file, json({ isSidechain: true, sessionId: SESSION, agentId: id, type: "assistant", timestamp: at(minute), message: { id: `m${minute}`, model: "claude-opus-5", usage: { input_tokens: 2, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: output }, content: Array.from({ length: tools }, () => ({ type: "tool_use", id: "t", name: "Read", input: {} })) } }));
    },
    bash(taskId: string, minute: number, opts: { description?: string; command?: string; file?: string } = {}) {
      const write = (entry: unknown) => opts.file ? appendFileSync(opts.file, json({ isSidechain: true, ...(entry as object) })) : parent(entry);
      write({ type: "assistant", timestamp: at(minute), message: { role: "assistant", content: [{ type: "tool_use", id: `toolu_${taskId}`, name: "Bash", input: { command: opts.command ?? "bun test", ...(opts.description === undefined ? {} : { description: opts.description }), run_in_background: true } }] } });
      write({ type: "user", timestamp: at(minute), message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${taskId}`, content: `Command running in background with ID: ${taskId}.` }] }, toolUseResult: { stdout: "", stderr: "", interrupted: false, isImage: false, backgroundTaskId: taskId } });
    },
    /** a prompt the person typed; `origin` as Claude Code 2.1.2xx writes it, none (only the permission mode) as older ones do */
    prompt: (minute: number, origin: string | null = "human") => user(minute, "next", { permissionMode: "default", ...(origin === null ? {} : { origin: { kind: origin } }) }),
    notify(id: string, minute: number, opts: { status?: string; toolUseId?: string; summary?: string; carriers?: readonly ("user" | "queue" | "attachment")[] } = {}) {
      const block = noticeBlock(id, { status: opts.status ?? "completed", toolUseId: opts.toolUseId ?? `toolu_${id}`, summary: opts.summary ?? `Agent "task ${id}" finished`, result: "the answer" });
      const timestamp = at(minute);
      for (const carrier of opts.carriers ?? ["queue", "user", "attachment"]) {
        parent(carrier === "queue" ? { type: "queue-operation", operation: "enqueue", timestamp, content: block }
          : carrier === "user" ? { type: "user", timestamp, message: { role: "user", content: block } }
            : { type: "attachment", timestamp, attachment: { type: "queued_command", commandMode: "task-notification", prompt: block } });
      }
    },
  };
}
type Session = ReturnType<typeof session>;

const ids = (path: string, live = true) => claudeSubagents(path, live, NOW).map((t) => `${t.id}:${t.status}`);
const stateOf = (s: Session, live = true) => claudeSubagentState(s.path, live, NOW);

describe("claudeSubagents", () => {
  it("lists a subagent nothing has ended as running, with what its transcript says", () => {
    const s = session();
    s.agent("a1", { description: "Review the parser", type: "reviewer", steps: [[1, 10], [2, 30]] });
    expect(claudeSubagents(s.path, true, NOW)).toEqual([{
      id: "a1", title: "Review the parser", category: "reviewer", model: "claude-opus-5", status: "running",
      started_at: at(1), ended_at: null, turns: 2, tool_calls: 2, tokens: 137, detail_kind: "claude-subagent",
    }]);
  });

  it.each([
    ["counts a notification once however many records carry it", (s: Session) => { s.agent("a1"); s.notify("a1", 3); }, (s: Session) => expect(claudeSubagents(s.path, true, NOW)).toMatchObject([{ id: "a1", status: "completed", ended_at: at(3) }])],
    ["reads the status a notification gives: failed, and stopped as cancelled", (s: Session) => { s.agent("a1"); s.agent("a2"); s.notify("a1", 3, { status: "failed" }); s.notify("a2", 4, { status: "killed", summary: 'Agent "task a2" was stopped by Claude' }); }, (s: Session) => expect(ids(s.path)).toEqual(["a2:cancelled", "a1:failed"])],
    ["does not take a background command's notification for an agent's", (s: Session) => { s.agent("a1"); s.notify("a1", 3, { summary: 'Background command "sleep" completed (exit code 0)' }); }, (s: Session) => expect(ids(s.path)).toEqual(["a1:running"])],
    ["reads what is running as lost once the pane no longer runs Claude on the session", (s: Session) => { s.agent("a1", { steps: [[1, 10], [7, 10]] }); s.agent("a2"); s.notify("a2", 3); }, (s: Session) => expect(claudeSubagents(s.path, false, NOW).map((t) => [t.id, t.status, t.ended_at])).toEqual([["a1", "lost", at(7)], ["a2", "completed", at(3)]])],
    ["passes over a subagent whose file has been quiet for more than a day", (s: Session) => { touch(s.agent("stale"), NOW - 25 * 60 * 60 * 1000); s.agent("fresh"); }, (s: Session) => expect(ids(s.path)).toEqual(["fresh:running"])],
    ["lists running first and at most ten that ended in the last day, newest first", (s: Session) => { for (let n = 0; n < 12; n++) { s.agent(`e${n}`, { steps: [[1, 1]] }); s.notify(`e${n}`, 10 + n); } s.agent("old", { steps: [[-2001, 1]] }); s.notify("old", -2000); s.agent("run", { steps: [[1, 1]] }); }, (s: Session) => expect(ids(s.path)).toEqual(["run:running", ...Array.from({ length: 10 }, (_, n) => `e${11 - n}:completed`)])],
  ] as const)("%s", (_title, setup, verify) => { const s = session(); setup(s); verify(s); });

  it("reads a subagent whose file has entries after its notification as running again", () => {
    const s = session();
    s.agent("a1");
    s.notify("a1", 3);
    expect(ids(s.path)).toEqual(["a1:completed"]);
    s.work("a1", 5, 40);
    expect(ids(s.path)).toEqual(["a1:running"]);
    s.notify("a1", 6, { toolUseId: "toolu_resume" });
    expect(claudeSubagents(s.path, true, NOW)).toMatchObject([{ id: "a1", status: "completed", ended_at: at(6), turns: 3 }]);
  });

  it("ends a synchronous call by its tool_result, and not a background one", () => {
    const s = session();
    for (const [id, shape] of [["sync", "foreground"], ["bad", "foreground"], ["bg", "background"]] as const) s.agent(id, { shape, toolUseId: `toolu_${id}` });
    s.assistant(1, ["sync", "bad", "bg"].map((id) => ({ type: "tool_use", id: `toolu_${id}`, name: "Agent", input: {} })));
    s.toolResult(1, "toolu_bg", "Async agent launched successfully");
    expect(ids(s.path).sort()).toEqual(["bad:running", "bg:running", "sync:running"]);
    s.toolResult(4, "toolu_sync", "answer");
    s.toolResult(5, "toolu_bad", "boom", {}, { is_error: true });
    expect(claudeSubagents(s.path, true, NOW).map((t) => `${t.id}:${t.status}:${t.ended_at}`).sort())
      .toEqual([`bad:failed:${at(5)}`, "bg:running:null", `sync:completed:${at(4)}`].sort());
  });

  it("reads only what a file gained, and nothing of one that did not change", () => {
    const s = session();
    const file = s.agent("a1");
    expect(claudeSubagents(s.path, true, NOW)[0]?.turns).toBe(2);
    appendFileSync(file, '{"type":"assistant","timestamp":"');
    expect(claudeSubagents(s.path, true, NOW)[0]?.turns).toBe(2);
    appendFileSync(file, `${at(9)}","message":{"id":"m9","content":[]}}\n`);
    expect(claudeSubagents(s.path, true, NOW)[0]?.turns).toBe(3);
    const warm = claudeSubagents(s.path, true, NOW);
    forgetSubagents();
    expect(claudeSubagents(s.path, true, NOW)).toEqual(warm);
  });

  const writeTenMbTurns = (file: string, extraMessage: object = {}) => {
    const line = json({ type: "assistant", timestamp: at(1), message: { id: "x", content: [], padding: "p".repeat(1000), ...extraMessage } });
    writeFileSync(file, Array.from({ length: 10_000 }, (_, n) => line.replace('"id":"x"', `"id":"m${n}"`)).join(""));
  };

  it("reads a large subagent file over several calls, a budget at a time", () => {
    const s = session();
    writeTenMbTurns(s.agent("big", { steps: [] }));
    expect(claudeSubagents(s.path, true, NOW)[0]!.turns).toBeNull();
    expect(claudeSubagents(s.path, true, NOW)[0]!.turns).toBe(10_000);
  });

  it("reads a subagent file past one read's budget whole on a file thread, so its first answer has the counts", () => {
    const s = session();
    writeTenMbTurns(s.agent("big", { steps: [] }), { model: "claude-opus-5", usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "tool_use", id: "t", name: "Read", input: {} }] });
    const [task] = runFileTask({ op: "claude-tasks", path: s.path, live: true, since: null }) as OmoTask[];
    expect([task!.turns, task!.tool_calls, task!.tokens, task!.model]).toEqual([10_000, 10_000, 2, "claude-opus-5"]);
  });

  it("does not take an agent for running when the part of the transcript read starts after it went quiet", () => {
    const s = session();
    s.agent("quiet", { steps: [[1, 1]] });
    s.agent("busy", { steps: [[1, 1]] });
    writeFileSync(s.path, json({ type: "user", timestamp: at(2), message: { role: "user", content: "f".repeat(1000) } }).repeat(17_000));
    s.user(30, "later");
    s.work("busy", 31, 1);
    s.notify("busy", 32);
    expect(ids(s.path)).toEqual(["busy:completed"]);
  });

  it("has nothing for a session with no subagents folder, or files that are not records", () => {
    const s = session();
    expect(ids(join(s.project, "none.jsonl"))).toEqual([]);
    writeFileSync(s.metaPath("x"), "{ torn");
    writeFileSync(s.filePath("x"), "not json\n");
    expect(ids(s.path)).toEqual([]);
  });
});

describe("subagentDetails", () => {
  it("answers for the agents asked about", () => {
    const s = session();
    s.agent("a1", { description: "Review the parser", type: "reviewer", steps: [[1, 10], [2, 30]] });
    s.agent("a2");
    expect([...subagentDetails(s.path, ["a1", "gone"])]).toEqual([["a1", { title: "Review the parser", agent: "reviewer" }]]);
  });
});

describe("backgroundAgentDetail", () => {
  /** a record of the agent a1's own file, as Claude Code writes it: the sidechain of its session and agent */
  const own = (entry: object, id = "a1") => json({ isSidechain: true, sessionId: SESSION, agentId: id, ...entry });
  const ownUser = (minute: number, content: unknown, extra: object = {}, id = "a1") => own({ type: "user", timestamp: at(minute), message: { role: "user", content }, ...extra }, id);
  const assistant = (minute: number, content: unknown[], extra: object = {}) => own({ type: "assistant", timestamp: at(minute), message: { id: `m${minute}`, model: "claude-opus-5", content, stop_reason: "tool_use" }, ...extra });
  const detailOf = (path: string, id: string) => {
    const read = backgroundAgentDetail(path, id);
    if (!("detail" in read)) throw new Error(`refused: ${read.refusal}`);
    return read.detail;
  };
  const expectRefusal = (path: string, id: string, refusal: "not_found" | "unavailable") => expect(backgroundAgentDetail(path, id)).toEqual({ refusal });
  const endedOutside = () => own({ type: "assistant", timestamp: at(30), message: { id: "m30", model: "outside-model", stop_reason: "end_turn", content: [] } });
  const outsideAgent = (id: string, transcript = ownUser(1, "outside", {}, id), description = "outside title") => ({
    [`agent-${id}.meta.json`]: JSON.stringify({ agentType: "x", description, toolUseId: `toolu_${id}` }),
    [`agent-${id}.jsonl`]: transcript,
  });
  const writeRecords = (file: string, head: string, count: number, make: (i: number) => string) =>
    writeFileSync(file, head + Array.from({ length: count }, (_, i) => make(i + 1)).join(""));
  const swapFolder = (folder: string, target: string) => (): void => { renameSync(folder, `${folder}.moved`); symlinkSync(target, folder); };
  const swapTargets = (s: Session, out: ReturnType<typeof makeOutside>) =>
    [["the subagents folder", s.dir, out.outsideSubagents], ["the session folder", s.sessionDir, out.outsideSession]] as const;
  const restoreFolders = (...folders: string[]): void => {
    for (const folder of folders) {
      try { if (lstatSync(folder).isSymbolicLink()) { rmSync(folder); renameSync(`${folder}.moved`, folder); } } catch {}
    }
  };
  const makeOutside = (files: Record<string, string>) => {
    const outsideSession = join(temps.make("herdr-subagents-outside-"), SESSION);
    const outsideSubagents = join(outsideSession, "subagents");
    writeFiles(outsideSubagents, files);
    return { outsideSession, outsideSubagents };
  };
  const runChildScan = (script: string, env: Record<string, string>) => Bun.spawnSync([process.execPath, "-e", script], {
    env: { ...process.env, SCAN_MODULE: join(import.meta.dir, "claude-subagents.ts"), SCAN_NOW: String(NOW), ...env },
    timeout: 4_000,
  });
  const withDetailIo = <T>(hooks: { onOpen?: (path: string, flags: number) => void; onRead?: (name: string | undefined, pos: number, n: number) => void; beforeRead?: (name: string | undefined) => void }, fn: () => T): T => {
    const { openSync, readSync } = detailIo;
    const opened = new Map<number, string>();
    detailIo.openSync = ((path: string, flags: number) => {
      hooks.onOpen?.(path, flags);
      const fd = openSync(path, flags);
      opened.set(fd, path);
      return fd;
    }) as typeof openSync;
    if (hooks.onRead || hooks.beforeRead) {
      detailIo.readSync = ((fd: number, buffer: Buffer, offset: number, length: number, position: number) => {
        const name = opened.get(fd);
        hooks.beforeRead?.(name);
        const n = readSync(fd, buffer, offset, length, position);
        hooks.onRead?.(name, position, n);
        return n;
      }) as typeof readSync;
    }
    try { return fn(); } finally { Object.assign(detailIo, { openSync, readSync }); }
  };
  const reading = (s: Session) => {
    const spans: Array<[number, number]> = [];
    const detail = withDetailIo({ onRead: (name, pos, n) => { if (name?.endsWith(".jsonl")) spans.push([pos, pos + n]); } }, () => detailOf(s.path, "a1"));
    spans.sort((a, b) => a[0] - b[0]);
    const size = statSync(s.filePath("a1")).size;
    return { detail, spans, size, total: spans.reduce((sum, [from, to]) => sum + to - from, 0) };
  };
  const filled = (head: string, bytes: number): string => {
    let out = head;
    for (let i = 1; Buffer.byteLength(out, "utf8") < bytes; i++) {
      const bare = Buffer.byteLength(assistant(i, [{ type: "text", text: `e${i}` }], { pad: "" }), "utf8");
      const room = bytes - Buffer.byteLength(out, "utf8") - bare;
      if (room < 0) throw new Error("no room for a whole record");
      out += assistant(i, [{ type: "text", text: `e${i}` }], { pad: "p".repeat(room <= 8000 ? room : 4000) });
    }
    return out;
  };
  const onOpen = (name: string, nth: number, before: () => void, after: () => void = () => undefined) => {
    const { openSync } = detailIo;
    let seen = 0;
    let acted = false;
    const hooked = ((path: string, flags: number, mode?: number) => {
      if (acted || !String(path).endsWith(`/${name}`) || ++seen !== nth) return openSync(path, flags, mode);
      acted = true;
      before();
      try { return openSync(path, flags, mode); } finally { after(); }
    }) as typeof openSync;
    detailIo.openSync = hooked;
    const spy = spyOn(fs, "openSync").mockImplementation(hooked);
    return { acted: () => acted, restore: () => { detailIo.openSync = openSync; spy.mockRestore(); } };
  };

  it("reads bounded running agent content", () => {
    const s = session();
    writeFileSync(s.agent("a1", { description: "Review the parser", type: "reviewer", steps: [] }), [
      ownUser(1, "Review src/parser.ts for off-by-one errors"),
      assistant(2, [{ type: "thinking", thinking: "private", signature: "x" }, { type: "text", text: "Reading the parser first." }, { type: "tool_use", id: "t1", name: "Read", input: { file_path: "src/parser.ts" } }]),
      ownUser(2, [{ type: "tool_result", tool_use_id: "t1", content: "export function parse() {}" }]),
      ownUser(3, "Also check the lexer"),
      assistant(3, [{ type: "text", text: "The lexer is fine." }, { type: "tool_use", id: "t2", name: "Grep", input: {} }]),
    ].join(""));
    expect(detailOf(s.path, "a1")).toEqual({
      agent_id: "a1", session_id: SESSION, title: "Review the parser", agent: "reviewer",
      prompt: "Review src/parser.ts for off-by-one errors",
      events: [
        { kind: "text", text: "Reading the parser first.", at: at(2) },
        { kind: "tool", text: 'Read {"file_path":"src/parser.ts"}', at: at(2) },
        { kind: "text", text: "The lexer is fine.", at: at(3) },
        { kind: "tool", text: "Grep {}", at: at(3) },
      ],
      truncated: false, incomplete: false, limits: DETAIL_LIMITS,
    });
    s.bash("b1", 4, { description: "Run the suite" });
    expect(claudeSubagents(s.path, true, NOW).map((t) => [t.id, t.detail_kind])).toEqual([["a1", "claude-subagent"], ["b1", null]]);
    s.agent("a2", { steps: [] });
    expect(detailOf(s.path, "a2")).toMatchObject({ prompt: null, events: [], truncated: false, incomplete: false });
  });

  it("partial and oversized records report incomplete", () => {
    const s = session();
    writeFileSync(s.agent("a1", { steps: [] }), [
      ownUser(1, "go"), assistant(2, [{ type: "text", text: "first" }]),
      assistant(3, [{ type: "text", text: "x".repeat(70_000) }]), "not a record\n",
      assistant(4, [{ type: "text", text: "second" }]), assistant(5, [{ type: "text", text: "torn" }]).slice(0, -20),
    ].join(""));
    expect(detailOf(s.path, "a1")).toMatchObject({ prompt: "go", events: [{ kind: "text", text: "first" }, { kind: "text", text: "second" }], truncated: false, incomplete: true });
    for (const badMeta of ["{ torn", JSON.stringify({ agentType: "reviewer", description: "x".repeat(70_000) })]) {
      writeFileSync(s.metaPath("a1"), badMeta);
      expectRefusal(s.path, "a1", "not_found");
    }
  });

  it("head and tail budgets never overlap or exceed limits", () => {
    const s = session();
    const file = s.agent("a1", { steps: [] });
    const prompt = ownUser(0, "the dispatch");
    const record = (i: number) => assistant(i, [{ type: "text", text: `e${i}` }], { pad: "p".repeat(4000) });
    const indexOf = (e: { text: string }) => Number(e.text.slice(1));
    writeRecords(file, prompt, 100, record);
    const large = detailOf(s.path, "a1");
    expect(large.prompt).toBe("the dispatch");
    expect(large.truncated).toBe(true);
    const indexes = large.events.map(indexOf);
    expect(new Set(indexes).size).toBe(indexes.length);
    expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
    const gap = indexes.findIndex((idx, pos) => pos > 0 && idx !== indexes[pos - 1]! + 1);
    expect(gap).toBeGreaterThan(0);
    expect(indexes[0]).toBe(1); expect(indexes.at(-1)).toBe(100);
    expect(indexes.slice(0, gap)).toEqual(Array.from({ length: gap }, (_, i) => i + 1));
    expect(indexes.slice(0, gap).length * 4096).toBeLessThanOrEqual(64 * 1024);
    expect((100 - indexes[gap]! + 1) * 4096).toBeLessThanOrEqual(DETAIL_LIMITS.max_read_bytes - 64 * 1024);
    const over = reading(s);
    expect(over.size).toBeGreaterThan(DETAIL_LIMITS.max_read_bytes);
    expect(over.total).toBe(DETAIL_LIMITS.max_read_bytes); expect(over.spans[0]![0]).toBe(0); expect(over.spans.at(-1)![1]).toBe(over.size);
    for (let i = 1; i < over.spans.length; i++) expect(over.spans[i]![0]).toBeGreaterThanOrEqual(over.spans[i - 1]![1]);
    for (const [size, truncated] of [[DETAIL_LIMITS.max_read_bytes, false], [DETAIL_LIMITS.max_read_bytes + 1, true]] as const) {
      writeFileSync(file, filled(prompt, size));
      const res = reading(s);
      expect([res.size, res.total, res.detail.truncated]).toEqual([size, DETAIL_LIMITS.max_read_bytes, truncated]);
      if (truncated) expect(res.detail.prompt).toBe("the dispatch");
    }
    writeRecords(file, prompt, 40, record);
    const whole = detailOf(s.path, "a1");
    expect(whole.events.map(indexOf)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
    expect(whole).toMatchObject({ truncated: false, incomplete: false });
    writeRecords(file, prompt, 200, (i) => assistant(i, [{ type: "text", text: `e${i}` }]));
    const capped = detailOf(s.path, "a1");
    expect(capped.events).toHaveLength(DETAIL_LIMITS.max_events);
    expect(capped.events.map(indexOf)).toEqual(Array.from({ length: DETAIL_LIMITS.max_events }, (_, i) => 200 - DETAIL_LIMITS.max_events + i + 1));
    expect(capped.truncated).toBe(true);
    writeRecords(file, prompt, 10, (i) => assistant(i, [{ type: "text", text: `${i}:${"t".repeat(20 * 1024)}` }]));
    const budgeted = detailOf(s.path, "a1");
    expect(budgeted.events.reduce((sum, e) => sum + Buffer.byteLength(e.text, "utf8"), Buffer.byteLength(budgeted.prompt ?? "", "utf8"))).toBeLessThanOrEqual(DETAIL_LIMITS.max_output_bytes);
    expect(budgeted.events.map((e) => e.text.split(":")[0])).toEqual(["5", "6", "7", "8", "9", "10"]);
    expect(budgeted.events.every((e) => e.text.endsWith("t".repeat(20 * 1024)))).toBe(true);
    expect(budgeted).toMatchObject({ prompt: "the dispatch", truncated: true, incomplete: false });
  });

  it("rejects traversal and symlink escapes", () => {
    const s = session();
    s.agent("a1", { description: "inside" });
    for (const id of ["", "..", "x/../../../secret", "a/b", "/etc/passwd", "a b", "a\0b", "x".repeat(129)]) {
      expect([id.slice(0, 20), validDetailId(id)]).toEqual([id.slice(0, 20), false]);
      expectRefusal(s.path, id, "unavailable");
    }
    expect(validDetailId("x".repeat(128))).toBe(true);
    const outside = temps.make("herdr-subagents-outside-");
    writeFiles(outside, outsideAgent("l1", json({ type: "user", message: { content: "secret" } }), "outside"));
    for (const [id, srcDir, srcId] of [["l1", outside, "l1"], ["l2", s.dir, "a1"]] as const) {
      symlinkSync(join(srcDir, `agent-${srcId}.meta.json`), s.metaPath(id));
      symlinkSync(join(srcDir, `agent-${srcId}.jsonl`), s.filePath(id));
      expectRefusal(s.path, id, "not_found");
    }
    expectRefusal(s.path, "gone", "not_found");
    if (process.getuid?.() !== 0) {
      chmodSync(s.filePath("a1"), 0o000);
      try { expectRefusal(s.path, "a1", "unavailable"); } finally { chmodSync(s.filePath("a1"), 0o644); }
    }
    const other = session();
    other.agent("b1", { description: "theirs" });
    expectRefusal(s.path, "b1", "not_found");
    expect(detailOf(other.path, "b1").title).toBe("theirs");
    const linkedSession = join(s.project, "22222222-2222-4222-8222-222222222222");
    writeFileSync(`${linkedSession}.jsonl`, json({ type: "user", message: { content: "go" } }));
    mkdirSync(linkedSession);
    symlinkSync(other.dir, join(linkedSession, "subagents"));
    expectRefusal(`${linkedSession}.jsonl`, "b1", "unavailable");
    const linkedTranscript = join(s.project, "33333333-3333-4333-8333-333333333333.jsonl");
    symlinkSync(s.path, linkedTranscript);
    expectRefusal(linkedTranscript, "a1", "unavailable");
    const none = join(s.project, "none.jsonl");
    expectRefusal(none, "a1", "unavailable");
    writeFileSync(none, "");
    expectRefusal(none, "a1", "not_found");
  });

  it("counts and titles nothing through a subagents or session folder that is a link to another session's (#3348)", () => {
    const s = session();
    s.agent("a1");
    expect(stateOf(s).running).toBe(1);
    const linked = (id: string, link: string, target: string) => {
      const parent = join(s.project, `${id}.jsonl`);
      writeFileSync(parent, json({ type: "user", timestamp: at(0), message: { role: "user", content: "go" } }));
      symlinkSync(target, link);
      return parent;
    };
    mkdirSync(join(s.project, "22222222-2222-4222-8222-222222222222"));
    for (const parent of [
      linked("22222222-2222-4222-8222-222222222222", join(s.project, "22222222-2222-4222-8222-222222222222", "subagents"), s.dir),
      linked("33333333-3333-4333-8333-333333333333", join(s.project, "33333333-3333-4333-8333-333333333333"), s.sessionDir),
    ]) {
      expect([parent, claudeSubagentState(parent, true, NOW)]).toMatchObject([parent, { tasks: [], running: 0 }]);
      expect([parent, [...subagentDetails(parent, ["a1"])]]).toEqual([parent, []]);
    }
  });

  it.skipIf(process.platform === "win32")("lists and titles nothing of a folder swapped for a link to another session's while it is opened (#3348)", () => {
    const s = session();
    s.agent("a1", { description: "inside" });
    const out = makeOutside({ ...outsideAgent("a1"), ...outsideAgent("o1") });
    const opendir = fs.opendirSync;
    for (const read of ["list", "titles"] as const) {
      for (const point of ["open", "read"] as const) {
        for (const [what, folder, target] of swapTargets(s, out)) {
          const label = `${what}, ${point === "open" ? "before" : "after"} its open`;
          forgetSubagents();
          let swapped = false;
          const once = () => { if (!swapped) { swapped = true; swapFolder(folder, target)(); } };
          const listing = spyOn(fs, "opendirSync").mockImplementation((path, opts) => { once(); return opendir(path, opts); });
          let answer: string;
          try {
            answer = withDetailIo({ onOpen: (p) => { if (point === "open" || (read === "titles" && p.endsWith("agent-a1.meta.json"))) once(); } }, () =>
              read === "list" ? JSON.stringify(stateOf(s).tasks.map((t) => `${t.id}:${t.title}`)) : JSON.stringify([...subagentDetails(s.path, ["a1", "o1"])]));
          } finally { listing.mockRestore(); restoreFolders(s.dir, s.sessionDir); }
          expect([read, label, swapped]).toEqual([read, label, true]);
          expect([read, label, answer]).not.toEqual([read, label, expect.stringContaining("outside")]);
          expect([read, label, answer.includes("o1")]).toEqual([read, label, false]);
        }
      }
    }
    forgetSubagents();
    expect(stateOf(s).tasks.map((t) => t.title)).toEqual(["inside"]);
  });

  it.skipIf(process.platform === "win32")("counts nothing of a session folder moved and replaced with a link to it once its listing is kept (#3348)", () => {
    const s = session();
    s.agent("a1");
    setSystemTime(new Date(Date.now() + 5000));
    try {
      expect(stateOf(s).running).toBe(1);
      swapFolder(s.sessionDir, `${s.sessionDir}.moved`)();
      expect(stateOf(s)).toMatchObject({ tasks: [], running: 0 });
    } finally { setSystemTime(); }
  });

  it.skipIf(process.platform === "win32")("reads no meta file swapped for a FIFO before its open, and does not wait on it", () => {
    const s = session();
    const meta = s.metaPath("a1");
    for (const read of ["titles", "list"] as const) {
      forgetSubagents();
      s.agent("a1");
      let swapped = false;
      const answer = withDetailIo({
        onOpen: (p) => { if (!swapped && p.endsWith("agent-a1.meta.json")) { swapped = true; rmSync(meta); expect(Bun.spawnSync(["mkfifo", meta]).exitCode).toBe(0); } },
      }, () => {
        try { return read === "list" ? stateOf(s).tasks.map((t) => t.id) : [...subagentDetails(s.path, ["a1"])]; } finally { rmSync(meta, { force: true }); }
      });
      expect([read, swapped, answer]).toEqual([read, true, []]);
    }
  });

  it.skipIf(process.platform === "win32")("reads no transcript swapped for a FIFO before its open, and does not wait on it (#3363)", () => {
    const s = session();
    const file = s.agent("a1");
    const child = runChildScan(`
      const fs = require("node:fs"), open = fs.openSync; let swapped = false;
      const hooked = (p, ...r) => { if (!swapped && String(p).endsWith("/agent-a1.jsonl")) { swapped = true; fs.rmSync(process.env.SCAN_FILE); Bun.spawnSync(["mkfifo", process.env.SCAN_FILE]); } return open(p, ...r); };
      fs.openSync = hooked;
      const { claudeSubagentState, detailIo } = await import(process.env.SCAN_MODULE);
      detailIo.openSync = hooked;
      const { tasks } = claudeSubagentState(process.env.SCAN_PARENT, true, Number(process.env.SCAN_NOW));
      console.log(JSON.stringify({ swapped, tasks }));
    `, { SCAN_PARENT: s.path, SCAN_FILE: file });
    expect([child.exitCode, child.stdout.toString().trim()]).toEqual([0, JSON.stringify({ swapped: true, tasks: [] })]);
  });

  it.skipIf(process.platform === "win32")("reads no transcript replaced before its open: a link, even to itself, or another file (#3363)", () => {
    const s = session();
    const elsewhere = join(temps.make("herdr-subagents-link-"), "agent-a1.jsonl");
    const ended = endedOutside();
    writeFileSync(elsewhere, ended);
    const cases: Array<[string, 1 | 2, (file: string) => void]> = [
      ["a link to another file", 1, (f) => { rmSync(f); symlinkSync(elsewhere, f); }],
      ["a link to the file itself, moved aside", 1, (f) => { renameSync(f, `${f}.aside`); symlinkSync(`${f}.aside`, f); }],
      ["another plain file", 1, (f) => { writeFileSync(`${f}.new`, ended); renameSync(`${f}.new`, f); }],
      ["a link to another file, before the tail's read", 2, (f) => { rmSync(f); symlinkSync(elsewhere, f); }],
    ];
    for (const [label, nth, act] of cases) {
      forgetSubagents();
      const file = s.filePath("a1");
      rmSync(file, { force: true });
      rmSync(`${file}.aside`, { force: true });
      s.agent("a1");
      const hook = onOpen("agent-a1.jsonl", nth, () => act(file));
      let tasks: OmoTask[];
      try { tasks = stateOf(s).tasks; } finally { hook.restore(); }
      expect([label, hook.acted(), JSON.stringify(tasks).includes(at(30)), nth === 1 ? tasks : tasks.map((t) => t.status)]).toEqual([label, true, false, nth === 1 ? [] : ["running"]]);
    }
  });

  it.skipIf(process.platform === "win32")("reads nothing of a folder swapped for a link to another session's after its listing (#3363)", () => {
    const s = session();
    const out = makeOutside(outsideAgent("a1", endedOutside()));
    s.agent("a1", { description: "inside" });
    for (const [what, folder, target] of swapTargets(s, out)) {
      type Hook = { acted: () => boolean; restore: () => void };
      const atLook = (): Hook => {
        const { lstatSync: look } = fs;
        let acted = false;
        const spy = spyOn(fs, "lstatSync").mockImplementation(((p: string, o?: object) => { if (!acted && String(p).endsWith("/agent-a1.jsonl")) { acted = true; swapFolder(folder, target)(); } return look(p, o); }) as typeof look);
        return { acted: () => acted, restore: () => spy.mockRestore() };
      };
      const cases: Array<[string, () => Hook]> = [
        [`${what}, before the transcript's look`, atLook],
        [`${what}, before the transcript's open`, () => onOpen("agent-a1.jsonl", 1, swapFolder(folder, target))],
        ...(process.platform === "linux" ? [[`${what}, from the transcript's look until its open`, (): Hook => {
          const looked = atLook(), opened = onOpen("agent-a1.jsonl", 1, () => undefined, () => restoreFolders(folder));
          return { acted: () => looked.acted() && opened.acted(), restore: () => { looked.restore(); opened.restore(); } };
        }] as [string, () => Hook]] : []),
      ];
      for (const [label, hook] of cases) {
        forgetSubagents();
        const hooked = hook();
        let said: string;
        try { said = JSON.stringify(stateOf(s).tasks); } finally { hooked.restore(); restoreFolders(s.dir, s.sessionDir); }
        expect([label, hooked.acted(), said.includes("outside"), said.includes(at(30))]).toEqual([label, true, false, false]);
      }
    }
    forgetSubagents();
    expect(stateOf(s).tasks.map((t) => t.title)).toEqual(["inside"]);
  });

  it("reads no file whose identity is the one looked at only once rounded to a number (#3363)", () => {
    const s = session();
    const file = s.agent("a1");
    const { lstatSync: look, fstatSync: opened } = fs;
    const big = 2n ** 53n;
    const as = <T extends object>(stat: T, ino: bigint): T => Object.assign(Object.create(Object.getPrototypeOf(stat) as object) as T, stat, { ino: typeof (stat as { ino: unknown }).ino === "bigint" ? ino : Number(ino) });
    for (const replaced of [false, true]) {
      let looked = big + 1n;
      const looks = spyOn(fs, "lstatSync").mockImplementation(((p: string, o?: object) => { const st = look(p, o); return p === file && st ? as(st, looked) : st; }) as typeof look);
      const opens = spyOn(fs, "fstatSync").mockImplementation(((fd: number, o?: object) => as(opened(fd, o), big)) as typeof opened);
      let read: ReturnType<typeof readLines>;
      try { const seen = plain(file)!; if (replaced) looked = big; read = readLines(file, 0, seen, seen.size, () => undefined, false); } finally { looks.mockRestore(); opens.mockRestore(); }
      expect([replaced, read]).toEqual([replaced, { offset: 0, skipping: false, more: true, failed: true }]);
    }
  });

  it.skipIf(process.platform === "win32")("lists afresh after a folder swapped while it was read by its path, and skips none of its agents as old (#3363)", () => {
    const s = session();
    s.agent("a1", { description: "inside" });
    const { outsideSubagents } = makeOutside(outsideAgent("a1"));
    touch(join(outsideSubagents, "agent-a1.jsonl"), NOW - 2 * DAY_MS);
    const child = runChildScan(`
      const fs = require("node:fs"), look = fs.lstatSync, folder = process.env.SCAN_FOLDER; let swapped = false;
      fs.lstatSync = (p, ...r) => {
        if (p === "/proc/self/fd") throw Object.assign(new Error("no such folder"), { code: "ENOENT" });
        if (!swapped && String(p).endsWith("/agent-a1.jsonl")) { swapped = true; fs.renameSync(folder, folder + ".moved"); fs.symlinkSync(process.env.SCAN_OUTSIDE, folder); }
        return look(p, ...r);
      };
      const { claudeSubagentState } = await import(process.env.SCAN_MODULE);
      const now = Number(process.env.SCAN_NOW);
      const first = claudeSubagentState(process.env.SCAN_PARENT, true, now).tasks.map((t) => t.title);
      fs.rmSync(folder); fs.renameSync(folder + ".moved", folder);
      const next = claudeSubagentState(process.env.SCAN_PARENT, true, now).tasks.map((t) => t.title);
      console.log(JSON.stringify({ swapped, first, next }));
    `, { SCAN_PARENT: s.path, SCAN_FOLDER: s.dir, SCAN_OUTSIDE: outsideSubagents });
    expect([child.exitCode, child.stdout.toString().trim() || child.stderr.toString()]).toEqual([0, JSON.stringify({ swapped: true, first: [], next: ["inside"] })]);
  });

  it("an unreadable dispatch is no prompt, and no later instruction is taken for it", () => {
    const s = session();
    const file = s.agent("a1", { steps: [] });
    const later = ownUser(3, "a later instruction");
    for (const first of [ownUser(1, "x".repeat(70_000)), "{ torn dispatch\n", "[1]\n"]) {
      writeFileSync(file, first + assistant(2, [{ type: "text", text: "working" }]) + later);
      expect([first.slice(0, 16), detailOf(s.path, "a1")]).toMatchObject([first.slice(0, 16), { prompt: null, events: [{ kind: "text", text: "working" }], incomplete: true }]);
    }
    writeFileSync(file, ownUser(0, "caveat", { isMeta: true }) + ownUser(1, "the dispatch") + later);
    expect(detailOf(s.path, "a1")).toMatchObject({ prompt: "the dispatch", incomplete: false });
    writeFileSync(file, ownUser(1, "y".repeat(300_000)) + later);
    expect(detailOf(s.path, "a1")).toMatchObject({ prompt: null, events: [], incomplete: true, truncated: true });
  });

  it("answers only a file that is this session's agent's own", () => {
    const s = session();
    const file = s.agent("a1", { steps: [] });
    const dispatch = { type: "user", timestamp: at(1), message: { role: "user", content: "secret dispatch" } };
    const cases: Array<[string, string]> = [
      ["another session", json({ isSidechain: true, sessionId: "22222222-2222-4222-8222-222222222222", agentId: "a1", ...dispatch })],
      ["another agent", json({ isSidechain: true, sessionId: SESSION, agentId: "b9", ...dispatch })],
      ["the main thread", json({ isSidechain: false, sessionId: SESSION, agentId: "a1", ...dispatch })],
      ["no identity", json(dispatch)],
      ["a foreign record after its own", own(dispatch) + json({ isSidechain: true, sessionId: SESSION, agentId: "b9", type: "attachment", timestamp: at(3) })],
    ];
    for (const [label, records] of cases) {
      writeFileSync(file, records + assistant(2, [{ type: "text", text: "secret prose" }]));
      expect([label, backgroundAgentDetail(s.path, "a1")]).toEqual([label, { refusal: "not_found" }]);
    }
    writeFileSync(file, own(dispatch));
    expect(detailOf(s.path, "a1").prompt).toBe("secret dispatch");
    writeFileSync(s.metaPath("a1"), JSON.stringify({ description: "no type", toolUseId: "toolu_a1" }));
    expectRefusal(s.path, "a1", "not_found");
    s.bash("b1", 4, { description: "Run the suite" });
    s.agent("b1", { steps: [] });
    expect([backgroundCommand(s.path, "b1"), backgroundCommand(s.path, "a1")]).toEqual([true, false]);
  });

  it.skipIf(process.platform === "win32")("refuses a folder swapped for a link between the look and the open", () => {
    const s = session();
    writeFileSync(s.agent("a1", { description: "inside", steps: [] }), ownUser(1, "inside dispatch"));
    const out = makeOutside(outsideAgent("a1", ownUser(1, "outside secret")));
    const whens: Array<[string, (path: string, index: number) => boolean]> = [
      ["before the first open", (_p, i) => i === 0],
      ["before the transcript's open", (p) => p.endsWith("agent-a1.jsonl")],
    ];
    expect(detailOf(s.path, "a1").prompt).toBe("inside dispatch");
    for (const [whenLabel, when] of whens) {
      for (const [what, folder, target] of swapTargets(s, out)) {
        const label = `${what}, ${whenLabel}`;
        let opens = 0, swapped = false;
        let read: ReturnType<typeof backgroundAgentDetail>;
        try {
          read = withDetailIo({ onOpen: (p) => { if (!swapped && when(p, opens++)) { swapped = true; swapFolder(folder, target)(); } } }, () => backgroundAgentDetail(s.path, "a1"));
        } finally { restoreFolders(s.dir, s.sessionDir); }
        expect([label, swapped, "refusal" in read]).toEqual([label, true, true]);
        expect(JSON.stringify(read)).not.toContain("outside");
      }
    }
    expect(detailOf(s.path, "a1").prompt).toBe("inside dispatch");
  });

  it.skipIf(process.platform === "win32")("refuses a file moved or replaced while it is read, and a read that fails, as unavailable", () => {
    const s = session();
    const file = s.agent("a1", { description: "inside", steps: [] });
    const meta = s.metaPath("a1");
    writeFileSync(file, ownUser(1, "inside dispatch"));
    const outside = temps.make("herdr-subagents-moved-");
    const during = (name: string, act: () => void) => {
      let acted = false;
      const read = withDetailIo({ beforeRead: (opened) => { if (!acted && opened?.endsWith(name)) { acted = true; act(); } } }, () => backgroundAgentDetail(s.path, "a1"));
      return [acted, read];
    };
    for (const [path, replacement] of [[file, ownUser(1, "moved")], [meta, JSON.stringify({ agentType: "x" })]] as const) {
      const backup = join(outside, `${basename(path)}.moved`);
      expect(during(basename(path), () => { renameSync(path, backup); writeFileSync(path, replacement); })).toEqual([true, { refusal: "unavailable" }]);
      renameSync(backup, path);
    }
    for (const name of ["agent-a1.meta.json", "agent-a1.jsonl"]) {
      expect(during(name, () => { throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" }); })).toEqual([true, { refusal: "unavailable" }]);
    }
    if (process.getuid?.() !== 0) {
      for (const folder of [s.sessionDir, s.dir]) {
        chmodSync(folder, 0o000);
        try { expectRefusal(s.path, "a1", "unavailable"); } finally { chmodSync(folder, 0o755); }
      }
    }
    const claimed = join(outside, "claimed.jsonl");
    writeFileSync(claimed, ownUser(1, "linked secret"));
    renameSync(file, `${file}.real`);
    symlinkSync(claimed, file);
    try { expectRefusal(s.path, "a1", "not_found"); } finally { rmSync(file); renameSync(`${file}.real`, file); }
    expect(detailOf(s.path, "a1").prompt).toBe("inside dispatch");
  });

  it("metadata-only details stay unchanged", () => {
    const s = session();
    s.agent("a1", { description: "Review the parser", type: "reviewer", steps: [[1, 10], [2, 30]] });
    const before = [...subagentDetails(s.path, ["a1"])];
    expect(before).toEqual([["a1", { title: "Review the parser", agent: "reviewer" }]]);
    expect(detailOf(s.path, "a1").events.length).toBeGreaterThan(0);
    expect([...subagentDetails(s.path, ["a1"])]).toEqual(before);
    expect(Object.keys(claudeSubagents(s.path, true, NOW)[0]!).sort()).toEqual(["category", "detail_kind", "ended_at", "id", "model", "started_at", "status", "title", "tokens", "tool_calls", "turns"]);
  });
});

describe("taskNotification", () => {
  it("does not report a truncated envelope as completed", () => {
    expect(taskNotification('<task-notification><task-id>a1</task-id><status>completed</status><summary>Agent "review" finished</summary>')).toBeNull();
  });

  it("reads a block, its result to the last closing tag", () => {
    expect(taskNotification(noticeBlock("a", { toolUseId: null, status: "stopped", summary: 'Agent "x" was stopped by Claude', result: "see </result> here" }))).toEqual({
      taskId: "a", toolUseId: null, status: "cancelled", summary: 'Agent "x" was stopped by Claude', result: "see </result> here", agent: true,
    });
    expect(taskNotification("hello")).toBeNull();
  });
});

describe("ClaudeSubagentStatus", () => {
  const withWaits = (resolve: StatusOptions["resolve"], options: Omit<Partial<StatusOptions>, "resolve"> = {}) => {
    const now = options.now ?? (() => NOW);
    const waits = new BackgroundWait(now);
    const status = makeStatus({ resolve, now, onReset: (id) => waits.reset(id), onChange: (id, _, running, prompt) => { waits.running(id, running, prompt); }, ...options });
    return { status, waits };
  };

  it("keeps task-list reads bound to a pane lifetime across process replacement and close/reopen", async () => {
    const s = session();
    let pid = 1, now = NOW;
    const status = makeStatus({ resolve: async () => ({ path: s.path, startedAt: null, pid }), pid: async () => pid, now: () => now, refreshMs: 1000 });
    await status.refresh([makePane()]);
    const first = status.sessionOf("p1")!.read;
    expect(typeof first).toBe("number");
    now += 1000;
    await status.refresh([makePane()]);
    expect(status.sessionOf("p1")!.read).toBe(first);
    pid++;
    now += 1000;
    await status.refresh([makePane()]);
    const replaced = status.sessionOf("p1")!.read;
    expect(replaced).not.toBe(first);
    await status.refresh([]);
    await status.refresh([makePane()]);
    const reopened = status.sessionOf("p1")!.read;
    expect(reopened).not.toBe(replaced);
    await status.refresh([makePane("p1", "claude", "s2")]);
    expect(status.sessionOf("p1")!.read).not.toBe(reopened);
  });

  it("adopts a delayed transcript without losing the observed rest or renewing its deadline", async () => {
    for (const order of ["early", "late", "baseline", "expired"] as const) {
      const s = session();
      s.prompt(1); s.bash("suite", 2);
      let now = NOW;
      const pending = Promise.withResolvers<{ path: string; startedAt: null }>();
      const { status, waits } = withWaits(() => pending.promise, { now: () => now });
      waits.status("p1", order === "baseline" ? "done" : "working");
      const refresh = status.refresh([makePane()]);
      if (order === "early") { pending.resolve({ path: s.path, startedAt: null }); await refresh; }
      status.poll("p1");
      waits.status("p1", "done");
      now += order === "expired" ? WAIT_LIMIT_MS : WAIT_LIMIT_MS - 1;
      if (order !== "early") { pending.resolve({ path: s.path, startedAt: null }); await refresh; }
      waits.tick();
      expect(status.countOf("p1")).toBe(1);
      expect(waits.waiting("p1")).toBe(order === "early" || order === "late");
      now++;
      waits.tick();
      expect(waits.waiting("p1")).toBe(false);
      status.stop();
    }
  });

  it("forgets old transition evidence when a session changes during discovery, but keeps the new session's observations", async () => {
    const s = session();
    s.prompt(1); s.bash("suite", 2);
    const pending = Promise.withResolvers<{ path: string; startedAt: null }>();
    const { status, waits } = withWaits(() => pending.promise);
    const first = status.refresh([makePane("p1", "claude", "s1")]);
    waits.status("p1", "working"); waits.status("p1", "done");
    const next = status.refresh([makePane("p1", "claude", "s2")]);
    pending.resolve({ path: s.path, startedAt: null });
    await Promise.all([first, next]);
    expect(status.countOf("p1")).toBe(1);
    expect(waits.waiting("p1")).toBe(false);
    waits.status("p1", "working"); waits.status("p1", "done");
    expect(waits.waiting("p1")).toBe(true);
    await status.refresh([makePane("p1", "claude", "s3")]);
    expect(status.countOf("p1")).toBe(1);
    expect(waits.waiting("p1")).toBe(false);
  });

  it("retains the latest pane status, but no old hold, across asynchronous process replacement", async () => {
    for (const latest of ["working", "done"] as const) {
      const s = session();
      s.prompt(1); s.bash("suite", 2);
      let now = NOW, pid = 1;
      const replacement = Promise.withResolvers<{ path: string; startedAt: number; pid: number }>();
      const { status, waits } = withWaits(
        () => pid === 1 ? Promise.resolve({ path: s.path, startedAt: Date.parse(at(0)), pid }) : replacement.promise,
        { pid: async () => pid, now: () => now, refreshMs: 1000 },
      );
      await status.refresh([makePane()]);
      waits.status("p1", "working"); waits.status("p1", "done");
      expect(waits.waiting("p1")).toBe(true);
      now += 1000; pid = 2;
      const refreshing = status.refresh([makePane()]);
      waits.status("p1", latest);
      replacement.resolve({ path: s.path, startedAt: Date.parse(at(0)) + 1, pid });
      await refreshing;
      expect(status.countOf("p1")).toBe(1);
      expect(waits.waiting("p1")).toBe(false);
      waits.seed("p1", latest === "working" ? "done" : "working");
      now += 1000;
      waits.status("p1", "done");
      expect(waits.waiting("p1")).toBe(latest === "working");
      now += WAIT_LIMIT_MS - 1;
      waits.tick();
      expect(waits.waiting("p1")).toBe(latest === "working");
      now++;
      waits.tick();
      expect(waits.waiting("p1")).toBe(false);
      status.stop();
    }
  });

  it("rereads a same-size replaced parent and a replaced subagent directory", async () => {
    const s = session();
    const old = Date.now() - 5000, now = Date.now() + 5000;
    const launch = (id: string) => json({ type: "user", timestamp: at(1), toolUseResult: { backgroundTaskId: id }, message: { content: [] } });
    writeFileSync(s.path, launch("one"));
    touch(s.path, old);
    const status = statusFor(s, { now: () => now });
    await status.refresh([makePane()]);
    status.poll();
    expect(status.countOf("p1")).toBe(1);
    writeFileSync(`${s.path}.new`, launch("two")); touch(`${s.path}.new`, old); renameSync(`${s.path}.new`, s.path);
    status.poll();
    s.notify("two", 3, { summary: "Background command ended" });
    status.poll();
    expect(status.countOf("p1")).toBe(0);
    s.agent("a1"); touch(s.dir, old);
    status.poll(); status.poll();
    expect(status.countOf("p1")).toBe(1);
    const replaceDir = (suffix: string, toolUseId?: string) => {
      renameSync(s.dir, `${s.dir}.${suffix}`); mkdirSync(s.dir);
      s.agent("a2", toolUseId ? { toolUseId } : {}); s.agent("a3");
      touch(s.metaPath("a2"), old); touch(s.dir, old);
      status.poll();
      expect(status.countOf("p1")).toBe(2);
    };
    replaceDir("old");
    s.toolUse(1, "toolu_a2", "Agent"); s.toolResult(4, "toolu_a2", "done");
    status.poll();
    expect(status.countOf("p1")).toBe(1);
    replaceDir("second", "toolu_b2");
    rmSync(s.metaPath("a2"));
    status.poll();
    expect(status.countOf("p1")).toBe(1);
  });

  it("expires unchanged agent files exactly after a day, while newer agents remain counted", async () => {
    const s = session();
    const old = Date.now() - 5000;
    for (const [id, stamp] of [["old", old], ["new", old + 2000]] as const) touch(s.agent(id), stamp);
    let now = old + 10000;
    const status = statusFor(s, { now: () => now });
    await status.refresh([makePane()]);
    status.poll();
    expect(status.countOf("p1")).toBe(2);
    now = old + DAY_MS;
    status.poll();
    expect(status.countOf("p1")).toBe(2);
    now++;
    status.poll();
    expect(status.countOf("p1")).toBe(1);
    expect(claudeSubagents(s.path, true, now).map((t) => t.id)).toEqual(["new"]);
  });

  it("counts a Claude pane's running subagents and says only when the count changes", async () => {
    const s = session();
    s.agent("a1", { steps: [[1, 1]] }); s.agent("a2", { steps: [[1, 1]] });
    const told: [string, number][] = [], looked: string[] = [];
    const status = makeStatus({ resolve: async (p) => { looked.push(p.pane_id); return { path: s.path, startedAt: null }; }, onChange: (p, r) => told.push([p, r]) });
    await status.refresh([makePane("p1", "claude"), makePane("p2", "codex"), makePane("p3", null)]);
    expect(told).toEqual([["p1", 2]]);
    expect(status.countOf("p1")).toBe(2);
    await status.refresh([makePane("p1", "claude"), makePane("p2", "codex")]);
    status.poll();
    s.notify("a1", 3);
    status.poll();
    expect(looked).toEqual(["p1"]);
    expect(told).toEqual([["p1", 2], ["p1", 1]]);
    expect(status.countOf("p2")).toBe(0);
    expect(status.sessionOf("p2")).toBeNull();
  });

  it("reads a pane that stopped running Claude as having nothing running, and its subagents as lost", async () => {
    const s = session();
    s.agent("a1", { steps: [[1, 1]] });
    const told: [string, number][] = [];
    const status = statusFor(s, { onChange: (p, r) => told.push([p, r]) });
    await status.refresh([makePane("p1", "claude")]);
    expect(status.sessionOf("p1")).toEqual({ path: s.path, live: true, startedAt: null, read: expect.any(Number) });
    await status.refresh([makePane("p1", null)]);
    expect(told).toEqual([["p1", 1], ["p1", 0]]);
    expect(status.sessionOf("p1")).toEqual({ path: s.path, live: false, startedAt: null, read: expect.any(Number) });
    await status.refresh([]);
    expect(status.sessionOf("p1")).toBeNull();
  });

  it("looks again when the pane's session changes, and for a transcript that was not there yet", async () => {
    const s = session();
    s.agent("a1", { steps: [[1, 1]] });
    let calls = 0, now = 0;
    const status = makeStatus({ resolve: async () => (++calls === 1 ? null : { path: s.path, startedAt: null }), now: () => now, refreshMs: 1000 });
    await status.refresh([makePane()]);
    expect([calls, status.sessionOf("p1")]).toEqual([1, null]);
    await status.refresh([makePane()]);
    expect(calls).toBe(1);
    now = 1000;
    await status.refresh([makePane()]);
    expect([calls, status.countOf("p1")]).toEqual([2, 1]);
    await status.refresh([makePane("p1", "claude", "s2")]);
    expect([calls, status.countOf("p1")]).toEqual([3, 1]);
  });

  describe("a /loop wakeup's fire (#3494)", () => {
    /**
     * Self-resumed scheduled prompt (`loop` false -> `schedule_wakeup`) and background-task notice prompt, with the
     * keys Claude Code 2.1.296-2.1.321 writes on them.
     */
    const resumes = (s: Session, minute: number, loop = true, written = at(minute), keys: "both" | "turnOrigin" | "wakeupSource" = "both") => s.parent({
      type: "user", isMeta: true, isSidechain: false, permissionMode: "auto", promptSource: "system", queuePriority: "later",
      ...(keys === "wakeupSource" ? {} : { turnOrigin: "scheduled" }), ...(keys === "turnOrigin" ? {} : { wakeupSource: loop ? "loop_wakeup" : "schedule_wakeup" }),
      scheduledTaskId: "591b6f5a", scheduledFireId: "0b6c1d7e", timestamp: written,
      message: { role: "user", content: "check the deploy" },
    });
    const noticeXml = (id = "bq1") => noticeBlock(id, { summary: 'Background command "bun test" completed (exit code 0)' });
    const queued = (s: Session, minute: number) => s.parent({ type: "queue-operation", operation: "enqueue", timestamp: at(minute), content: noticeXml() });
    const taken = (s: Session, minute: number) => s.parent({ type: "queue-operation", operation: "dequeue", timestamp: at(minute) });
    const noticePrompt = (s: Session, minute: number, written = at(minute)) => s.parent({
      type: "user", isSidechain: false, origin: { kind: "task-notification" }, permissionMode: "auto", turnOrigin: "task_notification", timestamp: written,
      message: { role: "user", content: noticeXml() },
    });
    const notices = (s: Session, minute: number) => { queued(s, minute); taken(s, minute); noticePrompt(s, minute); };

    const withLoop = async (
      fn: (ctx: { s: Session; status: ClaudeSubagentStatus; told: boolean[]; clock: { now: number }; poll: (expected?: boolean) => boolean; nowHold: (expected?: boolean) => boolean; expire: (leftMs: number, expectedTold?: boolean[]) => void }) => Promise<void> | void,
      options: { beforeTrack?: (s: Session) => void; initialNow?: number; skipSetup?: boolean } = {},
    ) => {
      const s = session();
      if (!options.skipSetup) { s.prompt(1); s.rest(2); }
      options.beforeTrack?.(s);
      const clock = { now: options.initialNow ?? NOW };
      const told: boolean[] = [];
      const status = new ClaudeSubagentStatus({ resolve: async () => ({ path: s.path, startedAt: null }), onChange: () => { told.push(status.loopHolds("p1")); }, now: () => clock.now });
      await status.refresh([makePane()]);
      const poll = (expected?: boolean) => { status.poll(); const held = status.loopHolds("p1"); if (expected !== undefined) expect(held).toBe(expected); return held; };
      const nowHold = (expected?: boolean) => { const held = status.loopHoldsNow("p1"); if (expected !== undefined) expect(held).toBe(expected); return held; };
      const expire = (leftMs: number, expectedTold?: boolean[]) => {
        clock.now += leftMs - 1;
        poll(true);
        clock.now += 1;
        expect(status.loopHolds("p1")).toBe(false);
        status.poll();
        if (expectedTold) expect(told).toEqual(expectedTold);
      };
      try { await fn({ s, status, told, clock, poll, nowHold, expire }); } finally { status.stop(); }
    };

    const HERDR_WORDS: ((status: ClaudeSubagentStatus) => void)[] = [
      (st) => { st.quiet("p1", true); st.busy("p1", "herdr"); },
      (st) => { st.quiet("p1", true); st.busy("p1", "herdr"); st.quiet("p1", true); },
      (st) => { st.quiet("p1", false); st.busy("p1", "herdr"); st.quiet("p1", true); },
      (st) => st.busy("p1", "chat", Date.parse(at(3))),
    ];
    const EXTRA_HERDR_WORDS: ((status: ClaudeSubagentStatus) => void)[] = [
      (st) => { st.quiet("p1", true); st.busy("p1", "herdr"); st.quiet("p1", true); st.busy("p1", "herdr"); },
      (st) => { st.quiet("p1", true); st.busy("p1", "herdr"); st.busy("p1", "herdr"); st.quiet("p1", true); },
    ];

    it.each([
      ["a fire written after the first read", (s: Session) => s.fire(3), undefined],
      ["the prompt of a notice's turn", (s: Session) => noticePrompt(s, 3), (s: Session) => { queued(s, 3); taken(s, 3); }],
    ] as const)("holds the queue from %s to the resumed turn's rest, whatever herdr reads the pane as", (_label, trigger, beforeTrigger) =>
      withLoop(({ s, status, told, poll }) => {
        if (beforeTrigger) { beforeTrigger(s); status.poll(); }
        expect(status.loopHolds("p1")).toBe(false);
        trigger(s); poll(true);
        status.quiet("p1", false); status.quiet("p1", true); poll(true);
        s.answer(4); poll(true);
        s.rest(4); poll(false);
        expect(told).toEqual([false, true, false]);
      }));

    it("takes a fire found written long before the first read for history, and holds on the next one", () =>
      withLoop(({ s, status, poll }) => {
        expect(status.loopHolds("p1")).toBe(false);
        s.answer(4); poll(false);
        s.rest(5); s.fire(6); poll(true);
      }, { beforeTrack: (s) => s.fire(3) }));

    it("holds on a fire written a moment before the first read, for what is left of its time by its own timestamp", () =>
      withLoop(({ status, told, poll, expire }) => {
        expect(status.loopHolds("p1")).toBe(true);
        expect(told).toEqual([true]);
        status.quiet("p1", true); poll(true);
        expire(LOOP_HOLD_MS - 20_000, [true, false]);
      }, { beforeTrack: (s) => s.firedAt(NOW - 20_000) }));

    it("ends the hold of a fire found at the first read at its turn's rest, not when herdr tells that turn", () =>
      withLoop(({ s, status, told, poll }) => {
        expect(status.loopHolds("p1")).toBe(true);
        status.quiet("p1", true); status.busy("p1", "herdr"); status.quiet("p1", true);
        poll(true);
        expect(told.at(-1)).toBe(true);
        s.rest(3); poll(false);
        expect(told.at(-1)).toBe(false);
      }, { beforeTrack: (s) => s.firedAt(NOW - 1000) }));

    it("holds on a fire found at the first read though herdr said the pane works since the server started", async () => {
      for (const heard of ["before", "after"] as const) {
        for (const end of ["rest", "time"] as const) {
          const s = session();
          s.prompt(1); s.rest(2); s.firedAt(NOW - 1000);
          let found = heard === "after", now = NOW;
          const told: boolean[] = [];
          const status = makeStatus({ resolve: async () => found ? { path: s.path, startedAt: null } : null, onChange: () => { told.push(status.loopHolds("p1")); }, now: () => now });
          await status.refresh([makePane()]);
          try {
            status.quiet("p1", false); status.busy("p1", "herdr");
            if (!found) { found = true; now += 5000; await status.refresh([makePane()]); expect(status.sessionOf("p1")?.path).toBe(s.path); }
            expect(status.loopHolds("p1")).toBe(true); expect(told.at(-1)).toBe(true);
            status.quiet("p1", true); status.busy("p1", "herdr"); status.poll();
            expect(status.loopHolds("p1")).toBe(true);
            if (end === "rest") s.rest(3); else now = NOW - 1000 + LOOP_HOLD_MS;
            status.poll();
            expect(status.loopHolds("p1")).toBe(false); expect(told.at(-1)).toBe(false);
          } finally { status.stop(); }
        }
      }
    });

    it("takes a fire found at the first read for history once it is as old as LOOP_HOLD_MS, or tells no time", async () => {
      for (const written of [NOW - LOOP_HOLD_MS, null]) {
        await withLoop(({ status, told }) => { expect(status.loopHolds("p1")).toBe(false); expect(told).toEqual([false]); }, { beforeTrack: (s) => s.firedAt(written) });
      }
    });

    it("holds no longer than LOOP_HOLD_MS from the first read on a fire dated ahead of this PC's clock", () =>
      withLoop(({ status, expire }) => {
        expect(status.loopHolds("p1")).toBe(true);
        expire(LOOP_HOLD_MS, [true, false]);
      }, { beforeTrack: (s) => s.firedAt(NOW + 60 * 60 * 1000) }));

    it.each([
      ["holds no longer than LOOP_HOLD_MS past the poll that finds this PC's clock set back since the hold began", [[0, 10 * 60_000, LOOP_HOLD_MS]]],
      ["ends a hold a minute after the poll that finds the clock set back to before it began, and one set back by less a minute after it began by the clock as it is", [
        [10_000, 30_000, LOOP_HOLD_MS], [59_000, 59_001, LOOP_HOLD_MS],
        [50_000, 40_000, LOOP_HOLD_MS - 10_000], [59_000, 58_000, LOOP_HOLD_MS - 1000],
      ]],
    ] as const)("%s", async (_title, steps) => {
      for (const [into, back, left] of steps) {
        await withLoop(({ s, status, clock, poll, expire }) => {
          s.fire(3);
          if (into > 0) { status.poll(); clock.now += 500; status.poll(); clock.now += into - 500; }
          poll(true);
          clock.now -= back;
          poll(true);
          expire(left, [false, true, false]);
        });
      }
    });

    it.each([
      ["fire", [NOW, Date.now() + 5000], (s: Session) => s.fire(3), true],
      ["notice", [Date.now() + 5000], (s: Session) => notices(s, 3), false],
    ] as const)("brings no hold back for a %s when this PC's clock is set back after the hold ran out its time", async (_kind, initialNows, trigger, recheck) => {
      for (const initialNow of initialNows) {
        await withLoop(({ s, status, told, clock, poll }) => {
          trigger(s); poll(true);
          clock.now += LOOP_HOLD_MS; poll(false);
          expect(told).toEqual([false, true, false]);
          clock.now += 4000; status.poll();
          clock.now += 6000; status.poll();
          clock.now -= 10 * 60_000;
          expect(status.loopHolds("p1")).toBe(false);
          poll(false);
          expect(status.loopHoldsNow("p1")).toBe(false);
          if (recheck) {
            clock.now += 9 * 60_000 + 30_000; poll(false);
            expect(told).toEqual([false, true, false]);
            s.fire(4); poll(true);
            expect(told).toEqual([false, true, false, true]);
          } else {
            expect(told).toEqual([false, true, false]);
          }
        }, { initialNow });
      }
    });

    it.each([
      ["fire", (s: Session) => s.fire(3)],
      ["notice", (s: Session) => notices(s, 3)],
    ] as const)("lets go by itself, and says so, once no rest was written for LOOP_HOLD_MS (%s)", (_kind, trigger) =>
      withLoop(({ s, status, told, clock, poll }) => {
        trigger(s); status.poll();
        clock.now += LOOP_HOLD_MS - 1; poll(true);
        const before = told.length;
        clock.now += 1;
        expect(status.loopHolds("p1")).toBe(false);
        status.poll();
        expect(told.slice(before)).toEqual([false]);
        s.answer(4); poll(false);
      }));

    it("keeps the hold through a new lookup of the pane's session, and says it is over though that lookup came before any poll found it so", () =>
      withLoop(async ({ s, status, told, clock }) => {
        s.fire(3); status.poll();
        expect(told.at(-1)).toBe(true);
        const before = status.sessionOf("p1");
        clock.now += 30_000;
        await status.refresh([makePane()]);
        expect(status.sessionOf("p1")).toEqual(before);
        expect(status.loopHolds("p1")).toBe(true);
        expect(told.at(-1)).toBe(true);
        clock.now = NOW + LOOP_HOLD_MS;
        await status.refresh([makePane()]);
        expect(status.sessionOf("p1")).toEqual(before);
        expect(told.at(-1)).toBe(false);
      }));

    it.each([
      ["fire", [...HERDR_WORDS, ...EXTRA_HERDR_WORDS], ["rest", "short"] as const, (s: Session) => s.fire(5), (s: Session) => resumes(s, 5)],
      ["notice", HERDR_WORDS, ["rest"] as const, (s: Session) => notices(s, 5), undefined],
    ] as const)("holds on %s to the resumed turn's rest or its time, whatever herdr says of the pane and whenever it says it", async (_kind, words, befores, trigger, afterTrigger) => {
      for (const say of words) {
        for (const before of befores) {
          for (const said of ["before", "unpolled", "after"] as const) {
            for (const end of ["rest", "time"] as const) {
              await withLoop(({ s, status, told, clock, poll }) => {
                if (before === "short") { s.prompt(3); s.rest(4); }
                if (said === "before") say(status);
                trigger(s);
                if (said === "unpolled") say(status);
                status.poll();
                if (said === "after") say(status);
                poll(true);
                expect(told.at(-1)).toBe(true);
                afterTrigger?.(s);
                s.answer(5); poll(true);
                if (end === "rest") s.rest(6); else clock.now += LOOP_HOLD_MS;
                poll(false);
                expect(told.at(-1)).toBe(false);
              });
            }
          }
        }
      }
    });

    it("holds on the second of two loops due together: its prompt follows the first loop turn's rest with no fire between", () =>
      withLoop(({ s, status, told, poll }) => {
        s.fire(3); s.fire(3); resumes(s, 3); poll(true);
        s.answer(4); s.rest(4); poll(false);
        resumes(s, 4); poll(true);
        status.quiet("p1", true); poll(true);
        s.rest(5); poll(false);
        expect(told).toEqual([false, true, false, true, false]);
      }));

    it.each([
      ["what resumes after a loop turn", [(s: Session) => resumes(s, 3.2), (s: Session) => s.fire(3.2)], (s: Session) => { s.fire(3); s.fire(3); resumes(s, 3); }],
      ["the next notice's turn", [(s: Session) => notices(s, 3.2)], (s: Session) => notices(s, 3)],
    ] as const)("holds anew, for its full time, on %s after one that wrote no rest", async (_label, seconds, first) => {
      for (const second of seconds) {
        await withLoop(({ s, status, told, clock, poll }) => {
          first(s); s.answer(3); poll(true);
          clock.now += 12_000; second(s); status.poll();
          clock.now = NOW + LOOP_HOLD_MS; poll(true);
          clock.now = NOW + 12_000 + LOOP_HOLD_MS - 1;
          expect(status.loopHolds("p1")).toBe(true);
          clock.now += 1;
          expect(status.loopHolds("p1")).toBe(false);
          status.poll();
          expect(told).toEqual([false, true, false]);
        });
      }
    });

    it("holds on a scheduled task that is no loop from its fire, until its rest or its time", async () => {
      for (const end of ["rest", "time"] as const) {
        await withLoop(({ s, told, clock, poll }) => {
          s.parent({ type: "system", subtype: "scheduled_task_fire", isSidechain: false, timestamp: at(3), taskId: "7c2e9a10" });
          poll(true);
          resumes(s, 3, false); poll(true);
          if (end === "rest") s.rest(4); else clock.now += LOOP_HOLD_MS;
          poll(false);
          expect(told).toEqual([false, true, true, false]);
        });
      }
    });

    it("holds nothing on a fire that is a subagent's, however its line is spaced, or that is no system entry", () =>
      withLoop(({ s, poll }) => {
        s.fire(3, { isSidechain: true });
        appendFileSync(s.path, `{"type":"system","subtype":"scheduled_task_fire","isSidechain": true,"timestamp":"${at(3)}","taskId":"591b6f5a"}\n`);
        s.fire(3, { type: "attachment" });
        poll(false);
        s.fire(3);
        poll(true);
      }));

    it("tells a self-resumed turn's prompt by either of its keys", async () => {
      for (const keys of ["turnOrigin", "wakeupSource"] as const) {
        for (const loop of [true, false]) {
          await withLoop(({ s, poll }) => { resumes(s, 3, loop, at(3), keys); poll(true); });
        }
      }
    });

    it.each([
      ["self-resumed turn's prompt", (s: Session, written: string) => resumes(s, 3, true, written)],
      ["prompt of a notice's turn", (s: Session, written: string) => { queued(s, 3); taken(s, 3); noticePrompt(s, 3, written); }],
    ] as const)("holds on a %s found at the first read as on a fire: by its own age", async (_label, writeAtAge) => {
      for (const [age, held] of [[20_000, true], [LOOP_HOLD_MS, false]] as const) {
        await withLoop(({ status }) => { expect(status.loopHolds("p1")).toBe(held); }, { beforeTrack: (s) => writeAtAge(s, new Date(NOW - age).toISOString()) });
      }
    });

    it.each([
      ["holds anew on a later wakeup though the turn the one before resumed wrote no rest", ["a turn", "nothing"] as const, (s: Session, clock: { now: number }) => { clock.now += LOOP_HOLD_MS; }, 8, false],
      ["ends a wakeup at its rest: what resumes next holds anew, though that turn wrote nothing else", ["nothing"] as const, (s: Session) => s.rest(3), 3.1, true],
    ] as const)("%s", async (_title, befores, finish, nextMin, nextLoop) => {
      for (const before of befores) {
        for (const next of ["fire", "prompt"] as const) {
          await withLoop(({ s, status, told, clock, poll }) => {
            s.fire(3);
            if (before === "a turn") { resumes(s, 3); s.answer(3); }
            status.poll();
            finish(s, clock); poll(false);
            if (next === "fire") s.fire(nextMin); else resumes(s, nextMin, nextLoop);
            poll(true);
            expect(told).toEqual([false, true, false, true]);
          });
        }
      }
    });

    it.each([
      ["self-resumed prompt", (() => {
        const scheduled = { turnOrigin: "scheduled", wakeupSource: "loop_wakeup" };
        return [
          (s: Session) => s.user(3, 'why "turnOrigin":"scheduled" and "wakeupSource":"loop_wakeup"?', { permissionMode: "default", origin: { kind: "human" }, turnOrigin: "human" }),
          (s: Session) => s.user(3, "and this?", { permissionMode: "default", origin: { kind: "human" }, turnOrigin: "human", attached: scheduled }),
          (s: Session) => s.user(3, "check", { isSidechain: true, isMeta: true, ...scheduled }),
          (s: Session) => appendFileSync(s.path, `{"type":"user","isSidechain": true,"isMeta":true,"turnOrigin":"scheduled","wakeupSource":"loop_wakeup","timestamp":"${at(3)}","message":{"role":"user","content":"check"}}\n`),
          (s: Session) => s.assistant(3, [{ type: "text", text: "on it" }], scheduled),
          (s: Session) => s.parent({ type: "api-request", ...scheduled, timestamp: at(3), params: { messages: [{ type: "user" }] } }),
        ];
      })(), (s: Session) => resumes(s, 3)],
      ["notice's turn", [
        (s: Session) => queued(s, 3),
        (s: Session) => taken(s, 3),
        (s: Session) => s.parent({ type: "attachment", timestamp: at(3), attachment: { type: "queued_command", commandMode: "task-notification", prompt: noticeXml() } }),
        (s: Session) => s.user(3, noticeXml(), { isSidechain: false, origin: { kind: "task-notification" }, permissionMode: "auto" }),
        (s: Session) => s.user(3, noticeXml(), { isMeta: true }),
        (s: Session) => s.user(3, 'why "turnOrigin":"task_notification"?', { permissionMode: "default", origin: { kind: "human" }, turnOrigin: "human" }),
        (s: Session) => s.user(3, "and this?", { permissionMode: "default", origin: { kind: "human" }, turnOrigin: "human", attached: { turnOrigin: "task_notification" } }),
        (s: Session) => s.user(3, "the build is green", { isMeta: true, isSidechain: false, origin: { kind: "peer" }, permissionMode: "auto", turnOrigin: "peer" }),
        (s: Session) => s.user(3, "next", { isSidechain: false, permissionMode: "auto", turnOrigin: "sdk" }),
        (s: Session) => s.user(3, noticeXml(), { isSidechain: true, origin: { kind: "task-notification" }, turnOrigin: "task_notification" }),
        (s: Session) => appendFileSync(s.path, `{"type":"user","isSidechain": true,"turnOrigin":"task_notification","timestamp":"${at(3)}","message":{"role":"user","content":"notice"}}\n`),
        (s: Session) => s.assistant(3, [{ type: "text", text: "on it" }], { turnOrigin: "task_notification" }),
        (s: Session) => s.parent({ type: "api-request", turnOrigin: "task_notification", timestamp: at(3), params: { messages: [{ type: "user" }] } }),
      ], (s: Session) => noticePrompt(s, 3)],
    ] as const)("takes the keys of a %s only from the session's own entry, not from words that quote them", (_label, writes, valid) =>
      withLoop(({ s, status, poll }) => {
        for (const write of writes) { write(s); poll(false); s.rest(3); status.poll(); }
        valid(s); poll(true);
      }));

    it("holds on a fire written to the file that took the transcript's place, by what that file says alone", () =>
      withLoop(({ s, status, told, poll }) => {
        expect(status.loopHolds("p1")).toBe(false);
        copyFileSync(s.path, `${s.path}.new`); renameSync(`${s.path}.new`, s.path);
        poll(false);
        s.rest(4); s.fire(5); poll(true);
        s.rest(6); poll(false);
        expect(told.at(-1)).toBe(false);
      }, { beforeTrack: (s) => s.fire(3) }));

    it.each([
      ["fire", (s: Session) => s.fire(3), true],
      ["notice", (s: Session) => notices(s, 3), false],
    ] as const)("reads a %s hold begun or ended since the pane's last poll, and tells of it", (_kind, trigger, checkExpiry) =>
      withLoop(({ s, status, told, clock, nowHold }) => {
        if (checkExpiry) nowHold(false);
        trigger(s);
        expect(status.loopHolds("p1")).toBe(false);
        nowHold(true); expect(told.at(-1)).toBe(true);
        s.rest(4);
        expect(status.loopHolds("p1")).toBe(true);
        nowHold(false); expect(told.at(-1)).toBe(false);
        if (checkExpiry) {
          s.fire(5); nowHold(true);
          clock.now += LOOP_HOLD_MS;
          const before = told.length;
          nowHold(false); expect(told.slice(before)).toEqual([false]);
          nowHold(false); expect(told.slice(before)).toEqual([false]);
        }
      }));

    it("reads nothing else and tells nothing where no wakeup was written: the pane's busy signals stay as its last poll left them", () =>
      withLoop(({ s, status, told, clock, nowHold }) => {
        status.busy("p1", "herdr");
        const before = told.length;
        clock.now += 5000;
        s.agent("a1", { steps: [[3, 1]] });
        nowHold(false);
        expect(told.length).toBe(before); expect(status.holdsQueue("p1")).toBe(false); expect(status.countOf("p1")).toBe(0);
        status.poll();
        expect(told.length).toBe(before + 1); expect(status.holdsQueue("p1")).toBe(true); expect(status.countOf("p1")).toBe(1);
      }));

    it("has no hold to read for a pane whose transcript is not found", async () => {
      const s = session();
      s.prompt(1); s.rest(2); s.fire(3);
      let found = false;
      const status = makeStatus({ resolve: async () => found ? { path: s.path, startedAt: null } : null, now: () => Date.parse(at(3)) + 1000 });
      expect(status.loopHoldsNow("p1")).toBe(false);
      await status.refresh([makePane()]);
      expect(status.sessionOf("p1")).toBeNull(); expect(status.loopHoldsNow("p1")).toBe(false);
      found = true;
      await status.refresh([makePane("p1", "claude", "s2")]);
      expect(status.loopHoldsNow("p1")).toBe(true);
    });

    it.each(["the pane left Claude", "the tracker stopped"] as const)("reads nothing once %s: what the pane's last poll found stands, for its time", (gone) =>
      withLoop(async ({ s, status, nowHold }) => {
        s.fire(3); nowHold(true);
        if (gone === "the pane left Claude") await status.refresh([makePane("p1", "codex")]); else status.stop();
        s.rest(4);
        const opened = spyOn(detailIo, "openSync");
        try { nowHold(true); expect(opened).not.toHaveBeenCalled(); } finally { opened.mockRestore(); }
      }));

    it("reads the hold anew from another file found in the transcript's place since the pane's last poll, by what that file says alone", async () => {
      await withLoop(({ s, told, nowHold }) => {
        copyFileSync(s.path, `${s.path}.other`);
        s.fire(3); nowHold(true);
        renameSync(`${s.path}.other`, s.path);
        nowHold(false); expect(told.at(-1)).toBe(false);
      });
      await withLoop(({ s, status, told, clock, poll, nowHold }) => {
        s.firedAt(NOW - 1000);
        copyFileSync(s.path, `${s.path}.other`);
        status.poll(); s.rest(4); poll(false);
        renameSync(`${s.path}.other`, s.path);
        nowHold(true); expect(told.at(-1)).toBe(true);
        clock.now = NOW - 1000 + LOOP_HOLD_MS;
        nowHold(false); expect(told.at(-1)).toBe(false);
      });
    });

    it.each(["the pane's poll", "a send's own read of the hold"] as const)("holds on a fire in a transcript rewritten in place, though it stands before the last one read, when %s finds it", (first) => {
      const long = { type: "user", timestamp: at(1), permissionMode: "default", origin: { kind: "human" }, message: { role: "user", content: "a long prompt ".repeat(100) } };
      return withLoop(({ s, status, told, poll, nowHold }) => {
        s.fire(3); status.poll(); s.rest(4); poll(false);
        const before = statSync(s.path);
        writeFileSync(s.path, readFileSync(s.path, "utf8").replace(json(long), ""));
        s.fire(5);
        expect(statSync(s.path).ino).toBe(before.ino);
        expect(statSync(s.path).size).toBeLessThan(before.size);
        if (first === "the pane's poll") status.poll();
        nowHold(true); expect(told.at(-1)).toBe(true);
        s.rest(6); poll(false);
      }, { skipSetup: true, beforeTrack: (s) => { s.parent(long); s.rest(2); } });
    });

    it("ends no hold on a rest that tells no time: the resumed turn holds to a rest that does", () =>
      withLoop(({ s, told, poll, nowHold }) => {
        s.fire(3); poll(true);
        s.parent({ type: "system", subtype: "turn_duration", isSidechain: false });
        poll(true); nowHold(true);
        s.rest(4); poll(false);
        expect(told).toEqual([false, true, false]);
      }));

    it.each([
      ["fire", (s: Session) => { s.prompt(3); s.fire(3); }, true, (s: Session) => resumes(s, 4)],
      ["notice queued during another turn", (s: Session) => { s.prompt(3); queued(s, 3); }, false, (s: Session) => { taken(s, 4); noticePrompt(s, 4); }],
      ["notice prompt written during another turn", (s: Session) => { s.prompt(3); s.answer(3); noticePrompt(s, 3); }, true, undefined],
    ] as const)("handles %s while another turn worked, ending at that turn's rest", (_label, during, heldBeforeRest, afterRest) =>
      withLoop(({ s, nowHold }) => {
        during(s); nowHold(heldBeforeRest);
        s.rest(4); nowHold(false);
        if (afterRest) { afterRest(s); nowHold(true); s.rest(5); nowHold(false); }
      }));

    it("counts and rests as before through a notice's turn: only the queue's hold is new", async () => {
      const s = session();
      s.prompt(1); s.agent("a1", { steps: [[1, 10]] }); s.rest(2);
      const seen: { running: number; turnRunning: number; promptAt: number | null; resting: boolean }[] = [];
      const status = statusFor(s, { onChange: (_p, running, turnRunning, promptAt, resting) => { seen.push({ running, turnRunning, promptAt, resting }); } });
      await status.refresh([makePane()]);
      const base = { running: 1, turnRunning: 1, promptAt: Date.parse(at(1)) };
      expect(seen.at(-1)).toEqual({ ...base, resting: true }); expect(status.restsOn("p1")).toBe(true);
      notices(s, 3); status.poll();
      expect(seen.at(-1)).toEqual({ ...base, resting: false }); expect(status.restsOn("p1")).toBe(false); expect(status.holdsQueue("p1")).toBe(false);
      s.rest(4); status.poll();
      expect(seen.at(-1)).toEqual({ ...base, resting: true }); expect(status.restsOn("p1")).toBe(true); expect(status.loopHolds("p1")).toBe(false);
    });
  });
});

const paddedTurn = (id: string, pad = "") => json({ type: "assistant", timestamp: at(1), message: { id, model: "claude-opus-5", content: [], pad } });
const expectBudgetWait = (bigCount: number, checkModel = false) => {
  const s = session();
  const big = s.agent("big", { steps: [] });
  writeFileSync(big, Array.from({ length: bigCount }, (_, n) => paddedTurn(`b${n}`, "p".repeat(1000))).join(""));
  writeFileSync(s.agent("next", { steps: [] }), paddedTurn("n1", "q".repeat(400_000)));
  touch(big, Date.now() + 60_000);
  const next = () => claudeSubagents(s.path, true, NOW).find((t) => t.id === "next");
  expect(next()?.turns).toBeUndefined();
  expect(next()?.turns).toBe(1);
  if (checkModel) expect(next()?.model).toBe("claude-opus-5");
};

describe("claudeSubagents reading", () => {
  it("keeps a failed open or read unfinished instead of reporting the end of the file", () => {
    const s = session();
    for (const path of [join(s.project, "missing.jsonl"), s.project]) {
      const exact = ((): string => { try { const st = lstatSync(path, { bigint: true }); return `${st.dev}:${st.ino}`; } catch { return "0:0"; } })();
      expect(readLines(path, 0, { size: 10, exact }, 10, () => { throw new Error("no line should be read"); }, false)).toEqual({ offset: 0, skipping: false, more: true, failed: true });
    }
  });

  it("waits for a share of the budget that fits a file's first line, and never jumps to the end of it", () => expectBudgetWait(7_900, true));

  it("skips a line longer than the whole budget, and not what follows it", () => {
    const s = session();
    writeFileSync(s.agent("a1", { steps: [] }), paddedTurn("m0", "x".repeat(9 * 1024 * 1024)) + paddedTurn("m1"));
    claudeSubagents(s.path, true, NOW);
    expect(claudeSubagents(s.path, true, NOW)[0]?.turns).toBe(1);
    s.user(2, "i".repeat(9 * 1024 * 1024));
    s.notify("a1", 3);
    expect(ids(s.path)).toEqual(["a1:completed"]);
  });

  it("reads a synchronous agent's answer that quotes the tag, and an entry that holds an answer and a notice", () => {
    const s = session();
    for (const id of ["q", "batch", "bg"]) s.agent(id, { shape: id === "bg" ? "background" : "foreground", toolUseId: `toolu_${id}` });
    s.assistant(1, ["q", "batch"].map((id) => ({ type: "tool_use", id: `toolu_${id}`, name: "Agent", input: { note: "<task-notification>" } })));
    const quoted = noticeBlock("x", { toolUseId: null, summary: 'Agent "x" finished' });
    s.toolResult(4, "toolu_q", `it said ${quoted}`);
    s.user(5, [{ type: "tool_result", tool_use_id: "toolu_batch", content: "done" }, { type: "text", text: quoted.replace("<task-id>x", "<task-id>bg").replace('"x"', '"task bg"') }]);
    expect(ids(s.path).sort()).toEqual(["batch:completed", "bg:completed", "q:completed"]);
  });

  it("takes whichever of the answer and the notice is newest, and the acknowledgement of a launch for neither", () => {
    const s = session();
    s.agent("sync", { shape: "foreground", toolUseId: "toolu_sync" });
    s.agent("noshape", { shape: "", toolUseId: "toolu_noshape" });
    s.assistant(1, ["sync", "noshape"].map((id) => ({ type: "tool_use", id: `toolu_${id}`, name: "Agent", input: {} })));
    s.toolResult(1, "toolu_noshape", [{ type: "text", text: "Async agent launched successfully.\nagentId: noshape" }]);
    s.toolResult(3, "toolu_sync", "answer");
    expect(ids(s.path).sort()).toEqual(["noshape:running", "sync:completed"]);
    s.work("sync", 6, 5);
    expect(ids(s.path).sort()).toEqual(["noshape:running", "sync:running"]);
    s.notify("sync", 8, { toolUseId: "toolu_resumed" });
    expect(claudeSubagents(s.path, true, NOW).find((t) => t.id === "sync")).toMatchObject({ status: "completed", ended_at: at(8) });
  });

  it("reads an agent last written before the Claude process now in the pane started as lost", () => {
    const s = session();
    s.agent("old", { steps: [[1, 1], [7, 1]] });
    s.agent("new", { steps: [[1, 1], [12, 1]] });
    const states = (since: number | null) => claudeSubagents(s.path, true, NOW, since).map((t) => `${t.id}:${t.status}`).sort();
    expect(states(null)).toEqual(["new:running", "old:running"]);
    expect(states(Date.parse(at(10)))).toEqual(["new:running", "old:lost"]);
    expect(claudeSubagents(s.path, true, NOW, Date.parse(at(10))).find((t) => t.id === "old")?.ended_at).toBe(at(7));
  });

  it("never turns an id from a transcript into a path outside the folder", () => {
    const s = session();
    writeFileSync(join(s.project, "secret.meta.json"), JSON.stringify({ description: "secret", agentType: "x" }));
    expect([...subagentDetails(s.path, ["x/../../../secret", "..", "a/b"])]).toEqual([]);
    const block = (id: string) => noticeBlock(id, { toolUseId: null, summary: 'Agent "x" finished' });
    expect(taskNotification(block("x/../../../secret"))).toBeNull();
    expect(lineNotifications(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: block("fine") }] } }))).toEqual([]);
    expect(lineNotifications(JSON.stringify({ type: "user", message: { role: "user", content: block("fine") } }))).toHaveLength(1);
  });

  it("sees an agent added to the folder", () => {
    const s = session();
    s.agent("a1");
    expect(ids(s.path)).toEqual(["a1:running"]);
    s.agent("a2");
    expect(ids(s.path).sort()).toEqual(["a1:running", "a2:running"]);
  });
});

describe("ClaudeSubagentStatus upkeep", () => {
  it("looks up new panes from the newest snapshot after an in-flight refresh", async () => {
    const one = session(), latest = session();
    latest.agent("a1");
    const lookup = Promise.withResolvers<{ path: string; startedAt: null }>();
    const looked: string[] = [];
    const status = makeStatus({ resolve: (p) => { looked.push(p.pane_id); return p.pane_id === "p1" ? lookup.promise : Promise.resolve({ path: latest.path, startedAt: null }); } });
    const p1 = makePane();
    const calls = [status.refresh([p1]), status.refresh([p1, makePane("p2", "claude", "s2")]), status.refresh([p1, makePane("p3", "claude", "s3")])];
    lookup.resolve({ path: one.path, startedAt: null });
    await Promise.all(calls);
    expect(looked).toEqual(["p1", "p3"]);
    expect(status.sessionOf("p2")).toBeNull();
    expect(status.sessionOf("p3")?.path).toBe(latest.path);
    expect(status.countOf("p3")).toBe(1);
  });

  it("discards queued snapshots when the tracker stops", async () => {
    const s = session();
    const lookup = Promise.withResolvers<{ path: string; startedAt: null }>();
    const looked: string[] = [];
    const status = makeStatus({ resolve: (p) => { looked.push(p.pane_id); return lookup.promise; } });
    const calls = [status.refresh([makePane()]), status.refresh([makePane("p2", "claude", "s2")])];
    status.stop();
    lookup.resolve({ path: s.path, startedAt: null });
    await Promise.all(calls);
    expect(looked).toEqual(["p1"]);
    expect(status.sessionOf("p1")).toBeNull();
    expect(status.sessionOf("p2")).toBeNull();
  });

  it.each([
    ["does not let an older lookup overwrite a newer session", "newer"],
    ["does not restore Claude after the pane changed agent during a lookup", "agent"],
    ["does not restore a closed pane when its snapshot lookup finishes", "closed"],
    ["does not finish a pending lookup after the tracker stops", "stopped"],
  ] as const)("%s", async (_title, mode) => {
    const old = session(), current = session();
    const lookup = Promise.withResolvers<{ path: string; startedAt: null }>();
    const status = makeStatus({ resolve: (p) => mode === "newer" && p.agent_session?.value !== "old" ? Promise.resolve({ path: current.path, startedAt: null }) : lookup.promise });
    const pending = mode === "closed" ? status.refresh([makePane()]) : status.ensure(makePane("p1", "claude", mode === "newer" ? "old" : "s1"));
    const extra = mode === "newer" ? await status.ensure(makePane("p1", "claude", "new"))
      : mode === "agent" ? await status.ensure(makePane("p1", "codex"))
        : mode === "closed" ? status.refresh([]) : (status.stop(), undefined);
    lookup.resolve({ path: old.path, startedAt: null });
    await Promise.all([pending, extra]);
    expect(status.sessionOf("p1")?.path ?? null).toBe(mode === "newer" ? current.path : null);
  });

  it("tells a drop to nothing when the pane moves to another session", async () => {
    const one = session(), two = session();
    one.agent("a1", { steps: [[1, 1]] });
    const told: number[] = [];
    let path = one.path;
    const status = makeStatus({ resolve: async () => ({ path, startedAt: null }), onChange: (_, running) => told.push(running) });
    await status.refresh([makePane("p1", "claude", "s1")]);
    path = two.path;
    await status.refresh([makePane("p1", "claude", "s2")]);
    expect(told).toEqual([1, 0]);
    expect(status.countOf("p1")).toBe(0);
  });

  it.each([
    ["sees an agent that ended resume by its own file, though nothing else of the session was written", 42, (s: Session) => s.notify("a1", 3), (s: Session) => s.work("a1", 5, 1), [], [1]],
    ["sees a running agent end by its own file while the parent and folder stay quiet", null, undefined, (_s: Session, file: string) => appendFileSync(file, json({ type: "assistant", timestamp: at(3), message: { id: "end", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } })), [1], [1, 0]],
    ["does not read again while nothing it watches changed", null, undefined, undefined, [1], [1]],
  ] as const)("%s", async (_title, startedAt, prepare, mutate, beforeTold, afterTold) => {
    const s = session();
    const file = s.agent("a1", { steps: [[1, 1]] });
    prepare?.(s);
    const now = Date.now(), old = now - 5000;
    for (const p of [file, s.path, s.dir]) touch(p, old);
    const told: number[] = [];
    const status = statusFor(s, { onChange: (_, running) => told.push(running), now: () => now }, startedAt);
    await status.refresh([makePane()]);
    if (startedAt !== null) expect(status.sessionOf("p1")).toEqual({ path: s.path, live: true, startedAt, read: expect.any(Number) });
    status.poll();
    expect(told).toEqual([...beforeTold]);
    if (mutate) { mutate(s, file); touch(file, old); status.poll(); }
    expect(told).toEqual([...afterTold]);
  });

  it("finds a pane's transcript on demand", async () => {
    const s = session();
    const status = statusFor(s);
    expect(status.sessionOf("p1")).toBeNull();
    await status.ensure(makePane());
    expect(status.sessionOf("p1")?.path).toBe(s.path);
    await status.ensure(makePane("p2", "codex"));
    expect(status.sessionOf("p2")).toBeNull();
  });
});

describe("remember", () => {
  it("drops the oldest entry over the cap, one at a time, and a touched one is the newest", () => {
    const map = new Map<string, number>();
    for (const key of ["a", "b", "c"]) remember(map, key, 1, 3);
    remember(map, "a", 2, 3); remember(map, "d", 1, 3);
    expect([...map.keys()]).toEqual(["c", "a", "d"]);
  });
});

describe("claudeSubagents reading, upkeep", () => {
  it("reads the line after a skipped over-budget line from its start", () => {
    const s = session();
    s.agent("a1", { steps: [[1, 1]] });
    expect(ids(s.path)).toEqual(["a1:running"]);
    s.user(2, "i".repeat(10 * 1024 * 1024));
    s.parent({ type: "queue-operation", operation: "enqueue", timestamp: at(3), content: noticeBlock("a1", { toolUseId: null, summary: 'Agent "task a1" finished', result: "r".repeat(7 * 1024 * 1024) }) });
    ids(s.path);
    expect(ids(s.path)).toEqual(["a1:completed"]);
  });

  it("gives a file that waited for budget the whole of it next time, though others are newer and large", () => expectBudgetWait(20_000));

  it("keeps what an agent was read as while the transcript is read in parts", () => {
    const s = session();
    s.agent("a1", { steps: [[1, 1]] }); s.agent("a2", { steps: [[1, 1]] }); s.notify("a2", 3);
    expect(ids(s.path).sort()).toEqual(["a1:running", "a2:completed"]);
    appendFileSync(s.path, json({ type: "user", timestamp: at(4), message: { role: "user", content: "f".repeat(1000) } }).repeat(30_000));
    const state = stateOf(s);
    expect(state.settled).toBe(false);
    expect(state.tasks.map((t) => `${t.id}:${t.status}`).sort()).toEqual(["a1:running", "a2:completed"]);
  });

  it("is not settled while a meta file is torn", () => {
    const s = session();
    s.agent("a1");
    const whole = JSON.stringify({ agentType: "reviewer", description: "x", toolUseId: "toolu_a1" });
    writeFileSync(s.metaPath("a1"), whole.slice(0, 20));
    expect(stateOf(s).settled).toBe(false);
    writeFileSync(s.metaPath("a1"), whole);
    expect(stateOf(s).settled).toBe(true);
  });

  it("calls an agent lost by the process start only when it was quiet a minute before it", () => {
    const s = session();
    s.agent("a1", { steps: [[1, 1], [7, 1]] });
    const statusAt = (since: number) => claudeSubagents(s.path, true, NOW, since)[0]?.status;
    expect(statusAt(Date.parse(at(7)) + 30_000)).toBe("running");
    expect(statusAt(Date.parse(at(7)) + 90_000)).toBe("lost");
  });

  it("answers within the time it is given", async () => {
    const started = Date.now();
    await within(50, new Promise(() => undefined));
    await within(1000, Promise.reject(new Error("slow herdr failed")));
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe("ClaudeSubagentStatus process", () => {
  it("recovers incomplete process boundaries, throttles failures, and keeps the known transcript", async () => {
    for (const identity of ["missing-pid", "missing-start", "resolver-only"] as const) {
      const s = session();
      s.agent("orphan", { steps: [[1, 1]] });
      let now = NOW, attempts = 0, recovered = false;
      const status = makeStatus({
        now: () => now, refreshMs: 1000,
        ...(identity === "resolver-only" ? {} : { pid: async () => 123 }),
        resolve: async () => {
          attempts++;
          if (recovered) return { path: s.path, pid: 123, startedAt: NOW };
          if (attempts > 1) throw new Error("temporarily unavailable");
          return { path: s.path, pid: identity === "missing-start" ? 123 : null, startedAt: null };
        },
      });
      const step = async (dt = 0) => { now += dt; await status.refresh([makePane()]); };
      await step(); expect(status.countOf("p1")).toBe(1);
      await step(999); expect(attempts).toBe(1);
      await step(1); expect(attempts).toBe(2);
      expect(status.sessionOf("p1")?.path).toBe(s.path);
      expect(status.countOf("p1")).toBe(1);
      recovered = true;
      await step(); expect(attempts).toBe(2);
      await step(1000);
      expect(status.sessionOf("p1")?.startedAt).toBe(NOW);
      expect(status.countOf("p1")).toBe(0);
      await step(1000); expect(attempts).toBe(3);
      status.stop();
    }
  });

  it("looks the session up again when the pane's Claude process is another one", async () => {
    const s = session();
    let pid = 100, now = 0, calls = 0;
    const starts = [1000, 2000];
    const status = makeStatus({ resolve: async () => ({ path: s.path, startedAt: starts[calls++] ?? null, pid }), pid: async () => pid, now: () => now, refreshMs: 1000 });
    await status.refresh([makePane()]); expect(status.sessionOf("p1")?.startedAt).toBe(1000);
    now = 1000; await status.refresh([makePane()]); expect(calls).toBe(1);
    pid = 200; now = 2000; await status.refresh([makePane()]);
    expect([calls, status.sessionOf("p1")?.startedAt]).toEqual([2, 2000]);
  });
});

describe("claudeSubagents, an agent's own turn", () => {
  const entry = (file: string, value: unknown) => appendFileSync(file, json({ isSidechain: true, ...(value as object) }));
  const assistant = (file: string, minute: number, stop: string | null, kind = "text") =>
    entry(file, { type: "assistant", timestamp: at(minute), message: { id: `m${minute}${kind}`, model: "claude-haiku-4-5", stop_reason: stop, content: [{ type: kind, text: "x" }] } });
  const teammate = (s: Session, id: string) => {
    writeFileSync(s.metaPath(id), JSON.stringify({ agentType: "local-harness-map", name: "local-harness-map", spawnDepth: 0, requestShape: "background", taskKind: "in_process_teammate", teamName: "session-1" }));
    const file = s.filePath(id);
    writeFileSync(file, json({ isSidechain: true, type: "user", timestamp: at(1), message: { role: "user", content: "map it" } }));
    return file;
  };
  const runningMate = (s: Session, id: string, minute = 2) => { const f = teammate(s, id); assistant(f, minute, "tool_use", "tool_use"); return f; };
  const shutdown = (file: string, result: { success: boolean; message: string; request_id: string }) => {
    entry(file, { type: "user", timestamp: at(5), message: { role: "user", content: `<teammate-message teammate_id="team-lead">${JSON.stringify({ type: "shutdown_request", request_id: result.request_id })}</teammate-message>` } });
    assistant(file, 6, "tool_use", "tool_use");
    entry(file, { type: "user", timestamp: at(7), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_shutdown", content: [{ type: "text", text: JSON.stringify(result) }] }] }, toolUseResult: result });
  };
  const stop = (s: Session, minute: number, asked: string, answered: string) => {
    s.toolUse(minute, `toolu_stop_${minute}`, "TaskStop", { task_id: asked });
    s.toolResult(minute, `toolu_stop_${minute}`, "{}", { toolUseResult: { message: `Successfully stopped task: ${answered} (map it)`, task_id: answered, task_type: "in_process_teammate", command: "map it" } });
  };
  const endedMinutes = (path: string) => claudeSubagents(path, true, NOW).map((t) => `${t.id}:${t.status}:${t.ended_at?.slice(14, 16) ?? "-"}`);

  it("reads a teammate whose last turn ended as completed, at that entry's time, and titles it by its name", () => {
    const s = session();
    const file = teammate(s, "alocal-harness-map-f7b05717a4a23081");
    assistant(file, 2, null, "thinking"); assistant(file, 3, "end_turn");
    entry(file, { type: "attachment", timestamp: at(4), attachment: { type: "queued_command" } });
    expect(claudeSubagents(s.path, true, NOW)).toMatchObject([{ id: "alocal-harness-map-f7b05717a4a23081", title: "local-harness-map", category: "local-harness-map", status: "completed", ended_at: at(3) }]);
  });

  it("reads one still streaming or calling a tool as running, and one sent a message after its end as running again", () => {
    const s = session();
    assistant(teammate(s, "streaming"), 2, null);
    runningMate(s, "calling");
    const woken = teammate(s, "woken");
    assistant(woken, 2, "end_turn");
    expect(ids(s.path).sort()).toEqual(["calling:running", "streaming:running", "woken:completed"]);
    entry(woken, { type: "user", timestamp: at(5), message: { role: "user", content: "one more thing" } });
    expect(ids(s.path).sort()).toEqual(["calling:running", "streaming:running", "woken:running"]);
    assistant(woken, 6, "end_turn");
    expect(claudeSubagents(s.path, true, NOW).find((t) => t.id === "woken")).toMatchObject({ status: "completed", ended_at: at(6) });
  });

  it.each([
    ["reads a teammate that approved its lead's shutdown request as completed, at that answer's time", "draft-t1", true, false, { id: "draft-t1", status: "completed", ended_at: at(7) }],
    ["reads a teammate whose shutdown answer is no approval as still running", "draft-t2", false, false, { id: "draft-t2", status: "running" }],
    ["reads a teammate sent a message after its approved shutdown as running again", "draft-t3", true, true, { id: "draft-t3", status: "running" }],
  ] as const)("%s", (_title, id, approved, wakeAfter, expected) => {
    const s = session();
    const file = teammate(s, id);
    assistant(file, 3, "end_turn");
    shutdown(file, approved
      ? { success: true, message: `Shutdown approved. Sent confirmation to team-lead. Agent ${id} is now exiting.`, request_id: `shutdown-1791642615398@${id}` }
      : { success: false, message: "Shutdown rejected", request_id: "shutdown-2@x" });
    if (wakeAfter) entry(file, { type: "user", timestamp: at(9), message: { role: "user", content: "one more thing" } });
    expect(claudeSubagents(s.path, true, NOW)).toMatchObject([expected]);
  });

  it.each([
    ["reads a teammate stopped by its name as cancelled, with the commands it left running", (s: Session) => {
      const f = teammate(s, "alocal-harness-map-f7b05717a4a23081");
      s.bash("bsh", 2, { description: "Run the IME probe", file: f });
      assistant(f, 3, "tool_use", "tool_use");
      stop(s, 4, "local-harness-map", "t9glutltm");
      expect(endedMinutes(s.path)).toEqual(["alocal-harness-map-f7b05717a4a23081:cancelled:04", "bsh:cancelled:04"]);
    }],
    ["reads a teammate stopped by its id as cancelled, and one sent a message after the stop, or spawned after it, as running", (s: Session) => {
      runningMate(s, "by-id"); stop(s, 3, "by-id", "t1");
      const woken = runningMate(s, "woken-after-stop"); stop(s, 3, "local-harness-map", "t2");
      entry(woken, { type: "user", timestamp: at(5), message: { role: "user", content: "go on" } });
      expect(ids(s.path).sort()).toEqual(["by-id:cancelled", "woken-after-stop:running"]);
    }],
    ["reads a teammate stopped by its id, sent a message, then stopped by its name as cancelled at the second stop", (s: Session) => {
      const f = runningMate(s, "restopped"); stop(s, 3, "restopped", "t1");
      entry(f, { type: "user", timestamp: at(5), message: { role: "user", content: "go on" } });
      stop(s, 6, "local-harness-map", "t2");
      expect(endedMinutes(s.path)).toEqual(["restopped:cancelled:06"]);
    }],
    ["does not stop a teammate by a failed TaskStop", (s: Session) => {
      runningMate(s, "kept");
      s.toolUse(3, "toolu_failed", "TaskStop", { task_id: "local-harness-map" });
      s.toolResult(3, "toolu_failed", "No task found", { toolUseResult: { task_id: "kept" } }, { is_error: true });
      expect(ids(s.path)).toEqual(["kept:running"]);
    }],
    ["does not stop a teammate under a stopped name before its file is read", (s: Session) => {
      runningMate(s, "old-holder"); stop(s, 3, "local-harness-map", "t1");
      writeFileSync(teammate(s, "fresh-holder"), "");
      expect(ids(s.path).filter((t) => t.startsWith("fresh-holder"))).not.toContain("fresh-holder:cancelled");
    }],
  ] as const)("%s", (_title, run) => run(session()));

  it("takes a background agent that ended its turn as done before its notification is written, and the newest word among them", () => {
    const s = session();
    assistant(s.agent("bg", { steps: [[1, 1]] }), 2, "end_turn");
    expect(claudeSubagents(s.path, true, NOW)).toMatchObject([{ id: "bg", status: "completed", ended_at: at(2) }]);
    s.notify("bg", 3, { status: "failed" });
    expect(claudeSubagents(s.path, true, NOW)).toMatchObject([{ id: "bg", status: "failed", ended_at: at(3) }]);
  });

  it("titles by description, then name, then agent type, then id", () => {
    const s = session();
    for (const [id, meta] of [["d", { description: "D", name: "N", agentType: "T" }], ["n", { name: "N", agentType: "T" }], ["t", { agentType: "T" }], ["i", {}]] as [string, object][]) {
      writeFileSync(s.metaPath(id), JSON.stringify(meta));
      writeFileSync(s.filePath(id), json({ type: "user", timestamp: at(1), message: { role: "user", content: "x" } }));
    }
    expect(Object.fromEntries(claudeSubagents(s.path, true, NOW).map((t) => [t.id, t.title]))).toEqual({ d: "D", n: "N", t: "T", i: "i" });
  });
});

describe("claudeSubagents, background commands", () => {
  const command = (summary: string) => ({ summary: `Background command "${summary}`, carriers: ["queue" as const] });

  it("counts a resumed subagent for the new prompt without changing its original start", () => {
    const s = session();
    s.prompt(1); s.agent("review", { steps: [[2, 1]] }); s.notify("review", 3);
    expect(stateOf(s).turnRunning).toBe(0);
    s.prompt(10); s.work("review", 11, 1);
    expect(stateOf(s)).toMatchObject({ running: 1, turnRunning: 1, tasks: [{ id: "review", started_at: at(2), status: "running" }] });
    forgetSubagents();
    expect(stateOf(s).turnRunning).toBe(1);
  });

  it("says the session's turn rests from its turn_duration entry until a next turn writes anything (#2069)", () => {
    const s = session();
    s.prompt(1); s.agent("review", { steps: [[2, 1]] });
    expect(stateOf(s).resting).toBe(false);
    s.answer(3, [{ type: "text", text: "OK" }]); s.turnDuration(3); s.parent({ type: "last-prompt", lastPrompt: "go" });
    expect(stateOf(s)).toMatchObject({ running: 1, resting: true });
    forgetSubagents();
    expect(stateOf(s).resting).toBe(true);
    s.parent({ type: "api-request", timestamp: at(4) });
    expect(stateOf(s).resting).toBe(false);
  });

  it("holds a turn at rest while its Workflow run goes on, until the run's notice", () => {
    const s = session();
    s.prompt(1);
    s.toolUse(2, "toolu_wm1", "Workflow", { name: "sweep" });
    s.toolResult(2, "toolu_wm1", "Workflow launched in background. Task ID: wm1", { toolUseResult: { status: "async_launched", taskId: "wm1", taskType: "local_workflow", workflowName: "sweep", runId: "wf_1" } });
    s.answer(3, [{ type: "text", text: "OK" }]); s.turnDuration(3);
    expect(stateOf(s)).toMatchObject({ running: 1, resting: true });
    expect(claudeSubagents(s.path, true, NOW)[0]).toMatchObject({ status: "running", title: "sweep" });
    s.notify("wm1", 4, { summary: 'Background workflow "sweep" (run wf_1) completed' });
    expect(stateOf(s).running).toBe(0);
  });

  it("takes a skill's echo for a prompt, and a local command's output back from its echo (#2072)", () => {
    const s = session();
    s.prompt(1); s.agent("review", { steps: [[2, 1]] }); s.turnDuration(3);
    s.user(4, "<local-command-caveat>Caveat</local-command-caveat>", { isMeta: true });
    s.user(4, "<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>sonnet</command-args>");
    s.user(4, "<local-command-stdout>Set model to sonnet</local-command-stdout>");
    expect(stateOf(s)).toMatchObject({ resting: true, promptAt: Date.parse(at(1)) });
    s.user(5, "<command-message>review-pr</command-message>\n<command-name>/review-pr</command-name>");
    s.user(5, [{ type: "text", text: "Review the PR." }], { isMeta: true });
    expect(stateOf(s)).toMatchObject({ resting: false, promptAt: Date.parse(at(5)) });
  });

  it("lists a running subagent while the session's last line is still being written, which certifies no rest (#2072)", () => {
    const s = session();
    s.prompt(1); s.agent("review", { steps: [[2, 1]] }); s.turnDuration(3);
    appendFileSync(s.path, JSON.stringify({ type: "user", timestamp: at(4), message: { role: "user", content: "next" } }));
    expect(stateOf(s)).toMatchObject({ tasks: [{ id: "review", status: "running" }], resting: false });
  });

  it.each([
    ["tool result", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "read complete" }] } }],
    ["compaction", { isCompactSummary: true, message: { role: "user", content: "Earlier context summarized" } }],
    ["task notification", { message: { role: "user", content: noticeBlock("shell", { toolUseId: null, summary: "Background command finished" }) } }],
  ] as const)("does not treat an old subagent's %s as a new dispatch on warm or cold reads", (_kind, extra) => {
    const s = session();
    s.prompt(1);
    const file = s.agent("review", { steps: [[2, 1]] });
    s.prompt(10);
    expect(stateOf(s).turnRunning).toBe(0);
    appendFileSync(file, json({ isSidechain: true, type: "user", timestamp: at(11), ...extra }));
    expect(stateOf(s)).toMatchObject({ running: 1, turnRunning: 0 });
    forgetSubagents();
    expect(stateOf(s)).toMatchObject({ running: 1, turnRunning: 0 });
  });

  it("keeps running after garbled lines or a failed stop, then accepts repeated successful stops once", () => {
    const s = session();
    s.prompt(1); s.bash("suite", 2);
    appendFileSync(s.path, '{garbled "task_id":"suite"\nnull\n');
    s.toolResult(3, "failed-stop", "Could not stop suite", { toolUseResult: { task_id: "suite", task_type: "local_bash" } }, { is_error: true });
    expect(stateOf(s)).toMatchObject({ running: 1, turnRunning: 1 });
    for (const m of [4, 5]) s.toolResult(m, `stop-${m}`, "{}", { toolUseResult: m === 4 ? { task_id: "suite", task_type: "local_bash" } : { shell_id: "suite" } });
    const cancelled = { running: 0, turnRunning: 0, tasks: [{ id: "suite", status: "cancelled", ended_at: at(4) }] };
    expect(stateOf(s)).toMatchObject(cancelled);
    forgetSubagents();
    expect(stateOf(s)).toMatchObject(cancelled);
  });

  it("lists a command the session sent to the background as running, by its description, with no subagent folder", () => {
    const s = session();
    rmSync(s.sessionDir, { recursive: true });
    s.bash("b1", 2, { description: "Run the full suite", command: "bun run test" });
    s.bash("b2", 3, { command: "sleep 30" });
    const shell = { category: "shell", model: null, status: "running" as const, ended_at: null, turns: null, tool_calls: null, tokens: null, detail_kind: null };
    expect(claudeSubagents(s.path, true, NOW)).toEqual([
      { id: "b1", title: "Run the full suite", started_at: at(2), ...shell },
      { id: "b2", title: "sleep 30", started_at: at(3), ...shell },
    ]);
  });

  it("counts a Monitor and a background Workflow as background commands until their notices end them", () => {
    const s = session();
    s.toolUse(2, "toolu_m1", "Monitor", { command: "gh run watch 1", description: "Watch the deploy", timeout_ms: 600_000 });
    s.toolResult(2, "toolu_m1", "Monitor started (task m1)", { toolUseResult: { taskId: "m1", timeoutMs: 600_000, persistent: false } });
    s.toolUse(3, "toolu_w1", "Workflow", { script: "export const meta = {}" });
    s.toolResult(3, "toolu_w1", "Workflow launched in background. Task ID: w1", { toolUseResult: { status: "async_launched", taskId: "w1", taskType: "local_workflow", workflowName: "site-editions" } });
    expect(claudeSubagents(s.path, true, NOW).map((t) => `${t.id}:${t.title}:${t.status}`)).toEqual(["m1:Watch the deploy:running", "w1:site-editions:running"]);
    s.notify("m1", 4, { summary: 'Monitor "Watch the deploy" stream ended' });
    s.notify("w1", 5, { summary: 'Dynamic workflow "site-editions" completed' });
    expect(ids(s.path)).toEqual(["w1:completed", "m1:completed"]);
  });

  it("counts a /loop wakeup until it fires, a newer one replaces it or the loop stops", () => {
    const s = session();
    const wakeup = (id: string, minute: number, scheduledFor: number) => {
      s.toolUse(minute, id, "ScheduleWakeup", scheduledFor === 0 ? { stop: true } : { delaySeconds: 1200, prompt: "check CI", reason: "Watch the CI run" });
      s.toolResult(minute, id, "Next wakeup scheduled", { toolUseResult: { scheduledFor, clampedDelaySeconds: 1200, wasClamped: false } });
    };
    wakeup("toolu_w1", 2, Date.parse(at(22)));
    expect(claudeSubagents(s.path, true, NOW).map((t) => `${t.id}:${t.title}:${t.status}`)).toEqual(["toolu_w1:Watch the CI run:running"]);
    s.fire(22); wakeup("toolu_w2", 23, Date.parse(at(43))); wakeup("toolu_w3", 24, Date.parse(at(44)));
    expect(ids(s.path)).toEqual(["toolu_w3:running", "toolu_w2:completed", "toolu_w1:completed"]);
    wakeup("toolu_stop", 25, 0);
    expect(ids(s.path)).toEqual(["toolu_w3:completed", "toolu_w2:completed", "toolu_w1:completed"]);
  });

  it("ends a command by its notice, whatever the status, and by TaskStop or KillShell", () => {
    const s = session();
    for (const id of ["ok", "bad", "killed", "stopped", "shell"]) s.bash(id, 2);
    s.notify("ok", 3, command('x" completed (exit code 0)'));
    s.notify("bad", 4, { status: "failed", ...command('x" failed with exit code 1') });
    s.notify("killed", 5, { status: "killed", ...command('x" was stopped after reaching its background time limit') });
    s.toolResult(6, "toolu_stop", "{}", { toolUseResult: { message: "Successfully stopped task: stopped (sleep)", task_id: "stopped", task_type: "local_bash", command: "sleep" } });
    s.toolResult(7, "toolu_kill", "{}", { toolUseResult: { message: "Successfully killed shell: shell", shell_id: "shell" } });
    expect(claudeSubagents(s.path, true, NOW).map((t) => `${t.id}:${t.status}:${t.ended_at === null ? "-" : t.ended_at.slice(14, 16)}`)).toEqual([
      "shell:cancelled:07", "stopped:cancelled:06", "killed:cancelled:05", "bad:failed:04", "ok:completed:03",
    ]);
  });

  it("reads a command a subagent started, ended by the notice the session got, and one ended in the subagent's own file", () => {
    const s = session();
    const file = s.agent("a1", { steps: [[1, 1]] });
    s.bash("bsub", 2, { description: "Run the suite for the review", file });
    s.bash("bown", 2, { file });
    appendFileSync(file, json({ isSidechain: true, type: "attachment", timestamp: at(3), attachment: { type: "queued_command", commandMode: "task-notification", prompt: noticeBlock("bown", { toolUseId: null, summary: 'Background command "x" completed (exit code 0)' }) } }));
    s.notify("a1", 4);
    expect(ids(s.path)).toEqual(["bsub:running", "a1:completed", "bown:completed"]);
    s.notify("bsub", 9, command('Run the suite for the review" completed (exit code 0)'));
    expect(ids(s.path)).toEqual(["bsub:completed", "a1:completed", "bown:completed"]);
  });

  it("reads a command as lost once the pane no longer runs Claude, or when it was started before the Claude process there", () => {
    const s = session();
    s.bash("old", 2); s.bash("new", 50);
    expect(ids(s.path, false)).toEqual(["new:lost", "old:lost"]);
    expect(claudeSubagents(s.path, true, NOW, Date.parse(at(40))).map((t) => `${t.id}:${t.status}`)).toEqual(["new:running", "old:lost"]);
  });

  it("counts what still runs of the turn: what started since the last prompt the person gave, a notice's turn going on", () => {
    const s = session();
    s.bash("server", 2, { command: "bun run dev" });
    s.prompt(10); s.bash("suite", 11);
    const file = s.agent("a1", { steps: [[12, 1]] });
    s.bash("review", 13, { file });
    expect(stateOf(s)).toMatchObject({ running: 4, turnRunning: 3 });
    s.notify("suite", 20, command('x" completed (exit code 0)'));
    s.user(20, "<task-notification>\n<task-id>suite</task-id>\n</task-notification>", { origin: { kind: "task-notification" } });
    expect(stateOf(s)).toMatchObject({ running: 3, turnRunning: 2 });
    s.prompt(30, null);
    expect(stateOf(s)).toMatchObject({ running: 3, turnRunning: 0 });
    s.bash("lint", 31);
    const humanBypass = { origin: { kind: "human" }, permissionMode: "bypassPermissions" };
    for (const write of [
      () => s.parent({ type: "attachment", timestamp: at(32), attachment: { type: "queued_command", commandMode: "prompt", prompt: "and the docs" } }),
      () => s.user(33, "Another Claude session sent a message: <teammate-message>hi</teammate-message>"),
      () => s.user(34, [{ type: "text", text: "[Request interrupted by user]" }]),
      () => s.user(35, '<hc from="t79 worker">Green commit, moving on.</hc>', humanBypass),
      () => s.user(35, '<pasted_content id="p1">\n<hc>t3 exited (signal 1)</hc>\n<hc>t4 is blocked (waiting)</hc>\n</pasted_content id="p1">', humanBypass),
      () => s.user(35, ['<pasted_content id="p2">', "<hc>t3 exited (signal 1)</hc>", "<hc>t4 is blocked (waiting)</hc>", '</pasted_content id="p2">'].map((text) => ({ type: "text", text })), humanBypass),
    ]) { write(); expect(stateOf(s)).toMatchObject({ running: 4, turnRunning: 1 }); }
    s.user(36, [{ type: "image", source: { type: "base64", media_type: "image/png", data: "" } }, { type: "text", text: "<hc>hello</hc>" }], humanBypass);
    expect(stateOf(s)).toMatchObject({ running: 4, turnRunning: 0 });
  });

  it("tells the pane's running count and what of it is the turn's when either changes", async () => {
    const s = session();
    s.prompt(1); s.bash("b1", 2);
    const told: [string, number, number][] = [];
    const status = statusFor(s, { onChange: (p, r, t) => told.push([p, r, t]) });
    await status.refresh([makePane()]);
    s.prompt(3); status.poll("p1");
    s.notify("b1", 4, command('x" completed (exit code 0)')); status.poll("p1");
    expect(told).toEqual([["p1", 1, 1], ["p1", 1, 0], ["p1", 0, 0]]);
    expect(status.countOf("p1")).toBe(0);
  });

  it("announces a new prompt even when one background task replaces another between polls", async () => {
    const s = session();
    s.prompt(1); s.bash("first", 2);
    const prompts: Array<number | null> = [];
    const status = statusFor(s, { onChange: (_p, _r, _t, promptAt) => prompts.push(promptAt) });
    await status.refresh([makePane("p1", "claude", null)]);
    s.notify("first", 3, command('x" completed (exit code 0)'));
    s.prompt(4); s.bash("second", 5); status.poll();
    expect(prompts).toEqual([Date.parse(at(1)), Date.parse(at(4))]);
  });
});

describe("claudeSubagents, before the files are read through", () => {
  const body = (id: string, minute: number, stop: string | null) => json({ type: "assistant", timestamp: at(minute), message: { id, model: "claude-haiku-4-5", stop_reason: stop, usage: { output_tokens: 7 }, content: [{ type: "text", text: "x" }], pad: "p".repeat(1000) } });
  const cmdDone = { summary: "Background command finished", carriers: ["queue" as const] };
  const pastParentWindow = (path: string, mibs = 17) => {
    const filler = json({ type: "user", timestamp: at(5), message: { role: "user", content: "x".repeat(1024) } }).repeat(1024);
    for (let mib = 0; mib < mibs; mib++) appendFileSync(path, filler);
  };
  const historyOf = (s: Session, timeout?: number) => waitCommandHistory(s.path, statSync(s.path).size, timeout);
  const wholeTask = (s: Session, id: string, history?: Awaited<ReturnType<typeof waitCommandHistory>>) =>
    (history === undefined ? wholeClaudeSubagents(s.path, true, NOW) : wholeClaudeSubagents(s.path, true, NOW, null, Infinity, Date.now, history)).find((t) => t.id === id);
  const setupCold = (taskId: string, prepare?: (s: Session, file: string) => void, bashOpts: { command?: string } = {}) => {
    const s = session();
    const file = s.agent("review", { steps: [[1, 1]] });
    s.bash(taskId, 2, { file, ...bashOpts });
    prepare?.(s, file);
    pastParentWindow(s.path);
    forgetSubagents();
    return { s, file };
  };

  it.each(["completed", "failed", "cancelled"])("keeps an old subagent command %s after its parent notice falls outside a cold window (#2601)", async (status) => {
    const s = session();
    const file = s.agent("review", { steps: [[1, 1]] });
    s.bash("suite", 2, { file }); s.notify("suite", 3, { status, ...cmdDone });
    const ended = { id: "suite", status, ended_at: at(3) };
    expect(wholeTask(s, "suite")).toMatchObject(ended);
    pastParentWindow(s.path);
    expect(wholeTask(s, "suite")).toMatchObject(ended);
    forgetSubagents();
    const shift = Date.now() - NOW;
    for (const p of [s.path, file]) writeFileSync(p, readFileSync(p, "utf8").replace(/"timestamp":"([^"]+)"/g, (_m, ts: string) => `"timestamp":"${new Date(Date.parse(ts) + shift).toISOString()}"`));
    const recentEnd = { ...ended, ended_at: new Date(Date.parse(at(3)) + shift).toISOString() };
    for (const live of [true, false]) expect((await scanClaudeTasks({ path: s.path, live, startedAt: null })).find((t) => t.id === "suite")).toMatchObject(recentEnd);
  });

  it("keeps a genuinely unfinished old subagent command after a cold parent window (#2601)", async () => {
    const running = { id: "watch", status: "running", ended_at: null };
    const { s } = setupCold("watch", (sess) => { expect(wholeTask(sess, "watch")).toMatchObject(running); }, { command: "watch-tests" });
    expect(wholeTask(s, "watch", await historyOf(s))).toMatchObject(running);
  });

  it.each([
    ["does not count an ended subagent command after a cold parent window in pane status, and holds no queue for it (#2601)", "suite", Date.parse(at(0)), "idle", (s: Session) => {
      s.notify("suite", 3, cmdDone); s.notify("review", 4); expect(stateOf(s).running).toBe(0);
    }, undefined, undefined, (s: Session, st: ClaudeSubagentStatus) => { expect(st.countOf("p1")).toBe(0); expect(s.path).toBeTruthy(); }],
    ["counts an ended command once its history is read despite a skipped record, holding no queue meanwhile", "suite", null, "idle", (s: Session) => {
      s.notify("suite", 3, cmdDone); s.notify("review", 4); s.parent({ type: "progress", value: "x".repeat(2 * 1024 * 1024) });
    }, undefined, { complete: true }, (s: Session) => { expect(stateOf(s)).toMatchObject({ historyPending: false, running: 0 }); }],
    ["leaves a pane's queue and rest as without history when a still-running command's history has an unreadable record (#2069)", "watch", null, "working", (s: Session) => {
      s.parent({ type: "progress", value: "x".repeat(2 * 1024 * 1024) }); appendFileSync(s.path, "not json\n");
    }, (s: Session) => { s.prompt(50); s.answer(51, [{ type: "text", text: "OK" }]); s.turnDuration(51); forgetSubagents(); }, { complete: true, ends: [] }, (_s: Session, st: ClaudeSubagentStatus) => { expect(st.countOf("p1")).toBe(1); expect(st.restsOn("p1")).toBe(true); }],
  ] as const)("%s", async (_title, taskId, startedAt, agentStatus, prepare, afterCold, expectedHistory, verifyAfter) => {
    const { s } = setupCold(taskId, prepare);
    afterCold?.(s);
    const status = statusFor(s, {}, startedAt);
    await status.refresh([makePane("p1", "claude", null, agentStatus)]);
    expect(status.holdsQueue("p1")).toBe(false);
    if (agentStatus === "working") expect(status.restsOn("p1")).toBe(true);
    const history = await historyOf(s);
    if (expectedHistory) expect(history).toMatchObject(expectedHistory);
    status.poll();
    verifyAfter(s, status);
    expect(status.holdsQueue("p1")).toBe(false);
  });

  it.each([
    ["never ends a command with an end older than its launch: an id used again is a new command", true, 50, 55, "completed", cmdDone],
    ["ends each use of a reused id at its own end inside the window", false, 10, 12, "failed", { status: "failed", summary: "Background command failed", carriers: ["queue" as const] }],
  ] as const)("%s", async (_title, cold, relaunchAt, endAt, endStatus, endOpts) => {
    const s = session();
    s.bash("bash_1", 1); s.notify("bash_1", 2, cmdDone);
    if (cold) pastParentWindow(s.path);
    s.bash("bash_1", relaunchAt);
    if (cold) forgetSubagents();
    const history = cold ? await historyOf(s) : undefined;
    if (cold) expect(history!.ends.map((e) => e.id)).toContain("bash_1");
    const task = () => cold ? wholeTask(s, "bash_1", history) : stateOf(s).tasks.find((t) => t.id === "bash_1");
    expect(task()).toMatchObject({ status: "running", started_at: at(relaunchAt), ended_at: null });
    s.notify("bash_1", endAt, endOpts);
    expect(task()).toMatchObject({ status: endStatus, started_at: at(relaunchAt), ended_at: at(endAt) });
  });

  it.each([
    ["takes no historical end from a row naming another session", (s: Session, file: string) => {
      s.bash("mine", 2, { file });
      for (const [id, sessionId] of [["same", "22222222-2222-4222-8222-222222222222"], ["mine", SESSION]] as const) {
        s.parent({ type: "queue-operation", operation: "enqueue", sessionId, timestamp: at(3), content: noticeBlock(id, { toolUseId: null, summary: "Background command finished" }) });
      }
    }, false],
    ["never ends a launch with a historical end told of another call", (s: Session, file: string) => {
      s.notify("same", 3, { toolUseId: "toolu_earlier", ...cmdDone });
      s.bash("mine", 2, { file });
      s.notify("mine", 3, cmdDone);
    }, true],
  ] as const)("%s", async (_title, prepare, checkEnds) => {
    const { s } = setupCold("same", prepare);
    const history = await historyOf(s);
    if (checkEnds) expect(history!.ends.map((e) => e.id)).toEqual(["same", "mine"]);
    expect(wholeTask(s, "same", history)).toMatchObject({ status: "running", ...(checkEnds ? { ended_at: null } : {}) });
    expect(wholeTask(s, "mine", history)).toMatchObject({ status: "completed", ended_at: at(3) });
  });

  it.each([
    ["takes no historical end back before the bytes it came from are checked again after a rewrite that grew the transcript", false],
    ["takes no end from history evidence handed over before a rewrite that grew the transcript", true],
  ] as const)("%s", async (_title, passHistory) => {
    const s = session();
    const file = s.agent("review", { steps: [[1, 1]] });
    s.bash("suite", 2, { file });
    const before = statSync(s.path).size;
    s.notify("suite", 3, cmdDone);
    const notice = readFileSync(s.path).subarray(before);
    pastParentWindow(s.path); forgetSubagents();
    const history = await historyOf(s);
    if (passHistory) expect(history!.ends.map((e) => e.id)).toEqual(["suite"]);
    else expect(wholeTask(s, "suite")).toMatchObject({ status: "completed" });
    const rewritten = Buffer.from(notice.toString("utf8").replaceAll("suite", "other"));
    const fd = fs.openSync(s.path, "r+"); fs.writeSync(fd, rewritten, 0, rewritten.length, before); fs.closeSync(fd);
    s.prompt(60);
    if (passHistory) {
      expect(wholeTask(s, "suite", history)).toMatchObject({ status: "running", ended_at: null });
    } else {
      const state = stateOf(s);
      expect(state.tasks.find((t) => t.id === "suite")).toMatchObject({ status: "running", ended_at: null });
      expect(state.historyPending).toBe(true);
    }
  });

  it.each([
    ["leaves a command running when an end in another transcript has its launch's very millisecond", (s: Session) => {
      s.bash("same", 2, { file: s.agent("review", { steps: [[1, 1]] }) });
      s.parent({ type: "queue-operation", operation: "enqueue", timestamp: at(2), content: noticeBlock("same", { toolUseId: null, summary: "Background command finished" }) });
      expect(wholeTask(s, "same")).toMatchObject({ status: "running", ended_at: null });
      s.notify("same", 2, cmdDone);
      expect(wholeTask(s, "same")).toMatchObject({ status: "completed", ended_at: at(2) });
    }],
    ["ends a command stopped in its launch's very millisecond, written after it in the same transcript", (s: Session) => {
      s.bash("same", 2);
      s.user(2, [{ type: "tool_result", tool_use_id: "toolu_stop" }], { toolUseResult: { task_id: "same", task_type: "local_bash" } });
      expect(wholeTask(s, "same")).toMatchObject({ status: "cancelled", ended_at: at(2) });
    }],
  ] as const)("%s", (_title, run) => run(session()));

  it("starts no history read for a watcher heard after the tracker stopped and the last server let go", async () => {
    const { s } = setupCold("watch");
    const hold = holdCommandHistory();
    const status = statusFor(s);
    await status.refresh([makePane("p1", "claude", null)]);
    expect(commandHistorySize().sessions).toBe(1);
    copyFileSync(s.path, `${s.path}.copy`); renameSync(`${s.path}.copy`, s.path);
    commandHistory(s.path, statSync(s.path).size, false);
    status.stop(); hold();
    expect(commandHistorySize()).toMatchObject({ sessions: 0, waiting: 0 });
    status.poll();
    // every microtask queued so far has run once a macrotask comes round
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(commandHistorySize()).toMatchObject({ sessions: 0, waiting: 0, draining: false, timers: 0 });
  });

  it("retries a history watch refused by cache capacity and then drains chunks without more polling", async () => {
    const { s } = setupCold("suite", (sess) => {
      appendFileSync(sess.path, json({ type: "progress", value: "x".repeat(1024) }).repeat(2048));
      sess.notify("suite", 3, cmdDone);
    });
    const owners: (() => void)[] = [];
    let counted: (running: number) => void = () => {};
    const status = statusFor(s, { onChange: (_p, running) => counted(running) });
    try {
      for (let i = 0; i < 16; i++) {
        const p = join(s.project, `owned-${i}.jsonl`);
        writeFileSync(p, "{}\n");
        expect(commandHistory(p, 0, false)).not.toBeNull();
        const release = watchCommandHistory(p, () => {});
        expect(release).not.toBeNull();
        owners.push(release!);
      }
      await status.refresh([makePane("p1", "claude", null)]);
      expect(commandHistorySize()).toMatchObject({ sessions: 16 });
      expect(commandHistory(s.path, statSync(s.path).size, false)).toBeNull();
      expect(watchCommandHistory(s.path, () => {})).toBeNull();
      expect(await historyOf(s, 20)).toBeNull();
      expect(status.countOf("p1")).toBe(1);
      const drained = new Promise<void>((resolve) => { counted = (r) => { if (r === 0) resolve(); }; });
      owners.shift()!(); status.poll();
      await drained;
      const history = commandHistory(s.path, statSync(s.path).size, false);
      expect(history!.through).toBeGreaterThan(2 * 1024 * 1024);
      expect(history!.ends.map((e) => e.id)).toContain("suite");
      expect(status.countOf("p1")).toBe(0);
    } finally { for (const release of owners) release(); }
  });

  it("releases a cold-window history wait after a partial final record is completed", async () => {
    const partial = '{"type":"progress","value":"unfinished';
    const { s } = setupCold("watch");
    appendFileSync(s.path, partial); forgetSubagents();
    wholeClaudeSubagents(s.path, true, NOW);
    const boundary = statSync(s.path).size;
    expect(await waitCommandHistory(s.path, boundary, 60_000)).toMatchObject({ complete: false, through: boundary - Buffer.byteLength(partial) });
    expect(stateOf(s).historyPending).toBe(true);
    appendFileSync(s.path, '"}\n');
    expect(await waitCommandHistory(s.path, boundary)).toMatchObject({ complete: true });
    const state = stateOf(s);
    expect(state.historyPending).toBe(false);
    expect(state.tasks.find((t) => t.id === "watch")).toMatchObject({ status: "running" });
  }, 5000);

  it("reads a whole list on through a transcript appended past what a call reads (#2511)", () => {
    const s = session();
    expect(wholeClaudeSubagents(s.path, true, NOW)).toEqual([]);
    pastParentWindow(s.path, 26); s.bash("cmd", 2);
    expect(wholeClaudeSubagents(s.path, true, NOW).map((t) => t.id)).toEqual(["cmd"]);
  });

  it("stops reading a whole list on once its time is up, and answers with what it read (#2511)", () => {
    const s = session();
    const big = json({ type: "user", timestamp: at(1), message: { role: "user", content: "go" } }) + Array.from({ length: 5000 }, (_, i) => body(`m${i}`, 2, null)).join("");
    for (const id of ["a", "b"]) writeFileSync(s.agent(id, { steps: [] }), big);
    const cut = wholeClaudeSubagents(s.path, true, NOW, null, 1, () => 1);
    expect(cut.map((t) => t.id).sort()).toEqual(["a", "b"]);
    expect(cut.some((t) => t.turns === null)).toBe(true);
    forgetSubagents();
    expect(wholeClaudeSubagents(s.path, true, NOW).every((t) => t.turns !== null)).toBe(true);
  });

  it("tells the status of every agent on the first call, whatever the budget has reached", () => {
    const s = session();
    const head = json({ type: "user", timestamp: at(1), message: { role: "user", content: "go" } });
    for (let n = 0; n < 8; n++) writeFileSync(s.agent(`idle${n}`, { steps: [] }), head + Array.from({ length: 1500 }, (_, i) => body(`m${i}`, 2, null)).join("") + body("last", 3, "end_turn"));
    writeFileSync(s.agent("busy", { steps: [] }), head + Array.from({ length: 1500 }, (_, i) => body(`b${i}`, 2, null)).join(""));
    const first = claudeSubagents(s.path, true, NOW);
    expect(first.filter((t) => t.status === "running").map((t) => t.id)).toEqual(["busy"]);
    expect(first).toHaveLength(9);
    expect(first.every((t) => t.started_at === at(1))).toBe(true);
    expect(first.some((t) => t.turns === null)).toBe(true);
    expect(first.find((t) => t.id === "idle0")).toMatchObject({ status: "completed", ended_at: at(3) });
    for (let call = 0; call < 3; call++) claudeSubagents(s.path, true, NOW);
    const done = claudeSubagents(s.path, true, NOW);
    expect(done.every((t) => t.turns !== null)).toBe(true);
    expect(done.find((t) => t.id === "idle0")?.turns).toBe(1501);
    expect(done.filter((t) => t.status === "running")).toHaveLength(1);
  });

  it("leaves out an agent whose status cannot be told yet, rather than showing it running", () => {
    const s = session();
    writeFileSync(s.agent("long", { steps: [] }), Array.from({ length: 9000 }, (_, i) => body(`m${i}`, 2, null)).join("") + body("last", 3, "end_turn").replace('"pad":"', `"pad":"${"p".repeat(200_000)}`));
    expect(ids(s.path)).toEqual([]);
    for (let call = 0; call < 3; call++) ids(s.path);
    expect(ids(s.path)).toEqual(["long:completed"]);
  });
});

describe("claudeSubagents, a long-lived session's old history (#2510)", () => {
  it("checks an agent file last written over a day ago again only once a minute, and lists one written since then", () => {
    const s = session();
    for (let i = 0; i < 50; i++) touch(s.agent(`old${i}`), NOW - 2 * DAY_MS);
    s.agent("new1");
    expect(ids(s.path)).toEqual(["new1:running"]);
    const stats = spyOn(fs, "lstatSync");
    try {
      s.work("old7", 50, 5);
      writeFileSync(s.metaPath("late"), JSON.stringify({ agentType: "reviewer", description: "task late" }));
      claudeSubagents(s.path, true, NOW + 1000);
      s.work("late", 51, 5);
      expect(claudeSubagents(s.path, true, NOW + 2000).map((t) => t.id)).toEqual(expect.arrayContaining(["late", "new1"]));
      expect(stats.mock.calls.filter(([p]) => basename(String(p)).startsWith("agent-old"))).toEqual([]);
      expect(claudeSubagents(s.path, true, NOW + 60_000).map((t) => `${t.id}:${t.status}`)).toContain("old7:running");
    } finally { stats.mockRestore(); }
  });

  it("lists a folder of any size reading at most MAX_NAMES of its names (#3348)", () => {
    const s = session();
    const dir = dirname(s.agent("a1"));
    for (let i = 0; i < 6000; i += 1) writeFileSync(join(dir, `junk-${i}`), "");
    const open = fs.opendirSync;
    let names = 0;
    const listed = spyOn(fs, "readdirSync");
    const opened = spyOn(fs, "opendirSync").mockImplementation((p, o) => {
      const folder = open(p, o);
      const next = folder.readSync.bind(folder);
      folder.readSync = () => { const e = next(); if (e !== null) names += 1; return e; };
      return folder;
    });
    try {
      stateOf(s);
      expect(listed.mock.calls.filter(([p]) => String(p) === dir)).toEqual([]);
      expect(opened).toHaveBeenCalledTimes(1);
      expect(names).toBe(5000);
    } finally { opened.mockRestore(); listed.mockRestore(); }
  });

  it.each([
    ["counts an old agent resumed while the session's transcript stays quiet, once its minute is up", [makePane()]],
    ["counts a resumed old agent on every pane of the session, whichever pane rechecked it first", [makePane(), makePane("p2", "claude", "s2")]],
  ] as const)("%s", async (_title, panes) => {
    const s = session();
    const old = s.agent("old1"); s.agent("new1");
    let clock = Date.now() + 5000;
    touch(old, clock - 2 * DAY_MS);
    const status = statusFor(s, { now: () => clock });
    await status.refresh([...panes]); status.poll();
    expect(panes.map((p) => status.countOf(p.pane_id))).toEqual(panes.map(() => 1));
    s.work("old1", 50, 5); touch(old, clock - 1000); clock += 60_000;
    if (panes.length === 1) status.poll(); else for (const p of panes) status.poll(p.pane_id);
    expect(panes.map((p) => status.countOf(p.pane_id))).toEqual(panes.map(() => 2));
  });
});

/**
 * Claude Code 2.1.326 writes no `turn_duration` at the end of a turn while an in-process teammate runs (an idle one
 * too) or a detached tool call awaits its result: it writes it once that work is over, if no turn began meanwhile.
 */
describe("ClaudeSubagentStatus, a turn Claude Code ends with no turn_duration while a teammate works", () => {
  const sleeper = (s: Session) => {
    writeFileSync(s.metaPath("asleeper-1"), JSON.stringify({ agentType: "sleeper", name: "sleeper", description: "Sleep teammate", spawnDepth: 0, requestShape: "background", taskKind: "in_process_teammate", teamName: "session-11111111" }));
    writeFileSync(s.filePath("asleeper-1"), [
      json({ isSidechain: true, sessionId: SESSION, agentId: "asleeper-1", type: "user", timestamp: at(1), message: { role: "user", content: "sleep" } }),
      json({ isSidechain: true, sessionId: SESSION, agentId: "asleeper-1", type: "assistant", timestamp: at(1), message: { id: "m1", role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "toolu_sleep", name: "Bash", input: { command: "sleep 100" } }] } }),
    ].join(""));
  };
  const feedback = (s: Session, minute: number) => s.user(minute, "Stop hook feedback:\n[node stop-hook.mjs]: keep going", { isSidechain: false, isMeta: true });
  const setupSleeper = async (beforeTrack?: (s: Session) => void, skipDefault = false) => {
    const s = session();
    if (!skipDefault) { s.prompt(1); sleeper(s); }
    beforeTrack?.(s);
    const status = statusFor(s);
    await status.refresh([makePane("p1", "claude", "s1", "working")]);
    const pollRest = (expected?: boolean) => { status.poll(); const r = status.restsOn("p1"); if (expected !== undefined) expect(r).toBe(expected); return r; };
    return { s, status, pollRest };
  };

  it("rests on the session's answer and its Stop hooks' summary while the teammate works", async () => {
    const { s, status, pollRest } = await setupSleeper();
    expect(status.countOf("p1")).toBe(1);
    expect(status.restsOn("p1")).toBe(false);
    s.answer(2); s.hooksRan(2); pollRest(true);
    s.prompt(3); pollRest(false);
  });

  it.each([
    ["rests on the answer alone in a session that has run no Stop hook", (s: Session) => { s.answer(2); }, true],
    ["rests at the summary of a hook that stopped the turn outright, though another one's feedback came before it", (s: Session) => { s.answer(2); feedback(s, 2); s.hooksRan(2, { hookErrors: ["keep going"], preventedContinuation: true, stopReason: "stopped by the other hook" }); }, true],
    ["rests at the summary of hooks one of which stopped the turn outright, whatever context another gave", (s: Session) => { s.answer(2); s.hooksRan(2, { hookAdditionalContext: ["noted"], preventedContinuation: true, stopReason: "stopped by the hook" }); }, true],
    ["is at work again once a prompt sent during the turn is taken into it after its answer", (s: Session) => { s.answer(2); s.parent({ type: "attachment", isSidechain: false, timestamp: at(2), attachment: { type: "queued_command", commandMode: "prompt", prompt: "and the tests" } }); }, false],
  ] as const)("%s", async (_title, act, resting) => {
    const { s, pollRest } = await setupSleeper();
    act(s); pollRest(resting);
  });

  it.each([
    ["waits for the summary in a session that runs Stop hooks: they still run after the answer",
      (s: Session) => { s.prompt(1); s.answer(1); s.rest(1); s.prompt(2); sleeper(s); },
      (s: Session) => s.hooksRan(3)],
    ["takes an answer as the rest again once a turn of a session that ran Stop hooks ended with no summary (a /goal's hook is gone)",
      (s: Session) => { s.prompt(1); s.answer(1); s.hooksRan(1); s.prompt(2); sleeper(s); },
      (s: Session) => { s.user(4, "Another Claude session sent a message: done", { isSidechain: false, turnPosition: { promptIndex: 2, turnIndex: 4 } }); s.parent({ type: "api-request", timestamp: at(4) }); s.answer(4); }],
  ] as const)("%s", async (_title, beforeTrack, finish) => {
    const { s, pollRest } = await setupSleeper(beforeTrack, true);
    s.answer(3); pollRest(false);
    finish(s); pollRest(true);
  });

  it("takes no summary as the rest after a hook that blocked the stop or gave the model context, and rests at the end of the turn that went on", async () => {
    const goOn: [string, (s: Session, m: number) => void][] = [
      ["blocked", (s, m) => { feedback(s, m); s.hooksRan(m, { hookErrors: ["keep going"] }); }],
      ["gave context", (s, m) => s.hooksRan(m, { hookAdditionalContext: ["the review found two issues"] })],
    ];
    for (const [how, hook] of goOn) {
      for (const first of [true, false]) {
        const { s, status } = await setupSleeper((sess) => { if (!first) { sess.prompt(0); sess.answer(0); sess.hooksRan(0); } sess.prompt(1); sleeper(sess); }, true);
        try {
          s.answer(2); hook(s, 2); status.poll(); expect([how, first, status.restsOn("p1")]).toEqual([how, first, false]);
          s.parent({ type: "api-request", timestamp: at(3) }); s.answer(3); status.poll(); expect([how, first, status.restsOn("p1")]).toEqual([how, first, false]);
          s.hooksRan(3); status.poll(); expect([how, first, status.restsOn("p1")]).toEqual([how, first, true]);
        } finally { status.stop(); }
      }
    }
  });

  it.each([
    ["takes no summary written after a /loop fire as the rest: the fire's turn begins", [true], {}],
    ["keeps a fire's hold through a summary of hooks that stopped the turn before it outright", [true, false], { preventedContinuation: true, stopReason: "stopped by the hook" }],
  ] as const)("%s", async (_title, loops, hookExtra) => {
    for (const loop of loops) {
      const { s, status } = await setupSleeper((sess) => { sess.answer(1); sess.hooksRan(1); sess.prompt(2); });
      try {
        s.answer(3);
        s.parent({ type: "system", subtype: "scheduled_task_fire", timestamp: at(3), ...(loop ? { taskKind: "loop" } : {}), taskId: "591b6f5a" });
        s.hooksRan(3, hookExtra); status.poll();
        expect([loop, status.loopHolds("p1"), status.restsOn("p1")]).toEqual([loop, true, false]);
      } finally { status.stop(); }
    }
  });

  it("reads a turn begun since the last poll when a send asks whether the pane still rests", async () => {
    const { s, status } = await setupSleeper((sess) => { sess.answer(1); sess.hooksRan(1); });
    expect([status.restsOn("p1"), status.restsOnNow("p1")]).toEqual([true, true]);
    s.user(2, "Another Claude session sent a message: done", { isSidechain: false, turnPosition: { promptIndex: 1, turnIndex: 2 } });
    expect(status.restsOn("p1")).toBe(true);
    expect(status.restsOnNow("p1")).toBe(false);
    expect(status.restsOn("p1")).toBe(false);
  });

  it("takes no answer that calls a tool, no API error and no subagent's answer for the session's rest", async () => {
    const { s, pollRest } = await setupSleeper();
    for (const [content, extra] of [
      [[{ type: "text", text: "looking" }, { type: "tool_use", id: "toolu_read", name: "Read", input: {} }], {}],
      [[{ type: "text", text: "API Error: 529 overloaded" }], { isApiErrorMessage: true }],
      [[{ type: "text", text: "done" }], { isSidechain: true }],
    ] as [unknown[], object][]) { s.answer(2, content, extra); pollRest(false); }
  });

  it.each([
    ["ends a /loop turn's hold on the queue at its answer in a session that runs no Stop hook", [false], (s: Session) => {
      s.fire(2); s.user(2, "check the deploy", { isMeta: true, isSidechain: false, permissionMode: "auto", turnOrigin: "scheduled", wakeupSource: "loop_wakeup" });
    }],
    ["ends a notice's turn's hold on the queue at that turn's answer, and its summary in a session that runs Stop hooks", [true, false], (s: Session) => {
      s.user(2, noticeBlock("bq1", { toolUseId: null }), { isSidechain: false, origin: { kind: "task-notification" }, permissionMode: "auto", turnOrigin: "task_notification" });
    }],
  ] as const)("%s", async (_title, hookedCases, startTurn) => {
    for (const hooked of hookedCases) {
      const { s, status } = await setupSleeper((sess) => { sess.answer(1); if (hooked) sess.hooksRan(1); });
      try {
        startTurn(s); status.poll();
        expect([hooked, status.loopHolds("p1"), status.restsOn("p1")]).toEqual([hooked, true, false]);
        s.answer(3); status.poll();
        expect([hooked, status.loopHolds("p1"), status.restsOn("p1")]).toEqual([hooked, hooked, !hooked]);
        if (hooked) { s.hooksRan(3); status.poll(); expect([hooked, status.loopHolds("p1"), status.restsOn("p1")]).toEqual([hooked, false, true]); }
      } finally { status.stop(); }
    }
  });
});
