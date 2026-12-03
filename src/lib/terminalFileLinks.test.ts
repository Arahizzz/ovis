import { describe, expect, it } from "bun:test";
import { fileUriPath } from "../../shared/fileUri.ts";
import { testTerminal, type TestTerminal } from "./ghostty/testTerminal.test-support.ts";
import { bareNameLinks, hyperlinkFilter, terminalFileLinkProvider, terminalFileLinks } from "./terminalFileLinks.ts";
import type { ILink } from "./terminalSelection/types.ts";

const click = { button: 0 } as MouseEvent;
const written = (term: TestTerminal, text: string) => new Promise<void>((resolve) => term.write(text, resolve));

async function withTerm<T>(opts: Parameters<typeof testTerminal>[0], fn: (term: TestTerminal) => Promise<T>): Promise<T> {
  const term = await testTerminal(opts);
  try { return await fn(term); } finally { term.dispose(); }
}

describe("hyperlinkFilter", () => {
  const underlined = (term: TestTerminal, y: number, cols: number) =>
    Array.from({ length: cols }, (_, x) => term.buffer.active.getLine(y)?.getCell(x)?.isUnderline() ? "1" : "0").join("");
  const withFiltered = (fn: (term: TestTerminal, filter: ReturnType<typeof hyperlinkFilter>) => Promise<void>) =>
    withTerm({ cols: 30, rows: 4 }, async (term) => {
      const filter = hyperlinkFilter();
      term.parser.registerOscHandler(8, filter.handler);
      await fn(term, filter);
    });

  it("drops unsupported hyperlinks, keeps web/file links and SGR underline, handles replacements and resets", async () => {
    await withFiltered(async (term) => {
      await written(term, "\x1b]8;;omo-panel:file/.gitignore\x1b\\ M .gitignore\x1b[0;39;49m     \x1b[2;1H\x1b]8;;\x1b\\\x1b]8;;omo-panel:file/AGENTS.md\x1b\\ M AGENTS.md");
      expect([underlined(term, 0, 30), underlined(term, 1, 30), term.buffer.active.getLine(0)?.translateToString(true).trimEnd()])
        .toEqual(["0".repeat(30), "0".repeat(30), " M .gitignore"]);
    });
    await withFiltered(async (term) => {
      await written(term, "\x1b]8;;https://example.com\x1b\\web\x1b]8;;\x1b\\ \x1b]8;;file:///tmp/a.md\x1b\\file\x1b]8;;\x1b\\ \x1b[4mul\x1b[24m");
      const line = term.buffer.active.getLine(0);
      expect([0, 4, 9].map((x) => line?.hyperlink?.(x))).toEqual(["https://example.com", "file:///tmp/a.md", null]);
      expect(underlined(term, 0, 12)).toBe("000000000110");
    });
    await withFiltered(async (term) => {
      await written(term, "\x1b]8;;https://example.com\x1b\\ab\x1b]8;;omo-panel:x\x1b\\cd\x1b]8;;\x1b\\ef\x1b]8;;omo-panel:y\x1b\\gh");
      const line = term.buffer.active.getLine(0);
      expect(Array.from({ length: 8 }, (_, x) => line?.hyperlink?.(x))).toEqual(["https://example.com", "https://example.com", "omo-panel:x", "omo-panel:x", null, null, null, null]);
    });
    await withFiltered(async (term, filter) => {
      await written(term, "\x1b]8;;https://example.com\x1b\\open");
      term.reset(); filter.reset();
      await written(term, "\x1b]8;;omo-panel:file/a\x1b\\ M a");
      expect(underlined(term, 0, 4)).toBe("0000");
    });
  });
});

