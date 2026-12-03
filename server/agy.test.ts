import { afterEach, expect, it, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { AGY_CATALOG_BYTES, AGY_MEDIA_REF, AgyUnavailable, agyCatalog, agyDatabasePath, agyImage, forgetAgyState, parseAgyTranscript, withAgyHistory } from "./agy.ts";
import { tempTracker } from "./server-test-helpers.ts";

const tracker = tempTracker("agy-");
const trackedTranscripts: string[] = [];
afterEach(() => { for (const t of trackedTranscripts.splice(0)) forgetAgyState(t); tracker.cleanup(); });

const STEPS_DDL = "CREATE TABLE steps(idx INTEGER PRIMARY KEY, status INTEGER NOT NULL DEFAULT 3);";
const blobRows = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `INSERT INTO steps(idx, payload) VALUES (${from + i}, randomblob(1048576));`).join("");
const step = (step_index: number, type: string, content = "", extra: Record<string, unknown> = {}, created_at: string | null = "2026-11-22T10:00:00Z") =>
  JSON.stringify({ step_index, type, status: "DONE", ...(created_at !== null ? { created_at } : {}), content, ...extra });

const TINY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

function agyDir(prefix = "agy-", session = "session") {
  const dir = realpathSync(tracker.make(prefix));
  const transcript = join(dir, "brain", session, ".system_generated", "logs", "transcript_full.jsonl");
  const dbPath = agyDatabasePath(transcript);
  mkdirSync(dirname(dbPath), { recursive: true });
  mkdirSync(dirname(transcript), { recursive: true });
  trackedTranscripts.push(transcript);
  return { dir, transcript, dbPath };
}

function withDb<T>(dbPath: string, sql: string, fn: (db: Database) => T): T {
  const db = new Database(dbPath);
  let asyncResult = false;
  try {
    if (sql) db.exec(sql);
    const out = fn(db);
    if (out instanceof Promise) { asyncResult = true; return out.finally(() => db.close()) as T; }
    return out;
  } finally { if (!asyncResult) db.close(); }
}

