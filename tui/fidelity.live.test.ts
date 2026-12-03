import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readdirSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import { IsolatedCore, stoppedCleanly } from "../scripts/test-hc.ts";
import { AUTOMATIC_INPUT_FEATURE, FRAME_AUTOMATIC_INPUT, FRAME_DATA, FRAME_FOCUS, FRAME_RESIZE } from "../server/herdr-core/connection.ts";
import { MAX_OSC52_BYTES } from "../shared/osc52.ts";
import { fresh, HOST_ANSWERS, RESTORE, visibleGrid } from "./testing/entry-pty.ts";
import { detach, fidelityScene, livePane } from "./testing/fidelity-scene.ts";
import { keyBytes } from "./testing/keys.ts";
import { gridText, hostCursorReport, screenOutput, stopAllPtyRuns, type SupervisedRun } from "./testing/pty.ts";

const bin = process.env["OVIS_TEST_HC_BIN"];
const grids = process.env["OVIS_TEST_ENTRY_GRIDS"] === "1";
const TIMEOUT = 60_000;
const CSI = "\x1b[";
const [BEGIN_FRAME, END_FRAME, CD] = [`${CSI}?2026h`, `${CSI}?2026l`, `${CSI}97;6u`];
const PASTE = `${CSI}200~one\ntwo\nthree${CSI}201~`;
const DISPLAY_ANSWERS = [
  ...HOST_ANSWERS, ["\x1b]10;?\x1b\\", "\x1b]10;rgb:1212/3434/5656\x1b\\"],
  ["\x1b]11;?\x1b\\", "\x1b]11;rgb:abab/cdcd/efef\x1b\\"], ["\x1b[16t", "\x1b[6;20;9t"],
] as const;
const asText = (b: Uint8Array) => Buffer.from(b).toString("latin1");
const click = (col: number, row: number) => keyBytes(`click@${col}:${row}`);
const action = async (run: SupervisedRun, bytes: string) => { const from = run.output().length; run.type(bytes); await fresh(run, from, END_FRAME); };
const painted = async (run: SupervisedRun, from: number, marker: string) => { await fresh(run, from, marker); await fresh(run, run.output().indexOf(marker, from) + marker.length, END_FRAME); };
const changeView = async (run: SupervisedRun, bytes: string, marker: string) => { const from = run.output().length; run.type(bytes); await painted(run, from, marker); };
const dump = async (run: SupervisedRun, name: string, cols = 100, rows = 30) => { const g = await visibleGrid(run, cols, rows); if (grids) console.log(`\n${name} (${cols}x${rows})\n${g}`); return g; };

