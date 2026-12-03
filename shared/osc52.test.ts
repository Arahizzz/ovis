import { describe, expect, it } from "bun:test";
import { MAX_OSC52_BYTES, parseOsc52 } from "./osc52.ts";

const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

describe("parseOsc52", () => {
  it.each([
    [`c;${b64("hello")}`, "hello"], [`p;${b64("hello")}`, "hello"], [`s;${b64("hello")}`, "hello"],
    [`c;${b64("한글 paste 📋")}`, "한글 paste 📋"], [`c;${b64("y".repeat(MAX_OSC52_BYTES))}`, "y".repeat(MAX_OSC52_BYTES)],
    ["c;?", null], ["c;", null], ["no-semicolon", null], ["", null], ["c;!!!not-base64!!!", null],
    [`c;${b64("x".repeat(MAX_OSC52_BYTES + 1))}`, null],
  ] as const)("parses %s", (input, expected) => expect(parseOsc52(input)).toBe(expected));
});
