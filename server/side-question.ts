/**
 * POST /api/pane/side-question: the chat's `/btw`. A question about the pane's conversation that never
 * enters it, asked while its agent may still be working.
 *
 * - Claude Code, Codex and OmO: the conversation's saved session is copied by the agent's own CLI, asked once
 *   headless and thrown away (`claude -p --resume --fork-session --no-session-persistence`,
 *   `codex exec --ephemeral fork`, `omo -p --fork` into a folder of its own that is deleted after). The
 *   session file itself is only read. Tools are narrowed to reading where the CLI can (Claude's `--tools`,
 *   Codex's read-only sandbox, OmO's `--tools`), and the model is told it is a side question.
 * - agy has no copy it can make from outside. Its own `/btw` is typed into its terminal, on the person's send,
 *   through herdr's agent.prompt, as a chat message to agy is; its answer is read from
 *   agy's files (`annotations/<conversation>.pbtxt` names the side conversation, whose transcript holds the
 *   answer), never the screen. Where the terminal cannot take it now (it waits on a person, herdr refuses), a new `agy -p` conversation is asked with a short
 *   summary of this one instead, and removed after.
 * - Any other agent: 422 side_question_unsupported.
 *
 * Hard caps: at most four asked at once on this server, a question of at most 4,000 characters, two and a half
 * minutes per answer, 16 MiB of output read, an answer of at most 32,000 characters.
 */
import { closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ConversationTurn, HerdrPane, SideQuestionAnswer } from "../shared/protocol.ts";
import { parseAgyTranscript } from "./agy.ts";
import { captureAgentCommand, type VersionRun } from "./agent-catalog-detect.ts";
import type { AgyStore } from "./agy-store.ts";
import type { NativeTranscript } from "./conversation.ts";
import { badRequest, errorResponse, jsonResponse, readJsonObject, setRequestRoute } from "./http.ts";

export const SIDE_QUESTION_PATH = "/api/pane/side-question";
export const MAX_QUESTION_CHARS = 4000;
const MAX_ASKING = 4;
/** under the 165 s another PC's request is waited for (machine-api.ts slowMachinePath) */
const ANSWER_MS = 150_000;
const OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_ANSWER_CHARS = 32_000;
/** how long agy has to name the side conversation it opened for the typed /btw */
const AGY_OPEN_MS = 20_000;
const AGY_POLL_MS = 250;
const AGY_PRINT_S = 140;
const AGY_SUMMARY_CHARS = 8000;
const AGY_SUMMARY_TURNS = 12;
const AGY_TRANSCRIPT_TAIL = 4 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ASKED = "The user asks a side question (/btw) while the main task may still be running.";
const IN_COPY = "You are answering in a copy of the conversation that is thrown away after your answer: nothing here reaches the main task.";
const IN_NEW = "You are answering in a separate conversation that is thrown away after your answer; the end of the main conversation is below.";
const RULES = "Answer the question briefly and directly from what the conversation knows; you may read files to check, but do not edit"
  + " files, run commands that change anything, or carry on with the main task.";

export const sidePrompt = (question: string): string => `${ASKED} ${IN_COPY} ${RULES}\n\nSide question: ${question}`;
export const summaryPrompt = (summary: string, question: string): string =>
  `${ASKED} ${IN_NEW} ${RULES}\n\n<main-conversation>\n${summary}\n</main-conversation>\n\nSide question: ${question}`;

export class SideQuestionError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) { super(message); }
}

const unsupported = (): SideQuestionError => new SideQuestionError("side_question_unsupported", "This agent cannot take a side question.", 422);
const noAnswer = (): SideQuestionError => new SideQuestionError("side_question_failed", "The agent gave no answer.", 502);
const tooLate = (): SideQuestionError => new SideQuestionError("side_question_timeout", "The agent did not answer in time.", 504);
const cancelled = (): SideQuestionError => new SideQuestionError("side_question_cancelled", "The side question was cancelled.", 499);

/** One headless run of the agent's CLI on a copy of the conversation, and how its answer is read from what it prints. */
export interface ForkRun {
  binary: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  /** a folder of this run's own, deleted after it, whatever happened */
  scratch?: string;
  answer: (stdout: string) => string | null;
}

