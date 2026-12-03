import { expect, it, spyOn } from "bun:test";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { paneStorageId } from "../../shared/machines.ts";
import type { InteractivePrompt, PendingMessage } from "../../shared/protocol.ts";
import { claudeMainAtRest } from "./compose.ts";
import { composerDrafts } from "./composerDraft.ts";
import { testTerminal } from "./ghostty/testTerminal.test-support.ts";
import { inputRowState, readScreen, readScreenLines } from "./inputRow.ts";
import { paneLifetimes } from "./paneLifetime.ts";
import { PendingMessageStore, pendingMessages } from "./pendingMessages.ts";
import { currentWaitingSends, forgetWaitingSends, settleWaitingSends, waitingKey } from "./sentWaiting.ts";
import { useComposerSends, type ComposerSendsDeps } from "./useComposerSends.ts";
import type { HerdrSocket, SubmitDelivery, SubmitResult } from "./ws.ts";

const WAITING = "Waiting for 2 background agents to finish";
const IDLE_BOX = ["─".repeat(40), "❯", "─".repeat(40)];
const CLOSED_CLAUDE = readFileSync(new URL("../../server/fixtures/claude-rewind-2.1.304-closed-40.txt", import.meta.url), "utf8");
const MENU_PROMPT: InteractivePrompt = {
  id: "menu", agent: "claude", kind: "question", title: "Question", question: "?", body: null,
  options: [{ label: "Yes", description: null }], multi_select: false, custom_option_index: null,
};

const pendingOf = (id: string, state: PendingMessage["state"] = "uncertain", extra: Partial<PendingMessage> = {}): PendingMessage =>
  ({ id, request_id: 1, text: "question", state, created_at: "2026-11-17T00:00:00Z", ...extra });

const mockSocket = (pendingAction: (...args: unknown[]) => Promise<unknown>, connected = true): HerdrSocket =>
  ({ connected, on: () => () => {}, pendingAction }) as unknown as HerdrSocket;

async function withPaneEnv<T>(pane: string, fn: (ctx: {
  pane: string; owner: string; draftKey: string; waitKey: string; storage: typeof paneLifetimes.paneStorage;
}) => Promise<T>): Promise<T> {
  const data = new Map<string, string>(), storage = paneLifetimes.paneStorage;
  const owner = paneStorageId("local", pane), draftKey = `ovis:composer-draft:${owner}`, waitKey = waitingKey("local", pane);
  const spies = [
    spyOn(storage, "getItem").mockImplementation((k) => data.get(k) ?? null),
    spyOn(storage, "setItem").mockImplementation((k, v) => { data.set(k, v); }),
    spyOn(storage, "removeItem").mockImplementation((k) => { data.delete(k); }),
  ];
  try { return await fn({ pane, owner, draftKey, waitKey, storage }); } finally {
    composerDrafts.set(draftKey, "", "replace");
    forgetWaitingSends(waitKey);
    for (const row of pendingMessages.read(owner)) {
      pendingMessages.publish(owner, [], [{ id: row.id, outcome: "discarded" }], "scope");
      pendingMessages.removeCopy(owner, row.id);
    }
    for (const spy of spies) spy.mockRestore();
  }
}

function sends(pane: string, answer: SubmitResult, shown: string[] = [], extra: Partial<ComposerSendsDeps> = {}) {
  let actions!: ReturnType<typeof useComposerSends>;
  function Composer() {
    actions = useComposerSends({
      agent: "claude", paneId: pane, paneRef: { current: pane }, machineId: "local", queueOwner: paneStorageId("local", pane),
      socketRef: { current: { connected: true } as HerdrSocket }, sessionRef: { current: null }, pendingScopeRef: { current: "scope" },
      heldRef: { current: false }, secretRef: { current: null }, observeRef: { current: false }, draftHeldForRef: { current: null },
      stillOpenRef: { current: null }, stillOpenNotedRef: { current: false }, chatNavigation: { current: 0 }, setChatLocalSend: () => {},
      ended: false, heldByOpenQueue: false, answering: null, answerPending: false, pendingAnswer: null, settings: { autoSendQueued: false },
      knownOutcomes: () => [], inputRowNow: () => "ready", showSentCommand: (_pane, text) => { shown.push(text); },
      submitComposerMessage: () => Promise.resolve(answer),
      ...extra,
    } as ComposerSendsDeps);
    return null;
  }
  renderToStaticMarkup(createElement(Composer));
  return actions;
}

