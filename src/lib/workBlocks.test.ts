import { describe, expect, it } from "bun:test";
import type { ConversationPart, ConversationTurn } from "../../shared/protocol.ts";
import {
  foldedRequestsMatch, formatWorkDuration, isLiveWorkTurn, isWaitingWorkTurn, runNames,
  splitTurn, todoGroups, turnSegments, visibleWorkParts, workBlockStartsOpen, workFailed,
  workStartsOpen, workSummary, type ToolPart,
} from "./workBlocks.ts";

const tool = (name: string, summary = name): Extract<ConversationPart, { kind: "tool" }> => ({ kind: "tool", name, summary, input: "{}", output: "" });
const text = (value: string): Extract<ConversationPart, { kind: "text" }> => ({ kind: "text", text: value });
const thinking = (value: string): Extract<ConversationPart, { kind: "thinking" }> => ({ kind: "thinking", text: value });
const commentary = (value: string) => ({ ...text(value), phase: "commentary" as const });
const final = (value: string) => ({ ...text(value), phase: "final_answer" as const });

describe("splitTurn, turnSegments and runNames", () => {
  it("splits work and answer across narration, whitespace, unphased prose, final_answer and multi-step answers", () => {
    const narration = commentary("looking…");
    expect(splitTurn([thinking("hm"), tool("read"), narration, tool("edit"), text("done"), text("really")]))
      .toEqual({ work: [thinking("hm"), tool("read"), narration, tool("edit")], answer: [text("done"), text("really")] });
    expect(splitTurn([text("  \n"), text("hi")])).toEqual({ work: [], answer: [text("hi")] });
    expect(splitTurn([text("The substantive answer"), tool("bash")])).toEqual({ work: [tool("bash")], answer: [text("The substantive answer")] });
    const inv = commentary("Still investigating");
    expect(splitTurn([tool("exec_command"), inv]).answer).toEqual([]);
    expect(splitTurn([inv])).toEqual({ work: [inv], answer: [] });
    const done = final("Done");
    expect(splitTurn([tool("exec_command"), done, tool("cleanup")])).toEqual({ work: [tool("exec_command"), tool("cleanup")], answer: [done] });

    const answer = text("The report contains three sections.\n\n1. Summary.\n2. Details.\n3. Next steps.");
    const check = { ...tool("bash"), summary: "bun test report" }, closing = text("The report is ready.");
    const parts = [answer, check, closing];
    expect(splitTurn(parts)).toEqual({ work: [check], answer: [answer, closing] });
    expect([workStartsOpen(true, parts), workStartsOpen(false, parts)]).toEqual([true, false]);
  });

  it("segments turns in order and keeps stable runNames across updates and splits", () => {
    const parts = [thinking("hm"), text("I'll check."), tool("eval"), tool("eval"), text("  \n"), text("Found it."), tool("edit"), text("Done.")];
    expect(turnSegments(parts)).toEqual([
      { kind: "work", start: 0, parts: [thinking("hm")] }, { kind: "answer", start: 1, parts: [text("I'll check.")] },
      { kind: "work", start: 2, parts: [tool("eval"), tool("eval")] }, { kind: "answer", start: 5, parts: [text("Found it.")] },
      { kind: "work", start: 6, parts: [tool("edit")] }, { kind: "answer", start: 7, parts: [text("Done.")] },
    ]);
    const runs = (p: ConversationPart[]) => turnSegments(p).flatMap((s) => s.kind === "work" ? [s.start] : []);
    expect(runs([tool("A"), text(""), tool("B"), text("between"), tool("C")])).toEqual([0, 4]);
    expect(runs([tool("A"), text("arrived"), tool("B"), text("between"), tool("C")])).toEqual([0, 2, 4]);
    const narration = commentary("looking\u2026");
    expect(turnSegments([tool("read"), narration, tool("edit"), text("done")])).toEqual([
      { kind: "work", start: 0, parts: [tool("read"), narration, tool("edit")] }, { kind: "answer", start: 3, parts: [text("done")] },
    ]);
    expect(turnSegments([])).toEqual([]);

    const draw = (p: ConversationPart[], prev: ReadonlyMap<number, string>) => {
      const work = turnSegments(p).flatMap((s) => s.kind === "work" ? [s] : []);
      const names = runNames(work, new Map(p.map((part, i) => [part, i])), prev);
      return { names, next: new Map(work.flatMap((r, i) => r.parts.map((part) => [p.indexOf(part), names[i]!] as const))) };
    };
    const first = draw([text("Checking."), tool("ls")], new Map());
    expect(first.names).toEqual(["work:1"]);
    expect(draw([commentary("Checking."), tool("ls")], first.next).names).toEqual(["work:1"]);
    const shown = draw([tool("A"), text(""), tool("B"), text("between"), tool("C")], new Map());
    expect(shown.names).toEqual(["work:0", "work:4"]);
    expect(draw([tool("A"), text("arrived"), tool("B"), text("between"), tool("C")], shown.next).names).toEqual(["work:0", "work:2", "work:4"]);
    expect(draw([tool("new"), text("between"), tool("A")], new Map([[2, "work:0"]])).names).toEqual(["work:0+", "work:0"]);
  });
});