const lines = (stdout: string): Record<string, unknown>[] => stdout.split("\n").flatMap((line) => {
  try { const value: unknown = JSON.parse(line); return typeof value === "object" && value !== null && !Array.isArray(value) ? [value as Record<string, unknown>] : []; } catch { return []; }
});
const row = (value: unknown): Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** `claude -p --output-format json`: one object, its `result` the answer unless it says it failed. */
export function claudeAnswer(stdout: string): string | null {
  const [result] = lines(stdout.trim().replace(/\n/g, " "));
  if (!result || result["is_error"] === true || typeof result["result"] !== "string") return null;
  return result["result"];
}

/** `codex exec --json`: the last agent message of the turn, none when the turn failed. */
export function codexAnswer(stdout: string): string | null {
  let answer: string | null = null;
  for (const event of lines(stdout)) {
    if (event["type"] === "turn.failed" || event["type"] === "error") return null;
    const item = row(event["item"]);
    if (event["type"] === "item.completed" && item["type"] === "agent_message" && typeof item["text"] === "string") answer = item["text"];
  }
  return answer;
}

/** `omo -p --mode json`: the text of the last assistant message that ended. */
export function omoAnswer(stdout: string): string | null {
  let answer: string | null = null;
  for (const event of lines(stdout)) {
    const message = row(event["message"]);
    if (event["type"] !== "message_end" || message["role"] !== "assistant" || !Array.isArray(message["content"])) continue;
    const text = message["content"].map(row).filter((part) => part["type"] === "text" && typeof part["text"] === "string").map((part) => part["text"] as string).join("").trim();
    if (text) answer = text;
  }
  return answer;
}

