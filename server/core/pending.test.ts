import { afterAll, afterEach, expect, it, mock, spyOn } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { ServerMessage, SessionSnapshot } from "../../shared/protocol.ts";
import * as claudeStore from "../claude-store.ts";
import * as herdr from "../herdr/client.ts";
import * as pi from "../pi.ts";
import type { SightingFacts } from "../input-guard.ts";
import { tempTracker, writeFiles } from "../server-test-helpers.ts";
import { connectionData, type Client } from "./connections.ts";
import { createPendingDelivery } from "./pending.ts";
import { PendingInputError } from "../pending-input.ts";
import { isDshProcess } from "../dsh.ts";
import { SHELL_AGENTS } from "../shell-agent.ts";
import type { TerminalSighting } from "./terminals.ts";

const temps = tempTracker("ovis-pending-");
const paths = new Map<string, string>();
const originalProcessInfo = herdr.paneProcessInfo;
const { paneSendText, paneSendKeys, paneRead } = herdr;
const originalTranscriptPath = pi.piTranscriptPath;
let lookup: { at: "identity" | "transcript"; entered: () => void; release: Promise<void> } | null = null;
type Processes = { shell_pid: number; foreground_processes: { pid: number; name: string; argv0?: string; argv?: string[] }[] };
const processes = new Map<string, Processes>();
const calls: string[] = [];

mock.module("../herdr/client.ts", () => ({
  ...herdr,
  paneProcessInfo: async (paneId: string) => {
    if (paneId === "p" && lookup?.at === "identity") {
      const held = lookup; lookup = null;
      held.entered(); await held.release;
    }
    return processes.get(paneId) ?? { foreground_processes: [], shell_pid: null };
  },
  paneSendText: async (...args: Parameters<typeof paneSendText>) => {
    if (!processes.has(args[0])) return paneSendText(...args);
    calls.push(`text ${args[0]}`);
  },
  paneSendKeys: async (...args: Parameters<typeof paneSendKeys>) => {
    if (!processes.has(args[0])) return paneSendKeys(...args);
    calls.push(`keys ${args[0]}`);
  },
  paneRead: async (...args: Parameters<typeof paneRead>) => {
    if (!processes.has(args[0].paneId)) return paneRead(...args);
    calls.push(`read ${args[0].paneId}`);
    throw new Error("no herdr answers here");
  },
}));
mock.module("../pi.ts", () => ({
  ...pi,
  piTranscriptPath: async (paneId: string) => {
    if (paneId === "p" && lookup?.at === "transcript") {
      const held = lookup; lookup = null;
      held.entered(); await held.release;
    }
    return { path: paths.get(paneId)! };
  },
}));
afterEach(() => { lookup = null; paths.clear(); processes.clear(); calls.length = 0; temps.cleanup(); });
afterAll(() => {
  mock.module("../herdr/client.ts", () => ({ ...herdr, paneProcessInfo: originalProcessInfo, paneSendText, paneSendKeys, paneRead }));
  mock.module("../pi.ts", () => ({ ...pi, piTranscriptPath: originalTranscriptPath }));
});

const SHELL = 4_194_001, AGENT = 4_194_002, CHILD = 4_194_003, REPLACEMENT = 4_194_004;
const shellIn = (name: string): Processes => ({ shell_pid: SHELL, foreground_processes: [{ pid: SHELL, name }] });
const agentIn: Processes = { shell_pid: SHELL, foreground_processes: [{ pid: AGENT, name: "codex" }] };
const READY: SightingFacts = { attached: true, origin: true, sameAttachment: true, samePty: true, sameClaim: true, claimed: true, member: true, ready: true, held: false, currentHeld: false, mirror: false, cols: 80 };
const readySight = (write: (data: string) => void = () => {}): (() => TerminalSighting) =>
  () => ({ origin: null, pty: null, claim: null, facts: () => READY, write });

function withClocks<T>(fn: (clock: { now: number; run: number; advance: (ms: number) => void }) => T): T {
  const state = { now: Date.now(), run: 1_000_000, advance(ms: number) { this.now += ms; this.run += ms; } };
  const date = spyOn(Date, "now").mockImplementation(() => state.now);
  const elapsed = spyOn(performance, "now").mockImplementation(() => state.run);
  const restore = () => { date.mockRestore(); elapsed.mockRestore(); };
  try {
    const out = fn(state);
    if (out instanceof Promise) return out.finally(restore) as T;
    restore();
    return out;
  } catch (error) { restore(); throw error; }
}

interface BridgeOpts {
  options?: Parameters<typeof createPendingDelivery>[0]["options"];
  panes?: string[];
  agent?: string | null;
  status?: string;
  snapshot?: () => Promise<SessionSnapshot>;
  submit?: (text: string, pane: string) => Promise<void>;
  sight?: () => TerminalSighting;
  authorize?: (owner: Client, revoked: Set<Client>) => void;
}

function makeBridge(opts: BridgeOpts = {}) {
  const token = crypto.randomUUID(), frames = new Map<Client, ServerMessage[]>(), clients = new Set<Client>(), revoked = new Set<Client>();
  const queues = new Map<string, Promise<unknown>>();
  const serialize = <T>(pane: string, task: () => T | Promise<T>): Promise<T> => {
    const run = (queues.get(pane) ?? Promise.resolve()).catch(() => {}).then(task);
    queues.set(pane, run);
    return run;
  };
  const typed: string[] = [], typedText: string[] = [];
  const panes = opts.panes ?? ["p", "q"];
  const delivery = createPendingDelivery({
    options: opts.options ?? {}, clients, attachments: new Map(), serialize, lastTyped: new Map(),
    sight: opts.sight ?? (() => { throw new Error("unexpected input lease"); }),
    submitText: async (pane: string, text: string) => {
      await opts.submit?.(text, pane);
      typed.push(pane); typedText.push(text);
    },
    authorizeSocket: (owner) => {
      if (opts.authorize) opts.authorize(owner, revoked);
      else if (revoked.has(owner)) throw new Error("revoked");
    },
    clientSnapshot: opts.snapshot ?? (async () => ({
      panes: panes.map((pane) => ({ pane_id: pane, terminal_id: pane, agent: opts.agent === undefined ? "codex" : opts.agent, agent_status: opts.status ?? "idle" })),
    }) as SessionSnapshot),
    omo: { sessionOf: () => null }, SUBMIT_DEADLINE_MS: 45_000, SUBMIT_DELAY_MS: 0, TYPED_SETTLE_MS: 0,
  });
  const identity = { agent: "codex", terminalId: "p", session: null };
  const makeClient = (cfg: { deviceId?: string | undefined; resumeId?: string | undefined; readOnly?: boolean; panes?: string[] } = {}): Client => {
    const output: ServerMessage[] = [];
    const deviceId = "deviceId" in cfg ? cfg.deviceId : "device";
    const receiptResumeId = "resumeId" in cfg ? cfg.resumeId : token;
    const owner = {
      data: connectionData({ deviceId, readOnly: cfg.readOnly ?? false }),
      getBufferedAmount: () => 0,
      send: (value: string) => { output.push(JSON.parse(value)); return 1; },
    } as Client;
    for (const pane of cfg.panes ?? ["p"]) {
      owner.data.attached.set(pane, receiptResumeId === undefined ? { keepSize: false } : { keepSize: false, receiptResumeId });
    }
    clients.add(owner); frames.set(owner, output);
    return owner;
  };
  const tab = (...tabPanes: string[]): Client => makeClient({ panes: tabPanes.length ? tabPanes : ["p"] });
  const close = (owner: Client) => { clients.delete(owner); delivery.closeConnection(owner); };
  const told = (to: Client) => frames.get(to)!.filter((frame) => frame.type === "pending-messages");
  return {
    token, frames, clients, revoked, delivery, identity, typed, typedText, serialize, makeClient, tab, close,
    heldIds: (to: Client): string[] => told(to).flatMap((frame) => frame.type === "pending-messages" ? frame.held ?? [] : []),
    removed: (to: Client) => told(to).flatMap((frame) => frame.type === "pending-messages" ? frame.removed ?? [] : []),
    messages: (to: Client, pane?: string) => told(to).flatMap((frame) => frame.type === "pending-messages" && (!pane || frame.pane_id === pane) ? frame.messages : []),
    answer: (to: Client, id: number) => frames.get(to)!.find((frame) => frame.type === "submit-result" && frame.id === id),
    pendingResult: (to: Client, id: number) => frames.get(to)!.find((frame) => frame.type === "pending-result" && frame.id === id),
    resend: (to: Client, id: number, pending: string, pane = "p", generation?: number, text = "follow-up") =>
      delivery.pendingFrames.submit(to, {
        type: "submit", id, pane_id: pane, text, payload: text, delivery: "immediate", resend_id: pending,
        ...(generation !== undefined ? { resend_generation: generation } : {}),
      }),
    heldAsItsConnectionClosed: () => {
      const first = tab();
      const item = delivery.pending.enqueue(first, "p", 1, "follow-up", null, identity);
      close(first);
      return item.message.id;
    },
    floodDiscards: (tick: () => void) => {
      const busy = tab();
      for (let n = 0; n < 1100; n++) {
        if (n > 0 && n % 400 === 0) { tick(); delivery.pending.expire(); }
        expect(delivery.pending.discard(delivery.pending.enqueue(busy, "p", 10 + n, `other ${n}`, null, identity))).toBe(true);
      }
    },
  };
}

