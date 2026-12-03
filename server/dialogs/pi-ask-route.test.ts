import { expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import type { InteractivePrompt } from "../../shared/protocol.ts";
import { handlePromptRequest, type PromptRequestOptions, promptWaitEnded } from "../prompt.ts";
import { socketAddress } from "../herdr/client.ts";
import * as client from "../herdr/client.ts";
import { withEnv, withTempDir } from "../server-test-helpers.ts";
import fixtures from "../fixtures/pi-ask-2.13.9.json";
import navigation from "../fixtures/pi-ask-navigation.json";
import system from "../fixtures/pi-ask-system-theme.json";
import { ANSI_RE, type OmoAsk } from "./shared.ts";

const closingScreen = "Question complete\nEnter to select · ↑/↓ to navigate · Esc to cancel";
const nativeQuestions: OmoAsk["questions"] = [
  { header: "单元格内容", question: "结果表是否允许结构化单元格？", multiSelect: false, options: [
    { label: "允许结构化单元格", description: "单元格可包含列表或对象。" }, { label: "只允许普通单值", description: "仅数字、文字和布尔值。" },
  ] },
  { header: "输出类型", question: "结果使用哪种类型？", multiSelect: false, options: [
    { label: "允许结构化单元格", description: "单元格可包含列表或对象。" }, { label: "只允许普通单值", description: "仅数字、文字和布尔值。" },
  ] },
];

async function withPane(initial: string, run: (pane: {
  screen: string; status: string; sent: string[]; visible?: string; scroll: number; onSent?: (key: string) => void; onRead?: () => void;
  bind(questions: OmoAsk["questions"]): void;
  card(): Promise<InteractivePrompt>; read(): Promise<InteractivePrompt | null>;
  answer(id: string, choice: object, signal?: AbortSignal, options?: PromptRequestOptions): Promise<number>;
}) => Promise<void>) {
  await withTempDir("ovis-pi-ask-", async (root) => {
    const endpoint = socketAddress(join(root, "herdr.sock"));
    const id = `pi-ask-${randomUUID()}`, session = join(root, "session.jsonl");
    const sockets = new Set<Socket>();
    let nativeCall = 0;
    const read = async (): Promise<InteractivePrompt | null> => {
      const url = new URL(`http://127.0.0.1/api/pane/prompt?pane_id=${id}`);
      const res = (await handlePromptRequest(new Request(url), url))!;
      expect(res.status).toBe(200);
      return (await res.json() as { prompt: InteractivePrompt | null }).prompt;
    };
    const pane = {
      screen: initial, status: "blocked", sent: [] as string[], visible: undefined as string | undefined, scroll: 0,
      onSent: undefined as ((key: string) => void) | undefined, onRead: undefined as (() => void) | undefined,
      read,
      bind: (questions: OmoAsk["questions"]) => {
        if (nativeCall) appendFileSync(session, JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: `native-${nativeCall}` } }) + "\n");
        appendFileSync(session, JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: `native-${++nativeCall}`, name: "ask_user_question", arguments: { questions } }] } }) + "\n");
      },
      card: async () => { const p = await read(); expect(p).not.toBeNull(); return p!; },
      answer: async (prompt: string, choice: object, signal?: AbortSignal, options?: PromptRequestOptions) => {
        const url = new URL("http://127.0.0.1/api/pane/prompt/answer");
        return (await handlePromptRequest(new Request(url, { method: "POST", signal, body: JSON.stringify({ pane_id: id, prompt_id: prompt, ...choice }) }), url, options))!.status;
      },
    };
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => undefined);
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString();
        if (!buffer.includes("\n")) return;
        const req = JSON.parse(buffer.split("\n")[0]!) as { id: string; method: string; params: { keys?: string[]; text?: string; format?: string } };
        const reply = (result: unknown) => socket.end(JSON.stringify({ id: req.id, result }) + "\n");
        if (req.method === "session.snapshot") return reply({ snapshot: { panes: [{ pane_id: id, agent: "pi", agent_status: pane.status, terminal_id: id, focused: false }], layouts: [] } });
        if (req.method === "pane.read") { pane.onRead?.(); return reply({ read: { text: req.params.format === "ansi" ? pane.visible ?? pane.screen : pane.screen.replace(ANSI_RE, "") } }); }
        if (req.method === "pane.get") return reply({ pane: { pane_id: id, scroll: { offset_from_bottom: pane.scroll } } });
        if (req.method === "pane.process_info") return reply({ process_info: { foreground_processes: [{ pid: 2147483646, argv: ["pi"] }] } });
        if (req.method === "agent.get") return reply({ agent: nativeCall ? { agent: "pi", agent_session: { agent: "pi", source: "herdr:pi", kind: "path", value: session } } : {} });
        if (req.method === "pane.send_keys" || req.method === "pane.send_text") {
          for (const key of req.params.keys ?? [`text:${req.params.text}`]) { pane.sent.push(key); pane.onSent?.(key); }
          return reply({});
        }
        socket.end(JSON.stringify({ id: req.id, error: { code: "unexpected_fixture_rpc", message: "Unexpected test RPC" } }) + "\n");
      });
    });
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(endpoint, resolve); });
    try {
      await withEnv({ HERDR_SOCKET: endpoint, PI_CODING_AGENT_SESSION_DIR: root }, () => run(pane));
    } finally {
      promptWaitEnded(id);
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
}

