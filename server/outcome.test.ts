import { describe, expect, it, spyOn } from "bun:test";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import type { HerdrPane, PanePromptResponse, SlashCommand } from "../shared/protocol.ts";
import { commandInvocations, commandOutcome, CommandReservations, ownsCommandDialog, WINDOW_MS, type CommandSend } from "./outcome.ts";
import { parsePrompt } from "./dialogs/live.ts";
import { finishPrompt, type DialogReader } from "./dialogs/shared.ts";
import { bindCommandProcess, commandSendFrom, handlePromptRequest, noteCommandEvidence, noteHookCommand, noteSubmitted } from "./prompt.ts";
import { socketAddress } from "./herdr/client.ts";
import { readCommandTranscript } from "./conversation.ts";
import * as processStart from "./process-start.ts";
import { registry } from "./dialogs/registry.ts";
import { source as claudeSource } from "./skills/claude.ts";
import { source as ompSource } from "./skills/omp.ts";
import { source as piSource } from "./skills/pi.ts";
import { withEnv, withTempDir } from "./server-test-helpers.ts";

const at = Date.parse("2026-10-20T00:00:00Z");
const PID = 2147483645;
const EMPTY_ID = JSON.stringify([undefined, undefined]);
const row = (name: string, interaction: "none" | "dialog" | "terminal" | "unknown" = "none"): SlashCommand => ({
  name, source: "builtin", description: "", forms: [{ match: "bare", interaction }, { match: "other", interaction }],
});
const CLAUDE_CMDS = [row("context"), row("clear"), row("new"), row("resume", "terminal")];
const CODEX_SKILL: SlashCommand[] = [{ ...row("imagegen"), source: "skill", trigger: "$" }];
const REVIEW_SKILL: SlashCommand[] = [{ ...row("review"), source: "skill" }];
const SESSION_SWITCHERS = ["/clear", "/new", "/resume next"];

const send = (text = "/context", agent = "claude", commands = [row("context")]): CommandSend => {
  const invocations = commandInvocations(agent, text, commands);
  return { id: "send-1", text, at, agent, screen: "", identity: "session-1", invocations, form: invocations[0]?.form ?? null };
};
const outcome = (sent: CommandSend, input: Partial<Parameters<typeof commandOutcome>[2]> = {}) => commandOutcome("pane-1", sent, { now: at + 100, ...input });
type OutcomeState = ReturnType<typeof commandOutcome>["state"];
const expectState = (sent: CommandSend, state: OutcomeState, input?: Partial<Parameters<typeof commandOutcome>[2]>) => expect(outcome(sent, input).state).toBe(state);
const expectMatch = (sent: CommandSend, match: Record<string, unknown>, input?: Partial<Parameters<typeof commandOutcome>[2]>) => expect(outcome(sent, input)).toMatchObject(match);
const jsonl = (entry: object, ms: number) => JSON.stringify({ ...entry, timestamp: new Date(at + ms).toISOString() });
const local = (command: string, time = at + 10) => [
  { type: "system", subtype: "local_command", timestamp: new Date(time).toISOString(), content: `<command-name>${command}</command-name>\n<command-message>${command.slice(1)}</command-message>\n<command-args></command-args>` },
  { type: "system", subtype: "local_command", timestamp: new Date(time + 1).toISOString(), content: "<local-command-stdout>fixture-output</local-command-stdout>" },
].map((entry) => JSON.stringify(entry)).join("\n");

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const promptUrl = (paneId: string): URL => new URL(`http://localhost/api/pane/prompt?pane_id=${paneId}`);
const answerUrl = new URL("http://localhost/api/pane/prompt/answer");
const served = async (paneId: string, opts?: Parameters<typeof handlePromptRequest>[2]): Promise<PanePromptResponse> =>
  await (await handlePromptRequest(new Request(promptUrl(paneId)), promptUrl(paneId), opts))?.json() as PanePromptResponse;
const answerPrompt = (paneId: string, promptId: string, optionIndex = 0) =>
  handlePromptRequest(new Request(answerUrl, { method: "POST", body: JSON.stringify({ pane_id: paneId, prompt_id: promptId, option_index: optionIndex }) }), answerUrl);
const expectIds = async (paneId: string, ids?: string[]) => expect((await served(paneId)).outcomes?.map(({ id }) => id)).toEqual(ids);
const expectOutcomes = async (paneId: string, match: unknown) => expect((await served(paneId)).outcomes).toMatchObject(match as never);
const lastOutcome = async (paneId: string) => (await served(paneId)).outcomes?.at(-1);

const submitRoute = (paneId: string, text: string, agent: string, commands: SlashCommand[], extra: Partial<CommandSend> = {}) => {
  const command = { ...send(text, agent, commands), at: Date.now() - 10, identity: EMPTY_ID, store: null as string | null, ...extra };
  noteSubmitted(paneId, command.text, command);
  return command;
};
const withSpy = async <T extends object, K extends keyof T, R>(target: T, key: K, impl: T[K], fn: (spy: ReturnType<typeof spyOn>) => R | Promise<R>): Promise<R> => {
  const spy = spyOn(target, key as never).mockImplementation(impl as never);
  try { return await fn(spy); } finally { spy.mockRestore(); }
};

const block = "RESULT-BEGIN\nfixture-payload\nRESULT-END";
const resultReader: DialogReader = {
  id: "fixture-result", agents: ["hermes"], priority: 1, kind: "result", reread: "none", list: "none",
  parse(screen) {
    if (!screen.includes(block)) return null;
    return {
      ...finishPrompt("hermes", { kind: "question", title: "", question: "", body: block, options: [], multi_select: false, custom_option_index: null },
        { responder: "hermes-input", selectedIndex: 0, checkedOptionIndices: [], menuLabels: [], customMenuIndex: null, rejectWithEscapeIndex: null }),
      resultText: block, catalogChanged: true,
    };
  },
};

type FakePane = { agent: string; status: string; screen: string; terminal_id?: string; agent_session?: HerdrPane["agent_session"]; pid?: number; argv?: string[]; cwd?: string; onRead?: () => void };

let readerPaneSequence = 0;
async function withFakeHerdr(pane: FakePane, run: (paneId: string, keys: unknown[], processReads: () => number, calls: () => Record<string, number>) => Promise<void>): Promise<void> {
  await withTempDir("herdr-outcome-reader-", async (root) => {
    const socketPath = join(root, "herdr.sock");
    const paneId = `outcome-reader-${++readerPaneSequence}`;
    const [keys, calls] = [[] as unknown[], {} as Record<string, number>];
    let processReads = 0;
    const server = createServer((socket) => {
      let input = "";
      socket.on("data", (chunk) => {
        input += chunk;
        if (!input.includes("\n")) return;
        const req = JSON.parse(input) as { id: string; method: string; params?: { keys?: unknown; text?: unknown } };
        if (req.method === "pane.read" && pane.onRead) { const fn = pane.onRead; pane.onRead = undefined; fn(); }
        if (req.method === "pane.send_keys") keys.push(req.params?.keys);
        if (req.method === "pane.send_text") keys.push(req.params?.text);
        if (req.method === "pane.process_info") processReads += 1;
        calls[req.method] = (calls[req.method] ?? 0) + 1;
        const info = { pane_id: paneId, agent: pane.agent, agent_status: pane.status, terminal_id: pane.terminal_id, agent_session: pane.agent_session, cwd: pane.cwd };
        const result = req.method === "session.snapshot" ? { snapshot: { panes: [info], layouts: [] } }
          : req.method === "pane.process_info" ? { process_info: { foreground_processes: pane.pid === undefined ? [] : [{ pid: pane.pid, argv: pane.argv ?? [pane.agent] }] } }
          : req.method === "agent.get" ? { agent: info }
          : { read: { text: pane.screen } };
        socket.end(`${JSON.stringify({ id: req.id, result })}\n`);
      });
    });
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketAddress(socketPath), resolve); });
    try { await withEnv({ HERDR_SOCKET: socketPath }, () => run(paneId, keys, () => processReads, () => ({ ...calls }))); }
    finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
  });
}

describe("command invocation syntax", () => {
  it("records inline skills only in the pane's syntax and keeps every match", () => {
    const review: SlashCommand = { ...row("review"), source: "skill", trigger: "$" };
    for (const [agent, text, cmds, count] of [
      ["codex", "Please use $review now $review", [review], 2], ["omo", "Please use $review", [review], 1],
      ["omo", "Please use $review", [{ ...review, trigger: undefined }], 1], ["pi", "Please use $review now", [review], 0],
      ["claude", "Use /review now", [{ ...review, trigger: undefined }], 1], ["claude", "Use /context now", [row("context")], 0],
    ] as [string, string, SlashCommand[], number][]) expect(commandInvocations(agent, text, cmds)).toHaveLength(count);
  });
  it("records only catalog-backed at tokens, not file mentions", () => {
    const skill: SlashCommand = { ...row("review"), trigger: "@", source: "skill" };
    expect(commandInvocations("opencode", "Use @review", [skill])).toHaveLength(1);
    expect(commandInvocations("opencode", "Read @path", [skill])).toEqual([]);
  });
  it("keeps unknown leading commands and selects specific and other forms", () => {
    expect(commandInvocations("pi", "/myext run", [])).toMatchObject([{ form: null }]);
    expect(commandInvocations("pi", "$myext run", [])).toEqual([]);
    const model: SlashCommand = { ...row("model"), forms: [{ match: "bare", interaction: "dialog" }, { match: "other", interaction: "none" }] };
    expect(commandInvocations("pi", "/model test-model", [model])[0]?.form?.interaction).toBe("none");
  });
  it("keeps absolute paths plain unless the catalog explicitly names that invocation", () => {
    for (const agent of ["claude", "pi", "codex", "omo"]) {
      expect(commandInvocations(agent, "/tmp/build.log shows a failure, why?", [])).toEqual([]);
      expect(commandInvocations(agent, "/etc/hosts", [])).toEqual([]);
      expect(commandInvocations(agent, "/myext run", [])).toHaveLength(1);
    }
    expect(commandInvocations("claude", "/plugin/task run", [{ ...row("plugin/task"), source: "skill" }])).toHaveLength(1);
  });
});

