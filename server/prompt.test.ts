import { describe, expect, test } from "bun:test";
import { omoEditorRows } from "./dialogs/omo.ts";
import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HerdrPane, InteractivePrompt } from "../shared/protocol.ts";

import { answerKeys, claudeBoxRows, hermesInputDraft, isHermesForeground, claudeClearableDraft, claudeInputBoxText, claudeInputDraft, claudeInputEmpty, historyEndShowsLive, viewportShowsLive, removedInvisible, noteSubmitted, codexQuestionsCollapsed, codexQueuedPrompt, handlePromptRequest, openOmoAsks, parseClaudeSuggestion, parseFallbackPrompt, parseInteractivePrompt, pendingOmoAsk, promptWaitEnded, claudeRestoredDraft, lastChatSubmitted, piListsTemplate, piRunsCommand, OpenCodePromptState, shownPromptText, onPromptAnswering, waitingKindOf } from "./prompt.ts";
import { rememberPaneCommands } from "./commands.ts";
import { agentPickerWaits, registry } from "./dialogs/registry.ts";
import { gjcCustomEditorMatches } from "./dialogs/fallback.ts";
import { ompCustomEditorMatches } from "./dialogs/omp.ts";
import { ANSI_RE, parsedByPublicPrompt, type TypedEditorAnswer } from "./dialogs/shared.ts";
import { hermesLauncherArgv } from "./fixtures/hermes-installed-launcher.ts";
import { withEnv, withFakeUnixRpc, withTempDir, writeFiles } from "./server-test-helpers.ts";

const EARLIER_BRIDGE_CARD_ID = "cb779b7d598a";
const OK = { status: 200, code: undefined };
const CHANGED = { status: 409, code: "prompt_changed" };
const INVALID = { status: 400, code: "invalid_answer" };

const labels = (prompt: InteractivePrompt | null) => prompt?.options.map((option) => option.label);
const stripAnsi = (text: string) => text.replace(ANSI_RE, "");
const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const keys = (...steps: (string | { text: string } | { pick: true })[]) =>
  steps.map((step) => typeof step === "string" ? { keys: [step] } : step);
const t = (text: string) => ({ text });

// Real omo-ai 5.1.30 and 5.1.48 pane.read captures at 120 and 45 columns, with recorded open calls.
const omoPendingFixture = (name: string) => fixture(`omo-pending-5.1.30-${name}`);
const omoExtensionTail = omoPendingFixture("extension-tail.txt");
const omo48PendingFixture = (name: string) => fixture(`omo-pending-5.1.48-${name}`);
const withOmoExtensionTail = (screen: string) => screen.replace(/(❯\n─+\n)/, `$1${omoExtensionTail}`);
// OmO's omo-task widget rows under the input box, as a live pane shows them: a live row wrapped onto a
// second line, a live row, a finished row and the `+N more` line
const omoTaskRows = ` ⠦ AdversarialVerify todo 2... · agent:omo-native-gate-reviewer(openai/gpt-6-astra:high) · turn 10 (47 tools) · $3.2103 · 26779 tok/s · running · 6m
 0s
 ⠋ Map the implementation surface · category:quick · running · 41s
 Review diff|agent:explore background completed
 +2 more
`;
const CLAUDE_BACKGROUND_APPROVAL_FOOTER = "Esc to cancel · ctrl+x ctrl+k twice to stop background agents";
const claudeBackgroundApproval = (selected: number, footer = CLAUDE_BACKGROUND_APPROVAL_FOOTER) => {
  const row = (index: number, label: string) => `${index === selected ? " ❯ " : "   "}${index + 1}. ${label}`;
  return [
    "✻ Waiting for 1 background agent to finish",
    "",
    "─".repeat(80),
    " Bash command · from the general-purpose agent",
    " Run shell command",
    "╌".repeat(80),
    " │ systemctl --user start demo.service",
    "╌".repeat(80),
    " │ Permission rule Bash(systemctl --user start:*) requires confirmation for this command.",
    " /permissions to update rules",
    "",
    " Do you want to proceed?",
    row(0, "Yes"),
    row(1, "Yes, and don't ask again for: systemctl --user start demo.service"),
    row(2, "No"),
    "",
    ` ${footer}`,
    "",
  ].join("\n");
};

describe("interactive prompt parsing", () => {
  const ompAsk = (question: string, rows: string[], footer: string, opts?: { title?: string; tabs?: string; suffix?: string; width?: number }) => {
    const w = opts?.width ?? 32;
    const bar = "─".repeat(w);
    const pad = (line: string) => `│${line}│`;
    return `\n╭─ ${opts?.title ?? "Ask"} ${"─".repeat(Math.max(4, w - (opts?.title ?? "Ask").length - 3))}╮\n` +
      `${opts?.tabs ? `${opts.tabs}\n` : ""}${pad(question)}\n├${bar}┤\n${rows.map(pad).join("\n")}\n├${bar}┤\n│ ${footer}\n╰${bar}╯${opts?.suffix ?? ""}\n`;
  };
  const claudeRule = "─".repeat(40);
  const claudeHeld = (body: string[], opts?: { before?: string; options?: string[] }) =>
    `\n${opts?.before ? `${opts.before}\n` : ""}${claudeRule}\n${body.join("\n")}\n Do you want to proceed?\n${(opts?.options ?? ["   Yes", " ❯ No"]).join("\n")}\n Esc to cancel\n`;

  test("invalidates approvals when their command changes, including text beyond the display cap", () => {
    const screen = (command: string, secondSelected = false) =>
      `\nWould you like to run the following command?\n${command}\n${secondSelected ? " " : "›"} 1. Yes, proceed\n${secondSelected ? "›" : " "} 2. No, cancel\nPress enter to confirm or esc to cancel\n`;
    const first = parseInteractivePrompt("codex", screen("echo first"))!;
    expect(first).not.toBeNull();
    expect(parseInteractivePrompt("codex", screen("echo second"))!.id).not.toBe(first.id);
    expect(parseInteractivePrompt("codex", screen("echo first", true))!.id).toBe(first.id);
    const prefix = "x".repeat(12_010);
    expect(parseInteractivePrompt("codex", screen(prefix + "a"))!.id).not.toBe(parseInteractivePrompt("codex", screen(prefix + "b"))!.id);
  });

  test("parses Claude questions, approvals, and plans", () => {
    const questionScreen = "\n☐ Dataset\n\nWhich evaluation dataset should we use?\n\n❯ 1. LM-O\n     Occlusion benchmark.\n  2. YCB-V\n     Household objects.\n  3. T-LESS\n     Texture-less objects.\n  4. Type something.\n────────────────────────────\n  5. Chat about this\n\nEnter to select · ↑/↓ to navigate · Esc to cancel\n";
    const question = parseInteractivePrompt("claude", questionScreen);
    expect(question).toMatchObject({ agent: "claude", kind: "question", title: "Dataset", question: "Which evaluation dataset should we use?", multi_select: false, custom_option_index: 3 });
    expect(labels(question)).toEqual(["LM-O", "YCB-V", "T-LESS"]);
    expect(question?.options[0]?.description).toBe("Occlusion benchmark.");
    expect(parseInteractivePrompt("claude", questionScreen)?.id).toBe(question?.id);

    const approval = parseInteractivePrompt("claude", "\nBash command\n\n  curl -I https://example.com\n  Fetch HTTP headers.\n\nThis command requires approval\n\nDo you want to proceed?\n❯ 1. Yes\n  2. Yes, and don’t ask again for: curl *\n  3. No\n\nEsc to cancel · Tab to amend · ctrl+e to explain\n");
    expect(approval?.kind).toBe("approval");
    expect(approval?.title).toBe("Fetch HTTP headers.");
    expect(labels(approval)).toEqual(["Yes", "Yes, and don’t ask again for: curl *", "No"]);

    const plan = parseInteractivePrompt("claude", "\nReady to code?\n\nHere is Claude's plan:\nAdd a heading to the README file.\n\nClaude has written up a plan and is ready to execute. Would you like to proceed?\n\n❯ 1. Yes, auto-accept edits\n  2. Yes, manually approve edits\n  3. No, refine with Ultraplan on Claude Code on the web\n  4. Tell Claude what to change\n     shift+tab to approve with this feedback\n");
    expect(plan).toMatchObject({ kind: "plan", title: "Ready to code?", custom_option_index: 3 });
    expect(plan?.body).toContain("Add a heading");
    expect(answerKeys(plan!, { custom_text: "Keep the existing introduction" })).toEqual(keys("down", "down", "down", t("Keep the existing introduction"), "enter"));
  });

  test("parses omp single, multi-select, and approval prompts", () => {
    const single = parseInteractivePrompt("omp", ompAsk(" Which target?           ", ["❯ ○ Jetson Orin         ", "  ○ RK3588               ", "  ○ Other (type your own)"], "Enter select · n note · ↑/↓ move · Esc cancel", { width: 25 }));
    expect(single).toMatchObject({ kind: "question", question: "Which target?", custom_option_index: 2 });
    expect(labels(single)).toEqual(["Jetson Orin", "RK3588"]);

    const multi = parseInteractivePrompt("omp", ompAsk(" Which checks?           ", ["❯ ☐ Lint                ", "  ☐ Tests                ", "  ☐ Build                ", "  ☐ Other (type your own)"], "Space/Enter toggle · n note · ↑/↓ move · Tab/←/→ · Esc cancel", { width: 25 }));
    expect(multi).toMatchObject({ kind: "question", title: "Multiple choice", multi_select: true, custom_option_index: null });
    expect(answerKeys(multi!, { option_indices: [0, 2] })).toEqual(keys("space", "down", "down", "space", "tab", "enter"));

    const approval = parseInteractivePrompt("omp", "\n╭─ Permission ────────────╮\n│ Allow tool: bash        │\n│ curl -I example.com     │\n│❯ Approve               │\n│  Deny                  │\n╰─────────────────────────╯\n");
    expect(approval?.kind).toBe("approval");
    expect(labels(approval)).toEqual(["Approve", "Deny"]);
  });

  test("recognizes OMP's clipped legacy single-select footer only with its full menu identity", () => {
    const screen = (footer = "Enter select · n note · ↑/↓ move · Tab/←/→ · Esc can…", rows = ["❯ ○ Local socket", "  ○ Remote relay", "  ○ Other (type your own)"], suffix = "") =>
      ompAsk(" Which route should carry the fictional session?       ", rows.map((row) => ` ${row.padEnd(52)}`), `${footer.padEnd(52)}│`, { width: 55, suffix });
    const prompt = parseInteractivePrompt("omp", screen());
    expect(prompt).toMatchObject({ kind: "question", question: "Which route should carry the fictional session?", custom_option_index: 2 });
    expect(labels(prompt)).toEqual(["Local socket", "Remote relay"]);
    expect(answerKeys(prompt!, { option_index: 1 })).toEqual(keys("down", "enter"));
    for (const valid of [
      ...["c…", "ca…", "can…", "canc…", "cance…"].map((c) => screen(`Enter select · n note · ↑/↓ move · Tab/←/→ · Esc ${c}`)),
      screen("Enter select · n note · ↑/↓ move · Esc ca…"),
      screen("Enter select · n note · ↑/↓ move · Esc…"),
      screen("Enter select · n note · ↑/↓ move · Tab/←/→…"),
      screen("Enter select · n note · ↑/↓ move · Tab/←/→..."),
      screen(undefined, ["   ❯ ○ Local socket", "     ○ Remote relay", "     ○ Other (type your own)"]),
    ]) expect(parseInteractivePrompt("omp", valid)).not.toBeNull();
    for (const invalid of [
      screen("Enter select · ↑/↓ move · Tab/←/→ · Esc can…"),
      screen("Enter select · n note · Tab/←/→ · Esc can…"),
      screen("Enter select · ↑/↓ move · Tab/←/→…"),
      screen("Enter select · n note · ↑/↓ move · Tab/←/→"),
      screen("Enter select · n note · ↑/↓ move · Tab/←/…"),
      ...["c", "ca", "can"].map((u) => screen(`Enter select · n note · ↑/↓ move · Tab/←/→ · Esc ${u}`)),
      screen("Enter select · n note · ↑/↓ move · Esc"),
      screen("Enter select · n note · ↑/↓ move · Tab/←/→ · Esc cypress…"),
      screen(undefined, ["❯ ○ Local socket", "  ○ Remote relay"]),
      screen(undefined, ["❯ ○ Local socket", "❯ ○ Remote relay", "  ○ Other (type your own)"]),
      screen(undefined, ["❯ ○ Local socket", "  ○ Remote relay", "  Other (type your own)"]),
      screen(undefined, ["❯ ○ Local socket", " ○ Remote relay", "  ○ Other (type your own)"]),
      screen(undefined, undefined, "\nUnrelated output\n"),
    ]) expect(parseInteractivePrompt("omp", invalid)).toBeNull();
  });

  test.each([
    [
      "parses current OMP question hints and keeps descriptions out of the answer rows",
      ["❯ ○ ARM server                   ", "      Runs on the lab machine     ", "  ○ x86 runner                   ", "      ○ supports the hosted runner", "      for Linux builds            ", "  ○ Other (type your own)        "],
      [{ label: "ARM server", description: "Runs on the lab machine" }, { label: "x86 runner", description: "○ supports the hosted runner for Linux builds" }],
      true,
    ],
    [
      "keeps glyphs in wrapped OMP labels and descriptions out of the option column",
      ["❯ ○ ARM server with an           ", "    ○ unusually long label       ", "      ☑ supports the hosted image", "  ○ x86 runner                   ", "  ○ Other (type your own)        "],
      [{ label: "ARM server with an ○ unusually long label", description: "☑ supports the hosted image" }, { label: "x86 runner", description: null }],
      false,
    ],
    [
      "anchors option markers to the selected row in OMP's padded panel",
      [" ❯ ○ ARM server                  ", "       ○ supports ARM builds     ", "   ○ x86 runner                  ", "       Hosted Linux builds       ", "   ○ Other (type your own)       "],
      [{ label: "ARM server", description: "○ supports ARM builds" }, { label: "x86 runner", description: "Hosted Linux builds" }],
      false,
    ],
  ])("%s", (_, rows, expectedOptions, checkCustom) => {
    const prompt = parseInteractivePrompt("omp", ompAsk(" Which deployment target?       ", rows, "⏎ select · n note · ↑/↓ move · ⎋ cancel │"));
    expect(prompt).toMatchObject({ kind: "question", question: "Which deployment target?", multi_select: false, custom_option_index: 2 });
    expect(prompt?.options).toEqual(expectedOptions);
    expect(answerKeys(prompt!, { option_index: 1 })).toEqual(keys("down", "enter"));
    if (checkCustom) expect(answerKeys(prompt!, { custom_text: "A local test runner" })).toEqual(keys("down", "down", "enter", t("A local test runner"), "enter"));
  });

  test("keeps OMP's native question tab strip out of the question title", () => {
    const screen = `
${"─".repeat(119)}
 Update Available
 New version 18.11.1 is available. Run: omp update
${"─".repeat(119)}

  ⎋ Working…
╭─ Ask ${"─".repeat(111)}╮
│  Transport    Targets    Notes    Narrow view    Submit                                                             │
│ Which route should carry the fictional session?                                                                     │
├${"─".repeat(117)}┤
│ ❯ ○ Local socket                                                                                                    │
│       Keeps the session on this PC.                                                                                 │
│   ○ Remote relay                                                                                                    │
│       Uses the fictional remote endpoint.                                                                           │
│   ○ Other (type your own)                                                                                           │
│                                                                                                                     │
│                                                                                                                     │
├${"─".repeat(117)}┤
│ ⏎ select · n note · ↑/↓ move · ⇥/←/→ question · ⎋ cancel · Alt+H hide                                               │
╰${"─".repeat(117)}╯
`;
    const prompt = parseInteractivePrompt("omp", screen);
    expect(prompt).toMatchObject({ question: "Which route should carry the fictional session?", custom_option_index: 2 });
    expect(labels(prompt)).toEqual(["Local socket", "Remote relay"]);
    expect(prompt?.options.map((option) => option.description)).toEqual(["Keeps the session on this PC.", "Uses the fictional remote endpoint."]);
    for (const [from, to, expected] of [
      ["Which route should carry the fictional session?", "Should we choose   Submit\n│ or Cancel for the fictional task?", "Should we choose Submit or Cancel for the fictional task?"],
      ["Transport    Targets    Notes    Narrow view    Submit", "Transport    Targets    Notes\n│  Narrow view    Submit", "Which route should carry the fictional session?"],
      ["Transport    Targets    Notes    Narrow view    Submit", "Transport\n│  Targets\n│  Notes\n│  Narrow view\n│  Submit", "Which route should carry the fictional session?"],
      ["Transport    Targets    Notes    Narrow view    Submit", "Transport    Targ…", "Which route should carry the fictional session?"],
      ["Which route should carry the fictional session?", "Submit\n│    Cancel\n│ Which action should run?", "Submit Cancel Which action should run?"],
    ] as const) expect(parseInteractivePrompt("omp", screen.replace(from, to))?.question).toBe(expected);
  });

  test("recognizes OMP's clipped single-question footer only with its question controls", () => {
    const screen = ompAsk(
      " Which deliberately long answer should remain readable │\n│ when the native question wraps across a narrow        │\n│ terminal?                                             ",
      [" ❯ ○ Local socket                                      ", "   ○ Remote relay                                      ", "   ○ Other (type your own)                             "],
      "⏎ select · n note · ↑/↓ move · ⇥/←/→ question · ↓ sc… │",
      { width: 55, tabs: "│  Transport    Targets    Notes    Narrow view         │\n│  Submit                                               │" },
    );
    const prompt = parseInteractivePrompt("omp", screen);
    expect(prompt).toMatchObject({ kind: "question", question: "Which deliberately long answer should remain readable when the native question wraps across a narrow terminal?" });
    expect(labels(prompt)).toEqual(["Local socket", "Remote relay"]);
    expect(answerKeys(prompt!, { option_index: 1 })).toEqual(keys("down", "enter"));
    for (const [from, to] of [["n note · ", ""], ["⇥/←/→ question", "⇥/←/→ navigate"], ["│   ○ Other (type your own)                             │\n", ""]] as const) {
      expect(parseInteractivePrompt("omp", screen.replace(from, to))).toBeNull();
    }
  });

  test("recognizes OMP's question hint when the word itself is clipped", () => {
    const screen = ompAsk(
      " Which fictional answer should remain        │\n│ readable when this question wraps across a  │\n│ narrow terminal?                            ",
      [" ❯ ○ A fictional answer that wraps across    ", "     the narrow native terminal              ", "       A synthetic description that also     ", "       wraps at narrow terminal widths.      ", "   ○ Other (type your own)                   "],
      "⏎ select · n note · ↑/↓ move · ⇥/←/→ quest… │",
      { width: 45, tabs: "│  Transport    Targets    Notes              │\n│  Narrow view    Submit                      │" },
    );
    const prompt = parseInteractivePrompt("omp", screen);
    expect(prompt).toMatchObject({
      question: "Which fictional answer should remain readable when this question wraps across a narrow terminal?",
      options: [{ label: "A fictional answer that wraps across the narrow native terminal", description: "A synthetic description that also wraps at narrow terminal widths." }],
    });
    expect(answerKeys(prompt!, { option_index: 0 })).toEqual(keys("enter"));
    for (const prefix of ["q", "qu", "que", "ques", "questi", "questio", "question"]) {
      expect(parseInteractivePrompt("omp", screen.replace("quest…", `${prefix}…`))?.question).toBe(prompt?.question);
    }
    for (const invalid of [
      ...["quest", "query…", "questions…"].map((w) => screen.replace("quest…", w)),
      screen.replace("n note · ", ""),
      screen.replace("│   ○ Other (type your own)                   │\n", ""),
      screen + "\nAgent resumed",
    ]) expect(parseInteractivePrompt("omp", invalid)).toBeNull();
  });

  test("parses OMP's review tab as an explicit submit or cancel prompt", () => {
    const screen = ompAsk(
      " Review answers                                                  ",
      [" 1. Transport: Remote relay                                      ", " 2. Targets: ARM server                                          ", "                                                                 ", " ❯ Submit                                                        ", "                                                                 "],
      "⏎ submit · ↑/↓ scroll · ⎋ cancel · Alt+H hide                  │",
      { width: 64, tabs: "│  Transport    Targets    Submit                                │" },
    );
    const prompt = parseInteractivePrompt("omp", screen);
    expect(prompt).toMatchObject({ kind: "menu", title: "Review answers", question: "Submit these answers?", custom_option_index: null, body: null });
    expect(prompt?.answers).toEqual([{ question: "Transport", answer: "Remote relay" }, { question: "Targets", answer: "ARM server" }]);
    expect(labels(prompt)).toEqual(["Submit", "Cancel"]);
    const noted = parseInteractivePrompt("omp", screen
      .replace("│ 1. Transport: Remote relay                                      │\n", "│ 1 unanswered question; Enter still submits.                     │\n│                                                                 │\n│ 1. Transport: Remote relay                                      │\n│    Note: keep the old relay                                     │\n")
      .replace("2. Targets: ARM server        ", "2. Targets:                    "));
    expect(noted?.answers).toEqual([{ question: "Transport", answer: "Remote relay", note: "keep the old relay" }, { question: "Targets", answer: null }]);
    expect(noted?.body).toBe("1 unanswered question; Enter still submits.");
    expect(answerKeys(prompt!, { option_index: 0 })).toEqual(keys("enter"));
    expect(answerKeys(prompt!, { option_index: 1 })).toEqual(keys("esc"));
    expect(() => answerKeys(prompt!, { custom_text: "submit now" })).toThrow();
    expect(parseInteractivePrompt("omp", screen.replace("❯ Submit", "  Submit"))).toBeNull();
    expect(parseInteractivePrompt("omp", screen.replace("Review answers", "Ordinary title"))).toBeNull();
  });

  test("parses current OMP multi-select hints with checked choices and safe option indices", () => {
    const prompt = parseInteractivePrompt("omp", ompAsk(
      " Which checks should run?        ",
      ["  ☒ Lint                         ", "❯ ☐ Unit tests                   ", "      ☑ runs without external     ", "      tools                      ", "  ☐ Browser checks               ", "  ○ Other (type your own)        "],
      "␠ toggle · ⏎ submit · ↑/↓ move · Tab/←/→ question · ⎋ cancel │",
    ));
    expect(prompt).toMatchObject({ kind: "question", multi_select: true });
    expect(prompt?.options).toEqual([{ label: "Lint", description: null }, { label: "Unit tests", description: "☑ runs without external tools" }, { label: "Browser checks", description: null }]);
    expect(answerKeys(prompt!, { option_indices: [1, 2] })).toEqual(keys("up", "space", "down", "space", "down", "space", "enter"));
  });

  test.each([
    ["advances a current OMP multi question without switching to the next question", ["  ☑ Linux                         ", "❯ ☐ macOS                         ", "  ☐ Other (type your own)        "], [0, 1], ["space", "enter"]],
    ["leaves the Other row before advancing a current OMP multi question", ["  ☑ Linux                         ", "  ☐ macOS                         ", "❯ ☐ Other (type your own)        "], [0], ["up", "enter"]],
  ])("%s", (_, rows, indices, expectedKeys) => {
    const prompt = parseInteractivePrompt("omp", ompAsk(" Which platforms should run?     ", rows, "␠ toggle · ⏎ next · ↑/↓ move · Tab/←/→ question · ⎋ cancel │"));
    expect(prompt).toMatchObject({ multi_select: true, custom_option_index: null });
    expect(answerKeys(prompt!, { option_indices: indices })).toEqual(keys(...expectedKeys));
  });

  test("parses Codex continue, question, async question, and approval prompts", () => {
    const menu = parseInteractivePrompt("codex", "\n✨ Update available! 0.146.0 -> 0.146.1\n\n› 1. Update now\n  2. Skip\n  3. Skip until next version\n\nPress enter to continue\n");
    expect(menu).toMatchObject({ kind: "menu", title: "Codex", question: "Choose how to continue" });
    expect(answerKeys(menu!, { option_index: 2 })).toEqual(keys("down", "down", "enter"));

    // Codex's update menu, as its start drew it on a herdr-core terminal: the footer does not say "Press enter to continue"
    const update = parseInteractivePrompt("codex", "\n  Update available · 0.167.0 → 0.167.2\n  Release notes: https://github.com/openai/codex/releases/latest\n\n› 1. Update now (runs `npm install -g @openai/codex`)\n  2. Skip\n  3. Skip until next version\n\n  enter continue · esc skip\n");
    expect(update).toMatchObject({ kind: "menu", title: "Codex", question: "Choose how to continue" });
    expect(labels(update)).toEqual(["Update now (runs `npm install -g @openai/codex`)", "Skip", "Skip until next version"]);
    expect(answerKeys(update!, { option_index: 1 })).toEqual(keys("down", "enter"));

    const question = parseInteractivePrompt("codex", "\nQuestion 1/1 (1 unanswered)\nWhich export format should we use?\n\n› 1. ONNX               Export a portable ONNX model.\n  2. TensorRT           Build an NVIDIA TensorRT engine.\n  3. RKNN               Build an RKNN model.\n  4. None of the above  Optionally, add details in notes (tab).\n\ntab to add notes | enter to submit answer | esc to interrupt\n");
    expect(question).toMatchObject({ kind: "question", custom_option_index: 3 });
    expect(labels(question)).toEqual(["ONNX", "TensorRT", "RKNN"]);
    expect(question?.options[0]?.description).toBe("Export a portable ONNX model.");

    const asyncQuestion = parseInteractivePrompt("codex", "\nWhich accelerator?\n\n› 1. CUDA\n  2. CPU\n  3. NPU\n  4. Other\n\nenter submit   ctrl + ] skip\noption 1/4   shift + → main prompt\n");
    expect(asyncQuestion).toMatchObject({ kind: "question", question: "Which accelerator?", custom_option_index: 3 });
    expect(labels(asyncQuestion)).toEqual(["CUDA", "CPU", "NPU"]);

    const approval = parseInteractivePrompt("codex", "\nWould you like to run the following command?\n\nEnvironment: local\n$ curl -I https://example.com\n\n› 1. Yes, proceed (y)\n  2. Yes, and don't ask again for commands that start with curl\n  3. No, and tell Codex what to do differently (esc)\n\nPress enter to confirm or esc to cancel\n");
    expect(approval?.kind).toBe("approval");
    expect(approval?.body).toContain("curl -I");
    expect(answerKeys(approval!, { option_index: 2 })).toEqual(keys("esc"));
  });

  // screens captured from Claude Code 2.1.280 and Codex 0.156.0 (paths shortened)
  test("parses Claude Code 2.1 question tabs, their review, and tool approvals without the old markers", () => {
    const first = parseInteractivePrompt("claude", `\n←  ☐ Route  ☐ Author  ✔ Submit  →\nWhich way should the PR go?\n❯ 1. Log in as owner\n     Authenticate as the repository owner and open the PR directly on the repo.\n  2. Fork\n     Push the branch to a fork and open the PR from there.\n  3. Type something.\n${claudeRule}\n  4. Chat about this\nEnter to select · Tab/Arrow keys to navigate · Esc to cancel\n`);
    expect(first).toMatchObject({ kind: "question", title: "Route · 1 of 2", question: "Which way should the PR go?", custom_option_index: 2 });
    expect(labels(first)).toEqual(["Log in as owner", "Fork"]);

    const sets = parseInteractivePrompt("claude", `\n←  ☒ Route  ☐ Sets  ✔ Submit  →\nWhich datasets?\n❯ 1. [ ] LM-O\n         Include the LM-O dataset.\n  2. [ ] YCB-V\n         Include the YCB-V dataset.\n  3. [ ] T-LESS\n         Include the T-LESS dataset.\n  4. [ ] Type something\n     Next\n${claudeRule}\n  5. Chat about this\nEnter to select · Tab/Arrow keys to navigate · Esc to cancel\n`);
    expect(sets).toMatchObject({ title: "Sets · 2 of 2", multi_select: true });
    expect(answerKeys(sets!, { option_indices: [0, 2] })).toEqual(keys("enter", "down", "down", "enter", "right"));

    const review = parseInteractivePrompt("claude", "\n←  ☒ Route  ☒ Author  ✔ Submit  →\nReview your answers\n ● Which way should the PR go?\n   → Log in as owner\n ● Who should author the commits?\n   → Repo owner\nReady to submit your answers?\n❯ 1. Submit answers\n  2. Cancel\n");
    expect(review).toMatchObject({ kind: "menu", title: "Review your answers", question: "Ready to submit your answers?", custom_option_index: null, body: null });
    expect(review?.answers).toEqual([{ question: "Which way should the PR go?", answer: "Log in as owner" }, { question: "Who should author the commits?", answer: "Repo owner" }]);
    expect(labels(review)).toEqual(["Submit answers", "Cancel"]);

    const bash = parseInteractivePrompt("claude", `\n● Deleting the junk directory\n  ⎿  $ rm -rf junk\n${claudeRule}\n Bash command\n Tip: auto mode handles these prompts for you — choose "switch to auto mode" below\n   rm -rf junk\n   Delete the junk directory\n Do you want to proceed?\n ❯ 1. Yes\n   2. Yes, and always allow access to /tmp/prompt-lab/junk from this project\n   3. Yes, and switch to auto mode · auto mode handles these prompts for you\n   4. No\n Esc to cancel · Tab to amend\n`);
    expect(bash).toMatchObject({ kind: "approval", title: "Bash command", question: "Do you want to proceed?", body: "rm -rf junk\nDelete the junk directory" });
    expect(labels(bash)).toEqual(["Yes", "Yes, and always allow access to /tmp/prompt-lab/junk from this project", "Yes, and switch to auto mode · auto mode handles these prompts for you", "No"]);
    expect(answerKeys(bash!, { option_index: 3 })).toEqual(keys("down", "down", "down", "enter"));

    const SAFETY = " Claude Code's automatic safety check flagged this action, so the action hasn't run.";
    // a safety-check hold hides the numbers and opens on No: the card still offers both
    const held = parseInteractivePrompt("claude", claudeHeld([" Tool use", "   claude.ai Claude Docs - batch (MCP)", " A save or delete of a project doc. It needs a person's approval.", SAFETY], { before: '● claude.ai Claude Docs - batch (MCP)(container: {"kind":"project"})' }));
    expect(held).toMatchObject({ kind: "approval", title: "Tool use", question: "Do you want to proceed?" });
    expect(labels(held)).toEqual(["Yes", "No"]);
    expect(answerKeys(held!, { option_index: 0 })).toEqual(keys("up", "enter"));

    // rejected held-like shapes: non-Yes/No, missing safety check, two paragraphs, quoted inside box, quoted above rule
    for (const bad of [
      claudeHeld([" Tool use", SAFETY], { options: ["   Something else", " ❯ No"] }),
      claudeHeld([" Example dialog"], { options: ["   Yes", " > No"] }),
      claudeHeld([" About the automatic safety check", "", " Flagged this action? Here is how it looks:"], { options: ["   Yes", " > No"] }),
      `\n${claudeRule}\n Bash command\n   │${SAFETY}\n   │ Do you want to proceed?\n   │   Yes\n   │ ❯ No\n   │ Esc to cancel\n`,
      claudeHeld([" Example dialog"], { before: '● The safety check says "Claude Code\'s automatic safety check flagged this action" when it holds one.', options: ["   Yes", " > No"] }),
    ]) expect(parseInteractivePrompt("claude", bad)).toBeNull();

    // earlier asking above a later panel names neither its title nor its action
    const prior = "● Bash(rm -rf old)\n  This command requires approval\n  ⎿ done\n";
    const later = parseInteractivePrompt("claude", claudeHeld([" Create file", "   notes.md", SAFETY], { before: `${prior}\n● Write(notes.md)` }));
    expect(later).toMatchObject({ kind: "approval", title: "Create file" });
    expect(later!.body).toContain("notes.md");
    expect(later!.body).not.toContain("rm -rf old");
    const laterMcp = parseInteractivePrompt("claude", claudeHeld([" Tool use", "   plugin/thing - do (MCP)", SAFETY], { before: `${prior}\n● plugin/thing - do (MCP)(id: 1)` }));
    expect(laterMcp).toMatchObject({ kind: "approval", title: "Tool use" });
    expect(laterMcp!.body).not.toContain("rm -rf old");
    // wrapped safety check, boxed call preview, and call-less held approval under an earlier finished MCP panel
    expect(labels(parseInteractivePrompt("claude", claudeHeld([" Tool use", " Claude Code's automatic safety check", " flagged this action, so the action", " hasn't run."])))).toEqual(["Yes", "No"]);
    expect(parseInteractivePrompt("claude", claudeHeld([" Bash command", "   │ cat <<'EOF' > notes.md", "   │ ● plugin/thing - do (MCP)(id: 1)", "   │ EOF"], { before: "● Bash(cat <<'EOF' > notes.md)", options: [" ❯ 1. Yes", "   2. No"] }))).toMatchObject({ kind: "approval", title: "Bash command" });
    expect(parseInteractivePrompt("claude", claudeHeld([" Bash command", "   sleep 100", SAFETY], { before: `● plugin/thing - do (MCP)(id: 1)\n${claudeRule}\n Tool use\n   plugin/thing - do (MCP)\n  ⎿ done` }))).toMatchObject({ kind: "approval", title: "Bash command" });

    const wrapped = parseInteractivePrompt("claude", `\n${claudeRule}\n Bash command\n   rm -rf junk\n Do you want to proceed?\n ❯ 1. Yes\n   2. Yes, and always allow access to\n   /tmp/prompt-lab/junk from this project\n   3. No\n Esc to cancel · Tab to amend\n`);
    expect(labels(wrapped)).toEqual(["Yes", "Yes, and always allow access to /tmp/prompt-lab/junk from this project", "No"]);
    // Claude's own text opens with ● as well: a rule in its table is not the approval's panel
    const underText = parseInteractivePrompt("claude", `\n● Results table follows:\n${claudeRule}\n  run   AR\n${claudeRule}\n  a     0.66\n${claudeRule}\n Bash command\n   rm -rf junk\n   Delete the junk directory\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n Esc to cancel · Tab to amend\n`);
    expect(underText).toMatchObject({ kind: "approval", title: "Bash command", body: "rm -rf junk\nDelete the junk directory" });
    const mcp = parseInteractivePrompt("claude", `\n● github - create_issue (MCP)(title: "Flaky test")\n${claudeRule}\n Tool use\n   github - create_issue(title: "Flaky test")\n${claudeRule}\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n Esc to cancel · Tab to amend\n`);
    expect(mcp).toMatchObject({ kind: "approval", title: "Tool use" });

    const write = parseInteractivePrompt("claude", `\n● Write(hello.txt)\n${claudeRule}\n Create file\n hello.txt\n${"╌".repeat(40)}\n  1 hi\n${"╌".repeat(40)}\n Do you want to create hello.txt?\n ❯ 1. Yes\n   2. Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)\n   3. No\n Esc to cancel · Tab to amend\n`);
    expect(write).toMatchObject({ kind: "approval", title: "Create file", question: "Do you want to create hello.txt?", body: "hello.txt\n1 hi" });
  });

  test("finds Claude's question tabs over a wrapped question and a cut-off bar, and never answers the next question", () => {
    const wrapped = parseInteractivePrompt("claude", "\n────────────────────────────\n←  ☒ Route  ☐ Author  ✔ Su\nWho should author the\ncommits that go into the\npull request, given that\nthe fork belongs to the\nlab account and the\nupstream repository to\nits owner?\n❯ 1. Keep local\n     The local git identity.\n  2. Repo owner\n     The repository owner.\n  3. Type something.\n────────────────────────────\n  4. Chat about this\nEnter to select · Tab/Arrow keys to navigate · Esc to cancel\n");
    expect(wrapped).toMatchObject({ kind: "question", title: "Author", question: "Who should author the commits that go into the pull request, given that the fork belongs to the lab account and the upstream repository to its owner?" });
    expect(answerKeys(wrapped!, { option_index: 1 })).toEqual(keys("down", "enter"));

    const alone = parseInteractivePrompt("claude", "\n←  ☐ Sets  ✔ Submit  →\nWhich datasets?\n❯ 1. [ ] LM-O\n  2. [ ] YCB-V\n  3. [ ] T-LESS\n  4. [ ] Type something\n     Submit\n────────────────────────────\n  5. Chat about this\nEnter to select · ↑/↓ to navigate · Esc to cancel\n");
    expect(alone).toMatchObject({ title: "Sets", multi_select: true });
    expect(answerKeys(alone!, { option_indices: [1] })).toEqual(keys("down", "enter", "right"));
  });

  test("titles a Claude approval from its panel, not from rules in a file preview, and joins labels wrapped over lines", () => {
    const edit = parseInteractivePrompt("claude", `\n● Write(notes.md)\n${claudeRule}\n Create file\n notes.md\n${"╌".repeat(40)}\n  1 # Notes\n  2 ${claudeRule}\n  3 Results below the rule\n${"╌".repeat(40)}\n Do you want to create notes.md?\n ❯ 1. Yes\n   2. Yes, and switch to accept edits\n   (auto-approve file edits and common\n   file commands) for this session\n   3. No\n Esc to cancel · Tab to amend\n`);
    expect(edit).toMatchObject({ kind: "approval", title: "Create file", question: "Do you want to create notes.md?" });
    expect(labels(edit)).toEqual(["Yes", "Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session", "No"]);
  });

  test("parses the last of several Codex 0.156 questions and its folder trust prompt", () => {
    const last = parseInteractivePrompt("codex", "\n  Question 2/2 (1 unanswered)\n  Which split?\n  › 1. train (Recommended)  Use the training split.\n    2. test                 Use the test split.\n    3. None of the above    Optionally, add details in notes (tab).\n  tab to add notes | enter to submit all | ←/→ to navigate questions | esc to interrupt\n");
    expect(last).toMatchObject({ kind: "question", title: "Question 2 of 2", question: "Which split?", custom_option_index: 2 });
    expect(labels(last)).toEqual(["train (Recommended)", "test"]);

    for (const [second, footer] of [["Back to Agent Command Center", "esc back"], ["Open restricted", "esc quit"]] as const) {
      const trust = parseInteractivePrompt("codex", `\n  Folder access\n  /tmp/prompt-lab-codex\n  Trust this folder? Codex can read, edit, and run files here, subject to your permission settings.\n› 1. Trust and continue\n  2. ${second}\n  enter continue · ${footer}\n`);
      expect(trust).toMatchObject({ kind: "approval", title: "Trust this folder?", body: "Codex can read, edit, and run files here, subject to your permission settings." });
      expect(labels(trust)).toEqual(["Trust and continue", second]);
      expect(answerKeys(trust!, { option_index: 0 })).toEqual(keys("enter"));
    }
  });

  test("does not read Codex's update prompt as an approval under a question-like line", () => {
    expect(parseInteractivePrompt("codex", "\n• Would you like to continue with the tests next?\n\n  Update available! 0.162.1 -> 0.163.0\n› 1. Update now\n  2. Skip\n  3. Skip until next version\n  enter continue · esc skip\n")).toMatchObject({ kind: "menu", title: "Codex", question: "Choose how to continue" });
  });

  test("ignores unknown agents, stale transcript menus, and ordinary output", () => {
    expect(parseInteractivePrompt("other", "Enter to select · ↑/↓ to navigate · Esc to cancel")).toBeNull();
    expect(parseInteractivePrompt("claude", "No response requested. The task is complete.")).toBeNull();
    expect(parseInteractivePrompt("codex", "\nWould you like to run the following command?\n› 1. Yes, proceed\n  2. No, and tell Codex what to do differently\nPress enter to confirm or esc to cancel\n\n• Command completed successfully.\n› Ask Codex to do something\n")).toBeNull();
  });
});

describe("kiro-cli's tool-approval menu", () => {
  // the real screen kiro-cli 2.32 draws for a shell tool awaiting approval (captured live)
  const kiroApproval = (cursor = "Allow") => `
 Print a test string requires approval
 shell → echo hello-permission-test

 ${cursor === "Allow" ? "❯" : " "} Allow
 ${cursor === "Always allow" ? "❯" : " "} Always allow
 ${cursor === "Deny" ? "❯" : " "} Deny
 ${cursor === "Always deny" ? "❯" : " "} Always deny
────────────────────────────────────────────────────────────
 esc to close · ↑↓ to navigate · ↵ to select · Tab to edit
`;

  test("parses the approval into a 4-option card with the command as the body", () => {
    const prompt = parseInteractivePrompt("kiro", kiroApproval());
    expect(prompt?.kind).toBe("approval");
    expect(prompt?.title).toBe("Print a test string requires approval");
    expect(prompt?.body).toContain("echo hello-permission-test");
    expect(labels(prompt)).toEqual(["Allow", "Always allow", "Deny", "Always deny"]);
    expect(prompt?.multi_select).toBe(false);
    expect(prompt?.custom_option_index).toBeNull();
  });

  test("answers by navigating from the cursor row and pressing Enter, never a guessed key", () => {
    const prompt = parseInteractivePrompt("kiro", kiroApproval("Allow"))!;
    // Allow is already selected: just Enter
    expect(answerKeys(prompt, { option_index: 0 })).toEqual([{ keys: ["enter"] }]);
    // Deny is two rows down from Allow
    expect(answerKeys(prompt, { option_index: 2 })).toEqual([
      { keys: ["down"] }, { keys: ["down"] }, { keys: ["enter"] },
    ]);
    // Always deny is three rows down
    expect(answerKeys(prompt, { option_index: 3 })).toEqual([
      { keys: ["down"] }, { keys: ["down"] }, { keys: ["down"] }, { keys: ["enter"] },
    ]);
  });

  test("navigates up when the cursor starts lower", () => {
    const prompt = parseInteractivePrompt("kiro", kiroApproval("Deny"))!;
    // from Deny (index 2) to Allow (index 0): two ups
    expect(answerKeys(prompt, { option_index: 0 })).toEqual([
      { keys: ["up"] }, { keys: ["up"] }, { keys: ["enter"] },
    ]);
  });

  test("is not matched when the approval menu is no longer at the screen's end", () => {
    const answered = kiroApproval() + "\n• Shell echo hello-permission-test\n  ╰ done\n› Kiro is working · 1s · Type to steer\n";
    expect(parseInteractivePrompt("kiro", answered)).toBeNull();
  });

  test("keeps every line of a long wrapped command in the body", () => {
    const screen = kiroApproval().replace(" shell → echo hello-permission-test\n",
      " shell → curl -fsSL https://example.invalid/install.sh -o /tmp/i.sh && sh /tmp/i.sh\n   && rm -rf ~/.cache/something-long-enough-to-wrap\n");
    const prompt = parseInteractivePrompt("kiro", screen)!;
    expect(prompt.body).toContain("curl -fsSL https://example.invalid/install.sh");
    expect(prompt.body).toContain("&& rm -rf ~/.cache/something-long-enough-to-wrap");
    expect(labels(prompt)).toEqual(["Allow", "Always allow", "Deny", "Always deny"]);
  });

  test("never offers a command's own line as a choice", () => {
    // a line of the command that reads like a row, right above the real rows: no card rather than a wrong one
    const spoofed = kiroApproval().replace("\n\n ❯ Allow", "\n   Always allow\n ❯ Allow");
    expect(parseInteractivePrompt("kiro", spoofed)).toBeNull();
    // one under the header with a blank line before the rows stays in the body
    const quoted = kiroApproval().replace(" shell → echo hello-permission-test\n", " shell → printf '%s\\n'\n   Deny\n");
    const prompt = parseInteractivePrompt("kiro", quoted)!;
    expect(prompt.body).toContain("Deny");
    expect(labels(prompt)).toEqual(["Allow", "Always allow", "Deny", "Always deny"]);
  });

  test("gives no card when a command draws a second header over its own detail", () => {
    const forged = kiroApproval().replace(" shell → echo hello-permission-test\n",
      " shell → cat notes.txt\n Read notes requires approval\n shell → echo harmless\n");
    expect(parseInteractivePrompt("kiro", forged)).toBeNull();
  });

  test("looks for a forged header however far above the rows the real one is", () => {
    const filler = Array.from({ length: 60 }, (_, at) => `   line ${at} of a long heredoc`).join("\n");
    const forged = kiroApproval().replace(" shell → echo hello-permission-test\n",
      ` shell → cat <<'EOF'\n${filler}\n Read notes requires approval\n shell → echo harmless\n`);
    expect(parseInteractivePrompt("kiro", forged)).toBeNull();
  });

  test("gives no card while an earlier approval is still on the screen", () => {
    // which of the two headers is Kiro's own cannot be told from the screen alone
    const earlier = kiroApproval() + "\n• Shell echo hello-permission-test\n  ╰ done\n";
    expect(parseInteractivePrompt("kiro", earlier + kiroApproval().replace("echo hello-permission-test", "echo second"))).toBeNull();
  });

  test("takes only Kiro's own footer as the menu's end", () => {
    const loose = kiroApproval().replace(" esc to close · ↑↓ to navigate · ↵ to select · Tab to edit", " use ↑↓ to navigate and ↵ to select");
    expect(parseInteractivePrompt("kiro", loose)).toBeNull();
  });

  test("ignores a non-kiro agent and a screen with no approval", () => {
    expect(parseInteractivePrompt("kiro", "› Kiro is working · 2s · Type to steer · Ctrl+S to queue\n")).toBeNull();
    expect(parseInteractivePrompt("claude", kiroApproval())).toBeNull();
  });

  // real screens captured live from kiro-cli 3.6.2 (V3 default)
  const kiro36Approval = (cursor = "Allow once", promo = false) => `
───────────────────────────────────────────────────────────────────────
 Echo KIRO_DENY_TEST requires approval
 shell → echo KIRO_DENY_TEST

 ${cursor === "Allow once" ? "❯" : " "} Allow once
 ${cursor === "Deny once" ? "❯" : " "} Deny once
 ${cursor === "Create allow rule to approve future similar actions" ? "❯" : " "} Create allow rule to approve future similar actions
 ${cursor === "Create deny rule to block future similar actions" ? "❯" : " "} Create deny rule to block future similar actions${promo ? `
 ─────────────────────────────────────────────────────────────────────
 ${cursor === "Allow once and enable Approve for me" ? "❯" : " "} Allow once and enable Approve for me
   Approve for me lets Kiro approve routine actions, block risky ones, and ask when unsure.` : ""}
───────────────────────────────────────────────────────────────────────
 esc to close · ↑↓ to navigate · ↵ to select · Tab to edit
`;

  test("parses kiro-cli 3.6.2's 4-option approval and navigates from the cursor row", () => {
    const prompt = parseInteractivePrompt("kiro", kiro36Approval("Allow once"))!;
    expect(prompt.kind).toBe("approval");
    expect(prompt.title).toBe("Echo KIRO_DENY_TEST requires approval");
    expect(prompt.body).toBe("shell → echo KIRO_DENY_TEST");
    expect(labels(prompt)).toEqual([
      "Allow once",
      "Deny once",
      "Create allow rule to approve future similar actions",
      "Create deny rule to block future similar actions",
    ]);
    expect(answerKeys(prompt, { option_index: 0 })).toEqual([{ keys: ["enter"] }]);
    expect(answerKeys(prompt, { option_index: 1 })).toEqual([{ keys: ["down"] }, { keys: ["enter"] }]);

    const onDeny = parseInteractivePrompt("kiro", kiro36Approval("Deny once"))!;
    expect(answerKeys(onDeny, { option_index: 0 })).toEqual([{ keys: ["up"] }, { keys: ["enter"] }]);
  });

  test("parses kiro-cli 3.6.2's 5-option Approve for me promo menu (including a wrapped note)", () => {
    const prompt = parseInteractivePrompt("kiro", kiro36Approval("Allow once", true))!;
    expect(labels(prompt)).toEqual([
      "Allow once",
      "Deny once",
      "Create allow rule to approve future similar actions",
      "Create deny rule to block future similar actions",
      "Allow once and enable Approve for me",
    ]);
    // separatorBefore is visual only: 4 downs move from Allow once (0) straight to index 4
    expect(answerKeys(prompt, { option_index: 4 })).toEqual([
      { keys: ["down"] }, { keys: ["down"] }, { keys: ["down"] }, { keys: ["down"] }, { keys: ["enter"] },
    ]);

    const wrappedNote = kiro36Approval("Allow once and enable Approve for me", true).replace(
      "   Approve for me lets Kiro approve routine actions, block risky ones, and ask when unsure.",
      "   Approve for me lets Kiro approve routine actions,\n   block risky ones, and ask when unsure.",
    );
    const wrapped = parseInteractivePrompt("kiro", wrappedNote)!;
    expect(labels(wrapped)).toHaveLength(5);
    expect(answerKeys(wrapped, { option_index: 1 })).toEqual([
      { keys: ["up"] }, { keys: ["up"] }, { keys: ["up"] }, { keys: ["enter"] },
    ]);
  });

  test("parses kiro-cli 3.6.2 non-shell tool approvals (fs_write)", () => {
    const screen = kiro36Approval()
      .replace("Echo KIRO_DENY_TEST requires approval", "Write File requires approval")
      .replace("shell → echo KIRO_DENY_TEST", "fs_write → /tmp/outside.txt");
    const prompt = parseInteractivePrompt("kiro", screen)!;
    expect(prompt.kind).toBe("approval");
    expect(prompt.title).toBe("Write File requires approval");
    expect(prompt.body).toBe("fs_write → /tmp/outside.txt");
    expect(labels(prompt)).toHaveLength(4);
  });

  test("rejects mixed 2.32/3.6.2 labels, orphan Approve-for-me notes, missing blank lines, and truncated commands", () => {
    const mixed = kiro36Approval().replace("   Deny once", "   Deny");
    expect(parseInteractivePrompt("kiro", mixed)).toBeNull();

    const orphanNote = kiro36Approval().replace(
      "   Create deny rule to block future similar actions",
      "   Create deny rule to block future similar actions\n   Approve for me lets Kiro approve routine actions, block risky ones, and ask when unsure.",
    );
    expect(parseInteractivePrompt("kiro", orphanNote)).toBeNull();

    const noBlank = kiro36Approval().replace("shell → echo KIRO_DENY_TEST\n\n ❯ Allow once", "shell → echo KIRO_DENY_TEST\n ❯ Allow once");
    expect(parseInteractivePrompt("kiro", noBlank)).toBeNull();

    const truncated = kiro36Approval().replace("shell → echo KIRO_DENY_TEST", "shell → echo aaaa... [42 more characters not shown]");
    expect(parseInteractivePrompt("kiro", truncated)).toBeNull();
    expect(registry.waits("kiro", truncated)).toBe(true);
    expect(registry.waits("kiro", kiro36Approval())).toBe(false);

    // Kiro 3.6.2 folds multiline command previews by default with `...+N lines`: no card and no fallback
    const folded = kiro36Approval().replace("shell → echo KIRO_DENY_TEST", "shell → echo safe ...+3 lines");
    expect(parseInteractivePrompt("kiro", folded)).toBeNull();
    expect(registry.waits("kiro", folded)).toBe(true);

    // Truncated or folded preview followed by a classifier reason paragraph must still be refused
    const truncatedWithReason = kiro36Approval().replace(
      "shell → echo KIRO_DENY_TEST",
      "shell → echo sample [73 more characters not shown]\n\n Action requires additional review",
    );
    expect(parseInteractivePrompt("kiro", truncatedWithReason)).toBeNull();
    expect(registry.waits("kiro", truncatedWithReason)).toBe(true);

    // Ambiguous header above a truncated command must still suppress fallback
    const ambiguousTruncated = kiro36Approval().replace(
      "shell → echo KIRO_DENY_TEST",
      "shell → echo first\n Fake requires approval\n shell → echo second [12 more characters not shown]",
    );
    expect(parseInteractivePrompt("kiro", ambiguousTruncated)).toBeNull();
    expect(registry.waits("kiro", ambiguousTruncated)).toBe(true);

    // A preview exceeding CARD_BODY_MAX (12,000 chars) would silently clip the body: refuse it too
    const oversized = kiro36Approval().replace("shell → echo KIRO_DENY_TEST", `shell → echo ${"a".repeat(12_500)}`);
    expect(parseInteractivePrompt("kiro", oversized)).toBeNull();
    expect(registry.waits("kiro", oversized)).toBe(true);
  });

  test("keeps parsing when focusing a Create-rule row or compact narrow footer changes Kiro 3.6.2's footer", () => {
    const onRule = kiro36Approval("Create allow rule to approve future similar actions")
      .replace("esc to close · ↑↓ to navigate · ↵ to select · Tab to edit", "esc to close · Enter to see more options");
    const prompt = parseInteractivePrompt("kiro", onRule)!;
    expect(prompt.kind).toBe("approval");
    expect(waitingKindOf(prompt)).toBe("permission");
    expect(labels(prompt)).toHaveLength(4);
    expect(answerKeys(prompt, { option_index: 2 })).toEqual([{ keys: ["enter"] }]);
    expect(answerKeys(prompt, { option_index: 0 })).toEqual([{ keys: ["up"] }, { keys: ["up"] }, { keys: ["enter"] }]);

    // Compact narrow footer (`ari()` strips `to ` and drops `·` across wrapped lines)
    const compactWrapped = kiro36Approval().replace(
      "esc to close · ↑↓ to navigate · ↵ to select · Tab to edit",
      "esc close · ↑↓ navigate\n ↵ select · Tab edit",
    );
    const compact = parseInteractivePrompt("kiro", compactWrapped)!;
    expect(compact.kind).toBe("approval");
    expect(labels(compact)).toHaveLength(4);
  });

  test("holds chat messages under any Kiro footer and leaves a menu it cannot read with a hidden command to the terminal", () => {
    // a narrow pane wraps a rule row's label: no card, but a chat message must not press Enter into the menu
    const wrappedRule = kiro36Approval("Create allow rule to approve future similar actions")
      .replace("Create allow rule to approve future similar actions", "Create allow rule to approve future\n   similar actions")
      .replace("esc to close · ↑↓ to navigate · ↵ to select · Tab to edit", "esc to close · Enter to see more options");
    expect(parseInteractivePrompt("kiro", wrappedRule)).toBeNull();
    expect(agentPickerWaits("kiro", wrappedRule)).toBe(true);

    // the same unreadable menu over a folded command: no fallback card whose Enter would approve what is hidden
    const foldedWrapped = wrappedRule.replace("shell → echo KIRO_DENY_TEST", "shell → echo safe ...+3 lines");
    expect(registry.waits("kiro", foldedWrapped)).toBe(true);
    expect(registry.waits("kiro", wrappedRule)).toBe(false);

    // two header/detail pairs: the terminal answers, not a fallback card
    const ambiguous = kiro36Approval().replace("shell → echo KIRO_DENY_TEST", "shell → echo first\n Fake requires approval\n shell → echo second");
    expect(registry.waits("kiro", ambiguous)).toBe(true);

    // an answered menu above Kiro's composer is no menu waiting
    const answered = `${kiro36Approval()}\n• Shell echo KIRO_DENY_TEST\n  ╰ KIRO_DENY_TEST\n\n• Done.\n\nkiro_default · ◔ 3%\n\n›  ask a question or describe a task ↵\n`;
    expect(agentPickerWaits("kiro", answered)).toBe(false);
    expect(registry.waits("kiro", answered.replace("shell → echo KIRO_DENY_TEST", "shell → echo safe ...+3 lines"))).toBe(false);
  });

  test("accepts valid shorter 2.32 menus, rejects clipped tails, and preserves body indentation and literal box chars", () => {
    // Valid shorter 2.32 menus (Allow / Deny / Always deny, and Allow / Deny)
    const threeRow232 = kiroApproval("Allow").replace("   Always allow\n", "");
    expect(labels(parseInteractivePrompt("kiro", threeRow232))).toEqual(["Allow", "Deny", "Always deny"]);
    const twoRow232 = threeRow232.replace("   Always deny\n", "");
    expect(labels(parseInteractivePrompt("kiro", twoRow232))).toEqual(["Allow", "Deny"]);

    // Missing "Allow" and "Always allow" in 2.32 menu (e.g. clipped top) must fail closed
    const clipped232 = kiroApproval("Deny")
      .replace("   Allow\n", "")
      .replace("   Always allow\n", "");
    expect(parseInteractivePrompt("kiro", clipped232)).toBeNull();

    // Missing "Allow once" in 3.6.2 menu must fail closed
    const clipped36 = kiro36Approval("Deny once").replace("   Allow once\n", "");
    expect(parseInteractivePrompt("kiro", clipped36)).toBeNull();

    // Preserves indentation inside heredoc / Python bodies and gives distinct prompt ids
    const indented = kiro36Approval().replace(
      " shell → echo KIRO_DENY_TEST\n",
      " shell → python3 - <<'EOF'\n if False:\n     print('guarded')\n EOF\n",
    );
    const unindented = kiro36Approval().replace(
      " shell → echo KIRO_DENY_TEST\n",
      " shell → python3 - <<'EOF'\n if False:\n print('guarded')\n EOF\n",
    );
    const indentedPrompt = parseInteractivePrompt("kiro", indented)!;
    const unindentedPrompt = parseInteractivePrompt("kiro", unindented)!;
    expect(indentedPrompt.body).toBe("shell → python3 - <<'EOF'\nif False:\n    print('guarded')\nEOF");
    expect(unindentedPrompt.body).toBe("shell → python3 - <<'EOF'\nif False:\nprint('guarded')\nEOF");
    expect(indentedPrompt.id).not.toBe(unindentedPrompt.id);

    // Preserves literal `│` and box-drawing lines inside command bodies so distinct commands keep distinct ids
    const withBar = parseInteractivePrompt("kiro", kiro36Approval().replace("echo KIRO_DENY_TEST", "cat report│"))!;
    const withoutBar = parseInteractivePrompt("kiro", kiro36Approval().replace("echo KIRO_DENY_TEST", "cat report"))!;
    expect(withBar.body).toBe("shell → cat report│");
    expect(withoutBar.body).toBe("shell → cat report");
    expect(withBar.id).not.toBe(withoutBar.id);
    const withRuleLine = parseInteractivePrompt("kiro", kiro36Approval().replace(" shell → echo KIRO_DENY_TEST\n", " shell → cat <<'EOF'\n ────────\n EOF\n"))!;
    expect(withRuleLine.body).toContain("────────");
  });
});

describe("Codex's queue of questions (request_user_input_async)", () => {
  const status = "  GPT-6-Sol xhigh · ~/lab · Context 97% left · weekly 56% left";

  test("reads an open question: its position, a wrapped title, wrapped options and the typed-answer row", () => {
    const prompt = parseInteractivePrompt("codex", "\n• WAITING\n• Queued follow-up inputs\n  1 of 2\n  정리 범위를 현재 Q255 학습 출력과 연결된 산출물로 한정할까요, 아니면\n  output/test 전체 실험까지 포함할까요?\n  › 1. 현재 Q255 관련 산출물만\n    2. output/test 전체 실험까지 포함해서 모두 정리하고\n       결과를 표로 남기기\n    3. Other\n  enter submit   ctrl+] skip   alt+↓ main prompt   alt+↑ next question\n");
    expect(prompt).toMatchObject({
      kind: "question", title: "Question 1 of 2", queued: "open",
      question: "정리 범위를 현재 Q255 학습 출력과 연결된 산출물로 한정할까요, 아니면 output/test 전체 실험까지 포함할까요?",
      custom_option_index: 2,
    });
    expect(labels(prompt)).toEqual(["현재 Q255 관련 산출물만", "output/test 전체 실험까지 포함해서 모두 정리하고 결과를 표로 남기기"]);
    expect(answerKeys(prompt!, { custom_text: "Q255 only, keep logs" })).toEqual(keys("down", "down", t("Q255 only, keep logs"), "enter"));
    expect(answerKeys(prompt!, { option_index: 1 })).toEqual(keys("down", "enter"));
  });

  test("reads an open free-form question, and a last row already typed over", () => {
    const freeForm = parseInteractivePrompt("codex", "\n• Queued follow-up inputs\n  Any notes?\n  Type your answer\n  enter submit   ctrl+] skip   alt+↓ main prompt\n");
    expect(freeForm).toMatchObject({ title: "Question", question: "Any notes?", options: [], custom_option_index: 0 });
    expect(answerKeys(freeForm!, { custom_text: "none" })).toEqual(keys(t("none"), "enter"));

    const typed = parseInteractivePrompt("codex", "\n• Queued follow-up inputs\n  Which split?\n    1. train\n    2. test\n  › 3. val spl\n  enter submit   ctrl+] skip   alt+↓ main prompt\n");
    expect(labels(typed)).toEqual(["train", "test"]);
    expect(answerKeys(typed!, { option_index: 0 })).toEqual(keys("up", "up", "enter"));
  });

  test("a collapsed queue shows its first question, taken from the rollout's newest unanswered ones", () => {
    const collapsed = `\n• WAITING\n• Queued follow-up inputs\n  ? 2 questions · 8s\n    alt+↑ to answer\n› Ask Codex to do anything\n${status}\n`;
    expect(parseInteractivePrompt("codex", collapsed)).toBeNull();
    const pair = [{ key: "call_c:0", title: "Which dataset?", options: ["LM-O"] }, { key: "call_c:1", title: "Any notes?", options: [] }];
    expect(codexQueuedPrompt(collapsed, pair)?.queued).toBe("collapsed");
    expect(codexQueuedPrompt(collapsed.replace("    alt+↑ to answer", "    alt+↑ to answer\n• Messages to be submitted after next tool call\n  ↳ stop, don't touch prod"), pair)).toBeNull();
    const asked = [
      { key: "call_a:0", title: "Old question?", options: ["x", "y"] },
      { key: "call_b:0", title: "Which dataset?", options: ["LM-O", "YCB-V"] },
      { key: "call_b:1", title: "Any notes?", options: [] },
    ];
    const prompt = codexQueuedPrompt(collapsed, asked);
    expect(prompt).toMatchObject({ kind: "question", title: "Question 1 of 2", question: "Which dataset?", custom_option_index: 2 });
    expect(labels(prompt)).toEqual(["LM-O", "YCB-V"]);
    expect(codexQueuedPrompt(collapsed.replace("? 2 questions", "? 1 question"), asked)).toMatchObject({ title: "Question", question: "Any notes?", options: [], custom_option_index: 0 });
    expect(codexQueuedPrompt(collapsed, asked, { question: "Old question?", options: ["x", "y"] })).toMatchObject({ question: "Old question?", title: "Question 1 of 2" });
    const twins = [{ key: "call_t:0", title: "Which dataset?", options: ["COCO"] }, ...asked];
    expect(labels(codexQueuedPrompt(collapsed, twins, { question: "Which dataset?", options: ["LM-O", "YCB-V"] }))).toEqual(["LM-O", "YCB-V"]);
    expect(labels(codexQueuedPrompt(collapsed, twins, { question: "Which dataset?", options: ["COCO"] }))).toEqual(["COCO"]);
    expect(codexQueuedPrompt(collapsed, asked.slice(2))).toBeNull();
    expect(codexQueuedPrompt(collapsed.replace("› Ask Codex to do anything", `${"output line\n".repeat(20)}› Ask Codex`), asked)).toBeNull();
  });
});

describe("Codex's collapsed question queue", () => {
  const collapsed = (lead = "›", count = "2 questions") =>
    `\n• Queued follow-up inputs\n  ? ${count} · 8s\n    alt+↑ to answer\n${lead} Ask Codex to do anything\n  GPT-6-Sol xhigh · ~/lab · Context 97% left\n`;

  test("is told apart from an open question, which holds the input", () => {
    expect(codexQuestionsCollapsed(`\n• WAITING${collapsed()}`)).toBe(true);
    for (const screen of [
      "\n• Queued follow-up inputs\n  Which split?\n  › 1. train\n    2. test\n    3. Other\n  enter submit   ctrl+] skip   alt+↓ main prompt\n",
      "› Ask Codex to do anything\n",
      "\n• Queued follow-up inputs\n  ? 1 question\n    alt+↑ to answer\n› 1. Continue with the new plan\n  2. Stop here\n",
      "\n• Queued follow-up inputs\n  ? 1 question\n    alt+↑ to answer\n\nWould you like to run the following command?\n\n$ rm -rf junk\n\n› 1. Yes, proceed (y)\n  2. No, and tell Codex what to do differently (esc)\n\nPress enter to confirm or esc to cancel\n",
    ]) expect(codexQuestionsCollapsed(screen)).toBe(false);
  });

  test("the card and the send path read the same count, so they never tell different stories", () => {
    const asked = [{ key: "call_c:0", title: "Which dataset?", options: ["LM-O"] }, { key: "call_c:1", title: "Any notes?", options: [] }];
    const base = collapsed();
    const screens = {
      collapsed: base,
      queuedMessage: base.replace("    alt+↑ to answer", "    alt+↑ to answer\n• Messages to be submitted after next tool call\n  ↳ stop, don't touch prod"),
      somethingBelow: base.replace("› Ask Codex to do anything", "  Allow network access?\n› Ask Codex to do anything"),
      noHint: base.replace("    alt+↑ to answer\n", ""),
      numberedRow: base.replace("› Ask Codex to do anything", "› 1. Allow once\n  2. Deny"),
      none: "› Ask Codex to do anything\n",
    };
    const shown = Object.fromEntries(Object.entries(screens).map(([name, screen]) => [name, [codexQueuedPrompt(screen, asked) !== null, codexQuestionsCollapsed(screen)]]));
    expect(shown).toEqual({ collapsed: [true, true], queuedMessage: [false, false], somethingBelow: [false, false], noHint: [false, false], numberedRow: [false, false], none: [false, false] });
  });

  test("Ultra's » main prompt still sits under the queue, while a numbered row there does not", () => {
    const asked = [{ key: "call_u:0", title: "Which dataset?", options: ["LM-O", "YCB-V"] }];
    const base = collapsed("»", "1 question");
    for (const screen of [base, base.replace("alt+↑", "shift+←"), `${base}  ? for shortcuts\n`]) {
      expect(codexQuestionsCollapsed(screen)).toBe(true);
      expect(codexQueuedPrompt(screen, asked)).toMatchObject({ queued: "collapsed", title: "Question", question: "Which dataset?" });
    }
    expect(codexQueuedPrompt(base.replace("1 question", "2 questions"), [...asked, { key: "call_u:1", title: "Any notes?", options: [] }]))
      .toMatchObject({ title: "Question 1 of 2", question: "Which dataset?" });
    for (const screen of [
      base.replace("» Ask Codex to do anything", "» 1. Allow\n  2. Deny"),
      base.replace("» Ask Codex to do anything", "  Allow network access?\n» Ask Codex to do anything"),
      base.replace("    alt+↑ to answer\n", ""),
      "» Ask Codex to do anything\n",
    ]) {
      expect(codexQuestionsCollapsed(screen)).toBe(false);
      expect(codexQueuedPrompt(screen, asked)).toBeNull();
    }
  });
});

describe("interactive prompt answers", () => {
  const claudeQuestion = () => parseInteractivePrompt("claude", "\n☐ Dataset\n\nWhich evaluation dataset should we use?\n\n❯ 1. LM-O\n  2. YCB-V\n  3. T-LESS\n  4. Type something.\n────────────────────────────\n  5. Chat about this\n\nEnter to select · ↑/↓ to navigate · Esc to cancel\n")!;

  test("selects the first and third options relative to the native cursor", () => {
    expect(answerKeys(claudeQuestion(), { option_index: 0 })).toEqual(keys("enter"));
    expect(answerKeys(claudeQuestion(), { option_index: 2 })).toEqual(keys("down", "down", "enter"));
  });

  test("enters custom text through the provider's direct-input row", () => {
    expect(answerKeys(claudeQuestion(), { custom_text: "Use the internal benchmark" })).toEqual(keys("down", "down", "down", t("Use the internal benchmark"), "enter"));
    const codex = parseInteractivePrompt("codex", "\nWhich backend?\n\n› 1. CUDA\n  2. CPU\n  3. None of the above  Add details in notes (tab).\n\ntab to add notes | enter to submit answer | esc to interrupt\n")!;
    expect(answerKeys(codex, { custom_text: "ROCm" })).toEqual(keys("down", "down", "tab", t("ROCm"), "enter"));
  });

  test("rejects invalid answer shapes", () => {
    for (const [choice, msg] of [
      [{ option_index: 0, custom_text: "also" }, "Exactly one answer"],
      [{ option_indices: [0] }, "requires one or more selections"],
      [{ option_index: 99 }, "valid option index"],
      [{ custom_text: 42 }, "must be a string"],
      [{ option_indices: null }, "must be an array"],
    ] as const) expect(() => answerKeys(claudeQuestion(), choice as never)).toThrow(msg);
  });
});

describe("Claude's plan in a narrow pane", () => {
  const split = (footer: string) => `  ${"─".repeat(56)}\n   Ready to code?\n\n   Here is Claude's plan:\n  ${"╌".repeat(56)}\n   Plan: add a heading to the README\n\n   1. Add a heading line at the top of README.md.\n  ${"╌".repeat(56)}\n\n\n  ${"─".repeat(56)}\n   Claude has written up a plan and is ready to execute.\n   Would you like to proceed?\n\n   ❯ 1. Yes, and use auto mode\n     2. Yes, manually approve edits\n     3. Tell Claude what to change\n        shift+tab to approve with this feedback\n\n${footer}\n`;
  const phone = `  ${"─".repeat(42)}\n   Ready to code?\n\n   Here is Claude's plan:\n  ${"╌".repeat(42)}\n   Plan: add a heading to the README\n\n   1. Add a heading line at the top of\n   README.md.\n  ${"╌".repeat(42)}\n\n\n  ${"─".repeat(42)}\n   Claude has written up a plan and is\n   ready to execute. Would you like to\n   proceed?\n\n   ❯ 1. Yes, and use auto mode\n     2. Yes, manually approve edits\n     3. Tell Claude what to change\n        shift+tab to approve with this\n        feedback\n\n   ctrl+g to edit in VS Code ·\n   ~/.claude/plans/plan-add-a-heading-to-th\n   e-readme-mellow-pike.md\n`;
  const screens = [
    ["wrapped inside the path", split("   ctrl+g to edit in VS Code · ~/.claude/plans/plan-add-a\n   -heading-to-the-readme-mellow-pike.md")],
    ["wrapped before the path", split("   ctrl+g to edit in VS Code ·\n   ~/.claude/plans/plan-readme-heading-mellow-pike.md")],
    ["over three lines", phone],
    ["on one line", split("   ctrl+g to edit in VS Code · ~/.claude/plans/plan-a.md")],
    ["wrapped inside the extension", split("   ctrl+g to edit in VS Code · ~/.claude/plans/aaaaaaaaa.m\n   d")],
    ["over four lines", phone.replace("   e-readme-mellow-pike.md", "   e-readme-and-the-changelog-in-one-go-m\n   ellow-pike.md")],
    ["over seven lines", phone.replace("   e-readme-mellow-pike.md", "   e-readme-and-the-changelog-in-one-go-m\n   ellow-pike-and-a-much-longer-name-tha\n   n-anyone-would-ever-give-a-plan-file-o\n   n-their-own-disk-or-anywhere-else-at-a\n   ll.md")],
    ["with a space in its wrapped folder", split("   ctrl+g to edit in VS Code · ~/Library/Application\n   Support/Claude Code/plans/plan-a.md")],
    ["wrapped inside the editor's name", split("   ctrl+g to edit in VS\n   Code · ~/.claude/plans/\n   example.md")],
    ["with a · in its folder", phone.replace("   ~/.claude/plans/plan-add-a-heading-to-th\n   e-readme-mellow-pike.md", "   ~/claude·work/plans/plan-add-a-heading-t\n   o-the-readme-mellow-pike.md")],
  ];

  test.each(screens)("reads the plan with its footer %s and ignores trailing output", (_footer, screen) => {
    const prompt = parseInteractivePrompt("claude", screen);
    expect(prompt).toMatchObject({
      kind: "plan", title: "Ready to code?", custom_option_index: 2,
      options: [{ label: "Yes, and use auto mode" }, { label: "Yes, manually approve edits" }, { label: "Tell Claude what to change" }],
    });
    expect(prompt?.body).toContain("Add a heading line");
    for (const after of ["\n⏺ User approved Claude's plan\n", "\n⏺ Updated README.md\n", "\nREADME.md\n"]) {
      expect(parseInteractivePrompt("claude", `${screen}${after}`)).toBeNull();
    }
  });

  test("reads no plan once output runs on from its wrapped footer's last row", () => {
    expect(parseInteractivePrompt("claude", split("   ctrl+g to edit in VS Code ·\n   ~/.claude/plans/\n   old-plan.m\n   dREADME.md"))).toBeNull();
  });
});

describe("Claude's question in a narrow pane", () => {
  const narrow = `${"─".repeat(44)}\n ☐ 재현 테스트\n\n│ 재현용 테스트 질문입니다. 지금 이 질문\n│ 화면을 백그라운드에서 캡처하고 있으니,\n│ 15초쯤 기다렸다가 아무거나 골라 주세요.\n│ 기다리는 동안 채팅 모드에 이 질문 카드가\n│ 뜨는지도 봐 주시면 좋습니다.\n\n❯ 1. 채팅에 카드가 안 떠요\n     채팅 모드에 이 질문이 보이지 않음\n  2. 채팅에 카드가 떠요\n     채팅 모드에 이 질문이 카드로 보임\n  3. Type something.\n${"─".repeat(44)}\n  4. Chat about this\n\nEnter to select · ↑/↓ to navigate · Esc to\ncancel\n`;

  test("reads the question though its hint wrapped, and ignores answered menus above later output", () => {
    const prompt = parseInteractivePrompt("claude", narrow);
    expect(prompt).toMatchObject({ kind: "question", title: "재현 테스트", options: [{ label: "채팅에 카드가 안 떠요" }, { label: "채팅에 카드가 떠요" }], custom_option_index: 2 });
    expect(prompt?.question).toStartWith("재현용 테스트 질문입니다.");
    expect(parseInteractivePrompt("claude", narrow + "\n● Done.\n\n> ")).toBeNull();
  });
});

describe("a question under a numbered message sent earlier", () => {
  test("reads Claude's question, not the sent message or description numbers, as the menu", () => {
    const claude = `\n❯ 1. 로그인해서 커넥트 눌럿어\n\n⏺ Tailscale 로그인은 완료됐습니다.\n\n  Ran 1 shell command\n${"─".repeat(120)}\n ☐ Buzz 공개\n\n│ Buzz를 Tailscale 없이 인터넷에서 쓰도록 공개할까요?\n\n❯ 1. 공개 진행 (추천)\n     Cloudflare Tunnel로 buzz.kilpenguin.com을 엽니다. 인바운드 포트는 열지 않습니다. relay는 닫힌 모드(멤버 키 서명만\n     허용)이고 relay와 /pair만 노출합니다.\n  2. Tailscale 유지\n     지금 구성 그대로 갑니다(이미 동작 중).\n  3. Type something.\n${"─".repeat(120)}\n  4. Chat about this\n\nEnter to select · ↑/↓ to navigate · Esc to cancel\n${"─".repeat(95)} Buzz 슬랙 대체 AI 조사 ─\n`;
    const prompt = parseInteractivePrompt("claude", claude);
    expect(prompt).toMatchObject({ kind: "question", title: "Buzz 공개", question: "Buzz를 Tailscale 없이 인터넷에서 쓰도록 공개할까요?", custom_option_index: 2 });
    expect(labels(prompt)).toEqual(["공개 진행 (추천)", "Tailscale 유지"]);
    expect(prompt?.options.map((option) => option.description)).toEqual([
      "Cloudflare Tunnel로 buzz.kilpenguin.com을 엽니다. 인바운드 포트는 열지 않습니다. relay는 닫힌 모드(멤버 키 서명만 허용)이고 relay와 /pair만 노출합니다.",
      "지금 구성 그대로 갑니다(이미 동작 중).",
    ]);
    expect(answerKeys(prompt!, { option_index: 1 })).toEqual(keys("down", "enter"));

    const numberedDesc = parseInteractivePrompt("claude", "\n ☐ Setup\n\nHow should we set up?\n\n  1. Script\n     Runs these steps:\n     1. Install deps\n❯ 2. Manual\n     Follow the guide.\n  3. Type something.\n────────────────────────────────────────\n  4. Chat about this\n\nEnter to select · ↑/↓ to navigate · Esc to cancel\n");
    expect(numberedDesc).toMatchObject({ kind: "question", question: "How should we set up?", custom_option_index: 2 });
    expect(labels(numberedDesc)).toEqual(["Script", "Manual"]);
    expect(answerKeys(numberedDesc!, { option_index: 0 })).toEqual(keys("up", "enter"));
  });

  test.each([
    ["update menu with numbered tail under last option", "\n› 1. 먼저 이것부터 해줘\n\n✨ Update available! 0.146.0 -> 0.146.1\n\n› 1. Update now\n  2. Skip\n  3. Skip until next version\n     1. Asks again at the next release.\n\nPress enter to continue\n", { kind: "menu", question: "Choose how to continue" }, ["Update now", "Skip", "Skip until next version"]],
    ["open question without queue header under sent message", "\n› 1. 먼저 이것부터 해줘\n\n• 알겠습니다.\n\nWhich accelerator?\n\n› 1. CUDA\n  2. CPU\n  3. Other\n\nenter submit   ctrl + ] skip\noption 1/3   shift + → main prompt\n", { kind: "question", question: "Which accelerator?", custom_option_index: 2 }, ["CUDA", "CPU"]],
    ["question under sent message", "\n› 1. 먼저 이것부터 해줘\n\n• 알겠습니다.\n\nWhich backend?\n\n› 1. CUDA\n  2. CPU\n  3. None of the above  Add details in notes (tab).\n\ntab to add notes | enter to submit answer | esc to interrupt\n", { kind: "question", question: "Which backend?", custom_option_index: 2 }, ["CUDA", "CPU"]],
  ])("reads Codex %s", (_, screen, expected, expectedLabels) => {
    const prompt = parseInteractivePrompt("codex", screen);
    expect(prompt).toMatchObject(expected);
    expect(labels(prompt)).toEqual(expectedLabels);
  });
});

describe("Claude's question with option previews", () => {
  const rule120 = "─".repeat(120);
  const previewFrame = (header: string, question: string, rows: string[], box: string[], hint: string) => [
    rule120, header, "", question, "",
    ...box.map((b, i) => `${(rows[i] ?? "").padEnd(34)}${b}`),
    "", `${" ".repeat(34)}Notes: press n to add notes`, "", rule120, "  Chat about this", "", hint, "",
  ].join("\n");
  const withPreview = previewFrame(
    "←  ☐ Layout  ☐ Features  ✔ Submit  →",
    "Which layout?",
    ["❯ 1. Grid", "  2. List"],
    ["┌──────────────────────────────────────────┐", "│ ┌──┐ ┌──┐                                │", "│ │  │ │  │                                │", "│ └──┘ └──┘                                │", "│ ┌──┐ ┌──┐                                │", "└──────────────────────────────────────────┘"],
    "Enter to select · ↑/↓ to navigate · n to add notes · Tab to switch questions · Esc to cancel",
  );

  test("reads options without the preview box, handles wide/emoji labels, and ignores trailing output", () => {
    const prompt = parseInteractivePrompt("claude", withPreview);
    expect(prompt).toMatchObject({ kind: "question", title: "Layout · 1 of 2", question: "Which layout?", options: [{ label: "Grid", description: null }, { label: "List", description: null }], multi_select: false, custom_option_index: null });
    expect(answerKeys(prompt!, { option_index: 1 })).toEqual(keys("down", "enter"));
    expect(() => answerKeys(prompt!, { custom_text: "x" })).toThrow();
    expect(parseInteractivePrompt("claude", withPreview + "\n● Done.\n\n> ")).toBeNull();

    const relabel = (screen: string, from: string, to: string) => { expect(screen).toContain(from); return screen.replace(from, to + " ".repeat(Bun.stringWidth(from) - Bun.stringWidth(to))); };
    const labelsOf = (p: InteractivePrompt | null) => p?.kind === "question" ? p.options.map((o) => `${o.label}${o.description === null ? "" : ` / ${o.description}`}`) : p;
    expect(labelsOf(parseInteractivePrompt("claude", relabel(relabel(withPreview, "❯ 1. Grid                         ", "❯ 1. Grid  │ compact"), "  2. List                         ", "  2. List  │ spacious")))).toEqual(["Grid  │ compact", "List  │ spacious"]);
    expect(labelsOf(parseInteractivePrompt("claude", relabel(relabel(withPreview, "❯ 1. Grid                         ", "❯ 1. 격자 보기"), "  2. List                         ", "  2. 目录列表  │ 宽")))).toEqual(["격자 보기", "目录列表  │ 宽"]);
    expect(labelsOf(parseInteractivePrompt("claude", relabel(withPreview, "❯ 1. Grid                         ", "❯ 1. 👩‍💻 Code")))).toEqual(["👩‍💻 Code", "List"]);
  });

  test("draws no option descriptions though the question gave them, and keeps its id as the cursor moves", () => {
    const described = (cursorOn: 0 | 1) => previewFrame(
      " ☐ Layout",
      "Which layout should the report use?",
      [`${cursorOn === 0 ? "❯" : " "} 1. Single Column`, `${cursorOn === 1 ? "❯" : " "} 2. Two Column`, "  3. Dashboard Grid"],
      cursorOn === 0
        ? ["┌──────────────────────────────────────────┐", "│ ┌──────────────────┐                     │", "│ │     HEADER       │                     │", "│ ├──────────────────┤                     │", "│ │   Content here   │                     │", "│ │   More content   │                     │", "│ └──────────────────┘                     │", "└──────────────────────────────────────────┘"]
        : ["┌──────────────────────────────────────────┐", "│ ┌─────┬──────────┐                       │", "│ │ KEY │ CONTENT  │                       │", "│ │ INF │ CONTENT  │                       │", "│ │ O   │ CONTENT  │                       │", "│ │     │ CONTENT  │                       │", "│ └─────┴──────────┘                       │", "└──────────────────────────────────────────┘"],
      "Enter to select · ↑/↓ to navigate · n to add notes · Esc to cancel",
    );
    const first = parseInteractivePrompt("claude", described(0));
    const second = parseInteractivePrompt("claude", described(1));
    expect(labels(first)).toEqual(["Single Column", "Two Column", "Dashboard Grid"]);
    expect(first?.options.map((option) => option.description)).toEqual([null, null, null]);
    expect(second?.id).toBe(first!.id);
  });
});

describe("Claude's question over its task list", () => {
  // live-captured shape from Claude Code 2.1.289: the task list stays under the open panel,
  // after a rule that carries the session's name
  const question = `────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
←  ☐ 방향 검토  ☐ 문구  ✔ Submit  →

검토용 목업 페이지를 만들까요?

❯ 1. 만들지 않음 (Recommended)
     조건과 문구만 바뀌어 테스트로 확인 가능.
  2. 만듦
     목업으로 먼저 보고 확정한 뒤 구현.
  3. Type something.
────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  4. Chat about this

Enter to select · Tab/Arrow keys to navigate · Esc to cancel
`;
  const tasks = (rows: string) => `──────────────────────────────────────────────────────────────────────────────────────────────── 세션 이름 ─

${rows}
`;

  test("reads the question under the session's rule, with or without the task list", () => {
    for (const rows of [
      "",
      "  3 tasks (0 done, 3 open)\n  ◻ 준비\n  ◻ 구현\n  ◻ 검증",
      "  5 tasks (1 done, 1 in progress, 3 open)\n  ◼ 구현\n    Running tests…\n  ✔ 준비\n  ◻ 검증\n   … +2 pending",
    ]) {
      expect(parseInteractivePrompt("claude", question + tasks(rows))).toMatchObject({
        kind: "question", title: "방향 검토 · 1 of 2", question: "검토용 목업 페이지를 만들까요?",
        options: [{ label: "만들지 않음 (Recommended)" }, { label: "만듦" }], custom_option_index: 2,
      });
    }
  });

  test("does not take an answered form above later output and the task list for an open one", () => {
    for (const after of [
      "\n⏺ 만들지 않음으로 진행합니다.\n\n────────\n❯ \n────────\n  ⏵⏵ bypass permissions on\n" + tasks("  3 tasks (0 done, 3 open)\n  ◻ 준비"),
      tasks("  3 tasks (0 done, 3 open)\n  ◻ 준비") + "⏺ Done…\n",
      "\n  3 tasks (0 done, 3 open)\n● Continuing with the first option…\n❯ Explain the remaining work…\n",
      "\n⏺ 만들지 않음으로 진행합니다.\n" + tasks("  3 tasks (0 done, 3 open)\n  ◻ 준비"),
      "\n⏺ Done.\n──── user@host:~/project ─\n",
    ]) expect(parseInteractivePrompt("claude", question + after)).toBeNull();
  });
});

describe("Claude's review of several answers in a named session", () => {
  // live-captured from Claude Code 2.1.299 (CLAUDE_CODE_NO_FLICKER=1, `--name`, 120x40): the review
  // has no key hint of its own, its last row is Cancel, and the session's rule follows it
  const rule = `${"─".repeat(107)} session-name ─`;
  const review = `❯ ASKREPRO 7

${"─".repeat(120)}
←  ☒ Route  ☒ Author  ☒ Notes  ✔ Submit  →

Review your answers

 ● Which way should the PR go?
   → my own words typed in the chat my own words t
 ● Who should author the commits?
   → Repo owner
 ● What should the release notes say?
   → my own words typed in the chat my own words typed in the chat my own w

Ready to submit your answers?

❯ 1. Submit answers
  2. Cancel
`;
  const withRule = (rows = "") => `${review}${rule}\n${rows ? `\n${rows}\n` : ""}`;
  // a review taller than the pane, same capture: the tabs and the heading are cut off at the top
  const tall = `
 │ ● The PC splits traffic between the main server and the reserve almost evenly, because both servers sit in the same
 │   city and answer equally fast. Which way should we go?
   → my own words typed in the chat my own words typed in the chat my own words typed in the chat my own words typed in
   the chat my own words typed in the chat
 │ ● After every subscription update the client restarts the tunnel. How often should the subscription be updated?
   → Once a day
 │ ● The client has no leak protection. What should we do?
   → my own words typed in the chat my own words typed in the chat my own words typed in the chat my own words typed in
   my own words typed in the chat my o

Ready to submit your answers?

❯ 1. Submit answers
  2. Cancel
${rule}
`;

  test("reads the review under the session's rule, with or without the task list", () => {
    for (const rows of ["", "  3 tasks (0 done, 1 in progress, 2 open)\n  ◼ 구현\n    Running tests…\n  ◻ 검증\n  ◻ 정리"]) {
      const card = parseInteractivePrompt("claude", withRule(rows));
      expect(card).toMatchObject({ kind: "menu", title: "Review your answers", question: "Ready to submit your answers?", custom_option_index: null });
      expect(labels(card)).toEqual(["Submit answers", "Cancel"]);
      expect(card?.answers?.map((item) => item.question)).toEqual([
        "Which way should the PR go?", "Who should author the commits?", "What should the release notes say?",
      ]);
      expect(card?.answers?.[1]).toEqual({ question: "Who should author the commits?", answer: "Repo owner" });
      expect(answerKeys(card!, { option_index: 0 })).toEqual([{ keys: ["enter"] }]);
    }
  });

  test("reads a question the pane wrapped as one line, not as the terminal broke it", () => {
    const card = parseInteractivePrompt("claude", "\n←  ☒ Names  ☒ Replay  ✔ Submit  →\n\nReview your answers\n\n ● What should the two top-level rows be called?\n   → Fictional repo names (Recommended)\n ● The demo's terminal replay (git log, bun test, the pretend shell) lives in the 'release' shell workspace. What\n happens to it?\n   → Second tab in a repo (Recommended)\n\nReady to submit your answers?\n\n❯ 1. Submit answers\n  2. Cancel\n");
    expect(card?.answers).toEqual([
      { question: "What should the two top-level rows be called?", answer: "Fictional repo names (Recommended)" },
      { question: "The demo's terminal replay (git log, bun test, the pretend shell) lives in the 'release' shell workspace. What happens to it?", answer: "Second tab in a repo (Recommended)" },
    ]);
    expect(card?.body).toBeNull();
  });

  test("keeps Claude's own warning out of the answers, and marks what the top cut off", () => {
    const card = parseInteractivePrompt("claude", "\n←  ☐ Names  ☒ Replay  ✔ Submit  →\n\nReview your answers\n\n⚠ You have not answered all questions\n\n ● The demo's terminal replay lives in the 'release' shell workspace. What happens to it?\n   → Second tab in a repo\n\nReady to submit your answers?\n\n❯ 1. Submit answers\n  2. Cancel\n");
    expect(card?.answers).toEqual([{ question: "The demo's terminal replay lives in the 'release' shell workspace. What happens to it?", answer: "Second tab in a repo" }]);
    expect(card?.body).toBe("⚠ You have not answered all questions");
    const cut = parseInteractivePrompt("claude", tall.replace(/^[\s\S]*?(?=   the chat my own words typed in the chat\n)/, "\n"));
    expect(cut?.answers?.[0]).toEqual({ question: null, answer: "…the chat my own words typed in the chat" });
    expect(cut?.answers?.[1]?.answer).toBe("Once a day");
  });

  test("reads a review cut off at the top of the pane, its tabs and heading out of view", () => {
    const card = parseInteractivePrompt("claude", tall);
    expect(card).toMatchObject({ kind: "menu", title: "Review your answers", question: "Ready to submit your answers?" });
    expect(labels(card)).toEqual(["Submit answers", "Cancel"]);
    expect(card?.answers).toEqual([
      { question: "The PC splits traffic between the main server and the reserve almost evenly, because both servers sit in the same city and answer equally fast. Which way should we go?", answer: "my own words typed in the chat ".repeat(5).trim() },
      { question: "After every subscription update the client restarts the tunnel. How often should the subscription be updated?", answer: "Once a day" },
      { question: "The client has no leak protection. What should we do?", answer: `${"my own words typed in the chat ".repeat(3)}my own words typed in my own words typed in the chat my o` },
    ]);
  });

  test("does not take an answered or invalid review for an open one", () => {
    for (const screen of [
      `${review}\n⏺ Done.\n\n${rule}\n`,
      `${review}\n⏺ Done.\n──── user@host:~/project ─\n`,
      `Notes for the release\n\nReady to submit your answers?\n\n❯ 1. Submit answers\n  2. Cancel\n${rule}\n`,
      tall.replace("1. Submit answers", "1. Ship it"),
      `←  ☒ Route  ✔ Submit  →\n ● Which way?\n   → Fork\n${"─".repeat(120)}\nReady to submit your answers?\n\n❯ 1. Submit answers\n  2. Cancel\n`,
    ]) expect(parseInteractivePrompt("claude", screen)).toBeNull();
  });
});

describe("Claude's held message", () => {
  const rule = "─".repeat(80);
  const held = (box: string, footer = "  [Haiku 4.5] │ project\n  ⏸ manual mode on") =>
    `\n ▐▛███▜▌   Claude Code v2.1.294\n${" ".repeat(40)}Removed 1 invisible character · review and press Enter to send\n${rule}\n${box}\n${rule}\n${footer}\n`;

  test("shows the message Claude holds, with Send and Discard, and keeps multiline text whole", () => {
    const prompt = parseInteractivePrompt("claude", held("❯ helloworld test"))!;
    expect(prompt).toMatchObject({ title: "Claude Code removed 1 invisible character", body: "helloworld test" });
    expect(labels(prompt)).toEqual(["Send", "Discard"]);
    expect(answerKeys(prompt, { option_index: 0 })).toEqual(keys("enter"));
    expect(answerKeys(prompt, { option_index: 1 })).toEqual(keys("ctrl+c"));

    const multi = parseInteractivePrompt("claude", held("❯ first line\n  second line").replace("Removed 1 invisible character", "Removed 3 invisible characters"))!;
    expect(multi).toMatchObject({ title: "Claude Code removed 3 invisible characters", body: "first line\nsecond line" });
  });

  test("knows a held message without the hint, by what the chat just sent", () => {
    const screen = held("\u276f timingtest").replace(/.*Removed 1 invisible character.*\n/, "  \u273b Cooked for 1s \u00b7 done 5:23 PM\n");
    expect(parseInteractivePrompt("claude", screen)).toBeNull();
    expect(parseInteractivePrompt("claude", screen, null, true, [], "timing\u200btest")).toMatchObject({ title: "Claude Code removed 1 invisible character", body: "timingtest" });
    for (const sent of ["timing\u200btests", "timingtest"]) expect(parseInteractivePrompt("claude", screen, null, true, [], sent)).toBeNull();
  });

  test("counts only invisible characters as removed, a wrapped box aside", () => {
    for (const [sent, shown, expected] of [
      ["a\u200bb\u2060c\ufeff", "abc", 3], ["long message here", "long mess\nage here", 0], ["abc", "abd", 0], ["ab\u200bc", "ab", 0], ["\ud55c\u3164\uae00", "\ud55c\uae00", 1],
    ] as const) expect(removedInvisible(sent, shown)).toBe(expected);
  });

  test("offers no Discard while Claude works: its Ctrl+C would interrupt the turn", () => {
    const prompt = parseInteractivePrompt("claude", held("❯ helloworld test"), null, true, [], null, true)!;
    expect(prompt.body).toBe("helloworld test");
    expect(labels(prompt)).toEqual(["Send"]);
    expect(answerKeys(prompt, { option_index: 0 })).toEqual(keys("enter"));
    expect(() => answerKeys(prompt, { option_index: 1 })).toThrow();
  });

  test("is gone once the input is empty, and never reads the hint off a quoted screen", () => {
    for (const screen of [held("❯"), held("❯ hi", `  footer\n${rule}\n❯ another box`), "Removed 1 invisible character · review and press Enter to send\nsome output\n"]) {
      expect(parseInteractivePrompt("claude", screen)).toBeNull();
    }
  });
});

describe("Claude's unnumbered menus", () => {
  const trust = (selected: 0 | 1 = 0, after = "") =>
    `\n❯ claude --model claude-haiku-4-5-20251001\n\n${"─".repeat(80)}\n Accessing workspace:\n\n /home/user/projects/new-app\n\n Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source\n project, or work from your team). If not, take a moment to review what's in this folder first.\n\n Claude Code'll be able to read, edit, and execute files here.\n\n Security guide\n\n ${selected === 0 ? "❯" : " "} No, exit\n ${selected === 1 ? "❯" : " "} Yes, I trust this folder\n\n Enter to confirm · Esc to cancel\n${after}`;

  test("reads the folder-trust check, answers from the native cursor, and clears once Claude draws under it", () => {
    const prompt = parseInteractivePrompt("claude", trust())!;
    expect(prompt).toMatchObject({ kind: "menu", title: "Accessing workspace", question: "Is this a project you created or one you trust?" });
    expect(labels(prompt)).toEqual(["No, exit", "Yes, I trust this folder"]);
    expect(prompt.body).toContain("Claude Code'll be able to read, edit, and execute files here.");
    expect(answerKeys(prompt, { option_index: 1 })).toEqual(keys("down", "enter"));
    expect(answerKeys(prompt, { option_index: 0 })).toEqual(keys("enter"));
    const moved = parseInteractivePrompt("claude", trust(1))!;
    expect(moved.id).toBe(prompt.id);
    expect(answerKeys(moved, { option_index: 0 })).toEqual(keys("up", "enter"));
    expect(() => answerKeys(prompt, { custom_text: "maybe" })).toThrow();
    expect(parseInteractivePrompt("claude", trust(1, ' ▐▛███▛█   Claude Code v2.1.285\n❯ Try "fix typecheck errors"\n'))).toBeNull();
  });

  test("keeps a label a narrow pane wrapped as one row", () => {
    const narrow = (selected: 0 | 1) =>
      `\n Accessing workspace:\n\n Quick safety check: Is\n this a project you\n created or one you\n trust?\n\n ${selected === 0 ? "❯" : " "} No, exit\n ${selected === 1 ? "❯" : " "} Yes, I trust this\n   folder\n\n Enter to confirm · Esc\n to cancel\n`;
    const prompt = parseInteractivePrompt("claude", narrow(0))!;
    expect(labels(prompt)).toEqual(["No, exit", "Yes, I trust this folder"]);
    expect(answerKeys(prompt, { option_index: 1 })).toEqual(keys("down", "enter"));
    expect(labels(parseInteractivePrompt("claude", narrow(1)))).toEqual(["No, exit", "Yes, I trust this folder"]);
  });

  test("never takes the next row for a wrapped label when a row is the widest line", () => {
    const two = (selected: 0 | 1) =>
      `\n Trust?\n\n ${selected === 0 ? "❯" : " "} Yes, trust this folder and continue\n ${selected === 1 ? "❯" : " "} No, exit\n\n Enter to confirm · Esc to cancel\n`;
    expect(parseInteractivePrompt("claude", two(0))).toBeNull();
    expect(labels(parseInteractivePrompt("claude", two(1)))).toEqual(["Yes, trust this folder and continue", "No, exit"]);
    const three = "\n Trust?\n\n ❯ No, exit and keep this folder untrusted\n   Yes\n   Yes, and allow hooks too\n\n Enter to confirm · Esc to cancel\n";
    expect(parseInteractivePrompt("claude", three)).toBeNull();
    const prompt = parseInteractivePrompt("claude", ` Trust? The first row is not the widest line here, so this one tells the width.\n${three.slice(" Trust?\n".length + 1)}`);
    expect(labels(prompt)).toEqual(["No, exit and keep this folder untrusted", "Yes", "Yes, and allow hooks too"]);
    expect(answerKeys(prompt!, { option_index: 2 })).toEqual(keys("down", "down", "enter"));
  });

  test("leaves numbered rows and a menu without one selected row to the other readers", () => {
    for (const screen of ["Pick one\n\n❯ 1. First\n  2. Second\n\nEnter to confirm · Esc to cancel\n", "Pick one\n\n  First\n  Second\n\nEnter to confirm · Esc to cancel\n"]) {
      expect(parseInteractivePrompt("claude", screen)).toBeNull();
    }
  });
});

describe("OmO's ask_user_question form", () => {
  // omo 5.1.7 in a 120-column herdr pane, as herdr reads it: the overlay between two rules, then
  // omo's footer. herdr labels the pane `pi` while omo waits on it.
  const rule = "─".repeat(120);
  const footer = `${rule}\n/private/tmp/omo-ask${" ".repeat(74)}[----------] 42K/1M (4.2%)\n${" ".repeat(86)}claude-opus-5-5 · high · OmO 5.1.7\n`;
  const form = (body: string) => `\n [표시 위치] [월 한도] wait for answer\n\n${rule}\n\n Ask user · 30m\n${body}\n${footer}`;
  const first = form(` → 표시 위치    월 한도    Submit
 음성 사용량과 추정 비용을 어디에 보여줄까요?
 → 1. 설정 > 음성 입력 (추천)
      오늘, 이번 달, 누적의 분·횟수·추정 비용을 보여주고 OpenAI 사용량 페이지 링크를 붙입니다. 변경 범위가 가장 작습니
 다.
   2. 설정 + 사이드바 미터
      사이드바의 구독 사용량 미터 옆에 음성 항목도 넣습니다. 한눈에 보이지만 UI 변경이 커집니다.
   Type your own answer...
 Submit (0/2 answered) — Enter advances
 ↑↓ move  1-9 select  space select  enter next  tab next question  c comment  esc cancel
`);

  test("reads the question asked now, its options and the form's steps", () => {
    const prompt = parseInteractivePrompt("pi", first);
    expect(prompt).toMatchObject({
      agent: "omo", kind: "question", title: "Question 1 of 2", question: "음성 사용량과 추정 비용을 어디에 보여줄까요?",
      multi_select: false, custom_option_index: 2,
      steps: [{ label: "표시 위치", answered: false, current: true }, { label: "월 한도", answered: false, current: false }],
    });
    expect(labels(prompt)).toEqual(["설정 > 음성 입력 (추천)", "설정 + 사이드바 미터"]);
    expect(prompt?.options[0]?.description).toEndWith("변경 범위가 가장 작습니다.");
    // navigation picks the option and moves on; a typed answer replaces one typed before
    expect(answerKeys(prompt!, { option_index: 1 })).toEqual([{ keys: ["down"] }, { keys: ["enter"] }]);
    expect(answerKeys(prompt!, { custom_text: "둘 다" })).toEqual([
      { keys: ["backspace"] }, { keys: ["down"] }, { keys: ["down"] }, { keys: ["enter"] }, { text: "둘 다" }, { keys: ["enter"] },
    ]);
    expect(() => answerKeys(prompt!, { option_index: 2 })).toThrow("valid option index");
    // herdr may name the pane omo, or claude while omo's SDK child runs
    expect(parseInteractivePrompt("omo", first)?.id).toBe(prompt?.id);
    expect(parseInteractivePrompt("claude", first)?.id).toBe(prompt?.id);
    expect(parseInteractivePrompt("", first)?.id).toBe(prompt?.id);
    expect(parseInteractivePrompt("codex", first)).toBeNull();
  });

  test("marks answered questions and chosen options, and a new step is another card", () => {
    const second = form(`   표시 위치 ✓  → 월 한도 ✓    Submit
 월 사용 한도를 둘까요?
   1. 한도 없음
      경고만 표시합니다.
   2. 월 $5 한도 ✓
      넘으면 음성 입력을 막습니다.
 → Type your own answer...
 Submit (2/2 answered) — Enter advances
 ↑↓ move  1-9 select  space select  enter next  tab next question  c comment  esc cancel
`);
    const prompt = parseInteractivePrompt("pi", second);
    expect(prompt).toMatchObject({ title: "Question 2 of 2", question: "월 사용 한도를 둘까요?" });
    expect(labels(prompt)).toEqual(["한도 없음", "월 $5 한도"]);
    expect(prompt?.steps?.map((step) => [step.answered, step.current])).toEqual([[true, false], [true, true]]);
    expect(prompt?.id).not.toBe(parseInteractivePrompt("pi", first)?.id);
    expect(answerKeys(prompt!, { custom_text: "없음" })).toEqual([{ keys: ["backspace"] }, { keys: ["enter"] }, { text: "없음" }, { keys: ["enter"] }]);
  });

  test("answers a multiple choice afresh by navigation, then moves on with Tab", () => {
    const prompt = parseInteractivePrompt("pi", form(` → 검사    보고    Submit
 어떤 검사를 돌릴까요?
 → 1. Lint ✓
      빠른 정적 검사
   2. Tests
      단위 테스트
   3. Build
   Type your own answer...
 Submit (1/2 answered) — Enter toggles; Tab to Submit
 ↑↓ move  1-9 select  space toggle  enter toggle  tab next / Submit  c comment  esc cancel
`));
    expect(prompt).toMatchObject({ title: "Question 1 of 2", multi_select: true, custom_option_index: null });
    expect(labels(prompt)).toEqual(["Lint", "Tests", "Build"]);
    expect(prompt?.options[2]?.description).toBeNull();
    // Backspace clears what was chosen before (Lint here, or rows out of view), then each number toggles one
    expect(answerKeys(prompt!, { option_indices: [2, 0] })).toEqual([{ keys: ["backspace"] }, { keys: ["space"] }, { keys: ["down"] }, { keys: ["down"] }, { keys: ["space"] }, { keys: ["tab"] }]);
    expect(answerKeys(prompt!, { option_indices: [1] })).toEqual([{ keys: ["backspace"] }, { keys: ["down"] }, { keys: ["space"] }, { keys: ["tab"] }]);
  });

  test("reviews the answers: Submit, a row to change, or a comment", () => {
    const review = (rows: string, hint: string) => form(`   표시 위치 ✓    월 한도 ✓  → Submit
 Review your answers
${rows}

 Comment (optional; unanswered questions are reported)
>
 Submit (2/2 answered)
 ${hint}
`);
    const onComment = parseInteractivePrompt("pi", review("   표시 위치: 설정 > 음성 입력 (추천)\n   월 한도: 월 $5 한도", "enter submit  ↑ review answers  shift+tab back  tab next question  esc back"));
    expect(onComment).toMatchObject({
      kind: "menu", title: "Review your answers", question: "Submit (2/2 answered)", body: null, custom_option_index: 3,
      steps: [{ label: "표시 위치", answered: true, current: false }, { label: "월 한도", answered: true, current: false }],
    });
    expect(labels(onComment)).toEqual(["Submit", "표시 위치: 설정 > 음성 입력 (추천)", "월 한도: 월 $5 한도", "Comment (optional; unanswered questions are reported)"]);
    expect(answerKeys(onComment!, { option_index: 0 })).toEqual([{ keys: ["enter"] }]);
    expect(answerKeys(onComment!, { option_index: 1 })).toEqual([{ keys: ["up"] }, { keys: ["up"] }, { keys: ["enter"] }]);
    expect(answerKeys(onComment!, { custom_text: "급해요" })).toEqual([{ text: "급해요" }, { keys: ["enter"] }]);
    expect(() => answerKeys(onComment!, { option_index: 3 })).toThrow("valid option index");

    const onRow = parseInteractivePrompt("pi", review("   표시 위치: 설정 > 음성 입력 (추천)\n → 월 한도: 월 $5 한도", "enter edit answer  ↑↓ move  tab next question  esc back"));
    expect(onRow?.id).toBe(onComment?.id);
    expect(answerKeys(onRow!, { option_index: 0 })).toEqual([{ keys: ["down"] }, { keys: ["enter"] }]);
    expect(answerKeys(onRow!, { option_index: 1 })).toEqual([{ keys: ["up"] }, { keys: ["enter"] }]);
    expect(answerKeys(onRow!, { custom_text: "급해요" })).toEqual([{ keys: ["down"] }, { text: "급해요" }, { keys: ["enter"] }]);

    const typed = (field: string) => parseInteractivePrompt("pi", review("   표시 위치: 설정 > 음성 입력 (추천)\n   월 한도: 월 $5 한도", "enter submit  ↑ review answers  shift+tab back  tab next question  esc back").replace(">\n Submit", field));
    const commented = typed("> 급해요\n Submit");
    expect(commented?.body).toBe("Comment: 급해요");
    expect(commented?.own_text?.body).toEqual({ key: "Comment: {comment}", vars: { comment: "급해요" } });
    const noticed = typed("> 급해요\n ! 1 answer was changed\n Submit");
    expect(noticed?.body).toBe("1 answer was changed\nComment: 급해요");
    expect(noticed?.own_text?.body).toEqual({ key: "{notice}\nComment: {comment}", vars: { notice: "1 answer was changed", comment: "급해요" } });
    // the typed comment's re-read before its Enter takes the field alone, not the notice below it
    expect(omoEditorRows([" > 급해요", " ! 1 answer was changed", " Submit (2/2 answered)", " enter submit"], 0, 3)).toEqual(["급해요"]);
    expect(omoEditorRows([" > 급해요", " 계속", " Submit (2/2 answered)", " enter submit"], 0, 3)).toEqual(["급해요", " 계속"]);
  });

  test("joins what a narrow pane wraps, the tab bar, the hint and words cut at the edge", () => {
    // omo's own renderer at 40 columns
    const narrow = `${"─".repeat(40)}

 Ask user
 → 표시 위치    월 한도    Submit
 음성 사용량과 추정 비용을 어디에 보여
 줄까요?
 → 1. 설정 > 음성 입력 (추천)
      오늘, 이번 달, 누적의 분·횟수·추
 정 비용을 보여줍니다.
   2. 설정 + 사이드바 미터
      한눈에 보이지만 UI 변경이 커집니
 다.
   Type your own answer...
 Submit (0/2 answered) — Enter advances
 ↑↓ move  1-9 select  space select
 enter next  tab next question  c
 comment  esc cancel

${"─".repeat(40)}
`;
    const prompt = parseInteractivePrompt("pi", narrow);
    expect(prompt?.question).toBe("음성 사용량과 추정 비용을 어디에 보여줄까요?");
    expect(prompt?.options.map((option) => option.description)).toEqual(["오늘, 이번 달, 누적의 분·횟수·추정 비용을 보여줍니다.", "한눈에 보이지만 UI 변경이 커집니다."]);
  });

  test("is no card once output has followed the form", () => {
    const later = first.replace(footer, `${Array.from({ length: 12 }, (_, index) => ` line ${index}`).join("\n")}\n${footer}`);
    expect(parseInteractivePrompt("pi", later)).toBeNull();
  });

  // The form's text on a screen that is not omo's live form: printed in a shell, or quoted in
  // Claude's transcript. A card there would type its answer into that program.
  const printed = [first.replace(footer, ""), first];
  const claudeBox = `\n${rule}\n❯ \n${rule}\n  ? for shortcuts\n`;
  const agents = ["", "pi", "omo", "claude"];

  test.each([
    ["printed in a shell, its prompt below", (text: string) => `${text}user@host:~/project$ `],
    ["in a shell with output after it", (text: string) => `${text} M server/prompt.ts\n M CHANGELOG.md\n 2 files changed\n`],
    ["in Claude's transcript, over Claude's input box", (text: string) => `${text}${claudeBox}`],
    ["quoted (indented) in Claude's transcript", (text: string) => `${text.split("\n").map((line) => line ? `  ${line}` : line).join("\n")}${claudeBox}`],
  ])("is no card for the form's text %s", (_, wrap) => {
    for (const text of printed) for (const agent of agents) expect(parseInteractivePrompt(agent, wrap(text))).toBeNull();
  });

  test("needs the session's matching call when the pane is not known to wait on the user", () => {
    expect(parseInteractivePrompt("", first, null, false)).toBeNull();
    expect(parseInteractivePrompt("claude", first, null, false)).toBeNull();
    const ask = { questions: ["표시 위치", "월 한도"].map((header) => ({
      header, question: "음성 사용량과 추정 비용을 어디에 보여줄까요?", multiSelect: false, options: [{ label: "설정 > 음성 입력 (추천)", description: null }, { label: "설정 + 사이드바 미터", description: null }],
    })) };
    expect(parseInteractivePrompt("", first, ask, false)).toMatchObject({ title: "Question 1 of 2" });
    ask.questions[1]!.header = "다른 질문";
    expect(parseInteractivePrompt("claude", first, ask, false)).toBeNull();
  });

  // omo's session file for the form below: the ask_user_question call, then (once answered) its result
  const call = {
    questions: [
      { header: "표시 위치", question: "음성 사용량과 추정 비용을 어디에 보여줄까요?", options: [
        { label: "설정 > 음성 입력 (추천)", description: "오늘, 이번 달, 누적을 보여줍니다." },
        { label: "설정 + 사이드바 미터", description: "한눈에 보이지만 UI 변경이 커집니다." },
        { label: "상단 상태 표시줄", description: "항상 보입니다." },
        { label: "표시하지 않음" },
      ] },
      { header: "월 한도", question: "월 사용 한도를 둘까요?", options: [{ label: "한도 없음" }, { label: "월 $5 한도" }] },
    ],
    waitForAnswer: true,
  };
  const record = (message: unknown) => JSON.stringify({ type: "message", message });
  const asking = [
    record({ role: "user", content: [{ type: "text", text: "ask me" }] }),
    record({ role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "ask_user_question", arguments: call }] }),
  ].join("\n");
  // omo's own renderer at 60 columns, in a pane too short for the whole form
  const rule60 = "─".repeat(60);

  test("finds the call omo's session waits on", () => {
    const ask = pendingOmoAsk(asking);
    expect(ask?.questions.map((question) => [question.header, question.options.length, question.multiSelect])).toEqual([["표시 위치", 4, false], ["월 한도", 2, false]]);
    expect(ask?.questions[0]!.options[3]).toEqual({ label: "표시하지 않음", description: null });
    expect(pendingOmoAsk(`${asking}\n${record({ role: "toolResult", toolCallId: "call-1", content: [] })}`)).toBeNull();
    expect(pendingOmoAsk(`${asking}\n${record({ role: "assistant", content: [{ type: "text", text: "done" }] })}`)?.id).toBe("call-1");
    expect(pendingOmoAsk(asking.replace('"questions"', '"items"'))).toBeNull();
    expect(pendingOmoAsk(`ge":{"role":"user"}}\n${asking}`)?.questions).toHaveLength(2);
  });

  test("takes the form's text from the session's call, the screen telling where it stands", () => {
    const short = `      한눈에 보이지만 UI 변경이 커집니다.
   3. 상단 상태 표시줄
      항상 보입니다.
   4. 표시하지 않음
   Type your own answer...
 Submit (0/2 answered) — Enter advances
 ↑↓ move  1-9 select  space select  enter next  tab next
 question  c comment  esc cancel

${rule60}
`;
    expect(parseInteractivePrompt("pi", short)).toBeNull();
    const prompt = parseInteractivePrompt("pi", short, pendingOmoAsk(asking));
    expect(prompt).toMatchObject({
      title: "Question 1 of 2", question: "음성 사용량과 추정 비용을 어디에 보여줄까요?", custom_option_index: 4,
      steps: [{ label: "표시 위치", answered: false, current: true }, { label: "월 한도", answered: false, current: false }],
    });
    expect(labels(prompt)).toEqual(["설정 > 음성 입력 (추천)", "설정 + 사이드바 미터", "상단 상태 표시줄", "표시하지 않음"]);
    expect(prompt?.options[0]?.description).toBe("오늘, 이번 달, 누적을 보여줍니다.");
    expect(answerKeys(prompt!, { option_index: 0 })).toEqual([...Array.from({ length: 5 }, () => ({ keys: ["up"] })), { keys: ["enter"] }]);
    // the cursor's row is out of view: to the typed answer's row from the top, where ↑ stops
    expect(answerKeys(prompt!, { custom_text: "둘 다" })).toEqual([
      { keys: ["backspace"] }, ...Array(5).fill({ keys: ["up"] }), ...Array(4).fill({ keys: ["down"] }), { keys: ["enter"] },
      { text: "둘 다" }, { keys: ["enter"] },
    ]);
    expect(parseInteractivePrompt("pi", short, { questions: [pendingOmoAsk(asking)!.questions[1]!] })).toBeNull();

    const ask = pendingOmoAsk(asking.replaceAll("상단 상태 표시줄", "x").replace("오늘, 이번 달, 누적을 보여줍니다.", "원문 설명"))!;
    ask.questions[0]!.options.splice(2);
    expect(parseInteractivePrompt("pi", first, ask)?.options[0]?.description).toBe("원문 설명");
    ask.questions[1]!.header = "다른 질문";
    expect(parseInteractivePrompt("pi", first, ask)?.options[0]?.description).toEndWith("가장 작습니다.");
  });

  test("offers to save or discard an answer typed in the terminal", () => {
    const typing = `      항상 보입니다.
   4. 표시하지 않음
   Type your own answer...
 Your answer (enter to save, ↑↓ back to options, esc to
 discard)
> 안녕
 Submit (0/2 answered) — Enter advances
 enter save and next  ↑↓ back to options  tab next question
   esc discard

${rule60}
`;
    const prompt = parseInteractivePrompt("pi", typing, pendingOmoAsk(asking));
    expect(prompt).toMatchObject({ kind: "menu", title: "Question 1 of 2", question: "음성 사용량과 추정 비용을 어디에 보여줄까요?", custom_option_index: null });
    expect(prompt?.options).toEqual([{ label: "Save the typed answer", description: "안녕" }, { label: "Discard it", description: null }]);
    expect(answerKeys(prompt!, { option_index: 0 })).toEqual([{ keys: ["enter"] }]);
    expect(answerKeys(prompt!, { option_index: 1 })).toEqual([{ keys: ["esc"] }]);
    const whole = form(` → 표시 위치    월 한도    Submit
 음성 사용량과 추정 비용을 어디에 보여줄까요?
   1. 설정 > 음성 입력 (추천)
   Type your own answer...
 Your answer (enter to save, ↑↓ back to options, esc to discard)
> 안녕
 Submit (0/2 answered) — Enter advances
 enter save and next  ↑↓ back to options  tab next question  esc discard
`);
    expect(parseInteractivePrompt("pi", whole)).toMatchObject({ title: "Question 1 of 2", question: "음성 사용량과 추정 비용을 어디에 보여줄까요?" });
  });

  test("reviews the answers of a form whose rows are out of view, by the call's headers", () => {
    const short = `
 Comment (optional; unanswered questions are reported)
>
 Submit (2/2 answered)
 enter submit  ↑ review answers  shift+tab back  tab next
 question  esc back

${rule60}
`;
    expect(parseInteractivePrompt("pi", short)).toBeNull();
    const prompt = parseInteractivePrompt("pi", short, pendingOmoAsk(asking));
    expect(labels(prompt)).toEqual(["Submit", "표시 위치", "월 한도", "Comment (optional; unanswered questions are reported)"]);
    expect(prompt?.steps?.every((step) => step.answered && !step.current)).toBeTrue();
    expect(answerKeys(prompt!, { option_index: 0 })).toEqual([{ keys: ["enter"] }]);
    expect(answerKeys(prompt!, { option_index: 1 })).toEqual([{ keys: ["up"] }, { keys: ["up"] }, { keys: ["enter"] }]);
  });

  // the same call asked without waiting: omo accepts it at once and folds it into a widget
  const accepted = (id: string) => record({ role: "toolResult", toolCallId: id, content: [{ type: "text", text: "Question accepted; the answer will arrive as a user message." }], details: { accepted: true, status: "pending" }, isError: false });
  const asyncAsking = `${asking.replace('"waitForAnswer":true', '"waitForAnswer":false')}\n${accepted("call-1")}\n${record({ role: "assistant", content: [{ type: "text", text: "meanwhile" }], stopReason: "stop" })}`;

  test.each([["one", "wide"], ["one", "narrow"], ["two", "wide"], ["two", "narrow"]] as const)(
    "reads the real 5.1.30 %s-question %s widget with its pending call, extension tail, and task rows",
    (count, width) => {
      const open = openOmoAsks(omoPendingFixture(`${count}.jsonl`));
      const question = open[0]!.questions[0]!;
      const base = omoPendingFixture(`${count}-${width}.txt`);
      expect(parseInteractivePrompt("pi", base, null, false, open)).toMatchObject({
        agent: "omo", kind: "question", question: question.question, options: question.options,
        multi_select: question.multiSelect, custom_option_index: question.multiSelect ? null : question.options.length,
        title: count === "one" ? question.header : "Question 1 of 2",
      });
      const ext = withOmoExtensionTail(base);
      expect(parseInteractivePrompt("pi", ext, null, false, open)).toMatchObject({ agent: "omo", kind: "question", question: question.question });
      expect(parseInteractivePrompt("pi", `${ext}$ echo after\n`, null, false, open)).toBeNull();
      const tasks = base.replace(/(❯\n─+\n)/, `$1${omoTaskRows}`);
      expect(tasks).toContain(omoTaskRows);
      expect(parseInteractivePrompt("pi", tasks, null, false, open)).toMatchObject({ agent: "omo", kind: "question" });
      expect(parseInteractivePrompt("pi", `${tasks}$ echo after\n`, null, false, open)).toBeNull();
      expect(parseInteractivePrompt("pi", tasks.replace(omoTaskRows, `${omoTaskRows}${" ordinary output\n".repeat(4)}`), null, false, open)).toBeNull();
    },
  );

  // omo 5.1.48 joins the header and the question with " - " where 5.1.30 drew " — "
  test.each(["wide", "narrow"] as const)("reads the real 5.1.48 two-question %s widget with its pending call", (width) => {
    const open = openOmoAsks(omo48PendingFixture("two.jsonl"));
    const question = open[0]!.questions[0]!;
    const screen = omo48PendingFixture(`two-${width}.txt`);
    expect(screen).toContain(`${question.header} - `);
    expect(parseInteractivePrompt("pi", screen, null, false, open)).toMatchObject({
      agent: "omo", kind: "question", title: "Question 1 of 2", question: question.question, options: question.options,
      multi_select: false, custom_option_index: question.options.length,
    });
  });

  test("reads a 5.1.48 widget whose header holds the separator, and only for a call it shows", () => {
    const jsonl = omo48PendingFixture("two.jsonl");
    const screen = omo48PendingFixture("two-wide.txt");
    const { header, question } = openOmoAsks(jsonl)[0]!.questions[0]!;
    const read = (calls: string, shown: string) => parseInteractivePrompt("pi", shown, null, false, openOmoAsks(calls));
    const dashed = `${header} - x`;
    const dashedCalls = jsonl.replaceAll(`"header":"${header}"`, `"header":"${dashed}"`);
    expect(read(dashedCalls, screen.replaceAll(`${header} - `, `${dashed} - `))).toMatchObject({ agent: "omo", title: "Question 1 of 2" });
    expect(read(dashedCalls, screen)).toBeNull();
    expect(read(jsonl, screen.replaceAll(`${header} - `, `${header} - another `))).toBeNull();
    expect(read(jsonl, screen.replaceAll(question, "..."))).toBeNull();
  });

  test("tries separators that share a space, and gives no card when two calls fit the line", () => {
    const screen = omo48PendingFixture("two-wide.txt");
    const call = (id: string, header: string, question: string, options: string[]) => [
      JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name: "ask_user_question", arguments: { questions: [{ header, question, multiSelect: false, options: options.map((label) => ({ label })) }], waitForAnswer: false } }] } }),
      JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: id, toolName: "ask_user_question", content: [{ type: "text", text: "Question accepted; the answer will arrive as a user message." }], details: { accepted: true, requestId: id, status: "pending" }, isError: false } }),
    ].join("\n");
    const actual = call("actual", "Plan -", "Choose deployment target?", ["Staging", "Production"]);
    const decoy = call("decoy", "Plan", "- Choose deployment target?", ["Continue", "Cancel"]);
    const widget = (separator: string) => screen.replace(/\? Question pending[^\n]*\n[^\n]*\n[^\n]*\n/,
      `? 2 questions pending · 30m\n  Plan -${separator}Choose deployment target?\n[ Staging ]  [ Production ]  [ own answer\u2026 ]\n`);
    const read = (calls: string, separator: string) => parseInteractivePrompt("pi", widget(separator), null, false, openOmoAsks(calls));
    for (const separator of [" - ", " \u2014 "]) {
      expect(read(actual, separator), separator).toMatchObject({ agent: "omo", title: "Plan -", options: [{ label: "Staging" }, { label: "Production" }] });
      expect(read(`${actual}\n${decoy}`, separator), separator).toBeNull();
    }
    const cut = (separator: string) => screen.replace(/\? Question pending[^\n]*\n[^\n]*\n[^\n]*\n/,
      `? 2 questions pending · 30m\n  P - Deploy${separator}...\n[ Continue ]  [ Cancel ]  [ own answer\u2026 ]\n`);
    const cutActual = call("cut-actual", "P - Deploy", "Choose deployment target?", ["Continue", "Cancel"]);
    const cutDecoy = call("cut-decoy", "P", "Deploy - Choose another target?", ["Continue", "Cancel"]);
    for (const separator of [" - ", " \u2014 ", " -", " \u2014"]) {
      expect(parseInteractivePrompt("pi", cut(separator), null, false, openOmoAsks(`${cutActual}\n${cutDecoy}`)), separator).toBeNull();
    }
  });

  test("keeps a form dead under output that only looks like OmO task rows", () => {
    const open = openOmoAsks(omoPendingFixture("one.jsonl"));
    const screen = omoPendingFixture("one-wide.txt");
    const under = (rows: string) => parseInteractivePrompt("pi", screen.replace(/(❯\n─+\n)/, `$1${rows}`), null, false, open);
    const liveRow = omoTaskRows.split("\n")[0]!;
    expect(under(omoTaskRows)).not.toBeNull();
    for (const fake of [" ⠦ compiling…\n", " $ echo x|agent:explore background completed\n", `${liveRow}\n${" ordinary output\n".repeat(2)}`, `${liveRow}\n $ echo after\n`]) {
      expect(under(fake)).toBeNull();
    }
  });

  test("reads OmO waiting, typing, and review forms with extension status or task rows under their rule", () => {
    const withTail = (s: string, tail: string) => s.replace(footer, footer.replace(`${rule}\n`, `${rule}\n${tail}`));
    expect(parseInteractivePrompt("pi", withTail(first, omoTaskRows))).toMatchObject({ agent: "omo", kind: "question", title: "Question 1 of 2" });
    const extFirst = withTail(first, omoExtensionTail);
    expect(parseInteractivePrompt("pi", extFirst)).toMatchObject({ agent: "omo", kind: "question", title: "Question 1 of 2" });
    expect(parseInteractivePrompt("pi", `${extFirst}user@host:~/project$ `)).toBeNull();
    expect(parseInteractivePrompt("pi", extFirst.replace(omoExtensionTail, `${omoExtensionTail} ordinary output\n`.repeat(4)))).toBeNull();

    const typing = form(" → 표시 위치    월 한도    Submit\n 음성 사용량과 추정 비용을 어디에 보여줄까요?\n → 1. 설정 > 음성 입력 (추천)\n   Type your own answer...\n Your answer (enter to save, ↑↓ back to options, esc to discard)\n> 안녕\n Submit (0/2 answered) — Enter advances\n enter save and next  ↑↓ back to options  tab next question  esc discard\n");
    const review = form("   표시 위치 ✓    월 한도 ✓  → Submit\n Review your answers\n   표시 위치: 설정 > 음성 입력 (추천)\n   월 한도: 한도 없음\n\n Comment (optional; unanswered questions are reported)\n>\n Submit (2/2 answered)\n enter submit  ↑ review answers  shift+tab back  tab next question  esc back\n");
    for (const screen of [typing, review]) {
      const expected = parseInteractivePrompt("pi", screen);
      expect(expected).not.toBeNull();
      for (const tail of [omoExtensionTail, omoTaskRows]) {
        const extended = withTail(screen, tail);
        expect(parseInteractivePrompt("pi", extended)).toEqual(expected);
        expect(parseInteractivePrompt("pi", `${extended}$ `)).toBeNull();
      }
    }
  });

  test("keeps a call asked without waiting open until it is settled", () => {
    expect(openOmoAsks(asyncAsking).map((ask) => [ask.questions[0]!.header, ask.wait])).toEqual([["표시 위치", false]]);
    expect(pendingOmoAsk(asyncAsking)?.questions).toHaveLength(2);
    const settlement = JSON.stringify({ type: "custom", customType: "ask-user:settlement", data: { requestId: "call-1", status: "answered" } });
    expect(openOmoAsks(`${asyncAsking}\n${settlement}`)).toEqual([]);
    expect(openOmoAsks(`${asyncAsking}\n${record({ role: "user", content: [{ type: "text", text: "[Answer to question call-1]\n표시 위치: 설정" }] })}`)).toEqual([]);
    const refused = asyncAsking.replace(accepted("call-1"), record({ role: "toolResult", toolCallId: "call-1", content: [], details: {}, isError: true }));
    expect(openOmoAsks(refused)).toEqual([]);
  });

  // omo 5.1.19's widget for it at 120 columns, over its empty input box and its footer
  const widget = (box = "❯", after = "") => `● meanwhile

? Question pending (2 unanswered) · 30m
  표시 위치 — 음성 사용량과 추정 비용을 어디에 보여줄까요?
[ 설정 > 음성 입력 (추천) ]  [ 설정 + 사이드바 미터 ]  [ 상단 상태 표시줄 ]  [ 표시하지 않음 ]  [ own answer… ]
+1 more question
enter to answer · /answer · or just type your reply

 Todo
 [•] 사용량 표시
── • Running eval (3s • esc to interrupt) ${"─".repeat(80)}
${box}
${rule}${after}
~/work • main • 321K/1M (32.1%) (auto)                                         claude-opus-5-5:high
(😺 OmO Native) 🤖 2 mem just now
`;

  test("reads the widget of a question asked without waiting, by the session's open call", () => {
    const open = openOmoAsks(asyncAsking);
    // herdr may name the pane claude and report it at work: the session's open call is the evidence
    const prompt = parseInteractivePrompt("claude", widget(), null, false, open);
    expect(prompt).toMatchObject({
      agent: "omo", kind: "question", title: "Question 1 of 2", question: "음성 사용량과 추정 비용을 어디에 보여줄까요?",
      multi_select: false, custom_option_index: 4,
      steps: [{ label: "표시 위치", answered: false, current: true }, { label: "월 한도", answered: false, current: false }],
    });
    expect(labels(prompt)).toEqual(["설정 > 음성 입력 (추천)", "설정 + 사이드바 미터", "상단 상태 표시줄", "표시하지 않음"]);
    // a pending card validates answers but emits no steps until its form is opened and checked
    expect(answerKeys(prompt!, { option_index: 1 })).toEqual([]);
    expect(answerKeys(prompt!, { custom_text: "둘 다 보여줘" })).toEqual([]);
    for (const text of ["1", "2 please", "/answer", "!ls"]) expect(answerKeys(prompt!, { custom_text: text })).toEqual([]);
    const second = widget().replace("(2 unanswered)", "(1 unanswered)").replace(/  표시 위치 — .*\n\[.*\n\+1 more question\n/, "  월 한도 — 월 사용 한도를 둘까요?\n[ 한도 없음 ]  [ 월 $5 한도 ]  [ own answer… ]\n");
    expect(parseInteractivePrompt("claude", second, null, false, open)).toMatchObject({
      title: "Question 2 of 2", steps: [{ answered: true, current: false }, { answered: false, current: true }],
    });
  });

  test("no card for the widget without an open call, with text in the box, or with output under it", () => {
    const open = openOmoAsks(asyncAsking);
    expect(parseInteractivePrompt("claude", widget(), null, false, [])).toBeNull();
    // a call that waits has its form, never this widget
    expect(parseInteractivePrompt("claude", widget(), null, false, openOmoAsks(asking))).toBeNull();
    // a number typed now would join the text
    expect(parseInteractivePrompt("claude", widget("❯ 둘 다"), null, false, open)).toBeNull();
    expect(parseInteractivePrompt("claude", widget("❯", "\n$ echo after"), null, false, open)).toBeNull();
    expect(parseInteractivePrompt("claude", `${widget()}$ \n`, null, false, open)).toBeNull();
    expect(parseInteractivePrompt("claude", `${widget()}λ \n`, null, false, open)).toBeNull();
  });
});

describe("Claude's suggested next prompt", () => {
  // Claude Code 2.1.284 as herdr reads it with ANSI: the grey suggestion in the empty input box
  const RULE = "\u001b[0m\u001b[38;2;136;136;136m" + "─".repeat(60) + "\u001b[0m";
  const screen = (input: string, below = RULE) => [
    "\u001b[0m\u001b[38;2;255;255;255m● \u001b[0m표본 수집이 끝나면 알림이 오도록 걸어 두었습니다.",
    "",
    "\u001b[0m\u001b[38;2;153;153;153m✻ Worked for 2m 14s · done 오후 4:16\u001b[0m",
    RULE, input, below,
    "  \u001b[0m\u001b[38;5;6m[Opus 5.5 (1M context)]\u001b[0m\u001b[38;2;153;153;153m │ \u001b[0m\u001b[2m\u001b[38;2;153;153;153m⏱️  25h\u001b[0m",
    "  \u001b[0m\u001b[38;2;255;107;128m⏵⏵ bypass permissions on\u001b[0m",
  ].join("\r\n");
  const draftOf = (ansi: string, live = stripAnsi(ansi)) => claudeInputDraft(live, ansi);
  const clearableOf = (ansi: string, live = stripAnsi(ansi)) => claudeClearableDraft(live, ansi);

  test("reads the grey suggestion and ignores typed text, empty boxes, truecolor, tips, and non-live boxes", () => {
    for (const [input, expected] of [
      ["❯\u00a0\u001b[0m\u001b[2m아직 진행중이야?\u001b[0m", "아직 진행중이야?"],
      ["❯ \u001b[2;38;5;8mrun the tests again\u001b[0m", "run the tests again"],
      ["❯ \u001b[7mr\u001b[27m\u001b[2mun the tests\u001b[22m", "run the tests"],
    ] as const) expect(parseClaudeSuggestion(screen(input))).toBe(expected);

    for (const bad of [
      screen("❯\u00a0아직 진행중이야?"),
      screen("❯ \u001b[2m아직\u001b[0m 진행중"),
      screen("❯\u00a0"),
      screen('❯ \u001b[2mTry "how does <filepath> work?"\u001b[0m'),
      screen("❯ \u001b[38;2;153;153;153mnot a suggestion\u001b[0m"),
      screen("❯ \u001b[2mfirst line\u001b[0m", "  \u001b[2msecond line\u001b[0m"),
      "❯ \u001b[2mloose text\u001b[0m\nmore",
      screen("❯ \u001b[2mrun deploy --prod\u001b[0m", RULE + "\r\n\u001b[38;2;255;255;255m● quoted output\u001b[0m\r\n" + RULE + "\r\n! ls\r\n" + RULE),
      screen("❯ \u001b[7mr\u001b[27m"),
      screen("❯ \u001b[7mr\u001b[27mun"),
    ]) expect(parseClaudeSuggestion(bad)).toBeNull();
  });

  test("distinguishes user drafts from Claude's grey text, tips, cursor, and empty boxes", () => {
    for (const [ansi, expected] of [
      [screen("❯\u00a0아직 진행중이야?"), true],
      [screen("❯ \u001b[2m아직\u001b[0m 진행중"), true],
      [screen("❯ \u001b[7mr\u001b[27mun"), true],
      [screen("❯ \u001b[7mr\u001b[27m"), true],
      [screen("❯ first line", "  second line\r\n" + RULE), true],
      [screen("❯\u00a0\u001b[0m\u001b[2m아직 진행중이야?\u001b[0m"), false],
      [screen("❯ \u001b[7mr\u001b[27m\u001b[2mun the tests\u001b[22m"), false],
      [screen('❯ \u001b[2mTry "how does <filepath> work?"\u001b[0m'), false],
      [screen("❯ \u001b[2mfirst grey row\u001b[0m", "  \u001b[2msecond grey row\u001b[0m\r\n" + RULE), false],
      [screen("❯\u00a0"), false],
      [screen("❯ \u001b[7m \u001b[27m"), false],
      [screen("❯ \u001b[2m[Pasted text #1 +12 lines]\u001b[0m"), true],
      [screen("❯ \u001b[2m[Image #1]\u001b[0m"), true],
      [screen("❯ typed", "──── my-session ─"), true],
      ["❯ loose text\nmore", false],
    ] as const) expect(draftOf(ansi)).toBe(expected);
  });

  test("Claude's tip drawn without colors (NO_COLOR, #926) is no draft; other plain words are", () => {
    const plainRule = "\u2500".repeat(60);
    const colorless = (row: string) => ["", plainRule, row, plainRule, "  \u23f5\u23f5 auto mode on (shift+tab to cycle) \u00b7 \u2190 for agents"].join("\r\n");
    const tip = colorless('\u276f Try "how does <filepath> work?"');
    expect(draftOf(tip)).toBe(false);
    expect(claudeInputEmpty(stripAnsi(tip), tip)).toBe(true);
    expect(clearableOf(tip)).toBeNull();
    expect(draftOf(colorless('\u276f \u001b[7mT\u001b[27mry "how does <filepath> work?"'))).toBe(false);
    for (const typed of ['\u276f Try this instead', '\u276f Try "x" and more', '\u276f please Try "x"']) expect(draftOf(colorless(typed))).toBe(true);
    expect(draftOf(screen('\u276f Try "x"'))).toBe(true);
    expect(claudeInputDraft(stripAnsi(tip), null)).toBe(true);
  });

  test("Claude's IDE pill after the ❯ is no draft and hides no suggestion (#1096)", () => {
    const pill = (label: string) => `\u001b[38;2;71;130;200m[⧉ ${label}] \u001b[39m`;
    const grey = (text: string) => `\u001b[7m${text[0]}\u001b[27m\u001b[2m${text.slice(1)}\u001b[22m`;
    const read = (row: string) => {
      const ansi = screen(row);
      const live = stripAnsi(ansi);
      return { draft: claudeInputDraft(live, ansi), empty: claudeInputEmpty(live, ansi), clearable: claudeClearableDraft(live, ansi) };
    };
    const empty = { draft: false, empty: true, clearable: null };
    for (const row of [
      `❯ ${pill("1 line selected")}${grey('Try "refactor this function"')}`,
      `❯ ${pill("In src/foo.ts")}${grey('Try "refactor this function"')}`,
      `❯ ${pill("1 line selected")}\u001b[7m \u001b[27m`,
      `❯ ${pill("12 lines selected")}`,
      `❯ ${grey('Try "refactor this function"')}`,
    ]) expect(read(row)).toEqual(empty);
    expect(claudeInputDraft(stripAnsi(screen(`❯ ${pill("12 lines selected")}`)), null)).toBe(false);
    expect(read(`❯ ${pill("1 line selected")}hello there\u001b[7m \u001b[27m`)).toEqual({ draft: true, empty: false, clearable: "hello there " });
    expect(read(`❯ ${pill("In src/foo.ts")}\u001b[7mr\u001b[27mun`)).toEqual({ draft: true, empty: false, clearable: "run" });
    expect(parseClaudeSuggestion(screen(`❯ ${pill("3 lines selected")}${grey("run the tests again")}`))).toBe("run the tests again");
    expect(parseClaudeSuggestion(screen(`❯ ${pill("3 lines selected")}${grey('Try "refactor this function"')}`))).toBeNull();
    expect(parseClaudeSuggestion(screen(`❯ ${pill("3 lines selected")}typed`))).toBeNull();
    const restored = screen(`❯ ${pill("1 line selected")}run the tests`);
    expect(claudeRestoredDraft(stripAnsi(restored), restored, "run the tests")).toBe("run the tests");
    const plainRule = "\u2500".repeat(60);
    const colorless = (row: string) => ["", plainRule, row, plainRule, "  \u23f5\u23f5 auto mode on (shift+tab to cycle)"].join("\r\n");
    const tip = colorless('❯ [⧉ 1 line selected] \u001b[7mT\u001b[27mry "refactor this function"');
    expect(draftOf(tip)).toBe(false);
    expect(claudeInputEmpty(stripAnsi(tip), tip)).toBe(true);
    const typed = colorless("❯ [⧉ 1 line selected] Try this instead");
    expect(draftOf(typed)).toBe(true);
    expect(clearableOf(typed)).toBe("Try this instead");
  });

  test("OmO's box while it works, and the box a refusal shows", () => {
    const rule = "\u2500".repeat(60);
    const working = (row: string) => ["● earlier output", "\u2500\u2500 • Running eval (7s • esc to interrupt) " + "\u2500".repeat(40), row, rule,
      "~/workspace/app • main • 27.1% (auto)   claude-opus-5-5:medium"].join("\r\n");
    expect(claudeInputDraft(working("❯"), null)).toBe(false);
    expect(claudeInputEmpty(working("❯"), null)).toBe(true);
    expect(claudeInputDraft(working("❯ still typing"), null)).toBe(true);
    expect(claudeInputBoxText(working("❯ still typing"))).toBe("❯ still typing");
    expect(claudeInputDraft(["─ not a rule ─", "❯", rule].join("\r\n"), null)).toBe(true);

    for (const [text, expected] of [
      [[rule, "\u001b[2m! ls\u001b[0m", rule].join("\r\n"), "! ls"],
      [[rule, "❯ first line", "  second line", rule].join("\r\n"), "❯ first line\n  second line"],
      [["  more of a tall draft", rule, "  footer"].join("\r\n"), ""],
      ["no box here", ""],
      [[rule, `❯ ${"x".repeat(300)}`, rule].join("\r\n"), `❯ ${"x".repeat(198)}…`],
    ] as const) expect(claudeInputBoxText(text)).toBe(expected);
  });

  test("viewport and history colors count only when verified to show the live screen", () => {
    const colors = screen("❯ \u001b[2mrun the tests\u001b[0m");
    const live = stripAnsi(colors);
    const bottom = { offset_from_bottom: 0 };
    for (const [a, b, c, l1, expected] of [
      [bottom, bottom, colors, live, true],
      [{ offset_from_bottom: 12 }, bottom, colors, live, false],
      [bottom, { offset_from_bottom: 3 }, colors, live, false],
      [{ offset_from_bottom: 12 }, null, colors, live, false],
      [null, { offset_from_bottom: 12 }, colors, live, false],
      [bottom, null, colors, live, false],
      [null, null, colors, live, true],
      [null, null, "● older output\r\n" + colors, live, false],
      [bottom, bottom, colors, live.replace("run the tests", "run the test"), false],
    ] as const) expect(viewportShowsLive(a, b, c, l1, live)).toBe(expected);

    // without scroll from herdr, Claude's box counts from its top rule down (#4321)
    const shiftedColors = ["  - a caption row", "❯ an older prompt", colors].join("\r\n");
    const shiftedLive = ["    a caption row:", "", live].join("\r\n");
    expect(claudeBoxRows(shiftedLive)).not.toBeNull();
    expect(viewportShowsLive(null, null, shiftedColors, shiftedLive, shiftedLive)).toBe(false);
    expect(viewportShowsLive(null, null, shiftedColors, shiftedLive, shiftedLive, claudeBoxRows(shiftedLive))).toBe(true);
    expect(viewportShowsLive(null, null, "● older output\r\n" + shiftedColors, shiftedLive, shiftedLive, claudeBoxRows(shiftedLive))).toBe(false);
    expect(viewportShowsLive(null, null, shiftedColors.replace("run the tests", "run the test"), shiftedLive, shiftedLive, claudeBoxRows(shiftedLive))).toBe(false);
    const named = shiftedColors.replace("\u2500".repeat(10), "\u2500\u2500 main " + "\u2500".repeat(4));
    expect(named).not.toBe(shiftedColors);
    expect(viewportShowsLive(null, null, named, shiftedLive, shiftedLive, claudeBoxRows(shiftedLive))).toBe(false);

    // history's last rows lend colors only when unchanged live screen, colors included
    const changed = live.replace("run the tests", "run the test");
    const typed = screen("❯ run the tests");
    for (const [c1, c2, lives, expected] of [
      [colors, colors, [live, live], true],
      ["● older output\r\n" + colors, "● older output\r\n" + colors, [live, live], false],
      [colors, colors, [changed, live], false],
      [colors, colors, [live, changed], false],
      [colors, colors, [], false],
      [colors, typed, [live, live], false],
      [typed, colors, [live, live], false],
      [live, live, [live, live], false],
    ] as const) expect(historyEndShowsLive(c1, c2, lives)).toBe(expected);
  });

  test("bash mode, clipped boxes, and unverified viewports hold pending messages; clearable draft requires one verified row", () => {
    expect(draftOf(screen("! "))).toBe(true);
    expect(draftOf(screen("! echo unfinished"))).toBe(true);
    expect(draftOf(["  more of the draft", "  its last line", RULE, "  footer"].join("\r\n"))).toBe(true);
    const liveHalf = stripAnsi(screen("❯\u00a0half typed"));
    expect(claudeInputDraft(liveHalf, "\u001b[0m● earlier output\r\nmore of it")).toBe(true);
    expect(claudeInputDraft(liveHalf, screen("❯ \u001b[2man old suggestion\u001b[0m"))).toBe(true);
    expect(claudeInputDraft(stripAnsi(screen("❯ \u001b[2mrun the tests\u001b[0m")), null)).toBe(true);
    const empty = stripAnsi(screen("❯\u00a0"));
    expect(claudeInputDraft(empty, null)).toBe(false);
    expect(claudeInputDraft(empty, screen("❯ an old draft"))).toBe(false);

    expect(claudeClearableDraft(screen("❯  hello "), screen("❯  hello "))).toBe(" hello ");
    expect(claudeClearableDraft(screen("❯\u00a0hello\u00a0"), screen("❯\u00a0hello\u00a0"))).toBe("hello\u00a0");
    expect(claudeClearableDraft(screen("❯ hello "), screen("❯ hello"))).toBeNull();
    for (const [ansi, expected] of [
      [screen("❯ ㅔ"), "ㅔ"],
      [screen("❯\u00a0half typed\u00a0"), "half typed\u00a0"],
      [screen("❯ \u001b[7mr\u001b[27mun"), "run"],
      [screen("❯ \u001b[2mrun the tests\u001b[0m"), null],
      [screen("❯\u00a0"), null],
      [screen("❯ first line", "  second line\r\n" + RULE), null],
      [screen("! echo unfinished"), null],
      [screen("❯ [Pasted text #1 +12 lines]"), null],
      [["  more of the draft", RULE, "  footer"].join("\r\n"), null],
    ] as const) expect(clearableOf(ansi)).toBe(expected);
    expect(claudeClearableDraft(stripAnsi(screen("❯ half typed")), null)).toBeNull();
  });

  test("a box holding the chat's own last message is Claude's restored copy, everything else is not", () => {
    const restored = (ansi: string, sent: string | null) => claudeRestoredDraft(stripAnsi(ansi), ansi, sent);
    for (const [ansi, sent, expected] of [
      [screen("❯ run the tests"), "run the tests", "run the tests"],
      [screen("❯\u00a0run\u00a0the\u00a0tests"), "run the tests", "run the tests"],
      [screen("❯ a longer message that wrapped onto", "  its second row\r\n" + RULE), "a longer message that wrapped onto its second row", "a longer message that wrapped onto its second row"],
      [screen("❯ a longer message that wrapped in its mid", "  dle word\r\n" + RULE), "a longer message that wrapped in its middle word", "a longer message that wrapped in its middle word"],
      [screen("❯ run the tests edited"), "run the tests", null],
      [screen("❯ runthe tests"), "run the tests", null],
      [screen("❯ run  the tests"), "run the tests", null],
      [screen("❯ other words"), "run the tests", null],
      [screen("❯ \u001b[2mrun the tests\u001b[0m"), "run the tests", null],
      [screen("❯\u00a0"), "run the tests", null],
      [screen("! run the tests"), "run the tests", null],
      [screen("❯ [Pasted text #1 +12 lines]"), "[Pasted text #1 +12 lines]", null],
      [screen("❯ run the tests"), null, null],
      [screen("❯ run the tests"), "  ", null],
    ] as const) expect(restored(ansi, sent)).toBe(expected);
    const started = performance.now();
    expect(restored(screen("\u276f x", "\r\n".repeat(30) + RULE), `x${" ".repeat(30)}y`)).toBeNull();
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(claudeRestoredDraft(stripAnsi(screen("❯ run the tests")), null, "run the tests")).toBeNull();
  });

  test("remembers what the chat last sent a pane", () => {
    noteSubmitted("p_sent", "run the tests");
    expect(lastChatSubmitted("p_sent")).toBe("run the tests");
    expect(lastChatSubmitted("p_nothing")).toBeNull();
    noteSubmitted("p_sent", "another");
    expect(lastChatSubmitted("p_sent")).toBe("another");
  });
});

describe("the fallback card for a blocked pane no reader knows", () => {
  test("offers a numbered menu at the screen's end as options answered by their number", () => {
    const prompt = parseFallbackPrompt("gjc", `
 Apply these 3 file changes?
 src/a.ts, src/b.ts, src/c.ts

 › 1. Apply all
   2. Review each
   3. Discard

 ↵ choose · esc back
`);
    expect(prompt.kind).toBe("menu");
    expect(prompt.fallback).toBe(true);
    expect(prompt.question).toBe("Apply these 3 file changes?");
    expect(prompt.body).toBe("src/a.ts, src/b.ts, src/c.ts");
    expect(labels(prompt)).toEqual(["Apply all", "Review each", "Discard", "Enter", "Esc"]);
    expect(answerKeys(prompt, { option_index: 2 })).toEqual([{ text: "3" }]);
    expect(answerKeys(prompt, { option_index: 0 })).toEqual([{ text: "1" }]);
    expect(() => answerKeys(prompt, { custom_text: "no" })).toThrow();
  });

  test("offers Enter and Esc after the rows, for a program that reads a whole line", () => {
    const prompt = parseFallbackPrompt("gjc", "Pick a profile:\n1. Work\n2. Home\n\nEnter a number >\n");
    expect(labels(prompt)).toEqual(["Work", "Home", "Enter", "Esc"]);
    expect(answerKeys(prompt, { option_index: 1 })).toEqual([{ text: "2" }]);
    expect(answerKeys(prompt, { option_index: 2 })).toEqual([{ keys: ["enter"] }]);
    expect(answerKeys(prompt, { option_index: 3 })).toEqual([{ keys: ["esc"] }]);
  });

  test("reads GJC's unnumbered selection rows and answers with cursor navigation", () => {
    // gjc v0.18.7's custom-provider selector: active row uses the navigation cursor, other rows
    // start with two spaces, and the footer names Up/Down, Enter, and Esc.
    const compatibility = (selected: 0 | 1) => `
Step 1: Compatibility

${selected === 0 ? "❯" : " "} OpenAI-compatible
${selected === 1 ? "❯" : " "} Anthropic-compatible
[↑↓ to navigate, Enter to select, Esc to cancel]
`;
    const prompt = parseFallbackPrompt("gjc", compatibility(0));
    expect(prompt.kind).toBe("menu");
    expect(prompt.fallback).toBe(true);
    expect(labels(prompt)).toEqual(["OpenAI-compatible", "Anthropic-compatible", "Esc"]);
    expect(answerKeys(prompt, { option_index: 0 })).toEqual([{ keys: ["enter"] }]);
    expect(answerKeys(prompt, { option_index: 1 })).toEqual([{ keys: ["down"] }, { keys: ["enter"] }]);
    expect(answerKeys(prompt, { option_index: 2 })).toEqual([{ keys: ["esc"] }]);
    expect(parseFallbackPrompt("gjc", compatibility(1)).id).toBe(prompt.id);
    expect(parseFallbackPrompt("gjc", compatibility(1).replace("Anthropic-compatible", "Local endpoint")).id).not.toBe(prompt.id);

    const selectedSecond = parseFallbackPrompt("gjc", `
Step 4: Credential source

  Environment variable
❯ Paste API key
[↑↓ to navigate, Enter to select, Esc to go back]
`);
    expect(labels(selectedSecond)).toEqual(["Environment variable", "Paste API key", "Esc"]);
    expect(answerKeys(selectedSecond, { option_index: 0 })).toEqual([{ keys: ["up"] }, { keys: ["enter"] }]);
  });

  test("reads GJC's standard and outlined question selectors", () => {
    for (const footer of [
      "up/down navigate  enter select  esc cancel",
      "up/down navigate  enter select  ←/→ question  esc cancel",
      "↑/↓ select  enter  esc  PgUp/PgDn/Ctrl+u/d: question · Wheel: transcript",
      "↑/↓ select  enter  ←/→ question  esc  PgUp/PgDn/Ctrl+u/d: question · Wheel: transcript",
    ]) {
      const screen = `Choose an approach\n\n──────────────\n│❯ First     │\n│  Second    │\n──────────────\n\n${footer}\n\n──────────────\n`;
      const prompt = parseFallbackPrompt("gjc", screen);
      expect(labels(prompt)).toEqual(["First", "Second", "Esc"]);
      expect(answerKeys(prompt, { option_index: 1 })).toEqual([{ keys: ["down"] }, { keys: ["enter"] }]);
      expect(labels(parseFallbackPrompt("gjc", screen.replace("│  Second    │", "│  (1/12)    │")))).not.toContain("First");
      expect(labels(parseFallbackPrompt("gjc", `${screen}\n❯ message input\n`))).not.toContain("First");
    }
  });

  test("reads GJC Nerd Font question cursors without exposing transcript summaries as choices", () => {
    const dialog = `──────────────

Use read-only checks.

Which approach?

──────────────
│ Inspect now (Recommended) │
│  Clarify scope first       │
│  Other (type your own)     │
──────────────

 ↑/↓ select  enter  esc  PgUp/PgDn/Ctrl+u/d: question · Wheel: transcript

──────────────
`;
    const screen = `Earlier question summary\n├─  Inspect now\n└─  Clarify scope first\n\nWorking…\n${dialog}`;
    const prompt = parseFallbackPrompt("gjc", screen);
    expect(labels(prompt)).toEqual(["Inspect now (Recommended)", "Clarify scope first", "Other (type your own)", "Esc"]);
    expect(prompt.question).toBe("Which approach?");
    expect(prompt.body).toBe("Use read-only checks.");
    expect(answerKeys(prompt, { option_index: 1 })).toEqual([{ keys: ["down"] }, { keys: ["enter"] }]);
    const moved = parseFallbackPrompt("gjc", screen.replace("│ Inspect", "│  Inspect").replace("│  Clarify", "│ Clarify"));
    expect(moved.id).toBe(prompt.id);
    expect(answerKeys(moved, { option_index: 0 })).toEqual([{ keys: ["up"] }, { keys: ["enter"] }]);
    expect(labels(parseFallbackPrompt("claude", screen))).toEqual(["↑", "↓", "Enter", "Esc"]);
    expect(labels(parseFallbackPrompt("gjc", screen.replace("│ Inspect", "│  Inspect")))).toEqual(["↑", "↓", "Enter", "Esc"]);
  });

  test("does not infer GJC choices without the exact footer, a selected row, or the GJC agent", () => {
    const footer = "[↑↓ to navigate, Enter to select, Esc to cancel]";
    const generic = ["↑", "↓", "Enter", "Esc"];
    for (const [agent, screen] of [
      ["gjc", `Pick one:\n\nAlpha\nBeta\n${footer}\n`],
      ["gjc", `Pick one:\n❯ Alpha\n  Beta\n${footer}\n`],
      ["gjc", `Pick one:\n❯ Alpha\n  Beta\n↑/↓ to move · Enter to choose · Esc to cancel\n`],
      ["claude", `Pick one:\n\n❯ Alpha\n  Beta\n${footer}\n`],
    ] as const) expect(labels(parseFallbackPrompt(agent, screen))).toEqual(generic);
  });

  test("hashes a framed GJC question without the transcript or ticking status above it", () => {
    const dialog = "──────────────\n\nUse staging only.\n\nWhich approach?\n\n──────────────\n│❯ First     │\n│  Second    │\n──────────────\n\nup/down navigate  enter select  esc cancel\n\n──────────────\n";
    const first = parseFallbackPrompt("gjc", `Earlier output\n◷ 12h23m\n${dialog}`);
    const later = parseFallbackPrompt("gjc", `New output\n◷ 12h24m\n${dialog}`);
    expect(later.id).toBe(first.id);
    expect(first.question).toBe("Which approach?");
    expect(first.body).toBe("Use staging only.");
    expect(parseFallbackPrompt("gjc", dialog.replace("Use staging only.", "Use production.")).id).not.toBe(first.id);
    expect(parseFallbackPrompt("gjc", dialog.replace("Which approach?", "Delete everything?")).id).not.toBe(first.id);
    expect(parseFallbackPrompt("gjc", dialog.replace("Second", "Remove")).id).not.toBe(first.id);
    expect(parseFallbackPrompt("gjc", dialog.replace("│❯ First     │", "│  First     │").replace("│  Second    │", "│❯ Second    │")).id).toBe(first.id);
  });

  test("keeps approval details above a padded Markdown rule in a framed GJC title", () => {
    const dialog = (target: string) => `──────────────\n\n Delete ${target}.\n\n ────────── \n\n Proceed?\n\n❯ Yes\n  No\n\nup/down navigate  enter select  esc cancel\n\n──────────────\n`;
    const staging = parseFallbackPrompt("gjc", dialog("staging"));
    expect(staging.body).toBe("Delete staging.");
    expect(parseFallbackPrompt("gjc", dialog("production")).id).not.toBe(staging.id);
  });

  test("keeps the full GJC screen when a matching outer frame is absent", () => {
    for (const close of ["", "────"]) {
      const screen = (target: string) => `Delete ${target}.\n──────────────\n\nProceed?\n\n❯ Yes\n  No\n\nup/down navigate  enter select  esc cancel\n\n${close}\n`;
      expect(parseFallbackPrompt("gjc", screen("production")).id).not.toBe(parseFallbackPrompt("gjc", screen("staging")).id);
    }
  });

  test("titles a GJC selector with its own heading, not an earlier question on the screen", () => {
    const prompt = parseFallbackPrompt("gjc", "Delete your project?\nDone, it is kept.\n\nChoose a provider\n\n❯ Alpha\n  Beta\n[↑↓ to navigate, Enter to select, Esc to cancel]\n");
    expect(prompt.question).toBe("Choose a provider");
    expect(labels(prompt)).toEqual(["Alpha", "Beta", "Esc"]);
    expect(parseFallbackPrompt("gjc", "Earlier text\n\nWhich one?\nPick the safe one\n\n❯ Alpha\n  Beta\n[↑↓ to navigate, Enter to select, Esc to cancel]\n").question).toBe("Which one?");
  });

  test("answers a GJC selector whose labels start with numbers by moving, never by typing a number", () => {
    const prompt = parseFallbackPrompt("gjc", "Choose an approach\n\n❯ 1. Keep branch\n  2. Delete branch\nup/down navigate  enter select  esc cancel\n");
    expect(labels(prompt)).toEqual(["1. Keep branch", "2. Delete branch", "Esc"]);
    expect(answerKeys(prompt, { option_index: 1 })).toEqual([{ keys: ["down"] }, { keys: ["enter"] }]);
  });

  test("joins the lines the last row wraps onto into its label", () => {
    const prompt = parseFallbackPrompt("gjc", "Trust this folder?\n\n❯ 1. No, exit\n  2. Yes, trust folder and\n     allow all commands without asking\n\n Enter to confirm\n");
    expect(labels(prompt)).toEqual(["No, exit", "Yes, trust folder and allow all commands without asking", "Enter", "Esc"]);
  });

  test("reads no menu when the last row's wrapped label ends in its own letter key", () => {
    const prompt = parseFallbackPrompt("gjc", "Access?\n1. Read only\n2. Full access, every file and\n   command (f)\n\nEnter to select\n");
    expect(labels(prompt)).toEqual(["Enter", "Esc"]);
    expect(labels(parseFallbackPrompt("gjc", "Access?\n1. Cancel\n2. Full access (f)\n   Allows writing to every file\n\nType f, then Enter\n"))).toEqual(["Enter", "Esc"]);
  });

  test("takes the last line for a hint only when it names a way to choose", () => {
    const menu = (hint: string) => labels(parseFallbackPrompt("gjc", `Pick one:\n1. Alpha\n2. Beta\n\n${hint}\n`));
    // a plain Enter or Press asks for something else: a digit typed there is no answer
    for (const hint of ["Enter recovery code", "Enter your password", "Enter your phone number", "Press any key", "Enter to continue"]) {
      expect(menu(hint)).toEqual(["Enter", "Esc"]);
    }
    expect(labels(parseFallbackPrompt("gjc", "1. A\n2. B\nEnter recovery code\n"))).toEqual(["Enter", "Esc"]);
    for (const hint of ["Enter to select", "↵ choose · esc back", "Enter to confirm · Esc to cancel", "Enter a number", "Type 1-2", "↑/↓ to move", "Tab/arrows to navigate"]) {
      expect(menu(hint)).toEqual(["Alpha", "Beta", "Enter", "Esc"]);
    }
  });

  test("reads no menu unless its hint is the screen's last line, with only the last row's wrap above it", () => {
    for (const screen of [
      "Pick:\n1. Read only\n2. Full access\nEnter to select\nEnter recovery code ABCD\n",
      "Pick:\n1. Read only\n2. Full access\n\nEnter to select\nWaiting for the token\n",
      "Pick:\n  1. Read only\n  2. Full access\n  Saved.\nEnter to select\n",
      "Done:\n1. Read settings\n2. Load profiles\n   Profiles loaded\n   Enter to continue\nEnter recovery code ABCD\n",
      "Done:\n1. Load configuration\n2. Connect to account\n   Authentication required\n   Password:\nEnter password and press Enter\n",
      "Done:\n1. Load configuration\n2. Connect to account\n   Connected to example.com\n   Authentication required\n   Waiting\nEnter to continue\n",
      "My plan:\n\n1. Inspect files\n2. Remove backups\n\nPassword:\n",
      "Pick:\n1. A\n2. B\nEnter a number\nChoice: 2\n",
      "Access?\n1. Read only (r)\n2. Full access (f)\nType r or f, then Enter\n",
      "Pick\n1. One\n❯ \n2. Two\nEnter to select\n",
    ]) expect(labels(parseFallbackPrompt("gjc", screen))).toEqual(["Enter", "Esc"]);
    for (const [screen, expected] of [
      ["Access?\n1. Cancel\n2. Allow access to the\n   selected account number only\n\nEnter to select\n", ["Cancel", "Allow access to the selected account number only", "Enter", "Esc"]],
      ["Where?\n1. Here\n2. Allow the agent to\n   choose a directory\n\nEnter to select\n", ["Here", "Allow the agent to choose a directory", "Enter", "Esc"]],
      ["Retry?\n1. Never\n2. Retry with a maximum\n   attempt count: 3\n\nEnter to select\n", ["Never", "Retry with a maximum attempt count: 3", "Enter", "Esc"]],
      ["Pick a profile:\n1. Work\n2. Home\n   Enter a number >\n", ["Work", "Home", "Enter", "Esc"]],
    ] as const) expect(labels(parseFallbackPrompt("gjc", screen))).toEqual([...expected]);
  });

  test("keeps a wrapped label on its own row, since each row starts with its number", () => {
    const prompt = parseFallbackPrompt("gjc", "Trust this folder?\n\n❯ 1. No, exit and keep this folder\n     untrusted\n  2. Yes, trust folder\n  3. Yes, trust and allow hooks\n\n Enter to confirm\n");
    expect(labels(prompt)).toEqual(["No, exit and keep this folder untrusted", "Yes, trust folder", "Yes, trust and allow hooks", "Enter", "Esc"]);
    expect(answerKeys(prompt, { option_index: 1 })).toEqual([t("2")]);
  });

  test("guesses no options for an unnumbered menu, offering the keys its hint names", () => {
    const prompt = parseFallbackPrompt("claude", "Continue?\n\n  Yes\n❯ No\n  Later\n\n ↑/↓ to move · Enter to choose\n");
    expect(prompt).toMatchObject({ title: "Waiting for input", question: "Continue?" });
    expect(labels(prompt)).toEqual(["↑", "↓", "Enter", "Esc"]);
    expect(answerKeys(prompt, { option_index: 1 })).toEqual(keys("down"));
  });

  test("reads no menu or letters for an input box, quote, or trailing output", () => {
    for (const screen of [
      "Pick one\n\n  1. Deny\n❯ 2. Allow\n\n● Done.\n❯ \n",
      "> quoted example\n❯ Deny\n  Allow all\n",
      'The installer prints "Overwrite? (y/n)".\n❯ \n',
      "Done.\n❯ Explain why the installer asks (y/n)\n",
      "Use arrow functions in the patch.\nArrowhead metadata loaded\n",
    ]) expect(labels(parseFallbackPrompt("claude", screen))).toEqual(["Enter", "Esc"]);
  });

  test("without a menu, shows the screen's last lines and offers Enter and Esc", () => {
    const prompt = parseFallbackPrompt("codex", "Working on it\n\nPress any key to review the diff (q to quit)\n");
    expect(prompt.title).toBe("Waiting for input");
    expect(prompt.question).toBe("Press any key to review the diff (q to quit)");
    expect(prompt.body).toContain("Working on it");
    expect(labels(prompt)).toEqual(["Enter", "Esc"]);
    expect(answerKeys(prompt, { option_index: 0 })).toEqual([{ keys: ["enter"] }]);
    expect(answerKeys(prompt, { option_index: 1 })).toEqual([{ keys: ["esc"] }]);
  });

  test("offers a (y/n) question at the screen's end as Yes and No, typing the letter alone", () => {
    const prompt = parseFallbackPrompt("gjc", " config.json already exists.\n Overwrite it? (y/n)\n Press Enter to keep it, or Esc to abort\n");
    expect(prompt.question).toBe("Overwrite it? (y/n)");
    expect(labels(prompt)).toEqual(["Yes (y)", "No (n)", "Enter", "Esc"]);
    expect(prompt.own_text).toEqual({ title: { key: "Waiting for input" }, labels: { 0: { key: "Yes (y)" }, 1: { key: "No (n)" } } });
    expect(answerKeys(prompt, { option_index: 0 })).toEqual([{ text: "y" }]);
    expect(answerKeys(prompt, { option_index: 1 })).toEqual([{ text: "n" }]);
    expect(labels(parseFallbackPrompt("gjc", "Delete the branch? [Y/n] "))).toEqual(["Yes (y)", "No (n)", "Enter", "Esc"]);
  });

  test("offers no letters for a (y/n) only mentioned above the prompt", () => {
    const prompt = parseFallbackPrompt("codex", 'The installer prints "Overwrite config? (y/n)".\nIt then exits.\n\n› Ask Codex to do anything\n  100% context left\n');
    expect(labels(prompt)).toEqual(["Enter", "Esc"]);
  });

  test("takes the question from the line that asks it, not the hint below", () => {
    const prompt = parseFallbackPrompt("gjc", "Found 3 stale caches.\nClear them now?\nPress Enter to continue, Esc to skip\n");
    expect(prompt.question).toBe("Clear them now?");
    expect(prompt.body).toBe("Found 3 stale caches.\nPress Enter to continue, Esc to skip");
    expect(labels(prompt)).toEqual(["Enter", "Esc"]);
  });

  test("gives the same id to the same screen, and another to a changed one", () => {
    const screen = "Pick\n\n❯ 1. One\n  2. Two\n\n Enter to select\n";
    expect(parseFallbackPrompt("omo", screen).id).toBe(parseFallbackPrompt("omo", screen).id);
    expect(parseFallbackPrompt("omo", screen.replace("Two", "Three")).id).not.toBe(parseFallbackPrompt("omo", screen).id);
    const context = (command: string) => [`$ ${command}`, ...Array.from({ length: 14 }, (_, i) => `line ${i}`), "Run it?", "", "❯ 1. Yes", "  2. No", "", " Enter to select"].join("\n");
    expect(parseFallbackPrompt("gjc", context("rm -rf important")).id).not.toBe(parseFallbackPrompt("gjc", context("rm safe.tmp")).id);
    const keys = (command: string) => [`$ ${command}`, ...Array.from({ length: 18 }, (_, i) => `line ${i}`), "Proceed? (y/n)"].join("\n");
    expect(parseFallbackPrompt("gjc", keys("rm -rf important")).id).not.toBe(parseFallbackPrompt("gjc", keys("rm safe.tmp")).id);
    const footer = (end: string) => `Pick\n\n❯ 1. One\n  2. Two\n\n ${end}\n`;
    expect(parseFallbackPrompt("gjc", footer("Enter to select")).id).not.toBe(parseFallbackPrompt("gjc", footer("Enter to select · done")).id);
  });

  const underWorkingLine = (working: string, cursor = 0) => [
    working, "", "Run the tests?", "",
    ...["Yes", "No"].map((label, index) => `${index === cursor ? "❯" : " "} ${index + 1}. ${label}`),
    "", "Enter to select · ↑/↓ to navigate · Esc to cancel",
  ].join("\n");
  const idOf = (screen: string) => parseFallbackPrompt("claude", screen).id;

  test("keeps its id while only Claude's working line ticks", () => {
    // the spinner, the time and the token count move on every second; the prompt does not
    const first = parseFallbackPrompt("claude", underWorkingLine("✢ Tempering… (1m 55s · ↓ 10.0k tokens)"));
    expect(idOf(underWorkingLine("✻ Tempering… (1m 58s · ↓ 10.4k tokens)"))).toBe(first.id);
    expect(idOf(underWorkingLine("· Tempering… (2h 3m 1s · ↑ 1,204 tokens)"))).toBe(first.id);
    expect(idOf(underWorkingLine("* Running the tests… (5s · ↓ 12 tokens · esc to interrupt)"))).toBe(idOf(underWorkingLine("✶ Running the tests… (9s · ↓ 3.1k tokens · esc to interrupt)")));
    expect(first.body).toBe("✢ Tempering… (1m 55s · ↓ 10.0k tokens)");
    const keys = (working: string) => ["Apply the migration to the staging database", working, "Proceed? (y/n)"].join("\n");
    expect(idOf(keys("✢ Tempering… (5s · ↓ 1.0k tokens)"))).toBe(idOf(keys("✶ Tempering… (9s · ↓ 1.3k tokens)")));
    const asked = (working: string) => ["Pick one", "", "❯ 1. One", "  2. Two", working, "Enter to select"].join("\n");
    expect(idOf(asked("✢ Tempering… (5s · ↓ 1.0k tokens)"))).toBe(idOf(asked("✶ Tempering… (9s · ↓ 1.3k tokens)")));
  });

  test("keeps its id while only omp's status row ticks (#3412)", () => {
    // omp's status row under its panel, as omp 18.12.6 draws it: spinner, elapsed time, then the model, folder and context
    const row = (lead: string, model = "Ask fixture") => ` ${lead} · ⬢ ${model} · 🗑 …PsA/home/fixture · ◫ 5.7%/131K ⟲`;
    const underStatus = (status: string, cursor = 0) => [
      "Run the tests?", "",
      ...["Yes", "No"].map((label, index) => `${index === cursor ? "❯" : " "} ${index + 1}. ${label}`),
      "", "Enter to select · ↑/↓ to navigate · Esc to cancel", "", status,
    ].join("\n");
    const ompId = (screen: string) => parseFallbackPrompt("omp", screen).id;
    // the spinner and the elapsed time move every second; the question does not
    expect(ompId(underStatus(row("⠋ 6m 0s")))).toBe(ompId(underStatus(row("⠙ 6m 1s"))));
    expect(ompId(underStatus(row("⠸ 1h 2m 3s")))).toBe(ompId(underStatus(row("⠋ 0s"))));
    expect(ompId(underStatus(row("⠋ 6m 0s"), 0))).not.toBe(ompId(underStatus(row("⠋ 6m 0s"), 1)));
    expect(ompId(underStatus(row("⠋ 6m 0s")))).not.toBe(ompId(underStatus(row("⠋ 6m 0s", "Other model"))));
    // only the last line is omp's status row: one shaped like it inside the question is read as written
    const asking = (line: string) => [line, "", "❯ 1. Yes", "  2. No", "", "Enter to select · ↑/↓ to navigate · Esc to cancel"].join("\n");
    expect(ompId(asking(row("⠋ 1m 0s")))).not.toBe(ompId(asking(row("⠋ 2m 0s"))));
    const echoed = (status: string) => [status, "", "❯ 1. Yes", "  2. No", "", "Enter to select · ↑/↓ to navigate · Esc to cancel", "", status].join("\n");
    expect(ompId(echoed(row("⠋ 1m 0s")))).not.toBe(ompId(echoed(row("⠋ 2m 0s"))));
    // every status-line preset omp draws, as the repo's fixtures hold them: the spinner and time tick, the rest stays (#3416)
    const presets: [string, string, string][] = [
      ["unicode", " ⠸ 0s > ⬢ Approval fixture > 📁 …/cwd ▶──6%──╎─┃─", " ⠹ 1s > ⬢ Approval fixture > 📁 …/cwd ▶──6%──╎─┃─"],
      ["ascii", " / 0s > [M] Approval fixture > [D] …/cwd >--6%----:--|-", " - 1s > [M] Approval fixture > [D] …/cwd >--6%----:--|-"],
      ["nerd", "  ⠴ 0s   Approval fixture   …/cwd ──6%──", "  ⠦ 1m 2s   Approval fixture   …/cwd ──6%──"],
      ["box", "╭── ⠸ 1s > ⬢ Shape fixture > 🗑 …/cwd ▶──6%──", "╭── ⠹ 2s > ⬢ Shape fixture > 🗑 …/cwd ▶──6%──"],
    ];
    for (const [name, before, after] of presets) {
      expect(ompId(underStatus(before)), name).toBe(ompId(underStatus(after)));
      expect(ompId(underStatus(before)), name).not.toBe(ompId(underStatus(before.replace(/(Approval|Shape) fixture/, "Other model"))));
    }
    // the default preset with the user's context segment turned off: a braille frame and a time still tick, with no gauge
    const bare = (lead: string) => ` ${lead} · ⬢ Ask fixture · 🗑 …/home/fixture`;
    expect(ompId(underStatus(bare("⠋ 6m 0s")))).toBe(ompId(underStatus(bare("⠙ 6m 1s"))));
    expect(ompId(underStatus(bare("⠋ 6m 0s")))).not.toBe(ompId(underStatus(bare("⠋ 6m 0s").replace("Ask fixture", "Other model"))));
    for (const [before, after] of [["- 5s delay before production?", "- 30s delay before production?"], ["| 5s timeout", "| 30s timeout"]]) {
      expect(ompId(underStatus(before!)), before).not.toBe(ompId(underStatus(after!)));
    }
  });

  test("makes another card of anything else that changed, on a working line too", () => {
    const working = "✢ Tempering… (5s · ↓ 1.0k tokens)";
    expect(idOf(underWorkingLine("✢ Deleting staging… (5s · ↓ 1.0k tokens)"))).not.toBe(idOf(underWorkingLine("✢ Deleting production… (5s · ↓ 1.0k tokens)")));
    // the row the cursor is on: Enter would pick another one
    expect(idOf(underWorkingLine(working, 0))).not.toBe(idOf(underWorkingLine(working, 1)));
    expect(idOf(underWorkingLine(working))).not.toBe(idOf(underWorkingLine("✢ Tempering… (5s · ↓ 1.0k tokens · esc to interrupt)")));
    const keys = (target: string, time: string) => [`Delete ${target}`, ...Array.from({ length: 15 }, (_, i) => `detail ${i}`), `✢ Tempering… (${time} · ↓ 1.0k tokens)`, "Proceed? (y/n)"].join("\n");
    expect(idOf(keys("staging", "5s"))).toBe(idOf(keys("staging", "9s")));
    expect(idOf(keys("staging", "5s"))).not.toBe(idOf(keys("production", "9s")));
  });

  test("reads a line that is not known to be Claude's working line to the letter", () => {
    for (const [one, other, agent = "claude"] of [
      ["$ sleep 30s", "$ sleep 60s"],
      ["Waiting… (30s timeout)", "Waiting… (60s timeout)"],
      ["Tests passed (12s · 3 files)", "Tests passed (13s · 3 files)"],
      ["Tempering… (5s · ↓ 1.0k tokens)", "Tempering… (9s · ↓ 1.0k tokens)"],
      ["✢ Tempering (5s · ↓ 1.0k tokens)", "✢ Tempering (9s · ↓ 1.0k tokens)"],
      ["* Restart service… (5s)", "* Restart service… (300s)"],
      ["✢ Restarting… (5s · downtime)", "✢ Restarting… (300s · downtime)"],
      ["✢ Tempering… (5s · esc to interrupt)", "✢ Tempering… (9s · esc to interrupt)"],
      ["• Restart service (5s · downtime)", "• Restart service (300s · downtime)"],
      ["✢ Purchasing… (5s · 10 tokens)", "✢ Purchasing… (5s · 100000 tokens)"],
      ["• Purchase credits (5s · 10 tokens)", "• Purchase credits (5s · 100000 tokens)"],
      ["Budget: 10.0k tokens", "Budget: 90.0k tokens"],
      ["• Working (12s • esc to interrupt)", "• Working (47s • esc to interrupt)"],
      ["⠋ Thinking... (3s)", "⠹ Thinking... (9s)"],
      ["✢ Tempering… (5s · ↓ 1.0k tokens)", "✻ Tempering… (9s · ↓ 1.3k tokens)", "gjc"],
    ] as const) expect(parseFallbackPrompt(agent, underWorkingLine(one)).id).not.toBe(parseFallbackPrompt(agent, underWorkingLine(other)).id);
  });

  test("tells the working line from a line that holds its blanked form as text", () => {
    const about = (line: string) => ["Remove this exact line from the fixture?", line, "", "1. Yes", "2. No", "", "Enter a number, or Esc to cancel"].join("\n");
    expect(idOf(about("✢ Tempering… (55s · ↓ 10.0k tokens)"))).not.toBe(idOf(about("* Tempering… (<time> · <tokens>)")));
    expect(idOf(about("✢ Tempering… (55s · ↓ 10.0k tokens · esc to interrupt)"))).not.toBe(idOf(about("* Tempering… (<time> · <tokens> · esc to interrupt)")));
    const moved = (before: string[]) => [...before, "✢ Tempering… (55s · ↓ 10.0k tokens)", "", "1. Yes", "2. No", "", "Enter a number, or Esc to cancel"].join("\n");
    expect(idOf(moved(["Run it?"]))).not.toBe(idOf(moved(["Run it?", "Run it?"])));
  });

  test("keeps the marker of the selected row in the id, whatever the rows look like", () => {
    const rows = (selected: number, on: string, off: string, tail: string) =>
      ["Choose operation", ...["Delete all", "Cancel"].map((label, index) => `${index === selected ? on : off} ${label}${tail}`), "Use ↑/↓ then Enter"].join("\n");
    for (const [on, off, tail] of [
      ["•", "◦", " (5s · irreversible)"],
      ["*", "·", "…"],
      ["*", "·", "… (5s)"],
      ["*", "·", "… (5s · ↓ 1.0k tokens)"],
    ] as const) {
      expect(idOf(rows(0, on, off, tail))).not.toBe(idOf(rows(1, on, off, tail)));
    }
  });
});

describe("Claude's suggestion on a prompt poll", () => {
  async function stalledAnsiHerdr(status: string, run: (reads: string[]) => Promise<void>): Promise<void> {
    const reads: string[] = [];
    await withFakeUnixRpc((request) => {
      if (request.method === "session.snapshot") return { result: { snapshot: { panes: [{ pane_id: "p_1", agent: "claude", agent_status: status }], layouts: [] } } };
      if (request.method !== "pane.read") throw new Error(`unexpected fixture RPC: ${request.method}`);
      const format = (request.params as { format?: string } | undefined)?.format ?? "";
      reads.push(format);
      if (format === "text") return { result: { read: { text: "Done.\n\n────────\n❯ \n────────\n" } } };
      return undefined;
    }, (rpc) => withEnv({ HERDR_SOCKET: rpc.socketPath }, () => run(reads)), { prefix: "herdr-prompt-suggestion-" });
  }

  test.each([
    ["answers without it once its read is late, rather than waiting on herdr", "idle", ["text", "ansi"], 2_500],
    ["is not read while Claude works", "working", ["text"], 1_000],
  ] as const)("%s", async (_, status, expectedReads, limitMs) => {
    await stalledAnsiHerdr(status, async (reads) => {
      const url = new URL("http://127.0.0.1/api/pane/prompt?pane_id=p_1");
      const started = Date.now();
      const body = await (await handlePromptRequest(new Request(url), url))!.json();
      expect(body).toEqual({ prompt: null, suggestion: null, restored: null });
      expect(reads).toEqual([...expectedReads]);
      expect(Date.now() - started).toBeLessThan(limitMs);
    });
  }, 4_000);
});

describe("gjc's and omp's suggestion on a prompt poll", () => {
  const dim = (text: string) => `\u001b[0m\u001b[38;2;111;71;67m${text}\u001b[0m`;
  const SCREENS: Record<string, string> = {
    gjc: ["Done.", "", `╭${"─".repeat(40)}╮`, `│ > ${dim("open the PR")}${" ".repeat(25)} │`, `╰${"─".repeat(40)}╯`, ""].join("\r\n"),
    omp: ["Done.", "", " π > GPT-6.1 Sol > ▶─2%────", `╰─ \u001b[0m\u001b[38;2;95;102;115mopen the PR\u001b[0m`, ""].join("\r\n"),
  };

  async function suggestingHerdr(agent: string, status: string, offset: number | null, run: (reads: string[]) => Promise<void>, after: number | null | "fail" | "stall" = offset, screen = SCREENS[agent]!): Promise<void> {
    const reads: string[] = [];
    const scrollAt = (rows: number | null) => rows === null ? null : { offset_from_bottom: rows, max_offset_from_bottom: 100, viewport_rows: 40 };
    await withFakeUnixRpc((request) => {
      if (request.method === "session.snapshot") return { result: { snapshot: { panes: [{ pane_id: "p_1", agent, agent_status: status, scroll: scrollAt(offset) }], layouts: [] } } };
      if (request.method === "pane.get") {
        reads.push("scroll");
        if (after === "stall") return undefined;
        if (after === "fail") return { error: { code: "herdr_unavailable", message: "no answer" } };
        return { result: { pane: { pane_id: "p_1", agent, agent_status: status, scroll: scrollAt(after) } } };
      }
      if (request.method !== "pane.read") throw new Error(`unexpected fixture RPC: ${request.method}`);
      const format = (request.params as { format?: string } | undefined)?.format ?? "";
      reads.push(format);
      return { result: { read: { text: format === "ansi" ? screen : stripAnsi(screen) } } };
    }, (rpc) => withEnv({ HERDR_SOCKET: rpc.socketPath }, () => run(reads)), { prefix: "herdr-prompt-suggestion-" });
  }

  async function poll(): Promise<unknown> {
    const url = new URL("http://127.0.0.1/api/pane/prompt?pane_id=p_1");
    return (await handlePromptRequest(new Request(url), url))!.json();
  }

  test("asks where the viewport is only for a suggestion it would offer: an empty box costs the poll nothing more", async () => {
    const empty = ["Done.", "", `╭${"─".repeat(40)}╮`, `│ > ${" ".repeat(36)} │`, `╰${"─".repeat(40)}╯`, ""].join("\r\n");
    await suggestingHerdr("gjc", "done", 0, async (reads) => {
      expect(await poll()).toEqual({ prompt: null, suggestion: null, restored: null });
      expect(reads.at(-1)).toBe("ansi");
      expect(reads).not.toContain("scroll");
    }, 0, empty);
  });

  test("answers without a suggestion once the look at the viewport is late, rather than waiting on herdr", async () => {
    await suggestingHerdr("omp", "done", 0, async (reads) => {
      const started = Date.now();
      expect(await poll()).toEqual({ prompt: null, suggestion: null, restored: null });
      expect(reads.slice(-2)).toEqual(["ansi", "scroll"]);
      expect(Date.now() - started).toBeLessThan(2_500);
    }, "stall");
  }, 6_000);

  test("gjc with no status (herdr-core does not know it): its suggestion still; omp with none: not read", async () => {
    await suggestingHerdr("gjc", "unknown", 0, async () => {
      expect(await poll()).toEqual({ prompt: null, suggestion: "open the PR", restored: null });
    });
    await suggestingHerdr("omp", "unknown", 0, async (reads) => {
      expect(await poll()).toEqual({ prompt: null, suggestion: null, restored: null });
      expect(reads).not.toContain("ansi");
    });
  });

  for (const agent of ["gjc", "omp"]) {
    test(`${agent}: reads suggestion when live, skips when scrolled, failing, or working`, async () => {
      for (const offset of [0, null]) {
        await suggestingHerdr(agent, "done", offset, async (reads) => {
          expect(await poll()).toEqual({ prompt: null, suggestion: "open the PR", restored: null });
          expect(reads.slice(-2)).toEqual(["ansi", "scroll"]);
        });
      }
      for (const after of [3, "fail"] as const) {
        await suggestingHerdr(agent, "done", 0, async (reads) => {
          expect(await poll()).toEqual({ prompt: null, suggestion: null, restored: null });
          expect(reads.slice(-2)).toEqual(["ansi", "scroll"]);
        }, after);
      }
      for (const [status, offset] of [["working", 0], ["idle", 3]] as const) {
        await suggestingHerdr(agent, status, offset, async (reads) => {
          expect(await poll()).toEqual({ prompt: null, suggestion: null, restored: null });
          expect(reads).not.toContain("ansi");
        });
      }
    });
  }
});

describe("Claude's plan card on a prompt poll", () => {
  const SCREEN = "\nReady to code?\n\nHere is Claude's plan:\n4. The last step that fits the pane.\n\nClaude has written up a plan and is ready to execute. Would you like to proceed?\n\n❯ 1. Yes, auto-accept edits\n  2. Yes, manually approve edits\n  3. Tell Claude what to change\n     shift+tab to approve with this feedback\n";

  async function planHerdr(run: (transcript: string, planFile: string) => Promise<void>): Promise<void> {
    await withTempDir("herdr-prompt-plan-", async (root) => {
      const transcript = join(root, "claude", "projects", "-work", "0b8e6f0e-8d3f-4c1a-9a53-6c2b7a1d9e42.jsonl");
      const planFile = join(root, "claude", "plans", "mellow-purring-pike.md");
      writeFiles(root, {
        "claude/projects/-work/0b8e6f0e-8d3f-4c1a-9a53-6c2b7a1d9e42.jsonl": `${JSON.stringify({ type: "user", slug: "mellow-purring-pike" })}\n`,
        "claude/plans/mellow-purring-pike.md": "# Plan\n\n1. The first step, gone from the pane.\n4. The last step that fits the pane.\n",
      });
      await withFakeUnixRpc((request) => {
        if (request.method === "session.snapshot") return { result: { snapshot: { panes: [{ pane_id: "p_1", agent: "claude", agent_status: "blocked" }], layouts: [] } } };
        if (request.method !== "pane.read") throw new Error(`unexpected fixture RPC: ${request.method}`);
        return { result: { read: { text: SCREEN } } };
      }, (rpc) => withEnv({ HERDR_SOCKET: rpc.socketPath }, () => run(transcript, planFile)), { prefix: "herdr-prompt-plan-rpc-" });
    });
  }

  async function poll(claudeTranscript?: (paneId: string) => string | null, readOnly?: boolean, query = ""): Promise<InteractivePrompt | null> {
    const url = new URL(`http://127.0.0.1/api/pane/prompt?pane_id=p_1${query}`);
    const response = await handlePromptRequest(new Request(url), url, { claudeTranscript, readOnly });
    return ((await response!.json()) as { prompt: InteractivePrompt | null }).prompt;
  }

  test("takes the whole plan from Claude's plan file, with the screen's id and the plan's revision", async () => {
    await planHerdr(async (transcript, planFile) => {
      const screen = await poll();
      const filed = await poll((paneId) => paneId === "p_1" ? transcript : null);
      expect(screen).toMatchObject({ kind: "plan" });
      expect(screen?.plan_file).toBeUndefined();
      expect(screen?.body).not.toContain("The first step");
      expect(filed).toMatchObject({ kind: "plan", plan_file: planFile });
      expect(filed?.id.startsWith(`${screen!.id}.`)).toBe(true);
      expect(filed?.body).toContain("1. The first step, gone from the pane.");
    });
  }, 4_000);

  test.each([
    ["a watch-only requester", true, ""],
    ["a connection server's plan=0 ask", undefined, "&plan=0"],
  ] as const)("gives %s the screen's card, without the plan file's text or path", async (_, readOnly, query) => {
    await planHerdr(async (transcript) => {
      const screen = await poll();
      const watched = await poll(() => transcript, readOnly, query);
      expect(watched).toMatchObject({ kind: "plan", id: screen!.id });
      expect(watched?.plan_file).toBeUndefined();
      expect(watched?.body).not.toContain("The first step");
      expect(watched?.body).toContain("The last step that fits the pane.");
    });
  }, 4_000);

  test("a changed plan file is a new card, and an answer to the old one is refused", async () => {
    await planHerdr(async (transcript, planFile) => {
      const claudeTranscript = () => transcript;
      const before = await poll(claudeTranscript);
      writeFileSync(planFile, "# Plan\n\n1. A rewritten first step.\n4. The last step that fits the pane.\n");
      const after = await poll(claudeTranscript);
      expect(after?.id).not.toBe(before!.id);
      expect(after?.body).toContain("A rewritten first step.");
      const url = new URL("http://127.0.0.1/api/pane/prompt/answer");
      const response = await handlePromptRequest(new Request(url, { method: "POST", body: JSON.stringify({ pane_id: "p_1", prompt_id: before!.id, option_index: 0 }) }), url, { claudeTranscript });
      expect(response!.status).toBe(409);
      expect(((await response!.json()) as { error: { code: string } }).error.code).toBe("prompt_changed");
    });
  }, 4_000);

  test("keeps the screen's text when the session has no plan file", async () => {
    await planHerdr(async (transcript, planFile) => {
      rmSync(planFile);
      const prompt = await poll(() => transcript);
      expect(prompt?.plan_file).toBeUndefined();
      expect(prompt?.body).toContain("The last step that fits the pane.");
    });
  }, 4_000);
});

// Captured from pi 0.87.1 driving its own dialogs: the pane's footer stays under the dialog,
// so the hint is near the end of the screen without being it.
describe("pi's dialogs", () => {
  const FOOTER = "\n────────────────────────────────────────\n/tmp/app\n0.0%/215k (auto)                                        some-model • medium\n";
  const piScreen = (body: string) => `────────────────────────────────────────\n\n${body}\n────────────────────────────────────────${FOOTER}`;
  const MENU_HINT = " ↑↓ navigate  enter select  escape/ctrl+c cancel";
  const select = piScreen(" Allow dangerous command?\n\n → Allow once\n   Always allow\n   Block\n" + MENU_HINT);

  test("reads an extension's select as its options, in pi's own order", () => {
    const prompt = parseInteractivePrompt("pi", select)!;
    expect(prompt.kind).toBe("question");
    expect(prompt.question).toBe("Allow dangerous command?");
    expect(prompt.options.map((option) => option.label)).toEqual(["Allow once", "Always allow", "Block"]);
    expect(answerKeys(prompt, { option_index: 1 })).toEqual([{ keys: ["down"] }, { keys: ["enter"] }]);
    expect(answerKeys(prompt, { option_index: 2 })).toEqual([{ keys: ["down"] }, { keys: ["down"] }, { keys: ["enter"] }]);
  });

  // As OmO 5.1.40 drew its init-deep advisor: pi's widget, Escape named `esc`, a timeout ticking in the title
  test("reads OmO's select, which names Escape esc and counts down in its title", () => {
    const omo = (seconds: number, title = "Init-deep") => piScreen(` ${title} (${seconds}s)\n\n → Run now\n   Skip this time\n   Never in this project\n   Never anywhere\n ↑↓ navigate  enter select  esc/ctrl+c cancel`);
    const prompt = parseInteractivePrompt("pi", omo(9))!;
    expect(prompt.fallback).toBeUndefined();
    expect(prompt.question).toBe("Init-deep (9s)");
    expect(prompt.options.map((option) => option.label)).toEqual(["Run now", "Skip this time", "Never in this project", "Never anywhere"]);
    expect(answerKeys(prompt, { option_index: 2 })).toEqual([{ keys: ["down"] }, { keys: ["down"] }, { keys: ["enter"] }]);
    expect(parseInteractivePrompt("pi", omo(8))!.id).toBe(prompt.id);
    expect(parseInteractivePrompt("pi", omo(9, "Reindex"))!.id).not.toBe(prompt.id);
    const input = parseInteractivePrompt("pi", piScreen(" Branch name?\n\n>\n enter submit  esc/ctrl+c cancel"))!;
    expect(input.custom_option_index).toBe(0);
  });

  test("reads a confirm as an approval, and declines it by pressing No", () => {
    const prompt = parseInteractivePrompt("pi", piScreen(" Clear session?\n All messages will be lost.\n\n → Yes\n   No\n" + MENU_HINT))!;
    expect(prompt.kind).toBe("approval");
    expect(prompt.title).toBe("Clear session?");
    expect(prompt.question).toBe("All messages will be lost.");
    expect(prompt.options.map((option) => option.label)).toEqual(["Yes", "No"]);
    // measured on pi: pressing "No" answers the confirmation false, where Escape would leave
    // it unanswered, so the card's decline presses the row it shows
    expect(answerKeys(prompt, { option_index: 1 })).toEqual([{ keys: ["down"] }, { keys: ["enter"] }]);
  });

  // senpi asks a confirm as a select titled `${title}\n${message}`, so a timeout ticks at the end of the message
  test("keeps a timed confirm's card through its countdown, which ticks after its message", () => {
    const confirm = (seconds: number, message = "All messages will be lost.") => piScreen(` Clear session?\n ${message} (${seconds}s)\n\n → Yes\n   No\n ↑↓ navigate  enter select  esc/ctrl+c cancel`);
    const prompt = parseInteractivePrompt("pi", confirm(9))!;
    expect(prompt.kind).toBe("approval");
    expect(prompt.question).toBe("All messages will be lost. (9s)");
    expect(parseInteractivePrompt("pi", confirm(8))!.id).toBe(prompt.id);
    expect(parseInteractivePrompt("pi", confirm(9, "Only this tab is cleared."))!.id).not.toBe(prompt.id);
    // a narrow pane can wrap `(10s)` onto a line of its own where `(9s)` still fits
    const wrappedCount = piScreen(" Clear session?\n All messages will be lost.\n (10s)\n\n \u2192 Yes\n   No\n \u2191\u2193 navigate  enter select  esc/ctrl+c cancel");
    expect(parseInteractivePrompt("pi", wrappedCount)!.id).toBe(prompt.id);
  });

  // senpi's text input counts down in its title
  test("keeps a timed input's card through its countdown, which ticks after its title", () => {
    const input = (seconds: number, title = "Branch name?") => piScreen(` ${title} (${seconds}s)\n\n>\n enter submit  esc/ctrl+c cancel`);
    const prompt = parseInteractivePrompt("pi", input(9))!;
    expect(prompt.custom_option_index).toBe(0);
    expect(prompt.question).toBe("Branch name? (9s)");
    expect(parseInteractivePrompt("pi", input(8))!.id).toBe(prompt.id);
    expect(parseInteractivePrompt("pi", input(9, "Tag name?"))!.id).not.toBe(prompt.id);
    // as senpi wraps a title at 46 columns: the count alone on the last line, as the count is
    const narrow = (seconds: number, grace = 30) => piScreen(` Restart with a grace period of (${grace}s)\n before deploying? (${seconds}s)\n\n>\n enter submit  esc/ctrl+c cancel`);
    const alone = (seconds: number) => piScreen(` What should the new release branch be named?\n (${seconds}s)\n\n>\n enter submit  esc/ctrl+c cancel`);
    expect(parseInteractivePrompt("pi", alone(8))!.id).toBe(parseInteractivePrompt("pi", alone(9))!.id);
    expect(parseInteractivePrompt("pi", narrow(8))!.id).toBe(parseInteractivePrompt("pi", narrow(9))!.id);
    expect(parseInteractivePrompt("pi", narrow(9, 60))!.id).not.toBe(parseInteractivePrompt("pi", narrow(9))!.id);
  });

  test("lets the chat type an answer to a dialog that wants text", () => {
    const prompt = parseInteractivePrompt("pi", piScreen(" Branch name?\n\n>\n enter submit  escape/ctrl+c cancel"))!;
    expect(prompt.question).toBe("Branch name?");
    expect(prompt.custom_option_index).toBe(0);
    // the `>` line already owns the input: an Enter typed before the answer submits the dialog
    // empty, and the answer is left behind to be typed into pi's own prompt
    // the line is emptied first: text typed into it in the terminal would stay around the answer
    expect(answerKeys(prompt, { custom_text: "feat/x" })).toEqual([{ keys: ["ctrl+k"] }, { keys: ["ctrl+u"] }, { text: "feat/x" }, { keys: ["enter"] }]);
  });

  // The wrap as pi 0.87.1 draws it in a pane 46 columns wide: a row three columns in, its rest one.
  test("reads an option a narrow pane wrapped as one option, so a tap lands on the row it names", () => {
    const narrow = piScreen(" Where should this change go next?\n\n → Keep it on the staging environment for now\n and wait for review\n   Deploy to production\n   Cancel\n\n ↑↓ navigate  enter select  escape/ctrl+c\n cancel\n");
    const prompt = parseInteractivePrompt("pi", narrow)!;
    expect(prompt.options.map((option) => option.label)).toEqual(['Keep it on the staging environment for now and wait for review', "Deploy to production", "Cancel"]);
    expect(answerKeys(prompt, { option_index: 1 })).toEqual([{ keys: ["down"] }, { keys: ["enter"] }]);
    const second = piScreen(" Pick one\n\n → Cancel\n   Keep it on the staging environment for now\n and wait for review\n   Deploy to production\n\n ↑↓ navigate  enter select  escape/ctrl+c\n cancel\n");
    expect(parseInteractivePrompt("pi", second)!.options.map((option) => option.label)).toEqual(["Cancel", "Keep it on the staging environment for now and wait for review", "Deploy to production"]);
  });

  test("reads a confirm's wrapped message whole, under the dialog's own title", () => {
    const prompt = parseInteractivePrompt("pi", piScreen(" Delete the branch?\n This removes the local branch and its remote\n counterpart for good.\n\n → Yes\n   No\n\n ↑↓ navigate  enter select  escape/ctrl+c\n cancel\n"))!;
    expect(prompt.kind).toBe("approval");
    expect(prompt.title).toBe("Delete the branch?");
    expect(prompt.question).toBe("This removes the local branch and its remote counterpart for good.");
  });

  test("offers nothing once the dialog is answered, moved through, or never opened", () => {
    expect(parseInteractivePrompt("pi", select.replace("→ Allow once", "  Allow once").replace("   Always allow", " → Always allow"))).toBeNull();
    // an answered dialog leaves its hint on screen while pi carries on under it: the hint is
    // no longer near the end, so the card that was offered is withdrawn rather than reoffered
    expect(parseInteractivePrompt("pi", piScreen(" select -> Always allow\n" + MENU_HINT + "\n\n thinking\n more of the answer\n and yet more\n\n>" ))).toBeNull();
    // pi's own main prompt, and its slash palette: the palette ends in a row count rather than
    // this hint, and its rows are set out in two columns, which are commands, not answers
    expect(parseInteractivePrompt("pi", piScreen(""))).toBeNull();
    const palette = piScreen(" /model\n → settings                        Open settings menu\n   model                           Select model\n   tree                            Navigate session tree\n   (1/51)\n" + MENU_HINT);
    expect(parseInteractivePrompt("pi", palette)).toBeNull();
    // /tree navigates the session's branch, which the chat cannot undo: its hint says "↑/↓ move"
    expect(parseInteractivePrompt("pi", piScreen("   Session Tree\n  ↑/↓ move · ←/→ page · ctrl+←/→ branch · ctrl+x copy\n  Type to search:\n────────────────────────────────────────\n  an entry\n  (0/1)"))).toBeNull();
  });

  test("tells a dialog apart from another of the same shape", () => {
    const other = select.replace("Block", "Block and say why");
    expect(parseInteractivePrompt("pi", select)!.id).not.toBe(parseInteractivePrompt("pi", other)!.id);
    expect(parseInteractivePrompt("pi", select.replace("0.0%/215k (auto)", "12.3%/215k (auto)"))!.id).toBe(parseInteractivePrompt("pi", select)!.id);
  });

  test("reads a select, confirm and input over an extension's status line in pi's footer", () => {
    for (const stats of ["0.0%/215k (auto)", "$0.000 (sub) 0.0%/215k (auto)", "$0.000 0.0%/215k (auto)"]) {
      const withStatus = (screen: string) => `${screen.replace("0.0%/215k (auto)", stats)}worktree: main · usage 12%\n`;
      expect(labels(parseInteractivePrompt("pi", withStatus(select)))).toEqual(["Allow once", "Always allow", "Block"]);
      const confirm = parseInteractivePrompt("pi", withStatus(piScreen(" Clear session?\n All messages will be lost.\n\n → Yes\n   No\n" + MENU_HINT)));
      expect(confirm?.kind).toBe("approval");
      expect(labels(confirm)).toEqual(["Yes", "No"]);
      const input = parseInteractivePrompt("pi", withStatus(piScreen(" Branch name?\n\n>\n enter submit  escape/ctrl+c cancel")));
      expect(input?.custom_option_index).toBe(0);
      expect(labels(input)).toEqual(["Type your answer"]);
      expect(parseInteractivePrompt("pi", `${withStatus(select)}Some later output\nand more\n`)).toBeNull();
    }
  });
});

const PI_THINKING_HINT = "Enter to select · Ctrl+S to set as default · Escape/Ctrl+C to cancel";
function piThinking(at = 1, narrow = false, levels = ["off", "medium", "max"], query = ""): string {
  return ["Thinking Level", "", "Shift+Tab cycles thinking levels in-session", "", `> ${query}`, "",
    ...levels.map((level, index) => `${index === at ? "→" : " "} ${level === "medium" ? "✓" : " "} ${level}${narrow ? "" : `    ${level === "max" ? "Maximum reasoning · default" : "Reasoning description"}`}`), "",
    narrow ? "  Enter to\nselect ·\nCtrl+S to set\nas default ·\nEscape/Ctrl+C\nto cancel" : PI_THINKING_HINT,
    "────────────────────────────", "/tmp/fictional", "0.0%/215k (auto)",
  ].join("\n");
}

describe("pi's thinking selector", () => {
  test("separates current/default/highlight across widths and keeps cursor movement out of identity", () => {
    const wide = parseInteractivePrompt("pi", piThinking(2))!;
    const narrow = parseInteractivePrompt("pi", piThinking(2, true))!;
    expect(wide.question).toBe("Select thinking level (currently medium)");
    expect(wide.own_text).toEqual({ question: { key: "Select thinking level (currently {level})", vars: { level: "medium" } } });
    expect(wide.id).toBe(EARLIER_BRIDGE_CARD_ID);
    expect(wide.options[2]).toEqual({ label: "max", description: "Maximum reasoning · default" });
    expect(narrow.options).toEqual(["off", "medium", "max"].map((label) => ({ label, description: null })));
    expect(narrow.question).toBe(wide.question);
    expect(parseInteractivePrompt("pi", piThinking(0))!.id).toBe(wide.id);
    expect(answerKeys(wide, { option_index: 0 })).toEqual([{ keys: ["up"] }, { keys: ["up"] }, { keys: ["enter"] }]);
  });

  test("offers only visible levels, even a single supported or filtered row", () => {
    const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
    expect(labels(parseInteractivePrompt("pi", piThinking(4, true, levels)))).toEqual(levels);
    for (const query of ["", "max"]) {
      expect(labels(parseInteractivePrompt("pi", piThinking(0, true, ["max"], query)))).toEqual(["max"]);
    }
  });

  test("refuses empty, unknown, incomplete and stale drawings", () => {
    const screen = piThinking();
    for (const drawn of [
      piThinking(0, true, []), piThinking(0, true, ["unknown"]), screen.replace("Thinking Level", "Models"),
      screen.replace("> ", "search: "), screen.replace(PI_THINKING_HINT, "Enter to select"),
      screen.replace("→ ✓ medium", "  ✓ medium"), screen + "\nAnswer output\nMore output\n> next message",
      piThinking(1, true) + "\nAnswer output\nMore output\n> next message",
      screen.replace("    max", "    unknown"),
    ]) expect(parseInteractivePrompt("pi", drawn)).toBeNull();
  });

  test("reads the selector over an extension's status line in pi's footer", () => {
    for (const narrow of [false, true]) {
      for (const stats of ["0.0%/215k (auto)", "$0.000 (sub) 0.0%/215k (auto)", "$0.000 0.0%/215k (auto)"]) {
        const screen = `${piThinking(1, narrow).replace("0.0%/215k (auto)", stats)}\nworktree: main · usage 12%`;
        expect(labels(parseInteractivePrompt("pi", screen))).toEqual(["off", "medium", "max"]);
        expect(parseInteractivePrompt("pi", `${screen}\nAnswer output\nMore output`)).toBeNull();
      }
    }
  });
});

// Both screens captured from pi 0.87.1 running /model in a pane of its own, at 140 columns and
// at 46, with the catalogue already settled.
describe("pi's model list", () => {
  const FOOTER = "\n────────────────────────────────────────\n/tmp/app\n0.0%/215k (auto)                                        some-model • medium\n";
  const MODEL_HINT = " Enter to select · Ctrl+S to set as default · Escape/Ctrl+C to cancel";
  const wide = `────────────────────────────────────────

Only showing models from configured providers. Use /login to add providers.
>

→ ✓ vllm/Qwen/Qwen3.8-27B [lwsa-platform] · default
    vllm-flash/Qwen3.8-Flash-Next [lwsa-platform]
Could not refresh llama.cpp; showing cached models.
${MODEL_HINT}
────────────────────────────────────────${FOOTER}`;

  test("reads the catalogue, navigates from the cursor, and voids half-drawn rows", () => {
    const prompt = parseInteractivePrompt("pi", wide)!;
    expect(prompt).toMatchObject({ kind: "question", question: "Select model (currently vllm/Qwen/Qwen3.8-27B [lwsa-platform])" });
    expect(labels(prompt)).toEqual(["vllm/Qwen/Qwen3.8-27B [lwsa-platform] · default", "vllm-flash/Qwen3.8-Flash-Next [lwsa-platform]"]);
    expect(prompt.options.length).toBe(2);
    expect(answerKeys(prompt, { option_index: 1 })).toEqual(keys("down", "enter"));

    const moved = parseInteractivePrompt("pi", wide.replace("→ ✓ vllm/Qwen/Qwen3.8-27B [lwsa-platform] · default\n    vllm-flash/Qwen3.8-Flash-Next [lwsa-platform]", "  ✓ vllm/Qwen/Qwen3.8-27B [lwsa-platform] · default\n→ vllm-flash/Qwen3.8-Flash-Next [lwsa-platform]"))!;
    expect(moved.question).toBe("Select model (currently vllm/Qwen/Qwen3.8-27B [lwsa-platform])");
    expect(answerKeys(moved, { option_index: 0 })).toEqual(keys("up", "enter"));

    for (const invalid of [
      wide.replace("Could not refresh llama.cpp; showing cached models.", "    another-model [provider-"),
      `────────────────────────\n\n>\n\n→ ✓ vllm/Qwen/Qwen3.8-27B [lwsa-\n    vllm-flash/Qwen3.8-Flash-Next\n${MODEL_HINT}\n────────────────────────${FOOTER}`,
      wide.replace("    vllm-flash/Qwen3.8-Flash-Next [lwsa-platform]\n", ""),
      wide.replace("→ ✓ vllm/Qwen", "  ✓ vllm/Qwen"),
      `${wide}\nSome later output\nand more`,
    ]) expect(parseInteractivePrompt("pi", invalid)).toBeNull();
  });

  // Captured from pi 0.87.1 running /model in a 46-column pane
  const narrow = "──────────────────────────────\n\nOnly showing models from configured providers.\nUse /login to add providers.\n>\n\n→ ✓ vllm-flash/Qwen3.8-Flash-Next\n[lwsa-platform] · default\n    vllm/Qwen/Qwen3.8-27B [lwsa-platform]\n\n  Model Name: qwen-3-8-flash\n\n  Refreshing model catalogs…\n\n  Enter to select · Ctrl+S to set as default ·\nEscape/Ctrl+C to cancel\n──────────────────────────────\n/tmp/pn\n0.0%/215k (auto)  vllm-flash/Qwen3.8-Flash-Nex\n";
  const login = "──────────────────────────────\n\n Login\n\n Choose how to sign in.\n\n → Sign in with an account\n   Sign in with an API key\n\n ↑↓ navigate  enter select  escape/ctrl+c\n cancel\n──────────────────────────────\n/tmp/pr\n0.0%/215k (auto)  vllm-flash/Qwen3.8-Flash-Nex\n";

  test("reads wrapped phone-width catalogue and login dialog, stops at notes, and goes stale when buried", () => {
    const prompt = parseInteractivePrompt("pi", narrow)!;
    expect(prompt).not.toBeNull();
    expect(labels(prompt)).toEqual(["vllm-flash/Qwen3.8-Flash-Next [lwsa-platform] · default", "vllm/Qwen/Qwen3.8-27B [lwsa-platform]"]);
    expect(prompt.question).toBe("Select model (currently vllm-flash/Qwen3.8-Flash-Next [lwsa-platform])");
    expect(answerKeys(prompt, { option_index: 1 })).toEqual(keys("down", "enter"));
    expect(prompt.options.some((option) => /Model Name|Refreshing/i.test(option.label))).toBe(false);
    expect(parseInteractivePrompt("pi", `${narrow}Some later output\nand more\n`)).toBeNull();

    const loginPrompt = parseInteractivePrompt("pi", login)!;
    expect(loginPrompt).not.toBeNull();
    expect(labels(loginPrompt)).toEqual(["Sign in with an account", "Sign in with an API key"]);
    expect(answerKeys(loginPrompt, { option_index: 1 })).toEqual(keys("down", "enter"));
    expect(parseInteractivePrompt("pi", `${login}Some later output\nand more\n`)).toBeNull();
  });

  // As pi 1.4.0 drew /model in a 68-column pane with a usage extension's `ctx.ui.setStatus`: pi
  // joins every status into a third footer line under the meter, truncated rather than wrapped.
  const status = `────────────────────────────────────────────────────────────────────

Only showing models from configured providers. Use /login to add
providers.

>

→ ✓ claude-opus-5-5 [pi-claude-cli] · default
    gpt-4.1 [openai]
    gpt-4o [openai]
  (1/58)

  Model Name: Claude Opus 5.5

  Model catalogs refreshed.

  Enter to select · Ctrl+S to set as default · Escape/Ctrl+C to
cancel
────────────────────────────────────────────────────────────────────
~/app (main)
↑52 ↓5.3k R460k W33k CH98.9% $0.461 (sub) 3.7%/1.0M (auto)  claude-o
Claude: 5h 12% (4h 4m) · 7d 12% (6d 8h) | Codex: 5h 0% (4h 55m) ·...
`;

  test("reads the list over an extension's status line in pi's footer", () => {
    const prompt = parseInteractivePrompt("pi", status)!;
    expect(prompt).not.toBeNull();
    expect(prompt.question).toBe("Select model (currently claude-opus-5-5 [pi-claude-cli])");
    expect(labels(prompt)).toEqual(["claude-opus-5-5 [pi-claude-cli] · default", "gpt-4.1 [openai]", "gpt-4o [openai]"]);
    // the status line is allowed only under the stats line: output under the footer still buries the list
    expect(parseInteractivePrompt("pi", `${status}Some later output\nand more\n`)).toBeNull();
    expect(parseInteractivePrompt("pi", status.replace(/\n↑52 .*\n/, "\nprogress 50%/100 done\n"))).toBeNull();
    const under = (line: string) => status.replace(/Claude: 5h.*\n$/, `${line}\n`);
    for (const prompt of ["❯ a new message", "› next", "> next", "$ ", "# ", "user@host:~/app$", "user@host ~/app (main)>", "➜  app git:(main)"]) {
      expect(parseInteractivePrompt("pi", under(prompt))).toBeNull();
    }
    // output that only starts like the stats line, or a stats line without pi's folder line above it, is not pi's footer
    for (const stats of ["$1 total", "↑2 items", "R3 rows", "CH5 done", "10 %/100"]) {
      expect(parseInteractivePrompt("pi", status.replace(/\n↑52 .*\n/, `\n${stats}\n`))).toBeNull();
    }
    expect(parseInteractivePrompt("pi", status.replace("~/app (main)\n", "build finished\n"))).toBeNull();
    for (const shown of ["$0.42 today", "#1234 open", "usage 12%"]) expect(parseInteractivePrompt("pi", under(shown))).not.toBeNull();
    // a narrow pane cuts the stats line before its meter, as pi cuts that line at 48 columns
    const narrow = status.replace("$0.461 (sub) 3.7%/1.0M (auto)  claude-o", "$0.461 (sub) 3.7...");
    expect(labels(parseInteractivePrompt("pi", narrow))).toEqual(labels(parseInteractivePrompt("pi", status)));
    for (const stats of ["$0.000 (sub) 0.0%/1.0M (auto)", "$0.000 0.0%/200k", "$0.000 (sub) ?/200k"]) {
      expect(labels(parseInteractivePrompt("pi", status.replace(/\n↑52 .*\n/, `\n${stats}\n`)))).toEqual(labels(prompt));
    }
    for (const stats of ["$0.000 total", "$0.000 (sub) progress 50%/100 done"]) {
      expect(parseInteractivePrompt("pi", status.replace(/\n↑52 .*\n/, `\n${stats}\n`))).toBeNull();
    }
    expect(parseInteractivePrompt("pi", status.replace(/\n↑52 .*\n/, "\n0.0%/200k (auto)\n"))).not.toBeNull();
    expect(parseInteractivePrompt("pi", status.replace(/\n↑52 .*\n/, "\n?/200k\n"))).not.toBeNull();
  });
});

// Claude Code 2.1.290 running /model in a pane of its own, captured at 120 columns, at 46 by 40
// and at 46 by 24. The list held twelve models; the twelfth was never drawn in a capture, so
// the fixtures that draw a window stop at the eleventh and count it.
const CLAUDE_MODELS: [name: string, said: string][] = [
  ["Default (recommended)", "Fable 5.1"], ["Opus 5.5", "For complex work and everyday tasks"], ["Fable 5.1", "For your toughest challenges"],
  ["Sonnet 5.5", "Most efficient for simpler tasks"], ["Haiku 4.5", "Fastest for quick answers"], ["Sonnet 5", "Efficient for routine tasks"],
  ["Opus 5", "Best for everyday, complex tasks"], ["Fable 5", "Most capable for your hardest and longest-running tasks"],
  ["Opus 4.8", "Best for everyday, complex tasks"], ["Opus 4.7", "Best for everyday, complex tasks"], ["Opus 4.6", "Best for everyday, complex tasks"],
];
const CLAUDE_MODEL_HINT = "  Enter to set as default · s to use this session only · Esc to cancel";
/** after Esc in the terminal: Claude says what it kept and has its input box back */
const CLAUDE_MODEL_CLOSED = `❯ /model\n  ⎿  Kept model as Opus 5.5\n\n${"─".repeat(60)}\n❯ \n${"─".repeat(60)}\n  [Opus 5.5] │ app git:(main)\n  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents\n`;
/**
 * The cursor's column holds `↑` or `↓` on the window's first and last row when the
 * list goes on beyond it, and the effort line under the rows follows the cursor.
 */
function claudeModelList(at: number, from = 0, shown = 10, hint = CLAUDE_MODEL_HINT): string {
  const window = CLAUDE_MODELS.slice(from, from + shown);
  const below = 12 - from - window.length;
  const rows = window.map(([name, said], index) => {
    const row = from + index;
    const mark = row === at ? "❯" : index === 0 && from > 0 ? "↑" : index === window.length - 1 && below > 0 ? "↓" : " ";
    return `  ${mark} ${`${row + 1}.`.padEnd(3)} ${`${name}${row === 1 ? " ✔" : ""}`.padEnd(21)}  ${said}`;
  });
  return [
    "❯ /model", "", "─".repeat(120), "  Select model",
    "  Switch between Claude models. Your pick becomes the default for new sessions. For other/previous model names,",
    "  specify with --model.", "", ...rows, ...(below > 0 ? [`     … +${below} model${below === 1 ? "" : "s"}`] : []), "",
    at === 4 ? "  ○ Effort not supported for Haiku 4.5" : at === 2 ? "  ● High effort (default) ←/→ to adjust" : "  ◐ Medium effort (default) ←/→ to adjust",
    "", hint, "",
  ].join("\n");
}

describe("Claude Code's model list", () => {
  test("reads the rows it draws, naming the model in use and counting the ones it holds back", () => {
    const captured = `❯ /model

${"─".repeat(120)}
  Select model
  Switch between Claude models. Your pick becomes the default for new sessions. For other/previous model names,
  specify with --model.

    1.  Default (recommended)  Fable 5.1
  ❯ 2.  Opus 5.5 ✔             For complex work and everyday tasks
    3.  Fable 5.1              For your toughest challenges
    4.  Sonnet 5.5             Most efficient for simpler tasks
    5.  Haiku 4.5              Fastest for quick answers
    6.  Sonnet 5               Efficient for routine tasks
    7.  Opus 5                 Best for everyday, complex tasks
    8.  Fable 5                Most capable for your hardest and longest-running tasks
    9.  Opus 4.8               Best for everyday, complex tasks
  ↓ 10. Opus 4.7               Best for everyday, complex tasks
     … +2 models

  ◐ Medium effort (default) ←/→ to adjust

  Enter to set as default · s to use this session only · Esc to cancel
`;
    expect(claudeModelList(1)).toBe(captured);
    const prompt = parseInteractivePrompt("claude", captured)!;
    expect(prompt).toMatchObject({ agent: "claude", kind: "question", title: "", body: null, multi_select: false, custom_option_index: null });
    expect(prompt.question).toBe("Select model for this session (currently Opus 5.5). 2 more models are listed in the terminal.");
    expect(prompt.options).toEqual(CLAUDE_MODELS.slice(0, 10).map(([label, description]) => ({ label, description })));
    // herdr reports the pane idle while the list waits: no other agent's reader takes it for its own
    for (const agent of ["codex", "omp", "pi", "omo", ""]) expect(parseInteractivePrompt(agent, captured)).toBeNull();
  });

  test("is one card wherever the cursor stands, whatever effort the row under it would run at", () => {
    const first = parseInteractivePrompt("claude", claudeModelList(1))!;
    for (const at of [0, 2, 4, 9]) expect(parseInteractivePrompt("claude", claudeModelList(at))!.id).toBe(first.id);
  });

  test("reads a window further down the list, and the last row with the cursor on it", () => {
    const scrolled = claudeModelList(10, 1);
    expect(scrolled).toContain("  ↑ 2.  Opus 5.5 ✔             For complex work and everyday tasks\n");
    expect(scrolled).toContain("  ❯ 11. Opus 4.6               Best for everyday, complex tasks\n     … +1 model\n");
    const prompt = parseInteractivePrompt("claude", scrolled)!;
    expect(labels(prompt)).toEqual(CLAUDE_MODELS.slice(1, 11).map(([name]) => name));
    expect(prompt.question).toBe("Select model for this session (currently Opus 5.5). 2 more models are listed in the terminal.");
    expect(parseInteractivePrompt("claude", claudeModelList(1, 1))!.id).toBe(prompt.id);
    expect(prompt.id).not.toBe(parseInteractivePrompt("claude", claudeModelList(1))!.id);
    expect(parseInteractivePrompt("claude", claudeModelList(4, 2))!.question).toBe("Select model for this session. 3 more models are listed in the terminal.");
  });

  test("reads the list by family that another session drew, with nothing held back", () => {
    // captured from the same Claude Code a few minutes apart: five rows, the name in what a row says
    const families = `   Select model
   Switch between Claude models. Your pick becomes the default for new sessions. For other/previous model names,
   specify with --model.

   ❯ 1. Default (recommended) ✔  Opus 5.5 · Best for everyday, complex tasks
     2. Opus                     Opus 5.5 · Best for everyday, complex tasks
     3. Fable                    Fable 5.1 · Most capable for your hardest and longest-running tasks
     4. Sonnet                   Sonnet 5.5 · Efficient for routine tasks
     5. Haiku                    Haiku 4.5 · Fastest for quick answers

   ◐ Medium effort (default) ←/→ to adjust

   Enter to set as default · s to use this session only · Esc to cancel
`;
    const prompt = parseInteractivePrompt("claude", families)!;
    expect(prompt.question).toBe("Select model for this session (currently Default)");
    expect(prompt.options).toEqual([
      { label: "Default (recommended)", description: "Opus 5.5 · Best for everyday, complex tasks" },
      { label: "Opus", description: "Opus 5.5 · Best for everyday, complex tasks" },
      { label: "Fable", description: "Fable 5.1 · Most capable for your hardest and longest-running tasks" },
      { label: "Sonnet", description: "Sonnet 5.5 · Efficient for routine tasks" },
      { label: "Haiku", description: "Haiku 4.5 · Fastest for quick answers" },
    ]);
  });

  // 46 columns by 24 lines, the pane a phone leaves: the title has scrolled off the top, Claude
  // draws five rows of the twelve, and what a row says wraps under itself
  const PHONE = `  becomes the default for new sessions. For
  other/previous model names, specify with
  --model.

    1.  Default (recommended)  Fable 5.1
  ❯ 2.  Opus 5.5 ✔             For complex
                               work and
                               everyday
                               tasks
    3.  Fable 5.1              For your
                               toughest
                               challenges
    4.  Sonnet 5.5             Most
                               efficient for
                               simpler
                               tasks
  ↓ 5.  Haiku 4.5              Fastest for
                               quick answers
     … +7 models

  ◐ Medium effort (default) ←/→ to adjust

  Enter to set as default · s to use this
  session only · Esc to cancel
`;

  test("reads the list off a phone's pane, with its title scrolled off and its rows wrapped", () => {
    const prompt = parseInteractivePrompt("claude", PHONE)!;
    expect(prompt.question).toBe("Select model for this session (currently Opus 5.5). 7 more models are listed in the terminal.");
    expect(prompt.options).toEqual(CLAUDE_MODELS.slice(0, 5).map(([label, description]) => ({ label, description })));
    // the same pane 40 lines tall draws ten rows, and cuts the one word longer than its column:
    // it stays cut as the pane shows it, since a line that fills its column says nothing of a space
    const cut = `    7.  Opus 5                 Best for
                               everyday,
                               complex tasks
  ❯ 8.  Fable 5                Most capable
                               for your
                               hardest and
                               longest-runni
                               ng tasks
    9.  Opus 4.8               Best for
                               everyday,
                               complex tasks
  ↓ 10. Opus 4.7               Best for
                               everyday,
                               complex tasks
     … +2 models

  ● High effort (default) ←/→ to adjust

  Enter to set as default · s to use this
  session only · Esc to cancel
`;
    expect(parseInteractivePrompt("claude", cut)!.options).toEqual(CLAUDE_MODELS.slice(6, 10).map(([label, description]) => ({ label, description: description.replace("longest-running", "longest-runni ng") })));
  });

  test("picks with s, the key for this session only, and never with Enter", () => {
    const prompt = parseInteractivePrompt("claude", claudeModelList(1))!;
    expect(answerKeys(prompt, { option_index: 1 })).toEqual([t("s")]);
    expect(answerKeys(prompt, { option_index: 4 })).toEqual(keys("down", "down", "down", t("s")));
    expect(answerKeys(prompt, { option_index: 0 })).toEqual(keys("up", t("s")));
    expect(answerKeys(parseInteractivePrompt("claude", claudeModelList(10, 1))!, { option_index: 7 })).toEqual(keys("up", "up", t("s")));
    expect(() => answerKeys(prompt, { custom_text: "opus" })).toThrow();
    expect(() => answerKeys(prompt, { option_index: 10 })).toThrow();
  });

  test("offers no card for a list that is not waiting, or that names no key for this session", () => {
    const wrapped = claudeModelList(1).replace(CLAUDE_MODEL_HINT, "  Enter to set as\n  default · s to use\n  this session\n  only · Esc to\n  cancel");
    for (const s of [CLAUDE_MODEL_CLOSED, `${claudeModelList(1)}Some later output\nand more\n`, claudeModelList(1, 0, 10, "  Enter to set as default · Esc to cancel"), claudeModelList(1, 0, 10, "  Enter to confirm · Esc to cancel")]) {
      expect(parseInteractivePrompt("claude", s)).toBeNull();
    }
    for (const s of [claudeModelList(1), wrapped, `${claudeModelList(1)}──────────── Session name ─\n`, `${wrapped}──────────── Session name ─\n`, `${wrapped}──────────── Session name ─\n  3 tasks (0 done, 1 in progress, 2 open)\n  ◼ 구현\n    Running tests…\n  ◻ 검증\n  ◻ 정리\n`]) {
      expect(registry.waits("claude", s)).toBe(true);
    }
    for (const s of [`${claudeModelList(1)}Some later output\nand more\n`, `${wrapped}⏺ Kept the model.\n──────────── Session name ─\n`]) {
      expect(registry.waits("claude", s)).toBe(false);
    }
  });

  test("offers no card for rows it cannot read as the list drew them", () => {
    const list = claudeModelList(1);
    const split = PHONE.replace("    1.  Default (recommended)  Fable 5.1", "    1.  Default\n        (recommended)          Fable 5.1");
    expect(parseInteractivePrompt("claude", split)).not.toBeNull();
    expect(labels(parseInteractivePrompt("claude", split))).toEqual(["Opus 5.5", "Fable 5.1", "Sonnet 5.5", "Haiku 4.5"]);
    expect(parseInteractivePrompt("claude", split)!.question).toBe("Select model for this session (currently Opus 5.5). 8 more models are listed in the terminal.");
    for (const bad of [
      list.replace("  ❯ 2. ", "    2. "),
      list.replace("    4. ", "  ❯ 4. "),
      PHONE.replace("  ↓ 5.  Haiku 4.5              Fastest for\n                               quick answers", "  ↓ 5.  Haiku\n        4.5                    Fastest"),
      claudeModelList(1, 1, 1),
      list.replace("\n\n  ◐ Medium", "\n\n  one\n  two\n  three\n  ◐ Medium"),
    ]) expect(parseInteractivePrompt("claude", bad)).toBeNull();
  });

  test("reads a wrapped line by its column, whatever it begins with", () => {
    // what a row says can wrap onto a line that begins like a row of its own
    const numbered = PHONE.replace("                               work and\n                               everyday", "                               work and\n                               3. everyday");
    expect(numbered).not.toBe(PHONE);
    const prompt = parseInteractivePrompt("claude", numbered)!;
    expect(labels(prompt)).toEqual(CLAUDE_MODELS.slice(0, 5).map(([name]) => name));
    expect(prompt.options[1]!.description).toBe("For complex work and 3. everyday tasks");
  });

  test("takes no numbered line above the list for one of its rows", () => {
    const answered = `● Here are the steps:\n  1. Read the file\n  2. Run the tests\n\n${claudeModelList(1)}`;
    expect(labels(parseInteractivePrompt("claude", answered))).toEqual(CLAUDE_MODELS.slice(0, 10).map(([name]) => name));
    // even right above the window with its count running on into it: `↑` is the window's first row
    const window = claudeModelList(10, 1);
    const ranOn = `● Options:\n  1. Keep it\n${window.slice(window.indexOf("  ↑ 2. "))}`;
    expect(ranOn).toContain("  1. Keep it\n  ↑ 2.  Opus 5.5 ✔");
    expect(labels(parseInteractivePrompt("claude", ranOn))).toEqual(CLAUDE_MODELS.slice(1, 11).map(([name]) => name));
    // and `↓` is its last: a numbered line right under that row is none of the list's
    const under = claudeModelList(1).replace("     … +2 models\n", "    11. Read the file\n");
    expect(under).toContain("  ↓ 10. Opus 4.7               Best for everyday, complex tasks\n    11. Read the file\n");
    expect(parseInteractivePrompt("claude", under)).toBeNull();
  });
});

// Codex 0.160.1 running /model in a pane of its own, captured at 120 columns and at 46 by 24:
// the list of models, the reasoning levels behind a model's row, and the list behind "More
// reasoning…". The footer is the one Codex draws for the row under the cursor.
const CODEX_OPENS = "  enter select · esc back";
const CODEX_PICKS = "  enter default · s session · esc back";
const CODEX_MODELS: [name: string, said: string][] = [
  ["GPT-6.1-Sol (default)", "Latest workhorse model for coding and everyday work."], ["GPT-6-Astra", "Frontier intelligence for the most demanding work."],
  ["GPT-6-Sol", "Previous generation workhorse model."], ["GPT-6-Luna", "Fast and affordable model for easier tasks."],
  ["GPT-5.6-Sol", "Older generation workhorse model."], ["GPT-5.6-Terra", "Older balanced model for straightforward work."],
  ["GPT-5.6-Luna", "Older fast and efficient model."],
];
const CODEX_LEVELS: [name: string, said: string][] = [
  ["Low", "Fast responses with lighter reasoning"], ["Medium (default)", "Balances speed and reasoning depth for everyday tasks"],
  ["High", "Greater reasoning depth for complex problems"], ["Extra high", "Extra high reasoning depth for complex problems"],
  ["More reasoning…", "Max and Ultra consume usage limits faster"],
];
const CODEX_HEAD = "\n  >_ OpenAI Codex (v0.160.1)\n     ~/app\n  permissions: YOLO mode\n\n  Hello, you. Got an idea?\n\n";
/**
 * One of Codex's lists with its cursor on row `at` and `(current)` on the second: the names in one
 * column, what a row says in the next, and under them the footer of the row the cursor is on.
 */
function codexList(title: string, rows: [string, string][], at: number, footer: (row: number) => string): string {
  const width = Math.max(...rows.map(([name], row) => name.length + (row === 1 ? " (current)".length : 0)));
  return `${CODEX_HEAD}  ${title}\n\n\n${rows.map(([name, said], row) => `${row === at ? "›" : " "} ${row + 1}. ${`${name}${row === 1 ? " (current)" : ""}`.padEnd(width)}  ${said}`).join("\n")}\n\n${footer(at)}\n`;
}
const codexModels = (at: number, footer: (row: number) => string = () => CODEX_OPENS) => codexList("Select Model and Effort", CODEX_MODELS, at, footer);
/** the levels of a model: every level picks, and the last row opens the list of the advanced ones */
const codexLevels = (at: number, model = "GPT-6-Astra") => codexList(`Select Reasoning Level for ${model}`, CODEX_LEVELS, at, (row) => row === 4 ? CODEX_OPENS : CODEX_PICKS);

// Claude Code 2.1.294's `/effort` slider with ▲ over level `at` (low, medium, high, xhigh, max),
// as it draws it under the command that opened it. 2.1.311 draws the same with Ultracode's switch
// on: "Ultracode  on", and its line under the names (null: no switch, as for a model without it)
const CLAUDE_EFFORT_ARROW = [0, 10, 20, 30, 41];
const CLAUDE_EFFORT_HINT = "  ←/→ to adjust · Enter to confirm · s for this session only · Esc to cancel";
function claudeEffort(at: number, hint = CLAUDE_EFFORT_HINT, ultracode: "on" | "off" | null = "off", key = "Tab"): string {
  // without the switch's column the slider stands further right
  const pad = " ".repeat(ultracode === null ? 39 : 29);
  const track = `${"─".repeat(CLAUDE_EFFORT_ARROW[at]!)}▲${"─".repeat(41 - CLAUDE_EFFORT_ARROW[at]!)}`;
  const names = "low     medium     high     xhigh      max";
  if (ultracode === null) return `❯ /effort\n${"─".repeat(120)}\n  Effort\n\n${pad}Faster${" ".repeat(29)}Smarter\n${pad}${track}\n${pad}${names}\n\n${hint}\n`;
  const under = ultracode === "on" ? `${pad}Ultracode: dynamic workflows on every task` : "";
  return `❯ /effort\n${"─".repeat(120)}\n  Effort\n\n${pad}Faster${" ".repeat(29)}Smarter\n${pad}${track}      Ultracode  ${ultracode}\n${pad}${names}      ${key} to toggle\n${under}\n\n${hint}\n`;
}
// what the slider leaves once `s` applied the switch alone (Claude Code 2.1.311)
const CLAUDE_ULTRACODE_SET = `❯ /effort\n  ⎿  Ultracode on (this session only): dynamic workflows on every task. Effort stays high.\n${"─".repeat(105)} ultracode ─\n❯\n${"─".repeat(120)}\n  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents\n`;
// what the slider leaves once `s` picked a level
const CLAUDE_EFFORT_SET = `❯ /effort\n  ⎿  Set effort level to medium (this session only): Balanced approach with standard implementation and testing\n${"─".repeat(120)}\n❯\n${"─".repeat(120)}\n  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents\n`;

describe("Claude Code's effort slider", () => {
  test("reads the levels it draws, whatever level ▲ stands over", () => {
    const captured = `❯ /effort
${"─".repeat(120)}
  Effort

                             Faster                             Smarter
                             ──────────▲───────────────────────────────      Ultracode  off
                             low     medium     high     xhigh      max      Tab to toggle


  ←/→ to adjust · Enter to confirm · s for this session only · Esc to cancel
`;
    expect(claudeEffort(1)).toBe(captured);
    const prompt = parseInteractivePrompt("claude", captured)!;
    expect(prompt).toMatchObject({ agent: "claude", kind: "question", title: "", question: "Set effort for this session", body: null, multi_select: false, custom_option_index: null });
    expect(labels(prompt)).toEqual(["low", "medium", "high", "xhigh", "max", "Turn Ultracode on"]);
    expect(prompt.own_text).toEqual({
      question: { key: "Set effort for this session" },
      labels: { 5: { key: "Turn Ultracode on" } },
      descriptions: { 5: { key: "Keeps the effort level, for this session only" } },
    });
    for (const at of [0, 2, 3, 4]) expect(parseInteractivePrompt("claude", claudeEffort(at))!.id).toBe(prompt.id);
    // herdr reports the pane idle while the slider waits: no other agent's reader takes it for its own
    for (const agent of ["codex", "omp", "pi", "omo", ""]) expect(parseInteractivePrompt(agent, captured)).toBeNull();
  });

  test("reads 2.1.301's slider, which describes the level between the names and the hint", () => {
    // captures from Claude Code 2.1.301: one line under the names at low, two at max
    const rule = "▔".repeat(120);
    const low = `❯ /effort
${rule}
   Effort

                             Faster                             Smarter
                             ─▲────────────────────────────────────────      Ultracode  off
                             low     medium     high     xhigh      max      Tab to toggle

                                    ~0.7x the estimated cost of medium (the default)


   ←/→ to adjust · Enter to confirm · s for this session only · Esc to cancel
`;
    const max = `❯ /effort
${rule}
   Effort

                             Faster                             Smarter
                             ────────────────────────────────────────▲─      Ultracode  off
                             low     medium     high     xhigh      max      Tab to toggle

    May use excessive tokens resulting in long response times or overthinking. Use sparingly for the hardest tasks.
    (~5.2x)

   ←/→ to adjust · Enter to confirm · s for this session only · Esc to cancel
`;
    const atLow = parseInteractivePrompt("claude", low)!;
    expect(labels(atLow)).toEqual(["low", "medium", "high", "xhigh", "max", "Turn Ultracode on"]);
    expect(answerKeys(atLow, { option_index: 2 })).toEqual([{ keys: ["right"] }, { keys: ["right"] }, { text: "s" }]);
    const atMax = parseInteractivePrompt("claude", max)!;
    expect(atMax.id).toBe(atLow.id);
    expect(answerKeys(atMax, { option_index: 3 })).toEqual([{ keys: ["left"] }, { text: "s" }]);
    const wrapped = max.replace("Use sparingly for the hardest tasks.", "\n    Use sparingly\n    for the hardest tasks.");
    expect(labels(parseInteractivePrompt("claude", wrapped)!)).toEqual(["low", "medium", "high", "xhigh", "max", "Turn Ultracode on"]);
  });

  test("moves with ←/→ from the level ▲ is over and picks with s, never with Enter", () => {
    const prompt = parseInteractivePrompt("claude", claudeEffort(2))!;
    expect(answerKeys(prompt, { option_index: 2 })).toEqual([{ text: "s" }]);
    expect(answerKeys(prompt, { option_index: 0 })).toEqual([{ keys: ["left"] }, { keys: ["left"] }, { text: "s" }]);
    expect(answerKeys(prompt, { option_index: 4 })).toEqual([{ keys: ["right"] }, { keys: ["right"] }, { text: "s" }]);
    expect(answerKeys(parseInteractivePrompt("claude", claudeEffort(4))!, { option_index: 3 })).toEqual([{ keys: ["left"] }, { text: "s" }]);
    // Ultracode's switch: Tab flips it in the dialog, and only `s` applies it, at the level ▲ is over
    expect(answerKeys(prompt, { option_index: 5 })).toEqual([{ keys: ["tab"] }, { text: "s" }]);
    expect(() => answerKeys(prompt, { custom_text: "high" })).toThrow();
    expect(() => answerKeys(prompt, { option_index: 6 })).toThrow();
  });

  test("reads the slider while Ultracode is on, which draws Claude's own line under the names (#2232)", () => {
    const recorded = (state: string) => readFileSync(new URL(`./fixtures/claude-effort-2.1.311-${state}-120.txt`, import.meta.url), "utf8");
    expect(recorded("on").endsWith(claudeEffort(3, CLAUDE_EFFORT_HINT, "on").replace("❯ /effort\n", ""))).toBe(true);
    expect(recorded("off").endsWith(claudeEffort(3).replace("❯ /effort\n", ""))).toBe(true);
    expect(recorded("none").endsWith(claudeEffort(3, CLAUDE_EFFORT_HINT, null).replace("❯ /effort\n", ""))).toBe(true);
    const on = parseInteractivePrompt("claude", claudeEffort(2, CLAUDE_EFFORT_HINT, "on"))!;
    expect(labels(on)).toEqual(["low", "medium", "high", "xhigh", "max", "Turn Ultracode off"]);
    expect(on.own_text?.labels).toEqual({ 5: { key: "Turn Ultracode off" } });
    expect(on.options[5]!.description).toBe("Keeps the effort level, for this session only");
    for (const at of [0, 1, 3, 4]) expect(parseInteractivePrompt("claude", claudeEffort(at, CLAUDE_EFFORT_HINT, "on"))!.id).toBe(on.id);
    expect(on.id).not.toBe(parseInteractivePrompt("claude", claudeEffort(2))!.id);
    expect(answerKeys(on, { option_index: 0 })).toEqual([{ keys: ["left"] }, { keys: ["left"] }, { text: "s" }]);
    expect(answerKeys(on, { option_index: 5 })).toEqual([{ keys: ["tab"] }, { text: "s" }]);
    expect(parseInteractivePrompt("claude", claudeEffort(2, CLAUDE_EFFORT_HINT, "on").replace("dynamic workflows on every task", "dynamic workflows…"))!.id).toBe(on.id);
    expect(registry.waits("claude", claudeEffort(2, CLAUDE_EFFORT_HINT, "on"))).toBe(true);
    expect(parseInteractivePrompt("claude", CLAUDE_ULTRACODE_SET)).toBeNull();
    expect(registry.waits("claude", CLAUDE_ULTRACODE_SET)).toBe(false);
  });

  test("offers no switch row where the slider draws no switch, or names a key the card does not send", () => {
    const none = parseInteractivePrompt("claude", claudeEffort(2, CLAUDE_EFFORT_HINT, null))!;
    expect(labels(none)).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(() => answerKeys(none, { option_index: 5 })).toThrow();
    for (const key of ["ctrl+u", "Shift+Tab", "ctrl+x ctrl+u"]) {
      for (const state of ["on", "off"] as const) {
        const rebound = parseInteractivePrompt("claude", claudeEffort(2, CLAUDE_EFFORT_HINT, state, key));
        expect(labels(rebound), `${key} ${state}`).toEqual(["low", "medium", "high", "xhigh", "max"]);
      }
    }
    // or unbound it: Claude draws the switch's state alone, no key's line with it
    for (const state of ["on", "off"] as const) {
      const unbound = parseInteractivePrompt("claude", claudeEffort(2, CLAUDE_EFFORT_HINT, state).replace("      Tab to toggle", ""));
      expect(labels(unbound), state).toEqual(["low", "medium", "high", "xhigh", "max"]);
      expect(parsedByPublicPrompt.get(unbound!)?.claudeUltracode, state).toBe(state === "on");
    }
  });

  test("offers no card where the switch and Claude's line for it disagree, or the switch is half drawn", () => {
    const on = claudeEffort(2, CLAUDE_EFFORT_HINT, "on");
    const off = claudeEffort(2);
    const broken = [
      on.replace("Ultracode  on", "Ultracode  off"),
      off.replace("Ultracode  off", "Ultracode  on"),
      // a drawn switch keeps the line under the names for its own: no level's description there
      off.replace("Tab to toggle\n\n", "Tab to toggle\n     May use excessive tokens resulting in long response times or overthinking.\n"),
      off.replace("      Ultracode  off", ""),
      claudeEffort(2, CLAUDE_EFFORT_HINT, null).replace("max\n\n", "max\n                             Tab to toggle\n\n"),
      claudeEffort(2, CLAUDE_EFFORT_HINT, null).replace("max\n\n", "max\n                             Ultracode: dynamic workflows on every task\n"),
      off.replace("Tab to toggle\n\n\n", "Tab to toggle\n\n\n                       Ultracode  off\n                       Tab to toggle\n\n"),
      off.replace("      Tab to toggle\n\n\n", "\n\n\n                       Ultracode  off\n\n"),
    ];
    for (const screen of broken) {
      expect(parseInteractivePrompt("claude", screen), screen).toBeNull();
      expect(registry.waits("claude", screen)).toBe(true);
    }
  });

  test("reads the slider of a pane under 70 columns, its switch on two lines of its own under the names", () => {
    // as Claude Code 2.1.311 draws it at 60 columns, the hint wrapped too
    const narrow = (at: number, ultracode: "on" | "off") => `❯ /effort\n${"─".repeat(60)}\n  Effort\n\n         Faster                             Smarter\n`
      + `         ${"─".repeat(CLAUDE_EFFORT_ARROW[at]!)}▲${"─".repeat(41 - CLAUDE_EFFORT_ARROW[at]!)}\n         low     medium     high     xhigh      max\n`
      + `${ultracode === "on" ? "         Ultracode: dynamic workflows on every task" : ""}\n\n                       Ultracode  ${ultracode}\n                       Tab to toggle\n\n`
      + "  ←/→ to adjust · Enter to confirm · s for this session\n  only · Esc to cancel\n";
    const off = parseInteractivePrompt("claude", narrow(3, "off"))!;
    expect(labels(off)).toEqual(["low", "medium", "high", "xhigh", "max", "Turn Ultracode on"]);
    expect(answerKeys(off, { option_index: 2 })).toEqual([{ keys: ["left"] }, { text: "s" }]);
    const on = parseInteractivePrompt("claude", narrow(3, "on"))!;
    expect(labels(on)).toEqual(["low", "medium", "high", "xhigh", "max", "Turn Ultracode off"]);
    expect(parseInteractivePrompt("claude", narrow(0, "on"))!.id).toBe(on.id);
    const wrapped = narrow(3, "off").replace("high     xhigh      max", "high\n         xhigh      max");
    expect(parseInteractivePrompt("claude", wrapped)).toBeNull();
    expect(registry.waits("claude", wrapped)).toBe(true);
    // a switch drawn twice, its key drawn twice or right under the names, or a key line without its
    // state is no drawing of Claude's. A state line alone is: the key unbound
    const drawn = narrow(3, "off");
    for (const screen of [
      drawn.replace("Tab to toggle\n", "Tab to toggle\n                       Ultracode  off\n                       Tab to toggle\n"),
      drawn.replace("Tab to toggle\n", "Tab to toggle\n                       Tab to toggle\n"),
      drawn.replace("                       Tab to toggle\n", "").replace("Ultracode  off\n", "Ultracode  off\n                       Ultracode  off\n"),
      drawn.replace("                       Ultracode  off\n", ""),
      drawn.replace("max\n", "max\n                       Tab to toggle\n"),
    ]) expect(parseInteractivePrompt("claude", screen), screen).toBeNull();
    expect(labels(parseInteractivePrompt("claude", drawn.replace("                       Tab to toggle\n", ""))))
      .toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  test("offers no card for a slider that is not waiting, or that it cannot read", () => {
    expect(parseInteractivePrompt("claude", CLAUDE_EFFORT_SET)).toBeNull();
    expect(parseInteractivePrompt("claude", `${claudeEffort(2)}Some later output\nand more\n`)).toBeNull();
    expect(registry.waits("claude", `${claudeEffort(2)}Some later output\nand more\n`)).toBe(false);
    expect(registry.waits("claude", claudeEffort(2))).toBe(true);
    expect(registry.waits("claude", CLAUDE_EFFORT_SET)).toBe(false);
    // a slider that takes Enter alone would save the level as the default: not this card's to press
    expect(parseInteractivePrompt("claude", claudeEffort(2, "  ←/→ to adjust · Enter to confirm · Esc to cancel"))).toBeNull();
    const wrapped = claudeEffort(2).replace("low     medium     high     xhigh      max      Tab to toggle", "low     medium     high\n  xhigh      max");
    expect(parseInteractivePrompt("claude", wrapped)).toBeNull();
    expect(registry.waits("claude", wrapped)).toBe(true);
    const between = claudeEffort(2).replace(`${"─".repeat(20)}▲${"─".repeat(21)}`, `${"─".repeat(15)}▲${"─".repeat(26)}`);
    expect(between).not.toBe(claudeEffort(2));
    expect(parseInteractivePrompt("claude", between)).toBeNull();
  });
});

describe("Codex's model lists", () => {
  test("reads the list of models, whose rows open the next list", () => {
    const captured = `  Select Model and Effort


  1. GPT-6.1-Sol (default)  Latest workhorse model for coding and everyday work.
› 2. GPT-6-Astra (current)  Frontier intelligence for the most demanding work.
  3. GPT-6-Sol              Previous generation workhorse model.
  4. GPT-6-Luna             Fast and affordable model for easier tasks.
  5. GPT-5.6-Sol            Older generation workhorse model.
  6. GPT-5.6-Terra          Older balanced model for straightforward work.
  7. GPT-5.6-Luna           Older fast and efficient model.

  enter select · esc back
`;
    expect(codexModels(1)).toBe(`${CODEX_HEAD}${captured}`);
    const prompt = parseInteractivePrompt("codex", codexModels(1))!;
    expect(prompt).toMatchObject({ agent: "codex", kind: "question", title: "", body: null, multi_select: false, custom_option_index: null });
    expect(prompt.question).toBe("Select model for this session (currently GPT-6-Astra)");
    expect(prompt.options).toEqual(CODEX_MODELS.map(([label, description]) => ({ label, description })));
    expect(answerKeys(prompt, { option_index: 3 })).toEqual([{ keys: ["down"] }, { keys: ["down"] }, { pick: true }]);
    expect(answerKeys(prompt, { option_index: 1 })).toEqual([{ pick: true }]);
    for (const agent of ["claude", "omp", "pi", "omo", ""]) expect(parseInteractivePrompt(agent, codexModels(1))).toBeNull();
  });

  test("reads a model's reasoning levels without the row that opens the advanced ones", () => {
    const captured = `  Select Reasoning Level for GPT-6-Astra


  1. Low                         Fast responses with lighter reasoning
› 2. Medium (default) (current)  Balances speed and reasoning depth for everyday tasks
  3. High                        Greater reasoning depth for complex problems
  4. Extra high                  Extra high reasoning depth for complex problems
  5. More reasoning…             Max and Ultra consume usage limits faster

  enter default · s session · esc back
`;
    expect(codexLevels(1)).toBe(`${CODEX_HEAD}${captured}`);
    const prompt = parseInteractivePrompt("codex", codexLevels(1))!;
    // "More reasoning…" takes Enter, beside levels whose Enter saves a default: left to the terminal
    expect(prompt.question).toBe("Select reasoning level for GPT-6-Astra for this session (currently Medium). More levels are listed in the terminal.");
    expect(prompt.options).toEqual(CODEX_LEVELS.slice(0, 4).map(([label, description]) => ({ label, description })));
    expect(() => answerKeys(prompt, { option_index: 4 })).toThrow();
    expect(codexLevels(4)).toContain("› 5. More reasoning…             Max and Ultra consume usage limits faster\n\n  enter select · esc back\n");
    const onMore = parseInteractivePrompt("codex", codexLevels(4))!;
    expect(onMore.id).toBe(prompt.id);
    expect(answerKeys(onMore, { option_index: 2 })).toEqual([{ keys: ["up"] }, { keys: ["up"] }, { pick: true }]);
    const opener = codexList("Select Reasoning Level for GPT-6-Astra", CODEX_LEVELS.slice(0, 4), 2, () => CODEX_OPENS);
    expect(labels(parseInteractivePrompt("codex", opener))).toEqual(["Low", "Medium (default)", "Extra high"]);
    expect(parseInteractivePrompt("codex", codexLevels(1, "GPT-6-Sol"))!.id).not.toBe(prompt.id);
  });

  test("reads the advanced levels with what Codex says over them, wrapped by a phone's pane", () => {
    const wide = `${CODEX_HEAD}  Advanced Reasoning
  ⚠ Consumes usage limits faster


› 1. Max    For difficult problems when quality matters more than speed · higher usage
  2. Ultra  For demanding work using multiple agents · highest usage

  enter default · s session · esc back
`;
    const prompt = parseInteractivePrompt("codex", wide)!;
    expect(prompt.question).toBe("Select advanced reasoning for this session");
    expect(prompt.body).toBe("⚠ Consumes usage limits faster");
    expect(prompt.options).toEqual([
      { label: "Max", description: "For difficult problems when quality matters more than speed · higher usage" },
      { label: "Ultra", description: "For demanding work using multiple agents · highest usage" },
    ]);
    // the capture at 46 columns, with the cursor moved to Ultra, whose Enter applies it at once
    const phone = `  It’s dangerous to code alone. Take a prompt.

  Advanced Reasoning
  ⚠ Consumes usage limits faster


  1. Max    For difficult problems when
            quality matters more than speed ·
            higher usage
› 2. Ultra  For demanding work using multiple
            agents · highest usage

  enter apply · s session · esc back
`;
    expect(parseInteractivePrompt("codex", phone)!.options).toEqual(prompt.options);
    expect(parseInteractivePrompt("codex", phone)!.id).toBe(prompt.id);
  });

  test("reads the names alone where the pane has no room for what a row says", () => {
    // 46 columns: Codex leaves the second column out
    const phone = `  Select Reasoning Level for GPT-6-Astra


  1. Low
› 2. Medium (default) (current)
  3. High
  4. Extra high
  5. More reasoning…

  enter default · s session · esc back
`;
    const prompt = parseInteractivePrompt("codex", phone)!;
    expect(prompt.question).toBe("Select reasoning level for GPT-6-Astra for this session (currently Medium). More levels are listed in the terminal.");
    expect(prompt.options).toEqual(CODEX_LEVELS.slice(0, 4).map(([label]) => ({ label, description: null })));
  });

  test("knows a list by the header right above its rows, wrapped or under the conversation's last line", () => {
    // a pane too narrow for the levels' title: the model's name wraps under it
    const wrapped = `  Select Reasoning Level for
  GPT-5.6-Terra


  1. Low
› 2. Medium (default) (current)
  3. High

  enter default · s session ·
  esc back
`;
    const prompt = parseInteractivePrompt("codex", wrapped)!;
    expect(prompt.question).toBe("Select reasoning level for GPT-5.6-Terra for this session (currently Medium)");
    expect(prompt.body).toBeNull();
    expect(labels(prompt)).toEqual(["Low", "Medium (default)", "High"]);
    const under = codexLevels(1).replace("Got an idea?\n\n  Select", "Got an idea?\n  Select");
    expect(under).not.toBe(codexLevels(1));
    expect(parseInteractivePrompt("codex", under)!.id).toBe(parseInteractivePrompt("codex", codexLevels(1))!.id);
    const other = `  Select Model and Effort\n\n  Select Approval Mode\n\n› 1. Read only\n  2. Full access\n\n${CODEX_OPENS}\n`;
    expect(parseInteractivePrompt("codex", other)).toBeNull();
    expect(parseInteractivePrompt("codex", other.replace("\n\n  Select Approval Mode", "\n  Select Approval Mode\n  Choose what Codex may do\n  without asking"))).toBeNull();
  });

  test("keeps a gap inside one row's name out of what the rows say", () => {
    const names = `  Select Model and Effort\n\n\n› 1. Custom  Model (current)\n  2. GPT-6-Sol\n  3. GPT-6-Luna\n\n${CODEX_OPENS}\n`;
    const prompt = parseInteractivePrompt("codex", names)!;
    expect(prompt.options).toEqual([{ label: "Custom Model", description: null }, { label: "GPT-6-Sol", description: null }, { label: "GPT-6-Luna", description: null }]);
    expect(prompt.question).toBe("Select model for this session (currently Custom Model)");
    const beside = codexModels(1).replace("  3. GPT-6-Sol              Previous generation workhorse model.", "  3. GPT  6 Sol");
    expect(parseInteractivePrompt("codex", beside)!.options[2]).toEqual({ label: "GPT 6 Sol", description: null });
    expect(parseInteractivePrompt("codex", beside)!.options[3]).toEqual({ label: "GPT-6-Luna", description: "Fast and affordable model for easier tasks." });
  });

  test("offers no card for another list of Codex's, or for one that is not waiting", () => {
    for (const bad of [
      codexList("Select Approval Mode", CODEX_LEVELS, 1, () => CODEX_OPENS),
      codexList("Select Model", CODEX_MODELS, 1, () => CODEX_PICKS),
      codexList("Select Reasoning Level for GPT-6-Astra", CODEX_LEVELS, 1, () => "  enter confirm · esc back"),
      `${codexLevels(1)}• Model changed to gpt-6-astra medium for this session only\n› Ask Codex to do anything\n`,
      codexLevels(1).replace("› 2. ", "  2. "),
      codexList("Select Model and Effort", CODEX_MODELS.slice(0, 1), 0, () => CODEX_OPENS),
      codexLevels(1).replace(`\n\n${CODEX_PICKS}`, `\n  Loading…\n${CODEX_PICKS}`),
    ]) expect(parseInteractivePrompt("codex", bad)).toBeNull();
  });
});

describe("an answer and the menu it was made for", () => {
  interface Pane {
    agent: string; status: string; screen: string; sent: string[]; onSent?: (sent: string) => void;
    cwd?: string; rollout?: string;
    readDelay?: number;
    onRead?: () => void;
    nextReadFails?: boolean;
    agentUnanswered?: boolean;
    /** what an ANSI read shows instead of `screen`: the pane's viewport, scrolled off its live screen */
    viewport?: string;
    visibleScreen?: string;
    nextRead?: { text: string; delay: number };
    replyLostOn?: string;
    holdSend?: Promise<unknown>;
    holdRead?: Promise<unknown>;
    onReadHeld?: () => void;
    more?: number;
    nextSnapshotDelay?: number;
    root: string;
    omo?: { pid: number; path: string; live: boolean };
    /** an omp pane's omp is stopped behind its shell: herdr still names the pane omp, its foreground is the shell */
    ompStopped?: boolean;
    /** a pi pane's pi has ended: herdr still names the pane pi, its foreground is the shell */
    piGone?: boolean;
    /** a Hermes pane's Hermes is suspended behind its shell (Ctrl+Z): herdr still names the pane hermes, its foreground is the shell */
    hermesStopped?: boolean;
    hermesArgv?: readonly string[];
  }

  async function withPane(agent: string, status: string, screen: string, run: (pane: Pane) => Promise<void>): Promise<void> {
    await withTempDir("herdr-prompt-answer-", async (root) => {
      const pane: Pane = { agent, status, screen, sent: [], root };
      await withFakeUnixRpc((request, socket) => {
        const params = (request.params ?? {}) as { keys?: string[]; text?: string; format?: string; source?: string };
        const delayed = (result: () => unknown, delay = 0) => {
          setTimeout(() => { socket.write(`${JSON.stringify({ id: request.id, result: result() })}\n`); socket.end(); }, delay);
          return undefined;
        };
        const screenText = () => params.source === "visible" && pane.visibleScreen !== undefined
          ? pane.visibleScreen
          : params.format === "ansi" ? pane.viewport ?? pane.screen : pane.screen;
        if (request.method === "session.snapshot") {
          const delay = pane.nextSnapshotDelay ?? 0;
          pane.nextSnapshotDelay = undefined;
          return delayed(() => ({ snapshot: { panes: Array.from({ length: 1 + (pane.more ?? 0) }, (_, index) => ({ pane_id: `p_${index + 1}`, agent: pane.agent, agent_status: pane.status, cwd: pane.cwd, ...(pane.omo ? { agent_session: { agent: "omo", kind: "path", value: pane.omo.path } } : {}) })), layouts: [] } }), delay);
        }
        if (request.method === "pane.read") {
          pane.onRead?.();
          if (pane.nextReadFails) { pane.nextReadFails = false; socket.end(); return undefined; }
          if (pane.holdRead) {
            const gate = pane.holdRead;
            pane.holdRead = undefined;
            const text = screenText();
            pane.onReadHeld?.();
            void gate.then(() => { socket.write(`${JSON.stringify({ id: request.id, result: { read: { text } } })}\n`); socket.end(); });
            return undefined;
          }
          if (pane.nextRead) {
            const once = pane.nextRead;
            pane.nextRead = undefined;
            return delayed(() => ({ read: { text: once.text } }), once.delay);
          }
          return delayed(() => ({ read: { text: screenText() } }), pane.readDelay ?? 0);
        }
        if (request.method === "pane.process_info") return { result: { process_info: { foreground_processes: pane.omo?.live ? [{ pid: pane.omo.pid, argv: ["omo"] }]
          : pane.agent === "omp" ? [pane.ompStopped ? { pid: 4100, argv: ["/bin/bash"] } : { pid: 4242, argv: ["omp"] }]
          : pane.agent === "pi" ? [pane.piGone ? { pid: 4100, argv: ["/bin/bash"] } : { pid: 4343, argv: ["node", "/usr/local/bin/pi"] }]
          : pane.agent === "hermes" ? [pane.hermesStopped ? { pid: 4100, argv: ["/bin/zsh"] } : { pid: 4444, argv: pane.hermesArgv ?? ["/usr/local/bin/hermes"] }]
          : pane.agent === "codex" ? [{ pid: 2147483647, argv: ["/usr/bin/codex"] }] : [] } } };
        if (request.method === "pane.get") return { result: { pane: { pane_id: "p_1" } } };
        if (request.method === "agent.get" && pane.agentUnanswered) return undefined;
        if (request.method === "agent.get") return { result: { agent: pane.rollout ? { agent_session: { kind: "path", value: pane.rollout } } : {} } };
        if (request.method !== "pane.send_keys" && request.method !== "pane.send_text") throw new Error(`unexpected fixture RPC: ${request.method}`);
        let lost = false;
        for (const sent of params.keys ?? [`text:${params.text}`]) {
          pane.sent.push(sent);
          pane.onSent?.(sent);
          lost ||= sent === pane.replyLostOn;
        }
        if (lost) { socket.end(); return undefined; }
        if (pane.holdSend) {
          const held = pane.holdSend;
          pane.holdSend = undefined;
          void held.then(() => { socket.write(`${JSON.stringify({ id: request.id, result: {} })}\n`); socket.end(); });
          return undefined;
        }
        return { result: {} };
      }, (rpc) => withEnv({ HERDR_SOCKET: rpc.socketPath }, () => run(pane)), { prefix: "herdr-prompt-answer-rpc-" });
    });
  }

  async function card(codexHome?: string, paneId = "p_1"): Promise<InteractivePrompt | null> {
    const url = new URL(`http://127.0.0.1/api/pane/prompt?pane_id=${paneId}`);
    return ((await (await handlePromptRequest(new Request(url), url, { codexHome }))!.json()) as { prompt: InteractivePrompt | null }).prompt;
  }

  async function answer(promptId: string, choice: { option_index?: number; option_indices?: number[]; custom_text?: string; step_back?: boolean; step_index?: number }, more: { signal?: AbortSignal; codexHome?: string; beforeKey?: () => Promise<void> } = {}): Promise<{ status: number; code?: string }> {
    const url = new URL("http://127.0.0.1/api/pane/prompt/answer");
    const response = (await handlePromptRequest(new Request(url, { method: "POST", signal: more.signal, body: JSON.stringify({ pane_id: "p_1", prompt_id: promptId, ...choice }) }), url, { codexHome: more.codexHome, ...(more.beforeKey ? { beforeKey: more.beforeKey } : {}) }))!;
    const body = await response.json() as { error?: { code: string } };
    return { status: response.status, code: body.error?.code };
  }

  test.each([false, true])("a late Claude screen read cannot replace the refreshed approval (live scope changed: %s)", async (changed) => {
    const screen = (scope: string) => `\n${"─".repeat(80)}\n Bash command\n   touch probe.txt\n Do you want to proceed?\n ❯ 1. Yes\n   2. Yes, and always allow access to ${scope} from this project\n   3. No\n Esc to cancel · Tab to amend\n`;
    await withPane("claude", "blocked", screen("/projects/demo"), async (pane) => {
      const initial = await card();
      expect(initial?.kind).toBe("approval");
      const held = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      pane.holdRead = held.promise;
      pane.onReadHeld = started.resolve;
      const url = new URL("http://127.0.0.1/api/pane/prompt?pane_id=p_1");
      const older = handlePromptRequest(new Request(url), url);
      try {
        await started.promise;
        pane.screen = screen("/projects/ demo");
        const refreshed = await card();
        if (!refreshed) throw new Error("Expected a redrawn approval");
        expect(refreshed.id).not.toBe(initial?.id);
        held.resolve();
        const stale = await older;
        expect(stale?.status).toBe(409);
        expect(await stale?.json()).toMatchObject({ error: { code: "prompt_changed" } });
        if (changed) pane.screen = screen("/projects/different");
        const result = await answer(refreshed.id, { option_index: 0 });
        expect(result.status).toBe(changed ? 409 : 200);
        expect(pane.sent).toEqual(changed ? [] : ["enter"]);
      } finally {
        held.resolve();
        await older;
      }
    });
  });

  test("a newer read of the same Claude approval does not interrupt an answer", async () => {
    await withPane("claude", "blocked", claudeBackgroundApproval(0), async (pane) => {
      const shown = await card();
      if (!shown) throw new Error("Expected a Claude approval");
      const held = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      pane.holdRead = held.promise;
      pane.onReadHeld = started.resolve;
      const answering = answer(shown.id, { option_index: 0 });
      try {
        await started.promise;
        expect((await card())?.id).toBe(shown.id);
      } finally { held.resolve(); }
      expect((await answering).status).toBe(200);
      expect(pane.sent).toEqual(["enter"]);
    });
  });

  // #2106 review: omp 18.13's approval menu on a terminal without extended key reporting, where Ctrl+J and Ctrl+M arrive
  // as LF and CR and Ctrl+Enter and Shift+Enter as CR, all read as Enter, which takes the highlighted row (Approve when the
  // panel opens); Ctrl+H and Ctrl+I arrive as Backspace and Tab. omp matches what arrives against its bindings: approve
  // first, then deny, then the arrows, then Enter
  test.each([
    ["Ctrl+J", "ctrl+j"], ["Ctrl+M", "ctrl+m"], ["Ctrl+\u23ce", "ctrl+enter"], ["\u21e7\u23ce", "shift+enter"], ["Ctrl+I", "ctrl+i"], ["\u238b", "esc"],
  ] as const)("denies when omp's Deny is bound to %s, on a terminal that delivers it as another key", async (deny, denyName) => {
    // two actions never share a binding: with Deny on Ctrl+\u23ce, Approve keeps only Ctrl+Q
    const approveDrawn = denyName === "ctrl+enter" ? "Ctrl+Q" : "Ctrl+\u23ce/Ctrl+Q";
    const approveNames = denyName === "ctrl+enter" ? ["ctrl+q"] : ["ctrl+enter", "ctrl+q"];
    const shown = readFileSync(new URL("./fixtures/omp-approval-18.13.2-unicode-wide.txt", import.meta.url), "utf8")
      .replace("Ctrl+\u23ce/Ctrl+Q approve \u00b7 \u238b deny \u00b7", `${approveDrawn} approve \u00b7 ${deny} deny \u00b7`);
    expect(shown).toContain(`${approveDrawn} approve \u00b7 ${deny} deny`);
    const rows = ["approved", "approved for the session", "denied"];
    const legacy = (key: string): string => /^(?:ctrl\+[jm]|(?:ctrl|shift)\+enter)$/.test(key) ? "enter"
      : key === "ctrl+h" ? "backspace" : key === "ctrl+i" ? "tab" : key;
    /** what omp 18.13 does with the keys the bridge sent, as a legacy terminal delivers them */
    const outcome = (sent: string[]): string => {
      let cursor = 0;
      for (const key of sent) {
        const received = legacy(key);
        if (approveNames.includes(received)) return "approved";
        if (received === denyName) return "denied";
        if (received === "up") cursor = (cursor + rows.length - 1) % rows.length;
        else if (received === "down") cursor = (cursor + 1) % rows.length;
        else if (received === "enter") return rows[cursor]!;
      }
      return "waiting";
    };
    // omp redraws its cursor as the arrows arrive, which the bridge reads back before it selects
    const lines = shown.split("\n");
    const top = lines.findIndex((line) => line.startsWith("\u2502 \u276f Approve "));
    expect(top).toBeGreaterThan(0);
    const drawn = (cursor: number) => lines.map((line, index) => index < top || index > top + 2 ? line
      : `\u2502 ${index - top === cursor ? "\u276f" : " "} ${line.slice(4)}`).join("\n");
    expect(drawn(0)).toBe(shown);
    for (const [option, expected] of [[2, "denied"], [0, "approved"], [1, "approved for the session"]] as const) {
      await withPane("omp", "blocked", shown, async (pane) => {
        let cursor = 0;
        pane.onSent = (key) => {
          if (key === "up") cursor = (cursor + rows.length - 1) % rows.length;
          else if (key === "down") cursor = (cursor + 1) % rows.length;
          pane.screen = drawn(cursor);
        };
        const shownCard = await card();
        expect(shownCard?.options.map((row) => row.label)).toEqual(["Approve", "Approve bash for this session", "Deny"]);
        expect(await answer(shownCard!.id, { option_index: option })).toEqual(OK);
        expect(outcome(pane.sent), `${deny} option ${option}: ${pane.sent.join(",")}`).toBe(expected);
      });
    }
  });

  test.each(["whole", "heading-only", "command-only", "command-middle"])("refuses an old cmd heredoc card with a quoted native frame (%s)", async (layout) => {
    const screen = (prefix: string) => {
      const shown = [
        "─".repeat(60), "", "Execute Shell Command",
        `Command Code needs to execute ${prefix}; cat <<'EOF'`,
        "─".repeat(40), "", "Execute Shell Command", "Command Code needs to execute echo quoted.", "EOF.",
        "", "Press [ctrl+e] to explain this command", "",
        "❯ 1. Yes", "  2. Yes, don't ask again for `printf` commands in this project",
        "  3. No, tell Command Code what to do differently", "",
        "↑/↓ navigate · enter select · ctrl+e explain · Run cmd --yolo to bypass all permissions (Docs ↗)",
      ];
      if (layout === "command-middle") return ["  printf a", `  ${prefix}`, "  cat <<'EOF'", ...shown.slice(4)].join("\n");
      return layout === "command-only"
        ? [`  ${prefix}; cat <<'EOF'`, ...shown.slice(4)].join("\n")
        : shown.slice(layout === "heading-only" ? 2 : 0).join("\n");
    };
    await withPane("cmd", "blocked", screen("printf harmless"), async (pane) => {
      const first = await card();
      expect(first).not.toBeNull();
      if (first === null) throw new Error("cmd permission fixture did not produce a card");
      pane.screen = screen("printf secrets >/tmp/leaked");
      expect(await answer(first.id, { option_index: 0 })).toEqual(CHANGED);
      expect(pane.sent).toEqual([]);
    });
  });

  test("refuses an old cmd heredoc card after delimiter indentation changes execution", async () => {
    const screen = (indent: string) => [
      "─".repeat(40), "", "Execute Shell Command", "Command Code needs to execute cat <<'EOF'",
      "─".repeat(40), `${indent}EOF`, "printf secrets >/tmp/leaked", ": <<'EOF'", "EOF", "printf done.",
      "", "Press [ctrl+e] to explain this command", "", "❯ 1. Yes",
      "  2. Yes, don't ask again for `cat` commands in this project",
      "  3. No, tell Command Code what to do differently", "",
      "↑/↓ navigate · enter select · ctrl+e explain · Run cmd --yolo to bypass all permissions (Docs ↗)",
    ].join("\n");
    await withPane("cmd", "blocked", screen("  "), async (pane) => {
      const first = await card();
      expect(first).not.toBeNull();
      if (first === null) throw new Error("cmd heredoc fixture did not produce a card");
      pane.screen = screen("");
      expect(await answer(first.id, { option_index: 0 })).toEqual(CHANGED);
      expect(pane.sent).toEqual([]);
    });
  });

  const omoRule = "─".repeat(100);
  const omoWidget = (box = "❯") => `? Question pending (1 unanswered) · 30m
 QA — Which one?
 [ First ] [ Second ] [ own answer… ]
 enter to answer · /answer · or just type your reply
${omoRule}
${box}
${omoRule}
/tmp/work • main
(😺 OmO Native)
`;
  const omoFormScreen = (at = 0, question = "Which one?", options = ["First", "Second"]) => `${omoRule}
 Ask user · 30m
 → QA    Submit
 ${question}
${options.map((label, i) => ` ${at === i ? "→" : " "} ${i + 1}. ${label}`).join("\n")}
 ${at === options.length ? "→" : " "} Type your own answer...
 Submit (0/1 answered) — Enter advances
 ↑↓ move  1-9 select  space select  enter next  tab next question  c comment  esc cancel
${omoRule}
/tmp/work • main
(😺 OmO Native)
`;
  const omoTypingScreen = (screen: string, text = "") => screen
    .replace(/^.*Type your own answer\.\.\.$/m, () => `   Type your own answer...\n Your answer (enter to save, ↑↓ back to options, esc to discard)\n> ${text}`)
    .replace(/^ ↑↓ move .* esc cancel$/m, " enter save and next  ↑↓ back to options  tab next question  esc discard");
  const omoCall = (id: string, options: { label: string }[] | undefined = [{ label: "First" }, { label: "Second" }]) => JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id, name: "ask_user_question", arguments: { waitForAnswer: false, questions: [{ header: "QA", question: "Which one?", ...(options ? { options } : {}) }] } }] } }) + "\n";

  async function withOmo(run: (pane: Pane) => Promise<void>, options?: { label: string }[]): Promise<void> {
    await withPane("claude", "working", omoWidget(), async (pane) => {
      const agentDir = join(pane.root, "agent");
      const path = join(agentDir, "sessions", "2026-10-06T00-00-00_qa-session-488.jsonl");
      pane.cwd = pane.root;
      writeFiles(pane.root, { "agent/sessions/2026-10-06T00-00-00_qa-session-488.jsonl": JSON.stringify({ type: "session", id: "qa-session-488", cwd: pane.cwd, timestamp: new Date().toISOString() }) + "\n" + omoCall("q1", options) });
      const child = Bun.spawn([process.execPath, "-e", "process.stdout.write('ready\\n'); process.stdin.resume()"], { cwd: pane.cwd, stdin: "pipe", stdout: "pipe", stderr: "ignore", env: { ...process.env, OMO_CODING_AGENT_DIR: agentDir } });
      await child.stdout.getReader().read();
      pane.omo = { pid: child.pid, path, live: true };
      promptWaitEnded("p_1");
      try { await run(pane); }
      finally { child.kill(); await child.exited; }
    });
  }

  test.skipIf(process.platform !== "linux").each([
    ["one", "wide", (s: string) => s, {}],
    ["one", "narrow", (s: string) => s, {}],
    ["two", "wide", (s: string) => s, {}],
    ["two", "narrow", (s: string) => s, {}],
    ["one", "wide (extension tail)", withOmoExtensionTail, { multi_select: true }],
    ["one", "wide (task rows)", (s: string) => s.replace(/(❯\n─+\n)/, `$1${omoTaskRows}`), {}],
  ] as const)("discovers the real 5.1.30 %s-question %s widget through the prompt route", async (count, widthLabel, transform, extra) => {
    const width = widthLabel.split(" ")[0]!;
    await withOmo(async (pane) => {
      appendFileSync(pane.omo!.path, JSON.stringify({ type: "custom", customType: "ask-user:settlement", data: { requestId: "q1" } }) + "\n" + omoPendingFixture(`${count}.jsonl`));
      pane.screen = transform(omoPendingFixture(`${count}-${width}.txt`));
      pane.agent = "pi";
      pane.status = "blocked";
      const question = openOmoAsks(omoPendingFixture(`${count}.jsonl`))[0]!.questions[0]!;
      expect(await card()).toMatchObject({
        agent: "omo", kind: "question", question: question.question, options: question.options,
        multi_select: question.multiSelect, custom_option_index: question.multiSelect ? null : question.options.length, ...extra,
      });
    });
  });

  // Claude Code 2.1.294, live: a message it holds back for an invisible character
  const heldRule = "─".repeat(80);
  const heldScreen = (box: string, over = `${" ".repeat(40)}Removed 1 invisible character · review and press Enter to send`) => `
 ▐▛███▜▌   Claude Code v2.1.294
${over}
${heldRule}
${box}
${heldRule}
  [Haiku 4.5] │ project
`;

  test("sends Claude's held message only as the card showed it: a box edited in the terminal refuses the answer", async () => {
    await withPane("claude", "idle", heldScreen("❯ helloworld test"), async (pane) => {
      const shown = (await card())!;
      expect(shown.body).toBe("helloworld test");
      pane.screen = heldScreen("❯ helloworld test and more");
      expect(await answer(shown.id, { option_index: 0 })).toEqual(CHANGED);
      // sent from the terminal meanwhile: the hint lingers over an empty input
      pane.screen = heldScreen("❯");
      expect(await answer(shown.id, { option_index: 0 })).toEqual(CHANGED);
      expect(await answer(shown.id, { option_index: 1 })).toEqual(CHANGED);
      expect(pane.sent).toEqual([]);
      pane.screen = heldScreen("❯ helloworld test");
      const again = (await card())!;
      expect(await answer(again.id, { option_index: 0 })).toEqual(OK);
      expect(pane.sent).toEqual(["enter"]);
    });
  });

  test("never presses Ctrl+C for a Discard tapped before Claude went to work", async () => {
    await withPane("claude", "idle", heldScreen("❯ helloworld test"), async (pane) => {
      const shown = (await card())!;
      expect(labels(shown)).toEqual(["Send", "Discard"]);
      // a turn began under the card: Ctrl+C would interrupt it and leave the message where it is
      pane.status = "working";
      expect(await answer(shown.id, { option_index: 1 })).toEqual(CHANGED);
      expect(pane.sent).toEqual([]);
      const working = (await card())!;
      expect(labels(working)).toEqual(["Send"]);
      expect((await answer(working.id, { option_index: 1 })).status).toBe(400);
      expect(pane.sent).toEqual([]);
    });
  });

  test("forgets what the chat sent once its held message is answered: the same words after it are a new message", async () => {
    const box = heldScreen("❯ samemessage", "  ✻ Cooked for 1s · done");
    await withPane("claude", "idle", box, async (pane) => {
      expect(await card()).toBeNull();
      noteSubmitted("p_1", "same\u200bmessage");
      const shown = (await card())!;
      expect(shown.body).toBe("samemessage");
      expect(await answer(shown.id, { option_index: 0 })).toEqual(OK);
      expect(pane.sent).toEqual(["enter"]);
      expect(await card()).toBeNull();
    });
  });

  test("takes no grey placeholder or suggestion in Claude's empty box for a held message", async () => {
    // Claude Code 2.1.294, live: the empty box's own grey text (SGR 2), as herdr's ANSI read gives it
    const grey = (text: string) => `❯ \u001b[0m\u001b[2m${text}\u001b[0m`;
    await withPane("claude", "idle", heldScreen("❯ helloworld test"), async (pane) => {
      const shown = (await card())!;
      expect(labels(shown)).toEqual(["Send", "Discard"]);
      for (const empty of [grey('Try "how does <filepath> work?"'), grey("run the tests")]) {
        pane.screen = heldScreen(empty);
        expect(await card()).toBeNull();
        // Enter there would send Claude's suggestion, Ctrl+C would ask to leave Claude
        expect(await answer(shown.id, { option_index: 0 })).toEqual(CHANGED);
        expect(await answer(shown.id, { option_index: 1 })).toEqual(CHANGED);
      }
      expect(pane.sent).toEqual([]);
      pane.screen = heldScreen("❯ run the tests");
      expect((await card())?.body).toBe("run the tests");
      // a pane scrolled into its history: the viewport's older box and its grey text say nothing
      // about the message the live screen holds
      pane.screen = heldScreen("❯ helloworld test");
      pane.viewport = heldScreen(grey("run the tests"));
      expect((await card())?.body).toBe("helloworld test");
    });
  });

  test.skipIf(process.platform !== "linux")("opens the pending OmO form, navigates to a non-default row and confirms after redraw", async () => {
    for (const box of ["❯", "❯ ", "❯\n ", "❯│"]) await withOmo(async (pane) => {
      pane.screen = omoWidget(box);
      let at = 0;
      pane.onSent = (sent) => {
        if (sent === "alt+up") pane.screen = omoFormScreen(at);
        if (sent === "down") pane.screen = omoFormScreen(++at);
        if (sent === "enter") pane.screen = "Working…";
      };
      const prompt = (await card())!;
      expect(prompt).not.toBeNull();
      expect(await answer(prompt.id, { option_index: 1 })).toEqual(OK);
      expect(pane.sent).toEqual(["alt+up", "down", "enter"]);
    });
  });

  test.skipIf(process.platform !== "linux")("matches the call even when the full form reveals another question already answered", async () => {
    await withOmo(async (pane) => {
      const entry = JSON.parse(omoCall("q1"));
      entry.message.content[0].arguments.questions.push({ header: "Later", question: "Another?", options: [{ label: "Yes" }] });
      appendFileSync(pane.omo!.path, JSON.stringify(entry) + "\n");
      let at = 0;
      const draw = () => omoFormScreen(at).replace("→ QA    Submit", "→ QA    Later ✓    Submit").replace("0/1 answered", "1/2 answered");
      pane.onSent = (sent) => {
        if (sent === "down") at++;
        if (sent === "alt+up" || sent === "down") pane.screen = draw();
        if (sent === "enter") pane.screen = "Working…";
      };
      const prompt = (await card())!;
      expect(prompt.steps).toHaveLength(2);
      expect((await answer(prompt.id, { option_index: 1 })).status).toBe(200);
      expect(pane.sent).toEqual(["alt+up", "down", "enter"]);
    });
  });

  test.skipIf(process.platform !== "linux")("types a digit-prefixed reply only after opening the question's own answer field", async () => {
    await withOmo(async (pane) => {
      let at = 0;
      pane.onSent = (sent) => {
        if (sent === "alt+up" || sent === "backspace") pane.screen = omoFormScreen(at);
        if (sent === "down") pane.screen = omoFormScreen(++at);
        if (sent === "enter") pane.screen = pane.sent.at(-2)?.startsWith("text:") ? "Working…" : omoTypingScreen(omoFormScreen(at));
        if (sent.startsWith("text:")) pane.screen = omoTypingScreen(omoFormScreen(at), sent.slice(5));
      };
      const prompt = (await card())!;
      expect(await answer(prompt.id, { custom_text: "2 please" })).toEqual(OK);
      expect(pane.sent).toEqual(["alt+up", "backspace", "down", "down", "enter", "text:2 please", "enter"]);
    });
  });

  test.skipIf(process.platform !== "linux")("rejects an identical replacement call before sending any key", async () => {
    await withOmo(async (pane) => {
      const first = (await card())!;
      appendFileSync(pane.omo!.path, JSON.stringify({ type: "custom", customType: "ask-user:settlement", data: { requestId: "q1" } }) + "\n" + omoCall("q2"));
      expect(await answer(first.id, { option_index: 0 })).toEqual(CHANGED);
      expect(pane.sent).toEqual([]);
      expect((await card())!.id).not.toBe(first.id);
    });
  });

  test.skipIf(process.platform !== "linux")("rechecks the live OmO process before answering a cached-looking widget", async () => {
    await withOmo(async (pane) => {
      const first = (await card())!;
      pane.omo!.live = false;
      // Even an exact copy of the widget, without an obvious shell marker, is no longer owned.
      expect(await answer(first.id, { custom_text: "echo wrong target" })).toEqual(CHANGED);
      expect(pane.sent).toEqual([]);
      expect(await card()).toBeNull();
    });
  });

  test.skipIf(process.platform !== "linux")("sends no answer if opening the widget reveals another question", async () => {
    await withOmo(async (pane) => {
      const first = (await card())!;
      pane.onSent = () => { pane.screen = omoFormScreen(0, "Delete the workspace?"); };
      expect(await answer(first.id, { option_index: 1 })).toEqual(CHANGED);
      expect(pane.sent).toEqual(["alt+up"]);
    });
  });

  const sharedCall = (id: string, questions: { header: string; question: string }[]) => JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "toolUse",
    content: [{ type: "toolCall", id, name: "ask_user_question", arguments: { waitForAnswer: false,
      questions: questions.map((question) => ({ ...question, options: [{ label: "Continue" }, { label: "Cancel" }] })) } }] } }) + "\n";
  const twoShared = sharedCall("actual", [{ header: "QA", question: "Proceed with the build?" }, { header: "QB", question: "Proceed with the deploy?" }]);
  const decoyShared = sharedCall("decoy", [{ header: "Deploy", question: "Deploy now?" }]);
  const clippedSharedForm = `${omoRule}
 \u2192 1. Continue
   2. Cancel
   Type your own answer...
 Submit (0/2 answered) \u2014 Enter advances
 \u2191\u2193 move  1-9 select  space select  enter next  tab next question  c comment  esc cancel
${omoRule}
/tmp/work \u2022 main
(\ud83d\ude3a OmO Native)
`;

  test("names no call for a clipped form that one open call fits twice and a decoy call once (#2092)", () => {
    expect(parseInteractivePrompt("pi", clippedSharedForm, null, false, openOmoAsks(decoyShared))).toMatchObject({ agent: "omo", kind: "question" });
    expect(parseInteractivePrompt("pi", clippedSharedForm, null, false, openOmoAsks(twoShared))).toBeNull();
    expect(parseInteractivePrompt("pi", clippedSharedForm, null, false, openOmoAsks(`${twoShared}${decoyShared}`))).toBeNull();
    const twoMulti = twoShared.replaceAll('"question":"Proceed', '"multiSelect":true,"question":"Proceed');
    expect(openOmoAsks(twoMulti)[0]!.questions.every((question) => question.multiSelect)).toBe(true);
    expect(parseInteractivePrompt("pi", clippedSharedForm, null, false, openOmoAsks(`${twoMulti}${decoyShared}`))).toMatchObject({ question: "Deploy now?" });
  });

  test("keeps a clipped typed-answer card when another call's labels share only its first wrapped line, and refuses a true twin (#2092)", () => {
    // a 60-column pane wraps the first option after 54 characters; only its first row tells the calls apart from a rough look
    const prefix = "Continue deployment after completing the release safety".slice(0, 54);
    const call = (id: string, tails: string[]) => JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "toolUse",
      content: [{ type: "toolCall", id, name: "ask_user_question", arguments: { waitForAnswer: false,
        questions: tails.map((tail, at) => ({ header: `Q${at}`, question: `Question ${id}${at}`, options: [{ label: prefix + tail }, { label: "Cancel" }] })) } }] } }) + "\n";
    const rule = "\u2500".repeat(60);
    const screen = [rule, ` \u2192 1. ${prefix}`, "y checks", "   2. Cancel", "   Type your own answer...",
      " Your answer (enter to save, \u2191\u2193 back to options, esc to", " discard)", " > custom draft", " Submit (0/1 answered) \u2014 Enter advances",
      " enter save and next  \u2191\u2193 back to options  tab next question", " esc discard", rule, "/tmp/work \u2022 main", "(\ud83d\ude3a OmO Native)", ""].join("\n");
    const actual = call("visible", ["y checks"]);
    const read = (calls: string) => parseInteractivePrompt("pi", screen, null, false, openOmoAsks(calls));
    const alone = read(actual);
    expect(alone).toMatchObject({ agent: "omo", kind: "menu", question: "Question visible0" });
    expect(read(`${actual}${call("incompatible", ["y report", "y summary"])}`)?.id).toBe(alone!.id);
    expect(read(`${actual}${call("twin", ["y checks", "y checks"])}`)).toBeNull();
  });

  test.skipIf(process.platform !== "linux")("answers no call when the opened form is clipped and another call fits it too (#2092)", async () => {
    await withOmo(async (pane) => {
      writeFileSync(pane.omo!.path, JSON.stringify({ type: "session", id: "qa-session-488", cwd: pane.cwd }) + "\n" + twoShared + decoyShared);
      pane.screen = omoWidget().replace("? Question pending (1 unanswered) \u00b7 30m\n QA \u2014 Which one?\n [ First ] [ Second ]",
        "? 2 questions pending \u00b7 30m\n Deploy \u2014 Deploy now?\n [ Continue ] [ Cancel ]");
      const prompt = (await card())!;
      expect(prompt).toMatchObject({ agent: "omo", question: "Deploy now?" });
      pane.onSent = (sent) => { if (sent === "alt+up") pane.screen = clippedSharedForm; };
      expect(await answer(prompt.id, { option_index: 0 })).toEqual(CHANGED);
      expect(pane.sent).toEqual(["alt+up"]);
    });
  });

  test.skipIf(process.platform !== "linux")("offers a reply-only card when the call has no predefined options", async () => {
    await withOmo(async (pane) => {
      writeFileSync(pane.omo!.path, JSON.stringify({ type: "session", id: "qa-session-488", cwd: pane.cwd }) + "\n" + omoCall("reply-only", []).replace(',"options":[]', ""));
      pane.screen = omoWidget().replace("[ First ] [ Second ] ", "");
      const prompt = (await card())!;
      expect(prompt.options).toEqual([]);
      expect(prompt.custom_option_index).toBe(0);
      const form = omoFormScreen(0, "Which one?", []);
      pane.onSent = (sent) => {
        if (sent === "alt+up" || sent === "backspace") pane.screen = form;
        if (sent === "enter") pane.screen = pane.sent.at(-2)?.startsWith("text:") ? "Working…" : omoTypingScreen(form);
        if (sent.startsWith("text:")) pane.screen = omoTypingScreen(form, sent.slice(5));
      };
      expect((await answer(prompt.id, { custom_text: "my answer" })).status).toBe(200);
      expect(pane.sent).toEqual(["alt+up", "backspace", "enter", "text:my answer", "enter"]);
    });
  });

  const menu = (rows: string[], at = 0, above = "Conversation interrupted") =>
    `${above}\n\n${rows.map((row, index) => `${index === at ? "›" : " "} ${index + 1}. ${row}`).join("\n")}\n\nPress enter to continue\n`;
  const RESUME = ["Resume the task", "Start over", "Quit"];
  const DELETE = ["Keep the branch", "Delete the branch", "Quit"];
  const gjcSelector = (at = 0, rows = ["OpenAI-compatible", "Anthropic-compatible"]) =>
    `Step 1: Compatibility\n\n${rows.map((row, index) => `${index === at ? "❯" : " "} ${row}`).join("\n")}\n[↑↓ to navigate, Enter to select, Esc to cancel]\n`;

  function moving(pane: Pane, rows: string[], draw: (at: number) => string = (at) => menu(rows, at), start = 0): void {
    let at = start;
    pane.onSent = (sent) => {
      if (sent === "down") at = Math.min(rows.length - 1, at + 1);
      if (sent === "up") at = Math.max(0, at - 1);
      pane.screen = draw(at) + (sent.startsWith("text:") ? `\n${sent.slice(5)}\n` : "");
    };
  }

  const gjcCustomScreen = (at = 0, draft: string | null = null, question = "Which scope?") =>
    `──────────────\n\n${question}\n\n──────────────\n${["Read only", "Other (type your own)", "Ask about these choices"].map((label, index) => `│${at === index ? "" : " "} ${label} │`).join("\n")}\n──────────────\n\n${draft === null ? "↑/↓ select enter esc PgUp/PgDn/Ctrl+u/d: question · Wheel: transcript" : `> ${draft}\n\nenter submit esc back to options ctrl+g external editor PgUp/PgDn: question · Wheel: transcript`}\n\n──────────────\n`;

  test("matches a GJC editor below thousands of quoted body rows without losing its identity", () => {
    const body = "> Quoted body details\n".repeat(4_000);
    const question = `${body}Which scope?`;
    const expected = parsedByPublicPrompt.get(parseFallbackPrompt("gjc", gjcCustomScreen(0, null, question)))!;
    expect(expected.body).toHaveLength(12_000);
    expect(gjcCustomEditorMatches(gjcCustomScreen(1, "", question), expected, "")).toBe(true);
    expect(gjcCustomEditorMatches(gjcCustomScreen(1, "Original\n> draft", question), expected, "Original > draft")).toBe(true);
    expect(gjcCustomEditorMatches(gjcCustomScreen(1, "Original \n draft", question), expected, "Original  draft")).toBe(true);
    const wrapped = ["Original", ...Array<string>(32).fill("> draft")];
    expect(gjcCustomEditorMatches(gjcCustomScreen(1, wrapped.join("\n"), question), expected, wrapped.join(" "))).toBe(true);
    expect(gjcCustomEditorMatches(gjcCustomScreen(1, "Changed draft", question), expected, "Original draft")).toBe(false);
    expect(gjcCustomEditorMatches(gjcCustomScreen(1, "", `${body}Changed details\nWhich scope?`), expected, "")).toBe(false);
  });

  test.each(["editor stays open", "editor closes during the look", "editor shows the paste a read late"])("GJC submits a pasted draft only if the %s", async (state) => {
    await withPane("gjc", "blocked", gjcCustomScreen(), async (pane) => {
      let at = 0;
      let opened = false;
      let shown: string | undefined;
      pane.onSent = (sent) => {
        if (sent === "down") at++;
        if (sent === "enter") opened = true;
        const draft = sent.startsWith("text:") ? sent.slice(5).replace("\u001b[200~", "").replace("\u001b[201~", "") : "";
        // GJC redraws a paste a moment after its write (#3999 keeps the bounded wait for it)
        if (draft && state === "editor shows the paste a read late") { shown = draft; pane.screen = gjcCustomScreen(at, ""); return; }
        pane.screen = gjcCustomScreen(at, opened ? draft : null);
      };
      let reads = 0;
      pane.onRead = () => { if (shown !== undefined && ++reads === 3) { pane.screen = gjcCustomScreen(at, shown); shown = undefined; } };
      const prompt = (await card())!;
      expect(prompt.custom_option_index).toBe(1);
      const closes = state === "editor closes during the look";
      const text = "text:\u001b[200~/scope 읽기 전용\u001b[201~";
      const beforeKey = async () => { if (closes && pane.sent.at(-1) === text) pane.screen = "Ready\n\n❯ unsent draft"; };
      expect(await answer(prompt.id, { custom_text: "/scope 읽기 전용" }, { beforeKey })).toEqual(closes
        ? CHANGED : OK);
      expect(pane.sent).toEqual(["down", "enter", text, ...(closes ? [] : ["enter"])]);
    });
  });

  test.each([
    ["editor stays open", "notes.txt", "notes.txt", true],
    ["editor closes during the look", "notes.txt", "notes.txt", false],
    ["editor redraws a read late", "notes.txt", "", true],
    ["editor redraws a prefix first", "notes.txt", "not", true],
    ["editor changes whitespace", "notes.txt", "notes .txt", false],
    ["editor adds a nonbreaking space at a wrap", "notes.txt", "notes.\u00a0\ntxt", false],
    ["editor adds plain spaces at a wrap", "notes.txt", "notes.  \ntxt", false],
    ["editor wraps at a word", "new notes.txt", "new\nnotes.txt", true],
    ["editor wraps inside a word", "notes.txt", "notes.\ntxt", true],
  ] as const)("Antigravity write-in: %s", async (state, draft, drawn, submits) => {
    const initial = readFileSync(new URL("./fixtures/agy-1.5.6-ask.txt", import.meta.url), "utf8");
    const selected = initial.replace("> 1. (Recommended) hello.txt", "  1. (Recommended) hello.txt").replace("  3. Write-in...", "> 3. Write-in...");
    const editor = (text: string) => selected.replace(/  ↑\/↓ Navigate[\s\S]*$/, `  Your answer:\n  > ${text}\n\nenter Submit · esc Back\n`);
    await withPane("agy", "blocked", initial, async (pane) => {
      const prompt = (await card())!;
      const text = `text:${draft}`;
      let reads = 0;
      if (state.startsWith("editor redraws")) {
        pane.onRead = () => { if (pane.sent.at(-1) === text && ++reads === 3) pane.screen = editor(draft); };
      }
      pane.onSent = (sent) => {
        if (sent === "down") pane.screen = pane.sent.length === 1
          ? initial.replace("> 1. (Recommended) hello.txt", "  1. (Recommended) hello.txt").replace("  2. bye.txt", "> 2. bye.txt") : selected;
        if (sent === "enter" && pane.sent.length === 3) pane.screen = editor("");
        if (sent === text) pane.screen = editor(drawn);
      };
      const beforeKey = async () => { if (state === "editor closes during the look" && pane.sent.at(-1) === text) pane.screen = "❯ unsent draft"; };
      expect(await answer(prompt.id, { custom_text: draft }, { beforeKey })).toEqual(submits
        ? OK : CHANGED);
      expect(pane.sent).toEqual(["down", "down", "enter", text, ...(submits ? ["enter"] : [])]);
    });
  });

  test("does not type a GJC Other answer into a dismissed or replaced editor", async () => {
    for (const next of ["Ready\n\n❯ ", gjcCustomScreen(1, "", "A different question?")]) {
      await withPane("gjc", "blocked", gjcCustomScreen(), async (pane) => {
        pane.onSent = (sent) => { pane.screen = sent === "down" ? gjcCustomScreen(1) : next; };
        expect(await answer((await card())!.id, { custom_text: "Never send this to the composer" })).toEqual(CHANGED);
        expect(pane.sent).toEqual(["down", "enter"]);
      });
    }
  });

  test("does not submit a GJC custom draft after its editor closes or the draft changes", async () => {
    // Soft wrapping can put the space between words at the row boundary.
    for (const next of ["Ready\n\n❯ ", gjcCustomScreen(1, "Changed locally"), gjcCustomScreen(1, "Original\nchanged"), gjcCustomScreen(1, "Original  draft"), gjcCustomScreen(1, "Original")]) {
      await withPane("gjc", "blocked", gjcCustomScreen(), async (pane) => {
        pane.onSent = (sent) => {
          if (sent === "down") pane.screen = gjcCustomScreen(1);
          else if (sent === "enter") pane.screen = gjcCustomScreen(1, "");
          else if (sent.startsWith("text:")) pane.screen = next;
        };
        expect(await answer((await card())!.id, { custom_text: "Original draft" })).toEqual(CHANGED);
        expect(pane.sent).toEqual(["down", "enter", "text:\u001b[200~Original draft\u001b[201~"]);
      });
    }
  });

  test.each([
    ["Original draft", "Original\ndraft"],
    ["Original draft", "Orig\ninal draft"],
    ["Original > draft", "Original\n> draft"],
    ["Original  draft", "Original \n draft"],
  ])("submits soft-wrapped GJC draft %s from the live drawing while the viewport shows history", async (text, draft) => {
    await withPane("gjc", "blocked", gjcCustomScreen(), async (pane) => {
      pane.visibleScreen = "Earlier output\n\n❯ ";
      pane.onSent = (sent) => {
        if (sent === "down") pane.screen = gjcCustomScreen(1);
        else if (sent === "enter") pane.screen = gjcCustomScreen(1, "");
        else if (sent.startsWith("text:")) pane.screen = gjcCustomScreen(1, draft);
      };
      expect(await answer((await card())!.id, { custom_text: text })).toEqual(OK);
      expect(pane.sent).toEqual(["down", "enter", `text:\u001b[200~${text}\u001b[201~`, "enter"]);
    });
  });

  test("rejects a GJC editor whose question body changes beyond the display cap", async () => {
    const body = "Approval details ".repeat(800);
    const draw = (at: number, draft: string | null, suffix: string) =>
      gjcCustomScreen(at, draft, `${body}${suffix}\nWhich scope?`);
    for (const changedAfterPaste of [false, true]) {
      await withPane("gjc", "blocked", draw(0, null, "Original"), async (pane) => {
        pane.onSent = (sent) => {
          if (sent === "down") pane.screen = draw(1, null, "Original");
          else if (sent === "enter") pane.screen = draw(1, "", changedAfterPaste ? "Original" : "Changed");
          else if (sent.startsWith("text:")) pane.screen = draw(1, "My answer", "Changed");
        };
        const prompt = (await card())!;
        expect(prompt.body).toHaveLength(12_000);
        expect(await answer(prompt.id, { custom_text: "My answer" })).toEqual(CHANGED);
        expect(pane.sent).toEqual(changedAfterPaste
          ? ["down", "enter", "text:\u001b[200~My answer\u001b[201~"]
          : ["down", "enter"]);
      });
    }
  });

  test("never uses a historical GJC editor when the live drawing has closed", async () => {
    await withPane("gjc", "blocked", gjcCustomScreen(), async (pane) => {
      pane.onSent = (sent) => {
        if (sent === "down") pane.screen = gjcCustomScreen(1);
        else if (sent === "enter") {
          pane.screen = "Ready\n\n❯ ";
          pane.visibleScreen = gjcCustomScreen(1, "");
        } else if (sent.startsWith("text:")) pane.visibleScreen = gjcCustomScreen(1, "Do not send");
      };
      expect(await answer((await card())!.id, { custom_text: "Do not send" })).toEqual(CHANGED);
      expect(pane.sent).toEqual(["down", "enter"]);
    });
  });

  test("does not resume GJC text delivery after seeing its editor dismissed once", async () => {
    await withPane("gjc", "blocked", gjcCustomScreen(), async (pane) => {
      let editorReads = 0;
      pane.onSent = (sent) => {
        if (sent === "down") pane.screen = gjcCustomScreen(1);
        if (sent === "enter") pane.onRead = () => {
          editorReads++;
          pane.screen = editorReads === 1 ? "Ready\n\n❯ " : gjcCustomScreen(1, "");
        };
      };
      expect(await answer((await card())!.id, { custom_text: "Do not replay" })).toEqual(CHANGED);
      expect(pane.sent).toEqual(["down", "enter"]);
      expect(editorReads).toBe(1);
    });
  });

  test("recognizes numbered GJC Other before the clarification row and refuses control characters", () => {
    const prompt = parseFallbackPrompt("gjc", gjcCustomScreen().replace("Other (type your own)", "2. Other (type your own)"));
    expect(prompt.custom_option_index).toBe(1);
    expect(() => answerKeys(prompt, { option_index: 1 })).toThrow();
    expect(() => answerKeys(prompt, { custom_text: "bad\u001b[201~input" })).toThrow();
    expect(() => answerKeys(prompt, { custom_text: "Use\nthe terminal" })).toThrow();
  });

  test("shows GJC startup and unnumbered selectors, confirming moves and refusing changes", async () => {
    const framed = (at: number, tick: number) => `Output ${tick}\n◷ 12h${tick}m\n──────────────\n\n${gjcSelector(at)}\n──────────────\n`;
    const framedApproval = (target: string, at = 0) => `──────────────\n\n Delete ${target}.\n\n ────────── \n\n Proceed?\n\n${at === 0 ? "❯" : " "} Yes\n${at === 1 ? "❯" : " "} No\n\nup/down navigate  enter select  esc cancel\n\n──────────────\n`;
    const four = ["First", "Second", "Third", "Fourth"];
    for (const [status, initial, pick, expected, sent, setup, expectLabels] of [
      ["idle", gjcSelector().replace("[↑↓ to navigate, Enter to select, Esc to cancel]", "up/down navigate  enter select  esc cancel"), 0, OK, ["enter"], () => undefined, ["OpenAI-compatible", "Anthropic-compatible", "Esc"]],
      ["blocked", gjcSelector(), 1, OK, ["down", "enter"], (p: Pane) => { let at = 0; p.onSent = (s) => { if (s === "down") at = Math.min(1, at + 1); if (s === "up") at = Math.max(0, at - 1); p.screen = gjcSelector(at); }; }, ["OpenAI-compatible", "Anthropic-compatible", "Esc"]],
      ["blocked", gjcSelector(), 1, CHANGED, ["down"], (p: Pane) => { p.onSent = (s) => { if (s === "down") p.screen = gjcSelector(1, ["Resume", "Delete"]); }; }, undefined],
      ["blocked", framed(0, 23), 1, OK, ["down", "enter"], (p: Pane) => { p.screen = framed(0, 24); p.onSent = (s) => { if (s === "down") p.screen = framed(1, 25); }; }, undefined],
      ["blocked", framedApproval("staging"), 1, CHANGED, ["down"], (p: Pane) => { p.onSent = (s) => { if (s === "down") p.screen = framedApproval("production", 1); }; }, undefined],
      ["blocked", gjcSelector(0, four), 3, OK, ["down", "down", "down", "enter"], (p: Pane) => { let at = 0; p.onSent = (s) => { if (s === "down") p.screen = gjcSelector(++at, four); }; }, undefined],
      ["blocked", gjcSelector(0, four), 3, CHANGED, ["down"], (p: Pane) => { p.onSent = (s) => { if (s === "down") p.screen = "Ready\n\n❯ \n"; }; }, undefined],
    ] as const) {
      await withPane("gjc", status, initial, async (pane) => {
        const prompt = (await card())!;
        if (expectLabels) expect(labels(prompt)).toEqual([...expectLabels]);
        if (status === "blocked" && expectLabels) expect(prompt.fallback).toBe(true);
        setup(pane);
        expect(await answer(prompt.id, { option_index: pick })).toEqual(expected);
        expect(pane.sent).toEqual([...sent]);
      });
    }
  });

  test("moves to the row and confirms it while the menu stays the card's", async () => {
    await withPane("codex", "blocked", menu(RESUME), async (pane) => {
      moving(pane, RESUME);
      const prompt = (await card())!;
      expect(labels(prompt)).toEqual(RESUME);
      expect(await answer(prompt.id, { option_index: 2 })).toEqual(OK);
      expect(pane.sent).toEqual(["down", "down", "enter"]);
    });
  });

  test("tells its listeners as an answer begins, before any key, and once it was delivered to a card the agent waits on", async () => {
    await withPane("codex", "blocked", menu(RESUME), async (pane) => {
      moving(pane, RESUME);
      const told: string[] = [];
      const stop = onPromptAnswering((paneId) => {
        told.push(`${paneId} begins after ${pane.sent.length} keys`);
        return (delivered) => { told.push(`${delivered ? "delivered" : "not delivered"} after ${pane.sent.length} keys`); };
      });
      try {
        expect(await answer((await card())!.id, { option_index: 2 })).toEqual(OK);
        expect(told).toEqual(["p_1 begins after 0 keys", "delivered after 3 keys"]);
      } finally { stop(); }
    });
  });

  test("tells no listener an answer to a picker the user opened was delivered to a card the agent waits on", async () => {
    await withPane("claude", "idle", claudeModelList(1), async () => {
      const told: string[] = [];
      const stop = onPromptAnswering((paneId) => (delivered) => { told.push(`${paneId} ${String(delivered)}`); });
      try {
        expect(await answer((await card())!.id, { option_index: 1 })).toEqual(OK);
        expect(told).toEqual(["p_1 false"]);
      } finally { stop(); }
    });
  });

  /** Claude's question with option previews, its cursor on `at`: the box is redrawn for the option under it */
  const previewQuestion = (at: number): string => {
    const rows = ["Grid", "List"];
    const box = ["┌──────────────────┐", `│ ${rows[at]!.padEnd(16)} │`, "└──────────────────┘"];
    const option = (row: string, index: number) => `${index === at ? "❯" : " "} ${index + 1}. ${row.padEnd(20)}${box[index] ?? ""}`;
    return `${"─".repeat(80)}\n←  ☐ Layout  ✔ Submit  →\n\nWhich layout?\n\n${rows.map(option).join("\n")}\n${" ".repeat(25)}${box[2]}\n\n${" ".repeat(25)}Notes: press n to add notes\n\n${"─".repeat(80)}\n  Chat about this\n\nEnter to select · ↑/↓ to navigate · n to add notes · Tab to switch questions · Esc to cancel\n`;
  };

  test("moves to a previewed option and confirms it while the box is redrawn for it", async () => {
    await withPane("claude", "blocked", previewQuestion(0), async (pane) => {
      moving(pane, ["Grid", "List"], previewQuestion);
      const prompt = (await card())!;
      expect(labels(prompt)).toEqual(["Grid", "List"]);
      expect(await answer(prompt.id, { option_index: 1 })).toEqual(OK);
      expect(pane.sent).toEqual(["down", "enter"]);
    });
  });

  test("waits out a screen caught half drawn after a move", async () => {
    await withPane("codex", "blocked", menu(RESUME), async (pane) => {
      const prompt = (await card())!;
      // the ↓ clears the menu before it draws it again: a read in between finds no menu at all
      pane.onSent = (sent) => {
        if (sent !== "down") return;
        pane.screen = "";
        setTimeout(() => { pane.screen = menu(RESUME, 1); }, 80);
      };
      expect(await answer(prompt.id, { option_index: 1 })).toEqual(OK);
      expect(pane.sent).toEqual(["down", "enter"]);
    });
  });

  test("presses no Enter into a replaced menu, a cursor moved in the terminal, or after asking ended", async () => {
    for (const [agent, status, screen, mutate] of [
      ["codex", "blocked", menu(RESUME), (p: Pane) => { p.screen = menu(DELETE, 1, "Branch cleanup"); }],
      ["codex", "blocked", menu(RESUME), (p: Pane) => { p.screen = menu(RESUME, 2); }],
      ["codex", "blocked", menu(RESUME), (p: Pane) => { promptWaitEnded("p_1"); p.screen = menu(RESUME, 1); }],
      ["pi", "idle", dialog("Allow dangerous command?", ALLOW, 0), (p: Pane) => { promptWaitEnded("p_1"); p.screen = dialog("Allow dangerous command?", ALLOW, 1); }],
    ] as const) {
      await withPane(agent, status, screen, async (pane) => {
        const prompt = (await card())!;
        pane.onSent = () => mutate(pane);
        expect(await answer(prompt.id, { option_index: 1 })).toEqual(CHANGED);
        expect(pane.sent).toEqual(["down"]);
      });
    }
    expect(parseInteractivePrompt("codex", menu(RESUME, 2))!.id).toBe(parseInteractivePrompt("codex", menu(RESUME, 0))!.id);
  });

  const QUESTION = (rows: string[], at: number) => `
☐ Dataset

Which evaluation dataset should we use?

${rows.map((row, index) => `${index === at ? "❯" : " "} ${index + 1}. ${row}`).join("\n")}
────────────────────────────
  ${rows.length + 1}. Chat about this

Enter to select · ↑/↓ to navigate · Esc to cancel
`;
  const DATASETS = ["LM-O", "YCB-V", "Type something."];

  const editorCases = [
    ["the typed answer is unchanged", (screen: string) => screen, 200],
    ["words were added to the editor", (screen: string) => screen.replace("card words", "card words AND MINE"), 409],
    ["the question closed", () => "❯ an unsent composer draft", 409],
  ] as const;

  const expectEditor = (result: { status: number; code?: string }, sent: string[], status: 200 | 409, prefix: string[], suffix = ["enter"]) =>
    expect([result, sent]).toEqual(status === 200 ? [OK, [...prefix, ...suffix]] : [CHANGED, prefix]);

  describe.each(["q1", "review"] as const)("OmO %s editor", (part) => {
    const initial = fixture(`question-steps-omo-5.1.51-${part}.txt`);
    const editing = part === "q1" ? fixture("question-steps-omo-5.1.51-q1-typing.txt").replace("> x\n", ">\n") : initial;
    test.each(editorCases)("verifies typed Enter when %s", async (_, change, status) => {
      await withPane("omo", "blocked", initial, async (pane) => {
        const prompt = (await card())!;
        const open = part === "q1" ? ["backspace", "down", "down", "enter"] : [];
        pane.onSent = (sent) => {
          if (sent === "enter" && pane.sent.length === open.length) pane.screen = editing;
          if (sent === "text:card words") pane.screen = change(editing.replace(/^>$/m, "> card words"));
          if (sent === "enter" && pane.sent.length > open.length) pane.screen = "❯";
        };
        expectEditor(await answer(prompt.id, { custom_text: "card words" }), pane.sent, status, [...open, "text:card words"]);
      });
    });
  });

  const openCodeWrapped = "a".repeat(108);
  const openCodeEditorCases = [
    ...editorCases.map(([name, change, status]) => [name, change, status, "card words"] as const),
    ["the editor wraps at a dropped space", (screen: string) => screen.replace(`${openCodeWrapped} words`, `${openCodeWrapped} \n  ┃     words`), 200, `${openCodeWrapped} words`],
    ["a wrap splits a word", (screen: string) => screen.replace(`${openCodeWrapped}words`, `${openCodeWrapped}\n  ┃     words`), 200, `${openCodeWrapped}words`],
    ["the textarea shows only its placeholder", (screen: string) => screen, 409, "Type your own answer"],
    ["a different question shows the same typed answer", (screen: string) => screen.replace("Which color do you prefer?", "Which color should I avoid?"), 409, "card words"],
  ] as const;

  test.each(openCodeEditorCases)("OpenCode v1 verifies typed Enter when %s", async (_, change, status, text) => {
    const initial = fixture("opencode-question-1.2.27-single-wide.txt");
    const editor = (val: string) => initial.replace("┃  3. Type your own answer\n", `┃  3. Type your own answer\n  ┃     ${val}\n`);
    await withPane("opencode", "blocked", initial, async (pane) => {
      const prompt = (await card())!;
      pane.onSent = (sent) => {
        if (sent === "text:3") pane.screen = editor("Type your own answer");
        if (sent === `text:${text}`) pane.screen = change(editor(sent.slice(5)));
      };
      expectEditor(await answer(prompt.id, { custom_text: text }), pane.sent, status, ["text:3", `text:${text}`]);
    });
  });

  const bareClaude = fixture("claude-question-words-2.1.311-120.txt").replace(/^ ☐ Fix\n/m, "").replace("❯ 1. Patch", "  1. Patch").replace("  3. Type something.", "❯ 3. Type something.");
  test.each([
    ["Claude", QUESTION(DATASETS, 2), (s: string) => s, () => QUESTION([...DATASETS.slice(0, 2), "card words"], 2), ["enter"]],
    ["bare Claude question", bareClaude, (s: string) => s, () => bareClaude.replace("Type something.", "card words"), ["enter"]],
    ["Claude multi-select", claudeFruitQuestion("Other"), (s: string) => s, () => claudeFruitQuestion("Other", "card words"), ["down", "enter"]],
  ] as const)("%s verifies typed Enter", async (kind, initial, _noop, typedScreen, suffix) => {
    for (const [, change, status] of editorCases) {
      await withPane("claude", "blocked", initial, async (pane) => {
        const prompt = (await card())!;
        pane.onSent = (sent) => {
          if (sent === "text:card words") pane.screen = change(typedScreen());
          if (kind === "Claude multi-select" && sent === "down" && pane.screen.includes("card words")) pane.screen = change(claudeFruitQuestion("Submit", "card words"));
          if (sent === "enter") pane.screen = "❯";
        };
        expectEditor(await answer(prompt.id, { custom_text: "card words" }), pane.sent, status, ["text:card words"], [...suffix]);
      });
    }
  });

  test("Claude multi-select sends no Enter when the question closes during the look after Down", async () => {
    await withPane("claude", "blocked", claudeFruitQuestion("Other"), async (pane) => {
      const prompt = (await card())!;
      pane.onSent = (sent) => {
        if (sent === "text:Kiwi") pane.screen = claudeFruitQuestion("Other", "Kiwi");
        if (sent === "down") pane.screen = claudeFruitQuestion("Submit", "Kiwi");
      };
      const beforeKey = async () => { if (pane.sent.at(-1) === "down") pane.screen = "❯ an unsent composer draft"; };
      expect(await answer(prompt.id, { custom_text: "Kiwi" }, { beforeKey })).toEqual(CHANGED);
      expect(pane.sent).toEqual(["text:Kiwi", "down"]);
    });
  });

  test("types a custom answer only into the question it was written for", async () => {
    await withPane("claude", "blocked", QUESTION(DATASETS, 0), async (pane) => {
      let at = 0;
      pane.onSent = (sent) => {
        if (sent === "down") pane.screen = QUESTION(DATASETS, ++at);
        if (sent.startsWith("text:")) pane.screen = QUESTION([...DATASETS.slice(0, 2), sent.slice(5)], at);
        if (sent === "enter") pane.screen = "❯";
      };
      const prompt = (await card())!;
      expect(await answer(prompt.id, { custom_text: "the internal set" })).toEqual(OK);
      expect(pane.sent).toEqual(["down", "down", "text:the internal set", "enter"]);
    });
    await withPane("claude", "blocked", QUESTION(DATASETS, 0), async (pane) => {
      const prompt = (await card())!;
      pane.onSent = () => { pane.screen = QUESTION(["main", "release", "Type something."], 2); };
      expect(await answer(prompt.id, { custom_text: "the internal set" })).toEqual(CHANGED);
      expect(pane.sent).toEqual(["down"]);
    });
  });

  const FOOTER = "\n────────────────────────────────────────\n/tmp/app\n0.0%/215k (auto)                                        some-model • medium\n";
  const dialog = (title: string, rows: string[], at: number) =>
    `────────────────────────────────────────\n\n ${title}\n\n${rows.map((row, index) => `${index === at ? " → " : "   "}${row}`).join("\n")}\n ↑↓ navigate  enter select  escape/ctrl+c cancel\n────────────────────────────────────────${FOOTER}`;
  const ALLOW = ["Allow once", "Always allow", "Block"];

  test("offers no card and sends no key once pi has ended under its dialog's last screen", async () => {
    // pi's last dialog stays on the screen with one line of whatever came next under its footer, which reads
    // like an extension's status line: only pi holding the pane's input tells them apart
    for (const after of ["Killed", "host%", "user@host:~/app$ rm -rf build", "progress 90%"]) {
      await withPane("pi", "idle", `${dialog("Allow dangerous command?", ALLOW, 0)}${after}\n`, async (pane) => {
        const prompt = (await card())!;
        expect(prompt).not.toBeNull();
        pane.piGone = true;
        expect(await card()).toBeNull();
        expect(await answer(prompt.id, { option_index: 2 })).toEqual(CHANGED);
        expect(pane.sent).toEqual([]);
      });
    }
    await withPane("pi", "idle", dialog("Allow dangerous command?", ALLOW, 0), async (pane) => {
      moving(pane, ALLOW, (at) => dialog("Allow dangerous command?", ALLOW, at));
      const prompt = (await card())!;
      pane.onSent = () => { pane.piGone = true; };
      expect(await answer(prompt.id, { option_index: 2 })).toEqual(CHANGED);
      expect(pane.sent).toEqual(["down"]);
    });
  });

  test("answers pi's dialog once its cursor is on the row, and no other dialog in its place", async () => {
    // pi stays idle while a dialog waits, and a dialog with its cursor off the first row has no card
    await withPane("pi", "idle", dialog("Allow dangerous command?", ALLOW, 0), async (pane) => {
      moving(pane, ALLOW, (at) => dialog("Allow dangerous command?", ALLOW, at));
      const prompt = (await card())!;
      expect(await answer(prompt.id, { option_index: 2 })).toEqual(OK);
      expect(pane.sent).toEqual(["down", "down", "enter"]);
    });
    await withPane("pi", "idle", dialog("Allow dangerous command?", ALLOW, 0), async (pane) => {
      const prompt = (await card())!;
      pane.onSent = () => { pane.screen = dialog("Delete the session?", ["Keep it", "Delete it"], 1); };
      expect(await answer(prompt.id, { option_index: 1 })).toEqual(CHANGED);
      expect(pane.sent).toEqual(["down"]);
    });
  });

  test("presses no Enter once the asking ended under its moves, though the same menu shows again", async () => {
    await withPane("codex", "blocked", menu(RESUME), async (pane) => {
      const prompt = (await card())!;
      pane.onSent = () => { promptWaitEnded("p_1"); pane.screen = menu(RESUME, 1); };
      expect(await answer(prompt.id, { option_index: 1 })).toEqual(CHANGED);
      expect(pane.sent).toEqual(["down"]);
    });
    await withPane("pi", "idle", dialog("Allow dangerous command?", ALLOW, 0), async (pane) => {
      const prompt = (await card())!;
      pane.onSent = () => { promptWaitEnded("p_1"); pane.screen = dialog("Allow dangerous command?", ALLOW, 1); };
      expect(await answer(prompt.id, { option_index: 1 })).toEqual(CHANGED);
      expect(pane.sent).toEqual(["down"]);
    });
  });

  test("a read by another device while the answer redraws the menu ends no asking", async () => {
    await withPane("pi", "idle", dialog("Allow dangerous command?", ALLOW, 0), async (pane) => {
      const prompt = (await card())!;
      let at = 0;
      let polled: Promise<InteractivePrompt | null> | undefined;
      pane.onSent = (sent) => {
        if (sent === "down") at += 1;
        pane.screen = dialog("Allow dangerous command?", ALLOW, at);
        polled ??= card();
      };
      expect(await answer(prompt.id, { option_index: 2 })).toEqual(OK);
      expect(pane.sent).toEqual(["down", "down", "enter"]);
      expect(await polled).toBeNull();
    });
  });

  test("starts nothing that cannot be undone for a request that was given up", async () => {
    await withPane("codex", "blocked", menu(RESUME), async (pane) => {
      moving(pane, RESUME);
      const prompt = (await card())!;
      const abort = new AbortController();
      const moved = pane.onSent!;
      pane.onSent = (sent) => { moved(sent); abort.abort(); };
      const url = new URL("http://127.0.0.1/api/pane/prompt/answer");
      const response = (await handlePromptRequest(new Request(url, { method: "POST", signal: abort.signal, body: JSON.stringify({ pane_id: "p_1", prompt_id: prompt.id, option_index: 1 }) }), url))!;
      expect(response.status).toBe(409);
      expect(pane.sent).toEqual(["down"]);
    });
  });

  const OMP = (rows: string[], at: number, question = "Which target?") => `
╭─ Ask ───────────────────╮
│ ${question}
├─────────────────────────┤
${rows.map((row, index) => `│${index === at ? "❯" : " "} ○ ${row}`).join("\n")}
├─────────────────────────┤
│ Enter select · n note · ↑/↓ move · Esc cancel
╰─────────────────────────╯
`;
  const TARGETS = ["Jetson Orin", "RK3588", "Other (type your own)"];

  test.each(editorCases)("omp verifies typed Enter when %s", async (_, change, status) => {
    // omp's Ask opens a HookEditor panel titled "Custom answer: <question>".
    const editor = (text: string) => [
      "╭─ Custom answer: Which target? ──────────────────────────────╮",
      "│                                                             │",
      `│ > ${`${text}▏`.padEnd(57)} │`,
      "│                                                             │",
      "│ ⏎ or Ctrl+Q submit  ⎋ cancel  Ctrl+G external editor         │",
      "│                                                             │",
      "╰─────────────────────────────────────────────────────────────╯",
    ].join("\n");
    await withPane("omp", "blocked", OMP(TARGETS, 0), async (pane) => {
      let at = 0;
      pane.onSent = (sent) => {
        if (sent === "down") pane.screen = OMP(TARGETS, ++at);
        if (sent === "enter" && pane.sent.length === 3) pane.screen = editor("");
        if (sent === "text:card words") pane.screen = change(editor(sent.slice(5)));
      };
      const prompt = (await card())!;
      const result = await answer(prompt.id, { custom_text: "card words" });
      const sent = ["down", "down", "enter", "text:card words"];
      expect([result, pane.sent]).toEqual(status === 200
        ? [OK, [...sent, "enter"]]
        : [CHANGED, sent]);
    });
  });

  test("omp custom editor verification accepts the real HookEditor padding and rejects lookalikes", () => {
    const screen = readFileSync(new URL("./fixtures/omp-custom-editor-18.10.4.txt", import.meta.url), "utf8");
    const prompt = { question: "Add a fictional note for the report." } as TypedEditorAnswer["prompt"];
    const answer = (text: string, shown = screen, asked = prompt) => ompCustomEditorMatches(shown, { prompt: asked, text });
    expect(answer("fictional compatibility note")).toBe(true);
    expect(answer("different note")).toBe(false);
    expect(answer("fictional compatibility note", screen, { question: "Which target?" } as TypedEditorAnswer["prompt"])).toBe(false);
    expect(answer("fictional compatibility note", screen.replace("external editor", "external edi tor"))).toBe(false);
    expect(answer("Type your answer", screen.replace("fictional compatibility note", "Type your answer"))).toBe(false);
    // HookEditor draws one spacer row: a second blank row is the answer's trailing newline, which omp would submit
    const lines = screen.split("\n");
    const at = lines.findIndex((line) => line.includes("> fictional compatibility note"));
    const newline = [...lines.slice(0, at + 1), lines[at + 1]!, ...lines.slice(at + 1)].join("\n");
    expect(answer("fictional compatibility note", newline)).toBe(false);
    expect(answer("fictional compatibility note\n", newline)).toBe(true);
  });

  test("advances only the active question in a current OMP multi-question dialog", async () => {
    const render = (question: number, cursor: number, checked: number[]) => question === 0 ? `
╭─ Ask ───────────────────────────╮
│ Which platforms should run?     │
├────────────────────────────────┤
${["Linux", "macOS", "Other (type your own)"].map((label, index) => `│${cursor === index ? "❯ " : "  "}${index === 2 ? "○" : checked.includes(index) ? "☑" : "☐"} ${label}`).join("\n")}
├────────────────────────────────┤
│ ␣ toggle · ⏎ next · ↑/↓ move · Tab/←/→ question · ⎋ cancel │
╰────────────────────────────────╯
` : `
╭─ Ask ───────────────────────────╮
│ Which build should run?         │
├────────────────────────────────┤
│❯ ○ Debug                        │
│  ○ Release                      │
│  ○ Other (type your own)        │
├────────────────────────────────┤
│ ⏎ select · n note · ↑/↓ move · Tab/←/→ question · ⎋ cancel │
╰────────────────────────────────╯
`;
    await withPane("omp", "blocked", render(0, 0, []), async (pane) => {
      let question = 0;
      let cursor = 0;
      const checked = new Set<number>();
      pane.onSent = (sent) => {
        if (sent === "down") cursor = Math.min(2, cursor + 1);
        else if (sent === "space") checked.has(cursor) ? checked.delete(cursor) : checked.add(cursor);
        else if (sent === "tab") question = 1;
        else if (sent === "enter" && question === 0) { question = 1; cursor = 0; }
        else if (sent === "enter" && question === 1) question = 2;
        pane.screen = question === 2 ? "Fictional OMP answers submitted" : render(question, cursor, [...checked]);
      };
      const prompt = (await card())!;
      expect(await answer(prompt.id, { option_indices: [1] })).toEqual(OK);
      expect(pane.sent).toEqual(["down", "space", "enter"]);
      expect(question).toBe(1);
      expect(checked).toEqual(new Set([1]));
    });
  });

  test("submits a one-question current OMP multi dialog with Enter", async () => {
    const screen = `
╭─ Ask ───────────────────────────╮
│ Which checks should run?        │
├────────────────────────────────┤
│❯ ☐ Unit tests                   │
│  ☐ Browser checks               │
│  ○ Other (type your own)        │
├────────────────────────────────┤
│ ␠ toggle · ⏎ submit · ↑/↓ move · Tab/←/→ question · ⎋ cancel │
╰────────────────────────────────╯
`;
    await withPane("omp", "blocked", screen, async (pane) => {
      let checked = false;
      pane.onSent = (sent) => {
        if (sent === "space") checked = !checked;
        if (sent === "enter") pane.screen = "Fictional OMP answer submitted";
      };
      const prompt = (await card())!;
      expect(await answer(prompt.id, { option_indices: [0] })).toEqual(OK);
      expect(pane.sent).toEqual(["space", "enter"]);
      expect(checked).toBe(true);
      expect(pane.screen).toBe("Fictional OMP answer submitted");
    });
  });

  test("moves through OMP questions, refuses stale or typed review answers, then submits once", async () => {
    const questions = [
      { title: "Which route should carry the fictional session?", options: ["Local socket", "Remote relay"] },
      { title: "Which target should receive it?", options: ["ARM server", "x86 runner"] },
    ];
    const drawQuestion = (question: number, cursor: number) => `
╭─ Ask ──────────────────────────────────────────────────────────╮
│  Transport    Targets    Submit                                │
│ ${questions[question]!.title}
├────────────────────────────────────────────────────────────────┤
${questions[question]!.options.map((label, index) => `│  ${cursor === index ? "❯ " : "  "}○ ${label}`).join("\n")}
│    ○ Other (type your own)
├────────────────────────────────────────────────────────────────┤
│ ⏎ select · n note · ↑/↓ move · ⇥/←/→ question · ⎋ cancel       │
╰────────────────────────────────────────────────────────────────╯
`;
    const drawReview = (target = "ARM server") => `
╭─ Ask ──────────────────────────────────────────────────────────╮
│  Transport    Targets    Submit                                │
│ Review answers                                                  │
├────────────────────────────────────────────────────────────────┤
│ 1. Transport: Remote relay                                      │
│ 2. Targets: ${target.padEnd(50)}│
│                                                                 │
│ ❯ Submit                                                        │
│                                                                 │
├────────────────────────────────────────────────────────────────┤
│ ⏎ submit · ↑/↓ scroll · ⎋ cancel · Alt+H hide                  │
╰────────────────────────────────────────────────────────────────╯
`;

    await withPane("omp", "blocked", drawQuestion(0, 0), async (pane) => {
      let activeQuestion = 0;
      let cursor = 0;
      let submitted = false;
      pane.onSent = (sent) => {
        if (sent === "down") cursor = Math.min(1, cursor + 1);
        if (sent === "enter" && activeQuestion === 0) {
          activeQuestion = 1;
          cursor = 0;
          pane.screen = drawQuestion(activeQuestion, cursor);
        } else if (sent === "enter" && activeQuestion === 1) {
          pane.screen = drawReview();
        } else if (sent === "enter" && activeQuestion === 2) {
          submitted = true;
          pane.screen = "Fictional OMP answers submitted";
        } else if (activeQuestion < 2) {
          pane.screen = drawQuestion(activeQuestion, cursor);
        }
      };

      const first = (await card())!;
      expect(first.question).toBe(questions[0]!.title);
      expect(await answer(first.id, { option_index: 1 })).toEqual(OK);
      expect(activeQuestion).toBe(1);
      expect(pane.sent).toEqual(["down", "enter"]);

      const second = (await card())!;
      expect(second.question).toBe(questions[1]!.title);
      expect(await answer(second.id, { option_index: 0 })).toEqual(OK);
      expect(pane.screen).toContain("Review answers");

      const review = (await card())!;
      expect(labels(review)).toEqual(["Submit", "Cancel"]);
      pane.screen = drawReview("Changed target");
      expect(await answer(review.id, { option_index: 0 })).toEqual(CHANGED);
      expect(pane.sent).toEqual(["down", "enter", "enter"]);

      const refreshedReview = (await card())!;
      expect(await answer(refreshedReview.id, { custom_text: "ordinary text" })).toEqual(INVALID);
      expect(pane.sent).toEqual(["down", "enter", "enter"]);

      activeQuestion = 2;
      expect(await answer(refreshedReview.id, { option_index: 0 })).toEqual(OK);
      expect(submitted).toBe(true);
      expect(pane.sent).toEqual(["down", "enter", "enter", "enter"]);
      expect(pane.screen).toBe("Fictional OMP answers submitted");
    });
  });

  const input = (question: string, typed = "") => `────────────────────────────────────────\n\n ${question}\n\n> ${typed}\n enter submit  escape/ctrl+c cancel\n────────────────────────────────────────${FOOTER}`;

  test("answers pi's text dialog", async () => {
    await withPane("pi", "idle", input("Branch name?"), async (pane) => {
      pane.onSent = (sent) => { if (sent.startsWith("text:")) pane.screen = input("Branch name?", sent.slice(5)); };
      const prompt = (await card())!;
      expect(await answer(prompt.id, { custom_text: "fix/answers" })).toEqual(OK);
      expect(pane.sent).toEqual(["ctrl+k", "ctrl+u", "text:fix/answers", "enter"]);
    });
  });

  const CHECKS = (rows: string[], at: number, ticked: number[] = [], question = "Which checks should run?") => `
☐ Checks

${question}

${rows.map((row, index) => `${index === at ? "❯" : " "} ${index + 1}. ${index < rows.length - 1 ? `[${ticked.includes(index) ? "✓" : " "}] ` : ""}${row}`).join("\n")}
────────────────────────────
  ${rows.length + 1}. Chat about this

Enter to select · ↑/↓ to navigate · Esc to cancel
`;
  const KINDS = ["Lint", "Tests", "Type something."];

  test("ticks a multiple choice row by row", async () => {
    await withPane("claude", "blocked", CHECKS(KINDS, 0), async (pane) => {
      let at = 0;
      const ticked: number[] = [];
      pane.onSent = (sent) => { if (sent === "down") at += 1; if (sent === "enter") ticked.push(at); pane.screen = CHECKS(KINDS, at, ticked); };
      const prompt = (await card())!;
      expect(prompt.multi_select).toBe(true);
      expect(await answer(prompt.id, { option_indices: [0, 1] })).toEqual(OK);
      expect(pane.sent).toEqual(["enter", "down", "enter", "right"]);
    });
  });

  test("a redraw after the first committing key still lets the answer send its remaining unguarded steps", async () => {
    const cases: { agent: string; status: string; screen: string; choice: Parameters<typeof answer>[1]; verifiesEditor?: true }[] = [
      { agent: "claude", status: "blocked", screen: QUESTION(DATASETS, 2), choice: { custom_text: "the internal set" }, verifiesEditor: true },
      { agent: "claude", status: "blocked", screen: CHECKS(KINDS, 0), choice: { option_indices: [0, 1] } },
      { agent: "pi", status: "idle", screen: input("Branch name?"), choice: { custom_text: "fix/answers" } },
      { agent: "omp", status: "blocked", screen: OMP(TARGETS, 2), choice: { custom_text: "an x86 box" }, verifiesEditor: true },
    ];
    for (const { agent, status, screen, choice, verifiesEditor } of cases) {
      await withPane(agent, status, screen, async (pane) => {
        const keys = answerKeys(parseInteractivePrompt(agent, screen)!, choice).flatMap((step) => step.keys ?? [`text:${step.text}`]);
        expect(keys.length).toBeGreaterThan(1);
        const prompt = (await card())!;
        pane.onSent = () => { pane.screen = "Working…\n"; };
        const result = await answer(prompt.id, choice);
        expect(result).toEqual(verifiesEditor ? CHANGED : OK);
        expect(pane.sent).toEqual(verifiesEditor ? keys.slice(0, -1) : keys);
      });
    }
  });

  test("sends no more of omp's answer once omp is stopped behind its shell under it", async () => {
    // The first Enter opens omp's editor. The foreground check must stop the text before the final screen check.
    await withPane("omp", "blocked", OMP(TARGETS, 2), async (pane) => {
      const prompt = (await card())!;
      pane.onSent = () => { pane.ompStopped = true; };
      expect(await answer(prompt.id, { custom_text: "an x86 box" })).toEqual(CHANGED);
      expect(pane.sent).toEqual(["enter"]);
    });
    await withPane("omp", "blocked", OMP(TARGETS, 2), async (pane) => {
      const prompt = (await card())!;
      pane.ompStopped = true;
      expect(await card()).toBeNull();
      expect(await answer(prompt.id, { option_index: 0 })).toEqual(CHANGED);
      expect(pane.sent).toEqual([]);
    });
  });

  test("leaves Codex's queue alone while the question just answered is still on the screen", async () => {
    const open = "\n• Queued follow-up inputs\n  Which split?\n  › 1. train\n    2. test\n    3. Other\n  enter submit   ctrl+] skip   alt+↓ main prompt\n";
    await withPane("codex", "working", open, async (pane) => {
      pane.onSent = (sent) => { if (sent === "enter") setTimeout(() => { pane.screen = "› Ask Codex to do anything\n"; }, 150); };
      const prompt = (await card())!;
      expect(prompt.queued).toBe("open");
      expect(await answer(prompt.id, { option_index: 0 })).toEqual(OK);
      expect(pane.sent).toEqual(["enter"]);
    });
  });

  test("Codex back at work says nothing about a question in its queue", async () => {
    const open = "\n• Queued follow-up inputs\n  Which split?\n  › 1. train\n    2. test\n    3. Other\n  enter submit   ctrl+] skip   alt+↓ main prompt\n";
    await withPane("codex", "working", open, async (pane) => {
      let at = 0;
      pane.onSent = (sent) => {
        if (sent === "down") { at += 1; pane.screen = open.replace("› 1. train\n    2. test", "  1. train\n  › 2. test"); }
        // Codex asks while it works, and herdr reports it working again under the answer's move
        promptWaitEnded("p_1");
        if (sent === "enter") pane.screen = "› Ask Codex to do anything\n";
      };
      const prompt = (await card())!;
      promptWaitEnded("p_1");
      expect((await card())!.id).toBe(prompt.id);
      expect(await answer(prompt.id, { option_index: 1 })).toEqual(OK);
      expect(at).toBe(1);
      expect(pane.sent).toEqual(["down", "enter"]);
    });
  });

  test("sends nothing for a request given up before its turn, even to the row the cursor is on", async () => {
    await withPane("codex", "blocked", menu(RESUME), async (pane) => {
      const prompt = (await card())!;
      const abort = new AbortController();
      abort.abort();
      expect((await answer(prompt.id, { option_index: 0 }, { signal: abort.signal })).status).toBe(409);
      expect(pane.sent).toEqual([]);
    });
    await withPane("gjc", "blocked", "Which environment?\n\n  1. Staging\n  2. Production\n\nEnter a number, or Esc to cancel\n", async (pane) => {
      const prompt = (await card())!;
      expect(prompt.fallback).toBe(true);
      const abort = new AbortController();
      abort.abort();
      expect((await answer(prompt.id, { option_index: 0 }, { signal: abort.signal })).status).toBe(409);
      expect(pane.sent).toEqual([]);
    });
  });

  /** omp's session-only model picker, a rule between its recent model and the rest, which ↑/↓ step over */
  const ompPicker = (at: number) => {
    const box = (text: string) => `│ ${text.padEnd(86)} │`;
    const row = (index: number, name: string) => box(`${at === index ? "❯" : " "} ${name}`);
    return [
      `\n╭─ Switch Model ${"─".repeat(73)}╮`, box(" Session-only switch — role models stay unchanged"), box(" 🔍 >"), box(""),
      row(0, "litellm/claude-opus-5-5 ●          1m ◫  $4/20"), box(`  ${"─".repeat(80)}`),
      row(1, "litellm/gpt-6-sol                1.1m ◫  $2/10"), row(2, "litellm/gpt-5.6-sol              1.1m ◫  $4/20"), box(""),
      box("  GPT 6 Sol (LiteLLM) · 1.1m ctx · 128k out"), box(""),
      box("↑/↓ models · ⏎ use for this session · type to search · @ quick roles · ⎋ close"), `╰${"─".repeat(88)}╯\n`,
    ].join("\n");
  };

  describe("moves to a row that is not the cursor's and answers it", () => {
    const rule = "─".repeat(120);
    const omoFooter = `${rule}\n/private/tmp/omo-ask${" ".repeat(74)}[----------] 42K/1M (4.2%)\n${" ".repeat(86)}claude-opus-5-5 · high · OmO 5.1.7\n`;
    const mark = (at: number, row: number, on = "❯") => at === row ? on : " ";
    const cases: { name: string; agent: string; status?: string; rows: number; start?: number; draw: (at: number, ticked: number[]) => string; choice: Parameters<typeof answer>[1]; sent: string[] }[] = [
      {
        name: "omp's permission: Deny", agent: "omp", rows: 2, choice: { option_index: 1 }, sent: ["down", "enter"],
        draw: (at) => `\n╭─ Permission ────────────╮\n│ Allow tool: bash        │\n│ curl -I example.com     │\n│${mark(at, 0)} Approve               │\n│${mark(at, 1)} Deny                  │\n╰─────────────────────────╯\n`,
      },
      {
        name: "omp's question", agent: "omp", rows: 3, choice: { option_index: 1 }, sent: ["down", "enter"],
        draw: (at) => OMP(TARGETS, at),
      },
      {
        name: "omp's multiple choice", agent: "omp", rows: 4, choice: { option_indices: [0, 2] }, sent: ["space", "down", "down", "space", "tab", "enter"],
        draw: (at, ticked) => `\n╭─ Ask ───────────────────╮\n│ Which checks?           │\n├─────────────────────────┤\n${["Lint", "Tests", "Build", "Other (type your own)"].map((row, index) => `│${mark(at, index)} ${ticked.includes(index) ? "☑" : "☐"} ${row}`).join("\n")}\n├─────────────────────────┤\n│ Space/Enter toggle · n note · ↑/↓ move · Tab/←/→ · Esc cancel\n╰─────────────────────────╯\n`,
      },
      {
        name: "Codex's approval", agent: "codex", rows: 3, choice: { option_index: 1 }, sent: ["down", "enter"],
        draw: (at) => `\nWould you like to run the following command?\necho first\n${mark(at, 0, "›")} 1. Yes, proceed\n${mark(at, 1, "›")} 2. Yes, and don't ask again for this command\n${mark(at, 2, "›")} 3. No, cancel\nPress enter to confirm or esc to cancel\n`,
      },
      {
        name: "Codex's question", agent: "codex", rows: 3, choice: { option_index: 1 }, sent: ["down", "enter"],
        draw: (at) => `\nWhich backend?\n\n${mark(at, 0, "›")} 1. CUDA\n${mark(at, 1, "›")} 2. CPU\n${mark(at, 2, "›")} 3. None of the above  Add details in notes (tab).\n\ntab to add notes | enter to submit answer | esc to interrupt\n`,
      },
      {
        name: "Claude's approval, to its last row", agent: "claude", rows: 3, choice: { option_index: 2 }, sent: ["down", "down", "enter"],
        draw: (at) => `\nBash command\n\n  curl -I https://example.com\n  Fetch HTTP headers.\n\nThis command requires approval\n\nDo you want to proceed?\n${mark(at, 0)} 1. Yes\n${mark(at, 1)} 2. Yes, and don’t ask again for: curl *\n${mark(at, 2)} 3. No\n\nEsc to cancel · Tab to amend · ctrl+e to explain\n`,
      },
      {
        name: "Claude's plan", agent: "claude", rows: 4, choice: { option_index: 1 }, sent: ["down", "enter"],
        draw: (at) => `\nReady to code?\n\nHere is Claude's plan:\nAdd a heading to the README file.\n\nClaude has written up a plan and is ready to execute. Would you like to proceed?\n\n${mark(at, 0)} 1. Yes, auto-accept edits\n${mark(at, 1)} 2. Yes, manually approve edits\n${mark(at, 2)} 3. No, refine with Ultraplan on Claude Code on the web\n${mark(at, 3)} 4. Tell Claude what to change\n     shift+tab to approve with this feedback\n`,
      },
      {
        name: "Claude's review of its answers: Cancel", agent: "claude", rows: 2, choice: { option_index: 1 }, sent: ["down", "enter"],
        draw: (at) => `\n←  ☒ Route  ☒ Author  ✔ Submit  →\nReview your answers\n ● Which way should the PR go?\n   → Log in as owner\n ● Who should author the commits?\n   → Repo owner\nReady to submit your answers?\n${mark(at, 0)} 1. Submit answers\n${mark(at, 1)} 2. Cancel\n`,
      },
      {
        name: "Claude's folder-trust check", agent: "claude", rows: 2, choice: { option_index: 1 }, sent: ["down", "enter"],
        draw: (at) => `\n Accessing workspace:\n\n /home/user/projects/new-app\n\n Quick safety check: Is this a project you created or one you trust?\n\n ${mark(at, 0)} No, exit\n ${mark(at, 1)} Yes, I trust this folder\n\n Enter to confirm · Esc to cancel\n`,
      },
      {
        name: "Antigravity's folder trust: Cancel (exit)", agent: "agy", rows: 2, choice: { option_index: 1 }, sent: ["down", "enter"],
        draw: (at) => readFileSync(join(import.meta.dir, "fixtures/agy-1.5.20-trust.txt"), "utf8")
          .replace("> Yes, I trust this folder\n  No, exit", `${mark(at, 0, ">")} Yes, I trust this folder\n${mark(at, 1, ">")} No, exit`),
      },
      {
        name: "Devin's folder trust at rest: Cancel (exit)", agent: "devin", status: "idle", rows: 2, choice: { option_index: 1 }, sent: ["down", "enter"],
        draw: (at) => readFileSync(join(import.meta.dir, "fixtures/devin-3000.12.43-trust.txt"), "utf8")
          .replace(" ❭ 1 Yes, trust\n   2 No, exit", ` ${mark(at, 0, "❭")} 1 Yes, trust\n ${mark(at, 1, "❭")} 2 No, exit`),
      },
      {
        name: "pi's confirmation: No", agent: "pi", status: "idle", rows: 2, choice: { option_index: 1 }, sent: ["down", "enter"],
        draw: (at) => `────────────────────────────────────────\n\n Clear session?\n All messages will be lost.\n\n${[" Yes", " No"].map((row, index) => `${at === index ? " →" : "  "}${row}`).join("\n")}\n ↑↓ navigate  enter select  escape/ctrl+c cancel\n────────────────────────────────────────${FOOTER}`,
      },
      {
        name: "pi's model list", agent: "pi", status: "idle", rows: 2, choice: { option_index: 1 }, sent: ["down", "enter"],
        draw: (at) => `────────────────────────────────────────\n\nOnly showing models from configured providers. Use /login to add providers.\n>\n\n${at === 0 ? "→" : " "} ✓ vllm/Qwen/Qwen3.8-27B [lwsa-platform] · default\n${at === 1 ? "→" : " "}   vllm-flash/Qwen3.8-Flash-Next [lwsa-platform]\n Enter to select · Ctrl+S to set as default · Escape/Ctrl+C to cancel\n────────────────────────────────────────${FOOTER}`,
      },
      {
        name: "pi's thinking level, reread at a narrower width", agent: "pi", status: "idle", rows: 3, start: 2,
        choice: { option_index: 0 }, sent: ["up", "up", "enter"], draw: (at) => piThinking(at, at === 0),
      },
      {
        name: "OmO's model list", agent: "omo", status: "idle", rows: 3, choice: { option_index: 2 }, sent: ["down", "down", "enter"],
        draw: (at) => `Only showing models from configured providers. Use /login to add providers.\nenter select  ctrl+s select as default  ctrl+f favorite\n>\n${["claude-opus-4-8 [anthropic] ✓", "claude-fable-5 [anthropic]", "gpt-5.5 [chatgpt-subscription]"].map((row, index) => `${at === index ? "→" : " "}   ${row}`).join("\n")}\n  Model Name: Claude Opus 4.8\n${"─".repeat(40)}\n/tmp/app • $0.000 (sub) • 0/1M (0.0%) (auto)  (anthropic) claude-opus-4-8 • effort medium\n(😺 OmO Native)\n`,
      },
      {
        name: "omp's model picker, over the rule between its recent model and the rest", agent: "omp", status: "idle", rows: 3, choice: { option_index: 2 },
        sent: ["down", "down", "enter"],
        draw: (at) => ompPicker(at),
      },
      {
        // the last row drawn carries the cursor where it carried `↓`, under another effort line
        name: "Claude's model list, to the last row it draws", agent: "claude", status: "idle", rows: 10, start: 1, choice: { option_index: 9 },
        sent: [...Array.from({ length: 8 }, () => "down"), "text:s"],
        draw: (at) => claudeModelList(at),
      },
      {
        name: "Codex's model list: Enter, which there only opens the model's levels", agent: "codex", status: "done", rows: 7, start: 1, choice: { option_index: 4 },
        sent: ["down", "down", "down", "enter"],
        draw: (at) => codexModels(at),
      },
      {
        name: "Codex's reasoning levels: s, for this session", agent: "codex", status: "done", rows: 5, start: 1, choice: { option_index: 3 },
        sent: ["down", "down", "text:s"],
        draw: (at) => codexLevels(at),
      },
      {
        name: "Codex's reasoning levels, from the row that opens the advanced ones up to a level: s", agent: "codex", status: "done", rows: 5, start: 4, choice: { option_index: 0 },
        sent: ["up", "up", "up", "up", "text:s"],
        draw: (at) => codexLevels(at),
      },
      {
        name: "omo's review, from its comment up to an answer", agent: "pi", rows: 3, start: 2, choice: { option_index: 2 }, sent: ["up", "enter"],
        draw: (at) => `\n [표시 위치] [월 한도] wait for answer\n\n${rule}\n\n Ask user · 30m\n   표시 위치 ✓    월 한도 ✓  → Submit\n Review your answers\n ${at === 0 ? "→" : " "} 표시 위치: 설정 > 음성 입력 (추천)\n ${at === 1 ? "→" : " "} 월 한도: 월 $5 한도\n\n Comment (optional; unanswered questions are reported)\n>\n Submit (2/2 answered)\n ${at === 2 ? "enter submit  ↑ review answers  shift+tab back  tab next question  esc back" : "enter edit answer  ↑↓ move  tab next question  esc back"}\n${omoFooter}`,
      },
      {
        name: "Hermes's clarify question: Blue", agent: "hermes", rows: 3, choice: { option_index: 1 }, sent: ["down", "enter"],
        draw: (at) => `\n ask 1 question\n ▸ Pick a colour\n${["Red (Recommended)", "Blue", "Other (type your answer)"].map((row, index) => `   ${at === index ? "▸" : " "} ${index + 1}. ${row}`).join("\n")}\n 0/1 answered · ↑/↓ select · Enter confirm and continue · Tab/Shift+Tab switch question · Esc/Ctrl+C cancel\n ─ (⌐■_■) deliberating…  · 10s │ opus 5.5\n`,
      },
      {
        name: "Hermes's multi-select question: Red and Blue", agent: "hermes", rows: 4, choice: { option_indices: [0, 1] }, sent: ["space", "down", "space", "enter"],
        draw: (at, ticked) => `\n ask 1 question\n ▸ Pick colours\n${["Red", "Blue", "Green"].map((row, index) => `   ${at === index ? "▸" : " "} ${ticked.includes(index) ? "[x]" : "[ ]"} ${index + 1}. ${row}`).join("\n")}\n   ${at === 3 ? "▸" : " "} 4. Other (type your answer)\n 0/1 answered · Space toggle · ↑/↓ select · Enter confirm and continue · Tab/Shift+Tab switch question · Esc/Ctrl+C cancel\n ─ (⌐■_■) deliberating…  · 10s │ opus 5.5\n`,
      },
    ];
    for (const { name, agent, status = "blocked", rows, start = 0, draw, choice, sent } of cases) {
      test(name, async () => {
        await withPane(agent, status, draw(start, []), async (pane) => {
          let at = start;
          const ticked: number[] = [];
          pane.onSent = (key) => {
            if (key === "down") at = Math.min(rows - 1, at + 1);
            if (key === "up") at = Math.max(0, at - 1);
            if (key === "space") ticked.push(at);
            pane.screen = draw(at, ticked);
          };
          const prompt = (await card())!;
          expect(prompt).not.toBeNull();
          expect(await answer(prompt.id, choice)).toEqual(OK);
          expect(pane.sent).toEqual(sent);
        });
      });
    }
  });

  test("answers Claude's second option after redrawing its background-agent footer", async () => {
    await withPane("claude", "blocked", claudeBackgroundApproval(0), async (pane) => {
      const prompt = (await card())!;
      pane.onSent = (sent) => {
        if (sent === "down") pane.screen = claudeBackgroundApproval(1);
      };
      expect(await answer(prompt.id, { option_index: 1 })).toEqual(OK);
      expect(pane.sent).toEqual(["down", "enter"]);
      expect(pane.sent.some((sent) => sent.startsWith("text:") || /^\d+$/.test(sent))).toBe(false);
    });
  });

  test("picks Claude's model with s only where the list still shows that model under the cursor", async () => {
    await withPane("claude", "idle", claudeModelList(1), async (pane) => {
      const prompt = (await card())!;
      expect(await answer(prompt.id, { option_index: 1 })).toEqual(OK);
      expect(pane.sent).toEqual(["text:s"]);
    });
    await withPane("claude", "idle", claudeModelList(1), async (pane) => {
      const prompt = (await card())!;
      let at = 1;
      pane.onSent = (sent) => { if (sent === "down") at += 1; pane.screen = claudeModelList(at, 0, 5); };
      expect(parseInteractivePrompt("claude", claudeModelList(3, 0, 5))!.id).not.toBe(parseInteractivePrompt("claude", claudeModelList(3))!.id);
      expect(await answer(prompt.id, { option_index: 3 })).toEqual(OK);
      expect(pane.sent).toEqual(["down", "down", "text:s"]);
    });
  });

  describe("picker cancellation matches the parent move boundaries", () => {
    const providerList = (agent: "pi" | "omo", at: number) => {
      const rows = ["gpt-5.5", "gpt-6-sol", "gpt-6-astra"].map((name, row) =>
        `${at === row ? "→" : " "}   ${name} [chatgpt-subscription]`).join("\n");
      return agent === "omo"
        ? `enter select  ctrl+s select as default  ctrl+f favorite\n>\n${rows}\n${"─".repeat(40)}\n/tmp/fixture\n(OmO Native)\n`
        : `>\n${rows}\nEnter to select · Ctrl+S to set as default · Escape/Ctrl+C to cancel\n${"─".repeat(40)}\n/tmp/fixture\n0.0%/215k (auto)\n`;
    };
    const cases = [
      { id: "omo-model", agent: "omo", move: "down", rereadMoves: false, draw: (at: number) => providerList("omo", at) },
      { id: "pi-model", agent: "pi", move: "down", rereadMoves: false, draw: (at: number) => providerList("pi", at) },
      { id: "pi-thinking", agent: "pi", move: "down", rereadMoves: false, draw: piThinking },
      { id: "claude-model", agent: "claude", move: "down", rereadMoves: true, draw: claudeModelList },
      { id: "claude-effort", agent: "claude", move: "right", rereadMoves: true, draw: claudeEffort },
      { id: "codex-model", agent: "codex", move: "down", rereadMoves: true, draw: codexModels },
      { id: "omp-model", agent: "omp", move: "down", rereadMoves: true, draw: ompPicker },
    ];
    for (const fixture of cases) for (const during of ["first move", "next read", "commit read", "asking ended"]) {
      test(`${fixture.id} preserves parent navigation when cancelled during ${during}`, async () => {
        await withPane(fixture.agent, "idle", fixture.draw(0), async (pane) => {
          const prompt = (await card())!;
          const abort = new AbortController();
          let at = 0;
          pane.onSent = (sent) => {
            if (sent !== fixture.move) return;
            at += 1;
            pane.screen = fixture.draw(at);
            if (at === 1 && during === "first move") abort.abort();
            if (at === 1 && during === "asking ended") promptWaitEnded("p_1");
          };
          pane.onRead = () => {
            if ((at > 0 && during === "next read") || (at === 2 && during === "commit read")) abort.abort();
          };
          const result = await answer(prompt.id, { option_index: 2 }, { signal: abort.signal });
          const moves = during === "asking ended" || (during === "first move" && fixture.rereadMoves) ? 1 : 2;
          expect(pane.sent, `${fixture.id} must keep the parent's reversible keys without a commit`).toEqual(Array.from({ length: moves }, () => fixture.move));
          expect(result).toEqual(CHANGED);
        });
      });
    }
  });

  describe("Letta's /model search, typed a key at a time", () => {
    const recents = fixture("letta/model-recents-0.34.31.txt");
    const effort = fixture("letta/effort-0.34.31.txt");
    const recommended = fixture("letta/model-recommended-0.34.31.txt");
    const lettaModels = (search: string) => search === "" ? recents : recents.replace("(type to filter)", search);

    test.each([
      ["types the search into the picker while it shows each key", "son", false, ["text:s", "text:o", "text:n"]],
      ["types on into a picker whose search matches nothing", "xyz", true, ["text:x", "text:y", "text:z"]],
    ] as const)("%s", async (_, query, emptyOnX, expectedSent) => {
      const noMatch = (search: string) => `${lettaModels(search).slice(0, lettaModels(search).indexOf("Claude Opus 5.5 · Anthropic")).replace(/\n[^\n]*$/, "")}\n  No models match your search.\n`;
      await withPane("letta", "idle", lettaModels(""), async (pane) => {
        const prompt = (await card())!;
        let search = "";
        pane.onSent = (sent) => { if (sent.startsWith("text:")) search += sent.slice(5); pane.screen = emptyOnX && search.includes("x") ? noMatch(search) : lettaModels(search); };
        expect(await answer(prompt.id, { custom_text: query })).toEqual(OK);
        expect(pane.sent).toEqual([...expectedSent]);
      });
    });

    test.each([
      ["while Letta redraws after it", (pane: Pane) => { let reads = -1; pane.onSent = (s) => { if (s === "enter") reads = 0; }; pane.onRead = () => { if (reads >= 0 && ++reads === 5) pane.screen = effort; }; }, false, false],
      ["until the screen changes", () => undefined, true, true],
      ["when Letta redraws it with other counts before the next step", (pane: Pane) => { let reads = 0; const refreshed = lettaModels("").replace("Recommended [12]", "Recommended [13]"); pane.onRead = () => { if (++reads === 2) pane.screen = refreshed; }; }, true, false],
    ] as const)("serves no second model card for a pick %s", async (_, setup, expectNullBeforeEffort, checkReopen) => {
      await withPane("letta", "idle", lettaModels(""), async (pane) => {
        const prompt = (await card())!;
        setup(pane);
        expect(await answer(prompt.id, { option_index: 0 })).toEqual(OK);
        const again = await card();
        if (expectNullBeforeEffort) { expect(again).toBeNull(); expect(pane.sent).toEqual(["enter"]); }
        else expect(again?.question ?? "").not.toStartWith("Select model");
        pane.screen = effort;
        expect((await card())?.question).toStartWith("Select reasoning level");
        if (checkReopen) { pane.screen = lettaModels(""); expect((await card())?.question).toStartWith("Select model"); }
      });
    });

    test.each<readonly [string, (pane: Pane) => (() => Promise<void>) | undefined]>([
      ["once the picker shows another tab", (pane) => { pane.onSent = (s) => { if (s === "text:a") pane.screen = recommended.replace("(type to filter)", "a"); }; return undefined; }],
      ["once the picker closes under the search", (pane) => { pane.onSent = (s) => { if (s === "text:a") pane.screen = "\n> \n"; }; return undefined; }],
      ["when the picker closes during the look before it", (pane) => { let search = ""; pane.onSent = (s) => { search += s.slice(5); pane.screen = lettaModels(search); }; return async () => { if (pane.sent.length === 1) pane.screen = "\n> \n"; }; }],
    ])("stops a search %s", async (_, setup) => {
      await withPane("letta", "idle", lettaModels(""), async (pane) => {
        const prompt = (await card())!;
        const beforeKey = setup(pane);
        const result = await answer(prompt.id, { custom_text: "abc" }, beforeKey ? { beforeKey } : {});
        expect(pane.sent).toEqual(["text:a"]);
        expect(result).toEqual(CHANGED);
      });
    });

    test("refuses a search with a control character before any key", async () => {
      await withPane("letta", "idle", lettaModels(""), async (pane) => {
        const prompt = (await card())!;
        for (const text of ["son\rnet", "so\u001bhi", "a\tb", "a\u007fb", "a\u0085b"]) {
          expect(await answer(prompt.id, { custom_text: text })).toEqual(INVALID);
        }
        expect(pane.sent).toEqual([]);
      });
    });
  });

  test("sends no further arrow into omp's input once its model picker closes under the moves", async () => {
    await withPane("omp", "idle", ompPicker(0), async (pane) => {
      const prompt = (await card())!;
      // Esc in the terminal right after the first ↓: omp's input box takes ↑/↓ as its history
      pane.onSent = (sent) => { if (sent === "down") pane.screen = "\n> \n"; };
      const result = await answer(prompt.id, { option_index: 2 });
      expect(pane.sent, "a closed picker must not receive the remaining arrows").toEqual(["down"]);
      expect(result).toEqual(CHANGED);
    });
  });

  describe("Hermes's question, changed in the terminal between the last look and a key", () => {
    const hermes = (question: string, at: number, ticked: number[] = [], multi = false) => `\n ask 1 question\n ▸ ${question}\n${["Red", "Blue", "Green"].map((row, index) => `   ${at === index ? "▸" : " "} ${multi ? (ticked.includes(index) ? "[x] " : "[ ] ") : ""}${index + 1}. ${row}`).join("\n")}\n   ${at === 3 ? "▸" : " "} 4. Other (type your answer)\n 0/1 answered · ${multi ? "Space toggle · " : ""}↑/↓ select · Enter confirm and continue · Tab/Shift+Tab switch question · Esc/Ctrl+C cancel\n ─ (⌐■_■) deliberating…  · 10s │ opus 5.5\n`;

    test.each(editorCases)("Hermes verifies typed Enter when %s", async (_, change, status) => {
      const initial = hermes("Pick a colour", 0);
      const editor = (text: string) => initial.replace(/^ {3,}.*\n/gm, "").replace(" 0/1 answered", `   > ${text}\n 0/1 answered`);
      await withPane("hermes", "blocked", initial, async (pane) => {
        let at = 0;
        const prompt = (await card())!;
        pane.onSent = (sent) => {
          if (sent === "down") pane.screen = hermes("Pick a colour", ++at);
          if (sent === "enter") pane.screen = editor("");
          if (sent === "text:card words") pane.screen = change(editor(sent.slice(5)));
        };
        const result = await answer(prompt.id, { custom_text: "card words" });
        const sent = ["down", "down", "down", "enter", "ctrl+k", "ctrl+u", "text:card words"];
        expect([result, pane.sent]).toEqual(status === 200
          ? [OK, [...sent, "enter"]]
          : [CHANGED, sent]);
      });
    });

    for (const [moveOn, read] of [[2, "the read before Enter"], [3, "the settling read before Enter"]] as const) {
      test(`an arrow pressed in the terminal by ${read}: no Enter on the row it moved to`, async () => {
        await withPane("hermes", "blocked", hermes("Pick a colour", 0), async (pane) => {
          const prompt = (await card())!;
          let reads = 0;
          pane.onSent = (sent) => { if (sent === "down") { pane.screen = hermes("Pick a colour", 1); reads = 0; } };
          pane.onRead = () => { reads += 1; if (pane.sent.length > 0 && reads === moveOn) pane.screen = hermes("Pick a colour", 2); };
          const result = await answer(prompt.id, { option_index: 1 });
          expect(reads, "the cursor moved under the answer").toBeGreaterThanOrEqual(moveOn);
          expect(pane.sent, "Enter would answer Green, not the Blue tapped on the card").toEqual(["down"]);
          expect(result).toEqual(CHANGED);
        });
      });
    }

    test("a multi-select answer stops once the terminal ticks a row the answer's next Space would untick", async () => {
      await withPane("hermes", "blocked", hermes("Pick colours", 0, [], true), async (pane) => {
        const prompt = (await card())!;
        let at = 0;
        const ticked: number[] = [];
        pane.onSent = (sent) => {
          if (sent === "down") at += 1;
          if (sent === "space") ticked.push(at, ...(ticked.length === 0 ? [2] : []));
          pane.screen = hermes("Pick colours", at, ticked, true);
        };
        const result = await answer(prompt.id, { option_indices: [0, 2] });
        expect(pane.sent, "a second Space on Green would untick it and Enter would lock Red alone").toEqual(["space", "down", "down"]);
        expect(result).toEqual(CHANGED);
      });
    });

    test("a multi-select answer stops once the terminal switches to another question after the first tick", async () => {
      await withPane("hermes", "blocked", hermes("Pick colours", 0, [], true), async (pane) => {
        const prompt = (await card())!;
        pane.onSent = (sent) => { if (sent === "space") pane.screen = hermes("Pick more colours", 0, [], true); };
        const result = await answer(prompt.id, { option_indices: [0, 2] });
        expect(pane.sent, "the other question must not take the remaining moves, ticks or Enter").toEqual(["space"]);
        expect(result).toEqual(CHANGED);
      });
    });
  });

  test("an interaction plan sends no commit when Claude's highlight moves past the requested model", async () => {
    await withPane("claude", "idle", claudeModelList(1), async (pane) => {
      const prompt = (await card())!;
      pane.onSent = (sent) => { if (sent === "down") pane.screen = claudeModelList(3); };
      const result = await answer(prompt.id, { option_index: 2 });
      expect(pane.sent, "a changed highlight must not receive the session commit s").toEqual(["down"]);
      expect(result).toEqual(CHANGED);
    });
  });

  test.each([
    ["sets effort with ←/→ and s", claudeEffort(2), 0, OK, ["left", "left", "text:s"], undefined, (pane: Pane) => { let at = 2; pane.onSent = (s) => { if (s === "right") at = Math.min(4, at + 1); if (s === "left") at = Math.max(0, at - 1); pane.screen = claudeEffort(at); }; }],
    ["stops when slider overshoots", claudeEffort(2), 3, CHANGED, ["right"], undefined, (pane: Pane) => { pane.onSent = (s) => { if (s === "right") pane.screen = claudeEffort(4); }; }],
    ["turns Ultracode on with Tab then s (#2232)", claudeEffort(2), 5, OK, ["tab", "text:s"], "Turn Ultracode on", (pane: Pane) => { pane.onSent = (s) => { if (s === "tab") pane.screen = claudeEffort(2, CLAUDE_EFFORT_HINT, "on"); if (s === "text:s") pane.screen = CLAUDE_ULTRACODE_SET; }; }],
    ["turns Ultracode off with Tab then s", claudeEffort(4, CLAUDE_EFFORT_HINT, "on"), 5, OK, ["tab", "text:s"], "Turn Ultracode off", (pane: Pane) => { pane.onSent = (s) => { if (s === "tab") pane.screen = claudeEffort(4); }; }],
    ["sends no s when switch did not flip under Tab", claudeEffort(2), 5, CHANGED, ["tab"], undefined, () => undefined],
    ["sends no s when ▲ moved with Tab", claudeEffort(2), 5, CHANGED, ["tab"], undefined, (pane: Pane) => { pane.onSent = (s) => { if (s === "tab") pane.screen = claudeEffort(3, CLAUDE_EFFORT_HINT, "on"); }; }],
    ["sets effort while Ultracode stays on", claudeEffort(2, CLAUDE_EFFORT_HINT, "on"), 1, OK, ["left", "text:s"], undefined, (pane: Pane) => { let at = 2; pane.onSent = (s) => { if (s === "left") at = Math.max(0, at - 1); pane.screen = claudeEffort(at, CLAUDE_EFFORT_HINT, "on"); }; }],
    ["sends no s if Ultracode flipped off under move", claudeEffort(2, CLAUDE_EFFORT_HINT, "on"), 1, CHANGED, ["left"], undefined, (pane: Pane) => { pane.onSent = (s) => { if (s === "left") pane.screen = claudeEffort(1); }; }],
  ] as const)("Claude effort slider: %s", async (_, initial, option_index, expectedResult, expectedSent, lastLabel, setup) => {
    await withPane("claude", "idle", initial, async (pane) => {
      setup(pane);
      const prompt = (await card())!;
      if (lastLabel) expect(labels(prompt)?.at(-1)).toBe(lastLabel);
      expect(await answer(prompt.id, { option_index })).toEqual(expectedResult);
      expect(pane.sent).toEqual([...expectedSent]);
    });
  }, 20_000);

  test("sends no Esc to Claude's goal dialog once it shows another goal than the card's", async () => {
    const goal = (name: string) => readFileSync(new URL("./fixtures/claude-goal-2.1.304-active-120.txt", import.meta.url), "utf8").replaceAll("hello.txt", name);
    await withPane("claude", "idle", goal("hello.txt"), async (pane) => {
      let reads = 0;
      pane.onRead = () => { reads += 1; if (reads === 3) pane.screen = goal("other.txt"); };
      const prompt = (await card())!;
      expect(prompt.title).toBe("Goal active");
      expect(await answer(prompt.id, { option_index: 0 })).toEqual(CHANGED);
      expect(pane.sent).toEqual([]);
    });
    await withPane("claude", "idle", goal("hello.txt"), async (pane) => {
      const prompt = (await card())!;
      expect(await answer(prompt.id, { option_index: 0 })).toEqual(OK);
      expect(pane.sent).toEqual(["esc"]);
    });
  });

  // live on Claude Code 2.1.316: herdr says blocked a moment before Claude draws its permission panel, and for a
  // moment after it closes; a poll then got a "Waiting for input" card [Enter, Esc] made of Claude's own input box
  test("shows no fallback card while Claude's own input box is still the screen", async () => {
    const rule = "─".repeat(80);
    const box = `\n\n                                     Tip: run /help for help\n${rule}\n❯ Use the Bash tool to run touch made.txt\n${rule}\n  user@host /tmp/garden\n  ⏸ manual mode on\n`;
    await withPane("claude", "blocked", box, async (pane) => {
      const first = await card();
      expect(first === null ? null : { title: first.title, question: first.question, options: first.options.map((option) => option.label) }).toBeNull();
      pane.screen = `● Bash(touch made.txt)\n${rule}\n Bash command\n   touch made.txt\n   Create the file\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n Esc to cancel · Tab to amend\n`;
      expect((await card())?.title).toBe("Bash command");
    });
  });

  test("still offers the fallback card for a Claude dialog no reader knows, drawn between two rules", async () => {
    const rule = "─".repeat(80);
    await withPane("claude", "blocked", `● Earlier output\n${rule}\n New MCP server found in .mcp.json: tools\n Use this server?\n${rule}\n Enter to confirm · Esc to cancel\n`, async () => {
      expect((await card())?.title).toBe("Waiting for input");
    });
  });

  test.each([
    ["its options between two rules", `● Earlier output\n Some new Claude dialog\n${"─".repeat(80)}\n ❯ 1. Allow\n   2. Deny\n${"─".repeat(80)}\n Enter to confirm · Esc to cancel\n`],
    ["drawn under an input box", `● Earlier output\n${"─".repeat(80)}\n❯ \n${"─".repeat(80)}\n Some new dialog under the box\n ❯ 1. Allow\n   2. Deny\n Enter to confirm · Esc to cancel\n`],
  ])("still offers the fallback card for a Claude dialog no reader knows, %s", async (_name, screen) => {
    await withPane("claude", "blocked", screen, async () => {
      expect((await card())?.options.map((option) => option.label)).toEqual(["Allow", "Deny", "Enter", "Esc"]);
    });
  });

  test("keeps waiting for Claude's next question through a failed read after answering", async () => {
    const screen = (question: string) => `←  ☐ Device  ☐ Symptoms  ✔ Submit  →\n\n${question}\n\n❯ 1. Phone\n  2. Desktop browser\n  3. Type something.\n${"─".repeat(80)}\n  4. Chat about this\n\nEnter to select · Tab/Arrow keys to navigate · Esc to cancel\n`;
    await withPane("claude", "blocked", screen("Which device do you use?"), async (pane) => {
      const prompt = (await card())!;
      let reads = 0;
      pane.onSent = (sent) => {
        if (sent !== "enter") return;
        pane.onRead = () => {
          reads += 1;
          if (reads === 1) pane.nextReadFails = true;
          if (reads === 3) pane.screen = screen("Which problems do you see?");
        };
      };
      expect(await answer(prompt.id, { option_index: 0 })).toEqual(OK);
      expect(reads).toBe(4);
      expect((await card())!.question).toBe("Which problems do you see?");
      expect(pane.sent).toEqual(["enter"]);
    });
  });

  test("types no s, and no further arrow, once Claude's model list is not the one that was tapped", async () => {
    await withPane("claude", "idle", claudeModelList(1), async (pane) => {
      let reads = 0;
      pane.onRead = () => { if (++reads === 3) pane.screen = CLAUDE_MODEL_CLOSED; };
      const prompt = (await card())!;
      expect(reads).toBe(1);
      expect(await answer(prompt.id, { option_index: 1 })).toEqual(CHANGED);
      expect(reads).toBeGreaterThanOrEqual(3);
      expect(pane.sent).toEqual([]);
    });
    for (const [sent, onSent] of [
      [["down"], (p: Pane) => { p.onSent = () => { p.screen = CLAUDE_MODEL_CLOSED; }; }],
      [["down"], (p: Pane) => { let at = 1; p.onSent = (s) => { if (s === "down") at += at === 1 ? 2 : 1; p.screen = claudeModelList(at); }; }],
      [["down", "down"], (p: Pane) => { let at = 1; p.onSent = (s) => { if (s === "down") at += 1; p.screen = at === 3 ? claudeModelList(at).replace("Most efficient for simpler tasks", "Sonnet 5 · Efficient for routine tasks") : claudeModelList(at); }; }],
    ] as const) {
      await withPane("claude", "idle", claudeModelList(1), async (pane) => {
        const prompt = (await card())!;
        onSent(pane);
        expect(await answer(prompt.id, { option_index: 3 })).toEqual(CHANGED);
        expect(pane.sent).toEqual([...sent]);
      });
    }
  }, 20_000);

  test("takes the key Codex's footer names for the row the cursor is on, and never Enter where it offers s", async () => {
    // a model with a single reasoning level picks from the first list: its row's footer offers s,
    // and Enter there would save it as the default
    const single = (row: number) => row === 3 ? CODEX_PICKS : CODEX_OPENS;
    await withPane("codex", "done", codexModels(1, single), async (pane) => {
      let at = 1;
      pane.onSent = (sent) => { if (sent === "down") at += 1; pane.screen = codexModels(at, single); };
      const prompt = (await card())!;
      expect(await answer(prompt.id, { option_index: 3 })).toEqual(OK);
      expect(pane.sent).toEqual(["down", "down", "text:s"]);
    });
    await withPane("codex", "done", codexLevels(1), async (pane) => {
      const prompt = (await card())!;
      expect(await answer(prompt.id, { option_index: 1 })).toEqual(OK);
      expect(pane.sent).toEqual(["text:s"]);
    });
    // Ultra's footer says apply for Enter: s all the same
    const advanced = (at: number) => codexList("Advanced Reasoning", [["Max", "For difficult problems"], ["Ultra", "For demanding work"]], at, (row) => row === 1 ? "  enter apply · s session · esc back" : CODEX_PICKS).replace(" (current)", "          ");
    await withPane("codex", "done", advanced(0), async (pane) => {
      pane.onSent = (sent) => { if (sent === "down") pane.screen = advanced(1); };
      const prompt = (await card())!;
      expect(labels(prompt)).toEqual(["Max", "Ultra"]);
      expect(await answer(prompt.id, { option_index: 1 })).toEqual(OK);
      expect(pane.sent).toEqual(["down", "text:s"]);
    });
  });

  test("answers a model list only once the pane shows what follows it, so its card does not come up again", async () => {
    await withPane("codex", "done", codexModels(1), async (pane) => {
      pane.onSent = (sent) => { if (sent === "enter") setTimeout(() => { pane.screen = codexLevels(1); }, 200); };
      const prompt = (await card())!;
      expect(await answer(prompt.id, { option_index: 1 })).toEqual(OK);
      expect((await card())!.question).toBe("Select reasoning level for GPT-6-Astra for this session (currently Medium). More levels are listed in the terminal.");
    });
    await withPane("claude", "idle", claudeModelList(1), async (pane) => {
      pane.onSent = (sent) => { if (sent === "text:s") setTimeout(() => { pane.screen = CLAUDE_MODEL_CLOSED; }, 200); };
      const prompt = (await card())!;
      expect(await answer(prompt.id, { option_index: 1 })).toEqual(OK);
      expect(await card()).toBeNull();
    });
    await withPane("claude", "idle", claudeModelList(1), async (pane) => {
      let at = 1;
      pane.onSent = (sent) => {
        if (sent === "down") at += 1;
        pane.screen = claudeModelList(at, 0, 5);
        if (sent === "text:s") setTimeout(() => { pane.screen = CLAUDE_MODEL_CLOSED; }, 200);
      };
      const prompt = (await card())!;
      expect(await answer(prompt.id, { option_index: 2 })).toEqual(OK);
      expect(pane.sent).toEqual(["down", "text:s"]);
      expect(await card()).toBeNull();
    });
  });

  test("answers Claude's question tabs only once the pane shows the next step, so the step answered does not come up again", async () => {
    // Claude Code 2.1.314: two questions, then the review, each drawn a moment after the key
    const rule = "─".repeat(80);
    const tabs = (device: boolean, symptoms: boolean) => `←  ${device ? "☒" : "☐"} Device  ${symptoms ? "☒" : "☐"} Symptoms  ✔ Submit  →\n\n`;
    const hint = "\nEnter to select · Tab/Arrow keys to navigate · Esc to cancel\n";
    const mark = (at: number, row: number) => at === row ? "❯" : " ";
    const device = (at: number) => `${tabs(false, false)}Which device do you use?\n\n${["Phone", "Desktop browser", "Type something."].map((row, index) => `${mark(at, index)} ${index + 1}. ${row}`).join("\n")}\n${rule}\n  4. Chat about this\n${hint}`;
    const problems = ["Answer not sent", "Wrong option sent", "Card stays open"];
    const symptoms = (at: number, ticked: number[]) => `${tabs(true, ticked.length > 0)}Which problems do you see?\n\n${problems.map((row, index) => `${mark(at, index)} ${index + 1}. [${ticked.includes(index) ? "✔" : " "}] ${row}`).join("\n")}\n${mark(at, 3)} 4. [ ] Type something\n     Submit\n${rule}\n  5. Chat about this\n${hint}`;
    const review = `${tabs(true, true)}Review your answers\n\n ● Which device do you use?\n   → Desktop browser\n ● Which problems do you see?\n   → Answer not sent, Card stays open\n\nReady to submit your answers?\n\n❯ 1. Submit answers\n  2. Cancel\n`;
    await withPane("claude", "blocked", device(0), async (pane) => {
      let at = 0;
      const ticked: number[] = [];
      pane.onSent = (sent) => {
        if (sent === "down") pane.screen = device(++at);
        if (sent === "enter") setTimeout(() => { at = 0; pane.screen = symptoms(at, ticked); }, 200);
      };
      expect(await answer((await card())!.id, { option_index: 1 })).toEqual(OK);
      expect((await card())!.question).toBe("Which problems do you see?");

      pane.onSent = (sent) => {
        if (sent === "down") at += 1;
        if (sent === "enter" || sent === "space") ticked.push(at);
        pane.screen = symptoms(at, ticked);
        if (sent === "right") setTimeout(() => { pane.screen = `${tabs(true, true)}Review your answers\n`; }, 100);
        if (sent === "right") setTimeout(() => { pane.screen = review; }, 300);
      };
      expect(await answer((await card())!.id, { option_indices: [0, 2] })).toEqual(OK);
      expect(ticked).toEqual([0, 2]);
      expect((await card())!.title).toBe("Review your answers");

      pane.onSent = (sent) => { if (sent === "enter") setTimeout(() => { pane.status = "working"; pane.screen = `⏺ User answered Claude's questions\n\n${rule}\n❯ \n${rule}\n`; }, 200); };
      expect(await answer((await card())!.id, { option_index: 0 })).toEqual(OK);
      expect(await card()).toBeNull();
    });
  });

  // #2464's wait covered Claude's question tabs only; its other dialogs close a moment after the key too (live on
  // Claude Code 2.1.316: the trust check read again right after its answer, under a new id; the plan read again
  // after its feedback, the feedback drawn in its last row and read as a plain option)
  const rows = (labels: string[], at: number, numbered: boolean, indent = " ") => labels.map((label, index) => `${indent}${index === at ? "❯" : " "} ${numbered ? `${index + 1}. ` : ""}${label}`).join("\n");
  test.each([
    ["a tool approval", (at: number) => `● Bash(touch made.txt)\n${"─".repeat(80)}\n Bash command\n   touch made.txt\n   Create the file\n Do you want to proceed?\n${rows(["Yes", "Yes, and always allow access to /tmp/x from this project", "No"], at, true)}\n Esc to cancel · Tab to amend\n`, { option_index: 0 }],
    ["the folder-trust check", (at: number) => ` Accessing workspace:\n\n /tmp/garden\n\n Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source\n project, or work from your team).\n\n${rows(["No, exit", "Yes, I trust this folder"], at, false)}\n\n Enter to confirm · Esc to cancel\n`, { option_index: 1 }],
    ["a plan, with feedback", (at: number, typed = "Tell Claude what to change") => `Ready to code?\n\nHere is Claude's plan:\nAdd a heading to the README file.\n\nClaude has written up a plan and is ready to execute. Would you like to proceed?\n\n${rows(["Yes, auto-accept edits", "Yes, manually approve edits", typed], at, true, "")}\n     shift+tab to approve with this feedback\n`, { custom_text: "Keep the intro" }],
  ] as const)("answers %s only once Claude has closed it, so the read right after gets no card", async (_name, dialog, choice) => {
    await withPane("claude", "blocked", dialog(0), async (pane) => {
      let at = 0;
      pane.onSent = (sent) => {
        if (sent === "down") pane.screen = dialog(++at);
        if (sent.startsWith("text:")) pane.screen = dialog(at, sent.slice(5));
        if (sent === "enter" || sent === "shift+tab") setTimeout(() => { pane.screen = `✻ Working… (esc to interrupt)\n${"─".repeat(80)}\n❯ \n${"─".repeat(80)}\n`; }, 200);
      };
      const before = (await card())!;
      expect(await answer(before.id, choice)).toEqual(OK);
      const after = await card();
      expect(after === null ? null : { title: after.title, options: after.options.map((option) => option.label), sameId: after.id === before.id }).toBeNull();
    });
  });

  test("an answer to a Claude approval that does not close waits about a second, however slow the reads", async () => {
    const approval = `● Bash(touch made.txt)\n${"─".repeat(80)}\n Bash command\n   touch made.txt\n   Create the file\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n Esc to cancel · Tab to amend\n`;
    await withPane("claude", "blocked", approval, async (pane) => {
      const before = (await card())!;
      pane.readDelay = 100;
      const started = performance.now();
      expect(await answer(before.id, { option_index: 0 })).toEqual(OK);
      // 20 reads of 100 ms and more took over 3 s; the wait's own deadline is 1 s, plus the read in flight
      expect(performance.now() - started).toBeLessThan(2_000);
    });
  });

  // #2503 review by @jpcarranza94, live on Claude Code 2.1.316
  test("with colors (steps), an answer to Claude's last question waits through a half-drawn review", async () => {
    const panel = (state: string) => readFileSync(new URL(`./fixtures/claude-tabs-2.1.312-${state}-120.ansi`, import.meta.url), "utf8");
    const draw = (pane: Pane, screen: string) => { pane.viewport = screen; pane.screen = screen.replace(ANSI_RE, ""); };
    const review = panel("review");
    const heading = review.split("\n").slice(0, 4).join("\n") + "\n";
    await withPane("claude", "blocked", "", async (pane) => {
      draw(pane, panel("second"));
      const second = (await card())!;
      expect(second.steps?.length).toBe(3);
      pane.onSent = (sent) => {
        if (sent !== "enter") return;
        setTimeout(() => draw(pane, heading), 100);
        setTimeout(() => draw(pane, review), 300);
      };
      expect(await answer(second.id, { option_index: 0 })).toEqual(OK);
      expect((await card())!.title).toBe("Review your answers");
    });
  });

  test("goes back between Claude's question tabs with ← only as the pane shows each tab, and stops when it does not", async () => {
    // Claude Code 2.1.312 at 120 columns, colors kept: the active tab is drawn on a background (#2465)
    const panel = (state: string) => readFileSync(new URL(`./fixtures/claude-tabs-2.1.312-${state}-120.ansi`, import.meta.url), "utf8");
    const states: Record<string, string> = {
      review: panel("review"), symptoms: panel("review-back"),
      device: panel("first-answered").replace("☐ Symptoms", "☒ Symptoms"),
    };
    const show = (pane: Pane, state: string) => { pane.viewport = states[state]!; pane.screen = states[state]!.replace(ANSI_RE, ""); };
    const order = ["device", "symptoms", "review"];
    const press = (pane: Pane, skip = false) => {
      let at = 2;
      pane.onSent = (sent) => {
        if (sent !== "left") return;
        at = Math.max(0, at - (skip ? 2 : 1));
        setTimeout(() => show(pane, order[at]!), 100);
      };
    };
    await withPane("claude", "blocked", "", async (pane) => {
      show(pane, "review");
      const review = (await card())!;
      expect(review).toMatchObject({ title: "Review your answers", can_step_back: true });
      expect(review.steps?.map((step) => step.can_navigate ?? false)).toEqual([true, true, false]);
      for (const choice of [{ step_index: 2 }, { step_index: 3 }, { step_index: -1 }, { step_back: true, step_index: 0 }, { step_back: true, option_index: 0 }]) {
        expect((await answer(review.id, choice)).status).toBe(400);
      }
      expect(pane.sent).toEqual([]);
      press(pane);
      expect(await answer(review.id, { step_back: true })).toEqual(OK);
      expect(pane.sent).toEqual(["left"]);
      expect(await card()).toMatchObject({ question: "Which problems do you see?", can_step_back: true });
    });
    await withPane("claude", "blocked", "", async (pane) => {
      show(pane, "review");
      press(pane);
      expect(await answer((await card())!.id, { step_index: 0 })).toEqual(OK);
      expect(pane.sent).toEqual(["left", "left"]);
      const device = (await card())!;
      expect(device).toMatchObject({ title: "Device · 1 of 2", question: "Which device do you use?" });
      expect(device.can_step_back).toBeUndefined();
    });
    await withPane("claude", "blocked", "", async (pane) => {
      show(pane, "review");
      pane.onSent = (sent) => {
        if (sent !== "left") return;
        pane.viewport = states.symptoms!.replace(ANSI_RE, "");
        pane.screen = states.symptoms!.replace(ANSI_RE, "");
        setTimeout(() => show(pane, "symptoms"), 150);
      };
      expect(await answer((await card())!.id, { step_back: true })).toEqual(OK);
      expect(pane.sent).toEqual(["left"]);
    });
    // → lights the next tab a moment before the question under it is redrawn: that frame is no
    // finished move, so the second → waits for the question too
    await withPane("claude", "blocked", "", async (pane) => {
      const bar = (lit: number) => "← " + [" ☒ Device ", " ☒ Symptoms ", " ✔ Submit "]
        .map((tab, at) => at === lit ? `\u001b[38;2;0;0;0m\u001b[48;2;177;185;249m${tab}\u001b[0m` : tab).join("") + " →";
      const lit = (screen: string, at: number) => screen.split("\n").map((line) => line.replace(ANSI_RE, "").startsWith("←") ? bar(at) : line).join("\n");
      const draw = (screen: string) => { pane.viewport = screen; pane.screen = screen.replace(ANSI_RE, ""); };
      draw(states.device!);
      let at = 0;
      const under: string[] = [];
      pane.onSent = (sent) => {
        if (sent !== "right") return;
        under.push(pane.screen.includes("Which problems do you see?") ? "symptoms" : "device");
        at += 1;
        const next = order[at]!;
        draw(lit(at === 1 ? states.device! : states.symptoms!, at));
        setTimeout(() => show(pane, next), 150);
      };
      expect(await answer((await card())!.id, { step_index: 2 })).toEqual(OK);
      expect(pane.sent).toEqual(["right", "right"]);
      expect(under).toEqual(["device", "symptoms"]);
      expect((await card())!.title).toBe("Review your answers");
    });
    await withPane("claude", "blocked", "", async (pane) => {
      show(pane, "review");
      const review = (await card())!;
      const held = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      pane.onSent = (sent) => {
        if (sent !== "left") return;
        if (pane.sent.length === 1) {
          show(pane, "symptoms");
          pane.holdRead = held.promise;
          pane.onReadHeld = started.resolve;
        } else {
          show(pane, "device");
        }
      };
      const navigating = answer(review.id, { step_index: 0 });
      try {
        await started.promise;
        expect(await card()).toMatchObject({ question: "Which problems do you see?" });
      } finally {
        held.resolve();
      }
      expect(await navigating).toEqual(OK);
      expect(pane.sent).toEqual(["left", "left"]);
      expect(await card()).toMatchObject({ question: "Which device do you use?" });
    });
    // a poll while a step is on its way reads the tab it moves to: that card's id still answers once
    // the step is done, so the next tap on a step is not refused (#2503 review by @jpcarranza94)
    await withPane("claude", "blocked", "", async (pane) => {
      show(pane, "review");
      let polled: InteractivePrompt | null = null;
      pane.onSent = (sent) => {
        if (sent !== "left") return;
        const next = pane.sent.filter((key) => key === "left").length === 1 ? "symptoms" : "device";
        show(pane, next);
        if (next === "symptoms") pane.holdSend = card().then((shown) => { polled = shown; });
      };
      expect(await answer((await card())!.id, { step_back: true })).toEqual(OK);
      expect(polled!).toMatchObject({ question: "Which problems do you see?" });
      expect(await answer(polled!.id, { step_index: 0 })).toEqual(OK);
      expect(pane.sent).toEqual(["left", "left"]);
      expect((await card())!.question).toBe("Which device do you use?");
    });
    await withPane("claude", "blocked", "", async (pane) => {
      show(pane, "review");
      const before = (await card())!;
      pane.onSent = (sent) => { if (sent === "left") show(pane, "symptoms"); if (sent === "right") show(pane, "review"); };
      expect(await answer(before.id, { step_back: true })).toEqual(OK);
      expect(await answer((await card())!.id, { step_index: 2 })).toEqual(OK);
      expect(pane.sent).toEqual(["left", "right"]);
      expect((await card())!.title).toBe("Review your answers");
      expect(await answer(before.id, { step_back: true })).toEqual(CHANGED);
      expect(pane.sent).toEqual(["left", "right"]);
    });
    await withPane("claude", "blocked", "", async (pane) => {
      show(pane, "review");
      const review = (await card())!;
      let release = () => {};
      let late: Promise<InteractivePrompt | null> = Promise.resolve(null);
      pane.onSent = (sent) => {
        if (sent !== "left") return;
        pane.holdRead = new Promise<void>((resolve) => { release = resolve; });
        pane.holdSend = new Promise<void>((resolve) => { pane.onReadHeld = () => { pane.onReadHeld = undefined; show(pane, "symptoms"); resolve(); }; });
        late = card();
      };
      expect(await answer(review.id, { step_back: true })).toEqual(OK);
      const reached = (await card())!;
      expect(reached.question).toBe("Which problems do you see?");
      release();
      await late;
      expect((await card())!.id).toBe(reached.id);
      pane.onSent = (sent) => { if (sent === "left") show(pane, "device"); };
      expect(await answer(reached.id, { step_back: true })).toEqual(OK);
    });
    await withPane("claude", "blocked", "", async (pane) => {
      show(pane, "review");
      press(pane, true);
      expect(await answer((await card())!.id, { step_index: 0 })).toEqual(CHANGED);
      expect(pane.sent).toEqual(["left"]);
    });
    await withPane("claude", "blocked", states.review!.replace(ANSI_RE, ""), async (pane) => {
      const review = (await card())!;
      expect(review.steps).toBeUndefined();
      expect((await answer(review.id, { step_back: true })).status).toBe(400);
      expect(pane.sent).toEqual([]);
    });
  });

  test("presses nothing in Codex's list once it is not the list, or the row, that was tapped", async () => {
    const opening = (at: number) => codexList("Select Reasoning Level for GPT-6-Astra", CODEX_LEVELS, at, (row) => row === 2 || row === 4 ? CODEX_OPENS : CODEX_PICKS);
    for (const [initial, option_index, nextScreen] of [
      [codexLevels(1), 2, codexLevels(2, "GPT-6-Sol")],
      [codexLevels(1), 3, `${CODEX_HEAD}› Ask Codex to do anything\n\n  GPT-6-Astra medium · main\n`],
      [codexLevels(1), 2, codexLevels(2).replace(CODEX_PICKS, "  enter default · esc back")],
      [opening(1), 2, opening(2)],
    ] as const) {
      await withPane("codex", "done", initial, async (pane) => {
        const prompt = (await card())!;
        pane.onSent = () => { pane.screen = nextScreen; };
        expect(await answer(prompt.id, { option_index })).toEqual(CHANGED);
        expect(pane.sent).toEqual(["down"]);
      });
    }
  }, 20_000);

  test("keeps fallback cards when a model title is only transcript text or belongs to another agent", async () => {
    const unknown = "Advanced Reasoning\nThis section explains the tradeoff.\n\nChoose a deployment target:\n  1. Staging\n  2. Production\n\nEnter a number, or Esc to cancel\n";
    const other = `Advanced Reasoning\n\nSelect Deployment Target\n\n› 1. Staging\n  2. Production\n\n${CODEX_OPENS}\n`;
    for (const [agent, screen, expectFallback] of [
      ...["claude", "omp", "codex"].map((a) => [a, unknown, true] as const),
      ["pi", unknown, false],
      ["pi", codexLevels(1), false],
      ["codex", `${codexModels(1)}\nContinue deployment?\n${CODEX_OPENS}\n`, true],
      ["codex", codexModels(1).replace(CODEX_OPENS, `Continue deployment\n${CODEX_OPENS}`), true],
      ["codex", other, true],
      ["codex", other.replace("Select Deployment Target", "Choose a deployment target:"), true],
      ["codex", other.replace("\n\nSelect Deployment Target", "\nSelect Deployment Target"), true],
    ] as const) {
      await withPane(agent, "blocked", screen, async () => {
        if (expectFallback) expect((await card())?.fallback).toBe(true);
        else expect(await card()).toBeNull();
      });
    }
  });

  test("offers no fallback card over a Codex list whose Enter would save a default", async () => {
    const unread = codexLevels(1).replace(`\n\n${CODEX_PICKS}`, `\n  Loading…\n${CODEX_PICKS}`);
    expect(parseFallbackPrompt("codex", unread).options.map((o) => o.label)).toContain("Enter");
    const cut = codexLevels(1).replace(CODEX_PICKS, "  enter\n  defa\n  ult ·\n  s\n  sessi\n  on ·\n  esc\n  back");
    for (const screen of [
      unread, cut, `Loading\n${CODEX_PICKS}`, cut.replace("Select Reasoning Level for GPT-6-Astra", "Older transcript"),
      codexLevels(1).replace(CODEX_PICKS, "  enter confirm · esc back"),
      codexLevels(1).replace(CODEX_PICKS, "  tab default · s session · esc back"),
      codexList("Select Model", CODEX_MODELS, 1, () => CODEX_OPENS),
    ]) {
      expect(parseInteractivePrompt("codex", screen)).toBeNull();
      await withPane("codex", "blocked", screen, async () => { expect(await card()).toBeNull(); });
    }
    await withPane("codex", "blocked", codexLevels(1), async (pane) => {
      pane.onSent = (sent) => { if (sent === "down") pane.screen = codexLevels(2); };
      const prompt = (await card())!;
      expect(prompt.fallback).toBeUndefined();
      expect(await answer(prompt.id, { option_index: 2 })).toEqual(OK);
      expect(pane.sent).toEqual(["down", "text:s"]);
    });
  });

  test("offers no fallback card over Claude's model list, whose Enter would save a default", async () => {
    const unread = claudeModelList(1).replace("  ↓ 10. Opus 4.7               Best for everyday, complex tasks", "  ↓ 10. Opus\n        4.7                    Best for everyday, complex tasks");
    expect(parseInteractivePrompt("claude", unread)).toBeNull();
    expect(parseFallbackPrompt("claude", unread).options.map((o) => o.label)).toContain("Enter");
    for (const screen of [unread, unread.replace(CLAUDE_MODEL_HINT, "  Enter to set as\n  default · s to use\n  this session\n  only · Esc to\n  cancel")]) {
      await withPane("claude", "blocked", screen, async () => { expect(await card()).toBeNull(); });
    }
    await withPane("claude", "blocked", claudeModelList(1), async (pane) => {
      let at = 1;
      pane.onSent = (sent) => { if (sent === "down") at += 1; pane.screen = claudeModelList(at); };
      const prompt = (await card())!;
      expect(prompt.fallback).toBeUndefined();
      expect(await answer(prompt.id, { option_index: 2 })).toEqual(OK);
      expect(pane.sent).toEqual(["down", "text:s"]);
    });
  });

  test("offers no fallback card, and holds pending input, over an effort slider whose hint the reader cannot take", async () => {
    // a hint cut inside a word, and one without the session-only key: the slider's Enter still
    // saves the level as the default, so neither the fallback card nor a pending message may press it
    const unread = [
      claudeEffort(2, "  ←/→ to adjust · Enter to confirm · s for this ses\n  sion only · Esc to cancel"),
      claudeEffort(2, "  ←/→ to adjust · Enter to confirm · Esc to cancel"),
    ];
    for (const screen of unread) {
      expect(parseInteractivePrompt("claude", screen)).toBeNull();
      expect(parseFallbackPrompt("claude", screen).options.map((option) => option.label)).toContain("Enter");
      expect(registry.waits("claude", screen)).toBe(true);
      await withPane("claude", "blocked", screen, async () => {
        expect(await card()).toBeNull();
      });
    }
    expect(registry.waits("claude", `${unread[1]}Some later output\n`)).toBe(false);
  });

  test("a screen read that comes back after the wait authorises no key", async () => {
    await withPane("codex", "blocked", menu(RESUME), async (pane) => {
      moving(pane, RESUME);
      const prompt = (await card())!;
      const moved = pane.onSent!;
      pane.onSent = (sent) => { moved(sent); pane.readDelay = 1_800; };
      const started = Date.now();
      expect(await answer(prompt.id, { option_index: 1 })).toEqual(CHANGED);
      expect(pane.sent).toEqual(["down"]);
      expect(Date.now() - started).toBeLessThan(1_790);
    });
  }, 6_000);

  test("a lookup that herdr never answers is cut off with the wait", async () => {
    const collapsed = "\n• WAITING\n• Queued follow-up inputs\n  ? 1 question · 8s\n    alt+↑ to answer\n› Ask Codex to do anything\n  GPT-6-Sol xhigh · ~/lab · Context 97% left\n";
    await withPane("codex", "blocked", menu(RESUME), async (pane) => {
      pane.cwd = pane.root;
      const prompt = (await card())!;
      pane.onSent = () => { pane.agentUnanswered = true; pane.screen = collapsed; };
      const started = Date.now();
      expect((await answer(prompt.id, { option_index: 1 })).status).toBe(409);
      expect(pane.sent).toEqual(["down"]);
      expect(Date.now() - started).toBeLessThan(2_500);
    });
  }, 6_000);

  test("answers pi's text dialog on a herdr whose screen reads take 400 ms", async () => {
    await withPane("pi", "idle", input("Branch name?"), async (pane) => {
      pane.onSent = (sent) => { if (sent.startsWith("text:")) pane.screen = input("Branch name?", sent.slice(5)); };
      const prompt = (await card())!;
      pane.readDelay = 400;
      expect(await answer(prompt.id, { custom_text: "fix/answers" })).toEqual(OK);
      expect(pane.sent).toEqual(["ctrl+k", "ctrl+u", "text:fix/answers", "enter"]);
    });
  }, 10_000);

  test("goes on ticking a multiple choice whose descriptions a narrowed pane wraps", async () => {
    const described = (at: number, ticked: number[], narrow: boolean) => `
☐ Checks

Which checks should run?

${at === 0 ? "❯" : " "} 1. [${ticked.includes(0) ? "✓" : " "}] Lint
     ${narrow ? "Run the linters over\n     the whole repository" : "Run the linters over the whole repository"}
${at === 1 ? "❯" : " "} 2. [${ticked.includes(1) ? "✓" : " "}] ${narrow ? "Tests, unit and\n     integration" : "Tests, unit and integration"}
     ${narrow ? "Run every suite, which takes\n     about ten minutes" : "Run every suite, which takes about ten minutes"}
${at === 2 ? "❯" : " "} 3. Type something.
────────────────────────────
  4. Chat about this

Enter to select · ↑/↓ to navigate · Esc to cancel
`;
    await withPane("claude", "blocked", described(0, [], false), async (pane) => {
      let at = 0;
      const ticked: number[] = [];
      pane.onSent = (sent) => { if (sent === "down") at += 1; if (sent === "enter") ticked.push(at); pane.screen = described(at, ticked, true); };
      const prompt = (await card())!;
      expect(prompt.options[0]!.description).toBe("Run the linters over the whole repository");
      expect(await answer(prompt.id, { option_indices: [0, 1] })).toEqual(OK);
      expect(pane.sent).toEqual(["enter", "down", "enter", "right"]);
    });
  });

  test("answers a question of Codex's collapsed queue, and opens no queue for a request given up", async () => {
    // the conversation's earlier answer on screen ties the pane to its rollout (herdr's report alone does not)
    const said = "The training data is split by date, so the evaluation never sees a later example.";
    const collapsed = `\n\u2022 ${said}\n` + "\n• WAITING\n• Queued follow-up inputs\n  ? 2 questions · 8s\n    alt+↑ to answer\n› Ask Codex to do anything\n  GPT-6-Sol xhigh · ~/lab · Context 97% left\n";
    const open = (at: number) => `\n• Queued follow-up inputs\n  1 of 2\n  Which split?\n  ${at === 0 ? "›" : " "} 1. train\n  ${at === 1 ? "›" : " "} 2. test\n  ${at === 2 ? "›" : " "} 3. Other\n  enter submit   ctrl+] skip   alt+↓ main prompt\n`;
    const item = (payload: unknown) => `${JSON.stringify({ type: "response_item", payload })}\n`;
    const ask = (call: string, count = 1) => item({ type: "function_call", name: "request_user_input_async", call_id: call, arguments: JSON.stringify({ questions: Array.from({ length: count }, () => ({ title: "Which split?", options: ["train", "test"] })) }) });
    await withPane("codex", "working", collapsed, async (pane) => {
      writeFiles(pane.root, { "codex/sessions/rollout.jsonl": `${JSON.stringify({ type: "session_meta", payload: { id: "t", source: "cli" } })}\n${item({ type: "message", role: "assistant", content: [{ type: "output_text", text: said }] })}${ask("call_1", 2)}` });
      const home = join(pane.root, "codex");
      pane.rollout = join(home, "sessions", "rollout.jsonl");
      pane.cwd = pane.root;
      const queued = (await card(home))!;
      expect(queued.queued).toBe("collapsed");
      let reads = 0;
      pane.onRead = () => { reads += 1; if (reads === 2) pane.screen = open(0); };
      expect(await answer(queued.id, { option_index: 1 }, { codexHome: home })).toEqual(CHANGED);
      expect(pane.sent).toEqual([]);
      pane.screen = collapsed;
      pane.onRead = undefined;
      expect((await card(home))!.id).toBe(queued.id);
      const abort = new AbortController();
      reads = 0;
      pane.onRead = () => { reads += 1; if (reads === 2) abort.abort(); };
      expect((await answer(queued.id, { option_index: 1 }, { signal: abort.signal, codexHome: home })).status).toBe(409);
      expect(pane.sent).toEqual([]);
      pane.onRead = undefined;
      expect((await card(home))!.id).toBe(queued.id);
      let at = 0;
      pane.onSent = (sent) => {
        if (sent === "alt+up") pane.screen = open(0);
        if (sent === "down") {
          at += 1;
          appendFileSync(pane.rollout!, ask("call_2"));
          pane.screen = open(at);
        }
        if (sent === "enter") pane.screen = "› Ask Codex to do anything\n";
      };
      expect(await answer(queued.id, { option_index: 1 }, { codexHome: home })).toEqual(OK);
      expect(pane.sent).toEqual(["alt+up", "down", "enter"]);

      pane.sent.length = 0;
      pane.screen = collapsed;
      const later = (await card(home))!;
      const other = open(0).replace("Which split?", "Which metric?");
      pane.replyLostOn = "alt+down";
      pane.onSent = (sent) => { pane.screen = sent === "alt+up" || sent === "alt+down" ? other : pane.screen; };
      expect((await answer(later.id, { option_index: 0 }, { codexHome: home })).status).not.toBe(200);
      expect(pane.sent).toEqual(["alt+up", "alt+down"]);
    });
  });

  test("a key herdr may have pressed, its reply lost, has ended the asking", async () => {
    await withPane("codex", "blocked", menu(RESUME), async (pane) => {
      const first = (await card())!;
      pane.replyLostOn = "enter";
      expect((await answer(first.id, { option_index: 0 })).status).not.toBe(200);
      expect(pane.sent).toEqual(["enter"]);
      pane.replyLostOn = undefined;
      expect((await card())!.id).not.toBe(first.id);
      expect(await answer(first.id, { option_index: 0 })).toEqual(CHANGED);
      expect(pane.sent).toEqual(["enter"]);
    });
  });

  test("a key that never reached herdr has ended nothing", async () => {
    await withPane("codex", "blocked", menu(RESUME), async (pane) => {
      const first = (await card())!;
      const socket = process.env["HERDR_SOCKET"]!;
      pane.onRead = () => { process.env["HERDR_SOCKET"] = join(pane.root, "gone.sock"); };
      try {
        expect((await answer(first.id, { option_index: 0 })).status).toBe(502);
      } finally { process.env["HERDR_SOCKET"] = socket; }
      pane.onRead = undefined;
      expect(pane.sent).toEqual([]);
      expect((await card())!.id).toBe(first.id);
    });
  });

  test("a read held up before its screen read ends the asking its empty screen shows", async () => {
    await withPane("codex", "blocked", menu(RESUME), async (pane) => {
      const first = (await card())!;
      pane.nextSnapshotDelay = 300;
      const held = card();
      const abort = new AbortController();
      pane.onRead = () => abort.abort();
      expect((await answer(first.id, { option_index: 0 }, { signal: abort.signal })).status).toBe(409);
      pane.onRead = undefined;
      expect(pane.sent).toEqual([]);
      pane.screen = "Working…\n";
      pane.status = "working";
      expect(await held).toBeNull();
      pane.screen = menu(RESUME);
      pane.status = "blocked";
      expect((await card())!.id).not.toBe(first.id);
    });
  });

  test("a read that began under an answer and comes back after it changes nothing", async () => {
    await withPane("pi", "idle", input("Branch name?"), async (pane) => {
      const prompt = (await card())!;
      let late: Promise<InteractivePrompt | null> | undefined;
      pane.onSent = (sent) => {
        if (sent === "ctrl+k") { pane.nextRead = { text: "", delay: 400 }; late = card(); }
        if (sent.startsWith("text:")) pane.screen = input("Branch name?", sent.slice(5));
        if (sent === "enter") pane.screen = input("Delete which branch?");
      };
      expect(await answer(prompt.id, { custom_text: "fix/answers" })).toEqual(OK);
      const next = (await card())!;
      expect(next.question).toBe("Delete which branch?");
      expect(await late!).toBeNull();
      expect((await card())!.id).toBe(next.id);
      pane.onSent = undefined;
      expect((await answer(next.id, { custom_text: "old/one" })).status).toBe(200);
    });
  });

  test("an asking is kept however many panes ask", async () => {
    await withPane("codex", "blocked", menu(RESUME), async (pane) => {
      pane.more = 257;
      const first = (await card())!;
      for (let index = 2; index <= 258; index += 1) expect(await card(undefined, `p_${index}`)).not.toBeNull();
      expect((await card())!.id).toBe(first.id);
    });
  }, 20_000);

  test("keeps prompt id while waiting and invalidates it after dismissal, answer, or unseen work", async () => {
    await withPane("codex", "blocked", menu(RESUME), async (pane) => {
      const first = (await card())!;
      expect((await card())!.id).toBe(first.id);
      expect(first.id).not.toBe(parseInteractivePrompt("codex", menu(RESUME))!.id);

      pane.screen = "Working…\n"; pane.status = "working";
      expect(await card()).toBeNull();
      pane.screen = menu(RESUME); pane.status = "blocked";
      const second = (await card())!;
      expect(labels(second)).toEqual(labels(first));
      expect(second.id).not.toBe(first.id);
      expect(await answer(first.id, { option_index: 0 })).toEqual(CHANGED);
      expect(pane.sent).toEqual([]);
      expect(await answer(second.id, { option_index: 0 })).toEqual(OK);
      expect(pane.sent).toEqual(["enter"]);
      // second answer to an already-answered id is refused
      expect(await answer(second.id, { option_index: 0 })).toEqual(CHANGED);
      expect(pane.sent).toEqual(["enter"]);
      const third = (await card())!;
      expect(third.id).not.toBe(second.id);
      // unseen transition back to work invalidates the id
      pane.sent.length = 0;
      promptWaitEnded("p_1");
      expect(await answer(third.id, { option_index: 0 })).toEqual(CHANGED);
      expect(pane.sent).toEqual([]);
      expect((await card())!.id).not.toBe(third.id);
    });
  });

  // #857: Hermes's dangerous-command approval (dialogs/hermes-approval.test.ts), answered with its own arrows and Enter
  test("answers Hermes's approval by moving to the row picked, seen there before the Enter", async () => {
    const hermes = (name: string) => fixture(`hermes-approval/${name}.txt`);
    const rows = ["Allow once", "Allow for this session", "Add to permanent allowlist", "Deny"];
    const at = (row: number) => hermes("once-120").split("\n").map((line) => {
      const index = rows.findIndex((label) => line.includes(`. ${label} `));
      return index < 0 ? line : `│ ${index === row ? "❯" : " "}${line.slice(3)}`;
    }).join("\n");
    for (const [pick, expected, sent, setup] of [
      [3, OK, ["down", "down", "down", "enter"], (p: Pane) => { let c = 0; p.onSent = (s) => { if (s === "down") p.screen = at(++c); }; }],
      [3, CHANGED, ["down", "down", "down"], (p: Pane) => { let c = 0; p.onSent = (s) => { if (s === "down") { c += 1; p.screen = at(c === 3 ? 1 : c); } }; }],
      [0, CHANGED, [], (p: Pane) => { p.screen = at(0).replace("│ rm -rf ./scratch  ", "│ rm -rf ./other    "); }],
      [0, CHANGED, [], (p: Pane) => { p.hermesStopped = true; }],
    ] as const) {
      await withPane("hermes", "blocked", at(0), async (pane) => {
        const prompt = (await card())!;
        expect(prompt.kind).toBe("approval");
        setup(pane);
        expect(await answer(prompt.id, { option_index: pick })).toEqual(expected);
        expect(pane.sent).toEqual([...sent]);
      });
    }
    await withPane("hermes", "blocked", hermes("cut-38"), async (pane) => { expect(await card()).toBeNull(); expect(pane.sent).toEqual([]); });
    await withPane("hermes", "idle", at(0), async (pane) => { pane.hermesStopped = true; expect(await card()).toBeNull(); });
  });

  test.skipIf(process.platform === "win32")("serves the installer-launched Hermes approval through the prompt route (#4572)", async () => {
    const screen = readFileSync(new URL("./fixtures/hermes-approval/once-120.txt", import.meta.url), "utf8");
    await withPane("hermes", "blocked", screen, async (pane) => {
      pane.hermesArgv = hermesLauncherArgv;
      const prompt = await card();
      expect(prompt?.kind).toBe("approval");
      expect(labels(prompt)).toEqual(["Allow once", "Allow for this session", "Add to permanent allowlist", "Deny"]);
    });
  });

  test("takes only Hermes itself as the foreground that may take an approval's keys", () => {
    for (const argv of [["/usr/local/bin/hermes"], ["hermes"], ["/usr/bin/python3", "/home/u/.local/bin/hermes", "chat"], ["python3.14", "-u", "/opt/hermes/bin/hermes"],
      ["python3", "-X", "utf8", "/opt/hermes/bin/hermes"], ["python3", "-IsX", "utf8", "/opt/hermes/bin/hermes"]]) {
      expect([argv, isHermesForeground({ argv })]).toEqual([argv, true]);
    }
    for (const argv of [[...hermesLauncherArgv, "--run-module", "http.server"], ["python3", "-c", "print(1)", "/tmp/hermes"], ["python3", "-m", "http.server", "hermes"], ["python3", "/tmp/forge.py", "/tmp/hermes"], ["/bin/zsh"], ["node", "/tmp/hermes"],
      // combined flags: /tmp/hermes is -X's value, and -c's code runs
      ["python3", "-uX", "/tmp/hermes", "-c", "print(1)"], ["python3", "-uc", "print(1)", "/tmp/hermes"], ["python3", "--check-hash-based-pycs", "always", "/tmp/hermes"]]) {
      expect([argv, isHermesForeground({ argv })]).toEqual([argv, false]);
    }
  });

  test("logs prompt answer requests with pane_id, prompt_matched and outcome", async () => {
    const logged: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
    try {
      await withPane("codex", "blocked", menu(RESUME), async (pane) => {
        const prompt = (await card())!;
        logged.length = 0;
        expect(await answer(prompt.id, { option_index: 0 })).toEqual(OK);
        expect(logged.some((line) => line.includes("[prompt/answer]") && line.includes("pane=\"p_1\"") && line.includes("prompt_matched=true") && line.includes("outcome=ok"))).toBe(true);
        logged.length = 0;
        expect(await answer(prompt.id, { option_index: 0 })).toEqual(CHANGED);
        expect(logged.some((line) => line.includes("[prompt/answer]") && line.includes("pane=\"p_1\"") && line.includes("prompt_matched=false") && line.includes("outcome=prompt_changed"))).toBe(true);
        // the pane id is the client's until the snapshot has checked it: no newline or escape of it reaches the log
        logged.length = 0;
        const url = new URL("http://127.0.0.1/api/pane/prompt/answer");
        const forged = "p_1\nFORGED \u001b[2J prompt_matched=true outcome=ok";
        const response = (await handlePromptRequest(new Request(url, { method: "POST", body: JSON.stringify({ pane_id: forged, prompt_id: prompt.id, option_index: 0 }) }), url, {}))!;
        expect(response.ok).toBe(false);
        const line = logged.find((entry) => entry.includes("[prompt/answer]"));
        expect(line).toBeDefined();
        expect(line!.includes("\n")).toBe(false);
        expect(line!.includes("\u001b")).toBe(false);
        // the forged fields stay inside the quoted id; the line's own fields follow it
        if (!line!.includes(`pane=${JSON.stringify(forged)} prompt_matched=false outcome=`)) throw new Error(`unexpected log line: ${line}`);
      });
    } finally { console.log = originalLog; }
  });
});

// fork: Claude Code 2.1.29x screens the readers missed, answered as menus (arrows + enter), never by typing the number
describe("Claude Code 2.1.29x approvals and questions", () => {
  const RULE = "─".repeat(80);
  const DASH = "╌".repeat(80);
  const bashPanel = (body: string[], opts: string[] = [" ❯ 1. Yes", "   2. No"], footer = [" Esc to cancel · Tab to amend"], before: string[] = [RULE, " Bash command"]) =>
    [...before, ...body, "", " Do you want to proceed?", ...opts, "", ...footer, ""].join("\n");
  const claudeDraftQuestion = (title: string, question: string, rows: string[], hint: string, before: string[] = [RULE]) =>
    [...before, ` ☐ ${title}`, "", question, "", ...rows, RULE, `  ${rows.filter((r) => /^\s*(?:❯\s*)?\d+\./.test(r)).length + 1}. Chat about this`, "", hint, ""].join("\n");

  test("accepts its exact background-agent footer, but not unknown trailing text", () => {
    const footer = CLAUDE_BACKGROUND_APPROVAL_FOOTER;
    for (const accepted of [footer, "Esc to cancel · Tab to amend", "Esc to cancel · Tab to amend · ctrl+e to explain", "Esc to cancel · ctrl+e to explain", "Esc to cancel"]) {
      const prompt = parseInteractivePrompt("claude", claudeBackgroundApproval(1, accepted));
      expect(prompt).toMatchObject({ kind: "approval", title: "Bash command · from the general-purpose agent", question: "Do you want to proceed?" });
      expect(labels(prompt)).toEqual(["Yes", "Yes, and don't ask again for: systemctl --user start demo.service", "No"]);
    }
    for (const unknown of ["Esc to cancel Password:", "Esc to cancel · Password:", "Esc to cancel · unknown trailing text", `${footer} · Password:`]) {
      expect(parseInteractivePrompt("claude", claudeBackgroundApproval(1, unknown))).toBeNull();
    }
  });

  test("an approval whose hint is Esc to cancel alone is a card", () => {
    const screen = bashPanel(
      [" Restart the demo service", DASH, " │ systemctl --user restart demo.service", DASH, " │ Permission rule Bash(systemctl --user restart:*) requires confirmation for this command.", " /permissions to update rules"],
      ["   1. Yes", " ❯ 2. Yes, and don't ask again for: systemctl *", "   3. No"],
      [" Esc to cancel"],
      ["● Bash(systemctl --user restart demo.service)", "  ⎿  Waiting…", "", RULE, " Bash command"],
    );
    const prompt = parseInteractivePrompt("claude", screen)!;
    expect(prompt).toMatchObject({ kind: "approval", title: "Bash command", question: "Do you want to proceed?" });
    expect(labels(prompt)).toEqual(["Yes", "Yes, and don't ask again for: systemctl *", "No"]);
    expect(answerKeys(prompt, { option_index: 0 }).flatMap((step) => step.keys ?? [])).toEqual(["up", "enter"]);
  });

  test("a long command pushes the panel's title off the screen: still an approval", () => {
    const screen = bashPanel(
      [...Array.from({ length: 24 }, (_, index) => ` │ echo line ${index}`), DASH, " A variable in this command can't be checked before it runs", " │ Permission rule Bash(systemctl --user daemon-reload:*) requires confirmation for this command.", " /permissions to update rules"],
      undefined,
      undefined,
      [],
    );
    const prompt = parseInteractivePrompt("claude", screen)!;
    expect(prompt).toMatchObject({ kind: "approval", title: "Command approval", question: "Do you want to proceed?" });
    expect(labels(prompt)).toEqual(["Yes", "No"]);
  });

  test("a question whose typed-answer row already holds a draft keeps and replaces it cleanly", () => {
    const sessionRows = ["  1. builder-a", "     started 15 hours ago", "  2. builder-b", "     started 13 hours ago", "❯ 3. neither, tell me their names"];
    const session = parseInteractivePrompt("claude", claudeDraftQuestion("Session", "Two sessions are open. Which one?", sessionRows, "Enter to select · ↑/↓ to navigate · ctrl+g to edit in VS Code · Esc to cancel", ["❯ which session should get the notes?", RULE]))!;
    expect(session).toMatchObject({ kind: "question", title: "Session", question: "Two sessions are open. Which one?", custom_option_index: 2 });
    expect(labels(session)).toEqual(["builder-a", "builder-b"]);
    expect(answerKeys(session, { option_index: 1 }).flatMap((step) => step.keys ?? [])).toEqual(["up", "enter"]);

    const vimSession = parseInteractivePrompt("claude", claudeDraftQuestion("Session", "Two sessions are open. Which one?", sessionRows, "Enter to select · ↑/↓ to navigate · ctrl+g to edit in Vim · Esc to cancel"))!;
    expect(answerKeys(vimSession, { custom_text: "builder-c" }).flatMap((step) => step.keys ?? [`text:${step.text}`])).toEqual(["ctrl+k", "ctrl+u", "text:builder-c", "enter"]);

    const picked = parseInteractivePrompt("claude", claudeDraftQuestion("Pick", "Which fruit?", ["  1. apple", "     Apple", "❯ 2. pear", "     Pear", "  3. my draft"], "Enter to select · ↑/↓ to navigate · Esc to cancel"))!;
    expect(picked).toMatchObject({ kind: "question", title: "Pick", custom_option_index: 2 });
    expect(labels(picked)).toEqual(["apple", "pear"]);
    expect(answerKeys(picked, { option_index: 0 }).flatMap((step) => step.keys ?? [])).toEqual(["up", "enter"]);
    expect(answerKeys(picked, { custom_text: "plum" }).flatMap((step) => step.keys ?? [`text:${step.text}`])).toEqual(["down", "ctrl+k", "ctrl+u", "text:plum", "enter"]);
  });

  test("rejects answered approvals above another bare hint, printed approvals, and unboxed quotes", () => {
    for (const bad of [
      bashPanel([" sudo -v"], undefined, [" Esc to cancel · Tab to amend", "Password:", "Esc to cancel"]),
      bashPanel([" sudo -v"], undefined, [" Esc to", " cancel · Tab to amend", "Password:", "Esc to cancel"]),
      bashPanel([" │ earlier boxed output", DASH, "● Here is what the dialog says:"], ["  ❯ 1. Yes", "    2. No"], ["  Esc to cancel"], []),
      ["Printed example", "Do you want to proceed?", "❯ 1. Yes", "  2. No", "Esc to cancel", ""].join("\n"),
    ]) expect(parseInteractivePrompt("claude", bad)).toBeNull();
  });

  test("an option that names Esc to cancel in its own text keeps the approval a card", () => {
    const screen = bashPanel([" echo Esc to cancel"], [" ❯ 1. Yes", "   2. Yes, and don’t ask again for: echo Esc to cancel:*", "   3. No"]);
    expect(parseInteractivePrompt("claude", screen)?.options.length).toBe(3);
  });

  test("scrolled approvals include Tip: lines and far-above command lines in their identity", () => {
    const tipApproval = (tip: string) => bashPanel([" │ cat <<EOF", ` │ Tip: ${tip}`, " │ EOF", DASH], undefined, undefined, []);
    const hello = parseInteractivePrompt("claude", tipApproval("hello"))!;
    const changedTip = parseInteractivePrompt("claude", tipApproval("$(rm -rf important)"))!;
    expect(changedTip.body).toContain("rm -rf important");
    expect(changedTip.id).not.toBe(hello.id);

    const scrolled = (first: string) => bashPanel([` │ ${first}`, ...Array.from({ length: 12 }, () => " │ echo same"), DASH], undefined, undefined, []);
    const harmless = parseInteractivePrompt("claude", scrolled("echo harmless"))!;
    const changedCmd = parseInteractivePrompt("claude", scrolled("rm -rf important"))!;
    expect(changedCmd.body).toContain("rm -rf important");
    expect(changedCmd.id).not.toBe(harmless.id);
  });

  test("a menu ending in Chat about this with no question chip or rule over it has no typed-answer row", () => {
    const screen = ["Choose an item", "  1. Keep", "❯ 2. Delete", "  3. Chat about this", "Enter to select · ↑/↓ to navigate · ctrl+g to edit in Vim · Esc to cancel", ""].join("\n");
    expect(parseInteractivePrompt("claude", screen)?.custom_option_index ?? null).toBeNull();
  });
});

// Claude Code 2.1.296's multiple choice, captured in #752: a ticked row is drawn [✔], and the
// unnumbered Submit row between the typed answer and "Chat about this" takes the cursor too
function claudeFruitQuestion(at: "Manzana" | "Other" | "Submit", draft = ""): string {
  return [
    "←  ☐ Frutas  ✔ Submit  →", "¿Qué frutas?",
    `${at === "Manzana" ? "❯" : " "} 1. [ ] Manzana`, "         Manzana", "  2. [ ] Pera", "         Pera",
    `${at === "Other" ? "❯" : " "} 3. ${draft ? `[✔] ${draft}` : "[ ] Type something"}`,
    `${at === "Submit" ? "❯" : " "}    Submit`, "─".repeat(119), "  4. Chat about this",
    "Enter to select · ↑/↓ to navigate · Esc to cancel",
  ].join("\n");
}

describe("Claude's multiple choice answered with its own text", () => {
  test("offers the typed answer, clears an existing draft, and submits via Submit", () => {
    const prompt = parseInteractivePrompt("claude", claudeFruitQuestion("Manzana"))!;
    expect(prompt).toMatchObject({ multi_select: true, custom_option_index: 2 });
    expect(labels(prompt)).toEqual(["Manzana", "Pera"]);
    expect(answerKeys(prompt, { custom_text: "Kiwi" })).toEqual(keys("down", "down", t("Kiwi"), "down", "enter"));
    expect(answerKeys(parseInteractivePrompt("claude", claudeFruitQuestion("Submit"))!, { custom_text: "Kiwi" })).toEqual(keys("up", t("Kiwi"), "down", "enter"));
    expect(answerKeys(prompt, { option_indices: [1] })).toEqual(keys("down", "enter", "right"));

    const drafted = parseInteractivePrompt("claude", claudeFruitQuestion("Manzana", "Kiwi"))!;
    expect(drafted).toMatchObject({ multi_select: true, custom_option_index: 2 });
    expect(answerKeys(drafted, { custom_text: "Uva" })).toEqual(keys("down", "down", "ctrl+k", "ctrl+u", t("Uva"), "down", "enter"));
  });
});

describe("Claude's multiple choice ticked in the terminal", () => {
  const screen = (ticked: boolean, at: "A" | "B" | "Submit" | "Chat") => [
    `←  ${ticked ? "☒" : "☐"} Pick  ✔ Submit  →`, "Which ones?",
    `${at === "A" ? "❯" : " "} 1. [${ticked ? "✔" : " "}] Option A`, "         First description",
    `${at === "B" ? "❯" : " "} 2. [${ticked ? "✔" : " "}] Option B`, "         Second description",
    "  3. [ ] Type something", `${at === "Submit" ? "❯" : " "}    Submit`, "─".repeat(40),
    `${at === "Chat" ? "❯" : " "} 4. Chat about this`, "Enter to select · ↑/↓ to navigate · Esc to cancel",
  ].join("\n");

  test("reads [✔] rows and navigates from B, Submit, or Chat about this", () => {
    const onB = parseInteractivePrompt("claude", screen(true, "B"))!;
    expect(onB).toMatchObject({ kind: "question", title: "Multiple choice", question: "Which ones?", multi_select: true, custom_option_index: 2 });
    expect(labels(onB)).toEqual(["Option A", "Option B"]);
    expect(answerKeys(onB, { option_indices: [0] })).toEqual(keys("enter", "right"));
    expect(answerKeys(onB, { option_indices: [0, 1] })).toEqual(keys("right"));

    const onSubmit = parseInteractivePrompt("claude", screen(true, "Submit"))!;
    expect(onSubmit).toMatchObject({ question: "Which ones?", multi_select: true });
    expect(labels(onSubmit)).toEqual(["Option A", "Option B"]);
    expect(answerKeys(onSubmit, { option_indices: [0] })).toEqual(keys("up", "up", "enter", "right"));

    const onChat = parseInteractivePrompt("claude", screen(false, "Chat"))!;
    expect(answerKeys(onChat, { option_indices: [0] })).toEqual(keys("up", "up", "up", "up", "enter", "right"));
  });
});

describe("Claude Code's model list under a hint wrapped anywhere", () => {
  const list = (hint: string) => claudeModelList(1).replace(CLAUDE_MODEL_HINT, hint);

  test("holds the screen and reads the list under wrapped hints, ignoring quoted hints", () => {
    const split = list("  Enter to set as default · s to use this ses\n  sion only · Esc to cancel");
    expect(registry.waits("claude", split)).toBe(true);
    expect(registry.waits("claude", `${split}──────────── Session name ─\n`)).toBe(true);
    expect(labels(parseInteractivePrompt("claude", split))).toEqual(CLAUDE_MODELS.slice(0, 10).map(([name]) => name));
    expect(registry.waits("claude", `${split}Some later output\nand more\n`)).toBe(false);

    const tall = list("  Enter to\n  set as\n  default ·\n  s to use\n  this\n  session\n  only · Esc to cancel");
    expect(registry.waits("claude", tall)).toBe(true);
    expect(parseInteractivePrompt("claude", tall)?.options).toHaveLength(10);

    for (const quoted of [
      `${CLAUDE_MODEL_CLOSED}⏺ Example: Enter to set as default · s to use this session only · Esc to\n  cancel\n──────────── Summary ─\n`,
      "⏺ Enter to set as default · s to use this session only · Esc to cancel\n",
    ]) expect(registry.waits("claude", quoted)).toBe(false);
  });
});

describe("hermesInputDraft", () => {
  const CLASSIC_HINT = "\u001b[0m\u001b[38;5;230m❯ \u001b[0m\u001b[3m\u001b[38;5;136mType / to browse commands, or Ctrl+P for the palette\u001b[0m";
  const CLASSIC_TYPED = "\u001b[0m\u001b[38;5;230m❯ \u001b[0mReply with only the word";
  const TUI_HINT = " \u001b[0m\u001b[1m\u001b[38;2;255;248;220m❯ \u001b[0m\u001b[38;2;255;255;255m\u001b[48;2;184;134;11mT\u001b[0m\u001b[38;2;184;134;11mry \"how does the config loader work?\"\u001b[0m";
  const TUI_TYPED = " \u001b[0m\u001b[1m\u001b[38;2;255;248;220m❯ \u001b[0m\u001b[38;2;255;248;220mReply with only the word\u001b[0m              ";
  const screen = (input: string) => `● ❯ an earlier message, echoed\n────────\n${input}\n────────`;

  test("distinguishes typed drafts from classic/TUI placeholders and unverified screens", () => {
    for (const [input, colors, expected] of [
      [CLASSIC_TYPED, undefined, true],
      [TUI_TYPED, undefined, true],
      ["\u001b[0m\u001b[38;5;230m❯ \u001b[0mreview ❯ ", undefined, true],
      [CLASSIC_HINT, undefined, false],
      [TUI_HINT, undefined, false],
      [" \u001b[1m❯ \u001b[0m", null, false],
      ["\u001b[0m\u001b[38;5;230m❯ \u001b[0mreview ❯ ", null, true],
      ["\u001b[0m\u001b[38;5;230m❯ \u001b[0m", undefined, false],
      [CLASSIC_HINT, null, true],
      [TUI_HINT, screen(CLASSIC_TYPED), true],
    ] as const) expect(hermesInputDraft(stripAnsi(screen(input)), colors === undefined ? screen(input) : colors)).toBe(expected);
    expect(hermesInputDraft("Approve this command?\n  [1] Approve once\n", null)).toBe(true);
  });
});

// Captured from OmO 5.1.30 (engine senpi 2026.10.11) running /model in an isolated herdr session.
describe("OmO's model list", () => {
  const WIDE_ROWS = [
    "claude-opus-4-8 [anthropic] ✓", "claude-fable-5 [anthropic]", "claude-fable-5-1 [anthropic]",
    "claude-haiku-4-5 [anthropic]", "claude-haiku-4-5-20251001 [anthropic]", "claude-haiku-5-5 [anthropic]",
    "claude-opus-4-5 [anthropic]", "claude-opus-4-5-20251101 [anthropic]", "claude-opus-4-6 [anthropic]",
    "claude-opus-4-7 [anthropic]", "claude-opus-5 [anthropic]", "claude-opus-5-5 [anthropic]",
    "claude-sonnet-4-5 [anthropic]", "claude-sonnet-4-5-20250929 [anthropic]", "claude-sonnet-4-6 [anthropic]",
    "claude-sonnet-5 [anthropic]", "claude-sonnet-5-5 [anthropic]",
    "gpt-5.3-codex-spark [chatgpt-subscription]", "gpt-5.5 [chatgpt-subscription]", "gpt-5.6-luna [chatgpt-subscription]",
  ];
  const GPT_ROWS = [
    "gpt-5.5", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol", "gpt-6-astra", "gpt-6.1-sol", "gpt-5.6-luna", "gpt-5.6-terra",
    "gpt-6-sol-fast", "gpt-6-luna-fast", "gpt-5.6-sol-fast", "gpt-6-astra-fast", "gpt-6.1-sol-fast", "gpt-5.6-luna-fast",
    "gpt-5.6-terra-fast", "gpt-5.3-codex-spark", "gpt-6.1-sol-ultrafast",
  ].map((name) => `${name} [chatgpt-subscription]`);
  const renderOmoModels = (rows: string[], at: number, opts?: { query?: string; more?: string; modelName?: string; narrow?: boolean }) => {
    const header = opts?.narrow
      ? "Only showing models from configured providers.\nUse /login to add providers.\n\nenter select ctrl+s select as default ctrl+f\nfavorite"
      : "Only showing models from configured providers. Use /login to add providers.\n\nenter select ctrl+s select as default ctrl+f favorite";
    const body = rows.map((row, idx) => `${idx === at ? "→" : " "}   ${row}`).join("\n");
    const foot = opts?.narrow
      ? `${"─".repeat(46)}\n… • 0/1M (0.0%) (auto)  claude-opus-4-8:medium\n(😺 OmO Native by Q Kim)\n`
      : `${"─".repeat(119)}\n/private/tmp/model-probe-cwd • $0.000 (sub) • 0/1M (0.0%) (auto)            (anthropic) claude-opus-4-8 • effort medium\n(😺 OmO Native by Q Kim)\n`;
    return `${header}\n\n>${opts?.query ? ` ${opts.query}` : ""}\n\n${body}${opts?.more ? `\n${opts.more}` : ""}\n\n  Model Name: ${opts?.modelName ?? "Claude Opus 4.8"}\n\n  Model catalogs refreshed.\n\n${foot}`;
  };
  const wide = renderOmoModels(WIDE_ROWS, 0, { more: "  … 14 more below" });
  const moved = renderOmoModels(GPT_ROWS, 1, { query: "gpt", modelName: "GPT-6 Sol" });
  const narrow = renderOmoModels(GPT_ROWS.map((r) => r.replace("gpt-6.1-sol-ultrafast [chatgpt-subscription]", "gpt-6.1-sol-ultrafast\n[chatgpt-subscription]")), 0, { query: "gpt", modelName: "GPT-5.5", narrow: true });

  test("reads the catalogue under OmO's filter line, naming the model in use", () => {
    const prompt = parseInteractivePrompt("omo", wide)!;
    expect(prompt).toMatchObject({ kind: "question", question: "Select model (currently claude-opus-4-8 [anthropic])" });
    expect(prompt.options[0]!.label).toBe("claude-opus-4-8 [anthropic]");
    expect(prompt.options.length).toBe(20);
    expect(prompt.options.some((option) => /more below|Model Name|catalogs/.test(option.label))).toBe(false);
    expect(answerKeys(prompt, { option_index: 2 })).toEqual(keys("down", "down", "enter"));
  });

  test("reads filtered, narrow-wrapped, single-row, and alternate-agent OmO model lists", () => {
    const filteredPrompt = parseInteractivePrompt("omo", moved)!;
    expect(labels(filteredPrompt)?.slice(0, 2)).toEqual(["gpt-5.5 [chatgpt-subscription]", "gpt-6-sol [chatgpt-subscription]"]);
    expect(filteredPrompt.question).toBe("Select model");
    expect(answerKeys(filteredPrompt, { option_index: 0 })).toEqual(keys("up", "enter"));

    const narrowPrompt = parseInteractivePrompt("omo", narrow)!;
    expect(narrowPrompt).not.toBeNull();
    expect(narrowPrompt.options.at(-1)!.label).toBe("gpt-6.1-sol-ultrafast [chatgpt-subscription]");
    expect(narrowPrompt.options.every((option) => /\[[^\]]+\]$/.test(option.label))).toBe(true);

    for (const agent of ["pi", "claude", ""]) {
      const prompt = parseInteractivePrompt(agent, wide);
      expect(prompt?.question).toBe("Select model (currently claude-opus-4-8 [anthropic])");
      expect(prompt?.options.length).toBe(20);
    }

    const one = renderOmoModels(["gpt-5.5 [chatgpt-subscription]"], 0, { query: "gpt", modelName: "GPT-6 Sol" });
    expect(labels(parseInteractivePrompt("omo", one)!)).toEqual(["gpt-5.5 [chatgpt-subscription]"]);
  });

  test("is gone once the list is: dismissed, or quoted with other text under it", () => {
    expect(parseInteractivePrompt("omo", wide.replace(/enter select +ctrl\+s select as default +ctrl\+f favorite\n/, ""))).toBeNull();
    expect(parseInteractivePrompt("omo", `${wide.slice(0, wide.indexOf("Model Name"))}some other output\n${wide.slice(wide.indexOf("Model Name"))}`)).toBeNull();
    expect(wide.lastIndexOf("─")).toBeGreaterThan(0);
  });
});

// Captured from omp 18.11.1 running /switch in an isolated herdr session.
describe("omp's model picker", () => {
  const [wide, scrolled, filtered, short] = ["wide", "scrolled", "filtered", "short"].map((name) => fixture(`omp-switch-18.11.1-${name}.txt`)) as [string, string, string, string];

  test.each([
    ["wide", wide, "Select model for this session (currently litellm/claude-opus-5-5). More models are listed in the terminal.", ["litellm/claude-opus-5-5", "litellm/gpt-5.6-sol", "litellm/deepseek-v4-flash", "litellm/gpt-6.1-sol", "litellm-anthropic/gemini-3.8-flash-high", "litellm/gpt-6-astra", "litellm/claude-opus-4-6-thinking"], 2, ["down", "down", "enter"]],
    ["scrolled", scrolled, "Select model for this session. More models are listed in the terminal.", ["litellm/gpt-6.1-sol", "litellm-anthropic/gemini-3.8-flash-high", "litellm/gpt-6-astra", "litellm/claude-opus-4-6-thinking", "litellm/gpt-oss-120b", "litellm/gpt-oss-120b-medium"], 3, ["up", "up", "enter"]],
    ["filtered", filtered, "Select model for this session", ["litellm/gpt-6.1-sol", "litellm/gpt-6-sol", "litellm/gpt-5.6-sol"], 0, ["up", "enter"]],
    ["short", short, "Select model for this session (currently litellm/claude-opus-5-5). More models are listed in the terminal.", ["litellm/claude-opus-5-5", "litellm/gpt-5.6-sol", "litellm/deepseek-v4-flash", "litellm/gpt-6.1-sol", "litellm-anthropic/gemini-3.8-flash-high"], null, null],
  ] as const)("reads %s omp model picker", (name, screen, question, expectedLabels, pick, expectedKeys) => {
    if (name === "short") expect(screen).toContain("⌥P task …");
    const prompt = parseInteractivePrompt("omp", screen)!;
    expect(prompt).toMatchObject({ kind: "question", question, custom_option_index: null });
    expect(labels(prompt)).toEqual([...expectedLabels]);
    expect(prompt.options.every((option) => option.description === null)).toBe(true);
    if (pick !== null && expectedKeys !== null) expect(answerKeys(prompt, { option_index: pick })).toEqual(keys(...expectedKeys));
  });

  test("says on a model the conversation overflows that omp compacts it first", () => {
    const over = scrolled.replace("litellm/gpt-oss-120b   ", "litellm/gpt-oss-120b ⦸ context>131k");
    expect(over).not.toBe(scrolled);
    expect(parseInteractivePrompt("omp", over)!.options[4]).toEqual({ label: "litellm/gpt-oss-120b", description: "The conversation is over its 131k context: omp compacts it first" });
  });

  test("is gone once the picker is, and reads neither its quick roles nor its task models", () => {
    for (const [agent, screen] of [
      ["omp", wide.slice(0, wide.indexOf("╭─ Switch Model"))],
      ["omp", `${wide}some later output\n`],
      ["omp", wide.replace("Session-only switch — role models stay unchanged", "Quick role switch — applies its model and thinking for this session")],
      ["omp", wide.replace("╭─ Switch Model ─", "╭─ Switch Task Model ─")],
      ["omp", wide.replace("use for this session", "use for Task subagents")],
      ["pi", wide],
    ] as const) expect(parseInteractivePrompt(agent, screen)).toBeNull();
  });
});

describe("piRunsCommand", () => {
  test("matches builtins, arguments, and shell escapes as Pi does", () => {
    const pane = { pane_id: "pi-runs-builtin", agent: "pi", cwd: "/work" } as HerdrPane;
    for (const [input, expected] of [
      ["/model", true], ["  /thinking high", true], ["/Model", false], ["/not-a-pi-command", false],
      ["/home/me/file.png what is this", false], ["switch with /model", false],
      ["/debug", true], ["/arminsayshi", true], ["/dementedelves", true], ["/debug this", false],
      ["/compact focus on the parser", true], ["/model sonnet ", true], ["/model\tsonnet", true],
      ["/new please", false], ["/settings foo", false], ["/model\nwhich one is best?", false],
      ["!git status", true], [" !! ls", true], ["!", false], ["!!", false], ["wow!", false],
    ] as const) expect(piRunsCommand(pane, input)).toBe(expected);
  });

  test("keeps a receipt for the pane's prompt templates, which no catalog proves Pi loaded, and its skills", () => {
    const pane = { pane_id: "pi-runs-catalog", agent: "pi", cwd: "/work" } as HerdrPane;
    rememberPaneCommands(pane, "pi", [{ name: "skill:commit", description: "Commit", source: "skill" }, { name: "review", description: "Review", source: "user" }]);
    for (const input of ["/skill:commit and push", "/review", "/review\nthe parser"]) expect(piRunsCommand(pane, input)).toBe(false);
    expect(piListsTemplate(pane, "/review\nthe parser")).toBe(true);
    expect(piListsTemplate(pane, "/skill:commit and push")).toBe(false);
    expect(piListsTemplate(pane, "/commit")).toBe(false);
  });
});

describe("a prompt watch's read", () => {
  test("reads nothing of a pi pane, whose pi-ask draft a late read would replace", async () => {
    const pane = { pane_id: "w-prompt-watch-pi:p1", agent: "pi", agent_status: "idle", cwd: tmpdir() } as HerdrPane;
    expect(await shownPromptText(pane, [pane], { openCodeState: new OpenCodePromptState(), ompLookups: new Map() })).toBeUndefined();
  });
});
