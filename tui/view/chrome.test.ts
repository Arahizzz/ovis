import { describe, expect, it } from "bun:test";
import type { LayoutNode } from "../../server/herdr-core/layout-doc.ts";
import { OVIS_LAYOUT_DOC } from "../../server/herdr-core/layout-doc.ts";
import { LAYOUT_DOC, PANE_NAME_LABEL, SPACE_LABEL, TAB_LABEL, TAB_NAME_LABEL, WORKSPACE_NAME_LABEL } from "../../server/herdr-core/snapshot.ts";
import type { PaneState, PaneView } from "../core/pane.ts";
import { CoreWorld } from "../core/world.ts";
import { STYLE_BOLD } from "../emulator/index.ts";
import { initialState, type ModelEvent, type ModelState, reduce } from "../model/reduce.ts";
import { agents } from "../testing/fixtures/agents.ts";
import { demo } from "../testing/fixtures/demo.ts";
import { machines } from "../testing/fixtures/machines.ts";
import { Run, type RunOptions } from "../testing/run.ts";
import { buildChrome, sessionFromSocket } from "./chrome.ts";
import { cellsOf } from "./geometry.ts";
import { PaneGrid } from "./grid.ts";
import type { ShownLink } from "./link-view.ts";
import { Painter, type Part, type Scene } from "./paint.ts";
import { layOut, paneScene, type ScreenShape } from "./screen.ts";

const rgb = (r: number, g: number, b: number): [number, number, number] => [r, g, b];
const [ACCENT, TEXT_DIM, PRIMARY_TEXT, NOTICE, BG_HOVER] = [rgb(58, 131, 247), rgb(163, 163, 163), rgb(24, 24, 24), rgb(217, 178, 106), rgb(47, 47, 47)];
const [H_NAME, H_NAME_DIM, H_LABEL, H_RAISED, H_WORKING, H_BLOCKED, H_DONE] = [
  rgb(205, 214, 244), rgb(166, 173, 200), rgb(108, 112, 134), rgb(30, 30, 46), rgb(249, 226, 175), rgb(243, 139, 168), rgb(148, 226, 213),
];
const ONLINE: ShownLink = { online: true, code: null };
const D120 = { cols: 120, rows: 40 } as const;

const term = (address: string, space: string, spaceName: string, tab: string, tabName: string, extra: Record<string, unknown> = {}, pane?: string) => ({
  address, state: "live", cols: 80, rows: 24, cwd: "/home/u/proj", turn: 0, reason: null,
  labels: { [SPACE_LABEL]: space, [WORKSPACE_NAME_LABEL]: spaceName, [TAB_LABEL]: tab, [TAB_NAME_LABEL]: tabName, ...(pane ? { [PANE_NAME_LABEL]: pane } : {}) },
  ...extra,
});

const WORK = [
  term("t1", "w-ovis", "ovis", "t-main", "main", { status: { state: "blocked", app: "claude" }, reported: true, cwd: "/home/u/ovis" }, "shell"),
  term("t2", "w-ovis", "ovis", "t-main", "main", { status: { state: "working", app: "codex" }, reported: true, cwd: "/home/u/ovis/tui" }, "files"),
  term("t3", "w-ovis", "ovis", "t-logs", "logs"),
  term("t4", "w-docs", "문서", "t-notes", "노트", { status: { state: "done", app: "claude" }, reported: true, turn: 2 }),
];

function worldOf(terminals: unknown[], docs: Record<string, unknown> = {}): CoreWorld {
  const world = new CoreWorld();
  world.notice({ type: "snapshot", epoch: 1, cause: "connect", seq: 1, terminals });
  for (const [name, value] of Object.entries(docs)) world.notice({ type: "doc", epoch: 1, name, doc: { value, version: 1 } });
  return world;
}

const pane = (terminal: string, state: PaneState = { kind: "Live" }, sizedBy: { cols: number; rows: number } | null = null): PaneView => ({
  terminal, state, gen: 1, wanted: { cols: 46, rows: 36 }, actual: { cols: 46, rows: 36 }, advertised: null, sizedBy, emulator: null, grid: null, ready: false, covered: false, owed: 0,
});
const t1Pane = (state: PaneState, sizedBy: { cols: number; rows: number } | null = null): Record<string, PaneView> => ({ t1: pane("t1", state, sizedBy), t2: pane("t2") });
const act = (action: Extract<ModelEvent, { type: "action" }>["action"]): ModelEvent => ({ type: "action", action, at: 1 });
const sel = (kind: "workspace" | "tab" | "pane", id: string): ModelEvent => ({ type: "select", target: { kind, id }, at: 1 });

interface Setup {
  cols: number;
  rows: number;
  terminals?: unknown[];
  docs?: Record<string, unknown>;
  keys?: unknown;
  events?: ModelEvent[];
  panes?: Record<string, PaneView>;
  link?: ShownLink;
  cwd?: string;
  session?: string;
  core?: string | null;
}

