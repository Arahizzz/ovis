import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as conversation from "./conversation.ts";
import { gjcAskPrompt, withGjcFallback } from "./gjc-ask.ts";
import { gjcCustomEditorMatches, parseFallbackPrompt } from "./dialogs/fallback.ts";
import { parsedByPublicPrompt } from "./dialogs/shared.ts";
import * as herdr from "./herdr/client.ts";
import { OmoAskReader, ompAsksAfter, type OmoAsks } from "./omo-ask.ts";
import { answerKeys, handlePromptRequest } from "./prompt.ts";
import { tempTracker } from "./server-test-helpers.ts";

// gjc 0.22.0 in Ovis (200 cols): recorded ask selector and reduced session call.
const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/gjc-ask-0.22.0-${name}`, import.meta.url));
const SCREEN = readFileSync(fixture("single.txt"), "utf8");
const OPEN_JSONL = readFileSync(fixture("open.jsonl"), "utf8");
const open = (): OmoAsks => new OmoAskReader(ompAsksAfter).read(fixture("open.jsonl"));
const card = (screen = SCREEN) => parseFallbackPrompt("gjc", screen);

type Asked = { questions: { id?: string; question: string; options: { label: string }[]; recommended?: number; multi?: boolean }[] };
const withArgs = (asks: OmoAsks, change: (args: Asked) => void): OmoAsks => asks.map((call) => {
  const args = structuredClone(call.args) as Asked;
  change(args);
  return { ...call, args };
});
const QUESTION = (open()[0]!.args as Asked).questions[0]!.question;
const FIRST_ROW = "Fixture capture for the GJC ask card. This first paragraph mentions inline code and bold words.";
const LAST_ROW = "Which option looks right? (캡처용, 15초 두고 아무거나 골라줘)";

describe("gjc ask cards in the agent's own Markdown", () => {
  it("reads the recorded selector, enriches with full Markdown, keeps id/keys and custom-editor identity", () => {
    const read = card();
    expect(read.question).toBe(LAST_ROW);
    expect(read.body).toBe(`${FIRST_ROW}\nA second line in the same paragraph.\nA second paragraph with a list:\n- first item\n- second item`);
    expect(read.text_format).toBeUndefined();

    const rich = gjcAskPrompt(read, open(), "/sess/one.jsonl");
    expect(rich).toMatchObject({
      id: read.id, kind: "menu", question: QUESTION, body: null, text_format: "markdown", custom_option_index: 3, multi_select: false,
      options: [
        { label: "Keep `local` socket", description: null, recommended: true },
        { label: "Remote relay", description: null },
        { label: "Neither", description: null },
        { label: "Other (type your own)", description: null },
        { label: "Esc", description: null },
      ],
    });
    expect(parsedByPublicPrompt.get(rich)?.gjcCall).toBeTruthy();
    const richOther = gjcAskPrompt(read, open().map((c) => ({ ...c, id: "call_replacement" })), "/sess/one.jsonl");
    expect(parsedByPublicPrompt.get(richOther)?.gjcCall).not.toBe(parsedByPublicPrompt.get(rich)?.gjcCall);
    for (const option_index of [0, 1, 2, 4]) expect(answerKeys(rich, { option_index })).toEqual(answerKeys(read, { option_index }));
    expect(answerKeys(rich, { custom_text: "mine" })).toEqual(answerKeys(read, { custom_text: "mine" }));

    const editor = SCREEN.replace(/│❯ Keep/u, "│  Keep").replace("│  Other (type your own)", "│❯ Other (type your own)")
      .replace(/ ↑\/↓ select .*\n/u, " > mine\n\n enter submit  esc back to options  ctrl+g external editor  PgUp/PgDn: question · Wheel: transcript\n");
    expect(gjcCustomEditorMatches(editor, parsedByPublicPrompt.get(read)!, "mine")).toBe(true);
    expect(gjcCustomEditorMatches(editor, parsedByPublicPrompt.get(rich)!, "mine")).toBe(true);
  });

  it("reads wrapped questions including CJK, ZWJ emoji, and keycap emoji clusters", () => {
    const narrow = SCREEN.replace(` ${FIRST_ROW}`, " Fixture capture for the GJC ask card. This first\n paragraph mentions inline code and bold words.");
    expect(gjcAskPrompt(card(narrow), open()).question).toBe(QUESTION);

    const cjkQuestion = "**接続方法をどれにするか教えてください？**";
    const cjkScreen = [
      "─".repeat(25), "", " 接続方法をどれにするか", " 教えてください？", "", "─".repeat(25),
      "│❯ Keep (Recommended)   │", "│  Remote relay         │", "│  Neither              │", "│  Other (type your own)│",
      "─".repeat(25), "", " up/down navigate", " enter select esc cancel", "", "─".repeat(25),
    ].join("\n");
    const makeCalls = (q: string) => withArgs(open(), (args) => { args.questions[0]!.question = q; args.questions[0]!.options[0]!.label = "Keep"; });
    expect(gjcAskPrompt(card(cjkScreen), makeCalls(cjkQuestion))).toMatchObject({ question: cjkQuestion, body: null, text_format: "markdown" });

    // Short line break in wide pane must never tight-join two words
    const shortBreak = SCREEN.replace(` ${FIRST_ROW}`, " Fixture capture for the GJC\n ask card. This first paragraph mentions inline code and bold words.");
    expect(gjcAskPrompt(card(shortBreak), withArgs(open(), (a) => { a.questions[0]!.question = QUESTION.replace("GJC ask", "GJCask"); })).text_format).toBeUndefined();

    // 6 ZWJ emojis = 12 cells (not tight-joined in 25-col frame); 11 keycap emojis = 22 cells (wraps cleanly)
    const emojiRow = "👩‍💻".repeat(6), emojiScreen = cjkScreen.replace(" 接続方法をどれにするか", ` ${emojiRow}`).replace(" 教えてください？", " 続ける？");
    expect(gjcAskPrompt(card(emojiScreen), makeCalls(`${emojiRow}続ける？`)).text_format).toBeUndefined();
    expect(gjcAskPrompt(card(emojiScreen), makeCalls(`${emojiRow} 続ける？`)).text_format).toBe("markdown");

    const keycapRow = "1️⃣".repeat(11), keycapScreen = cjkScreen.replace(" 接続方法をどれにするか", ` ${keycapRow}`).replace(" 教えてください？", " 次？");
    expect(gjcAskPrompt(card(keycapScreen), makeCalls(`${keycapRow}次？`)).text_format).toBe("markdown");
  });

  it("handles truncated titles, literal (Recommended), multi-question progress, single options, and ambiguous labels", () => {
    const rows = SCREEN.split("\n"), top = rows.indexOf(` ${FIRST_ROW}`), last = rows.indexOf(` ${LAST_ROW}`);
    expect(gjcAskPrompt(card([...rows.slice(0, top + 2), " ▼ more", ...rows.slice(last + 1)].join("\n")), open()).text_format).toBeUndefined();
    expect(gjcAskPrompt(card([...rows.slice(0, top), " ▲ more", ...rows.slice(top + 3)].join("\n")), open()).text_format).toBeUndefined();

    const literalScreen = SCREEN.replace("│  Remote relay", "│  Remote relay (Recommended)");
    const literalRich = gjcAskPrompt(card(literalScreen), withArgs(open(), (a) => {
      a.questions[0]!.options[0]!.label = "Keep `local` socket (Recommended)";
      a.questions[0]!.recommended = 1;
    }));
    expect(literalRich.text_format).toBe("markdown");
    expect(literalRich.options[0]).toEqual({ label: "Keep `local` socket (Recommended)", description: null });
    expect(literalRich.options[1]).toEqual({ label: "Remote relay", description: null, recommended: true });

    const second = SCREEN.replace(LAST_ROW, `${LAST_ROW} (2/2)`).replace("↑/↓ select  enter  esc", "↑/↓ select  enter  ←/→ question  esc");
    const two = withArgs(open(), (a) => { a.questions.unshift({ id: "first", question: "Which region?", options: [{ label: "Seoul" }, { label: "Tokyo" }] }); });
    expect(gjcAskPrompt(card(second), two).question).toBe(`${QUESTION} (2/2)`);
    expect(gjcAskPrompt(card(SCREEN), two).text_format).toBeUndefined();

    const one = SCREEN.replace("│❯ Keep local socket (Recommended)", "│❯ Keep local socket").replace(/│  Remote relay.*\n│  Neither.*\n/u, "");
    const oneCalls = withArgs(open(), (a) => { a.questions[0]!.options = [{ label: "Keep `local` socket" }]; });
    expect(card(one).options.map((o) => o.label)).toEqual(["Keep local socket", "Other (type your own)", "Esc"]);
    expect(gjcAskPrompt(card(one), oneCalls).options[0]!.label).toBe("Keep `local` socket");
    expect(gjcAskPrompt(card(one.replace("│❯ Keep local socket", "│❯ Keep local socket (Recommended)")), oneCalls).text_format).toBeUndefined();

    const twins = SCREEN.replace("│  Remote relay", "│  Keep local socket").replace("│❯ Keep local socket (Recommended)", "│❯ Keep local socket");
    const twinsRead = card(twins);
    expect(twinsRead.options.map((o) => o.label).slice(0, 2)).toEqual(["Keep local socket", "Keep local socket"]);
    expect(gjcAskPrompt(twinsRead, withArgs(open(), (a) => {
      a.questions[0]!.options[0]!.label = "Keep `local` socket";
      a.questions[0]!.options[1]!.label = "Keep *local* socket";
      delete a.questions[0]!.recommended;
    }))).toBe(twinsRead);

    const ambiguous = card(SCREEN.replace("│❯ Keep local socket (Recommended)", "│❯ Deploy (Recommended)").replace("│  Remote relay", "│  Deploy (Recommended)"));
    expect(gjcAskPrompt(ambiguous, withArgs(open(), (a) => {
      a.questions[0]!.options[0]!.label = "Deploy";
      a.questions[0]!.options[1]!.label = "Deploy (Recommended)";
      a.questions[0]!.recommended = 0;
    }))).toBe(ambiguous);
  });

  it("leaves the card as read when no single open call provably draws the selector", () => {
    const read = card();
    const unproved: [string, OmoAsks][] = [
      ["no call", []],
      ["two calls", [...open(), { ...open()[0]!, id: "other" }]],
      ["a letter apart", withArgs(open(), (a) => { a.questions[0]!.question = QUESTION.replace("bold", "bald"); })],
      ["a mark apart", withArgs(open(), (a) => { a.questions[0]!.question = QUESTION.replace("**bold**", "**bold**!"); })],
      ["another label", withArgs(open(), (a) => { a.questions[0]!.options[1]!.label = "Remote relays"; })],
      ["another order", withArgs(open(), (a) => { a.questions[0]!.options.reverse(); })],
      ["one more option", withArgs(open(), (a) => { a.questions[0]!.options.push({ label: "Later" }); })],
      ["another recommendation", withArgs(open(), (a) => { a.questions[0]!.recommended = 1; })],
      ["no recommendation", withArgs(open(), (a) => { delete a.questions[0]!.recommended; })],
      ["multiple choice", withArgs(open(), (a) => { a.questions[0]!.multi = true; })],
      ["a numbered progress it does not draw", withArgs(open(), (a) => { a.questions.push({ question: "Next?", options: [{ label: "Yes" }] }); })],
    ];
    for (const [name, calls] of unproved) expect(gjcAskPrompt(read, calls), name).toBe(read);
  });

  describe("transcript resolution and stale-call protection", () => {
    const temps = tempTracker("gjc-ask-");
    const spies: { mockRestore(): void }[] = [];
    const restoreSpies = () => { while (spies.length > 0) spies.pop()!.mockRestore(); };
    afterEach(() => { restoreSpies(); temps.cleanup(); });

    const getPrompt = async <T = { id: string; text_format?: string; body?: string | null; options: { label: string }[] }>(paneId: string) => {
      const url = new URL(`http://127.0.0.1/api/pane/prompt?pane_id=${encodeURIComponent(paneId)}`);
      const res = await handlePromptRequest(new Request(url), url);
      expect(res?.status).toBe(200);
      return (await res!.json() as { prompt: T }).prompt;
    };
    const postAnswer = (paneId: string, body: Record<string, unknown>) => {
      const url = new URL("http://127.0.0.1/api/pane/prompt/answer");
      return handlePromptRequest(new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pane_id: paneId, ...body }) }), url);
    };
    const appendReplacement = (sessionPath: string, originalId: string, closeId = "m_close") => {
      const toolCallLine = OPEN_JSONL.trimEnd().split("\n").at(-1)!;
      const closeLine = JSON.stringify({
        type: "message", id: closeId, timestamp: "2026-11-25T00:00:02.000Z",
        message: { role: "toolResult", toolCallId: originalId, toolName: "ask", content: [{ type: "text", text: "ok" }] },
      });
      writeFileSync(sessionPath, `${OPEN_JSONL.trimEnd()}\n${closeLine}\n${toolCallLine.replaceAll(originalId, `${originalId}_replacement`)}\n`);
    };
    function mockPane(paneId: string, initialScreen: string, initialJsonl = OPEN_JSONL) {
      const dir = temps.make();
      const sessionPath = join(dir, "session.jsonl");
      writeFileSync(sessionPath, initialJsonl);
      const state = { screen: initialScreen, sentKeys: [] as string[][], sentTexts: [] as string[] };
      spies.push(spyOn(herdr, "sessionSnapshot").mockResolvedValue({
        panes: [{ pane_id: paneId, agent: "gjc", agent_status: "blocked", cwd: dir }], workspaces: [], tabs: [],
      } as unknown as Awaited<ReturnType<typeof herdr.sessionSnapshot>>));
      spies.push(spyOn(herdr, "paneRead").mockImplementation(async () => ({ text: state.screen } as Awaited<ReturnType<typeof herdr.paneRead>>)));
      const sendKeys = spyOn(herdr, "paneSendKeys").mockImplementation(async (_id, keys) => { state.sentKeys.push([...keys]); });
      const sendText = spyOn(herdr, "paneSendText").mockImplementation(async (_id, text) => { state.sentTexts.push(text); });
      const lookup = spyOn(conversation, "paneTranscript").mockResolvedValue({ source: "gjc-transcript", path: sessionPath });
      spies.push(sendKeys, sendText, lookup);
      return { dir, sessionPath, state, sendKeys, sendText, lookup };
    }

    it("resolves paneTranscript once per gjc fallback read and skips ask Markdown when enrich is false", async () => {
      const lookup = spyOn(conversation, "paneTranscript").mockResolvedValue({ source: "gjc-transcript", path: fixture("open.jsonl") });
      spies.push(lookup);
      const base = card();
      expect(await withGjcFallback("w1:p-gjc-1", base, SCREEN, false)).toBe(base);
      expect(lookup).toHaveBeenCalledTimes(1);
      lookup.mockClear();
      expect((await withGjcFallback("w1:p-gjc-1", base, SCREEN, true))?.text_format).toBe("markdown");
      expect(lookup).toHaveBeenCalledTimes(1);
    });

    it("refuses replacement calls and failed POST transcript lookups, while allowing unchanged calls", async () => {
      const paneId = "w1:p-gjc-stale";
      const { sessionPath, state, lookup } = mockPane(paneId, SCREEN);
      const first = await getPrompt(paneId);
      expect(first.text_format).toBe("markdown");
      expect(lookup).toHaveBeenCalledTimes(1);

      appendReplacement(sessionPath, open()[0]!.id);
      expect((await postAnswer(paneId, { prompt_id: first.id, option_index: 0 }))?.status).toBe(409);
      expect(state.sentKeys).toEqual([]);

      lookup.mockClear();
      const second = await getPrompt(paneId);
      expect(second.id).not.toBe(first.id);
      expect(lookup).toHaveBeenCalledTimes(1);

      lookup.mockClear();
      expect((await postAnswer(paneId, { prompt_id: second.id, option_index: 0 }))?.status).toBe(200);
      expect(state.sentKeys).toEqual([["enter"]]);
      expect(lookup.mock.calls.length).toBeLessThanOrEqual(2);

      // Transcript failure during POST refuses bound card instead of unbound fallback
      restoreSpies();
      const unboundPane = "w1:p-gjc-unbound";
      const unbound = mockPane(unboundPane, SCREEN);
      const unboundCard = await getPrompt(unboundPane);
      expect(unboundCard.text_format).toBe("markdown");
      unbound.lookup.mockRejectedValue(new conversation.ConversationUnavailable("no_session_path"));
      expect((await postAnswer(unboundPane, { prompt_id: unboundCard.id, option_index: 0 }))?.status).toBe(409);
      expect(unbound.state.sentKeys).toEqual([]);
    });

    it("refuses custom paste into a replacement editor and refuses final Enter if editor closed during check", async () => {
      const originalId = open()[0]!.id;
      const otherSelected = SCREEN.replace(/│❯ Keep/u, "│  Keep").replace("│  Other (type your own)", "│❯ Other (type your own)");
      const emptyEditor = otherSelected.replace(/ ↑\/↓ select .*\n/u, " > \n\n enter submit  esc back to options  ctrl+g external editor  PgUp/PgDn: question · Wheel: transcript\n");
      const typedEditor = otherSelected.replace(/ ↑\/↓ select .*\n/u, " > mine\n\n enter submit  esc back to options  ctrl+g external editor  PgUp/PgDn: question · Wheel: transcript\n");

      // Case A: replacement arrives right after Enter opens Other -> must not paste
      const paneA = "w1:p-gjc-custom-replace";
      const mA = mockPane(paneA, otherSelected);
      mA.sendKeys.mockImplementation(async (_id, keys) => {
        if (keys.includes("enter")) { mA.state.screen = emptyEditor; appendReplacement(mA.sessionPath, originalId, "m_close_custom"); }
      });
      const cardA = await getPrompt(paneA);
      expect((await postAnswer(paneA, { prompt_id: cardA.id, custom_text: "mine" }))?.status).toBe(409);
      expect(mA.state.sentTexts).toEqual([]);

      // Case B: editor returns to options while verifying final submit -> no final Enter
      restoreSpies();
      const paneB = "w1:p-gjc-custom-closed";
      const mB = mockPane(paneB, otherSelected);
      let pasted = false;
      mB.sendKeys.mockImplementation(async (_id, keys) => { mB.state.sentKeys.push([...keys]); if (keys.includes("enter") && !pasted) mB.state.screen = emptyEditor; });
      mB.sendText.mockImplementation(async () => { pasted = true; mB.state.screen = typedEditor; });
      mB.lookup.mockImplementation(async () => { if (pasted) mB.state.screen = otherSelected; return { source: "gjc-transcript", path: mB.sessionPath }; });
      const cardB = await getPrompt(paneB);
      expect((await postAnswer(paneB, { prompt_id: cardB.id, custom_text: "mine" }))?.status).toBe(409);
      expect(mB.state.sentKeys).toEqual([["enter"]]);
    });

    it("keeps record binding on cursor-move rereads so a record-backed gjc shell approval can move to Deny", async () => {
      const paneId = "w1:p-gjc-record-move";
      const approvalAllow = [
        "─".repeat(40), "", " Approve the shell command", " touch am-short.flag", " Allow this command?", "",
        "─".repeat(40), "│❯ Allow once                          │", "│  Deny                                │", "─".repeat(40),
        "", " up/down navigate", " enter select esc cancel", "", "─".repeat(40),
      ].join("\n");
      const approvalDeny = approvalAllow.replace("│❯ Allow once", "│  Allow once").replace("│  Deny", "│❯ Deny");
      const bashLog = `${JSON.stringify({
        type: "message", id: "m_bash", timestamp: "2026-11-25T00:00:01.000Z",
        message: { role: "assistant", content: [{ type: "toolCall", id: "call_bash_1", name: "bash", arguments: { command: "touch am-short.flag" } }] },
      })}\n`;
      const m = mockPane(paneId, approvalAllow, bashLog);
      m.sendKeys.mockImplementation(async (_id, keys) => {
        m.state.sentKeys.push([...keys]);
        if (keys.includes("down")) m.state.screen = approvalDeny;
        else if (keys.includes("enter")) m.state.screen = " $ ";
      });
      const prompt = await getPrompt(paneId);
      expect(prompt.body).toContain("touch am-short.flag");
      expect(prompt.options.map((o) => o.label)).toEqual(["Allow once", "Deny", "Esc"]);
      expect((await postAnswer(paneId, { prompt_id: prompt.id, option_index: 1 }))?.status).toBe(200);
      expect(m.state.sentKeys).toEqual([["down"], ["enter"]]);
    });
  });
});
