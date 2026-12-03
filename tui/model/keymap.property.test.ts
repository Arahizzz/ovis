import { describe, expect, it } from "bun:test";
import { type HerdrChord, parseHerdrBinding, resolveAllHerdrKeys } from "../../shared/herdr-keys.ts";
import { decodeControl, decodeCsi, decodeSs3, type InputEvent, type Mods, typedKey } from "../input/decode.ts";
import { Framer } from "../input/framer.ts";
import type { Effect } from "./effects.ts";
import type { World } from "./focus.ts";
import { cleanConfigText, helpRows, modeBar } from "./hints.ts";
import { buildKeymap, charChords, chordId, type KeyAction, type Keymap, keyChords, type Mode } from "./keymap.ts";
import { initialState, type ModelState, reduce } from "./reduce.ts";

const SEED = Number(process.env["MODEL_SEED"] ?? "1");
const CONFIGS = Number(process.env["OVIS_TUI_MODEL_SEQUENCES"] ?? "300");
const AT = 1_000;

const random = (seed: number) => {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = Math.imul(a ^ (a >>> 15), a | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
};

const DELIVERED = new Set<string>();
const keep = (ev: ReturnType<typeof decodeSs3>) => { if (ev?.type === "key") DELIVERED.add(ev.key); };
for (const b of [...Array.from({ length: 0x20 }, (_, i) => i), 0x7f]) if (b !== 0x1b) keep(decodeControl(b, false));
for (let n = 1; n <= 40; n++) keep(decodeCsi(String(n), "~", false, false));
for (const n of [9, 13, 27, 127, ...Array.from({ length: 120 }, (_, i) => 57344 + i)]) keep(decodeCsi(String(n), "u", false, true));
for (const f of "ABCDEFGHPQRSZ") keep(decodeCsi("", f, false, false));
for (let c = 0x40; c < 0x7f; c++) keep(decodeSs3(String.fromCharCode(c)));
const NAME_OF: Readonly<Record<string, string>> = {
  Enter: "ENTER", Tab: "TAB", Escape: "ESCAPE", Backspace: "BACKSPACE", ArrowLeft: "ARROW_LEFT", ArrowRight: "ARROW_RIGHT", ArrowUp: "ARROW_UP", ArrowDown: "ARROW_DOWN",
};

function eventsFor(chord: HerdrChord): InputEvent[] {
  if (chord.hyper) return [];
  const mods: Mods = { ...(chord.ctrl ? { ctrl: true } : {}), ...(chord.alt ? { alt: true } : {}), ...(chord.shift ? { shift: true } : {}), ...(chord.meta ? { super: true } : {}) };
  if ([...chord.key].length === 1) {
    const typed: InputEvent = { ...typedKey(chord.key, mods), at: AT };
    return typed.type === "key" && typed.text !== undefined && !chord.alt ? [typed, { type: "text", text: typed.text, at: AT }] : [typed];
  }
  const name = NAME_OF[chord.key] ?? chord.key;
  return DELIVERED.has(name) ? [{ type: "key", key: name, mods, action: "press", at: AT }] : [];
}

const matched = (e: InputEvent): HerdrChord[] => e.type === "key" ? (e.action === "press" ? keyChords(e) : []) : e.type === "text" && [...e.text].length === 1 ? charChords(e.text, false) : [];
const bytesOf = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const matchIds = (c: HerdrChord) => eventsFor(c).flatMap((e) => matched(e).map(chordId));

const BYTES = new Map<string, string>();
for (const read of [
  ...Array.from({ length: 0x80 }, (_, b) => String.fromCharCode(b)),
  ...Array.from({ length: 0x80 }, (_, b) => `\x1b${String.fromCharCode(b)}`),
  ...[9, 13, 27, 127, ...Array.from({ length: 0x5f }, (_, i) => 0x20 + i), ...Array.from({ length: 120 }, (_, i) => 57344 + i)].flatMap((c) => Array.from({ length: 16 }, (_, m) => `\x1b[${c};${m + 1}u`)),
  ...[..."ABCDEFHPQRS"].flatMap((f) => Array.from({ length: 16 }, (_, m) => `\x1b[1;${m + 1}${f}`)),
  ...Array.from({ length: 40 }, (_, n) => Array.from({ length: 16 }, (_, m) => `\x1b[${n + 1};${m + 1}~`)).flat(),
]) {
  const f = new Framer();
  const ev = [...f.feed(bytesOf(read), 0), ...f.tick(10_000)];
  if (ev.length !== 1) continue;
  for (const chord of matched(ev[0]!)) if (!BYTES.has(chordId(chord))) BYTES.set(chordId(chord), read);
}

const INDEXED = new Set(["switch_tab", "switch_workspace", "focus_agent", "navigate_index", "copy_label"]);
const chordsOf = (text: string, action: string) => {
  const b = parseHerdrBinding(text);
  if (b === null) return [];
  const cs = b.range ? Array.from({ length: 9 }, (_, i) => ({ ...b.chord, key: String(i + 1) })) : [b.chord];
  return cs.map((chord) => ({ chord, prefixed: b.prefixed, index: INDEXED.has(action) && /^[1-9]$/.test(chord.key) ? Number(chord.key) : null }));
};
const fires = (state: ModelState, action: KeyAction, chord: HerdrChord, index: number | null) => {
  const ref = reduce(state, { type: "action", action, index: index ?? undefined, at: AT });
  return eventsFor(chord).some((ev) => { const step = reduce(state, ev); return Bun.deepEquals(step.state, ref.state) && Bun.deepEquals(step.effects, ref.effects); });
};

const MODIFIERS = ["ctrl", "alt", "shift", "cmd", "super", "hyper", "meta", "control", "option"];
const KEYS = [..."abcghjklnqvxz", "A", "N", ..."0159", ..."-=[];',./`\\", ..."!?$%^&*()_+{}:<>~\"|@#",
  "space", "enter", "tab", "esc", "escape", "left", "right", "up", "down", "backspace", "minus", "comma", "plus",
  "f1", "f5", "f12", "f13", "f20", "f25", "f26", "f30", "\u314a", "\u00e9", "\u{1f600}", "\u{d55c}"];
const SPECIAL = ["ctrl+alt+g", "esc", "ctrl+[", "left", "right", "shift+tab", "prefix+esc", "prefix+ctrl+[", "", " ", "prefix+1..9", "prefix+shift+1..9", "ctrl+b", "prefix+ctrl+b", "prefix+hyper+v", "prefix+\u314a", "nonsense+x", "prefix+shift+/"];
const ACTIONS = resolveAllHerdrKeys(undefined).actions.map((a) => a.action);
const NAVIGATE = ["navigate_workspace_up", "navigate_workspace_down", "navigate_pane_left", "navigate_pane_down", "navigate_pane_up", "navigate_pane_right"];

function config(rnd: () => number): Record<string, unknown> {
  const pick = <T>(list: readonly T[]): T => list[Math.floor(rnd() * list.length)]!;
  const binding = (prefixed: number) => rnd() < 0.12 ? pick(SPECIAL) : [...(rnd() < prefixed ? ["prefix"] : []), ...MODIFIERS.filter(() => rnd() < 0.15), rnd() < 0.05 ? "1..9" : pick(KEYS)].join("+");
  const value = (prefixed: number) => rnd() < 0.7 ? binding(prefixed) : [binding(prefixed), binding(prefixed)];
  const keys: Record<string, unknown> = {};
  for (const action of ACTIONS) if (rnd() < 0.3) keys[action] = value(0.65);
  for (const name of NAVIGATE) if (rnd() < 0.3) keys[name] = value(0.05);
  if (rnd() < 0.05) keys[pick(["navigate_pane_left", "navigate_pane_right", "navigate_pane_up"])] = pick(["left", "right"]);
  if (rnd() < 0.3) keys["prefix"] = binding(0);
  if (rnd() < 0.1) keys["extra_prefixes"] = [binding(0)];
  if (rnd() < 0.1) keys["command"] = [{ key: binding(0.5), command: "x" }];
  if (rnd() < 0.05) keys["bogus_action"] = binding(0.5);
  if (rnd() < 0.06) for (const k of ["prefix+q", "prefix+ctrl+q", "prefix+alt+q"]) if (rnd() < 0.8) keys[pick(ACTIONS)] = k;
  if (rnd() < 0.06) {
    keys["prefix"] = pick(["hyper+b", "f30", "ctrl+!"]);
    for (const k of ["ctrl+b", "ctrl+a", "ctrl+]", "ctrl+\\", "prefix+ctrl+b"]) if (rnd() < 0.8) keys[pick(ACTIONS)] = k;
    if (rnd() < 0.5) keys["command"] = [{ key: pick(["ctrl+b", "prefix+ctrl+b", "ctrl+a"]), command: "x" }];
  }
  if (rnd() < 0.03) { keys["prefix"] = "q"; keys["extra_prefixes"] = ["ctrl+q", "alt+q"]; }
  return keys;
}

const p = (id: string) => ({ id, name: "" });
const WORLD: World = {
  workspaces: [
    { id: "w1", name: "one", tabs: [{ id: "t1", name: "a", panes: [p("p1"), p("p2")] }, { id: "t2", name: "b", panes: [p("p3"), p("p4")] }] },
    { id: "w2", name: "two", tabs: [{ id: "t3", name: "c", panes: [p("p5"), p("p6")] }, { id: "t4", name: "d", panes: [p("p7")] }] },
  ],
};

class PropertyError extends Error {}
function check(condition: boolean, what: string): asserts condition { if (!condition) throw new PropertyError(what); }

function states(keymap: Keymap, keys: unknown): Record<"idle" | "armed" | Exclude<Mode, "terminal"> | "locked", ModelState | null> {
  const w = reduce(initialState(keys), { type: "world", world: WORLD, at: 0 }).state;
  const idle = reduce(w, { type: "select", target: { kind: "pane", id: "p2" }, at: 0 }).state;
  const armed = keymap.prefixes.flatMap(({ chord }) => eventsFor(chord)).map((e) => reduce(idle, e).state).find((s) => s.armed) ?? null;
  const mode = (action: KeyAction) => reduce(idle, { type: "action", action, at: AT }).state;
  const locked = mode("lock");
  return { idle, armed, navigate: mode("workspace_picker"), resize: mode("resize_mode"), copy: mode("copy_mode"), locked: locked.locked ? locked : null };
}

function checkConfig(keys: Record<string, unknown>): void {
  const keymap = buildKeymap(keys);
  const resolved = resolveAllHerdrKeys(keys);
  const at = states(keymap, keys);
  const notes = keymap.notes as readonly { code: string; action?: string; binding?: string; holder?: string; fallback?: string }[];
  const notesFor = (action: string, binding: string) => notes.filter((n) => n.action === action && n.binding === binding);
  const rows = helpRows(keymap);

  // (a) every shown key fires in its state
  const shown = new Set<string>();
  for (const row of rows) {
    for (const text of row.keys) {
      for (const { chord, index, prefixed } of chordsOf(text, row.action)) {
        const level = row.mode === "terminal" ? (row.action === "lock" ? "direct" : prefixed ? "after" : "direct") : row.mode;
        for (const id of matchIds(chord)) shown.add(`${level}|${row.action}|${id}`);
        let state = level === "after" ? at.armed : level === "direct" ? at.idle : at[row.mode as Exclude<Mode, "terminal">];
        if (state !== null && row.action === "copy_label") state = reduce(state, { type: "action", action: "copy_hints", at: AT }).state;
        check(state !== null, `${row.action} "${text}" is shown in a state the screen cannot reach`);
        check(fires(state, row.action, chord, index), `${row.mode} ${row.action} "${text}" is shown but no input event fires it`);
      }
    }
  }
  if (at.locked !== null) for (const text of rows.find((r) => r.action === "lock")!.keys) {
    for (const { chord } of chordsOf(text, "lock")) check(fires(at.locked, "lock", chord, null), `the unlock chord "${text}" does not unlock`);
  }
  for (const { text, chord } of keymap.prefixes) check(eventsFor(chord).some((e) => reduce(at.idle!, e).state.armed), `the prefix "${text}" is shown but no input event arms it`);

  // (e) some key sequence quits, or one unreachable note says so and no fallback took a binding
  const detachIn = (lookup: Readonly<Record<string, { action: KeyAction }>>) => Object.entries(lookup).find(([, b]) => b.action === "detach")?.[0];
  const [direct, after, prefixId] = [detachIn(keymap.direct), detachIn(keymap.afterPrefix), Object.keys(keymap.prefixIds)[0]];
  const route = direct !== undefined ? [direct] : after !== undefined && prefixId !== undefined ? [prefixId, after] : null;
  const unreachable = notes.filter((n) => n.code === "prefix_unreachable" || n.code === "detach_unreachable");
  const takenByFallback = notes.filter((n) => n.code === "taken" && (n.holder === "detach" || n.holder === "prefix"));
  check(unreachable.length <= 1, "more than one note that a fallback is used up");
  if (route === null) {
    check(unreachable.length === 1, "no key sequence quits, and no note says so");
    check(takenByFallback.length === 0, `no key quits and a fallback took a binding: ${JSON.stringify(takenByFallback)}`);
  } else {
    const reads = route.map((id) => BYTES.get(id));
    check(reads.every((read) => read !== undefined), `no host bytes for ${route.join(" then ")}`);
    const framer = new Framer();
    let typing = at.idle!;
    const effects: Effect[] = [];
    reads.forEach((read, i) => {
      for (const ev of [...framer.feed(bytesOf(read!), AT + i * 1_000), ...framer.tick(AT + i * 1_000 + 999)]) {
        const step = reduce(typing, ev);
        typing = step.state;
        effects.push(...step.effects);
      }
    });
    check(effects.some((e) => e.type === "quit"), `the bytes ${JSON.stringify(reads)} of ${route.join(" then ")} do not quit`);
  }

  // No fallback sits on a configured binding
  const held = new Map<string, string>();
  const hold = (level: string, chord: HerdrChord, holder: string) => { for (const id of matchIds(chord)) held.set(`${level}|${id}`, holder); };
  for (const { action, bindings } of resolved.actions) for (const b of bindings) for (const { chord } of b.chords) hold(b.prefixed ? "after" : "direct", chord, action);
  for (const { name, chord } of resolved.navigate) if (chord !== null) hold("navigate", chord, name);
  if (resolved.configRead && Array.isArray(keys["command"])) {
    for (const entry of keys["command"] as { key?: unknown }[]) for (const t of [entry.key].flat()) {
      const b = typeof t === "string" ? parseHerdrBinding(t) : null;
      if (b !== null && !b.range) hold(b.prefixed ? "after" : "direct", b.chord, "command");
    }
  }
  for (const n of notes.filter((x) => x.code === "prefix_fallback")) {
    for (const id of matchIds(parseHerdrBinding(n.fallback!)!.chord)) for (const lvl of ["direct", "after", "navigate"]) {
      check(!held.has(`${lvl}|${id}`), `the fallback prefix ${n.fallback} sits on a ${lvl} key of ${held.get(`${lvl}|${id}`)}`);
    }
  }
  for (const n of notes.filter((x) => x.code === "detach_fallback")) {
    for (const id of matchIds(parseHerdrBinding(n.fallback!)!.chord)) {
      const holder = held.get(`after|${id}`);
      check(holder === undefined || holder === "detach", `the detach fallback ${n.fallback} sits on a key of ${holder}`);
      check(!Object.hasOwn(keymap.prefixIds, id), `the detach fallback ${n.fallback} sits on a prefix`);
    }
  }

  // (f) firing bindings carry no note; Escape and ctrl+[ cancel armed prefix unless they are a prefix
  for (const row of rows) for (const t of row.keys) check(notesFor(row.action, t).length === 0, `${row.mode} ${row.action} "${t}" fires and has a note`);
  for (const { text } of keymap.prefixes) check(notesFor("prefix", text).length === 0, `the prefix "${text}" arms and has a note`);
  if (at.armed !== null) {
    for (const t of ["esc", "ctrl+["]) {
      const chord = parseHerdrBinding(t)!.chord;
      const literal = keymap.prefixes.some((pr) => chordId(pr.chord) === chordId(chord));
      for (const ev of eventsFor(chord)) {
        const step = reduce(at.armed, ev);
        check(!step.state.armed && step.state.overlays.length === 0 && step.state.mode.name === "terminal", `${t} after the prefix did more than end it`);
        check(step.effects.every((e) => literal && e.type === "pane"), `${t} after the prefix ran something`);
      }
    }
    const bar = modeBar(at.armed);
    const helpAfter = rows.find((r) => r.mode === "terminal" && r.action === "help")?.keys.find((t) => t.startsWith("prefix+"))?.replace(/^prefix\+/, "") ?? "unset";
    check(bar?.mode === "prefix" && bar.hints[1]!.key === cleanConfigText(keymap.prefixes[0]?.text ?? "unset") && bar.hints[3]!.key === helpAfter, "the armed mode bar's keys differ from the table's");
  }
  for (const m of ["navigate", "resize", "copy"] as const) check(modeBar(at[m]!)?.mode === m, `the ${m} mode bar does not show its mode`);
  const hintMode = at.copy && reduce(at.copy, { type: "action", action: "copy_hints", at: AT }).state;
  check(hintMode !== null && modeBar(hintMode)?.mode === "copy", "the copy hint mode bar does not show copy mode");
  check(modeBar(at.idle!) === null, "terminal mode shows a mode bar");

  // (b) & (d) table equals resolver minus noted drops
  const typable = resolved.prefixes.filter(({ text }) => notesFor("prefix", text).length === 0);
  const fallbacks = notes.filter((n) => n.code === "prefix_fallback");
  const prefixUnreachable = notes.filter((n) => n.code === "prefix_unreachable");
  check(fallbacks.length + prefixUnreachable.length === (typable.length === 0 ? 1 : 0) && [...fallbacks, ...prefixUnreachable].every((n) => n.binding === resolved.prefixes[0]!.text), "one fallback or unreachable note, on the configured prefix, exactly when no prefix can be typed");
  check(Bun.deepEquals(keymap.prefixes.map(({ text }) => text), typable.length > 0 ? typable.map(({ text }) => text) : fallbacks.map((n) => n.fallback!)), "the prefixes are the resolver's minus the noted ones, else the fallback, else none");
  const written = (action: string) => resolved.configRead && (Object.hasOwn(keys, action) || (action === "zoom" && Object.hasOwn(keys, "fullscreen")));
  for (const n of notes.filter((x) => x.code === "taken")) check(written(n.action!), `${n.action} is a default and its lost key "${n.binding}" is noted`);
  for (const { text } of resolved.prefixes) check(notesFor("prefix", text).length <= 1, `prefix "${text}" has more than one note`);
  for (const n of notes.filter((x) => x.code === "shift_in_text")) for (const { chord } of chordsOf(n.binding!, n.action!)) {
    check(matchIds(chord).every((id) => id === chordId({ ...chord, shift: false })), `${n.action} "${n.binding}" is dropped for shift, but shift changes what it types`);
  }
  const detachFallback = notes.find((n) => n.code === "detach_fallback");
  for (const { action, bindings } of resolved.actions) {
    const row = keymap.rows.find((r) => r.action === action && r.mode === "terminal")!;
    const heldByOther = (prefixed: boolean, chord: HerdrChord) => {
      const lookup = prefixed ? keymap.afterPrefix : keymap.direct;
      return matchIds(chord).some((id) => Object.hasOwn(lookup, id) && lookup[id]!.action !== action);
    };
    const expected = bindings.flatMap((b) => {
      if (notesFor(action, b.text).length > 0 || (b.prefixed && prefixUnreachable.length > 0)) return [];
      const cs = b.chords.filter(({ chord }) => (!b.range || notesFor(action, b.text.replace("1..9", chord.key)).length === 0) && (written(action) || !heldByOther(b.prefixed, chord)));
      return cs.length === 0 ? [] : [{ ...b, chords: cs }];
    });
    if (action === "detach" && detachFallback !== undefined) expected.push({ text: detachFallback.fallback!, prefixed: true, range: false, chords: [{ chord: parseHerdrBinding(detachFallback.fallback!)!.chord, index: null }] });
    check(Bun.deepEquals(row.bindings, expected), `${action}: the table is the resolver's minus the noted bindings`);
    for (const b of bindings) check(notesFor(action, b.text).length <= 1, `${action} "${b.text}" has more than one note`);
  }
  const detachUnreachable = notes.some((n) => n.code === "detach_unreachable");
  const detachNoneKept = resolved.actions.find((a) => a.action === "detach")!.bindings.every((b) => notesFor("detach", b.text).length > 0);
  check(prefixUnreachable.length > 0 ? detachFallback === undefined && !detachUnreachable : [detachFallback !== undefined, detachUnreachable].filter(Boolean).length === (detachNoneKept ? 1 : 0),
    "detach falls back, or says it cannot, exactly when none of its bindings is kept and a prefix exists");
  for (const { name, text, chord } of resolved.navigate) {
    if (chord === null) continue;
    const row = keymap.rows.find((r) => r.action === name && r.mode === "navigate")!;
    const noted = notesFor(name, text).length;
    check(noted <= 1, `${name} "${text}" has more than one note`);
    check(noted === 1 || row.bindings.some((b) => b.chords.some((c) => chordId(c.chord) === chordId(chord))), `${name} "${text}" is kept by the resolver, not shown and has no note`);
  }

  // (c) nothing fires that is not shown
  const lookups: [string, Readonly<Record<string, { action: KeyAction }>>][] = [
    ["after", keymap.afterPrefix], ["direct", keymap.direct],
    ...(["navigate", "resize", "copy"] as const).map((m): [string, Readonly<Record<string, { action: KeyAction }>>] => [m, keymap.modeKeys[m]]),
  ];
  for (const [lvl, lookup] of lookups) for (const [id, b] of Object.entries(lookup)) check(shown.has(`${lvl}|${b.action}|${id}`), `${lvl} ${b.action} on ${id} fires but is not shown`);
  const shownPrefixes = new Set(keymap.prefixes.flatMap(({ chord }) => matchIds(chord)));
  for (const id of Object.keys(keymap.prefixIds)) check(shownPrefixes.has(id), `the prefix ${id} arms but is not shown`);
}

describe("the key table over random configs", () => {
  it(`shows only what fires, notes every drop and follows the resolver over ${CONFIGS} configs (seed ${SEED})`, () => {
    let [bindings, notes] = [0, 0];
    const fallbackCodes = new Map([["prefix_fallback", 0], ["prefix_unreachable", 0], ["detach_fallback", 0], ["detach_unreachable", 0]]);
    for (let n = 0; n < CONFIGS; n++) {
      const keys = config(random(SEED * 1_000_003 + n));
      try { checkConfig(keys); } catch (e) { if (e instanceof PropertyError) throw new Error(`seed ${SEED} config ${n}: ${e.message}\n${JSON.stringify(keys)}`); throw e; }
      const km = buildKeymap(keys);
      bindings += km.rows.reduce((sum, r) => sum + r.bindings.length, 0);
      notes += km.notes.length;
      for (const note of km.notes) if (fallbackCodes.has(note.code)) fallbackCodes.set(note.code, fallbackCodes.get(note.code)! + 1);
    }
    expect(bindings).toBeGreaterThan(CONFIGS * 10);
    expect(notes).toBeGreaterThan(CONFIGS / 10);
    for (const [code, count] of fallbackCodes) expect({ code, reached: count > 0 }).toEqual({ code, reached: true });
  });
});
