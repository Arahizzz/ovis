import { describe, expect, it } from "bun:test";
import type { InteractivePrompt } from "../../shared/protocol.ts";
import { CASE_FOLDING_DATA } from "./caseFolding.generated.ts";
import { CONFUSABLES_DATA } from "./confusables.generated.ts";
import { setCurrentLanguage, translate } from "./i18n.ts";
import {
  answerFromText, answerHint, answerRefusal, blocksStepNavigation, focusFollowsAnswer,
  needsConfirmation, pressOrigin, sendsChecksWithText, skeleton, type PressOrigin, type TypedAnswer,
} from "./promptAnswer.ts";

const prompt = (options: string[], custom: number | null, multi = false): InteractivePrompt => ({
  id: "p", agent: "claude", kind: "question", title: "Question", question: "?", body: null,
  options: options.map((label) => ({ label, description: null })), multi_select: multi, custom_option_index: custom,
});

describe("multi-select checks and step navigation", () => {
  it("combines checks with text where supported and blocks step navigation when drafts are unsaved", () => {
    const multi = prompt(["Unit tests", "Browser QA", "Type your own answer"], 2, true);
    expect([
      sendsChecksWithText({ ...multi, agent: "pi", checks_with_text: true }),
      sendsChecksWithText({ ...multi, agent: "opencode" }),
      sendsChecksWithText({ ...multi, agent: "pi" }),
      sendsChecksWithText({ ...multi, agent: "opencode", fallback: true }),
      sendsChecksWithText({ ...prompt(["A", "B"], 1), agent: "pi", checks_with_text: true }),
    ]).toEqual([true, true, false, false, false]);

    const steps = [{ label: "One", answered: false, current: true }, { label: "Two", answered: true, current: false, can_navigate: true }];
    const card = { ...prompt(["A", "B"], 1), agent: "pi", steps };
    expect([
      blocksStepNavigation(card, new Set(), "typed"),
      blocksStepNavigation({ ...card, drafts_saved: true }, new Set(), "typed"),
      blocksStepNavigation({ ...card, agent: "claude" }, new Set(), "typed"),
    ]).toEqual([true, false, true]);

    for (const agent of ["omo", "omp", "hermes"]) {
      const c = { ...prompt(["A", "B"], 2), agent, steps: [{ label: "One", answered: false, current: true }, { label: "Two", answered: false, current: false, can_navigate: true }] };
      expect([blocksStepNavigation(c, new Set(), "typed"), blocksStepNavigation(c, new Set(), "")]).toEqual([true, false]);
    }
    const codex = { ...prompt(["A", "B"], 2), agent: "codex", can_step_next: true };
    expect([
      blocksStepNavigation(codex, new Set(), "typed"),
      blocksStepNavigation({ ...codex, can_step_next: false, can_step_back: true }, new Set(), "typed"),
      blocksStepNavigation({ ...codex, can_step_next: false }, new Set(), "typed"),
    ]).toEqual([true, true, false]);
  });
});

