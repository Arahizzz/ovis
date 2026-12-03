import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { act, createElement } from "react";
import { openPage, reactProps, type Page } from "../lib/page.fixture.ts";

import type { InteractivePrompt, PromptAnswer } from "../../shared/protocol.ts";
import { ApiError } from "../lib/api.ts";
import * as machineContext from "../lib/machineContext.tsx";
import * as settingsModule from "../lib/settings.ts";
import { PromptCard, type PromptCardProps } from "./PromptCard.tsx";

let page: Page;
beforeEach(() => { page = openPage(); });
afterEach(async () => { await page.close(); mock.restore(); });

const SERVER_ERR = () => new ApiError("herdr said no", 500, "internal_error", "internal_error");

async function mountCard(prompt: InteractivePrompt, props: Partial<PromptCardProps> = {}) {
  const sent: PromptAnswer[] = [];
  let pending: ((error?: unknown) => void) | null = null;
  spyOn(machineContext, "useMachineApi").mockReturnValue({
    answerPanePrompt: (answer: PromptAnswer) => {
      sent.push(answer);
      return new Promise<void>((resolve, reject) => { pending = (error) => { if (error !== undefined) reject(error); else resolve(); }; });
    },
  } as ReturnType<typeof machineContext.useMachineApi>);
  spyOn(settingsModule, "useSettings").mockReturnValue({
    settings: settingsModule.DEFAULT_SETTINGS, resolvedLanguage: "en",
  } as ReturnType<typeof settingsModule.useSettings>);
  const base: PromptCardProps = { paneId: "w1D:p1", prompt, onPromptChanged: () => {}, onAnswered: () => {}, ...props };
  await page.render(createElement(PromptCard, base));
  return {
    sent,
    root: () => page.container,
    settle: (error?: unknown) => act(async () => { pending!(error); }),
    update: (next: Partial<PromptCardProps>) => page.render(createElement(PromptCard, { ...base, ...next })),
  };
}

describe("a pending answer sends once, keeps its place, and offers Retry on failure (IS-056)", () => {
  const approval: InteractivePrompt = {
    id: "demo-approval", agent: "codex", kind: "approval", title: "Allow command?", question: "Allow command?",
    body: "git push origin feat/export-guard",
    options: [
      { label: "Yes", description: null },
      { label: "Yes, and don't ask again for git push", description: null },
      { label: "No, and tell Codex what to do differently", description: null },
    ],
    multi_select: false, custom_option_index: null,
  };

  it("sends one request for ten rapid clicks, keeps the status line in the header without adding a row at rest, and retries after a 500", async () => {
    const answered: boolean[] = [];
    const { sent, settle } = await mountCard(approval, { onAnswered: (toBox) => { answered.push(toBox); } });
    const options = () => [...page.container.querySelectorAll<HTMLButtonElement>('button[class^="prompt-card-option"]')];
    const status = () => page.one('header[class="prompt-card-header"] [role="status"]');
    expect([status().className, options().map((o) => o.disabled)]).toEqual(["prompt-card-status is-empty", [false, false, false]]);

    const first = options()[0]!;
    await act(async () => { for (let i = 0; i < 10; i++) first.click(); });
    expect([sent, options().map((o) => o.disabled), status().className, status().textContent?.includes("Sending your answer…")])
      .toEqual([[{ pane_id: "w1D:p1", prompt_id: "demo-approval", option_index: 0 }], [true, true, true], "prompt-card-status", true]);

    await settle(SERVER_ERR());
    const retry = page.one("button.prompt-card-retry");
    expect([options().map((o) => o.disabled), retry.textContent]).toEqual([[false, false, false], "Retry"]);

    await act(async () => { retry.click(); });
    expect(sent).toEqual([
      { pane_id: "w1D:p1", prompt_id: "demo-approval", option_index: 0 },
      { pane_id: "w1D:p1", prompt_id: "demo-approval", option_index: 0 },
    ]);
    await settle();
    expect(answered).toHaveLength(1);
  });

  it("after a failed typed answer is edited, never sends the old text: Retry goes and Send takes what the field shows", async () => {
    const freeForm: InteractivePrompt = {
      id: "demo-free", agent: "claude", kind: "question", title: "Which name?", question: "Which name?", body: null,
      options: [{ label: "Type something", description: null }], multi_select: false, custom_option_index: 0,
    };
    const { sent, settle } = await mountCard(freeForm);
    const field = () => page.one<HTMLInputElement>("input");
    const send = () => {
      const buttons = [...page.container.querySelectorAll("button")].filter((n) => n.textContent?.trim() === "Send");
      if (buttons.length !== 1) throw new Error("Expected one Send button");
      return buttons[0]!;
    };
    const retries = () => page.container.querySelectorAll<HTMLButtonElement>("button.prompt-card-retry");

    await page.type(field(), "first");
    await act(async () => { send().click(); });
    await settle(SERVER_ERR());
    expect(retries()).toHaveLength(1);

    await page.type(field(), "second");
    for (const retry of retries()) await act(async () => { retry.click(); });
    expect([sent.map((a) => a.custom_text), page.container.querySelectorAll('[role="alert"]').length]).toEqual([["first"], 1]);

    await act(async () => { send().click(); });
    expect(sent.map((a) => a.custom_text)).toEqual(["first", "second"]);
    await settle();
  });
});

