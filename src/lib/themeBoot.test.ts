import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { bootRows, customRow, drawnTheme, NO_CUSTOM_THEMES, readThemeFile, withTheme, type CustomTheme } from "./customThemes.ts";
import { DEFAULT_SETTINGS, loadSettings, resolveTheme, sanitizeSettings } from "./settings.ts";
import { stubGlobals, withGlobals } from "./test-helpers.ts";
import {
  applyThemeEntry, CUSTOM_ROWS_STORAGE_KEY, CUSTOM_THEMES_STORAGE_KEY, DEFAULT_APPEARANCE,
  MARKDOWN_STYLE_STORAGE_KEY, readStoredAppearance, sanitizeAppearance, savedMarkdownStyle,
  savedThemeEntry, SETTINGS_STORAGE_KEY, storedAppearance, THEME_VARS, THEMES_STORAGE_KEY,
} from "./themeBoot.ts";
import { themeFor } from "./themeFor.ts";
import { rowFor, SUPPORTED_ENTRIES, THEME_IDS, type DrawnTheme } from "./themes.ts";

let records: Map<string, string>, systemDark: boolean, blocked: boolean, restoreWindow: () => void;

beforeEach(() => {
  records = new Map(); systemDark = true; blocked = false;
  const storage = { getItem: (key: string) => records.get(key) ?? null };
  restoreWindow = stubGlobals({
    window: {
      get localStorage() { if (blocked) throw new DOMException("The operation is insecure.", "SecurityError"); return storage; },
      matchMedia: () => ({ matches: systemDark }),
    },
  });
});
afterEach(() => { restoreWindow(); });

const boot = (): DrawnTheme => savedThemeEntry(() => window.localStorage);
const app = (): DrawnTheme => { const s = loadSettings(); return drawnTheme(s, resolveTheme(s.theme)); };
const store = (main: string | object | null, themes: string | object | null = null) => {
  records.clear();
  if (main !== null) records.set(SETTINGS_STORAGE_KEY, typeof main === "string" ? main : JSON.stringify(main));
  if (themes !== null) records.set(THEMES_STORAGE_KEY, typeof themes === "string" ? themes : JSON.stringify(themes));
};
const expectMatchesApp = (expected?: DrawnTheme) => {
  const b = boot();
  expect(b).toBe(app());
  if (expected !== undefined) expect(b).toBe(expected);
  return b;
};

const MAINS: (string | object | null)[] = [
  null, "{not json", "null", "42", "[]", "{}",
  { theme: "dark" }, { theme: "light" }, { theme: "system" }, { theme: "sepia", darkTheme: "nord" },
  { theme: "light", darkTheme: "codex", lightTheme: "one-light" },
  { theme: "dark", darkTheme: "nope", lightTheme: 7 },
  { theme: "light", lightTheme: "dracula" },
  { theme: "dark", darkTheme: "solarized-light" },
  { theme: "system", darkTheme: "tokyo-night", lightTheme: "tokyo-night-day" },
  { theme: "light", palette: "catppuccin" },
  { theme: "system", palette: "amber", paletteLight: "catppuccin", paletteDark: "charcoal" },
  { theme: "system", palette: "report", paletteLight: "lilac", paletteDark: "forest" },
  { theme: "dark", palette: "catppuccin", paletteDark: "charcoal" },
  { palette: "charcoal", paletteLight: "pink" },
];
const THEMES: (string | object | null)[] = [
  null, "{not json", "null", "[]", { darkTheme: "gruvbox" },
  { darkTheme: "gruvbox", lightTheme: "gruvbox-light" },
  { darkTheme: "nope", lightTheme: "dracula" },
  { darkTheme: "one-light", lightTheme: 3, mirror: { palette: "amber" } },
];

