import { describe, expect, it } from "bun:test";
import { chooseKeyBarLayout, CLEAR_LINE_KEY, DEFAULT_KEY_BAR_ITEMS, KEY_BAR_FULL_ITEMS, KEY_BAR_ITEMS_MAX, KEY_BAR_KEYS, KEY_BAR_LABEL_MAX, KEY_BAR_LEAN_ITEMS, KEY_BAR_STEPS_MAX, KEY_BAR_TEXT_MAX, keyBarFloats, keyBarInputSequence, keyBarItemId, keyBarItemLabel, keyBarLayoutOf, keyBarStepItems, migrateKeyBarItems, sanitizeKeyBarItems, withControls, withHistoryKey, type KeyBarItem } from "./keyBar.ts";
import { KEY_BAR_EXTRAS, NO_STICKY_MODIFIERS } from "./keys.ts";

const caps = (items: readonly KeyBarItem[]) => items.map(keyBarItemLabel);
const ctrl = { ctrl: true, alt: false, shift: false };
const none = { ctrl: false, alt: false, shift: false };

describe("key bar migration & defaults", () => {
  it("preserves legacy migration order, selected extras, and Lean/Basic default layouts", () => {
    expect(caps(migrateKeyBarItems(["alt"]))).toEqual(["Esc", "Tab", "Ctrl", "Alt", "Shift", "Enter", "↑", "↓", "←", "→", "^C"]);
    expect(caps(migrateKeyBarItems(["slash", "home-end", "shift-tab", "ctrl-z"]))).toEqual(["Esc", "Tab", "⇧Tab", "Ctrl", "Shift", "Enter", "↑", "↓", "←", "→", "Home", "End", "^C", "^Z", "/"]);
    const all = migrateKeyBarItems(KEY_BAR_EXTRAS);
    expect(caps(all)).toEqual(["Esc", "Tab", "⇧Tab", "Ctrl", "Alt", "Shift", "Enter", "↑", "↓", "←", "→", "Home", "End", "PgUp", "PgDn", "^C", "^D", "^Z", "|", "~", "/"]);
    expect(all.filter((i) => i.type === "key" && ["Home", "End", "PageUp", "PageDown"].includes(i.key))).toHaveLength(4);

    expect([DEFAULT_KEY_BAR_ITEMS, sanitizeKeyBarItems(undefined)]).toEqual([KEY_BAR_LEAN_ITEMS, KEY_BAR_LEAN_ITEMS]);
    expect(caps(KEY_BAR_FULL_ITEMS)).toEqual(["Paste", "Attach", "Esc", "Tab", "^C", "Ctrl", "Alt", "Shift", "Enter", "↑", "↓", "←", "→", "↺"]);
    expect(caps(KEY_BAR_LEAN_ITEMS)).toEqual(["Ctrl", "Esc", "Tab", "✥", "⚡", "↺", "Paste", "Attach"]);
  });
});

describe("saved key bars & sanitization", () => {
  it("preserves valid items, empty bars, rejects invalid descriptors, deduplicates, and bounds/clones", () => {
    const items: KeyBarItem[] = [
      { type: "key", key: "z", modifiers: { ctrl: true, alt: false, shift: true } },
      { type: "key", key: "ArrowLeft" },
      { type: "modifier", modifier: "alt" },
      { type: "key", key: "😀", modifiers: NO_STICKY_MODIFIERS },
    ];
    expect([
      sanitizeKeyBarItems(items), sanitizeKeyBarItems([]), sanitizeKeyBarItems(undefined),
      sanitizeKeyBarItems(null, items), sanitizeKeyBarItems(JSON.parse(JSON.stringify(items))),
    ]).toEqual([items, [], DEFAULT_KEY_BAR_ITEMS, items, items]);

    const invalidKeys = ["", "paste me", "rm -rf /", "F0", "F13", "Dead", "Unidentified", "\x00", "\r", "\x1b[A", "\x7f", "\x85", "\ud800", "\u00a0", "한글"];
    const badRaw: unknown[] = [
      ...invalidKeys.map((key) => ({ type: "key", key })),
      null, [], "Escape", { type: "modifier", modifier: "meta" }, { type: "key", key: "a", modifiers: null }, { type: "key", key: "a", modifiers: [] },
      { type: "key", key: "한" }, { type: "key", key: "+" },
    ];
    expect(sanitizeKeyBarItems(badRaw)).toEqual([{ type: "key", key: "한" }, { type: "key", key: "+" }]);

    const duped = sanitizeKeyBarItems([
      { type: "modifier", modifier: "ctrl", ignored: true }, { type: "modifier", modifier: "ctrl" },
      { type: "key", key: "a" }, { type: "key", key: "a", modifiers: undefined },
      { type: "key", key: "a", modifiers: { ctrl: "true", alt: 1, shift: false } },
      { type: "key", key: "a", modifiers: {} },
      { type: "key", key: "a", modifiers: { ctrl: true, alt: false, shift: true } },
    ]);
    expect(duped).toEqual([
      { type: "modifier", modifier: "ctrl" }, { type: "key", key: "a" },
      { type: "key", key: "a", modifiers: NO_STICKY_MODIFIERS },
      { type: "key", key: "a", modifiers: { ctrl: true, alt: false, shift: true } },
    ]);
    expect([new Set(duped.map(keyBarItemId)).size, caps(duped)]).toEqual([duped.length, ["Ctrl", "a", "a", "Ctrl+Shift+a"]]);

    const many: KeyBarItem[] = Array.from({ length: 100 }, (_, i) => ({ type: "key", key: String.fromCodePoint(0x400 + i), modifiers: { ...ctrl } }));
    const bounded = sanitizeKeyBarItems(many);
    expect(bounded).toHaveLength(KEY_BAR_ITEMS_MAX);
    if (bounded[0]?.type === "key") bounded[0].modifiers!.ctrl = false;
    expect((many[0] as { modifiers: { ctrl: boolean } }).modifiers.ctrl).toBe(true);
  });

  it("encodes keyBarInputSequence for catalog, arrows, editing, printables, and function keys", () => {
    for (const key of KEY_BAR_KEYS) expect(keyBarInputSequence(key, false)).not.toBeNull();
    for (const [k, app, want] of [
      ["ArrowLeft", false, "\x1b[D"], ["ArrowLeft", true, "\x1bOD"], ["Home", true, "\x1bOH"],
      ["Backspace", false, "\x7f"], ["Delete", false, "\x1b[3~"], ["Insert", false, "\x1b[2~"], ["ctrl-c", false, "\x03"],
      ["F1", false, "\x1bOP"], ["F4", false, "\x1bOS"], ["F5", false, "\x1b[15~"], ["F12", false, "\x1b[24~"],
    ] as const) expect(keyBarInputSequence(k, app)).toBe(want);
    for (const key of [" ", "+", "я", "😀"]) expect(keyBarInputSequence(key, false)).toBe(key);
  });
});

