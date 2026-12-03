import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { HerdrPane } from "../shared/protocol.ts";
import { captureAgentCommand } from "./agent-catalog-detect.ts";
import type { NativeTranscript } from "./conversation.ts";
import { tempTracker, writeFiles } from "./server-test-helpers.ts";
import { agySummary, forkCopy, handleSideQuestionRequest, omoAnswer, startSideQuestions, type CommandRunner, type SideQuestionSources } from "./side-question.ts";

const FIXTURES = join(import.meta.dir, "fixtures", "side-question");
const CLAUDE_SESSION = "5f3c1a2e-8b44-4d0e-9a51-2c8e6f0b1d77";
const CODEX_THREAD = "01a22f00-0000-7000-8000-000000000001";
const CODEX_COPY = "01a22f09-a9bd-7360-b514-04bf1ee27dc7";
const CLAUDE_ANSWER = "Yes, it's flaky—it throws an error 6% of the time due to the `Math.random()` check.";
const CODEX_ANSWER = "Yes—`retry.test.ts` fails whenever `Math.random()` exceeds `0.94`, so it has a 6% chance of failing on each run.";
const OMO_ANSWER = "Yes, it's flaky: `Math.random()` makes the test throw an error ~6% of the time, so it fails nondeterministically.";
const PANE = { pane_id: "w1:p1", agent_status: "working" } as HerdrPane;

const temps = tempTracker("ovis-side-question-");
let root: string;
beforeEach(async () => {
  root = temps.make();
  mkdirSync(join(root, "project"));
  await startSideQuestions(join(root, "side-questions.json"));
});
afterEach(() => temps.cleanup());

function snapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (at: string): void => {
    for (const name of readdirSync(at)) {
      const p = join(at, name);
      if (statSync(p).isDirectory()) walk(p);
      else files[relative(dir, p)] = createHash("sha256").update(readFileSync(p)).digest("hex");
    }
  };
  walk(dir);
  return files;
}

type Call = { binary: string; args: string[]; cwd: string; stdin: string };
function standIns(): { runner: CommandRunner; calls: () => Call[] } {
  const bin = join(root, "bin"), log = join(root, "calls.jsonl");
  const head = `const fs = require("node:fs"), path = require("node:path"); const args = process.argv.slice(2);
const stdin = (() => { try { return fs.readFileSync(0, "utf8"); } catch { return ""; } })();
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ binary: path.basename(__filename, ".js"), args, cwd: process.cwd(), stdin }) + "\\n");
const has = (...want) => want.every((w) => args.includes(w)); const after = (f) => args[args.indexOf(f) + 1];`;
  writeFiles(bin, {
    "claude.js": `${head}
if (!has("-p") || !stdin || process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY !== "1") process.exit(2);
const projects = path.join(process.env.CLAUDE_CONFIG_DIR, "projects");
const found = fs.readdirSync(projects).map((slug) => path.join(projects, slug, after("--resume") + ".jsonl")).find((f) => fs.existsSync(f));
if (!found) process.exit(3);
if (has("--fork-session")) fs.writeFileSync(path.join(path.dirname(found), after("--session-id") + ".jsonl"), fs.readFileSync(found));
else fs.appendFileSync(found, "{\\"type\\":\\"user\\"}\\n");
process.stdout.write(fs.readFileSync(${JSON.stringify(join(FIXTURES, "claude-2.1.330-fork.json"))}));`,
    "codex.js": `${head}
const sessions = path.join(process.env.CODEX_HOME, "sessions");
const rollout = (id) => fs.readdirSync(sessions).map((n) => path.join(sessions, n)).find((f) => f.endsWith(id + ".jsonl"));
if (args[0] === "delete") { if (!has("--force")) process.exit(1); fs.rmSync(rollout(args.at(-1)), { force: true }); process.exit(0); }
if (!has("exec", "--json") || after("-s") !== "read-only") process.exit(2);
if (has("fork")) { if (!rollout(after("fork"))) process.exit(3); fs.writeFileSync(path.join(sessions, "rollout-2026-12-01T00-40-35-${CODEX_COPY}.jsonl"), "{}\\n"); }
else if (has("resume")) { const file = rollout(after("resume")); if (!file) process.exit(3); fs.appendFileSync(file, "{}\\n"); }
else process.exit(2);
process.stdout.write(fs.readFileSync(${JSON.stringify(join(FIXTURES, "codex-0.171.0-exec-fork.jsonl"))}));`,
    "omo.js": `${head}
if (!has("-p", "--mode", "json")) process.exit(2);
if (has("--fork")) fs.writeFileSync(path.join(after("--session-dir"), "2026-12-01T00-40-35-755Z_01a22f0b-daab-7bb2-a015-0a3ddaac7e2e.jsonl"), fs.readFileSync(after("--fork")));
else if (has("--session")) fs.appendFileSync(after("--session"), "{}\\n");
else process.exit(2);
process.stdout.write(fs.readFileSync(${JSON.stringify(join(FIXTURES, "omo-5.1.90-fork.jsonl"))}));`,
    "silent.js": head,
  });
  const runner: CommandRunner = (exe, args, options) => captureAgentCommand(process.execPath, [join(bin, `${exe}.js`), ...args], options);
  const calls = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Call) : [];
  return { runner, calls };
}

