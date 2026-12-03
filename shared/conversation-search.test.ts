import { describe, expect, it } from "bun:test";
import type { ConversationPart, ConversationTurn } from "./protocol.ts";
import { createCodexTranscriptParser } from "../server/codex.ts";
import { parseHermesRows, type HermesMessageRow } from "../server/hermes.ts";
import { conversationTurnAnchor, matchSnippet, pickAhead, pickedTurn, pickSettled, searchableText, searchedTurnChanged, searchPattern, searchTurns } from "./conversation-search.ts";

const user = (text: string, ts: string | null = "2026-10-01T00:00:00Z"): ConversationTurn => ({ role: "user", ts, parts: [{ kind: "text", text }] });
const answer = (text: string, ts: string | null = "2026-10-01T00:00:01Z"): ConversationTurn => ({ role: "assistant", ts, parts: [{ kind: "text", text }] });
const asst = (parts: ConversationPart[], ts: string | null = "2026-10-01T00:00:01Z"): ConversationTurn => ({ role: "assistant", ts, parts });
const tooled = (output: string, text: string, name = "exec", summary = name, input = ""): ConversationTurn =>
  asst([{ kind: "tool", name, summary, input, output }, { kind: "text", text }]);
const search = (turns: readonly ConversationTurn[], q: string) => searchTurns(turns, searchPattern(q)!);
const first = (turns: readonly ConversationTurn[], q: string) => search(turns, q)[0]!;
const codex = (...entries: [sec: number, payload: Record<string, unknown>, type?: string][]) =>
  entries.map(([s, payload, type = "event_msg"]) => `${JSON.stringify({ timestamp: `2026-10-01T00:00:0${s}Z`, type, payload })}\n`).join("");
const hRow = (id: number, fields: Partial<HermesMessageRow>): HermesMessageRow =>
  ({ id, role: "assistant", content: null, tool_call_id: null, tool_calls: null, tool_name: null, reasoning: null, timestamp: 1_700_000_000 + id, ...fields });
const hRows = (...items: [number, "user" | "assistant", string, number?][]) =>
  items.map(([id, role, content, ts]) => hRow(id, { role, content, ...(ts ? { timestamp: ts } : {}) }));

describe("searchPattern and searchableText", () => {
  it("matches words in order across whitespace, ignores case, escapes literals, and rejects blank queries", () => {
    const p = searchPattern("  Deploy   script ")!;
    expect([p.test("the deploy\n\tSCRIPT failed"), p.test("the script deploy"), searchPattern("a.b (c)? [d] {e} | f\\g /h ^$*+")!.test("x a.b (c)? [d] {e} | f\\g /h ^$*+ y"), searchPattern("a.b")!.test("axb"), searchPattern("ÉCOLE")!.test("l'école"), searchPattern("   "), searchPattern("")]).toEqual([true, false, true, false, true, null, null]);
  });
  it("reads user words and agent answers without tools, thinking, commentary, or Markdown marks", () => {
    const md = "## Done\n\n- **`POST /payments`** replays the [stored](https://example.com/a) response.\n2. A `snake_case_name` stays.\n> quoted\n```ts\nconst a = 1;\n```";
    const plain = searchableText(answer(md, null));
    expect([
      searchableText(asst([{ kind: "thinking", text: "secret plan" }, { kind: "text", text: "Looking at the plan.", phase: "commentary" }, { kind: "tool", name: "Bash", summary: "plan", input: "cat plan", output: "plan output" }, { kind: "text", text: "The plan is done." }, { kind: "text", text: "Final word.", phase: "final_answer" }], null)),
      searchableText({ role: "user", ts: null, parts: [{ kind: "text", text: "one" }, { kind: "image", media_type: "image/png", ref: "r" }, { kind: "text", text: "two" }] }),
      plain, searchPattern("payments replays the stored")!.test(plain),
    ]).toEqual(["The plan is done.\n\nFinal word.", "one\n\ntwo", "Done\n\nPOST /payments replays the stored response.\nA snake_case_name stays.\nquoted\n\nconst a = 1;\n", true]);
  });
  it("reads a link as its label wherever the pattern it replaced did", () => {
    const was = (t: string) => t.replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, "$1");
    const marks = ["[", "]", "(", ")", "!", "\n", "a"], differ: string[] = [];
    const check = (t: string) => { if (searchableText(user(t)) !== was(t)) differ.push(t); };
    const every = (t: string) => { check(t); if (t.length < 6) for (const m of marks) every(t + m); };
    every("");
    let seed = 1;
    const next = (b: number) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 16) % b; };
    for (let i = 0; i < 20_000; i++) check(Array.from({ length: 8 + next(33) }, () => marks[next(marks.length)]).join(""));
    expect([differ, searchableText(user("see ![a [b](c) and [d](e)(f) [g]\n(h) [i](j\n) ![](k)![l](m)"))]).toEqual([[], "see a [b and d(f) [g]\n(h) [i](j\n) l"]);
  });
  it("reads a long line of brackets that never close in one pass", () => {
    for (const line of ["[".repeat(200_000), `${"[".repeat(200_000)}]`, "![".repeat(100_000), "[a](".repeat(50_000)]) {
      expect([searchableText(user(line)) === line, search([user(`needle ${line}`)], "needle").length]).toEqual([true, 1]);
    }
  }, 5_000);
});

