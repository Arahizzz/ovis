import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { InteractivePrompt, PromptAnswer } from "../shared/protocol.ts";
import { handlePromptRequest, KeyRefused, type OmpLookups, OpenCodePromptState, parseInteractivePrompt, type PromptRequestOptions, shownPromptText } from "./prompt.ts";
import { sessionSnapshot } from "./herdr/client.ts";
import { omoAskOf } from "./omo-questions.ts";
import { ANSI_RE, type OmoAsk, parsedByPublicPrompt } from "./dialogs/shared.ts";
import * as conversation from "./conversation.ts";
import { ConversationNotStarted, ConversationUnavailable } from "./conversation-shared.ts";
import { withEnv, withFakeUnixRpc, withTempDir, writeFiles } from "./server-test-helpers.ts";

/** A deadline a move that cannot finish reaches at once, so no test waits out the real 4 s */
const SHORT: PromptRequestOptions = { answerDeadlineMs: 300 };
const OK = { status: 200, code: undefined };
const CHANGED = { status: 409, code: "prompt_changed" };
const INVALID = { status: 400, code: "invalid_answer" };

// The card moves between a form's questions without answering, as the agent's own keys do: OmO's
// Tab and Shift+Tab, Codex's ←/→, Hermes's Tab and Shift+Tab.
const fixture = (name: string): string => readFileSync(join(import.meta.dir, "fixtures", name), "utf8");
const qFixture = (name: string): string => fixture(`question-steps-${name}`);
const ompForm = (name: string, version = "19.1.0"): string => fixture(`omp-form-${version}-${name}`);

// omo 5.1.51 and Codex 0.166 as captured in a 120x40 herdr pane (fixtures/question-steps-captures.md)
const OMO_SCREENS = ["q1", "q2", "q3", "review"].map((state) => qFixture(`omo-5.1.51-${state}.txt`));
const omo = (at: number): string => OMO_SCREENS[at]!;
const OMO_TYPING = qFixture("omo-5.1.51-q1-typing.txt");
const OMO_SESSION_CALL = qFixture("omo-5.1.51.jsonl").split("\n")[0]!;
const CODEX_SCREENS = ["q1", "q2"].map((state) => qFixture(`codex-0.166.0-${state}.txt`));
const codex = (at: number): string => CODEX_SCREENS[at]!;

const HERMES_HINT = "answered · ↑/↓ select · Enter confirm and continue · Tab/Shift+Tab switch question · Esc/Ctrl+C cancel";
const HERMES: readonly (readonly [string, readonly string[]])[] = [["Pick a colour", ["Red", "Blue"]], ["Pick a size", ["Small", "Large"]], ["Pick a shape", ["Circle", "Square"]]];
const HERMES_OPEN: readonly (readonly [string, readonly string[]])[] = [["Pick a colour", ["Red", "Blue"]], ["Name a fruit", []], ["Pick a shape", ["Circle", "Square"]]];

/** Hermes's clarify batch (ui-tui prompts.tsx): `✓` answered, `▸` the open one expanded, `·` waiting. */
function hermes(at: number, answered: number[] = [], questions = HERMES, typing = false): string {
  const lines = questions.flatMap(([question, choices], index) => [
    ` ${answered.includes(index) ? "✓" : index === at ? "▸" : "·"} ${question}`,
    ...(answered.includes(index) ? [`   ${choices[0] ?? "Apple"}`] : []),
    ...(index !== at ? [] : choices.length === 0 || typing ? ["   > "] : [...choices, "Other (type your answer)"].map((choice, row) => `   ${row === 0 ? "▸" : " "} ${row + 1}. ${choice}`)),
  ]);
  const hint = typing ? "answered · Enter confirm and continue · Esc back" : HERMES_HINT;
  return `\n ask 3 questions\n${lines.join("\n")}\n ${answered.length}/3 ${hint}\n ─ (⌐■_■) deliberating…  · 10s │ opus 5.5\n`;
}

const navigable = (prompt: InteractivePrompt | null) => prompt?.steps?.map((step) => step.can_navigate === true);
const expectStepsNav = (prompt: InteractivePrompt | null, back: boolean, next: boolean, nav?: boolean[]) => {
  expect(prompt?.can_step_back ?? false).toBe(back);
  expect(prompt?.can_step_next ?? false).toBe(next);
  if (nav !== undefined) expect(navigable(prompt)).toEqual(nav);
};

const OMO_CALL: OmoAsk = omoAskOf({ id: "session.jsonl\0toolu_qs", wait: true, args: (JSON.parse(OMO_SESSION_CALL) as { message: { content: { arguments: unknown }[] } }).message.content[0]!.arguments })!;
const omoCard = (screen: string, ask: OmoAsk | null = OMO_CALL) => parseInteractivePrompt("pi", screen, ask, true, ask ? [ask] : []);

type OmpQuestions = readonly (readonly [string, string, readonly string[]])[];
const QUESTIONS: OmpQuestions = [
  ["Color", "Which color?", ["Red", "Blue"]],
  ["Size", "Which size?", ["Small", "Large"]],
  ["Shape", "Which shape?", ["Circle", "Square"]],
];
const ALIKE: OmpQuestions = [
  ["First", "Proceed?", ["Yes", "No"]],
  ["Second", "Proceed?", ["Yes", "No"]],
  ["Shape", "Which shape?", ["Circle", "Square"]],
];

/** omp 18.13.2 Ask: TabBar's active cell has selectedBg; inactive cells have muted foreground. */
function omp(at: number, wrapped = false, questions = QUESTIONS): string {
  const tabs = [...questions.map(([header]) => header), "Submit"].map((label, index) =>
    index === at ? `\x1b[1m\x1b[48;2;40;49;58m\x1b[38;2;240;240;240m ${label} \x1b[0m`
      : `\x1b[38;2;130;130;130m ${label} \x1b[39m`);
  const header = wrapped ? tabs.map((tab) => `│ ${tab} │`).join("\n") : `│ ${tabs.join("  ")} │`;
  const body = at === 3
    ? `│ Review answers │\n├────────────────────────────────────┤\n│ 3 unanswered questions; Enter still submits. │\n│ 1. Color: unanswered │\n│ 2. Size: unanswered │\n│ 3. Shape: unanswered │\n│ ❯ Submit │\n├────────────────────────────────────┤\n│ ⏎ submit · ↑/↓ scroll · ⎋ cancel │`
    : `│ ${questions[at]?.[1]} │\n├────────────────────────────────────┤\n│ ❯ ○ ${questions[at]?.[2][0]} │\n│   ○ ${questions[at]?.[2][1]} │\n│   ○ Other (type your own) │\n├────────────────────────────────────┤\n│ ⏎ select · n note · ↑/↓ move · ⇥/←/→ question · ⎋ cancel │`;
  return `╭─ Ask ──────────────────────────────╮\n${header}\n${body}\n╰────────────────────────────────────╯`;
}

