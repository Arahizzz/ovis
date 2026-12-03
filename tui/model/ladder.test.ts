import { describe, expect, it } from "bun:test";
import { type InputEvent, type Mods, typedKey } from "../input/decode.ts";
import { Framer } from "../input/framer.ts";
import { TEXT_FIELD_MAX_CODE_POINTS, TEXT_FIELD_MAX_GRAPHEMES } from "./deadlines.ts";
import type { Effect } from "./effects.ts";
import { focused, type World } from "./focus.ts";
import { modeBar } from "./hints.ts";
import { OVERLAYS } from "./overlays.ts";
import { initialState, type Level, type ModelEvent, type ModelState, reduce, type Step } from "./reduce.ts";

const AT = 1_000;
const WORLD: World = {
  workspaces: [
    { id: "w1", name: "one", tabs: [{
      id: "t1", name: "a", panes: [{ id: "p1", name: "" }, { id: "p2", name: "" }],
      root: { split: "down", ratio: 0.5, first: { leaf: "p1" }, second: { leaf: "p2" } },
    }, { id: "t2", name: "b", panes: [{ id: "p3", name: "" }] }] },
    { id: "w2", name: "two", tabs: [{ id: "t3", name: "c", panes: [{ id: "p4", name: "" }] }] },
  ],
};

const key = (char: string, mods: Mods = {}): InputEvent => ({ ...typedKey(char, mods), at: AT });
const named = (name: string, mods: Mods = {}): InputEvent => ({ type: "key", key: name, mods, action: "press", at: AT });
const text = (value: string): InputEvent => ({ type: "text", text: value, at: AT });
const paste = (value: string, complete = true): InputEvent => ({ type: "paste", text: value, complete, at: AT });
const mouse = (button: "left" | "wheelUp" = "left"): InputEvent => ({ type: "mouse", action: "press", button, mods: {}, col: 40, row: 10, at: AT });
const prefix = (): InputEvent => key("b", { ctrl: true });
const unlock = (): InputEvent => key("g", { ctrl: true, alt: true });

const start = (keys?: unknown, world = WORLD): ModelState => reduce(initialState(keys), { type: "world", world, at: 0 }).state;
const after = (state: ModelState, ...events: ModelEvent[]): ModelState => events.reduce((s, e) => reduce(s, e).state, state);
const paneInputs = (effects: readonly Effect[]) => effects.flatMap((e) => e.type === "pane" ? [e.input] : []);
const focusedPane = (state: ModelState) => state.focus.panes[state.focus.tabs[state.focus.workspace!]!];
const runs = (step: Step) => step.effects.filter((e) => e.type === "run");

const idle = start();
const armed = after(idle, prefix());
const locked = after(idle, unlock());
const withHelp = after(idle, prefix(), text("?"));
const navigating = after(idle, prefix(), text("w"));
const copying = after(idle, prefix(), text("["));
const resizing = after(idle, prefix(), text("r"));
const directAlt = start({ new_tab: ["prefix+c", "alt+t"] });

