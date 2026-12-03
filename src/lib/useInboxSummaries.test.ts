import { describe, expect, it } from "bun:test";
import type { Machine } from "../../shared/machines.ts";
import type { AgentStatus, PaneSummaries, PaneSummary } from "../../shared/protocol.ts";
import machinesFixture from "../../site/demo/fixtures/machines.json";
import { inboxOrder } from "./agentInbox.ts";
import type { SidebarActivity } from "./sidebarActivity.tsx";
import { SUMMARY_RETRIES, SUMMARY_RETRY_MS, SummaryReads, summaryTargets, type SummaryTarget } from "./useInboxSummaries.ts";

const target = (key: string, stamp = "1", machineId = "local", lifetime = ""): SummaryTarget => ({ key, machineId, paneId: `pane-${key}`, stamp, lifetime });
const said = (text: string, at: string | null = null): PaneSummary => ({ role: "assistant", text, at, asked_at: null });
const answer = (summaries: Record<string, PaneSummary | null>, server_time = "1970-01-01T00:00:00.000Z"): PaneSummaries => ({ server_time, summaries });
const settled = () => new Promise<void>((resolve) => queueMicrotask(resolve)).then(() => undefined);
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function harness(now: number | (() => number) = 0, subscribed = true) {
  const calls: { machineId: string; paneIds: readonly string[]; resolve(answer: PaneSummaries | null): void; reject(error: Error): void }[] = [];
  const waits: { ms: number; run(): void; cancelled: boolean }[] = [];
  const reads = new SummaryReads(
    (machineId, paneIds) => new Promise((resolve, reject) => { calls.push({ machineId, paneIds, resolve, reject }); }),
    (run, ms) => { const wait = { ms, run, cancelled: false }; waits.push(wait); return () => { wait.cancelled = true; }; },
    typeof now === "function" ? now : () => now,
  );
  let notified = 0;
  if (subscribed) reads.subscribe(() => { notified++; });
  const reply = async (index: number, summaries: Record<string, PaneSummary | null> | null, serverTime?: string) => {
    calls.at(index)?.resolve(summaries === null ? null : answer(summaries, serverTime));
    await settled();
  };
  const fail = async (index: number, msg = "offline") => { calls.at(index)?.reject(new Error(msg)); await settled(); };
  const text = (key: string) => reads.summaries().get(key)?.text;
  return { reads, calls, waits, notified: () => notified, reply, fail, text };
}

async function omitThrough(h: ReturnType<typeof harness>, retries = SUMMARY_RETRIES) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) h.waits.at(-1)?.run();
    await h.reply(-1, {});
  }
}

describe("summaryTargets", () => {
  it("stamps a row with its PC's herdr lifetime, so a replaced herdr reusing the pane reads it again", () => {
    const activity: SidebarActivity = { seqs: () => new Map(), status: (_m, pane) => pane.agent_status as AgentStatus };
    const living = (lifetime: string): Machine[] => (JSON.parse(JSON.stringify(machinesFixture.machines)) as Machine[])
      .map((m) => m.snapshot === null ? m : { ...m, snapshot: { ...m.snapshot, herdr_lifetime: lifetime } });
    const before = summaryTargets(inboxOrder(living("first"), activity), activity);
    const after = summaryTargets(inboxOrder(living("second"), activity), activity);
    expect(before.length).toBeGreaterThan(0);
    expect(after.map((t) => t.key)).toEqual(before.map((t) => t.key));
    after.forEach((t, i) => expect(t.stamp).not.toBe(before[i]!.stamp));
  });
});

