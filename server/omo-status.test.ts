import { afterAll, describe, expect, it } from "bun:test";
import { appendFileSync, chmodSync, closeSync, mkdirSync, openSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentStatus, HerdrPane, SessionSnapshot } from "../shared/protocol.ts";
import { CompletionTracker, type OmoRest } from "./completion.ts";
import { Finishes } from "./finishes.ts";
import { createGjcStatus } from "./gjc-status.ts";
import { paneAfterStatus } from "./machines.ts";
import { earliestStart, holderStartedAt } from "./omo.ts";
import { projectStateKey } from "./omo-state-dir.ts";
import { noTurn, OMO_ALIASES, omoBackgroundTasks, omoSessionId, OmoStatus, omoTurnAfter, omoTurnStatus, readLines, type OmoLine, type OmoPane } from "./omo-status.ts";
import { tempTracker, withTempDir, withTestServer, writeFiles } from "./server-test-helpers.ts";

const tracker = tempTracker("herdr-omo-status-");
const root = tracker.make();
afterAll(() => tracker.cleanup());

const message = (role: string, stopReason?: string, at = "2026-10-02T00:00:10.000Z", text = "") =>
  JSON.stringify({ type: "message", id: "x", parentId: null, timestamp: at, message: { role, content: [{ type: "text", text }], ...(stopReason ? { stopReason } : {}) } });
const runtime = (customType: string) => JSON.stringify({ type: "custom_message", customType, display: false, content: "…", timestamp: "2026-10-02T00:00:20.000Z" });
const bookkeeping = (customType: string) => JSON.stringify({ type: "custom", customType });
const lines = (...entries: string[]) => entries.join("\n") + "\n";
const LATER = "2026-10-02T00:02:00.000Z";
const failure = (text: string) => JSON.stringify({ type: "message", timestamp: "2026-10-02T00:01:00.000Z", message: { role: "assistant", content: [], stopReason: "error", errorMessage: text } });
const asking = (id: string, waitForAnswer: boolean) => JSON.stringify({ type: "message", timestamp: "2026-10-02T00:00:30.000Z", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id, name: "ask_user_question", arguments: { questions: [{ header: "Place", question: "Where?", multiSelect: false, options: [{ label: "a" }, { label: "b" }] }], waitForAnswer } }] } });
const result = (id: string, details: Record<string, unknown> = {}, isError = false) => JSON.stringify({ type: "message", timestamp: "2026-10-02T00:00:40.000Z", message: { role: "toolResult", toolCallId: id, toolName: "ask_user_question", content: [], details, isError } });
const acceptedResult = (id: string) => result(id, { accepted: true, status: "pending" });
const settled = (id: string) => JSON.stringify({ type: "custom", customType: "ask-user:settlement", data: { requestId: id, status: "answered" } });
const openAsks = (...entries: string[]) => entries.reduce((turn, entry) => omoTurnAfter(turn, { text: entry }), noTurn()).asks.map((c) => c.id);
const detached = (id = "cell-one", at = "2026-10-02T00:00:40.000Z", queued = false) => JSON.stringify({
  type: "message", timestamp: at, message: {
    role: "toolResult", toolName: "eval",
    content: [{ type: "text", text: queued ? `Eval cell ${id} is queued behind cell-one in the js kernel and detached; it runs after cell-one and completes as one notification.` : `Eval cell ${id} detached and is running in the js kernel (0 other live cells).` }],
  },
});
const cellEnded = (id: string, outcome = "completed") => JSON.stringify({
  type: "custom_message", customType: "senpi-codemode:notification", timestamp: "2026-10-02T00:01:00.000Z",
  content: `<system-reminder>Detached eval cell ${id} (js) ${outcome}.\n(no output)</system-reminder>`,
});

