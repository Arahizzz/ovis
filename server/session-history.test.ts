import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, opendirSync, readdirSync, type BigIntStats, type Dir, type Dirent, type Stats, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import type { SessionHistoryAgent, SessionSnapshot } from "../shared/protocol.ts";
import { HEAD_BYTES, HERMES_CANDIDATES, listSessions, MAX_ENTRIES, MAX_ROWS, MAX_STATS, MAX_WALK, SESSION_HISTORY_AGENTS, TAIL_BYTES } from "./session-history.ts";
import { handleSessionHistoryRequest, handleSessionResumeRequest, type PaneProcesses, RESUME_BUDGET_S, workspaceFolder } from "./session-history-routes.ts";
import { claudeProjectDir, claudeStoreOf, darwinProcess, forgetClaudeSessions } from "./claude-store.ts";
import { slowMachinePath } from "./machine-api.ts";
import type { ProcessRow } from "./windows-processes.ts";
import { codexRolloutPath } from "./codex.ts";
import rolloutHeaders from "./fixtures/codex-rollout-headers.json";
import { tempTracker, withTempDir, writeFiles } from "./server-test-helpers.ts";

const statAs = (path: string, bigint?: boolean): Stats | BigIntStats => bigint ? statSync(path, { bigint: true }) : statSync(path);
const FIXTURES = join(import.meta.dir, "fixtures", "session-history");
const HERMES_NATIVE = join(import.meta.dir, "fixtures", "hermes-history");
const WINDOWS = process.platform === "win32";
const CWD = WINDOWS ? "C:\\work\\project" : "/work/project";
const ID = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const FOLDERS: Partial<Record<SessionHistoryAgent, string>> = WINDOWS
  ? { claude: "C--work-project", pi: "--C--work-project--", omo: "--C--work-project--", omp: "--C--work-project--", gjc: "--C--work-project--", grok: "C%3A%5Cwork%5Cproject" }
  : { claude: "-work-project", pi: "--work-project--", omo: "--work-project--", omp: "--work-project--", gjc: "--work-project--", cmd: "work-project", grok: "%2Fwork%2Fproject" };
const EXPECTED: Record<SessionHistoryAgent, [string, string]> = {
  claude: [ID(2), ID(1)], codex: [ID(2), ID(1)], pi: [ID(2), ID(1)], omp: [ID(2), ID(1)], gjc: [ID(2), ID(1)], cmd: [ID(2), ID(1)],
  omo: [ID(2), ID(1)], grok: [ID(2), ID(1)], agy: [ID(2), ID(1)],
  opencode: ["ses_fixture0002", "ses_fixture0001"],
  hermes: ["20261002_090000_fx0002", "20261001_090000_fx0001"],
  devin: ["fixture-0002", "fixture-0001"],
};

const temps = tempTracker("ovis-session-history-");
const root = temps.make();
afterAll(() => temps.cleanup());
let seq = 0;
const newHome = (): string => { const home = join(root, `home-${++seq}`); mkdirSync(home); return home; };
const newDir = (label: string): string => { const dir = join(root, `${label}-${++seq}`); mkdirSync(dir, { recursive: true }); return dir; };

const sql = (value: string) => `'${value.replaceAll("'", "''")}'`;
const filesUnder = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)]);
const writeAt = (path: string, content: string, mtimeSec?: number): string => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  if (mtimeSec !== undefined) utimesSync(path, mtimeSec, mtimeSec);
  return path;
};

function install(agent: SessionHistoryAgent, home: string): void {
  const source = join(FIXTURES, agent);
  for (const file of filesUnder(source)) {
    const rel = relative(source, file).split(/[/\\]/).map((part, at) => part === "@folder" ? FOLDERS[agent]! : at === 0 && part.startsWith("dot-") ? `.${part.slice(4)}` : part);
    const target = join(home, ...rel);
    mkdirSync(dirname(target), { recursive: true });
    const text = readFileSync(file, "utf8").replaceAll('"{{CWD}}"', JSON.stringify(CWD));
    if (target.endsWith(".sql")) {
      const db = new Database(target.replace(/\.sql$/, ".db"), { create: true });
      db.transaction(() => db.exec(text.replaceAll(":cwd", sql(CWD)).replaceAll(":uris", sql(JSON.stringify([pathToFileURL(CWD).href])))))();
      db.close();
      continue;
    }
    writeAt(target, text, Date.parse("2026-10-01T00:00:00Z") / 1000 + (/0002|0004/.test(target) ? 2000 : 1000));
  }
}

const SYMLINKS = (() => {
  const probe = join(root, "probe-link");
  try { symlinkSync(root, probe, "dir"); rmSync(probe); return true; }
  catch (error) { if (WINDOWS && (error as NodeJS.ErrnoException).code === "EPERM") return false; throw error; }
})();

type ListOpts = NonNullable<Parameters<typeof listSessions>[2]>;
type Row = Awaited<ReturnType<typeof listSessions>>[number];
function list(agent: "pi", home: string, opts?: Partial<ListOpts>, cwd?: string): Promise<Row[]>;
function list(agent: Exclude<SessionHistoryAgent, "pi">, home: string, opts?: Partial<ListOpts>, cwd?: string): Row[];
function list(agent: SessionHistoryAgent, home: string, opts?: Partial<ListOpts>, cwd?: string): Row[] | Promise<Row[]>;
function list(agent: SessionHistoryAgent, home: string, opts: Partial<ListOpts> = {}, cwd = CWD) {
  return listSessions(agent, cwd, { home, env: {}, ...opts });
}
const listIds = (agent: Exclude<SessionHistoryAgent, "pi">, home: string, opts: Partial<ListOpts> = {}, cwd = CWD) => list(agent, home, opts, cwd).map((r) => r.id);

const piHeader = (id: string, cwd = CWD, version: number | undefined = 3) =>
  `${JSON.stringify({ type: "session", ...(version === undefined ? {} : { version }), id, timestamp: "2026-10-01T09:00:00.000Z", cwd })}\n`;
const piPrompt = (text: string) => `${JSON.stringify({ type: "message", message: { role: "user", content: text } })}\n`;
const piStore = (home: string) => join(home, ".pi", "agent", "sessions", FOLDERS.pi!);
const codexDay = (home: string, day = "20") => join(home, ".codex", "sessions", "2026", "10", day);
const sessionMetaLine = (payload: unknown) => `${JSON.stringify({ type: "session_meta", payload })}\n`;
const grokSession = (home: string, group: string, id: string, cwd = CWD, extra: Record<string, unknown> = {}) =>
  writeAt(join(home, ".grok", "sessions", group, id, "summary.json"), JSON.stringify({ info: { id, cwd }, updated_at: "2026-10-01T10:00:00Z", ...extra }));

const installHermesWal = (home = newHome()) => {
  install("hermes", home);
  const db = join(home, ".hermes", "state.db");
  const handle = new Database(db);
  handle.exec("PRAGMA journal_mode = WAL");
  handle.close();
  return { home, db };
};

const makeOutsideHermes = () => {
  const elsewhere = newHome();
  install("hermes", elsewhere);
  const dbPath = join(elsewhere, ".hermes", "state.db"), outside = new Database(dbPath);
  outside.exec("UPDATE messages SET content = 'outside the store' WHERE role = 'user'");
  outside.close();
  return dbPath;
};

const countingReads = () => {
  const reads = { files: 0, bytes: 0 };
  const readHead = (fd: number, max: number) => {
    const buffer = Buffer.alloc(max), read = readSync(fd, buffer, 0, max, 0);
    reads.files++;
    reads.bytes += read;
    return buffer.subarray(0, read);
  };
  return { reads, readHead };
};

const sideFiles = (dir: string) => readdirSync(dir).filter((name) => /-(wal|shm)$/.test(name)).sort();
const NEAR = 2n ** 60n;
const withIno = <T extends Stats | BigIntStats>(stat: T, ino: bigint): T =>
  Object.assign(Object.create(Object.getPrototypeOf(stat) as object) as T, stat, { ino: typeof stat.ino === "bigint" ? ino : Number(ino) });

function afterFileClock(ctimeNs: bigint): void {
  withTempDir("file-clock-", (dir) => {
    const probe = join(dir, "probe"), deadline = performance.now() + 2_000;
    for (let seen = -1n; seen <= ctimeNs;) {
      if (performance.now() > deadline) throw new Error(`the file clock stayed at or before ${ctimeNs} ns: the probe's change time is ${seen} ns`);
      writeFileSync(probe, "");
      seen = statSync(probe, { bigint: true }).ctimeNs;
    }
  });
}

const hermesEvidence = JSON.parse(readFileSync(join(HERMES_NATIVE, "evidence.json"), "utf8")) as {
  native_list_in_cwd: string[]; rows: Array<{ id: string; kind: string; resume_opens: string }>; decision: { proven: Array<{ id: string }> };
};
const nativeHermes = (home: string, change?: string) => {
  mkdirSync(join(home, ".hermes"), { recursive: true });
  const db = new Database(join(home, ".hermes", "state.db"), { create: true });
  db.transaction(() => db.exec(readFileSync(join(HERMES_NATIVE, "state.sql"), "utf8").replaceAll(":cwd", sql(CWD))))();
  if (change) db.exec(change);
  db.close();
};
const kindOf = (id: string) => hermesEvidence.rows.find((row) => row.id === id)!.kind;

const walking = () => {
  const seen = { walked: 0, lstats: 0 };
  const opendir = (dir: string): Dir => {
    const handle = opendirSync(dir);
    return Object.assign(Object.create(Object.getPrototypeOf(handle) as object) as Dir, {
      readSync: () => { const entry = handle.readSync(); if (entry !== null) seen.walked++; return entry; },
      closeSync: () => handle.closeSync(),
    });
  };
  return { seen, opendir, lstat: (path: string) => { seen.lstats++; return lstatSync(path); } };
};

