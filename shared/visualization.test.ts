import { describe, expect, it } from "bun:test";
import { parseMarkdown } from "./markdown.ts";
import { visualizationName, visualizationReference, visualizationTitle } from "./visualization.ts";

const directive = (data: unknown) => `\uE200visualize\uE202${JSON.stringify(data)}\uE201`;
const answer = (source: string) => parseMarkdown(source, 0, false, true);
const txt = (value: string) => [{ type: "text" as const, value }];
const LINE = directive({ path: "/repo/diagram.html" });
const BLOCK = { type: "visualization" as const, path: "/repo/diagram.html" };

describe("Codex visualization references", () => {
  it("is a block only where a chat answer asks for it: any other Markdown keeps the reference as the text it is", () => {
    expect([
      answer(`Before\n${LINE}`).map((each) => each.type),
      parseMarkdown(`Before\n${LINE}`), parseMarkdown(`Before\n${LINE}`, 0, true),
      parseMarkdown(`- Item\n  ${LINE}\n- Next`), parseMarkdown(`> ${LINE}`), answer(`> ${LINE}`),
    ]).toEqual([
      ["paragraph", "visualization"],
      [{ type: "paragraph", lines: [txt("Before"), txt(LINE)] }], [{ type: "paragraph", lines: [txt("Before"), txt(LINE)] }],
      [{ type: "list", ordered: false, items: [{ content: [...txt("Item"), ...txt(" "), ...txt(LINE)] }, { content: txt("Next") }] }],
      [{ type: "blockquote", blocks: [{ type: "paragraph", lines: [txt(LINE)] }] }],
      [{ type: "blockquote", blocks: [BLOCK] }],
    ]);
  });

  it("recognizes an absolute HTML file, metadata and Windows paths as a block between prose", () => {
    const rich = directive({ path: "/repo/도식 with spaces.html", mode: "wide", title: " Before / After " });
    expect([answer(`Before\n${rich}\nAfter`), visualizationReference(directive({ path: "C:\\work\\diagram.HTM" }))]).toEqual([
      [{ type: "paragraph", lines: [txt("Before")] }, { type: "visualization", path: "/repo/도식 with spaces.html", title: "Before / After" }, { type: "paragraph", lines: [txt("After")] }],
      { path: "C:\\work\\diagram.HTM" },
    ]);
  });

  it("leaves fenced/inline examples, unfinished JSON and unsupported targets as text", () => {
    expect([answer(`\`\`\`text\n${LINE}\n\`\`\``)[0]?.type, answer(`Example: ${LINE}`)[0]?.type]).toEqual(["code", "paragraph"]);
    for (const data of [null, [], { path: "https://example.org/a.html" }, { path: "//host/a.html" }, { path: "/\\host/share/a.html" }, { path: "\\\\host\\share\\a.html" }, { path: "\\/host/share/a.html" }, { path: "relative/a.html" }, { path: "/repo/a.svg" }, { path: "/repo/a.html\n" }, { path: "/repo/a.html", title: 2 }]) {
      expect([visualizationReference(directive(data)), answer(directive(data))[0]?.type]).toEqual([null, "paragraph"]);
    }
    for (const bad of [LINE.slice(0, -1), "\uE200visualize\uE202{bad}\uE201", directive({ path: "/" + "a".repeat(17_000) + ".html" })]) {
      expect(visualizationReference(bad)).toBeNull();
    }
  });

  it("draws a reference indented under a list item in that item, and the list goes on after it", () => {
    expect([
      answer(`1. First\n   ${LINE}\n   More about first\n1. Second`),
      answer(`- The flow:\n\n  ${LINE}\n  ${LINE}\n- Next`),
      answer(`- Outer\n  - Inner\n    ${LINE}\n- Next`),
      answer(`- The flow:\n${LINE}\n- Next`).map((each) => each.type),
      answer(`- The flow:\n  it reads ${LINE}`),
    ]).toEqual([
      [{ type: "list", ordered: true, items: [{ content: txt("First"), blocks: [BLOCK, { type: "paragraph", lines: [txt("More about first")] }] }, { content: txt("Second") }] }],
      [{ type: "list", ordered: false, items: [{ content: txt("The flow:"), blocks: [BLOCK, BLOCK] }, { content: txt("Next") }] }],
      [{ type: "list", ordered: false, items: [{ content: txt("Outer"), blocks: [{ type: "list", ordered: false, items: [{ content: txt("Inner"), blocks: [BLOCK] }] }] }, { content: txt("Next") }] }],
      ["list", "visualization", "list"],
      [{ type: "list", ordered: false, items: [{ content: [...txt("The flow:"), ...txt(" "), ...txt(`it reads ${LINE}`)] }] }],
    ]);
    for (const source of [`1. First\n   ${LINE}\n1. Second`, `- The flow:\n\n  ${LINE}\n- Next`, `- The flow:\n${LINE}\n- Next`]) {
      expect(JSON.stringify(answer(source))).not.toContain("\uE200");
    }
  });

  it("draws the same card for every mode, also one this app has never seen", () => {
    for (const mode of ["wide", "inline", "unknown", 3, null, { nested: true }]) {
      expect([visualizationReference(directive({ path: "/repo/a.html", mode, title: "A" })), answer(directive({ path: "/repo/a.html", mode }))])
        .toEqual([{ path: "/repo/a.html", title: "A" }, [{ type: "visualization", path: "/repo/a.html" }]]);
    }
  });

  it("names a card by the file's own name, and shows the reference's title only beside it", () => {
    const long = visualizationName(`/repo/${"x".repeat(300)}-final.html`);
    expect([
      visualizationName("/repo/out/report.html"), visualizationName("C:\\work\\out/diagram.HTM"),
      visualizationName("/repo/report\u202Efdp.html"), visualizationName("/repo/a\u200Bb\u2066c\uFEFF.html"),
      [...long].length, long.startsWith("xxxx"), long.endsWith("xxxxx-final.html"), long.includes("\u2026"),
      visualizationTitle({ path: "/repo/a.html", title: "Before \u202E/ After\t now" }),
      [...visualizationTitle({ path: "/repo/a.html", title: "t".repeat(200) })!].length,
      visualizationTitle({ path: "/repo/a.html" }), visualizationTitle({ path: "/repo/a.html", title: "a.html" }),
      visualizationTitle({ path: "/repo/a.html", title: "\u200B\u202E" }),
      visualizationReference(directive({ path: "/repo/report\u202Efdp.html", title: "x" }))?.path,
    ]).toEqual([
      "report.html", "diagram.HTM", "reportfdp.html", "abc.html", 80, true, true, true,
      "Before / After now", 120, null, null, null, "/repo/report\u202Efdp.html",
    ]);
  });
});