const sources = (transcript: NativeTranscript | null, runner: CommandRunner, over: Partial<SideQuestionSources> = {}): SideQuestionSources => ({
  pane: async () => ({ pane: PANE, cwd: join(root, "project") }),
  transcript: async () => transcript,
  terminal: { prompt: async () => { throw new Error("a fork types nothing into the terminal"); } },
  locate: async (binary) => ({ executable: binary }),
  runner,
  scratchRoot: join(root, "scratch"),
  ...over,
});

type Answer = { status: number; body: Record<string, unknown> };
async function post(from: SideQuestionSources, path: string, body: unknown): Promise<Answer> {
  const res = await handleSideQuestionRequest(new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), path, from);
  if (!res) throw new Error("not answered");
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}
const ask = (from: SideQuestionSources, body: unknown = { pane_id: "w1:p1", question: "is the retry test flaky?" }) => post(from, "/api/pane/side-question", body);
const follow = (from: SideQuestionSources, thread: unknown, question = "and which line?") => ask(from, { pane_id: "w1:p1", question, thread });
const close = (from: SideQuestionSources, thread: unknown) => post(from, "/api/pane/side-question/close", { thread });
const listed = () => existsSync(join(root, "side-questions.json")) ? JSON.parse(readFileSync(join(root, "side-questions.json"), "utf8")) as unknown[] : [];

