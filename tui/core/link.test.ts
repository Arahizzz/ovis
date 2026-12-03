import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeFrame, FRAME_CLOSE, FRAME_DATA, HcError, type HcTransport, makeFrameReader } from "../../server/herdr-core/connection.ts";
import { type FakeCoreOptions, FakeHcCore } from "../../server/herdr-core/core.fake.ts";
import { LINE_SILENCE_MS, LINE_STABLE_MS, RECONNECT_FIRST_MS, RECONNECT_MOST_MS } from "../model/deadlines.ts";
import type { CoreLink, LinkNotice, LinkOptions } from "./link.ts";

const WAIT_MS = 5000;
const standInRun = process.env["OVIS_STANDIN_RUN"];
const LINK_CASES = 34;
const NAMED = ["EOF", "missed", "stale socket", "incompatible names the methods", "a call while offline opens no socket"];
const ANSWERED = ["terminal.list", "terminal.get", "terminal.run", "terminal.kill", "terminal.rm", "terminal.label", "terminal.attach", "doc.get", "doc.set", "events.subscribe", "machine.list"];
const HELLO = { generation: 1, framed: true, version: "0.1.18", core: { id: "s1", name: "scripted" }, methods: ANSWERED, features: [] };
const HOLD = Symbol("hold");
const SHORT_MS = 50;

type Answer = (method: string, params: Record<string, unknown>, line: ScriptedLine) => unknown;

class ScriptedLine {
  readonly calls: string[] = [];
  ended = false;
  private plain = true;
  private readonly frames = makeFrameReader((frame) => this.onFrame(frame.channel, frame.kind, frame.payload), () => {});

  constructor(private readonly socket: Socket, private readonly hello: Record<string, unknown> | null, private readonly answer: Answer, private readonly heard: () => void) {
    socket.on("data", (data: Buffer) => this.receive(new Uint8Array(data)));
    socket.on("close", () => { this.ended = true; heard(); });
    socket.on("error", () => {});
  }

  line(channel: number, text: string): void { this.send(encodeFrame(channel, FRAME_DATA, `${text}\n`)); }
  notify(channel: number, method: string, params: Record<string, unknown>): void { this.line(channel, JSON.stringify({ jsonrpc: "2.0", method, params })); }
  closeChannel(channel: number): void { this.send(encodeFrame(channel, FRAME_CLOSE, new Uint8Array(0))); }
  send(bytes: Uint8Array): void { if (!this.ended) this.socket.write(bytes); }
  end(): void { this.socket.end(); }

  private receive(bytes: Uint8Array): void {
    if (!this.plain) { this.frames(bytes); return; }
    const at = bytes.indexOf(0x0a);
    this.plain = false;
    this.calls.push("hello");
    this.heard();
    if (this.hello) this.send(new TextEncoder().encode(`${JSON.stringify({ id: 0, jsonrpc: "2.0", result: this.hello })}\n`));
    if (at !== -1 && at + 1 < bytes.length) this.frames(bytes.subarray(at + 1));
  }

  private onFrame(channel: number, kind: number, payload: Uint8Array): void {
    if (channel !== 0) {
      if (kind === FRAME_CLOSE) this.send(encodeFrame(channel, FRAME_CLOSE, new Uint8Array(0)));
      return;
    }
    const message = JSON.parse(new TextDecoder().decode(payload)) as { id: number; method: string; params: Record<string, unknown> };
    this.calls.push(message.method === "doc.get" ? `doc.get ${String(message.params["name"])}` : message.method);
    this.heard();
    const refused = (error: unknown) => ({ error: { code: -32000, message: String(error), data: { kind: "refused" } } });
    const send = (reply: Record<string, unknown>) => this.send(encodeFrame(0, FRAME_DATA, JSON.stringify({ jsonrpc: "2.0", id: message.id, ...reply })));
    try {
      const result = this.answer(message.method, message.params, this);
      if (result === HOLD) return;
      if (result instanceof Promise) {
        void result.then((value: unknown) => send({ result: value }), (error: unknown) => send(refused(error)));
        return;
      }
      send({ result });
    } catch (error) {
      send(refused(error));
    }
  }
}