async function runBun(code: string, env = process.env) {
  const proc = Bun.spawn([process.execPath, "-e", code], { env, stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { exitCode, stdout, stderr };
}

async function abandonedWal(dbPath: string, sql: string): Promise<void> {
  const { stderr } = await runBun(`import { Database } from "bun:sqlite"; new Database(${JSON.stringify(dbPath)}).exec(${JSON.stringify(sql)}); process.kill(process.pid, "SIGKILL");`);
  expect(stderr).toBe("");
  expect([existsSync(`${dbPath}-wal`), existsSync(`${dbPath}-shm`)]).toEqual([true, true]);
}

it("copies a live WAL catalog on a file thread, reads rollback/checkpointed catalogs without side files, and handles unlinked WAL pairs", async () => {
  const live = agyDir("agy-thread-");
  await abandonedWal(live.dbPath, `PRAGMA journal_mode=WAL; ${STEPS_DDL} PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO steps(idx) VALUES (0);`);
  fs.writeFileSync(live.transcript, `${JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "one" })}\n`);
  const writes = spyOn(fs, "writeFileSync");
  try {
    expect(await withAgyHistory(live.transcript, (p) => p.indices)).toEqual([0]);
    expect(writes).not.toHaveBeenCalled();
  } finally { writes.mockRestore(); }

  const rb = agyDir("agy-rollback-");
  withDb(rb.dbPath, `${STEPS_DDL} INSERT INTO steps(idx) VALUES (0);`, () => {});
  expect([...agyCatalog(rb.transcript)]).toEqual([0]);
  expect([existsSync(`${rb.dbPath}-wal`), existsSync(`${rb.dbPath}-shm`), existsSync(`${rb.dbPath}-journal`)]).toEqual([false, false, false]);

  const wal = agyDir("agy-wal-");
  withDb(wal.dbPath, `PRAGMA journal_mode=WAL; ${STEPS_DDL} INSERT INTO steps(idx) VALUES (0); PRAGMA wal_checkpoint(TRUNCATE);`, () => {});
  rmSync(`${wal.dbPath}-wal`, { force: true }); rmSync(`${wal.dbPath}-shm`, { force: true });
  expect([...readFileSync(wal.dbPath).subarray(18, 20)]).toEqual([2, 2]);
  expect([...agyCatalog(wal.transcript)]).toEqual([0]);
  expect([existsSync(`${wal.dbPath}-wal`), existsSync(`${wal.dbPath}-shm`)]).toEqual([false, false]);

  const unlinked = agyDir("agy-wal-unlink-");
  await abandonedWal(unlinked.dbPath, `PRAGMA journal_mode=WAL; ${STEPS_DDL} INSERT INTO steps(idx) VALUES (0); PRAGMA wal_checkpoint(TRUNCATE);`);
  const { exitCode, stdout, stderr } = await runBun(`
    import { agyCatalog, AgyUnavailable } from ${JSON.stringify(new URL("./agy.ts", import.meta.url).href)};
    import { existsSync, rmSync } from "node:fs";
    const path = ${JSON.stringify(unlinked.dbPath)};
    let removed = false, rows = null;
    try { rows = [...agyCatalog(${JSON.stringify(unlinked.transcript)}, () => { if (!existsSync(path + "-wal") || !existsSync(path + "-shm")) throw new Error("pair missing before hook"); rmSync(path + "-wal"); rmSync(path + "-shm"); removed = true; })]; }
    catch (e) { if (!(e instanceof AgyUnavailable)) throw e; }
    console.log(JSON.stringify({ removed, rows }));
  `);
  expect([existsSync(`${unlinked.dbPath}-wal`), existsSync(`${unlinked.dbPath}-shm`), stderr, exitCode]).toEqual([false, false, "", 0]);
  const res = JSON.parse(stdout);
  expect(res.removed).toBe(true);
  expect([null, [0]]).toContainEqual(res.rows);
});

it.each([
  ["database", AGY_CATALOG_BYTES + 1, 0],
  ["WAL", 8192, AGY_CATALOG_BYTES + 1],
  ["combined", AGY_CATALOG_BYTES / 2, AGY_CATALOG_BYTES / 2 + 1],
] as const)("rejects an oversized %s before copying the catalog", (_name, dbBytes, walBytes) => {
  const { transcript, dbPath } = agyDir("agy-catalog-limit-");
  withDb(dbPath, `PRAGMA journal_mode=WAL; ${STEPS_DDL} INSERT INTO steps(idx) VALUES (0); PRAGMA wal_checkpoint(TRUNCATE);`, () => {
    truncateSync(dbPath, dbBytes); truncateSync(`${dbPath}-wal`, walBytes);
    const reads = spyOn(fs, "readSync");
    const writes = spyOn(fs, "writeFileSync").mockImplementation(() => { throw new Error("unexpected snapshot write"); });
    try {
      expect(() => agyCatalog(transcript)).toThrow(AgyUnavailable);
      expect(reads).toHaveBeenCalledTimes(1);
      expect(reads.mock.calls[0]?.[1].byteLength).toBe(20);
      expect(writes).not.toHaveBeenCalled();
    } finally { writes.mockRestore(); reads.mockRestore(); }
  });
});

it.each([
  ["the WAL missing", "wal", false],
  ["the SHM missing", "shm", false],
  ["both side files present", null, false],
  ["a symlinked temp root (#2030)", null, true],
] as const)("reads a WAL catalog with %s without changing side files", async (_case, missing, symlinkedTemp) => {
  const { dir, transcript, dbPath } = agyDir("agy-wal-pair-");
  await abandonedWal(dbPath, `PRAGMA journal_mode=WAL; ${STEPS_DDL} INSERT INTO steps(idx) VALUES (0); PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO steps(idx) VALUES (1);`);
  if (missing !== null) rmSync(`${dbPath}-${missing}`);
  const before = [existsSync(`${dbPath}-wal`), existsSync(`${dbPath}-shm`)];
  expect(before).toEqual([missing !== "wal", missing !== "shm"]);
  const alias = join(dir, "tmp-link");
  if (symlinkedTemp) { mkdirSync(join(dir, "scratch")); fs.symlinkSync(join(dir, "scratch"), alias, "junction"); }
  const { exitCode, stdout, stderr } = await runBun(
    `import { agyCatalog } from ${JSON.stringify(new URL("./agy.ts", import.meta.url).href)}; console.log(JSON.stringify([...agyCatalog(${JSON.stringify(transcript)})]));`,
    symlinkedTemp ? { ...process.env, TMPDIR: alias, TEMP: alias, TMP: alias } : process.env,
  );
  expect([existsSync(`${dbPath}-wal`), existsSync(`${dbPath}-shm`), stderr, exitCode]).toEqual([...before, "", 0]);
  expect(JSON.parse(stdout)).toEqual(missing === null ? [0, 1] : [0]);
});

it("reads a two-day session's 68 MiB live WAL catalog", async () => {
  const big = agyDir("agy-wal-days-");
  await abandonedWal(big.dbPath, `PRAGMA journal_mode=WAL; CREATE TABLE steps(idx INTEGER PRIMARY KEY, status INTEGER NOT NULL DEFAULT 3, payload BLOB); ${blobRows(0, 48)} PRAGMA wal_checkpoint(TRUNCATE); ${blobRows(48, 68)}`);
  expect(fs.statSync(big.dbPath).size + fs.statSync(`${big.dbPath}-wal`).size).toBeGreaterThan(64 * 1024 * 1024);
  expect(agyCatalog(big.transcript).size).toBe(68);
});

it("reads a 34 MiB live WAL catalog and recopies only on changes or races", async () => {
  const { transcript, dbPath } = agyDir("agy-wal-large-");
  await abandonedWal(dbPath, `PRAGMA journal_mode=WAL; CREATE TABLE steps(idx INTEGER PRIMARY KEY, status INTEGER NOT NULL DEFAULT 3, payload BLOB); ${blobRows(0, 24)} PRAGMA wal_checkpoint(TRUNCATE); ${blobRows(24, 34)}`);
  expect(fs.statSync(dbPath).size + fs.statSync(`${dbPath}-wal`).size).toBeGreaterThan(32 * 1024 * 1024);

  const changed = () => Math.max(...[dbPath, `${dbPath}-wal`].flatMap((f) => [fs.statSync(f).mtimeMs, fs.statSync(f).ctimeMs]));
  let now = changed() + 100;
  const clock = spyOn(Date, "now").mockImplementation(() => now), writes = spyOn(fs, "writeFileSync");
  try {
    expect(agyCatalog(transcript).size).toBe(34);
    writes.mockClear(); expect(agyCatalog(transcript).size).toBe(34); expect(writes).toHaveBeenCalled();
    now += 2500; expect(agyCatalog(transcript).size).toBe(34);
    now += 60_000; writes.mockClear(); expect(agyCatalog(transcript).size).toBe(34); expect(writes).not.toHaveBeenCalled();
    await abandonedWal(dbPath, "INSERT INTO steps(idx, payload) VALUES (34, NULL);");
    now = changed() + 100; expect(agyCatalog(transcript).has(34)).toBe(true); expect(writes).toHaveBeenCalled();
    await abandonedWal(dbPath, "INSERT INTO steps(idx, payload) VALUES (35, NULL);");
    now = changed() + 2500; expect(agyCatalog(transcript).has(35)).toBe(true);
    writes.mockClear();
    expect(() => agyCatalog(transcript, () => { fs.renameSync(dbPath, `${dbPath}.old`); fs.copyFileSync(`${dbPath}.old`, dbPath); })).toThrow(AgyUnavailable);
    expect(writes).not.toHaveBeenCalled();
    fs.rmSync(dbPath); fs.renameSync(`${dbPath}.old`, dbPath);
    now = changed() + 2500; expect(agyCatalog(transcript).size).toBe(36);
    writes.mockClear();
    expect(() => agyCatalog(transcript, () => fs.truncateSync(dbPath, 0))).toThrow(AgyUnavailable);
    expect(writes).not.toHaveBeenCalled();
  } finally { writes.mockRestore(); clock.mockRestore(); }
});

it("parses skill invocations, envelopes, wakeups, task_result cards, tool pairing, final_answer, and media", () => {
  const skillTurns = parseAgyTranscript(readFileSync(new URL("./fixtures/skill-invocations/agy.jsonl", import.meta.url), "utf8"));
  expect(skillTurns.filter(({ role }) => role === "user").map(({ parts }) => parts)).toEqual([
    [{ kind: "text", text: "/probe-skill hello" }, { kind: "skill", skill: { name: "probe-skill", evidence: "instructions", status: "loaded" } }],
  ]);

  const rawContent = "<USER_REQUEST>\n/probe-skill hello\n</USER_REQUEST>\n<OTHER>raw</OTHER>";
  expect(parseAgyTranscript(step(0, "USER_INPUT", rawContent))[0]?.parts).toEqual([{ kind: "text", text: rawContent }]);

  const lateTool = parseAgyTranscript([
    step(0, "USER_INPUT", "Run it", {}, "2026-11-09T11:36:17Z"),
    step(1, "PLANNER_RESPONSE", "Done.", {}, "2026-11-09T11:36:25Z"),
    step(2, "SYSTEM_MESSAGE", "<SYSTEM_MESSAGE>note</SYSTEM_MESSAGE>", {}, "2026-11-09T11:39:00Z"),
    step(3, "GENERIC", "late tool output", {}, "2026-11-09T11:40:00Z"),
  ].join("\n"));
  expect(lateTool.map(({ role, end_ts, parts }) => ({ role, end_ts, kinds: parts.map((p) => p.kind) }))).toEqual([
    { role: "user", end_ts: undefined, kinds: ["text"] },
    { role: "assistant", end_ts: "2026-11-09T11:36:25Z", kinds: ["text", "tool"] },
  ]);

  const wakeupTurns = parseAgyTranscript([
    step(0, "USER_INPUT", "Run background job", {}, "2026-11-09T11:36:17Z"),
    step(1, "PLANNER_RESPONSE", "Starting job.", { tool_calls: [{ name: "run_command", args: { CommandLine: "run-job" } }] }, "2026-11-09T11:36:25Z"),
    step(2, "GENERIC", "Tool is running as a background task", {}, "2026-11-09T11:36:30Z"),
    step(3, "SYSTEM_MESSAGE", "<SYSTEM_MESSAGE>early notice</SYSTEM_MESSAGE>", {}, "2026-11-09T11:36:35Z"),
    step(4, "PLANNER_RESPONSE", "Waiting for it to finish.", {}, "2026-11-09T11:36:40Z"),
    step(5, "GENERIC", "late tool output", {}, "2026-11-09T11:36:45Z"),
    step(6, "SYSTEM_MESSAGE", "<SYSTEM_MESSAGE>task finished</SYSTEM_MESSAGE>", {}, "2026-11-09T13:09:40Z"),
    step(7, "PLANNER_RESPONSE", "Checking results.", { tool_calls: [{ name: "read_file", args: { AbsolutePath: "/out.log" } }] }, "2026-11-09T13:09:41Z"),
    step(8, "GENERIC", "ok", {}, "2026-11-09T13:09:50Z"),
    step(9, "PLANNER_RESPONSE", "All done.", {}, "2026-11-09T13:10:05Z"),
  ].join("\n"));
  expect(wakeupTurns.map(({ role, ts, end_ts, parts }) => ({ role, ts, end_ts, texts: parts.filter((p): p is Extract<typeof p, { kind: "text" }> => p.kind === "text").map((p) => p.text) }))).toEqual([
    { role: "user", ts: "2026-11-09T11:36:17Z", end_ts: undefined, texts: ["Run background job"] },
    { role: "assistant", ts: "2026-11-09T11:36:25Z", end_ts: "2026-11-09T11:36:40Z", texts: ["Starting job.", "Waiting for it to finish."] },
    { role: "assistant", ts: "2026-11-09T13:09:41Z", end_ts: "2026-11-09T13:10:05Z", texts: ["Checking results.", "All done."] },
  ]);

  const sid = "8bdcc0e6-168b-4e00-9cd7-11e6fc25a662", sub = "11111111-1111-4111-8111-111111111111";
  const taskTurns = parseAgyTranscript([
    step(0, "USER_INPUT", "Run checks", {}, "2026-11-09T11:00:00Z"),
    step(1, "PLANNER_RESPONSE", "", { tool_calls: [{ name: "run_command", args: { CommandLine: "bun test" } }, { name: "invoke_subagent", args: { Role: "Audit Docs", TypeName: "research", Model: "flash_lite" } }] }, "2026-11-09T11:00:01Z"),
    step(2, "GENERIC", `Tool is running as a background task with task id: ${sid}/task-2\nTask Description: bun test`, { status: "RUNNING" }, "2026-11-09T11:00:02Z"),
    step(3, "GENERIC", `Created the following subagent:\n{\n  "conversationId": "${sub}"\n}`, {}, "2026-11-09T11:00:03Z"),
    step(4, "PLANNER_RESPONSE", "Waiting for both.", {}, "2026-11-09T11:00:04Z"),
    step(5, "SYSTEM_MESSAGE", `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-09T11:00:12Z sender=${sid}/task-2 priority=MESSAGE_PRIORITY_HIGH content=Task id "${sid}/task-2" finished with result:\nCommand exited with code 0.\n\nCommand output:\nAll passed\n</SYSTEM_MESSAGE>`, {}, "2026-11-09T11:00:12Z"),
    step(6, "SYSTEM_MESSAGE", `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-09T11:00:18Z sender=system priority=MESSAGE_PRIORITY_HIGH content=Subagent ${sub} has gone idle. This was the subagent's most recent response: Docs look clean.\n</SYSTEM_MESSAGE>`, {}, "2026-11-09T11:00:18Z"),
    step(7, "PLANNER_RESPONSE", "Both finished cleanly.", {}, "2026-11-09T11:00:20Z"),
  ].join("\n"));
  expect(taskTurns.find((t) => t.parts.some((p) => p.kind === "task_result"))?.parts).toEqual([{
    kind: "task_result",
    tasks: [
      { id: `${sid}/task-2`, title: "bun test", agent: "command", model: null, status: "completed", duration_ms: 10_000, turns: null, tool_calls: null, tokens: null, result: "Command exited with code 0.\n\nCommand output:\nAll passed" },
      { id: sub, title: "Audit Docs", agent: "research", model: "flash_lite", status: "completed", duration_ms: 15_000, turns: null, tool_calls: null, tokens: null, result: "Docs look clean." },
    ],
  }]);

  const summaryTurns = parseAgyTranscript(step(1, "PLANNER_RESPONSE", "", {
    tool_calls: [
      { name: "ask_question", args: { questions: [{ question: "Which test runner?", options: ["(Recommended) Bun test", "Vitest"] }, { question: "Which targets?", is_multi_select: true, options: ["Desktop", "Mobile"] }] } },
      { name: "read_file", args: { Path: "/tmp/example.ts" } },
    ],
  }, null));
  expect(summaryTurns[0]?.parts[0]).toMatchObject({ kind: "tool", name: "ask_question", summary: "Which test runner? · Which targets?" });
  expect(summaryTurns[0]?.parts[1]).toMatchObject({ kind: "tool", name: "read_file", summary: "/tmp/example.ts" });

  const paired = parseAgyTranscript([
    step(0, "USER_INPUT", "check files"),
    step(1, "PLANNER_RESPONSE", "Reading.", { tool_calls: [{ name: "run_command", args: { CommandLine: "git status" } }, { name: "read_file", args: { Path: "/repo/a.ts" } }] }),
    step(2, "GENERIC", "clean"), step(3, "GENERIC", "export const a = 1;"), step(4, "PLANNER_RESPONSE", "All good."),
  ].join("\n"));
  expect(paired[1]?.parts.map((p) => p.kind === "tool" ? [p.name, p.summary, p.output] : p.kind === "text" ? p.text : p.kind)).toEqual(["Reading.", ["run_command", "git status", "clean"], ["read_file", "/repo/a.ts", "export const a = 1;"], "All good."]);
  const gapped = parseAgyTranscript([step(0, "USER_INPUT", "check gap"), step(1, "PLANNER_RESPONSE", "", { tool_calls: [{ name: "run_command", args: { CommandLine: "ls" } }] }), step(3, "GENERIC", "not step 2")].join("\n"));
  expect(gapped[1]?.parts.map((p) => p.kind === "tool" ? [p.name, p.summary, p.output] : p.kind)).toEqual([["run_command", "ls", ""], ["Tool output", "Step 3", "not step 2"]]);

  const toolEnd = parseAgyTranscript([
    step(0, "USER_INPUT", "build it", {}, "2026-11-22T10:00:00Z"),
    step(1, "PLANNER_RESPONSE", "", { tool_calls: [{ name: "run_command", args: { CommandLine: "make" } }] }, "2026-11-22T10:00:05Z"),
    step(2, "GENERIC", "built", {}, "2026-11-22T10:03:00Z"),
  ].join("\n"));
  expect(toolEnd[1]).toMatchObject({ role: "assistant", ts: "2026-11-22T10:00:05Z", end_ts: "2026-11-22T10:03:00Z" });
  expect(toolEnd[1]?.parts.map((p) => p.kind === "tool" ? [p.name, p.output] : p.kind)).toEqual([["run_command", "built"]]);

  const textPhases = (turn: ReturnType<typeof parseAgyTranscript>[number] | undefined) =>
    turn?.parts.filter((p): p is Extract<typeof p, { kind: "text" }> => p.kind === "text").map((p) => [p.text, p.phase]);
  expect(textPhases(parseAgyTranscript([
    step(0, "USER_INPUT", "check status", {}, "2026-11-22T10:00:00Z"),
    step(1, "PLANNER_RESPONSE", "Checking.", { tool_calls: [{ name: "run_command", args: { CommandLine: "git status" } }] }, "2026-11-22T10:00:02Z"),
    step(2, "GENERIC", "clean", {}, "2026-11-22T10:00:03Z"),
    step(3, "PLANNER_RESPONSE", "   ", {}, "2026-11-22T10:00:05Z"),
    step(4, "PLANNER_RESPONSE", "First draft.", {}, "2026-11-22T10:00:06Z"),
    step(5, "PLANNER_RESPONSE", "Clean working tree.", {}, "2026-11-22T10:00:08Z"),
  ].join("\n"))[1])).toEqual([["Checking.", undefined], ["   ", undefined], ["First draft.", undefined], ["Clean working tree.", "final_answer"]]);
  expect(textPhases(parseAgyTranscript([step(0, "USER_INPUT", "run job"), step(1, "PLANNER_RESPONSE", "Waiting."), step(2, "SYSTEM_MESSAGE", "<SYSTEM_MESSAGE>note</SYSTEM_MESSAGE>"), step(3, "GENERIC", "late tool output")].join("\n"))[1])).toEqual([["Waiting.", undefined]]);
  const woken = parseAgyTranscript([step(0, "USER_INPUT", "run background job"), step(1, "PLANNER_RESPONSE", "Started; waiting."), step(2, "SYSTEM_MESSAGE", "<SYSTEM_MESSAGE>finished</SYSTEM_MESSAGE>"), step(3, "PLANNER_RESPONSE", "Reading log.", { tool_calls: [{ name: "read_file", args: { Path: "/tmp/job.log" } }] })].join("\n"));
  expect([textPhases(woken[1]), textPhases(woken[2])]).toEqual([[["Started; waiting.", "final_answer"]], [["Reading log.", undefined]]]);
  expect(textPhases(parseAgyTranscript([step(0, "USER_INPUT", "check it"), step(1, "PLANNER_RESPONSE", "Draft."), step(2, "PLANNER_RESPONSE", "")].join("\n"))[1])).toEqual([["Draft.", undefined]]);
  const waking = parseAgyTranscript([step(0, "USER_INPUT", "set a timer"), step(1, "PLANNER_RESPONSE", "Timer set."), step(2, "SYSTEM_MESSAGE", "<SYSTEM_MESSAGE>\n[Message] sender=session/task-1 content=Timer expired\n</SYSTEM_MESSAGE>")].join("\n"));
  expect([waking.map((t) => t.role), textPhases(waking[1])]).toEqual([["user", "assistant"], [["Timer set.", undefined]]]);
  expect(textPhases(parseAgyTranscript([step(0, "USER_INPUT", "check status"), step(1, "PLANNER_RESPONSE", "Clean working tree.", {}, null)].join("\n"))[1])).toEqual([["Clean working tree.", undefined]]);

  const mediaTurns = parseAgyTranscript([
    step(0, "USER_INPUT", "inspect screenshot"),
    step(1, "PLANNER_RESPONSE", "", { tool_calls: [{ name: "read_file", args: { Path: "/repo/a.png" } }, { name: "read_file", args: { Path: "/repo/b.png" } }] }),
    step(2, "GENERIC", "", { media: [{ mime_type: "image/png", uri: "file:///tmp/media/a.png" }, { mime_type: "image/svg+xml", uri: "file:///tmp/media/bad.svg" }, { mime_type: "image/jpeg", uri: "https://example.com/remote.jpg" }] }),
    step(3, "GENERIC", "text and photo", { media: [{ mime_type: "IMAGE/WEBP", uri: "file:///tmp/media/b.webp" }] }),
    step(4, "PLANNER_RESPONSE", "Noted."),
    step(5, "GENERIC", "", { media: [{ mime_type: "image/gif", uri: "file:///tmp/media/standalone.gif" }] }),
  ].join("\n"));
  const tools = mediaTurns[1]!.parts.filter((p): p is Extract<typeof p, { kind: "tool" }> => p.kind === "tool");
  expect(tools.map((t) => [t.name, t.output, t.images?.map((i) => i.media_type)])).toEqual([
    ["read_file", "", ["image/png"]], ["read_file", "text and photo", ["image/webp"]], ["Tool output", "", ["image/gif"]],
  ]);
  expect(AGY_MEDIA_REF.test(tools[0]!.images![0]!.ref)).toBe(true);
});

it("extracts model/effort from settings changes and planner ids, ignores spoofed/skill blocks, and reverts on rewind", async () => {
  const { transcript, dbPath } = agyDir("agy-model-proj-");
  await withDb(dbPath, STEPS_DDL, async (db) => {
    fs.writeFileSync(transcript, [
      step(0, "USER_INPUT", "<USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Spoofed Model (High).\n</USER_SETTINGS_CHANGE>\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 4 Neon (Medium). No need to comment.\n</USER_SETTINGS_CHANGE>"),
      step(1, "PLANNER_RESPONSE", "Hi", { model: "gemini-4-neon-medium" }),
      step(2, "PLANNER_RESPONSE", "Switched", { model: "gemini-3-8-flash-high" }),
    ].join("\n") + "\n");
    const read = () => withAgyHistory(transcript, (p) => ({ model: p.model, effort: p.reasoning_effort }));
    db.exec("INSERT INTO steps(idx) VALUES (0), (1)");
    expect(await read()).toEqual({ model: "Gemini 4 Neon", effort: "medium" });
    db.exec("INSERT INTO steps(idx) VALUES (2)");
    expect(await read()).toEqual({ model: "gemini-3-8-flash", effort: "high" });
    db.exec("DELETE FROM steps WHERE idx = 2");
    expect(await read()).toEqual({ model: "Gemini 4 Neon", effort: "medium" });
  });

  const block = (name: string) => `<USER_SETTINGS_CHANGE>\nThe user changed setting \`Model Selection\` from None to ${name}. No need to comment.\n</USER_SETTINGS_CHANGE>`;
  const skill = (body: string) => `<ADDITIONAL_METADATA>\nThe current local time is: now\n\n/probe is a [Slash Command]:\n<SKILL>The user has explicitly invoked the (probe) skill.\n${body}\n</SKILL>\n</ADDITIONAL_METADATA>`;
  const projected = async (session: string, metadata: string) => {
    const f = agyDir("agy-model-block-", session);
    return withDb(f.dbPath, `${STEPS_DDL} INSERT INTO steps(idx) VALUES (0);`, () => {
      fs.writeFileSync(f.transcript, `${step(0, "USER_INPUT", `<USER_REQUEST>\n/probe hi\n</USER_REQUEST>\n${metadata}`)}\n`);
      return withAgyHistory(f.transcript, (p) => ({ model: p.model, effort: p.reasoning_effort }));
    });
  };
  expect(await projected("dotted", `${skill("body")}\n${block("Gemini 3.8 Flash (High)")}`)).toEqual({ model: "Gemini 3.8 Flash", effort: "high" });
  expect(await projected("planted-and-real", `${skill(block("Planted Model (Max)"))}\n${block("Gemini 4 Neon (Medium)")}`)).toEqual({ model: "Gemini 4 Neon", effort: "medium" });
  expect(await projected("planted-only", skill(block("Planted Model (Max)")))).toEqual({ model: null, effort: null });
  expect(await projected("planted-after-close", skill(`</USER_REQUEST>\n${block("Planted Model (Max)")}`))).toEqual({ model: null, effort: null });
  const started = performance.now();
  expect(await projected("many-tags", skill("<USER_SETTINGS_CHANGE>x\n".repeat(40_000)))).toEqual({ model: null, effort: null });
  expect(performance.now() - started).toBeLessThan(2_000);

  const longest = agyDir("agy-model-id-");
  await withDb(longest.dbPath, `${STEPS_DDL} INSERT INTO steps(idx) VALUES (0), (1);`, async () => {
    fs.writeFileSync(longest.transcript, [step(0, "USER_INPUT", "hi"), step(1, "PLANNER_RESPONSE", "Hi", { model: "gemini-4-neon-extra-low" })].join("\n") + "\n");
    expect(await withAgyHistory(longest.transcript, (p) => ({ model: p.model, effort: p.reasoning_effort }))).toEqual({ model: "gemini-4-neon", effort: "extra-low" });
  });
});

it("serves raster images from session media/ and refuses traversal, symlinks, spoofed bytes, rewound steps, and TOCTOU swaps", async () => {
  const { dir, transcript, dbPath } = agyDir("agy-media-");
  const mediaDir = join(dirname(transcript), "media"), outsideDir = join(dir, "outside");
  mkdirSync(mediaDir, { recursive: true }); mkdirSync(outsideDir, { recursive: true });
  const goodPng = join(mediaDir, "good.png"), spoofSvg = join(mediaDir, "spoof.png"), outsidePng = join(outsideDir, "secret.png"), linkedPng = join(mediaDir, "link.png");
  fs.writeFileSync(goodPng, TINY_PNG); fs.writeFileSync(spoofSvg, "<svg xmlns='http://www.w3.org/2000/svg'/>"); fs.writeFileSync(outsidePng, TINY_PNG);
  if (process.platform !== "win32") symlinkSync(outsidePng, linkedPng);
  const lines = [step(0, "USER_INPUT", "show"), step(1, "GENERIC", "", { media: [goodPng, spoofSvg, outsidePng, linkedPng].map((p) => ({ mime_type: "image/png", uri: pathToFileURL(p).href })) })];
  fs.writeFileSync(transcript, `${lines.join("\n")}\n`);

  await withDb(dbPath, `${STEPS_DDL} INSERT INTO steps(idx) VALUES (0), (1);`, async (db) => {
    const images = (parseAgyTranscript(lines.join("\n"))[1]!.parts[0] as Extract<ReturnType<typeof parseAgyTranscript>[number]["parts"][number], { kind: "tool" }>).images!;
    expect(images).toHaveLength(4);
    const served = await agyImage(transcript, images[0]!.ref);
    expect(served?.mediaType).toBe("image/png");
    expect(Buffer.from(served!.bytes)).toEqual(TINY_PNG);
    for (const ref of [images[1]!.ref, images[2]!.ref, ...(process.platform !== "win32" ? [images[3]!.ref] : []), "agy-media:1:0:wrongdigest12345", "not-a-ref"]) {
      expect(await agyImage(transcript, ref)).toBeNull();
    }
    if (process.platform !== "win32") {
      const movedMedia = join(dir, "moved-media");
      renameSync(mediaDir, movedMedia); symlinkSync(movedMedia, mediaDir, "dir");
      expect(await agyImage(transcript, images[0]!.ref)).toBeNull();
      rmSync(mediaDir); renameSync(movedMedia, mediaDir);
      expect((await agyImage(transcript, images[0]!.ref))?.mediaType).toBe("image/png");
      renameSync(dbPath, `${dbPath}.away`);
      try { expect((await agyImage(transcript, images[0]!.ref))?.mediaType).toBe("image/png"); } finally { renameSync(`${dbPath}.away`, dbPath); }
    }
    db.exec("DELETE FROM steps WHERE idx = 1");
    await withAgyHistory(transcript, () => null);
    expect(await agyImage(transcript, images[0]!.ref)).toBeNull();
  });

  if (process.platform === "win32") return;
  const swap = agyDir("agy-media-swap-");
  const swapMedia = join(dirname(swap.transcript), "media"), swapOut = join(swap.dir, "outside");
  mkdirSync(swapMedia, { recursive: true }); mkdirSync(swapOut, { recursive: true });
  fs.writeFileSync(join(swapMedia, "shot.png"), Buffer.concat([TINY_PNG, Buffer.from([1])]));
  fs.writeFileSync(join(swapOut, "shot.png"), Buffer.concat([TINY_PNG, Buffer.from([2])]));
  const swapLines = [step(0, "USER_INPUT", "show"), step(1, "GENERIC", "", { media: [{ mime_type: "image/png", uri: pathToFileURL(join(swapMedia, "shot.png")).href }] })];
  fs.writeFileSync(swap.transcript, `${swapLines.join("\n")}\n`);
  await withDb(swap.dbPath, `${STEPS_DDL} INSERT INTO steps(idx) VALUES (0), (1);`, async () => {
    const ref = (parseAgyTranscript(swapLines.join("\n"))[1]!.parts[0] as Extract<ReturnType<typeof parseAgyTranscript>[number]["parts"][number], { kind: "tool" }>).images![0]!.ref;
    const realOpen = fs.openSync, realRealpath = fs.realpathSync;
    let swapped = false, restored = false;
    const restore = () => { if (swapped && !restored) { restored = true; rmSync(swapMedia); renameSync(`${swapMedia}.real`, swapMedia); } };
    const open = spyOn(fs, "openSync").mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => {
      if (!swapped && String(file).startsWith(swapMedia)) { swapped = true; renameSync(swapMedia, `${swapMedia}.real`); symlinkSync(swapOut, swapMedia, "dir"); }
      return (realOpen as (...args: unknown[]) => number)(file, ...rest);
    }) as typeof fs.openSync);
    const rp = spyOn(fs, "realpathSync").mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => {
      if (String(file) === swapMedia) restore();
      return (realRealpath as (...args: unknown[]) => string)(file, ...rest);
    }) as typeof fs.realpathSync);
    try {
      const served = await agyImage(swap.transcript, ref);
      expect(swapped).toBe(true);
      expect(served === null ? null : served.bytes.at(-1)).not.toBe(2);
    } finally { open.mockRestore(); rp.mockRestore(); restore(); }
  });
});