function setup(options: Setup): { state: ModelState; shape: ScreenShape; input: Parameters<typeof buildChrome>[0] } {
  const view = worldOf(options.terminals ?? WORK, options.docs).view();
  let state = reduce(initialState(options.keys), { type: "world", world: view.world, at: 0 }).state;
  for (const event of options.events ?? []) state = reduce(state, event).state;
  const tab = state.world.workspaces.flatMap((ws) => ws.tabs).find((one) => one.id === (state.focus.tabs[state.focus.workspace ?? ""] ?? state.world.workspaces[0]?.tabs[0]?.id));
  const shape = layOut(options.cols, options.rows, tab ? view.tabs.get(tab.id) ?? null : null, { sidebarCollapsed: state.sidebarCollapsed });
  const panes = new Map(Object.entries(options.panes ?? Object.fromEntries(shape.spots.map((spot) => [spot.pane, pane(spot.pane)]))));
  return {
    state, shape,
    input: { regions: shape.regions, spots: shape.spots, splits: shape.splits, state, world: view, panes, link: options.link ?? ONLINE, session: options.session ?? "work", theme: "dark", colors: "truecolor" },
  };
}

interface Picture { painter: Painter; frame: ReturnType<Painter["paint"]>; rows: string[] }

function picture(width: number, height: number, parts: readonly Part[], overlays: readonly Part[] = [], panes: Scene["panes"] = [], input: Scene["input"] = null, painter = new Painter({ sync: false })): Picture {
  const frame = painter.paint({ width, height, parts, panes, overlays, focus: null, input });
  painter.taken(true);
  const { screen } = painter;
  const rows = Array.from({ length: screen.rows }, (_, row) => {
    let line = "";
    for (let col = 0; col < screen.cols; col++) if (screen.width[row * screen.cols + col] !== 0) line += screen.text[row * screen.cols + col];
    return line;
  });
  return { painter, frame, rows };
}

function draw(options: Setup): Picture {
  const chrome = buildChrome(setup(options).input);
  return picture(options.cols, options.rows, chrome.parts, chrome.overlays, [], chrome.input);
}

function cell({ painter }: Picture, col: number, row: number) {
  const at = row * painter.screen.cols + col;
  const style = painter.styles.get(painter.screen.style[at]!)!;
  return { text: painter.screen.text[at], fg: style.fg, bg: style.bg, bold: (style.flags & STYLE_BOLD) !== 0 };
}

const noColour = ({ painter }: Picture): string => {
  const { screen } = painter;
  return Array.from(screen.text, (text, at) => `${text}${screen.width[at]}${painter.styles.get(screen.style[at]!)!.flags}`).join("");
};

const hitOwner = (shot: Picture, col: number, row: number) => {
  const target = shot.frame.hits.at(col, row);
  return target && "part" in target ? `${target.part}/${target.id}` : target ? `pane/${target.pane}` : null;
};

async function withRun<T>(options: RunOptions, fn: (run: Run) => Promise<T>): Promise<T> {
  const run = await Run.start(options);
  try { return await fn(run); } finally { await run.close(); }
}

describe("chrome frames as rows of cells", () => {
  it("at 120x40: herdr's sidebar (its words, dots and two-row agents by workspace, no background), tabs, bordered panes with their names, no mode line", () => {
    const shot = draw(D120);
    expect(shot.rows.slice(0, 4)).toEqual([
      ` spaces                  │  main     logs    +${" ".repeat(74)}`,
      `                         │┌ shell ${"─".repeat(38)}┐┌ files ${"─".repeat(38)}┐`,
      ` ● ovis                  ││${" ".repeat(45)}││${" ".repeat(45)}│`,
      ` ● 문서                  ││${" ".repeat(45)}││${" ".repeat(45)}│`,
    ]);
    expect(shot.rows.slice(19, 30).map((row) => row.slice(0, row.indexOf("│") + 1))).toEqual([
      " new                 menu│", "─────────────────────────│", " agents           grouped│", "                         │",
      " ● ovis · main           │", "   claude                │", " ● ovis · main           │", "   codex                 │",
      " ● 문서 · 노트           │", "   claude                │", "                         │",
    ]);
    expect(shot.rows[39]).toBe(`                        «│└${"─".repeat(45)}┘└${"─".repeat(45)}┘`);
    for (const [col, row, want] of [
      [1, 0, { text: "s", fg: H_LABEL, bg: null, bold: true }],
      [25, 1, { text: "│", fg: H_RAISED, bg: null }],
      [3, 2, { text: "o", fg: H_NAME, bg: H_RAISED, bold: true }],
      [3, 3, { text: "문", fg: H_NAME_DIM, bg: null, bold: false }],
      [1, 2, { text: "●", fg: H_BLOCKED, bold: false }],
      [1, 3, { text: "●", fg: H_DONE, bold: false }],
      [1, 23, { text: "●", fg: H_BLOCKED, bg: H_RAISED }],
      [3, 23, { text: "o", fg: H_NAME, bg: H_RAISED, bold: true }],
      [3, 24, { text: "c", fg: H_LABEL, bg: H_RAISED, bold: false }],
      [1, 25, { text: "●", fg: H_WORKING, bg: null }],
      [1, 27, { text: "●", fg: H_DONE, bg: null }],
      [28, 0, { text: "m", fg: PRIMARY_TEXT, bg: ACCENT, bold: true }],
      [37, 0, { text: "l", fg: TEXT_DIM, bg: BG_HOVER, bold: false }],
      [26, 1, { text: "┌", fg: ACCENT, bold: false }],
      [28, 1, { text: "s", fg: ACCENT, bold: true }],
      [73, 1, { text: "┌", fg: TEXT_DIM, bold: false }],
      [24, 39, { text: "«", fg: H_LABEL, bold: false }],
    ] as const) expect(cell(shot, col, row)).toMatchObject(want);
  });

  it("at 80x24: the same chrome narrower", () => {
    const shot = draw({ cols: 80, rows: 24 });
    expect(shot.rows.slice(0, 4)).toEqual([
      ` spaces                  │  main     logs    +${" ".repeat(34)}`,
      `                         │┌ shell ${"─".repeat(18)}┐┌ files ${"─".repeat(18)}┐`,
      ` ● ovis                  ││${" ".repeat(25)}││${" ".repeat(25)}│`,
      ` ● 문서                  ││${" ".repeat(25)}││${" ".repeat(25)}│`,
    ]);
    expect(shot.rows[23]).toBe(`                        «│└${"─".repeat(25)}┘└${"─".repeat(25)}┘`);
  });
});

