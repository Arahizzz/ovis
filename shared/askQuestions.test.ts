import { describe, expect, test } from "bun:test";
import { askedQuestions } from "./askQuestions.ts";

const opt = (label: string, description: string | null = null, preview: string | null = null) => ({ label, description, preview });
const q = (question: string, options: ReturnType<typeof opt>[] = [], extra: { header?: string | null; multi?: boolean; recommended?: number | null } = {}) =>
  ({ header: null, question, multi: false, recommended: null, options, ...extra });

describe("a past question tool call", () => {
  test("reads omp's ask, with its recommended option by index", () => {
    expect(askedQuestions("ask", {
      i: "Picking the install path",
      questions: [{ id: "path", header: "Install path", question: "Which one should stay?", recommended: 1, options: [{ label: "Homebrew only", description: "Drop the curl script section" }, { label: "Both", description: "Keep both" }] }],
    })).toEqual([q("Which one should stay?", [opt("Homebrew only", "Drop the curl script section"), opt("Both", "Keep both")], { header: "Install path", recommended: 1 })]);
  });

  test("reads OmO's and Claude's multiSelect, a preview, and a question without options", () => {
    for (const tool of ["ask_user_question", "request_user_input", "AskUserQuestion"]) {
      expect(askedQuestions(tool, { questions: [
        { header: "Symptoms", question: "What goes wrong?", multiSelect: true, options: [{ label: "Layout", preview: "┌─┐" }, { label: "Answer", description: "" }] },
        { header: "Notes", question: "Anything else?" },
      ] })).toEqual([
        q("What goes wrong?", [opt("Layout", null, "┌─┐"), opt("Answer")], { header: "Symptoms", multi: true }),
        q("Anything else?", [], { header: "Notes" }),
      ]);
    }
  });

  test("shows Copilot's recorded question and choices without offering an unverified answer path", () => {
    expect([
      askedQuestions("ask_user", { question: "Proceed?", choices: ["Yes", "No"], allowFreeform: true }),
      askedQuestions("ask_user", { question: "What next?" })?.[0]?.options,
    ]).toEqual([[q("Proceed?", [opt("Yes"), opt("No")])], []]);
    for (const bad of [{ question: "" }, { question: "Proceed?", choices: [0] }, { question: "Proceed?", choices: [""] }]) expect(askedQuestions("ask_user", bad)).toBeNull();
  });

  test("reads agy's ask_question string options, (Recommended) prefix, and is_multi_select", () => {
    expect(askedQuestions("ask_question", { questions: [
      { question: "Which test runner?", options: ["(Recommended) Bun test", "Vitest"] },
      { question: "Which targets?", is_multi_select: true, options: ["Desktop", "Mobile"] },
    ] })).toEqual([
      q("Which test runner?", [opt("Bun test"), opt("Vitest")], { recommended: 0 }),
      q("Which targets?", [opt("Desktop"), opt("Mobile")], { multi: true }),
    ]);
    for (const bad of [{ questions: [{ question: "Q?", options: [""] }] }, { questions: [{ question: "Q?", options: ["(Recommended)   "] }] }]) expect(askedQuestions("ask_question", bad)).toBeNull();
  });

  test("ignores invalid recommendations and leaves unknown tools/shapes as null", () => {
    for (const recommended of [2, -1, 0.5, "0"]) expect(askedQuestions("ask", { questions: [{ question: "Q?", recommended, options: [{ label: "A" }, { label: "B" }] }] })?.[0]?.recommended).toBeNull();
    expect(askedQuestions("Bash", { questions: [{ question: "Q?" }] })).toBeNull();
    for (const args of [null, "text", {}, { questions: [] }, { questions: "Q?" }, { questions: [null] }, { questions: [{ question: "" }] },
      { questions: [{ question: "Q?", header: 3 }] }, { questions: [{ question: "Q?", options: "A" }] },
      { questions: [{ question: "Q?", options: [{ label: "" }] }] }, { questions: [{ question: "Q?", options: [{ label: "A", description: 1 }] }] },
      { questions: [{ question: "Q?" }, { header: "no question" }] }]) expect(askedQuestions("ask", args)).toBeNull();
  });
});
