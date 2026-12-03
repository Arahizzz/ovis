import { describe, expect, it } from "bun:test";
import { MAX_PENDING_PER_OWNER, MAX_PENDING_PER_PANE, PendingInputs, PendingInputError, samePendingIdentity, type PendingIdentity } from "./pending-input.ts";
import { PendingMessageStore } from "../src/lib/pendingMessages.ts";

describe("pending target identity", () => {
  const identity: PendingIdentity = { agent: "claude", terminalId: "t1", session: null, processPid: 12, processBirth: 100_000, omoSession: null };

  it.each([
    ["processPid changed", identity, { ...identity, processPid: 13 }, undefined, false],
    ["processBirth changed", identity, { ...identity, processBirth: 110_000 }, undefined, false],
    ["session changed", { ...identity, session: "old" }, { ...identity, session: "new" }, undefined, false],
    ["omoSession changed", { ...identity, omoSession: "old" }, { ...identity, omoSession: "new" }, undefined, false],
    ["claudeSession switched", { ...identity, claudeSession: "before-clear" }, { ...identity, claudeSession: "after-clear" }, undefined, false],
    ["claudeSession same", { ...identity, claudeSession: "same" }, { ...identity, claudeSession: "same" }, undefined, true],
    ["claudeSession learned", { ...identity, claudeSession: null }, { ...identity, claudeSession: "learned" }, undefined, true],
    ["claudeSession unreadable now", { ...identity, claudeSession: "known" }, { ...identity, claudeSession: null }, undefined, true],
    ["unknown -> known", { agent: "claude", terminalId: "t1", session: null }, { ...identity, session: "native", omoSession: "omo" }, undefined, true],
    ["known -> unknown", { ...identity, session: "native", omoSession: "omo" }, { agent: "claude", terminalId: "t1", session: null }, undefined, true],
    ["identical", identity, { ...identity }, undefined, true],
    ["terminalId changed", identity, { ...identity, terminalId: "t2" }, undefined, false],
    ["agent cleared", identity, { ...identity, agent: null }, undefined, false],
    ["same PID birth unreadable", identity, { ...identity, processBirth: null }, undefined, false],
    ["PID and birth both unreadable", identity, { ...identity, processPid: null, processBirth: null }, undefined, true],
    ["birth learned", { ...identity, processBirth: null }, identity, undefined, true],
    ["macOS 1s precision", identity, { ...identity, processBirth: 101_000 }, "darwin", true],
    ["macOS >1s drift", identity, { ...identity, processBirth: 101_001 }, "darwin", false],
    ["Linux 1s drift", identity, { ...identity, processBirth: 101_000 }, "linux", false],
  ] as const)("samePendingIdentity: %s -> %s", (_name, a, b, platform, expected) => {
    expect(samePendingIdentity(a, b, platform)).toBe(expected);
  });
});

function fixture() {
  let now = 1_000, id = 0;
  const receipts: Array<{ owner: string; pane: string; messages: unknown[]; removed?: unknown[] }> = [];
  const queue = new PendingInputs<string, string>((owner, pane, messages, removed) => receipts.push({ owner, pane, messages, removed }), () => now, 100, () => `pending-${++id}`);
  const enqueue = (request: number, owner = "a", pane = "p1", text = `message ${request}`, held = false) =>
    queue.enqueue(owner, pane, request, text, "lease", { agent: "claude", terminalId: "t1", session: null }, held);
  const statuses = (...list: Array<"working" | "idle" | "done" | "blocked" | "unknown">) => { for (const s of list) queue.status("p1", s); };
  const commit = (item: ReturnType<typeof enqueue>, queued = true, joined = false, restart = false) => {
    expect(queue.claim(item, queued)).toBe(true);
    queue.committing(item, joined, restart);
    queue.settle(item);
  };
  return { queue, receipts, enqueue, statuses, commit, advance: (ms: number) => { now += ms; queue.expire(); } };
}