function gatedSend(end: () => void = () => {}) {
  const started = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  let first = true;
  return { started: started.promise, finish: gate.resolve, submit: async () => { if (first) { first = false; started.resolve(); await gate.promise; } end(); } };
}

it.each(["delivery first", "withdrawal first", "ambiguous delivery first", "ambiguous plain discard"] as const)(
  "serializes held-copy resend and Edit against one disposition: %s", async (order) => {
    const ambiguous = order.startsWith("ambiguous");
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const bridge = makeBridge({
      panes: ["p"], agent: null,
      submit: async () => {
        entered.resolve(); await release.promise;
        if (ambiguous) throw new herdr.HerdrError("submit_changed", "Enter may have reached the terminal");
      },
    });
    const first = bridge.makeClient({ panes: [] }), second = bridge.makeClient({ panes: [] });
    const item = bridge.delivery.pending.enqueue(first, "p", 1, "held text", null, { agent: "claude", terminalId: "p", session: null }, true);
    const resend = () => bridge.resend(second, 2, item.message.id, "p", undefined, item.message.text);
    const edit = () => bridge.delivery.pendingFrames["pending-action"](first, {
      type: "pending-action", id: 3, pane_id: "p", pending_id: item.message.id, action: "discard",
      ...(order !== "ambiguous plain discard" ? { withdrawal_only: true as const } : {}),
    });
    if (order !== "withdrawal first") {
      const sending = resend();
      await entered.promise;
      const editing = edit();
      release.resolve();
      await Promise.all([sending, editing]);
    } else {
      await edit();
      release.resolve();
      await resend();
    }
    const removals = bridge.removed(first);
    if (ambiguous) {
      expect(removals.some((receipt) => receipt.outcome === "discarded" || receipt.outcome === "sent")).toBe(false);
      expect(bridge.messages(first)).toContainEqual(expect.objectContaining({ id: item.message.id, state: "uncertain", error: expect.objectContaining({ code: "submit_changed" }) }));
    } else {
      expect(removals.length).toBeGreaterThan(0);
      expect(removals.every((receipt) => receipt.id === item.message.id && receipt.outcome === (order === "delivery first" ? "sent" : "discarded"))).toBe(true);
    }
    expect(bridge.typedText).toEqual(order === "delivery first" ? ["held text"] : []);
    expect(bridge.answer(second, 2)).toMatchObject({ ok: order === "delivery first" });
    if (order === "ambiguous delivery first") {
      expect(removals).toEqual([]);
      expect(bridge.delivery.pending.list(first, "p")).toMatchObject([{ id: item.message.id, state: "uncertain" }]);
      expect(bridge.pendingResult(first, 3)).toMatchObject({ ok: false, code: "pending_uncertain" });
    } else {
      expect(bridge.delivery.pending.list(first, "p")).toEqual([]);
      if (ambiguous) expect(removals).toEqual([{ id: item.message.id, outcome: "dismissed" }]);
    }
  });

it.each(["same browser", "no device", "wrong browser", "wrong device", "read-only", "revoked", "no resume id", "expired", "uncertain",
  "settled after reattach", "late wrong browser", "late wrong device", "late read-only", "late revoked"] as const)(
  "replays a follow-up's exact receipt only to the browser that sent it (#2421): %s", (name) => withClocks((clock) => {
    const late = name === "settled after reattach" || name.startsWith("late ");
    const scenario = name.replace(/^late /, "");
    const bridge = makeBridge({ panes: [], submit: async () => { throw new Error("a receipt replay never types"); } });
    const device = scenario === "no device" ? undefined : "device";
    const first = bridge.makeClient({ deviceId: device, resumeId: scenario === "no resume id" ? undefined : bridge.token });
    const item = bridge.delivery.pending.enqueue(first, "p", 1, "follow-up", null, bridge.identity);
    expect(bridge.delivery.pending.claim(item, false)).toBe(true);
    if (scenario === "uncertain") bridge.delivery.pending.settle(item, { code: "submit_changed", message: "Enter was not confirmed" }, true);
    else if (!late) bridge.delivery.pending.settle(item);
    bridge.close(first);
    if (scenario === "uncertain") { clock.advance(60_001); bridge.delivery.pending.expire(); }
    if (scenario === "expired") clock.advance(10 * 60 * 1000 + 1);
    const resumed = bridge.makeClient({
      deviceId: scenario === "wrong device" ? "other" : device,
      resumeId: scenario === "wrong browser" ? crypto.randomUUID() : bridge.token,
      readOnly: scenario === "read-only",
    });
    if (scenario === "revoked") bridge.revoked.add(resumed);
    bridge.delivery.attached(resumed, "p");
    if (late) bridge.delivery.pending.settle(item);
    expect(bridge.removed(resumed)).toEqual(["same browser", "no device", "settled after reattach"].includes(scenario) ? [{ id: item.message.id, outcome: "sent", resumed: true }] : []);
  }));