const seedClaudeSessions = (home: string, count: number, { folders = false, shuffleId = false } = {}) => {
  const project = join(home, ".claude", "projects", claudeProjectDir(CWD));
  mkdirSync(project, { recursive: true });
  const written: { id: string; at: number }[] = [];
  for (let n = 0; n < count; n++) {
    const num = shuffleId ? (n * 7919) % count : n, at = shuffleId ? n : (n * 7919) % count;
    const id = `${num.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
    writeAt(join(project, `${id}.jsonl`), `${JSON.stringify({ type: "user", cwd: CWD, message: { role: "user", content: `prompt ${n}` } })}\n`, 1_790_000_000 + at);
    if (folders) mkdirSync(join(project, id));
    written.push({ id, at });
  }
  return written.sort((a, b) => b.at - a.at).slice(0, MAX_ROWS).map((e) => e.id);
};

describe("listSessions", () => {
  for (const agent of SESSION_HISTORY_AGENTS) {
    it.skipIf(agent === "cmd" && WINDOWS)(`lists ${agent}'s own sessions of the folder, newest first, with its resume command`, async () => {
      const home = newHome();
      install(agent, home);
      const rows = await list(agent, home);
      expect(rows.map((r) => r.id)).toEqual(EXPECTED[agent]);
      expect(rows.map((r) => r.firstMessage)).toEqual([`Fixture ${agent} prompt 2`, `Fixture ${agent} prompt 1`]);
      for (const row of rows) {
        expect(row.resume?.argv[0]).toBe(agent);
        expect(row.resume?.argv.at(-1)).toBe(row.id);
        expect(row.startedAt).not.toBeNull();
        expect(Number.isNaN(Date.parse(row.updatedAt))).toBe(false);
      }
      expect(Date.parse(rows[0]!.updatedAt)).toBeGreaterThan(Date.parse(rows[1]!.updatedAt));
    });
  }

  it("lists nothing from missing stores, enforces MAX_ROWS, and reads only HEAD_BYTES of large files", async () => {
    const empty = newHome();
    for (const agent of SESSION_HISTORY_AGENTS) expect(await list(agent, empty)).toEqual([]);

    const hMax = newHome();
    for (let n = 0; n < MAX_ROWS + 10; n++) writeAt(join(piStore(hMax), `session-${String(n).padStart(3, "0")}.jsonl`), piHeader(`session-${n}`) + piPrompt(`prompt ${n}`), 1_790_000_000 + n);
    const rows = await list("pi", hMax);
    expect(rows).toHaveLength(MAX_ROWS);
    expect(rows[0]!.id).toBe(`session-${MAX_ROWS + 9}`);
    expect(rows.at(-1)!.id).toBe("session-10");

    const hBig = newHome();
    const big = writeAt(join(hBig, ".omp", "agent", "sessions", FOLDERS.omp!, "large.jsonl"), piHeader(ID(5)) + piPrompt("large prompt") + `${JSON.stringify({ type: "message", message: { role: "assistant", content: "x".repeat(10 * 1024 * 1024) } })}\n`);
    expect(statSync(big).size).toBeGreaterThan(10 * 1024 * 1024);
    const { reads, readHead } = countingReads();
    expect(list("omp", hBig, { readHead }).map((r) => [r.id, r.firstMessage])).toEqual([[ID(5), "large prompt"]]);
    expect(reads.bytes).toBe(HEAD_BYTES);
  });

  it("shares Codex interactive rollout eligibility, legacy/null identities, genuine forks, and cut headers", () => {
    const hTable = newHome(), day = codexDay(hTable);
    rolloutHeaders.cases.forEach((f, at) => {
      writeAt(join(day, f.file), `${sessionMetaLine(f.payload).replaceAll('"{{CWD}}"', JSON.stringify(CWD))}${JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: f.name } })}\n`, 1_790_000_000 + at);
    });
    const { reads, readHead } = countingReads();
    const rows = list("codex", hTable, { readHead });
    const eligible = rolloutHeaders.cases.filter((f) => f.interactive);
    expect(rows.map((r) => [r.id, r.firstMessage, r.resume?.argv])).toEqual([...eligible].reverse().map((f) => [String(f.payload.id), f.name, ["codex", "resume", String(f.payload.id)]]));
    for (const f of rolloutHeaders.cases) expect([f.name, codexRolloutPath(join(day, f.file), join(hTable, ".codex")) !== null]).toEqual([f.name, f.interactive]);
    expect(reads.files).toBe(rolloutHeaders.cases.length);

    const hLeg = newHome(), thread = "01a0d000-0000-7000-8000-0000000000dd";
    const legacy = { id: thread, timestamp: "2026-10-20T09:00:00.000Z", cwd: CWD, originator: "codex_cli_rs", cli_version: "0.0.0-fixture" };
    const pLeg = writeAt(join(codexDay(hLeg), `rollout-2026-10-20T09-00-00-${thread}.jsonl`), sessionMetaLine(legacy));
    expect(list("codex", hLeg).map((r) => [r.id, r.resume?.argv])).toEqual([[thread, ["codex", "resume", thread]]]);
    expect(codexRolloutPath(pLeg, join(hLeg, ".codex"))).toBe(pLeg);
    writeFileSync(pLeg, sessionMetaLine({ ...legacy, id: undefined }));
    expect(codexRolloutPath(pLeg, join(hLeg, ".codex"))).toBe(pLeg);
    expect(list("codex", hLeg)).toEqual([]);

    const base = { id: thread, session_id: thread, cwd: CWD, source: "cli", thread_source: "user" };
    const checkNull = (payload: unknown) => { writeFileSync(pLeg, sessionMetaLine(payload)); return [codexRolloutPath(pLeg, join(hLeg, ".codex")) !== null, list("codex", hLeg).map((r) => r.resume?.argv)]; };
    expect(checkNull(base)).toEqual([true, [["codex", "resume", thread]]]);
    expect(checkNull({ ...base, session_id: null })).toEqual([false, []]);
    expect(checkNull({ ...base, id: null })).toEqual([false, []]);

    const hFork = newHome(), fork = "01a0d000-0000-7000-8000-0000000000ee";
    writeAt(join(codexDay(hFork), `rollout-2026-10-20T09-00-00-${fork}.jsonl`), sessionMetaLine({
      id: fork, session_id: fork, forked_from_id: rolloutHeaders.parent, cwd: CWD, source: "cli", thread_source: "user",
      history_base: { thread_id: rolloutHeaders.parent, end_ordinal_exclusive: 3, end_byte_offset: 400 },
    }));
    expect(listIds("codex", hFork)).toEqual([fork]);

    const hCut = newHome(), pCut = writeAt(join(codexDay(hCut, "01"), `rollout-2026-10-01T09-00-00-${ID(1)}.jsonl`), "");
    const prompt = `${JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "cut prompt" } })}\n`;
    const header = (length: number, marker: boolean) => {
      const line = (padding: string) => JSON.stringify({ type: "session_meta", payload: { id: ID(1), timestamp: "2026-10-01T09:00:00.000Z", cwd: CWD, source: "cli", base_instructions: { text: padding }, ...(marker ? { thread_source: "subagent" } : {}) } });
      const text = line("i".repeat(length - Buffer.byteLength(line(""))));
      expect(Buffer.byteLength(text)).toBe(length);
      return text;
    };
    const listed = (body: string) => {
      writeFileSync(pCut, body);
      const { reads: r, readHead: rh } = countingReads();
      const ids = listIds("codex", hCut, { readHead: rh });
      expect(r).toEqual({ files: 1, bytes: Math.min(HEAD_BYTES, Buffer.byteLength(body)) });
      return ids;
    };
    for (const [body, expected] of [
      [`${header(2 * HEAD_BYTES, true)}\n${prompt}`, []], [`${header(2 * HEAD_BYTES, false)}\n${prompt}`, []],
      [`${header(HEAD_BYTES - 1, false)}\n${prompt}`, [ID(1)]], [`${header(HEAD_BYTES - 1, true)}\n${prompt}`, []],
      [`${header(HEAD_BYTES, false)}\n${prompt}`, []], [header(HEAD_BYTES - 1, false), [ID(1)]],
      [`{"type":"session_meta","payload":\n${prompt}`, []],
      [`${JSON.stringify({ type: "event_msg", payload: { id: ID(1), cwd: CWD, source: "cli" } })}\n${prompt}`, []],
    ] as [string, string[]][]) expect(listed(body)).toEqual(expected);
  });

  it.skipIf(!SYMLINKS)("refuses links outside stores, swapped files/DBs, unchecked head paths, and counts link resolutions against MAX_STATS", async () => {
    const h1 = newHome(), out1 = newDir("outside");
    install("pi", h1);
    install("codex", h1);
    writeFiles(out1, { "escaped.jsonl": piHeader(ID(9)) + piPrompt("outside the store"), [`day/rollout-2026-10-09T09-00-00-${ID(9)}.jsonl`]: sessionMetaLine({ id: ID(9), cwd: CWD, source: "cli" }) });
    symlinkSync(join(out1, "escaped.jsonl"), join(piStore(h1), "escaped.jsonl"));
    symlinkSync(join(out1, "day"), codexDay(h1, "09"), "dir");
    expect((await list("pi", h1)).map((r) => r.id)).toEqual(EXPECTED.pi);
    expect(listIds("codex", h1)).toEqual(EXPECTED.codex);

    for (const [agent, dir, db] of [["hermes", [".hermes"], "state.db"], ["opencode", [".local", "share", "opencode"], "opencode.db"]] as const) {
      const h = newHome(), out = newDir("outside-db");
      install(agent, h);
      renameSync(join(h, ...dir, db), join(out, db));
      symlinkSync(join(out, db), join(h, ...dir, db));
      expect(list(agent, h)).toEqual([]);
    }

    const hLinks = newHome(), outLinks = newDir("outside-links");
    mkdirSync(piStore(hLinks), { recursive: true });
    writeFileSync(join(outLinks, "elsewhere.jsonl"), piHeader(ID(9)) + piPrompt("outside the store"));
    for (let n = 0; n < 2000; n++) symlinkSync(join(outLinks, `gone-${n}.jsonl`), join(piStore(hLinks), `dangling-${String(n).padStart(4, "0")}.jsonl`));
    for (let n = 0; n < 100; n++) symlinkSync(join(outLinks, "elsewhere.jsonl"), join(piStore(hLinks), `outside-${n}.jsonl`));
    let resolutions = 0, stats = 0;
    expect(await list("pi", hLinks, { resolve: (p) => { resolutions++; return realpathSync(p); }, stat: (p, b) => { stats++; return statAs(p, b); } })).toEqual([]);
    expect(resolutions).toBeGreaterThan(MAX_ROWS);
    expect(resolutions + stats).toBeLessThanOrEqual(MAX_STATS);

    const hSwapPi = newHome(), outSwap = newDir("outside-swap");
    writeFileSync(join(outSwap, "secret.jsonl"), piHeader(ID(9)) + piPrompt("outside the store"));
    const checkedPi = realpathSync(writeAt(join(piStore(hSwapPi), "session.jsonl"), piHeader(ID(1)) + piPrompt("inside the store")));
    const piRows = await list("pi", hSwapPi, { stat: (p, b) => { const s = statAs(p, b); if (p === checkedPi) { rmSync(p); symlinkSync(join(outSwap, "secret.jsonl"), p); } return s; } });
    expect(piRows.map((r) => r.firstMessage)).not.toContain("outside the store");
    expect(piRows).toEqual([]);

    const hSwapDb = newHome(), outsideDb = makeOutsideHermes();
    install("hermes", hSwapDb);
    const checkedDb = realpathSync(join(hSwapDb, ".hermes", "state.db"));
    let swapped = false;
    const dbRows = list("hermes", hSwapDb, { stat: (p, b) => { const s = statAs(p, b); if (p === checkedDb && !swapped) { swapped = true; rmSync(p); symlinkSync(outsideDb, p); } return s; } });
    expect(swapped).toBe(true);
    expect(dbRows.map((r) => r.firstMessage)).not.toContain("outside the store");
    expect(dbRows).toEqual([]);

    const hReader = newHome(), outReader = newDir("outside-reader");
    writeFileSync(join(outReader, "secret.jsonl"), piHeader(ID(9)) + piPrompt("outside the store"));
    const checkedOmp = realpathSync(writeAt(join(hReader, ".omp", "agent", "sessions", FOLDERS.omp!, "session.jsonl"), piHeader(ID(1)) + piPrompt("inside the store")));
    let doSwap = false;
    const targets: Array<number | string> = [];
    const readOmp = () => list("omp", hReader, {
      stat: (p, b) => { const s = statAs(p, b); if (p === checkedOmp && doSwap) { rmSync(p); symlinkSync(join(outReader, "secret.jsonl"), p); } return s; },
      readHead: ((target: number | string, max: number) => {
        targets.push(target);
        if (typeof target !== "number") return readFileSync(target).subarray(0, max);
        const buf = Buffer.alloc(max);
        return buf.subarray(0, readSync(target, buf, 0, max, 0));
      }) as never,
    });
    expect(readOmp().map((r) => r.firstMessage)).toEqual(["inside the store"]);
    expect(targets.map((t) => typeof t)).toEqual(["number"]);
    doSwap = true;
    expect(readOmp()).toEqual([]);
    expect(targets).toHaveLength(1);
  });

  it(`caps stats at ${MAX_STATS}, checks 64-bit NTFS inodes, catches swap-and-restore, and respects Windows/OS home rules`, async () => {
    const hGrok = newHome();
    for (let n = 0; n < MAX_STATS + 50; n++) grokSession(hGrok, FOLDERS.grok!, `session-${n}`);
    let stats = 0;
    const rows = list("grok", hGrok, { stat: (p, b) => { stats++; return statAs(p, b); } });
    expect(stats).toBeGreaterThan(MAX_ROWS);
    expect(stats).toBeLessThanOrEqual(MAX_STATS);
    expect(rows).toHaveLength(MAX_ROWS);

    for (const [agent, setup, expected] of [
      ["pi", (home: string) => writeAt(join(piStore(home), "session.jsonl"), piHeader(ID(1)) + piPrompt("inside the store")), [ID(1)]],
      ["hermes", (home: string) => { install("hermes", home); return join(home, ".hermes", "state.db"); }, EXPECTED.hermes],
    ] as const) {
      const h = newHome(), checked = realpathSync(setup(h));
      const listed = async (opened: bigint) => (await list(agent, h, {
        stat: (p, b) => p === checked ? withIno(statAs(p, b), NEAR + 1n) : statAs(p, b),
        fstat: (fd, b) => withIno(b ? fstatSync(fd, { bigint: true }) : fstatSync(fd), opened),
      })).map((r) => r.id);
      expect(await listed(NEAR + 1n)).toEqual([...expected]);
      expect(await listed(NEAR + 2n)).toEqual([]);
    }

    const hSwap = newHome(), outsideDb = makeOutsideHermes();
    install("hermes", hSwap);
    const checked = realpathSync(join(hSwap, ".hermes", "state.db")), kept = `${checked}.kept`;
    let seen = 0;
    const swappedRows = list("hermes", hSwap, {
      stat: (p, b) => {
        if (p !== checked) return statAs(p, b);
        if (seen++ === 0) { const s = statAs(p, b); renameSync(checked, kept); copyFileSync(outsideDb, checked); return s; }
        if (seen === 2) { rmSync(checked); renameSync(kept, checked); }
        return statAs(p, b);
      },
    });
    expect(swappedRows.map((r) => r.firstMessage)).not.toContain("outside the store");
    expect(swappedRows).toEqual([]);

    const hWin = newHome(), local = join(hWin, "Local");
    install("hermes", hWin);
    mkdirSync(local);
    renameSync(join(hWin, ".hermes"), join(local, "hermes"));
    expect(listIds("hermes", hWin, { env: { LOCALAPPDATA: local }, platform: "win32" })).toEqual(EXPECTED.hermes);
    const legacy = newHome();
    install("hermes", legacy);
    expect(listIds("hermes", legacy, { env: { LOCALAPPDATA: join(legacy, "Local") }, platform: "win32" })).toEqual(EXPECTED.hermes);

    const lookedOs: string[] = [];
    listSessions("claude", CWD, { env: {}, platform: "linux", stat: (p, b) => { lookedOs.push(p); return statAs(p, b); } });
    expect(lookedOs.length).toBeGreaterThan(0);
    expect(lookedOs.filter((p) => !isAbsolute(p))).toEqual([]);

    const hProbe = newHome(), lookedProbe: string[] = [];
    const probeOpts = { env: { LOCALAPPDATA: join(hProbe, "Local") }, platform: "win32" as const, stat: (p: string, b?: boolean) => { lookedProbe.push(p); return statAs(p, b); } };
    expect(list("hermes", hProbe, { ...probeOpts, spent: MAX_STATS })).toEqual([]);
    expect(lookedProbe).toEqual([]);
    list("hermes", hProbe, probeOpts);
    expect(lookedProbe).toContain(join(hProbe, "Local", "hermes", "state.db"));

    const profile = newHome();
    install("hermes", profile);
    mkdirSync(join(profile, "AppData", "Local"), { recursive: true });
    renameSync(join(profile, ".hermes"), join(profile, "AppData", "Local", "hermes"));
    expect(listSessions("hermes", CWD, { env: { HOME: newHome(), USERPROFILE: profile }, platform: "win32" }).map((r) => r.id)).toEqual(EXPECTED.hermes);
  });

  it.skipIf(WINDOWS)("lists a folder's older Codex rollouts behind about 300 newer rollouts of other folders", () => {
    const home = newHome();
    const rollout = (day: string, n: number, at: number, cwd: string) => {
      const hex = n.toString(16).padStart(12, "0");
      writeAt(join(codexDay(home, day), `rollout-2026-10-${day}T09-00-00-${hex}.jsonl`), sessionMetaLine({ id: `00000000-0000-4000-8000-${hex}`, cwd, source: "cli" }), at);
    };
    for (let n = 0; n < 300; n++) rollout(String(20 + (n % 3)), 0x1000 + n, 1_790_100_000 + n, "/elsewhere");
    rollout("01", 1, 1_790_000_000, CWD);
    rollout("01", 2, 1_790_000_001, CWD);
    let resolutions = 0;
    expect(listIds("codex", home, { resolve: (p) => { resolutions++; return realpathSync(p); } })).toEqual([ID(2), ID(1)]);
    expect(resolutions).toBeLessThanOrEqual(MAX_STATS);
  });

  it("handles SQLite WAL side files, concurrent checkpoints, vanished writers, rollback journals, and budget boundaries", () => {
    const w1 = installHermesWal(), before1 = sideFiles(dirname(w1.db));
    let reads1 = 0;
    expect(listIds("hermes", w1.home, { opened: () => { reads1++; } })).toEqual(EXPECTED.hermes);
    expect(sideFiles(dirname(w1.db))).toEqual(before1);
    expect(reads1).toBe(1);

    const w2 = installHermesWal();
    let writer2: Database | undefined, reads2 = 0;
    try {
      const rows = list("hermes", w2.home, {
        opened: (_p, immutable) => {
          reads2++;
          if (!immutable || writer2) return;
          writer2 = new Database(w2.db);
          writer2.exec("PRAGMA wal_autocheckpoint = 0");
          writer2.transaction(() => {
            writer2!.query("INSERT INTO sessions VALUES ('20261005_090000_fx0005', 'cli', NULL, 1791190800, NULL, ?, 'Fresh hermes title', 1791194400)").run(CWD);
            writer2!.exec("INSERT INTO messages (session_id, role, content, timestamp) VALUES ('20261005_090000_fx0005', 'user', 'fresh prompt', 1791190801); UPDATE messages SET content = 'rewritten prompt' WHERE role = 'user' AND session_id != '20261005_090000_fx0005'");
            for (let n = 0; n < 6000; n++) writer2!.query("INSERT INTO messages (session_id, role, content, timestamp) VALUES ('20261004_090000_fx0004', 'assistant', ?, 1791104401)").run(`filler ${n} ${"x".repeat(200)}`);
          })();
          writer2.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        },
      });
      expect(rows.map((r) => [r.id, r.firstMessage])).toEqual([["20261005_090000_fx0005", "fresh prompt"], ["20261002_090000_fx0002", "rewritten prompt"], ["20261001_090000_fx0001", "rewritten prompt"]]);
      expect(reads2).toBe(2);
    } finally { writer2?.close(); }

    const w3 = installHermesWal();
    let reads3 = 0, afterWriter3: string[] | undefined;
    const rows3 = list("hermes", w3.home, {
      opened: (_p, immutable) => {
        reads3++;
        if (!immutable || afterWriter3) return;
        afterFileClock(statSync(w3.db, { bigint: true }).ctimeNs);
        const writer = new Database(w3.db);
        writer.exec("UPDATE messages SET content = 'rewritten prompt' WHERE role = 'user'; PRAGMA wal_checkpoint(TRUNCATE)");
        writer.close();
        afterWriter3 = sideFiles(dirname(w3.db));
      },
    });
    expect(sideFiles(dirname(w3.db))).toEqual(afterWriter3!);
    expect(rows3.map((r) => r.firstMessage)).toEqual(["rewritten prompt", "rewritten prompt"]);
    expect(reads3).toBe(2);

    const w4 = installHermesWal(), modes4: boolean[] = [];
    expect(list("hermes", w4.home, {
      opened: (_p, immutable) => {
        modes4.push(immutable);
        const writer = new Database(w4.db);
        try { writer.query("UPDATE messages SET content = ? WHERE role = 'user'").run(`rewritten prompt ${modes4.length}`); writer.exec("PRAGMA wal_checkpoint(TRUNCATE)"); }
        finally { writer.close(); }
        const sec = 1_790_000_000 + modes4.length;
        utimesSync(w4.db, sec, sec);
      },
    })).toEqual([]);
    expect(modes4).toEqual([true, true]);

    const w5 = installHermesWal(), before5 = sideFiles(dirname(w5.db));
    let reads5 = 0;
    expect(list("hermes", w5.home, { opened: (_p, immutable, opened) => { if (reads5++ === 0 && immutable) opened.close(); } })).toEqual([]);
    expect(sideFiles(dirname(w5.db))).toEqual(before5);
    expect(reads5).toBe(1);

    const h6 = newHome();
    install("hermes", h6);
    const db6 = join(h6, ".hermes", "state.db"), writer6 = new Database(db6);
    try {
      writer6.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; PRAGMA wal_checkpoint(TRUNCATE); UPDATE messages SET content = 'only in the log' WHERE session_id = '20261002_090000_fx0002' AND role = 'user'");
      const liveBefore = sideFiles(dirname(db6));
      expect(list("hermes", h6).map((r) => r.firstMessage)).toContain("only in the log");
      expect(sideFiles(dirname(db6))).toEqual(liveBefore);
      const restored = newHome(), rStore = join(restored, ".hermes");
      mkdirSync(rStore);
      copyFileSync(db6, join(rStore, "state.db"));
      copyFileSync(`${db6}-wal`, join(rStore, "state.db-wal"));
      writer6.close();
      const restoredBefore = sideFiles(rStore);
      expect(restoredBefore).toEqual(["state.db-wal"]);
      expect(list("hermes", restored).map((r) => r.firstMessage)).toEqual(["Fixture hermes prompt 2", "Fixture hermes prompt 1"]);
      expect(sideFiles(rStore)).toEqual(restoredBefore);
    } finally { writer6.close(); }

    for (const wal of [false, true]) {
      const { home, db } = wal ? installHermesWal() : (() => { const h = newHome(); install("hermes", h); return { home: h, db: join(h, ".hermes", "state.db") }; })();
      const checked = realpathSync(db);
      let opened = false;
      expect([wal, list("hermes", home, { opened: () => { opened = true; }, stat: (p, b) => p === checked && opened ? withIno(statAs(p, b), NEAR + 9n) : statAs(p, b) })]).toEqual([wal, []]);
    }

    const hCrash = newHome(), crashed = newHome();
    mkdirSync(join(hCrash, ".hermes"));
    mkdirSync(join(crashed, ".hermes"));
    const dbCrash = join(hCrash, ".hermes", "state.db"), wCrash = new Database(dbCrash, { create: true });
    wCrash.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = OFF");
    wCrash.transaction(() => {
      wCrash.exec(readFileSync(join(FIXTURES, "hermes", "dot-hermes", "state.sql"), "utf8").replaceAll(":cwd", sql(CWD)));
      for (let n = 0; n < 8; n++) wCrash.query("INSERT INTO messages (session_id, role, content, timestamp) VALUES ('20261004_090000_fx0004', 'assistant', ?, 1791104401)").run(`pad ${"x".repeat(500)}`);
    })();
    wCrash.exec(`PRAGMA synchronous = FULL; PRAGMA cache_spill = ON; PRAGMA cache_size = 1; BEGIN; UPDATE messages SET content = 'uncommitted prompt' WHERE role = 'user'; UPDATE messages SET content = '${"y".repeat(500)}' WHERE role = 'assistant'`);
    copyFileSync(dbCrash, join(crashed, ".hermes", "state.db"));
    expect(existsSync(`${dbCrash}-journal`)).toBe(true);
    copyFileSync(`${dbCrash}-journal`, join(crashed, ".hermes", "state.db-journal"));
    wCrash.exec("ROLLBACK");
    wCrash.close();
    expect(list("hermes", crashed).map((r) => r.firstMessage)).not.toContain("uncommitted prompt");

    const hBudget = newHome();
    install("hermes", hBudget);
    for (const [offset, expected] of [[7, 2], [6, 2], [5, 0]] as const) expect(list("hermes", hBudget, { spent: MAX_STATS - offset })).toHaveLength(expected);
  });

  it("lists Hermes native branches/resets, hides unmarked/empty children, enforces candidate cap, and falls back on schema drift", () => {
    const plain = newHome();
    nativeHermes(plain);
    const rows = list("hermes", plain);
    expect(rows.map((r) => `${r.id.slice(-6)} ${kindOf(r.id)}`)).toEqual([
      "fx0135 reset", "fx0134 root", "fx0131 root", "fx0128 root", "fx0125 branch", "fx0124 root", "fx0120 root", "fx0119 legacy-branch", "fx0110 branch",
      "fx0109 root", "fx0108 legacy-reset", "fx0107 root", "fx0105 root", "fx0104 reset", "fx0103 root", "fx0102 branch", "fx0101 root",
    ]);
    expect(rows.filter((r) => kindOf(r.id) !== "root").map((r) => r.id).sort()).toEqual(hermesEvidence.decision.proven.map((r) => r.id).sort());
    for (const row of rows) {
      expect(hermesEvidence.native_list_in_cwd).toContain(row.id);
      if (kindOf(row.id) !== "root") expect(hermesEvidence.rows.find((m) => m.id === row.id)!.resume_opens).toBe(row.id);
      expect(row.resume?.argv).toEqual(["hermes", "--resume", row.id]);
    }
    const child = rows.find((r) => r.id.endsWith("fx0104"))!;
    expect([child.title, child.firstMessage, child.startedAt]).toEqual(["Fixture native reset", "Fixture hermes native reset prompt", "2026-10-10T09:30:00.000Z"]);

    const plainIds = rows.map((r) => r.id);
    for (const change of [
      `INSERT INTO sessions (id, source, parent_session_id, started_at, cwd) VALUES ('20261010_094500_fx0199', 'cli', '20261010_094000_fx0105', 1791625500, ${sql(CWD)})`,
      "DELETE FROM messages WHERE session_id = '20261010_134000_fx0133'",
    ]) {
      const h = newHome();
      nativeHermes(h, change);
      expect(listIds("hermes", h)).toEqual(plainIds);
    }

    const hCap = newHome();
    nativeHermes(hCap, `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${HERMES_CANDIDATES - 1})
      INSERT INTO sessions (id, source, parent_session_id, model_config, started_at, last_activity_at, cwd)
      SELECT 'newer_branch_' || i, 'cli', '20261010_090000_fx0101', '{"_branched_from": "20261010_090000_fx0101"}', 1800000000 + i, 1800000000 + i, ${sql(CWD)} FROM n;
      INSERT INTO sessions (id, source, parent_session_id, started_at) SELECT 'newer_child_' || substr(id, 14), 'cli', id, started_at + 1 FROM sessions WHERE id LIKE 'newer_branch_%';
      INSERT INTO messages (session_id, role, content, timestamp) SELECT id, 'user', 'newer', started_at FROM sessions WHERE id LIKE 'newer_child_%';`);
    expect(listIds("hermes", hCap)).toEqual(["20261010_136000_fx0135"]);

    for (const change of ["ALTER TABLE sessions DROP COLUMN model_config", "UPDATE schema_version SET version = 32", "DROP TABLE schema_version"]) {
      const h = newHome();
      nativeHermes(h, change);
      expect(list("hermes", h).map((r) => kindOf(r.id))).toEqual(Array(10).fill("root"));
    }
  });

  it(`walks at most ${MAX_WALK} entries and times at most ${MAX_ENTRIES} across Claude, Grok, and Pi`, async () => {
    await withTempDir("ovis-walk-claude-", (home) => {
      const project = join(home, ".claude", "projects", claudeProjectDir(CWD));
      mkdirSync(project, { recursive: true });
      for (let n = 0; n < MAX_ENTRIES + 4000; n++) mkdirSync(join(project, `folder-${n}`));
      for (let n = 0; n < 10; n++) writeFileSync(join(project, `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000.jsonl`), "");
      const { seen, opendir, lstat } = walking();
      list("claude", home, { opendir, lstat });
      expect(seen.walked).toBeGreaterThan(MAX_ENTRIES);
      expect(seen.walked).toBeLessThanOrEqual(MAX_WALK);
      expect(seen.lstats).toBeLessThanOrEqual(MAX_ENTRIES);
    });
    await withTempDir("ovis-walk-grok-", (home) => {
      const group = join(home, ".grok", "sessions", FOLDERS.grok!);
      for (let n = 0; n < 6000; n++) writeFiles(join(group, `s-${n}`), { "summary.json": "{}", "updates.jsonl": "" });
      const { seen, opendir, lstat } = walking();
      list("grok", home, { opendir, lstat });
      expect(seen.lstats).toBeGreaterThan(MAX_STATS);
      expect(seen.lstats).toBeLessThanOrEqual(MAX_ENTRIES);
      expect(seen.walked).toBeLessThanOrEqual(MAX_WALK);
    });
    const hCap = newHome(), project = join(hCap, ".claude", "projects", claudeProjectDir(CWD));
    mkdirSync(project, { recursive: true });
    let walked = 0;
    const opendir = (dir: string): Dir => {
      if (dir !== project) return opendirSync(dir);
      let n = 0;
      return Object.assign(Object.create(null) as Dir, {
        readSync: () => { if (n >= 4 * MAX_WALK) return null; walked++; return { name: `folder-${n++}`, isDirectory: () => true, isFile: () => false } as unknown as Dirent; },
        closeSync: () => {},
      });
    };
    expect(list("claude", hCap, { opendir })).toEqual([]);
    expect(walked).toBe(MAX_WALK);
    await withTempDir("ovis-walk-pi-", async (home) => {
      mkdirSync(piStore(home), { recursive: true });
      for (let n = 0; n < MAX_ENTRIES + 500; n++) writeFileSync(join(piStore(home), `s-${n}.jsonl`), "");
      let looked = 0;
      await list("pi", home, { lstat: (p) => { looked++; return lstatSync(p); } });
      expect(looked).toBeGreaterThan(MAX_STATS);
      expect(looked).toBeLessThanOrEqual(MAX_ENTRIES);
    });
  }, 180_000);

  it.each([
    [16000, true, false], [500, false, true], [2500, true, false], [5000, false, false],
  ] as const)("keeps the newest 50 of %i Claude sessions (folders=%p, shuffled=%p)", (count, folders, shuffleId) => {
    withTempDir("ovis-claude-many-", (home) => {
      const newest = seedClaudeSessions(home, count, { folders, shuffleId });
      expect(listIds("claude", home)).toEqual(newest);
    });
  }, 240_000);

  it("handles Grok mtimes, hashed groups, stat budgets, Windows folder spellings, short-name aliases, omp env/temp and pi rules", async () => {
    const hTime = newHome(), group = join(hTime, ".grok", "sessions", FOLDERS.grok!);
    const mkTimed = (id: string, updated: number, folder: number) => {
      const dir = join(group, id);
      writeAt(join(dir, "summary.json"), JSON.stringify({ info: { id, cwd: CWD }, updated_at: new Date(updated * 1000).toISOString() }), updated);
      writeAt(join(dir, "updates.jsonl"), "", updated);
      utimesSync(dir, folder, folder);
    };
    for (let n = 0; n < 300; n++) mkTimed(`idle-${n}`, 1_790_000_000 + n, 1_790_500_000 + n);
    mkTimed("active", 1_790_900_000, 1_789_000_000);
    expect(list("grok", hTime)[0]?.id).toBe("active");

    const hOnce = newHome();
    for (let n = 0; n < 100; n++) { grokSession(hOnce, "long-slug-abc123", `s-${n}`); writeFileSync(join(hOnce, ".grok", "sessions", "long-slug-abc123", `s-${n}`, "updates.jsonl"), ""); }
    let looked = 0;
    expect(list("grok", hOnce, { lstat: (p) => { looked++; return lstatSync(p); } })).toHaveLength(MAX_ROWS);
    expect(looked).toBeGreaterThanOrEqual(100);
    expect(looked).toBeLessThanOrEqual(200);

    const hHash = newHome();
    grokSession(hHash, "long-slug-abc123", ID(7), CWD, { created_at: "2026-10-01T09:00:00Z" });
    grokSession(hHash, "other-slug-def456", ID(8), "/elsewhere");
    expect(listIds("grok", hHash)).toEqual([ID(7)]);

    const hForeign = newHome();
    for (let n = 0; n < MAX_STATS + 10; n++) grokSession(hForeign, "foreign-slug-aaa111", `foreign-${n}`, "/elsewhere");
    grokSession(hForeign, "target-slug-bbb222", ID(7));
    let stats = 0;
    expect(listIds("grok", hForeign, { stat: (p, b) => { stats++; return statAs(p, b); } })).toEqual([ID(7)]);
    expect(stats).toBeLessThan(20);

    const hMany = newHome();
    for (let n = 0; n <= 4096; n++) mkdirSync(join(hMany, ".grok", "sessions", `empty-${n}`), { recursive: true });
    grokSession(hMany, FOLDERS.grok!, ID(6));
    expect(listIds("grok", hMany)).toEqual([ID(6)]);

    for (const [cwd, spelling, id, platform] of [
      ["C:\\work\\project", "c:\\work\\project", ID(5), undefined],
      ["C:\\work\\project", "\\\\?\\C:\\work\\project", ID(5), undefined],
      ["\\\\server\\share\\project", "\\\\?\\UNC\\server\\share\\project", ID(5), undefined],
      ["C:\\work\\project", "C:/work/project", ID(4), "win32"],
      ["C:\\work\\project", "C:\\work\\project\\", ID(4), "win32"],
      ["C:\\work\\project", "C:\\work/project", ID(4), "win32"],
    ] as const) {
      const h = newHome();
      grokSession(h, encodeURIComponent(spelling), id, spelling);
      expect(listIds("grok", h, platform ? { platform } : {}, cwd)).toEqual([id]);
    }

    const SHORT = "C:\\PROGRA~1\\PROJEC~1", LONG = "C:\\Program Files\\Project Folder";
    const shortAlias = (resolved: string[]) => (p: string) => { resolved.push(p); return p === SHORT ? LONG : p; };
    const hSG = newHome(), rSG: string[] = [];
    let sSG = 0;
    grokSession(hSG, encodeURIComponent(LONG), ID(3), LONG);
    expect(listIds("grok", hSG, { platform: "win32", realpath: shortAlias(rSG), stat: (p, b) => { sSG++; return statAs(p, b); } }, SHORT)).toEqual([ID(3)]);
    expect(rSG).toEqual([SHORT]);
    expect(sSG).toBe(2);

    const hSC = newHome(), rSC: string[] = [];
    writeAt(join(hSC, ".claude", "projects", claudeProjectDir(LONG), `${ID(2)}.jsonl`), `${JSON.stringify({ type: "user", cwd: LONG, timestamp: "2026-10-01T09:00:00.000Z", message: { role: "user", content: "long-name prompt" } })}\n`);
    expect(list("claude", hSC, { platform: "win32", realpath: shortAlias(rSC) }, SHORT).map((r) => [r.id, r.firstMessage])).toEqual([[ID(2), "long-name prompt"]]);
    expect(rSC).toEqual([SHORT]);

    const hSP = newHome(), rSP: string[] = [];
    writeAt(join(hSP, ".pi", "agent", "sessions", "--C--Program Files-Project Folder--", "long.jsonl"), piHeader(ID(3), LONG) + piPrompt("long-name prompt"));
    expect((await list("pi", hSP, { platform: "win32", realpath: shortAlias(rSP) }, SHORT)).map((r) => r.id)).toEqual([ID(3)]);
    expect(rSP).toEqual([SHORT]);

    const hOmp = newHome();
    for (const [store, id] of [[join(hOmp, ".omp", "agent", "sessions"), ID(1)], [join(hOmp, "xdg-data", "omp", "sessions"), ID(2)], [join(hOmp, ".omp-work", "agent", "sessions"), ID(3)]] as const) {
      writeAt(join(store, FOLDERS.omp!, `${id}.jsonl`), piHeader(id) + piPrompt(id));
    }
    const ompIds = (env: Record<string, string>, platform: NodeJS.Platform = "darwin") => listIds("omp", hOmp, { env, platform });
    expect(ompIds({})).toEqual([ID(1)]);
    expect(ompIds({ XDG_DATA_HOME: join(hOmp, "xdg-data") })).toEqual([ID(2)]);
    expect(ompIds({ XDG_DATA_HOME: join(hOmp, "xdg-data") }, "linux")).toEqual([ID(2)]);
    expect(ompIds({ PI_CONFIG_DIR: ".omp-work" })).toEqual([ID(3)]);
    expect(ompIds({ XDG_DATA_HOME: join(hOmp, "nothing-here") })).toEqual([ID(1)]);

    const hTemp = newHome(), shortTemp = "C:\\Users\\LONGUS~1\\AppData\\Local\\Temp", longTemp = "C:\\Users\\Long User Name\\AppData\\Local\\Temp", cwdTemp = `${longTemp}\\project`, rTemp: string[] = [];
    writeAt(join(hTemp, ".omp", "agent", "sessions", "-tmp-project", "scoped.jsonl"), piHeader(ID(8), cwdTemp) + piPrompt("temp-scoped prompt"));
    expect(listIds("omp", hTemp, { platform: "win32", tmpdir: shortTemp, realpath: (p) => { rTemp.push(p); return p === shortTemp ? longTemp : p; } }, cwdTemp)).toEqual([ID(8)]);
    expect(rTemp.sort()).toEqual([cwdTemp, hTemp, shortTemp].sort());

    const hPi = newHome();
    for (const [id, ver] of [["future", 999], ["v1", undefined], ["v2", 2]] as const) writeAt(join(piStore(hPi), `${id}.jsonl`), piHeader(id, CWD, ver) + piPrompt(id));
    expect((await list("pi", hPi)).map((r) => r.id).sort()).toEqual(["v1", "v2"]);

    const hOrder = newHome();
    for (const [name, sec] of [["2026-10-01T09-00-00_a.jsonl", 1_790_000_300], ["2026-10-02T09-00-00_b.jsonl", 1_790_000_100], ["2026-10-03T09-00-00_c.jsonl", 1_790_000_200]] as const) {
      writeAt(join(piStore(hOrder), name), piHeader(name) + piPrompt(name), sec);
    }
    expect((await list("pi", hOrder)).map((r) => r.id)).toEqual(["2026-10-01T09-00-00_a.jsonl", "2026-10-03T09-00-00_c.jsonl", "2026-10-02T09-00-00_b.jsonl"]);

    const hFlag = newHome();
    writeAt(join(piStore(hFlag), "flag.jsonl"), piHeader("--yolo") + piPrompt("flag"));
    expect((await list("pi", hFlag)).map((r) => [r.id, r.resume])).toEqual([["--yolo", null]]);
  });

  it.skipIf(!SYMLINKS)("checks Windows folder identity within stat budget and canonical symlinked cwds for omp/gjc", () => {
    const hWin = newHome(), real = newDir("real"), alias = join(root, `alias-${++seq}`);
    symlinkSync(real, alias, WINDOWS ? "junction" : "dir");
    for (let n = 0; n < 5; n++) grokSession(hWin, encodeURIComponent(real), `alias-${n}`, alias);
    let stats = 0;
    expect(list("grok", hWin, { platform: "win32", stat: (p, b) => { stats++; return statAs(p, b); } }, real)).toHaveLength(5);
    expect(stats).toBe(1 + 5 + 5 * 2);

    if (WINDOWS) return;
    for (const [agent, store] of [["omp", ".omp"], ["gjc", ".gjc"]] as const) {
      const home = newHome(), privateVar = join(newDir("private"), "var"), link = join(root, `var-${++seq}`), canonical = join(privateVar, "project");
      mkdirSync(canonical, { recursive: true });
      symlinkSync(privateVar, link, "dir");
      writeAt(join(home, store, "agent", "sessions", `--${canonical.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`, "linked.jsonl"), piHeader(ID(9), canonical) + piPrompt("linked prompt"));
      const options = { tmpdir: join(root, "no-temp-scope") };
      expect(listIds(agent, home, options, canonical)).toEqual([ID(9)]);
      expect(listIds(agent, home, options, join(link, "project"))).toEqual([ID(9)]);
    }
  });

  it("reads Claude tail titles past HEAD_BYTES with bounded reads and customTitle precedence", () => {
    const home = newHome();
    const project = join(home, ".claude", "projects", claudeProjectDir(CWD));
    mkdirSync(project, { recursive: true });
    const big = JSON.stringify({ type: "assistant", message: { role: "assistant", content: "x".repeat(2 * 1024 * 1024) } });

    const s1 = join(project, `${ID(1)}.jsonl`);
    writeFileSync(s1, [
      JSON.stringify({ type: "user", cwd: CWD, timestamp: "2026-10-01T09:00:00.000Z", message: { role: "user", content: "prompt 1" } }),
      JSON.stringify({ type: "custom-title", customTitle: "Early Rename", sessionId: ID(1) }),
      big,
      JSON.stringify({ type: "custom-title", customTitle: "Final Rename", sessionId: ID(1) }),
      JSON.stringify({ type: "ai-title", aiTitle: "Later AI Title", sessionId: ID(1) }),
      JSON.stringify({ type: "summary", summary: "Later Compaction Summary" }),
    ].join("\n") + "\n");
    utimesSync(s1, 1_790_000_300, 1_790_000_300);

    const s2 = join(project, `${ID(2)}.jsonl`);
    writeFileSync(s2, [
      JSON.stringify({ type: "user", cwd: CWD, timestamp: "2026-10-02T09:00:00.000Z", message: { role: "user", content: "prompt 2" } }),
      big,
      JSON.stringify({ type: "ai-title", aiTitle: "Tail AI Title", sessionId: ID(2) }),
      JSON.stringify({ type: "summary", summary: "Compaction Summary" }),
    ].join("\n") + "\n");
    utimesSync(s2, 1_790_000_200, 1_790_000_200);

    const s3 = join(project, `${ID(3)}.jsonl`);
    writeFileSync(s3, [
      JSON.stringify({ type: "user", cwd: CWD, timestamp: "2026-10-03T09:00:00.000Z", message: { role: "user", content: "prompt 3" } }),
      big,
      JSON.stringify({ type: "summary", summary: "Tail Summary Only" }),
      // another session's title, as lines a forked session copied: it names that session, not this one
      JSON.stringify({ type: "custom-title", customTitle: "Forked Session Title", sessionId: ID(9) }),
    ].join("\n") + "\n");
    utimesSync(s3, 1_790_000_100, 1_790_000_100);

    // A lossy-folder collision whose recorded cwd differs must not spend a tail read.
    const other = join(project, `${ID(4)}.jsonl`);
    writeFileSync(other, [
      JSON.stringify({ type: "user", cwd: "/other/project", timestamp: "2026-10-04T09:00:00.000Z", message: { role: "user", content: "other" } }),
      big,
      JSON.stringify({ type: "custom-title", customTitle: "Other Cwd Title", sessionId: ID(4) }),
    ].join("\n") + "\n");
    utimesSync(other, 1_790_000_400, 1_790_000_400);
    // one whose head is cut inside its first record holds no cwd there: the tail's cwd decides
    const cut = join(project, `${ID(5)}.jsonl`);
    writeFileSync(cut, [
      JSON.stringify({ type: "user", cwd: "/other/project", timestamp: "2026-10-05T09:00:00.000Z", message: { role: "user", content: "y".repeat(HEAD_BYTES) } }),
      JSON.stringify({ type: "user", cwd: "/other/project", message: { role: "user", content: "other" } }),
      JSON.stringify({ type: "custom-title", customTitle: "Other Cwd Cut Title", sessionId: ID(5) }),
    ].join("\n") + "\n");
    utimesSync(cut, 1_790_000_500, 1_790_000_500);

    let headBytes = 0;
    let tailBytes = 0;
    let tailCalls = 0;
    const rows = listSessions("claude", CWD, {
      home,
      env: {},
      readHead: (fd, max) => {
        const buffer = Buffer.alloc(max);
        const got = readSync(fd, buffer, 0, max, 0);
        headBytes += got;
        return buffer.subarray(0, got);
      },
      readTail: (fd, offset, max) => {
        const buffer = Buffer.alloc(max);
        const got = readSync(fd, buffer, 0, max, offset);
        tailCalls++;
        tailBytes += got;
        return buffer.subarray(0, got);
      },
    });
    expect(rows.map((row) => [row.id, row.title, row.firstMessage])).toEqual([
      [ID(1), "Final Rename", "prompt 1"],
      [ID(2), "Tail AI Title", "prompt 2"],
      [ID(3), "Tail Summary Only", "prompt 3"],
    ]);
    expect(headBytes).toBe(5 * HEAD_BYTES);
    expect(tailCalls).toBe(4);
    // each tail read takes the byte before its window, which tells a whole first line from a cut one
    expect(tailBytes).toBe(4 * (TAIL_BYTES + 1));
  });

  it.skipIf(!SYMLINKS)("refuses a Claude transcript swapped for an outside link before its tail read", () => {
    const home = newHome();
    const project = join(home, ".claude", "projects", claudeProjectDir(CWD));
    const outside = newHome();
    mkdirSync(project, { recursive: true });
    mkdirSync(outside, { recursive: true });
    const secret = join(outside, "secret.jsonl");
    writeFileSync(secret, `${" ".repeat(HEAD_BYTES + 4096)}\n${JSON.stringify({ type: "custom-title", customTitle: "outside secret title", sessionId: ID(1) })}\n`);
    const transcript = join(project, `${ID(1)}.jsonl`);
    writeFileSync(transcript, `${JSON.stringify({ type: "user", cwd: CWD, timestamp: "2026-10-01T09:00:00.000Z", message: { role: "user", content: "inside prompt" } })}\n${JSON.stringify({ type: "assistant", message: { role: "assistant", content: "x".repeat(HEAD_BYTES + 4096) } })}\n`);
    const rows = listSessions("claude", CWD, {
      home,
      env: {},
      readHead: (fd, max) => {
        const buffer = Buffer.alloc(max);
        const got = readSync(fd, buffer, 0, max, 0);
        rmSync(transcript);
        symlinkSync(secret, transcript);
        return buffer.subarray(0, got);
      },
    });
    expect(rows.map((row) => [row.id, row.title, row.firstMessage])).toEqual([[ID(1), null, "inside prompt"]]);
  });
});

