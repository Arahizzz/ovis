import { afterEach, beforeEach, expect, it, jest, mock, spyOn } from "bun:test";
import { act } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { memoryStorage, stubProperties } from "../lib/test-helpers.ts";
import { Composer, type ComposerProps } from "./Composer.tsx";
import * as settingsModule from "../lib/settings.ts";
import * as commandsModule from "../lib/usePaneCommands.ts";
import * as usageModule from "../lib/usage.ts";
import * as voiceModule from "./VoiceInput.tsx";
import * as facesModule from "../lib/fontFaces.ts";
import { composerDrafts, onDraftStorage } from "../lib/composerDraft.ts";
import { paneLifetimes } from "../lib/paneLifetime.ts";

// #3216: a pasted or picked file's path goes where the paste or pick was made, however the text changes while it uploads
const pane = "upload-place-pane", draftKey = `ovis:composer-draft:${pane}`;
const uploads = new Map<string, { resolve: (path: string) => void; reject: (error: unknown) => void }>();
const path = (name: string) => `/tmp/proj/.ovis/${name}-20261116-101010-0123abcd.png`;
let page: Page;
let props: ComposerProps;

beforeEach(() => {
  page = openPage("https://ovis.test/");
  stubProperties(page.window.navigator, { languages: ["en"], userAgent: "test", maxTouchPoints: 0 });
  page.stubGlobals({
    requestAnimationFrame: (frame: FrameRequestCallback) => { frame(0); return 1; },
    cancelAnimationFrame: () => {},
    ResizeObserver: page.window.ResizeObserver,
  });
  const storage = memoryStorage();
  spyOn(paneLifetimes.paneStorage, "getItem").mockImplementation((k) => storage.getItem(k));
  spyOn(paneLifetimes.paneStorage, "setItem").mockImplementation((k, v) => { storage.setItem(k, v); });
  spyOn(paneLifetimes.paneStorage, "removeItem").mockImplementation((k) => { storage.removeItem(k); });
  spyOn(settingsModule, "useSettings").mockImplementation(() => ({ settings: { ...settingsModule.DEFAULT_SETTINGS, showUsage: false }, resolvedLanguage: "en" }) as ReturnType<typeof settingsModule.useSettings>);
  spyOn(commandsModule, "usePaneCommands").mockReturnValue([]);
  spyOn(usageModule, "useUsage").mockReturnValue({ report: null } as ReturnType<typeof usageModule.useUsage>);
  spyOn(facesModule, "useFacesArrived").mockReturnValue(0);
  spyOn(voiceModule, "useDictation").mockReturnValue({ shown: false, voice: { state: "idle" }, forget() {} } as unknown as ReturnType<typeof voiceModule.useDictation>);
  composerDrafts.set(draftKey, "", "replace");
});

afterEach(async () => {
  await page.close();
  composerDrafts.set(draftKey, "", "replace");
  mock.restore();
  uploads.clear();
});

async function open(restored: string | null = null, onSend: ComposerProps["onSend"] = () => true) {
  await page.render(null);
  composerDrafts.set(draftKey, "", "replace");
  uploads.clear();
  props = {
    paneId: pane, agent: "claude", agentStatus: "idle", connected: true, autoFocus: false, onSend, onAbort() {},
    onUploadImage: (file) => new Promise<string>((resolve, reject) => { uploads.set(file.name.replace(/\.png$/u, ""), { resolve, reject }); }),
  };
  await page.render(<Composer {...props} restored={restored} />);
}

const box = () => page.one<HTMLTextAreaElement>('textarea[aria-label="Message"]');
const png = (name: string) => new File([new Uint8Array([1])], `${name}.png`, { type: "image/png" });
const tiles = () => page.container.querySelectorAll<HTMLElement>(".composer-attachment");
const badges = () => [...tiles()].map((t) => t.className.slice("composer-attachment is-".length));
const announced = () => [...page.container.querySelectorAll('[aria-live="polite"] span')].map((s) => s.textContent).join("");
const hint = () => page.container.querySelector(".composer-status-hint")?.getAttribute("title") ?? "";
const sendOff = () => page.one<HTMLButtonElement>('button[aria-label="Send message"]').disabled;
const button = (name: string) => {
  const found = [...page.container.querySelectorAll<HTMLButtonElement>("button")].find((i) => i.getAttribute("aria-label") === name || i.textContent === name);
  if (!found) throw new Error(`No button named ${name}`);
  return found;
};
const press = (name: string) => act(async () => { button(name).click(); });
const send = () => press("Send message");
const remove = (name = "shot") => press(`Remove ${name}.png`);