it("an offline uncertain display dismissal sends no pending action, submit or draft restore", () =>
  withPaneEnv("dismiss-false", async ({ pane, owner, draftKey, storage }) => {
    const wire: unknown[] = [], shown: string[] = [];
    const socket = mockSocket((...args) => { wire.push(args); throw new Error("an offline dismissal must never call the backend"); }, false);
    composerDrafts.set(draftKey, "keep my existing draft", "replace");
    const pending = pendingOf("display-false", "uncertain", { request_id: 7, text: "/thinking high" });
    pendingMessages.accept(owner, pending, "scope");
    expect(pendingMessages.read(owner)[0]!.serverOwned).toBe(true);
    const actions = sends(pane, { ok: true }, shown, { agent: "pi", socketRef: { current: socket }, submitComposerMessage: (...args) => { wire.push(args); return Promise.resolve({ ok: true }); } });
    await actions.actOnPending(pending.id, "dismiss");
    await actions.actOnPending(pending.id, "steer");
    expect([wire, shown, composerDrafts.read(draftKey).text, pendingMessages.read(owner), new PendingMessageStore(() => storage).read(owner)])
      .toEqual([[], [], "keep my existing draft", [], []]);
    pendingMessages.publish(owner, [pending], [], "next-scope");
    expect(pendingMessages.read(owner)).toMatchObject([{ id: pending.id, serverOwned: true }]);
  }));

it("a live owner's uncertain dismissal asks the bridge to dismiss it, never as a withdrawal, a submit or a draft restore", () =>
  withPaneEnv("dismiss-live", async ({ pane, owner, draftKey }) => {
    const wire: unknown[] = [], shown: string[] = [];
    const pending = pendingOf("live-uncertain", "uncertain", { request_id: 9, text: "/thinking high" });
    composerDrafts.set(draftKey, "keep my existing draft", "replace");
    pendingMessages.accept(owner, pending, "scope");
    const socket = mockSocket((...args) => {
      wire.push(args);
      pendingMessages.publish(owner, [], [{ id: pending.id, outcome: "dismissed" }], "scope");
      return Promise.resolve({ ok: true });
    });
    await sends(pane, { ok: true }, shown, { socketRef: { current: socket }, submitComposerMessage: (...args) => { wire.push(args); return Promise.resolve({ ok: true }); } })
      .actOnPending(pending.id, "dismiss");
    expect([wire, shown, composerDrafts.read(draftKey).text, pendingMessages.read(owner)])
      .toEqual([[[pane, pending.id, "discard", 0, false]], [], "keep my existing draft", []]);
  }));

it.each([
  ["refused", "pending_uncertain", false, false],
  ["refused", "pending_not_found", false, false],
  ["dropped", "disconnected", true, false],
  ["dropped", "not_transmitted", true, false],
  ["moved", "disconnected", true, true],
] as const)("a live owner's dismissal (%s: %s) hides the copy cleanly", (kind, code, suspend, move) =>
  withPaneEnv(`dismiss-${kind}-${code}`, async ({ pane, owner, storage }) => {
    const wire: unknown[] = [], moved = paneStorageId("local", `${pane}-to`);
    const pending = pendingOf(`${kind}-${code}`);
    pendingMessages.accept(owner, pending, "scope");
    const socket = mockSocket((...args) => {
      wire.push(args);
      if (move) pendingMessages.move(owner, moved);
      if (suspend) pendingMessages.suspend(owner, "scope");
      return Promise.resolve({ ok: false, code, message: kind });
    });
    await sends(pane, { ok: true }, [], { socketRef: { current: socket } }).actOnPending(pending.id, "dismiss");
    expect(wire).toEqual([[pane, pending.id, "discard", 0, false]]);
    expect(pendingMessages.read(owner)).toEqual([]);
    expect(new PendingMessageStore(() => storage).read(move ? moved : owner)).toEqual([]);
    if (move) expect(pendingMessages.read(moved)).toEqual([]);
    if (!suspend) {
      pendingMessages.publish(owner, [pending], [], "scope");
      expect(pendingMessages.read(owner)).toMatchObject([{ id: pending.id, serverOwned: true }]);
    }
  }));