describe("bridge pending input", () => {
  it.each([
    ["review-only Send now holds pane (#4838)", true, "held", null],
    ["clean lenient wait releases queue (control #4838)", false, "queued", "next"],
  ] as const)("joined turn without working: %s", (_desc, uncertain, expectedState, expectedNext) => {
    const f = fixture();
    f.statuses("working");
    const sent = f.enqueue(1, "a", "p1", "steered"), next = f.enqueue(2, "a", "p1", "behind it");
    expect(f.queue.claim(sent, false)).toBe(true);
    f.queue.committing(sent, true);
    f.statuses("idle");
    if (uncertain) {
      f.queue.settle(sent, { code: "submit_changed", message: "Check the terminal" }, "preserve-turn");
      expect(sent.message.state).toBe("uncertain");
    } else f.queue.settle(sent);
    f.advance(150);
    expect([next.message.state, f.queue.next("p1")]).toEqual([expectedState, expectedNext === "next" ? next : null]);
  });

  it("holds a message with no reason only when its sender asked for the hold, and the page tells the two kinds apart by that for the copy's whole life", () => {
    let id = 0;
    const data = new Map<string, string>();
    const page = new PendingMessageStore(() => ({ getItem: (k) => data.get(k) ?? null, setItem: (k, v) => { data.set(k, v); }, removeItem: (k) => { data.delete(k); } }));
    const queue = new PendingInputs<string, string>((owner, pane, messages, removed) => page.publish(pane, messages, removed ?? [], owner), () => 1_000, 100, () => `pending-${++id}`);
    const identity: PendingIdentity = { agent: "claude", terminalId: "t1", session: null };
    const fault = { code: "agent_blocked", message: "The agent is waiting for an answer in the terminal" };
    const asked = queue.enqueue("a", "asked", 1, "hold me", "lease", identity, true);
    expect([asked.message.state, asked.message.error]).toEqual(["held", undefined]);
    const lost = queue.enqueue("a", "lost", 2, "queued, then its lease was lost", "lease", identity);
    queue.hold("a", "lost");
    const one = queue.enqueue("a", "one", 3, "queued, then held alone", "lease", identity);
    queue.holdItem(one, fault);
    const pane = queue.enqueue("a", "pane", 4, "queued, then its pane was held", "lease", identity);
    queue.holdPane("pane", fault);
    const refused = queue.enqueue("a", "refused", 5, "queued, then its send was refused", "lease", identity);
    expect(queue.claim(refused, false)).toBe(true);
    queue.settle(refused, fault);
    for (const item of [lost, one, pane, refused]) expect([item.message.text, item.message.state, typeof item.message.error?.code]).toEqual([item.message.text, "held", "string"]);
    const panes = ["asked", "lost", "one", "pane", "refused"];
    const shown = (read: (p: string) => unknown) => Object.fromEntries(panes.map((each) => [each, read(each)]));
    expect(shown((each) => page.read(each)[0]?.heldByRequest === true)).toEqual({ asked: true, lost: false, one: false, pane: false, refused: false });
    expect(queue.claim(asked, false)).toBe(true);
    queue.settle(asked, fault);
    expect(asked.message).toMatchObject({ state: "held", error: fault });
    expect(page.read("asked")[0]).toMatchObject({ state: "held", heldByRequest: true, error: fault });
    queue.close("a");
    expect(asked.message).toMatchObject({ state: "held", error: fault });
    page.suspendScope("a");
    expect(shown((each) => page.read(each)[0]?.state)).toEqual({ asked: "held", lost: "uncertain", one: "uncertain", pane: "uncertain", refused: "uncertain" });
  });

  it("stamps a try with this PC's clock as it goes out, and drops the stamp once the message waits again", () => {
    const f = fixture(), item = f.enqueue(1);
    f.advance(500);
    expect(f.queue.claim(item, false)).toBe(true);
    expect(item.message).toMatchObject({ state: "sending", sending_at: new Date(1_500).toISOString() });
    f.queue.settle(item, { code: "agent_blocked", message: "blocked" }, false, true);
    expect([item.message.state, item.message.sending_at]).toEqual(["queued", undefined]);
  });

  it.each(["submit_changed", "submit_partial", "submit_failed", "disconnected", "timeout", "unknown_failure"])(
    "retains ambiguous held-copy disposition across generations and dismissal: %s", async (code) => {
      const f = fixture(), item = f.enqueue(1);
      f.queue.hold("a");
      let deliveries = 0;
      await f.queue.resend("p1", item.message.id, "fingerprint", async () => { deliveries++; return { ok: false, code, message: "Check the terminal" }; });
      expect(item.message).toMatchObject({ state: "uncertain", error: { code } });
      expect(f.queue.claim(item, false)).toBe(false);
      f.advance(60_001);
      const send = async () => { deliveries++; return { ok: true }; };
      expect(await f.queue.resend("p1", item.message.id, "fingerprint", send, 1)).toMatchObject({ ok: false, code: "pending_uncertain" });
      expect(f.queue.discard(item, true)).toBe(false);
      expect(f.queue.list("a", "p1")).toMatchObject([{ id: item.message.id, state: "uncertain" }]);
      expect([f.queue.discard(item), f.queue.outcome("a", "p1", item.message.id), f.receipts.at(-1)?.removed]).toEqual([true, "dismissed", [{ id: item.message.id, outcome: "dismissed" }]]);
      expect(await f.queue.resend("p1", item.message.id, "fingerprint", send, 2)).toMatchObject({ ok: false, code: "pending_uncertain" });
      expect(deliveries).toBe(1);
    });

  it("keeps ambiguous dispositions on owner expiry and for saved-only resends", async () => {
    const f = fixture(), item = f.enqueue(1);
    await f.queue.resend("p1", item.message.id, "fingerprint", async () => ({ ok: false, code: "submit_changed" }));
    f.queue.close("a"); f.advance(60_001);
    expect([f.queue.list("a", "p1"), f.queue.outcome("a", "p1", item.message.id)]).toEqual([[], "dismissed"]);
    expect(await f.queue.resend("p1", item.message.id, "fingerprint", async () => ({ ok: true }), 1)).toMatchObject({ ok: false, code: "pending_uncertain" });

    const f2 = fixture();
    await f2.queue.resend("p1", "saved", "fingerprint", async () => ({ ok: false, code: "submit_changed" }));
    let deliveries = 0;
    expect(await f2.queue.resend("p1", "saved", "fingerprint", async () => { deliveries++; return { ok: true }; }, 1)).toMatchObject({ ok: false, code: "pending_uncertain" });
    expect(deliveries).toBe(0);
  });

  it("leaves a definitively refused held copy withdrawable, and refuses withdrawal after delivery or resend after withdrawal", async () => {
    const f1 = fixture(), i1 = f1.enqueue(1);
    f1.queue.hold("a");
    await f1.queue.resend("p1", i1.message.id, "fingerprint", async () => ({ ok: false, code: "agent_blocked" }));
    expect([i1.message.state, f1.queue.discard(i1), f1.queue.outcome("a", "p1", i1.message.id)]).toEqual(["held", true, "discarded"]);

    const f2 = fixture(), i2 = f2.enqueue(1);
    f2.queue.hold("a");
    let deliveries = 0;
    await f2.queue.resend("p1", i2.message.id, "fingerprint", async () => { deliveries++; return { ok: true }; });
    expect([f2.queue.discard(i2), f2.queue.outcome("a", "p1", i2.message.id), f2.receipts.at(-1)?.removed, f2.queue.claim(i2, false), deliveries])
      .toEqual([false, "sent", [{ id: i2.message.id, outcome: "sent" }], false, 1]);

    const f3 = fixture(), i3 = f3.enqueue(1);
    f3.queue.hold("a");
    expect(f3.queue.discard(i3)).toBe(true);
    deliveries = 0;
    expect(await f3.queue.resend("p1", i3.message.id, "fingerprint", async () => { deliveries++; return { ok: true }; })).toMatchObject({ ok: false, code: "pending_discarded" });
    expect([deliveries, f3.queue.outcome("a", "p1", i3.message.id), f3.queue.claim(i3, false)]).toEqual([0, "discarded", false]);
  });

  it("keeps withdrawal across retry generations and owner expiry, and lets final delivery supersede refusal", async () => {
    const f1 = fixture(), i1 = f1.enqueue(1);
    await f1.queue.resend("p1", i1.message.id, "fingerprint", async () => ({ ok: false, code: "agent_blocked" }));
    expect(f1.queue.discard(i1)).toBe(true);
    f1.queue.close("a"); f1.advance(60_001);
    let deliveries = 0;
    for (const gen of [0, 1]) expect((await f1.queue.resend("p1", i1.message.id, "fingerprint", async () => { deliveries++; return { ok: true }; }, gen)).ok).toBe(false);
    expect(deliveries).toBe(0);

    const f2 = fixture(), i2 = f2.enqueue(1);
    await f2.queue.resend("p1", i2.message.id, "fingerprint", async () => ({ ok: false, code: "agent_blocked" }));
    expect(f2.queue.claim(i2, false)).toBe(true);
    f2.queue.settle(i2);
    for (const gen of [0, 1]) expect(await f2.queue.resend("p1", i2.message.id, "fingerprint", async () => { deliveries++; return { ok: true }; }, gen)).toEqual({ ok: true });
    expect(deliveries).toBe(0);
  });

  it("bounds dispositions without evicting withdrawals inside the resend retention window", async () => {
    const f = fixture(), first = f.enqueue(1), reserved = f.enqueue(2);
    expect(f.queue.discard(first)).toBe(true);
    for (let request = 3; request <= 1024; request++) expect(f.queue.discard(f.enqueue(request))).toBe(true);
    expect(() => f.enqueue(1025)).toThrow(PendingInputError);
    expect(f.queue.discard(reserved)).toBe(true);
    const submit = async () => ({ ok: true });
    expect((await f.queue.resend("p1", first.message.id, "fingerprint", submit)).ok).toBe(false);
    f.advance(60_001);
    expect(f.enqueue(1025)).toBeDefined();
    expect((await f.queue.resend("p1", first.message.id, "fingerprint", submit)).ok).toBe(true);
  });

  it("does not withdraw while a held-copy delivery is in flight", async () => {
    const f = fixture(), item = f.enqueue(1);
    const started = Promise.withResolvers<void>(), completion = Promise.withResolvers<{ ok: boolean }>();
    const sending = f.queue.resend("p1", item.message.id, "fingerprint", () => { started.resolve(); return completion.promise; });
    try { await started.promise; expect(f.queue.discard(item)).toBe(false); } finally { completion.resolve({ ok: true }); }
    expect([await sending, f.queue.discard(item), f.queue.outcome("a", "p1", item.message.id)]).toEqual([{ ok: true }, false, "sent"]);
  });

  it("regression: shares one resend outcome across stale cross-tab reads", async () => {
    const f = fixture();
    const completion = Promise.withResolvers<{ ok: boolean }>();
    const submitted: string[] = [];
    const submit = () => { submitted.push("copy-id"); return completion.promise; };
    let saved = JSON.stringify({ messages: [{ id: "copy-id", request_id: 1, text: "text", state: "held", created_at: "2026-10-14T00:00:00Z" }] });
    const snapshot = saved;
    const port = { getItem: () => snapshot, setItem: (_key: string, raw: string) => { saved = raw; }, removeItem: () => {} };
    const a = new PendingMessageStore(() => port), b = new PendingMessageStore(() => port);
    const firstCopy = a.read("p")[0]!, secondCopy = b.read("p")[0]!;
    a.begin("p", firstCopy.id); b.begin("p", secondCopy.id);
    expect([a.unconfirm("p", firstCopy.id), b.unconfirm("p", secondCopy.id)]).toEqual([true, true]);
    const first = f.queue.resend("p", firstCopy.id, firstCopy.text, submit);
    const second = f.queue.resend("p", secondCopy.id, secondCopy.text, submit);
    await Promise.resolve();
    completion.resolve({ ok: true });
    expect([await Promise.all([first, second]), submitted]).toEqual([[{ ok: true }, { ok: true }], ["copy-id"]]);
  });

  it("control: resend retains refused outcomes, rejects fingerprint mismatch, keeps in-flight past lifetime, and retains sent disposition", async () => {
    const f1 = fixture();
    expect(await f1.queue.resend("p", "id", "one", async () => ({ ok: false, code: "agent_blocked" }))).toEqual({ ok: false, code: "agent_blocked" });
    expect(await f1.queue.resend("p", "id", "one", async () => ({ ok: true }))).toEqual({ ok: false, code: "agent_blocked" });
    expect(() => f1.queue.resend("p", "id", "two", async () => ({ ok: true }))).toThrow("another message");
    expect(await f1.queue.resend("p", "id", "one", async () => ({ ok: true }), 1)).toEqual({ ok: true });

    const f2 = fixture(), done = Promise.withResolvers<{ ok: boolean }>();
    const first = f2.queue.resend("p", "id", "text", () => done.promise);
    await Promise.resolve();
    f2.advance(60_001);
    expect(f2.queue.resend("p", "id", "text", async () => ({ ok: false }))).toBe(first);
    done.resolve({ ok: true });
    await first;
    f2.advance(60_001);
    expect(await f2.queue.resend("p", "id", "text", async () => ({ ok: false }))).toEqual({ ok: false });

    const f3 = fixture(), item = f3.enqueue(1);
    await f3.queue.resend("p1", item.message.id, "fingerprint", async () => ({ ok: true }));
    f3.advance(60_001);
    expect([f3.queue.list("a", "p1"), f3.queue.outcome("a", "p1", item.message.id)]).toEqual([[], "sent"]);
    expect(await f3.queue.resend("p1", item.message.id, "fingerprint", async () => ({ ok: false }))).toEqual({ ok: true });
  });

  it("deduplicates requests, enforces owner/pane privacy, bounds queue, and manages claims/holds/discards", () => {
    const f = fixture(), first = f.enqueue(1);
    expect(f.enqueue(1)).toBe(first);
    expect(() => f.enqueue(1, "a", "p1", "different")).toThrow("another message");
    expect([f.queue.list("a", "p1").length, f.queue.list("a", "p1")[0]?.request_id]).toEqual([1, 1]);
    expect([f.queue.get("b", "p1", first.message.id), f.queue.get("a", "p2", first.message.id), f.queue.list("b", "p1"), f.receipts[0]?.owner]).toEqual([undefined, undefined, [], "a"]);

    const f2 = fixture();
    for (let i = 0; i < MAX_PENDING_PER_OWNER; i++) f2.enqueue(i);
    expect(() => f2.enqueue(MAX_PENDING_PER_OWNER)).toThrow("full");
    expect(f2.queue.list("a", "p1")).toHaveLength(MAX_PENDING_PER_OWNER);

    const f3 = fixture(), item = f3.enqueue(1);
    f3.statuses("idle");
    expect([f3.queue.claim(item, true), f3.queue.claim(item, false)]).toEqual([true, false]);
    f3.queue.committing(item); f3.queue.settle(item);
    expect([f3.queue.claim(item, false), f3.queue.outcome("a", "p1", item.message.id), f3.queue.outcome("b", "p1", item.message.id)]).toEqual([false, "sent", undefined]);

    const f4 = fixture(), held = f4.enqueue(1, "a", "p1", "later", true), queued = f4.enqueue(2);
    f4.statuses("idle");
    expect([held.message.state, f4.queue.next("p1"), f4.queue.claim(held, true), f4.queue.claim(held, false)]).toEqual(["held", queued, false, true]);

    const f5 = fixture(), d = f5.enqueue(1);
    expect([f5.queue.discard(d), f5.queue.discard(d), f5.queue.outcome("a", "p1", d.message.id), f5.receipts.at(-1)?.removed])
      .toEqual([true, false, "discarded", [{ id: d.message.id, outcome: "discarded" }]]);

    const f6 = fixture(); f6.enqueue(1);
    f6.statuses("blocked"); expect(f6.queue.next("p1")).toBeNull();
    f6.statuses("unknown"); expect(f6.queue.next("p1")).toBeNull();
  });

  it("does not flush a second message from a lagging ready snapshot, and waits after explicit steer", () => {
    const f1 = fixture(), a1 = f1.enqueue(1), a2 = f1.enqueue(2);
    f1.statuses("done"); f1.commit(a1);
    f1.statuses("done", "idle"); expect(f1.queue.next("p1")).toBeNull();
    f1.statuses("working", "done"); expect(f1.queue.next("p1")).toBe(a2);

    const f2 = fixture(), b1 = f2.enqueue(1), b2 = f2.enqueue(2);
    f2.statuses("working"); f2.commit(b1, false, true);
    expect(f2.queue.next("p1")).toBeNull();
    f2.statuses("done"); expect(f2.queue.next("p1")).toBeNull();
    f2.statuses("working", "done"); expect(f2.queue.next("p1")).toBe(b2);
  });

  it.each([true, false])("keeps the interruption's ready state from draining the queue (settled=%s)", (settleBeforeIdle) => {
    const f = fixture(), first = f.enqueue(1), second = f.enqueue(2);
    f.statuses("working"); f.queue.claim(first, false); f.queue.committing(first, true, true);
    if (settleBeforeIdle) f.queue.settle(first);
    f.statuses("idle");
    if (!settleBeforeIdle) f.queue.settle(first);
    expect(f.queue.next("p1")).toBeNull();
    f.statuses("done"); expect(f.queue.next("p1")).toBeNull();
    f.statuses("working"); expect(f.queue.next("p1")).toBeNull();
    f.statuses("done"); expect(f.queue.next("p1")).toBe(second);
  });

  it.each([
    ["never exposes ready", ["working", "working"], false],
    ["replacement never starts after idle", ["idle"], true],
  ] as const)("holds remaining input when an interruption %s", (_desc, after, checkCode) => {
    const f = fixture(), first = f.enqueue(1), second = f.enqueue(2);
    f.statuses("working"); f.commit(first, false, true, true);
    f.statuses(...after); f.advance(101);
    expect(second.message.state).toBe("held");
    if (checkCode) expect(second.message.error?.code).toBe("pending_turn_unconfirmed");
    else { f.statuses("done"); expect(f.queue.next("p1")).toBeNull(); }
  });

  it("retains a restarted turn's completion observed before the send settles", () => {
    const f = fixture(), first = f.enqueue(1), second = f.enqueue(2);
    f.statuses("working"); f.queue.claim(first, false); f.queue.committing(first, true, true);
    f.statuses("idle", "working", "done");
    expect(f.queue.next("p1")).toBeNull();
    f.queue.settle(first);
    expect(f.queue.next("p1")).toBe(second);
  });

  it.each([
    ["no new turn confirmed", [], 101, "held", undefined, true],
    ["confirmed long-running turn", ["working"], 1_000, "queued", undefined, false],
    ["unknown until start deadline (#4144)", ["working", "unknown"], 101, "held", "pending_turn_unconfirmed", false],
    ["working again after unknown (control #4144)", ["working", "unknown", "working"], 1_000, "queued", undefined, false],
  ] as const)("start deadline behavior: %s", (_desc, after, ms, expectedState, errorCode, claimHeld) => {
    const f = fixture(), first = f.enqueue(1), second = f.enqueue(2);
    f.statuses("idle"); f.commit(first);
    f.statuses(...after); f.advance(ms);
    expect(second.message.state).toBe(expectedState);
    if (errorCode) expect(second.message.error?.code).toBe(errorCode);
    if (expectedState === "queued") {
      expect(f.queue.next("p1")).toBeNull();
      f.statuses("done"); expect(f.queue.next("p1")).toBe(second);
    } else if (claimHeld) {
      f.statuses("working", "idle");
      expect([f.queue.next("p1"), f.queue.claim(second, false)]).toEqual([null, true]);
    }
  });

  it("holds before dispatch on lease loss and marks loss during input uncertain", () => {
    const f1 = fixture(), item = f1.enqueue(1);
    f1.queue.hold("a", "p1");
    expect(item.message.state).toBe("held");
    f1.statuses("working", "idle"); expect(f1.queue.next("p1")).toBeNull();

    const f2 = fixture(), first = f2.enqueue(1), second = f2.enqueue(2);
    f2.statuses("working"); f2.queue.claim(first, false); f2.queue.close("a");
    expect([first.message.state, second.message.state]).toEqual(["uncertain", "held"]);
    f2.queue.settle(first, { code: "submit_changed", message: "check terminal" }, true);
    f2.statuses("done");
    expect([f2.queue.next("p1"), f2.queue.claim(first, false)]).toEqual([null, false]);
  });

  it.each(["after", "during", "timeout"] as const)("handles a refused explicit send behind an unconfirmed turn (%s)", (mode) => {
    const f = fixture(), first = f.enqueue(1), second = f.enqueue(2), third = f.enqueue(3);
    f.statuses("idle"); f.commit(first);
    expect(f.queue.claim(second, false)).toBe(true);
    if (mode === "during") {
      f.statuses("working", "done");
      expect(f.queue.next("p1")).toBeNull();
      f.queue.settle(second, { code: "agent_blocked", message: "menu" });
      expect(f.queue.next("p1")).toBe(third);
    } else {
      f.queue.settle(second, { code: "pending_lease_lost", message: "lost" });
      if (mode === "after") {
        expect([second.message.state, f.queue.next("p1")]).toEqual(["held", null]);
        f.statuses("working", "done");
        expect(f.queue.next("p1")).toBe(third);
      } else {
        f.advance(100);
        expect([third.message.state, third.message.error?.code]).toEqual(["held", "pending_turn_unconfirmed"]);
      }
    }
  });

  it("respects observe marks, waiting(), forget(), and ignores pre-key cycles", () => {
    const f1 = fixture();
    f1.statuses("working");
    const mark = f1.queue.mark("p1");
    f1.statuses("done");
    f1.queue.observe("p1", "working", mark);
    const first1 = f1.enqueue(1);
    expect(f1.queue.next("p1")).toBe(first1);

    const f2 = fixture(), item = f2.enqueue(1);
    f2.queue.observe("p1", "idle", f2.queue.mark("p1"));
    expect(f2.queue.next("p1")).toBe(item);
    f2.queue.observe("p1", "working", f2.queue.mark("p1"));
    expect(f2.queue.next("p1")).toBeNull();
    expect([f2.queue.waiting("p1"), f2.queue.waiting("p2")]).toEqual([true, false]);
    f2.queue.hold("a");
    expect(f2.queue.waiting("p1")).toBe(false);

    const f3 = fixture(), first = f3.enqueue(1);
    f3.statuses("idle"); f3.commit(first); f3.statuses("working");
    f3.queue.forget("p1");
    const second = f3.enqueue(2);
    expect(f3.queue.next("p1")).toBeNull();
    f3.statuses("idle"); expect(f3.queue.next("p1")).toBe(second);

    const f4 = fixture(), a = f4.enqueue(1), b = f4.enqueue(2);
    f4.statuses("idle"); f4.queue.claim(a, true);
    f4.statuses("working", "done");
    f4.queue.committing(a); f4.queue.settle(a);
    expect(f4.queue.next("p1")).toBeNull();
    f4.statuses("working", "done"); expect(f4.queue.next("p1")).toBe(b);
  });
});