test("Pi ask confirms single, unfocused multi-paragraph, multi-pick, and review Cancel choices, rejecting stale or replaced screens", async () => {
  await withPane(fixtures.single, async (pane) => {
    const card = await pane.card();
    expect(card.options[1]!.label).toBe("只允许普通单值");
    pane.onSent = (k) => { if (k === "down") pane.screen = fixtures["single-second"]; };
    expect(await pane.answer(card.id, { option_index: 1 })).toBe(200);
    expect(pane.sent).toEqual(["down", "enter"]);
    expect(await pane.answer(card.id, { option_index: 1 })).toBe(409);
    expect(pane.sent).toEqual(["down", "enter"]);
  });

  const unfocused = (name: "single" | "single-second") =>
    fixtures[name].replace("结果表是否允许结构化单元格？", "第一段问题？\n\n 第二段说明。\n\n 第三段说明。") + "\nC:\\project\n12.0%/200k (auto)    some-model • thinking off\n";
  await withPane(unfocused("single"), async (pane) => {
    const card = await pane.card();
    expect(card.fallback).not.toBe(true);
    expect(card.question).toBe("第一段问题？ 第二段说明。 第三段说明。");
    expect(card.options.map((o) => o.label)).toEqual(["允许结构化单元格", "只允许普通单值"]);
    pane.onSent = (k) => { if (k === "down") pane.screen = unfocused("single-second"); };
    expect(await pane.answer(card.id, { option_index: 1 })).toBe(200);
    expect(pane.sent).toEqual(["down", "enter"]);
  });

  await withPane(fixtures.single, async (pane) => {
    const card = await pane.card();
    pane.onSent = (k) => { if (k === "down") pane.screen = fixtures["single-second"].replace("结果表是否允许结构化单元格？", "A different question?"); };
    expect(await pane.answer(card.id, { option_index: 1 })).toBe(409);
    expect(pane.sent).toEqual(["down"]);
  });

  await withPane(fixtures.multi, async (pane) => {
    expect(await pane.answer((await pane.card()).id, { option_indices: [0, 1] })).toBe(200);
    expect(pane.sent).toEqual(["space", "down", "space", "down", "down", "enter"]);
  });

  await withPane(fixtures.review, async (pane) => {
    const card = await pane.card();
    pane.onSent = (k) => { if (k === "down") pane.screen = fixtures["review-cancel"]; };
    expect(await pane.answer(card.id, { option_index: 1 })).toBe(200);
    expect(pane.sent).toEqual(["down", "enter"]);
  });
}, 10_000);

test.each(["editor stays open", "editor closes during the look", "editor never shows the text", "editor shows the text a read late"])("Pi ask submits typed text only if the %s", async (state) => {
  await withPane(fixtures.single, async (pane) => {
    const card = await pane.card();
    let moves = 0, readsAfter = 0, drawn: string | undefined;
    const shows = state !== "editor never shows the text", late = state === "editor shows the text a read late";
    pane.onSent = (key) => {
      if (key === "down") pane.screen = ++moves === 1 ? fixtures["single-second"] : fixtures["single-custom-empty"];
      if (key === "text:typed answer" && shows) pane.screen = fixtures["single-custom-empty"].replace(/(^❯ 3\.).*$/m, "$1 typed answer");
      if (key === "text:typed answer" && late) { drawn = pane.screen; pane.screen = fixtures["single-custom-empty"]; }
    };
    pane.onRead = () => { if (drawn !== undefined && ++readsAfter === 2) { pane.screen = drawn; drawn = undefined; } };
    const beforeKey = async () => { if (state === "editor closes during the look" && pane.sent.at(-1) === "text:typed answer") pane.screen = "> unsent draft"; };
    const submits = state === "editor stays open" || late;
    expect(await pane.answer(card.id, { custom_text: "typed answer" }, undefined, { beforeKey })).toBe(submits ? 200 : 409);
    expect(pane.sent).toEqual(["down", "down", "ctrl+u", "text:typed answer", ...(submits ? ["enter"] : [])]);
  });
});

