import { describe, expect, it, spyOn } from "bun:test";
import { join } from "node:path";

import type { GhosttyExports, GhosttyModule } from "../../shared/ghostty/engine.ts";
import { TERMINAL_HISTORY_LINES } from "../../shared/terminal-flow.ts";
import { createEmulatorLoader, MAX_COLS, MAX_ROWS } from "./ghostty.ts";
import type { Emulator, EmulatorResult, EngineEvents } from "./index.ts";

const wasmPath = join(import.meta.dir, "../../shared/ghostty/ghostty-vt.wasm");
const bytesOf = (value: string): Uint8Array => new TextEncoder().encode(value);
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const readWasm = () => Bun.file(wasmPath).arrayBuffer();
const errKind = (result: EmulatorResult<unknown>): string => (result.ok ? "ok" : result.error.kind);
const freeCount = (log: string[]): number => log.filter((name) => name === "ghostty_terminal_free").length;

function countingLoader() {
  const state = { reads: 0, modules: [] as GhosttyModule[] };
  const loader = createEmulatorLoader({
    read: async () => { state.reads++; return readWasm(); },
    onModule: (module) => state.modules.push(module),
  });
  return { loader, state };
}

function loaderWith(onModule: (module: GhosttyModule) => void) {
  return createEmulatorLoader({ read: readWasm, onModule });
}

function made(result: EmulatorResult<Emulator>): Emulator {
  if (!result.ok) throw new Error(`no emulator: ${result.error.kind}: ${result.error.message}`);
  return result.value;
}

type Loader = ReturnType<typeof createEmulatorLoader>;
const create = async (loader: Loader, events: EngineEvents = {}, cols = 20, rows = 5) => made(await loader.create({ cols, rows, events }));

function rowText(emulator: Emulator, y: number): string {
  let found = "";
  expect(emulator.frameAll((row, runs) => {
    if (row === y) found = runs.flatMap((run) => run.cells.map((cell) => cell.text)).join("").trimEnd();
  }).ok).toBe(true);
  return found;
}

function recordingLoader(force?: (name: string) => void) {
  const log: string[] = [];
  let newest: GhosttyModule | null = null;
  const loader = loaderWith((module) => {
    newest = module;
    const logged: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(module.exports)) {
      logged[name] = typeof value !== "function" ? value : (...args: unknown[]) => {
        log.push(name);
        force?.(name);
        return (value as (...args: unknown[]) => unknown)(...args);
      };
    }
    (module as { exports: GhosttyExports }).exports = logged as unknown as GhosttyExports;
  });
  return { loader, log, newest: () => newest };
}

function callsAfterFree(log: string[]): string[] {
  const freed = log.indexOf("ghostty_terminal_free");
  return freed < 0 ? [] : log.slice(freed + 1).filter((name) => name !== "ghostty_wasm_free");
}

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function screenOf(emulator: Emulator) {
  const rows: string[] = [];
  const drawn = emulator.frameAll((y, runs) => { rows[y] = runs.flatMap((run) => run.cells.map((cell) => cell.text)).join("").trimEnd(); });
  return { drawn, rows, cursor: emulator.cursorState(), modes: emulator.modes() };
}

async function pane(loader: Loader = countingLoader().loader, cols = 20, rows = 5) {
  const replies: string[] = [];
  return { emulator: await create(loader, { onReply: (bytes) => replies.push(text(bytes)) }, cols, rows), replies };
}

