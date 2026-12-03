import { afterEach, expect, it, jest, setSystemTime, spyOn } from "bun:test";
import * as fs from "node:fs";
import { renameSync, writeFileSync, type Stats } from "node:fs";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { tempTracker } from "./server-test-helpers.ts";
import { transcriptVersion, TranscriptBusyError, TranscriptReader, type TranscriptHandle, type TranscriptIO } from "./transcript-reader.ts";

const tracker = tempTracker("ovis-transcript-reader-");
const restores: (() => void)[] = [];
const restoreAll = () => { for (const restore of restores.splice(0).reverse()) restore(); };
afterEach(() => { restoreAll(); tracker.cleanup(); });

const deferred = <T = void>() => Promise.withResolvers<T>();
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const stat = { dev: 1, ino: 2, size: 4, mtimeMs: 1, isFile: () => true } as Stats;

function backend() {
  const opened: string[] = [], closed: string[] = [], reads: string[] = [];
  const opening = new Map<string, ReturnType<typeof deferred<void>>>(), reading = new Map<string, ReturnType<typeof deferred<void>>>(), closing = new Map<string, ReturnType<typeof deferred<void>>>();
  const io: TranscriptIO = {
    async stat() { return stat; },
    async open(path) {
      opened.push(path); await opening.get(path)?.promise;
      return {
        async stat() { return stat; },
        async read(buffer, offset, length, position) {
          reads.push(path); await reading.get(path)?.promise;
          const value = Buffer.from("abcd").subarray(position, position + length);
          value.copy(buffer, offset);
          return { bytesRead: value.length };
        },
        async close() { closed.push(path); await closing.get(path)?.promise; },
      };
    },
  };
  return { io, opened, closed, reads, opening, reading, closing };
}

function heldReads(held: Map<number, Promise<void>>) {
  const b = backend(), base = b.io.open, log: string[] = [], buffers: ArrayBufferLike[] = [];
  b.io.open = async (path) => {
    const handle = await base(path);
    return { ...handle, read: async (buffer, offset, length, position) => {
      log.push(`read ${position}`); buffers.push(buffer.buffer);
      await held.get(position);
      const res = await handle.read(buffer, offset, length, position);
      log.push(`done ${position}`);
      return res;
    } };
  };
  return { ...b, log, buffers };
}

function onFilesystem(type: number, bytes = "abcdefgh\n", known: Promise<void> = Promise.resolve()) {
  const path = join(tracker.make(), "session.jsonl");
  writeFileSync(path, bytes);
  const real = fsp.statfs;
  const spy = spyOn(fsp, "statfs").mockImplementation((async (dir: string) => { await known; return { ...(await real(dir)), type }; }) as typeof real);
  restores.push(() => spy.mockRestore());
  return path;
}
function stillClock() {
  const base = performance.now(); let moved = 0;
  const spy = spyOn(performance, "now").mockImplementation(() => base + moved);
  restores.push(() => spy.mockRestore());
  return (ms: number) => { moved += ms; };
}
function opensAsync() {
  const real = fsp.open; let count = 0;
  const spy = spyOn(fsp, "open").mockImplementation(((...args: Parameters<typeof real>) => { count++; return real(...args); }) as typeof real);
  restores.push(() => spy.mockRestore());
  return () => count;
}
function readsNow(during: (count: number) => void = () => {}) {
  const real = fs.readSync; let count = 0;
  const spy = spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof real>) => { count++; during(count); return real(...args); }) as typeof real);
  restores.push(() => spy.mockRestore());
  return () => count;
}
function slowCalls(name: "openSync" | "closeSync", advance: (ms: number) => void) {
  const real = (fs as any)[name] as (...args: unknown[]) => unknown;
  const state = { ms: 0, fails: false };
  const fail = () => { state.fails = false; return Object.assign(new Error(`${name} failed`), { code: "EIO" }); };
  const spy = spyOn(fs, name).mockImplementation(((...args: unknown[]) => {
    advance(state.ms);
    if (state.fails && name === "openSync") throw fail();
    const value = real(...args);
    if (state.fails) throw fail();
    return value;
  }) as any);
  restores.push(() => spy.mockRestore());
  return state;
}

