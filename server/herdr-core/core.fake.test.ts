import { afterEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { type Channel, encodeFrame, FRAME_AUTOMATIC_INPUT, FRAME_CLOSE, FRAME_DATA, FRAME_RESIZE, HcConnection, HcError, makeFrameReader } from "./connection.ts";
import { CREDIT_WINDOW, FakeHcCore, type FakeCoreOptions, type FakeTransport, FEATURES_0_1_17, FEATURES_0_1_18 } from "./core.fake.ts";
import type { TerminalAttachParams } from "./hc-api.generated.ts";
import { connectCoreSocket } from "./socket-transport.ts";
import { withTempDir } from "../server-test-helpers.ts";

const WAIT_MS = 2000;
const CAN = "\x18";
const QUIET = { onData: () => {}, onClose: () => {} };
const hex = (text: string) => Buffer.from(text, "latin1").toString("hex");

let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.reverse()) cleanup();
  cleanups = [];
});

async function waitUntil(label: string, check: () => boolean): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`no ${label}`);
    await Bun.sleep(5);
  }
}

interface Waiter { check: () => boolean; resolve: () => void }
interface View { hc: HcConnection; transport: () => FakeTransport; channel: Channel | null; bytes: string; closed: Record<string, unknown> | null | undefined; reply: Record<string, unknown> | null }

function scene(options: FakeCoreOptions = {}) {
  const core = new FakeHcCore(options);
  const waiters = new Set<Waiter>();
  const wake = () => { for (const w of [...waiters]) if (w.check()) { waiters.delete(w); w.resolve(); } };
  const until = (label: string, check: () => boolean): Promise<void> => {
    if (check()) return Promise.resolve();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const timer = setTimeout(() => { waiters.delete(waiter); reject(new Error(`no ${label} within ${WAIT_MS}ms`)); }, WAIT_MS);
    const waiter = { check, resolve: () => { clearTimeout(timer); resolve(); } };
    waiters.add(waiter);
    return promise;
  };
  const lines: HcConnection[] = [];
  const line = () => {
    let transport: FakeTransport | null = null;
    const hc = new HcConnection(() => (transport = core.transport()));
    lines.push(hc);
    return { hc, transport: () => transport! };
  };
  cleanups.push(() => { for (const hc of lines) hc.close(); });
  const control = line().hc;
  const views = new Map<string, View>();
  const view = (name: string): View => {
    let found = views.get(name);
    if (!found) views.set(name, found = { ...line(), channel: null, bytes: "", closed: undefined, reply: null });
    return found;
  };
  const on = (name: string): Channel => {
    const channel = views.get(name)?.channel;
    if (!channel) throw new Error(`${name} is not attached`);
    return channel;
  };
  return {
    core, until, wake, control, line,
    async run(params: { argv?: string[]; size?: { cols: number; rows: number }; labels?: Record<string, string> } = {}): Promise<string> {
      return (await control.call("terminal.run", { argv: ["sh"], ...params })).address;
    },
    async attach(name: string, terminal: string, cols: number, rows: number, extra: Partial<TerminalAttachParams> = {}, credit: "auto" | "manual" = "auto") {
      const v = view(name);
      v.bytes = "";
      v.closed = undefined;
      const opened = await v.hc.open("terminal.attach", { terminal, cols, rows, ...extra }, {
        onData: (payload) => { v.bytes += Buffer.from(payload).toString("latin1"); wake(); },
        onClose: (reason) => { v.closed = reason; wake(); },
        credit,
      });
      v.channel = opened.channel;
      v.reply = opened.result as unknown as Record<string, unknown>;
      return opened;
    },
    async detach(name: string) { await on(name).close(); view(name).channel = null; },
    data: (name: string, text: string) => on(name).write(text),
    resize: (name: string, cols: number, rows: number) => on(name).resize(cols, rows),
    focus: (name: string, focused: boolean) => on(name).focus(focused),
    facts: (name: string) => on(name).facts({ fg: "#ffffff", bg: "#000000" }),
    automatic: (name: string, text: string) => view(name).transport().write(encodeFrame(on(name).id, FRAME_AUTOMATIC_INPUT, text)),
    viewer: (name: string) => core.viewers().find((v) => v.line === view(name).transport().line && v.channel === on(name).id)!.viewer,
    bytes: (name: string) => view(name).bytes,
    closed: (name: string) => view(name).closed,
    reply: (name: string) => view(name).reply!,
    size: (terminal: string) => core.size(terminal),
    attachOrder: (since: number, includeSize = true) => core.log.slice(since).flatMap((e) => {
      if (e.what === "reply") return e.method === "terminal.attach" ? ["reply"] : [];
      if (e.what === "frame") return e.from === "core" && e.kind === FRAME_DATA && e.terminal !== null ? ["bytes"] : [];
      if (!includeSize || e.what !== "event" || e.type !== "size") return [];
      const { cols, rows } = e.data as { cols: number; rows: number };
      return [`size ${cols}x${rows}`];
    }),
    closeOrder: (terminal: string) => core.log
      .filter((e) => (e.what === "event" && e.type === "finished" && e.terminal === terminal) || (e.what === "frame" && e.from === "core" && e.kind === FRAME_CLOSE && e.terminal === terminal))
      .map((e) => e.what),
  };
}

