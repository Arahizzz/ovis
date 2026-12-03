import { afterEach, describe, expect, it } from "bun:test";
import { FRAME_DATA, HcConnection } from "../../server/herdr-core/connection.ts";
import type { FakeHcCore } from "../../server/herdr-core/core.fake.ts";
import { OVIS_LAYOUT_DOC } from "../../server/herdr-core/layout-doc.ts";
import { PANE_NAME_LABEL } from "../../server/herdr-core/snapshot.ts";
import { MAX_OSC52_BYTES } from "../../shared/osc52.ts";
import { createEmulator } from "../emulator/ghostty.ts";
import { STYLE_INVERSE } from "../emulator/index.ts";
import type { MouseInput } from "../model/effects.ts";
import { demo } from "../testing/fixtures/demo.ts";
import { keyBytes } from "../testing/keys.ts";
import { Run } from "../testing/run.ts";
import { selectionColors } from "./chrome.ts";
import { type PaneLook, Pointer, type PointerAct, type PointerScene } from "./mouse.ts";
import { HitMap } from "./paint.ts";

const TEST_MS = 120_000;
const EMULATOR = {};
const MOUSE_DRAG = "\x1b[?1002h\x1b[?1006h";

const lookA = (programMouse: boolean, history = { scrollback: 20, total: 28, viewportTop: 20 }): PaneLook & { contentVersion: number } => ({
  rect: { x: 0, y: 1, width: 9, height: 5 }, top: 2, left: 0, grid: { cols: 9, rows: 8 }, programMouse, altScreen: false, screen: 0, emulator: EMULATOR, history, contentVersion: 0,
});
const HITS = new HitMap([
  { rect: { x: 0, y: 0, width: 20, height: 1 }, target: { part: "tabs", id: "" } },
  { rect: { x: 0, y: 0, width: 3, height: 1 }, target: { part: "tabs", id: "tab:T2" } },
  { rect: { x: 4, y: 0, width: 2, height: 1 }, target: { part: "tabs", id: "toggle_sidebar" } },
  { rect: { x: 7, y: 0, width: 3, height: 1 }, target: { part: "side", id: "workspace:W2" } },
  { rect: { x: 11, y: 0, width: 3, height: 1 }, target: { part: "side", id: "agent:b" } },
  { rect: { x: 0, y: 1, width: 9, height: 5 }, target: { pane: "a" } },
  { rect: { x: 9, y: 1, width: 2, height: 5 }, target: { part: "borders", id: "split_0_root" } },
  { rect: { x: 11, y: 1, width: 9, height: 5 }, target: { pane: "b" } },
]);

const sceneOf = (focus: string, look: PaneLook | null): PointerScene => ({
  hits: HITS, focus,
  tab: { id: "T1", root: { split: "right", ratio: 0.5, first: { leaf: "a" }, second: { leaf: "b" } } },
  splits: [{ id: "split_0_root", direction: "right", rect: { x: 0, y: 1, width: 20, height: 5 }, divider: { x: 9, y: 1, width: 2, height: 5 } }],
  look: (pane) => (pane === "a" ? look : null),
  painted: (pane) => (pane === "a" && look ? { ...look, contentVersion: 0 } : null),
  boxAt: () => null, passthrough: () => false, sidebarCollapsed: false, overlay: null, overlayShown: true,
});

type Ev = [action: MouseInput["action"], button: MouseInput["button"] | null, col: number, row: number, shift?: boolean];
const ev = ([action, button, col, row, shift]: Ev): MouseInput => ({ type: "mouse", action, ...(button === null ? {} : { button }), mods: shift ? { shift: true } : {}, col, row, at: 1 });
const fwd = (e: Ev): PointerAct => ({ kind: "forward", pane: "a", event: ev(e) });
const divAct = (ratio: number, done: boolean): PointerAct => ({ kind: "divider", grab: 1, tab: "T1", name: { first: "a", second: "b", direction: "right" }, ratio, done });

it("a stale queued continuation cannot release a newer program grab", () => {
  const pointer = new Pointer();
  const scene = { ...sceneOf("a", lookA(true)), passthrough: () => true };
  pointer.mouse("screen", ev(["press", "right", 3, 2]), scene);
  const oldMotion = pointer.defer().bind(ev(["motion", "right", 4, 2]), scene);
  pointer.mouse("screen", ev(["release", "right", 4, 2]), scene);
  pointer.mouse("screen", ev(["press", "right", 5, 3]), scene);
  expect([oldMotion("screen", scene), pointer.mouse("screen", ev(["release", "right", 6, 4]), scene)]).toEqual([[], [fwd(["release", "right", 6, 5])]]);
});

const RULES: [name: string, focus: string, programMouse: boolean, events: Ev[], acts: PointerAct[][]][] = [
  ["a press on a pane with a mouse mode goes to it in its grid's cells, the drag and the release too",
    "a", true, [["press", "left", 3, 2], ["motion", "left", 4, 4], ["release", "left", 4, 4]], [[fwd(["press", "left", 3, 3])], [fwd(["motion", "left", 4, 5])], [fwd(["release", "left", 4, 5])]]],
  ["a drag out of the pane is clamped to its cells", "a", true, [["press", "left", 3, 2], ["motion", "left", 15, 9]], [[fwd(["press", "left", 3, 3])], [fwd(["motion", "left", 8, 6])]]],
  ["a forwarded release ends the grab, so a later drag without a new press goes nowhere",
    "a", true, [["press", "left", 3, 2], ["release", "left", 4, 2], ["motion", "left", 5, 2]], [[fwd(["press", "left", 3, 3])], [fwd(["release", "left", 4, 3])], []]],
  ["a new press on empty chrome replaces the old forward grab",
    "a", true, [["press", "left", 3, 2], ["press", "left", 16, 0], ["motion", "left", 4, 2], ["release", "left", 4, 2]], [[fwd(["press", "left", 3, 3])], [], [], []]],
  ["a press on a pane that is not focused only focuses it: its drag and release go nowhere", "b", true,
    [["press", "left", 3, 2], ["motion", "left", 4, 2], ["release", "left", 4, 2]], [[{ kind: "select", target: { kind: "pane", id: "a" } }], [], []]],
  ["with shift held a drag selects, and the release copies the range from its first cell", "a", true,
    [["press", "left", 5, 3, true], ["motion", "left", 2, 2, true], ["release", "left", 2, 2, true]],
    [[], [{ kind: "redraw" }], [{ kind: "redraw" }, { kind: "copy", pane: "a", range: { start: { x: 2, y: 23 }, end: { x: 5, y: 24 } }, contentVersion: 0 }]]],
  ["with no mouse mode a drag selects", "a", false, [["press", "left", 1, 1], ["motion", "left", 3, 1], ["release", "left", 3, 1]],
    [[], [{ kind: "redraw" }], [{ kind: "redraw" }, { kind: "copy", pane: "a", range: { start: { x: 1, y: 22 }, end: { x: 3, y: 22 } }, contentVersion: 0 }]]],
  ["a click with no drag selects nothing and copies nothing", "a", false, [["press", "left", 1, 1], ["release", "left", 1, 1]], [[], []]],
  ["the release that copies drops the selection: the next press has none left to drop", "a", false, [["press", "left", 1, 1], ["motion", "left", 3, 1], ["release", "left", 3, 1], ["press", "left", 1, 1]],
    [[], [{ kind: "redraw" }], [{ kind: "redraw" }, { kind: "copy", pane: "a", range: { start: { x: 1, y: 22 }, end: { x: 3, y: 22 } }, contentVersion: 0 }], []]],
  ["the wheel scrolls three rows, never past the history, and back", "a", false, [["press", "wheelUp", 1, 1], ["press", "wheelDown", 1, 1]], [[{ kind: "scroll", pane: "a", fromBottom: 3 }], []]],
  ["with a mouse mode the wheel goes to the program", "a", true, [["press", "wheelUp", 1, 1]], [[fwd(["press", "wheelUp", 1, 2])]]],
  ["with a mouse mode and shift the wheel scrolls here", "a", true, [["press", "wheelUp", 1, 1, true]], [[{ kind: "scroll", pane: "a", fromBottom: 3 }]]],
  ["the wheel over a pane that is not focused neither scrolls nor focuses", "b", false, [["press", "wheelUp", 1, 1]], [[]]],
  ["a move with no button goes to a program that asked for the mouse, and nowhere else", "a", true, [["motion", null, 2, 2]], [[fwd(["motion", null, 2, 3])]]],
  ["a move with no button over a program without a mouse mode goes nowhere", "a", false, [["motion", null, 2, 2]], [[]]],
  ["a click on a tab selects it", "a", false, [["press", "left", 1, 0], ["release", "left", 1, 0]], [[{ kind: "select", target: { kind: "tab", id: "T2" } }], []]],
  ["a click on a workspace row selects it", "a", false, [["press", "left", 8, 0]], [[{ kind: "select", target: { kind: "workspace", id: "W2" } }]]],
  ["a click on an agent row selects its pane", "a", false, [["press", "left", 12, 0]], [[{ kind: "select", target: { kind: "pane", id: "b" } }]]],
  ["a click on the sidebar toggle runs it", "a", false, [["press", "left", 4, 0]], [[{ kind: "action", action: "toggle_sidebar" }]]],
  ["a click on the chrome's empty cells does nothing", "a", true, [["press", "left", 16, 0]], [[]]],
  ["a right click on a tab opens its menu at the pressed cell (herdr's, R1)", "a", false, [["press", "right", 1, 0]], [[{ kind: "context", target: { kind: "tab", id: "T2" }, cell: { x: 1, y: 0 } }]]],
  ["a divider follows the pointer from where it was grabbed, and the release writes the last ratio", "a", false,
    [["press", "left", 10, 3], ["motion", "left", 4, 3], ["motion", "left", 6, 3], ["release", "left", 6, 3]], [[], [divAct(0.2, false)], [divAct(0.3, false)], [divAct(0.3, true)]]],
  ["a divider pressed and released without a move writes nothing", "a", false, [["press", "left", 9, 3], ["release", "left", 9, 3]], [[], []]],
  ["a new press while a divider is held ends its drag at the last ratio it moved to", "a", false,
    [["press", "left", 10, 3], ["motion", "left", 4, 3], ["press", "right", 16, 0], ["release", "left", 6, 3]], [[], [divAct(0.2, false)], [divAct(0.2, true)], []]],
];

