import { describe, expect, it } from "bun:test";
import { altOtherKeySequence, altSequence, clipboardKey, controlCode, ctrlEnterSequence, isPrintable, keyFromData, keySequence, mirroredCtrlEnterKey, modifyOtherKeysLevel, navigationSequence, NO_MODIFIER_LATCH, physicalKey, releaseLatched, sanitizeKeyBarExtras, stepModifier, terminalChord } from "./keys.ts";
import { evaluateKeyboardEvent } from "./terminalInput/keyboard.ts";

describe("clipboardKey & physicalKey", () => {
  it("maps non-Latin layout letters by code while keeping Latin layout letters", () => {
    for (const [k, code, want] of [
      ["ㅍ", "KeyV", "v"], ["м", "KeyV", "v"], ["ㅊ", "KeyC", "c"], ["с", "KeyC", "c"],
      ["c", "KeyJ", "c"], ["j", "KeyC", "j"], ["V", "KeyV", "v"], ["ArrowLeft", "ArrowLeft", "arrowleft"],
    ] as const) expect(clipboardKey(k, code)).toBe(want);

    for (const [k, code, want] of [
      ["ㅊ", "KeyC", "c"], ["с", "KeyC", "c"], ["ㅉ", "KeyC", "c"], ["j", "KeyC", "j"],
      ["C", "KeyC", "C"], ["!", "Digit1", "!"], ["ArrowLeft", "ArrowLeft", "ArrowLeft"], ["한", "KeyG", "g"],
    ] as const) expect(physicalKey(k, code)).toBe(want);
  });
});

describe("terminalChord & navigationSequence", () => {
  const all = { ctrl: true, alt: true, shift: true };
  const alt = { ctrl: false, alt: true, shift: false };

  it("combines held modifiers with symbols, cursor keys, intrinsic control buttons, and navigation", () => {
    for (const [k, name] of [["pipe", "|"], ["tilde", "~"], ["slash", "/"], ["BackTab", "tab"]] as const) expect(terminalChord(k, all)).toBe(`ctrl+alt+shift+${name}`);
    for (const [k, seq] of [["Home", "\x1b[1;8H"], ["End", "\x1b[1;8F"], ["PageUp", "\x1b[5;8~"], ["PageDown", "\x1b[6;8~"]] as const) {
      expect([terminalChord(k, all), navigationSequence(k, all)]).toEqual([null, seq]);
    }
    expect(terminalChord("BackTab", { ctrl: true, alt: false, shift: false })).toBe("ctrl+shift+tab");

    for (let mask = 0; mask < 8; mask++) {
      const modifiers = { ctrl: !!(mask & 4), alt: !!(mask & 2), shift: !!(mask & 1) };
      const prefix = [modifiers.ctrl && "ctrl", modifiers.alt && "alt", modifiers.shift && "shift"].filter(Boolean).join("+");
      for (const [k, name] of [["ArrowLeft", "left"], ["a", "a"], ["я", "я"], ["!", "!"], ["+", "plus"], [" ", "space"], ["Enter", "enter"], ["Tab", "tab"]] as const) {
        expect(terminalChord(k, modifiers)).toBe((prefix ? `${prefix}+` : "") + name);
      }
    }

    for (const bad of ["Dead", "Unidentified", "paste me", "constructor", "toString", "__proto__", "\x03", ""]) expect(terminalChord(bad, all)).toBeNull();

    expect([
      terminalChord("ctrl-d", alt), terminalChord("ctrl-z", { ...alt, shift: true }), terminalChord("ctrl-c", { ctrl: false, alt: false, shift: false }),
      altSequence(keySequence("ctrl-d", false)), altSequence(keySequence("ctrl-z", false)),
    ]).toEqual(["ctrl+alt+d", "ctrl+alt+shift+z", "ctrl+c", "\x1b\x04", "\x1b\x1a"]);

    for (const k of ["Delete", "Insert"] as const) expect([terminalChord(k, alt), navigationSequence(k, alt)]).toEqual([null, altSequence(keySequence(k, false))]);
    expect([navigationSequence("Delete", all), navigationSequence("Insert", { ctrl: true, alt: false, shift: false })]).toEqual(["\x1b[3;8~", "\x1b[2;5~"]);
  });
});

