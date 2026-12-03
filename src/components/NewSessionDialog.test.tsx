import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { act, createElement } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { stubProperties } from "../lib/test-helpers.ts";
import { SettingsProvider, useSettings, type Settings } from "../lib/settings.ts";
import { clearNewSessionDrafts, NewSessionDialog, type NewSessionDialogProps } from "./NewSessionDialog.tsx";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const mockFetch = (fn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) =>
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(fn, { preconnect: globalThis.fetch.preconnect }));
const CLAUDE_CODEX = [{ kind: "claude", label: "Claude Code" }, { kind: "codex", label: "Codex" }];
const CLAUDE_PREFILL = { cwd: null, name: null, agent: "claude" } as const;

describe("NewSessionDialog", () => {
  let page: Page;

  beforeEach(() => {
    page = openPage("https://ovis.example/");
    stubProperties(page.window.navigator, { languages: ["en"] });
    stubProperties(page.window, { innerWidth: 1280 });
    page.mirrorGlobals(["Element", "HTMLElement", "ResizeObserver"]);
  });

  afterEach(async () => {
    clearNewSessionDrafts();
    mock.restore();
    await page.close();
  });

  const renderDialog = (over: Partial<NewSessionDialogProps> = {}, extraChild?: ReturnType<typeof createElement>) => {
    const dialog = createElement(NewSessionDialog, { key: "dialog", open: true, defaultCwd: "/home/u", onClose: () => undefined, onCreated: () => undefined, ...over });
    return page.render(createElement(SettingsProvider, { children: extraChild ? [extraChild, dialog] : dialog }));
  };

  const field = (id: string) => page.one<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(`#${id}`);
  const submit = () => act(async () => {
    page.one("form").dispatchEvent(new page.window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
  });
  const select = (el: HTMLSelectElement, value: string) => act(async () => {
    el.value = value;
    el.dispatchEvent(new page.window.Event("change", { bubbles: true }) as unknown as Event);
  });
  const pick = async (label: string) => {
    await act(async () => page.one('[role="combobox"][aria-labelledby="new-session-agent"]').click());
    const option = [...page.container.querySelectorAll<HTMLElement>('[role="option"]')].find((i) => i.querySelector(".menu-item-main")?.textContent === label);
    if (!option) throw new Error(`Missing agent option ${label}`);
    await act(async () => option.click());
  };

  const mockCreate = (agents: unknown[] = CLAUDE_CODEX, extra: Record<string, unknown> = {}) => {
    const bodies: unknown[] = [];
    mockFetch(async (input, init) => {
      if (String(input).includes("workspace/create")) { bodies.push(JSON.parse(String(init?.body))); return json({ workspace_id: "w9", pane_id: "w9:p1", ...extra }); }
      return json({ agents });
    });
    return bodies;
  };
  const modelAndEffort = () => [field("new-session-model").value, field("new-session-effort").value];

  it("opens and closes while it stays mounted", async () => {
    mockFetch(async () => json({ agents: [] }));
    await renderDialog({ open: false });
    await renderDialog({ open: true });
    expect(page.container.childNodes.length).toBeGreaterThan(0);
    await renderDialog({ open: false });
    expect(page.container.childNodes).toHaveLength(0);
  });

  it("offers the named groups, starts on the folder's last one, and puts the new pane in the group picked (#2431)", async () => {
    mockCreate([]);
    page.window.localStorage.setItem("ovis:settings", JSON.stringify({ agentNamedGroups: true, agentGroupNames: ["Agents", "Tasks"] }));
    page.window.localStorage.setItem("ovis:agent-group-by-folder", JSON.stringify({ "local\n/home/u": "Tasks" }));
    const created: string[] = [];
    await renderDialog({ onCreated: (paneId) => { created.push(paneId); } });
    const group = page.one<HTMLSelectElement>("#new-session-group");
    expect([group.value, [...group.options].map((o) => o.value)]).toEqual(["Tasks", ["", "Agents", "Tasks"]]);
    await select(group, "Agents");
    await submit();
    expect([created, JSON.parse(page.window.localStorage.getItem("ovis:settings")!).agentGroupOf, JSON.parse(page.window.localStorage.getItem("ovis:agent-group-by-folder")!)])
      .toEqual([["w9:p1"], { "local:w9:p1": "Agents" }, { "local\n/home/u": "Agents" }]);
  });

  it("clears a gone pane's group on No group, prunes gone panes, and hides group select when off (#2431)", async () => {
    mockCreate([]);
    page.window.localStorage.setItem("ovis:settings", JSON.stringify({ agentNamedGroups: true, agentGroupNames: ["Tasks"], agentGroupOf: { "local:w9:p1": "Tasks", "local:gone": "Tasks", "local:live": "Tasks" } }));
    await renderDialog({ groupKept: () => new Set(["local:live"]) });
    expect(field("new-session-group").value).toBe("");
    await submit();
    expect(JSON.parse(page.window.localStorage.getItem("ovis:settings")!).agentGroupOf).toEqual({ "local:live": "Tasks" });

    await page.render(null);
    page.window.localStorage.setItem("ovis:settings", JSON.stringify({ agentNamedGroups: false, agentGroupNames: ["Agents"] }));
    await renderDialog();
    expect(page.container.querySelectorAll("#new-session-group")).toHaveLength(0);
  });

  it("fills model/effort from Settings > Agents, handles unset/live updates, and carries reader-picked levels", async () => {
    const bodies = mockCreate([...CLAUDE_CODEX, { kind: "omp", label: "OMP" }], { agent_started: true });
    page.window.localStorage.setItem("ovis:settings", JSON.stringify({ claudeLaunchModel: "opus", claudeLaunchEffort: "high", codexLaunchEffort: "xhigh" }));
    await renderDialog({ prefill: CLAUDE_PREFILL });
    expect(modelAndEffort()).toEqual(["opus", "high"]);
    await pick("Codex");
    expect(modelAndEffort()).toEqual(["", "xhigh"]);
    await page.type(page.one<HTMLInputElement>("#new-session-model"), "gpt-5-codex");
    await submit();
    expect(bodies).toHaveLength(1);
    expect((bodies[0] as { agent: unknown }).agent).toEqual({ kind: "codex", args: ["--model", "gpt-5-codex", "-c", "model_reasoning_effort=xhigh"] });

    // Unset settings: starts each agent on its own model/effort.
    await page.render(null);
    clearNewSessionDrafts();
    page.window.localStorage.clear();
    const unsetBodies = mockCreate(CLAUDE_CODEX, { agent_started: true });
    await renderDialog({ prefill: CLAUDE_PREFILL });
    const effort = () => page.one<HTMLSelectElement>("#new-session-effort");
    expect(modelAndEffort()).toEqual(["", ""]);
    await pick("Codex");
    await select(effort(), "ultra");
    expect(effort().value).toBe("ultra");
    await pick("Claude Code");
    expect([effort().value, page.one<HTMLButtonElement>('button[type="submit"]').disabled]).toEqual(["", false]);
    await submit();
    expect((unsetBodies[0] as { agent: unknown }).agent).toEqual({ kind: "claude" });

    // Carries reader-picked effort across agents (even equal to setting), never the setting itself.
    await page.render(null);
    clearNewSessionDrafts();
    page.window.localStorage.setItem("ovis:settings", JSON.stringify({ claudeLaunchEffort: "high" }));
    await renderDialog({ prefill: CLAUDE_PREFILL });
    await pick("Codex");
    expect([effort().value, page.one<HTMLButtonElement>('button[type="submit"]').disabled]).toEqual(["", false]);
    await pick("Claude Code");
    expect(effort().value).toBe("high");
    await select(effort(), "max");
    await select(effort(), "high");
    await pick("Codex");
    expect(effort().value).toBe("high");

    // Settings updated after open fill untouched fields and preserve reader edits.
    await page.render(null);
    clearNewSessionDrafts();
    page.window.localStorage.clear();
    let update: (patch: Partial<Settings>) => void = () => undefined;
    const Grab = () => { update = useSettings().update; return null; };
    await renderDialog({ prefill: CLAUDE_PREFILL }, createElement(Grab, { key: "grab" }));
    expect(modelAndEffort()).toEqual(["", ""]);
    await act(async () => { update({ claudeLaunchModel: "opus", claudeLaunchEffort: "high" }); });
    expect(modelAndEffort()).toEqual(["opus", "high"]);
    await page.type(page.one<HTMLInputElement>("#new-session-model"), "sonnet");
    await act(async () => { update({ claudeLaunchModel: "haiku", claudeLaunchEffort: "max" }); });
    expect(modelAndEffort()).toEqual(["sonnet", "max"]);
  });

  it("restores typed fields after dismiss, clears on Cancel, and scopes drafts per server (G-005)", async () => {
    mockFetch(async () => json({ agents: [CLAUDE_CODEX[0]] }));
    const reopen = async (serverId?: string) => {
      await renderDialog({ open: false, prefill: CLAUDE_PREFILL });
      if (serverId) page.window.history.replaceState(null, "", `/s/${serverId.repeat(32)}/`);
      await renderDialog({ open: true, prefill: CLAUDE_PREFILL });
    };
    const cwdAndPrompt = () => [field("new-session-cwd").value, field("new-session-prompt").value];
    await renderDialog({ prefill: CLAUDE_PREFILL });
    await page.type(page.one<HTMLInputElement>("#new-session-cwd"), "/home/u/custom-dir");
    await page.type(page.one<HTMLInputElement>('[placeholder="custom-dir"]'), "AUDIT-UNSAVED-NAME");
    await page.type(page.one<HTMLTextAreaElement>("#new-session-prompt"), "First draft prompt");
    await reopen();
    expect([...cwdAndPrompt(), page.one<HTMLInputElement>('[placeholder="custom-dir"]').value]).toEqual(["/home/u/custom-dir", "First draft prompt", "AUDIT-UNSAVED-NAME"]);
    const cancelBtn = [...page.container.querySelectorAll("button")].find((b) => b.textContent === "Cancel");
    if (!cancelBtn) throw new Error("Missing Cancel button");
    await act(async () => { cancelBtn.click(); });
    await reopen();
    expect(cwdAndPrompt()).toEqual(["/home/u", ""]);

    await reopen("a");
    await page.type(page.one<HTMLInputElement>("#new-session-cwd"), "/home/u/server-a-only");
    await page.type(page.one<HTMLTextAreaElement>("#new-session-prompt"), "for server A");
    await reopen("b");
    expect(cwdAndPrompt()).toEqual(["/home/u", ""]);
    await reopen("a");
    expect(cwdAndPrompt()).toEqual(["/home/u/server-a-only", "for server A"]);
  });

  it("reports invalid_cwd in tab mode alert and connects workspace invalid_cwd to the cwd input (G-122)", async () => {
    mockFetch(async (input) =>
      String(input).includes("tab/create") || String(input).includes("workspace/create")
        ? json({ error: { code: "invalid_cwd", message: "no such directory" } }, 400)
        : json({ agents: [] }),
    );
    await renderDialog({ defaultCwd: "/gone/checkout", tab: { workspaceId: "w1", workspaceLabel: "api", cwd: "/gone/checkout", number: 2 } });
    await submit();
    expect([...page.container.querySelectorAll('p[role="alert"]')].map((n) => [...n.childNodes].filter((c) => c.nodeType === 3).map((c) => c.textContent).join("")))
      .toEqual(["Directory not found"]);

    await page.render(null);
    await renderDialog({ defaultCwd: "/missing/folder" });
    await submit();
    const cwdInput = page.one("#new-session-cwd"), cwdHint = page.one("#new-session-cwd-hint");
    expect([cwdInput.getAttribute("aria-invalid"), cwdInput.getAttribute("aria-describedby"), cwdHint.getAttribute("role"), cwdHint.textContent])
      .toEqual(["true", "new-session-cwd-hint", "alert", "Directory not found"]);
  });

  it("tells the shell while its create is in flight, so a phone's Back can leave it open, and once the create has failed", async () => {
    let answer: (response: Response) => void = () => undefined;
    mockFetch(async (input) => String(input).includes("workspace/create") ? await new Promise<Response>((r) => { answer = r; }) : json({ agents: [] }));
    const reported: boolean[] = [];
    await renderDialog({ onPending: (pending) => { reported.push(pending); } });
    await submit();
    expect(reported.at(-1)).toBe(true);
    await act(async () => { answer(json({ error: { code: "internal", message: "herdr went away" } }, 500)); });
    expect([reported.at(-1), page.container.querySelectorAll('p[role="alert"]').length]).toEqual([false, 1]);
  });
});