it.each(["same draft", "bridge", "edited draft", "legacy frame", "different device", "different browser", "different pane", "no device", "no correlator", "expired"] as const)(
  "answers a lost submit reply without repeating the command: %s", async (scenario) => withClocks(async (clock) => {
    const bridge = makeBridge();
    const first = bridge.tab(), command = crypto.randomUUID();
    const submit = (to: Client, id: number, text: string, key: string, pane = "p") => bridge.delivery.pendingFrames.submit(to, {
      type: "submit", pane_id: pane, id, text, payload: text, ...(scenario === "legacy frame" ? {} : { command_key: key }),
    });
    first.send = () => 1; // drop the result after the server writes it
    const configure = (owner: Client) => {
      if (scenario === "bridge" || scenario === "no device") delete owner.data.deviceId;
      if (scenario === "bridge") owner.data.bridge = true;
      if (scenario === "no correlator") owner.data.attached.set("p", { keepSize: false });
    };
    configure(first);
    await submit(first, 1, "echo once", command);
    bridge.close(first);
    const next = bridge.tab("p", "q");
    configure(next);
    if (scenario === "different device") next.data.deviceId = "another-device";
    if (scenario === "different browser") next.data.attached.set("p", { keepSize: false, receiptResumeId: crypto.randomUUID() });
    if (scenario === "expired") clock.advance(10 * 60_000 + 1);
    const text = scenario === "edited draft" ? "echo edited" : "echo once";
    await submit(next, 2, text, scenario === "edited draft" ? crypto.randomUUID() : command, scenario === "different pane" ? "q" : "p");
    expect(bridge.typedText).toEqual(scenario === "same draft" || scenario === "bridge" ? ["echo once"] : ["echo once", text]);
    expect(bridge.answer(next, 2)).toMatchObject({ ok: true });
  }));

it("replays a held draft's acceptance, not its input or its lease, when the retry asks for immediate delivery", async () => {
  const screen = spyOn(herdr, "paneRead").mockResolvedValue({ format: "text", source: "detection", pane_id: "p", tab_id: "t", workspace_id: "w", revision: 1, text: "", truncated: false });
  try {
    const bridge = makeBridge({ sight: readySight(() => { throw new Error("unexpected write"); }) });
    const first = bridge.tab();
    first.send = () => 1;
    const frame = { type: "submit" as const, command_key: crypto.randomUUID(), pane_id: "p", text: "for later", payload: "for later" };
    await bridge.delivery.pendingFrames.submit(first, { ...frame, id: 1, delivery: "hold" });
    const [accepted] = bridge.delivery.pending.list(first, "p");
    expect(accepted).toMatchObject({ text: "for later", state: "held" });
    bridge.close(first);
    const next = bridge.tab();
    await bridge.delivery.pendingFrames.submit(next, { ...frame, id: 2 });
    expect(bridge.typed).toEqual([]);
    expect(bridge.delivery.pending.list(next, "p")).toEqual([]);
    expect(bridge.answer(next, 2)).toMatchObject({ ok: true, replayed: true, pending: { id: accepted!.id, text: frame.text, state: "held" } });
  } finally { screen.mockRestore(); }
});

it("retries the same command after a transient identity lookup failed before the first write", async () => {
  const bridge = makeBridge();
  const frame = { type: "submit" as const, command_key: crypto.randomUUID(), pane_id: "p", text: "continue", payload: "continue" };
  const first = bridge.tab();
  const spy = spyOn(herdr, "paneProcessInfo").mockRejectedValueOnce(new Error("identity temporarily unavailable"));
  try {
    await bridge.delivery.pendingFrames.submit(first, { ...frame, id: 1 });
    expect(bridge.answer(first, 1)).toMatchObject({ ok: false, code: "submit_failed" });
    expect(bridge.typed).toEqual([]);
  } finally { spy.mockRestore(); }
  bridge.close(first);
  const next = bridge.tab();
  await bridge.delivery.pendingFrames.submit(next, { ...frame, id: 2 });
  expect(bridge.typed).toEqual(["p"]);
  expect(bridge.answer(next, 2)).toMatchObject({ ok: true });
});

it("replays the uncertain result after a queued draft was pasted but lost its connection before Enter", async () => {
  const bridge = makeBridge({ sight: readySight() });
  const first = bridge.tab(), writes: string[] = [];
  const screen = spyOn(herdr, "paneRead").mockResolvedValue({ format: "text", source: "detection", pane_id: "p", tab_id: "t", workspace_id: "w", revision: 1, text: "› ", truncated: false });
  const paste = spyOn(herdr, "paneSendText").mockImplementation(async () => { writes.push("paste"); bridge.clients.delete(first); });
  const enter = spyOn(herdr, "paneSendKeys").mockImplementation(async () => { writes.push("Enter"); });
  try {
    const frame = { type: "submit" as const, command_key: crypto.randomUUID(), pane_id: "p", text: "continue", payload: "continue", delivery: "queue" as const };
    await bridge.delivery.pendingFrames.submit(first, { ...frame, id: 1 });
    expect(bridge.answer(first, 1)).toMatchObject({ ok: false, code: "submit_changed" });
    bridge.delivery.closeConnection(first);
    const next = bridge.tab();
    await bridge.delivery.pendingFrames.submit(next, { ...frame, id: 2 });
    expect(writes).toEqual(["paste"]);
    expect(bridge.answer(next, 2)).toMatchObject({ ok: false, code: "submit_changed" });
  } finally { screen.mockRestore(); paste.mockRestore(); enter.mockRestore(); }
});

it.each(["before attach", "managed bridge"])("deduplicates two explicit sends %s", async (scenario) => {
  const bridge = makeBridge(), first = bridge.tab(), next = bridge.tab();
  const browser = first.data.attached.get("p")!.receiptResumeId!;
  for (const owner of [first, next]) {
    if (scenario === "before attach") { owner.data.commandBrowser = browser; owner.data.attached.clear(); }
    else { delete owner.data.deviceId; owner.data.managedReceipts = true; }
  }
  const frame = { type: "submit" as const, command_key: crypto.randomUUID(), pane_id: "p", text: "continue", payload: "continue" };
  await bridge.delivery.pendingFrames.submit(first, { ...frame, id: 1 });
  bridge.close(first);
  await bridge.delivery.pendingFrames.submit(next, { ...frame, id: 2 });
  expect(bridge.typed).toEqual(["p"]);
  expect(bridge.answer(next, 2)).toMatchObject({ ok: true, replayed: true });
});

it("does not execute an unscoped pre-attach command on an older gateway", async () => {
  const bridge = makeBridge(), client = bridge.tab();
  client.data.attached.clear();
  const frame = { type: "submit" as const, command_key: crypto.randomUUID(), pane_id: "p", text: "continue", payload: "continue" };
  await bridge.delivery.pendingFrames.submit(client, { ...frame, id: 1 });
  expect(bridge.answer(client, 1)).toMatchObject({ ok: false, code: "input_not_ready" });
  expect(bridge.typed).toEqual([]);
  client.data.attached.set("p", { keepSize: false, receiptResumeId: crypto.randomUUID() });
  await bridge.delivery.pendingFrames.submit(client, { ...frame, id: 2 });
  expect(bridge.typed).toEqual(["p"]);
});

it("carries a pane's receipts to its new ID when herdr moves it: the sent one still stops a second tab, a held one still proves a reload", async () => withClocks(async (clock) => {
  const bridge = makeBridge();
  const id = bridge.heldAsItsConnectionClosed();
  const one = bridge.tab(), other = bridge.tab();
  bridge.delivery.attached(one, "p"); bridge.delivery.attached(other, "p");
  const unsentOwner = bridge.tab();
  const unsent = bridge.delivery.pending.enqueue(unsentOwner, "p", 7, "left for later", null, bridge.identity).message.id;
  bridge.close(unsentOwner);
  clock.advance(60_001); bridge.delivery.pending.expire();
  await bridge.resend(one, 2, id);
  expect(bridge.typed).toEqual(["p"]);
  bridge.delivery.movePendingPane("p", "q");
  clock.advance(60_001); bridge.delivery.pending.expire();
  const moved = bridge.tab("q");
  bridge.delivery.attached(moved, "q");
  expect(bridge.removed(moved).filter((entry) => entry.id === id)).toEqual([{ id, outcome: "sent", resumed: true }]);
  await bridge.resend(moved, 3, id, "q");
  expect(bridge.typed).toEqual(["p"]);
  expect(bridge.answer(moved, 3)).toMatchObject({ ok: true });
  expect(bridge.heldIds(moved)).toEqual([unsent]);
}));