describe("evidence-only command outcomes", () => {
  it("never resolves from an idle screen, a generic delta, or elapsed time", () => {
    expectState(send(), "accepted");
    const changed = outcome({ ...send(), screen: "fixture-before" }, { screen: "a\n".repeat(2000) });
    expect(changed.state).toBe("accepted");
    expect(changed.preview?.length).toBe(2000);
    expect(changed.preview?.includes("\n")).toBe(true);
    expectState(send(), "unknown", { now: at + 600_000 });
  });
  it("expires live previews at the deadline and after a later delivery", () => {
    const sent = { ...send("/model", "claude", [row("model", "dialog")]), screen: "fixture-before" };
    expect(outcome(sent, { screen: "fixture-live", now: at + 599_999 }).preview).toBeDefined();
    for (const now of [at + 600_000, at + 3 * 60 * 60_000]) expect(outcome(sent, { screen: "fixture-live", now }).preview).toBeUndefined();
    expect(outcome({ ...sent, closedAt: at + 20 }, { screen: "fixture-live" }).preview).toBeUndefined();
  });
  it("correlates Claude local output with this send, not another command or an old echo", () => {
    expectMatch(send(), { state: "result-observed", evidence: [{ kind: "transcript" }] }, { transcript: local("/context") });
    for (const transcript of [local("/cost"), local("/context", at - 10), local("/context").split("\n")[1]]) expectState(send(), "accepted", { transcript });
  });
  it("gives identical sends disjoint evidence windows", () => {
    const [first, second] = [send(), { ...send(), id: "send-2", at: at + 100 }];
    expectState(first, "unknown", { transcript: local("/context", at + 110), nextAt: second.at });
    expectState(second, "accepted", { transcript: local("/context"), now: at + 200 });
    expectState(second, "result-observed", { transcript: local("/context", at + 110), now: at + 200 });
  });
  it("returns terminal-required immediately even with no waiting screen", () => {
    expectState(send("/status", "devin", [row("status", "terminal")]), "terminal-required");
    expectState(send("/btw hi", "claude", [row("btw", "terminal")]), "terminal-required", { transcript: local("/btw") });
    expectState(send("/btw hi", "omp", [row("btw")]), "terminal-required");
  });
  it("requires a matching persisted state value after the send", () => {
    const sent = send("/model test-model", "pi", [row("model")]);
    const record = (modelId: string, ms = 1) => jsonl({ type: "model_change", modelId, provider: "test" }, ms);
    expectState(sent, "result-observed", { transcript: record("test-model") });
    expectState(sent, "accepted", { transcript: record("another") });
    expectState(sent, "accepted", { transcript: record("test-model", -1) });
    expectState(send("/myext run", "pi", []), "unknown", { now: at + 600_000 });
  });
  it("requires a continuously unrecognized wait for two seconds", () => {
    expectState(send(), "accepted", { waitingSince: at + 10, now: at + 2009 });
    expectState(send(), "terminal-required", { waitingSince: at + 10, now: at + 2010 });
  });
  it.each([["hermes", "help"], ["claude", "goal"]] as const)("offers the terminal for an unrecognized %s /%s after idle settling", (agent, command) => {
    const sent = send(`/${command}`, agent, [row(command, "dialog")]);
    expectState(sent, "accepted", { settledSince: at, now: at + 1999 });
    expectMatch(sent, { state: "terminal-required", evidence: [] }, { settledSince: at, now: at + 2000 });
  });
  it("does not apply idle settling to none, unknown, or unlisted forms", () => {
    for (const sent of [send(), send("/myext", "pi", []), send("/custom", "hermes", [row("custom", "unknown")])]) expectState(sent, "accepted", { settledSince: at, now: at + 2000 });
  });
  it("does not treat a previously recognized dialog as an unrecognized settled screen", () => {
    expectState({ ...send("/model", "claude", [row("model", "dialog")]), dialogObserved: true as const }, "accepted", { settledSince: at, now: at + 2000 });
  });
  it("retains confirmed evidence after the card or result leaves the screen", () => {
    const sent = send();
    sent.outcome = outcome(sent, { transcript: local("/context") });
    expectState(sent, "result-observed", { now: at + 700_000, nextAt: at + 200 });
  });
  it("resolves only this send's reader commit, never just the existence of a card", () => {
    const sent = send();
    expectState(sent, "interaction-required", { dialog: { id: "card-1", reader: "claude-model" } });
    expectState(sent, "result-observed", { evidence: { kind: "dialog", at: at + 1 } });
    expectState(sent, "accepted", { evidence: { kind: "dialog", at: at - 1 } });
  });
  it("accepts persisted effort and compaction only for the matching command", () => {
    const entry = (type: string) => jsonl({ type, thinkingLevel: "high" }, 10);
    for (const agent of ["pi", "omp", "gjc", "omo"]) {
      expectState(send("/thinking high", agent, [row("thinking")]), "result-observed", { transcript: entry("thinking_level_change") });
      expectState(send("/compact", agent, [row("compact")]), "accepted", { transcript: entry("compaction") });
      expectState(send("/myext", agent, []), "accepted", { transcript: entry("compaction") });
    }
    expectState(send("/compact", "codex", [row("compact")]), "accepted", { transcript: entry("compacted") });
    expectState(send("/context", "codex"), "accepted", { transcript: local("/context") });
  });
  it("calls Claude's /compact done only once the compaction is recorded, not when its line is written at the start", () => {
    const started = jsonl({ type: "user", message: { role: "user", content: "/compact" } }, 10);
    const ended = [started,
      jsonl({ type: "system", subtype: "compact_boundary", content: "Conversation compacted" }, 40_000),
      jsonl({ type: "user", isCompactSummary: true, message: { role: "user", content: "This session is being continued from a previous conversation." } }, 40_000),
      jsonl({ type: "user", message: { role: "user", content: "<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>" } }, 10),
      jsonl({ type: "user", message: { role: "user", content: "<local-command-stdout>Compacted</local-command-stdout>" } }, 40_001)].join("\n");
    const sent = send("/compact", "claude", [row("compact")]);
    expectState(sent, "accepted", { now: at + 2_000, transcript: started });
    expectMatch(sent, { state: "result-observed", evidence: [{ kind: "transcript", at: new Date(at + 40_000).toISOString() }] }, { now: at + 41_000, transcript: ended });
  });
  it("does not call a queued Claude /compact done on an automatic compaction", () => {
    const boundary = (trigger: string) => jsonl({ type: "system", subtype: "compact_boundary", content: "Conversation compacted", compactMetadata: { trigger, preTokens: 160_000 } }, 30_000);
    const summary = jsonl({ type: "user", isCompactSummary: true, message: { role: "user", content: "This session is being continued from a previous conversation." } }, 30_000);
    const sent = send("/compact", "claude", [row("compact")]);
    expectState(sent, "accepted", { now: at + 31_000, transcript: `${boundary("auto")}\n${summary}` });
    expectState(sent, "result-observed", { now: at + 31_000, transcript: `${boundary("manual")}\n${summary}` });
  });
});