describe("POST /api/pane/side-question on a copy of the conversation", () => {
  it("asks Claude Code in a forked copy, respects pre-aborted follow-ups, follows up, and deletes copy on close", async () => {
    const { runner, calls } = standIns();
    const config = join(root, "claude"), project = join(root, "work");
    mkdirSync(project);
    writeFiles(config, { [`projects/-work/${CLAUDE_SESSION}.jsonl`]: `${JSON.stringify({ type: "user", cwd: project, sessionId: CLAUDE_SESSION, message: { role: "user", content: "fix the retry test" } })}\n` });
    const path = join(config, "projects", "-work", `${CLAUDE_SESSION}.jsonl`);
    const before = snapshot(config), original = readFileSync(path);
    const from = sources({ source: "claude-transcript", path }, runner);

    // Collision-safe copy id selection
    const drawn = [CLAUDE_SESSION, "0b9f6a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b"];
    const forked = forkCopy({ source: "claude-transcript", path }, "q", { cwd: root, scratch: () => root, newId: () => drawn.shift()! });
    expect(forked?.args).toContain("0b9f6a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b");
    expect(forked?.args).toEqual(expect.arrayContaining(["--resume", CLAUDE_SESSION, "--session-id"]));

    const first = await ask(from);
    expect(first).toMatchObject({ status: 200, body: { answer: CLAUDE_ANSWER, via: "fork" } });
    const [asked] = calls();
    expect(asked?.args.slice(0, 5)).toEqual(["-p", "--resume", CLAUDE_SESSION, "--fork-session", "--session-id"]);
    expect(asked?.stdin).toContain("Side question: is the retry test flaky?");
    expect(asked?.args.some((arg) => arg.includes("\n") || arg.includes("retry test"))).toBe(false);
    expect(asked?.cwd).toBe(project);
    const copy = asked!.args[5]!;
    expect(existsSync(join(config, "projects", "-work", `${copy}.jsonl`))).toBe(true);
    expect(listed()).toMatchObject([{ kind: "claude", config, id: copy, proof: { path: join(config, "projects", "-work", `${copy}.jsonl`) } }]);

    // Pre-aborted follow-up runs nothing
    const stopped = new AbortController(); stopped.abort();
    const aborted = await handleSideQuestionRequest(new Request("http://localhost/api/pane/side-question", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ pane_id: "w1:p1", question: "and which line?", thread: first.body["thread"] }), signal: stopped.signal,
    }), "/api/pane/side-question", from);
    expect(aborted?.status).toBeGreaterThanOrEqual(400);
    expect(calls()).toHaveLength(1);

    expect(await follow(from, first.body["thread"])).toEqual({ status: 200, body: { answer: CLAUDE_ANSWER, via: "fork", thread: first.body["thread"] } });
    expect(calls()[1]?.args.slice(0, 3)).toEqual(["-p", "--resume", copy]);
    expect(calls()[1]?.args).not.toContain("--fork-session");
    expect(calls()[1]?.stdin).toContain("and which line?");
    expect(readFileSync(path)).toEqual(original);

    expect(await close(from, first.body["thread"])).toEqual({ status: 200, body: { ok: true } });
    expect(snapshot(config)).toEqual(before);
    expect(listed()).toEqual([]);
    expect((await follow(from, first.body["thread"])).body).toMatchObject({ error: { code: "side_question_gone" } });
  });

  it("asks Codex in a read-only fork, follows up with resume, deletes copy on close, and preserves source on failed fork", async () => {
    const { runner, calls } = standIns();
    const home = join(root, "codex");
    writeFiles(home, { [`sessions/rollout-2026-12-01T00-38-30-${CODEX_THREAD}.jsonl`]: `${JSON.stringify({ type: "session_meta", payload: { id: CODEX_THREAD } })}\n` });
    const path = join(home, "sessions", `rollout-2026-12-01T00-38-30-${CODEX_THREAD}.jsonl`);
    const before = snapshot(home);
    const from = sources({ source: "codex-transcript", path, codexHome: home }, runner);

    const first = await ask(from);
    expect(first).toMatchObject({ status: 200, body: { answer: CODEX_ANSWER, via: "fork" } });
    expect(calls()[0]?.args).toContain(CODEX_THREAD);
    expect(calls()[0]?.args.at(-1)).toBe("-");
    expect(calls()[0]?.stdin).toContain("Side question: is the retry test flaky?");
    expect(listed()).toMatchObject([{ kind: "codex", id: CODEX_COPY, home }]);

    expect(await follow(from, first.body["thread"])).toMatchObject({ status: 200, body: { answer: CODEX_ANSWER } });
    expect(calls()[1]?.args.slice(-3, -1)).toEqual(["resume", CODEX_COPY]);
    expect(snapshot(home)[relative(home, path)]).toBe(before[relative(home, path)]!);

    await close(from, first.body["thread"]);
    expect(calls().at(-1)?.args).toEqual(["delete", "--force", CODEX_COPY]);
    expect(snapshot(home)).toEqual(before);

    // Failed Codex fork naming source thread must never delete source thread
    const failCalls: string[][] = [];
    const failRunner: CommandRunner = async (_e, args) => {
      failCalls.push([...args]);
      return { stdout: `${JSON.stringify({ type: "thread.started", thread_id: CODEX_THREAD })}\n`, stderr: "", exitCode: 1, timedOut: false };
    };
    expect(await ask(sources({ source: "codex-transcript", path, codexHome: home }, failRunner))).toMatchObject({ status: 502 });
    expect(failCalls.map((c) => c[0])).toEqual(["exec"]);
    expect(existsSync(path)).toBe(true);
  });

  it("asks OmO in an isolated scratch fork, cleans up on close/empty output, parses final non-tool answer, and sweeps leftovers at startup", async () => {
    const { runner, calls } = standIns();
    const rel = "sessions/--work--/2026-12-01T00-38-30-357Z_01a22f09-f0d5-7ce5-9c15-ac4e2ce617a1.jsonl";
    writeFiles(join(root, "omo"), { [rel]: `${JSON.stringify({ type: "session", version: 3, id: "01a22f09-f0d5-7ce5-9c15-ac4e2ce617a1", cwd: "/work" })}\n` });
    const path = join(root, "omo", rel), before = snapshot(join(root, "omo"));
    const from = sources({ source: "omo-transcript", path }, runner);

    const first = await ask(from);
    expect(first).toMatchObject({ status: 200, body: { answer: OMO_ANSWER, via: "fork" } });
    const [folder] = readdirSync(join(root, "scratch"));
    expect(await follow(from, first.body["thread"])).toMatchObject({ status: 200, body: { answer: OMO_ANSWER } });
    expect(calls()[1]?.args.slice(0, 3)).toEqual(["-p", "--session", join(root, "scratch", folder!, "2026-12-01T00-40-35-755Z_01a22f0b-daab-7bb2-a015-0a3ddaac7e2e.jsonl")]);
    expect(snapshot(join(root, "omo"))).toEqual(before);
    await close(from, first.body["thread"]);
    expect(readdirSync(join(root, "scratch"))).toEqual([]);

    // OmO answer parsing ignores tool-calling messages
    const recorded = readFileSync(join(FIXTURES, "omo-5.1.90-fork.jsonl"), "utf8").trim().split("\n");
    const toolCall = recorded.findIndex((l) => l.includes('"toolCall"'));
    expect(omoAnswer(recorded.join("\n"))).toBe(OMO_ANSWER);
    expect(omoAnswer(recorded.slice(0, toolCall + 1).join("\n"))).toBeNull();

    // Silent CLI fails 502 and leaves no scratch/state
    const silent: CommandRunner = (_e, args, opts) => runner("silent", args, opts);
    expect(await ask(sources({ source: "omo-transcript", path }, silent))).toMatchObject({ status: 502, body: { error: { code: "side_question_failed" } } });
    expect(readdirSync(join(root, "scratch"))).toEqual([]);
    expect(listed()).toEqual([]);

    // Startup sweeps old leftovers without deleting pre-existing sessions
    const config = join(root, "leftover"), copy = "0b9f6a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b", folder2 = join(config, "projects", "-work");
    writeFiles(folder2, { [`${CLAUDE_SESSION}.jsonl`]: "{}\n", [`${copy}.jsonl`]: "{}\n" });
    writeFileSync(join(root, "side-questions.json"), JSON.stringify([
      { kind: "claude", config, id: copy, proof: { path: join(folder2, `${copy}.jsonl`), since: Date.now() - 1000 } },
      { kind: "claude", config, id: CLAUDE_SESSION, proof: { path: join(folder2, `${CLAUDE_SESSION}.jsonl`), since: Date.now() + 60_000 } },
    ]));
    await startSideQuestions(join(root, "side-questions.json"));
    expect(readdirSync(folder2)).toEqual([`${CLAUDE_SESSION}.jsonl`]);
    expect(listed()).toEqual([]);
  });
});

