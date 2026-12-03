import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act } from "react";

import { DEFAULT_KEY_BAR_ITEMS, KEY_BAR_FULL_ITEMS, KEY_BAR_ITEMS_MAX, KEY_BAR_LEAN_ITEMS, keyBarItemId, type KeyBarItem } from "../lib/keyBar.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { stubProperties } from "../lib/test-helpers.ts";
import { KEY_BAR_OWN_STORAGE_KEY, KEY_BAR_STORAGE_KEY, loadSettings, sanitizeSettings, saveSettings, SettingsProvider } from "../lib/settings.ts";
import { KEY_PALETTE_BASIC, KEY_PALETTE_FUNCTION } from "../lib/keyBarEdit.ts";
import { KeyBarEditor } from "./KeyBarEditor.tsx";

const ESC: KeyBarItem = { type: "key", key: "Escape" };
const F5: KeyBarItem = { type: "key", key: "F5" };
const STATUS: KeyBarItem = { type: "text", text: "git status", enter: true };
const PASTE: KeyBarItem = { type: "control", control: "paste" };
const DIRECT: KeyBarItem = { type: "control", control: "direct" };
const KEYS = KEY_BAR_FULL_ITEMS.filter((item) => item.type !== "control");
const without = (items: readonly KeyBarItem[], item: KeyBarItem): KeyBarItem[] => items.filter((held) => keyBarItemId(held) !== keyBarItemId(item));
const textLines = (prefix = "line"): KeyBarItem[] => Array.from({ length: KEY_BAR_ITEMS_MAX }, (_, i) => ({ type: "text", text: `${prefix} ${i}`, enter: false }));
const fullBar = (prefix = "line") => [...KEY_PALETTE_BASIC, ...KEY_PALETTE_FUNCTION, ...textLines(prefix)].slice(0, KEY_BAR_ITEMS_MAX);

