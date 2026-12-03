import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { HcError } from "../../herdr-core/connection.ts";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ConversationTurn } from "../../../shared/protocol.ts";
import type { SendResult, Terminal, TerminalRunParams } from "../../herdr-core/hc-api.generated.ts";
import { tempTracker } from "../../server-test-helpers.ts";
import { Ledger, type ToolChild } from "../ledger.ts";
import { RunStore, type Run } from "../runs.ts";
import type { FapCore } from "./core.ts";
import { FapEvents } from "../events.ts";
import { INTERRUPT_GUARDS, SEND_GUARDS, TerminalDriver, type Guard, type TerminalApprovals } from "./terminal.ts";
import { ContentMessage } from "../fap-content.ts";

const SPACE = "herdr.space", TAB = "herdr.tab";

class FakeCore implements FapCore {
  readonly terminals = new Map<string, Terminal>();
  readonly runs: TerminalRunParams[] = [];
  readonly sent: { terminal: string; text: string }[] = [];
  readonly sentIf: (string | undefined)[] = [];
  next = 2;
  sendAnswer: SendResult | Error = { turn: 0, status: "idle", started: true };
  duringSend: () => void = () => {};
  down = false;
  interruptOutcome = "stopped";
  interrupts: string[] = [];
  constructor() { this.terminals.set("t1", this.make("t1", { [SPACE]: "w1", [TAB]: "tab1", "ovis.workspace": "Repo" })); }
  private make(address: string, labels: Record<string, string>): Terminal {
    return { address, argv: [], cols: 120, created_ms: 0, cwd: "/", labels, pid: 7, reported: false, status: null, turn: 0, rows: 40, foreground: { argv: ["claude"], cwd: "/", name: "claude", pid: 7 } } as unknown as Terminal;
  }
  restart(address: string) {
    const t = this.terminals.get(address)!;
    this.terminals.set(address, { ...t, argv: ["/bin/bash"], pid: 8, reported: false, status: null, foreground: { argv: ["/bin/bash"], cwd: "/", name: "bash", pid: 8 } });
  }
  report(address: string, state: string | null, turn?: number, kind?: string) {
    const t = this.terminals.get(address)!;
    this.terminals.set(address, { ...t, reported: true, status: state === null ? null : { state, ...(kind && { kind }) }, ...(turn !== undefined && { turn }) });
  }
  async run(spec: TerminalRunParams) {
    this.runs.push(spec);
    const t = this.make(`t${this.next++}`, spec.labels ?? {});
    this.terminals.set(t.address, t);
    queueMicrotask(() => this.report(t.address, "idle"));
    return t;
  }
  async get(terminal: string) { if (this.down) throw new Error("hc did not answer"); return this.terminals.get(terminal) ?? null; }
  async send(terminal: string, text: string, only?: string) {
    this.sent.push({ terminal, text }); this.sentIf.push(only); this.duringSend();
    if (this.sendAnswer instanceof Error) throw this.sendAnswer;
    return this.sendAnswer;
  }
  async interrupt(terminal: string) { this.interrupts.push(terminal); return { key: "esc", outcome: this.interruptOutcome }; }
  events() { return () => {}; }
  async kill(terminal: string) { const t = this.terminals.get(terminal); if (t) this.terminals.set(terminal, { ...t, finished_ms: 1 }); }
}

const tracker = tempTracker("fap-term-");
let dir: string, core: FakeCore, ledger: Ledger, runs: RunStore, now: number, turns: ConversationTurn[], mode: string | null, rebound: [string, string][];
let versionOut: string | null, driver: TerminalDriver, run: Run, hook: boolean, held: unknown[], events: FapEvents, draft: string | null, cleared: (string | null)[], takeOver: (() => void) | null;
let server: { serving: boolean; answer: "unsent" | "started"; end: "answered" | "failed" | null; over: (told: boolean) => void; typed: string[]; schemas?: unknown[] };

const approvals: TerminalApprovals = {
  launchArgs: (_k, _p, args) => hook ? ["--settings", "/hooks.json", ...(args ?? [])] : [...(args ?? [])],
  held: () => held, rebind: (from, to) => { rebound.push([from, to]); },
  toldMode: () => mode === null ? null : { mode, session: "s1" }, toldSession: () => ({ session: "s1" }),
};

function make(guards?: ConstructorParameters<typeof TerminalDriver>[0]["guards"]) {
  return new TerminalDriver({ core, ledger, runs, now: () => now, address: join(dir, "hub.sock"), which: b => `/bin/${b}`, version: async () => versionOut, approvals,
    servers: { codex: {
      launch: () => "/state/ovis-codex-x/launch", rebind: () => {}, forget: () => {}, serving: () => server.serving, lastEnd: () => server.end,
      startTurn: async (_p, input, _id, mayWrite, outputSchema) => {
        if (server.answer === "unsent" || !mayWrite()) return "unsent";
        server.typed.push(input); (server.schemas ??= []).push(outputSchema);
        const { promise, resolve } = Promise.withResolvers<boolean>();
        server.over = resolve;
        return { turn: "started", over: promise };
      },
    } }, conversation: async () => turns, answerGraceMs: 0, restCheckMs: 10, events, ...(guards && { guards }),
    freeInput: async (_p, _k, sent) => { takeOver?.(); if (draft === null) return; if (draft !== sent) throw Object.assign(new Error("draft"), { code: "input_draft" }); cleared.push(draft); draft = null; },
  });
}

