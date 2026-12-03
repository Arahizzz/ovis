import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import {
  ENGINE_ENUMS, ENGINE_FIELDS, ENGINE_FUNCTIONS, GhosttyEngine, GhosttyModule, readTypeLayout,
  type EngineEffect, type EngineOptions, type GhosttyExports, type GhosttyRun, type WrittenColor,
} from "./engine.ts";

const repo = join(import.meta.dir, "../..");
const wasmPath = join(import.meta.dir, "ghostty-vt.wasm");
const checkedWasmPath = process.env.OVIS_GHOSTTY_WASM || wasmPath;
const wasm = await WebAssembly.compile(await Bun.file(wasmPath).arrayBuffer());
const instantiate = (): WebAssembly.Instance => new WebAssembly.Instance(wasm, {});
const rawExports = (): GhosttyExports => instantiate().exports as unknown as GhosttyExports;
const shared = new GhosttyModule(instantiate());
const CORE: EngineOptions = { widths: "core", images: false, events: {} };
const XTERM: EngineOptions = { widths: "xterm", images: false };
const trapError = (): never => { throw new WebAssembly.RuntimeError("unreachable"); };

const rowText = (runs: GhosttyRun<unknown>[]): string => runs.flatMap((r) => r.cells.map((c) => c.text)).join("").trimEnd();
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const bytesOf = (value: string): Uint8Array => new TextEncoder().encode(value);
const write = (engine: GhosttyEngine, value: string): void => { engine.write(bytesOf(value)); };
const thrown = (run: () => unknown): unknown => { try { run(); } catch (error) { return error; } return null; };
const message = (run: () => unknown): string => (thrown(run) as Error | null)?.message ?? "returned";
const newCore = (m: GhosttyModule, cols = 20, rows = 4) => new GhosttyEngine(m, cols, rows, CORE);

function placeText(exports: GhosttyExports, value: string): number {
  const bytes = bytesOf(`${value}\0`), ptr = exports.ghostty_wasm_alloc(bytes.length);
  new Uint8Array(exports.memory.buffer, ptr, bytes.length).set(bytes);
  return ptr;
}
function modWith(patch: (base: GhosttyExports) => Partial<GhosttyExports>): { base: GhosttyExports; module: GhosttyModule } {
  const base = rawExports();
  return { base, module: new GhosttyModule({ ...base, ...patch(base) }) };
}
function screenEngine(cols: number, rows: number, options: Partial<EngineOptions> = {}, module = shared) {
  const replies: string[] = [], holds: boolean[] = [], effects: EngineEffect[] = [];
  const engine = new GhosttyEngine(module, cols, rows, {
    widths: "core", images: false,
    events: { onReply: (b) => replies.push(text(b)), onHold: (h) => holds.push(h), onEffect: (e) => effects.push(e) },
    ...options,
  });
  return { engine, replies, holds, effects };
}
type ScreenCtx = ReturnType<typeof screenEngine>;
function withScreen<T>(cols: number, rows: number, fn: (ctx: ScreenCtx) => T, options: Partial<EngineOptions> = {}, module = shared): T {
  const ctx = screenEngine(cols, rows, options, module);
  try { return fn(ctx); } finally { ctx.engine.dispose(); }
}
function withRaw<T>(cols: number, rows: number, options: EngineOptions, fn: (engine: GhosttyEngine) => T, module = shared): T {
  const engine = new GhosttyEngine(module, cols, rows, options);
  try { return fn(engine); } finally { engine.dispose(); }
}
function screenRows(engine: GhosttyEngine): Map<number, GhosttyRun<WrittenColor>[]> {
  const rows = new Map<number, GhosttyRun<WrittenColor>[]>();
  engine.frameAll((y, runs) => rows.set(y, runs), "written");
  return rows;
}
const rowAt = (engine: GhosttyEngine, y = 0): string => rowText(screenRows(engine).get(y)!);
const frameOf = (engine: GhosttyEngine) => { const f = engine.frameScreen(); if (!f) throw new Error("missing frame identity"); return f; };