describe("emulator per pane", () => {
  it("refuses only complete Kitty graphics queries and exposes no payload in the grid", async () => {
    const { emulator, replies } = await pane();
    const query = "\x1b_Ga=q,i=42,t=d,f=24,s=1,v=1;AAAA\x1b\\";
    emulator.write(bytesOf(`before${query.slice(0, -1)}`));
    expect(replies).toEqual([]);
    emulator.write(bytesOf("\\after"));
    expect(replies).toEqual(["\x1b_Gi=42;ENOTSUP:graphics are not supported\x1b\\"]);
    emulator.write(bytesOf("\x1b_Ga=q,i=13;AB\x18\x1b\\\x1b_Ga=T,i=14;AAAA\x1b\\\x1b_Ga=q,i=15,q=2;AA\x1b\\"));
    expect([replies.length, rowText(emulator, 0)]).toEqual([1, "beforeafter"]);
  });

  it("answers a graphics query before what the engine answers to bytes written after it", async () => {
    const { emulator, replies } = await pane();
    const query = "\x1b_Ga=q,i=31,t=d,f=24,s=1,v=1;AAAA\x1b\\";
    const refusal = "\x1b_Gi=31;ENOTSUP:graphics are not supported\x1b\\";
    const kind = (reply: string) => reply === refusal ? "refusal" : reply.startsWith("\x1b[?") && reply.endsWith("c") ? "attributes" : reply;
    for (const [chunks, expected] of [
      [[`${query}\x1b[c`], ["refusal", "attributes"]],
      [[`\x1b[c${query}`], ["attributes", "refusal"]],
      [[query.slice(0, -1), "\\\x1b[c"], ["refusal", "attributes"]],
    ] as const) {
      replies.length = 0;
      for (const chunk of chunks) emulator.write(bytesOf(chunk));
      expect(replies.map(kind)).toEqual([...expected]);
    }
  });

  it("writes the bytes after a refused query when the refusal's handler throws, and fails that write alone", async () => {
    const emulator = await create(countingLoader().loader, {
      onReply: (bytes) => { if (text(bytes).includes("ENOTSUP")) throw new Error("the handler failed"); },
    }, 40, 4);
    const result = emulator.write(bytesOf("\x1b_Ga=q,i=1;AAAA\x1b\\TAIL-TEXT"));
    expect(result.ok ? "ok" : `${result.error.kind}: ${result.error.message}`).toBe("failed: the handler failed");
    expect([rowText(emulator, 0), emulator.write(bytesOf("!")).ok, rowText(emulator, 0)]).toEqual(["TAIL-TEXT", true, "TAIL-TEXT!"]);
  });

  it("shares no state between two emulators", async () => {
    const { loader } = countingLoader();
    const [a, b] = [await pane(loader), await pane(loader)];
    a.emulator.write(bytesOf("alpha"));
    b.emulator.write(bytesOf("beta\r\n\x1b[6n"));
    expect([rowText(a.emulator, 0), rowText(b.emulator, 0), rowText(a.emulator, 1), a.replies, b.replies]).toEqual(["alpha", "beta", "", [], ["\x1b[2;1R"]]);
    a.emulator.write(bytesOf("\x1b[6n"));
    expect([a.replies, b.replies]).toEqual([["\x1b[1;6R"], ["\x1b[2;1R"]]);
  });

  it("asks the engine for the core's width rule, no images and the shared history line", async () => {
    const { emulator, replies } = await pane(countingLoader().loader, 20, 3);
    emulator.write(bytesOf("\u{1F468}\u200D\u{1F469}\u200D\u{1F467}x\x1b[6n"));
    expect(replies).toEqual(["\x1b[1;4R"]);
    replies.length = 0;
    emulator.write(bytesOf("\x1b_Gi=1,a=T,t=d,f=24,s=1,v=1;AAAA\x1b\\"));
    expect(replies).toEqual([]);
  });

  it("keeps about the shared history line count of rows, not the module's byte limit", async () => {
    const { emulator } = await pane(countingLoader().loader, 120, 40);
    emulator.write(bytesOf(("x".repeat(110) + "\r\n").repeat(TERMINAL_HISTORY_LINES + 200)));
    const history = emulator.history();
    expect(history.ok).toBe(true);
    const kept = history.ok ? history.value.scrollback : 0;
    expect(kept).toBeGreaterThan(1500);
    expect(kept).toBeLessThanOrEqual(TERMINAL_HISTORY_LINES + 40);
  });

  it("frees on dispose and reports the error value afterwards", async () => {
    let frees = 0;
    const loader = loaderWith((module) => {
      const real = module.exports;
      (module as { exports: GhosttyExports }).exports = { ...real, ghostty_terminal_free: (t) => { frees++; return real.ghostty_terminal_free(t); } };
    });
    const { emulator, replies } = await pane(loader);
    emulator.write(bytesOf("x"));
    expect(frees).toBe(0);
    emulator.dispose();
    expect(frees).toBe(1);
    emulator.dispose();
    expect(frees).toBe(1);
    for (const res of [emulator.write(bytesOf("\x1b[6n")), emulator.resize(0, 0, 8, 16), emulator.resize(30, 6, 8, 16), emulator.frameAll(() => {}), emulator.cursorState(), emulator.encodePaste("a")]) {
      expect(errKind(res)).toBe("disposed");
    }
    expect(replies).toEqual([]);

    for (const [throwErr, kind] of [[new WebAssembly.RuntimeError("forced trap"), "trapped"], [new Error("forced free error"), "failed"]] as const) {
      const bad = await create(loaderWith((module) => {
        (module as { exports: GhosttyExports }).exports = { ...module.exports, ghostty_terminal_free: () => { throw throwErr; } };
      }));
      expect(() => bad.dispose()).not.toThrow();
      expect([bad.failure?.kind, errKind(bad.write(bytesOf("x")))]).toEqual([kind, "disposed"]);
    }
  });

  it("returns a value when a handler disposes the emulator during a call", async () => {
    const { loader } = countingLoader();
    for (const [name, input] of [["onReply", "a\x1b[6nb"], ["onEffect", "\x07"], ["onHold", "\x1b[?2026h"]] as const) {
      let emulator: Emulator | undefined;
      emulator = await create(loader, { [name]: () => emulator?.dispose() });
      expect([emulator.write(bytesOf(input)), errKind(emulator.write(bytesOf("x")))]).toEqual([{ ok: true, value: undefined }, "disposed"]);
    }
    const drawn = await create(loader);
    drawn.write(bytesOf("a"));
    expect([drawn.frameAll(() => drawn.dispose()), errKind(drawn.frameAll(() => {}))]).toEqual([{ ok: true, value: undefined }, "disposed"]);
  });

  it("keeps a second emulator answering after the first one's engine throws", async () => {
    let armed = false;
    let trapReads = 0;
    const modules: GhosttyModule[] = [];
    const loader = loaderWith((module) => {
      modules.push(module);
      const real = module.exports;
      const first = modules.length === 1;
      (module as { exports: GhosttyExports }).exports = {
        ...real,
        ghostty_terminal_vt_write: (terminal, ptr, len) => {
          if (first && armed) throw new WebAssembly.RuntimeError("forced: memory access out of bounds");
          return real.ghostty_terminal_vt_write(terminal, ptr, len);
        },
      };
      if (first) {
        let recorded = module.trap;
        Object.defineProperty(module, "trap", { get: () => { trapReads++; return recorded; }, set: (value) => { recorded = value; } });
      }
    });
    const [a, b] = [await pane(loader), await pane(loader)];
    armed = true;
    const failed = a.emulator.write(bytesOf("boom"));
    const again = a.emulator.write(bytesOf("later"));
    const laterFrame = a.emulator.frameAll(() => {});
    expect([errKind(failed), errKind(again), a.emulator.failure?.kind]).toEqual(["trapped", "trapped", "trapped"]);
    for (const result of [again, laterFrame]) expect(result.ok ? null : result.error).toBe(a.emulator.failure);
    const readsAtDeath = trapReads;
    for (let n = 0; n < 3; n++) a.emulator.write(bytesOf("more"));
    expect(trapReads).toBe(readsAtDeath);

    expect([b.emulator.write(bytesOf("alive\x1b[6n")).ok, b.replies, rowText(b.emulator, 0)]).toEqual([true, ["\x1b[1;6R"], "alive"]);
    armed = false;
    const c = await pane(loader);
    expect([modules.length, modules[2] !== modules[0]]).toEqual([3, true]);
    c.emulator.write(bytesOf("\x1b[6n"));
    expect([c.replies, errKind(a.emulator.resize(0, 0, 8, 16))]).toEqual([["\x1b[1;1R"], "trapped"]);
    a.emulator.dispose();
  });

  it("keeps the pane alive after an argument error", async () => {
    const { emulator, replies } = await pane();
    expect([errKind(emulator.encodeKey({ key: "NO_SUCH_KEY" })), emulator.failure, emulator.write(bytesOf("ok\x1b[6n")).ok, replies, rowText(emulator, 0)])
      .toEqual(["failed", null, true, ["\x1b[1;3R"], "ok"]);
  });

  it("keeps the pane alive after a handler throws once", async () => {
    let throwNext = true;
    const replies: string[] = [];
    const emulator = await create(countingLoader().loader, {
      onReply: (bytes) => {
        if (throwNext) { throwNext = false; throw new Error("handler broke"); }
        replies.push(text(bytes));
      },
    }, 10, 3);
    expect([errKind(emulator.write(bytesOf("\x1b[6n"))), emulator.failure, emulator.write(bytesOf("a\x1b[6n")).ok, replies, emulator.frameAll(() => {}).ok])
      .toEqual(["failed", null, true, ["\x1b[1;2R"], true]);
    emulator.write(bytesOf("c"));
    expect([errKind(emulator.frame(() => { throw new Error("draw broke"); })), emulator.write(bytesOf("b")).ok]).toEqual(["failed", true]);
  });

  it("refuses a size outside the range before the engine sees it", async () => {
    const { loader } = countingLoader();
    const { emulator, replies } = await pane(loader);
    for (const [cols, rows, cellW, cellH] of [
      [0, 5, 8, 16], [5, 0, 8, 16], [-1, -1, 8, 16], [65535, 65535, 8, 16], [MAX_COLS + 1, 5, 8, 16],
      [5, MAX_ROWS + 1, 8, 16], [1.5, 5, 8, 16], [Number.NaN, 5, 8, 16], [5, 5, Number.NaN, 16], [5, 5, Number.POSITIVE_INFINITY, 16],
      [1001, 5, 8, 16], [5, 501, 8, 16],
    ] as const) {
      expect(errKind(emulator.resize(cols, rows, cellW, cellH))).toBe("size");
    }
    for (const [cols, rows] of [[0, 0], [-1, -1], [65535, 65535]] as const) {
      expect(errKind(await loader.create({ cols, rows, events: {} }))).toBe("size");
    }
    expect(emulator.failure).toBeNull();
    for (const [cols, rows] of [[1000, 5], [MAX_COLS, MAX_ROWS], [5, 500], [1, 1]] as const) {
      expect(emulator.resize(cols, rows, 8, 16).ok).toBe(true);
    }
    emulator.write(bytesOf("\x1b[6n"));
    expect(replies).toEqual(["\x1b[1;1R"]);
  });

  it("takes a megabyte of random bytes without an exception", async () => {
    const { emulator } = await pane(countingLoader().loader, 80, 24);
    const chunk = new Uint8Array(65536);
    for (let sent = 0; sent < 1 << 20; sent += chunk.length) {
      crypto.getRandomValues(chunk);
      const result = emulator.write(chunk);
      if (!result.ok) { expect(["trapped", "failed"]).toContain(result.error.kind); break; }
    }
    expect(() => emulator.frameAll(() => {})).not.toThrow();
  }, 60_000);
});