describe("the ladder", () => {
  type Row = [level: Level, takes: boolean, name: string, state: ModelState, event: ModelEvent, levels: Level[], pane: boolean, check?: (step: Step) => void];
  const rows: Row[] = [
    [0, true, "host reply", idle, { type: "reply", kind: "color", data: "11;rgb:0000/0000/0000", at: AT }, [0], false, (s) => expect(s.effects).toEqual([{ type: "host_reply", kind: "color", data: "11;rgb:0000/0000/0000" }])],
    [0, true, "unknown sequence", armed, { type: "unknown", raw: "\x1b[999z", at: AT }, [0], false, (s) => expect(s.state.armed).toBe(true)],
    [0, true, "host focus", idle, { type: "focus", focused: true, at: AT }, [0], false],
    [0, true, "host resize", idle, { type: "resize", cols: 100, rows: 30, at: AT }, [0], false],
    [0, true, "unusable resize", idle, { type: "resize", cols: Infinity, rows: -3, at: AT }, [0], false, (s) => expect(s.state.host).toEqual(idle.host)],
    [0, true, "key release", idle, { ...key("x"), action: "release" } as InputEvent, [0], false],
    [0, true, "refused paste", idle, paste("x".repeat(64), false), [0], false, (s) => expect(s.state.notices.map((n) => n.code)).toEqual(["paste_refused"])],
    [0, false, "a key", idle, key("x"), [6], true],
    [1, true, "unlock chord", locked, unlock(), [1], false, (s) => expect(s.state.locked).toBe(false)],
    [1, true, "prefix while locked", locked, prefix(), [6], true, (s) => expect(s.state.armed).toBe(false)],
    [1, true, "bound key while locked", locked, text("?"), [6], true],
    [1, false, "text unlocked", idle, text("x"), [6], true],
    [2, true, "prefix under overlay", withHelp, prefix(), [2], false, (s) => expect([s.state.armed, s.state.overlays.map((o) => o.kind)]).toEqual([false, ["help"]])],
    [2, true, "text under overlay", withHelp, text("x"), [2], false],
    [2, true, "paste under overlay", withHelp, paste("hello"), [2], false],
    [2, true, "click under overlay", withHelp, mouse(), [2], false, (s) => expect(s.effects.map((e) => e.type === "mouse" ? e.over : e.type)).toEqual(["overlay"])],
    [2, false, "click without overlay", idle, mouse(), [6], false, (s) => expect(s.effects.map((e) => e.type === "mouse" ? e.over : e.type)).toEqual(["screen"])],
    [3, true, "unbound in Navigate", navigating, key("x"), [3], false, (s) => expect(s.effects).toEqual([])],
    [3, true, "navigate key", navigating, key("j"), [3], false, (s) => expect(focusedPane(s.state)).toBe("p2")],
    [3, true, "Escape leaves Resize", resizing, named("ESCAPE"), [3], false, (s) => expect(s.state.mode).toEqual({ name: "terminal" })],
    [3, true, "non-ASCII navigate key", after(start({ navigate_pane_down: "\u{3153}" }), prefix(), text("w")), text("\u{3153}"), [3], false, (s) => expect([s.effects, s.state.mode.name]).toEqual([[], "navigate"])],
    [3, true, "text run in Copy", copying, text("abc"), [3, 3, 3], false],
    [3, true, "paste in Copy", copying, paste("abc"), [3], false],
    [3, false, "navigate key in Terminal", idle, key("j"), [6], true],
    [4, true, "direct Alt binding", directAlt, key("t", { alt: true }), [4], false, (s) => expect(s.state.overlays.map((o) => o.kind)).toEqual(["text"])],
    [4, false, "text vs direct Alt", directAlt, text("t"), [6], true],
    [4, false, "unbound Alt chord", directAlt, key("y", { alt: true }), [6], true],
    [4, false, "direct chord while armed", after(directAlt, prefix()), key("t", { alt: true }), [5], false],
    [5, true, "prefix chord", idle, prefix(), [5], false, (s) => expect(s.state.armed).toBe(true)],
    [5, true, "bound after prefix", armed, text("c"), [5], false],
    [5, false, "prefix twice", armed, prefix(), [6], true],
    [5, false, "bound without prefix", idle, text("c"), [6], true],
    [6, true, "plain key", idle, key("x"), [6], true],
    [6, true, "unidentified key", idle, { type: "key", key: "UNIDENTIFIED", mods: {}, text: "\u{e000}", action: "press", at: AT }, [6], false],
  ];

  it("ladder table", () => {
    for (const [level, takes, name, state, event, levels, pane, check] of rows) {
      const step = reduce(state, event);
      const label = `${level} ${takes ? "takes" : "passes"} ${name}`;
      const inputs = paneInputs(step.effects);
      expect({ label, levels: step.levels, pane: inputs.length > 0 }).toEqual({ label, levels, pane });
      if (pane) expect(inputs[0]).toBe(event as never);
      check?.(step);
    }
    for (const level of [0, 1, 2, 3, 4, 5, 6] as Level[]) {
      expect({ level, takes: rows.some(([l, t]) => l === level && t) }).toEqual({ level, takes: true });
      if (level < 6) expect({ level, passes: rows.some(([l, t]) => l === level && !t) }).toEqual({ level, passes: true });
    }
  });
});