describe("the panes' scrollbars and the tab bar's overflow", () => {
  it("a pane with history draws its scrollbar in the column kept for it: the track, and the thumb where the view is", () => {
    const { input } = setup(D120);
    const column = (scroll: Map<string, { offset: number; max: number; viewport: number }>, idx = 0) => {
      const shot = picture(120, 40, buildChrome({ ...input, scroll }).parts);
      const x = input.spots[idx]!.cells.gutter.x;
      return Array.from({ length: 37 }, (_, y) => cell(shot, x, 2 + y).text).join("");
    };
    expect(column(new Map())).toBe(" ".repeat(37));
    expect(column(new Map([["t1", { offset: 0, max: 37, viewport: 37 }]]))).toBe(`${"▕".repeat(18)}${"▐".repeat(19)}`);
    expect(column(new Map([["t1", { offset: 37, max: 37, viewport: 37 }]]))).toBe(`${"▐".repeat(19)}${"▕".repeat(18)}`);
    expect(column(new Map([["t2", { offset: 0, max: 37, viewport: 37 }]]), 1)).toBe("▕".repeat(37));
  });

  it("tabs that do not fit: three-column buttons at each end, … where tabs are cut, the tab in front kept in view", () => {
    const tabs = Array.from({ length: 9 }, (_, n) => term(`t${n}`, "w1", "work", `tab${n}`, `tab-${n}`));
    const front = draw({ cols: 70, rows: 20, terminals: tabs, events: [sel("tab", "tab5")] });
    const bar = front.rows[0]!.slice(26);
    expect([bar.startsWith(" < …"), bar.endsWith("… >  + "), bar.includes("  tab-5  ")]).toEqual([true, true, true]);
    expect(cell(front, 26, 0)).toMatchObject({ text: " ", bg: BG_HOVER });
    expect(draw({ cols: 70, rows: 20, terminals: tabs }).rows[0]!.slice(26).startsWith(" <   tab-0  ")).toBe(true);
  });
});