describe("POST /api/pane/side-question refusals", () => {
  const never: CommandRunner = async () => { throw new Error("nothing may run"); };

  it.each([
    ["unsupported agent", () => sources({ source: "pi-transcript", path: join(root, "pi.jsonl") }, never), undefined, 422, "side_question_unsupported"],
    ["no conversation", () => sources(null, never), undefined, 409, "side_question_no_conversation"],
    ["missing CLI binary", () => sources({ source: "codex-transcript", path: join(root, "codex", `rollout-2026-12-01T00-38-30-${CODEX_THREAD}.jsonl`) }, never, { locate: async () => null }), undefined, 422, "side_question_unsupported"],
    ["unknown thread", () => sources(null, never), { pane_id: "w1:p1", question: "and which line?", thread: "not-a-thread" }, 410, "side_question_gone"],
    ["missing question", () => sources(null, never), { pane_id: "w1:p1" }, 400, undefined],
    ["blank question", () => sources(null, never), { pane_id: "w1:p1", question: "  " }, 400, undefined],
    ["question over 4000 chars", () => sources(null, never), { pane_id: "w1:p1", question: "x".repeat(4001) }, 400, "question_too_long"],
  ] as const)("refuses %s", async (_label, makeFrom, body, status, code) => {
    const res = await ask(makeFrom(), body);
    expect(res.status).toBe(status);
    if (code) expect(res.body).toMatchObject({ error: { code } });
  });
});