it("serves bounded outcomes, strips observer previews, and records only a successful card commit", async () => {
  const pane: FakePane = { agent: "pi", status: "idle", screen: "fixture-screen\nsecond-line" };
  await withFakeHerdr(pane, async (paneId) => {
    const expectLast = async (state: OutcomeState) => expect((await lastOutcome(paneId))?.state).toBe(state);
    for (let i = 0; i < 6; i++) expect(submitRoute(paneId, "/myext run", "pi", [], { at: Date.now() - 600_001, id: `unknown-${i}` }).form).toBeNull();
    const response = await handlePromptRequest(new Request(promptUrl(paneId)), promptUrl(paneId));
    expect(response?.status).toBe(200);
    const answer = await response?.json() as { outcomes: { id: string; state: string; preview?: string }[] };
    expect(answer.outcomes).toHaveLength(5);
    expect(answer.outcomes[0]?.id).toBe("unknown-1");
    expect(answer.outcomes.every((o) => o.state === "unknown")).toBe(true);
    expect(answer.outcomes.at(-1)?.preview).toBeUndefined();
    expect((await served(paneId, { readOnly: true })).outcomes?.every((o) => o.preview === undefined)).toBe(true);

    Object.assign(pane, { agent: "claude", status: "blocked", screen: " Accessing workspace:\n\n Quick safety check: Is this a project you created or one you trust?\n\n ❯ No, exit\n   Yes, I trust this folder\n\n Enter to confirm · Esc to cancel" });
    const current = submitRoute(paneId, "/myext", "claude", [], { at: Date.now() - 1, id: "card-send" });
    const shown = await served(paneId);
    expect(shown.prompt).not.toBeNull();
    expect((await answerPrompt(paneId, "stale-card"))?.status).toBe(409);
    expect((await answerPrompt(paneId, shown.prompt!.id))?.status).toBe(200);
    expect(await lastOutcome(paneId)).toMatchObject({ state: "accepted", evidence: [] });
    pane.onRead = () => noteSubmitted(paneId, current.text, { ...current, id: "racing-send", outcome: undefined, dialogId: undefined });
    expect(await lastOutcome(paneId)).toMatchObject({ id: "racing-send", state: "accepted", evidence: [] });

    const tail = "fixture-route-tail-1\nfixture-route-tail-2\nfixture-route-tail-3";
    Object.assign(pane, { agent: "hermes", status: "idle", screen: tail });
    await withSpy(registry, "readersFor", () => [resultReader], async (readers) => {
      for (const id of ["route-result-1", "route-result-2"]) submitRoute(paneId, "/status", "hermes", [row("status", "unknown")], { at: Date.now() - 1, id, screen: tail });
      for (const [append, expected] of [
        [`${tail}\n> /status\n${block}`, [["route-result-1", "result-observed"], ["route-result-2", "accepted"]]],
        [`${tail}\n> /status\n${block}\n> /status\n${block}`, [["route-result-1", "result-observed"], ["route-result-2", "result-observed"]]],
      ] as const) {
        pane.screen = append;
        expect((await served(paneId)).outcomes?.slice(-2).map(({ id, state }) => [id, state])).toEqual(expected.map(([a, b]) => [a, b]));
      }
      let now = Date.now();
      const runSteps = async (steps: readonly (readonly [number, (() => void) | undefined, OutcomeState])[]) => {
        for (const [dt, mutate, expected] of steps) { now += dt; mutate?.(); await expectLast(expected); }
      };
      await withSpy(Date, "now", () => now, async () => {
        for (const [kind, name] of [["hermes", "help"], ["claude", "goal"]] as const) {
          Object.assign(pane, { agent: kind, status: "idle", screen: `> /${name}\nfixture-unrecognized-layout` });
          submitRoute(paneId, `/${name}`, kind, [row(name, "dialog")], { at: now - 1, id: `settling-${name}` });
          await runSteps([
            [0, undefined, "accepted"], [1999, undefined, "accepted"], [0, () => { pane.screen += "\nfixture-output-progress"; }, "accepted"],
            [1999, undefined, "accepted"], [0, () => { pane.status = "working"; }, "accepted"], [1000, () => { pane.status = "done"; }, "accepted"],
            [2000, undefined, "terminal-required"], [100, () => { pane.screen = `> /${name}\n${block}`; }, "terminal-required"],
          ]);
        }
        Object.assign(pane, { agent: "hermes", status: "idle", screen: "fixture-help-top\nfixture-help-tail\nfixture-chrome: 1s" });
        readers.mockReturnValue([{ ...resultReader, chromeStart: (lines: string[]) => lines.findIndex((l) => l.startsWith("fixture-chrome:")) }]);
        submitRoute(paneId, "/help", "hermes", [row("help", "dialog")], { at: now - 1, id: "settling-chrome" });
        await runSteps([[0, undefined, "accepted"], [2000, () => { pane.screen = pane.screen.replace("1s", "3s"); }, "terminal-required"]]);
        for (const [kind, name] of [["hermes", "status"], ["claude", "goal"]] as const) {
          Object.assign(pane, { agent: kind, screen: `${tail}\nfixture-chrome: 1s` });
          const silent = submitRoute(paneId, `/${name}`, kind, [row(name, "dialog")], { at: now - 1, screen: pane.screen, id: `silent-${name}` });
          await runSteps([[0, undefined, "accepted"], [2100, undefined, "accepted"], [0, () => { pane.screen = pane.screen.replace("1s", "3s"); }, "accepted"], [silent.at + 600_000 - now, undefined, "unknown"]]);
        }
        Object.assign(pane, { agent: "hermes", screen: tail });
        readers.mockReturnValue([resultReader]);
        submitRoute(paneId, "/status", "hermes", [row("status", "dialog")], { at: now - 1, screen: tail, id: "slow-status" });
        await runSteps([[0, () => { pane.screen += "\n> /status"; }, "accepted"], [2000, undefined, "terminal-required"]]);
        now += 100;
        pane.screen += `\n${block}`;
        expect(await lastOutcome(paneId)).toMatchObject({ state: "result-observed", evidence: [{ kind: "recognized-result" }] });
      });
    });
  });
});

it("correlates Pi's thinking card and session-only commit with bare /thinking, not /model", async () => {
  const pane = { pane_id: "fixture", workspace_id: "w", tab_id: "t", terminal_id: "fixture-terminal", focused: false, revision: 0, agent: "pi", agent_status: "idle", status: "idle", screen: "Ready", pid: PID + 1, argv: ["pi"] };
  await withFakeHerdr(pane, async (paneId, keys) => {
    const catalog = ["thinking", "model"].map((name) => ({ ...row(name), forms: piSource.forms?.[name] }));
    const command = commandSendFrom(pane, "pi", catalog, "/thinking")!;
    noteSubmitted(paneId, command.text, command);
    pane.screen = "Thinking Level\n\nShift+Tab cycles thinking levels in-session\n\n>\n\n→ ✓ medium\n    high\n\nEnter to select · Ctrl+S to set as default · Escape/Ctrl+C to cancel\n────────────────────\n/tmp/fixture\n0.0%/215k (auto)";
    const shown = await served(paneId);
    expect(command.dialogObserved).toBe(true);
    expect(command.dialogId).toBe(shown.prompt?.id);
    expect((await answerPrompt(paneId, shown.prompt!.id))?.status).toBe(200);
    expect(keys).toEqual([["enter"]]);
    await expectOutcomes(paneId, [{ id: command.id, state: "result-observed", evidence: [{ kind: "dialog" }] }]);
    pane.screen = "Ready again";
    const model = commandSendFrom(pane, "pi", catalog, "/model")!;
    noteSubmitted(paneId, model.text, model);
    pane.screen = "Thinking Level\n\n>\n\n→ ✓ medium\n\nEnter to select · Ctrl+S to set as default · Escape/Ctrl+C to cancel";
    await served(paneId);
    expect(model.dialogObserved).not.toBe(true);
  });
});