type Snap = Pick<SessionSnapshot, "workspaces" | "tabs" | "panes">;
const snapshot = (worktree: string | null = null): Snap => ({
  workspaces: [{ workspace_id: "w1", ...(worktree ? { worktree: { checkout_path: worktree, is_linked_worktree: true, repo_key: "", repo_name: "", repo_root: "" } } : {}) }],
  tabs: [{ tab_id: "t2", workspace_id: "w1", number: 2 }, { tab_id: "t1", workspace_id: "w1", number: 1 }],
  panes: [{ pane_id: "p2", tab_id: "t2", workspace_id: "w1", cwd: "/second" }, { pane_id: "p1", tab_id: "t1", workspace_id: "w1", cwd: CWD }],
} as unknown as Snap);
const twoWorkspaces = (reported: string | null = null, p1Agent?: string): Snap => {
  const base = snapshot();
  return {
    workspaces: [...base.workspaces, { workspace_id: "w2" }],
    tabs: [...base.tabs, { tab_id: "t9", workspace_id: "w2", number: 1 }],
    panes: [
      ...base.panes.map((p) => p.pane_id === "p1" ? { ...p, ...(p1Agent ? { agent: p1Agent } : {}), ...(reported !== null ? { agent_session: { agent: "claude", kind: "id", source: "herdr:claude", value: reported } } : {}) } : p),
      { pane_id: "p9", tab_id: "t9", workspace_id: "w2", cwd: CWD },
    ],
  } as unknown as Snap;
};

