import { describe, expect, it, jest, type Mock, setSystemTime, spyOn } from "bun:test";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as conversation from "../conversation.ts";
import { claudeApprovals } from "../approvals/claude.ts";
import { claude, handlers, hub, line, root, workingClaude } from "./status.fake.ts";

// Claude Code 2.1.321 at an API rate limit, as recorded: the turn's answer entry is the error (isApiErrorMessage)
const failed = readFileSync(join(import.meta.dir, "..", "fixtures", "claude-api-error-2.1.321.jsonl"), "utf8");
const failedEntry = `${failed.trim().split("\n").at(-1)!}\n`;
const prompt = (text: string, timestamp = new Date().toISOString()) => line({ type: "user", origin: { kind: "human" }, timestamp, message: { role: "user", content: text } });
const answer = (text: string) => line({ type: "assistant", timestamp: new Date().toISOString(), message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text }] } });
const lookup = () => conversation.claudePaneSession as Mock<typeof conversation.claudePaneSession>;

let sessions = 0;
const nextSessionId = () => `44444444-4444-4444-8444-${String(++sessions).padStart(12, "0")}`;

async function claudeHub(text: string | null, found = false) {
  const id = nextSessionId();
  const path = join(root, `${id}.jsonl`);
  if (text !== null) writeFileSync(path, text);
  const pane = { ...claude, agent_session: { ...claude.agent_session, value: id } };
  const h = hub(path);
  if (found) lookup().mockImplementation(async () => existsSync(path) ? { path, startedAt: null, pid: null } : null);
  const failures: string[] = [];
  spyOn(h.status.push, "onFailed").mockImplementation(async (paneId: string) => { failures.push(paneId); });
  h.herdrSays(pane);
  handlers.onBaseline([pane]);
  await h.snapshot();
  const paneId = pane.pane_id;
  const on = (status: string, agent = "claude") => handlers.onStatus(paneId, status, agent);
  const hook = (turn: "began" | "ended", promptId: string | null, extra: { failed?: true } = {}) =>
    h.status.hookTurn(paneId, "claude", turn === "ended" ? { turn, prompt: promptId, ...extra } : { turn, prompt: promptId });
  const snapStatus = async (agent_status?: string, override = pane) => {
    if (agent_status !== undefined) h.herdrSays({ ...override, agent_status });
    return (await h.snapshot()).panes[0]?.agent_status;
  };
  return { ...h, path, pane, paneId, failures, on, hook, snapStatus };
}