it("another tab's dismissal of its uncertain copy leaves this tab's live row with Edit, Send now and Discard, and its updates", () =>
  withPaneEnv("dismiss-other-tab", async ({ pane, owner }) => {
    const wire: unknown[] = [], live = pendingOf("live-queued", "queued", { request_id: 12, text: "run the tests" });
    pendingMessages.publish(owner, [live], [], "scope");
    const otherTab = new PendingMessageStore(() => paneLifetimes.paneStorage);
    expect(otherTab.read(owner).map((r) => r.state)).toEqual(["uncertain"]);
    expect(otherTab.dismissCopy(owner, live.id)).toBe(true);
    expect(otherTab.read(owner)).toEqual([]);
    pendingMessages.refresh(owner);
    const socket = mockSocket((...args) => { wire.push(args); return Promise.resolve({ ok: true }); });
    expect(pendingMessages.read(owner)).toMatchObject([{ id: live.id, state: "queued", serverOwned: true }]);
    const actions = sends(pane, { ok: true }, [], { socketRef: { current: socket } });
    for (const action of ["edit", "steer", "discard"] as const) await actions.actOnPending(live.id, action);
    expect(wire).toEqual([[pane, live.id, "discard", 0, true], [pane, live.id, "steer", 0, false, expect.any(Function)], [pane, live.id, "discard", 0, false]]);
    pendingMessages.publish(owner, [{ ...live, state: "held", error: { code: "agent_blocked", message: "waits for Send now" } }], [], "scope");
    expect(pendingMessages.read(owner)).toMatchObject([{ id: live.id, state: "held", serverOwned: true }]);
    otherTab.refresh(owner);
    expect(otherTab.read(owner)).toEqual([]);
  }));

it("display-only intent never turns into a queue discard after an uncertain row changes", () =>
  withPaneEnv("dismiss-race", async ({ pane, owner }) => {
    const wire: unknown[] = [], pending = pendingOf("changed-row", "uncertain", { request_id: 8 });
    pendingMessages.accept(owner, pending, "scope");
    pendingMessages.accept(owner, { ...pending, state: "queued" }, "scope");
    const socket = mockSocket((...args) => { wire.push(args); return Promise.resolve({ ok: true }); });
    await sends(pane, { ok: true }, [], { socketRef: { current: socket } }).actOnPending(pending.id, "dismiss");
    expect(wire).toEqual([]);
    expect(pendingMessages.read(owner)).toMatchObject([{ id: pending.id, state: "queued" }]);
  }));

it("refuses composer choices and confirmation while the answered card waits for its next read", async () => {
  const prompt: InteractivePrompt = { ...MENU_PROMPT, id: "answered", question: "Which store?", options: [{ label: "Redis", description: null }] };
  const answers: unknown[] = [], picks: unknown[] = [], messages: string[] = [];
  const actions = sends("answered-pane", { ok: true }, [], {
    answering: prompt, answerPending: true,
    pendingAnswer: { pane: "answered-pane", promptId: prompt.id, answer: { option_index: 0 } },
    answerPanePrompt: async (answer) => { answers.push(answer); },
    setPendingAnswer: (pick) => { picks.push(pick); },
    submitComposerMessage: (text) => { messages.push(text); return Promise.resolve({ ok: true }); },
    t: (key) => key,
  });
  expect(await actions.composerSend("1")).not.toBe(true);
  expect([actions.waitingAnswer, answers, picks, messages]).toEqual([null, [], [], []]);
});

const CLAUDE_REST_CASES = [
  ["wrapped running turn", ["✻ Investigating the authentication flow further… (3m 35s · ↓ 4.8k tokens) · esc to interrupt", WAITING, ...IDLE_BOX], false],
  ["spinner above thirteen agents", ["✻ Investigating… (3m 35s · ↓ 4.8k tokens)", ...Array.from({ length: 13 }, (_, i) => `◯ background-agent-${i}`), WAITING, ...IDLE_BOX], false],
  ["short duration", ["✻ Investigating… (3s)", WAITING, ...IDLE_BOX], false],
  ["duration without ellipsis", ["✻ Investigating (3s)", WAITING, ...IDLE_BOX], false],
  ["compaction", ["✻ Compacting conversation… (3s)", WAITING, ...IDLE_BOX], false],
  ["idle footer", [WAITING, ...CLOSED_CLAUDE.trimEnd().split("\n")], true],
  ["plain idle", [WAITING, ...IDLE_BOX], true],
  ["idle without waiting evidence", [...IDLE_BOX], false],
  ["permission dialog", [WAITING, "Do you want to proceed?", "❯ 1. Yes", "  2. No", "esc to cancel"], false],
] as const;