it.each(["sent", "uncertain", "not typed"] as const)(
  "claims a held copy before its Send now types it, and a pane herdr moves meanwhile takes the claim along (%s)", async (outcome) => withClocks(async (clock) => {
    let fail: string | null = outcome === "sent" ? null : outcome === "uncertain" ? "submit_changed" : "agent_not_ready";
    const send = gatedSend(() => { if (fail !== null) throw new herdr.HerdrError(fail, "refused"); });
    const bridge = makeBridge({ submit: send.submit });
    const id = bridge.heldAsItsConnectionClosed();
    const one = bridge.tab(), other = bridge.tab();
    bridge.delivery.attached(one, "p"); bridge.delivery.attached(other, "p");
    clock.advance(60_001); bridge.delivery.pending.expire();
    const going = bridge.resend(one, 2, id);
    await send.started;
    bridge.delivery.movePendingPane("p", "q");
    const moved = bridge.tab("q");
    bridge.delivery.attached(moved, "q");
    await bridge.resend(moved, 3, id, "q", 1);
    expect(bridge.answer(moved, 3)).toMatchObject({ ok: false, code: "pending_busy" });
    send.finish();
    await going;
    expect(bridge.typed).toEqual(outcome === "sent" ? ["p"] : []);
    clock.advance(60_001); bridge.delivery.pending.expire();
    const late = bridge.tab("q");
    bridge.delivery.attached(late, "q");
    if (outcome === "sent") {
      expect(bridge.removed(moved).filter((entry) => entry.id === id)).toEqual([{ id, outcome: "sent", resumed: true }]);
      expect(bridge.removed(late).filter((entry) => entry.id === id)).toEqual([{ id, outcome: "sent", resumed: true }]);
      await bridge.resend(late, 4, id, "q", 1);
      expect(bridge.answer(late, 4)).toMatchObject({ ok: true });
      expect(bridge.typed).toEqual(["p"]);
    } else if (outcome === "uncertain") {
      expect([bridge.removed(late).filter((entry) => entry.id === id), bridge.heldIds(late)]).toEqual([[], []]);
      fail = null;
      await bridge.resend(late, 4, id, "q", 1);
      expect(bridge.answer(late, 4)).toMatchObject({ ok: false, code: "pending_uncertain" });
      expect(bridge.typed).toEqual([]);
    } else {
      expect(bridge.heldIds(late)).toEqual([id]);
      fail = null;
      await bridge.resend(late, 4, id, "q", 1);
      expect(bridge.answer(late, 4)).toMatchObject({ ok: true });
      expect(bridge.typed).toEqual(["q"]);
    }
  }));

it.each([
  ["before closed-owner expiry", 2_000, false],
  ["after closed-owner expiry", 60_001, true],
] as const)("keeps the note of an uncertain Send now past a thousand other receipts (%s)", async (_label, initialDelay, expireBeforeResend) => withClocks(async (clock) => {
  let fail = true;
  const bridge = makeBridge({ submit: async () => { if (fail) throw new herdr.HerdrError("submit_changed", "Enter was not confirmed"); } });
  const id = bridge.heldAsItsConnectionClosed();
  const one = bridge.tab(), other = bridge.tab();
  bridge.delivery.attached(one, "p"); bridge.delivery.attached(other, "p");
  clock.advance(initialDelay);
  if (expireBeforeResend) bridge.delivery.pending.expire();
  await bridge.resend(one, 2, id);
  expect(bridge.answer(one, 2)).toMatchObject({ ok: false, code: "submit_changed" });
  fail = false;
  clock.advance(60_001); bridge.delivery.pending.expire();
  bridge.floodDiscards(() => clock.advance(60_001));
  if (!expireBeforeResend) { clock.advance(60_001); bridge.delivery.pending.expire(); }
  await bridge.resend(other, 3, id);
  expect(bridge.answer(other, 3)).toMatchObject({ ok: false, code: "pending_uncertain" });
  expect(bridge.typed).toEqual([]);
  if (expireBeforeResend) {
    const late = bridge.tab();
    bridge.delivery.attached(late, "p");
    expect([bridge.removed(late).filter((entry) => entry.id === id), bridge.heldIds(late)]).toEqual([[], []]);
  }
}));

it("gives no held receipt of a pane that ended to the pane that has its ID next", () => withClocks((clock) => {
  const bridge = makeBridge();
  const ended = { code: "pane_not_found", message: "The pane ended; its pending messages were not sent" };
  const before = bridge.heldAsItsConnectionClosed();
  const live = bridge.tab();
  const after = bridge.delivery.pending.enqueue(live, "p", 5, "held by request", null, bridge.identity, true).message.id;
  clock.advance(30_000);
  bridge.delivery.holdPendingPane("p", ended);
  bridge.delivery.pending.forget("p");
  bridge.close(live);
  clock.advance(120_000); bridge.delivery.pending.expire();
  const reused = bridge.tab();
  bridge.delivery.attached(reused, "p");
  expect(bridge.heldIds(reused)).toEqual([]);
  expect(bridge.removed(reused).filter((entry) => entry.id === before || entry.id === after)).toEqual([]);
  const fresh = bridge.heldAsItsConnectionClosed();
  const again = bridge.tab();
  bridge.delivery.attached(again, "p");
  expect(bridge.heldIds(again)).toEqual([fresh]);
}));

it("counts only held and discarded receipts against the limit: under a thousand live sent ones a new held receipt still proves a reload, and a discarded one is still told", () => withClocks((clock) => {
  const bridge = makeBridge();
  const sender = bridge.tab();
  for (let n = 0; n < 1100; n++) {
    if (n > 0 && n % 400 === 0) { clock.advance(60_001); bridge.delivery.pending.expire(); }
    const item = bridge.delivery.pending.enqueue(sender, "p", 10 + n, `sent ${n}`, null, bridge.identity);
    expect(bridge.delivery.pending.claim(item, false)).toBe(true);
    bridge.delivery.pending.settle(item);
  }
  const id = bridge.heldAsItsConnectionClosed();
  const discarder = bridge.tab();
  const dropped = bridge.delivery.pending.enqueue(discarder, "p", 2, "not after all", null, bridge.identity);
  expect(bridge.delivery.pending.discard(dropped)).toBe(true);
  bridge.close(discarder);
  clock.advance(5_000);
  const reload = bridge.tab();
  bridge.delivery.attached(reload, "p");
  expect(bridge.heldIds(reload)).toEqual([id]);
  expect(bridge.removed(reload).filter((entry) => entry.id === dropped.message.id)).toEqual([{ id: dropped.message.id, outcome: "discarded", resumed: true }]);
}));

it("times a sent receipt by the time that passed, not by the PC's clock: a clock set forward does not end it before the other tab's proof", async () => withClocks(async (clock) => {
  const bridge = makeBridge();
  const id = bridge.heldAsItsConnectionClosed();
  const one = bridge.tab(), other = bridge.tab();
  bridge.delivery.attached(one, "p"); bridge.delivery.attached(other, "p");
  expect(bridge.heldIds(other)).toEqual([id]);
  clock.advance(60_001); bridge.delivery.pending.expire();
  await bridge.resend(one, 2, id);
  expect(bridge.typed).toEqual(["p"]);
  clock.now += 10 * 60 * 1000 + 120_000; clock.run += 120_000; bridge.delivery.pending.expire();
  const late = bridge.tab();
  bridge.delivery.attached(late, "p");
  await bridge.resend(other, 3, id);
  expect(bridge.typed).toEqual(["p"]);
  expect(bridge.removed(late).filter((entry) => entry.id === id)).toEqual([{ id, outcome: "sent", resumed: true }]);
}));

