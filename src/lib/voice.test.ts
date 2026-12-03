import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { VoiceEvent } from "../../shared/voice.ts";
import { stubGlobals, stubProperties } from "./test-helpers.ts";
import {
  applyDictation, barScales, classifyRelease, createSpeechGate, createVoiceEngine, dictationLocale,
  insertAtCaret, levelFromRms, micErrorReason, pickRecorderMime, pickVoiceEngine, readVoiceEvents,
  replaceIfUnchanged, smoothLevel, SPEECH_HANG_MS, speechErrorReason, transcribeLanguage,
  voiceErrorFromCode, voiceKeywords, type InsertedSpan,
} from "./voice.ts";

async function collect(chunks: Array<string | Uint8Array>): Promise<VoiceEvent[]> {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(c) { for (const chunk of chunks) c.enqueue(typeof chunk === "string" ? enc.encode(chunk) : chunk); c.close(); },
  });
  const events: VoiceEvent[] = [];
  for await (const event of readVoiceEvents(stream)) events.push(event);
  return events;
}

describe("voice helpers", () => {
  it("pickRecorderMime prefers webm/opus, then mp4, webm, ogg, or null", () => {
    expect(pickRecorderMime(() => true)).toEqual({ mimeType: "audio/webm;codecs=opus", extension: "webm" });
    expect(pickRecorderMime((t) => t !== "audio/webm;codecs=opus")).toEqual({ mimeType: "audio/mp4", extension: "m4a" });
    expect(pickRecorderMime((t) => t === "audio/webm" || t === "audio/ogg;codecs=opus")).toEqual({ mimeType: "audio/webm", extension: "webm" });
    expect(pickRecorderMime((t) => t === "audio/ogg;codecs=opus")).toEqual({ mimeType: "audio/ogg;codecs=opus", extension: "ogg" });
    expect(pickRecorderMime(() => false)).toBeNull();
  });

  it("classifyRelease keeps a tap and finishes a hold from 300 ms", () => {
    expect([0, 299, 300, 2000].map(classifyRelease)).toEqual(["keep", "keep", "finish", "finish"]);
  });

  it("smoothLevel attacks faster than it releases and converges over time", () => {
    const rise = smoothLevel(0, 1, 30), fall = 1 - smoothLevel(1, 0, 30);
    expect(rise).toBeGreaterThan(fall);
    expect(rise).toBeGreaterThan(0);
    expect(rise).toBeLessThan(1);
    expect(smoothLevel(0.4, 1, 0)).toBe(0.4);
    expect(smoothLevel(0, 1, 1000)).toBeCloseTo(1, 3);
    expect(smoothLevel(1, 0, 5000)).toBeCloseTo(0, 3);
  });

  it("levelFromRms maps silence to 0, speech into the range, loud to 1", () => {
    expect([levelFromRms(0), levelFromRms(Number.NaN), levelFromRms(1)]).toEqual([0, 0, 1]);
    expect(levelFromRms(0.01)).toBeCloseTo(0.4, 5);
  });

  it("barScales returns seven bounded bars with center >= edges and animates over level and time", () => {
    for (const level of [0, 0.1, 0.5, 1, 2, -1]) {
      for (const time of [0, 137, 900, 4321, 99999]) {
        const bars = barScales(level, time);
        expect(bars).toHaveLength(7);
        for (const bar of bars) { expect(bar).toBeGreaterThanOrEqual(0.12); expect(bar).toBeLessThanOrEqual(1); }
        expect(bars[3]!).toBeGreaterThanOrEqual(bars[0]!);
        expect(bars[3]!).toBeGreaterThanOrEqual(bars[6]!);
      }
    }
    expect(barScales(0.8, 500)[3]!).toBeGreaterThan(barScales(0.1, 500)[3]!);
    expect(barScales(0, 0)).not.toEqual(barScales(0, 900));
    expect(barScales(0.5, 0)).not.toEqual(barScales(0.5, 250));
  });
});