type Scene = ReturnType<typeof scene>;
interface SizeCase { name: string; steps: (s: Scene, t: string) => Promise<void> | void; size: string }

async function runCases(cases: SizeCase[]): Promise<void> {
  const results: Record<string, string> = {};
  for (const row of cases) {
    const s = scene();
    const t = await s.run();
    await row.steps(s, t);
    results[row.name] = s.size(t);
  }
  expect(results).toEqual(Object.fromEntries(cases.map((r) => [r.name, r.size])));
}

describe("fake herdr-core: size rules (probe c, both versions)", () => {
  it("an agent report is available to a viewer subscribing after the pane reported", async () => {
    const s = scene();
    const terminal = await s.run();
    s.core.reportStatus(terminal, { state: "blocked", app: "claude" });
    expect((await s.control.call("terminal.get", { terminal })).status).toEqual({ state: "blocked", app: "claude" });
  });

  it("a report that leaves working ends a turn: the record counts it and a turn event follows that status", async () => {
    const s = scene();
    const terminal = await s.run();
    for (const state of ["working", "idle", "working", "blocked", "idle"]) s.core.reportStatus(terminal, { state, app: "claude" });
    expect(s.core.events(terminal, "status", "turn")).toEqual(["status", "status", "turn", "status", "status", "turn", "status"]);
    expect((await s.control.call("terminal.get", { terminal })).turn).toBe(2);
  });

  it("F1 latest stamp wins", async () => {
    await runCases([
      { name: "the later of two stamped viewers", size: "80x24", steps: async (s, t) => { await s.attach("A", t, 120, 40); await s.attach("B", t, 80, 24); } },
      { name: "a stamped viewer that types again", size: "120x40", steps: async (s, t) => { await s.attach("A", t, 120, 40); await s.attach("B", t, 80, 24); s.data("A", "a"); } },
      { name: "a stamped viewer beside a newer resumed one", size: "120x40", steps: async (s, t) => { await s.attach("A", t, 120, 40); await s.attach("B", t, 80, 24, { resumed: true }); } },
      { name: "no stamp at all: the newest attach", size: "80x24", steps: async (s, t) => { await s.attach("A", t, 120, 40, { resumed: true }); await s.attach("B", t, 80, 24, { resumed: true }); } },
      { name: "a resumed viewer that types", size: "120x40", steps: async (s, t) => { await s.attach("A", t, 120, 40, { resumed: true }); await s.attach("B", t, 80, 24, { resumed: true }); s.data("A", "a"); } },
      { name: "an observer never leads", size: "200x120", steps: async (s, t) => { await s.attach("A", t, 120, 40, { observe: true }); } },
    ]);
  });

  it("F2 what is a stamp and what is not", async () => {
    const f2 = (extra: Partial<TerminalAttachParams>, act?: (s: Scene) => void) => async (s: Scene, t: string) => {
      await s.attach("A", t, 120, 40);
      s.data("A", "a");
      await s.attach("B", t, 80, 24, extra);
      await s.attach("C", t, 70, 20, { resumed: true });
      act?.(s);
      await s.detach("A");
    };
    await runCases([
      { name: "attach without resumed", size: "80x24", steps: f2({}) },
      { name: "attach with resumed", size: "70x20", steps: f2({ resumed: true }) },
      { name: "attach with resumed and display", size: "70x20", steps: f2({ resumed: true, display: { fg: "#ffffff" } }) },
      { name: "attach as an observer", size: "70x20", steps: f2({ observe: true }) },
      { name: "DATA", size: "80x24", steps: f2({ resumed: true }, (s) => s.data("B", "b")) },
      { name: "RESIZE to its advertised size", size: "80x24", steps: f2({ resumed: true }, (s) => s.resize("B", 80, 24)) },
      { name: "RESIZE to a new size", size: "90x28", steps: f2({ resumed: true }, (s) => s.resize("B", 90, 28)) },
      { name: "FOCUS 1", size: "80x24", steps: f2({ resumed: true }, (s) => s.focus("B", true)) },
      { name: "FOCUS 0", size: "70x20", steps: f2({ resumed: true }, (s) => s.focus("B", false)) },
      { name: "FACTS", size: "70x20", steps: f2({ resumed: true }, (s) => s.facts("B")) },
      { name: "AUTOMATIC_INPUT", size: "70x20", steps: f2({ resumed: true }, (s) => s.automatic("B", "\x1b[I")) },
    ]);
  });

  it("F3 followers get one size event and no RESIZE", async () => {
    const s = scene();
    const t = await s.run();
    const program = s.core.program(t);
    program.onResize = (cols, rows) => program.output(`SIZE ${cols}x${rows}\r\n`);
    await s.attach("A", t, 120, 40);
    s.data("A", "a");
    await s.attach("B", t, 80, 24, { resumed: true });
    expect(s.size(t)).toBe("120x40");
    const [before, sizes] = [s.core.log.length, s.core.events(t, "size").length];
    s.resize("A", 100, 30);
    expect(s.size(t)).toBe("100x30");
    expect(s.core.events(t, "size").slice(sizes)).toEqual(["size 100x30"]);
    expect(s.core.log.slice(before).filter((e) => e.what === "frame" && e.from === "core" && e.kind === FRAME_RESIZE)).toEqual([]);
    await s.until("B's bytes for the new grid", () => s.bytes("B").includes("SIZE 100x30"));
    expect(s.bytes("B").slice(s.bytes("B").indexOf("\x1b[?9001l"))).not.toContain(CAN);
    expect(program.sizes).toEqual(["200x120", "120x40", "100x30"]);
  });

  it("F4 detach recomputes", async () => {
    const s = scene();
    const t = await s.run();
    await s.attach("A", t, 120, 40);
    await s.attach("B", t, 80, 24, { resumed: true });
    expect(s.size(t)).toBe("120x40");
    await s.detach("A");
    expect(s.size(t)).toBe("80x24");
    await s.detach("B");
    expect(s.size(t)).toBe("200x120");
    expect(s.core.events(t, "size")).toEqual(["size 120x40", "size 80x24", "size 200x120"]);
  });

  it("nobody viewing is 200x120", async () => {
    const s = scene();
    const [t, sized] = [await s.run(), await s.run({ size: { cols: 100, rows: 30 } })];
    expect([s.size(t), s.size(sized)]).toEqual(["200x120", "100x30"]);
    await s.attach("A", sized, 80, 24, { resumed: true });
    await s.detach("A");
    expect(s.size(sized)).toBe("200x120");
    expect(s.core.events(sized, "size")).toEqual(["size 80x24", "size 200x120"]);
  });

  it("two idle resumed viewers: the newest wins; a repaint attach at the current size changes nothing and sends no size event", async () => {
    const s = scene();
    const t = await s.run();
    await s.attach("A", t, 80, 24, { resumed: true });
    await s.attach("B", t, 120, 40, { resumed: true });
    expect(s.size(t)).toBe("120x40");
    const [events, toB] = [s.core.events(t).length, s.core.framesTo(t, { viewer: s.viewer("B") }).length];
    await s.detach("A");
    await s.attach("A", t, 120, 40, { resumed: true });
    expect([s.reply("A")["terminal"], s.size(t), s.core.events(t).slice(events), s.core.framesTo(t, { viewer: s.viewer("B") }).slice(toB)])
      .toMatchObject([{ cols: 120, rows: 40 }, "120x40", [], []]);
    const sizes = s.core.events(t, "size").length;
    s.resize("A", 80, 24);
    s.data("A", "k");
    expect([s.size(t), s.core.events(t, "size").slice(sizes)]).toEqual(["80x24", ["size 80x24"]]);
    const after = s.core.events(t, "size").length;
    await s.detach("B");
    await s.attach("B", t, 80, 24, { resumed: true });
    expect(s.size(t)).toBe("80x24");
    expect(s.core.events(t, "size")).toHaveLength(after);
  });

  it("the event for a size an attach set follows that attach's reply: behind its first bytes, or ahead of them on a line whose event stream is still silent", async () => {
    const s = scene();
    const t = await s.run();
    let from = s.core.log.length;
    await s.attach("A", t, 100, 30, { resumed: true });
    expect([s.reply("A")["terminal"], s.attachOrder(from)]).toMatchObject([{ cols: 100, rows: 30 }, ["reply", "bytes", "size 100x30"]]);
    from = s.core.log.length;
    await s.attach("B", t, 120, 40);
    expect(s.attachOrder(from)).toEqual(["reply", "bytes", "size 120x40"]);
    from = s.core.log.length;
    s.resize("B", 90, 28);
    await s.attach("C", t, 70, 20, { resumed: true });
    expect(s.attachOrder(from)).toEqual(["size 90x28", "reply", "bytes"]);
    const fresh = s.line().hc;
    const other = await s.run();
    await fresh.open("events.subscribe", { terminal: other }, QUIET);
    from = s.core.log.length;
    const first = await fresh.open("terminal.attach", { terminal: other, cols: 100, rows: 30, resumed: true }, QUIET);
    expect(s.attachOrder(from)).toEqual(["reply", "size 100x30", "bytes"]);
    await first.channel.close();
    from = s.core.log.length;
    await fresh.open("terminal.attach", { terminal: other, cols: 110, rows: 35, resumed: true }, QUIET);
    expect(s.attachOrder(from)).toEqual(["reply", "bytes", "size 110x35"]);
  });

  it("late: the event of a change made just before a line's attach comes behind that attach's reply and first bytes, ahead of its own event", async () => {
    let hold = false;
    const sc = scene({ late: () => hold });
    const [a, r, s] = [sc.line(), sc.line(), sc.line()];
    const t = (await a.hc.call("terminal.run", { argv: ["sh"] })).address;
    await a.hc.open("events.subscribe", { terminal: t }, QUIET);
    await r.hc.call("terminal.list", {});
    const heard = (since: number) => sc.core.log.slice(since).flatMap((e) => {
      if (e.what === "reply") return e.line === a.transport().line && e.method === "terminal.attach" ? ["reply"] : [];
      if (e.what !== "frame" || e.from !== "core" || e.line !== a.transport().line || e.kind !== FRAME_DATA) return [];
      if (e.terminal !== null) return ["bytes"];
      return [...Buffer.from(e.payload).toString().matchAll(/"data":\{"cols":(\d+),"rows":(\d+)\}[^\n]*"type":"size"/g)].map((m) => `size ${m[1]}x${m[2]}`);
    }).filter((e, i, all) => e !== "bytes" || all[i - 1] !== "bytes");
    await s.hc.open("terminal.attach", { terminal: t, cols: 100, rows: 30, resumed: true }, QUIET);
    let mine = (await a.hc.open("terminal.attach", { terminal: t, cols: 100, rows: 30, resumed: true }, QUIET)).channel;
    const meet = async () => {
      await mine.close();
      const from = sc.core.log.length;
      const theirs = r.hc.open("terminal.attach", { terminal: t, cols: 120, rows: 40, resumed: true }, QUIET);
      const own = a.hc.open("terminal.attach", { terminal: t, cols: 100, rows: 30, resumed: true }, QUIET);
      mine = (await own).channel;
      await (await theirs).channel.close();
      return heard(from);
    };
    expect(await meet()).toEqual(["size 120x40", "reply", "bytes", "size 100x30"]);
    hold = true;
    expect(await meet()).toEqual(["reply", "bytes", "size 120x40", "size 100x30"]);
    const from = sc.core.log.length;
    sc.core.emit("size", t, { cols: 90, rows: 28 });
    hold = false;
    sc.core.emit("size", t, { cols: 91, rows: 28 });
    expect([sc.core.heldEvents(), heard(from)]).toEqual([2, []]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect([sc.core.heldEvents(), heard(from)]).toEqual([0, ["size 90x28", "size 91x28"]]);
  });

  it("any RESIZE is a stamp, also at the current size", async () => {
    const s = scene();
    const t = await s.run();
    await s.attach("A", t, 120, 40);
    s.data("A", "a");
    await s.attach("B", t, 80, 24, { resumed: true });
    const events = s.core.events(t, "size").length;
    s.resize("B", 120, 40);
    expect([s.size(t), s.core.events(t, "size").length]).toEqual(["120x40", events]);
    await s.attach("D", t, 70, 20, { resumed: true });
    await s.detach("A");
    expect(s.size(t)).toBe("120x40");
    s.resize("B", 120, 40);
    s.resize("D", 70, 20);
    expect(s.size(t)).toBe("70x20");
  });
});

describe("fake herdr-core: focus and automatic input", () => {
  it("focus delivery", async () => {
    const s = scene();
    const t = await s.run();
    const program = s.core.program(t);
    program.output("\x1b[?1004hREADY\r\n");
    await s.attach("A", t, 120, 40);
    s.data("A", "a");
    await s.attach("B", t, 80, 24, { resumed: true });
    await s.attach("C", t, 80, 24, { resumed: true });
    s.focus("C", false);
    expect(s.size(t)).toBe("120x40");
    s.focus("B", true);
    expect(s.size(t)).toBe("80x24");
    s.focus("B", false);
    expect(program.receivedHex()).toBe(hex("a\x1b[O\x1b[I\x1b[O"));

    const plain = await s.run();
    await s.attach("P", plain, 120, 40);
    s.data("P", "a");
    await s.attach("Q", plain, 80, 24, { resumed: true });
    s.automatic("Q", "\x1b[I");
    expect(s.size(plain)).toBe("120x40");
    s.focus("Q", true);
    expect(s.size(plain)).toBe("80x24");
    expect(s.core.program(plain).receivedHex()).toBe(hex("a\x1b[I"));
  });

  it("kind 6 without the feature is dropped", async () => {
    const old = scene({ version: "0.1.17", features: FEATURES_0_1_17 });
    expect((await old.control.hello()).features).not.toContain("automatic_input");
    const t = await old.run();
    await old.attach("A", t, 120, 40);
    old.data("A", "a");
    const { result, channel } = await old.attach("B", t, 80, 24, { resumed: true });
    expect(["automatic_input" in result, channel.automaticInput]).toEqual([false, false]);
    old.automatic("B", "\x1b[I");
    expect([old.size(t), old.core.program(t).receivedHex(), old.core.sentOn(t, { kinds: [FRAME_AUTOMATIC_INPUT] })])
      .toEqual(["120x40", hex("a"), ["AUTOMATIC_INPUT 1b5b49"]]);
    channel.writeAutomatic("\x1b[I");
    expect(old.size(t)).toBe("80x24");

    const cur = scene({ features: FEATURES_0_1_18 });
    const u = await cur.run();
    await cur.attach("A", u, 120, 40);
    cur.data("A", "a");
    const confirmed = await cur.attach("B", u, 80, 24, { resumed: true });
    expect([confirmed.result.automatic_input, confirmed.channel.automaticInput]).toEqual([true, true]);
    confirmed.channel.writeAutomatic("\x1b[I");
    expect([cur.size(u), cur.core.program(u).receivedHex()]).toEqual(["120x40", hex("a\x1b[I")]);
  });
});

describe("fake herdr-core: the attach stream", () => {
  it("mark inside a frame", async () => {
    const s = scene();
    const t = await s.run();
    s.core.setPaint(t, { body: "\x1b[Hhello", mark: "l", after: "\r\x1b[Kprompt$ ", split: false });
    await s.attach("A", t, 80, 24, { resumed: true });
    expect(s.core.dataTo(t)).toEqual([`${CAN}\x1b[Hhello\x1b[0m\x1b[?9001l\r\x1b[Kprompt$ `]);
    s.core.setPaint(t, { mark: "h", split: true });
    await s.attach("B", t, 80, 24, { resumed: true });
    expect(s.core.dataTo(t).slice(1)).toEqual([`${CAN}\x1b[Hhello\x1b[0m\x1b[?9001h`, "\r\x1b[Kprompt$ "]);
    await s.until("A's whole paint", () => s.bytes("A").endsWith("prompt$ "));
  });

  it("what a program writes at an attach's own resize goes out behind that attach's reply and first paint", async () => {
    const s = scene();
    const t = await s.run();
    const program = s.core.program(t);
    program.onResize = (cols, rows) => program.output(`resized ${cols}x${rows}`);
    const from = s.core.log.length;
    const got: string[] = [];
    await s.control.open("terminal.attach", { terminal: t, cols: 100, rows: 30 }, {
      onData: (b) => { got.push(Buffer.from(b).toString("latin1")); },
      onClose: () => {},
    });
    expect({ order: s.attachOrder(from, false), got }).toEqual({ order: ["reply", "bytes", "bytes"], got: [`${CAN}\x1b[0m\x1b[?9001l`, "resized 100x30"] });
  });

  it("credit window", async () => {
    const s = scene();
    const t = await s.run();
    const { channel } = await s.attach("A", t, 80, 24, { resumed: true }, "manual");
    const paint = s.core.dataTo(t).join("").length;
    s.core.program(t).output("x".repeat(300 * 1024));
    const held = () => s.core.dataTo(t).join("").length;
    expect(held()).toBe(CREDIT_WINDOW);
    expect(s.core.dataTo(t).every((chunk) => chunk.length <= 16 * 1024)).toBe(true);
    s.core.program(t).exit(0);
    expect(s.core.log.filter((e) => e.what === "frame" && e.from === "core" && e.kind === FRAME_CLOSE)).toEqual([]);
    channel.credit(10_000);
    expect([held(), s.core.credited(t)]).toEqual([CREDIT_WINDOW + 10_000, 10_000]);
    channel.credit(paint + 300 * 1024);
    expect(held()).toBe(paint + 300 * 1024);
    await s.until("the CLOSE after the last byte", () => s.closed("A") !== undefined);
    expect(s.bytes("A")).toHaveLength(paint + 300 * 1024);
    expect(s.closed("A")).toMatchObject({ reason: "exited", exit_code: 0 });
  });

  it("close payloads", async () => {
    const s = scene();
    const ends: Record<string, unknown> = {};
    const exited = await s.run();
    await s.attach("A", exited, 80, 24);
    s.core.program(exited).output("done\r\n");
    s.core.program(exited).exit(3);
    await s.until("CLOSE after exit", () => s.closed("A") !== undefined);
    expect(s.bytes("A")).toEndWith("done\r\n");
    expect(s.core.events(exited, "finished")).toHaveLength(1);
    ends["exited"] = s.closed("A");

    const killed = await s.run();
    await s.attach("A", killed, 80, 24);
    expect(await s.control.call("terminal.kill", { terminal: killed })).toMatchObject({ state: "finished", reason: "killed", signal: 1, exit_code: null });
    await s.until("CLOSE after kill", () => s.closed("A") !== undefined);
    ends["killed"] = s.closed("A");

    const lost = await s.run();
    await s.attach("A", lost, 80, 24);
    s.core.lose(lost);
    await s.until("CLOSE after loss", () => s.closed("A") !== undefined);
    ends["lost"] = s.closed("A");
    await expect(s.attach("B", lost, 80, 24)).rejects.toMatchObject({ kind: "unavailable" });
    s.core.restartTerminal(lost);
    await s.attach("B", lost, 80, 24, { resumed: true });

    const mine = await s.run();
    await s.attach("C", mine, 80, 24);
    await s.detach("C");
    ends["own close"] = s.closed("C");

    const stamp = expect.any(Number);
    expect(ends).toEqual({
      exited: { exit_code: 3, finished_ms: stamp, reason: "exited", signal: null },
      killed: { exit_code: null, finished_ms: stamp, reason: "killed", signal: 1 },
      lost: { exit_code: null, finished_ms: null, reason: "signaled", signal: 9 },
      "own close": null,
    });
    expect(s.core.events(lost, "lost", "restarted")).toEqual(["lost", "restarted"]);
    expect(s.closeOrder(exited)).toEqual(["event", "frame"]);
  });

  it.each<[string, ("frame" | "event")[]]>([
    ["0.1.18", ["frame", "event"]],
    ["0.1.23", ["event", "frame"]],
  ])("a stopped core %s closes each attach with server_stop and says finished in its order, then ends its lines", async (version, expected) => {
    const s = scene({ version });
    const [t, idle] = [await s.run(), await s.run()];
    await s.attach("A", t, 80, 24, { resumed: true });
    let ended = false;
    await s.control.open("events.subscribe", {}, { onData: () => {}, onClose: (r) => { ended = r?.["reason"] === "connection_lost"; s.wake(); } });
    s.core.stop();
    await s.until("the CLOSE of the attach", () => s.closed("A") !== undefined);
    await s.until("the end of the control line", () => ended);
    expect(s.closed("A")).toEqual({ exit_code: null, finished_ms: expect.any(Number), reason: "server_stop", signal: 1 });
    expect(s.closeOrder(t)).toEqual(expected);
    expect(s.core.events(idle, "finished")).toEqual(["finished"]);
    expect([s.core.terminal(t), s.core.terminal(idle)].map((r) => [r.state, r.reason, r.signal])).toEqual([["finished", "server_stop", 1], ["finished", "server_stop", 1]]);
    expect(s.core.log.filter((e) => e.what === "frame" && e.from === "core" && e.kind === FRAME_CLOSE && e.terminal === null)).toEqual([]);
  });

  it("records every frame of a terminal, and proves nothing was sent on another", async () => {
    const s = scene();
    const [t, other] = [await s.run(), await s.run()];
    await s.attach("A", t, 120, 40, { resumed: true });
    await s.attach("B", other, 80, 24, { resumed: true });
    s.data("A", "a");
    s.resize("A", 100, 30);
    s.focus("A", true);
    s.facts("A");
    s.automatic("A", "\x1b[I");
    expect(s.core.sentOn(t)).toEqual(["DATA 61", "RESIZE 100x30", "FOCUS 1", "FACTS {\"fg\":\"#ffffff\",\"bg\":\"#000000\"}", "AUTOMATIC_INPUT 1b5b49"]);
    expect(s.core.sentOn(other)).toEqual([]);
    expect(s.core.calls().map((c) => c.method).filter((m) => m !== "hello")).toEqual(["terminal.run", "terminal.run", "terminal.attach", "terminal.attach"]);
  });
});

describe("fake herdr-core: documents", () => {
  it("conflict", async () => {
    const s = scene();
    const get = (name = "ovis-layout") => s.control.call("doc.get", { name });
    const set = (value: unknown, version: number, name = "ovis-layout") => s.control.call("doc.set", { name, value, version });
    expect(await get()).toEqual({ value: null, version: 0 });
    expect(await set({ a: 1 }, 0)).toEqual({ version: 1 });
    await expect(set({ a: 2 }, 0)).rejects.toMatchObject({ kind: "conflict" });
    s.core.conflictNext(2);
    for (let i = 0; i < 2; i++) {
      const { version } = await get();
      await expect(set({ a: 3 }, version)).rejects.toMatchObject({ kind: "conflict" });
    }
    const { version } = await get();
    expect(version).toBe(3);
    expect(await set(null, version)).toEqual({ version: 4 });
    expect(await get()).toEqual({ value: null, version: 4 });
    await expect(get("Bad Name!")).rejects.toMatchObject({ kind: "invalid_params" });
    expect(s.core.events(null, "doc")).toEqual(["doc ovis-layout@1", "doc ovis-layout@2", "doc ovis-layout@3", "doc ovis-layout@4"]);
  });

  it("herdr-app refused", async () => {
    const s = scene();
    await expect(s.control.call("doc.set", { name: "herdr-app", value: { spaces: [] }, version: 0 })).rejects.toBeInstanceOf(HcError);
    expect(s.core.herdrAppWrites).toEqual([{ name: "herdr-app", value: { spaces: [] }, version: 0 }]);
    expect(await s.control.call("doc.get", { name: "herdr-app" })).toEqual({ value: null, version: 0 });
    expect(s.core.events(null, "doc")).toEqual([]);
  });
});

describe("fake herdr-core: calls, events and lines", () => {
  it("answers hello, terminal and machine calls with hc's shapes", async () => {
    const s = scene({ version: "0.1.17", features: FEATURES_0_1_17, methods: ["hello", "terminal.list"] });
    expect(await s.control.hello()).toMatchObject({ version: "0.1.17", features: FEATURES_0_1_17, methods: ["hello", "terminal.list"] });
    await expect(s.control.call("terminal.get", { terminal: "t1" })).rejects.toMatchObject({ kind: "unknown_method" });

    const full = scene();
    const hc = full.control;
    const t = await full.run({ labels: { x: "1" } });
    expect(await hc.call("terminal.get", { terminal: t })).toMatchObject({ address: t, cols: 200, rows: 120, state: "live", labels: { x: "1" } });
    await expect(hc.call("terminal.get", { terminal: "t99" })).rejects.toMatchObject({ kind: "not_found" });
    expect(await hc.call("terminal.label", { terminal: t, labels: { y: "2", x: "" } })).toMatchObject({ labels: { y: "2" } });
    await expect(hc.call("terminal.rm", { terminal: t })).rejects.toMatchObject({ kind: "live" });
    expect(await hc.call("terminal.kill", { terminal: t })).toMatchObject({ state: "finished", reason: "killed" });
    expect(await hc.call("terminal.list", {})).toEqual({ terminals: [], hidden_finished: 1, machines: [] });
    expect((await hc.call("terminal.list", { all: true })).terminals.map((r) => r.address)).toEqual([t]);
    await expect(hc.call("terminal.attach", { terminal: t, cols: 80, rows: 24 })).rejects.toMatchObject({ kind: "finished" });
    expect(await hc.call("terminal.rm", { terminal: t })).toEqual({ removed: t });
    expect(await hc.call("machine.list", {})).toEqual({ machines: [] });
    await expect(hc.call("terminal.run", { argv: ["sh"], on: "nowhere" })).rejects.toMatchObject({ kind: "machine_unknown" });
    expect(full.core.events(t)).toEqual(["created", "labels", "finished", "removed"]);
    expect(full.core.events(null)).toEqual([]);
  });

  it("answers an unknown method and a malformed frame with hc's errors, and ends the line on an oversized one", async () => {
    const core = new FakeHcCore();
    const transport = core.transport();
    const replies: Record<string, unknown>[] = [];
    const closes: number[] = [];
    const read = makeFrameReader((f) => {
      if (f.channel === 0) replies.push(JSON.parse(Buffer.from(f.payload).toString()));
      else if (f.kind === FRAME_CLOSE) closes.push(f.channel);
    }, () => {});
    let ended = false;
    void (async () => {
      const reader = transport.readable.getReader();
      let framed = false;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) { ended = true; return; }
        let bytes = value;
        if (!framed) {
          const at = bytes.indexOf(0x0a);
          if (at === -1) continue;
          framed = true;
          bytes = bytes.subarray(at + 1);
        }
        read(bytes);
      }
    })();
    const sendRpc = (id: number, method: string, params: Record<string, unknown> = {}) =>
      transport.write(encodeFrame(0, FRAME_DATA, JSON.stringify({ jsonrpc: "2.0", id, method, params })));
    transport.write(new TextEncoder().encode(`${JSON.stringify({ jsonrpc: "2.0", id: 0, method: "hello", params: { generation: 1, framed: true } })}\n`));
    sendRpc(1, "no.such");
    transport.write(encodeFrame(0, FRAME_DATA, "this is not json"));
    sendRpc(2, "terminal.get");
    transport.write(encodeFrame(9, FRAME_DATA, "stray"));
    transport.write(encodeFrame(9, FRAME_CLOSE, new Uint8Array(0)));
    sendRpc(3, "terminal.list");
    await waitUntil("four replies", () => replies.length === 4);
    expect(closes).toEqual([9]);
    expect(replies.map((r) => r["error"])).toEqual([
      expect.objectContaining({ code: -32601, data: expect.objectContaining({ kind: "unknown_method" }) }),
      expect.objectContaining({ code: -32700, data: expect.objectContaining({ kind: "parse_error" }) }),
      expect.objectContaining({ code: -32602, data: expect.objectContaining({ kind: "invalid_params" }) }),
      undefined,
    ]);
    expect(replies[1]!["id"]).toBeNull();
    const invalidErr = (id: number | null) => ({ error: { code: -32600, data: { hint: "see `hc schema`", kind: "invalid_request" }, message: "missing method" }, id, jsonrpc: "2.0" });
    const malformed: [string, number | null][] = [["null", null], ["42", null], ["[]", null], ["{}", null], ["{\"id\":7}", 7], ["{\"id\":7,\"method\":5}", 7], ["\"x\"", null]];
    for (const [input] of malformed) transport.write(encodeFrame(0, FRAME_DATA, input));
    await waitUntil("an answer to every malformed call", () => replies.length === 4 + malformed.length);
    expect(replies.slice(4)).toEqual(malformed.map(([, id]) => invalidErr(id)));
    expect(ended).toBe(false);
    const plain = core.transport();
    const answer = plain.readable.getReader().read();
    plain.write(new TextEncoder().encode("null\n"));
    expect(JSON.parse(Buffer.from((await answer).value!).toString())).toEqual(invalidErr(null));
    const header = new Uint8Array(9);
    new DataView(header.buffer).setUint32(5, 17 * 1024 * 1024, true);
    transport.write(header);
    await waitUntil("the line to end", () => ended);
  });

  it("streams events with seq, injects missed, heartbeats and doc events, and restarts seq after an EOF", async () => {
    const s = scene();
    const t = await s.run();
    const notes: { method: string; params: Record<string, unknown> }[] = [];
    let lost: Record<string, unknown> | null | undefined;
    let pending = "";
    const subscribed = await s.control.open("events.subscribe", {}, {
      onData: (payload) => {
        pending += Buffer.from(payload).toString();
        for (let at = pending.indexOf("\n"); at !== -1; at = pending.indexOf("\n")) {
          notes.push(JSON.parse(pending.slice(0, at)));
          pending = pending.slice(at + 1);
        }
        s.wake();
      },
      onClose: (reason) => { lost = reason; s.wake(); },
    });
    expect(subscribed.result).toMatchObject({ seq: 1, terminals: [expect.objectContaining({ address: t })] });
    s.core.emit("size", t, { cols: 1, rows: 1 });
    s.core.heartbeat();
    s.core.missed();
    s.core.emit("doc", null, { name: "ovis-layout", version: 7 });
    s.core.remove(t);
    await s.until("five notifications", () => notes.length === 5);
    expect(notes.map((n) => `${n.method} ${String(n.params["seq"])} ${String(n.params["type"] ?? "")}`)).toEqual(["event 2 size", "heartbeat 2 ", "missed 2 ", "event 3 doc", "event 4 removed"]);
    const filtered: string[] = [];
    await s.control.open("events.subscribe", { terminal: "t9" }, { onData: (p) => filtered.push(Buffer.from(p).toString()), onClose: () => {} });
    s.core.emit("doc", null, { name: "ovis-layout", version: 8 });
    await s.until("the doc event", () => notes.length === 6);
    expect(filtered).toEqual([]);
    s.core.restart();
    await s.until("the stream to end", () => lost !== undefined);
    expect(lost).toEqual({ reason: "connection_lost" });
    expect((await s.control.open("events.subscribe", {}, QUIET)).result.seq).toBe(0);
  });

  it("speaks the same protocol over a unix socket", async () => {
    await withTempDir("ovis-fk-", async (dir) => {
      const core = new FakeHcCore();
      const sock = join(dir, "hc.sock");
      const server = await core.listen(sock);
      cleanups.push(() => { void server.close(); });
      const transport = await connectCoreSocket(sock);
      const hc = new HcConnection(() => transport);
      cleanups.push(() => hc.close());
      expect((await hc.hello()).version).toBe("0.1.18");
      const { address } = await hc.call("terminal.run", { argv: ["sh"] });
      let bytes = "";
      const { channel } = await hc.open("terminal.attach", { terminal: address, cols: 90, rows: 30, resumed: true }, {
        onData: (p) => { bytes += Buffer.from(p).toString("latin1"); },
        onClose: () => {},
      });
      channel.write("hi");
      await waitUntil("input or paint over the socket", () => core.program(address).receivedHex() === hex("hi") && bytes.includes("\x1b[?9001l"));
      expect(core.size(address)).toBe("90x30");
    });
  });
});
