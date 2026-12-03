import { describe, expect, it } from "bun:test";
import { sanitizeSettings } from "./settings.ts";
import { isReservedShortcutKey, sanitizeShortcutOverrides } from "./shortcutBindings.ts";
import {
  bindingDisplayKeys, closePaneKeyStep, isAppShortcut, isMacPlatform, keepsArrowsForText,
  keepsKeyForText, matchShortcut, settingsCommaHere, shortcutConflict, shortcutDisplayKeys,
  shortcutEventKey, shortcutKeys, SHORTCUTS, type ShortcutEventLike,
} from "./shortcuts.ts";
import { withGlobals } from "./test-helpers.ts";

const keyEvent = (key: string, patch: Partial<ShortcutEventLike> = {}): ShortcutEventLike =>
  ({ key, ctrlKey: false, metaKey: false, shiftKey: true, altKey: false, ...patch });
const classes = (...names: string[]) => ({ contains: (name: string) => names.includes(name) });

describe("matchShortcut", () => {
  it("uses Command on Apple platforms, Control elsewhere, and requires Shift without competing modifiers", () => {
    for (const [ev, mac, expected] of [
      [keyEvent("K", { metaKey: true }), true, "palette"],
      [keyEvent("k", { ctrlKey: true }), false, "palette"],
      [keyEvent("k", { ctrlKey: true }), true, null],
      [keyEvent("k", { metaKey: true }), false, null],
      [keyEvent("k", { ctrlKey: true, shiftKey: false }), false, null],
      [keyEvent("k", { ctrlKey: true, altKey: true }), false, null],
      [keyEvent("k", { ctrlKey: true, metaKey: true }), false, null],
      [keyEvent("x", { ctrlKey: true }), false, null],
      [keyEvent("O", { ctrlKey: true }), false, "new-session"],
      [keyEvent("N", { ctrlKey: true }), false, "new-session"],
      [keyEvent("j", { ctrlKey: true }), false, "toggle-view"],
      [keyEvent("F", { ctrlKey: true }), false, "find"],
      [keyEvent("F", { metaKey: true }), true, "find"],
      [keyEvent("f", { ctrlKey: true, shiftKey: false }), false, null],
      [keyEvent("B", { ctrlKey: true }), false, "toggle-sidebar"],
      [keyEvent("ArrowUp", { ctrlKey: true }), false, "previous-pane"],
      [keyEvent("ArrowDown", { ctrlKey: true }), false, "next-pane"],
      [keyEvent(",", { ctrlKey: true }), false, "settings"],
      [keyEvent("<", { ctrlKey: true, code: "Comma" }), false, "settings"],
    ] as const) expect(matchShortcut(ev, mac)).toBe(expected);
    expect(matchShortcut(keyEvent("f", { ctrlKey: true }), false, { find: null })).toBeNull();
    expect(matchShortcut(keyEvent("g", { ctrlKey: true }), false, sanitizeShortcutOverrides({ find: "g" }))).toBe("find");
  });

  it("lists the editable chat quote binding without swallowing it in the terminal", () => {
    const mac = keyEvent("(", { metaKey: true, code: "Digit9" });
    const other = keyEvent("(", { ctrlKey: true, code: "Digit9" });
    expect([matchShortcut(mac, true), matchShortcut(other, false)]).toEqual(["quote-chat", "quote-chat"]);
    expect(shortcutConflict("quote-chat", shortcutKeys("quote-chat", {}), {})).toBe(false);
    expect(shortcutDisplayKeys("quote-chat", {})).toEqual(["Mod", "Shift", "9"]);
    expect(isAppShortcut(isMacPlatform() ? mac : other)).toBe(false);
  });

  it.each(["8", null])("keeps the Quote shortcut setting %s instead of the default", (value) => {
    const { shortcutOverrides } = sanitizeSettings({ shortcutOverrides: { "quote-chat": value } });
    expect(matchShortcut(keyEvent("(", { ctrlKey: true, code: "Digit9" }), false, shortcutOverrides)).toBeNull();
    expect(matchShortcut(keyEvent("*", { ctrlKey: true, code: "Digit8" }), false, shortcutOverrides)).toBe(value === null ? null : "quote-chat");
  });

  it("handles overrides, unbinding, IME guards, shifted digits and conflicts", () => {
    const ctrl = (key: string, extra: Partial<ShortcutEventLike> = {}) => keyEvent(key, { ctrlKey: true, ...extra });
    expect(matchShortcut(ctrl("k"), false, { palette: "p" })).toBeNull();
    expect(matchShortcut(ctrl("p"), false, { palette: "p" })).toBe("palette");
    expect(matchShortcut(ctrl("n"), false, { "new-session": null })).toBeNull();
    expect(matchShortcut(ctrl("k", { isComposing: true }), false)).toBeNull();
    expect(matchShortcut(ctrl("k", { keyCode: 229 }), false)).toBeNull();
    expect(matchShortcut(ctrl("!", { code: "Digit1" }), false, { palette: "1" })).toBe("palette");
    expect(shortcutConflict("palette", ["n"], {})).toBe(true);
    expect(shortcutConflict("palette", shortcutKeys("palette", {}), { palette: "p", settings: "k" })).toBe(true);
  });
});