describe("answering a prompt from the chat", () => {
  it("handles GJC native numbers, option labels, bound letters, localized bridge labels, and hints", () => {
    const gjcMenu = { ...prompt(["1. Read only", "2. Other (type your own)", "3. Ask about these choices", "Esc"], 1), agent: "gjc", kind: "menu" as const };
    const a3 = answerFromText(gjcMenu, "3");
    expect([a3, needsConfirmation(gjcMenu, a3!), answerFromText(gjcMenu, "2"), answerFromText(gjcMenu, "4")])
      .toEqual([{ option_index: 2 }, true, { custom_text: "2" }, { option_index: 3 }]);

    const q = prompt(["LM-O (Recommended)", "YCB-V"], 2);
    expect([answerFromText(q, "2"), answerFromText(q, " lm-o "), answerFromText(q, "LM-O (Recommended)"), answerFromText(q, "3"), answerFromText(q, "use T-LESS instead"), answerHint(q)])
      .toEqual([{ option_index: 1 }, { option_index: 0 }, { option_index: 0 }, { custom_text: "3" }, { custom_text: "use T-LESS instead" }, "Type 1–2 or your own reply…"]);

    const keys: InteractivePrompt = { ...prompt(["Yes (y)", "No (n)", "Enter", "Esc"], null), kind: "menu", own_text: { labels: { 0: { key: "Yes (y)" }, 1: { key: "No (n)" } } } };
    setCurrentLanguage("ko");
    try {
      expect(translate("ko", "No (n)")).not.toBe("No (n)");
      expect([answerFromText(keys, translate("ko", "No (n)")), answerFromText(keys, "No (n)"), answerFromText(keys, "y")])
        .toEqual([{ option_index: 1 }, { option_index: 1 }, { option_index: 0 }]);
      const drawn: InteractivePrompt = { ...prompt(["Cancel", translate("ko", "Cancel")], null), kind: "menu", own_text: { labels: { 0: { key: "Cancel" } } } };
      expect([answerFromText(drawn, translate("ko", "Cancel")), answerFromText(drawn, "Cancel")]).toEqual([{ option_index: 1 }, { option_index: 0 }]);
    } finally { setCurrentLanguage("en"); }
  });

  it("takes an omp/gjc option in Markdown by shown words and recommended badges (#1644)", () => {
    const q = { ...prompt(["Use `local` socket", "Go through **[the relay](https://example.com)**"], 2), agent: "omp", text_format: "markdown" as const };
    expect([answerFromText(q, "use local socket"), answerFromText(q, "Go through the relay"), answerFromText(q, "use a local socket")])
      .toEqual([{ option_index: 0 }, { option_index: 1 }, { custom_text: "use a local socket" }]);
    const gjc: InteractivePrompt = {
      ...prompt([], 3), agent: "gjc", text_format: "markdown",
      options: [
        { label: "Keep `local` socket", description: null, recommended: true },
        { label: "Remote relay", description: null },
        { label: "Literal (Recommended)", description: null },
        { label: "Other (type your own)", description: null },
      ],
    };
    expect([
      answerFromText(gjc, "Keep local socket"), answerFromText(gjc, "Keep local socket (Recommended)"),
      answerFromText(gjc, "Remote relay (Recommended)"), answerFromText(gjc, "Literal"), answerFromText(gjc, "Literal (Recommended)"),
    ]).toEqual([{ option_index: 0 }, { option_index: 0 }, { custom_text: "Remote relay (Recommended)" }, { custom_text: "Literal" }, { option_index: 2 }]);
    const ompLit = { ...prompt(["Use local socket (Recommended)", "Remote relay"], 2), agent: "omp", text_format: "markdown" as const };
    expect([answerFromText(ompLit, "Use local socket"), answerFromText(ompLit, "Use local socket (Recommended)")]).toEqual([{ custom_text: "Use local socket" }, { option_index: 0 }]);
    const twins = { ...prompt(["*main*", "`*main*`"], 2), agent: "omp", text_format: "markdown" as const };
    expect([answerFromText(twins, "*main*"), answerFromText(twins, "main")]).toEqual([{ custom_text: "*main*" }, { custom_text: "main" }]);
  });

  it("matches shown names before numbers and rejects ambiguous/confusable twins (#2220 review)", () => {
    type Case = [name: string, labels: string[], multi: boolean, other: boolean, typed: string, expected: TypedAnswer | null];
    const custom = (text: string): TypedAnswer => ({ custom_text: text });
    const cases: Case[] = [
      ["multi: `1 2` named whole", ["Keep production", "`1 2`"], true, false, "1 2", { option_indices: [1] }],
      ["multi: `1,2` named whole", ["Keep production", "`1,2`"], true, false, "1,2", { option_indices: [1] }],
      ["single: `2` named whole", ["`2`", "Keep production"], false, true, "2", { option_index: 0 }],
      ["single: `2` by number 1", ["`2`", "Keep production"], false, true, "1", { option_index: 0 }],
      ["single no-custom: `2` named whole", ["`2`", "Keep production"], false, false, "2", { option_index: 0 }],
      ["multi: `2` named whole", ["`2`", "Keep production"], true, false, "2", { option_indices: [0] }],
      ["multi with other: `1 2` ambiguous", ["`2`", "Keep production"], true, true, "1 2", custom("1 2")],
      ["single: a row's own number", ["1", "2"], false, false, "2", { option_index: 1 }],
      ["multi: a row's own number", ["1", "2"], true, false, "2", { option_indices: [1] }],
      ["multi: `1 2` beside **1 2**", ["`1 2`", "**1 2**"], true, false, "1 2", null],
      ["single: `2` beside **2**", ["`2`", "**2**"], false, true, "2", custom("2")],
      ["multi: `2` beside **2**", ["`2`", "**2**"], true, false, "2", null],
      ["single: spacing twins", ["Keep **production**", "Keep  **production**"], false, true, "Keep production", custom("Keep production")],
      ["single: case twins", ["Retry", "retry"], false, false, "retry", null],
      ["single: case twins by number", ["Retry", "retry"], false, false, "1", { option_index: 0 }],
      ["single: decomposed typed", ["Keep **cafe\u0301**", "Keep **caf\u00e9**"], false, true, "Keep cafe\u0301", custom("Keep cafe\u0301")],
      ["single: composed typed", ["Keep **cafe\u0301**", "Keep **caf\u00e9**"], false, true, "Keep caf\u00e9", custom("Keep caf\u00e9")],
      ["multi: decomposed typed", ["Keep **cafe\u0301**", "Keep **caf\u00e9**"], true, false, "Keep cafe\u0301", null],
      ["multi: composed typed", ["Keep **cafe\u0301**", "Keep **caf\u00e9**"], true, false, "Keep caf\u00e9", null],
      ...([["zero-width space", "pro\u200Bduction"], ["word joiner", "pro\u2060duction"], ["soft hyphen", "pro\u00ADduction"],
        ["combining grapheme joiner", "pro\u034Fduction"], ["variation selector-16", "pro\uFE0Fduction"]] as const).flatMap(([kind, word]): Case[] => [
        [`single: ${kind}`, [`Keep **${word}**`, "Keep **production**"], false, true, "Keep production", custom("Keep production")],
        [`multi: ${kind}`, [`Keep **${word}**`, "Keep **production**"], true, false, "Keep production", null],
      ]),
      ["single: a ligature", ["Keep **\uFB01le**", "Keep **file**"], false, true, "Keep file", custom("Keep file")],
      ["multi: a ligature", ["Keep **\uFB01le**", "Keep **file**"], true, false, "Keep \uFB01le", null],
      ["single: the other spelling of one row's name", ["Keep **caf\u00e9**", "Remote relay"], false, true, "keep cafe\u0301", { option_index: 0 }],
      ["multi: plain numbers", ["Desktop", "Phone", "Tablet"], true, false, "1 3", { option_indices: [0, 2] }],
      ["multi: numbers with a comma", ["Desktop", "Phone", "Tablet"], true, false, "1,3", { option_indices: [0, 2] }],
      ["multi: a number that is another row's name", ["`2`", "Keep production"], true, false, "1 2", null],
      ["single: a plain number", ["Desktop", "Phone"], false, true, "2", { option_index: 1 }],
      ["single: a number past the rows", ["Desktop", "Phone"], false, true, "5", custom("5")],
      ["single: a glob pair", ["Keep *.log and *.tmp", "Keep .log and .tmp"], false, true, "Keep .log and .tmp", custom("Keep .log and .tmp")],
      ["single: a glob pair by number", ["Keep *.log and *.tmp", "Keep .log and .tmp"], false, true, "2", { option_index: 1 }],
      ["single: a link to `recommended`", ["Keep [production](recommended)", "Keep [production]"], false, true, "Keep [production]", custom("Keep [production]")],
      ["single: a link to `recommended` plain", ["Keep [production](recommended)", "Keep [production]"], false, true, "Keep production", custom("Keep production")],
      ["single: emphasis beside code", ["*main*", "`*main*`"], false, true, "*main*", custom("*main*")],
      ...([["a braille blank", "Keep **production**\u2800"], ["a DEL", "Keep **pro\u007Fduction**"], ["a full stop", "Keep **production**."]] as const).flatMap(([kind, label]): Case[] => [
        [`single: ${kind}`, [label, "Keep **production**"], false, true, "Keep production", custom("Keep production")],
        [`multi: ${kind}`, [label, "Keep **production**"], true, false, "Keep production", null],
      ]),
      ["single: a braille blank typed", ["Keep **production**\u2800", "Keep **production**"], false, true, "Keep production\u2800", custom("Keep production\u2800")],
      ["single: the number of a skeleton twin", ["Keep **production**\u2800", "Keep **production**", "Remote relay"], false, true, "1", { option_index: 0 }],
      ["single: the number of a distinct row beside twins", ["Keep **production**\u2800", "Keep **production**", "Remote relay"], false, true, "3", { option_index: 2 }],
      ["multi: numbers that take a skeleton twin", ["Keep **production**\u2800", "Keep **production**", "Remote relay"], true, false, "1 3", { option_indices: [0, 2] }],
      ["multi: numbers of distinct rows only", ["Keep **production**\u2800", "Keep **production**", "Remote relay"], true, false, "3", { option_indices: [2] }],
      ...([["ß and SS", "Keep **Straße**", "Keep **STRASSE**"], ["ẞ and ss", "Keep **STRAẞE**", "Keep **strasse**"], ["ς and σ", "Keep **οδος**", "Keep **οδοσ**"],
        ["ẞ and SS under an acute", "Keep **STRA\u1E9E\u0301E**", "Keep **STRASS\u0301E**"],
        ["ᾀ under an acute and ἄι", "Keep **\u1F80\u0301**", "Keep **\u1F04\u03B9**"], ["Ŀ and L under an acute", "Keep **\u013F\u0301**", "Keep **L\u0301**"]] as const).flatMap(([kind, a, b]): Case[] => {
        const rows = [a, b, "Remote relay"], [ta, tb] = [a, b].map((l) => l.replaceAll("**", ""));
        return [
          [`single: ${kind}, first`, rows, false, true, ta!, custom(ta!)], [`single: ${kind}, second`, rows, false, true, tb!, custom(tb!)],
          [`single: ${kind}, number`, rows, false, true, "2", { option_index: 1 }], [`multi: ${kind}, first`, rows, true, false, ta!, null],
          [`multi: ${kind}, number`, rows, true, false, "1", { option_indices: [0] }], [`multi: ${kind}, mixed`, rows, true, false, "1 2", { option_indices: [0, 1] }],
          [`multi: ${kind}, distinct`, rows, true, false, "3", { option_indices: [2] }],
        ];
      }),
      ...([["Cyrillic о", "Keep **pr\u043Eduction**", "Keep **production**"], ["Greek ο", "Keep **sc\u03BFpe**", "Keep **scope**"],
        ["Cyrillic capitals", "Keep **\u0420ROD**", "Keep **PROD**"], ["Cyrillic І beside a Latin I", "Keep **\u0406ndex**", "Keep **Index**"], ["a digit 0", "Keep **r00t**", "Keep **root**"]] as const).flatMap(([kind, a, b]): Case[] => {
        const rows = [a, b, "Remote relay"], [ta, tb] = [a, b].map((l) => l.replaceAll("**", ""));
        return [
          [`single: ${kind}, first`, rows, false, true, ta!, custom(ta!)], [`single: ${kind}, second`, rows, false, true, tb!, custom(tb!)],
          [`single: ${kind}, number`, rows, false, true, "1", { option_index: 0 }], [`multi: ${kind}, second`, rows, true, false, tb!, null],
          [`multi: ${kind}, numbers`, rows, true, false, "2 3", { option_indices: [1, 2] }],
        ];
      }),
      ["single: case twins with capital I", ["Keep **Index.**", "Keep **index**"], false, true, "Keep index", custom("Keep index")],
      ["single: ß/SS twins with capital I", ["Keep **Straße Index**", "Keep **STRASSE index**"], false, true, "Keep STRASSE index", custom("Keep STRASSE index")],
      ["multi: ß/SS twins with capital I", ["Keep **Straße Index**", "Keep **STRASSE index**"], true, false, "Keep STRASSE index", null],
      ["no typed answer: case twins with punctuation", ["Keep API.", "Keep api!"], false, false, "Keep API.", null],
      ["single: number beside lookalikes", ["l", "\uFF4C"], false, false, "1", { option_index: 0 }],
      ["multi: numbers beside lookalikes", ["I", "l"], true, false, "1 2", { option_indices: [0, 1] }],
      ["single: number beside I and l", ["I", "l"], false, false, "1", { option_index: 0 }],
      ["single: Cyrillic beside Latin", ["Keep **\u043F\u0440\u043E\u0434**", "Keep **production**"], false, true, "Keep \u043F\u0440\u043E\u0434", { option_index: 0 }],
      ["multi: separators alone", ["Desktop", "Phone"], true, false, ",,,", null],
      ["multi: separators alone with typed", ["Desktop", "Phone"], true, true, " , ,", custom(", ,")],
      ["single: ᾀ acute beside ἀι acute", ["Keep **\u1F80\u0301**", "Keep **\u1F00\u03B9\u0301**"], false, true, "Keep \u1F80\u0301", { option_index: 0 }],
      ["multi: words matching two rows", ["Keep production.", "Keep production!"], true, false, "keep production", null],
      ["single: shown words, not raw Markdown", ["Use `local` socket", "Remote relay"], false, true, "use local socket", { option_index: 0 }],
    ];
    for (const [name, labels, multi, other, typed, expected] of cases) {
      const card: InteractivePrompt = { ...prompt(other ? [...labels, "Other"] : labels, other ? labels.length : null, multi), agent: "omp", text_format: "markdown" };
      expect(answerFromText(card, typed), name).toEqual(expected);
    }
    const ambiguousRecommended: InteractivePrompt = {
      ...prompt([], 2), agent: "gjc", text_format: "markdown",
      options: [{ label: "Deploy", description: null, recommended: true }, { label: "Deploy (Recommended)", description: null }, { label: "Other", description: null }],
    };
    expect([answerFromText(ambiguousRecommended, "Deploy (Recommended)"), answerFromText(ambiguousRecommended, "Deploy")])
      .toEqual([{ custom_text: "Deploy (Recommended)" }, { option_index: 0 }]);
  });

  it("skeleton is idempotent across case-folding and confusables data (#2220/#2233)", () => {
    const letters = CASE_FOLDING_DATA.split(";").flatMap((e) => e.split("=")[0]!.split(" ").concat(e.split("=")[1]!.split(" "))).map((h) => String.fromCodePoint(parseInt(h, 16)));
    expect(letters.length).toBeGreaterThan(2000);
    expect(letters.flatMap((l) => ["", "\u0301", "\u0345\u0301", "\u0301\u0345", "\u00B7\u0301", "\u0323\u0301"].map((m) => l + m)).filter((t) => skeleton(skeleton(t)) !== skeleton(t))).toEqual([]);

    const pairs = CONFUSABLES_DATA.split(";").map((e) => e.split("=").map((h) => String.fromCodePoint(parseInt(h, 16))) as [string, string]);
    expect(pairs.length).toBeGreaterThan(1000);
    expect(pairs.filter(([from]) => skeleton(skeleton(from)) !== skeleton(from)).map(([from]) => from)).toEqual([]);
    const folded = new Set(CASE_FOLDING_DATA.split(";").map((e) => String.fromCodePoint(parseInt(e.split("=")[0]!, 16))));
    const own = ([from]: [string, string]) => folded.has(from) || from.normalize("NFKD") !== from.normalize("NFD");
    expect(pairs.filter((p) => own(p) && skeleton(p[0]) !== skeleton(p[0].normalize("NFKD").toLowerCase())).map(([f]) => f)).toEqual([]);
    expect(pairs.filter((p) => !own(p) && skeleton(p[0]) !== skeleton(p[1])).map(([f]) => f)).toEqual([]);

    const foldPairs = CASE_FOLDING_DATA.split(";").map((e) => e.split("=").map((h) => String.fromCodePoint(...h.split(" ").map((c) => parseInt(c, 16)))) as [string, string]);
    expect(foldPairs.filter(([from, to]) => skeleton(from) !== skeleton(to)).map(([f]) => f)).toEqual([]);
  });

  it("handles free-form questions, approvals, plans, multi-select numbers and confirmation rules", () => {
    const freeForm = prompt([], 0);
    expect([answerFromText(freeForm, "1"), answerFromText(freeForm, "keep the logs"), answerHint(freeForm), answerHint(prompt(["A", "B", "C"], null, true)), answerHint(prompt(["LM-O"], 1))])
      .toEqual([{ custom_text: "1" }, { custom_text: "keep the logs" }, "Type your reply…", "Type the numbers you choose, e.g. 1 3", "Type 1 or your own reply…"]);

    const approval = { ...prompt(["Yes, proceed (y)", "Yes, and don't ask again (p)", "No, and tell Codex what to do differently (esc)"], null), kind: "approval" as const };
    expect([
      answerFromText(approval, "y"), answerFromText(approval, "P"), answerFromText(approval, "no, and tell codex what to do differently"),
      answerFromText(approval, "4"), answerFromText(approval, "maybe later"), answerHint(approval), answerRefusal(approval),
      needsConfirmation(approval, { option_index: 0 }),
      needsConfirmation(prompt(["LM-O"], 1), { option_index: 0 }),
      needsConfirmation({ ...prompt(["Yes", "No", "Tell Claude what to change"], 2), kind: "plan" }, { custom_text: "shorter" }),
      needsConfirmation({ ...prompt(["Submit answers", "Cancel"], null), kind: "menu" }, { option_index: 0 }),
    ]).toEqual([
      { option_index: 0 }, { option_index: 1 }, { option_index: 2 }, null, null,
      "Type 1–3 to choose…", "Choose one of the options above: type 1–3.", true, false, false, true,
    ]);

    const plan = prompt(["Yes, auto-accept edits", "Yes, manually approve edits", "No", "Tell Claude what to change"], 3);
    expect([answerFromText(plan, "4"), answerFromText(plan, "keep the intro")]).toEqual([{ custom_text: "4" }, { custom_text: "keep the intro" }]);
    const multi = prompt(["LM-O", "YCB-V", "T-LESS"], null, true);
    expect([answerFromText(multi, "1, 3"), answerFromText(multi, "1 1 2"), answerFromText(multi, "1 and 3")]).toEqual([{ option_indices: [0, 2] }, { option_indices: [0, 1] }, null]);
    const open = prompt(["Manzana", "Pera"], 2, true);
    expect([answerFromText(open, "1 2"), answerFromText(open, "Kiwi")]).toEqual([{ option_indices: [0, 1] }, { custom_text: "Kiwi" }]);
  });
});