describe("each visible state has its own mark, told apart without colour", () => {
  const TWO = [term("t1", "w1", "work", "tab1", "tab", {}, "one"), term("t2", "w1", "work", "tab1", "tab", {}, "two")];
  const states: [name: string, setup: Partial<Setup>, mark: string, col: number, row: number][] = [
    ["live: a plain border, as herdr's", {}, `└${"─".repeat(45)}┘`, 26, 39],
    ["sized by another viewer", { panes: t1Pane({ kind: "Live" }, { cols: 150, rows: 50 }) }, " sized by another viewer (150x50) ", 28, 39],
    ["not attached", { panes: t1Pane({ kind: "Idle" }) }, " not attached ", 28, 39],
    ["opening", { panes: t1Pane({ kind: "Opening" }) }, " opening terminal ", 28, 39],
    ["painting", { panes: t1Pane({ kind: "Painting" }) }, " loading screen ", 28, 39],
    ["closing", { panes: t1Pane({ kind: "Closing" }) }, " closing stream ", 28, 39],
    ["waiting for its new shell", { panes: t1Pane({ kind: "Waiting", why: "lost" }) }, " waiting for its new shell ", 28, 39],
    ["waiting for herdr-core", { panes: t1Pane({ kind: "Waiting", why: "offline" }) }, " waiting for herdr-core ", 28, 39],
    ["stream closed", { panes: t1Pane({ kind: "Waiting", why: "closed" }) }, " stream closed ", 28, 39],
    ["ended (3)", { panes: t1Pane({ kind: "Ended", reason: "exited", code: 3 }) }, " ended (3) ", 28, 39],
    ["ended (none)", { panes: t1Pane({ kind: "Ended", reason: "killed", code: null }) }, " ended (none) ", 28, 39],
    ["failed", { panes: t1Pane({ kind: "Failed", code: "size", reason: "too big" } as PaneState) }, " failed: too big ", 28, 39],
    ["offline", { link: { online: false, code: "closed" } }, " ERROR  herdr-core is not answering: hc server start (closed)", 26, 39],
    ["focus on the second pane", { events: [sel("pane", "t2")] }, "┌ two ", 73, 1],
    ["zoomed", { docs: { [OVIS_LAYOUT_DOC]: { schema: 1, workspaces: [{ id: "w1", tabs: [{ id: "tab1", root: { split: "right", ratio: 0.5, first: { leaf: "t1" }, second: { leaf: "t2" } }, zoomed: "t1" }] }] } } }, "  tab Z  ", 26, 0],
    ["the Herdr app arranges this core", { docs: { [LAYOUT_DOC]: { spaces: [{ id: "w1", name: "work", tabs: [{ id: "tab1", name: "tab", root: { type: "row", children: [{ content: { terminal: "t1" } }, { content: { terminal: "t2" } }] } }] }] } } }, " the Herdr app arranges this core ", 86, 0],
    ["empty core", { terminals: [] }, " + ", 26, 0],
    ["empty core, offline", { terminals: [], link: { online: false, code: "no_core" } }, "herdr-core is not answering: hc server start (no_core)", 28, 19],
  ];
  const shots = states.map(([name, extra]) => [name, draw({ ...D120, terminals: TWO, ...extra })] as const);

  it.each(states.map((row, index) => [...row, index] as const))("%s", (name, _extra, mark, col, row, index) => {
    const shot = shots[index]![1];
    expect([...shot.rows[row]!].slice(col, col + [...mark].length).join("")).toBe(mark);
    for (const [other, pic] of shots) if (other !== name) expect({ name, other, same: noColour(pic) === noColour(shot) }).toEqual({ name, other, same: false });
  });

  it("no state draws a retry control: nothing in this screen performs one yet", () => {
    for (const [name, shot] of shots) {
      expect({ name, retry: shot.rows.some((line) => line.includes("retry")), hits: shot.frame.hits.hits.filter((hit) => "part" in hit.target && hit.target.id.startsWith("retry")).length }).toEqual({ name, retry: false, hits: 0 });
    }
  });

  it("offline: every border in the notice colour, the focused pane no longer bold, no kill offered", () => {
    const shot = shots.find(([name]) => name === "offline")![1];
    expect(cell(shot, 26, 1)).toMatchObject({ text: "┌", fg: NOTICE, bold: false });
    expect(shot.rows.join("\n").toLowerCase()).not.toContain("kill");
  });
});

describe("every control's cells resolve to it in the hit map, and the cells beside it do not", () => {
  const table: [name: string, extra: Partial<Setup>, id: string, rect: { x: number; y: number; width: number; height: number }][] = [
    ["the sidebar's collapse mark", {}, "sidebar/toggle_sidebar", { x: 24, y: 39, width: 1, height: 1 }],
    ["the new-workspace button", {}, "sidebar/new_workspace", { x: 0, y: 19, width: 5, height: 1 }],
    ["the menu button", {}, "sidebar/menu", { x: 21, y: 19, width: 4, height: 1 }],
    ["a workspace row", {}, "sidebar/workspace:w-docs", { x: 0, y: 3, width: 25, height: 1 }],
    ["an agent's two rows", {}, "sidebar/agent:t2", { x: 0, y: 25, width: 25, height: 2 }],
    ["a tab", {}, "tabs/tab:t-logs", { x: 35, y: 0, width: 8, height: 1 }],
    ["the new-tab button", {}, "tabs/new_tab", { x: 44, y: 0, width: 3, height: 1 }],
    ["the rail's mark that brings the sidebar back", { events: [act("toggle_sidebar")] }, "sidebar/toggle_sidebar", { x: 1, y: 39, width: 1, height: 1 }],
    ["a split's divider", {}, "borders/split_0_root", { x: 72, y: 1, width: 2, height: 39 }],
    ["the help's close button", { events: [act("help")] }, "overlay:help/close", { x: 84, y: 10, width: 13, height: 1 }],
    ["a dialog's save button", { events: [act("rename_tab")] }, "overlay:text/accept", { x: 43, y: 20, width: 8, height: 1 }],
    ["a dialog's clear button", { events: [act("rename_tab")] }, "overlay:text/clear", { x: 53, y: 20, width: 10, height: 1 }],
    ["a dialog's cancel button", { events: [act("rename_tab")] }, "overlay:text/close", { x: 65, y: 20, width: 12, height: 1 }],
  ];
  it.each(table)("%s", (_name, extra, id, rect) => {
    const options: Setup = { ...D120, ...extra };
    const shot = draw(options);
    for (let row = rect.y; row < rect.y + rect.height; row++) for (let col = rect.x; col < rect.x + rect.width; col++) expect({ col, row, at: hitOwner(shot, col, row) }).toEqual({ col, row, at: id });
    for (const [col, row] of [[rect.x - 1, rect.y], [rect.x + rect.width, rect.y], [rect.x, rect.y - 1], [rect.x, rect.y + rect.height]] as const) {
      if (col >= 0 && row >= 0 && col < options.cols && row < options.rows) expect({ col, row, at: hitOwner(shot, col, row) === id }).toEqual({ col, row, at: false });
    }
  });
});

