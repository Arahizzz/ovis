import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { tempTracker, writeFiles } from "../shared/fs-test-helpers.ts";
import type { HerdrPane, SessionSnapshot } from "../shared/protocol.ts";
import { forgetTranscriptState, paneConversation, paneTranscript, toolOutput, transcriptPage } from "./conversation.ts";
import { ConversationUnavailable } from "./conversation-shared.ts";
import { FileBusyError, fileTask, setFilePoolOptions } from "./file-pool.ts";
import { runFileTask } from "./file-tasks.ts";
import * as herdr from "./herdr/client.ts";
import * as letta from "./letta.ts";
import * as lettaStore from "./letta-store.ts";

// Recorded from letta-code 0.34.27 in an isolated herdr session (local backend, herdr's Letta
// integration installed): two turns in the default conversation, then `/new` and two more.
const fixture = (name: string) => fs.readFileSync(join(import.meta.dir, "fixtures", "letta", name), "utf8");
const defaultLog = fixture("transcript-default-0.34.27.jsonl");
const newLog = fixture("transcript-conversation-0.34.27.jsonl");
const settingsAfterNew = fixture("settings.local-0.34.27.json");
const localConversation = fixture("local-conversation-0.34.27.json");
const parsedLocalConv = JSON.parse(localConversation) as Record<string, unknown>;
const AGENT = "agent-local-97f4bceb-2f0d-4a16-8b9f-abb2f3d4a72c";

const b64 = (s: string) => Buffer.from(s).toString("base64url");
const touch = (path: string, ms: number) => fs.utimesSync(path, ms / 1000, ms / 1000);
const settingsJson = (conversationId: string, agentId = AGENT) => JSON.stringify({ sessionsByServer: { local: { agentId, conversationId } } });
const convBody = (over: Record<string, unknown> = {}) => ({ ...parsedLocalConv, ...over });
const pane = (id: string, value: string | null, cwd: string): HerdrPane => ({
  pane_id: id, workspace_id: "w1", tab_id: "w1:t1", focused: false, cwd, foreground_cwd: cwd, agent: "letta", agent_status: "idle",
  ...(value === null ? {} : { agent_session: { agent: "letta", kind: "id", source: "herdr:letta", value } }),
} as HerdrPane);
/** One tool call's line, as Letta 0.34.27 writes it. */
const call = (id: string, resultText: string) =>
  `${JSON.stringify({ kind: "tool_call", name: "Bash", argsText: "{}", resultText, resultOk: true, captured_at: "2026-10-29T01:00:00.000Z", source_line_id: id })}\n`;

const temps = tempTracker("letta-");
let root: string;
const restores: { mockRestore(): void }[] = [];
const track = <T extends { mockRestore(): void }>(spy: T): T => (restores.push(spy), spy);
const withSpy = async <T>(spies: { mockRestore(): void } | { mockRestore(): void }[], fn: () => Promise<T> | T): Promise<T> => {
  const list = Array.isArray(spies) ? spies : [spies];
  try { return await fn(); } finally { for (const spy of list) spy.mockRestore(); }
};
const writeRel = (rel: string, content: string) => (writeFiles(root, { [rel]: content }), join(root, rel));
const writeJson = (path: string, body: unknown) => {
  fs.mkdirSync(join(path, ".."), { recursive: true });
  if (body !== null) fs.writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body));
  return path;
};
const swapDir = (a: string, b: string, tmp: string) => { fs.renameSync(a, tmp); fs.renameSync(b, a); };
const unswapDir = (a: string, b: string, tmp: string) => { fs.renameSync(a, b); fs.renameSync(tmp, a); };

type FspMethod = "open" | "stat" | "lstat" | "realpath";
function onFsp(method: FspMethod, match: (p: string) => boolean, around: (next: () => Promise<unknown>, p: string) => Promise<unknown>) {
  const real = fsp[method] as (...args: unknown[]) => Promise<unknown>;
  return spyOn(fsp, method).mockImplementation(((path: fs.PathLike, ...rest: unknown[]) => {
    const p = String(path), next = () => real(path, ...rest);
    return match(p) ? around(next, p) : next();
  }) as never);
}
const swapOnce = (method: FspMethod, match: (p: string) => boolean, before: () => void, after: () => void, onSwap: () => void) => {
  let done = false;
  return onFsp(method, (p) => !done && match(p), async (next) => {
    done = true; onSwap(); before();
    try { return await next(); } finally { after(); }
  });
};
const onRecordRead = (wrap: (read: (...args: unknown[]) => Promise<unknown>) => (...args: unknown[]) => Promise<unknown>) => {
  let hooked = false;
  return onFsp("open", (p) => !hooked && isRecordPath(p), async (next) => {
    const handle = (await next()) as fsp.FileHandle; hooked = true;
    return Object.assign(handle, { read: wrap(handle.read.bind(handle) as (...args: unknown[]) => Promise<unknown>) });
  });
};
const hangOn = (target: string) => onFsp("realpath", (p) => p === target, () => new Promise<string>(() => {}));
const withDeadline = async <T>(ms: number, fn: () => Promise<T>): Promise<T> => {
  const prev = lettaStore.peerClaimDeadline.ms;
  lettaStore.peerClaimDeadline.ms = ms;
  try { return await fn(); } finally { lettaStore.peerClaimDeadline.ms = prev; }
};
const isRecordPath = (p: string) => p.endsWith("settings.local.json");
const isLettaOrRecord = (p: string) => p.endsWith(".letta") || isRecordPath(p);

beforeEach(() => { root = temps.make(); });
afterEach(() => { for (const s of restores.splice(0)) s.mockRestore(); setFilePoolOptions(); temps.cleanup(); forgetTranscriptState(); });

const lettaPane = (path: string, store = join(root, "lc-local-backend")) => {
  const target = pane("w1:p1", "local-conv-1", root);
  const found = (at: string) => ({ path: at, session: "local-conv-1", agent: AGENT, conversation: "local-conv-1", store, startedAt: Date.now() });
  const resolution = track(spyOn(lettaStore, "resolveLettaTranscript").mockResolvedValue(found(path)));
  track(spyOn(herdr, "sessionSnapshot").mockResolvedValue({ panes: [target], agents: [], workspaces: [], tabs: [], layouts: [], version: "fixture", protocol: 22 } as never));
  track(spyOn(herdr, "paneProcessInfo").mockResolvedValue({ pane_id: target.pane_id, foreground_processes: [] } as never));
  track(spyOn(herdr, "herdrRpc").mockImplementation(async () => ({}) as never));
  return {
    id: target.pane_id, resolution, found,
    rebind: (at: string, after = 0) => {
      for (let i = 0; i < after; i++) resolution.mockResolvedValueOnce(found(path));
      resolution.mockResolvedValue(found(at));
    },
  };
};

