import { describe, expect, test } from "bun:test";
import { createTouchFling, createVelocityTracker, FLING_DECELERATION, FLING_HORIZON_MS, FLING_MAX_VELOCITY, FLING_MIN_VELOCITY, FLING_SLOP_PX, FLING_STOP_VELOCITY, FLING_STOPPED_MS, flingStep, TOUCH_GLIDE_STEP_INTERVAL_MS } from "./touchFling.ts";
import type { FrameClock } from "./touchWheelPacer.ts";

const FRAME_MS = 1000 / 60;

function controlledFrames() {
  let callbacks = new Map<number, () => void>(), next = 1, time = 0;
  const clock: FrameClock = { request(cb) { callbacks.set(next, cb); return next++; }, cancel(h) { callbacks.delete(h); } };
  const frame = () => { time += FRAME_MS; const due = callbacks; callbacks = new Map(); for (const cb of due.values()) cb(); };
  return { clock, now: () => time, get waiting() { return callbacks.size; }, frame, fling: createTouchFling(clock, () => time) };
}

function swipe(speed: number, ms: number) {
  const tracker = createVelocityTracker();
  let t = 0;
  for (; t <= ms; t += FRAME_MS) tracker.add(t, speed * t);
  return { tracker, last: t - FRAME_MS };
}

function trackPoints(points: readonly (readonly [number, number])[]) {
  const tracker = createVelocityTracker();
  for (const [t, pos] of points) tracker.add(t, pos);
  return tracker;
}

describe("the finger's speed at the lift", () => {
  test("computes signed travel over horizon, clamps max, and zeros slow/stopped/jitter/reset inputs", () => {
    const down = swipe(2, 200), up = swipe(-1.5, 200);
    expect(down.tracker.release(down.last)).toBeCloseTo(2, 5);
    expect(up.tracker.release(up.last)).toBeCloseTo(-1.5, 5);

    const accel = createVelocityTracker();
    let pos = 0, t = 0;
    for (; t < 500; t += FRAME_MS) { accel.add(t, pos); pos += 0.1 * FRAME_MS; }
    for (const end = t + FLING_HORIZON_MS * 2; t < end; t += FRAME_MS) { accel.add(t, pos); pos += 3 * FRAME_MS; }
    expect(accel.release(t - FRAME_MS)).toBeGreaterThan(2.5);

    const fast = swipe(3, 200);
    expect(fast.tracker.release(fast.last + FLING_STOPPED_MS + 1)).toBe(0);
    expect(fast.tracker.release(fast.last + FLING_STOPPED_MS)).not.toBe(0);

    const slow = swipe(FLING_MIN_VELOCITY * 0.9, 300);
    expect(slow.tracker.release(slow.last)).toBe(0);

    const clamped = trackPoints([[0, 0]]);
    expect(clamped.release(0)).toBe(0);
    clamped.add(0, 500);
    expect(clamped.release(0)).toBe(FLING_MAX_VELOCITY);
    clamped.reset();
    expect(clamped.release(0)).toBe(0);

    for (const moves of [[[8, 3]], [[0, 2]], [[4, 2], [8, -3], [12, FLING_SLOP_PX - 1]]] as const) {
      expect(trackPoints([[0, 0], ...moves]).release(moves.at(-1)![0])).toBe(0);
    }
    expect(trackPoints([[0, 0], [24, FLING_SLOP_PX + 1]]).release(24)).toBeGreaterThan(FLING_MIN_VELOCITY);
  });

  test("handles reversals, sub-slop lift slips, shared-timestamp turns, and zero-move pauses", () => {
    for (const withPause of [false, true]) {
      const tracker = createVelocityTracker();
      let t = 0, p = 0;
      tracker.add(t, p);
      for (let n = 0; n < 6; n++) tracker.add(t += 10, p += 20);
      if (withPause) tracker.add(t += 8, p);
      for (let n = 0; n < 3; n++) tracker.add(t += 8, p -= 10);
      expect(tracker.release(t)).toBeCloseTo(-30 / 24, 5);
    }

    const slip = createVelocityTracker();
    let t = 0, p = 0;
    slip.add(t, p);
    for (let n = 0; n < 10; n++) slip.add(t += 10, p += 20);
    slip.add(t += 8, p -= 3);
    expect(slip.release(t)).toBeGreaterThan(1);

    expect(trackPoints([[0, 0], [10, 20], [10, 10]]).release(10)).toBeLessThan(0);
  });
});

