import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { exportAccountKey, newRecordId, signSafetyRecord } from "../shared/account-records.ts";
import type { Machine, MachineEvent } from "../shared/machines.ts";
import { handleMachineRequest, machineEventsClock, machineEventsQueuedBytes } from "./machine-api.ts";
import type { MachineManager } from "./machines.ts";
import { withTempDir, withTestServer } from "./server-test-helpers.ts";

const STREAM_BYTES = 4 * 1024 * 1024, TOTAL_BYTES = 32 * 1024 * 1024, CEILING_BYTES = 64 * 1024 * 1024, STALL_MS = 30_000;
const endpointManager = (url: string) => ({ endpoint: (id: string) => (id === "desk" ? { url, token: "target" } : undefined), trackTerminal: () => () => {} }) as unknown as MachineManager;

const sendRecords = (
  manager: MachineManager,
  opts: { method?: string; suffix?: string; origin?: string; readOnly?: boolean; owner?: boolean; release?: boolean; body?: unknown; auth?: string } = {},
) => handleMachineRequest(new Request(`https://app.example/api/machines/desk/${opts.suffix ?? "account/records"}`, {
  method: opts.method ?? "POST",
  headers: { origin: opts.origin ?? "https://app.example", "x-herdr-machine": "1", "content-type": "application/json", ...(opts.auth ? { authorization: opts.auth } : {}) },
  body: (opts.method ?? "POST") === "GET" ? undefined : JSON.stringify(opts.body ?? { records: [] }),
}), manager, undefined, undefined, opts.readOnly ?? false, undefined, undefined, undefined, undefined, opts.owner ?? true, opts.release ?? true);

it("T60: the machine router forwards only the records POST with the target PC credential", async () => {
  const calls: { method: string; path: string; authorization: string | null; body: unknown }[] = [];
  using target = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    calls.push({ method: req.method, path: new URL(req.url).pathname, authorization: req.headers.get("authorization"), body: await req.json() });
    return Response.json({ receipts: [] });
  } });
  const manager = endpointManager(target.url.origin), body = { records: [{ kind: "block", id: "signed-id" }] }, auth = "Bearer caller";
  for (const [opts, expected] of [
    [{ origin: "https://other.example" }, 403], [{ readOnly: true }, 403], [{ method: "GET" }, 404], [{ suffix: "account/records/extra" }, 403], [{ owner: false }, 403],
  ] as const) expect((await sendRecords(manager, { ...opts, body, auth })).status).toBe(expected);
  expect(calls).toEqual([]);
  expect((await sendRecords(manager, { body, auth })).status).toBe(200);
  expect(calls).toEqual([{ method: "POST", path: "/api/account/records", authorization: "Bearer target", body }]);
});

it("G5: with the account release off, an owner's roster records POST is refused as on main and nothing is forwarded", async () => {
  let forwarded = 0;
  using target = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { forwarded++; return Response.json({ results: [] }); } });
  const response = await sendRecords(endpointManager(target.url.origin), { release: false });
  expect([response.status, ((await response.json()) as { error: { code: string } }).error.code, forwarded]).toEqual([403, "forbidden", 0]);
});

it("T60: a signed roster block passes the receiving PC's real account route", async () => {
  const account = "acct_1";
  const member = async (i: number) => {
    const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
    const spki = await exportAccountKey(keys.publicKey), at = `2026-10-0${i + 1}T00:00:00.000Z`;
    return { id: `member-${i}`, keys, spki, row: { id: `member-${i}`, relay_public_key: spki, account, linked_at: at, created_at: at, label: `Phone ${i}`, role: "drive", token_hash: String(i).repeat(64), last_seen_at: null } };
  };
  const [signer, blocked] = [await member(0), await member(1)];
  await withTempDir("ovis-roster-block-", async (stateDir) => {
    writeFileSync(join(stateDir, "devices.json"), JSON.stringify({ gate_closed_at: signer.row.created_at, devices: [signer.row, blocked.row] }), { mode: 0o600 });
    await withTestServer({ stateDir, token: "target", sidecar: false, machines: false, tailscaleOwner: null, accountOpensAll: true }, async ({ server: seeded, baseUrl }) => {
      const { devices } = seeded.context.services;
      seeded.context.services.catchUp?.wholeRead();
      const record = await signSafetyRecord({ v: 1, kind: "block", account, target: blocked.spki, target_no: 2, signer: signer.spki, signer_no: 1, signed_at: new Date().toISOString(), nonce: newRecordId() }, signer.keys.privateKey);
      const response = await sendRecords(endpointManager(baseUrl), { body: { records: [record] } });
      expect({ status: response.status, body: await response.json() }).toEqual({
        status: 200,
        body: "applyBlock" in devices ? { results: [], receipts: [{ id: record.id, outcome: "applied", n: 1 }] } : { results: [{ id: record.id, outcome: "refused", code: "record_invalid" }] },
      });
      expect(devices.has(blocked.id)).toBe(!("applyBlock" in devices));
    });
  });
});