describe("keyFromData, controlCode & isPrintable", () => {
  it("parses committed single keys and rejects paste/encoded/prototype keys", () => {
    for (const [data, want] of [["\x1bOA", "ArrowUp"], ["\x1b[D", "ArrowLeft"], ["\r", "Enter"], ["я", "я"], ["😀", "😀"]] as const) expect(keyFromData(data)).toBe(want);
    for (const bad of ["paste me", "한글", "constructor", "toString", "__proto__", "\x1b[1;5A", "\x1b[200~a\x1b[201~", ""]) expect(keyFromData(bad)).toBeNull();
  });

  it("maps letters and punctuation to control codes and classifies printable characters", () => {
    for (const [ch, want] of [
      ["c", "\u0003"], ["C", "\u0003"], ["a", "\u0001"], ["z", "\u001a"],
      ["@", "\u0000"], ["[", "\u001b"], ["\\", "\u001c"], ["]", "\u001d"], ["^", "\u001e"], ["_", "\u001f"],
    ] as const) expect(controlCode(ch)).toBe(want);
    for (const ch of ["1", " ", "?", "é", "ㄱ", "ab", ""]) expect(controlCode(ch)).toBeNull();

    expect(["a", " ", "ㄱ", "\u001b", "\u007f", "ab", ""].map(isPrintable)).toEqual([true, true, true, false, false, false, false]);
  });
});

describe("keySequence, altSequence & sanitizeKeyBarExtras", () => {
  it("encodes fixed, arrow, optional, and Alt sequences and ignores pastes/reports", () => {
    for (const [k, appCursor, want] of [
      ["Escape", false, "\u001b"], ["Tab", false, "\t"], ["ctrl-c", true, "\u0003"],
      ["ArrowUp", false, "\u001b[A"], ["ArrowDown", false, "\u001b[B"], ["ArrowRight", false, "\u001b[C"], ["ArrowLeft", false, "\u001b[D"],
      ["ArrowUp", true, "\u001bOA"], ["ArrowLeft", true, "\u001bOD"],
      ["BackTab", false, "\u001b[Z"], ["Home", false, "\u001b[H"], ["End", false, "\u001b[F"], ["Home", true, "\u001bOH"], ["End", true, "\u001bOF"],
      ["PageUp", true, "\u001b[5~"], ["PageDown", false, "\u001b[6~"], ["ctrl-d", false, "\u0004"], ["ctrl-z", false, "\u001a"],
      ["pipe", false, "|"], ["tilde", false, "~"], ["slash", false, "/"],
    ] as const) expect(keySequence(k, appCursor)).toBe(want);

    for (const [data, want] of [
      ["b", "\u001bb"], ["\u007f", "\u001b\u007f"], ["\r", "\u001b\r"], ["\u0003", "\u001b\u0003"], ["한", "\u001b한"], ["😀", "\u001b😀"],
      ["\u001b[D", "\u001b[1;3D"], ["\u001bOA", "\u001b[1;3A"], ["\u001bOH", "\u001b[1;3H"], ["\u001b[5~", "\u001b[5;3~"],
    ] as const) expect(altSequence(data)).toBe(want);
    for (const bad of ["ab", "", "\u001b[12;5R", "\u001b[I", "\u001b[<0;3;4M", "\u001b[200~x\u001b[201~", "\u001b[Z"]) expect(altSequence(bad)).toBeNull();

    expect([
      sanitizeKeyBarExtras(["slash", "alt", "nope", "alt", 3], ["alt"]),
      sanitizeKeyBarExtras([], ["alt"]),
      sanitizeKeyBarExtras(undefined, ["alt"]),
      sanitizeKeyBarExtras("alt", ["alt"]),
    ]).toEqual([["alt", "slash"], [], ["alt"], ["alt"]]);
  });
});