describe("matchSnippet and searchTurns", () => {
  it("keeps surrounding words with ellipses, respects surrogate pairs, and lists matching turns newest first", () => {
    const snippet = matchSnippet(`${"lead ".repeat(40)}the needle\n\nin  the ${"tail ".repeat(60)}`, searchPattern("needle")!)!;
    expect([snippet.match, snippet.before.startsWith("…"), snippet.before.endsWith("the "), snippet.after.startsWith(" in the tail"), snippet.after.endsWith("…")]).toEqual(["needle", true, true, true, true]);
    expect(snippet.before.length).toBeLessThanOrEqual(33); expect(snippet.after.length).toBeLessThanOrEqual(161);
    expect(snippet.before).toMatch(/^…(?:lead )+the $/); expect(snippet.after).toMatch(/^ in the (?:tail )*tail…$/);
    expect([matchSnippet("needle", searchPattern("needle")!), matchSnippet("hay", searchPattern("needle")!)]).toEqual([{ before: "", match: "needle", after: "" }, null]);
    const emoji = "😀".repeat(100);
    for (const t of [`${emoji}needle${emoji}`, `${emoji}a needle${emoji}`, `${emoji}${" ".repeat(200)}a needle ${" ".repeat(400)}${emoji}`]) {
      const s = matchSnippet(t, searchPattern("needle")!)!;
      for (const side of [s.before, s.after]) expect(side.replaceAll("…", "")).toMatch(/^(?:😀| |a)*$/u);
    }
    const turns = [user("fix the build"), answer("The build is fixed. The build passes."), user("thanks")];
    expect(search(turns, "build")).toEqual([
      { turn: conversationTurnAnchor(turns[1]!), role: "assistant", ts: "2026-10-01T00:00:01Z", text_digest: expect.any(String), before: "The ", match: "build", after: " is fixed. The build passes." },
      { turn: "user|2026-10-01T00:00:00Z|text|fix the build", role: "user", ts: "2026-10-01T00:00:00Z", text_digest: expect.any(String), before: "fix the ", match: "build", after: "" },
    ]);
  });
});

