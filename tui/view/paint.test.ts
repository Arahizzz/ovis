import { afterAll, describe, expect, test } from "bun:test";
import type { LayoutNode } from "../../server/herdr-core/layout-doc.ts";
import { GhosttyEngine, GhosttyModule } from "../../shared/ghostty/engine.ts";
import { createEmulator } from "../emulator/ghostty.ts";
import { type Emulator, type EngineEvents, STYLE_INVERSE, type WrittenColor } from "../emulator/index.ts";
import { cellsOf, holds, intersect, type PaneCells, regions, type Rect, type Regions } from "./geometry.ts";
import { PaneGrid } from "./grid.ts";
import { hostLayout } from "./host-layout.ts";
import { type Frame, type HitTarget, Painter, type PaneScene, type Part, type Scene } from "./paint.ts";

const rect = (x: number, y: number, width: number, height: number): Rect => ({ x, y, width, height });
const part = (key: string, r: Rect, draw: Part["draw"], version = 0): Part => ({ key, rect: r, version, draw });

function placeholderChrome(regs: Regions, panes: readonly PaneCells[]): Part[] {
  const filled = (key: string, r: Rect, mark: string, color: number): Part =>
    part(key, r, (c) => { c.fill(c.style({ fg: color }), mark); c.hit(r, key); });
  const borders = panes.filter(({ outer, inner }) => outer.width !== inner.width).map(({ pane, outer }) =>
    part(`border ${pane}`, outer, (c) => {
      const style = c.style({ fg: 8 });
      const [right, bottom] = [outer.x + outer.width - 1, outer.y + outer.height - 1];
      for (let col = outer.x; col <= right; col++) {
        const ch = col === outer.x || col === right ? "+" : "-";
        c.put(col, outer.y, ch, 1, style);
        c.put(col, bottom, ch, 1, style);
      }
      for (let row = outer.y + 1; row < bottom; row++) { c.put(outer.x, row, "|", 1, style); c.put(right, row, "|", 1, style); }
    }));
  return [filled("sidebar", regs.sidebar, ".", 4), filled("tabs", regs.tabBar, "-", 6), filled("mode", regs.modeBar, "=", 3), ...borders];
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const inside = (outer: Rect, inner: Rect): boolean => inner.width <= 0 || inner.height <= 0 || JSON.stringify(intersect(outer, inner)) === JSON.stringify(inner);
const made: Emulator[] = [];
afterAll(() => { for (const em of made) em.dispose(); });

async function emulator(cols: number, rows: number, events: EngineEvents = {}): Promise<Emulator> {
  const result = await createEmulator({ cols, rows, events });
  if (!result.ok) throw new Error(`emulator ${cols}x${rows}: ${result.error.message}`);
  made.push(result.value);
  return result.value;
}

function feed(target: Emulator, bytes: string | Uint8Array): void {
  const result = target.write(typeof bytes === "string" ? encoder.encode(bytes) : bytes);
  if (!result.ok) throw new Error(`write: ${result.error.message}`);
}

async function hostOf(cols: number, rows: number): Promise<Emulator> {
  const host = await emulator(cols, rows);
  feed(host, "\x1b[?1049h");
  return host;
}

interface Cell { text: string; width: number; fg: WrittenColor | null; bg: WrittenColor | null; flags: number }

function hostCells(host: Emulator, cols: number, rows: number): Cell[] {
  const cells: Cell[] = Array.from({ length: cols * rows }, () => ({ text: " ", width: 1, fg: null, bg: null, flags: 0 }));
  const drawn = host.frameAll((y, runs) => {
    for (const run of runs) {
      let x = run.x;
      for (const cell of run.cells) {
        if (x >= cols || y >= rows) break;
        cells[y * cols + x] = { text: cell.text, width: cell.wide ? 2 : 1, fg: run.fg, bg: run.bg, flags: run.flags };
        if (cell.wide && x + 1 < cols) cells[y * cols + x + 1] = { text: "", width: 0, fg: run.fg, bg: run.bg, flags: run.flags };
        x += cell.wide ? 2 : 1;
      }
    }
  });
  if (!drawn.ok) throw new Error(drawn.error.message);
  return cells;
}

const modelCells = (painter: Painter): Cell[] => painter.screen.text.map((text, i) => ({ text, width: painter.screen.width[i]!, ...painter.styles.get(painter.screen.style[i]!) }));
const sameColor = (a: WrittenColor | null, b: WrittenColor | null): boolean => a === b || (Array.isArray(a) && Array.isArray(b) && a[0] === b[0] && a[1] === b[1] && a[2] === b[2]);
const sameCell = (a: Cell, b: Cell): boolean => a.text === b.text && a.width === b.width && a.flags === b.flags && sameColor(a.fg, b.fg) && sameColor(a.bg, b.bg);

function mismatch(host: Emulator, painter: Painter): string | null {
  const { cols, rows } = painter.screen;
  const [seen, want] = [hostCells(host, cols, rows), modelCells(painter)];
  for (let i = 0; i < want.length; i++) if (!sameCell(seen[i]!, want[i]!)) return `cell ${i % cols},${Math.floor(i / cols)}: host ${JSON.stringify(seen[i])} model ${JSON.stringify(want[i])}`;
  return null;
}

function hostCursor(host: Emulator): { col: number; row: number; visible: boolean; shape: string; blinking: boolean } {
  const read = () => {
    host.frameAll(() => {});
    const cursor = host.cursorState();
    if (!cursor.ok) throw new Error(cursor.error.message);
    return cursor.value;
  };
  const cursor = read();
  if (cursor.visible) return { col: cursor.x, row: cursor.y, visible: true, shape: cursor.style, blinking: cursor.blinking };
  feed(host, "\x1b[?25h");
  const parked = read();
  feed(host, "\x1b[?25l");
  read();
  return { col: parked.x, row: parked.y, visible: false, shape: "block", blinking: false };
}

function expectReplay(host: Emulator, painter: Painter, frame: Frame): void {
  expect(mismatch(host, painter)).toBeNull();
  const cursor = hostCursor(host);
  expect(frame.cursor.visible ? cursor : { ...cursor, shape: "block", blinking: false }).toEqual({ ...frame.cursor });
}

function addressed(bytes: Uint8Array, painter: Painter): Set<string> {
  const { screen: grid } = painter;
  const out = new Set<string>();
  const text = decoder.decode(bytes);
  let [row, col, i] = [0, 0, 0];
  while (i < text.length) {
    if (text[i] === "\x18") { i++; continue; }
    if (text[i] === "\x1b") {
      const match = /^\x1b\[([0-9;:? ]*)([A-Za-z])/.exec(text.slice(i, i + 64));
      if (!match) throw new Error(`unknown sequence at ${i}`);
      if (match[2] === "H") { const [r = "1", c = "1"] = match[1]!.split(";"); row = Number(r) - 1; col = Number(c) - 1; }
      i += match[0].length;
      continue;
    }
    const end = text.indexOf("\x1b", i) < 0 ? text.length : text.indexOf("\x1b", i);
    for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text.slice(i, end))) {
      if (segment === "\x18") continue;
      out.add(`${col},${row}`);
      const width = grid.width[row * grid.cols + col] === 2 ? 2 : 1;
      if (width === 2) out.add(`${col + 1},${row}`);
      col += width;
    }
    i = end;
  }
  return out;
}