describe("a split's divider in the hit map", () => {
  const owner = (shot: Picture, col: number, row: number) => {
    const target = shot.frame.hits.at(col, row);
    return target === null ? null : "part" in target ? target.id : `pane:${target.pane}`;
  };
  const check = (label: string, tree: LayoutNode, cols: number, rows: number) => {
    const { input, shape } = setup({ cols, rows, terminals: [] });
    const cut = cellsOf(tree, shape.regions.panes);
    const spots = cut.panes.map((cells) => ({ pane: cells.pane, cells, covered: false }));
    const painter = new Painter({ sync: false });
    const scenes = spots.map((spot) => paneScene(spot, new PaneGrid(painter.styles, spot.cells.cols, spot.cells.rows), { cols: spot.cells.cols, rows: spot.cells.rows }, { live: true, hold: false }));
    const chrome = buildChrome({ ...input, spots, splits: cut.splits, panes: new Map(spots.map((spot) => [spot.pane, pane(spot.pane)])) });
    const shot = picture(cols, rows, chrome.parts, [], scenes, null, painter);
    const ids = new Map(cut.splits.map((split) => [split.id, split.divider]));
    const inPane = (col: number, row: number) => spots.some(({ cells: { inner } }) => col >= inner.x && col < inner.x + inner.width && row >= inner.y && row < inner.y + inner.height);
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const at = owner(shot, col, row);
        const divider = cut.splits.find(({ divider: d }) => col >= d.x && col < d.x + d.width && row >= d.y && row < d.y + d.height);
        const want = divider ? (inPane(col, row) ? at : divider.id) : at !== null && ids.has(at) ? "not a divider cell" : at;
        if (at !== want) expect({ label, col, row, at }).toEqual({ label, col, row, at: want });
      }
    }
  };

  it("in every fixture's tabs at three sizes", () => {
    const right = (ratio: number, first: LayoutNode, second: LayoutNode): LayoutNode => ({ split: "right", ratio, first, second });
    const down = (ratio: number, first: LayoutNode, second: LayoutNode): LayoutNode => ({ split: "down", ratio, first, second });
    const leaf = (id: string): LayoutNode => ({ leaf: id });
    const trees: [string, LayoutNode][] = [
      ["demo main", right(0.5, leaf("t1"), leaf("t2"))],
      ["agents", right(0.5, right(0.5, leaf("t1"), leaf("t2")), right(0.5, leaf("t3"), leaf("t4")))],
      ["nested", right(0.25, leaf("a"), down(0.5, leaf("b"), right(0.75, leaf("c"), down(0.1, leaf("d"), leaf("e")))))],
    ];
    for (const [name, tree] of trees) for (const [cols, rows] of [[120, 40], [80, 24], [200, 60]] as const) check(`${name} ${cols}x${rows}`, tree, cols, rows);
  });

  it("in 500 random trees at random sizes", () => {
    let seed = 26;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    let leaves = 0;
    const grow = (depth: number): LayoutNode => depth === 0 || random() < 0.3
      ? { leaf: `p${leaves++}` }
      : { split: random() < 0.5 ? "right" : "down", ratio: 0.1 + Math.floor(random() * 9) / 10, first: grow(depth - 1), second: grow(depth - 1) };
    for (let round = 0; round < 500; round++) {
      leaves = 0;
      const [cols, rows] = [66 + Math.floor(random() * 140), 4 + Math.floor(random() * 50)];
      check(`tree ${round} ${cols}x${rows}`, grow(4), cols, rows);
    }
  });
});

