import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { MAX_PINS } from "../../shared/preferences.ts";
import { PreferenceStore } from "../preferences.ts";
import { tempTracker } from "../server-test-helpers.ts";
import { bridgePins } from "./pin-label.ts";

type Held = { address: string; state: string; labels: Record<string, string>; status?: { app: string; state: string } | null };
type CallMode = "pass" | "fail" | "fail-then-hang" | "hang-fail" | "hang-pass" | "never";

const AGENT = { app: "claude-code", state: "idle" };
const PIN = { "herdr.pinned": "1" };
const term = (address: string, pinned = false, status?: Held["status"]): Held => ({
  address, state: "live", labels: pinned ? { ...PIN } : {}, ...(status === undefined ? {} : { status }),
});

function fakeCore(terminals: Held[]) {
  const written: { terminal: string; labels: Record<string, string> }[] = [];
  const state = {
    failing: false,
    early: [] as Record<string, unknown>[],
    held: null as Record<string, unknown>[] | null,
    answer: null as Promise<void> | null,
    mode: "pass" as CallMode,
    gate: Promise.withResolvers<void>(),
    reached: Promise.withResolvers<void>(),
    attempts: 0,
    onAttempt: null as ((n: number) => void) | null,
  };
  let writing = Promise.withResolvers<void>();
  let onData: ((chunk: Uint8Array) => void) | null = null;
  let onClose: (() => void) | null = null;
  let opened = Promise.withResolvers<void>();
  const tell = (ev: Record<string, unknown>) => onData?.(new TextEncoder().encode(`${JSON.stringify({ jsonrpc: "2.0", method: "event", params: ev })}\n`));

  const hc = {
    hello: async () => ({ version: "0.1.17", core: { id: "c1", name: "lab" } }),
    call: async (method: string, params: { terminal: string; labels: Record<string, string> }) => {
      if (method !== "terminal.label") throw new Error(`unexpected ${method}`);
      state.attempts += 1;
      state.onAttempt?.(state.attempts);
      if (state.mode === "never") { state.reached.resolve(); return new Promise(() => {}); }
      if (state.mode === "fail-then-hang") { state.mode = "hang-fail"; throw new Error("hc is not answering"); }
      if (state.mode === "hang-fail") { state.reached.resolve(); await state.gate.promise; throw new Error("hc is not answering"); }
      if (state.mode === "hang-pass") { state.reached.resolve(); await state.gate.promise; }
      if (state.failing || state.mode === "fail") throw new Error("hc is not answering");
      written.push(params);
      writing.resolve();
      writing = Promise.withResolvers<void>();
      const found = terminals.find((t) => t.address === params.terminal)!;
      for (const [k, v] of Object.entries(params.labels)) {
        if (v === "") delete found.labels[k]; else found.labels[k] = v;
      }
      const ev = { type: "labels", terminal: found.address, data: { labels: { ...found.labels } } };
      if (state.held) state.held.push(ev); else tell(ev);
      if (state.answer) await state.answer;
      return found;
    },
    open: async (_method: string, _params: unknown, handlers: { onData: (chunk: Uint8Array) => void; onClose: () => void }) => {
      onData = handlers.onData;
      onClose = handlers.onClose;
      for (const ev of state.early.splice(0)) tell(ev);
      const snapshot = terminals.map((t) => ({ ...t, status: t.status === undefined ? AGENT : t.status, labels: { ...t.labels } }));
      queueMicrotask(() => opened.resolve());
      return { result: { channel: 1, seq: 1, terminals: snapshot }, channel: { close: async () => {} } };
    },
  };
  const drop = () => { opened = Promise.withResolvers<void>(); onClose?.(); return opened.promise; };
  const release = () => { const held = state.held ?? []; state.held = null; for (const ev of held) tell(ev); };
  const resetGate = () => { state.gate = Promise.withResolvers<void>(); state.reached = Promise.withResolvers<void>(); };
  return { hc: hc as never, written, state, tell, drop, release, resetGate, opened: () => opened.promise, writing: () => writing.promise };
}

const tracker = tempTracker("ovis-pins-");
let cleanups: (() => void)[] = [];
afterEach(() => { for (const fn of cleanups.reverse()) fn(); cleanups = []; tracker.cleanup(); });