/** The folder a Claude Code session ran in, as its own records say: `--resume` finds a session by that folder. */
export function claudeSessionCwd(path: string): string | null {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return null; }
  try {
    const buffer = Buffer.alloc(Math.min(fstatSync(fd).size, 512 * 1024));
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    for (const record of lines(buffer.toString("utf8", 0, read))) if (typeof record["cwd"] === "string" && record["cwd"]) return record["cwd"];
    return null;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * The run that asks `question` of a copy of the conversation `transcript` names, or null for an agent that has no such
 * copy. `cwd` is the pane's folder; `scratch` makes the run's own folder where one is needed.
 */
export function forkRun(transcript: NativeTranscript, question: string, { cwd, codexHome, home = homedir(), scratch }: {
  cwd: string; codexHome?: string | undefined; home?: string; scratch: () => string;
}): ForkRun | null {
  const prompt = sidePrompt(question);
  if (transcript.source === "claude-transcript") {
    const session = basename(transcript.path, ".jsonl");
    const projects = dirname(dirname(transcript.path));
    if (!UUID.test(session) || basename(projects) !== "projects") return null;
    const config = dirname(projects);
    return {
      binary: "claude",
      args: ["-p", "--resume", session, "--fork-session", "--no-session-persistence", "--output-format", "json", "--tools", "Read,Grep,Glob", "--", prompt],
      cwd: claudeSessionCwd(transcript.path) ?? cwd,
      ...(config === join(home, ".claude") ? {} : { env: { CLAUDE_CONFIG_DIR: config } }),
      answer: claudeAnswer,
    };
  }
  if (transcript.source === "codex-transcript") {
    const thread = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(basename(transcript.path))?.[1];
    if (!thread) return null;
    const own = "codexHome" in transcript ? transcript.codexHome : undefined;
    const store = own ?? codexHome;
    return {
      binary: "codex",
      args: ["exec", "--ephemeral", "--json", "--skip-git-repo-check", "-s", "read-only", "fork", thread, prompt],
      cwd,
      ...(store ? { env: { CODEX_HOME: store } } : {}),
      answer: codexAnswer,
    };
  }
  if (transcript.source === "omo-transcript") {
    // `<agent dir>/sessions/<folder>/<session>.jsonl`: a pane's OmO on another agent dir keeps its models and settings there
    const sessions = dirname(dirname(transcript.path));
    const agentDir = dirname(sessions);
    const own = basename(sessions) === "sessions" && agentDir !== join(home, ".omo", "agent");
    const folder = scratch();
    return {
      binary: "omo",
      args: ["-p", "--fork", transcript.path, "--session-dir", folder, "--mode", "json", "--tools", "read,grep,find,ls", prompt],
      cwd,
      ...(own ? { env: { OMO_CODING_AGENT_DIR: agentDir } } : {}),
      scratch: folder,
      answer: omoAnswer,
    };
  }
  return null;
}

export type CommandRunner = (executable: string, args: readonly string[], options: { timeoutMs: number; signal?: AbortSignal; stdoutBytes: number; env?: Record<string, string>; cwd?: string }) => Promise<VersionRun>;

const finished = (answer: string): string => answer.length > MAX_ANSWER_CHARS ? `${answer.slice(0, MAX_ANSWER_CHARS)}\n…` : answer;

async function runFork(run: ForkRun, which: (binary: string) => string | null, signal: AbortSignal, runner: CommandRunner): Promise<string> {
  try {
    const executable = which(run.binary);
    if (!executable) throw unsupported();
    // a pane whose folder was removed since cannot start it there
    const out = await runner(executable, run.args, { timeoutMs: ANSWER_MS, signal, stdoutBytes: OUTPUT_BYTES, cwd: run.cwd, ...(run.env ? { env: run.env } : {}) }).catch((error: unknown) => {
      console.error(`side question: ${run.binary} did not start`, error);
      throw noAnswer();
    });
    if (signal.aborted) throw cancelled();
    if (out.timedOut) throw tooLate();
    const answer = run.answer(out.stdout)?.trim();
    if (!answer) {
      console.error(`side question: ${run.binary} answered nothing (exit ${out.exitCode})`);
      throw noAnswer();
    }
    return finished(answer);
  } finally {
    if (run.scratch) rmSync(run.scratch, { recursive: true, force: true });
  }
}

/** The side conversations agy names under a conversation while their cards are open. */
export function agySideIds(annotations: string): string[] {
  return [...annotations.matchAll(/side_question_cascade_ids:\s*"([0-9a-f-]{36})"/gi)].map((match) => match[1]!).filter((id) => UUID.test(id));
}

const readText = (path: string): string => { try { return readFileSync(path, "utf8"); } catch { return ""; } };

function readTail(path: string, bytes: number): string {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return ""; }
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, size - length);
    const text = buffer.toString("utf8", 0, read);
    // a cut first line is not a record
    return length < size ? text.slice(text.indexOf("\n") + 1) : text;
  } catch {
    return "";
  } finally {
    closeSync(fd);
  }
}

const finalText = (turn: ConversationTurn | undefined): string | null => {
  if (turn?.role !== "assistant") return null;
  const text = turn.parts.flatMap((part) => part.kind === "text" && part.phase === "final_answer" ? [part.text] : []).join("\n\n").trim();
  return text || null;
};

/** The answer agy's side conversation finished with, or null while it has none. */
export function agySideAnswer(transcript: string): string | null {
  const turns = parseAgyTranscript(readTail(transcript, AGY_TRANSCRIPT_TAIL));
  return finalText(turns.at(-1));
}

/** The end of an agy conversation in a few lines, the newest kept, for a new conversation asked about it. */
export function agySummary(transcript: string): string {
  const said = parseAgyTranscript(readTail(transcript, AGY_TRANSCRIPT_TAIL)).slice(-AGY_SUMMARY_TURNS).flatMap((turn) => {
    const text = turn.parts.flatMap((part) => part.kind === "text" ? [part.text] : []).join("\n").trim();
    return text ? [`${turn.role === "user" ? "User" : "Assistant"}: ${text.length > 1500 ? `${text.slice(0, 1500)}…` : text}`] : [];
  });
  let summary = "";
  for (const line of said.reverse()) {
    if (summary.length + line.length > AGY_SUMMARY_CHARS) break;
    summary = summary ? `${line}\n\n${summary}` : line;
  }
  return summary;
}