describe("theme boot", () => {
  test("boot and settings resolve the same complete row across matrix and supported entries", () => {
    let compared = 0;
    for (const main of MAINS) for (const themes of THEMES) for (const dark of [true, false]) {
      store(main, themes); systemDark = dark;
      const label = JSON.stringify({ main, themes, dark });
      expect(boot(), label).toBe(app());
      const s = loadSettings();
      expect(storedAppearance(readStoredAppearance(() => window.localStorage)), label)
        .toEqual({ theme: s.theme, darkTheme: s.darkTheme, lightTheme: s.lightTheme });
      compared++;
    }
    expect(compared).toBe(MAINS.length * THEMES.length * 2);
    for (const entry of SUPPORTED_ENTRIES) for (const theme of ["dark", "light"] as const) {
      store({ theme, darkTheme: entry.id, lightTheme: entry.id });
      expectMatchesApp(rowFor(entry.id, theme));
    }
  });

  test("handles protected themes, legacy palette migration, single-mode themes and blocked storage", () => {
    store("{not json", { darkTheme: "gruvbox", lightTheme: "gruvbox-light" }); expectMatchesApp(rowFor("gruvbox", "dark"));
    store({ theme: "light", darkTheme: "codex", lightTheme: "codex" }, { darkTheme: "nord", lightTheme: "solarized-light" }); expectMatchesApp(rowFor("solarized-light", "light"));
    store({ theme: "light", lightTheme: "one-light" }, "{not json"); expectMatchesApp(rowFor("one-light", "light"));

    for (const [record, expected] of [
      [{ theme: "light", palette: "catppuccin" }, rowFor("catppuccin", "light")],
      [{ theme: "dark", palette: "catppuccin" }, rowFor("catppuccin", "dark")],
      [{ theme: "system", palette: "amber", paletteLight: "catppuccin", paletteDark: "charcoal" }, null],
      [{ theme: "system", palette: "report", paletteLight: "lilac", paletteDark: "forest" }, null],
      [{ theme: "dark", palette: "amber", paletteDark: "charcoal" }, rowFor("amber", "dark")],
      [{}, null],
    ] as const) {
      for (const dark of [true, false]) {
        store(record); systemDark = dark;
        const s = sanitizeSettings(record);
        expect(boot(), JSON.stringify(record)).toBe(themeFor(s, resolveTheme(s.theme)));
        expectMatchesApp(expected ?? undefined);
      }
    }
    store({ theme: "system", palette: "amber", paletteLight: "catppuccin", paletteDark: "charcoal" });
    systemDark = false; expect(boot()).toBe(rowFor("catppuccin", "light"));
    systemDark = true; expect(boot()).toBe(rowFor("charcoal", "dark"));

    store({ theme: "light", lightTheme: "dracula" }); expect(expectMatchesApp(rowFor("dracula", "dark")).mode).toBe("dark");
    store({ theme: "light", darkTheme: "codex", lightTheme: "codex" }, { darkTheme: "codex", lightTheme: "nord" });
    const nord = expectMatchesApp(); expect([nord.mode, nord.id]).toEqual(["dark", "nord"]);
    store({ theme: "dark", darkTheme: "solarized-light" }); expect(expectMatchesApp(rowFor("solarized-light", "light")).mode).toBe("light");
    for (const id of THEME_IDS) {
      const rows = SUPPORTED_ENTRIES.filter((e) => e.id === id);
      if (rows.length !== 1) continue;
      for (const theme of ["dark", "light"] as const) { store({ theme, darkTheme: id, lightTheme: id }); expect(boot(), `${id} on ${theme}`).toBe(rows[0]!); }
    }

    store({ theme: "light", lightTheme: "one-light" }, { darkTheme: "nord", lightTheme: "one-light" });
    blocked = true;
    expect(() => window.localStorage).toThrow("insecure");
    expect(readStoredAppearance(() => window.localStorage)).toEqual({ main: { value: DEFAULT_APPEARANCE }, themes: null });
    expectMatchesApp(themeFor(DEFAULT_APPEARANCE, resolveTheme(DEFAULT_APPEARANCE.theme)));
    expect(DEFAULT_APPEARANCE).toEqual({ theme: "system", darkTheme: DEFAULT_SETTINGS.darkTheme, lightTheme: DEFAULT_SETTINGS.lightTheme });
    blocked = false; store(null);
    systemDark = false; expectMatchesApp(rowFor(DEFAULT_SETTINGS.lightTheme, "light"));
    systemDark = true; expectMatchesApp(rowFor(DEFAULT_SETTINGS.darkTheme, "dark"));
  });

  test("hosted shell defaults to system prefers-color-scheme and modern records follow OS (#3466)", () => {
    const withShellMeta = (shell: boolean, fn: () => void) => withGlobals({
      document: { querySelector: (sel: string) => sel === 'meta[name="ovis-shell"]' && shell ? { getAttribute: (n: string) => (n === "content" ? "relay" : null) } : null },
    }, fn);

    withShellMeta(true, () => {
      store(null); systemDark = false;
      expect(storedAppearance(readStoredAppearance(() => window.localStorage))).toEqual({ theme: "system", darkTheme: DEFAULT_SETTINGS.darkTheme, lightTheme: DEFAULT_SETTINGS.lightTheme });
      expectMatchesApp(rowFor(DEFAULT_SETTINGS.lightTheme, "light"));
      expect(loadSettings().theme).toBe("system");
      systemDark = true; expect(boot()).toBe(rowFor(DEFAULT_SETTINGS.darkTheme, "dark"));
      store({ darkTheme: "amber", lightTheme: "amber" }); systemDark = false; expectMatchesApp(rowFor("amber", "light"));
      store({ theme: "dark", darkTheme: "codex", lightTheme: "codex" }); systemDark = false; expectMatchesApp(rowFor("codex", "dark"));
      store({ theme: "light", darkTheme: "codex", lightTheme: "codex" }); systemDark = true; expectMatchesApp(rowFor("codex", "light"));
    });
    withShellMeta(false, () => {
      store(null); systemDark = false;
      expect(storedAppearance(readStoredAppearance(() => window.localStorage)).theme).toBe("system");
      expectMatchesApp(rowFor(DEFAULT_SETTINGS.lightTheme, "light"));
    });

    systemDark = false;
    for (const record of [{ palette: "charcoal" }, { palette: "charcoal", paletteLight: "pink" }, { palette: "nope", paletteDark: "nord" }]) {
      store(record);
      expect([sanitizeSettings(record).theme, expectMatchesApp().mode], JSON.stringify(record)).toEqual(["dark", "dark"]);
    }
    expect(sanitizeSettings({ palette: "charcoal", paletteLight: "pink" }).lightTheme).toBe("charcoal");
    for (const record of [{}, { language: "en" }, { darkTheme: "nord", lightTheme: "one-light" }]) {
      store(record);
      expect([sanitizeSettings(record).theme, expectMatchesApp().mode], JSON.stringify(record)).toEqual(["system", "light"]);
    }
    for (const record of [{ palette: null, darkTheme: "nord", lightTheme: "catppuccin" }, { palette: "amber", theme: "sepia", darkTheme: "nord", lightTheme: "catppuccin" }]) {
      expect(sanitizeAppearance(record)).toEqual({ theme: "system", darkTheme: "nord", lightTheme: "catppuccin" });
    }
    expect(sanitizeAppearance({ palette: "charcoal" }).theme).toBe("dark");
  });
});