async function type(value: string, caret = value.length) {
  await act(async () => {
    const field = box();
    field.value = value;
    field.setSelectionRange(caret, caret);
    field.dispatchEvent(new page.window.Event("input", { bubbles: true }) as unknown as Event);
  });
}
async function select(start: number, end = start) {
  await act(async () => {
    const field = box();
    field.focus();
    field.setSelectionRange(start, end);
    field.dispatchEvent(new page.window.KeyboardEvent("keyup", { bubbles: true, key: "ArrowRight" }) as unknown as Event);
  });
}
const writeElsewhere = (value: string) => act(async () => { composerDrafts.set(draftKey, value, "replace"); });
const writeInOtherTab = (...values: string[]) => act(async () => {
  for (const value of values) paneLifetimes.paneStorage.setItem(draftKey, value);
  composerDrafts.refresh(draftKey);
});

async function compose(phase: "start" | "end") {
  if (phase === "end") jest.useFakeTimers();
  try {
    await act(async () => {
      const field = box();
      field.dispatchEvent(new page.window.CompositionEvent(`composition${phase}`, { bubbles: true }) as unknown as Event);
      const key = phase === "start" ? { type: "keydown", key: "Process", keyCode: 229 } : { type: "keyup", key: "Enter", keyCode: 13 };
      field.dispatchEvent(new page.window.KeyboardEvent(key.type, { ...key, bubbles: true }) as unknown as Event);
      if (phase === "end") jest.runOnlyPendingTimers();
    });
  } finally {
    if (phase === "end") jest.useRealTimers();
  }
}

async function pasteFiles(...names: string[]) {
  const event = new page.window.Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { getData: () => "", items: names.map((n) => ({ kind: "file", getAsFile: () => png(n) })) } });
  await act(async () => { box().dispatchEvent(event as unknown as Event); });
}
const paste = async (at: number, ...names: string[]) => { box().setSelectionRange(at, at); await pasteFiles(...names); };
async function pick(at: number, ...names: string[]) {
  box().setSelectionRange(at, at);
  const input = page.one<HTMLInputElement>('input[type="file"]');
  Object.defineProperty(input, "files", { configurable: true, value: names.map(png) });
  await act(async () => { input.dispatchEvent(new page.window.Event("change", { bubbles: true }) as unknown as Event); });
}
const pendingUpload = (name: string) => { const p = uploads.get(name); if (!p) throw new Error(`No pending upload named ${name}`); return p; };
const finish = (name: string) => act(async () => { pendingUpload(name).resolve(path(name)); });
const failUpload = (name: string) => act(async () => { pendingUpload(name).reject(new Error("offline")); });
const expectDetached = (expectedText: string) => {
  expect([box().value, tiles().length, announced(), hint(), sendOff()]).toEqual([expectedText, 0, "shot.png detached from the message", "", expectedText.length === 0]);
};
const place = async (initial: string, at: number, how: "paste" | "pick" = "paste", ...names: string[]) => {
  await open();
  if (initial) await type(initial, at);
  await (how === "paste" ? paste : pick)(at, ...(names.length ? names : ["shot"]));
};