it.each(CLAUDE_REST_CASES)("Claude %s chooses safe delivery for autoSendQueued false and true", async (_name, rows, immediate) => {
  const term = await testTerminal({ cols: 40, rows: 60, scrollback: 0 });
  try {
    await new Promise<void>((resolve) => term.write(rows.join("\r\n"), resolve));
    for (const autoSendQueued of [false, true]) {
      const deliveries: SubmitDelivery[] = [];
      const actions = sends("claude-at-rest", { ok: true }, [], {
        agentStatus: "working", settings: { autoSendQueued },
        inputAtRest: () => claudeMainAtRest(inputRowState("claude", readScreen(term.buffer.active, term.cols, term.rows)), readScreenLines(term.buffer.active, term.rows) ?? []),
        submitComposerMessage: (_text, delivery) => { deliveries.push(delivery); return Promise.resolve({ ok: true }); },
      });
      expect(await actions.composerSend("follow up")).toBe(true);
      expect(deliveries).toEqual([immediate ? "immediate" : autoSendQueued ? "queue" : "hold"]);
    }
  } finally { term.dispose(); }
});

it.each([
  ["unconfirmed", { ok: true, unconfirmed: true } as const],
  ["confirmed", { ok: true } as const],
])("a composer send the bridge answered %s keeps its text only while nothing confirmed it", (kind, answer) =>
  withPaneEnv(`legacy-send-${kind}`, async ({ pane, owner, storage }) => {
    const shown: string[] = [];
    expect(await sends(pane, answer, shown).composerSend("deploy the fix")).toBe(true);
    if (kind === "unconfirmed") {
      expect(pendingMessages.read(owner)).toMatchObject([{ text: "deploy the fix", state: "uncertain", serverOwned: false, error: { code: "submit_unconfirmed" } }]);
      expect(new PendingMessageStore(() => storage).read(owner)).toMatchObject([{ text: "deploy the fix", state: "uncertain" }]);
      expect(shown).toEqual([]);
    } else {
      expect([pendingMessages.read(owner), shown]).toEqual([[], ["deploy the fix"]]);
    }
  }));

it.each([
  ["unconfirmed", { ok: true, unconfirmed: true } as const],
  ["confirmed", { ok: true, typedNow: true } as const],
  ["replayed", { ok: true } as const],
])("Send now of a held copy the bridge answered %s removes its recovery row only on a receipt", (kind, answer) =>
  withPaneEnv(`legacy-held-${kind}`, async ({ pane, owner, waitKey, storage }) => {
    const shown: string[] = [], message = pendingOf(`held-${kind}`, "held", { text: "held follow-up" });
    new PendingMessageStore(() => storage).accept(owner, message, "earlier");
    pendingMessages.publish(owner, [], [{ id: message.id, outcome: "held", resumed: true, until: Date.now() + 60_000 }], "receipt");
    expect(pendingMessages.read(owner)).toMatchObject([{ id: message.id, state: "held", serverOwned: false }]);
    await sends(pane, answer, shown, { pendingScopeRef: { current: "now" } }).actOnPending(message.id, "steer");
    if (kind === "unconfirmed") {
      expect(pendingMessages.read(owner)).toMatchObject([{ id: message.id, text: "held follow-up", state: "uncertain", error: { code: "submit_unconfirmed" } }]);
      expect(new PendingMessageStore(() => storage).read(owner)).toMatchObject([{ id: message.id, state: "uncertain" }]);
      expect([shown, currentWaitingSends(waitKey)]).toEqual([[], []]);
    } else {
      expect([pendingMessages.read(owner), shown]).toEqual([[], ["held follow-up"]]);
      if (kind === "confirmed") expect(currentWaitingSends(waitKey)).toMatchObject([{ text: "held follow-up" }]);
      else expect(currentWaitingSends(waitKey)).toEqual([]);
    }
  }));