const store = (dir: string, pins?: string[]) => {
  const p = new PreferenceStore(dir);
  if (pins) p.set({ settings: {}, pins });
  return p;
};
const bridge = (core: ReturnType<typeof fakeCore>, preferences: Pick<PreferenceStore, "get" | "set" | "subscribe">, dir: string) => {
  const pins = bridgePins(core.hc, preferences, "local", dir, 0);
  cleanups.push(pins.stop);
  return pins;
};
const setStatus = (core: ReturnType<typeof fakeCore>, terminal: string, status: Held["status"]) => core.tell({ type: "status", terminal, data: { status } });
const setLabels = (core: ReturnType<typeof fakeCore>, terminal: string, labels: Record<string, string>) => core.tell({ type: "labels", terminal, data: { labels } });
const pendingOf = (dir: string) => JSON.parse(readFileSync(join(dir, "herdr-core-pins.json"), "utf8")).pending;
const expectRes = (pins: unknown, expectedPins: unknown, labels?: unknown, expectedLabels?: unknown, written?: unknown, expectedWritten?: unknown) => {
  expect(pins).toEqual(expectedPins);
  if (expectedLabels !== undefined) expect(labels).toEqual(expectedLabels);
  if (expectedWritten !== undefined) expect(written).toEqual(expectedWritten);
};

async function startHarness(terminals: Held[], initialPins?: string[], opts: { early?: Record<string, unknown>[] } = {}) {
  const dir = tracker.make();
  const preferences = store(dir, initialPins);
  const core = fakeCore(terminals);
  if (opts.early) core.state.early.push(...opts.early);
  const pins = bridge(core, preferences, dir);
  await core.opened();
  await pins.idle();
  return {
    dir, preferences, core, pins, terminals,
    setPins: (next: string[]) => preferences.set({ settings: {}, pins: next }),
    restart: async (newPrefs?: PreferenceStore) => {
      pins.stop();
      const nextCore = fakeCore(terminals);
      const prefs = newPrefs ?? new PreferenceStore(dir);
      const nextPins = bridge(nextCore, prefs, dir);
      await nextCore.opened();
      await nextPins.idle();
      return { core: nextCore, pins: nextPins, preferences: prefs };
    },
  };
}