describe("a Claude pane whose turn ended on an API error", () => {
  it("alerts for the failed Claude turn even when its successor is queued inside Claude", async () => {
    const h = await claudeHub(null, true);
    h.on("working");
    h.hook("began", "p1");
    h.hook("began", "p2");
    h.hook("ended", "p1", { failed: true });
    h.hook("ended", "p1", { failed: true });
    expect(h.failures).toEqual([h.paneId]);
    expect(h.last().status).toBe("working");
    h.hook("ended", "p2", { failed: true });
    expect(h.failures).toEqual([h.paneId, h.paneId]);
    expect(h.last().status).toBe("idle");
  });

  it("finishes a queued successor without a readable transcript after the preceding prompt fails", async () => {
    const h = await claudeHub(null, true);
    h.on("working");
    h.hook("began", "p1");
    h.hook("began", "p2");
    h.hook("ended", "p1", { failed: true });
    h.hook("ended", "p2");
    h.on("done");
    expect(h.last().status).toBe("done");
    expect(h.alerts).toEqual(["working", "done"]);
    expect(h.failures).toEqual([h.paneId]);
  });

  it("alerts for a queued successor's transcript failure after a named failure", async () => {
    const h = await claudeHub("");
    h.on("working");
    h.hook("began", "p1");
    h.hook("began", "p2");
    h.hook("ended", "p1", { failed: true });
    writeFileSync(h.path, failed);
    h.on("done");
    expect(h.last().status).toBe("idle");
    expect(h.failures).toEqual([h.paneId, h.paneId]);
  });

  it("alerts for two different prompts even when herdr has not sampled working for the second", async () => {
    const h = await claudeHub(null, true);
    h.on("working");
    for (const p of ["p1", "p2"]) {
      h.hook("began", p);
      h.hook("ended", p, { failed: true });
      h.hook("ended", p, { failed: true });
      h.on("idle");
    }
    expect(h.failures).toEqual([h.paneId, h.paneId]);
  });

  it("does not apply an older dropped prompt's StopFailure to a newer done turn", async () => {
    const h = await claudeHub("");
    h.on("working");
    h.hook("began", "p1");
    h.hook("began", "p2");
    h.on("done");
    h.hook("ended", "p1", { failed: true });
    expect(h.last().status).toBe("done");
    expect(h.failures).toEqual([]);
    h.hook("ended", "p2", { failed: true });
    expect(h.last().status).toBe("idle");
    expect(h.failures).toEqual([h.paneId]);
  });

  it("shows StopFailure before the transcript arrives without repeating the alert", async () => {
    const h = await claudeHub(null, true);
    h.herdrSays({ ...h.pane, agent_status: "working" });
    h.on("working");
    // Claude Code's documented StopFailure schema (and common prompt_id), plus its recorded transcript below.
    const input = { session_id: h.pane.agent_session.value, transcript_path: h.path, prompt_id: "p1" };
    const submit = claudeApprovals.turn?.({ ...input, hook_event_name: "UserPromptSubmit" });
    if (submit) h.status.hookTurn(h.paneId, "claude", submit);
    const failure = claudeApprovals.turn?.({ ...input, hook_event_name: "StopFailure", error: "rate_limit",
      error_details: "429 Too Many Requests", last_assistant_message: "API Error: Rate limit reached" });
    if (failure) h.status.hookTurn(h.paneId, "claude", failure);
    expect(h.last().status).toBe("idle");
    expect(h.failures).toEqual([h.paneId]);
    h.on("working");
    expect(h.last().status).toBe("idle");
    writeFileSync(h.path, failed);
    h.herdrSays({ ...h.pane, agent_status: "done" });
    h.on("done");
    if (failure) h.status.hookTurn(h.paneId, "claude", failure);
    expect(await h.snapStatus()).toBe("idle");
    expect(h.failures).toEqual([h.paneId]);
  });

  it("reads at rest and tells the failure once, never DONE, for a turn this server saw run", async () => {
    const h = await claudeHub("");
    h.on("working");
    writeFileSync(h.path, failed);
    h.on("idle");
    expect(h.last().status).toBe("idle");
    expect(h.alerts).toEqual(["working", "idle"]);
    expect(h.failures).toEqual([h.paneId]);
    expect(h.pending.current(h.paneId)).toBe("idle");
    expect(await h.snapStatus("done")).toBe("idle");
    h.on("done");
    expect(h.last().status).toBe("idle");
    expect(h.failures).toEqual([h.paneId]);
  });

  it("finishes the turn after a failure that answered", async () => {
    const h = await claudeHub("");
    h.on("working");
    writeFileSync(h.path, failed);
    h.on("idle");
    expect(h.last().status).toBe("idle");
    h.on("working");
    appendFileSync(h.path, `${prompt("again")}${answer("Done")}`);
    h.on("idle");
    expect(h.last().status).toBe("done");
    expect(h.alerts.at(-1)).toBe("done");
    expect(h.failures).toEqual([h.paneId]);
  });

  it.each([
    ["finishes a turn whose API error a retry answered before the rest", "", `${failed}${answer("Done")}`, null],
    ["finishes a turn that answered, as before", "", `${prompt("go")}${answer("Done")}`, ["working", "done"]],
    ["finishes the first turn of a new session that answered", null, `${prompt("go")}${answer("Done")}`, ["working", "done"]],
  ] as const)("%s", async (_, initial, body, alerts) => {
    const h = await claudeHub(initial);
    h.on("working");
    writeFileSync(h.path, body);
    h.on("idle");
    expect(h.last().status).toBe("done");
    if (alerts) expect(h.alerts).toEqual([...alerts]);
    expect(h.failures).toEqual([]);
  });

  it("reads an API error written after the rest was told at the next snapshot, and a retry's answer after it as the finish", async () => {
    const h = await claudeHub("");
    h.on("working");
    writeFileSync(h.path, prompt("go"));
    h.on("idle");
    expect(h.last().status).toBe("done");
    appendFileSync(h.path, failed);
    expect(await h.snapStatus("done")).toBe("idle");
    expect(h.last().status).toBe("idle");
    expect(h.failures).toEqual([h.paneId]);
    await h.snapshot();
    expect(h.failures).toEqual([h.paneId]);
    appendFileSync(h.path, answer("Done"));
    await h.snapshot();
    expect(h.last().status).toBe("done");
    expect(h.alerts.at(-1)).toBe("done");
  });

  it("tells the failure of a turn held on its background work once that wait ends with no turn after it", async () => {
    jest.useFakeTimers();
    try {
      const h = await workingClaude();
      const failures: string[] = [];
      spyOn(h.status.push, "onFailed").mockImplementation(async (paneId: string) => { failures.push(paneId); });
      appendFileSync(h.path, failedEntry);
      handlers.onStatus(h.pane.pane_id, "idle", "claude");
      expect(h.last()).toEqual({ status: "idle", tasks: 1, bg: true });
      expect(failures).toEqual([]);
      appendFileSync(h.child, line({ type: "assistant", isSidechain: true, timestamp: new Date().toISOString(), message: { role: "assistant", stop_reason: "end_turn", content: [] } }));
      h.poll();
      jest.advanceTimersByTime(61_000);
      expect(h.last()).toEqual({ status: "idle", tasks: 0, bg: false });
      expect(h.alerts.at(-1)).toBe("idle");
      expect(failures).toEqual([h.pane.pane_id]);
      jest.advanceTimersByTime(5_000);
      expect(failures).toEqual([h.pane.pane_id]);
    } finally { jest.useRealTimers(); }
  });

  it("tells nothing of a later turn's failure it did not see run, after one it saw answer", async () => {
    const h = await claudeHub("");
    h.on("working");
    writeFileSync(h.path, `${prompt("go")}${answer("Done")}`);
    h.on("idle");
    expect(h.last().status).toBe("done");
    appendFileSync(h.path, `${prompt("next")}${failedEntry}`);
    expect(await h.snapStatus("done")).toBe("done");
    expect(h.failures).toEqual([]);
  });

  it("tells no failure of a turn that answered in a new session while the pane still names the old transcript (/clear)", async () => {
    const h = await claudeHub("");
    h.on("working");
    writeFileSync(h.path, failed);
    h.on("idle");
    expect(h.failures).toEqual([h.paneId]);
    h.on("working");
    writeFileSync(join(root, `${nextSessionId()}.jsonl`), `${prompt("again")}${answer("Done")}`);
    h.on("idle");
    expect(h.last().status).toBe("done");
    expect(h.alerts.at(-1)).toBe("done");
    expect(h.failures).toEqual([h.paneId]);
  });

  it("tells a failure once, however often the pane works and rests after it without writing to its transcript", async () => {
    const h = await claudeHub("");
    h.on("working");
    writeFileSync(h.path, failed);
    h.on("idle");
    expect(h.failures).toEqual([h.paneId]);
    for (let cycle = 0; cycle < 2; cycle++) {
      h.on("working");
      h.on("idle");
      expect(h.last().status).toBe("done");
    }
    expect(h.failures).toEqual([h.paneId]);
  });

  it("reads a retry whose prompt is only half written at its rest by herdr's word, not by the failure before it", async () => {
    const h = await claudeHub("");
    h.on("working");
    writeFileSync(h.path, failed);
    h.on("idle");
    expect(h.failures).toEqual([h.paneId]);
    h.on("working");
    const retry = prompt("again");
    appendFileSync(h.path, retry.slice(0, 20));
    h.on("idle");
    expect(h.last().status).toBe("done");
    expect(h.failures).toEqual([h.paneId]);
    appendFileSync(h.path, `${retry.slice(20)}${answer("Done")}`);
    expect(await h.snapStatus("done")).toBe("done");
    expect(h.last().status).toBe("done");
    expect(h.failures).toEqual([h.paneId]);
  });

  it("reads the first turn of a new session, whose transcript did not exist as it began, at rest with one failure alert once its transcript is found", async () => {
    const h = await claudeHub(null, true);
    h.on("working");
    writeFileSync(h.path, `${prompt("go")}${failedEntry}`);
    h.on("idle");
    expect(h.last().status).toBe("done");
    expect(h.failures).toEqual([]);
    h.herdrSays({ ...h.pane, agent_status: "done" });
    setSystemTime(new Date(Date.now() + 6000));
    try {
      await h.snapshot();
      expect(await h.snapStatus()).toBe("idle");
    } finally { setSystemTime(); }
    expect(h.last().status).toBe("idle");
    expect(h.alerts).toEqual(["working", "done", "idle"]);
    expect(h.failures).toEqual([h.paneId]);
    await h.snapshot();
    expect(h.failures).toEqual([h.paneId]);
  });

  it("tells no failure of a turn that answered after /clear while the lookup still names the old transcript, ending on an error", async () => {
    const h = await claudeHub("");
    h.on("working");
    writeFileSync(h.path, failed);
    h.on("idle");
    expect(h.failures).toEqual([h.paneId]);
    const cleared = { ...h.pane, agent_session: { ...h.pane.agent_session, value: nextSessionId() } };
    h.herdrSays(cleared);
    await h.snapshot();
    h.on("working");
    writeFileSync(join(root, `${cleared.agent_session.value}.jsonl`), `${prompt("again")}${answer("Done")}`);
    h.on("idle");
    expect(h.last().status).toBe("done");
    expect(await h.snapStatus("done", cleared)).toBe("done");
    expect(h.last().status).toBe("done");
    expect(h.failures).toEqual([h.paneId]);
  });

  it("reads nothing of a transcript older than the turn that the pane's lookup names only once the turn began", async () => {
    const h = await claudeHub(null);
    h.on("working");
    writeFileSync(h.path, `${prompt("go", new Date(Date.now() - 3_600_000).toISOString())}${failedEntry}`);
    await h.snapshot();
    h.on("idle");
    expect(h.last().status).toBe("done");
    expect(await h.snapStatus("done")).toBe("done");
    expect(h.failures).toEqual([]);
  });

  it("tells no failure of a turn that answered in a new session while the lookup still names the previous one, begun moments before and ending on an error", async () => {
    const h = await claudeHub("");
    h.on("working");
    writeFileSync(h.path, `${prompt("go")}${failedEntry}`);
    h.on("idle");
    expect(h.failures).toEqual([h.paneId]);
    const cleared = { ...h.pane, agent_session: { ...h.pane.agent_session, value: nextSessionId() } };
    h.herdrSays(cleared);
    const looking = Promise.withResolvers<{ path: string; startedAt: null; pid: null }>();
    lookup().mockImplementation(() => looking.promise);
    const bound = h.status.claudeAgents.refresh([cleared as never]);
    h.on("working");
    looking.resolve({ path: h.path, startedAt: null, pid: null });
    await bound;
    writeFileSync(join(root, `${cleared.agent_session.value}.jsonl`), `${prompt("again")}${answer("Done")}`);
    h.on("idle");
    expect(h.last().status).toBe("done");
    expect(h.failures).toEqual([h.paneId]);
  });

  it("tells no failure of a turn that wrote no prompt into a new session's transcript of entries copied with fresh stamps", async () => {
    const h = await claudeHub(null);
    h.on("working");
    const now = new Date().toISOString();
    const summary = line({ type: "user", isCompactSummary: true, timestamp: now, message: { role: "user", content: "This session is being continued from a previous conversation." } });
    writeFileSync(h.path, `${summary}${answer("Earlier")}${line({ ...JSON.parse(failedEntry) as object, timestamp: now })}`);
    h.on("idle");
    expect(h.last().status).toBe("done");
    expect(h.failures).toEqual([]);
  });

  it("tells no failure of a turn that answered after /clear, while herdr still names the session before, which failed at once", async () => {
    const h = await claudeHub(null, true);
    h.on("working");
    writeFileSync(h.path, `${prompt("go")}${failedEntry}`);
    h.on("idle");
    expect(h.last().status).toBe("done");
    h.on("working");
    writeFileSync(join(root, `${nextSessionId()}.jsonl`), `${prompt("again")}${answer("Done")}`);
    h.on("idle");
    expect(h.last().status).toBe("done");
    h.herdrSays({ ...h.pane, agent_status: "done" });
    setSystemTime(new Date(Date.now() + 6000));
    try {
      await h.snapshot();
      expect(await h.snapStatus()).toBe("done");
    } finally { setSystemTime(); }
    expect(h.last().status).toBe("done");
    expect(h.alerts).toEqual(["working", "done", "working", "done"]);
    expect(h.failures).toEqual([]);
  });

  it("tells no second failure for a turn after a failure whose prompt opens on bash mode's tags", async () => {
    const h = await claudeHub("");
    h.on("working");
    writeFileSync(h.path, failed);
    h.on("idle");
    expect(h.failures).toEqual([h.paneId]);
    h.on("working");
    appendFileSync(h.path, prompt("<bash-stdout>ok</bash-stdout> please explain this output"));
    h.on("idle");
    expect(h.last().status).toBe("done");
    await h.snapStatus("done");
    expect(h.failures).toEqual([h.paneId]);
  });

  it("reads an API error written after a rest whose turn took a queued prompt in after an answer", async () => {
    const h = await claudeHub("");
    h.on("working");
    const queued = line({ type: "attachment", timestamp: new Date().toISOString(), attachment: { type: "queued_command", commandMode: "prompt", prompt: "and this", origin: { kind: "human" } } });
    writeFileSync(h.path, `${prompt("go")}${answer("Done")}${queued}`);
    h.on("idle");
    expect(h.last().status).toBe("done");
    expect(h.failures).toEqual([]);
    appendFileSync(h.path, failedEntry);
    expect(await h.snapStatus("done")).toBe("idle");
    expect(h.last().status).toBe("idle");
    expect(h.failures).toEqual([h.paneId]);
    await h.snapshot();
    expect(h.failures).toEqual([h.paneId]);
  });

  it("tells no failure held on its background work when a new prompt, not its work's end, ends the wait", async () => {
    const h = await workingClaude();
    const failures: string[] = [];
    spyOn(h.status.push, "onFailed").mockImplementation(async (paneId: string) => { failures.push(paneId); });
    appendFileSync(h.path, failedEntry);
    handlers.onStatus(h.pane.pane_id, "idle", "claude");
    expect(h.last()).toEqual({ status: "idle", tasks: 1, bg: true });
    appendFileSync(h.path, prompt("next", new Date(Date.now() + 1000).toISOString()));
    await h.poll();
    expect(h.last().bg).toBe(false);
    expect(failures).toEqual([]);
  });

  it("tells nothing of a failure it never saw run: a pane found already at rest, after a restart", async () => {
    const h = await claudeHub(failed);
    h.on("idle");
    expect(h.last().status).toBe("idle");
    expect(h.failures).toEqual([]);
    expect(await h.snapStatus("done")).toBe("done");
    expect(h.failures).toEqual([]);
  });
});

