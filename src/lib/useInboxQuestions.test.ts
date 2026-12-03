import { describe, expect, it } from "bun:test";
import type { Machine } from "../../shared/machines.ts";
import type { AgentStatus, InteractivePrompt } from "../../shared/protocol.ts";
import machinesFixture from "../../site/demo/fixtures/machines.json";
import { inboxOrder } from "./agentInbox.ts";
import type { SidebarActivity } from "./sidebarActivity.tsx";
import { QUESTION_READS_AT_ONCE, QUESTION_RETRY_MS, QuestionReads, questionTargets, type QuestionTarget } from "./useInboxQuestions.ts";

const fixture: Machine[] = JSON.parse(JSON.stringify(machinesFixture.machines));
const prompt = (question: string): InteractivePrompt => ({ question }) as InteractivePrompt;
const target = (key: string, seq = 1, lifetime = ""): QuestionTarget => ({ key, machineId: "local", paneId: `pane-${key}`, seq, lifetime });
const settled = () => new Promise<void>((r) => queueMicrotask(r)).then(() => undefined);

function harness(words: (asked: InteractivePrompt, language: string) => string = (asked) => asked.question) {
  const calls: { paneId: string; resolve(answer: { prompt: InteractivePrompt | null }): void; reject(error: Error): void }[] = [];
  const waits: { ms: number; run(): void; cancelled: boolean }[] = [];
  const reads = new QuestionReads(
    (paneId) => new Promise((resolve, reject) => { calls.push({ paneId, resolve, reject }); }),
    words,
    (run, ms) => { const w = { ms, run, cancelled: false }; waits.push(w); return () => { w.cancelled = true; }; },
  );
  let notified = 0;
  reads.subscribe(() => { notified++; });
  const answer = async (i: number, text: string | null) => { calls[i]!.resolve({ prompt: text === null ? null : prompt(text) }); await settled(); };
  const fail = async (i: number, msg = "offline") => { calls[i]!.reject(new Error(msg)); await settled(); };
  const panes = () => calls.map((c) => c.paneId);
  return { reads, calls, waits, notified: () => notified, answer, fail, panes };
}