it("bounds physical work, passes held paths, handles metadata queue, reset, abort, and deadlines", async () => {
  const b1 = backend(), r1 = new TranscriptReader(b1.io), held = deferred(); b1.reading.set("held", held);
  const first = r1.read("held", (f) => f.read(0, 4));
  await tick();
  expect(await r1.read("healthy", (f) => f.read(1, 2))).toEqual(Buffer.from("bc"));
  const second = r1.read("held", (f) => f.read(0, 1));
  await tick();
  expect([b1.opened, r1.size()]).toEqual([["held", "healthy"], { active: 1, waiting: 1, paths: 1 }]);
  held.resolve();
  expect([await first, await second, r1.size().active]).toEqual([Buffer.from("abcd"), Buffer.from("a"), 0]);

  const b2 = backend(), r2 = new TranscriptReader(b2.io, 2, 2), g2 = deferred(); b2.reading.set("held", g2);
  const f2 = r2.read("held", (f) => f.read(0, 4));
  const queued = [r2.read("held", (f) => f.read(0, 1)), r2.read("held", (f) => f.read(0, 1))];
  await expect(r2.read("held", (f) => f.read(0, 1))).rejects.toBeInstanceOf(TranscriptBusyError);
  expect(await r2.read("healthy", (f) => f.read(1, 2))).toEqual(Buffer.from("bc"));
  expect([r2.size(), b2.opened]).toEqual([{ active: 1, waiting: 2, paths: 1 }, ["held", "healthy"]]);
  g2.resolve(); await f2; await Promise.all(queued);

  const b3 = backend(), r3 = new TranscriptReader(b3.io, 2, 2), g3 = deferred(), c3 = deferred();
  b3.reading.set("a", g3); b3.reading.set("b", g3); b3.closing.set("a", c3);
  const a3 = r3.read("a", (f) => f.read(0, 4)).catch((e) => e), bb3 = r3.read("b", (f) => f.read(0, 4)).catch((e) => e);
  await tick(); r3.reset();
  expect(await a3).toBeInstanceOf(TranscriptBusyError); expect(await bb3).toBeInstanceOf(TranscriptBusyError);
  const next3 = r3.read("a", (f) => f.read(0, 4)), healthy3 = r3.read("c", (f) => f.read(0, 4));
  await expect(r3.read("d", (f) => f.read(0, 4))).rejects.toBeInstanceOf(TranscriptBusyError);
  expect(b3.opened).toEqual(["a", "b"]);
  g3.resolve();
  expect([await healthy3, b3.opened, r3.size()]).toEqual([Buffer.from("abcd"), ["a", "b", "c"], { active: 1, waiting: 1, paths: 1 }]);
  c3.resolve();
  expect([await next3, b3.opened]).toEqual([Buffer.from("abcd"), ["a", "b", "c", "a"]]);

  const b4 = backend(), r4 = new TranscriptReader(b4.io, 1), g4 = deferred(), c4 = deferred(); b4.opening.set("a", g4); b4.closing.set("a", c4);
  const abort4 = new AbortController();
  const f4 = r4.read("a", (f) => f.read(0, 4), { signal: abort4.signal }).catch((e) => e);
  abort4.abort(); expect(await f4).toBeInstanceOf(TranscriptBusyError);
  const n4 = r4.read("b", (f) => f.read(0, 4));
  g4.resolve(); await tick();
  expect([b4.closed, b4.reads, b4.opened]).toEqual([["a"], [], ["a"]]);
  c4.resolve(); expect(await n4).toEqual(Buffer.from("abcd"));

  const b5 = backend(), r5 = new TranscriptReader(b5.io, 1), g5 = deferred(); b5.reading.set("a", g5);
  const f5 = r5.read("a", (f) => f.read(0, 4)), abort5 = new AbortController();
  const q5 = r5.read("b", (f) => f.read(0, 4), { signal: abort5.signal }).catch((e) => e);
  abort5.abort(); expect(await q5).toBeInstanceOf(TranscriptBusyError);
  await expect(r5.read("c", (f) => f.read(0, 4), { deadline: Date.now() + 10 })).rejects.toBeInstanceOf(TranscriptBusyError);
  expect(b5.opened).toEqual(["a"]); g5.resolve(); await f5;
});

