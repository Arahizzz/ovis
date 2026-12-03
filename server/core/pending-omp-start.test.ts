import { afterEach, expect, it, mock, spyOn } from "bun:test";
import * as herdr from "../herdr/client.ts";
import * as processStart from "../process-start.ts";
import { createSubmitText } from "./composer.ts";
import { connectionData } from "./connections.ts";
import { createPendingDelivery, FIRST_MESSAGE_OWNER } from "./pending.ts";

const ends: Array<() => Promise<void>> = [];
const REAL_NOW = Date.now.bind(Date);
const endAll = async () => { for (const end of ends.splice(0)) await end(); };
afterEach(async () => {
  await endAll();
  mock.restore();
});

type Frame = { type: string; [key: string]: unknown };
type Row = { id: string; state: string; text?: string; error?: { code: string }; waiting?: string };
const SHELL = 41000, OMP = 41001;
const INTEGRATED = ["omp", "-e", "/opt/herdr/herdr-omp-agent-state.ts"];
const SESSION = { agent: "omp", kind: "path", source: "herdr:omp", value: "/fixture/session.jsonl" };
const PASTE = "\u001b[200~first words\u001b[201~";
const SECOND = "\u001b[200~second words\u001b[201~";
const GONE = { code: "pane_not_found", message: "The pane ended; its pending messages were not sent" };