describe("the pointer", () => {
  it.each(RULES)("%s", (_name, focus, programMouse, events, acts) => {
    const pointer = new Pointer();
    const look = lookA(programMouse);
    expect(events.map((e) => pointer.mouse("screen", ev(e), sceneOf(focus, look)))).toEqual(acts);
  });

  it("a gesture begun in a pane before an overlay opened ends at its release over the overlay, and nothing of it goes on after", () => {
    const forward = new Pointer();
    const program = sceneOf("a", lookA(true));
    expect([
      forward.mouse("screen", ev(["press", "left", 3, 2]), program),
      forward.mouse("overlay", ev(["motion", "left", 4, 2]), program),
      forward.mouse("overlay", ev(["press", "wheelUp", 4, 2]), program),
      forward.mouse("overlay", ev(["release", "left", 4, 2]), program),
      forward.mouse("screen", ev(["motion", "left", 5, 2]), program),
    ]).toEqual([[fwd(["press", "left", 3, 3])], [], [], [fwd(["release", "left", 4, 3])], []]);
    const select = new Pointer();
    const plain = sceneOf("a", lookA(false));
    expect([select.mouse("screen", ev(["press", "left", 1, 1]), plain), select.mouse("overlay", ev(["release", "left", 3, 1]), plain), select.mouse("screen", ev(["motion", "left", 4, 1]), plain)])
      .toEqual([[], [], []]);
    const divider = new Pointer();
    expect([
      divider.mouse("screen", ev(["press", "left", 10, 3]), plain),
      divider.mouse("screen", ev(["motion", "left", 4, 3]), plain),
      divider.mouse("overlay", ev(["release", "left", 8, 3]), plain),
      divider.mouse("screen", ev(["motion", "left", 6, 3]), plain),
    ]).toEqual([[], [divAct(0.2, false)], [divAct(0.2, true)], []]);
  });

  it("an open overlay takes the mouse: nothing reaches a pane or the chrome; a left press on its close control closes it", () => {
    const pointer = new Pointer();
    for (const e of [ev(["press", "left", 3, 2]), ev(["press", "left", 1, 0]), ev(["press", "wheelUp", 3, 2])]) expect(pointer.mouse("overlay", e, sceneOf("a", lookA(true)))).toEqual([]);
    const withClose: PointerScene = { ...sceneOf("a", lookA(true)), hits: new HitMap([{ rect: { x: 0, y: 1, width: 9, height: 5 }, target: { pane: "a" } }, { rect: { x: 2, y: 2, width: 4, height: 1 }, target: { part: "overlay:help", id: "close" } }]) };
    expect([ev(["press", "left", 3, 2]), ev(["press", "right", 3, 2]), ev(["release", "left", 3, 2]), ev(["press", "left", 1, 3])].map((e) => pointer.mouse("overlay", e, withClose)))
      .toEqual([[{ kind: "close_overlay" }], [], [], []]);
  });

  it("a drag whose press went to no program reaches none, also over the pane the press focused or over the focused one", () => {
    let pointer = new Pointer();
    expect(pointer.mouse("screen", ev(["press", "left", 3, 2]), sceneOf("b", lookA(true)))).toEqual([{ kind: "select", target: { kind: "pane", id: "a" } }]);
    expect([ev(["motion", "left", 4, 2]), ev(["release", "left", 4, 2])].map((e) => pointer.mouse("screen", e, sceneOf("a", lookA(true))))).toEqual([[], []]);
    pointer = new Pointer();
    expect([ev(["press", "left", 16, 0]), ev(["motion", "left", 3, 2]), ev(["release", "left", 3, 2]), ev(["motion", null, 3, 2])].map((e) => pointer.mouse("screen", e, sceneOf("a", lookA(true)))))
      .toEqual([[], [], [], [fwd(["motion", null, 3, 3])]]);
  });

  it.each(["focus", "attachment", "screen generation"] as const)("a change of %s cancels a forwarded drag or an overlay release", (mismatch) => {
    const pointer = new Pointer();
    const look = lookA(true);
    const original = sceneOf("a", look);
    const changed = mismatch === "focus" ? sceneOf("b", look) : sceneOf("a", { ...look, ...(mismatch === "attachment" ? { emulator: {} } : { screen: look.screen + 2 }) });
    expect([
      pointer.mouse("screen", ev(["press", "left", 3, 2]), original),
      pointer.mouse("screen", ev(["motion", "left", 4, 2]), changed),
      pointer.mouse("screen", ev(["release", "left", 4, 2]), original),
    ]).toEqual([[fwd(["press", "left", 3, 3])], [], []]);
    pointer.mouse("screen", ev(["press", "left", 3, 2]), original);
    expect(pointer.mouse("overlay", ev(["release", "left", 4, 2]), changed)).toEqual([]);
  });

  it("moving focus away and back mid-selection keeps the drag's original anchor", () => {
    const pointer = new Pointer();
    const scene = sceneOf("a", lookA(false));
    pointer.mouse("screen", ev(["press", "left", 1, 1]), scene);
    pointer.focusChanged("b");
    pointer.focusChanged("a");
    expect(pointer.mouse("screen", ev(["release", "left", 4, 2]), scene))
      .toEqual([{ kind: "redraw" }, { kind: "copy", pane: "a", range: { start: { x: 1, y: 22 }, end: { x: 4, y: 23 } }, contentVersion: 0 }]);
  });

  it("returning focus before a paint cannot revive a selection from an earlier screen", () => {
    const pointer = new Pointer();
    const look = lookA(false);
    const scene = sceneOf("a", look);
    pointer.mouse("screen", ev(["press", "left", 1, 1]), scene);
    pointer.mouse("screen", ev(["motion", "left", 3, 2]), scene);
    pointer.focusChanged("b");
    pointer.focusChanged("a");
    const replacement = { ...look, screen: look.screen + 2 };
    expect([pointer.mouse("screen", ev(["release", "left", 4, 2]), sceneOf("a", replacement)), pointer.shown("a", "a", replacement)]).toEqual([[{ kind: "redraw" }], null]);
  });

  it("changing pane focus does not end a divider drag in the same tab", () => {
    const pointer = new Pointer();
    const look = lookA(false);
    pointer.mouse("screen", ev(["press", "left", 10, 3]), sceneOf("a", look));
    pointer.focusChanged("b");
    const scene = sceneOf("b", look);
    expect([pointer.mouse("screen", ev(["motion", "left", 4, 3]), scene), pointer.mouse("screen", ev(["release", "left", 4, 3]), scene)])
      .toEqual([[divAct(0.2, false)], [divAct(0.2, true)]]);
  });

  it("the wheel stops at the oldest kept row and at the newest; a key brings a scrolled pane back to the newest", () => {
    const pointer = new Pointer();
    const near = lookA(false, { scrollback: 20, total: 28, viewportTop: 1 });
    const top = lookA(false, { scrollback: 20, total: 28, viewportTop: 0 });
    expect([
      pointer.mouse("screen", ev(["press", "wheelUp", 1, 1]), sceneOf("a", near)),
      pointer.mouse("screen", ev(["press", "wheelUp", 1, 1]), sceneOf("a", top)),
      pointer.mouse("screen", ev(["press", "wheelDown", 1, 1]), sceneOf("a", top)),
      pointer.typed("a", top),
      pointer.typed("a", lookA(false)),
    ]).toEqual([[{ kind: "scroll", pane: "a", fromBottom: 20 }], [], [{ kind: "scroll", pane: "a", fromBottom: 17 }], [{ kind: "scroll", pane: "a", fromBottom: 0 }], []]);
  });

  it("a drag whose pane got a new emulator or switched screens before its release selects and copies nothing", () => {
    for (const changed of [{ ...lookA(false), emulator: {} }, { ...lookA(false), altScreen: true }, { ...lookA(false), screen: 1 }]) {
      const pointer = new Pointer();
      expect([
        pointer.mouse("screen", ev(["press", "left", 1, 1]), sceneOf("a", lookA(false))),
        pointer.mouse("screen", ev(["motion", "left", 3, 2]), sceneOf("a", lookA(false))),
        pointer.mouse("screen", ev(["release", "left", 4, 2]), sceneOf("a", changed)),
        pointer.shown("a", "a", changed),
        pointer.mouse("screen", ev(["motion", "left", 5, 2]), sceneOf("a", changed)),
      ]).toEqual([[], [{ kind: "redraw" }], [{ kind: "redraw" }], null, []]);
    }
  });

  it("the selection is drawn in the grid's rows, and dropped when its pane loses the focus, gets a new emulator or switches screens", () => {
    const select = () => {
      const pointer = new Pointer();
      for (const e of [ev(["press", "left", 1, 1]), ev(["motion", "left", 3, 2])]) pointer.mouse("screen", e, sceneOf("a", lookA(false)));
      return pointer;
    };
    const pointer = select();
    expect([
      pointer.shown("a", "a", lookA(false)),
      pointer.shown("b", "a", lookA(false)),
      pointer.shown("a", "a", lookA(false, { scrollback: 21, total: 29, viewportTop: 21 })),
      pointer.shown("a", "b", lookA(false)),
      pointer.shown("a", "a", lookA(false)),
    ]).toEqual([{ start: { x: 1, y: 2 }, end: { x: 3, y: 3 } }, null, { start: { x: 1, y: 1 }, end: { x: 3, y: 2 } }, null, null]);
    for (const changed of [{ ...lookA(false), emulator: {} }, { ...lookA(false), altScreen: true }, { ...lookA(false), screen: 1 }]) {
      expect(select().shown("a", "a", changed)).toBeNull();
    }
  });

  const pannedA = (programMouse: boolean, left: number) => ({ ...lookA(programMouse), grid: { cols: 20, rows: 8 }, left });

  it("a report queued while a pane is drawn from one column is stale once the pane is drawn from another", () => {
    const pointer = new Pointer();
    const [panned, back] = [sceneOf("a", pannedA(true, 5)), sceneOf("a", pannedA(true, 0))];
    expect([pointer.bind(ev(["press", "left", 3, 2]), panned)(panned), pointer.bind(ev(["press", "left", 3, 2]), panned)(back)]).toEqual([true, false]);
    expect(pointer.mouse("screen", ev(["press", "left", 3, 2]), panned)).toEqual([fwd(["press", "left", 8, 3])]);
    expect(pointer.defer().bind(ev(["motion", "left", 4, 2]), panned)("screen", back)).toEqual([fwd(["release", "left", 8, 3])]);
  });

  it("after output a release copies only columns the pane still draws", () => {
    const after = (left: number): PointerScene => ({ ...sceneOf("a", pannedA(false, left)), painted: () => ({ ...pannedA(false, left), contentVersion: 1 }) });
    const selected = () => {
      const pointer = new Pointer();
      for (const e of [ev(["press", "left", 1, 1]), ev(["motion", "left", 3, 1])]) pointer.mouse("screen", e, sceneOf("a", pannedA(false, 5)));
      return pointer;
    };
    expect(selected().mouse("screen", ev(["release", "left", 3, 1]), after(5)))
      .toEqual([{ kind: "redraw" }, { kind: "copy", pane: "a", range: { start: { x: 6, y: 22 }, end: { x: 8, y: 22 } }, contentVersion: 1 }]);
    expect(selected().mouse("screen", ev(["release", "left", 0, 1]), after(8))).toEqual([{ kind: "redraw" }]);
  });
});