it.each(["open", "stat", "read", "close"] as const)("releases a settled %s failure and serves the next path", async (method) => {
  const b = backend(), base = b.io.open;
  b.io.open = async (path) => {
    if (path === "bad" && method === "open") throw new Error("synthetic open");
    const handle = await base(path);
    if (path === "bad") (handle[method as keyof TranscriptHandle] as unknown) = async () => { throw new Error(`synthetic ${method}`); };
    return handle;
  };
  const reader = new TranscriptReader(b.io, 1);
  await expect(reader.read("bad", (f) => f.read(0, 4))).rejects.toThrow(`synthetic ${method}`);
  expect([await reader.read("good", (f) => f.read(0, 4)), reader.size().active]).toEqual([Buffer.from("abcd"), 0]);
});

it("handles explicit-position windows, replacement detection, symlink policy, admission stats, deadlines, and undefined errors", async () => {
  const root = tracker.make(), path = join(root, "session.jsonl"), next = join(root, "replacement");
  writeFileSync(path, "first line\nsecond line\n"); writeFileSync(next, "replacement\n");
  const realReader = new TranscriptReader();
  const before = await realReader.read(path, async (file) => {
    const b = await file.stat(), stats = await file.stats();
    expect(transcriptVersion(stats)).toEqual(b); expect(stats.ctimeMs).toBeGreaterThan(0);
    const second = await file.read(11, 12);
    expect([second.toString(), (await file.read(0, 5)).toString(), second.toString(), (await file.pathVersion())!.id, (await file.read(0, 5)).toString()])
      .toEqual(["second line\n", "first", "second line\n", b.id, "first"]);
    return b;
  });
  renameSync(next, path);
  expect((await realReader.read(path, async (f) => f.initial)).id).not.toBe(before.id);
  expect(await realReader.read(path, (f) => f.read(0, 100))).toEqual(Buffer.from("replacement\n"));

  const bRep = backend(), rRep = new TranscriptReader(bRep.io);
  let named = stat; bRep.io.stat = async () => named;
  await rRep.read("file", async (file) => {
    const init = file.initial;
    expect((await file.read(0, 4)).toString()).toBe("abcd");
    named = { ...stat, ino: 3 } as Stats;
    expect((await file.pathVersion())!.id).not.toBe(init.id);
    expect([(await file.stat()).id, (await file.read(1, 2)).toString()]).toEqual([init.id, "bc"]);
  });
  let called = false;
  await expect(rRep.read("file", async () => { called = true; })).rejects.toThrow("the transcript was replaced");
  expect([called, bRep.closed, rRep.size()]).toEqual([false, ["file", "file"], { active: 0, waiting: 0, paths: 0 }]);

  const bLink = backend(), rLink = new TranscriptReader(bLink.io), asked: (boolean | undefined)[] = [];
  bLink.io.stat = async (_p, follow) => { asked.push(follow); return follow ? stat : { ...stat, ino: 9, isFile: () => false } as Stats; };
  await expect(rLink.read("file", async () => "read")).rejects.toThrow("the transcript was replaced");
  expect(await rLink.read("file", async (f) => { expect((await f.pathVersion())!.id).toBe(f.initial.id); return "read"; }, { follow: true })).toBe("read");
  expect([asked, bLink.closed]).toEqual([[false, true, true], ["file", "file"]]);

  const bAdm = backend(), baseOpen = bAdm.io.open; let metadata = 0, fdStats = 0;
  bAdm.io.stat = async () => { metadata++; return stat; };
  bAdm.io.open = async (p) => { const h = await baseOpen(p); return { ...h, stat: async () => { fdStats++; return stat; } }; };
  await new TranscriptReader(bAdm.io).read("file", async (f) => { expect(f.initial).toEqual(transcriptVersion(stat)!); return f.read(0, 4); });
  expect([fdStats, metadata, bAdm.closed]).toEqual([1, 1, ["file"]]);

  const bErr = backend(), rErr = new TranscriptReader(bErr.io); let rejected = false;
  await rErr.read("a", async () => { throw undefined; }).then(() => { throw new Error("undefined failure was published"); }, (e) => { rejected = true; expect(e).toBeUndefined(); });
  expect([rejected, bErr.closed]).toEqual([true, ["a"]]);

  const bTimer = backend(), timers = spyOn(globalThis, "setTimeout");
  restores.push(() => timers.mockRestore());
  const kept = await new TranscriptReader(bTimer.io).read("a", async () => (timers.mock.results.at(-1)!.value as ReturnType<typeof setTimeout>).hasRef(), { deadline: Date.now() + 60_000 });
  expect([timers.mock.calls.length > 0, kept]).toEqual([true, false]);

  const bDl = backend(), rDl = new TranscriptReader(bDl.io), now = Date.now(), deadline = now + 10;
  restores.push(() => setSystemTime()); setSystemTime(new Date(now));
  await expect(rDl.read("a", async () => { setSystemTime(new Date(deadline + 1)); return "late"; }, { deadline })).rejects.toBeInstanceOf(TranscriptBusyError);
  await rDl.settled(); expect(bDl.closed).toEqual(["a"]);

  const bCl = backend(), rCl = new TranscriptReader(bCl.io), clGate = deferred(); bCl.closing.set("a", clGate);
  setSystemTime(new Date(now));
  const pending = rCl.read("a", async () => "late", { deadline });
  await tick(); expect(bCl.closed).toEqual(["a"]);
  setSystemTime(new Date(deadline + 1));
  clGate.resolve(); await expect(pending).rejects.toBeInstanceOf(TranscriptBusyError);
  expect(rCl.size().active).toBe(0);
});

