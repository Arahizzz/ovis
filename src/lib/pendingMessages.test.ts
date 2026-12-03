import { describe, expect, it, spyOn } from "bun:test";
import type { PendingMessage } from "../../shared/protocol.ts";
import { PendingMessageStore, frameRemovals, MAX_DISMISSED_PENDING_IDS } from "./pendingMessages.ts";
import { memoryStorage } from "./test-helpers.ts";

const withClock = <T>(wall: () => number, fn: () => T, steady: () => number = wall): T => {
  const date = spyOn(Date, "now").mockImplementation(wall), run = spyOn(performance, "now").mockImplementation(steady);
  try { return fn(); } finally { date.mockRestore(); run.mockRestore(); }
};
const heldFrame = (left: Record<string, unknown>, sentAt = Date.now()) => ({
  held: Object.keys(left), held_ms: left, server_time: sentAt,
  held_until: Object.fromEntries(Object.entries(left).map(([id, ms]) => [id, typeof ms === "number" ? sentAt + ms : ms])),
});
const HELD_REASON = { code: "pending_lease_lost", message: "The pane connection changed; send this message explicitly after reviewing it" };
const message = (id: string, state: PendingMessage["state"] = "queued", text = "check the tests"): PendingMessage =>
  ({ id, request_id: 1, text, state, created_at: "2026-10-06T00:00:00Z", ...(state === "held" ? { error: HELD_REASON } : {}) });
const requested = (id: string, text = "check the tests"): PendingMessage =>
  ({ id, request_id: 1, text, state: "held", created_at: "2026-10-06T00:00:00Z" });
const resumedHeld = (id: string, ms = 60_000) => ({ id, outcome: "held" as const, resumed: true as const, until: Date.now() + ms });

const env = () => {
  const port = memoryStorage();
  const reload = () => new PendingMessageStore(() => port);
  const put = (pane: string, value: unknown) => port.setItem(`ovis:pending:${pane}`, JSON.stringify(value));
  const raw = (pane = "p") => JSON.parse(port.getItem(`ovis:pending:${pane}`)!);
  return { port, store: reload(), reload, put, raw };
};
const ids = (s: PendingMessageStore, pane = "p") => s.read(pane).map((r) => r.id);
const states = (s: PendingMessageStore, pane = "p") => s.read(pane).map(({ id, state }) => [id, state]);
const owned = (s: PendingMessageStore, pane = "p") => s.read(pane).map(({ id, state, serverOwned }) => [id, state, serverOwned]);