describe("readVoiceEvents", () => {
  it("joins split chunks, trailing lines, blank lines, multi-byte UTF-8 and errors", async () => {
    expect(await collect(['{"type":"del', 'ta","te', 'xt":"안녕"}\n'])).toEqual([{ type: "delta", text: "안녕" }]);
    expect(await collect(['\n{"type":"delta","text":"git "}\n\n', '  \n{"type":"done","text":"git status"}\n{"type":"polished","text":"git status"}'])).toEqual([
      { type: "delta", text: "git " }, { type: "done", text: "git status" }, { type: "polished", text: "git status" },
    ]);
    const bytes = new TextEncoder().encode('{"type":"done","text":"한"}\n');
    const cut = bytes.indexOf(0xed) + 1;
    expect(await collect([bytes.slice(0, cut), bytes.slice(cut)])).toEqual([{ type: "done", text: "한" }]);
    expect(await collect(['{"type":"error","code":"provider_error","message":"boom"}\n'])).toEqual([{ type: "error", code: "provider_error", message: "boom" }]);
    await expect(collect(['{"type":"other"}\n'])).rejects.toThrow("unexpected voice event");
  });
});

describe("insertAtCaret and replaceIfUnchanged", () => {
  it.each([
    ["", 0, 0, "hello", { value: "hello", start: 0, end: 5 }],
    ["run", 3, 3, "the tests", { value: "run the tests", start: 4, end: 13 }],
    ["run ", 4, 4, "tests", { value: "run tests", start: 4, end: 9 }],
    ["line\n", 5, 5, "next", { value: "line\nnext", start: 5, end: 9 }],
    ["open old file", 5, 8, "src/app.ts", { value: "open src/app.ts file", start: 5, end: 15 }],
    ["abcdef", 2, 4, "X", { value: "ab X ef", start: 3, end: 4 }],
    ["a", 1, 1, "  b  ", { value: "a b", start: 2, end: 3 }],
    ["abc", 1, 2, "   ", { value: "abc", start: 1, end: 2 }],
  ] as const)("insertAtCaret(%j, %i, %i, %j)", (v, s, e, text, expected) => {
    expect(insertAtCaret(v, s, e, text)).toEqual(expected);
  });

  it("replaceIfUnchanged swaps only when span still holds the raw text", () => {
    expect(replaceIfUnchanged("say 어 hello world", { start: 4, end: 17 }, "어 hello world", "Hello, world.")).toEqual({ value: "say Hello, world.", end: 17 });
    expect(replaceIfUnchanged("say hullo world", { start: 4, end: 15 }, "hello world", "Hello, world.")).toBeNull();
    expect(replaceIfUnchanged("short", { start: 2, end: 40 }, "ort", "x")).toBeNull();
  });
});

describe("engine, locale, language, errors and keywords", () => {
  it.each([
    ["auto", true, true, true, { engine: "server", unavailableReason: null }],
    ["auto", false, true, true, { engine: "browser", unavailableReason: null }],
    ["auto", false, true, false, { engine: null, unavailableReason: "not_configured" }],
    ["browser", true, true, true, { engine: "browser", unavailableReason: null }],
    ["browser", true, true, false, { engine: null, unavailableReason: "unsupported" }],
    ["server", true, true, true, { engine: "server", unavailableReason: null }],
    ["server", false, true, true, { engine: null, unavailableReason: "not_configured" }],
    ["server", true, false, true, { engine: null, unavailableReason: "unsupported" }],
  ] as const)("pickVoiceEngine(%s, %s, %s, %s)", (pref, hasKey, rec, speech, expected) => {
    expect(pickVoiceEngine(pref, hasKey, rec, speech)).toEqual(expected);
  });

  it("dictationLocale resolves UI language, browser fallback and explicit overrides", () => {
    for (const [pref, uiPref, ui, langs, expected] of [
      ["auto", "system", "ko", [], "ko-KR"], ["auto", "system", "ja", [], "ja-JP"],
      ["auto", "system", "zh", [], "zh-CN"], ["auto", "system", "en", [], "en-US"],
      ["auto", "system", "en", ["hu-HU", "en-US"], "hu-HU"], ["auto", "system", "en", ["de"], "de"],
      ["auto", "system", "ko", ["de-DE", "ko-KR"], "de-DE"], ["auto", "system", "en", ["*"], "en-US"],
      ["auto", "system", "en", ["hu"], "hu"], ["auto", "system", "en", ["fil-PH"], "en-US"],
      ["auto", "system", "ko", ["ko", "en"], "ko-KR"], ["auto", "system", "en", ["en-GB"], "en-US"],
      ["auto", "system", "ja", ["ja"], "ja-JP"], ["auto", "system", "zh", ["zh-TW"], "zh-CN"],
      ["auto", "system", "zh", ["zh-Hant-TW"], "zh-CN"], ["auto", "system", "en", ["en-US", "hu"], "en-US"],
      ["auto", "ko", "ko", ["hu-HU"], "ko-KR"], ["hu-HU", "en", "en", ["en-US"], "hu-HU"],
      ["pt-BR", "system", "en", ["de-DE"], "pt-BR"],
    ] as const) expect(dictationLocale(pref, uiPref, ui, langs)).toBe(expected);
  });

  it("transcribeLanguage sends the two-letter subtag or UI language", () => {
    for (const [locale, ui, expected] of [["hu-HU", "en", "hu"], ["zh-TW", "en", "zh"], ["DE", "ko", "de"], ["fil-PH", "en", "en"]] as const) {
      expect(transcribeLanguage(locale, ui)).toBe(expected);
    }
  });

  it("maps server, microphone and speech errors and sanitizes keywords", () => {
    for (const [code, reason] of [["voice_not_configured", "not_configured"], ["audio_too_large", "too_large"], ["provider_auth", "provider_auth"], ["provider_error", "provider"], [null, "provider"]] as const) {
      expect(voiceErrorFromCode(code)).toBe(reason);
    }
    expect([micErrorReason("NotAllowedError"), micErrorReason("NotFoundError")]).toEqual(["permission", "no_mic"]);
    for (const [code, reason] of [["no-speech", null], ["not-allowed", "permission"], ["service-not-allowed", "speech_unavailable"], ["audio-capture", "no_mic"], ["network", "network"]] as const) {
      expect(speechErrorReason(code)).toBe(reason);
    }
    expect(voiceKeywords([" git ", "", "git", "bun test"])).toEqual(["git", "bun test"]);
    expect(voiceKeywords(Array.from({ length: 80 }, (_, i) => `k${i}`))).toHaveLength(50);
    expect(voiceKeywords(["x".repeat(200), "y".repeat(80), "z".repeat(81)])).toEqual(["y".repeat(80)]);
  });
});