describe("keepsArrowsForText and keepsKeyForText", () => {
  const draft = (selectionStart?: number, selectionEnd = selectionStart, selectionDirection = "none") =>
    ({ tagName: "TEXTAREA", value: "draft", ...(selectionStart === undefined ? {} : { selectionStart, selectionEnd, selectionDirection }), classList: classes("composer-text") });

  it("distinguishes editable fields with text from empty fields, terminal helper and non-text targets", () => {
    for (const target of [
      draft(), { tagName: "INPUT", type: "text", value: "a", classList: classes() },
      { tagName: "INPUT", type: "search", value: "a", classList: classes() }, { tagName: "DIV", isContentEditable: true, classList: classes() },
    ]) expect(keepsArrowsForText(target)).toBe(true);
    for (const target of [
      { tagName: "TEXTAREA", classList: classes("xterm-helper-textarea") },
      { tagName: "TEXTAREA", value: "", classList: classes("composer-text") },
      { tagName: "INPUT", type: "text", value: "", classList: classes() },
      { tagName: "INPUT", type: "checkbox", classList: classes() },
      { tagName: "BUTTON", classList: classes() }, null,
    ]) expect(keepsArrowsForText(target)).toBe(false);
  });

  it("keeps selection keys inside text and lets pane, tab and workspace steps escape at edges", () => {
    for (const [key, target, id, expected] of [
      ["Home", draft(), "previous-pane", true], ["End", draft(), "next-pane", true],
      ["ArrowUp", draft(), "previous-pane", true], ["k", draft(), "palette", false],
      ["Home", { tagName: "TEXTAREA", classList: classes("xterm-helper-textarea") }, "previous-pane", false],
      ["ArrowDown", draft(5, 5), "next-pane", false], ["End", draft(5, 5), "next-pane", false],
      ["ArrowUp", draft(5, 5), "previous-pane", true], ["ArrowUp", draft(0, 5, "backward"), "previous-pane", false],
      ["ArrowDown", draft(0, 5, "backward"), "next-pane", true], ["ArrowUp", draft(0, 5, "forward"), "previous-pane", true],
      ["ArrowDown", draft(0, 5, "forward"), "next-pane", false], ["ArrowUp", draft(2, 2), "previous-pane", true],
      ["ArrowDown", draft(2, 2), "next-pane", true],
      ["ArrowRight", draft(5), "next-tab", false], ["ArrowLeft", draft(0), "previous-tab", false],
      ["ArrowDown", draft(5), "next-workspace", false], ["Home", draft(0), "previous-workspace", false],
      ["ArrowRight", draft(2), "next-tab", true], ["ArrowLeft", draft(5), "previous-workspace", true],
    ] as const) expect(keepsKeyForText({ key, target }, id)).toBe(expected);

    const event = { key: "Home", code: "Home", ctrlKey: false, metaKey: true, shiftKey: true, altKey: false, target: draft(0) };
    const shortcut = matchShortcut(event, true, { palette: "Home" });
    expect(shortcut).toBe("palette");
    expect([keepsKeyForText(event, shortcut!), keepsKeyForText(event, "previous-pane")]).toEqual([true, false]);
  });
});