describe("an OmO turn, read from its session file", () => {
  it("tracks working/idle across tool calls, stops, errors, retries, and runtime messages", () => {
    const u = message("user"), tu = message("assistant", "toolUse"), tr = message("toolResult"), err = message("assistant", "error"), stop = message("assistant", "stop"), stopRec = bookkeeping("senpi.hooks.stop-state");
    for (const [entries, expected] of [
      [[u], "working"],
      [[u, bookkeeping("claude-sdk-oauth-binding"), tu], "working"],
      [[u, tu, tr], "working"],
      [[u, tu, tr, stop], "idle"],
      [[u, message("assistant", "aborted")], "idle"],
      [[u, err], "idle"],
      [[u, err, stopRec, err], "idle"],
      [[u, err, tu], "working"],
      [[u, err, stopRec, runtime("goal-continuation")], "working"],
      [[u, tu, stopRec], "working"],
      [[u, stop, stopRec, bookkeeping("goal-cache-warmup"), bookkeeping("omo-memory:accepted-turns")], "idle"],
      [[bookkeeping("pi-rules.scan"), "not json"], null],
    ] as [string[], "idle" | "working" | null][]) expect(omoTurnStatus(lines(...entries))).toBe(expected);
    const rested = [u, stop, stopRec];
    for (const start of ["omo-senpi:wake", "senpi-monitor:notification", "senpi-terminal:notification", "goal-continuation", "senpi.todo-owed", "senpi-codemode:notification", "omo-init-deep-advisor:run", "omo-onboarding:bootstrap", "ttsr-injection"]) {
      expect(omoTurnStatus(lines(...rested, runtime(start)))).toBe("working");
    }
    for (const note of ["omo-memory:notice", "omo-kibitzer:recall", "senpi-task.usage", "environment-context"]) expect(omoTurnStatus(lines(...rested, runtime(note)))).toBe("idle");
  });

  it("holds a question for the user open until it has its answer", () => {
    expect(openAsks(message("user"), asking("q1", true))).toEqual(["q1"]);
    expect(openAsks(message("user"), asking("q1", true), result("q1"))).toEqual([]);
    const asked = [message("user"), asking("q2", false), acceptedResult("q2"), message("assistant", "stop")];
    expect(openAsks(...asked)).toEqual(["q2"]);
    expect(openAsks(...asked, settled("q2"))).toEqual([]);
    expect(openAsks(...asked, JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "[Answer to question q2]\nPlace: a" }] } }))).toEqual([]);
    expect(openAsks(asking("q3", false), result("q3", {}, true))).toEqual([]);
    const long = asking("q4", false).replace('"content":[', `"content":[{"type":"thinking","thinking":"${"x".repeat(200_000)}"},`);
    expect(omoTurnAfter(noTurn(), { head: long.slice(0, 4096), tail: long.slice(-4096), record: long }).asks.map((c) => [c.id, c.wait])).toEqual([["q4", false]]);
  });

  it("reads a record of any size by its ends, and only whole lines", () => {
    const path = join(root, "2026-10-02T00-00-00-000Z_01a0f88b-481c-7139-8125-c9cd453b9e17.jsonl");
    const big = "x".repeat(400_000);
    const read = (from = 0) => {
      const seen: OmoLine[] = [], fd = openSync(path, "r");
      try { return { offset: readLines(fd, from, statSync(path).size, (l) => seen.push(l)), seen }; } finally { closeSync(fd); }
    };
    writeFileSync(path, lines(message("assistant", "stop"), message("user", undefined, "2026-10-02T00:01:00.000Z", big)));
    let { seen, offset } = read();
    expect(seen.map((l) => ("text" in l ? "whole" : "ends"))).toEqual(["whole", "ends"]);
    expect(seen.reduce(omoTurnAfter, noTurn())).toMatchObject({ status: "working", at: Date.parse("2026-10-02T00:01:00.000Z") });
    expect(offset).toBe(statSync(path).size);
    writeFileSync(path, lines(message("user"), message("assistant", "stop", "2026-10-02T00:02:00.000Z", big)));
    expect(read().seen.reduce(omoTurnAfter, noTurn()).status).toBe("idle");
    writeFileSync(path, lines(message("user"), message("assistant", "toolUse", "2026-10-02T00:02:00.000Z", big)));
    expect(read().seen.reduce(omoTurnAfter, noTurn()).status).toBe("working");
    writeFileSync(path, lines(message("user")) + message("assistant", "stop").slice(0, 40));
    ({ seen, offset } = read());
    expect(seen).toHaveLength(1);
    expect(offset).toBe(Buffer.byteLength(lines(message("user"))));
    expect(omoSessionId(path)).toBe("01a0f88b-481c-7139-8125-c9cd453b9e17");
  });

  it("counts background tasks in legacy, external, and unreadable folders", () => {
    const cwd = join(root, "project");
    writeFiles(join(cwd, ".omo/senpi-task/tasks"), {
      "st_1.json": JSON.stringify({ task_id: "st_1", status: "running", parent_session_id: "mine", host_pid: 10 }),
      "st_2.json": JSON.stringify({ task_id: "st_2", status: "completed", parent_session_id: "mine", host_pid: 10 }),
      "st_3.json": JSON.stringify({ task_id: "st_3", status: "running", parent_session_id: "other", host_pid: 10 }),
      "st_4.json": JSON.stringify({ task_id: "st_4", status: "running", parent_session_id: "mine", host_pid: 99 }),
      "st_5.json": JSON.stringify({ task_id: "st_5", status: "pending", parent_session_id: "mine" }),
      "st_6.json": "{half",
    });
    expect(Object.fromEntries(omoBackgroundTasks(cwd, (pid) => pid === 10))).toEqual({ mine: 2, other: 1 });
    expect(omoBackgroundTasks(join(root, "nowhere"), () => true, { env: {}, home: root }).size).toBe(0);

    const extCwd = join(root, "external-project"), agentDir = join(root, "agent");
    const opts = { env: { OMO_CODING_AGENT_DIR: agentDir }, home: root };
    writeFiles(
      join(agentDir, "projects", projectStateKey(extCwd), "senpi-task/tasks"),
      Object.fromEntries(["pending", "running", "error", "interrupted"].map((status, i) => [`st_${i}.json`, JSON.stringify({ status, parent_session_id: "mine", host_pid: 10 })])),
    );
    expect(Object.fromEntries(omoBackgroundTasks(extCwd, () => true, opts))).toEqual({ mine: 2 });
    expect(omoBackgroundTasks(extCwd, () => false, opts).size).toBe(0);
    writeFiles(join(extCwd, ".omo/senpi-task/tasks"), { "st_old.json": JSON.stringify({ status: "pending", parent_session_id: "legacy" }) });
    expect(Object.fromEntries(omoBackgroundTasks(extCwd, () => true, opts))).toEqual({ legacy: 1 });

    withTempDir("omo-locked-", (parent) => {
      const locked = join(parent, "project");
      mkdirSync(locked);
      chmodSync(parent, 0o000);
      try { expect(omoBackgroundTasks(locked, () => true, { env: { HOME: parent } })).toEqual(new Map()); } finally { chmodSync(parent, 0o700); }
    });
  });
});