describe("omp Ask question steps", () => {
  test("marks only answers proved by the native review rows", () => {
    const prompt = parseInteractivePrompt("omp", omp(3).replace("Color: unanswered", "Color: Red").replace("Shape: unanswered", "Shape:"));
    expect(prompt?.steps?.map((step) => step.answered)).toEqual([true, false, false, false]);
    expect(prompt?.answers?.map((answer) => answer.answer)).toEqual(["Red", "unanswered", null]);
  });

  test.each([false, true])("reads every question and review from an unambiguous styled strip, wrapped=%s", (wrapped) => {
    for (let at = 0; at < 4; at++) {
      const prompt = parseInteractivePrompt("omp", omp(at, wrapped));
      expect(prompt).not.toBeNull();
      expect(prompt?.steps?.map((step) => step.label)).toEqual(["Color", "Size", "Shape", "Submit"]);
      expect(prompt?.steps?.findIndex((step) => step.current)).toBe(at);
      // the review (Submit) is never a step to go to: nothing on it names the call
      expectStepsNav(prompt, at > 0, at < 2, [0, 1, 2, 3].map((index) => index !== at && index < 3));
    }
  });

  test.each([
    ["plain", (s: string) => s.replace(ANSI_RE, "")],
    ["two-active", (s: string) => s.replace("\x1b[38;2;130;130;130m Size", "\x1b[48;5;20m\x1b[38;2;130;130;130m Size")],
    ["clipped", (s: string) => s.replace(" Shape ", " Sha… ")],
    ["duplicate", (s: string) => s.replace(" Size ", " Color ")],
    ["no-hint", (s: string) => s.replace(" · ⇥/←/→ question", "")],
  ] as const)("offers no steps for ambiguous or incomplete evidence: %s", (_, mutate) => {
    const prompt = parseInteractivePrompt("omp", mutate(omp(0)));
    expect(prompt).not.toBeNull();
    expect(prompt?.steps).toBeUndefined();
    expectStepsNav(prompt, false, false);
  });
});

describe("OmO's form: the card goes to another question as Tab and Shift+Tab do", () => {
  test("every other question is a step to tap, with Back and Next", () => {
    const first = omoCard(omo(0));
    expect(first).toMatchObject({ agent: "omo", title: "Question 1 of 3" });
    expectStepsNav(first, false, true, [false, true, true]);
    const second = omoCard(omo(1));
    expect(second).toMatchObject({ title: "Question 2 of 3" });
    expectStepsNav(second, true, true, [true, false, true]);
    // Next on the last question goes on to the review, as Tab does
    expect(omoCard(omo(2))).toMatchObject({ can_step_back: true, can_step_next: true });
  });

  test("a form no session call names is shown with its steps, and offers no move", () => {
    const unnamed = omoCard(omo(0), null);
    expect(unnamed?.steps?.map((step) => step.label)).toEqual(["Color", "Size", "Shape"]);
    expectStepsNav(unnamed, false, false, [false, false, false]);
    const other: OmoAsk = { ...OMO_CALL, questions: OMO_CALL.questions.map((question, at) => at === 2 ? { ...question, options: [{ label: "Circle", description: null }, { label: "Triangle", description: null }] } : question) };
    const ids = [omoCard(omo(1)), omoCard(omo(1), other)].map((prompt) => parsedByPublicPrompt.get(prompt!)?.nativeSteps?.identity);
    expect(ids[0]).toBeDefined();
    expect(ids[1]).toBeDefined();
    expect(ids[0]).not.toBe(ids[1]);
  });

  test("the review goes back to any question, and has no Next", () => {
    const review = omoCard(omo(3));
    expect(review).toMatchObject({ title: "Review your answers" });
    expectStepsNav(review, true, false, [true, true, true]);
  });

  test("an answer typed in the terminal holds the form: Tab would save it, so no step is offered", () => {
    const prompt = omoCard(OMO_TYPING);
    expect(prompt?.kind).toBe("menu");
    expectStepsNav(prompt, false, false, [false, false, false]);
  });
});

describe("Codex's questions: the card goes back and on as ←/→ do", () => {
  test.each([
    ["Back after the first question, Next before the last (q1)", codex(0), "Question 1 of 2", false, true],
    ["Back after the first question, Next before the last (q2)", codex(1), "Question 2 of 2", true, false],
    ["a hint without ←/→ offers neither", codex(0).replace(" | ←/→ to navigate questions", ""), "Question 1 of 2", false, false],
  ] as const)("%s", (_, screen, title, back, next) => {
    const prompt = parseInteractivePrompt("codex", screen);
    expect(prompt?.title).toBe(title);
    expectStepsNav(prompt, back, next);
  });
});

describe("Hermes's clarify batch: the card goes to another open question as Tab and Shift+Tab do", () => {
  test("each question is a step; the open ones can be gone to", () => {
    const prompt = parseInteractivePrompt("hermes", hermes(0));
    expect(prompt?.question).toBe("Pick a colour");
    expect(prompt?.steps?.map((step) => [step.label, step.answered, step.current])).toEqual([["Pick a colour", false, true], ["Pick a size", false, false], ["Pick a shape", false, false]]);
    // one key at a time: Hermes draws no options for the questions past the next one, so nothing names them
    expectStepsNav(prompt, false, true, [false, true, false]);
  });

  test("the batch is named by every question, which are answered and the answer drawn under each", () => {
    const identity = (screen: string) => parsedByPublicPrompt.get(parseInteractivePrompt("hermes", screen)!)?.nativeSteps?.identity;
    const open = identity(hermes(1));
    expect(open).toBeDefined();
    expect(identity(hermes(1, [0]))).not.toBe(open);
    expect(identity(hermes(1, [0]).replace("   Red\n", "   Blue\n"))).not.toBe(identity(hermes(1, [0])));
  });

  test("an answered question shows no open marker once Tab is on it: nothing past it is offered", () => {
    const prompt = parseInteractivePrompt("hermes", hermes(0, [1]));
    expect(prompt?.steps?.map((step) => step.answered)).toEqual([false, true, false]);
    expectStepsNav(prompt, false, false, [false, false, false]);
  });
});

describe("Hermes's open-ended question in a batch", () => {
  test("keeps the batch's steps, Back and Next, as Tab moves through it", () => {
    const prompt = parseInteractivePrompt("hermes", hermes(1, [], HERMES_OPEN));
    expect(prompt?.question).toBe("Name a fruit");
    expect(prompt?.custom_option_index).toBe(0);
    expect(prompt?.steps?.map((step) => [step.label, step.current])).toEqual([["Pick a colour", false], ["Name a fruit", true], ["Pick a shape", false]]);
    expectStepsNav(prompt, true, true);
  });

  test("while an answer is typed, Tab does nothing in Hermes: no move is offered", () => {
    const prompt = parseInteractivePrompt("hermes", hermes(1, [], HERMES_OPEN, true));
    expect(prompt?.question).toBe("Name a fruit");
    expectStepsNav(prompt, false, false, [false, false, false]);
  });
});

interface Pane { agent: string; screen: string; sent: string[]; visible?: string; foreground?: string; ompCall?: (id: string, changed?: "question" | "option") => void; onSent?: (key: string) => void; onRpc?: (method: string) => number | void; cwd?: string; omo?: { pid: number; path: string } }