it.each(["refusal", "rejection"] as const)("a connection %s leaves no waiting line", async (kind) => {
  const pane = `closed-${kind}`, key = waitingKey("local", pane);
  const error = new Error("herdr closed the connection before answering agent.prompt");
  const actions = sends(pane, { ok: false, code: "closed", message: error.message }, [], {
    setPromptRefresh: () => {},
    submitComposerMessage: () => kind === "rejection" ? Promise.reject(error) : Promise.resolve({ ok: false, code: "closed", message: error.message }),
  });
  try {
    if (kind === "rejection") await expect(actions.composerSend("not typed yet")).rejects.toBe(error);
    else expect(await actions.composerSend("not typed yet")).not.toBe(true);
    expect(currentWaitingSends(key)).toEqual([]);
  } finally { forgetWaitingSends(key); }
});

it("records a confirmed send for its original pane after navigation without following the new pane", async () => {
  const pane = "receipt-original", key = waitingKey("local", pane), paneRef = { current: pane };
  let follow = 0;
  const { promise: receipt, resolve: release } = Promise.withResolvers<SubmitResult>();
  const result = sends(pane, { ok: true }, [], { paneRef, setChatLocalSend: () => { follow++; }, submitComposerMessage: () => receipt }).composerSend("from original pane");
  paneRef.current = "another-pane";
  release({ ok: true });
  try {
    expect(await result).toBe(true);
    expect(currentWaitingSends(key)).toMatchObject([{ text: "from original pane" }]);
    expect(follow).toBe(0);
  } finally { forgetWaitingSends(key); }
});

it.each([
  ["typed-at-once", { ok: true, typedNow: true } as const, 1, ["then list the tests"]],
  ["replayed", { ok: true } as const, 0, []],
] as const)("a queued follow-up (%s) records waiting state only when typed at once", async (kind, answer, expectedFollows, expectedShown) => {
  const pane = `queued-${kind}`, key = waitingKey("local", pane), shown: string[] = [];
  let follows = 0;
  const actions = sends(pane, answer, shown, {
    agentStatus: "working", inputAtRest: () => false, settings: { autoSendQueued: true },
    setChatLocalSend: () => { follows++; },
    submitComposerMessage: (_text, delivery) => { expect(delivery).toBe("queue"); return Promise.resolve(answer); },
  });
  try {
    expect(await actions.composerSend("then list the tests")).toBe(true);
    if (expectedFollows) expect(currentWaitingSends(key)).toMatchObject([{ text: "then list the tests" }]);
    else expect(currentWaitingSends(key)).toEqual([]);
    expect([follows, shown]).toEqual([expectedFollows, [...expectedShown]]);
  } finally { forgetWaitingSends(key); }
});

it("timestamps a send before the receipt so a turn written during the request settles it", async () => {
  const pane = "receipt-time", key = waitingKey("local", pane);
  const clock = spyOn(Date, "now").mockReturnValue(1000);
  const { promise, resolve } = Promise.withResolvers<SubmitResult>();
  try {
    const result = sends(pane, { ok: true }, [], { submitComposerMessage: () => promise }).composerSend("written before receipt");
    clock.mockReturnValue(3000); resolve({ ok: true });
    expect(await result).toBe(true);
    expect(currentWaitingSends(key)[0]?.at).toBe(1000);
    settleWaitingSends(key, [{ role: "user", ts: new Date(2000).toISOString(), parts: [{ kind: "text", text: "written before receipt" }] }]);
    expect(currentWaitingSends(key)).toEqual([]);
  } finally { clock.mockRestore(); forgetWaitingSends(key); }
});

it("Send it sends the named draft over itself, only at once and never as an answer", async () => {
  const calls: Array<[string, SubmitDelivery, string | undefined]> = [], t = (text: string) => text;
  const submitComposerMessage = (text: string, delivery: SubmitDelivery, clearDraft?: string) => {
    calls.push([text, delivery, clearDraft]); return Promise.resolve({ ok: true } as const);
  };
  expect(await sends("send-it", { ok: true }, [], { t, agentStatus: "idle", submitComposerMessage }).composerSend("fix the tests", "fix the tests")).toBe(true);
  expect(calls).toEqual([["fix the tests", "immediate", "fix the tests"]]);
  expect(typeof await sends("send-it", { ok: true }, [], { t, agentStatus: "working", inputAtRest: () => false, submitComposerMessage }).composerSend("fix the tests", "fix the tests")).toBe("string");
  expect(typeof await sends("send-it", { ok: true }, [], { t, answering: MENU_PROMPT, submitComposerMessage }).composerSend("1", "1")).toBe("string");
  expect(calls).toHaveLength(1);
  expect(await sends("send-it", { ok: true }, [], { t, agentStatus: "working", inputAtRest: () => false, submitComposerMessage }).composerSend("my new message", "fix the tests")).toBe(true);
  expect(calls).toEqual([["fix the tests", "immediate", "fix the tests"], ["my new message", "hold", undefined]]);
});

