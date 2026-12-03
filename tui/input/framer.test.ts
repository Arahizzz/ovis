import { describe, expect, it } from "bun:test";
import { ESC_WAIT_MS, ESC_WAIT_SLOW_MS, PASTE_LIMIT_BYTES, REPLY_WAIT_MS, SEQUENCE_DROP_MS, SEQUENCE_LIMIT_BYTES } from "../model/deadlines.ts";
import { bytes, expectEveryWay, feedReads, normalize, raw, readWays, T0 } from "../testing/input-runs.ts";
import type { InputEvent, Unstamped } from "./decode.ts";
import { Framer } from "./framer.ts";

const ESCAPE = { type: "key", key: "ESCAPE", mods: {}, action: "press" } as const;
const UP = { type: "key", key: "ARROW_UP", mods: {}, action: "press" } as const;
const kinds = (events: readonly InputEvent[]) => events.map((e) => e.type);

describe("esc", () => {
  it("handles lone ESC, slow modes, split mouse report, and introducer deadlines", () => {
    const f = new Framer();
    expect([f.feed(bytes("\x1b"), T0), f.deadline(), f.tick(T0 + ESC_WAIT_MS - 1), f.tick(T0 + ESC_WAIT_MS), f.deadline()])
      .toEqual([[], T0 + ESC_WAIT_MS, [], [{ ...ESCAPE, at: T0 }], undefined]);

    for (const modes of [{ mouse: true }, { kitty: true }]) {
      const slow = new Framer();
      slow.setModes(modes);
      slow.feed(bytes("\x1b"), T0);
      expect([slow.tick(T0 + ESC_WAIT_SLOW_MS - 1), normalize(slow.tick(T0 + ESC_WAIT_SLOW_MS))]).toEqual([[], [ESCAPE]]);
    }

    const m = new Framer();
    m.setModes({ mouse: true });
    m.feed(bytes("\x1b["), T0);
    expect([m.tick(T0 + ESC_WAIT_MS), normalize(m.feed(bytes("<0;3;4M"), T0 + ESC_WAIT_MS + 1))])
      .toEqual([[], [{ type: "mouse", action: "press", button: "left", mods: {}, col: 2, row: 3 }]]);

    const intro = new Framer();
    intro.feed(bytes("\x1b"), T0);
    intro.feed(bytes("["), T0 + 20);
    expect([intro.deadline(), intro.tick(T0 + 49), intro.tick(T0 + 50)])
      .toEqual([T0 + 20 + ESC_WAIT_MS, [], [{ type: "key", key: "BRACKET_LEFT", mods: { alt: true }, action: "press", text: "[", unshifted: "[", at: T0 }]]);

    const arrow = new Framer();
    arrow.feed(bytes("\x1b"), T0);
    expect(arrow.feed(bytes("[A"), T0 + ESC_WAIT_MS - 1)).toEqual([{ ...UP, at: T0 }]);
  });

  it("handles Alt introducers, trailing ESC on dropped strings, ESC pairs, and drop deadlines", () => {
    for (const [introducer, key, unshifted] of [["]", "BRACKET_RIGHT", "]"], ["P", "P", "p"], ["_", "MINUS", "-"]] as const) {
      const f = new Framer();
      expect([f.feed(bytes(`\x1b${introducer}`), T0), f.deadline(), f.tick(T0 + ESC_WAIT_MS), normalize(f.feed(bytes("abc\r"), T0 + ESC_WAIT_MS + 1))])
        .toEqual([[], T0 + ESC_WAIT_MS, [{ type: "key", key, mods: { alt: true }, action: "press", text: introducer, unshifted, at: T0 }], [{ type: "text", text: "abc" }, { type: "key", key: "ENTER", mods: {}, action: "press" }]]);
    }

    const escAt = T0 + SEQUENCE_DROP_MS - 1;
    const arrow = new Framer();
    arrow.feed(bytes("\x1b]11;x"), T0);
    arrow.feed(bytes("\x1b"), escAt);
    expect(arrow.feed(bytes("[A"), T0 + SEQUENCE_DROP_MS)).toEqual([{ type: "unknown", raw: "\x1b]11;x", at: T0 }, { ...UP, at: escAt }]);

    const lone = new Framer();
    lone.feed(bytes("\x1b]11;x"), T0);
    lone.feed(bytes("\x1b"), escAt);
    expect([lone.tick(T0 + SEQUENCE_DROP_MS), lone.deadline(), lone.tick(escAt + ESC_WAIT_MS - 1), lone.tick(escAt + ESC_WAIT_MS)])
      .toEqual([[{ type: "unknown", raw: "\x1b]11;x", at: T0 }], escAt + ESC_WAIT_MS, [], [{ ...ESCAPE, at: escAt }]]);

    expectEveryWay(bytes("\x1b\x1b"), [ESCAPE, ESCAPE]);
    expectEveryWay(bytes("\x1ba"), [{ type: "key", key: "A", mods: { alt: true }, action: "press", text: "a", unshifted: "a" }]);

    const delayed = new Framer();
    delayed.feed(bytes("\x1b"), T0);
    expect(normalize(delayed.feed(bytes("a"), T0 + ESC_WAIT_MS))).toEqual([ESCAPE, { type: "text", text: "a" }]);

    const cut = new Framer();
    expect([cut.feed(bytes("\x1b[<"), T0), cut.deadline(), cut.tick(T0 + ESC_WAIT_SLOW_MS), cut.tick(T0 + SEQUENCE_DROP_MS - 1), cut.tick(T0 + SEQUENCE_DROP_MS), cut.deadline()])
      .toEqual([[], T0 + SEQUENCE_DROP_MS, [], [], [{ type: "unknown", raw: "\x1b[<", at: T0 }], undefined]);

    const longer = new Framer();
    longer.feed(bytes("\x1b[1"), T0);
    longer.feed(bytes(";5"), T0 + 400);
    expect([longer.deadline(), longer.tick(T0 + 499), longer.tick(T0 + 500)]).toEqual([T0 + 500, [], [{ type: "unknown", raw: "\x1b[1;5", at: T0 }]]);
  });
});

