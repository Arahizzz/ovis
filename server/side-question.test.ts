import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { HerdrPane } from "../shared/protocol.ts";
import { captureAgentCommand } from "./agent-catalog-detect.ts";
import type { NativeTranscript } from "./conversation.ts";
import { handleSideQuestionRequest, type CommandRunner, type SideQuestionSources } from "./side-question.ts";

// the CLIs' real output for a forked side question (claude 2.1.330, codex 0.171.0, omo 5.1.90; home paths replaced)
const FIXTURES = join(import.meta.dir, "fixtures", "side-question");
const CLAUDE_SESSION = "5f3c1a2e-8b44-4d0e-9a51-2c8e6f0b1d77";
const CODEX_THREAD = "01a22f09-a9bd-7360-b514-04bf1ee27dc7";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "ovis-side-question-")); mkdirSync(join(root, "project")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

/** Every file under `dir` with its bytes' hash: what a run must leave as it found it. */
function snapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (at: string): void => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path);
      else files[relative(dir, path)] = createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  };
  walk(dir);
  return files;
}

/**
 * Stand-ins for the CLIs, run by this Bun: each checks it was asked for a copy that is thrown away, reads the
 * session it was pointed at as the real one does, and prints the real CLI's recorded answer. OmO writes its copy
 * into the folder it was given, as omo 5.1.90 does.
 */
function standIns(): { runner: CommandRunner; calls: () => { binary: string; args: string[]; cwd: string }[] } {
  const bin = join(root, "bin");
  mkdirSync(bin);
  const log = join(root, "calls.jsonl");
  const head = `const fs = require("node:fs"), path = require("node:path"); const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ binary: path.basename(__filename, ".js"), args, cwd: process.cwd() }) + "\\n");
const has = (...want) => want.every((word) => args.includes(word)); const after = (flag) => args[args.indexOf(flag) + 1];`;
  writeFileSync(join(bin, "claude.js"), `${head}
if (!has("-p", "--fork-session", "--no-session-persistence") || args.at(-2) !== "--") process.exit(2);
const projects = path.join(process.env.CLAUDE_CONFIG_DIR, "projects");
const found = fs.readdirSync(projects).map((slug) => path.join(projects, slug, after("--resume") + ".jsonl")).find((file) => fs.existsSync(file));
if (!found) process.exit(3);
fs.readFileSync(found);
process.stdout.write(fs.readFileSync(${JSON.stringify(join(FIXTURES, "claude-2.1.330-fork.json"))}));`);
  writeFileSync(join(bin, "codex.js"), `${head}
if (!has("exec", "--ephemeral", "--json", "fork") || after("-s") !== "read-only") process.exit(2);
const thread = after("fork");
const sessions = path.join(process.env.CODEX_HOME, "sessions");
if (!fs.readdirSync(sessions).some((name) => name.endsWith(thread + ".jsonl"))) process.exit(3);
process.stdout.write(fs.readFileSync(${JSON.stringify(join(FIXTURES, "codex-0.171.0-exec-fork.jsonl"))}));`);
  writeFileSync(join(bin, "omo.js"), `${head}
if (!has("-p", "--mode", "json")) process.exit(2);
const parent = fs.readFileSync(after("--fork"));
fs.writeFileSync(path.join(after("--session-dir"), "2026-12-01T00-40-35-755Z_01a22f0b-daab-7bb2-a015-0a3ddaac7e2e.jsonl"), parent);
process.stdout.write(fs.readFileSync(${JSON.stringify(join(FIXTURES, "omo-5.1.90-fork.jsonl"))}));`);
  writeFileSync(join(bin, "silent.js"), `${head}`);
  const runner: CommandRunner = (executable, args, options) => captureAgentCommand(process.execPath, [join(bin, `${executable}.js`), ...args], options);
  const calls = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { binary: string; args: string[]; cwd: string }) : [];
  return { runner, calls };
}

const PANE = { pane_id: "w1:p1", agent_status: "working" } as HerdrPane;

function sources(transcript: NativeTranscript | null, runner: CommandRunner, over: Partial<SideQuestionSources> = {}): SideQuestionSources {
  return {
    pane: async () => ({ pane: PANE, cwd: join(root, "project") }),
    transcript: async () => transcript,
    terminal: { prompt: async () => { throw new Error("a fork types nothing into the terminal"); } },
    which: (binary) => binary,
    runner,
    scratchRoot: join(root, "scratch"),
    ...over,
  };
}