describe("terminal file links", () => {
  it.each([
    ["sentence punctuation and encoded filename", 150, 1, "file:///tmp/a.md: file:///tmp/a.md! file:///tmp/a.md? file:///tmp/a%21.md", ["file:///tmp/a.md", "file:///tmp/a.md", "file:///tmp/a.md", "file:///tmp/a%21.md"], ["/tmp/a.md", "/tmp/a.md", "/tmp/a.md", "/tmp/a!.md"]],
    ["apostrophes in and around file URIs", 120, 1, "see file:///tmp/Bob's-notes.md and 'file:///tmp/a.md'", ["file:///tmp/Bob's-notes.md", "file:///tmp/a.md"], null],
    ["full-width URI before hard newline", "file:///tmp/README.md".length, 1, "file:///tmp/README.md\r\nPASS unrelated output", ["file:///tmp/README.md"], ["/tmp/README.md"]],
    ["method calls and dotted identifiers", 160, 1, "tool.monitor({}) display(await tool.read({})) Math.random process.env example.com README.md src/custom.monitor", ["src/custom.monitor"], null],
    ["wrapped URI with encoded Korean and spaces", 40, 1, "file:///tmp/%ED%95%9C%EA%B8%80%20sheet.png", ["file:///tmp/%ED%95%9C%EA%B8%80%20sheet.png"], ["/tmp/한글 sheet.png"]],
    ["name with combining mark", 80, 1, "see src/cafe\u0301/index.ts", ["src/cafe\u0301/index.ts"], ["src/cafe\u0301/index.ts"]],
    ["compiler file(line,col) vs call", 120, 1, "src/App.tsx(120,8): error TS1000 lib/run.js(42) and lib/run.js(arg)", ["src/App.tsx", "lib/run.js"], null],
    ["wide char wrapping from last column", 40, 2, "check: ".padEnd(30) + "src/abc한글.ts", ["src/abc한글.ts"], ["src/abc한글.ts"]],
    ["line and column suffixes", 100, 1, "see src/app.ts:42:3 and README.md", ["src/app.ts:42:3"], ["src/app.ts:42:3"]],
    ["first-line anchor across wrapped rows", 20, 2, "see src/app.ts#L42-L48", ["src/app.ts#L42-L48"], ["src/app.ts#L42-L48"]],
    ["URLs, versions and ordinary words", 150, 1, "https://example.com/src/app.ts v1.2.3 1.2.3 and/or", [], null],
  ] as const)("extracts %s", async (_name, cols, line, text, expectedTexts, expectedOpened) => {
    await withTerm({ cols }, async (term) => {
      await written(term, text);
      const opened: string[] = [];
      const links = terminalFileLinks(term.buffer.active, line, (p) => opened.push(p), undefined, () => term.buffer.active);
      expect(links.map((l) => l.text)).toEqual([...expectedTexts]);
      if (expectedOpened) {
        for (const l of links) l.activate(click);
        expect(opened).toEqual([...expectedOpened]);
      }
    });
  });

  it("validates fileUriPath, long lines, scrolled-off wraps, wide ranges, bare paths, and row-change guards", async () => {
    for (const uri of [
      "file://host/tmp/a.png", "file:///tmp/%zz", "file:///tmp/%00", "https://example.com/a.png",
      "file:////attacker.example/share/doc.txt", "file:///%2Fattacker.example/share/doc.txt", "file:///%5C%5Cattacker.example/share",
      "file:///tmp/a.md\u0000", "file:///tmp/a\u001b.md", "file:///etc/hosts%0A", "file:///tmp/a%1B.md", "file:///tmp/a%7F.md",
    ]) expect(fileUriPath(uri)).toBeNull();
    expect([fileUriPath("file:///tmp/Bob's-notes.md"), fileUriPath("file:///C:/Users/Alice/readme.md")])
      .toEqual(["/tmp/Bob's-notes.md", "C:/Users/Alice/readme.md"]);

    await withTerm({ cols: 200, rows: 40 }, async (term) => {
      await written(term, "(src/a.ts)".repeat(700));
      expect(terminalFileLinks(term.buffer.active, 1, () => {})).toHaveLength(20);
    });
    await withTerm({ cols: 200, rows: 60 }, async (term) => {
      await written(term, "(src/a.ts)".repeat(900));
      expect(terminalFileLinks(term.buffer.active, 1, () => {})).toEqual([]);
    });
    await withTerm({ cols: 20, rows: 2, scrollback: 0 }, async (term) => {
      await written(term, "file:///work/abcdefghijk/subdir/App.tsx\r\n");
      expect([term.buffer.active.getLine(0)?.isWrapped, terminalFileLinks(term.buffer.active, 1, () => {})]).toEqual([true, []]);
    });
    await withTerm({ cols: 80 }, async (term) => {
      await written(term, "file:///tmp/한글");
      expect(terminalFileLinks(term.buffer.active, 1, () => {})[0]?.range).toEqual({ start: { x: 1, y: 1 }, end: { x: 16, y: 1 } });
    });
    await withTerm({ cols: 20 }, async (term) => {
      await written(term, "확인 src/폴더/example.ts");
      const links = terminalFileLinks(term.buffer.active, 2, () => {});
      expect([links.map((l) => l.text), links[0]?.range]).toEqual([["src/폴더/example.ts"], { start: { x: 6, y: 1 }, end: { x: 4, y: 2 } }]);
    });
    await withTerm({ cols: 120 }, async (term) => {
      await written(term, "README.md package.json main.c\r\n M src/App.tsx\r\n?? ./notes.txt ~/x/a.md /etc/hosts.conf");
      const texts = (line: number) => terminalFileLinks(term.buffer.active, line, () => {}).map((l) => l.text);
      expect([texts(1), texts(2), texts(3)]).toEqual([[], ["src/App.tsx"], ["./notes.txt", "~/x/a.md", "/etc/hosts.conf"]]);
    });
    await withTerm({ cols: 80 }, async (term) => {
      await written(term, "open src/old.ts");
      const opened: string[] = [];
      const links = terminalFileLinks(term.buffer.active, 1, (p) => opened.push(p), undefined, () => term.buffer.active);
      expect(links.map((l) => l.text)).toEqual(["src/old.ts"]);
      await written(term, "\r\u001b[2Kopen src/new.ts");
      links[0]?.activate(click);
      expect(opened).toEqual([]);
      await written(term, "\r\u001b[2Kopen src/foo.ts");
      const grown = terminalFileLinks(term.buffer.active, 1, (p) => opened.push(p), undefined, () => term.buffer.active);
      await written(term, "x");
      grown[0]?.activate(click);
      expect(opened).toEqual([]);
      terminalFileLinks(term.buffer.active, 1, (p) => opened.push(p))[0]?.activate(click);
      expect(opened).toEqual(["src/foo.tsx"]);
    });
    await withTerm({ cols: 80 }, async (term) => {
      await written(term, "open src/report.ts");
      const opened: string[] = [];
      const links = await new Promise<ILink[] | undefined>((resolve) =>
        terminalFileLinkProvider(() => term.buffer.active, (p) => opened.push(p)).provideLinks(1, resolve));
      expect(links?.map((l) => l.text)).toEqual(["src/report.ts"]);
      await written(term, "\x1b[?1049h");
      links?.[0]?.activate(click, links[0].text);
      expect(opened).toEqual(["src/report.ts"]);
    });
  });

  it("opens bare file names only with Cmd/Ctrl+click and updates hover decorations dynamically", async () => {
    await withTerm({ cols: 120 }, async (term) => {
      await written(term, "설계 문서를 다시 썼습니다(11_two-version-design.md, push 완료). see src/App.tsx process.env Math.random 1.2.3");
      const cmd = { button: 0, metaKey: true, ctrlKey: false } as MouseEvent;
      const ctrl = { button: 0, metaKey: false, ctrlKey: true } as MouseEvent;
      for (const mac of [true, false]) {
        const bare = bareNameLinks(mac), opened: string[] = [];
        const links = terminalFileLinks(term.buffer.active, 1, (p) => opened.push(p), bare);
        expect(links.map((l) => l.text)).toEqual(["11_two-version-design.md", "src/App.tsx"]);
        const [name, folder] = links;
        expect([{ ...name?.decorations }, folder?.decorations]).toEqual([{ pointerCursor: false, underline: false }, undefined]);
        name?.activate(click); name?.activate(mac ? ctrl : cmd);
        expect(opened).toEqual([]);
        bare.update(mac ? cmd : ctrl);
        expect({ ...name?.decorations }).toEqual({ pointerCursor: true, underline: true });
        name?.activate(mac ? cmd : ctrl); folder?.activate(click);
        expect(opened).toEqual(["11_two-version-design.md", "src/App.tsx"]);
        bare.reset();
        expect({ ...name?.decorations }).toEqual({ pointerCursor: false, underline: false });
      }
    });

    await withTerm({ cols: 120 }, async (term) => {
      await written(term, "a.md b.md src/c.md");
      const bare = bareNameLinks(false);
      const [first, second, folder] = terminalFileLinks(term.buffer.active, 1, () => {}, bare);
      type Drawn = { pointerCursor: boolean; underline: boolean };
      const states = new Map<object, { state?: Drawn }>();
      let current: { state?: Drawn } | undefined;
      const hover = (link: typeof first) => {
        const entry = states.get(link!) ?? {};
        states.set(link!, entry); current = entry;
        entry.state = { pointerCursor: link!.decorations === undefined ? true : link!.decorations.pointerCursor, underline: link!.decorations === undefined ? true : link!.decorations.underline };
        link!.hover?.({} as MouseEvent, link!.text);
        const decorations = {} as Drawn;
        Object.defineProperties(decorations, {
          pointerCursor: { get: () => current?.state?.pointerCursor, set: (on: boolean) => { if (current?.state) current.state.pointerCursor = on; } },
          underline: { get: () => current?.state?.underline, set: (on: boolean) => { if (current?.state) current.state.underline = on; } },
        });
        link!.decorations = decorations;
      };
      const leave = (link: typeof first) => { link!.leave?.({} as MouseEvent, link!.text); current = undefined; };
      const drawn = () => current?.state && { ...current.state };
      const ctrl = (down: boolean) => bare.update({ metaKey: false, ctrlKey: down });
      const off = { pointerCursor: false, underline: false }, on = { pointerCursor: true, underline: true };
      hover(first); expect(drawn()).toEqual(off);
      ctrl(true); expect(drawn()).toEqual(on);
      ctrl(false); expect(drawn()).toEqual(off);
      ctrl(true); leave(first); ctrl(false); hover(first); expect(drawn()).toEqual(off);
      leave(first); ctrl(true); hover(first); expect(drawn()).toEqual(on);
      leave(first); expect(folder?.decorations).toBeUndefined();
      hover(folder); ctrl(false); expect(drawn()).toEqual(on);
      leave(folder); hover(second); expect(drawn()).toEqual(off);
      ctrl(true); expect(drawn()).toEqual(on);
      bare.reset(); expect(drawn()).toEqual(off);
    });
  });
});