it.each([
  ["working, automatic sending on", { agentStatus: "working", inputAtRest: (): boolean => false, settings: { autoSendQueued: true } }, "queue"],
  ["working, automatic sending off", { agentStatus: "working", inputAtRest: (): boolean => false, settings: { autoSendQueued: false } }, "hold"],
  ["idle", { agentStatus: "idle", settings: { autoSendQueued: true } }, "immediate"],
  ["working with Claude's box at rest", { agentStatus: "working", inputAtRest: (): boolean => true, settings: { autoSendQueued: true } }, "immediate"],
] as const)("a hold while %s goes as held, never queued or sent at once", async (_name, extra, plain) => {
  const calls: unknown[][] = [];
  const submitComposerMessage = ((...args: unknown[]) => { calls.push(args); return Promise.resolve({ ok: true } as const); }) as ComposerSendsDeps["submitComposerMessage"];
  const deps: Partial<ComposerSendsDeps> = { ...extra, submitComposerMessage };
  expect(await sends("hold-pane", { ok: true }, [], deps).composerSend("for later", undefined, false, false, false, true)).toBe(true);
  expect(await sends("hold-pane", { ok: true }, [], deps).composerSend("for later")).toBe(true);
  expect(calls.map((c) => [c[1], c[2], c[7]])).toEqual([["hold", undefined, true], [plain, undefined, false]]);
});

it("a hold is never an answer to an open menu, nor stopped by a screen a peek left open, since nothing is typed", async () => {
  const calls: unknown[][] = [], answers: unknown[] = [];
  const submitComposerMessage = ((...args: unknown[]) => { calls.push(args); return Promise.resolve({ ok: true } as const); }) as ComposerSendsDeps["submitComposerMessage"];
  const open = { pane: "hold-open", agent: "claude", command: "/usage", named: true, history: undefined };
  expect(await sends("hold-open", { ok: true }, [], { answering: MENU_PROMPT, answerPanePrompt: async (a) => { answers.push(a); }, submitComposerMessage, t: (text) => text }).composerSend("1", undefined, false, false, false, true)).toBe(true);
  expect(await sends("hold-open", { ok: true }, [], { stillOpenRef: { current: open }, stillOpenNote: () => "still open", submitComposerMessage }).composerSend("after the peek", undefined, false, false, false, true)).toBe(true);
  expect(answers).toEqual([]);
  expect(calls.map((c) => [c[0], c[1], c[7]])).toEqual([["1", "hold", true], ["after the peek", "hold", true]]);
});

it("a hold a PC too old to hold refuses keeps the draft with the reason", async () => {
  const result = await sends("hold-old", { ok: false, code: "pending_hold_unsupported", message: "Update this PC to hold messages. Nothing was sent." }, [], { agentStatus: "working", settings: { autoSendQueued: true } })
    .composerSend("for later", undefined, false, false, false, true);
  expect(result).toBe("Update this PC to hold messages. Your draft stayed here.");
});

it.each([[true, ["steer"]], [false, []]] as const)("a queued send with now=%p steers its own row", (now, expected) =>
  withPaneEnv(`send-now-${now}`, async ({ pane, owner }) => {
    const actions: string[] = [], pending = pendingOf(`row-${now}`, "held", { text: "stop and run the tests" });
    const socket = mockSocket((paneId, id, action) => { if (paneId === pane && id === pending.id) actions.push(String(action)); return Promise.resolve({ ok: true }); });
    const { promise: steered, resolve: settled } = Promise.withResolvers<void>();
    const result = await sends(pane, { ok: true }, [], {
      agentStatus: "working", inputAtRest: () => false, socketRef: { current: socket },
      submitComposerMessage: () => { pendingMessages.accept(owner, pending, "scope"); return Promise.resolve({ ok: true, pending }); },
      submitRetention: { retain: () => () => { settled(); } } as unknown as ComposerSendsDeps["submitRetention"],
    }).composerSend(pending.text, undefined, false, false, now);
    expect(result).toBe(true);
    if (now) await steered;
    expect(actions).toEqual([...expected]);
  }));