describe("the prefix machine", () => {
  type Row = [row: number, name: string, from: ModelState, events: ModelEvent[], armed: boolean, pane: number[], check?: (state: ModelState, steps: Step[]) => void];
  const rows: Row[] = [
    [1, "arms and shows hints", idle, [prefix()], true, [], (s) => expect([modeBar(s)!.mode, modeBar(s)!.hints.map((h) => h.label)]).toEqual(["prefix", ["cancel", "sendPrefix", "workspaceNav", "keybinds"]])],
    [1, "arms with no deadline", idle, [prefix(), { type: "deadline", name: "prefix", at: AT + 86_400_000 }], true, [], (s) => expect([...s.deadlines.keys()]).toEqual([])],
    [2, "doubled prefix sends literal", idle, [prefix(), prefix()], false, [1]],
    [3, "bound text runs action", armed, [text("c")], false, [], (s) => expect(s.overlays).toEqual([expect.objectContaining({ kind: "text", purpose: "new_tab", target: { kind: "workspace", id: "w1" } })])],
    [3, "bound key enters mode", armed, [key("[")], false, [], (s) => expect(s.mode.name).toBe("copy")],
    [3, "digit text switches tab", armed, [text("2")], false, [], (s) => expect(s.focus.tabs["w1"]).toBe("t2")],
    [3, "digit keys switch tabs", idle, [prefix(), named("DIGIT_2"), prefix(), named("DIGIT_1")], false, [], (s) => expect(s.focus.tabs["w1"]).toBe("t1")],
    [4, "Escape disarms", armed, [named("ESCAPE")], false, [], (s) => expect(s.overlays).toEqual([])],
    [4, "Escape disarms even if bound", after(start({ help: ["prefix+?", "prefix+esc"] }), prefix()), [named("ESCAPE")], false, [], (s) => expect(s.overlays).toEqual([])],
    [4, "ctrl+[ disarms", armed, [key("[", { ctrl: true })], false, [], (s) => expect(s.mode).toEqual({ name: "terminal" })],
    [5, "non-ASCII bound after prefix dropped with ime_prefix", after(start({ new_tab: "prefix+\u{d55c}" }), prefix()), [text("\u{d55c}")], false, [], (s) => expect([s.overlays, s.notices.map((n) => n.code)]).toEqual([[], ["ime_prefix"]])],
    [5, "unbound text dropped", armed, [text("y")], false, []],
    [5, "unbound key sends nothing", armed, [named("F5")], false, [], (_s, steps) => expect(steps.flatMap((x) => x.effects)).toEqual([])],
    [5, "unbound key twice sends second", armed, [named("F5"), named("F5")], false, [1]],
    [6, "paste disarms and forwards", armed, [paste("pasted")], false, [0]],
    [6, "mouse press disarms and forwards", armed, [mouse()], false, [], (_s, steps) => expect(steps[0]!.effects.map((e) => e.type)).toEqual(["mouse"])],
    [6, "wheel disarms", armed, [mouse("wheelUp")], false, []],
    [7, "host focus lost disarms", armed, [{ type: "focus", focused: false, at: AT }], false, []],
    [7, "keymap reload disarms", armed, [{ type: "keys", keys: {}, at: AT }], false, []],
  ];

  it("prefix table and hangul ime_prefix notice", () => {
    for (const [row, name, from, events, wantArmed, pane, check] of rows) {
      const steps: Step[] = [];
      let state = from;
      for (const e of events) { const step = reduce(state, e); steps.push(step); state = step.state; }
      const sent = steps.flatMap((s) => paneInputs(s.effects));
      expect({ label: `row ${row}: ${name}`, armed: state.armed, sent: sent.length }).toEqual({ label: `row ${row}: ${name}`, armed: wantArmed, sent: pane.length });
      pane.forEach((index, i) => expect(sent[i]).toBe(events[index] as never));
      check?.(state, steps);
    }
    expect(new Set(rows.map(([r]) => r))).toEqual(new Set([1, 2, 3, 4, 5, 6, 7]));

    const step = reduce(armed, text("\u{d55c}"));
    const again = after(step.state, prefix(), text("\u{d55c}"));
    expect([paneInputs(step.effects), step.state.armed, step.state.notices.map((n) => n.code), again.notices.map((n) => n.code), after(armed, text("y")).notices])
      .toEqual([[], false, ["ime_prefix"], ["ime_prefix"], []]);
  });
});

