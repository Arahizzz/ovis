import { describe, expect, it } from "bun:test";
import { INSERT_MAX_BYTES, INSERT_MAX_UNITS, insertTextProblem } from "./terminal-insert.ts";

const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;

describe("insertTextProblem", () => {
  it("accepts one-line text up to unit/byte caps and refuses invalid, multiline, or over-long inputs", () => {
    const widest = "한".repeat(INSERT_MAX_UNITS);
    expect(new TextEncoder().encode(widest).length).toBeLessThanOrEqual(INSERT_MAX_BYTES);
    for (const ok of ["git status", "a b 한글 😀", "a".repeat(INSERT_MAX_UNITS), widest]) expect(insertTextProblem(ok)).toBeNull();
    for (const bad of [
      "a\tb", undefined, 42, "", paste("one"), paste(""), "x\x1b[201~y", "a\x03", "\x1b[A", "a\x7f", "a\u0085",
      "😀".slice(0, 1), "😀".slice(1), `abc${"😀".slice(0, 1)}`,
    ]) expect(insertTextProblem(bad)).toMatchObject({ code: "invalid_insert_text" });
    for (const multi of ["one\rtwo", "one\ntwo", "ls\r", "\n", "one\r\n", paste("one\rtwo"), paste("one\ntwo")]) {
      expect(insertTextProblem(multi)).toMatchObject({ code: "unsafe_multiline" });
    }
    for (const over of ["a".repeat(INSERT_MAX_UNITS + 1), `${widest}a`]) expect(insertTextProblem(over)).toMatchObject({ code: "insert_too_long" });
  });
});
