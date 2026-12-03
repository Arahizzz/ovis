import { describe, expect, it, spyOn } from "bun:test";
import { dlopen, FFIType, ptr } from "bun:ffi";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { loadKatex, Markdown } from "../components/Markdown.tsx";
import { FILE_LINK_COUNT, FILE_LINK_LIMIT, linkFilePaths } from "../components/FilePathLink.tsx";
import { HighlightedCode } from "../components/HighlightedCode.tsx";
import { OpenFileContext } from "./filePaths.ts";
import { SettingsProvider } from "./settings.ts";
import { withLanguages, withProperties } from "./test-helpers.ts";
import { FOLD_CODE_AFTER_LINES, FOLD_OUTPUT_CHARS, FOLDED_CODE_LINES, foldCode, foldToolOutput, healStreamingMarkdown, inlineMarks, isTableSeparator, mathNestsTooDeep, parseInline, parseMarkdown, safeMarkdownHref, shownText, trimUrl, type InlineNode, type ListBlock, type MarkdownBlock, markdownFileTarget } from "../../shared/markdown.ts";

const renderElement = (node: ReactNode, open?: ((path: string) => void) | null): string =>
  withLanguages(["en"], () => {
    const body = open === undefined ? node : createElement(OpenFileContext.Provider, { value: open, children: node });
    return renderToStaticMarkup(createElement(SettingsProvider, { children: body }));
  });
const renderMd = (source: string, open?: ((path: string) => void) | null): string =>
  renderElement(createElement(Markdown, { children: source }), open);
const blockTypes = (source: string) => parseMarkdown(source).map((b) => b.type);

describe("parseMarkdown", () => {
  it("renders inline and display math while leaving fenced code untouched", async () => {
    await loadKatex();
    const html = renderMd("\\(x_i\\)\n\n\\[\\mathrm{ECA@}k=\\frac{1}{N}\\sum_i\\mathbf{1}[\\text{예측}_i=\\text{정답}_i]\\]");
    expect(html).toContain("katex-display");
    expect(html).toContain("katex-html");
    expect(html).not.toContain("katex-error");
  });

  it("draws Korean, Japanese or Chinese text written straight into an expression", async () => {
    await loadKatex();
    const html = renderMd("\\(가 + 1\\) and \\(日本 = x\\)");
    expect(html.match(/class="katex"/g)?.length).toBe(2);
    expect(html).not.toContain("\\(가");
  });

  it("parses level one through three headings", () => {
    expect(parseMarkdown("# One\n## Two\n### Three").map((b) => b.type === "heading" ? b.level : null)).toEqual([1, 2, 3]);
  });

  it("parses unordered, ordered, and one-level nested lists", () => {
    const blocks = parseMarkdown("- first\n  - nested\n- second\n\n1. one\n2. two");
    expect(blocks[0]).toMatchObject({ type: "list", ordered: false, items: [{ blocks: [{ type: "list", ordered: false, items: [{ content: [{ type: "text", value: "nested" }] }] }] }, {}] });
    expect(blocks[1]).toMatchObject({ type: "list", ordered: true, items: [{}, {}] });
  });

  it("keeps fenced code and its language", () => {
    expect(parseMarkdown("```ts\nconst x = 1;\n```")).toEqual([{ type: "code", language: "ts", value: "const x = 1;" }]);
  });

  it("recognizes display math without parsing its contents as markdown", () => {
    const formula = "\\[\n\\mathrm{ECA@}k = \\frac{1}{N}\\sum_i \\mathbf{1}[\\text{예측}_i=\\text{정답}_i]\\,\\prod_j\\mathbf{1}[|F_i\\cap I_{ij}|\\ge k]\n\\]";
    expect(parseMarkdown(formula)).toEqual([{ type: "math", value: formula.slice(3, -3) }]);
    expect(blockTypes("before\n\\[x^2\\]\nafter")).toEqual(["paragraph", "math", "paragraph"]);
    expect(parseMarkdown("```tex\n\\[x\\]\n```")).toEqual([{ type: "code", language: "tex", value: "\\[x\\]" }]);
    expect(parseMarkdown("\\[unfinished")).toEqual([{ type: "paragraph", lines: [[{ type: "text", value: "\\[unfinished" }]] }]);
  });

  it("recognizes $$ display math and a math fence", () => {
    expect(parseMarkdown("$$\n\\int_0^1 x\\,dx\n$$")).toEqual([{ type: "math", value: "\\int_0^1 x\\,dx", dollar: true }]);
    expect(parseMarkdown("```math\nx^2\n```")).toEqual([{ type: "code", language: "math", value: "x^2" }]);
    for (const [src, types] of [
      ["before\n$$x^2$$\nafter", ["paragraph", "math", "paragraph"]],
      ["$$unfinished\n\n# Still a heading", ["paragraph", "heading"]],
      ["$$ a\n$$ b\n```\ncode\n```\n$$ c $$", ["paragraph", "paragraph", "code", "math"]],
      ["$$oops\n\n# Heading\n\n$$x^2$$", ["paragraph", "heading", "math"]],
      ["\\[oops\n\n# Heading\n\n\\[x^2\\]", ["paragraph", "heading", "math"]],
      ["$$ is the shell PID.\n\nLater:\n\n$$\na^2+b^2\n$$", ["paragraph", "paragraph", "math"]],
      ["\\[oops\n\n# Heading\n\n\\[\nx\n\\]", ["paragraph", "heading", "math"]],
      ["$$oops\n\\[\nx\n\\]\n$$", ["paragraph", "math", "paragraph"]],
      ["\\[oops\n$$\nx\n$$\n\\]", ["paragraph", "math", "paragraph"]],
      ["$$E=mc^2$$ where E is energy\n\n## Units\n\n- joules\n\n$$\nE\n$$", ["paragraph", "heading", "list", "math"]],
    ] as const) expect(blockTypes(src)).toEqual([...types]);
  });

  it("draws $…$, $$…$$ and a math fence with KaTeX, and leaves prices as text", async () => {
    await loadKatex();
    expect(renderMd("$x^2$ costs $5 and $10")).toMatch(/^(?:(?!katex).)*class="katex"(?:(?!class="katex").)*\$5 and \$10/s);
    for (const bad of ["$$\na \\unknowncommand\nb\n$$", "$$\\unknowncommand$$", "$$\n\\unknowncommand\n$$"]) {
      expect(renderMd(bad)).toContain(`<span class="markdown-math-source">${bad}</span>`);
    }
    expect(renderMd("```math\n\\unknowncommand\n```")).toContain("<pre");
    for (const source of ["$$\nx^2\n$$", "```math\nx^2\n```"]) {
      const html = renderMd(source);
      expect(html).toContain("katex-display");
      expect(html).not.toContain("<pre");
    }
  });

  it("keeps later markdown and code intact after an unclosed display formula", () => {
    for (const code of ["raw code", "\\]"]) {
      expect(blockTypes(`\\[unfinished\n\n# Still a heading\n\n\`\`\`tex\n${code}\n\`\`\`\n\n- still a list`)).toEqual(["paragraph", "heading", "code", "list"]);
    }
  });

  it("parses a GFM table", () => {
    expect(parseMarkdown("| Name | Value |\n| --- | --- |\n| a | b |")[0]).toMatchObject({
      type: "table", header: [[{ value: "Name" }], [{ value: "Value" }]], rows: [[[{ value: "a" }], [{ value: "b" }]]],
    });
  });
});