describe("bridgePins", () => {
  it("merges both sides' pins on first meeting, syncs browser/app changes, and ignores other machines", async () => {
    const h = await startHarness([term("t1", true), term("t2"), term("t3")], ["local:t2", "local:workspace:s1", "remote:t9"]);
    expect(h.preferences.get().pins).toEqual(["local:t2", "local:workspace:s1", "remote:t9", "local:t1"]);
    expect(h.core.written).toEqual([{ terminal: "t2", labels: PIN }]);

    const h2 = await startHarness([term("t1", true), term("t2")], ["local:t1"]);
    h2.setPins(["local:t2"]);
    await h2.pins.idle();
    expect(h2.core.written).toEqual([{ terminal: "t1", labels: { "herdr.pinned": "" } }, { terminal: "t2", labels: PIN }]);
    setLabels(h2.core, "t2", {});
    h2.core.tell({ type: "created", terminal: "t4", data: { address: "t4", state: "live", status: AGENT, labels: PIN } });
    expect(h2.preferences.get().pins).toEqual(["local:t4"]);
    h2.preferences.set({ settings: { theme: "dark" } });
    await h2.pins.idle();
    expect(h2.core.written).toHaveLength(2);

    const h3 = await startHarness([term("t1"), term("vps/t2", true)], []);
    h3.core.tell({ type: "created", terminal: "vps/t3", data: { address: "vps/t3", state: "live", status: AGENT, labels: PIN } });
    await h3.pins.idle();
    expect(h3.preferences.get().pins).toEqual([]);
    h3.setPins(["local:t1"]);
    await h3.pins.idle();
    expect(h3.core.written).toEqual([{ terminal: "t1", labels: PIN }]);
  });

  it("keeps offline unpins, retries refused pins on reconnect, and applies early events after snapshot", async () => {
    const h = await startHarness([term("t1", true), term("t2")], ["local:t1"]);
    h.pins.stop();
    delete h.terminals[0]!.labels["herdr.pinned"];
    const prefs = new PreferenceStore(h.dir);
    prefs.set({ settings: {}, pins: ["local:t1", "local:t2"] });
    const { core: again } = await h.restart(prefs);
    expect(prefs.get().pins).toEqual(["local:t2"]);
    expect(again.written).toEqual([{ terminal: "t2", labels: PIN }]);

    const h2 = await startHarness([term("t1")], []);
    h2.core.state.failing = true;
    h2.setPins(["local:t1"]);
    await h2.pins.idle();
    h2.core.state.failing = false;
    await h2.core.drop();
    await h2.pins.idle();
    expect(h2.preferences.get().pins).toEqual(["local:t1"]);
    expect(h2.core.written).toEqual([{ terminal: "t1", labels: PIN }]);

    const h3 = await startHarness([term("t1")], [], { early: [{ type: "labels", terminal: "t1", data: { labels: PIN } }] });
    expect(h3.preferences.get().pins).toEqual(["local:t1"]);
  });

  it("respects MAX_PINS when full (both directly and after returning from shell) and takes pins once room opens", async () => {
    const full = Array.from({ length: MAX_PINS }, (_, i) => `local:workspace:w${i}`);
    const h = await startHarness([term("t1", true)], full);
    expect(h.preferences.get().pins).toHaveLength(MAX_PINS);
    expect(new PreferenceStore(h.dir).get().pins).toHaveLength(MAX_PINS);
    expect(h.core.written).toEqual([]);
    h.preferences.set({ settings: { theme: "dark" } });
    await h.pins.idle();
    expect(h.core.written).toEqual([]);
    h.setPins(full.slice(1));
    await h.pins.idle();
    expect(h.preferences.get().pins).toEqual([...full.slice(1), "local:t1"]);
    expect(h.core.written).toEqual([]);

    const partial = full.slice(0, MAX_PINS - 1);
    const h2 = await startHarness([term("t1", true)], ["local:t1"]);
    setStatus(h2.core, "t1", null);
    h2.setPins([...partial, "local:workspace:last"]);
    setStatus(h2.core, "t1", AGENT);
    h2.preferences.set({ settings: { theme: "dark" } });
    await h2.pins.idle();
    expect(h2.core.written).toEqual([]);
    h2.setPins(partial);
    await h2.pins.idle();
    expect(h2.preferences.get().pins).toEqual([...partial, "local:t1"]);
    expect(h2.core.written).toEqual([]);
  });

  it("leaves shell pins alone until an agent runs, and preserves pins across shell transitions, restarts, and disconnects", async () => {
    const h1 = await startHarness([term("t1", true, null), term("t2")], []);
    expect(h1.preferences.get().pins).toEqual([]);
    h1.setPins(["local:t2"]);
    await h1.pins.idle();
    expect(h1.core.written).toEqual([{ terminal: "t2", labels: PIN }]);
    setStatus(h1.core, "t1", AGENT);
    expect(h1.preferences.get().pins).toEqual(["local:t2", "local:t1"]);

    const h2 = await startHarness([term("t1", true), term("t2")], []);
    expect(h2.preferences.get().pins).toEqual(["local:t1"]);
    h2.core.tell({ type: "created", terminal: "t1", data: { address: "t1", state: "live", status: null, labels: PIN } });
    h2.setPins(["local:t2"]);
    await h2.pins.idle();
    expect(h2.core.written).toEqual([{ terminal: "t2", labels: PIN }]);

    const h3 = await startHarness([term("t1", true), term("t2")], ["local:t1"]);
    h3.terminals[0]!.status = null;
    const r3 = await h3.restart();
    r3.preferences.set({ settings: {}, pins: ["local:t2"] });
    await r3.pins.idle();
    setStatus(r3.core, "t1", AGENT);
    await r3.pins.idle();
    expect(r3.preferences.get().pins).toEqual(["local:t2", "local:t1"]);
    expect(r3.core.written).toEqual([{ terminal: "t2", labels: PIN }]);

    const h4 = await startHarness([term("t1", true), term("t2")], ["local:t1"]);
    setStatus(h4.core, "t1", null);
    h4.setPins(["local:t2"]);
    await h4.pins.idle();
    const r4 = await h4.restart();
    expect(new PreferenceStore(h4.dir).get().pins).toEqual(["local:t2", "local:t1"]);
    expect(r4.core.written).toEqual([]);

    const h5 = await startHarness([term("t1"), term("t2")], []);
    h5.setPins(["local:t1"]);
    await h5.pins.idle();
    h5.terminals[0]!.status = null;
    await h5.core.drop();
    h5.setPins(["local:t2"]);
    await h5.pins.idle();
    setStatus(h5.core, "t1", AGENT);
    await h5.pins.idle();
    expect(h5.preferences.get().pins).toEqual(["local:t2", "local:t1"]);
    expect(h5.core.written).toEqual([{ terminal: "t1", labels: PIN }, { terminal: "t2", labels: PIN }]);
  });

  it.each(["while Ovis was stopped", "after Ovis came back"] as const)(
    "keeps an unpin made in the Herdr app %s, of a terminal that came back a shell, once an agent runs again",
    async (when) => {
      const h = await startHarness([term("t1", true)], ["local:t1"]);
      h.terminals[0]!.status = null;
      if (when === "while Ovis was stopped") delete h.terminals[0]!.labels["herdr.pinned"];
      const r = await h.restart();
      if (when === "after Ovis came back") setLabels(r.core, "t1", {});
      setStatus(r.core, "t1", AGENT);
      await r.pins.idle();
      expect(r.preferences.get().pins).toEqual([]);
      expect(r.core.written).toEqual([]);
    },
  );

  it("handles failed unpin writes across shell return, app re-pin, and lost reply after write landed", async () => {
    const h1 = await startHarness([term("t1", true)], ["local:t1"]);
    h1.core.state.failing = true;
    h1.setPins([]);
    await h1.pins.idle();
    h1.terminals[0]!.status = null;
    await h1.core.drop();
    await h1.pins.idle();
    h1.core.state.failing = false;
    setStatus(h1.core, "t1", AGENT);
    await h1.pins.idle();
    expectRes(h1.preferences.get().pins, [], h1.terminals[0]!.labels, {}, h1.core.written, [{ terminal: "t1", labels: { "herdr.pinned": "" } }]);

    const h2 = await startHarness([term("t1", true)], ["local:t1"]);
    h2.core.state.failing = true;
    h2.setPins([]);
    await h2.pins.idle();
    setStatus(h2.core, "t1", null);
    setLabels(h2.core, "t1", {});
    setLabels(h2.core, "t1", PIN);
    h2.core.state.failing = false;
    setStatus(h2.core, "t1", AGENT);
    await h2.pins.idle();
    expectRes(h2.preferences.get().pins, ["local:t1"], undefined, undefined, h2.core.written, []);

    const h3 = await startHarness([term("t1"), term("t2")], []);
    const answer = Promise.withResolvers<void>();
    h3.core.state.answer = answer.promise;
    const reached = h3.core.writing();
    h3.setPins(["local:t1"]);
    await reached;
    h3.core.state.answer = null;
    answer.reject(new Error("reply lost"));
    await h3.pins.idle();
    setStatus(h3.core, "t1", null);
    h3.setPins(["local:t2"]);
    await h3.pins.idle();
    setStatus(h3.core, "t1", AGENT);
    await h3.pins.idle();
    expect(h3.preferences.get().pins).toEqual(["local:t2", "local:t1"]);
  });

  it.each([
    ["hangs", "hang-fail", false, false],
    ["fails and retry hangs", "fail-then-hang", false, false],
    ["hangs with shell row pruned", "hang-fail", true, false],
    ["fails and retry hangs with shell row pruned", "fail-then-hang", true, false],
    ["hangs and agent starts again before failure", "hang-fail", true, true],
  ] as [string, CallMode, boolean, boolean][])(
    "keeps a pin made again in Ovis when an unpin's write %s",
    async (_label, mode, pruneRow, restartBeforeFail) => {
      const h = await startHarness([term("t1", true), term("t2")], ["local:t1"]);
      h.core.state.mode = mode;
      h.setPins([]);
      await h.core.state.reached.promise;
      h.setPins(["local:t1"]);
      setStatus(h.core, "t1", null);
      if (pruneRow) {
        h.core.state.mode = "pass";
        h.setPins(["local:t2"]);
        if (!restartBeforeFail) h.core.state.mode = "hang-fail";
      }
      if (restartBeforeFail) setStatus(h.core, "t1", AGENT);
      h.core.state.gate.resolve();
      h.core.state.mode = "pass";
      await h.pins.idle();
      if (!pruneRow) { h.setPins(["local:t2"]); await h.pins.idle(); }
      if (!restartBeforeFail) { setStatus(h.core, "t1", AGENT); await h.pins.idle(); }
      expect(h.preferences.get().pins).toEqual(["local:t2", "local:t1"]);
      expect(h.core.written.filter((w) => w.terminal === "t1")).toEqual([]);
      if (restartBeforeFail) expect(h.terminals[0]!.labels).toEqual(PIN);
    },
  );

  it.each(["hangs", "fails and its retry hangs", "hangs while Ovis pins it again and unpins it once more"] as const)(
    "keeps an unpin made in Ovis whose write %s, failing only after the agent quit (#2787)",
    async (order) => {
      const h = await startHarness([term("t1", true)], ["local:t1"]);
      h.core.state.mode = order === "fails and its retry hangs" ? "fail-then-hang" : "hang-fail";
      h.setPins([]);
      await h.core.state.reached.promise;
      if (order === "hangs while Ovis pins it again and unpins it once more") { h.setPins(["local:t1"]); h.setPins([]); }
      setStatus(h.core, "t1", null);
      h.core.state.gate.resolve();
      await h.pins.idle();
      expect(pendingOf(h.dir)).toEqual(["c1/t1"]);
      h.core.state.mode = "pass";
      setStatus(h.core, "t1", AGENT);
      await h.pins.idle();
      expectRes(h.preferences.get().pins, [], h.terminals[0]!.labels, {}, h.core.written, [{ terminal: "t1", labels: { "herdr.pinned": "" } }]);
    },
  );

  it.each(["after", "before"] as const)(
    "keeps a pin the Herdr app made again after an Ovis unpin that landed while Ovis stopped, agent quitting %s",
    async (quit) => {
      const h = await startHarness([term("t1", true)], ["local:t1"]);
      h.core.state.mode = "never";
      h.setPins([]);
      await h.core.state.reached.promise;
      if (quit === "before") setStatus(h.core, "t1", null);
      h.terminals[0]!.status = null;
      const r = await h.restart();
      setStatus(r.core, "t1", AGENT);
      await r.pins.idle();
      expect(new PreferenceStore(h.dir).get().pins).toEqual(["local:t1"]);
      expect(r.core.written).toEqual([]);
    },
  );

  it.each(["event first", "answer first"] as const)(
    "keeps an unpin made in Ovis while its pin's write waited, when the pin lands after the agent quit (%s) (#2913)",
    async (order) => {
      const h = await startHarness([term("t1")], []);
      h.core.state.mode = "hang-pass";
      h.setPins(["local:t1"]);
      await h.core.state.reached.promise;
      h.setPins([]);
      setStatus(h.core, "t1", null);
      h.core.state.mode = "pass";
      if (order === "answer first") h.core.state.held = [];
      h.core.state.gate.resolve();
      await h.pins.idle();
      h.core.release();
      expect(pendingOf(h.dir)).toEqual(["c1/t1"]);
      setStatus(h.core, "t1", AGENT);
      await h.pins.idle();
      expectRes(h.preferences.get().pins, [], h.terminals[0]!.labels, {});
    },
  );

  it("keeps a pin made again in Ovis while its unpin waited, when the unpin lands after agent quit and prune (#2913)", async () => {
    const h = await startHarness([term("t1", true), term("t2")], ["local:t1"]);
    h.core.state.mode = "hang-pass";
    h.setPins([]);
    await h.core.state.reached.promise;
    h.setPins(["local:t1"]);
    setStatus(h.core, "t1", null);
    h.core.state.mode = "pass";
    h.setPins(["local:t2"]);
    h.core.state.gate.resolve();
    await h.pins.idle();
    setStatus(h.core, "t1", AGENT);
    await h.pins.idle();
    expectRes(h.preferences.get().pins, ["local:t2", "local:t1"], h.terminals[0]!.labels, PIN);
  });

  it.each([
    ["another label changes while its unpin waits", true, false],
    ["its pin's event comes before the agent quits", false, false],
    ["its pin's event comes before quit and restarts before agent returns", false, true],
  ] as const)("keeps Ovis's last change after the agent quit when %s (#2913)", async (_order, unpinOnly, doRestart) => {
    const h = await startHarness([term("t1", unpinOnly)], unpinOnly ? ["local:t1"] : []);
    const answer = Promise.withResolvers<void>();
    h.core.state.mode = "hang-pass";
    h.core.state.answer = answer.promise;
    if (unpinOnly) {
      h.setPins([]);
      await h.core.state.reached.promise;
      setStatus(h.core, "t1", null);
      h.terminals[0]!.labels["other"] = "x";
      setLabels(h.core, "t1", { ...h.terminals[0]!.labels });
      const wrote = h.core.writing();
      h.core.state.gate.resolve();
      await wrote;
    } else {
      h.setPins(["local:t1"]);
      await h.core.state.reached.promise;
      h.setPins([]);
      const wrote = h.core.writing();
      h.core.state.gate.resolve();
      await wrote;
      setStatus(h.core, "t1", null);
    }
    h.core.state.mode = "pass";
    answer.resolve();
    await h.pins.idle();
    h.core.state.answer = null;
    if (doRestart) {
      h.terminals[0]!.status = null;
      const r = await h.restart();
      setStatus(r.core, "t1", AGENT);
      await r.pins.idle();
      expectRes(new PreferenceStore(h.dir).get().pins, [], h.terminals[0]!.labels, {});
    } else {
      setStatus(h.core, "t1", AGENT);
      await h.pins.idle();
      expect(h.preferences.get().pins).toEqual([]);
      expect(h.terminals[0]!.labels["herdr.pinned"]).toBeUndefined();
    }
  });

  it("saves pending mark on retry after temp-file blocker, and handles event/answer ordering and concurrent app changes", async () => {
    const h1 = await startHarness([term("t1", true)], ["local:t1"]);
    const second = Promise.withResolvers<void>();
    h1.core.state.onAttempt = (n) => { if (n === 2) second.resolve(); };
    const blocker = join(h1.dir, `herdr-core-pins.json.${process.pid}.tmp`);
    mkdirSync(blocker);
    h1.core.state.failing = true;
    h1.setPins([]);
    await h1.pins.idle();
    rmSync(blocker, { recursive: true });
    await second.promise;
    await h1.pins.idle();
    h1.pins.stop();
    expect(pendingOf(h1.dir)).toEqual(["c1/t1"]);

    const h2 = await startHarness([term("t1")], []);
    h2.core.state.held = [];
    const reached = h2.core.writing();
    h2.setPins(["local:t1"]);
    await reached;
    h2.setPins([]);
    h2.core.release();
    await h2.pins.idle();
    expect(h2.preferences.get().pins).toEqual([]);
    expect(h2.core.written).toEqual([{ terminal: "t1", labels: PIN }, { terminal: "t1", labels: { "herdr.pinned": "" } }]);

    const h3 = await startHarness([term("t1"), term("t2")], []);
    setLabels(h3.core, "t1", PIN); setLabels(h3.core, "t2", PIN);
    await h3.pins.idle();
    expectRes(h3.preferences.get().pins, ["local:t1", "local:t2"], undefined, undefined, h3.core.written, []);

    const h4 = await startHarness([term("t1")], []);
    h4.core.state.held = [];
    h4.setPins(["local:t1"]); await h4.pins.idle();
    h4.setPins([]); await h4.pins.idle();
    h4.core.release(); await h4.pins.idle();
    expectRes(h4.preferences.get().pins, [], undefined, undefined, h4.core.written.map((w) => w.labels["herdr.pinned"]), ["1", ""]);

    const h5 = await startHarness([term("t1")], []);
    const answer = Promise.withResolvers<void>();
    h5.core.state.answer = answer.promise;
    const w5 = h5.core.writing();
    h5.setPins(["local:t1"]);
    await w5;
    h5.terminals[0]!.labels = {};
    setLabels(h5.core, "t1", {});
    h5.core.state.answer = null;
    answer.resolve();
    await h5.pins.idle();
    expectRes(h5.preferences.get().pins, [], h5.terminals[0]!.labels, {}, h5.core.written, [{ terminal: "t1", labels: PIN }]);

    const h6 = await startHarness([term("t1")], []);
    h6.core.state.held = [];
    const r6 = await h6.restart();
    r6.core.state.held = [];
    r6.preferences.set({ settings: {}, pins: ["local:t1"] }); await r6.pins.idle();
    r6.preferences.set({ settings: {}, pins: [] }); await r6.pins.idle();
    const heldEv = r6.core.state.held!;
    r6.core.state.held = null;
    r6.core.tell(heldEv[0]!);
    r6.pins.stop();
    h6.terminals[0]!.labels = { ...PIN };
    const r6Final = await h6.restart();
    expectRes(new PreferenceStore(h6.dir).get().pins, ["local:t1"], undefined, undefined, r6Final.core.written, []);
  });

  it("handles missing preferences.json, unshared browsers, MAX_PINS overflow on lost prefs, and flaky preference saves", async () => {
    for (const [initial, next, expectedPins, checkTheme] of [
      [[term("t1", true)], [term("t1", true)], undefined, false],
      [[term("t2", true)], [term("t1", true), term("t2", true)], ["local:t1", "local:t2"], false],
      [[term(`t${MAX_PINS}`, true)], Array.from({ length: MAX_PINS + 1 }, (_, i) => term(`t${i}`, true)), "MAX_PINS", true],
    ] as const) {
      const h = await startHarness([...initial], []);
      h.pins.stop();
      rmSync(join(h.dir, "preferences.json"), { force: true });
      const prefs = new PreferenceStore(h.dir);
      const core = fakeCore([...next]);
      const pins = bridge(core, prefs, h.dir);
      await core.opened();
      await pins.idle();
      expect(core.written).toEqual([]);
      if (expectedPins === "MAX_PINS") expect(prefs.get().pins).toHaveLength(MAX_PINS);
      else if (expectedPins) expect(prefs.get().pins).toEqual([...expectedPins]);
      if (checkTheme) { prefs.set({ settings: { theme: "dark" } }); await pins.idle(); expect(core.written).toEqual([]); }
    }

    // Flaky store: unpin and initial pin recovered once save succeeds
    for (const [startPins, initiallyFailing] of [[["local:t1"], false], [undefined, true]] as const) {
      const dir = tracker.make(), prefs = store(dir, startPins ? [...startPins] : undefined);
      const failing = { on: initiallyFailing };
      const flaky = {
        get: () => prefs.get(),
        set: (change: Parameters<PreferenceStore["set"]>[0]) => { if (failing.on && change.pins) throw new Error("disk full"); return prefs.set(change); },
        subscribe: (l: Parameters<PreferenceStore["subscribe"]>[0]) => prefs.subscribe(l),
      };
      const terminals = [term("t1", true)];
      const core = fakeCore(terminals);
      const pins = bridge(core, flaky, dir);
      await core.opened();
      await pins.idle();
      if (!initiallyFailing) {
        failing.on = true;
        terminals[0]!.labels = {};
        setLabels(core, "t1", {});
        expect(prefs.get().pins).toEqual(["local:t1"]);
      } else {
        expect(prefs.get().pins).toBeUndefined();
      }
      failing.on = false;
      prefs.set({ settings: { theme: "dark" } });
      await pins.idle();
      expect(core.written).toEqual([]);
      expect(prefs.get().pins).toEqual(initiallyFailing ? ["local:t1"] : []);
    }

    // No browser has shared its pins
    const unshared = await startHarness([term("t1")]);
    unshared.preferences.set({ settings: { theme: "dark" } });
    await unshared.pins.idle();
    expect(unshared.core.written).toEqual([]);
    expect(unshared.preferences.get().pins).toBeUndefined();
  });
});
