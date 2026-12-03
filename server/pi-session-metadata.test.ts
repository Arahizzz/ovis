import { afterEach, describe, expect, it, jest, mock, spyOn } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, fstatSync, mkdirSync, openSync, read, realpathSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionHistoryResponse, SessionSnapshot } from "../shared/protocol.ts";
import { PiLabelParser } from "./pi-session-label.ts";
import { PI_CHUNK_BYTES, PI_HEADER_DEADLINE_MS, PI_READ_DEADLINE_MS, PI_READERS, PiMetadataBusy, PiSessionReader } from "./pi-session-metadata.ts";
import { tempTracker } from "./server-test-helpers.ts";
import { listSessions, MAX_STATS, piSessionFolder } from "./session-history.ts";
import { handleSessionHistoryRequest } from "./session-history-routes.ts";

const tracker = tempTracker("ovis-pi-label-");
const readers: PiSessionReader[] = [];
const releases: Array<() => void> = [];
const ioGate = () => { const g = Promise.withResolvers<void>(); releases.push(g.resolve); return g; };

afterEach(async () => {
  const closing = readers.splice(0);
  for (const r of closing) r.close();
  for (const rel of releases.splice(0)) rel();
  await Promise.all(closing.map((r) => r.idle()));
  mock.restore();
  jest.useRealTimers();
  tracker.cleanup();
});

const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const header = (id = "fixture", cwd = process.cwd()) => line({ type: "session", version: 3, id, cwd, timestamp: "2026-10-01T09:00:00Z" });
const longHeader = (id: string) => line({ type: "session", version: 3, id, cwd: process.cwd(), ignored: "x".repeat(70 * 1024) });
const prompt = (content: unknown) => line({ type: "message", message: { role: "user", content } });
const name = (n: unknown) => line({ type: "session_info", name: n });
const filler = (size: number) => line({ type: "message", message: { role: "system", content: "x".repeat(size) } });
const readChunk = (fd: number, buf: Uint8Array, len: number, pos: number) =>
  new Promise<number>((done, fail) => read(fd, buf, 0, len, pos, (err, count) => (err ? fail(err) : done(count))));
const writeAt = (path: string, body: string, mtime?: number) => { writeFileSync(path, body); if (mtime !== undefined) utimesSync(path, mtime, mtime); };
const expectIdle = (reader: PiSessionReader) => expect(reader.size()).toEqual({ active: 0, waiting: 0 });
const openRead = (reader: PiSessionReader, file: string, deadline: number, phase?: "header" | "labels") =>
  reader.read(() => openSync(file, "r"), deadline, null, phase).catch((e: unknown) => e);

function fakeClock(initial = 0) {
  jest.useFakeTimers();
  let now = initial;
  spyOn(performance, "now").mockImplementation(() => now);
  return { get now() { return now; }, add(ms: number) { now += ms; }, advance(ms: number) { now += ms; jest.advanceTimersByTime(ms); } };
}
type Clock = ReturnType<typeof fakeClock>;

function fixture(options: ConstructorParameters<typeof PiSessionReader>[0] = {}) {
  const home = tracker.make(), store = join(home, "sessions"), folder = join(store, piSessionFolder(process.cwd()));
  mkdirSync(folder, { recursive: true });
  const file = join(folder, "fixture.jsonl"), io = { bytes: 0, max: 0, calls: 0 };
  const reader = new PiSessionReader({
    read: options.read ?? (async (fd, buf, len, pos) => {
      io.max = Math.max(io.max, len); io.calls++;
      const bytes = await readChunk(fd, buf, len, pos); io.bytes += bytes; return bytes;
    }),
    deadlineMs: options.deadlineMs,
  });
  readers.push(reader);
  const stores = { home, env: { PI_CODING_AGENT_SESSION_DIR: store }, piReader: reader };
  const write = (rel: string, body: string, mtime?: number) => { const p = join(folder, rel); writeAt(p, body, mtime); return p; };
  return { file, folder, reader, io, stores, write, list: () => listSessions("pi", process.cwd(), stores) };
}

function blockingFixture(triggerAt: number) {
  const entered = Promise.withResolvers<void>(), release = ioGate(), descriptors = new Set<number>();
  const f = fixture({
    read: async (fd, buf, len, pos) => {
      descriptors.add(fd);
      if (descriptors.size === triggerAt) entered.resolve();
      await release.promise;
      return readChunk(fd, buf, len, pos);
    },
  });
  return { f, entered, release, descriptors };
}

function slowFixture(clock: Clock, ratio = 0.6, opts: { onlyChunk?: boolean; onAfter?: (pos: number) => void } = {}) {
  const positions: number[] = [];
  let enabled = true;
  const f = fixture({
    read: async (fd, buf, len, pos) => {
      const count = await readChunk(fd, buf, len, pos);
      if (!opts.onlyChunk || len === PI_CHUNK_BYTES) {
        positions.push(pos);
        if (enabled) clock.add(PI_READ_DEADLINE_MS * ratio);
        opts.onAfter?.(pos);
      }
      return count;
    },
  });
  return { f, positions, setSlow: (v: boolean) => { enabled = v; } };
}

const spyRead = (reader: PiSessionReader, wrap: (orig: PiSessionReader["read"], ...args: Parameters<PiSessionReader["read"]>) => ReturnType<PiSessionReader["read"]>) => {
  const orig = reader.read.bind(reader);
  return spyOn(reader, "read").mockImplementation((...args) => wrap(orig, ...args));
};

const feedBytes = (bytes: Buffer, chunk = 7) => {
  const parser = new PiLabelParser();
  for (let at = 0; at < bytes.length; at += chunk) parser.feed(bytes.subarray(at, at + chunk));
  return parser.finish();
};
const parsed = (body: string, chunk = 7) => feedBytes(Buffer.from(body), chunk);

