import { describe, expect, it } from "bun:test";
import { coversAny, displayText, followLateFaces, glyphFit, iconScale, oversizedIcon, stretchedView, textPresentation, type LateFace } from "./terminalGlyphs.ts";

// iPhone Safari at 13px: Menlo cells are 7.84px, Hangul from Apple SD Gothic Neo 11.24px
const IOS_CELL = 7.8367;
const IOS_HANGUL = 11.245;
const ICON_RANGE = "U+e000-f8ff, U+f0000-ffffd";
const HANGUL_RANGE = "U+3131-318e, U+ac00-d7a3";
const STACK = '"Symbols Nerd Font Mono", Pretendard Variable, Menlo, "Noto Sans Mono CJK KR", "Ovis Hangul Mono", monospace';

describe("glyphFit & icons", () => {
  it("stretches, scales, centers, or leaves glyphs alone according to cell width", () => {
    const hangul = glyphFit(2 * IOS_CELL - IOS_HANGUL, IOS_HANGUL, IOS_CELL)!;
    expect(hangul.stretch).toBe(1.1);
    expect(hangul.scale * hangul.stretch).toBeCloseTo(1.2, 6);
    expect(IOS_HANGUL * hangul.scale * hangul.stretch + hangul.spacing).toBeCloseTo(2 * IOS_CELL, 6);
    expect(hangul.spacing).toBeGreaterThan(0);

    const em1 = glyphFit(2 * IOS_CELL - 13, 13, IOS_CELL)!;
    expect(em1.scale).toBe(1);
    expect(13 * em1.stretch).toBeCloseTo(0.9 * 2 * IOS_CELL, 6);
    expect(em1.spacing).toBeCloseTo(0.1 * 2 * IOS_CELL, 6);

    expect([
      glyphFit(1.04, 13, 7.02),
      glyphFit(IOS_CELL - 3.25, 3.25, IOS_CELL),
      glyphFit(0.6, 4, 4.6),
      glyphFit(2 * IOS_CELL - 17, 17, IOS_CELL),
    ]).toEqual([null, { scale: 1, stretch: 1, spacing: IOS_CELL - 3.25 }, null, null]);
  });

  it("identifies oversized Nerd Font icons and scales runs to fit their cells", () => {
    for (const [ch, adv, cell, want] of [
      ["\uf07b", 13, 6.5, true], ["\u{f0219}", 13, 7.8, true], ["\uf07b", 7, 6.5, false],
      ["👍", 13, 6.5, false], ["①", 13, 6.5, false], ["a", 13, 6.5, false],
    ] as const) expect(oversizedIcon(ch, adv, cell)).toBe(want);
    expect([iconScale([13, 13], 6.5), iconScale([13, 10], 6.5), iconScale([6], 6.5)]).toEqual([0.5, 0.5, 1]);
  });
});

describe("textPresentation, displayText, coversAny & stretchedView", () => {
  it("handles text presentation, NFC composition, unicode-range coverage, and stretched transforms", () => {
    expect([
      textPresentation("⏺ ✔"), textPresentation("⏺\ufe0fX"), textPresentation("⏺⏺\ufe0f"),
      textPresentation("⏺\ufe0e"), textPresentation("😀#1 ●"),
    ]).toEqual(["⏺\ufe0e ✔\ufe0e", null, null, null, null]);

    expect([
      displayText("Tie\u0302\u0301ng a\u0306\u0309"),
      displayText("\u1112\u1161\u11ab\u1100\u1173\u11af"),
      displayText("한글 ﾊﾝｶｸ ㄱㅏ abc"),
    ]).toEqual(["Tiếng ẳ", "한글", "한글 ﾊﾝｶｸ ㄱㅏ abc"]);

    for (const [range, text, want] of [
      [HANGUL_RANGE, "[나라]", true], [HANGUL_RANGE, "ab ㄱ", true], [HANGUL_RANGE, "abc 漢字", false],
      ["u+7c", "a|b", true], ["U+AC00-D7A3", "한", true], ["U+4??", "\u04ff", true], ["U+4??", "\u0500", false], ["U+0-10FFFF", "🙂", true],
    ] as const) expect(coversAny(range, text)).toBe(want);

    for (const [move, stretch, want] of [
      ["translateX(min(0px, calc(40px - 100%)))", "scaleX(1.1)", "translateX(min(0px, calc(40px - 110%))) scaleX(1.1)"],
      ["translateX(min(0px, -100% + 40px))", "scaleX(1.1)", "translateX(min(0px, calc(40px - 110%))) scaleX(1.1)"],
      ["translateX(min(0px, calc(-3.5px - 100%)))", "scaleX(1.1)", "translateX(min(0px, calc(-3.5px - 110%))) scaleX(1.1)"],
      ["translateX(min(0px, -100% - 3.5px))", "scaleX(1.1)", "translateX(min(0px, calc(-3.5px - 110%))) scaleX(1.1)"],
      ["", "scaleX(1.08)", "scaleX(1.08)"],
      ["translateX(min(0px, calc(40px - 100%)))", "", "translateX(min(0px, calc(40px - 100%)))"],
    ] as const) expect(stretchedView(move, stretch)).toBe(want);
  });
});