describe("a turn whose end the agent itself tells", () => {
  const taken = () => {
    const f = fixture(), first = f.enqueue(1), second = f.enqueue(2);
    f.statuses("idle"); f.queue.claim(first, true); f.queue.committing(first);
    const wait = f.queue.awaitTurn("p1"); f.queue.settle(first);
    return { ...f, second, wait };
  };
  const running = () => {
    const f = fixture(); f.statuses("idle");
    const wait = f.queue.awaitTurn("p1");
    return { ...f, second: f.enqueue(2), wait };
  };

  it("gives out the next message when that end is told, ending the Enter's wait regardless of statuses", () => {
    const f1 = taken();
    f1.statuses("working", "idle"); f1.advance(1_000);
    expect([f1.queue.next("p1"), f1.second.message.state]).toEqual([null, "queued"]);
    f1.queue.turnOver("p1", f1.wait, true);
    expect(f1.queue.next("p1")).toBe(f1.second);

    const f2 = taken();
    f2.queue.turnOver("p1", f2.wait, true);
    expect(f2.queue.next("p1")).toBe(f2.second);
    f2.advance(1_000);
    expect(f2.second.message.state).toBe("queued");
  });

  it.each([taken, running].flatMap((begun) => [
    { begun, seen: "its start and end", statuses: ["working", "idle"] as const, after: "queued" as const, offered: true },
    { begun, seen: "its start", statuses: ["working"] as const, after: "queued" as const, offered: false },
    { begun, seen: "nothing", statuses: [] as const, after: "held" as const, offered: false },
  ]))("goes by the statuses again once the end can no longer be told: $begun.name, $seen seen", ({ begun, statuses, after, offered }) => {
    const f = begun();
    f.statuses(...statuses);
    f.advance(1_000);
    f.queue.turnOver("p1", f.wait, false);
    expect(f.queue.next("p1") === f.second).toBe(offered);
    f.advance(99); expect(f.second.message.state).toBe("queued");
    f.advance(1); expect(f.second.message.state).toBe(after);
  });

  it("handles waiting(), prior working reading, replaced waits, later Enter, Send now timeout, multi-owner hold, and forget", () => {
    const f1 = fixture(), x = f1.enqueue(1);
    f1.statuses("idle"); f1.queue.claim(x, true); f1.queue.committing(x);
    const w1 = f1.queue.awaitTurn("p1"); f1.queue.settle(x);
    f1.statuses("working", "idle");
    expect(f1.queue.waiting("p1")).toBe(true);
    f1.queue.turnOver("p1", w1, true);
    expect(f1.queue.waiting("p1")).toBe(false);

    const f2 = fixture(); f2.statuses("working");
    const w2 = f2.queue.awaitTurn("p1"), s2 = f2.enqueue(2);
    f2.queue.turnOver("p1", w2, false); f2.statuses("idle");
    expect(f2.queue.next("p1")).toBe(s2);
    f2.advance(1_000); expect(s2.message.state).toBe("queued");

    const f3 = running(), later = f3.queue.awaitTurn("p1");
    f3.queue.turnOver("p1", f3.wait, true); expect(f3.queue.next("p1")).toBeNull();
    f3.queue.turnOver("p1", later, true); expect(f3.queue.next("p1")).toBe(f3.second);

    const f4 = taken(); f4.statuses("working"); f4.commit(f4.second, false, true);
    const t4 = f4.enqueue(3);
    f4.queue.turnOver("p1", f4.wait, true); f4.advance(100);
    expect(f4.queue.next("p1")).toBeNull();
    f4.statuses("idle"); expect(f4.queue.next("p1")).toBe(t4);

    const f5 = running(); f5.commit(f5.second, false); f5.advance(1_000);
    const t5 = f5.enqueue(3);
    f5.queue.turnOver("p1", f5.wait, true);
    expect(f5.queue.next("p1")).toBeNull();
    f5.advance(0); expect(t5.message.state).toBe("held");

    const f6 = taken(), other = f6.enqueue(3, "b");
    f6.queue.hold("a"); expect(f6.queue.next("p1")).toBeNull();
    f6.queue.turnOver("p1", f6.wait, true);
    expect([f6.second.message.state, f6.queue.next("p1")]).toEqual(["held", other]);

    const f7 = taken();
    f7.queue.forget("p1"); f7.statuses("idle");
    expect(f7.queue.next("p1")).toBe(f7.second);
  });
});