describe("each part is drawn again exactly when what it shows changed", () => {
  const versions = (options: Setup) => Object.fromEntries(buildChrome(setup(options).input).parts.map((one) => [one.key, one.version]));
  const armed = { type: "key", key: "B", mods: { ctrl: true, shift: false, alt: false, super: false }, action: "press", at: 1 } as unknown as ModelEvent;
  const table: [change: string, extra: Partial<Setup>, changed: string[]][] = [
    ["the shown workspace", { events: [sel("workspace", "w-docs")] }, ["sidebar", "borders", "tabs"]],
    ["the focused pane", { events: [sel("pane", "t2")] }, ["sidebar", "borders"]],
    ["the shown tab", { events: [sel("tab", "t-logs")] }, ["sidebar", "borders", "tabs"]],
    ["an agent's state", { terminals: [{ ...WORK[0]!, status: { state: "idle", app: "claude" } }, ...WORK.slice(1)] }, ["sidebar"]],
    ["a pane's attach state", { panes: t1Pane({ kind: "Waiting", why: "lost" }) }, ["borders"]],
    ["an armed prefix", { events: [armed] }, []],
    ["a notice", { events: [{ type: "notice", code: "not_built", data: { action: "settings" }, at: 1 }] }, []],
    ["the link going offline", { link: { online: false, code: "closed" } }, ["borders"]],
    ["the key table: the help key moved", { keys: { help: "prefix+h" } }, []],
    ["the session's name", { session: "other" }, []],
  ];
  const before = versions(D120);
  it.each(table)("%s", (_change, extra, changed) => {
    const after: Setup = { ...D120, ...extra };
    const now = versions(after);
    expect(Object.keys(now).filter((key) => now[key] !== before[key])).toEqual(changed);
    const { input } = setup(after);
    const fresh = picture(120, 40, buildChrome(input).parts);
    const painter = new Painter({ sync: false });
    picture(120, 40, buildChrome(setup(D120).input).parts, [], [], null, painter);
    const again = picture(120, 40, buildChrome(input).parts, [], [], null, painter);
    expect([noColour(again), again.rows]).toEqual([noColour(fresh), fresh.rows]);
  });

  it("an empty core draws no offer of its own: the loop opens its first workspace, as herdr's server does", () => {
    const empty: Setup = { ...D120, terminals: [] };
    const reloaded: Setup = { ...empty, events: [{ type: "keys", keys: { new_workspace: "prefix+m" }, at: 1 }] };
    expect(versions(reloaded)["borders"]).toBe(versions(empty)["borders"]);
    const shot = draw(empty);
    expect([shot.rows.some((row) => row.includes("New workspace")), shot.rows[25]]).toEqual([false, `${" ".repeat(25)}│${" ".repeat(94)}`]);
  });
});

describe("the LOCKED badge and the help", () => {
  it("the LOCKED badge is a tap target that unlocks; no other mode's badge is", () => {
    expect(hitOwner(draw({ ...D120, events: [act("lock")] }), 27, 39)).toBe("mode/lock");
    expect(hitOwner(draw(D120), 27, 39)).not.toBe("mode/lock");
  });

  it("the help is herdr's 76x22 dialog: its title and close button, the filter row, the first lines of its sections with a scrollbar, and its keys at the foot", () => {
    const shot = draw({ cols: 80, rows: 24, events: [act("help")] });
    expect([shot.rows[1]!.slice(2, 78), shot.rows[2]!.slice(2, 78), shot.rows[3]!.slice(3, 47)]).toEqual([
      `┌${"─".repeat(74)}┐`, `│Keyboard Shortcuts${" ".repeat(43)}  esc close  │`, " / press / to filter by command or shortcut ",
    ]);
    expect(shot.rows.slice(5, 9).map((row) => row.slice(3, 77))).toEqual([
      ` global${" ".repeat(66)}▐`, ` ctrl+b${" ".repeat(23)}prefix mode${" ".repeat(32)}▐`,
      ` prefix+?${" ".repeat(21)}help${" ".repeat(39)}▐`, ` prefix+s${" ".repeat(21)}settings${" ".repeat(35)}▐`,
    ]);
    expect([shot.rows[21]!.slice(3, 56), hitOwner(shot, 70, 2)]).toEqual([" search / · scroll j/k/↑↓/pgup/pgdn · close esc/enter", "overlay:help/close"]);
  });
});