const realNow = machineEventsClock.now;
let clock = 0;
beforeEach(() => { clock = 0; machineEventsClock.now = () => clock; });
afterEach(() => { machineEventsClock.now = realNow; });

const status = (i: number): MachineEvent => ({ type: "machine-message", machine_id: "local", message: { type: "pane-status", pane_id: `p${i}`, agent_status: "working", finish_epoch: "e", finish_id: 0 } });
const large = (bytes: number): MachineEvent => ({ type: "machine-message", machine_id: "local", message: { type: "pane-status", pane_id: "x".repeat(bytes), agent_status: "idle", finish_epoch: "e", finish_id: 0 } });
const STATUS_BYTES = `data: ${JSON.stringify(status(0))}\n\n`.length;
const mib = (n: number) => Math.floor(n * 1024 * 1024 / STATUS_BYTES);

function managerStandIn() {
  const listeners = new Set<(event: MachineEvent) => void>();
  const manager = { subscribe: (l: (e: MachineEvent) => void) => { listeners.add(l); return () => { listeners.delete(l); }; }, ownWindowDrives: () => false } as unknown as MachineManager;
  return {
    manager,
    emit: (e: MachineEvent) => { for (const l of [...listeners]) l(e); },
    emitN: (count: number, factory: (i: number) => MachineEvent = () => status(0)) => { for (let i = 0; i < count; i++) for (const l of [...listeners]) l(factory(i)); },
    listening: () => listeners.size,
    newest: () => { const l = [...listeners].at(-1); return () => l !== undefined && listeners.has(l); },
    group: () => { const now = [...listeners]; return () => now.filter((l) => listeners.has(l)).length; },
  };
}

async function open(manager: MachineManager, onRevoke?: (end: () => void) => () => void) {
  const abort = new AbortController();
  const reader = (await handleMachineRequest(new Request("http://127.0.0.1:7317/api/machines/events", { signal: abort.signal }), manager, onRevoke)).body!.getReader();
  const decoder = new TextDecoder(), events: MachineEvent[] = [];
  let buffer = "";
  const readUntil = async (count: number): Promise<"open" | "ended" | "failed"> => {
    while (events.length < count) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try { chunk = await reader.read(); } catch { return "failed"; }
      if (chunk.done) return "ended";
      buffer += decoder.decode(chunk.value, { stream: true });
      for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
        const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
        if (frame.startsWith("data: ")) events.push(JSON.parse(frame.slice(6)) as MachineEvent);
      }
    }
    return "open";
  };
  return { events, readUntil, close: async () => { abort.abort(); await reader.cancel().catch(() => undefined); }, leave: () => abort.abort() };
}

type OpenedStream = Awaited<ReturnType<typeof open>>;
async function withStreams<T>(manager: MachineManager, count: number, fn: (streams: OpenedStream[]) => Promise<T>, onRevoke?: (end: () => void) => () => void): Promise<T> {
  const streams = await Promise.all(Array.from({ length: count }, () => open(manager, onRevoke)));
  try { return await fn(streams); } finally { await Promise.all(streams.map((s) => s.close())); }
}

