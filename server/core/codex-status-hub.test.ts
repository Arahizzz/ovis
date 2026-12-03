import { afterEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { appendFileSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as codex from "../codex.ts";
import * as served from "../approvals/codex.ts";
import * as conversation from "../conversation.ts";
import { handlers, hub, root } from "./status.fake.ts";

// codex-cli 0.167.0 at its usage limit, as recorded: the turn's end carries the error, and no answer
const failed = readFileSync(join(import.meta.dir, "..", "fixtures", "codex-usage-limit-0.167.0-rollout.jsonl"), "utf8");
const running = `${failed.trimEnd().split("\n").slice(0, -1).join("\n")}\n`;
const eventLine = (payload: object, timestamp = "2026-11-12T05:56:00.000Z") => `${JSON.stringify({ type: "event_msg", timestamp, payload })}\n`;
const answered = eventLine({ type: "task_complete", last_agent_message: "Done", error: null });
const retryStarted = eventLine({ type: "task_started", turn_id: "retry" });
const retryComplete = eventLine({ type: "task_complete", turn_id: "retry", last_agent_message: "Done", error: null }, "2026-11-12T05:56:01.000Z");
const pane = (status: string) => ({ pane_id: "w1:p1", workspace_id: "w1", tab_id: "w1:t1", agent: "codex", agent_status: status, cwd: root });

// the reader itself, taken before any test puts a spy in its place
const readTurnEnd = codex.codexLastTurnEnd;

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  setSystemTime();
});

let rollouts = 0;
function codexHub(text: string) {
  const path = join(root, `rollout-${++rollouts}.jsonl`);
  writeFileSync(path, text);
  const h = hub();
  const lookups = spyOn(conversation, "paneTranscript").mockResolvedValue({ source: "codex-transcript", path } as never);
  const original = codex.codexLastTurnEnd;
  let reads = Promise.withResolvers<void>();
  const read = spyOn(codex, "codexLastTurnEnd").mockImplementation(async (file, tail) => {
    try { return await original(file, tail); } finally { reads.resolve(); }
  });
  const failures: string[] = [];
  spyOn(h.status.push, "onFailed").mockImplementation(async (paneId: string) => { failures.push(paneId); });
  cleanups.push(() => { lookups.mockRestore(); read.mockRestore(); });
  const looked = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("no rollout read finished")), 1_500); });
    try { await Promise.race([reads.promise, late]); } finally { clearTimeout(timer); }
    reads = Promise.withResolvers<void>();
    await h.status.codexLooks();
  };
  const on = (status: string, agent = "codex") => handlers.onStatus("w1:p1", status, agent);
  const sayAndOn = (status: string) => { h.herdrSays(pane(status)); on(status); };
  const snapStatus = async (status?: string) => {
    if (status !== undefined) h.herdrSays(pane(status));
    return (await h.snapshot()).panes[0]?.agent_status;
  };
  const settled = () => h.status.codexLooks();
  return { ...h, path, lookups, read, failures, looked, settled, on, sayAndOn, snapStatus };
}

const mockServed = (value: ReturnType<typeof served.servedTurnEnd>) => {
  const spy = spyOn(served, "servedTurnEnd").mockReturnValue(value);
  cleanups.push(() => spy.mockRestore());
  return spy;
};