describe("calls from inside a running call", () => {
  it("frees the engine only after a call whose handler disposed it returned, however much of the write is left", async () => {
    const { loader } = countingLoader();
    for (const tail of [64, 256, 70000]) {
      let emulator: Emulator | undefined;
      let replies = 0;
      emulator = await create(loader, { onReply: () => { replies++; emulator?.dispose(); } }, 80, 24);
      const result = emulator.write(bytesOf("\x1b[6n" + "x".repeat(tail) + "\x1b[6n"));
      expect([result, emulator.failure, replies, errKind(emulator.write(bytesOf("x")))]).toEqual([{ ok: true, value: undefined }, null, 1, "disposed"]);
    }
  });

  it("calls no module export after the free, and frees once, after the running call's last module call", async () => {
    const { loader, log } = recordingLoader();
    let emulator: Emulator | undefined;
    let freedInHandler: boolean | undefined;
    emulator = await create(loader, { onReply: () => { emulator?.dispose(); freedInHandler = log.includes("ghostty_terminal_free"); } }, 40, 5);
    log.length = 0;
    const result = emulator.write(bytesOf("a\x1b[6n" + "y".repeat(300) + "\x1b[?2026h" + "z".repeat(300)));
    expect([result.ok, freedInHandler, freeCount(log), log.includes("ghostty_render_state_update"), callsAfterFree(log)]).toEqual([true, false, 1, true, []]);
    expect(log.lastIndexOf("ghostty_render_state_update")).toBeLessThan(log.indexOf("ghostty_terminal_free"));
    expect(log.lastIndexOf("ghostty_terminal_vt_write")).toBeLessThan(log.indexOf("ghostty_terminal_free"));
    const calls = log.length;
    for (const later of [emulator.write(bytesOf("x")), emulator.frameAll(() => {}), emulator.cursorState(), emulator.reset()]) {
      expect(errKind(later)).toBe("disposed");
    }
    emulator.dispose();
    expect(log).toHaveLength(calls);

    const drawn = await create(loader, {}, 40, 5);
    drawn.write(bytesOf("one\r\ntwo\r\nthree"));
    log.length = 0;
    let rows = 0;
    expect([drawn.frameAll(() => { rows++; drawn.dispose(); }), rows, freeCount(log), callsAfterFree(log)]).toEqual([{ ok: true, value: undefined }, 1, 1, []]);
  });

  it("answers disposed, not failed, when a handler disposes and then throws, and frees once", async () => {
    let armed = false;
    const { loader, log } = recordingLoader((name) => {
      if (armed && name === "ghostty_render_state_update") throw new WebAssembly.RuntimeError("forced trap");
    });
    let emulator: Emulator | undefined;
    emulator = await create(loader, { onReply: () => { emulator?.dispose(); throw new Error("handler broke after dispose"); } });
    expect([errKind(emulator.write(bytesOf("\x1b[6n" + "x".repeat(500)))), emulator.failure, errKind(emulator.write(bytesOf("x"))), freeCount(log), callsAfterFree(log)])
      .toEqual(["disposed", null, "disposed", 1, []]);

    let trapping: Emulator | undefined;
    trapping = await create(loader, { onHold: () => { trapping?.dispose(); armed = true; } });
    const trapped = trapping.write(bytesOf("\x1b[?2026h\x1b[?2026l\x1b[?2026h"));
    armed = false;
    expect([errKind(trapped), trapping.failure?.kind, errKind(trapping.write(bytesOf("x")))]).toEqual(["trapped", "trapped", "disposed"]);
  });

  it("never traps when a reply handler disposes during 3000 seeded writes of 1 to 70000 bytes", async () => {
    const random = seeded(54);
    const { loader, log } = recordingLoader();
    const pieces = ["\x1b[6n", "\x1b[5n", "\x1b[?2026h", "\x1b[?2026l", "\x07", "\r\n", "\x1b[31m", "\x1b]0;t\x07", "\x1b[2J", "\u{D55C}"];
    const payload = (): Uint8Array => {
      const length = 1 + Math.floor(random() * 70000);
      const bytes = new Uint8Array(length);
      for (let at = 0; at < length;) {
        const pick = random();
        if (pick < 0.3) {
          const piece = bytesOf(pieces[Math.floor(random() * pieces.length)]!);
          bytes.set(piece.subarray(0, length - at), at);
          at += piece.length;
        } else if (pick < 0.5) {
          for (const end = Math.min(length, at + 1 + Math.floor(random() * 256)); at < end; at++) bytes[at] = Math.floor(random() * 256);
        } else {
          const end = Math.min(length, at + 1 + Math.floor(random() * 2048));
          bytes.fill(0x61 + Math.floor(random() * 26), at, end);
          at = end;
        }
      }
      const query = bytesOf("\x18\x1b\\\x1b[6n");
      bytes.set(query.subarray(0, length), Math.floor(random() * Math.max(1, length - query.length)));
      return bytes;
    };
    const answers = new Map<string, number>();
    let [writes, disposedInCall] = [0, 0];
    const late: string[] = [];
    while (writes < 3000) {
      let emulator: Emulator | undefined;
      let repliesLeft = 1 + Math.floor(random() * 3);
      emulator = await create(loader, { onReply: () => { if (--repliesLeft === 0) emulator?.dispose(); } }, 1 + Math.floor(random() * 200), 1 + Math.floor(random() * 60));
      log.length = 0;
      for (let round = 0; round < 4 && writes < 3000; round++) {
        writes++;
        const answer = errKind(emulator.write(payload()));
        answers.set(answer, (answers.get(answer) ?? 0) + 1);
        if (answer === "disposed") break;
        if (repliesLeft <= 0 && answer === "ok") disposedInCall++;
      }
      late.push(...callsAfterFree(log));
      if (repliesLeft <= 0) expect(freeCount(log)).toBe(1);
      emulator.dispose();
    }
    expect([[...answers.keys()].filter((a) => a !== "ok" && a !== "disposed"), late]).toEqual([[], []]);
    expect(disposedInCall).toBeGreaterThan(500);
  }, 60_000);

  const nestedCalls: Record<string, (emulator: Emulator) => EmulatorResult<unknown>> = {
    write: (e) => e.write(bytesOf("NESTED")),
    reset: (e) => e.reset(),
    resize: (e) => e.resize(10, 2, 8, 16),
    frame: (e) => e.frame(() => {}),
    cursorState: (e) => e.cursorState(),
  };
  const callbacks = ["onReply", "onEffect", "onHold", "draw"] as const;

  async function outerCall(loader: ReturnType<typeof recordingLoader>, callback: (typeof callbacks)[number], nested?: string) {
    let emulator: Emulator | undefined;
    let nestedResult: EmulatorResult<unknown> | undefined;
    let nestedModuleCalls = -1;
    const replies: string[] = [];
    const once = () => {
      if (!nested || nestedResult || !emulator) return;
      const before = loader.log.length;
      nestedResult = nestedCalls[nested]!(emulator);
      nestedModuleCalls = loader.log.length - before;
    };
    emulator = await create(loader.loader, {
      onReply: (bytes) => { replies.push(text(bytes)); if (callback === "onReply") once(); },
      onEffect: () => callback === "onEffect" && once(),
      onHold: () => callback === "onHold" && once(),
    }, 30, 3);
    const input = { onReply: "A\x1b[6nB tail", onEffect: "A\x07B tail", onHold: "A\x1b[?2026hB tail\x1b[?2026l", draw: "A B tail" }[callback];
    let outer: EmulatorResult<unknown> = emulator.write(bytesOf(input));
    if (callback === "draw") outer = emulator.frameAll((y) => y === 0 && once());
    emulator.write(bytesOf("\x1b[6n"));
    return { outer, screen: screenOf(emulator), replies, nestedResult, nestedModuleCalls };
  }

  it("refuses a call of its own emulator from a handler or draw callback with busy, and does nothing", async () => {
    const loader = recordingLoader();
    for (const callback of callbacks) {
      const control = await outerCall(loader, callback);
      expect(control.outer.ok).toBe(true);
      for (const nested of Object.keys(nestedCalls)) {
        const run = await outerCall(loader, callback, nested);
        expect({ callback, nested, kind: run.nestedResult && errKind(run.nestedResult) }).toEqual({ callback, nested, kind: "busy" });
        expect([run.nestedModuleCalls, run.outer, run.screen, run.replies]).toEqual([0, control.outer, control.screen, control.replies]);
      }
    }
  });

  it("lets a handler call another emulator freely", async () => {
    const { loader } = recordingLoader();
    const b = await pane(loader, 30, 3);
    let fromA: EmulatorResult<unknown> | undefined;
    const a = await create(loader, { onReply: () => { fromA = b.emulator.write(bytesOf("from-A\x1b[6n")); } }, 30, 3);
    expect([a.write(bytesOf("A\x1b[6nB")).ok, fromA, rowText(a, 0), rowText(b.emulator, 0), b.replies]).toEqual([true, { ok: true, value: undefined }, "AB", "from-A", ["\x1b[1;7R"]]);
  });
});