// ---- whole screen ----

const runs: Run[] = [];
afterEach(async () => { for (const run of runs.splice(0)) await run.close(); });

async function demo120(): Promise<Run> {
  const run = await Run.start({ fixture: demo });
  runs.push(run);
  await run.live();
  await run.advance(1);
  return run;
}

const channelOf = (run: Run, terminal: string): number => run.core.viewers(terminal).at(-1)!.channel;
const dataTo = (run: Run, terminal: string, from: number) => run.sent.slice(from).filter((f) => f.kind === FRAME_DATA && f.channel === channelOf(run, terminal));
const hexOf = (text: string): string => Buffer.from(text, "latin1").toString("hex");
const hexColor = (color: unknown): string => typeof color === "string" ? color.toLowerCase() : Array.isArray(color) ? `#${color.map((v: number) => v.toString(16).padStart(2, "0")).join("")}` : "";
const SELECTED_BG = hexColor(selectionColors("dark", "truecolor").bg);
const osc52Of = (text: string): string => `\x1b]52;c;${Buffer.from(text, "utf8").toString("base64")}\x1b\\`;
const sixtyRows = (pad = false) => Array.from({ length: 60 }, (_, n) => `row-${pad ? n.toString().padStart(2, "0") : n}`).join("\r\n");

async function hostScreen(run: Run) {
  const made = await createEmulator({ cols: 120, rows: 40, events: {} });
  if (!made.ok) throw new Error(made.error.message);
  const host = made.value;
  try {
    host.write(new TextEncoder().encode("\x1b[?1049h"));
    host.write(run.host.bytes());
    const cells: { text: string; flags: number; bg: string }[][] = Array.from({ length: 40 }, () => []);
    host.frameAll((y, runs) => {
      for (const one of runs) {
        let x = one.x;
        for (const cell of one.cells) { cells[y]![x] = { text: cell.text, flags: one.flags, bg: hexColor(one.bg) }; x += cell.wide ? 2 : 1; }
      }
    });
    const pick = (row: number, from: number, to: number, only: boolean) => {
      let text = "";
      for (let col = from; col <= to; col++) {
        const cell = cells[row]![col];
        if (cell && (!only || cell.flags & STYLE_INVERSE || cell.bg === SELECTED_BG)) text += cell.text;
      }
      return text;
    };
    const cursor = host.cursorState();
    if (!cursor.ok) throw new Error(cursor.error.message);
    return { text: (r: number, f: number, t: number) => pick(r, f, t, false), inverted: (r: number, f: number, t: number) => pick(r, f, t, true), cursor: cursor.value };
  } finally { host.dispose(); }
}