async function withPane(agent: string, screen: string, run: (pane: Pane) => Promise<void>, questions = QUESTIONS, formHtml?: string): Promise<void> {
  await withTempDir("question-steps-", async (root) => {
    const pane: Pane = { agent, screen, sent: [] };
    const transcript = join(root, "session.jsonl");
    if (agent === "omp") {
      pane.ompCall = (id, changed) => appendFileSync(transcript, JSON.stringify({ type: "message", message: { role: "user", content: "Ask again" } }) + "\n" + JSON.stringify({
        type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name: "ask", arguments: formHtml === undefined ? {
          questions: questions.map(([header, question, options], index) => ({ id: header, header,
            question: changed === "question" && index === 0 ? "A different question?" : question,
            options: options.map((label, option) => ({ label: changed === "option" && index === 0 && option === 0 ? "Orange" : label })) })),
        } : { html: formHtml } }] },
      }) + "\n");
      pane.ompCall("initial");
    }
    // Session authorization is not under test; the real reader still consumes each call record.
    const resolveTranscript = agent === "omp" ? spyOn(conversation, "ompTranscriptPath").mockResolvedValue({ path: transcript, blobs: null }) : null;
    try {
      await withFakeUnixRpc((request, socket) => {
        const params = (request.params ?? {}) as { keys?: string[]; text?: string; format?: string };
        const stall = pane.onRpc?.(request.method);
        const reply = (result: unknown) => {
          if (typeof stall !== "number") return { result };
          setTimeout(() => { socket.write(`${JSON.stringify({ id: request.id, result })}\n`); socket.end(); }, stall);
          return undefined;
        };
        if (request.method === "session.snapshot") return reply({ snapshot: { panes: [{ pane_id: "p_1", agent: pane.agent, agent_status: "blocked", cwd: pane.cwd ?? (pane.agent === "omp" ? root : undefined), ...(pane.omo ? { agent_session: { agent: "omo", kind: "path", value: pane.omo.path } } : {}) }], layouts: [] } });
        if (request.method === "pane.read") return reply({ read: { text: pane.agent === "omp" ? params.format === "ansi" ? pane.visible ?? pane.screen : pane.screen.replace(ANSI_RE, "") : pane.screen } });
        if (request.method === "pane.get") return reply({ pane: { pane_id: "p_1", scroll: { offset_from_bottom: 0 } } });
        if (request.method === "pane.process_info") return reply({ process_info: { foreground_processes: pane.omo ? [{ pid: pane.omo.pid, argv: ["omo"] }] : ["codex", "omp"].includes(pane.agent) ? [{ pid: 2147483647, argv: [`/usr/bin/${pane.foreground ?? pane.agent}`] }] : [] } });
        if (request.method === "agent.get") return reply({ agent: {} });
        if (request.method !== "pane.send_keys" && request.method !== "pane.send_text") throw new Error(`unexpected fixture RPC: ${request.method}`);
        for (const sent of params.keys ?? [`text:${params.text}`]) {
          pane.sent.push(sent);
          pane.onSent?.(sent);
        }
        return reply({});
      }, (rpc) => withEnv({ HERDR_SOCKET: rpc.socketPath }, () => run(pane)), { prefix: "question-steps-rpc-" });
    } finally {
      resolveTranscript?.mockRestore();
    }
  });
}

/**
 * An omo pane whose session holds the call behind omo(): an inert child gives the pane a real process environment
 * (OMO_CODING_AGENT_DIR), read through /proc as for a live omo, so Linux only.
 */
async function withOmoPane(screen: string, run: (pane: Pane) => Promise<void>, record = OMO_SESSION_CALL): Promise<void> {
  await withPane("pi", screen, async (pane) => {
    await withTempDir("question-steps-omo-", async (root) => {
      const agentDir = join(root, "agent");
      const path = join(agentDir, "sessions", "2026-11-01T00-00-00_qs-session.jsonl");
      pane.cwd = root;
      writeFiles(root, { "agent/sessions/2026-11-01T00-00-00_qs-session.jsonl": JSON.stringify({ type: "session", id: "qs-session", cwd: root, timestamp: new Date().toISOString() }) + "\n" + record + "\n" });
      const child = Bun.spawn([process.execPath, "-e", "process.stdout.write('ready\\n'); process.stdin.resume()"], { cwd: root, stdin: "pipe", stdout: "pipe", stderr: "ignore", env: { ...process.env, OMO_CODING_AGENT_DIR: agentDir } });
      // running its own code, so /proc shows its environment and not the one it started from
      await child.stdout.getReader().read();
      pane.omo = { pid: child.pid, path };
      try { await run(pane); } finally {
        child.kill();
        await child.exited;
      }
    });
  });
}

function watchReader(): () => Promise<string | null | undefined> {
  const state = { openCodeState: new OpenCodePromptState(), ompLookups: new Map() as OmpLookups };
  return async () => {
    const { panes } = await sessionSnapshot();
    return shownPromptText(panes[0]!, panes, state);
  };
}

describe("a prompt watch's read of a blocked pane", () => {
  test("tells a fallback card's question changing while the pane stays blocked, as GET offers that card", async () => {
    await withPane("hermes", "Approve deployment alpha?\n1. Yes\n2. No\n", async (pane) => {
      expect((await card()).fallback).toBe(true);
      const watch = watchReader();
      const alpha = await watch();
      expect(alpha).toBeString();
      pane.screen = pane.screen.replace("alpha", "beta");
      expect(await watch()).not.toBe(alpha);
    });
  });
});

async function currentCard(): Promise<InteractivePrompt | null> {
  const url = new URL("http://127.0.0.1/api/pane/prompt?pane_id=p_1");
  return ((await (await handlePromptRequest(new Request(url), url, {}))!.json()) as { prompt: InteractivePrompt | null }).prompt;
}

async function card(): Promise<InteractivePrompt> {
  const prompt = await currentCard();
  expect(prompt).not.toBeNull();
  return prompt!;
}

async function move(promptId: string, action: Omit<PromptAnswer, "pane_id" | "prompt_id">, options: PromptRequestOptions = {}): Promise<{ status: number; code?: string }> {
  const url = new URL("http://127.0.0.1/api/pane/prompt/answer");
  const response = (await handlePromptRequest(new Request(url, { method: "POST", body: JSON.stringify({ pane_id: "p_1", prompt_id: promptId, ...action }) }), url, options))!;
  const body = await response.json() as { error?: { code: string } };
  return { status: response.status, code: body.error?.code };
}

function follows(pane: Pane, draw: (at: number) => string, count: number, next: string, previous: string, start = 0): void {
  let at = start;
  pane.onSent = (key) => {
    if (key === next) at = (at + 1) % count;
    if (key === previous) at = (at + count - 1) % count;
    pane.screen = draw(at);
  };
}

const ompNotesHtml = "<form><label>Notes<textarea name=\"notes\"></textarea></label></form>";
const ompTargetsHtml = `<form><fieldset><legend>Q2 · Targets</legend>${["Desktop", "Phone", "Tablet"].map((name) => `<label><input type="checkbox" name="target">${name}</label>`).join("")}</fieldset></form>`;
function ompNotesDraft(screen: string, lines: readonly string[]): string {
  let row = 0;
  return screen.replace(/│   │ {3}/gu, (prefix) => {
    const line = lines[row++];
    return line === undefined ? prefix : `│   │ ${line}`;
  });
}

test.skipIf(process.platform === "win32")("omp form: a multiline draft cannot be confirmed when the final read sees the shell in front", async () => {
  const screen = ompForm("textarea-100.txt");
  await withPane("omp", screen, async (pane) => {
    const prompt = await card();
    pane.onSent = (key) => {
      if (!key.startsWith("text:")) return;
      pane.screen = ompNotesDraft(screen, ["line 1", "line 2"]);
      pane.onRpc = (method) => { if (method === "pane.read") pane.foreground = "bash"; };
    };
    const result = await move(prompt.id, { custom_text: "line 1\nline 2" });
    expect({ result, sent: pane.sent }).toEqual({ result: CHANGED, sent: ["ctrl+k", "ctrl+u", "text:\u001b[200~line 1\nline 2\u001b[201~"] });
  }, QUESTIONS, ompNotesHtml);
});

test("omp form: a scrolled Contact card cannot answer another Contact field", async () => {
  const rows = ompForm("required-60.txt").split("\n");
  const [box, field, bottom] = [rows.findIndex((r) => r.startsWith("╭─ Ask")), rows.findIndex((r) => r.includes("❯ Project name")), rows.findIndex((r) => r.startsWith("╰─"))];
  const frame = (draft: string) => [
    rows[box]?.replace("2 of 4 answered", "0 of 2 answered"),
    rows[field]?.replace("Project name *", "Contact       ").replace(/  │$/u, "│ │"),
    rows[field + 1]?.replace(" my-app", draft).replace(/  │$/u, "█ │"),
    ...rows.slice(bottom),
  ].join("\n");
  const html = "<form><label>Contact<input name=\"first\"></label><label>Contact<input name=\"second\"></label></form>";
  await withPane("omp", frame(" first "), async (pane) => {
    const first = await card();
    expect(first.question).toBe("Contact");
    pane.screen = frame(" second");
    expect(await move(first.id, { custom_text: "new contact" })).toEqual(CHANGED);
    expect(pane.sent).toEqual([]);
  }, QUESTIONS, html);
});