test.each(["ctrl+u", "text:typed answer"])("Pi ask stops when its custom editor disappears after %s", async (dismissAfter) => {
  await withPane(fixtures.single, async (pane) => {
    const card = await pane.card();
    let moves = 0;
    pane.onSent = (key) => {
      if (key === "down") pane.screen = ++moves === 1 ? fixtures["single-second"] : fixtures["single-custom-empty"];
      if (key === dismissAfter) pane.screen = fixtures.single;
    };
    expect(await pane.answer(card.id, { custom_text: "typed answer" })).toBe(409);
    expect(pane.sent).toEqual(["down", "down", "ctrl+u", ...(dismissAfter.startsWith("text:") ? [dismissAfter] : [])]);
  });
});

test.each(["first\nsecond", "first\rsecond", "first\r\nsecond", "\nanswer", "answer\n", "first\tsecond", "first\u001bsecond", "first\u0085second"])("Pi ask rejects unsafe typed input without navigation %#", async (text) => {
  await withPane(fixtures.single, async (pane) => {
    const card = await pane.card(), original = pane.screen;
    let moves = 0;
    pane.onSent = (key) => {
      if (key === "down") pane.screen = ++moves === 1 ? fixtures["single-second"] : fixtures["single-custom-empty"];
      else if (key.includes("\n") || key.includes("\r") || key === "enter") pane.screen = fixtures.review;
    };
    expect(await pane.answer(card.id, { custom_text: text })).toBe(400);
    expect(pane.sent).toEqual([]);
    expect(pane.screen).toBe(original);
    expect((await pane.card()).id).toBe(card.id);
  });
});

test("Pi ask navigation handles back, forward tabs, Next, deadline, and pre-write abort", async () => {
  await withPane(navigation.second, async (pane) => {
    const card = await pane.card();
    expect(card.can_step_back).toBe(true);
    pane.onSent = (k) => { if (k === "left") pane.screen = navigation["first-after-one"]; };
    expect(await pane.answer(card.id, { step_back: true, draft: { option_indices: [], custom_text: "" } })).toBe(200);
    expect(pane.sent).toEqual(["left"]);
    const returned = await pane.card();
    expect(returned.title).toBe("单元格内容");
    expect(returned.steps?.[0]?.current).toBe(true);
    expect(await pane.answer(card.id, { step_back: true })).toBe(409);
    pane.onSent = (k) => { if (k === "enter") pane.screen = navigation.second; };
    expect(await pane.answer(returned.id, { option_index: 0 })).toBe(200);
  });

  await withPane(navigation.first, async (pane) => {
    const card = await pane.card();
    // Deadline exceeded during beforeKey sends nothing
    expect(await pane.answer(card.id, { step_index: 1 }, undefined, { answerDeadlineMs: 300, beforeKey: () => new Promise<void>(() => undefined) })).toBe(409);
    expect(pane.sent).toEqual([]);
  });

  await withPane(navigation.first, async (pane) => {
    const card = await pane.card();
    // Abort right before herdr writes sends no key
    const abort = new AbortController();
    const original = client.paneSendKeys;
    const send = spyOn(client, "paneSendKeys").mockImplementation(async (...args) => { abort.abort(); await original(...args); });
    try {
      expect(await pane.answer(card.id, { step_next: true }, abort.signal)).toBe(409);
      expect(send).toHaveBeenCalledTimes(1);
      expect(pane.sent).toEqual([]);
    } finally { send.mockRestore(); }
  });

  await withPane(navigation.first, async (pane) => {
    let card = await pane.card();
    expect(card.can_step_next).toBe(true);
    for (const bad of [{ step_next: true, step_back: true }, { step_next: true, option_index: 0 }, { step_next: true, draft: { option_indices: [], custom_text: "unsent" } }]) {
      expect(await pane.answer(card.id, bad)).toBe(400);
    }
    pane.onSent = (k) => { if (k === "right") pane.screen = navigation["second-unanswered"]; };
    expect(await pane.answer(card.id, { step_next: true })).toBe(200);
    expect(pane.sent).toEqual(["right"]);
    const second = await pane.card();
    expect(second.title).toBe("输出类型");
    expect(second.steps?.map((s) => s.answered)).toEqual([false, false, false]);
    expect(second.steps?.findIndex((s) => s.current)).toBe(1);
    expect(second.can_step_next ?? false).toBe(false);

    pane.screen = navigation.review;
    card = await pane.card();
    let moves = 0;
    pane.onSent = (k) => { if (k === "left") pane.screen = ++moves === 1 ? navigation["second-answered"] : navigation["first-answered"]; };
    expect(await pane.answer(card.id, { step_index: 0 })).toBe(200);
    expect(pane.sent).toEqual(["right", "left", "left"]);
    expect((await pane.card()).title).toBe("单元格内容");
  });
});

