import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { drawsColour, screenFromAnsi, typedDraft } from "../../shared/input-row.ts";
import { testTerminal, type TestTerminal } from "./ghostty/testTerminal.test-support.ts";
import { FrameGate, inputRowState, readScreen, readScreenLines, readsInputRow, type InputRowState, type ScreenSnapshot } from "./inputRow.ts";
import { SCREEN_AUTO_RETURN, watchReturn } from "./terminalPeek.ts";

const FIXTURES = join(import.meta.dir, "fixtures-input-rows");
const CLAUDE = join(import.meta.dir, "../../server/fixtures");

const parse = (term: TestTerminal, data: string): Promise<void> => new Promise((resolve) => term.write(data, resolve));
const terminal = (cols: number, rows = 40) => testTerminal({ cols, rows });
const readFixture = (rel: string): string => readFileSync(join(FIXTURES, rel), "utf8");
const columnsOf = (name: string): number => Number(/-(\d+)\.(?:ansi|txt)$/.exec(name)![1]);

async function withTerm<T>(cols: number, rows: number, fn: (term: TestTerminal) => Promise<T>): Promise<T> {
  const term = await terminal(cols, rows);
  try { return await fn(term); } finally { term.dispose(); }
}

async function screenOf(text: string, cols: number): Promise<ScreenSnapshot> {
  return withTerm(cols, 40, async (term) => {
    const rows = text.replace(/\r/g, "").split("\n").slice(0, 40);
    await parse(term, rows.map((row, i) => `\u001b[${i + 1};1H${row}`).join(""));
    return readScreen(term.buffer.active, term.cols, term.rows);
  });
}

const recorded = async (agent: string, name: string): Promise<InputRowState | null> =>
  inputRowState(agent, await screenOf(readFixture(`${agent}/${name}.ansi`), columnsOf(`${name}.ansi`)));

async function replay(agent: string, name: string): Promise<(InputRowState | null)[]> {
  const frames = readFixture(`${agent}/${name}.frames.jsonl`).trim().split("\n")
    .map((line) => JSON.parse(line) as { cols: number; rows: number; data: string });
  return withTerm(frames[0]!.cols, frames[0]!.rows, async (term) => {
    const gate = new FrameGate();
    term.onResize(() => gate.resized());
    const states: (InputRowState | null)[] = [];
    for (const frame of frames) {
      if (frame.cols !== term.cols || frame.rows !== term.rows) term.resize(frame.cols, frame.rows);
      const cut = Math.floor(frame.data.length / 2);
      for (const part of [frame.data.slice(0, cut), frame.data.slice(cut)]) {
        const stamp = gate.enqueue(part, true);
        await parse(term, part);
        if (gate.settle(stamp, true)) states.push(inputRowState(agent, readScreen(term.buffer.active, term.cols, term.rows)));
        else expect(part).toBe(frame.data.slice(0, cut));
      }
    }
    return states;
  });
}

function watch(agent: string, states: readonly (InputRowState | null)[]): { armed: boolean; returnedAt: number | null; manualAt: number | null } {
  let armed = false;
  for (const [index, state] of states.entries()) {
    if (state === null) continue;
    const step = watchReturn(agent, armed, state);
    if (step.step === "return") return { armed, returnedAt: index, manualAt: null };
    if (step.step === "manual") return { armed, returnedAt: null, manualAt: index };
    armed = step.armed;
  }
  return { armed, returnedAt: null, manualAt: null };
}

test.each([
  ["preserves spaces across wraps but not hard line breaks", 5, `${"a".repeat(39)} b\r\nnext`, [`${"a".repeat(39)} b`, "next", "", ""]],
  ["rejects a wrapped line clipped at the screen top", 2, `${"a".repeat(81)}\r\nnext`, null],
] as const)("logical screen lines: %s", async (_label, rows, data, expected) => {
  await withTerm(40, rows, async (term) => {
    await parse(term, data);
    expect(readScreenLines(term.buffer.active, term.rows)).toEqual(expected as string[] | null);
  });
});

