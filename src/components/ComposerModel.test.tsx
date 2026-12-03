import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from "bun:test";
import { act } from "react";

import type { PaneModelState } from "../../shared/pane-model.ts";
import type { ConversationMetadata } from "../../shared/protocol.ts";
import * as api from "../lib/api.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { CHANGE_DEADLINE_MS, ModelSwitch, reportedModelName, rowNames, usePaneModel } from "./ComposerModel.tsx";

const PANE = "w9:p1";
const NINE = ["Opus 5.5", "Sonnet 5", "Haiku 5", "Opus 5", "Sonnet 4.8", "Opus 4.7", "Haiku 4.6", "Sonnet 4.6", "Opus 4.5"].map((label) => ({ id: label.toLowerCase().replaceAll(" ", "-"), label }));

it("draws a Claude model's row without the maker's word its mark shows, unless two rows would then read the same", () => {
  const names = rowNames([{ id: "team/claude-opus-4-7", label: "Claude Opus 4.7" }, { id: "team/claude-sonnet-4-5", label: "Claude Sonnet 4.5" }, { id: "other/claude-sonnet-4-5", label: "Sonnet 4.5" },
    { id: "gpt-6-sol", label: "GPT-6-Sol" }, { id: "claude-x", label: "Claude" }]);
  expect([...names.values()]).toEqual(["Opus 4.7", "Claude Sonnet 4.5", "Sonnet 4.5", "GPT-6-Sol", "Claude"]);
});

it.each([
  ["by the name known for its id", "claude-opus-5-5", "Opus 5.5"],
  ["by the name the agent lists it by, where the agent spells it with its provider and no name is known for the id", "axwith/gpt-6.1-terra", "GPT-6.1 Terra (axwith)"],
  ["by its id as received, where the agent lists no such model", "other/model", "other/model"],
  ["by its id as received, where two providers' models end in that id", "shared-9", "shared-9"],
] as const)("the pill names a model the conversation reports %s", (_name, id, name) => {
  const offered = [{ id: "team/claude-opus-5-5", label: "Claude Opus 5.5" }, { id: "teamproxy/axwith/gpt-6.1-terra", label: "GPT-6.1 Terra (axwith)" }, { id: "one/shared-9", label: "Shared 9 (one)" }, { id: "two/shared-9", label: "Shared 9 (two)" }];
  expect(reportedModelName(id, offered).text).toBe(name);
});