describe("shared/ghostty engine", () => {
  it("engine exports", () => {
    const exported = new Map(WebAssembly.Module.exports(wasm).map((e) => [e.name, e.kind]));
    expect([Object.keys(ENGINE_FUNCTIONS).filter((n) => exported.get(n) !== "function"), exported.get("__indirect_function_table")]).toEqual([[], "table"]);
    const layout = readTypeLayout(rawExports());
    expect([
      ...Object.entries(ENGINE_ENUMS).flatMap(([t, names]) => names.filter((n) => layout.types[t]?.values?.[n] === undefined).map((n) => `${t}.${n}`)),
      ...Object.entries(ENGINE_FIELDS).flatMap(([t, names]) => names.filter((n) => layout.types[t]?.fields?.[n] === undefined).map((n) => `${t}.${n}`)),
    ]).toEqual([]);
  });
  it("engine wasm is the build script's expected output", async () => {
    const expected = /^# Expected output sha256.*\n#\s+([0-9a-f]{64})$/m.exec(await Bun.file(join(repo, "scripts/ghostty-vt/build.sh")).text())?.[1];
    expect(expected).toMatch(/^[0-9a-f]{64}$/);
    expect(new Bun.CryptoHasher("sha256").update(await Bun.file(checkedWasmPath).arrayBuffer()).digest("hex")).toBe(expected!);
  });
  it("engine draws what was written", () => {
    withRaw(20, 4, XTERM, (engine) => {
      write(engine, "hello");
      const rows = new Map<number, string>();
      expect([engine.frame((y, runs) => rows.set(y, rowText(runs))), rows.get(0), engine.cursor()]).toEqual([true, "hello", { visible: true, x: 5, y: 0, style: 1 }]);
    }, new GhosttyModule(instantiate()));
  });
  it("engine names a type name the module does not have", () => {
    const exports = new GhosttyModule(instantiate()).exports, layout = structuredClone(readTypeLayout(exports));
    delete layout.types["GhosttyTerminalOption"]!.values!["SCROLLBACK_MAX_LINES"];
    const ptr = placeText(exports, JSON.stringify(layout));
    for (let i = 0; i < 2; i++) expect(() => new GhosttyModule({ ...exports, ghostty_type_json: () => ptr })).toThrow("GhosttyTerminalOption.SCROLLBACK_MAX_LINES");
  });
  it("engine shares one parsed type layout between modules", () => {
    const first = new GhosttyModule(instantiate()), second = new GhosttyModule(instantiate()), layout = readTypeLayout(first.exports);
    expect(readTypeLayout(second.exports)).toBe(layout); expect(second.keys).toBe(first.keys);
    const enter = first.keys["ENTER"]!, wideLsb = layout.types["GhosttyCell"]!.bits!["wide"]!.lsb;
    expect(() => { (first.keys as Record<string, number>)["ENTER"] = enter + 1; }).toThrow(TypeError);
    expect(() => { delete layout.types["GhosttyKey"]; }).toThrow(TypeError);
    expect(() => { layout.types["GhosttyCell"]!.bits!["wide"]!.lsb = wideLsb + 1; }).toThrow(TypeError);
    expect([second.keys["ENTER"], readTypeLayout(second.exports).types["GhosttyCell"]!.bits!["wide"]!.lsb]).toEqual([enter, wideLsb]);
    const exports = rawExports(), changed = structuredClone(layout);
    changed.types["RowFiftyFive"] = { size: 55 };
    const json = JSON.stringify(changed), ptr = placeText(exports, json), parse = JSON.parse;
    let parses = 0, others: GhosttyModule[];
    JSON.parse = ((src: string, rev?: Parameters<typeof JSON.parse>[1]) => { if (src === json) parses++; return parse(src, rev); }) as typeof JSON.parse;
    try { others = [0, 1, 2].map(() => new GhosttyModule({ ...exports, ghostty_type_json: () => ptr })); } finally { JSON.parse = parse; }
    const own = readTypeLayout(others[0]!.exports);
    expect(own).not.toBe(layout);
    expect([parses, own.types["RowFiftyFive"], layout.types["RowFiftyFive"], others.every((m) => readTypeLayout(m.exports) === own)]).toEqual([1, { size: 55 }, undefined, true]);
  });
  it("engine keeps no layout from a text that is not JSON", () => {
    const exports = rawExports(), ptr = placeText(exports, '{"types":{"GhosttyKey":');
    for (let i = 0; i < 2; i++) expect(thrown(() => new GhosttyModule({ ...exports, ghostty_type_json: () => ptr }))).toBeInstanceOf(SyntaxError);
  });
  it("engine split feed", () => {
    const stream = bytesOf(
      "\x1b]0;title\x07\x1b[31mred\x1b[0m \x1b[38;5;196mx\x1b[48;2;10;20;30my\x1b[0m\r\n한글 👨‍👩‍👧 e\u0301\r\n" +
      "\x1b[?2004h\x1b[?1002h\x1b[?1006h\x1b[>1u\x1b[?9001h\x1b[5 q\x1b[42m\x1b[K\x1b[0m\r\nwrapping text past the edge\x1b[2;2H",
    );
    const snapshot = (...chunks: Uint8Array[]): string => withScreen(20, 6, ({ engine }) => {
      for (const c of chunks) engine.write(c);
      return JSON.stringify({ rows: [...screenRows(engine)], cursor: engine.cursorState(), modes: engine.modes() });
    });
    const whole = snapshot(stream);
    for (let cut = 1; cut < stream.length; cut++) expect(snapshot(stream.subarray(0, cut), stream.subarray(cut))).toBe(whole);
    expect(snapshot(...Array.from(stream, (b) => Uint8Array.of(b)))).toBe(whole);
    withScreen(20, 6, ({ engine }) => {
      engine.write(stream);
      const rows = screenRows(engine);
      expect([
        rows.get(0)!.map((r) => [r.x, r.cells.map((c) => c.text).join(""), r.fg, r.bg]),
        rows.get(1)!.flatMap((r) => r.cells).slice(0, 6),
        rows.get(2), rowText(rows.get(3)!), rowText(rows.get(4)!), engine.cursorState(), engine.modes(),
      ]).toEqual([
        [[0, "red", 1, null], [3, " ", null, null], [4, "x", 196, null], [5, "y", 196, [10, 20, 30]], [6, " ".repeat(14), null, null]],
        [{ text: "한", wide: true }, { text: "글", wide: true }, { text: " ", wide: false }, { text: "👨‍👩‍👧", wide: true }, { text: " ", wide: false }, { text: "e\u0301", wide: false }],
        [{ x: 0, cells: Array(20).fill({ text: " ", wide: false }), fg: null, bg: 2, flags: 0 }],
        "wrapping text past t", "he edge",
        { visible: true, x: 1, y: 1, style: "bar", blinking: true, wideTail: true },
        { altScreen: false, mouse: "button", mouseFormat: "sgr", bracketedPaste: true, kittyFlags: 1, focusReports: false, syncOutput: false, appCursor: false, appKeypad: false, altScroll: true, win32Input: true, screens: 0 },
      ]);
    });
  });
  it("engine replies only through onReply", () => {
    withScreen(80, 24, ({ engine, replies }) => {
      write(engine, "\x1b[6n"); expect(replies).toEqual(["\x1b[1;1R"]);
      write(engine, "\x1b[?1000h\x1b[?1006h\x1b[?2004h");
      expect([text(engine.encodeKey({ key: "A", text: "a", unshifted: "a" })), text(engine.encodeMouse({ action: "press", button: "left", col: 0, row: 0 })), text(engine.encodePaste("one\ntwo\nthree")), replies])
        .toEqual(["a", "\x1b[<0;1;1M", "\x1b[200~one\ntwo\nthree\x1b[201~", ["\x1b[1;1R"]]);
    });
  });
  it("engine effects", () => {
    withScreen(20, 4, ({ engine, replies, effects }) => {
      write(engine, "\x07\x1b]52;c;aGVsbG8=\x07\x1b]52;c;?\x07");
      expect([effects, replies]).toEqual([[{ type: "bell" }, { type: "clipboardWrite", location: "standard", contents: [{ mime: "text/plain", data: bytesOf("hello") }] }], []]);
    });
  });
  it("engine keeps its state true when the module refuses", () => {
    withScreen(80, 24, ({ engine, replies }) => {
      const state = () => {
        replies.length = 0; write(engine, "\x1b[18t\x1b]10;?\x07");
        const rows = [...screenRows(engine)].map(([y, r]) => `${y}:${rowText(r)}`);
        return JSON.stringify({ replies: [...replies], modes: engine.modes(), cursor: engine.cursorState(), history: engine.history(), rows, mouse: text(engine.encodeMouse({ action: "press", button: "left", col: 79, row: 23 })) });
      };
      const paletteEntry = () => { replies.length = 0; write(engine, "\x1b]4;1;?\x07"); return replies.join(""); };
      engine.resize(80, 24, 8, 16);
      const entry = paletteEntry();
      engine.setColors({ foreground: [1, 2, 3], background: null, cursor: null, palette: [] });
      expect(paletteEntry()).toBe(entry);
      write(engine, "hello\r\nworld\x1b[?1000h\x1b[?1006h");
      const before = state();
      expect(JSON.parse(before)).toMatchObject({ replies: ["\x1b[8;24;80t", "\x1b]10;rgb:0101/0202/0303\x07"], mouse: "\x1b[<0;80;24M" });
      for (const [cols, rows] of [[0, 0], [0, 24], [80, 0]] as const) {
        expect([message(() => engine.resize(cols, rows, 8, 16)), message(() => engine.resize(cols, rows, 8, 16)), state()]).toEqual(["ghostty-vt: resize failed (-2)", "ghostty-vt: resize failed (-2)", before]);
      }
      expect([message(() => engine.setMode(65535, true)), state()]).toEqual(["ghostty-vt: mode 65535 failed (-2)", before]);
      const palette = Array.from({ length: 256 }, () => [9, 9, 9] as const);
      for (const [colors, expected] of [
        [{ foreground: [9, 9, 9] as const, background: null, cursor: null, palette: [...palette, [9, 9, 9] as const] }, "ghostty-vt: a palette of 257 colours, not 256 or none"],
        [{ foreground: [9, 9, 9] as const, background: [256, 0, 0] as const, cursor: null, palette }, "ghostty-vt: a colour outside 0-255"],
        [{ foreground: [9, 9, 9] as const, background: null, cursor: [1.5, 0, 0] as const, palette }, "ghostty-vt: a colour outside 0-255"],
      ] as const) expect(message(() => engine.setColors(colors))).toBe(expected);
      expect(state()).toBe(before);
      engine.setScrollback(-1); engine.scrollFromBottom(1e9); engine.scrollFromBottom(-5);
      expect(state()).toBe(before);
      write(engine, "\x1b[3;1Hthird");
      expect(message(() => engine.frame(() => { throw new Error("draw failed"); }, "written"))).toBe("draw failed");
      const drawn = new Map<number, string>();
      engine.frame((y, r) => drawn.set(y, rowText(r)), "written");
      expect(drawn.get(2)).toBe("third");
    });
    for (let i = 0; i < 2; i++) expect(message(() => newCore(shared, 0, 0))).toBe("ghostty-vt: terminal_new failed (-2)");
    expect(shared.trap).toBeNull();
    let terminalsFreed = 0;
    const { module: counting } = modWith((b) => ({ ghostty_terminal_free: (t) => { terminalsFreed++; b.ghostty_terminal_free(t); } }));
    const gone = screenEngine(20, 4, {}, counting), other = screenEngine(20, 4, {}, counting);
    gone.engine.dispose();
    expect([message(() => write(gone.engine, "x")), message(() => gone.engine.dispose()), terminalsFreed]).toEqual(["ghostty-vt: the engine was disposed", "returned", 1]);
    const userdataOption = shared.enums.GhosttyTerminalOption.USERDATA;
    const handles: number[] = [], handlesFreed: number[] = [], blocks: string[] = [], blocksFreed: string[] = [];
    const freeing = (free: (h: number) => void) => (h: number) => { handlesFreed.push(h); free(h); };
    const { module: refusing } = modWith((b) => ({
      ghostty_terminal_set: (t, opt, val) => (opt === userdataOption ? -2 : b.ghostty_terminal_set(t, opt, val)),
      ghostty_wasm_take_opaque: (slot) => { const h = b.ghostty_wasm_take_opaque(slot); handles.push(h); return h; },
      ghostty_wasm_alloc: (len) => { const ptr = b.ghostty_wasm_alloc(len); blocks.push(`${ptr}+${len}`); return ptr; },
      ghostty_wasm_free: (ptr, len) => { blocksFreed.push(`${ptr}+${len}`); b.ghostty_wasm_free(ptr, len); },
      ghostty_terminal_free: freeing(b.ghostty_terminal_free), ghostty_render_state_free: freeing(b.ghostty_render_state_free),
      ghostty_render_state_row_iterator_free: freeing(b.ghostty_render_state_row_iterator_free),
      ghostty_render_state_row_cells_free: freeing(b.ghostty_render_state_row_cells_free),
      ghostty_render_state_image_iterator_free: freeing(b.ghostty_render_state_image_iterator_free),
    }));
    expect(message(() => newCore(refusing))).toBe("ghostty-vt: userdata failed (-2)");
    expect([handles.length, [...handlesFreed].sort((a, b) => a - b), blocks.length > 0, blocksFreed, refusing["targets"].size, refusing.trap])
      .toEqual([5, [...handles].sort((a, b) => a - b), true, blocks, 0, null]);
    const { module: trapping } = modWith(() => ({ ghostty_terminal_new: trapError }));
    expect([thrown(() => newCore(trapping)), trapping.trap instanceof WebAssembly.RuntimeError]).toEqual([trapping.trap!, true]);
    const { module: trappingLate } = modWith((b) => ({ ghostty_terminal_set: (t, opt, val) => { if (opt === userdataOption) trapError(); return b.ghostty_terminal_set(t, opt, val); } }));
    expect([thrown(() => newCore(trappingLate)), trappingLate.trap instanceof WebAssembly.RuntimeError, trappingLate["targets"].size]).toEqual([trappingLate.trap!, true, 0]);
    write(other.engine, "\x1b[6n"); expect(other.replies).toEqual(["\x1b[1;1R"]); other.engine.dispose();
    const freed: number[] = [];
    const { module: tightMod } = modWith((b) => ({ ghostty_wasm_alloc: (l) => (l > 1 << 20 ? 0 : b.ghostty_wasm_alloc(l)), ghostty_wasm_free: (p, l) => { freed.push(l); b.ghostty_wasm_free(p, l); } }));
    withScreen(20, 4, ({ engine, replies }) => {
      const big = "x".repeat(2 << 20), rejected = bytesOf(`\x1b[?47h${big}\x1b[?9001h`);
      write(engine, "hello");
      expect(message(() => write(engine, big))).toBe(`ghostty-vt: no memory for a write (${2 << 20} bytes)`);
      const refusal = message(() => engine.write(rejected)), { altScreen, screens, win32Input } = engine.modes();
      expect({ refusal, altScreen, screens, win32Input, row: rowAt(engine) }).toEqual({ refusal: `ghostty-vt: no memory for a write (${rejected.length} bytes)`, altScreen: false, screens: 0, win32Input: false, row: "hello" });
      expect(freed).not.toContain(64 * 1024);
      expect([message(() => engine.encodePaste(big)), message(() => engine.search(big))]).toEqual([`ghostty-vt: no memory for a paste (${2 << 20} bytes)`, `ghostty-vt: no memory for a search needle (${2 << 20} bytes)`]);
      write(engine, " ok\x1b[6n"); expect([rowAt(engine), replies]).toEqual(["hello ok", ["\x1b[1;9R"]]);
      write(engine, "\x1b[?90"); expect(message(() => write(engine, big))).toBe(`ghostty-vt: no memory for a write (${2 << 20} bytes)`);
      write(engine, "01h"); expect(engine.modes().win32Input).toBe(true);
    }, {}, tightMod);
    let refuse = (_len: number): boolean => true;
    const { module: picky } = modWith((b) => ({ ghostty_wasm_alloc: (l) => (refuse(l) ? 0 : b.ghostty_wasm_alloc(l)) }));
    expect(message(() => newCore(picky))).toStartWith("ghostty-vt: no memory for the engine's scratch block");
    refuse = () => false;
    withScreen(40, 4, ({ engine }) => {
      write(engine, `e${"\u0301".repeat(70)}\r\nneedle needle\x1b[?2004h`);
      refuse = () => true; expect(message(() => engine.frameAll(() => {}))).toStartWith("ghostty-vt: no memory for a grapheme");
      const pasted = "p".repeat(200), needle = "needle";
      refuse = (l) => l > pasted.length; expect(message(() => engine.encodePaste(pasted))).toStartWith("ghostty-vt: no memory for an encoded input");
      refuse = (l) => l !== needle.length; expect(message(() => engine.search(needle))).toStartWith("ghostty-vt: no memory for the search matches");
      refuse = () => false;
      expect(rowAt(engine)).toStartWith("e\u0301\u0301");
      expect([engine.search(needle).length, text(engine.encodePaste(pasted))]).toEqual([2, `\x1b[200~${pasted}\x1b[201~`]);
    }, {}, picky);
    const { module: answering } = modWith((b) => {
      const q = b.ghostty_wasm_alloc(4); new Uint8Array(b.memory.buffer, q, 4).set(bytesOf("\x1b[6n"));
      return { ghostty_terminal_resize: (t) => { b.ghostty_terminal_vt_write(t, q, 4); return -2; } };
    });
    withRaw(20, 4, { widths: "core", images: false, events: { onReply: () => { throw new Error("reply handler failed"); } } }, (loud) => {
      expect([message(() => loud.resize(30, 5, 8, 16)), message(() => loud.modes())]).toEqual(["ghostty-vt: resize failed (-2)", "returned"]);
    }, answering);
    let refuseCapture = false;
    const { module: capturing } = modWith((b) => ({ ghostty_render_state_update: (s, t) => (refuseCapture ? -1 : b.ghostty_render_state_update(s, t)) }));
    withScreen(20, 3, ({ engine, holds }) => {
      write(engine, "A"); refuseCapture = true;
      expect(message(() => write(engine, "\x1b[?2026hB"))).toBe("ghostty-vt: render_state_update failed (-1)");
      refuseCapture = false; expect([holds, engine.modes().syncOutput]).toEqual([[true], true]);
      engine.releaseHold(); expect([holds, rowAt(engine), capturing.trap]).toEqual([[true, false], "AB", null]);
    }, {}, capturing);
  });
  it("engine key table", () => {
    const table: [string, Parameters<GhosttyEngine["encodeKey"]>[0], string][] = [
      ["", { key: "C", mods: { ctrl: true }, text: "c", unshifted: "c" }, "\x03"],
      ["", { key: "A", mods: { alt: true }, text: "a", unshifted: "a" }, "\x1ba"],
      ["", { key: "TAB", mods: { shift: true } }, "\x1b[Z"], ["", { key: "TAB", text: "\t" }, "\t"],
      ["", { key: "ENTER", text: "\r" }, "\r"], ["", { key: "I", mods: { ctrl: true }, text: "i", unshifted: "i" }, "\t"],
      ["", { key: "M", mods: { ctrl: true }, text: "m", unshifted: "m" }, "\r"],
      ["", { key: "A", mods: { ctrl: true, shift: true }, text: "A", unshifted: "a" }, "\x01"],
      ["", { key: "A", text: "한" }, "한"], ["", { key: "ARROW_UP" }, "\x1b[A"], ["", { key: "BACKSPACE" }, "\x7f"],
      ["", { key: "ESCAPE" }, "\x1b"], ["", { key: "SHIFT_LEFT", mods: { shift: true } }, ""],
      ["", { key: "A", text: "a", unshifted: "a", action: "release" }, ""], ["\x1b[?1h", { key: "ARROW_UP" }, "\x1bOA"],
      ["\x1b[>1u", { key: "A", mods: { ctrl: true, shift: true }, text: "A", unshifted: "a" }, "\x1b[97;6u"],
      ["\x1b[>1u", { key: "I", mods: { ctrl: true }, text: "i", unshifted: "i" }, "\x1b[105;5u"],
      ["\x1b[>1u", { key: "ESCAPE" }, "\x1b[27u"], ["\x1b[>4;2m", { key: "I", mods: { ctrl: true }, text: "i", unshifted: "i" }, "\x1b[27;5;105~"],
    ];
    expect(table.map(([setup, key]) => withScreen(80, 24, ({ engine }) => { write(engine, setup); return [setup, key, text(engine.encodeKey(key))]; }))).toEqual(table);
  });
  it("engine mouse follows the program", () => {
    withScreen(80, 24, ({ engine, replies }) => {
      const click = (e: Parameters<GhosttyEngine["encodeMouse"]>[0]) => text(engine.encodeMouse(e));
      expect(click({ action: "press", button: "left", col: 3, row: 2 })).toBe("");
      write(engine, "\x1b[?1002h\x1b[?1006h");
      expect(engine.modes()).toMatchObject({ mouse: "button", mouseFormat: "sgr" });
      expect([
        click({ action: "press", button: "left", col: 3, row: 2 }), click({ action: "motion", button: "left", col: 5, row: 2 }),
        click({ action: "release", button: "left", col: 5, row: 2 }), click({ action: "motion", col: 7, row: 2 }),
        click({ action: "press", button: "wheelUp", mods: { ctrl: true }, col: 0, row: 0 }),
      ]).toEqual(["\x1b[<0;4;3M", "\x1b[<32;6;3M", "\x1b[<0;6;3m", "", "\x1b[<80;1;1M"]);
      write(engine, "\x1b[?1002l\x1b[?1006l");
      expect(engine.modes()).toMatchObject({ mouse: "none", mouseFormat: "x10" });
      expect([click({ action: "press", button: "left", col: 3, row: 2 }), replies]).toEqual(["", []]);
    });
  });
  it("engine paste", () => {
    withScreen(80, 24, ({ engine }) => {
      expect(text(engine.encodePaste("one\ntwo\n\nthree"))).toBe("one\rtwo\r\rthree");
      write(engine, "\x1b[?2004h");
      for (const [src, want] of [["a\x1b[201~b", "\x1b[200~a [201~b\x1b[201~"], ["one\ntwo\nthree", "\x1b[200~one\ntwo\nthree\x1b[201~"], ["", "\x1b[200~\x1b[201~"]] as const) {
        expect(text(engine.encodePaste(src))).toBe(want);
      }
    });
  });
  it("engine hold", () => {
    withScreen(20, 3, ({ engine, holds }) => {
      write(engine, "A"); expect(rowAt(engine)).toBe("A");
      write(engine, "B\x1b[?2026hC"); expect([holds, rowAt(engine)]).toEqual([[true], "AB"]);
      write(engine, "\x1b[?2026h"); expect([holds, engine.frame(() => {})]).toEqual([[true], false]);
      write(engine, "\x1b[?2026l"); expect([holds, rowAt(engine)]).toEqual([[true, false], "ABC"]);
      write(engine, "\x1b[?2026hD"); expect([rowAt(engine), engine.modes().syncOutput]).toEqual(["ABC", true]);
      engine.releaseHold(); expect([holds, engine.modes().syncOutput, rowAt(engine)]).toEqual([[true, false, true, false], false, "ABCD"]);
      write(engine, "\x1b[?2026l"); engine.releaseHold(); expect(holds).toEqual([true, false, true, false]);
    });
  });
  it("frame identity follows the captured screen across holds and screen round trips", () => {
    withScreen(20, 3, ({ engine }) => {
      const check = (row: string, altScreen: boolean, screens: number) => { expect(rowAt(engine)).toBe(row); expect(engine.frameScreen()).toMatchObject({ altScreen, screens }); };
      write(engine, "MAIN"); check("MAIN", false, 0);
      write(engine, "\x1b[?2026h\x1b[?1049h\x1b[HALT"); expect(engine.modes()).toMatchObject({ altScreen: true, screens: 1 }); check("MAIN", false, 0);
      write(engine, "\x1b[?2026l"); check("ALT", true, 1);
      write(engine, "\x1b[?1049l\x1b[?2026h\x1b[?1049h\x1b[HNEW"); check("MAIN", false, 2);
      engine.releaseHold(); check("NEW", true, 3);
    });
  });
  it("a reply callback failure does not detach a held frame from its captured identity", () => {
    withScreen(20, 3, ({ engine }) => {
      write(engine, "MAIN"); screenRows(engine);
      expect(() => write(engine, "\x1b[?1049h\x1b[HALT\x1b[6n\x1b[?2026h\x1b[?1049l")).toThrow("reply failed");
      expect(rowAt(engine)).toBe("ALT");
      expect(engine.frameScreen()).toMatchObject({ altScreen: true, screens: 1 });
      expect(engine.modes()).toMatchObject({ altScreen: false, screens: 2 });
    }, { events: { onReply: () => { throw new Error("reply failed"); } } });
  });
  it.each([["\r\nBBBB", "AAAA"], ["\rBBBB", "BBBB"]] as const)("frame-bound text refuses a held snapshot captured inside a write before %j", (change, current) => {
    withScreen(20, 3, ({ engine }) => {
      write(engine, "one\r\ntwo\r\nAAAA"); write(engine, `\x1b[?2026h${change}`);
      expect(rowAt(engine, 2)).toBe("AAAA");
      const selected = { start: { x: 0, y: 2 }, end: { x: 3, y: 2 } };
      expect(engine.textOf(selected, frameOf(engine).contentVersion)).toBe("");
      engine.releaseHold(); screenRows(engine);
      const shown = frameOf(engine);
      expect(engine.textOf(selected, shown.contentVersion)).toBe(current);
      if (change.startsWith("\r\n")) expect(engine.textOf({ start: { x: 0, y: 3 }, end: { x: 3, y: 3 } }, shown.contentVersion)).toBe("BBBB");
    });
  });
  it.each(["write", "resize", "mode", "scrollback"] as const)("frame-bound text refuses a snapshot after %s can change its contents", (change) => {
    withScreen(20, 3, ({ engine }) => {
      write(engine, "AAAA"); screenRows(engine);
      const frame = frameOf(engine), selected = { start: { x: 0, y: 0 }, end: { x: 3, y: 0 } };
      expect(engine.textOf(selected, frame.contentVersion)).toBe("AAAA");
      if (change === "write") write(engine, "\rBBBB");
      else if (change === "resize") engine.resize(10, 4, 8, 16);
      else if (change === "mode") engine.setMode(3, true);
      else engine.setScrollback(0);
      expect(engine.textOf(selected, frame.contentVersion)).toBe("");
    });
  });
  it("engine core widths", () => {
    const family = bytesOf("ABC👨‍👩‍👧XYZ");
    const cursorAfter = (widths: EngineOptions["widths"]) => withScreen(40, 2, ({ engine }) => {
      engine.write(family); engine.frame(() => {}); const before = engine.cursorState().x;
      engine.reset(); engine.write(family); engine.frame(() => {}); return [before, engine.cursorState().x];
    }, { widths });
    expect([cursorAfter("core"), cursorAfter("xterm")]).toEqual([[8, 8], [12, 12]]);
  });
  it("engine same-size resize", () => {
    withScreen(80, 24, ({ engine, replies }) => {
      engine.resize(80, 24, 8, 16); write(engine, "\x1b[?2048h"); expect(replies).toEqual(["\x1b[48;24;80;384;640t"]);
      engine.resize(80, 24, 8, 16); engine.resize(80, 24, 8.2, 15.8); expect(replies).toEqual(["\x1b[48;24;80;384;640t"]);
      for (let i = 0; i < 2; i++) expect(message(() => engine.resize(0, 0, 8, 16))).toBe("ghostty-vt: resize failed (-2)");
      write(engine, "\x1b[18t"); expect(replies).toEqual(["\x1b[48;24;80;384;640t", "\x1b[8;24;80t"]);
      engine.resize(100, 30, 8, 16); expect(replies).toEqual(["\x1b[48;24;80;384;640t", "\x1b[8;24;80t", "\x1b[48;30;100;480;800t"]);
    });
  });
  it("engine images off", () => {
    const query = "\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\";
    expect([
      withScreen(20, 4, ({ engine, replies }) => { write(engine, query); return replies; }),
      withScreen(20, 4, ({ engine, replies }) => { write(engine, query); return replies; }, { images: 1024n * 1024n }),
    ]).toEqual([[], ["\x1b_Gi=31;OK\x1b\\"]]);
  });
  it("a screen's engine counts the screen switches its written bytes make, also two in one write and one split across writes", () => {
    withScreen(20, 4, ({ engine }) => {
      expect(engine.modes().screens).toBe(0);
      for (const [step, alt, count] of [
        ["\x1b[?47l\x1b[?1049l", false, 0], ["\x1b[?47s\x1b[?47h", true, 1], ["\x1b[?47r\x1b[?47h", true, 3],
        ["\x1b[?47r", false, 4], ["\x1b[?47hY\x1b[?47r", false, 6], [() => engine.reset(), false, 7],
        ["\x1b[?1049h\x1b[?1049l\x1b[?1049hX", true, 10],
        [() => { write(engine, "\x1b[?10"); write(engine, "47l"); }, false, 11],
        ["\x1b[?1;47h\x1b[?25l\x1b[47h\x1bc", false, 13],
      ] as [(() => void) | string, boolean, number][]) {
        if (typeof step === "string") write(engine, step); else step();
        expect([engine.modes().altScreen, engine.modes().screens]).toEqual([alt, count]);
      }
    });
  });
  it("counts both switches in one compound restore at every write boundary", () => {
    const restore = bytesOf("\x1b[?47;1049r");
    for (let cut = 0; cut <= restore.length; cut++) {
      withScreen(20, 4, ({ engine }) => {
        write(engine, "\x1b[?47s\x1b[?1049h\x1b[?1049sOLD");
        engine.write(restore.subarray(0, cut)); engine.write(restore.subarray(cut));
        expect(engine.modes()).toMatchObject({ altScreen: true, screens: 3 }); expect(rowAt(engine)).toBe("");
      });
    }
  });
  it("counts CSI screen changes across embedded controls, not canceled commands", () => {
    for (const [control, changes] of [[0, 2], [0x9b, 2], [0x18, 0], [0x1a, 0], [0x9c, 0]] as const) {
      withScreen(20, 4, ({ engine }) => {
        write(engine, "\x1b[?1049h"); engine.write(Uint8Array.of(0x1b, 0x5b, control, ...bytesOf("?47l\x1b[?47h")));
        expect({ control, screens: engine.modes().screens, altScreen: engine.modes().altScreen }).toEqual({ control, screens: 1 + changes, altScreen: true });
      });
    }
  });
  it("distinguishes a redundant set from re-entering a cleared alternate", () => {
    withScreen(20, 4, ({ engine }) => {
      write(engine, "\x1b[?1049hOLD\x1b[?47h"); expect([engine.modes().screens, rowAt(engine)]).toEqual([1, "OLD"]);
      write(engine, "\x1b[?1049h"); expect(rowAt(engine)).toBe(""); expect(engine.modes()).toMatchObject({ altScreen: true, screens: 2 });
    });
  });
  it("engine 9001", () => {
    withScreen(20, 4, ({ engine }) => {
      expect(engine.modes().win32Input).toBe(false);
      for (const [chunks, expected] of [
        [["\x1b[?90", "01h"], true], [["\x1b[?9001l"], false], [["\x1b[?1;9001h"], true], [["\x1b[?9001;1", "l"], false],
        [["\x1b[?9001h\x1bc"], false], [["\x1b[9001h\x1b[?19001h"], false], [["\x1b[1;9001h\x1b[1m?9001h"], false],
      ] as const) { for (const c of chunks) write(engine, c); expect(engine.modes().win32Input).toBe(expected); }
    });
    withRaw(20, 4, XTERM, (browsers) => {
      write(browsers, "\x1b[?9001h\x1b[?1049h"); expect(browsers.modes()).toMatchObject({ win32Input: false, altScreen: true, screens: 0 });
      browsers.reset(); expect(browsers.modes()).toMatchObject({ altScreen: false, screens: 1 });
    });
  });
  it("rowContinues distinguishes soft wraps, hard breaks and absent kept rows", () => {
    withScreen(8, 2, ({ engine }) => {
      write(engine, "0123456789\r\n01234567\r\n89");
      expect([-1, 0, 1, 2, 3, 4].map((r) => engine.rowContinues(r))).toEqual([null, false, true, false, false, null]);
    }, { scrollbackLines: 1000 });
  });
  it("engine history", () => {
    withScreen(80, 6, ({ engine }) => {
      write(engine, Array.from({ length: 40 }, (_, i) => `line ${String(i).padStart(2, "0")} end`).join("\r\n"));
      expect([
        engine.history(), engine.textOf({ start: { x: 0, y: 0 }, end: { x: 79, y: 1 } }), engine.lineAt({ x: 3, y: 39 }),
        engine.wordAt({ x: 6, y: 7 }), engine.wordAt({ x: 70, y: 7 }), engine.search("line 07"), engine.searchStep("older"),
      ]).toEqual([
        { scrollback: 34, total: 40, viewportTop: 34 }, "line 00 end\nline 01 end", { start: { x: 0, y: 39 }, end: { x: 10, y: 39 } },
        { start: { x: 5, y: 7 }, end: { x: 6, y: 7 } }, null, [{ start: { x: 0, y: 7 }, end: { x: 6, y: 7 } }], { start: { x: 0, y: 7 }, end: { x: 6, y: 7 } },
      ]);
      const scrolled = engine.history().viewportTop;
      expect(scrolled).toBeLessThanOrEqual(7);
      expect([rowAt(engine, 7 - scrolled), engine.search("absent"), engine.searchStep("newer")]).toEqual(["line 07 end", [], null]);
      engine.scrollFromBottom(0); expect(engine.history().viewportTop).toBe(34);
    }, { scrollbackLines: 1000 });
    const lines = bytesOf(Array.from({ length: 6000 }, (_, i) => `H${String(i).padStart(5, "0")} ${"x".repeat(100)}\r\n`).join(""));
    const keptRows = (engine: GhosttyEngine) => { try { engine.write(lines); return engine.history().scrollback; } finally { engine.dispose(); } };
    for (const eng of [screenEngine(120, 40, { scrollbackLines: 2000 }).engine, (() => { const e = screenEngine(120, 40, { scrollbackLines: 500 }).engine; e.setScrollback(2000); return e; })()]) {
      const kept = keptRows(eng); expect(kept).toBeGreaterThan(1500); expect(kept).toBeLessThanOrEqual(2040);
    }
    const browsers = new GhosttyEngine(shared, 120, 40, XTERM); browsers.setScrollback(2000);
    expect(keptRows(browsers)).toBeLessThan(1000);
  });
  it("engine refuses every call after a trap in its module", () => {
    const { base: exports, module } = modWith(() => ({ ghostty_terminal_vt_write: trapError }));
    const first = screenEngine(20, 4, {}, module), second = screenEngine(20, 4, {}, module), trap = thrown(() => write(first.engine, "x"));
    expect([trap instanceof WebAssembly.RuntimeError, module.trap]).toEqual([true, trap as WebAssembly.RuntimeError]);
    for (const r of [thrown(() => first.engine.modes()), thrown(() => second.engine.encodePaste("x")), thrown(() => new GhosttyEngine(module, 20, 4, { widths: "core", images: false }))]) {
      expect([r instanceof Error, r instanceof WebAssembly.RuntimeError, (r as Error).cause]).toEqual([true, false, trap]);
    }
    const browsers = new GhosttyModule({ ...exports, ghostty_terminal_vt_write: trapError, ghostty_terminal_resize: trapError });
    withRaw(20, 4, XTERM, (failing) => withRaw(20, 4, XTERM, (other) => {
      expect([thrown(() => write(failing, "x")) instanceof WebAssembly.RuntimeError, thrown(() => failing.resize(30, 5, 8, 16)) instanceof WebAssembly.RuntimeError, browsers.trap]).toEqual([true, true, null]);
      other.setColors({ foreground: [1, 2, 3], background: null, cursor: null, palette: [] });
      expect(other.frame(() => {})).toBe(true);
    }, browsers), browsers);
    let trapCapture = false;
    const { module: capturing } = modWith((b) => ({ ghostty_render_state_update: (s, t) => { if (trapCapture) trapError(); return b.ghostty_render_state_update(s, t); } }));
    const held = screenEngine(20, 3, {}, capturing);
    write(held.engine, "A"); trapCapture = true;
    const captureTrap = thrown(() => write(held.engine, "\x1b[?2026hB"));
    expect([captureTrap instanceof WebAssembly.RuntimeError, capturing.trap, (thrown(() => held.engine.modes()) as Error).cause]).toEqual([true, captureTrap as WebAssembly.RuntimeError, captureTrap]);
  });
  it("engine input buffer order", () => {
    const calls = (events: EngineOptions["events"]) => {
      const seen: string[] = [];
      const { module } = modWith((b) => ({
        ghostty_wasm_alloc: (l) => { seen.push(`alloc ${l}`); return b.ghostty_wasm_alloc(l); },
        ghostty_wasm_free: (p, l) => { seen.push(`free ${l}`); b.ghostty_wasm_free(p, l); },
      }));
      return withRaw(20, 4, { ...XTERM, events }, (engine) => {
        seen.length = 0;
        for (const size of [100_000, 200_000, 400_000]) engine.write(new Uint8Array(size).fill(0x41));
        return [...seen];
      }, module);
    };
    expect([calls(undefined), calls({})]).toEqual([
      ["alloc 100000", "free 100000", "alloc 200000", "free 200000", "alloc 400000"],
      ["alloc 100000", "alloc 200000", "free 100000", "alloc 400000", "free 200000"],
    ]);
    let room = true;
    const { module: full } = modWith((b) => ({ ghostty_wasm_alloc: (l) => (room ? b.ghostty_wasm_alloc(l) : 0) }));
    const browsers = new GhosttyEngine(full, 20, 4, XTERM); room = false;
    expect(message(() => write(browsers, "A"))).toBe("returned");
  });
});