describe("a failed answer's Retry never sends a selection the user has since changed", () => {
  const options = [{ label: "A", description: null }, { label: "B", description: null }, { label: "C", description: null }];

  it.each([
    [
      "Claude-style multi-select: A submitted and failed, then switched to B, sends B",
      { id: "multi", agent: "claude", kind: "question", title: "Pick", question: "Pick", body: null, options, multi_select: true, custom_option_index: null } as InteractivePrompt,
      "prompt-card-submit",
      (sent: PromptAnswer[]) => sent.map((a) => a.option_indices),
      [[0], [1]],
    ],
    [
      "pi-ask multi-select: a failed Next with A, then switched to B, carries B",
      { id: "pi-multi", agent: "pi", kind: "question", title: "Pick", question: "Pick", body: null, options, multi_select: true, custom_option_index: null, checks_with_text: true, drafts_saved: true, can_step_next: true } as InteractivePrompt,
      "prompt-card-next",
      (sent: PromptAnswer[]) => sent.map((a) => [a.step_next, a.draft?.option_indices]),
      [[true, [0]], [true, [1]]],
    ],
  ])("%s", async (_name, prompt, btnClass, extract, expected) => {
    const { sent, root, settle } = await mountCard(prompt);
    const checkboxes = () => root().querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    const btn = (cls: string) => root().querySelectorAll<HTMLButtonElement>(`button.${cls}`);
    await act(async () => { checkboxes()[0]!.click(); });
    await act(async () => { btn(btnClass)[0]!.click(); });
    await settle(SERVER_ERR());
    expect(btn("prompt-card-retry")).toHaveLength(1);

    await act(async () => { checkboxes()[0]!.click(); });
    await act(async () => { checkboxes()[1]!.click(); });
    for (const retry of btn("prompt-card-retry")) await act(async () => { retry.click(); });
    await act(async () => { btn(btnClass)[0]!.click(); });
    expect(extract(sent)).toEqual(expected);
    await settle();
  });
});

describe("a device that may only watch sees the card's answers as unavailable and sends none", () => {
  const REASON = "This device can only watch.";
  const prompts: InteractivePrompt[] = [
    {
      id: "watch-approval", agent: "codex", kind: "approval", title: "Allow command?", question: "Allow command?", body: "git push origin feat/export-guard",
      options: [{ label: "Yes", description: null }, { label: "No, and tell Codex what to do differently", description: null }],
      multi_select: false, custom_option_index: null,
    },
    {
      id: "watch-form", agent: "pi", kind: "question", title: "Pick", question: "Pick", body: null,
      options: [{ label: "A", description: null }, { label: "B", description: null }, { label: "Type something", description: null }],
      multi_select: true, custom_option_index: 2, checks_with_text: true, can_step_next: true, optional: true,
    },
  ];

  it.each(prompts.map((p) => [p.id, p] as const))("%s", async (_id, prompt) => {
    const { sent, root } = await mountCard(prompt, { watching: true });
    const controls = [...root().querySelectorAll<HTMLButtonElement | HTMLInputElement>('button:not([class="prompt-card-fold"]), input:not([class="prompt-card-fold"])')];
    expect(controls.length).toBeGreaterThan(1);
    expect(controls.filter((n) => !n.disabled).map((n) => n.className)).toEqual([]);
    const reason = page.one("p.prompt-card-hint[id]");
    expect(reason.textContent === REASON && reason.id).toBeTruthy();
    const answers = controls.filter((n) => n.tagName === "BUTTON");
    expect([
      answers.map((n) => n.title),
      answers.filter((n) => !String(n.getAttribute("aria-describedby")).split(" ").includes(reason.id)),
      page.one<HTMLButtonElement>('[class="prompt-card-fold"]').disabled,
    ]).toEqual([answers.map(() => REASON), [], false]);
    for (const button of answers) {
      await act(async () => { button.dispatchEvent(new page.window.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as MouseEvent); });
      await act(async () => {
        const { onClick } = reactProps(button);
        if (typeof onClick !== "function") throw new TypeError("Missing answer handler");
        onClick({ nativeEvent: new page.window.MouseEvent("click"), currentTarget: button });
      });
    }
    expect(sent).toEqual([]);
  });

  it("takes the device's permission as it is now: answers come back when it may drive again, and go when it may only watch", async () => {
    const { sent, root, update } = await mountCard(prompts[0]!, { watching: true });
    const option = () => root().querySelectorAll<HTMLButtonElement>('button[class^="prompt-card-option"]')[0]!;
    const reasons = () => [...root().querySelectorAll("p")].filter((n) => n.textContent === REASON).length;
    expect([option().disabled, reasons()]).toEqual([true, 1]);
    await update({ watching: false });
    expect([option().disabled, option().getAttribute("title"), reasons()]).toEqual([false, null, 0]);
    await update({ watching: true });
    expect([option().disabled, reasons()]).toEqual([true, 1]);
    await update({ watching: false });
    await act(async () => { option().click(); });
    expect(sent.map((a) => a.option_index)).toEqual([0]);
  });
});