it.each([
  ["another tab clears the draft", "old question", 4, "paste", () => act(async () => { paneLifetimes.paneStorage.removeItem(draftKey); onDraftStorage(draftKey); }), ""],
  ["draft is cleared elsewhere and retyped", "before after", 7, "paste", async () => { expect(tiles().length).toBe(1); await writeElsewhere(""); await type("new draft"); }, "new draft"],
  ["another tab replaces a shared-prefix draft", "hello world", 11, "paste", () => writeElsewhere("hello other"), "hello other"],
  ["a dropped file's draft is replaced elsewhere", "hello", 5, "drop", () => writeElsewhere("other"), "other"],
  ["another tab rewrites starting with the old text", "hello", 5, "paste", () => writeInOtherTab("", "hello, a new unrelated question"), "hello, a new unrelated question"],
  ["another tab clears and retypes the same text", "hello", 5, "paste", () => act(async () => { paneLifetimes.paneStorage.removeItem(draftKey); paneLifetimes.paneStorage.setItem(draftKey, "hello"); onDraftStorage(draftKey); onDraftStorage(draftKey); }), "hello"],
  ["another tab replaces the draft with a lone /command", "hello", 5, "paste", () => writeInOtherTab("/help"), "/help"],
] as const)("detaches an in-flight upload when %s", async (_name, initial, at, how, replace, expected) => {
  await open();
  await type(initial, at);
  if (how === "drop") {
    const drop = new page.window.Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", { value: { files: [png("shot")] } });
    await act(async () => { page.one(".composer-surface").dispatchEvent(drop as unknown as Event); });
  } else {
    await paste(at, "shot");
  }
  await replace();
  await finish("shot");
  expectDetached(expected);
  expect(badges()).toEqual([]);
});

it.each([
  ["when a selection moves a batch and the second finishes first", "before after", 7, [3, 10] as const, ["two", "one"] as const, `@${path("one")} @${path("two")} before after`],
  ["however their uploads finish", "look at these please", 14, null, ["two", "one"] as const, `look at these @${path("one")} @${path("two")} please`],
  ["inside a leading slash command", "/review the menu", 3, null, ["one", "two"] as const, `/review @${path("one")} @${path("two")} the menu`],
] as const)("keeps pick order %s", async (_name, initial, at, range, order, expected) => {
  await place(initial, at, "pick", "one", "two");
  if (range) await select(range[0], range[1]);
  for (const name of order) await finish(name);
  expect(box().value).toBe(expected);
});

it.each([
  ["pasted before a Korean IME composition", async () => { await type("before after", 7); await paste(7, "shot"); await compose("start"); await type("before ㅎafter", 8); await type("before 하after", 8); await finish("shot"); await type("before 한after", 8); expect(box().value).toBe("before 한after"); await compose("end"); }, `before @${path("shot")} 한after`],
  ["pasted during a Korean composition in an empty box", async () => { await compose("start"); await type("ㅎ", 1); await paste(1, "shot"); await type("하", 1); await type("한", 1); await finish("shot"); await compose("end"); }, `@${path("shot")} 한`],
  ["picked during an IME composition after text", async () => { await type("abc ", 4); await compose("start"); await type("abc ㅎ", 5); await pick(5, "shot"); await type("abc 한", 5); await finish("shot"); await compose("end"); }, `abc @${path("shot")} 한`],
  ["picked during a Chromium IME commit in an empty box", async () => { await compose("start"); await type("한", 1); await pick(1, "shot"); await finish("shot"); box().setSelectionRange(0, 1); await type("", 0); await type("한", 1); await compose("end"); }, `@${path("shot")} 한`],
] as const)("waits for IME composition and places the path before the syllable when %s", async (_name, run, expected) => {
  await open();
  await run();
  expect([box().value, badges()]).toEqual([expected, ["ready"]]);
});

it.each([
  ["draft typed over whole", "before after", 7, async () => { await select(0, 12); await type("b", 1); await type("brand new after"); }, `@${path("shot")} brand new after`],
  ["draft backspaced empty then retyped", "hi", 2, async () => { await type("h", 1); await type("", 0); await type("look at this"); }, `@${path("shot")} look at this`],
  ["selection ending at the place typed over", "fix this bug", 8, async () => { await select(4, 8); await type("fix t bug", 5); await type("fix that bug", 8); }, `fix @${path("shot")} that bug`],
  ["word typed on straight from where it was pasted", "scree", 5, async () => { await type("screen", 6); await type("screenshot", 10); }, `@${path("shot")} screenshot`],
  ["emoji typed over the place", "x\u{1F600}a", 3, async () => { await select(1, 4); await type("x\u{1F603}", 3); await type("x\u{1F603}b", 4); }, `x @${path("shot")} \u{1F603}b`],
  ["repeated words typed earlier", "go go now", 6, async () => { await select(0); await type("go go go now", 3); }, `go go go @${path("shot")} now`],
  ["quote appended after pick", "look at this", 8, () => act(async () => { composerDrafts.set(draftKey, "look at this\n\n> quoted", "append"); }), `look at @${path("shot")} this\n\n> quoted`],
] as const)("places the path cleanly without splitting a word after %s", async (_name, initial, at, edit, expected) => {
  await place(initial, at);
  await edit();
  await finish("shot");
  expect([box().value, badges()]).toEqual([expected, ["ready"]]);
});

