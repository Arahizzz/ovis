import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAP_CONTRACT, FAP_FACE, type HarnessToolSetting } from "../../shared/harness-tool.ts";
import type { Machine } from "../../shared/machines.ts";
import type { Terminal, TerminalRunParams } from "../herdr-core/hc-api.generated.ts";
import { AcpChildren } from "../acp/children.ts";
import { lineCall } from "../line-call.ts";
import { handlePromptRequest } from "../prompt.ts";
import { tempTracker } from "../server-test-helpers.ts";
import { CARD_COOLDOWN_MS, CrossPcCards, crossPcCards, type Card } from "./cards.ts";
import type { FapCore } from "./drivers/core.ts";
import { AgentToolHub, type AgentToolHub as Hub } from "./hub.ts";
import { chatSentThroughFap, revokeAlways, useAgentToolHub } from "./launch.ts";
import { Ledger } from "./ledger.ts";

const A_AT_B = "a1b2c3d4e5f60718";
const temps = tempTracker("fap-cross-pc-");
let dir: string, a: AgentToolHub, b: AgentToolHub, token: string, clock: number, cards: CrossPcCards;
let settingA: HarnessToolSetting, settingB: HarnessToolSetting, desk: Partial<Machine>, cardWaitMs: number | undefined;
const toB: Record<string, any>[] = [], reachedB: (() => void)[] = [], runs: TerminalRunParams[] = [];
const terminals = new Map<string, Partial<Terminal>>();
let holdB: Promise<void> | null = null, onExec = () => {}, onRun = () => {}, tick = 0;
let reachedHold: Promise<void> = Promise.resolve(), heldReached: (() => void) | null = null;
let version: { mockRestore(): void };