describe("createSpeechGate", () => {
  const run = (gate: ReturnType<typeof createSpeechGate>, rms: number, from: number, ms: number) => {
    const changes: Array<[number, string]> = [];
    for (let now = from; now < from + ms; now += 16) { const c = gate.step(rms, now); if (c) changes.push([now, c]); }
    return changes;
  };

  it("opens on speech, stays open across short pauses, adapts to noise floor and holds long sentences", () => {
    const g1 = createSpeechGate();
    expect(run(g1, 0, 0, 1500)).toEqual([]);
    expect(g1.everOpened).toBe(false);
    expect(run(g1, 0.05, 1504, 32)).toEqual([[1504, "open"]]);
    expect(g1.everOpened).toBe(true);

    const g2 = createSpeechGate();
    run(g2, 0.05, 0, 500);
    expect(run(g2, 0, 496, SPEECH_HANG_MS - 100)).toEqual([]);
    expect(g2.open).toBe(true);
    const closes = run(g2, 0, 496 + SPEECH_HANG_MS - 100, 400);
    expect(closes).toHaveLength(1);
    expect(closes[0]![1]).toBe("close");
    expect(closes[0]![0] - g2.lastLoudAt).toBeGreaterThanOrEqual(SPEECH_HANG_MS);

    const g3 = createSpeechGate();
    expect(run(g3, 0.008, 0, 3000)).toEqual([]);
    expect(run(g3, 0.015, 3000, 200)).toEqual([]);
    expect(run(g3, 0.08, 3200, 32)).toEqual([[3200, "open"]]);

    expect(run(createSpeechGate(), 0.1, 0, 30_000)).toEqual([[0, "open"]]);
  });
});

