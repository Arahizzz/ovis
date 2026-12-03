import { describe, expect, test } from "bun:test";
import { bindingChords, HERDR_PREFIX_ACTIONS, parseHerdrBinding, resolveAllHerdrKeys, resolveHerdrKeys, type AllHerdrKeys, type HerdrChord } from "./herdr-keys.ts";

const chord = (key: string, modifiers: Partial<HerdrChord> = {}): HerdrChord => ({ ctrl: false, alt: false, shift: false, meta: false, hyper: false, key, ...modifiers });
const single = (key: string, modifiers: Partial<HerdrChord> = {}) => [{ chord: chord(key, modifiers), index: null }];
const refused = (act: string, binding: string, code: AllHerdrKeys["refusals"][number]["code"], holder: string | null = null) => [{ action: act, binding, code, holder }];
const action = (keys: AllHerdrKeys, name: string) => { const found = keys.actions.find((e) => e.action === name); if (!found) throw new Error(`no action ${name}`); return found; };
const held = (keys: AllHerdrKeys, name: string, prefixed = true) => action(keys, name).bindings.filter((b) => b.prefixed === prefixed).flatMap((b) => b.chords);
const refusal = (keys: AllHerdrKeys, name: string) => keys.refusals.filter((e) => e.action === name).map(({ action: a, binding, code, holder }) => ({ action: a, binding, code, holder }));

const herdrNavigateDefaults: AllHerdrKeys["navigate"] = ([
  ["navigate_workspace_up", "up", "ArrowUp"], ["navigate_workspace_down", "down", "ArrowDown"],
  ["navigate_pane_left", "h", "h"], ["navigate_pane_down", "j", "j"], ["navigate_pane_up", "k", "k"], ["navigate_pane_right", "l", "l"],
] as const).map(([name, def, key]) => ({ name, default: def, text: def, chord: chord(key) }));