describe("session-scoped command outcomes", () => {
  const session = (value: string, agent = "claude") => ({ agent, kind: "id", source: "herdr:claude", value });
  type SessionPane = HerdrPane & FakePane;
  const withPane = (extra: Partial<SessionPane>, run: (paneId: string, pane: SessionPane, processReads: () => number, calls: () => Record<string, number>) => Promise<void>) => {
    const pane: SessionPane = { pane_id: "fixture", workspace_id: "w", tab_id: "t", terminal_id: "terminal", focused: false, revision: 0, agent: "claude", agent_status: "idle", status: "idle", agent_session: session("earlier"), screen: "", ...extra };
    return withFakeHerdr(pane, (paneId, _keys, processReads, calls) => run(paneId, pane, processReads, calls));
  };
  const submit = (paneId: string, pane: HerdrPane, text: string, agent = "claude", catalog: SlashCommand[] = CLAUDE_CMDS) => {
    const command = commandSendFrom(pane, agent, catalog, text);
    if (!command) throw new Error("fixture command was not recorded");
    bindCommandProcess(paneId, command);
    noteSubmitted(paneId, text, command);
    return command;
  };
  const hook = (paneId: string, name: string, builtin: boolean, time: number, args?: string) =>
    noteHookCommand(paneId, "claude", args === undefined ? { name, builtin } : { name, builtin, args }, time);
  const resumed = async (paneId: string, pane: SessionPane) => {
    const earlier = submit(paneId, pane, "/context");
    await earlier.visibility?.binding;
    await expectIds(paneId, [earlier.id]);
    pane.pid = pane.pid! + 1;
    await expectIds(paneId);
    const fresh = submit(paneId, pane, "/context");
    await expectIds(paneId, [fresh.id]);
    return fresh;
  };

  it.each([
    ...["claude", "codex"].flatMap((agent) => (["session", "terminal", "process"] as const).map((r) => [`keeps ${agent}'s first-turn receipt through session discovery, then drops it on a new ${r}`, agent, { pid: PID } as Partial<SessionPane>, r] as const)),
    ["keeps codex's first-turn receipt through session discovery when its process cannot be told: no process", "codex", {} as Partial<SessionPane>, "session"] as const,
    ["keeps codex's first-turn receipt through session discovery when its process cannot be told: another program", "codex", { pid: PID, argv: ["/opt/fixture/agent-launcher", "--fixture"] } as Partial<SessionPane>, "session"] as const,
  ])("%s", (_title, agent, extra, replacement) =>
    withPane({ agent, agent_session: null, ...extra }, async (paneId, pane) => {
      const command = submit(paneId, pane, agent === "codex" ? "$imagegen" : "/context", agent, agent === "codex" ? CODEX_SKILL : [row("context")]);
      await expectOutcomes(paneId, [{ id: command.id, state: "accepted", evidence: [] }]);
      pane.agent_session = session("first-turn", agent);
      await expectOutcomes(paneId, [{ id: command.id, state: "accepted", evidence: [] }]);
      await expectIds(paneId, [command.id]);
      if (replacement === "session") pane.agent_session = session("other", agent);
      if (replacement === "terminal") pane.terminal_id = "replacement";
      if (replacement === "process") pane.pid!++;
      await expectIds(paneId);
    }));
  it("keeps all first-turn sends when the session is discovered before the first poll", () =>
    withPane({ agent_session: null, pid: PID }, async (paneId, pane) => {
      const ids = [submit(paneId, pane, "/context").id, submit(paneId, pane, "/context").id];
      pane.agent_session = session("first-turn");
      await expectIds(paneId, ids);
      pane.agent_session = session("other");
      await expectIds(paneId);
    }));
  it.each(SESSION_SWITCHERS)("does not carry a first-turn %s into yet another session", (text) =>
    withPane({ agent_session: null, pid: PID }, async (paneId, pane) => {
      const current = submit(paneId, pane, text);
      expect((await served(paneId)).outcomes).toHaveLength(1);
      pane.agent_session = session("first-turn");
      await expectIds(paneId, [current.id]);
      pane.agent_session = session("other");
      await expectIds(paneId);
    }));
  it.each(SESSION_SWITCHERS)("does not carry a sessionless %s into a different agent process", (text) =>
    withPane({ agent_session: null, pid: PID }, async (paneId, pane) => {
      submit(paneId, pane, text);
      expect((await served(paneId)).outcomes).toHaveLength(1);
      pane.pid!++;
      pane.agent_session = session("replacement");
      await expectIds(paneId);
      await expectIds(paneId);
    }));
  it.each(SESSION_SWITCHERS)("keeps %s's own row after first-turn discovery and its subsequent session change", (text) =>
    withPane({ agent_session: null, pid: PID }, async (paneId, pane) => {
      const earlier = submit(paneId, pane, "/context");
      await expectIds(paneId, [earlier.id]);
      pane.agent_session = session("first-turn");
      await expectIds(paneId, [earlier.id]);
      const current = submit(paneId, pane, text);
      pane.agent_session = session("changed");
      await expectOutcomes(paneId, [{ id: current.id, text, evidence: [] }]);
      pane.pid!++;
      await expectIds(paneId);
    }));
  it.each([
    ["claude", "/context", "CLAUDE_CONFIG_DIR", "0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9", 1, true],
    ["codex", "$imagegen", "CODEX_HOME", "fixture-session", 2, false],
    ["omp", "/context", "CODEX_HOME", "fixture-session", 1, false],
    ["gjc", "/context", "CODEX_HOME", "fixture-session", 1, false],
  ] as const)("reads a %s pane's processes once per poll while a command's transcript is open", (agent, text, envKey, sessionId, reads, checkAgentGet) =>
    withTempDir(`outcome-${agent}-store-`, (store) => withEnv({ [envKey]: store }, () =>
      withPane({ agent, pid: PID, argv: [agent], cwd: store, agent_session: session(sessionId, agent) }, async (paneId, pane, _pr, calls) => {
        const command = submit(paneId, pane, text, agent, agent === "codex" ? CODEX_SKILL : CLAUDE_CMDS);
        await command.visibility?.binding;
        const before = calls();
        await expectIds(paneId, [command.id]);
        const after = calls();
        const made = (m: string) => (after[m] ?? 0) - (before[m] ?? 0);
        if (checkAgentGet) expect(made("agent.get")).toBe(1);
        expect(made("pane.process_info")).toBe(reads);
        expect(made("session.snapshot")).toBe(1);
      }))));
  it.each([["no process", []], ["only the shell", [{ pid: PID - 5, argv: ["bash"] }]]] as const)(
    "asks for an omp pane's processes again when the poll's read names %s",
    (_label, foreground) => withPane({ agent: "omp", pid: PID, argv: ["omp"], cwd: "/tmp", agent_session: null }, async (paneId, _pane, processReads) => {
      await readCommandTranscript(paneId, undefined, { processes: { foreground_processes: [...foreground] } as never }).catch(() => null);
      expect(processReads()).toBe(1);
    }),
  );
  it.each([
    ["omits a known session's sends once a restarted agent still reports that session id", { pid: PID }, "/context", true, (p: SessionPane) => { p.pid!++; }],
    ["omits earlier session sends after an agent restart", {}, "/context", true, (p: SessionPane) => { p.agent_session = session("restarted"); }],
    ["does not carry a session-changing command into a replacement terminal", {}, "/clear", false, (p: SessionPane) => { p.terminal_id = "replacement"; p.agent_session = session("restarted"); }],
  ] as const)("%s", (_title, extra, text, checkBefore, mutate) =>
    withPane(extra, async (paneId, pane) => {
      submit(paneId, pane, text);
      if (checkBefore) expect((await served(paneId)).outcomes).toHaveLength(1);
      mutate(pane);
      await expectIds(paneId);
    }));
  it.each([true, false])("keeps a send to a restarted agent once herdr corrects the session id kept from the process before (polled=%s)", (polled) =>
    withPane({ pid: PID }, async (paneId, pane) => {
      const earlier = submit(paneId, pane, "/context");
      await earlier.visibility?.binding;
      if (polled) await expectIds(paneId, [earlier.id]);
      pane.pid!++;
      if (polled) await expectIds(paneId);
      const fresh = submit(paneId, pane, "/context");
      await expectIds(paneId, [fresh.id]);
      pane.agent_session = session("corrected");
      await expectIds(paneId, [fresh.id]);
      await expectIds(paneId, [fresh.id]);
      pane.agent_session = session("other");
      await expectIds(paneId);
    }));
  it("does not carry a resumed session's send into the conversation a later Chat /clear starts", () =>
    withPane({ pid: PID }, async (paneId, pane) => {
      await resumed(paneId, pane);
      const clear = submit(paneId, pane, "/clear");
      pane.agent_session = session("cleared");
      await expectIds(paneId, [clear.id]);
      await expectIds(paneId, [clear.id]);
    }));
  it("drops a resumed session's send once its session changes in the terminal after herdr's lag, and stops reading its process", () =>
    withPane({ pid: PID }, async (paneId, pane, processReads) => {
      const fresh = await resumed(paneId, pane);
      await withSpy(Date, "now", () => fresh.at + 11 * 60_000, async () => {
        await expectIds(paneId, [fresh.id]);
        const reads = processReads();
        await expectIds(paneId, [fresh.id]);
        expect(processReads()).toBe(reads);
        pane.agent_session = session("other");
        await expectIds(paneId);
      });
    }));
  it.each([[59_000, true], [61_000, false]] as const)("resumed session send change after %i ms kept=%s", (lag, kept) =>
    withPane({ pid: PID }, async (paneId, pane) => {
      const fresh = await resumed(paneId, pane);
      pane.agent_session = session("typed-in-terminal");
      await withSpy(Date, "now", () => fresh.at + lag, () => expectIds(paneId, kept ? [fresh.id] : undefined));
    }));
  it("adopts an unmatched OmO send into the session herdr reports under the pane's label at the send", () =>
    withPane({ agent: "pi", agent_session: null }, async (paneId, pane) => {
      const command = submit(paneId, pane, "/context", "omo", [row("context")]);
      await expectIds(paneId, [command.id]);
      const reported = { agent: "pi", kind: "path", source: "herdr:pi", value: "/fixture/omo-first.jsonl" };
      pane.agent_session = reported;
      await expectIds(paneId, [command.id]);
      await expectIds(paneId, [command.id]);
      pane.agent_session = { ...reported, value: "/fixture/omo-later.jsonl" };
      await expectIds(paneId);
    }));
  it("does not adopt a send no process was bound to into another agent's session in the same terminal", () =>
    withPane({ agent: "codex", agent_session: null }, async (paneId, pane) => {
      const command = submit(paneId, pane, "$imagegen", "codex", CODEX_SKILL);
      await expectIds(paneId, [command.id]);
      pane.agent = "claude";
      pane.agent_session = session("claude-first");
      await expectIds(paneId);
    }));
  it("leaves a send unidentified when its process answers as started after the send, and never adopts it", () =>
    withSpy(processStart, "processStartUpperBoundAsync", async () => Date.now() + 1000, () =>
      withPane({ agent_session: null, pid: PID }, async (paneId, pane) => {
        const command = submit(paneId, pane, "/context");
        await expectIds(paneId, [command.id]);
        pane.pid!++;
        await expectIds(paneId, [command.id]);
        pane.agent_session = session("first-turn");
        await expectIds(paneId);
      })));
  it("hides a send whose process cannot be told apart only after two misses in a row", async () => {
    let bound = false;
    await withSpy(processStart, "processStartedAt", () => (bound ? 1000 : null), () =>
      withSpy(processStart, "processAlive", () => true, () =>
        withPane({ pid: PID }, async (paneId, pane) => {
          const command = submit(paneId, pane, "/context");
          await expectIds(paneId, [command.id]);
          bound = true;
          for (const [nextPid, expected] of [
            [undefined, [command.id]], [PID, [command.id]], [undefined, [command.id]],
            [undefined, process.platform !== "darwin" ? undefined : [command.id]],
          ] as const) { pane.pid = nextPid; await expectIds(paneId, expected ? [...expected] : undefined); }
        })));
  });
  it("keeps a send while its live process is out of the foreground (Ctrl+Z)", () =>
    withSpy(processStart, "processStartUpperBoundAsync", async () => Date.now() - 60_000, () =>
      withPane({ pid: process.pid }, async (paneId, pane) => {
        const command = submit(paneId, pane, "/context");
        await expectIds(paneId, [command.id]);
        pane.pid = undefined;
        await expectIds(paneId, [command.id]);
        const expected = process.platform === "win32" ? undefined : [command.id];
        await expectIds(paneId, expected);
        await expectIds(paneId, expected);
      })));
  it("hides a send at the first look without its process once that process is gone", async () => {
    const exited = Bun.spawn([process.execPath, "--version"], { stdout: "ignore", stderr: "ignore" });
    await exited.exited;
    await withPane({ pid: exited.pid }, async (paneId, pane) => {
      const command = submit(paneId, pane, "/context");
      await expectIds(paneId, [command.id]);
      pane.pid = undefined;
      await expectIds(paneId);
    });
  });
  it.each(SESSION_SWITCHERS)("keeps only the initiating %s row across its session change without inventing evidence", (text) =>
    withPane({}, async (paneId, pane) => {
      submit(paneId, pane, "/context");
      const current = submit(paneId, pane, text);
      pane.agent_session = session("changed");
      const shown = await served(paneId);
      expect(shown.outcomes).toMatchObject([{ id: current.id, text, evidence: [] }]);
      expect(shown.outcomes?.[0]?.state).not.toBe("result-observed");
      await expectIds(paneId, [current.id]);
      pane.agent_session = session("restarted-again");
      await expectIds(paneId);
    }));
  it("keeps every current-session outcome after an earlier session send", () =>
    withPane({}, async (paneId, pane) => {
      submit(paneId, pane, "/context");
      pane.agent_session = session("current");
      await expectIds(paneId, [submit(paneId, pane, "/context").id, submit(paneId, pane, "/context").id]);
    }));
  it("keeps correlated evidence on a session-changing send and later current sends", () =>
    withPane({}, async (paneId, pane) => {
      const current = submit(paneId, pane, "/clear");
      noteCommandEvidence(paneId, current.id, { kind: "native", at: current.at + 1 });
      pane.agent_session = session("changed");
      await expectOutcomes(paneId, [{ id: current.id, state: "result-observed", evidence: [{ kind: "native" }] }]);
      await expectIds(paneId, [current.id, submit(paneId, pane, "/context").id]);
    }));
  it("takes a Claude hook's word that a sent command ran, for the oldest open send of it alone", () =>
    withPane({}, async (paneId, pane) => {
      const skill = commandSendFrom(pane, "claude", [{ ...row("hello"), source: "skill" }], "/hello")!;
      noteSubmitted(paneId, skill.text, skill);
      const context = submit(paneId, pane, "/context");
      const told = context.at + 1;
      hook(paneId, "hello", false, told);
      noteHookCommand(paneId, "codex", { name: "context", builtin: true }, told);
      hook(paneId, "compact", true, told);
      await expectOutcomes(paneId, [{ id: skill.id, state: "result-observed", evidence: [{ kind: "native" }] }, { id: context.id, state: "accepted", evidence: [] }]);
    }));
  it("does not take a skill named clear for Claude's /clear, nor the other way round", () =>
    withPane({}, async (paneId, pane) => {
      const clear = submit(paneId, pane, "/clear");
      hook(paneId, "clear", false, clear.at + 1);
      await expectOutcomes(paneId, [{ id: clear.id, state: "accepted" }]);
      hook(paneId, "clear", true, clear.at + 1);
      await expectOutcomes(paneId, [{ id: clear.id, state: "result-observed", evidence: [{ kind: "native" }] }]);
    }));
  it("takes a hook for the send with its argument, not an expired one, and one told before the send was noted", () =>
    withPane({}, async (paneId, pane) => {
      const skill = (text: string, time: number) => ({ ...commandSendFrom(pane, "claude", [{ ...row("hello"), source: "skill" }], text)!, at: time });
      const expired = skill("/hello", Date.now() - WINDOW_MS - 10);
      const other = skill("/hello first", Date.now());
      const fresh = skill("/hello second", other.at + 1);
      noteSubmitted(paneId, expired.text, expired);
      noteSubmitted(paneId, other.text, other);
      hook(paneId, "hello", false, fresh.at + 2, "second");
      noteSubmitted(paneId, fresh.text, fresh);
      hook(paneId, "hello", false, fresh.at + 3, "");
      const shown = (await served(paneId)).outcomes ?? [];
      expect(shown.find(({ id }) => id === fresh.id)).toMatchObject({ state: "result-observed", evidence: [{ kind: "native" }] });
      expect(shown.find(({ id }) => id === other.id)?.state).not.toBe("result-observed");
      expect(shown.find(({ id }) => id === expired.id)?.state).not.toBe("result-observed");
    }));
  it("takes Claude's clear for a sent /new, which starts the next session as one", () =>
    withPane({}, async (paneId, pane) => {
      const fresh = submit(paneId, pane, "/new");
      hook(paneId, "clear", true, fresh.at + 1);
      await expectOutcomes(paneId, [{ id: fresh.id, state: "result-observed" }]);
    }));
  it("keeps the initiating receipt when the next session sends before the first poll", () =>
    withPane({}, async (paneId, pane) => {
      const current = submit(paneId, pane, "/clear");
      pane.agent_session = session("changed");
      await expectIds(paneId, [current.id, submit(paneId, pane, "/context").id]);
      pane.agent_session = session("restarted-again");
      await expectIds(paneId);
    }));
  it("does not carry a skill named clear or a closed clear send into another session", () =>
    withPane({}, async (paneId, pane) => {
      const skill = commandSendFrom(pane, "claude", [{ ...row("clear"), source: "skill" }], "/clear")!;
      noteSubmitted(paneId, skill.text, skill);
      pane.agent_session = session("after-skill");
      await expectIds(paneId);
      submit(paneId, pane, "/clear");
      noteSubmitted(paneId, "ordinary follow-up");
      pane.agent_session = session("restarted");
      await expectIds(paneId);
    }));
});