test("Pi ask guards against scrolled/mismatched viewports, invalid steps, overshoot, and replaced invocations", async () => {
  await withPane(navigation.second, async (pane) => {
    const card = await pane.card();
    for (const bad of [
      { step_index: -1 }, { step_index: 1 }, { step_index: 2 }, { step_index: 0.5 },
      { step_index: 0, step_back: true }, { step_back: true, option_index: 0 },
      { step_back: true, draft: { option_indices: [], custom_text: "unsent" } },
      { step_back: true, draft: { option_indices: [0], custom_text: "" } },
    ]) expect(await pane.answer(card.id, bad)).toBe(400);
    pane.scroll = 20;
    expect((await pane.card()).can_step_back).not.toBe(true);
    expect(await pane.answer(card.id, { step_back: true })).toBe(409);
    pane.scroll = 0;
    pane.visible = navigation["first-after-one"];
    expect((await pane.card()).can_step_back).not.toBe(true);
    expect(pane.sent).toEqual([]);
  });

  await withPane(navigation["first-after-one"], async (pane) => {
    const card = await pane.card();
    pane.visible = navigation["first-after-one"];
    pane.screen = navigation.second;
    expect(await pane.answer(card.id, { option_index: 0 })).toBe(409);
    const refreshed = await pane.card();
    expect(refreshed.question).toBe("结果使用哪种类型？");
    for (const choice of [{ option_index: 0 }, { custom_text: "must not be sent" }, { step_back: true }, { step_index: 0 }]) {
      expect(await pane.answer(refreshed.id, choice)).toBe(409);
    }
    expect(pane.sent).toEqual([]);
    pane.visible = navigation.second;
    expect(await pane.answer((await pane.card()).id, { option_index: 0 })).toBe(200);
    expect(pane.sent).toEqual(["enter"]);
  });

  for (const changed of [navigation["first-answered"], "Working...", navigation["second-answered"].replaceAll("输出类型", "Other form")]) {
    await withPane(navigation.review, async (pane) => {
      const card = await pane.card();
      pane.onSent = (k) => { if (k === "left") pane.screen = changed; };
      expect(await pane.answer(card.id, { step_index: 0 })).toBe(409);
      expect(pane.sent).toEqual(["left"]);
    });
  }

  await withPane(navigation.second, async (pane) => {
    pane.bind(nativeQuestions);
    const card = await pane.card();
    pane.bind(nativeQuestions);
    expect(await pane.answer(card.id, { step_back: true })).toBe(409);
    expect(pane.sent).toEqual([]);
  });
});

