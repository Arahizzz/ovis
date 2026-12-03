import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm, open, symlink, rename } from "node:fs/promises";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { authorizeDshTranscript, completeDshFrames, isDshProcess, dshConversation as boundConversation, dshToolOutput as boundToolOutput, dshSessionsDirectory, forgetDshProcesses, projectDsh, resolveDshTranscript } from "./dsh.ts";
import { ConversationNotStarted, ConversationUnavailable, HistoryChanged, type ConversationPage } from "./conversation-shared.ts";
import * as processProbe from "./omp-process.ts";
import { processStartTicks } from "./omp-process.ts";
import { tempTracker } from "./server-test-helpers.ts";

const dirs = tempTracker("ovis-dsh-home-");
let home: string, memory: ReturnType<typeof spyOn<typeof processProbe, "ompProcessMemory">>;
const linuxTest = process.platform === "linux" ? test : test.skip;
const DSH_ARGV = ["node", "/usr/lib/node_modules/@deepseek-ai/dsh/lib/bin.js", "--profile", "tui"];
const id = "12345678-1234-1234-1234-123456789abc";
const header = { type: "session", version: 4, id, delegationDepth: 0 };
const event = (type: string, data: unknown, seq: number) => ({ type, data, seq, time: 1700000000000 + seq });
const message = (text: string) => ({ role: "user", source: { kind: "user" }, content: [{ type: "text", text }] });
const asst = (content: unknown[], seq: number) => event("assistant/message", { message: { role: "assistant", content } }, seq);
const log = (...rows: unknown[]) => [header, ...rows].map((r) => JSON.stringify(r)).join("\n") + "\n";
const zstdLog = (...rows: unknown[]) => Bun.zstdCompressSync(log(...rows));
const selfInfo = (argv = DSH_ARGV) => ({ foreground_processes: [{ pid: process.pid, argv }] });
const expectUnavailable = (p: Promise<unknown>) => expect(p).rejects.toBeInstanceOf(ConversationUnavailable);

beforeEach(async () => {
  home = dirs.make(); await mkdir(join(home, "sessions"));
  memory = spyOn(processProbe, "ompProcessMemory").mockResolvedValue({ argv: [], environ: [`HOME=${home}`, `DSH_HOME=${home}`] });
  forgetDshProcesses();
});
afterEach(() => { memory.mockRestore(); forgetDshProcesses(); dirs.cleanup(); });

async function binding(path: string) {
  const value = await authorizeDshTranscript(path, join(home, "sessions"));
  if (value === null) throw new ConversationUnavailable("fixture not authorized");
  return value;
}
const dshConversation = async (path: string, page?: ConversationPage) => boundConversation(await binding(path), page);
const dshToolOutput = async (path: string, ref: string) => boundToolOutput(await binding(path), ref);

async function fixture(run: (path: string) => Promise<void>) {
  const root = await mkdtemp(join(home, "sessions", "project-")), dir = join(root, id);
  await mkdir(dir);
  try { await run(join(dir, "session.v4.jsonl.zstd")); } finally { await rm(root, { recursive: true, force: true }); }
}

async function withLocks<T>(lockDirs: string[], fn: () => Promise<T> | T): Promise<T> {
  const locks = await Promise.all(lockDirs.map((d) => open(join(d, "session.lock"), "w")));
  try { return await fn(); } finally { await Promise.all(locks.map((l) => l.close())); }
}

async function expectUnavailableOnly(promise: Promise<unknown>) {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(ConversationUnavailable);
  expect(error).not.toBeInstanceOf(ConversationNotStarted);
}