it("guards window buffer reuse, lease budgets, and read-ahead ordering/cancellation", async () => {
  const bBuf = backend(), rBuf = new TranscriptReader(bBuf.io), buffers: ArrayBufferLike[] = [], base = bBuf.io.open;
  bBuf.io.open = async (p) => { const h = await base(p); return { ...h, read: (buf, ...rest) => { buffers.push(buf.buffer); return h.read(buf, ...rest); } }; };
  const heldBuf = deferred(); bBuf.reading.set("held", heldBuf);
  const abortBuf = new AbortController();
  const cancelled = rBuf.read("held", (f) => f.window(0, 4), { signal: abortBuf.signal }).catch((e) => e);
  await tick(); abortBuf.abort();
  expect(await cancelled).toBeInstanceOf(TranscriptBusyError);
  expect(await rBuf.read("next", async (f) => (await f.window(1, 2)).toString())).toBe("bc");
  expect(buffers[1]).not.toBe(buffers[0]);
  heldBuf.resolve(); await rBuf.settled();
  await rBuf.read("last", (f) => f.window(0, 4));
  expect([buffers[0], buffers[1]]).toContain(buffers[2]);
  rBuf.reset(); await rBuf.read("after", (f) => f.window(0, 4));
  expect(buffers.slice(0, 3)).not.toContain(buffers[3]);

  const bBud = backend(), rBud = new TranscriptReader(bBud.io), heldBud = deferred(); bBud.reading.set("a", heldBud);
  jest.useFakeTimers(); restores.push(() => jest.useRealTimers());
  const firstBud = rBud.read("a", (f) => f.read(0, 4));
  const queuedBud = rBud.read("a", async (f) => f.deadline, { budget: 10 });
  await tick();
  expect([rBud.size(), jest.getTimerCount()]).toEqual([{ active: 1, waiting: 1, paths: 1 }, 0]);
  jest.advanceTimersByTime(1_000);
  const leased = Date.now();
  heldBud.resolve(); await firstBud;
  expect([await queuedBud, jest.getTimerCount()]).toEqual([leased + 10, 0]);
  const work = deferred(), entered = deferred();
  const spent = rBud.read("a", async () => { entered.resolve(); await work.promise; return "late"; }, { budget: 10 }).catch((e) => e);
  await entered.promise;
  jest.advanceTimersByTime(9); expect(rBud.size().active).toBe(1);
  jest.advanceTimersByTime(1); expect(await spent).toBeInstanceOf(TranscriptBusyError);
  work.resolve(); await rBud.settled();
  expect([jest.getTimerCount(), await rBud.read("a", async (f) => f.deadline, { deadline: Date.now() + 5, budget: 10 }), await rBud.read("a", async (f) => f.deadline), rBud.size()])
    .toEqual([0, Date.now() + 5, Infinity, { active: 0, waiting: 0, paths: 0 }]);
  jest.useRealTimers();

  const gA = deferred(), bA = heldReads(new Map([[2, gA.promise]])), rA = new TranscriptReader(bA.io);
  await rA.read("file", async (file) => {
    const first = await file.window(0, 2);
    file.ahead(2, 2); await file.stat();
    expect(bA.log).toEqual(["read 0", "done 0", "read 2"]);
    gA.resolve(); await tick();
    expect([bA.log, first.toString()]).toEqual([["read 0", "done 0", "read 2", "done 2"], "ab"]);
    const second = await file.window(2, 2);
    expect(second.toString()).toBe("cd");
    file.ahead(0, 2); await file.stat(); await tick();
    expect([bA.log.at(-1), second.toString()]).toEqual(["done 0", "cd"]);
  });
  expect(bA.reads).toEqual(["file", "file", "file"]);
  expect(bA.buffers[1]).not.toBe(bA.buffers[0]);

  const gB = deferred(), bB = heldReads(new Map([[2, gB.promise]])), rB = new TranscriptReader(bB.io);
  await rB.read("file", async (file) => {
    await file.window(0, 2); file.ahead(2, 2);
    const other = file.window(1, 2);
    await tick();
    expect(bB.log).toEqual(["read 0", "done 0", "read 2"]);
    gB.resolve();
    expect([(await other).toString(), bB.log]).toEqual(["bc", ["read 0", "done 0", "read 2", "done 2", "read 1", "done 1"]]);
  });

  const gC = deferred(), bC = heldReads(new Map([[2, gC.promise]])), rC = new TranscriptReader(bC.io);
  const pendC = rC.read("file", async (f) => { await f.window(0, 2); f.ahead(2, 2); return "done"; });
  await tick(); await tick();
  expect(bC.closed).toEqual([]);
  await rC.read("other", (f) => f.window(0, 4));
  expect(bC.buffers.slice(0, 2)).not.toContain(bC.buffers[2]);
  gC.resolve();
  expect([await pendC, bC.closed]).toEqual(["done", ["other", "file"]]);
  await rC.read("last", (f) => f.window(0, 4));
  expect(bC.buffers.slice(0, 2)).toContain(bC.buffers[3]!);

  const gD = deferred(), bD = heldReads(new Map([[2, gD.promise]])), rD = new TranscriptReader(bD.io), unhandled: unknown[] = [];
  const hear = (e: unknown) => { unhandled.push(e); };
  process.on("unhandledRejection", hear);
  try {
    const abortD = new AbortController();
    const pendD = rD.read("file", async (f) => { await f.window(0, 2); f.ahead(2, 2); }, { signal: abortD.signal }).catch((e) => e);
    await tick(); await tick();
    abortD.abort(); expect(await pendD).toBeInstanceOf(TranscriptBusyError);
    gD.resolve(); await rD.settled(); await tick();
    expect([bD.closed, unhandled]).toEqual([["file"], []]);
  } finally { process.off("unhandledRejection", hear); }
});