describe("QuestionReads", () => {
  it("stores answered words, retries empty answers once, and updates on seq or language change", async () => {
    const h1 = harness();
    h1.reads.sync([target("a")]);
    expect(h1.panes()).toEqual(["pane-a"]);
    await h1.answer(0, "Allow command?");
    expect([h1.reads.texts().get("a"), h1.notified()]).toEqual(["Allow command?", 1]);

    const h2 = harness();
    h2.reads.sync([target("a")]);
    await h2.answer(0, null);
    expect([h2.reads.texts().size, h2.waits.map((w) => w.ms), QUESTION_RETRY_MS]).toEqual([0, [QUESTION_RETRY_MS], 1500]);
    h2.waits[0]!.run();
    expect(h2.calls).toHaveLength(2);
    await h2.answer(1, "Pick one");
    expect(h2.reads.texts().get("a")).toBe("Pick one");

    const h3 = harness();
    h3.reads.sync([target("a", 1)]); await h3.answer(0, "First");
    h3.reads.sync([target("a", 1)]); expect(h3.calls).toHaveLength(1);
    h3.reads.sync([target("a", 2)]); expect([h3.calls.length, h3.reads.texts().has("a")]).toEqual([2, false]);
    await h3.answer(1, "Second"); expect(h3.reads.texts().get("a")).toBe("Second");

    const h4 = harness((asked, lang) => `${lang}:${asked.question}`);
    h4.reads.sync([target("a")], "en"); await h4.answer(0, "Allow?");
    h4.reads.sync([target("a")], "ko");
    expect([h4.calls.length, h4.reads.texts().get("a")]).toEqual([2, "en:Allow?"]);
    await h4.answer(1, "Allow?");
    expect(h4.reads.texts().get("a")).toBe("ko:Allow?");
  });

  it("caps concurrency at two in flight and drains queued targets as each settles", async () => {
    const { reads, calls, answer, fail, panes } = harness();
    reads.sync(["a", "b", "c", "d", "e"].map((k) => target(k)));
    expect([QUESTION_READS_AT_ONCE, panes()]).toEqual([2, ["pane-a", "pane-b"]]);
    await answer(0, "A"); expect(panes()).toEqual(["pane-a", "pane-b", "pane-c"]);
    await fail(1); expect(panes()).toEqual(["pane-a", "pane-b", "pane-c", "pane-d"]);
    await answer(2, "C"); expect([calls.length, calls[4]!.paneId]).toEqual([5, "pane-e"]);
  });

  it("retries failed or double-empty reads at most once, clears stale seq words, and cancels retries when targets leave", async () => {
    const h1 = harness();
    h1.reads.sync([target("a")]);
    const before = h1.reads.texts();
    await h1.fail(0);
    expect([h1.reads.texts(), h1.notified(), h1.waits.map((w) => w.ms)]).toEqual([before, 0, [QUESTION_RETRY_MS]]);
    h1.waits[0]!.run(); expect(h1.calls).toHaveLength(2);
    await h1.fail(1); expect(h1.waits).toHaveLength(1);
    h1.reads.sync([target("a")]); expect(h1.calls).toHaveLength(2);

    const h2 = harness();
    h2.reads.sync([target("a")]); await h2.fail(0); h2.waits[0]!.run(); await h2.answer(1, "Allow command?");
    expect(h2.reads.texts().get("a")).toBe("Allow command?");

    const h3 = harness();
    h3.reads.sync([target("a")]); await h3.answer(0, null); h3.waits[0]!.run(); await h3.answer(1, null);
    expect([h3.waits.length, h3.calls.length, h3.reads.texts().size]).toEqual([1, 2, 0]);

    for (const outcome of ["reject", "empty"] as const) {
      const h = harness();
      h.reads.sync([target("a")]);
      if (outcome === "reject") await h.fail(0); else await h.answer(0, null);
      h.reads.sync([]);
      expect(h.waits[0]!.cancelled).toBe(true);
      h.waits[0]!.run();
      expect(h.calls).toHaveLength(1);
    }

    const h4 = harness();
    h4.reads.sync([target("a", 1)]); await h4.answer(0, "First");
    h4.reads.sync([target("a", 2)]); expect(h4.reads.texts().has("a")).toBe(false);
    await h4.fail(1); expect(h4.reads.texts().has("a")).toBe(false);

    const h5 = harness();
    h5.reads.sync([target("a", 1)]); await h5.answer(0, "First");
    h5.reads.sync([target("a", 2)]); await h5.answer(1, null); h5.waits[0]!.run(); await h5.answer(2, null);
    expect([h5.calls.length, h5.reads.texts().has("a")]).toEqual([3, false]);

    const h6 = harness();
    h6.reads.sync([target("a"), target("b")]); h6.reads.sync([target("b")]);
    const b6 = h6.reads.texts();
    await h6.answer(0, "Gone");
    expect([h6.reads.texts(), h6.reads.texts().size, h6.waits.length]).toEqual([b6, 0, 0]);
  });

  it("releases the slot of a read whose answer cannot be worded, and reads it once more after the retry's wait", async () => {
    const { reads, calls, waits, answer, panes } = harness((asked) => { if (asked.question === "Broken") throw new Error("no words"); return asked.question; });
    reads.sync(["a", "b", "c"].map((k) => target(k)));
    calls[0]!.resolve({ prompt: prompt("Broken") });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect([panes(), reads.texts().has("a")]).toEqual([["pane-a", "pane-b", "pane-c"], false]);
    await answer(1, "B"); expect(reads.texts().get("b")).toBe("B");
    waits[0]!.run();
    expect(panes()).toEqual(["pane-a", "pane-b", "pane-c", "pane-a"]);
  });

  it("refreshes targets on shownAgain without duplicating in-flight, queued or retrying reads", async () => {
    const h1 = harness();
    h1.reads.sync([target("a"), target("b")]); await h1.answer(0, "A"); await h1.answer(1, "B");
    h1.reads.sync([target("a"), target("b")]); expect(h1.calls).toHaveLength(2);
    h1.reads.shownAgain(); h1.reads.sync([target("a"), target("b")]);
    expect([h1.panes(), h1.reads.texts().get("a")]).toEqual([["pane-a", "pane-b", "pane-a", "pane-b"], "A"]);
    await h1.answer(2, "A, asked next");
    expect([h1.reads.texts().get("a"), h1.reads.texts().get("b")]).toEqual(["A, asked next", "B"]);
    h1.reads.sync([target("a"), target("b")]); expect(h1.calls).toHaveLength(4);

    const h2 = harness();
    h2.reads.sync([target("a")]); await h2.answer(0, "A");
    h2.reads.shownAgain(); h2.reads.sync([target("a")]);
    await h2.answer(1, null); expect(h2.reads.texts().get("a")).toBe("A");
    h2.waits[0]!.run(); await h2.answer(2, null);
    expect([h2.calls.length, h2.reads.texts().has("a")]).toEqual([3, false]);

    const h3 = harness();
    const abc = ["a", "b", "c"].map((k) => target(k));
    h3.reads.sync(abc); h3.reads.shownAgain(); h3.reads.sync(abc);
    expect(h3.panes()).toEqual(["pane-a", "pane-b"]);
    await h3.answer(0, null); expect(h3.panes()).toEqual(["pane-a", "pane-b", "pane-c"]);
    h3.reads.shownAgain(); h3.reads.sync(abc); expect(h3.calls).toHaveLength(3);
    h3.waits[0]!.run(); await h3.answer(1, "B");
    expect(h3.panes()).toEqual(["pane-a", "pane-b", "pane-c", "pane-a"]);
    h3.reads.shownAgain(); h3.reads.sync(abc); await h3.answer(2, "C");
    expect(h3.panes()).toEqual(["pane-a", "pane-b", "pane-c", "pane-a", "pane-b"]);

    const h4 = harness();
    h4.reads.sync([target("a")]); await h4.answer(0, "A");
    h4.reads.shownAgain(); h4.reads.sync([target("a")]); expect(h4.calls).toHaveLength(2);
    h4.reads.shownAgain(); h4.reads.shownAgain(); h4.reads.sync([target("a")]); expect(h4.calls).toHaveLength(2);
    await h4.answer(1, "A"); expect(h4.panes()).toEqual(["pane-a", "pane-a", "pane-a"]);
    await h4.answer(2, "B"); expect([h4.reads.texts().get("a"), h4.calls.length]).toEqual(["B", 3]);
  });

  it("handles herdr lifetime transitions: preserves words from absent->known, clears on lifetime change", async () => {
    const h1 = harness();
    h1.reads.sync([target("a", 1)]); await h1.answer(0, "Asked before the proof");
    h1.reads.sync([target("a", 1, "life-1")]);
    expect([h1.calls.length, h1.reads.wordsFor(target("a", 1, "life-1"))]).toEqual([2, "Asked before the proof"]);
    await h1.answer(1, "Asked after the proof");
    expect(h1.reads.wordsFor(target("a", 1, "life-1"))).toBe("Asked after the proof");

    const h2 = harness();
    h2.reads.sync([target("a", 1, "first")]); await h2.answer(0, "Old pane's question");
    expect(h2.reads.wordsFor(target("a", 1, "first"))).toBe("Old pane's question");
    h2.reads.sync([target("a", 1, "second")]);
    expect([h2.calls.length, h2.reads.wordsFor(target("a", 1, "second"))]).toEqual([2, undefined]);
    await h2.answer(1, "New pane's question");
    expect(h2.reads.wordsFor(target("a", 1, "second"))).toBe("New pane's question");
  });
});