describe("pressOrigin and focusFollowsAnswer", () => {
  it("classifies pointer, touch/pen-over-mouse, keyboard, and unknown press origins", () => {
    for (const p of ["mouse", "touch", "pen"] as const) {
      expect([pressOrigin({ pointerType: p, detail: 1, keyed: false }), pressOrigin({ pointerType: p, detail: 1, keyed: true }), pressOrigin({ downType: p, detail: 1, keyed: false })])
        .toEqual([p, p, p]);
    }
    for (const [input, expected] of [
      [{ downType: "touch", pointerType: "mouse", detail: 1, keyed: false }, "touch"],
      [{ downType: "pen", pointerType: "mouse", detail: 1, keyed: false }, "pen"],
      [{ downType: "mouse", pointerType: "touch", detail: 1, keyed: false }, "touch"],
      [{ downType: "mouse", pointerType: "mouse", detail: 1, keyed: false }, "mouse"],
      [{ pointerType: "", detail: 0, keyed: true }, "keyboard"],
      [{ detail: 0, keyed: true }, "keyboard"],
      [{ pointerType: "", detail: 0, keyed: false }, "unknown"],
      [{ detail: 0, keyed: false }, "unknown"],
      [{ detail: 1, keyed: false }, "unknown"],
      [{ pointerType: "", detail: 1, keyed: true }, "unknown"],
      [{ keyed: true }, "unknown"],
      [undefined, "keyboard"],
    ] as const) expect(pressOrigin(input)).toBe(expected);
  });

  it("follows focus according to card/page state, press origin and pointer coarseness", () => {
    const still = { fromCard: true, origin: "mouse" as PressOrigin, coarse: false, cardMounted: true, inCard: false, onPage: true };
    for (const [patch, expected] of [
      [{}, true], [{ inCard: true, onPage: false }, true], [{ onPage: false }, false],
      [{ origin: "keyboard", coarse: true, onPage: false }, false],
      [{ cardMounted: false }, false], [{ fromCard: false }, false],
      [{ origin: "keyboard", coarse: true, cardMounted: false }, false], [{ origin: "keyboard", coarse: true, fromCard: false }, false],
    ] as const) expect(focusFollowsAnswer({ ...still, ...patch })).toBe(expected);

    for (const [origin, fine, coarse] of [
      ["keyboard", true, true], ["mouse", true, true], ["touch", false, false], ["pen", false, false], ["unknown", true, false],
    ] as const) {
      expect([focusFollowsAnswer({ ...still, origin, coarse: false }), focusFollowsAnswer({ ...still, origin, coarse: true })]).toEqual([fine, coarse]);
    }
  });
});