describe("modifyOtherKeys, ctrlEnter & altOtherKeySequence", () => {
  const key = (value: string, shiftKey = false) => ({ key: value, shiftKey });

  it("tracks modifyOtherKeys level and encodes Ctrl+Enter / mirrored Ctrl+Enter", () => {
    for (const [cur, fin, params, want] of [
      [0, "m", [4, 2], 2], [0, "m", [4, 1], 1], [2, "m", [4, 0], 0], [2, "m", [4], 0], [2, "n", [4], 0],
      [2, "m", [0], 0], [2, "n", [0], 0], [2, "m", [], 0], [2, "m", [1, 2], 2], [2, "n", [1], 2], [0, "m", [[4, 2]], 0],
    ] as const) expect(modifyOtherKeysLevel(cur, fin, params as unknown as (number | number[])[])).toBe(want);

    expect([ctrlEnterSequence(0), ctrlEnterSequence(1), ctrlEnterSequence(2)]).toEqual([null, "\u001b[27;5;13~", "\u001b[27;5;13~"]);
    expect([mirroredCtrlEnterKey(true, 0), mirroredCtrlEnterKey(false, 0), mirroredCtrlEnterKey(false, 2)]).toEqual(["ctrl+enter", null, null]);
  });

  it("encodes Alt+char at level 2 and preserves macOS Option+Arrow word moves (#4898)", () => {
    for (const [ev, typed, want] of [
      [key("k"), "\u001bk", "\u001b[27;3;107~"], [key("K", true), "\u001bK", "\u001b[27;4;75~"],
      [key(" "), "\u001b ", "\u001b[27;3;32~"], [key("😀"), "\u001b😀", "\u001b[27;3;128512~"], [key("Dead"), "\u001bn", "\u001b[27;3;110~"],
    ] as const) expect(altOtherKeySequence(ev, typed, 2)).toBe(want);

    expect([altOtherKeySequence(key("k"), "\u001bk", 0), altOtherKeySequence(key("k"), "\u001bk", 1)]).toEqual([null, null]);
    for (const typed of ["\u001b\r", "\u001b\u000b", "\u001b\u007f", "\u001b[1;3D", "\u001b", "k"]) expect(altOtherKeySequence(key("k"), typed, 2)).toBeNull();

    for (const [keyCode, name, typed] of [[37, "ArrowLeft", "\u001bb"], [39, "ArrowRight", "\u001bf"]] as const) {
      const event = { keyCode, key: name, code: name, shiftKey: false, altKey: true, ctrlKey: false, metaKey: false };
      expect([evaluateKeyboardEvent(event, false, true, false).key, altOtherKeySequence(event, typed, 2)]).toEqual([typed, null]);
    }
  });
});

describe("key bar modifier latch", () => {
  it("steps off -> once -> locked -> off and releases only non-locked modifiers", () => {
    const once = stepModifier(NO_MODIFIER_LATCH, "ctrl");
    expect(once).toEqual({ held: { ctrl: true, alt: false, shift: false }, locked: { ctrl: false, alt: false, shift: false } });
    const locked = stepModifier(once, "ctrl");
    expect(locked).toEqual({ held: { ctrl: true, alt: false, shift: false }, locked: { ctrl: true, alt: false, shift: false } });
    const withAlt = stepModifier(locked, "alt");
    expect(withAlt.held).toEqual({ ctrl: true, alt: true, shift: false });
    expect(stepModifier(withAlt, "ctrl")).toEqual({ held: { ctrl: false, alt: true, shift: false }, locked: { ctrl: false, alt: false, shift: false } });

    const latch = stepModifier(locked, "shift");
    const settled = releaseLatched(latch);
    expect(settled).toEqual(locked);
    expect([releaseLatched(settled), releaseLatched(NO_MODIFIER_LATCH)]).toEqual([settled, NO_MODIFIER_LATCH]);
  });
});