async function ask(from: SideQuestionSources, body: unknown = { pane_id: "w1:p1", question: "is the retry test flaky?" }): Promise<{ status: number; body: Record<string, unknown> }> {
  const request = new Request("http://localhost/api/pane/side-question", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const response = await handleSideQuestionRequest(request, "/api/pane/side-question", from);
  if (!response) throw new Error("not answered");
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

describe("POST /api/pane/side-question on a copy of the conversation", () => {
  it("asks Claude Code in a copy it does not save, in the session's own folder, and leaves the store byte for byte", async () => {
    const { runner, calls } = standIns();
    const config = join(root, "claude");
    const project = join(root, "work");
    mkdirSync(join(config, "projects", "-work"), { recursive: true });
    mkdirSync(project);
    const path = join(config, "projects", "-work", `${CLAUDE_SESSION}.jsonl`);
    writeFileSync(path, `${JSON.stringify({ type: "user", cwd: project, sessionId: CLAUDE_SESSION, message: { role: "user", content: "fix the retry test" } })}\n`);
    const before = snapshot(config);

    const answer = await ask(sources({ source: "claude-transcript", path }, runner));

    expect(answer).toEqual({ status: 200, body: { answer: "Yes, it's flaky—it throws an error 6% of the time due to the `Math.random()` check.", via: "fork" } });
    expect(snapshot(config)).toEqual(before);
    const [call] = calls();
    expect(call?.args.slice(0, 4)).toEqual(["-p", "--resume", CLAUDE_SESSION, "--fork-session"]);
    expect(call?.args.at(-1)).toContain("Side question: is the retry test flaky?");
    expect(call?.cwd).toBe(project);
  });

  it("asks Codex in an ephemeral read-only fork of the thread and leaves its sessions as they were", async () => {
    const { runner, calls } = standIns();
    const home = join(root, "codex");
    mkdirSync(join(home, "sessions"), { recursive: true });
    const path = join(home, "sessions", `rollout-2026-12-01T00-38-30-${CODEX_THREAD}.jsonl`);
    writeFileSync(path, `${JSON.stringify({ type: "session_meta", payload: { id: CODEX_THREAD } })}\n`);
    const before = snapshot(home);

    const answer = await ask(sources({ source: "codex-transcript", path, codexHome: home }, runner));

    expect(answer).toEqual({ status: 200, body: { answer: "Yes—`retry.test.ts` fails whenever `Math.random()` exceeds `0.94`, so it has a 6% chance of failing on each run.", via: "fork" } });
    expect(snapshot(home)).toEqual(before);
    expect(calls()[0]?.args).toContain(CODEX_THREAD);
  });

  it("asks OmO in a fork written to a folder of its own, deletes that folder, and leaves the session folder as it was", async () => {
    const { runner } = standIns();
    const sessions = join(root, "omo", "sessions", "--work--");
    mkdirSync(sessions, { recursive: true });
    const path = join(sessions, "2026-12-01T00-38-30-357Z_01a22f09-f0d5-7ce5-9c15-ac4e2ce617a1.jsonl");
    writeFileSync(path, `${JSON.stringify({ type: "session", version: 3, id: "01a22f09-f0d5-7ce5-9c15-ac4e2ce617a1", cwd: "/work" })}\n`);
    const before = snapshot(join(root, "omo"));

    const answer = await ask(sources({ source: "omo-transcript", path }, runner));

    expect(answer).toEqual({ status: 200, body: { answer: "Yes, it's flaky: `Math.random()` makes the test throw an error ~6% of the time, so it fails nondeterministically.", via: "fork" } });
    expect(snapshot(join(root, "omo"))).toEqual(before);
    expect(readdirSync(join(root, "scratch"))).toEqual([]);
  });

  it("says the agent gave no answer when its CLI prints none, and still deletes the run's folder", async () => {
    const { runner } = standIns();
    const path = join(root, "session_01a22f09-f0d5-7ce5-9c15-ac4e2ce617a1.jsonl");
    writeFileSync(path, "{}\n");
    const silent: CommandRunner = (_executable, args, options) => runner("silent", args, options);

    expect(await ask(sources({ source: "omo-transcript", path }, silent))).toMatchObject({ status: 502, body: { error: { code: "side_question_failed" } } });
    expect(readdirSync(join(root, "scratch"))).toEqual([]);
  });
});

describe("POST /api/pane/side-question refusals", () => {
  const never: CommandRunner = async () => { throw new Error("nothing may run"); };

  it("answers that the agent cannot take a side question when it has no copy to ask", async () => {
    expect(await ask(sources({ source: "pi-transcript", path: join(root, "pi.jsonl") }, never))).toMatchObject({ status: 422, body: { error: { code: "side_question_unsupported" } } });
  });

  it("answers that there is nothing to ask about yet when the pane has no saved conversation", async () => {
    expect(await ask(sources(null, never))).toMatchObject({ status: 409, body: { error: { code: "side_question_no_conversation" } } });
  });

  it("answers unsupported when the agent's CLI is not installed", async () => {
    const path = join(root, "codex", `rollout-2026-12-01T00-38-30-${CODEX_THREAD}.jsonl`);
    expect(await ask(sources({ source: "codex-transcript", path }, never, { which: () => null }))).toMatchObject({ status: 422, body: { error: { code: "side_question_unsupported" } } });
  });

  it("refuses a request without a question, with an empty one or one over 4,000 characters", async () => {
    const from = sources(null, never);
    expect((await ask(from, { pane_id: "w1:p1" })).status).toBe(400);
    expect((await ask(from, { pane_id: "w1:p1", question: "  " })).status).toBe(400);
    expect(await ask(from, { pane_id: "w1:p1", question: "x".repeat(4001) })).toMatchObject({ status: 400, body: { error: { code: "question_too_long" } } });
  });
});

describe("POST /api/pane/side-question on agy", () => {
  // agy 1.5.21's own files for one side question: the conversation, the annotation naming its open side card, and that card's transcript
  const PARENT = "9d590862-937d-4354-9115-167bb39c5954";
  const SIDE = "c849be6f-0acf-483c-b025-0f39ffd833ae";
  const FALLBACK = "871fa346-64b2-47de-ba0d-a31705dc0b95";
  const transcriptOf = (agy: string, id: string): string => join(agy, "brain", id, ".system_generated", "logs", "transcript_full.jsonl");
  const fixture = (name: string): string => readFileSync(join(FIXTURES, name), "utf8");

  function agyStore(): { agy: string; transcript: NativeTranscript } {
    const agy = join(root, "antigravity-cli");
    const path = transcriptOf(agy, PARENT);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, fixture("agy-1.5.21-transcript_full.jsonl"));
    return { agy, transcript: { source: "agy-transcript", path, agy: { root: agy, session: PARENT, path, pid: 1, started: "" } } };
  }

  /** agy -p as 1.5.21 answers it, and the clean that removes the conversation it opened */
  function agyCli(agy: string): { runner: CommandRunner; calls: string[][] } {
    const calls: string[][] = [];
    const runner: CommandRunner = async (_executable, args) => {
      calls.push([...args]);
      if (args.includes("-p")) {
        mkdirSync(join(transcriptOf(agy, FALLBACK), ".."), { recursive: true });
        writeFileSync(transcriptOf(agy, FALLBACK), "{}\n");
        return { stdout: fixture("agy-1.5.21-print.json"), stderr: "", exitCode: 0, timedOut: false };
      }
      return { stdout: "Deleted 1 conversation(s), reclaimed 512.0 KB.\n", stderr: "", exitCode: 0, timedOut: false };
    };
    return { runner, calls };
  }

  it("types agy's own /btw and reads the answer from the side conversation it opened, leaving the conversation as it was", async () => {
    const { agy, transcript } = agyStore();
    const before = snapshot(join(agy, "brain", PARENT));
    const typed: string[] = [];
    const prompt = async (_pane: string, text: string): Promise<void> => {
      typed.push(text);
      mkdirSync(join(agy, "annotations"), { recursive: true });
      writeFileSync(join(agy, "annotations", `${PARENT}.pbtxt`), fixture("agy-1.5.21-annotation.pbtxt"));
      mkdirSync(join(transcriptOf(agy, SIDE), ".."), { recursive: true });
      writeFileSync(transcriptOf(agy, SIDE), fixture("agy-1.5.21-side-transcript_full.jsonl"));
    };
    const { runner, calls } = agyCli(agy);

    const answer = await ask(sources(transcript, runner, { terminal: { prompt }, agyPollMs: 5 }), { pane_id: "w1:p1", question: "what was\nthe codeword?" });

    expect(answer).toEqual({ status: 200, body: { answer: "The codeword was `ZEBRA-42`.", via: "agent" } });
    expect(typed).toEqual(["/btw what was the codeword?"]);
    expect(calls).toEqual([]);
    expect(snapshot(join(agy, "brain", PARENT))).toEqual(before);
  });

  it("asks a new agy conversation with a summary when agy waits on a person, then removes that conversation", async () => {
    const { agy, transcript } = agyStore();
    const { runner, calls } = agyCli(agy);
    const prompt = async (): Promise<void> => { throw new Error("nothing is typed into an agy that waits on a person"); };

    const answer = await ask(sources(transcript, runner, { pane: async () => ({ pane: { ...PANE, agent_status: "blocked" }, cwd: root }), terminal: { prompt } }), { pane_id: "w1:p1", question: "what was the codeword?" });

    expect(answer).toEqual({ status: 200, body: { answer: "The codeword was **ZEBRA-42**.", via: "summary" } });
    const asked = calls[0]!;
    expect(asked.slice(0, 3)).toEqual(["--output-format", "json", "--disable-slash-commands"]);
    expect(asked.at(-1)).toContain("Remember this codeword: ZEBRA-42.");
    expect(asked.at(-1)).toContain("Side question: what was the codeword?");
    expect(calls[1]).toEqual(["conversations", "clean", "-y", FALLBACK]);
    expect(existsSync(join(agy, "brain", FALLBACK))).toBe(false);
    expect(existsSync(transcript.path)).toBe(true);
  });

  it("asks with a summary when herdr refuses to type into agy", async () => {
    const { agy, transcript } = agyStore();
    const { runner, calls } = agyCli(agy);
    const terminal = { prompt: async () => { throw new Error("agent_blocked"); } };

    expect(await ask(sources(transcript, runner, { terminal }))).toMatchObject({ status: 200, body: { via: "summary" } });
    expect(calls).toHaveLength(2);
  });
});