describe("the help draws every keymap note code", () => {
  const table: [code: string, keys: unknown, line: string][] = [
    ["no_such_modifier", { split_vertical: "prefix+hyper+v" }, "no_such_modifier: split_vertical (prefix+hyper+v) cannot fire"],
    ["not_typable", { new_tab: "prefix+\u314a" }, "not_typable: new_tab (prefix+\u314a) cannot fire"],
    ["shift_in_text", { zoom: "prefix+shift+space" }, "shift_in_text: zoom (prefix+shift+space) cannot fire"],
    ["shifted_character", { zoom: "ctrl+!" }, "shifted_character: zoom (ctrl+!) cannot fire"],
    ["cancel_key", { zoom: "prefix+esc" }, "cancel_key: zoom (prefix+esc) cannot fire"],
    ["fixed_key", { navigate_pane_down: "left" }, "fixed_key: navigate_pane_down (left) cannot fire"],
    ["taken", { new_tab: "prefix+@", split_vertical: "prefix+shift+2" }, "taken: split_vertical (prefix+shift+2) held by new_tab"],
    ["prefix_fallback", { prefix: "hyper+b" }, "prefix_fallback: hyper+b cannot be typed; using ctrl+b"],
    ["prefix_unreachable", { prefix: "hyper+b", zoom: "ctrl+b", new_tab: "ctrl+a", split_vertical: "ctrl+]", split_horizontal: "ctrl+\\" }, "prefix_unreachable: hyper+b cannot be typed and all fallbacks are held (ctrl+b->zoom, ctrl+a->new_tab, ctrl+]->split_vertical, ctrl+\\->split_horizontal); use menu or close terminal"],
    ["detach_fallback", { detach: "" }, "detach_fallback: detach uses prefix+q"],
    ["detach_unreachable", { close_pane: "prefix+q", zoom: "prefix+ctrl+q", new_tab: "prefix+alt+q" }, "detach_unreachable: no key can detach (prefix+q->close_pane, prefix+ctrl+q->zoom, prefix+alt+q->new_tab); use action detach or close terminal"],
    ["indexed_legacy", { indexed: { tabs: "ctrl" } }, "indexed_legacy: [keys.indexed].tabs is ignored"],
    ["blank_binding", { zoom: " " }, "blank_binding: zoom unbound by blank entry"],
    ["lock_taken", { new_tab: "ctrl+alt+g" }, "lock_taken: lock key held by new_tab"],
  ];
  it.each(table)("%s", (code, keys, line) => {
    for (const [cols, rows] of [[200, 60], [120, 40], [80, 24]] as const) {
      const shot = draw({ cols, rows, keys, events: [act("help")] });
      const room = Math.min(76, cols - 4) - 4;
      const at = shot.rows.findIndex((text) => text.includes(line.slice(0, Math.min(line.length, room - 1))));
      expect({ code, cols, drawn: at > 1 }).toEqual({ code, cols, drawn: true });
    }
  });

  it("an unreachable prefix or detach is also named on the bar, which shows for it in terminal mode too", () => {
    expect(draw({ ...D120, keys: table[8]![1] }).rows[39]).toContain(" ERROR  [prefix_unreachable]");
    expect(draw({ ...D120, keys: table[10]![1] }).rows[39]).toContain(" ERROR  [detach_unreachable]");
  });
});

describe("names cut at a wide character keep every cell whole", () => {
  const wideNames = [
    term("t1", "w1", "x한글이름이아주긴작업공간입니다", "tab1", "🚀로켓😀👨‍👩‍👧‍👦🇰🇷끝까지가는탭이름", {}, "가나다라마바사아자차카타파하가나다라마바사아자차카타파하"),
    term("t2", "w2", "e\u0301a\u0308o\u0302-한가-กำx", "tab2", "short"),
    term("t3", "w3", "ctl\u001bname-abcdef", "tab3", "x", { status: { state: "done", app: "claude" }, reported: true, turn: 2 }),
  ];
  it.each([[120, 40], [80, 24], [66, 12]] as const)("at %ix%i: no half wide cell, and the cell before each … is a whole grapheme", (cols, rows) => {
    const { screen } = draw({ cols, rows, terminals: wideNames }).painter;
    for (let at = 0; at < screen.text.length; at++) {
      const col = at % cols;
      if (screen.width[at] === 2) expect({ at, next: screen.width[at + 1], last: col === cols - 1 }).toEqual({ at, next: 0, last: false });
      if (screen.width[at] === 0) expect({ at, before: col > 0 ? screen.width[at - 1] : null }).toEqual({ at, before: 2 });
      if (screen.text[at] === "…" && col > 0) expect({ at, before: screen.width[at - 1] === 0 ? screen.width[at - 2] : screen.width[at - 1] }).toEqual({ at, before: screen.width[at - 1] === 0 ? 2 : 1 });
    }
  });

  it("at 120x40: the cut Korean names, as cells", () => {
    const shot = draw({ ...D120, terminals: wideNames });
    expect(shot.rows.slice(2, 5).map((line) => line.slice(0, line.indexOf("│") + 1))).toEqual([
      " · x한글이름이아주긴작…  │", " · e\u0301a\u0308o\u0302-한가-กำx          │", " ● ctl\ufffdname-abcdef       │",
    ]);
    expect(shot.rows[0]!.startsWith(" spaces                  │  🚀로켓😀👨‍👩‍👧‍👦🇰🇷끝까지가는탭이름    + ")).toBe(true);
    const split = [wideNames[0]!, term("t9", "w1", "x한글이름이아주긴작업공간입니다", "tab1", "tab", {}, "other")];
    const titled = draw({ cols: 80, rows: 24, terminals: split }).rows[1]!;
    expect(titled.slice(0, titled.indexOf("…") + 3)).toBe("                         │┌ 가나다라마바사아자차카… ┐");
  });
});