describe("hangul and rename field limits", () => {
  const word = "\u{d55c}\u{ae00}";

  it("delivers Hangul once across every UTF-8 cut, drops only the first syllable when armed, and enforces rename field budgets", () => {
    expect(paneInputs(reduce(idle, text(word)).effects).map((i) => i.type === "text" && i.text)).toEqual([word]);
    const bytes = new TextEncoder().encode(word);
    for (let cut = 1; cut < bytes.length; cut++) {
      const f = new Framer();
      let state = idle;
      const sent: string[] = [];
      for (const e of [...f.feed(bytes.slice(0, cut), AT), ...f.feed(bytes.slice(cut), AT + 1)]) {
        const step = reduce(state, e);
        const ins = paneInputs(step.effects);
        expect(ins.length).toBeLessThanOrEqual(1);
        for (const i of ins) sent.push(i.type === "text" ? i.text : "?");
        state = step.state;
      }
      expect(sent.join("")).toBe(word);
    }
    const armedStep = reduce(armed, text(word));
    expect([paneInputs(armedStep.effects).map((i) => i.type === "text" && i.text), armedStep.state.armed]).toEqual([["\u{ae00}"], false]);

    const renaming = after(idle, prefix(), key("P"));
    const shown = (s: ModelState) => { const t = s.overlays.at(-1)!; return t.kind === "text" ? t.field.graphemes : []; };
    const inserted = reduce(renaming, text(word));
    expect([renaming.overlays, paneInputs(inserted.effects), shown(inserted.state)])
      .toEqual([[expect.objectContaining({ kind: "text", purpose: "rename_pane" })], [], ["\u{d55c}", "\u{ae00}"]]);

    let grown = after(renaming, text("ab"));
    for (let n = 0; n < TEXT_FIELD_MAX_CODE_POINTS; n++) grown = reduce(grown, text("\u0301")).state;
    const bulk = after(renaming, text("ab"), text("\u0301".repeat(4 * TEXT_FIELD_MAX_CODE_POINTS)));
    const nearly = after(renaming, text(`x${"\u0301".repeat(TEXT_FIELD_MAX_CODE_POINTS - 2)}`));
    const typed = after(nearly, text("e\u0301"));
    expect([
      shown(grown).length, shown(grown)[0], shown(grown)[1]![0], [...shown(grown).join("")].length,
      [...shown(bulk).join("")], shown(nearly).length, shown(typed), shown(after(nearly, paste("e\u0301"))), shown(after(typed, text("z"))),
    ]).toEqual([2, "a", "b", TEXT_FIELD_MAX_CODE_POINTS, [...shown(grown).join("")], 1, [...shown(nearly), "e"], [...shown(nearly), "e"], shown(typed)]);

    const longMarks = `e${"\u0301".repeat(2 * TEXT_FIELD_MAX_CODE_POINTS)}`;
    const renLong = after(start(undefined, { workspaces: [{ id: "w1", name: "one", tabs: [{ id: "t1", name: "a", panes: [{ id: "p1", name: longMarks }] }] }] }), prefix(), key("P"));
    const enter = (s: ModelState) => reduce(s, named("ENTER"));
    expect([enter(renLong).effects, enter(renLong).state.overlays, enter(after(renLong, text("x"))).effects, enter(after(renLong, named("BACKSPACE"), text("x"))).effects])
      .toEqual([[], [], [], [{ type: "run", action: "rename_pane", target: { kind: "pane", id: "p1" }, index: null, name: "x" }]]);

    const prefixName = "x".repeat(TEXT_FIELD_MAX_GRAPHEMES);
    const renameWs = (name: string, ...events: ModelEvent[]) =>
      reduce(after(start(undefined, { workspaces: [{ ...WORLD.workspaces[0]!, name }] }), { type: "action", action: "rename_workspace", at: AT }, ...events), named("ENTER")).effects;
    const longWs = `${prefixName}y`;
    expect([
      renameWs(longWs), renameWs(longWs, named("HOME"), named("END")),
      renameWs(longWs, named("END"), named("DELETE"), text("z")), renameWs(longWs, paste(prefixName)),
      renameWs(longWs, named("END"), named("BACKSPACE"), text("x")), renameWs(prefixName, named("END"), named("BACKSPACE"), text("x")),
    ]).toEqual([[], [], [], [], [{ type: "run", action: "rename_workspace", target: { kind: "workspace", id: "w1" }, index: null, name: prefixName }], []]);
  });
});