describe("searchedTurnChanged", () => {
  const startAsk: [number, Record<string, unknown>][] = [[0, { type: "task_started", turn_id: "t1" }], [0, { type: "user_message", message: "check the deploy" }]];
  const found = (turns: readonly ConversationTurn[], q: string) => search(turns, q).find((m) => m.role === "assistant")!;
  it("finds a tool-first answer whose output arrived after it was searched, which no longer has its name", () => {
    const parser = createCodexTranscriptParser();
    parser.write(codex(...startAsk, [1, { type: "function_call", name: "exec", arguments: "", call_id: "c1" }, "response_item"], [2, { type: "agent_message", message: "The deploy script is ready." }]));
    const match = found(parser.snapshot(), "deploy script");
    parser.write(codex([3, { type: "function_call_output", call_id: "c1", output: "deploy.sh" }, "response_item"]));
    const turns = parser.snapshot();
    expect([turns.some((t) => conversationTurnAnchor(t) === match.turn), turns.filter((t) => searchedTurnChanged(t, match))]).toEqual([false, [turns[1]!]]);
  });
  it("finds an answer that went on after it was searched, its first words grown", () => {
    const match = found([user("go"), answer("The deploy script")], "deploy script");
    const grown = answer("The deploy script is ready, and it ran on both hosts without a single error.");
    const linked = found([user("go"), answer("Result: [deploy")], "deploy"), linkAfter = found([user("go"), answer("deploy [docs")], "deploy");
    expect(conversationTurnAnchor(grown)).not.toBe(match.turn);
    expect([searchedTurnChanged(grown, match), linked.before, searchedTurnChanged(answer("Result: [deploy](https://example.com) is up."), linked), searchedTurnChanged(answer("deploy [docs](https://example.com) are ready"), linkAfter)])
      .toEqual([true, "Result: [", true, true]);
  });
  it("tells apart two answers of one time that the user steered between, and takes none whose words before the match changed", () => {
    const parser = createCodexTranscriptParser();
    parser.write(codex(...startAsk, [1, { type: "agent_message", message: "First: the deploy script fails." }], [2, { type: "user_message", message: "try again" }], [3, { type: "agent_message", message: "Second: the deploy script passes." }]));
    const turns = parser.snapshot();
    const [second, firstMatch] = search(turns, "deploy script").filter((m) => m.role === "assistant");
    expect([
      turns[1]!.ts, turns.filter((t) => searchedTurnChanged(t, firstMatch!)), turns.filter((t) => searchedTurnChanged(t, second!)),
      searchedTurnChanged({ ...turns[1]!, parts: [{ kind: "text", text: "Now: the deploy script fails." }] }, firstMatch!),
      searchedTurnChanged({ ...turns[1]!, ts: "2026-10-01T00:00:09Z" }, firstMatch!),
      searchedTurnChanged({ ...turns[1]!, role: "user" }, firstMatch!),
    ]).toEqual([turns[3]!.ts, [turns[1]!], [turns[3]!], false, false, false]);
  });
});