describe("an owner counted per pane", () => {
  it("holds one message per pane and allows explicit holdItem with reason", () => {
    const store = new PendingInputs<string, null>(() => {}, Date.now, undefined, undefined, (owner) => owner === "bridge");
    const identity: PendingIdentity = { agent: "claude", terminalId: "t", session: null };
    for (let pane = 0; pane < MAX_PENDING_PER_OWNER + 8; pane++) store.enqueue("bridge", `p${pane}`, -1 - pane, "first", null, identity);
    expect(MAX_PENDING_PER_PANE).toBe(1);
    expect(() => store.enqueue("bridge", "p0", -999, "second", null, identity)).toThrow(PendingInputError);
    for (let id = 1; id <= MAX_PENDING_PER_OWNER; id++) store.enqueue("connection", `q${id}`, id, "mine", null, identity);
    expect(() => store.enqueue("connection", "q-more", 999, "mine", null, identity)).toThrow(PendingInputError);

    const perPane = new PendingInputs<string, null>(() => {}, Date.now, undefined, undefined, () => true);
    const item = perPane.enqueue("bridge", "p", -1, "first", null, identity);
    perPane.status("p", "idle");
    expect(perPane.next("p")).toBe(item);
    perPane.holdItem(item, { code: "first_message_unattended", message: "gone" });
    expect(perPane.list("bridge", "p")).toEqual([expect.objectContaining({ state: "held", error: { code: "first_message_unattended", message: "gone" } })]);
    expect(perPane.next("p")).toBeNull();
  });
});