describe("integrated dialog readers", () => {
  const QUESTION = [
    "☐ Dataset", "", "Which evaluation dataset should we use?", "",
    "❯ 1. LM-O", "     Occlusion benchmark.", "  2. YCB-V", "     Household objects.",
    "  3. Type something.", "────────────────────────────", "  4. Chat about this", "",
    "Enter to select · ↑/↓ to navigate · Esc to cancel",
  ];
  const edge = (text: string, panel = "") => `${text.padEnd(99)}│${panel}`;
  const edgedQuestion = QUESTION.filter((l) => !l.startsWith("     ")).map((l) => edge(l));
  const reviewSend = (id: string, time: number, screen: string): CommandSend => ({ ...send("/review", "claude", REVIEW_SKILL), id, at: time, screen });
  const panelSetup = (secondAt = at + 1, secondTail = "fixture-tail") => {
    const top = Array.from({ length: 7 }, (_, i) => edge(`fixture-row-${i}`, i === 0 ? "1 file changed +2" : ""));
    const first = reviewSend("first", at, top.join("\n"));
    const second = reviewSend("second", secondAt, [...top, edge("❯ /review", " 3 +three"), edge("● Reviewed."), edge(secondTail)].join("\n"));
    const reservations = new CommandReservations();
    const readers = registry.readersFor("claude");
    reservations.add(first, readers);
    reservations.add(second, readers);
    return { first, second, reservations, readers };
  };
  const checkOwnsQuestion = (targetSend: CommandSend, later: string, readers: readonly DialogReader[], expected: boolean) => {
    const prompt = parsePrompt("claude", later);
    expect(prompt).toMatchObject({ kind: "question" });
    expect(ownsCommandDialog(targetSend, prompt!, later, registry.readerFor(prompt!.responder)!, readers)).toBe(expected);
  };

  it("keeps a skill running after answering its incidental question below the echo", async () => {
    const pane: FakePane = { agent: "claude", status: "blocked", screen: ["fixture-anchor", "> /review", ...QUESTION].join("\n") };
    await withFakeHerdr(pane, async (paneId) => {
      submitRoute(paneId, "/review", "claude", REVIEW_SKILL, { screen: "fixture-anchor" });
      const shown = await served(paneId);
      expect(shown.prompt?.kind).toBe("question");
      expect(shown.outcomes?.at(-1)?.state).toBe("interaction-required");
      expect((await answerPrompt(paneId, shown.prompt!.id))?.status).toBe(200);
      Object.assign(pane, { status: "working", screen: "fixture-anchor\n> /review\n● Working on it…" });
      expect(await lastOutcome(paneId)).toMatchObject({ state: "accepted", evidence: [] });
    });
  });

  it.each([
    ["links a skill's question beside Claude's fullscreen diff panel to its send", () => {
      const lines = fixture("claude-diff-panel-2.1.303-english-180.txt").split("\n");
      const before = lines.slice(0, 33).join("\n");
      lines[33] = edge("❯ /review");
      return { before, after: lines.join("\n"), question: "Which color?" };
    }],
    ["keeps a skill's question linked when only its send's screen looks like a side panel", () => {
      const table = Array.from({ length: 8 }, (_, i) => `${`Task ${i}`.padEnd(40)}│ preserve requirement ${i}`);
      return { before: table.join("\n"), after: [...table, "❯ /review", ...QUESTION].join("\n"), question: "Which evaluation dataset should we use?" };
    }],
  ] as const)("%s", async (_name, make) => {
    const { before, after, question } = make();
    await withFakeHerdr({ agent: "claude", status: "blocked", screen: after }, async (paneId) => {
      const current = submitRoute(paneId, "/review", "claude", REVIEW_SKILL, { screen: before });
      const shown = await served(paneId);
      expect(shown.prompt).toMatchObject({ kind: "question", question });
      expect(shown.outcomes?.at(-1)?.state).toBe("interaction-required");
      expect(current.dialogId).toBe(shown.prompt!.id);
    });
  });

  it("gives no send a terminal command's question when its echoes were counted without the panel's cut", () => {
    const { second, readers } = panelSetup();
    checkOwnsQuestion(second, [...second.screen.split("\n"), edge("❯ /review"), edge("● Reviewed again."), edge("❯ /review"), ...edgedQuestion].join("\n"), readers, false);
  });

  it("gives a later send no terminal command's question through an echo count inherited from screens read the other way (#2207)", () => {
    const { second, reservations, readers } = panelSetup();
    const third = reviewSend("third", at + WINDOW_MS, [...second.screen.split("\n"), edge("❯ /review"), edge("● Reviewed again."), edge("third-tail")].join("\n"));
    expect(second.countedCut).toBe(false);
    reservations.add(third, readers);
    expect(third.countedCut).toBe(true);
    checkOwnsQuestion(third, [...third.screen.split("\n"), edge("❯ /review"), edge("● Reviewed a third time."), edge("❯ /review"), ...edgedQuestion].join("\n"), readers, false);
  });

  it("still gives a send its own question after a send counted the other way whose result was seen and whose screen scrolled off", () => {
    const { first, second, reservations, readers } = panelSetup(at + 60_000, "old-tail");
    const third = reviewSend("third", at + WINDOW_MS, [...Array.from({ length: 7 }, (_, i) => edge(`fresh-row-${i}`)), edge("fresh-tail")].join("\n"));
    const ack = (ms: number) => jsonl({ type: "user", message: { content: "/review" } }, ms);
    first.outcome = commandOutcome("p", first, { now: at + 60_020, transcript: ack(10) });
    second.outcome = commandOutcome("p", second, { now: at + 60_020, transcript: ack(60_010) });
    expect(second.outcome.state).toBe("result-observed");
    reservations.add(third, readers);
    checkOwnsQuestion(third, [third.screen, edge("❯ /review"), ...edgedQuestion].join("\n"), readers, true);
  });

  it("completes a named Claude model card through the real answer handler", async () => {
    const pane: FakePane = { agent: "claude", status: "idle", screen: "❯ /model\n\n────────────────────────────────────────────────────────────────────────────────\n  Select model\n  Switch between Claude models. Your pick becomes the default for new sessions.\n\n  ❯ 1. Opus 5.5 ✔             For complex work and everyday tasks\n    2. Sonnet 5.5             Most efficient for simpler tasks\n\n  ◐ Medium effort (default) ←/→ to adjust\n\n  Enter to set as default · s to use this session only · Esc to cancel\n" };
    await withFakeHerdr(pane, async (paneId, keys) => {
      submitRoute(paneId, "/model", "claude", [{ ...row("model", "dialog"), forms: claudeSource.forms!.model }], { screen: "fixture-anchor" });
      const shown = await served(paneId);
      expect(shown.outcomes?.at(-1)?.state).toBe("interaction-required");
      expect(shown.prompt?.kind).toBe("question");
      expect((await answerPrompt(paneId, shown.prompt!.id))?.status).toBe(200);
      expect(keys.length).toBeGreaterThan(0);
      pane.screen = "fixture-anchor\n> ";
      expect(await lastOutcome(paneId)).toMatchObject({ state: "result-observed", evidence: [{ kind: "dialog" }] });
    });
  });

  it("completes Claude's /effort while Ultracode is on, and through its switch (#2232)", async () => {
    for (const [start, option, label, expected] of [["on", 3, "Turn Ultracode off", ["s"]], ["off", 5, "Turn Ultracode on", [["tab"], "s"]]] as const) {
      let keys: unknown[] = [];
      const pane: FakePane = {
        agent: "claude", status: "idle",
        get screen() { return fixture(keys.includes("s") ? "claude-effort-2.1.311-set-120.txt" : `claude-effort-2.1.311-${keys.some((s) => Array.isArray(s) && s.includes("tab")) ? "on" : start}-120.txt`); },
      };
      await withFakeHerdr(pane, async (paneId, sent) => {
        keys = sent;
        const current = submitRoute(paneId, "/effort", "claude", [{ ...row("effort", "dialog"), forms: claudeSource.forms!.effort }], { screen: "fixture-anchor" });
        expect(current.form).toEqual({ match: "bare", interaction: "dialog", dialog: "claude-effort" });
        const shown = await served(paneId);
        expect(shown.outcomes?.at(-1)?.state, start).toBe("interaction-required");
        expect(shown.prompt?.options.at(-1)?.label, start).toBe(label);
        expect(shown.prompt, start).not.toHaveProperty("claudeUltracode");
        expect((await answerPrompt(paneId, shown.prompt!.id, option))?.status, start).toBe(200);
        expect(keys, start).toEqual([...expected]);
        expect(await lastOutcome(paneId), start).toMatchObject({ state: "result-observed", evidence: [{ kind: "dialog" }] });
      });
    }
  });

  it("closes a command's card correlation when a later plain message is sent", () =>
    withFakeHerdr({ agent: "claude", status: "idle", screen: fixture("claude-goal-2.1.304-active-120.txt") }, async (paneId) => {
      const current = submitRoute(paneId, "/goal", "claude", [{ ...row("goal", "dialog"), forms: claudeSource.forms!.goal }]);
      expect((await lastOutcome(paneId))?.state).toBe("interaction-required");
      noteSubmitted(paneId, "Please continue with the next task");
      expect(await lastOutcome(paneId)).toMatchObject({ state: "unknown", evidence: [] });
      expect(current.dialogId).toBeUndefined();
    }));

  it("does not complete a skill after answering a Bash approval below its echo", () =>
    withFakeHerdr({ agent: "claude", status: "blocked", screen: "fixture-anchor\n> /review\n Bash command\n\n   pwd\n\n This command requires approval\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel" }, async (paneId) => {
      submitRoute(paneId, "/review", "claude", REVIEW_SKILL, { screen: "fixture-anchor" });
      const shown = await served(paneId);
      expect(shown.prompt?.kind).toBe("approval");
      expect((await answerPrompt(paneId, shown.prompt!.id))?.status).toBe(200);
      expect(await lastOutcome(paneId)).toMatchObject({ state: "accepted", evidence: [] });
    }));

  it("keeps a bare Claude /goal interaction-required while its own goal card is up", async () => {
    const sent = send("/goal", "claude", [{ name: "goal", source: "builtin", description: "", forms: claudeSource.forms!.goal }]);
    expect(sent.form).toEqual({ match: "bare", interaction: "dialog", dialog: "claude-goal" });
    expect(registry.readerFor("claude-goal")?.id).toBe(sent.form!.dialog!);
    await withFakeHerdr({ agent: "claude", status: "idle", screen: fixture("claude-goal-2.1.304-active-120.txt") }, async (paneId) => {
      const current = { ...sent, at: Date.now() - 1, id: "goal-send", identity: EMPTY_ID, store: null };
      noteSubmitted(paneId, current.text, current);
      const shown = await served(paneId);
      expect(shown.prompt).toMatchObject({ agent: "claude", title: "Goal active", options: [{ label: "Close" }] });
      expect(shown.prompt?.own_text).toEqual({ title: { key: "Goal active" }, labels: { 0: { key: "Close" } } });
      expect(shown.outcomes?.at(-1)).toMatchObject({ id: "goal-send", state: "interaction-required" });
      expect(current.dialogId).toBe(shown.prompt!.id);
      const other = { ...current, id: "other-send", form: { match: "bare" as const, interaction: "dialog" as const, dialog: "claude-model" }, outcome: undefined, dialogId: undefined };
      noteSubmitted(paneId, other.text, other);
      expect(await lastOutcome(paneId)).toMatchObject({ id: "other-send", state: "accepted" });
    });
  });

  const handoffRow: SlashCommand = { name: "handoff", source: "builtin", description: "", forms: ompSource.forms!.handoff };
  const compaction = (method: string, time: number): string => {
    const recorded = fixture("omp-handoff-18.8.7-session.jsonl").split("\n").find((l) => l.includes('"type":"compaction"'))!;
    return JSON.stringify({ ...JSON.parse(recorded), method, timestamp: new Date(time).toISOString() });
  };

  it("resolves omp's /handoff only from the handoff compaction appended after the send", () => {
    const sent = send("/handoff", "omp", [handoffRow]);
    expect(sent.form).toEqual({ match: "bare", interaction: "dialog", dialog: "omp-handoff" });
    expect(registry.readerFor("omp-handoff")?.id).toBe(sent.form!.dialog!);
    expectMatch(sent, { state: "result-observed", evidence: [{ kind: "transcript" }] }, { transcript: compaction("handoff", at + 10) });
    expectState(send("/handoff focus on tests", "omp", [handoffRow]), "result-observed", { transcript: compaction("handoff", at + 10) });
    expectState(sent, "accepted", { transcript: compaction("handoff", at - 10) });
    expectState(sent, "accepted", { transcript: compaction("auto", at + 10) });
  });

  it("keeps omp's /handoff interaction-required on its card, and a cancel from it never resolves the send", async () => {
    const pane: FakePane = { agent: "omp", status: "working", screen: fixture("omp-handoff-18.8.7-generating-narrow.txt"), pid: 4242, argv: ["omp"] };
    await withFakeHerdr(pane, async (paneId, keys) => {
      const current = submitRoute(paneId, "/handoff", "omp", [handoffRow], { at: Date.now() - 1, id: "handoff-send" });
      const shown = await served(paneId);
      expect(shown.prompt).toMatchObject({ agent: "omp", question: "Generating handoff…", options: [{ label: "Cancel" }] });
      expect(shown.outcomes?.at(-1)).toMatchObject({ id: "handoff-send", state: "interaction-required" });
      expect(current.dialogId).toBe(shown.prompt!.id);
      expect((await answerPrompt(paneId, shown.prompt!.id))?.status).toBe(200);
      expect(keys).toEqual([["esc"]]);
      pane.screen = fixture("omp-handoff-18.8.7-cancelled-narrow.txt");
      const after = await served(paneId);
      expect(after.prompt).toBeNull();
      expect(after.outcomes?.at(-1)).toMatchObject({ id: "handoff-send", state: "accepted", evidence: [] });
    });
  });
});