describe("a fling's frames", () => {
  test("decay exponentially, integrate consistently across subdivisions, and handle zero/NaN", () => {
    expect(flingStep(2, 10).velocity).toBeCloseTo(2 * FLING_DECELERATION ** 10, 10);
    let velocity = 2, total = 0;
    for (let n = 0; n < 1000; n++) { const f = flingStep(velocity, FRAME_MS); total += f.travel; velocity = f.velocity; }
    expect(total).toBeCloseTo(2 / -Math.log(FLING_DECELERATION), 0);
    expect(flingStep(2, 1000).travel).toBeCloseTo(flingStep(2, 400).travel + flingStep(flingStep(2, 400).velocity, 600).travel, 8);
    expect([flingStep(2, 0), flingStep(Number.NaN, 16)]).toEqual([{ travel: 0, velocity: 2 }, { travel: 0, velocity: 0 }]);
  });
});

describe("the glide", () => {
  test("steps monotonically in lift direction, slows, ends once, and supports Codex tail cutoff", () => {
    const f = controlledFrames();
    const travel: number[] = [];
    let done = 0;
    f.fling.start(-3, (px) => { travel.push(px); return true; }, () => { done += 1; });
    expect([travel, f.fling.active]).toEqual([[], true]);
    for (let guard = 0; f.waiting > 0 && guard < 10_000; guard++) f.frame();
    expect([done, f.fling.active, travel.every((px) => px < 0)]).toEqual([1, false, true]);
    for (let n = 1; n < travel.length; n++) expect(Math.abs(travel[n]!)).toBeLessThan(Math.abs(travel[n - 1]!));
    expect(travel.reduce((s, px) => s + px, 0)).toBeCloseTo(-3 / -Math.log(FLING_DECELERATION), -2);
    expect(Math.abs(travel.at(-1)! / FRAME_MS)).toBeLessThan(FLING_STOP_VELOCITY * 1.1);

    const row = 18;
    const run = (cutoff?: number) => {
      const cf = controlledFrames();
      const t: number[] = [], reports: number[] = [];
      let left = 0;
      cf.fling.start(1, (px) => { t.push(px); left += px; if (left >= row) { left -= row; reports.push(cf.now()); } return true; }, () => {}, cutoff);
      while (cf.waiting && cf.now() < 5000) cf.frame();
      return { travel: t, reports, duration: cf.now() };
    };
    const normal = run(), codex = run(row / TOUCH_GLIDE_STEP_INTERVAL_MS);
    const longestGap = (r: number[]) => Math.max(...r.slice(1).map((at, i) => at - r[i]!));
    expect(normal.duration).toBeGreaterThan(1500);
    expect(longestGap(normal.reports)).toBeGreaterThan(300);
    expect(codex.duration).toBeLessThan(850);
    expect(longestGap(codex.reports)).toBeLessThan(TOUCH_GLIDE_STEP_INTERVAL_MS + FRAME_MS + 1);
    expect(codex.travel.slice(0, 20)).toEqual(normal.travel.slice(0, 20));
  });

  test("handles cancel, refused step, replacement, zero velocity, dispose, and 50ms frame clamp", () => {
    const c = controlledFrames();
    let steps = 0, done = 0;
    c.fling.start(3, () => { steps += 1; return true; }, () => { done += 1; });
    c.frame(); c.frame(); c.fling.cancel();
    expect(c.waiting).toBe(0);
    c.frame();
    expect([steps, done]).toEqual([2, 0]);

    const r = controlledFrames();
    let rSteps = 0, rDone = 0;
    r.fling.start(3, () => ++rSteps < 3, () => { rDone += 1; });
    for (let n = 0; n < 10; n++) r.frame();
    expect([rSteps, rDone, r.fling.active]).toEqual([3, 0, false]);

    const rep = controlledFrames();
    const first: number[] = [];
    rep.fling.start(3, (px) => { first.push(px); return true; }, () => undefined);
    rep.frame();
    rep.fling.start(-3, () => true, () => undefined);
    for (let n = 0; n < 5; n++) rep.frame();
    expect([first.length, rep.waiting]).toEqual([1, 1]);

    const d = controlledFrames();
    let dDone = 0;
    d.fling.start(0, () => true, () => { dDone += 1; });
    expect([dDone, d.waiting]).toEqual([1, 0]);
    d.fling.dispose();
    d.fling.start(3, () => true, () => { dDone += 1; });
    expect([dDone, d.waiting]).toEqual([1, 0]);

    const clamped = controlledFrames();
    let time = 0;
    const f = createTouchFling(clamped.clock, () => time);
    const travel: number[] = [];
    f.start(4, (px) => { travel.push(px); return true; }, () => undefined);
    time = 5000;
    clamped.frame();
    expect(travel[0]).toBeCloseTo(flingStep(4, 50).travel, 8);
  });
});