const brainTranscript = (root: string, id: string): string => join(root, "brain", id, ".system_generated", "logs", "transcript_full.jsonl");

/** What the agy path needs of the pane's terminal: agy's own prompt through herdr. */
export interface AgyTerminal {
  /** herdr's agent.prompt: refuses while the agent waits on a person */
  prompt: (paneId: string, text: string) => Promise<void>;
}

const wait = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve) => {
  const timer = setTimeout(done, ms);
  function done(): void { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
  signal.addEventListener("abort", done, { once: true });
});

async function until<T>(read: () => T | null, ms: number, signal: AbortSignal, poll: number): Promise<T | null> {
  const end = Date.now() + ms;
  for (;;) {
    if (signal.aborted) throw cancelled();
    const found = read();
    if (found !== null) return found;
    if (Date.now() >= end) return null;
    await wait(poll, signal);
  }
}

const oneLine = (question: string): string => question.replace(/\s+/g, " ").trim();

export interface AgyOptions {
  terminal: AgyTerminal;
  which: (binary: string) => string | null;
  runner: CommandRunner;
  /** ms between two reads of agy's files */
  pollMs?: number;
  openMs?: number;
}

/** agy's own /btw where its terminal takes it now, else a new conversation asked with a summary. */
export async function askAgy(paneId: string, pane: Pick<HerdrPane, "agent_status">, store: Pick<AgyStore, "root" | "session" | "path">, question: string, cwd: string, signal: AbortSignal, options: AgyOptions): Promise<SideQuestionAnswer> {
  const poll = options.pollMs ?? AGY_POLL_MS;
  const annotations = join(store.root, "annotations", `${store.session}.pbtxt`);
  const before = agySideIds(readText(annotations));
  // agy 1.5.21 takes a typed line under an open side card as the next prompt, and /btw as one more card
  if (pane.agent_status !== "blocked") {
    let typed = false;
    try {
      if (signal.aborted) throw cancelled();
      await options.terminal.prompt(paneId, `/btw ${oneLine(question)}`);
      typed = true;
    } catch (error) {
      if (error instanceof SideQuestionError) throw error;
    }
    if (typed) {
      const side = await until(() => agySideIds(readText(annotations)).find((id) => !before.includes(id)) ?? null, options.openMs ?? AGY_OPEN_MS, signal, poll);
      if (side === null) throw noAnswer();
      // a card closed before its answer takes its files with it
      const answer = await until(() => agySideAnswer(brainTranscript(store.root, side)) ?? (agySideIds(readText(annotations)).includes(side) ? null : ""), ANSWER_MS, signal, poll);
      if (answer === null) throw tooLate();
      if (!answer) throw noAnswer();
      return { answer: finished(answer), via: "agent" };
    }
  }
  return { answer: await askAgySummary(store, question, cwd, signal, options), via: "summary" };
}

/**
 * A new `agy -p` conversation given the end of this one and the question, removed after: `conversation_id` in what it
 * prints names it, `agy conversations clean` drops its database and list row, and its brain folder, which that leaves
 * (agy 1.5.21), is deleted here. agy ends the run itself before this server would, so it still prints that id.
 */
async function askAgySummary(store: Pick<AgyStore, "root" | "path">, question: string, cwd: string, signal: AbortSignal, options: AgyOptions): Promise<string> {
  const executable = options.which("agy");
  if (!executable) throw unsupported();
  const prompt = summaryPrompt(agySummary(store.path), question);
  const env = store.root === join(homedir(), ".gemini", "antigravity-cli") ? undefined : { ANTIGRAVITY_APP_DATA_DIR: store.root };
  const out = await options.runner(executable, ["--output-format", "json", "--disable-slash-commands", "--print-timeout", `${AGY_PRINT_S}s`, "-p", prompt],
    { timeoutMs: ANSWER_MS, signal, stdoutBytes: OUTPUT_BYTES, cwd, ...(env ? { env } : {}) });
  const [result] = lines(out.stdout.trim().replace(/\n/g, " "));
  const id = typeof result?.["conversation_id"] === "string" && UUID.test(result["conversation_id"]) ? result["conversation_id"] : null;
  if (id !== null) {
    await options.runner(executable, ["conversations", "clean", "-y", id], { timeoutMs: 30_000, stdoutBytes: 64 * 1024, cwd, ...(env ? { env } : {}) })
      .catch((error: unknown) => console.error("side question: agy conversations clean", error));
    rmSync(join(store.root, "brain", id), { recursive: true, force: true });
  }
  if (signal.aborted) throw cancelled();
  if (out.timedOut) throw tooLate();
  const answer = result?.["status"] === "SUCCESS" && typeof result["response"] === "string" ? result["response"].trim() : "";
  if (!answer) {
    console.error(`side question: agy -p answered nothing (exit ${out.exitCode})`);
    throw noAnswer();
  }
  return finished(answer);
}