describe("pending message ownership", () => {
  it("keeps a hold its sender asked for held, with Send now, through a lost connection, a reload, a restarted bridge and a refused send; it takes no receipt's end", () => {
    let now = Date.parse("2026-11-10T00:00:00Z");
    withClock(() => now, () => {
      const { store: page, reload } = env();
      const shown = (s: PendingMessageStore) => s.read("p").map(({ id, state, serverOwned, heldByRequest, heldUntil }) => [id, state, serverOwned, heldByRequest ?? false, heldUntil ?? null]);
      page.publish("p", [requested("asked")], [], "first");
      expect(shown(page)).toEqual([["asked", "held", true, true, null]]);
      page.suspendScope("first");
      expect([shown(page), shown(reload())]).toEqual([[["asked", "held", false, true, null]], [["asked", "held", false, true, null]]]);
      page.publish("p", [], [], "second");
      expect(shown(page)).toEqual([["asked", "held", false, true, null]]);
      page.publish("p", [], frameRemovals(heldFrame({ asked: 60_000 }, now)), "second");
      expect(shown(page)).toEqual([["asked", "held", false, true, null]]);
      now += 10 * 60 * 1000 + 1;
      expect([shown(page), shown(reload())]).toEqual([[["asked", "held", false, true, null]], [["asked", "held", false, true, null]]]);
      page.accept("p", requested("asked"), null);
      expect(shown(page)).toEqual([["asked", "held", false, true, null]]);
      expect([page.begin("p", "asked"), page.unconfirm("p", "asked")]).toEqual([true, true]);
      expect(reload().read("p")[0]).toMatchObject({ state: "uncertain", resendInFlight: true });
      page.fail("p", "asked", { code: "agent_blocked", message: "The agent is waiting for an answer in the terminal" }, false, 0);
      page.end("p", "asked");
      expect(page.read("p")[0]).toMatchObject({ state: "held", heldByRequest: true, error: { code: "agent_blocked" } });
      expect(reload().read("p")[0]).toMatchObject({ state: "held", heldByRequest: true, error: { code: "agent_blocked" } });
      const live = env().store;
      live.publish("p", [requested("asked")], [], "first");
      live.publish("p", [{ ...requested("asked"), error: HELD_REASON }], [], "first");
      live.suspendScope("first");
      expect(shown(live)).toEqual([["asked", "held", false, true, null]]);
    });
  });

  it("never offers a hold its sender asked for again once its send may have typed it, or once it was discarded", () => {
    const { port, store: page, reload } = env();
    page.publish("p", [requested("going"), requested("gone")], [], "first");
    page.suspendScope("first");
    expect([page.begin("p", "going"), page.unconfirm("p", "going")]).toEqual([true, true]);
    page.fail("p", "going", { code: "disconnected", message: "The connection closed before the send was confirmed" }, true, 0);
    page.end("p", "going");
    expect(page.read("p").find((r) => r.id === "going")).toMatchObject({ state: "uncertain", resendInFlight: true });
    expect(reload().read("p").find((r) => r.id === "going")?.state).toBe("uncertain");
    page.publish("p", [], [resumedHeld("going")], "second");
    expect(page.read("p").find((r) => r.id === "going")?.state).toBe("uncertain");
    const stale = port.getItem("ovis:pending:p")!;
    page.removeCopy("p", "gone");
    expect(ids(page)).toEqual(["going"]);
    port.setItem("ovis:pending:p", stale);
    page.refresh("p");
    expect(page.read("p").find((r) => r.id === "gone")?.state).toBe("uncertain");
  });

  it("ends a receipt's proof with the connection that brought it, not with another PC's", () => {
    const { store: page, reload, put } = env();
    const rowStates = (owner: string) => page.read(owner).map((r) => r.state);
    page.accept("pc-a:pane", message("a"), "A");
    page.accept("pc-b:pane", message("b"), "B-old");
    page.suspendScope("B-old");
    for (const [owner, id] of [["pc-b:pane", "b"], ["pc-b:later", "later"], ["pc-b:gone", "gone"]] as const) {
      page.publish(owner, [], frameRemovals(heldFrame({ [id]: 60_000 })), "B-new");
    }
    expect(page.read("pc-b:pane")[0]).toMatchObject({ state: "held", heldBy: "B-new" });
    page.suspendScope("A");
    expect([rowStates("pc-a:pane"), rowStates("pc-b:pane")]).toEqual([["uncertain"], ["held"]]);
    put("pc-b:later", { messages: [message("later")] });
    page.refresh("pc-b:later");
    expect(rowStates("pc-b:later")).toEqual(["held"]);
    expect(reload().read("pc-b:pane").map((r) => r.state)).toEqual(["uncertain"]);
    page.suspendScope("B-new");
    expect([rowStates("pc-b:pane"), rowStates("pc-b:later")]).toEqual([["uncertain"], ["uncertain"]]);
    put("pc-b:gone", { messages: [message("gone")] });
    page.refresh("pc-b:gone");
    expect(rowStates("pc-b:gone")).toEqual(["uncertain"]);
  });

  it("keeps a requested hold's mark when a tab on an older bundle saves the list without it", () => {
    const { store: page, reload, put } = env();
    const refused = { code: "agent_blocked", message: "The agent is waiting for an answer in the terminal" };
    const marks = (s: PendingMessageStore) => s.read("p").map(({ id, state, heldByRequest }) => [id, state, heldByRequest ?? false]);
    page.publish("p", [requested("asked"), requested("going"), requested("other")], [], "first");
    page.suspendScope("first");
    put("p", { version: 1, messages: [
      { ...requested("asked"), error: refused, resendGeneration: 1 },
      { ...requested("going"), state: "uncertain", resendInFlight: true },
      { ...requested("other", "another text"), error: refused },
    ] });
    page.refresh("p");
    const expected = [["asked", "held", true], ["going", "uncertain", true], ["other", "uncertain", false]];
    expect([marks(page), page.read("p")[0]?.error, marks(reload())]).toEqual([expected, refused, expected]);
    page.removeCopy("p", "asked");
    put("p", { version: 1, messages: [{ ...requested("asked"), error: refused }] });
    page.refresh("p");
    expect(states(page)).toEqual([["asked", "uncertain"]]);
  });

  it("tells the two kinds of held copy apart by the bridge's reason: only the one its sender asked for is held on its saved copy's word", () => {
    const { store: page, reload } = env();
    page.publish("p", [message("queued"), message("faulted", "held"), requested("asked")], [], "first");
    expect(page.read("p").map(({ id, state, heldByRequest }) => [id, state, heldByRequest ?? false])).toEqual([["queued", "queued", false], ["faulted", "held", false], ["asked", "held", true]]);
    page.suspendScope("first");
    const dropped = [["queued", "uncertain"], ["faulted", "uncertain"], ["asked", "held"]];
    expect([states(page), states(reload())]).toEqual([dropped, dropped]);
    page.publish("p", [], frameRemovals(heldFrame({ queued: 60_000, faulted: 60_000, asked: 60_000 })), "second");
    expect(page.read("p").map(({ id, state, heldUntil }) => [id, state, heldUntil !== undefined])).toEqual([["queued", "held", true], ["faulted", "held", true], ["asked", "held", false]]);
    expect(states(reload())).toEqual(dropped);
    page.suspendScope("second");
    expect(states(page)).toEqual(dropped);
    const old = env();
    old.put("p", { version: 1, messages: [requested("asked"), message("faulted", "held"), message("queued")] });
    expect(old.reload().read("p").map(({ id, state, heldByRequest }) => [id, state, heldByRequest ?? false]))
      .toEqual([["asked", "held", true], ["faulted", "uncertain", false], ["queued", "uncertain", false]]);
  });

  it("dismisses only the exact uncertain display ID, keeps its saved copy hidden after a reload, and shows it again to a connection that holds it", () => {
    const { store, reload, raw } = env();
    const first = message("command", "uncertain", "/thinking high"), second = message("question", "uncertain", "How do I play piano?"), dup = message("another-question", "uncertain", second.text);
    store.publish("p", [first, second, dup], [], "scope");
    expect([store.dismissCopy("p", first.id), store.dismissCopy("p", second.id)]).toEqual([true, true]);
    expect([ids(store), raw().dismissed]).toEqual([["another-question"], ["command", "question"]]);
    expect([first.state, second.state, store.begin("p", first.id)]).toEqual(["uncertain", "uncertain", false]);
    const reloaded = reload();
    expect(ids(reloaded)).toEqual(["another-question"]);
    reloaded.accept("p", first, null);
    expect(ids(reloaded)).toEqual(["another-question"]);
    reloaded.publish("p", [first, { ...second, state: "held" }, dup], [], "new");
    expect(owned(reloaded)).toEqual([["another-question", "uncertain", true], ["command", "uncertain", true], ["question", "held", true]]);
    reloaded.publish("other", [second], [], "other-scope");
    expect(reloaded.read("other")[0]!.id).toBe(second.id);
  });

  it("merges another tab's exact display tombstones without hiding other IDs, arming delivery or taking a live row from its tab", () => {
    const { store: a, reload, raw } = env(), b = reload();
    a.publish("p", [message("a", "uncertain", "same"), message("b", "uncertain", "same")], [], "scope");
    b.read("p");
    expect(b.dismissCopy("p", "a")).toBe(true);
    a.refresh("p");
    expect(a.read("p").map(({ id, serverOwned }) => [id, serverOwned])).toEqual([["b", true], ["a", true]]);
    a.publish("p", [message("a", "uncertain", "same"), message("c", "held", "other")], [], "scope");
    expect([ids(reload()), raw().dismissed]).toEqual([["b", "c"], ["a"]]);
  });

  it("moves a pane's rows when the new pane's dismissal journal is full", () => {
    const { store, put } = env();
    put("to", { version: 1, dismissed: Array.from({ length: MAX_DISMISSED_PENDING_IDS }, (_, i) => `dismissed-${i}`), messages: [] });
    store.accept("from", message("gone", "uncertain"), "scope");
    expect(store.dismissCopy("from", "gone")).toBe(true);
    store.accept("from", message("kept", "held"), "scope");
    store.move("from", "to");
    expect([store.read("from"), ids(store, "to"), store.isOwned("to", "kept", "scope")]).toEqual([[], ["kept"], true]);
  });

  it("carries an exact dismissed ID with its moved pane: saved copies of it stay hidden under both IDs", () => {
    const { store, reload } = env();
    store.accept("from", message("a", "uncertain"), "scope");
    store.dismissCopy("from", "a"); store.move("from", "to");
    store.accept("from", message("a", "uncertain"), null);
    const reloaded = reload();
    for (const id of ["a", "b"]) reloaded.accept("to", message(id, "uncertain"), null);
    expect([store.read("from"), ids(reloaded, "to")]).toEqual([[], ["b"]]);
  });

  it("refuses a new dismissal at capacity without evicting or resurfacing any old exact ID", () => {
    const { reload, put, raw } = env();
    const fullIds = Array.from({ length: MAX_DISMISSED_PENDING_IDS }, (_, i) => `dismissed-${i}`);
    put("p", { version: 1, dismissed: fullIds, messages: [message("new", "uncertain")] });
    const store = reload();
    expect([store.dismissCopy("p", "new"), store.isUnsaved("p"), ids(store), raw().dismissed]).toEqual([false, true, ["new"], fullIds]);
    store.accept("p", message(fullIds[0]!, "uncertain"), null);
    expect(ids(store)).toEqual(["new"]);
  });

  it("rejects malformed oversized dismissal journals and keeps known tombstones without dropping the display row", () => {
    const { store, put } = env();
    store.accept("p", message("known", "uncertain"), "scope"); store.dismissCopy("p", "known");
    for (const dismissed of [["x".repeat(257)], Array(MAX_DISMISSED_PENDING_IDS + 1).fill("too-many")]) {
      put("p", { dismissed, messages: [message("new", "uncertain")] });
      store.refresh("p");
      expect([store.dismissCopy("p", "new"), store.isUnsaved("p"), ids(store)]).toEqual([false, true, ["new"]]);
    }
  });

  it("keeps the copy visible if its new dismissal tombstone cannot be persisted", () => {
    const { port, store: seed, reload } = env();
    seed.accept("p", message("a", "uncertain"), "scope");
    const store = new PendingMessageStore(() => ({ ...port, setItem: () => { throw new Error("full"); } }));
    expect([store.dismissCopy("p", "a"), store.isUnsaved("p"), ids(store), ids(reload())]).toEqual([false, true, ["a"], ["a"]]);
  });

  it("never dismisses queued, held, sending or actively changing rows", () => {
    const { store } = env();
    for (const state of ["queued", "held", "sending"] as const) {
      store.accept("p", message(state, state), "scope");
      expect(store.dismissCopy("p", state)).toBe(false);
    }
    store.accept("p", message("uncertain", "uncertain"), "scope");
    store.begin("p", "uncertain");
    expect(store.dismissCopy("p", "uncertain")).toBe(false);
    store.end("p", "uncertain");
    expect(store.dismissCopy("p", "uncertain")).toBe(true);
  });

  it("settles a follow-up's exact resumed receipt after reload, never a same-text or live-owned row (#2421)", () => {
    const { store: before, reload, put } = env();
    before.accept("p", message("delivered", "sending", "same"), "old");
    before.accept("p", message("unproved", "sending", "same"), "old");
    before.suspendScope("old");
    const store = reload();
    store.accept("p", message("live", "sending", "same"), "other");
    store.publish("p", [], [{ id: "unproved", outcome: "sent" }], "new");
    expect(ids(store)).toEqual(["delivered", "unproved", "live"]);
    store.publish("p", [], [{ id: "delivered", outcome: "sent", resumed: true }, { id: "live", outcome: "sent", resumed: true }], "new");
    expect(ids(store)).toEqual(["unproved", "live"]);
    put("p", { messages: [message("delivered", "sending", "same")] });
    store.refresh("p");
    store.accept("p", message("delivered", "sending", "same"), "late");
    expect(ids(store)).toEqual(["live"]);
    store.publish("other", [], [{ id: "live", outcome: "sent", resumed: true }], "new");
    expect(ids(store)).toEqual(["live"]);
  });

  it("keeps a resumed receipt that came before another tab saved its copy (#2421)", () => {
    const { store, put } = env();
    store.publish("p", [], [{ id: "early", outcome: "sent", resumed: true }], "new");
    put("p", { messages: [message("early", "sending"), message("other", "sending")] });
    store.refresh("p");
    expect(ids(store)).toEqual(["other"]);
  });

  it("recovers a disconnected queued message as held when its resumed held receipt arrives, without rearming an in-flight resend", () => {
    const { store: before, reload, put } = env();
    before.accept("p", message("queued"), "old");
    before.accept("p", message("unproved"), "old");
    before.suspendScope("old");
    expect(owned(before)).toEqual([["queued", "uncertain", false], ["unproved", "uncertain", false]]);
    before.publish("p", [], [resumedHeld("queued"), resumedHeld("early")], "new");
    expect(owned(before)).toEqual([["queued", "held", false], ["unproved", "uncertain", false]]);
    expect(owned(reload())).toEqual([["queued", "uncertain", false], ["unproved", "uncertain", false]]);
    put("p", { messages: [message("queued", "uncertain"), message("early", "queued")] });
    before.refresh("p");
    expect(owned(before)).toEqual([["queued", "held", false], ["early", "held", false]]);
    expect([before.begin("p", "queued"), before.unconfirm("p", "queued")]).toEqual([true, true]);
    before.publish("p", [], [resumedHeld("queued")], "new");
    expect(reload().read("p").find((r) => r.id === "queued")?.state).toBe("uncertain");
    before.end("p", "queued");
    before.publish("p", [], [{ id: "early", outcome: "sent", resumed: true }], "new");
    expect(ids(before)).toEqual(["queued"]);
  });

  it("applies a resumed held ID once: another tab's later send of that copy is never offered again", () => {
    const { store: tab, reload, put } = env();
    tab.accept("p", message("saved"), "old");
    tab.suspendScope("old");
    tab.publish("p", [], [resumedHeld("saved")], "new");
    expect(states(tab)).toEqual([["saved", "held"]]);
    for (const state of ["sending", "uncertain"] as const) {
      put("p", { messages: [{ ...message("saved", state), error: { code: "pasted_not_sent", message: "not confirmed" } }] });
      tab.refresh("p");
      expect(states(tab)).toEqual([["saved", "uncertain"]]);
    }
    expect(states(reload())).toEqual([["saved", "uncertain"]]);
  });

  it("holds a copy only on a fresh receipt: one older than the bridge's ten minutes proves nothing", () => {
    let now = Date.parse("2026-11-08T00:00:00Z");
    withClock(() => now, () => {
      const { store: tab, reload, put } = env();
      tab.publish("p", [], [resumedHeld("late")], "new");
      now += 10 * 60 * 1000 + 1;
      put("p", { messages: [message("late", "queued")] });
      tab.refresh("p");
      expect(states(tab)).toEqual([["late", "uncertain"]]);
      tab.publish("p", [], [resumedHeld("late")], "newer");
      expect(states(tab)).toEqual([["late", "held"]]);
      put("p", { messages: [message("late", "uncertain"), message("other", "uncertain")] });
      tab.refresh("p");
      expect([states(tab), states(reload())]).toEqual([[["late", "held"], ["other", "uncertain"]], [["late", "uncertain"], ["other", "uncertain"]]]);
    });
  });

  it("keeps a receipt's held copy this page's alone: a late held answer saves it uncertain, another tab's send is never held again", () => {
    const { store: tab, reload, put } = env();
    tab.accept("p", message("late"), "old"); tab.accept("p", message("sent"), "old");
    tab.suspendScope("old");
    tab.publish("p", [], [resumedHeld("late"), resumedHeld("sent")], "new");
    expect(states(tab)).toEqual([["late", "held"], ["sent", "held"]]);
    tab.accept("p", message("late", "held"), null);
    expect(tab.read("p").find((r) => r.id === "late")?.state).toBe("held");
    expect(states(reload())).toEqual([["late", "uncertain"], ["sent", "uncertain"]]);
    put("p", { messages: [{ ...message("late", "held"), state: "uncertain" }, message("sent", "sending")] });
    tab.refresh("p");
    expect(states(tab)).toEqual([["late", "held"], ["sent", "uncertain"]]);
  });

  it("ends a receipt's held copy with the bridge's receipt: uncertain once its time passes, one timer to it, cleared on discard", () => {
    let now = Date.parse("2026-11-08T00:00:00Z");
    const timers: Array<{ run: () => void; ms: number; cleared: boolean }> = [];
    const set = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms: number) => {
      const timer = { run, ms, cleared: false }; timers.push(timer); return timer;
    }) as unknown as typeof setTimeout);
    const clear = spyOn(globalThis, "clearTimeout").mockImplementation(((timer: { cleared: boolean } | undefined) => { if (timer) timer.cleared = true; }) as unknown as typeof clearTimeout);
    const active = () => timers.filter((t) => !t.cleared);
    try {
      withClock(() => now, () => {
        const { store: tab, reload } = env();
        let told = 0;
        tab.subscribe(() => { told++; });
        for (const id of ["read", "timed", "discarded"]) tab.accept("p", message(id), "old");
        tab.suspendScope("old");
        tab.publish("p", [], frameRemovals(heldFrame({ read: 60_000, timed: 90_000, discarded: 120_000 })), "new");
        expect(states(tab)).toEqual([["read", "held"], ["timed", "held"], ["discarded", "held"]]);
        expect(active().map(({ ms }) => ms)).toEqual([60_000]);
        now += 59_999; expect(tab.read("p")[0]!.state).toBe("held");
        now += 1; expect(states(tab)).toEqual([["read", "uncertain"], ["timed", "held"], ["discarded", "held"]]);
        now += 30_000;
        const before = told;
        for (const timer of active()) { timer.cleared = true; timer.run(); }
        expect(told).toBeGreaterThan(before);
        expect([states(tab), active().map(({ ms }) => ms)]).toEqual([[["read", "uncertain"], ["timed", "uncertain"], ["discarded", "held"]], [30_000]]);
        tab.removeCopy("p", "discarded");
        expect([active(), states(reload())]).toEqual([[], [["read", "uncertain"], ["timed", "uncertain"]]]);
      });
    } finally { set.mockRestore(); clear.mockRestore(); }
  });

  it("ends a proof by the time that passed: a device clock set back does not stretch it, and a sleep the forward-only clock missed still ends it", () => {
    let wall = Date.parse("2026-11-08T00:00:00Z"), steady = 5_000;
    withClock(() => wall, () => {
      const { store: tab } = env();
      for (const id of ["set-back", "slept"]) tab.accept("p", message(id), "old");
      tab.suspendScope("old");
      tab.publish("p", [], frameRemovals(heldFrame({ "set-back": 600_000 })), "new");
      expect(states(tab)).toEqual([["set-back", "held"], ["slept", "uncertain"]]);
      wall += 540_000; steady += 540_000;
      expect(tab.read("p")[0]!.state).toBe("held");
      wall += 120_000 - 3_600_000; steady += 120_000;
      expect(tab.read("p")[0]!.state).toBe("uncertain");
      tab.publish("p", [], frameRemovals(heldFrame({ slept: 600_000 })), "new");
      expect(tab.read("p")[1]!.state).toBe("held");
      wall += 660_000;
      expect(tab.read("p")[1]!.state).toBe("uncertain");
    }, () => steady);
  });

  it("never lets a proof outlive the bridge's receipt: a late held answer, a shorter replay, a frame that waited", () => {
    let now = Date.parse("2026-11-08T00:00:00Z");
    withClock(() => now, () => {
      const { store: tab } = env();
      for (const id of ["late", "short", "waited"]) tab.accept("p", message(id), "old");
      tab.suspendScope("old");
      const waited = frameRemovals(heldFrame({ waited: 30_000 }));
      now += 20_000;
      tab.publish("p", [], [...frameRemovals(heldFrame({ late: 1_000, short: 60_000 })), ...waited], "new");
      expect(states(tab)).toEqual([["late", "held"], ["short", "held"], ["waited", "held"]]);
      tab.publish("p", [], frameRemovals(heldFrame({ short: 5_000 })), "newer");
      now += 10_001;
      expect(states(tab)).toEqual([["late", "uncertain"], ["short", "uncertain"], ["waited", "uncertain"]]);
      tab.accept("p", message("late", "held"), null);
      expect(tab.read("p").find((r) => r.id === "late")?.state).toBe("uncertain");
    });
  });

  it("shows a held row without a live proof as uncertain: after its connection ends, in another tab, after a reload", () => {
    const { store: live, reload } = env();
    live.accept("p", message("held", "held"), "connection");
    expect([live.read("p").map(({ state }) => state), reload().read("p").map(({ state }) => state)]).toEqual([["held"], ["uncertain"]]);
    live.suspendScope("connection");
    expect(live.read("p").map(({ state }) => state)).toEqual(["uncertain"]);
    live.accept("p", message("held", "held"), null);
    expect(live.read("p").map(({ state }) => state)).toEqual(["uncertain"]);
  });

  it("takes a held ID only with a valid time left: any other shape proves nothing", () => {
    const removalIds = (frame: Parameters<typeof frameRemovals>[0]) => frameRemovals(frame).map((r) => r.id);
    const { held_until: _u, ...noEnd } = heldFrame({ held: 1_000 });
    const { server_time: _t, ...noClock } = heldFrame({ held: 1_000 });
    for (const bad of [
      { ...heldFrame({ held: 1_000 }), held: "held" }, { ...heldFrame({ held: 1_000 }), held: ["held", 4] },
      { held: ["held"] }, { ...heldFrame({ held: 1_000 }), held_ms: "1000" }, noEnd, noClock,
      { ...heldFrame({ held: 1_000 }), held_until: { held: Date.now() + 10 * 60 * 1000 + 1 } },
      ...[Number.NaN, Infinity, 0, -1, 10 * 60 * 1000 + 1, "1000"].map((ms) => ({ ...heldFrame({ held: 1_000 }), held_ms: { held: ms } })),
    ]) expect(removalIds(bad)).toEqual([]);
    expect(removalIds({ ...heldFrame({ held: 1_000 }), held: ["held", "other"] })).toEqual(["held"]);
    const { store: tab } = env();
    tab.accept("p", message("held"), "old"); tab.suspendScope("old");
    tab.publish("p", [], frameRemovals(heldFrame({ held: 10 * 60 * 1000 + 1 })), "new");
    expect(tab.read("p").map(({ state }) => state)).toEqual(["uncertain"]);
  });

  it("never holds a copy past the bridge's own end: a late features frame, a late held frame, one that came after the end", () => {
    let now = Date.parse("2026-11-08T00:00:00Z");
    withClock(() => now, () => {
      const behind = 60 * 60 * 1000, pc = () => now - behind, bridgeEnd = pc() + 10 * 60 * 1000;
      const until = (removals: ReturnType<typeof frameRemovals>) => removals.map((r) => r.outcome === "held" ? r.until : undefined);
      now += 9 * 60 * 1000;
      expect(until(frameRemovals({ held: ["a"], held_ms: { a: 60_000 }, held_until: { a: bridgeEnd }, server_time: pc() }, behind + 60_000))).toEqual([bridgeEnd + behind]);
      const sent = pc();
      now += 60_000;
      expect(until(frameRemovals({ held: ["b"], held_ms: { b: 60_000 }, held_until: { b: bridgeEnd }, server_time: sent }, behind))).toEqual([bridgeEnd + behind]);
      expect(until(frameRemovals({ held: ["c"], held_ms: { c: bridgeEnd - sent }, held_until: { c: bridgeEnd }, server_time: sent }))).toEqual([now + (bridgeEnd - sent)]);
      const { store: tab } = env();
      tab.accept("p", message("d"), "old"); tab.suspendScope("old");
      now = bridgeEnd + behind + 1_000;
      tab.publish("p", [], frameRemovals({ held: ["d"], held_ms: { d: 30_000 }, held_until: { d: bridgeEnd }, server_time: bridgeEnd - 30_000 }, behind), "new");
      expect(states(tab)).toEqual([["d", "uncertain"]]);
    });
  });

  it("ends every receipt's proof with any disconnect: a reconnect to a bridge that kept no receipt leaves the copy uncertain", () => {
    const { store: tab, put } = env();
    tab.accept("p", message("x"), "c1"); tab.suspendScope("c1");
    tab.publish("p", [], frameRemovals(heldFrame({ x: 60_000, early: 60_000 })), "c2");
    expect(states(tab)).toEqual([["x", "held"]]);
    tab.suspendScope("c2"); tab.publish("p", [], [], "c3");
    expect(states(tab)).toEqual([["x", "uncertain"]]);
    put("p", { messages: [message("x", "uncertain"), message("early", "queued")] });
    tab.refresh("p");
    expect(states(tab)).toEqual([["x", "uncertain"], ["early", "uncertain"]]);
    tab.publish("p", [], frameRemovals(heldFrame({ x: 60_000 })), "c3");
    expect(states(tab)).toEqual([["x", "held"], ["early", "uncertain"]]);
    expect([tab.begin("p", "x"), tab.unconfirm("p", "x")]).toEqual([true, true]);
    tab.suspendScope("c3");
    tab.fail("p", "x", { code: "not_transmitted", message: "the connection dropped before this message was sent" }, false, 0);
    tab.end("p", "x");
    expect(tab.read("p").find((r) => r.id === "x")?.state).toBe("uncertain");
  });

  it("never offers a discarded copy again: a later resumed held ID leaves another tab's stale copy or a late acceptance uncertain", () => {
    const { store: tab, put } = env();
    tab.accept("p", message("saved"), "old"); tab.suspendScope("old");
    tab.publish("p", [], [resumedHeld("saved")], "new");
    const steps: Array<() => void> = [
      () => { tab.publish("p", [], [resumedHeld("saved")], "newer"); put("p", { messages: [message("saved", "queued")] }); tab.refresh("p"); },
      () => { tab.publish("p", [], [resumedHeld("saved")], "newest"); tab.accept("p", message("saved", "sending"), null); },
      () => { put("p", { messages: [message("saved", "held")] }); tab.refresh("p"); },
      () => { tab.accept("p", message("saved", "held"), null); },
    ];
    for (const step of steps) {
      tab.removeCopy("p", "saved");
      step();
      expect(states(tab)).toEqual([["saved", "uncertain"]]);
    }
  });

  it("settles only the exact resumed Pi ID after reload, never same-text or unrelated rows", () => {
    const { store: first, reload, put } = env();
    const receipt = { ...message("pi:one", "uncertain", "same"), error: { code: "pi_transcript_pending", message: "waiting" } };
    first.accept("p", receipt, "old");
    first.accept("p", { ...receipt, id: "pi:two" }, "old");
    first.accept("p", message("held", "held", "same"), null);
    first.suspendScope("old");
    const reloaded = reload();
    reloaded.publish("p", [], [{ id: "pi:one", outcome: "consumed" }], "new");
    expect([ids(reloaded), ids(reload())]).toEqual([["pi:two", "held"], ["pi:two", "held"]]);
    reloaded.publish("p", [], [{ id: "pi:two", outcome: "discarded" }], "new");
    expect(ids(reloaded)).toEqual(["pi:two", "held"]);
    reloaded.publish("other", [], [{ id: "pi:two", outcome: "consumed" }], "new");
    expect(reloaded.read("p")).toHaveLength(2);
    put("p", { messages: [receipt] });
    reloaded.refresh("p"); expect(reloaded.read("p")).toEqual([]);
    reloaded.accept("p", receipt, "late"); expect(reloaded.read("p")).toEqual([]);
  });

  it("does not remove a live Pi receipt on a different connection's consumed removal", () => {
    const { store } = env();
    const receipt = { ...message("pi:one", "uncertain"), error: { code: "pi_transcript_pending", message: "waiting" } };
    store.accept("p", receipt, "live");
    store.publish("p", [], [{ id: receipt.id, outcome: "consumed" }], "other");
    expect(store.read("p")).toHaveLength(1);
    store.refresh("p");
    expect(store.read("p")).toHaveLength(1);
  });

  it("drops a first message delivered while its connection was down once the new connection's receipt says so", () => {
    const { store } = env();
    store.publish("p", [{ ...message("first", "queued", "Plan the config file"), request_id: -1 }], [], "connection-1");
    store.suspendScope("connection-1");
    expect(store.read("p")[0]!.state).toBe("uncertain");
    store.publish("p", [], [{ id: "first", outcome: "sent" }], "connection-2");
    expect(store.read("p")).toEqual([]);
  });

  it("keeps a row a live connection proves when another connection's receipt names it (control)", () => {
    const { store } = env();
    store.publish("p", [message("own")], [], "connection-1");
    store.publish("p", [], [{ id: "own", outcome: "sent" }], "connection-2");
    expect(ids(store)).toEqual(["own"]);
  });

  it("regression: advances a persisted attempt only on a definitive no-input refusal", () => {
    const { store, reload } = env();
    store.accept("p", message("h", "held"), null);
    store.begin("p", "h"); store.unconfirm("p", "h");
    store.fail("p", "h", { code: "agent_blocked", message: "nothing typed" }, false, 0);
    store.end("p", "h");
    expect(reload().read("p")[0]!.resendGeneration).toBe(1);
    store.begin("p", "h"); store.unconfirm("p", "h");
    store.fail("p", "h", { code: "submit_changed", message: "uncertain" }, true, 1);
    store.end("p", "h");
    expect(reload().read("p")[0]).toMatchObject({ resendGeneration: 1, state: "uncertain" });
  });

  it("regression: duplicate refusal receipts advance once and an older uncertain receipt cannot poison the retry", () => {
    const { store: a, reload } = env(), b = reload();
    a.accept("p", message("h", "held"), "owner-a");
    a.begin("p", "h"); b.begin("p", "h"); b.unconfirm("p", "h");
    a.fail("p", "h", { code: "agent_blocked", message: "nothing typed" }, false, 0);
    b.fail("p", "h", { code: "agent_blocked", message: "nothing typed" }, false, 0);
    a.end("p", "h"); b.end("p", "h");
    a.fail("p", "h", { code: "submit_changed", message: "old receipt" }, true, 0);
    expect(reload().read("p")[0]).toMatchObject({ resendGeneration: 1, state: "uncertain" });
  });

  it("regression: an uncertain reply keeps its generation and survives another live owner's suspension", () => {
    const { store: a, reload } = env(), b = reload();
    a.accept("p", message("h", "held"), "owner-a");
    b.begin("p", "h"); b.unconfirm("p", "h");
    b.fail("p", "h", { code: "submit_changed", message: "uncertain" }, true, 0);
    b.end("p", "h"); a.refresh("p"); a.suspend("p", "owner-a");
    expect(reload().read("p")[0]).toMatchObject({ state: "uncertain", resendGeneration: 0 });
  });

  it("regression: preserves another tab's resend mark when a live owner suspends", () => {
    const { store: first, reload } = env();
    first.accept("p", message("h", "held"), "scope-a");
    const second = reload();
    second.begin("p", "h");
    expect(second.unconfirm("p", "h")).toBe(true);
    first.refresh("p"); first.suspend("p", "scope-a");
    expect(reload().read("p")[0]!.state).toBe("uncertain");
  });

  it("regression: keeps another tab's resend mark through an authoritative row update", () => {
    const { store: first, reload } = env();
    first.accept("p", message("h", "held"), "scope-a");
    const second = reload();
    second.begin("p", "h"); second.unconfirm("p", "h");
    first.accept("p", message("h", "held"), "scope-a");
    first.suspend("p", "scope-a");
    expect(reload().read("p")[0]!.state).toBe("uncertain");
  });

  it("regression: an unsaved owner preserves a recovered storage resend mark", () => {
    const { port, reload } = env();
    let full = false;
    const first = new PendingMessageStore(() => ({ ...port, setItem: (k, v) => { if (full) throw new Error("full"); port.setItem(k, v); } }));
    first.accept("p", message("h", "held"), "scope-a");
    full = true;
    first.accept("p", message("other", "held"), "scope-a");
    const second = reload();
    second.begin("p", "h"); second.unconfirm("p", "h");
    full = false;
    first.suspend("p", "scope-a");
    const rows = reload().read("p");
    expect([rows.find((r) => r.id === "h")!.state, rows.find((r) => r.id === "other")!.text]).toEqual(["uncertain", "check the tests"]);
  });

  it("regression: refuses resend when both storage reads and writes throw", () => {
    const { port, store } = env();
    store.accept("p", message("h", "held"), null);
    let blocked = false;
    const tab = new PendingMessageStore(() => blocked ? { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); }, removeItem: () => {} } : port);
    tab.begin("p", "h");
    blocked = true;
    expect(tab.unconfirm("p", "h")).toBe(false);
  });

  it("restores saved queued and sending text as uncertain, without arming delivery", () => {
    const { store: live, reload } = env();
    live.accept("pc:pane", message("q"), "connection-1");
    live.accept("pc:pane", message("s", "sending"), "connection-1");
    live.accept("pc:pane", message("h", "held"), "connection-1");
    const restored = reload();
    expect(owned(restored, "pc:pane")).toEqual([["q", "uncertain", false], ["s", "uncertain", false], ["h", "uncertain", false]]);
    restored.publish("pc:pane", [], [], "connection-2");
    expect(restored.read("pc:pane")).toHaveLength(3);
  });

  it("keeps owner isolation and requires a matching connection proof for removal receipts", () => {
    const { store } = env();
    store.accept("local:p1", message("one"), "scope-1");
    store.accept("remote:p1", message("two"), "scope-2");
    store.publish("local:p1", [], [{ id: "one", outcome: "sent" }], "scope-2");
    expect(store.read("local:p1")).toHaveLength(1);
    store.publish("local:p1", [], [{ id: "one", outcome: "sent" }], "scope-1");
    expect([store.read("local:p1"), store.read("remote:p1")[0]!.id]).toEqual([[], "two"]);
  });

  it("suspends unconfirmed deliveries, retains confirmed held items, and cannot be rearmed by a late ACK", () => {
    const { store } = env();
    store.accept("p", message("q"), "old"); store.accept("p", message("h", "held"), "old");
    store.suspendScope("old"); store.accept("p", message("q"), null);
    expect(store.read("p").map(({ state, serverOwned }) => [state, serverOwned])).toEqual([["uncertain", false], ["uncertain", false]]);
    store.publish("p", [], [{ id: "q", outcome: "sent" }], "new");
    expect(store.read("p")).toHaveLength(2);
  });

  it("retains identical texts with different IDs and serializes actions on one ID", () => {
    const { store } = env();
    store.accept("p", message("a"), "scope"); store.accept("p", message("b"), "scope");
    expect([store.read("p").length, store.begin("p", "a"), store.begin("p", "a")]).toEqual([2, true, false]);
    store.publish("p", [], [{ id: "a", outcome: "discarded" }], "scope");
    store.end("p", "a");
    expect(ids(store)).toEqual(["b"]);
  });

  it("does not resurrect an already delivered ID when its acceptance ACK arrives late", () => {
    const { store } = env();
    store.accept("p", message("a"), "scope");
    store.publish("p", [], [{ id: "a", outcome: "sent" }], "scope");
    store.accept("p", message("a"), "scope");
    expect(store.read("p")).toEqual([]);
  });

  it("does not let another tab's saved copy discard a live server-owned request", () => {
    const { store: own, reload } = env();
    own.accept("p", message("a"), "scope");
    const other = reload();
    expect(other.read("p")[0]!.state).toBe("uncertain");
    other.removeCopy("p", "a"); own.refresh("p");
    expect(own.read("p")[0]!.serverOwned).toBe(true);
  });

  it("keeps another tab's saved message when a removal receipt arrives before that tab's storage event", () => {
    const { store: first, reload } = env(), second = reload();
    first.accept("pc:pane", message("x"), "connection-a");
    second.read("pc:pane"); second.accept("pc:pane", message("y"), "connection-b");
    first.publish("pc:pane", [], [{ id: "x", outcome: "sent" }], "connection-a");
    expect([ids(first, "pc:pane"), ids(reload(), "pc:pane")]).toEqual([["y"], ["y"]]);
  });

  it("saves a held copy as not confirmed while it is sent again, and as held once that is refused", () => {
    const { store: live, reload, raw } = env();
    live.accept("pc:pane", message("h", "held"), "connection-1");
    const restored = reload();
    expect(restored.begin("pc:pane", "h")).toBe(true);
    restored.unconfirm("pc:pane", "h");
    expect([states(restored, "pc:pane"), states(reload(), "pc:pane")]).toEqual([[["h", "uncertain"]], [["h", "uncertain"]]]);
    restored.fail("pc:pane", "h", { code: "agent_blocked", message: "menu" }, false);
    restored.end("pc:pane", "h");
    expect(raw("pc:pane").messages.map(({ id, state, resendInFlight }: { id: string; state: string; resendInFlight?: true }) => [id, state, resendInFlight ?? false])).toEqual([["h", "uncertain", false]]);
    expect(states(reload(), "pc:pane")).toEqual([["h", "uncertain"]]);
  });

  it("keeps a copy being sent again not confirmed through another row's write", () => {
    const { store: live, reload } = env();
    live.accept("pc:pane", message("a", "held"), "connection-1");
    live.accept("pc:pane", message("b", "held"), "connection-1");
    const restored = reload();
    expect(restored.begin("pc:pane", "a")).toBe(true);
    restored.unconfirm("pc:pane", "a"); restored.removeCopy("pc:pane", "b");
    expect([states(restored, "pc:pane"), states(reload(), "pc:pane")]).toEqual([[["a", "uncertain"]], [["a", "uncertain"]]]);
  });

  it("keeps another tab's saved message when a held copy is marked before that tab's storage event", () => {
    const { store: seed, reload } = env();
    seed.accept("pc:pane", message("h", "held"), "connection-0");
    const first = reload(), second = reload();
    first.read("pc:pane"); second.read("pc:pane");
    second.accept("pc:pane", message("y"), "connection-b");
    expect(first.begin("pc:pane", "h")).toBe(true);
    first.unconfirm("pc:pane", "h");
    expect(states(reload(), "pc:pane")).toEqual([["h", "uncertain"], ["y", "uncertain"]]);
  });

  it("keeps another tab's mark when this tab writes the list for a row of its own", () => {
    const { store: seed, reload } = env();
    seed.accept("pc:pane", message("h", "held"), "connection-0");
    seed.accept("pc:pane", message("b", "held"), "connection-0");
    const first = reload(), second = reload();
    first.read("pc:pane"); second.read("pc:pane");
    expect([first.begin("pc:pane", "h"), first.unconfirm("pc:pane", "h")]).toEqual([true, true]);
    second.removeCopy("pc:pane", "b");
    expect([states(second, "pc:pane"), states(reload(), "pc:pane")]).toEqual([[["h", "uncertain"]], [["h", "uncertain"]]]);
  });

  it("does not send a held copy again when its mark cannot be saved over the saved copy", () => {
    const { port, store: seed } = env();
    seed.accept("pc:pane", message("h", "held"), "connection-0");
    const full = new PendingMessageStore(() => ({ ...port, setItem: () => { throw new Error("quota"); } }));
    expect([full.begin("pc:pane", "h"), full.unconfirm("pc:pane", "h")]).toEqual([true, false]);
    const none = new PendingMessageStore(() => ({ getItem: () => null, setItem: () => { throw new Error("blocked"); }, removeItem: () => {} }));
    none.accept("pc:pane", message("m", "held"), null);
    expect([none.begin("pc:pane", "m"), none.unconfirm("pc:pane", "m")]).toEqual([true, true]);
  });

  it("keeps a typed Pi receipt through reload as a dismissible, non-resendable local copy", () => {
    const { store: live, reload } = env();
    const waiting = { ...message("pi:1", "uncertain", "same"), error: { code: "pi_transcript_pending", message: "waiting" } };
    live.accept("pc:pane", waiting, "connection-1");
    const restored = reload();
    expect(restored.read("pc:pane")[0]).toMatchObject({ id: "pi:1", state: "uncertain", serverOwned: false, error: { code: "transcript_unconfirmed" } });
    restored.publish("pc:pane", [waiting], [], "connection-2");
    expect(restored.read("pc:pane")[0]).toMatchObject({ state: "uncertain", serverOwned: true, error: { code: "pi_transcript_pending" } });
    restored.publish("pc:pane", [], [{ id: "pi:1", outcome: "consumed" }], "connection-2");
    expect(restored.read("pc:pane")).toEqual([]);
  });

  it("keeps unsaved text in memory when storage fails", () => {
    const store = new PendingMessageStore(() => ({ getItem: () => null, setItem: () => { throw new Error("full"); }, removeItem: () => { throw new Error("full"); } }));
    store.accept("p", message("a"), "scope");
    expect(store.isUnsaved("p")).toBe(true);
    store.refresh("p");
    expect(store.read("p")[0]!.text).toBe("check the tests");
  });
});