describe("inline markdown", () => {
  it("turns Codex local file citations into file links, including source metadata and Unicode paths", () => {
    const path = "/Users/u/My Documents/보고서.pdf";
    const output = `:codex-file-citation{path=${JSON.stringify(path)} purpose="output"}`;
    const source = `:codex-file-citation{purpose="source" page_number="4" path=${JSON.stringify(path)}}`;
    const file: InlineNode = { type: "file", path, children: [{ type: "text", value: "보고서.pdf" }] };
    expect(parseInline(output)).toEqual([file]);
    expect(parseInline(`See ${source}.`)).toEqual([{ type: "text", value: "See " }, file, { type: "text", value: "." }]);
    const windows = "C:\\Users\\u\\My Docs\\report.docx";
    expect(parseInline(`:codex-file-citation{path=${JSON.stringify(windows)} purpose="output"}`)).toMatchObject([{ type: "file", path: windows }]);
    expect(parseInline(output, false)).toEqual([{ type: "text", value: output }]);
  });

  it("leaves incomplete, invalid and non-local Codex citations as written", () => {
    for (const citation of [
      ':codex-file-citation{path="/tmp/report.pdf" purpose="output"',
      ':codex-file-citation{path="https://example.com/x" purpose="output"}',
      ':codex-file-citation{path="/tmp/x" purpose="output" path="/tmp/y"}',
      ':codex-file-citation{path="/tmp/x" purpose="output" mode="live"}',
      ':codex-file-citation{path="/tmp/x" purpose="unknown"}',
      ':codex-file-citation{path="/tmp/x" purpose="output" broken}',
    ]) expect(parseInline(citation).some((n) => n.type === "file")).toBe(false);
    const citation = ':codex-file-citation{path="/tmp/report.pdf" purpose="output"}';
    expect(parseInline(`\`${citation}\``)).toEqual([{ type: "code", value: citation }]);
    expect(parseMarkdown(`\`\`\`text\n${citation}\n\`\`\``)).toEqual([{ type: "code", language: "text", value: citation }]);
  });

  it("opens a Codex citation only where a file:/// link could: no network share, no control character", () => {
    for (const path of ["//server/share/a.txt", "\\\\server\\share\\a.txt", "/tmp/a\u007fb"]) {
      expect(parseInline(`:codex-file-citation{path=${JSON.stringify(path)} purpose="output"}`).some((n) => n.type === "file")).toBe(false);
    }
    expect(parseInline(':codex-file-citation{path="\\u002f\\u002fserver/share/a.txt" purpose="output"}').some((n) => n.type === "file")).toBe(false);
  });

  it("keeps a Markdown link to a path that begins with two separators a file link: the server says whether it opens", () => {
    for (const [target, path] of [
      ["//nas/work/report.md", "//nas/work/report.md"], ["//nas/work/report.md:12", "//nas/work/report.md:12"], ["//nas/work/a%20b.md#L3", "//nas/work/a b.md#L3"],
      ["%5C%5Cnas%5Cwork%5Creport.md", "\\\\nas\\work\\report.md"], ["~///nas/work/report.md", "~///nas/work/report.md"],
      ["//wsl$/Ubuntu/home/u/a.md", "//wsl$/Ubuntu/home/u/a.md"], ["//home/u/a.md", "//home/u/a.md"],
    ] as const) {
      expect(markdownFileTarget(target), target).toBe(path);
      expect(parseInline(`[report](${target})`).find((n) => n.type === "file"), target).toMatchObject({ path });
    }
    expect(markdownFileTarget("\\\\nas\\work\\report.md")).toBe("\\\\nas\\work\\report.md");
    expect(markdownFileTarget("file:////nas/work/report.md")).toBeNull();
  });

  it("leaves the markdown after an unfinished Codex citation as markdown, and reads a brace inside a quoted path", () => {
    expect(parseInline(':codex-file-citation{unfinished **urgent** and `code` } then :codex-file-citation{path="/tmp/a.pdf" purpose="output"}').map((n) => n.type))
      .toEqual(["text", "strong", "text", "code", "text", "file"]);
    expect(parseInline(':codex-file-citation{path="/tmp/a}b.pdf" purpose="output"}')).toEqual([{ type: "file", path: "/tmp/a}b.pdf", children: [{ type: "text", value: "a}b.pdf" }] }]);
    expect(parseInline(':codex-file-citation{path="/tmp/a.pdf" purpose="output" }')).toMatchObject([{ type: "file", path: "/tmp/a.pdf" }]);
    expect(parseInline(':codex-file-citation{path="/tmp/\\q **urgent**" purpose="output"}').some((n) => n.type === "strong")).toBe(true);
  });

  it("renders a Codex citation through the existing file opener", () => {
    const html = renderMd(':codex-file-citation{path="/tmp/My report.pdf" purpose="output"}', () => {});
    expect(html).toContain('<button type="button" class="markdown-file" title="Open /tmp/My report.pdf"><span>My report.pdf</span></button>');
    expect(html).not.toContain("codex-file-citation");
  });

  it("parses links and rejects unsafe protocols", () => {
    expect([safeMarkdownHref("https://example.com"), safeMarkdownHref("mailto:a@example.com"), safeMarkdownHref("javascript:alert(1)")]).toEqual(["https://example.com", "mailto:a@example.com", null]);
    expect(parseInline("[safe](https://example.com) [unsafe](javascript:bad)")).toMatchObject([{ type: "link", href: "https://example.com" }, { type: "text", value: " " }, { type: "text", value: "unsafe" }]);
  });

  it("keeps a link to a local file as that file, not only its label", () => {
    expect(parseInline("근거: [실험 결과](/home/u/repo/output/REPORT.md)")).toEqual([
      { type: "text", value: "근거: " },
      { type: "file", path: "/home/u/repo/output/REPORT.md", children: [{ type: "text", value: "실험 결과" }] },
    ]);
    expect(parseInline("[x](src/x.ts#L12) [y](~/y.md:3:1)")).toMatchObject([{ type: "file", path: "src/x.ts#L12" }, { type: "text", value: " " }, { type: "file", path: "~/y.md:3:1" }]);
    expect(parseInline("[range](src/x.ts#L12-L18) [section](docs/a.md#usage)")).toMatchObject([{ type: "file", path: "src/x.ts#L12-L18" }, { type: "text", value: " " }, { type: "file", path: "docs/a.md" }]);
    for (const target of ["javascript:bad", "data:text/html,x", "#section"]) expect(parseInline(`[label](${target})`)).toEqual([{ type: "text", value: "label" }]);
  });

  it("decodes a percent-encoded file link once, as a file URI is", () => {
    expect(parseInline("[photo](/tmp/ovis%20test/%EC%82%AC%EC%A7%84.png)")).toMatchObject([{ type: "file", path: "/tmp/ovis test/사진.png" }]);
    expect(parseInline("[x](src/a%20b.ts#L12) [y](a%2520b.md:3)")).toMatchObject([{ type: "file", path: "src/a b.ts#L12" }, { type: "text", value: " " }, { type: "file", path: "a%20b.md:3" }]);
    expect(parseInline("[x](/tmp/100%.png) [y](/tmp/a%0Ab.md) [z](/tmp/a%23L12)")).toMatchObject([
      { type: "file", path: "/tmp/100%.png" }, { type: "text", value: " " }, { type: "file", path: "/tmp/a%0Ab.md" }, { type: "text", value: " " }, { type: "file", path: "/tmp/a%23L12" },
    ]);
    expect(shownText(parseInline("Open [the guide](/tmp/a%20b.md)?"), true)).toBe("Open the guide (/tmp/a%20b.md)?");
  });

  it("links an address written without its scheme, and leaves files and non-addresses alone", () => {
    expect(parseInline("[docs](www.example.com/x)")).toEqual([{ type: "link", href: "https://www.example.com/x", children: [{ type: "text", value: "docs" }] }]);
    for (const [src, expected] of [
      ["[guide](docs.example.com/guide)", { type: "link", href: "https://docs.example.com/guide" }],
      ["[here](localhost:7317)", { type: "link", href: "http://localhost:7317" }],
      ["[api](api.example.com:8443/v1)", { type: "link", href: "https://api.example.com:8443/v1" }],
      ["[readme](README.md)", { type: "file", path: "README.md" }],
      ["[x](src/x.ts)", { type: "file", path: "src/x.ts" }],
      ["[main.ts](main.ts:42)", { type: "file", path: "main.ts:42" }],
      ["[README.md](README.md:3:1)", { type: "file", path: "README.md:3:1" }],
      ["[notes](notes.v2/todo.md)", { type: "file", path: "notes.v2/todo.md" }],
      ["[server](127.0.0.1:8080)", { type: "link", href: "http://127.0.0.1:8080" }],
      ["[dev](192.168.0.10:5173/app)", { type: "link", href: "http://192.168.0.10:5173/app" }],
      ["[v](1.2.3.4)", { type: "file", path: "1.2.3.4" }],
    ] as const) expect(parseInline(src)).toMatchObject([expected]);
    expect(parseInline("see www.example.com/a/b.")).toEqual([
      { type: "text", value: "see " }, { type: "link", href: "https://www.example.com/a/b", children: [{ type: "text", value: "www.example.com/a/b" }] }, { type: "text", value: "." },
    ]);
    expect(parseInline("[call](tel:123)")).toEqual([{ type: "text", value: "call" }]);
    expect(parseInline("example.com is fine")).toEqual([{ type: "text", value: "example.com is fine" }]);
    expect(parseInline("`https://example.com/x`")).toEqual([{ type: "code", value: "https://example.com/x" }]);
  });

  it("reads a link's title, in quotes or parentheses, after its address (#3987)", () => {
    expect(parseInline('This is a [link with title](https://www.google.com "Click to go to google").')).toEqual([
      { type: "text", value: "This is a " },
      { type: "link", href: "https://www.google.com", title: "Click to go to google", children: [{ type: "text", value: "link with title" }] },
      { type: "text", value: "." },
    ]);
    expect(parseInline("[a](https://a.dev 'single') [b](https://b.dev \t(parens))")).toEqual([
      { type: "link", href: "https://a.dev", title: "single", children: [{ type: "text", value: "a" }] },
      { type: "text", value: " " },
      { type: "link", href: "https://b.dev", title: "parens", children: [{ type: "text", value: "b" }] },
    ]);
    expect(parseInline('[a](https://a.dev "see [b](https://b.dev)")')).toEqual([{ type: "link", href: "https://a.dev", title: "see [b](https://b.dev)", children: [{ type: "text", value: "a" }] }]);
    expect(parseInline('[a](https://a.dev "")')).toEqual([{ type: "link", href: "https://a.dev", children: [{ type: "text", value: "a" }] }]);
    expect(parseInline('[report](out/REPORT.md "the report")')).toEqual([{ type: "file", path: "out/REPORT.md", children: [{ type: "text", value: "report" }] }]);
    expect(parseInline('![chart](img/a.png "Q3")')[0]).toMatchObject({ type: "image", alt: "chart", src: "img/a.png" });
    for (const line of ['[a](https://a.dev "open)', '[a](https://a.dev "t" x)', "[a](https://a.dev (t)x)", '[a](https://a.dev\n"t")', '[a](https://a.dev "t\nu")', "[a](https://a.dev (t\n))"]) {
      expect(parseInline(line).filter((n) => n.type === "link"), line).toEqual([{ type: "link", href: "https://a.dev", children: [{ type: "text", value: "https://a.dev" }] }]);
    }
  });

  it("reads a destination in <angle brackets> whole, spaces and parentheses included, as CommonMark does", () => {
    const file = (path: string, label: string): InlineNode => ({ type: "file", path, children: [{ type: "text", value: label }] });
    // as Codex writes a local file whose path holds a space
    expect(parseInline("See [report.md](</home/u/My Project/report.md:3>).")).toEqual([
      { type: "text", value: "See " }, file("/home/u/My Project/report.md:3", "report.md"), { type: "text", value: "." },
    ]);
    expect(parseInline("[보고서](</tmp/여행 자료/결과(v2).html>) 참고")).toEqual([file("/tmp/여행 자료/결과(v2).html", "보고서"), { type: "text", value: " 참고" }]);
    // the spec's examples of the form, and `\<` `\>` inside it
    expect(parseInline("[link](</my uri>)")).toEqual([file("/my uri", "link")]);
    expect(parseInline("[a](<b)c>)")).toEqual([file("b)c", "a")]);
    expect(parseInline("[link](<foo(and(bar)>)")).toEqual([file("foo(and(bar)", "link")]);
    expect(parseInline("[a](<b\\>c>) [d](<e\\<f>)")).toEqual([file("b>c", "a"), { type: "text", value: " " }, file("e<f", "d")]);
    for (const text of ["[link](<foo\nbar>)", "[link](<foo\\>)", "[a](<b)c", "[a](<b)c>", "[a](<b>c)", "[r](<a <b.md>)", "[r](<a.md)"]) {
      expect(parseInline(text), text).toEqual([{ type: "text", value: text }]);
    }
    // any other backslash stays, as in a destination without brackets: a Windows path keeps its separators
    expect(parseInline("[notes](<docs\\_build\\.cache\\my notes.md>)")).toEqual([file("docs\\_build\\.cache\\my notes.md", "notes")]);
    // a Windows PC's absolute path, either separator, with its line: a file, not a scheme named `c`
    expect(parseInline("[report.md](<C:\\My Project\\report.md:3>)")).toEqual([file("C:\\My Project\\report.md:3", "report.md")]);
    expect(parseInline("[report.md](<C:/My Project/report.md:3>)")).toEqual([file("C:/My Project/report.md:3", "report.md")]);
    expect(parseInline("[report.md](D:\\work\\report.md)")).toEqual([file("D:\\work\\report.md", "report.md")]);
    expect(parseInline("[x](c:x)")).toEqual([{ type: "text", value: "x" }]);
    // with a title, to a web address, as an image, and beside a destination without brackets
    expect(parseInline('[w](<https://x.dev/a> "t") [y](c.md)')).toEqual([
      { type: "link", href: "https://x.dev/a", title: "t", children: [{ type: "text", value: "w" }] }, { type: "text", value: " " }, file("c.md", "y"),
    ]);
    expect(parseInline("![i](<a b.png>)")).toMatchObject([{ type: "image", alt: "i", src: "a b.png" }]);
    // a link inside one whose brackets close but whose title does not is still read, title and all
    expect(parseInline('[a](<x [b](c "t") y> z)')).toEqual([{ type: "text", value: "[a](<x " }, file("c", "b"), { type: "text", value: " y> z)" }]);
  });

  it("checks an address in <angle brackets> as any other, and links no script or data", () => {
    for (const target of ["javascript:alert(1)", "data:text/html,x", "vbscript:x"]) {
      expect(parseInline(`[x](<${target}>)`)).toEqual([{ type: "text", value: "x" }]);
      expect(parseInline(`[x](<${target}> "t")`)).toEqual([{ type: "text", value: "x" }]);
      expect(parseInline(`![x](<${target}>)`)).toMatchObject([{ type: "image", fallback: [{ type: "text", value: "!" }, { type: "text", value: "x" }] }]);
    }
  });

  it("shows a link's title when the pointer rests on it", () => {
    const html = renderMd('[docs](https://docs.dev "Read the docs") [plain](https://plain.dev)');
    expect(html).toContain('<a href="https://docs.dev" target="_blank" rel="noopener noreferrer" title="Read the docs"><span>docs</span></a>');
    expect(html).toContain('<a href="https://plain.dev" target="_blank" rel="noopener noreferrer"><span>plain</span></a>');
  });

  it("parses inline code, bold, italic, and strikethrough", () => {
    expect(parseInline("`code` **bold** *italic* ~~gone~~").map((n) => n.type)).toEqual(["code", "text", "strong", "text", "em", "text", "del"]);
  });

  it("renders inline math in prose but not in code spans", () => {
    expect(parseInline("Result \\(x_i + \\frac{1}{N}\\) and `\\(raw\\)`")).toEqual([
      { type: "text", value: "Result " }, { type: "math", value: "x_i + \\frac{1}{N}" }, { type: "text", value: " and " }, { type: "code", value: "\\(raw\\)" },
    ]);
    expect(parseInline("\\(unfinished")).toEqual([{ type: "text", value: "\\(unfinished" }]);
  });

  it("reads $…$ as math only where a price cannot be", () => {
    for (const prose of [
      "costs $5 and $10 today", "$5 or $10", "from $5 to $10.", "I paid $5 for X$ and", "$20, $30 and $40",
      "a$b$c", "$x$5", "$ x$", "$x $", "\\$x$", "$$x$$ inline", "echo $HOME and $PATH", "Run $HOME/${PATH} now", "cd $HOME/$(whoami)", "echo $A$#", "$5 or six$", "${HOME} and ${PATH}", "$x$y",
    ]) expect(parseInline(prose)).toEqual([{ type: "text", value: prose }]);
    expect(parseInline("$x^2$ and $\\alpha$.")).toEqual([{ type: "math", value: "x^2", dollar: true }, { type: "text", value: " and " }, { type: "math", value: "\\alpha", dollar: true }, { type: "text", value: "." }]);
    expect(parseInline("solve $2x+1 = 0$")).toEqual([{ type: "text", value: "solve " }, { type: "math", value: "2x+1 = 0", dollar: true }]);
    expect(parseInline("($E=mc^2$)")).toEqual([{ type: "text", value: "(" }, { type: "math", value: "E=mc^2", dollar: true }, { type: "text", value: ")" }]);
    expect(parseInline("$2 + 2 = 4$")).toEqual([{ type: "math", value: "2 + 2 = 4", dollar: true }]);
    expect(parseInline("$x$는 실수이다")).toEqual([{ type: "math", value: "x", dollar: true }, { type: "text", value: "는 실수이다" }]);
    for (const src of ["함수 $f(x)$를 보자", "값은$x$이다", ...["?", "!", ".", ","].map((end) => `What is $x$${end}`)]) {
      expect(parseInline(src).map((n) => n.type)).toEqual(["text", "math", "text"]);
    }
    expect(parseInline("$3$ apples")).toEqual([{ type: "math", value: "3", dollar: true }, { type: "text", value: " apples" }]);
    expect(parseInline("`$x$`")).toEqual([{ type: "code", value: "$x$" }]);
    expect(parseInline("$x `y$` z")).toEqual([{ type: "text", value: "$x " }, { type: "code", value: "y$" }, { type: "text", value: " z" }]);
    expect(parseInline("Set $FOO `bar$`")).toEqual([{ type: "text", value: "Set $FOO " }, { type: "code", value: "bar$" }]);
    expect(parseInline("$a`$ b")).toEqual([{ type: "text", value: "$a`$ b" }]);
  });

  it("preserves underscores in identifiers while retaining standalone emphasis", () => {
    for (const value of ["MAC_QA_CHAT_OK", "api_key_name", "foo__bar__baz", "한글_세션_이름"]) expect(parseInline(value)).toEqual([{ type: "text", value }]);
    expect(parseInline("_italic_ (__bold__) `api_key_name`").map((n) => n.type)).toEqual(["em", "text", "strong", "text", "code"]);
    expect(parseInline("__MAC_QA_CHAT_OK__")).toEqual([{ type: "strong", children: [{ type: "text", value: "MAC_QA_CHAT_OK" }] }]);
  });
});