async function withLockHolder<T>(lockPath: string, fn: (child: Bun.Subprocess) => Promise<T>, env?: Record<string, string>): Promise<T> {
  await writeFile(lockPath, "");
  const child = Bun.spawn([process.execPath, "-e", 'require("node:fs").openSync(process.argv[1], "r"); process.stdout.write("ready\\n"); setInterval(() => {}, 60000);', lockPath], { ...(env ? { env } : {}), stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const reader = child.stdout.getReader();
  try { expect(new TextDecoder().decode((await reader.read()).value)).toBe("ready\n"); return await fn(child); }
  finally { await reader.cancel(); reader.releaseLock(); child.kill(); await child.exited; }
}

describe("native dsh conversation", () => {
  linuxTest("shows an unwritten new process as empty but does not guess a resumed session", async () => {
    await expect(resolveDshTranscript(selfInfo(), 0n)).rejects.toBeInstanceOf(ConversationNotStarted);
    await expectUnavailableOnly(resolveDshTranscript(selfInfo([...DSH_ARGV, "--resume", "missing"]), 0n));
  });

  test("shows human messages, reasoning and tools without runtime instructions", () => {
    const p = projectDsh(log(
      event("user/message", message("hello"), 0), event("user/message", { ...message("hidden"), source: { kind: "agent-instructions" } }, 1),
      asst([{ type: "reasoning", text: "reason" }, { type: "text", text: "answer" }, { type: "tool-call", id: "t" }], 2),
      event("tool/call", { callId: "t", name: "shell", arguments: "{}" }, 3),
      event("tool/result", { message: { toolCallId: "t", content: [{ type: "text", text: "done" }] } }, 4),
      event("turn/end", { reason: { kind: "completed" } }, 5),
    ), "inode", id);
    expect([p.turns.length, JSON.stringify(p.turns).includes("hidden"), p.turns[1]!.parts.map((x) => x.kind)]).toEqual([2, false, ["thinking", "text", "tool"]]);
    expect(p.turns[1]!.parts[2]).toMatchObject({ state: "ok", output: "done" });
  });

  test("rejects unsupported versions, wrong sessions, missing sequences, and malformed events", () => {
    for (const [text, sessionId] of [
      [JSON.stringify({ ...header, version: 5 }) + "\n", undefined], [log(), "other"],
      [log(event("user/message", message("x"), 1)), undefined], [log(null), undefined],
      [log(event("user/message", { ...message("x"), content: [null] }, 0)), undefined],
    ] as const) expect(() => projectDsh(text, "x", sessionId)).toThrow(ConversationUnavailable);
  });

  test("reads concatenated compressed frames and ignores an incomplete final append", () => fixture(async (path) => {
    const first = zstdLog(event("user/message", message("hello"), 0)), second = Bun.zstdCompressSync(JSON.stringify(asst([{ type: "text", text: "answer" }], 1)) + "\n");
    const combined = Buffer.concat([first, second, second.subarray(0, 7)]);
    await writeFile(path, combined);
    expect([completeDshFrames(combined), (await dshConversation(path)).turns.length]).toEqual([first.length + second.length, 2]);
  }));

  test("rejects corrupt frames, oversized decompressed logs, and missing bound logs", () => fixture(async (path) => {
    expect(() => completeDshFrames(Buffer.from("not a frame"))).toThrow(ConversationUnavailable);
    await expectUnavailable(dshConversation(path));
    await writeFile(path, Bun.zstdCompressSync("x".repeat(16 * 1024 * 1024 + 1)));
    await expectUnavailable(dshConversation(path));
  }));

  test("pages history and rejects a cursor after an earlier message changes", () => fixture(async (path) => {
    const rows = Array.from({ length: 60 }, (_, i) => event("user/message", message(String(i)), i));
    await writeFile(path, zstdLog(...rows));
    const page = await dshConversation(path);
    expect([page.turns.length, page.cursor !== null, (await dshConversation(path, { before: page.cursor! })).turns.length]).toEqual([50, true, 10]);
    rows[0] = event("user/message", message("changed"), 0); await writeFile(path, zstdLog(...rows));
    await expect(dshConversation(path, { before: page.cursor! })).rejects.toBeInstanceOf(HistoryChanged);
  }));

  test("reads plain logs and waits for an unfinished JSONL line", () => fixture(async (compressed) => {
    const path = compressed.replace(".zstd", "");
    await writeFile(path, log(event("user/message", message("hello"), 0)) + "{unfinished");
    expect((await dshConversation(path)).turns).toHaveLength(1);
  }));

  test("keeps prior human turns across compaction and marks failed turns", () => {
    const p = projectDsh(log(event("user/message", message("original"), 0), event("user/message", { ...message("summary"), source: { kind: "compact-checkpoint" } }, 1), asst([{ type: "text", text: "partial" }], 2), event("turn/end", { reason: { kind: "cancelled" } }, 3)), "inode");
    expect([p.turns[0]!.role, p.turns[1]!.parts[0]!.kind]).toEqual(["user", "compact"]);
    expect(p.turns[1]!.parts.at(-1)).toMatchObject({ kind: "notice", text: expect.stringMatching(/\bcancelled\b/) });
  });

  linuxTest("rejects two held session locks instead of choosing one", () => fixture((first) => fixture(async (second) => {
    await writeFile(first, zstdLog()); await writeFile(second, zstdLog());
    await withLocks([join(first, ".."), join(second, "..")], () => expectUnavailable(resolveDshTranscript(selfInfo())));
  })));

  test("fetches long tool output by opaque reference", () => fixture(async (path) => {
    await writeFile(path, zstdLog(event("tool/call", { callId: "a", name: "shell", arguments: "{}" }, 0), event("tool/result", { message: { toolCallId: "a", content: [{ type: "text", text: "x".repeat(5000) }] } }, 1)));
    const part = (await dshConversation(path)).turns[0]!.parts[0]!;
    if (part.kind !== "tool") throw new Error("expected tool");
    expect(await dshToolOutput(path, part.output_ref!)).toHaveLength(5000);
  }));

  linuxTest("binds only an exact held lock", () => fixture(async (path) => {
    await writeFile(path, zstdLog());
    await withLocks([join(path, "..")], async () => {
      expect((await resolveDshTranscript(selfInfo())).path).toBe(path);
      expect((await boundConversation(await resolveDshTranscript(selfInfo()))).turns).toHaveLength(0);
      await expectUnavailable(resolveDshTranscript(selfInfo(["unrelated"])));
    });
    await expectUnavailable(resolveDshTranscript(selfInfo(), 0n));
  }));
});

linuxTest("resolves DSH_HOME like dsh-home-paths and refuses an unprovable relative home", () => {
  for (const [env, expected] of [
    [["HOME=/user"], "/user/.dsh/sessions"], [["HOME=/user", "DSH_HOME=   "], "/user/.dsh/sessions"],
    [["HOME=/user", "DSH_HOME=/work/dsh"], "/work/dsh/sessions"], [["HOME=/user", "DSH_HOME=~/work"], "/user/work/sessions"],
    [["HOME=/user", "DSH_HOME=~"], "/user/sessions"], [["HOME=/user", "DSH_HOME=relative"], null], [[], null],
  ] as const) expect(dshSessionsDirectory(env)).toBe(expected);
});

linuxTest("rejects a held lock outside the configured store, including sibling-prefix paths", async () => {
  const outside = join(home, "sessions-outside", id), path = join(outside, "session.v4.jsonl");
  await mkdir(outside, { recursive: true }); await writeFile(path, log());
  await withLocks([outside], async () => {
    expect(await authorizeDshTranscript(path, join(home, "sessions"))).toBeNull();
    await expectUnavailable(resolveDshTranscript(selfInfo()));
  });
});

linuxTest("rejects file and session-directory links out of the store, but accepts a linked store root", () => fixture(async (path) => {
  const outside = join(home, "outside", id), logPath = join(outside, "session.v4.jsonl.zstd"), link = join(home, "sessions", "linked-session"), store = join(home, "store-link");
  await mkdir(outside, { recursive: true }); await writeFile(logPath, zstdLog()); await symlink(logPath, path); await symlink(outside, link);
  expect([await authorizeDshTranscript(path, join(home, "sessions")), await authorizeDshTranscript(join(link, "session.v4.jsonl.zstd"), join(home, "sessions"))]).toEqual([null, null]);
  await rm(path); await writeFile(path, zstdLog()); await symlink(join(home, "sessions"), store);
  expect((await authorizeDshTranscript(path, store))?.path).toBe(path);
}));

test("rejects file replacement between binding and conversation or tool-output reads", () => fixture(async (path) => {
  await writeFile(path, zstdLog()); const original = await binding(path);
  await rename(path, path + ".old"); await writeFile(path, zstdLog());
  await expectUnavailable(boundConversation(original));
  await expectUnavailable(boundToolOutput(original, "ref"));
}));

linuxTest("uses the foreground process DSH_HOME instead of the bridge environment", () => fixture(async (path) => {
  await writeFile(path, zstdLog()); memory.mockRestore();
  await withLockHolder(join(path, "..", "session.lock"), async (child) => {
    expect((await resolveDshTranscript({ foreground_processes: [{ pid: child.pid, argv: DSH_ARGV }] })).path).toBe(path);
  }, { ...process.env, HOME: join(home, "another-home"), DSH_HOME: home });
}));

for (const compressed of [false, true]) linuxTest(`rejects a held ${compressed ? "compressed" : "plain"} log outside the sessions root`, async () => {
  const outside = join(home, "outside", id); await mkdir(outside, { recursive: true });
  await writeFile(join(outside, compressed ? "session.v4.jsonl.zstd" : "session.v4.jsonl"), compressed ? zstdLog() : log());
  await withLocks([outside], () => expectUnavailable(resolveDshTranscript(selfInfo())));
});

linuxTest("rejects a held log symlink escaping the sessions root", () => fixture(async (path) => {
  const outside = join(home, "outside.jsonl.zstd");
  await writeFile(outside, zstdLog()); await symlink(outside, path);
  await withLocks([join(path, "..")], () => expectUnavailable(resolveDshTranscript(selfInfo())));
}));

test("matches only a dsh launcher that boots a chat profile", () => {
  for (const argv of [
    ["node", "/home/user/.nvm/versions/node/v24/bin/dsh", "--profile", "dsh-tui"], ["node", "/usr/lib/node_modules/@deepseek-ai/dsh/lib/bin.js", "--profile", "tui"],
    ["node", "/usr/local/bin/dsh", "tui", "--resume", "1dacc7bc-68e8-4934-baec-ba181b8251f9"], ["node", "/usr/local/bin/dsh", "--profile", "headless", "--session-id", "session-1", "continue"],
    ["node", "/usr/local/bin/dsh", "--profile=tui"], ["/usr/bin/node", "/home/user/.dsh/profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui/lib/types/dsh-adapter/host-entry.js"],
  ]) expect(isDshProcess(argv)).toBe(true);
  for (const argv of [
    ["vim", "dsh"], ["node", "/srv/app/dsh", "--profile", "tui"], ["/srv/app/dsh", "--profile", "tui"], ["/usr/bin/dsh", "--profile", "tui"],
    ["/usr/bin/dsh", "-a", "uptime"], ["node", "server.js", "dsh"], ["node", "/srv/app/dsh-helper.js", "--profile", "tui"], ["node", "/usr/local/bin/dsh"],
    ["node", "/usr/local/bin/dsh", "plugin", "--profile", "tui", "add", "x"], ["node", "/usr/local/bin/dsh", "--profile", "tui", "--dump-config"],
    ["node", "/usr/local/bin/dsh", "--profile", "web"], ["node", "/usr/local/bin/dsh", "acp"], ["dsh", "-a", "-c", "uptime"], ["node", "/usr/local/bin/dsh-tui"],
    ["/usr/bin/node", "/home/user/.dsh/profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui/bin/dsh-tui.js"], ["node", "/srv/app/lib/host-entry.js"], [42, "/usr/local/bin/dsh", "--profile", "tui"],
  ]) expect(isDshProcess(argv)).toBe(false);
});

linuxTest("binds a headless session directory named session-<uuid>", async () => {
  const sessionId = `session-${id}`, dir = join(home, "sessions", "--workspace--", sessionId), path = join(dir, "session.v4.jsonl.zstd");
  await mkdir(dir, { recursive: true }); await writeFile(path, Bun.zstdCompressSync(JSON.stringify({ ...header, id: sessionId }) + "\n"));
  await withLocks([dir], async () => { expect((await resolveDshTranscript(selfInfo([...DSH_ARGV.slice(0, 3), "headless", "--session-id", sessionId, "next"]))).path).toBe(path); });
});

linuxTest("treats headless --session-id and dsh-tui's resume variable as explicit resumes, not a new empty chat", async () => {
  await expectUnavailableOnly(resolveDshTranscript(selfInfo([...DSH_ARGV.slice(0, 3), "headless", "--session-id", "session-x", "next"]), 0n));
  memory.mockResolvedValue({ argv: [], environ: [`HOME=${home}`, `DSH_HOME=${home}`, "DSH_TUI_RESUME_SESSION=1dacc7bc-68e8-4934-baec-ba181b8251f9"] });
  await expectUnavailableOnly(resolveDshTranscript(selfInfo([...DSH_ARGV.slice(0, 3), "dsh-tui"]), 0n));
  memory.mockResolvedValue({ argv: [], environ: [`HOME=${home}`, `DSH_HOME=${home}`, "DSH_TUI_RESUME_SESSION="] });
  await expect(resolveDshTranscript(selfInfo([...DSH_ARGV.slice(0, 3), "dsh-tui"]), 0n)).rejects.toBeInstanceOf(ConversationNotStarted);
});

for (const [name, file, exchanges] of [["headless", "dsh-headless-0.2.1-rc.5.jsonl", 3], ["dsh-tui", "dsh-tui-0.17.0-dsh-0.2.1-rc.5.jsonl", 2]] as const) {
  linuxTest(`reads a real ${name} session written as one zstd frame per append`, async () => {
    const rows = (await Bun.file(join(import.meta.dir, "fixtures", file)).text()).trimEnd().split("\n");
    const dir = join(home, "sessions", "--workspace--", JSON.parse(rows[0]!).id as string);
    await mkdir(dir, { recursive: true }); await writeFile(join(dir, "session.v4.jsonl.zstd"), Buffer.concat(rows.map((r) => Bun.zstdCompressSync(r + "\n"))));
    await withLocks([dir], async () => {
      const page = await boundConversation(await resolveDshTranscript(selfInfo()));
      expect([page.source, page.metadata, page.turns.map((t) => t.role)]).toEqual(["dsh-transcript", { model: "claude-haiku-4-5-20251001", reasoning_effort: null }, Array.from({ length: exchanges }, () => ["user", "assistant"] as const).flat()]);
      expect(JSON.stringify(page.turns)).not.toContain("elided");
      const tool = page.turns[1]!.parts.find((p) => p.kind === "tool");
      expect([tool?.kind === "tool" && tool.state, tool?.kind === "tool" && tool.output.includes("alpha")]).toEqual(["ok", true]);
      expect(page.turns[1]!.parts.at(-1)).toMatchObject({ kind: "text", phase: "final_answer" });
      expect(page.turns[3]!.parts.at(-1)).toMatchObject({ kind: "text", text: expect.stringContaining("alpha"), phase: "final_answer" });
    });
  });
}

linuxTest("rejects a held session whose log links to another session in the same store, or a preferred linked log over plain", () => fixture(async (path) => {
  const other = join(home, "sessions", "--workspace--", "87654321-4321-4321-4321-cba987654321");
  await mkdir(other, { recursive: true }); await writeFile(join(other, "session.v4.jsonl.zstd"), zstdLog()); await symlink(join(other, "session.v4.jsonl.zstd"), path);
  await withLocks([join(path, "..")], () => expectUnavailable(resolveDshTranscript(selfInfo())));
  await writeFile(path.replace(".zstd", ""), log(event("user/message", message("older-plain-A"), 0)));
  await withLocks([join(path, "..")], () => expectUnavailable(resolveDshTranscript(selfInfo())));
}));

linuxTest("falls back when two sessions are locked even if only one of them has a readable log", () => fixture(async (path) => {
  await writeFile(path, zstdLog());
  const empty = join(home, "sessions", "--workspace--", "87654321-4321-4321-4321-cba987654321"); await mkdir(empty, { recursive: true });
  await withLocks([join(path, ".."), empty], () => expectUnavailable(resolveDshTranscript(selfInfo())));
}));

linuxTest("does not show a new empty chat for a lock-free dsh before/at server birth or when server birth is unknown", async () => {
  await expectUnavailableOnly(resolveDshTranscript({ foreground_processes: [{ pid: process.ppid, argv: DSH_ARGV }] }));
  await expectUnavailableOnly(resolveDshTranscript(selfInfo(), BigInt(processStartTicks(process.pid)!)));
  await expectUnavailableOnly(resolveDshTranscript(selfInfo(), null));
});

test("shows a turn that failed before any reply, recorded no-balance errors, and user-aborted turns", async () => {
  const p = projectDsh(log(event("user/message", message("hello"), 0), event("turn/end", { turn: 1, reason: { kind: "error", error: { message: "429: rate limited" } } }, 1)), "inode");
  expect([p.turns.map((t) => t.role), p.turns[1]!.parts]).toEqual([["user", "assistant"], [{ kind: "text", text: "Error: 429: rate limited", failed: true }]]);
  const turns = projectDsh(await Bun.file(join(import.meta.dir, "fixtures", "dsh-tui-0.19.0-dsh-0.2.2-rc.1-error.jsonl")).text(), "inode").turns;
  const sent = turns.findIndex((t) => t.role === "user" && t.parts.some((x) => x.kind === "text" && x.text === "Reply with exactly: SHOULD-FAIL"));
  expect([turns[sent + 1]?.parts, turns[sent + 2]?.role]).toEqual([[{ kind: "text", failed: true, text: "Error: Insufficient Balance (request_id: ef4dff0b-9860-485e-bf1e-2adc49608099)" }], "user"]);
  const aborted = projectDsh(log(event("user/message", message("hello"), 0), asst([{ type: "text", text: "Working" }], 1), event("turn/end", { turn: 1, reason: { kind: "aborted" } }, 2)), "inode");
  expect(aborted.turns[1]!.parts.at(-1)).toEqual({ kind: "notice", source: "dsh-turn-end", text: "Turn ended: aborted" });
});

for (const failure of ["environ", "sessions", "descriptors", "birth", "final-birth", "gone", "changed-birth"] as const) {
  linuxTest(`does not choose a peer transcript when a recognized dsh has ${failure}`, () => fixture((first) => fixture(async (second) => {
    await writeFile(first, zstdLog()); await writeFile(second, zstdLog());
    await withLocks([join(first, "..")], () => withLockHolder(join(second, "..", "session.lock"), async (child) => {
      const nativeBirth = processProbe.processStartTicks, nativeReaddir = fs.readdir;
      let birthSpy: ReturnType<typeof spyOn<typeof processProbe, "processStartTicks">> | undefined, fdSpy: ReturnType<typeof spyOn<typeof fs, "readdir">> | undefined;
      try {
        const info = { foreground_processes: [{ pid: process.pid, argv: DSH_ARGV }, { pid: child.pid, argv: DSH_ARGV }] };
        await expectUnavailable(resolveDshTranscript(info));
        memory.mockImplementation(async (pid) => (pid === child.pid && failure === "environ" ? null : { argv: [], environ: pid === child.pid && failure === "sessions" ? ["DSH_HOME=relative"] : [`DSH_HOME=${home}`] }));
        if (failure === "descriptors") fdSpy = spyOn(fs, "readdir").mockImplementation(new Proxy(nativeReaddir, { apply: (t, r, args) => (args[0] === `/proc/${child.pid}/fd` ? Promise.reject(new Error("fixture unreadable fd list")) : Reflect.apply(t, r, args)) }));
        if (failure === "birth" || failure === "final-birth" || failure === "changed-birth") {
          let reads = 0;
          birthSpy = spyOn(processProbe, "processStartTicks").mockImplementation((pid) => {
            if (pid !== child.pid) return nativeBirth(pid);
            const start = nativeBirth(pid)!;
            if (failure === "birth") return null;
            return ++reads === 1 ? start : failure === "final-birth" ? null : String(BigInt(start) + 1n);
          });
        }
        if (failure === "gone") { child.kill(); await child.exited; }
        if (failure === "gone" || failure === "changed-birth") expect((await resolveDshTranscript(info)).path).toBe(first);
        else await expectUnavailableOnly(resolveDshTranscript(info));
      } finally { birthSpy?.mockRestore(); fdSpy?.mockRestore(); }
    }));
  })));
}