describe("Pi native label semantics", () => {
  it("skips native falsy JSON preambles before a valid header, with or without trailing whitespace", async () => {
    const f = fixture(), body = header() + prompt("visible prompt");
    for (const value of ['""', "null", "false", "0", "-0"]) {
      for (const ws of ["", " ", "\t"]) {
        const transcript = `${value}${ws}\n${body}`;
        for (const chunk of [1, 7, PI_CHUNK_BYTES]) expect(parsed(transcript, chunk)).toMatchObject({ header: { id: "fixture" }, firstMessage: "visible prompt" });
        writeFileSync(f.file, transcript);
        expect((await f.list())[0]).toMatchObject({ id: "fixture", firstMessage: "visible prompt" });
      }
    }
  });

  it("refuses a truthy non-header preamble instead of skipping its projected value", () => {
    for (const value of ['"not a header"', '" "', '"\\u0000"', "true", "1", "-1", "[]", "{}"]) {
      for (const ws of ["", " "]) for (const chunk of [1, 7, PI_CHUNK_BYTES]) expect(parsed(`${value}${ws}\n${header()}`, chunk).header?.id).toBe("");
    }
  });

  it("retains exact bounded header identities but never substitutes an overflowing prefix", () => {
    for (const field of ["id", "cwd"] as const) {
      for (const chunk of [1, PI_CHUNK_BYTES]) {
        const exact = { type: "session", version: 3, id: "fixture", cwd: process.cwd(), [field]: "x".repeat(16384) };
        expect(parsed(line(exact), chunk).header?.[field]).toBe(exact[field]);
        for (const suffix of [" ", "other"]) expect(parsed(line({ ...exact, [field]: exact[field] + suffix }), chunk).header?.[field]).toBe("");
      }
    }
  });

  it("uses latest names, trims them, clears them explicitly and ignores extension titles", () => {
    const body = header() + prompt(" First prompt ") + name("old") + line({ type: "title", title: "not a Pi name" });
    expect(parsed(body).title).toBe("old");
    expect(parsed(body + name("  new name  ")).title).toBe("new name");
    for (const clear of ["", " \t\n ", null, undefined]) expect(parsed(body + name(clear))).toMatchObject({ title: null, firstMessage: "First prompt" });
  });

  it("takes the first usable user text, text blocks only joined with spaces, not input_text or images", () => {
    const body = header() + prompt("   ") + prompt([{ type: "image", data: "abc" }, { type: "input_text", text: "not Pi text" }])
      + prompt([{ type: "text", text: "  Hello" }, { type: "image", data: "abc" }, { type: "text", text: "world  " }]) + prompt("later");
    expect(parsed(body).firstMessage).toBe("Hello world");
    expect(parsed(header() + prompt("  string content  ")).firstMessage).toBe("string content");
    expect(parsed(header() + prompt([{ type: "text", text: "a " }, { type: "text", text: " b" }])).firstMessage).toBe("a   b");
    expect(parsed(header() + prompt([{ type: "text", text: " ".repeat(10000) + "after leading whitespace" }])).firstMessage).toBe("after leading whitespace");
  });

  it("matches JSON parsing across every boundary, escapes and Unicode included", () => {
    const body = header() + prompt([{ type: "text", text: 'Hello 🐑 한글 \\ "\n\t' }, { type: "text", text: "friend" }]) + '{"type":"session_info","name":"a \\uD83D\\uDC11 \\uD55C"}\n';
    for (let size = 1; size < 80; size++) expect(parsed(body, size)).toMatchObject({ title: "a 🐑 한", firstMessage: 'Hello 🐑 한글 \\ "\n\t friend' });
  });

  it("does not trust malformed records, but keeps reading after enormous and deeply nested ones", () => {
    for (const bad of ['{"type":"session_info","name":"bad",}', '{"type":"session_info","name":"bad"} trailing', '{"type":"session_info","name":"bad\\q"}', '{"type":"session_info","name":"bad","x":01}']) {
      expect(parsed(header() + name("good") + bad + "\n").title).toBe("good");
    }
    const deeplyNested = `{"x":${"[".repeat(100)}0${"]".repeat(100)}}\n`;
    expect(parsed(header() + deeplyNested + "{broken\n" + filler(512 * 1024) + prompt("readable"), PI_CHUNK_BYTES).firstMessage).toBe("readable");
  });

  it("validates controls even in ignored string spans after the label and across read chunks", () => {
    const prefix = "x".repeat(PI_CHUNK_BYTES + 19);
    for (let code = 0; code < 32; code++) {
      const invalid = `{"type":"session_info","name":"bad","ignored":"${prefix}${String.fromCharCode(code)}"}\n`;
      expect(() => JSON.parse(invalid)).toThrow();
      expect(parsed(header() + name("good") + invalid, PI_CHUNK_BYTES).title).toBe("good");
    }
    expect(parsed(header() + line({ type: "session_info", name: "valid", ignored: `${prefix}\"\\\n\t\u2028\u2029🐑` }), PI_CHUNK_BYTES).title).toBe("valid");
  });

  it("keeps clipping and escape semantics when ordinary string spans cross chunk boundaries", () => {
    const leading = " ".repeat(PI_CHUNK_BYTES - 15);
    const body = header() + prompt([{ type: "text", text: `${leading}${"p".repeat(2000)} tail \\"🐑` }]) + name(`${leading}${"n".repeat(200)} tail \\"🐑`);
    for (const chunk of [127, PI_CHUNK_BYTES - 1, PI_CHUNK_BYTES, PI_CHUNK_BYTES + 1]) {
      expect(parsed(body, chunk)).toMatchObject({ title: `${"n".repeat(200)} …`, firstMessage: `${"p".repeat(2000)} …` });
    }
  });

  it("rejects BOM-prefixed records as native JSON.parse does, including split BOM bytes", () => {
    const invalid = `\ufeff${name("bad").trimEnd()}`;
    expect(() => JSON.parse(invalid)).toThrow();
    for (let size = 1; size < 8; size++) {
      expect(parsed(header() + name("good") + invalid + "\n", size).title).toBe("good");
      expect(parsed(header() + name("good") + invalid + "\n" + name("after"), size).title).toBe("after");
    }
  });

  it("rejects malformed UTF-8 inside retained and ignored fields, recovers, and flushes EOF cleanly", () => {
    for (const ignored of [false, true]) {
      const prefix = ignored ? '{"type":"session_info","name":"bad","ignored":"' : '{"type":"session_info","name":"';
      for (const bad of [[0xff], [0xc0, 0xaf], [0xe2], [0xe2, 0x28, 0xa1], [0xed, 0xa0, 0x80]]) {
        for (const nl of ["", "\n"]) {
          const bytes = Buffer.concat([Buffer.from(header() + name("good") + prefix), Buffer.from(bad), Buffer.from(`"}${nl}`)]);
          for (const chunk of [1, 7, PI_CHUNK_BYTES]) expect(feedBytes(bytes, chunk).title).toBe("good");
        }
      }
    }
    const parser = new PiLabelParser();
    parser.feed(Buffer.from(header() + name("good")));
    parser.feed(Buffer.concat([Buffer.from('{"type":"session_info","name":"'), Buffer.from([0xff]), Buffer.from('"}\n')]));
    parser.feed(Buffer.from('{"type":"session_info","name":"next","ignored":1'));
    parser.feed(Buffer.from("2}\n"));
    expect(parser.finish().title).toBe("next");

    const prefix = Buffer.from(header() + name("good")), final = Buffer.from(name("끝 🐑").trimEnd());
    for (const { bytes, title } of [
      { bytes: Buffer.concat([prefix, final]), title: "끝 🐑" },
      ...[[0xe2], [0xe2, 0x82], [0xf0, 0x9f, 0x90]].map((tail) => ({ bytes: Buffer.concat([prefix, final, Buffer.from(tail)]), title: "good" })),
    ]) for (const size of [1, 2, 3, 7]) expect(feedBytes(bytes, size).title).toBe(title);
  });

  it("retains clipped text from huge user/image and name records, not their conversation payloads", () => {
    const label = parsed(header() + prompt([{ type: "image", data: "a".repeat(512 * 1024) }, { type: "text", text: "hello".repeat(10000) }]) + name(" ".repeat(10000) + "n".repeat(10000)), PI_CHUNK_BYTES);
    expect(label.title).toBe("n".repeat(201));
    expect(label.firstMessage).toBe("hello".repeat(401).slice(0, 2001));
    expect(JSON.stringify(label).length).toBeLessThan(2500);
  });
});