describe.skipIf(process.platform === "win32" || standInRun === undefined)("the core link", () => {
  const dir = standInRun ?? "";
  const hcLog = () => join(dir, "hc.log");
  let openLink!: (options: LinkOptions) => CoreLink;
  let connectCoreSocket!: (path: string) => Promise<HcTransport>;
  let now = 0;
  let sockets = 0;
  const links: CoreLink[] = [];
  const servers: { close: () => Promise<void> }[] = [];
  let timeline: string[] = [];
  let notices: LinkNotice[] = [];

  const waiters = new Set<{ check: () => boolean; resolve: () => void }>();
  const wake = () => { for (const waiter of [...waiters]) if (waiter.check()) { waiters.delete(waiter); waiter.resolve(); } };
  const until = (label: string, check: () => boolean): Promise<void> => {
    if (check()) return Promise.resolve();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const waiter = { check, resolve: () => { clearTimeout(timer); resolve(); } };
    const timer = setTimeout(() => { waiters.delete(waiter); reject(new Error(`no ${label} within ${WAIT_MS}ms; the link told: ${timeline.join(", ")}`)); }, WAIT_MS);
    waiters.add(waiter);
    return promise;
  };
  const read = async (check: () => boolean) => {
    for (let turn = 0; turn < 1_000 && !check(); turn++) await new Promise((resolve) => setTimeout(resolve, 0));
  };

  const socket = () => join(dir, `c${++sockets}.sock`);
  const serve = async (core: FakeHcCore, path: string) => {
    const server = await core.listen(path);
    servers.push(server);
    return server;
  };
  const start = (path: string, opts: { connect?: LinkOptions["connect"]; timeoutMs?: number; notify?: (notice: LinkNotice, link: CoreLink) => void } = {}) => {
    const link: CoreLink = openLink({
      ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
      socket: path,
      now: () => now,
      model: { firstTurn: (terminal) => terminal.turn ?? 0, host: null },
      notify: (notice) => {
        if (opts.notify) { try { opts.notify(notice, link); } finally { wake(); } return; }
        notices.push(notice);
        timeline.push(notice.type === "state" ? `state ${notice.state.kind}` : `${notice.type}${notice.type === "snapshot" ? ` ${notice.cause}` : ""}`);
        wake();
      },
      ...(opts.connect ? { connect: opts.connect } : {}),
    });
    links.push(link);
    return link;
  };
  const online = (link: CoreLink, epoch = 1) => until(`Online in epoch ${epoch}`, () => link.state.kind === "Online" && link.state.epoch === epoch);
  const waitState = (link: CoreLink, kind: CoreLink["state"]["kind"], label: string = kind) => until(label, () => link.state.kind === kind);
  const fireAt = (link: CoreLink, at: number) => { now = at; link.fire(); };
  const failure = (promise: Promise<unknown>) => promise.then(() => "answered", (err: unknown) => (err instanceof HcError ? err.kind : String(err)));
  const attachT1 = (link: CoreLink, onClose: (reason: unknown) => void = () => {}) => link.attach({ terminal: "t1", cols: 80, rows: 24, resumed: true }, { onData: () => {}, onClose });
  const callsByLine = (core: FakeHcCore) => {
    const lines = new Map<number, string[]>();
    for (const call of core.calls()) lines.set(call.line, [...(lines.get(call.line) ?? []), call.method === "doc.get" ? `doc.get ${String(call.params["name"])}` : call.method]);
    return [...lines.values()];
  };
  const COMING_UP = ["hello", "events.subscribe", "doc.get herdr-app", "doc.get ovis-layout"];
  const terminalFrames = (core: FakeHcCore, line: number) => core.log.filter((e) => e.what === "frame" && e.from === "viewer" && e.terminal !== null && e.line === line);
  const lastLine = (core: FakeHcCore) => core.calls().at(-1)!.line;
  const fakeServed = async (opts: { coreOpts?: FakeCoreOptions; spawns?: number; connect?: LinkOptions["connect"]; notify?: (notice: LinkNotice, link: CoreLink) => void } = {}) => {
    const path = socket();
    const core = new FakeHcCore(opts.coreOpts);
    const server = await serve(core, path);
    for (let i = 0; i < (opts.spawns ?? 0); i++) core.spawn();
    const link = start(path, { connect: opts.connect, notify: opts.notify });
    return { path, core, server, link };
  };
  const scripted = async (answer: Answer, hello: Record<string, unknown> | null = HELLO) => {
    const cores: ScriptedLine[] = [];
    const open = new Set<Socket>();
    const server = createServer((connection) => {
      open.add(connection);
      connection.on("close", () => open.delete(connection));
      cores.push(new ScriptedLine(connection, hello, answer, wake));
      wake();
    });
    const path = socket();
    await new Promise<void>((resolve) => server.listen(path, () => resolve()));
    servers.push({ close: () => new Promise<void>((resolve) => { for (const c of open) c.destroy(); server.close(() => resolve()); }) });
    return { cores, path };
  };
  const subscribing = (terminals: unknown[] = []): Answer => (method) => {
    if (method === "events.subscribe") return { channel: 1, seq: 1, terminals };
    if (method === "doc.get") return { value: null, version: 0 };
    throw new Error(`no ${method} here`);
  };

  beforeAll(async () => {
    ({ openLink } = await import("./link.ts"));
    ({ connectCoreSocket } = await import("../../server/herdr-core/socket-transport.ts"));
  });

  afterEach(async () => {
    for (const link of links.splice(0)) await link.close();
    for (const server of servers.splice(0)) await server.close();
    timeline = [];
    notices = [];
    now = 0;
    expect(existsSync(hcLog()) ? readFileSync(hcLog(), "utf8") : "").toBe("");
  });

  it("EOF", async () => {
    const { core, link } = await fakeServed({ spawns: 1 });
    await online(link);
    const heard: unknown[] = [];
    await attachT1(link, (reason) => { heard.push(reason); timeline.push("channel closed"); });
    const first = lastLine(core);
    now = 1_000;
    core.restart();
    await waitState(link, "Offline");
    expect([heard, timeline.slice(timeline.indexOf("channel closed")), [...link.deadlines()]])
      .toEqual([[{ reason: "connection_lost" }], ["channel closed", "state Offline"], [["reconnect", 1_000 + RECONNECT_FIRST_MS]]]);
    expect(link.state).toEqual({ kind: "Offline", code: "closed", retryAt: 1_000 + RECONNECT_FIRST_MS, reason: expect.any(String) });
    fireAt(link, 1_000 + RECONNECT_FIRST_MS - 1);
    expect(link.state.kind).toBe("Offline");
    fireAt(link, 1_000 + RECONNECT_FIRST_MS);
    await online(link, 2);
    expect([callsByLine(core), terminalFrames(core, lastLine(core)), lastLine(core) !== first, core.viewers()])
      .toEqual([[[...COMING_UP, "terminal.attach"], COMING_UP], [], true, []]);
  });

  it("missed", async () => {
    const { core, link } = await fakeServed({ spawns: 2 });
    await online(link);
    let closed = 0;
    await attachT1(link, () => { closed++; });
    core.emit("title", "t1", { title: "x" });
    await until("the title event", () => notices.some((n) => n.type === "event"));
    core.missed();
    await until("the missed snapshot", () => notices.some((n) => n.type === "snapshot" && n.cause === "missed"));
    const snapshot = [...notices].reverse().find((n) => n.type === "snapshot")!;
    const lastSeq = core.log.flatMap((e) => (e.what === "event" ? [e.seq] : [])).at(-1);
    expect(snapshot).toMatchObject({ type: "snapshot", epoch: 1, cause: "missed", seq: lastSeq });
    expect((snapshot as { terminals: { address: string }[] }).terminals.map((t) => t.address)).toEqual(["t1", "t2"]);
    expect([callsByLine(core), timeline.slice(timeline.lastIndexOf("snapshot missed")), closed, core.log.filter((e) => e.what === "frame" && e.from === "viewer" && e.kind === FRAME_CLOSE), link.state])
      .toEqual([[[...COMING_UP, "terminal.attach", "doc.get herdr-app", "doc.get ovis-layout"]], ["snapshot missed", "doc", "doc"], 0, [], { kind: "Online", epoch: 1 }]);
    core.spawn();
    await until("the event after missed", () => notices.at(-1)?.type === "event" && (notices.at(-1) as { event: { type: string } }).event.type === "created");
  });

  it("stale socket", async () => {
    const [live, stale] = [socket(), socket()];
    const listener = Bun.listen({ unix: live, socket: { data: () => {} } });
    linkSync(live, stale);
    listener.stop(true);
    expect(existsSync(stale)).toBe(true);
    const link = start(stale);
    await waitState(link, "NoCore");
    expect(link.state).toEqual({ kind: "NoCore", code: "no_core", reason: expect.any(String) });
    expect([...link.deadlines()]).toEqual([]);
    fireAt(link, 60_000);
    expect(link.state.kind).toBe("NoCore");
    const before = notices.length;
    link.connect();
    await until("NoCore again", () => notices.length >= before + 2 && link.state.kind === "NoCore");
    expect([timeline.slice(-2), await failure(connectCoreSocket(stale)), existsSync(live)]).toEqual([["state Connecting", "state NoCore"], "no_core", false]);
    const missing = start(join(dir, "absent.sock"));
    await waitState(missing, "NoCore", "NoCore for a missing socket");
    expect(missing.state).toEqual({ kind: "NoCore", code: "no_core", reason: expect.any(String) });
  });

  it("incompatible names the methods", async () => {
    const { core, link } = await fakeServed({ coreOpts: { methods: ANSWERED.filter((m) => m !== "terminal.attach" && m !== "doc.get") } });
    await waitState(link, "Incompatible");
    expect(link.state).toEqual({ kind: "Incompatible", code: "missing_methods", missing: ["doc.get", "terminal.attach"], reason: expect.any(String) });
    expect([callsByLine(core), [...link.deadlines()]]).toEqual([[["hello"]], []]);
    fireAt(link, 60_000);
    expect([link.state.kind, await failure(link.call("terminal.list", {}))]).toEqual(["Incompatible", "offline"]);
  });

  it("incompatible without terminal.list, which the layout's reads call", async () => {
    const { core, link } = await fakeServed({ coreOpts: { methods: ANSWERED.filter((m) => m !== "terminal.list") } });
    await until("the hello's verdict", () => link.state.kind === "Incompatible" || link.state.kind === "Online");
    expect(link.state).toEqual({ kind: "Incompatible", code: "missing_methods", missing: ["terminal.list"], reason: expect.stringContaining("terminal.list") });
    expect(callsByLine(core)).toEqual([["hello"]]);
  });

  it("a call while offline opens no socket", async () => {
    let opened = 0;
    const counting = (at: string) => { opened++; return connectCoreSocket(at); };
    const { core, link } = await fakeServed({ spawns: 1, connect: counting });
    await online(link);
    expect(opened).toBe(1);
    core.restart();
    await waitState(link, "Offline");
    const refused = await Promise.all([
      failure(link.call("terminal.list", {})),
      failure(link.call("doc.get", { name: "ovis-layout" })),
      failure(link.call("terminal.label", { terminal: "t1", labels: { "herdr.seen": "1" } })),
      failure(attachT1(link)),
      failure(link.hello()),
    ]);
    expect([refused, opened, callsByLine(core)]).toEqual([Array(5).fill("offline"), 1, [COMING_UP]]);
    const none = start(join(dir, "absent.sock"), { connect: counting });
    await waitState(none, "NoCore");
    expect([await failure(none.call("terminal.list", {})), opened]).toEqual(["offline", 2]);
  });

  it("ends a line silent for LINE_SILENCE_MS, and a heartbeat keeps it", async () => {
    const { core, link } = await fakeServed({ spawns: 1 });
    await online(link);
    let lost = 0;
    await attachT1(link, () => { lost++; });
    expect([...link.deadlines()]).toEqual([["silence", LINE_SILENCE_MS]]);
    now = 30_000;
    core.heartbeat();
    await read(() => link.deadlines().get("silence") === now + LINE_SILENCE_MS);
    expect([...link.deadlines()]).toEqual([["silence", 30_000 + LINE_SILENCE_MS]]);
    fireAt(link, 30_000 + LINE_SILENCE_MS - 1);
    expect(link.state.kind).toBe("Online");
    fireAt(link, 30_000 + LINE_SILENCE_MS);
    expect(link.state).toEqual({ kind: "Offline", code: "silent", retryAt: now + RECONNECT_FIRST_MS, reason: expect.any(String) });
    expect(lost).toBe(1);
    await read(() => core.viewers().length === 0);
    expect(core.viewers()).toEqual([]);
  });

  it("retries after 250 ms doubling to 5 s while no core listens, and starts again at 250 ms once online", async () => {
    const { path, core, server, link } = await fakeServed();
    await online(link);
    await server.close();
    core.restart();
    await waitState(link, "Offline");
    const waits: number[] = [];
    for (let attempt = 0; attempt < 7; attempt++) {
      const state = link.state as { kind: "Offline"; retryAt: number };
      if (attempt > 0) expect(link.state).toMatchObject({ code: "no_core" });
      waits.push(state.retryAt - now);
      fireAt(link, state.retryAt);
      await until(`attempt ${attempt + 1} to fail`, () => link.state.kind === "Offline" && link.state.retryAt !== null && link.state.retryAt > now);
    }
    expect(waits).toEqual([250, 500, 1_000, 2_000, 4_000, RECONNECT_MOST_MS, RECONNECT_MOST_MS]);
    rmSync(path, { force: true });
    const again = new FakeHcCore();
    await serve(again, path);
    fireAt(link, (link.state as { retryAt: number }).retryAt);
    await online(link, 2);
    now += LINE_STABLE_MS;
    again.restart();
    await waitState(link, "Offline", "Offline again");
    expect(link.state).toMatchObject({ code: "closed", retryAt: now + RECONNECT_FIRST_MS });
  });

  it.each(["hello", "events.subscribe", "herdr-app", "ovis-layout"] as const)("an EOF during %s, twice in a row, is one retry chain", async (step) => {
    let cut = 0;
    const { core, link } = await fakeServed({
      connect: async (at) => {
        const transport = await connectCoreSocket(at);
        if (cut >= 2) return transport;
        cut++;
        return { ...transport, write: (bytes: Uint8Array) => (Buffer.from(bytes).includes(`"${step}"`) ? transport.kill() : transport.write(bytes)) };
      },
    });
    await waitState(link, "Offline", "the first Offline");
    expect(link.state).toMatchObject({ retryAt: RECONNECT_FIRST_MS });
    fireAt(link, RECONNECT_FIRST_MS);
    await until("the second Offline", () => timeline.filter((e) => e === "state Offline").length === 2);
    expect(link.state).toMatchObject({ kind: "Offline", retryAt: 3 * RECONNECT_FIRST_MS });
    expect([...link.deadlines()]).toEqual([["reconnect", 3 * RECONNECT_FIRST_MS]]);
    fireAt(link, 3 * RECONNECT_FIRST_MS);
    await online(link);
    expect([timeline.filter((e) => e.startsWith("state")), callsByLine(core).at(-1)])
      .toEqual([["state Connecting", "state Offline", "state Connecting", "state Offline", "state Connecting", "state Online"], COMING_UP]);
  });

  it("code bad_line: hc closes the event stream on a line that stays, or sends a line that is not JSON, too long, a missed without its snapshot, or an invalid frame", async () => {
    const sources: [string, (line: ScriptedLine) => void][] = [
      ["the event stream closed", (line) => line.closeChannel(1)],
      ["a line that is not JSON", (line) => line.line(1, "not json")],
      ["a line over its size limit", (line) => line.line(1, "x".repeat(4 * 1024 * 1024 + 1))],
      ["a missed without its snapshot", (line) => line.notify(1, "missed", { seq: 3 })],
      ["an invalid frame", (line) => line.send(encodeFrame(0, FRAME_DATA, "not json"))],
    ];
    for (const [source, send] of sources) {
      const { cores, path } = await scripted(subscribing());
      const link = start(path);
      await online(link);
      send(cores[0]!);
      await waitState(link, "Offline", `Offline after ${source}`);
      expect({ source, state: link.state }).toMatchObject({ source, state: { code: "bad_line", retryAt: RECONNECT_FIRST_MS } });
      await read(() => cores[0]!.ended);
      expect(cores[0]!.ended).toBe(true);
      await link.close();
    }
  });

  it("code bad_line: a subscribe answer without its snapshot ends the line, and it is tried again", async () => {
    const { cores, path } = await scripted((method) => (method === "events.subscribe" ? { channel: 1, seq: 1, terminals: { t1: {} } } : { value: null, version: 0 }));
    const link = start(path);
    await waitState(link, "Offline");
    expect([cores[0]!.calls, link.state]).toMatchObject([["hello", "events.subscribe"], { code: "bad_line", retryAt: RECONNECT_FIRST_MS }]);
    await read(() => cores[0]!.ended);
    expect(cores[0]!.ended).toBe(true);
  });

  it("code bad_line: a framed subscribe answer without a positive whole channel never comes Online", async () => {
    const channels: [string, Record<string, unknown>][] = [["none", {}], ["null", { channel: null }], ["0", { channel: 0 }], ["1.5", { channel: 1.5 }], ["a string", { channel: "1" }], ["2^32, past a frame's 32 bits", { channel: 0x1_0000_0000 }]];
    for (const [given, channel] of channels) {
      const { cores, path } = await scripted((method) => (method === "events.subscribe" ? { ...channel, seq: 1, terminals: [] } : { value: null, version: 0 }));
      timeline = [];
      const link = start(path);
      await until(`the line's end or Online with channel ${given}`, () => link.state.kind === "Offline" || link.state.kind === "Online");
      expect({ given, state: link.state, told: timeline }).toEqual({ given, state: { kind: "Offline", code: "bad_line", retryAt: RECONNECT_FIRST_MS, reason: expect.stringContaining("channel") }, told: ["state Connecting", "state Offline"] });
      expect(cores[0]!.calls).toEqual(["hello", "events.subscribe"]);
      await link.close();
    }
  });

  it.each([
    ["a hello never answered", subscribing(), null, ["hello"]],
    ["a doc.get never answered on a line silent since", (m: string, p: Record<string, unknown>, l: ScriptedLine) => (m === "doc.get" ? HOLD : subscribing()(m, p, l)), HELLO, COMING_UP],
    ["a doc.get never answered while the event stream keeps bringing heartbeats", (m: string, p: Record<string, unknown>, l: ScriptedLine) => {
      if (m !== "doc.get") return subscribing()(m, p, l);
      l.notify(1, "heartbeat", { seq: 1 });
      return HOLD;
    }, HELLO, COMING_UP],
  ] as const)("code timeout: %s", async (_label, answer, hello, expectedCalls) => {
    const { cores, path } = await scripted(answer, hello);
    const link = start(path, { timeoutMs: SHORT_MS });
    await waitState(link, "Offline");
    expect(link.state).toMatchObject({ code: "timeout", retryAt: RECONNECT_FIRST_MS });
    expect(cores[0]!.calls).toEqual([...expectedCalls]);
  });

  it("code call_failed: the core refuses events.subscribe, either doc.get, or a re-read", async () => {
    for (const refused of ["events.subscribe", "doc.get herdr-app", "doc.get ovis-layout"]) {
      const { cores, path } = await scripted((method, params, line) => {
        if ((method === "doc.get" ? `doc.get ${String(params["name"])}` : method) === refused) throw new Error("refused here");
        return subscribing()(method, params, line);
      });
      const link = start(path);
      await waitState(link, "Offline", `Offline when ${refused} is refused`);
      expect({ refused, state: link.state }).toMatchObject({ refused, state: { code: "call_failed" } });
      expect(cores[0]!.calls).toContain(refused);
      await link.close();
    }
    let reads = 0;
    const { cores, path } = await scripted((method, params, line) => {
      if (method === "doc.get" && ++reads > 2) throw new Error("refused here");
      return subscribing()(method, params, line);
    });
    const link = start(path);
    await online(link);
    cores[0]!.notify(1, "event", { seq: 2, type: "doc", data: { name: "ovis-layout", version: 1 } });
    await waitState(link, "Offline", "Offline when the re-read is refused");
    expect([link.state, cores[0]!.calls]).toMatchObject([{ code: "call_failed" }, [...COMING_UP, "doc.get ovis-layout"]]);
  });

  it("code refused: the test-session guard keeps the user's own core out of reach", async () => {
    const saved = process.env["HERDR_TEST_SESSION"];
    process.env["HERDR_TEST_SESSION"] = "ovis-test-link";
    try {
      const link = start(join(dir, "run", "herdr-core", "default.sock"));
      await waitState(link, "NoCore");
      expect(link.state).toEqual({ kind: "NoCore", code: "refused", reason: expect.any(String) });
    } finally {
      if (saved === undefined) delete process.env["HERDR_TEST_SESSION"];
      else process.env["HERDR_TEST_SESSION"] = saved;
    }
  });

  it("code unreachable: a socket that cannot be opened at all", async () => {
    const link = start(join(dir, `${"u".repeat(120)}.sock`));
    await waitState(link, "NoCore");
    expect(link.state).toEqual({ kind: "NoCore", code: "unreachable", reason: expect.any(String) });
  });

  it("code silent: the silence deadline reached by fire() wins over a call still waiting for its own timeout", async () => {
    const { cores, path } = await scripted((m, p, l) => (m === "terminal.get" ? HOLD : subscribing()(m, p, l)));
    const link = start(path);
    await online(link);
    const pending = failure(link.call("terminal.get", { terminal: "t1" }, 60_000));
    await until("the call at the core", () => cores[0]!.calls.includes("terminal.get"));
    fireAt(link, LINE_SILENCE_MS);
    expect([link.state, await pending]).toMatchObject([{ kind: "Offline", code: "silent" }, "closed"]);
  });

  it("code bad_hello: a core of another protocol generation", async () => {
    const { cores, path } = await scripted(subscribing(), { ...HELLO, generation: 2 });
    const link = start(path);
    await waitState(link, "Incompatible");
    expect(link.state).toEqual({ kind: "Incompatible", code: "bad_hello", missing: [], reason: expect.any(String) });
    expect([cores[0]!.calls, [...link.deadlines()]]).toEqual([["hello"], []]);
  });

  it("drops events at or below the seq of missed, and passes an event about a terminal it does not know", async () => {
    const { cores, path } = await scripted(subscribing([{ address: "t1", state: "live", turn: 0, labels: {}, status: { state: "working", app: "codex" } }]));
    const link = start(path);
    await online(link);
    const core = cores[0]!;
    const seqs = () => notices.flatMap((n) => (n.type === "event" ? [n.seq] : []));
    core.notify(1, "event", { seq: 2, type: "status", terminal: "t9", data: { status: { state: "blocked", app: "codex" } } });
    await until("the event about t9", () => seqs().includes(2));
    expect(notices.at(-1)).toMatchObject({ type: "event", epoch: 1, changes: [{ type: "status", terminal: "t9", shown: "blocked" }] });
    core.notify(1, "missed", { seq: 5, terminals: [] });
    for (const seq of [4, 5, 6]) core.notify(1, "event", { seq, type: "status", terminal: "t1", data: { status: { state: "idle", app: "codex" } } });
    await until("the event after missed", () => seqs().includes(6));
    expect([seqs(), link.state]).toEqual([[2, 6], { kind: "Online", epoch: 1 }]);
    expect(notices.at(-1)).toMatchObject({ changes: [{ type: "status", terminal: "t1", shown: "idle" }] });
  });

  it("fails a call whose line ended before its answer, and no answer reaches it from the new line", async () => {
    let hold = true;
    const { cores, path } = await scripted((m, p, l) => (m === "terminal.get" && hold ? HOLD : subscribing()(m, p, l)));
    const link = start(path);
    await online(link);
    const pending = failure(link.call("terminal.get", { terminal: "t1" }));
    await until("the call at the core", () => cores[0]!.calls.includes("terminal.get"));
    cores[0]!.end();
    expect(await pending).toBe("closed");
    await waitState(link, "Offline");
    expect(link.state).toMatchObject({ kind: "Offline", code: "closed" });
    hold = false;
    fireAt(link, RECONNECT_FIRST_MS);
    await online(link, 2);
    expect(cores[1]!.calls).toEqual(COMING_UP);
  });

  it("reads a layout document again when hc says it changed, and only then", async () => {
    const versions: Record<string, number> = { "herdr-app": 0, "ovis-layout": 0 };
    const { cores, path } = await scripted((method, params, line) => {
      if (method === "doc.get") return { value: null, version: versions[String(params["name"])] };
      if (method === "machine.list") return { machines: [] };
      return subscribing()(method, params, line);
    });
    const link = start(path);
    await online(link);
    const core = cores[0]!;
    const docNotices = (name: string) => notices.flatMap((n) => (n.type === "doc" && n.name === name ? [n.doc.version] : []));
    let seq = 2;
    for (const name of ["ovis-layout", "herdr-app"]) {
      versions[name] = 2;
      core.notify(1, "event", { seq: seq++, type: "doc", data: { name, version: 2 } });
      await until(`${name} read again`, () => docNotices(name).includes(2));
      for (const version of [2, 1]) core.notify(1, "event", { seq: seq++, type: "doc", data: { name, version } });
      const told = notices.length;
      await until("both events told", () => notices.length >= told + 2);
      await link.call("machine.list", {});
      expect(docNotices(name)).toEqual([0, 2]);
    }
    expect(core.calls.filter((c) => c.startsWith("doc.get"))).toEqual(["doc.get herdr-app", "doc.get ovis-layout", "doc.get ovis-layout", "doc.get herdr-app"]);
  });

  it("never tells an older layout document after a newer one: a re-read that settles while a missed resync reads", async () => {
    let held = false;
    const pending: ((doc: unknown) => void)[] = [];
    const { cores, path } = await scripted((method, params, line) => {
      if (method !== "doc.get") return subscribing()(method, params, line);
      if (!held) return { value: null, version: params["name"] === "ovis-layout" && pending.length > 0 ? 2 : 0 };
      const { promise, resolve } = Promise.withResolvers<unknown>();
      pending.push(resolve);
      return promise;
    });
    const link = start(path);
    await online(link);
    const core = cores[0]!;
    const layouts = () => notices.flatMap((n) => (n.type === "doc" && n.name === "ovis-layout" ? [n.doc.version] : []));
    const docGets = () => core.calls.filter((c) => c.startsWith("doc.get")).length;
    held = true;
    core.notify(1, "event", { seq: 2, type: "doc", data: { name: "ovis-layout", version: 1 } });
    await until("the re-read asked", () => docGets() === 3);
    core.notify(1, "missed", { seq: 3, terminals: [] });
    await until("the resync's reads asked", () => docGets() === 5);
    const [old, app, current] = pending;
    old!({ value: { tag: "old" }, version: 1 });
    await link.call("machine.list", {}).catch(() => {});
    held = false;
    const refreshed = link.refreshLayout().then((ok) => ({ ok, toldBefore: layouts() }));
    app!({ value: null, version: 0 });
    current!({ value: { tag: "current" }, version: 2 });
    expect([await refreshed, layouts()]).toEqual([{ ok: true, toldBefore: [0, 2] }, [0, 2]]);
    expect(notices.filter((n) => n.type === "doc" && n.name === "ovis-layout").at(-1)).toMatchObject({ doc: { version: 2, value: { tag: "current" } } });
  });

  const twoResyncs = async () => {
    let hold = false;
    const held: ReturnType<typeof Promise.withResolvers<unknown>>[] = [];
    const { cores, path } = await scripted((method, params, line) => {
      if (method !== "doc.get" || !hold) return subscribing()(method, params, line);
      const read = Promise.withResolvers<unknown>();
      held.push(read);
      return read.promise;
    });
    const link = start(path);
    await online(link);
    const core = cores[0]!;
    const asked = () => core.calls.filter((c) => c.startsWith("doc.get")).length;
    hold = true;
    core.notify(1, "missed", { seq: 3, terminals: [] });
    await until("the first resync's reads asked", () => asked() === 4);
    core.notify(1, "missed", { seq: 4, terminals: [] });
    await until("the second resync's reads asked", () => asked() === 6);
    return { link, cores, held };
  };
  const missedSeqs = () => notices.flatMap((n) => (n.type === "snapshot" && n.cause === "missed" ? [n.seq] : []));

  it("keeps the line when a document read of a resync that a newer missed took over fails", async () => {
    const { link, cores, held } = await twoResyncs();
    const [firstApp, firstLayout, app, layout] = held;
    app!.resolve({ value: null, version: 0 });
    layout!.resolve({ value: null, version: 0 });
    await until("the second resync's snapshot", () => missedSeqs().includes(4));
    firstApp!.reject(new Error("doc.get refused"));
    firstLayout!.resolve({ value: null, version: 0 });
    for (let call = 0; call < 2; call++) await link.call("machine.list", {}).catch(() => {});
    expect([link.state, cores.length, cores[0]!.ended, missedSeqs()]).toEqual([{ kind: "Online", epoch: 1 }, 1, false, [4]]);
  });

  it("ends the line when a document read of the latest resync fails, while an older resync still reads", async () => {
    const { link, held } = await twoResyncs();
    held[2]!.reject(new Error("doc.get refused"));
    await waitState(link, "Offline");
    expect([link.state, missedSeqs()]).toMatchObject([{ kind: "Offline", code: "call_failed" }, []]);
  });

  it("can be read from inside its first notice, which comes after openLink returned", async () => {
    const path = socket();
    await serve(new FakeHcCore(), path);
    const seen: string[] = [];
    const link = start(path, { notify: (notice, l) => { seen.push(`${notice.type} ${l.state.kind}`); } });
    expect([seen, link.state.kind]).toEqual([[], "Connecting"]);
    await waitState(link, "Online");
    expect(seen).toEqual(["state Connecting", "state Online", "snapshot Online", "doc Online", "doc Online"]);
  });

  it("a notify that throws strands nothing: the line it broke ends, and the next fire() throws it", async () => {
    const broken = new Error("the owner's handler broke");
    let breakOn: (notice: LinkNotice) => boolean = (n) => n.type === "state" && n.state.kind === "Connecting";
    const { core, link } = await fakeServed({
      spawns: 1,
      notify: (notice) => { notices.push(notice); if (breakOn(notice)) { breakOn = () => false; throw broken; } },
    });
    await online(link);
    expect(link.deadlines().get("failure")).toBe(now);
    expect(() => link.fire()).toThrow(broken);
    expect([...link.deadlines()]).toEqual([["silence", LINE_SILENCE_MS]]);
    now = 1_000;
    breakOn = (n) => n.type === "event";
    core.spawn();
    await waitState(link, "Offline");
    expect(link.state).toEqual({ kind: "Offline", code: "notify_failed", retryAt: 1_000 + RECONNECT_FIRST_MS, reason: expect.any(String) });
    expect(() => link.fire()).toThrow(broken);
    fireAt(link, 1_000 + RECONNECT_FIRST_MS);
    await online(link, 2);
  });

  it("backs off a core that breaks its line right after coming up, and starts again at the first wait only after a stable line", async () => {
    const { cores, path } = await scripted(subscribing());
    const link = start(path);
    const waits: number[] = [];
    for (let epoch = 1; epoch <= 6; epoch++) {
      await online(link, epoch);
      cores.at(-1)!.line(1, "not json");
      await waitState(link, "Offline", `Offline after epoch ${epoch}`);
      const state = link.state as { kind: "Offline"; retryAt: number };
      waits.push(state.retryAt - now);
      fireAt(link, state.retryAt);
    }
    expect(waits).toEqual([250, 500, 1_000, 2_000, 4_000, RECONNECT_MOST_MS]);
    await online(link, 7);
    now += LINE_STABLE_MS;
    cores.at(-1)!.line(1, "not json");
    await waitState(link, "Offline", "Offline after a stable line");
    expect(link.state).toMatchObject({ code: "bad_line", retryAt: now + RECONNECT_FIRST_MS });
  });

  it("keeps the first of two errors notify throws in one burst, and connect() throws a kept error as fire() does", async () => {
    const thrown: Record<string, Error> = { "state Online": new Error("first"), "state Offline": new Error("second") };
    const { link } = await fakeServed({
      notify: (notice) => {
        notices.push(notice);
        const key = notice.type === "state" ? `state ${notice.state.kind}` : notice.type;
        const error = thrown[key];
        delete thrown[key];
        if (error) throw error;
      },
    });
    await waitState(link, "Offline");
    expect(link.state).toMatchObject({ code: "notify_failed", retryAt: RECONNECT_FIRST_MS });
    expect(() => link.fire()).toThrow("first");
    expect([...link.deadlines()]).toEqual([["reconnect", RECONNECT_FIRST_MS]]);
    expect(() => link.fire()).not.toThrow();
    thrown["state Connecting"] = new Error("third");
    expect(() => link.connect()).toThrow("third");
    await online(link, 2);
  });

  it("refuses calls once closed, and closes the event stream before its line", async () => {
    const { core, link } = await fakeServed();
    await online(link);
    await link.close();
    expect(link.state).toEqual({ kind: "Offline", code: "link_closed", retryAt: null, reason: expect.any(String) });
    expect([core.log.filter((e) => e.what === "frame" && e.from === "viewer" && e.kind === FRAME_CLOSE).length, await failure(link.call("terminal.list", {})), [...link.deadlines()]])
      .toEqual([1, "offline", []]);
  });
});

