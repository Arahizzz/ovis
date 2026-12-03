import { describe, expect, test } from "bun:test";
import {
  KEYBOARD_QUIET_MS, KEYBOARD_SETTLE_MS, KeyboardControlStore, keyboardControlStep,
  keyboardControlView, type KeyboardClock, type KeyboardControlState,
} from "./keyboardControl.ts";

const PANE = "pane-a", SIBLING = "pane-b";
const tap = (owner = PANE, extra = {}) => ({ refused: false, hideTarget: true, showTarget: true, owner, ...extra });
const atRest = (measured: boolean): KeyboardControlState => ({ measured, observed: measured, intent: null, owner: null, stale: false, agreedAt: null });
const pressing = (state: KeyboardControlState, action: "show" | "hide", at = 0): KeyboardControlState =>
  keyboardControlStep(state, { type: "press", action, owner: PANE, at });

function rig() {
  let at = 0, next = 0;
  const timers = new Map<number, { run: () => void; ms: number; deadline: number }>();
  const clock: KeyboardClock = {
    now: () => at,
    set: (run, ms) => { const id = ++next; timers.set(id, { run, ms, deadline: at + ms }); return id; },
    clear: (id) => { timers.delete(id); },
  };
  const store = new KeyboardControlStore(clock);
  return {
    store,
    goto: (v: number) => { at = v; },
    fire: () => { for (const [id, t] of [...timers]) { if (!timers.delete(id)) continue; t.run(); } },
    due: () => { for (const [id, t] of [...timers]) { if (t.deadline > at || !timers.delete(id)) continue; t.run(); } },
    live: () => [...timers.values()].map((t) => t.ms),
    says: (owner = PANE): [string, boolean] => [store.view(owner).direction, store.view(owner).pending],
  };
}

describe("keyboardControlStep", () => {
  test("computes view at rest, on tap, on settle, and preserves disagreeing intent", () => {
    expect([keyboardControlView(atRest(false)), keyboardControlView(atRest(true))])
      .toEqual([{ direction: "show", pending: false }, { direction: "hide", pending: false }]);
    expect([keyboardControlView(pressing(atRest(false), "show")), keyboardControlView(pressing(atRest(true), "hide"))])
      .toEqual([{ direction: "hide", pending: true }, { direction: "show", pending: true }]);

    const swapped = pressing(pressing(atRest(true), "show", 10), "hide", 5_000);
    expect(keyboardControlView(swapped)).toEqual({ direction: "show", pending: true });
    expect(keyboardControlView(keyboardControlStep(swapped, { type: "settle", at: 5_600 }))).toEqual({ direction: "hide", pending: false });

    let state = keyboardControlStep({ ...atRest(true), intent: "hide" }, { type: "measure", up: true, at: 1_000 });
    expect(state.intent).toBe("hide");
    state = keyboardControlStep({ ...atRest(true), intent: "hide" }, { type: "measure", up: false, at: 1_100 });
    expect(state.intent).toBe("hide");
    state = keyboardControlStep({ ...atRest(true), intent: "hide" }, { type: "hidden", at: 1_200 });
    expect(state).toEqual({ measured: false, observed: true, intent: "hide", owner: null, stale: false, agreedAt: null });
    expect(keyboardControlView(state)).toEqual({ direction: "show", pending: true });
  });
});