// Claude's Stop hook, told through the approval hub (server/approvals/claude.ts), finishes the turn before herdr reads it
describe("a Claude pane whose Stop hook told its turn ended", () => {
  it("is DONE at the hook's word while herdr still reads it at work, and stays DONE when herdr's rest follows", async () => {
    const h = await claudeHub("");
    h.on("working");
    h.herdrSays({ ...h.pane, agent_status: "working" });
    writeFileSync(h.path, `${prompt("go")}${answer("Done")}`);
    h.hook("ended", null);
    expect(h.last().status).toBe("done");
    expect(h.alerts).toEqual(["working", "done"]);
    // the queue waits for herdr's own rest: another Stop hook may keep the turn going
    expect(h.pending.current(h.paneId)).toBe("working");
    expect(await h.snapStatus()).toBe("done");
    h.on("idle");
    expect(h.last().status).toBe("done");
    expect(h.pending.current(h.paneId)).toBe("done");
    expect(h.alerts.filter((alert) => alert !== "done")).toEqual(["working"]);
  });

  it("tells nothing for a Stop after herdr's rest, or for an agent the pane no longer runs", async () => {
    const h = await claudeHub("");
    h.on("working");
    writeFileSync(h.path, `${prompt("go")}${answer("Done")}`);
    h.on("idle");
    const told = h.alerts.length;
    h.hook("ended", null);
    expect(h.alerts).toHaveLength(told);
    h.on("working", "codex");
    h.hook("ended", null);
    expect(h.last().status).toBe("working");
  });

  it("reads herdr's working again once a prompt begins the next turn, or herdr tells working anew", async () => {
    const h = await claudeHub("");
    h.on("working");
    h.herdrSays({ ...h.pane, agent_status: "working" });
    h.hook("ended", null);
    expect(h.last().status).toBe("done");
    h.hook("began", null);
    expect(h.last().status).toBe("working");
    expect(await h.snapStatus()).toBe("working");
    h.hook("ended", null);
    expect(h.last().status).toBe("done");
    h.on("working");
    expect(h.last().status).toBe("working");
  });

  it("does not end unprompted work on an old dropped Stop after a newer prompt completed", async () => {
    const h = await claudeHub("");
    h.hook("began", "old");
    h.on("working");
    h.on("idle");
    h.hook("began", "new");
    h.on("working");
    h.hook("ended", "new");
    h.on("idle");
    h.on("working");
    h.hook("ended", "old");
    expect(h.last().status).toBe("working");
  });

  it("stays at work through the Stop of a turn whose queued prompt was told, and rests at the queued turn's Stop", async () => {
    const h = await claudeHub("");
    h.hook("began", "p1");
    h.on("working");
    h.herdrSays({ ...h.pane, agent_status: "working" });
    h.hook("began", "p2");
    h.hook("ended", "p1");
    expect(h.last().status).toBe("working");
    expect(await h.snapStatus()).toBe("working");
    h.hook("ended", "p2");
    expect(h.last().status).toBe("done");
  });

  it("rests at the Stop of the latest prompt a turn took in, and not at a Stop for a prompt no longer open", async () => {
    const h = await claudeHub("");
    h.hook("began", "p1");
    h.on("working");
    h.hook("began", "p2");
    h.hook("ended", "p2");
    expect(h.last().status).toBe("done");
    h.on("idle");
    h.hook("began", "p3");
    h.on("working");
    h.hook("ended", "p1");
    expect(h.last().status).toBe("working");
    h.hook("ended", "p3");
    expect(h.last().status).toBe("done");
  });

  it("ends nothing at the late Stop of a prompt herdr's rest dropped, while a turn it did not tell of runs", async () => {
    const h = await claudeHub("");
    h.hook("began", "p1");
    h.on("working");
    h.on("idle");
    // a turn Claude began by itself (a background task's notice): no prompt told
    h.on("working");
    h.hook("ended", "p1");
    expect(h.last().status).toBe("working");
  });

  it("keeps a prompt it was told through a snapshot read at rest before herdr reads the turn", async () => {
    const h = await claudeHub("");
    h.hook("began", "p1");
    h.on("working");
    h.hook("began", "p2");
    await h.snapStatus("idle");
    h.on("working");
    h.hook("ended", "p1");
    expect(h.last().status).toBe("working");
  });

  // the gate review: another Stop hook (the user's, or a plugin's review gate) may block the stop, and the turn goes on
  it("takes back the DONE of a Stop once Claude answers again in the turn, before push's wait sends its alert", async () => {
    jest.useFakeTimers();
    try {
      const h = await claudeHub(`${prompt("go")}${answer("first")}`);
      h.hook("began", "p1");
      h.on("working");
      h.herdrSays({ ...h.pane, agent_status: "working" });
      h.hook("ended", "p1");
      expect(h.last().status).toBe("done");
      expect(h.pending.current(h.paneId)).toBe("working");
      jest.advanceTimersByTime(1000);
      expect(h.last().status).toBe("done");
      appendFileSync(h.path, line({ type: "user", isMeta: true, timestamp: new Date().toISOString(), message: { role: "user", content: "Stop hook feedback: review failed" } }));
      jest.advanceTimersByTime(1000);
      expect(h.last().status).toBe("done");
      appendFileSync(h.path, answer("fixing it"));
      jest.advanceTimersByTime(1000);
      expect(h.last().status).toBe("working");
      expect(h.pending.current(h.paneId)).toBe("working");
      h.hook("ended", "p1");
      expect(h.last().status).toBe("done");
    } finally { jest.useRealTimers(); }
  });
});