describe("a Codex pane whose turn ended in an error", () => {
  it("keeps herdr's done alert when the app server never ends the announced turn", async () => {
    const h = codexHub(answered);
    h.sayAndOn("working");
    h.status.hookTurn("w1:p1", "codex", { turn: "began", prompt: "u1" });
    h.status.hookTurn("w1:p1", "codex", { turn: "ended", prompt: "other", failed: true });
    h.sayAndOn("idle");
    await h.looked();
    expect(h.last().status).toBe("done");
    expect(h.alerts).toEqual(["working", "done"]);
    expect(h.failures).toEqual([]);
  });

  it("keeps a rollout-detected failure ready for delivery at codex/unknown", async () => {
    const h = codexHub(failed);
    h.sayAndOn("working");
    h.sayAndOn("unknown");
    await h.looked();
    expect(h.failures).toEqual(["w1:p1"]);
    h.on("unknown");
    expect(h.pending.current("w1:p1")).toBe("idle");
    expect((await h.status.deliverySnapshot()).panes[0]?.agent_status).toBe("idle");
  });

  it("does not re-alert the same served turn after an in-flight working read outlasts herdr's done event", async () => {
    const h = codexHub(failed);
    mockServed("failed");
    h.sayAndOn("working");
    h.status.hookTurn("w1:p1", "codex", { turn: "began", prompt: "u1" });
    h.status.hookTurn("w1:p1", "codex", { turn: "ended", prompt: "u1", failed: true });
    const release = await h.heldSnapshot();
    h.sayAndOn("done");
    await release();
    expect(await h.snapStatus()).toBe("idle");
    expect(h.failures).toEqual(["w1:p1"]);
  });

  it("shows a served failure immediately without changing the delivery snapshot", async () => {
    const h = codexHub(failed);
    h.sayAndOn("working");
    const event = { turn: "ended", prompt: "u1", failed: true } as const;
    h.status.hookTurn("w1:p1", "codex", event);
    expect(h.last().status).toBe("idle");
    expect(h.failures).toEqual(["w1:p1"]);
    expect(await h.snapStatus()).toBe("idle");
    expect(h.pending.current("w1:p1")).toBe("working");
    expect((await h.status.deliverySnapshot()).panes[0]?.agent_status).toBe("working");
    expect(await h.snapStatus("done")).toBe("idle");
    h.on("done");
    h.status.hookTurn("w1:p1", "codex", event);
    await h.looked();
    expect(h.failures).toEqual(["w1:p1"]);
  });

  it("takes the turn's end its own app server told, and reads no rollout for it", async () => {
    const h = codexHub(answered);
    mockServed("failed");
    h.sayAndOn("working");
    h.sayAndOn("idle");
    await h.settled();
    expect(h.last().status).toBe("idle");
    expect(h.failures).toEqual(["w1:p1"]);
    expect(h.read).not.toHaveBeenCalled();
  });

  it("keeps a failure its app server told when a rollout read begun before it says answered", async () => {
    const h = codexHub(answered);
    const told = mockServed(null);
    const reading = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), read = Promise.withResolvers<void>();
    cleanups.push(() => release.resolve());
    h.read.mockImplementation(async (file, tail) => {
      reading.resolve();
      await release.promise;
      try { return await readTurnEnd(file, tail); } finally { read.resolve(); }
    });
    h.sayAndOn("working");
    h.sayAndOn("done");
    await reading.promise;
    told.mockReturnValue("failed");
    await h.snapshot();
    expect(h.failures).toEqual(["w1:p1"]);
    release.resolve();
    await read.promise;
    await h.settled();
    await h.snapshot();
    expect(h.failures).toEqual(["w1:p1"]);
    expect(await h.snapStatus()).toBe("idle");
  });

  it("reads at rest and tells the failure once, never DONE first, for a turn this server saw run", async () => {
    const h = codexHub(failed);
    h.sayAndOn("working");
    h.sayAndOn("idle");
    expect(h.last().status).toBe("working");
    await h.looked();
    expect(h.last().status).toBe("idle");
    expect(h.alerts).toEqual(["working", "idle"]);
    expect(h.failures).toEqual(["w1:p1"]);
    expect(await h.snapStatus("done")).toBe("idle");
    h.on("done");
    expect(h.last().status).toBe("idle");
    expect(h.failures).toEqual(["w1:p1"]);
    h.on("working");
    expect(h.last().status).toBe("working");
  });

  it.each(["idle", "unknown"])("finds a late failure when the next snapshot still says %s (#3760)", async (rest) => {
    const h = codexHub(running);
    h.sayAndOn("working");
    h.sayAndOn(rest);
    await h.looked();
    expect(h.last().status).toBe("done");
    writeFileSync(h.path, failed);
    await h.snapshot();
    await h.looked();
    expect(h.last().status).toBe("idle");
    expect(h.failures).toEqual(["w1:p1"]);
  }, 2_000);

  it.each([
    { text: failed, status: "idle", failures: ["w1:p1"] },
    { text: `${running}${answered}`, status: "done", failures: [] },
  ])("reads a second turn ending $status while the first read is pending (#3760)", async ({ text, status, failures }) => {
    const h = codexHub(failed);
    const reading = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), finished = Promise.withResolvers<void>();
    cleanups.push(() => release.resolve());
    h.read.mockImplementationOnce(async (file, tail) => {
      const end = await readTurnEnd(file, tail);
      reading.resolve();
      await release.promise;
      return end;
    });
    h.read.mockImplementation(async (file, tail) => {
      try { return await readTurnEnd(file, tail); } finally { finished.resolve(); }
    });
    h.on("working");
    h.on("idle");
    await reading.promise;
    h.on("working");
    writeFileSync(h.path, text);
    h.on("idle");
    release.resolve();
    await h.snapStatus("idle");
    expect(h.lookups).toHaveBeenCalledTimes(2);
    await finished.promise;
    await h.settled();
    expect(h.last().status).toBe(status);
    expect(h.failures).toEqual([...failures]);
  });

  it("does not read the previous session's unfinished rollout for its replacement (#3760)", async () => {
    const h = codexHub(running);
    const session = (value: string) => ({ agent_session: { agent: "codex", source: "herdr:codex", kind: "id", value } });
    h.herdrSays({ ...pane("idle"), ...session("first") });
    h.on("working");
    h.on("idle");
    await h.looked();
    writeFileSync(h.path, failed);
    h.herdrSays({ ...pane("idle"), ...session("second") });
    await h.snapshot();
    await h.settled();
    expect(h.read).toHaveBeenCalledTimes(1);
    expect(h.failures).toEqual([]);
  });

  it("stops resolving a vanished rollout for the same resting turn (#3760)", async () => {
    const h = codexHub(running);
    h.on("working");
    h.on("done");
    await h.looked();
    unlinkSync(h.path);
    h.lookups.mockRejectedValue(new Error("rollout not found"));
    h.herdrSays(pane("done"));
    for (let i = 0; i < 3; i++) {
      await h.snapshot();
      await h.settled();
      setSystemTime(new Date(Date.now() + 2_001));
    }
    expect(h.lookups).toHaveBeenCalledTimes(1);
    expect(h.last().status).toBe("done");
  });

  it("still finds a late failure after the rollout tail contains no turn markers (#3760)", async () => {
    const h = codexHub(running);
    h.on("working");
    h.on("idle");
    await h.looked();
    appendFileSync(h.path, `${JSON.stringify({ type: "response_item", payload: { type: "function_call_output", output: "x".repeat(256 * 1024) } })}\n`);
    await h.snapStatus("idle");
    await h.looked();
    appendFileSync(h.path, `${failed.trimEnd().split("\n").at(-1)}\n`);
    await h.snapshot();
    await h.looked();
    expect(h.read).toHaveBeenCalledTimes(3);
    expect(h.failures).toEqual(["w1:p1"]);
  }, 2_000);

  it("does not attribute a pending rollout read to a successor agent (#3760)", async () => {
    const h = codexHub(failed);
    const reading = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    cleanups.push(() => release.resolve());
    h.read.mockImplementation(async () => { reading.resolve(); await release.promise; return "failed"; });
    h.on("working");
    h.on("idle");
    await reading.promise;
    h.on("idle", "claude");
    release.resolve();
    await h.settled();
    expect(h.failures).toEqual([]);
  });

  it("lets no read begun while herdr still said working undo the failed rest, or tell it twice", async () => {
    const h = codexHub(failed);
    h.sayAndOn("working");
    const release = await h.heldSnapshot();
    h.sayAndOn("done");
    await h.looked();
    expect(h.last().status).toBe("idle");
    await release();
    expect(await h.snapStatus()).toBe("idle");
    expect(h.read).toHaveBeenCalledTimes(1);
    expect(h.failures).toEqual(["w1:p1"]);
  });

  it("keeps a failed rest when herdr gives the pane a new ID", async () => {
    const h = codexHub(failed);
    h.on("working");
    h.on("done");
    await h.looked();
    (handlers as unknown as { onPaneMoved: (from: string, to: string) => void }).onPaneMoved("w1:p1", "w2:p1");
    h.herdrSays({ ...pane("done"), pane_id: "w2:p1", workspace_id: "w2", tab_id: "w2:t1" });
    expect(await h.snapStatus()).toBe("idle");
    expect(h.failures).toEqual(["w1:p1"]);
  });

  it.each([
    ["takes no failure from the turn before while a retry's end is not written yet", `${failed}${retryStarted}`, "done", false],
    ["finishes a turn that answered", `${failed}${answered}`, "idle", true],
  ] as const)("%s", async (_, content, rest, checkReadCount) => {
    const h = codexHub(content);
    h.on("working");
    h.on(rest);
    await h.looked();
    if (checkReadCount) expect(h.read).toHaveBeenCalledTimes(1);
    expect(h.last().status).toBe("done");
    expect(h.failures).toEqual([]);
  });

  it("looks again at a rollout a look could not find, a while later", async () => {
    const h = codexHub(failed);
    h.lookups.mockRejectedValueOnce(new Error("herdr did not answer"));
    h.on("working");
    h.on("done");
    await h.settled();
    expect(h.read).not.toHaveBeenCalled();
    await h.snapStatus("done");
    expect(h.lookups).toHaveBeenCalledTimes(1);
    setSystemTime(new Date(Date.now() + 2_001));
    await h.snapshot();
    await h.looked();
    expect(h.lookups).toHaveBeenCalledTimes(2);
    expect(h.last().status).toBe("idle");
    expect(h.failures).toEqual(["w1:p1"]);
  });

  it("finishes the turn after a failure once its rollout says it answered", async () => {
    const h = codexHub(failed);
    h.on("working");
    h.on("done");
    await h.looked();
    expect(h.last().status).toBe("idle");
    writeFileSync(h.path, `${failed}${retryStarted}${retryComplete}`);
    await h.snapStatus("done");
    await h.looked();
    expect(h.last().status).toBe("done");
    expect(h.alerts.at(-1)).toBe("done");
  });

  it("tells nothing of a retry still under way, read before herdr says it works, and still fails or finishes it after", async () => {
    const h = codexHub(failed);
    h.on("working");
    h.on("done");
    await h.looked();
    expect(h.last().status).toBe("idle");
    writeFileSync(h.path, `${failed}${retryStarted}`);
    await h.snapStatus("idle");
    await h.looked();
    expect(h.last().status).toBe("idle");
    expect(h.alerts).toEqual(["working", "idle"]);
    expect(await h.snapStatus("unknown")).toBe("idle");
  });

  it("tells nothing of a failure it never saw run: a pane found already at DONE, after a restart", async () => {
    const h = codexHub(failed);
    h.herdrSays(pane("done"));
    handlers.onBaseline([pane("done")]);
    expect(await h.snapStatus()).toBe("done");
    h.on("done");
    expect(h.lookups).not.toHaveBeenCalled();
    expect(h.failures).toEqual([]);
  });
});