describe("the options", () => {
  it("answers a missing or non-object options argument with a size error, before the engine file is read", async () => {
    const { loader, state } = countingLoader();
    for (const options of [undefined, null, "80x24", 5, true]) expect(errKind(await loader.create(options as never))).toBe("size");
    expect(state.reads).toBe(0);
  });

  it("builds a screen's engine when events is undefined or null", async () => {
    let armed = false;
    const { loader, newest } = recordingLoader((name) => {
      if (armed && name === "ghostty_terminal_vt_write") throw new WebAssembly.RuntimeError("forced trap");
    });
    for (const events of [undefined, null]) {
      const emulator = made(await loader.create({ cols: 20, rows: 5, events: events as never }));
      const module = newest();
      expect(emulator.write(bytesOf("\x1b[?9001h\x1b[6n")).ok).toBe(true);
      const modes = emulator.modes();
      expect(modes.ok && modes.value.win32Input).toBe(true);
      armed = true;
      const failed = emulator.write(bytesOf("x"));
      armed = false;
      expect([errKind(failed), module?.trap instanceof WebAssembly.RuntimeError, errKind(emulator.cursorState())]).toEqual(["trapped", true, "trapped"]);
    }
  });
});

describe("the engine file", () => {
  it("is read once, on the first emulator, and not before", async () => {
    const { loader, state } = countingLoader();
    expect(state.reads).toBe(0);
    await pane(loader);
    expect(state.reads).toBe(1);
    await Promise.all([pane(loader), pane(loader)]);
    await pane(loader);
    expect(state.reads).toBe(1);
  });

  it("is not read by importing the loader, and a missing file is an error value that a later call retries", async () => {
    const spy = spyOn(Bun, "file");
    try {
      const wasmCalls = () => spy.mock.calls.filter(([path]) => String(path).endsWith(".wasm")).length;
      const fresh = (await import("./ghostty.ts?fresh=" + Math.random())) as typeof import("./ghostty.ts");
      expect(wasmCalls()).toBe(0);
      const options = { cols: 10, rows: 3, events: {} };
      const [first, second] = await Promise.all([fresh.createEmulator(options), fresh.createEmulator(options)]);
      made(first).dispose();
      made(second).dispose();
      expect(wasmCalls()).toBe(1);
    } finally {
      spy.mockRestore();
    }
    let reads = 0;
    let exists = false;
    const loader = createEmulatorLoader({
      read: async () => {
        reads++;
        if (!exists) throw new Error("ENOENT: not there yet");
        return readWasm();
      },
    });
    expect(reads).toBe(0);
    expect(errKind(await loader.create({ cols: 10, rows: 3, events: {} }))).toBe("failed");
    exists = true;
    made(await loader.create({ cols: 10, rows: 3, events: {} })).dispose();
    expect(reads).toBe(2);
  });
});