describe("agent-only pending messages", () => {
  it("says which held message was accepted for an agent alone, on its own pane only", () => {
    let id = 0;
    const store = new PendingInputs<string, string>(() => {}, () => 0, 100, () => `pending-${++id}`);
    const identity = { agent: "claude", terminalId: "t1", session: null };
    const only = store.enqueue("a", "p", 1, "> quote\ncomment", "lease", identity, true, true);
    const plain = store.enqueue("a", "p", 2, "plain", "lease", identity, true);
    expect([only.message.agent_only, store.agentOnly("p", only.message.id), store.agentOnly("other", only.message.id), store.agentOnly("p", plain.message.id), plain.message.agent_only])
      .toEqual([true, true, false, false, undefined]);
  });
});

describe("a pane moved to a new ID (#1503)", () => {
  const moved = { code: "pane_moved", message: "moved" };

  it("carries its messages to the new ID held for an explicit send, and tells each owner both IDs", () => {
    const f = fixture(), queued = f.enqueue(1), other = f.enqueue(2, "b"), elsewhere = f.enqueue(3, "a", "p9");
    f.statuses("idle");
    f.receipts.length = 0;
    f.queue.move("p1", "p2", moved);
    expect(f.queue.list("a", "p1")).toEqual([]);
    expect(f.queue.list("a", "p2")).toMatchObject([{ id: queued.message.id, state: "held", error: { code: "pane_moved" } }]);
    expect(f.queue.list("b", "p2")).toMatchObject([{ id: other.message.id, state: "held" }]);
    expect(f.queue.list("a", "p9")).toMatchObject([{ id: elsewhere.message.id, state: "queued" }]);
    f.queue.status("p2", "idle");
    expect([f.queue.next("p2"), f.receipts.filter((r) => r.owner === "a" && r.pane === "p1").at(-1)?.messages, f.receipts.filter((r) => r.owner === "a" && r.pane === "p2").at(-1)?.messages.length])
      .toEqual([null, [], 1]);
    expect(f.queue.claim(queued, false)).toBe(true);
    f.queue.settle(queued);
    expect(f.queue.outcome("a", "p2", queued.message.id)).toBe("sent");
  });

  it("keeps in-flight uncertain, keeps withdrawals, and never retries auto-send after move", async () => {
    const f1 = fixture(), i1 = f1.enqueue(1);
    expect(f1.queue.claim(i1, false)).toBe(true);
    f1.queue.move("p1", "p2", moved);
    expect(f1.queue.list("a", "p2")).toMatchObject([{ id: i1.message.id, state: "uncertain" }]);
    expect(f1.queue.waiting("p1")).toBe(false);
    expect(await f1.queue.resend("p2", i1.message.id, "fingerprint", async () => ({ ok: true }))).toMatchObject({ ok: false, code: "pending_uncertain" });

    const f2 = fixture(), i2 = f2.enqueue(1);
    f2.queue.hold("a"); expect(f2.queue.discard(i2)).toBe(true);
    f2.queue.move("p1", "p2", moved);
    expect(f2.queue.outcome("a", "p2", i2.message.id)).toBe("discarded");
    expect(await f2.queue.resend("p2", i2.message.id, "fingerprint", async () => ({ ok: true }))).toMatchObject({ ok: false, code: "pending_discarded" });

    const f3 = fixture(), i3 = f3.enqueue(1);
    f3.statuses("idle"); expect(f3.queue.claim(i3, true)).toBe(true);
    f3.queue.move("p1", "p2", moved);
    f3.queue.settle(i3, { code: "input_not_ready", message: "not ready" }, false, true);
    f3.queue.status("p2", "idle");
    expect(f3.queue.next("p2")).toBeNull();
    expect(f3.queue.list("a", "p2")).toMatchObject([{ id: i3.message.id, state: "held" }]);
  });

  it.each([["delivered", { ok: true }, "sent"], ["ambiguous", { ok: false, code: "submit_changed", message: "Check the terminal" }, "uncertain"]] as const)(
    "settles a held copy's send that ends after the move under the new ID: %s", async (_name, reply, expected) => {
      const f = fixture(), item = f.enqueue(1);
      f.queue.hold("a");
      const answer = Promise.withResolvers<{ ok: boolean; code?: string; message?: string }>();
      const sent = f.queue.resend("p1", item.message.id, "fingerprint", () => answer.promise);
      f.queue.move("p1", "p2", moved);
      answer.resolve(reply);
      await sent;
      if (expected === "sent") expect(f.queue.outcome("a", "p2", item.message.id)).toBe("sent");
      else {
        expect(f.queue.list("a", "p2")).toMatchObject([{ id: item.message.id, state: "uncertain" }]);
        expect(f.queue.discard(item, true)).toBe(false);
      }
    });
});