function unplaced(bytes: Uint8Array): string[] {
  const text = decoder.decode(bytes);
  const out: string[] = [];
  for (const chunk of text.matchAll(/[^\x1b\x18]+/g)) {
    const after = text.slice(chunk.index + chunk[0].length);
    const parts = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(chunk[0])];
    for (const [i, { segment }] of parts.entries()) {
      if (!/^[\x20-\x7e]$/.test(segment) && (i < parts.length - 1 || !/^(?:\x1b\[\d+;\d+H|$)/.test(after))) out.push(segment);
    }
  }
  return out;
}

function styleChanges(painter: Painter): number {
  const { screen: grid } = painter;
  let [changes, last] = [0, -1];
  for (let i = 0; i < grid.text.length; i++) {
    if (grid.width[i] === 0) continue;
    if (grid.style[i] !== last) changes++;
    last = grid.style[i]!;
  }
  return changes + (last > 0 ? 1 : 0);
}

interface Shown { emulator: Emulator; grid: PaneGrid; held: { hold: boolean } }

function copy(shown: Shown): void {
  const result = shown.grid.copy(shown.emulator, shown.grid.allDirty);
  if (!result.ok) throw new Error(result.error.message);
}

const feedCopy = (shown: Shown, bytes: string | Uint8Array): void => { feed(shown.emulator, bytes); copy(shown); };

async function shownPane(painter: Painter, cols: number, rows: number, text = ""): Promise<Shown> {
  const held = { hold: false };
  const target = await emulator(cols, rows, { onHold: (hold) => { held.hold = hold; } });
  if (text) feed(target, text);
  const shown = { emulator: target, grid: new PaneGrid(painter.styles, cols, rows), held };
  copy(shown);
  return shown;
}

const paneScene = (id: string, shown: Shown, r: Rect, extra: Partial<PaneScene> = {}): PaneScene =>
  ({ id, rect: r, grid: shown.grid, live: true, hold: shown.held.hold, scrolledBack: false, ...extra });

function step(painter: Painter, host: Emulator | null, s: Scene, cut?: number): Frame {
  const frame = painter.paint(s);
  if (cut === undefined) { if (host && frame.bytes.length > 0) feed(host, frame.bytes); painter.taken(true); }
  else { if (host) feed(host, frame.bytes.subarray(0, cut)); painter.taken(false); }
  return frame;
}

async function setupHost(width: number, height: number, sync = true) {
  const painter = new Painter({ sync });
  const host = await hostOf(width, height);
  return {
    painter, host,
    step: (s: Scene, cut?: number) => step(painter, host, s, cut),
    replay: (s: Scene) => { const f = step(painter, host, s); expectReplay(host, painter, f); return f; },
    pane: (cols: number, rows: number, text = "") => shownPane(painter, cols, rows, text),
  };
}

const overlay = (key: string, r: Rect, text: string): Part => part(key, r, (c) => {
  c.fill(c.style({ bg: 236 }));
  c.print(r.x + 1, r.y, text, c.style({ fg: 15, bg: 236, flags: 1 }));
  c.hit(rect(r.x + 1, r.y, Math.min(r.width - 1, 4), 1), "close");
});

const scene = (width: number, height: number, rest: Partial<Scene>): Scene => ({ width, height, parts: [], panes: [], overlays: [], focus: null, input: null, ...rest });

const setCell = (grid: PaneGrid["grid"], W: number, row: number, col: number, text: string, width: number) => {
  const i = row * W + col;
  grid.text[i] = text;
  grid.width[i] = width;
  if (width === 2) { grid.text[i + 1] = ""; grid.width[i + 1] = 0; }
};

const invertedText = (painter: Painter, startRow = 0, endRow = painter.screen.rows): string => {
  const { screen } = painter;
  let out = "";
  for (let row = startRow; row < endRow; row++) {
    for (let col = 0; col < screen.cols; col++) {
      const at = row * screen.cols + col;
      if (screen.width[at] !== 0 && painter.styles.get(screen.style[at]!).flags & STYLE_INVERSE) out += screen.text[at]!;
    }
  }
  return out;
};

const LINES = [
  "\x1b[1;1H\x1b[31mred\x1b[0m plain \x1b[38;5;208m256\x1b[0m \x1b[38;2;10;200;30mtrue\x1b[0m \x1b[1;4:3mbold-curly\x1b[0m",
  "\x1b[2;1H한글 테스트 漢字 \x1b[7minverse\x1b[0m \x1b[48;5;24m bg \x1b[0m",
  "\x1b[3;1He\u0301 \u{1F469}\u200D\u{1F4BB} \u2764\uFE0F \x1b[9;53mstrike-over\x1b[0m",
].join("");

const span = (from: number, to: number, stepBy = 1): number[] => Array.from({ length: Math.floor((to - from) / stepBy) + 1 }, (_, i) => from + i * stepBy);
const SWEEP = [...new Set([
  0x20, 0x21, 0x30, 0x41, 0x61, 0x7c, 0x7e,
  ...span(0x1100, 0x115f, 4), 0x115f, ...span(0x1160, 0x11a7, 4), ...span(0x11a8, 0x11ff, 4),
  ...span(0xa960, 0xa97c, 4), ...span(0xd7b0, 0xd7c6, 4), ...span(0xd7cb, 0xd7fb, 6),
  0xac00, 0xac1c, 0xb098, 0xb2e4, 0xb77c, 0xb9c8, 0xbc14, 0xc0ac, 0xc544, 0xc790,
  0xac01, 0xac10, 0xd55c, 0xae00, 0xb2ec, 0xb9ce, 0xc12d, 0xd7a3,
  ...span(0x300, 0x36f, 6), 0x483, 0x591, 0x5b0, 0x610, 0x64b, 0x670, 0x93c, 0x941, 0x94d, 0xe31, 0xe34, 0x1ab0, 0x1dc0, 0x20d0, 0x20dd, 0x20e3, 0x302a, 0x3099, 0xfe20,
  ...span(0x1f3fb, 0x1f3ff), 0xe0020, 0xe0041, 0xe007f, 0x200c, ...span(0xfe00, 0xfe0f), 0xe0100, 0x200d,
  0x903, 0x93e, 0x93f, 0x940, 0x949, 0x94e, 0xe33, 0xeb3, 0x1031, 0x9be, 0xa3e, 0xbbf, 0x102b, 0x1b04,
  ...span(0x600, 0x605), 0x6dd, 0x70f, 0x890, 0x8e2, 0xd4e, 0x110bd, 0x111c2, 0x11a3a,
  ...span(0x1f1e6, 0x1f1ff),
  0xa9, 0xae, 0x203c, 0x2049, 0x2122, 0x2139, 0x231a, 0x2328, 0x23cf, 0x23e9, 0x25aa, 0x2600, 0x2614, 0x2639, 0x263a, 0x2640, 0x2642,
  0x2660, 0x2665, 0x2696, 0x26a1, 0x26bd, 0x2702, 0x2705, 0x2728, 0x2764, 0x27a1, 0x2b50, 0x3030, 0x303d, 0x3297, 0x1f004, 0x1f0cf,
  0x1f170, 0x1f300, 0x1f308, 0x1f377, 0x1f3c3, 0x1f408, 0x1f44d, 0x1f466, 0x1f467, 0x1f468, 0x1f469, 0x1f4bb, 0x1f600, 0x1f602,
  0x1f60d, 0x1f62d, 0x1f680, 0x1f6d2, 0x1f90c, 0x1f9d1, 0x1fae0, 0x1f9d1,
  0x4e00, 0x3042, 0x30a2, 0xff21, 0x3000, 0x20000, 0xe9, 0x3b1, 0x416, 0x627, 0x5d0, 0xe01, 0x915, 0x2500, 0x2588, 0xfffd,
  0xad, 0x200b, 0x200e, 0x2060, 0xfeff, 0x61c,
])];