describe("panels, controls, sequences & user keys", () => {
  it("sanitizes panels, controls, sequences, text keys, and labels", () => {
    expect(sanitizeKeyBarItems([{ type: "panel", panel: "arrows" }, { type: "panel", panel: "replies" }, { type: "panel", panel: "arrows" }, { type: "panel", panel: "macros" }, { type: "panel" }, { type: "panel", panel: "history" }]))
      .toEqual([{ type: "panel", panel: "arrows" }, { type: "panel", panel: "replies" }, { type: "panel", panel: "history" }]);
    expect(keyBarItemId({ type: "panel", panel: "arrows" })).not.toBe(keyBarItemId({ type: "panel", panel: "replies" }));

    expect(sanitizeKeyBarItems([{ type: "control", control: "paste" }, { type: "control", control: "direct" }, { type: "control", control: "paste" }, { type: "control", control: "mic" }, { type: "control" }, { type: "control", control: "attach" }]))
      .toEqual([{ type: "control", control: "paste" }, { type: "control", control: "direct" }, { type: "control", control: "attach" }]);

    const seq: KeyBarItem = { type: "steps", steps: [{ key: "b", modifiers: ctrl }, { key: "t", modifiers: none }] };
    expect([sanitizeKeyBarItems(JSON.parse(JSON.stringify([seq]))), keyBarItemLabel(seq), keyBarStepItems(seq.steps), CLEAR_LINE_KEY])
      .toEqual([[seq], "Ctrl+b, t", [{ type: "key", key: "b", modifiers: ctrl }, { type: "key", key: "t", modifiers: none }], { type: "key", key: "u", modifiers: ctrl }]);
    expect(keyBarItemId(seq)).not.toBe(keyBarItemId({ type: "key", key: "b", modifiers: ctrl }));

    const step = { key: "a", modifiers: none };
    expect(sanitizeKeyBarItems([
      { type: "steps", steps: [step] },
      { type: "steps", steps: Array.from({ length: KEY_BAR_STEPS_MAX + 1 }, () => step) },
      { type: "steps", steps: [step, { key: "\x1b[A" }] },
      { type: "steps", steps: "ab" },
      { type: "steps", steps: [step, { key: "b" }] },
    ])).toEqual([{ type: "steps", steps: [step, { key: "b", modifiers: none }] }]);

    const texts: KeyBarItem[] = [{ type: "text", text: "git status", enter: true, label: "gs" }, { type: "text", text: "cd ~/", enter: false }];
    expect([sanitizeKeyBarItems(JSON.parse(JSON.stringify(texts))), caps(texts), sanitizeKeyBarItems([...texts, { type: "text", text: "git status", enter: true, label: "other" }])])
      .toEqual([texts, ["gs", "cd ~/"], texts]);
    expect(keyBarItemId(texts[1]!)).not.toBe(keyBarItemId({ type: "text", text: "cd ~/", enter: true }));

    expect(sanitizeKeyBarItems([
      { type: "text", text: "ls\r", enter: false }, { type: "text", text: "\x1b[31m", enter: false }, { type: "text", text: "   ", enter: true },
      { type: "text", text: "x".repeat(KEY_BAR_TEXT_MAX + 1), enter: false }, { type: "text", text: 42 },
      { type: "text", text: "x".repeat(KEY_BAR_TEXT_MAX), enter: "yes" },
    ])).toEqual([{ type: "text", text: "x".repeat(KEY_BAR_TEXT_MAX), enter: false }]);

    const labeled = sanitizeKeyBarItems([
      { type: "key", key: "c", modifiers: ctrl, label: "  Stop\x1b " },
      { type: "steps", steps: [{ key: "b", modifiers: none }, { key: "t", modifiers: none }], label: "새 탭 열기 아주 길게 쓴 이름입니다" },
      { type: "key", key: "F5", label: "   " },
    ]);
    expect([caps(labeled), labeled[2]]).toEqual([["Stop", "새 탭 열기 아주 길게 쓴 이름입니".slice(0, KEY_BAR_LABEL_MAX), "F5"], { type: "key", key: "F5" }]);

    expect(sanitizeKeyBarItems(Array.from({ length: KEY_BAR_ITEMS_MAX + 10 }, (_, i) => ({ type: "text", text: `echo ${i}`, enter: true })))).toHaveLength(KEY_BAR_ITEMS_MAX);
    expect(KEY_BAR_ITEMS_MAX).toBeGreaterThanOrEqual(64);
  });
});

