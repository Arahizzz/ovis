import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { act, createElement, StrictMode } from "react";
import { openPage, type Page } from "./page.fixture.ts";
import { COMPOSER_ARTIFACTS_STORAGE_KEY, DEFAULT_SETTINGS, ENTER_SENDS_STORAGE_KEY, enterSendsOn, KEY_BAR_CUSTOM_STYLE_STORAGE_KEY, KEY_BAR_OWN_STORAGE_KEY, KEY_BAR_STORAGE_KEY, PHONE_TABS_STORAGE_KEY, SettingsProvider, useSettings, VOICE_ENGINE_STORAGE_KEY, type Settings } from "./settings.ts";
import { stubProperties } from "./test-helpers.ts";
import { SETTINGS_STORAGE_KEY } from "./themeBoot.ts";

describe("settings across tabs", () => {
  let page: Page;
  let readRecord: Storage["getItem"];
  let writeRecord: Storage["setItem"];
  let settings: Settings;
  let update: (patch: Partial<Settings> | ((current: Settings) => Partial<Settings>)) => void;
  let writes: number;
  let full: boolean;
  let unreadable: boolean;

  beforeEach(() => {
    page = openPage();
    settings = DEFAULT_SETTINGS;
    writes = 0; full = false; unreadable = false;
    stubProperties(page.window.navigator, { languages: ["en-US"] });
    page.window.document.documentElement.style.setProperty("--bg", "#12100e");
    const { getItem, setItem } = page.window.localStorage;
    // Fixture writes still use the real storage even while the app's access throws.
    readRecord = getItem;
    writeRecord = setItem;
    stubProperties(page.window.localStorage, {
      getItem: (key: string) => { if (unreadable) throw new Error("SecurityError"); return getItem(key); },
      setItem: (key: string, value: string) => { if (full) throw new Error("QuotaExceededError"); writes++; setItem(key, value); },
    });
  });

  afterEach(async () => { await page.close(); });

  async function open(strict = false): Promise<void> {
    function Probe() { ({ settings, update } = useSettings()); return null; }
    const tree = createElement(SettingsProvider, null, createElement(Probe));
    await page.render(strict ? createElement(StrictMode, null, tree) : tree);
  }

  const stored = (): Partial<Settings> => JSON.parse(readRecord(SETTINGS_STORAGE_KEY) ?? "{}") as Partial<Settings>;
  const patch = (p: Parameters<typeof update>[0]) => act(async () => { update(p); });
  const storage = (key: string | null) => act(async () => {
    page.window.dispatchEvent(new page.window.StorageEvent("storage", { key: key ?? undefined, storageArea: page.window.localStorage }));
  });
  const move = (current: Settings): Partial<Settings> => ({ lockedAgents: current.lockedAgents.map((k) => k === "pc:w1:p1" ? "pc:w2:p1" : k) });

  it("updates a mounted consumer when another tab saves an override, and ignores unrelated keys", async () => {
    await open();
    expect(settings.shortcutOverrides).toEqual({});
    writeRecord(SETTINGS_STORAGE_KEY, JSON.stringify({ shortcutOverrides: { palette: "ctrl+k" }, terminalFontSize: 22 }));
    await storage("ovis:unrelated");
    expect(settings.shortcutOverrides).toEqual({});
    await storage(SETTINGS_STORAGE_KEY);
    expect([settings.shortcutOverrides, settings.terminalFontSize, writes]).toEqual([{ palette: "ctrl+k" }, DEFAULT_SETTINGS.terminalFontSize, 0]);
  });

  it.each([SETTINGS_STORAGE_KEY, null])("restores defaults when storage is removed with key %j", async (key) => {
    writeRecord(SETTINGS_STORAGE_KEY, JSON.stringify({ shortcutOverrides: { palette: "ctrl+k" } }));
    await open();
    page.window.localStorage.clear();
    await storage(key);
    expect(settings.shortcutOverrides).toEqual({});
  });

  it("keeps another tab's change when this tab saves an unrelated setting or hands a value it already holds", async () => {
    await open();
    writeRecord(SETTINGS_STORAGE_KEY, JSON.stringify({ language: "en", chatWidth: "wide" }));
    writeRecord(COMPOSER_ARTIFACTS_STORAGE_KEY, "true");
    await patch({ terminalFontSize: 20 });
    expect([stored().chatWidth, stored().language, stored().terminalFontSize, readRecord(COMPOSER_ARTIFACTS_STORAGE_KEY), settings.terminalFontSize]).toEqual(["wide", "en", 20, "true", 20]);

    writeRecord(SETTINGS_STORAGE_KEY, JSON.stringify({ language: "ko" }));
    await patch({ language: DEFAULT_SETTINGS.language, terminalFontSize: 22 });
    expect([stored().language, stored().terminalFontSize]).toEqual(["ko", 22]);
  });

  it("stores a change whose save failed with this tab's next save", async () => {
    await open();
    full = true;
    await patch({ terminalFontSize: 20 });
    full = false;
    await patch({ chatWidth: "wide" });
    expect([stored().terminalFontSize, stored().chatWidth]).toEqual([20, "wide"]);
  });

  it("reads what this tab holds for a change made from it, while storage refuses every write (#2977)", async () => {
    await open();
    full = true;
    await patch({ lockedAgents: ["pc:w1:p1"] });
    await act(async () => {
      update(move);
      update((current) => ({ lockedAgents: [...current.lockedAgents, "pc:w1:p3"] }));
    });
    expect(settings.lockedAgents).toEqual(["pc:w2:p1", "pc:w1:p3"]);
  });

  it.each([false, true])("makes a change from what another tab saved since this one heard (#2977), StrictMode %p", async (strict) => {
    await open(strict);
    writeRecord(SETTINGS_STORAGE_KEY, JSON.stringify({ lockedAgents: ["pc:w1:p1", "pc:w1:p2"] }));
    await patch(move);
    expect([settings.lockedAgents, stored().lockedAgents]).toEqual([["pc:w2:p1", "pc:w1:p2"], ["pc:w2:p1", "pc:w1:p2"]]);
  });

  it.each(["unreadable", "broken"] as const)("keeps what this tab holds when storage becomes %s (#2977)", async (mode) => {
    writeRecord(SETTINGS_STORAGE_KEY, JSON.stringify({ lockedAgents: ["pc:w1:p1", "pc:w1:p2"] }));
    await open();
    if (mode === "unreadable") { unreadable = true; full = true; } else writeRecord(SETTINGS_STORAGE_KEY, "{broken");
    await patch(move);
    expect(settings.lockedAgents).toEqual(["pc:w2:p1", "pc:w1:p2"]);
  });

  it("keeps this tab's change that storage refused over storage's older copy", async () => {
    await open();
    await patch({ lockedAgents: ["pc:w1:p1"] });
    full = true;
    await patch({ lockedAgents: [] });
    await patch(move);
    expect(settings.lockedAgents).toEqual([]);
  });

  it("breaks the line on Return on a touch screen until this device chooses, and Enter still sends on a desk", async () => {
    writeRecord(SETTINGS_STORAGE_KEY, JSON.stringify({ enterSends: true, terminalFontSize: 20 }));
    await open();
    expect([settings.enterSends, enterSendsOn(settings, true), enterSendsOn(settings, false)]).toEqual([null, false, true]);
    await patch({ chatWidth: "wide" });
    expect([readRecord(ENTER_SENDS_STORAGE_KEY), stored().enterSends]).toEqual(["null", true]);
  });

  it("keeps this device's choice when an older tab rewrites the record it loaded before", async () => {
    writeRecord(SETTINGS_STORAGE_KEY, JSON.stringify({ enterSends: true }));
    const stale = readRecord(SETTINGS_STORAGE_KEY)!;
    await open();
    await patch({ enterSends: false });
    writeRecord(SETTINGS_STORAGE_KEY, JSON.stringify({ ...JSON.parse(stale), terminalFontSize: 18 }));
    await page.render(null);
    await open();
    expect([settings.enterSends, settings.terminalFontSize]).toEqual([false, 18]);
  });

  it("keeps a choice made before: the old record's false, and this key's own true or false", async () => {
    writeRecord(SETTINGS_STORAGE_KEY, JSON.stringify({ enterSends: false }));
    await open();
    expect([enterSendsOn(settings, true), enterSendsOn(settings, false)]).toEqual([false, false]);
    await patch({ enterSends: true });
    expect(readRecord(ENTER_SENDS_STORAGE_KEY)).toBe("true");
    await page.render(null);
    await open();
    expect([settings.enterSends, enterSendsOn(settings, true)]).toEqual([true, true]);
  });

  it.each([
    [ENTER_SENDS_STORAGE_KEY, "enterSends", null, "false", false],
    [VOICE_ENGINE_STORAGE_KEY, "voiceEngine", "auto", JSON.stringify("browser"), "browser"],
    [PHONE_TABS_STORAGE_KEY, "phoneTabs", "row", JSON.stringify("header"), "header"],
    [KEY_BAR_CUSTOM_STYLE_STORAGE_KEY, "keyBarCustomStyle", "full", JSON.stringify("lean"), "lean"],
  ] as const)("follows %s chosen in another tab without rewriting", async (key, field, initial, raw, expected) => {
    await open();
    expect(settings[field]).toBe(initial);
    writeRecord(key, raw);
    await storage(key);
    expect([settings[field], writes]).toEqual([expected, 0]);
  });

  it("draws the key bar another tab arranged, and keeps the keys that tab made, without saving them again", async () => {
    await open();
    const drawn = settings.keyBarItems;
    const items = [{ type: "key", key: "Escape" }, { type: "key", key: "F5" }];
    writeRecord(KEY_BAR_STORAGE_KEY, JSON.stringify({ items, custom: null, history: true, controls: true }));
    writeRecord(SETTINGS_STORAGE_KEY, JSON.stringify({ keyBarItems: items }));
    await storage(KEY_BAR_STORAGE_KEY);
    expect(settings.keyBarItems).toEqual(items as Settings["keyBarItems"]);

    writeRecord(KEY_BAR_OWN_STORAGE_KEY, JSON.stringify([{ type: "text", text: "git status", enter: true }]));
    await storage(KEY_BAR_OWN_STORAGE_KEY);
    expect([settings.keyBarOwnKeys, writes]).toEqual([[{ type: "text", text: "git status", enter: true }], 0]);

    // a save of something else in that tab hands this one the same bar, not a new one to redraw
    const taken = settings.keyBarItems;
    expect(taken).not.toBe(drawn);
    await storage(SETTINGS_STORAGE_KEY);
    expect(settings.keyBarItems).toBe(taken);
  });

  it("writes what a function patch sets over a newer value in storage this tab has not heard of", async () => {
    writeRecord(SETTINGS_STORAGE_KEY, JSON.stringify({}));
    await open();
    writeRecord(KEY_BAR_CUSTOM_STYLE_STORAGE_KEY, JSON.stringify("lean"));
    await patch(() => ({ keyBarCustomStyle: "full" }));
    expect([readRecord(KEY_BAR_CUSTOM_STYLE_STORAGE_KEY), settings.keyBarCustomStyle]).toEqual([JSON.stringify("full"), "full"]);
  });
});