describe("a screen engine's size, slot and hold", () => {
  it("resizes to the size it has again once the program switched its columns, and skips it while nothing changed the grid", () => {
    let resizes = 0;
    const { module: counting } = modWith((b) => ({ ghostty_terminal_resize: (...a) => { resizes++; return b.ghostty_terminal_resize(...a); } }));
    withScreen(80, 24, ({ engine }) => {
      engine.resize(80, 24, 8, 16); engine.resize(80, 24, 8, 16); write(engine, "hello\x1b[1mbold\x1b[0m"); engine.resize(80, 24, 8, 16);
      expect(resizes).toBe(1);
      write(engine, "\x1b[?40h\x1b[?3h"); engine.resize(80, 24, 8, 16); expect(resizes).toBe(2);
      write(engine, "\x1b[2JX");
      let drawn = 0;
      engine.frameAll((_y, runs) => { for (const r of runs) drawn = Math.max(drawn, r.x + r.cells.reduce((w, c) => w + (c.wide ? 2 : 1), 0)); });
      expect(drawn).toBe(80);
    }, {}, counting);
  });
  it("refuses a handle slot the module had no room for before any call writes through it, and frees its slot whatever comes", () => {
    let terminals = 0, freed = 0, room = true;
    const { base: real, module: noSlot } = modWith((b) => ({ ghostty_wasm_alloc_opaque: () => 0, ghostty_terminal_new: (...a) => { terminals++; return b.ghostty_terminal_new(...a); } }));
    const low = () => [...new Uint8Array(real.memory.buffer, 0, 16)], before = low();
    expect([message(() => newCore(noSlot)), terminals, low()]).toEqual(["ghostty-vt: no memory for the engine's handle slot", 0, before]);
    const { module: counting } = modWith((b) => ({ ghostty_wasm_free_opaque: (s) => { freed++; b.ghostty_wasm_free_opaque(s); }, ghostty_wasm_alloc: (l) => (room ? b.ghostty_wasm_alloc(l) : 0) }));
    withScreen(20, 4, () => { expect(freed).toBe(1); }, {}, counting);
    room = false;
    expect(message(() => newCore(counting))).toStartWith("ghostty-vt: no memory for the engine's scratch block");
    expect(freed).toBe(2);
  });
  it("answers a size report and bounds the mouse by the grid a program switched to, not the size it was given", () => {
    withScreen(80, 24, ({ engine, replies }) => {
      const click = () => text(engine.encodeMouse({ action: "press", button: "left", col: 100, row: 0 }));
      engine.resize(80, 24, 8, 16); write(engine, "\x1b[?40h\x1b[?3h\x1b[?1000h\x1b[?1006h\x1b[18t");
      expect({ replies, click: click() }).toEqual({ replies: ["\x1b[8;24;132t"], click: "\x1b[<0;101;1M" });
      write(engine, "\x1b[?3l\x1b[18t");
      expect({ replies, click: click() }).toEqual({ replies: ["\x1b[8;24;132t", "\x1b[8;24;80t"], click: "" });
    });
  });
  it("begins and ends a hold through setMode(2026) as the program's own bytes would, each reported once", () => {
    withScreen(20, 2, ({ engine, holds }) => {
      write(engine, "A\x1b[?2026hB"); expect({ row: rowAt(engine), holds }).toEqual({ row: "A", holds: [true] });
      engine.setMode(2026, false); expect({ sync: engine.modes().syncOutput, row: rowAt(engine), holds }).toEqual({ sync: false, row: "AB", holds: [true, false] });
      engine.setMode(2026, false); expect(holds).toEqual([true, false]);
      engine.setMode(2026, true); write(engine, "C"); expect({ sync: engine.modes().syncOutput, row: rowAt(engine), holds }).toEqual({ sync: true, row: "AB", holds: [true, false, true] });
      engine.releaseHold(); expect({ row: rowAt(engine), holds }).toEqual({ row: "ABC", holds: [true, false, true, false] });
    });
  });
});