it("a hold leaves its held row waiting for Send now, then Send now sends it", () =>
  withPaneEnv("hold-row", async ({ pane, owner }) => {
    const actions: string[] = [], deliveries: unknown[] = [], pending = pendingOf("held-row", "held", { text: "after this turn" });
    const socket = mockSocket((_p, id, action) => { actions.push(`${action}:${id}`); return Promise.resolve({ ok: true }); });
    const hook = sends(pane, { ok: true }, [], {
      agentStatus: "working", inputAtRest: () => false, settings: { autoSendQueued: true }, socketRef: { current: socket },
      submitComposerMessage: (_text, delivery) => { deliveries.push(delivery); pendingMessages.accept(owner, pending, "scope"); return Promise.resolve({ ok: true, pending }); },
    });
    expect(await hook.composerSend(pending.text, undefined, false, false, false, true)).toBe(true);
    expect([deliveries, actions]).toEqual([["hold"], []]);
    expect(pendingMessages.read(owner)).toMatchObject([{ id: pending.id, state: "held", serverOwned: true }]);
    await hook.actOnPending(pending.id, "steer");
    expect(actions).toEqual(["steer:held-row"]);
  }));

it("sends a held copy of an agent-only message again as agent-only", () =>
  withPaneEnv("held-agent-only", async ({ pane, owner, storage }) => {
    const calls: unknown[][] = [], message = pendingOf("held-only", "held", { text: "> q\nc", agent_only: true });
    const submitComposerMessage = ((...args: unknown[]) => { calls.push(args); return Promise.resolve({ ok: true } as const); }) as ComposerSendsDeps["submitComposerMessage"];
    new PendingMessageStore(() => storage).accept(owner, message, "earlier");
    pendingMessages.publish(owner, [], [{ id: message.id, outcome: "held", resumed: true, until: Date.now() + 60_000 }], "receipt");
    await sends(pane, { ok: true }, [], { pendingScopeRef: { current: "now" }, submitComposerMessage }).actOnPending(message.id, "steer");
    expect(calls.map((c) => c[6])).toEqual([true]);
  }));

it("puts an edited agent-only message back in the box agent-only", () =>
  withPaneEnv("edit-agent-only", async ({ pane, owner, draftKey }) => {
    const listeners = new Set<(frame: unknown) => void>();
    const socket = {
      connected: true,
      on: (listener: (frame: unknown) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      pendingAction: () => {
        for (const listener of listeners) listener({ type: "pending-messages", pane_id: pane, messages: [], removed: [{ id: "srv-only", outcome: "discarded" }] });
        return Promise.resolve({ ok: true });
      },
    } as unknown as HerdrSocket;
    pendingMessages.accept(owner, pendingOf("srv-only", "held", { text: "> q\nc", agent_only: true }), "scope");
    await sends(pane, { ok: true }, [], { socketRef: { current: socket }, pendingScopeRef: { current: "scope" } }).actOnPending("srv-only", "edit");
    expect([composerDrafts.read(draftKey).text, composerDrafts.isAgentOnly(draftKey)]).toEqual(["> q\nc", true]);
  }));

it.each([
  ["before this connection's features are known", false, false, "hold"],
  ["on a herdr-core server, which shows a card's wait as blocked", true, true, "hold"],
  ["on herdr, where blocked is the agent's own reading", true, false, "immediate"],
] as const)("sends a normal Send to a Codex shown blocked %s as %s, automatic sending off", async (_when, listed, modes, expected) => {
  const deliveries: SubmitDelivery[] = [];
  await sends("blocked-pane", { ok: true }, [], {
    agent: "codex", agentStatus: "blocked",
    socketRef: { current: { connected: true, featuresListed: (): boolean => listed, typesArrows: (): boolean => modes } as unknown as HerdrSocket },
    submitComposerMessage: (_text, delivery) => { deliveries.push(delivery); return Promise.resolve({ ok: true }); },
  }).composerSend("next step");
  expect(deliveries).toEqual([expected]);
});
