import { describe, expect, it } from "bun:test";
import { PANE_SUMMARY_TEXT_MAX, summaryOf } from "./pane-summary.ts";
import type { ConversationPart, ConversationTurn } from "./protocol.ts";

const TS = "2026-11-12T10:00:00Z";
const user = (text: string, ts = TS): ConversationTurn => ({ role: "user", ts, parts: [{ kind: "text", text }] });
const assistant = (parts: ConversationPart[], ts = TS, end_ts?: string): ConversationTurn => ({ role: "assistant", ts, ...(end_ts ? { end_ts } : {}), parts });
const words = (text: string) => summaryOf([assistant([{ kind: "text", text }])])!.text;
const tool: ConversationPart = { kind: "tool", name: "Bash", summary: "ls", input: "{}", output: "" };

describe("summaryOf", () => {
  it("picks the final answer after the tool parts, timed by the turn's end", () => {
    expect(summaryOf([
      user("Fix the build"),
      assistant([{ kind: "text", text: "Looking", phase: "commentary" }, tool, { kind: "text", text: "Fixed  it\n now.", phase: "final_answer" }, tool, { kind: "text", text: "One more note", phase: "commentary" }], "2026-11-12T10:00:05Z", "2026-11-12T10:03:00Z"),
    ])).toEqual({ role: "assistant", text: "Fixed it now.", at: "2026-11-12T10:03:00Z", asked_at: TS });
  });

  it("gives the user's words when the newest turn is theirs and nobody answered", () => {
    expect(summaryOf([
      user("first", "2026-11-12T09:00:00Z"), assistant([{ kind: "text", text: "done" }], "2026-11-12T09:01:00Z"),
      { role: "user", ts: TS, parts: [{ kind: "text", text: "  and now this  " }, { kind: "text", text: "pasted context" }] },
      assistant([{ kind: "thinking", text: "hmm" }, tool], "2026-11-12T10:00:02Z"),
    ])).toEqual({ role: "user", text: "and now this", at: TS, asked_at: TS });
  });

  it("is null when only tool and thinking parts were said", () => {
    expect([summaryOf([assistant([{ kind: "thinking", text: "plan" }, tool, { kind: "text", text: "   " }])]), summaryOf([])]).toEqual([null, null]);
  });

  it("cuts a long text to the limit without splitting a surrogate pair or grapheme", () => {
    const text = `${"a".repeat(PANE_SUMMARY_TEXT_MAX - 1)}😀${"b".repeat(400 - PANE_SUMMARY_TEXT_MAX - 1)}`;
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}", flag = "\u{1F1F0}\u{1F1F7}", marked = "e\u0301\u0323";
    expect([
      text.length, words(text), words("c".repeat(400)).length, words("a".repeat(PANE_SUMMARY_TEXT_MAX)).length,
      words(`${"a".repeat(PANE_SUMMARY_TEXT_MAX - 5)}${family}b`),
      words(`${"a".repeat(PANE_SUMMARY_TEXT_MAX - 11)}${family}b`),
      words(`${"a".repeat(PANE_SUMMARY_TEXT_MAX - 3)}${flag}b`),
      words(`${"a".repeat(PANE_SUMMARY_TEXT_MAX - 2)}${marked}b`),
    ]).toEqual([
      400, "a".repeat(279), 280, PANE_SUMMARY_TEXT_MAX,
      "a".repeat(PANE_SUMMARY_TEXT_MAX - 5), `${"a".repeat(PANE_SUMMARY_TEXT_MAX - 11)}${family}`,
      "a".repeat(PANE_SUMMARY_TEXT_MAX - 3), "a".repeat(PANE_SUMMARY_TEXT_MAX - 2),
    ]);
  });

  it("loads and cuts by code points where the runtime has no Intl.Segmenter, never inside a surrogate pair", async () => {
    const segmenter = Object.getOwnPropertyDescriptor(Intl, "Segmenter");
    Reflect.deleteProperty(Intl, "Segmenter");
    try {
      const copy = "./pane-summary.ts?without-segmenter";
      const bare = await import(copy) as typeof import("./pane-summary.ts");
      expect([
        bare.summaryOf([assistant([{ kind: "text", text: `${"a".repeat(PANE_SUMMARY_TEXT_MAX - 1)}\u{1F600}b` }])])!.text,
        bare.summaryOf([assistant([{ kind: "text", text: "c".repeat(400) }])])!.text.length,
      ]).toEqual(["a".repeat(PANE_SUMMARY_TEXT_MAX - 1), PANE_SUMMARY_TEXT_MAX]);
    } finally { if (segmenter) Object.defineProperty(Intl, "Segmenter", segmenter); }
    expect(typeof Intl.Segmenter).toBe("function");
  });

  it.each([
    ["leaves code-like brackets as written", "Then handlers[0](event) runs.", "Then handlers[0](event) runs."],
    ["unwraps valid links", "Read [docs](https://example.com/a) and [here](./README.md), see [top](#top).", "Read docs and here, see top."],
    ["leaves over-long link labels as written", `[${"x".repeat(201)}](https://example.com/a)`, `[${"x".repeat(201)}](https://example.com/a)`],
    ["unwraps exact-bound link labels", `[${"x".repeat(200)}](https://example.com/a)`, "x".repeat(200)],
    ["unwraps inline links with titles", 'See [the run](https://example.com/run) and [docs](https://example.com/d "Docs").', "See the run and docs."],
    ["unwraps links before cutting", `${"a".repeat(PANE_SUMMARY_TEXT_MAX - 10)} [the run](https://example.com/${"x".repeat(400)})`, `${"a".repeat(PANE_SUMMARY_TEXT_MAX - 10)} the run`],
    ["keeps inline code span", "```npm test```", "```npm test```"],
    ["keeps inline code span across lines", "Run\n```npm test```\nnow", "Run ```npm test``` now"],
    ["drops Markdown headings and bullets", "## 2.0\n### Added\n- --retries retries a failed upload (#48)\n- Flags can live in cli-tools.toml", "2.0 Added --retries retries a failed upload (#48) Flags can live in cli-tools.toml"],
    ["drops backtick fences", "Run this:\n```bash\nbun test\n```\nDone.", "Run this: bun test Done."],
    ["drops tilde fences", "Run this:\n~~~\nbun test\n~~~\nDone.", "Run this: bun test Done."],
    ["drops fenced language info", "See:\n```js title=x\nlet a = 1;\n```", "See: let a = 1;"],
    ["drops list numbers, quotes and bullet stars", "1. Read the file\n2) Edit it\n> quoted\n* star + plus", "Read the file Edit it quoted star + plus"],
    ["keeps inline marks", "a - b, issue #48, `code` and **bold**", "a - b, issue #48, `code` and **bold**"],
  ] as const)("cleans text: %s", (_name, input, expected) => expect(words(input)).toBe(expected));

  it("times asked_at by the newest user turn, past runtime-injected turns, or null when none", () => {
    const runtime = (parts: ConversationPart[], ts: string): ConversationTurn => ({ role: "user", ts, parts });
    const turns = [
      user("Fix the build"), assistant([{ kind: "text", text: "On it" }], "2026-11-12T10:00:05Z"),
      runtime([{ kind: "compact", text: "Earlier: the build" }], "2026-11-12T10:20:00Z"),
      runtime([{ kind: "notice", text: "model unavailable", source: "informational" }], "2026-11-12T10:21:00Z"),
      runtime([{ kind: "task_result", tasks: [] }], "2026-11-12T10:22:00Z"),
      runtime([{ kind: "goal_wait", due_at: "2026-11-12T10:30:00Z", waiting_on: { tasks: 1, monitors: 0, terminals: 0, dags: 0, cells: 0 } }], "2026-11-12T10:23:00Z"),
      assistant([{ kind: "text", text: "Still on it" }], "2026-11-12T10:24:00Z"),
    ];
    expect([
      summaryOf([user("a", "2026-11-12T08:00:00Z"), user("b", "2026-11-12T09:00:00Z"), assistant([{ kind: "text", text: "ok" }], "2026-11-12T09:00:01Z")])!.asked_at,
      summaryOf([assistant([{ kind: "text", text: "hi" }], "2026-11-12T09:00:01Z")])!.asked_at,
      summaryOf(turns)!.asked_at, summaryOf(turns.slice(2))!.asked_at,
    ]).toEqual(["2026-11-12T09:00:00Z", null, TS, null]);
  });

  it("marks words from a failed request and skips turns that clean to nothing", () => {
    const fences = "```\n```ts\n```";
    expect([
      summaryOf([assistant([{ kind: "text", text: "Error: rate limited", failed: true }])]),
      summaryOf([assistant([{ kind: "text", text: fences }])]),
      summaryOf([assistant([{ kind: "text", text: "Earlier words" }], "2026-11-12T09:00:00Z"), assistant([{ kind: "text", text: fences, phase: "final_answer" }])]),
    ]).toEqual([
      { role: "assistant", text: "Error: rate limited", at: TS, asked_at: null, failed: true },
      null,
      { role: "assistant", text: "Earlier words", at: "2026-11-12T09:00:00Z", asked_at: null },
    ]);
  });
});