describe("registered result evidence", () => {
  const anchor = "fixture-tail-1\nfixture-tail-2\nfixture-tail-3";
  const sent = () => ({ ...send("/reload-skills", "hermes", [row("reload-skills", "unknown")]), screen: anchor });
  const statusCmd = (interaction: "dialog" | "terminal") => ({ ...send("/status", "hermes", [row("status", interaction)]), screen: anchor });
  const statusHit = { screen: `${anchor}\n> /status\n${block}`, readers: [resultReader] };

  it("requires a new complete block below this send's new command echo", () => {
    const input = { screen: `${anchor}\n> /reload-skills\n${block}`, readers: [resultReader] };
    expectMatch(sent(), { state: "result-observed", catalog_changed: true, evidence: [{ kind: "recognized-result" }] }, input);
    expectState({ ...sent(), screen: block }, "accepted", input);
    for (const screen of [`${block}\n> /reload-skills`, block, `> /other\n${block}`, `> /reload-skills\n> /other\n${block}`]) expectState(sent(), "accepted", { ...input, screen });
    expectState(sent(), "accepted", { ...input, readers: [{ ...resultReader, kind: undefined }] });
  });
  it("does not reuse unchanged output and accepts a new anchored result", () => {
    const input = { screen: `${anchor}\n> /reload-skills\n${block}`, readers: [resultReader] };
    expectState({ ...sent(), id: "send-2", screen: input.screen }, "accepted", input);
    expectState({ ...sent(), id: "send-3", screen: anchor }, "result-observed", input);
  });
  it("upgrades an unrecognized-dialog terminal fallback when a correlated result arrives later", () => {
    const command = statusCmd("dialog");
    command.outcome = outcome(command, { now: at + 2000, settledSince: at });
    expect(command.outcome.state).toBe("terminal-required");
    expectMatch(command, { state: "result-observed", evidence: [{ kind: "recognized-result" }] }, { now: at + 2100, ...statusHit });
  });
  it("upgrades a dialog fallback only for a correlated card commit", () => {
    const command = send("/model", "claude", [row("model", "dialog")]);
    command.outcome = outcome(command, { now: at + 2000, settledSince: at });
    expectMatch(command, { state: "terminal-required", evidence: [] }, { now: at + 2100, evidence: { kind: "dialog", at: at - 1 } });
    expectMatch(command, { state: "result-observed", evidence: [{ kind: "dialog" }] }, { now: at + 2100, evidence: { kind: "dialog", at: at + 2100 } });
  });
  it("keeps terminal-form commands terminal even when later result or card evidence arrives", () => {
    const command = statusCmd("terminal");
    command.outcome = outcome(command);
    expectMatch(command, { state: "terminal-required", evidence: [] }, { now: at + 2100, ...statusHit });
    expectMatch(command, { state: "terminal-required", evidence: [] }, { now: at + 2100, evidence: { kind: "dialog", at: at + 2100 } });
  });
  it("observes a recognized dialog result before its screen settles", () => {
    expectMatch(statusCmd("dialog"), { state: "result-observed", evidence: [{ kind: "recognized-result" }] }, { now: at + 1000, settledSince: at, ...statusHit });
  });
});