describe("overlays, focus, and layout actions as data", () => {
  it("closes every overlay via its declared closeKeys and close_overlay", () => {
    const open: Record<keyof typeof OVERLAYS, ModelState> = {
      help: withHelp, text: after(idle, prefix(), key("P")), confirm: after(idle, prefix(), key("D")),
      goto: after(idle, prefix(), text("g")), menu: after(idle, prefix(), named("ENTER")),
      switcher: after(reduce(idle, { type: "resize", cols: 45, rows: 30, at: AT }).state, prefix(), text("w")),
      context: reduce(idle, { type: "context", target: { kind: "pane", id: focused(idle.world, idle.focus).pane!.id }, cell: { x: 30, y: 4 }, at: AT }).state,
      worktrees: reduce(idle, { type: "worktrees", target: { kind: "workspace", id: "w1" }, checkouts: [], at: AT }).state,
    };
    for (const [kind, entry] of Object.entries(OVERLAYS)) {
      const state = open[kind as keyof typeof OVERLAYS];
      expect(state.overlays.map((o): string => o.kind)).toEqual([kind]);
      for (const ck of entry.closeKeys) {
        const ev = ck === "esc" ? named("ESCAPE") : ck === "enter" ? named("ENTER") : key(ck);
        expect({ kind, ck, open: reduce(state, ev).state.overlays.length }).toEqual({ kind, ck, open: 0 });
      }
    }
    const filtering = after(open.help, text("/"));
    expect([reduce(open.help, key("x")).state.overlays.length, reduce(filtering, named("ESCAPE")).state.overlays.length, reduce(filtering, named("ENTER")).state.overlays.length])
      .toEqual([1, 1, 1]);

    const closeEv: ModelEvent = { type: "close_overlay", at: AT };
    for (const s of [open.help, open.text, open.confirm, open.goto, open.menu]) {
      const [clicked, escaped] = [reduce(s, closeEv), reduce(s, named("ESCAPE"))];
      expect([clicked.state, clicked.effects, clicked.state.overlays.length]).toEqual([escaped.state, escaped.effects, 0]);
    }
    expect(reduce(idle, closeEv).state).toBe(idle);
  });

  it("cycles panes locally, tracks previous across zoomed tabs, and emits close/follow/navigate/notice data", () => {
    const moved = after(idle, prefix(), named("TAB"));
    expect([focusedPane(moved), moved.focus.previous, focusedPane(after(moved, prefix(), named("TAB", { shift: true })))]).toEqual(["p2", "p1", "p1"]);

    const SEEN_WORLD: World = {
      workspaces: [
        { id: "w1", name: "one", tabs: [{ id: "t1", name: "a", panes: [{ id: "p1", name: "", created: 11 }, { id: "p2", name: "", created: 12 }] }, { id: "t2", name: "b", panes: [{ id: "p3", name: "", created: 13 }] }] },
        { id: "w2", name: "two", tabs: [{ id: "t3", name: "c", panes: [{ id: "p4", name: "", created: 14 }] }] },
      ],
    };
    const seen = start(undefined, SEEN_WORLD);
    const onW2 = after(seen, { type: "select", target: { kind: "workspace", id: "w2" }, at: AT });
    const onT2 = after(seen, { type: "select", target: { kind: "tab", id: "t2" }, at: AT });
    const closeCases: [string, ModelState, "close_pane" | "close_tab" | "close_workspace", unknown[], unknown[]][] = [
      ["pane in split", seen, "close_pane", [{ type: "run", action: "close_pane", target: { kind: "pane", id: "p1" }, index: null, name: null, seen: [{ id: "p1", created: 11 }] }], []],
      ["tab of two", seen, "close_tab", [{ type: "run", action: "close_tab", target: { kind: "tab", id: "t1" }, index: null, name: null, seen: [{ id: "p1", created: 11 }, { id: "p2", created: 12 }] }], []],
      ["only pane in ws", onW2, "close_pane", [], [{ kind: "confirm", purpose: "close_workspace", target: { kind: "workspace", id: "w2" }, seen: [{ id: "p4", created: 14 }] }]],
      ["only tab in ws", onW2, "close_tab", [], [{ kind: "confirm", purpose: "close_workspace", target: { kind: "workspace", id: "w2" }, seen: [{ id: "p4", created: 14 }] }]],
      ["only pane in tab beside others", onT2, "close_pane", [{ type: "run", action: "close_pane", target: { kind: "pane", id: "p3" }, index: null, name: null, seen: [{ id: "p3", created: 13 }] }], []],
      ["close workspace", seen, "close_workspace", [], [{ kind: "confirm", purpose: "close_workspace", target: { kind: "workspace", id: "w1" }, seen: [{ id: "p1", created: 11 }, { id: "p2", created: 12 }, { id: "p3", created: 13 }] }]],
    ];
    for (const [name, s, action, run, overlays] of closeCases) {
      const step = reduce(s, { type: "action", action, at: AT });
      expect({ name, run: runs(step), overlays: step.state.overlays } as unknown).toEqual({ name, run, overlays });
    }

    const asking = after(seen, { type: "action", action: "close_workspace", at: AT });
    expect([runs(reduce(asking, key("y"))), runs(reduce(asking, key("n"))), reduce(asking, key("n")).state.overlays])
      .toEqual([[{ type: "run", action: "close_workspace", target: { kind: "workspace", id: "w1" }, index: null, name: null, seen: [{ id: "p1", created: 11 }, { id: "p2", created: 12 }, { id: "p3", created: 13 }] }], [], []]);

    const grown: World = { workspaces: [...SEEN_WORLD.workspaces, { id: "w3", name: "new", tabs: [{ id: "t9", name: "n", panes: [{ id: "p9", name: "" }] }] }] };
    const waiting = after(seen, { type: "follow", target: { kind: "pane", id: "p9" }, away: null, at: AT });
    const shown = after(waiting, { type: "world", world: grown, at: AT });
    const dropped = after(waiting, { type: "select", target: { kind: "tab", id: "t2" }, at: AT }, { type: "world", world: grown, at: AT });
    const moving = after(seen, { type: "follow", target: { kind: "pane", id: "p2" }, away: "t1", at: AT });
    const movedW: World = { workspaces: [SEEN_WORLD.workspaces[0]!, { ...SEEN_WORLD.workspaces[1]!, tabs: [...SEEN_WORLD.workspaces[1]!.tabs, { id: "t8", name: "x", panes: [{ id: "p2", name: "" }] }] }].map((w) => w.id === "w1" ? { ...w, tabs: [{ ...w.tabs[0]!, panes: [w.tabs[0]!.panes[0]!] }, w.tabs[1]!] } : w) };
    const there = after(moving, { type: "world", world: movedW, at: AT });
    expect([
      [waiting.focus.workspace, waiting.following], [shown.focus.workspace, focusedPane(shown), shown.following],
      [dropped.focus.workspace, focusedPane(dropped), dropped.following], [focusedPane(moving), moving.following?.target.id],
      [there.focus.workspace, focusedPane(there), there.following],
    ]).toEqual([["w1", { target: { kind: "pane", id: "p9" }, away: null }], ["w3", "p9", null], ["w1", "p3", null], ["p1", "p2"], ["w2", "p2", null]]);

    const pointing = after(seen, prefix(), text("w"), named("ARROW_DOWN"));
    const up = reduce(pointing, named("ARROW_UP", { shift: true }));
    const move = reduce(pointing, text("m"));
    expect([
      pointing.mode, runs(up), up.state.mode.name, runs(reduce(pointing, named("ARROW_DOWN", { shift: true }))),
      runs(move), move.state.mode.name, modeBar(pointing),
    ]).toEqual([
      { name: "navigate", preview: "w2" }, [{ type: "run", action: "navigate_move_up", target: { kind: "workspace", id: "w2" }, index: null, name: null }], "navigate",
      [{ type: "run", action: "navigate_move_down", target: { kind: "workspace", id: "w2" }, index: null, name: null }],
      [{ type: "run", action: "navigate_move_pane", target: { kind: "pane", id: "p1" }, index: null, name: "a", to: "w2" }], "terminal",
      expect.objectContaining({ mode: "navigate", hints: [{ key: "", label: "escBack" }, { key: "↑/↓", label: "workspace" }, { key: "tab", label: "pane" }, { key: "?", label: "keybinds" }] }),
    ]);

    const calm = after(seen, { type: "notice", code: "layout_unchanged", data: { action: "zoom", reason: "single_pane" }, calm: true, at: AT });
    const plain = after(seen, { type: "notice", code: "layout_refused", data: { action: "zoom", reason: "x" }, at: AT });
    expect([calm.notices.map((n) => n.calm), plain.notices.map((n) => n.calm)]).toEqual([[true], [undefined]]);

    const zoomWorld: World = { workspaces: [{ id: "w", name: "w", tabs: [{ id: "ta", name: "a", panes: [{ id: "A", name: "" }] }, { id: "tb", name: "b", panes: [{ id: "B", name: "" }, { id: "C", name: "" }], zoomed: "B" }] }] };
    const zStart = start(undefined, zoomWorld);
    const zTab = after(zStart, { type: "select", target: { kind: "tab", id: "tb" }, at: AT });
    const zCycled = after(zTab, { type: "action", action: "cycle_pane_next", at: AT });
    const zBack = after(zCycled, { type: "action", action: "last_pane", at: AT });
    const shownId = (s: ModelState) => focused(s.world, s.focus).pane?.id;
    expect([shownId(zStart), shownId(zTab), shownId(zCycled), zCycled.focus.previous, shownId(zBack)]).toEqual(["A", "B", "B", "A", "A"]);
  });
});
