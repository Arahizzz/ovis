import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from "bun:test";
import { act, createElement, type ReactNode } from "react";
import { openPage, type Page } from "./page.fixture.ts";
import { withProperties } from "./test-helpers.ts";
import type { Machine } from "../../shared/machines.ts";
import type { AgentStatus, HerdrPane } from "../../shared/protocol.ts";
import machinesFixture from "../../site/demo/fixtures/machines.json";
import { type PanePresence, useSidebarActivityState, type SidebarActivity } from "./sidebarActivity.tsx";
import { loadSeen, receiveSeen, saveSeen, seenKey, SEEN_LIMIT } from "./seenFinishes.ts";
import type { SeenFinish, SeenPresentation } from "../../shared/seen.ts";
import { conversationFinishEvidence } from "./panePresentation.ts";
import { shareSeen } from "./api.ts";

const fixture: Machine[] = JSON.parse(JSON.stringify(machinesFixture.machines));
function roster(finishes: Record<string, number>, statuses: Record<string, AgentStatus> = {}, epoch: string | undefined = "server-a"): Machine[] {
  const machine = structuredClone(fixture[0]);
  if (!machine?.snapshot) throw new Error("fixture has no snapshot");
  const pane = machine.snapshot.panes[0], agent = machine.snapshot.agents[0];
  if (!pane || !agent) throw new Error("fixture has no agent pane");
  machine.snapshot.finish_epoch = epoch;
  machine.snapshot.panes = Object.entries(finishes).map(([id, finish_id]) => ({ ...pane, pane_id: id, agent_status: statuses[id] ?? "done", finish_id }));
  // Deliberately unchanged: native overrides finish without any herdr counter change.
  machine.snapshot.agents = Object.keys(finishes).map((id) => ({ ...agent, pane_id: id, agent_status: statuses[id] ?? "done", state_change_seq: 5 }));
  return [machine];
}

const httpError = (status: number, message = "restart") => Object.assign(new Error(message), { status });
const advance = (ms: number) => act(async () => { jest.advanceTimersByTime(ms); });
const flushMicrotask = () => act(async () => { await Promise.resolve(); });
const acceptAnswer = (pane: string, id = 1) => conversationFinishEvidence.accept(seenKey("local", "server-a", pane), id, {
  source: "pi-transcript", history_id: "session",
  turns: [{ role: "assistant", ts: "2026-10-19T00:00:00Z", end_ts: "2026-10-19T00:00:01Z",
    parts: [{ kind: "text", text: "Finished", phase: "final_answer" }] }],
});

async function withFetch(
  impl: (url: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  fn: (spy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>) => Promise<void>,
): Promise<void> {
  const spy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(impl, { preconnect: fetch.preconnect }));
  try { await fn(spy); } finally { spy.mockRestore(); }
}

const withSilentWarn = <T>(fn: () => T, onWarn: (...args: unknown[]) => void = () => undefined) =>
  withProperties(console, { warn: onWarn }, fn);

