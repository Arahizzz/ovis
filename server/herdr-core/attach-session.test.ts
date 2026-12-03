import { describe, expect, it } from "bun:test";
import { TERMINAL_HISTORY_LINES } from "../../shared/terminal-flow.ts";
import { CoreAttachSession } from "./attach-session.ts";
import { encodeFrame, FRAME_AUTOMATIC_INPUT, FRAME_CLOSE, FRAME_CREDIT, FRAME_DATA, FRAME_FACTS, FRAME_FOCUS, FRAME_RESIZE, type Frame, HcConnection, type HcTransport, makeFrameReader } from "./connection.ts";

const CHANNEL = 7;
const ASKED = "\x1b[?1004h\x1b]10;?\x1b\\\x1b]11;?\x1b\\\x1b]12;?\x1b\\\x1b[16t\x1b[c";
const ASKED_AGAIN = ASKED.slice("\x1b[?1004h".length);
const CLEARED = "\x1b[?1049l\x1b[3J\x1b[H\x1b[2J";
const decodeOne = (f: Frame) => new TextDecoder().decode(f.payload);
const decode = (frames: Frame[]) => frames.map(decodeOne);

class FakeCore implements HcTransport {
  readonly readable: ReadableStream<Uint8Array>;
  readonly exited = Promise.withResolvers<unknown>().promise;
  readonly sent: Frame[] = [];
  killed = false;
  attachParams: Record<string, unknown> | null = null;
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private plain = true;
  private answered = Promise.withResolvers<void>();
  private waiters: (() => void)[] = [];
  private readonly frames = makeFrameReader((f) => this.onFrame(f), () => {});
  private heldReply: (() => void) | null = null;

  constructor(private readonly options: { paintFirst?: string; holdReply?: boolean; answerClose?: boolean; features?: readonly string[]; confirmAutomatic?: boolean } = {}) {
    this.readable = new ReadableStream({ start: (c) => { this.controller = c; } });
  }
  get attached(): Promise<void> { return this.answered.promise; }
  kill(): void { this.killed = true; }
  output(text: string): void { this.controller.enqueue(encodeFrame(CHANNEL, FRAME_DATA, text)); }
  end(reason: Record<string, unknown>): void { this.controller.enqueue(encodeFrame(CHANNEL, FRAME_CLOSE, JSON.stringify(reason))); }
  of(kind: number): Frame[] { return this.sent.filter((f) => f.channel === CHANNEL && f.kind === kind); }
  reply(): void { this.heldReply?.(); }