describe("autolinks", () => {
  const link = (href: string): InlineNode => ({ type: "link", href, children: [{ type: "text", value: href }] });

  it("links a bare http(s) URL and keeps the text around it", () => {
    expect(parseInline("https://github.com/devswha/ovis/pull/36 이런거")).toEqual([link("https://github.com/devswha/ovis/pull/36"), { type: "text", value: " 이런거" }]);
    expect(parseInline("see https://example.com/a에서 확인")).toEqual([{ type: "text", value: "see " }, link("https://example.com/a"), { type: "text", value: "에서 확인" }]);
  });

  it("leaves the sentence's punctuation out, and keeps parentheses the URL opened", () => {
    expect(parseInline("(see https://example.com/a).")).toEqual([{ type: "text", value: "(see " }, link("https://example.com/a"), { type: "text", value: ")." }]);
    expect(parseInline("https://en.wikipedia.org/wiki/Rust_(language), then")).toEqual([link("https://en.wikipedia.org/wiki/Rust_(language)"), { type: "text", value: ", then" }]);
    expect(parseInline("done: https://example.com/x?y=1&z=2!")).toEqual([{ type: "text", value: "done: " }, link("https://example.com/x?y=1&z=2"), { type: "text", value: "!" }]);
  });

  it("links an <angle> URL, and nothing inside code, a markdown link, or another scheme", () => {
    expect(parseInline("<https://example.com/a>")).toEqual([link("https://example.com/a")]);
    expect(parseInline("`https://example.com`")).toEqual([{ type: "code", value: "https://example.com" }]);
    expect(parseInline("[https://example.com](https://example.com/b)")).toEqual([{ type: "link", href: "https://example.com/b", children: [{ type: "text", value: "https://example.com" }] }]);
    for (const value of ["javascript:alert(1)", "ftp://example.com", "file:///etc/passwd", "http:/x"]) expect(parseInline(value).some((n) => n.type === "link")).toBe(false);
  });

  it("links inside emphasis", () => {
    expect(parseInline("**https://example.com**")).toEqual([{ type: "strong", children: [link("https://example.com")] }]);
  });

  it("opens a labeled local file URI through the file viewer", () => {
    for (const [src, expected] of [
      ["file:///tmp/README.md", [{ type: "file", path: "/tmp/README.md", children: [{ type: "text", value: "file:///tmp/README.md" }] }]],
      ["file:///tmp/a.md에서 확인", [{ type: "file", path: "/tmp/a.md", children: [{ type: "text", value: "file:///tmp/a.md" }] }, { type: "text", value: "에서 확인" }]],
      ["file:///tmp/Bob's-notes.md", [{ type: "file", path: "/tmp/Bob's-notes.md", children: [{ type: "text", value: "file:///tmp/Bob's-notes.md" }] }]],
      ["[README](file:///tmp/README.md)", [{ type: "file", path: "/tmp/README.md", children: [{ type: "text", value: "README" }] }]],
    ] as [string, InlineNode[]][]) expect(parseInline(src)).toEqual(expected);
  });
});