test("Pi ask handles system-theme incomplete review and verified saved custom/choice restoration", async () => {
  const state = (name: string) => system.states.find((i) => i.name === name)!.screen;
  await withPane(state("review-incomplete"), async (pane) => {
    pane.bind(system.questions.map((q) => ({ ...q, multiSelect: q.multiSelect ?? false })));
    let index = 3;
    pane.onSent = (k) => { expect(k).toBe("left"); pane.screen = state(["partial-first", "partial-second", "partial-third"][--index]!); };
    const card = await pane.card();
    expect(card.fallback).not.toBe(true);
    expect(card.options.map((o) => o.label)).toEqual(["Cancel"]);
    expect(await pane.answer(card.id, { step_index: 0, draft: { option_indices: [], custom_text: "" } })).toBe(200);
    expect(pane.sent).toEqual(["left", "left", "left"]);
    expect(await pane.card()).toMatchObject({ title: "返回修改", multi_select: false });
  });

  await withPane(state("review-incomplete"), async (pane) => {
    const card = await pane.card();
    pane.onSent = (k) => { if (k === "esc") { pane.screen = "Question complete"; pane.status = "working"; } };
    expect(await pane.answer(card.id, { option_index: 0 })).toBe(200);
    expect(pane.sent).toEqual(["esc"]);
    expect(await pane.read()).toBeNull();
  });

  await withPane(navigation["custom-returned"], async (pane) => {
    pane.bind(nativeQuestions);
    const card = await pane.card();
    expect(card.default_custom_text).toBe("existing draft");
    pane.onSent = (k) => { if (k === "left") pane.screen = navigation["first-answered"]; };
    expect(await pane.answer(card.id, { step_back: true, draft: { option_indices: [], custom_text: "existing draft" } })).toBe(200);
    const first = await pane.card();
    expect(first.default_option_index).toBe(0);
    expect(first.options[0]!.label).toBe("允许结构化单元格");
    pane.onSent = (k) => { if (k === "right") pane.screen = navigation["custom-returned"]; };
    expect(await pane.answer(first.id, { step_index: 1, draft: { option_indices: [0], custom_text: "" } })).toBe(200);
    expect((await pane.card()).default_custom_text).toBe("existing draft");
    expect(pane.sent).toEqual(["left", "right"]);
  });
});

test.each([fixtures.single, fixtures.multi, fixtures.review])("Pi ask closing screen never flashes fallback keys while blocked status catches up %#", async (screen) => {
  await withPane(screen, async (pane) => {
    const card = await pane.card();
    pane.onSent = (k) => { if (k === "enter") pane.screen = closingScreen; };
    expect(await pane.answer(card.id, card.multi_select ? { option_indices: [0] } : { option_index: 0 })).toBe(200);
    expect(await pane.read()).toBeNull();
  });
});

test("Pi ask settling, next question, unknown blockers, and invalid/cancelled/stale answers behave safely", async () => {
  await withPane(fixtures.review, async (pane) => {
    const card = await pane.card();
    pane.onSent = (k) => { if (k === "enter") { pane.screen = closingScreen; pane.status = "working"; } };
    expect(await pane.answer(card.id, { option_index: 0 })).toBe(200);
    expect(await pane.read()).toBeNull();
  });

  await withPane(fixtures["tabs-first"], async (pane) => {
    const card = await pane.card();
    pane.onSent = (k) => { if (k === "enter") pane.screen = fixtures["tabs-second"]; };
    expect(await pane.answer(card.id, { option_index: 0 })).toBe(200);
    const next = await pane.card();
    expect(next.fallback).not.toBe(true);
    expect(next.id).not.toBe(card.id);
    expect(next.question).not.toBe(card.question);
  });

  // Unknown blocker stays without a generic card both after refused answer and after settling timeout
  await withPane(fixtures.review, async (pane) => {
    const card = await pane.card();
    expect(await pane.answer(card.id, { option_index: 99 })).toBe(400);
    pane.screen = closingScreen;
    expect(await pane.read()).toBeNull();
  });

  await withPane(fixtures.review, async (pane) => {
    const card = await pane.card();
    pane.onSent = (k) => { if (k === "enter") pane.screen = closingScreen; };
    expect(await pane.answer(card.id, { option_index: 0 })).toBe(200);
    expect(await pane.read()).toBeNull();
    const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 4_000);
    try { expect(await pane.read()).toBeNull(); } finally { clock.mockRestore(); }
  });

  await withPane(fixtures.single, async (pane) => {
    const card = await pane.card();
    expect(await pane.answer(card.id, { option_index: 99 })).toBe(400);
    const abort = new AbortController(); abort.abort();
    expect(await pane.answer(card.id, { option_index: 0 }, abort.signal)).toBe(409);
    pane.screen = "Working…";
    expect(await pane.answer(card.id, { option_index: 0 })).toBe(409);
    expect(pane.sent).toEqual([]);
  });
}, 15_000);