it("keeps a held copy's sent receipt through a thousand other receipts, so a second tab's still-proven copy is not typed again", async () => withClocks(async (clock) => {
  const bridge = makeBridge({ panes: ["p"] });
  const first = bridge.tab();
  const item = bridge.delivery.pending.enqueue(first, "p", 1, "follow-up", null, bridge.identity);
  bridge.close(first);
  const one = bridge.tab(), other = bridge.tab();
  bridge.delivery.attached(one, "p"); bridge.delivery.attached(other, "p");
  expect([bridge.heldIds(one), bridge.heldIds(other)]).toEqual([[item.message.id], [item.message.id]]);
  clock.advance(60_001); bridge.delivery.pending.expire();
  await bridge.resend(one, 2, item.message.id);
  expect(bridge.typed).toHaveLength(1);
  bridge.floodDiscards(() => clock.advance(60_001));
  clock.advance(60_001); bridge.delivery.pending.expire();
  expect(clock.now - Date.parse(item.message.created_at)).toBeLessThan(10 * 60 * 1000);
  await bridge.resend(other, 3, item.message.id);
  expect(bridge.typed).toHaveLength(1);
  expect(bridge.answer(other, 3)).toMatchObject({ ok: true });
  const late = bridge.tab();
  bridge.delivery.attached(late, "p");
  expect(bridge.removed(late).filter((entry) => entry.id === item.message.id)).toEqual([{ id: item.message.id, outcome: "sent", resumed: true }]);
}));

it.each(["read-only", "revoked"] as const)(
  "a connection that may not resume when it closes leaves no held receipt, and still the sent receipt of a send that ends after the close: %s", (why) => {
    const bridge = makeBridge({
      panes: [],
      submit: async () => { throw new Error("a receipt replay never types"); },
      authorize: (owner, revoked) => { if (revoked.has(owner) || owner.data.readOnly) throw new Error(why); },
    });
    const first = bridge.tab();
    const going = bridge.delivery.pending.enqueue(first, "p", 1, "on its way", null, bridge.identity);
    const held = bridge.delivery.pending.enqueue(first, "p", 2, "held", null, bridge.identity, true);
    expect(bridge.delivery.pending.claim(going, false)).toBe(true);
    if (why === "revoked") bridge.revoked.add(first); else first.data.readOnly = true;
    bridge.close(first);
    bridge.delivery.pending.settle(going);
    const resumed = bridge.tab();
    bridge.delivery.attached(resumed, "p");
    expect(bridge.removed(resumed)).toEqual([{ id: going.message.id, outcome: "sent", resumed: true }]);
    expect(bridge.heldIds(resumed)).not.toContain(held.message.id);
  });

it.each(["held on close", "overlapping reload", "held after reattach", "wrong browser", "wrong device", "read-only", "revoked", "owner revoked", "expired", "resent after closed-owner expiry", "ambiguous resend after closed-owner expiry", "attach during resend after closed-owner expiry", "replayed resend after its record expired", "concurrent resends after closed-owner expiry", "resend to another pane", "resend refused at its limit", "live owner's sibling tab", "held before close"] as const)(
  "replays a held follow-up receipt only while it remains unsent and held: %s", async (scenario) => withClocks(async (clock) => {
    let failResend = false;
    const typing = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const bridge = makeBridge({
      submit: async () => {
        if (scenario === "attach during resend after closed-owner expiry") { typing.resolve(); await release.promise; }
        if (failResend) throw new herdr.HerdrError("submit_changed", "Enter was not confirmed");
      },
    });
    const first = bridge.tab();
    const item = bridge.delivery.pending.enqueue(first, "p", 1, "follow-up", null, bridge.identity, scenario === "live owner's sibling tab" || scenario === "held before close");
    if (scenario === "live owner's sibling tab") {
      const sibling = bridge.tab();
      bridge.delivery.attached(sibling, "p");
      expect(item.message.state).toBe("held");
      expect(bridge.heldIds(sibling).includes(item.message.id) || bridge.removed(sibling).some((entry) => entry.id === item.message.id)).toBe(false);
      return;
    }
    if (scenario === "held after reattach") expect(bridge.delivery.pending.claim(item, false)).toBe(true);
    if (scenario === "owner revoked") bridge.revoked.add(first);
    const overlap = scenario === "overlapping reload" ? bridge.tab() : undefined;
    if (overlap) bridge.delivery.attached(overlap, "p");
    bridge.close(first);
    if (scenario === "expired") clock.advance(10 * 60 * 1000 + 1);
    const resumed = overlap ?? bridge.makeClient({
      deviceId: scenario === "wrong device" ? "other" : "device",
      resumeId: scenario === "wrong browser" ? crypto.randomUUID() : bridge.token,
      readOnly: scenario === "read-only",
    });
    if (scenario === "revoked") bridge.revoked.add(resumed);
    if (!overlap) bridge.delivery.attached(resumed, "p");
    if (scenario === "held after reattach") bridge.delivery.pending.settle(item, { code: "disconnected", message: "The pending message's connection closed" }, false);
    expect(bridge.removed(resumed)).toEqual([]);
    for (const id of bridge.heldIds(resumed)) expect(bridge.frames.get(resumed)!.some((frame) => frame.type === "pending-messages" && frame.held_ms?.[id] === 10 * 60 * 1000)).toBe(true);
    expect(bridge.heldIds(resumed)).toEqual([
      "held on close", "held before close", "overlapping reload", "held after reattach", "resent after closed-owner expiry",
      "ambiguous resend after closed-owner expiry", "attach during resend after closed-owner expiry", "replayed resend after its record expired",
      "concurrent resends after closed-owner expiry", "resend to another pane", "resend refused at its limit",
    ].includes(scenario) ? [item.message.id] : []);
    if (scenario === "resend refused at its limit") {
      clock.advance(60_001); bridge.delivery.pending.expire();
      const refuse = spyOn(bridge.delivery.pending, "resend").mockImplementation(() => { throw new PendingInputError("pending_limit", "Too many held-copy sends are still retained; try again later"); });
      try { await bridge.resend(resumed, 2, item.message.id); } finally { refuse.mockRestore(); }
      expect(bridge.typed).toHaveLength(0);
      const back = bridge.tab();
      bridge.delivery.attached(back, "p");
      expect(bridge.heldIds(back)).toEqual([item.message.id]);
      return;
    }
    if (scenario === "concurrent resends after closed-owner expiry") {
      clock.advance(60_001); bridge.delivery.pending.expire();
      await Promise.all([bridge.resend(resumed, 2, item.message.id, "p", 0), bridge.resend(resumed, 3, item.message.id, "p", 1)]);
      expect(bridge.typed).toHaveLength(1);
      const results = bridge.frames.get(resumed)!.filter((frame) => frame.type === "submit-result" && (frame.id === 2 || frame.id === 3));
      expect(results.filter((frame) => frame.type === "submit-result" && frame.typed_now === true)).toHaveLength(1);
      return;
    }
    if (scenario === "resend to another pane") {
      clock.advance(60_001); bridge.delivery.pending.expire();
      resumed.data.attached.set("q", { keepSize: false, receiptResumeId: bridge.token });
      await bridge.resend(resumed, 2, item.message.id, "q");
      const back = bridge.tab();
      bridge.delivery.attached(back, "p");
      expect(bridge.heldIds(back)).toEqual([item.message.id]);
      await bridge.resend(back, 3, item.message.id);
      const typedBefore = bridge.typed.length;
      clock.advance(60_001); bridge.delivery.pending.expire();
      await bridge.resend(back, 4, item.message.id);
      expect(bridge.typed).toHaveLength(typedBefore);
      return;
    }
    if (["resent after closed-owner expiry", "ambiguous resend after closed-owner expiry", "attach during resend after closed-owner expiry", "replayed resend after its record expired"].includes(scenario)) {
      clock.advance(60_001); bridge.delivery.pending.expire();
      failResend = scenario === "ambiguous resend after closed-owner expiry";
      const sent = bridge.resend(resumed, 2, item.message.id);
      if (scenario === "attach during resend after closed-owner expiry") {
        await typing.promise;
        const during = bridge.tab();
        bridge.delivery.attached(during, "p");
        expect(bridge.heldIds(during)).toEqual([]);
        release.resolve();
      }
      await sent;
      if (scenario === "replayed resend after its record expired") {
        expect(bridge.typed).toHaveLength(1);
        clock.advance(60_001); bridge.delivery.pending.expire();
        await bridge.resend(resumed, 2, item.message.id);
        expect(bridge.typed).toHaveLength(1);
        await bridge.resend(resumed, 3, item.message.id, "p", undefined, "edited");
        expect(bridge.typed).toHaveLength(2);
      }
      const later = bridge.tab();
      bridge.delivery.attached(later, "p");
      expect(bridge.removed(later)).toEqual(failResend ? [] : [{ id: item.message.id, outcome: "sent", resumed: true }]);
      expect(bridge.heldIds(later)).toEqual([]);
    }
  }));