function omp(setup: { startedAgo?: number; argv?: readonly string[]; reported?: boolean; realSubmit?: boolean } = {}) {
  const calls: string[] = [], frames: Frame[] = [];
  const pane: Record<string, unknown> = {
    pane_id: "p", terminal_id: "p", workspace_id: "w", tab_id: "t", agent: "omp", agent_status: "idle", focused: false, revision: 0,
    ...(setup.reported ? { agent_session: SESSION } : {}),
  };
  const hooks: { look?: (n: number) => void; read?: (n: number) => void | Promise<void>; authorize?: () => void; processes?: (start: boolean) => "fail" | "empty" | undefined } = {};
  let looks = 0, reads = 0, asked = 0, allowed = true, skew = 0, typedCount = 0;
  const herdrNow = { silent: false, paneGone: false };
  spyOn(Date, "now").mockImplementation(() => REAL_NOW() + skew);
  let started: number | undefined;
  spyOn(processStart, "processStartedAt").mockImplementation(() => started ??= Date.now() - (setup.startedAgo ?? 0));
  spyOn(processStart, "processStartedAtAsync").mockResolvedValue(1000);
  spyOn(herdr, "paneProcessInfo").mockImplementation(async () => {
    asked += 1;
    const answer = hooks.processes?.((new Error().stack ?? "").includes("startingOmp"));
    if (answer === "fail") throw new herdr.HerdrError("herdr_unavailable", "herdr did not answer");
    return {
      pane_id: "p", shell_pid: SHELL,
      foreground_processes: answer === "empty" ? [] : pane["agent"] === "omp" ? [{ pid: OMP, name: "omp", argv: setup.argv ?? INTEGRATED }] : [{ pid: SHELL, name: "bash", argv: ["bash"] }],
    } as Awaited<ReturnType<typeof herdr.paneProcessInfo>>;
  });
  spyOn(herdr, "paneGet").mockImplementation(async () => {
    looks += 1; hooks.look?.(looks); calls.push("look");
    if (herdrNow.paneGone) throw new herdr.HerdrError("pane_not_found", "pane p not found");
    return { ...pane } as unknown as Awaited<ReturnType<typeof herdr.paneGet>>;
  });
  spyOn(herdr, "paneRead").mockImplementation(async () => { reads += 1; await hooks.read?.(reads); return { text: "" } as Awaited<ReturnType<typeof herdr.paneRead>>; });
  spyOn(herdr, "paneSendText").mockImplementation(async (_pane, text) => { calls.push(text); });
  spyOn(herdr, "paneSendKeys").mockImplementation(async (_pane, keys) => { calls.push(keys.join(",")); });
  const makePage = (sink: Frame[]) => {
    const page = { data: connectionData({ deviceId: undefined, readOnly: false }), getBufferedAmount: () => 0, send: (value: string) => { sink.push(JSON.parse(value) as Frame); return 1; } };
    page.data.attached.set("p", { keepSize: false });
    return page;
  };
  const owner = makePage(frames);
  const facts = { attached: true, origin: true, sameAttachment: true, samePty: true, sameClaim: true, claimed: true, member: true, ready: true, held: false, currentHeld: false, mirror: false, cols: 80 };
  let tail: Promise<unknown> = Promise.resolve();
  const serialize = <T,>(_pane: string, run: () => T | Promise<T>): Promise<T> => { const next = tail.catch(() => {}).then(run); tail = next; return next; };
  const clients = new Set<unknown>([owner]);
  const delivery = createPendingDelivery({
    options: { submitDelayMs: 0, ompReportPollMs: 1 }, clients, attachments: new Map(),
    sight: () => ({ facts: () => facts, write: () => {} }), serialize, lastTyped: new Map(), typedInto: () => typedCount,
    submitText: setup.realSubmit
      ? createSubmitText({ options: { submitDelayMs: 0 }, lastTyped: new Map(), attachments: new Map(), terminalAttach: async () => true, SUBMIT_DEADLINE_MS: 45_000, TYPED_SETTLE_MS: 0, DRAFT_CLEAR_WAIT_MS: 0, DRAFT_CLEAR_POLL_MS: 1, SUBMIT_DELAY_MS: 0 })
      : async () => { calls.push("immediate"); },
    authorizeSocket: () => { hooks.authorize?.(); if (!allowed) throw new herdr.HerdrError("read_only", "this device may only watch"); },
    clientSnapshot: async () => { if (herdrNow.silent) throw new herdr.HerdrError("herdr_unavailable", "herdr did not answer"); return { panes: herdrNow.paneGone ? [] : [pane] }; },
    omo: { sessionOf: () => null }, SUBMIT_DEADLINE_MS: 45_000, SUBMIT_DELAY_MS: 0, TYPED_SETTLE_MS: 0,
  } as unknown as Parameters<typeof createPendingDelivery>[0]);
  const result = (type: string, id: number) => frames.find((f) => f.type === type && f.id === id);
  const submitRes = (id = 5) => result("submit-result", id);
  const pendingRes = (id = 9) => result("pending-result", id);
  const listed = () => (frames.filter((f) => f.type === "pending-messages").at(-1)?.["messages"] ?? []) as Row[];
  const settled = async () => {
    for (let turn = 0; turn < 20; turn++) {
      for (let before: unknown; before !== tail;) { before = tail; await tail.catch(() => {}); }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  };
  const eventually = async (what: string, done: () => boolean) => {
    for (const deadline = performance.now() + 4_000; !done();) {
      if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}; calls ${JSON.stringify(calls)}`);
      await Bun.sleep(1);
    }
    await settled();
  };
  const rest = async () => { delivery.pending.status("p", "idle"); delivery.drainPending("p"); await settled(); };
  const submit = (opts: { id?: number; text?: string; payload?: string; delivery: "immediate" | "queue" | "hold"; typed?: boolean; page?: unknown }) =>
    delivery.pendingFrames.submit((opts.page ?? owner) as never, {
      type: "submit", id: opts.id ?? 5, pane_id: "p", text: opts.text ?? "second words",
      payload: opts.payload ?? (opts.delivery === "immediate" ? (opts.text ?? "second words") : "unused"),
      delivery: opts.delivery, ...(opts.typed ? { typed: true } : {}),
    } as never);
  const submitS = async (opts: Parameters<typeof submit>[0]) => { await submit(opts); await settled(); return submitRes(opts.id ?? 5); };
  const action = (pendingId: string, kind: "steer" | "discard", id = 9) =>
    delivery.pendingFrames["pending-action"](owner as never, { type: "pending-action", id, pane_id: "p", pending_id: pendingId, action: kind } as never);
  const actionS = async (pendingId: string, kind: "steer" | "discard", id = 9) => { await action(pendingId, kind, id); await settled(); return pendingRes(id); };
  const first = async (queued?: () => void): Promise<Row> => {
    const message = await delivery.queueFirstMessage("p", "first words", "omp", owner.data.connectionId, OMP);
    queued?.(); await rest();
    return message as unknown as Row;
  };
  const waitForOmp = async (): Promise<Row> => { const m = await first(); await eventually("the wait for omp", () => looks >= 2); return m; };
  const type = () => serialize("p", () => { typedCount += 1; calls.push("typed in the terminal"); });
  const typeAndHold = async () => { await type(); await eventually("the hold", () => listed()[0]?.state === "held"); };
  const report = () => { pane["agent_session"] = SESSION; };
  const firstSentThenTurnEnds = async () => {
    report(); await eventually("the first message's send", () => calls.includes("Enter"));
    pane["agent_status"] = "working"; delivery.pending.status("p", "working"); delivery.drainPending("p"); await settled();
    pane["agent_status"] = "idle"; await rest();
  };
  const ways = {
    "a queue request typed at once": () => submitS({ id: 1, text: "first words", delivery: "queue" }),
    "Send now of a held message": async () => {
      await submit({ id: 1, text: "first words", delivery: "hold" });
      return actionS((submitRes(1) as unknown as { pending: { id: string } }).pending.id, "steer", 2);
    },
    "a new pane's first message": async (until: () => boolean = () => calls.includes("Enter"), queued?: () => void): Promise<Frame | undefined> => {
      await first(queued); await eventually("the first message's send", until); return undefined;
    },
  };
  const typed = () => calls.filter((c) => c !== "look");
  const addPage = () => { const told: Frame[] = []; const page = makePage(told); clients.add(page); return { page, told }; };
  const paneEnds = () => { delivery.holdPendingPane("p", GONE); delivery.pending.forget("p"); };
  ends.push(async () => { paneEnds(); await settled(); });
  return {
    calls, typed, looks: () => looks, asked: () => asked, pane, facts, hooks, ways, first, waitForOmp, listed, rest, settled, eventually, serialize,
    delivery, owner, result, submitRes, pendingRes, paneEnds, clients, herdrNow, type, typeAndHold, frames, submit, submitS, action, actionS, addPage,
    firstSentThenTurnEnds, report, revoke: () => { allowed = false; }, advance: (ms: number) => { skew += ms; },
  };
}

type Way = "a queue request typed at once" | "Send now of a held message" | "a new pane's first message";
const WAYS: Way[] = ["a queue request typed at once", "Send now of a held message", "a new pane's first message"];
const BY_HAND: Way[] = ["a queue request typed at once", "Send now of a held message"];
const pendingRows = (frames: Frame[]) => frames.filter((f) => f.type === "pending-messages")
  .map((f) => (f["messages"] as Row[]).map((m) => `${m.state}${m.waiting ? " waiting" : ""}`).join());

it.each(WAYS)("types %s into an omp still starting only once its session is reported", async (way) => {
  const d = omp();
  d.hooks.look = (n) => { if (n === 3) { expect(d.typed(), "nothing is typed before omp takes an Enter").toEqual([]); d.report(); } };
  const answer = await d.ways[way]();
  expect(d.calls).toEqual(["look", "look", "look", PASTE, "Enter"]);
  if (answer) expect(answer).toMatchObject({ ok: true });
  expect(d.listed().filter((m) => m.state !== "sending")).toEqual([]);
});

it.each(WAYS)("types %s at once into an omp whose session is reported, with no look at its start", async (way) => {
  const d = omp({ reported: true });
  await d.ways[way]();
  expect(d.calls).toEqual([PASTE, "Enter"]);
});

it.each([
  ["that started half a minute ago: it takes input, reported or not", { startedAgo: 31_000 }],
  ["that loads no integration: nothing would report it", { argv: ["omp", "--no-extensions"] }],
] as const)("types a queued message at once into an omp %s", async (_case, setup) => {
  const d = omp(setup);
  await d.ways["a new pane's first message"]();
  expect(d.calls).toEqual([PASTE, "Enter"]);
});

it.each(WAYS)("types %s once the wait for an omp that never reports runs out, and says so in the server log", async (way) => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const d = omp();
  d.hooks.look = (n) => { if (n === 3) d.advance(30_001); };
  await d.ways[way]();
  expect(d.calls).toEqual(["look", "look", "look", PASTE, "Enter"]);
  expect(warn.mock.calls.flat().join(" ")).toContain("reported no session");
});

it.each(BY_HAND)("types nothing of %s when the omp it waited for quits while it starts, and says the pane changed", async (way) => {
  const d = omp();
  d.hooks.look = (n) => { if (n === 2) d.pane["agent"] = null; };
  expect(await d.ways[way]()).toMatchObject({ ok: false, code: "pending_target_changed" });
  expect(d.calls).toEqual(["look", "look"]);
  if (way === "Send now of a held message") expect(d.listed().map((m) => [m.state, m.error?.code])).toEqual([["held", "pending_target_changed"]]);
});

it("holds a new pane's first message when the omp started for it quits while it starts, with that reason", async () => {
  const d = omp();
  d.hooks.look = (n) => { if (n === 2) d.pane["agent"] = null; };
  await d.ways["a new pane's first message"](() => d.listed()[0]?.state === "held");
  expect([d.typed(), d.listed().map((m) => [m.state, m.error?.code])]).toEqual([[], [["held", "first_message_launch_ended"]]]);
});

it.each(BY_HAND.flatMap((way) => [[way, "its device may no longer type"], [way, "its page no longer has the pane ready"]] as const))(
  "stops waiting to type %s once %s, and types nothing", async (way, loss) => {
    const d = omp();
    d.hooks.look = (n) => { if (n === 2) { if (loss === "its device may no longer type") d.revoke(); else d.facts.ready = false; } };
    expect(await d.ways[way]()).toMatchObject({ ok: false });
    expect(d.calls).toEqual(["look", "look"]);
  });

it("leaves a new pane's first message queued for its page when that page may no longer type by omp's report", async () => {
  const d = omp();
  d.hooks.look = (n) => { if (n === 2) d.revoke(); else if (n === 3) d.report(); };
  await d.ways["a new pane's first message"](() => d.looks() >= 3);
  expect([d.calls, d.listed().map((m) => m.state)]).toEqual([["look", "look", "look"], ["queued"]]);
});

it.each([
  ["during the wait", "look", ["look", "look"]],
  ["before the wait", "read", []],
] as const)("types nothing of a message that waited past its deadline (%s)", async (_case, hook, expectedCalls) => {
  const d = omp();
  d.hooks[hook] = (n) => { if (n === 2) d.advance(45_001); };
  expect(await d.ways["a queue request typed at once"]()).toMatchObject({ ok: false, code: "submit_timeout" });
  expect(d.calls).toEqual([...expectedCalls]);
});

it.each([
  ["a queue request typed at once", false],
  ["a new pane's first message", true],
] as const)("waits until rest when omp is at work by its report: %s", async (way, isFirst) => {
  const d = omp();
  d.hooks.look = (n) => { if (n === 2) { d.report(); d.pane["agent_status"] = "working"; } };
  if (isFirst) {
    await d.ways["a new pane's first message"](() => d.looks() >= 2);
    expect(d.listed().map((m) => m.state)).toEqual(["queued"]);
  } else expect(await d.ways[way]()).toMatchObject({ ok: true, pending: { state: "queued" } });
  expect(d.typed()).toEqual([]);
  d.pane["agent_status"] = "idle";
  await d.rest();
  expect(isFirst ? d.calls : d.typed()).toEqual(isFirst ? ["look", "look", PASTE, "Enter"] : [PASTE, "Enter"]);
});

it("lets what is typed into the pane through while its first message waits for omp, and holds the message for it", async () => {
  const d = omp();
  d.hooks.look = (n) => { if (n === 2) void d.type(); };
  await d.ways["a new pane's first message"](() => d.listed()[0]?.state === "held");
  expect([d.calls, d.listed().map((m) => [m.state, m.error?.code, m.waiting])]).toEqual([["look", "look", "typed in the terminal"], [["held", "typed_while_waiting", undefined]]]);
  d.report(); await d.rest();
  expect(d.typed()).toEqual(["typed in the terminal"]);
  await d.actionS(d.listed()[0]!.id, "steer");
  expect(d.typed()).toEqual(["typed in the terminal", PASTE, "Enter"]);
});

it("holds every message that waits behind a starting omp once something is typed there, and none when nothing is", async () => {
  const d = omp();
  await d.waitForOmp();
  await d.submit({ id: 4, delivery: "queue" });
  await d.type();
  const rows = () => [...d.delivery.pending.list(FIRST_MESSAGE_OWNER, "p"), ...d.delivery.pending.list(d.owner as never, "p")];
  await d.eventually("the hold", () => rows().every((m) => m.state === "held"));
  expect([rows().map((m) => [m.text, m.error?.code]), d.typed()]).toEqual([[["first words", "typed_while_waiting"], ["second words", "typed_while_waiting"]], ["typed in the terminal"]]);
});

it.each([
  ["a new pane's first message", ["queued", "queued waiting", "queued", "sending", ""]],
  ["Send now of a held message", ["held", "sending", "sending waiting", "sending", ""]],
] as const)("shows waiting-for-omp state on row for %s and clears it with the wait", async (way, expected) => {
  const d = omp();
  let shown: Array<[string, string | undefined]> | undefined;
  d.hooks.look = (n) => {
    if (n === 2 && way === "a new pane's first message") shown = d.listed().map((m) => [m.state, m.waiting]);
    if (n === 3) d.report();
  };
  const answer = await d.ways[way]();
  if (way === "a new pane's first message") expect(shown).toEqual([["queued", "omp_starting"]]);
  else expect(answer).toMatchObject({ ok: true });
  expect(pendingRows(d.frames)).toEqual([...expected]);
});

it("says nothing of a wait on a row sent to an omp that takes input", async () => {
  const d = omp({ reported: true });
  await d.ways["a new pane's first message"]();
  expect(d.frames.filter((f) => f.type === "pending-messages").flatMap((f) => (f["messages"] as Row[]).map((m) => m.waiting))).toEqual([undefined, undefined]);
});

it("takes a first message with its pane when the pane ends during wait, send, or Send now", async () => {
  // while waiting for omp
  const d1 = omp();
  d1.hooks.look = (n) => { if (n === 2) d1.paneEnds(); };
  await d1.first();
  await d1.eventually("the pane's end", () => d1.looks() >= 2);
  expect([d1.typed(), d1.listed(), d1.delivery.pending.holds("p")]).toEqual([[], [], false]);
  const looks = d1.looks(); await d1.settled();
  expect(d1.looks()).toBe(looks);

  // once its send has ended, leaving nothing for the next pane of that id
  await endAll();
  const d2 = omp({ reported: true });
  d2.hooks.read = (n) => { if (n === 1) d2.paneEnds(); };
  await d2.first();
  expect([d2.typed(), d2.listed(), d2.delivery.pending.holds("p")]).toEqual([[], [], false]);
  const { page, told } = d2.addPage();
  d2.delivery.attached(page as never, "p");
  expect(told.filter((f) => f.type === "pending-messages" && ((f["messages"] as unknown[]).length > 0 || f["removed"] !== undefined))).toEqual([]);
  expect((await d2.delivery.queueFirstMessage("p", "another", "omp", d2.owner.data.connectionId, OMP)).state).toBe("queued");

  // once its Send now has ended while waiting for omp
  await endAll();
  const d3 = omp();
  const msg = await d3.waitForOmp();
  let ended = false;
  d3.hooks.look = () => { if (!ended && d3.delivery.pending.get(FIRST_MESSAGE_OWNER, "p", msg.id)?.inFlight) { ended = true; d3.paneEnds(); } };
  expect(await d3.actionS(msg.id, "steer")).toMatchObject({ ok: false });
  expect([ended, d3.typed(), d3.listed(), d3.delivery.pending.holds("p")]).toEqual([true, [], [], false]);
});

it.each(["steer", "discard"] as const)("lets Send now or Discard take a first message that waits for omp: %s", async (action) => {
  const d = omp();
  const message = await d.waitForOmp();
  d.hooks.look = () => { d.report(); };
  expect(await d.actionS(message.id, action)).toMatchObject({ ok: true });
  expect(d.typed()).toEqual(action === "steer" ? [PASTE, "Enter"] : []);
  const looks = d.looks(); await d.settled();
  expect(d.looks()).toBe(looks);
});

it("leaves a pane's first message queued when only an earlier pane of that id ended", async () => {
  const d = omp({ reported: true });
  d.paneEnds(); d.advance(5);
  d.hooks.read = (n) => { if (n === 1) d.facts.ready = false; };
  await d.first();
  expect([d.typed(), d.listed().map((m) => m.state), d.delivery.pending.holds("p")]).toEqual([[], ["queued"], true]);
});

it("handles herdr silence during wait, pane_not_found, and lane release when omp is starting after all", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const d1 = omp();
  d1.hooks.look = (n) => {
    d1.herdrNow.silent = n === 2 || n === 3;
    if (d1.herdrNow.silent) throw new herdr.HerdrError("herdr_unavailable", "herdr did not answer");
    if (n === 5) d1.report();
  };
  await d1.ways["a new pane's first message"]();
  expect([d1.looks(), d1.typed(), warn.mock.calls]).toEqual([5, [PASTE, "Enter"], []]);

  await endAll();
  const d2 = omp();
  d2.hooks.look = (n) => { if (n === 2) d2.herdrNow.paneGone = true; };
  await d2.first();
  await d2.eventually("the look that finds no pane", () => d2.looks() >= 2);
  const looks = d2.looks(); await d2.settled();
  expect([d2.looks(), d2.typed()]).toEqual([looks, []]);
  expect(warn.mock.calls.flat().join(" ")).toContain("pane_not_found");

  await endAll();
  const d3 = omp();
  d3.hooks.look = (n) => { if (n === 2) void d3.serialize("p", () => { d3.calls.push("typed in the terminal"); }); if (n === 5) d3.report(); };
  let missed = 0;
  d3.hooks.processes = (start) => start && missed === 0 && ++missed > 0 ? "empty" : undefined;
  await d3.ways["a new pane's first message"]();
  expect([missed, d3.typed()]).toEqual([1, ["typed in the terminal", PASTE, "Enter"]]);
  expect(d3.calls.indexOf("typed in the terminal")).toBeLessThan(d3.calls.lastIndexOf("look"));
});

it("keeps a connection's own message when pane ends during send, and types queue request at once on working read without wait", async () => {
  const d1 = omp({ reported: true });
  d1.pane["agent_status"] = "working";
  expect(await d1.ways["a queue request typed at once"]()).toMatchObject({ ok: true, pending: { state: "queued" } });
  d1.hooks.read = () => { d1.paneEnds(); d1.hooks.read = undefined; };
  d1.pane["agent_status"] = "idle"; await d1.rest();
  expect([d1.typed(), d1.listed().map((m) => m.state), d1.delivery.pending.holds("p")]).toEqual([[], ["held"], true]);

  await endAll();
  const d2 = omp({ reported: true });
  d2.hooks.read = (n) => { if (n === 2) d2.pane["agent_status"] = "working"; };
  expect(await d2.ways["a queue request typed at once"]()).toMatchObject({ ok: true, typed_now: true });
  expect(d2.typed()).toEqual([PASTE, "Enter"]);
});

it("queues an immediate chat behind a waiting first message, and sends normally with none waiting", async () => {
  const d1 = omp();
  await d1.waitForOmp();
  const res = await d1.submitS({ delivery: "immediate" });
  expect(res).toMatchObject({ ok: true, pending: { state: "queued", text: "second words" } });
  expect([res?.["typed_now"], d1.calls.includes("immediate")]).toEqual([undefined, false]);
  await d1.firstSentThenTurnEnds();
  expect(d1.typed()).toEqual([PASTE, "Enter", SECOND, "Enter"]);

  await endAll();
  const d2 = omp({ reported: true });
  const r2 = await d2.submitS({ delivery: "immediate" });
  expect(r2).toMatchObject({ ok: true });
  expect([r2?.["pending"], d2.calls]).toEqual([undefined, ["immediate"]]);
});

it("holds what waits for a starting omp on terminal input line or overtaken admission", async () => {
  const d1 = omp({ realSubmit: true });
  await d1.waitForOmp();
  await d1.submit({ text: "manual words", delivery: "immediate", typed: true });
  expect(d1.submitRes()).toMatchObject({ ok: true });
  expect(d1.typed()).toEqual(["manual words", "Enter"]);
  await d1.eventually("the hold", () => d1.listed()[0]?.state === "held");
  expect(d1.listed().map((m) => m.error?.code)).toEqual(["typed_while_waiting"]);
  d1.report(); await d1.rest();
  expect(d1.typed()).toEqual(["manual words", "Enter"]);

  await endAll();
  const d2 = omp();
  await d2.waitForOmp(); await d2.type();
  d2.hooks.read = async () => {
    d2.hooks.read = undefined;
    for (const deadline = performance.now() + 4_000; d2.listed()[0]?.state !== "held" && performance.now() < deadline;) await Bun.sleep(1);
  };
  await d2.submit({ delivery: "immediate" });
  expect(d2.submitRes()).toMatchObject({ ok: true, pending: { state: "held", error: { code: "typed_while_waiting" } } });
  d2.report(); await d2.rest();
  expect(d2.typed()).toEqual(["typed in the terminal"]);
});

it.each([
  ["a chat message sent at once", "immediate"],
  ["a queue request, which a pane at rest would have typed at once", "queue"],
] as const)("holds %s after the terminal was typed into during omp's start, though no wait is on any more", async (_case, delivery) => {
  const d = omp();
  await d.waitForOmp(); await d.typeAndHold();
  const looks = d.looks();
  expect(await d.submitS({ delivery })).toMatchObject({ ok: true, pending: { state: "held", error: { code: "typed_while_waiting" } } });
  d.report(); await d.rest();
  expect([d.looks(), d.typed()]).toEqual([looks, ["typed in the terminal"]]);
});

it("sends a held message by Send now after typing, and holds nothing once omp took input or start window expired", async () => {
  const d1 = omp();
  const msg = await d1.waitForOmp(); await d1.typeAndHold(); d1.report();
  expect(await d1.actionS(msg.id, "steer")).toMatchObject({ ok: true });
  expect(d1.typed()).toEqual(["typed in the terminal", PASTE, "Enter"]);

  await endAll();
  const d2 = omp();
  d2.hooks.look = (n) => { if (n === 3) d2.report(); };
  await d2.ways["a new pane's first message"]();
  d2.hooks.look = undefined;
  d2.pane["agent_status"] = "working"; d2.delivery.pending.status("p", "working");
  await d2.type(); await d2.submit({ delivery: "queue" });
  expect(d2.submitRes()).toMatchObject({ ok: true, pending: { state: "queued" } });
  d2.pane["agent_status"] = "idle"; await d2.rest();
  expect(d2.typed()).toEqual([PASTE, "Enter", "typed in the terminal", SECOND, "Enter"]);

  await endAll();
  const d3 = omp();
  await d3.waitForOmp(); await d3.typeAndHold(); d3.report(); d3.advance(30_001);
  expect((await d3.submitS({ delivery: "immediate" }))?.["pending"]).toBeUndefined();
  expect(d3.typed()).toEqual(["typed in the terminal", "immediate"]);
});

it("types nothing of a Send now whose Discard comes while it waits for omp, and answers both truly", async () => {
  const d = omp();
  await d.submit({ id: 1, text: "first words", delivery: "hold" });
  const held = d.submitRes(1) as unknown as { pending: { id: string } };
  let discard: Promise<void> | undefined;
  d.hooks.look = (n) => { if (n === 2) discard = d.action(held.pending.id, "discard", 3); if (n === 4) d.report(); };
  await d.action(held.pending.id, "steer", 2);
  await discard; await d.settled();
  const removed = d.frames.filter((f) => f.type === "pending-messages").flatMap((f) => (f["removed"] as Array<{ outcome: string }> | undefined) ?? []).map((e) => e.outcome);
  expect([d.calls, removed.filter((o) => o === "sent"), d.listed()]).toEqual([["look", "look"], [], []]);
  expect(removed).toContain("discarded");
  expect([d.pendingRes(2), d.pendingRes(3)]).toMatchObject([{ ok: true }, { ok: true }]);
});

it("retries when herdr is silent on process info or snapshot, and holds first message after 30s of unanswered process info", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const d1 = omp();
  let failed = 0;
  d1.hooks.processes = (start) => start && failed < 2 && ++failed > 0 ? "fail" : undefined;
  d1.hooks.look = (n) => { if (n === 3) d1.report(); };
  await d1.ways["a new pane's first message"]();
  expect([failed, d1.calls]).toEqual([2, ["look", "look", "look", PASTE, "Enter"]]);

  await endAll();
  const d2 = omp();
  d2.pane["agent_status"] = "working";
  expect(await d2.ways["a queue request typed at once"]()).toMatchObject({ ok: true, pending: { state: "queued" } });
  d2.pane["agent_status"] = "idle"; d2.herdrNow.silent = true;
  d2.hooks.look = (n) => { if (n === 2) d2.report(); };
  await d2.rest();
  expect(d2.typed()).toEqual([]);
  d2.herdrNow.silent = false;
  await d2.eventually("the message's send", () => d2.calls.includes("Enter"));
  expect([d2.typed(), warn.mock.calls]).toEqual([[PASTE, "Enter"], []]);

  await endAll();
  const d3 = omp();
  let unanswered = 0;
  d3.hooks.processes = (start) => start && ++unanswered > 0 ? "fail" : undefined;
  await d3.first();
  await d3.eventually("a few looks that are not answered", () => unanswered >= 3);
  expect([d3.typed(), d3.listed().map((m) => m.state)]).toEqual([[], ["queued"]]);
  d3.advance(30_001);
  await d3.eventually("the hold", () => d3.listed()[0]?.state === "held");
  expect([d3.typed(), d3.listed().map((m) => m.error?.code)]).toEqual([[], ["herdr_unavailable"]]);
});

it.each(BY_HAND)("types nothing of %s when herdr does not say whether its omp is starting, and says so", async (way) => {
  const d = omp();
  let failed = 0;
  d.hooks.processes = (start) => start && failed === 0 && ++failed > 0 ? "fail" : undefined;
  expect(await d.ways[way]()).toMatchObject({ ok: false, code: "herdr_unavailable" });
  expect([failed, d.typed()]).toEqual([1, []]);
});

it.each(["steer", "discard", "held-from-start"] as const)("holds nothing typed after first message left by %s once omp took input", async (mode) => {
  const d = omp();
  const msg = mode === "held-from-start"
    ? await (async () => { const m = await d.delivery.queueFirstMessage("p", "first words", "omp", null, OMP) as unknown as Row; await d.rest(); expect(d.listed()[0]?.state).toBe("held"); return m; })()
    : await d.waitForOmp();
  d.hooks.look = () => { d.hooks.look = undefined; d.report(); };
  const res = await d.actionS(msg.id, mode === "discard" ? "discard" : "steer");
  if (mode === "held-from-start") expect(res).toMatchObject({ ok: true });
  else await d.eventually("the queue's wait", () => d.listed().length === 0);
  await d.type();
  expect((await d.submitS({ delivery: "immediate" }))?.["pending"]).toBeUndefined();
  expect(d.calls.at(-1)).toBe("immediate");
});

it.each(["immediate", "queue"] as const)("sends a %s message as before once a first message held for typing went by its Send now to the reported omp", async (delivery) => {
  const d = omp();
  const msg = await d.waitForOmp(); await d.typeAndHold(); d.report();
  await d.actionS(msg.id, "steer");
  expect(d.typed()).toEqual(["typed in the terminal", PASTE, "Enter"]);
  d.advance(5_000); d.delivery.pending.status("p", "working"); await d.rest();
  expect((await d.submitS({ delivery }))?.["pending"]).toBeUndefined();
  expect(d.typed().length).toBeGreaterThan(3);
});

it.each(["a screen read before the paste", "the paste's write"] as const)("types nothing behind the typed words after a Send now to the reported omp failed at %s: the start is not over", async (failAt) => {
  const d = omp();
  const msg = await d.waitForOmp(); await d.typeAndHold(); d.report();
  let reads = 0;
  if (failAt === "a screen read before the paste") d.hooks.read = () => { if (++reads >= 3) throw new herdr.HerdrError("herdr_unavailable", "herdr did not answer"); };
  const write = spyOn(herdr, "paneSendText");
  const written = write.getMockImplementation()!;
  if (failAt === "the paste's write") write.mockImplementation(async () => { throw new herdr.HerdrError("herdr_unavailable", "herdr did not answer"); });
  expect(await d.actionS(msg.id, "steer")).toMatchObject({ ok: false });
  d.hooks.read = undefined; write.mockImplementation(written);
  expect((await d.submitS({ id: 11, delivery: "queue" }))?.["typed_now"]).toBeUndefined();
  expect(d.typed().filter((c) => c.includes("second words"))).toEqual([]);
});

it.each([false, true])("holds a first message for what was typed just before omp's start is given up on (chat before look=%s)", async (withChat) => {
  const d = omp();
  await d.waitForOmp(); await d.type(); d.advance(30_001);
  if (withChat) await d.submit({ delivery: "immediate" });
  const firstRow = () => d.frames.filter((f) => f.type === "pending-messages").flatMap((f) => (f["messages"] ?? []) as Row[]).filter((r) => r.text === "first words").at(-1);
  await d.eventually("the hold or the send", () => firstRow()?.state === "held" || d.calls.includes("Enter"));
  expect(d.typed()).toEqual(["typed in the terminal"]);
  expect(firstRow()).toMatchObject({ state: "held", error: { code: "typed_while_waiting" } });
  if (withChat) expect((d.submitRes()?.["pending"] as Row | undefined)?.error?.code).toBe("typed_while_waiting");
});

it("holds messages for typing during herdr silence or before pane first came to rest", async () => {
  const d1 = omp();
  d1.pane["agent_status"] = "working";
  expect(await d1.ways["a queue request typed at once"]()).toMatchObject({ ok: true, pending: { state: "queued" } });
  d1.pane["agent_status"] = "idle"; d1.herdrNow.silent = true;
  await d1.rest(); await d1.type(); d1.herdrNow.silent = false;
  d1.hooks.look = (n) => { if (n === 2) d1.report(); };
  await d1.eventually("the hold or the send", () => d1.listed()[0]?.state === "held" || d1.calls.includes("Enter"));
  expect(d1.typed()).toEqual(["typed in the terminal"]);
  expect(d1.listed()[0]).toMatchObject({ state: "held", error: { code: "typed_while_waiting" } });

  await endAll();
  const d2 = omp();
  await d2.ways["a new pane's first message"](() => d2.listed()[0]?.state === "held", () => { void d2.type(); });
  expect([d2.calls, d2.listed().map((m) => m.error?.code)]).toEqual([["typed in the terminal"], ["typed_while_waiting"]]);
  d2.report(); await d2.rest();
  expect(d2.typed()).toEqual(["typed in the terminal"]);
});

it.each([
  ["its page left", "pending_lease_lost"],
  ["its deadline passed", "submit_timeout"],
] as const)("refuses a queue request typed at once when %s during the last look of a wait for omp that ran out before its first poll", async (what, code) => {
  const d = omp();
  let step: "start" | "ran out" | "last look" | "done" = "start";
  d.hooks.read = (n) => { if (n === 2) d.pane["agent_status"] = "working"; };
  d.hooks.processes = (start) => {
    if (start && step === "start") step = "ran out";
    else if (!start && step === "last look") {
      step = "done";
      if (what === "its page left") { d.delivery.holdPending(d.owner as never, "p"); d.facts.member = false; } else d.advance(20_000);
    }
    return undefined;
  };
  d.hooks.authorize = () => { if (step === "ran out") { step = "last look"; d.advance(31_000); } };
  expect(await d.ways["a queue request typed at once"]()).toMatchObject({ ok: false, code });
  expect([step as string, d.delivery.pending.list(d.owner as never, "p"), d.typed()]).toEqual(["done", [], []]);
});

async function secondPage() {
  const d = omp();
  await d.waitForOmp();
  const { page: other, told } = d.addPage();
  const starting = (yes: boolean) => { Object.assign(d.facts, { attached: !yes, member: !yes, ready: !yes }); };
  const ahead = Promise.withResolvers<void>();
  void d.serialize("p", () => ahead.promise);
  return { d, other, starting, ahead, answer: () => told.find((f) => f.type === "submit-result" && f.id === 5) };
}

it.each(["ready", "not ready yet", "stayed"] as const)("second page immediate chat behind starting omp: %s", async (as) => {
  const { d, other, starting, ahead, answer } = await secondPage();
  starting(as !== "ready");
  const sent = d.submit({ delivery: "immediate", page: other });
  if (as !== "stayed") d.delivery.holdPending(other as never, "p");
  starting(false); ahead.resolve();
  await sent; await d.settled();
  if (as === "stayed") {
    expect(answer()).toMatchObject({ ok: true, pending: { state: "queued", text: "second words" } });
    d.delivery.holdPending(other as never, "p");
    await d.firstSentThenTurnEnds();
    expect(d.delivery.pending.list(other as never, "p").map((r) => [r.state, r.error?.code])).toEqual([["held", "pending_lease_lost"]]);
  } else {
    expect(answer()).toMatchObject({ ok: false, code: "pending_lease_lost" });
    expect(d.delivery.pending.list(other as never, "p")).toEqual([]);
    await d.firstSentThenTurnEnds();
  }
  expect(d.typed()).toEqual([PASTE, "Enter"]);
});

it.each(["discarded", "sent"] as const)("does not type again a chat message sent at once, queued behind a starting omp and %s, when its frame comes twice", async (outcome) => {
  const d = omp();
  await d.waitForOmp(); await d.submitS({ delivery: "immediate" });
  if (outcome === "discarded") {
    expect(await d.actionS((d.submitRes() as unknown as { pending: { id: string } }).pending.id, "discard", 6)).toMatchObject({ ok: true });
    await d.submitS({ delivery: "immediate" });
    expect(d.frames.filter((f) => f.type === "submit-result" && f.id === 5).at(-1)).toMatchObject({ ok: true });
    expect(d.delivery.pending.list(d.owner as never, "p")).toEqual([]);
    await d.firstSentThenTurnEnds();
    expect(d.typed()).toEqual([PASTE, "Enter"]);
  } else {
    await d.firstSentThenTurnEnds();
    expect(d.typed()).toEqual([PASTE, "Enter", SECOND, "Enter"]);
    await d.submitS({ delivery: "immediate" });
    expect(d.typed()).toEqual([PASTE, "Enter", SECOND, "Enter"]);
  }
});

it("types once a chat message sent at once whose frame comes again before its turn, when omp reports between the two", async () => {
  const d = omp();
  await d.waitForOmp();
  const ahead = Promise.withResolvers<void>();
  void d.serialize("p", () => ahead.promise);
  const once = d.submit({ delivery: "immediate" });
  void d.serialize("p", async () => {
    d.report();
    for (const deadline = performance.now() + 4_000; d.delivery.pending.waiting("p");) {
      if (performance.now() > deadline) throw new Error("the wait for omp did not end");
      await Bun.sleep(1);
    }
  });
  const again = d.submit({ delivery: "immediate" });
  ahead.resolve(); await once; await again; await d.settled();
  expect(d.frames.filter((f) => f.type === "submit-result" && f.id === 5)).toMatchObject([{ ok: true }, { ok: true }]);
  await d.firstSentThenTurnEnds();
  expect(d.typed()).toEqual([PASTE, "Enter", SECOND, "Enter"]);
});

it("pastes nothing when the deadline passed while the paste's herdr connection opened", async () => {
  const d = omp({ reported: true });
  spyOn(herdr, "paneSendText").mockImplementation(async (_pane, text, _socket, guard) => {
    d.advance(46_000);
    if (guard && !guard()) throw new herdr.HerdrError("cancelled", "herdr pane.send_text was not sent: the sender may no longer send");
    d.calls.push(text);
  });
  expect([await d.ways["a queue request typed at once"](), d.typed()]).toMatchObject([{ ok: false, code: "submit_timeout" }, []]);
});

it.each(["typed into while omp started", "a first message waiting for omp"] as const)("refuses a chat message sent at once that waited past its deadline behind %s", async (behind) => {
  const d = omp();
  const ahead = Promise.withResolvers<void>();
  let first: Promise<unknown> | undefined;
  if (behind === "a first message waiting for omp") { await d.waitForOmp(); void d.serialize("p", () => ahead.promise); }
  else { void d.serialize("p", () => ahead.promise); first = d.delivery.queueFirstMessage("p", "first words", "omp", d.owner.data.connectionId, OMP); void d.type(); }
  const sent = d.submit({ delivery: "immediate" });
  d.advance(46_000); ahead.resolve(); await first; await sent; await d.settled();
  expect(d.submitRes()).toMatchObject({ ok: false, code: "submit_timeout" });
  if (behind === "a first message waiting for omp") { await d.firstSentThenTurnEnds(); expect(d.typed()).toEqual([PASTE, "Enter"]); }
  else expect(d.delivery.pending.list(d.owner as never, "p")).toEqual([]);
});