interface FakeFace extends LateFace { status: string; arrive(): void; fail(): void }

const face = (family: string, unicodeRange: string, status = "unloaded"): FakeFace => {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const fake: FakeFace = {
    family, unicodeRange, status, loaded: promise,
    arrive: () => { fake.status = "loaded"; resolve(); },
    fail: () => { fake.status = "error"; reject(new Error("network")); },
  };
  return fake;
};

const follow = (faces: FakeFace[]) => {
  const frames: (() => void)[] = [];
  let arrivals = 0;
  const late = followLateFaces(faces, (cb) => { frames.push(cb); }, () => { arrivals += 1; });
  return { late, frames, arrivals: () => arrivals, runFrames: () => { for (const cb of frames.splice(0)) cb(); } };
};
const settled = (faces: FakeFace[]) => Promise.allSettled(faces.map((f) => f.loaded));

describe("followLateFaces", () => {
  it("coalesces arrivals within a frame and re-measures for later chunks, partial failures, and case-insensitive families", async () => {
    const icons = face('"Symbols Nerd Font Mono"', ICON_RANGE);
    const regular = face("Ovis Hangul Mono", HANGUL_RANGE), bold = face("Ovis Hangul Mono", HANGUL_RANGE);
    const f1 = follow([icons, regular, bold]);
    f1.late.ask(STACK, "\uf07b 가");
    icons.arrive(); regular.arrive();
    await settled([icons, regular]);
    expect(f1.frames).toHaveLength(1);
    f1.runFrames();
    expect(f1.arrivals()).toBe(1);
    bold.arrive();
    await settled([bold]);
    f1.runFrames();
    expect(f1.arrivals()).toBe(2);

    const a = face("Pretendard Variable", "U+ac00-b097"), b = face("Pretendard Variable", "U+b098-d7a3");
    const f2 = follow([a, b]);
    f2.late.ask(STACK, "가나");
    a.fail(); b.arrive();
    await settled([a, b]);
    f2.runFrames();
    expect(f2.arrivals()).toBe(1);

    const loading = face("Pretendard Variable", "U+ac00-b097", "loading"), later = face("Pretendard Variable", "U+b098-d7a3");
    const f3 = follow([loading, later]);
    f3.late.ask(STACK, "가"); f3.late.ask(STACK, "a나");
    loading.fail(); later.arrive();
    await settled([loading, later]);
    f3.runFrames();
    expect(f3.arrivals()).toBe(1);

    const chunk = face('"Pretendard Variable"', "U+ac00-d7a3");
    const f4 = follow([chunk]);
    f4.late.ask('"Symbols Nerd Font Mono", "pretendard variable", Menlo, monospace', "나");
    chunk.arrive();
    await settled([chunk]);
    f4.runFrames();
    expect(f4.arrivals()).toBe(1);
  });

  it("ignores irrelevant faces, handles box-drawing fallback & stop()", async () => {
    const ignored = [
      face("Ovis Hangul Mono", HANGUL_RANGE, "loaded"), face("Ovis Hangul Mono", HANGUL_RANGE, "error"),
      face('"JetBrains Mono Web"', "U+0-10ffff"), face('"Symbols Nerd Font Mono"', ICON_RANGE),
    ];
    const f1 = follow(ignored);
    f1.late.ask(STACK, "가");
    for (const each of ignored) each.arrive();
    await settled(ignored);
    expect(f1.frames).toHaveLength(0);

    const lines1 = face("Late Lines", "U+2500-257F");
    const f2 = follow([lines1]);
    f2.late.ask("Late Lines, monospace", "\u2500", true);
    lines1.arrive();
    await settled([lines1]);
    expect(f2.frames).toHaveLength(0);
    f2.late.ask("Late Lines, monospace", "\u2500");
    f2.runFrames();
    expect(f2.arrivals()).toBe(1);
    f2.late.ask("Late Lines, monospace", "\u2500");
    expect(f2.frames).toHaveLength(0);

    const lines2 = face("Late Lines", "U+2500-257F");
    const f3 = follow([lines2]);
    f3.late.ask("Late Lines, monospace", "\u2500", true);
    f3.late.ask("Late Lines, monospace", "\u2502");
    lines2.arrive();
    await settled([lines2]);
    f3.runFrames();
    expect(f3.arrivals()).toBe(1);

    const icons = face('"Symbols Nerd Font Mono"', ICON_RANGE), hangul = face("Ovis Hangul Mono", HANGUL_RANGE);
    const f4 = follow([icons, hangul]);
    f4.late.ask(STACK, "\uf07b가");
    icons.arrive();
    await settled([icons]);
    f4.late.stop();
    f4.runFrames();
    hangul.arrive();
    await settled([hangul]);
    expect([f4.frames.length, f4.arrivals()]).toEqual([0, 0]);
  });
});