describe("foldCode", () => {
  const lines = (count: number) => Array.from({ length: count }, (_, i) => `line ${i + 1}`).join("\n");

  it("shows blocks up to the limit whole", () => {
    expect(foldCode(lines(12))).toBeNull();
    expect(foldCode(lines(FOLD_CODE_AFTER_LINES))).toBeNull();
  });

  it("folds a longer block to its first lines and counts all of them", () => {
    const fold = foldCode(lines(382));
    expect(fold?.lines).toBe(382);
    expect(fold?.head.split("\n")).toHaveLength(FOLDED_CODE_LINES);
    expect(fold?.head.startsWith("line 1\n")).toBe(true);
    expect(fold?.head.endsWith(`line ${FOLDED_CODE_LINES}`)).toBe(true);
  });
});

describe("foldToolOutput", () => {
  it("folds one very long line by its length, never between the halves of an emoji", () => {
    const output = `${"a".repeat(FOLD_OUTPUT_CHARS - 1)}😀${"b".repeat(5000)}`;
    const fold = foldToolOutput(output);
    expect(fold).toEqual({ head: "a".repeat(FOLD_OUTPUT_CHARS - 1), lines: null });
    expect(output.startsWith(fold?.head ?? "")).toBe(true);
  });
});

/** This thread's CPU time in milliseconds, where the system keeps a clock for it (Linux, macOS), or null. */
const threadClock = ((): (() => number) | null => {
  const id = process.platform === "linux" ? 3 : process.platform === "darwin" ? 16 : null;
  if (id === null) return null;
  try {
    const { symbols } = dlopen(process.platform === "linux" ? "libc.so.6" : "libSystem.B.dylib", { clock_gettime: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 } });
    const time = new BigInt64Array(2);
    return () => {
      if (symbols.clock_gettime(id, ptr(time)) !== 0) throw new Error("clock_gettime(CLOCK_THREAD_CPUTIME_ID) failed");
      return Number(time[0]!) * 1000 + Number(time[1]!) / 1e6;
    };
  } catch { return null; }
})();