it.skipIf(process.platform !== "linux")("selects event loop vs thread pool by filesystem, buffer reads, slow-call backoff, cancel, and waited()", async () => {
  for (const [type, local] of [[0x9123683e, true], [0xef53, true], [0x01021994, true], [0x6969, false], [0x65735546, false], [0x01021997, false]] as const) {
    const path = onFilesystem(type); stillClock(); const now = readsNow();
    expect((await new TranscriptReader().read(path, async (f) => { await f.stat(); return f.window(2, 4); })).toString()).toBe("cdef");
    expect(now() > 0).toBe(local);
    restoreAll();
  }

  for (const [type, local] of [[0x9123683e, true], [0x65735546, false]] as const) {
    const path = onFilesystem(type); stillClock(); const now = readsNow(); const into = Buffer.alloc(12, "-");
    const [middle, short, past] = await new TranscriptReader().read(path, async (f) => [await f.read(2, 4, into.subarray(0, 4)), await f.read(6, 6, into.subarray(4, 10)), await f.read(20, 2, into.subarray(10, 12))]);
    expect([middle!.toString(), short!.toString(), past!.length, middle!.buffer === into.buffer, into.toString(), now() > 0]).toEqual(["cdef", "gh\n", 0, true, "cdefgh\n-----", local]);
    restoreAll();
  }

  const pBuf = onFilesystem(0x9123683e), advBuf = stillClock(), rBuf = readsNow((c) => { if (c <= 2) advBuf(3); }), into = Buffer.alloc(4);
  expect(await new TranscriptReader().read(pBuf, async (f) => (await f.read(0, 1, into)).toString() + (await f.read(1, 1, into.subarray(1))).toString() + (await f.read(2, 2, into.subarray(2))).toString())).toBe("abcd");
  expect([rBuf(), into.toString()]).toEqual([2, "abcd"]); restoreAll();

  const pStat = onFilesystem(0x9123683e), advStat = stillClock(), rStat = readsNow((c) => { if (c <= 2) advStat(3); });
  expect(await new TranscriptReader().read(pStat, async (f) => { let t = ""; for (let i = 0; i < 4; i++) { await f.stat(); t += (await f.window(i, 1)).toString(); } return t; })).toBe("abcd");
  expect(rStat()).toBe(2); restoreAll();

  const mkBuf = (stalls: boolean, advance: (ms: number) => void) => {
    const buf = Buffer.alloc(1);
    if (stalls) buf.subarray = function (this: Buffer, ...args: Parameters<Buffer["subarray"]>) { advance(3); return Buffer.prototype.subarray.apply(this, args); };
    return buf;
  };
  for (const [stalls, onLoop] of [[[true, false, false, false], 4], [[true, true, false, false], 2], [[true, false, true, false], 4]] as const) {
    const path = onFilesystem(0x9123683e), adv = stillClock(), r = readsNow(), reader = new TranscriptReader();
    expect(await reader.read(path, async (f) => { let t = ""; for (const [i, s] of stalls.entries()) t += (await f.read(i, 1, mkBuf(s, adv))).toString(); return t; })).toBe("abcd");
    expect(r()).toBe(onLoop);
    expect((await reader.read(path, (f) => f.read(4, 1))).toString()).toBe("e");
    expect(r()).toBe(onLoop === 4 ? 5 : 2);
    restoreAll();
  }

  const pSec = onFilesystem(0x9123683e), advSec = stillClock(), rSec = readsNow((c) => { if (c <= 2) advSec(3); }), secReader = new TranscriptReader();
  const read4 = (from: number) => secReader.read(pSec, async (f) => (await f.window(from, 1)).toString() + (await f.window(from + 1, 1)).toString() + (await f.window(from + 2, 2)).toString());
  expect([await read4(0), await read4(2), rSec()]).toEqual(["abcd", "cdef", 2]);
  restores.push(() => setSystemTime()); setSystemTime(new Date(Date.now() + 1000));
  expect([await read4(4), rSec()]).toEqual(["efgh", 5]); restoreAll();

  const pCan = onFilesystem(0x9123683e); stillClock(); const rCan = readsNow(), canReader = new TranscriptReader(), abort = new AbortController();
  let windows = 0;
  const resCan = await canReader.read(pCan, async (f) => { while (windows < 100) { await f.window(0, 4); if (++windows === 3) abort.abort(); } return "past"; }, { signal: abort.signal }).catch((e) => e);
  expect(resCan).toBeInstanceOf(TranscriptBusyError); await canReader.settled();
  expect([windows, rCan(), canReader.size()]).toEqual([3, 3, { active: 0, waiting: 0, paths: 0 }]); restoreAll();

  const lookup = deferred(), pLook = onFilesystem(0x9123683e, "abcdefgh\n", lookup.promise); stillClock();
  const opensLook = opensAsync(), rLook = readsNow();
  const lookRead = new TranscriptReader().read(pLook, async (f) => (await f.window(0, 4)).toString());
  for (let turn = 0; turn < 100 && opensLook() === 0; turn++) await tick();
  expect([opensLook(), rLook()]).toEqual([1, 0]);
  lookup.resolve(); expect([await lookRead, rLook()]).toEqual(["abcd", 1]); restoreAll();

  const local = onFilesystem(0x9123683e); stillClock(); readsNow(); const wReader = new TranscriptReader(undefined, 1);
  expect(await wReader.read(local, async (f) => [f.waited(), (await f.window(0, 4), f.waited())])).toEqual([false, false]);
  const wHeld = deferred(), w1 = wReader.read(local, async () => { await wHeld.promise; }), w2 = wReader.read(local, async (f) => [f.waited(), (await f.window(0, 4), f.waited())]);
  wHeld.resolve(); await w1; expect(await w2).toEqual([true, false]); restoreAll();

  const net = onFilesystem(0x6969); stillClock();
  expect(await new TranscriptReader().read(net, async (f) => [f.waited(), (await f.window(0, 4), f.waited())])).toEqual([true, true]); restoreAll();

  const slow = onFilesystem(0x9123683e), advSlow = stillClock(); readsNow(() => advSlow(3));
  expect(await new TranscriptReader().read(slow, async (f) => [(await f.window(0, 4), f.waited()), (await f.window(0, 4), f.waited()), (await f.stat(), f.waited())])).toEqual([false, false, true]);
});