it.each([
  ["before a line break", "before\nafter", 6, `before @${path("shot")}\nafter`],
  ["after the user's own space before a line break", "before \nafter", 7, `before @${path("shot")}\nafter`],
  ["before a tab", "before\tafter", 6, `before @${path("shot")}\tafter`],
] as const)("restores text when removing a path placed %s", async (_name, initial, at, placed) => {
  await place(initial, at);
  await finish("shot");
  expect(box().value).toBe(placed);
  await remove();
  expect([box().value, tiles().length]).toEqual([initial, 0]);
});

it.each([
  ["after editing before it", "before after", 7, () => type("so before after", 2), `so before @${path("shot")} after`],
  ["after emptying the box", "hi", 2, async () => { await type("h", 1); await type("", 0); }, `@${path("shot")} `],
] as const)("puts a retried upload's path in place %s", async (_name, initial, at, edit, expected) => {
  await place(initial, at);
  await failUpload("shot");
  await edit();
  await press("Try again");
  await finish("shot");
  expect(box().value).toBe(expected);
});

it.each([
  ["a composing keyboard", ["n", "ne", "new"]],
  ["a Korean IME", ["한", "한국"]],
] as const)("puts the path before a whole draft typed over with %s, never inside the first word", async (_name, steps) => {
  await place("look at this", 12);
  await select(0, 12);
  await compose("start");
  for (const step of steps) await type(step, step.length);
  await compose("end");
  await finish("shot");
  expect(box().value).toBe(`@${path("shot")} ${steps.at(-1)}`);
});

it.each([
  ["a selection over it typed over", async (v: string) => { await select(5, v.length - 5); await type(`look the cat${v.slice(-5)}`, 12); }],
  ["backspace through it", async (v: string) => { const cut = v.indexOf(".png"); await type(v.slice(0, cut) + v.slice(cut + 1), cut); }],
  ["the whole draft typed over", async (v: string) => { await select(0, v.length); await type("n", 1); await type("new words"); }],
  ["another tab replacing the draft", () => writeInOtherTab("something else")],
] as const)("detaches the file once its placed path is gone (%s)", async (_name, edit) => {
  await place("look at this", 8);
  await finish("shot");
  expect(badges()).toEqual(["ready"]);
  await edit(box().value);
  expectDetached(box().value);
});

it.each([
  ["a character deleted from the path", (v: string) => { const cut = v.indexOf(".png"); return [v.slice(0, cut) + v.slice(cut + 1), cut] as const; }],
  ["the whole draft typed over", () => ["new words", 9] as const],
] as const)("brings the path and its tile back when %s is undone", async (_name, erase) => {
  await place("look at this", 8);
  await finish("shot");
  const whole = box().value, [erased, caret] = erase(whole);
  await select(0, whole.length);
  await type(erased, caret);
  expect(tiles().length).toBe(0);
  await type(whole, whole.length);
  expect([box().value, badges(), hint()]).toEqual([whole, ["ready"], ""]);
  await remove();
  expect(box().value).toBe("look at this");
});

it.each([["pasted", "paste"], ["picked", "pick"]] as const)("keeps a placed path whole when another file is %s inside it, and Remove takes only each file's path", async (_name, how) => {
  await place("see ", 4, "paste", "a");
  await finish("a");
  const a = `@${path("a")}`, b = `@${path("b")}`;
  expect(box().value).toBe(`see ${a} `);
  await (how === "paste" ? paste : pick)(4 + "@/tmp/".length, "b");
  await finish("b");
  expect([box().value, badges()]).toEqual([`see ${b} ${a} `, ["ready", "ready"]]);
  await remove("a");
  expect([box().value, badges()]).toEqual([`see ${b} `, ["ready"]]);
  await remove("b");
  expect(box().value).toBe("see ");
});