describe("the key bar editor", () => {
  let page: Page;

  beforeEach(() => {
    page = openPage();
    page.stubGlobals({
      ResizeObserver: page.window.ResizeObserver,
      requestAnimationFrame: page.window.requestAnimationFrame.bind(page.window),
      cancelAnimationFrame: page.window.cancelAnimationFrame.bind(page.window),
    });
  });

  afterEach(async () => { await page.close(); });

  const open = async ({ touch = true, saved = {} }: { touch?: boolean; saved?: Record<string, unknown> } = {}) => {
    await page.render(null);
    stubProperties(page.window, {
      matchMedia: (query: string) => ({ matches: touch && query.includes("pointer: coarse"), addEventListener() {}, removeEventListener() {} }),
    });
    saveSettings(sanitizeSettings(saved));
    await page.render(<SettingsProvider><KeyBarEditor /></SettingsProvider>);
  };
  const chip = (name: string) => page.one<HTMLButtonElement>(`[data-palette-key][aria-label="${name}"]`);
  const barKey = (dataKey: string) => page.one<HTMLButtonElement>(`.key-bar-editor-phone [data-key='${dataKey}']`);
  const tool = (name: string) => page.one<HTMLButtonElement>(`.key-bar-editor-tools button[aria-label="${name}"]`);
  const press = (button: HTMLElement) => act(async () => button.click());
  const typeKey = (key: HTMLElement, name: string, shiftKey = false) => act(async () => {
    key.dispatchEvent(new page.window.KeyboardEvent("keydown", { key: name, shiftKey, bubbles: true, cancelable: true }) as unknown as Event);
  });
  const status = () => page.one(".key-bar-editor-status").textContent;
  const saved = () => loadSettings().keyBarItems;
  const floats = () => page.one(".key-bar-editor-phone .key-bar").classList.contains("is-floating");
  const styleChip = (style: "lean" | "full") => page.one<HTMLButtonElement>(`.key-bar-editor-style[data-style="${style}"]`);
  const rowKeys = () => [...page.container.querySelectorAll<HTMLElement>(".key-bar-editor-phone .key-bar-row > .key")].map((k) => k.dataset["key"]);
  const newKeyInput = () => page.container.querySelector<HTMLInputElement>(".key-bar-new-key input")!;
  const openNewKey = async (text = "git status") => { await press(page.one(".key-bar-editor-new")); await page.type(newKeyInput(), text); };
  const submitNewKey = () => press(page.one('.key-bar-new-key button[type="submit"]'));
  const otherTab = async (patch: Record<string, unknown>, heard: string | null) => {
    saveSettings(sanitizeSettings({ ...loadSettings(), ...patch }));
    if (heard !== null) await act(async () => {
      window.dispatchEvent(new page.window.StorageEvent("storage", { key: heard, storageArea: page.window.localStorage }) as unknown as Event);
    });
  };

  it.each<[string, string, KeyBarItem[], string]>([
    ["puts a tapped palette key at the end", "F5", [...DEFAULT_KEY_BAR_ITEMS, F5], "true"],
    ["takes a key off when tapped again", "Escape", without(DEFAULT_KEY_BAR_ITEMS, ESC), "false"],
  ])("%s and saves it", async (_name, label, expected, pressed) => {
    await open();
    await press(chip(label));
    expect([saved(), chip(label).getAttribute("aria-pressed")]).toEqual([expected, pressed]);
  });

  it("tracks Lean/Basic/Custom floating style across edits, undo, Restore defaults, cross-tab, chip toggle, and non-touch", async () => {
    await open({ saved: { keyBarItems: KEY_BAR_LEAN_ITEMS } });
    expect([floats(), page.container.querySelectorAll(".key-bar-editor-style").length]).toEqual([true, 0]);
    await press(chip("F5"));
    expect([saved(), loadSettings().keyBarCustomStyle, floats(), styleChip("lean").getAttribute("aria-pressed")]).toEqual([[...KEY_BAR_LEAN_ITEMS, F5], "lean", true, "true"]);

    await open({ saved: { keyBarItems: KEY_BAR_FULL_ITEMS, keyBarCustomItems: [ESC], keyBarCustomStyle: "lean" } });
    await press(chip("F5"));
    expect([loadSettings().keyBarCustomStyle, floats(), styleChip("full").getAttribute("aria-pressed")]).toEqual(["full", false, "true"]);
    await press(tool("Undo"));
    expect([saved(), loadSettings().keyBarCustomStyle]).toEqual([KEY_BAR_FULL_ITEMS, "lean"]);
    await press(chip("F5"));
    expect(loadSettings().keyBarCustomStyle).toBe("full");
    await press(chip("F5"));
    expect([saved(), loadSettings().keyBarCustomStyle, loadSettings().keyBarCustomItems]).toEqual([KEY_BAR_FULL_ITEMS, "lean", [ESC]]);

    await press(chip("F5"));
    await press(tool("Restore defaults"));
    expect([saved(), loadSettings().keyBarCustomItems, loadSettings().keyBarCustomStyle]).toEqual([DEFAULT_KEY_BAR_ITEMS, [...KEY_BAR_FULL_ITEMS, F5], "full"]);

    await open({ saved: { keyBarItems: KEY_BAR_FULL_ITEMS } });
    await otherTab({ keyBarCustomStyle: "lean" }, null);
    await press(chip("F5"));
    expect([loadSettings().keyBarCustomStyle, floats()]).toEqual(["full", false]);

    await open({ saved: { keyBarItems: [ESC, F5] } });
    expect(floats()).toBe(false);
    await press(styleChip("lean"));
    expect([loadSettings().keyBarCustomStyle, floats(), saved()]).toEqual(["lean", true, [ESC, F5]]);
    await press(styleChip("full"));
    expect([loadSettings().keyBarCustomStyle, floats()]).toEqual(["full", false]);

    await open({ touch: false, saved: { keyBarItems: [ESC, F5], keyBarCustomStyle: "lean" } });
    expect([page.container.querySelectorAll(".key-bar-editor-style").length, floats()]).toEqual([0, false]);
  });

  it("handles fixed keyboard key, Input line switch, Paste/Attach controls, and desktop layout", async () => {
    await open();
    await press(barKey("keyboard"));
    expect([status(), saved()]).toEqual(["The mic and the keyboard key stay at the right end.", DEFAULT_KEY_BAR_ITEMS]);

    await open({ saved: { terminalInputMode: "line" } });
    expect([rowKeys().includes("direct"), chip("Input line").getAttribute("aria-pressed")]).toEqual([false, "false"]);
    await press(barKey("Escape"));
    expect(status()).toBe(`Esc · 2/${DEFAULT_KEY_BAR_ITEMS.length}`);
    await press(chip("Input line"));
    expect([rowKeys().filter((k) => k === "direct").length, rowKeys().at(-1)]).toEqual([1, "direct"]);

    await open();
    const at = DEFAULT_KEY_BAR_ITEMS.findIndex((item) => keyBarItemId(item) === keyBarItemId(PASTE));
    await press(barKey("paste"));
    expect(status()).toBe(`Paste · ${at + 1}/${DEFAULT_KEY_BAR_ITEMS.length}`);
    await press(tool("Move Paste left"));
    expect(saved()[at - 1]).toEqual(PASTE);
    await press(tool("Remove Paste"));
    expect([saved(), page.container.querySelector(".key-bar-editor-phone [data-key='paste']")]).toEqual([without(DEFAULT_KEY_BAR_ITEMS, PASTE), null]);
    await press(chip("Input line"));
    expect(saved()).toEqual([...without(DEFAULT_KEY_BAR_ITEMS, PASTE), DIRECT]);
    await press(chip("Paste"));
    expect(saved().at(-1)).toEqual(PASTE);
    const ATTACH: KeyBarItem = { type: "control", control: "attach" };
    await press(barKey("attach"));
    await press(tool("Remove Attach files"));
    expect(saved()).not.toContainEqual(ATTACH);
    await press(chip("Attach files"));
    expect(saved().at(-1)).toEqual(ATTACH);
    await press(barKey("direct"));
    await press(tool("Move Input line left"));
    expect([saved().slice(-4), barKey("paste").getAttribute("aria-label")]).toEqual([[DIRECT, { type: "panel", panel: "history" }, PASTE, ATTACH], "Paste into the input line"]);

    await open({ touch: false });
    expect([...page.container.querySelectorAll<HTMLElement>(".key-bar-editor-phone .key-bar button")].map((b) => b.dataset["key"]))
      .toEqual(["Control", "Escape", "Tab", "panel:arrows", "panel:replies", "panel:history", "paste", "attach"]);
  });

  it("picks panel/text keys without opening panels, moves/removes via tools and keyboard, and undoes edits + reset", async () => {
    await open();
    const at = DEFAULT_KEY_BAR_ITEMS.findIndex((item) => item.type === "panel" && item.panel === "history");
    await press(barKey("panel:history"));
    expect([document.querySelector(".key-panel"), status(), barKey("panel:history").classList.contains("is-picked")]).toEqual([null, `History · ${at + 1}/${DEFAULT_KEY_BAR_ITEMS.length}`, true]);
    await open({ saved: { keyBarItems: [STATUS, ESC] } });
    await press(barKey('text:"git status":1'));
    expect(status()).toBe("git status · 1/2");

    await open({ saved: { keyBarItems: KEYS } });
    await press(barKey("Tab"));
    await press(tool("Move Tab left"));
    expect([saved().slice(0, 2), tool("Move Tab left").getAttribute("aria-disabled")]).toEqual([[KEYS[1]!, KEYS[0]!], "true"]);
    await press(tool("Move Tab left"));
    expect(saved().slice(0, 2)).toEqual([KEYS[1]!, KEYS[0]!]);

    await open({ saved: { keyBarItems: KEYS } });
    await press(barKey("Tab"));
    await press(tool("Remove Tab"));
    expect([saved(), document.activeElement]).toEqual([KEYS.filter((_, i) => i !== 1), barKey("ctrl-c")]);

    await open({ saved: { keyBarItems: KEYS } });
    await act(async () => barKey("Tab").focus());
    await typeKey(barKey("Tab"), "ArrowRight", true);
    expect([saved().slice(0, 3), document.activeElement, status()]).toEqual([[KEYS[0]!, KEYS[2]!, KEYS[1]!], barKey("Tab"), `Tab · 3/${KEYS.length}`]);
    await typeKey(barKey("Tab"), "Delete");
    expect([saved(), document.activeElement, status()]).toEqual([KEYS.filter((_, i) => i !== 1), barKey("Control"), `Ctrl · 3/${KEYS.length - 1}`]);

    await open({ saved: { keyBarItems: KEYS } });
    await act(async () => barKey("Escape").focus());
    await typeKey(barKey("Escape"), "ArrowLeft", true);
    await act(async () => chip("F5").focus());
    await press(chip("F5"));
    expect(document.activeElement).toBe(chip("F5"));

    await open();
    await press(chip("F5"));
    await press(tool("Restore defaults"));
    expect(saved()).toEqual(DEFAULT_KEY_BAR_ITEMS);
    await press(tool("Undo"));
    expect(saved()).toEqual([...DEFAULT_KEY_BAR_ITEMS, F5]);
    await press(tool("Undo"));
    expect([saved(), tool("Undo").getAttribute("aria-disabled")]).toEqual([DEFAULT_KEY_BAR_ITEMS, "true"]);
  });

  it.each<[string, () => Promise<void>, KeyBarItem[]]>([
    ["takes up another tab's change and blocks undo", async () => {
      await press(chip("F5"));
      await otherTab({ keyBarItems: [ESC] }, KEY_BAR_STORAGE_KEY);
      expect([rowKeys(), tool("Undo").getAttribute("aria-disabled")]).toEqual([["Escape"], "true"]);
      await press(tool("Undo"));
    }, [ESC]],
    ["clears undo even when another tab returns the bar to the same items", async () => {
      await press(chip("F5"));
      await otherTab({ keyBarItems: [...DEFAULT_KEY_BAR_ITEMS, F5, STATUS] }, KEY_BAR_STORAGE_KEY);
      await otherTab({ keyBarItems: [...DEFAULT_KEY_BAR_ITEMS, F5] }, KEY_BAR_STORAGE_KEY);
      expect(tool("Undo").getAttribute("aria-disabled")).toBe("true");
      await press(tool("Undo"));
    }, [...DEFAULT_KEY_BAR_ITEMS, F5]],
    ["edits over a bar another tab saved unheard", async () => {
      await otherTab({ keyBarItems: [ESC] }, null);
      await press(chip("F5"));
    }, [ESC, F5]],
    ["undoes nothing over a bar another tab saved unheard", async () => {
      await press(chip("F5"));
      await otherTab({ keyBarItems: [ESC] }, null);
      await press(tool("Undo"));
    }, [ESC]],
  ])("cross-tab sync: %s", async (_name, run, expected) => {
    await open();
    await run();
    expect(saved()).toEqual(expected);
  });

  it("manages My keys lifecycle, full-bar/full-list guards, Restore defaults preservation, and cross-tab free-up", async () => {
    await open();
    await openNewKey();
    await submitNewKey();
    expect(saved().at(-1)).toEqual(STATUS);
    await press(chip("git status"));
    expect([saved(), loadSettings().keyBarOwnKeys, chip("git status").getAttribute("aria-pressed")]).toEqual([DEFAULT_KEY_BAR_ITEMS, [STATUS], "false"]);
    await press(page.one(".key-bar-editor-forget"));
    expect([loadSettings().keyBarOwnKeys, page.container.querySelectorAll(".key-bar-editor-own").length]).toEqual([[], 0]);

    await open();
    await openNewKey();
    await otherTab({ keyBarOwnKeys: textLines() }, KEY_BAR_OWN_STORAGE_KEY);
    expect(newKeyInput().value).toBe("git status");
    await submitNewKey();
    expect([status(), saved()]).toEqual(["My keys is full. Delete a key to make a new one.", DEFAULT_KEY_BAR_ITEMS]);

    const bar = fullBar();
    await open({ saved: { keyBarItems: bar } });
    expect(saved()).toHaveLength(KEY_BAR_ITEMS_MAX);
    await openNewKey();
    await submitNewKey();
    expect([status(), saved(), chip("git status").getAttribute("aria-pressed")]).toEqual(["The key bar is full.", bar, "false"]);
    expect(loadSettings().keyBarOwnKeys).toContainEqual(STATUS);

    await open({ saved: { keyBarItems: fullBar("bar") } });
    await openNewKey();
    await otherTab({ keyBarOwnKeys: textLines("kept") }, null);
    await submitNewKey();
    expect([status(), loadSettings().keyBarOwnKeys]).toEqual(["My keys is full. Delete one first.", textLines("kept")]);

    const editedLean = KEY_BAR_LEAN_ITEMS.slice(1);
    await open({ saved: { keyBarItems: editedLean, keyBarCustomItems: [ESC, STATUS] } });
    await press(tool("Restore defaults"));
    expect([saved(), loadSettings().keyBarCustomItems, loadSettings().keyBarOwnKeys, chip("git status").getAttribute("aria-pressed")])
      .toEqual([DEFAULT_KEY_BAR_ITEMS, editedLean, [STATUS], "false"]);

    const full = textLines();
    await open({ saved: { keyBarItems: [ESC, STATUS], keyBarOwnKeys: full } });
    await press(tool("Restore defaults"));
    expect([status(), saved(), loadSettings().keyBarOwnKeys, loadSettings().keyBarCustomItems, tool("Undo").getAttribute("aria-disabled")])
      .toEqual(["My keys is full. Delete one first.", [ESC, STATUS], full, null, "true"]);
    await press(chip("git status"));
    expect([status(), saved(), loadSettings().keyBarOwnKeys]).toEqual(["My keys is full. Delete one first.", [ESC, STATUS], full]);
    await otherTab({ keyBarItems: [ESC, STATUS, F5] }, KEY_BAR_STORAGE_KEY);
    expect(status()).toBe("My keys is full. Delete one first.");
    await otherTab({ keyBarOwnKeys: full.slice(1) }, KEY_BAR_OWN_STORAGE_KEY);
    expect(status()).toBe("Drag a key onto the bar, or tap it.");

    await open({ saved: { keyBarOwnKeys: full } });
    await press(page.one(".key-bar-editor-new"));
    expect([page.container.querySelector(".key-bar-new-key"), status()]).toEqual([null, "My keys is full. Delete a key to make a new one."]);
  });
});