describe("foldedRequestsMatch", () => {
  const failed = (value: string): Extract<ConversationPart, { kind: "text" }> => ({ kind: "text", text: `Error: ${value}`, failed: true });
  const turn: ConversationTurn = { role: "assistant", ts: "2026-11-06T01:00:00Z", parts: [
    text("Retrying the request."), failed("401 unauthorized"), failed("Connection error."), tool("bash"), failed("Overloaded"), text("Done: the token was renewed."),
  ] };

  it("matches folded failed requests and ignores matches outside failed rows or user turns", () => {
    for (const [q, expected] of [
      ["unauthorized", 1], ["connection error", 1], ["Error: 401", 1], ["overloaded", 4],
      ["token was renewed", null], ["Retrying", null], ["nowhere", null],
    ] as const) expect(foldedRequestsMatch(turn, q)).toBe(expected);
    expect(foldedRequestsMatch({ ...turn, parts: [text("An unauthorized call."), failed("401 unauthorized")] }, "unauthorized")).toBeNull();
    expect(foldedRequestsMatch({ role: "user", ts: null, parts: [failed("401 unauthorized")] }, "unauthorized")).toBeNull();
  });
});

describe("workStartsOpen, workBlockStartsOpen, live/waiting turns and summaries", () => {
  it("computes workStartsOpen and workBlockStartsOpen across live, settled, commentary and collapseWork", () => {
    const endsInWords = [tool("exec_command"), commentary("Still investigating")];
    for (const [live, parts, expected] of [
      [true, [tool("read"), text("done")], true], [true, [tool("bash")], true],
      [false, [thinking("hm"), tool("read"), text("looking…"), tool("edit"), text("done")], false],
      [false, [commentary("Checking."), tool("exec_command"), final("All good.")], false],
      [false, [commentary("Checking."), tool("exec_command"), final("Done"), tool("cleanup")], false],
      [false, [text("The answer"), tool("bash")], false],
      [false, [tool("read"), text("Here is the full answer."), tool("TodoWrite")], false],
      [false, endsInWords, true], [false, [commentary("Checking the second request.")], true],
      [false, [...endsInWords, thinking("hm")], true],
      [false, [tool("exec_command"), final("Done."), commentary("Resumed: still looking")], true],
      [false, [tool("exec_command"), final("Done."), commentary("Resumed"), tool("exec_command")], true],
      [false, [], false], [false, [thinking("hm")], false], [false, [tool("bash"), text("  ")], false],
    ] as const) expect(workStartsOpen(live, [...parts])).toBe(expected);

    const running = { live: true, waiting: false, last: true }, settled = { live: false, waiting: false, last: true };
    for (const [state, parts, collapse, expected] of [
      [running, [tool("bash")], false, true], [{ ...running, waiting: true }, [tool("bash")], false, true],
      [settled, [tool("read"), text("done")], false, false], [settled, endsInWords, false, true],
      [{ ...settled, last: false }, endsInWords, false, false], [{ ...running, live: false, last: false }, [tool("bash")], false, false],
      [running, [tool("bash")], true, false], [settled, endsInWords, true, false], [settled, [tool("read"), text("done")], true, false],
      [{ ...running, waiting: true }, [tool("bash")], true, true],
    ] as const) expect(workBlockStartsOpen(state, [...parts], collapse)).toBe(expected);
  });

  it("summarizes work counts, durations, failures, visibleWorkParts, isLiveWorkTurn and isWaitingWorkTurn", () => {
    expect(workSummary([tool("Edit"), tool("Write"), tool("read"), tool("Bash"), tool("WebFetch")])).toBe("2 edits · 1 file read · 1 command · 1 other tool");
    expect(workSummary([thinking("x"), text("y")])).toBe("");
    expect(workSummary([tool("TodoWrite"), tool("todowrite"), tool("Edit"), tool("update_plan"), tool("todo_write"), tool("Read")])).toBe("1 edit · 1 file read");

    expect([
      formatWorkDuration("2026-01-01T00:00:00Z", "2026-01-01T00:00:07.4Z"),
      formatWorkDuration("2026-01-01T00:00:00Z", "2026-01-01T00:01:12Z"),
      formatWorkDuration("2026-01-01T00:00:10Z", "2026-01-01T00:00:00Z"),
      formatWorkDuration(null, "2026-01-01T00:00:00Z"),
    ]).toEqual(["7s", "1m 12s", null, null]);

    const failedTool: ConversationPart = { kind: "tool", name: "Bash", summary: "", input: "", output: "", error: true };
    expect([workSummary([tool("Edit"), failedTool, failedTool]), workFailed([tool("Edit"), failedTool, failedTool]), workFailed([tool("Edit"), thinking("x"), text("y")])])
      .toEqual(["1 edit · 2 commands", 2, 0]);
    expect([workSummary([{ ...failedTool, name: "TodoWrite" }]), workFailed([{ ...failedTool, name: "TodoWrite" }])]).toEqual(["", 1]);

    const skill: ConversationPart = { kind: "skill", skill: { name: "review", evidence: "invocation", status: "loaded" } };
    expect([visibleWorkParts([skill, thinking("hm")], false), visibleWorkParts([skill, thinking("hm")], true), visibleWorkParts([tool("read")], false)])
      .toEqual([[], [thinking("hm")], [tool("read")]]);

    const turn = { role: "assistant" as const, ts: null, parts: [], end_ts: "2026-09-28T00:00:00Z" };
    expect([
      isLiveWorkTurn(turn, true, "blocked"), isLiveWorkTurn({ ...turn, end_ts: undefined }, true, "blocked"),
      isLiveWorkTurn(turn, true, "working"), isLiveWorkTurn(turn, false, "blocked"),
      isLiveWorkTurn(turn, true, "idle"), isLiveWorkTurn({ ...turn, role: "user" }, true, "blocked"),
    ]).toEqual([true, true, true, false, false, false]);

    const answered = { role: "assistant" as const, ts: null, parts: [tool("Glob"), final("The subagent is still running.")] };
    expect([isLiveWorkTurn(answered, true, "working"), isLiveWorkTurn({ ...answered, parts: [answered.parts[0]!, text("Let me look.")] }, true, "working")]).toEqual([false, true]);

    const finished = { role: "assistant" as const, ts: "2026-09-29T00:00:00Z", parts: [], end_ts: "2026-09-29T00:00:06Z" };
    const untimed = { ...finished, ts: null };
    expect([
      isLiveWorkTurn(finished, true, "working", finished), isLiveWorkTurn(finished, true, "blocked", finished),
      isLiveWorkTurn(untimed, true, "working", untimed), isLiveWorkTurn({ ...finished, end_ts: undefined }, true, "working", finished),
      isLiveWorkTurn({ ...untimed }, true, "working", untimed), isLiveWorkTurn(finished, true, "working", null), isLiveWorkTurn(finished, true, "working"),
      isWaitingWorkTurn(true, "blocked"), isWaitingWorkTurn(true, "working"), isWaitingWorkTurn(false, "blocked"), isWaitingWorkTurn(true, undefined),
    ]).toEqual([false, false, false, true, true, true, true, true, false, false, false]);
  });
});