it.skipIf(process.platform !== "linux")("falls back to thread pool on slow/throwing openSync, closeSync, readSync, and cross-device mounts", async () => {
  for (const name of ["openSync", "closeSync"] as const) {
    const path = onFilesystem(0x9123683e), adv = stillClock(), calls = slowCalls(name, adv), opens = opensAsync(), reads = readsNow(), reader = new TranscriptReader();
    const read = () => reader.read(path, async (f) => (await f.window(0, 4)).toString());
    expect([await read(), opens(), reads()]).toEqual(["abcd", 1, 1]);
    expect([await read(), opens(), reads()]).toEqual(["abcd", 1, 2]);
    calls.ms = 3; expect(await read()).toBe("abcd"); calls.ms = 0;
    if (name === "openSync") expect(reads()).toBe(2);
    expect([await read(), opens()]).toEqual(["abcd", 2]);
    restores.push(() => setSystemTime()); setSystemTime(new Date(Date.now() + 1000));
    calls.fails = true; await read().then(() => {}, () => {});
    expect([opens(), await read(), opens()]).toEqual([2, "abcd", 3]);
    restoreAll();
  }

  const devPath = onFilesystem(0x9123683e), realStat = fsp.stat;
  const otherDev = spyOn(fsp, "stat").mockImplementation((async (...args: Parameters<typeof realStat>) => { const f = await realStat(...args); return Object.assign(Object.create(Object.getPrototypeOf(f)), f, { dev: Number(f.dev) + 1 }); }) as typeof realStat);
  restores.push(() => otherDev.mockRestore()); stillClock();
  const opensDev = opensAsync(), readsDev = readsNow(), devReader = new TranscriptReader();
  const readDev = () => devReader.read(devPath, async (f) => (await f.window(0, 4)).toString());
  expect([await readDev(), readsDev(), await readDev(), opensDev(), readsDev()]).toEqual(["abcd", 0, "abcd", 2, 0]); restoreAll();

  const errPath = onFilesystem(0x9123683e); stillClock();
  const opensErr = opensAsync(), realRead = fs.readSync; let fails = true;
  const readsErr = spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof realRead>) => { if (fails) { fails = false; throw Object.assign(new Error("readSync failed"), { code: "EIO" }); } return realRead(...args); }) as typeof realRead);
  restores.push(() => readsErr.mockRestore());
  const errReader = new TranscriptReader(), readErr = () => errReader.read(errPath, async (f) => (await f.window(0, 4)).toString());
  await expect(readErr()).rejects.toThrow("readSync failed");
  expect([await readErr(), opensErr(), readsErr.mock.calls.length]).toEqual(["abcd", 2, 1]);
});
