import { describe, expect, it } from "bun:test";
import { resolveAllHerdrKeys } from "../../shared/herdr-keys.ts";
import { type Mods, typedKey } from "../input/decode.ts";
import { Framer } from "../input/framer.ts";
import type { World } from "./focus.ts";
import { cleanConfigText, helpRows, modeBar, shownRefusals } from "./hints.ts";
import { buildKeymap, type DropCode, type Keymap } from "./keymap.ts";
import { initialState, type ModelEvent, type ModelState, reduce, type Step } from "./reduce.ts";

const AT = 1_000;
const WORLD: World = { workspaces: [{ id: "w1", name: "one", tabs: [{ id: "t1", name: "a", panes: [{ id: "p1", name: "" }] }] }] };
const key = (char: string, mods: Mods = {}): ModelEvent => ({ ...typedKey(char, mods), at: AT });
const start = (keys?: unknown, world = WORLD): ModelState => reduce(initialState(keys), { type: "world", world, at: 0 }).state;
const sentToPane = (state: ModelState, event: ModelEvent) => reduce(state, event).effects.filter((e) => e.type === "pane").length;
const helpKeys = (km: Keymap, action: string, mode?: string) => helpRows(km).find((r) => r.action === action && (mode === undefined || r.mode === mode))!.keys;
const rowBindings = (km: Keymap, action: string) => km.rows.find((r) => r.action === action)!.bindings.map((b) => b.text);
const noteFor = (s: ModelState | Keymap, action: string) => ("keymap" in s ? s.keymap : s).notes.filter((n) => "action" in n && n.action === action);
const asAction = (state: ModelState, action: string, index?: number) => {
  const { state: next, effects } = reduce(state, { type: "action", action, index, at: AT } as ModelEvent);
  return { state: next, effects };
};

function typed(state: ModelState, ...reads: string[]): Pick<Step, "state" | "effects"> {
  const framer = new Framer();
  const effects: Step["effects"][number][] = [];
  reads.forEach((read, i) => {
    for (const event of [...framer.feed(Uint8Array.from(read, (c) => c.charCodeAt(0)), AT + i * 1_000), ...framer.tick(AT + i * 1_000 + 999)]) {
      const step = reduce(state, event);
      state = step.state;
      effects.push(...step.effects);
    }
  });
  return { state, effects };
}