const EXPECTED: Record<string, Record<string, InputRowState>> = {
  claude: { "btw-open-119": "gone", "btw-closed-119": "ready", "btw-open-fullscreen-119": "gone", "btw-closed-fullscreen-119": "ready" },
  codex: {
    "permissions-idle-120": "ready", "permissions-idle-40": "ready", "permissions-open-120": "gone", "permissions-open-40": "gone",
    "permissions-closed-120": "ready", "permissions-closed-40": "ready",
    "theme-open-120": "gone", "theme-open-40": "gone", "statusline-open-120": "gone", "statusline-open-40": "gone",
    "rename-open-120": "gone", "rename-open-40": "gone", "rename-closed-40": "ready",
    "diff-open-120": "gone", "diff-open-40": "gone", "diff-closed-120": "gone", "diff-closed-q-120": "ready", "diff-closed-q-40": "ready",
    "cd-untrusted-repo-open-120": "gone", "cd-untrusted-repo-open-40": "gone", "cd-untrusted-repo-closed-120": "ready",
    "mention-closed-120": "draft",
  },
  omp: {
    "settings-idle-119": "ready", "settings-idle-40": "ready", "settings-open-119": "gone", "settings-open-40": "gone",
    "settings-closed-119": "ready", "settings-closed-40": "ready",
    "context-open-119": "covered", "context-open-40": "gone", "context-closed-119": "ready",
    "btw-open-119": "gone", "btw-open-40": "gone", "switch-open-119": "gone",
    "plan-open-119": "ready",
    "draft-empty-119": "gone", "draft-typed-119": "gone", "draft-lines-119": "gone", "draft-slash-119": "gone",
  },
  pi: {
    "draft-empty-119": "ready", "draft-typed-119": "draft", "draft-slash-119": "gone",
    "powerline-draft-empty-200": "ready", "powerline-draft-typed-200": "draft", "powerline-draft-multiline-200": "draft",
    "powerline-working-typed-200": "draft",
    "settings-idle-119": "ready", "settings-idle-40": "ready", "settings-open-119": "gone", "settings-open-40": "gone",
    "settings-closed-119": "ready", "settings-closed-40": "ready",
    "tree-open-119": "gone", "tree-open-40": "gone", "resume-open-119": "gone", "resume-open-40": "gone",
    "scoped-models-open-119": "gone", "scoped-models-open-40": "gone", "hotkeys-open-119": "ready",
  },
  gjc: {
    "settings-idle-119": "ready", "settings-idle-40": "ready", "settings-open-119": "gone", "settings-open-40": "gone",
    "settings-closed-119": "ready", "settings-closed-40": "ready",
    "model-open-119": "gone", "model-open-40": "gone", "transcript-open-119": "gone", "transcript-open-40": "gone",
    "sessions-open-early-119": "ready", "sessions-open-loading10s-119": "ready", "sessions-closed-119": "ready",
    "session-delete-after-first-enter-119": "draft",
    "draft-empty-119": "ready", "draft-typed-119": "draft", "draft-slash-119": "draft",
  },
  omo: {
    "draft-empty-119": "ready", "draft-typed-119": "draft", "draft-slash-119": "gone",
    "settings-idle-119": "ready", "settings-idle-40": "ready", "settings-open-119": "gone", "settings-open-40": "gone",
    "settings-closed-119": "ready", "settings-closed-40": "ready",
    "rename-open-119": "gone", "rename-open-40": "gone", "trust-open-119": "gone", "trust-open-40": "gone", "share-open-119": "gone",
    "btw-open-119": "ready", "btw-typed-autocomplete-119": "draft",
  },
  hermes: {
    "model-idle-120": "ready", "model-idle-40": "ready", "model-closed-120": "ready", "model-closed-40": "ready",
    "model-open-120": "covered", "model-open-40": "covered", "palette-open-120": "covered",
    "reload-mcp-open-120": "covered", "reload-mcp-open-40": "covered", "reload-mcp-closed-120": "ready", "reload-mcp-closed-40": "ready",
    "new-open-120": "covered", "new-open-40": "covered", "clear-open-120": "covered",
    "palette-closed-40": "draft", "prompt-open-120": "gone",
  },
  devin: {
    "model-idle-119": "ready", "model-idle-40": "ready", "model-open-119": "gone", "model-open-40": "gone",
    "model-closed-119": "ready", "model-closed-40": "ready",
    "btw-open-119": "gone", "btw-open-40": "gone", "btw-closed-119": "ready",
    "config-open-119": "gone", "config-open-40": "gone",
  },
  agy: {
    "model-idle-119": "ready", "model-idle-40": "ready", "model-closed-119": "ready", "model-closed-40": "ready",
    "model-open-119": "covered", "model-open-40": "covered", "config-open-119": "covered", "config-open-40": "covered",
    "codesearch-open-119": "covered", "codesearch-open-40": "covered",
    "diff-open-119": "gone", "diff-open-40": "gone", "changelog-open-119": "gone", "open-open-119": "draft",
  },
  grok: {
    "settings-idle-119": "covered", "help-idle-40": "ready",
    "settings-open-119": "covered", "settings-open-40": "gone", "settings-closed-119": "ready", "settings-closed-40": "ready",
    "sessions-open-119": "gone", "sessions-open-40": "gone", "history-open-119": "gone", "history-open-40": "gone",
    "help-open-119": "covered", "model-closed-119": "draft",
  },
};