const ATOMS = ["\u26BD\uFE0E", "\u26BD", "\u2764\uFE0F", "\u2764", "a\uFE0F", "\u{1F1FA}", "\u{1F1F0}\u{1F1F7}", "\uD55C", "\u1100", "\u1100\u1161", "e\u0301", "\u0301", "\u{1F469}\u200D\u{1F4BB}", "\u{1F600}\u200D", "\u{1F44D}\u{1F3FD}", "x", " ", "\u6F22", "\u200B", "\u0600a", "ab"];
const chromeText = (next: () => number): string => Array.from({ length: 1 + Math.floor(next() * 8) }, () => ATOMS[Math.floor(next() * ATOMS.length)]!).join("");

describe("the frame painter", () => {
  test("replay equals model", async () => {
    const [W, H] = [100, 20];
    const ctx = await setupHost(W, H);
    const shape = regions(W, H, { sidebar: 18 });
    const { panes } = cellsOf({ split: "right", ratio: 0.5, first: { leaf: "a" }, second: { leaf: "b" } }, shape.panes);
    const [a, b] = await Promise.all(panes.map((cells) => ctx.pane(cells.cols, cells.rows, LINES)));
    const build = (overlays: Part[]): Scene => scene(W, H, {
      parts: placeholderChrome(shape, panes), overlays, focus: "a",
      panes: [paneScene("a", a!, panes[0]!.inner), paneScene("b", b!, panes[1]!.inner)],
    });
    const help = overlay("help", rect(30, 6, 30, 5), "도움말 help ✓");

    expect(ctx.replay(build([help])).full).toBe(true);
    feedCopy(a!, "\x1b[4;1Hmore 한 line\r\n".repeat(30));
    const diff = ctx.replay(build([help]));
    expect([diff.full, diff.bytes.length > 0]).toEqual([false, true]);
    ctx.replay(build([]));
    feedCopy(b!, "\x1b[2J\x1b[5;3H\x1b[42m카드 \u{1F468}\u200D\u{1F469}\u200D\u{1F467}\x1b[0m");
    ctx.replay(build([]));
  });

  test("diff equals full", async () => {
    const [W, H] = [70, 14];
    const steps = [
      LINES, "\x1b[5;5H\x1b[33mchanged 한\x1b[0m", "\x1b[1;1H\x1b[2K\x1b[1;40H\u{1F469}\u200D\u{1F4BB}e\u0301",
      "\r\n".repeat(20) + "scrolled \u2764\uFE0F", "\x1b[3;3H\x1b[38;2;1;2;3;48;5;200mx\x1b[0m\x1b[?25l", "\x1b[?25h\x1b[6;10H\x1b[5 q",
    ];
    const ctx = await setupHost(W, H);
    const shown = await ctx.pane(52, 14);
    for (const [i, bytes] of steps.entries()) {
      feedCopy(shown, bytes);
      const now = scene(W, H, { focus: "p", panes: [paneScene("p", shown, rect(10, 1, 50, 12), { view: { col: 1, row: 2 } })] });
      const frame = ctx.replay(now);
      const fresh = new Painter({ sync: true }, ctx.painter.styles);
      const freshHost = await hostOf(W, H);
      const whole = step(fresh, freshHost, now);
      expect([whole.full, hostCells(ctx.host, W, H), hostCursor(ctx.host)]).toEqual([true, hostCells(freshHost, W, H), hostCursor(freshHost)]);
      if (i > 0) expect(frame.bytes.length).toBeLessThan(whole.bytes.length);
    }
  });

  test("one bracketed write", async () => {
    for (const sync of [true, false]) {
      const ctx = await setupHost(40, 8, sync);
      const shown = await ctx.pane(30, 6, `${LINES}\x1b[2;4H`);
      const build = () => scene(40, 8, { focus: "p", panes: [paneScene("p", shown, rect(2, 1, 30, 6))] });
      const frame = ctx.replay(build());
      const text = decoder.decode(frame.bytes);
      const [open, close] = ["\x1b[?2026h", "\x1b[?2026l"];
      if (sync) {
        expect([text.startsWith(`${open}\x1b[?25l`), text.endsWith(`\x1b[?25h${close}`), text.split(open).length - 1, text.split(close).length - 1]).toEqual([true, true, 1, 1]);
      } else {
        expect([text.includes("2026"), text.startsWith("\x1b[?25l"), text.endsWith("\x1b[?25h")]).toEqual([false, true, true]);
      }
      expect(text.match(/\x1b\[[0-9;:]*m/g)?.length).toBe(styleChanges(ctx.painter));
      expect([text.indexOf("\x1b[?25l") < text.indexOf("red"), text.indexOf("\x1b[?25h") === text.lastIndexOf("\x1b[?25h")]).toEqual([true, true]);
      expect(ctx.step(build()).bytes.length).toBe(0);
      feedCopy(shown, "\x1b[5;9H");
      const moved = ctx.replay(build());
      expect(decoder.decode(moved.bytes)).toBe(`${sync ? open : ""}\x1b[?25l\x1b[6;11H\x1b[?25h${sync ? close : ""}`);
    }
  });

  test("clip", async () => {
    const [W, H] = [50, 14];
    const ctx = await setupHost(W, H);
    const [paneRect, cover, view] = [rect(5, 2, 20, 8), rect(15, 4, 20, 3), { col: 6, row: 3 }];
    const fillRows = (base: number) => Array.from({ length: 16 }, (_, r) => `\x1b[${r + 1};1H${String.fromCharCode(base + r).repeat(40)}`).join("");
    const shown = await ctx.pane(40, 16, fillRows(65));
    const build = () => scene(W, H, {
      focus: "p", panes: [paneScene("p", shown, paneRect, { view })],
      parts: [part("frame", rect(0, 0, W, H), (c) => c.fill(c.style({ fg: 2 }), ":"))],
      overlays: [overlay("menu", cover, "menu")],
    });
    ctx.replay(build());
    expect(ctx.painter.screen.text[paneRect.y * W + paneRect.x]).toBe(String.fromCharCode(65 + view.row));
    feedCopy(shown, fillRows(97));
    const frame = ctx.replay(build());
    const cells = addressed(frame.bytes, ctx.painter);
    expect(cells.size).toBeGreaterThan(0);
    for (const cell of cells) {
      const [col, row] = cell.split(",").map(Number) as [number, number];
      expect({ cell, inPane: holds(paneRect, col, row), underOverlay: holds(cover, col, row) }).toEqual({ cell, inPane: true, underOverlay: false });
    }
  });

  test("wide and combining", async () => {
    const [W, H] = [24, 6];
    const ctx = await setupHost(W, H);
    const text = "\x1b[1;1H한글\u{1F469}\u200D\u{1F4BB}e\u0301x\x1b[2;1Habc한글\x1b[3;1He\u0301한x";
    const [left, right] = [await ctx.pane(12, 3, text), await ctx.pane(12, 3, text)];
    const build = () => scene(W, H, {
      focus: "l",
      parts: [part("ground", rect(0, 0, W, H), (c) => c.fill(c.style({ fg: 5 }), "#"))],
      panes: [paneScene("l", left, rect(2, 1, 7, 3), { view: { col: 1, row: 0 } }), paneScene("r", right, rect(12, 1, 5, 3))],
    });
    const frames = [ctx.replay(build())];
    const grid = ctx.painter.screen;
    const at = (col: number, row: number) => ({ text: grid.text[row * W + col], width: grid.width[row * W + col] });
    expect([at(2, 1), at(3, 1), at(5, 1), at(7, 1), at(8, 1)]).toEqual([{ text: " ", width: 1 }, { text: "글", width: 2 }, { text: "\u{1F469}\u200D\u{1F4BB}", width: 2 }, { text: "e\u0301", width: 1 }, { text: "x", width: 1 }]);
    expect([at(2, 2), at(3, 2), at(4, 2), at(6, 2), at(8, 2)]).toEqual([{ text: "b", width: 1 }, { text: "c", width: 1 }, { text: "한", width: 2 }, { text: "글", width: 2 }, { text: " ", width: 1 }]);
    expect([at(12, 1), at(14, 1), at(16, 1), at(17, 1), unplaced(frames[0]!.bytes)]).toEqual([{ text: "한", width: 2 }, { text: "글", width: 2 }, { text: " ", width: 1 }, { text: "#", width: 1 }, []]);

    feedCopy(left, "\x1b[1;7HE\u0301");
    frames.push(ctx.replay(build()));
    expect([at(7, 1), unplaced(frames[1]!.bytes)]).toEqual([{ text: "E\u0301", width: 1 }, []]);

    const wasm = Bun.file(new URL("../../shared/ghostty/ghostty-vt.wasm", import.meta.url));
    const { instance } = await WebAssembly.instantiate(await wasm.arrayBuffer());
    const term = new GhosttyEngine(new GhosttyModule(instance), W, H, { widths: "xterm", images: false });
    term.setMode(2027, true);
    try {
      for (const frame of frames) term.write(frame.bytes);
      for (let row = 0; row < H; row++) {
        const line = term.rowCells(row);
        for (let col = 0; col < W; col++) {
          const want = at(col, row);
          const cell = line?.[col];
          if (!cell) throw new Error(`browser engine has no cell at ${col},${row}`);
          const got: { col: number; row: number; text: string; width: number } = { col, row, text: want.width === 0 ? "" : cell.text || " ", width: cell.width };
          expect(got).toEqual({ col, row, text: want.text ?? "", width: want.width ?? -1 });
        }
      }
      expect(term.screenCursor()).toEqual({ x: frames[1]!.cursor.col, y: frames[1]!.cursor.row });
    } finally { term.dispose(); }

    const narrowed = await setupHost(8, 1);
    const glyph = (v: number, t: string) => part("glyph", rect(0, 0, 8, 1), (c) => c.put(2, 0, t, 1, c.style({ fg: 4, bg: [3, 185, 136], flags: 8 })), v);
    narrowed.replay(scene(8, 1, { parts: [glyph(0, "X")] }));
    narrowed.replay(scene(8, 1, { parts: [glyph(1, "\u26BD\uFE0E")] }));
    expect(narrowed.painter.screen.text.slice(2, 4)).toEqual(["\u26BD\uFE0E", " "]);

    const lastColumn = await setupHost(8, 2);
    lastColumn.replay(scene(8, 2, { parts: [part("edge", rect(0, 0, 8, 2), (c) => c.put(7, 0, "\u26BD\uFE0E", 1, 0))] }));
    expect(lastColumn.painter.screen.text[7]).toBe(" ");

    const covered = await setupHost(10, 1);
    const wide = await covered.pane(6, 1, "\uD55C\uAE00x");
    covered.replay(scene(10, 1, { panes: [paneScene("w", wide, rect(1, 0, 6, 1))], overlays: [overlay("o", rect(2, 0, 3, 1), "")] }));
    expect([covered.painter.screen.text[1], covered.painter.screen.width[1]]).toEqual([" ", 1]);
  });

  test("cursor", async () => {
    const [W, H] = [40, 12];
    const ctx = await setupHost(W, H);
    const shown = await ctx.pane(20, 6, "\x1b[2;4H\x1b[5 q");
    const r = rect(5, 2, 20, 6);
    const frameOf = (extra: Partial<PaneScene>, rest: Partial<Scene> = {}) => ({ ...ctx.replay(scene(W, H, { focus: "p", panes: [paneScene("p", shown, r, extra)], ...rest })).cursor });
    const parked = { col: 8, row: 3, visible: false, shape: "block", blinking: false } as const;
    expect(frameOf({})).toEqual({ col: 8, row: 3, visible: true, shape: "bar", blinking: true });
    for (const [extra, rest] of [[{ hold: true }, {}], [{ scrolledBack: true }, {}], [{ live: false }, {}], [{}, { input: "overlay" as const }]] as const) {
      expect(frameOf(extra, rest)).toEqual(parked);
    }
    expect(frameOf({}, { input: { col: 30, row: 10 } })).toEqual({ col: 30, row: 10, visible: true, shape: "bar", blinking: false });
    feedCopy(shown, "\x1b[4;7H\x1b[?25l");
    expect(frameOf({})).toEqual(parked);
    feedCopy(shown, "\x1b[?25h\x1b[2 q");
    expect(frameOf({})).toEqual({ col: 11, row: 5, visible: true, shape: "block", blinking: false });
    expect(frameOf({ view: { col: 8, row: 0 } })).toEqual({ col: 5, row: 5, visible: false, shape: "block", blinking: false });
    expect(ctx.step(scene(W, H, { panes: [paneScene("p", shown, r)] })).cursor.visible).toBe(false);
  });

  test("baseline", async () => {
    const [W, H] = [60, 10];
    const ctx = await setupHost(W, H);
    const shown = await ctx.pane(40, 8, LINES);
    const build = () => scene(W, H, {
      focus: "p", panes: [paneScene("p", shown, rect(10, 1, 40, 8))],
      parts: [part("side", rect(0, 0, 10, H), (c) => c.fill(c.style({ fg: 4 }), "."))],
    });
    ctx.replay(build());
    feedCopy(shown, "\x1b[6;1H\x1b[32mnew text 한글 here\x1b[0m");
    const cutFrame = ctx.painter.paint(build());
    feed(ctx.host, cutFrame.bytes.subarray(0, decoder.decode(cutFrame.bytes).lastIndexOf("\x1b[") + 3));
    ctx.painter.taken(false);
    const frame = ctx.replay(build());
    expect([frame.full, frame.bytes[0], addressed(frame.bytes, ctx.painter).size, ctx.step(build()).bytes.length]).toEqual([true, 0x18, W * H, 0]);
  });

  test("resize", async () => {
    const ctx = await setupHost(40, 12);
    const tree: LayoutNode = { split: "down", ratio: 0.5, first: { leaf: "a" }, second: { split: "right", ratio: 0.4, first: { leaf: "b" }, second: { leaf: "c" } } };
    const shown = new Map<string, Shown>(await Promise.all((["a", "b", "c"] as const).map(async (id) => [id, await ctx.pane(30, 10, LINES)] as const)));
    const build = (W: number, H: number) => {
      const shape = regions(W, H, { sidebar: 10 });
      const { panes } = cellsOf(tree, shape.panes);
      return scene(W, H, { focus: "a", parts: placeholderChrome(shape, panes), panes: panes.map((c) => paneScene(c.pane, shown.get(c.pane)!, c.inner)) });
    };
    ctx.replay(build(40, 12));
    for (const [W, H] of [[30, 8], [90, 30], [10, 3], [1, 1]] as const) {
      expect(ctx.host.resize(W, H, 0, 0).ok).toBe(true);
      const frame = ctx.replay(build(W, H));
      expect(frame.full).toBe(true);
      const cells = addressed(frame.bytes, ctx.painter);
      for (const cell of cells) {
        const [col, row] = cell.split(",").map(Number) as [number, number];
        expect({ cell, inside: col < W && row < H }).toEqual({ cell, inside: true });
      }
      expect(cells.size).toBe(W * H);
    }
    const empty = ctx.painter.paint(build(0, 0));
    expect([empty.bytes.length, ctx.painter.screen.text.length]).toEqual([0, 0]);
  });

  test("hit map", async () => {
    const painter = new Painter({ sync: true });
    const [W, H] = [100, 24];
    const shape = regions(W, H, { sidebar: 20 });
    const { panes } = cellsOf({ split: "right", ratio: 0.6, first: { leaf: "a" }, second: { leaf: "b" } }, shape.panes);
    const shownPanes = await Promise.all(panes.map((c) => shownPane(painter, c.cols, c.rows, LINES)));
    const parts = placeholderChrome(shape, panes);
    const menu = overlay("menu", rect(50, 8, 30, 6), "menu");
    const build = () => scene(W, H, { focus: "a", parts, overlays: [menu], panes: panes.map((c, i) => paneScene(c.pane, shownPanes[i]!, c.inner)) });
    const screen = rect(0, 0, W, H);
    const drawnRect = (target: HitTarget): Rect => "pane" in target ? panes.find(({ pane }) => pane === target.pane)!.inner : [...parts, menu].find(({ key }) => key === target.part)!.rect;
    const expected = (col: number, row: number): HitTarget | null => {
      if (holds(menu.rect, col, row)) return holds(rect(51, 8, 4, 1), col, row) ? { part: "menu", id: "close" } : { part: "menu", id: "" };
      const pane = panes.find(({ inner }) => holds(inner, col, row));
      if (pane) return { pane: pane.pane };
      const found = [...parts].reverse().find(({ rect: r }) => holds(r, col, row));
      return !found ? null : found.key.startsWith("border") ? { part: found.key, id: "" } : { part: found.key, id: found.key };
    };
    for (const round of [0, 1]) {
      const frame = step(painter, null, build());
      expect(frame.full).toBe(round === 0);
      for (const hit of frame.hits.hits) expect({ hit, inside: inside(drawnRect(hit.target), hit.rect) && inside(screen, hit.rect) }).toEqual({ hit, inside: true });
      const wrong: string[] = [];
      for (let row = 0; row < H; row++) for (let col = 0; col < W; col++) if (JSON.stringify(frame.hits.at(col, row)) !== JSON.stringify(expected(col, row))) wrong.push(`${col},${row}`);
      expect(wrong).toEqual([]);
    }
  });
});

describe("the frame painter, attempt 2", () => {
  test("chrome redraw keeps panes", async () => {
    const [W, H] = [30, 8];
    const ctx = await setupHost(W, H);
    const [inner, outer, menu] = [rect(5, 2, 20, 4), rect(4, 1, 22, 6), overlay("menu", rect(20, 3, 9, 3), "menu")];
    const shown = await ctx.pane(20, 4, LINES);
    const border = (version: number, mark: string) => part("border", outer, (c) => {
      const style = c.style({ fg: version + 1 });
      for (let col = outer.x; col < outer.x + outer.width; col++) { c.put(col, outer.y, mark, 1, style); c.put(col, outer.y + outer.height - 1, mark, 1, style); }
      for (let row = outer.y; row < outer.y + outer.height; row++) { c.put(outer.x, row, mark, 1, style); c.put(outer.x + outer.width - 1, row, mark, 1, style); }
    }, version);
    const title = part("title", rect(6, 1, 10, 1), (c) => { c.print(6, 1, "title \uD55C", 0); });
    const build = (v: number, m: string) => scene(W, H, { focus: "p", parts: [border(v, m), title], panes: [paneScene("p", shown, inner)], overlays: [menu] });
    const paneCells = () => {
      const out: string[] = [];
      for (let r = inner.y; r < inner.y + inner.height; r++) for (let c = inner.x; c < inner.x + inner.width; c++) if (!holds(menu.rect, c, r)) out.push(ctx.painter.screen.text[r * W + c]!);
      return out.join("");
    };
    ctx.replay(build(0, "|"));
    const before = paneCells();
    expect(before).toContain("red");
    const frame = ctx.replay(build(1, "#"));
    expect([frame.full, paneCells(), ctx.painter.screen.text[outer.y * W + outer.x], ctx.painter.screen.text.slice(W + 6, W + 11).join("")]).toEqual([false, before, "#", "title"]);
  });

  test("joined cells", async () => {
    for (const [left, right] of [["\u1100", "\uAC00"], ["\u1100", "\u1100"], ["\u1100", "\u1161"], ["\u{1F600}\u200D", "\u2764"], ["\u{1F1F0}", "\u{1F1F7}"], ["\u{1F44D}", "\u{1F3FD}"], ["\uD55C", "\uAE00"]] as const) {
      const ctx = await setupHost(8, 1);
      const shown = await ctx.pane(8, 1, `\x1b[1;5H${right}\x1b[1;3H${left}`);
      expect(shown.grid.grid.text[2]).toBe(left);
      ctx.replay(scene(8, 1, { panes: [paneScene("p", shown, rect(0, 0, 8, 1))] }));
      expect(ctx.painter.screen.text[2]).toBe(left);
    }
  });

  test("one column", async () => {
    for (const text of ["e\u0301", "\u2764\uFE0E", "\u2764\uFE0F", "\uD55C", "\u{1F469}\u200D\u{1F4BB}", "\u{1F1FA}", "x"]) {
      const one = await setupHost(1, 2);
      one.replay(scene(1, 2, { panes: [paneScene("p", await one.pane(4, 2, text), rect(0, 0, 1, 2))] }));
      const wider = await setupHost(5, 2);
      wider.replay(scene(5, 2, { parts: [part("ground", rect(0, 0, 5, 2), (c) => c.fill(0, "|"))], panes: [paneScene("p", await wider.pane(4, 2, text), rect(2, 0, 1, 2))] }));
    }
  });

  test("chrome text widths", async () => {
    const [W, H] = [30, 10];
    const ctx = await setupHost(W, H);
    const line = (v: number, texts: string[], cols: number[]) => part("line", rect(0, 0, W, H), (c) => texts.forEach((t, row) => c.print(cols[row]!, row, t, c.style({ fg: row % 8 }))), v);
    ctx.replay(scene(W, H, { parts: [line(0, ["\u26BD\uFE0Ex", "\u{1F1FA}x"], [0, 0])] }));
    const cells = (row: number) => [0, 1, 2].map((col) => [ctx.painter.screen.text[row * W + col], ctx.painter.screen.width[row * W + col]]);
    expect([cells(0), cells(1)]).toEqual([[["\u26BD\uFE0E", 1], ["x", 1], [" ", 1]], [["\u{1F1FA}", 2], ["", 0], ["x", 1]]]);
    const next = random(20);
    for (let frame = 0; frame < 20; frame++) {
      const texts = Array.from({ length: H }, () => chromeText(next));
      const cols = texts.map(() => (next() < 0.5 ? W - 1 - Math.floor(next() * 6) : Math.floor(next() * W)));
      const drawn = ctx.step(scene(W, H, { parts: [line(frame + 1, texts, cols)] }));
      const wrong = mismatch(ctx.host, ctx.painter);
      if (wrong) throw new Error(`frame ${frame} ${JSON.stringify(texts)} at ${JSON.stringify(cols)}: ${wrong}`);
      expectReplay(ctx.host, ctx.painter, drawn);
    }
  });

  test("invalidate", async () => {
    const [W, H] = [30, 6];
    const ctx = await setupHost(W, H);
    const shown = await ctx.pane(24, 4, LINES);
    const build = () => scene(W, H, { focus: "p", panes: [paneScene("p", shown, rect(3, 1, 24, 4))] });
    ctx.replay(build());
    feed(ctx.host, "\x1b[2J\x1b[3;3H\x1b[41mjunk\x1b[0m");
    ctx.painter.invalidate();
    const frame = ctx.replay(build());
    expect([frame.full, addressed(frame.bytes, ctx.painter).size, ctx.step(build()).bytes.length]).toEqual([true, W * H, 0]);
  });
});

describe("pair sweep", () => {
  test(`every ordered pair of ${SWEEP.length} code points in adjacent cells, and each alone at the screen's edges`, async () => {
    expect(SWEEP.length).toBeGreaterThanOrEqual(300);
    const texts = SWEEP.map((cp) => String.fromCodePoint(cp));
    const probe = await emulator(8, texts.length);
    feed(probe, texts.map((text, row) => `\x1b[${row + 1};3H${text}`).join(""));
    const widths = texts.map(() => 1);
    probe.frameAll((y, runs) => {
      for (const run of runs) {
        let x = run.x;
        for (const cell of run.cells) { if (x === 2 && cell.text === texts[y]) widths[y] = cell.wide ? 2 : 1; x += cell.wide ? 2 : 1; }
      }
    });

    const [W, H] = [200, 60];
    const ctx = await setupHost(W, H, false);
    const shown: Shown = { emulator: probe, grid: new PaneGrid(ctx.painter.styles, W, H), held: { hold: false } };
    let [row, col, pairs, frames, kept] = [0, 0, 0, 0, 0];
    const placed: [number, number, string][] = [];
    const flush = () => {
      shown.grid.allDirty = true;
      ctx.step(scene(W, H, { panes: [paneScene("p", shown, rect(0, 0, W, H))] }));
      frames++;
      const wrong = mismatch(ctx.host, ctx.painter);
      if (wrong) throw new Error(`pair frame ${frames}: ${wrong}`);
      for (const [r, c, t] of placed) if (ctx.painter.screen.text[r * W + c] === t) kept++;
      placed.length = 0;
      shown.grid.grid.clear();
      [row, col] = [0, 0];
    };
    for (const [a, left] of texts.entries()) {
      for (const [b, right] of texts.entries()) {
        const need = widths[a]! + widths[b]! + 1;
        if (col + need > W) { [row, col] = [row + 1, 0]; if (row === H) flush(); }
        setCell(shown.grid.grid, W, row, col, left, widths[a]!);
        setCell(shown.grid.grid, W, row, col + widths[a]!, right, widths[b]!);
        setCell(shown.grid.grid, W, row, col + widths[a]! + widths[b]!, "|", 1);
        placed.push([row, col + widths[a]!, right]);
        col += need;
        pairs++;
      }
    }
    flush();

    const edges = await setupHost(8, texts.length, false);
    const edgeGrid: Shown = { emulator: probe, grid: new PaneGrid(edges.painter.styles, 8, texts.length), held: { hold: false } };
    for (const [i, t] of texts.entries()) {
      setCell(edgeGrid.grid.grid, 8, i, 0, t, widths[i]!);
      const at = 8 - widths[i]!;
      edgeGrid.grid.grid.text[i * 8 + at - 1] = "a";
      setCell(edgeGrid.grid.grid, 8, i, at, t, widths[i]!);
    }
    edges.step(scene(8, texts.length, { panes: [paneScene("p", edgeGrid, rect(0, 0, 8, texts.length))] }));
    expect(mismatch(edges.host, edges.painter)).toBeNull();
    const single = await setupHost(1, texts.length, false);
    const singleGrid: Shown = { emulator: probe, grid: new PaneGrid(single.painter.styles, 1, texts.length), held: { hold: false } };
    texts.forEach((t, i) => { singleGrid.grid.grid.text[i] = t; });
    single.step(scene(1, texts.length, { panes: [paneScene("p", singleGrid, rect(0, 0, 1, texts.length))] }));
    expect(mismatch(single.host, single.painter)).toBeNull();
    console.log(`pair sweep: ${texts.length} code points, ${pairs} ordered pairs in ${frames} frames replayed equal; ${kept} right cells kept as written, ${pairs - kept} drawn as blanks; ${texts.length} x 3 edge cells equal`);
  }, 120_000);
});

describe("a neighbour's change", () => {
  type PairCase = { left: string; leftVersion: number; right: string; rightVersion: number };
  const sideBySide = (cases: PairCase[]): Scene => scene(32, Math.ceil(cases.length / 4), {
    parts: cases.flatMap((one, n) => {
      const [x, y] = [(n % 4) * 8, Math.floor(n / 4)];
      return [
        part(`l${n}`, rect(x, y, 4, 1), (c) => { c.print(x + 4 - hostLayout.layout(one.left).end, y, one.left, 0); }, one.leftVersion),
        part(`r${n}`, rect(x + 4, y, 2, 1), (c) => { c.print(x + 4, y, one.right, 0); }, one.rightVersion),
      ];
    }),
  });

  async function incrementalAgainstFresh(before: Scene, after: Scene): Promise<Painter> {
    const ctx = await setupHost(after.width, after.height, false);
    ctx.step(before);
    ctx.replay(after);
    const fresh = new Painter({ sync: false }, ctx.painter.styles);
    const freshHost = await hostOf(after.width, after.height);
    expectReplay(freshHost, fresh, step(fresh, freshHost, after));
    expect([modelCells(ctx.painter), hostCells(ctx.host, after.width, after.height)]).toEqual([modelCells(fresh), hostCells(freshHost, after.width, after.height)]);
    for (const target of [ctx.host, freshHost]) target.dispose();
    return ctx.painter;
  }

  test("a cell blanked for its left neighbour comes back when that neighbour changes, as a fresh paint draws it", async () => {
    const at = (left: string, leftVersion: number): Scene => scene(8, 1, {
      parts: [part("left", rect(0, 0, 2, 1), (c) => { c.print(0, 0, left, 0); }, leftVersion), part("right", rect(2, 0, 2, 1), (c) => { c.print(2, 0, "\uAC00", 0); })],
    });
    const painter = await incrementalAgainstFresh(at("\u1100", 0), at("xx", 1));
    expect(painter.screen.text.slice(0, 4)).toEqual(["x", "x", "\uAC00", ""]);
  });

  test("every change of a wide or narrow neighbour, on either side, paints what a fresh paint draws", async () => {
    const LEFTS = ["x", "xx", "\u1100", "\uAC00", "\u{1F600}\u200D", "e\u0301", "\u0301", "\u2764\uFE0E", " "];
    const RIGHTS = ["\uAC00", "x", "\u1161", "\u0301", "\u{1F600}", "\u2764\uFE0E"];
    const leftChanges = RIGHTS.flatMap((right) => LEFTS.flatMap((a) => LEFTS.filter((b) => b !== a).map((b) => [
      { left: a, leftVersion: 0, right, rightVersion: 0 }, { left: b, leftVersion: 1, right, rightVersion: 0 },
    ] as const)));
    const rightChanges = LEFTS.flatMap((left) => RIGHTS.flatMap((a) => RIGHTS.filter((b) => b !== a).map((b) => [
      { left, leftVersion: 0, right: a, rightVersion: 0 }, { left, leftVersion: 0, right: b, rightVersion: 1 },
    ] as const)));
    const all = [...leftChanges, ...rightChanges];
    await incrementalAgainstFresh(sideBySide(all.map(([b]) => b)), sideBySide(all.map(([, a]) => a)));
  }, 60_000);
});

describe("selection", () => {
  test("a pane's selection is drawn inverted from its first cell to its last, row by row, and drawn away when it ends", async () => {
    const ctx = await setupHost(8, 4, false);
    const shown = await ctx.pane(6, 3, "abcdef\r\nghijkl\r\nmnopqr");
    const r = rect(1, 1, 6, 3);
    ctx.step(scene(8, 4, { focus: "p", panes: [paneScene("p", shown, r)] }));
    expect(invertedText(ctx.painter)).toBe("");
    for (const [selection, expected] of [
      [{ start: { x: 4, y: 0 }, end: { x: 1, y: 1 } }, "efgh"],
      [{ start: { x: 1, y: 2 }, end: { x: 5, y: 1 } }, "lmn"],
      [undefined, ""],
    ] as const) {
      const frame = ctx.step(scene(8, 4, { focus: "p", panes: [paneScene("p", shown, r, selection ? { selection } : {})] }));
      expect([invertedText(ctx.painter), mismatch(ctx.host, ctx.painter), frame.bytes.length > 0]).toEqual([expected, null, true]);
    }
  });

  test("selecting a cell that is already inverse flips it back on the host", async () => {
    const ctx = await setupHost(3, 1, false);
    const shown = await ctx.pane(3, 1, "a\x1b[7mbc\x1b[0m");
    const r = rect(0, 0, 3, 1);
    const drawn = () => hostCells(ctx.host, 3, 1).map(({ text, flags }) => [text, Boolean(flags & STYLE_INVERSE)]);
    ctx.step(scene(3, 1, { focus: "p", panes: [paneScene("p", shown, r)] }));
    expect(drawn()).toEqual([["a", false], ["b", true], ["c", true]]);
    ctx.step(scene(3, 1, { focus: "p", panes: [paneScene("p", shown, r, { selection: { start: { x: 0, y: 0 }, end: { x: 1, y: 0 } } })] }));
    expect(drawn()).toEqual([["a", true], ["b", false], ["c", true]]);
  });

  test("a wide cell is drawn selected when either of its columns is in the selection", async () => {
    const ctx = await setupHost(12, 3, false);
    const shown = await ctx.pane(10, 1, "안녕하세요");
    const r = rect(1, 1, 10, 1);
    for (const [start, end, drawn] of [[1, 3, "안녕"], [3, 1, "안녕"], [1, 2, "안녕"], [2, 2, "녕"], [3, 3, "녕"], [0, 0, "안"], [4, 5, "하"]] as const) {
      ctx.step(scene(12, 3, { focus: "p", panes: [paneScene("p", shown, r, { selection: { start: { x: start, y: 0 }, end: { x: end, y: 0 } } })] }));
      expect({ start, end, drawn: invertedText(ctx.painter, 1, 2) }).toEqual({ start, end, drawn });
      expect(mismatch(ctx.host, ctx.painter)).toBeNull();
    }
    ctx.step(scene(12, 3, { focus: "p", panes: [paneScene("p", shown, rect(1, 1, 9, 1), { view: { col: 1, row: 0 }, selection: { start: { x: 0, y: 0 }, end: { x: 0, y: 0 } } })] }));
    expect([invertedText(ctx.painter, 1, 2), mismatch(ctx.host, ctx.painter)]).toEqual([" ", null]);
  });
});

describe("edges", () => {
  test("a 1x1 pane, no panes, a wide cell in the last column, a long cluster, and a pane removed between frames", async () => {
    const [W, H] = [12, 4];
    const ctx = await setupHost(W, H);
    const [tiny, marks, edge] = [await ctx.pane(1, 1, "Z"), await ctx.pane(4, 1, `e${"\u0301".repeat(10_000)}x\u{1F469}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}`), await ctx.pane(6, 1, "abcd한")];
    const frame = ctx.replay(scene(W, H, {
      focus: "t",
      panes: [paneScene("t", tiny, rect(0, 0, 1, 1)), paneScene("m", marks, rect(2, 1, 4, 1)), paneScene("e", edge, rect(7, 2, 6, 1))],
    }));
    expect([frame.full, ctx.painter.screen.text[0], ctx.painter.screen.text[W + 2], ctx.painter.screen.text[W + 2]!.startsWith("e\u0301\u0301"), ctx.painter.screen.text[2 * W + 11], ctx.painter.screen.width[2 * W + 11]])
      .toEqual([true, "Z", marks.grid.grid.text[0]!, true, " ", 1]);
    ctx.replay(scene(W, H, { focus: "t", panes: [paneScene("t", tiny, rect(0, 0, 1, 1))] }));
    expect(ctx.painter.screen.text.filter((t) => t !== " ")).toEqual(["Z"]);
    const empty = ctx.replay(scene(W, H, {}));
    expect([ctx.painter.screen.text.every((t) => t === " "), empty.cursor.visible]).toEqual([true, false]);
  });
});

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SEED = Number(process.env["PAINT_SEED"] ?? 20261117);
const SCENES = 300;
const PIECES = [
  "hello ", "world", "x", "  ", "한글", "테스트 ", "漢字", "\u{1F469}\u200D\u{1F4BB}", "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}", "\u{1F1F0}\u{1F1F7}",
  "\u{1F44D}\u{1F3FD}", "e\u0301", "a\u0308\u0323", "\u2764\uFE0F", "\u26BD\uFE0E", "\u0301", "\u{1F3FB}", "\t", "\r\n", "\n", "\x1b[K", "\x1b[1J",
  "\x1b[S", "\x1b[2T", "\x1b[L", "\x1b[P", "\x1b[3@", "\x1b[0m", "\x1b[?25l", "\x1b[?25h", "\x1b[3 q", "\x1b[6 q",
  "\u1100", "\u1161", "\u11A8", "\u{1F600}\u200D", "a\uFE0F", "\u2764\uFE0E", "\u{1F1FA}", "\u0600", "\u0903", "\u200B",
];
const JOINERS = ["\u1100", "\uAC00", "\u1161", "\u11A8", "\u{1F600}\u200D", "\u2764", "\u{1F1F0}", "\u{1F1F7}", "\u{1F44D}", "\u{1F3FD}", "\u0301", "\uFE0F", "\uFE0E", "a", "\u0600", "\u0903"];

function randomText(next: () => number, cols: number, rows: number): string {
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
  const n = (max: number) => Math.floor(next() * max);
  const color = () => {
    const kind = n(4);
    return kind === 0 ? `${30 + n(8)}` : kind === 1 ? `${90 + n(8)}` : kind === 2 ? `38;5;${n(256)}` : `38;2;${n(256)};${n(256)};${n(256)}`;
  };
  let out = "";
  for (let i = 0, count = 5 + n(60); i < count; i++) {
    const roll = next();
    if (roll < 0.06) { const [row, col] = [1 + n(rows), 1 + n(cols)]; out += `\x1b[${row};${col + 2}H${pick(JOINERS)}\x1b[${row};${col}H${pick(JOINERS)}`; }
    else if (roll < 0.12) out += `\x1b[${1 + n(rows)};${1 + n(cols)}H`;
    else if (roll < 0.22) out += `\x1b[${color()}m`;
    else if (roll < 0.28) out += `\x1b[${color().replace(/^3/, "4").replace(/^9/, "10")}m`;
    else if (roll < 0.34) out += `\x1b[${pick(["1", "2", "3", "4", "4:2", "4:3", "4:4", "4:5", "5", "7", "8", "9", "53", "21", "22", "24"])}m`;
    else if (roll < 0.36) out += "x".repeat(n(cols * 2));
    else out += pick(PIECES);
  }
  return out;
}

function randomTree(next: () => number, ids: string[]): LayoutNode {
  if (ids.length === 1) return { leaf: ids[0]! };
  const cut = 1 + Math.floor(next() * (ids.length - 1));
  return { split: next() < 0.5 ? "right" : "down", ratio: 0.2 + next() * 0.6, first: randomTree(next, ids.slice(0, cut)), second: randomTree(next, ids.slice(cut)) };
}

function titlePart(next: () => number, W: number, H: number, version: number): Part {
  const r = rect(Math.floor(next() * W), Math.floor(next() * H), 1 + Math.floor(next() * 40), 1 + Math.floor(next() * 3));
  const texts = [chromeText(next), chromeText(next)];
  const cols = [r.x + Math.floor(next() * r.width), r.x + r.width - 1 - Math.floor(next() * 3)];
  return part("title", r, (c) => texts.forEach((t, i) => c.print(cols[i]!, r.y + i, t, c.style({ fg: 2 + i }))), version);
}

describe("property", () => {
  test(`replay equals model over ${SCENES} seeded random scenes (seed ${SEED})`, async () => {
    const next = random(SEED);
    const n = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
    let [frames, checked, cuts] = [0, 0, 0];
    for (let sceneNo = 0; sceneNo < SCENES; sceneNo++) {
      const painter = new Painter({ sync: next() < 0.8 });
      const size = (): [number, number] => (next() < 0.08 ? [n(1, 3), n(1, 30)] : [n(20, 200), n(6, 60)]);
      let [W, H] = size();
      const host = await hostOf(W, H);
      const ids = Array.from({ length: n(1, 6) }, (_, i) => `p${i}`);
      const tree = randomTree(next, ids);
      const chrome = { sidebar: n(0, 30) };
      const borders = next() < 0.6;
      const panes = new Map<string, Shown & { view: { col: number; row: number }; scrolled: boolean }>();
      const owned: Emulator[] = [host];
      const layout = () => { const shape = regions(W, H, chrome); return { shape, cells: cellsOf(tree, shape.panes, { borders }).panes }; };
      for (const cells of layout().cells) {
        const shown = await shownPane(painter, Math.max(1, cells.cols + n(-3, 6)), Math.max(1, cells.rows + n(-2, 4)));
        owned.push(shown.emulator);
        panes.set(cells.pane, { ...shown, view: { col: 0, row: 0 }, scrolled: false });
      }
      for (let f = 0, frameCount = n(2, 5); f < frameCount; f++) {
        if (f > 0 && next() < 0.2) { [W, H] = size(); expect(host.resize(W, H, 0, 0).ok).toBe(true); }
        const { shape, cells } = layout();
        for (const pane of cells) {
          const shown = panes.get(pane.pane)!;
          if (next() < 0.15) {
            const [cols, rows] = [Math.max(1, pane.cols + n(-3, 6)), Math.max(1, pane.rows + n(-2, 4))];
            expect(shown.emulator.resize(cols, rows, 0, 0).ok).toBe(true);
            shown.grid.resize(cols, rows);
          }
          const { cols, rows } = shown.grid.grid;
          if (next() < 0.8) feed(shown.emulator, randomText(next, cols, rows));
          if (next() < 0.05) feed(shown.emulator, shown.held.hold ? "\x1b[?2026l" : "\x1b[?2026h");
          if (next() < 0.1) { shown.scrolled = !shown.scrolled; expect(shown.emulator.scrollFromBottom(shown.scrolled ? n(1, 5) : 0).ok).toBe(true); }
          shown.view = { col: n(0, Math.max(0, cols - pane.inner.width + 2)), row: n(0, Math.max(0, rows - pane.inner.height + 2)) };
          copy(shown);
        }
        const overlays: Part[] = next() < 0.4 ? [overlay("o", rect(n(-5, W), n(-2, H), n(1, 40), n(1, 10)), chromeText(next))] : [];
        const focus = next() < 0.9 ? ids[n(0, ids.length - 1)]! : null;
        const inputRoll = next();
        const sceneNow = scene(W, H, {
          parts: [...placeholderChrome(shape, cells), titlePart(next, W, H, n(0, 1))],
          panes: cells.map((p) => { const s = panes.get(p.pane)!; return paneScene(p.pane, s, p.inner, { view: s.view, scrolledBack: s.scrolled, live: next() < 0.9 }); }),
          overlays, focus,
          input: inputRoll < 0.85 ? null : inputRoll < 0.92 ? "overlay" : { col: n(0, W - 1), row: n(0, H - 1) },
        });
        const cut = next() < 0.12;
        const frame = painter.paint(sceneNow);
        frames++;
        if (cut) { cuts++; feed(host, frame.bytes.subarray(0, Math.floor(next() * frame.bytes.length))); painter.taken(false); continue; }
        if (frame.bytes.length > 0) feed(host, frame.bytes);
        painter.taken(true);
        const wrong = mismatch(host, painter);
        if (wrong) throw new Error(`seed ${SEED} scene ${sceneNo} frame ${f} (${W}x${H}): ${wrong}`);
        const fresh = new Painter({ sync: false }, painter.styles);
        fresh.paint(sceneNow);
        const [incremental, whole] = [modelCells(painter), modelCells(fresh)];
        const stale = incremental.findIndex((cell, i) => !sameCell(cell, whole[i]!));
        if (stale >= 0) throw new Error(`seed ${SEED} scene ${sceneNo} frame ${f}: cell ${stale % W},${Math.floor(stale / W)} is ${JSON.stringify(incremental[stale])} but a fresh paint gives ${JSON.stringify(whole[stale])}`);
        const cursor = hostCursor(host);
        const want = frame.cursor.visible ? frame.cursor : { ...frame.cursor };
        const seen = frame.cursor.visible ? cursor : { ...cursor, shape: "block", blinking: false };
        if (JSON.stringify(seen) !== JSON.stringify(want)) throw new Error(`seed ${SEED} scene ${sceneNo} frame ${f}: cursor ${JSON.stringify(seen)} want ${JSON.stringify(want)}`);
        checked++;
      }
      for (const target of owned) target.dispose();
    }
    console.log(`property: seed ${SEED}, ${SCENES} scenes, ${frames} frames, ${checked} replayed and equal to the host and to a fresh paint, ${cuts} not taken whole`);
    expect(checked).toBeGreaterThan(SCENES);
  }, 600_000);
});