describe("pickedTurn", () => {
  const match = first([answer("The deploy script")], "deploy script");
  it("opens the matching turn by name or growth, handles same-time prefixes, and rejects diverged turns", () => {
    const opening = first([answer("deploy script")], "deploy script"), long = `${"word ".repeat(20)}see [deploy`, cut = first([answer(long)], "deploy");
    const pairTurns = [answer("Deploy script fails."), user("again"), answer("Deploy script passes.")], [passes, fails] = search(pairTurns, "deploy script");
    const parser = createCodexTranscriptParser();
    parser.write(codex([0, { type: "task_started", turn_id: "t1" }], [0, { type: "user_message", message: "fix the build" }], [1, { type: "agent_message", message: "Done." }], [2, { type: "user_message", message: "also the lint" }], [3, { type: "agent_message", message: "Done. The lint passes too." }]));
    const codexTurns = parser.snapshot(), [later, earliest] = search(codexTurns, "done");
    const thrice = [answer("Done."), user("lint"), answer("Done. Lint passes."), user("tests"), answer("Done. Tests pass.")];
    const untimed = [user("fix it now", null), answer("ok"), user("fix it", null)], prompts = [user("run tests", null), answer("ok"), user("run tests now", null)];
    const dupes = [user("continue", null), answer("ok one"), user("continue", null), answer("ok two")];
    const pictured = (ref: string): ConversationTurn => ({ role: "user", ts: null, parts: [{ kind: "image", media_type: "image/png", ref }, { kind: "text", text: "what color is this" }] });
    const picTurns = [pictured("claude:u1:0"), answer("red"), pictured("claude:u2:0"), answer("blue")];
    const searched = first([tooled("ok", "deploy succeeded")], "deploy");
    expect([
      pickedTurn([user("go"), null, answer("The deploy script")], match),
      pickedTurn([user("go"), answer("The deploy script is ready."), user("thanks")], match),
      pickedTurn([user("go"), answer("Another deploy script")], match),
      pickedTurn([answer("deploy script"), user("again"), answer("Meanwhile deploy script fails")], opening),
      cut.before.startsWith("…"), pickedTurn([answer(`${long}](https://example.com) now`)], cut),
      pickedTurn(pairTurns, fails!), pickedTurn(pairTurns, passes!),
      pickedTurn([answer("Deploy script fails. Rerunning it."), user("again"), answer("Deploy script passes.")], fails!),
      pickedTurn(codexTurns, earliest!), pickedTurn(codexTurns, later!),
      pickedTurn(thrice, first([answer("Done.")], "done")), pickedTurn(untimed, first(untimed, "fix it")),
      pickedTurn(prompts, search(prompts, "run tests")[1]!),
      search(dupes, "continue").map((m) => pickedTurn(dupes, m)),
      search(picTurns, "color").map((m) => pickedTurn(picTurns, m)),
      conversationTurnAnchor(pictured("codex-inline")) === conversationTurnAnchor(pictured("codex-file")),
      pickedTurn([tooled("fail", "deploy failed")], searched),
      pickedTurn([tooled("ok, all of it", "deploy succeeded on both hosts")], searched),
      pickedTurn([answer("The deploy script is ready."), user("again"), answer("The deploy script")], match),
      pickedTurn([answer("The deploy script is ready."), user("again"), answer("The deploy script passes.")], match),
    ]).toEqual([2, 1, "none", 0, true, 0, 0, 2, 0, 1, 3, 0, 2, 0, [0, 0], [2, 0], true, "none", 0, "several", "several"]);
  });
  it("tells apart untimed or same-time turns sharing their opening by text digest or reports several", () => {
    const leadY = "y".repeat(90), older = user(`${leadY} the first way`, null), later = user(`${leadY} the second way`, null);
    expect(conversationTurnAnchor(older)).toBe(conversationTurnAnchor(later));
    const kimiTurns = [older, answer("ok"), later, answer("ok")], [laterM, olderM] = search(kimiTurns, "way");
    const marked = [user(`${leadY} **deploy**`, null), answer("ok"), user(`${leadY} deploy`, null)], { text_digest: _1, ...oldKimi } = laterM!;
    const lead = "x".repeat(90), apples = answer(`${lead} APPLES`), bananas = answer(`${lead} BANANAS`);
    expect(conversationTurnAnchor(apples)).toBe(conversationTurnAnchor(bananas));
    const picked = first([bananas], "bananas"), statusTool = (t: string) => tooled("clean", t, "exec_command", "git status", '{"cmd":"git status"}');
    const apple = first([statusTool("APPLE result")], "apple");
    const notedB: ConversationTurn = { ...bananas, parts: [{ kind: "text", text: `${lead} BANANAS`, phase: "commentary" }] };
    const link = first([answer(`${lead} deploy [docs`)], "deploy"), both = first([answer(`${lead} fruit`)], "fruit");
    const wayTurns = [answer(`${lead} first way`), user("again"), answer(`${lead} second way`)], [second, earliest] = search(wayTurns, "way");
    const noted = (last: "commentary" | undefined) => asst([{ kind: "text", text: lead }, { kind: "text", text: "needle progress", phase: "commentary" }, { kind: "text", text: "needle target", ...(last ? { phase: last } : {}) }]);
    const target = first([noted(undefined)], "needle"), pending = first([tooled("", "needle target")], "needle");
    const paired: ConversationTurn = { ...tooled("ok", "needle target"), parts: [tooled("ok", "").parts[0]!, { kind: "text", text: "needle target", phase: "commentary" }] };
    const spans = (note: boolean) => asst([{ kind: "text", text: lead }, { kind: "text", text: "needle", ...(note ? { phase: "commentary" as const } : {}) }, { kind: "text", text: "target" }]);
    const spanned = first([spans(false)], "needle target"), { text_digest: _2, ...oldWay } = second!;
    expect([
      pickedTurn(kimiTurns, olderM!), pickedTurn(kimiTurns, laterM!), pickSettled(kimiTurns.slice(2), olderM!), pickedTurn(kimiTurns.slice(2), olderM!), pickSettled(kimiTurns, olderM!),
      pickedTurn(marked, first(marked, "deploy")), pickedTurn(kimiTurns, oldKimi),
      pickedTurn([apples, user("again"), bananas], picked), pickedTurn([bananas], picked),
      pickedTurn([statusTool("APPLE result"), user("again"), statusTool("BANANA result")], apple),
      pickedTurn([notedB, user("again"), bananas], picked),
      pickedTurn([answer(`${lead} deploy [docs](https://example.com) are up.`), user("again"), answer(`${lead} deploy [docs`)], link),
      pickedTurn([answer(`${lead} fruit`), user("again"), answer(`${lead} fruit`)], both),
      pickedTurn(wayTurns, earliest!), pickedTurn(wayTurns, second!),
      pickedTurn([answer(`${lead} second way and more`), user("again"), answer(`${lead} second way`)], second!),
      pickedTurn([noted("commentary"), user("again"), noted(undefined)], target),
      pickedTurn([tooled("", "needle target"), user("a"), tooled("", "needle other"), user("b"), tooled("ok", "needle target")], pending),
      pickedTurn([paired, user("a"), tooled("", "needle other"), user("b"), tooled("", "needle target")], pending),
      pickedTurn([spans(true), user("again"), spans(false)], spanned), pickedTurn(wayTurns, oldWay),
    ]).toEqual([0, 2, false, "none", true, 2, 0, 2, 0, 0, "several", "several", "several", 0, 2, "several", "several", "several", "several", "several", "several"]);
  });
  it("opens a Hermes answer by its store row across page splits and out-of-order tool results", () => {
    const p = parseHermesRows;
    const rows = hRows([100, "user", "deploy it"], [101, "assistant", "Checking the deploy."], [102, "assistant", "The deploy script is ready."], [103, "user", "thanks"]);
    const shown = p(rows.slice(1)), m = first(p(rows.slice(2)), "deploy script");
    const growing = hRows([100, "user", "deploy it"], [101, "assistant", "The deploy script is ready."], [102, "assistant", "Running the deploy script now."]);
    const ahead = first(p(growing.slice(2)), "deploy script"), behind = p([growing[0]!, { ...growing[2]!, id: 101 }]);
    const retried = hRows([1, "user", "earlier"], [2, "assistant", "ok"], [3, "user", "retry", 1_700_000_003], [4, "assistant", "ok", 1_700_000_003], [5, "user", "retry", 1_700_000_003]);
    const unread = first(p(retried), "retry"), c0 = JSON.stringify([{ id: "c0", function: { name: "bash", arguments: "{}" } }]);
    const run = p([hRow(6, { tool_calls: c0 })]), whole = first(p(rows), "deploy script"), split = [...p(rows.slice(0, 2)), ...p(rows.slice(2))];
    const said = hRows([100, "assistant", "needle earlier"], [101, "assistant", "filler"], [102, "assistant", "more filler"], [103, "assistant", "needle target"]);
    const across = hRows([101, "assistant", "deploy"], [102, "assistant", "script"]);
    const prompt = first(p(rows), "deploy it"), joined = p(hRows([99, "assistant", "deploy it, you said"], [101, "assistant", "Checking."]));
    const c1 = JSON.stringify([{ id: "c1", function: { name: "bash", arguments: "{}" } }]);
    const called = first(p([hRow(9, { role: "user", content: "go" }), hRow(10, { content: "needle", tool_calls: c1 })]), "needle");
    const recalled = p([hRow(9, { role: "user", content: "go" }), hRow(11, { tool_calls: c1, timestamp: 1_700_000_010 }), hRow(12, { role: "user", content: "next" })]);
    const older = p(rows).map(({ text_rows: _, ...turn }) => turn);
    const lateTool = [hRow(51, { content: "needle old", tool_calls: c1 }), hRow(52, { role: "user", content: "again" }), hRow(53, { content: "needle target" }), hRow(54, { role: "tool", content: "done", tool_call_id: "c1", tool_name: "bash" })];
    expect([
      pickSettled(shown, m), pickedTurn(shown, m), pickedTurn(p(rows), m),
      pickAhead(behind, ahead), pickSettled(behind, ahead), pickedTurn(behind, ahead), pickAhead(p(growing), ahead), pickedTurn(p(growing), ahead),
      unread.row, pickAhead(p(retried.slice(0, 4)), unread), pickSettled(p(retried.slice(0, 4)), unread), pickedTurn(p(retried.slice(0, 4)), unread), pickedTurn(p(retried), unread),
      pickAhead(run, { ...unread, row: 7 }), pickSettled(run, { ...unread, row: 7 }), pickAhead([...p(retried), ...run], { ...unread, row: 7 }),
      pickSettled(shown.slice(1), m), pickedTurn(shown.slice(1), m), pickSettled(split.slice(2), whole), pickedTurn(split, whole),
      pickedTurn([...p(said.slice(0, 3)), ...p(said.slice(3))], first(p(said.slice(2)), "needle")),
      pickedTurn([...p(across.slice(0, 1)), ...p(across.slice(1))], first(p(across), "deploy script")),
      pickSettled(joined, prompt), pickedTurn(joined, prompt), pickSettled(recalled, called), pickedTurn(recalled, called),
      pickSettled(older, whole), pickedTurn(older, whole),
      pickedTurn(p(lateTool), first(p(lateTool.slice(2)), "needle")),
    ]).toEqual([
      true, 0, 1, true, true, "none", false, 1, 5, true, true, "none", 4, false, false, true,
      false, "none", true, 2, 1, 0, true, "none", true, "none", true, 1, 2,
    ]);
  });
});