describe("Pi stat-keyed streaming reader", () => {
  it("finishes multichunk headerless files once and reaches the older session by the fourth open", async () => {
    fakeClock();
    const f = fixture();
    writeAt(f.file, header("older-real-session") + name("Still available"), 1);
    const whitespace = " ".repeat(PI_CHUNK_BYTES + 1);
    for (let n = 0; n < 150; n++) f.write(`headerless-${n}.jsonl`, whitespace, 2 + n);
    for (let open = 0; open < 3; open++) await expect(f.list()).rejects.toBeInstanceOf(PiMetadataBusy);
    const rows = await f.list();
    expect(rows).toMatchObject([{ id: "older-real-session", title: "Still available" }]);
    expect(f.io.calls).toBe(301);
    const bytes = f.io.bytes;
    for (let open = 0; open < 2; open++) expect(await f.list()).toEqual(rows);
    expect(f.io.calls).toBe(301);
    expect(f.io.bytes).toBe(bytes);
    expect(f.reader.cacheSize()).toBe(151);
    appendFileSync(join(f.folder, "headerless-149.jsonl"), header("newly-readable") + name("Appended session"));
    expect(await f.list()).toEqual(rows);
    expect(await f.list()).toMatchObject([{ id: "newly-readable", title: "Appended session" }, { id: "older-real-session" }]);
    expect(f.io.calls).toBe(303);
  });

  it.each([200, 201])("lists the older session behind %i unchanged empty files without a false empty response", async (count) => {
    fakeClock();
    const f = fixture();
    writeAt(f.file, header("older-real-session") + name("Still available"), 1);
    for (let n = 0; n < count; n++) f.write(`empty-${n}.jsonl`, "", 2 + n);
    for (let open = 0; open < 2; open++) expect(await f.list()).toMatchObject([{ id: "older-real-session", title: "Still available" }]);
    expect(f.reader.cacheSize()).toBe(1);
    expect(f.io.calls).toBe(1);
  });

  it("preserves long header checkpoints with interleaved empties and keeps newest checkpoints past cache size", async () => {
    fakeClock();
    const f1 = fixture();
    for (let n = 0; n < 50; n++) {
      const time = 1_790_000_000 + (50 - n) * 7;
      f1.write(`long-${n}.jsonl`, longHeader(`long-${n}`) + name(`Session ${n}`), time);
      if (n < 49) for (let gap = 1; gap <= 6; gap++) f1.write(`empty-${n}-${gap}.jsonl`, "", time - gap);
    }
    await expect(f1.list()).rejects.toBeInstanceOf(PiMetadataBusy);
    const rows1 = await f1.list();
    expect(rows1.map((r) => r.id)).toEqual(Array.from({ length: 50 }, (_, n) => `long-${n}`));
    expect(rows1.map((r) => r.title)).toEqual(Array.from({ length: 50 }, (_, n) => `Session ${n}`));
    expect(f1.reader.cacheSize()).toBe(50);
    expect(f1.io.calls).toBe(100);

    const f2 = fixture();
    for (let n = 0; n < 257; n++) f2.write(`${n}.jsonl`, longHeader(`long-header-${n}`) + name(`Session ${n}`), 1_790_000_000 + n);
    await expect(f2.list()).rejects.toBeInstanceOf(PiMetadataBusy);
    const firstReads = f2.io.calls;
    const rows2 = await f2.list();
    expect(rows2.map((r) => r.id)).toEqual(Array.from({ length: 50 }, (_, n) => `long-header-${256 - n}`));
    expect(rows2.map((r) => r.title)).toEqual(Array.from({ length: 50 }, (_, n) => `Session ${256 - n}`));
    expect(firstReads).toBeLessThanOrEqual(50);
    expect(f2.io.calls - firstReads).toBe(50);
    expect(f2.reader.cacheSize()).toBeLessThanOrEqual(256);
    expect(f2.io.max).toBeLessThanOrEqual(PI_CHUNK_BYTES);
  });

  it.each([["busy, not empty", false], ["checked rows", true]] as const)("returns %s when the header phase times out", async (_label, earlier) => {
    const clock = fakeClock(), entered = Promise.withResolvers<void>(), release = ioGate();
    const f = fixture({
      read: async (fd, buf, len, pos) => {
        if (len === PI_CHUNK_BYTES) { entered.resolve(); await release.promise; }
        return readChunk(fd, buf, len, pos);
      },
    });
    writeAt(f.file, header("held") + filler(PI_CHUNK_BYTES), 1);
    if (earlier) f.write("checked.jsonl", header("checked") + name("Available"), 2);
    const outcome = f.list().then((rows) => ({ rows }), (error: unknown) => ({ error }));
    await entered.promise;
    clock.advance(PI_HEADER_DEADLINE_MS + 1);
    if (earlier) expect(await outcome).toMatchObject({ rows: [{ id: "checked", title: "Available" }] });
    else { const res = await outcome; expect("error" in res && res.error instanceof PiMetadataBusy).toBe(true); }
    expect(f.reader.size().active).toBe(1);
    release.resolve();
    await f.reader.idle();
  });

  it.each(["active", "queued"] as const)("review timeout: bounds an %s header request while filesystem work is held", async (phase) => {
    const clock = fakeClock();
    const { f, entered, release, descriptors } = blockingFixture(phase === "queued" ? PI_READERS : 1);
    writeFileSync(f.file, header());
    const blockers = phase === "queued" ? Array.from({ length: PI_READERS }, () => openRead(f.reader, f.file, 2000)) : [];
    if (phase === "queued") await entered.promise;
    let opened = false;
    const outcome = f.reader.read(() => { opened = true; return openSync(f.file, "r"); }, 50, null, "header")
      .then((value) => ({ value }), (error: unknown) => ({ error }));
    if (phase === "active") await entered.promise;
    clock.advance(51);
    await Promise.resolve();
    expect(await Promise.race([outcome, Promise.resolve({ pending: true })])).toHaveProperty("error");
    expect(opened).toBe(phase === "active");
    for (const fd of descriptors) expect(fstatSync(fd).isFile()).toBe(true);
    release.resolve();
    await Promise.all(blockers);
    await f.reader.idle();
  });

  it.each(["long header", "malformed preamble", "incomplete preamble"] as const)("review regression: advances a %s without hiding the older row forever", async (prefix) => {
    fakeClock();
    const f = fixture();
    const body = prefix === "long header" ? longHeader("large-header")
      : `{"broken":"${"x".repeat(70 * 1024)}${prefix === "malformed preamble" ? '" trailing\n' : "\n"}` + header("large-header");
    writeAt(f.file, body + name("Recovered header"), 2);
    f.write("older.jsonl", header("older") + name("Older row"), 1);
    expect((await f.list()).map((r) => r.id)).toContain("older");
    expect(await f.list()).toMatchObject([{ id: "large-header", title: "Recovered header" }, { id: "older" }]);
  });

  it("review regression: foreign headers cannot evict the eligible scan checkpoint on every open", async () => {
    const clock = fakeClock();
    const { f, positions } = slowFixture(clock, 0.6, { onlyChunk: true });
    writeAt(f.file, header() + filler(2 * PI_CHUNK_BYTES) + name("Eventually complete"), 1);
    for (let n = 0; n < 260; n++) f.write(`foreign-${n}.jsonl`, header(`foreign-${n}`, "/foreign"), 2 + n);
    expect(await f.list()).toMatchObject([{ id: "fixture", title: null }]);
    expect(await f.list()).toMatchObject([{ id: "fixture", title: "Eventually complete" }]);
    expect(positions.filter((p) => p === 0)).toHaveLength(1);
  });

  it("fills labels on later opens even when the header pass spends the whole listing deadline", async () => {
    const clock = fakeClock();
    const { f, positions } = slowFixture(clock, 0.2);
    writeFileSync(f.file, header() + filler(3 * PI_CHUNK_BYTES) + name("Eventually named"));
    spyRead(f.reader, (orig, ...args) => { if (args[3] === "header") clock.add(PI_READ_DEADLINE_MS + 100); return orig(...args); });
    const titles: Array<string | null> = [], reads: number[] = [];
    for (let open = 0; open < 4; open++) {
      const before = positions.length;
      const rows = await f.list();
      expect(rows.map((r) => r.id)).toEqual(["fixture"]);
      titles.push(rows[0]!.title);
      reads.push(positions.length - before);
    }
    expect(titles).toEqual([null, "Eventually named", "Eventually named", "Eventually named"]);
    expect(reads[0]).toBeGreaterThan(1);
    expect(Math.max(...reads)).toBeLessThanOrEqual(3);
  });

  it("review regression: labelled rows do not spend the reserve ahead of an unfinished one", async () => {
    const clock = fakeClock(), f = fixture();
    writeAt(f.file, header("unfinished") + filler(2 * PI_CHUNK_BYTES) + name("Eventually named"), 1);
    f.write("named.jsonl", header("named") + name("Already named"), 2);
    spyRead(f.reader, (orig, ...args) => { clock.add(args[3] === "header" ? PI_READ_DEADLINE_MS : PI_READ_DEADLINE_MS * 0.15); return orig(...args); });
    let last: Array<string | null> = [];
    for (let open = 0; open < 3; open++) last = (await f.list()).map((r) => r.title);
    expect(last).toEqual(["Already named", "Eventually named"]);
  });

  it("review regression: Windows header eligibility spends the last identity checks only once", async () => {
    fakeClock();
    const f = fixture(), cwd = "C:\\work\\project", alias = "X:\\alias";
    const folder = join(f.stores.env.PI_CODING_AGENT_SESSION_DIR, piSessionFolder(cwd, "win32"));
    mkdirSync(folder);
    writeFileSync(join(folder, "alias.jsonl"), header("alias", alias) + name("Checked once"));
    let identities = 0;
    const rows = await listSessions("pi", cwd, {
      ...f.stores, platform: "win32", realpath: (p) => p, spent: MAX_STATS - 6,
      stat: (p, bigint) => {
        const target = p === cwd || p === alias ? (identities++, folder) : p;
        return bigint ? statSync(target, { bigint: true }) : statSync(target);
      },
    });
    expect(rows).toMatchObject([{ id: "alias", title: "Checked once" }]);
    expect(identities).toBe(2);
  });

  it.each(["append", "read error", "delete", "replace"] as const)("review regression: preserves established rows after label %s", async (failure) => {
    fakeClock();
    let changed = false;
    const f = fixture({
      read: async (fd, buf, len, pos) => {
        if (pos > 0 && !changed) {
          changed = true;
          if (failure === "append") appendFileSync(f.file, name("Torn name"));
          if (failure === "read error") throw new Error("synthetic EIO");
        }
        return readChunk(fd, buf, len, pos);
      },
    });
    writeAt(f.file, header("newest") + filler(2 * PI_CHUNK_BYTES) + name("Do not publish"), 2);
    f.write("older.jsonl", header("older") + name("Older"), 1);
    spyRead(f.reader, (orig, ...args) => {
      if (args[3] !== "header" && !changed && (failure === "delete" || failure === "replace")) {
        changed = true; rmSync(f.file);
        if (failure === "replace") writeFileSync(f.file, header("replacement") + name("Wrong identity"));
      }
      return orig(...args);
    });
    expect(await f.list()).toMatchObject([{ id: "newest", title: null, firstMessage: null }, { id: "older" }]);
    expect(changed).toBe(true);
  });

  it.each(["queued", "first chunk", "later chunk"] as const)("lists every row when the deadline expires in the %s and fills labels on reopening", async (expiry) => {
    const clock = fakeClock(), entered = Promise.withResolvers<void>(), release = ioGate();
    let held = 0, expire = true;
    const f = fixture({
      read: async (fd, buf, len, pos) => {
        if (expiry === "queued" && held < PI_READERS) { if (++held === PI_READERS) entered.resolve(); await release.promise; }
        const count = await readChunk(fd, buf, len, pos);
        if (expiry !== "queued" && expire && pos === (expiry === "first chunk" ? 0 : PI_CHUNK_BYTES)) { expire = false; clock.add(PI_READ_DEADLINE_MS + 1); }
        return count;
      },
    });
    writeAt(f.file, header("newest") + filler(2 * PI_CHUNK_BYTES) + name("Finished newest"), 3);
    for (const [id, time] of [["middle", 2], ["oldest", 1]] as const) f.write(`${id}.jsonl`, header(id) + prompt(`Prompt ${id}`) + name(`Finished ${id}`), time);
    const active = expiry === "queued" ? Array.from({ length: PI_READERS }, () => openRead(f.reader, f.file, 10 * PI_READ_DEADLINE_MS)) : [];
    if (expiry === "queued") await entered.promise;
    const queued = Promise.withResolvers<void>();
    spyRead(f.reader, (orig, ...args) => { const r = orig(...args); queued.resolve(); return r; });
    const listing = f.list().then((rows) => ({ rows }), (error: unknown) => ({ error }));
    if (expiry === "queued") { await queued.promise; clock.advance(PI_READ_DEADLINE_MS + 1); release.resolve(); await Promise.all(active); }
    const outcome = await listing;
    if ("error" in outcome) throw outcome.error;
    const first = outcome.rows;
    expect(first.map((r) => r.id)).toEqual(["newest", "middle", "oldest"]);
    expect(first.map((r) => [r.title, r.firstMessage])).toEqual([[expiry === "later chunk" ? null : "Finished newest", null], ["Finished middle", "Prompt middle"], ["Finished oldest", "Prompt oldest"]]);
    expect(first.every((r) => r.resume !== null)).toBe(true);
    await f.reader.idle();
    expect((await f.list()).map((r) => r.title)).toEqual(["Finished newest", "Finished middle", "Finished oldest"]);
  });

  it("keeps an older cached row on the first open while the newest scan expires", async () => {
    const clock = fakeClock();
    const { f, setSlow } = slowFixture(clock);
    setSlow(false);
    writeAt(f.file, header("older") + name("Cached older"), 1);
    expect(await f.list()).toMatchObject([{ id: "older", title: "Cached older" }]);
    f.write("newest.jsonl", header("newest") + filler(2 * PI_CHUNK_BYTES) + name("New label"), 2);
    setSlow(true);
    expect(await f.list()).toMatchObject([{ id: "newest", title: null, firstMessage: null }, { id: "older", title: "Cached older" }]);
  });

  it("returns rows with unfinished labels at the deadline and fills them on a later listing", async () => {
    const clock = fakeClock();
    const { f, positions } = slowFixture(clock);
    writeFileSync(f.file, header() + prompt("first prompt") + name("early name") + filler(2 * PI_CHUNK_BYTES) + name("final name"));
    expect(await f.list()).toMatchObject([{ id: "fixture", title: null, firstMessage: null, startedAt: "2026-10-01T09:00:00.000Z", resume: { argv: ["pi", "--session", "fixture"] } }]);
    expect(positions).toEqual([0, PI_CHUNK_BYTES]);
    expectIdle(f.reader);
    expect(await f.list()).toMatchObject([{ id: "fixture", title: "final name", firstMessage: "first prompt" }]);
    expect(positions).toEqual([0, PI_CHUNK_BYTES, 2 * PI_CHUNK_BYTES]);
    expect(await f.list()).toMatchObject([{ title: "final name" }]);
    expect(positions).toHaveLength(3);
  });

  it("returns a checked header while an expired read is held, then closes and resumes its descriptor", async () => {
    const clock = fakeClock(), entered = Promise.withResolvers<number>(), release = ioGate(), positions: number[] = [];
    const f = fixture({
      read: async (fd, buf, len, pos) => {
        positions.push(pos);
        if (pos === PI_CHUNK_BYTES) { entered.resolve(fd); await release.promise; }
        return readChunk(fd, buf, len, pos);
      },
    });
    writeFileSync(f.file, header() + prompt("early prompt") + filler(2 * PI_CHUNK_BYTES) + name("finished"));
    const listing = f.list();
    const fd = await entered.promise;
    clock.advance(PI_READ_DEADLINE_MS);
    expect(await listing).toMatchObject([{ id: "fixture", title: null, firstMessage: null }]);
    expect(fstatSync(fd).isFile()).toBe(true);
    expect(f.reader.size()).toEqual({ active: 1, waiting: 0 });
    release.resolve();
    await f.reader.idle();
    expect(() => fstatSync(fd)).toThrow();
    expect(await f.list()).toMatchObject([{ title: "finished", firstMessage: "early prompt" }]);
    expect(positions).toEqual([0, PI_CHUNK_BYTES, 2 * PI_CHUNK_BYTES]);
  });

  it("discards partial progress after stat changes, including a same-size rewrite with restored mtime", async () => {
    const clock = fakeClock();
    for (const change of ["append", "truncate", "rewrite", "replace", "delete"] as const) {
      const { f, positions, setSlow } = slowFixture(clock);
      const body = header() + prompt("old prompt") + filler(2 * PI_CHUNK_BYTES) + name("old name");
      writeFileSync(f.file, body);
      expect(await f.list()).toMatchObject([{ title: null, firstMessage: null }]);
      const time = statSync(f.file).mtime;
      if (change === "append") appendFileSync(f.file, name("new name"));
      else if (change === "truncate") truncateSync(f.file, Buffer.byteLength(header()));
      else if (change === "rewrite") { writeFileSync(f.file, body.replace("old prompt", "new prompt").replace("old name", "new name")); utimesSync(f.file, time, time); }
      else if (change === "replace") { renameSync(f.file, `${f.file}.old`); writeFileSync(f.file, header("replacement") + prompt("new prompt") + name("new name")); }
      else rmSync(f.file);
      setSlow(false);
      positions.length = 0;
      const rows = await f.list();
      if (change === "delete") { expect(rows).toEqual([]); expect(positions).toEqual([]); expect(f.reader.cacheSize()).toBe(0); }
      else {
        expect(positions[0]).toBe(0);
        expect(rows).toMatchObject([{
          id: change === "replace" ? "replacement" : "fixture",
          title: change === "truncate" ? null : "new name",
          firstMessage: change === "truncate" ? null : change === "append" ? "old prompt" : "new prompt",
        }]);
      }
    }
  });

  it("never publishes labels from a resumed scan changed while it is read", async () => {
    const clock = fakeClock();
    let mutate = false;
    const { f } = slowFixture(clock, 0.6, { onAfter: () => { if (mutate) { mutate = false; appendFileSync(f.file, name("changed during resumed read")); } } });
    writeFileSync(f.file, header() + name("must not escape") + filler(2 * PI_CHUNK_BYTES));
    expect(await f.list()).toMatchObject([{ title: null, firstMessage: null }]);
    mutate = true;
    expect(await f.list()).toMatchObject([{ id: "fixture", title: null, firstMessage: null }]);
    expect(f.reader.cacheSize()).toBe(0);
    expect(await f.list()).toMatchObject([{ title: null }]);
    expect(await f.list()).toMatchObject([{ title: "changed during resumed read" }]);
  });

  it("reuses unchanged labels without reads and refreshes appended names and clears", async () => {
    const f = fixture();
    const body = header() + filler(128 * 1024) + line({ type: "custom", data: "s".repeat(128 * 1024) }) + prompt("late short prompt") + name("  name in the middle  ") + filler(3 * 1024 * 1024);
    writeFileSync(f.file, body);
    const rows = await f.list();
    expect(rows[0]).toMatchObject({ title: "name in the middle", firstMessage: "late short prompt", resume: { argv: ["pi", "--session", "fixture"] } });
    const bytes = Buffer.byteLength(body);
    expect(f.io.bytes).toBe(bytes);
    expect(f.io.max).toBeLessThanOrEqual(PI_CHUNK_BYTES);
    const firstReads = f.io.calls;
    expect(await f.list()).toEqual(rows);
    expect(f.io.bytes).toBe(bytes);
    expect(f.io.calls).toBe(firstReads);
    const suffix = name("renamed");
    appendFileSync(f.file, suffix);
    expect((await f.list())[0]?.title).toBe("renamed");
    expect(f.io.bytes).toBe(2 * bytes + Buffer.byteLength(suffix));
    appendFileSync(f.file, name("  "));
    expect((await f.list())[0]).toMatchObject({ title: null, firstMessage: "late short prompt" });
  });

  it("lists the newest 50 long sessions whole and reads zero bytes on repeat", async () => {
    const f = fixture({ deadlineMs: 120_000 });
    const system = filler(1024 * 1024), extension = line({ type: "custom", data: { snapshot: "e".repeat(1024 * 1024) } });
    const output = line({ type: "message", message: { role: "toolResult", content: [{ type: "text", text: `${"synthetic output ".repeat(16)}\n\\\"🐑`.repeat(4000) }] } });
    let expectedBytes = 0;
    for (let n = 0; n < 202; n++) {
      const body = header(`session-${n}`) + (n < 152 ? prompt("older session") : system + prompt(`First prompt ${n}`) + extension + name(`Session ${n}`) + output + system);
      f.write(`${n}.jsonl`, body, 1_790_000_000 + n);
      if (n >= 152) expectedBytes += Buffer.byteLength(body);
    }
    const rows = await f.list();
    expect(rows.map((r) => r.id)).toEqual(Array.from({ length: 50 }, (_, n) => `session-${201 - n}`));
    expect(rows.every((r, n) => r.title === `Session ${201 - n}` && r.firstMessage === `First prompt ${201 - n}`)).toBe(true);
    expect(f.io.bytes).toBe(expectedBytes);
    expect(await f.list()).toEqual(rows);
    expect(f.io.bytes).toBe(expectedBytes);
    expect(f.io.max).toBeLessThanOrEqual(PI_CHUNK_BYTES);
    expectIdle(f.reader);
  }, 30_000);

  it("reads partial JSONL, split multibyte, and unterminated final records afresh on later writes", async () => {
    const f1 = fixture(), bytes = Buffer.from(prompt("한글 🐑")), split = bytes.indexOf(Buffer.from("한")) + 1;
    writeFileSync(f1.file, header() + name("named"));
    appendFileSync(f1.file, bytes.subarray(0, split));
    expect((await f1.list())[0]).toMatchObject({ title: "named", firstMessage: null });
    appendFileSync(f1.file, bytes.subarray(split));
    expect((await f1.list())[0]).toMatchObject({ title: "named", firstMessage: "한글 🐑" });
    appendFileSync(f1.file, '{"type":"session_info","name":"');
    expect((await f1.list())[0]?.title).toBe("named");
    appendFileSync(f1.file, '"}\n' + name("latest"));
    expect((await f1.list())[0]?.title).toBe("latest");

    const f2 = fixture();
    writeFileSync(f2.file, header() + prompt("first") + name("old"));
    appendFileSync(f2.file, name("preview").trimEnd());
    expect((await f2.list())[0]?.title).toBe("preview");
    appendFileSync(f2.file, "garbage\n");
    expect((await f2.list())[0]?.title).toBe("old");
    appendFileSync(f2.file, name("after"));
    expect((await f2.list())[0]?.title).toBe("after");
  });

  it("reads replacements, truncation, same-size rewrites with restored mtime, changed middles and deletion afresh", async () => {
    const f = fixture(), initial = header() + filler(70 * 1024) + name("old") + filler(70 * 1024) + prompt("first");
    writeFileSync(f.file, initial);
    expect((await f.list())[0]?.title).toBe("old");
    const originalTime = statSync(f.file).mtime;
    writeFileSync(f.file, initial.replace('"old"', '"new"'));
    utimesSync(f.file, originalTime, originalTime);
    expect((await f.list())[0]?.title).toBe("new");
    writeFileSync(f.file, initial.replace('"old"', '"mid"') + filler(1000));
    expect((await f.list())[0]?.title).toBe("mid");
    truncateSync(f.file, Buffer.byteLength(header()));
    expect((await f.list())[0]).toMatchObject({ title: null, firstMessage: null });
    renameSync(f.file, `${f.file}.old`);
    writeFileSync(f.file, header("replacement") + prompt("replacement prompt"));
    expect((await f.list())[0]).toMatchObject({ id: "replacement", firstMessage: "replacement prompt" });
    expect(f.reader.cacheSize()).toBe(1);
    rmSync(f.file);
    expect(await f.list()).toEqual([]);
    expect(f.reader.cacheSize()).toBe(0);
  });

  it("keeps same-ID files independent, drops deleted without evicting others, and bounds/clears cache", async () => {
    const a = fixture(), b = fixture();
    b.stores.piReader = a.reader;
    writeFileSync(a.file, header() + name("store A"));
    writeFileSync(b.file, header() + name("store B"));
    expect((await a.list())[0]?.title).toBe("store A");
    expect((await b.list())[0]?.title).toBe("store B");
    a.write("other.jsonl", header() + name("other path"));
    expect((await a.list()).map((r) => r.title).sort()).toEqual(["other path", "store A"]);

    const c = fixture(), d = fixture();
    d.stores.piReader = c.reader;
    writeFileSync(c.file, header("a") + prompt("first A"));
    writeFileSync(d.file, header("b") + prompt("first B"));
    await c.list();
    const rows = await d.list();
    expect(c.reader.cacheSize()).toBe(2);
    const reads = c.io.calls;
    rmSync(c.file);
    expect(await c.list()).toEqual([]);
    expect(c.reader.cacheSize()).toBe(1);
    expect(await d.list()).toEqual(rows);
    expect(c.io.calls).toBe(reads);

    const shared = fixture();
    for (let store = 0; store < 6; store++) {
      const f = store === 0 ? shared : fixture();
      f.stores.piReader = shared.reader;
      for (let n = 0; n < 50; n++) f.write(`${n}.jsonl`, header(`s-${store}-${n}`) + prompt("small"));
      expect(await f.list()).toHaveLength(50);
      expect(shared.reader.cacheSize()).toBeLessThanOrEqual(256);
    }
    expect(shared.reader.cacheSize()).toBe(256);
    shared.reader.close();
    expect(shared.reader.cacheSize()).toBe(0);
  });

  it("bounds open readers and waiting tasks, and closes descriptors on stop", async () => {
    const { f, entered, release, descriptors } = blockingFixture(PI_READERS);
    writeFileSync(f.file, header());
    const jobs = Array.from({ length: 40 }, () => openRead(f.reader, f.file, performance.now() + 2000));
    await entered.promise;
    expect(f.reader.size()).toEqual({ active: PI_READERS, waiting: 32 });
    f.reader.close();
    expect(f.reader.size().waiting).toBe(0);
    release.resolve();
    expect((await Promise.all(jobs)).every((e) => e instanceof PiMetadataBusy)).toBe(true);
    await f.reader.idle();
    for (const fd of descriptors) expect(() => fstatSync(fd)).toThrow();
    expect(f.reader.size().active).toBe(0);
  });

  it("keeps independent deadlines for concurrent reads of the same file and closes only after outstanding I/O", async () => {
    const clock = fakeClock();
    const { f, entered, release, descriptors } = blockingFixture(2);
    writeFileSync(f.file, header() + prompt("independent"));
    const long = f.reader.read(() => openSync(f.file, "r"), clock.now + 2000);
    const short = f.reader.read(() => openSync(f.file, "r"), clock.now + 50);
    const [longOut, shortOut] = [long.catch((e: unknown) => e), short.catch((e: unknown) => e)];
    await entered.promise;
    expect(short).not.toBe(long);
    clock.advance(51);
    expect(await shortOut).toBeInstanceOf(PiMetadataBusy);
    for (const fd of descriptors) expect(fstatSync(fd).isFile()).toBe(true);
    expect(f.reader.size().active).toBe(2);
    release.resolve();
    expect(await longOut).toMatchObject({ firstMessage: "independent" });
    await f.reader.idle();
    for (const fd of descriptors) expect(() => fstatSync(fd)).toThrow();
    expect(f.reader.size().active).toBe(0);
  });

  it("expires a queued request without opening it and admits surviving waiters in FIFO order", async () => {
    const clock = fakeClock();
    const { f, entered, release, descriptors } = blockingFixture(PI_READERS);
    writeFileSync(f.file, header());
    const active = Array.from({ length: PI_READERS }, () => openRead(f.reader, f.file, clock.now + 2000));
    let expiredOpens = 0;
    await entered.promise;
    const expired = f.reader.read(() => { expiredOpens++; return openSync(f.file, "r"); }, clock.now + 50).catch((e: unknown) => e);
    expect(f.reader.size()).toEqual({ active: PI_READERS, waiting: 1 });
    clock.advance(51);
    expect(await expired).toBeInstanceOf(PiMetadataBusy);
    expect(expiredOpens).toBe(0);
    expect(f.reader.size()).toEqual({ active: PI_READERS, waiting: 0 });
    const order: number[] = [];
    const surviving = [1, 2].map((n) => f.reader.read(() => { order.push(n); return openSync(f.file, "r"); }, clock.now + 2000).catch((e: unknown) => e));
    expect(order).toEqual([]);
    release.resolve();
    expect(await Promise.all([...active, ...surviving])).toMatchObject(Array.from({ length: PI_READERS + 2 }, () => ({ header: { id: "fixture" } })));
    expect(order).toEqual([1, 2]);
    expect(expiredOpens).toBe(0);
    expectIdle(f.reader);
    await f.reader.idle();
    for (const fd of descriptors) expect(() => fstatSync(fd)).toThrow();
  });

  it("shares one label deadline across files while completing every bounded header", async () => {
    const clock = fakeClock();
    const { f, positions } = slowFixture(clock, 0.75);
    writeAt(f.file, header("newer") + name("first row"), 2);
    f.write("other.jsonl", header("older") + name("second row"), 1);
    const deadlines: number[] = [];
    spyRead(f.reader, (orig, ...args) => { deadlines.push(args[1]); return orig(...args); });
    const expected = [{ id: "newer", title: "first row" }, { id: "older", title: "second row" }];
    expect(await f.list()).toMatchObject(expected);
    expect(positions).toHaveLength(2);
    expect(deadlines).toEqual([PI_HEADER_DEADLINE_MS, PI_HEADER_DEADLINE_MS]);
    expectIdle(f.reader);
    expect(await f.list()).toMatchObject(expected);
    expect(positions).toHaveLength(2);
  });

  it.each(["shutdown", "deadline"] as const)("closes an opener returning after %s without starting scan I/O", async (reason) => {
    const clock = fakeClock(), entered = Promise.withResolvers<number>(), release = ioGate(), f = fixture();
    writeFileSync(f.file, header());
    const stats = spyOn(fs, "fstat");
    const outcome = f.reader.read(async () => { const fd = openSync(f.file, "r"); entered.resolve(fd); await release.promise; return fd; }, clock.now + 2000).catch((e: unknown) => e);
    const fd = await entered.promise;
    if (reason === "shutdown") f.reader.close(); else clock.advance(2000);
    expect(await outcome).toBeInstanceOf(PiMetadataBusy);
    expect(fstatSync(fd).isFile()).toBe(true);
    release.resolve();
    await f.reader.idle();
    expect(stats).not.toHaveBeenCalled();
    expect(f.io.bytes).toBe(0);
    expect(() => fstatSync(fd)).toThrow();
    expect(f.reader.size().active).toBe(0);
  });

  it.each([["open", "shutdown"], ["open", "deadline"], ["identity stat", "shutdown"], ["identity stat", "deadline"]] as const)(
    "handles the production header opener after %s across %s",
    async (phase, reason) => {
      const clock = fakeClock(performance.now()), entered = Promise.withResolvers<void>(), release = ioGate(), f = fixture();
      writeFileSync(f.file, header());
      const checked = realpathSync(f.file), [actualOpen, actualStat] = [fs.open, fs.fstat];
      let fd = -1, stats = 0;
      spyOn(fs, "open").mockImplementation(((...args: unknown[]) => {
        if (args[0] !== checked) return Reflect.apply(actualOpen, fs, args);
        const cb = args.at(-1) as (err: NodeJS.ErrnoException | null, fd: number) => void;
        return Reflect.apply(actualOpen, fs, [...args.slice(0, -1), (err: NodeJS.ErrnoException | null, val: number) => {
          if (err) { cb(err, val); return; }
          fd = val;
          if (phase === "open") { entered.resolve(); void release.promise.then(() => cb(null, val)); } else cb(null, val);
        }]);
      }) as typeof fs.open);
      spyOn(fs, "fstat").mockImplementation(((...args: unknown[]) => {
        if (args[0] !== fd) return Reflect.apply(actualStat, fs, args);
        stats++;
        if (phase !== "identity stat" || stats !== 1) return Reflect.apply(actualStat, fs, args);
        const cb = args.at(-1) as (err: NodeJS.ErrnoException | null, st: fs.BigIntStats) => void;
        return Reflect.apply(actualStat, fs, [...args.slice(0, -1), (err: NodeJS.ErrnoException | null, st: fs.BigIntStats) => {
          entered.resolve(); void release.promise.then(() => cb(err, st));
        }]);
      }) as typeof fs.fstat);
      const outcome = f.list().catch((e: unknown) => e);
      await entered.promise;
      expect(fstatSync(fd).isFile()).toBe(true);
      if (reason === "shutdown") { f.reader.close(); expect(await outcome).toBeInstanceOf(PiMetadataBusy); }
      else clock.add(PI_READ_DEADLINE_MS + 1);
      expect(f.reader.size().active).toBe(1);
      release.resolve();
      if (reason === "shutdown") expect(await outcome).toBeInstanceOf(PiMetadataBusy);
      else expect(await outcome).toMatchObject([{ id: "fixture", title: null, firstMessage: null }]);
      await f.reader.idle();
      expect(stats).toBe(reason === "deadline" ? 5 : phase === "open" ? 0 : 1);
      expect(f.io.bytes).toBe(reason === "deadline" ? Buffer.byteLength(header()) : 0);
      expect(() => fstatSync(fd)).toThrow();
      expectIdle(f.reader);
    },
  );

  it("reports a production open error arriving after the deadline as busy, not an empty listing", async () => {
    const clock = fakeClock(performance.now()), entered = Promise.withResolvers<void>(), release = ioGate(), f = fixture();
    writeFileSync(f.file, header());
    const checked = realpathSync(f.file), actualOpen = fs.open;
    spyOn(fs, "open").mockImplementation(((...args: unknown[]) => {
      if (args[0] !== checked) return Reflect.apply(actualOpen, fs, args);
      const cb = args.at(-1) as (err: NodeJS.ErrnoException, fd: number) => void;
      entered.resolve();
      void release.promise.then(() => cb(Object.assign(new Error("synthetic open failure"), { code: "EACCES" }), -1));
    }) as typeof fs.open);
    const stats = spyOn(fs, "fstat");
    const outcome = f.list().catch((e: unknown) => e);
    await entered.promise;
    clock.add(PI_READ_DEADLINE_MS + 1);
    release.resolve();
    expect(await outcome).toBeInstanceOf(PiMetadataBusy);
    await f.reader.idle();
    expect(stats).not.toHaveBeenCalled();
    expect(f.io.bytes).toBe(0);
    expectIdle(f.reader);
  });

  it.skipIf(process.platform === "win32" || Bun.which("mkfifo") === null)("does not block on or read a FIFO swapped in after the regular-file check", async () => {
    const f = fixture();
    writeFileSync(f.file, header());
    const checked = realpathSync(f.file);
    let swapped = false;
    const rows = await listSessions("pi", process.cwd(), {
      ...f.stores,
      stat: (p, bigint) => {
        const st = bigint ? statSync(p, { bigint: true }) : statSync(p);
        if (p === checked && !swapped) { swapped = true; rmSync(p); expect(Bun.spawnSync(["mkfifo", p]).exitCode).toBe(0); }
        return st;
      },
    });
    expect(swapped).toBe(true);
    expect(rows).toEqual([]);
    expect(f.io.bytes).toBe(0);
  });

  it("recovers from failed/mutated scans, validates eligibility/Windows prefixes, and refuses expired opens", async () => {
    let failing = true;
    const f1 = fixture({ read: async (fd, buf, len, pos) => { if (failing) throw new Error("fixture read error"); return readChunk(fd, buf, len, pos); } });
    writeFileSync(f1.file, header() + prompt("recovered"));
    await expect(f1.list()).rejects.toBeInstanceOf(PiMetadataBusy);
    await f1.reader.idle();
    expectIdle(f1.reader);
    failing = false;
    expect((await f1.list())[0]?.firstMessage).toBe("recovered");

    const f2 = fixture();
    writeFileSync(f2.file, header() + prompt("valid"));
    expect(await f2.list()).toHaveLength(1);
    for (const body of [header("foreign", "/another-folder"), header("future").replace('"version":3', '"version":999'), header("  ")]) {
      writeFileSync(f2.file, body + prompt("ineligible"));
      expect(await f2.list()).toEqual([]);
    }

    const cwd = "C:\\work\\project", folder = join(f2.stores.env.PI_CODING_AGENT_SESSION_DIR, piSessionFolder(cwd, "win32"));
    mkdirSync(folder, { recursive: true });
    const winFile = join(folder, "windows.jsonl");
    const winList = () => listSessions("pi", cwd, { ...f2.stores, platform: "win32", realpath: (p) => p });
    const padded = cwd + "\\".repeat(16384 - cwd.length);
    writeFileSync(winFile, header("windows", padded));
    expect((await winList())[0]?.id).toBe("windows");
    for (const recorded of [padded + "other", padded + "\\"]) {
      const body = header("windows", recorded);
      expect(Buffer.byteLength(body)).toBeLessThan(64 * 1024);
      writeFileSync(winFile, body);
      expect(await winList()).toEqual([]);
    }

    let mutate = true;
    const f3 = fixture({
      read: async (fd, buf, len, pos) => {
        if (mutate) { mutate = false; appendFileSync(f3.file, name("arrived during scan")); }
        return readChunk(fd, buf, len, pos);
      },
    });
    writeFileSync(f3.file, header());
    await expect(f3.list()).rejects.toBeInstanceOf(PiMetadataBusy);
    expect((await f3.list())[0]?.title).toBe("arrived during scan");
    let opened = false;
    await expect(f3.reader.read(() => { opened = true; return openSync(f3.file, "r"); }, 0)).rejects.toBeInstanceOf(PiMetadataBusy);
    expect(opened).toBe(false);
  });

  it("keeps a server responsive during a fresh 20 MiB listing and reuses its label next time", async () => {
    fakeClock();
    const scanning = Promise.withResolvers<void>(), release = ioGate();
    let bytes = 0;
    const f = fixture({
      read: async (fd, buf, len, pos) => {
        if (pos === 0) { scanning.resolve(); await release.promise; }
        const count = await readChunk(fd, buf, len, pos); bytes += count; return count;
      },
    });
    writeFileSync(f.file, header());
    const block = filler(1024 * 1024);
    for (let n = 0; n < 20; n++) appendFileSync(f.file, block);
    appendFileSync(f.file, prompt("after twenty MiB") + name("large fixture"));
    const snapshot = async () => ({ workspaces: [{ workspace_id: "w" }], tabs: [{ workspace_id: "w", tab_id: "t", number: 1 }], panes: [{ tab_id: "t", cwd: process.cwd() }] }) as unknown as SessionSnapshot;
    const server = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      fetch: (req) => {
        const url = new URL(req.url);
        return url.pathname === "/ping" ? new Response("pong") : handleSessionHistoryRequest(req, url, { readOnly: false, stores: f.stores, snapshot });
      },
    });
    const origin = `http://127.0.0.1:${server.port}`, url = `${origin}/api/sessions/history?workspace_id=w&agent=pi`, listing = fetch(url);
    try {
      await scanning.promise;
      expect(f.reader.size().active).toBeGreaterThan(0);
      expect(await (await fetch(`${origin}/ping`)).text()).toBe("pong");
      expect(bytes).toBe(0);
      release.resolve();
      const first = await listing;
      expect(first.status).toBe(200);
      expect(first.headers.get("cache-control")).toBe("no-store");
      const rows = ((await first.json()) as SessionHistoryResponse).sessions;
      expect(rows[0]).toMatchObject({ title: "large fixture", firstMessage: "after twenty MiB" });
      const size = statSync(f.file).size;
      expect(bytes).toBe(size);
      const second = await fetch(url);
      expect(second.status).toBe(200);
      expect(((await second.json()) as SessionHistoryResponse).sessions).toEqual(rows);
      expect(bytes).toBe(size);
    } finally { server.stop(true); await listing.catch(() => {}); }
  }, 30_000);
});
