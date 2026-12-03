import { afterEach, describe, expect, it } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentTaskStatus, agyTasks, readTaskLine, taskCount, type SessionTasks, type TaskCount } from "./agent-tasks.ts";
import type { HerdrPane } from "../shared/protocol.ts";
import { tempTracker } from "../shared/fs-test-helpers.ts";

const T0 = Date.parse("2026-11-09T04:00:00Z");
const iso = (minute: number): string => new Date(T0 + minute * 60_000).toISOString().replace(/\.000Z$/, "Z");
const SID = "8bdcc0e6-168b-4e00-9cd7-11e6fc25a662";
const agy = {
  prompt: (minute: number) => ({ step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: iso(minute), content: "<USER_REQUEST>deploy it</USER_REQUEST>" }),
  start: (task: number, minute: number, description = "gh run watch 1") => ({ step_index: task, source: "MODEL", type: "GENERIC", status: "RUNNING", created_at: iso(minute), content: `Created At: x\nTool is running as a background task with task id: ${SID}/task-${task}\nTask Description: ${description}` }),
  notice: (task: number, minute: number) => ({ step_index: 900 + task, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: iso(minute), content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${iso(minute)} sender=${SID}/task-${task} priority=MESSAGE_PRIORITY_HIGH content=Task id "${SID}/task-${task}" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>` }),
  checked: (task: number, minute: number, status: string) => ({ step_index: 800 + task, source: "MODEL", type: "GENERIC", status: "DONE", created_at: iso(minute), content: `Created At: x\nTask: ${SID}/task-${task}\nStatus: ${status}\nLog: file:///x` }),
};
const grok = {
  prompt: (minute: number, text = "deploy it", promptIndex?: number) => ({ timestamp: (T0 + minute * 60_000) / 1000, method: "_x.ai/session/update", params: { update: { sessionUpdate: "user_message_chunk", content: { type: "text", text }, _meta: { promptIndex } } } }),
  tasks: (minute: number, tasks: [string, string, number][]) => ({ timestamp: (T0 + minute * 60_000) / 1000, method: "_x.ai/session/update", params: { update: { sessionUpdate: "background_tasks", tasks: tasks.map(([task_id, status, started]) => ({ task_id, status, kind: "monitor", started_at: new Date(T0 + started * 60_000).toISOString() })) } } }),
};
const jsonl = (entries: unknown[]) => entries.map((e) => `${JSON.stringify(e)}\n`).join("");
const read = (agent: "agy" | "grok", entries: unknown[]): SessionTasks => {
  const state: SessionTasks = { tasks: new Map(), promptAt: null };
  for (const entry of entries) readTaskLine(agent, state, JSON.stringify(entry));
  return state;
};
const count = (running: number, turnRunning: number, promptAt: number | null, capped = true): TaskCount => ({ running, turnRunning, promptAt, capped });

describe("agy background tasks", () => {
  it("counts a task from its RUNNING step until its notice or a status check ends it, the turn's since the prompt", () => {
    const state = read("agy", [agy.start(3, 1), agy.prompt(2), agy.start(5, 3), agy.start(7, 4), agy.start(9, 5)]);
    expect(taskCount(state, null, T0 + 6 * 60_000)).toEqual(count(4, 3, T0 + 2 * 60_000));
    for (const entry of [agy.notice(5, 7), agy.checked(7, 8, "RUNNING")]) readTaskLine("agy", state, JSON.stringify(entry));
    expect(taskCount(state, null, T0 + 9 * 60_000)).toEqual(count(3, 2, T0 + 2 * 60_000));
    for (const entry of [agy.checked(7, 9, "DONE"), agy.checked(9, 9, "CANCELED")]) readTaskLine("agy", state, JSON.stringify(entry));
    expect(taskCount(state, null, T0 + 10 * 60_000)).toEqual(count(1, 0, T0 + 2 * 60_000));
  });

  it("holds a timer past the hold's limit until it is due, and drops a task its process did not start", () => {
    const state = read("agy", [agy.prompt(0), agy.start(3, 1, "Timer: 2h, Prompt: check the backup"), agy.start(4, 1, "Timer: 1h 30m 30s, Prompt: x")]);
    expect(taskCount(state, null, T0 + 60 * 60_000)).toEqual(count(2, 2, T0, false));
    expect(taskCount(state, null, T0 + 94 * 60_000)).toEqual(count(1, 1, T0, false));
    readTaskLine("agy", state, JSON.stringify(agy.start(5, 2)));
    expect(taskCount(state, null, T0 + 3 * 60_000).capped).toBe(false);
    expect(taskCount(state, T0 + 10 * 60_000, T0 + 11 * 60_000)).toEqual(count(0, 0, T0));
  });

  it("tracks subagents from invoke_subagent through idle, send_message resume, and kill, and lists running and ended tasks", () => {
    const sub1 = "11111111-1111-4111-8111-111111111111", sub2 = "22222222-2222-4222-8222-222222222222";
    const step = (step_index: number, type: string, minute: number, extra: Record<string, unknown>) => ({ step_index, type, status: "DONE", created_at: iso(minute), ...extra });
    const feed = (entry: unknown) => readTaskLine("agy", state, JSON.stringify(entry));
    const state = read("agy", [
      agy.prompt(0), agy.start(3, 1, "bun test"),
      step(4, "PLANNER_RESPONSE", 1, { source: "MODEL", tool_calls: [
        { name: "invoke_subagent", args: { Role: "Codebase Researcher", TypeName: "research", Model: "flash_lite" } },
        { name: "invoke_subagent", args: { Role: "Build Checker", TypeName: "self", Model: "inherit" } },
      ] }),
      step(5, "GENERIC", 2, { source: "MODEL", content: `Created the following subagent:\n{\n  "conversationId":  "${sub1}"\n}\n` }),
      step(6, "GENERIC", 3, { source: "MODEL", content: `Created the following subagent:\n{\n  "conversationId":  "${sub2}"\n}\n` }),
    ]);
    expect(taskCount(state, null, T0 + 4 * 60_000)).toEqual(count(3, 3, T0));
    expect(agyTasks(state, null, T0 + 4 * 60_000)).toMatchObject([
      { id: sub2, title: "Build Checker", category: "self", model: null, status: "running", detail_kind: null },
      { id: sub1, title: "Codebase Researcher", category: "research", model: "flash_lite", status: "running", detail_kind: null },
      { id: `${SID}/task-3`, title: "bun test", category: "command", model: null, status: "running", detail_kind: null },
    ]);
    feed(step(7, "SYSTEM_MESSAGE", 5, { source: "SYSTEM", content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${iso(5)} sender=system priority=MESSAGE_PRIORITY_HIGH content=Subagent ${sub1} has gone idle. This was the subagent's most recent response: OK\n</SYSTEM_MESSAGE>` }));
    expect(taskCount(state, null, T0 + 6 * 60_000)).toEqual(count(2, 2, T0));
    feed(step(8, "PLANNER_RESPONSE", 6, { source: "MODEL", tool_calls: [{ name: "send_message", args: { Recipient: sub1, Message: "check one more file" } }] }));
    expect(taskCount(state, null, T0 + 6 * 60_000)).toEqual(count(2, 2, T0));
    feed(step(9, "GENERIC", 6, { content: "Message sent" }));
    expect(taskCount(state, null, T0 + 7 * 60_000)).toEqual(count(3, 3, T0));
    feed(step(10, "PLANNER_RESPONSE", 7, { source: "MODEL", tool_calls: [{ name: "manage_subagents", args: { Action: "kill", ConversationIds: [sub2] } }] }));
    expect(taskCount(state, null, T0 + 7 * 60_000)).toEqual(count(3, 3, T0));
    feed(step(11, "SYSTEM_MESSAGE", 7, { content: `[Message] sender=system content=Subagent ${sub2} was killed.` }));
    feed(step(12, "SYSTEM_MESSAGE", 8, { source: "SYSTEM", content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${iso(8)} sender=${SID}/task-3 priority=MESSAGE_PRIORITY_HIGH content=Task id "${SID}/task-3" finished with result:\nCommand exited with code 1.\n</SYSTEM_MESSAGE>` }));
    expect(taskCount(state, null, T0 + 9 * 60_000)).toEqual(count(1, 1, T0));
    expect(agyTasks(state, null, T0 + 9 * 60_000).map((task) => [task.id, task.status])).toEqual([[sub1, "running"], [`${SID}/task-3`, "failed"], [sub2, "cancelled"]]);
  });
});

describe("grok background tasks", () => {
  it("takes the newest task list for what runs, and a notice for no prompt", () => {
    const state = read("grok", [grok.tasks(1, [["old", "running", 1]]), grok.prompt(2), grok.tasks(3, [["old", "running", 1], ["watch", "running", 3]])]);
    expect(taskCount(state, null, T0 + 4 * 60_000)).toEqual(count(2, 1, T0 + 2 * 60_000));
    for (const entry of [grok.prompt(5, '<system-reminder> Monitor "watch" ended'), grok.tasks(5, [["old", "running", 1], ["watch", "completed", 3]])]) readTaskLine("grok", state, JSON.stringify(entry));
    expect(taskCount(state, null, T0 + 6 * 60_000)).toEqual(count(1, 0, T0 + 2 * 60_000));
    readTaskLine("grok", state, JSON.stringify(grok.prompt(7, "show the results")));
    expect(state.promptAt).toBe(T0 + 7 * 60_000);
  });

  it("keeps the previous user input time across split unindexed reminders, and counts a partial tag once Grok answers", () => {
    const state = read("grok", [grok.prompt(0), grok.prompt(2, "<system-"), grok.prompt(3, "reminder>"), grok.prompt(4, "Watch finished</system-"), grok.prompt(5, "reminder>")]);
    expect(state.promptAt).toBe(T0);
    readTaskLine("grok", state, JSON.stringify(grok.prompt(6, "show the results")));
    expect(state.promptAt).toBe(T0 + 6 * 60_000);
    const partial = read("grok", [grok.prompt(0, "watch CI", 0), grok.prompt(3, "<system-reminder", 1), { params: { update: { sessionUpdate: "agent_message_chunk" } } }]);
    expect(partial.promptAt).toBe(T0 + 3 * 60_000);
  });
});

describe("AgentTaskStatus", () => {
  const dirs = tempTracker("agent-tasks-");
  afterEach(() => dirs.cleanup());

  const pane = (agent: string | null, paneId = "p1"): HerdrPane => ({ pane_id: paneId, agent } as HerdrPane);
  const sessionPane = (agent: "agy" | "grok", value: string, paneId = "p1"): HerdrPane =>
    ({ pane_id: paneId, agent, agent_session: { agent, kind: "id", source: `herdr:${agent}`, value } } as HerdrPane);
  const grokPane = (value: string, paneId = "p1") => sessionPane("grok", value, paneId);
  const writeSession = (root: string, name: string, entries: unknown[]) => {
    const path = join(root, name);
    writeFileSync(path, jsonl(entries));
    return { path, started: null, owner: null };
  };
  const grokFile = (root: string, name: string, tasks: [string, string, number][]) =>
    writeSession(root, name, [grok.prompt(0), grok.tasks(1, tasks)]);
  const agyFile = (root: string, name = "a.jsonl", desc?: string) =>
    writeSession(root, name, [agy.prompt(0), agy.start(3, 1, desc)]);
  const lookups = (status: AgentTaskStatus): () => Promise<void> => {
    const begun: Promise<void>[] = [];
    const track = status.track.bind(status);
    status.track = (...args: Parameters<AgentTaskStatus["track"]>) => { const done = track(...args); begun.push(done); return done; };
    return async () => { await Promise.all(begun.splice(0)); };
  };
  type Resolved = { path: string; started: number | null; owner: string | null } | null;
  const makeStatus = (
    resolve: (looked: HerdrPane) => Promise<Resolved>,
    options: { now?: () => number; onChange?: (id: string, c: TaskCount) => void; onReset?: (id: string) => void } = {},
  ) => new AgentTaskStatus({
    resolve,
    onChange: options.onChange ?? (() => undefined),
    onReset: options.onReset ?? (() => undefined),
    now: options.now ?? (() => T0 + 2 * 60_000),
  });

  it("holds the turn across split Grok reminders until a real prompt, and counts a job past the first megabyte on first read", async () => {
    const { path } = writeSession(dirs.make(), "grok.jsonl", [grok.prompt(0, "watch CI", 0), grok.tasks(1, [["watch", "running", 1]])]);
    const told: TaskCount[] = [];
    const status = makeStatus(async () => ({ path, started: null, owner: null }), { onChange: (_, c) => told.push(c), now: () => T0 + 8 * 60_000 });
    await status.track(pane("grok"));
    for (const entry of [grok.prompt(2, " \t", 1), grok.prompt(3, "<system-", 1), grok.prompt(4, "reminder>", 1), grok.prompt(5, "Watch finished</system-reminder>", 1)]) {
      appendFileSync(path, jsonl([entry]));
      status.poll();
    }
    expect(told).toEqual([count(1, 1, T0)]);
    appendFileSync(path, jsonl([grok.prompt(6, "show the results", 2)]));
    status.poll();
    expect(told.at(-1)).toEqual(count(1, 0, T0 + 6 * 60_000));

    const padding = Array.from({ length: 1200 }, () => ({ pad: "x".repeat(1000) }));
    const big = writeSession(dirs.make(), "grok.jsonl", [grok.prompt(0, "watch CI", 0), ...padding, grok.tasks(1, [["watch", "running", 1]])]);
    const bigTold: TaskCount[] = [];
    await makeStatus(async () => big, { onChange: (_, c) => bigTold.push(c), now: () => T0 + 8 * 60_000 }).track(pane("grok"));
    expect(bigTold).toEqual([count(1, 1, T0)]);
  });

  it("reads a session's file on from where it stopped, starts again on another session, and lets a pane go", async () => {
    const root = dirs.make();
    const files = [writeSession(root, "a.jsonl", [agy.prompt(0)]).path, writeSession(root, "b.jsonl", [agy.prompt(0)]).path];
    let path = files[0]!, now = T0 + 60_000;
    const told: TaskCount[] = [], resets: string[] = [];
    const status = makeStatus(async () => ({ path, started: null, owner: null }), { now: () => now, onChange: (_, c) => told.push(c), onReset: (id) => resets.push(id) });
    await status.track(pane("agy"));
    expect(told).toEqual([count(0, 0, T0)]);
    const line = JSON.stringify(agy.start(3, 1));
    appendFileSync(files[0]!, line.slice(0, 40));
    status.poll();
    expect(told).toHaveLength(1);
    appendFileSync(files[0]!, `${line.slice(40)}\n`);
    status.poll();
    expect(told.at(-1)).toEqual(count(1, 1, T0));
    expect(status.countOf("p1")).toBe(1);
    path = files[1]!;
    await status.track(pane("agy"));
    expect(resets).toEqual([]);
    now += 30_000;
    expect(status.stale("p1")).toBe(true);
    await status.track(pane("agy"));
    expect(resets).toEqual(["p1"]);
    expect(told.at(-1)).toEqual(count(0, 0, T0));
    appendFileSync(files[1]!, `${JSON.stringify(agy.start(4, 1))}\n`);
    status.poll("p1");
    expect(status.countOf("p1")).toBe(1);
    await status.refresh([pane("claude")]);
    expect(told.at(-1)).toEqual(count(0, 0, null));
    expect(status.countOf("p1")).toBe(0);
  });

  it("keeps the wait of the same process whose start reads a little differently, and resets for another process", async () => {
    const { path } = agyFile(dirs.make());
    let owner = "1:boot:100", started = T0 - 5, now = T0 + 60_000;
    const resets: string[] = [];
    const status = makeStatus(async () => ({ path, started, owner }), { now: () => now, onReset: (id) => resets.push(id) });
    await status.track(pane("agy"));
    started = T0 - 2; now += 30_000;
    await status.track(pane("agy"));
    expect(resets).toEqual([]);
    expect(status.countOf("p1")).toBe(1);
    owner = "2:boot:200"; now += 30_000;
    await status.track(pane("agy"));
    expect(resets).toEqual(["p1"]);
  });

  it("takes no agy lookup for a pane that runs grok by the time it finishes", async () => {
    const live = agyFile(dirs.make());
    const lookup = Promise.withResolvers<Resolved>();
    const asked: (string | null | undefined)[] = [], told: TaskCount[] = [];
    const status = makeStatus((looked) => { asked.push(looked.agent); return looked.agent === "agy" ? lookup.promise : Promise.resolve(null); }, { onChange: (_, c) => told.push(c) });
    const tracking = status.track(pane("agy"));
    await status.refresh([pane("grok")]);
    lookup.resolve(live);
    await tracking;
    expect(asked).toEqual(["agy", "grok"]);
    expect(told).toEqual([]);
    expect(status.countOf("p1")).toBe(0);
  });

  it("keeps a grok lookup that a snapshot naming no session for the pane comes in during", async () => {
    const live = grokFile(dirs.make(), "one.jsonl", [["watch", "running", 1]]);
    const lookup = Promise.withResolvers<Resolved>();
    const asked: string[] = [];
    const status = makeStatus((looked) => { asked.push(looked.agent_session?.value ?? "none"); return looked.agent_session?.value === "one" ? lookup.promise : Promise.resolve(null); });
    const tracking = status.track(grokPane("one"));
    await status.refresh([pane("grok")]);
    lookup.resolve(live);
    await tracking;
    expect(asked).toEqual(["one"]);
    expect(status.countOf("p1")).toBe(1);
  });

  it("takes the grok session the newest snapshot names back, after one named another during the lookup", async () => {
    const live = grokFile(dirs.make(), "one.jsonl", [["watch", "running", 1]]);
    const lookup = Promise.withResolvers<Resolved>();
    const asked: string[] = [];
    const status = makeStatus((looked) => { asked.push(looked.agent_session?.value ?? "none"); return looked.agent_session?.value === "one" ? lookup.promise : Promise.resolve(null); });
    const tracking = status.refresh([grokPane("one")]);
    await status.refresh([grokPane("two")]);
    await status.refresh([grokPane("one")]);
    lookup.resolve(live);
    await tracking;
    expect(asked).toEqual(["one"]);
    expect(status.countOf("p1")).toBe(1);
  });

  it("keeps the grok session a pane holds when a snapshot names it again during a lookup of another", async () => {
    const root = dirs.make();
    const one = grokFile(root, "one.jsonl", [["watch", "running", 1]]);
    const two = grokFile(root, "two.jsonl", [["build", "running", 1], ["serve", "running", 1]]);
    const lookupTwo = Promise.withResolvers<Resolved>();
    const asked: string[] = [];
    const status = makeStatus((looked) => { asked.push(looked.agent_session?.value ?? "none"); return looked.agent_session?.value === "one" ? Promise.resolve(one) : lookupTwo.promise; });
    await status.track(grokPane("one"));
    expect(status.countOf("p1")).toBe(1);
    const switching = status.refresh([grokPane("two")]);
    await status.refresh([grokPane("one")]);
    lookupTwo.resolve(two);
    await switching;
    expect(asked).toEqual(["one", "two"]);
    expect(status.countOf("p1")).toBe(1);
  });

  it("keeps a held agy timer's own lookup from taking the place of the grok one a snapshot started", async () => {
    const root = dirs.make();
    const agyRes = agyFile(root, "agy.jsonl", "Timer: 2h, Prompt: x");
    const grokRes = grokFile(root, "grok.jsonl", [["build", "running", 1], ["serve", "running", 1]]);
    const grokLookup = Promise.withResolvers<Resolved>();
    const asked: (string | null | undefined)[] = [];
    let now = T0 + 2 * 60_000;
    const status = makeStatus((looked) => { asked.push(looked.agent); return looked.agent === "agy" ? Promise.resolve(agyRes) : grokLookup.promise; }, { now: () => now });
    await status.track(pane("agy"));
    expect(status.countOf("p1")).toBe(1);
    now += 30_000;
    const switching = status.refresh([pane("grok")]);
    status.poll();
    grokLookup.resolve(grokRes);
    await switching;
    expect(asked).toEqual(["agy", "grok"]);
    expect(status.countOf("p1")).toBe(2);
  });

  it("drops a lookup that finishes after the pane was let go", async () => {
    const live = agyFile(dirs.make());
    const lookup = Promise.withResolvers<Resolved>();
    const told: TaskCount[] = [];
    const status = makeStatus(() => lookup.promise, { onChange: (_, c) => told.push(c), now: () => T0 + 60_000 });
    const tracking = status.track(pane("agy"));
    status.forget("p1");
    lookup.resolve(live);
    await tracking;
    expect(told).toEqual([]);
    expect(status.countOf("p1")).toBe(0);
    expect(status.stale("p1")).toBe(true);
  });

  it.skipIf(process.platform === "win32")("refuses a FIFO in place of the session file without waiting for a writer", async () => {
    const path = join(dirs.make(), "fifo.jsonl");
    expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
    const told: TaskCount[] = [];
    const status = makeStatus(async () => ({ path, started: null, owner: null }), { onChange: (_, c) => told.push(c), now: () => T0 });
    await status.track(pane("agy"));
    expect(told).toEqual([count(0, 0, null)]);
  });

  it("drops a gone process's tasks once the pane's process start can be read", async () => {
    const { path } = agyFile(dirs.make());
    let started: number | null = null, now = T0 + 20 * 60_000;
    const status = makeStatus(async () => ({ path, started, owner: "1:boot:100" }), { now: () => now });
    await status.track(pane("agy"));
    expect(status.countOf("p1")).toBe(1);
    started = T0 + 10 * 60_000; now += 30_000;
    await status.track(pane("agy"));
    status.poll();
    expect(status.countOf("p1")).toBe(0);
  });

  it("drops a timer's pane once its session cannot be looked up twice in a row, looking it up again by itself", async () => {
    const live = { ...agyFile(dirs.make(), "a.jsonl", "Timer: 2h, Prompt: x"), owner: "1:boot:100" };
    let found: Resolved = live, asked = 0, now = T0 + 2 * 60_000;
    const told: TaskCount[] = [];
    const status = makeStatus(async () => { asked += 1; return found; }, { onChange: (_, c) => told.push(c), now: () => now });
    const looked = lookups(status);
    await status.track(pane("agy"));
    expect(told).toEqual([count(1, 1, T0, false)]);
    found = null; now += 29_999; status.poll(); expect(asked).toBe(1);
    now += 1; status.poll(); await looked();
    expect(asked).toBe(2); expect(told).toHaveLength(1); expect(status.countOf("p1")).toBe(1);
    now += 9_999; status.poll(); await looked(); expect(asked).toBe(2);
    now += 1; status.poll(); await looked();
    expect(asked).toBe(3); expect(told.at(-1)).toEqual(count(0, 0, null)); expect(status.countOf("p1")).toBe(0);
    found = live; await status.refresh([pane("agy")]); expect(asked).toBe(3);
    now += 10_000; await status.refresh([pane("agy")]);
    expect(asked).toBe(4); expect(told.at(-1)).toEqual(count(1, 1, T0, false));
  });

  it("keeps what a pane holds through one lookup that failed, and takes a miss after a good lookup for a first one", async () => {
    const live = { ...agyFile(dirs.make(), "a.jsonl", "Timer: 2h, Prompt: x"), owner: "1:boot:100" };
    let found: Resolved = live, asked = 0, now = T0 + 2 * 60_000;
    const told: TaskCount[] = [], resets: string[] = [];
    const status = makeStatus(async () => { asked += 1; return found; }, { onChange: (_, c) => told.push(c), onReset: (id) => resets.push(id), now: () => now });
    await status.track(pane("agy"));
    expect(told).toEqual([count(1, 1, T0, false)]);
    found = null; now += 30_000; await status.track(pane("agy"));
    expect(asked).toBe(2); expect(told).toHaveLength(1); expect(status.countOf("p1")).toBe(1); expect(status.stale("p1")).toBe(false);
    await status.track(pane("agy")); await status.refresh([pane("agy")]); status.poll(); expect(asked).toBe(2);
    found = live; now += 10_000; expect(status.stale("p1")).toBe(true);
    await status.track(pane("agy")); expect(asked).toBe(3);
    found = null; now += 30_000; await status.track(pane("agy"));
    expect(asked).toBe(4); expect(told).toHaveLength(1); expect(resets).toEqual([]); expect(status.countOf("p1")).toBe(1);
  });

  it("asks for a session that was not found only each ten seconds over the snapshots, and at once for a status of the pane", async () => {
    const live = agyFile(dirs.make());
    let found: Resolved = null, asked = 0, now = T0 + 2 * 60_000;
    const status = makeStatus(async () => { asked += 1; return found; }, { now: () => now });
    await status.refresh([pane("agy")]); expect(asked).toBe(1);
    await status.refresh([pane("agy")]); now += 9_999; await status.refresh([pane("agy")]); expect(asked).toBe(1);
    now += 1; await status.refresh([pane("agy")]); expect(asked).toBe(2);
    found = live; expect(status.stale("p1")).toBe(true);
    await status.track(pane("agy")); expect(asked).toBe(3); expect(status.countOf("p1")).toBe(1);
  });

  it("asks again by itself for a pane whose lookup failed, whatever it holds", async () => {
    const live = grokFile(dirs.make(), "updates.jsonl", [["watch", "running", 1]]);
    let found: Resolved = live, now = T0 + 2 * 60_000;
    const asked: (string | undefined)[] = [], told: TaskCount[] = [];
    const status = makeStatus(async (looked) => { asked.push(looked.agent_session?.value); return found; }, { onChange: (_, c) => told.push(c), now: () => now });
    const looked = lookups(status);
    await status.track(grokPane("one")); expect(told).toEqual([count(1, 1, T0)]);
    found = null; now += 30_000; await status.refresh([grokPane("one")]);
    expect(asked).toEqual(["one", "one"]); expect(status.countOf("p1")).toBe(1);
    now += 9_999; status.poll(); await looked(); expect(asked).toHaveLength(2);
    found = live; now += 1; status.poll(); await looked(); expect(asked).toEqual(["one", "one", "one"]);
    now += 19 * 60_000; status.poll(); await looked(); expect(asked).toHaveLength(3);
    found = null; await status.refresh([grokPane("one")]); expect(asked).toHaveLength(4); expect(told).toHaveLength(1);
    now += 10_000; status.poll(); await looked();
    expect(asked).toHaveLength(5); expect(told.at(-1)).toEqual(count(0, 0, null)); expect(status.countOf("p1")).toBe(0);
  });

  it("takes the grok session herdr reports next at once: what the pane held was the session before's", async () => {
    const root = dirs.make();
    const stores: Record<string, Resolved> = {
      one: grokFile(root, "one.jsonl", [["watch", "running", 1]]),
      two: grokFile(root, "two.jsonl", [["build", "running", 1], ["serve", "running", 1]]),
    };
    let busy = false, now = T0 + 2 * 60_000;
    const asked: (string | undefined)[] = [], told: TaskCount[] = [];
    const status = makeStatus(async (looked) => { asked.push(looked.agent_session?.value); return busy ? null : stores[looked.agent_session?.value ?? ""] ?? null; }, { onChange: (_, c) => told.push(c), now: () => now });
    const looked = lookups(status);
    await status.track(grokPane("one")); expect(status.countOf("p1")).toBe(1);
    busy = true; now += 30_000; await status.refresh([grokPane("one")]);
    expect(asked).toEqual(["one", "one"]); expect(status.countOf("p1")).toBe(1);
    busy = false; now += 1000; await status.refresh([grokPane("two")]);
    expect(asked).toEqual(["one", "one", "two"]); expect(status.countOf("p1")).toBe(2);
    now += 10_000; status.poll(); await looked(); expect(asked).toHaveLength(3);
    now += 1000; await status.refresh([grokPane("one")]);
    expect(asked).toEqual(["one", "one", "two", "one"]); expect(status.countOf("p1")).toBe(1);
    busy = true; now += 1000; await status.refresh([grokPane("two")]);
    expect(asked).toHaveLength(5); expect(status.countOf("p1")).toBe(0); expect(told.at(-1)).toEqual(count(0, 0, null));
    await status.refresh([grokPane("two")]); expect(asked).toHaveLength(5);
  });

  it("keeps what a grok pane holds when herdr names no session for it, and asks by the session known", async () => {
    const live = grokFile(dirs.make(), "one.jsonl", [["watch", "running", 1]]);
    let busy = false, now = T0 + 2 * 60_000;
    const asked: (string | null | undefined)[] = [], told: TaskCount[] = [];
    const status = makeStatus(async (looked) => { asked.push(looked.agent_session?.value ?? "none"); return !busy && looked.agent_session?.value === "one" ? live : null; }, { onChange: (_, c) => told.push(c), now: () => now });
    const looked = lookups(status);
    await status.track(grokPane("one")); expect(told).toEqual([count(1, 1, T0)]);
    now += 1000; await status.refresh([pane("grok")]); expect(asked).toEqual(["one"]); expect(status.countOf("p1")).toBe(1);
    now += 1000; await status.refresh([grokPane("one")]); expect(asked).toEqual(["one"]);
    now += 28_000; await status.refresh([pane("grok")]); expect(asked).toEqual(["one", "one"]);
    busy = true; now += 30_000; await status.refresh([pane("grok")]); expect(asked).toHaveLength(3); expect(status.countOf("p1")).toBe(1);
    now += 1000; await status.refresh([grokPane("one")]); await status.refresh([pane("grok")]); expect(asked).toHaveLength(3);
    busy = false; now += 9000; status.poll(); await looked();
    expect(asked).toEqual(["one", "one", "one", "one"]); expect(status.countOf("p1")).toBe(1); expect(told).toHaveLength(1);
    busy = true; now += 30_000; await status.refresh([pane("grok")]); now += 10_000; await status.refresh([pane("grok")]);
    expect(asked).toHaveLength(6); expect(status.countOf("p1")).toBe(0); expect(told.at(-1)).toEqual(count(0, 0, null));
    busy = false; await status.refresh([pane("grok")]);
    expect(asked).toEqual(["one", "one", "one", "one", "one", "one", "none"]); expect(status.countOf("p1")).toBe(0);
  });

  it("asks for a grok pane herdr names no session for as reported, when the session known is another agent's or the pane is let go meanwhile", async () => {
    const root = dirs.make();
    const stores = { agy: agyFile(root, "agy.jsonl"), grok: grokFile(root, "grok.jsonl", [["build", "running", 1], ["serve", "running", 1]]) };
    const found = async (looked: HerdrPane): Promise<Resolved> => looked.agent === "agy" ? stores.agy : looked.agent_session?.value === "one" ? stores.grok : null;
    let lookup = found, now = T0 + 2 * 60_000;
    const asked: string[] = [];
    const status = makeStatus((looked) => { asked.push(`${looked.agent}:${looked.agent_session?.value ?? "none"}`); return lookup(looked); }, { now: () => now });
    await status.track(sessionPane("agy", "a")); expect(status.countOf("p1")).toBe(1);
    await status.refresh([pane("grok")]); expect(asked).toEqual(["agy:a", "grok:none"]); expect(status.countOf("p1")).toBe(0);
    await status.refresh([grokPane("one")]); expect(status.countOf("p1")).toBe(2);
    lookup = async () => null; now += 30_000; await status.refresh([grokPane("one")]);
    expect(asked).toEqual(["agy:a", "grok:none", "grok:one", "grok:one"]); expect(status.countOf("p1")).toBe(2);
    now += 10_000;
    const second = Promise.withResolvers<null>();
    lookup = () => second.promise;
    const snapshot = status.refresh([grokPane("one")]);
    lookup = found;
    await status.track(pane("grok")); expect(asked).toHaveLength(5);
    second.resolve(null); await snapshot;
    expect(asked).toEqual(["agy:a", "grok:none", "grok:one", "grok:one", "grok:one", "grok:none"]); expect(status.countOf("p1")).toBe(0);
  });

  it("remembers a grok miss with the session it was of: it holds no lookup of another session off", async () => {
    const live = grokFile(dirs.make(), "two.jsonl", [["build", "running", 1], ["serve", "running", 1]]);
    const asked: (string | null | undefined)[] = [];
    let now = T0 + 2 * 60_000;
    const status = makeStatus(async (looked) => { asked.push(`${looked.agent}:${looked.agent_session?.value ?? "none"}`); return looked.agent_session?.value === "two" ? live : null; }, { now: () => now });
    await status.refresh([pane("grok")]); now += 1000; await status.refresh([pane("grok")]); expect(asked).toEqual(["grok:none"]);
    await status.refresh([grokPane("one")]); expect(asked).toEqual(["grok:none", "grok:one"]);
    now += 1000; await status.refresh([grokPane("one")]); expect(asked).toHaveLength(2);
    await status.refresh([grokPane("two")]); expect(asked).toEqual(["grok:none", "grok:one", "grok:two"]); expect(status.countOf("p1")).toBe(2);
    await status.refresh([grokPane("two"), sessionPane("agy", "a", "p2")]);
    now += 1000; await status.refresh([grokPane("two"), sessionPane("agy", "b", "p2")]); expect(asked).toEqual(["grok:none", "grok:one", "grok:two", "agy:a"]);
    now += 9000; await status.refresh([grokPane("two"), sessionPane("agy", "b", "p2")]); expect(asked).toEqual(["grok:none", "grok:one", "grok:two", "agy:a", "agy:b"]);
  });

  it("keeps each session's miss beside the others': herdr naming one, then none or another, in turn asks for each only every ten seconds", async () => {
    const asked: string[] = [];
    let now = T0;
    const status = makeStatus(async (looked) => { asked.push(looked.agent_session?.value ?? "none"); return null; }, { now: () => now });
    for (let s = 0; s < 10; s++) { await status.refresh([s % 2 === 0 ? grokPane("one") : pane("grok")]); now += 1000; }
    expect(asked).toEqual(["one", "none"]);
    await status.refresh([grokPane("one")]); await status.refresh([pane("grok")]); expect(asked).toEqual(["one", "none", "one"]);
    now += 1000; await status.refresh([pane("grok")]); expect(asked).toEqual(["one", "none", "one", "none"]);
    for (let s = 0; s < 9; s++) { await status.refresh([grokPane(s % 2 === 0 ? "two" : "one")]); now += 1000; }
    expect(asked).toEqual(["one", "none", "one", "none", "two"]);
    await status.refresh([grokPane("one")]); await status.refresh([grokPane("two")]); expect(asked).toEqual(["one", "none", "one", "none", "two", "one"]);
    now += 1000; await status.refresh([grokPane("two")]); expect(asked).toEqual(["one", "none", "one", "none", "two", "one", "two"]);
  });

  it("starts the spacing over once a lookup finds a session: one that is found and one that is not, named in turn, are asked for at every snapshot", async () => {
    const live = grokFile(dirs.make(), "one.jsonl", [["watch", "running", 1]]);
    const asked: string[] = [], told: number[] = [];
    let now = T0 + 2 * 60_000;
    const status = makeStatus(async (looked) => { asked.push(looked.agent_session?.value ?? "none"); return looked.agent_session?.value === "one" ? live : null; }, { onChange: (_, c) => told.push(c.running), now: () => now });
    for (let s = 0; s < 10; s++) { await status.refresh([grokPane(s % 2 === 0 ? "one" : "two")]); now += 1000; }
    expect(asked).toEqual(["one", "two", "one", "two", "one", "two", "one", "two", "one", "two"]);
    expect(told).toEqual([1, 0, 1, 0, 1, 0, 1, 0, 1, 0]);
    for (let s = 0; s < 9; s++) { await status.refresh([grokPane("two")]); now += 1000; }
    expect(asked).toHaveLength(10);
    await status.refresh([grokPane("two")]); expect(asked).toHaveLength(11); expect(told).toHaveLength(10);
  });

  it("lets a pane go at once when the lookup that failed is another agent's there", async () => {
    const live = agyFile(dirs.make());
    let found: Resolved = live, asked = 0, now = T0 + 2 * 60_000;
    const told: TaskCount[] = [];
    const status = makeStatus(async () => { asked += 1; return found; }, { onChange: (_, c) => told.push(c), now: () => now });
    await status.track(pane("agy"));
    found = null; now += 30_000; await status.refresh([pane("agy")]);
    expect(asked).toBe(2); expect(status.countOf("p1")).toBe(1);
    await status.refresh([pane("grok")]);
    expect(asked).toBe(3); expect(status.countOf("p1")).toBe(0); expect(told.at(-1)).toEqual(count(0, 0, null));
    await status.refresh([pane("grok")]); expect(asked).toBe(3);
    now += 10_000; await status.refresh([pane("grok")]); expect(asked).toBe(4);
  });

  it("gives a status that asked during a lookup that failed one of its own, and holds no snapshot off for a status's lookup of a pane with no session", async () => {
    const live = agyFile(dirs.make());
    let lookup: () => Promise<Resolved> = async () => null, asked = 0, now = T0 + 2 * 60_000;
    const status = makeStatus(() => { asked += 1; return lookup(); }, { now: () => now });
    await status.track(pane("agy")); await status.refresh([pane("agy")]); expect(asked).toBe(2);
    await status.refresh([pane("agy")]); expect(asked).toBe(2);
    now += 10_000;
    const first = Promise.withResolvers<null>();
    lookup = () => first.promise;
    const snapshot = status.refresh([pane("agy")]);
    lookup = async () => live;
    await status.track(pane("agy")); expect(asked).toBe(3);
    first.resolve(null); await snapshot; expect(asked).toBe(4); expect(status.countOf("p1")).toBe(1);
    now += 30_000;
    const second = Promise.withResolvers<null>();
    lookup = () => second.promise;
    const later = status.refresh([pane("agy")]);
    lookup = async () => null;
    await status.track(pane("agy"));
    second.resolve(null); await later; expect(asked).toBe(5); expect(status.countOf("p1")).toBe(1);
  });

  it("forgets a lookup that failed once the pane ended or runs another agent", async () => {
    let asked = 0;
    const status = makeStatus(async () => { asked += 1; return null; }, { now: () => T0 });
    await status.refresh([pane("agy")]); await status.refresh([pane("agy")]); expect(asked).toBe(1);
    await status.refresh([pane("grok")]); expect(asked).toBe(2);
    await status.refresh([pane("claude")]); await status.refresh([pane("grok")]); expect(asked).toBe(3);
    status.forget("p1"); await status.refresh([pane("grok")]); expect(asked).toBe(4);
  });
});

describe("agy timers", () => {
  it("takes a timer too long to be told as a command, held to the hold's limit", () => {
    const state = read("agy", [agy.prompt(0), agy.start(3, 1, `Timer: ${"9".repeat(400)}h, Prompt: x`)]);
    expect(taskCount(state, null, T0 + 2 * 60_000)).toEqual(count(1, 1, T0, true));
  });

  it("holds a timer due more than a day out as a command, to the hold's limit", () => {
    const state = read("agy", [agy.prompt(0), agy.start(3, 1, "Timer: 9999h, Prompt: x")]);
    expect(taskCount(state, null, T0 + 2 * 60_000)).toEqual(count(1, 1, T0, true));
    readTaskLine("agy", state, JSON.stringify(agy.start(4, 1, "Timer: 24h, Prompt: x")));
    expect(taskCount(state, null, T0 + 2 * 60_000)).toEqual(count(2, 2, T0, false));
    readTaskLine("agy", state, JSON.stringify(agy.notice(3, 2)));
    expect(taskCount(state, null, T0 + 3 * 60_000)).toEqual(count(1, 1, T0, false));
  });

  it("holds a timer until it is due with a command running beside it, and the command alone to the hold's limit", () => {
    const state = read("agy", [agy.prompt(0), agy.start(3, 1, "Timer: 2h, Prompt: check the backup"), agy.start(4, 1)]);
    expect(taskCount(state, null, T0 + 60 * 60_000)).toEqual(count(2, 2, T0, false));
    expect(taskCount(state, null, T0 + 124 * 60_000)).toEqual(count(1, 1, T0, true));
  });
});
