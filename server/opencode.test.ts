import { afterAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ConversationPart, ConversationTurn } from "../shared/protocol.ts";
import * as herdr from "./herdr/client.ts";
import { forgetOpencodeRead, forgetOpencodeState, OPENCODE_ROW_SIZE, opencodeConversation, opencodeDatabasePath, opencodeFreshSession, opencodeImage, opencodeReadKey, opencodeRecord, opencodeSessionId, opencodeSessionsTitled, opencodeToolOutput, opencodeTurns, pageStart, type OpencodeAnswer, type RowMeta } from "./opencode.ts";
import { tempTracker } from "./server-test-helpers.ts";

const tracker = tempTracker("herdr-opencode-store-");
const root = tracker.make();
const opened: Database[] = [];
afterAll(() => { for (const db of opened) db.close(); tracker.cleanup(); });
beforeEach(() => forgetOpencodeState());

const SCHEMA = `
CREATE TABLE session_v2 (
  id text PRIMARY KEY, project_id text NOT NULL, parent_id text, slug text NOT NULL, directory text NOT NULL,
  title text, version text NOT NULL, revert text, time_created integer NOT NULL, time_updated integer NOT NULL
);
CREATE TABLE session_message (
  id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL,
  time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL,
  CONSTRAINT fk_session_message_session_id_session_v2_id_fk FOREIGN KEY (session_id) REFERENCES session_v2(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message (session_id, seq);
CREATE INDEX session_message_session_type_seq_idx ON session_message (session_id, type, seq);
`;

const SCHEMA_V1 = `
CREATE TABLE session (
  id text PRIMARY KEY, project_id text NOT NULL, slug text NOT NULL, directory text NOT NULL,
  title text NOT NULL, version text NOT NULL, revert text, model text,
  time_created integer NOT NULL, time_updated integer NOT NULL
);
CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
CREATE INDEX message_session_time_created_id_idx ON message (session_id, time_created, id);
CREATE TABLE part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
CREATE INDEX part_message_id_id_idx ON part (message_id, id);
CREATE INDEX part_session_idx ON part (session_id);
`;

let stores = 0, ids = 0;
const T0 = Date.parse("2026-10-07T09:00:00Z");
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_URI = `data:image/png;base64,${PNG.toString("base64")}`;

function openDb(name: string, schema: string) {
  const path = join(root, name);
  const db = new Database(path, { create: true });
  opened.push(db);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF");
  db.exec(schema);
  return { path, db };
}