beforeEach(() => {
  dir = tracker.make(); core = new FakeCore(); ledger = new Ledger(dir); runs = new RunStore(dir); now = 1_000_000;
  versionOut = "2.1.330 (Claude Code)"; server = { serving: true, answer: "started", end: "answered", over: () => {}, typed: [] };
  turns = []; mode = null; rebound = []; hook = true; held = []; draft = null; cleared = []; takeOver = null;
  events = new FapEvents(); driver = make();
  run = { id: "r1", self: "t1", depth: 0, started_by: null, root: "r1", harness: "claude", created_ms: 0 };
});
afterEach(() => tracker.cleanup());

const openKind = (kind = "claude", args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  driver.open({ run, kind, cwd: dir, key: runs.reserve(1), args, regranted: () => null, ...extra } as Parameters<typeof driver.open>[0]);
const mustOpen = async (kind = "claude", args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => {
  const row = await openKind(kind, args, extra);
  if ("error" in row) throw new Error(JSON.stringify(row));
  return row;
};
const hookCycle = (terminal: string, prompt: string | null = "p1") => {
  driver.hookTurn(terminal, { turn: "began", prompt }); driver.hookTurn(terminal, { turn: "ended", prompt });
};
const user = (text: string, at: number): ConversationTurn => ({ role: "user", ts: new Date(at).toISOString(), parts: [{ kind: "text", text }] });
const said = (text: string): ConversationTurn => ({ role: "assistant", ts: null, parts: [{ kind: "text", text }] });

it.skipIf(process.platform === "win32")("types a private chat-style image mention into Claude once for the same key", async () => {
  const row = await mustOpen();
  core.terminals.set(row.terminal, { ...core.terminals.get(row.terminal)!, cwd: dir });
  const bytes = Buffer.from("89504e470d0a1a0a", "hex");
  const content = ContentMessage.parse([{ type: "text", text: "look" }, { type: "image", mime_type: "image/png", data: bytes.toString("base64") }]);
  expect(content).toBeInstanceOf(ContentMessage);
  const args = { task: "look", key: "picture", content };
  const previous = process.env["OVIS_PASTE_DIR"];
  delete process.env["OVIS_PASTE_DIR"];
  try {
    expect(await driver.send(row, args)).toMatchObject({ kind: "accepted", duplicate: false });
    expect(await driver.send(row, args)).toMatchObject({ kind: "accepted", duplicate: true });
  } finally {
    if (previous !== undefined) process.env["OVIS_PASTE_DIR"] = previous;
  }
  const files = readdirSync(join(dir, ".ovis")).filter(file => file.endsWith(".png"));
  expect(files).toHaveLength(1);
  const path = join(dir, ".ovis", files[0]!);
  expect(readFileSync(path)).toEqual(bytes);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(core.sent).toEqual([{ terminal: row.terminal, text: `look @${path} ` }]);
});

describe("open", () => {
  it("runs TUI pinned to default mode, keeps pane through lost holder, enforces placement, and checks opens()", async () => {
    const row = await mustOpen();
    expect(core.runs[0]).toMatchObject({ argv: ["/bin/claude", "--settings", "/hooks.json", "--permission-mode", "default"], parent: "t1", no_notify: true, keep: true,
      labels: { "ovis.fap": row.id, "ovis.fap-run": row.run, "ovis.owner": "agent" } });
    expect([row.hooked, rebound]).toEqual([true, [[`fap-${row.id}`, row.terminal]]]);
    expect(driver.ref(row)).toMatchObject({ drive: "terminal", tier: "B", real_tui: "attached", owner: "agent", place: { workspace_id: "w1", tab_id: "tab1" }, version: "2.1.330", agent_session_id: "s1" });

    const token = join(dir, "tokens", `${row.run}.token`);
    expect([await driver.ready(row), existsSync(token)]).toEqual([true, true]);
    core.terminals.set(row.terminal, { ...core.terminals.get(row.terminal)!, pid: null });
    expect(await driver.ready(row)).toBeFalse();
    core.restart(row.terminal);
    expect([await driver.ready(row), await driver.state(row), existsSync(token)]).toEqual([false, { state: "gone", turn: null }, false]);
    expect(await driver.send(row, { task: "go on" })).toMatchObject({ error: { code: "unknown_session" } });
    expect(core.sent).toEqual([]);

    const placed = await mustOpen("claude", { place: { workspace: "w1", name: "reviewer" } });
    expect(core.runs.at(-1)!.labels).toMatchObject({ [SPACE]: "w1", "ovis.workspace": "Repo", "ovis.tab": "reviewer" });
    expect(placed.place).toEqual({ workspace_id: "w1", tab_id: core.runs.at(-1)!.labels![TAB]! });
    for (const [place, code] of [[{ workspace: "w2" }, "not_granted"], [{ in: "other" }, "not_granted"], [{ workspace: "w1", tab: "elsewhere" }, "bad_request"]] as const) {
      expect(await openKind("claude", { place })).toMatchObject({ error: { code } });
    }
    expect(core.runs).toHaveLength(2);
    expect([driver.opens("claude"), driver.opens("gemini")]).toEqual([true, false]);
    expect(["opencode", "pi", "omo", "omp", "codex", "claude"].filter(k => driver.opens(k))).toEqual(["omo", "omp", "codex", "claude"]);
    versionOut = null;
    expect(await openKind()).toMatchObject({ error: { code: "unsupported" } });
    expect(core.runs).toHaveLength(2);
  });
});

describe("send", () => {
  it("validates single-line/paste rules, write-mode home guard, fork_session, and preset modes", async () => {
    const row = await mustOpen();
    for (const task of ["!rm -rf x", "  # remember this", "two\nlines", "bell\u0007"]) expect(await driver.send(row, { task })).toMatchObject({ error: { code: "bad_request" } });
    expect(core.sent).toEqual([]);

    versionOut = "omo 5.1.86 (engine: senpi 2026.11.23)";
    const omo = await mustOpen("omo");
    const brief = "Read your brief.\nIt has three lines.\nReport when done.";
    for (const bad of ["a lone\rbreak", "bell\u0007\nline", "fine first line\n  !rm -rf build"]) expect(await driver.send(omo, { task: bad })).toMatchObject({ error: { code: "bad_request" } });
    expect(await driver.send(omo, { task: brief.replaceAll("\n", "\r\n") })).toMatchObject({ kind: "accepted" });
    expect(core.sent).toEqual([{ terminal: omo.terminal, text: brief }]);

    const checkout = { repo_key: "/work/.git", repo_name: "work", repo_root: "/work", checkout: "/work", git_dir: "/work/.git", checkouts: [] };
    const opening = (home: string) => new TerminalDriver({ core, ledger, runs, now: () => now, address: join(dir, "hub.sock"), which: b => `/bin/${b}`, version: async () => versionOut,
      approvals, conversation: async () => turns, answerGraceMs: 0, events, repository: async () => checkout, home })
      .open({ run, kind: "omo", cwd: "/work/lane", key: runs.reserve(1), args: { mode: "write" }, regranted: () => null, lead: true });
    const runsBefore = core.runs.length;
    expect(await opening("/work/..alice")).toMatchObject({ error: { code: "bad_request" } });
    expect(await opening("/work")).toMatchObject({ error: { code: "bad_request" } });
    expect(core.runs).toHaveLength(runsBefore);
    expect(await opening("/home/alice")).toMatchObject({ mode: "write", lead: true });

    versionOut = "omo 5.2.3 (engine: senpi 2027.01.01)";
    const newerOmo = await mustOpen("omo");
    expect(await driver.send(newerOmo, { task: "two\nlines" })).toMatchObject({ error: { code: "bad_request" } });
    expect(core.sent).toHaveLength(1);

    versionOut = "2.1.330 (Claude Code)";
    const forked = await mustOpen("claude", { fork_session: "5f3c1a2e-8b44-4d0e-9a51-2c8e6f0b1d77" });
    expect(core.runs.at(-1)!.argv).toEqual(["/bin/claude", "--settings", "/hooks.json", "--permission-mode", "default", "--resume", "5f3c1a2e-8b44-4d0e-9a51-2c8e6f0b1d77", "--fork-session"]);
    expect(forked.id).toBeTruthy();
    expect(await openKind("claude", { fork_session: "--dangerously-skip-permissions" })).toMatchObject({ error: { code: "unsupported" } });
    versionOut = "omp 1.0.0";
    expect(await openKind("omp", { fork_session: "5f3c1a2e-8b44-4d0e-9a51-2c8e6f0b1d77" })).toMatchObject({ error: { code: "unsupported" } });
    expect(await openKind("omp", { permission_preset: "accept-edits" }, { lead: true })).toMatchObject({ error: { code: "unsupported" } });

    versionOut = "2.1.330 (Claude Code)";
    const recorded = JSON.parse(readFileSync(join(import.meta.dir, "../fixtures/claude-2.1.330-preset-modes.json"), "utf8")) as { runs: { permission_mode_arg: string; told: string }[] };
    const told = (arg: string) => recorded.runs.find(r => r.permission_mode_arg === arg)!.told;
    const presets = JSON.parse(readFileSync(join(import.meta.dir, "../../../shared/agents/claude.json"), "utf8")).wires.find((w: { wire: string }) => w.wire === "terminal").launch.preset_args as Record<string, { args: string[]; pinned: string }>;
    expect(Object.keys(presets).sort()).toEqual(["accept-edits", "auto"]);
    for (const { args, pinned } of Object.values(presets)) expect(told(args.at(-1)!)).toBe(pinned);

    const presetRow = await mustOpen("claude", { permission_preset: "accept-edits" }, { lead: true });
    expect(core.runs.at(-1)!.argv).toEqual(["/bin/claude", "--settings", "/hooks.json", "--permission-mode", "acceptEdits"]);
    expect([presetRow.preset, presetRow.mode]).toEqual(["accept-edits", undefined]);
    expect(await openKind("claude", { mode: "write", permission_preset: "auto" }, { lead: true })).toMatchObject({ error: { code: "bad_request" } });
    expect(await openKind("claude", { permission_preset: "auto" })).toMatchObject({ error: { code: "not_granted" } });
    mode = told("manual");
    expect(await driver.send(presetRow, { task: "hi" })).toMatchObject({ error: { code: "not_granted" } });
    mode = told("acceptEdits");
    expect(await driver.send(presetRow, { task: "hi" })).toMatchObject({ kind: "accepted" });
  });

  it("resumes in place with the ordinary mode, including on Codex versions that normally use an app server", async () => {
    const session = "5f3c1a2e-8b44-4d0e-9a51-2c8e6f0b1d77";
    const launch = (kind: string, resume_session: string) => openKind(kind, { resume_session });
    expect(await launch("claude", session)).toMatchObject({ drive: "terminal" });
    expect(core.runs.at(-1)?.argv).toEqual(["/bin/claude", "--settings", "/hooks.json", "--permission-mode", "default", "--resume", session]);
    versionOut = "codex-cli 0.171.0";
    expect(await launch("codex", session)).toMatchObject({ drive: "terminal" });
    expect(core.runs.at(-1)?.argv).toEqual(["/bin/codex", "--sandbox", "workspace-write", "--ask-for-approval", "on-request", "-c", 'approvals_reviewer="user"', "resume", session]);
    expect(await launch("claude", "--continue")).toMatchObject({ error: { code: "unsupported" } });
    expect(core.runs).toHaveLength(2);
  });

  it("enforces busy/dialog/mode/held/key/status_mismatch guards and issues receipts", async () => {
    const row = await mustOpen();
    core.report(row.terminal, "blocked", 0, "permission");
    expect(await driver.send(row, { task: "hi" })).toMatchObject({ error: { code: "waiting_human" } });
    core.report(row.terminal, "working");
    expect(await driver.send(row, { task: "hi" })).toMatchObject({ error: { code: "busy" } });
    core.report(row.terminal, "idle"); mode = "acceptEdits";
    expect(await driver.send(row, { task: "hi" })).toMatchObject({ error: { code: "not_granted" } });
    mode = null; held = [{ id: "r1" }];
    expect(await driver.send(row, { task: "hi" })).toMatchObject({ error: { code: "waiting_human" } });
    held = [];
    core.sendAnswer = new Error("t2 is blocked (permission)");
    expect(await driver.send(row, { task: "hi" })).toMatchObject({ error: { code: "waiting_human" } });
    core.sendAnswer = new HcError("status_mismatch", "t2 is silent, not idle");
    expect(await driver.send(row, { task: "hi" })).toMatchObject({ error: { code: "busy" } });
    expect([core.sentIf.at(-1), row.turns]).toEqual(["idle", []]);

    core.sendAnswer = { turn: 0, status: "idle", started: true };
    const first = await driver.send(row, { task: "hi", key: "k" });
    expect(first).toMatchObject({ kind: "accepted", turn_id: `${row.id}.1`, duplicate: false, receipt: { verb: "send", via: "terminal", delivery: "started", key: "k" } });
    expect(await driver.send(row, { task: "hi", key: "k" })).toMatchObject({ duplicate: true, turn_id: `${row.id}.1` });
    expect(await driver.send(row, { task: "something else", key: "k" })).toMatchObject({ error: { code: "bad_request" } });
    expect(await driver.send(row, { task: "again" })).toMatchObject({ error: { code: "busy" } });

    hookCycle(row.terminal, "p1");
    core.report(row.terminal, "done", 1);
    await driver.result(row, undefined);
    expect(await driver.send(row, { task: "again" })).toMatchObject({ error: { code: "not_granted" } });
    mode = "default";
    core.sendAnswer = { turn: 1, status: "idle", started: null };
    expect(await driver.send(row, { task: "again" })).toMatchObject({ receipt: { delivery: "typed" } });
    await core.kill(row.terminal);
    expect(await driver.state(row)).toMatchObject({ state: "gone" });
    expect(row.turns.at(-1)).toMatchObject({ end: "gone" });
  });
});

describe("a turn's end and answer", () => {
  const sent = async () => { const row = await mustOpen(); await driver.send(row, { task: "what is 2+2?" }); core.report(row.terminal, "working", 0); return row; };
  const end = (row: ToolChild) => driver.result(row, undefined) as Promise<Record<string, any>>;

  it("requires hook+hc agreement for strong end, waits while working/blocked, and pins repeated answers", async () => {
    const row = await sent();
    turns = [user("what is 2+2?", now - 60_000), said("an old answer"), user("what is 2+2?", now + 10), said("4")];
    driver.hookTurn(row.terminal, { turn: "began", prompt: "p7" });
    driver.hookTurn(row.terminal, { turn: "ended", prompt: "p6" });
    expect(await end(row)).toMatchObject({ kind: "state", state: { state: "working" } });
    driver.hookTurn(row.terminal, { turn: "ended", prompt: "p7" });
    core.report(row.terminal, "done", 1);
    expect(await end(row)).toMatchObject({ kind: "result", turn_id: `${row.id}.1`, stop_reason: "end_turn", end_from: "hook", turn_end: "strong", fidelity: "derived", answer_from: "reader", final_message: { untrusted: true, text: "4" } });

    const r2 = await sent();
    core.report(r2.terminal, "idle", 1); now += 600_000;
    expect(await end(r2)).toMatchObject({ kind: "state", state: { state: "working" } });

    const r3 = await sent();
    driver.hookTurn(r3.terminal, { turn: "began", prompt: "p1" });
    core.report(r3.terminal, "blocked", 1, "permission"); now += 60_000;
    expect(await end(r3)).toMatchObject({ kind: "state", state: { state: "waiting_human", on: "approval" } });

    const r4 = await sent();
    turns = [user("what is 2+2?", now + 10), said("I'll check first.")];
    hookCycle(r4.terminal, "p1"); now += 60_000;
    expect(await end(r4)).toMatchObject({ kind: "state", state: { state: "working" } });
    turns.push(said("4")); core.report(r4.terminal, "done", 1);
    expect(await end(r4)).toMatchObject({ turn_end: "strong", final_message: { text: "I'll check first.\n\n4" } });

    const r5 = await mustOpen();
    await driver.send(r5, { task: "continue" });
    hookCycle(r5.terminal, "a"); core.report(r5.terminal, "done", 1);
    const firstAt = now + 10; now += 5_000;
    turns = [user("continue", firstAt), said("FIRST")];
    expect(await driver.result(r5, `${r5.id}.1`)).toMatchObject({ final_message: { text: "FIRST" } });
    mode = "default";
    await driver.send(r5, { task: "continue" });
    turns.push(user("continue", now + 10), said("SECOND"));
    expect(await driver.result(r5, `${r5.id}.1`)).toMatchObject({ final_message: { text: "FIRST" } });
  });

  it("handles unhooked grace, null hc status grace, hook-during-send, and unconfirmed sends", async () => {
    const rNull = await sent();
    core.report(rNull.terminal, null); hookCycle(rNull.terminal, "p1");
    expect(await end(rNull)).toMatchObject({ kind: "state", state: { state: "working" } });
    now += 3_000;
    expect(await end(rNull)).toMatchObject({ end_from: "hook", turn_end: "weak", final_message: null });

    const rDuring = await mustOpen();
    core.duringSend = () => driver.hookTurn(rDuring.terminal, { turn: "began", prompt: "p9" });
    await driver.send(rDuring, { task: "what is 2+2?" });
    core.duringSend = () => {};
    driver.hookTurn(rDuring.terminal, { turn: "ended", prompt: "p9" });
    core.report(rDuring.terminal, "done", 1);
    expect(await end(rDuring)).toMatchObject({ end_from: "hook", turn_end: "strong" });

    const rUnconf = await mustOpen();
    core.sendAnswer = new Error("hc did not answer");
    expect(await driver.send(rUnconf, { task: "one" })).toMatchObject({ error: { code: "unavailable" } });
    core.sendAnswer = { turn: 0, status: "idle", started: true };
    expect(await driver.send(rUnconf, { task: "two" })).toMatchObject({ error: { code: "busy" } });
    now += 15_000;
    expect(await driver.send(rUnconf, { task: "two" })).toMatchObject({ kind: "accepted", turn_id: `${rUnconf.id}.2` });
    expect(rUnconf.turns[0]).toMatchObject({ end: "unknown", term: { end_from: "terminal", turn_end: "weak" } });

    hook = false;
    const rNoHook = await sent();
    core.report(rNoHook.terminal, "idle", 1);
    expect(await end(rNoHook)).toMatchObject({ kind: "state", state: { state: "working" } });
    now += 14_000;
    expect(await end(rNoHook)).toMatchObject({ kind: "state" });
    now += 2_000;
    expect(await end(rNoHook)).toMatchObject({ kind: "result", end_from: "terminal", turn_end: "weak", final_message: null });
  });
});

describe("interrupt, input box, takeover, and review cases", () => {
  it("interrupts running turns, clears own interrupted draft only, and respects takeover/dialogs/hc downtime", async () => {
    const row = await mustOpen();
    await driver.send(row, { task: "count to a million" });
    core.report(row.terminal, "working", 0);
    expect(await driver.interrupt(row, undefined)).toEqual({ outcome: "stopped", turn_id: `${row.id}.1` });
    expect(core.interrupts).toEqual([row.terminal]);
    expect(await driver.result(row, undefined)).toMatchObject({ stop_reason: "cancelled", end_from: "terminal", turn_end: "weak" });
    expect(await driver.interrupt(row, undefined)).toEqual({ outcome: "already_ended", turn_id: `${row.id}.1` });
    expect(core.interrupts).toHaveLength(1);

    core.report(row.terminal, "idle", 1);
    draft = "count to a million";
    expect(await driver.send(row, { task: "next" })).toMatchObject({ kind: "accepted" });
    expect(cleared).toEqual(["count to a million"]);
    draft = "count to a million";
    core.report(row.terminal, "done", 2);
    hookCycle(row.terminal, "p2"); mode = "default";
    expect(await driver.send(row, { task: "third" })).toMatchObject({ error: { code: "taken_over" } });
    expect(core.sent.map(s => s.text)).toEqual(["count to a million", "next"]);
    draft = null;

    const r2 = await mustOpen();
    await driver.send(r2, { task: "count" }); core.report(r2.terminal, "working", 0);
    core.interruptOutcome = "still_working";
    expect(await driver.interrupt(r2, undefined)).toMatchObject({ outcome: "still_working" });
    await core.kill(r2.terminal);
    expect(await driver.interrupt(r2, undefined)).toMatchObject({ outcome: "exited" });
    expect(r2.turns[0]).toMatchObject({ end: "gone" });

    const r3 = await mustOpen();
    takeOver = () => driver.personTyped(r3.terminal);
    expect(await driver.send(r3, { task: "hi" })).toMatchObject({ error: { code: "taken_over" } });
    takeOver = null;
    expect(await driver.interrupt(r3, undefined)).toMatchObject({ error: { code: "taken_over" } });
    expect(await driver.close(r3)).toMatchObject({ error: { code: "taken_over" } });
    expect(core.terminals.get(r3.terminal)?.finished_ms).toBeUndefined();

    const r4 = await mustOpen();
    core.report(r4.terminal, "blocked", 0, "permission");
    expect(await driver.send(r4, { task: "!ls" })).toMatchObject({ error: { code: "waiting_human" } });
    expect(await driver.interrupt(r4, undefined)).toMatchObject({ error: { code: "waiting_human" } });
    core.report(r4.terminal, "idle", 0);
    await driver.send(r4, { task: "hi" });
    core.down = true;
    await expect(driver.observe(r4)).rejects.toThrow();
    core.down = false;
    expect(r4.turns[0]!.end).toBeNull();
  });
});

describe("events", () => {
  const next = (type: string) => {
    let off = () => {}, timer: ReturnType<typeof setTimeout> | undefined;
    const told = new Promise<any>(resolve => { off = events.listen(e => { if (e.type === type) resolve(e); }); });
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no ${type} was told`)), 2_000); });
    return Promise.race([told, late]).finally(() => { off(); clearTimeout(timer); });
  };

  it("emits deduplicated fact-only events, delayed hook ends, self-started turns, and session_closed", async () => {
    const seen: any[] = [];
    const unsub = events.listen(e => seen.push(e));
    const row = await mustOpen();
    await driver.observe(row);
    await driver.send(row, { task: "what is 2+2?" });
    driver.hookTurn(row.terminal, { turn: "began", prompt: "p1" });
    core.report(row.terminal, "working", 0);
    await driver.observe(row); await driver.observe(row);
    driver.hookTurn(row.terminal, { turn: "ended", prompt: "p1" });
    core.report(row.terminal, "done", 1);
    await driver.observe(row);
    expect(seen.map(e => [e.type, e.state?.state ?? e.stop_reason ?? e.turn_id])).toEqual([
      ["state", "idle"], ["turn_started", `${row.id}.1`], ["state", "working"], ["turn_ended", "end_turn"], ["state", "done"],
    ]);
    expect(JSON.stringify(seen)).not.toContain("2+2");

    const rTyped = await mustOpen();
    seen.length = 0;
    core.sendAnswer = { turn: 0, status: "idle", started: null };
    await driver.send(rTyped, { task: "hi" });
    expect(seen.map(e => e.type)).not.toContain("turn_started");
    core.report(rTyped.terminal, "working", 0);
    await driver.observe(rTyped);
    expect(seen.filter(e => e.type === "turn_started")).toHaveLength(1);
    await core.kill(rTyped.terminal);
    await driver.observe(rTyped); await driver.observe(rTyped);
    expect(seen.map(e => e.type).slice(-3)).toEqual(["turn_ended", "state", "session_closed"]);
    core.sendAnswer = { turn: 0, status: "idle", started: true };
    unsub();

    const rLate = await mustOpen();
    await driver.send(rLate, { task: "what is 2+2?" });
    driver.hookTurn(rLate.terminal, { turn: "began", prompt: null });
    core.report(rLate.terminal, "idle", 1);
    await driver.observe(rLate);
    const lateEnded = next("turn_ended");
    driver.hookTurn(rLate.terminal, { turn: "ended", prompt: null });
    expect(await lateEnded).toMatchObject({ turn_id: `${rLate.id}.1`, stop_reason: "end_turn", end_from: "hook", turn_end: "strong" });

    const rSelf = await mustOpen();
    await driver.send(rSelf, { task: "start a background job" });
    hookCycle(rSelf.terminal, null);
    core.report(rSelf.terminal, "idle", 1);
    await driver.observe(rSelf);
    expect(rSelf.turns[0]!.end).toBe("end_turn");
    const started = next("turn_started");
    driver.hookTurn(rSelf.terminal, { turn: "began", prompt: null });
    expect(await started).toMatchObject({ turn_id: `${rSelf.id}.2` });
    expect(await driver.send(rSelf, { task: "next" })).toMatchObject({ error: { code: "busy" } });
    core.report(rSelf.terminal, "working", 1); await driver.observe(rSelf);
    turns = [user("start a background job", now - 1), said("STARTED"), { ...said("DONE"), ts: new Date(now + 5).toISOString() }];
    const selfEnded = next("turn_ended");
    core.report(rSelf.terminal, "idle", 1);
    driver.hookTurn(rSelf.terminal, { turn: "ended", prompt: null });
    expect(await selfEnded).toMatchObject({ turn_id: `${rSelf.id}.2`, end_from: "hook", turn_end: "strong" });
    expect(await driver.result(rSelf, `${rSelf.id}.2`)).toMatchObject({ final_message: { text: "DONE" } });
    mode = "default";
    expect(await driver.send(rSelf, { task: "next" })).toMatchObject({ kind: "accepted", turn_id: `${rSelf.id}.3` });

    const rGrace = await mustOpen();
    const gStart = next("turn_started");
    driver.hookTurn(rGrace.terminal, { turn: "began", prompt: null });
    await gStart;
    core.report(rGrace.terminal, "working", 0); await driver.observe(rGrace);
    core.report(rGrace.terminal, "idle", 1); await driver.observe(rGrace);
    expect(rGrace.turns[0]!.end).toBeNull();
    const gEnd = next("turn_ended");
    now += 15_000;
    expect(await gEnd).toMatchObject({ turn_id: `${rGrace.id}.1`, stop_reason: "unknown", end_from: "terminal", turn_end: "weak" });

    const rBound = await mustOpen();
    await driver.send(rBound, { task: "start a job" });
    hookCycle(rBound.terminal, null); core.report(rBound.terminal, "idle", 1); await driver.observe(rBound);
    now += 10_000;
    driver.hookTurn(rBound.terminal, { turn: "began", prompt: null });
    turns = [user("start a job", now - 9_990), { ...said("STARTED"), ts: new Date(now - 9_000).toISOString() }, { ...said("DONE"), ts: new Date(now + 5).toISOString() }];
    expect(await driver.result(rBound, `${rBound.id}.1`)).toMatchObject({ final_message: { text: "STARTED" } });

    const rHeld = await mustOpen();
    driver.personTyped(rHeld.terminal);
    driver.hookTurn(rHeld.terminal, { turn: "began", prompt: null });
    expect(rHeld.turns).toEqual([]);
  });
});

describe("every guard of the terminal wire is needed (G12)", () => {
  const sendCases: Record<string, () => Promise<{ row: ToolChild; args: Record<string, unknown> }>> = {
    taken_over: async () => { const row = await mustOpen(); driver.personTyped(row.terminal); return { row, args: { task: "hi" } }; },
    command_prefix: async () => ({ row: await mustOpen(), args: { task: "!rm -rf build" } }),
    one_line: async () => ({ row: await mustOpen(), args: { task: "one\ntwo" } }),
    ended: async () => { const row = await mustOpen(); await core.kill(row.terminal); return { row, args: { task: "hi" } }; },
    waiting_human: async () => { const row = await mustOpen(); core.report(row.terminal, "blocked", 0, "permission"); return { row, args: { task: "hi" } }; },
    key_reused: async () => { const row = await mustOpen(); await driver.send(row, { task: "hi", key: "k" }); return { row, args: { task: "something else", key: "k" } }; },
    time_limit: async () => { const row = await mustOpen(); now += 61 * 60_000; return { row, args: { task: "hi" } }; },
    turn_running: async () => { const row = await mustOpen(); await driver.send(row, { task: "hi" }); return { row, args: { task: "next" } }; },
    not_at_prompt: async () => { const row = await mustOpen(); core.report(row.terminal, "working", 0); return { row, args: { task: "hi" } }; },
    mode_changed: async () => { const row = await mustOpen(); mode = "acceptEdits"; return { row, args: { task: "hi" } }; },
    input_draft: async () => { const row = await mustOpen(); draft = "a person's half-typed words"; return { row, args: { task: "hi" } }; },
    mode_unknown: async () => {
      const row = await mustOpen(); await driver.send(row, { task: "hi" }); hookCycle(row.terminal, "p1");
      core.report(row.terminal, "done", 1); await driver.result(row, undefined); return { row, args: { task: "again" } };
    },
  };
  it("has a case for every send guard", () => expect(Object.keys(sendCases).sort()).toEqual(SEND_GUARDS.map(g => g.id).sort()));
  it.each(SEND_GUARDS.map(g => [g.id, g] as const))("send guard %s refuses its case, and its case passes it once removed", async (id, guard) => {
    const { row, args } = await sendCases[id]!();
    const typed = core.sent.length;
    const withAll = await driver.send(row, args) as Record<string, any>;
    expect(withAll.error).toBeDefined();
    expect(core.sent.length).toBe(typed);
    driver = make({ send: SEND_GUARDS.filter(g => g !== guard) as Guard<any>[] });
    expect(((await driver.send(row, args)) as Record<string, any>).error?.message).not.toBe(withAll.error.message);
  });
  const interruptCases: Record<string, () => Promise<ToolChild>> = {
    taken_over: async () => { const row = await mustOpen(); await driver.send(row, { task: "hi" }); core.report(row.terminal, "working", 0); driver.personTyped(row.terminal); return row; },
    no_turn: async () => { const row = await mustOpen(); core.report(row.terminal, "working", 0); return row; },
    no_status: async () => { const row = await mustOpen(); await driver.send(row, { task: "hi" }); core.report(row.terminal, null); return row; },
    waiting_human: async () => { const row = await mustOpen(); await driver.send(row, { task: "hi" }); core.report(row.terminal, "blocked", 0, "permission"); return row; },
    not_working: async () => { const row = await mustOpen(); await driver.send(row, { task: "hi" }); core.report(row.terminal, "idle", 0); return row; },
  };
  it("has a case for every interrupt guard", () => expect(Object.keys(interruptCases).sort()).toEqual(INTERRUPT_GUARDS.map(g => g.id).sort()));
  it.each(INTERRUPT_GUARDS.map(g => [g.id, g] as const))("interrupt guard %s answers its case with no key pressed, and its case changes once removed", async (id, guard) => {
    const row = await interruptCases[id]!();
    const withAll = await driver.interrupt(row, undefined);
    expect(core.interrupts).toEqual([]);
    driver = make({ interrupt: INTERRUPT_GUARDS.filter(g => g !== guard) as Guard<any>[] });
    expect(JSON.stringify(await driver.interrupt(row, undefined))).not.toBe(JSON.stringify(withAll));
  });
});

describe("a Codex child on its own server", () => {
  const codex = () => { versionOut = "codex-cli 0.171.0"; return mustOpen("codex"); };

  it("drives turns via server, handles strict/loose schemas and retries, failures, unsent, and tier B fallback", async () => {
    const row = await codex();
    expect(core.runs[0]!.argv).toEqual(["/state/ovis-codex-x/launch"]);
    expect(driver.ref(row)).toMatchObject({ tier: "A" });
    expect(await driver.send(row, { task: "fix it" })).toMatchObject({ kind: "accepted", receipt: { delivery: "confirmed" } });
    expect([server.typed, core.sent]).toEqual([["fix it"], []]);
    core.report(row.terminal, "done", 1); now += 60_000;
    expect(await driver.result(row, `${row.id}.1`)).toMatchObject({ kind: "state" });
    server.over(true); await Promise.resolve(); await Promise.resolve();
    expect(await driver.result(row, `${row.id}.1`)).toMatchObject({ stop_reason: "end_turn", end_from: "sdk", turn_end: "strong" });

    const schema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false };
    row.schema = schema;
    await driver.send(row, { task: "check it" });
    expect([server.typed.at(-1), server.schemas?.at(-1)]).toEqual(["check it", schema]);
    server.over(true); await Promise.resolve(); await Promise.resolve();
    server.serving = false; core.report(row.terminal, "idle", 1);
    await driver.send(row, { task: "again" });
    expect(core.sent.at(-1)?.text).toBe(`again (End your answer with one fenced JSON block that matches this JSON Schema: ${JSON.stringify(schema)})`);

    server.serving = true; server.typed.length = 0; server.schemas = [];
    const looseRow = await codex();
    const loose = { type: "object", properties: { ok: { type: "boolean" } } };
    looseRow.schema = loose;
    await driver.send(looseRow, { task: "check it", key: "k1" });
    expect([server.schemas, server.typed]).toEqual([[undefined], [`check it (End your answer with one fenced JSON block that matches this JSON Schema: ${JSON.stringify(loose)})`]]);

    const strictRow = await codex();
    strictRow.schema = schema;
    await driver.send(strictRow, { task: "again", key: "k2" });
    server.serving = false;
    expect(await driver.send(strictRow, { task: "again", key: "k2" })).toMatchObject({ kind: "accepted", duplicate: true, turn_id: `${strictRow.id}.1` });

    const typedFirst = await codex();
    typedFirst.schema = schema;
    await driver.send(typedFirst, { task: "third", key: "k3" });
    server.serving = true;
    expect(await driver.send(typedFirst, { task: "third", key: "k3" })).toMatchObject({ kind: "accepted", duplicate: true });

    const failRow = await codex();
    await driver.send(failRow, { task: "fix it" });
    server.end = "failed"; server.over(true); await Promise.resolve(); await Promise.resolve();
    expect(failRow.turns[0]).toMatchObject({ end: "unknown" });

    server.typed.length = 0; core.sent.length = 0;
    const unsentRow = await codex();
    server.answer = "unsent";
    expect(await driver.send(unsentRow, { task: "fix it" })).toMatchObject({ error: { code: "busy" } });
    server.answer = "started"; takeOver = () => driver.personTyped(unsentRow.terminal);
    expect(await driver.send(unsentRow, { task: "fix it" })).toMatchObject({ error: { code: "taken_over" } });
    expect([server.typed, core.sent, unsentRow.turns]).toEqual([[], [], []]);

    const plain = new TerminalDriver({ core, ledger, runs, now: () => now, address: join(dir, "hub.sock"), which: b => `/bin/${b}`, version: async () => "codex-cli 0.171.0", approvals, conversation: async () => turns, answerGraceMs: 0 });
    const plainRow = await plain.open({ run, kind: "codex", cwd: dir, key: runs.reserve(1), args: {}, regranted: () => null });
    if ("error" in plainRow) throw new Error(JSON.stringify(plainRow));
    expect([core.runs.at(-1)!.argv![0], plain.ref(plainRow).tier]).toEqual(["/bin/codex", "B"]);
  });
});

describe("command", () => {
  const atPrompt = async () => true;
  it("types into an idle empty prompt and refuses busy, dialog, draft, foreground change, killed, or running-child panes", async () => {
    core.report("t1", "idle");
    expect(await driver.command("t1", "claude", "/model claude-sonnet-5-5", atPrompt)).toBeNull();
    expect([core.sent, core.sentIf, driver.adoptedRow("t1")?.turns]).toEqual([[{ terminal: "t1", text: "/model claude-sonnet-5-5" }], ["idle"], []]);
    core.sent.length = 0;

    core.report("t1", "working");
    expect(await driver.command("t1", "claude", "/model x", atPrompt)).toMatchObject({ error: { code: "busy" } });
    core.report("t1", "blocked", 0, "approval");
    expect(await driver.command("t1", "claude", "/model x", atPrompt)).toMatchObject({ error: { code: "waiting_human" } });
    core.report("t1", "idle");
    expect(await driver.command("t1", "claude", "/model x", async () => false)).toMatchObject({ error: { code: "busy" } });
    draft = "half a message";
    expect(await driver.command("t1", "claude", "/model x", atPrompt)).toMatchObject({ error: { code: "taken_over" } });
    draft = null;

    takeOver = () => { const t = core.terminals.get("t1")!; core.terminals.set("t1", { ...t, foreground: { argv: ["sh"], cwd: "/", name: "sh", pid: 8 } }); };
    expect(await driver.command("t1", "claude", "/model x", atPrompt)).toMatchObject({ error: { code: "unsupported" } });
    core.terminals.set("t1", { ...core.terminals.get("t1")!, foreground: { argv: ["claude"], cwd: "/", name: "claude", pid: 7 } });
    takeOver = () => core.report("t1", "working");
    expect(await driver.command("t1", "claude", "/model x", atPrompt)).toMatchObject({ error: { code: "busy" } });
    takeOver = null;

    core.report("t1", "idle");
    const adopted = driver.adopt("t1", "claude");
    adopted.turns.push({ key: null, n: 1, seq: 0, end: "cancelled", term: { base: 0, at: 0, text: "fix the tests", began: null, hook: null, ended_at: null } });
    draft = "fix the tests";
    expect(await driver.command("t1", "claude", "/model x", atPrompt)).toMatchObject({ error: { code: "taken_over" } });
    expect([cleared, core.sent]).toEqual([[], []]);
    draft = null;

    await core.kill("t1");
    expect(await driver.command("t1", "claude", "/model x", atPrompt)).toMatchObject({ error: { code: "unknown_session" } });
    expect(core.sent).toEqual([]);

    const child = await mustOpen();
    expect(await driver.send(child, { task: "work" })).toMatchObject({ kind: "accepted" });
    core.report(child.terminal, "idle");
    expect(await driver.command(child.terminal, "claude", "/model x", atPrompt)).toMatchObject({ error: { code: "busy" } });
    expect(core.sent).toEqual([{ terminal: child.terminal, text: "work" }]);
  });
});