const screenText = async (run: Run, r: number, f: number, t: number) => (await hostScreen(run)).text(r, f, t);
const screenInv = async (run: Run, r: number, f: number, t: number) => (await hostScreen(run)).inverted(r, f, t);
const act = async (run: Run, keys: string, ms = 20) => { await run.keys(keys); if (ms > 0) await run.advance(ms); };
const out = async (run: Run, terminal: string, text: string | Uint8Array, ms = 20) => { run.core.program(terminal).output(text); if (ms > 0) await run.advance(ms); };
const notices = (run: Run) => run.loop.model().notices.map((n) => n.code);
const focusedPane = (run: Run): string | undefined => { const f = run.loop.model().focus; return f.panes[f.tabs[f.workspace ?? ""] ?? ""]; };
const docSets = (run: Run) => run.sent.filter((f) => f.channel === 0 && new TextDecoder().decode(f.payload).includes("\"doc.set\""));
const docSetRatios = (run: Run) => docSets(run).map((f) => JSON.parse(new TextDecoder().decode(f.payload)).params.value.workspaces[0].tabs[0].root.ratio as number);
const mainRatio = (run: Run) => (run.core.docs.get(OVIS_LAYOUT_DOC)!.value as { workspaces: { tabs: { root: { ratio: number } }[] }[] }).workspaces[0]!.tabs[0]!.root.ratio;
const expectNoCopy = (run: Run, from: number) => { expect(run.host.output().slice(from)).not.toContain("]52;"); expect(notices(run)).not.toContain("copied"); };
const closeHelp = async (run: Run) => { const row = run.grid().findIndex((l) => l.includes("  esc close  ")); await run.keys(`click@${run.grid()[row]!.indexOf("  esc close  ") + 2}:${row}`); };

async function holdRename(run: Run): Promise<() => void> {
  const sent = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const call = run.loop.link.call.bind(run.loop.link);
  run.loop.link.call = async (method, params, timeout) => {
    if (method === "terminal.label" && "labels" in params && params.labels && Object.hasOwn(params.labels, PANE_NAME_LABEL)) {
      run.loop.link.call = call;
      sent.resolve();
      await answer.promise;
    }
    return call(method, params, timeout);
  };
  run.type("\x02Prenamed\r");
  await sent.promise;
  await run.advance(20);
  return answer.resolve;
}

async function entersAlternate(run: Run, text: string): Promise<void> {
  run.core.setPaint("t1", { body: text });
  run.core.program("t1").output(text);
  for (let waited = 0; ; waited += 10) {
    const view = run.loop.panes.view("t1");
    if (view?.state.kind === "Live" && view.actual?.cols === 45) return;
    if (waited > 5_000) throw new Error("t1 never came back live on its alternate screen");
    await run.advance(10);
  }
}

interface LayoutValue { workspaces: { id: string; tabs: { id: string; root: unknown; zoomed: string | null }[] }[] }

async function setMainRoot(core: FakeHcCore, change: (root: Record<string, unknown>) => unknown): Promise<LayoutValue> {
  const rival = new HcConnection(() => core.transport());
  try {
    const doc = await rival.call("doc.get", { name: OVIS_LAYOUT_DOC });
    const base: LayoutValue = (doc.value as LayoutValue | null) ?? { workspaces: [
      { id: "w-ovis", tabs: [{ id: "t-main", root: { split: "right", ratio: 0.5, first: { leaf: "t1" }, second: { leaf: "t2" } }, zoomed: null }, { id: "t-logs", root: { leaf: "t3" }, zoomed: null }] },
      { id: "w-docs", tabs: [{ id: "t-notes", root: { leaf: "t4" }, zoomed: null }] },
    ] };
    const value = { schema: 1, ...base, workspaces: base.workspaces.map((ws) => ({ ...ws, tabs: ws.tabs.map((tab) => tab.id === "t-main" ? { ...tab, root: change(tab.root as Record<string, unknown>) } : tab) })) };
    await rival.call("doc.set", { name: OVIS_LAYOUT_DOC, value, version: doc.version });
    return value as LayoutValue;
  } finally { rival.close(); }
}