function store(session = "ses_test1") {
  const { path, db } = openDb(`opencode-${++stores}.db`, SCHEMA);
  db.query("INSERT INTO session_v2 (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES (?, 'global', 'slug', ?, 'Test', '2.0.24', ?, ?)").run(session, root, T0, T0);
  let seq = 3;
  const add = (type: string, data: Record<string, unknown>, opts: { id?: string; session?: string } = {}): string => {
    const id = opts.id ?? `msg_${(++ids).toString().padStart(6, "0")}TEST`;
    seq += 1 + (ids % 3);
    db.query("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, opts.session ?? session, type, seq, T0 + seq, T0 + seq, JSON.stringify(data));
    return id;
  };
  const prompt = (text: string) => add("user", { time: { created: T0 }, text, files: [], agents: [] });
  const answer = (text: string, extra: Record<string, unknown> = {}) => add("assistant", {
    time: { created: T0 + 1, completed: T0 + 2 }, agent: "build", model: { id: "deepseek-v4.1-flash", providerID: "opencode-go", variant: "default" },
    content: [{ type: "text", text }], finish: "stop", tokens: { input: 10, output: 5, reasoning: 1, cache: { read: 100, write: 0 } }, ...extra,
  });
  const idle = () => add("idle", { time: { created: T0 + 3 }, outcome: "succeeded" });
  return { path, db, session, add, prompt, answer, idle };
}

function storeV24() {
  const s = store();
  s.db.exec(`
    UPDATE session_v2 SET version = '2.4.1';
    CREATE TABLE session_part (
      message_id text NOT NULL, session_id text NOT NULL, ordinal integer NOT NULL,
      type text NOT NULL, call_id text, time_created integer NOT NULL, time_updated integer NOT NULL,
      data text NOT NULL, PRIMARY KEY (message_id, ordinal)
    );
    CREATE INDEX session_part_session_message_idx ON session_part (session_id, message_id, ordinal);
  `);
  const part = (messageId: string, ordinal: number, data: Record<string, unknown>, updated = T0) => {
    s.db.query("INSERT OR REPLACE INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(messageId, s.session, ordinal, String(data.type), typeof data.id === "string" ? data.id : null, T0, updated, JSON.stringify(data));
  };
  return { ...s, part };
}

function storeV1(session = "ses_old1") {
  const { path, db } = openDb(`opencode-v1-${++stores}.db`, SCHEMA_V1);
  db.query("INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES (?, 'global', 'slug', ?, 'Old', '1.18.32', ?, ?)").run(session, root, T0, T0);
  let clock = T0, parts = 0;
  const message = (role: string, data: Record<string, unknown>): string => {
    const id = `msg_${(++ids).toString().padStart(6, "0")}V1`;
    clock += 1;
    db.query("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)")
      .run(id, session, clock, clock, JSON.stringify({ role, time: { created: clock }, ...data }));
    return id;
  };
  const part = (messageId: string, data: Record<string, unknown>): void => {
    clock += 1;
    db.query("INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)")
      .run(`prt_${(++parts).toString().padStart(6, "0")}V1`, messageId, session, clock, clock, JSON.stringify(data));
  };
  const user = (text: string): string => {
    const id = message("user", { agent: "build", model: { modelID: "deepseek-v4.1-flash", providerID: "opencode-go" }, summary: { diffs: [] } });
    part(id, { type: "text", text });
    return id;
  };
  const assistant = (blocks: Record<string, unknown>[], extra: Record<string, unknown> = {}): string => {
    const id = message("assistant", { modelID: "deepseek-v4.1-flash", providerID: "opencode-go", ...extra });
    for (const block of blocks) part(id, block);
    return id;
  };
  return { path, db, session, message, part, user, assistant };
}

type ToolPart = Extract<ConversationPart, { kind: "tool" }>;
const page = (answer: OpencodeAnswer) => { if (answer.kind !== "page") throw new Error(`expected a page, got ${JSON.stringify(answer)}`); return answer; };
const conv = (s: { path: string; session: string }, opts?: Parameters<typeof opencodeConversation>[2], rowSize?: Parameters<typeof opencodeConversation>[3]) =>
  page(opencodeConversation(s.path, s.session, opts, rowSize));
const tool = (name: string, state: Record<string, unknown>, id = "call_1") => ({ type: "tool", id, name, executed: false, state, time: { created: T0, completed: T0 } });
const record = (type: string, data: Record<string, unknown>, id = "msg_row1") => opencodeRecord(id, type, data);
const toolParts = (r: ReturnType<typeof record>) => (r !== null && r.role === "assistant" ? r.parts : []) as ToolPart[];
const userTexts = (turns: ConversationTurn[]) => turns.filter((t) => t.role === "user").map((t) => (t.parts[0] as { text: string }).text);
const seed = (s: ReturnType<typeof store>, n: number, withIdle = true) => { for (let i = 0; i < n; i++) { s.prompt(`p${i}`); s.answer(`a${i}`); if (withIdle) s.idle(); } };
const withExclusiveLock = (s: ReturnType<typeof store>, fn: () => void) => {
  s.db.exec("PRAGMA journal_mode = DELETE");
  const writer = new Database(s.path);
  opened.push(writer);
  writer.exec("BEGIN EXCLUSIVE");
  try { fn(); } finally { writer.exec("ROLLBACK"); }
};

describe("where OpenCode keeps its store", () => {
  it("follows the paths OpenCode resolves for itself, the same on every platform", () => {
    const home = join(root, "home"), data = join(root, "data"), elsewhere = join(root, "elsewhere", "x.db");
    for (const [env, expected] of [
      [{}, join(home, ".local", "share", "opencode", "opencode.db")],
      [{ XDG_DATA_HOME: data }, join(data, "opencode", "opencode.db")],
      [{ OPENCODE_DB: "other.db" }, join(home, ".local", "share", "opencode", "other.db")],
      [{ OPENCODE_DB: elsewhere, XDG_DATA_HOME: data }, resolve(elsewhere)],
      [{ OPENCODE_DB: ":memory:" }, null],
    ] as [Record<string, string>, string | null][]) expect(opencodeDatabasePath(env, home)).toBe(expected);
  });

  it("binds a pane by the session herdr's OpenCode integration reported, and nothing else", () => {
    const sess = (value: string, agent = "opencode", kind = "id", source = "herdr:opencode") => ({ agent_session: { agent, kind, source, value } });
    expect(opencodeSessionId(sess("ses_eea6b0be2ffef1CA3bgZXhfSW2"))).toBe("ses_eea6b0be2ffef1CA3bgZXhfSW2");
    for (const bad of [
      sess("ses_eea6b0be2ffef1CA3bgZXhfSW2", "pi"),
      sess("/home/u/session.jsonl", "opencode", "path"),
      sess("ses_abc", "opencode", "id", "something-else"),
      ...["ses_", "ses_../x", "ses_a b", "msg_abc", "ses_a'; DROP TABLE x"].map((v) => sess(v)),
      { agent_session: null },
      {},
    ]) expect(opencodeSessionId(bad)).toBeNull();
  });
});

describe("OpenCode's rows as a conversation", () => {
  it("folds a prompt's steps, with their thinking, tools and outputs, into one answer", () => {
    const turns = opencodeTurns([
      record("user", { time: { created: T0 }, text: "Create hello.txt", files: [], agents: [] }),
      record("assistant", {
        time: { created: T0 + 10, completed: T0 + 20 }, model: { id: "m" }, finish: "tool-calls",
        content: [
          { type: "reasoning", text: "Write it, then read it." },
          tool("write", { status: "completed", input: { path: "hello.txt", content: "hi\n" }, content: [{ type: "text", text: "Created file successfully: hello.txt" }] }),
        ],
      }),
      record("assistant", {
        time: { created: T0 + 30, completed: T0 + 40 }, finish: "tool-calls",
        content: [tool("shell", { status: "completed", input: { command: "cat hello.txt" }, content: [{ type: "text", text: "hi\n" }], metadata: { exit: 0 } })],
      }),
      record("assistant", { time: { created: T0 + 50, streamed: T0 + 55, completed: T0 + 60 }, content: [{ type: "text", text: "It says hi." }], finish: "stop" }),
      record("idle", { time: { created: T0 + 61 }, outcome: "succeeded" }),
    ]);
    expect(turns).toEqual([
      { role: "user", ts: new Date(T0).toISOString(), parts: [{ kind: "text", text: "Create hello.txt" }] },
      {
        role: "assistant", ts: new Date(T0 + 10).toISOString(), end_ts: new Date(T0 + 60).toISOString(), parts: [
          { kind: "thinking", text: "Write it, then read it." },
          { kind: "tool", name: "write", call_id: "call_1", summary: "hello.txt", input: JSON.stringify({ path: "hello.txt", content: "hi\n" }, null, 2), output: "Created file successfully: hello.txt", state: "ok" },
          { kind: "tool", name: "shell", call_id: "call_1", summary: "cat hello.txt", input: JSON.stringify({ command: "cat hello.txt" }, null, 2), output: "hi\n", state: "ok" },
          { kind: "text", text: "It says hi.", phase: "final_answer" },
        ],
      },
    ]);
  });

  it("shows a prompt as typed, with its pasted images and the skills it mentions", () => {
    const user = record("user", {
      time: { created: T0 }, text: "expanded prompt", metadata: { displayText: "look at [Image 1] @review" },
      files: [
        { data: PNG.toString("base64"), mime: "image/png", source: { type: "inline" }, name: "clipboard" },
        { mime: "image/png", source: { type: "file", path: "/etc/shot.png" }, name: "shot.png" },
        { data: "PGh0bWw+", mime: "text/html", source: { type: "inline" } },
      ],
      skills: [{ id: "review", name: "review", text: "<skill_content>…</skill_content>" }, { id: "bad\nname", name: "bad\nname" }],
      agents: [],
    }, "msg_user1");
    expect(user).toEqual({
      role: "user", ts: new Date(T0).toISOString(), parts: [
        { kind: "image", media_type: "image/png", ref: "opencode:msg_user1:0" },
        { kind: "text", text: "look at [Image 1] @review" },
        { kind: "skill", skill: { name: "review", evidence: "instructions", status: "loaded" } },
      ],
    });
  });

  it("marks failed tools, names skills/searches, cuts long outputs, and maps tool states including streaming", () => {
    const parts = toolParts(record("assistant", {
      time: { created: T0 }, finish: "tool-calls",
      content: [
        tool("webfetch", { status: "error", input: { url: "https://example.com/" }, error: { type: "unknown", message: "401 GET https://example.com/" } }),
        tool("shell", { status: "completed", input: { command: "false" }, content: [{ type: "text", text: "" }], metadata: { exit: 1 } }),
        tool("skill", { status: "completed", input: { id: "opencode" }, content: [{ type: "text", text: "<skill_content name=\"OpenCode\">…" }] }),
        tool("websearch", { status: "completed", input: { query: "Ovis" }, content: [{ type: "text", text: "results" }] }),
        tool("read", { status: "completed", input: { path: "big.log" }, content: [{ type: "text", text: "x".repeat(5000) }] }),
      ],
    }, "msg_step1"));
    expect(parts.map((p) => [p.name, p.summary, p.error ?? false])).toEqual([
      ["webfetch", "https://example.com/", true], ["shell", "false", true], ["skill", "opencode", false], ["websearch", "Ovis", false], ["read", "big.log", false],
    ]);
    expect(parts[0]!.output).toBe("401 GET https://example.com/");
    expect(parts[2]!.skill).toEqual({ name: "opencode", evidence: "invocation", status: "loaded" });
    expect([parts[4]!.output_ref, parts[4]!.output_size]).toEqual(["msg_step1:4", 5000]);

    const todos = (done: number) => ({ todos: ["a", "b"].map((content, i) => ({ content, status: i < done ? "completed" : "pending", priority: "medium" })) });
    expect(toolParts(record("assistant", {
      time: { created: T0 }, finish: "tool-calls",
      content: [
        tool("todowrite", { status: "completed", input: todos(1), content: [{ type: "text", text: "[]" }] }, "call_a"),
        tool("todowrite", { status: "running", input: todos(2), content: [] }, "call_b"),
        tool("todowrite", { status: "pending", input: {}, content: [] }, "call_c"),
        tool("todowrite", { status: "error", input: todos(2), error: { type: "unknown", message: "invalid" } }, "call_d"),
      ],
    })).map((p) => p.state)).toEqual(["ok", "pending", "pending", "error"]);

    expect(toolParts(record("assistant", {
      time: { created: T0 }, finish: "tool-calls",
      content: [
        tool("todowrite", { status: "completed", input: { todos: [{ content: "a", status: "in_progress" }] }, content: [{ type: "text", text: "Todos updated: 0/1 completed, 1 in progress." }] }, "call_todo_0"),
        { type: "tool", id: "call_todo_1", name: "todowrite", state: { status: "streaming", input: "" }, time: { created: T0 } },
      ],
    })).map((p) => p.state)).toEqual(["ok", "pending"]);
  });

  it("offers tool pictures by message index and distinguishes real step errors from interrupts", () => {
    const parts = toolParts(record("assistant", {
      time: { created: T0 }, finish: "tool-calls",
      content: [
        tool("read", { status: "completed", input: { path: "a.png" }, content: [{ type: "text", text: "Image read successfully" }, { type: "file", uri: PNG_URI, mime: "image/png" }] }),
        tool("read", { status: "completed", input: { path: "b.txt" }, content: [{ type: "file", uri: "data:text/plain;base64,aGk=", mime: "text/plain" }] }),
        tool("read", { status: "completed", input: { path: "c.webp" }, content: [{ type: "file", uri: "data:image/webp;base64,UklGRg==", mime: "image/webp" }] }),
      ],
    }, "msg_pics"));
    expect(parts.map((p) => p.images)).toEqual([[{ media_type: "image/png", ref: "opencode:msg_pics:0" }], undefined, [{ media_type: "image/webp", ref: "opencode:msg_pics:1" }]]);
    const failed = record("assistant", { time: { created: T0 }, content: [], finish: "error", error: { type: "api", message: "Rate limited" } });
    const aborted = record("assistant", { time: { created: T0 }, content: [{ type: "text", text: "partial" }], finish: "error", error: { type: "aborted", message: "Step interrupted" } });
    expect(failed !== null && failed.role === "assistant" && failed.parts).toEqual([{ kind: "text", text: "Error: Rate limited" }]);
    expect(aborted !== null && aborted.role === "assistant" && aborted.parts).toEqual([{ kind: "text", text: "partial" }]);
  });

  it("puts what woke the model in the user's seat, handles subagent outcomes/tags, user shells, and compaction", () => {
    const turns = opencodeTurns([
      record("user", { time: { created: T0 }, text: "run it in the background" }),
      record("assistant", { time: { created: T0 + 1 }, content: [{ type: "text", text: "Started." }], finish: "stop" }),
      record("idle", { time: { created: T0 + 2 }, outcome: "succeeded" }),
      record("synthetic", { metadata: { source: "shell", shellID: "sh_1", jobID: "sh_1", state: "completed", exit: 0 }, time: { created: T0 + 3 }, text: '<shell id="sh_1" state="completed" command="sleep 30 && echo ok">\nok\n\n</shell>', description: "sleep 30 && echo ok" }),
      record("assistant", { time: { created: T0 + 4 }, content: [{ type: "text", text: "It printed ok." }], finish: "stop" }),
      record("synthetic", { metadata: { source: "subagent", childID: "ses_child", agent: "web-search", state: "completed" }, time: { created: T0 + 5 }, text: '<subagent sessionID="ses_child" state="completed" description="Find sources">\nThree sources.\n</subagent>', description: "Find sources" }),
      record("assistant", { time: { created: T0 + 6 }, content: [{ type: "text", text: "The subagent found three." }], finish: "stop" }),
    ]);
    expect(turns.map((t) => [t.role, t.parts])).toEqual([
      ["user", [{ kind: "text", text: "run it in the background" }]],
      ["assistant", [{ kind: "text", text: "Started.", phase: "final_answer" }]],
      ["user", [{ kind: "notice", text: "sleep 30 && echo ok\nok", source: "shell" }]],
      ["assistant", [{ kind: "text", text: "It printed ok.", phase: "final_answer" }]],
      ["user", [{ kind: "task_result", tasks: [{ id: "ses_child", title: "Find sources", agent: "web-search", model: null, status: "completed", duration_ms: null, turns: null, tool_calls: null, tokens: null, result: "Three sources." }] }]],
      ["assistant", [{ kind: "text", text: "The subagent found three.", phase: "final_answer" }]],
    ]);

    const card = (state: string, body: string) => {
      const found = opencodeRecord("msg_wake", "synthetic", { metadata: { source: "subagent", childID: "ses_child", agent: "explore", state }, time: { created: T0 }, text: `<subagent sessionID="ses_child" state="${state}" description="Scan">\n${body}\n</subagent>`, description: "Scan" });
      const part = found?.role === "user" ? found.parts[0] : undefined;
      return part?.kind === "task_result" ? part.tasks[0] : undefined;
    };
    expect([card("error", "provider failed")?.status, card("error", "provider failed")?.result]).toEqual(["failed", "provider failed"]);
    expect(card("cancelled", "Subagent cancelled")?.status).toBe("cancelled");
    const long = card("completed", "x".repeat(20_000));
    expect([long?.result.length, long?.result_cut]).toEqual([16_000, true]);
    const fgStep = opencodeRecord("msg_call", "assistant", {
      time: { created: T0, completed: T0 + 1 }, finish: "tool-calls",
      content: [{ type: "tool", name: "subagent", state: { status: "completed", input: { agent: "explore", description: "Scan", prompt: "scan it" }, content: [{ type: "text", text: '<subagent sessionID="ses_child" state="completed">\nAll clear.\n</subagent>' }], metadata: { sessionID: "ses_child", status: "completed" } } }],
    });
    const fgTool = fgStep?.role === "assistant" ? fgStep.parts[0] : undefined;
    expect(fgTool?.kind === "tool" ? [fgTool.summary, fgTool.output] : null).toEqual(["Scan", "All clear."]);

    expect(opencodeTurns([
      record("shell", { metadata: { background: true }, time: { created: T0 }, shellID: "sh_2", command: "git diff", status: "exited", exit: 0, output: { output: "diff --git a/x b/x\n", size: 19, truncated: false } }),
      record("synthetic", { metadata: { source: "shell", shellID: "sh_2", state: "completed", exit: 0 }, time: { created: T0 + 1 }, text: 'The following shell command was executed by the user:\n<shell id="sh_2">\ndiff\n</shell>' }),
      record("system", { metadata: { notice: "instructions" }, time: { created: T0 + 2 }, text: "New instructions apply from: AGENTS.md", description: "Instructions updated" }),
      record("agent-switched", { time: { created: T0 + 3 }, agent: "plan", previous: "build" }),
      record("model-switched", { time: { created: T0 + 4 }, model: { id: "other" }, previous: { id: "m" } }),
      record("user", { time: { created: T0 + 5 }, text: "commit it" }),
    ]).map((t) => t.parts)).toEqual([[{ kind: "notice", text: "$ git diff\ndiff --git a/x b/x", source: "shell" }], [{ kind: "text", text: "commit it" }]]);
    const win = record("shell", { time: { created: T0 }, command: "dir", output: { output: "a.txt\r\nb.txt\r\n" } });
    expect(win !== null && win.role === "user" && win.parts).toEqual([{ kind: "notice", text: "$ dir\na.txt\r\nb.txt", source: "shell" }]);
    expect(opencodeTurns([
      record("compaction", { time: { created: T0 }, status: "completed", reason: "manual", summary: "## Objective\n- tests" }),
      record("compaction", { time: { created: T0 + 1 }, status: "failed", reason: "auto" }),
    ])).toEqual([{ role: "user", ts: new Date(T0).toISOString(), parts: [{ kind: "compact", text: "## Objective\n- tests" }] }]);
  });
});

describe("a page of an OpenCode session", () => {
  it("reads a short session whole, follows model/variant switches, and drops stale usage on compaction", () => {
    const s = store();
    s.prompt("hello"); s.answer("hi"); s.idle();
    const answer = conv(s);
    expect(answer.cursor).toBeNull();
    expect(answer.history_id).toBe("opencode-ses_test1");
    expect(answer.turns.map((t) => t.parts)).toEqual([[{ kind: "text", text: "hello" }], [{ kind: "text", text: "hi", phase: "final_answer" }]]);
    expect(answer.metadata).toEqual({ model: "deepseek-v4.1-flash", reasoning_effort: null, context: { used: 116, window: null } });

    const s2 = store();
    s2.prompt("one");
    s2.answer("a", { model: { id: "deepseek-v4.1-flash", providerID: "opencode-go", variant: "max" } });
    expect(conv(s2).metadata).toEqual({ model: "deepseek-v4.1-flash", reasoning_effort: "max", context: { used: 116, window: null } });
    s2.add("model-switched", { time: { created: T0 }, model: { id: "glm-5.3", providerID: "opencode-go", variant: "high" } });
    expect(conv(s2).metadata).toEqual({ model: "glm-5.3", reasoning_effort: "high", context: { used: 116, window: null } });
    s2.add("compaction", { time: { created: T0 }, status: "completed", summary: "folded" });
    expect(conv(s2).metadata).toEqual({ model: "glm-5.3", reasoning_effort: "high" });
  });

  it("pages by default and custom prompt counts, holds chat start, and rejects foreign cursors", () => {
    const s = store();
    seed(s, 120);
    const newest = conv(s);
    expect(newest.turns.length).toBe(100);
    expect(newest.turns[0]!.parts).toEqual([{ kind: "text", text: "p70" }]);
    expect(newest.cursor).toMatch(/^opencode-ses_test1:\d+$/);
    const middle = conv(s, { before: newest.cursor! });
    expect(middle.turns[0]!.parts).toEqual([{ kind: "text", text: "p20" }]);
    const oldest = conv(s, { before: middle.cursor! });
    expect(oldest.cursor).toBeNull();
    expect(userTexts([...oldest.turns, ...middle.turns, ...newest.turns])).toEqual(Array.from({ length: 120 }, (_, n) => `p${n}`));
    const since = conv(s, { before: newest.cursor!, since: middle.cursor! });
    expect([since.turns, since.cursor]).toEqual([middle.turns, middle.cursor]);

    const small = conv(s, { prompts: 10 });
    expect(userTexts(small.turns)).toEqual(Array.from({ length: 10 }, (_, n) => `p${110 + n}`));
    expect(userTexts(conv(s, { before: small.cursor!, prompts: 10 }).turns)).toEqual(Array.from({ length: 10 }, (_, n) => `p${100 + n}`));
    expect(conv(s).turns.length).toBe(100);

    const s2 = store();
    seed(s2, 60);
    const n2 = conv(s2);
    expect(conv(s2, { from: n2.cursor! }).cursor).toBe(n2.cursor);
    s2.prompt("p60"); s2.answer("a60"); s2.idle();
    const moved = conv(s2, { from: n2.cursor! });
    expect(moved.cursor).not.toBe(n2.cursor);
    expect(conv(s2, { before: moved.cursor!, since: n2.cursor! }).turns.map((t) => t.parts)).toEqual([[{ kind: "text", text: "p10" }], [{ kind: "text", text: "a10", phase: "final_answer" }]]);
    const [, offset] = n2.cursor!.split(":");
    for (const cursor of [`opencode-ses_other:${offset}`, `${n2.history_id}:999999`, `${n2.history_id}:-1`, "garbage"]) {
      expect(opencodeConversation(s2.path, s2.session, { before: cursor })).toEqual({ kind: "history_changed" });
      expect(opencodeConversation(s2.path, s2.session, { from: cursor })).toEqual({ kind: "history_changed" });
    }
  });

  it("hides what an /undo took back, and refuses a cursor into the turns it deleted", () => {
    const s = store();
    seed(s, 60);
    const undone = s.prompt("undo me");
    s.answer("undone"); s.idle();
    const before = conv(s);
    s.db.query("UPDATE session_v2 SET revert = ? WHERE id = ?").run(JSON.stringify({ messageID: undone }), s.session);
    const staged = conv(s);
    expect(staged.turns.at(-1)!.parts).toEqual([{ kind: "text", text: "a59", phase: "final_answer" }]);
    expect(staged.history_id).not.toBe(before.history_id);
    const { seq } = s.db.query<{ seq: number }, [string]>("SELECT seq FROM session_message WHERE id = ?").get(undone)!;
    s.db.query("DELETE FROM session_message WHERE session_id = ? AND seq >= ?").run(s.session, seq);
    s.db.query("UPDATE session_v2 SET revert = NULL WHERE id = ?").run(s.session);
    s.prompt("instead");
    const committed = conv(s);
    expect(committed.turns.at(-1)!.parts).toEqual([{ kind: "text", text: "instead" }]);
    expect(committed.history_id).toBe(before.history_id);
    const held = conv(s, { from: before.cursor! }).cursor!;
    expect(held).toBe(before.cursor!);
    s.db.query("DELETE FROM session_message WHERE session_id = ? AND seq >= ?").run(s.session, Number(held.split(":").at(-1)) - 1);
    s.prompt("again");
    forgetOpencodeState();
    expect(opencodeConversation(s.path, s.session, { from: held })).toEqual({ kind: "history_changed" });
    expect(opencodeConversation(s.path, s.session, { before: held })).toEqual({ kind: "history_changed" });
    expect(conv(s).turns.at(-1)!.parts).toEqual([{ kind: "text", text: "again" }]);
  });

  it("caches unchanged sessions, sees in-place and same-ms rewrites, handles locked stores, eviction, and missing/invalid DBs", () => {
    const s = store();
    s.prompt("go");
    const step = s.answer("work", { finish: undefined, time: { created: T0 } });
    const first = conv(s);
    expect(conv(s)).toBe(first);
    s.db.query("UPDATE session_message SET data = ?, time_updated = time_updated + 1 WHERE id = ?")
      .run(JSON.stringify({ time: { created: T0, completed: T0 + 9 }, content: [{ type: "text", text: "work done" }], finish: "stop" }), step);
    const second = conv(s);
    expect(second.history_id).toBe(first.history_id);
    expect(second.signature).not.toBe(first.signature);
    expect(second.turns[1]!.parts).toEqual([{ kind: "text", text: "work done", phase: "final_answer" }]);

    // Same-millisecond rewrite visible once another row lands
    s.db.query("UPDATE session_message SET data = ? WHERE id = ?")
      .run(JSON.stringify({ time: { created: T0, completed: T0 + 9 }, content: [{ type: "text", text: "work, rewritten" }], finish: "stop" }), step);
    s.idle();
    const third = conv(s);
    expect(third.signature).not.toBe(second.signature);
    expect(third.turns[1]!.parts).toEqual([{ kind: "text", text: "work, rewritten", phase: "final_answer" }]);

    // Locked store keeps cached page, cold read reports store_busy
    const locked = store();
    locked.prompt("hello"); locked.answer("hi"); locked.idle();
    const shown = conv(locked);
    withExclusiveLock(locked, () => {
      expect(opencodeConversation(locked.path, locked.session)).toBe(shown);
      forgetOpencodeState();
      expect(opencodeConversation(locked.path, locked.session)).toEqual({ kind: "unavailable", reason: "store_busy" });
    });
    expect(conv(locked).turns).toEqual(shown.turns);

    // Per-session cache eviction
    const a = store("ses_paneA"), b = store("ses_paneB");
    a.prompt("a"); a.answer("one"); b.prompt("b"); b.answer("two");
    const pA = conv(a), pB = conv(b);
    forgetOpencodeRead(opencodeReadKey(a.path, a.session));
    const pA2 = conv(a);
    expect(pA2).not.toBe(pA);
    expect(pA2.turns).toEqual(pA.turns);
    expect(conv(b)).toBe(pB);

    // Missing / invalid DBs
    expect(opencodeConversation(s.path, "ses_missing")).toEqual({ kind: "unavailable", reason: "session_not_found" });
    expect(opencodeConversation(s.path, "../etc")).toEqual({ kind: "unavailable", reason: "no_session_id" });
    const v1 = join(root, "v1.db"), old = new Database(v1, { create: true });
    opened.push(old);
    old.exec("CREATE TABLE session (id text PRIMARY KEY); CREATE TABLE message (id text PRIMARY KEY, session_id text, data text)");
    old.close();
    const missing = join(root, "nothing-here.db"), text = join(root, "not-sqlite.db");
    writeFileSync(text, "not a database");
    for (const dbPath of [v1, missing, text]) expect(opencodeConversation(dbPath, "ses_test1")).toEqual({ kind: "unavailable", reason: "transcript_missing" });
    expect(existsSync(missing)).toBe(false);
  });
});

describe("OpenCode 2.4 split assistant content", () => {
  it("reads old inline content and new ordered parts, including tool output, images, call_id omission, and inline+split ordering", () => {
    const s = storeV24();
    s.prompt("Check the log");
    const step = s.answer("", { content: [] }), output = "y".repeat(6000);
    s.part(step, 2, { type: "text", text: "Checked" });
    s.part(step, 1, tool("read", { status: "completed", input: { path: "a.log" }, content: [{ type: "text", text: output }, { type: "file", uri: PNG_URI }] }));
    s.part(step, 0, { type: "reasoning", text: "Read the log first" });
    s.idle();
    s.prompt("Old turn in the same store"); s.answer("Inline");
    const newest = conv(s, { prompts: 1 });
    expect(newest.turns[1]?.parts).toEqual([{ kind: "text", text: "Inline", phase: "final_answer" }]);
    const older = conv(s, { before: newest.cursor! });
    expect(older.turns[1]?.parts).toEqual([
      { kind: "thinking", text: "Read the log first" },
      expect.objectContaining({ kind: "tool", name: "read", call_id: "call_1", state: "ok", output_ref: `${step}:1` }),
      { kind: "text", text: "Checked", phase: "final_answer" },
    ]);
    expect(opencodeToolOutput(s.path, s.session, `${step}:1`)).toBe(output);
    expect(opencodeImage(s.path, s.session, `opencode:${step}:0`)?.bytes).toEqual(new Uint8Array(PNG));

    const noId = storeV24();
    noId.prompt("Check the log");
    const sNoId = noId.answer("", { content: [] }), st = { status: "completed", input: { path: "a.log" } };
    noId.part(sNoId, 0, { type: "tool", name: "read", state: st });
    noId.part(sNoId, 1, tool("read", st, ""));
    const noIdParts = conv(noId).turns[1]?.parts ?? [];
    expect(noIdParts).toHaveLength(2);
    for (const p of noIdParts) { expect(p.kind).toBe("tool"); expect(p).not.toHaveProperty("call_id"); }

    const both = storeV24();
    both.prompt("Go");
    const sBoth = both.answer("Inline");
    both.part(sBoth, 0, { type: "text", text: "Split" });
    expect(conv(both).turns[1]?.parts).toEqual([{ kind: "text", text: "Split" }, { kind: "text", text: "Inline", phase: "final_answer" }]);
  });

  it("refreshes pages on part changes, same-ms rewrites, extreme timestamps, and counts part bytes", () => {
    const s = storeV24();
    s.prompt("Go");
    const step = s.answer("", { content: [] });
    s.part(step, 0, { type: "text", text: "First" });
    s.part(step, 1, { type: "text", text: "Last" }, T0 + 2);
    const first = conv(s);
    expect(first.turns[1]?.parts).toEqual([{ kind: "text", text: "First" }, { kind: "text", text: "Last", phase: "final_answer" }]);
    expect(conv(s)).toBe(first);
    s.part(step, 0, { type: "text", text: "Ready" }, T0 + 1);
    const second = conv(s);
    expect(second.history_id).toBe(first.history_id);
    expect(second.signature).not.toBe(first.signature);
    expect(second.turns[1]?.parts).toEqual([{ kind: "text", text: "Ready" }, { kind: "text", text: "Last", phase: "final_answer" }]);

    // Part bytes counted in prompt selection
    const big = storeV24();
    big.prompt("Earlier prompt"); big.part(big.answer("", { content: [] }), 0, { type: "text", text: "é".repeat(5_000_000) });
    big.prompt("Newest prompt"); big.part(big.answer("", { content: [] }), 0, { type: "text", text: "é".repeat(5_000_000) });
    for (const rowSize of Object.values(OPENCODE_ROW_SIZE)) {
      forgetOpencodeState();
      expect(conv(big, {}, rowSize).turns.filter((t) => t.role === "user").flatMap((t) => t.parts)).toEqual([{ kind: "text", text: "Newest prompt" }]);
    }

    // Same-ms rewrites with and without event_sequence
    const seq = storeV24();
    seq.db.exec("CREATE TABLE event_sequence (aggregate_id text PRIMARY KEY, seq integer NOT NULL);");
    const bump = (n: number) => seq.db.query("INSERT OR REPLACE INTO event_sequence (aggregate_id, seq) VALUES (?, ?)").run(seq.session, n);
    seq.prompt("Go");
    const s1 = seq.answer("", { content: [] });
    seq.part(s1, 0, { type: "text", text: "A" }, T0 + 3); bump(1);
    let prev = conv(seq);
    expect(prev.turns[1]?.parts).toEqual([{ kind: "text", text: "A", phase: "final_answer" }]);
    for (const [text, rev] of [["AB", 2], ["CD", 3]] as const) {
      seq.part(s1, 0, { type: "text", text }, T0 + 3); bump(rev);
      const next = conv(seq);
      expect(next.signature).not.toBe(prev.signature);
      expect(next.turns[1]?.parts).toEqual([{ kind: "text", text, phase: "final_answer" }]);
      prev = next;
    }
    seq.prompt("Second");
    seq.part(seq.answer("", { content: [] }), 0, { type: "text", text: "Newer" }, T0 + 10); bump(4);
    expect(conv(seq).turns[1]?.parts).toEqual([{ kind: "text", text: "CD", phase: "final_answer" }]);
    seq.part(s1, 0, { type: "text", text: "EF" }, T0 + 3); bump(5);
    expect(conv(seq).turns[1]?.parts).toEqual([{ kind: "text", text: "EF", phase: "final_answer" }]);

    const noSeq = storeV24();
    noSeq.prompt("Go");
    const ns = noSeq.answer("", { content: [] });
    noSeq.part(ns, 0, { type: "text", text: "AA" }, T0 + 3);
    const n1 = conv(noSeq, {}, OPENCODE_ROW_SIZE.bytes);
    noSeq.part(ns, 0, { type: "text", text: "éé" }, T0 + 3);
    const nUtf8 = conv(noSeq, {}, OPENCODE_ROW_SIZE.bytes);
    expect(nUtf8.signature).not.toBe(n1.signature);
    expect(nUtf8.turns[1]?.parts).toEqual([{ kind: "text", text: "éé", phase: "final_answer" }]);
    noSeq.part(ns, 0, { type: "text", text: "ABC" }, T0 + 3);
    const n2 = conv(noSeq);
    expect(n2.signature).not.toBe(nUtf8.signature);
    expect(n2.turns[1]?.parts).toEqual([{ kind: "text", text: "ABC", phase: "final_answer" }]);
    noSeq.part(ns, 0, { type: "text", text: "CDE" }, T0 + 3); noSeq.idle();
    expect(conv(noSeq).turns[1]?.parts).toEqual([{ kind: "text", text: "CDE", phase: "final_answer" }]);

    // Extreme timestamps do not overflow SQLite SUM
    const ext = storeV24();
    ext.prompt("Huge timestamps");
    const sExt = ext.answer("", { content: [] });
    const huge = 5_000_000_000_000_000_000;
    ext.part(sExt, 0, { type: "text", text: "One" }, huge);
    ext.part(sExt, 1, { type: "text", text: "Two" }, huge + 1);
    expect(conv(ext).turns[1]?.parts).toEqual([{ kind: "text", text: "One" }, { kind: "text", text: "Two", phase: "final_answer" }]);
  });

  it("reads media:<sha256> blobs scoped by blob_ref and handles forked message IDs", () => {
    const s = storeV24();
    s.db.exec(`
      CREATE TABLE blob (hash text PRIMARY KEY, mime text NOT NULL, bytes integer NOT NULL, width integer, height integer, data blob NOT NULL, time_created integer NOT NULL);
      CREATE TABLE blob_ref (session_id text NOT NULL, message_id text NOT NULL, hash text NOT NULL, seq integer NOT NULL, PRIMARY KEY (session_id, message_id, hash));
    `);
    const hash = "a".repeat(64), otherHash = "b".repeat(64);
    for (const h of [hash, otherHash]) s.db.query("INSERT INTO blob VALUES (?, 'image/png', ?, 1, 1, ?, ?)").run(h, PNG.length, PNG, T0);
    s.prompt("Show chart");
    const step = s.answer("", { content: [] });
    s.db.query("INSERT INTO blob_ref VALUES (?, ?, ?, 2)").run(s.session, step, hash);
    s.db.query("INSERT INTO blob_ref VALUES ('ses_other', 'msg_other', ?, 2)").run(otherHash);
    s.part(step, 0, tool("read", { status: "completed", input: { path: "chart.png" }, content: [{ type: "file", uri: `media:${hash}`, mime: "image/png" }, { type: "file", uri: `media:${otherHash}`, mime: "image/png" }] }, "call_blob"));
    const tp = conv(s).turns[1]?.parts.find((p) => p.kind === "tool");
    expect(tp?.kind === "tool" ? tp.images : []).toEqual([{ media_type: "image/png", ref: `opencode:${step}:0` }]);
    expect(opencodeImage(s.path, s.session, `opencode:${step}:0`)?.bytes).toEqual(new Uint8Array(PNG));
    expect(opencodeImage(s.path, s.session, `opencode:${step}:1`)).toBeNull();

    const forked = storeV24(), forkedId = "msg_event_2", longOutput = `${"forked-line\n".repeat(400)}tail`;
    forked.prompt("Forked turn");
    forked.add("assistant", { time: { created: T0 + 1, completed: T0 + 2 }, content: [], finish: "stop" }, { id: forkedId });
    forked.part(forkedId, 0, tool("read", { status: "completed", input: { path: "fork.png" }, content: [{ type: "text", text: longOutput }, { type: "file", uri: PNG_URI, mime: "image/png" }] }, "call_fork"));
    const fp = conv(forked).turns[1]?.parts.find((p) => p.kind === "tool");
    expect(fp?.kind === "tool" ? fp.output_ref : null).toBe(`${forkedId}:0`);
    expect(fp?.kind === "tool" ? fp.images : []).toEqual([{ media_type: "image/png", ref: `opencode:${forkedId}:0` }]);
    expect(opencodeToolOutput(forked.path, forked.session, `${forkedId}:0`)).toBe(longOutput);
    expect(opencodeImage(forked.path, forked.session, `opencode:${forkedId}:0`)?.bytes).toEqual(new Uint8Array(PNG));
  });
});

describe("where a page starts", () => {
  it("pages the same without octet_length and measures UTF-8 byte sizes accurately", () => {
    const s = store();
    s.prompt("big");
    for (let n = 0; n < 3; n++) s.add("assistant", { time: { created: T0 }, content: [{ type: "text", text: `${n}${"é".repeat(3_000_000)}` }] });
    const read = (rowSize: (typeof OPENCODE_ROW_SIZE)[keyof typeof OPENCODE_ROW_SIZE]) => {
      forgetOpencodeState();
      const newest = conv(s, {}, rowSize), older = conv(s, { before: newest.cursor! }, rowSize);
      return { newest: [newest.cursor, newest.turns.length], older: [older.cursor, older.turns.map((t) => t.role)] };
    };
    const bytes = read(OPENCODE_ROW_SIZE.bytes);
    expect(bytes.newest[0]).not.toBeNull();
    expect(bytes).toEqual(read(OPENCODE_ROW_SIZE.octets));

    const s2 = store();
    s2.prompt("ascii"); s2.prompt("multibyte: é ü 한국어 🦀");
    s2.add("assistant", { time: { created: T0 }, content: [{ type: "text", text: "x".repeat(70_000) }] });
    const sizes = s2.db.query<{ data: string; bytes: number }, [string]>("SELECT data, length(CAST(data AS BLOB)) AS bytes FROM session_message WHERE session_id = ?").all(s2.session);
    expect(sizes.length).toBe(3);
    for (const sz of sizes) expect(sz.bytes).toBe(Buffer.byteLength(sz.data, "utf8"));
  });

  it("computes pageStart for newest, mid-turn, and older pages", () => {
    const rows = (...spec: [string, number][]): RowMeta[] => spec.map(([type, size], i) => ({ id: `msg_${i}`, seq: (spec.length - i) * 2, type, updated: 0, size }));
    for (const [spec, older, expected] of [
      [[["assistant", 10], ["user", 10], ["assistant", 10], ["user", 10], ["assistant", 10]], false, 0],
      [[["assistant", 40], ["user", 40], ["assistant", 40], ["user", 10], ["assistant", 10]], false, 8],
      [[["assistant", 60], ["assistant", 60], ["user", 10]], false, 6],
      [[["assistant", 500], ["user", 10]], false, 4],
      [[["assistant", 60], ["assistant", 60], ["user", 10], ["assistant", 10]], true, 4],
      [[["assistant", 300], ["assistant", 300], ["user", 10]], true, 6],
    ] as [[string, number][], boolean, number][]) expect(pageStart(rows(...spec), 0, older, 100)).toBe(expected);
  });
});

describe("what a page refers to", () => {
  it("serves tool output and pictures by ref only from the session, hides reverted refs, and returns null while locked", () => {
    const s = store();
    s.prompt("look");
    const step = s.add("assistant", {
      time: { created: T0 }, finish: "tool-calls",
      content: [{ type: "text", text: "reading" }, tool("read", { status: "completed", input: { path: "big.log" }, content: [{ type: "text", text: "y".repeat(6000) }, { type: "file", uri: PNG_URI, mime: "image/png" }] })],
    });
    const pasted = s.add("user", { time: { created: T0 }, text: "and this", files: [{ data: PNG.toString("base64"), mime: "image/png", source: { type: "inline" } }] });
    const read = conv(s).turns.flatMap((t) => t.parts).find((p): p is ToolPart => p.kind === "tool")!;
    expect(read.output_ref).toBe(`${step}:1`);
    expect(opencodeToolOutput(s.path, s.session, read.output_ref!)).toBe("y".repeat(6000));
    for (const [sess, ref] of [[s.session, `${step}:0`], [s.session, `${step}:9`], ["ses_other", read.output_ref!]] as const) expect(opencodeToolOutput(s.path, sess, ref)).toBeNull();

    const shot = opencodeImage(s.path, s.session, read.images![0]!.ref);
    expect(shot?.mediaType).toBe("image/png");
    expect(Buffer.from(shot!.bytes).equals(PNG)).toBe(true);
    expect(opencodeImage(s.path, s.session, `opencode:${pasted}:0`)?.mediaType).toBe("image/png");
    expect(opencodeImage(s.path, s.session, `opencode:${pasted}:1`)).toBeNull();
    expect(opencodeImage(s.path, s.session, `${pasted}:0`)).toBeNull();
    s.db.query("INSERT INTO session_v2 (id, project_id, slug, directory, version, time_created, time_updated) VALUES ('ses_other', 'global', 's', '/', '2.0.24', 0, 0)").run();
    const foreign = s.add("user", { time: { created: T0 }, text: "x", files: [{ data: PNG.toString("base64"), mime: "image/png", source: { type: "inline" } }] }, { session: "ses_other" });
    expect(opencodeImage(s.path, s.session, `opencode:${foreign}:0`)).toBeNull();
    s.db.query("UPDATE session_v2 SET revert = ? WHERE id = ?").run(JSON.stringify({ messageID: step }), s.session);
    expect(opencodeToolOutput(s.path, s.session, read.output_ref!)).toBeNull();
    expect(opencodeImage(s.path, s.session, `opencode:${pasted}:0`)).toBeNull();

    const locked = store();
    locked.prompt("look");
    const lStep = locked.add("assistant", { time: { created: T0 }, finish: "tool-calls", content: [tool("read", { status: "completed", input: { path: "big.log" }, content: [{ type: "text", text: "y".repeat(6000) }, { type: "file", uri: PNG_URI, mime: "image/png" }] })] });
    withExclusiveLock(locked, () => {
      expect(opencodeToolOutput(locked.path, locked.session, `${lStep}:0`)).toBeNull();
      expect(opencodeImage(locked.path, locked.session, `opencode:${lStep}:0`)).toBeNull();
    });
    expect(opencodeToolOutput(locked.path, locked.session, `${lStep}:0`)).toBe("y".repeat(6000));
    expect(opencodeImage(locked.path, locked.session, `opencode:${lStep}:0`)?.mediaType).toBe("image/png");
  });
});

describe("an OpenCode 1.x session (session/message/part)", () => {
  it("reads 1.x steps, pasted images, tool outputs/attachments, errors, and missing sessions", () => {
    const s = storeV1();
    s.user("first prompt");
    s.assistant([{ type: "reasoning", text: "think it through" }, { type: "tool", tool: "bash", callID: "call_1", state: { status: "completed", input: { command: "echo hi" }, output: "hi", metadata: { exit: 0 } } }], { finish: "tool-calls" });
    s.assistant([{ type: "text", text: "done" }], { finish: "stop", tokens: { input: 10, output: 5, reasoning: 1, cache: { read: 100, write: 0 } } });
    const answer = conv(s);
    expect([answer.cursor, answer.history_id]).toEqual([null, `opencode-${s.session}`]);
    expect(answer.turns.map((t) => t.role)).toEqual(["user", "assistant"]);
    expect(answer.turns[0]!.parts).toEqual([{ kind: "text", text: "first prompt" }]);
    expect(answer.turns[1]!.parts).toEqual([
      { kind: "thinking", text: "think it through" },
      { kind: "tool", name: "bash", summary: "echo hi", input: JSON.stringify({ command: "echo hi" }, null, 2), output: "hi", state: "ok" },
      { kind: "text", text: "done", phase: "final_answer" },
    ]);
    expect(answer.metadata).toEqual({ model: "deepseek-v4.1-flash", reasoning_effort: null, context: { used: 116, window: null } });

    const sImg = storeV1();
    const id = sImg.message("user", { agent: "build" });
    sImg.part(id, { type: "text", text: "look at this" });
    sImg.part(id, { type: "file", mime: "image/png", url: PNG_URI });
    expect(conv(sImg).turns[0]!.parts).toEqual([{ kind: "image", media_type: "image/png", ref: `opencode:${id}:0` }, { kind: "text", text: "look at this" }]);
    expect(Buffer.from(opencodeImage(sImg.path, sImg.session, `opencode:${id}:0`)!.bytes).equals(PNG)).toBe(true);

    const sTool = storeV1();
    sTool.user("read it");
    const step = sTool.assistant([{ type: "text", text: "reading" }, { type: "tool", tool: "read", callID: "call_1", state: { status: "completed", input: { filePath: "big.log" }, output: "y".repeat(5000), attachments: [{ type: "file", mime: "image/png", url: PNG_URI }] } }], { finish: "stop" });
    const tp = conv(sTool).turns.flatMap((t) => t.parts).find((p): p is ToolPart => p.kind === "tool")!;
    expect([tp.output_ref, tp.output_size]).toEqual([`${step}:1`, 5000]);
    expect(opencodeToolOutput(sTool.path, sTool.session, tp.output_ref!)).toBe("y".repeat(5000));
    expect(opencodeToolOutput(sTool.path, sTool.session, `${step}:0`)).toBeNull();
    expect(opencodeImage(sTool.path, sTool.session, tp.images![0]!.ref)?.mediaType).toBe("image/png");
    expect(Buffer.from(opencodeImage(sTool.path, sTool.session, tp.images![0]!.ref)!.bytes).equals(PNG)).toBe(true);

    const sErr = storeV1();
    sErr.user("go");
    sErr.assistant([{ type: "tool", tool: "edit", callID: "call_1", state: { status: "error", input: { filePath: "x" }, error: "No changes to apply: oldString and newString are identical." } }], { finish: "stop", error: { name: "ProviderError", data: { message: "Rate limited" } } });
    const errAns = conv(sErr);
    const errTool = errAns.turns[1]!.parts[0] as ToolPart;
    expect([errTool.error, errTool.output]).toEqual([true, "No changes to apply: oldString and newString are identical."]);
    expect(errAns.turns[1]!.parts).toContainEqual({ kind: "text", text: "Error: Rate limited", phase: "final_answer" });
    expect(opencodeConversation(sErr.path, "ses_missing")).toEqual({ kind: "unavailable", reason: "session_not_found" });
  });

  it("pages a 1.x session, hides reverted suffixes and refs, and rejects oversized stores", () => {
    const s = storeV1();
    for (let n = 0; n < 120; n++) { s.user(`p${n}`); s.assistant([{ type: "text", text: `a${n}` }], { finish: "stop" }); }
    const newest = conv(s);
    expect(newest.turns.length).toBe(100);
    expect(newest.turns[0]!.parts).toEqual([{ kind: "text", text: "p70" }]);
    expect(newest.cursor).toMatch(/^opencode-ses_old1:\d+$/);
    const middle = conv(s, { before: newest.cursor! });
    expect(userTexts([...middle.turns, ...newest.turns])).toEqual(Array.from({ length: 100 }, (_, n) => `p${n + 20}`));
    expect(opencodeConversation(s.path, s.session, { before: `opencode-ses_other:${newest.cursor!.split(":")[1]}` })).toEqual({ kind: "history_changed" });

    const rev = storeV1();
    for (let n = 0; n < 51; n++) { rev.user(`p${n}`); rev.assistant([{ type: "text", text: `a${n}` }], { finish: "stop" }); }
    const step = rev.assistant([{ type: "text", text: "reading" }, { type: "tool", tool: "read", callID: "call_1", state: { status: "completed", input: { filePath: "big.log" }, output: "y".repeat(5000), attachments: [{ type: "file", mime: "image/png", url: PNG_URI }] } }], { finish: "stop" });
    const later = rev.user("after undo");
    rev.part(later, { type: "file", mime: "image/png", url: PNG_URI });
    const tp = conv(rev).turns.flatMap((t) => t.parts).find((p): p is ToolPart => p.kind === "tool")!;
    expect(tp.output_ref).toBe(`${step}:1`);
    expect(opencodeToolOutput(rev.path, rev.session, tp.output_ref!)).toBe("y".repeat(5000));
    expect(opencodeImage(rev.path, rev.session, tp.images![0]!.ref)).not.toBeNull();
    rev.db.query("UPDATE session SET revert = ? WHERE id = ?").run(JSON.stringify({ messageID: step }), rev.session);
    const rn = conv(rev);
    expect(rn.cursor).not.toBeNull();
    const parts = [...conv(rev, { before: rn.cursor! }).turns, ...rn.turns].flatMap((t) => t.parts);
    expect(parts.some((p) => p.kind === "tool")).toBe(false);
    expect(parts.some((p) => p.kind === "text" && p.text === "after undo")).toBe(false);
    expect(parts.some((p) => p.kind === "image" && p.ref === `opencode:${later}:0`)).toBe(false);
    expect(opencodeToolOutput(rev.path, rev.session, tp.output_ref!)).toBeNull();
    expect(opencodeImage(rev.path, rev.session, tp.images![0]!.ref)).toBeNull();

    const big = storeV1();
    big.db.transaction(() => { for (let n = 0; n < 5001; n++) big.user(`p${n}`); })();
    expect(opencodeConversation(big.path, big.session)).toEqual({ kind: "unavailable", reason: "transcript_missing" });
  });
});

it("finds every session whose terminal title OpenCode would make this one, as it cuts a long title, in a 2.x or 1.x store", () => {
  const v2 = store("ses_titled1");
  const add = (id: string, title: string) => v2.db.query("INSERT INTO session_v2 (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES (?, 'global', 'slug', ?, ?, '2.0.24', ?, ?)").run(id, root, title, T0, T0);
  add("ses_long1", "Review the long pull request about the relay");
  add("ses_long2", "Review the long pull request about the release");
  add("ses_short1", "Review the long pull request about th");
  expect(opencodeSessionsTitled(v2.path, "OC | Test")).toEqual(["ses_titled1"]);
  expect(opencodeSessionsTitled(v2.path, "OC | Review the long pull request about th").sort()).toEqual(["ses_short1"]);
  expect(opencodeSessionsTitled(v2.path, "OC | Review the long pull request about th\u2026").sort()).toEqual(["ses_long1", "ses_long2"]);
  expect(opencodeSessionsTitled(v2.path, "OpenCode")).toEqual([]);
  expect(opencodeSessionsTitled(storeV1("ses_old2").path, "OC | Old")).toEqual(["ses_old2"]);
  expect(opencodeSessionsTitled(join(root, "absent.db"), "OC | Test")).toEqual([]);
  expect(opencodeSessionsTitled(null, "OC | Test")).toEqual([]);
});

describe("an OpenCode at its home screen, before its first prompt (#3600)", () => {
  const HOME = readFileSync(join(import.meta.dir, "fixtures", "opencode-home-2.2.2-wide.txt"), "utf8");
  const pane = { pane_id: "oc-pane", cwd: root };
  function answers(...asks: (readonly string[] | number)[]) {
    const queue = [...asks];
    const spy = spyOn(herdr, "paneProcessInfo").mockImplementation(async () => {
      const next = queue.shift();
      if (next === undefined) throw new Error("fixture: herdr was asked more often than it answers");
      const [pid, argv] = typeof next === "number" ? [next, ["opencode"]] : [process.pid, [...next]];
      return { pane_id: pane.pane_id, foreground_processes: [{ pid, name: "opencode", argv, cwd: root }] };
    });
    return { asked: () => spy.mock.calls.length, restore: () => spy.mockRestore() };
  }
  const greet = async (dbPath: string | null, ...asks: (readonly string[] | number)[]) => {
    const a = answers(...asks);
    try { return { id: await opencodeFreshSession(pane, HOME, dbPath), asked: a.asked() }; } finally { a.restore(); }
  };
  const fresh = `unwritten:opencode:oc-pane:${process.pid}:`;

  it.skipIf(process.platform === "win32")("greets it only while no session can be the one it shows", async () => {
    expect((await greet(join(root, "absent.db"), ["opencode"], ["opencode"])).id).toStartWith(fresh);
    const { path, db } = store("ses_older");
    for (const argv of [["opencode"], ["opencode", "--standalone"], ["opencode", "--log-level", "debug", root], ["sh", "/usr/local/bin/opencode", "--auto"]]) {
      expect((await greet(path, argv, argv)).id).toStartWith(fresh);
    }
    const made = (id: string, dir: string) => db.query("INSERT INTO session_v2 (id, project_id, slug, directory, title, version, time_created, time_updated) VALUES (?, 'global', 'slug', ?, 'New', '2.2.2', ?, ?)").run(id, dir, Date.now(), Date.now());
    made("ses_elsewhere", join(root, "elsewhere"));
    expect((await greet(path, ["opencode"], ["opencode"])).id).toStartWith(fresh);
    made("ses_begun", root);
    expect(await greet(path, ["opencode"], ["opencode"])).toEqual({ id: null, asked: 1 });
  });

  it.skipIf(process.platform === "win32")("says nothing for one started on a session, a screen that is not home, or a store it cannot read", async () => {
    const { path } = store("ses_older");
    mkdirSync(join(root, "project"), { recursive: true });
    mkdirSync(join(root, "--continue"), { recursive: true });
    for (const argv of [["opencode", "-c"], ["opencode", "--continue"], ["opencode", "-s", "ses_x"], ["opencode", "--session=ses_x"], ["opencode", "--prompt", "hi"],
      ["opencode", "--server", "http://127.0.0.1:4096"], ["opencode", "run", "hi"], ["opencode", "not-a-folder"], ["opencode", "project", "project"], ["node", "cli.js"]]) {
      expect(await greet(path, argv)).toEqual({ id: null, asked: 1 });
    }
    const session = readFileSync(join(import.meta.dir, "fixtures", "opencode-session-2.2.2.txt"), "utf8");
    const a = answers(["opencode"]);
    try { expect(await opencodeFreshSession(pane, session, path)).toBeNull(); expect(a.asked()).toBe(0); } finally { a.restore(); }
    expect((await greet(null, ["opencode"])).id).toBeNull();
    const garbage = join(root, "not-a-store.db");
    writeFileSync(garbage, "not sqlite");
    expect((await greet(garbage, ["opencode"], ["opencode"])).id).toBeNull();
    expect(await greet(path, ["opencode"], process.pid + 1)).toEqual({ id: null, asked: 2 });
    expect(await greet(path, ["opencode"], ["opencode", "-c"])).toEqual({ id: null, asked: 2 });
  });
});