describe("anchored result echo ownership", () => {
  const anchor = "fixture-tail-1\nfixture-tail-2\nfixture-tail-3";
  const echo = "> /status";
  const result = `${echo}\n${block}`;
  const sent = (screen = anchor): CommandSend => ({ ...send("/status", "hermes", [row("status", "unknown")]), screen });
  const readers = [resultReader];
  const chrome = "fixture-status: idle\n────────\n❯ fixture-input\n────────";
  const chromeSnap = `${anchor}\n${chrome}`;
  const chromeReader = {
    ...resultReader,
    chromeStart: (lines: string[]) => lines.findIndex((l) => l.startsWith("fixture-status:")),
    parse: (screen: string) => (screen.includes("\n❯ fixture-input\n") ? resultReader.parse(screen, { agent: "hermes", omoAsk: null, omoTrusted: false, omoOpen: [], sent: "/status", working: false }) : null),
  };
  let pane = 0;
  const queued = (screens: string[], registeredReaders = readers, commands?: readonly string[]): CommandSend[] => {
    const paneId = `result-order-${++pane}`;
    const registered = spyOn(registry, "readersFor").mockReturnValue(registeredReaders);
    try {
      return screens.map((screen, i) => {
        const text = commands?.[i] ?? "/status";
        const command = { ...send(text, "hermes", [row(text.slice(1), "unknown")]), screen, id: `${paneId}-${i}`, at: at + i, store: null };
        noteSubmitted(paneId, command.text, command);
        return command;
      });
    } finally { registered.mockRestore(); }
  };

  it.each([
    ["does not resolve a redraw duplicating an old echo and block before the snapshot tail", `${result}\n${anchor}`, [`${result}\n${result}\n${anchor}`]],
    ["does not resolve an old block scrolled into view above the snapshot tail", anchor, [`${result}\n${anchor}`]],
    ["does not give a terminal-typed same-command result to the earlier Chat echo", anchor, [`${anchor}\n${echo}\n${result}`]],
    ["does not claim an unreserved terminal result printed before the Chat echo", anchor, [`${anchor}\n${result}\n${echo}`, `${anchor}\n${result}\n${result}`]],
  ] as const)("%s", (_name, before, screens) => {
    for (const screen of screens) expectState(sent(before), "accepted", { screen, readers });
  });
  it("keeps a previously resolved result when an extra terminal echo appears later", () => {
    const command = sent();
    command.outcome = outcome(command, { screen: `${anchor}\n${result}`, readers });
    expect(command.outcome.state).toBe("result-observed");
    expectState(command, "result-observed", { screen: `${anchor}\n${result}\n${result}`, readers });
  });
  it.each([
    ["resolves only the first of two quick sends when only its echo and result arrived", [anchor, anchor], `${anchor}\n${result}`, "result-observed", "accepted"],
    ["resolves two quick sends from their own echoes even when their outputs are identical", [anchor, anchor], `${anchor}\n${result}\n${result}`, "result-observed", "result-observed"],
    ["does not treat terminal excess echoes as additional Chat reservations for either pending send", [anchor, anchor], `${anchor}\n${result}\n${result}\n${echo}`, "unknown", "accepted"],
    ["carries pending echo order across a changing tail before either command echo arrives", [anchor, `${anchor}\nfixture-progress-1\nfixture-progress-2\nfixture-progress-3`], `${anchor}\nfixture-progress-1\nfixture-progress-2\nfixture-progress-3\n${result}`, "result-observed", "accepted"],
  ] as const)("%s", (_name, snapshots, screen, firstState, secondState) => {
    const [first, second] = queued([...snapshots]);
    expectState(first!, firstState, { screen, readers, nextAt: second!.at });
    expectState(second!, secondState, { screen, readers });
  });
  it("resolves a second identical output below its echo while the first block stays visible", () => {
    const before = `${anchor}\n${result}`;
    const [, second] = queued([anchor, before]);
    expectState(second!, "result-observed", { screen: `${before}\n${result}`, readers });
    expectState(second!, "accepted", { screen: before, readers });
  });
  it("does not recognize any result when the send-time anchor is lost or empty", () => {
    for (const [before, screen] of [[anchor, result], ["", result], [anchor, `${anchor}\n${result}\n${anchor}\n${result}`]] as const) expectState(sent(before), "accepted", { screen, readers });
  });
  it.each([
    ["keeps echo reservations when older outcomes leave the five-send response window", Array.from({ length: 6 }, () => "/status"), null, 6, "result-observed"],
    ["keeps an unresolved command reservation after five other commands evict its displayed outcome", ["/status", "/help", "/version", "/profile", "/cost", "/context", "/status"], 2, 2, "result-observed"],
    ["marks correlation ambiguous instead of renumbering when the reservation cap drops an unresolved command", ["/status", ...Array.from({ length: 64 }, (_, i) => `/other-${i}`), "/status"], null, 2, "accepted"],
  ] as const)("%s", (_name, commands, expectedEcho, repeatCount, secondState) => {
    const last = queued(commands.map(() => anchor), readers, commands).at(-1)!;
    if (expectedEcho !== null) expect(last.resultEchoes?.[resultReader.id]).toBe(expectedEcho);
    expectState(last, "accepted", { screen: `${anchor}\n${result}`, readers });
    expectState(last, secondState, { screen: `${anchor}\n${Array.from({ length: repeatCount }, () => result).join("\n")}`, readers });
  });
  it("expires capped ownership without a timer and keeps the loss-marker overflow fail-closed", () => {
    const reservations = new CommandReservations();
    for (let i = 0; i < 130; i++) reservations.add({ ...sent(), text: `/unresolved-${i}`, id: `capped-${i}`, at: at + i }, readers);
    const blocked = { ...sent(), id: "blocked-by-overflow", at: at + 131 };
    reservations.add(blocked, readers);
    expectState(blocked, "accepted", { screen: `${anchor}\n${result}`, readers });
    const fresh = { ...sent(), id: "after-deadline", at: at + 700_000 };
    reservations.add(fresh, readers);
    expect(fresh.resultEchoes?.[resultReader.id]).toBe(1);
    expectState(fresh, "result-observed", { now: fresh.at + 100, screen: `${anchor}\n${result}`, readers });
  });
  it("does not reuse a resolved later send's echo position while an earlier reservation remains", () => {
    const reservations = new CommandReservations();
    const [first, second, third] = [{ ...sent(), id: "pending-first" }, { ...sent(), id: "resolved-second", at: at + 1 }, { ...sent(), id: "pending-third", at: at + 2 }];
    reservations.add(first, readers);
    reservations.add(second, readers);
    second.outcome = outcome(second, { screen: `${anchor}\n${echo}\n${result}`, readers });
    expect(second.outcome.state).toBe("result-observed");
    reservations.add(third, readers);
    expect(third.resultEchoes?.[resultReader.id]).toBe(3);
    expectState(third, "accepted", { screen: `${anchor}\n${echo}\n${result}`, readers });
  });
  it("uses a reader's echo shape for ownership and every following command boundary", () => {
    const native = [{ ...resultReader, echoOf: (line: string, command: string) => line.trim() === `⚙️  ${command}` }];
    const [first, second] = queued([anchor, anchor], native);
    const completed = `⚙️  /status\n${block}`;
    expectState(first!, "result-observed", { screen: `${anchor}\n${completed}`, readers: native, nextAt: second!.at });
    expectState(second!, "accepted", { screen: `${anchor}\n${completed}`, readers: native });
    expectState(second!, "result-observed", { screen: `${anchor}\n${completed}\n${completed}`, readers: native });
    for (const [screen, r] of [[`${anchor}\n⚙️  /status\n⚙️  /other\n${block}`, native], [`${anchor}\n⚙️  /status\n${completed}`, native], [`${anchor}\n${completed}`, readers]] as const) expectState(sent(), "accepted", { screen, readers: [...r] });
  });
  it("anchors above unchanged bottom chrome while retaining the idle prompt for the reader", () => {
    const screen = `${anchor}\n${result}\n${chrome}`;
    expectMatch(sent(chromeSnap), { state: "result-observed", evidence: [{ kind: "recognized-result" }], catalog_changed: true }, { screen, readers: [chromeReader] });
    expectMatch(sent(chromeSnap), { state: "accepted", evidence: [] }, { screen, readers });
    expectState(sent(chromeSnap), "accepted", { screen, readers: [{ ...chromeReader, agents: ["claude"] }, resultReader] });
    expectState(sent(chromeSnap), "result-observed", { screen, readers: [{ ...chromeReader, id: "fixture-chrome", parse: () => null }, resultReader] });
  });
  it("does not resolve when only chrome changes, even if that chrome contains an echo and result", () => {
    expectMatch(sent(chromeSnap), { state: "accepted", evidence: [] }, { screen: `${anchor}\nfixture-status: changed\n${result}\n────────\n❯ fixture-input\n────────`, readers: [chromeReader] });
    expectState(sent(chromeSnap), "accepted", { screen: `${anchor}\n${chrome.replace("idle", "busy")}`, readers: [chromeReader] });
  });
  it("reserves ordered echoes above chrome for two quick sends with identical input areas", () => {
    const [first, second] = queued([chromeSnap, chromeSnap], [chromeReader]);
    const one = `${anchor}\n${result}\n${chrome}`;
    expectState(first!, "result-observed", { screen: one, readers: [chromeReader], nextAt: second!.at });
    expectState(second!, "accepted", { screen: one, readers: [chromeReader] });
    expectState(second!, "result-observed", { screen: `${anchor}\n${result}\n${result}\n${chrome}`, readers: [chromeReader] });
  });
  it("does not count command-shaped input chrome as an already emitted echo when reserving", () => {
    const commandChrome = `${anchor}\n${chrome.replace("❯ fixture-input", "❯ /status")}`;
    const native = { ...chromeReader, echoOf: (line: string, command: string) => line.trim() === `⚙️  ${command}` };
    expect(queued([commandChrome, commandChrome], [native])[1]!.resultEchoes?.[chromeReader.id]).toBe(2);
  });
  it("keeps the whole screen when a chrome hook finds no persistent input area", () => {
    expectState(sent(), "result-observed", { screen: `${anchor}\n${result}`, readers: [{ ...resultReader, chromeStart: chromeReader.chromeStart }] });
  });
  it.each([
    ["past the end", (lines: string[]) => lines.length + 10],
    ["below minus one", () => -5],
    ["fractional", () => -0.5],
    ["not a number", () => NaN],
  ] as const)("rejects a chrome boundary %s instead of treating it as no chrome", (_label, chromeStart) => {
    const reader = { ...resultReader, chromeStart };
    const command = sent(anchor);
    expectMatch(command, { state: "accepted", evidence: [] }, { screen: `${anchor}\n${result}`, readers: [reader] });
    new CommandReservations().add(command, [reader]);
    expect(command.resultEchoes?.[reader.id]).toBeNull();
  });
  it("rejects a too-low send-time boundary hiding an old command echo and complete block", () => {
    const reader = { ...resultReader, chromeStart: (lines: string[]) => (lines.at(-1) === "CHROME 00:00" ? 2 : lines.findIndex((l) => l.startsWith("CHROME"))) };
    expectMatch(sent(`${anchor}\n${result}\nCHROME 00:00`), { state: "accepted", evidence: [] }, { screen: `${anchor}\n${result}\nCHROME 00:01`, readers: [reader] });
  });
  it("rejects read-time chrome containing any command echo recognized by an applicable reader", () => {
    const boundary = { ...resultReader, chromeStart: (lines: string[]) => lines.findIndex((l) => l.startsWith("CHROME")) };
    const gear = { ...resultReader, id: "gear-echo", echoOf: (line: string, command: string) => line === `⚙️  ${command}`, parse: () => null };
    const snapshot = `${anchor}\nCHROME 00:00`;
    const screen = `${anchor}\n${result}\nCHROME 00:01\n⚙️  /other\n${block}`;
    expectState(sent(snapshot), "accepted", { screen, readers: [boundary, gear] });
    expectState(sent(snapshot), "result-observed", { screen, readers: [boundary, { ...gear, agents: ["claude"] }] });
    expectState(sent(snapshot), "accepted", { screen: `${anchor}\n${result}\nCHROME 00:01\n> /other`, readers: [boundary] });
  });
  it("passes the next echo line as a completion boundary without the following send's block", () => {
    const [firstBlock, secondBlock, idle] = [block.replace("fixture-payload", "fixture-first"), block.replace("fixture-payload", "fixture-second"), "❯ fixture-idle"];
    const parsedScreens: string[] = [];
    const reader: DialogReader = {
      ...resultReader,
      parse(screen, ctx) {
        parsedScreens.push(screen);
        const lines = screen.split("\n");
        if (lines.at(-1) !== echo && lines.at(-1) !== idle) return null;
        const ownBlock = lines.slice(0, -1).join("\n");
        if (ownBlock !== firstBlock && ownBlock !== secondBlock) return null;
        const parsed = resultReader.parse(block, ctx);
        return parsed ? { ...parsed, body: ownBlock, resultText: ownBlock } : null;
      },
    };
    const [first, second] = queued([anchor, anchor], [reader]);
    const screen = `${anchor}\n${echo}\n${firstBlock}\n${echo}\n${secondBlock}\n${idle}`;
    expectState(first!, "result-observed", { screen, readers: [reader], nextAt: second!.at });
    expectState(second!, "result-observed", { screen, readers: [reader] });
    expect(parsedScreens).toEqual([`${firstBlock}\n${echo}`, `${secondBlock}\n${idle}`]);
  });
});