describe("settings on a Mac", () => {
  const comma = (patch: Partial<ShortcutEventLike> = {}) => keyEvent(",", { code: "Comma", metaKey: true, shiftKey: false, ...patch });

  it("opens with Cmd+, in Mac/desktop apps only, respects modifiers and rebinding", () => {
    for (const [ev, mac, overrides, macApp, expected] of [
      [comma(), true, {}, true, "settings"],
      [keyEvent(",", { metaKey: true }), true, {}, true, "settings"],
      [comma({ key: "<" }), true, {}, true, "settings"],
      [comma(), true, {}, false, null],
      [keyEvent(",", { metaKey: true }), true, {}, false, "settings"],
      [comma({ metaKey: false, ctrlKey: true }), false, {}, false, null],
      [comma({ metaKey: false, ctrlKey: true }), true, {}, true, null],
      [comma({ altKey: true }), true, {}, true, null],
      [comma({ shiftKey: true }), true, {}, true, "settings"],
      [comma({ key: ".", code: "Period" }), true, {}, true, null],
      [comma(), true, { settings: null }, true, null],
      [comma(), true, { settings: "p" }, true, null],
      [keyEvent("p", { metaKey: true }), true, { settings: "p" }, true, "settings"],
      [keyEvent(",", { metaKey: true }), true, { settings: "ctrl+k" }, true, null],
    ] as const) expect(matchShortcut(ev, mac, overrides, macApp)).toBe(expected);
    expect(shortcutKeys("settings", {}, true)).toEqual([",", "meta+,"]);
    expect(shortcutKeys("settings", {}, false)).toEqual([","]);
    expect(shortcutKeys("settings", { settings: "p" }, true)).toEqual(["p"]);
  });

  it("detects OvisMac and Electron on Mac only", () => {
    withGlobals({ navigator: { userAgent: "Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15 OvisMac/1.0.0", platform: "MacIntel" } }, () => {
      expect([settingsCommaHere(true), settingsCommaHere(false)]).toEqual([true, false]);
      expect(shortcutConflict("palette", ["meta+,"], {}, true)).toBe(true);
      expect(shortcutConflict("palette", ["meta+,"], { settings: null }, true)).toBe(false);
    });
    withGlobals({ navigator: { userAgent: "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/140.0.0.0 Electron/38.0.0 Safari/537.36", platform: "MacIntel" } }, () => {
      expect(settingsCommaHere(true)).toBe(true);
    });
    withGlobals({ navigator: { userAgent: "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36", platform: "MacIntel" } }, () => {
      expect(settingsCommaHere(true)).toBe(false);
      expect(shortcutConflict("palette", ["meta+,"], {}, true)).toBe(false);
    });
  });
});