describe("key bar layouts", () => {
  const custom: KeyBarItem[] = [{ type: "key", key: "Escape" }, { type: "key", key: "F5" }];
  const withoutControls = (items: readonly KeyBarItem[]) => items.filter((i) => i.type !== "control");
  const controls: KeyBarItem[] = [{ type: "control", control: "direct" }, { type: "control", control: "paste" }, { type: "control", control: "attach" }];

  it("identifies layouts, float rules, migrations (history & controls), and layout switching", () => {
    expect([
      keyBarLayoutOf(KEY_BAR_FULL_ITEMS), keyBarLayoutOf(sanitizeKeyBarItems(undefined)), keyBarLayoutOf(KEY_BAR_LEAN_ITEMS),
      keyBarLayoutOf(KEY_BAR_LEAN_ITEMS.slice(1)), keyBarLayoutOf([...KEY_BAR_LEAN_ITEMS].reverse()), keyBarLayoutOf([]),
      keyBarFloats(KEY_BAR_LEAN_ITEMS, "full"), keyBarFloats(KEY_BAR_FULL_ITEMS, "lean"), keyBarFloats(custom, "lean"), keyBarFloats(custom, "full"),
    ]).toEqual(["full", "lean", "lean", "custom", "custom", "custom", true, false, true, false]);

    const leanBefore = withoutControls(KEY_BAR_LEAN_ITEMS).filter((i) => !(i.type === "panel" && i.panel === "history"));
    const fullBefore = withoutControls(KEY_BAR_FULL_ITEMS).filter((i) => i.type !== "panel");
    const fullMax: KeyBarItem[] = Array.from({ length: KEY_BAR_ITEMS_MAX }, (_, i) => ({ type: "text", text: `line ${i}`, enter: false }));
    const named = fullBefore.map((i) => i.type === "key" && i.key === "Escape" ? { ...i, label: "Cancel" } : i);
    expect([
      withControls(withHistoryKey(leanBefore)), withControls(withHistoryKey(fullBefore)), withHistoryKey(custom), withHistoryKey(KEY_BAR_LEAN_ITEMS),
      withControls(withoutControls(KEY_BAR_LEAN_ITEMS)), withControls(withoutControls(KEY_BAR_FULL_ITEMS)),
      withControls(custom), withControls([]), withControls(KEY_BAR_LEAN_ITEMS), withControls([...custom, ...controls]),
      withControls(fullMax), withControls(fullMax.slice(2)), withControls(withHistoryKey(named)),
    ]).toEqual([
      KEY_BAR_LEAN_ITEMS, KEY_BAR_FULL_ITEMS, custom, KEY_BAR_LEAN_ITEMS,
      KEY_BAR_LEAN_ITEMS, KEY_BAR_FULL_ITEMS,
      [...controls, ...custom], controls, KEY_BAR_LEAN_ITEMS, [...custom, ...controls],
      fullMax, [...controls.slice(0, 2), ...fullMax.slice(2)], [...controls.slice(1), ...named, { type: "panel", panel: "history" }],
    ]);

    const lean = chooseKeyBarLayout("lean", custom, null);
    const full = chooseKeyBarLayout("full", lean.keyBarItems, lean.keyBarCustomItems);
    expect([lean, full, chooseKeyBarLayout("custom", full.keyBarItems, full.keyBarCustomItems), chooseKeyBarLayout("custom", DEFAULT_KEY_BAR_ITEMS, null)])
      .toEqual([
        { keyBarItems: KEY_BAR_LEAN_ITEMS, keyBarCustomItems: custom },
        { keyBarItems: KEY_BAR_FULL_ITEMS, keyBarCustomItems: custom },
        { keyBarItems: custom, keyBarCustomItems: custom },
        { keyBarItems: DEFAULT_KEY_BAR_ITEMS, keyBarCustomItems: null },
      ]);
  });
});
