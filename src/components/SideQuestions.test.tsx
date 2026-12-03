import { afterEach, beforeEach, expect, it, mock, spyOn } from "bun:test";
import { act } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { memoryStorage, stubProperties } from "../lib/test-helpers.ts";
import { Composer, type ComposerProps } from "./Composer.tsx";
import { SideQuestions } from "./SideQuestions.tsx";
import * as settingsModule from "../lib/settings.ts";
import * as commandsModule from "../lib/usePaneCommands.ts";
import * as usageModule from "../lib/usage.ts";
import * as voiceModule from "./VoiceInput.tsx";
import * as facesModule from "../lib/fontFaces.ts";
import { composerDrafts } from "../lib/composerDraft.ts";
import { paneLifetimes } from "../lib/paneLifetime.ts";
import { ApiError } from "../lib/api.ts";
import { MAX_EXCHANGES, sideQuestions } from "../lib/sideQuestions.ts";
import { MAX_COMPOSER_CHARS } from "../lib/compose.ts";
import { paneStorageId } from "../../shared/machines.ts";
import type { SideQuestionAnswer } from "../../shared/protocol.ts";

let page: Page;
let written: string[];
let panes = 0;
let pane: string;

beforeEach(() => {
  pane = `side-pane-${++panes}`;
  page = openPage("https://ovis.test/");
  written = [];
  stubProperties(page.window.navigator, { get clipboard() { return { writeText: async (t: string) => { written.push(t); } }; } });
  page.stubGlobals({ requestAnimationFrame: () => 1, cancelAnimationFrame: () => {}, ResizeObserver: page.window.ResizeObserver });
  const storage = memoryStorage();
  spyOn(paneLifetimes.paneStorage, "getItem").mockImplementation((k) => storage.getItem(k));
  spyOn(paneLifetimes.paneStorage, "setItem").mockImplementation((k, v) => { storage.setItem(k, v); });
  spyOn(paneLifetimes.paneStorage, "removeItem").mockImplementation((k) => { storage.removeItem(k); });
  spyOn(settingsModule, "useSettings").mockImplementation(() => ({ settings: { ...settingsModule.DEFAULT_SETTINGS, showUsage: false }, resolvedLanguage: "en" }) as ReturnType<typeof settingsModule.useSettings>);
  spyOn(commandsModule, "usePaneCommands").mockReturnValue([]);
  spyOn(usageModule, "useUsage").mockReturnValue({ report: null } as ReturnType<typeof usageModule.useUsage>);
  spyOn(facesModule, "useFacesArrived").mockReturnValue(0);
  spyOn(voiceModule, "useDictation").mockReturnValue({ shown: false, voice: { state: "idle" }, forget() {} } as unknown as ReturnType<typeof voiceModule.useDictation>);
});

afterEach(async () => {
  await act(async () => { for (const item of sideQuestions.read(key())) sideQuestions.close(key(), item.id); });
  await page.close();
  composerDrafts.set(draftKey(), "", "replace");
  mock.restore();
});

const key = () => paneStorageId("local", pane);
const draftKey = () => `ovis:composer-draft:${pane}`;
const text = () => page.container.textContent ?? "";
const button = (name: string) => [...page.container.querySelectorAll<HTMLButtonElement>("button")].find((f) => f.textContent === name || f.getAttribute("aria-label") === name);
const click = async (name: string) => { const found = button(name); if (!found) throw new Error(`no button ${name}: ${text()}`); await act(async () => { found.click(); }); };
const mountQuestions = (over: { readOnly?: boolean; onAddToMessage?: (quoted: string) => void } = {}) =>
  page.render(<SideQuestions paneId={pane} onAddToMessage={() => {}} {...over} />);
const askQuestion = (q: string, ask: Parameters<typeof sideQuestions.ask>[2], onClose: () => void = () => {}) =>
  act(async () => { sideQuestions.ask(key(), q, ask, onClose); });

function deferred() {
  let resolve!: (value: SideQuestionAnswer) => void;
  let reject!: (error: unknown) => void;
  let seen: AbortSignal | undefined;
  const promise = new Promise<SideQuestionAnswer>((yes, no) => { resolve = yes; reject = no; });
  return {
    ask: (_question: string, signal: AbortSignal, _thread?: string) => { seen = signal; return promise; },
    answer: async (value: SideQuestionAnswer) => { await act(async () => { resolve(value); await promise; }); },
    fail: async (error: unknown) => { await act(async () => { reject(error); await promise.catch(() => {}); }); },
    signal: () => seen,
  };
}

