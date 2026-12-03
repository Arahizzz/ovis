import { describe, expect, it } from "bun:test";

import { isBoxGlyph } from "./terminalBoxGlyphs.ts";

describe("box-drawing glyph classification", () => {
  it("matches every line and block character except the diagonals", () => {
    for (let code = 0x2500; code <= 0x259f; code++) {
      const char = String.fromCodePoint(code);
      const diagonal = code >= 0x2571 && code <= 0x2573;
      expect([char, isBoxGlyph(char)]).toEqual([char, !diagonal]);
    }
    for (const other of ["a", "한", "→", "●", " "]) {
      expect(isBoxGlyph(other)).toBe(false);
    }
  });

  it("matches Powerline separators U+E0B0-E0B7 only", () => {
    for (let code = 0xe0b0; code <= 0xe0b7; code++) {
      expect(isBoxGlyph(String.fromCodePoint(code))).toBe(true);
    }
    expect(isBoxGlyph("\ue0a0")).toBe(false);
    expect(isBoxGlyph("\ue0b8")).toBe(false);
    expect(isBoxGlyph("\uf07b")).toBe(false);
  });
});