describe("SummaryReads", () => {
  it("retries a timed-out row without shrinking the fresh batches queued ahead of it", async () => {
    const h = harness(), missed = target("missed"), fresh = Array.from({ length: 59 }, (_, i) => target(`fresh${i}`));
    h.reads.sync([missed]); await h.reply(0, {});
    h.reads.sync([missed, ...fresh]); h.waits[0]?.run();
    await h.reply(1, Object.fromEntries((h.calls[1]?.paneIds ?? []).map((id) => [id, said(id)])));
    expect(h.calls[2]?.paneIds).toEqual([missed.paneId]);
    await h.reply(2, { [missed.paneId]: said("Recovered") });
    expect([h.text(missed.key), h.calls[3]?.paneIds]).toEqual(["Recovered", fresh.slice(24, 48).map((r) => r.paneId)]);
  });

  it("fills every row when a large batch runs out of time after making progress", async () => {
    const h = harness(), rows = Array.from({ length: 24 }, (_, i) => target(`slow${i}`));
    h.reads.sync(rows);
    for (let turn = 0, next = 0; turn < rows.length && (next < h.calls.length || h.waits.length > 0); turn++) {
      for (const wait of h.waits.splice(0)) if (!wait.cancelled) wait.run();
      const call = h.calls[next++];
      if (!call) break;
      call.resolve(answer(Object.fromEntries(call.paneIds.slice(0, 5).map((id) => [id, said(id)]))));
      await settled();
    }
    expect(h.reads.summaries().size).toBe(rows.length);
  });

  it("still fills a row after other reads repeatedly use up the batch deadline", async () => {
    const h = harness(), last = target("tail"), rows = [...Array.from({ length: 6 }, (_, i) => target(`slow-${i}`)), last];
    h.reads.sync(rows);
    for (let turn = 0; turn < rows.length * (SUMMARY_RETRIES + 1); turn++) {
      const call = h.calls[turn];
      if (!call) break;
      const [first, ...skipped] = call.paneIds;
      call.resolve({ ...answer(first === last.paneId ? { [last.paneId]: said("Reached the tail") } : {}), skipped });
      await settled();
      if (h.reads.summaries().has(last.key)) break;
      for (const wait of h.waits.splice(0)) if (!wait.cancelled) wait.run();
    }
    expect(h.text(last.key)).toBe("Reached the tail");
  });

  it("asks each PC in batches of at most 24, one request in flight per PC", async () => {
    const h = harness(), many = Array.from({ length: 30 }, (_, i) => target(`a${i}`));
    h.reads.sync([...many, target("b0", "1", "other")]);
    expect(h.calls.map((c) => [c.machineId, c.paneIds.length])).toEqual([["local", 24], ["other", 1]]);
    h.reads.sync([...many, target("b0", "1", "other"), target("a30")]);
    expect(h.calls).toHaveLength(2);
    await h.reply(0, Object.fromEntries(h.calls[0]!.paneIds.map((id) => [id, said(id)])));
    expect([h.calls.length, h.calls[2]!.machineId, h.calls[2]!.paneIds, h.text("a0")])
      .toEqual([3, "local", [...many.slice(24).map((t) => t.paneId), "pane-a30"], "pane-a0"]);
  });

  it("reads a target again when its stamp changes and replaces its words", async () => {
    const h = harness();
    h.reads.sync([target("a", "1")]); await h.reply(0, { "pane-a": said("First") });
    h.reads.sync([target("a", "1")]); expect(h.calls).toHaveLength(1);
    h.reads.sync([target("a", "2")]); expect(h.calls).toHaveLength(2);
    await h.reply(1, { "pane-a": said("Second") });
    expect(h.text("a")).toBe("Second");
  });

  it("asks again after the wait for a pane the answer left out, three times at most", async () => {
    const h = harness();
    h.reads.sync([target("a"), target("b")]);
    await h.reply(0, { "pane-b": said("here") });
    expect(h.text("b")).toBe("here");
    for (let attempt = 1; attempt <= SUMMARY_RETRIES; attempt++) {
      expect([h.waits.length, h.waits[attempt - 1]!.ms]).toEqual([attempt, SUMMARY_RETRY_MS]);
      h.waits[attempt - 1]!.run();
      expect([h.calls.length, h.calls[attempt]!.paneIds]).toEqual([attempt + 1, ["pane-a"]]);
      await h.reply(attempt, {});
    }
    expect([h.waits.length, h.calls.length]).toEqual([SUMMARY_RETRIES, SUMMARY_RETRIES + 1]);
  });

  it("asks the panes an answer left out again with the first of them last, so no pane heads every retry", async () => {
    const h = harness();
    h.reads.sync([target("a"), target("b"), target("c")]);
    await h.reply(0, {});
    for (const wait of h.waits) wait.run();
    for (let i = 1; i < h.calls.length; i++) await h.reply(i, {});
    expect(h.calls.slice(1, 3).flatMap((c) => c.paneIds)).toEqual(["pane-b", "pane-c", "pane-a"]);
  });

  it("asks a PC that had no route again once a sync held none of its rows (it went away)", async () => {
    const h = harness();
    h.reads.sync([target("a"), target("x", "1", "other")]); await h.reply(0, null);
    h.reads.sync([target("a", "2"), target("x", "1", "other")]);
    expect(h.calls.map((c) => c.machineId)).toEqual(["local", "other"]);
    h.reads.sync([target("x", "1", "other")]);
    h.reads.sync([target("a", "2"), target("x", "1", "other")]);
    expect(h.calls.map((c) => c.machineId)).toEqual(["local", "other", "local"]);
  });

  it("counts a summary with a field of the wrong type as none", async () => {
    const h = harness(), wrong = (s: Record<string, unknown>) => s as unknown as PaneSummary;
    h.reads.sync(["a", "b", "c", "d", "e", "f"].map((k) => target(k)));
    await h.reply(0, {
      "pane-a": wrong({ text: 5 }), "pane-b": wrong({ ...said("x"), role: "robot" }), "pane-c": wrong({ ...said("x"), at: 5 }),
      "pane-d": wrong({ ...said("x"), asked_at: {} }), "pane-e": wrong({ ...said("x"), text: null }), "pane-f": said("fine"),
    });
    expect([...h.reads.summaries().keys()]).toEqual(["f"]);
  });

  it("asks a row once more after the wait when its new stamp answers with the words and time it had, whatever its state", async () => {
    const h = harness(), same = { "pane-a": said("Last turn", "1970-01-01T00:00:01.000Z") };
    h.reads.sync([target("a", "1:4:working")]); await h.reply(0, same);
    expect(h.waits).toHaveLength(0);
    h.reads.sync([target("a", "2:5:done")]); await h.reply(1, same);
    expect(h.waits.map((w) => w.ms)).toEqual([SUMMARY_RETRY_MS]);
    h.waits[0]!.run();
    expect([h.calls.length, h.calls[2]!.paneIds]).toEqual([3, ["pane-a"]]);
    await h.reply(2, same);
    expect([h.waits.length, h.calls.length]).toEqual([1, 3]);
  });

  it("asks a row once more when its new stamp answers with the same source times, whatever the clock correction", async () => {
    let deviceNow = Date.parse("2026-11-12T10:00:00.000Z");
    const h = harness(() => deviceNow), row = { ...said("Last turn", "2026-11-12T09:59:00.000Z"), asked_at: "2026-11-12T09:58:00.000Z" };
    h.reads.sync([target("a", "1")]); await h.reply(0, { "pane-a": row }, "2026-11-12T10:00:00.000Z");
    deviceNow += 1000;
    h.reads.sync([target("a", "2")]); await h.reply(1, { "pane-a": row }, "2026-11-12T10:00:01.050Z");
    expect(h.waits.map((w) => w.ms)).toEqual([SUMMARY_RETRY_MS]);
  });

  it("counts a corrected time a Date cannot hold as no time", async () => {
    const h = harness(Date.parse("2026-11-12T10:00:00.000Z"));
    h.reads.sync([target("a")]);
    await h.reply(0, { "pane-a": { ...said("far", "+275760-09-13T00:00:00.000Z"), asked_at: "+275760-09-13T00:00:00.000Z" } }, "2026-11-12T09:00:00.000Z");
    expect(h.reads.summaries().get("a")).toMatchObject({ text: "far", at: null, askedAt: null });
  });

  it("keeps the words answered for the current stamp when its once-more read uses up its retries", async () => {
    const h = harness();
    h.reads.sync([target("a", "1")]); await h.reply(0, { "pane-a": said("Same") });
    h.reads.sync([target("a", "2")]); await h.reply(1, { "pane-a": said("Same") });
    for (let attempt = 0; attempt <= SUMMARY_RETRIES; attempt++) { h.waits[attempt]!.run(); await h.fail(attempt + 2); }
    expect([h.calls.length, h.waits.length, h.text("a")]).toEqual([SUMMARY_RETRIES + 3, SUMMARY_RETRIES + 1, "Same"]);
  });

  it("asks a row once more under a new stamp even when its words changed, and the second answer's words replace the first's", async () => {
    const h = harness();
    h.reads.sync([target("b")]); await h.reply(0, { "pane-b": said("Old") });
    h.reads.sync([target("b", "2")]); await h.reply(1, { "pane-b": said("Let me run the tests") });
    expect([h.text("b"), h.waits.map((w) => w.ms)]).toEqual(["Let me run the tests", [SUMMARY_RETRY_MS]]);
    h.waits[0]!.run();
    expect([h.calls.length, h.calls[2]!.paneIds]).toEqual([3, ["pane-b"]]);
    await h.reply(2, { "pane-b": said("All tests pass.") });
    expect([h.text("b"), h.waits.length, h.calls.length]).toEqual(["All tests pass.", 1, 3]);
  });

  it("asks a row once more after its first answer under a stamp that replaced one never answered", async () => {
    const h = harness();
    h.reads.sync([target("a", "1")]); h.reads.sync([target("a", "2")]);
    await h.reply(0, { "pane-a": said("dropped") });
    await h.reply(1, { "pane-a": null });
    expect(h.waits.map((w) => w.ms)).toEqual([SUMMARY_RETRY_MS]);
  });

  it("asks no row once more under its first stamp on the page", async () => {
    const h = harness();
    h.reads.sync([target("a"), target("b")]);
    await h.reply(0, { "pane-a": said("Hi"), "pane-b": null });
    expect([h.waits.length, h.calls.length]).toEqual([0, 1]);
  });

  it("cancels the once-more ask under a new stamp when the target leaves, whatever its answer said", async () => {
    const h = harness();
    h.reads.sync([target("a")]); await h.reply(0, { "pane-a": said("Old") });
    h.reads.sync([target("a", "2")]); await h.reply(1, { "pane-a": said("New") });
    expect(h.waits.map((w) => w.cancelled)).toEqual([false]);
    h.reads.sync([]);
    expect(h.waits.map((w) => w.cancelled)).toEqual([true]);
    h.waits[0]!.run();
    expect(h.calls).toHaveLength(2);
  });

  it("keeps a row's words answered under an absent herdr lifetime when it becomes known, until the new answer replaces them", async () => {
    const h = harness();
    h.reads.sync([target("a", ":f1:3:done")]); await h.reply(0, { "pane-a": said("Words before the proof") });
    h.reads.sync([target("a", "life-1:f1:3:done", "local", "life-1")]);
    expect([h.text("a"), h.calls.length]).toEqual(["Words before the proof", 2]);
    await h.reply(1, { "pane-a": said("Words after the proof") });
    expect(h.text("a")).toBe("Words after the proof");
  });

  it("drops a row's words at once when its PC's herdr lifetime changes, and fills them from the new answer", async () => {
    const h = harness();
    h.reads.sync([target("a", "life-1:f1:3:done", "local", "life-1")]); await h.reply(0, { "pane-a": said("Old pane's words") });
    h.reads.sync([target("a", "life-2:f1:3:done", "local", "life-2")]);
    expect([h.reads.summaries().has("a"), h.notified()]).toEqual([false, 2]);
    await h.reply(1, { "pane-a": said("New pane's words") });
    expect(h.text("a")).toBe("New pane's words");
    h.reads.sync([target("a", "life-2:f2:4:done", "local", "life-2")]);
    expect(h.text("a")).toBe("New pane's words");
  });

  it("cancels the once-more ask of a row whose target moved on or left", async () => {
    const h = harness();
    h.reads.sync([target("a"), target("b")]); await h.reply(0, { "pane-a": said("Same"), "pane-b": said("Same") });
    h.reads.sync([target("a", "2"), target("b", "2")]); await h.reply(1, { "pane-a": said("Same"), "pane-b": said("Same") });
    expect(h.waits.map((w) => w.cancelled)).toEqual([false, false]);
    h.reads.sync([target("a", "3")]);
    expect(h.waits.map((w) => w.cancelled)).toEqual([true, true]);
  });

  it("asks a PC that has no route only once", async () => {
    const h = harness();
    h.reads.sync([target("a")]); await h.reply(0, null);
    h.reads.sync([target("a", "2"), target("b")]); expect(h.calls).toHaveLength(1);
    h.reads.sync([target("a", "2"), target("b"), target("c", "1", "other")]);
    expect(h.calls.map((c) => c.machineId)).toEqual(["local", "other"]);
  });

  it("drops an answer for a target that left, and its summary with it", async () => {
    const h = harness();
    h.reads.sync([target("a"), target("b")]); h.reads.sync([target("b")]);
    await h.reply(0, { "pane-a": said("gone"), "pane-b": said("kept") });
    expect([...h.reads.summaries().keys()]).toEqual(["b"]);
    h.reads.sync([]);
    expect([h.reads.summaries().size, h.notified()]).toEqual([0, 2]);
  });

  it("drops an answer for a stamp that moved on while it was in flight, then reads the new stamp", async () => {
    const h = harness();
    h.reads.sync([target("a", "1")]); h.reads.sync([target("a", "2")]);
    expect(h.calls).toHaveLength(1);
    const before = h.reads.summaries();
    await h.reply(0, { "pane-a": said("Old") });
    expect([h.reads.summaries() === before, h.notified(), h.calls.length, h.calls[1]!.paneIds]).toEqual([true, 0, 2, ["pane-a"]]);
    await h.reply(1, { "pane-a": said("New") });
    expect([h.text("a"), h.notified()]).toEqual(["New", 1]);
  });

  it("cancels a waiting retry when its stamp moves on or its key leaves", async () => {
    const h = harness();
    h.reads.sync([target("a"), target("b")]); await h.reply(0, {});
    expect(h.waits.map((w) => w.cancelled)).toEqual([false, false]);
    h.reads.sync([target("a", "2")]);
    expect(h.waits.map((w) => w.cancelled)).toEqual([true, true]);
  });

  it("takes the server's clock offset out of at and askedAt", async () => {
    const h = harness(Date.parse("2026-11-12T10:00:00.000Z"));
    h.reads.sync([target("a"), target("b")]);
    await h.reply(0, {
      "pane-a": { ...said("ok", "2026-11-12T10:04:00.000Z"), asked_at: "2026-11-12T10:01:00.000Z" },
      "pane-b": said("never asked", "2026-11-12T10:03:00.000Z"),
    }, "2026-11-12T10:05:00.000Z");
    expect(h.reads.summaries().get("a")).toEqual({ role: "assistant", text: "ok", failed: false, at: Date.parse("2026-11-12T09:59:00.000Z"), askedAt: Date.parse("2026-11-12T09:56:00.000Z") });
    expect(h.reads.summaries().get("b")).toEqual({ role: "assistant", text: "never asked", failed: false, at: Date.parse("2026-11-12T09:58:00.000Z"), askedAt: null });
  });

  it("keeps failed: true from the wire, and false when the wire says nothing", async () => {
    const h = harness();
    h.reads.sync([target("a"), target("b")]);
    await h.reply(0, { "pane-a": { ...said("Deploy failed"), failed: true }, "pane-b": said("Done") });
    expect([h.reads.summaries().get("a")?.failed, h.reads.summaries().get("b")?.failed]).toEqual([true, false]);
  });

  it("replaces kept words and notifies once when only failed or askedAt changes", async () => {
    const h = harness();
    h.reads.sync([target("a", "1")]); await h.reply(0, { "pane-a": said("Same") }); expect(h.notified()).toBe(1);
    h.reads.sync([target("a", "2")]); await h.reply(1, { "pane-a": said("Same") }); expect(h.notified()).toBe(1);
    h.reads.sync([target("a", "3")]); await h.reply(2, { "pane-a": { ...said("Same"), failed: true } });
    expect([h.notified(), h.reads.summaries().get("a")?.failed]).toEqual([2, true]);
    h.reads.sync([target("a", "4")]);
    expect([h.notified(), h.reads.summaries().get("a")?.failed]).toEqual([3, false]);
    await h.reply(3, { "pane-a": { ...said("Same"), failed: true, asked_at: "1970-01-01T00:00:01.000Z" } });
    expect([h.notified(), h.reads.summaries().get("a")?.failed, h.reads.summaries().get("a")?.askedAt]).toEqual([4, true, 1000]);
  });

  it("carries a row's words to its new stamp without their failed mark, which holds only for the state it was answered for", async () => {
    const h = harness();
    h.reads.sync([target("a", "1")]); await h.reply(0, { "pane-a": { ...said("Error: rate limited"), failed: true } });
    expect(h.reads.summaries().get("a")?.failed).toBe(true);
    h.reads.sync([target("a", "2")]);
    expect(h.reads.summaries().get("a")).toMatchObject({ text: "Error: rate limited", failed: false });
    await h.reply(1, { "pane-a": { ...said("Error: rate limited"), failed: true } });
    expect(h.reads.summaries().get("a")?.failed).toBe(true);
  });

  it("keeps the old words after a stamp change until the new read settles", async () => {
    const h = harness();
    h.reads.sync([target("a", "1")]); await h.reply(0, { "pane-a": said("First") });
    h.reads.sync([target("a", "2")]); expect(h.text("a")).toBe("First");
    await h.reply(1, { "pane-a": said("Second") }); expect(h.text("a")).toBe("Second");
    h.reads.sync([target("a", "3")]); expect(h.text("a")).toBe("Second");
    await h.reply(2, { "pane-a": null }); expect(h.reads.summaries().has("a")).toBe(false);
  });

  it("asks a failed request again after the wait, three times at most", async () => {
    const h = harness();
    h.reads.sync([target("a")]); await h.fail(0);
    for (let attempt = 1; attempt <= SUMMARY_RETRIES; attempt++) {
      expect([h.waits.length, h.waits[attempt - 1]!.ms]).toEqual([attempt, SUMMARY_RETRY_MS]);
      h.waits[attempt - 1]!.run();
      expect([h.calls.length, h.calls[attempt]!.paneIds]).toEqual([attempt + 1, ["pane-a"]]);
      await h.fail(attempt);
    }
    expect([h.waits.length, h.calls.length]).toEqual([SUMMARY_RETRIES, SUMMARY_RETRIES + 1]);
    h.reads.sync([target("a")]);
    expect(h.calls).toHaveLength(SUMMARY_RETRIES + 1);
  });

  it("does not recheck a returned row whose exhausted stamp departed during reopening", async () => {
    const h = harness(), working = target("a", ":0:working"), blocked = target("a", ":0:blocked");
    h.reads.sync([working]); await h.reply(-1, { "pane-a": said("Working") });
    h.reads.sync([blocked]); await omitThrough(h);
    h.reads.sync([], true); h.reads.sync([blocked]);
    const requests = h.calls.length, waits = h.waits.length;
    await h.reply(-1, { "pane-a": said("Returned") });
    for (const wait of h.waits.slice(waits)) wait.run();
    expect([h.text("a"), h.calls.length]).toEqual(["Returned", requests]);
  });

  it.each([false, true])("reopening during the final retry recovers the row without a duplicate request (final retry answers: %s)", async (answers) => {
    const h = harness(), row = target("a");
    h.reads.sync([row]); await omitThrough(h, SUMMARY_RETRIES - 1);
    h.waits.at(-1)?.run();
    const requests = h.calls.length, waits = h.waits.length;
    h.reads.sync([row], true);
    await h.reply(-1, answers ? { "pane-a": said("Recovered") } : {});
    for (const wait of h.waits.slice(waits)) wait.run();
    if (!answers && h.calls.length > requests) await h.reply(-1, { "pane-a": said("Recovered") });
    expect([h.text("a"), h.calls.length]).toEqual(["Recovered", requests + (answers ? 0 : 1)]);
  });

  it("retries on reopening when working returns with the same stamp after blocked", async () => {
    const h = harness(), working = target("a", ":0:working");
    h.reads.sync([working]); await h.reply(-1, { "pane-a": said("Previous working state") });
    h.reads.sync([target("a", ":0:blocked")]); await omitThrough(h);
    expect(h.reads.summaries().has("a")).toBe(false);
    h.reads.sync([working]); await omitThrough(h);
    h.reads.sync([working], true); await h.reply(-1, { "pane-a": said("Current working state") });
    expect(h.text("a")).toBe("Current working state");
  });

  it.each<[string, boolean]>([
    ["removes the words of an earlier stamp once the new read has used its retries", true],
    ["removes the words of an earlier stamp once a pane left out of every answer has used its retries", false],
  ])("%s", async (_name, mixedFail) => {
    const h = harness();
    h.reads.sync([target("a", "1")]); await h.reply(0, { "pane-a": said("First") });
    h.reads.sync([target("a", "2")]);
    if (mixedFail) await h.fail(1); else await h.reply(1, {});
    for (let attempt = 1; attempt <= SUMMARY_RETRIES; attempt++) {
      expect(h.text("a")).toBe("First");
      h.waits[attempt - 1]!.run();
      if (mixedFail && attempt % 2 === 1) await h.fail(attempt + 1); else await h.reply(attempt + 1, {});
    }
    expect([h.waits.length, h.calls.length, h.reads.summaries().has("a")]).toEqual([SUMMARY_RETRIES, SUMMARY_RETRIES + 2, false]);
  });

  it("releases the PC and retries the batch when taking an answer throws, leaving no unhandled rejection", async () => {
    const unhandled: unknown[] = [], hear = (e: unknown) => { unhandled.push(e); };
    process.on("unhandledRejection", hear);
    try {
      const h = harness();
      h.reads.sync([target("a")]); h.reads.sync([target("a"), target("b")]);
      h.calls[0]!.resolve({ server_time: "1970-01-01T00:00:00.000Z" } as PaneSummaries);
      await settled(); await tick();
      expect([h.calls.map((c) => c.paneIds), h.waits.map((w) => w.ms), unhandled]).toEqual([[["pane-a"], ["pane-b"]], [SUMMARY_RETRY_MS], []]);
    } finally { process.off("unhandledRejection", hear); }
  });

  it("keeps an answer taken with no subscriber, and starts no read for the same targets again", async () => {
    const h = harness(0, false);
    h.reads.sync([target("a")]); await h.reply(0, { "pane-a": said("while away") });
    expect(h.text("a")).toBe("while away");
    let notified = 0;
    const unsubscribe = h.reads.subscribe(() => { notified++; });
    h.reads.sync([target("a")]);
    expect([h.calls.length, notified, h.text("a")]).toEqual([1, 0, "while away"]);
    unsubscribe();
  });
});