function composer(agent: string, sent: unknown[][]): ComposerProps {
  return { paneId: pane, agent, agentStatus: "idle", connected: true, autoFocus: false, onSend: (...args) => { sent.push(args); return true; }, onAbort() {}, onUploadImage: async () => "" };
}

it("asks /btw beside the conversation: nothing is sent to the agent, the box empties, and the answer shows above it", async () => {
  let release!: (response: Response) => void;
  const fetched = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: RequestInfo | URL) =>
    String(input).includes("/api/pane/side-question") ? await new Promise<Response>((resolve) => { release = resolve; }) : Response.json({ error: { code: "not_found", message: "not in this test" } }, { status: 404 }), globalThis.fetch));
  const sent: unknown[][] = [];
  composerDrafts.set(draftKey(), "/btw where is the port set?", "replace");
  await page.render(<Composer {...composer("claude", sent)} />);
  await click("Send message");
  const asked = fetched.mock.calls.filter(([url]) => String(url).includes("/api/pane/side-question"));
  expect([sent, composerDrafts.read(draftKey()).text, asked.length, JSON.parse(String(asked[0]![1]?.body))])
    .toEqual([[], "", 1, { pane_id: pane, question: "where is the port set?" }]);
  expect(text()).toContain("Asking the agent…");

  await act(async () => { release(Response.json({ answer: "In **vite.config.ts**, port 5173.", via: "fork" })); });
  await act(async () => {});
  expect(text()).toContain("where is the port set?");
  expect(text()).toContain("vite.config.ts");
  expect(text()).not.toContain("Asking the agent…");

  await click("Add to message");
  expect([composerDrafts.read(draftKey()).text, composerDrafts.isAgentOnly(draftKey())])
    .toEqual(["> /btw where is the port set?\n> In **vite.config.ts**, port 5173.", true]);
});

it("sends /btw to an OMP pane as before, and keeps a bare /btw in the box with a prompt", async () => {
  const fetched = spyOn(globalThis, "fetch");
  const sent: unknown[][] = [];
  composerDrafts.set(draftKey(), "/btw which port?", "replace");
  await page.render(<Composer {...composer("omp", sent)} />);
  await click("Send message");
  expect([sent.map((c) => c[0]), fetched.mock.calls.some(([url]) => String(url).includes("side-question"))]).toEqual([["/btw which port?"], false]);

  sent.length = 0;
  composerDrafts.set(draftKey(), "/btw", "replace");
  await page.render(<Composer {...composer("codex", sent)} />);
  await click("Send message");
  expect([sent, composerDrafts.read(draftKey()).text, text().includes("Write your question after /btw.")]).toEqual([[], "/btw", true]);
});

it("handles Cancel while asking, folding earlier questions on a second ask, unsupported errors, and summary badge", async () => {
  const asked = deferred();
  await mountQuestions();
  await askQuestion("is the retry test flaky?", asked.ask);
  expect([text().includes("is the retry test flaky?"), page.container.querySelectorAll('[role="status"]').length, button("Copy")]).toEqual([true, 1, undefined]);
  await click("Cancel");
  expect([asked.signal()?.aborted, page.container.querySelector(".side-question")]).toEqual([true, null]);

  const first = deferred(), second = deferred();
  await askQuestion("first question", first.ask);
  await first.answer({ answer: "first answer", via: "fork" });
  await askQuestion("second question", second.ask);
  expect([
    page.container.querySelectorAll(".side-question").length,
    page.container.querySelector(".side-question")?.textContent?.includes("second question"),
    page.container.querySelector(".side-question-chip")?.textContent?.includes("first question"),
    text().includes("first answer"),
  ]).toEqual([1, true, true, false]);

  const refused = deferred(), summary = deferred();
  await askQuestion("which port?", refused.ask);
  await refused.fail(new ApiError("/api/pane/side-question", 422, "This agent cannot take a side question.", "side_question_unsupported"));
  expect(page.container.querySelector('[role="alert"]')?.textContent).toBe("This agent can't take side questions.");
  await askQuestion("what was the codeword?", summary.ask);
  await summary.answer({ answer: "ZEBRA-42", via: "summary" });
  expect(text()).toContain("Asked with a summary");
});