it.each([["b", "c", "d"], ["b", "d", "c"], ["c", "b", "d"], ["c", "d", "b"], ["d", "b", "c"], ["d", "c", "b"]] as const)("keeps pick order inside a placed path when finishing %s, %s, %s", async (first, second, third) => {
  await place("see ", 4, "paste", "a");
  await finish("a");
  await pick(4 + "@/tmp/".length, "b", "c", "d");
  for (const name of [first, second, third]) await finish(name);
  expect([box().value, badges()]).toEqual([`see @${path("b")} @${path("c")} @${path("d")} @${path("a")} `, ["ready", "ready", "ready", "ready"]]);
});

it.each([
  ["two files picked together at the end of a word", async () => { await type("x", 1); await pick(1, "one", "two"); await finish("one"); await finish("two"); }],
  ["a second file pasted at the end of the first one's path", async () => { await type("x", 1); await paste(1, "one"); await finish("one"); await paste(1 + ` @${path("one")}`.length, "two"); await finish("two"); }],
] as const)("keeps the other path apart from the word before it when the first is removed: %s", async (_name, setUp) => {
  await open();
  await setUp();
  expect(box().value).toBe(`x @${path("one")} @${path("two")} `);
  await remove("one");
  expect([box().value, badges(), sendOff()]).toEqual([`x @${path("two")} `, ["ready"], false]);
});

it("handles CRLF drafts, full-draft cross-tab recovery, and restored /command or cleared restored drafts", async () => {
  const sent: string[] = [];
  await open("one\r\ntwo words", (m) => { sent.push(m); return true; });
  box().value = "one\ntwo words";
  await select(4);
  await paste(4, "shot");
  await finish("shot");
  await send();
  expect(sent).toEqual([`one\r\n@${path("shot")} two words`]);

  await open("one\r\ntwo words");
  await pick(4, "shot");
  await type("one\ntwo words!");
  await finish("shot");
  expect(box().value).toBe(`one\n@${path("shot")} two words!`);

  await open();
  const full = "x".repeat(20_000);
  await type(full);
  await paste(0, "shot");
  await finish("shot");
  expect(badges()).toEqual(["no-room"]);
  await act(async () => { paneLifetimes.paneStorage.removeItem(draftKey); paneLifetimes.paneStorage.setItem(draftKey, full); onDraftStorage(draftKey); onDraftStorage(draftKey); });
  expect({ tiles: badges(), sendDisabled: sendOff() }).toEqual({ tiles: [], sendDisabled: false });

  await open("/compact");
  expect(box().value).toBe("/compact");
  await pick(8, "shot");
  await finish("shot");
  expect(box().value).toBe("/compact");
  await page.render(<Composer {...props} restored={null} />);
  expect(box().value).toBe(`@${path("shot")} `);

  await open("please retry this");
  await pick(17, "shot");
  await page.render(<Composer {...props} restored={null} />);
  expect(box().value).toBe("");
  await type("brand new");
  await finish("shot");
  expect([box().value, tiles().length]).toEqual(["brand new", 0]);
});