it("keeps a held receipt's ten-minute expiry after a resend that typed nothing puts it back", async () => withClocks(async (clock) => {
  const bridge = makeBridge({ panes: ["p"], submit: async () => { throw new herdr.HerdrError("agent_not_ready", "not ready"); } });
  const first = bridge.tab(), older = bridge.delivery.pending.enqueue(first, "p", 1, "older", null, bridge.identity, false);
  bridge.close(first);
  clock.advance(5 * 60 * 1000);
  const second = bridge.tab(), newer = bridge.delivery.pending.enqueue(second, "p", 1, "newer", null, bridge.identity, false);
  bridge.close(second);
  clock.advance(60_001); bridge.delivery.pending.expire();
  const resumed = bridge.tab();
  bridge.delivery.attached(resumed, "p");
  await bridge.resend(resumed, 2, older.message.id, "p", undefined, "older");
  clock.advance(5 * 60 * 1000);
  const later = bridge.tab();
  bridge.delivery.attached(later, "p");
  expect(bridge.heldIds(later)).toEqual([newer.message.id]);
}));

const piHeader = (id: string, baseId = "base") =>
  JSON.stringify({ type: "session", version: 3, id }) + "\n"
  + JSON.stringify({ type: "message", id: baseId, parentId: null, message: { role: "assistant", content: [] } }) + "\n";
const piUser = (id: string, parentId: string, text: string) =>
  JSON.stringify({ type: "message", id, parentId, message: { role: "user", content: [{ type: "text", text }] } }) + "\n";

it.each(["before close", "after close", "overlapping reload", "same live browser", "no device", "read-only", "detach", "wrong browser", "wrong device", "revoked", "expired", "pending cap", "completed cap", "confirmation budget"] as const)(
  "resumes only exact, authorized Pi presentation receipts: %s", async (when) => {
    const root = temps.make("ovis-pi-resume-");
    const path = join(root, "session.jsonl"); paths.set("p", path);
    writeFiles(root, { "session.jsonl": piHeader("session") });
    const bridge = makeBridge({ options: { piReceiptLimit: 1 }, panes: ["p"], agent: "pi" });
    const mk = (deviceId: string | undefined = when === "no device" ? undefined : "device", resumeId: string = bridge.token, readOnly = false) =>
      bridge.makeClient({ deviceId, resumeId, readOnly });
    const first = mk();
    const sendImmediate = (to: Client, id: number, text: string) =>
      bridge.delivery.pendingFrames.submit(to, { type: "submit", id, pane_id: "p", text, payload: text, delivery: "immediate" });
    await sendImmediate(first, 1, "same");
    await bridge.serialize("p", () => {});
    const sent = bridge.messages(first).find((message) => message.error?.code === "pi_transcript_pending")!;
    expect(sent).toBeDefined();
    if (when === "confirmation budget") {
      appendFileSync(path, "x".repeat(16 * 1024 * 1024 + 1));
      await bridge.delivery.reconcilePiDeliveries("p");
      expect(bridge.messages(first).some((message) => message.id === sent.id && message.error?.code === "transcript_unconfirmed")).toBe(true);
      appendFileSync(path, "\n" + JSON.stringify({ type: "message", id: "new-base", parentId: "base", message: { role: "assistant", content: [] } }) + "\n");
      await sendImmediate(first, 2, "released");
      expect(bridge.answer(first, 2)).toMatchObject({ ok: true });
      await bridge.serialize("p", () => {});
      await bridge.delivery.reconcilePiDeliveries("p");
      await bridge.delivery.pendingFrames["pending-action"](first, { type: "pending-action", id: 3, pane_id: "p", pending_id: sent.id, action: "discard" });
      expect(bridge.pendingResult(first, 3)).toMatchObject({ ok: true });
      await sendImmediate(first, 4, "still full");
      expect(bridge.answer(first, 4)).toMatchObject({ ok: false, code: "pending_limit" });
      expect(bridge.typedText).toEqual(["same", "released"]);
      return;
    }
    const append = () => appendFileSync(path, piUser("ours", "base", "same"));
    if (when === "pending cap") {
      let lastToken = "";
      for (let index = 0; index < 1025; index++) {
        lastToken = crypto.randomUUID();
        const owner = mk("device", lastToken);
        await sendImmediate(owner, index + 10, "waiting");
        await bridge.serialize("p", () => {});
        bridge.close(owner);
      }
      const dropped = mk("device", lastToken);
      bridge.delivery.attached(dropped, "p");
      await bridge.serialize("p", () => {});
      expect(bridge.frames.get(dropped)!.filter((frame) => frame.type === "pending-messages")).toEqual([]);
      expect(bridge.typedText).toHaveLength(1026);
      return;
    }
    if (when === "completed cap") {
      append(); await bridge.delivery.reconcilePiDeliveries("p");
      let parent = "ours";
      for (let index = 0; index < 1025; index++) {
        await sendImmediate(first, index + 10, `turn-${index}`);
        await bridge.serialize("p", () => {});
        const lastId = `entry-${index}`;
        appendFileSync(path, piUser(lastId, parent, `turn-${index}`));
        parent = lastId;
        await bridge.delivery.reconcilePiDeliveries("p");
      }
      bridge.close(first);
      const resumed = mk(); bridge.delivery.attached(resumed, "p");
      await bridge.serialize("p", () => {});
      const removals = bridge.removed(resumed);
      expect(removals).toHaveLength(1024);
      expect(removals.some((item) => item.id === sent.id)).toBe(false);
      expect(bridge.typedText).toHaveLength(1026);
      return;
    }
    if (when === "before close") { append(); await bridge.delivery.reconcilePiDeliveries("p"); }
    if (when === "revoked") bridge.revoked.add(first);
    const overlap = when === "overlapping reload" ? mk() : undefined;
    if (overlap) bridge.delivery.attached(overlap, "p");
    if (when === "detach") first.data.attached.delete("p");
    else if (when !== "same live browser") bridge.close(first);
    if (when === "expired") {
      const original = Date.now;
      Date.now = () => original() + 11 * 60 * 1000;
      try { await bridge.delivery.reconcilePiDeliveries("p"); } finally { Date.now = original; }
    }
    if (when !== "before close" && when !== "after close") append();
    const next = when === "detach" ? first : overlap ?? mk(when === "wrong device" ? "different" : when === "no device" ? undefined : "device", when === "wrong browser" ? crypto.randomUUID() : bridge.token, when === "read-only");
    if (when === "detach") first.data.attached.set("p", { keepSize: false, receiptResumeId: bridge.token });
    bridge.delivery.attached(next, "p");
    await bridge.serialize("p", () => {});
    if (when === "after close") {
      await sendImmediate(next, 2, "blocked");
      expect(bridge.answer(next, 2)).toMatchObject({ ok: false, code: "pending_limit" });
      append();
    }
    await bridge.delivery.reconcilePiDeliveries("p");
    const consumed = bridge.removed(next).filter((item) => item.id === sent.id && item.outcome === "consumed");
    expect(consumed.length > 0).toBe(["before close", "after close", "overlapping reload", "no device", "detach"].includes(when));
    if (when === "same live browser") expect(bridge.messages(next)).toEqual([]);
    expect(bridge.typedText).toEqual(["same"]);
    if (when === "after close") {
      await sendImmediate(next, 3, "released");
      expect(bridge.answer(next, 3)).toMatchObject({ ok: true });
      expect(bridge.typedText).toEqual(["same", "released"]);
    }
  });