describe("Letta transcript", () => {
  const writeLog = (content: string, name = "transcript.jsonl") => writeRel(name, content);
  const twoTranscripts = () => {
    const path = writeLog(call("Bash-1-1", "the old conversation"));
    return { path, other: writeLog(call("Bash-2-2", "the new conversation"), "other.jsonl"), own: lettaPane(path) };
  };

  test("reads the prompts, tool calls with their results and answers Letta 0.34.27 recorded", () => {
    const turns = letta.parseLettaTranscript(defaultLog);
    expect(turns.map((t) => t.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(turns[0]).toEqual({ role: "user", ts: "2026-10-29T01:53:05.293Z", parts: [{ kind: "text", text: "Use your shell tool to run: echo fixture-ok && ls. Then reply in one short sentence." }] });
    const [bash, answer] = turns[1]!.parts;
    expect(bash).toMatchObject({ kind: "tool", name: "Bash", input: '{"command":"echo fixture-ok && ls","description":"Run test command to check fixture and list files"}', output: "fixture-ok\n" });
    expect(bash).not.toHaveProperty("error");
    expect(answer).toEqual({ kind: "text", text: "I have successfully run the command and verified the environment." });
    expect(turns[3]!.parts[0]).toMatchObject({ kind: "tool", name: "Read", output: "1\talpha\n2\tbeta\n3\t" });
    expect(turns[3]!.end_ts).toBe("2026-10-29T01:55:05.021Z");
  });

  test("a call Letta recorded as failed is marked so", () => {
    const turns = letta.parseLettaTranscript(newLog);
    expect(turns.map((t) => t.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(turns[3]!.parts[0]).toMatchObject({ kind: "tool", name: "Bash", error: true, output: "Exit code: 1\ncat: missing-file.txt: No such file or directory\n" });
  });

  test("reasoning and errors keep their own kinds", () => {
    const line = (e: object) => `${JSON.stringify({ captured_at: "2026-10-29T01:00:00.000Z", source_line_id: "x", ...e })}\n`;
    expect(letta.parseLettaTranscript(line({ kind: "user", text: "hi" }) + line({ kind: "reasoning", text: "thinking" }) + line({ kind: "error", text: "rate limited" }))[1]!.parts)
      .toEqual([{ kind: "thinking", text: "thinking" }, { kind: "notice", text: "rate limited", source: "error" }]);
  });

  test("a transcript in a shape the reader does not know is refused, so the pane uses Terminal", () => {
    expect(() => letta.parseLettaTranscript(`${JSON.stringify({ kind: "summary", text: "x", captured_at: "t" })}\n`)).toThrow(letta.LettaUnavailable);
    expect(() => letta.parseLettaTranscript(`{"kind":"user"\n${defaultLog}`)).toThrow(letta.LettaUnavailable);
    // the last line can be one Letta is still writing
    expect(letta.parseLettaTranscript(`${defaultLog}{"kind":"user","te`)).toHaveLength(4);
    expect(() => transcriptPage("letta-transcript", writeLog(`${defaultLog}${JSON.stringify({ kind: "tool_call", name: 3, captured_at: "t" })}\n`))).toThrow(ConversationUnavailable);
  });

  test("pages at prompts and follows appends as a cold read does", () => {
    const path = writeLog(defaultLog), first = transcriptPage("letta-transcript", path);
    expect(first.turns).toHaveLength(4);
    expect(first.metadata).toEqual({ model: null, reasoning_effort: null });
    fs.appendFileSync(path, newLog);
    const live = transcriptPage("letta-transcript", path);
    expect(live.turns).toHaveLength(8);
    expect(live.history_id).toBe(first.history_id);
    forgetTranscriptState();
    expect(transcriptPage("letta-transcript", path).turns).toEqual(live.turns);
  });

  test("the whole output of a call is read by the ref its part carries", async () => {
    const long = "y".repeat(200_000), path = writeLog(`${JSON.stringify({ kind: "user", text: "go", captured_at: "2026-10-29T01:00:00.000Z", source_line_id: "user-1" })}\n${call("Bash-1-1", long)}`);
    expect(transcriptPage("letta-transcript", path).turns[1]!.parts[0]!).toMatchObject({ kind: "tool", output_ref: "Bash-1-1", output_size: long.length });
    expect(letta.lettaToolOutput(path, "Bash-1-1")).toBe(long);
    expect(letta.lettaToolOutput(path, "Bash-9-9")).toBeNull();
    expect(() => letta.lettaToolOutput(path, "Bash-1-1", Date.now() - 1)).toThrow(letta.LettaScanCut);
    expect(letta.lettaToolOutput(path, "Bash-1-1", Date.now() + 60_000)).toBe(long);
    // a link put where the transcript was is not followed
    const link = join(root, "linked.jsonl");
    fs.symlinkSync(path, link);
    expect(letta.lettaToolOutput(link, "Bash-1-1")).toBeNull();
    const own = lettaPane(path), foreign = `cp0123456789abcdef.Bash-1-1@1@2@${"0".repeat(32)}`;
    expect(await toolOutput(own.id, "Bash-1-1")).toBe(long);
    expect(await toolOutput(own.id, "Bash-9-9")).toBeNull();
    fs.appendFileSync(path, call(foreign, "never offered"));
    expect(letta.lettaToolOutput(path, foreign)).toBe("never offered");
    expect(await toolOutput(own.id, foreign)).toBeNull();
  });

  test("scans the transcript on a file thread, never on the server's, however long a line it holds (#3326)", async () => {
    const path = writeLog(`${call("Bash-0-0", "x".repeat(6 * 1024 * 1024))}${call("Bash-1-1", "the call's output")}`), own = lettaPane(path);
    let opened = 0;
    const { openSync } = fs;
    track(spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof fs.openSync>) => (args[0] === path && opened++, openSync(...args))) as typeof fs.openSync));
    expect(await toolOutput(own.id, "Bash-1-1")).toBe("the call's output");
    expect(await toolOutput(own.id, "Bash-0-0")).toBe(`${"x".repeat(2_000_000)}\n… trimmed`);
    expect(opened).toBe(0);
  });

  test("a line of many reads is joined once, not copied again at each read (#3326)", () => {
    const big = "x".repeat(8 * 1024 * 1024), path = writeLog(`${call("Bash-0-0", big)}${call("Bash-1-1", "after the long line")}`);
    let joined = 0;
    const { concat } = Buffer;
    track(spyOn(Buffer, "concat").mockImplementation(((list: readonly Uint8Array[], len?: number) => {
      for (const piece of list) joined += piece.length;
      return concat.call(Buffer, list, len);
    }) as typeof Buffer.concat));
    expect(letta.lettaToolOutput(path, "Bash-1-1")).toBe("after the long line");
    // each byte of the long line once: joining what was read so far again at every read copied 44 MiB here
    expect(joined).toBeLessThan(2 * fs.statSync(path).size);
    expect(letta.lettaToolOutput(path, "Bash-0-0")).toBe(big);
    // a last line Letta is still writing is not a call yet
    fs.writeFileSync(path, `${call("Bash-0-0", big)}${call("Bash-1-1", "unfinished").trimEnd()}`);
    expect(letta.lettaToolOutput(path, "Bash-1-1")).toBeNull();
    expect(letta.lettaToolOutput(path, "Bash-0-0")).toBe(big);
  });

  test("tells a scan cut by its time limit apart from one that read the transcript to its end", () => {
    const path = writeLog(`${call("Bash-0-0", "x".repeat(1024 * 1024))}${call("Bash-1-1", "past the first read")}`);
    let ticks = 0;
    track(spyOn(Date, "now").mockImplementation(() => ticks++));
    for (const ref of ["Bash-1-1", "Bash-9-9"]) { ticks = 0; expect(() => letta.lettaToolOutput(path, ref, 1)).toThrow(letta.LettaScanCut); }
    for (const [ref, limit, want] of [["Bash-1-1", 100, "past the first read"], ["Bash-9-9", 100, null]] as const) {
      ticks = 0; expect(letta.lettaToolOutput(path, ref, limit)).toBe(want);
    }
    fs.writeFileSync(path, call("Bash-1-1", "the only line"));
    ticks = 0; expect(letta.lettaToolOutput(path, "Bash-9-9", 1)).toBeNull();
  });

  test("a file thread reads only the file the lookup authorized, and cuts the output to the cap there", async () => {
    const long = "y".repeat(10_000), path = writeLog(call("Bash-1-1", long)), other = writeLog(call("Bash-1-1", "another conversation's output"), "other.jsonl");
    const auth = fs.statSync(path);
    for (const [file, ref, stat, cap, want] of [
      [path, "Bash-1-1", auth, 20_000, long],
      [path, "Bash-1-1", auth, 100, `${"y".repeat(100)}\n… trimmed`],
      [path, "Bash-9-9", auth, 100, null],
      // the path names another file than the one authorized: its thread reads none of it
      [path, "Bash-1-1", fs.statSync(other), 20_000, null],
      [other, "Bash-1-1", fs.statSync(other, { bigint: true }), 20_000, "another conversation's output"],
    ] as const) expect(await letta.lettaToolOutputOffThread(file, ref, stat, cap)).toBe(want);
  });

  test("serves no tool output from another transcript that a folder swap puts at the path around the lookup's open", async () => {
    const folder = join(root, "own"), elsewhere = join(root, "elsewhere"), away = join(root, "away");
    const path = writeRel("own/transcript.jsonl", call("Bash-1-1", "the pane's own output"));
    writeRel("elsewhere/transcript.jsonl", call("Bash-1-1", "FOREIGN SECRET OUTPUT"));
    const own = lettaPane(path);
    setFilePoolOptions({ inline: runFileTask });
    expect(await toolOutput(own.id, "Bash-1-1")).toBe("the pane's own output");
    // the path names the pane's own transcript when the lookup begins; its open meets the other folder
    let swaps = 0;
    const real = fs.openSync;
    track(spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
      if (args[0] !== path) return real(...args);
      swaps++; swapDir(folder, elsewhere, away);
      try { return real(...args); } finally { unswapDir(folder, elsewhere, away); }
    }) as typeof fs.openSync));
    expect(await toolOutput(own.id, "Bash-1-1")).toBeNull();
    expect(swaps).toBeGreaterThan(0);
  });

  test("answers no tool output for a pane bound to another conversation while its transcript was scanned", async () => {
    const { other, own } = twoTranscripts();
    expect(await toolOutput(own.id, "Bash-1-1")).toBe("the old conversation");
    own.rebind(other, 1);
    expect(await toolOutput(own.id, "Bash-1-1")).toBeNull();
  });

  test("refuses at once a pane another read saw bound to another conversation while its transcript was scanned", async () => {
    const { other, own } = twoTranscripts(), scan = letta.lettaToolOutputOffThread;
    const hold = Promise.withResolvers<void>(), began = Promise.withResolvers<void>();
    track(spyOn(letta, "lettaToolOutputOffThread").mockImplementation(async (...args: Parameters<typeof scan>) => (began.resolve(), await hold.promise, scan(...args))));
    const output = toolOutput(own.id, "Bash-1-1");
    await began.promise; own.rebind(other);
    expect((await paneTranscript(own.id)).path).toBe(other);
    const resolved = own.resolution.mock.calls.length;
    hold.resolve();
    expect(await output).toBeNull();
    expect(own.resolution.mock.calls.length).toBe(resolved);
  });

  test("refuses a pane another read saw bound to another conversation while it was resolved for the last time", async () => {
    const { path, other, own } = twoTranscripts();
    const last = Promise.withResolvers<ReturnType<typeof own.found>>(), began = Promise.withResolvers<void>();
    own.resolution.mockResolvedValueOnce(own.found(path)).mockImplementationOnce(() => (began.resolve(), last.promise));
    const output = toolOutput(own.id, "Bash-1-1");
    await began.promise; own.rebind(other);
    expect((await paneTranscript(own.id)).path).toBe(other);
    last.resolve(own.found(path));
    expect(await output).toBeNull();
    own.rebind(path);
    expect(await toolOutput(own.id, "Bash-1-1")).toBe("the old conversation");
  });

  test("answers busy, not missing, when no file thread is free to scan the transcript", async () => {
    const own = lettaPane(writeLog(call("Bash-1-1", "the call's output")));
    setFilePoolOptions({ workers: 0, waiting: 0 });
    await expect(toolOutput(own.id, "Bash-1-1")).rejects.toBeInstanceOf(FileBusyError);
    setFilePoolOptions();
    expect(await toolOutput(own.id, "Bash-1-1")).toBe("the call's output");
  });

  test("answers busy, not missing, when the scan ran out of time before the end of the transcript", async () => {
    const path = writeLog(call("Bash-1-1", "the call's output")), own = lettaPane(path), { dev, ino } = fs.statSync(path);
    expect(await fileTask({ op: "letta-output", path, ref: "Bash-1-1", file: { dev, ino }, max: 100, budgetMs: 0 })).toEqual({ cut: true });
    setFilePoolOptions({ inline: (t) => runFileTask(t.op === "letta-output" ? { ...t, budgetMs: 0 } : t) });
    for (const ref of ["Bash-1-1", "Bash-9-9"]) await expect(toolOutput(own.id, ref)).rejects.toBeInstanceOf(FileBusyError);
    setFilePoolOptions();
    expect(await toolOutput(own.id, "Bash-1-1")).toBe("the call's output");
    expect(await toolOutput(own.id, "Bash-9-9")).toBeNull();
  });

  test("a field the reader does not know falls back, and a ref the output route refuses is not offered", () => {
    const entry = (fields: object) => `${JSON.stringify({ kind: "tool_call", name: "Bash", argsText: "{}", captured_at: "2026-10-29T01:00:00.000Z", ...fields })}\n`;
    expect(() => letta.parseLettaTranscript(entry({ result: { text: "must not drop" } }))).toThrow(letta.LettaUnavailable);
    const [part] = letta.parseLettaTranscript(entry({ resultText: "z".repeat(10_000), source_line_id: "x".repeat(154) }))[0]!.parts;
    expect(part).toMatchObject({ kind: "tool" });
    expect(part).not.toHaveProperty("output_ref");
  });
});