it("keeps a saved row's agent_only across a reload", () => {
  const { store: first, reload } = env();
  first.accept("p", { ...message("only", "held", "> q\nc"), agent_only: true }, null);
  first.accept("p", message("plain", "held"), null);
  expect(reload().read("p").map((r) => [r.id, r.agent_only])).toEqual([["only", true], ["plain", undefined]]);
});

describe("a pane moved under a new ID (#1503)", () => {
  it("moves its rows to the new ID once, held as they were, with the live connection's proof", () => {
    const { port, store, put } = env();
    store.accept("remote:pc:w1%3Ap1", message("live", "held"), "scope");
    put("remote:pc:w1%3Ap1", { messages: [message("live", "held"), message("saved", "held", "saved copy")] });
    store.refresh("remote:pc:w1%3Ap1");
    store.publish("remote:pc:w2%3Ap1", [message("live", "held")], [], "scope");
    store.move("remote:pc:w1%3Ap1", "remote:pc:w2%3Ap1");
    expect([store.read("remote:pc:w1%3Ap1"), port.getItem("ovis:pending:remote:pc:w1%3Ap1"), states(store, "remote:pc:w2%3Ap1")])
      .toEqual([[], null, [["live", "held"], ["saved", "uncertain"]]]);
    store.publish("remote:pc:w2%3Ap1", [], [{ id: "live", outcome: "sent" }], "scope");
    expect(ids(store, "remote:pc:w2%3Ap1")).toEqual(["saved"]);
    store.move("remote:pc:w1%3Ap1", "remote:pc:w2%3Ap1");
    expect(ids(store, "remote:pc:w2%3Ap1")).toEqual(["saved"]);
  });

  it("leaves a row whose send this page has on its way where its answer looks for it, then moves it", () => {
    const { store } = env();
    store.accept("w1:p1", message("going", "held"), "scope");
    expect(store.begin("w1:p1", "going")).toBe(true);
    store.move("w1:p1", "w2:p1");
    expect([ids(store, "w1:p1"), store.read("w2:p1")]).toEqual([["going"], []]);
    store.fail("w1:p1", "going", { code: "submit_changed", message: "Check the terminal" }, true);
    store.end("w1:p1", "going");
    expect([store.read("w1:p1"), states(store, "w2:p1")]).toEqual([[], [["going", "uncertain"]]]);
  });

  it("keeps a moved row off the old ID when the server's lists for it come after the move", () => {
    const { store } = env();
    store.accept("w1:p1", message("queued", "queued"), "scope");
    store.move("w1:p1", "w2:p1");
    store.publish("w1:p1", [message("queued", "held")], [], "scope");
    store.publish("w1:p1", [], [], "scope");
    store.publish("w2:p1", [message("queued", "held")], [], "scope");
    expect([store.read("w1:p1"), states(store, "w2:p1")]).toEqual([[], [["queued", "held"]]]);
    store.publish("w2:p1", [], [{ id: "queued", outcome: "discarded" }], "scope");
    expect([store.read("w1:p1"), store.read("w2:p1")]).toEqual([[], []]);
  });

  it("brings no row settled under the new ID back with the move", () => {
    const { store, put } = env();
    put("w1:p1", { messages: [message("sent-copy", "held")] });
    store.publish("w2:p1", [], [{ id: "sent-copy", outcome: "sent", resumed: true }], "scope");
    store.move("w1:p1", "w2:p1");
    expect([store.read("w1:p1"), store.read("w2:p1")]).toEqual([[], []]);
  });
});

describe("a pane moved again (#1503)", () => {
  it("takes a row whose send was on its way across two moves to the last ID", () => {
    const { store } = env();
    store.accept("a", message("going", "held"), "scope");
    expect(store.begin("a", "going")).toBe(true);
    store.move("a", "b"); store.move("b", "c"); store.end("a", "going");
    expect([store.read("a"), store.read("b"), ids(store, "c")]).toEqual([[], [], ["going"]]);
  });

  it("hears the server's lists again under an ID the pane moved back to", () => {
    const { store } = env();
    store.accept("a", message("row", "held"), "one");
    store.move("a", "b"); store.move("b", "a");
    store.accept("a", message("row", "queued"), "two");
    expect([states(store, "a"), store.isOwned("a", "row", "two")]).toEqual([[["row", "queued"]], true]);
  });

  it("carries a row another connection's receipt under the new ID does not prove settled", () => {
    const { store } = env();
    store.accept("a", message("row", "held"), "one");
    store.publish("b", [], [{ id: "row", outcome: "sent" }], "two");
    store.move("a", "b");
    expect(ids(store, "b")).toEqual(["row"]);
  });
});