describe("shortcutDisplayKeys", () => {
  it.each([false, true])("leaves Quote unbound when a saved Close pane shortcut takes its default (exact: %s)", (exact) => {
    const mac = isMacPlatform();
    const { shortcutOverrides } = sanitizeSettings({ shortcutOverrides: { "close-pane": exact ? (mac ? "shift+meta+9" : "ctrl+shift+9") : "9" } });
    expect(matchShortcut(keyEvent("(", { ctrlKey: !mac, metaKey: mac, code: "Digit9" }), mac, shortcutOverrides)).toBe("close-pane");
    expect(shortcutDisplayKeys("quote-chat", shortcutOverrides)).toEqual([]);
  });

  it("shows defaults, custom chords, disabled states and fixed chords", () => {
    const fixedOff = sanitizeShortcutOverrides({ voice: null, "hold-message": null });
    expect([shortcutDisplayKeys("voice", fixedOff), shortcutDisplayKeys("hold-message", fixedOff)]).toEqual([[], []]);
    expect(shortcutDisplayKeys("palette", {})).toEqual(["Mod", "Shift", "K"]);
    expect(shortcutDisplayKeys("toggle-view", { "toggle-view": "p" })).toEqual(["Mod", "Shift", "P"]);
    expect(shortcutDisplayKeys("settings", { settings: null })).toEqual([]);
    expect(shortcutDisplayKeys("voice", { voice: "p" })).toEqual(["Mod", "Shift", "Space"]);
    expect(SHORTCUTS.find((s) => s.id === "hold-message")?.keys).toEqual(["Alt", "Enter"]);
    expect(shortcutDisplayKeys("hold-message", { "hold-message": "p" })).toEqual(["Alt", "Enter"]);
    const altEnter: ShortcutEventLike = { key: "Enter", code: "Enter", ctrlKey: false, metaKey: false, shiftKey: false, altKey: true };
    for (const mac of [false, true]) expect(matchShortcut(altEnter, mac, { "hold-message": "alt+enter" })).toBeNull();
  });
});

describe("non-Latin keyboard layouts and punctuation by position", () => {
  it("uses KeyA-Z for non-ASCII single chars, preserves ASCII/accented Latin and IME guards", () => {
    for (const [ev, mac, overrides, expected] of [
      [keyEvent("한", { ctrlKey: true, code: "KeyK" }), false, { palette: "k" }, "palette"],
      [keyEvent("ㅏ", { ctrlKey: true, code: "KeyK" }), false, {}, "palette"],
      [keyEvent("л", { metaKey: true, code: "KeyK" }), true, {}, "palette"],
      [keyEvent("ㅏ", { ctrlKey: true, code: "KeyK" }), false, { palette: null }, null],
      [keyEvent("q", { ctrlKey: true, code: "KeyK" }), false, { palette: "q" }, "palette"],
      [keyEvent("q", { ctrlKey: true, code: "KeyK" }), false, {}, null],
      [keyEvent("🙂", { ctrlKey: true, code: "KeyK" }), false, { palette: "k" }, null],
      [keyEvent("É", { ctrlKey: true, code: "KeyW" }), false, { "toggle-sidebar": "w" }, null],
      [keyEvent("Ç", { ctrlKey: true, code: "KeyB" }), false, {}, null],
      [keyEvent("ı", { ctrlKey: true, code: "KeyI" }), false, { palette: "i" }, null],
      [keyEvent("한", { ctrlKey: true, code: "KeyK", isComposing: true }), false, { palette: "k" }, null],
      [keyEvent("한", { ctrlKey: true, code: "KeyK", keyCode: 229 }), false, { palette: "k" }, null],
      [keyEvent("한", { ctrlKey: true, code: "Comma" }), false, { settings: "," }, "settings"],
      [keyEvent("한", { ctrlKey: true, code: "Digit1" }), false, { palette: "1" }, "palette"],
    ] as const) expect(matchShortcut(ev, mac, overrides)).toBe(expected);

    const overrides = { palette: "k", "toggle-sidebar": "x" };
    for (const ev of [keyEvent("한", { ctrlKey: true, code: "KeyK" }), keyEvent("x", { ctrlKey: true }), keyEvent("k", { ctrlKey: true, isComposing: true }), keyEvent("z", { ctrlKey: true })]) {
      expect(isAppShortcut(ev, overrides)).toBe(matchShortcut(ev, isMacPlatform(), overrides) !== null);
    }
  });

  it("reads punctuation keys by position across layouts while keeping a-z letters as typed", () => {
    const at = (key: string, code: string) => shortcutEventKey(keyEvent(key, { code, metaKey: true }));
    expect([at("é", "Semicolon"), at("á", "Quote"), at("ő", "BracketLeft"), at("ú", "BracketRight"), at("ű", "Backslash"), at("ü", "Minus"), at("ó", "Equal")])
      .toEqual([";", "'", "[", "]", "\\", "-", "="]);
    expect([at("í", "IntlBackslash"), at("ö", "Semicolon"), at("ж", "Semicolon"), at(";", "Semicolon"), at("m", "Semicolon"), at("M", "Semicolon")])
      .toEqual(["§", ";", ";", ";", "m", "m"]);
    const overrides = sanitizeShortcutOverrides({ "previous-pane": ";", "next-pane": "meta+'" }, true);
    expect(matchShortcut(keyEvent("É", { code: "Semicolon", metaKey: true }), true, overrides)).toBe("previous-pane");
    expect(matchShortcut(keyEvent(":", { code: "Semicolon", metaKey: true }), true, overrides)).toBe("previous-pane");
    expect(matchShortcut(keyEvent("á", { code: "Quote", metaKey: true, shiftKey: false }), true, overrides)).toBe("next-pane");
  });
});