describe("todoGroups", () => {
  type State = ToolPart["state"];
  const write = (id: string | undefined, state: State, todos: unknown = [{ content: "Read", status: "completed" }, { content: "Fix", status: "in_progress" }], output = ""): ToolPart =>
    ({ kind: "tool", name: "TodoWrite", summary: "TodoWrite", input: typeof todos === "string" ? todos : JSON.stringify({ todos }), output,
      ...(id === undefined ? {} : { call_id: id }), ...(state === undefined ? {} : { state }), ...(state === "error" ? { error: true } : {}) });
  const plan = (id: string | undefined, state: State, steps: string[]): ToolPart =>
    ({ kind: "tool", name: "update_plan", summary: "update_plan", input: JSON.stringify({ plan: steps.map((step) => ({ step, status: "completed" })) }), output: "Plan updated",
      ...(id === undefined ? {} : { call_id: id }), ...(state === undefined ? {} : { state }) });
  const only = (parts: ConversationPart[], row = "row") => {
    const groups = [...todoGroups(parts, row).values()];
    expect(groups).toHaveLength(1);
    return groups[0]!;
  };

  it("folds only contiguous todo runs, breaks on non-todo parts, and assigns stable ids", () => {
    const a = write("a", "ok"), b = write("b", "ok"), c = write("c", "ok"), d = write("d", "ok");
    const groups = todoGroups([a, b, tool("Bash"), c, text("next"), d], "row");
    expect([...groups.keys()]).toEqual([a]);
    expect(groups.get(a)!.attempts.map((x) => x.part)).toEqual([a, b]);
    expect(todoGroups([write("solo", "ok")], "row").size).toBe(0);

    const skill: ConversationPart = { kind: "skill", skill: { name: "x", evidence: "invocation", status: "loaded" } };
    for (const between of [text("Now the second half."), thinking("private"), skill]) {
      expect(todoGroups([write("a", "ok"), between, write("b", "ok")], "row").size).toBe(0);
    }

    const first = only([write("a", "pending"), write("b", "pending")]).id;
    expect(only([write("a", "ok"), write("b", "error"), write("c", "pending")]).id).toBe(first);
    expect(only([write("a", "ok"), write("b", "ok")]).id).toBe(first);
    expect(only([write("a", "ok"), write("b", "ok")], "other row").id).not.toBe(first);

    const unnamedId = only([text("intro"), write(undefined, undefined), write(undefined, undefined)]).id;
    expect(unnamedId).toBe(JSON.stringify(["row", "#1"]));
    expect(only([text("intro"), write(undefined, undefined), write(undefined, undefined), write(undefined, undefined)]).id).toBe(unnamedId);
    expect(only([write("a", "ok"), write("b", "ok")]).attempts.map((x) => x.part.call_id)).toEqual(["a", "b"]);
  });

  it("selects the latest valid snapshot across ok, pending, error, malformed and omitted-state runs", () => {
    const ok = write("a", "ok", [{ content: "Read", status: "completed" }]);
    const g1 = only([ok, write("b", "pending"), write("c", "error")]);
    expect([g1.current?.part, g1.current?.state, g1.current?.items, g1.pending, g1.failed, g1.attempts.map((x) => x.state)])
      .toEqual([ok, "ok", [{ label: "Read", phase: null, status: "completed" }], 1, 1, ["ok", "pending", "error"]]);

    const g2 = only([write("a", "ok"), write("b", "ok", "{not json")]);
    expect([g2.current?.part.call_id, g2.current?.items]).toEqual(["b", null]);

    const codex = plan("call_2", undefined, ["Ship"]);
    const g3 = only([write("toolu_1", "ok"), codex]);
    expect([g3.current?.part, g3.current?.state, g3.current?.items]).toEqual([codex, "unknown", [{ label: "Ship", phase: null, status: "completed" }]]);

    const g4 = only([write(undefined, undefined, [{ content: "Old", status: "pending" }]), write(undefined, undefined, [{ content: "New", status: "pending" }])]);
    expect([g4.current?.state, g4.current?.items?.map((i) => i.label), g4.attempts.some((x) => x.state === "ok")]).toEqual(["unknown", ["New"], false]);

    const earlier = write(undefined, undefined, [{ content: "Kept", status: "pending" }]);
    const g5 = only([earlier, { ...write(undefined, undefined, "{not json"), error: true }]);
    expect([g5.current?.part, g5.failed]).toEqual([earlier, 1]);

    const g6 = only([write("a", "pending"), write("b", "error")]);
    expect([g6.current, g6.pending, g6.failed]).toEqual([null, 1, 1]);

    for (const output of ["", "Error: the update failed", "Todos have been modified successfully"]) {
      const g = only([write("a", "pending", undefined, output), write(undefined, undefined, undefined, output)]);
      expect([g.attempts.map((x) => x.state), g.failed]).toEqual([["pending", "unknown"], 0]);
    }
  });
});