describe("applyDictation", () => {
  const end = (value: string) => ({ start: value.length, end: value.length });
  const applied = (...args: Parameters<typeof applyDictation>) => {
    const next = applyDictation(...args);
    if (next === null || next === "too_long") throw new Error(`not applied: ${String(next)}`);
    return next;
  };

  it("puts each take's polish on its own words, even when a later take finished first", () => {
    const spans = new Map<number, InsertedSpan>();
    let box = applied("", end(""), spans, { take: 1, phase: "raw", text: "음 git status 봐줘" }).value;
    box = applied(box, end(box), spans, { take: 2, phase: "raw", text: "그리고 커밋" }).value;
    expect(box).toBe("음 git status 봐줘 그리고 커밋");
    box = applied(box, end(box), spans, { take: 1, phase: "polished", text: "git status 봐 줘." }).value;
    expect(box).toBe("git status 봐 줘. 그리고 커밋");
    box = applied(box, end(box), spans, { take: 2, phase: "polished", text: "그리고 커밋해 줘." }).value;
    expect(box).toBe("git status 봐 줘. 그리고 커밋해 줘.");
  });

  it("drops a polish for unknown, edited, selected, unchanged, offset-colliding or overwritten takes", () => {
    const spans = new Map<number, InsertedSpan>();
    expect(applyDictation("hi", end("hi"), spans, { take: 7, phase: "polished", text: "Hi." })).toBeNull();
    const box = applied("", end(""), spans, { take: 1, phase: "raw", text: "음 안녕" }).value;
    expect(applyDictation(`${box}하세요`.replace("음", "응"), end(box), spans, { take: 1, phase: "polished", text: "안녕." })).toBeNull();

    const s2 = new Map<number, InsertedSpan>();
    const sel = applied("", end(""), s2, { take: 1, phase: "raw", text: "run tests" }).value;
    expect(applyDictation(sel, { start: 4, end: 9 }, s2, { take: 1, phase: "polished", text: "Run tests." })).toBeNull();
    const same = applied("", end(""), s2, { take: 2, phase: "raw", text: "run tests" }).value;
    expect(applyDictation(same, end(same), s2, { take: 2, phase: "polished", text: "run tests" })).toBeNull();

    const s3 = new Map<number, InsertedSpan>(), draft = "um check tests";
    expect(applied(draft, { start: 0, end: 0 }, s3, { take: 1, phase: "raw", text: draft }).value).toBe(`${draft} ${draft}`);
    expect(applyDictation(draft, { start: 0, end: 0 }, s3, { take: 1, phase: "polished", text: "check tests" })).toBeNull();

    const s4 = new Map<number, InsertedSpan>();
    const first = applied("", end(""), s4, { take: 1, phase: "raw", text: "음 첫째" }).value;
    const second = applied(first, { start: 0, end: first.length }, s4, { take: 2, phase: "raw", text: "둘째" }).value;
    expect(second).toBe("둘째");
    expect(applyDictation(second, end(second), s4, { take: 1, phase: "polished", text: "첫째." })).toBeNull();
    expect(applied(second, end(second), s4, { take: 2, phase: "polished", text: "둘째." }).value).toBe("둘째.");
  });

  it("refuses a dictation that would push the box past its limit, keeping the draft after the caret", () => {
    const spans = new Map<number, InsertedSpan>();
    expect(applyDictation("앞 뒤", { start: 1, end: 1 }, spans, { take: 1, phase: "raw", text: "가나다라" }, 6)).toBe("too_long");
    expect(spans.size).toBe(0);
    expect(applyDictation("앞 뒤", { start: 1, end: 1 }, spans, { take: 2, phase: "raw", text: "가" }, 6)).toEqual({ value: "앞 가 뒤", caret: 3 });
    expect(applyDictation("앞 가 뒤", { start: 5, end: 5 }, spans, { take: 2, phase: "polished", text: "가나다" }, 6)).toBeNull();
  });
});