describe("whole-screen proofs on the runner", () => {
  it("demo, agents and machines fixtures at 120x40, 80x24 and 200x60", async () => {
    const expected: Record<string, [row: number, text: string][]> = {
      "120x40": [[0, " spaces                  │  main     logs    +"], [2, " · ovis                  ││$ echo 안녕"], [3, " · 문서                  ││안녕하세요, 헤르더 세계"]],
      "80x24": [[0, " spaces                  │  main     logs    +"], [3, " · 문서                  ││안녕하세요, 헤르더 세계"]],
      "200x60": [[0, " spaces                  │  main     logs    +"], [3, " · 문서                  ││안녕하세요, 헤르더 세계"]],
    };
    for (const [cols, rows] of [[120, 40], [80, 24], [200, 60]] as const) {
      await withRun({ fixture: demo, cols, rows }, async (run) => {
        await run.live();
        await run.advance(10);
        const grid = run.grid();
        for (const [row, text] of expected[`${cols}x${rows}`]!) expect({ cols, row, text: grid[row]!.slice(0, [...text].length) }).toEqual({ cols, row, text });
        expect(grid[rows - 1]!.startsWith(`${" ".repeat(24)}«│└`)).toBe(true);
      });
    }
    await withRun({ fixture: agents, ...D120 }, async (run) => {
      await run.live();
      await run.advance(20);
      expect(run.grid().slice(21, 31).map((line) => line.slice(0, 26))).toEqual([
        " agents           grouped│", "                         │",
        " ● agents · agents       │", "   claude                │",
        " ● agents · agents       │", "   claude                │",
        " ● agents · agents       │", "   claude                │",
        " ○ agents · agents       │", "   claude                │",
      ]);
    });
    await withRun({ fixture: machines, ...D120 }, async (run) => {
      await run.live();
      await run.advance(20);
      expect(run.grid()[2]!.slice(0, 26)).toBe(" · home                  │");
    });
  }, 120_000);

  it("the mode bar in each mode, the help and its close key, a notice, and the offline line after the line is cut", async () => {
    await withRun({ fixture: demo, ...D120 }, async (run) => {
      const bar = () => run.grid()[39]!.slice(26);
      await run.live();
      await run.advance(1);
      await run.keys("ctrl+b");
      await run.advance(20);
      expect(bar().startsWith(" PREFIX  esc cancel  ctrl+b send prefix  w navigate  ? help")).toBe(true);
      await run.keys("?");
      await run.advance(20);
      expect([run.grid()[9]!.slice(22, 98), run.grid()[10]!.slice(23, 41)]).toEqual([`┌${"─".repeat(74)}┐`, "Keyboard Shortcuts"]);
      await run.keys("enter");
      await run.advance(200);
      expect(run.grid()[2]!.slice(0, 26)).toBe(" · ovis                  │");
      for (const [keys, mode] of [["ctrl+b,w", " NAVIGATE "], ["ctrl+b,r", " RESIZE "], ["ctrl+b,[", " COPY "]] as const) {
        await run.keys(keys);
        await run.advance(20);
        expect({ keys, bar: bar().slice(0, mode.length) }).toEqual({ keys, bar: mode });
        await run.keys("esc");
        await run.advance(200);
      }
      await run.keys("ctrl+b,s");
      await run.advance(20);
      expect(run.grid()[2]!.includes("! not_built: settings is not built in this screen")).toBe(true);
      await run.cutLine();
      await run.advance(1_000);
      expect([bar().startsWith(" ERROR  herdr-core is not answering: hc server start ("), run.grid()[1]!.slice(26, 28)]).toEqual([true, "┌ "]);
    });
  }, 120_000);

  it("a pane whose program exits is gone at once, as herdr closes it: its neighbour takes the room and loses its border", async () => {
    await withRun({ fixture: demo, ...D120 }, async (run) => {
      await run.live();
      await run.advance(1);
      expect(run.grid()[1]!.slice(26, 34)).toBe("┌ shell ");
      run.core.program("t1").exit(3);
      await run.settle();
      await run.advance(20);
      expect([run.grid()[1]!.slice(26, 37), run.grid().some((line) => line.includes("ended ("))]).toEqual(["~/ovis $ ls", false]);
    });
  }, 120_000);
});

it("names the hc session from its socket path", () => {
  for (const [path, expected] of [
    ["/run/user/1000/herdr-core/default.sock", "default"],
    ["/run/user/1000/herdr-core/work.2.sock", "work.2"],
    ["/run/user/1000/herdr-core/hc.sock", "default"],
  ] as const) expect(sessionFromSocket(path)).toBe(expected);
});

describe("calm notices", () => {
  it("a calm notice is drawn with the plain glyph, another with the error glyph; the bar repeats neither, as herdr's", () => {
    const armed = { type: "key", key: "B", mods: { ctrl: true, shift: false, alt: false, super: false }, action: "press", at: 2 } as unknown as ModelEvent;
    const calm = draw({ ...D120, events: [{ type: "notice", code: "layout_unchanged", data: { action: "zoom", reason: "single_pane" }, calm: true, at: 1 }, armed] });
    const error = draw({ ...D120, events: [{ type: "notice", code: "layout_refused", data: { action: "zoom", reason: "pane_not_found" }, at: 1 }, armed] });
    for (const shot of [calm, error]) expect([shot.rows[39]!.slice(26, 34), shot.rows[39]!.includes("layout_")]).toEqual([" PREFIX ", false]);
    expect(calm.rows.some((row) => row.includes("- layout_unchanged: action=zoom reason=single_pane"))).toBe(true);
    expect(error.rows.some((row) => row.includes("! layout_refused: action=zoom reason=pane_not_found"))).toBe(true);
  });
});