it("tracks selection, unfocused caret, spanning selection, slash selection, and multi-paste offsets", async () => {
  await place("before after", 7);
  await type("before after more");
  await type("so before after more", 2);
  box().setSelectionRange(0, 2);
  await finish("shot");
  expect([box().value, box().selectionStart, box().selectionEnd, box() === document.activeElement]).toEqual([`so before @${path("shot")} after more`, 0, 2, false]);

  await open();
  await type("before after", 7);
  box().setSelectionRange(7, 12);
  await pasteFiles("shot");
  await finish("shot");
  expect([box().value, box().value.slice(box().selectionStart, box().selectionEnd)]).toEqual([`before @${path("shot")} after`, "after"]);

  const sent: string[] = [], command = "/review this please";
  await open(null, (m) => { sent.push(m); return true; });
  await type(command);
  await paste(8, "shot");
  await select(0, command.length);
  await finish("shot");
  const field = box(), { selectionStart, selectionEnd } = field;
  expect(field.value.slice(selectionStart, selectionEnd)).toBe(command);
  await type(`Review this${field.value.slice(selectionEnd)}`, 11);
  await send();
  expect(sent).toEqual([`Review this @${path("shot")} `]);

  await place("look at this", 12);
  await select(8, 12);
  await finish("shot");
  expect([box().value, box().value.slice(box().selectionStart, box().selectionEnd)]).toEqual([`look at this @${path("shot")} `, "this"]);
  await type("before after", 7);
  await paste(7, "next");
  await select(3, 10);
  await finish("next");
  const placed = `@${path("next")} `;
  expect([box().value, box().value.slice(box().selectionStart, box().selectionEnd), badges(), sendOff()]).toEqual([`${placed}before after`, "ore aft", ["ready"], false]);
  await type(`${placed}befXer`, placed.length + 4);
  expect(badges()).toEqual(["ready"]);

  await open();
  await type("one two three", 13);
  await paste(8, "late");
  await paste(4, "early");
  await finish("early");
  await finish("late");
  expect(box().value).toBe(`one @${path("early")} two @${path("late")} three`);
});

it("preserves user spaces, user-typed duplicate path, front path spacing, and partly-deleted path on Remove/Send", async () => {
  await place("leftright", 4, "pick");
  await finish("shot");
  const text = box().value, at = text.indexOf(".png") + 4;
  await select(at);
  await type(`${text.slice(0, at)} note${text.slice(at)}`, at + 5);
  await remove();
  expect(box().value).toBe("left note right");

  await open();
  await paste(0, "shot");
  await finish("shot");
  const placed = box().value;
  await type(placed.slice(0, -1), placed.length - 1);
  await type(`${placed.slice(0, -1)} more`, placed.length + 4);
  await remove();
  expect(box().value).toBe(" more");

  await open();
  await type(`see @${path("shot")} x`);
  await paste(box().value.length, "shot");
  await finish("shot");
  expect(box().value).toBe(`see @${path("shot")} x @${path("shot")} `);
  await remove();
  expect(box().value).toBe(`see @${path("shot")} x`);

  await place("see", 3, "paste", "a");
  await finish("a");
  const a = `@${path("a")}`, b = `@${path("b")}`;
  await type(`see ${a} more`);
  await paste(4 + "@/tmp/".length, "b");
  await finish("b");
  expect(box().value).toBe(`see ${b} ${a} more`);
  await remove("a");
  expect([box().value, badges(), sendOff()]).toEqual([`see ${b} more`, ["ready"], false]);

  const sent: string[] = [];
  await open(null, (m) => { sent.push(m); return true; });
  await type("look at this", 8);
  await paste(8, "shot");
  await finish("shot");
  const whole = box().value, cut = whole.indexOf(".png");
  const partly = whole.slice(0, cut) + whole.slice(cut + 1);
  await type(partly, cut);
  expect([tiles().length, box().value, sent]).toEqual([0, partly, []]);
  await send();
  expect(sent).toEqual([partly]);
});

it("handles Send acknowledgement with undo-restored or newly-placed attachments", async () => {
  const sent: string[] = [];
  let acknowledge!: (ok: boolean) => void;
  await open(null, (m) => { sent.push(m); return sent.length === 1 ? new Promise<boolean>((r) => { acknowledge = r; }) : true; });
  await type("before after");
  await paste(7, "shot");
  await finish("shot");
  const whole = box().value, cut = whole.indexOf(".png");
  await send();
  await select(cut, cut + 1);
  await type(whole.slice(0, cut) + whole.slice(cut + 1), cut);
  await type(whole);
  await act(async () => { acknowledge(true); });
  await remove();
  await send();
  expect(sent).toEqual([whole, "before after"]);

  await open(null, () => new Promise<boolean>((r) => { acknowledge = r; }));
  await type("first");
  await send();
  await type("first second");
  await paste(12, "shot");
  await finish("shot");
  expect(box().value).toBe(`first second @${path("shot")} `);
  await act(async () => { acknowledge(true); });
  expect([box().value, badges()]).toEqual([` second @${path("shot")} `, ["ready"]]);
  await remove();
  expect(box().value).toBe(" second");
});
