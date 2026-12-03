import { describe, expect, it } from "bun:test";
import { bytes, expectEveryWay, feedReads, normalize, raw } from "../testing/input-runs.ts";
import type { Mods } from "./decode.ts";
import type { Framer } from "./framer.ts";

const key = (name: string, mods: Mods = {}, extra: { text?: string; unshifted?: string; action?: "press" | "repeat" | "release" } = {}) =>
  ({ type: "key", key: name, mods, action: extra.action ?? "press", ...(extra.text === undefined ? {} : { text: extra.text }), ...(extra.unshifted === undefined ? {} : { unshifted: extra.unshifted }) });
const typed = (name: string, char: string, unshifted: string, mods: Mods = {}, action?: "press" | "repeat" | "release") => key(name, mods, { text: char, unshifted, action });
const text = (value: string) => ({ type: "text", text: value });
const mouse = (action: string, button: string | undefined, col: number, row: number, mods: Mods = {}) =>
  ({ type: "mouse", action, ...(button === undefined ? {} : { button }), mods, col, row });
const unk = (value: string) => ({ type: "unknown", raw: value });
const [C, A, S, CS, CA, CAS] = [{ ctrl: true }, { alt: true }, { shift: true }, { shift: true, ctrl: true }, { ctrl: true, alt: true }, { shift: true, alt: true, ctrl: true }] as const;

type Row = [name: string, input: Uint8Array, events: unknown[], setup?: (framer: Framer) => void];
const eraseIsCtrlH = (f: Framer) => f.setModes({ eraseIsCtrlH: true });
const kittyOn = (f: Framer) => f.setModes({ kitty: true });
const r = (name: string, seq: string, ev: unknown, setup?: (f: Framer) => void): Row => [name, bytes(seq), Array.isArray(ev) ? ev : [ev], setup];

