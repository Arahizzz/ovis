import { afterEach, beforeEach, expect, it, jest } from "bun:test";
import { exportPublicKey, generateKeyPair } from "../../../shared/relay-e2ee.ts";
import { deriveServerId } from "../../../shared/relay-server-proof.ts";
import { OFFLINE_AFTER_MS } from "../account/myPcs.ts";
import { memoryStorage, stubGlobals, withGlobals } from "../test-helpers.ts";
import type { RelayDevice, RelayDeviceStore } from "./device.ts";
import type { PcFinding as Found, ProbeTarget } from "./pcStatus.ts";
import { createPcSweep } from "./pcSweep.ts";

const RELAY_OK: Found = { kind: "answered", route: "relay", rttMs: 20 };
const LAN_OK: Found = { kind: "answered", route: "lan", rttMs: 4 };
const OFFLINE_PC: Found = { kind: "offline", reason: "pc" };
const OFFLINE_RELAY: Found = { kind: "offline", reason: "relay" };
const REFUSED: Found = { kind: "offline", reason: "refused" };

const drain = async (turns = 500): Promise<void> => { for (let i = 0; i < turns; i++) await Promise.resolve(); };

let restoreGlobals: (() => void) | undefined;
beforeEach(() => {
  const events = new EventTarget();
  restoreGlobals = stubGlobals({
    localStorage: memoryStorage(),
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
  });
});
afterEach(() => { jest.useRealTimers(); restoreGlobals?.(); restoreGlobals = undefined; });

async function savedPcs(count: number): Promise<{ devices: RelayDevice[]; ids: string[]; store: RelayDeviceStore }> {
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const devices: RelayDevice[] = Array.from({ length: count }, (_, i) => {
    const pair = generateKeyPair();
    return { server_id: deriveServerId(pair.publicKey), device_id: String(i), private_key: key.privateKey, public_spki: "fixture", label: "Phone", server_public_key: exportPublicKey(pair.publicKey), relay: "wss://relay.ovis.sh" };
  });
  const store: RelayDeviceStore = {
    list: async () => devices, get: async (id) => devices.find((d) => d.server_id === id),
    remove: async () => {}, update: async () => { throw new Error("sweep cannot change pairings"); },
  };
  return { devices, ids: devices.map((d) => d.server_id), store };
}

function heldProbe() {
  const pending: ReturnType<typeof Promise.withResolvers<Found>>[] = [];
  const checked: string[] = [];
  const waiting = new Map<number, ReturnType<typeof Promise.withResolvers<void>>>();
  const arrived = (count: number): Promise<void> => {
    if (checked.length >= count) return Promise.resolve();
    const gate = waiting.get(count) ?? Promise.withResolvers<void>();
    waiting.set(count, gate);
    return gate.promise;
  };
  const probe = async (device: ProbeTarget): Promise<Found> => {
    checked.push(device.server_id);
    const result = Promise.withResolvers<Found>();
    pending.push(result);
    waiting.get(checked.length)?.resolve();
    return result.promise;
  };
  const finish = async (index: number, found: Found) => { await arrived(index + 1); pending[index]?.resolve(found); };
  return { pending, checked, arrived, probe, finish };
}

async function setup(count: number, opts: { active?: () => boolean; redraw?: () => void; pauseOutOfSight?: boolean } = {}) {
  const pcs = await savedPcs(count);
  const held = heldProbe();
  const sweep = createPcSweep(pcs.store, { active: opts.active ?? (() => true), redraw: opts.redraw ?? (() => {}) }, { probe: held.probe, pauseOutOfSight: opts.pauseOutOfSight });
  return { ...pcs, ...held, sweep, id: pcs.ids[0] ?? "" };
}

