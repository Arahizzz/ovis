import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { capturePiDeliveryAnchor, capturePiDeliveryAnchorAttempt, capturePiDeliveryAnchorRetrying, matchPiDeliveries, PiReceiptCapacity, piRecordText, type PiDeliveryAnchor, type PiDeliveryCandidate } from "./pi-delivery.ts";
import { tempTracker } from "../shared/fs-test-helpers.ts";

const dirs = tempTracker("ovis-pi-delivery-");
const dir = () => dirs.make();
afterEach(() => dirs.cleanup());

const entry = (id: string, parentId: string | null, role: string, text: string, stamp = Date.now()) =>
  `${JSON.stringify({ type: "message", id, parentId, timestamp: "2026-10-24T00:00:00.000Z", message: { role, content: [{ type: "text", text }], timestamp: stamp } })}\n`;
const header = (id = crypto.randomUUID()) =>
  `${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-10-24T00:00:00.000Z", cwd: "/tmp" })}\n`;
const candidate = (id: string, text: string, anchor: PiDeliveryAnchor): PiDeliveryCandidate => ({ id, text, anchor });
const template = (id: string, text: string, anchor: PiDeliveryAnchor): PiDeliveryCandidate => ({ id, text, template: true, anchor });
const SKILL_COMMIT = `<skill name="commit" location="/s/SKILL.md">\nReferences are relative to /s.\n\nCommit.\n</skill>\n\nand push`;
const okMatch = (consumed: string[], extra: Record<string, unknown> = {}) => ({ consumed, changed: [], retry: false, ...extra });

function seeded(name = "session.jsonl", baseId = "base") {
  const root = dir();
  const path = join(root, name);
  writeFileSync(path, header() + entry(baseId, null, "assistant", "working"));
  const anchor = capturePiDeliveryAnchor(path)!;
  const append = (text: string) => appendFileSync(path, text);
  const match = (receipts: PiDeliveryCandidate[], consumed?: Set<string>) => matchPiDeliveries(path, receipts, consumed);
  return { root, path, anchor, append, match };
}

describe("Pi receipt capacity", () => {
  it("reserves synchronously across panes for one owner", () => {
    const owner = {}, capacity = new PiReceiptCapacity<object>(1);
    const firstPane = capacity.reserve(owner);
    expect(firstPane).not.toBeNull();
    expect(capacity.reserve(owner)).toBeNull();
    capacity.release(firstPane);
  });

  it("releases a failed send's reservation", () => {
    const owner = {}, capacity = new PiReceiptCapacity<object>(1);
    capacity.release(capacity.reserve(owner));
    expect(capacity.reserve(owner)).not.toBeNull();
  });

  it("guards record-time retention even without a reservation", () => {
    const owner = {}, capacity = new PiReceiptCapacity<object>(1);
    expect(capacity.retain(owner)).toBe(true);
    expect(capacity.retain(owner)).toBe(false);
    capacity.remove(owner);
    expect(capacity.retain(owner, capacity.reserve(owner))).toBe(true);
  });
});