describe("inputRowState on recorded screens", () => {
  test.each(Object.entries(EXPECTED))("%s: idle and closed are ready, an open screen is not", async (agent, screens) => {
    const found: Record<string, InputRowState | null> = {};
    for (const name of Object.keys(screens)) found[name] = await recorded(agent, name);
    expect(found).toEqual(screens);
  });

  test("every recorded screen is listed above", () => {
    const listed = Object.entries(EXPECTED).flatMap(([agent, screens]) => Object.keys(screens).map((name) => `${agent}/${name}.ansi`)).sort();
    const files = readdirSync(FIXTURES).filter((agent) => readsInputRow(agent)).flatMap((agent) =>
      readdirSync(join(FIXTURES, agent)).filter((file) => file.endsWith(".ansi")).map((file) => `${agent}/${file}`)).sort();
    expect(files).toEqual(listed);
  });

  test("Claude Code's box (server/prompt.ts claudeInputBox): ready under its rules, gone under a panel", async () => {
    const claude = readdirSync(CLAUDE).filter((file) => file.startsWith("claude-") && file.endsWith(".txt"));
    const found = Object.fromEntries(await Promise.all(claude.map(async (file) =>
      [file, inputRowState("claude", await screenOf(readFileSync(join(CLAUDE, file), "utf8"), columnsOf(file)))] as const)));
    const ready = ["claude-effort-2.1.311-set-120.txt", "claude-rewind-2.1.304-closed-40.txt", "claude-rewind-2.1.304-confirm-apple-esc-esc-120.txt", "claude-rewind-2.1.304-confirm-apple-esc-esc-40.txt"];
    expect(claude.length).toBeGreaterThan(10);
    for (const file of claude) expect([file, found[file]]).toEqual([file, ready.includes(file) ? "ready" : "gone"]);
  });

  test("Claude Code's grey text, cursor and IDE pill are no draft; typed text and pastes are", async () => {
    const rule = "─".repeat(60);
    const grey = (text: string) => `\u001b[2m${text}\u001b[22m`;
    const box = (row: string) => screenOf(["● earlier output", "", rule, row, rule, "  ? for shortcuts"].join("\n"), 60);
    const pill = "[⧉ 3 lines selected] ";
    for (const [row, expected] of [
      ["❯ ", "ready"], [`❯ ${grey("run the tests again")}`, "ready"],
      [`❯ \u001b[7m${grey("r")}\u001b[27m${grey("un the tests again")}`, "ready"],
      [`❯ ${pill}`, "ready"], [`❯ ${pill}${grey("run the tests again")}`, "ready"],
      ["❯ still typing", "draft"], [`❯ ${pill}typed`, "draft"], [grey("❯ [Pasted text #1 +12 lines]"), "draft"],
      ["❯ \u001b[7mx\u001b[27m", "draft"], ["! ls", "draft"],
      ['❯ \u001b[7mT\u001b[27mry "refactor this function"', "ready"], ["❯ Try this instead", "draft"],
      ["❯ 1. Yes", "draft"],
    ] as const) expect(inputRowState("claude", await box(row))).toBe(expected);
    expect(inputRowState("claude", await screenOf([`── my-session ${"─".repeat(40)}`, "❯ ", rule, "  ? for shortcuts"].join("\n"), 60))).toBe("ready");
    expect(inputRowState("claude", await screenOf("  Side question\n\n  Press Space, Enter, or Escape to dismiss", 60))).toBe("gone");
  });

  test("Codex at Ultra reasoning effort marks its composer »: the same row, read the same way", async () => {
    const ultra = (name: string) => screenOf(readFixture(`codex-0.167.0/${name}.ansi`), columnsOf(`${name}.ansi`));
    expect(inputRowState("codex", await ultra("composer-ultra-empty-100"))).toBe("ready");
    expect(inputRowState("codex", await ultra("composer-ultra-empty-40"))).toBe("ready");
    expect(inputRowState("codex", await ultra("composer-ultra-draft-100"))).toBe("draft");
    expect(inputRowState("codex", await screenOf(readFixture("codex/permissions-open-120.ansi").replace("›", "»"), 120))).toBe("gone");
  });

  test("a blank screen says nothing, and an agent without a recognizer is not read", async () => {
    const blank = await screenOf("", 40);
    expect([inputRowState("codex", blank), inputRowState("claude", blank), inputRowState("opencode", blank), inputRowState(null, blank)])
      .toEqual(["unknown", "unknown", null, null]);
    expect([readsInputRow("opencode"), readsInputRow("toString")]).toEqual([false, false]);
    for (const agent of [...Object.keys(SCREEN_AUTO_RETURN), "claude"]) expect(readsInputRow(agent)).toBe(true);
  });
});

