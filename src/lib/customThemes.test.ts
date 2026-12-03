import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  bootRows, chosenTheme, customRow, customRowId, drawnTheme, MAX_CUSTOM_THEMES, MAX_THEME_FILE_BYTES,
  MAX_THEME_NAME, nameKey, NO_CUSTOM_THEMES, readThemeFile, sanitizeCustomThemes, withImported,
  withoutTheme, withTheme, type CustomTheme, type CustomThemes,
} from "./customThemes.ts";
import { DEFAULT_SETTINGS, sanitizeSettings } from "./settings.ts";
import { THEME_VARS } from "./themeBoot.ts";
import { BASE16_KEYS } from "./themeDerive.ts";
import { rowFor } from "./themes.ts";

const GUIDE = readFileSync(new URL("../../docs/themes.md", import.meta.url), "utf8");
const EXAMPLE = /```json\n([\s\S]*?)```/.exec(GUIDE)![1]!;
const theme = (text: string, name?: string): CustomTheme => {
  const result = readThemeFile(text, name);
  if ("error" in result) throw new Error(`refused: ${result.error}`);
  return result.theme;
};
const SCHEME = [
  'system: "base16"', 'name: "Harbor Night"', 'author: "someone (https://example.com)"', 'variant: "dark"', '# a comment line', 'palette:',
  '  base00: "#1B2B34"  # Default Background', '  base01: "#343D46"', '  base02: "#4F5B66"', '  base03: "#65737E"',
  '  base04: "#A7ADBA"', '  base05: "#C0C5CE"', '  base06: "#CDD3DE"', '  base07: "#D8DEE9"',
  '  base08: "#EC5f67"', '  base09: "#F99157"', '  base0A: "#FAC863"', '  base0B: "#99C794"',
  '  base0C: "#5FB3B3"', '  base0D: "#6699CC"', '  base0E: "#C594C5"', '  base0F: "#AB7967"',
].join("\n") + "\n";