const ROWS: Row[] = [
  // legacy: text, C0 bytes, DEL, UTF-8
  r("a letter", "a", text("a")), r("a run of text", "hello world", text("hello world")),
  r("Enter", "\r", key("ENTER")), r("Tab", "\t", key("TAB")), r("DEL is Backspace", "\x7f", key("BACKSPACE")),
  r("BS is ctrl+h", "\x08", key("H", C, { unshifted: "h" })), r("BS is Backspace when erase is ^H", "\x08", key("BACKSPACE"), eraseIsCtrlH),
  r("NUL is ctrl+space", "\x00", key("SPACE", C, { unshifted: " " })), r("ctrl+a", "\x01", key("A", C, { unshifted: "a" })),
  r("ctrl+j", "\x0a", key("J", C, { unshifted: "j" })), r("ctrl+z", "\x1a", key("Z", C, { unshifted: "z" })),
  r("ctrl+backslash", "\x1c", key("BACKSLASH", C, { unshifted: "\\" })), r("ctrl+]", "\x1d", key("BRACKET_RIGHT", C, { unshifted: "]" })),
  r("ctrl+6", "\x1e", key("DIGIT_6", C, { unshifted: "6" })), r("ctrl+/", "\x1f", key("SLASH", C, { unshifted: "/" })),
  r("text around Enter", "ab\rcd", [text("ab"), key("ENTER"), text("cd")]),
  r("Hangul", "한글", text("한글")), r("two- and four-byte characters", "é😀", text("é😀")), r("a private-use character", "\uF000", text("\uF000")),
  ["an overlong slash", raw("\xc0\xaf"), [unk("\xc0"), unk("\xaf")]],
  ["an overlong NUL in three bytes", raw("\xe0\x80\x80"), [unk("\xe0"), unk("\x80"), unk("\x80")]],
  ["a UTF-16 surrogate", raw("\xed\xa0\x80"), [unk("\xed"), unk("\xa0"), unk("\x80")]],
  ["a byte no UTF-8 starts with", raw("\xff"), [unk("\xff")]],
  ["a cut character before ASCII", raw("\xed\x95a"), [unk("\xed\x95"), text("a")]],
  // legacy: ESC as Alt, Escape
  r("alt+a", "\x1ba", typed("A", "a", "a", A)), r("alt+shift+a", "\x1bA", typed("A", "A", "a", A)),
  r("alt+1", "\x1b1", typed("DIGIT_1", "1", "1", A)), r("alt+shift+1", "\x1b!", typed("DIGIT_1", "!", "1", A)),
  r("alt+space", "\x1b ", typed("SPACE", " ", " ", A)), r("ctrl+alt+a", "\x1b\x01", key("A", CA, { unshifted: "a" })),
  r("alt+Enter", "\x1b\r", key("ENTER", A)), r("alt+Backspace", "\x1b\x7f", key("BACKSPACE", A)),
  r("alt with a Hangul syllable", "\x1b한", typed("UNIDENTIFIED", "한", "한", A)),
  r("alt with a private-use character", "\x1b\uF000", typed("UNIDENTIFIED", "\uF000", "\uF000", A)),
  r("a lone ESC", "\x1b", key("ESCAPE")), r("ESC ESC", "\x1b\x1b", [key("ESCAPE"), key("ESCAPE")]),
  r("ESC [ alone is alt+[", "\x1b[", typed("BRACKET_LEFT", "[", "[", A)), r("ESC O alone is alt+shift+o", "\x1bO", typed("O", "O", "o", A)),
  r("ESC ] alone is alt+]", "\x1b]", typed("BRACKET_RIGHT", "]", "]", A)), r("ESC P alone is alt+shift+p", "\x1bP", typed("P", "P", "p", A)),
  r("ESC _ alone is alt+shift+-", "\x1b_", typed("MINUS", "_", "-", A)), r("ESC before an arrow", "\x1b\x1b[A", [key("ESCAPE"), key("ARROW_UP")]),
  // CSI and SS3
  ...([["up", "A", "ARROW_UP"], ["down", "B", "ARROW_DOWN"], ["right", "C", "ARROW_RIGHT"], ["left", "D", "ARROW_LEFT"], ["home", "H", "HOME"], ["end", "F", "END"], ["keypad 5", "E", "NUMPAD_BEGIN"]] as const)
    .flatMap(([n, f, k]): Row[] => [r(n, `\x1b[${f}`, key(k)), r(`SS3 ${n}`, `\x1bO${f}`, key(k))]),
  ...([["F1", "P"], ["F2", "Q"], ["F3", "R"], ["F4", "S"]] as const).map(([k, f]): Row => r(`SS3 ${k}`, `\x1bO${f}`, key(k))),
  r("ctrl+up", "\x1b[1;5A", key("ARROW_UP", C)), r("shift+left", "\x1b[1;2D", key("ARROW_LEFT", S)),
  r("alt+right", "\x1b[1;3C", key("ARROW_RIGHT", A)), r("super+down", "\x1b[1;9B", key("ARROW_DOWN", { super: true })),
  r("ctrl+alt+shift+home", "\x1b[1;8H", key("HOME", CAS)), r("keypad 5 as CSI G (linux)", "\x1b[G", key("NUMPAD_BEGIN")),
  ...([["insert", 2, "INSERT"], ["delete", 3, "DELETE"], ["page up", 5, "PAGE_UP"], ["page down", 6, "PAGE_DOWN"], ["home as 7~", 7, "HOME"], ["end as 8~", 8, "END"],
    ["home as 1~ (tmux, screen, linux, putty)", 1, "HOME"], ["end as 4~ (tmux, screen, linux, putty)", 4, "END"],
    ["F1 as 11~", 11, "F1"], ["F2 as 12~", 12, "F2"], ["F3 as 13~", 13, "F3"], ["F4 as 14~", 14, "F4"],
    ["F5", 15, "F5"], ["F6", 17, "F6"], ["F7", 18, "F7"], ["F8", 19, "F8"], ["F9", 20, "F9"], ["F10", 21, "F10"], ["F11", 23, "F11"], ["F12", 24, "F12"],
    ["F13 as 25~ (VT220)", 25, "F13"], ["F14 as 26~", 26, "F14"], ["F15 as 28~", 28, "F15"], ["F17 as 31~", 31, "F17"], ["F18 as 32~", 32, "F18"],
    ["F19 as 33~", 33, "F19"], ["F20 as 34~", 34, "F20"], ["menu", 29, "CONTEXT_MENU"], ["keypad 5 as 57427~", 57427, "NUMPAD_BEGIN"]] as const)
    .map(([n, code, k]): Row => r(n, `\x1b[${code}~`, key(k))),
  r("ctrl+delete", "\x1b[3;5~", key("DELETE", C)), r("ctrl+home as 1;5~", "\x1b[1;5~", key("HOME", C)),
  r("shift+end as 4;2~", "\x1b[4;2~", key("END", S)), r("shift+F12", "\x1b[24;2~", key("F12", S)),
  ...(["A", "B", "C", "D", "E"] as const).map((f, i): Row => r(`linux F${i + 1}`, `\x1b[[${f}`, key(`F${i + 1}`))),
  r("an unknown linux key types nothing", "\x1b[[xy", [unk("\x1b[[x"), text("y")]),
  r("a linux key cut by a control byte", "\x1b[[\x01", [unk("\x1b[["), key("A", C, { unshifted: "a" })]),
  r("rxvt shift+delete", "\x1b[3$", key("DELETE", S)), r("rxvt shift+home", "\x1b[7$", key("HOME", S)),
  r("rxvt ctrl+end", "\x1b[8^", key("END", C)), r("rxvt ctrl+shift+page up", "\x1b[5@", key("PAGE_UP", CS)),
  ...([["up", "a", "ARROW_UP"], ["down", "b", "ARROW_DOWN"], ["right", "c", "ARROW_RIGHT"], ["left", "d", "ARROW_LEFT"]] as const)
    .flatMap(([n, f, k]): Row[] => [r(`rxvt shift+${n}`, `\x1b[${f}`, key(k, S)), r(`rxvt ctrl+${n}`, `\x1bO${f}`, key(k, C))]),
  r("an rxvt final after parameters is no key", "\x1b[1;5^", unk("\x1b[1;5^")),
  r("an ANSI mode report's shape is no rxvt key", "\x1b[4;2$y", unk("\x1b[4;2$y")),
  ...([["Enter", "M", "ENTER"], ["0", "p", "0"], ["5", "u", "5"], ["9", "y", "9"], ["*", "j", "MULTIPLY"], ["+", "k", "ADD"],
    ["separator", "l", "SEPARATOR"], ["-", "m", "SUBTRACT"], [".", "n", "DECIMAL"], ["/", "o", "DIVIDE"], ["=", "X", "EQUAL"]] as const)
    .map(([n, f, k]): Row => r(`keypad ${n} in keypad mode`, `\x1bO${f}`, key(`NUMPAD_${k}`))),
  r("shift+tab", "\x1b[Z", key("TAB", S)), r("ctrl+F1", "\x1b[1;5P", key("F1", C)), r("shift+F2", "\x1b[1;2Q", key("F2", S)),
  r("ctrl+F3", "\x1b[1;5R", key("F3", C)), r("alt+F4", "\x1b[1;3S", key("F4", A)),
  r("a bare CSI R is no key", "\x1b[R", unk("\x1b[R")),
  r("a cursor report for row 1, column 1 is no key", "\x1b[1;1R", unk("\x1b[1;1R")),
  r("a cursor report for row 24, column 80 is no key", "\x1b[24;80R", unk("\x1b[24;80R")),
  r("an unknown tilde key", "\x1b[99~", unk("\x1b[99~")), r("an unknown final byte", "\x1b[1;5X", unk("\x1b[1;5X")),
  r("an unknown SS3 key", "\x1bOz", unk("\x1bOz")), r("a CSI cut by a control byte", "\x1b[1\x01", [unk("\x1b[1"), key("A", C, { unshifted: "a" })]),
  r("text, a key, text", "a\x1b[Ab", [text("a"), key("ARROW_UP"), text("b")]), r("two arrows in one read", "\x1b[A\x1b[B", [key("ARROW_UP"), key("ARROW_DOWN")]),
  // modifyOtherKeys
  r("mok ctrl+i", "\x1b[27;5;105~", key("I", C, { unshifted: "i" })), r("mok shift+a", "\x1b[27;2;65~", typed("A", "A", "a")),
  r("mok ctrl+shift+a", "\x1b[27;6;65~", key("A", CS, { unshifted: "a" })), r("mok alt+shift+1", "\x1b[27;4;33~", typed("DIGIT_1", "!", "1", A)),
  r("mok ctrl+Enter", "\x1b[27;5;13~", key("ENTER", C)), r("mok shift+Enter", "\x1b[27;2;13~", key("ENTER", S)), r("mok ctrl+Tab", "\x1b[27;5;9~", key("TAB", C)),
  r("mok alt with a private-use character types it", "\x1b[27;3;61440~", typed("UNIDENTIFIED", "\uF000", "\uF000", A)),
  r("mok shift with a private-use character types it", "\x1b[27;2;61440~", typed("UNIDENTIFIED", "\uF000", "\uF000")),
  r("mok ctrl with a private-use character", "\x1b[27;5;61440~", key("UNIDENTIFIED", C, { unshifted: "\uF000" })),
  r("mok's number for kitty's left shift is the character typed", "\x1b[27;3;57441~", typed("UNIDENTIFIED", "\uE061", "\uE061", A)),
  r("mok's number for kitty's keypad 0 is the character typed", "\x1b[27;3;57399~", typed("UNIDENTIFIED", "\uE037", "\uE037", A)),
  r("mok as CSI u: alt with a private-use character types it", "\x1b[61440;3u", typed("UNIDENTIFIED", "\uF000", "\uF000", A)),
  r("mok as CSI u: kitty's left-shift number is the character typed", "\x1b[57441;3u", typed("UNIDENTIFIED", "\uE061", "\uE061", A)),
  // kitty
  r("kitty Escape", "\x1b[27u", key("ESCAPE")), r("kitty ctrl+a", "\x1b[97;5u", key("A", C, { unshifted: "a" })),
  r("kitty ctrl+shift+a", "\x1b[97;6u", key("A", CS, { unshifted: "a" })), r("kitty alt+a", "\x1b[97;3u", typed("A", "a", "a", A)),
  r("kitty alt+shift+a", "\x1b[97;4u", typed("A", "A", "a", A)), r("kitty alt+shift with the shifted key", "\x1b[59:58;4u", typed("SEMICOLON", ":", ";", A)),
  r("kitty ctrl+i", "\x1b[105;5u", key("I", C, { unshifted: "i" })), r("kitty ctrl+space", "\x1b[32;5u", key("SPACE", C, { unshifted: " " })),
  r("kitty shift+Enter", "\x1b[13;2u", key("ENTER", S)), r("kitty ctrl+Tab", "\x1b[9;5u", key("TAB", C)), r("kitty ctrl+Backspace", "\x1b[127;5u", key("BACKSPACE", C)),
  r("kitty keypad 0", "\x1b[57399u", key("NUMPAD_0")), r("kitty keypad Enter", "\x1b[57414u", key("NUMPAD_ENTER")), r("kitty keypad up", "\x1b[57419u", key("NUMPAD_UP")),
  ...([["left shift", "57441u"], ["Caps Lock", "57358u"], ["media play", "57428u"], ["F27", "57390u"], ["alt with an unnamed private-use number", "61440;3u"]] as const)
    .map(([n, s]): Row => r(`kitty ${n} types nothing`, `\x1b[${s}`, unk(`\x1b[${s}`), kittyOn)),
  r("kitty key that reports private-use text types it", "\x1b[61440;;61440u", typed("UNIDENTIFIED", "\uF000", "\uF000"), kittyOn),
  r("kitty shift with a private-use shifted key", "\x1b[97:61440;2u", typed("A", "\uF000", "a"), kittyOn),
  r("kitty text only, a private-use character", "\x1b[0;;61440u", text("\uF000"), kittyOn),
  r("kitty F13", "\x1b[57376u", key("F13")), r("kitty menu", "\x1b[57363u", key("CONTEXT_MENU")), r("kitty print screen", "\x1b[57361;5u", key("PRINT_SCREEN", C)),
  r("kitty repeat", "\x1b[97;5:2u", key("A", C, { unshifted: "a", action: "repeat" })), r("kitty release", "\x1b[97;5:3u", key("A", C, { unshifted: "a", action: "release" })),
  r("kitty release of a legacy form", "\x1b[1;5:3A", key("ARROW_UP", C, { action: "release" })),
  r("kitty ctrl with a Cyrillic letter", "\x1b[1080;5u", key("UNIDENTIFIED", C, { unshifted: "и" })),
  r("kitty text only", "\x1b[0;;229u", text("å")), r("kitty text of a key", "\x1b[97;2;65u", typed("A", "A", "a")),
  r("kitty hyper is a chord no program sees", "\x1b[97;17u", unk("\x1b[97;17u")), r("kitty caps lock state is ignored", "\x1b[97;69u", key("A", C, { unshifted: "a" })),
  // SGR mouse
  r("left press", "\x1b[<0;1;1M", mouse("press", "left", 0, 0)), r("left release", "\x1b[<0;10;5m", mouse("release", "left", 9, 4)),
  r("middle press", "\x1b[<1;3;4M", mouse("press", "middle", 2, 3)), r("right press", "\x1b[<2;3;4M", mouse("press", "right", 2, 3)),
  r("drag with the left button", "\x1b[<32;7;8M", mouse("motion", "left", 6, 7)), r("motion with no button", "\x1b[<35;7;8M", mouse("motion", undefined, 6, 7)),
  ...([["up", 64, "wheelUp"], ["down", 65, "wheelDown"], ["left", 66, "wheelLeft"], ["right", 67, "wheelRight"]] as const)
    .map(([n, code, btn]): Row => r(`wheel ${n}`, `\x1b[<${code};2;2M`, mouse("press", btn, 1, 1))),
  r("shift+press", "\x1b[<4;1;1M", mouse("press", "left", 0, 0, S)), r("alt+press", "\x1b[<8;1;1M", mouse("press", "left", 0, 0, A)),
  r("ctrl+press", "\x1b[<16;1;1M", mouse("press", "left", 0, 0, C)), r("ctrl+shift+wheel", "\x1b[<84;2;3M", mouse("press", "wheelUp", 1, 2, CS)),
  r("far cells", "\x1b[<0;300;200M", mouse("press", "left", 299, 199)),
  ...([["column 0 does not exist", "\x1b[<0;0;1M"], ["extra buttons are not forwarded", "\x1b[<128;1;1M"], ["a press of no button", "\x1b[<3;1;1M"]] as const)
    .map(([n, s]): Row => r(n, s, unk(s))),
  ["an X10 report is consumed whole", raw("\x1b[M !!"), [unk("\x1b[M !!")]],
  // focus, reply shapes with no query waiting, strings, paste marks
  r("focus in", "\x1b[I", { type: "focus", focused: true }), r("focus out", "\x1b[O", { type: "focus", focused: false }),
  r("focus out then in", "\x1b[O\x1b[I", [{ type: "focus", focused: false }, { type: "focus", focused: true }]),
  ...([["kitty flags with no query", "\x1b[?1u"], ["DA1 with no query", "\x1b[?62;22c"], ["a mode report with no query", "\x1b[?2026;2$y"],
    ["a cell size with no query", "\x1b[6;16;8t"], ["a colour with no query", "\x1b]11;rgb:0000/0000/0000\x07"],
    ["a DCS string", "\x1bP>|xterm\x1b\\"], ["an APC string", "\x1b_Gi=1;OK\x1b\\"], ["an end mark with no paste", "\x1b[201~"]] as const)
    .map(([n, s]): Row => r(n, s, unk(s))),
  r("a string cut by ESC", "\x1b]11;x\x1b[A", [unk("\x1b]11;x"), key("ARROW_UP")]),
  r("a paste", "\x1b[200~hi\x1b[201~", { type: "paste", text: "hi", complete: true }),
  r("a paste of private-use characters", "\x1b[200~\uF000\uE061\x1b[201~", { type: "paste", text: "\uF000\uE061", complete: true }),
];