it("limits each rotating sweep to eight PCs and two simultaneous checks, including repeated requests", async () => {
  jest.useFakeTimers();
  const { ids, pending, checked, arrived, sweep } = await setup(12);
  const first = sweep.check();
  await arrived(2);
  await sweep.check();
  expect(pending).toHaveLength(2);
  for (let wave = 0; wave < 4; wave++) {
    pending[wave * 2]?.resolve(RELAY_OK); pending[wave * 2 + 1]?.resolve(OFFLINE_PC);
    if (wave < 3) await arrived((wave + 2) * 2);
  }
  await first;
  expect(checked).toEqual(ids.slice(0, 8));
  await sweep.check();
  expect([checked.length, sweep.status.get(ids[0]!)]).toEqual([8, RELAY_OK]);
  jest.advanceTimersByTime(60_000);
  await arrived(10);
  expect(checked.slice(8)).toEqual(ids.slice(8, 10));
  for (let wave = 4; wave < 8; wave++) {
    pending[wave * 2]?.resolve(OFFLINE_PC); pending[wave * 2 + 1]?.resolve(OFFLINE_PC);
    if (wave < 7) await arrived((wave + 2) * 2);
  }
  await arrived(16);
  expect(checked.slice(8)).toEqual([...ids.slice(8), ...ids.slice(0, 4)]);
});

it("prioritizes checkOne ahead of a sweep within concurrency 2, and deduplicates concurrent checkOne calls", async () => {
  const { ids, pending, checked, arrived, finish, sweep } = await setup(12);
  const [queued, outside, extra] = [ids[7]!, ids[10]!, ids[11]!];
  const asked = sweep.checkOne(outside);
  await arrived(1);
  expect([checked, sweep.status.get(outside)]).toEqual([[outside], { kind: "checking" }]);
  const first = sweep.check();
  await arrived(2);
  expect(checked).toEqual([outside, ids[0]!]);
  const movedUp = sweep.checkOne(queued), another = sweep.checkOne(extra);
  let repeatSettled = false;
  const repeat = sweep.checkOne(outside).then(() => { repeatSettled = true; });
  await Promise.resolve();
  expect([checked.length, repeatSettled]).toEqual([2, false]);
  pending[0]?.resolve(LAN_OK);
  await arrived(3);
  expect(checked[2]).toBe(extra);
  await Promise.all([asked, repeat]);
  expect([sweep.status.get(outside), repeatSettled]).toEqual([LAN_OK, true]);
  pending[1]?.resolve(RELAY_OK);
  await arrived(4);
  expect(checked[3]).toBe(queued);
  pending[2]?.resolve(OFFLINE_PC); await another; expect(sweep.status.get(extra)).toEqual(OFFLINE_PC);
  pending[3]?.resolve(OFFLINE_PC); await movedUp; expect(sweep.status.get(queued)).toEqual(OFFLINE_PC);
  for (let turn = 4; turn < 10; turn++) await finish(turn, OFFLINE_PC);
  await first;
  expect(checked).toEqual([outside, ids[0]!, extra, queued, ...ids.slice(1, 7)]);
});

it("expires answers after 15 minutes, keeps earlier answers on relay refusal, and drops lapsed answers during refused re-checks", async () => {
  jest.useFakeTimers();
  let redraws = 0;
  const { id, arrived, finish, sweep } = await setup(1, { redraw: () => { redraws += 1; } });
  const c1 = sweep.checkOne(id); await finish(0, RELAY_OK); await c1;
  jest.advanceTimersByTime(10 * 60_000);
  const c2 = sweep.checkOne(id); await finish(1, LAN_OK); await c2;
  // immediate relay refusal keeps earlier answer
  const c3 = sweep.checkOne(id); await finish(2, OFFLINE_RELAY); await c3;
  expect(sweep.status.get(id)).toEqual(LAN_OK);
  jest.advanceTimersByTime(5 * 60_000);
  expect(sweep.status.get(id)).toEqual(LAN_OK);
  const drawn = redraws;
  jest.advanceTimersByTime(10 * 60_000);
  expect([sweep.status.has(id), redraws]).toEqual([false, drawn + 1]);

  // lapses during a re-check that the relay then refuses
  const c4 = sweep.checkOne(id); await finish(3, RELAY_OK); await c4;
  jest.advanceTimersByTime(OFFLINE_AFTER_MS - 60_000);
  const c5 = sweep.checkOne(id);
  await arrived(5);
  expect(sweep.status.get(id)).toEqual({ kind: "checking", previous: RELAY_OK });
  jest.advanceTimersByTime(60_000);
  expect(sweep.status.get(id)).toEqual({ kind: "checking" });
  await finish(4, OFFLINE_RELAY);
  await c5;
  expect(sweep.status.has(id)).toBe(false);
});