describe("FrameGate", () => {
  const OPEN = "\u001b[?2026h";
  const CLOSE = "\u001b[?2026l";
  const CORE_PAINT = "\u001b[?1049l\u001b[3J\u001b[H\u001b[2J\u0018\u001b[!p\u001b[?2026l\u001b[H\u001b[2J\u00bb Ask Codex to do anything\u001b[?9001l";
  const makeGate = () => {
    const gate = new FrameGate();
    const feed = (chunk: string, geom = true, ok = true) => gate.settle(gate.enqueue(chunk, geom), ok);
    return { gate, feed };
  };

  test("reads a frame only once its synchronized block has closed, however a read cut it", () => {
    const { gate, feed } = makeGate();
    expect(feed(`${OPEN}\u001b[1;1Hhalf`)).toBe(false);
    expect(gate.current).toBe(false);
    expect(feed(" a frame\u001b[?20")).toBe(false);
    expect(feed("26l")).toBe(true);
    expect(gate.current).toBe(true);
  });

  test("after a resize, only a whole frame written for the new grid reads", () => {
    const { gate, feed } = makeGate();
    expect(feed(`${OPEN}idle${CLOSE}`)).toBe(true);
    const queued = gate.enqueue(`${OPEN}old${CLOSE}`, true);
    gate.resized();
    expect(gate.current).toBe(false);
    expect(gate.settle(queued, true)).toBe(false);
    expect(feed(`${OPEN}old size${CLOSE}`, false)).toBe(false);
    expect(feed(`${OPEN}redraw`)).toBe(false);
    gate.resized();
    expect(feed(`rest${CLOSE}`)).toBe(false);
    expect(feed(`${OPEN}new${CLOSE}`)).toBe(true);
    expect(feed("\u001b[1;1Hmore")).toBe(true);
    expect(feed(`${OPEN}x${CLOSE}`, true, false)).toBe(false);
  });

  test("a stream drawn without blocks (a mirrored pane's whole screens) reads each chunk", () => {
    const { gate, feed } = makeGate();
    expect(feed("\u001b[2J\u001b[Hscreen")).toBe(true);
    gate.resized();
    expect(feed("\u001b[2J\u001b[Hscreen")).toBe(true);
  });

  test("an end that closes no block frames nothing: herdr-core's attach paint reads, and the program's blocks after it", () => {
    const { gate, feed } = makeGate();
    const paint = gate.enqueue(CORE_PAINT, true);
    expect(paint.synchronized).toBe(false);
    expect(gate.settle(paint, true)).toBe(true);
    expect(gate.current).toBe(true);
    gate.resized();
    expect(feed(`${OPEN}\u001b[1;1Hhalf`)).toBe(false);
    expect(feed(` drawn${CLOSE}`)).toBe(true);
    gate.resized();
    expect(feed(`late${CLOSE}`)).toBe(false);
    expect(feed(`${OPEN}new${CLOSE}`)).toBe(true);
  });

  test("herdr-core's attach paint reads after a stream drawn in blocks, and when a read cuts its end in two", () => {
    const { gate, feed } = makeGate();
    expect(feed(`${OPEN}old${CLOSE}`)).toBe(true);
    gate.reset();
    expect(feed(CORE_PAINT)).toBe(true);
    gate.reset();
    const cut = CORE_PAINT.indexOf("?2026l") + 3;
    expect(feed(CORE_PAINT.slice(0, cut))).toBe(false);
    expect(feed(CORE_PAINT.slice(cut))).toBe(true);
    gate.resized();
    expect(feed("\u001b[1;1Hthe shell's prompt")).toBe(true);
  });

  test("a truncated replay with a restored unmatched ?2026l does not settle as a complete screen", () => {
    const { gate, feed } = makeGate();
    const truncated = `\u001b[?1049h\u001b[?2026l\u001b[1;1H${"─".repeat(60)}\r\n❯ \r\n${"─".repeat(60)}\r\n  Waiting for 1 background agent`;
    expect(feed(truncated)).toBe(false); expect(gate.current).toBe(false);
    expect(feed("\u001b[2;3H ")).toBe(false); expect(gate.current).toBe(false);
    expect(feed(`${OPEN}\u001b[1;1Hfull frame${CLOSE}`)).toBe(true); expect(gate.current).toBe(true);
  });

  test("a split herdr-core attach paint holds off until its ?9001 end mark, so history chunks never arm a peek watcher", async () => {
    const idle = readFixture("codex/permissions-idle-120.ansi").replace(/\r/g, "").split("\n").slice(0, 40);
    await withTerm(120, 40, async (term) => {
      const gate = new FrameGate();
      const states: InputRowState[] = [];
      const write = async (chunk: string) => {
        const stamp = gate.enqueue(chunk, true);
        await parse(term, chunk);
        const settled = gate.settle(stamp, true);
        if (settled) states.push(inputRowState("codex", readScreen(term.buffer.active, term.cols, term.rows))!);
        return settled;
      };
      const historyChunk = `\u001b[?1049l\u001b[3J\u001b[H\u001b[2J\u0018\u001b[!p\u001b[?2026l\u001b[H\u001b[2J${"old scrollback line\r\n".repeat(400)}`;
      const screenChunk = `\u001b[0m\r\n${"\n".repeat(40)}\u001b[H\u001b[2J${idle.map((row, i) => `\u001b[${i + 1};1H${row}`).join("")}\u001b[0m\u001b[?9001l`;
      expect(await write(historyChunk)).toBe(false); expect(gate.current).toBe(false);
      expect(await write(screenChunk)).toBe(true); expect(gate.current).toBe(true);
      expect(states).toEqual(["ready"]);
      expect(watch("codex", states)).toEqual({ armed: false, returnedAt: null, manualAt: null });
    });
    const split = makeGate();
    const hPaint = CORE_PAINT.replace("\u001b[?9001l", "\u001b[?9001h");
    for (let i = 0; i < hPaint.length - 1; i++) {
      const stamp = split.gate.enqueue(hPaint[i]!, true);
      if (i >= hPaint.indexOf("\u0018\u001b[!p") + 4) expect(split.gate.settle(stamp, true)).toBe(false);
    }
    expect(split.feed(hPaint.at(-1)!)).toBe(true);
    const abort = makeGate();
    expect(abort.feed("\u0018\u001b[!p\u001b[?2026lSTALE")).toBe(false);
    expect(abort.feed("\u0018\u001b[!p\u001b[?2026lFRESH\u001b[?9001l")).toBe(true);
    const resize = makeGate();
    expect(resize.feed("\u0018\u001b[!p\u001b[?2026lhalf")).toBe(false);
    resize.gate.resized();
    expect(resize.feed("old-size\u001b[?9001l")).toBe(false);
  });

  test("combined private mode sequences (?25;2026h / ?25;2026l) gate unfinished updates like xterm", () => {
    const { gate, feed } = makeGate();
    expect(feed(CORE_PAINT)).toBe(true);
    expect(feed("\u001b[?25;2026h\u001b[1;1Hunfinished picker")).toBe(false); expect(gate.current).toBe(false);
    expect(feed(" still drawing\u001b[?25;020")).toBe(false);
    expect(feed("26l")).toBe(true); expect(gate.current).toBe(true);
    gate.reset();
    expect(feed(`${CORE_PAINT}\u001b[?25;2026hpartial`)).toBe(false);
    expect(feed("done\u001b[?2026;25l")).toBe(true);
    gate.reset();
    expect(feed("\u001b[?2026$p\u001b[?20260hplain")).toBe(true);
  });

  test("same-channel recovery paint after a resize settles without an external gate.reset()", () => {
    const { gate, feed } = makeGate();
    expect(feed(`${OPEN}before resize${CLOSE}`)).toBe(true);
    gate.resized(); expect(gate.current).toBe(false);
    const recovery = "\u0018\u001b[!p\u001b[?2026l\u001b[?1049l\u001b[H\u001b[2J$ vim\r\n$ back\u001b[2;8H\u001b[?9001l";
    const cut = recovery.indexOf("$ vim");
    expect(feed(recovery.slice(0, cut))).toBe(false);
    expect(feed(recovery.slice(cut))).toBe(true); expect(gate.current).toBe(true);
    expect(feed("\u001b[2;8Hmore")).toBe(true);
    expect(feed(`${OPEN}half`)).toBe(false);
    expect(feed(`done${CLOSE}`)).toBe(true);
  });

  test("a stale recovery paint never consumes the resize reflow guard, even if a display query follows or geometry catches up mid-paint", () => {
    const c1 = makeGate();
    expect(c1.feed(`${OPEN}before${CLOSE}`)).toBe(true);
    expect(c1.feed("\u0018\u001b[!p\u001b[?2026lold-half")).toBe(false);
    c1.gate.reflowed(); c1.gate.resized();
    expect(c1.feed("old-rest\u001b[?9001l")).toBe(false);
    expect(c1.feed("\u001b]10;?\u001b\\\u001b[c")).toBe(false);
    expect(c1.feed(`${OPEN}reflowed${CLOSE}`)).toBe(true);
    expect(c1.gate.reflowing).toBe(true);

    const c2 = makeGate();
    expect(c2.feed(`${OPEN}before${CLOSE}`)).toBe(true);
    c2.gate.resized();
    expect(c2.feed("\u0018\u001b[!p\u001b[?2026lold-grid", false)).toBe(false);
    c2.gate.reflowed();
    expect(c2.feed("old-rest\u001b[?9001l")).toBe(false);
    expect(c2.feed(`${OPEN}reflowed${CLOSE}`)).toBe(true);
    expect(c2.gate.reflowing).toBe(true);
  });

  test("RIS (ESC c) and standalone DECSTR (CSI ! p) clear an open synchronized block like xterm 6, and CSI param count caps at 32", () => {
    for (const resetSeq of ["\u001bcplain prompt", "\u001b[!pplain prompt"]) {
      const { gate, feed } = makeGate();
      expect(feed("\u001b[?25;2026hpartial")).toBe(false);
      expect(feed(resetSeq)).toBe(true);
      expect(gate.current).toBe(true);
    }
    const { feed } = makeGate();
    expect(feed(`${OPEN}partial`)).toBe(false);
    expect(feed(`\u001b[?${Array(32).fill("25").join(";")};2026l`)).toBe(false);
    expect(feed(CLOSE)).toBe(true);
  });

  test("a reset forgets a block the old stream left open", () => {
    const { gate, feed } = makeGate();
    gate.enqueue(`${OPEN}cut off`, true);
    gate.reset();
    expect(feed(`${OPEN}fresh${CLOSE}`)).toBe(true);
  });

  test("when the pane's grid changes size, its first frame (maybe herdr's reflow of the old screen) reads but is marked", () => {
    const { gate, feed } = makeGate();
    expect(feed(`${OPEN}idle${CLOSE}`)).toBe(true); expect(gate.reflowing).toBe(false);
    gate.reflowed(); expect(gate.current).toBe(false);
    gate.resized();
    expect(feed(`${OPEN}old screen, reflowed${CLOSE}`)).toBe(true); expect(gate.reflowing).toBe(true);
    expect(feed(`${OPEN}the agent's redraw${CLOSE}`)).toBe(true); expect(gate.reflowing).toBe(false);
    gate.resized();
    expect(feed(`${OPEN}before the pane's size${CLOSE}`, false)).toBe(false);
    gate.reflowed();
    expect(feed(`${OPEN}old screen, reflowed${CLOSE}`)).toBe(true); expect(gate.reflowing).toBe(true);
    expect(feed(`${OPEN}half`)).toBe(false); expect(gate.reflowing).toBe(false);
    gate.reflowed(); gate.reset();
    expect(feed(`${OPEN}fresh${CLOSE}`)).toBe(true); expect(gate.reflowing).toBe(false);
  });
});

describe("recorded frame streams", () => {
  test.each([
    ["codex", "permissions-send-40", ["ready", "draft", "gone"], { armed: true, returnedAt: null, manualAt: null }],
    ["codex", "permissions-closing-40", ["gone", "ready"], { armed: true, returnedAt: 1, manualAt: null }],
    ["codex", "diff-send-120", ["ready", "draft", "ready", "gone"], { armed: true, returnedAt: null, manualAt: null }],
    ["codex", "cd-untrusted-repo-closing-40", ["gone", "unknown", "ready"], { armed: true, returnedAt: 2, manualAt: null }],
    ["agy", "model-40", ["ready", "draft", "ready", "covered", "ready"], { armed: true, returnedAt: 4, manualAt: null }],
    ["devin", "btw-119", ["ready", "draft", "gone", "ready"], { armed: true, returnedAt: 3, manualAt: null }],
  ] as const)("%s %s replays expected states and watcher outcome", async (agent, name, expectedStates, expectedWatch) => {
    const states = await replay(agent, name);
    expect(states).toEqual([...expectedStates]);
    expect(watch(agent, states)).toEqual(expectedWatch);
  });

  test("Hermes: the empty row drawn between the echo and the screen arms nothing; only a covered row does", async () => {
    const seq = await Promise.all(["model-idle-120", "palette-closed-40", "prompt-open-120", "model-idle-120", "model-open-120", "model-closed-120"].map((n) => recorded("hermes", n)));
    expect(seq).toEqual(["ready", "draft", "gone", "ready", "covered", "ready"]);
    expect(watch("hermes", seq)).toEqual({ armed: true, returnedAt: 5, manualAt: null });
    expect(watch("hermes", seq.slice(0, 4))).toEqual({ armed: false, returnedAt: null, manualAt: null });
  });

  test("gjc /sessions: the empty box it keeps while loading never arms", async () => {
    const seq = await Promise.all(["sessions-open-early-119", "sessions-open-loading10s-119", "sessions-closed-119"].map((n) => recorded("gjc", n)));
    expect(watch("gjc", seq)).toEqual({ armed: false, returnedAt: null, manualAt: null });
    const loaded = [...seq.slice(0, 2), await recorded("gjc", "settings-open-119"), seq[2]!];
    expect(watch("gjc", loaded)).toEqual({ armed: true, returnedAt: 3, manualAt: null });
  });

  test("a phone peek's resize: herdr's reflowed frame of gjc's loading /sessions neither arms nor returns", async () => {
    const loading = readFixture("gjc/sessions-open-loading10s-119.ansi").replace(/\r/g, "").split("\n").slice(0, 40);
    const reflowed = await withTerm(119, 40, async (old) => {
      await parse(old, loading.map((row, i) => `\u001b[${i + 1};1H${row}`).join(""));
      old.resize(40, 40);
      await parse(old, "");
      return Array.from({ length: 40 }, (_, y) => old.buffer.active.getLine(old.buffer.active.baseY + y)!.translateToString(true));
    });
    expect(inputRowState("gjc", await screenOf(reflowed.join("\n"), 40))).toBe("gone");
    const redrawn = readFixture("gjc/settings-closed-40.ansi").replace(/\r/g, "").split("\n").slice(0, 40);
    const frame = (rows: readonly string[]) => `\u001b[?2026h\u001b[2J${rows.map((row, i) => `\u001b[${i + 1};1H${row}`).join("")}\u001b[?2026l`;
    const states = await withTerm(119, 40, async (term) => {
      const gate = new FrameGate();
      term.onResize(() => gate.resized());
      const out: InputRowState[] = [];
      const write = async (data: string) => {
        const stamp = gate.enqueue(data, true);
        await parse(term, data);
        if (gate.settle(stamp, true) && !gate.reflowing) out.push(inputRowState("gjc", readScreen(term.buffer.active, term.cols, term.rows))!);
      };
      await write(frame(loading));
      gate.reflowed();
      term.resize(40, 40);
      await write(frame(reflowed));
      await write(frame(redrawn));
      return out;
    });
    expect(states).toEqual(["ready", "ready"]);
    expect(watch("gjc", states)).toEqual({ armed: false, returnedAt: null, manualAt: null });
    expect(watch("gjc", ["ready", "gone", "ready"])).toEqual({ armed: true, returnedAt: 2, manualAt: null });
  });

  test.each([
    ["hermes", ["palette-open-120", "palette-closed-40"], { armed: true, returnedAt: null, manualAt: 1 }],
    ["grok", ["settings-open-119", "model-closed-119"], { armed: true, returnedAt: null, manualAt: 1 }],
    ["omp", ["settings-idle-119", "context-open-119", "context-closed-119"], { armed: true, returnedAt: 2, manualAt: null }],
    ["omp", ["settings-idle-119", "plan-open-119", "settings-closed-119"], { armed: false, returnedAt: null, manualAt: null }],
  ] as const)("%s recorded sequence %j produces %j", async (agent, names, expected) => {
    expect(watch(agent, await Promise.all(names.map((n) => recorded(agent, n))))).toEqual(expected);
  });
});

describe("the chat send's read of the same screens (shared/input-row.ts)", () => {
  const agents = readdirSync(FIXTURES).filter((name) => !name.includes(".") && name !== "codex-0.167.0");
  const files = agents.flatMap((agent) => readdirSync(join(FIXTURES, agent)).filter((file) => file.endsWith(".ansi")).map((file) => [agent, file] as const));
  test.each(files)("%s %s", async (agent, file) => {
    const text = readFixture(`${agent}/${file}`);
    expect(inputRowState(agent, screenFromAnsi(text))).toBe(inputRowState(agent, await screenOf(text, columnsOf(file))));
  });

  const typed = (agent: string, file: string) => typedDraft(agent, screenFromAnsi(readFixture(file)));

  test("text typed into the box is a draft; an empty box, a placeholder and a box not made out are not", () => {
    for (const [agent, file, expected] of [
      ["pi", "pi/draft-typed-119.ansi", true], ["omo", "omo/draft-typed-119.ansi", true],
      ["codex", "codex-0.167.0/composer-ultra-draft-100.ansi", true], ["codex", "codex/mention-closed-120.ansi", true],
      ["pi", "pi/draft-empty-119.ansi", false], ["omo", "omo/draft-empty-119.ansi", false],
      ["codex", "codex-0.167.0/composer-ultra-empty-100.ansi", false],
      ["pi", "pi/draft-slash-119.ansi", false], ["omo", "omo/draft-slash-119.ansi", false],
    ] as const) expect(typed(agent, file)).toBe(expected);
  });

  test("pi's editor drawn by pi-powerline-footer, its status bar above it, is read as pi's own", () => {
    const raw = (name: string) => readFixture(`pi/powerline-${name}-200.ansi`);
    const screen = (name: string) => screenFromAnsi(raw(name));
    expect([inputRowState("pi", screen("draft-typed")), typedDraft("pi", screen("draft-typed")), typedDraft("pi", screen("draft-multiline"))]).toEqual(["draft", true, true]);
    expect([inputRowState("pi", screen("draft-empty")), typedDraft("pi", screen("draft-empty"))]).toEqual(["ready", false]);
    expect(typedDraft("pi", screenFromAnsi(raw("draft-typed").replace(" 2\u001b[0m\u001b[7m\u001b[0m", " \u001b[7m2\u001b[0m")))).toBeTrue();
    const lastPrompt = (name: string, rows: string) => screenFromAnsi(`${raw(name).replace(/\n$/, "")}\n${rows}\n`);
    const arrow = " \u001b[38;2;102;102;102m↳\u001b[0m \u001b[38;2;102;102;102mwhat does this repo do?\u001b[0m";
    expect([inputRowState("pi", lastPrompt("draft-typed", arrow)), typedDraft("pi", lastPrompt("draft-typed", arrow)), inputRowState("pi", lastPrompt("draft-empty", arrow))]).toEqual(["draft", true, "ready"]);
    expect(inputRowState("pi", lastPrompt("draft-typed", `   /model  Select model\n${arrow}`))).toBe("gone");
    expect(typedDraft("pi", screen("working-typed"))).toBeTrue();
    expect(inputRowState("pi", screenFromAnsi(raw("working-typed").replace(">\u001b[0m how\u001b[0m", ">\u001b[0m\u001b[0m")))).toBe("ready");
    const accent = (text: string) => `\u001b[38;2;111;164;201m${text}\u001b[0m`;
    const workingBox = (border: string, rows: string[]) => screenFromAnsi([" status", ` ${accent(border)}`,
      ...rows.map((row, i) => i > 0 ? `   ${row}` : ` \u001b[38;2;200;200;200m>\u001b[0m${row === "" ? "" : ` ${row}`}\u001b[0m\u001b[7m\u001b[0m`),
      ` ${accent("─".repeat(border.length))}`].join("\n"));
    for (const border of ["── ⠸ Working ───────", "── ⠸ Auto-compacting... (esc to ─", "── ⠸ Working ──────── ↑ 2 more ─────────────"]) {
      expect(typedDraft("pi", workingBox(border, ["how"]))).toBeTrue();
      expect(typedDraft("pi", workingBox(border, ["line3", "line4", "line5", "line6", "line7"]))).toBeTrue();
      expect(inputRowState("pi", workingBox(border, [""]))).toBe("ready");
    }
  });

  test("pi's editor holding a line typed with leading spaces is a draft to the send, still a dialog's row to the peek", () => {
    const piTyped = readFixture("pi/draft-typed-119.ansi");
    const indented = piTyped.replace("leftover draft", "  indented snippet");
    expect(typedDraft("pi", screenFromAnsi(indented))).toBeTrue();
    expect(inputRowState("pi", screenFromAnsi(indented))).toBe("gone");
    const typedRow = (row: string) => typedDraft("pi", screenFromAnsi(piTyped.replace("leftover draft", row)));
    for (const [row, expected] of [
      ["> please retain this quote", true], ["→ note to self", true],
      ["> sea\r\n\u001b[38;2;167;152;215m→ Auto-compact\u001b[0m", false], ["> quoted\r\n→ an arrow line", true],
    ] as const) expect(typedRow(row)).toBe(expected);
  });

  test("a read whose escapes carry no colour or style (bold, resets) proves nothing", () => {
    const piTyped = readFixture("pi/draft-typed-119.ansi");
    expect(drawsColour(piTyped.replace(/\u001b\[(?:[0-9;:]*)m/g, "\u001b[0m\u001b[1m"))).toBeFalse();
    expect(drawsColour(piTyped)).toBeTrue();
  });

  test("loads and reads a screen where the runtime has no Intl.Segmenter (Safari 14, Firefox before 125)", async () => {
    const script = `delete Intl.Segmenter;
      const row = await import(${JSON.stringify(join(import.meta.dir, "inputRow.ts"))});
      const shared = await import(${JSON.stringify(join(import.meta.dir, "../../shared/input-row.ts"))});
      console.log(typeof row.FrameGate, shared.screenFromAnsi("\\u276f typed").rows[0].text);`;
    const child = Bun.spawn([process.execPath, "-e", script], { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(await child.exited, err).toBe(0);
    expect(out.trim()).toBe("function \u276f typed");
  });

  test.each([
    ["gjc", true], ["muse", true], ["qwen", true], ["cline", true], ["dsh-tui", false],
    ["letta", true], ["maki", true], ["kimi", false], ["gemini", false], ["kilo", true],
  ] as const)("%s, recorded in the agent lab: typed text is a draft, its empty box and placeholder are not", (agent, slash) => {
    expect(typed(agent, `${agent}/draft-typed-119.ansi`)).toBeTrue();
    expect(typed(agent, `${agent}/draft-empty-119.ansi`)).toBeFalse();
    expect(typed(agent, `${agent}/draft-slash-119.ansi`)).toBe(slash);
  });

  test.each([
    ["qwen", "qwen/draft-typed-119.ansi", false, (r: string) => r.includes("leftover draft"), "> quoted line\r"],
    ["gjc", "gjc/draft-typed-119.ansi", false, (r: string) => r.includes("\u2502 \u001b") && r.includes(">"), `\u2502   typed on the second row${" ".repeat(90)}\u2502\r`],
    ["gjc", "gjc/draft-typed-119.ansi", true, (r: string) => r.includes("\u2502 \u001b") && r.includes(">"), `\u2502   typed on the second row${" ".repeat(90)}\u2502\r`],
    ["muse", "muse/draft-typed-119.ansi", true, (r: string) => r.includes("\u276f"), "\u001b[38;2;204;211;219mtyped on the second row\u001b[0m\r"],
  ] as const)("%s wrapped second-row draft (clearFirst=%s) is read whole", (agent, file, clearFirst, match, extra) => {
    const raw = readFixture(file);
    const rows = (clearFirst ? raw.replace("leftover draft", "") : raw).split("\n");
    rows.splice(rows.findIndex(match) + 1, 0, extra);
    expect(typedDraft(agent, screenFromAnsi(rows.join("\n")))).toBeTrue();
  });

  test("omp 18.14's editor under its unframed status line: typed text, multiline, slash and hint handling", () => {
    for (const [file, expected] of [
      ["omp/draft-typed-119.ansi", true], ["omp/draft-lines-119.ansi", true],
      ["omp/draft-slash-119.ansi", true], ["omp/draft-empty-119.ansi", false], ["omp/settings-idle-119.ansi", false],
    ] as const) expect(typed("omp", file)).toBe(expected);
    const ompTyped = readFixture("omp/draft-typed-119.ansi");
    expect(typedDraft("omp", screenFromAnsi(ompTyped.replace("\u001b[38;5;254mleftover", "\u001b[38;5;250mleftover")))).toBeFalse();
    expect(typedDraft("omp", screenFromAnsi(ompTyped.replace("leftover draft", "⇧⇥ to change thinking effort")))).toBeTrue();
    const lines = readFixture("omp/draft-lines-119.ansi");
    expect(typedDraft("omp", screenFromAnsi(lines.replace("leftover draft", "").replace("second line", "    indented")))).toBeTrue();
    const rows = lines.replace("leftover draft", "").split("\n");
    rows.splice(rows.findIndex((row) => row.includes("second line")), 0, "\r");
    expect(typedDraft("omp", screenFromAnsi(rows.join("\n")))).toBeTrue();
  });

  test("Kilo's box in a session reads as on its home screen and ignores blank-separated prior messages", () => {
    expect(typed("kilo", "kilo/draft-session-typed-119.ansi")).toBeTrue();
    expect(typed("kilo", "kilo/draft-session-empty-119.ansi")).toBeFalse();
    expect(typed("kilo", "kilo/draft-session-slash-119.ansi")).toBeTrue();
    const rows = readFixture("kilo/draft-session-empty-119.ansi").split("\n");
    rows.fill("", 4, 33);
    expect(typedDraft("kilo", screenFromAnsi(rows.join("\n")))).toBeFalse();
  });

  test("single-glyph, inverse-cursor, zero-width padding and custom-colour drafts", () => {
    expect(typedDraft("pi", screenFromAnsi(readFixture("pi/draft-typed-119.ansi").replace("leftover draft", "\uE0B0")))).toBeTrue();
    expect(typedDraft("letta", screenFromAnsi(readFixture("letta/draft-typed-119.ansi").replace("leftover draft", "\u001b[7mx\u001b[27m")))).toBeTrue();
    const rule = "\u2500".repeat(60);
    expect(typedDraft("letta", screenFromAnsi([rule, "\u203a \u001b[7m \u001b[0m\u200b\u200b\u200b", rule].join("\n")))).toBeFalse();
    expect(typedDraft("letta", screenFromAnsi([rule, "\u203a typed", rule].join("\n")))).toBeTrue();
    const muse = readFixture("muse/draft-typed-119.ansi");
    expect(typedDraft("muse", screenFromAnsi(muse))).toBeTrue();
    expect(typedDraft("muse", screenFromAnsi(muse.replaceAll("38;2;204;211;219m", "38;2;120;120;120m")))).toBeFalse();
    expect(typedDraft("cline", screenFromAnsi(readFixture("cline/draft-empty-119.ansi")))).toBeFalse();
  });

  test("only typed-looking cells count: the same words dim, grey or italic are no draft", () => {
    const omo = readFixture("omo/draft-typed-119.ansi");
    const styled = (sgr: string) => typedDraft("omo", screenFromAnsi(omo.replace(" leftover draft", ` \u001b[${sgr}mleftover draft\u001b[0m`)));
    for (const [sgr, expected] of [["0", true], ["2", false], ["3", false], ["38;5;244", false], ["38:2::90:90:90", false]] as const) {
      expect(styled(sgr)).toBe(expected);
    }
    expect(typedDraft("claude", screenFromAnsi(["\u2500".repeat(40), "\u276f still typing", "\u2500".repeat(40)].join("\n")))).toBeFalse();
    expect(typedDraft("letta", screenFromAnsi(omo))).toBeFalse();
    expect(typedDraft("codex", screenFromAnsi("› an earlier message"))).toBeFalse();
    expect(typedDraft("codex", screenFromAnsi("› typed\n\n  GPT-6.1-Sol default · ~/work"))).toBeTrue();
    expect(typedDraft("codex", screenFromAnsi("› Ask Codex to do anything\n\n  GPT-6.1-Sol default · ~/work\n  ← for agents · ? for shortcuts"))).toBeFalse();
  });
});