describe("decode table", () => {
  it("has about 80 rows or more, each named once", () => {
    expect(ROWS.length).toBeGreaterThanOrEqual(80);
    expect(new Set(ROWS.map(([name]) => name)).size).toBe(ROWS.length);
  });
  for (const [name, input, events, setup] of ROWS) it(name, () => expectEveryWay(input, events, setup));
});

describe("numbers in the private use area", () => {
  const PRIVATE_USE = Array.from({ length: 0xf8ff - 0xe000 + 1 }, (_, i) => 0xe000 + i);
  const altTyped = (code: number) => [typed("UNIDENTIFIED", String.fromCodePoint(code), String.fromCodePoint(code), A)];

  it("handles PUA code points in kitty, modifyOtherKeys, and legacy CSI u", () => {
    expect(PRIVATE_USE.filter((c) => feedReads([bytes(`\x1b[${c}u`)], kittyOn).some((e) =>
      e.type === "text" || (e.type === "key" && (e.text !== undefined || e.key === "UNIDENTIFIED"))))).toEqual([]);
    expect(PRIVATE_USE.filter((c) => !Bun.deepEquals(normalize(feedReads([bytes(`\x1b[27;3;${c}~`)])), altTyped(c)))).toEqual([]);
    expect(PRIVATE_USE.filter((c) => {
      const ev = normalize(feedReads([bytes(`\x1b[${c};3u`)])) as { type: string; key?: string; text?: string }[];
      const named = ev.length === 1 && ev[0]!.type === "key" && ev[0]!.key !== "UNIDENTIFIED" && ev[0]!.text === undefined;
      return !named && !Bun.deepEquals(ev, altTyped(c));
    })).toEqual([]);
  });
});