describe("sidebar finish acknowledgement through React effects", () => {
  let page: Page;
  const probes = new Map<number, ReactNode>();
  let nextProbe: number, visibility: DocumentVisibilityState, storageAdds: number, storageRemoves: number;
  const frontView = (): PanePresence => "front", coveredView = (): PanePresence => "covered", loadingView = (): PanePresence => "loading";
  const loading = { current: false };

  beforeEach(() => {
    page = openPage();
    probes.clear(); nextProbe = 0; visibility = "visible"; storageAdds = 0; storageRemoves = 0; loading.current = false;
    Object.defineProperty(page.window.document, "visibilityState", { configurable: true, get: () => visibility });
    const { window } = page;
    const add = window.addEventListener.bind(window), remove = window.removeEventListener.bind(window);
    Object.defineProperties(window, {
      addEventListener: { configurable: true, value: (...args: Parameters<typeof add>) => { if (args[0] === "storage") storageAdds++; add(...args); } },
      removeEventListener: { configurable: true, value: (...args: Parameters<typeof remove>) => { if (args[0] === "storage") storageRemoves++; remove(...args); } },
    });
    page.mirrorGlobals(["localStorage"]);
  });

  afterEach(async () => {
    jest.useRealTimers();
    await page.close();
  });

  const seed = (pc: string, epoch: string, pane: string, id: number, at: number) =>
    page.window.localStorage.setItem(seenKey(pc, epoch, pane), JSON.stringify({ id, at }));
  const hasKey = (key: string) => page.window.localStorage.getItem(key) !== null;

  async function storage(key: string | null, newValue: string | null, storageArea?: Storage): Promise<void> {
    await act(async () => {
      const event = new page.window.Event("storage");
      Object.defineProperties(event, { key: { value: key }, newValue: { value: newValue }, storageArea: { value: storageArea } });
      page.window.dispatchEvent(event);
    });
  }

  async function open(machines: Machine[], selected: string | null = null, covered = false, share?: (finish: SeenFinish, presented?: SeenPresentation) => Promise<void>) {
    let activity: SidebarActivity | undefined, current = machines, renders = 0;
    function Probe({ machines, selected, covered }: { machines: Machine[]; selected: string | null; covered: boolean }) {
      renders++;
      activity = useSidebarActivityState(machines, "local", selected, covered ? coveredView : loading.current ? loadingView : frontView, share);
      return null;
    }
    const key = nextProbe++;
    probes.set(key, createElement(Probe, { key, machines, selected, covered }));
    await page.render([...probes.values()]);
    const statusAt = (machineId: string, id: string, override?: Partial<HerdrPane>): AgentStatus | undefined => {
      const pane = current.find((m) => m.id === machineId)?.snapshot?.panes.find((p) => p.pane_id === id);
      if (!activity || !pane) throw new Error("probe has no pane");
      return activity.status(machineId, { ...pane, ...override });
    };
    return {
      status: (id: string, override?: Partial<HerdrPane>) => statusAt(current[0]?.id ?? "local", id, override),
      statusAt,
      async update(next: Machine[], selected: string | null = null, covered = false) {
        current = next;
        probes.set(key, createElement(Probe, { key, machines: next, selected, covered }));
        await page.render([...probes.values()]);
      },
      async unmount() { if (probes.delete(key)) await page.render([...probes.values()]); },
      get renders() { return renders; },
    };
  }

  it.each(["connecting", "reconnecting", "disconnected"] as const)(
    "keeps cached read finishes ready while %s, without marking an unseen selected pane",
    async (state) => {
      const client = await open(roster({ a: 1, b: 1 }), "a");
      const offline = roster({ a: 1, b: 1 });
      offline[0]!.state = state;
      await client.update(offline, "b");
      expect([client.status("a"), client.status("b")]).toEqual(["idle", "done"]);
      expect(loadSeen("local", "server-a")).toEqual({ a: 1 });
      const reopened = await open(offline, "b");
      expect([reopened.status("a"), reopened.status("b")]).toEqual(["idle", "done"]);
    },
  );

  it("uses the warm snapshot for multiple PCs and presentation-only updates", async () => {
    const local = roster({ a: 1, b: 1 })[0]!;
    const remoteA: Machine = { ...structuredClone(local), id: "remote-a" };
    const remoteB: Machine = { ...structuredClone(local), id: "remote-b" };
    for (const machine of [local, remoteA, remoteB]) { seed(machine.id, "server-a", "a", 1, 1); seed(machine.id, "server-a", "b", 1, 2); }
    const client = await open([local, remoteA, remoteB], "a");
    let keyCalls = 0, readCalls = 0;
    const key = localStorage.key.bind(localStorage), getItem = localStorage.getItem.bind(localStorage);
    // happy-dom's Storage ignores an assignment to a method it has: install the counters as own properties
    Object.defineProperties(localStorage, {
      key: { configurable: true, value: (index: number) => { keyCalls++; return key(index); } },
      getItem: { configurable: true, value: (name: string) => { readCalls++; return getItem(name); } },
    });
    localStorage.key(0); localStorage.getItem("probe");
    expect([keyCalls, readCalls]).toEqual([1, 1]);
    keyCalls = readCalls = 0;

    await client.update([roster({ a: 1, b: 1 }, { a: "working" })[0]!, remoteA, remoteB], "b");
    await client.update([roster({ a: 1, b: 1 })[0]!, remoteA, remoteB], "a");
    expect([keyCalls, readCalls]).toEqual([0, 0]);
    expect([client.status("a"), client.status("b")]).toEqual(["idle", "idle"]);
  });

  it("keeps the seen map identity when a repeated acknowledgement changes no value", async () => {
    seed("local", "server-a", "a", 1, 1);
    const client = await open(roster({ a: 1 }), "a");
    const before = client.renders;
    await client.update(roster({ a: 1 }), "a");
    expect(client.renders - before).toBe(1);
    expect(client.status("a")).toBe("idle");
  });

  it("publishes same-page saves to mounted consumers and owns one storage listener lifetime", async () => {
    const first = await open(roster({ a: 1 })), second = await open(roster({ a: 1 }));
    expect([storageAdds, storageRemoves]).toEqual([1, 0]);
    expect(second.status("a")).toBe("done");
    await act(async () => { saveSeen("local", "server-a", "a", 1); });
    expect(second.status("a")).toBe("idle");

    await first.unmount();
    expect(storageRemoves).toBe(0);
    await second.unmount();
    expect([storageAdds, storageRemoves]).toEqual([1, 1]);
  });

  it("keeps the global record cap without restoring evicted history on roster updates", async () => {
    for (let i = 0; i < 1900; i++) seed("local", "server-a", `p${i}`, 1, i);
    const client = await open(roster({ p0: 1 }));
    await act(async () => { for (let i = 1900; i < 2200; i++) saveSeen("remote", "server-b", `p${i}`, 1); });

    const assertEvicted = () => {
      expect(page.window.localStorage.length).toBe(SEEN_LIMIT);
      expect(hasKey(seenKey("local", "server-a", "p0"))).toBe(false);
      expect(loadSeen("local", "server-a").p0).toBeUndefined();
    };
    assertEvicted();
    await client.update(roster({ p0: 1 }, { p0: "working" }));
    assertEvicted();
  });

  it("publishes records after a later PC acknowledgement evicts an earlier PC", async () => {
    for (let i = 0; i < SEEN_LIMIT; i++) seed("remote", "server-a", `p${i}`, 1, i);
    const remote = { ...roster({ p0: 1 })[0]!, id: "remote" }, local = roster({ newest: 1 })[0]!;
    const client = await open([remote, local]);
    expect(client.statusAt("remote", "p0")).toBe("idle");

    await client.update([remote, local], "newest");
    expect(client.statusAt("remote", "p0")).toBe("done");
    expect(hasKey(seenKey("remote", "server-a", "p0"))).toBe(false);
  });

  it("updates the mounted epoch when one same-page batch contains mixed epochs for a PC", async () => {
    const client = await open(roster({ a: 1 }));
    await act(async () => { receiveSeen([{ pc: "local", epoch: "server-b", pane: "other", id: 1 }, { pc: "local", epoch: "server-a", pane: "a", id: 1 }]); });
    expect(client.status("a")).toBe("idle");
  });

  it("forgets deleted and cleared marks until their content is presented again", async () => {
    const client = await open(roster({ a: 1 }), "a");
    const key = seenKey("local", "server-a", "a");
    page.window.localStorage.removeItem(key);
    await storage(key, null);
    expect(client.status("a")).toBe("done");
    expect(loadSeen("local", "server-a")).toEqual({});

    page.window.localStorage.clear();
    await storage(null, null);
    expect(client.status("a")).toBe("done");
    expect(loadSeen("local", "server-a")).toEqual({});
    await client.unmount();
    const reopened = await open(roster({ a: 1 }));
    expect(reopened.status("a")).toBe("done");
    expect(loadSeen("local", "server-a")).toEqual({});
    await reopened.update(roster({ a: 1 }), "a");
    expect(reopened.status("a")).toBe("idle");
    expect(loadSeen("local", "server-a")).toEqual({ a: 1 });
  });

  it("keeps bounded session acknowledgements through storage access loss and rehydrates when restored", async () => {
    const client = await open(roster({ a: 1 }), "a");
    await withProperties(globalThis, { get localStorage() { throw new Error("blocked"); } }, async () => {
      await client.update(roster({ a: 2 }), "a");
      expect(client.status("a")).toBe("idle");
      expect(loadSeen("local", "server-a")).toEqual({ a: 2 });
    });
    expect(loadSeen("local", "server-a")).toEqual({ a: 2 });
    expect(JSON.parse(page.window.localStorage.getItem(seenKey("local", "server-a", "a"))!)).toMatchObject({ id: 2 });
  });

  it("keeps a newer persisted finish when an older clear event arrives", async () => {
    const client = await open(roster({ a: 1, b: 2 }), "a");
    page.window.localStorage.clear();
    await act(async () => { saveSeen("local", "server-a", "b", 2); });
    await storage(null, null, localStorage);
    expect([client.status("a"), client.status("b")]).toEqual(["done", "idle"]);
    expect(loadSeen("local", "server-a")).toEqual({ b: 2 });
  });

  it("ignores events from a different storage area", async () => {
    const client = await open(roster({ a: 1 }), "a");
    await storage(null, null, {} as Storage);
    expect(client.status("a")).toBe("idle");
    expect(loadSeen("local", "server-a")).toEqual({ a: 1 });
  });

  it("persists a session-only finish when the same storage methods recover", async () => {
    const { getItem, setItem } = localStorage;
    const blocked = () => { throw new Error("blocked"); };
    const useMethods = (g: Storage["getItem"], s: Storage["setItem"]) => Object.defineProperties(localStorage, {
      getItem: { configurable: true, value: g }, setItem: { configurable: true, value: s },
    });
    useMethods(blocked, blocked);
    const client = await open(roster({ a: 1 }), "a");
    expect(client.status("a")).toBe("idle");
    expect(getItem(seenKey("local", "server-a", "a")) !== null).toBe(false);

    useMethods(getItem, setItem);
    await client.update(roster({ a: 1 }), "a");
    expect(page.window.localStorage.getItem(seenKey("local", "server-a", "a"))).toMatch(/"id":1/);
  });

  it("tells the other browsers of a presented finish once, and again after a failed attempt", async () => {
    jest.useFakeTimers();
    const told: SeenFinish[] = [], warned: unknown[] = [];
    let reachable = false;
    await withSilentWarn(async () => {
      const client = await open(roster({ a: 1 }), "a", false, async (finish) => { told.push(finish); if (!reachable) throw new Error("offline"); });
      await flushMicrotask();
      expect(warned).toEqual(["Could not tell the other browsers about a read finish"]);
      reachable = true;
      await client.update(roster({ a: 1 }), "a");
      await client.update(roster({ a: 1 }), "a");
      expect(told).toHaveLength(1);
      await advance(1_000);
      await client.update(roster({ a: 1, b: 1 }), "b");
      const a = { pc: "local", epoch: "server-a", pane: "a", id: 1 };
      expect(told).toEqual([a, a, { ...a, pane: "b" }]);
    }, (...args) => { warned.push(args[0]); });
  });

  it.each([502, 503, "network"] as const)(
    "delivers once after backoff despite 20 roster updates when sharing fails with %s",
    async (failure) => {
      jest.useFakeTimers();
      const delivered: unknown[] = [];
      let attempts = 0;
      await withFetch(async (_url, init) => {
        if (++attempts === 1) {
          if (failure === "network") throw new TypeError("offline");
          return new Response("restart", { status: failure });
        }
        delivered.push(JSON.parse(String(init?.body)));
        return new Response(null, { status: 200 });
      }, async (post) => {
        const client = await open(roster({ a: 1 }), "a", false, shareSeen);
        for (let i = 0; i < 20; i++) await client.update(roster({ a: 1 }), "a");
        await advance(999);
        expect(attempts).toBe(1);
        await advance(1);
        await client.update(roster({ a: 1 }), "a");
        await advance(60_000);
        expect(post.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([["/api/seen", "POST"], ["/api/seen", "POST"]]);
        expect(delivered).toEqual([{ pc: "local", epoch: "server-a", pane: "a", id: 1, presented: "held" }]);
      });
    },
  );

  it("does not retry a bad request even after backoff and roster updates", async () => {
    jest.useFakeTimers();
    const told: SeenFinish[] = [];
    const client = await open(roster({ a: 1 }), "a", false, async (finish) => { told.push(finish); throw httpError(400, "invalid_finish"); });
    for (let i = 0; i < 20; i++) await client.update(roster({ a: 1 }), "a");
    await advance(60_000);
    expect(told).toHaveLength(1);
    expect(client.status("a")).toBe("idle");
  });

  it("doubles retry delays up to 30 seconds without roster-driven sends", async () => {
    jest.useFakeTimers();
    let attempts = 0;
    const client = await open(roster({ a: 1 }), "a", false, async () => { attempts++; throw httpError(503); });
    let expected = 1;
    for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
      await client.update(roster({ a: 1 }), "a");
      await advance(delay - 1);
      expect(attempts).toBe(expected);
      await advance(1);
      expect(attempts).toBe(++expected);
    }
  });

  it.each(["unmount", "epoch", "new finish"] as const)("cancels a pending retry on %s", async (retirement) => {
    jest.useFakeTimers();
    const told: SeenFinish[] = [];
    const client = await open(roster({ a: 1 }), "a", false, async (finish) => { told.push(finish); throw httpError(502); });
    await {
      unmount: () => client.unmount(),
      epoch: () => client.update(roster({ a: 1 }, {}, "server-b")),
      "new finish": () => client.update(roster({ a: 2 }), "a"),
    }[retirement]();
    await advance(1_000);
    expect(told.filter(({ id }) => id === 1)).toHaveLength(1);
  });

  it("resumes a 401 only after authentication succeeds without reloading", async () => {
    jest.useFakeTimers();
    let authenticated = false;
    const told: SeenFinish[] = [];
    await withFetch(async () => Response.json({ auth: { authenticated } }), async (health) => {
      const client = await open(roster({ a: 1 }), "a", false, async (finish) => {
        told.push(finish);
        if (!authenticated) throw httpError(401, "unauthorized");
      });
      await advance(1_000);
      await client.update(roster({ a: 1 }), "a");
      expect(told).toHaveLength(1);
      authenticated = true;
      await advance(2_000);
      await advance(60_000);
      expect(told).toHaveLength(2);
      expect(health.mock.calls.map(([url]) => url)).toEqual(["/api/health?scope=bridge", "/api/health?scope=bridge"]);
    });
  });

  it("does not send again a finish the server answered with an error", async () => {
    const told: SeenFinish[] = [];
    await withSilentWarn(async () => {
      const client = await open(roster({ a: 1 }), "a", false, async (finish) => { told.push(finish); throw httpError(500, "seen_unwritable"); });
      await flushMicrotask();
      await client.update(roster({ a: 1 }), "a");
      await client.update(roster({ a: 1 }), "a");
      expect(told).toHaveLength(1);
    });
  });

  const enqueue100 = async (share: (finish: SeenFinish) => Promise<void>) => {
    const client = await open(roster({ p0: 1 }), "p0", false, share);
    for (let i = 1; i < 100; i++) await client.update(roster({ [`p${i}`]: 1 }), `p${i}`);
    return client;
  };

  it("uses one health request per backoff window for 100 unauthorized finishes", async () => {
    jest.useFakeTimers();
    await withFetch(async () => Response.json({ auth: { authenticated: false } }), async (health) => {
      await enqueue100(async () => { throw httpError(401, "unauthorized"); });
      let windows = 0;
      for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
        await advance(delay);
        expect(health.mock.calls.map(([url]) => url)).toEqual(Array.from({ length: ++windows }, () => "/api/health?scope=bridge"));
      }
    });
  });

  it("sends each of 100 paused finishes once after one successful auth observation", async () => {
    jest.useFakeTimers();
    let authenticated = false;
    const delivered: SeenFinish[] = [];
    await withFetch(async () => Response.json({ auth: { authenticated } }), async (health) => {
      const client = await enqueue100(async (finish) => {
        if (!authenticated) throw httpError(401, "unauthorized");
        delivered.push(finish);
      });
      await advance(1_000);
      authenticated = true;
      await advance(2_000);
      for (let i = 0; i < 100; i++) await client.update(roster({ p99: 1 }), "p99");
      await advance(60_000);
      expect(delivered).toHaveLength(100);
      expect(delivered.map(({ pane }) => pane).sort()).toEqual(Array.from({ length: 100 }, (_, i) => `p${i}`).sort());
      expect(health).toHaveBeenCalledTimes(2);
    });
  });

  it.each([503, "network"] as const)(
    "bounds %s outage retries independently of 100 pending finishes and drains on recovery",
    async (failure) => {
      jest.useFakeTimers();
      let available = false, attempts = 0;
      const delivered: SeenFinish[] = [];
      const client = await enqueue100(async (finish) => {
        attempts++;
        if (!available) throw failure === "network" ? new TypeError("offline") : httpError(failure);
        delivered.push(finish);
      });
      const initial = attempts;
      expect(initial).toBe(1);
      let windows = 0;
      for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000]) {
        for (let i = 0; i < 20; i++) await client.update(roster({ p99: 1 }), "p99");
        await advance(delay);
        expect(attempts - initial).toBe(++windows);
      }
      available = true;
      await advance(30_000);
      await advance(60_000);
      expect(delivered).toHaveLength(100);
      expect(new Set(delivered.map(({ pane }) => pane)).size).toBe(100);
      expect(attempts).toBe(initial + windows + 100);
    },
  );

  it("does not duplicate an in-flight auth probe or resume shares after unmount", async () => {
    jest.useFakeTimers();
    const reply = Promise.withResolvers<Response>();
    let attempts = 0;
    await withFetch(() => reply.promise, async (health) => {
      const client = await enqueue100(async () => { attempts++; throw httpError(401, "unauthorized"); });
      await advance(1_000);
      await advance(60_000);
      await client.update(roster({ p99: 1 }), "p99");
      await client.unmount();
      await act(async () => { reply.resolve(Response.json({ auth: { authenticated: true } })); });
      await advance(60_000);
      expect(health).toHaveBeenCalledTimes(1);
      expect(attempts).toBe(1);
    });
  });

  const ab = (a: number, b = 1) => roster({ a, b }, { b: "working" });

  it("says whether a shared finish's pane just came into view, and tells a held finish again when the pane is shown again", async () => {
    const told: [number, string | undefined][] = [];
    const client = await open(ab(1), "a", false, async (f, p) => { told.push([f.id, p]); });
    for (const [m, sel, cov] of [
      [ab(2), "a"], [ab(2), "b"], [ab(2), "a"], [ab(2), "b"], [ab(2), "a"],
    ] as [Machine[], string, boolean?][]) await client.update(m, sel, cov);
    loading.current = true; await client.update(ab(3), "a");
    loading.current = false; await client.update(ab(3), "a");
    const away = ab(4); away[0]!.state = "reconnecting";
    await client.update(away, "a");
    await client.update(ab(4), "a");
    await client.update(roster({ a: 4, b: 5 }), "b", true);
    await client.update(roster({ a: 4, b: 5 }), "b");
    await client.update(roster({ a: 4, b: 6 }), "b", true);
    await client.update(roster({ a: 4, b: 6 }), "b");
    expect(told).toEqual([[1, "new"], [2, "held"], [2, "new"], [3, "held"], [4, "held"], [5, "new"], [6, "new"]]);
  });

  it("tells a return made while a held share is in flight as a look right away, once", async () => {
    const told: [number, string | undefined][] = [];
    const pending = Promise.withResolvers<void>();
    const client = await open(ab(1), "a", false, (f, p) => { told.push([f.id, p]); return f.id === 2 ? pending.promise : Promise.resolve(); });
    await client.update(ab(2), "a");
    await client.update(ab(2), "b");
    await client.update(ab(2), "a");
    expect(told).toEqual([[1, "new"], [2, "held"], [2, "new"]]);
    await act(async () => { pending.resolve(); await pending.promise; });
    expect(told).toEqual([[1, "new"], [2, "held"], [2, "new"]]);
    await client.update(ab(2), "b");
    await client.update(ab(2), "a");
    expect(told).toEqual([[1, "new"], [2, "held"], [2, "new"]]);
  });

  it("tells a return made while its held share waits for a retry as a look right away", async () => {
    jest.useFakeTimers();
    const told: [number, string | undefined][] = [];
    let failed = false;
    await withSilentWarn(async () => {
      const client = await open(ab(1), "a", false, async (f, p) => {
        told.push([f.id, p]);
        if (f.id === 2 && !failed) { failed = true; throw httpError(503); }
      });
      await client.update(ab(2), "a");
      expect(told).toEqual([[1, "new"], [2, "held"]]);
      await client.update(ab(2), "b");
      await client.update(ab(2), "a");
      expect(told).toEqual([[1, "new"], [2, "held"], [2, "new"]]);
      await advance(60_000);
      expect(told).toEqual([[1, "new"], [2, "held"], [2, "new"]]);
    });
  });

  it("tells a return as a look right away while another pane's share waits for a retry", async () => {
    jest.useFakeTimers();
    const told: [string, number, string | undefined][] = [];
    let failed = false;
    await withSilentWarn(async () => {
      const client = await open(roster({ a: 1, c: 1 }), "a", false, async (f, p) => {
        told.push([f.pane, f.id, p]);
        if (f.pane === "c" && !failed) { failed = true; throw httpError(503); }
      });
      await client.update(roster({ a: 2, c: 1 }), "a");
      await client.update(roster({ a: 2, c: 1 }), "c");
      expect(told).toEqual([["a", 1, "new"], ["a", 2, "held"], ["c", 1, "new"]]);
      await client.update(roster({ a: 2, c: 1 }), "a");
      expect(told).toEqual([["a", 1, "new"], ["a", 2, "held"], ["c", 1, "new"], ["a", 2, "new"]]);
      await advance(60_000);
      expect(told).toEqual([["a", 1, "new"], ["a", 2, "held"], ["c", 1, "new"], ["a", 2, "new"], ["c", 1, "held"]]);
    });
  });

  it("keeps a finish told as a look when its answer upgrade is shared as held", async () => {
    const told: [number, string | undefined, boolean][] = [];
    const pane = "proof-upgrade-told", pair = () => roster({ [pane]: 1, b: 1 }, { b: "working" });
    const client = await open(pair(), pane, false, async (f, p) => { told.push([f.id, p, f.answer !== undefined]); });
    expect(acceptAnswer(pane)).toBe(true);
    await client.update(pair(), pane);
    await client.update(pair(), "b");
    await client.update(pair(), pane);
    expect(told).toEqual([[1, "new", false], [1, "held", true]]);
  });

  it("keeps a look that answers after its answer upgrade answered first", async () => {
    const told: [number, string | undefined, boolean][] = [];
    const pending = Promise.withResolvers<void>();
    const pane = "proof-upgrade-in-flight", pair = () => roster({ [pane]: 1, b: 1 }, { b: "working" });
    const client = await open(pair(), pane, false, (f, p) => {
      told.push([f.id, p, f.answer !== undefined]);
      return f.answer === undefined ? pending.promise : Promise.resolve();
    });
    expect(acceptAnswer(pane)).toBe(true);
    await client.update(pair(), pane);
    await act(async () => { pending.resolve(); await pending.promise; });
    await client.update(pair(), "b");
    await client.update(pair(), pane);
    expect(told).toEqual([[1, "new", false], [1, "held", true]]);
  });

  it("tells a return as a look while the look in flight at its answer upgrade then fails", async () => {
    const told: [number, string | undefined, boolean][] = [];
    const pending = Promise.withResolvers<void>();
    const pane = "proof-upgrade-lost-look", pair = () => roster({ [pane]: 1, b: 1 }, { b: "working" });
    await withSilentWarn(async () => {
      const client = await open(pair(), pane, false, (f, p) => {
        told.push([f.id, p, f.answer !== undefined]);
        return f.answer === undefined ? pending.promise : Promise.resolve();
      });
      expect(acceptAnswer(pane)).toBe(true);
      await client.update(pair(), pane);
      await client.update(pair(), "b");
      await client.update(pair(), pane);
      await act(async () => { pending.reject(new TypeError("offline")); await pending.promise.catch(() => undefined); });
      await client.update(pair(), pane);
      expect(told).toEqual([[1, "new", false], [1, "held", true], [1, "new", true]]);
    });
  });

  it("upgrades a shared finish when its same-ID answer fingerprint becomes available", async () => {
    const told: SeenFinish[] = [], pane = "proof-upgrade";
    const client = await open(roster({ [pane]: 1 }), pane, false, async (f) => { told.push(f); });
    expect(told).toEqual([{ pc: "local", epoch: "server-a", pane, id: 1 }]);
    expect(acceptAnswer(pane)).toBe(true);
    await client.update(roster({ [pane]: 1 }), pane);
    expect(told).toHaveLength(2);
    expect(told[1]).toMatchObject({ pane, id: 1, answer: expect.any(String) });
  });

  it("retries a failed share once, with the answer fingerprint that arrived before the retry", async () => {
    jest.useFakeTimers();
    const pane = "proof-late-answer", told: SeenFinish[] = [];
    const client = await open(roster({ [pane]: 1 }), pane, false, async (f) => {
      told.push(f);
      if (told.length === 1) throw httpError(503);
    });
    expect(told).toEqual([{ pc: "local", epoch: "server-a", pane, id: 1 }]);
    expect(acceptAnswer(pane)).toBe(true);
    await client.update(roster({ [pane]: 1 }), pane);
    expect(told).toHaveLength(1);
    await advance(1_000);
    await advance(60_000);
    expect(told).toHaveLength(2);
    expect(told[1]).toMatchObject({ pane, id: 1, answer: expect.any(String) });
  });

  it("does not let a late network rejection erase a newer share, and bounds share retention", async () => {
    const told: SeenFinish[] = [];
    let rejectFirst!: (error: Error) => void, resolveLatest!: () => void;
    await withSilentWarn(async () => {
      const client = await open(roster({ a: 1 }), "a", false, (finish) => {
        told.push(finish);
        return new Promise<void>((resolve, reject) => { if (finish.id === 1) rejectFirst = reject; else resolveLatest = resolve; });
      });
      await client.update(roster({ a: 2 }), "a");
      rejectFirst(new Error("offline"));
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      await client.update(roster({ a: 2 }), "a");
      expect(told.map(({ id }) => id)).toEqual([1, 2]);
      resolveLatest();
      await flushMicrotask();
    });

    const bounded: SeenFinish[] = [];
    const client = await open(roster({ p0: 1 }), "p0", false, async (f) => { bounded.push(f); });
    for (let i = 1; i <= SEEN_LIMIT; i++) await client.update(roster({ [`p${i}`]: 1 }), `p${i}`);
    await client.update(roster({ p0: 1 }), "p0");
    expect(bounded).toHaveLength(SEEN_LIMIT + 2);
    expect(bounded.at(-1)?.pane).toBe("p0");
  });

  it("keeps one latest share per pane through more turns than the history limit", async () => {
    const told: SeenFinish[] = [];
    const client = await open(roster({ kept: 1 }), "kept", false, async (f) => { told.push(f); });
    for (let id = 1; id <= SEEN_LIMIT + 1; id++) await client.update(roster({ active: id }), "active");
    await client.update(roster({ kept: 1 }), "kept");
    await client.update(roster({ active: 1 }), "active");
    expect(told.filter(({ pane }) => pane === "kept")).toHaveLength(1);
    expect(told.filter(({ pane }) => pane === "active")).toHaveLength(SEEN_LIMIT + 1);
    expect(loadSeen("local", "server-a").active).toBe(SEEN_LIMIT + 1);
  });

  it("draws a finish another browser of the server presented as ready, and never steps it back", async () => {
    const client = await open(roster({ a: 2, b: 1 }));
    expect([client.status("a"), client.status("b")]).toEqual(["done", "done"]);
    await act(async () => { receiveSeen([{ pc: "local", epoch: "server-a", pane: "a", id: 2, answer: "proof" }]); });
    expect([client.status("a"), client.status("b")]).toEqual(["idle", "done"]);
    await act(async () => { receiveSeen([{ pc: "local", epoch: "server-a", pane: "a", id: 1 }, { pc: "local", epoch: "server-b", pane: "b", id: 1 }]); });
    expect([client.status("a"), client.status("b")]).toEqual(["idle", "done"]);
    expect(JSON.parse(page.window.localStorage.getItem(seenKey("local", "server-a", "a"))!)).toMatchObject({ id: 2, answer: "proof" });
  });

  it("does not scan unrelated storage on repeated or new acknowledgement", async () => {
    const client = await open(roster({ a: 1 }), "a");
    let unrelatedReads = 0;
    const read = localStorage.getItem, key = seenKey("remote", "server-b", "other");
    seed("remote", "server-b", "other", 4, 1);
    Object.defineProperty(localStorage, "getItem", { configurable: true, value: (name: string) => { if (name === key) unrelatedReads++; return Reflect.apply(read, localStorage, [name]); } });
    localStorage.getItem(key);
    expect(unrelatedReads).toBe(1);
    unrelatedReads = 0;
    await client.update(roster({ a: 1 }), "a");
    expect(unrelatedReads).toBe(0);
    await client.update(roster({ a: 2 }), "a");
    expect(unrelatedReads).toBe(0);
  });

  it("does not mark WORKING; a later native DONE with unchanged herdr seq keeps its dot", async () => {
    const client = await open(roster({ a: 1 }, { a: "working" }), "a");
    expect(loadSeen("local", "server-a")).toEqual({});
    await client.update(roster({ a: 2 }));
    expect(client.status("a")).toBe("done");
  });

  it("keeps a later unseen finish after opening an earlier finish", async () => {
    const client = await open(roster({ a: 1 }), "a");
    expect(client.status("a")).toBe("idle");
    await client.update(roster({ a: 1 }, { a: "working" }));
    await client.update(roster({ a: 2 }));
    expect(client.status("a")).toBe("done");
  });

  it("does not mark a finish under an overlay, but marks when uncovered", async () => {
    const client = await open(roster({ a: 0 }, { a: "working" }), "a", true);
    await client.update(roster({ a: 1 }), "a", true);
    expect(client.status("a")).toBe("done");
    expect(loadSeen("local", "server-a")).toEqual({});
    await client.update(roster({ a: 1 }), "a");
    expect(client.status("a")).toBe("idle");
  });

  it("does not acknowledge background work while the underlying status is DONE", async () => {
    const machines = roster({ a: 1 });
    machines[0]!.snapshot!.panes[0]!.background_wait = true;
    const client = await open(machines, "a");
    expect(client.status("a")).toBe("waiting");
    expect(loadSeen("local", "server-a")).toEqual({});
    await client.update(roster({ a: 1 }));
    expect(client.status("a")).toBe("done");
  });

  it("does not cache a retired epoch's scope again while it retires", async () => {
    const client = await open(roster({ a: 1 }, {}, "retire-1"), "a");
    const set = Map.prototype.set;
    let cached: unknown[] = [];
    const spy = spyOn(Map.prototype, "set").mockImplementation(function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
      if (value && typeof value === "object" && !Object.hasOwn(value, "epoch")) cached.push(key);
      return set.call(this, key, value);
    });
    try {
      for (let epoch = 2; epoch <= 4; epoch++) {
        cached = [];
        await client.update(roster({ a: 1 }, {}, `retire-${epoch}`), "a");
        expect(cached).not.toContain(JSON.stringify(["local", `retire-${epoch - 1}`]));
        expect(client.status("a")).toBe("idle");
      }
    } finally { spy.mockRestore(); }
  });

  it("drops the prior epoch even if pane IDs and finish counters are identical", async () => {
    const client = await open(roster({ a: 1 }), "a");
    await client.update(roster({ a: 1 }, {}, "server-b"));
    expect(client.status("a")).toBe("done");
    expect(loadSeen("local", "server-a")).toEqual({});
  });

  it("never restores an old tab's mark into a new epoch", async () => {
    const stale = await open(roster({ a: 1, b: 1 }), "a"), fresh = await open(roster({ a: 1, b: 1 }));
    await fresh.update(roster({ a: 1, b: 1 }, {}, "server-b"), "b");
    await stale.update(roster({ a: 1, b: 1 }), "b");
    const reload = await open(roster({ a: 1, b: 1 }, {}, "server-b"));
    expect([reload.status("a"), reload.status("b")]).toEqual(["done", "idle"]);
  });

  it("keeps another tab's new-pane marks when this tab has an older roster", async () => {
    const stale = await open(roster({ a: 1 }));
    await open(roster({ a: 1, c: 3 }), "c");
    await stale.update(roster({ a: 1 }), "a");
    expect(loadSeen("local", "server-a")).toEqual({ a: 1, c: 3 });
  });

  it("does not mistake an older initial roster or lower herdr seq for a restart", async () => {
    saveSeen("local", "server-a", "a", 4);
    const stale = await open(roster({ a: 1 }));
    expect(loadSeen("local", "server-a")).toEqual({ a: 4 });
    await stale.update(roster({ a: 4 }));
    expect(stale.status("a")).toBe("idle");
  });

  it("does not let an older initial epoch delete a newer tab's marks", async () => {
    saveSeen("local", "server-b", "b", 2);
    await open(roster({ a: 1 }, {}, "server-a"), "a");
    expect(loadSeen("local", "server-b")).toEqual({ b: 2 });
  });

  it("persists independent pane writes even with both reads before either write", () => {
    expect([loadSeen("local", "server-a"), loadSeen("local", "server-a")]).toEqual([{}, {}]);
    saveSeen("local", "server-a", "a", 1);
    saveSeen("local", "server-a", "b", 2);
    expect(loadSeen("local", "server-a")).toEqual({ a: 1, b: 2 });
  });

  it("updates another mounted tab on storage events and repairs a lower same-pane race", async () => {
    const client = await open(roster({ a: 4 }));
    const key = seenKey("local", "server-a", "a");
    seed("local", "server-a", "a", 4, 1);
    seed("local", "server-a", "a", 2, 2);
    await storage(key, JSON.stringify({ id: 4, at: 1 }));
    expect(loadSeen("local", "server-a")).toEqual({ a: 4 });
    expect(client.status("a")).toBe("idle");
  });

  it("marks only a visible page and a connected, actually rendered pane", async () => {
    visibility = "hidden";
    const client = await open(roster({ a: 1 }), "a");
    expect(client.status("a")).toBe("done");
    await act(async () => { visibility = "visible"; page.window.document.dispatchEvent(new page.window.Event("visibilitychange")); });
    expect(client.status("a")).toBe("idle");
    const absent = await open(roster({ b: 1 }), "not-rendered");
    expect(absent.status("b")).toBe("done");
    await absent.update(roster({ b: 1 }).map((m) => ({ ...m, state: "disconnected" })), "b");
    expect(absent.status("b")).toBe("done");
  });

  it("does not resurrect a deleted key when a previously queued write event arrives", async () => {
    const client = await open(roster({ a: 1 }), "a");
    await client.update(roster({ a: 1 }));
    const key = seenKey("local", "server-a", "a");
    page.window.localStorage.removeItem(key);
    await storage(key, JSON.stringify({ id: 1, at: 1 }));
    expect(hasKey(key)).toBe(false);
    expect(client.status("a")).toBe("done");
    expect(loadSeen("local", "server-a")).toEqual({});
  });

  it("leaves older bridges without an epoch or finish ID always unread", async () => {
    const noEpoch = roster({ a: 1 });
    delete noEpoch[0]!.snapshot!.finish_epoch;
    expect((await open(noEpoch, "a")).status("a")).toBe("done");
    const noId = roster({ a: 1 });
    delete noId[0]!.snapshot!.panes[0]!.finish_id;
    expect((await open(noId, "a")).status("a")).toBe("done");
  });

  it("removes old-format records and caps keys oldest first, never by a roster", () => {
    page.window.localStorage.setItem("ovis:seen:local", '{"a":5}');
    page.window.localStorage.setItem("ovis:settings", "{}");
    for (let i = 0; i <= SEEN_LIMIT; i++) seed("local", "server-a", `p${i}`, 1, i);
    loadSeen("local", "server-a");
    expect(hasKey("ovis:seen:local")).toBe(false);
    expect(hasKey(seenKey("local", "server-a", "p0"))).toBe(false);
    expect(hasKey(seenKey("local", "server-a", `p${SEEN_LIMIT}`))).toBe(true);
    expect(page.window.localStorage.getItem("ovis:settings")).toBe("{}");
  });
});