  write(bytes: Uint8Array): void {
    if (this.plain) {
      this.plain = false;
      this.controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ id: 0, jsonrpc: "2.0", result: { generation: 1, framed: true, version: "0.1.14", core: { id: "c1", name: "lab" }, features: this.options.features ?? ["framed", "attach"] } })}\n`));
      return;
    }
    this.frames(bytes);
  }
  until(kind: number, count: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const check = () => { if (this.of(kind).length >= count) { resolve(); return true; } return false; };
    if (!check()) this.waiters.push(() => { check(); });
    return promise;
  }
  private onFrame(frame: Frame): void {
    if (frame.channel !== 0) {
      this.sent.push(frame);
      if (frame.kind === FRAME_CLOSE && this.options.answerClose !== false) this.controller.enqueue(encodeFrame(frame.channel, FRAME_CLOSE, new Uint8Array(0)));
      for (const w of this.waiters) w();
      return;
    }
    const msg = JSON.parse(decodeOne(frame)) as { id: number; method: string; params: Record<string, unknown> };
    if (msg.method !== "terminal.attach") return;
    this.attachParams = msg.params;
    if (this.options.paintFirst) this.output(this.options.paintFirst);
    const reply = () => {
      this.controller.enqueue(encodeFrame(0, FRAME_DATA, JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { channel: CHANNEL, ...(this.options.confirmAutomatic ? { automatic_input: true } : {}) } })));
      queueMicrotask(() => this.answered.resolve());
    };
    if (this.options.holdReply) { this.heldReply = reply; this.controller.enqueue(encodeFrame(0, FRAME_DATA, JSON.stringify({ jsonrpc: "2.0", method: "heartbeat", params: { seq: 1 } }))); }
    else reply();
  }
}

type CoreOpts = ConstructorParameters<typeof FakeCore>[0];
function attach(onData: (data: string) => void = () => {}, options: CoreOpts = {}, onPaintEnd: () => void = () => {}) {
  const core = new FakeCore(options), exits: (number | null)[] = [], exited = Promise.withResolvers<void>();
  const session = new CoreAttachSession({ hc: new HcConnection(() => core), terminal: "t3", cols: 80, rows: 24, onData, onPaintEnd, onExit: (c) => { exits.push(c); exited.resolve(); } });
  return { core, session, exits, exited: exited.promise };
}

async function withWatching(fn: (ctx: ReturnType<typeof attach> & { seen: string[]; emitAndWait: (f: string[], w?: string) => Promise<void>; program: (...f: string[]) => Promise<void>; typed: () => string[] }) => Promise<void>) {
  const seen: string[] = [], next = { want: ASKED, hit: Promise.withResolvers<void>() };
  const attached = attach((data) => { seen.push(data); if (next.want && seen.join("").includes(next.want)) next.hit.resolve(); });
  await next.hit.promise;
  const emitAndWait = async (frames: string[], want = frames.join("")) => {
    next.want = want; next.hit = Promise.withResolvers<void>();
    for (const f of frames) attached.core.output(f);
    await next.hit.promise;
  };
  try { await fn({ ...attached, seen, emitAndWait, program: (...f) => emitAndWait(f), typed: () => decode(attached.core.of(FRAME_DATA)) }); }
  finally { attached.session.kill(); }
}

describe("CoreAttachSession", () => {
  it("attaches at the viewer's grid with its history, and types what was written before hc answered, in order", async () => {
    const { core, session } = attach();
    session.write("a"); session.write("b");
    await core.until(FRAME_DATA, 2);
    expect([core.attachParams, decode(core.of(FRAME_DATA))]).toEqual([{ terminal: "t3", cols: 80, rows: 24, history: TERMINAL_HISTORY_LINES }, ["a", "b"]]);
  });

  it("sends a resize, even one before hc answered, as hc's RESIZE frame, and nothing for winch", async () => {
    const { core, session } = attach();
    session.resize(100, 30); await core.until(FRAME_RESIZE, 1);
    session.winch(); session.write("x"); await core.until(FRAME_DATA, 1);
    expect(core.of(FRAME_RESIZE).map((f) => { const v = new DataView(f.payload.buffer, f.payload.byteOffset, 4); return [v.getUint16(0, true), v.getUint16(2, true)]; })).toEqual([[100, 30]]);
  });

  it("credits what it took, holds the credit while paused, and pays it on resume", async () => {
    const seen: string[] = []; let next = Promise.withResolvers<void>();
    const { core, session } = attach((d) => { seen.push(d); next.resolve(); });
    await core.attached;
    const credited = () => core.of(FRAME_CREDIT).map((f) => new DataView(f.payload.buffer, f.payload.byteOffset, 4).getUint32(0, true));
    const take = async (text: string) => { next = Promise.withResolvers<void>(); core.output(text); await next.promise; };
    await take("hello"); expect(credited()).toEqual([5]);
    session.pause(); await take("held"); expect(credited()).toEqual([5]);
    session.resume();
    expect([credited(), seen.join("").replace(ASKED, "")]).toEqual([[5, 4], `${CLEARED}helloheld`]);
  });

  it("ends with the program's exit code when hc closes the stream", async () => {
    const { core, session, exits, exited } = attach();
    await core.attached; core.end({ reason: "exited", exit_code: 3, signal: null }); await exited;
    expect([exits, session.write("x")]).toEqual([[3], false]);
  });

  it("hears a first paint that hc sent before its reply to the attach, after erasing the viewer's scrollback once", async () => {
    const seen: string[] = [], painted = Promise.withResolvers<void>();
    const { core } = attach((d) => { seen.push(d); painted.resolve(); }, { paintFirst: "first screen" });
    await core.attached; await painted.promise;
    expect(seen.join("")).toBe(`${CLEARED}first screen`);
    await core.until(FRAME_CREDIT, 1);
  });

  it("settles exited only once hc answered the detach, so a next attach cannot overlap it", async () => {
    const { core, session, exits } = attach(() => {}, { answerClose: false });
    await core.attached; session.write("x"); await core.until(FRAME_DATA, 1);
    session.kill(); await core.until(FRAME_CLOSE, 1);
    let settled = false; void session.exited.then(() => { settled = true; });
    await Promise.resolve();
    expect([settled, exits]).toEqual([false, []]);
    core.end({}); await session.exited;
    expect(exits).toEqual([null]);
  });

  it("ends the line when hc never answers the detach, so a next attach cannot overlap the old viewer (#4488)", async () => {
    const core = new FakeCore({ answerClose: false }), ends: string[] = [];
    const session = new CoreAttachSession({ hc: new HcConnection(() => core, { timeoutMs: 50, onEnd: (k) => { ends.push(k); } }), terminal: "t3", cols: 80, rows: 24, onData: () => {}, onPaintEnd: () => {}, onExit: () => {} });
    await core.attached; session.kill(); await session.exited;
    expect([ends, core.killed]).toEqual([["timeout"], true]);
  });

  it("lets the stream go on kill, once, with no exit code, even when killed before hc answered", async () => {
    const { core, session, exits } = attach();
    session.kill(); session.kill(); await session.exited;
    await core.until(FRAME_CLOSE, 1);
    expect([exits, core.of(FRAME_CLOSE).length, session.write("x")]).toEqual([[null], 1, false]);
  });

  it("asks the viewers' terminal what it looks like once attached, and tells hc what it answered", () => withWatching(async ({ core, session }) => {
    session.write("\x1b]10;rgb:eeee/eeee/eeee\x1b\\\x1b]11;rgb:1818/1818/1818\x07\x1b[6;17;9t\x1b[?62;22ca");
    await core.until(FRAME_DATA, 1);
    expect([decode(core.of(FRAME_DATA)), core.of(FRAME_FACTS).map((f) => JSON.parse(decodeOne(f)))]).toEqual([["a"], [{ fg: "#eeeeee", bg: "#181818", cell: [9, 17] }]]);
    session.write("\x1b]11;rgb:1818/1818/1818\x07b"); await core.until(FRAME_DATA, 2);
    expect(core.of(FRAME_FACTS)).toHaveLength(1);
  }));

  it("turns focus reports into hc's FOCUS, asks again on focus, and keeps focus reports on", () => withWatching(async ({ core, session, seen, emitAndWait }) => {
    session.write("\x1b[O\x1b[I"); await core.until(FRAME_FOCUS, 2);
    expect([core.of(FRAME_FOCUS).map((f) => f.payload[0]), core.of(FRAME_DATA).length, seen.join("").split(ASKED).length, seen.join("").split(ASKED_AGAIN).length]).toEqual([[0, 1], 0, 2, 3]);
    await emitAndWait(["off\x1b[?1004l"], "off\x1b[?1004l\x1b[?1004h");
    const marker = "\x1b[?9001l";
    for (let split = 1; split < marker.length; split++) {
      const start = seen.length;
      await emitAndWait([`\x18\x1b[!p\x1b[?1004lbody${marker.slice(0, split)}`, `${marker.slice(split)}END_${split}`], `END_${split}`);
      expect(seen.slice(start).join("")).toContain(`${marker}END_${split}`);
    }
  }));

  it("tells the end of hc's first paint once, right after the bytes that close it with the 9001 mark, though a frame splits the mark", async () => {
    const events: string[] = [], live = Promise.withResolvers<void>();
    const { core, session } = attach((d) => { if (d !== ASKED) events.push(d); if (d.endsWith("live 2")) live.resolve(); }, {}, () => events.push("END"));
    for (const chunk of ["\x18history\r\nscreen\x1b[0m\x1b[?9001", "hprompt", "live 1\x1b[?9001l", "live 2"]) core.output(chunk);
    await live.promise;
    expect(events).toEqual([`${CLEARED}\x18history\r\nscreen\x1b[0m\x1b[?9001`, "hprompt", "END", "live 1\x1b[?9001l", "live 2"]);
    session.kill();
  });

  it("asks the viewer's terminal again only once hc's stream is between sequences, never inside one a frame cut", () => withWatching(async ({ session, seen, emitAndWait }) => {
    for (const [cut, rest] of [["Label:\x1b[", "31mRED"], ["title\x1b]2;a", "b\x1b\\done"], ["osc\x1b]2;x\x1b", "\\end"]] as const) {
      await emitAndWait([cut]); session.write("\x1b[I"); await emitAndWait([rest]);
      expect(seen.join("")).toEndWith(cut + rest + ASKED_AGAIN);
    }
  }));

  it("types a lone cursor key in the cursor mode hc's stream last set, not the one the viewer's terminal still believed in", () => withWatching(async ({ core, session, program, typed }) => {
    await program("less\x1b[?", "1h"); session.write("\x1b[A"); session.write("\x1b[H");
    await program("\x1b[?1004:1l"); for (const i of ["\x1b[B", "\x1b[1;5A", "\x1b[A\r"]) session.write(i);
    await program("\x1b[?1l$ "); session.write("\x1bOA");
    await core.until(FRAME_DATA, 6);
    expect(typed()).toEqual(["\x1bOA", "\x1bOH", "\x1bOB", "\x1b[1;5A", "\x1b[A\r", "\x1b[A"]);
  }));

  it("puts cursor keys back in normal mode on a terminal reset, and reads a mode list split anywhere or zero-padded", () => withWatching(async ({ core, session, program, typed }) => {
    for (const [frames, key] of [[["\x1b[?1h", "\x1bc$ "], "\x1b[A"], [["\x1b[?1h", "\x1b[!p$ "], "\x1b[H"], [["x\x1b[?1000;1006;1015;", "1", "h"], "\x1b[A"], [["\x1b[?0", "01l"], "\x1bOB"], [["\x1b[?01h"], "\x1b[F"]] as const) {
      await program(...frames); session.write(key);
    }
    await core.until(FRAME_DATA, 5);
    expect(typed()).toEqual(["\x1b[A", "\x1b[H", "\x1bOA", "\x1b[B", "\x1bOF"]);
  }));

  it("does not keep asking viewers whose terminal answers every focus-reports switch with a focus-in (#2815)", async () => {
    const answers: string[] = [], asked = Promise.withResolvers<void>();
    const { session } = attach((d) => { for (const _ of d.matchAll(/\x1b\[\?1004h/g)) answers.push("\x1b[I", "\x1b[I"); if (d.includes(ASKED)) asked.resolve(); });
    await asked.promise;
    let rounds = 0;
    while (answers.length > 0 && rounds < 10) { for (const a of answers.splice(0)) session.write(a); rounds++; }
    expect([answers, rounds]).toEqual([[], 1]);
    session.kill();
  });
});

describe("HcConnection streams", () => {
  it("tells hc to end a stream whose attach call already gave up waiting", async () => {
    const core = new FakeCore({ holdReply: true }), hc = new HcConnection(() => core);
    await expect(hc.open("terminal.attach", { terminal: "t3", cols: 80, rows: 24 }, { onData: () => {}, onClose: () => {} }, 50)).rejects.toMatchObject({ kind: "timeout" });
    core.reply(); await core.until(FRAME_CLOSE, 1);
    expect(core.of(FRAME_CLOSE)).toHaveLength(1);
    hc.close();
  });
});

describe("CoreAttachSession, automatic input", () => {
  const REPLY = "\x1b[5;10R";

  it("sends the viewer terminal's own replies as AUTOMATIC_INPUT once hello named it and the attach confirmed it", async () => {
    const { core, session } = attach(() => {}, { features: ["framed", "attach", "automatic_input"], confirmAutomatic: true });
    await core.attached; session.write(REPLY, true); session.write("ls\r");
    await Promise.all([core.until(FRAME_DATA, 1), core.until(FRAME_AUTOMATIC_INPUT, 1)]);
    expect([decode(core.of(FRAME_AUTOMATIC_INPUT)), decode(core.of(FRAME_DATA))]).toEqual([[REPLY], ["ls\r"]]);
    session.kill();
  });

  it("keeps a reply written before hc answered the attach automatic, in its place", async () => {
    const { core, session } = attach(() => {}, { features: ["automatic_input"], confirmAutomatic: true });
    session.write("a"); session.write(REPLY, true); session.write("b");
    await Promise.all([core.until(FRAME_DATA, 2), core.until(FRAME_AUTOMATIC_INPUT, 1)]);
    expect(core.sent.filter((f) => f.kind === FRAME_DATA || f.kind === FRAME_AUTOMATIC_INPUT).map((f) => [f.kind, decodeOne(f)])).toEqual([[FRAME_DATA, "a"], [FRAME_AUTOMATIC_INPUT, REPLY], [FRAME_DATA, "b"]]);
    session.kill();
  });

  it("types text that is no terminal reply as DATA, even tagged automatic by the client", async () => {
    const { core, session } = attach(() => {}, { features: ["automatic_input"], confirmAutomatic: true });
    await core.attached; session.write("rm -rf ~/x\r", true); session.write("\x1b[A\r", true);
    await core.until(FRAME_DATA, 2);
    expect([decode(core.of(FRAME_DATA)), core.of(FRAME_AUTOMATIC_INPUT)]).toEqual([["rm -rf ~/x\r", "\x1b[A\r"], []]);
    session.kill();
  });

  it.each([["hello does not name it", { confirmAutomatic: true }], ["the attach does not confirm it", { features: ["automatic_input"] }]] as const)(
    "types a reply as DATA, as before, when %s",
    async (_label, options) => {
      const { core, session } = attach(() => {}, options);
      await core.attached; session.write(REPLY, true); await core.until(FRAME_DATA, 1);
      expect([decode(core.of(FRAME_DATA)), core.of(FRAME_AUTOMATIC_INPUT)]).toEqual([[REPLY], []]);
      session.kill();
    },
  );
});