test.each([
  { name: "number-100.txt", input: "7", changed: false, draw: (s: string) => s.replace("│   │ 30 ", "│   │ 7  ") },
  { name: "number-100.txt", input: "7", changed: true, draw: (s: string) => s.replace("│   │ 30 ", "│   │ 71 ") },
  { name: "textarea-100.txt", input: "line 1\nline 2", changed: false, draw: (s: string) => ompNotesDraft(s, ["line 1", "line 2"]) },
  { name: "textarea-100.txt", input: "line 1\nline 2", changed: true, draw: (s: string) => ompNotesDraft(s, ["line 1", "different"]) },
])("omp form: confirms the pasted draft only if it matches ($name, changed=$changed)", async ({ name, input, changed, draw }) => {
  const screen = ompForm(name);
  const html = name === "textarea-100.txt" ? ompNotesHtml : "<form><label>Session lifetime (days)<input type=\"number\" name=\"days\"></label></form>";
  await withPane("omp", screen, async (pane) => {
    const prompt = await card();
    pane.onSent = (key) => { if (key.startsWith("text:")) pane.screen = draw(screen); };
    const result = await move(prompt.id, { custom_text: input });
    expect({ status: result.status, sent: pane.sent }).toEqual({
      status: changed ? 409 : 200,
      sent: ["ctrl+k", "ctrl+u", `text:\u001b[200~${input}\u001b[201~`, ...(changed ? [] : ["enter"])],
    });
  }, QUESTIONS, html);
});

test.each([{ extra: false }, { extra: true }])("omp form: confirms only the requested checkboxes (extra tick=$extra)", async ({ extra }) => {
  await withPane("omp", ompForm("checkbox-100.txt"), async (pane) => {
    const prompt = await card();
    pane.onSent = (key) => {
      if (key === "down") pane.screen = pane.screen.replace("❯ ☐ Desktop", "  ☐ Desktop").replace("  ☐ Phone", "❯ ☐ Phone");
      if (key === "space" && pane.screen.includes("❯ ☑ Desktop")) pane.screen = pane.screen.replace("❯ ☑ Desktop", "❯ ☐ Desktop");
      else if (key === "space") {
        pane.screen = pane.screen.replace("❯ ☐ Phone", "❯ ☑ Phone");
        if (extra) pane.screen = pane.screen.replace("  ☐ Desktop", "  ☑ Desktop");
      }
    };
    const result = await move(prompt.id, { option_indices: [1] });
    expect({ status: result.status, sent: pane.sent }).toEqual({ status: extra ? 409 : 200, sent: ["space", "down", "space", ...(extra ? [] : ["enter"])] });
  }, QUESTIONS, ompTargetsHtml);
});

test.each([{ edge: "top" }, { edge: "bottom" }])("omp form: leaves checkboxes to the terminal when options are offscreen ($edge)", async ({ edge }) => {
  const screen = ompForm("checkbox-100.txt");
  const rows = screen.split("\n");
  const [top, desktop, bottom] = [rows.findIndex((r) => r.startsWith("╭─ Ask")), rows.findIndex((r) => r.includes("❯ ☑ Desktop")), rows.findIndex((r) => r.startsWith("╰─"))];
  const visible = edge === "top" ? rows.slice(desktop + 1, bottom) : rows.slice(top + 1, desktop + 1);
  const clipped = [...rows.slice(0, top + 1), ...visible.map((row) => row.replace("  ☐ Phone", "❯ ☐ Phone").replace(/  │$/u, "│ │")), ...rows.slice(bottom)].join("\n");
  await withPane("omp", screen, async (pane) => {
    const full = await card();
    expect(full.multi_select).toBe(true);
    pane.screen = clipped;
    expect(await currentCard()).toBeNull();
    expect((await move(full.id, { option_indices: [1] })).status).toBe(409);
    expect(pane.sent).toEqual([]);
  }, QUESTIONS, ompTargetsHtml);
});