describe("what a pane's messages wait for besides their turn", () => {
  const identity: PendingIdentity = { agent: "omp", terminalId: "t1", session: null };
  const store = () => {
    const told: Array<{ owner: string; states: string[] }> = [];
    let id = 0;
    const queue = new PendingInputs<string, string>((owner, _pane, messages) => told.push({ owner, states: messages.map((m) => `${m.state}${m.waiting ? ` ${m.waiting}` : ""}`) }), () => 1_000, 100, () => `pending-${++id}`);
    queue.status("p", "idle");
    return { queue, told };
  };

  it("is said on its queued rows to each owner of one, and no longer once it is over", () => {
    const { queue, told } = store();
    queue.enqueue("a", "p", 1, "one", "lease", identity);
    queue.enqueue("b", "p", 2, "two", "lease", identity, true);
    queue.enqueue("c", "q", 3, "elsewhere", "lease", identity);
    told.length = 0;
    queue.waitingFor("p", "omp_starting");
    expect([told, queue.list("b", "p").map((m) => m.waiting), queue.list("c", "q").map((m) => m.waiting)]).toEqual([[{ owner: "a", states: ["queued omp_starting"] }], [undefined], [undefined]]);
    queue.waitingFor("p", "omp_starting");
    expect(told).toHaveLength(1);
    queue.enqueue("a", "p", 4, "three", "lease", identity);
    expect(queue.list("a", "p").map((m) => m.waiting)).toEqual(["omp_starting", "omp_starting"]);
    told.length = 0;
    queue.waitingFor("p", undefined);
    expect(told).toEqual([{ owner: "a", states: ["queued", "queued"] }]);
    queue.waitingFor("p", "omp_starting");
    queue.forget("p");
    expect(queue.list("a", "p").map((m) => m.waiting)).toEqual([undefined, undefined]);
  });

  it("holds the pane's queued messages for their senders, and leaves one on its way to its send's own end", () => {
    const { queue, told } = store();
    const sending = queue.enqueue("a", "p", 1, "one", "lease", identity);
    queue.enqueue("a", "p", 2, "two", "lease", identity);
    queue.enqueue("b", "p", 3, "three", "lease", identity);
    expect(queue.claim(sending, true)).toBe(true);
    queue.sendingWaitsFor(sending, "omp_starting");
    told.length = 0;
    queue.holdQueued("p", { code: "typed_while_waiting", message: "typed" });
    expect(told).toEqual([{ owner: "a", states: ["sending omp_starting", "held"] }, { owner: "b", states: ["held"] }]);
    expect(queue.list("b", "p")[0]).toMatchObject({ state: "held", error: { code: "typed_while_waiting" } });
    told.length = 0;
    queue.sendingWaitsFor(sending, undefined);
    expect(told).toEqual([{ owner: "a", states: ["sending", "held"] }]);
  });
});