describe("keyboardControlStore", () => {
  test("expires unanswered show/hide/onFocus intents, respects quiet confirmation, and handles refused/no-target taps", () => {
    const r1 = rig();
    expect([r1.store.press(tap()), r1.says(), r1.live()]).toEqual(["show", ["hide", true], [KEYBOARD_SETTLE_MS]]);
    r1.goto(KEYBOARD_SETTLE_MS + 1); r1.fire();
    expect([r1.says(), r1.live()]).toEqual([["show", false], []]);

    const r2 = rig();
    r2.store.measure(true); r2.store.press(tap()); r2.store.settled("hide", true);
    r2.goto(KEYBOARD_SETTLE_MS); r2.store.measure(true);
    expect(r2.says()).toEqual(["show", true]);
    r2.goto(KEYBOARD_SETTLE_MS + 1); r2.fire();
    expect([r2.says(), r2.live()]).toEqual([["hide", false], []]);

    const r3 = rig();
    r3.store.measure(true); r3.store.press(tap()); r3.store.settled("hide", false);
    expect(r3.says()).toEqual(["show", true]);
    r3.goto(KEYBOARD_QUIET_MS * 2); r3.store.measure(false); expect(r3.says()).toEqual(["show", true]);
    r3.goto(KEYBOARD_QUIET_MS * 4); r3.store.measure(false); expect(r3.says()).toEqual(["show", false]);

    const r4 = rig();
    r4.store.press(tap()); r4.store.settled("show", false);
    expect(r4.says()).toEqual(["hide", true]);
    r4.goto(KEYBOARD_SETTLE_MS + 1); r4.fire();
    expect([r4.says(), r4.live()]).toEqual([["show", false], []]);

    const r5 = rig();
    r5.store.measure(true);
    expect([r5.store.press(tap(PANE, { refused: true })), r5.says(), r5.live()]).toEqual(["refuse", ["hide", false], []]);
    expect([r5.store.press(tap(PANE, { hideTarget: false })), r5.says(), r5.live()]).toEqual(["none", ["hide", false], []]);
    const r6 = rig();
    expect([r6.store.press(tap(PANE, { showTarget: false })), r6.says()]).toEqual(["none", ["show", false]]);
  });

  test("confirms show/hide only after the quiet window rides out bounce and settles on due timer", () => {
    const r1 = rig();
    r1.store.press(tap()); r1.goto(10); r1.store.measure(true); expect(r1.says()).toEqual(["hide", true]);
    r1.goto(10 + KEYBOARD_QUIET_MS); r1.store.measure(true); expect(r1.says()).toEqual(["hide", false]);

    const r2 = rig();
    r2.goto(1); r2.store.measure(true); r2.store.press(tap());
    expect(r2.says()).toEqual(["show", true]);
    for (const [t, up] of [[50, true], [60, false], [120, true], [130, false]] as const) {
      r2.goto(t); r2.store.measure(up); expect(r2.says()).toEqual(["show", true]);
    }
    r2.goto(130 + KEYBOARD_QUIET_MS); r2.store.measure(false);
    expect(r2.says()).toEqual(["show", false]);

    const r3 = rig();
    expect(r3.store.press(tap())).toBe("show");
    r3.goto(20); r3.store.measure(true);
    expect(r3.live().sort()).toEqual([KEYBOARD_QUIET_MS, KEYBOARD_SETTLE_MS]);
    r3.goto(20 + KEYBOARD_QUIET_MS); r3.due();
    expect([r3.says(), r3.live()]).toEqual([["hide", false], []]);
    r3.goto(300); r3.store.measure(false);
    expect(r3.says()).toEqual(["show", false]);
  });

  test("handles reversals: ignores stale animation values and waits for post-tap geometry", () => {
    const r1 = rig();
    r1.store.measure(true); r1.goto(1_000);
    expect(r1.store.press(tap())).toBe("hide");
    r1.store.settled("hide", true); r1.store.measure(true);
    r1.goto(1_150); expect(r1.store.press(tap())).toBe("show");
    r1.store.measure(true); expect(r1.says()).toEqual(["hide", true]);
    r1.goto(1_160); r1.store.measure(false); expect(r1.says()).toEqual(["hide", true]);
    r1.goto(1_300); r1.store.measure(true); expect(r1.says()).toEqual(["hide", true]);
    r1.goto(1_300 + KEYBOARD_QUIET_MS); r1.store.measure(true); expect(r1.says()).toEqual(["hide", false]);

    const r2 = rig();
    r2.store.measure(false); r2.goto(1_000); expect(r2.store.press(tap())).toBe("show");
    r2.goto(1_050); expect(r2.store.press(tap())).toBe("hide");
    r2.store.measure(false); expect(r2.says()).toEqual(["show", true]);
    r2.goto(1_080); r2.store.measure(true); expect(r2.says()).toEqual(["show", true]);

    const r3 = rig();
    r3.store.measure(true); r3.goto(1_000); expect(r3.store.press(tap())).toBe("hide");
    r3.store.settled("hide", true); r3.store.measure(true);
    r3.goto(1_020); expect(r3.store.press(tap())).toBe("show");
    r3.store.measure(true); r3.goto(1_140); r3.store.measure(true);
    r3.goto(1_180); r3.store.measure(false);
    expect([r3.says(), r3.store.press(tap()), r3.store.press(tap())]).toEqual([["hide", true], "hide", "show"]);
    r3.goto(1_300); r3.store.measure(true); r3.goto(1_300 + KEYBOARD_QUIET_MS); r3.due();
    expect([r3.says(), r3.live()]).toEqual([["hide", false], []]);

    const r4 = rig();
    r4.store.measure(true); r4.goto(1_000); expect(r4.store.press(tap())).toBe("hide");
    r4.store.settled("hide", true); expect(r4.store.press(tap())).toBe("show");
    r4.store.measure(true); r4.goto(1_000 + KEYBOARD_QUIET_MS); r4.due();
    r4.goto(1_180); r4.store.measure(false);
    expect([r4.says(), r4.store.press(tap())]).toEqual([["hide", true], "hide"]);
  });

  test("isolates per-pane ownership, releases hidden panes, memoizes views and keeps one timer per tap", () => {
    const r1 = rig();
    expect([r1.store.press(tap()), r1.says(PANE), r1.says(SIBLING)]).toEqual(["show", ["hide", true], ["show", false]]);
    expect([r1.store.press(tap(SIBLING, { hideTarget: false })), r1.says(SIBLING), r1.says(PANE), r1.live()])
      .toEqual(["show", ["hide", true], ["show", false], [KEYBOARD_SETTLE_MS]]);

    const r2 = rig();
    expect(r2.store.press(tap())).toBe("show");
    r2.store.release(SIBLING); expect(r2.says()).toEqual(["hide", true]);
    r2.store.release(PANE);
    expect([r2.says(), r2.live(), r2.store.press(tap(PANE, { hideTarget: false }))]).toEqual([["show", false], [], "show"]);

    const r3 = rig();
    const first = r3.store.view(PANE);
    expect(first).toEqual({ direction: "show", pending: false });
    let notifications = 0;
    const stop = r3.store.subscribe(() => { notifications++; });
    r3.store.measure(true);
    const second = r3.store.view(PANE);
    expect(second).not.toBe(first);
    expect(r3.store.view(PANE)).toBe(second);
    r3.store.measure(true);
    expect([r3.store.view(PANE), notifications]).toEqual([second, 1]);
    stop(); r3.store.measure(false);
    expect([r3.store.view(PANE), notifications]).toEqual([{ direction: "show", pending: false }, 1]);

    const r4 = rig();
    r4.store.measure(true); r4.store.press(tap()); r4.store.press(tap());
    expect(r4.live()).toEqual([KEYBOARD_SETTLE_MS]);
    r4.store.settled("hide", true);
    expect(r4.live()).toEqual([KEYBOARD_SETTLE_MS]);
    r4.goto(KEYBOARD_SETTLE_MS); r4.fire();
    expect([r4.live(), r4.says()]).toEqual([[], ["show", false]]);
  });
});