it.each(["identity", "transcript"] as const)("does not release another pane's slot after invalidation during %s lookup", async (at) => {
  const root = temps.make("ovis-pending-capacity-");
  writeFiles(root, { "p.jsonl": piHeader("p", "a0"), "q.jsonl": piHeader("q", "a0") });
  for (const pane of ["p", "q"]) paths.set(pane, join(root, `${pane}.jsonl`));
  const bridge = makeBridge({ options: { piReceiptLimit: 1 }, panes: ["p", "q"], agent: "pi" });
  const owner = bridge.makeClient({ deviceId: undefined, resumeId: undefined, panes: ["p", "q"] });
  const submit = async (id: number, pane: string, text: string) => {
    await bridge.delivery.pendingFrames.submit(owner, { type: "submit", id, pane_id: pane, text, payload: text, delivery: "immediate" });
    await bridge.serialize(pane, () => {});
    return bridge.answer(owner, id);
  };
  expect(await submit(1, "p", "old")).toMatchObject({ ok: true });
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  lookup = { at, entered: entered.resolve, release: resume.promise };
  const running = bridge.delivery.reconcilePiDeliveries("p");
  try {
    await entered.promise;
    bridge.delivery.holdPendingPane("p", { code: "input_not_ready", message: "attachment restarting" });
    expect(await submit(2, "q", "new active")).toMatchObject({ ok: true });
    appendFileSync(paths.get("p")!, piUser("u1", "a0", "old"));
  } finally { resume.resolve(); }
  await running;
  expect(await submit(3, "q", "must be rejected")).toMatchObject({ ok: false, code: "pending_limit" });
  expect(bridge.typedText).toEqual(["old", "new active"]);
  expect(bridge.frames.get(owner)!.some((frame) => frame.type === "pending-messages" && frame.pane_id === "p"
    && frame.removed?.some((item) => item.outcome === "consumed"))).toBe(false);
}, 10_000);

it.each([
  ["learned at an event, then left with the shell back in front under herdr's name for it", "event", "bash", "first_message_launch_ended"],
  ["bound at its queueing, then left before any event with the shell back in front under herdr's name for it", "queueing", "bash", "first_message_launch_ended"],
  ["bound at its queueing, then replaced by an agent of its kind exec'd at the shell's pid", "queueing", "codex", "pending_target_changed"],
] as const)("a first message whose launched agent was %s is held with that reason, keeps it, is refused by Send now, and is never typed", async (_case, bound, front, code) => {
  let named: string | null = null, snapshots = 0, leaveAt = 0, left: Processes | null = null;
  const bridge = makeBridge({
    sight: readySight((data) => { calls.push(`pty ${data}`); }),
    submit: async (_text, pane) => { calls.push(`submit ${pane}`); },
    snapshot: async () => {
      if (++snapshots === leaveAt && left) processes.set("L", left);
      return { panes: [{ pane_id: "L", terminal_id: "L", agent: named, agent_status: "working" }] } as SessionSnapshot;
    },
  });
  const owner = bridge.makeClient({ deviceId: undefined, resumeId: undefined, panes: ["L"] });
  const event = async () => { bridge.delivery.drainPending("L"); await bridge.serialize("L", () => {}); };
  const reasons = () => bridge.messages(owner, "L").map((item) => item.error?.code);
  let message;
  if (bound === "event") {
    processes.set("L", shellIn("bash"));
    message = await bridge.delivery.queueFirstMessage("L", "FIRST", "codex");
    processes.set("L", agentIn); named = "codex";
    await event();
    processes.set("L", shellIn(front));
  } else {
    named = "codex"; processes.set("L", agentIn);
    leaveAt = 2; left = shellIn(front);
    message = await bridge.delivery.queueFirstMessage("L", "FIRST", "codex", null, AGENT);
  }
  await event();
  expect(reasons().find((reason) => reason === "first_message_launch_ended" || reason === "pending_target_changed")).toBe(code);
  if (code === "first_message_launch_ended") { named = null; await event(); }
  expect(reasons().at(-1)).toBe(code);
  const steer = async (id: number, launchEnded: boolean) => {
    await bridge.delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id, pane_id: "L", pending_id: message.id, action: "steer", ...(launchEnded ? { launch_ended: true as const } : {}) });
    return bridge.pendingResult(owner, id);
  };
  expect(await steer(1, true)).toMatchObject({ ok: false, code });
  expect(await steer(2, false)).toMatchObject({ ok: false, code: "pending_target_changed" });
  await bridge.serialize("L", () => {});
  expect(reasons().at(-1)).toBe(code);
  expect(calls).toEqual([]);
});

// a child the agent runs as it starts (Claude Code's git, gh): herdr lists it in front before it names the agent
it.each([
  ["a child it runs as it starts, binds the agent herdr names next", [{ pid: CHILD, name: "git" }, { pid: AGENT, name: "codex" }], AGENT, "codex", "first_message_unattended"],
  ["a child it runs as it starts, still waits once that child ends before herdr names the agent", [{ pid: CHILD, name: "git" }, { pid: AGENT, name: "codex" }], AGENT, null, "first_message_unattended"],
  ["its agent, stays bound to it: a replacement of its kind gets it held", [{ pid: AGENT, name: "codex" }], REPLACEMENT, "codex", "pending_target_changed"],
] as const)("a first message queued before herdr names its agent, with in front %s", async (_case, front, next, later, code) => {
  let named: string | null = null;
  const bridge = makeBridge({
    sight: readySight(),
    submit: async (_text, pane) => { calls.push(`submit ${pane}`); },
    snapshot: async () => ({ panes: [{ pane_id: "L", terminal_id: "L", agent: named, agent_status: "working" }] }) as SessionSnapshot,
  });
  const owner = bridge.makeClient({ deviceId: undefined, resumeId: undefined, panes: ["L"] });
  processes.set("L", { shell_pid: SHELL, foreground_processes: [...front] });
  await bridge.delivery.queueFirstMessage("L", "FIRST", "codex");
  processes.set("L", { shell_pid: SHELL, foreground_processes: [{ pid: next, name: "codex" }] }); named = later;
  bridge.delivery.drainPending("L");
  await bridge.serialize("L", () => {});
  expect(bridge.messages(owner, "L").map((item) => item.error?.code).at(-1)).toBe(code);
});