describe("the keymap table", () => {
  it("keeps menu on prefix+enter and leaves prefix+i free for config", () => {
    const km = buildKeymap({ new_tab: "prefix+enter" });
    expect([km.notes, rowBindings(km, "menu"), rowBindings(km, "new_tab"), typed(start({ new_tab: "prefix+enter" }), "\x02", "\r").state.overlays.map((o) => o.kind)])
      .toEqual([[{ code: "fixed_key", action: "new_tab", binding: "prefix+enter" }], ["prefix+enter"], [], ["menu"]]);
    const pi = buildKeymap({ new_tab: "prefix+i" });
    expect([pi.notes, rowBindings(pi, "new_tab")]).toEqual([[], ["prefix+i"]]);
  });

  it("matches herdr resolver rows, navigate defaults, custom prefix/alt/unbound, lock chord, and legacy/blank notes", () => {
    for (const keys of [undefined, { prefix: "ctrl+a" }, { new_tab: "alt+t" }, { zoom: "" }]) {
      const resolved = resolveAllHerdrKeys(keys);
      const rows = buildKeymap(keys).rows.filter((r) => r.source === "herdr" && r.mode === "terminal");
      expect(rows.map(({ action, default: d, bindings }) => ({ action, default: d, bindings })))
        .toEqual(resolved.actions.map(({ action, default: d, bindings }) => ({ action, default: d, bindings })));
    }
    expect(buildKeymap(undefined).rows.filter((r) => r.mode === "navigate" && r.source === "herdr").map((r) => [r.action, r.bindings.map((b) => b.text)])).toEqual([
      ["navigate_workspace_up", ["up"]], ["navigate_workspace_down", ["down"]], ["navigate_pane_left", ["left", "h"]],
      ["navigate_pane_down", ["j"]], ["navigate_pane_up", ["k"]], ["navigate_pane_right", ["right", "l"]],
      ["next_tab", ["n"]], ["previous_tab", ["p"]], ["next_workspace", []], ["previous_workspace", []],
    ]);
    const unbound = buildKeymap({ zoom: "" });
    expect([
      buildKeymap({ prefix: "ctrl+a" }).prefixes.map((p) => p.text),
      Object.values(buildKeymap({ split_vertical: ["prefix+v", "alt+v"] }).direct),
      rowBindings(unbound, "zoom"), Object.values(unbound.afterPrefix).some((b) => b.action === "zoom"),
    ]).toEqual([["ctrl+a"], expect.arrayContaining([{ action: "split_vertical", index: null }]), [], false]);

    const taken = buildKeymap({ new_tab: "ctrl+alt+g" });
    const cmdLock = buildKeymap({ command: [{ key: "ctrl+alt+g", command: "x" }] });
    expect([
      rowBindings(buildKeymap(undefined), "lock"), rowBindings(taken, "lock"), taken.notes,
      buildKeymap({ prefix: "ctrl+alt+g" }).notes, rowBindings(cmdLock, "lock"), cmdLock.notes,
      buildKeymap({ indexed: { tabs: "ctrl" }, zoom: " " }).notes,
    ]).toEqual([
      ["ctrl+alt+g"], [], expect.arrayContaining([{ code: "lock_taken", holder: "new_tab" }]),
      expect.arrayContaining([{ code: "lock_taken", holder: "prefix" }]), [], [{ code: "lock_taken", holder: "command" }],
      [{ code: "indexed_legacy", entry: "tabs" }, { code: "blank_binding", action: "zoom" }],
    ]);
  });

  it("reloads keymaps, resets armed/locked states, and reports refusals or unreadable config", () => {
    const armed = reduce(start(), key("b", { ctrl: true })).state;
    const reloaded = reduce(armed, { type: "keys", keys: { prefix: "ctrl+a", new_tab: "prefix+t" }, at: AT });
    const rearmed = reduce(reloaded.state, key("a", { ctrl: true })).state;
    const refused = reduce(reloaded.state, { type: "keys", keys: { new_tab: "prefix+nonsense+x", zoom: "q", bogus: "x" }, at: AT }).state;
    const unread = reduce(reloaded.state, { type: "keys", keys: { prefix: 5 }, at: AT }).state;
    expect([
      armed.armed, reloaded.effects, reloaded.state.armed, sentToPane(reloaded.state, key("b", { ctrl: true })),
      rearmed.armed, modeBar(rearmed)!.hints.find((h) => h.label === "sendPrefix")!.key, helpKeys(reloaded.state.keymap, "new_tab"),
      refused.notices.map((n) => [n.code, n.data]), unread.keymap.prefixes.map((p) => p.text), unread.notices.map((n) => n.code),
    ]).toEqual([true, [], false, 1, true, "ctrl+a", ["prefix+t"], [["keys_refused", { count: 3 }]], ["ctrl+b"], ["keys_unread"]]);

    const locked = reduce(start(), key("g", { ctrl: true, alt: true })).state;
    const unlocked = reduce(locked, { type: "keys", keys: { new_tab: "ctrl+alt+g" }, at: AT });
    expect([locked.locked, unlocked.state.locked, unlocked.state.notices.map((n) => n.code)]).toEqual([true, false, ["unlocked", "keys_refused"]]);
  });

  it("drops cancel keys and undeliverable bindings with one note and hides them from help and mode bar", () => {
    const cancel = buildKeymap({ help: ["prefix+?", "prefix+esc"], zoom: "prefix+ctrl+[" });
    const armedCancel = reduce(start({ help: ["prefix+?", "prefix+esc"] }), key("b", { ctrl: true })).state;
    const escaped = reduce(armedCancel, { type: "key", key: "ESCAPE", mods: {}, action: "press", at: AT }).state;
    expect([
      cancel.notes, helpKeys(cancel, "help"), helpKeys(cancel, "zoom"), Object.values(cancel.afterPrefix).some((b) => b.action === "zoom"),
      modeBar(armedCancel)!.hints.find((h) => h.label === "keybinds")!.key, escaped.armed, escaped.overlays,
    ]).toEqual([
      [{ code: "cancel_key", action: "help", binding: "prefix+esc" }, { code: "cancel_key", action: "zoom", binding: "prefix+ctrl+[" }],
      ["prefix+?"], [], false, "?", false, [],
    ]);

    const rows: [Record<string, unknown>, string, Record<string, string>][] = [
      [{ new_tab: "prefix+\u314a" }, "new_tab", { code: "not_typable", action: "new_tab", binding: "prefix+\u314a" }],
      [{ split_vertical: "prefix+hyper+v" }, "split_vertical", { code: "no_such_modifier", action: "split_vertical", binding: "prefix+hyper+v" }],
      [{ navigate_pane_down: "left" }, "navigate_pane_down", { code: "fixed_key", action: "navigate_pane_down", binding: "left" }],
      [{ navigate_pane_up: "shift+tab" }, "navigate_pane_up", { code: "fixed_key", action: "navigate_pane_up", binding: "shift+tab" }],
      [{ zoom: "prefix+shift+space" }, "zoom", { code: "shift_in_text", action: "zoom", binding: "prefix+shift+space" }],
      [{ zoom: "ctrl+!" }, "zoom", { code: "shifted_character", action: "zoom", binding: "ctrl+!" }],
      [{ zoom: "prefix+f30" }, "zoom", { code: "not_typable", action: "zoom", binding: "prefix+f30" }],
      [{ zoom: "prefix+esc" }, "zoom", { code: "cancel_key", action: "zoom", binding: "prefix+esc" }],
    ];
    for (const [keys, action, note] of rows) {
      const km = buildKeymap(keys);
      const shown = helpRows(km).filter((h) => h.action === action && h.mode === (action.startsWith("navigate") ? "navigate" : "terminal"));
      expect<unknown[]>([noteFor(km, action), shown.flatMap((h) => h.keys).filter((t) => t === note.binding), reduce(start(), { type: "keys", keys, at: AT }).state.notices.map((n) => n.code)])
        .toEqual([[note], [], ["keys_refused"]]);
    }
    const repro = buildKeymap({ new_tab: "prefix+\u314a", split_vertical: "prefix+hyper+v" });
    const armed = reduce(start({ new_tab: "prefix+\u314a", split_vertical: "prefix+hyper+v" }), key("b", { ctrl: true })).state;
    expect([
      modeBar(armed)!.hints.filter((h) => h.key.includes("\u314a") || h.key.includes("hyper")),
      ["new_tab", "split_vertical"].map((a) => helpKeys(repro, a)),
      buildKeymap({ navigate_pane_down: "left", navigate_pane_up: "shift+tab" }).notes,
      helpKeys(buildKeymap({ copy_mode: "prefix+9" }), "switch_tab"),
    ]).toEqual([
      [], [[], []],
      [{ code: "fixed_key", action: "navigate_pane_down", binding: "left" }, { code: "fixed_key", action: "navigate_pane_up", binding: "shift+tab" }],
      [1, 2, 3, 4, 5, 6, 7, 8].map((d) => `prefix+${d}`),
    ]);
  });

  it("shifted digit and punctuation bindings by bytes, duplicates, and range losses", () => {
    const twoWs: World = { workspaces: [WORLD.workspaces[0]!, { id: "w2", name: "two", tabs: [{ id: "t2", name: "b", panes: [{ id: "p2", name: "" }] }] }] };
    const state = start({ switch_workspace: "prefix+shift+1..9" }, twoWs);
    expect([["@", "\x1b[50;2u"].map((s) => typed(state, "\x02", s).state.focus.workspace), noteFor(state, "switch_workspace"), helpKeys(state.keymap, "switch_workspace")])
      .toEqual([["w2", "w2"], [], ["prefix+shift+1..9"]]);

    const single = start({ toggle_sidebar: "prefix+shift+;", zoom: "alt+shift+1" });
    const armed = typed(single, "\x02").state;
    expect([
      single.keymap.notes,
      ...([":", "\x1b[59;2u"].map((c) => typed(armed, c))),
      ...(["\x1b!", "\x1b[49;4u"].map((b) => typed(single, b))),
      helpKeys(single.keymap, "toggle_sidebar"), helpKeys(single.keymap, "zoom"),
    ]).toEqual([[], asAction(armed, "toggle_sidebar"), asAction(armed, "toggle_sidebar"), asAction(single, "zoom"), asAction(single, "zoom"), ["prefix+shift+;"], ["alt+shift+1"]]);

    const both = start({ new_tab: "prefix+@", split_vertical: "prefix+shift+2" });
    expect([both.keymap.notes, typed(both, "\x02", "@").state.overlays, helpKeys(both.keymap, "split_vertical")])
      .toEqual([[{ code: "taken", action: "split_vertical", binding: "prefix+shift+2", holder: "new_tab" }], [expect.objectContaining({ kind: "text", purpose: "new_tab" })], []]);

    for (const zoom of ["prefix+shift+/", "prefix+?"]) {
      const over = start({ zoom });
      expect([over.keymap.notes, reduce(start(), { type: "keys", keys: { zoom }, at: AT }).state.notices, helpKeys(over.keymap, "help"), typed(over, "\x02", "?")])
        .toEqual([[], [], [], asAction(typed(over, "\x02").state, "zoom")]);
    }
    const range = buildKeymap({ switch_workspace: "prefix+shift+1..9", new_tab: "prefix+#" });
    expect([range.notes, helpKeys(range, "switch_workspace")])
      .toEqual([[{ code: "taken", action: "switch_workspace", binding: "prefix+shift+3", holder: "new_tab" }], [1, 2, 4, 5, 6, 7, 8, 9].map((d) => `prefix+shift+${d}`)]);
  });

  it("falls back for untypable prefix and detach without stealing bound keys", () => {
    const reasons: Record<string, DropCode> = { "hyper+b": "no_such_modifier", f30: "not_typable", "ctrl+!": "shifted_character", "\u314a": "not_typable" };
    for (const [prefix, reason] of Object.entries(reasons)) {
      const s = start({ prefix });
      expect([
        ["\x02", "\x1b[98;5u"].map((b) => typed(s, b, "q").effects),
        s.keymap.notes, modeBar(typed(s, "\x02").state)!.hints.find((h) => h.label === "sendPrefix")!.key,
      ]).toEqual([[[{ type: "quit" }], [{ type: "quit" }]], [{ code: "prefix_fallback", action: "prefix", binding: prefix, reason, fallback: "ctrl+b", skipped: [] }], "ctrl+b"]);
    }

    const held = start({ prefix: "hyper+b", zoom: "ctrl+b" });
    const byCmd = start({ prefix: "hyper+b", command: [{ key: "ctrl+b", command: "x" }] });
    const afterHeld = start({ prefix: "hyper+b", zoom: "prefix+ctrl+b" });
    expect([
      noteFor(held, "prefix"), typed(held, "\x01", "q").effects, typed(held, "\x02"),
      noteFor(byCmd, "prefix"), typed(byCmd, "\x01", "q").effects,
      afterHeld.keymap.notes, typed(afterHeld, "\x01", "\x02"),
    ]).toEqual([
      [{ code: "prefix_fallback", action: "prefix", binding: "hyper+b", reason: "no_such_modifier", fallback: "ctrl+a", skipped: [{ key: "ctrl+b", holder: "zoom" }] }],
      [{ type: "quit" }], asAction(held, "zoom"),
      [{ code: "prefix_fallback", action: "prefix", binding: "hyper+b", reason: "no_such_modifier", fallback: "ctrl+a", skipped: [{ key: "ctrl+b", holder: "command" }] }],
      [{ type: "quit" }],
      [{ code: "prefix_fallback", action: "prefix", binding: "hyper+b", reason: "no_such_modifier", fallback: "ctrl+a", skipped: [{ key: "ctrl+b", holder: "zoom" }] }],
      asAction(typed(afterHeld, "\x01").state, "zoom"),
    ]);

    const armed = typed(start({ prefix: "hyper+b" }), "\x02").state;
    const typable = reduce(armed, { type: "keys", keys: { prefix: "ctrl+a" }, at: AT }).state;
    const back = reduce(typed(typable, "\x01").state, { type: "keys", keys: { prefix: "hyper+b" }, at: AT }).state;
    expect([armed.armed, typable.armed, typable.keymap.notes, typable.keymap.prefixes.map((p) => p.text), typed(typable, "\x02").effects.map((e) => e.type), back.armed, back.keymap.notes.map((n) => n.code), back.keymap.prefixes.map((p) => p.text)])
      .toEqual([true, false, [], ["ctrl+a"], ["pane"], false, ["prefix_fallback"], ["ctrl+b"]]);

    for (const detach of ["", "prefix+hyper+q", "ctrl+!"]) {
      const s = start({ detach });
      expect([typed(s, "\x02", "q").effects, s.keymap.notes.filter((n) => n.code === "detach_fallback")])
        .toEqual([[{ type: "quit" }], [{ code: "detach_fallback", fallback: "prefix+q", skipped: [] }]]);
    }
    const qHeld = start({ detach: "", zoom: "prefix+q" });
    expect([qHeld.keymap.notes, typed(qHeld, "\x02", "\x11").effects, typed(start({ prefix: "ctrl+q", detach: "ctrl+q" }), "\x11", "q").effects])
      .toEqual([[{ code: "detach_fallback", fallback: "prefix+ctrl+q", skipped: [{ key: "prefix+q", holder: "zoom" }] }], [{ type: "quit" }], [{ type: "quit" }]]);

    // Exhausted fallbacks never steal bound keys
    const allDetach = start({ close_pane: "prefix+q", zoom: "prefix+ctrl+q", new_tab: "prefix+alt+q" });
    const armedD = typed(allDetach, "\x02").state;
    expect([
      typed(allDetach, "\x02", "q"), typed(allDetach, "\x02", "\x11"), typed(allDetach, "\x02", "\x1bq").state.overlays,
      helpKeys(allDetach.keymap, "detach"), allDetach.keymap.notes, reduce(allDetach, { type: "action", action: "detach", at: AT }).effects,
    ]).toEqual([
      asAction(armedD, "close_pane"), asAction(armedD, "zoom"), [expect.objectContaining({ kind: "text", purpose: "new_tab" })],
      [], [{ code: "detach_unreachable", skipped: [{ key: "prefix+q", holder: "close_pane" }, { key: "prefix+ctrl+q", holder: "zoom" }, { key: "prefix+alt+q", holder: "new_tab" }] }], [{ type: "quit" }],
    ]);

    const noPrefix = start({ prefix: "hyper+b", zoom: "ctrl+b", new_tab: "ctrl+a", split_vertical: "ctrl+]", split_horizontal: "ctrl+\\" });
    expect([
      ...([["\x02", "zoom"], ["\x1c", "split_horizontal"], ["\x1d", "split_vertical"]] as const).map(([b, a]) => [typed(noPrefix, b), asAction(noPrefix, a)]),
      typed(noPrefix, "\x01").state.overlays, noPrefix.keymap.prefixes, noPrefix.keymap.notes,
      helpRows(noPrefix.keymap).filter((r) => r.keys.some((t) => t.startsWith("prefix+"))),
      reduce(noPrefix, { type: "action", action: "detach", at: AT }).effects,
    ]).toEqual([
      [asAction(noPrefix, "zoom"), asAction(noPrefix, "zoom")],
      [asAction(noPrefix, "split_horizontal"), asAction(noPrefix, "split_horizontal")],
      [asAction(noPrefix, "split_vertical"), asAction(noPrefix, "split_vertical")],
      [expect.objectContaining({ kind: "text", purpose: "new_tab" })], [],
      [{ code: "prefix_unreachable", action: "prefix", binding: "hyper+b", reason: "no_such_modifier",
        skipped: [{ key: "ctrl+b", holder: "zoom" }, { key: "ctrl+a", holder: "new_tab" }, { key: "ctrl+]", holder: "split_vertical" }, { key: "ctrl+\\", holder: "split_horizontal" }] }],
      [], [{ type: "quit" }],
    ]);

    expect(start({ prefix: "q", extra_prefixes: ["ctrl+q", "alt+q"] }).keymap.notes)
      .toEqual([{ code: "detach_unreachable", skipped: [{ key: "prefix+q", holder: "prefix" }, { key: "prefix+ctrl+q", holder: "prefix" }, { key: "prefix+alt+q", holder: "prefix" }] }]);
  });

  it("keeps working navigate keys clean and clamps/caps config text", () => {
    const keys = { navigate_pane_right: "right" };
    const nav = typed(start(keys), "\x02", "w").state;
    expect([
      buildKeymap(keys).notes, reduce(start(), { type: "keys", keys, at: AT }).state.notices, nav.mode.name,
      ...(["\x1b[C", "\x1b[1;1C"].map((s) => typed(nav, s))),
      helpKeys(buildKeymap(keys), "navigate_pane_right", "navigate"),
    ]).toEqual([[], [], "navigate", asAction(nav, "navigate_pane_right"), asAction(nav, "navigate_pane_right"), ["right"]]);

    const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`bogus_${i}`, "x"]));
    const shown = shownRefusals(buildKeymap(many));
    expect([cleanConfigText("a\u0007b\u202ec\u200bd\n"), [...cleanConfigText("x".repeat(500))].length, shown.shown.length, shown.more])
      .toEqual(["abcd", 80, 20, 10]);
  });
});