describe("createVoiceEngine", () => {
  class FakeStream {
    stopped = false;
    private readonly track = { readyState: "live", stop: () => { this.stopped = true; this.track.readyState = "ended"; } };
    getTracks() { return [this.track]; }
    getAudioTracks() { return [this.track]; }
  }
  class FakeRecorder {
    static made: FakeRecorder[] = [];
    state = "inactive"; mimeType = "audio/webm";
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    onstart: (() => void) | null = null; onstop: (() => void) | null = null;
    constructor(readonly stream: FakeStream) { FakeRecorder.made.push(this); }
    start() { this.state = "recording"; this.onstart?.(); }
    stop() { this.state = "inactive"; this.ondataavailable?.({ data: new Blob(["audio"]) }); this.onstop?.(); }
  }
  class FakeSpeech {
    static made: FakeSpeech[] = [];
    lang = ""; continuous = false; interimResults = false;
    onaudiostart: (() => void) | null = null; onresult = null; onerror = null; onend: (() => void) | null = null;
    constructor() { FakeSpeech.made.push(this); }
    start() { this.onaudiostart?.(); }
    stop() { this.onend?.(); }
    abort() { this.onend?.(); }
  }

  let micRequests: Array<(stream: FakeStream) => void> = [], frames: FrameRequestCallback[] = [];
  let uploads: Array<(response: Response) => void> = [], uploadedLanguages: Array<FormDataEntryValue | null> = [];
  let restoreGlobals: () => void, restoreNav: () => void;

  beforeEach(() => {
    micRequests = []; frames = []; uploads = []; uploadedLanguages = [];
    FakeRecorder.made = []; FakeSpeech.made = [];
    restoreGlobals = stubGlobals({
      document: { hidden: false }, MediaRecorder: FakeRecorder,
      requestAnimationFrame: (cb: FrameRequestCallback) => frames.push(cb), cancelAnimationFrame: () => undefined,
      fetch: (_url: string, init: RequestInit) => {
        expect(init.body).toBeInstanceOf(FormData);
        uploadedLanguages.push((init.body as FormData).get("language"));
        return new Promise<Response>((resolve) => { uploads.push(resolve); });
      },
    });
    restoreNav = stubProperties(navigator, { mediaDevices: { getUserMedia: () => new Promise<FakeStream>((resolve) => { micRequests.push(resolve); }) } });
  });
  afterEach(() => { restoreNav(); restoreGlobals(); });

  function engine(locale = "en-US", provider: "server" | "browser" = "server") {
    const states: string[] = [], texts: string[] = [], waiting: Array<{ state: string; resolve: () => void }> = [];
    const voice = createVoiceEngine({
      setState: (state) => {
        states.push(state);
        for (const w of waiting.splice(0)) if (w.state === state) w.resolve(); else waiting.push(w);
      },
      setElapsed: () => undefined, setSilent: () => undefined, setError: () => undefined,
      options: () => ({ mode: "chat", enabled: true, polish: false, onText: (r) => { texts.push(r.text); } }),
      engine: () => provider, language: () => ({ locale, ui: "en" }),
      recorder: () => ({ mimeType: "audio/webm", extension: "webm" }),
      speech: () => provider === "browser" ? FakeSpeech : null,
    });
    return { voice, states, texts, reached: (state: string) => new Promise<void>((resolve) => { waiting.push({ state, resolve }); }) };
  }
  const drain = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

  it("passes the selected full locale to browser recognition without uploading audio", () => {
    const { voice } = engine("hu-HU", "browser");
    try {
      voice.press();
      expect([FakeSpeech.made.length, FakeSpeech.made[0]?.lang, micRequests.length, uploads.length]).toEqual([1, "hu-HU", 0, 0]);
    } finally { voice.cancel(); }
  });

  it("uploads the selected language rather than the display language", async () => {
    const { voice, reached } = engine("hu-HU");
    try {
      voice.press(); micRequests[0]!(new FakeStream()); await drain();
      frames.pop()!(performance.now() + 1000);
      voice.press(); await drain();
      expect(uploadedLanguages).toEqual(["hu"]);
      const idle = reached("idle");
      uploads[0]!(new Response('{"type":"done","text":"teszt"}\n'));
      await idle;
    } finally { voice.cancel(); }
  });

  it("closes only its own stream when a cancelled microphone request answers after a newer one", async () => {
    const { voice } = engine();
    voice.press(); voice.cancel(); voice.press();
    expect(micRequests).toHaveLength(2);
    const stale = new FakeStream(), current = new FakeStream();
    micRequests[1]!(current); await drain();
    expect(FakeRecorder.made.map((r) => r.stream)).toEqual([current]);
    micRequests[0]!(stale); await drain();
    expect([stale.stopped, current.stopped]).toEqual([true, false]);
    voice.cancel();
  });

  it("starts no new take while an earlier one is still being transcribed", async () => {
    const { voice, states, texts, reached } = engine();
    voice.press(); micRequests[0]!(new FakeStream()); await drain();
    frames.pop()!(performance.now() + 1000);
    expect(states.at(-1)).toBe("recording");
    voice.press();
    expect(states.at(-1)).toBe("transcribing");
    await drain();
    expect(uploads).toHaveLength(1);
    voice.press();
    expect([states.at(-1), FakeRecorder.made.length]).toEqual(["transcribing", 1]);
    const idle = reached("idle");
    uploads[0]!(new Response('{"type":"done","text":"create the file"}\n'));
    await idle;
    expect(texts).toEqual(["create the file"]);
    voice.press(); await drain();
    expect(FakeRecorder.made).toHaveLength(2);
    voice.cancel();
  });
});