it("answers with Copy, Add to message, Fold, Close, multiline quoting, watch-only restriction, and overflow guard", async () => {
  const asked = deferred(), added: string[] = [];
  await mountQuestions({ onAddToMessage: (q) => added.push(q) });
  await askQuestion("is it flaky?", asked.ask);
  await asked.answer({ answer: "Yes, about 6% of runs.\nIt uses Math.random.", via: "fork" });
  for (const name of ["Copy", "Add to message", "Fold", "Close"]) expect(button(name)).toBeDefined();
  await click("Copy");
  expect([written, text().includes("Copied")]).toEqual([["Yes, about 6% of runs.\nIt uses Math.random."], true]);
  await click("Add to message");
  expect(added).toEqual(["> /btw is it flaky?\n> Yes, about 6% of runs.\n> It uses Math.random."]);
  await click("Fold");
  expect(page.container.querySelector(".side-question")).toBeNull();
  await click("Open side question: is it flaky?");
  expect(text()).toContain("Yes, about 6% of runs.");
  await click("Close");
  expect(page.container.querySelector(".side-questions")).toBeNull();

  added.length = 0;
  const multi = deferred();
  await askQuestion("why?\nPlease explain", multi.ask);
  await multi.answer({ answer: "Because.", via: "fork" });
  await click("Add to message");
  expect(added).toEqual(["> /btw why?\n> Please explain\n> Because."]);
  await click("Close");

  added.length = 0;
  const watched = deferred();
  await mountQuestions({ readOnly: true, onAddToMessage: (q) => added.push(q) });
  await askQuestion("is it flaky?", watched.ask);
  await watched.answer({ answer: "Yes.", via: "fork", thread: "t-1" });
  expect([button("Add to message")?.disabled, page.container.querySelector<HTMLInputElement>(".side-question-reply-text")?.disabled, button("Copy")?.disabled]).toEqual([true, true, false]);
  await click("Close");
  expect([added, page.container.querySelector(".side-questions")]).toEqual([[], null]);

  const full = "x".repeat(MAX_COMPOSER_CHARS - 1);
  composerDrafts.set(draftKey(), full, "replace");
  await page.render(<Composer {...composer("claude", [])} />);
  const over = deferred();
  await askQuestion("which port?", over.ask);
  await over.answer({ answer: "5173.", via: "fork" });
  await click("Add to message");
  expect([composerDrafts.read(draftKey()).text, text().includes("The side conversation does not fit in the box")]).toEqual([full, true]);
});

it("takes a follow-up in the card's side conversation, keeps the earlier question above it, and lets the server throw the copy away on close", async () => {
  const answers = [deferred(), deferred()];
  const threads: (string | undefined)[] = [], closed: string[] = [];
  await mountQuestions();
  await act(async () => {
    sideQuestions.ask(key(), "what was the codeword?", (q, signal, thread) => { threads.push(thread); return answers[threads.length - 1]!.ask(q, signal, thread); }, (t) => closed.push(t));
  });
  expect(page.container.querySelector(".side-question-reply")).toBeNull();
  await answers[0]!.answer({ answer: "ZEBRA-42", via: "fork", thread: "t1" });
  const reply = page.container.querySelector<HTMLInputElement>(".side-question-reply-text")!;
  expect(reply.getAttribute("aria-label")).toBe("Ask a follow-up…");
  await page.type(reply, "and the colour?");
  await click("Send follow-up");
  expect([threads, page.container.querySelector(".side-question-earlier")?.textContent?.includes("ZEBRA-42"), text().includes("Asking the agent…"), button("Send follow-up")?.disabled])
    .toEqual([[undefined, "t1"], true, true, true]);
  await answers[1]!.answer({ answer: "TEAL", via: "fork", thread: "t1" });
  expect(page.container.querySelector(".side-question-answer")?.textContent).toContain("TEAL");
  await click("Close");
  expect(closed).toEqual(["t1"]);
});

it("handles closed follow-ups and hides the reply line at MAX_EXCHANGES", async () => {
  const answers = [deferred(), deferred()];
  let asked = 0;
  await mountQuestions();
  await askQuestion("which port?", (q, signal, thread) => answers[asked++]!.ask(q, signal, thread));
  await answers[0]!.answer({ answer: "7421", via: "fork", thread: "t2" });
  await act(async () => { sideQuestions.follow(key(), sideQuestions.read(key())[0]!.id, "and the API?"); });
  await answers[1]!.fail(new ApiError("/api/pane/side-question", 410, "This side conversation was closed.", "side_question_gone"));
  expect([page.container.querySelector('[role="alert"]')?.textContent, page.container.querySelector(".side-question-reply")])
    .toEqual(["This side conversation was closed. Ask again with /btw.", null]);

  await click("Close");
  let count = 0;
  await askQuestion("question 1", async () => { count++; return { answer: "answer", via: "fork", thread: "t3" }; });
  for (let i = 2; i <= MAX_EXCHANGES; i++) {
    await act(async () => { sideQuestions.follow(key(), sideQuestions.read(key())[0]!.id, `question ${i}`); });
  }
  expect([count, page.container.querySelector(".side-question-reply")]).toEqual([MAX_EXCHANGES, null]);
});