describe("paste", () => {
  const PASTE = "\x1b[200~a\nb\x1b[201~rest";

  it("frames split pastes, BOM, buffer reuse, embedded ESC, size limits, and reset", () => {
    expectEveryWay(bytes(PASTE), [{ type: "paste", text: "a\nb", complete: true }, { type: "text", text: "rest" }]);
    expectEveryWay(bytes("a\uFEFFb"), [{ type: "text", text: "a\uFEFFb" }]);
    expectEveryWay(bytes("\x1b[200~\uFEFFabc\x1b[201~"), [{ type: "paste", text: "\uFEFFabc", complete: true }]);
    expectEveryWay(bytes("\x1b[200~x\x1by\x1b[20z\x1b[201~"), [{ type: "paste", text: "x\x1by\x1b[20z", complete: true }]);

    const wait = new Framer();
    const cut = PASTE.indexOf("\x1b[201~") + 3;
    expect([wait.feed(bytes(PASTE.slice(0, cut)), T0), wait.deadline(), wait.tick(T0 + 60_000), wait.feed(bytes(PASTE.slice(cut)), T0 + 60_001)])
      .toEqual([[], undefined, [], [{ type: "paste", text: "a\nb", complete: true, at: T0 }, { type: "text", text: "rest", at: T0 + 60_001 }]]);

    const copy = new Framer();
    const reused = Buffer.from("abc");
    copy.feed(bytes("\x1b[200~"), T0);
    copy.feed(reused, T0 + 1);
    reused.write("xyz");
    expect(normalize(copy.feed(bytes("\x1b[201~"), T0 + 2))).toEqual([{ type: "paste", text: "abc", complete: true }]);

    const fits = feedReads([bytes("\x1b[200~"), new Uint8Array(PASTE_LIMIT_BYTES).fill(0x61), bytes("\x1b[201~")]);
    expect([fits.length, fits[0]?.type, fits[0]?.type === "paste" && [fits[0].complete, fits[0].text.length]]).toEqual([1, "paste", [true, PASTE_LIMIT_BYTES]]);
    expect(normalize(feedReads([bytes("\x1b[200~"), new Uint8Array(PASTE_LIMIT_BYTES + 1).fill(0x61), bytes("\x1b[201~z")])))
      .toEqual([{ type: "paste", text: "", complete: false }, { type: "text", text: "z" }]);

    const over = new Framer();
    expect([
      over.feed(Buffer.concat([bytes("\x1b[200~"), new Uint8Array(PASTE_LIMIT_BYTES + 1).fill(0x61)]), T0),
      over.feed(bytes("more of the paste\x1b[A"), T0 + 1),
      over.feed(bytes("\x1b[201~y"), T0 + 2),
    ]).toEqual([[{ type: "paste", text: "", complete: false, at: T0 }], [], [{ type: "text", text: "y", at: T0 + 2 }]]);

    const rst = new Framer();
    rst.setModes({ mouse: true });
    rst.feed(bytes("\x1b[200~never ends"), T0);
    rst.reset();
    expect(rst.feed(bytes("x"), T0 + 1)).toEqual([{ type: "text", text: "x", at: T0 + 1 }]);
    rst.feed(bytes("\x1b"), T0 + 2);
    rst.reset();
    expect([rst.deadline(), rst.tick(T0 + 60_000)]).toEqual([undefined, []]);
    rst.feed(bytes("\x1b"), T0 + 3);
    expect(rst.deadline()).toBe(T0 + 3 + ESC_WAIT_SLOW_MS);
  });
});

