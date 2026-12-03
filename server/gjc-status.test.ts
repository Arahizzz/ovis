import { afterAll, describe, expect, it, spyOn } from "bun:test";
import * as darwinProcess from "./darwin-process.ts";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { AgentStatus, HerdrPane, SessionSnapshot } from "../shared/protocol.ts";
import { CompletionTracker, type OmoRest } from "./completion.ts";
import { Finishes } from "./finishes.ts";
import { createGjcStatus, gjcPanes, gjcTurnAfter, readOmoSnapshot, reconcileProviderStatus } from "./gjc-status.ts";
import { noTurn, OMO_ALIASES, OmoStatus, type OmoLine, type OmoPane, type OmoTurn } from "./omo-status.ts";
import { tempTracker } from "./server-test-helpers.ts";

const JOB_AT = "2026-10-02T00:00:15.000Z";
const result = (toolName: string, details: unknown, text = "") => JSON.stringify({ type: "message", timestamp: JOB_AT, message: { role: "toolResult", toolName, toolCallId: "c", content: [{ type: "text", text }], details } });
const taskStarted = (...ids: string[]) => result("task", { async: { state: "running", jobId: ids[0], type: "task" } },
  `Started ${ids.length} background task jobs using executor.\n${ids.map((id) => `- \`${id}\` (job \`${id}\`)`).join("\n")}`);
const bashStarted = (id: string) => result("bash", { async: { state: "running", jobId: id, type: "bash" } }, `Background job ${id} started: x`);
const delivered = (...ids: string[]) => JSON.stringify({ type: "custom_message", customType: "async-result", display: true, content: "…", timestamp: "2026-10-02T00:00:40.000Z", details: { jobs: ids.map((jobId) => ({ jobId, type: "task" })) } });
const message = (role: string, stopReason?: string, at = "2026-10-02T00:00:10.000Z", text = "") =>
  JSON.stringify({ type: "message", id: "x", parentId: null, timestamp: at, message: { role, content: [{ type: "text", text }], ...(stopReason ? { stopReason } : {}) } });
const asking = (id = "q1", extra: Record<string, unknown> = {}) => JSON.stringify({ type: "message", timestamp: "2026-10-02T00:00:30.000Z", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id, name: "ask", arguments: { question: "Which way?" }, ...extra }] } });
const askResult = (id = "q1", isError = false) => JSON.stringify({ type: "message", timestamp: "2026-10-02T00:00:40.000Z", message: { role: "toolResult", toolCallId: id, toolName: "ask", content: [], ...(isError ? { isError } : {}) } });
const asyncResult = (display = false) => JSON.stringify({ type: "custom_message", customType: "async-result", display, content: "…", timestamp: "2026-10-02T00:00:20.000Z" });
const bookkeeping = (customType: string) => JSON.stringify({ type: "custom", customType });
const lines = (...entries: string[]) => entries.join("\n") + "\n";
const status = (turn: OmoTurn, entry: string) => gjcTurnAfter(turn, { text: entry });
const reduce = (...entries: string[]) => entries.reduce(status, noTurn());
const reduceFrom = (turn: OmoTurn, ...entries: string[]) => entries.reduce(status, turn);

const tracker = tempTracker("herdr-gjc-status-");
const root = tracker.make();
afterAll(() => tracker.cleanup());

describe("a GJC turn, read from its transcript", () => {
  it("tracks prompts, tool calls, stops, errors/aborts, and unknown/missing stopReasons", () => {
    const u = message("user"), tu = message("assistant", "toolUse"), tr = message("toolResult"), stop = message("assistant", "stop"), err = message("assistant", "error");
    for (const [entries, expected] of [
      [[u], "working"], [[u, tu], "working"], [[u, tu, tr], "working"],
      [[u, tu, tr, stop], "idle"], [[u, message("assistant", "length")], "idle"],
      [[u, err, tu], "working"],
    ] as const) expect(reduce(...entries).status).toBe(expected);
    expect(reduce(message("user", undefined, "2026-10-02T00:01:00.000Z")).at).toBe(Date.parse("2026-10-02T00:01:00.000Z"));
    expect(reduce(u, err)).toMatchObject({ status: "idle", failed: true });
    expect(reduce(u, message("assistant", "aborted"))).toMatchObject({ status: "idle", failed: true });
    const answered = reduce(u, err, stop);
    expect([answered.status, answered.failed ?? null]).toEqual(["idle", null]);

    const unknown = JSON.stringify({ type: "message", timestamp: "2026-10-02T00:00:30.000Z", message: { role: "assistant", content: [], stopReason: "suspended" } });
    const bare = JSON.stringify({ type: "message", timestamp: "2026-10-02T00:00:30.000Z", message: { role: "assistant", content: [] } });
    expect(reduceFrom(noTurn(), unknown, bare).status).toBeNull();
    expect(reduceFrom({ status: "working", at: null, asks: [] }, unknown, bare).status).toBe("working");
    expect(reduceFrom({ status: "idle", at: null, asks: [] }, unknown, bare).status).toBe("idle");
  });

  it("wakes on async-result, task-notification, and cron-fire only, and ignores non-object/non-wake records", () => {
    const rested = [message("user"), message("assistant", "stop")];
    const wake = (customType: string) => JSON.stringify({ type: "custom_message", customType, display: false, triggerTurn: true, deliverAs: "followUp", content: "…", timestamp: "2026-10-02T00:00:20.000Z" });
    for (const w of [asyncResult(), asyncResult(true), wake("async-result"), wake("task-notification"), wake("cron-fire")]) {
      expect(reduce(...rested, w).status).toBe("working");
    }
    for (const note of [
      bookkeeping("gjc.model_change"), bookkeeping("senpi.hooks.stop-state"), bookkeeping("task-notification"),
      JSON.stringify({ type: "custom_message", customType: "omo-senpi:wake", display: false }),
      JSON.stringify({ type: "custom_message", customType: "async-task", display: true }),
      JSON.stringify({ type: "custom_message", customType: "task-notificationed" }),
      JSON.stringify({ type: "custom_message", content: "no type named" }),
      JSON.stringify({ type: "session", cwd: "/work" }),
      message("assistant", "stop", "2026-10-02T00:00:30.000Z", "the async-result arrived"), "not json",
    ]) expect(reduce(...rested, note).status).toBe("idle");
    expect(reduce(bookkeeping("x"), "not json").status).toBeNull();

    for (const entry of ["null", "[null]", `[${message("user")}]`, "42", '"async-result"', "not json", "{"]) {
      expect(() => gjcTurnAfter(noTurn(), { text: entry })).not.toThrow();
      expect(gjcTurnAfter(noTurn(), { text: entry }).status).toBeNull();
      expect(gjcTurnAfter({ status: "working", at: 1, asks: [] }, { text: entry })).toMatchObject({ status: "working", at: 1 });
    }
  });

  it("tracks detached background jobs, open ask calls, and projected large records", () => {
    const ids = (...entries: string[]) => reduce(...entries).detached?.map((job) => job.id) ?? [];
    const ran = [message("user"), message("assistant", "toolUse"), taskStarted("0-A", "1-B"), bashStarted("bg_1"), message("assistant", "stop")];
    expect(reduce(...ran)).toMatchObject({ status: "idle", detached: [{ id: "0-A", at: Date.parse(JOB_AT) }, { id: "1-B" }, { id: "bg_1" }] });
    expect(reduce(...ran, delivered("0-A", "bg_1"))).toMatchObject({ status: "working", detached: [{ id: "1-B" }] });
    expect(ids(...ran, result("subagent", { subagents: [{ id: "0-A", jobId: "0-A", status: "completed" }, { id: "1-B", jobId: "1-B", status: "running" }] }))).toEqual(["1-B", "bg_1"]);
    expect(ids(...ran, result("job", { jobs: [{ id: "bg_1", status: "failed" }], cancelled: [{ id: "1-B", status: "cancelled" }] }))).toEqual(["0-A"]);
    expect(ids(...ran, result("job", { jobs: [{ id: "bg_1", status: "paused" }] }))).toEqual(["0-A", "1-B"]);
    expect(ids(message("user"), result("task", { async: { state: "running", jobId: "0-Fix", type: "task" } },
      "Started 1 background task job using executor.\n- `0-Fix` (job `0-Fix`) — retry what (job `0-Old`) left half done"), message("assistant", "stop"))).toEqual(["0-Fix"]);
    expect(ids(message("user"), result("task", { async: { state: "completed", jobId: "2-C", type: "task" } }, "(job `2-C`)"),
      result("task", { results: [] }, "(job `3-D`)"), message("user", undefined, undefined, "(job `4-E`)"), message("assistant", "stop"))).toEqual([]);

    const u = message("user");
    const asked = reduce(u, asking("q1"));
    expect(asked).toMatchObject({ status: "working" });
    expect(asked.asks.map((c) => c.id)).toEqual(["q1"]);
    expect(reduce(u, asking("q1"), message("assistant", "toolUse", "2026-10-02T00:00:35.000Z", "thinking")).asks).toHaveLength(1);
    expect(reduce(u, asking("q1"), askResult("other")).asks).toHaveLength(1);
    expect(reduce(u, asking("q1"), askResult("q1")).asks).toEqual([]);
    expect(reduce(u, asking("q2"), askResult("q2", true)).asks).toEqual([]);
    expect(reduce(u, asking(""), asking("q3", { incomplete: true })).asks).toEqual([]);
    for (const stopped of ["stop", "error", "aborted"]) {
      expect(reduce(u, asking("unexecuted").replace('"stopReason":"toolUse"', `"stopReason":"${stopped}"`)).asks).toEqual([]);
    }

    const big = "x".repeat(200_000);
    const long = message("assistant", "toolUse").replace('"content":[', `"content":[{"type":"thinking","thinking":"${big}"},`);
    expect(gjcTurnAfter(noTurn(), { head: long.slice(0, 4096), tail: long.slice(-4096), record: long }).status).toBe("working");
    expect(gjcTurnAfter(noTurn(), { head: "", tail: "", record: JSON.stringify(JSON.parse(long.replace(big, big.slice(0, 64 * 1024)))) }).status).toBe("working");
    expect(gjcTurnAfter(noTurn(), { head: long.slice(0, 4096), tail: long.slice(-4096) } as OmoLine).status).toBeNull();
    expect(gjcTurnAfter({ status: "working", at: null, asks: [] }, { head: message("assistant", "stop").slice(0, 40), tail: message("assistant", "stop").slice(-40) }).status).toBe("working");
  });
});

describe("a GJC pane's status in place of herdr's provider-child status", () => {
  const pane = (id: string, agent: string | null, s: AgentStatus): HerdrPane => ({ pane_id: id, agent, agent_status: s, cwd: "/work" } as unknown as HerdrPane);
  const snapshotOf = (...panes: HerdrPane[]): SessionSnapshot => ({ panes, agents: panes.map((p) => ({ pane_id: p.pane_id, agent: p.agent, agent_status: p.agent_status })) } as unknown as SessionSnapshot);
  const herdr = () => snapshotOf(pane("gjc", "gjc", "working"), pane("lost", "gjc", "working"), pane("shell", null, "unknown"));
  const FILE = "/s/gjc-session.jsonl";
  const statuses = (snapshot: SessionSnapshot) => Object.fromEntries(snapshot.panes.map((p) => [p.pane_id, `${p.agent}/${p.agent_status}`]));

  function setup(initial = lines(message("user"), message("assistant", "stop"))) {
    const files: Record<string, string> = { [FILE]: initial }, ids: Record<string, string> = {};
    const told: ([string, AgentStatus, number, boolean] | [string, AgentStatus, number, boolean, OmoRest])[] = [];
    const found: string[] = [];
    const state = { discovered: new Map<string, OmoPane>([["gjc", { path: FILE, startedAt: null }], ["lost", { path: null, startedAt: null }]]), lookups: 0, clock: 0, failing: false, during: () => {} };
    const gjc = createGjcStatus({
      discover: async () => { state.lookups += 1; state.during(); return new Map(state.discovered); },
      snapshot: async () => herdr(),
      onChange: (id, s, count, turn, rest) => told.push(rest ? [id, s, count, turn, rest] : [id, s, count, turn]),
      onFound: (id) => found.push(id),
      file: {
        stat: (path) => path in files ? { size: Buffer.byteLength(files[path]!), id: ids[path] ?? "1" } : null,
        lines: (path, from, size, each) => { if (state.failing) return from; const text = Buffer.from(files[path]!).subarray(from, size).toString("utf8"); const whole = text.slice(0, text.lastIndexOf("\n") + 1); for (const line of whole.split("\n").slice(0, -1)) each({ text: line }); return from + Buffer.byteLength(whole); },
      },
      now: () => state.clock,
    });
    const append = (...entries: string[]) => { files[FILE] += lines(...entries); };
    const poll = (...entries: string[]) => { if (entries.length) append(...entries); gjc.poll(); };
    return { gjc, told, found, append, poll, state, files };
  }

  it("identifies native DONE transitions while herdr keeps the provider working at one seq", async () => {
    const { gjc, poll } = setup(lines(message("user")));
    const completions = new CompletionTracker(), finishes = new Finishes(() => "daemon-a");
    const served = async () => finishes.snapshot(await completions.readSnapshot(async () => {
      const raw = herdr();
      for (const agent of raw.agents) agent.state_change_seq = 5;
      await gjc.refresh(raw.panes);
      return gjc.apply(raw);
    }), completions);
    expect((await served()).panes[0]).toMatchObject({ agent_status: "working", finish_id: 0 });
    poll(message("assistant", "stop"));
    const done = await served();
    expect(done.panes[0]).toMatchObject({ agent_status: "done", finish_id: 1 });
    expect(done.agents[0]?.state_change_seq).toBe(5);
    poll(asyncResult());
    await served();
    poll(message("assistant", "stop", "2026-10-02T00:02:00.000Z"));
    expect((await served()).panes[0]).toMatchObject({ agent_status: "done", finish_id: 2 });
  });

  it("reads READY on first idle baseline, RUN/DONE through turns, and READY (not DONE) on error/abort", async () => {
    const { gjc, told, found, state } = setup();
    const completions = new CompletionTracker(null), raw = herdr();
    await gjc.refresh(raw.panes);
    expect(statuses(gjc.apply(raw))).toEqual({ gjc: "gjc/idle", lost: "gjc/working", shell: "null/unknown" });
    expect([gjc.tracks("gjc"), gjc.tracks("lost"), gjc.runs("lost"), gjc.runs("shell")]).toEqual([true, false, true, false]);
    expect(found.sort()).toEqual(["gjc", "lost"]);
    for (const paneId of found) completions.adopt(paneId, "gjc", []);
    expect(told).toEqual([]);
    expect(statuses(completions.present(gjc.apply(raw)))).toMatchObject({ gjc: "gjc/idle", lost: "gjc/working" });
    for (const path of [null, FILE]) { state.discovered.set("gjc", { path, startedAt: null }); state.clock += 10_000; await gjc.refresh(raw.panes); }
    expect(told).toEqual([["gjc", "idle", 0, true]]);

    const run = setup(), runComp = new CompletionTracker(null);
    const served = () => runComp.readSnapshot(async () => { const r = herdr(); await run.gjc.refresh(r.panes); return run.gjc.apply(r); });
    await served();
    run.poll(message("user"));
    expect(run.told).toEqual([["gjc", "working", 0, true]]);
    expect(runComp.observe("gjc", "working", "gjc")).toBe("working");
    for (let i = 0; i < 3; i++) { run.state.clock += 10_000; expect(statuses(await served())["gjc"]).toBe("gjc/working"); }
    run.poll(message("assistant", "toolUse"), message("toolResult"));
    expect(run.told).toHaveLength(1);
    run.poll(message("assistant", "stop"));
    expect(run.told.at(-1)).toEqual(["gjc", "idle", 0, true]);
    expect(runComp.observe("gjc", "idle", "gjc")).toBe("done");
    for (let i = 0; i < 3; i++) { run.state.clock += 10_000; expect(statuses(await served())["gjc"]).toBe("gjc/done"); }
    run.poll(asyncResult());
    expect(runComp.observe("gjc", run.told.at(-1)![1], "gjc")).toBe("working");
    expect(statuses(await served())["gjc"]).toBe("gjc/working");

    const err = setup(lines(message("user"), message("assistant", "toolUse"), message("toolResult"))), errComp = new CompletionTracker(null);
    const errServed = () => errComp.readSnapshot(async () => { const r = herdr(); await err.gjc.refresh(r.panes); return err.gjc.apply(r); });
    await errServed();
    const shown: AgentStatus[] = [];
    const settle = () => { for (const [id, s, , turn, rest] of err.told.splice(0)) if (id === "gjc" && turn) shown.push(errComp.observe(id, s, "gjc", rest)); };
    err.poll(message("assistant", "error", "2026-10-02T00:01:00.000Z")); settle();
    expect(shown).toEqual(["working", "idle"]);
    for (let i = 0; i < 3; i++) { err.state.clock += 10_000; expect(statuses(await errServed())["gjc"]).toBe("gjc/idle"); }
    err.poll(message("assistant", "stop", "2026-10-02T00:02:00.000Z")); settle();
    expect(shown.slice(2)).toEqual(["done"]);
    err.poll(message("user"), message("assistant", "aborted", "2026-10-02T00:03:00.000Z")); settle();
    expect(shown.slice(3)).toEqual(["idle"]);
    expect(statuses(await errServed())["gjc"]).toBe("gjc/idle");
  });

  it("tracks background jobs (live, recorded, pre-start, and rediscovered while unreadable)", async () => {
    const { gjc, told, poll } = setup(lines(message("user")));
    await gjc.refresh(herdr().panes);
    poll(taskStarted("0-A"), message("assistant", "stop", "2026-10-02T00:00:30.000Z"));
    expect(told.at(-1)).toEqual(["gjc", "idle", 1, true]);
    expect(gjc.backgroundOf("gjc")).toBe(1);
    expect(gjc.detachedOf("gjc")).toMatchObject([{ id: "0-A", category: "subagent", status: "running", ended_at: null }]);
    poll(delivered("0-A"));
    expect(told.at(-1)).toEqual(["gjc", "working", 0, true]);
    expect(gjc.backgroundOf("gjc")).toBe(0);

    const recorded = readFileSync(join(import.meta.dir, "fixtures", "gjc-0.18.12-background-task.jsonl"), "utf8").trim().split("\n");
    const rec = setup(lines(recorded[0]!));
    await rec.gjc.refresh(herdr().panes);
    rec.poll(...recorded.slice(1, 4));
    expect(rec.told.at(-1)).toEqual(["gjc", "idle", 1, true]);
    rec.poll(recorded[4]!);
    expect(rec.told.at(-1)).toEqual(["gjc", "working", 0, true]);
    rec.poll(recorded[5]!);
    expect(rec.told.at(-1)).toEqual(["gjc", "idle", 0, true]);

    const bgDoc = lines(message("user"), taskStarted("0-A"), message("assistant", "stop", "2026-10-02T00:00:30.000Z"));
    const prior = setup(bgDoc);
    prior.state.discovered.set("gjc", { path: FILE, startedAt: Date.parse("2026-10-02T00:00:20.000Z") });
    await prior.gjc.refresh(herdr().panes);
    expect([prior.gjc.backgroundOf("gjc"), prior.gjc.detachedOf("gjc")]).toEqual([0, []]);

    const kept = setup(bgDoc);
    await kept.gjc.refresh(herdr().panes);
    kept.state.discovered.delete("gjc");
    await kept.gjc.refresh(herdr().panes);
    kept.state.discovered.set("gjc", { path: FILE, startedAt: null });
    kept.state.failing = true;
    await kept.gjc.refresh(herdr().panes);
    expect(kept.gjc.backgroundOf("gjc")).toBe(1);
    expect(kept.gjc.detachedOf("gjc").map((t) => t.id)).toEqual(["0-A"]);
  });

  it("falls back to herdr on missing/unreadable/empty/partial files and recovers cleanly", async () => {
    const raw = herdr();
    const { gjc, told, files, state, poll } = setup();
    await gjc.refresh(raw.panes);
    expect(gjc.tracks("gjc")).toBe(true);
    expect(statuses(gjc.apply(raw))["gjc"]).toBe("gjc/idle");
    delete files[FILE];
    gjc.poll();
    expect(gjc.tracks("gjc")).toBe(false);
    expect(statuses(gjc.apply(raw))["gjc"]).toBe("gjc/working");
    const prompt = message("user", undefined, "2026-10-02T00:03:00.000Z") + "\n";
    files[FILE] = lines(message("user"), message("assistant", "stop")) + prompt.slice(0, 50);
    state.failing = true; gjc.poll();
    expect(gjc.tracks("gjc")).toBe(false);
    expect(statuses(gjc.apply(raw))["gjc"]).toBe("gjc/working");
    state.failing = false; gjc.poll();
    expect(gjc.tracks("gjc")).toBe(false);
    files[FILE] += prompt.slice(50); gjc.poll();
    expect(told).toEqual([["gjc", "working", 0, true]]);
    expect(gjc.tracks("gjc")).toBe(true);
    poll(message("assistant", "stop", "2026-10-02T00:04:00.000Z"));
    expect(told.at(-1)).toEqual(["gjc", "idle", 0, true]);
    expect(statuses(gjc.apply(raw))["gjc"]).toBe("gjc/idle");

    const blind = setup(lines("not json", bookkeeping("gjc.model_change")));
    blind.state.discovered.set("gjc", { path: "/s/elsewhere.jsonl", startedAt: null });
    await blind.gjc.refresh(raw.panes);
    expect([blind.gjc.tracks("gjc"), blind.gjc.runs("gjc"), statuses(blind.gjc.apply(raw))["gjc"], blind.told]).toEqual([false, true, "gjc/working", []]);
    blind.state.discovered.set("gjc", { path: FILE, startedAt: null });
    blind.state.failing = true; blind.state.clock += 10_000;
    await blind.gjc.refresh(raw.panes);
    expect([blind.gjc.tracks("gjc"), statuses(blind.gjc.apply(raw))["gjc"], blind.told]).toEqual([false, "gjc/working", []]);

    const empty = setup(""), emptyComp = new CompletionTracker(null);
    expect(emptyComp.observe("gjc", "working", "gjc")).toBe("working");
    await empty.gjc.refresh(raw.panes);
    expect([empty.gjc.tracks("gjc"), statuses(empty.gjc.apply(raw))["gjc"], empty.told]).toEqual([false, "gjc/working", []]);
    empty.poll(message("user"), message("assistant", "stop"));
    expect(empty.told).toEqual([["gjc", "idle", 0, true]]);
    expect(emptyComp.observe("gjc", "idle", "gjc")).toBe("done");

    const retry = setup(lines(message("user")));
    await retry.gjc.refresh(raw.panes);
    expect(retry.told).toEqual([["gjc", "working", 0, true]]);
    retry.state.failing = true; retry.poll(message("assistant", "toolUse"));
    expect(retry.told).toHaveLength(1);
    retry.state.failing = false; retry.gjc.poll();
    expect(retry.told).toHaveLength(2);
    const stop = message("assistant", "stop", "2026-10-02T00:02:00.000Z");
    retry.files[FILE] += stop.slice(0, 60); retry.gjc.poll();
    expect(retry.told).toHaveLength(2);
    retry.files[FILE] += stop.slice(60) + "\n"; retry.gjc.poll();
    expect(retry.told.at(-1)).toEqual(["gjc", "idle", 0, true]);
  });

  it("handles stale turns from dead processes, session switches, questions, real files, and plain OmoStatus", async () => {
    const raw = herdr();
    const unfinished = lines(message("user", undefined, "2026-10-02T00:00:10.000Z"), message("assistant", "toolUse", "2026-10-02T00:00:12.000Z"));
    const stale = setup(unfinished);
    stale.state.discovered.set("gjc", { path: FILE, startedAt: Date.parse("2026-10-02T00:05:00.000Z") });
    await stale.gjc.refresh(raw.panes);
    expect(statuses(stale.gjc.apply(raw))["gjc"]).toBe("gjc/idle");
    stale.state.discovered.set("gjc", { path: FILE, startedAt: null }); stale.state.clock += 10_000;
    await stale.gjc.refresh(raw.panes);
    expect(statuses(stale.gjc.apply(raw))["gjc"]).toBe("gjc/idle");
    expect(stale.told).toEqual([["gjc", "idle", 0, true, "failed-before"]]);
    stale.poll(message("user", undefined, "2026-10-02T00:06:00.000Z"));
    expect(stale.told).toEqual([["gjc", "idle", 0, true, "failed-before"], ["gjc", "working", 0, true]]);

    const interrupted = setup(unfinished), intComp = new CompletionTracker(null);
    interrupted.state.discovered.set("gjc", { path: FILE, startedAt: Date.parse("2026-10-02T00:00:00.000Z") });
    await interrupted.gjc.refresh(raw.panes);
    const settle = () => interrupted.told.splice(0).map(([id, s, , , rest]) => intComp.observe(id, s, "gjc", rest));
    expect(settle()).toEqual(["working"]);
    expect(statuses(intComp.present(interrupted.gjc.apply(raw)))["gjc"]).toBe("gjc/working");
    interrupted.state.discovered.set("gjc", { path: FILE, startedAt: Date.parse("2026-10-02T00:05:00.000Z") });
    interrupted.state.clock += 10_000;
    await interrupted.gjc.refresh(raw.panes);
    expect(settle()).toEqual(["idle"]);
    expect(statuses(intComp.present(interrupted.gjc.apply(raw)))["gjc"]).toBe("gjc/idle");
    expect(intComp.current("gjc")).toBe("idle");

    const sw = setup(lines(message("user")));
    await sw.gjc.refresh(raw.panes);
    expect(sw.told).toEqual([["gjc", "working", 0, true]]);
    const other = "/s/gjc-other.jsonl";
    sw.files[other] = lines(message("user"), message("assistant", "error", "2026-10-02T00:02:00.000Z"));
    sw.state.discovered.set("gjc", { path: other, startedAt: null }); sw.state.clock += 10_000;
    await sw.gjc.refresh(raw.panes);
    expect(sw.told.at(-1)).toEqual(["gjc", "idle", 0, true, "failed-before"]);
    expect(statuses(sw.gjc.apply(raw))["gjc"]).toBe("gjc/idle");
    expect([sw.gjc.named("gjc", "codex"), sw.gjc.named("gjc", "codex"), sw.gjc.tracks("gjc"), sw.gjc.runs("gjc")]).toEqual([true, false, false, false]);
    expect(statuses(sw.gjc.apply(raw))["gjc"]).toBe("gjc/working");
    for (const name of [null, "gjc"]) expect(sw.gjc.named("lost", name)).toBe(false);

    const q = setup(lines(message("user")));
    await q.gjc.refresh(raw.panes);
    q.poll(asking("q1"));
    expect([q.told.at(-1), statuses(q.gjc.apply(raw))["gjc"]]).toEqual([["gjc", "blocked", 0, true], "gjc/blocked"]);
    q.poll(message("assistant", "toolUse", "2026-10-02T00:00:35.000Z", "thinking"));
    expect([q.told.length, statuses(q.gjc.apply(raw))["gjc"]]).toEqual([2, "gjc/blocked"]);
    q.poll(askResult("q1"));
    expect(q.told.at(-1)).toEqual(["gjc", "working", 0, true]);
    q.poll(message("assistant", "stop"));
    expect(q.told.at(-1)).toEqual(["gjc", "idle", 0, true]);

    const resumed = setup(lines(asking("q1")));
    await resumed.gjc.refresh(raw.panes);
    resumed.state.discovered.set("gjc", { path: FILE, startedAt: Date.parse("2026-10-02T00:05:00Z") });
    resumed.state.clock += 10_000;
    await resumed.gjc.refresh(raw.panes);
    expect(resumed.told.at(-1)).toEqual(["gjc", "idle", 0, true, "failed"]);
    resumed.poll(message("user", undefined, "2026-10-02T00:06:00Z"));
    expect(statuses(resumed.gjc.apply(raw))["gjc"]).toBe("gjc/working");

    const droppedQ = setup(lines(asking("q1"), message("user", undefined, "2026-10-02T01:00:00.000Z"), message("assistant", "stop", "2026-10-02T01:00:10.000Z")));
    await droppedQ.gjc.refresh(raw.panes);
    expect(statuses(droppedQ.gjc.apply(raw))["gjc"]).toBe("gjc/idle");

    const realPath = join(root, "gjc-session.jsonl");
    writeFileSync(realPath, lines(message("user"), message("assistant", "toolUse", "2026-10-02T00:00:12.000Z", "x".repeat(200_000))));
    const realTold: [string, AgentStatus][] = [];
    const realGjc = createGjcStatus({ discover: async () => new Map<string, OmoPane>([["gjc", { path: realPath, startedAt: null }]]), snapshot: async () => herdr(), onChange: (id, s) => realTold.push([id, s]) });
    await realGjc.refresh(raw.panes);
    expect(statuses(realGjc.apply(raw))["gjc"]).toBe("gjc/working");
    appendFileSync(realPath, lines(message("toolResult"), asyncResult(true), message("assistant", "stop", "2026-10-02T00:02:00.000Z")));
    realGjc.poll();
    expect(realTold).toEqual([["gjc", "working"], ["gjc", "idle"]]);
    expect(statuses(realGjc.apply(raw))["gjc"]).toBe("gjc/idle");

    const omoFiles: Record<string, string> = { [FILE]: "" }, omoTold: [string, AgentStatus][] = [];
    const omo = new OmoStatus({
      discover: async () => new Map<string, OmoPane>([["gjc", { path: FILE, startedAt: null }]]),
      snapshot: async () => herdr(), onChange: (id, s) => omoTold.push([id, s]),
      file: { stat: (p) => p in omoFiles ? { size: Buffer.byteLength(omoFiles[p]!), id: "1" } : null, lines: (_p, from) => from },
    });
    const claudeRaw = snapshotOf(pane("gjc", "claude", "idle"));
    await omo.refresh(claudeRaw.panes);
    expect([omo.tracks("gjc"), statuses(omo.apply(claudeRaw))["gjc"], omo.named("gjc", "claude"), omo.named("gjc", "codex"), omoTold]).toEqual([true, "omo/idle", false, true, []]);
  });
});

describe("native OmO ownership alongside GJC", () => {
  function setup(native = true) {
    const cwd = mkdtempSync(join(root, "ownership-"));
    const omoPath = join(cwd, "2026-10-02_native-omo-session.jsonl"), gjcPath = join(cwd, "gjc.jsonl");
    writeFileSync(omoPath, lines(message("user")));
    writeFileSync(gjcPath, lines(message("user"), message("assistant", "stop")));
    const state = { native, known: true, clock: 0, duringOmo: async () => {}, duringGjc: async () => {} };
    const pane = (paneId: string): HerdrPane => ({ pane_id: paneId, agent: "gjc", agent_status: "working", cwd, focused: false, revision: 0, tab_id: "t", terminal_id: paneId, workspace_id: "w" });
    const raw: SessionSnapshot = { panes: [pane("wrapped"), pane("standalone")], agents: [pane("wrapped"), pane("standalone")], layouts: [], tabs: [], workspaces: [], protocol: 22, version: "test" };
    const completions = new CompletionTracker(null), adopted: string[] = [], turns: [string, AgentStatus][] = [], candidates: string[][] = [];
    const omo = new OmoStatus({
      discover: async () => { await state.duringOmo(); return state.native ? new Map([["wrapped", { path: state.known ? omoPath : null, startedAt: null }]]) : new Map(); },
      snapshot: async () => raw, onFound: (id) => completions.adopt(id, "omo", OMO_ALIASES),
      onChange: (id, s, _bg, turn, rest) => { if (turn) completions.observe(id, s, "omo", rest); },
      background: () => new Map([["native-omo-session", 3]]), now: () => state.clock,
    });
    const snapshot = () => readOmoSnapshot(async () => raw, omo);
    const gjc = createGjcStatus({
      snapshot,
      discover: async (panes) => { candidates.push(panes.map((p) => p.pane_id)); const f = await gjcPanes(panes, { processInfo: async () => null, transcript: async () => gjcPath, underShell: async () => null }); await state.duringGjc(); return f; },
      onFound: (id) => { adopted.push(id); completions.adopt(id, "gjc", []); },
      onChange: (id, s, _bg, turn, rest) => { turns.push([id, s]); if (turn) completions.observe(id, s, "gjc", rest); },
      now: () => state.clock,
    }, omo);
    const served = () => completions.readSnapshot(async () => { const named = await snapshot(); await gjc.refresh(named.panes); return gjc.apply(omo.apply(named)); });
    return { omo, gjc, state, raw, snapshot, served, adopted, turns, candidates, completions, omoPath, gjcPath };
  }

  it("preserves native OmO ownership across snapshots, periodic discovery, races, unknown sessions, and disappears cleanly", async () => {
    const f = setup();
    const shown = await f.served();
    expect(shown.panes.find((p) => p.pane_id === "wrapped")).toMatchObject({ agent: "omo", agent_status: "working" });
    expect(shown.agents.find((p) => p.pane_id === "wrapped")).toMatchObject({ agent: "omo", agent_status: "working" });
    expect([f.omo.backgroundOf("wrapped"), f.gjc.runs("wrapped"), f.adopted, f.turns, f.gjc.tracks("standalone")]).toEqual([3, false, ["standalone"], [], true]);
    expect(shown.panes.find((p) => p.pane_id === "standalone")).toMatchObject({ agent: "gjc", agent_status: "idle" });
    expect(reconcileProviderStatus(f.omo, f.gjc, { pane_id: "standalone", agent: "codex" })).toBe(true);
    expect(f.gjc.runs("standalone")).toBe(false);

    const p = setup();
    const discovered = Promise.withResolvers<void>(), discovering = Promise.withResolvers<void>();
    p.state.duringOmo = async () => { discovering.resolve(); await discovered.promise; };
    const periodic = p.snapshot().then((snap) => p.gjc.refresh(snap.panes));
    await discovering.promise;
    await Promise.resolve();
    expect(p.candidates).toEqual([]);
    discovered.resolve();
    await periodic;
    expect([p.candidates, p.adopted, p.turns, p.omo.runs("wrapped"), p.omo.backgroundOf("wrapped")]).toEqual([[["standalone"]], ["standalone"], [], true, 3]);

    const handoff = setup();
    await handoff.served();
    handoff.state.native = false; handoff.state.clock += 10_000;
    const after = await handoff.served();
    expect([handoff.omo.runs("wrapped"), handoff.gjc.tracks("wrapped"), handoff.adopted]).toEqual([false, true, ["standalone", "wrapped"]]);
    expect(after.panes.find((x) => x.pane_id === "wrapped")).toMatchObject({ agent: "gjc", agent_status: "idle" });
    appendFileSync(handoff.gjcPath, lines(message("user")));
    handoff.gjc.poll();
    expect(handoff.turns).toContainEqual(["wrapped", "working"]);
    if (reconcileProviderStatus(handoff.omo, handoff.gjc, { pane_id: "wrapped", agent: "gjc" })) handoff.completions.forget("wrapped");
    expect([handoff.gjc.tracks("wrapped"), handoff.completions.current("wrapped")]).toEqual([true, "working"]);

    const race = setup(false);
    race.state.duringGjc = async () => { race.state.native = true; await race.omo.refresh(race.raw.panes); };
    await race.gjc.refresh(race.raw.panes);
    expect([race.adopted, race.turns, race.completions.current("wrapped"), race.gjc.runs("wrapped"), race.omo.backgroundOf("wrapped")]).toEqual([["standalone"], [], "working", false, 3]);

    const taken = setup(false);
    await taken.served();
    taken.state.native = true; taken.state.clock += 10_000;
    await taken.omo.refresh(taken.raw.panes);
    appendFileSync(taken.omoPath, lines(message("assistant", "stop"))); taken.omo.poll();
    appendFileSync(taken.gjcPath, lines(message("user"))); taken.gjc.poll();
    expect([taken.turns, taken.completions.current("wrapped"), taken.omo.backgroundOf("wrapped")]).toEqual([[["standalone", "working"]], "done", 3]);

    const unk = setup();
    unk.state.known = false;
    await unk.served();
    if (reconcileProviderStatus(unk.omo, unk.gjc, { pane_id: "wrapped", agent: "codex" })) unk.completions.forget("wrapped");
    const unkShown = await unk.served();
    expect([unk.omo.runs("wrapped"), unk.omo.tracks("wrapped"), unk.adopted]).toEqual([true, false, ["standalone"]]);
    expect(unkShown.panes.find((x) => x.pane_id === "wrapped")).toMatchObject({ agent: "omo", agent_status: "working" });

    const gone = setup();
    await gone.served();
    gone.state.native = false; gone.state.clock += 10_000;
    for (const x of [...gone.raw.panes, ...gone.raw.agents]) if (x.pane_id === "wrapped") { x.agent = null; x.agent_status = "unknown"; }
    const goneShown = await gone.served();
    expect([gone.omo.runs("wrapped"), gone.gjc.runs("wrapped")]).toEqual([false, false]);
    expect(goneShown.panes.find((x) => x.pane_id === "wrapped")).toMatchObject({ agent: null, agent_status: "unknown" });
  });

  it.each(["gjc", "codex", "devin", "unknown", null])("preserves native ownership when a stale %s provider event arrives", async (agent) => {
    const f = setup(false);
    await f.served();
    f.state.native = true; f.state.clock += 10_000;
    await f.omo.refresh(f.raw.panes);
    appendFileSync(f.omoPath, lines(message("assistant", "stop"))); f.omo.poll();
    if (reconcileProviderStatus(f.omo, f.gjc, { pane_id: "wrapped", agent })) f.completions.forget("wrapped");
    expect([f.omo.runs("wrapped"), f.gjc.runs("wrapped"), f.completions.current("wrapped"), f.omo.backgroundOf("wrapped")]).toEqual([true, false, "done", 3]);
  });
});

describe("the gjc process a pane's transcript and start are read from", () => {
  const gjcPane = (id: string, extra: Record<string, unknown> = {}): HerdrPane => ({ pane_id: id, agent: "gjc", agent_status: "working", cwd: "/work", ...extra } as unknown as HerdrPane);
  const transcript = async (id: string, _cwd: string) => `/t/${id}.jsonl`;

  it("binds foreground_cwd, reads native/Windows/kernel start times, and ignores provider children", async () => {
    const asked: string[] = [];
    const cwdPanes = await gjcPanes([gjcPane("p", { foreground_cwd: "/work/now" }), gjcPane("q")], {
      processInfo: async () => null, transcript: async (_id, cwd) => { asked.push(cwd); return null; }, underShell: async () => null,
    });
    expect(asked.sort()).toEqual(["/work", "/work/now"]);
    expect([...cwdPanes.values()]).toEqual([{ path: null, startedAt: null }, { path: null, startedAt: null }]);

    const seen: number[] = [];
    const fg = await gjcPanes([gjcPane("p")], {
      processInfo: async () => ({ process_info: { foreground_processes: [{ pid: 11, argv: ["node", "/home/u/.gjc/gjc"] }, { pid: 12, argv: ["/usr/bin/claude", "--session", "abc"] }] } }),
      transcript, startedAt: (pid) => { seen.push(pid); return pid === 11 ? 1_000 : 2_000; }, underShell: async () => null,
    });
    expect(seen).toEqual([11]);
    expect(fg.get("p")).toEqual({ path: "/t/p.jsonl", startedAt: 1_000 });

    const win = await gjcPanes([gjcPane("p")], {
      platform: "win32", processInfo: async () => ({ process_info: { shell_pid: 50, foreground_processes: [{ pid: 50, argv: ["pwsh.exe"] }] } }),
      transcript, underShell: async (shellPid) => shellPid === 50 ? { pid: 77, started: 4_242 } : null,
    });
    expect(win.get("p")).toEqual({ path: "/t/p.jsonl", startedAt: 4_242 });

    expect((await gjcPanes([gjcPane("p")], { processInfo: async () => null, transcript, underShell: async () => undefined })).get("p")).toEqual({ path: "/t/p.jsonl", startedAt: null });
    expect((await gjcPanes([gjcPane("p")], {
      processInfo: async () => ({ process_info: { foreground_processes: [{ pid: 88, argv: ["/usr/bin/claude"] }] } }),
      transcript, startedAt: () => 9_999, underShell: async () => null,
    })).get("p")).toEqual({ path: "/t/p.jsonl", startedAt: null });

    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "darwin" });
    const clock = spyOn(Date, "now").mockReturnValue(61_000);
    const kernel = spyOn(darwinProcess, "darwinStartTime").mockReturnValue(1_000n * 1000n);
    const blocking = spyOn(Bun, "spawnSync"), spawned = spyOn(Bun, "spawn");
    try {
      const darwinPane = { pane_id: "gjc-darwin", workspace_id: "w", tab_id: "t", terminal_id: "term", focused: false, revision: 0, agent: "gjc", agent_status: "idle", cwd: root } as HerdrPane;
      const found = await gjcPanes([darwinPane], {
        platform: "darwin", processInfo: async () => ({ process_info: { pane_id: darwinPane.pane_id, foreground_processes: [{ pid: 300, name: "gjc", argv: ["/usr/bin/gjc"] }] } }),
        transcript: async () => null,
      });
      expect(found.get(darwinPane.pane_id)).toEqual({ path: null, startedAt: 1_000 });
      expect([spawned.mock.calls.length, blocking.mock.calls.length]).toEqual([0, 0]);
    } finally {
      spawned.mockRestore(); blocking.mockRestore(); kernel.mockRestore(); clock.mockRestore();
      Object.defineProperty(process, "platform", platform);
    }
  });
});