describe("resolveAllHerdrKeys", () => {
  test("herdr's defaults with no config", () => {
    const keys = resolveAllHerdrKeys(undefined);
    expect([keys.configRead, keys.prefixes, keys.actions.length, new Set(keys.actions.map((e) => e.action)).size, keys.direct, keys.refusals])
      .toEqual([true, [{ text: "ctrl+b", chord: chord("b", { ctrl: true }) }], 52, 52, [], []]);
    expect(action(keys, "help")).toMatchObject({ default: "prefix+?" });
    expect([action(keys, "new_workspace").default, action(keys, "last_pane")]).toEqual(["prefix+shift+n", { action: "last_pane", default: "", bindings: [] }]);
    for (const [name, expected] of [
      ["help", single("?")], ["new_workspace", single("n", { shift: true })], ["split_horizontal", single("-")],
      ["cycle_pane_previous", single("Tab", { shift: true })], ["detach", single("q")],
    ] as const) expect(held(keys, name)).toEqual(expected);
    expect(action(keys, "switch_tab").bindings).toHaveLength(1);
    expect(action(keys, "switch_tab").bindings[0]).toMatchObject({ text: "prefix+1..9", prefixed: true, range: true });
    expect(held(keys, "switch_tab").map((i) => [i.chord.key, i.index])).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => [String(i), i]));
    for (const entry of keys.actions) expect(entry.bindings.map((b) => b.text)).toEqual(entry.default === "" ? [] : [entry.default]);
  });

  test("a user's changed prefix", () => {
    const keys = resolveAllHerdrKeys({ prefix: "ctrl+a", extra_prefixes: ["ctrl+space", "ctrl+a"] });
    expect([keys.prefixes, held(keys, "new_tab")])
      .toEqual([[{ text: "ctrl+a", chord: chord("a", { ctrl: true }) }, { text: "ctrl+space", chord: chord(" ", { ctrl: true }) }], single("c")]);
    const onPrefix = resolveAllHerdrKeys({ prefix: "ctrl+a", new_tab: "prefix+ctrl+a" });
    expect([refusal(onPrefix, "new_tab"), action(onPrefix, "new_tab").bindings]).toEqual([refused("new_tab", "prefix+ctrl+a", "prefix"), []]);
    const unreadable = resolveAllHerdrKeys({ prefix: "prefix+x" });
    expect([unreadable.prefixes.map((p) => p.text), refusal(unreadable, "prefix")]).toEqual([["ctrl+b"], refused("prefix", "prefix+x", "unparsable")]);
  });

  test("a direct binding", () => {
    const keys = resolveAllHerdrKeys({ new_tab: ["ctrl+t", "prefix+c"], zoom: "alt+z", next_tab: "f5", previous_tab: "cmd+shift+[" });
    expect([keys.direct, held(keys, "new_tab"), held(keys, "next_tab"), keys.refusals]).toEqual([
      [
        { action: "new_tab", text: "ctrl+t", chord: chord("t", { ctrl: true }), index: null },
        { action: "previous_tab", text: "cmd+shift+[", chord: chord("[", { meta: true, shift: true }), index: null },
        { action: "next_tab", text: "f5", chord: chord("F5"), index: null },
        { action: "zoom", text: "alt+z", chord: chord("z", { alt: true }), index: null },
      ],
      single("c"), [], [],
    ]);
  });

  test("a refused printable direct binding", () => {
    const keys = resolveAllHerdrKeys({ focus_pane_down: "j", new_tab: "shift+c", toggle_sidebar: "space", switch_tab: "1..9" });
    for (const [name, binding] of [["focus_pane_down", "j"], ["new_tab", "shift+c"], ["toggle_sidebar", "space"], ["switch_tab", "1..9"]] as const) {
      expect([refusal(keys, name), action(keys, name).bindings]).toEqual([refused(name, binding, "printable"), []]);
      expect(keys.refusals.find((e) => e.action === name)?.reason).not.toBe("");
    }
    expect(keys.direct).toEqual([]);
  });

  test("the sixteen prefix actions resolve exactly as the existing resolver does", () => {
    expect(resolveHerdrKeys(undefined).bindings).toMatchObject({ new_tab: ["prefix+c"], switch_tab: ["prefix+1..9"], split_horizontal: ["prefix+minus"], help: ["prefix+?"], toggle_sidebar: ["prefix+b"], previous_workspace: [] });
    const fixtures: unknown[] = [
      undefined, null, "keys", [], {}, { prefix: "ctrl+a" },
      { prefix: ["ctrl+a", "ctrl+b"], extra_prefixes: ["ctrl+space", "prefix+x"] },
      { new_tab: "prefix+t", split_vertical: ["prefix+v", "prefix+|"], help: "prefix+h", previous_workspace: "prefix+[" },
      { new_tab: ["ctrl+t", "prefix+c"], zoom: "alt+z" }, { focus_pane_down: "j", new_tab: "c" },
      { new_tab: "prefix+pagedown", zoom: "prefix+", settings: "" },
      { prefix: "  Control+A  ", new_tab: "Prefix+C", rename_tab: "prefix+SHIFT+t", split_vertical: "prefix+V" },
      { frobnicate: "prefix+f", new_tab: "prefix+t" }, { new_tab: "prefix+t", rename_tab: "prefix+t", goto: "prefix+c" },
      { new_tab: 5, zoom: "prefix+f" }, { indexed: { tabs: "prefix+alt" } },
      { new_tab: "prefix+alt+3", switch_tab: "prefix+alt+1..9", zoom: "prefix+1..9" }, { prefix: "ctrl+a", new_tab: "prefix+ctrl+a" },
      { fullscreen: "prefix+f" }, { command: [{ key: "prefix+c", command: "ls" }, { key: "prefix+z", command: "" }] },
      { prefix: "x" }, { switch_tab: ["prefix+5", "prefix+t", "ctrl+1..9"] },
    ];
    expect(action(resolveAllHerdrKeys({ new_tab: "prefix+alt+3", switch_tab: "prefix+alt+1..9" }), "switch_tab").bindings[0]?.chords.map((i) => i.index)).toEqual([1, 2, 4, 5, 6, 7, 8, 9]);
    for (const keys of fixtures) {
      const existing = resolveHerdrKeys(keys), all = resolveAllHerdrKeys(keys);
      expect(all.prefixes.map((p) => p.text)).toEqual(existing.prefixes);
      for (const name of HERDR_PREFIX_ACTIONS) {
        expect({ name, keys, chords: held(all, name) }).toEqual({ name, keys, chords: existing.bindings[name].flatMap((t) => bindingChords(parseHerdrBinding(t)!, name)) });
      }
    }
  });

  test("two actions on one chord: the first in herdr's order keeps it, a user's loss is reported, a default's is not", () => {
    const keys = resolveAllHerdrKeys({ new_tab: "prefix+t", rename_tab: "prefix+t", goto: "prefix+c" });
    expect([held(keys, "new_tab"), action(keys, "rename_tab").bindings, refusal(keys, "rename_tab"), held(keys, "goto"), refusal(keys, "goto"), keys.refusals.length])
      .toEqual([single("t"), [], refused("rename_tab", "prefix+t", "taken", "new_tab"), single("c"), [], 1]);
    const direct = resolveAllHerdrKeys({ new_tab: "ctrl+t", next_tab: "ctrl+t" });
    expect([direct.direct.map((e) => e.action), refusal(direct, "next_tab")]).toEqual([["new_tab"], refused("next_tab", "ctrl+t", "taken", "new_tab")]);
    expect(refusal(resolveAllHerdrKeys({ zoom: "ctrl+b" }), "zoom")).toEqual(refused("zoom", "ctrl+b", "prefix"));
    const command = resolveAllHerdrKeys({ command: [{ key: "prefix+c", command: "ls" }] });
    expect([action(command, "new_tab").bindings, command.refusals]).toEqual([[], []]);
  });

  test("an unknown action name is reported and changes nothing else", () => {
    const keys = resolveAllHerdrKeys({ frobnicate: "prefix+f", new_tab: "prefix+t" });
    expect([keys.configRead, refusal(keys, "frobnicate"), held(keys, "new_tab")]).toEqual([true, refused("frobnicate", "prefix+f", "unknown_action"), single("t")]);
    expect(keys.actions.map((e): string => e.action)).not.toContain("frobnicate");
    expect(resolveAllHerdrKeys({ prefix: "ctrl+a", extra_prefixes: [], indexed: {}, command: [], fullscreen: "prefix+f" }).refusals).toEqual([]);
  });

  test("an unparsable chord is reported; a value of the wrong type makes herdr read no config", () => {
    const keys = resolveAllHerdrKeys({ new_tab: "prefix+pagedown", zoom: "prefix+", settings: "" });
    expect([refusal(keys, "new_tab"), refusal(keys, "zoom"), refusal(keys, "settings"), ["new_tab", "zoom", "settings"].map((n) => action(keys, n).bindings)])
      .toEqual([refused("new_tab", "prefix+pagedown", "unparsable"), refused("zoom", "prefix+", "unparsable"), [], [[], [], []]]);
    const wrong = resolveAllHerdrKeys({ new_tab: 5, zoom: "prefix+f" });
    expect([wrong.configRead, held(wrong, "zoom"), wrong.refusals]).toEqual([false, single("z"), []]);
  });

  test("a range belongs to an indexed action, and an indexed action takes digits only", () => {
    const keys = resolveAllHerdrKeys({ switch_tab: ["prefix+5", "prefix+t", "ctrl+1..9"], zoom: "prefix+1..9" });
    expect([
      held(keys, "switch_tab"),
      held(keys, "switch_tab", false).map((i) => [i.chord.ctrl, i.chord.key, i.index]),
      keys.direct.filter((e) => e.action === "switch_tab").length,
      refusal(keys, "switch_tab"), refusal(keys, "zoom"),
    ]).toEqual([
      [{ chord: chord("5"), index: 5 }], [1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => [true, String(i), i]), 9,
      refused("switch_tab", "prefix+t", "index"), refused("zoom", "prefix+1..9", "index"),
    ]);
  });

  test("herdr's six navigate defaults written out are read whole, with no refusal", () => {
    const keys = resolveAllHerdrKeys({ navigate_workspace_up: "up", navigate_workspace_down: "down", navigate_pane_left: "h", navigate_pane_down: "j", navigate_pane_up: "k", navigate_pane_right: "l" });
    expect([keys.navigate, keys.refusals]).toEqual([herdrNavigateDefaults, []]);
  });

  test("with no navigate key in the config the six hold herdr's defaults", () => {
    expect([resolveAllHerdrKeys(undefined).navigate, resolveAllHerdrKeys({ new_tab: "prefix+t" }).navigate]).toEqual([herdrNavigateDefaults, herdrNavigateDefaults]);
    const keys = resolveAllHerdrKeys({ navigate_pane_down: "J", navigate_workspace_up: ["K", "ctrl+p"] });
    expect([keys.navigate.filter((e) => e.name === "navigate_workspace_up" || e.name === "navigate_pane_down"), keys.refusals]).toEqual([[
      { name: "navigate_workspace_up", default: "up", text: "K", chord: chord("k", { shift: true }) },
      { name: "navigate_workspace_up", default: "up", text: "ctrl+p", chord: chord("p", { ctrl: true }) },
      { name: "navigate_pane_down", default: "j", text: "J", chord: chord("j", { shift: true }) },
    ], []]);
    const shared = resolveAllHerdrKeys({ navigate_pane_left: "ctrl+t", new_tab: "ctrl+t" });
    expect([shared.direct.map((e) => e.action), shared.navigate.find((e) => e.name === "navigate_pane_left")?.chord, shared.refusals])
      .toEqual([["new_tab"], chord("t", { ctrl: true }), []]);
  });

  test("plain esc, enter, tab and 1..9 are reserved on a navigate key; arrows, 0 and modified keys are kept", () => {
    const keys = resolveAllHerdrKeys({ navigate_pane_left: ["esc", "enter", "tab", "5", "prefix+h", "1..9", "pagedown"], navigate_workspace_up: ["up", "left", "0", "ctrl+5", "ctrl+up", "shift+tab"] });
    expect([
      refusal(keys, "navigate_pane_left").map(({ binding, code }) => [binding, code]),
      refusal(keys, "navigate_workspace_up"),
      keys.navigate.filter((e) => e.name === "navigate_workspace_up").map((e) => e.chord),
    ]).toEqual([
      [["esc", "reserved"], ["enter", "reserved"], ["tab", "reserved"], ["5", "reserved"], ["prefix+h", "unparsable"], ["1..9", "unparsable"], ["pagedown", "unparsable"]],
      [],
      [chord("ArrowUp"), chord("ArrowLeft"), chord("0"), chord("5", { ctrl: true }), chord("ArrowUp", { ctrl: true }), chord("Tab", { shift: true })],
    ]);
  });

  test("a navigate name herdr does not have is unknown; every name herdr's own config documents is known", () => {
    const keys = resolveAllHerdrKeys({ navigate_pane_dwon: "x", navigate_: "y", frobnicate: "z", remote_image_paste: "ctrl+v" });
    expect([keys.refusals.map(({ action: n, binding, code }) => [n, binding, code]), keys.navigate])
      .toEqual([[["navigate_pane_dwon", "x", "unknown_action"], ["navigate_", "y", "unknown_action"], ["frobnicate", "z", "unknown_action"]], herdrNavigateDefaults]);
  });

  test("a navigate key the user writes replaces its default even when refused, as an action's binding does", () => {
    const keys = resolveAllHerdrKeys({ navigate_pane_left: "esc", zoom: "j" });
    expect([keys.refusals.map((e) => [e.action, e.code]), action(keys, "zoom").bindings, keys.navigate.find((e) => e.name === "navigate_pane_left")])
      .toEqual([[["zoom", "printable"], ["navigate_pane_left", "reserved"]], [], { name: "navigate_pane_left", default: "h", text: "", chord: null }]);
  });

  test("a navigate key on a prefix, on another navigate key's key, or of the wrong type is refused and the rest resolves", () => {
    const keys = resolveAllHerdrKeys({ navigate_pane_left: ["ctrl+b", ""], navigate_pane_right: "x", navigate_pane_up: "x", navigate_pane_down: 5, new_tab: "prefix+t" });
    expect([
      keys.configRead, refusal(keys, "navigate_pane_left"), refusal(keys, "navigate_pane_right"),
      refusal(keys, "navigate_pane_down").map((e) => e.code),
      keys.navigate.map((e) => [e.name, e.text]), held(keys, "new_tab"),
    ]).toEqual([
      true, refused("navigate_pane_left", "ctrl+b", "prefix"), refused("navigate_pane_right", "x", "taken", "navigate_pane_up"), ["unparsable"],
      [["navigate_workspace_up", "up"], ["navigate_workspace_down", "down"], ["navigate_pane_left", ""], ["navigate_pane_down", ""], ["navigate_pane_up", "x"], ["navigate_pane_right", ""]],
      single("t"),
    ]);
  });

  test("a prefix list with a hole is read without it, as the existing resolver always did", () => {
    expect([resolveHerdrKeys({ prefix: [, "ctrl+a"] }).prefixes, resolveHerdrKeys({ prefix: "ctrl+a", extra_prefixes: ["ctrl+space", , "ctrl+q"] }).prefixes])
      .toEqual([["ctrl+a"], ["ctrl+a", "ctrl+space", "ctrl+q"]]);
    const keys = resolveAllHerdrKeys({ prefix: [, "ctrl+a"], navigate_pane_down: [, "J"] });
    expect([keys.prefixes.map((p) => p.text), keys.navigate.find((e) => e.name === "navigate_pane_down")?.text, keys.refusals]).toEqual([["ctrl+a"], "J", []]);
  });

  test("modifier and key names in any case herdr reads, the prefix word in lowercase only", () => {
    const keys = resolveAllHerdrKeys({ prefix: "  Control+A  ", rename_tab: "prefix+SHIFT+t", split_vertical: "prefix+V", toggle_sidebar: "prefix+TAB", zoom: "ALT+F5", next_tab: "Prefix+n" });
    expect([
      keys.prefixes, held(keys, "rename_tab"), held(keys, "split_vertical"), held(keys, "toggle_sidebar"), held(keys, "zoom", false), refusal(keys, "next_tab"),
    ]).toEqual([
      [{ text: "Control+A", chord: chord("a", { ctrl: true, shift: true }) }],
      single("t", { shift: true }), single("v", { shift: true }), single("Tab"), single("F5", { alt: true }), refused("next_tab", "Prefix+n", "unparsable"),
    ]);
  });
});