describe("OmO panes' status in place of herdr's", () => {
  const pane = (id: string, agent: string | null, status: AgentStatus): HerdrPane => ({ pane_id: id, agent, agent_status: status, cwd: "/work" } as unknown as HerdrPane);
  const snapshotOf = (...panes: HerdrPane[]): SessionSnapshot => ({ panes, agents: panes.map((p) => ({ pane_id: p.pane_id, agent: p.agent, agent_status: p.agent_status })) } as unknown as SessionSnapshot);
  const herdr = () => snapshotOf(pane("omo", "claude", "idle"), pane("lost", "claude", "idle"), pane("claude", "claude", "working"), pane("shell", null, "unknown"));
  const FILE = "/s/2026_01a0f88b-481c-7139-8125-c9cd453b9e17.jsonl";
  const OTHER_FILE = "/s/2026_01a0f88b-0000-7139-8125-c9cd453b9e17.jsonl";
  const statuses = (snap: SessionSnapshot) => Object.fromEntries(snap.panes.map((p) => [p.pane_id, `${p.agent}/${p.agent_status}`]));

  function setup(initial = lines(message("user"), message("assistant", "stop"))) {
    const files: Record<string, string> = { [FILE]: initial }, ids: Record<string, string> = {};
    const told: ([string, AgentStatus, number, boolean] | [string, AgentStatus, number, boolean, OmoRest])[] = [];
    const found: string[] = [], again: boolean[] = [], backgroundCwds: string[] = [];
    const state = { background: 0, discovered: new Map<string, OmoPane>([["omo", { path: FILE, startedAt: null }], ["lost", { path: null, startedAt: null }]]), lookups: 0, clock: 0, failing: false, during: () => {} };
    const omo = new OmoStatus({
      discover: async () => { state.lookups += 1; state.during(); return new Map(state.discovered); },
      snapshot: async () => herdr(),
      onChange: (id, status, count, turn, rest) => told.push(rest ? [id, status, count, turn, rest] : [id, status, count, turn]),
      onFound: (id, held) => { found.push(id); again.push(held); },
      file: {
        stat: (p) => (p in files ? { size: Buffer.byteLength(files[p]!), id: ids[p] ?? "1" } : null),
        lines: (p, from, size, each) => { if (state.failing) return from; const t = Buffer.from(files[p]!).subarray(from, size).toString("utf8"); const whole = t.slice(0, t.lastIndexOf("\n") + 1); for (const l of whole.split("\n").slice(0, -1)) each({ text: l }); return from + Buffer.byteLength(whole); },
      },
      background: (cwd) => { backgroundCwds.push(cwd); return new Map([["01a0f88b-481c-7139-8125-c9cd453b9e17", state.background]]); },
      now: () => state.clock,
    });
    const append = (...entries: string[]) => { files[FILE] += lines(...entries); };
    const replace = (...entries: string[]) => { files[FILE] = lines(...entries); ids[FILE] = `${Number(ids[FILE] ?? 1) + 1}`; };
    const redisco = async (next: OmoPane | "delete", panes = herdr().panes) => {
      if (next === "delete") state.discovered.delete("omo"); else state.discovered.set("omo", next);
      state.clock += 10_000;
      await omo.refresh(panes);
    };
    const settle = (completions: CompletionTracker) =>
      told.splice(0).filter(([id, , , turn]) => id === "omo" && turn).map(([id, status, , , rest]) => completions.observe(id, status, "omo", rest));
    return { omo, told, found, again, append, replace, redisco, settle, state, files, backgroundCwds };
  }

  it("identifies successive native finishes even when herdr's status and seq never change", async () => {
    const { omo, append } = setup(lines(message("user")));
    const completions = new CompletionTracker(), finishes = new Finishes(() => "daemon-a");
    const served = async () => finishes.snapshot(await completions.readSnapshot(async () => {
      const raw = herdr();
      for (const a of raw.agents) a.state_change_seq = 5;
      await omo.refresh(raw.panes);
      return omo.apply(raw);
    }), completions);
    expect((await served()).panes.find((p) => p.pane_id === "omo")).toMatchObject({ agent_status: "working", finish_id: 0 });
    append(message("assistant", "stop", LATER)); omo.poll();
    const first = await served();
    expect(first.panes.find((p) => p.pane_id === "omo")).toMatchObject({ agent_status: "done", finish_id: 1 });
    expect(first.agents.find((a) => a.pane_id === "omo")?.state_change_seq).toBe(5);
    append(runtime("omo-senpi:wake")); omo.poll(); await served();
    append(message("assistant", "stop", "2026-10-02T00:03:00.000Z")); omo.poll();
    expect((await served()).panes.find((p) => p.pane_id === "omo")).toMatchObject({ agent_status: "done", finish_id: 2 });
  });

  it("tracks detached eval cells across background work, queuing, combined/image notices, replacement, stale start, monitors, and long records", async () => {
    const s1 = setup(lines(message("user")));
    s1.state.background = 1;
    await s1.omo.refresh(herdr().panes);
    s1.append(detached(), message("assistant", "stop", LATER)); s1.omo.poll();
    expect(s1.told.at(-1)).toEqual(["omo", "idle", 2, true]);
    expect(s1.omo.backgroundOf("omo")).toBe(2);

    const s2 = setup(lines(message("user")));
    await s2.omo.refresh(herdr().panes);
    s2.append(detached(), detached("cell-two", undefined, true), detached(), message("assistant", "stop")); s2.omo.poll();
    expect(s2.omo.backgroundOf("omo")).toBe(2);
    s2.append(cellEnded("cell-one"), message("assistant", "stop", LATER)); s2.omo.poll();
    expect(s2.told.at(-1)).toEqual(["omo", "idle", 1, false]);

    const waiting = JSON.stringify({ type: "message", timestamp: "2026-10-02T00:00:40.000Z", message: { role: "toolResult", toolName: "eval", content: [{ type: "text", text: "Eval cell cell-wait is detached and waiting for the js kernel to be ready; it runs first once the kernel is ready and completes as one notification." }] } });
    const queuedEmpty = JSON.stringify({ type: "message", timestamp: "2026-10-02T00:00:41.000Z", message: { role: "toolResult", toolName: "eval", content: [{ type: "text", text: "Eval cell cell-q is queued behind  in the py kernel and detached; it runs after them and completes as one notification." }] } });
    expect([waiting, queuedEmpty].reduce((t, text) => omoTurnAfter(t, { text }), noTurn()).detached?.map((c) => c.id)).toEqual(["cell-wait", "cell-q"]);

    const start = ["cell-one", "cell-two", "cell-three"].map((id) => detached(id)).reduce((t, text) => omoTurnAfter(t, { text }), noTurn());
    const combined = JSON.stringify({ type: "custom_message", customType: "senpi-codemode:notification", timestamp: "2026-10-02T00:01:00.000Z", content: "<system-reminder>Detached eval cell cell-one (js) cancelled.\n(no output)</system-reminder>\n\n<system-reminder>Detached eval cell cell-two (js) cancelled.\n(no output)</system-reminder>" });
    const withImage = JSON.stringify({ type: "custom_message", customType: "senpi-codemode:notification", timestamp: "2026-10-02T00:01:01.000Z", content: [{ type: "text", text: "<system-reminder>Detached eval cell cell-three (js) completed.</system-reminder>" }, { type: "image", data: "AAAA", mimeType: "image/png" }] });
    const afterCombined = omoTurnAfter(start, { text: combined });
    expect(afterCombined.detached?.map((c) => c.id)).toEqual(["cell-three"]);
    expect(omoTurnAfter(afterCombined, { text: withImage }).detached).toEqual([]);

    const sOld = setup(lines(detached(), message("assistant", "stop", LATER)));
    sOld.state.discovered.set("omo", { path: FILE, startedAt: Date.parse("2026-10-02T00:00:40.001Z") });
    await sOld.omo.refresh(herdr().panes);
    expect(sOld.omo.backgroundOf("omo")).toBe(0);

    const sMon = setup(lines(message("user")));
    await sMon.omo.refresh(herdr().panes);
    sMon.append(
      message("user", undefined, undefined, "Eval cell fake detached and is running in the js kernel"),
      JSON.stringify({ type: "message", message: { role: "toolResult", toolName: "monitor", content: [{ type: "text", text: "Eval cell fake detached and is running in the js kernel" }] } }),
      runtime("senpi-monitor:notification"), message("assistant", "stop"),
    );
    sMon.omo.poll();
    expect(sMon.told.at(-1)).toEqual(["omo", "idle", 0, true]);

    const sRep = setup(lines(message("user"), detached(), message("assistant", "stop")));
    await sRep.omo.refresh(herdr().panes);
    expect(sRep.omo.backgroundOf("omo")).toBe(1);
    sRep.replace(message("user"), detached(), cellEnded("cell-one"), message("assistant", "stop", LATER)); sRep.omo.poll();
    expect(sRep.omo.backgroundOf("omo")).toBe(0);

    const longPath = join(root, "detached-long.jsonl");
    writeFileSync(longPath, lines(detached().replace("(0 other live cells).", "(0 other live cells)." + "x".repeat(200_000)), cellEnded("cell-one").replace("(no output)", "x".repeat(200_000))));
    const fd = openSync(longPath, "r"), turns = [noTurn()];
    try { readLines(fd, 0, statSync(longPath).size, (l) => { turns.push(omoTurnAfter(turns.at(-1) ?? noTurn(), l)); }); } finally { closeSync(fd); }
    expect(turns.map((t) => t.detached?.length ?? 0)).toEqual([0, 1, 0]);
  });

  it.each(["completed", "failed", "cancelled", "was killed at the 300s hard limit", "was killed after exhausting its 200s run budget (own execution time; host tool calls excluded)"])(
    "clears a detached eval cell when its notification says %s",
    async (outcome) => {
      const { omo, append, told } = setup(lines(message("user"), detached(), message("assistant", "stop")));
      await omo.refresh(herdr().panes);
      expect(omo.backgroundOf("omo")).toBe(1);
      append(cellEnded("cell-one", outcome)); omo.poll();
      append(message("assistant", "stop", LATER)); omo.poll();
      expect(told.slice(-2)).toEqual([["omo", "working", 0, true], ["omo", "idle", 0, true]]);
      expect(omo.backgroundOf("omo")).toBe(0);
    },
  );

  it("uses session header cwd (including incomplete headers), falls back to pane cwd, and distinguishes redisco", async () => {
    const { omo, replace, backgroundCwds } = setup(lines(JSON.stringify({ type: "session", cwd: "/session-project" }), message("assistant", "stop")));
    await omo.refresh(herdr().panes);
    expect([omo.sessionOf("omo")?.cwd, backgroundCwds.at(-1)]).toEqual(["/session-project", "/session-project"]);
    replace(JSON.stringify({ type: "session", cwd: "/another-project" }), message("assistant", "stop")); omo.poll();
    expect([omo.sessionOf("omo")?.cwd, backgroundCwds.at(-1)]).toEqual(["/another-project", "/another-project"]);
    for (const h of ["{torn", JSON.stringify({ type: "session", cwd: 42 }), JSON.stringify({ type: "session", cwd: "" })]) {
      replace(h, message("assistant", "stop")); omo.poll();
      expect([omo.sessionOf("omo")?.cwd, backgroundCwds.at(-1)]).toEqual(["/work", "/work"]);
    }

    const inc = setup('{"type":"session","cwd":');
    await inc.omo.refresh(herdr().panes);
    expect(inc.omo.sessionOf("omo")?.cwd).toBe("/work");
    inc.append('"/session-project"}', message("assistant", "stop")); inc.omo.poll();
    expect([inc.omo.sessionOf("omo")?.cwd, inc.backgroundCwds.at(-1)]).toEqual(["/session-project", "/session-project"]);

    const f = setup();
    await f.omo.refresh(herdr().panes);
    await f.redisco("delete");
    await f.redisco({ path: FILE, startedAt: null });
    expect(f.found.filter((id) => id === "omo")).toEqual(["omo", "omo"]);
    expect(f.again[f.found.indexOf("omo")]).toBe(false);
    expect(f.again[f.found.lastIndexOf("omo")]).toBe(true);
  });

  it("reads RUN/DONE in events and snapshots, suppresses DONE on model error until retry answers (#687)", async () => {
    const { omo, told, append, state } = setup();
    const completions = new CompletionTracker(null);
    const served = () => completions.readSnapshot(async () => { const raw = herdr(); await omo.refresh(raw.panes); return omo.apply(raw); });
    expect(statuses(await served())).toEqual({ omo: "omo/idle", lost: "omo/idle", claude: "claude/working", shell: "null/unknown" });
    expect([omo.tracks("omo"), omo.tracks("lost"), omo.runs("lost"), omo.runs("claude")]).toEqual([true, false, true, false]);
    append(message("user")); omo.poll();
    expect(told).toEqual([["omo", "working", 0, true]]);
    expect(completions.observe("omo", "working", "omo")).toBe("working");
    for (let i = 0; i < 3; i++) { state.clock += 10_000; expect(statuses(await served())["omo"]).toBe("omo/working"); }
    append(message("assistant", "toolUse"), message("toolResult")); omo.poll();
    expect(told).toHaveLength(1);
    append(message("assistant", "stop")); omo.poll();
    expect(told.at(-1)).toEqual(["omo", "idle", 0, true]);
    expect(completions.observe("omo", "idle", "omo")).toBe("done");
    for (let i = 0; i < 3; i++) { state.clock += 10_000; expect(statuses(await served())["omo"]).toBe("omo/done"); }
    append(runtime("omo-senpi:wake")); omo.poll();
    expect(completions.observe("omo", told.at(-1)![1], "omo")).toBe("working");
    expect(statuses(await served())["omo"]).toBe("omo/working");

    const e = setup(), c2 = new CompletionTracker(null);
    const served2 = () => c2.readSnapshot(async () => { const raw = herdr(); await e.omo.refresh(raw.panes); return e.omo.apply(raw); });
    await served2();
    const shown: AgentStatus[] = [];
    const fallback = JSON.stringify({ type: "model_change", timestamp: "2026-10-02T00:01:00.050Z", provider: "eons", modelId: "GLM-5.3", reason: "fallback", originalModelId: "DeepSeek-V4.1-Flash" });
    for (const batch of [
      [message("user"), message("assistant", "toolUse"), message("toolResult")],
      [failure("The model provider could not complete the request after 5 retries. Try again or choose another model with /model."), bookkeeping("senpi.hooks.stop-state"), fallback],
      [message("assistant", "toolUse"), message("toolResult")],
      [failure("Request timed out."), bookkeeping("senpi.hooks.stop-state")],
    ]) { e.append(...batch); e.omo.poll(); shown.push(...e.settle(c2)); }
    expect(shown).toEqual(["working", "idle", "working", "idle"]);
    for (let i = 0; i < 3; i++) { e.state.clock += 10_000; expect(statuses(await served2())["omo"]).toBe("omo/idle"); }
    expect(c2.current("omo")).toBe("idle");
    e.append(message("assistant", "stop", LATER)); e.omo.poll(); shown.push(...e.settle(c2));
    expect(shown.slice(4)).toEqual(["done"]);
    expect(statuses(await served2())["omo"]).toBe("omo/done");
    e.append(message("user")); e.omo.poll(); shown.push(...e.settle(c2));
    e.append(message("assistant", "stop")); e.omo.poll(); shown.push(...e.settle(c2));
    expect(shown.slice(5)).toEqual(["working", "done"]);
  });

  it("coordinates extension began/ended signals across retries, failed reads, late starts, session switches, and timeouts", async () => {
    const s1 = setup(lines(message("user")));
    await s1.omo.refresh(herdr().panes);
    expect(s1.told).toEqual([["omo", "working", 0, true]]);
    s1.omo.told("omo", "began");
    for (let retry = 0; retry < 5; retry++) { s1.append(failure("Connection error."), bookkeeping("senpi.hooks.stop-state")); s1.state.clock += 9_000; s1.omo.poll(); }
    expect(s1.told).toHaveLength(1);
    s1.omo.told("omo", "ended"); s1.omo.poll();
    expect(s1.told.at(-1)).toEqual(["omo", "idle", 0, true, "failed"]);
    s1.append(message("user")); s1.omo.told("omo", "began"); s1.omo.poll();
    s1.append(failure("Connection error.")); s1.omo.poll();
    s1.append(message("assistant", "stop", LATER)); s1.omo.told("omo", "ended"); s1.omo.poll();
    expect(s1.told.slice(2)).toEqual([["omo", "working", 0, true], ["omo", "idle", 0, true]]);

    const s2 = setup(lines(message("user")));
    await s2.omo.refresh(herdr().panes);
    s2.omo.told("omo", "began"); s2.append(failure("Connection error.")); s2.omo.poll();
    s2.append(message("assistant", "stop", LATER)); s2.state.failing = true; s2.omo.told("omo", "ended"); s2.omo.poll();
    expect(s2.told).toEqual([["omo", "working", 0, true]]);
    s2.state.failing = false; s2.omo.poll();
    expect(s2.told).toEqual([["omo", "working", 0, true], ["omo", "idle", 0, true]]);

    const s3 = setup(lines(message("user")));
    await s3.omo.refresh(herdr().panes);
    s3.append(message("assistant", "stop")); s3.omo.poll();
    s3.omo.told("omo", "began"); s3.omo.poll(); s3.omo.told("omo", "ended"); s3.omo.poll();
    expect(s3.told).toEqual([["omo", "working", 0, true], ["omo", "idle", 0, true]]);
    s3.omo.told("omo", "began"); s3.append(message("user")); s3.omo.poll();
    s3.append(failure("Connection error.")); s3.omo.poll();
    expect(s3.told.slice(2)).toEqual([["omo", "working", 0, true]]);

    const s4 = setup(lines(message("user")));
    await s4.omo.refresh(herdr().panes);
    s4.omo.told("omo", "began"); s4.append(failure("Connection error.")); s4.omo.poll();
    for (let retry = 0; retry < 5; retry++) { s4.state.clock += 11_000; s4.omo.told("omo", "began"); s4.omo.poll(); }
    s4.state.clock += 59_000; s4.omo.poll(); expect(s4.told).toHaveLength(1);
    s4.state.clock += 1_000; s4.omo.poll(); expect(s4.told.at(-1)).toEqual(["omo", "idle", 0, true, "failed"]);

    const s5 = setup(lines(message("user")));
    await s5.omo.refresh(herdr().panes);
    s5.omo.told("omo", "began"); s5.append(failure("Connection error.")); s5.omo.poll();
    expect(s5.told).toHaveLength(1);
    s5.files[OTHER_FILE] = lines(message("user"), message("assistant", "stop", LATER));
    await s5.redisco({ path: OTHER_FILE, startedAt: null });
    expect(statuses(s5.omo.apply(herdr()))["omo"]).toBe("omo/idle");

    const s6 = setup(lines(message("user")));
    await s6.omo.refresh(herdr().panes);
    s6.omo.told("omo", "began"); s6.append(message("assistant", "stop")); s6.omo.poll();
    s6.state.clock += 59_000; s6.omo.poll(); expect(s6.told).toEqual([["omo", "working", 0, true]]);
    s6.state.clock += 1_000; s6.omo.poll(); expect(s6.told.at(-1)).toEqual(["omo", "idle", 0, true]);
    s6.omo.told("omo", "began"); s6.omo.ended("omo");
    await s6.omo.refresh(herdr().panes);
    expect(statuses(s6.omo.apply(herdr()))["omo"]).toBe("omo/idle");
  });

  it("handles error/DONE transitions across lost lookups, switched sessions, and fresh adoption (#687)", async () => {
    const s1 = setup(lines(message("user"))), c1 = new CompletionTracker(null);
    await s1.omo.refresh(herdr().panes);
    s1.append(message("assistant", "stop")); s1.omo.poll();
    expect(s1.settle(c1)).toEqual(["working", "done"]);
    s1.append(message("user"), failure("Request timed out.")); s1.omo.poll();
    expect(s1.settle(c1)).toEqual(["idle"]);
    expect(c1.present(herdr()).panes.find((p) => p.pane_id === "omo")!.agent_status).toBe("idle");

    const s2 = setup(lines(message("user"), failure("Request timed out."))), c2 = new CompletionTracker(null);
    await s2.omo.refresh(herdr().panes); expect(s2.settle(c2)).toEqual(["idle"]);
    await s2.redisco({ path: null, startedAt: null });
    s2.append(message("assistant", "stop", LATER));
    await s2.redisco({ path: FILE, startedAt: null });
    expect(s2.settle(c2)).toEqual(["done"]);

    const s3 = setup(lines(message("user"), failure("Request timed out."))), c3 = new CompletionTracker(null);
    await s3.omo.refresh(herdr().panes); expect(s3.settle(c3)).toEqual(["idle"]);
    s3.files[OTHER_FILE] = lines(message("user"), message("assistant", "stop", LATER));
    await s3.redisco({ path: OTHER_FILE, startedAt: null });
    expect(s3.settle(c3)).not.toContain("done");
    expect(c3.current("omo")).toBe("idle");

    const s4 = setup(lines(message("user"), failure("Request timed out."))), c4 = new CompletionTracker(null);
    await s4.omo.refresh(herdr().panes); expect(s4.settle(c4)).toEqual(["idle"]);
    await s4.redisco({ path: null, startedAt: null });
    expect(c4.observe("omo", "working", "omo")).toBe("working");
    expect(c4.observe("omo", "idle", "omo")).toBe("done");
    expect(c4.seen("omo")).toBe(true);
    s4.append(message("assistant", "stop", LATER));
    await s4.redisco({ path: FILE, startedAt: null });
    expect(s4.settle(c4)).not.toContain("done");
    expect(c4.current("omo")).toBe("idle");

    const c5 = new CompletionTracker(null);
    expect(c5.observe("omo", "working", "omo")).toBe("working");
    expect(c5.observe("omo", "idle", "omo")).toBe("done");
    const s5 = setup(lines(message("user"), failure("Request timed out.")));
    await s5.omo.refresh(herdr().panes);
    expect(s5.settle(c5)).not.toContain("idle");
    expect(c5.current("omo")).toBe("done");
  });

  it("restores INPUT when an unanswered call predates the last megabyte and serves requests during a 16 MiB replay", async () => {
    const small = setup(lines(asking("old", false), acceptedResult("old"), message("toolResult", undefined, undefined, "x".repeat(1_200_000)), message("assistant", "stop")));
    await small.omo.refresh(herdr().panes);
    expect(statuses(small.omo.apply(herdr()))["omo"]).toBe("omo/blocked");

    const path = join(root, "responsive_01a0f88b-481c-7139-8125-c9cd453b9e17.jsonl");
    writeFileSync(path, lines(message("user"), asking("old", false), acceptedResult("old"), message("toolResult", undefined, undefined, "x".repeat(16 * 1024 * 1024)), message("assistant", "stop")));
    const started = Promise.withResolvers<void>(), told: AgentStatus[] = [];
    let finished = false;
    const omo = new OmoStatus({
      discover: async () => new Map([["omo", { path, startedAt: null }]]),
      snapshot: async () => herdr(), background: () => new Map(),
      onChange: (_id, s) => told.push(s),
      turnAfter: (turn, line) => { started.resolve(); return omoTurnAfter(turn, line); },
    });
    await withTestServer({ machines: false, sidecar: false, tailscaleOwner: null }, async (app) => {
      const health = () => app.fetch("/api/health?scope=bridge", { signal: AbortSignal.timeout(5000) });
      expect((await health()).status).toBe(200);
      const replay = omo.refresh(herdr().panes).then(() => { finished = true; });
      try {
        await started.promise;
        const response = await health();
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ ok: true });
        expect(finished).toBe(false);
        expect(told).toEqual([]);
        await replay;
        expect(told).toEqual(["blocked"]);
        expect(statuses(omo.apply(herdr()))["omo"]).toBe("omo/blocked");
      } finally { omo.stop(); await replay; }
    });
  });

  it.each(["omo", "gjc"] as const)("publishes one %s baseline and coalesces polls during a large replay", async (agent) => {
    const path = join(root, `${agent}-baseline.jsonl`);
    writeFileSync(path, lines(message("user"), message("assistant", "stop", undefined, "x".repeat(2 * 1024 * 1024))));
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), told: AgentStatus[] = [];
    let reads = 0;
    const deps = {
      discover: async () => new Map([["omo", { path, startedAt: null }]]),
      snapshot: async () => herdr(), onChange: (_id: string, s: AgentStatus) => told.push(s), background: () => new Map<string, number>(),
      file: {
        stat: () => ({ size: statSync(path).size, id: "1" }),
        lines: async (_p: string, from: number, size: number, each: (l: OmoLine) => void) => {
          reads++; started.resolve(); await release.promise;
          const fd = openSync(path, "r");
          try { return readLines(fd, from, size, each); } finally { closeSync(fd); }
        },
      },
    };
    const statusTracker = agent === "omo" ? new OmoStatus(deps) : createGjcStatus(deps);
    const replay = statusTracker.refresh(herdr().panes);
    try {
      await started.promise;
      const poll = statusTracker.poll();
      expect(reads).toBe(1);
      expect(told).toEqual([]);
      if (agent === "gjc") expect(statusTracker.tracks("omo")).toBe(false);
      release.resolve();
      await Promise.all([replay, poll]);
      expect(told).toEqual([]);
      expect(statusTracker.tracks("omo")).toBe(true);
      appendFileSync(path, lines(message("user")));
      const append = statusTracker.poll();
      if (agent === "gjc") {
        expect(statusTracker.tracks("omo")).toBe(false);
        expect(statusTracker.apply(snapshotOf(pane("omo", "gjc", "working"))).panes[0]?.agent_status).toBe("working");
      }
      await append;
      expect(told).toEqual(["working"]);
    } finally { statusTracker.stop(); release.resolve(); await replay; }
  });

  it("does not start replay when stopped during discovery and replays truncated appends from zero", async () => {
    const discovery = Promise.withResolvers<Map<string, OmoPane>>(), told: AgentStatus[] = [];
    const omo = new OmoStatus({ discover: () => discovery.promise, snapshot: async () => herdr(), onChange: (_id, s) => told.push(s), background: () => new Map() });
    const refresh = omo.refresh(herdr().panes);
    omo.stop();
    discovery.resolve(new Map([["omo", { path: FILE, startedAt: null }]]));
    await refresh;
    expect(omo.runs("omo")).toBe(false);
    expect(told).toEqual([]);

    const path = join(root, "truncated-append.jsonl");
    writeFileSync(path, lines(message("assistant", "stop")));
    const started = Promise.withResolvers<void>(), told2: AgentStatus[] = [];
    let appended = false;
    const omo2 = new OmoStatus({
      discover: async () => new Map([["omo", { path, startedAt: null }]]), snapshot: async () => herdr(),
      onChange: (_id, s) => told2.push(s), background: () => new Map(),
      turnAfter: (turn, line) => { if (appended) started.resolve(); return omoTurnAfter(turn, line); },
    });
    await omo2.refresh(herdr().panes);
    appendFileSync(path, lines(message("user"), message("toolResult", undefined, undefined, "x".repeat(2 * 1024 * 1024))));
    appended = true;
    const replay = omo2.poll();
    try {
      await started.promise;
      writeFileSync(path, lines(asking("replacement", false), bookkeeping("x".repeat(1024))));
      await replay;
      expect(told2).toEqual([]);
      await omo2.poll();
      expect(told2).toEqual(["blocked"]);
    } finally { omo2.stop(); await replay; }
  });

  it.each(["session", "removed", "agent", "stop", "replace", "truncate", "peer"] as const)(
    "handles %s during an in-flight replay without stale publication",
    async (change) => {
      const path = join(root, `${change}_01a0f88b-481c-7139-8125-c9cd453b9e17.jsonl`), other = join(root, `${change}-other.jsonl`);
      writeFileSync(path, lines(message("user"), message("toolResult", undefined, undefined, "x".repeat(2 * 1024 * 1024))));
      writeFileSync(other, lines(message("assistant", "stop")));
      const started = Promise.withResolvers<void>(), told: AgentStatus[] = [];
      let reduced = 0;
      const found = new Map<string, OmoPane>([["omo", { path, startedAt: null }]]);
      if (change === "peer") found.set("peer", { path: null, startedAt: null });
      const omo = new OmoStatus({
        discover: async () => new Map(found), snapshot: async () => herdr(), onChange: (_id, s) => told.push(s),
        background: () => new Map(), refreshMs: 0,
        turnAfter: (turn, line) => { reduced++; started.resolve(); return omoTurnAfter(turn, line); },
      });
      const replay = omo.refresh(herdr().panes);
      try {
        await started.promise;
        if (change === "session") { found.set("omo", { path: other, startedAt: null }); await omo.refresh(herdr().panes); }
        else if (change === "removed") { found.clear(); await omo.refresh(herdr().panes); }
        else if (change === "agent") omo.named("omo", "codex");
        else if (change === "peer") omo.named("peer", "codex");
        else if (change === "stop") omo.stop();
        else if (change === "replace") renameSync(other, path);
        else writeFileSync(path, lines(message("assistant", "stop")));
        await replay;
        expect(told).toEqual(change === "peer" ? ["working"] : []);
        if (change === "session") expect([omo.pathOf("omo"), reduced]).toEqual([other, 2]);
        if (change === "removed" || change === "agent") expect(omo.runs("omo")).toBe(false);
        if (change === "stop") expect(reduced).toBe(1);
        if (change === "replace" || change === "truncate") {
          expect(reduced).toBe(1);
          await omo.poll();
          expect(told).toEqual([]);
          expect(statuses(omo.apply(herdr()))["omo"]).toBe("omo/idle");
        }
      } finally { omo.stop(); await replay; }
    },
  );

  it("reads INPUT for blocking/non-blocking questions, catches finishes across rediscovery/replacement, and adopts running turns", async () => {
    const q = setup();
    await q.omo.refresh(herdr().panes);
    q.append(message("user"), asking("q1", true)); q.omo.poll();
    expect(q.told.at(-1)).toEqual(["omo", "blocked", 0, true]);
    expect(statuses(q.omo.apply(herdr()))["omo"]).toBe("omo/blocked");
    q.append(result("q1")); q.omo.poll();
    expect(q.told.at(-1)).toEqual(["omo", "working", 0, true]);
    q.append(asking("q2", false), acceptedResult("q2"), message("assistant", "stop")); q.omo.poll();
    expect(q.told.at(-1)).toEqual(["omo", "blocked", 0, true]);
    q.append(settled("q2")); q.omo.poll();
    expect(q.told.at(-1)).toEqual(["omo", "idle", 0, true]);

    const mid = setup(lines(message("user")));
    await mid.omo.refresh(herdr().panes);
    expect(mid.told).toEqual([["omo", "working", 0, true]]);
    mid.state.clock += 10_000;
    mid.state.during = () => mid.append(message("assistant", "stop"));
    await mid.omo.refresh(herdr().panes);
    expect(mid.told.slice(1)).toEqual([["omo", "idle", 0, true]]);

    const gap = setup(lines(message("user")));
    await gap.omo.refresh(herdr().panes);
    await gap.redisco("delete");
    gap.append(message("assistant", "stop"));
    await gap.redisco({ path: FILE, startedAt: null });
    expect(gap.told).toEqual([["omo", "working", 0, true], ["omo", "idle", 0, true]]);
    gap.append(message("user")); gap.omo.poll();
    await gap.redisco({ path: null, startedAt: null });
    gap.append(message("assistant", "stop"));
    await gap.redisco({ path: FILE, startedAt: null });
    expect(gap.told.slice(2)).toEqual([["omo", "working", 0, true], ["omo", "idle", 0, true]]);
    gap.replace(message("user"), message("assistant", "stop"), message("user"), message("assistant", "toolUse")); gap.omo.poll();
    expect(gap.told.at(-1)).toEqual(["omo", "working", 0, true]);
    gap.replace(message("user"), message("assistant", "stop"), message("user"), message("assistant", "toolUse"), message("toolResult"), message("assistant", "stop")); gap.omo.poll();
    expect(gap.told.at(-1)).toEqual(["omo", "idle", 0, true]);

    const watch = setup(lines(message("user"))), wc = new CompletionTracker(null);
    await watch.omo.refresh(herdr().panes);
    watch.append(message("assistant", "stop")); watch.omo.poll();
    expect(watch.told.map(([id, s]) => wc.observe(id, s, "omo"))).toEqual(["working", "done"]);

    const adopt = setup(lines(message("user"))), ac = new CompletionTracker(null);
    ac.observe("omo", "working", "claude");
    expect(ac.observe("omo", "idle", "claude")).toBe("done");
    const raw = herdr();
    await adopt.omo.refresh(raw.panes);
    ac.observe("lost", "working", "codex");
    expect(ac.observe("lost", "unknown", "codex")).toBe("done");
    for (const id of adopt.found) ac.adopt(id, "omo", OMO_ALIASES);
    expect(adopt.found.sort()).toEqual(["lost", "omo"]);
    expect(ac.current("lost")).toBeUndefined();
    expect(ac.observe("lost", "idle", "omo")).toBe("idle");
    expect(adopt.told).toEqual([["omo", "working", 0, true]]);
    expect(statuses(ac.present(adopt.omo.apply(raw)))["omo"]).toBe("omo/working");
    ac.observe("lost", "working", "omo");
    expect(ac.observe("lost", "idle", "omo")).toBe("done");
    expect(statuses(ac.present(adopt.omo.apply(herdr())))["lost"]).toBe("omo/done");
  });

  it("respects process start times, agent switches, failed reads, background updates, and remote frames", async () => {
    const stale = setup(lines(message("user", undefined, "2026-10-02T00:00:10.000Z"), message("assistant", "toolUse", "2026-10-02T00:00:12.000Z")));
    stale.state.discovered.set("omo", { path: FILE, startedAt: Date.parse("2026-10-02T00:05:00.000Z") });
    const raw = herdr();
    await stale.omo.refresh(raw.panes);
    expect(statuses(stale.omo.apply(raw))["omo"]).toBe("omo/idle");
    await stale.redisco({ path: FILE, startedAt: null }, raw.panes);
    expect([statuses(stale.omo.apply(raw))["omo"], stale.told]).toEqual(["omo/idle", []]);
    await stale.redisco("delete", raw.panes);
    await stale.redisco({ path: FILE, startedAt: null }, raw.panes);
    expect([statuses(stale.omo.apply(raw))["omo"], stale.told]).toEqual(["omo/idle", []]);
    stale.append(message("user", undefined, "2026-10-02T00:06:00.000Z")); stale.omo.poll();
    expect(stale.told).toEqual([["omo", "working", 0, true]]);

    const earlyStart = setup(lines(message("user", undefined, "2026-10-02T00:00:10.000Z"), message("assistant", "toolUse", "2026-10-02T00:00:12.000Z")));
    earlyStart.state.discovered.set("omo", { path: null, startedAt: Date.parse("2026-10-02T00:05:00.000Z") });
    await earlyStart.omo.refresh(herdr().panes);
    await earlyStart.redisco({ path: FILE, startedAt: null });
    expect([statuses(earlyStart.omo.apply(herdr()))["omo"], earlyStart.told]).toEqual(["omo/idle", []]);

    const sw = setup();
    await sw.omo.refresh(herdr().panes);
    for (const name of [null, "claude", "pi", "omo"]) expect(sw.omo.named("omo", name)).toBe(false);
    expect(sw.omo.tracks("omo")).toBe(true);
    expect(sw.omo.named("omo", "codex")).toBe(true);
    expect(sw.omo.named("omo", "codex")).toBe(false);
    expect([sw.omo.tracks("omo"), sw.omo.runs("omo")]).toEqual([false, false]);
    sw.state.discovered.delete("omo");
    await sw.omo.refresh(herdr().panes);
    expect(sw.state.lookups).toBe(2);

    const race = setup(lines(message("user")));
    await race.omo.refresh(herdr().panes);
    race.state.clock += 10_000;
    race.state.during = () => { race.omo.named("omo", "codex"); };
    await race.omo.refresh(herdr().panes);
    expect([race.omo.runs("omo"), race.told]).toEqual([false, [["omo", "working", 0, true]]]);
    race.state.during = () => {};
    await race.omo.refresh(herdr().panes);
    await race.redisco("delete");
    expect(race.omo.named("omo", "codex")).toBe(true);

    const again = setup(lines(message("user"))), ac = new CompletionTracker(null);
    await again.omo.refresh(herdr().panes);
    expect(ac.observe(again.told.at(-1)![0], again.told.at(-1)![1], "omo")).toBe("working");
    await again.redisco({ path: null, startedAt: null });
    expect(ac.observe("omo", "idle", "omo")).toBe("done");
    await again.redisco({ path: FILE, startedAt: null });
    expect(again.told).toHaveLength(2);
    expect(ac.observe(again.told.at(-1)![0], again.told.at(-1)![1], "omo")).toBe("working");

    const cSnap = new CompletionTracker(null);
    let release = (_: SessionSnapshot) => {};
    const reading = cSnap.readSnapshot(() => new Promise<SessionSnapshot>((r) => { release = r; }));
    cSnap.observe("omo", "blocked", "codex");
    cSnap.adopt("omo", "omo", OMO_ALIASES);
    release(snapshotOf(pane("omo", "omo", "idle")));
    expect(statuses(await reading)["omo"]).toBe("omo/idle");
    cSnap.observe("omo", "done", "codex");
    cSnap.adopt("omo", "omo", OMO_ALIASES);
    expect(cSnap.current("omo")).toBeUndefined();

    const failRead = setup();
    await failRead.omo.refresh(herdr().panes);
    failRead.state.failing = true; failRead.append(message("user")); failRead.omo.poll();
    expect(failRead.told).toEqual([]);
    failRead.state.failing = false; failRead.omo.poll();
    expect(failRead.told).toEqual([["omo", "working", 0, true]]);
    failRead.state.failing = true; failRead.replace(message("user")); failRead.omo.poll();
    failRead.state.failing = false; failRead.omo.poll();
    expect(failRead.told).toHaveLength(1);
    failRead.append(message("assistant", "stop")); failRead.omo.poll();
    expect(failRead.told.slice(1)).toEqual([["omo", "idle", 0, true]]);

    const bg = setup();
    await bg.omo.refresh(herdr().panes);
    bg.state.background = 2; bg.omo.poll();
    expect([bg.told, bg.omo.backgroundOf("omo")]).toEqual([[["omo", "idle", 2, false]], 2]);
    bg.state.background = 0; bg.omo.poll();
    expect(bg.told.at(-1)).toEqual(["omo", "idle", 0, false]);

    const dir = join(root, "sessions");
    writeFiles(dir, { "session-holders/01a0f88b/4242.json": JSON.stringify({ pid: 4242, processStartedAtMs: 1_790_000_000_000 }) });
    expect([holderStartedAt(dir, 4242), holderStartedAt(dir, 4243), holderStartedAt(join(root, "nowhere"), 4242)]).toEqual([1_790_000_000_000, null, null]);
    expect([earliestStart([1_790_000_000_000, null]), earliestStart([5, 3]), earliestStart([null])]).toEqual([1_790_000_000_000, 3, null]);

    const frame = (background_tasks?: number) => ({ type: "pane-status" as const, pane_id: "omo", agent_status: "working" as const, ...(background_tasks === undefined ? {} : { background_tasks }) });
    const two = paneAfterStatus(pane("omo", "omo", "idle"), frame(2));
    expect(two).toMatchObject({ agent_status: "working", background_tasks: 2 });
    expect(paneAfterStatus(two, frame())).toMatchObject({ background_tasks: 2 });
    expect("background_tasks" in paneAfterStatus(two, frame(0))).toBe(false);
    const waiting = paneAfterStatus(pane("omo", "claude", "working"), { type: "pane-status", pane_id: "omo", agent_status: "done", background_tasks: 1, background_wait: true });
    expect(waiting).toMatchObject({ agent_status: "done", background_tasks: 1, background_wait: true });
    const over = paneAfterStatus(waiting, { type: "pane-status", pane_id: "omo", agent_status: "done", background_tasks: 1 });
    expect(["background_wait" in over, over.background_tasks]).toEqual([false, 1]);

    const cached = setup();
    await cached.omo.refresh(herdr().panes);
    await cached.omo.refresh(herdr().panes);
    expect(cached.state.lookups).toBe(1);
    cached.state.clock += 6000;
    await cached.omo.refresh(herdr().panes);
    expect(cached.state.lookups).toBe(2);
  });
});