describe("isReservedShortcutKey", () => {
  it("reports platform reservations without rejecting configured overrides", () => {
    for (const [key, mac, expected] of [
      ["n", false, true], ["T", false, true], ["p", true, true], ["b", true, true],
      ["w", false, true], ["w", true, true], ["q", true, true], ["j", false, true],
      ["o", false, true], ["PageUp", false, true], ["PageDown", false, true],
      ["3", true, true], ["4", true, true], ["5", true, true],
      ["k", false, false], ["ArrowUp", true, false], ["j", true, false], ["PageUp", true, false], ["3", false, false],
    ] as const) expect(isReservedShortcutKey(key, mac)).toBe(expected);
    const overrides = sanitizeShortcutOverrides({ "new-session": "t" });
    expect(overrides).toEqual({ "new-session": "t" });
    expect(matchShortcut(keyEvent("t", { ctrlKey: true }), false, overrides)).toBe("new-session");
    expect(matchShortcut(keyEvent("n", { ctrlKey: true }), false)).toBe("new-session");
  });
});

describe("focus, paging, pane/tab/workspace and exact-modifier bindings", () => {
  it("focus-input uses Mod+Shift+E and supports reassignment or disabling", () => {
    expect(matchShortcut(keyEvent("E", { metaKey: true }), true)).toBe("focus-input");
    expect(matchShortcut(keyEvent("e", { ctrlKey: true }), false)).toBe("focus-input");
    expect(matchShortcut(keyEvent("e", { ctrlKey: true, shiftKey: false }), false)).toBeNull();
    expect(matchShortcut(keyEvent("E", { metaKey: true, isComposing: true }), true)).toBeNull();
    const custom = sanitizeShortcutOverrides({ "focus-input": "g" });
    expect([custom["focus-input"], matchShortcut(keyEvent("G", { metaKey: true }), true, custom), matchShortcut(keyEvent("E", { metaKey: true }), true, custom), matchShortcut(keyEvent("E", { metaKey: true }), true, { "focus-input": null })])
      .toEqual(["g", "focus-input", null, null]);
    expect(shortcutDisplayKeys("focus-input", {})).toEqual(["Mod", "Shift", "E"]);
  });

  it("pages the selected pane with fixed Mod+Shift bindings, remapping and disabling", () => {
    for (const apple of [true, false]) {
      const press = (key: string, overrides = {}) => matchShortcut(keyEvent(key, { metaKey: apple, ctrlKey: !apple }), apple, overrides);
      expect([press("PageUp"), press("PageDown")]).toEqual(["scroll-up", "scroll-down"]);
      expect(press("u", sanitizeShortcutOverrides({ "scroll-up": "u" }))).toBe("scroll-up");
      expect(press("PageUp", { "scroll-up": "u" })).toBeNull();
      expect(press("PageDown", sanitizeShortcutOverrides({ "scroll-down": null }))).toBeNull();
      expect(press("PageUp", sanitizeShortcutOverrides({ palette: "PageUp", "scroll-up": null }))).toBe("palette");
      for (const patch of [{ shiftKey: false }, { altKey: true }, { isComposing: true }, { keyCode: 229 }]) {
        expect(matchShortcut(keyEvent("PageUp", { metaKey: apple, ctrlKey: !apple, ...patch }), apple)).toBeNull();
      }
      expect(matchShortcut(keyEvent("PageUp"), apple)).toBeNull();
    }
    expect([shortcutDisplayKeys("scroll-up", {}), shortcutDisplayKeys("scroll-down", {})]).toEqual([["Mod", "Shift", "PageUp"], ["Mod", "Shift", "PageDown"]]);
    expect(shortcutConflict("palette", ["PageUp"], {})).toBe(true);
    expect(sanitizeShortcutOverrides({ "scroll-up": "PageDown", "scroll-down": "PageUp", find: "PageUp", settings: "F5" })).toEqual({ "scroll-up": "PageDown", "scroll-down": "PageUp", find: "PageUp" });
  });

  it("leaves unbound pane/tab/workspace actions empty until configured, and guards closePaneKeyStep", () => {
    for (const id of ["new-tab", "rename-tab", "split-right", "split-down", "zoom-pane", "close-pane", "previous-workspace", "next-workspace"] as const) {
      expect([shortcutKeys(id, {}), shortcutDisplayKeys(id, {})]).toEqual([[], []]);
    }
    expect([matchShortcut(keyEvent("t", { ctrlKey: true }), false), matchShortcut(keyEvent("x", { ctrlKey: true }), false)]).toEqual([null, null]);
    const overrides = sanitizeShortcutOverrides({ "new-tab": "y", "rename-tab": "r", "split-right": "l", "split-down": "h", "zoom-pane": "ctrl+alt+z", "close-pane": "ctrl+alt+x" });
    expect(overrides).toEqual({ "new-tab": "y", "rename-tab": "r", "split-right": "l", "split-down": "h", "zoom-pane": "ctrl+alt+z", "close-pane": "ctrl+alt+x" });
    expect(matchShortcut(keyEvent("z", { ctrlKey: true, altKey: true, shiftKey: false, code: "KeyZ" }), false, overrides)).toBe("zoom-pane");
    expect(matchShortcut(keyEvent("x", { ctrlKey: true, altKey: true, shiftKey: false, code: "KeyX" }), false, overrides)).toBe("close-pane");
    expect(matchShortcut(keyEvent("X", { metaKey: true }), true, sanitizeShortcutOverrides({ "close-pane": "x" }, true))).toBe("close-pane");
    expect(matchShortcut(keyEvent("R", { ctrlKey: true }), false, overrides)).toBe("rename-tab");
    expect(matchShortcut(keyEvent("Y", { ctrlKey: true }), false, overrides)).toBe("new-tab");
    expect(matchShortcut(keyEvent("l", { metaKey: true }), true, overrides)).toBe("split-right");
    expect(matchShortcut(keyEvent("h", { ctrlKey: true }), false, overrides)).toBe("split-down");
    expect([shortcutDisplayKeys("rename-tab", overrides), shortcutDisplayKeys("new-tab", overrides)]).toEqual([["Mod", "Shift", "R"], ["Mod", "Shift", "Y"]]);
    expect([shortcutConflict("split-down", ["y"], overrides), shortcutConflict("new-tab", ["k"], {})]).toEqual([true, true]);

    const field = { closest: () => null } as unknown as EventTarget;
    const inside = (owner: string) => ({ closest: (s: string) => s.includes(owner) ? {} : null }) as unknown as EventTarget;
    expect([closePaneKeyStep({ target: field }, false), closePaneKeyStep({ target: null }, false), closePaneKeyStep({ target: field, repeat: true }, false)]).toEqual(["run", "run", "ignore"]);
    for (const owner of ["[role='alertdialog']", "[role='dialog']", "[role='menu']", "[role='listbox']", "dialog"]) {
      expect(closePaneKeyStep({ target: inside(owner) }, false)).toBe("pass");
    }
    const suggesting = { closest: () => null, getAttribute: (n: string) => n === "aria-expanded" ? "true" : null } as unknown as EventTarget;
    expect([closePaneKeyStep({ target: suggesting }, false), closePaneKeyStep({ target: field }, true), closePaneKeyStep({ target: field, repeat: true }, true)]).toEqual(["pass", "pass", "pass"]);
  });

  it("switches tabs with bracket defaults and handles workspace conflicts and overrides", () => {
    const bracket = (key: "{" | "}", code: "BracketLeft" | "BracketRight", patch: Partial<ShortcutEventLike> = {}) => keyEvent(key, { code, ...patch });
    for (const id of ["previous-tab", "next-tab", "previous-workspace", "next-workspace"] as const) expect(SHORTCUTS.some((s) => s.id === id)).toBe(true);
    expect([shortcutKeys("previous-tab", {}), shortcutKeys("next-tab", {})]).toEqual([["["], ["]"]]);
    expect([shortcutDisplayKeys("previous-tab", {}), shortcutDisplayKeys("next-tab", {})]).toEqual([["Mod", "Shift", "["], ["Mod", "Shift", "]"]]);
    expect(matchShortcut(bracket("{", "BracketLeft", { metaKey: true }), true)).toBe("previous-tab");
    expect(matchShortcut(bracket("}", "BracketRight", { metaKey: true }), true)).toBe("next-tab");
    expect(matchShortcut(bracket("}", "BracketRight", { ctrlKey: true }), false)).toBe("next-tab");
    expect(matchShortcut(bracket("}", "BracketRight", { ctrlKey: true }), true)).toBeNull();
    expect(matchShortcut(keyEvent("[", { code: "BracketLeft", metaKey: true }), true)).toBe("previous-tab");
    expect(matchShortcut(keyEvent("ArrowLeft", { ctrlKey: true }), false)).toBeNull();
    expect(shortcutConflict("previous-tab", shortcutKeys("previous-tab", {}), {})).toBe(false);
    expect(matchShortcut(bracket("{", "BracketLeft", { metaKey: true }), true, { "previous-tab": null })).toBeNull();

    const conflict = sanitizeShortcutOverrides({ "previous-workspace": "[" }, true);
    expect(matchShortcut(bracket("{", "BracketLeft", { metaKey: true }), true, conflict)).toBe("previous-workspace");
    expect([shortcutConflict("previous-tab", shortcutKeys("previous-tab", {}), conflict), shortcutConflict("previous-tab", shortcutKeys("previous-tab", {}), { "previous-tab": "ArrowLeft" })]).toEqual([true, false]);
    expect([shortcutDisplayKeys("previous-tab", conflict), shortcutDisplayKeys("next-tab", conflict), shortcutDisplayKeys("next-tab", { "next-workspace": "]" })]).toEqual([[], ["Mod", "Shift", "]"], []]);

    const ws = sanitizeShortcutOverrides({ "previous-tab": "ArrowLeft", "next-tab": "ArrowRight", "previous-workspace": "[", "next-workspace": "meta+End" }, true);
    expect(ws).toEqual({ "previous-tab": "ArrowLeft", "next-tab": "ArrowRight", "previous-workspace": "[", "next-workspace": "meta+End" });
    expect(matchShortcut(keyEvent("ArrowLeft", { metaKey: true }), true, ws)).toBe("previous-tab");
    expect(matchShortcut(keyEvent("ArrowRight", { metaKey: true }), true, ws)).toBe("next-tab");
    expect(matchShortcut(bracket("{", "BracketLeft", { metaKey: true }), true, ws)).toBe("previous-workspace");
    expect(matchShortcut(keyEvent("End", { metaKey: true, shiftKey: false }), true, ws)).toBe("next-workspace");
    expect(shortcutDisplayKeys("previous-tab", ws)).toEqual(["Mod", "Shift", "ArrowLeft"]);
    expect(shortcutConflict("next-tab", ["ArrowUp"], ws)).toBe(true);
  });

  it("handles exact-modifier bindings, conflicts, sanitization and display formatting", () => {
    const ctrlK = (patch: Partial<ShortcutEventLike> = {}) => keyEvent("k", { ctrlKey: true, shiftKey: false, ...patch });
    const exact = sanitizeShortcutOverrides({ palette: "ctrl+k", "scroll-up": "meta+PageUp" }, true);
    expect([matchShortcut(ctrlK(), false, exact), matchShortcut(ctrlK({ altKey: true }), false, exact), matchShortcut(ctrlK({ shiftKey: true }), false, exact)]).toEqual(["palette", null, null]);
    expect([matchShortcut(keyEvent("PageUp", { metaKey: true, shiftKey: false }), true, exact), matchShortcut(keyEvent("PageUp", { metaKey: true, shiftKey: true }), true, exact), isAppShortcut(ctrlK(), exact)]).toEqual(["scroll-up", null, true]);

    const nav = sanitizeShortcutOverrides({ "previous-pane": "Home", "next-pane": "meta+End" }, true);
    expect([matchShortcut(keyEvent("Home", { metaKey: true }), true, nav), matchShortcut(keyEvent("End", { metaKey: true, shiftKey: false }), true, nav)]).toEqual(["previous-pane", "next-pane"]);
    expect(shortcutDisplayKeys("previous-pane", nav)).toEqual(["Mod", "Shift", "Home"]);
    expect(matchShortcut(keyEvent("ƒ", { metaKey: true, altKey: true, shiftKey: false, code: "KeyF" }), true, sanitizeShortcutOverrides({ find: "alt+meta+f" }, true))).toBe("find");

    expect([
      shortcutConflict("find", ["ctrl+shift+k"], {}, false),
      shortcutConflict("find", ["shift+meta+k"], {}, true),
      shortcutConflict("find", ["ctrl+shift+k"], {}, true),
      shortcutConflict("find", ["ctrl+k"], { palette: "ctrl+k" }, false),
      shortcutConflict("find", ["k"], { palette: "ctrl+k" }, false),
    ]).toEqual([true, true, false, true, false]);

    expect(sanitizeShortcutOverrides({ palette: "ctrl+k", find: "shift+g", settings: "meta+ctrl+k", "new-tab": "alt+F5", "split-right": "ctrl+alt+shift+meta+," }, true))
      .toEqual({ palette: "ctrl+k", "split-right": "ctrl+alt+shift+meta+," });
    const stored = { palette: "ctrl+t", find: "meta+q", settings: "ctrl+PageUp", "new-tab": "meta+PageUp", "split-right": "ctrl+k", "split-down": null };
    expect(sanitizeShortcutOverrides(stored, false)).toEqual({ "split-right": "ctrl+k", "split-down": null });
    expect(sanitizeShortcutOverrides(stored, true)).toEqual({ palette: "ctrl+t", "new-tab": "meta+PageUp", "split-right": "ctrl+k", "split-down": null });

    expect(bindingDisplayKeys("ctrl+alt+shift+meta+k")).toEqual(["Ctrl", "Alt", "Shift", "Meta", "K"]);
    expect(bindingDisplayKeys("meta+PageUp")).toEqual(["Meta", "PageUp"]);
    expect(bindingDisplayKeys("k")).toEqual(["Mod", "Shift", "K"]);
    expect(shortcutDisplayKeys("palette", { palette: "ctrl+k" })).toEqual(["Ctrl", "K"]);
  });
});