describe("GET /api/sessions/history", () => {
  const request = (query: string) => { const url = new URL(`http://localhost/api/sessions/history?${query}`); return [new Request(url), url] as const; };
  const claudeStore = (store: string, id: string, prompt: string) => writeAt(
    join(store, "projects", claudeProjectDir(CWD), `${id}.jsonl`),
    `${JSON.stringify({ type: "user", cwd: CWD, sessionId: id, timestamp: "2026-10-01T09:00:00.000Z", message: { role: "user", content: prompt } })}\n`,
  );
  const readyScript = "process.stdin.resume(); console.log('ready')";
  const withStandIns = async <T>(specs: Array<{ env: Record<string, string | undefined>; argv?: string[] }>, fn: (children: ReturnType<typeof Bun.spawn>[]) => Promise<T>): Promise<T> => {
    const spawned: ReturnType<typeof Bun.spawn>[] = [];
    try {
      for (const spec of specs) {
        const child = Bun.spawn(spec.argv ?? [process.execPath, "-e", readyScript], { env: spec.env, stdin: "pipe", stdout: "pipe" });
        spawned.push(child);
        await child.stdout.getReader().read();
      }
      return await fn(spawned);
    } finally { for (const child of spawned) { child.kill(); await child.exited; } }
  };
  const launchAbsent = async () => ({ state: "absent" as const });
  const claudePane = (pid: number) => async (): Promise<PaneProcesses> => ({ shell_pid: null, foreground_processes: [{ pid, name: "claude", argv: ["claude"] }] });
  const bashPane = async (): Promise<PaneProcesses> => ({ shell_pid: 1, foreground_processes: [{ pid: 1, name: "bash", argv: ["bash"] }] });
  const bashTable = async (): Promise<ProcessRow[]> => [{ pid: 1, parent: 0, path: "bash", commandLine: "bash" }];
  type ClaudeListing = { sessions: { id: string; firstMessage: string | null; resume: { argv: string[]; source?: { pane_id: string; store_key: string } } | null }[]; error?: { code: string } };
  type HistoryOpts = Omit<Parameters<typeof handleSessionHistoryRequest>[2], "readOnly"> & { readOnly?: boolean };
  const fetchHistory = (options: HistoryOpts, query = "workspace_id=w1&agent=claude&pane_id=p1") => handleSessionHistoryRequest(...request(query), { readOnly: false, ...options });
  const readListing = async (options: HistoryOpts, query = "workspace_id=w1&agent=claude&pane_id=p1") => (await (await fetchHistory(options, query)).json()) as ClaudeListing;
  const fakeTabs = (closed: string[], overrides: Partial<{
    create: () => Promise<Awaited<ReturnType<typeof import("./herdr/client.ts").tabCreate>>>;
    start: () => Promise<{ agent_started: true } | { agent_started: false; error: { code: string; message: string } }>;
    close: (tabId: string) => Promise<void>;
  }> = {}) => ({
    create: async () => ({ tab: { tab_id: "t-new", workspace_id: "w1" }, root_pane: { pane_id: "p-new" } }) as unknown as Awaited<ReturnType<typeof import("./herdr/client.ts").tabCreate>>,
    start: async () => ({ agent_started: true as const }),
    close: async (tabId: string) => { closed.push(tabId); },
    ...overrides,
  });
  const resumeReq = (body: Record<string, unknown>, options: Omit<Parameters<typeof handleSessionResumeRequest>[1], "readOnly"> & { readOnly?: boolean }) =>
    handleSessionResumeRequest(new Request("http://localhost/api/sessions/resume", { method: "POST", body: JSON.stringify(body) }), { readOnly: false, ...options });
  const resumeBody = (store_key: string | undefined, patch: Record<string, unknown> = {}) => ({ workspace_id: "w1", pane_id: "p1", agent: "claude", session_id: ID(1), store_key, ...patch });
  const answer = async (response: Response) => [response.status, (await response.json()) as { error?: { code: string }; action?: string; workspace_id?: string; pane_id?: string }] as const;
  const reportedClaude = async () => twoWorkspaces(null, "claude");
  const PATH_ENV = { PATH: process.env["PATH"] ?? "" };

  it("resolves workspace folders, lists sessions, enforces read-only, and validates query/pane parameters", async () => {
    expect(workspaceFolder(snapshot(), "w1")).toBe(CWD);
    expect(workspaceFolder(snapshot("/checkout"), "w1")).toBe("/checkout");
    expect(workspaceFolder(snapshot(), "w9")).toBeNull();

    const home = newHome();
    install("codex", home);
    const ok = await fetchHistory({ stores: { home, env: {} }, snapshot: async () => snapshot() }, "workspace_id=w1&agent=codex");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    const body = (await ok.json()) as { cwd: string; sessions: { id: string; resume: { argv: string[] } | null }[] };
    expect(body.cwd).toBe(CWD);
    expect(body.sessions.map((r) => r.resume?.argv)).toEqual(EXPECTED.codex.map((id) => ["codex", "resume", id]));

    let askedRo = false;
    const ro = await fetchHistory({ readOnly: true, snapshot: async () => { askedRo = true; return snapshot(); } }, "workspace_id=w1&agent=codex");
    expect(ro.status).toBe(403);
    expect(((await ro.json()) as { error: { code: string } }).error.code).toBe("read_only");
    expect(askedRo).toBe(false);

    claudeStore(join(home, ".claude"), ID(1), "default store prompt");
    let asked = 0;
    const opts = { stores: { home, env: {} }, snapshot: async () => snapshot(), paneProcesses: async () => { asked += 1; return bashPane(); }, table: bashTable, launchSource: launchAbsent };
    expect((await readListing(opts)).sessions.map((r) => [r.firstMessage, r.resume?.source?.pane_id])).toEqual([["default store prompt", "p1"]]);
    asked = 0;
    const base = snapshot(), elsewhere = { ...base, workspaces: [...base.workspaces, { workspace_id: "w2" }], panes: [...base.panes, { pane_id: "p-elsewhere", tab_id: "t9", workspace_id: "w2", cwd: CWD }] } as Snap;
    for (const [paneId, expected] of [["p-elsewhere", [400, "pane_not_in_workspace"]], ["p-gone", [409, "stale_source"]]] as const) {
      const res = await fetchHistory({ ...opts, snapshot: async () => elsewhere }, `workspace_id=w1&agent=claude&pane_id=${paneId}`);
      expect([res.status, ((await res.json()) as { error: { code: string } }).error.code]).toEqual([...expected]);
    }
    expect(asked).toBe(0);

    for (const [query, expected] of [["workspace_id=w1&agent=bash", [400, "invalid_agent"]], ["agent=codex", [400, "missing_workspace_id"]], ["workspace_id=w9&agent=codex", [404, "workspace_not_found"]]] as const) {
      const res = await fetchHistory({ snapshot: async () => snapshot() }, query);
      expect([res.status, ((await res.json()) as { error: { code: string } }).error.code]).toEqual([...expected]);
    }
  });

  describe("POST /api/sessions/resume", () => {
    it.skipIf(process.platform !== "linux")("uses source pane store, refuses bad/forged/stale sources, and opens already-showing panes", async () => {
      const home = newHome(), alternate = join(home, "alternate-store");
      claudeStore(join(home, ".claude"), ID(1), "default store prompt");
      claudeStore(alternate, ID(1), "alternate store prompt");
      await withStandIns([
        { env: { ...PATH_ENV, CLAUDE_CONFIG_DIR: alternate } },
        { env: PATH_ENV },
        { env: { ...PATH_ENV, CLAUDE_CONFIG_DIR: join(home, ".claude") } },
      ], async ([child, implicit, explicit]) => {
        const res = await fetchHistory({ stores: { home, env: {} }, snapshot: async () => snapshot(), paneProcesses: claudePane(child!.pid) });
        expect(res.status).toBe(200);
        const body = (await res.json()) as ClaudeListing;
        expect(body.sessions.map((r) => [r.id, r.firstMessage, r.resume?.source?.pane_id])).toEqual([[ID(1), "alternate store prompt", "p1"]]);
        expect(body.sessions[0]!.resume?.source?.store_key).toMatch(/^[0-9a-f]{24}$/);
        expect(JSON.stringify(body)).not.toContain(alternate);

        const base: { stores: { home: string; env: Record<string, string> }; snapshot: () => Promise<Snap>; paneProcesses: (paneId: string) => Promise<PaneProcesses | undefined>; launchSource: () => Promise<{ state: "absent" } | { state: "override"; dir: string } | { state: "unreadable" }> } =
          { stores: { home, env: {} }, snapshot: async () => twoWorkspaces(), paneProcesses: claudePane(child!.pid), launchSource: launchAbsent };
        const key = (await readListing(base)).sessions[0]!.resume!.source!.store_key;
        const valid = resumeBody(key);
        const codes = async (b: Record<string, unknown>, options: Partial<typeof base> & { readOnly?: boolean } = {}) => {
          const [status, json] = await answer(await resumeReq(b, { ...base, ...options }));
          return [status, json.error?.code];
        };
        for (const [b, opts, expected] of [
          [valid, { readOnly: true }, [403, "read_only"]], [{ ...valid, agent: "codex" }, {}, [400, "invalid_agent"]],
          [{ ...valid, session_id: "../../outside" }, {}, [400, "invalid_session_id"]], [{ ...valid, store_key: "/home/someone/.claude" }, {}, [400, "invalid_store_key"]],
          [{ ...valid, store_key: "0".repeat(24) }, {}, [409, "stale_source"]], [{ ...valid, pane_id: "p9" }, {}, [400, "pane_not_in_workspace"]],
          [{ ...valid, pane_id: "p-gone" }, {}, [409, "stale_source"]], [{ ...valid, session_id: ID(7) }, {}, [404, "session_not_found"]],
          [valid, { paneProcesses: claudePane(implicit!.pid) }, [409, "stale_source"]],
          [valid, { paneProcesses: async () => ({ shell_pid: null, foreground_processes: [{ pid: child!.pid, name: "claude" }, { pid: implicit!.pid, name: "claude" }] }) }, [409, "claude_store_unknown"]],
          [valid, { paneProcesses: async () => { throw new Error("herdr busy"); } }, [409, "claude_store_unknown"]],
        ] as [Record<string, unknown>, Partial<typeof base> & { readOnly?: boolean }, [number, string]][]) expect(await codes(b, opts)).toEqual(expected);
        for (const partial of [undefined, {}, { shell_pid: 7 }, { foreground_processes: [] }]) expect(await codes(valid, { paneProcesses: async () => partial })).toEqual([409, "claude_store_unknown"]);
        const implicitPane = claudePane(implicit!.pid);
        const implicitKey = (await readListing({ ...base, paneProcesses: implicitPane })).sessions[0]!.resume!.source!.store_key;
        for (const launchSource of [async () => ({ state: "override" as const, dir: alternate }), async () => ({ state: "unreadable" as const })]) {
          expect((await readListing({ ...base, paneProcesses: implicitPane, launchSource })).sessions.map((r) => [r.firstMessage, r.resume?.source])).toEqual([["default store prompt", undefined]]);
          expect(await codes({ ...valid, store_key: implicitKey }, { paneProcesses: implicitPane, launchSource })).toEqual([409, "launch_unsupported"]);
        }
        for (const b of [{ ...valid, store_key: "0".repeat(24) }, { ...valid, pane_id: "p-gone" }, { ...valid, session_id: ID(7) }]) expect(JSON.stringify(await (await resumeReq(b, base)).json())).not.toMatch(/alternate|prompt/);

        expect(await answer(await resumeReq(valid, { ...base, snapshot: async () => twoWorkspaces(ID(1)) }))).toEqual([200, { action: "opened", workspace_id: "w1", pane_id: "p1" }]);

        const shown = snapshot();
        const reporting = { ...shown, panes: shown.panes.map((p) => p.pane_id === "p2" ? { ...p, agent_session: { agent: "claude", kind: "id", source: "herdr:claude", value: ID(1) } } : p) } as Snap;
        const crossBase = { stores: { home, env: {} }, snapshot: async () => reporting, launchSource: launchAbsent, paneProcesses: async (paneId: string): Promise<PaneProcesses> => ({ shell_pid: null, foreground_processes: [{ pid: paneId === "p2" ? explicit!.pid : implicit!.pid, name: "claude", argv: ["claude"] }] }) };
        expect(await answer(await resumeReq(resumeBody((await readListing(crossBase)).sessions[0]!.resume!.source!.store_key), { ...crossBase, tabs: fakeTabs([]) }))).toEqual([200, { action: "opened", workspace_id: "w1", pane_id: "p2" }] as never);
      });
    });

    it.skipIf(process.platform !== "linux")("handles npm Claude under Node, sandbox wrappers, and shell-overridden stores (#3931)", async () => {
      const home = newHome(), npmStore = join(home, "npm-store"), sandboxStore = join(home, "sandbox-store"), wrapperHome = newHome(), rcStore = join(home, "rc-store");
      mkdirSync(rcStore);
      claudeStore(join(home, ".claude"), ID(1), "default store prompt");
      claudeStore(npmStore, ID(1), "npm Claude prompt");
      claudeStore(sandboxStore, ID(1), "sandbox store prompt");
      claudeStore(join(wrapperHome, ".claude"), ID(1), "sandbox home prompt");
      const cli = writeAt(join(home, "node_modules", "@anthropic-ai", "claude-code", "cli.js"), readyScript);
      const node = Bun.which("node");
      if (node === null) throw new Error("this test requires Node");
      const npmArgv = [node, cli];

      await withStandIns([
        { env: { HOME: home, HERDR_AGENT: "claude", CLAUDE_CONFIG_DIR: npmStore }, argv: npmArgv },
        { env: { HOME: home, HERDR_AGENT: "claude", CLAUDE_CONFIG_DIR: sandboxStore } },
        { env: { HOME: wrapperHome, HERDR_AGENT: "claude", CLAUDE_CONFIG_DIR: "" } },
        { env: { HOME: home } },
        { env: { HOME: home, HERDR_AGENT: "claude" } },
        { env: { ...PATH_ENV, CLAUDE_CONFIG_DIR: sandboxStore } },
        { env: { ...PATH_ENV, CLAUDE_CONFIG_DIR: rcStore } },
        { env: { ...PATH_ENV, CLAUDE_CONFIG_DIR: sandboxStore } },
      ], async ([npmChild, sandboxWrap, emptyWrap, bare, plainWrap, altChild, rcChild, sameChild]) => {
        const npmBase = { stores: { home, env: {} }, snapshot: reportedClaude, launchSource: launchAbsent, launchCheckMs: 0, paneProcesses: async () => ({ foreground_processes: [{ pid: npmChild!.pid, name: "node", argv: npmArgv }] }) };
        const npmRow = (await readListing(npmBase)).sessions[0], npmClosed: string[] = [];
        const knownNpm = await claudeStoreOf({ state: "override", dir: npmStore }, home);
        const [npmStatus, npmJson] = await answer(await resumeReq(resumeBody(knownNpm?.key), { ...npmBase, tabs: fakeTabs(npmClosed) }));
        expect([npmRow?.firstMessage, npmRow?.resume?.source?.pane_id, npmStatus, npmJson.action, npmJson.error?.code, npmClosed]).toEqual(["npm Claude prompt", "p1", 200, "created", undefined, []]);

        for (const argv0 of ["node", "claude"]) {
          const listed = await readListing({ stores: { home, env: {} }, snapshot: reportedClaude, launchSource: launchAbsent, paneProcesses: async () => ({ foreground_processes: [{ pid: sandboxWrap!.pid, name: argv0, argv: [argv0, "srt-cli.js"] }] }) });
          expect(listed.sessions.map(({ firstMessage, resume }) => [firstMessage, resume])).toEqual([["sandbox store prompt", null]]);
        }

        const emptyRes = await fetchHistory({ stores: { home, env: {} }, snapshot: reportedClaude, launchSource: launchAbsent, paneProcesses: async () => ({ foreground_processes: [{ pid: emptyWrap!.pid, argv: ["node", "srt-cli.js"] }] }) });
        expect(emptyRes.status).toBe(200);
        expect(((await emptyRes.json()) as ClaudeListing).sessions.map(({ firstMessage, resume }) => [firstMessage, resume])).toEqual([["sandbox home prompt", null]]);

        const bareBase = { stores: { home, env: {} }, snapshot: reportedClaude, launchSource: launchAbsent };
        const bareKey = (await readListing({ ...bareBase, paneProcesses: claudePane(bare!.pid) })).sessions[0]?.resume?.source?.store_key;
        for (const { argv0, staleLabel } of [{ argv0: "node", staleLabel: false }, { argv0: "claude", staleLabel: false }, { argv0: "node", staleLabel: true }]) {
          expect(bareKey).toMatch(/^[0-9a-f]{24}$/);
          const created: string[] = [];
          const baseTabs = fakeTabs([], { start: async () => ({ agent_started: false as const, error: { code: "agent_start_failed", message: "not in this test" } }) });
          const [st, js] = await answer(await resumeReq(resumeBody(bareKey), {
            ...bareBase, snapshot: staleLabel ? async () => twoWorkspaces() : reportedClaude,
            paneProcesses: async () => ({ foreground_processes: [{ pid: plainWrap!.pid, name: argv0, argv: [argv0, "srt-cli.js"] }] }),
            tabs: { ...baseTabs, create: async () => { created.push("tab"); return baseTabs.create(); } },
          }));
          expect([st, js.error?.code, created]).toEqual([409, "launch_wrapped", []]);
        }

        const panes = (resumed: number) => {
          let asked = 0;
          return async (paneId: string): Promise<PaneProcesses> => paneId === "p-new" && asked++ === 0
            ? { shell_pid: null, foreground_processes: [{ pid: 1, name: "bash", argv: ["bash"] }] }
            : { shell_pid: null, foreground_processes: [{ pid: paneId === "p-new" ? resumed : altChild!.pid, name: "claude", argv: ["claude"] }] };
        };
        const rcBase = { stores: { home, env: {} }, snapshot: async () => twoWorkspaces(), paneProcesses: panes(rcChild!.pid), launchSource: launchAbsent, launchCheckMs: 5_000 };
        const rcValid = resumeBody((await readListing(rcBase)).sessions[0]!.resume!.source!.store_key);
        const closed: string[] = [], kept: string[] = [];
        const [stRc, jsRc] = await answer(await resumeReq(rcValid, { ...rcBase, tabs: fakeTabs(closed) }));
        expect([stRc, jsRc.error?.code, closed]).toEqual([409, "launch_store_changed", ["t-new"]]);
        expect(await answer(await resumeReq(rcValid, { ...rcBase, paneProcesses: panes(sameChild!.pid), tabs: fakeTabs(kept) }))).toEqual([200, { action: "created", workspace_id: "w1", pane_id: "p-new", agent_started: true }] as never);
        expect(kept).toEqual([]);
      });
    });

    it.skipIf(process.platform !== "linux").each([true, false])("checks the Claude child of a newly started wrapper (listed store: %p)", async (same) => {
      const home = newHome(), listedStore = join(home, "listed-store"), otherStore = join(home, "other-store");
      claudeStore(listedStore, ID(1), "listed store prompt");
      mkdirSync(otherStore);
      const node = Bun.which("node");
      if (node === null) throw new Error("this test requires Node");
      await withStandIns([
        { env: { HOME: home, CLAUDE_CONFIG_DIR: listedStore } },
        { env: { HOME: home, HERDR_AGENT: "claude", CLAUDE_CONFIG_DIR: listedStore }, argv: [node, "-e", readyScript] },
        { env: { HOME: home, CLAUDE_CONFIG_DIR: same ? listedStore : otherStore } },
      ], async ([source, wrapper, child]) => {
        const base = {
          stores: { home, env: {} }, snapshot: reportedClaude, launchSource: launchAbsent, launchCheckMs: 0,
          paneProcesses: async (paneId: string): Promise<PaneProcesses> => paneId === "p-new"
            ? { foreground_processes: [{ pid: wrapper!.pid, argv: ["claude", "srt-cli.js"] }, { pid: child!.pid, argv: ["claude"] }] }
            : claudePane(source!.pid)(),
        };
        const key = (await readListing(base)).sessions[0]?.resume?.source?.store_key, closed: string[] = [];
        const [status, json] = await answer(await resumeReq(resumeBody(key), { ...base, tabs: fakeTabs(closed) }));
        expect([status, json.action, json.error?.code, closed]).toEqual(same ? [200, "created", undefined, []] : [409, undefined, "launch_store_changed", ["t-new"]]);
      });
    });

    const bashResumeBase = () => {
      const home = newHome();
      claudeStore(join(home, ".claude"), ID(1), "default store prompt");
      return { stores: { home, env: {} }, snapshot: async () => snapshot(), paneProcesses: bashPane, table: bashTable, launchSource: launchAbsent, launchCheckMs: 0 };
    };

    it("closes tabs on store timeout, answers by deadline while start runs, and validates macOS sysctl exports", async () => {
      const b1 = bashResumeBase(), k1 = (await readListing(b1)).sessions[0]!.resume!.source!.store_key, c1: string[] = [];
      const [s1, j1] = await answer(await resumeReq(resumeBody(k1), { ...b1, tabs: fakeTabs(c1) }));
      expect([s1, j1.error?.code, c1]).toEqual([409, "launch_store_unknown", ["t-new"]]);

      const b2 = bashResumeBase(), valid2 = resumeBody((await readListing(b2)).sessions[0]!.resume!.source!.store_key);
      const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), closed = Promise.withResolvers<string>();
      const made: string[] = [];
      const baseTabs = fakeTabs([], { start: async () => { started.resolve(); await release.promise; return { agent_started: true as const }; }, close: async (tabId: string) => { closed.resolve(tabId); } });
      const tabs = { ...baseTabs, create: async () => { made.push("t-new"); return baseTabs.create(); } };
      const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => handleSessionResumeRequest(req, { readOnly: false, ...b2, tabs, deadline: started.promise, holdOpen: (sec: number) => server.timeout(req, sec) }) });
      try {
        const res = await fetch(`http://127.0.0.1:${server.port}/api/sessions/resume`, { method: "POST", body: JSON.stringify(valid2) });
        expect([res.status, ((await res.json()) as { error?: { code: string } }).error?.code]).toEqual([504, "resume_timed_out"]);
        const retried: string[] = [], shown = snapshot();
        const showing = { ...shown, tabs: [...shown.tabs, { tab_id: "t-new", workspace_id: "w1", number: 3 }], panes: [...shown.panes, { pane_id: "p-new", tab_id: "t-new", workspace_id: "w1", cwd: CWD, agent_session: { agent: "claude", kind: "id", source: "herdr:claude", value: ID(1) } }] } as unknown as Snap;
        const [st, js] = await answer(await resumeReq(valid2, { ...b2, snapshot: async () => showing, tabs: { ...tabs, create: async () => { retried.push("t-retry"); return tabs.create(); } } }));
        expect([st, js.error?.code, retried]).toEqual([409, "resume_in_progress", []]);
        release.resolve();
        expect(await closed.promise).toBe("t-new");
        expect(made).toEqual(["t-new"]);
        const again = await answer(await resumeReq(valid2, { ...b2, tabs: { ...tabs, start: async () => ({ agent_started: false as const, error: { code: "agent_start_failed", message: "not in this test" } }) } }));
        expect([again[0], again[1].action]).toEqual([200, "created"]);
      } finally { release.resolve(); server.stop(true); }

      const hMac = newHome(), altMac = join(hMac, "alternate-store");
      claudeStore(altMac, ID(1), "alternate store prompt");
      const exported = `PATH=/usr/bin\0CLAUDE_CONFIG_DIR=${altMac}\0HOME=${hMac}`;
      const environments: Record<number, string> = { 501: exported, 502: `PATH=/usr/bin\0NOTE=example CLAUDE_CONFIG_DIR=${altMac}\0HOME=${hMac}` };
      const envSpy = spyOn(darwinProcess, "environment").mockImplementation((pid: number) => environments[pid] ?? null);
      const spawnSpy = spyOn(Bun, "spawn").mockImplementation((() => ({ stdout: new Response("").body, exited: Promise.resolve(0), kill: () => {} })) as unknown as typeof Bun.spawn);
      try {
        const bMac = { stores: { home: hMac, env: {} }, snapshot: async () => snapshot(), launchSource: launchAbsent, platform: "darwin", launchCheckMs: 0, paneProcesses: async (paneId: string): Promise<PaneProcesses> => ({ shell_pid: null, foreground_processes: [{ pid: paneId === "p-new" ? 502 : 501, name: "claude", argv: ["claude"] }] }) };
        const validMac = resumeBody((await readListing(bMac)).sessions[0]!.resume!.source!.store_key);
        const closedMac: string[] = [], keptMac: string[] = [];
        const [sMac, jMac] = await answer(await resumeReq(validMac, { ...bMac, tabs: fakeTabs(closedMac) }));
        expect([sMac, jMac.error?.code, closedMac]).toEqual([409, "launch_store_changed", ["t-new"]]);
        environments[502] = exported;
        forgetClaudeSessions();
        expect(await answer(await resumeReq(validMac, { ...bMac, tabs: fakeTabs(keptMac) }))).toEqual([200, { action: "created", workspace_id: "w1", pane_id: "p-new", agent_started: true }] as never);
        expect(keptMac).toEqual([]);
      } finally { envSpy.mockRestore(); spawnSpy.mockRestore(); forgetClaudeSessions(); }
    });

    it("holds a resume's request open past the server's first idle window, through its start and store check", async () => {
      const base = bashResumeBase(), key = (await readListing(base)).sessions[0]!.resume!.source!.store_key, closed: string[] = [], asked: number[] = [];
      const tabs = fakeTabs(closed, {
        // fixed wait: a start slower than the 4 s window is the case under test; the time is the behaviour
        start: async () => { await Bun.sleep(5_500); return { agent_started: true as const }; },
      });
      const server = Bun.serve({
        port: 0, hostname: "127.0.0.1",
        fetch: async (incoming) => {
          const body = await incoming.text();
          server.timeout(incoming, 4);
          return handleSessionResumeRequest(new Request(incoming.url, { method: "POST", body }), { readOnly: false, ...base, tabs, holdOpen: (seconds: number) => { asked.push(seconds); server.timeout(incoming, seconds); } });
        },
      });
      try {
        const res = await fetch(`http://127.0.0.1:${server.port}/api/sessions/resume`, { method: "POST", body: JSON.stringify(resumeBody(key)) });
        expect([res.status, ((await res.json()) as { error?: { code: string } }).error?.code, closed]).toEqual([409, "launch_store_unknown", ["t-new"]]);
      } finally { server.stop(true); }
      expect(asked).toEqual([RESUME_BUDGET_S]);
      expect(RESUME_BUDGET_S).toBeGreaterThanOrEqual(10 + 60 + 15);
      expect(RESUME_BUDGET_S).toBeLessThanOrEqual(255);
      expect(["sessions/resume", "worktree/create", "sessions/history", "tab/create"].map(slowMachinePath)).toEqual([true, true, false, false]);
    }, 20_000);
  });

  describe("a Windows pane's Claude", () => {
    const SHELL = 10, PID = 4242, LAUNCHER = 4000, STARTED = 1_791_384_794_216;
    const PROC_START = String((BigInt(STARTED) + 11_644_473_600_000n) * 10_000n);
    const PS_EXE = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", CLAUDE_EXE = "C:\\Users\\u\\.local\\bin\\claude.exe";
    const psRow = (pid: number): ProcessRow => ({ pid, parent: 1, path: PS_EXE, commandLine: "powershell.exe" });
    const claudeRow = (pid: number, parent: number, args = "", started = STARTED): ProcessRow => ({ pid, parent, path: CLAUDE_EXE, commandLine: `"${CLAUDE_EXE}"${args}`, started });
    const launched = (shell: number): ProcessRow[] => [claudeRow(LAUNCHER, shell, "", STARTED - 1_000), claudeRow(PID, LAUNCHER, " --permission-mode auto")];
    const table = async (): Promise<ProcessRow[]> => [psRow(SHELL), claudeRow(PID, SHELL)];
    const launchedTable = async (): Promise<ProcessRow[]> => [psRow(SHELL), ...launched(SHELL)];
    const shellOnly = async (): Promise<PaneProcesses> => ({ shell_pid: SHELL, foreground_processes: [{ pid: SHELL, name: "powershell.exe", argv: ["powershell.exe"] }] });
    const record = (store: string, pid = PID) => writeAt(join(store, "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId: ID(5), procStart: PROC_START, kind: "interactive" }));
    let serverConfigDir: string | undefined;
    beforeEach(() => { serverConfigDir = process.env["CLAUDE_CONFIG_DIR"]; delete process.env["CLAUDE_CONFIG_DIR"]; forgetClaudeSessions(); });
    afterEach(() => { forgetClaudeSessions(); if (serverConfigDir === undefined) delete process.env["CLAUDE_CONFIG_DIR"]; else process.env["CLAUDE_CONFIG_DIR"] = serverConfigDir; });
    const listWin = (home: string, tableRows = table) =>
      readListing({ stores: { home, env: {} }, snapshot: async () => snapshot(), paneProcesses: shellOnly, launchSource: launchAbsent, platform: "win32", table: tableRows });

    it.each([
      ["under the pane's shell", ".claude-second", "second store prompt", table],
      ["of the child Claude holding the PID record", ".claude-second", "second store prompt", launchedTable],
      ["for the default ~/.claude", ".claude", "default store prompt", table],
    ] as const)("lists the store %s", async (_label, storeName, prompt, tableRows) => {
      const home = newHome();
      claudeStore(join(home, ".claude"), ID(1), "default store prompt");
      if (storeName !== ".claude") claudeStore(join(home, storeName), ID(1), prompt);
      record(join(home, storeName));
      expect((await listWin(home, tableRows)).sessions.map((r) => [r.firstMessage, r.resume?.source?.pane_id])).toEqual([[prompt, "p1"]]);
    });

    it("refuses unknown/ambiguous Windows stores, skips process table on POSIX, and validates Windows resumes", async () => {
      const h1 = newHome();
      claudeStore(join(h1, ".claude"), ID(1), "default store prompt");
      expect((await listWin(h1)).error?.code).toBe("claude_store_unknown");
      expect((await listWin(h1, launchedTable)).error?.code).toBe("claude_store_unknown");
      expect((await listWin(h1, async () => [])).error?.code).toBe("claude_store_unknown");

      const BESIDE = 4300, h2 = newHome();
      claudeStore(join(h2, ".claude"), ID(1), "default store prompt");
      record(join(h2, ".claude"));
      record(join(h2, ".claude"), BESIDE);
      expect((await listWin(h2, async () => [...await launchedTable(), claudeRow(BESIDE, SHELL)])).error?.code).toBe("claude_store_unknown");

      let read = 0;
      for (const platform of ["darwin", "linux"]) {
        const listed = await readListing({ stores: { home: h1, env: {} }, snapshot: async () => snapshot(), paneProcesses: shellOnly, launchSource: launchAbsent, platform, table: async () => { read += 1; return launchedTable(); } });
        expect(listed.sessions.map((r) => r.firstMessage)).toEqual(["default store prompt"]);
      }
      expect(read).toBe(0);

      const NEW_SHELL = 20;
      const rows = async (): Promise<ProcessRow[]> => [psRow(SHELL), psRow(NEW_SHELL), claudeRow(PID, NEW_SHELL, ` --resume ${ID(1)}`)];
      const launchedRows = async (): Promise<ProcessRow[]> => [psRow(SHELL), psRow(NEW_SHELL), ...launched(NEW_SHELL)];
      const paneProcesses = async (paneId: string): Promise<PaneProcesses> => {
        const shell = paneId === "p-new" ? NEW_SHELL : SHELL;
        return { shell_pid: shell, foreground_processes: [{ pid: shell, name: "powershell.exe", argv: ["powershell.exe"] }] };
      };
      const outcome = async (recordedIn: string | readonly string[], tableRows = rows) => {
        const home = newHome();
        claudeStore(join(home, ".claude"), ID(1), "default store prompt");
        claudeStore(join(home, ".claude-second"), ID(1), "second store prompt");
        const base = { stores: { home, env: {} }, snapshot: async () => snapshot(), paneProcesses, launchSource: launchAbsent, platform: "win32", table: tableRows, launchCheckMs: 0 };
        const listed = await readListing(base);
        expect(listed.sessions.map((r) => r.firstMessage)).toEqual(["default store prompt"]);
        for (const store of typeof recordedIn === "string" ? [recordedIn] : recordedIn) record(join(home, store));
        forgetClaudeSessions();
        const closed: string[] = [];
        const [status, body] = await answer(await resumeReq(resumeBody(listed.sessions[0]!.resume!.source!.store_key), { ...base, tabs: fakeTabs(closed) }));
        return [status, body.action ?? body.error?.code, closed];
      };
      expect(await outcome(".claude")).toEqual([200, "created", []]);
      expect(await outcome(".claude-second")).toEqual([409, "launch_store_changed", ["t-new"]]);
      expect(await outcome([".claude", ".claude-second"])).toEqual([409, "launch_store_unknown", ["t-new"]]);
      expect(await outcome(".claude", launchedRows)).toEqual([200, "created", []]);
    });
  });
});