describe("the machine events stream", () => {
  it("keeps a browser that reads on through a burst of status frames written before it caught up", async () => {
    const { manager, emit, emitN } = managerStandIn();
    await withStreams(manager, 1, async ([stream]) => {
      emitN(300, status);
      expect(await stream!.readUntil(300)).toBe("open");
      expect(stream!.events.map((e) => (e.type === "machine-message" && e.message.type === "pane-status" ? e.message.pane_id : null))).toEqual(Array.from({ length: 300 }, (_, i) => `p${i}`));
      emit(status(300));
      expect(await stream!.readUntil(301)).toBe("open");
    });
  });

  it.each([["past its own 4 MiB allowance", STREAM_BYTES + 1024, true], ["larger than every stream's 32 MiB budget", TOTAL_BYTES + 1024 * 1024, false]] as const)(
    "keeps a stream open after a large roster frame (%s)",
    async (_label, size, extra) => {
      const { manager, emit, emitN } = managerStandIn();
      await withStreams(manager, 1, async ([stream]) => {
        emit(large(size)); emitN(20, status);
        expect(await stream!.readUntil(21)).toBe("open");
        if (extra) { emit(status(20)); expect(await stream!.readUntil(22)).toBe("open"); }
      });
    },
  );

  it("gives seven browsers opening together a 5,000-pane roster each, ending none of them", async () => {
    const { manager, emit, listening } = managerStandIn();
    await withStreams(manager, 7, async (streams) => {
      emit(large(5_339_058)); emit(status(0));
      expect(listening()).toBe(7);
      for (const s of streams) expect(await s.readUntil(2)).toBe("open");
    });
  });

  it("ends a revoked device's stream cleanly while it keeps up, and drops what waits for one that stopped reading", async () => {
    const { manager, emit, emitN } = managerStandIn(), revokes: (() => void)[] = [];
    await withStreams(manager, 2, async ([reading, stalled]) => {
      emit(status(0)); expect(await reading!.readUntil(1)).toBe("open");
      emitN(99, (i) => status(i + 1)); expect(await reading!.readUntil(100)).toBe("open");
      for (const r of revokes) r();
      expect([await reading!.readUntil(101), await stalled!.readUntil(1)]).toEqual(["ended", "failed"]);
    }, (end) => { revokes.push(end); return () => undefined; });
  });

  it("ends a stream that stopped reading past 4 MiB, and drops what waited for it", async () => {
    const { manager, emit, emitN, listening } = managerStandIn();
    await withStreams(manager, 1, async ([stream]) => {
      emitN(mib(4)); expect(listening()).toBe(1);
      emit(status(0));
      expect([listening(), await stream!.readUntil(1), stream!.events, machineEventsQueuedBytes()]).toEqual([0, "failed", [], 0]);
    });
  });

  it("gives a large frame room only while it waits: once read, the stream is held to 4 MiB again", async () => {
    const { manager, emit, emitN, listening } = managerStandIn();
    await withStreams(manager, 1, async ([stream]) => {
      emit(large(2 * STREAM_BYTES)); expect(await stream!.readUntil(1)).toBe("open");
      emitN(mib(4)); expect(listening()).toBe(1);
      emit(status(0)); emit(status(0));
      expect(listening()).toBe(0);
    });
  });

  it("ends a stream that stopped reading with a second large frame waiting behind the first", async () => {
    const { manager, emit, listening } = managerStandIn();
    await withStreams(manager, 1, async () => {
      emit(large(STREAM_BYTES + 1024)); expect(listening()).toBe(1);
      emit(large(TOTAL_BYTES + 1024));
      expect([listening(), machineEventsQueuedBytes()]).toEqual([0, 0]);
    });
  });

  it("ends the streams that stopped reading, the one holding the most first, never one sent its frames just now", async () => {
    const { manager, emit, emitN, listening, group, newest } = managerStandIn();
    await withStreams(manager, 5, async () => {
      const moreListen = group(); emitN(mib(0.9));
      await withStreams(manager, 5, async () => {
        emitN(mib(3.0)); expect(listening()).toBe(10); clock += STALL_MS;
        await withStreams(manager, 1, async () => {
          const lateListens = newest(); emit(status(0));
          expect([listening(), moreListen(), lateListens()]).toEqual([10, 4, true]);
          expect(machineEventsQueuedBytes()).toBeLessThanOrEqual(TOTAL_BYTES);
        });
      });
    });
  });

  it("holds every stream together to 64 MiB while none has stopped reading, and to 32 MiB once they have", async () => {
    const { manager, emit, emitN, listening } = managerStandIn();
    await withStreams(manager, 12, async () => {
      for (let i = 0; i < mib(3.5); i++) { emit(status(0)); expect(machineEventsQueuedBytes()).toBeLessThanOrEqual(CEILING_BYTES); }
      expect(listening()).toBe(12); clock += STALL_MS; emit(status(0));
      expect(machineEventsQueuedBytes()).toBeLessThanOrEqual(TOTAL_BYTES);
      expect(listening()).toBeLessThan(12); expect(listening()).toBeGreaterThan(0);
      await withStreams(manager, 1, async ([healthy]) => {
        emitN(300, status); expect(await healthy!.readUntil(300)).toBe("open");
        expect(machineEventsQueuedBytes()).toBeLessThanOrEqual(TOTAL_BYTES);
      });
    });
    expect(machineEventsQueuedBytes()).toBe(0);
  });

  it("counts large frames in the total: 128 browsers sent a 5.3 MB roster each hold 64 MiB at once, 32 MiB once stopped", async () => {
    const { manager, emit, listening } = managerStandIn();
    await withStreams(manager, 128, async () => {
      emit(large(5_339_058));
      expect(machineEventsQueuedBytes()).toBeLessThanOrEqual(CEILING_BYTES);
      expect(listening()).toBeLessThan(128); expect(listening()).toBeGreaterThan(0);
      clock += STALL_MS; emit(status(0));
      expect(machineEventsQueuedBytes()).toBeLessThanOrEqual(TOTAL_BYTES);
    });
    expect(machineEventsQueuedBytes()).toBe(0);
  });

  it("never ends a browser that reads on, however much it has waiting, while fresh streams fill the total", async () => {
    const { manager, emitN, listening, newest } = managerStandIn(), one = mib(1);
    await withStreams(manager, 1, async ([steady]) => {
      const steadyListens = newest(); emitN(2 * one);
      for (let s = 0; s < 31; s++) { clock += 1000; emitN(one); expect(await steady!.readUntil(steady!.events.length + one)).toBe("open"); }
      await withStreams(manager, 11, async () => {
        for (let step = 0; step < 6; step++) { emitN(Math.floor(one / 2)); expect(await steady!.readUntil(steady!.events.length + Math.floor(one / 2))).toBe("open"); }
        expect(machineEventsQueuedBytes()).toBeGreaterThan(TOTAL_BYTES);
        expect([steadyListens(), listening()]).toEqual([true, 12]);
      });
    });
  });

  it("lets every stream together reach 64 MiB and no further while none has stopped reading", async () => {
    const { manager, emit } = managerStandIn();
    await withStreams(manager, 20, async () => {
      let most = 0;
      for (let i = 0; i < mib(3.9); i++) { emit(status(0)); most = Math.max(most, machineEventsQueuedBytes()); }
      expect(most).toBeLessThanOrEqual(CEILING_BYTES); expect(most).toBeGreaterThan(CEILING_BYTES - 1024);
    });
  });

  it("drops what waited for a browser that went away, so the streams opened after it get the whole total", async () => {
    const { manager, emit, emitN, listening } = managerStandIn(), gone = await open(manager);
    emitN(mib(3.9)); gone.leave();
    expect([listening(), machineEventsQueuedBytes(), await gone.readUntil(1)]).toEqual([0, 0, "failed"]);
    await withStreams(manager, 8, async () => {
      emitN(mib(3.9)); clock += STALL_MS; emit(status(0));
      expect(listening()).toBe(8);
    });
  });
});