const MAC_CLAUDE = (pid: number) => ({ pid, name: "2.1.3", argv0: "Claude", argv: ["Claude"] });
const DSH_HOST = { pid: AGENT, name: "node", argv: ["/usr/bin/node", "/home/u/.dsh/profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui/lib/types/dsh-adapter/host-entry.js"] };
it.each([
  ["codex behind a child, unnamed, stays in front", "codex", null, [{ pid: CHILD, name: "git" }, { pid: AGENT, name: "codex" }], { pid: AGENT, name: "codex" }, "sent"],
  ["codex behind a child, unnamed, then replaced", "codex", null, [{ pid: CHILD, name: "git" }, { pid: AGENT, name: "codex" }], { pid: REPLACEMENT, name: "codex" }, "pending_target_changed"],
  ["macOS native Claude behind a child, named, then replaced", "claude", "claude", [{ pid: CHILD, name: "security" }, MAC_CLAUDE(AGENT)], MAC_CLAUDE(REPLACEMENT), "pending_target_changed"],
  ["dsh-tui's host, unnamed, then replaced", "dsh-tui", null, [DSH_HOST], { pid: REPLACEMENT, name: "dsh-tui" }, "pending_target_changed"],
  ["codex named, listed without argv beside a child, stays in front", "codex", "codex", [{ pid: AGENT, name: "node" }, { pid: CHILD, name: "git" }], { pid: AGENT, name: "node" }, "sent"],
  ["codex named, listed without argv beside a child, then replaced", "codex", "codex", [{ pid: AGENT, name: "node" }, { pid: CHILD, name: "git" }], { pid: REPLACEMENT, name: "codex" }, "pending_target_changed"],
] as const)("a first message queued with in front %s: %s", async (_case, kind, namedAtQueue, front, next, outcome) => {
  const registered = Object.hasOwn(SHELL_AGENTS, "dsh-tui");
  if (!registered) SHELL_AGENTS["dsh-tui"] = isDshProcess;
  try {
    let named: string | null = namedAtQueue;
    const bridge = makeBridge({
      sight: readySight(),
      submit: async (_text, pane) => { calls.push(`submit ${pane}`); },
      snapshot: async () => ({ panes: [{ pane_id: "L", terminal_id: "L", agent: named, agent_status: "idle" }] }) as SessionSnapshot,
    });
    const owner = bridge.makeClient({ deviceId: undefined, resumeId: undefined, panes: ["L"] });
    processes.set("L", { shell_pid: SHELL, foreground_processes: [...front] });
    const message = await bridge.delivery.queueFirstMessage("L", "FIRST", kind, owner.data.connectionId);
    bridge.delivery.pending.status("L", "idle");
    expect(bridge.delivery.pending.next("L")).toMatchObject({ message: { id: message.id }, identity: { processPid: AGENT } });
    processes.set("L", { shell_pid: SHELL, foreground_processes: [next] }); named = kind;
    bridge.delivery.drainPending("L");
    await bridge.serialize("L", () => {});
    const codes = bridge.messages(owner, "L").filter((item) => item.id === message.id).map((item) => item.error?.code);
    if (outcome === "sent") {
      expect(calls).toEqual(["read L"]);
      expect(codes).not.toContain("pending_target_changed");
    } else {
      expect(calls).toEqual([]);
      expect(codes.at(-1)).toBe(outcome);
    }
  } finally { if (!registered) delete SHELL_AGENTS["dsh-tui"]; }
});

it("keeps the owner's held row sendable when its own Send now fails before anything is typed", async () => {
  const bridge = makeBridge({
    sight: readySight(),
    snapshot: async (): Promise<SessionSnapshot> => { throw new Error("herdr unreachable before any write"); },
  });
  const owner = bridge.makeClient({ resumeId: undefined });
  const item = bridge.delivery.pending.enqueue(owner, "p", 1, "held text", null, { agent: null, terminalId: "p", session: null }, true);
  await bridge.delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id: 10, pane_id: "p", pending_id: item.message.id, action: "steer" });
  expect(bridge.pendingResult(owner, 10)).toMatchObject({ ok: false, code: "submit_failed" });
  expect(bridge.typedText).toEqual([]);
  expect(bridge.delivery.pending.list(owner, "p")[0]?.state).toBe("held");
  expect(() => bridge.delivery.pending.enqueue(owner, "p", 2, "another", null, { agent: null, terminalId: "p", session: null })).not.toThrow();
});

it.skipIf(Boolean(process.env["CLAUDE_CONFIG_DIR"]))("holds a message queued for a claude attach job's session once that job's state cannot be read before Send now (#2125)", async () => {
  const JOB = "dc5643bd", SESSION_A = "0b8e6f0e-8d3f-4c1a-9a53-6c2b7a1d9e42";
  const home = temps.make("ovis-pending-attach-");
  const state = join(home, ".claude", "jobs", JOB, "state.json");
  writeFiles(home, { [`.claude/jobs/${JOB}/state.json`]: JSON.stringify({ sessionId: `${JOB}-6228-4376-a66c-ad9820b26f37`, resumeSessionId: SESSION_A }) });
  const real = claudeStore.claudeForegroundSession;
  let missed = 0;
  const session = spyOn(claudeStore, "claudeForegroundSession").mockImplementation(async (found) => {
    if (missed === 0) return real(found, home);
    missed--;
    return null;
  });
  const bridge = makeBridge({
    panes: ["p"], agent: "claude",
    sight: readySight((data) => { calls.push(`pty ${data}`); }),
    submit: async (_text, pane) => { calls.push(`submit ${pane}`); },
  });
  const owner = bridge.makeClient({ resumeId: undefined });
  // The reader consults the client's real HOME, so this stand-in must own the fixture store.
  const child = Bun.spawn([process.execPath, "-e", "process.stdin.resume(); console.log('ready')"], {
    env: { PATH: process.env["PATH"] ?? "", HOME: home }, stdin: "pipe", stdout: "pipe",
  });
  try {
    const reader = child.stdout.getReader();
    const ready = await reader.read();
    reader.releaseLock();
    expect(ready.done).toBe(false);
    processes.set("p", { shell_pid: SHELL, foreground_processes: [{ pid: child.pid, name: "claude", argv: ["claude", "attach", JOB] }] });
    const item = bridge.delivery.pending.enqueue(owner, "p", 1, "for session A", null, { agent: "claude", terminalId: "p", session: null, claudeSession: SESSION_A }, true);
    const steer = async (id: number) => {
      await bridge.delivery.pendingFrames["pending-action"](owner, { type: "pending-action", id, pane_id: "p", pending_id: item.message.id, action: "steer", resend_generation: id });
      return bridge.pendingResult(owner, id);
    };
    expect(await steer(10)).not.toMatchObject({ code: "pending_target_changed" });
    expect(calls).toEqual(["read p"]);
    missed = 1;
    expect(await steer(11)).not.toMatchObject({ code: "pending_target_changed" });
    expect(missed).toBe(0);
    expect(calls).toEqual(["read p", "read p"]);
    writeFileSync(state, '{"sessionId":');
    expect(await steer(12)).toMatchObject({ ok: false, code: "pending_target_changed" });
    expect(calls).toEqual(["read p", "read p"]);
    expect(bridge.delivery.pending.list(owner, "p")).toMatchObject([{ id: item.message.id, state: "held" }]);
  } finally { session.mockRestore(); child.kill(); await child.exited; }
});