it("rotates every minute, prioritizes relay-refused PCs, and marks refused only after two consecutive refusals", async () => {
  jest.useFakeTimers();
  const { ids, store } = await savedPcs(20);
  const { checked, finish, probe } = heldProbe();
  const ends: { readonly count: number; readonly done: ReturnType<typeof Promise.withResolvers<void>> }[] = [];
  const swept = (count: number) => { const done = Promise.withResolvers<void>(); ends.push({ count, done }); return done.promise; };
  const sweep = createPcSweep(store, { active: () => true, redraw() {
    if (ids.every((id) => sweep.status.get(id)?.kind !== "checking")) for (const e of ends) if (checked.length === e.count) e.done.resolve();
  } }, { probe });
  const run = async (from: number, result: (turn: number) => Found) => {
    const done = swept(from + 8);
    for (let t = from; t < from + 8; t++) await finish(t, result(t));
    await done;
  };
  void sweep.check();
  await run(0, () => REFUSED);
  expect(ids.filter((id) => sweep.status.has(id))).toEqual([]);
  jest.advanceTimersByTime(60_000);
  await run(8, (t) => t === 8 ? REFUSED : RELAY_OK);
  expect([checked.slice(8, 16), sweep.status.get(ids[0]!)]).toEqual([ids.slice(0, 8), REFUSED]);
  for (const from of [16, 24]) { jest.advanceTimersByTime(60_000); await run(from, () => RELAY_OK); }
  expect(checked.slice(16)).toEqual([...ids.slice(8, 20), ...ids.slice(0, 4)]);
  expect(ids.filter((id) => sweep.status.get(id)?.kind === "answered")).toHaveLength(20);
});

it("sweeps every 60 s while visible and skips due sweeps while hidden until visible again", async () => {
  jest.useFakeTimers();
  const page = { visibilityState: "visible" };
  await withGlobals({ document: page }, async () => {
    const { checked, arrived, finish, sweep } = await setup(1);
    const first = sweep.check(); await finish(0, OFFLINE_PC); await first;
    jest.advanceTimersByTime(59_999); await drain(); expect(checked).toHaveLength(1);
    jest.advanceTimersByTime(1); await arrived(2);
    // minute comes due while check is in flight and page hides
    jest.advanceTimersByTime(60_000);
    page.visibilityState = "hidden";
    await finish(1, RELAY_OK);
    jest.advanceTimersByTime(180_000);
    await drain();
    expect(checked).toHaveLength(2);
    page.visibilityState = "visible";
    jest.advanceTimersByTime(60_000);
    await arrived(3);
    expect(checked).toHaveLength(3);
  });
});

it("defers a second tab's sweep when another tab swept this minute, then sweeps once that tab is gone", async () => {
  jest.useFakeTimers();
  const { ids, store } = await savedPcs(8);
  const { pending, checked, arrived, probe } = heldProbe();
  let aShown = true;
  const tabA = createPcSweep(store, { active: () => aShown, redraw() {} }, { probe });
  const tabB = createPcSweep(store, { active: () => true, redraw() {} }, { probe });
  const first = tabA.check();
  await arrived(2);
  await tabB.check();
  expect(ids.filter((id) => tabB.status.has(id))).toEqual([]);
  for (let t = 0; t < 8; t++) { pending[t]?.resolve(OFFLINE_PC); if (t + 3 <= 8) await arrived(t + 3); }
  await first;
  aShown = false;
  jest.advanceTimersByTime(60_000);
  await arrived(10);
  expect([ids.filter((id) => tabB.status.get(id)?.kind === "checking"), checked.length]).toEqual([ids, 10]);
});

it.each([false, true])("pauseOutOfSight=%s controls whether draining continues when out of sight", async (pauseOutOfSight) => {
  let shown = true;
  const { pending, checked, arrived, sweep } = await setup(4, { active: () => shown, pauseOutOfSight });
  const swept = sweep.check();
  await arrived(2);
  shown = false;
  pending[0]!.resolve(OFFLINE_PC); pending[1]!.resolve(OFFLINE_PC);
  if (pauseOutOfSight) {
    await drain(50);
    expect(checked).toHaveLength(2);
    shown = true;
    void sweep.check();
  }
  await arrived(4);
  pending[2]!.resolve(OFFLINE_PC); pending[3]!.resolve(OFFLINE_PC);
  await swept;
  expect(new Set(checked).size).toBe(4);
  if (pauseOutOfSight) expect([...sweep.status.values()].every((s) => s.kind === "offline")).toBe(true);
});