describe("pickSettled", () => {
  it("settles once an earlier turn is read, keeps reading across same-time/clock-skew matches, and settles untimed matches", () => {
    const task = "2026-10-01T00:01:00Z", m1 = first([user("check the deploy", task), answer("The deploy script", task)], "deploy script");
    const t1 = [user("list the files", "2026-10-01T00:00:00Z"), answer("Done.", "2026-10-01T00:00:00Z"), user("check the deploy", task), answer("The deploy script is ready.", task), user("run it again", "2026-10-01T00:01:03Z"), answer("The deploy script", task)];
    const lead = "x".repeat(90), ts = "2026-10-01T10:00:10Z", m2 = first([answer(`${lead} deploy script`, ts)], "deploy script");
    const t2 = [answer(`${lead} deploy script is ready.`, ts), user("again", "2026-10-01T10:00:09Z"), answer(`${lead} deploy script passes.`, ts)];
    const bold = first([answer(`${lead} **deploy**`, ts)], "deploy");
    const m3 = first([answer("The deploy script")], "deploy script"), untimed = first([answer("The deploy script", null)], "deploy script");
    expect([
      pickSettled(t1.slice(4), m1), pickSettled(t1.slice(2), m1), pickSettled(t1, m1), pickedTurn(t1, m1),
      conversationTurnAnchor(t2[2]!), pickSettled(t2.slice(1), m2), pickedTurn(t2, m2),
      pickSettled([user("again", "2026-10-01T10:00:09Z"), answer(`${lead} deploy`, ts)], bold),
      pickSettled([user("go"), answer("The deploy script")], m3), pickSettled([answer("The deploy script")], m3),
      pickSettled([user("go"), answer("Another answer")], m3), pickSettled([user("go", "yesterday"), answer("The deploy script")], m3),
      pickSettled([answer("The deploy script", null)], untimed),
    ]).toEqual([false, false, true, "several", m2.turn, false, "several", false, true, false, false, false, true]);
  });
});
