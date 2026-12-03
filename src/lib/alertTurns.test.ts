import { afterEach, describe, expect, it, jest } from "bun:test";
import { AlertTurns, createAlertTurnPlayer, type AlertTurnMessage } from "./alertTurns.ts";

const key = JSON.stringify(["local", "pane-1", "blocked"]);
const msg = (type: AlertTurnMessage["type"], kind: "blocked" | "done" = "blocked", tab = "a"): AlertTurnMessage => ({ type, tab, key, kind });
const play = (kind: "blocked" | "done" = "blocked", k = key) => ({ type: "play", key: k, kind }) as const;

function contested(kind: "blocked" | "done" = "blocked") {
  const a = new AlertTurns("a"), b = new AlertTurns("b");
  a.start(key, kind, 0); b.start(key, kind, 0);
  a.receive(msg("claim", kind, "b"), 1); b.receive(msg("claim", kind, "a"), 1);
  return { a, b };
}

function deferredTab(tabId: string, kind: "blocked" | "done" = "blocked", peers: readonly string[] = ["a"]) {
  const tab = new AlertTurns(tabId);
  tab.start(key, kind, 0);
  for (const peer of peers) tab.receive(msg("claim", kind, peer), 1);
  return tab;
}

describe("alert turns with a local clock", () => {
  afterEach(() => { jest.useRealTimers(); });

  it("lets a lone tab chime after its claim window", () => {
    const tab = new AlertTurns("b");
    expect(tab.start(key, "blocked", 0)).toEqual([msg("claim", "blocked", "b")]);
    expect([tab.tick(149), tab.tick(150)]).toEqual([[], [play()]]);
  });

  it.each(["blocked", "done"] as const)("lets the lower claimant chime (%s) and defers the other, handing off only if playback fails", (kind) => {
    const { a, b } = contested(kind);
    expect([a.tick(150), b.tick(150)]).toEqual([[play(kind)], []]);
    b.receive(a.finish(key, true, 150)[0]!, 151);
    expect(b.tick(10_000)).toEqual([]);

    const { a: a2, b: b2 } = contested(kind);
    expect([a2.tick(150), b2.tick(150)]).toEqual([[play(kind)], []]);
    expect(b2.receive(a2.finish(key, false, 160)[0]!, 161)).toEqual([play(kind)]);
  });

  it("drops an alert already chimed within the local lookback, and allows alerts again after it", () => {
    const tab = new AlertTurns("b");
    tab.receive(msg("chimed"), 100);
    expect([tab.start(key, "blocked", 200), tab.tick(350)]).toEqual([[], []]);

    const t2 = new AlertTurns("b");
    t2.receive(msg("claim"), 0);
    t2.start(key, "blocked", 1501);
    expect(t2.tick(1651)).toEqual([play()]);

    const t3 = new AlertTurns("b");
    t3.receive(msg("chimed"), 0);
    t3.start(key, "blocked", 1501);
    expect(t3.tick(1651)).toEqual([play()]);
  });

  it.each(["blocked", "done"] as const)("rescues %s when the winning tab never chimes", (kind) => {
    const tab = deferredTab("b", kind);
    expect([tab.tick(150), tab.tick(749), tab.tick(750)]).toEqual([[], [], [play(kind)]]);
  });

  it("redecides immediately on withdraw and cancels rescue or late timers on chime", () => {
    const b1 = deferredTab("b");
    b1.tick(150);
    expect(b1.receive(msg("withdraw"), 200)).toEqual([play()]);

    const b2 = new AlertTurns("b");
    b2.start(key, "blocked", 0);
    b2.receive(msg("chimed"), 100);
    expect(b2.tick(10_000)).toEqual([]);

    const b3 = deferredTab("b");
    b3.tick(150);
    b3.receive(msg("chimed"), 749);
    expect(b3.tick(10_000)).toEqual([]);
  });

  it("handles follow-up questions, ignores late duplicate of own chime, and respects peers' next chimes", () => {
    const b = new AlertTurns("b");
    b.receive(msg("claim"), 1);
    b.receive(msg("chimed"), 151);
    expect(b.start(key, "blocked", 800)).toEqual([msg("claim", "blocked", "b")]);
    expect(b.tick(950)).toEqual([play()]);

    const a = new AlertTurns("a");
    a.start(key, "blocked", 0);
    expect(a.tick(150)).toEqual([play()]);
    a.finish(key, true, 150);
    a.receive(msg("chimed", "blocked", "b"), 1_100);
    expect([a.start(key, "blocked", 1_480), a.tick(1_630)]).toEqual([[msg("claim")], [play()]]);

    const a2 = new AlertTurns("a"), b2 = new AlertTurns("b");
    b2.start(key, "blocked", 0);
    expect(b2.tick(150)).toEqual([play()]);
    b2.finish(key, true, 150);
    a2.start(key, "blocked", 800); b2.start(key, "blocked", 800);
    a2.receive(msg("claim", "blocked", "b"), 801); b2.receive(msg("claim"), 801);
    expect([a2.tick(950), b2.tick(950)]).toEqual([[play()], []]);
    b2.receive(a2.finish(key, true, 950)[0]!, 951);
    expect(b2.tick(10_000)).toEqual([]);
  });

  it.each(["blocked", "done"] as const)("waits for a winner that is playing (%s), however long its audio waits", (kind) => {
    const { a, b } = contested(kind);
    expect([a.tick(150), b.tick(150)]).toEqual([[play(kind)], []]);
    b.receive(a.announce(key, kind), 151);
    expect([b.tick(750), b.tick(1_400)]).toEqual([[], []]);
    b.receive(a.finish(key, true, 1_400)[0]!, 1_401);
    expect(b.tick(10_000)).toEqual([]);
  });

  it("rescues or redecides when a playing winner goes silent or withdraws, keeping a third tab behind the second", () => {
    const b1 = deferredTab("b", "done");
    b1.tick(150);
    b1.receive(msg("playing", "done"), 151);
    expect([b1.tick(5_150), b1.tick(5_151)]).toEqual([[], [play("done")]]);

    const c1 = deferredTab("c", "blocked", ["a", "b"]);
    c1.tick(150);
    c1.receive(msg("playing"), 151);
    expect([c1.tick(5_151), c1.tick(5_750), c1.tick(5_751)]).toEqual([[], [], [play()]]);

    const b2 = deferredTab("b");
    b2.tick(150);
    b2.receive(msg("playing"), 151);
    expect(b2.receive(msg("withdraw"), 300)).toEqual([play()]);

    const c2 = deferredTab("c", "blocked", ["a", "b"]);
    expect([c2.tick(150), c2.tick(750)]).toEqual([[], []]);
    c2.receive(msg("chimed", "blocked", "b"), 760);
    expect(c2.tick(10_000)).toEqual([]);

    const c3 = deferredTab("c", "blocked", ["a", "b"]);
    c3.tick(150);
    expect([c3.tick(1_349), c3.tick(1_350)]).toEqual([[], [play()]]);
  });

  it("keeps other panes independent, withdraws on failed playback or page leave, and falls back without BroadcastChannel", () => {
    const b = new AlertTurns("b");
    b.receive(msg("chimed"), 0);
    b.start("another-machine-pane", "blocked", 1);
    expect(b.tick(151)).toEqual([play("blocked", "another-machine-pane")]);

    const a = new AlertTurns("a");
    a.start(key, "blocked", 0);
    a.tick(150);
    expect(a.finish(key, false, 150)).toEqual([msg("withdraw")]);

    const leaving = new AlertTurns("a");
    leaving.start(key, "blocked", 0);
    expect([leaving.clear(), leaving.tick(10_000), leaving.start(key, "blocked", 10_001)]).toEqual([[msg("withdraw")], [], [msg("claim")]]);

    const heard: string[] = [];
    const player = createAlertTurnPlayer({ channel: null, play: (kind) => { heard.push(kind); return true; } });
    player.chime(key, "blocked");
    expect(heard).toEqual(["blocked"]);
    player.dispose();
  });

  it("still tells the pane's next question after a peer's chime came while its own was queued", async () => {
    jest.useFakeTimers();
    const channel = { onmessage: null as ((event: MessageEvent<unknown>) => void) | null, postMessage() {}, close() {} };
    const heard: string[] = [];
    const gate = Promise.withResolvers<boolean>();
    const results: (boolean | Promise<boolean>)[] = [true, gate.promise, true];
    const player = createAlertTurnPlayer({
      channel: channel as unknown as BroadcastChannel,
      play: (kind) => { heard.push(kind); return results.shift() ?? true; },
    });
    try {
      player.chime(key, "blocked");
      jest.advanceTimersByTime(150);
      player.chime(key, "blocked");
      jest.advanceTimersByTime(150);
      expect(heard).toEqual(["blocked", "blocked"]);
      channel.onmessage?.({ data: msg("chimed", "blocked", "b") } as MessageEvent<unknown>);
      gate.resolve(true);
      await Promise.resolve();
      jest.advanceTimersByTime(2_000);
      player.chime(key, "blocked");
      jest.advanceTimersByTime(150);
      expect(heard).toEqual(["blocked", "blocked", "blocked"]);
    } finally { player.dispose(); }
  });
});
