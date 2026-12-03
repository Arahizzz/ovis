// Copyright (c) The xterm.js authors. MIT License.
// Adapted for Ovis.
import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { CompositionHelper } from "./composition.ts";
import { dispatch, fixture, rect, type EventFields } from "./testDom.test.ts";

const IOS_SAFARI = { platform: "iPhone", userAgent: "AppleWebKit/605.1.15 Safari/605.1.15" };
const MAC_SAFARI = { platform: "MacIntel", userAgent: "AppleWebKit/605.1.15 Version/26.0 Safari/605.1.15" };
const MAC_CHROME = { platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36" };
const LINUX_CHROME = { platform: "Linux x86_64", userAgent: "Chrome/130.0" };
const ANDROID_CHROME = { platform: "Linux armv8l", userAgent: "Mozilla/5.0 (Linux; Android 16) Chrome/133.0.0.0 Mobile Safari/537.36" };

let editors: ReturnType<typeof fixture>[];
beforeEach(() => { editors = []; jest.useFakeTimers(); });
afterEach(() => { for (const e of editors) e.term.dispose(); jest.useRealTimers(); });

function makeFixture(options?: Parameters<typeof fixture>[0]) {
  const e = fixture(options);
  editors.push(e);
  const { textarea } = e.term;
  const emit = (type: string, fields?: EventFields) => dispatch(textarea, type, fields);
  const setValue = (text: string, start = text.length, end = start) => {
    textarea.value = text;
    textarea.selectionStart = start;
    textarea.selectionEnd = end;
  };
  return { ...e, textarea, emit, setValue };
}

function editor(useTerminal = false) {
  const e = makeFixture();
  const { host, term, sent } = e;
  const textarea = useTerminal ? term.textarea : host.screen.ownerDocument.createElement("textarea");
  const view = host.screen.ownerDocument.createElement("div");
  const helper = new CompositionHelper(textarea, view, host, e.platform, (text) => sent.push(text), () => false);
  if (!useTerminal) {
    textarea.addEventListener("compositionstart", () => helper.compositionstart());
    textarea.addEventListener("compositionupdate", (ev) => helper.compositionupdate(ev));
    textarea.addEventListener("compositionend", () => helper.compositionend());
    textarea.addEventListener("keydown", (ev) => { helper.keydown(ev); });
    textarea.addEventListener("beforeinput", (ev: InputEvent) => helper.beforeinput(ev, true));
    textarea.addEventListener("input", (ev: InputEvent) => { helper.input(ev, true); });
  }
  const event = (type: string, fields?: EventFields) => dispatch(textarea, type, fields);
  const value = (text: string) => { textarea.value = text; textarea.selectionStart = textarea.selectionEnd = text.length; };
  const compose = (text: string) => {
    const prefix = textarea.value;
    event("keydown", { keyCode: 229 });
    event("compositionstart");
    let preedit = "";
    for (const ch of text) {
      if (preedit) event("keydown", { keyCode: 229 });
      preedit += ch;
      event("compositionupdate", { data: preedit });
      event("beforeinput", { inputType: "insertCompositionText", data: preedit, isComposing: true });
      value(prefix + preedit);
      event("input", { inputType: "insertCompositionText", data: preedit, isComposing: true });
      jest.runOnlyPendingTimers();
    }
    event("compositionend", { data: text });
    jest.runAllTimers();
  };
  const edit = (next: string, inputType = "insertText", data: string | null = " ") => {
    event("keydown", { keyCode: 229 });
    event("beforeinput", { inputType, data, isComposing: false });
    value(next);
    event("input", { inputType, data, isComposing: false });
    jest.runAllTimers();
  };
  return { sent, textarea, compose, edit, event, value, helper, term };
}

function appleEditor(platform: { platform: string; userAgent: string } = IOS_SAFARI) {
  const e = makeFixture({ platform });
  const edit = (inputType: string, data: string | null, value: string, caret = value.length) => {
    e.emit("beforeinput", { inputType, data, isComposing: false });
    e.setValue(value, caret);
    e.emit("input", { inputType, data, isComposing: false });
  };
  const ipc229 = (key: string, fn: () => void) => {
    e.emit("keydown", { key, keyCode: 229 });
    jest.runAllTimers();
    fn();
    e.emit("keyup", { key, keyCode: 229 });
  };
  return { ...e, edit, ipc229 };
}

describe("terminal mobile composition input", () => {
  it.each(["insertReplacementText", "insertText"])("replaces Gboard's double space without resending the line (%s)", (inputType) => {
    const e = editor();
    e.compose("word"); e.edit("word "); e.compose("word"); e.edit("word word ");
    e.edit("word word. ", inputType, ". ");
    expect(e.sent).toEqual(["word", " ", "word", " ", "\x7f. "]);
    e.compose("next"); e.edit("word word. next "); e.edit("word word. next. ", inputType, ". ");
    expect(e.sent.slice(5)).toEqual(["next", " ", "\x7f. "]);
  });

  it("replaces two already inserted spaces with a period and a space", () => {
    const e = editor();
    e.compose("word word"); e.edit("word word  "); e.edit("word word. ", "insertReplacementText", ". ");
    expect(e.sent).toEqual(["word word", "  ", "\x7f\x7f. "]);
  });

  it("keeps plain appends, unchanged input and a single deletion", () => {
    const e = editor();
    e.compose("word word"); e.edit("word word "); e.edit("word word ");
    e.edit("word word", "deleteContentBackward", null);
    expect(e.sent).toEqual(["word word", " ", "\x7f"]);
  });

  it("replaces a supplementary character without splitting its surrogate pair", () => {
    const e = editor();
    e.compose("word 😀"); e.edit("word 😁", "insertReplacementText", "😁");
    expect(e.sent).toEqual(["word 😀", "\x7f😁"]);
  });

  it("drains adjacent compositions before an interrupting key", () => {
    const e = editor();
    e.event("compositionstart"); e.value("니"); e.event("compositionupdate", { data: "니" });
    jest.runOnlyPendingTimers();
    e.event("compositionend", { data: "니" });
    e.event("compositionstart"); e.value("니다"); e.event("compositionupdate", { data: "다" });
    e.event("compositionend", { data: "다" });
    e.event("keydown", { keyCode: 190 });
    jest.runAllTimers();
    expect(e.sent.join("")).toBe("니다");
  });

  it("forwards an edit before the end as an insertion without deleting other text", () => {
    const e = editor();
    e.compose("abcdef");
    e.textarea.selectionStart = e.textarea.selectionEnd = 3;
    e.event("keydown", { keyCode: 229 });
    e.textarea.value = "abcXdef";
    jest.runAllTimers();
    expect(e.sent).toEqual(["abcdef", "X"]);
  });

  it.each([
    ["Enter", (e: ReturnType<typeof editor>) => e.event("keydown", { keyCode: 13 })],
    ["a paste or blur", (e: ReturnType<typeof editor>) => e.helper.finishReplacement()],
  ] as const)("sends a pending edit before %s clears the textarea", (_name, clear) => {
    const e = editor();
    e.compose("long command"); e.event("keydown", { keyCode: 229 }); e.value("long command.");
    clear(e); e.value(""); jest.runAllTimers();
    expect(e.sent).toEqual(["long command", "."]);
  });

  it("does not deliver a deferred edit after the terminal resets", () => {
    const e = editor();
    e.compose("word word"); e.event("keydown", { keyCode: 229 }); e.value("word word. ");
    e.helper.reset(); jest.runAllTimers();
    expect(e.sent).toEqual(["word word"]);
  });

  // Gboard rewrites the word it sees before the caret, and the fallback sends that as DELs at the
  // shell cursor. A key that moved the cursor must leave none of the text before it there (#2836).
  const rewriteWord = (e: ReturnType<typeof editor>, word: string) =>
    e.edit(e.textarea.value.replace(/\S*$/, word), "insertReplacementText", word);

  it.each([
    ["ArrowLeft", { key: "ArrowLeft", keyCode: 37 }, "\x1b[D"],
    ["Home", { key: "Home", keyCode: 36 }, "\x1b[H"],
    ["Tab", { key: "Tab", keyCode: 9 }, "\t"],
    ["Escape", { key: "Escape", keyCode: 27 }, "\x1b"],
    ["Ctrl+A", { key: "a", keyCode: 65, ctrlKey: true }, "\x01"],
    ["Alt+B", { key: "b", keyCode: 66, altKey: true }, "\x1bb"],
  ] as const)("deletes nothing the user did not edit after %s moves the shell cursor", (_name, key, sends) => {
    const e = editor(true);
    e.compose("abcdef"); e.event("keydown", key); rewriteWord(e, "X");
    expect(e.sent).toEqual(["abcdef", sends, "X"]);
  });

  it("deletes nothing the user did not edit after the embedder's input moves the shell cursor", () => {
    const e = editor(true);
    e.compose("abcdef"); e.term.input("\x1b[D"); rewriteWord(e, "X");
    expect(e.sent).toEqual(["abcdef", "\x1b[D", "X"]);
  });

  it("leaves a just finished composition to its own send after the embedder's input", () => {
    const e = editor(true);
    e.event("compositionstart"); e.value("abc"); e.event("compositionupdate", { data: "abc" });
    e.event("compositionend", { data: "abc" });
    e.term.input("\x1b[D");
    expect(e.sent).toEqual(["\x1b[D"]);
    jest.runAllTimers();
    expect(e.sent).toEqual(["\x1b[D", "abc"]);
  });
});

it("keeps the text typed before a Firefox preedit from scrolling the helper textarea", () => {
  const e = makeFixture({ platform: { platform: "Win32", userAgent: "Firefox/159.0" }, cursor: { x: 12, y: 3 }, cell: { width: 9, height: 17 } });
  const { textarea } = e;
  Object.defineProperties(textarea, {
    clientWidth: { get: () => Math.round(parseFloat(textarea.style.width || "0")) },
    scrollWidth: { get: () => Math.max(textarea.clientWidth, textarea.value.length * 8) },
  });
  e.view.getBoundingClientRect = () => rect((e.view.textContent?.length ?? 0) * 9, 17);
  textarea.value = "ni hao shi ";
  e.emit("compositionstart"); e.emit("compositionupdate", { data: "jie" });
  textarea.value += "jie";
  jest.runOnlyPendingTimers();
  expect(textarea.scrollWidth).toBe(textarea.clientWidth);
  expect(parseFloat(textarea.style.left) + parseFloat(textarea.style.width)).toBe(12 * 9 + 3 * 9);
  expect(textarea.style.top).toBe(3 * 17 + "px");
});

it("iPad WKWebView commits the corrected Hangul preedit before Enter, not the individual jamo", () => {
  const { emit, sent, edit } = appleEditor({ platform: "iPad", userAgent: "Mozilla/5.0 AppleWebKit/605.1.15" });
  emit("keydown", { key: "ㅎ", keyCode: 12622 }); emit("keypress", { key: "ㅎ", charCode: 12622 });
  edit("insertText", "ㅎ", "ㅎ"); emit("keyup", { key: "ㅎ", keyCode: 12622 });
  emit("keydown", { key: "ㅏ", keyCode: 12623 });
  edit("deleteContentBackward", null, ""); edit("insertText", "하", "하");
  expect(sent).toEqual([]);
  emit("keydown", { key: "Enter", keyCode: 13 });
  expect(sent).toEqual(["하", "\r"]);
});

it("Safari consumes the late Backspace for an already applied deletion from a Hangul preedit", () => {
  const { emit, sent, edit } = appleEditor(MAC_SAFARI);
  edit("insertText", "한", "한");
  emit("keydown", { keyCode: 229 }); emit("keyup", { keyCode: 229 });
  edit("deleteContentBackward", null, "하");
  expect(emit("keydown", { key: "Backspace", keyCode: 8 }).defaultPrevented).toBe(true);
  emit("keydown", { key: "Enter", keyCode: 13 });
  expect(sent).toEqual(["하", "\r"]);
});

it("Safari sends only the corrected dictation hypothesis before pasting", () => {
  const { term, sent, edit } = appleEditor();
  edit("insertReplacementText", "thi", "thi");
  edit("insertReplacementText", "this is", "this is");
  expect(sent).toEqual([]);
  term.paste(" pasted");
  expect(sent).toEqual(["this is", " pasted"]);
});

it.each([true, false])("holds an iOS whole-string key until a matching insertion or keyup (insertion: %s)", (matchingInsertion) => {
  const { term, emit, sent, edit } = appleEditor();
  const text = "😀 translated phrase";
  const keys: string[] = [];
  term.onKey(({ key }) => keys.push(key));
  emit("keydown", { key: text }); emit("keypress", { key: text, charCode: 0x1f600 });
  expect(sent).toEqual([]);
  if (matchingInsertion) edit("insertText", text, text);
  emit("keyup", { key: text });
  const expected = [matchingInsertion ? text : "😀"];
  expect(sent).toEqual(expected);
  expect(keys).toEqual(expected);
});

it("Linux defers a candidate digit and sends input once, with or without keypress", () => {
  const { emit, sent } = makeFixture({ platform: LINUX_CHROME });
  emit("keydown", { key: "1", keyCode: 49 });
  expect(sent).toEqual([]);
  emit("input", { inputType: "insertText", data: "你" }); emit("keyup", { key: "1", keyCode: 49 });
  emit("keydown", { key: "2", keyCode: 50 }); emit("keypress", { key: "好", charCode: 22909 });
  emit("input", { inputType: "insertText", data: "好" });
  expect(sent).toEqual(["你", "好"]);
});

// Recorded on macOS 27, Chrome 158, Pinyin - Simplified (#5122): the second " of “” keeps the key's own
// character in keydown, and only its keypress and insertion carry the input method's. A plain layout's comma
// has the same shape with its own character throughout.
it.each([['"', 222, "”"], [",", 188, ","]] as const)("sends the character a macOS input method put in for a key once: %s as %s", (key, keyCode, text) => {
  const { emit, setValue, sent, textarea } = makeFixture({ platform: MAC_CHROME });
  const shiftKey = key === '"';
  if (!emit("keydown", { key, keyCode, shiftKey }).defaultPrevented
    && !emit("keypress", { key, charCode: text.charCodeAt(0), shiftKey }).defaultPrevented) {
    emit("beforeinput", { inputType: "insertText", data: text });
    setValue(text);
    emit("input", { inputType: "insertText", data: text });
  }
  emit("keyup", { key, keyCode, shiftKey });
  jest.runAllTimers();
  expect(sent).toEqual([text]);
  expect(textarea.value).toBe("");
});

// Recorded on macOS 27, Chrome 158 (#5122): an input method that pairs symbols commits （） for ( and puts the caret between
// them with no key of its own (Chrome's second keydown carries the move, only selectionchange shows it). Then Pinyin
// composes 你好 in the pair and its comma goes out from its keypress. Main sent （）好），.
function pairedEditor(applicationCursorKeys = false) {
  const e = makeFixture({ platform: MAC_CHROME });
  e.modes.applicationCursorKeys = applicationCursorKeys;
  const { textarea, emit, setValue } = e;
  const pair = () => {
    const head = textarea.value.substring(0, textarea.selectionStart);
    const paired = head + "（）" + textarea.value.substring(textarea.selectionEnd);
    emit("keydown", { key: "Shift", keyCode: 16, shiftKey: true });
    emit("keydown", { key: "(", keyCode: 229, shiftKey: true });
    emit("beforeinput", { inputType: "insertText", data: "（）" });
    setValue(paired, head.length + 2);
    emit("input", { inputType: "insertText", data: "（）" });
    emit("keyup", { key: "(", keyCode: 57, shiftKey: true });
    if (!emit("keydown", { key: "(", keyCode: 57, shiftKey: true }).defaultPrevented) setValue(paired, head.length + 1);
    emit("selectionchange");
    emit("keyup", { key: "(", keyCode: 57, shiftKey: true });
    emit("keyup", { key: "Shift", keyCode: 16 });
    jest.runAllTimers();
  };
  const compose = (keys: string, text: string) => {
    const head = textarea.value.substring(0, textarea.selectionStart);
    const tail = textarea.value.substring(textarea.selectionEnd);
    emit("keydown", { key: keys[0], keyCode: 229 });
    emit("compositionstart");
    for (const preedit of [...[...keys].map((_, i) => keys.slice(0, i + 1)), text]) {
      emit("compositionupdate", { data: preedit });
      emit("beforeinput", { inputType: "insertCompositionText", data: preedit, isComposing: true });
      setValue(head + preedit + tail, head.length + preedit.length);
      emit("input", { inputType: "insertCompositionText", data: preedit, isComposing: true });
      emit("selectionchange");
      jest.runOnlyPendingTimers();
    }
    emit("compositionend", { data: text }); emit("selectionchange"); jest.runAllTimers();
  };
  const comma = () => {
    if (!emit("keydown", { key: "，", keyCode: 188 }).defaultPrevented
      && !emit("keypress", { key: "，", charCode: 0xff0c }).defaultPrevented) {
      setValue(textarea.value.substring(0, textarea.selectionStart) + "，" + textarea.value.substring(textarea.selectionEnd), textarea.selectionStart + 1);
      emit("input", { inputType: "insertText", data: "，" });
    }
    emit("keyup", { key: "，", keyCode: 188 }); jest.runAllTimers();
  };
  return { ...e, pair, compose, comma };
}

it("moves the pty cursor into a pair an input method put the caret in, and types there", () => {
  const e = pairedEditor();
  e.pair(); e.compose("nihao", "你好"); e.comma();
  expect(e.sent).toEqual(["（）", "\x1b[D", "你好", "，"]);
  const app = pairedEditor(true);
  app.pair(); app.pair();
  expect(app.sent).toEqual(["（）", "\x1bOD", "（）", "\x1bOD"]);
});

it("sends a caret moved forward over the closing symbol as a right arrow, and a longer move one arrow at a time", () => {
  const e = pairedEditor();
  e.pair();
  e.setValue("（）", 2); e.emit("selectionchange");
  e.setValue("（）", 0); e.emit("selectionchange");
  expect(e.sent).toEqual(["（）", "\x1b[D", "\x1b[C", "\x1b[D", "\x1b[D"]);
});

it("moves the pty cursor for a pair committed with the caret already between, before a composition that begins there", () => {
  const e = pairedEditor();
  e.emit("keydown", { key: "(", keyCode: 229 });
  e.emit("beforeinput", { inputType: "insertText", data: "（）" });
  e.setValue("（）", 1);
  e.emit("input", { inputType: "insertText", data: "（）" });
  e.emit("keyup", { key: "(", keyCode: 57 });
  jest.runAllTimers();
  e.compose("nihao", "你好");
  expect(e.sent).toEqual(["（）", "\x1b[D", "你好"]);
});

it("sends no move for a caret a shortcut moves over composed text (Cmd+Left)", () => {
  const e = pairedEditor();
  e.compose("nihao", "你好");
  if (!e.emit("keydown", { key: "ArrowLeft", keyCode: 37, metaKey: true }).defaultPrevented) e.setValue("你好", 0);
  e.emit("selectionchange");
  expect(e.sent).toEqual(["你好"]);
});

it("Safari measures a key's still open 229 edit from the caret the input method moved", () => {
  const { emit, sent, edit, textarea } = appleEditor(MAC_SAFARI);
  emit("keydown", { keyCode: 229 });
  edit("insertText", "（）", "（）", 2);
  textarea.selectionStart = textarea.selectionEnd = 1;
  emit("selectionchange");
  edit("insertText", "x", "（x）", 2);
  emit("keyup", { keyCode: 229 });
  jest.runAllTimers();
  expect(sent).toEqual(["（）", "\x1b[D", "x"]);
});

it("sends no move for a caret over text no edit put in the textarea", () => {
  const e = pairedEditor();
  e.setValue(" ", 1); e.emit("selectionchange");
  e.setValue(" ", 0); e.emit("selectionchange");
  e.emit("beforeinput", { inputType: "insertText", data: "x" });
  e.setValue(" x", 2); e.emit("input", { inputType: "insertText", data: "x" });
  e.setValue(" x", 0); e.emit("selectionchange");
  expect(e.sent).toEqual(["x"]);
  e.sent.length = 0; e.setValue(""); e.pair();
  e.textarea.value = "copied"; e.emit("selectionchange");
  e.setValue("copied", 0); e.emit("selectionchange");
  expect(e.sent).toEqual(["（）", "\x1b[D"]);
});

it("Linux sends a multi-character candidate picked before the keyup of a punctuation key", () => {
  const { emit, sent } = makeFixture({ platform: LINUX_CHROME });
  emit("keydown", { key: ".", keyCode: 190 }); emit("keypress", { key: ".", charCode: 46 });
  emit("keydown", { key: "3", keyCode: 51 }); emit("input", { inputType: "insertText", data: "的地" });
  emit("keyup", { key: ".", keyCode: 190 }); emit("keyup", { key: "3", keyCode: 51 });
  expect(sent).toEqual([".", "的地"]);
});

it("clamps the textarea to the visible screen and aligns the clipped preedit to its end", () => {
  const e = makeFixture({ cursor: { x: 12, y: 4 } });
  e.view.getBoundingClientRect = () => rect(300, 14);
  e.term.setTextAreaViewportBounds({ left: 20, top: 0, right: 90, bottom: 42 });
  expect([e.textarea.style.left, e.textarea.style.top, e.textarea.style.width]).toEqual(["80px", "28px", "10px"]);
  e.emit("compositionstart"); e.emit("compositionupdate", { data: "a long provisional phrase" });
  expect([e.view.style.left, e.view.style.top, e.view.style.maxWidth, e.view.style.display, e.view.style.justifyContent])
    .toEqual(["20px", "28px", "70px", "flex", "flex-end"]);
});

it("disposal discards a commit deferred by compositionend", () => {
  const e = makeFixture();
  e.emit("compositionstart"); e.emit("compositionupdate", { data: "abc" });
  e.textarea.value = "abc"; e.emit("compositionend", { data: "abc" });
  e.term.dispose(); jest.runAllTimers();
  expect(e.sent).toEqual([]);
});

describe("iOS third-party keyboard IPC-delayed keyCode 229 input", () => {
  it("delivers insertText that arrives in a later IPC turn after keydown(229) and setTimeout(0)", () => {
    const { textarea, sent, edit, ipc229 } = appleEditor();
    ipc229("你好", () => { expect(sent).toEqual([]); edit("insertText", "你好", "你好"); });
    jest.runAllTimers();
    expect(sent).toEqual(["你好"]);
    ipc229("/", () => edit("insertText", "/", "你好/"));
    expect(sent).toEqual(["你好", "/"]);
    expect(textarea.value).toBe("你好/");
  });

  it("delivers delayed suffix replacement edits with code-point DEL diffs instead of hijacking them as dictation", () => {
    const { sent, edit, ipc229 } = appleEditor();
    ipc229("hi ", () => edit("insertText", "hi ", "hi "));
    ipc229(". ", () => edit("insertReplacementText", ". ", "hi. "));
    expect(sent).toEqual(["hi ", "\x7f. "]);
  });

  it("forwards every edit of one keydown(229): a delete then an insertion", () => {
    const { sent, edit, ipc229 } = appleEditor();
    ipc229("hi ", () => edit("insertText", "hi ", "hi "));
    ipc229(" ", () => { edit("deleteContentBackward", null, "hi"); edit("insertText", ". ", "hi. "); });
    jest.runAllTimers();
    expect(sent).toEqual(["hi ", "\x7f", ". "]);
  });

  it("delivers overlapping rapid keydown(229) bursts without dropping or duplicating trailing chunks", () => {
    const { emit, sent, edit } = appleEditor();
    emit("keydown", { key: "今天", keyCode: 229 }); emit("keydown", { key: "天气", keyCode: 229 });
    jest.runAllTimers();
    edit("insertText", "今天", "今天"); emit("keyup", { key: "今天", keyCode: 229 });
    edit("insertText", "天气", "今天天气"); emit("keyup", { key: "天气", keyCode: 229 });
    jest.runAllTimers();
    expect(sent).toEqual(["今天", "天气"]);
  });

  it("sends CR and clears textarea on delayed insertLineBreak after keydown(229)", () => {
    const { textarea, sent, edit, ipc229 } = appleEditor();
    ipc229("ls", () => edit("insertText", "ls", "ls"));
    ipc229("Enter", () => edit("insertLineBreak", null, "ls\n"));
    expect(sent).toEqual(["ls", "\r"]);
    expect(textarea.value).toBe("");
  });

  it("clears an unused keydown(229) on keyup so later Apple dictation still buffers normally", () => {
    const { term, sent, edit, ipc229 } = appleEditor();
    ipc229("Process", () => {});
    edit("insertReplacementText", "thi", "thi"); edit("insertReplacementText", "this is", "this is");
    expect(sent).toEqual([]);
    term.paste("!");
    expect(sent).toEqual(["this is", "!"]);
  });

  it.each([
    ["whole-string", "你好", 20320, true],
    ["whole-string", "你好", 20320, false],
    ["one-character", "/", 47, true],
    ["one-character", "/", 47, false],
  ] as const)("sends a %s keypress after keydown(229) once (delayed: %s)", (_label, key, charCode, delayed) => {
    const { emit, sent, edit } = appleEditor();
    emit("keydown", { key, keyCode: 229 });
    if (delayed) jest.runAllTimers();
    emit("keypress", { key, charCode });
    edit("insertText", key, key);
    emit("keyup", { key, keyCode: 229 });
    jest.runAllTimers();
    expect(sent).toEqual([key]);
  });

  it.each([0, 1])("buffers Apple dictation after keydown(229)s whose keyups were lost (keyups: %i of 3)", (keyups) => {
    const { term, emit, sent, edit } = appleEditor();
    for (let i = 0; i < 3; i++) emit("keydown", { key: "x", keyCode: 229 });
    jest.runAllTimers();
    edit("insertText", "x", "x");
    for (let i = 0; i < keyups; i++) emit("keyup", { key: "x", keyCode: 229 });
    jest.runAllTimers();
    expect(sent).toEqual(["x"]);
    jest.advanceTimersByTime(3000);
    edit("insertReplacementText", "thi", "xthi"); edit("insertReplacementText", "this", "xthis");
    expect(sent).toEqual(["x"]);
    term.paste("!");
    expect(sent).toEqual(["x", "this", "!"]);
  });

  it("does not double-send when input arrives synchronously before setTimeout(0)", () => {
    const { emit, sent, edit } = appleEditor();
    emit("keydown", { key: "ok", keyCode: 229 }); edit("insertText", "ok", "ok");
    emit("keyup", { key: "ok", keyCode: 229 }); jest.runAllTimers();
    expect(sent).toEqual(["ok"]);
  });
});

describe("a key-bar key over a composition (commitNow, flushCommits, markCompositionSent)", () => {
  function preedit(e: ReturnType<typeof editor>, text: string) {
    const prefix = e.textarea.value;
    e.event("keydown", { keyCode: 229 }); e.event("compositionstart"); e.event("compositionupdate", { data: text });
    e.value(prefix + text);
    e.event("input", { inputType: "insertCompositionText", data: text, isComposing: true });
  }

  it("sends the whole preedit once, before the key, even before the update's timer ran, and not again at its end", () => {
    const e = editor();
    preedit(e, "가나"); e.helper.commitNow(); e.sent.push("<key>");
    e.event("compositionend", { data: "가나" }); jest.runAllTimers();
    expect(e.sent).toEqual(["가나", "<key>"]);
  });

  it("sends a commit the input method ended but whose deferred send has not run yet, before the key", () => {
    const e = editor();
    preedit(e, "가"); e.event("compositionend", { data: "가" }); e.helper.commitNow(); e.sent.push("<key>");
    jest.runAllTimers();
    expect(e.sent).toEqual(["가", "<key>"]);
  });

  it("counts a composed letter as sent, keeps the commit before it, and sends what is composed after it", () => {
    const e = editor();
    preedit(e, "가"); e.event("compositionend", { data: "가" });
    preedit(e, "c");
    expect(e.helper.unsentComposition()).toBe("c");
    e.helper.flushCommits(); e.sent.push("<chord>"); e.helper.markCompositionSent();
    e.event("compositionupdate", { data: "cd" }); e.value("가cd");
    e.event("compositionend", { data: "cd" }); jest.runAllTimers();
    expect(e.sent).toEqual(["가", "<chord>", "d"]);
    expect(e.helper.unsentComposition()).toBe("");
  });
});

// Samsung Keyboard types each Latin letter as keydown(229) and insertText (its on-device trace in stablyai/orca#50460)
// and composes the word before the caret again, on space or for a suggestion. Android's setComposingRegion reaches
// Blink as a compositionstart with no data and an update naming the word (SetCompositionFromExistingText); a
// composition over a selected range (Chrome 133 on Android 16, Input.imeSetComposition) starts with it selected.
describe("a composition an Android keyboard starts on the word it already let out", () => {
  function samsung() {
    const e = makeFixture({ platform: ANDROID_CHROME });
    const letter = (data: string) => {
      e.emit("keydown", { key: "Unidentified", keyCode: 229 });
      e.emit("beforeinput", { inputType: "insertText", data });
      e.setValue(e.textarea.value + data);
      e.emit("input", { inputType: "insertText", data });
      e.emit("keyup", { key: "Unidentified", keyCode: 229 });
      jest.runAllTimers();
    };
    const recompose = (word: string, edits: string[], shape: "region" | "selected", end = true) => {
      const head = e.textarea.value.slice(0, e.textarea.value.length - word.length);
      const drawn: string[] = [];
      if (shape === "selected") {
        e.setValue(e.textarea.value, head.length, e.textarea.value.length);
        e.emit("compositionstart", { data: word });
      } else {
        e.emit("compositionstart", { data: "" });
        if (word) { e.emit("compositionupdate", { data: word }); drawn.push(e.view.textContent ?? ""); }
      }
      for (const data of edits) {
        e.setValue(e.textarea.value, head.length, e.textarea.value.length);
        e.emit("compositionupdate", { data });
        e.emit("beforeinput", { inputType: "insertCompositionText", data, isComposing: true });
        e.setValue(head + data);
        e.emit("input", { inputType: "insertCompositionText", data, isComposing: true });
        drawn.push(e.view.textContent ?? "");
        jest.runOnlyPendingTimers();
      }
      if (end) e.emit("compositionend", { data: edits.at(-1) ?? word });
      return drawn;
    };
    return { e, letter, recompose };
  }

  it.each(["region", "selected"] as const)("draws and sends only what follows the word, when Korean goes on from an English word (%s)", (shape) => {
    const { e, letter, recompose } = samsung();
    for (const ch of "hello") letter(ch);
    const drawn = recompose("hello", ["hello\u314e", "hello\ud558", "hello\ud55c"], shape);
    letter(" ");
    expect(drawn.filter(Boolean)).toEqual(["\u314e", "\ud558", "\ud55c"]);
    expect(e.sent.join("")).toBe("hello\ud55c ");
  });

  it("draws and sends nothing for the word checked again on space, nor DELs for a suggestion that changed it", () => {
    const { e, letter, recompose } = samsung();
    for (const ch of "helo") letter(ch);
    expect(recompose("helo", [], "region")).toEqual([""]);
    jest.runAllTimers();
    expect(recompose("helo", ["hello"], "region")).toEqual(["", ""]);
    letter(" ");
    expect(e.sent.join("")).toBe("helo ");
  });

  it("sends what follows the word once when a key-bar key commits it before the keyboard does", () => {
    const { e, letter, recompose } = samsung();
    for (const ch of "hello") letter(ch);
    recompose("hello", ["hello\ud55c"], "region", false);
    e.term.commitComposition();
    expect(e.sent.join("")).toBe("hello\ud55c");
    e.emit("compositionend", { data: "hello\ud55c" }); jest.runAllTimers();
    expect(e.sent.join("")).toBe("hello\ud55c");
  });

  it("takes nothing over from a right-click's selection, which the pty never got", () => {
    const { e } = samsung();
    Object.assign(e.host, { selectionText: () => "status" });
    dispatch(e.host.element, "contextmenu", { button: 2 });
    e.textarea.selectionStart = 0; e.textarea.selectionEnd = e.textarea.value.length;
    e.emit("compositionstart", { data: "status" }); e.emit("compositionupdate", { data: "status!" });
    e.emit("beforeinput", { inputType: "insertCompositionText", data: "status!", isComposing: true });
    expect(e.view.textContent).toBe("status!");
  });

  it("sends a word whose commit is still deferred before a composition takes it over", () => {
    const { e, recompose } = samsung();
    recompose("", ["\ud55c", "\ud55c\uae00"], "region");
    recompose("\ud55c\uae00", ["\ud55c\uae00\u314e"], "region");
    jest.runAllTimers();
    expect(e.sent.join("")).toBe("\ud55c\uae00\u314e");
  });

  it("leaves a composition begun where an emptied one began to its own commit", () => {
    const { e, recompose } = samsung();
    recompose("", ["\u314e", ""], "region"); recompose("", ["x", "y"], "region");
    jest.runAllTimers();
    expect(e.sent).toEqual(["y"]);
  });
});