describe.skipIf(process.platform === "win32" || standInRun !== undefined)("the core link, run only where a spawn of hc by name finds a stand-in", () => {
  const dir = mkdtempSync(join(tmpdir(), "r22-"));
  const hcLog = join(dir, "hc.log");
  const controlScript = join(dir, "control.ts");
  const hcRuns = () => (existsSync(hcLog) ? readFileSync(hcLog, "utf8") : "");
  const fromStandInRun = () => readdirSync("/proc").filter((pid) => /^\d+$/.test(pid)).filter((pid) => {
    try { return readFileSync(`/proc/${pid}/environ`, "latin1").includes(`OVIS_STANDIN_RUN=${dir}\0`); } catch { return false; }
  });

  const runInStandIns = async (...args: string[]): Promise<{ code: number; out: string }> => {
    const child = Bun.spawn([process.execPath, ...args], {
      cwd: join(import.meta.dir, "..", ".."),
      env: { PATH: `${join(dir, "bin")}:${process.env["PATH"] ?? "/usr/bin:/bin"}`, HOME: join(dir, "home"), XDG_RUNTIME_DIR: join(dir, "run"), XDG_CONFIG_HOME: join(dir, "config"), TMPDIR: dir, OVIS_STANDIN_RUN: dir, HERDR_TEST_MODE: "unit" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (process.platform === "linux") {
      const deadline = Date.now() + WAIT_MS;
      while (fromStandInRun().length > 0) {
        if (Date.now() > deadline) throw new Error(`processes of the stand-in run still running after ${WAIT_MS}ms: ${fromStandInRun().join(", ")}`);
        await Bun.sleep(25);
      }
    }
    return { code, out: `${out}${err}` };
  };

  beforeAll(() => {
    for (const sub of ["bin", "home", "run", "config"]) mkdirSync(join(dir, sub));
    for (const name of ["hc", "herdr-core", "herdr"]) {
      writeFileSync(join(dir, "bin", name), `#!/bin/sh\necho "${name} $*" >> '${hcLog}'\n`);
      chmodSync(join(dir, "bin", name), 0o755);
    }
    writeFileSync(controlScript, [
      "Bun.spawn([\"hc\", \"with-env\"], { env: process.env, stdout: \"ignore\", stderr: \"ignore\" });",
      "Bun.spawn([\"hc\", \"without-env\"], { stdout: \"ignore\", stderr: \"ignore\" });",
    ].join("\n"));
  });

  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

  it.skipIf(process.platform !== "linux")("the stand-in sees a spawn of hc by name, with env and without", async () => {
    expect(await runInStandIns(controlScript)).toEqual({ code: 0, out: "" });
    expect(hcRuns().split("\n").filter(Boolean).sort()).toEqual(["hc with-env", "hc without-env"]);
    rmSync(hcLog);
  });

  it("passes every case of the link there, the named ones among them, and none of them runs hc, herdr-core or herdr", async () => {
    const { code, out } = await runInStandIns("test", import.meta.path);
    const passed = Number(out.match(/^\s*(\d+) pass$/m)?.[1] ?? 0);
    const names = [...out.matchAll(/^\(pass\) the core link > (.+?)(?: \[[\d.]+m?s\])?$/gm)].map((match) => match[1]!);
    console.log(out.split("\n").filter((line) => line.startsWith("(pass)") || line.startsWith("(fail)")).join("\n"));
    expect({ code, passed, out: code === 0 && passed === LINK_CASES ? "" : out }).toEqual({ code: 0, passed: LINK_CASES, out: "" });
    expect(names).toEqual(expect.arrayContaining(NAMED));
    expect(hcRuns()).toBe("");
  });
});