describe("hangul once", () => {
  const HANGUL = bytes("\u{D55C}\u{AE00}");

  it("reassembles UTF-8 across every cut offset and holds across arbitrary delays", () => {
    expect(HANGUL).toHaveLength(6);
    for (let cut = 1; cut < HANGUL.length; cut++) {
      const events = feedReads([HANGUL.subarray(0, cut), HANGUL.subarray(cut)]);
      expect([kinds(events).every((k) => k === "text"), events.map((e) => (e.type === "text" ? e.text : "")).join("")]).toEqual([true, "\u{D55C}\u{AE00}"]);
    }
    const f = new Framer();
    expect([f.feed(HANGUL.subarray(0, 2), T0), f.deadline(), f.tick(T0 + 60_000), f.feed(HANGUL.subarray(2), T0 + 60_001)])
      .toEqual([[], undefined, [], [{ type: "text", text: "\u{D55C}\u{AE00}", at: T0 }]]);
  });
});

describe("replies", () => {
  const OSC_11 = "\x1b]11;rgb:1e1e/1e1e/2e2e";
  const COLOUR = { type: "reply", kind: "color", data: "11;rgb:1e1e/1e1e/2e2e" } as const;
  const probing = (f: Framer) => f.expectReplies(T0);
  const TIMEOUT = { type: "reply", kind: "timeout", data: "" };

  it("decodes probe replies, live display updates, DA1 termination, and reply timeouts", () => {
    expectEveryWay(bytes(`${OSC_11}\x07`), [COLOUR, TIMEOUT], probing);
    expectEveryWay(bytes(`${OSC_11}\x1b\\`), [COLOUR, TIMEOUT], probing);
    expectEveryWay(bytes(`${OSC_11}\x07`), [{ type: "unknown", raw: `${OSC_11}\x07` }]);

    const wire = bytes(`a\x1b[?997;1n${OSC_11}\x1b\\\x1b[6;20;9tb`);
    const wanted: Unstamped[] = [
      { type: "text", text: "a" }, { type: "reply", kind: "scheme", data: "1" }, COLOUR,
      { type: "reply", kind: "cellSize", data: "20;9" }, { type: "text", text: "b" },
    ];
    for (let cut = 0; cut <= wire.length; cut++) {
      const f = new Framer(true);
      expect([...f.feed(wire.subarray(0, cut), T0), ...f.feed(wire.subarray(cut), T0)].map(({ at: _at, ...e }) => e)).toEqual(wanted);
    }

    expectEveryWay(bytes("\x1b[?1u\x1b[?2026;2$y\x1b[6;16;8tx\x1b[A"), [
      { type: "reply", kind: "kittyFlags", data: "1" }, { type: "reply", kind: "mode", data: "2026;2" },
      { type: "reply", kind: "cellSize", data: "16;8" }, { type: "text", text: "x" }, UP, TIMEOUT,
    ], probing);
    expectEveryWay(bytes(`\x1b[?62;22c${OSC_11}\x07`), [{ type: "reply", kind: "deviceAttributes", data: "62;22" }, { type: "unknown", raw: `${OSC_11}\x07` }], probing);

    const t = new Framer();
    t.expectReplies(T0);
    expect([t.deadline(), t.tick(T0 + REPLY_WAIT_MS - 1), t.tick(T0 + REPLY_WAIT_MS), t.deadline(), kinds(t.feed(bytes(`${OSC_11}\x07`), T0 + REPLY_WAIT_MS + 1))])
      .toEqual([T0 + REPLY_WAIT_MS, [], [{ type: "reply", kind: "timeout", data: "", at: T0 + REPLY_WAIT_MS }], undefined, ["unknown"]]);
  });
});