describe("Pi delivery transcript matching", () => {
  it.each(["append bytes", "complete record", "partial record", "retention", "entry count"])("settles permanent %s budget exhaustion without retry or partial consumption", (budget) => {
    const s = seeded("budget.jsonl");
    const receipts = [candidate("one", "ours", s.anchor), candidate("two", "next", s.anchor)];
    const consumed = new Set<string>();
    if (budget === "retention") {
      s.append(entry("large", "base", "user", "x".repeat(9 * 1024 * 1024)));
      expect(s.match(receipts, new Set()).retry).toBe(false);
      s.append(entry("larger", "large", "user", "x".repeat(9 * 1024 * 1024)));
    } else if (budget === "entry count") {
      for (let i = 0; i < 100_001; i++) s.append(entry(`e${i}`, i ? `e${i - 1}` : "base", "assistant", ""));
    } else {
      s.append(entry("ours", "base", "user", "ours"));
      s.append(budget === "append bytes" ? "x".repeat(32 * 1024 * 1024)
        : budget === "complete record" ? entry("large", "ours", "assistant", "x".repeat(16 * 1024 * 1024))
        : "x".repeat(16 * 1024 * 1024 + 1));
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(s.match(receipts, consumed)).toEqual(okMatch([], { unavailable: ["one", "two"] }));
      expect(consumed.size).toBe(0);
    }
  });

  it.each<{
    name: string;
    appended: () => string;
    receipts: (anchor: PiDeliveryAnchor) => PiDeliveryCandidate[];
    want: string[];
  }>([
    {
      name: "reads a skill Pi recorded as its whole SKILL.md back as typed, so the receipts behind it confirm too",
      appended: () => {
        const sk = (req: string) => `<skill name="commit" location="/home/me/.agents/skills/committing/SKILL.md">\nReferences are relative to /home/me/.agents/skills/committing.\n\nCommit the changes.\n</skill>${req ? `\n\n${req}` : ""}`;
        return entry("s1", "base", "user", sk("and push")) + entry("a1", "s1", "assistant", "done")
          + entry("s2", "a1", "user", sk("")) + entry("a2", "s2", "assistant", "done") + entry("u3", "a2", "user", "plain");
      },
      receipts: (a) => [candidate("one", "/skill:commit and push", a), candidate("two", "/skill:commit", a), candidate("three", "plain", a)],
      want: ["one", "two", "three"],
    },
    {
      name: "matches a skill sent with extra white space as Pi trims its request",
      appended: () => entry("s1", "base", "user", SKILL_COMMIT) + entry("s2", "s1", "user", SKILL_COMMIT),
      receipts: (a) => [candidate("one", piRecordText("/skill:commit  and push "), a), candidate("two", piRecordText("/skill:commit\tand push"), a)],
      want: ["one", "two"],
    },
    {
      name: "matches a /skill: text Pi sends as typed, where it knows no such skill or the name runs past a line",
      appended: () => entry("u1", "base", "user", "/skill:nope  x") + entry("u2", "u1", "user", "/skill:commit\nand  push"),
      receipts: (a) => [candidate("one", piRecordText("/skill:nope  x"), a), candidate("two", piRecordText("/skill:commit\nand  push"), a)],
      want: ["one", "two"],
    },
    {
      name: "matches a send with CRLF or CR line ends as Pi's paste handler records it, with LF",
      appended: () => entry("u1", "base", "user", "line one\nline two\nline three") + entry("u2", "u1", "user", "after"),
      receipts: (a) => [candidate("one", piRecordText("line one\r\nline two\rline\u0007 three\r\n"), a), candidate("two", "after", a)],
      want: ["one", "two"],
    },
    {
      name: "settles a /name send Pi ran as a template or command, so the receipts behind it confirm too",
      appended: () => entry("e1", "base", "user", "Review this code: the parser") + entry("a1", "e1", "assistant", "done")
        + entry("e2", "a1", "user", "Review this code: the lexer") + entry("a2", "e2", "assistant", "done")
        + entry("u3", "a2", "user", "after") + entry("u4", "u3", "user", "/plain"),
      receipts: (a) => [template("one", "/review the parser", a), template("two", "/review the lexer", a), candidate("three", "/deploy", a), candidate("four", "after", a), candidate("five", "/plain", a)],
      want: ["one", "two", "three", "four", "five"],
    },
    {
      name: "leaves a skill's record to its own receipt behind a command Pi recorded as nothing",
      appended: () => entry("s1", "base", "user", SKILL_COMMIT),
      receipts: (a) => [candidate("one", "/deploy", a), candidate("two", "/skill:commit and push", a)],
      want: ["one", "two"],
    },
    {
      name: "leaves every copy of a record to the later receipts that claim them all",
      appended: () => entry("s1", "base", "user", SKILL_COMMIT) + entry("s2", "s1", "user", SKILL_COMMIT),
      receipts: (a) => [candidate("one", "/deploy", a), candidate("two", "/skill:commit and push", a), candidate("three", "/skill:commit and push", a)],
      want: ["one", "two", "three"],
    },
    {
      name: "keeps a /name receipt waiting until Pi records something after it",
      appended: () => "",
      receipts: (a) => [candidate("one", "/review", a), candidate("two", "after", a)],
      want: [],
    },
    {
      name: "never lets a literal record confirm a different /skill: send",
      appended: () => entry("u1", "base", "user", "/skill:missing hello"),
      receipts: (a) => [candidate("one", piRecordText("/skill:missing  hello"), a)],
      want: [],
    },
    {
      name: "confirms a message that only looks like a skill's record by its own text",
      appended: () => entry("u1", "base", "user", `<skill name="x" location="/x.md">\nwhat does this block do?\n</skill>`) + entry("u2", "u1", "user", "next"),
      receipts: (a) => [candidate("one", piRecordText(`<skill name="x" location="/x.md">\nwhat does this block do?\n</skill>`), a), candidate("two", "next", a)],
      want: ["one", "two"],
    },
  ])("$name", ({ appended, receipts, want }) => {
    const s = seeded();
    const text = appended();
    if (text) s.append(text);
    expect(s.match(receipts(s.anchor)).consumed).toEqual(want);
  });

  it("gives a template's expansion to it where a later message of the same text has its own record", () => {
    const s = seeded("template-same-text.jsonl");
    s.append(entry("e1", "base", "user", "hello") + entry("u2", "e1", "user", "hello") + entry("u3", "u2", "user", "hello"));
    const consumed = new Set<string>();
    expect(s.match([template("one", "/review", s.anchor), candidate("two", "hello", s.anchor)], consumed).consumed).toEqual(["one", "two"]);
    expect(consumed.size).toBe(2);
  });

  it("settles a /name Pi recorded as typed but stamped before the capture as ambiguous", () => {
    const s = seeded("template-earlier.jsonl");
    s.append(entry("u1", "base", "user", "/plain", s.anchor.at - 60_000));
    expect(s.match([candidate("one", "/plain", s.anchor)])).toMatchObject({ consumed: [], ambiguous: ["one"] });
  });

  it("settles a template the pane's catalog did not list once a later send's record follows its expansion", () => {
    const s = seeded("template-unlisted.jsonl");
    s.append(entry("e1", "base", "user", "Review this code: the parser"));
    const receipts = [candidate("one", "/review the parser", s.anchor), candidate("two", "after", s.anchor)];
    expect(s.match(receipts).consumed).toEqual([]);
    s.append(entry("a1", "e1", "assistant", "done") + entry("u2", "a1", "user", "after"));
    expect(s.match(receipts).consumed).toEqual(["one", "two"]);
  });

  it("skips a record no Ovis send claims for a /name message, which may still be recorded as typed", () => {
    const s = seeded("slash-message.jsonl");
    s.append(entry("t1", "base", "user", "from the terminal"));
    const receipts = [candidate("one", "/home/me/file explain this", s.anchor)];
    expect(s.match(receipts).consumed).toEqual([]);
    s.append(entry("u2", "t1", "user", "/home/me/file explain this"));
    expect(s.match(receipts).consumed).toEqual(["one"]);
  });

  it.each([
    ["without Pi's references line", `<skill name="commit" location="/s/commit/SKILL.md">\nCommit.\n</skill>\n\nhello`],
    ["naming another directory than its file's", `<skill name="commit" location="/s/commit/SKILL.md">\nReferences are relative to /elsewhere.\n\nCommit.\n</skill>\n\nhello`],
    ["of another skill", `<skill name="review" location="/s/review/SKILL.md">\nReferences are relative to /s/review.\n\nReview.\n</skill>\n\nhello`],
  ])("does not take a message shaped like a skill block %s as Pi's expansion", (_, text) => {
    const s = seeded("skill-shaped.jsonl");
    s.append(entry("u1", "base", "user", text));
    expect(s.match([candidate("one", "/skill:commit hello", s.anchor)]).consumed).toEqual([]);
  });

  it.each([
    ["no request", "", "/skill:commit hello\n</skill>"],
    ["a request", "\n\nmore", "/skill:commit hello\n</skill>\n\nmore"],
  ])("does not confirm another request from a skill whose body closes its tag early, with %s", (_, request, other) => {
    const s = seeded("skill-body-tag.jsonl");
    s.append(entry("s1", "base", "user", `<skill name="commit" location="/s/commit/SKILL.md">\nReferences are relative to /s/commit.\n\nExample:\n</skill>\n\nhello\n</skill>${request}`));
    expect(s.match([candidate("one", other, s.anchor)]).consumed).toEqual([]);
    expect(s.match([candidate("two", `/skill:commit${request ? " more" : ""}`, s.anchor)]).consumed).toEqual([]);
  });

  it.each([
    ["a Unix root", "/SKILL.md", "/"],
    ["a Windows drive root", "C:\\SKILL.md", "C:\\"],
    ["a nested Windows directory", "C:\\skills\\commit\\SKILL.md", "C:\\skills\\commit"],
    ["a nested Unix directory", "/home/me/skills/commit/SKILL.md", "/home/me/skills/commit"],
  ])("reads back a skill whose file is in %s", (_, location, baseDir) => {
    const s = seeded("skill-root.jsonl");
    s.append(entry("s1", "base", "user", `<skill name="commit" location="${location}">\nReferences are relative to ${baseDir}.\n\nCommit.\n</skill>\n\nhello`));
    expect(s.match([candidate("one", "/skill:commit hello", s.anchor)]).consumed).toEqual(["one"]);
  });

  it("confirms one of two identical skill sends against one expanded record", () => {
    const s = seeded("skill-twice.jsonl");
    s.append(entry("s1", "base", "user", `<skill name="commit" location="/s/commit/SKILL.md">\nReferences are relative to /s/commit.\n\nCommit.\n</skill>\n\nhello`));
    const consumed = new Set<string>();
    const receipts = [candidate("one", "/skill:commit hello", s.anchor), candidate("two", "/skill:commit hello", s.anchor)];
    expect(s.match(receipts, consumed).consumed).toEqual(["one"]);
    expect(s.match(receipts.slice(1), consumed).consumed).toEqual([]);
  });

  it("retries a transient read failure and later confirms the same receipt", () => {
    const s = seeded("transient.jsonl");
    s.append(entry("ours", "base", "user", "ours"));
    const receipts = [candidate("one", "ours", s.anchor)];
    const read = spyOn(fs, "readSync").mockImplementation(() => { throw new Error("transient read"); });
    try { expect(s.match(receipts)).toEqual({ consumed: [], changed: [], retry: true }); }
    finally { read.mockRestore(); }
    expect(s.match(receipts).consumed).toEqual(["one"]);
  });

  it("reads bounded tails on a 200 MiB history and parses only appended records", () => {
    const path = join(dir(), "large.jsonl");
    writeFileSync(path, header());
    fs.truncateSync(path, 200 * 1024 * 1024);
    appendFileSync(path, `\n${entry("baseline", "old-24", "assistant", "done")}`);
    const original = fs.readSync;
    let read = 0;
    const spy = spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
      const got = original(...args); read += got; return got;
    }) as typeof fs.readSync);
    try {
      const anchor = capturePiDeliveryAnchor(path)!;
      expect(anchor.leaf).toBe("baseline");
      expect(read).toBeLessThan(768 * 1024);
      read = 0;
      appendFileSync(path, entry("ours", "baseline", "user", "same"));
      const consumed = new Set<string>();
      expect(matchPiDeliveries(path, [candidate("one", "same", anchor)], consumed).consumed).toEqual(["one"]);
      expect(read).toBeLessThan(768 * 1024);
      read = 0;
      expect(matchPiDeliveries(path, [candidate("two", "same", anchor)], consumed).consumed).toEqual([]);
      expect(read).toBeLessThan(768 * 1024);
    } finally { spy.mockRestore(); }
  });

  it("accepts append growth during a bounded snapshot without starving confirmation", () => {
    const s = seeded("growing.jsonl");
    s.append(entry("ours", "base", "user", "follow up"));
    const original = fs.readSync;
    let grew = false;
    const spy = spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
      const got = original(...args);
      if (!grew) { grew = true; s.append(entry("work", "ours", "assistant", "still working")); }
      return got;
    }) as typeof fs.readSync);
    try {
      expect(s.match([candidate("one", "follow up", s.anchor)])).toEqual(okMatch(["one"]));
      expect(grew).toBe(true);
    } finally { spy.mockRestore(); }
  });

  it("does not commit receipts or cache progress through concurrent truncation", () => {
    const s = seeded("truncated.jsonl");
    s.append(entry("ours", "base", "user", "same"));
    const original = fs.readSync, consumed = new Set<string>();
    let truncated = false;
    const spy = spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
      const got = original(...args);
      if (!truncated) { truncated = true; fs.truncateSync(s.path, s.anchor.size); }
      return got;
    }) as typeof fs.readSync);
    try {
      expect(s.match([candidate("one", "same", s.anchor)], consumed)).toEqual({ consumed: [], changed: [], retry: true });
      expect(consumed.size).toBe(0);
    } finally { spy.mockRestore(); }
    s.append(entry("ours", "base", "user", "same"));
    expect(s.match([candidate("one", "same", s.anchor)], consumed).consumed).toEqual(["one"]);
  });

  it("rejects an inode replacement even with the same session, leaf and boundary tail", () => {
    const root = dir(), path = join(root, "session.jsonl"), replacement = join(root, "replacement.jsonl");
    const before = header() + entry("base", null, "assistant", "working");
    writeFileSync(path, before);
    const anchor = capturePiDeliveryAnchor(path)!;
    writeFileSync(replacement, before + entry("ours", "base", "user", "same"));
    fs.renameSync(replacement, path);
    expect(matchPiDeliveries(path, [candidate("one", "same", anchor)])).toEqual({ consumed: [], changed: ["one"], retry: false });
  });

  it("does not accept a partial line as an anchor or matching turn", () => {
    const s = seeded("partial.jsonl");
    const line = entry("ours", "base", "user", "same");
    s.append(line.slice(0, -1));
    expect(capturePiDeliveryAnchor(s.path)).toBeNull();
    expect(s.match([candidate("one", "same", s.anchor)]).consumed).toEqual([]);
    s.append("\n");
    expect(s.match([candidate("one", "same", s.anchor)]).consumed).toEqual(["one"]);
  });

  it("confirms the first append after an already-written header-only session", () => {
    const path = join(dir(), "header-only.jsonl");
    writeFileSync(path, header());
    const anchor = capturePiDeliveryAnchor(path)!;
    expect(anchor.leaf).toBeNull();
    appendFileSync(path, entry("ours", null, "user", "first"));
    expect(matchPiDeliveries(path, [candidate("one", "first", anchor)]).consumed).toEqual(["one"]);
  });

  it("retries a capture invalidated by a concurrent append, then uses the stable anchor", async () => {
    const anchor: PiDeliveryAnchor = { path: "session.jsonl", file: "1:2", session: "s1", leaf: "a0", size: 12, prefix: "abc", at: 1 };
    let captures = 0, waits = 0;
    const result = await capturePiDeliveryAnchorRetrying(anchor.path, false, undefined,
      () => ++captures < 3 ? { anchor: null, retry: true } : { anchor, retry: false }, async () => { waits++; });
    expect(result).toEqual(anchor);
    expect({ captures, waits }).toEqual({ captures: 3, waits: 2 });
  });

  it.each(["empty file", "partial header", "partial entry"])("retries capture with %s already present until the writer completes it", async (kind) => {
    const path = join(dir(), "in-flight.jsonl");
    const start = header(), complete = start + entry("base", null, "assistant", "working");
    const prefix = kind === "empty file" ? "" : kind === "partial header" ? start.slice(0, -1) : complete.slice(0, -1);
    writeFileSync(path, prefix);
    expect(capturePiDeliveryAnchorAttempt(path)).toEqual({ anchor: null, retry: true });
    let waits = 0;
    const anchor = await capturePiDeliveryAnchorRetrying(path, false, undefined, capturePiDeliveryAnchorAttempt,
      async () => { waits++; appendFileSync(path, complete.slice(prefix.length)); });
    expect(waits).toBe(1);
    expect(anchor?.leaf).toBe("base");
    appendFileSync(path, entry("ours", "base", "user", "after the write"));
    expect(matchPiDeliveries(path, [candidate("one", "after the write", anchor!)])).toEqual(okMatch(["one"]));
  });

  it("bounds retries for a partial record that never completes", async () => {
    const path = join(dir(), "stalled.jsonl");
    writeFileSync(path, header() + entry("base", null, "assistant", "working").slice(0, -1));
    let captures = 0, waits = 0;
    expect(await capturePiDeliveryAnchorRetrying(path, false, undefined, (...args) => { captures++; return capturePiDeliveryAnchorAttempt(...args); }, async () => { waits++; })).toBeNull();
    expect({ captures, waits }).toEqual({ captures: 3, waits: 2 });
  });

  it("does not retry a complete malformed record or a mismatching session", () => {
    const path = join(dir(), "invalid.jsonl"), session = crypto.randomUUID();
    writeFileSync(path, `${header(session)}not JSON\n`);
    expect(capturePiDeliveryAnchorAttempt(path)).toEqual({ anchor: null, retry: false });
    writeFileSync(path, header(session) + entry("base", null, "assistant", "working"));
    expect(capturePiDeliveryAnchorAttempt(path, false, "other-session")).toEqual({ anchor: null, retry: false });
  });

  it("does not retry a genuinely unreadable transcript capture", async () => {
    let captures = 0, waits = 0;
    expect(await capturePiDeliveryAnchorRetrying("missing.jsonl", false, undefined, () => { captures++; return { anchor: null, retry: false }; }, async () => { waits++; })).toBeNull();
    expect({ captures, waits }).toEqual({ captures: 1, waits: 0 });
  });

  it("waits through assistant work and consumes only the durable matching user append", () => {
    const path = join(dir(), "session.jsonl");
    writeFileSync(path, header() + entry("u0", null, "user", "before") + entry("a0", "u0", "assistant", "working"));
    const anchor = capturePiDeliveryAnchor(path);
    expect(anchor?.leaf).toBe("a0");
    expect(matchPiDeliveries(path, [candidate("r1", "later", anchor!)])).toEqual(okMatch([]));
    appendFileSync(path, entry("u1", "a0", "user", "later"));
    expect(matchPiDeliveries(path, [candidate("r1", "later", anchor!)])).toEqual(okMatch(["r1"]));
  });

  it("matches duplicate Ovis text by FIFO occurrence and consumes one receipt per entry", () => {
    const s = seeded("session.jsonl", "a0");
    const receipts = [candidate("r1", "same", s.anchor), candidate("r2", "same", s.anchor)];
    s.append(entry("u1", "a0", "user", "same"));
    expect(s.match(receipts)).toEqual(okMatch(["r1"]));
    s.append(entry("u2", "u1", "user", "same"));
    expect(s.match(receipts)).toEqual(okMatch(["r1", "r2"]));
  });

  it.each<{ name: string; appended: () => string; receipts: (a: PiDeliveryAnchor) => PiDeliveryCandidate[]; want: ReturnType<typeof okMatch> }>([
    {
      name: "ignores unrelated external user entries without advancing an Ovis receipt",
      appended: () => entry("external", "a0", "user", "from the terminal") + entry("ours", "external", "user", "from Ovis"),
      receipts: (a) => [candidate("r1", "from Ovis", a)],
      want: okMatch(["r1"]),
    },
    {
      name: "confirms a send Pi recorded joined with text typed into its box before Enter, so the receipts behind it confirm too",
      appended: () => entry("u1", "a0", "user", "I have access now... <hc>t236 build exited (exit 0). Read: hc read t236</hc>") + entry("a1", "u1", "assistant", "ok") + entry("u2", "a1", "user", "next"),
      receipts: (a) => [candidate("r1", "I have access now...", a), candidate("r2", "next", a)],
      want: okMatch(["r1", "r2"]),
    },
    {
      name: "lets a changed send take a copy of a later send's text when Pi recorded more copies than later sends need",
      appended: () => entry("u1", "a0", "user", "hello") + entry("u2", "u1", "user", "hello"),
      receipts: (a) => [candidate("r1", "hello\\", a), candidate("r2", "hello", a)],
      want: okMatch(["r1", "r2"]),
    },
    {
      name: "leaves a later send's only record to it",
      appended: () => entry("u1", "a0", "user", "hello"),
      receipts: (a) => [candidate("r1", "first", a), candidate("r2", "hello", a)],
      want: okMatch([]),
    },
  ])("$name", ({ appended, receipts, want }) => {
    const s = seeded("session.jsonl", "a0");
    s.append(appended());
    expect(s.match(receipts(s.anchor))).toEqual(want);
  });

  it("does not let a same-text record Pi stamped before the capture confirm the receipt", () => {
    const s = seeded("stamped.jsonl", "a0");
    s.append(entry("external", "a0", "user", "same", Date.now() - 1000));
    expect(s.match([candidate("r1", "same", s.anchor)])).toEqual(okMatch([], { ambiguous: ["r1"] }));
  });

  it("prefers the record stamped after the capture when an earlier one has the same text", () => {
    const s = seeded("both.jsonl", "a0");
    const consumed = new Set<string>();
    s.append(entry("external", "a0", "user", "same", Date.now() - 1000) + entry("ours", "external", "user", "same"));
    const receipts = [candidate("r1", "same", s.anchor), candidate("r2", "same", s.anchor)];
    expect(s.match(receipts, consumed)).toEqual(okMatch(["r1"]));
    expect(s.match([receipts[1]!], consumed)).toEqual(okMatch([]));
    s.append(entry("ours-2", "ours", "user", "same"));
    expect(s.match([receipts[1]!], consumed)).toEqual(okMatch(["r2"]));
  });

  it("keeps a later receipt's own record when a clock set back between captures put it before a match", () => {
    const s = seeded("captures.jsonl", "a0");
    s.append(entry("own-1", "a0", "user", "same", s.anchor.at - 60_000));
    const second = { ...capturePiDeliveryAnchor(s.path)!, at: s.anchor.at - 59_000 };
    s.append(entry("own-2", "own-1", "user", "same", s.anchor.at - 58_000) + entry("external", "own-2", "user", "same", s.anchor.at + 1000));
    const receipts = [candidate("r1", "same", s.anchor), candidate("r2", "same", second)];
    const consumed = new Set<string>();
    expect(s.match(receipts, consumed)).toEqual(okMatch(["r1"]));
    expect(s.match([receipts[1]!], consumed)).toEqual(okMatch(["r2"]));
  });

  it("does not keep a skipped record for a later receipt with other text", () => {
    const s = seeded("other-text.jsonl", "a0");
    s.append(entry("own-1", "a0", "user", "same", s.anchor.at - 60_000));
    const second = { ...capturePiDeliveryAnchor(s.path)!, at: s.anchor.at - 59_000 };
    s.append(entry("own-2", "own-1", "user", "other", s.anchor.at - 58_500));
    const third = { ...capturePiDeliveryAnchor(s.path)!, at: s.anchor.at - 57_000 };
    s.append(entry("external-early", "own-2", "user", "same", s.anchor.at - 58_000) + entry("external-late", "external-early", "user", "same", s.anchor.at + 1000));
    const receipts = [candidate("r1", "same", s.anchor), candidate("r2", "other", second), candidate("r3", "same", third)];
    const consumed = new Set<string>();
    expect(s.match(receipts, consumed)).toEqual(okMatch(["r1"]));
    expect(s.match(receipts.slice(1), consumed)).toEqual(okMatch(["r2"]));
    s.append(entry("own-3", "external-late", "user", "same", s.anchor.at - 56_000 + 60_000));
    expect(s.match([receipts[2]!], consumed)).toEqual(okMatch(["r3"]));
  });

  it("settles, rather than strands, Ovis's own record stamped while the wall clock was set back", () => {
    const s = seeded("clock.jsonl", "a0");
    s.append(entry("u1", "a0", "user", "first", s.anchor.at - 60_000));
    const second = capturePiDeliveryAnchor(s.path)!;
    s.append(entry("u2", "u1", "user", "second"));
    expect(s.match([candidate("r1", "first", s.anchor), candidate("r2", "second", second)])).toEqual(okMatch(["r2"], { ambiguous: ["r1"] }));
  });

  it("does not reuse a consumed transcript entry across reconciliation calls", () => {
    const s = seeded("reconcile.jsonl", "a0");
    const consumed = new Set<string>();
    s.append(entry("u1", "a0", "user", "same"));
    expect(s.match([candidate("r1", "same", s.anchor), candidate("r2", "same", s.anchor)], consumed)).toEqual(okMatch(["r1"]));
    expect(s.match([candidate("r2", "same", s.anchor)], consumed)).toEqual(okMatch([]));
    s.append(entry("u2", "u1", "user", "same"));
    expect(s.match([candidate("r2", "same", s.anchor)], consumed)).toEqual(okMatch(["r2"]));
  });

  it("does not cross ordered Ovis receipts when a later text appears first", () => {
    const s = seeded("session.jsonl", "a0");
    s.append(entry("u1", "a0", "user", "second"));
    expect(s.match([candidate("r1", "first", s.anchor), candidate("r2", "second", s.anchor)])).toEqual(okMatch([]));
    s.append(entry("u2", "u1", "user", "first") + entry("u3", "u2", "user", "second"));
    expect(s.match([candidate("r1", "first", s.anchor), candidate("r2", "second", s.anchor)])).toEqual(okMatch(["r1", "r2"]));
  });

  it("takes the next record for a plain send whose text Pi changed, so the receipts behind it never wait on it", () => {
    const s = seeded("session.jsonl", "a0");
    s.append(entry("u1", "a0", "user", "first, changed") + entry("a1", "u1", "assistant", "ok"));
    const consumed = new Set<string>();
    expect(s.match([candidate("r1", "first", s.anchor), candidate("r2", "second", s.anchor)], consumed)).toEqual(okMatch(["r1"]));
    expect(s.match([candidate("r2", "second", s.anchor)], consumed)).toEqual(okMatch([]));
    s.append(entry("u2", "a1", "user", "second"));
    expect(s.match([candidate("r2", "second", s.anchor)], consumed)).toEqual(okMatch(["r2"]));
  });

  it("never gives a send Pi has not recorded a record behind a later send's own", () => {
    const s = seeded("session.jsonl", "a0");
    const consumed = new Set<string>();
    s.append(entry("u2", "a0", "user", "second") + entry("u3", "u2", "user", "third <hc>t1 exited</hc>"));
    const sends = [candidate("r1", "first", s.anchor), candidate("r2", "second", s.anchor), candidate("r3", "third", s.anchor)];
    expect(s.match(sends, consumed)).toEqual(okMatch([]));
    s.append(entry("u4", "u3", "user", "typed in the terminal"));
    expect(s.match(sends, consumed)).toEqual(okMatch([]));
  });

  it("leaves a record to a later send only where that send can take it", () => {
    const s = seeded("session.jsonl", "a0");
    s.append(entry("u1", "a0", "user", "hello") + entry("a1", "u1", "assistant", "ok"));
    const second = capturePiDeliveryAnchor(s.path)!;
    s.append(entry("u2", "a1", "user", "hello <hc>t1 exited</hc>"));
    expect(s.match([candidate("r1", "hi", s.anchor), candidate("r2", "hello", second)])).toEqual(okMatch(["r1", "r2"]));
  });

  it("accepts an unwritten session only when that exact path becomes its first file", () => {
    const path = join(dir(), "session.jsonl"), session = crypto.randomUUID();
    const anchor = capturePiDeliveryAnchor(path, true, session)!;
    expect(anchor).toMatchObject({ leaf: null, file: null, session });
    writeFileSync(path, header(session) + entry("u1", null, "user", "first"));
    expect(matchPiDeliveries(path, [candidate("r1", "first", anchor)])).toEqual(okMatch(["r1"]));
  });

  it("does not consume a pre-anchor identical turn that a later branch switch makes active", () => {
    const path = join(dir(), "branches.jsonl");
    writeFileSync(path, header() + entry("root", null, "assistant", "root") + entry("captured", "root", "assistant", "captured")
      + entry("old-same", "root", "user", "ours") + entry("current", "captured", "assistant", "current"));
    const anchor = capturePiDeliveryAnchor(path)!;
    appendFileSync(path, entry("switch", "old-same", "assistant", "switch"));
    expect(matchPiDeliveries(path, [candidate("r1", "ours", anchor)])).toEqual({ consumed: [], changed: ["r1"], retry: false });
  });

  it("fails closed when the same inode is rewritten before the captured append boundary", () => {
    const path = join(dir(), "rewrite.jsonl"), session = crypto.randomUUID();
    const original = header(session) + entry("a0", null, "assistant", "old");
    writeFileSync(path, original);
    const anchor = capturePiDeliveryAnchor(path)!;
    const rewritten = header(session) + entry("b0", null, "assistant", "new");
    expect(rewritten.length).toBe(original.length);
    writeFileSync(path, rewritten);
    appendFileSync(path, entry("u1", "b0", "user", "ours"));
    expect(matchPiDeliveries(path, [candidate("r1", "ours", anchor)])).toEqual({ consumed: [], changed: ["r1"], retry: false });
  });

  it("fails closed when the file or active branch no longer contains the captured leaf", () => {
    const s = seeded("session.jsonl", "a0");
    writeFileSync(s.path, header() + entry("u1", null, "user", "ours"));
    expect(s.match([candidate("replace", "ours", s.anchor)])).toEqual({ consumed: [], changed: ["replace"], retry: false });

    const branchPath = join(s.root, "branch.jsonl");
    writeFileSync(branchPath, header() + entry("root", null, "assistant", "root") + entry("old", "root", "assistant", "old"));
    const branched = capturePiDeliveryAnchor(branchPath)!;
    appendFileSync(branchPath, entry("new", "root", "user", "ours"));
    expect(matchPiDeliveries(branchPath, [candidate("branch", "ours", branched)])).toEqual({ consumed: [], changed: ["branch"], retry: false });
  });
});