describe("Letta conversation binding", () => {
  const opened = lettaStore.lettaOpenedSessions(settingsAfterNew)!, now = Date.now();
  const store = () => join(root, "store");
  const agentRecord = (body: unknown, base = store()) => writeJson(join(base, "agents", `${b64(AGENT)}.json`), body);
  const convRecord = (key: string, body: unknown, base = store()) => writeJson(join(base, "conversations", b64(key), "conversation.json"), body);
  const localOwner = (conv = "local-conv-1", agent = AGENT, base = store()) => lettaStore.lettaLocalOwner(base, agent, conv);
  const localSettings = (conv = "local-conv-1", agent = AGENT, base = store()) => lettaStore.lettaLocalSettings(base, agent, conv);
  const transcriptAt = (conv = "local-conv-1", base = join(root, ".letta", "transcripts")) => lettaStore.lettaTranscriptPath(base, AGENT, conv);
  const setup = (settings: string | null, at: number, started: number, env: Record<string, string> = {}, used = true): lettaStore.LettaProcess => {
    if (used) for (const conv of ["local-conv-1", "default"]) touch(writeJson(transcriptAt(conv), newLog), started + 5_000);
    const cwd = join(root, "proj"), file = writeJson(join(cwd, ".letta", "settings.local.json"), settings);
    if (settings !== null) touch(file, at);
    return { pid: 4242, cwd, startedAt: started, startedBy: started, identity: started, env: { HOME: root, ...env }, argv: ["letta"] };
  };
  const forPane = (owner: lettaStore.LettaProcess, reported: string | null = null, extra: HerdrPane[] = []) => {
    const t = pane("w1:p1", reported, owner.cwd);
    return lettaStore.lettaTranscriptFor(t, [t, ...extra], owner);
  };
  const peerSetup = (peerSettings: string | null = settingsAfterNew, decoyRel?: string) => {
    const owner = setup(settingsAfterNew, now - 60_000, now), other = join(root, "other"), lettaDir = join(other, ".letta"), record = writeJson(join(lettaDir, "settings.local.json"), peerSettings);
    const decoy = decoyRel ? writeRel(decoyRel, settingsJson("local-conv-9")) : "", silent = pane("w1:p1", null, owner.cwd), peer = pane("w2:p1", "local-conv-9", other);
    return { owner, other, lettaDir, record, decoy, silent, peer, check: (peers = [silent, peer]) => lettaStore.lettaTranscriptFor(silent, peers, owner) };
  };
  /** The ways this host reaches a peer's record: through /proc where Linux has it, and by its path, as macOS and Windows do. */
  const reaches = [...new Set([lettaStore.peerRecordReach.procFd, false])];
  const peerTest = (name: string, body: () => Promise<void>): void => {
    for (const procFd of reaches) test(procFd ? name : `${name} (no /proc)`, async () => {
      const was = lettaStore.peerRecordReach.procFd;
      lettaStore.peerRecordReach.procFd = procFd;
      try { await body(); } finally { lettaStore.peerRecordReach.procFd = was; }
    });
  };
  const withRun = async <T>(opts: { ready?: boolean; writeData?: boolean; peers?: Record<string, string> }, fn: (run: {
    project: string; config: string; transcript: string; child: ReturnType<typeof Bun.spawn>;
    spawn: (pwd?: string) => ReturnType<typeof Bun.spawn>; asked: () => number;
    setForeground: (next: { pid: number; cwd: string } | null) => void;
    trackProc: (p: ReturnType<typeof Bun.spawn>) => ReturnType<typeof Bun.spawn>;
  }) => Promise<T>): Promise<T> => {
    const { ready = true, writeData = true, peers = {} } = opts, project = join(root, "proj"), config = join(root, "config");
    for (const [dir, settings] of [[project, settingsAfterNew], ...Object.entries(peers)] as const) {
      touch(writeJson(join(dir, ".letta", "settings.local.json"), settings), (ready ? now : Date.now()) - 60_000);
    }
    const argv = [process.execPath, writeRel("bin/letta", `${ready ? 'process.stdout.write("ready\\n");\n' : ""}setInterval(() => {}, 60_000);\n`)];
    const spawn = (pwd = project) => Bun.spawn(argv, { env: { HOME: root, PWD: pwd, LETTA_CONFIG_DIR: config, PATH: process.env["PATH"] ?? "" }, cwd: project, ...(ready ? { stdout: "pipe" as const } : {}) });
    const child = spawn(), procs = [child];
    if (ready) await child.stdout!.getReader().read();
    const transcript = transcriptAt("local-conv-1", join(config, "transcripts"));
    if (writeData) { convRecord("conversation:local-conv-1", localConversation, join(config, "lc-local-backend")); touch(writeJson(transcript, newLog), Date.now() + 5_000); }
    let asked = 0, foreground: { pid: number; cwd: string } | null = { pid: child.pid, cwd: project };
    const info = spyOn(herdr, "paneProcessInfo").mockImplementation((async () => (asked++, { pane_id: "w1:p1", foreground_processes: foreground === null ? [] : [{ pid: foreground.pid, argv, cwd: foreground.cwd }] })) as never);
    try {
      return await fn({ project, config, transcript, child, spawn, asked: () => asked, setForeground: (n) => { foreground = n; }, trackProc: (p) => (procs.push(p), p) });
    } finally { info.mockRestore(); for (const p of procs) p.kill(); await Promise.all(procs.map((p) => p.exited)); }
  };

  test("reads herdr's report, Letta's record and a letta process as they were recorded", () => {
    expect(lettaStore.lettaSessionOf(pane("w1:p1", `default:${AGENT}`, root))).toEqual({ reported: `default:${AGENT}`, agent: AGENT, conversation: "default" });
    expect(lettaStore.lettaSessionOf(pane("w1:p1", "local-conv-1", root))).toEqual({ reported: "local-conv-1", agent: null, conversation: "local-conv-1" });
    expect(opened).toEqual([{ agent: AGENT, conversation: "local-conv-1" }]);
    for (const [argv, want] of [[["node", "/home/user/.npm-global/bin/letta", "-m", "openai-compatible/gemini-3.1-flash-lite"], true], [["letta"], true], [["node", "/srv/app.js"], false]] as [string[], boolean][]) {
      expect(lettaStore.isLettaProcess(argv)).toBe(want);
    }
    expect(lettaStore.parseEnviron("HOME=/h\0LETTA_CONFIG_DIR=/c=d\0")).toEqual({ HOME: "/h", LETTA_CONFIG_DIR: "/c=d" });
  });

  test.each([
    ["binds the conversation both name, taking its agent from Letta's record", "local-conv-1", [opened], { agent: AGENT, conversation: "local-conv-1" }],
    ["a report /new left behind binds nothing: herdr kept default while Letta moved to local-conv-1", `default:${AGENT}`, [opened], null],
    ["a conversation id two agents' records name, or no record names, binds nothing", "local-conv-1", [[...opened, { agent: "agent-local-other", conversation: "local-conv-1" }], [], [{ agent: AGENT, conversation: "local-conv-2" }]], null],
  ] as const)("%s", (_name, reported, recordSets, want) => {
    const session = lettaStore.lettaSessionOf(pane("w1:p1", reported, root))!;
    for (const records of recordSets) expect(lettaStore.lettaBinding(session, [...records])).toEqual(want);
  });

  test("reports of another source, agent or shape are not Letta's", () => {
    const base = pane("w1:p1", "local-conv-1", root);
    for (const agent_session of [
      { agent: "letta", kind: "id", source: "herdr:opencode", value: "local-conv-1" },
      { agent: "claude", kind: "id", source: "herdr:letta", value: "local-conv-1" },
      { agent: "letta", kind: "path", source: "herdr:letta", value: "local-conv-1" },
      ...["../../etc", "..", "default:..", "default:", "default"].map((value) => ({ agent: "letta", kind: "id", source: "herdr:letta", value })),
    ]) expect(lettaStore.lettaSessionOf({ ...base, agent_session } as HerdrPane)).toBeNull();
    expect(lettaStore.lettaSessionOf(pane("w1:p1", null, root))).toBeNull();
  });

  test("Letta's record speaks for the pane's process only when it is older than that process", async () => {
    // the process resumed the conversation the record names, so it wrote nothing
    expect(await forPane(setup(settingsAfterNew, now - 60_000, now), "local-conv-1")).toEqual({ path: transcriptAt(), session: "local-conv-1", agent: AGENT, conversation: "local-conv-1" });
    // a file system that keeps whole seconds (HFS+) or two (FAT) puts a write just after the start up to two seconds before it
    for (const at of [now - 1_999, now - 999, now, now + 1, now + 2_000, now + 600_000]) expect(await forPane(setup(settingsAfterNew, at, now), "local-conv-1")).toBeNull();
  });

  // herdr-core sends no report for Letta (hc 0.1.17, letta-code 0.34.44, old-desktop 2026-11-08), nor does herdr without its Letta integration
  test("without a report, Letta's record alone binds the one conversation it names, still only when older than the process", async () => {
    expect(await forPane(setup(settingsAfterNew, now - 60_000, now))).toEqual({ path: transcriptAt(), session: "local-conv-1", agent: AGENT, conversation: "local-conv-1" });
    expect(await forPane(setup(settingsJson("default"), now - 60_000, now))).toMatchObject({ session: `default:${AGENT}`, agent: AGENT, conversation: "default" });
    expect(await forPane(setup(settingsAfterNew, now + 1, now))).toBeNull();
    expect(await forPane(setup(JSON.stringify({ sessionsByServer: { local: { agentId: AGENT, conversationId: "local-conv-1" }, cloud: { agentId: "agent-x", conversationId: "conv-y" } } }), now - 60_000, now))).toBeNull();
    const owner = setup(settingsAfterNew, now - 60_000, now), other = { ...pane("w1:p1", null, owner.cwd), agent_session: { agent: "letta", kind: "path", source: "herdr:letta", value: "x" } } as HerdrPane;
    expect(await lettaStore.lettaTranscriptFor(other, [other], owner)).toBeNull();
  });

  test("without a report, the conversation must show this process's own use: a transcript written since it started", async () => {
    const owner = setup(settingsAfterNew, now - 60_000, now, {}, false), path = transcriptAt();
    expect(await forPane(owner)).toBeNull();
    writeJson(path, newLog);
    for (const ms of [now - 60_000, now - 1_000]) { touch(path, ms); expect(await forPane(owner)).toBeNull(); }
    touch(path, now + 5_000);
    expect((await forPane(owner))?.path).toBe(path);
  });

  test("without a report, a transcript between the start's lower bound and its real start is another letta's", async () => {
    const owner = { ...setup(settingsAfterNew, now - 60_000, now, {}, false), startedAt: now - 5_000, startedBy: now - 4_000 }, path = transcriptAt();
    touch(writeJson(path, newLog), now - 4_500);
    expect(await forPane(owner)).toBeNull();
    touch(path, now - 3_000);
    expect((await forPane(owner))?.path).toBe(path);
    expect(await forPane({ ...owner, startedBy: null })).toBeNull();
  });

  test("a pid whose live command line is not the letta herdr reported is someone else's: its start and environment are not read", async () => {
    expect(await lettaStore.paneLettaProcess("w1:p1", { pane_id: "w1:p1", foreground_processes: [{ pid: process.pid, name: "letta", argv: ["letta"], cwd: root }] } as never)).toBeNull();
  });

  test("without a report, a letta that picked its conversation itself, or saves none, binds nothing", async () => {
    const owner = setup(settingsAfterNew, now - 60_000, now), silent = pane("w1:p1", null, owner.cwd);
    const at = (argv: string[], env: Record<string, string> = {}) => lettaStore.lettaTranscriptFor(silent, [], { ...owner, argv, env: { ...owner.env, ...env } });
    // plain letta resumes the project's last conversation, the one its record names; the model, backend and tools change nothing of that
    for (const argv of [["node", "/x/.bin/letta"], ["letta", "--backend", "local", "-m", "openai-compatible/claude-haiku-4-5", "--toolset", "auto"]]) expect(await at(argv)).not.toBeNull();
    for (const argv of [["letta", "--new"], ["letta", "-r"], ["letta", "--resume"], ["letta", "--agent", "agent-x"], ["letta", "-n", "bob"], ["letta", "--conversation", "conv-b"], ["letta", "--new-agent"], ["letta", "--some-future-flag"]]) expect(await at(argv)).toBeNull();
    // Letta then writes no record of what it opened: whatever value it is given, and as a subagent
    for (const value of ["1", "0", ""]) expect(await at(["letta"], { LETTA_DISABLE_SESSION_PERSIST: value })).toBeNull();
    expect(await at(["letta"], { LETTA_CODE_AGENT_ROLE: "subagent" })).toBeNull();
  });

  test("without a report, another Letta pane that reports nothing binds nothing either: it may have moved from a folder with the same record", async () => {
    const owner = setup(settingsAfterNew, now - 60_000, now);
    expect(await forPane(owner)).not.toBeNull();
    expect(await forPane(owner, null, [pane("w2:p1", null, join(root, "elsewhere"))])).toBeNull();
    expect(await forPane(owner, null, [pane("w2:p1", "local-conv-7", join(root, "elsewhere"))])).not.toBeNull();
  });

  peerTest("without a report, a conversation another Letta pane's folder record also names binds nothing; with one, it binds", async () => {
    const { owner, lettaDir, record, silent, peer, check } = peerSetup();
    expect(await check([silent])).not.toBeNull();
    // a peer's report may be the first it made, before a /resume: its folder record still counts
    expect(await check()).toBeNull();
    // a record reached through a link is not read as that folder's: it binds nothing either
    const linked = join(root, "linked"), elsewhere = join(root, "wrapper-dir");
    fs.mkdirSync(linked); fs.mkdirSync(elsewhere); fs.symlinkSync(lettaDir, join(linked, ".letta"));
    expect(await check([silent, pane("w2:p1", "local-conv-9", linked)])).toBeNull();
    expect(await check([silent, { ...peer, foreground_cwd: elsewhere } as HerdrPane])).toBeNull();
    expect(await forPane(owner, "local-conv-1", [peer])).not.toBeNull();
    fs.writeFileSync(record, settingsJson("local-conv-9"));
    expect(await check()).not.toBeNull();
  });

  peerTest("another pane's folder record is read off the event loop, and only as the file that folder's own path names", async () => {
    const { other, lettaDir, check } = peerSetup(settingsAfterNew, "decoy/settings.local.json");
    let swapped = false;
    const swap = (p: unknown) => {
      if (!swapped && isRecordPath(String(p))) { swapped = true; fs.renameSync(lettaDir, join(root, "moved")); fs.symlinkSync(join(root, "decoy"), lettaDir); }
    };
    const sync: string[] = [], { openSync, realpathSync } = fs;
    await withSpy([
      spyOn(fs, "openSync").mockImplementation(((p: fs.PathLike, ...r: [never]) => (sync.push(String(p)), swap(p), openSync(p, ...r))) as typeof fs.openSync),
      spyOn(fs, "realpathSync").mockImplementation(((p: fs.PathLike) => (sync.push(String(p)), realpathSync(p))) as typeof fs.realpathSync),
      onFsp("open", isRecordPath, (next, p) => (swap(p), next())),
    ], async () => { expect(await check()).toBeNull(); });
    expect(swapped).toBe(true);
    expect(sync.filter((path) => path.includes(other))).toEqual([]);
  });

  const peerSwapCases: [string, string, (ctx: ReturnType<typeof peerSetup>, onSwap: () => void) => { spies: { mockRestore(): void }[]; cleanup?: () => void }][] = [
    ["a peer's .letta swapped for a decoy directory while its record is opened, and put back, is still not read as its own", "decoy/settings.local.json", ({ lettaDir }, onSwap) => {
      const decoyDir = join(root, "decoy"), moved = join(root, "moved");
      let linked = false;
      const restore = () => { if (linked) { linked = false; unswapDir(lettaDir, decoyDir, moved); } };
      return {
        spies: [
          onFsp("open", (p) => !linked && isLettaOrRecord(p), (next) => (onSwap(), linked = true, swapDir(lettaDir, decoyDir, moved), next())),
          onFsp("stat", isRecordPath, async (next) => { try { return await next(); } finally { restore(); } }),
        ], cleanup: restore,
      };
    }],
    ["a peer folder swapped for a link to a decoy while it is resolved, and put back before the record is read, still claims", "decoy/.letta/settings.local.json", ({ other }, onSwap) => ({
      spies: [swapOnce("realpath", (p) => p === other, () => { fs.renameSync(other, join(root, "moved")); fs.symlinkSync(join(root, "decoy"), other); }, () => { fs.rmSync(other); fs.renameSync(join(root, "moved"), other); }, onSwap)],
    })],
    ["a peer's .letta swapped for a decoy just as its record is opened, and put back at once, is still not read as its own", "decoy/settings.local.json", ({ lettaDir }, onSwap) => ({
      spies: [swapOnce("open", isLettaOrRecord, () => swapDir(lettaDir, join(root, "decoy"), join(root, "moved")), () => unswapDir(lettaDir, join(root, "decoy"), join(root, "moved")), onSwap)],
    })],
    ["a peer's record itself swapped for a decoy just as it is opened, and put back at once, is still not read as its own", "other/.letta/decoy.json", ({ lettaDir, record, decoy }, onSwap) => {
      const realCopy = join(lettaDir, "real.json");
      return { spies: [swapOnce("open", isRecordPath, () => swapDir(record, decoy, realCopy), () => unswapDir(record, decoy, realCopy), onSwap)] };
    }],
    ["a peer's record swapped for a decoy as it is opened, and gone from its path before it is checked, is still a claim", "other/.letta/decoy.json", ({ lettaDir, record, decoy }, onSwap) => {
      const realCopy = join(lettaDir, "real.json");
      return { spies: [swapOnce("open", isRecordPath, () => swapDir(record, decoy, realCopy), () => fs.renameSync(record, decoy), onSwap)], cleanup: () => fs.renameSync(realCopy, record) };
    }],
  ];
  for (const [name, decoyRel, hook] of peerSwapCases) {
    peerTest(name, async () => {
      const ctx = peerSetup(settingsAfterNew, decoyRel);
      expect(await ctx.check()).toBeNull();
      let swaps = 0;
      const { spies, cleanup } = hook(ctx, () => { swaps++; });
      try { await withSpy(spies, async () => { expect(await ctx.check()).toBeNull(); }); } finally { cleanup?.(); }
      expect(swaps).toBe(1);
    });
  }

  peerTest("a peer folder that cannot be resolved may hide a record, so it claims; one known to be gone claims nothing", async () => {
    const owner = setup(settingsAfterNew, now - 60_000, now), gonePath = join(root, "gone"), gone = pane("w2:p1", "local-conv-9", gonePath);
    // a folder that is not there has no record of its own; one that cannot be resolved may hide one
    expect(await forPane(owner, null, [gone])).not.toBeNull();
    for (const code of ["EACCES", "EIO"]) {
      await withSpy(onFsp("realpath", (p) => p === gonePath, () => Promise.reject(Object.assign(new Error(`${code}: cannot read the peer's folder`), { code }))),
        async () => { expect(await forPane(owner, null, [gone])).toBeNull(); });
    }
  });

  peerTest("a peer folder that never answers is taken for a claim, not waited on", async () => {
    const { other, check } = peerSetup(null);
    expect(await check()).not.toBeNull();
    // a peer folder on a mount that never answers: past the deadline its check is a claim, and the pane binds nothing
    await withDeadline(0, () => withSpy(hangOn(other), async () => { expect(await check()).toBeNull(); }));
  });

  test("a peer folder whose earlier check still waits past its deadline claims at once, starting no other check there", async () => {
    const owner = setup(settingsAfterNew, now - 60_000, now), away = join(root, "away");
    fs.mkdirSync(away);
    const target = pane("w1:p1", "local-conv-1", owner.cwd), peer = pane("w2:p1", "local-conv-9", away), answer = Promise.withResolvers<string>();
    let asked = 0;
    const prev = lettaStore.peerClaimDeadline.ms;
    // a mount that answers only when the test says so: each check left waiting would hold a slot of Bun's fs pool
    await withDeadline(0, () => withSpy(onFsp("realpath", (p) => p === away, () => (asked++, answer.promise)), async () => {
      expect(await lettaStore.lettaRecordOwned(target, [target, peer], owner)).toBe(false);
      expect(await lettaStore.lettaRecordOwned(target, [target, peer], owner)).toBe(false);
      expect(asked).toBe(1);
      answer.resolve(away);
      lettaStore.peerClaimDeadline.ms = prev;
      expect(await lettaStore.lettaRecordOwned(target, [target, peer], owner)).toBe(true);
      expect(asked).toBe(2);
    }));
  });

  peerTest("a peer record that is not a regular file, or is too large to read, claims", async () => {
    const { record, check } = peerSetup(null);
    expect(await check()).not.toBeNull();
    fs.mkdirSync(record); expect(await check()).toBeNull();
    fs.rmSync(record, { recursive: true }); fs.writeFileSync(record, " ".repeat(256 * 1024 + 1));
    expect(await check()).toBeNull();
  });

  peerTest("the pane's own record rewritten while a peer's record is read binds nothing", async () => {
    const { owner, check } = peerSetup(settingsJson("local-conv-9"));
    expect(await check()).not.toBeNull();
    const reached = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
    await withSpy(onFsp("open", isRecordPath, async (next) => (reached.resolve(), await gate.promise, next())), async () => {
      const result = check();
      await reached.promise;
      fs.writeFileSync(join(owner.cwd, ".letta", "settings.local.json"), settingsJson("local-conv-2"));
      gate.resolve();
      expect(await result).toBeNull();
    });
  });

  peerTest("a peer's .letta gone just as it is opened, or a file in its place, and back at once, is still a claim", async () => {
    const { lettaDir, check } = peerSetup();
    expect(await check()).toBeNull();
    for (const stand of ["nothing", "file"] as const) {
      let swaps = 0;
      await withSpy(swapOnce("open", isLettaOrRecord,
        () => { fs.renameSync(lettaDir, join(root, "moved")); if (stand === "file") fs.writeFileSync(lettaDir, ""); },
        () => { fs.rmSync(lettaDir, { force: true }); fs.renameSync(join(root, "moved"), lettaDir); },
        () => { swaps++; },
      ), async () => { expect(await check()).toBeNull(); });
      expect(swaps).toBe(1);
    }
    fs.rmSync(lettaDir, { recursive: true });
    expect(await check()).not.toBeNull();
  });

  peerTest("a peer's record rewritten in place while it is read is still a claim: a short read, a new size, a new mtime or new bytes alone", async () => {
    const { record, check } = peerSetup(null), written = now - 30_000;
    // the peer's Letta rewrites its record in place (same file) while it is read: what was read is not what it names now
    for (const [shape, preEmpty, after, delta] of [
      ["short", true, settingsJson("local-conv-1"), 0],
      ["size", false, `${settingsJson("local-conv-1")} `, 0],
      ["mtime", false, settingsJson("local-conv-1"), 1_000],
      ["bytes", false, settingsJson("local-conv-1"), 0],
    ] as const) {
      fs.writeFileSync(record, settingsJson(preEmpty ? "local-conv-1" : "local-conv-9")); touch(record, written);
      if (!preEmpty) expect(await check()).not.toBeNull();
      let rewritten = 0;
      await withSpy(onRecordRead((read) => async (...args) => {
        if (rewritten > 0) return read(...args);
        rewritten++;
        if (preEmpty) fs.writeFileSync(record, "");
        try { return await read(...args); } finally { fs.writeFileSync(record, after); touch(record, written + delta); }
      }), async () => { expect(await check()).toBeNull(); });
      expect([shape, rewritten]).toEqual([shape, 1]);
    }
  });

  peerTest("a peer record that does not read as one Letta writes claims: empty, cut short, malformed, another shape, or emptied mid-write", async () => {
    const { record, check } = peerSetup(settingsJson("local-conv-9"));
    expect(await check()).not.toBeNull();
    for (const text of ["", settingsJson("local-conv-1").slice(0, 40), "{not json", JSON.stringify({ sessionsByServer: { local: "local-conv-1" } })]) {
      fs.writeFileSync(record, text); expect([text, await check()]).toEqual([text, null]);
    }
    fs.writeFileSync(record, settingsJson("local-conv-9"));
    let emptied = 0;
    try {
      await withSpy(onFsp("open", (p) => emptied === 0 && isRecordPath(p), (next) => (emptied++, fs.writeFileSync(record, ""), next())),
        async () => { expect(await check()).toBeNull(); });
    } finally { fs.writeFileSync(record, settingsJson("local-conv-1")); }
    expect(emptied).toBe(1);
  });

  peerTest("a peer folder or .letta gone while it is resolved, and back before that failure is seen, is still a claim", async () => {
    const { other, lettaDir, check } = peerSetup();
    expect(await check()).toBeNull();
    for (const [stage, method, match, away] of [
      ["realpath", "realpath", (p: string) => p === other, other],
      ["folderChain", "lstat", (p: string) => p.endsWith(join("other", ".letta")), lettaDir],
    ] as [string, FspMethod, (p: string) => boolean, string][]) {
      let fails = 0;
      await withSpy(swapOnce(method, match, () => fs.renameSync(away, join(root, "moved")), () => fs.renameSync(join(root, "moved"), away), () => { fails++; }),
        async () => { expect(await check()).toBeNull(); });
      expect([stage, fails]).toEqual([stage, 1]);
    }
  });

  peerTest("a peer record that fails once it is open claims, as does a file standing where a peer folder should be", async () => {
    const { other, lettaDir, silent, check } = peerSetup(settingsJson("local-conv-9"));
    expect(await check()).not.toBeNull();
    let failed = 0;
    await withSpy(onRecordRead(() => async () => {
      failed++; fs.rmSync(lettaDir, { recursive: true });
      throw Object.assign(new Error("ENOENT: the record went away mid-read"), { code: "ENOENT" });
    }), async () => { expect(await check()).toBeNull(); });
    expect(failed).toBe(1);
    // a file where the peer's folder, or a folder above it, should be (ENOTDIR) is something there, not absence
    fs.rmSync(other, { recursive: true }); fs.writeFileSync(other, "");
    for (const cwd of [other, join(other, "sub")]) expect([cwd, await check([silent, pane("w2:p1", "local-conv-9", cwd)])]).toEqual([cwd, null]);
  });

  test("a record Letta cannot rewrite binds nothing: its switch would fail and leave the old one standing", async () => {
    const owner = setup(settingsAfterNew, now - 60_000, now);
    expect(await forPane(owner, "local-conv-1")).not.toBeNull();
    fs.chmodSync(join(owner.cwd, ".letta", "settings.local.json"), 0o444);
    expect(await forPane(owner, "local-conv-1")).toBeNull();
  });

  test("a letta process is bound only in the folder it started in, and never again once seen elsewhere", () => {
    const start = join(root, "project1"), other = join(root, "project2"), link1 = join(root, "link1");
    fs.mkdirSync(start); fs.mkdirSync(other); fs.symlinkSync(start, link1);
    const at = (pid: number, cwd: string, env: Record<string, string>, startedAt = now): lettaStore.LettaProcess =>
      ({ pid, cwd, startedAt, startedBy: startedAt, identity: now, env, argv: ["letta"] });
    for (const [args, want] of [
      [[101, start, { PWD: start }], true], [[102, start, { PWD: link1 }], true],
      [[103, start, {}], false], [[104, start, { PWD: "relative" }], false],
      [[105, other, { PWD: start }], false], [[105, start, { PWD: start }], false],
      // the lower bound read differently on its return (a stepped wall clock moves it on Linux): still the same process
      [[106, other, { PWD: start }], false], [[106, start, { PWD: start }, now - 1_000], false],
    ] as [Parameters<typeof at>, boolean][]) expect(lettaStore.lettaInStartFolder(at(...args))).toBe(want);
  });

  test("a closed peer of the same agent that reopened the pane's old conversation binds nothing", async () => {
    // A started on local-conv-1 (herdr keeps that report), switched to local-conv-2; B opened local-conv-1 and closed.
    const owner = setup(settingsJson("local-conv-1"), now + 4_000, now), backend = join(root, ".letta", "lc-local-backend");
    convRecord("conversation:local-conv-1", localConversation, backend);
    expect(localOwner("local-conv-1", AGENT, backend)).toBe(true);
    const a = pane("w1:p1", "local-conv-1", owner.cwd);
    expect(await lettaStore.lettaRecordOwned(a, [a], owner)).toBe(true);
    expect(await lettaStore.lettaTranscriptFor(a, [a], owner)).toBeNull();
  });

  test("a missing, malformed or partly unreadable project record binds nothing, whatever the global settings say", async () => {
    writeRel(".letta/settings.json", settingsAfterNew);
    for (const settings of [null, "{", "[]", JSON.stringify({ sessionsByServer: { a: { agentId: AGENT, conversationId: "local-conv-1" }, b: { agentId: 3 } } })]) {
      fs.rmSync(join(root, "proj"), { recursive: true, force: true });
      const owner = setup(settings, now - 60_000, now);
      expect(await lettaStore.lettaTranscriptFor(pane("w1:p1", "local-conv-1", owner.cwd), [], owner)).toBeNull();
    }
  });

  test("the transcript is where the pane's process keeps it, never where this server would", async () => {
    const own = setup(settingsAfterNew, now - 60_000, now, { LETTA_TRANSCRIPT_ROOT: join(root, "elsewhere") });
    expect((await forPane(own, "local-conv-1"))?.path).toBe(transcriptAt("local-conv-1", join(root, "elsewhere")));
    expect((await forPane({ ...own, env: { HOME: root, LETTA_CONFIG_DIR: join(root, "cfg") } }, "local-conv-1"))?.path).toBe(transcriptAt("local-conv-1", join(root, "cfg", "transcripts")));
    expect(await forPane({ ...own, env: { LETTA_TRANSCRIPT_ROOT: "relative" } }, "local-conv-1")).toBeNull();
    expect(await forPane({ ...own, env: {} }, "local-conv-1")).toBeNull();
    expect(await forPane(own, "local-conv-1", [pane("w2:p1", "local-conv-1", own.cwd)])).toBeNull();
  });

  test("the record speaks for nobody in the home folder, or while another pane runs Letta in the same folder", async () => {
    const owner = setup(settingsAfterNew, now - 60_000, now), target = pane("w1:p1", "local-conv-1", owner.cwd);
    fs.symlinkSync(owner.cwd, join(root, "link"));
    const peer = { ...pane("w2:p1", "default:agent-local-b", join(root, "link")), cwd: join(root, "elsewhere") } as HerdrPane;
    for (const [peers, proc, want] of [
      [[target], owner, true],
      // Letta with LETTA_CONFIG_DIR never rewrites ~/.letta/settings.local.json: an old one there is no record of this process
      [[target], { ...owner, cwd: root, env: { HOME: root, LETTA_CONFIG_DIR: join(root, "cfg") } }, false],
      [[target], { ...owner, cwd: root }, false], [[target], { ...owner, env: {} }, false],
      [[target, peer], owner, false], [[target, { ...peer, agent: "letta", agent_session: undefined } as HerdrPane], owner, false],
      [[target, { ...peer, agent: "claude", agent_session: undefined } as HerdrPane], owner, true],
      [[target, pane("w3:p1", "conv-x", root)], owner, true],
    ] as [HerdrPane[], lettaStore.LettaProcess, boolean][]) expect(await lettaStore.lettaRecordOwned(target, peers, proc)).toBe(want);
  });

  test("a local conversation binds only to the agent the process's own store names for it", () => {
    expect(localOwner()).toBe(false);
    const path = convRecord("conversation:local-conv-1", localConversation);
    expect(localOwner()).toBe(true);
    expect(localOwner("local-conv-1", "agent-local-b")).toBe(false);
    fs.writeFileSync(path, "{");
    expect(localOwner()).toBe(false);
    for (const conv of ["conv-0d9d5c5e-3c3a-4a51-9d0c-1f5f2c1b7a11", "default"]) expect(localOwner(conv)).toBe(true);
  });

  test("a local conversation's model and effort are its own, else its agent's, as Letta runs the turn", () => {
    // the shapes letta-code 0.34.31's local backend writes: an agent record, and a conversation
    // whose `model` / `model_settings` are set only once `/model` changes them in that conversation
    agentRecord({ id: AGENT, name: "Protos", model: "claude-mimosa/claude-opus-5-5", model_settings: { provider_type: "claude-mimosa", reasoning: { reasoning_effort: "high" }, context_window_limit: 1000000 } });
    expect(localSettings()).toBeNull();
    for (const [key, body, conv, want] of [
      ["conversation:local-conv-1", convBody(), "local-conv-1", { model: "claude-mimosa/claude-opus-5-5", reasoning_effort: "high" }],
      ["conversation:local-conv-1", convBody({ model: "claude-ing/claude-sonnet-5-5", model_settings: { provider_type: "claude-ing", reasoning: { reasoning_effort: "medium" }, reasoning_effort: "medium" } }), "local-conv-1", { model: "claude-ing/claude-sonnet-5-5", reasoning_effort: "medium" }],
      ["conversation:local-conv-1", convBody({ model_settings: { reasoning: { reasoning_effort: "low" } } }), "local-conv-1", { model: "claude-mimosa/claude-opus-5-5", reasoning_effort: "low" }],
      // Letta reads the nested effort first (reasoningForSettings): a top-level one beside it changes nothing
      ["conversation:local-conv-1", convBody({ model_settings: { reasoning_effort: "low" } }), "local-conv-1", { model: "claude-mimosa/claude-opus-5-5", reasoning_effort: "high" }],
      // the default conversation is keyed with its agent
      [`default:${AGENT}`, { id: "default", agent_id: AGENT }, "default", { model: "claude-mimosa/claude-opus-5-5", reasoning_effort: "high" }],
    ] as [string, Record<string, unknown>, string, { model: string; reasoning_effort: string }][]) {
      convRecord(key, body); expect(localSettings(conv)).toEqual(want);
    }
    // a cloud conversation's settings are on the server; a record of another agent or a broken one names nothing
    expect(localSettings("conv-0d9d5c5e-3c3a-4a51-9d0c-1f5f2c1b7a11")).toBeNull();
    expect(localSettings("local-conv-1", "agent-local-b")).toBeNull();
    fs.writeFileSync(convRecord("conversation:local-conv-1", null), "{");
    expect(localSettings()).toBeNull();
  });

  test("an Anthropic or Bedrock agent's effort is read from `effort`, where Letta writes it, before `reasoning_effort`", () => {
    // buildModelSettings in letta-code 0.34.23 for an anthropic/ handle
    agentRecord({ id: AGENT, model: "anthropic/claude-sonnet-4-5", model_settings: { provider_type: "anthropic", effort: "high" } });
    for (const body of [convBody(), convBody({ model_settings: { reasoning_effort: "low" } })]) {
      convRecord("conversation:local-conv-1", body);
      expect(localSettings()).toEqual({ model: "anthropic/claude-sonnet-4-5", reasoning_effort: "high" });
    }
  });

  test("a local conversation's settings come only from the record whose own id it is", () => {
    agentRecord({ id: AGENT, model: "base-model" });
    convRecord("conversation:local-conv-1", convBody({ id: "local-conv-9", model: "other" }));
    expect(localSettings()).toBeNull();
    convRecord("conversation:local-conv-1", convBody({ model: "own" }));
    expect(localSettings()).toEqual({ model: "own", reasoning_effort: null });
  });

  test("a store record reached through a link is not read", () => {
    fs.symlinkSync(writeRel("outside.json", JSON.stringify({ id: AGENT, model: "from-outside" })), agentRecord(null));
    const own = convRecord("conversation:local-conv-1", parsedLocalConv);
    expect(localSettings()).toBeNull();
    fs.rmSync(agentRecord(null));
    agentRecord({ id: AGENT, model: "base-model" });
    // the default conversation's record linked to another conversation's
    fs.symlinkSync(own, convRecord(`default:${AGENT}`, null));
    expect(localSettings("default")).toBeNull();
    fs.rmSync(own); fs.symlinkSync(writeRel("conversation.json", localConversation), own);
    expect(localOwner()).toBe(false);
    expect(localSettings()).toBeNull();
  });

  test.skipIf(process.platform === "win32")("a FIFO where Letta keeps a record is not waited on", () => {
    const own = convRecord("conversation:local-conv-1", parsedLocalConv), base = agentRecord(null);
    // a FIFO with no writer blocks a plain open: the reads run in a child, so a hang fails this test, not the run
    const probe = () => {
      const mod = JSON.stringify(join(import.meta.dir, "letta-store.ts"));
      const child = spawnSync(process.execPath, ["-e", `import { lettaLocalOwner, lettaLocalSettings } from ${mod}; console.log(JSON.stringify([lettaLocalOwner(${JSON.stringify(store())}, ${JSON.stringify(AGENT)}, "local-conv-1"), lettaLocalSettings(${JSON.stringify(store())}, ${JSON.stringify(AGENT)}, "local-conv-1")]));`], { encoding: "utf8", timeout: 5000 });
      expect(child.signal).toBeNull();
      return JSON.parse(child.stdout) as unknown;
    };
    expect(spawnSync("mkfifo", [base]).status).toBe(0);
    expect(probe()).toEqual([true, null]);
    fs.rmSync(own);
    expect(spawnSync("mkfifo", [own]).status).toBe(0);
    expect(probe()).toEqual([false, null]);
  }, 15_000);

  test("a Letta pane's chat shows the store's model and effort, and its ETag follows them with no append", async () => {
    const path = writeRel("transcript.jsonl", newLog);
    agentRecord({ id: AGENT, model: "anthropic/claude-sonnet-4-5", model_settings: { provider_type: "anthropic", effort: "high" } });
    const own = convRecord("conversation:local-conv-1", parsedLocalConv), { id } = lettaPane(path, store()), cached = transcriptPage("letta-transcript", path);
    const first = await paneConversation(id);
    expect(first.metadata).toMatchObject({ model: "anthropic/claude-sonnet-4-5", reasoning_effort: "high" });
    expect((await paneConversation(id)).version).toBe(first.version);
    // /model in the conversation writes its record, not the transcript
    convRecord("conversation:local-conv-1", convBody({ model: "anthropic/claude-opus-4-5", model_settings: { effort: "low" } }));
    const second = await paneConversation(id);
    expect(second.metadata).toMatchObject({ model: "anthropic/claude-opus-4-5", reasoning_effort: "low" });
    expect(second.version).not.toBe(first.version);
    expect(first.metadata).toMatchObject({ model: "anthropic/claude-sonnet-4-5", reasoning_effort: "high" });
    expect(cached.metadata).toMatchObject({ model: null, reasoning_effort: null });
    expect(transcriptPage("letta-transcript", path)).toEqual(cached);
    fs.writeFileSync(own, "{");
    const third = await paneConversation(id);
    expect(third.metadata).toMatchObject({ model: null, reasoning_effort: null });
    expect(new Set([first.version, second.version, third.version]).size).toBe(3);
  });

  test("only a regular file at the path Letta derives is read, never one reached through a link", () => {
    const transcripts = join(root, "transcripts"), path = transcriptAt("local-conv-1", transcripts);
    const held = () => lettaStore.lettaTranscriptHeld(path, transcripts);
    expect(held()).toBe(false);
    fs.mkdirSync(join(path, ".."), { recursive: true });
    fs.symlinkSync(writeRel("other.jsonl", defaultLog), path); expect(held()).toBe(false);
    fs.rmSync(path); fs.symlinkSync(join(root, "loop"), join(root, "loop")); fs.symlinkSync(join(root, "loop"), path);
    expect(held()).toBe(false);
    fs.rmSync(path); fs.writeFileSync(path, newLog); expect(held()).toBe(true);
    fs.rmSync(join(transcripts, AGENT), { recursive: true });
    writeRel("real/local-conv-1/transcript.jsonl", newLog);
    fs.symlinkSync(join(root, "real"), join(transcripts, AGENT));
    expect(held()).toBe(false);
  });

  peerTest("the pane's letta is asked again once the peer folders answer: exited or moved meanwhile, it binds nothing", async () => {
    const other = join(root, "other");
    await withRun({ peers: { [other]: settingsJson("local-conv-9") } }, async (run) => {
      const silent = pane("w1:p1", null, run.project), peer = pane("w2:p1", "local-conv-9", other);
      expect(await lettaStore.resolveLettaTranscript(silent, [silent, peer])).not.toBeNull();
      const during = async (next: { pid: number; cwd: string } | null) => {
        const reached = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
        let held = 0;
        run.setForeground({ pid: run.child.pid, cwd: run.project });
        return withSpy(onFsp("open", (p) => held === 0 && p.startsWith(other), async (fn) => (held++, reached.resolve(), await gate.promise, fn())), async () => {
          const resolving = lettaStore.resolveLettaTranscript(silent, [silent, peer]);
          await reached.promise; run.setForeground(next); gate.resolve();
          return resolving;
        });
      };
      expect(await during(null)).toBeNull();
      expect(await during({ pid: run.child.pid, cwd: other })).toBeNull();
    });
  });

  test("a peer folder whose path never resolves leaves the pane unbound once the deadline passes, not waiting on it", async () => {
    await withRun({}, async (run) => {
      const away = join(root, "away"), target = pane("w1:p1", "local-conv-1", run.project), peer = pane("w2:p1", "local-conv-9", away);
      fs.mkdirSync(away);
      expect(await lettaStore.resolveLettaTranscript(target, [target, peer])).not.toBeNull();
      // a peer folder on a mount that never answers: it may be this very folder, so past the deadline the record is not this pane's
      await withDeadline(0, () => withSpy(hangOn(away), async () => { expect(await lettaStore.resolveLettaTranscript(target, [target, peer])).toBeNull(); }));
    });
  });

  test("herdr is asked about the pane's letta again only when peer folders were waited on", async () => {
    await withRun({}, async (run) => {
      const silent = pane("w1:p1", null, run.project), other = join(root, "other");
      fs.mkdirSync(other);
      expect(await lettaStore.resolveLettaTranscript(silent, [silent])).not.toBeNull();
      expect(run.asked()).toBe(1);
      expect(await lettaStore.resolveLettaTranscript(silent, [silent, pane("w2:p1", "local-conv-9", other)])).not.toBeNull();
      expect(run.asked()).toBe(3);
    });
  });

  test("a bound pane reads the transcript its letta process keeps; without one, or unbound, it uses Terminal", async () => {
    await withRun({ ready: false, writeData: false }, async (run) => {
      // the same process after SetWorkingDirectory moved it from project1 into this project: its environment keeps project1
      fs.mkdirSync(join(root, "project1"));
      const movedIn = run.trackProc(run.spawn(join(root, "project1")));
      track(spyOn(herdr, "herdrRpc").mockImplementation(async () => ({}) as never));
      const resolve = (target: HerdrPane, peers = [target]) => paneTranscript(target.pane_id, undefined, { panes: peers } as SessionSnapshot);
      const expected = { source: "letta-transcript" as const, path: run.transcript, letta: { store: join(run.config, "lc-local-backend"), agent: AGENT, conversation: "local-conv-1" } };
      const bound = pane("w1:p1", "local-conv-1", run.project);
      await expect(resolve(bound)).rejects.toThrow("no_session_path");
      writeJson(run.transcript, newLog);
      await expect(resolve(bound)).rejects.toThrow("no_session_path");
      convRecord("conversation:local-conv-1", localConversation, join(run.config, "lc-local-backend"));
      expect(await resolve(bound)).toEqual(expected);
      await expect(resolve(pane("w1:p1", `default:${AGENT}`, run.project))).rejects.toThrow("no_session_path");
      // no report at all (herdr-core, or herdr without its Letta integration): Letta's record alone once transcript is provably newer
      touch(run.transcript, Date.now() + 2_000);
      expect(await resolve(pane("w1:p1", null, run.project))).toEqual(expected);
      // another pane running Letta in the folder writes the same record
      run.setForeground({ pid: movedIn.pid, cwd: run.project });
      await expect(resolve(bound)).rejects.toThrow("no_session_path");
      run.setForeground({ pid: run.child.pid, cwd: run.project });
      expect(await resolve(bound)).toEqual(expected);
      const away = join(root, "away"), sync: string[] = [], { realpathSync } = fs;
      fs.mkdirSync(away);
      await withSpy(spyOn(fs, "realpathSync").mockImplementation(((p: fs.PathLike, ...r: [never]) => (sync.push(String(p)), realpathSync(p, ...r))) as typeof fs.realpathSync), async () => {
        expect(await resolve(bound, [bound, pane("w3:p1", "conv-x", away)])).toMatchObject({ path: run.transcript });
      });
      expect(sync.filter((at) => at.startsWith(away))).toEqual([]);
      await expect(resolve(bound, [bound, pane("w2:p1", "default:agent-local-b", run.project)])).rejects.toThrow("no_session_path");
    });
  });
});