describe("robustness", () => {
  const random = (seed: number) => {
    let s = seed;
    return () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  };
  const MIB = 1024 * 1024;
  const PIECES = ["hello ", "한글 ", "😀", "\r", "\x7f", "\x01", "\x1ba", "\x1b[A", "\x1b[1;5C", "\x1b[3~", "\x1bOP", "\x1b[97;5u", "\x1b[27;2;65~",
    "\x1b[<0;12;7M", "\x1b[<0;12;7m", "\x1b[<65;3;3M", "\x1b[I", "\x1b[O", "\x1b[200~pasted\n한 줄\x1b[201~", "\x1b]11;rgb:0/0/0\x07", "\x1b[?1u"];

  const readInChunks = (input: Uint8Array, next: () => number) => {
    const f = new Framer();
    const out: InputEvent[] = [];
    for (let at = 0; at < input.length;) { const n = 1 + Math.floor(next() * 4096); out.push(...f.feed(input.subarray(at, at + n), T0)); at += n; }
    out.push(...f.tick(T0 + 60_000));
    return out;
  };

  it("is chunk-invariant over 1 MiB random/mixed streams, caps unterminated sequences, and drops trailing partial sequences consistently", () => {
    const next = random(18);
    const noise = Uint8Array.from({ length: MIB }, () => Math.floor(next() * 256));
    const parts: Uint8Array[] = [];
    for (let size = 0; size < MIB;) { const p = bytes(PIECES[Math.floor(next() * PIECES.length)]!); parts.push(p); size += p.length; }
    for (const input of [noise, Buffer.concat(parts)]) {
      const whole = normalize(readInChunks(input, () => 1));
      expect(whole.length).toBeGreaterThan(0);
      expect([normalize(readInChunks(input, next)), normalize(readInChunks(input, next))]).toEqual([whole, whole]);
    }
    const capped = feedReads([bytes("\x1b]11;"), new Uint8Array(2 * MIB).fill(0x41)]);
    expect([kinds(capped), capped[0]?.type === "unknown" && capped[0].raw.length]).toEqual([["unknown"], SEQUENCE_LIMIT_BYTES]);
    for (const { reads } of readWays(raw("ab\x1b[1;5"))) {
      expect(normalize(feedReads(reads))).toEqual([{ type: "text", text: "ab" }, { type: "unknown", raw: "\x1b[1;5" }]);
    }
  });
});