describe("questionTargets", () => {
  const blockedPane = "w1D:p1";
  const activity: SidebarActivity = {
    seqs: () => new Map([[blockedPane, 7]]),
    status: (_m, pane) => (pane.pane_id === "w1C:p1" ? "blocked" : pane.agent_status) as AgentStatus,
  };
  const machines = (edit: (m: Machine) => Machine = (m) => m): Machine[] => structuredClone(fixture).map(edit);
  const withPanes = (m: Machine, fields: Record<string, Record<string, string>>): Machine =>
    m.snapshot === null ? m : { ...m, snapshot: { ...m.snapshot, panes: m.snapshot.panes.map((p) => ({ ...p, ...fields[p.pane_id] })) } };

  it("extracts waiting targets with seq and lifetime, skipping reported or disconnected panes", () => {
    expect(questionTargets(inboxOrder(machines(), activity), activity).map((t) => [t.machineId, t.paneId, t.seq]).sort())
      .toEqual([["local", "w1C:p1", 0], ["local", blockedPane, 7]]);

    const withLife = questionTargets(inboxOrder(machines((m) => m.snapshot ? { ...m, snapshot: { ...m.snapshot, herdr_lifetime: "life-1" } } : m), activity), activity);
    expect(withLife.length).toBeGreaterThan(0);
    expect(withLife.map((t) => t.lifetime)).toEqual(withLife.map(() => "life-1"));

    expect(questionTargets(inboxOrder(machines((m) => withPanes(m, { "w1C:p1": { agent_kind: "permission" }, [blockedPane]: { agent_message: "Approve the deploy?" } })), activity), activity)).toEqual([]);
    expect(questionTargets(inboxOrder(machines((m) => withPanes(m, { [blockedPane]: { agent_message: "  " } })), activity), activity).map((t) => t.paneId)).toContain(blockedPane);

    const disc = machines((m) => ({ ...m, state: "disconnected" }) as Machine);
    expect(inboxOrder(disc, activity).length).toBeGreaterThan(0);
    expect(questionTargets(inboxOrder(disc, activity), activity)).toEqual([]);
  });
});