describe("the answer route moves between questions, one key at a time, each seen", () => {
  const LONG_DEPLOY = "Which deployment should we choose for the production environment today to delete everything?";
  const OPEN_DEPLOY: OmpQuestions = [["Deploy", LONG_DEPLOY, ["Red", "Blue"]], ...QUESTIONS.slice(1)];
  const CUT_DEPLOY = omp(0, false, [["Deploy", "Which deployment │\n│ should we choose │\n│ for the production │\n│ environment today …", ["Red", "Blue"]], ...QUESTIONS.slice(1)])
    .replace("⏎ select · ", "⏎ select · ctrl+e expand · ");

  test.each(["question", "option"] as const)("omp: a call whose %s differs from the displayed question offers no moves", async (changed) => {
    await withPane("omp", omp(0), async (pane) => {
      pane.ompCall?.("ahead-of-screen", changed);
      const prompt = await card();
      expect(prompt.steps?.some((step) => step.can_navigate)).toBe(false);
      expect((await move(prompt.id, { step_next: true })).status).toBe(400);
      expect(pane.sent).toEqual([]);
    });
  });

  test("omp: Next, a forward step and Back send only tab keys without answering", async () => {
    await withPane("omp", omp(0), async (pane) => {
      follows(pane, omp, 4, "tab", "shift+tab");
      expect(await move((await card()).id, { step_next: true })).toEqual(OK);
      expect((await card()).question).toBe("Which size?");
      expect(await move((await card()).id, { step_index: 2 })).toEqual(OK);
      expect((await card()).question).toBe("Which shape?");
      expect(await move((await card()).id, { step_back: true })).toEqual(OK);
      expect((await card()).question).toBe("Which size?");
      expect(pane.sent).toEqual(["tab", "tab", "shift+tab"]);
    });
  });

  test("omp: the review draws no question of the call, so neither it nor a move onto it is offered", async () => {
    await withPane("omp", omp(2), async (pane) => {
      const last = await card();
      expect(last.steps?.at(-1)?.can_navigate).not.toBe(true);
      expect(last.can_step_next ?? false).toBe(false);
      expect((await move(last.id, { step_index: 3 })).status).toBe(400);
      pane.screen = omp(3);
      const review = await card();
      expect(review.steps?.some((step) => step.can_navigate) ?? false).toBe(false);
      expect(review.can_step_back ?? false).toBe(false);
      expect((await move(review.id, { step_back: true })).status).toBe(400);
      expect(pane.sent).toEqual([]);
    });
  });

  test("omp: a card read under one call answers no other call drawn the same", async () => {
    await withPane("omp", omp(0), async (pane) => {
      const stale = await card();
      pane.ompCall?.("asked-again");
      expect((await card()).id).not.toBe(stale.id);
      expect(await move(stale.id, { option_index: 0 })).toEqual(CHANGED);
      expect(await move(stale.id, { step_next: true })).toEqual(CHANGED);
      expect(pane.sent).toEqual([]);
    });
  });

  test("omp: a call the screen does not draw neither binds the card nor changes its id", async () => {
    await withPane("omp", omp(0), async (pane) => {
      pane.ompCall?.("ahead", "question");
      const first = await card();
      pane.ompCall?.("further-ahead", "question");
      const second = await card();
      expect(second.id).toBe(first.id);
      expect(second.steps?.some((step) => step.can_navigate) ?? false).toBe(false);
    });
  });

  test.each([["busy herdr", () => new Error("busy")], ["unreadable /proc", () => new ConversationUnavailable("no_session_path")]] as const)("omp: a session lookup that fails for a moment (%s) keeps the card's id, and its tap", async (_, failure) => {
    await withPane("omp", omp(0), async (pane) => {
      const bound = await card();
      const lookup = conversation.ompTranscriptPath as unknown as { mockRejectedValueOnce: (error: Error) => void };
      lookup.mockRejectedValueOnce(failure());
      expect((await card()).id).toBe(bound.id);
      // the read whose lookup failed authorizes no key
      lookup.mockRejectedValueOnce(failure());
      expect(await move(bound.id, { option_index: 0 })).toEqual(CHANGED);
      expect(pane.sent).toEqual([]);
      follows(pane, omp, 4, "tab", "shift+tab");
      expect(await move(bound.id, { step_next: true })).toEqual(OK);
      expect(pane.sent).toEqual(["tab"]);
    });
  });

  test("omp: a prompt watch's failing session lookups use up none of the card's, so an answer while the lookups fail still sends no key", async () => {
    await withPane("omp", omp(0), async (pane) => {
      const bound = await card();
      const lookup = conversation.ompTranscriptPath as unknown as { mockRejectedValueOnce: (error: Error) => void; mockRejectedValue: (error: Error) => void };
      const watch = watchReader();
      for (let read = 0; read < 3; read++) {
        lookup.mockRejectedValueOnce(new Error("busy"));
        await watch();
      }
      lookup.mockRejectedValue(new Error("busy"));
      expect(await move(bound.id, { option_index: 0 })).toEqual(CHANGED);
      expect(pane.sent).toEqual([]);
    });
  });

  describe("an omp 19 form", () => {
    interface LookupSpy { mockRejectedValue: (error: Error) => void; mockResolvedValue: (value: { path: string; blobs: null }) => void }
    const formScreen = ompForm("radio-100.txt");

    /** a pane showing the form, whose session holds its one open `{ html }` ask call */
    async function withForm(
      run: (pane: Pane, lookup: LookupSpy, path: string) => Promise<void>,
      { screen = formScreen, html = "<form></form>" } = {},
    ): Promise<void> {
      await withPane("omp", screen, async (pane) => {
        await withTempDir("question-steps-form-", async (root) => {
          const path = join(root, "session.jsonl");
          writeFileSync(path, JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "form-call", name: "ask", arguments: { html } }] } }) + "\n");
          const lookup = conversation.ompTranscriptPath as unknown as LookupSpy;
          lookup.mockResolvedValue({ path, blobs: null });
          await run(pane, lookup, path);
        });
      });
    }

    test.each([
      [
        "answers under its one open call",
        formScreen,
        "<form></form>",
        formScreen.replace("❯ ◉ SQLite", "  ◉ SQLite").replace("  ○ Redis", "❯ ○ Redis"),
        ompForm("checkbox-100.txt"),
      ],
      [
        "picks a radio option that scrolls into view while the cursor moves",
        ompForm("cut-46.txt", "19.1.1"),
        ompForm("cut.html", "19.1.1"),
        ompForm("cut-down-46.txt", "19.1.1"),
        "",
      ],
    ] as const)("%s", async (_, screen, html, afterDown, afterEnter) => {
      await withForm(async (pane) => {
        pane.onSent = (key) => {
          if (key === "down") pane.screen = afterDown;
          if (key === "enter") pane.screen = afterEnter;
        };
        expect(await move((await card()).id, { option_index: 1 })).toEqual(OK);
        expect(pane.sent).toEqual(["down", "enter"]);
      }, { screen, html });
    });

    test("an old clipped card cannot answer a different option after the session lookup recovers", async () => {
      const screen = ompForm("cut-top-46.txt", "19.1.1");
      await withForm(async (pane, lookup, path) => {
        lookup.mockRejectedValue(new Error("busy"));
        const clipped = await card();
        expect(clipped.options[2]?.label).toStartWith("South America");
        lookup.mockResolvedValue({ path, blobs: null });
        expect((await card()).options[2]?.label).toStartWith("Asia Pacific");
        expect(await move(clipped.id, { option_index: 2 })).toEqual(CHANGED);
        expect(pane.sent).toEqual([]);
      }, { screen: screen.replace("❯ ○ South America", "  ○ South America").replace("  ○ Asia Pacific", "❯ ○ Asia Pacific"), html: ompForm("cut-top.html", "19.1.1") });
    });

    test("an old card cannot answer a different form field drawn alike", async () => {
      const open = ["Region", "❯ ◉ North", "  ○ South", "  ○ Other: type your own"];
      const folded = ["✓ Region", "   ✓ North   South"];
      const screen = (first: boolean): string => [
        "╭─ Ask · 2 of 2 answered ─────────╮",
        ...(first ? [...open, "", ...folded] : [...folded, "", ...open]).concat(["", "  Submit"]).map((row) => `│ ${row.padEnd(30)} │`),
        "╰────────────────────────────────╯",
      ].join("\n");
      await withForm(async (pane) => {
        const first = await card();
        pane.screen = screen(false);
        expect(await move(first.id, { option_index: 0 })).toEqual(CHANGED);
        expect(pane.sent).toEqual([]);
      }, { screen: screen(true) });
    });

    test("a fixed option called Other is selected with arrows and Enter, not typed into", async () => {
      const screen = formScreen.replace("Other: type your own", "Other: archive      ");
      const html = '<form><label><input type="radio" name="store">SQLite: one file, no new service</label><label><input type="radio" name="store">Redis: shared across instances</label><label><input type="radio" name="store">Other: archive</label></form>';
      await withForm(async (pane) => {
        const shown = await card();
        expect(shown.options[2]?.label).toBe("Other: archive");
        expect(shown.custom_option_index).toBeNull();
        let downs = 0;
        pane.onSent = (key) => {
          if (key === "down") {
            downs += 1;
            pane.screen = screen.replace("❯ ◉ SQLite", "  ◉ SQLite")
              .replace(downs === 1 ? "  ○ Redis" : "  ○ Other", downs === 1 ? "❯ ○ Redis" : "❯ ○ Other");
          }
          if (key === "enter") pane.screen = "";
        };
        expect(await move(shown.id, { option_index: 2 })).toEqual(OK);
        expect(pane.sent).toEqual(["down", "down", "enter"]);
      }, { screen, html });
    });

    test.each(["before paste", "before Enter"] as const)("takes no more editor keys when another field takes focus %s", async (when) => {
      const number = ompForm("number-100.txt");
      const notes = ompForm("textarea-100.txt");
      const paste = "text:\u001b[200~7\u001b[201~";
      await withForm(async (pane) => {
        pane.onSent = (key) => {
          if (key === "ctrl+u") pane.screen = when === "before paste" ? notes : number.replace("│ 30", "│   ");
          if (key === paste) pane.screen = notes;
        };
        expect(await move((await card()).id, { custom_text: "7" })).toEqual(CHANGED);
        expect(pane.sent).toEqual(when === "before paste" ? ["ctrl+k", "ctrl+u"] : ["ctrl+k", "ctrl+u", paste]);
      }, { screen: number });
    });

    test("a pasted multiline draft can still be confirmed on its own textarea", async () => {
      const screen = ompForm("textarea-100.txt");
      const paste = "text:\u001b[200~line one\nline two\u001b[201~";
      await withForm(async (pane) => {
        pane.onSent = (key) => {
          if (key === paste) pane.screen = ompNotesDraft(screen, ["line one", "line two"]);
          if (key === "enter") pane.screen = "";
        };
        expect(await move((await card()).id, { custom_text: "line one\nline two" })).toEqual(OK);
        expect(pane.sent).toEqual(["ctrl+k", "ctrl+u", paste, "enter"]);
      }, { screen });
    });

    test.each([
      ["while the session lookups keep failing, with a cached lookup, after it is dropped, and with none", 6, (_pane: Pane, lookup: LookupSpy) => lookup.mockRejectedValue(new Error("busy"))],
      ["from a pane whose runtime names no session", 1, (_pane: Pane, lookup: LookupSpy) => lookup.mockRejectedValue(new ConversationNotStarted("no session"))],
      ["from a pane that reports no working directory", 1, (pane: Pane) => { pane.cwd = ""; }],
    ] as const)("takes no key %s", async (_, reads, breakSession) => {
      await withForm(async (pane, lookup) => {
        const shown = await card();
        breakSession(pane, lookup);
        for (let read = 0; read < reads; read++) {
          expect(await move(shown.id, { option_index: 1 }), `read ${read}`).toEqual(CHANGED);
          expect(pane.sent).toEqual([]);
        }
      });
    });
  });

  test.each(["answer", "move"] as const)("omp: a call that changes after the last read takes no key (%s)", async (kind) => {
    await withPane("omp", omp(0), async (pane) => {
      follows(pane, omp, 4, "tab", "shift+tab");
      const beforeKey = async (): Promise<void> => { pane.ompCall?.("asked-again"); };
      expect(await move((await card()).id, kind === "answer" ? { option_index: 0 } : { step_next: true }, { beforeKey })).toEqual(CHANGED);
      expect(pane.sent).toEqual([]);
    });
  });

  test("omp: a card read on one of two questions drawn alike answers and moves neither once the form is on the other", async () => {
    await withPane("omp", omp(0, false, ALIKE), async (pane) => {
      const first = await card();
      pane.screen = omp(1, false, ALIKE);
      expect((await card()).id).not.toBe(first.id);
      expect(await move(first.id, { option_index: 0 })).toEqual(CHANGED);
      expect(await move(first.id, { step_next: true })).toEqual(CHANGED);
      expect(pane.sent).toEqual([]);
    }, ALIKE);
  });

  test("omp: a question clipped to a prefix the open call shares binds nothing", async () => {
    const clipped = "Should the export button │\n│ wait for the running │\n│ export to finish before │\n│ it starts another …";
    const open: OmpQuestions = [["Export", "Should the export button wait for the running export to finish before it starts another one, or cancel it?", ["Red", "Blue"]], ...QUESTIONS.slice(1)];
    const screen = omp(0, false, [["Export", clipped, ["Red", "Blue"]], ...open.slice(1)]).replace("⏎ select · ", "⏎ select · ctrl+o expand · ");
    await withPane("omp", screen, async (pane) => {
      const prompt = await card();
      expect(prompt.steps?.some((step) => step.can_navigate) ?? false).toBe(false);
      expect((await move(prompt.id, { step_next: true })).status).toBe(400);
      expect(pane.sent).toEqual([]);
    }, open);
  });

  test.each([
    ["an answer's look before its key that never answers sends nothing", QUESTIONS, omp(0), { option_index: 0 } as const, [], () => ({ beforeKey: () => new Promise<void>(() => undefined) })],
    ["where the strip cannot say which of two questions drawn alike is shown, no key is sent", ALIKE, omp(0, false, ALIKE), { option_index: 0 } as const, [], (pane: Pane) => { pane.visible = omp(1, false, ALIKE).replace(ANSI_RE, ""); return {}; }],
    ["a screen that leaves the question while the look before Tab runs takes no Tab", QUESTIONS, omp(0), { step_next: true } as const, [], (pane: Pane) => ({ beforeKey: async () => { pane.screen = omp(3); } })],
    ["the other of two questions drawn alike, shown during the look before Enter, takes no Enter", ALIKE, omp(0, false, ALIKE), { option_index: 0 } as const, [], (pane: Pane) => ({ beforeKey: async () => { pane.screen = omp(1, false, ALIKE); } })],
    ["a question bound whole, then shown cut, moves nothing", OPEN_DEPLOY, omp(0, false, OPEN_DEPLOY), { step_next: true } as const, [], (pane: Pane) => { pane.screen = CUT_DEPLOY; return {}; }],
    ["a different strip after the first key stops the move", QUESTIONS, omp(0), { step_index: 2 } as const, ["tab"], (pane: Pane) => { pane.onSent = () => { pane.screen = omp(1).replace(" Shape ", " Changed "); }; return { answerDeadlineMs: 60_000 }; }],
    ["another call with identical headers stops after the first key", QUESTIONS, omp(0), { step_index: 2 } as const, ["tab"], (pane: Pane) => { pane.onSent = () => { pane.ompCall?.("reopened"); pane.screen = omp(1); }; return { answerDeadlineMs: 60_000 }; }],
  ])("omp: %s", async (_, questions, screen, action, expectedSent, setup) => {
    await withPane("omp", screen, async (pane) => {
      const first = await card();
      const opts = setup(pane);
      expect(await move(first.id, action, opts)).toEqual(CHANGED);
      expect(pane.sent).toEqual(expectedSent);
    }, questions);
  });

  describe("every key is sent only on a read, after the look before it, that still shows what the card asked", () => {
    test.each([["Next", { step_next: true }], ["an answer", { option_index: 0 }]] as const)("omp: the review, drawn while the read before %s is still being checked, takes no key", async (_, action) => {
      await withPane("omp", omp(0), async (pane) => {
        const first = await card();
        let looked = false;
        const beforeKey = async (): Promise<void> => { looked = true; };
        pane.onRpc = (method) => { if (looked && method === "pane.process_info") { looked = false; pane.screen = omp(3); } };
        expect(await move(first.id, action, { beforeKey })).toEqual(CHANGED);
        expect(pane.sent).toEqual([]);
      });
    });

    test("omp: a cut question is not given the open call's words when only a prefix matches", async () => {
      await withPane("omp", CUT_DEPLOY, async () => {
        expect((await card()).question).not.toBe(LONG_DEPLOY);
      }, OPEN_DEPLOY);
    });
  });

  test.each([
    ["the review", 3, 2, false],
    ["the card", 0, 1, true],
  ] as const)("omp: %s keeps its id whether or not the colours prove where the form stands", async (_, start, visible, canStepBefore) => {
    await withPane("omp", omp(start), async (pane) => {
      const proven = await card();
      if (canStepBefore) expect(proven.can_step_next).toBe(true);
      pane.visible = omp(visible);
      const unproven = await card();
      if (canStepBefore) expect(unproven.can_step_next ?? false).toBe(false);
      expect(unproven.id).toBe(proven.id);
    });
  });

  test("omp: a stale colored viewport never authorizes a move, leaving ordinary answers usable", async () => {
    await withPane("omp", omp(0), async (pane) => {
      pane.visible = omp(1);
      const prompt = await card();
      expect(prompt.steps?.some((step) => step.can_navigate)).not.toBe(true);
      expect((await move(prompt.id, { step_next: true })).status).toBe(400);
      expect(pane.sent).toEqual([]);
      expect(await move(prompt.id, { option_index: 0 })).toEqual(OK);
      expect(pane.sent).toEqual(["enter"]);
    });
  });

  test("omp: a clipped navigation hint still enriches the complete styled strip", async () => {
    const clipped = (at: number) => omp(at).replace("question · ⎋ cancel", "quest…");
    await withPane("omp", clipped(0), async (pane) => {
      follows(pane, clipped, 4, "tab", "shift+tab");
      const first = await card();
      expect(first.can_step_next).toBe(true);
      expect(await move(first.id, { step_next: true })).toEqual(OK);
      expect((await card()).steps?.findIndex((step) => step.current)).toBe(1);
      expect(pane.sent).toEqual(["tab"]);
    });
  });

  test.skipIf(process.platform !== "linux")("OmO: Next sends Tab, and the card that comes back is the next question, not answered", async () => {
    await withOmoPane(omo(0), async (pane) => {
      follows(pane, omo, 4, "tab", "shift+tab");
      expect(await move((await card()).id, { step_next: true, draft: { option_indices: [], custom_text: "" } })).toEqual(OK);
      expect(pane.sent).toEqual(["tab"]);
      const second = await card();
      expect(second).toMatchObject({ title: "Question 2 of 3", question: "Which size do you prefer?" });
      expect(second.steps?.map((step) => step.answered)).toEqual([false, false, false]);
    });
  });

  test.skipIf(process.platform !== "linux")("OmO: a tapped step two questions on sends Tab twice; Back on the review sends Shift+Tab", async () => {
    for (const [start, action, sent] of [[0, { step_index: 2 }, ["tab", "tab"]], [3, { step_back: true }, ["shift+tab"]]] as const) {
      await withOmoPane(omo(start), async (pane) => {
        follows(pane, omo, 4, "tab", "shift+tab", start);
        expect(await move((await card()).id, action)).toEqual(OK);
        expect(pane.sent).toEqual([...sent]);
        expect((await card()).question).toBe("Which shape do you prefer?");
      });
    }
  });

  test.skipIf(process.platform !== "linux")("OmO: a card a poll reads during a step answers the next tap", async () => {
    await withOmoPane(omo(0), async (pane) => {
      let at = 0;
      let poll: Promise<InteractivePrompt> | undefined;
      pane.onSent = (key) => {
        if (key === "tab") at += 1;
        pane.screen = omo(at);
        poll ??= card();
      };
      expect(await move((await card()).id, { step_next: true })).toEqual(OK);
      const polled = await poll!;
      expect(polled.question).toBe("Which size do you prefer?");
      expect(await move(polled.id, { step_next: true })).toEqual(OK);
      expect(pane.sent).toEqual(["tab", "tab"]);
    });
  });

  test.skipIf(process.platform !== "linux")("OmO: an answer whose look ends after the request's deadline still sends, as before", async () => {
    await withOmoPane(omo(0), async (pane) => {
      let looks = 0;
      const beforeKey = async (): Promise<void> => {
        looks += 1;
        setSystemTime(new Date(Date.now() + 120_000));
        try {
          await new Promise((resolve) => setImmediate(resolve));
        } finally { setSystemTime(); }
      };
      expect(await move((await card()).id, { option_index: 0 }, { beforeKey, answerDeadlineMs: 60_000 })).toEqual(OK);
      expect(pane.sent.length).toBeGreaterThan(0);
      expect(looks).toBeGreaterThan(0);
    });
  });

  test.skipIf(process.platform !== "linux")("OmO: a form that does not move stops after its first key", async () => {
    await withOmoPane(omo(0), async (pane) => {
      const first = await card();
      expect(await move(first.id, { step_index: 2 }, SHORT)).toEqual(CHANGED);
      expect(pane.sent).toEqual(["tab"]);
      expect((await card()).id).not.toBe(first.id);
      expect(await move(first.id, { step_index: 1 }, SHORT)).toEqual(CHANGED);
      expect(pane.sent).toEqual(["tab"]);
    });
  });

  test.skipIf(process.platform !== "linux")("OmO: a move's keys pass the answer's own guard, which may refuse the next one", async () => {
    await withOmoPane(omo(0), async (pane) => {
      follows(pane, omo, 4, "tab", "shift+tab");
      const looked: string[] = [];
      const beforeKey = async (paneId: string, agent: string): Promise<void> => {
        looked.push(`${paneId} ${agent}`);
        if (looked.length === 2) throw new KeyRefused();
      };
      expect(await move((await card()).id, { step_index: 2 }, { beforeKey })).toEqual(CHANGED);
      expect(looked).toEqual(["p_1 pi", "p_1 pi"]);
      expect(pane.sent).toEqual(["tab"]);
    });
  });

  test.skipIf(process.platform !== "linux")("OmO: a new call asked under the move gets no second key, its tabs alike", async () => {
    const CALL_ID = (JSON.parse(OMO_SESSION_CALL) as { message: { content: { id: string }[] } }).message.content[0]!.id;
    const changed = OMO_SESSION_CALL.replace('"label":"Square"', '"label":"Triangle"').replace(CALL_ID, `${CALL_ID}_again`);
    expect(changed).not.toBe(OMO_SESSION_CALL);
    await withOmoPane(omo(0), async (pane) => {
      let at = 0;
      pane.onSent = (key) => {
        if (key === "tab") at += 1;
        pane.screen = omo(at);
        if (at === 1) appendFileSync(pane.omo!.path, `${JSON.stringify({ type: "custom", customType: "ask-user:settlement", data: { requestId: CALL_ID } })}\n${changed}\n`);
      };
      expect(await move((await card()).id, { step_index: 2 })).toEqual(CHANGED);
      expect(pane.sent).toEqual(["tab"]);
    });
    await withOmoPane(omo(0), async (pane) => {
      const first = await card();
      pane.screen = omo(1);
      expect((await move(first.id, { step_index: 2 })).status).toBe(409);
      expect(pane.sent).toEqual([]);
    });
  });

  test.skipIf(process.platform !== "linux").each([
    ["a guard that outlasts the request's deadline sends no further key", () => {
      let looks = 0;
      return { ...SHORT, beforeKey: (): Promise<void> => ++looks === 2 ? new Promise<void>(() => undefined) : Promise.resolve() };
    }],
    ["a key whose reply never comes ends the move at the deadline", (pane: Pane) => {
      pane.onRpc = (method) => method === "pane.send_keys" ? 60_000 : undefined;
      return SHORT;
    }],
  ])("OmO: %s", async (_, setup) => {
    await withOmoPane(omo(0), async (pane) => {
      follows(pane, omo, 4, "tab", "shift+tab");
      const first = await card();
      expect(await move(first.id, { step_index: 2 }, setup(pane))).toEqual(CHANGED);
      expect(pane.sent).toEqual(["tab"]);
    });
  });

  test.skipIf(process.platform !== "linux")("OmO: an answer with the move, a step out of reach or the card's unsent edits send nothing", async () => {
    await withOmoPane(omo(0), async (pane) => {
      const first = await card();
      for (const action of [
        { step_next: true, option_index: 0 }, { step_back: true }, { step_next: true, step_back: true },
        { step_index: 0 }, { step_next: true, draft: { option_indices: [], custom_text: "green" } },
      ]) expect(await move(first.id, action)).toEqual(INVALID);
      expect(pane.sent).toEqual([]);
    });
  });

  test("Codex: Next sends → and Back sends ←, each seen on screen", async () => {
    await withPane("codex", codex(0), async (pane) => {
      let at = 0;
      pane.onSent = (key) => { at = key === "right" ? Math.min(1, at + 1) : key === "left" ? Math.max(0, at - 1) : at; pane.screen = codex(at); };
      expect(await move((await card()).id, { step_next: true })).toEqual(OK);
      expect((await card()).question).toBe("Which size do you choose?");
      expect(await move((await card()).id, { step_back: true })).toEqual(OK);
      expect(pane.sent).toEqual(["right", "left"]);
      expect((await card()).question).toBe("Which color do you choose?");
    });
  });

  test.each([
    ["Next sends Tab, and the card comes back on the next open question", HERMES, "Pick a size"],
    ["Next onto an open-ended question lands there, its steps kept", HERMES_OPEN, "Name a fruit"],
  ] as const)("Hermes: %s", async (_, questions, expectedQuestion) => {
    await withPane("hermes", hermes(0, [], questions), async (pane) => {
      follows(pane, (at) => hermes(at, [], questions), 3, "tab", "shift+tab");
      expect(await move((await card()).id, { step_next: true })).toEqual(OK);
      expect(pane.sent).toEqual(["tab"]);
      const next = await card();
      expect(next.question).toBe(expectedQuestion);
      expect(next.steps?.findIndex((step) => step.current)).toBe(1);
    });
  });

  test("Hermes: another batch with the same questions drawn after a Tab gets no second one", async () => {
    const OTHER: readonly (readonly [string, readonly string[]])[] = HERMES.map(([question], index) => [question, index === 1 ? ["Tiny", "Huge"] : ["Red", "Blue"]]);
    await withPane("hermes", hermes(0), async (pane) => {
      let at = 0;
      pane.onSent = (key) => { if (key === "tab") at += 1; pane.screen = hermes(at, [], OTHER); };
      expect((await move((await card()).id, { step_index: 2 })).status).toBe(400);
      expect(pane.sent).toEqual([]);
      expect(await move((await card()).id, { step_next: true })).toEqual(OK);
      expect(pane.sent).toEqual(["tab"]);
      expect((await card()).options.map((option) => option.label)).toEqual(["Tiny", "Huge"]);
    });
  });

  test("an answer whose first read outlasts the deadline sends nothing", async () => {
    await withPane("hermes", hermes(0), async (pane) => {
      const first = await card();
      pane.onRpc = (method) => method === "pane.read" ? 600 : undefined;
      expect(await move(first.id, { option_index: 1 }, SHORT)).toEqual(CHANGED);
      expect(pane.sent).toEqual([]);
    });
  });

  test("a card with no keys of its own to move by refuses Next", async () => {
    const one = `\n ask 1 question\n ▸ Pick a colour\n   ▸ 1. Red\n     2. Blue\n     3. Other (type your answer)\n 0/1 ${HERMES_HINT}\n`;
    await withPane("hermes", one, async (pane) => {
      expect(await move((await card()).id, { step_next: true, option_index: 0 })).toEqual(INVALID);
      expect(await move((await card()).id, { step_next: true })).toEqual(INVALID);
      expect(pane.sent).toEqual([]);
    });
  });

  test("agy: Next sends →, Back sends ←, and answers single, custom write-in, and multi-select questions", async () => {
    const agyFrame = (heading: string, rows: string[], writeIn: string | null, footer: string) =>
      `Question\n────────────────────────────────────────\n\n${heading}\n\n${rows.join("\n")}\n\n${writeIn !== null ? `  Your answer:\n  > ${writeIn}\n\nenter Submit · esc Back` : footer}\n`;
    const agySingle = (at: number, cursor = 0, answered = -1, writeIn: string | null = null): string => {
      const [heading, choices] = at === 0
        ? ["Question 1/2: Which test runner should we use?", ["(Recommended) Bun test", "Vitest"]] as const
        : ["Question 2/2: Which environment?", ["Staging", "Production"]] as const;
      const rows = [...choices, "Write-in..."].map((label, idx) => `${idx === cursor ? "▸ " : "  "}${idx + 1}. ${idx === answered ? "✓ " : ""}${label}`);
      const nav = ["↑/↓ Navigate", ...(at > 0 ? ["← Back"] : []), ...(at < 1 ? ["→ Next"] : []), cursor === choices.length ? "enter Write-in" : at === 1 ? "enter Submit All" : "enter Submit", "esc Skip"].join(" · ");
      return agyFrame(heading, rows, writeIn, nav);
    };

    const first = parseInteractivePrompt("agy", agySingle(0, 0, 1));
    expect(first).toMatchObject({
      agent: "agy", kind: "question", title: "Question 1 of 2", question: "Which test runner should we use?",
      options: [{ label: "(Recommended) Bun test", description: null }, { label: "Vitest", description: null }],
      multi_select: false, custom_option_index: 2, default_option_index: 1, can_step_next: true,
    });
    expect(first?.can_step_back ?? false).toBe(false);

    await withPane("agy", agySingle(0), async (pane) => {
      let [at, cursor] = [0, 0];
      let writeIn: string | null = null;
      const runWriteIn = (behavior: "ok" | "closes" | "prefilled" | "swallows") => {
        pane.sent.length = 0; at = 0; cursor = 0; writeIn = null; pane.screen = agySingle(0);
        pane.onSent = (key) => {
          if (key === "right") { at = 1; cursor = 0; writeIn = null; }
          else if (key === "left") { at = 0; cursor = 0; writeIn = null; }
          else if (key === "down") cursor += 1;
          else if (key === "up") cursor = Math.max(0, cursor - 1);
          else if (key === "enter" && cursor === 2 && writeIn === null) writeIn = behavior === "prefilled" ? "foo" : "";
          else if (key.startsWith("text:") && writeIn !== null) {
            if (behavior === "closes") writeIn = null;
            else if (behavior !== "swallows") writeIn += key.slice(5);
          } else if (key === "enter" && writeIn !== null) writeIn = null;
          pane.screen = agySingle(at, cursor, -1, writeIn);
        };
      };
      runWriteIn("ok");
      expect(await move((await card()).id, { step_next: true })).toEqual(OK);
      expect((await card()).question).toBe("Which environment?");
      expect(await move((await card()).id, { step_back: true })).toEqual(OK);
      expect(pane.sent).toEqual(["right", "left"]);

      pane.sent.length = 0;
      for (const bad of ["abc\rdef", "abc\u001bdef"]) expect(await move((await card()).id, { custom_text: bad })).toEqual(INVALID);
      expect(pane.sent).toEqual([]);

      expect(await move((await card()).id, { custom_text: "deno\ntest" })).toEqual(OK);
      expect(pane.sent).toEqual(["down", "down", "enter", "text:deno test", "enter"]);

      // Editor failure modes: closes before Enter, opens prefilled, or swallows typed text
      for (const [behavior, text, expectedSent] of [
        ["closes", "deno test", ["down", "down", "enter", "text:deno test"]],
        ["prefilled", "bar", ["down", "down", "enter"]],
        ["swallows", "bar", ["down", "down", "enter", "text:bar"]],
      ] as const) {
        runWriteIn(behavior);
        expect(await move((await card()).id, { custom_text: text })).toEqual(CHANGED);
        expect(pane.sent).toEqual([...expectedSent]);
      }
    });

    const agyMulti = (cursor: number, checked: number[], writeIn: string | null = null): string => {
      const choices = ["Desktop", "Mobile", "Web"];
      const rows = [
        ...choices.map((label, idx) => `${idx === cursor ? "▸ " : "  "}${idx + 1}. [${checked.includes(idx) ? "x" : " "}] ${label}`),
        `${cursor === choices.length ? "▸ " : "  "}4. Write-in...`,
      ];
      return agyFrame("Question 1/1: Which targets?", rows, writeIn, `↑/↓ Navigate · space Toggle · ${cursor === choices.length ? "enter Write-in" : "enter Submit"} · esc Skip`);
    };

    await withPane("agy", agyMulti(3, [0]), async (pane) => {
      let cursor = 3;
      const checked = new Set([0]);
      let writeIn: string | null = null;
      pane.onSent = (key) => {
        if (key === "down") cursor += 1;
        else if (key === "up") cursor = Math.max(0, cursor - 1);
        else if (key === "space") { if (!checked.delete(cursor)) checked.add(cursor); }
        else if (key === "enter" && cursor === 3 && writeIn === null) writeIn = "";
        else if (key.startsWith("text:") && writeIn !== null) writeIn += key.slice(5);
        else if (key === "enter" && writeIn !== null) writeIn = null;
        pane.screen = agyMulti(cursor, [...checked], writeIn);
      };
      const prompt = await card();
      expect(prompt).toMatchObject({ title: "Question", multi_select: true, checks_with_text: true, custom_option_index: 3, default_option_indices: [0] });
      expect(await move(prompt.id, { option_indices: [0, 2] })).toEqual(OK);
      expect(pane.sent).toEqual(["up", "space", "enter"]);

      pane.sent.length = 0; cursor = 3; checked.clear(); checked.add(0); writeIn = null; pane.screen = agyMulti(cursor, [...checked]);
      expect(await move((await card()).id, { option_indices: [0, 2], custom_text: "CLI" })).toEqual(OK);
      expect(pane.sent).toEqual(["up", "space", "down", "enter", "text:CLI", "enter"]);
    });

    await withPane("agy", agySingle(0, 2, -1, "").replace("1/2", "1/1"), async () => {
      expect(await currentCard()).toBeNull();
    });
  });
});