describe("mouse on the whole screen", () => {
  it.each([
    ["a directional key", "ctrl+b,l", "t2", 74, 2],
    ["a press on the sidebar", "press@3:3", "t4", 26, 1],
    ["a press on another tab", "press@37:0", "t3", 26, 1],
    ["a tab switch key", "ctrl+b,n", "t3", 26, 1],
    ["a workspace switch key", "ctrl+b,w,2", "t4", 26, 1],
  ] as const)("a held drag ends when %s moves focus; a new press starts a new grab", async (_move, keys, focus, left, top) => {
    const run = await demo120();
    const old = run.core.program("t1");
    old.output(`${MOUSE_DRAG}\x1b[?1004h`);
    await out(run, "t2", "\x1b[?1004h");
    const start = old.receivedHex().length;
    await run.keys("press@32:5");
    expect(old.receivedHex().slice(start)).toBe(hexOf("\x1b[<0;6;4M"));
    await run.keys(keys);
    expect(focusedPane(run)).toBe(focus);
    await run.live();
    const next = run.core.program(focus);
    if (focus === "t2") expect([old.receivedHex().slice(start), next.receivedHex()]).toEqual([hexOf("\x1b[<0;6;4M\x1b[O"), hexOf("\x1b[I")]);
    const [oldBefore, newBefore] = [old.receivedHex(), next.receivedHex()];
    await run.keys("drag@33:5");
    await out(run, focus, `${MOUSE_DRAG}\x1b[4;3H@`);
    expect({ old: old.receivedHex(), next: next.receivedHex(), focus: focusedPane(run), cursor: (await hostScreen(run)).cursor })
      .toMatchObject({ old: oldBefore, next: newBefore, focus, cursor: { x: left + 3, y: top + 3, visible: true } });
    await run.keys("release@33:5");
    expect([old.receivedHex(), next.receivedHex()]).toEqual([oldBefore, newBefore]);
    await run.keys(`press@${left + 5}:${top + 3},drag@${left + 6}:${top + 3},release@${left + 6}:${top + 3}`);
    expect(next.receivedHex().slice(newBefore.length)).toBe(hexOf("\x1b[<0;6;4M\x1b[<32;7;4M\x1b[<0;7;4m"));
  }, TEST_MS);

  it("a held drag stays canceled when focus returns after a key read together with text", async () => {
    const run = await demo120();
    run.loop.dispatch({ type: "keys", keys: { cycle_pane_next: "prefix+a" }, at: run.clock.current });
    const [t1, t2] = [run.core.program("t1"), run.core.program("t2")];
    await out(run, "t1", MOUSE_DRAG);
    await run.keys("press@32:5,ctrl+b,ax");
    expect([focusedPane(run), t1.receivedHex(), t2.receivedHex()]).toEqual(["t2", hexOf("\x1b[<0;6;4M"), hexOf("x")]);
    await run.keys("ctrl+b,h");
    expect(focusedPane(run)).toBe("t1");
    await run.keys("drag@33:5,release@33:5");
    expect(t1.receivedHex()).toBe(hexOf("\x1b[<0;6;4M"));
  }, TEST_MS);

  it.each([["ctrl+b,ax", "a key read together with text"], ["ctrl+b,l", "a directional key"]] as const)(
    "a wheel over the new pane reaches it after focus moves with %s (%s)", async (move) => {
      const run = await demo120();
      run.loop.dispatch({ type: "keys", keys: { cycle_pane_next: "prefix+a" }, at: run.clock.current });
      const [t1, t2] = [run.core.program("t1"), run.core.program("t2")];
      t1.output(MOUSE_DRAG);
      await out(run, "t2", MOUSE_DRAG);
      await run.keys(`press@32:5,${move}`);
      expect([focusedPane(run), t1.receivedHex()]).toEqual(["t2", hexOf("\x1b[<0;6;4M")]);
      const before = t2.receivedHex();
      await run.keys("wheelup@81:5");
      expect(t2.receivedHex().slice(before.length)).toBe(hexOf("\x1b[<64;8;4M"));
    }, TEST_MS);

  it.each([["next pane on prefix+a", { cycle_pane_next: "prefix+a" }, "ax"], ["last pane on prefix+;", { last_pane: "prefix+;" }, ";x"]] as const)(
    "the %s routes text and cancels the held drag in one read", async (_binding, keys, typed) => {
      const run = await demo120();
      run.loop.dispatch({ type: "keys", keys, at: run.clock.current });
      if (typed === ";x") await run.keys("ctrl+b,l,ctrl+b,h");
      const [t1, t2] = [run.core.program("t1"), run.core.program("t2")];
      t1.output(`${MOUSE_DRAG}\x1b[?1004h`);
      await out(run, "t2", "\x1b[?1004h");
      await run.keys("press@32:5,ctrl+b");
      expect(t1.receivedHex()).toBe(hexOf("\x1b[<0;6;4M"));
      run.type(typed + keyBytes("drag@33:5") + keyBytes("release@33:5"));
      await out(run, "t2", "\x1b[4;3H@");
      expect({ t1: t1.receivedHex(), t2: t2.receivedHex(), focus: focusedPane(run), cursor: (await hostScreen(run)).cursor })
        .toMatchObject({ t1: hexOf("\x1b[<0;6;4M\x1b[O"), t2: hexOf("\x1b[Ix"), focus: "t2", cursor: { x: 77, y: 5, visible: true } });
    }, TEST_MS);

  it("mouse: a press over a pane with 1002 and 1006 arrives in pane-local cells; over chrome nothing is forwarded; with shift, or with no mouse mode, nothing is forwarded and a selection starts", async () => {
    const run = await demo120();
    expect(focusedPane(run)).toBe("t1");
    await out(run, "t1", MOUSE_DRAG);
    let from = run.sent.length;
    let heard = run.core.program("t1").receivedHex().length;
    await run.keys("press@32:5,drag@33:6,release@33:6");
    expect(run.core.program("t1").receivedHex().slice(heard)).toBe(hexOf("\x1b[<0;6;4M\x1b[<32;7;5M\x1b[<0;7;5m"));
    from = run.sent.length;
    await run.keys("click@100:0,click@60:39");
    expect([dataTo(run, "t1", from), dataTo(run, "t2", from)]).toEqual([[], []]);
    heard = run.core.program("t1").receivedHex().length;
    const written = run.host.output().length;
    await act(run, "shift+press@29:2,shift+drag@32:2");
    expect(await screenInv(run, 2, 27, 42)).toBe("echo");
    await run.keys("shift+release@32:2");
    expect([dataTo(run, "t1", from), run.core.program("t1").receivedHex().slice(heard), run.host.output().slice(written).includes(osc52Of("echo")), notices(run).includes("copied")])
      .toEqual([[], "", true, true]);
    await run.keys("click@80:3");
    expect(focusedPane(run)).toBe("t2");
    from = run.sent.length;
    const written2 = run.host.output().length;
    await act(run, "press@74:3,drag@79:3,release@79:3");
    expect([dataTo(run, "t2", from), run.host.output().slice(written2).includes(osc52Of("README")), await screenInv(run, 3, 74, 91)]).toEqual([[], true, ""]);
  }, TEST_MS);

  it("M1: a program with 1000 and 1006 gets a click inside its pane in its own cells, none on the chrome; with its mouse off the screen selects and scrolls; shift forces the screen's selection", async () => {
    const run = await demo120();
    await out(run, "t1", "\x1b[?1000h\x1b[?1006h");
    const heard = run.core.program("t1").receivedHex().length;
    await run.keys("click@27:2,click@70:38");
    expect(run.core.program("t1").receivedHex().slice(heard)).toBe(hexOf("\x1b[<0;1;1M\x1b[<0;1;1m\x1b[<0;44;37M\x1b[<0;44;37m"));
    const from = run.sent.length;
    await run.keys("click@100:0,click@3:39");
    expect(dataTo(run, "t1", from)).toEqual([]);
    await act(run, "shift+press@27:3,shift+drag@28:3");
    expect(await screenInv(run, 3, 27, 42)).toBe("안");
    await run.keys("shift+release@28:3");
    expect(dataTo(run, "t1", from)).toEqual([]);
    await out(run, "t1", `\x1b[?1000l${sixtyRows()}`);
    expect(await screenText(run, 38, 27, 32)).toBe("row-59");
    const scrolled = run.sent.length;
    await act(run, "wheelup@40:20");
    expect(await screenText(run, 38, 27, 32)).toBe("row-56");
    await act(run, "wheelup@40:20,wheeldown@40:20");
    expect([await screenText(run, 38, 27, 32), dataTo(run, "t1", scrolled)]).toEqual(["row-56", []]);
    await act(run, "x");
    expect([await screenText(run, 38, 27, 32), dataTo(run, "t1", scrolled).map((f) => new TextDecoder().decode(f.payload))]).toEqual(["row-59", ["x"]]);
  }, TEST_MS);

  it("M3: a title, a cursor shape and a bell from a pane without focus leave the host alone; the focused pane's bell reaches it", async () => {
    const run = await demo120();
    const before = run.host.bytes().length;
    await out(run, "t2", "\x1b]2;TITLE-B\x07\x1b]0;ICON-B\x07\x1b[5 q\x07", 50);
    const after = Buffer.from(run.host.bytes().subarray(before)).toString("latin1");
    for (const s of ["\x07", "TITLE-B", "ICON-B", "\x1b[5 q", "\x1b[6 q"]) expect(after).not.toContain(s);
    await run.keys("click@80:10");
    expect(focusedPane(run)).toBe("t2");
    const focusedFrom = run.host.bytes().length;
    await out(run, "t2", "\x07", 50);
    expect([...run.host.bytes().subarray(focusedFrom)].filter((b) => b === 0x07).length).toBe(1);
  }, TEST_MS);

  it("O1: an OSC 52 write from the focused pane reaches the host under the size cap; a read request is never answered; an unfocused pane's write never reaches it", async () => {
    expect(MAX_OSC52_BYTES).toBe(100 * 1024);
    const run = await demo120();
    const check = async (terminal: string, payload: string) => {
      const from = run.host.output().length;
      await out(run, terminal, `\x1b]52;c;${payload}\x07`, 50);
      return run.host.output().slice(from);
    };
    expect(await check("t1", Buffer.from("hello 한글").toString("base64"))).toContain(osc52Of("hello 한글"));
    const heard = run.core.program("t1").receivedHex().length;
    expect([await check("t1", "?"), run.core.program("t1").receivedHex().slice(heard)]).toEqual([expect.not.stringContaining("]52;"), ""]);
    expect(await check("t1", Buffer.alloc(100 * 1024, 0x61).toString("base64"))).toContain(osc52Of("a".repeat(100 * 1024)));
    expect(await check("t1", Buffer.alloc(100 * 1024 + 1, 0x62).toString("base64"))).not.toContain("]52;");
    expect(await check("t2", Buffer.from("not-mine").toString("base64"))).not.toContain("]52;");
  }, TEST_MS);

  it("a copy over the cap writes nothing and says so", async () => {
    const run = await demo120();
    await out(run, "t1", Buffer.from(`${"e\u0301\u0301\u0301".repeat(46)}\r\n`.repeat(2_100), "utf8"), 50);
    const from = run.host.output().length;
    run.type("\x1b[<64;41;21M".repeat(800));
    await run.advance(20);
    run.type(`\x1b[<0;28;3M${"\x1b[<65;41;21M".repeat(800)}`);
    await run.advance(20);
    run.type("\x1b[<32;71;38M\x1b[<0;71;38m");
    await run.settle();
    expect(run.host.output().slice(from)).not.toContain("]52;");
    expect(run.loop.model().notices.find((n) => n.code === "copy_refused")?.data).toMatchObject({ reason: "too_large" });
  }, TEST_MS);

  it.each([[false, false], [false, true], [true, false], [true, true]] as const)(
    "same-screen scroll (held=%p, beforePress=%p) selects displayed cells and refuses stale text", async (held, beforePress) => {
      const run = await demo120();
      await run.advance(20);
      if (!held) await out(run, "t1", "\x1b[?2026h\x1b[?2026l");
      run.core.program("t1").output(`\x1b[H\x1b[2J${"line\r\n".repeat(36)}AAAA`);
      await run.settle();
      expect(await screenText(run, 38, 27, 30)).toBe("AAAA");
      const from = run.host.output().length;
      if (!beforePress) await run.keys("press@27:38");
      run.core.program("t1").output(`${held ? "\x1b[?2026h" : ""}\r\nBBBB`);
      await run.settle();
      expect(await screenText(run, 38, 27, 30)).toBe("AAAA");
      if (beforePress) await run.keys("press@27:38");
      await act(run, "drag@30:38");
      const marked = await hostScreen(run);
      expect([marked.inverted(37, 27, 70), marked.inverted(38, 27, 70)]).toEqual(held ? ["", "AAAA"] : ["AAAA", ""]);
      await run.keys(`release@30:${held ? 38 : 37}`);
      if (held) expectNoCopy(run, from);
      else expect([run.host.output().slice(from).includes(osc52Of("AAAA")), run.host.output().slice(from).includes(osc52Of("BBBB"))]).toEqual([true, false]);
      if (held) run.core.program("t1").output("\x1b[?2026l");
      await run.advance(20);
      expect(await screenText(run, 38, 27, 30)).toBe("BBBB");
      const fresh = run.host.output().length;
      await act(run, "press@27:38,drag@30:38");
      expect(await screenInv(run, 38, 27, 70)).toBe("BBBB");
      await run.keys("release@30:38");
      expect(run.host.output().slice(fresh)).toContain(osc52Of("BBBB"));
    }, TEST_MS);

  it("a wheel during a drag uses the newly displayed viewport and copies the unchanged history", async () => {
    const run = await demo120();
    await out(run, "t1", `\x1b[H\x1b[2J${sixtyRows(true)}`);
    expect(await screenText(run, 38, 27, 32)).toBe("row-59");
    await act(run, "press@32:38,wheelup@40:20");
    expect(await screenText(run, 38, 27, 32)).toBe("row-56");
    await act(run, "drag@27:38");
    expect(await screenInv(run, 38, 27, 32)).toBe("row-56");
    const from = run.host.output().length;
    await run.keys("release@27:38");
    expect(run.host.output().slice(from)).toContain(osc52Of("row-56\nrow-57\nrow-58\nrow-59"));
  }, TEST_MS);

  it.each(["before press", "during drag", "after release", "unchanged"] as const)("a held rename binds selection to the displayed cells: %s", async (repaint) => {
    const run = await demo120();
    await out(run, "t1", "\x1b[H\x1b[2JAAAA");
    const answer = await holdRename(run);
    expect(await screenText(run, 2, 27, 30)).toBe("AAAA");
    const from = run.host.output().length;
    const paintB = async () => { await out(run, "t1", "\rBBBB"); expect(await screenText(run, 2, 27, 30)).toBe("BBBB"); };
    if (repaint === "before press") await paintB();
    await run.keys("press@27:2");
    if (repaint === "during drag") await paintB();
    await run.keys("drag@30:2,release@30:2");
    if (repaint === "after release") await paintB();
    expect(run.host.output().slice(from)).not.toContain("]52;");
    answer();
    await run.advance(20);
    const copies = run.host.output().slice(from).match(/\x1b\]52;[^\x1b]*\x1b\\/g) ?? [];
    expect(copies).toEqual(repaint === "unchanged" ? [osc52Of("AAAA")] : repaint === "before press" ? [osc52Of("BBBB")] : []);
    if (!copies.length) {
      await run.keys("press@27:2,drag@30:2,release@30:2");
      expect(run.host.output().slice(from)).toContain(osc52Of("BBBB"));
    }
  }, TEST_MS);

  it.each(["unchanged", "repaint after release", "switch before rename", "switch before queued drag",
    "switch after queued press", "switch between queued drag and release", "switch after queued release"] as const)("a held rename binds a forwarded grab to its press-time screen: %s", async (order) => {
    const run = await demo120();
    await out(run, "t1", MOUSE_DRAG);
    const from = run.sent.length;
    const roundTrip = () => out(run, "t1", "\x1b[?1049h\x1b[?1049l");
    const queuedPress = order === "switch after queued press";
    if (!queuedPress) await run.keys("press@27:2");
    if (order === "switch before rename") await roundTrip();
    const answer = await holdRename(run);
    if (queuedPress) await run.keys("press@27:2");
    if (queuedPress || order === "switch before queued drag") await roundTrip();
    await run.keys("drag@32:3");
    if (order === "switch between queued drag and release") await roundTrip();
    await run.keys("release@32:3");
    if (order === "switch after queued release") await roundTrip();
    if (order === "repaint after release") await out(run, "t1", "new content");
    const press = "\x1b[<0;1;1M";
    const heard = () => dataTo(run, "t1", from).map((f) => new TextDecoder().decode(f.payload));
    expect(heard()).toEqual(queuedPress ? [] : [press]);
    answer();
    await run.advance(20);
    const continuation = order === "unchanged" || order === "repaint after release" ? ["\x1b[<32;6;2M", "\x1b[<0;6;2m"] : [];
    expect([heard(), dataTo(run, "t2", from)]).toEqual([queuedPress ? [] : [press, ...continuation], []]);
  }, TEST_MS);

  it("a wheel during a held drag never maps the endpoint into an unseen viewport", async () => {
    const run = await demo120();
    await out(run, "t1", `\x1b[H\x1b[2J${sixtyRows()}`);
    await out(run, "t1", "\x1b[?2026h\r\nrow-60");
    const from = run.host.output().length;
    await act(run, "press@32:38,wheelup@40:20");
    await act(run, "drag@27:38");
    expect(await screenInv(run, 38, 27, 70)).toBe("row-59");
    await run.keys("release@27:38");
    expectNoCopy(run, from);
  }, TEST_MS);

  it("a wheel drag refuses a changed anchor outside the displayed viewport", async () => {
    const run = await demo120();
    await out(run, "t1", `\x1b[H\x1b[2J${sixtyRows()}`);
    await act(run, "press@32:38,wheelup@40:20");
    expect(await screenText(run, 38, 27, 32)).toBe("row-56");
    await out(run, "t1", "\x1b[37;1HCHANGED\r\nrow-60");
    expect(await screenText(run, 38, 27, 32)).toBe("row-56");
    await act(run, "drag@27:38");
    expect(await screenInv(run, 38, 27, 32)).toBe("row-56");
    const from = run.host.output().length;
    await run.keys("release@27:38");
    expectNoCopy(run, from);
  }, TEST_MS);

  it.each([[false, false], [false, true], [true, false], [true, true]] as const)(
    "selection uses the displayed screen when it switches (held=%p, beforePress=%p)", async (held, beforePress) => {
      const run = await demo120();
      await run.advance(20);
      run.core.program("t1").output("\x1b[H\x1b[2JVISIBLE-A");
      await run.settle();
      const passes = run.loop.report().passes;
      const from = run.host.output().length;
      if (!beforePress) await run.keys("press@27:2");
      run.core.setPaint("t1", { body: "\x1b[?1049h\x1b[H\x1b[2JREPLACED-B" });
      run.core.program("t1").output(`${held ? "\x1b[?2026h" : ""}\x1b[?1049h\x1b[H\x1b[2JREPLACED-B`);
      await run.settle();
      expect(run.loop.report().passes).toBe(passes);
      if (held) await run.advance(20);
      expect(await screenText(run, 2, 27, 35)).toBe("VISIBLE-A");
      if (beforePress) await run.keys("press@27:2");
      await run.keys("drag@30:2,release@30:2");
      expectNoCopy(run, from);
      await out(run, "t1", "\x1b[?2026l");
      expect(await screenText(run, 2, 27, 36)).toBe("REPLACED-B");
      await run.live();
      const after = run.host.output().length;
      await run.keys("press@27:2,drag@30:2,release@30:2");
      expect(run.host.output().slice(after)).toContain(osc52Of("REPL"));
    }, TEST_MS);

  it("a drag whose pane switches to its alternate screen before the release copies nothing", async () => {
    const run = await demo120();
    const from = run.host.output().length;
    await act(run, "press@29:2,drag@32:2");
    expect(await screenInv(run, 2, 27, 42)).toBe("echo");
    run.core.setPaint("t1", { body: "\x1b[?1049h\x1b[H\x1b[2JALTSCREEN-TEXT" });
    await out(run, "t1", "\x1b[?1049h\x1b[H\x1b[2JALTSCREEN-TEXT");
    expect(await screenText(run, 2, 27, 40)).toBe("ALTSCREEN-TEXT");
    await act(run, "release@32:2");
    expectNoCopy(run, from);
    expect(await screenInv(run, 2, 27, 42)).toBe("");
  }, TEST_MS);

  it("a drag on the alternate screen, drawn on the main screen and then on a new alternate screen before the release, copies nothing", async () => {
    const run = await demo120();
    await entersAlternate(run, "\x1b[H\x1b[2J$ echo main\x1b[?1049h\x1b[H\x1b[2JALT-ONE-TEXT");
    const from = run.host.output().length;
    await act(run, "press@29:2,drag@32:2");
    expect(await screenInv(run, 2, 27, 42)).toBe("T-ON");
    run.core.setPaint("t1", { body: "$ echo main" });
    await out(run, "t1", "\x1b[?1049l");
    expect(await screenText(run, 2, 27, 32)).toBe("$ echo");
    await entersAlternate(run, "\x1b[?1049h\x1b[H\x1b[2JALT-TWO-TEXT");
    await run.advance(20);
    expect(await screenText(run, 2, 27, 38)).toBe("ALT-TWO-TEXT");
    await act(run, "release@32:2");
    expectNoCopy(run, from);
    expect(await screenInv(run, 2, 27, 42)).toBe("");
  }, TEST_MS);

  it.each([["two mode changes", "\x1b[?1049l\x1b[?1049h"], ["a compound restore", "\x1b[?47;1049r"], ["a NUL in CSI entry", "\x1b[\x00?47l\x1b[?1049h"]] as const)(
    "an alternate screen replaced by %s in one output copies nothing at release", async (_ordering, transition) => {
      const run = await demo120();
      await entersAlternate(run, "\x1b[?47s\x1b[?1049h\x1b[?1049s\x1b[H\x1b[2JALT-ONE-TEXT");
      const from = run.host.output().length;
      await act(run, "press@29:2,drag@32:2");
      expect(await screenInv(run, 2, 27, 42)).toBe("T-ON");
      await out(run, "t1", `${transition}\x1b[H\x1b[2JALT-TWO-TEXT`);
      expect(await screenText(run, 2, 27, 38)).toBe("ALT-TWO-TEXT");
      await act(run, "release@32:2");
      expectNoCopy(run, from);
      expect(await screenInv(run, 2, 27, 42)).toBe("");
    }, TEST_MS);

  it("a drag on an alternate screen that a restored mode leaves before the release copies nothing", async () => {
    const run = await demo120();
    await entersAlternate(run, "\x1b[H\x1b[2J$ echo main\x1b[?47s\x1b[?47h\x1b[H\x1b[2JALT-ONE-TEXT");
    const from = run.host.output().length;
    await act(run, "press@29:2,drag@32:2");
    expect(await screenInv(run, 2, 27, 42)).toBe("T-ON");
    run.core.setPaint("t1", { body: "$ echo main" });
    await out(run, "t1", "\x1b[?47r");
    expect(await screenText(run, 2, 27, 32)).toBe("$ echo");
    await act(run, "release@32:2");
    expectNoCopy(run, from);
  }, TEST_MS);

  it("a switch to the screen a pane already shows keeps its selection, which the release copies", async () => {
    const run = await demo120();
    await act(run, "press@29:2,drag@32:2");
    expect(await screenInv(run, 2, 27, 42)).toBe("echo");
    await out(run, "t1", "\x1b[?47l");
    expect(await screenInv(run, 2, 27, 42)).toBe("echo");
    const from = run.host.output().length;
    await act(run, "release@32:2");
    expect(run.host.output().slice(from)).toContain(osc52Of("echo"));
  }, TEST_MS);

  it("a click on a pane without focus focuses it and is not forwarded; a click on a tab or a sidebar row selects it", async () => {
    const run = await demo120();
    await out(run, "t2", MOUSE_DRAG);
    const from = run.sent.length;
    await run.keys("click@81:5");
    expect([focusedPane(run), dataTo(run, "t2", from), run.core.program("t2").receivedHex()]).toEqual(["t2", [], ""]);
    await run.keys("click@81:5");
    expect([run.core.program("t2").receivedHex(), await screenText(run, 0, 37, 40)]).toEqual([hexOf("\x1b[<0;8;4M\x1b[<0;8;4m"), "logs"]);
    await run.keys("click@37:0");
    expect([run.loop.model().focus.tabs["w-ovis"], await screenText(run, 3, 3, 6)]).toEqual(["t-logs", "문서"]);
    await run.keys("click@3:3");
    expect(run.loop.model().focus.workspace).toBe("w-docs");
  }, TEST_MS);

  it("a divider drag draws ahead, keeps one layout write in flight and the newest ratio for the next", async () => {
    const run = await demo120();
    expect(await screenText(run, 10, 71, 74)).toBe(" ││ ");
    await run.keys("press@72:10");
    run.type("\x1b[<32;68;11M\x1b[<32;63;11M\x1b[<32;58;11M");
    await run.settle();
    expect(docSetRatios(run)).toEqual([42 / 94, 32 / 94]);
    await run.advance(20);
    expect(await screenText(run, 1, 57, 58)).toBe("┐┌");
    await act(run, "release@57:10");
    expect([docSets(run).length, await screenText(run, 1, 57, 58), mainRatio(run)]).toEqual([2, "┐┌", 32 / 94]);
  }, TEST_MS);

  it("a drag that began with the press that only focused a pane reaches no program, even after an earlier click reached it", async () => {
    const run = await demo120();
    await out(run, "t2", MOUSE_DRAG);
    await run.keys("click@81:5,click@81:5");
    expect(run.core.program("t2").receivedHex()).toBe(hexOf("\x1b[<0;8;4M\x1b[<0;8;4m"));
    await run.keys("click@30:5");
    expect(focusedPane(run)).toBe("t1");
    const [heard, from] = [run.core.program("t2").receivedHex().length, run.sent.length];
    await run.keys("press@81:5,drag@82:5,drag@83:6,release@83:6");
    expect([focusedPane(run), run.core.program("t2").receivedHex().slice(heard), dataTo(run, "t2", from)]).toEqual(["t2", "", []]);
    await run.keys("click@81:5");
    expect(run.core.program("t2").receivedHex().slice(heard)).toBe(hexOf("\x1b[<0;8;4M\x1b[<0;8;4m"));
  }, TEST_MS);

  it("a drag begun on the tab bar reaches no program when it moves over the focused pane", async () => {
    const run = await demo120();
    await out(run, "t2", MOUSE_DRAG);
    await run.keys("click@81:5,click@81:5");
    expect(focusedPane(run)).toBe("t2");
    const [heard, from] = [run.core.program("t2").receivedHex().length, run.sent.length];
    await run.keys("press@100:0,drag@81:5,drag@82:5,release@82:5");
    expect([focusedPane(run), run.core.program("t2").receivedHex().slice(heard), dataTo(run, "t2", from)]).toEqual(["t2", "", []]);
  }, TEST_MS);

  it("with 1003 a focusing click whose pointer moves one cell sends nothing; a move with no button then reaches the focused program", async () => {
    const run = await demo120();
    await out(run, "t2", "\x1b[?1003h\x1b[?1006h");
    await run.keys("click@81:5,click@81:5,click@30:5");
    expect(focusedPane(run)).toBe("t1");
    const heard = run.core.program("t2").receivedHex().length;
    await run.keys("press@81:5,drag@82:5,release@82:5");
    expect([focusedPane(run), run.core.program("t2").receivedHex().slice(heard)]).toEqual(["t2", ""]);
    run.type("\x1b[<35;84;6M");
    await run.settle();
    expect(run.core.program("t2").receivedHex().slice(heard)).toBe(hexOf("\x1b[<35;10;4M"));
  }, TEST_MS);

  it("a selection over wide letters draws inverted exactly what it copies, from either column of a letter", async () => {
    const run = await demo120();
    expect(await screenText(run, 3, 27, 31)).toBe("안녕하");
    for (const [from, to, text] of [[28, 30, "안녕"], [30, 28, "안녕"], [28, 29, "안녕"], [27, 28, "안"]] as const) {
      const written = run.host.output().length;
      await act(run, `press@${from}:3,drag@${to}:3`);
      const drawn = await screenInv(run, 3, 27, 47);
      await act(run, `release@${to}:3`);
      expect({ from, to, copied: run.host.output().slice(written).includes(osc52Of(text)), drawn, after: await screenInv(run, 3, 27, 47) })
        .toEqual({ from, to, copied: true, drawn: text, after: "" });
    }
  }, TEST_MS);

  it("a divider drag with each move in its own read writes each move once the write before it is answered, the newest last", async () => {
    const run = await demo120();
    await run.keys("press@72:10");
    for (let n = 1; n <= 10; n++) { run.type(`\x1b[<32;${73 - n};11M`); await run.settle(); }
    const ratios = docSetRatios(run);
    expect([ratios.length, ratios.every((r, n) => n === 0 || r < ratios[n - 1]!)]).toEqual([10, true]);
    await act(run, "release@62:10");
    expect([docSets(run).length, mainRatio(run)]).toEqual([10, ratios.at(-1)!]);
  }, TEST_MS);

  it("a click on an overlay's close control closes it; a click elsewhere in it does nothing", async () => {
    const run = await demo120();
    await act(run, "ctrl+b,?");
    expect(run.loop.model().overlays.map((o) => o.kind)).toEqual(["help"]);
    const row = run.grid().findIndex((l) => l.includes("  esc close  "));
    await run.keys(`click@40:${row}`);
    expect(run.loop.model().overlays.map((o) => o.kind)).toEqual(["help"]);
    await closeHelp(run);
    expect(run.loop.model().overlays).toEqual([]);
  }, TEST_MS);

  it("the wheel draws every row of the pane at its new place", async () => {
    const run = await demo120();
    await out(run, "t1", sixtyRows());
    const rows = async () => { const s = await hostScreen(run); return Array.from({ length: 37 }, (_, y) => s.text(2 + y, 27, 32)); };
    const shown = (bottom: number) => Array.from({ length: 37 }, (_, y) => `row-${bottom - 36 + y}`);
    expect(await rows()).toEqual(shown(59));
    for (const [keys, bottom] of [["wheelup@40:20", 56], ["wheelup@40:20,wheelup@40:20", 50], ["wheeldown@40:20", 53], ["wheeldown@40:20,wheeldown@40:20", 59]] as const) {
      await act(run, keys);
      expect({ keys, rows: await rows() }).toEqual({ keys, rows: shown(bottom) });
    }
  }, TEST_MS);

  it("a divider drag released over the help draws the core's ratio once another writer changes it", async () => {
    const run = await demo120();
    await act(run, "press@72:10,drag@60:10");
    expect(await screenText(run, 10, 59, 62)).toBe(" ││ ");
    await run.keys("ctrl+b,?");
    expect(run.loop.model().overlays.map((o) => o.kind)).toEqual(["help"]);
    await act(run, "release@60:10");
    await closeHelp(run);
    expect(run.loop.model().overlays).toEqual([]);
    await setMainRoot(run.core, (root) => ({ ...root, ratio: 0.75 }));
    await run.advance(20);
    expect(await screenText(run, 10, 95, 98)).toBe(" ││ ");
  }, TEST_MS);

  it("a divider released on another tab draws the core's ratio once another writer changed it while its tab was not shown", async () => {
    const run = await demo120();
    await act(run, "press@72:10,drag@60:10");
    expect(await screenText(run, 10, 59, 62)).toBe(" ││ ");
    await run.keys("ctrl+b,n");
    expect(run.loop.model().focus.tabs["w-ovis"]).toBe("t-logs");
    await run.live();
    await act(run, "release@60:10");
    await setMainRoot(run.core, (root) => ({ ...root, ratio: 0.75 }));
    await run.advance(20);
    expect(await screenText(run, 0, 28, 31)).toBe("main");
    await run.keys("click@28:0");
    expect(run.loop.model().focus.tabs["w-ovis"]).toBe("t-main");
    await run.live();
    expect(await screenText(run, 10, 95, 98)).toBe(" ││ ");
  }, TEST_MS);

  it.each([true, false])("divider drag is stale after a foreign edit (beforePress=%p), before repaint", async (editBeforePress) => {
    const run = await demo120();
    await run.advance(20);
    run.core.program("t1").output("paint");
    await run.settle();
    const passes = run.loop.report().passes;
    if (!editBeforePress) await run.keys("press@72:10");
    const rival = await setMainRoot(run.core, () => ({ split: "down", ratio: 0.5, first: { leaf: "t1" }, second: { leaf: "t2" } }));
    await run.settle();
    expect([run.loop.report().passes, await screenText(run, 10, 71, 74)]).toEqual([passes, " ││ "]);
    if (editBeforePress) await run.keys("press@72:10");
    await act(run, "drag@60:10,release@60:10");
    expect([docSets(run), notices(run).includes("stale"), run.core.docs.get(OVIS_LAYOUT_DOC)!.value]).toEqual([[], true, rival]);
  }, TEST_MS);

  it("divider drag is stale after a foreign edit", async () => {
    const run = await demo120();
    await run.keys("press@72:10");
    const rival = await setMainRoot(run.core, () => ({ split: "down", ratio: 0.5, first: { leaf: "t1" }, second: { leaf: "t2" } }));
    await run.advance(20);
    await act(run, "drag@60:10,drag@50:10,release@50:10");
    expect([notices(run).includes("stale"), docSets(run), run.core.docs.get(OVIS_LAYOUT_DOC)!.value]).toEqual([true, [], rival]);
  }, TEST_MS);

  it.each([true, false])("a held rename binds a divider to its two panes: replaced=%p", async (replace) => {
    const run = await demo120();
    const answer = await holdRename(run);
    await run.keys("press@72:10,drag@60:10,release@60:10");
    if (replace) {
      await setMainRoot(run.core, () => ({ split: "right", ratio: 0.5, first: { leaf: "t2" }, second: { leaf: "t1" } }));
      await run.advance(20);
    } else await out(run, "t1", "still the same divider");
    expect(docSets(run)).toEqual([]);
    answer();
    await run.advance(30);
    expect([docSets(run).length, run.loop.report().actions.includes("divider:done")]).toEqual([replace ? 0 : 1, !replace]);
  }, TEST_MS);
});