async function until<T>(read: () => Promise<T>, matches: (value: T) => boolean): Promise<T> {
  const deadline = performance.now() + 5_000;
  for (;;) {
    const value = await read();
    if (matches(value) || performance.now() >= deadline) return value;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

async function gridAfter(run: SupervisedRun, from: number, cols: number, rows: number, matches: (grid: string) => boolean): Promise<string> {
  for (;;) {
    await fresh(run, from, BEGIN_FRAME);
    const start = run.output().indexOf(BEGIN_FRAME, from) + BEGIN_FRAME.length;
    await fresh(run, start, END_FRAME);
    const output = run.output();
    from = output.indexOf(END_FRAME, start) + END_FRAME.length;
    const grid = await gridText(screenOutput(output.slice(0, from)), cols, rows);
    if (matches(grid)) return grid;
  }
}

describe.skipIf(!bin || process.platform === "win32")("terminal fidelity through the real Ovis launcher", () => {
  let scene: Awaited<ReturnType<typeof fidelityScene>>;
  let core: IsolatedCore | undefined;
  let returnedCore: IsolatedCore | undefined;
  let closeScene: (() => Promise<void>) | undefined;
  let ending: Promise<void> | undefined;
  const stop = () => (ending ??= (async () => {
    await stopAllPtyRuns();
    await closeScene?.();
    for (const started of [returnedCore, core]) if (started) {
      const report = await started.stop();
      if (grids) console.log(`cleanup ${JSON.stringify(report)}`);
      expect(stoppedCleanly(report)).toBe(true);
    }
  })());
  const handlers = (["SIGTERM", "SIGINT", "SIGHUP"] as const).map((s) => [s, () => { void stop().finally(() => process.exit(128 + constants.signals[s])); }] as const);
  for (const [s, h] of handlers) process.once(s, h);
  beforeEach(async () => {
    if (!bin) throw new Error("requires an isolated hc binary");
    ending = closeScene = returnedCore = undefined;
    core = new IsolatedCore(bin);
    await core.start();
    scene = await fidelityScene(core);
    closeScene = scene.close;
  }, TIMEOUT);
  afterEach(stop, TIMEOUT);
  afterAll(() => { for (const [s, h] of handlers) process.off(s, h); });

  const wireText = (kind: number, from = 0) => scene.wire.frames.slice(from).filter((f) => f.kind === kind).map((f) => asText(f.payload));
  const open = async (name: string, init = "", cols = 100, rows = 30) => {
    const pane = await scene.seed(name, init);
    const run = scene.screen({}, cols, rows);
    await livePane(run, pane.name);
    return { pane, run };
  };
  const openPair = async (a: string, b: string, initA = "") => {
    const [left, right] = [await scene.seed(a, initA), await scene.seed(b)];
    const run = scene.screen();
    await livePane(run, left.name);
    await run.until(`${b}-READY`);
    return { left, right, run };
  };
  const waitGridWhile = async (run: SupervisedRun, pred: (g: string) => boolean, what: string) => {
    for (let g = await gridText(run.output(), 100, 30); pred(g); g = await gridText(run.output(), 100, 30)) {
      await run.until(new RegExp(`^[\\s\\S]{${run.output().length + 1}}`), what);
    }
  };

  it("K1: kitty flags and ctrl+shift+a stay per pane across switches and flag pop", async () => {
    const { left, right, run } = await openPair("LEFT", "RIGHT", `${CSI}>1u`);
    run.type(CD);
    expect(asText(await left.received(CD.length))).toBe(CD);
    await action(run, "\x02l");
    run.type(CD);
    expect(asText(await right.received(1))).toBe("\x01");
    await action(run, "\x02h");
    run.type(CD);
    expect(asText(await left.received(CD.length * 2))).toBe(CD + CD);
    const before = run.output().length;
    left.emit(`${CSI}<u`, "FLAGS-POPPED");
    await fresh(run, before, "FLAGS-POPPED");
    run.type(CD);
    expect(asText(await left.received(CD.length * 2 + 1))).toBe(`${CD}${CD}\x01`);
    left.emit(`${CSI}>1u`, "FLAGS-PUSHED-AGAIN");
    await run.until("FLAGS-PUSHED-AGAIN");
    left.finish();
    await waitGridWhile(run, (g) => g.includes("┌ LEFT "), "the left pane gone");
    await action(run, "\x02l");
    const reattaching = /sized by another viewer|closing stream|opening terminal|loading screen/;
    await waitGridWhile(run, (g) => reattaching.test(g.split("\n")[0]!), "the right pane live at its new size");
    run.type(CD);
    expect([asText(await right.received(2)), await detach(run)]).toEqual(["\x01\x01", 0]);
  }, TIMEOUT);

  it("K2: legacy keys and double ESC reach a plain pane verbatim", async () => {
    const { pane, run } = await open("LEGACY");
    run.type(CD + "\x1ba\x1b");
    expect(asText(await pane.received(4))).toBe("\x01\x1ba\x1b");
    run.type("\x1b\x1b");
    expect([asText(await pane.received(6)), await detach(run)]).toEqual(["\x01\x1ba\x1b\x1b\x1b", 0]);
  }, TIMEOUT);

  it("K4: prefix ladder, doubled prefix, cancel, unbound, and lock", async () => {
    const { pane, run } = await open("KEYS");
    await changeView(run, "\x02?", "Keyboard Shortcuts");
    expect(await dump(run, "K4 help at 100x30")).toContain("esc close");
    await changeView(run, "\x1b", `${CSI}?25h`);
    run.type("\x02\x02");
    expect(asText(await pane.received(1))).toBe("\x02");
    await changeView(run, "\x02", "PREFIX");
    await changeView(run, "\x1b", `${CSI}?25h`);
    run.type("\x02~z");
    expect(asText(await pane.received(2))).toBe("\x02z");
    await changeView(run, `${CSI}103;7u`, "LOCKED");
    run.type("\x02q");
    expect(asText(await pane.received(4))).toBe("\x02z\x02q");
    await changeView(run, `${CSI}103;7u`, `${CSI}?25h`);
    expect(await detach(run)).toBe(0);
  }, TIMEOUT);

  it.each([
    ["P1: bracketed paste", "BRACKETED", `${CSI}?2004h`, PASTE.slice(0, PASTE.lastIndexOf("\x1b")), PASTE.slice(PASTE.lastIndexOf("\x1b")), "INCOMPLETE", PASTE],
    ["P2: legacy paste with partial end marker", "PLAIN", "", `${CSI}200~one\ntwo${CSI}201`, `x\nthree${CSI}201~`, "FALSE-END", "one\rtwo [201x\rthree"],
  ] as const)("%s", async (_name, label, init, part1, part2, fence, expected) => {
    const { pane, run } = await open(label, init);
    run.type(part1);
    pane.emit("", fence);
    await run.until(fence);
    expect(pane.input()).toHaveLength(0);
    run.type(part2);
    expect([asText(await pane.received(expected.length)), wireText(FRAME_DATA), await detach(run)]).toEqual([expected, [expected], 0]);
  }, TIMEOUT);

  it("M1: mouse-mode clicks use pane cells; shift drag and mouse-off selection/scroll stay local", async () => {
    const { pane, run } = await open("SELECT", `${CSI}?1000h${CSI}?1006h`);
    run.type(click(31, 4));
    const expected = "\x1b[<0;6;4M\x1b[<0;6;4m";
    expect(asText(await pane.received(expected.length))).toBe(expected);
    await changeView(run, click(22, 14), " reload config ");
    expect(pane.input()).toHaveLength(expected.length);
    await changeView(run, "\x1b", `${CSI}?25h`);
    run.type(["shift+press@26:1", "shift+drag@37:1", "shift+release@37:1"].map(keyBytes).join(""));
    await run.until(`\x1b]52;c;${Buffer.from("SELECT-READY").toString("base64")}\x1b\\`);
    expect(asText(pane.input())).toBe(expected);
    const history = run.output().length;
    pane.emit(`${CSI}?1000l${CSI}?1006l\r\n${Array.from({ length: 65 }, (_, i) => `HISTORY-${i}\r\n`).join("")}LOCAL-SELECT`);
    await painted(run, history, "LOCAL-SELECT");
    const lines = (await dump(run, "M1 local mouse")).split("\n");
    const row = lines.findIndex((l) => l.includes("LOCAL-SELECT"));
    const col = lines[row]?.indexOf("LOCAL-SELECT") ?? -1;
    expect([row > 2, col > 0]).toEqual([true, true]);
    const before = run.output().length;
    run.type([`press@${col}:${row}`, `drag@${col + 11}:${row}`, `release@${col + 11}:${row}`].map(keyBytes).join(""));
    await fresh(run, before, `\x1b]52;c;${Buffer.from("LOCAL-SELECT").toString("base64")}\x1b\\`);
    const wheel = run.output().length;
    run.type(keyBytes(`wheelup@${col}:${row}`));
    const scrolled = await gridAfter(run, wheel, 100, 30, (g) => g.split("\n")[row]?.includes("HISTORY-62") === true);
    expect(scrolled).not.toContain("LOCAL-SELECT");
    run.type("x");
    expect([asText(await pane.received(expected.length + 1)), await detach(run)]).toEqual([expected + "x", 0]);
  }, TIMEOUT);

  it("M2: 0.1.18 sends automatic focus; 0.1.17 delays focus-in to a key and sends FOCUS 0 on tab hide", async () => {
    const modern = (await scene.hc.hello()).features.includes(AUTOMATIC_INPUT_FEATURE);
    const { left, run } = await openPair("FOCUS", "NEIGHBOR", `${CSI}?1004h`);
    await scene.seed("OTHER", "", "two");
    const size = await left.nextSize();
    if (modern) {
      expect(asText(await left.received(3))).toBe(`${CSI}I`);
      await action(run, "\x02l");
      await action(run, "\x02h");
      expect([asText(await left.received(9)), wireText(FRAME_AUTOMATIC_INPUT), await left.nextSize()]).toEqual([`${CSI}I${CSI}O${CSI}I`, [`${CSI}I`, `${CSI}O`, `${CSI}I`], size]);
    } else {
      await action(run, "\x02l");
      await action(run, "\x02h");
      expect(left.input()).toHaveLength(0);
      run.type("x");
      expect(asText(await left.received(4))).toBe(`${CSI}Ix`);
      run.type("\x022");
      await run.until("OTHER-READY");
      expect([asText(await left.received(7)), scene.wire.frames.filter((f) => f.kind === FRAME_FOCUS).map((f) => [...f.payload])]).toEqual([`${CSI}Ix${CSI}O`, [[1], [0]]]);
    }
    expect(await detach(run)).toBe(0);
  }, TIMEOUT);

  it("M3 & O1: background pane isolation and clipboard OSC 52 size cap / read block", async () => {
    const { left, right, run } = await openPair("FOREGROUND", "BACKGROUND");
    const before = run.output().length;
    right.emit("\x1b]2;BACKGROUND-TITLE\x1b\\\x07\x1b[6 q\x1b]9;TOAST9\x1b\\\x1b]99;i=probe;TOAST99\x1b\\\x1b]777;notify;PROBE;TOAST777\x1b\\", "BACKGROUND-CHANGED");
    await fresh(run, before, "BACKGROUND-CHANGED");
    await fresh(run, before, END_FRAME);
    expect(run.output().slice(before)).not.toMatch(/BACKGROUND-TITLE|TOAST(?:9|99|777)|\x07|\x1b\[6 q/);
    const focus = run.output().length;
    await action(run, "\x02l");
    expect(run.output().slice(focus)).toContain(`${CSI}6 q`);
    await action(run, "\x02h");
    left.emit("\x07", "FOREGROUND-BELL");
    await fresh(run, before, "\x07");

    const copy = "\x1b]52;c;cGFuZS1jb3B5\x1b\\";
    const from = run.output().length;
    left.emit(copy, "COPY-OK");
    left.emit(`\x1b]52;c;${Buffer.alloc(MAX_OSC52_BYTES + 1, "x").toString("base64")}\x1b\\\x1b]52;c;?\x1b\\`, "COPY-END");
    await fresh(run, from, "COPY-END");
    run.type("z");
    expect([asText(await left.received(1)), run.output().slice(from).match(/\x1b\]52;[^\x1b]*\x1b\\/g), await detach(run)]).toEqual(["z", [copy], 0]);
  }, TIMEOUT);

  it("C1: COLORTERM depth and truecolor pane env", async () => {
    const rgb = await scene.seed("RGB", `${CSI}38;2;73;109;141m`);
    for (const color of ["truecolor", ""] as const) {
      const run = scene.screen({}, 100, 30, undefined, { COLORTERM: color });
      await livePane(run, rgb.name);
      expect(run.output().includes("38;2;73;109;141")).toBe(color === "truecolor");
      if (!color) {
        expect(run.output()).toMatch(/38;5;\d+mRGB-READY/);
        await action(run, "\x02c");
        run.type("color-check\r");
        expect((await until(async () => scene.wire.requests.find(({ method }) => method === "terminal.run"), Boolean))?.params["env"]).toMatchObject({ TERM: "xterm-256color", COLORTERM: "truecolor" });
      }
      await dump(run, `C1 COLORTERM=${color || "(empty)"}`);
      expect(await detach(run)).toBe(0);
    }
  }, TIMEOUT);

  it("W1: Korean, ZWJ, and combining DSR columns", async () => {
    const { pane, run } = await open("WIDTH", "", 60, 30);
    const [value, mode] = ["한글👩‍💻e\u0301", `${CSI}?2027;1$y`];
    const count = Buffer.byteLength(value);
    run.type(value);
    expect((await pane.received(count)).toString("utf8")).toBe(value);
    pane.emit(`${CSI}?2027$p`);
    expect(asText((await pane.received(count + mode.length)).subarray(count))).toBe(mode);
    const before = run.output().length;
    pane.emit(`\r\n${value}${CSI}6n`);
    const reply = (await pane.received(count + mode.length + 6)).subarray(count + mode.length).toString("latin1");
    await fresh(run, before, "e\u0301");
    await fresh(run, run.output().indexOf("e\u0301", before) + "e\u0301".length, `${CSI}?25h${END_FRAME}`);
    const host = await hostCursorReport(screenOutput(run.output()), 60, 30);
    expect([Number(reply.match(/\x1b\[\d+;(\d+)R/)?.[1]), Number(host.match(/\x1b\[\d+;(\d+)R/)?.[1])]).toEqual([8, 8]);
    await dump(run, "W1 cursor after Korean, ZWJ and combining input", 60, 30);
    expect(await detach(run)).toBe(0);
  }, TIMEOUT);

  it("R1 & R2: resize advertises once without RESIZE; detach/reattach restores and replays modes", async () => {
    const { pane, run } = await open("RESIZE", `${CSI}?1000h${CSI}?1006h${CSI}?2004h`, 80, 24);
    expect(await pane.nextSize()).toEqual({ cols: 53, rows: 23 });
    pane.emit("\r\n" + "A".repeat(57) + "ZZ");
    await run.until("ZZ");
    expect(await visibleGrid(run, 80, 24)).not.toContain("AAAAAZZ");
    const before = run.output().length;
    run.resize(100, 30);
    await fresh(run, before, "AAAAAZZ");
    expect([
      await until(pane.nextSize, ({ cols, rows }) => cols === 73 && rows === 29),
      scene.wire.requests.filter(({ method }) => method === "terminal.attach").map(({ params }) => [params["cols"], params["rows"]]),
      scene.wire.frames.filter(({ kind }) => kind === FRAME_RESIZE),
      (await dump(run, "R1 reflow after resize")).includes("AAAAAZZ"),
      await detach(run), run.output().split(RESTORE).length,
    ]).toEqual([{ cols: 73, rows: 29 }, [[53, 23], [73, 29]], [], true, 0, 2]);

    const again = scene.screen();
    await livePane(again, pane.name);
    for (const m of [1004, 1002, 1006, 2004]) expect(again.output()).toContain(`${CSI}?${m}h`);
    expect(again.output()).toContain(`${CSI}>1u`);
    const expected = PASTE + "\x1b[<0;6;4M\x1b[<0;6;4m";
    again.type(PASTE + click(31, 4));
    expect([asText(await pane.received(expected.length)), await detach(again)]).toEqual([expected, 0]);
  }, TIMEOUT);

  it("E1: emulator reply framing without duplicate DA1", async () => {
    const modern = (await scene.hc.hello()).features.includes(AUTOMATIC_INPUT_FEATURE);
    const { pane, run } = await open("REPLIES");
    run.type("X");
    expect(asText(await pane.received(1))).toBe("X");
    const from = scene.wire.frames.length;
    pane.emit(`${CSI}c`, "ASKED");
    await run.until("ASKED");
    const da = asText(await pane.received(7));
    expect([da, scene.wire.frames.slice(from).filter(({ kind }) => kind === FRAME_DATA || kind === FRAME_AUTOMATIC_INPUT)]).toEqual([expect.stringMatching(/^X\x1b\[\?[\d;]+c$/), []]);
    const paint = scene.wire.received.find(({ kind, payload }) => kind === FRAME_DATA && payload[0] === 0x18);
    if (!paint) throw new Error("did not observe the initial attach paint");
    scene.wire.viewerData(paint, `${CSI}?2004$p`);
    const received = asText(await pane.received(da.length + 11));
    expect([
      received.match(/\x1b\[\?[\d;]+c/g)?.length, received,
      scene.wire.frames.slice(from).filter(({ kind }) => kind === FRAME_DATA || kind === FRAME_AUTOMATIC_INPUT).map(({ kind, payload }) => [kind, asText(payload)]),
      await detach(run),
    ]).toEqual([1, `${da}${CSI}?2004;2$y`, [[modern ? FRAME_AUTOMATIC_INPUT : FRAME_DATA, `${CSI}?2004;2$y`]], 0]);
  }, TIMEOUT);

  it("E2: CAN repaint over interrupted OSC", async () => {
    const { left, right, run } = await openPair("INTERRUPTED", "RESPONSIVE");
    left.emit("\r\nREPAINT-MARK\x1b]2;unfinished");
    await run.until("REPAINT-MARK");
    await action(run, "\x02l");
    run.type("y");
    expect(asText(await right.received(1))).toBe("y");
    const [outFrom, onWire] = [run.output().length, scene.wire.received.length];
    run.resize(120, 40);
    await fresh(run, outFrom, "REPAINT-MARK");
    await fresh(run, outFrom, END_FRAME);
    const grid = await dump(run, "E2 repaint after interrupted title", 120, 40);
    expect([grid.includes("REPAINT-MARK"), grid.includes("unfinished"), await until(async () => scene.wire.received.slice(onWire).some(({ kind, payload }) => kind === FRAME_DATA && payload[0] === 0x18), Boolean), await detach(run)])
      .toEqual([true, false, true, 0]);
  }, TIMEOUT);

  it("E3: cut reattaches; stopped core clears view and never replays offline input", async () => {
    if (!bin || !core) throw new Error("requires an isolated hc binary");
    const { pane, run } = await open("BEFORE");
    let from = run.output().length;
    scene.wire.cut();
    await fresh(run, from, "herdr-core is not answering");
    expect(await visibleGrid(run, 100, 30)).toContain("BEFORE-READY");
    await changeView(run, "during-cut", "input_refused");
    const requests = scene.wire.requests.length;
    from = run.output().length;
    scene.wire.resume();
    await fresh(run, from, "BEFORE-READY");
    await painted(run, run.output().indexOf("BEFORE-READY", from), `${CSI}?25h`);
    run.type("X");
    const reopened = scene.wire.requests.slice(requests);
    expect([
      asText(await pane.received(1)),
      reopened.filter(({ method }) => method === "doc.get").map(({ params }) => params["name"]),
      reopened.filter(({ method, params }) => method === "terminal.attach" && params["terminal"] === pane.id).length,
    ]).toEqual(["X", ["herdr-app", "ovis-layout"], 1]);

    from = run.output().length;
    expect(await scene.wire.stopCore()).toMatchObject({ result: { stopped: true } });
    await painted(run, from, "herdr-core is not answering");
    const cleared = await until(() => visibleGrid(run, 100, 30), (g) => !g.includes("BEFORE-READY"));
    expect([cleared.includes("herdr-core is not answering"), cleared.includes("BEFORE-READY")]).toEqual([true, false]);
    await dump(run, "E3 core stopped");
    await changeView(run, `lost${CSI}200~discard${CSI}201~\x02?`, "Keyboard Shortcuts");
    const closeHelp = run.output().length;
    run.type("\r");
    await gridAfter(run, closeHelp, 100, 30, (g) => g.includes("herdr-core is not answering") && !g.includes("Keyboard Shortcuts"));
    expect(await run.stty()).toMatchObject({ canonical: false, echo: false });

    returnedCore = new IsolatedCore(bin);
    await returnedCore.start();
    const returned = await fidelityScene(returnedCore);
    const closeOriginal = closeScene;
    closeScene = async () => { await returned.close(); await closeOriginal?.(); };
    const replacement = await returned.seed("AFTER");
    scene.wire.resume(returnedCore.socket);
    await livePane(run, replacement.name);
    run.type("z");
    expect(asText(await replacement.received(1))).toBe("z");
    await dump(run, "E3 new core with a new pane");
    expect(await detach(run)).toBe(0);
  }, TIMEOUT);

  it("E4, E5, K17 & K26: exit/SIGTERM/panic restore, unanswered DA1 timeout, and narrow agent switcher", async () => {
    const pane = await scene.seed("COOKED");
    for (const sig of [false, true]) {
      const run = scene.screen();
      await livePane(run, pane.name);
      if (sig) run.signal("SIGTERM"); else run.type("\x02q");
      const end = await run.ended;
      expect([end.code, end.after, run.output().split(RESTORE).length]).toEqual([sig ? 143 : 0, expect.objectContaining({ canonical: true, echo: true, signals: true }), 2]);
    }
    const preload = join(scene.core.root, "panic.ts");
    writeFileSync(preload, 'process.stdin.on("data", (b) => { if (b.includes(0x21)) throw new Error("fidelity panic"); });\n');
    const states = join(scene.core.root, "panic-state");
    const panic = scene.screen({}, 100, 30, [process.execPath, "--preload", preload, join(import.meta.dir, "main.ts")], { OVIS_TUI_STATE_DIR: states });
    await livePane(panic, pane.name);
    panic.type("!");
    const end = await panic.ended;
    expect([end.code, end.stderr.includes("crashed"), end.after, panic.output().endsWith(RESTORE), panic.output().split(RESTORE).length, readdirSync(states).filter((f) => f.startsWith("crash-")).length])
      .toEqual([70, true, expect.objectContaining({ canonical: true, echo: true, signals: true }), true, 2, 1]);

    const probe = scene.screen({ answers: DISPLAY_ANSWERS.filter(([q]) => q !== "\x1b[c") });
    await probe.until("\x1b[c");
    const queried = performance.now();
    await livePane(probe, pane.name);
    const elapsed = performance.now() - queried;
    probe.type("X");
    expect([elapsed > 400 && elapsed < 3_000, asText(await pane.received(1)), await detach(probe)]).toEqual([true, "X", 0]);

    const agent = await scene.seed("AGENT-MENU", "\x1b]7501;state=blocked:app=claude-code\x1b\\", "two");
    expect((await until(async () => (await scene.hc.call("terminal.get", { terminal: agent.id })).status, (s) => s?.state === "blocked"))?.state).toBe("blocked");
    const narrow = scene.screen({}, 60, 30);
    await livePane(narrow, pane.name);
    await action(narrow, click(56, 1));
    const switcher = (await dump(narrow, "K17/K26: herdr's switcher with a real agent", 60, 30)).split("\n");
    const heading = switcher.findIndex((l) => l.startsWith("  Agents") || l.slice(1).startsWith(" Agents"));
    if (heading < 0) throw new Error(`no agents in the live switcher:\n${switcher.join("\n")}`);
    narrow.type(click(10, heading + 1));
    await livePane(narrow, "AGENT-MENU");
    expect(await detach(narrow)).toBe(0);
  }, TIMEOUT);
});