describe("text no one wrote by hand", () => {
  const linear = <T,>(text: (size: number) => string, size: number, parse: (text: string) => T): T => {
    const small = text(size / 10), large = text(size);
    parse(small);
    const read = parse(large);
    const cpu = (): number => {
      if (threadClock !== null) return threadClock();
      const { user, system } = process.cpuUsage();
      return (user + system) / 1000;
    };
    const shortest = threadClock === null ? 20 : 2;
    let runs = 1;
    const timed = (input: string): number => { const start = cpu(); for (let r = 0; r < runs; r += 1) parse(input); return cpu() - start; };
    while (timed(small) < shortest) runs *= 2;
    let fastestSmall = Infinity, fastestLarge = Infinity;
    for (let round = 0; round < 5 && !(fastestLarge / fastestSmall < 30); round += 1) {
      fastestSmall = Math.min(fastestSmall, timed(small));
      fastestLarge = Math.min(fastestLarge, timed(large));
    }
    expect(fastestLarge / fastestSmall).toBeLessThan(30);
    return read;
  };
  const everyLine = (parts: string[], length: number): string[] => {
    let lines = [""];
    const all = [""];
    for (let step = 0; step < length; step += 1) { lines = lines.flatMap((line) => parts.map((part) => line + part)); all.push(...lines); }
    return all;
  };

  it("cuts a URL's closing parentheses as it did, counting them once", () => {
    const asBefore = (url: string): string => {
      let end = url.length;
      for (;;) {
        const last = url[end - 1];
        if (last !== undefined && ".,:;!?'\"*_~".includes(last)) { end -= 1; continue; }
        if (last === ")") { const text = url.slice(0, end); if (text.split(")").length > text.split("(").length) { end -= 1; continue; } }
        break;
      }
      return url.slice(0, end);
    };
    const urls = everyLine(["a", "(", ")", ".", "_"], 6).map((tail) => `https://x.dev/${tail}`);
    expect(urls.length).toBeGreaterThan(19_000);
    for (const url of urls) expect(trimUrl(url)).toBe(asBefore(url));
    const closing = (count: number): string => `https://x.dev/${")".repeat(count)}`;
    expect(linear(closing, 48_000, trimUrl)).toBe("https://x.dev/");
    linear(closing, 48_000, (text) => parseMarkdown(text));
  });

  it("knows a table's separator line as it did, cell by cell", () => {
    const asBefore = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/;
    const lines = everyLine([" ", "|", "---", "--", ":", "x"], 6);
    expect(lines.length).toBeGreaterThan(55_000);
    let separators = 0;
    for (const line of lines) {
      expect(`${line}: ${isTableSeparator(line)}`).toBe(`${line}: ${asBefore.test(line)}`);
      if (isTableSeparator(line)) separators += 1;
    }
    expect(separators).toBeGreaterThan(100);
    for (const line of ["|---|---|", "---|---", " | :--- | ---: | :---: | ", "\t|---\t|\t---|\t", "|--|--|", "|---|:-:|-|"]) expect(isTableSeparator(line)).toBe(true);
    for (const line of ["", "---", "|---|", "||---|---", "|---|---||", "|---|:|", "|---|-x-|"]) expect(isTableSeparator(line)).toBe(false);
    linear((spaces) => `a|b\n${" ".repeat(spaces)}x`, 96_000, (text) => parseMarkdown(text));
    linear((spaces) => `a|b\n---|---${" ".repeat(spaces)}x`, 96_000, (text) => parseMarkdown(text));
  });

  it("looks once for the end of a formula that never closes", () => {
    const indexOf = String.prototype.indexOf;
    let scanned = 0, expectedMaximum = 0;
    const closer = spyOn(String.prototype, "indexOf").mockImplementation(function (this: string, search, position) {
      const found = indexOf.call(this, search, position);
      if (search === "\\]") {
        const from = Math.max(0, Math.min(this.length, Number(position ?? 0)));
        scanned += (found === -1 ? this.length : found + search.length) - from;
        expect(scanned).toBeLessThanOrEqual(expectedMaximum);
      }
      return found;
    });
    let blocks: ReturnType<typeof parseMarkdown> = [];
    try {
      for (const lines of [3_200, 32_000]) {
        const text = "\\[\n".repeat(lines);
        scanned = 0; expectedMaximum = text.length + 4 * (lines + 1);
        blocks = parseMarkdown(text);
        expect(scanned).toBeGreaterThan(0);
        expect(scanned).toBeLessThanOrEqual(expectedMaximum);
      }
    } finally { closer.mockRestore(); }
    expect(blocks).toHaveLength(32_000);
    expect(blocks.every((b) => b.type === "paragraph")).toBe(true);
    expect(blockTypes("\\[ a\n\\[ b\n```\ncode\n```\n\\[ c \\]\n\\[ d")).toEqual(["paragraph", "paragraph", "code", "math", "paragraph"]);
  });

  it("looks once for what closes a bracket, an inline formula or an underscore", () => {
    const exec = RegExp.prototype.exec;
    const searches = new Set([
      /[`[<*_~$]|:codex-file-citation\{|\\\(|file:\/\/\/|https?:\/\/|www\./g,
      /\n/g, /}/g, /[\n\r\u2028\u2029]/g, /\\\)/g, /\$/g, /[\]\n]/g, /[\s)]/g,
      /[^ \t]/g, /["\n]/g, /['\n]/g, /[()\n]/g,
      /_(?![\p{L}\p{N}\p{M}_])/gu, /__(?![\p{L}\p{N}\p{M}_])/gu,
      /_(?=\S)[^\n]*?\S_(?![\p{L}\p{N}\p{M}_])/yu, /\*\*[^*\n]+\*\*/y,
    ].map((p) => p.toString()));
    const counted = (text: string): InlineNode[] => {
      let scanned = 0, unbounded = 0;
      const closer = spyOn(RegExp.prototype, "exec").mockImplementation(function (this: RegExp, input) {
        if (input !== text) return exec.call(this, input);
        if (!searches.has(this.toString())) { unbounded += 1; expect(unbounded).toBe(0); }
        const start = this.lastIndex, match = exec.call(this, input);
        scanned += Math.max(0, (match === null ? input.length : match.index + match[0].length) - start);
        return match;
      });
      let nodes: InlineNode[];
      try { nodes = parseInline(text); } finally { closer.mockRestore(); }
      expect(scanned).toBeGreaterThan(0);
      expect(scanned).toBeLessThanOrEqual(10 * text.length);
      return nodes;
    };
    for (const part of ["[a", "\\(", "_a ", "__a ", "a$", ":codex-file-citation{"]) {
      const line = (length: number): string => part.repeat(Math.ceil(length / part.length));
      for (const length of [20_000, 200_000]) expect(counted(line(length))).toEqual([{ type: "text", value: line(length) }]);
    }
    for (const count of [4_000, 40_000]) expect(counted("[a](b".repeat(count))).toHaveLength(1);
    for (const count of [3_000, 30_000]) expect(counted("__a b_ ".repeat(count))).toHaveLength(count * 2);
    for (const part of ['[a](b "', "[a](b '", "[a](b (", '[a](b  "c"', "[a](b (c)"]) {
      for (const count of [1_000, 10_000]) expect(counted(part.repeat(count))).toEqual([{ type: "text", value: part.repeat(count) }]);
    }
    const asBefore = /(`[^`\n]+`|\\\(.+?\\\)|\[[^\]\n]+\]\([^\s)]+(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\)|<https?:\/\/[^\s<>]+>|file:\/\/\/[!#-;=?-_a-~]+|https?:\/\/[!-;=?-~]+|(?<![\w.@/-])www\.[!-;=?-~]+|\*\*[^*\n]+\*\*|(?<![\p{L}\p{N}\p{M}_])__(?=\S)[^\n]*?\S__(?![\p{L}\p{N}\p{M}_])|~~[^~\n]+~~|(?<!\*)\*[^*\n]+\*(?!\*)|(?<![\p{L}\p{N}\p{M}_])_(?=\S)[^\n]*?\S_(?![\p{L}\p{N}\p{M}_]))/gu;
    const found = (marks: Iterable<RegExpMatchArray>): string => [...marks].map((m) => `${m.index}:${m[0]}`).join("\n");
    const lines = everyLine(["_", "a", " ", "[", "](", ")", "\\(", "\\)", "\n"], 5);
    expect(lines.length).toBeGreaterThan(66_000);
    let marked = 0;
    for (const line of lines) {
      const marks = found(inlineMarks(line));
      expect(`${line}: ${marks}`).toBe(`${line}: ${found(line.matchAll(asBefore))}`);
      if (marks !== "") marked += 1;
    }
    expect(marked).toBeGreaterThan(1000);
    let titled = 0;
    const titles = everyLine(["[a](b", " ", '"', "'", "(", ")"], 6);
    expect(titles.length).toBeGreaterThan(55_000);
    for (const line of titles) {
      const marks = found(inlineMarks(line));
      expect(`${line}: ${marks}`).toBe(`${line}: ${found(line.matchAll(asBefore))}`);
      if (/^\d+:\[a\]\(b .*\)$/m.test(marks)) titled += 1;
    }
    expect(titled).toBeGreaterThan(40);
    const withAngles = /\[[^\]\n]+\]\((?:<(?:[^<>\n\\]|\\[^\n])+>|[^\s)<][^\s)]*)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\)/gu;
    let angled = 0;
    const angles = everyLine(["[a](", "[a](<", "<", ">", "\\", " ", '"', ")", "b"], 5);
    expect(angles.length).toBeGreaterThan(66_000);
    for (const line of angles) {
      const marks = found(inlineMarks(line));
      expect(`${line}: ${marks}`).toBe(`${line}: ${found(line.matchAll(withAngles))}`);
      if (/^\d+:\[a\]\(</m.test(marks)) angled += 1;
    }
    expect(angled).toBeGreaterThan(100);
  }, 20_000);

  it("reads a line of angle destinations that never close in linear time", () => {
    for (const part of ["[a](<", "[a](<b\\>", '[a](<b> "', "[a](<b> (", "[a](<\\"]) {
      expect(linear((size) => part.repeat(size / part.length), 200_000, (line) => parseInline(line))).toHaveLength(1);
    }
  });

  it("reads a line of dollars that never closes in linear time", () => {
    for (const part of ["$a ", "$5 ", "$a\\$", " $a$b"]) linear((size) => part.repeat(size / part.length), 200_000, (line) => parseInline(line));
  });

  it("adds an item's lines to it without copying the item at every line", () => {
    const [list] = linear((lines) => `- a\n${"  x\n".repeat(lines)}`, 48_000, (text) => parseMarkdown(text)) as [ListBlock];
    expect(list.items).toHaveLength(1);
    expect(list.items[0]?.content).toHaveLength(96_001);
  });

  it("stops nesting emphasis after a few levels, and keeps what is inside as text", () => {
    const depth = (nodes: InlineNode[]): number => {
      let levels = 0;
      for (let level = nodes; level.length > 0; levels += 1) level = level.flatMap((n) => "children" in n ? n.children : []);
      return levels;
    };
    const nodes = linear((count) => `${"_".repeat(count)} x`, 48_000, (text) => parseInline(text));
    expect(depth(nodes)).toBeLessThan(20);
    expect(JSON.stringify(nodes)).toContain("_".repeat(40_000));
    expect(parseInline("**a _b ~~c~~_**")).toEqual([{ type: "strong", children: [{ type: "text", value: "a " }, { type: "em", children: [{ type: "text", value: "b " }, { type: "del", children: [{ type: "text", value: "c" }] }] }] }]);
    expect(depth(parseInline(`${"__".repeat(8)}a${"__".repeat(8)}`))).toBe(9);
    const sixteen = `${"__".repeat(16)}a\`x\`b${"__".repeat(16)}`;
    expect(JSON.stringify(parseInline(sixteen))).toContain('{"type":"code","value":"x"}');
    expect(JSON.stringify(parseInline(`[${sixteen}](https://x.dev)`))).toContain('{"type":"code","value":"x"}');
  });

  it("reads a heading or an item whose text holds a line separator, without trying every split of its spaces", () => {
    expect(linear((spaces) => `# ${" ".repeat(spaces)}a\u2028b`, 48_000, (t) => parseMarkdown(t))[0]).toEqual({ type: "heading", level: 1, content: [{ type: "text", value: "a\u2028b" }] });
    expect((linear((spaces) => `- ${" ".repeat(spaces)}a\u2028b`, 48_000, (t) => parseMarkdown(t))[0] as ListBlock).items).toEqual([{ content: [{ type: "text", value: "a\u2028b" }] }]);
    linear((spaces) => `1. ${" ".repeat(spaces)}\u2029`, 48_000, (t) => parseMarkdown(t));
  });

  it("shows a formula nested beyond reason as its source, without asking KaTeX", async () => {
    for (const formula of ["x", "\\frac{1}{2}", "{".repeat(100) + "}".repeat(100), "\\{".repeat(500), "{}".repeat(5000)]) expect(mathNestsTooDeep(formula)).toBe(false);
    expect(mathNestsTooDeep("{".repeat(101))).toBe(true);
    const fractions = `${"\\frac{1}{".repeat(4000)}x${"}".repeat(4000)}`;
    expect(mathNestsTooDeep(fractions)).toBe(true);
    const katex = await loadKatex();
    const asked = spyOn(katex, "renderToString");
    try {
      const html = renderMd(`\\[${fractions}\\]\n\n\\(\\frac{1}{2}\\)`);
      expect(html).toContain("\\frac{1}{\\frac{1}{");
      expect(html).toContain("katex-html");
      expect(asked.mock.calls.map(([formula]) => formula)).toEqual(["\\frac{1}{2}"]);
    } finally { asked.mockRestore(); }
  });
  it("heals a streaming line of thousands of brackets or marks in linear time", () => {
    linear((size) => "[".repeat(size) + "]".repeat(size), 100_000, healStreamingMarkdown);
    linear((size) => "[a](".repeat(size), 100_000, healStreamingMarkdown);
    linear((size) => "**a ~~b `c ".repeat(size), 20_000, healStreamingMarkdown);
  });
});

describe("numbered lists as agents write them", () => {
  const lists = (source: string) => parseMarkdown(source).map((b) => b.type === "list" ? { start: b.start ?? 1, items: b.items.length } : b.type);

  it("shows an ordered list's numbers as written when they skip, and counts up a list written all one number", () => {
    const numbers = (source: string) => { const b = parseMarkdown(source)[0]; return b?.type === "list" ? b.items.map((item) => item.number ?? null) : null; };
    for (const [src, expected] of [
      ["1. Let's try moge3\n4. Sam would be nice", [1, 4]], ["2. b\n1. a", [2, 1]], ["1. a\n2. b\n5. e", [1, 2, 5]],
      ["1. a\n2. b\n3. c", [null, null, null]], ["3. c\n4. d", [null, null]], ["1. a\n1. b\n1. c", [null, null, null]],
      ["1. a\n1. b\n1. c\n2. d", [null, null, null, null]], ["1. a\n2. b\n3. c\n5. e", [1, 2, 3, 5]], ["- a\n- b", [null, null]],
      ["3000000000. a\n1. b", [null, null]],
    ] as [string, (number | null)[]][]) expect(numbers(src)).toEqual(expected);
    const parent = parseMarkdown("1. a\n   3. x\n   7. y\n2. b")[0];
    expect(parent?.type === "list" && parent.items.map((i) => i.number ?? null)).toEqual([null, null]);
    const nested = parent?.type === "list" ? parent.items[0]?.blocks?.[0] : undefined;
    expect(nested?.type === "list" && nested.items.map((i) => i.number)).toEqual([3, 7]);
    const html = renderMd("1. a\n12. b");
    expect(html).toContain('<li value="1"><span>a</span></li><li value="12"><span>b</span></li>');
    expect(html).toMatch(/--markdown-list-digits:2/);
    expect(renderMd("1. a\n2. b")).not.toContain("value=");
    expect(renderMd("1. a\n100000000000000000000. b")).not.toContain("value=");
  });

  it("tells the list how many digits its widest number has, as the browser numbers it (#1993)", () => {
    const digits = (source: string) => renderMd(source).match(/--markdown-list-digits:(\d+)/)?.[1] ?? null;
    for (const [src, expected] of [
      ["1. a\n2. b", null], ["9. a\n10. b", "2"], ["99. a\n100. b", "3"], ["0. a", null], ["- a\n- b", null],
      ["2147483647. a", "10"], ["100000000000000000000. a", null],
    ] as const) expect(digits(src)).toBe(expected);
    expect(renderMd("100. a\n    1. b")).toMatch(/--markdown-list-digits:3[^>]*><li><span>a<\/span><ol class="markdown-list"><li>/);
  });

  it("reads a task list item's box as checked or open, and keeps the rest as its text", () => {
    const [block] = parseMarkdown("- [x] done\n- [ ] open\n- [X] also done\n- [ ]\n- [y] not a box\n- plain");
    expect((block as ListBlock).items.map((item) => [item.checked, item.content])).toEqual([
      [true, [{ type: "text", value: "done" }]], [false, [{ type: "text", value: "open" }]], [true, [{ type: "text", value: "also done" }]],
      [false, []], [undefined, [{ type: "text", value: "[y] not a box" }]], [undefined, [{ type: "text", value: "plain" }]],
    ]);
    const html = renderMd("1. step\n   - [x] done\n   - [ ] open");
    const done = /<li class="markdown-task"><span class="markdown-task-box" role="checkbox" aria-checked="true" aria-disabled="true" aria-labelledby="([^"]+)"><svg[^]*?<\/svg><\/span><span id="([^"]+)"><span>done<\/span><\/span><\/li>/.exec(html);
    const open = /<li class="markdown-task"><span class="markdown-task-box" role="checkbox" aria-checked="false" aria-disabled="true" aria-labelledby="([^"]+)"><\/span><span id="([^"]+)"><span>open<\/span><\/span><\/li>/.exec(html);
    expect(done).not.toBeNull(); expect(open).not.toBeNull();
    expect(done?.[1]).toBe(done?.[2]!); expect(open?.[1]).toBe(open?.[2]!); expect(open?.[1]).not.toBe(done?.[1]);
    expect(renderMd("- [ ]")).toContain('<span class="markdown-task-box" role="checkbox" aria-checked="false" aria-disabled="true" aria-label="Empty task"></span>');
  });

  it("keeps one list across blank lines between its items", () => {
    expect(lists("1. a\n\n2. b\n\n3. c")).toEqual([{ start: 1, items: 3 }]);
  });

  it("goes on from its own number after a code block or other break, and starts where it says", () => {
    expect(lists("1. first\n```\ncode\n```\n2. second\n3. third")).toEqual([{ start: 1, items: 1 }, "code", { start: 2, items: 2 }]);
    expect(lists("3. three\n4. four")).toEqual([{ start: 3, items: 2 }]);
  });

  it("reads an item's indented lines as its own text, and an indented fence as code", () => {
    const src = "1. first\n   more about it\n2. second";
    expect(lists(src)).toEqual([{ start: 1, items: 2 }]);
    expect((parseMarkdown(src)[0] as ListBlock).items[0]!.content.map((n) => n.type === "text" ? n.value : "").join("")).toBe("first more about it");
    const fenced = parseMarkdown("1. run it\n   ```sh\n   bun test\n   ```\n2. then this");
    expect(fenced.map((b) => b.type)).toEqual(["list", "code", "list"]);
    expect(fenced[1]).toEqual({ type: "code", language: "sh", value: "bun test" });
  });

  it("shows a table indented under an item as a table in that item, not as the item's text", () => {
    const src = "1. **Two ways**\n   - Example:\n\n     | Way | Box |\n     |---|---|\n     | a | `[0,1]` |\n     | b | `[2,3]` |\n\n   - after it\n\n2. second";
    const blocks = parseMarkdown(src);
    expect(lists(src)).toEqual([{ start: 1, items: 2 }]);
    const nested = (blocks[0] as ListBlock).items[0]!.blocks?.[0] as ListBlock;
    expect(nested.items.map((e) => e.content)).toEqual([[{ type: "text", value: "Example:" }], [{ type: "text", value: "after it" }]]);
    expect(nested.items[0]?.blocks?.[0]).toMatchObject({ type: "table", header: [[{ value: "Way" }], [{ value: "Box" }]], rows: [[[{ value: "a" }], [{ type: "code", value: "[0,1]" }]], [[{ value: "b" }], [{ type: "code", value: "[2,3]" }]]] });
  });

  it("goes on counting after a table in an item, the way agents number every item 1.", () => {
    const source = "1. first\n\n   | a | b |\n   |---|---|\n   | 1 | 2 |\n\n1. second\n1. third";
    expect(lists(source)).toEqual([{ start: 1, items: 3 }]);
    const html = renderMd(source);
    expect(html).toContain('<ol class="markdown-list"><li><span>first</span><div class="markdown-table-wrap"><table>');
    expect(html.match(/<ol/g)).toHaveLength(1);
  });

  it("keeps a table and a nested list under one item in the order they were written", () => {
    const [list] = parseMarkdown("- item\n  - sub\n\n  | a | b |\n  |---|---|\n  | 1 | 2 |\n\n  - more\n- next");
    expect((list as ListBlock).items[0]?.blocks?.map((b) => b.type)).toEqual(["list", "table", "list"]);
    expect((list as ListBlock).items).toHaveLength(2);
  });

  it("keeps an item's text after its table below the table", () => {
    const source = "1. Before\n\n   | A | B |\n   |---|---|\n   | x | y |\n\n   After the table.\n   And more.\n\n   Another paragraph.\n\n1. Next";
    expect(lists(source)).toEqual([{ start: 1, items: 2 }]);
    const item = (parseMarkdown(source)[0] as ListBlock).items[0]!;
    expect(item.content).toEqual([{ type: "text", value: "Before" }]);
    expect(item.blocks).toMatchObject([{ type: "table" }, { type: "paragraph", lines: [[{ value: "After the table." }], [{ value: "And more." }]] }, { type: "paragraph", lines: [[{ value: "Another paragraph." }]] }]);
    expect(renderMd(source)).toContain("</table></div><p>");
  });

  it("ends the list at a quote after an item's table, as before tables nested", () => {
    expect(blockTypes("1. Before\n\n   | A | B |\n   |---|---|\n   | x | y |\n\n   > Note\n\n1. Next")).toEqual(["list", "blockquote", "list"]);
  });

  it("ends an item's table at the next item or a line outside the item", () => {
    const [list] = parseMarkdown("- item\n  | A | B |\n  |---|---|\n  | x | y |\n- next | value");
    expect((list as ListBlock).items.map((i) => i.content)).toEqual([[{ type: "text", value: "item" }], [{ type: "text", value: "next | value" }]]);
    expect((list as ListBlock).items[0]?.blocks?.[0]).toMatchObject({ type: "table", rows: [[[{ value: "x" }], [{ value: "y" }]]] });
    expect(blockTypes("- item\n  | A | B |\n  |---|---|\n  | x | y |\nnot | in it")).toEqual(["list", "paragraph"]);
  });

  it("keeps both of two nested lists under one item", () => {
    const [list] = parseMarkdown("- item\n  - bullet\n  1. step");
    expect((list as ListBlock).items[0]?.blocks?.map((b) => b.type === "list" && b.ordered)).toEqual([false, true]);
  });

  it("escapes markup in a table cell inside a list item", () => {
    const html = renderMd("- item\n\n  | <b>x</b> | y |\n  |---|---|\n  | <script>alert(1)</script> | <img src=x onerror=alert(1)> |");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain("<script"); expect(html).not.toContain("<img"); expect(html).not.toContain("<b>");
  });
});

describe("quotes nested beyond reason", () => {
  it("parses a line of thousands of quote marks without overflowing the stack", () => {
    const blocks = parseMarkdown(`${">".repeat(30_000)} deep\n\nafter`);
    expect(blocks.map((b) => b.type)).toEqual(["blockquote", "paragraph"]);
    let depth = 0;
    for (let b = blocks[0]; b?.type === "blockquote"; b = b.blocks[0]) depth += 1;
    expect(depth).toBe(33);
  });

  it("still nests the quotes people write", () => {
    const [outer] = parseMarkdown("> one\n> > two");
    expect(outer?.type === "blockquote" && outer.blocks.map((b) => b.type)).toEqual(["paragraph", "blockquote"]);
  });

  it("reads ![alt](src) as an image whose fallback is the `!` and the link it was", () => {
    expect(parseInline("see ![a pic](img/a.png) now")).toEqual([
      { type: "text", value: "see " },
      { type: "image", alt: "a pic", src: "img/a.png", fallback: [{ type: "text", value: "!" }, { type: "file", path: "img/a.png", children: [{ type: "text", value: "a pic" }] }] },
      { type: "text", value: " now" },
    ]);
    expect(parseInline("![x](https://a.dev/x.png)")[0]).toMatchObject({ type: "image", fallback: [{ type: "text", value: "!" }, { type: "link", href: "https://a.dev/x.png" }] });
  });
});

describe("file paths in output", () => {
  const LOG = "/tmp/editor-shot/t00000.png (1600, 1000) -> (1255, 960)\ndisplay image 1: [image/png]";
  const render = (element: ReturnType<typeof createElement>, open: ((path: string) => void) | null): string => {
    const origError = console.error;
    return withProperties(console, { error: (...args: unknown[]) => { if (!String(args[0]).includes("useLayoutEffect")) origError(...args); } }, () => renderElement(element, open));
  };
  const opener = (): void => {};

  it("opens the files a log in a plain code block names, and leaves code in a language alone", () => {
    const plain = render(createElement(Markdown, { children: `\`\`\`\n${LOG}\n\`\`\`` }), opener);
    expect(plain).toContain(`<button type="button" class="markdown-file" title="Open /tmp/editor-shot/t00000.png">/tmp/editor-shot/t00000.png</button> (1600, 1000)`);
    expect(plain).not.toContain("Open image/png");
    expect(render(createElement(Markdown, { children: '```ts\nimport { a } from "./lib/a.ts";\n```' }), opener)).not.toContain("markdown-file");
    expect(render(createElement(Markdown, { children: '```rust\ninclude_str!("./private/key.pem");\n```' }), opener)).not.toContain("markdown-file");
    expect(render(createElement(Markdown, { children: `\`\`\`log\n${LOG}\n\`\`\`` }), opener)).toContain("markdown-file");
    expect(render(createElement(Markdown, { children: `\`\`\`\n${LOG}\n\`\`\`` }), null)).not.toContain("markdown-file");
  });

  it("links a tool output's paths, keeping its text, and leaves a huge output plain", () => {
    expect(render(createElement("pre", null, linkFilePaths(LOG, opener)), opener))
      .toBe(`<pre><button type="button" class="markdown-file" title="Open /tmp/editor-shot/t00000.png">/tmp/editor-shot/t00000.png</button> (1600, 1000) -&gt; (1255, 960)\ndisplay image 1: [image/png]</pre>`);
    expect(linkFilePaths("no paths here", opener)).toBe("no paths here");
    const huge = `${"x".repeat(FILE_LINK_LIMIT)} /tmp/a/b.png`;
    expect(linkFilePaths(huge, opener)).toBe(huge);
    expect(linkFilePaths(LOG, null)).toBe(LOG);
    const listing = Array.from({ length: FILE_LINK_COUNT + 1 }, (_, i) => `/tmp/a/${i}.png`).join(" ");
    expect(linkFilePaths(listing, opener)).toBe(listing);
  });

  it("measures a code block's links by the whole block, not line by line", () => {
    const dense = Array.from({ length: 20 }, () => "/tmp/a.png ".repeat(1_500).trim()).join("\n");
    expect(dense.length).toBeGreaterThan(FILE_LINK_LIMIT);
    expect(render(createElement(HighlightedCode, { code: dense, language: null, open: opener }), opener)).not.toContain("markdown-file");
    expect(render(createElement(HighlightedCode, { code: "/tmp/a.png\n/tmp/b.png", language: null, open: opener }), opener).match(/markdown-file/g)).toHaveLength(2);
  });
});

describe("a reply still streaming", () => {
  const heal = (source: string): MarkdownBlock[] => parseMarkdown(healStreamingMarkdown(source));
  /** Every word drawn as text, never as code: what a reader would see as raw marks. */
  const plainWords = (blocks: MarkdownBlock[]): string[] => {
    const words: string[] = [];
    const inline = (nodes: InlineNode[]): void => {
      for (const node of nodes) {
        if (node.type === "text") words.push(node.value);
        else if (node.type === "strong" || node.type === "em" || node.type === "del" || node.type === "link" || node.type === "file") inline(node.children);
      }
    };
    for (const block of blocks) {
      if (block.type === "paragraph") block.lines.forEach(inline);
      else if (block.type === "heading") inline(block.content);
      else if (block.type === "list") for (const item of block.items) inline(item.content);
      else if (block.type === "blockquote") words.push(...plainWords(block.blocks));
    }
    return words;
  };

  it("closes a mark still waiting for its closer on the last line", () => {
    expect(heal("hello **bold text still coming")).toEqual([{ type: "paragraph", lines: [[{ type: "text", value: "hello " }, { type: "strong", children: [{ type: "text", value: "bold text still coming" }] }]] }]);
    expect(heal("use `run tes")).toEqual([{ type: "paragraph", lines: [[{ type: "text", value: "use " }, { type: "code", value: "run tes" }]] }]);
    expect(heal("- ~~old")).toMatchObject([{ type: "list", items: [{ content: [{ type: "del", children: [{ type: "text", value: "old" }] }] }] }]);
    expect(heal("**bold `code")).toEqual([{ type: "paragraph", lines: [[{ type: "strong", children: [{ type: "text", value: "bold " }, { type: "code", value: "code" }] }]] }]);
  });

  it("shows a link's words while its address arrives, and holds back an image until it is whole", () => {
    expect(heal("see [the docs](https://example.com/pa")).toEqual([{ type: "paragraph", lines: [[{ type: "text", value: "see the docs" }]] }]);
    expect(heal("see ![a chart](charts/a.pn")).toEqual([{ type: "paragraph", lines: [[{ type: "text", value: "see " }]] }]);
  });

  it("holds back a mark nothing follows yet", () => {
    for (const tail of ["**", "*", "_", "~", "`"]) expect(healStreamingMarkdown(`hello ${tail}`)).toBe("hello ");
    expect(healStreamingMarkdown("para\n``")).toBe("para\n");
  });

  it("leaves code, formulas and marks that open nothing as written", () => {
    for (const source of ["```py\nx = **a", "> ```\n> x = **a", "$$\nx **y", "2 * 3", "snake_case_na", "array[i", "x [a] y", "\\*not", "see https://example.com/_drafts/*",
      "the price is $a*b$ and then", "\\(a*b\\) and then", "**https://example.com** and more", "src/*.ts and more", "*.test.ts files", "a*b and c", "call arr[0](args with more", "done **bold** and `c` and [l](https://a.b)."]) {
      expect(healStreamingMarkdown(source)).toBe(source);
    }
    expect(healStreamingMarkdown("```\ncode\n```\n**after")).toBe("```\ncode\n```\n**after**");
    // a fence or formula as parseMarkdown reads it: a no-break space after `>`, `\r` line ends, a quote that ended, a formula's own closer
    for (const source of [">\u00a0```js\n> // **bold", "Intro\r```js\rconst x = `1", "$$\na \\]\ny = **z", "Product: \\(a *", "See <https://example.com/a*"]) {
      expect(healStreamingMarkdown(source)).toBe(source.replace(/\r/g, "\n"));
    }
    expect(healStreamingMarkdown("> ```js\n> a\n**result")).toBe("> ```js\n> a\n**result**");
    expect(healStreamingMarkdown("$$\nx^2\n$$\n**result")).toBe("$$\nx^2\n$$\n**result**");
  });

  it("heals bold after a letter or onto a quote, and a link whose words would read as more than words as a link to nowhere", () => {
    expect(healStreamingMarkdown("이것은**중요")).toBe("이것은**중요**");
    expect(healStreamingMarkdown('**"quoted')).toBe('**"quoted**');
    expect(healStreamingMarkdown("2**10 and")).toBe("2**10 and");
    expect(heal("[# Heading](https://exa")).toEqual([{ type: "paragraph", lines: [[{ type: "text", value: "# Heading" }]] }]);
    expect(heal("[Site: <https://a.example>](https://b.example/")).toEqual([{ type: "paragraph", lines: [[{ type: "text", value: "Site: <https://a.example>" }]] }]);
    expect(heal("See ![diagram")).toEqual([{ type: "paragraph", lines: [[{ type: "text", value: "See " }]] }]);
  });

  it("never shows a mark as text at any point of a reply, and draws the whole reply as it is", () => {
    const reply = "Run **bun test** first, then read [the guide](https://example.com/guide) and `src/app.ts`.\n\n- **Fast** path uses ~~old~~ new code\n- see _notes_ here";
    for (let end = 1; end <= reply.length; end += 1) {
      const shown = plainWords(heal(reply.slice(0, end))).join("");
      for (const mark of ["**", "~", "`", "](", "_"]) expect({ end, shown, has: shown.includes(mark) }).toEqual({ end, shown, has: false });
    }
    expect(healStreamingMarkdown(reply)).toBe(reply);
  });

});