it("stops cleanly with no timers or kept answers, preserves opened-connection minute, and never hands back a later tab's minute", async () => {
  jest.useFakeTimers();
  const { devices, store } = await savedPcs(4);
  const listed = Promise.withResolvers<RelayDevice[]>();
  const h1 = heldProbe();
  const s1 = createPcSweep({ ...store, list: () => listed.promise }, { active: () => true, redraw() {} }, { probe: h1.probe });
  const p1 = s1.check();
  s1.stop();
  listed.resolve(devices);
  await p1;
  await s1.check();
  await s1.checkOne(devices[0]!.server_id);
  expect([h1.checked, s1.status.size, jest.getTimerCount(), localStorage.getItem("ovis-pc-check-cursor")]).toEqual([[], 0, 0, null]);

  // sweep that opened connections keeps the minute even when stopped; stopping clears answer timers
  localStorage.clear();
  const s2 = await setup(2);
  const p2 = s2.sweep.check();
  await s2.arrived(2);
  for (const held of s2.pending) held.resolve(RELAY_OK);
  await p2;
  s2.sweep.stop();
  expect(jest.getTimerCount()).toBe(0);
  const next = createPcSweep(s2.store, { active: () => true, redraw() {} }, { probe: s2.probe });
  await next.check();
  expect(s2.checked).toHaveLength(2);
  next.stop();

  // never hands back a later tab's minute
  localStorage.clear();
  const { devices: d3, store: st3 } = await savedPcs(2);
  const h3 = heldProbe(), l3 = Promise.withResolvers<RelayDevice[]>();
  const gone = createPcSweep({ ...st3, list: () => l3.promise }, { active: () => true, redraw() {} }, { probe: h3.probe });
  void gone.check();
  jest.advanceTimersByTime(60_000);
  const other = createPcSweep(st3, { active: () => true, redraw() {} }, { probe: h3.probe });
  void other.check();
  await h3.arrived(2);
  gone.stop(); l3.resolve(d3);
  const after = createPcSweep(st3, { active: () => true, redraw() {} }, { probe: h3.probe });
  await after.check();
  expect(h3.checked).toHaveLength(2);
  other.stop(); after.stop();
});

it.each(["stop", "pagehide"] as const)("lets the next page sweep at once when a sweep left via %s before opening a connection", async (leave) => {
  jest.useFakeTimers();
  const { devices, ids, store } = await savedPcs(2);
  const checked: string[] = [];
  const answered = { probe: async (d: ProbeTarget): Promise<Found> => { checked.push(d.server_id); return OFFLINE_PC; } };
  const listed = Promise.withResolvers<RelayDevice[]>();
  const gone = createPcSweep({ ...store, list: () => listed.promise }, { active: () => true, redraw() {} }, answered);
  const swept = gone.check();
  if (leave === "stop") gone.stop(); else globalThis.dispatchEvent(new Event("pagehide"));
  listed.resolve(devices);
  await swept;
  expect(checked).toEqual([]);
  const next = createPcSweep(store, { active: () => true, redraw() {} }, answered);
  await next.check();
  expect(checked).toEqual(ids);
  next.stop(); gone.stop();
});

it("does not bring back an answer that lapsed while the check it queued waited, when its page goes", async () => {
  jest.useFakeTimers();
  let shown = true;
  const { id, finish, sweep } = await setup(1, { active: () => shown, pauseOutOfSight: true });
  const answered = sweep.checkOne(id); await finish(0, RELAY_OK); await answered;
  shown = false;
  void sweep.check();
  for (let t = 0; t < 50 && sweep.status.get(id)?.kind !== "checking"; t++) await Promise.resolve();
  expect(sweep.status.get(id)?.kind).toBe("checking");
  jest.advanceTimersByTime(OFFLINE_AFTER_MS);
  globalThis.dispatchEvent(new Event("pagehide"));
  expect(sweep.status.has(id)).toBe(false);
  sweep.stop();
});