describe("POST /api/pane/side-question on agy", () => {
  const PARENT = "9d590862-937d-4354-9115-167bb39c5954", SIDE = "c849be6f-0acf-483c-b025-0f39ffd833ae", FALLBACK = "871fa346-64b2-47de-ba0d-a31705dc0b95";
  const transcriptOf = (agy: string, id: string) => join(agy, "brain", id, ".system_generated", "logs", "transcript_full.jsonl");
  const fixture = (name: string) => readFileSync(join(FIXTURES, name), "utf8");

  function agyStore(name = "antigravity-cli"): { agy: string; transcript: NativeTranscript } {
    const agy = join(root, name), path = transcriptOf(agy, PARENT);
    writeFiles(join(path, ".."), { "transcript_full.jsonl": fixture("agy-1.5.21-transcript_full.jsonl") });
    return { agy, transcript: { source: "agy-transcript", path, agy: { root: agy, session: PARENT, path, pid: 1, started: "" } } };
  }

  function agyCli(agy: string, gone = new Set<string>()): { runner: CommandRunner; calls: string[][] } {
    const calls: string[][] = [];
    const runner: CommandRunner = async (_e, args) => {
      calls.push([...args]);
      const done = (stdout: string, exitCode = 0) => ({ stdout, stderr: "", exitCode, timedOut: false });
      if (args[0] === "conversations") return done("Deleted 1 conversation(s), reclaimed 512.0 KB.\n");
      const conv = args.includes("--conversation") ? args[args.indexOf("--conversation") + 1]! : null;
      if (conv && gone.has(conv)) return done(JSON.stringify({ conversation_id: conv, status: "ERROR", num_turns: 0, error: `conversation "${conv}" not found` }), 1);
      if (conv) {
        if (existsSync(transcriptOf(agy, conv))) appendFileSync(transcriptOf(agy, conv), `${JSON.stringify({ step_index: 9, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-01T15:56:00Z", content: "The colour is **TEAL**." })}\n`);
        return done(JSON.stringify({ conversation_id: conv, status: "SUCCESS", response: "OK\nThe codeword was `ZEBRA-42`.\nThe colour is **TEAL**.\n" }));
      }
      writeFiles(join(transcriptOf(agy, FALLBACK), ".."), { "transcript_full.jsonl": fixture("agy-1.5.21-print-transcript_full.jsonl") });
      return done(fixture("agy-1.5.21-print.json"));
    };
    return { runner, calls };
  }

  const opensCard = (agy: string, typed: string[]) => async (_pane: string, text: string): Promise<void> => {
    typed.push(text);
    writeFiles(agy, {
      [`annotations/${PARENT}.pbtxt`]: fixture("agy-1.5.21-annotation.pbtxt"),
      [`brain/${SIDE}/.system_generated/logs/transcript_full.jsonl`]: fixture("agy-1.5.21-side-transcript_full.jsonl"),
    });
  };

  it("types /btw, follows up in the side conversation, and falls back to summary when the side card closes", async () => {
    const { agy, transcript } = agyStore();
    const before = snapshot(join(agy, "brain", PARENT));
    const typed: string[] = [];
    const { runner, calls } = agyCli(agy);
    const from = sources(transcript, runner, { terminal: { prompt: opensCard(agy, typed) }, agyPollMs: 5 });

    const first = await ask(from, { pane_id: "w1:p1", question: "what was\nthe codeword?" });
    expect(first).toMatchObject({ status: 200, body: { answer: "The codeword was `ZEBRA-42`.", via: "agent" } });
    expect(typed).toEqual(["/btw what was the codeword?"]);
    expect(calls).toEqual([]);
    expect(await follow(from, first.body["thread"], "and the colour?")).toMatchObject({ status: 200, body: { answer: "The colour is **TEAL**.", via: "agent" } });
    expect(calls[0]?.slice(-4, -2)).toEqual(["--conversation", SIDE]);
    expect(snapshot(join(agy, "brain", PARENT))).toEqual(before);
    await close(from, first.body["thread"]);
    expect(calls).toHaveLength(1);
    expect(existsSync(transcriptOf(agy, SIDE))).toBe(true);
  });

  it("falls back to summary when the agy side card closes and cleans up on close", async () => {
    const { agy: agy2, transcript: tr2 } = agyStore("agy-closed");
    const { runner: r2, calls: c2 } = agyCli(agy2, new Set([SIDE]));
    const from2 = sources(tr2, r2, { terminal: { prompt: opensCard(agy2, []) }, agyPollMs: 5 });
    const f2 = await ask(from2, { pane_id: "w1:p1", question: "what was the codeword?" });
    expect(await follow(from2, f2.body["thread"], "and the colour?")).toMatchObject({ status: 200, body: { answer: "The codeword was **ZEBRA-42**.", via: "summary" } });
    expect(c2[1]?.at(-1)).toContain("Side answer: The codeword was `ZEBRA-42`.");
    expect(c2[1]).not.toContain("--conversation");
    expect(await follow(from2, f2.body["thread"], "and again?")).toMatchObject({ status: 200, body: { via: "summary" } });
    expect(c2[2]?.slice(-4, -2)).toEqual(["--conversation", FALLBACK]);
    await close(from2, f2.body["thread"]);
    expect(c2.at(-1)).toEqual(["conversations", "clean", "-y", FALLBACK]);
    expect(existsSync(join(agy2, "brain", FALLBACK))).toBe(false);
  });

  it("serializes concurrent /btw prompts on the same pane so each question gets its own card", async () => {
    const { agy, transcript } = agyStore();
    const SECOND = "d2e3f4a5-b6c7-4d8e-9f01-a2b3c4d5e6f7", typed: string[] = [];
    const { promise: typedOnce, resolve: firstTyped } = Promise.withResolvers<void>();
    const card = (id: string, answer: string) => {
      writeFiles(join(transcriptOf(agy, id), ".."), { "transcript_full.jsonl": fixture("agy-1.5.21-side-transcript_full.jsonl").replace("The codeword was `ZEBRA-42`.", answer) });
      const ids = [SIDE, SECOND].filter((s) => existsSync(transcriptOf(agy, s)));
      writeFiles(join(agy, "annotations"), { [`${PARENT}.pbtxt`]: ids.map((s) => `side_question_cascade_ids:"${s}"`).join("\n") });
    };
    const prompt = async (_p: string, text: string) => { typed.push(text); if (typed.length === 1) firstTyped(); else card(SECOND, "Second answer."); };
    const from = sources(transcript, agyCli(agy).runner, { terminal: { prompt }, agyPollMs: 5 });

    const first = ask(from, { pane_id: "w1:p1", question: "first?" });
    const second = ask(from, { pane_id: "w1:p1", question: "second?" });
    await typedOnce;
    expect(typed).toEqual(["/btw first?"]);
    card(SIDE, "First answer.");
    expect((await first).body["answer"]).toBe("First answer.");
    expect((await second).body["answer"]).toBe("Second answer.");
    expect(typed).toEqual(["/btw first?", "/btw second?"]);
  });

  it("uses summary when blocked or terminal typing fails, aborts in-flight follow-up on close, and tolerates partial transcripts", async () => {
    const { agy, transcript } = agyStore();
    const whole = agySummary(transcript.path);
    expect(whole).toContain("OK");
    appendFileSync(transcript.path, '{"step_index":2,"source":"USER_EXPLICIT","type":"USER_INP');
    expect(agySummary(transcript.path)).toBe(whole);
    writeFileSync(transcript.path, fixture("agy-1.5.21-transcript_full.jsonl").trimEnd());
    expect(agySummary(transcript.path)).toBe(whole);

    // Blocked agy uses summary, continues it, cleans up on close
    const { runner, calls } = agyCli(agy);
    const blocked = { pane: async () => ({ pane: { ...PANE, agent_status: "blocked" as const }, cwd: root }), terminal: { prompt: async () => { throw new Error("no typing"); } } };
    const from = sources(transcript, runner, blocked);
    const first = await ask(from, { pane_id: "w1:p1", question: "what was the codeword?" });
    expect(first).toMatchObject({ status: 200, body: { answer: "The codeword was **ZEBRA-42**.", via: "summary" } });
    expect(calls[0]!.slice(0, 3)).toEqual(["--output-format", "json", "--disable-slash-commands"]);
    expect(calls[0]!.at(-1)).toContain("Remember this codeword: ZEBRA-42.");
    expect(calls[0]!.at(-1)).toContain("Side question: what was the codeword?");
    expect(existsSync(join(agy, "brain", FALLBACK))).toBe(true);
    expect(await follow(from, first.body["thread"], "and the colour?")).toMatchObject({ status: 200, body: { answer: "The colour is **TEAL**.", via: "summary" } });
    expect(calls[1]?.slice(-4, -2)).toEqual(["--conversation", FALLBACK]);
    await close(from, first.body["thread"]);
    expect(calls.at(-1)).toEqual(["conversations", "clean", "-y", FALLBACK]);
    expect(existsSync(join(agy, "brain", FALLBACK))).toBe(false);
    expect(existsSync(transcript.path)).toBe(true);

    // Herdr typing failure also falls back to summary
    const { runner: r2, calls: c2 } = agyCli(agy);
    const termFail = sources(transcript, r2, { terminal: { prompt: async () => { throw new Error("agent_blocked"); } } });
    const f2 = await ask(termFail);
    expect(f2).toMatchObject({ status: 200, body: { via: "summary" } });
    expect(c2).toHaveLength(1);
    await close(termFail, f2.body["thread"]);

    // Closing aborts an in-flight follow-up and cleans up
    const { runner: base, calls: c3 } = agyCli(agy);
    const { promise: asking, resolve: started } = Promise.withResolvers<void>();
    let stopped = false;
    const abortRunner: CommandRunner = async (exe, args, opts) => {
      if (!args.includes("--conversation")) return await base(exe, args, opts);
      started();
      await new Promise<void>((r) => opts.signal?.addEventListener("abort", () => r(), { once: true }));
      stopped = true;
      return { stdout: "", stderr: "", exitCode: null, timedOut: false };
    };
    const from3 = sources(transcript, abortRunner, blocked);
    const f3 = await ask(from3, { pane_id: "w1:p1", question: "what was the codeword?" });
    const pending = follow(from3, f3.body["thread"], "and the colour?");
    await asking;
    await close(from3, f3.body["thread"]);
    expect(stopped).toBe(true);
    expect((await pending).status).toBeGreaterThanOrEqual(400);
    expect(c3.at(-1)).toEqual(["conversations", "clean", "-y", FALLBACK]);
    expect(existsSync(join(agy, "brain", FALLBACK))).toBe(false);
  });
});