export interface SideQuestionSources {
  pane: (paneId: string) => Promise<{ pane: HerdrPane; cwd: string }>;
  /** the pane's conversation, null when none is saved for it yet */
  transcript: (paneId: string) => Promise<NativeTranscript | null>;
  codexHome?: string | undefined;
  terminal: AgyTerminal;
  which?: (binary: string) => string | null;
  runner?: CommandRunner;
  /** keeps the request open past the server's idle timeout for this many seconds */
  holdOpen?: (seconds: number) => void;
  /** the folder a run's own scratch folders go in */
  scratchRoot?: string;
  agyPollMs?: number;
}

let asking = 0;

export async function handleSideQuestionRequest(request: Request, pathname: string, sources: SideQuestionSources): Promise<Response | null> {
  if (pathname !== SIDE_QUESTION_PATH) return null;
  setRequestRoute(pathname);
  if (request.method !== "POST") return badRequest("method_not_allowed", "use POST");
  const payload = await readJsonObject<{ pane_id?: unknown; question?: unknown }>(request);
  if (payload instanceof Response) return payload;
  if (typeof payload.pane_id !== "string" || !payload.pane_id.trim()) return badRequest("missing_pane_id", "pane_id is required");
  if (typeof payload.question !== "string" || !payload.question.trim()) return badRequest("missing_question", "question is required");
  if (payload.question.length > MAX_QUESTION_CHARS) return badRequest("question_too_long", `a side question is at most ${MAX_QUESTION_CHARS} characters`);
  if (asking >= MAX_ASKING) return jsonResponse({ error: { code: "side_question_busy", message: "Too many side questions are being asked right now." } }, 409);
  const paneId = payload.pane_id;
  const question = payload.question.trim();
  asking++;
  try {
    sources.holdOpen?.(ANSWER_MS / 1000 + 30);
    const which = sources.which ?? ((binary: string) => Bun.which(binary, { PATH: process.env["PATH"] ?? "" }));
    const runner: CommandRunner = sources.runner ?? captureAgentCommand;
    const [{ pane, cwd }, transcript] = await Promise.all([sources.pane(paneId), sources.transcript(paneId)]);
    if (transcript === null) return jsonResponse({ error: { code: "side_question_no_conversation", message: "This pane has no saved conversation to ask about yet." } }, 409);
    if (transcript.source === "agy-transcript" && "agy" in transcript && transcript.agy) {
      return jsonResponse(await askAgy(paneId, pane, transcript.agy, question, cwd, request.signal, { terminal: sources.terminal, which, runner, ...(sources.agyPollMs ? { pollMs: sources.agyPollMs } : {}) }) satisfies SideQuestionAnswer);
    }
    const scratchRoot = sources.scratchRoot ?? tmpdir();
    const run = forkRun(transcript, question, { cwd, codexHome: sources.codexHome, scratch: () => { mkdirSync(scratchRoot, { recursive: true }); return mkdtempSync(join(scratchRoot, "ovis-side-")); } });
    if (run === null) throw unsupported();
    return jsonResponse({ answer: await runFork(run, which, request.signal, runner), via: "fork" } satisfies SideQuestionAnswer);
  } catch (error) {
    if (error instanceof SideQuestionError) return jsonResponse({ error: { code: error.code, message: error.message } }, error.status);
    return errorResponse(error);
  } finally {
    asking--;
  }
}