const core: FapCore = {
  run: async (spec) => {
    onRun();
    runs.push(spec);
    const address = spec.on ? `lab/t${20 + runs.length}` : `t${20 + runs.length}`;
    const t = { address, labels: spec.labels ?? {}, reported: true, status: { state: "idle" }, turn: 0, finished_ms: null } as Partial<Terminal>;
    terminals.set(address, t);
    return t as Terminal;
  },
  get: async (address) => { clock += tick; return (terminals.get(address) as Terminal | undefined) ?? null; },
  send: async () => ({ turn: 0, status: "working", started: true }),
  interrupt: async () => ({ key: "esc", outcome: "stopped" }),
  kill: async (address) => { terminals.set(address, { ...terminals.get(address), finished_ms: 1 }); },
  events: () => () => {},
};
const pc = (machine: Partial<Machine>) => ({ enabled: true, error: null, snapshot: null, state: "connected", ...machine }) as Machine;
const call = (verb: string, args: object, ms = 60_000) => lineCall(a.address, { id: 1, contract: FAP_CONTRACT, token, verb, args }, ms) as Promise<Record<string, any>>;
const raised = () => new Promise<Card>((done) => { const off = cards.onRaise((card) => { off(); done(card); }); });
const answer = (card: Card, option: 0 | 1 | 2) => { clock += 2_000; return cards.answer({ pane_id: card.ask.pane, prompt_id: card.id, option_index: option } as never, "phone"); };
const audit = (at: string) => readFileSync(join(at, "audit.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
const peerCall = (who: { id: string; role: "drive" | "watch" }, verb: string, args: object, run = "r1") =>
  b.device({ contract: FAP_CONTRACT, verb, args, caller: { run } }, who, new AbortController().signal) as Promise<Record<string, any>>;

const ask = { harness: "claude", on: "desk", key: "k1", task: "say hi", cwd: tmpdir() };

const openWithChoice = async (choice: 0 | 1 | 2, args: object = ask) => {
  const card = raised();
  const pending = call("open", args);
  const shown = await card;
  expect(answer(shown, choice)).toBe("answered");
  return { shown, result: await pending };
};

const makeB = () => new AgentToolHub({
  dir: join(dir, "b"), setting: () => settingB, acp: new AcpChildren(join(dir, "b", "acp")),
  core, resolve: () => null, which: () => "/bin/claude", now: () => clock, cards: new CrossPcCards(() => clock),
});
const makeA = () => new AgentToolHub({
  dir: join(dir, "a"), setting: () => settingA, acp: new AcpChildren(join(dir, "a", "acp")),
  core, resolve: () => null, which: () => "/bin/claude", now: () => clock, cards, get cardWaitMs() { return cardWaitMs; },
  machines: () => [pc({ id: "local", name: "here", kind: "local" }), pc(desk), pc({ id: "hc-abc", name: "lab", kind: "hc" })],
  reach: (id) => id === "m-desk" ? { url: "http://desk.test", token: "a-at-b" } : undefined,
  machineExec: async () => { onExec(); return { code: 0, stdout: "2.1.330 (Claude Code)", stderr: "" }; },
  fetch: (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (holdB && body.verb === "read") { const hold = holdB; holdB = null; heldReached?.(); await hold; }
    toB.push(body);
    for (const done of reachedB.splice(0)) done();
    return new Response(JSON.stringify(await b.device(body, { id: A_AT_B, role: "drive" }, new AbortController().signal)));
  }) as never,
});

beforeEach(() => {
  dir = temps.make();
  clock = Date.now(); toB.length = 0; runs.length = 0; terminals.clear(); cardWaitMs = undefined; tick = 0; holdB = null; onExec = () => {}; onRun = () => {};
  ({ promise: reachedHold, resolve: heldReached } = Promise.withResolvers<void>());
  settingA = { level: "start", depth: 1, harnesses: ["claude"] };
  settingB = { level: "start", depth: 1, harnesses: ["claude"] };
  desk = { id: "m-desk", name: "desk", kind: "relay", relay: { server_id: "relay-desk", relay: "relay.test" } };
  cards = new CrossPcCards(() => clock);
  version = spyOn(AcpChildren.prototype, "versionOutput").mockResolvedValue("2.1.330 (Claude Code)");
  terminals.set("t1", { address: "t1", labels: {}, reported: true, status: { state: "working" }, turn: 0, finished_ms: null });
  b = makeB();
  a = makeA();
  const key = a.runs.reserve();
  key.bind({ self: "t1", root: key.id, started_by: null, depth: 0, harness: "claude" });
  token = readFileSync(key.tokenFile, "utf8");
  a.listen();
});
afterEach(() => { version.mockRestore(); a.close(); b.close(); temps.cleanup(); });

it("refuses remote creates with content before raising a card that omits the first message", async () => {
  cardWaitMs = 0;
  const raised: Card[] = [];
  const off = cards.onRaise(card => raised.push(card));
  try {
    const create = (args: object) => lineCall(a.address, { id: 1, contract: FAP_FACE, token, verb: "thread_create",
      args: { harness: "claude", device: "desk", cwd: tmpdir(), idempotency_key: "face-start", ...args } }, 5_000);
    expect(await create({ model: "haiku", content: [{ type: "text", text: "x".repeat(4_001) }] })).toMatchObject({
      kind: "error", error: { code: "unsupported", details: { param: "content" } },
    });
    expect(raised).toEqual([]);
    expect(await create({ model: "haiku", prompt: "x".repeat(4_001) })).toMatchObject({ kind: "error" });
    expect(raised).toEqual([]);
    cardWaitMs = undefined;
    const card = new Promise<Card>(resolve => { const off = cards.onRaise(value => { off(); resolve(value); }); });
    const start = create({ model: "haiku", prompt: "visible first task" });
    const shown = await card;
    expect(raised).toHaveLength(1);
    expect(shown.ask).toMatchObject({ task: "visible first task" });
    expect(toB).toEqual([]);
    expect(answer(shown, 1)).toBe("answered");
    expect(await start).toMatchObject({ kind: "ok", prompt: { delivery: "new_turn" } });
    expect(toB).toEqual([expect.objectContaining({ verb: "open", args: expect.objectContaining({ task: "visible first task" }) })]);
  } finally { off(); }
});

it("nothing reaches the other PC until a person allows it on the card, and a denial starts nothing there", async () => {
  const card = raised(), pending = call("open", ask);
  const shown = await card;
  expect(shown.ask).toMatchObject({ pane: "t1", machine: { id: "m-desk", name: "desk" }, harness: "claude", task: "say hi" });
  expect(cards.shown("t1")?.id).toBe(shown.id);
  expect(toB).toEqual([]);
  expect(answer(shown, 0)).toBe("answered");
  expect(await pending).toMatchObject({ error: { code: "not_granted" } });
  expect(toB).toEqual([]);
  expect(await call("open", ask)).toMatchObject({ error: { code: "not_granted" } });
  expect(audit(join(dir, "a")).at(-1)).toMatchObject({ verb: "approve", principal: "device", run: "device:phone", machine: "m-desk", stop_reason: "denied" });
});

it("an Allow starts once on that PC's Ovis as pc principal, survives restarts, and routes read/close", async () => {
  const { result: opened } = await openWithChoice(1);
  expect(opened).toMatchObject({ kind: "session", session: { address: "m-desk/t21", machine: "m-desk", harness: "claude", owner: "agent" }, sent: { accepted: true, key: "k1" }, receipt: { verb: "open" } });
  expect(toB).toHaveLength(1);
  expect(toB[0]).toMatchObject({ verb: "open", args: { harness: "claude", task: "say hi", cwd: tmpdir() } });
  expect(toB[0]!.caller?.run).toBeString();
  expect(runs[0]).toMatchObject({ argv: ["/bin/claude", "--permission-mode", "default"], no_parent: true });
  expect(audit(join(dir, "b")).find((r) => r.verb === "open")).toMatchObject({ principal: "pc" });
  expect(await call("open", ask)).toMatchObject({ kind: "session", session: { address: "m-desk/t21" }, receipt: { duplicate: true } });
  expect(await call("open", { ...ask, task: "something else" })).toMatchObject({ error: { code: "bad_request" } });
  expect(toB).toHaveLength(1);

  // Restart A and B: approved card never starts twice
  a.close(); cards = new CrossPcCards(() => clock); a = makeA(); a.listen();
  expect(await call("open", ask)).toMatchObject({ kind: "session", session: { address: "m-desk/t21" }, receipt: { duplicate: true } });
  expect(toB).toHaveLength(1);
  b.close(); b = makeB();
  expect(await b.device({ contract: FAP_CONTRACT, verb: "open", args: toB[0]!.args, caller: toB[0]!.caller }, { id: A_AT_B, role: "drive" }, new AbortController().signal)).toMatchObject({ kind: "session", session: { address: "t21" } });
  expect(runs).toHaveLength(1);

  expect(await call("read", { session: "m-desk/t21", what: "state" })).toMatchObject({ kind: "state", session: "m-desk/t21" });
  expect(await call("close", { session: "m-desk/t21" })).toMatchObject({ kind: "closed", session: "m-desk/t21" });
  expect(await call("read", { session: "m-desk/t21", what: "state" })).toMatchObject({ error: { code: "unknown_session" } });
});

it("handles Antigravity Allow, deferred waiting_human Allow, and wait_s turn waiting", async () => {
  settingA = { level: "start", depth: 1, harnesses: ["agy"] };
  settingB = { level: "start", depth: 1, harnesses: ["agy"] };
  const { shown, result } = await openWithChoice(1, { ...ask, harness: "agy" });
  expect(shown.ask).toMatchObject({ harness: "agy" });
  expect(result).toMatchObject({ error: { code: "start_failed", message: expect.stringContaining("no supported ACP adapter") } });
  expect(toB).toEqual([expect.objectContaining({ verb: "open", caller: { run: expect.any(String) }, args: expect.objectContaining({ harness: "agy" }) })]);

  settingA = { level: "start", depth: 1, harnesses: ["claude"] };
  settingB = { level: "start", depth: 1, harnesses: ["claude"] };
  toB.length = 0;
  cardWaitMs = 0;
  const card = raised();
  expect(await call("open", { ...ask, key: "kw" })).toMatchObject({ error: { code: "waiting_human" } });
  const waitingCard = await card;
  expect(toB).toEqual([]);
  expect(await call("open", { ...ask, key: "kw" })).toMatchObject({ error: { code: "waiting_human" } });
  const started = new Promise<void>((done) => reachedB.push(done));
  expect(answer(waitingCard, 1)).toBe("answered");
  await started;
  expect(await call("open", { ...ask, key: "kw" })).toMatchObject({ kind: "session", session: { address: "m-desk/t21" } });
  expect(toB).toHaveLength(1);

  cardWaitMs = undefined;
  tick = 1_000;
  const { result: waited } = await openWithChoice(1, { ...ask, key: "k-wait", wait_s: 5 });
  expect(waited).toMatchObject({ kind: "session", session: { address: "m-desk/t22" }, sent: { accepted: true } });
  expect("state" in waited || "result" in waited).toBe(true);
  expect(toB.map((body) => [body.verb, body.args.what, body.args.wait_s])).toContainEqual(["read", "result", 5]);
});

it("withdraws cards on grant/run/identity changes and enforces cooldowns, busy, length, and pre-card refusals", async () => {
  // Pre-card refusals raise no card
  let shownCount = 0;
  const off = cards.onRaise(() => { shownCount++; });
  expect(await call("open", { ...ask, task: "x".repeat(4_001) })).toMatchObject({ error: { code: "bad_request" } });
  const { key: _k, ...keyless } = ask;
  expect(await call("open", keyless, 5_000)).toMatchObject({ error: { code: "bad_request" } });
  desk = { ...desk, view_only: true };
  expect(await call("open", ask, 5_000)).toMatchObject({ error: { code: "unsupported" } });
  desk = { ...desk, view_only: undefined, kind: "ssh" };
  expect(await call("open", { ...ask, key: "k2" }, 5_000)).toMatchObject({ error: { code: "unsupported" } });
  expect(await call("open", { ...ask, key: "k3", on: "lab", wire: "acp" }, 5_000)).toMatchObject({ error: { code: "unsupported" } });
  expect(await call("open", { ...ask, key: "k4", on: "lab", fork_from: "t5" }, 5_000)).toMatchObject({ error: { code: "unsupported", message: expect.stringContaining("fork without device") } });
  expect(await call("open", { ...ask, key: "k4", on: "lab", permission_preset: "auto" }, 5_000)).toMatchObject({ error: { code: "unsupported", message: expect.stringContaining("preset wider than read-only") } });
  expect(shownCount).toBe(0);
  off();
  for (const verb of ["read", "close", "interrupt"]) {
    expect(await a.device({ contract: FAP_CONTRACT, verb, args: { session: "lab/t3", ...(verb === "read" && { what: "state" }) } }, { id: "phone", role: "drive" }, new AbortController().signal)).toMatchObject({ error: { code: "unsupported" } });
  }
  desk = { id: "m-desk", name: "desk", kind: "relay", relay: { server_id: "relay-desk", relay: "relay.test" } };

  // First-second Allow refused, concurrent second card busy, denial triggers cooldown
  let card = raised(), pending = call("open", ask);
  let shown = await card;
  expect(cards.answer({ pane_id: "t1", prompt_id: shown.id, option_index: 1 } as never, "phone")).toBe("invalid");
  expect(await call("open", { ...ask, key: "k3" }, 5_000)).toMatchObject({ error: { code: "busy" } });
  answer(shown, 0);
  await pending;
  expect(await call("open", { ...ask, key: "k4" }, 5_000)).toMatchObject({ error: { code: "rate_limited" } });

  // Grant change withdraws pending card; changed PC identity rejects approved card
  clock += CARD_COOLDOWN_MS;
  card = raised(); pending = call("open", { ...ask, key: "k5" }); shown = await card;
  settingA = { ...settingA, harnesses: [] }; a.settingsChanged();
  expect(shown.state).toMatchObject({ state: "withdrawn" });
  expect(cards.shown("t1")).toBeUndefined();
  expect(await pending).toMatchObject({ error: { code: "not_granted" } });

  settingA = { ...settingA, harnesses: ["claude"] };
  clock += CARD_COOLDOWN_MS;
  card = raised(); pending = call("open", { ...ask, key: "k6" }); shown = await card;
  desk = { ...desk, kind: "relay", server_id: undefined, relay: { server_id: "another-pc", relay: "relay.test" } } as Partial<Machine>;
  answer(shown, 1);
  expect(await pending).toMatchObject({ error: { code: "not_granted", message: expect.stringContaining("no longer the one") } });
  expect(toB).toEqual([]);

  // Revoking the run withdraws its pending card
  desk = { id: "m-desk", name: "desk", kind: "relay", relay: { server_id: "relay-desk", relay: "relay.test" } };
  clock += CARD_COOLDOWN_MS;
  card = raised(); const revokedPending = call("open", { ...ask, key: "k7" }, 5_000).catch(() => null);
  shown = await card;
  a.runs.revoke(JSON.parse(readFileSync(join(dir, "a", "runs.json"), "utf8"))[0].run.id);
  expect(cards.shown("t1")).toBeUndefined();
  expect(shown.state).toMatchObject({ state: "withdrawn" });
  await revokedPending;
});

it("the other PC enforces device auth, depth leaf invariant, isolation, and run-revocation cleanup", async () => {
  const open = { harness: "claude", cwd: tmpdir(), key: "fap-on.x" };
  expect(await peerCall({ id: "open", role: "drive" }, "open", open)).toMatchObject({ error: { code: "not_granted" } });
  expect(await peerCall({ id: A_AT_B, role: "watch" }, "open", open)).toMatchObject({ error: { code: "not_granted" } });
  expect(await peerCall({ id: A_AT_B, role: "drive" }, "open", { ...open, on: "elsewhere" })).toMatchObject({ error: { code: "unsupported" } });
  expect(await peerCall({ id: A_AT_B, role: "drive" }, "ls", {})).toMatchObject({ error: { code: "unsupported" } });
  settingB = { ...settingB, harnesses: [] };
  expect(await peerCall({ id: A_AT_B, role: "drive" }, "open", open)).toMatchObject({ error: { code: "not_granted" } });

  settingB = { ...settingB, depth: 2, harnesses: ["claude"] };
  expect(await peerCall({ id: A_AT_B, role: "drive" }, "open", open)).toMatchObject({ kind: "session", session: { address: "t21" } });
  expect(runs).toHaveLength(1);
  terminals.set("t21", { ...terminals.get("t21")!, status: { state: "working" } });
  expect(await peerCall({ id: A_AT_B, role: "drive" }, "send", { session: "t21", task: "more", delivery: "follow_up" })).toMatchObject({ error: { code: "busy" } });
  expect(JSON.parse(readFileSync(join(dir, "b", "children.json"), "utf8")).find((r: { terminal: string }) => r.terminal === "t21").queue).toBeUndefined();
  terminals.set("t21", { ...terminals.get("t21")!, status: { state: "idle" } });

  terminals.set("t7", { address: "t7", labels: { "ovis.owner": "user" }, reported: true, status: { state: "idle" }, turn: 0, finished_ms: null });
  expect(await peerCall({ id: A_AT_B, role: "drive" }, "close", { session: "t21" }, "r2")).toMatchObject({ error: { code: "unknown_session" } });
  expect(await peerCall({ id: "0f0e0d0c0b0a0908", role: "drive" }, "close", { session: "t21" })).toMatchObject({ error: { code: "unknown_session" } });
  expect(await peerCall({ id: A_AT_B, role: "drive" }, "send", { session: "t7", task: "hi" })).toMatchObject({ error: { code: "unknown_session" } });

  // Stays a leaf even when depth limit is raised later
  const child = JSON.parse(readFileSync(join(dir, "b", "runs.json"), "utf8")).find((r: { run: { self: string } }) => r.run.self === "t21");
  expect(child.run.depth).toBe(2);
  settingB = { ...settingB, depth: 3 };
  expect([...readFileSync(join(dir, "b", "children.json"), "utf8").matchAll(/"fromPeer":true/g)]).toHaveLength(1);
  b.listen();
  const scope = await lineCall(b.address, { id: 1, contract: FAP_CONTRACT, token: readFileSync(join(dir, "b", "tokens", `${child.run.id}.token`), "utf8"), verb: "scope", args: {} }, 5_000) as { verbs: string[] };
  expect(scope.verbs).not.toContain("open");

  // Run revoked mid-hc-start kills the new terminal
  onRun = () => b.runs.revokeAll();
  expect(await peerCall({ id: A_AT_B, role: "drive" }, "open", { harness: "claude", cwd: tmpdir(), key: "fap-on.z" })).toMatchObject({ error: { code: "start_failed" } });
  expect(terminals.get("t22")).toMatchObject({ finished_ms: 1 });
});

it("runs Tier-C hc-only machines with guess results and refuses unpinned harnesses", async () => {
  const { shown, result } = await openWithChoice(1, { ...ask, on: "lab", cwd: "/home/elsewhere" });
  expect(shown.ask.machine).toMatchObject({ id: "hc-abc", kind: "hc" });
  expect(result).toMatchObject({ kind: "session", session: { address: "lab/t21", machine: "hc-abc", tier: "C" } });
  expect(runs[0]).toMatchObject({ on: "abc", no_parent: true, env: {}, cwd: "/home/elsewhere", argv: ["claude", "--permission-mode", "default"] });
  expect(runs[0]!.parent).toBeUndefined();
  expect(toB).toEqual([]);
  terminals.set("lab/t21", { ...terminals.get("lab/t21"), turn: 1, status: { state: "idle" } });
  await call("read", { session: "lab/t21", what: "state" });
  clock += 16_000;
  expect(await call("read", { session: "lab/t21", what: "result" })).toMatchObject({ kind: "result", end_from: "terminal", turn_end: "weak", fidelity: "guess", answer_from: null });
  settingA = { ...settingA, harnesses: ["claude", "pi"] };
  expect(await call("open", { ...ask, harness: "pi", on: "lab", key: "k9" }, 5_000)).toMatchObject({ error: { code: "unsupported" } });
});

it("manages Always allow pairs, queued/in-flight revocations, identity binding, and run cleanup", async () => {
  const { result: first } = await openWithChoice(2);
  expect(first).toMatchObject({ kind: "session", session: { address: "m-desk/t21" } });
  const [pair] = a.alwaysAllowed();
  expect(pair).toMatchObject({ caller: expect.any(String), pane: "t1", machine: { id: "m-desk", name: "desk" }, by: "phone" });

  let shown = 0;
  const off = cards.onRaise(() => { shown++; });
  expect(await call("open", { ...ask, key: "k2", task: "and again" })).toMatchObject({ kind: "session", session: { address: "m-desk/t22" } });
  expect(shown).toBe(0);
  expect(toB).toHaveLength(2);
  expect(audit(join(dir, "a")).filter((r) => r.verb === "approve").map((r) => r.stop_reason)).toEqual(["always", "always"]);

  // Queued send behind a slow call fails once pair is revoked
  const held = Promise.withResolvers<void>();
  holdB = held.promise;
  const slow = call("read", { session: "m-desk/t22", what: "state" });
  const queued = call("send", { session: "m-desk/t22", task: "more", key: "s0" });
  await reachedHold;
  expect(a.revokeAlways(pair!.id)).toBe(true);
  expect(a.alwaysAllowed()).toEqual([]);
  held.resolve();
  await slow;
  expect(await queued).toMatchObject({ error: { code: "not_granted" } });
  expect(toB.filter((body) => body.verb === "send")).toEqual([]);
  expect(await call("send", { session: "m-desk/t22", task: "more", key: "s1" })).toMatchObject({ error: { code: "not_granted" } });
  expect(await call("read", { session: "m-desk/t22", what: "state" })).toMatchObject({ kind: "state" });
  expect(await call("close", { session: "m-desk/t22" })).toMatchObject({ kind: "closed" });

  const { result: deniedAfterRevoke } = await openWithChoice(0, { ...ask, key: "k3" });
  expect(deniedAfterRevoke).toMatchObject({ error: { code: "not_granted" } });
  expect(shown).toBe(1);
  off();

  // Revoking mid-exec on Tier-C stops before starting
  clock += CARD_COOLDOWN_MS;
  await openWithChoice(2, { ...ask, on: "lab", key: "k-lab1" });
  const sentBefore = runs.length;
  onExec = () => { const [p] = a.alwaysAllowed(); if (p) a.revokeAlways(p.id); };
  expect(await call("open", { ...ask, on: "lab", key: "k-lab2", task: "go on" })).toMatchObject({ error: { code: "not_granted" } });
  expect(runs).toHaveLength(sentBefore);

  // Pair bound to PC identity and removed when run is revoked
  clock += CARD_COOLDOWN_MS;
  await openWithChoice(2, { ...ask, key: "k-id" });
  desk = { ...desk, relay: { server_id: "replaced", relay: "relay.test" } };
  expect((await openWithChoice(0, { ...ask, key: "k-id2" })).result).toMatchObject({ error: { code: "not_granted" } });
  desk = { ...desk, relay: { server_id: "relay-desk", relay: "relay.test" } };
  a.runs.revoke(JSON.parse(readFileSync(join(dir, "a", "runs.json"), "utf8"))[0].run.id);
  expect(a.alwaysAllowed()).toEqual([]);
});

it("persists cards, enforces spent-key retention, routes cards via prompt API, and guards HTTP/ledger/chat/stream helpers", async () => {
  // Persistence across restarts: waiting withdrawn, approved becomes unavailable
  const file = join(dir, "cards.json");
  const baseAsk = (pane: string, key: string, run = "r1") => ({ run, pane, caller: "claude", machine: { id: "m-desk", name: "desk", kind: "address" as const, server_id: null }, harness: "claude", cwd: null, task: null, wire: null, key });
  const before = new CrossPcCards(() => clock);
  before.persist(file);
  const waiting = before.raise(baseAsk("t1", "w")) as Card;
  const going = before.raise(baseAsk("t2", "g", "r2")) as Card;
  clock += 2_000;
  before.answer({ pane_id: "t2", prompt_id: going.id, option_index: 1 } as never, "phone");
  const after = new CrossPcCards(() => clock);
  after.persist(file);
  expect(after.find(waiting.ask)).toMatchObject({ state: { state: "withdrawn" } });
  expect(after.find(going.ask)).toMatchObject({ state: { state: "approved" }, outcome: { error: { code: "unavailable" } } });

  // Trimmed spent keys stay spent across reloads
  const spentList = new CrossPcCards(() => clock);
  spentList.persist(join(dir, "spent-cards.json"));
  for (let i = 0; i <= 256; i++) {
    const c = spentList.raise(baseAsk("t1", `k${i}`)) as Card;
    clock += 2_000;
    spentList.answer({ pane_id: "t1", prompt_id: c.id, option_index: 1 } as never, "phone");
  }
  expect(spentList.find(baseAsk("t1", "k0"))).toBe("spent");
  const reloaded = new CrossPcCards(() => clock);
  reloaded.persist(join(dir, "spent-cards.json"));
  expect(reloaded.find(baseAsk("t1", "k0"))).toBe("spent");

  // Prompt route: Deny first, owner-only answer
  const routeCard = crossPcCards.raise({ ...baseAsk("t-card", "k"), task: "say hi" }) as Card;
  const get = new URL("http://127.0.0.1/api/pane/prompt?pane_id=t-card");
  const shown = await (await handlePromptRequest(new Request(get), get))!.json() as { prompt: { id: string; options: { label: string }[]; body: string } };
  expect(shown.prompt).toMatchObject({ id: routeCard.id, kind: "approval", options: [{ label: "Deny" }, { label: "Allow once" }, { label: "Always allow this agent on desk" }] });
  expect(shown.prompt.body).toContain("say hi");
  const post = new URL("http://127.0.0.1/api/pane/prompt/answer"), body = JSON.stringify({ pane_id: "t-card", prompt_id: routeCard.id, option_index: 0 });
  expect((await handlePromptRequest(new Request(post, { method: "POST", body }), post))!.status).toBe(403);
  expect(routeCard.state.state).toBe("pending");
  expect((await handlePromptRequest(new Request(post, { method: "POST", body }), post, { answeredBy: "phone" }))!.status).toBe(200);
  expect(routeCard.state).toMatchObject({ state: "denied", by: "phone" });

  // HTTP revokeAlways + chatSentThroughFap error safety
  useAgentToolHub(a);
  try {
    expect(revokeAlways("any", false)).toBe("owner_only");
    expect(revokeAlways("none-such", true)).toBe("not_found");
  } finally { useAgentToolHub(null); }
  useAgentToolHub({ chatSent: () => { throw new Error("disk full"); } } as unknown as Hub);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try { expect(chatSentThroughFap("t1", "claude", "hi", "phone", Date.now())).toBeNull(); }
  finally { warn.mockRestore(); useAgentToolHub(null); }

  // Ledger reconciliation: parentless pc keeper restored, shell fallback ignored
  const l1 = Object.assign(Object.create(Ledger.prototype), { children: new Map(), launches: new Map([["r", { run: "r", parent: "", starter: "pc", harness: "claude", created: 1 }]]), save: () => {}, saveLaunches: () => {}, audit: () => ({}) }) as unknown as Ledger;
  await l1.reconcile({ terminals: async () => [{ address: "t1", parent: null, state: "live", labels: { "ovis.run": "r", "ovis.acp": "k" } }], forPane: () => ({ id: "k", harness: "claude" }), runsKeeper: () => true } as never);
  expect(l1.children.get("t1")).toMatchObject({ id: "k", parent: "" });
  const l2 = Object.assign(Object.create(Ledger.prototype), { children: new Map(), launches: new Map(), save: () => {}, saveLaunches: () => {}, audit: () => ({}) }) as unknown as Ledger;
  const shell = { address: "t1", parent: "t0", state: "live", argv: ["/bin/bash"], labels: { "ovis.run": "r", "ovis.acp": "k" } };
  expect(await l2.reconcile({ terminals: async () => [shell], forPane: () => undefined, runsKeeper: (t: typeof shell) => t.argv[0] !== "/bin/bash" } as never)).toEqual([shell] as never);
  expect(l2.children.size).toBe(0);
});

it.each([false, true])("a device events stream aborted during initial state read writes no lines (queuedEvent=%s)", async (emitQueued) => {
  await openWithChoice(1);
  const held = Promise.withResolvers<void>();
  holdB = held.promise;
  const lines: unknown[] = [], stop = new AbortController();
  const done = a.deviceEvents("phone", undefined, () => true, (line) => lines.push(line), stop.signal);
  await reachedHold;
  if (emitQueued) a.events.emit({ session: "m-desk/t21", type: "turn_started" });
  stop.abort();
  held.resolve();
  await done;
  expect(lines).toEqual([]);
});