const hiddenSnapshot = (withRefs = false) => ({
  version: "test", protocol: 22, workspaces: [], tabs: [], layouts: [],
  panes: [{ pane_id: "pA", terminal_id: "tA", workspace_id: "w1", tab_id: "w1:t1", focused: false, revision: 1, agent_status: "idle" }],
  agents: [{ pane_id: "pA", agent: "codex", agent_status: "working", tokens: { quota: "SECRET" } }],
  ...(withRefs ? { agent_refs: [{ pane_id: "pA", agent: "codex", agent_status: "done", tokens: { quota: "SECRET" } }] } : {}),
});
const hiddenSidebar = { get: () => ({ rows: [{ name: "quota", rules: [{ equals: "SECRET", hide: true }] }], by_agent: {} }), subscribe: () => () => {} };

it("answers every roster read, the verified one too, without a PC's own agent_refs or a value herdr's rows hide", async () => {
  const remote = { id: "remote", name: "Away", kind: "ssh", enabled: true, state: "connected", error: null, snapshot: hiddenSnapshot(true) } as unknown as Machine;
  const manager = { list: () => [remote], verifySourceBoot: async () => ({ boot_id: "R" }), ownWindowDrives: () => false } as unknown as MachineManager;
  for (const query of ["", "?compact_agents=1", "?verify_source_boot=remote"]) {
    const res = await handleMachineRequest(new Request(`http://127.0.0.1/api/machines${query}`), manager, undefined, undefined, false, hiddenSidebar), text = await res.text();
    expect({ query, status: res.status, marker: text.includes("agent_refs"), hidden: text.includes("SECRET") }).toEqual({ query, status: 200, marker: false, hidden: false });
  }
});

it("tells an account-joined device this PC's own row alone, without a hidden value, and proves no PC's boot for it", async () => {
  const row = (id: string) => ({ id, name: id, kind: id === "local" ? "local" : "ssh", enabled: true, state: "connected", error: null, snapshot: hiddenSnapshot() }) as unknown as Machine;
  let proved = 0;
  const manager = { list: () => [row("local"), row("other-pc")], verifySourceBoot: async () => { proved++; return { boot_id: "R" }; }, ownWindowDrives: () => false } as unknown as MachineManager;
  const ask = (query: string) => handleMachineRequest(new Request(`http://127.0.0.1/api/machines${query}`), manager, undefined, undefined, false, hiddenSidebar, undefined, undefined, undefined, false, false, undefined, true);
  for (const query of ["", "?compact_agents=1"]) {
    const res = await ask(query), text = await res.text();
    expect({ query, status: res.status, ids: (JSON.parse(text) as { machines: { id: string }[] }).machines.map((m) => m.id), hidden: text.includes("SECRET") }).toEqual({ query, status: 200, ids: ["local"], hidden: false });
  }
  for (const query of ["?verify_source_boot=other-pc", "?verify_source_boot=local"]) {
    const res = await ask(query);
    expect({ query, status: res.status, body: await res.json() }).toMatchObject({ query, status: 403, body: { error: { code: "local_only" } } });
  }
  expect(proved).toBe(0);
});