describe("the composer's model switch", () => {
  let page: Page;
  let agent: PaneModelState;
  let takesChange: boolean;
  let reports: ConversationMetadata | null;
  let refuses: string | null;
  let noControl: { code: string; message: string };
  let readHolds: Promise<void> | null;
  let holds: Promise<void> | null;
  let changes: number;
  let breaks: boolean;
  let reads: number;

  function Pill({ kind, status }: { kind: string; status: string }) {
    const control = usePaneModel(PANE, kind, reports, true, status);
    return <ModelSwitch control={control}>{`${control.shown.model ?? "none"} ${control.shown.effort ?? "none"}`}</ModelSwitch>;
  }

  beforeEach(() => {
    page = openPage();
    page.window.innerWidth = 1280;
    page.window.innerHeight = 900;
    window.requestAnimationFrame = () => 0;
    window.cancelAnimationFrame = () => {};
    agent = {
      via: "acp",
      models: [{ id: "opus", label: "Opus 5.5" }, { id: "sonnet", label: "Sonnet 5" }],
      efforts: [{ id: "low", label: "low" }, { id: "high", label: "high" }],
      current: { model: "opus", effort: "high" },
    };
    takesChange = true;
    noControl = { code: "no_model_control", message: "This pane's agent takes no model change from here" };
    reports = null; refuses = null; holds = null; readHolds = null; changes = 0; breaks = false; reads = 0;
    spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      const { pathname } = new URL(input instanceof Request ? input.url : String(input), "http://localhost/");
      if (pathname !== "/api/pane/model") return new Response(null, { status: 404 });
      if (init?.method !== "POST") {
        reads += 1;
        const asked = structuredClone(agent);
        await readHolds;
        if (!takesChange) return Response.json({ error: noControl }, { status: 404 });
        if (readHolds !== null) return Response.json(asked);
        return breaks ? Response.json({ error: { code: "internal", message: "the server could not ask the agent" } }, { status: 500 }) : Response.json(agent);
      }
      if (!takesChange) return Response.json({ error: noControl }, { status: 404 });
      changes += 1;
      await holds;
      if (refuses !== null) return Response.json({ error: { code: "model_change_failed", message: refuses } }, { status: 409 });
      const { pane_id: _, ...change } = JSON.parse(String(init.body)) as { pane_id: string; model?: string; effort?: string };
      agent = { ...agent, current: { ...agent.current, ...change } };
      return Response.json({ ...agent, applied: true });
    }, { preconnect: globalThis.fetch.preconnect }));
  });

  afterEach(async () => { await page.close(); mock.restore(); });

  async function until(done: () => boolean): Promise<void> {
    for (let turn = 0; turn < 200 && !done(); turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    if (!done()) throw new Error("what the test waits for never came");
  }
  const deferred = () => { let resolve!: () => void; return { promise: new Promise<void>((r) => { resolve = r; }), resolve }; };
  async function withFakeTimers(run: () => Promise<void>) { jest.useFakeTimers(); try { await run(); } finally { jest.useRealTimers(); } }
  const press = (node: HTMLElement | null | undefined) => { if (!node) throw new Error("nothing to press"); return act(async () => { node.click(); }); };
  const keyDown = (target: Element | null, key: string, init: { isComposing?: boolean; shiftKey?: boolean } = {}) => act(async () => {
    target?.dispatchEvent(new page.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }) as unknown as Event);
  });
  const menu = () => document.querySelector<HTMLElement>(".composer-model-menu");
  const all = (selector: string) => [...(menu()?.querySelectorAll<HTMLElement>(selector) ?? [])];
  const models = () => all('.composer-model-models [role="menuitemradio"]');
  const efforts = () => all('.composer-model-efforts [role="menuitemradio"]');
  const names = (rows: HTMLElement[]) => rows.map((row) => row.textContent);
  const checks = (rows: HTMLElement[]) => rows.map((row) => [row.textContent, row.getAttribute("aria-checked")]);
  const field = () => all("input")[0] as HTMLInputElement;
  const more = () => all(".composer-model-more")[0];
  const switches = () => page.container.querySelectorAll(".composer-model-switch").length;
  const pill = () => page.one(".composer-model-switch");
  const spinners = () => pill().querySelectorAll(".composer-model-switch-spinner").length;

  const renderPill = (status = "idle", kind = "claude") => page.render(<SettingsProvider><Pill kind={kind} status={status} /></SettingsProvider>);
  async function show(status = "idle", kind = "claude") { await renderPill(status, kind); await until(() => switches() === (takesChange ? 1 : 0)); }
  async function reopen() { await press(pill()); await until(() => menu() !== null); }
  async function open(at?: DOMRect, kind?: string) { await show("idle", kind); if (at) pill().getBoundingClientRect = () => at; await reopen(); }
  async function openTerminalOnly(kind: string, message: string) {
    takesChange = false; noControl = { code: "model_in_terminal", message };
    await renderPill("idle", kind); await until(() => switches() === 1); await reopen();
  }

  it("lists models and efforts with checks, unlisted current first, agent marks, Default badge, Claude footnote, and omits empty efforts", async () => {
    await open(undefined, "codex");
    expect([checks(models()), checks(efforts())]).toEqual([[["Opus 5.5", "true"], ["Sonnet 5", "false"]], [["low", "false"], ["high", "true"]]]);
    expect([models().map((r) => r.querySelectorAll('[aria-hidden="true"] .agent-mark.codex').length), efforts().map((r) => r.querySelectorAll(".agent-mark").length)]).toEqual([[1, 1], [0, 0]]);

    await page.render(null);
    agent = { ...agent, via: "claude", current: { model: "axwith/gpt-6-luna", effort: "high" }, efforts: [{ id: "low", label: "low" }, { id: "medium", label: "medium", default: true }, { id: "high", label: "high" }] };
    await open();
    expect(checks(models())).toEqual([["axwith/gpt-6-luna", "true"], ["Opus 5.5", "false"], ["Sonnet 5", "false"]]);
    expect(efforts().map((r) => [r.querySelector(".menu-item-main")?.textContent, r.querySelector(".composer-model-default")?.textContent ?? null, r.classList.contains("is-default")]))
      .toEqual([["low", null, false], ["medium", "Default", true], ["high", null, false]]);
    expect(all(".composer-model-foot").map((n) => n.textContent)).toEqual(["Claude Code may also keep what you pick as its default for new sessions."]);

    await page.render(null);
    agent = { ...agent, efforts: [], current: { model: "opus", effort: null } };
    await open();
    expect([names(models()), all(".composer-model-efforts").length]).toEqual([["Opus 5.5", "Sonnet 5"], 0]);
  });

  it("renders plain words when nothing is choosable or no_model_control, keeps button on failed read, and resets on agent change", async () => {
    await show();
    agent = { ...agent, models: [{ id: "opus", label: "Opus 5.5" }], efforts: [] };
    await renderPill("working");
    await until(() => switches() === 0);
    expect(page.one(".composer-model-info").tagName).toBe("SPAN");

    await page.render(null);
    agent = { via: "acp", models: [{ id: "opus", label: "Opus 5.5" }, { id: "sonnet", label: "Sonnet 5" }], efforts: [{ id: "low", label: "low" }, { id: "high", label: "high" }], current: { model: "opus", effort: "high" } };
    reports = { model: "claude-opus-5-5", reasoning_effort: "high" };
    await show();
    breaks = true;
    const read = spyOn(api, "fetchPaneModel");
    await renderPill("working");
    await until(() => read.mock.results.length > 0);
    await act(async () => { await (read.mock.results[0]!.value as Promise<unknown>).catch(() => {}); });
    expect(switches()).toBe(1);

    breaks = false; takesChange = false;
    await show("idle");
    const words = page.one(".composer-model-info");
    expect([words.tagName, words.textContent, page.container.querySelectorAll("button, svg, [aria-haspopup]").length]).toEqual(["SPAN", "claude-opus-5-5 high", 0]);
    await press(words);
    expect(menu()).toBeNull();

    await page.render(null);
    reports = null; takesChange = true;
    await open();
    await press(models()[1]);
    await until(() => pill().textContent === "sonnet high");
    takesChange = false;
    await show("idle", "codex");
    expect(page.one(".composer-model-info").textContent).toBe("none none");
  });

  it("filters long lists by name/id, takes first match on Enter, leaves IME Escape alone, and expands Show more with focus", async () => {
    await open();
    expect(all("input").length).toBe(0);
    await press(pill());
    agent = { ...agent, models: NINE, current: { model: NINE[0]!.id, effort: "high" } };
    await show("working");
    await reopen();
    await page.type(field(), "son 4");
    expect(names(models())).toEqual(["Sonnet 4.8", "Sonnet 4.6"]);
    await page.type(field(), "opus-4");
    expect(names(models())).toEqual(["Opus 4.7", "Opus 4.5"]);
    await page.type(field(), "zzz");
    expect([models().length, all('.composer-model-models [role="status"]').length]).toEqual([0, 1]);
    await keyDown(field(), "Escape", { isComposing: true });
    expect(menu()).not.toBeNull();
    await keyDown(field(), "Escape", { isComposing: false });
    expect(menu()).toBeNull();

    await reopen();
    more()?.focus();
    await press(more());
    expect([names(models()), all(".composer-model-more").length, document.activeElement?.textContent]).toEqual([NINE.map((m) => m.label), 0, "Haiku 4.6"]);
    await page.type(field(), "son");
    await keyDown(field(), "Enter");
    await until(() => pill().textContent === "sonnet-5 high");
  });

  it.each([
    ["seven models whole, where Show more would hide a single row", 7, "opus-5.5", 7, 0],
    ["the first six of a longer list over Show more", 9, "opus-5.5", 6, 1],
    ["a longer list whole when the model in force lies past the sixth row", 9, "sonnet-4.6", 9, 0],
  ] as const)("lists %s", async (_name, count, current, shown, folded) => {
    agent = { ...agent, models: NINE.slice(0, count), current: { model: current, effort: "high" } };
    await open();
    expect([models().length, all(".composer-model-more").length]).toEqual([shown, folded]);
  });

  it.each([
    ["model change", () => models()[1], "sonnet high", 1],
    ["effort change", () => efforts()[0], "opus low", 1],
    ["same model no-op", () => models()[0], "opus high", 0],
    ["same effort no-op", () => efforts()[1], "opus high", 0],
  ] as const)("menu pick (%s) updates pill if changed and closes", async (_what, row, runs, expectedChanges) => {
    await open();
    await press(row());
    await until(() => pill().textContent === runs && changes === expectedChanges);
    expect(menu()).toBeNull();
  });

  it("preserves conversation/confirmed model naming across effort changes and returning to reported model", async () => {
    reports = { model: "claude-opus-5-5", reasoning_effort: "high" };
    await open();
    await press(efforts()[0]);
    await until(() => pill().getAttribute("aria-busy") === null && changes === 1);
    expect(pill().textContent).toBe("claude-opus-5-5 low");

    await page.render(null);
    changes = 0; reports = { model: "opus", reasoning_effort: "high" };
    agent = { ...agent, current: { model: "opus", effort: "high" } };
    await open();
    await press(models()[1]);
    await until(() => pill().textContent === "sonnet high");
    await reopen();
    await press(efforts()[0]);
    await until(() => pill().getAttribute("aria-busy") === null && changes === 2);
    expect(pill().textContent).toBe("sonnet low");

    await page.render(null);
    changes = 0;
    agent = { ...agent, models: [{ id: "team/claude-opus-5-5", label: "Claude Opus 5.5" }, { id: "team/claude-sonnet-5", label: "Claude Sonnet 5" }], current: { model: "team/claude-opus-5-5", effort: "high" } };
    reports = { model: "claude-opus-5-5", reasoning_effort: "high" };
    await open();
    await press(models()[1]);
    await until(() => pill().textContent === "team/claude-sonnet-5 high");
    await reopen();
    await press(models()[0]);
    await until(() => pill().getAttribute("aria-busy") === null && changes === 2);
    expect(pill().textContent).toBe("claude-opus-5-5 high");
  });

  it.each([
    ["OmO", "omo", "claude", [{ id: "team/claude-opus-5-5", label: "Claude Opus 5.5" }, { id: "team/claude-sonnet-5", label: "Claude Sonnet 5" }], "team/claude-opus-5-5", "claude-sonnet-5 high"],
    ["plain pi", "pi", "pi", [{ id: "anthropic/claude-opus-5-5", label: "Claude Opus 5.5" }, { id: "ollama/org/qwen:7b", label: "org/qwen:7b" }], "anthropic/claude-opus-5-5", "org/qwen:7b high"],
  ] as const)("shows the model a %s agent answers with without the provider prefix", async (_name, via, kind, list, currentModel, expected) => {
    agent = { ...agent, via, models: [...list], current: { model: currentModel, effort: "high" } };
    reports = { model: "claude-opus-5-5", reasoning_effort: "high" };
    await open(undefined, kind);
    await press(models()[1]);
    await until(() => pill().getAttribute("aria-busy") === null && changes === 1);
    expect(pill().textContent).toBe(expected);
  });

  it("lists a plain pi's models and thinking levels as its extension answers them, and takes a level from them", async () => {
    agent = { via: "pi", models: [{ id: "anthropic/claude-sonnet-5", label: "Claude Sonnet 5" }, { id: "ollama/org/qwen:7b", label: "org/qwen:7b" }], efforts: ["off", "low", "high"].map((id) => ({ id, label: id })), current: { model: "anthropic/claude-sonnet-5", effort: "low" } };
    reports = { model: "claude-sonnet-5", reasoning_effort: "low" };
    await open(undefined, "pi");
    expect([checks(models()), checks(efforts())]).toEqual([[["Sonnet 5", "true"], ["org/qwen:7b", "false"]], [["off", "false"], ["low", "true"], ["high", "false"]]]);
    await press(efforts()[2]);
    await until(() => pill().getAttribute("aria-busy") === null && changes === 1);
    expect(pill().textContent).toBe("claude-sonnet-5 high");
  });

  it("shows busy immediately, draws spinner after 1s or on busy click, and frees the next agent", async () => {
    const wait = deferred();
    holds = wait.promise;
    await open();
    await withFakeTimers(async () => {
      await press(models()[1]);
      expect([pill().getAttribute("aria-busy"), pill().querySelectorAll(".visually-hidden").length, spinners()]).toEqual(["true", 1, 0]);
      await act(async () => { jest.advanceTimersByTime(999); });
      expect(spinners()).toBe(0);
      await act(async () => { jest.advanceTimersByTime(1); });
      expect(spinners()).toBe(1);
    });
    wait.resolve();
    await until(() => pill().textContent === "sonnet high");

    const wait2 = deferred();
    holds = wait2.promise;
    await reopen();
    await press(models()[0]);
    await until(() => pill().getAttribute("aria-busy") === "true");
    const before = spinners();
    await press(pill());
    expect([menu(), before, spinners()]).toEqual([null, 0, 1]);
    wait2.resolve();
    await until(() => pill().textContent === "opus high");

    holds = new Promise<void>(() => {});
    await reopen();
    await press(models()[1]);
    await until(() => pill().getAttribute("aria-busy") === "true");
    await show("idle", "codex");
    await until(() => pill().getAttribute("aria-busy") === null);
    await reopen();
  });

  it("shows refusal alert until panel closes, handles initial read failure + Try again, and re-reads terminal-only agents on reopen", async () => {
    refuses = "Codex refused the change";
    await open();
    await press(models()[1]);
    await until(() => pill().classList.contains("is-failed"));
    await reopen();
    expect([all(".composer-model-refused")[0]?.textContent, pill().classList.contains("is-failed")]).toEqual(["Codex refused the change", true]);
    await press(pill());
    expect([menu(), pill().classList.contains("is-failed")]).toEqual([null, false]);

    await page.render(null);
    refuses = null; breaks = true;
    await show();
    await until(() => page.container.querySelector(".composer-model-switch.is-failed") !== null);
    await reopen();
    expect([all(".composer-model-note")[0]?.textContent, models().length]).toEqual(["Could not read the agent's models: the server could not ask the agent", 0]);
    breaks = false;
    await press(all(".composer-model-retry")[0]);
    await until(() => !pill().classList.contains("is-failed"));
    await press(pill());
    await until(() => models().length === 2);

    await page.render(null);
    const msg = "omp lists its models only by refreshing its sign-in: pick one in its terminal with /model";
    await openTerminalOnly("omp", msg);
    expect([all(".composer-model-note")[0]?.textContent, all(".menu-item").length, pill().classList.contains("is-failed")]).toEqual([msg, 0, false]);
    await press(pill());
    await until(() => menu() === null);
    takesChange = true;
    const before = reads;
    await press(pill());
    await until(() => models().length === 2);
    expect(reads).toBe(before + 1);
  });

  it("moves within parts with arrows and between models and levels with Tab", async () => {
    await open();
    models()[0]!.focus();
    const reached: Array<string | null | undefined> = [];
    for (const [name, shiftKey] of [["ArrowDown"], ["Tab"], ["ArrowLeft"], ["ArrowRight"], ["Tab", true], ["ArrowUp"]] as const) {
      await keyDown(document.activeElement, name, { shiftKey: Boolean(shiftKey) });
      reached.push(document.activeElement?.tagName === "INPUT" ? "field" : document.activeElement?.textContent);
    }
    expect(reached).toEqual(["Sonnet 5", "high", "low", "high", "Opus 5.5", "Sonnet 5"]);
  });

  it.each([
    ["above a pill low on the screen", 800, { bottom: "104px", top: "" }],
    ["below a pill high on it", 40, { top: "78px", bottom: "" }],
  ] as const)("hangs from the pill's edge, %s", async (_name, y, edge) => {
    await open(new page.window.DOMRect(1000, y, 100, 34));
    expect({ top: menu()?.style.top, bottom: menu()?.style.bottom }).toEqual(edge);
  });

  it("times out an unanswered change, re-reads, and ignores late answer when a newer change is in flight", async () => {
    const first = deferred();
    holds = first.promise;
    const posts = spyOn(api, "changePaneModel");
    await open();
    let before = 0;
    await withFakeTimers(async () => {
      await press(models()[1]);
      before = reads;
      await act(async () => { jest.advanceTimersByTime(CHANGE_DEADLINE_MS); });
      expect([pill().getAttribute("aria-busy"), pill().classList.contains("is-failed"), pill().title]).toEqual([null, true, "The agent did not answer in time. Check its terminal."]);
    });
    await until(() => reads > before);
    const second = deferred();
    holds = second.promise;
    await reopen();
    await press(efforts()[0]);
    await until(() => changes === 2 && pill().getAttribute("aria-busy") === "true");
    first.resolve();
    await act(async () => { await (posts.mock.results[0]!.value as Promise<unknown>).finally(() => {}).then(() => {}, () => {}); });
    expect(pill().getAttribute("aria-busy")).toBe("true");
    second.resolve();
    await until(() => pill().getAttribute("aria-busy") === null);
    expect(pill().textContent).toBe("sonnet low");
  });

  it.each(["stale-read", "failing-read"] as const)("keeps what a change confirmed when an earlier read settles after it (%s)", async (mode) => {
    await open();
    const readWait = deferred();
    const read = spyOn(api, "fetchPaneModel");
    if (mode === "stale-read") {
      const changeWait = deferred();
      holds = changeWait.promise;
      await press(models()[1]);
      await until(() => changes === 1);
      readHolds = readWait.promise;
      const before = reads;
      await renderPill("working");
      await until(() => reads > before);
      changeWait.resolve();
      await until(() => pill().textContent === "sonnet high");
    } else {
      readHolds = readWait.promise;
      await renderPill("working");
      await until(() => read.mock.results.length > 0);
      await press(models()[1]);
      await until(() => pill().textContent === "sonnet high");
      takesChange = false;
      noControl = { code: "model_in_terminal", message: "pick one in its terminal" };
    }
    readWait.resolve();
    await act(async () => { await (read.mock.results.at(-1)!.value as Promise<unknown>).then(() => {}, () => {}); });
    await reopen();
    expect([checks(models()), all(".composer-model-note").length]).toEqual([[["Opus 5.5", "false"], ["Sonnet 5", "true"]], 0]);
  });

  it("renders a phone bottom sheet with focus hold, Tab wrap, and scrim close", async () => {
    page.window.innerWidth = 390;
    let frames = 0;
    window.requestAnimationFrame = (frame: FrameRequestCallback) => { if (frames++ === 0) frame(0); return 0; };
    await openTerminalOnly("omp", "pick one in its terminal");
    await until(() => document.activeElement === menu());

    await page.render(null);
    takesChange = true;
    window.requestAnimationFrame = () => 0;
    await open();
    expect([menu()?.classList.contains("row-sheet"), document.querySelectorAll(".modal-scrim .row-sheet-grip").length]).toEqual([true, 1]);
    efforts()[1]!.focus();
    await keyDown(document.activeElement, "Tab");
    expect(document.activeElement?.textContent).toBe("Opus 5.5");
    const scrim = document.querySelector<HTMLElement>(".modal-scrim")!;
    await act(async () => {
      scrim.dispatchEvent(new page.window.PointerEvent("pointerdown", { bubbles: true }) as unknown as Event);
      scrim.click();
    });
    expect(menu()).toBeNull();
  });
});