describe("readThemeFile", () => {
  test("parses docs example, Base16 YAML, flat YAML, JSON, side classification and faint/missing colours", () => {
    const read = theme(EXAMPLE);
    expect([read.name, read.dark!.base00, read.light!.base05]).toEqual(["Lamplight", "#181613", "#2a251f"]);
    expect(read.id).toMatch(/^[0-9a-f]{8}$/);
    for (const side of ["dark", "light"] as const) {
      expect(Object.keys(read[side]!)).toEqual([...BASE16_KEYS]);
      expect(Object.values(read[side]!).every((c) => /^#[0-9a-f]{6}$/.test(c))).toBe(true);
    }

    const harbor = theme(SCHEME, "file-name");
    expect(harbor).toMatchObject({ name: "Harbor Night", dark: { base00: "#1b2b34", base08: "#ec5f67", base0F: "#ab7967" } });
    expect(harbor.light).toBeUndefined();

    const flat = theme(`scheme: "Paper"\nauthor: "x"\nbase00: "f8f8f8"\nbase05: "383838"\nbase0D: '7cafc2'\n`);
    expect([flat.name, flat.dark]).toEqual(["Paper", undefined]);
    expect(flat.light).toMatchObject({ base00: "#f8f8f8", base05: "#383838", base0D: "#7cafc2" });
    const json = theme(JSON.stringify({ name: "J", variant: "light", palette: { base00: "#101010", base05: "#e0e0e0" } }));
    expect([json.dark?.base00, json.light]).toEqual(["#101010", undefined]);
    expect(theme(`name: "Day"\nvariant: "dark"\npalette:\n  base00: "#ffffff"\n  base05: "#202020"\n`)).toMatchObject({ name: "Day", light: { base00: "#ffffff" } });
    expect(theme(JSON.stringify({ BASE00: "#101010", Base05: "E0E0E0" }), "from-file").dark).toMatchObject({ base00: "#101010", base05: "#e0e0e0" });
    expect(theme(JSON.stringify({ base00: "#101010", base05: "#e0e0e0" }), "from-file").name).toBe("from-file");

    const night = { base00: "#101010", base05: "#e0e0e0" }, day = { base00: "#ffffff", base05: "#202020" };
    const mislabelled = theme(JSON.stringify({ name: "M", dark: day }));
    expect([mislabelled.light?.base00, mislabelled.dark, customRow(mislabelled, "dark").mode, Object.keys(customRow(mislabelled, "dark").terminal).length]).toEqual(["#ffffff", undefined, "light", 20]);
    expect(theme(JSON.stringify({ name: "S", dark: day, light: night }))).toMatchObject({ dark: { base00: "#101010" }, light: { base00: "#ffffff" } });
    const twice = theme(JSON.stringify({ name: "T", dark: night, light: { base00: "#000020", base05: "#f0f0ff" } }));
    expect([twice.dark?.base00, twice.light?.base00, customRow(twice, "light").mode]).toEqual(["#101010", "#000020", "dark"]);

    const both = theme(JSON.stringify({ name: "Both", dark: { base00: "#777777", base05: "#888888" }, light: { base00: "#ffffff", base05: "#222222" } }));
    expect([both.dark?.base00, both.light?.base00, customRow(both, "dark").bg, customRow(both, "dark").mode, customRow(both, "light").bg]).toEqual(["#777777", "#ffffff", "#777777", "light", "#ffffff"]);
    expect(theme(JSON.stringify({ name: "Faint", base00: "#777777", base05: "#888888" })).dark?.base00).toBe("#777777");
    expect(theme(JSON.stringify({ name: "Faint day", base00: "#888888", base05: "#777777" })).light?.base00).toBe("#888888");
    expect(theme(JSON.stringify({ name: "One", base00: "#f0f0f0", base05: "#f0f0f0" })).light?.base00).toBe("#f0f0f0");
    expect(theme(JSON.stringify({ name: "One", base00: "#101010", base05: "#101010" })).dark?.base00).toBe("#101010");

    const filled = theme(JSON.stringify({ name: "Two", dark: { base00: "#000000", base05: "#ffffff", extra: "#123456", base10: "nothing the app reads" } }));
    expect(filled.dark).toMatchObject({ base00: "#000000", base05: "#ffffff", base06: "#ffffff", base08: "#ffffff", base0B: "#ffffff", base0D: "#ffffff" });
    const g = (k: "base01" | "base02" | "base03" | "base04") => parseInt(filled.dark![k].slice(1, 3), 16);
    expect(g("base01")).toBeGreaterThan(0); expect(g("base02")).toBeGreaterThan(g("base01"));
    expect(g("base03")).toBeGreaterThan(g("base02")); expect(g("base04")).toBeGreaterThan(g("base03"));
    expect(Object.keys(filled.dark!)).toEqual([...BASE16_KEYS]);
  });

  test("handles YAML quirks, refuses two-sided/overlong/malformed/bad-color files, and hashes deterministically", () => {
    expect(theme(`\ufeffsystem: "base16"\r\nname: "A" # the "best"\r\npalette:\r\n\tbase00: '101010' # ground\r\n\tbase05:   "#E0E0E0"\r\n\tbase0D: 6699cc   # blue\r\n`))
      .toMatchObject({ name: "A", dark: { base00: "#101010", base05: "#e0e0e0", base0D: "#6699cc" } });
    expect([
      theme(`name: 'It''s dusk'\nbase00: "101010"\nbase05: "e0e0e0"\n`).name,
      theme(`name: "Ros\\u00e9 \\"Pine\\""\nbase00: "101010"\nbase05: "e0e0e0"\n`).name,
      theme(`name: Bare name # note\nbase00: "101010"\nbase05: "e0e0e0"\n`).name,
      theme(`author:\n  name: "Someone"\nbase00: "101010"\nbase05: "e0e0e0"\n`, "file").name,
      theme(`author:\n  "name": "Someone"\nbase00: "101010"\nbase05: "e0e0e0"\n`, "file").name,
      theme(`\ufeff${JSON.stringify({ name: "B", base00: "#101010", base05: "#e0e0e0" })}`).name,
    ]).toEqual(["It's dusk", 'Rosé "Pine"', "Bare name", "file", "file", "B"]);
    expect(theme(`"scheme": "Quoted"\n"base00": "181818"\n"base05": "d8d8d8"\n"base0D": "7cafc2"\n`)).toMatchObject({ name: "Quoted", dark: { base00: "#181818", base05: "#d8d8d8", base0D: "#7cafc2" } });
    expect(theme(`'name': 'Single'\npalette:\n  'base00': '181818'\n  'base05': 'd8d8d8'\n`)).toMatchObject({ name: "Single", dark: { base00: "#181818" } });
    expect(readThemeFile(`"base00: "181818"\n`)).toEqual({ error: "not-a-theme" });

    for (const twoSided of [
      `name: "Two"\ndark:\n  base00: "101010"\n  base05: "e0e0e0"\n  base0D: "ff0000"\nlight:\n  base00: "ffffff"\n  base05: "202020"\n`,
      `dark:\n  base00: "101010"\n  base05: "e0e0e0"\n`,
      `base00: "101010"\nbase05: "e0e0e0"\nBASE00: "ffffff"\n`,
      `base00: "101010"\nbase05: "e0e0e0"\n"base00": "ffffff"\n`,
    ]) expect(readThemeFile(twoSided)).toEqual({ error: "two-sides" });
    expect(theme(`name: "Nested"\nmeta:\n  dark: true\npalette:\n  base00: "101010"\n  base05: "e0e0e0"\n`).dark?.base00).toBe("#101010");

    const started = performance.now();
    expect(theme(`name: a${" ".repeat(63_000)}x\nbase00: "101010"\nbase05: "e0e0e0"\n`, "fallback").name).toBe("fallback");
    expect(readThemeFile(`${"base00: ".repeat(7_000)}\n`)).toEqual({ error: "not-a-theme" });
    expect(readThemeFile(`base00:${" ".repeat(150)}#\n`)).toEqual({ error: "bad-color", key: "base00" });
    expect(readThemeFile(`base00:${" ".repeat(150)}#\n`.repeat(400))).toEqual({ error: "two-sides" });
    expect(performance.now() - started).toBeLessThan(500);

    expect(readThemeFile("x".repeat(MAX_THEME_FILE_BYTES + 1))).toEqual({ error: "too-large" });
    for (const bad of ["", "hello", "42", "null", "[]", "{}", '{"name":"x"}', "name: only\n", "<html>", '[theme.custom.dark]\nbase00 = "#101010"\n']) {
      expect(readThemeFile(bad), bad).toEqual({ error: "not-a-theme" });
    }
    const json5 = `{\n  name: "Two",\n  dark: {\n    base00: "#101010",\n    base05: "#e0e0e0",\n  },\n  light: {\n    base00: "#ffffff",\n    base05: "#202020",\n  },\n}\n`;
    for (const badJson of [EXAMPLE.replace(/"\s*\}\s*\}\s*$/, '",\n  }\n}\n'), `// my theme\n${EXAMPLE}`, `/* mine */ ${EXAMPLE}`, EXAMPLE.replace(/\}\s*$/, ""), '{"base00": "#101010", "base05": "#e0e0e0",}', "{ name: 'x' }", json5, `// two\n${json5}`, `  \n{ base00: "#101010", base05: "#e0e0e0" }`]) {
      expect(() => JSON.parse(badJson), badJson.slice(0, 30)).toThrow();
      expect(readThemeFile(badJson), badJson.slice(0, 30)).toEqual({ error: "not-json" });
    }
    for (const noColors of ['{"base08":"#ff0000"}', '{"dark":{"base00":"#000000"}}', '{"dark":{},"light":"x"}', JSON.stringify({ dark: { base00: "#101010", base05: "#e0e0e0" }, light: { base00: "#ffffff" } })]) {
      expect(readThemeFile(noColors)).toEqual({ error: "no-colors" });
    }
    expect(readThemeFile(JSON.stringify({ dark: { base00: "#101010", base05: "#e0e0e0" }, light: null }))).toHaveProperty("theme");
    expect(readThemeFile(JSON.stringify({ dark: { base00: "#101010", base05: "#e0e0e0", base08: "#ff000" } }))).toEqual({ error: "bad-color", key: "base08" });
    expect(readThemeFile(JSON.stringify({ base00: "#101010", base05: "#e0e0e0", base0B: 7 }))).toEqual({ error: "bad-color", key: "base0B" });
    expect(readThemeFile(`base00: "101010"\nbase05: "e0e0e0"\nbase0a: "red"\n`)).toEqual({ error: "bad-color", key: "base0A" });
    for (const v of ["url(https://example.com/x)", "red; background: url(x)", "#12345", "#1234567", "var(--bg)", ""]) {
      expect(readThemeFile(JSON.stringify({ base00: "#101010", base05: "#e0e0e0", base09: v })), v).toEqual({ error: "bad-color", key: "base09" });
    }

    expect(theme(EXAMPLE).id).toBe(theme(`${EXAMPLE}\n`).id);
    expect(theme(EXAMPLE.replace("#181613", "#181614")).id).not.toBe(theme(EXAMPLE).id);
    expect(theme(EXAMPLE.replace("Lamplight", "Lamplight 2")).id).not.toBe(theme(EXAMPLE).id);
  });

  test("sanitizes names, strips invisible/bidi controls and keeps only valid hex colours", () => {
    const read = theme(JSON.stringify({
      name: `  Evil\n\u0007name\u2028 ${"x".repeat(80)}`, script: "alert(1)", css: "body{display:none}",
      dark: { base00: "#000000", base05: "#ffffff", style: "url(https://example.com/x)", "--bg": "red", background: "url(x)" },
    }));
    expect(read.name.length).toBeLessThanOrEqual(MAX_THEME_NAME);
    expect(read.name).not.toMatch(/[\n\u0007\u2028]/);
    expect(read.name.startsWith("Evil name")).toBe(true);
    expect(theme(JSON.stringify({ name: "ab\u202ecd\u2066ef\u200f", base00: "#000000", base05: "#ffffff" })).name).toBe("abcdef");
    expect(sanitizeCustomThemes({ themes: [{ ...read, name: "x\u202ey" }], dark: null, light: null }).themes[0]!.name).toBe("xy");

    const named = (name: string) => theme(JSON.stringify({ name, base00: "#000000", base05: "#ffffff" })).name;
    for (const u of ["\u200b", "\u00ad", "\u2060", "\u{e0001}", "\u034f", "\u3164", "\u2800", "\ufe00"]) expect(named(`Lamp${u}light${u}`), u.codePointAt(0)!.toString(16)).toBe("Lamplight");
    expect([named("Rose\u0301 Pine"), named("Ros\u00e9 Pine"), nameKey("Rose\u200d\u0301  Pine ")]).toEqual(["Ros\u00e9 Pine", "Ros\u00e9 Pine", "Ros\u00e9 Pine"]);
    for (const w of ["Night \u{1f469}\u200d\u{1f4bb}", "Love \u2764\ufe0f", "\u0634\u0628\u200c\u062a\u0627\u0628", "\u0915\u094d\u200d\u0937"]) expect(named(w), w).toBe(w);
    for (const u of ["\u200c", "\u200d", "\ufe0f"]) expect([named(`Lamp${u}light`), nameKey(named(`Lamp${u}light`))]).toEqual([`Lamp${u}light`, "Lamplight"]);
    for (const n of ["Rose\u200d\u0301 Pine", "\u202eab\u00adc", "e\u0301".repeat(60), "\ud83d", "A\u0085B", "\u200d".repeat(50), `x${"\u2764\ufe0f".repeat(30)}`, "a\u2800\u200db"]) expect(named(named(n)), n).toBe(named(n));
    expect(sanitizeCustomThemes({ themes: [{ ...read, name: "Lamp\u200blight" }], dark: null, light: null }).themes[0]!.name).toBe("Lamplight");
    for (const b of ["\u2800", "\u200d\u200c", "\ufe0f ", "\u2800 \u200d"]) expect(named(b), b.codePointAt(0)!.toString(16)).toBe("Theme");
    expect(theme(JSON.stringify({ name: "\u200b\u200d \u2060", base00: "#000000", base05: "#ffffff" }), "from-file").name).toBe("from-file");
    expect(sanitizeCustomThemes({ themes: [{ ...read, name: "\u200b" }], dark: null, light: null })).toBe(NO_CUSTOM_THEMES);
    expect(Object.keys(read)).toEqual(["id", "name", "dark"]);
    expect(Object.values(read.dark!).every((c) => /^#[0-9a-f]{6}$/.test(c))).toBe(true);
  });
});

describe("the kept list and drawn rows", () => {
  const first = theme(EXAMPLE), second = theme(SCHEME);

  test("adds, replaces, chooses, removes, and preserves distinct sides of same-named themes", () => {
    const one = withTheme(NO_CUSTOM_THEMES, first, "dark")!;
    expect(one).toEqual({ themes: [first], dark: first.id, light: null });
    expect(withTheme(one, first, "light")).toEqual({ themes: [first], dark: first.id, light: first.id });
    const two = withTheme(one, second, "light")!;
    expect([chosenTheme(two, "dark"), chosenTheme(two, "light")]).toEqual([first, second]);
    expect(withoutTheme(two, first.id)).toEqual({ themes: [second], dark: null, light: second.id });
    expect(withoutTheme(withoutTheme(two, first.id), second.id)).toBe(NO_CUSTOM_THEMES);
    expect(NO_CUSTOM_THEMES).toEqual({ themes: [], dark: null, light: null });

    const other: CustomTheme = { ...second, id: first.id };
    const replaced = withTheme(one, other, "dark")!;
    expect([replaced.themes, replaced.dark, customRow(first, "dark").bg, customRow(other, "dark").bg, customRow(other, "dark").id])
      .toEqual([[other], first.id, "#181613", "#1b2b34", customRow(first, "dark").id]);

    const edit = (ground: string) => theme(EXAMPLE.replace("#181613", ground));
    let list = withImported(withImported(NO_CUSTOM_THEMES, second)!, first)!;
    expect(list).toEqual({ themes: [second, first], dark: first.id, light: first.id });
    for (let at = 0; at < 13; at++) list = withImported(list, edit(`#1816${at.toString(16).padStart(2, "0")}`))!;
    const last = edit("#18160c");
    expect(list).toEqual({ themes: [second, last], dark: last.id, light: last.id });
    expect(withImported(list, last)).toEqual(list);
    const darkOnly = theme(JSON.stringify({ name: "Lamplight", dark: last.dark }));
    expect(withImported(list, darkOnly)).toEqual({ themes: [second, last, darkOnly], dark: darkOnly.id, light: last.id });
    const darkAgain = theme(JSON.stringify({ name: "Lamplight", dark: { ...last.dark, base00: "#000000" } }));
    expect(withImported(withImported(list, darkOnly)!, darkAgain)).toEqual({ themes: [second, last, darkAgain], dark: darkAgain.id, light: last.id });
    const twins = { themes: [first, second, edit("#181601"), edit("#181602")], dark: edit("#181602").id, light: second.id };
    expect(withImported(twins, last)).toEqual({ themes: [last, second], dark: last.id, light: last.id });
    for (const made of [list, withImported(twins, last)!]) expect(JSON.stringify(sanitizeCustomThemes(JSON.parse(JSON.stringify(made))))).toBe(JSON.stringify(made));

    const night = theme(`scheme: "Mine"\nbase00: "101010"\nbase05: "e0e0e0"\n`), day = theme(`scheme: "Mine"\nbase00: "ffffff"\nbase05: "202020"\n`);
    expect(night.name).toBe(day.name);
    let split = withImported(NO_CUSTOM_THEMES, night)!;
    expect(split).toEqual({ themes: [night], dark: night.id, light: null });
    split = withImported(split, day)!;
    expect(split).toEqual({ themes: [night, day], dark: night.id, light: day.id });
    expect([customRow(chosenTheme(split, "dark")!, "dark").mode, customRow(chosenTheme(split, "light")!, "light").mode]).toEqual(["dark", "light"]);
    expect(withImported(withImported(split, night)!, day)).toEqual(split);
    const unN = theme(JSON.stringify({ base00: "#101010", base05: "#e0e0e0" }), "theme"), unD = theme(JSON.stringify({ base00: "#ffffff", base05: "#202020" }), "theme");
    expect(withImported(withImported(NO_CUSTOM_THEMES, unN)!, unD)!.themes).toEqual([unN, unD]);

    const plain = theme(JSON.stringify({ name: "Love \u2764", base00: "#101010", base05: "#e0e0e0" }));
    const emoji = theme(JSON.stringify({ name: "Love \u2764\ufe0f", base00: "#202020", base05: "#e0e0e0" }));
    expect(plain.name).not.toBe(emoji.name);
    expect(withImported(withImported(NO_CUSTOM_THEMES, plain)!, emoji)).toEqual({ themes: [emoji], dark: emoji.id, light: null });
    const otherName = theme(JSON.stringify({ name: "Love", base00: "#202020", base05: "#e0e0e0" }));
    expect(withImported(withImported(NO_CUSTOM_THEMES, plain)!, otherName)!.themes).toEqual([plain, otherName]);
  });

  test("enforces MAX_CUSTOM_THEMES, sanitizes stored lists and derives document/terminal rows", () => {
    let imp: CustomThemes = NO_CUSTOM_THEMES, man: CustomThemes = NO_CUSTOM_THEMES;
    for (let i = 0; i < MAX_CUSTOM_THEMES; i++) {
      const t = theme(EXAMPLE.replace("Lamplight", `Theme ${i}`));
      imp = withImported(imp, t)!; man = withTheme(man, t, "dark")!;
    }
    expect([imp.themes.length, man.themes.length]).toEqual([MAX_CUSTOM_THEMES, MAX_CUSTOM_THEMES]);
    expect(withImported(imp, theme(EXAMPLE.replace("Lamplight", "One more")))).toBeNull();
    expect(withTheme(man, theme(EXAMPLE.replace("Lamplight", "One more")), "dark")).toBeNull();
    expect(withTheme(man, man.themes[0]!, "light")?.light).toBe(man.themes[0]!.id);
    const edited = theme(EXAMPLE.replace("Lamplight", "Theme 3").replace("#181613", "#202020"));
    const next = withImported(imp, edited)!;
    expect([next.themes.length, next.themes[3], next.dark]).toEqual([MAX_CUSTOM_THEMES, edited, edited.id]);

    const stored = { themes: [first, second], dark: first.id, light: second.id };
    expect(sanitizeCustomThemes(JSON.parse(JSON.stringify(stored)))).toEqual(stored);
    for (const l of [stored, withTheme(NO_CUSTOM_THEMES, first, "light")!, withoutTheme(stored, first.id), NO_CUSTOM_THEMES]) {
      expect(JSON.stringify(sanitizeCustomThemes(JSON.parse(JSON.stringify(l))))).toBe(JSON.stringify(l));
      expect(JSON.stringify(sanitizeSettings({ customThemes: l }).customThemes)).toBe(JSON.stringify(l));
    }
    const shuffled = { themes: [{ ...second, dark: Object.fromEntries(Object.entries(second.dark!).reverse()) }], dark: null, light: null };
    expect(JSON.stringify(sanitizeCustomThemes(shuffled))).toBe(JSON.stringify({ themes: [second], dark: null, light: null }));
    for (const raw of [undefined, null, 7, "x", [], {}, { themes: "x" }, { themes: [] }]) expect(sanitizeCustomThemes(raw), JSON.stringify(raw)).toBe(NO_CUSTOM_THEMES);
    expect(sanitizeCustomThemes({
      themes: [first, first, { ...second, id: "not-an-id" }, { ...second, name: "\n" }, { id: "0123abcd", name: "No sides" },
        { id: "89abcdef", name: "Half", dark: { ...second.dark, base00: "url(x)" } }, { id: "00000001", name: "Kept <b>", dark: second.dark, light: { base00: "#ffffff" }, onload: "x" }, 7, null],
      dark: "ffffffff", light: "00000001", extra: true,
    })).toEqual({ themes: [first, { id: "00000001", name: "Kept <b>", dark: second.dark! }], dark: null, light: "00000001" });
    const many = { themes: Array.from({ length: MAX_CUSTOM_THEMES + 5 }, (_, i) => ({ ...second, id: i.toString(16).padStart(8, "0") })), dark: null, light: null };
    expect(sanitizeCustomThemes(many).themes).toHaveLength(MAX_CUSTOM_THEMES);

    const custom = withTheme(NO_CUSTOM_THEMES, first, "dark")!;
    expect([sanitizeSettings({ ...DEFAULT_SETTINGS, customThemes: custom }).customThemes, sanitizeSettings({}).customThemes, DEFAULT_SETTINGS.customThemes])
      .toEqual([custom, NO_CUSTOM_THEMES, NO_CUSTOM_THEMES]);

    for (const side of ["dark", "light"] as const) {
      const r = customRow(first, side);
      expect(r).toMatchObject({ id: customRowId(first.id), mode: side, bg: first[side]!.base00, bgPanel: first[side]!.base00 });
      expect(Object.keys(r.vars!).every((n) => THEME_VARS.includes(n))).toBe(true);
      expect(r.terminal).toMatchObject({ background: first[side]!.base00, foreground: first[side]!.base05, cursor: first[side]!.base05 });
      expect(Object.keys(r.terminal)).toHaveLength(side === "dark" ? 4 : 20);
      expect(Object.values(r.preview).every((c) => /^#[0-9a-f]{6}$/.test(c))).toBe(true);
    }
    expect(customRow(first, "dark")).toBe(customRow(first, "dark"));
    expect([customRow(second, "light").mode, customRow(second, "light")]).toEqual(["dark", customRow(second, "dark")]);

    const settings = { darkTheme: "nord", lightTheme: "one-light", customThemes: custom } as const;
    expect([drawnTheme(settings, "dark"), drawnTheme(settings, "light"), drawnTheme({ ...settings, customThemes: { themes: [], dark: first.id, light: null } }, "dark")])
      .toEqual([customRow(first, "dark"), rowFor("one-light", "light"), rowFor("nord", "dark")]);
    expect([bootRows(settings.customThemes), bootRows(NO_CUSTOM_THEMES)]).toEqual([{ dark: customRow(first, "dark") }, {}]);
  });
});