describe("an imported theme at the first frame", () => {
  const read = readThemeFile(JSON.stringify({ name: "Night", dark: { base00: "#101418", base01: "#182028", base02: "#202a34", base05: "#d0d8e0", base0D: "#6aa8e0" } }));
  const theme: CustomTheme = "theme" in read ? read.theme : (() => { throw new Error("the fixture is no theme"); })();
  const custom = withTheme(NO_CUSTOM_THEMES, theme, "dark")!;
  const rows = (v: unknown) => { records.set(CUSTOM_ROWS_STORAGE_KEY, typeof v === "string" ? v : JSON.stringify(v)); };
  const storeWith = (main: object, list: unknown) => { store(main); records.set(CUSTOM_THEMES_STORAGE_KEY, typeof list === "string" ? list : JSON.stringify(list)); };

  test("draws stored custom rows, falls back on damaged/unsafe rows, applies CSS vars, and syncs markdownStyle", () => {
    storeWith({ theme: "dark", darkTheme: "nord" }, custom);
    expect([boot(), app()]).toEqual([rowFor("nord", "dark"), customRow(theme, "dark")]);
    rows(bootRows(custom)); expect(boot()).toEqual(app());
    storeWith({ theme: "light", darkTheme: "nord", lightTheme: "one-light" }, custom);
    rows(bootRows(custom)); expectMatchesApp(rowFor("one-light", "light"));

    const row = customRow(theme, "dark");
    for (const value of [
      "{not json", "null", "[]", {}, { dark: null }, { dark: 7 }, { light: row },
      { dark: { ...row, id: "custom:00000000" } }, { dark: { ...row, mode: "sepia" } }, { dark: { ...row, bg: "red" } },
      { dark: { ...row, vars: { ...row.vars, bg: "url(https://example.com/x.png)" } } },
      { dark: { ...row, vars: { ...row.vars, bg: "URL(x)" } } },
      { dark: { ...row, vars: { ...row.vars, bg: "#000; background: red" } } },
      { dark: { ...row, vars: { ...row.vars, bg: "x".repeat(121) } } },
      { dark: { ...row, vars: { ...row.vars, bg: 7 } } },
      { dark: { ...row, vars: { ...row.vars, "font-family": "#000000" } } },
      { dark: { ...row, vars: null } },
      { dark: { ...row, terminal: { ...row.terminal, background: "javascript:1" } } },
      { dark: { ...row, preview: { ...row.preview, accent: "expression(1)" } } },
    ]) {
      storeWith({ theme: "dark", darkTheme: "nord" }, custom); rows(value);
      expect(boot(), JSON.stringify(value)).toBe(rowFor("nord", "dark"));
    }
    for (const dark of [7, "x", "custom:1", null]) {
      storeWith({ theme: "dark", darkTheme: "nord" }, { themes: [theme], dark, light: null });
      rows(bootRows(custom)); expectMatchesApp(rowFor("nord", "dark"));
    }
    for (const list of ["{not json", "null", "[]", "7"]) {
      storeWith({ theme: "dark", darkTheme: "nord" }, list);
      rows(bootRows(custom)); expectMatchesApp(rowFor("nord", "dark"));
    }
    store({ theme: "dark", darkTheme: "nord", customThemes: custom }); rows(bootRows(custom));
    expectMatchesApp(rowFor("nord", "dark"));

    const props = new Map<string, string>([["--ui-scale", "1"]]);
    const root = { dataset: {} as Record<string, string>, style: { colorScheme: "", setProperty: (k: string, v: string) => { props.set(k, v); }, removeProperty: (k: string) => { props.delete(k); } } };
    let meta = "";
    withGlobals({ document: { querySelector: () => ({ setAttribute: (_n: string, v: string) => { meta = v; } }) } }, () => {
      applyThemeEntry(root as unknown as HTMLElement, row);
      expect([root.dataset, root.style.colorScheme, meta, props.get("--bg"), props.get("--text")])
        .toEqual([{ theme: "dark", palette: "custom" }, "dark", row.bgPanel, "#101418", "#d0d8e0"]);
      expect([...props.keys()].filter((k) => k !== "--ui-scale").sort()).toEqual(Object.keys(row.vars!).map((k) => `--${k}`).sort());
      expect(Object.keys(row.vars!).every((k) => THEME_VARS.includes(k))).toBe(true);
      const nord = rowFor("nord", "dark");
      applyThemeEntry(root as unknown as HTMLElement, nord);
      expect([root.dataset, [...props.keys()], meta]).toEqual([{ theme: "dark", palette: "nord" }, ["--ui-scale"], nord.bgPanel]);
    });

    const readMd = () => savedMarkdownStyle(() => window.localStorage);
    expect([readMd(), loadSettings().markdownStyle]).toEqual(["editorial", "editorial"]);
    for (const style of ["editorial", "tinted", "colorful", "plain"] as const) {
      records.clear(); records.set(MARKDOWN_STYLE_STORAGE_KEY, JSON.stringify(style));
      expect([readMd(), loadSettings().markdownStyle]).toEqual([style, style]);
    }
    records.clear(); records.set(SETTINGS_STORAGE_KEY, JSON.stringify({ markdownStyle: "colorful" }));
    expect([readMd(), loadSettings().markdownStyle]).toEqual(["colorful", "colorful"]);
    records.set(MARKDOWN_STYLE_STORAGE_KEY, JSON.stringify("invalid"));
    expect([readMd(), loadSettings().markdownStyle]).toEqual(["editorial", "editorial"]);
  });
});
