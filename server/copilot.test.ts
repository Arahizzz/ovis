import { expect, it, spyOn } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copilotImage, parseCopilotTranscript } from "./copilot.ts";
import * as copilotStore from "./copilot-store.ts";
import { copilotProcessSession, copilotTranscriptFile as selectedTranscriptFile, copilotUnwrittenSession as selectedUnwrittenSession, heldSessions, readCopilotProcessSession } from "./copilot-store.ts";
import { ConversationUnavailable, forgetTranscriptState, HistoryChanged, paneConversation, readToldSessions, toolOutput, transcriptPage, transcriptToolOutput } from "./conversation.ts";
import { parseConversationMetadata } from "./conversation-metadata.ts";
import * as herdr from "./herdr/client.ts";
import * as omo from "./omo.ts";
import * as processStart from "./process-start.ts";
import * as processOwner from "./process-owner.ts";
import { withTempDir, writeFiles } from "./server-test-helpers.ts";
import type { SessionSnapshot } from "../shared/protocol.ts";

const linuxIt = it.skipIf(process.platform !== "linux");
const session = "12aa83d8-48bc-41f2-a498-7055c5c44a01";
const other = "12aa83d8-48bc-41f2-a498-7055c5c44a02";
const CLI_STARTED = "1970-01-01T00:00:00.104Z [INFO] CLI started\n";
const LATER_LINE = "1970-01-01T00:00:06.000Z [INFO] later output\n";
const line = (type: string, data: object, agentId?: string) =>
  JSON.stringify({ type, data, id: crypto.randomUUID(), timestamp: "2026-10-21T00:00:00Z", parentId: null, ...(agentId ? { agentId } : {}) }) + "\n";
const start = line("session.start", { sessionId: session, copilotVersion: "1.0.102-1" });
const prompt = (text: string) => line("user.message", { content: text, transformedContent: "model-only text", turnId: crypto.randomUUID() });
const answer = (text: string, phase = "final_answer") => line("assistant.message", { content: text, phase, model: "fixture-model", turnId: crypto.randomUUID() });
const copilotTranscriptFile = (id: unknown, ...args: Parameters<typeof copilotProcessSession>) =>
  selectedTranscriptFile(id, copilotProcessSession(...args));
const copilotUnwrittenSession = (...args: Parameters<typeof copilotProcessSession>) =>
  selectedUnwrittenSession(copilotProcessSession(...args), args[1]);
const register = (id: string, action = "Registering") => `2026-10-24T00:00:00.000Z [INFO] ${action} foreground session: ${id}\n`;
const pageOf = (path: string, opts?: Parameters<typeof transcriptPage>[2]) => transcriptPage("copilot-transcript", path, opts);
const outputOf = (path: string, ref: string) => transcriptToolOutput("copilot-transcript", path, ref);
const metaOf = (text: string) => parseConversationMetadata(text, "copilot-transcript");
const toolReq = (id: string, name = "shell", extra: Record<string, unknown> = {}) =>
  line("assistant.message", { toolRequests: [{ toolCallId: id, name, ...extra }] });
const toolDone = (id: string, content: string, success?: boolean) =>
  line("tool.execution_complete", { toolCallId: id, ...(success !== undefined ? { success } : {}), result: { content } });

type Scope = { defer(fn: () => void | Promise<void>): void; spy<T extends { mockRestore(): void }>(s: T): T };
async function withScope<T>(fn: (s: Scope) => Promise<T> | T): Promise<T> {
  const undo: (() => void | Promise<void>)[] = [];
  const scope: Scope = {
    defer: (f) => { undo.push(f); },
    spy: (s) => { undo.push(() => s.mockRestore()); return s; },
  };
  try { return await fn(scope); } finally { while (undo.length) await undo.pop()!(); }
}

function withTranscript<T>(prefix: string, fn: (path: string, dir: string) => Promise<T>): Promise<T>;
function withTranscript<T>(prefix: string, fn: (path: string, dir: string) => T): T;
function withTranscript<T>(prefix: string, fn: (path: string, dir: string) => T | Promise<T>): T | Promise<T> {
  return withTempDir(prefix, (dir) => {
    let isAsync = false;
    try {
      const res = fn(join(dir, "events.jsonl"), dir);
      if (res instanceof Promise) { isAsync = true; return res.finally(() => forgetTranscriptState()); }
      return res;
    } finally { if (!isAsync) forgetTranscriptState(); }
  });
}

async function logFixture(held: readonly string[]) {
  const root = mkdtempSync(join(tmpdir(), "copilot-log-"));
  for (const id of [session, other]) mkdirSync(join(root, "session-state", id), { recursive: true });
  mkdirSync(join(root, "logs"));
  const child = Bun.spawn(["node", "-e", `
    const {openSync, closeSync} = require("node:fs");
    const root = process.argv[1];
    const log = root + "/logs/process-100-" + process.pid + ".log";
    for (const id of process.argv.slice(2)) openSync(root + "/session-state/" + id + "/inuse." + process.pid + ".hold", "w");
    let fd = openSync(log, "w");
    console.log("ready");
    require("node:readline").createInterface({input: process.stdin}).on("line", (command) => {
      if (command === "close") closeSync(fd);
      else if (command === "open") fd = openSync(log, "a");
      else if (command === "extra") openSync(root + "/logs/process-200-" + process.pid + ".log", "w");
      else if (command === "reread") openSync(log, "r");
      else throw new Error("unexpected fixture command: " + command);
      console.log("ok");
    });
  `, root, ...held], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  const reader = child.stdout.getReader();
  const close = async () => { child.kill(); await child.exited; rmSync(root, { recursive: true, force: true }); };
  try { expect(new TextDecoder().decode((await reader.read()).value)).toContain("ready"); } catch (error) { await close(); throw error; }
  const environment = [`COPILOT_HOME=${root}`];
  const pid = child.pid;
  const log = join(root, "logs", `process-100-${pid}.log`);
  const copy = (index: number) => log.replace(/\.log$/, `.${index}.log`);
  const moveUp = (max = 3) => { for (let i = max; i >= 1; i--) if (fs.existsSync(copy(i))) fs.renameSync(copy(i), copy(i + 1)); };
  return {
    root, environment, pid, log, copy, moveUp, close,
    transcriptPath: (id = session) => join(root, "session-state", id, "events.jsonl"),
    append: (text: string) => appendFileSync(log, text),
    rewrite: (text: string) => writeFileSync(log, text),
    truncate: (len = 0) => fs.truncateSync(log, len),
    binding: () => { const selected = copilotProcessSession(environment, ["copilot"], pid); return selected?.logged ? selected : null; },
    proc: (mode?: Parameters<typeof copilotProcessSession>[3], argv = ["copilot"]) => copilotProcessSession(environment, argv, pid, mode),
    read: (mode?: Parameters<typeof readCopilotProcessSession>[3], argv = ["copilot"]) => readCopilotProcessSession(environment, argv, pid, mode),
    file: (reported: unknown, argv = ["copilot"]) => copilotTranscriptFile(reported, environment, argv, pid),
    rotate: (max = 3, copyMode: "copy" | "write" = "copy") => {
      moveUp(max);
      if (copyMode === "copy") fs.copyFileSync(log, copy(1)); else writeFileSync(copy(1), readFileSync(log));
      fs.truncateSync(log, 0);
    },
    stageCopy: (index = 1) => {
      writeFileSync(`${copy(index)}.rotation-staging`, readFileSync(log));
      fs.renameSync(`${copy(index)}.rotation-staging`, copy(index));
      fs.truncateSync(log, 0);
    },
    touch: (deltaMs: number, setAtime = false) => {
      const stat = statSync(log);
      const next = new Date(stat.mtimeMs + deltaMs);
      fs.utimesSync(log, setAtime ? next : stat.atime, next);
    },
    command: async (value: string) => {
      child.stdin.write(`${value}\n`);
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("ok");
    },
  };
}
type LogFixture = Awaited<ReturnType<typeof logFixture>>;

const withLogFixture = (held: readonly string[], fn: (f: LogFixture, s: Scope) => Promise<void> | void) =>
  withScope(async (s) => {
    const f = await logFixture(held);
    s.defer(() => f.close());
    await fn(f, s);
  });

// --- Shared fs spy helpers ---

function spyFstatFor(file: string, patch: (stat: fs.Stats | fs.BigIntStats, id: fs.BigIntStats) => void) {
  const id = fs.statSync(file, { bigint: true });
  const realFstat = fs.fstatSync;
  return spyOn(fs, "fstatSync").mockImplementation(((fd: number, options?: fs.StatOptions) => {
    const stat = realFstat(fd, options);
    if (BigInt(stat.dev) === id.dev && BigInt(stat.ino) === id.ino) patch(stat, id);
    return stat;
  }) as typeof fs.fstatSync);
}

const foreignOwner = (file: string) =>
  spyFstatFor(file, (stat) => Object.assign(stat, { uid: typeof stat.uid === "bigint" ? stat.uid + 1n : stat.uid + 1 }));

/** Reports every later change to `file` with the times it has now (simulating coarse file timestamps). */
const oneFileClockTick = (file: string) =>
  spyFstatFor(file, (stat, now) => Object.assign(stat, typeof stat.mtimeMs === "bigint"
    ? { mtimeMs: now.mtimeMs, ctimeMs: now.ctimeMs, mtimeNs: now.mtimeNs, ctimeNs: now.ctimeNs }
    : { mtimeMs: Number(now.mtimeMs), ctimeMs: Number(now.ctimeMs) }));

const fixedLogTimestamps = (log: string, mtime: number, ctime = mtime) =>
  spyFstatFor(log, (stat) => Object.assign(stat, {
    mtimeNs: BigInt(mtime) * 1_000_000n, ctimeNs: BigInt(ctime) * 1_000_000n,
    mtimeMs: BigInt(mtime), ctimeMs: BigInt(ctime), mtime: new Date(mtime), ctime: new Date(ctime),
  }));

function freezeLogClock(s: Scope, log: string, mtimeOffset: number, ctimeOffset = mtimeOffset) {
  const now = Date.now();
  const clock = s.spy(spyOn(Date, "now").mockReturnValue(now));
  s.spy(fixedLogTimestamps(log, now + mtimeOffset, now + ctimeOffset));
  return { now, clock };
}

function spyReadSync(onRead: (info: { fd: number; count: number; length?: number; position?: fs.ReadPosition | null; before?: boolean }) => void, before = false) {
  const realRead = fs.readSync;
  return spyOn(fs, "readSync").mockImplementation(((fd: number, buffer: NodeJS.ArrayBufferView, offset?: number | fs.ReadSyncOptions, length?: number, position?: fs.ReadPosition | null) => {
    const pos = typeof offset === "number" ? (position ?? null) : (offset?.position ?? null);
    const len = typeof offset === "number" ? length : offset?.length;
    if (before) onRead({ fd, count: 0, length: len, position: pos, before: true });
    const count = typeof offset === "number" ? realRead(fd, buffer, offset, length!, position ?? null) : realRead(fd, buffer, offset);
    if (!before) onRead({ fd, count, length: len, position: pos });
    return count;
  }) as typeof fs.readSync);
}

const spyLogRead = (log: string, onRead: (position: fs.ReadPosition | null) => void, realLink = fs.readlinkSync) =>
  spyReadSync(({ fd, position }) => { if (realLink(`/proc/self/fd/${fd}`) === log) onRead(position ?? null); });

function spyReadlink(fn: (path: string, target: string | Buffer<ArrayBuffer>) => string | Buffer<ArrayBuffer> | void) {
  const realLink = fs.readlinkSync;
  return spyOn(fs, "readlinkSync").mockImplementation(((path: fs.PathLike, options?: fs.EncodingOption | fs.BufferEncodingOption) => {
    const encoding = typeof options === "object" ? options?.encoding : options;
    const target = encoding === "buffer" ? realLink(path, "buffer") : realLink(path, encoding);
    return fn(String(path), target) ?? target;
  }) as typeof fs.readlinkSync);
}

function spyStatFail(log: string, shouldFail: () => boolean, code: string) {
  const realStat = fs.statSync;
  return spyOn(fs, "statSync").mockImplementation(((path: fs.PathLike, options?: fs.StatOptions) => {
    if (shouldFail() && path === log) throw Object.assign(new Error("fixture temporary stat failure"), { code });
    const stat = realStat(path, options);
    if (!stat) throw new Error("fixture stat unexpectedly missing");
    return stat;
  }) as typeof fs.statSync);
}

// --- Pane conversation test environments ---

async function withSelfPaneEnv(
  prefix: string,
  opts: { panes?: string[]; sessions?: Record<string, string>; rpc?: "herdr" | "omo"; onPaneInfo?: (paneId: string) => Promise<{ pane_id: string; foreground_processes: { pid: number; name: string; argv: string[] }[] }> },
  fn: (ctx: {
    s: Scope; root: string; log: string; transcript: (id?: string) => string;
    snapshots: ReturnType<typeof spyOn<typeof herdr, "sessionSnapshot">>;
    info: ReturnType<typeof spyOn<typeof herdr, "paneProcessInfo">>;
  }) => Promise<void>,
) {
  await withScope(async (s) => {
    const root = mkdtempSync(join(tmpdir(), prefix));
    s.defer(() => { forgetTranscriptState(); rmSync(root, { recursive: true, force: true }); });
    const files: Record<string, string> = {};
    for (const [id, content] of Object.entries(opts.sessions ?? { [session]: start + prompt("first") + answer("one") })) {
      files[`session-state/${id}/events.jsonl`] = content;
    }
    writeFiles(root, files);
    mkdirSync(join(root, "logs"), { recursive: true });
    const log = join(root, "logs", `process-100-${process.pid}.log`);
    const held = fs.openSync(log, "a");
    s.defer(() => fs.closeSync(held));
    appendFileSync(log, register(session));
    s.spy((opts.rpc ?? "herdr") === "herdr"
      ? spyOn(herdr, "herdrRpc").mockResolvedValue({ process_info: { foreground_processes: [] } })
      : spyOn(omo, "processInfo").mockResolvedValue({ process_info: { foreground_processes: [] } }));
    const info = s.spy(spyOn(herdr, "paneProcessInfo").mockImplementation(opts.onPaneInfo ?? (async (paneId) => ({
      pane_id: paneId, foreground_processes: [{ pid: process.pid, name: "copilot", argv: ["copilot"] }],
    }))));
    s.spy(spyOn(omo, "processEnviron").mockReturnValue([`COPILOT_HOME=${root}`]));
    const snapshots = s.spy(spyOn(herdr, "sessionSnapshot").mockResolvedValue({
      panes: (opts.panes ?? ["own"]).map((pane_id) => ({ pane_id, agent: "copilot", cwd: root })), agents: [],
    } as unknown as SessionSnapshot));
    await fn({ s, root, log, transcript: (id = session) => join(root, "session-state", id, "events.jsonl"), snapshots, info });
  });
}

async function withFixturePanes(
  opts: { ownHeld?: readonly string[]; peerHeld?: readonly string[]; ownPane?: string; peerPane?: string | null; rpc?: "herdr" | "omo" },
  fn: (ctx: {
    s: Scope; own: LogFixture; peer: LogFixture | null; snapshot: SessionSnapshot;
    info: ReturnType<typeof spyOn<typeof herdr, "paneProcessInfo">>;
  }) => Promise<void>,
) {
  await withScope(async (s) => {
    const own = await logFixture(opts.ownHeld ?? []);
    s.defer(() => own.close());
    const peer = opts.peerPane === null ? null : await logFixture(opts.peerHeld ?? []);
    if (peer) s.defer(() => peer.close());
    s.defer(() => { readToldSessions(null); forgetTranscriptState(); });
    const ownPane = opts.ownPane ?? "own";
    const peerPane = opts.peerPane === null ? null : (opts.peerPane ?? "peer");
    const paneIds = peerPane ? [ownPane, peerPane] : [ownPane];
    const snapshot = { panes: paneIds.map((pane_id) => ({ pane_id, agent: "copilot", cwd: own.root })), agents: [] } as unknown as SessionSnapshot;
    s.spy(spyOn(herdr, "sessionSnapshot").mockResolvedValue(snapshot));
    s.spy((opts.rpc ?? "herdr") === "herdr"
      ? spyOn(herdr, "herdrRpc").mockResolvedValue({ process_info: { foreground_processes: [] } })
      : spyOn(omo, "processInfo").mockResolvedValue({ process_info: { foreground_processes: [] } }));
    s.spy(spyOn(omo, "processEnviron").mockImplementation((pid) => pid === own.pid ? own.environment : peer!.environment));
    const info = s.spy(spyOn(herdr, "paneProcessInfo").mockImplementation(async (paneId) => ({
      pane_id: paneId, foreground_processes: [{ pid: paneId === ownPane ? own.pid : peer!.pid, name: "copilot", argv: ["copilot"] }],
    })));
    await fn({ s, own, peer, snapshot, info });
  });
}

// --- Process log discovery, rotation, and ownership ---

linuxIt("reads a log Copilot opens a second time to copy it as the one log", () =>
  withLogFixture([], async (f) => {
    f.append(register(session));
    const before = f.binding();
    expect(before?.sessionId).toBe(session);
    // Copilot 1.0 reads its open log on a second descriptor while it copies it for a rotation
    await f.command("reread");
    expect(f.binding()).toEqual(before);
    f.append(register(other));
    expect(f.binding()?.sessionId).toBe(other);
    await f.command("extra");
    const links = spyReadlink((_p, target) => String(target).endsWith(`/process-200-${f.pid}.log`) ? f.log : target);
    try { expect(f.read().diagnostic).toBe("copilot_log_ambiguous"); } finally { links.mockRestore(); }
    expect(f.read().diagnostic).toBe("copilot_log_ambiguous");
  }));

linuxIt.each([false, true])("keeps %s Copilot ownership when epoch start time changes", (revoked) =>
  withLogFixture([session], (f, s) => {
    const realStarted = processStart.processStartedAt;
    const started = realStarted(f.pid)!;
    let correction = 0;
    s.spy(spyOn(processStart, "processStartedAt").mockImplementation((cur) => cur === f.pid ? started + correction : realStarted(cur)));
    f.append(register(session));
    const original = f.binding();
    expect(original?.sessionId).toBe(session);
    if (revoked) {
      f.append(register(session, "Unregistering"));
      expect(f.binding()).toBeNull();
      f.rewrite("ordinary replacement without lifecycle evidence\n");
      expect(f.proc()).toBeNull();
    }
    for (correction of [-2000, 3000, -1000]) {
      if (revoked) expect(f.proc()).toBeNull();
      else expect(f.binding()?.generation).toBe(original?.generation);
    }
  }));

linuxIt("retains denial on unknown birth but recognizes a genuinely replaced Copilot process", () =>
  withLogFixture([session], (f, s) => {
    const realBirth = processOwner.readProcessBirth;
    const original = realBirth(f.pid);
    let birth = original;
    s.spy(spyOn(processOwner, "readProcessBirth").mockImplementation((cur) => cur === f.pid ? birth : realBirth(cur)));
    expect(original.state).toBe("identified");
    if (original.state !== "identified") throw new Error("Fixture process birth unavailable");
    f.append("CLI started\n"); expect(f.proc()?.sessionId).toBe(session);
    f.append(register(session, "Unregistering")); expect(f.proc()).toBeNull();
    f.rewrite("replacement CLI started\n"); expect(f.proc()).toBeNull();
    birth = { state: "unknown" }; expect(f.proc()).toBeNull();
    birth = original; expect(f.proc()).toBeNull();
    birth = { state: "identified", birth: { platform: "linux", value: original.birth.value + "0" } };
    expect(f.proc()?.sessionId).toBe(session);
  }));

linuxIt("never reuses cached handoff unregister evidence when the process identity lookup fails", () =>
  withLogFixture([session], (f) => {
    const realBirth = processOwner.readProcessBirth;
    f.append(register(session) + register(session, "Unregistering"));
    expect(f.proc("unregistered")?.sessionId).toBe(session);
    f.truncate();
    const missing = spyOn(processOwner, "readProcessBirth").mockImplementation((cur) => cur === f.pid ? { state: "unknown" } : realBirth(cur));
    try { expect(f.proc("unregistered")).toBeNull(); } finally { missing.mockRestore(); }
    expect(f.proc("unregistered")).toBeNull();
    f.append(register(other));
    expect(f.proc()?.sessionId).toBe(other);
  }));

linuxIt.each([false, true])("records legacy unregister proof from continuous=%p log evidence without authorizing parent history", (observed) =>
  withLogFixture([session], (f) => {
    f.append("CLI started\n");
    if (observed) expect(f.proc()?.logged).toBe(false);
    f.append(register(session, "Unregistering").trimEnd());
    expect(f.proc("unregistered")).toBeNull();
    expect(f.proc()).toBeNull();
    f.append("\n");
    const released = f.proc("unregistered");
    expect(released).toMatchObject({ sessionId: session, logged: true });
    if (!released?.logged) throw new Error("Fixture unregister proof missing");
    expect(f.proc("unregistered")).toEqual(released);
    expect(f.proc()).toBeNull();
    f.append(register(session, "Unregistering")); expect(f.proc("unregistered")).toBeNull();
    f.append(register(other)); expect(f.proc("unregistered")).toBeNull();
    expect(f.proc()?.sessionId).toBe(other);
    f.append(register(session, "Unregistering")); expect(f.proc("unregistered")).toBeNull();
  }));

linuxIt.each(["rewrite", "descriptor gap"] as const)("does not bootstrap legacy unregister proof after a log %s", (loss) =>
  withLogFixture([session], async (f) => {
    f.append("CLI started with an ordinary complete log\n");
    expect(f.proc()?.logged).toBe(false);
    if (loss === "rewrite") f.rewrite("replacement\n"); else await f.command("close");
    expect(f.proc()).toBeNull();
    if (loss === "descriptor gap") await f.command("open");
    f.append(register(session, "Unregistering"));
    expect(f.proc("unregistered")).toBeNull();
    expect(f.proc()).toBeNull();
  }));

linuxIt.each(["continued", "continued past large older copies", "unregistered in copy", "pruned", "missing"] as const)(
  "follows a copy-and-truncate log rotation when its copy is %s", (archive) =>
    withLogFixture([session], (f) => {
      f.append(register(session));
      const before = f.binding();
      expect(before?.sessionId).toBe(session);
      f.append(archive === "unregistered in copy" ? register(session, "Unregistering") : "later output\n");
      if (archive === "pruned") writeFileSync(f.copy(1), "only the newest copy\n");
      else if (archive !== "missing") writeFileSync(f.copy(1), readFileSync(f.log));
      if (archive === "continued past large older copies") {
        for (let i = 2; i <= 8; i++) { writeFileSync(f.copy(i), ""); fs.truncateSync(f.copy(i), 11 * 1024 * 1024); }
      }
      f.truncate(); f.append("after rotation\n");
      const after = f.proc();
      if (archive.startsWith("continued")) expect(after).toEqual(before); else expect(after).toBeNull();
    }));

linuxIt.each(["proven", "pruned", "unterminated", "linked", "foreign"] as const)(
  "replays a %s rotated log for a fresh reader only from what it can prove", (chain) =>
    withLogFixture([], (f, s) => {
      writeFileSync(f.copy(2), (chain === "pruned" ? LATER_LINE : CLI_STARTED) + register(other));
      const newest = register(session) + (chain === "unterminated" ? "cut halfway" : "later output\n");
      if (chain === "linked") { writeFileSync(join(f.root, "elsewhere.log"), newest); symlinkSync(join(f.root, "elsewhere.log"), f.copy(1)); }
      else writeFileSync(f.copy(1), newest);
      if (chain === "foreign") s.spy(foreignOwner(f.copy(1)));
      f.append("after rotation\n");
      const read = f.read();
      if (chain === "proven" || chain === "pruned") {
        expect(read.session).toMatchObject({ sessionId: session, logged: true });
        const before = f.binding();
        f.append("more output\n"); expect(f.binding()).toEqual(before);
        f.append(register(session, "Unregistering"));
        expect(f.read().diagnostic).toBe("copilot_session_unregistered");
      } else {
        expect(read).toEqual({ session: null, diagnostic: "copilot_marker_missing" });
        f.append(register(session));
        expect(f.read().session).toMatchObject({ sessionId: session, logged: true });
      }
    }));

linuxIt("never carries a binding on through another user's copy after a rotation", () =>
  withLogFixture([], (f, s) => {
    f.append(register(session));
    expect(f.binding()?.sessionId).toBe(session);
    writeFileSync(f.copy(1), readFileSync(f.log, "utf8") + register(other));
    s.spy(foreignOwner(f.copy(1)));
    f.truncate();
    expect(f.read()).toEqual({ session: null, diagnostic: "copilot_log_truncated" });
  }));

linuxIt.each(["empty", "written", "in the same bytes"].flatMap((tail) =>
  ["to new files", "over the old copies"].map((copied) => ({ tail, copied }))))(
  "follows a rotation $copied after a binding read from the copies, with the open log $tail", ({ tail, copied }) =>
    withLogFixture([], (f) => {
      const output = tail === "in the same bytes" ? "earlier output\n" : "";
      writeFileSync(f.copy(1), CLI_STARTED + register(session));
      f.append(output);
      expect(f.binding()?.sessionId).toBe(session);
      f.append(register(other));
      if (copied === "to new files") fs.renameSync(f.copy(1), f.copy(2)); else fs.copyFileSync(f.copy(1), f.copy(2));
      fs.copyFileSync(f.log, f.copy(1)); f.truncate();
      f.append(tail === "written" ? "later output\n" : output);
      expect(f.binding()?.sessionId).toBe(other);
    }));

linuxIt.each([
  { name: "never keeps the earlier session when two rotations bring the open log back to the bytes read", afterSecond: "earlier output\n" },
  { name: "never follows the newest of two copies that start with the bytes read", afterSecond: "different output\n" },
])("$name", ({ afterSecond }) =>
  withLogFixture([], (f) => {
    const output = "earlier output\n";
    writeFileSync(f.copy(1), CLI_STARTED + register(session));
    f.append(output); expect(f.binding()?.sessionId).toBe(session);
    f.append(register(other)); f.rotate();
    f.append(output); f.rotate();
    f.append(afterSecond);
    expect(f.binding()?.sessionId).toBe(other);
  }));

linuxIt("keeps a binding the copies carried on when Copilot touches its rotated log", () =>
  withLogFixture([session], (f) => {
    f.append(register(session)); expect(f.binding()?.sessionId).toBe(session);
    f.stageCopy(); f.append("later output\n");
    const before = f.binding(); expect(before?.sessionId).toBe(session);
    f.touch(1000); expect(f.binding()).toEqual(before);
    f.append(register(other));
    fs.renameSync(f.copy(1), f.copy(2));
    writeFileSync(f.copy(1), readFileSync(f.log, "utf8"));
    f.rewrite("later output\n"); f.touch(2000);
    expect(f.binding()?.sessionId).toBe(other);
  }));

linuxIt.each([
  {
    name: "never keeps a binding when the log is emptied and rewritten to the same bytes",
    held: [session], checkBefore: true,
    mutate: (f: LogFixture) => { f.touch(-10_000); expect(f.binding()?.sessionId).toBe(session); f.append(register(other)); f.truncate(); f.append("later output\n"); },
  },
  {
    name: "never keeps a binding when a switch lost to a rewrite is followed by Copilot's timestamp refresh",
    held: [session, other], checkBefore: false,
    mutate: (f: LogFixture) => { expect(f.binding()?.sessionId).toBe(session); f.append(register(session, "Unregistering") + register(other)); f.truncate(); f.append("later output\n"); f.touch(1000, true); },
  },
  {
    name: "leaves a timestamp refresh unproven while Copilot holds more than one session",
    held: [session, other], checkBefore: false,
    mutate: (f: LogFixture) => { expect(f.binding()?.sessionId).toBe(session); f.touch(1000, true); },
  },
])("$name", ({ held, checkBefore, mutate }) =>
  withLogFixture(held, (f) => {
    f.append(register(session));
    if (checkBefore) expect(f.binding()?.sessionId).toBe(session);
    f.stageCopy(); f.append("later output\n");
    mutate(f);
    expect(f.read()).toEqual({ session: null, diagnostic: "copilot_log_metadata_changed" });
  }));

linuxIt("reads a timestamp refresh again when the scan of held sessions cannot say", () =>
  withLogFixture([session], (f) => {
    const realOpendir = fs.opendirSync;
    f.append(register(session)); f.stageCopy(); f.append("later output\n");
    const before = f.binding(); expect(before?.sessionId).toBe(session);
    f.touch(1000, true);
    let looks = 0;
    const dirs = spyOn(fs, "opendirSync").mockImplementation(((path: fs.PathLike, ...rest: [fs.OpenDirOptions?]) => {
      if (path === `/proc/${f.pid}/fd` && ++looks % 2 === 0) throw Object.assign(new Error("EMFILE"), { code: "EMFILE" });
      return realOpendir(path, ...rest);
    }) as typeof fs.opendirSync);
    try { expect(f.read().diagnostic).toBe("copilot_log_read_raced"); } finally { dirs.mockRestore(); }
    expect(f.binding()).toEqual(before);
  }));

linuxIt("keeps a released session for its handoff through Copilot's timestamp refresh", () =>
  withLogFixture([session], (f) => {
    const released = () => f.read("unregistered").session?.sessionId;
    f.append(register(session) + register(session, "Unregistering")); expect(released()).toBe(session);
    f.stageCopy(); f.append("later output\n"); expect(released()).toBe(session);
    f.touch(1000, true); expect(released()).toBe(session);
  }));

linuxIt("replays a large rotated copy for a fresh reader without splitting it into every line", () =>
  withLogFixture([], (f, s) => {
    const realSplit = String.prototype.split;
    let longest = 0;
    s.spy(spyOn(String.prototype, "split").mockImplementation(function (this: string, ...args: Parameters<string["split"]>) {
      const parts = realSplit.apply(this, args);
      longest = Math.max(longest, parts.length);
      return parts;
    } as typeof String.prototype.split));
    writeFileSync(f.copy(1), CLI_STARTED + register(session) + "\n".repeat(32 * 1024 * 1024));
    f.append("later output\n");
    expect(f.binding()?.sessionId).toBe(session);
    expect(longest).toBeLessThan(1000);
  }));

linuxIt("never takes a log that still starts with the bytes read for an append across a rotation", () =>
  withLogFixture([], (f) => {
    const output = "earlier output\n";
    writeFileSync(f.copy(1), CLI_STARTED + register(session));
    f.append(output); expect(f.binding()?.sessionId).toBe(session);
    f.append(register(other));
    fs.renameSync(f.copy(1), f.copy(2)); fs.copyFileSync(f.log, f.copy(1));
    f.rewrite(output + "more output\n");
    expect(f.binding()?.sessionId).toBe(other);
  }));

linuxIt("never trusts the same bytes again across a lookup inside Copilot's copy shift", () =>
  withLogFixture([], (f) => {
    const output = "earlier output\n";
    writeFileSync(f.copy(1), CLI_STARTED + register(session));
    f.append(output); expect(f.binding()?.sessionId).toBe(session);
    fs.renameSync(f.copy(1), f.copy(2)); f.append("ordinary output\n"); f.binding();
    f.append(register(other)); fs.copyFileSync(f.log, f.copy(1));
    f.rewrite(output + "ordinary output\n");
    fs.renameSync(f.copy(2), f.copy(3)); fs.renameSync(f.copy(1), f.copy(2));
    expect(f.binding()?.sessionId).not.toBe(session);
  }));

linuxIt("lets a pruned log's latest copied registration outrank an older held marker", () =>
  withLogFixture([session], (f) => {
    writeFileSync(f.copy(1), LATER_LINE + register(other));
    f.append("ordinary output\n");
    expect(f.binding()?.sessionId).toBe(other);
  }));

linuxIt("does not take a lone held marker when the log starts after launch and records no session", () =>
  withLogFixture([session], (f) => {
    for (let i = 1; i <= 4; i++) writeFileSync(f.copy(i), LATER_LINE);
    f.append("ordinary output\n");
    expect(f.read()).toEqual({ session: null, diagnostic: "copilot_log_gap" });
    f.append(register(other));
    expect(f.binding()?.sessionId).toBe(other);
  }));

linuxIt("does not replay an older registration after a shorter same-inode log loses an observed switch", () =>
  withLogFixture([session], (f) => {
    const old = register(session);
    f.append(old); expect(f.binding()?.sessionId).toBe(session);
    f.append(register(other)); expect(f.binding()?.sessionId).toBe(other);
    f.rewrite(old);
    expect(f.read()).toEqual({ session: null, diagnostic: "copilot_log_truncated" });
    f.append(register(other)); expect(f.binding()?.sessionId).toBe(other);
  }));

linuxIt.each(["release", "rotation gap"] as const)("does not replay an older registration after a cut with a %s", (variant) =>
  withLogFixture([session], (f) => {
    const old = register(session);
    f.append(old + register(other)); expect(f.read().session?.sessionId).toBe(other);
    if (variant === "release") { f.append(register(other, "Unregistering")); expect(f.read().diagnostic).toBe("copilot_session_unregistered"); }
    else writeFileSync(f.copy(2), "older archive\n");
    f.rewrite(old); expect(f.read().session).toBeNull();
    if (variant === "rotation gap") fs.unlinkSync(f.copy(2));
    f.append(register(other)); expect(f.read().session?.sessionId).toBe(other);
  }));

linuxIt("proves the copies again while the open log is empty, so two rotations never leave the earlier session", () =>
  withLogFixture([], (f) => {
    writeFileSync(f.copy(1), CLI_STARTED + register(session)); expect(f.binding()?.sessionId).toBe(session);
    f.append(register(other)); f.rotate();
    f.append("ordinary output\n"); f.rotate();
    expect(f.binding()?.sessionId).toBe(other);
  }));

linuxIt("never binds a fresh reader to a session in the copies while the newest is missing", () =>
  withLogFixture([], (f) => {
    writeFileSync(f.copy(2), CLI_STARTED + register(session)); f.append("ordinary output\n");
    expect(f.read()).toEqual({ session: null, diagnostic: "copilot_log_read_raced" });
    writeFileSync(f.copy(1), register(other)); f.truncate();
    expect(f.binding()?.sessionId).toBe(other);
  }));

linuxIt.each([1, 2])("never shows a session left in the copies when a lookup lands inside rotation %d", (rotations) =>
  withLogFixture([], (f) => {
    writeFileSync(f.copy(1), CLI_STARTED + register(session)); expect(f.binding()?.sessionId).toBe(session);
    f.append(register(other));
    if (rotations === 2) { f.moveUp(); f.stageCopy(); f.append("ordinary output\n"); }
    f.moveUp();
    expect(f.binding()?.sessionId).toBe(rotations === 1 ? other : undefined);
    f.stageCopy(); f.append(register(other));
    expect(f.binding()?.sessionId).toBe(other);
  }));

linuxIt("never lets the copies stand in for a log emptied while it was read", () =>
  withLogFixture([], (f) => {
    let emptied = false;
    writeFileSync(f.copy(1), CLI_STARTED + register(session));
    f.append(register(other));
    const id = fs.statSync(f.log, { bigint: true });
    const reads = spyReadSync(({ fd, count }) => {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (!emptied && stat.dev === id.dev && stat.ino === id.ino && count > 0) { emptied = true; f.truncate(); }
    });
    try { expect(f.read().session).toBeNull(); } finally { reads.mockRestore(); }
    expect(emptied).toBe(true);
  }));

linuxIt("reads the log again when it rotates while it is read", () =>
  withLogFixture([], (f, s) => {
    const output = "earlier output\n";
    const realLstat = fs.lstatSync;
    let samples = 0;
    s.spy(spyOn(fs, "lstatSync").mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => {
      if (args[0] === f.copy(1) && ++samples === 2) { f.append(register(other)); f.rotate(); f.append(output); }
      return realLstat(...args);
    }) as typeof fs.lstatSync));
    writeFileSync(f.copy(1), CLI_STARTED + register(session));
    f.append(output);
    expect(f.binding()?.sessionId).toBe(other);
  }));

linuxIt("keeps a logged binding when only the log's timestamps change", () =>
  withLogFixture([session], (f) => {
    f.append(register(session));
    const before = f.binding(); expect(before?.sessionId).toBe(session);
    f.touch(1000); expect(f.binding()).toEqual(before);
    f.append(register(other).slice(0, 60));
    const tick = oneFileClockTick(f.log);
    try {
      expect(f.read().diagnostic).toBe("copilot_log_partial");
      f.truncate(register(session).length);
      const reread = f.binding();
      expect(reread?.sessionId).toBe(session);
      expect(reread?.generation).not.toBe(before?.generation);
    } finally { tick.mockRestore(); }
    f.rewrite("x".repeat(register(session).length - 1) + "\n");
    expect(f.read().diagnostic).toBe("copilot_log_rewritten");
  }));

linuxIt("never replays a log copy older than the bytes already read", () =>
  withLogFixture([session], (f) => {
    writeFileSync(f.copy(1), register(other));
    f.append(register(session)); expect(f.binding()?.sessionId).toBe(session);
    f.truncate(); f.append("after an uncopied truncation\n");
    expect(f.proc()).toBeNull();
    f.append(register(session));
    expect(f.proc()).toMatchObject({ sessionId: session, logged: true });
  }));

linuxIt("keeps an observed release through a truncation no copy continues", () =>
  withLogFixture([session], (f) => {
    f.append(register(session) + register(session, "Unregistering"));
    expect(f.read().diagnostic).toBe("copilot_session_unregistered");
    f.truncate(); f.append("after an uncopied truncation\n");
    expect(f.read().diagnostic).toBe("copilot_session_unregistered");
    expect(f.proc("unregistered")).toBeNull();
    f.append(register(session));
    expect(f.read().session).toMatchObject({ sessionId: session, logged: true });
  }));

linuxIt("follows a second rotation that comes before the rotated log holds a line", () =>
  withLogFixture([session, other], (f) => {
    f.append(register(session)); expect(f.binding()?.sessionId).toBe(session);
    f.append(register(other)); f.rotate(1, "write");
    const switched = f.binding();
    expect(switched?.sessionId).toBe(other);
    expect(f.binding()).toEqual(switched);
    f.append(register(session)); f.rotate(1, "write");
    f.append("after the second rotation\n");
    expect(f.binding()?.sessionId).toBe(session);
  }));

linuxIt.each(["output", "another registration"] as const)("waits out a rotation moving its copies up after %s, then follows it", (between) =>
  withLogFixture([session, other], (f) => {
    f.append(register(session));
    const before = f.binding(); expect(before?.sessionId).toBe(session);
    f.append(between === "output" ? "later output\n" : register(other));
    writeFileSync(f.copy(1), readFileSync(f.log)); f.truncate();
    f.append("after the first rotation\n");
    fs.renameSync(f.copy(1), f.copy(2));
    expect(f.read().diagnostic).toBe("copilot_log_read_raced");
    expect(f.read().diagnostic).toBe("copilot_log_read_raced");
    writeFileSync(f.copy(1), readFileSync(f.log)); f.truncate();
    f.append("after the second rotation\n");
    if (between === "output") expect(f.binding()).toEqual(before); else expect(f.binding()?.sessionId).toBe(other);
  }));

linuxIt("binds a registration in the open log while a log copy stays missing", () =>
  withLogFixture([session, other], (f) => {
    f.append(register(session)); expect(f.binding()?.sessionId).toBe(session);
    writeFileSync(f.copy(2), readFileSync(f.log)); f.truncate();
    f.append(register(other));
    expect(f.read().session?.sessionId).toBe(other);
  }));

// --- Transcript parsing, metadata, pagination, and tool outputs ---

it("parses persisted Copilot messages and tool rounds once, with failures and recorded metadata", () => {
  const text = start + prompt("Visible prompt")
    + line("assistant.message", { content: "Checking.", phase: "commentary", toolRequests: [{ toolCallId: "call-1", name: "shell", arguments: { command: "pwd" }, toolTitle: "Check directory" }], model: "fixture-model" })
    + line("tool.execution_start", { toolCallId: "call-1", toolName: "shell" })
    + line("tool.execution_complete", { toolCallId: "call-1", success: false, result: { content: "failure ".repeat(900) } })
    + answer("Finished.") + line("system.message", { content: "not a prompt" })
    + line("session.compaction_complete", { success: true, summaryContent: "internal summary" })
    + line("assistant.message", { content: "another agent", model: "leaked-model" }, "child-agent")
    + line("user.message", { content: "child prompt" }, "child-agent")
    + line("user.message", { content: "nested prompt", parentAgentTaskId: "task-1", agentId: "child-agent" })
    + line("assistant.message", { content: "nested answer", agentId: "child-agent", model: "nested-model" })
    + '{"type":"user.message","data":';
  const turns = parseCopilotTranscript(text);
  expect(turns.map(({ role }) => role)).toEqual(["user", "assistant"]);
  expect(turns[0]?.parts).toEqual([{ kind: "text", text: "Visible prompt" }]);
  expect(turns[1]?.parts[0]).toEqual({ kind: "text", text: "Checking.", phase: "commentary" });
  expect(turns[1]?.parts[1]).toMatchObject({ kind: "tool", name: "shell", summary: "Check directory", error: true, output_ref: "call-1" });
  expect(turns[1]?.parts[2]).toEqual({ kind: "text", text: "Finished.", phase: "final_answer" });
  expect(parseConversationMetadata(text, "copilot-transcript")).toEqual({ model: "fixture-model", reasoning_effort: null });
});

it("reads a redacted recorded CLI session with root task ancestry and a tool-only assistant message", () => {
  const recorded = readFileSync(new URL("./fixtures/copilot-recorded.jsonl", import.meta.url), "utf8");
  const turns = parseCopilotTranscript(recorded);
  expect(turns.map(({ role }) => role)).toEqual(["user", "assistant"]);
  expect(turns[0]?.parts).toEqual([{ kind: "text", text: "Recorded fixture text." }]);
  expect(turns[1]?.parts).toEqual([
    { kind: "tool", name: "shell", summary: "redacted", input: "{}", output: "Recorded fixture text." },
    { kind: "text", text: "Recorded fixture text.", phase: "commentary" },
  ]);
  expect(parseConversationMetadata(recorded, "copilot-transcript").model).toBe("fixture-model");
});

it("names the pictures a recorded 1.0.105 session interned, attached and tool-read, and reads each back by its digest", () =>
  withTempDir("copilot-pictures-", async (dir) => {
    const recorded = readFileSync(new URL("./fixtures/copilot-pictures-1.0.105-events.jsonl", import.meta.url), "utf8");
    const red = "copilot:db47bba5fe6470a832370fa0ca3cbfd9194dd1e36eaa3d67fdd33bea01d4b66a";
    const blue = "copilot:c75fe07b33afb7b182fa53cd500727a7cfa1699443a17d87d053d6536ad65438";
    const turns = parseCopilotTranscript(recorded);
    expect(turns.map(({ role }) => role)).toEqual(["user", "assistant"]);
    expect(turns[0]?.parts.slice(1)).toEqual([{ kind: "image", media_type: "image/png", ref: red }]);
    expect(turns[1]?.parts[0]).toMatchObject({ kind: "tool", name: "view", images: [{ media_type: "image/png", ref: blue }] });
    const path = join(dir, "events.jsonl");
    writeFileSync(path, recorded);
    for (const ref of [red, blue]) {
      const image = await copilotImage(path, ref);
      expect(image?.mediaType).toBe("image/png");
      expect(new Bun.CryptoHasher("sha256").update(image!.bytes).digest("hex")).toBe(ref.slice("copilot:".length));
    }
    expect(await copilotImage(path, `copilot:${"0".repeat(64)}`)).toBeNull();
    writeFileSync(path, `${"x".repeat(16 * 1024 * 1024)}\n${recorded}`);
    expect((await copilotImage(path, red))?.mediaType).toBe("image/png");
    writeFileSync(path, recorded.split("\n")[2]!);
    expect((await copilotImage(path, red))?.mediaType).toBe("image/png");
    writeFileSync(path, recorded.replace("iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAIAAADYYG7QAAAAU0lEQVR4", "iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAIAAADYYG7QAAAAU0lEQVR5"));
    expect(await copilotImage(path, red)).toBeNull();
  }));

it.each(["assistant.message", "tool.execution_start"])("preserves string arguments from %s with bounded display and verified tool output", (type) =>
  withTranscript("copilot-string-arguments-", (path) => {
    const inputs = ['{ "command": "pwd" }', "{not valid JSON", '"freeform"', "x".repeat(16_001)];
    writeFileSync(path, start + prompt("Check") + inputs.map((input, i) => {
      const req = { toolCallId: `string-${i}`, arguments: input };
      return line(type, type === "assistant.message" ? { toolRequests: [{ ...req, name: "shell" }] } : { ...req, toolName: "shell" })
        + line("tool.execution_complete", { toolCallId: req.toolCallId, success: false, result: { content: `output ${i} `.repeat(1000) } });
    }).join("") + answer("Finished."));
    const page = pageOf(path);
    const tools = page.turns.flatMap((turn) => turn.parts).filter((part) => part.kind === "tool");
    expect(tools).toHaveLength(inputs.length);
    for (const [i, tool] of tools.entries()) {
      expect(tool.input).toBe(inputs[i]!.slice(0, 16_000));
      expect(tool.error).toBe(true);
      expect(tool.output_ref).toMatch(/^string-\d+@/);
      expect(outputOf(path, tool.output_ref!)).toBe(`output ${i} `.repeat(1000));
    }
    expect(tools[0]?.summary).toBe("pwd");
    expect(page.turns.at(-1)?.parts.at(-1)).toEqual({ kind: "text", text: "Finished.", phase: "final_answer" });
  }));

it("keeps root prompts carrying parentAgentTaskId and pages at those prompts", () =>
  withTranscript("copilot-root-page-", (path) => {
    writeFileSync(path, start + Array.from({ length: 65 }, (_, i) =>
      line("user.message", { content: `root ${i}`, parentAgentTaskId: `task-${i}` }) + answer(`response ${i}`)
      + line("user.message", { content: `child ${i}`, parentAgentTaskId: `task-${i}`, agentId: "child" }, "child")).join(""));
    const latest = pageOf(path);
    expect(latest.turns.filter((t) => t.role === "user").map((t) => t.parts[0])).toContainEqual({ kind: "text", text: "root 64" });
    expect(latest.cursor).not.toBeNull();
    const older = pageOf(path, { before: latest.cursor! });
    expect(older.turns[0]?.parts[0]).toEqual({ kind: "text", text: "root 0" });
    expect([...latest.turns, ...older.turns].some((t) => t.parts.some((p) => p.kind === "text" && p.text.startsWith("child")))).toBe(false);
  }));

it("reads initial model and effort then folds native changes in order", () => {
  const header = line("session.start", { sessionId: session, selectedModel: "initial-model", reasoningEffort: "high" });
  expect(metaOf(header)).toEqual({ model: "initial-model", reasoning_effort: "high" });
  expect(metaOf(header + line("session.model_change", { newModel: "next-model", reasoningEffort: "low" }) + line("session.resume", { selectedModel: "resumed-model", reasoningEffort: "medium" })))
    .toEqual({ model: "resumed-model", reasoning_effort: "medium" });
});

it("keeps unphased completed prose available as an answer, and explicit commentary in work", () => {
  const turns = parseCopilotTranscript(start + prompt("question") + line("assistant.message", { content: "work", phase: "commentary" })
    + line("assistant.message", { content: "unphased answer" }) + line("assistant.turn_end", {}));
  expect(turns.at(-1)?.parts).toEqual([{ kind: "text", text: "work", phase: "commentary" }, { kind: "text", text: "unphased answer" }]);
});

it.each(["assistant.message", "tool.execution_start"])("renders Autopilot summaries from %s without duplicating an explicit answer or a child completion", (type) => {
  const completion = (id: string, summary: string) =>
    line(type, type === "assistant.message" ? { toolRequests: [{ toolCallId: id, name: "task_complete", arguments: { summary } }] } : { toolCallId: id, toolName: "task_complete", arguments: { summary } })
    + line("tool.execution_complete", { toolCallId: id, success: true, result: { content: "Task complete." } });
  const turns = parseCopilotTranscript(start + prompt("first") + answer("Working", "commentary")
    + completion("done-1", "Completed first task.") + line("session.task_complete", { summary: "Completed first task." })
    + prompt("second") + completion("done-2", "Tool fallback.") + line("session.task_complete", { summary: "Authoritative second summary." })
    + answer("Actual final reply.") + line("session.task_complete", { summary: "Do not repeat the final reply." })
    + prompt("third") + line("assistant.message", { content: "child", phase: "commentary" }, "child")
    + line("session.task_complete", { summary: "child secret", agentId: "child" }, "child")
    + line("assistant.message", { toolRequests: [{ toolCallId: "failed", name: "task_complete", arguments: { summary: "failed" } }] })
    + line("tool.execution_complete", { toolCallId: "failed", success: false, result: { content: "failed" } }));
  expect(turns[1]?.parts.filter((p) => p.kind === "text")).toEqual([{ kind: "text", text: "Working", phase: "commentary" }, { kind: "text", text: "Completed first task.", phase: "final_answer" }]);
  expect(turns[3]?.parts.filter((p) => p.kind === "text")).toEqual([{ kind: "text", text: "Actual final reply.", phase: "final_answer" }]);
  expect(JSON.stringify(turns)).not.toContain("child secret");
  expect(JSON.stringify(turns)).not.toContain('"text":"failed"');
});

it.each(["commentary", "final_answer", undefined])("tracks the latest assistant message timestamp with phase %s", (phase) => {
  const stamp = "2026-10-21T00:00:05Z";
  const transcript = start + prompt("question") + answer("Working.", "commentary")
    + JSON.stringify({ type: "assistant.message", timestamp: stamp, data: { content: "Latest message.", phase } }) + "\n";
  expect(parseCopilotTranscript(transcript).at(-1)).toMatchObject({ ts: "2026-10-21T00:00:00Z", end_ts: stamp });
  expect(parseCopilotTranscript(transcript + JSON.stringify({ type: "assistant.turn_end", data: {}, timestamp: null }) + "\n").at(-1)?.end_ts).toBe(stamp);
});

it("does not repeat a completion summary already present in the last unphased reply", () => {
  for (const phase of [undefined, "commentary"]) {
    for (const ending of ["", prompt("next question")]) {
      const turns = parseCopilotTranscript(start + prompt("finish") + line("assistant.message", { content: "All done.", phase })
        + line("session.task_complete", { summary: "All done." }) + ending);
      expect(turns[1]?.parts).toEqual([{ kind: "text", text: "All done.", phase: "final_answer" }]);
    }
  }
  expect(parseCopilotTranscript(start + prompt("finish") + line("assistant.message", { content: "Working." })
    + line("session.task_complete", { summary: "All done." }))[1]?.parts).toHaveLength(2);
});

it("advances activity time past intermediate tool rounds and the final answer without changing turn boundaries", () => {
  const atSec = (type: string, data: object, second: number) => JSON.stringify({ type, data, timestamp: `2026-10-21T00:00:0${second}Z` }) + "\n";
  const work = start + prompt("question") + atSec("assistant.message", { content: "Working.", phase: "commentary" }, 1) + atSec("assistant.turn_end", {}, 2);
  const final = work + atSec("assistant.message", { content: "Done.", phase: "final_answer" }, 3);
  const completed = final + atSec("assistant.turn_end", {}, 4);
  expect(parseCopilotTranscript(work).at(-1)?.end_ts).toBe("2026-10-21T00:00:02Z");
  expect(parseCopilotTranscript(final).at(-1)?.end_ts).toBe("2026-10-21T00:00:03Z");
  expect(parseCopilotTranscript(completed).at(-1)?.end_ts).toBe("2026-10-21T00:00:04Z");
  const turns = parseCopilotTranscript(completed + atSec("user.message", { content: "Next question." }, 5) + atSec("assistant.turn_end", {}, 6));
  expect(turns.map(({ role }) => role)).toEqual(["user", "assistant", "user"]);
  expect(turns[1]?.end_ts).toBe("2026-10-21T00:00:04Z");
  expect(turns[2]?.end_ts).toBeUndefined();
});

it("pages bounded native turns and observes append, torn lines, and same-file resume without reset", () =>
  withTranscript("copilot-page-", (path) => {
    writeFileSync(path, start + Array.from({ length: 65 }, (_, i) => prompt(`prompt ${i}`) + answer(`answer ${i}`)).join(""));
    const first = pageOf(path);
    expect(first.turns.at(-1)?.parts[0]).toEqual({ kind: "text", text: "answer 64", phase: "final_answer" });
    expect(first.cursor).not.toBeNull();
    const older = pageOf(path, { before: first.cursor! });
    expect(older.turns[0]?.parts[0]).toEqual({ kind: "text", text: "prompt 0" });
    appendFileSync(path, '{"type":"user.message","data":');
    expect(pageOf(path).turns).toEqual(first.turns);
    appendFileSync(path, '{"content":"completed partial prompt"}}\n' + line("session.resume", { selectedModel: "fixture-model" }) + prompt("after resume") + answer("still here"));
    const resumed = pageOf(path);
    expect(resumed.history_id).toBe(first.history_id);
    expect(resumed.turns.at(-1)?.parts[0]).toEqual({ kind: "text", text: "still here", phase: "final_answer" });
    expect(pageOf(path, { before: first.cursor! }).turns).toEqual(older.turns);
    writeFileSync(path, start + prompt("replacement"));
    expect(() => pageOf(path, { before: first.cursor! })).toThrow(HistoryChanged);
  }));

it("fetches only a bounded complete output for the selected native call ID", () =>
  withTranscript("copilot-output-", (path, dir) => {
    writeFileSync(path, start + prompt("tool") + toolReq("call-1", "shell", { arguments: {} }) + toolDone("call-1", "x".repeat(5000), true) + toolDone("unrelated", "hidden", true));
    const part = pageOf(path).turns.at(-1)?.parts[0];
    const ref = part?.kind === "tool" ? part.output_ref : undefined;
    expect(ref).toMatch(/^call-1@[0-9a-z]+@[0-9a-z]+@[0-9a-f]{32}$/);
    expect(outputOf(path, ref!)).toBe("x".repeat(5000));
    expect(outputOf(path, "call-1")).toBe("x".repeat(5000));
    expect(outputOf(path, "../secret")).toBeNull();
    expect(outputOf(path, "unrelated")).toBeNull();
    const alias = join(dir, "alias.jsonl");
    symlinkSync(path, alias);
    expect(() => pageOf(alias)).toThrow(ConversationUnavailable);
    expect(outputOf(alias, "call-1")).toBeNull();
  }));

it("reads a complete Copilot tool result at EOF across read chunks, but refuses malformed or oversized EOF records", () =>
  withTranscript("copilot-output-eof-", (path) => {
    const req = start + toolReq("eof-call");
    const complete = toolDone("eof-call", "z".repeat(70_000), true).trimEnd();
    writeFileSync(path, req + complete);
    const part = pageOf(path).turns.at(-1)?.parts[0];
    const ref = part?.kind === "tool" ? part.output_ref : undefined;
    expect(ref).toMatch(/^eof-call@[0-9a-z]+@[0-9a-z]+@[0-9a-f]{32}$/);
    expect(outputOf(path, ref!)).toBe("z".repeat(70_000));
    expect(outputOf(path, "eof-call")).toBe("z".repeat(70_000));
    writeFileSync(path, req + complete.slice(0, -1));
    expect(outputOf(path, "eof-call")).toBeNull();
    writeFileSync(path, req + toolDone("eof-call", "z".repeat(9_000_000)).trimEnd());
    expect(outputOf(path, "eof-call")).toBeNull();
  }));

it("retains root Copilot model and effort controls across the head and cold latest-page gap in order", () =>
  withTranscript("copilot-cold-metadata-", (path) => {
    const fillGap = () => appendFileSync(path, (prompt("filler") + line("assistant.message", { content: "f".repeat(32_000), phase: "final_answer" })).repeat(540));
    writeFileSync(path, line("session.start", { sessionId: session, selectedModel: "initial", reasoningEffort: "high" })
      + line("system.message", { content: "padding".repeat(10_000) })
      + line("session.model_change", { newModel: "child-model", reasoningEffort: "high", agentId: "child" }, "child")
      + line("session.model_change", { newModel: "low-model", reasoningEffort: "low" })
      + line("session.model_change", { newModel: "latest-model" }));
    fillGap(); forgetTranscriptState();
    expect(pageOf(path).metadata).toEqual({ model: "latest-model", reasoning_effort: "low" });
    appendFileSync(path, line("session.resume", { selectedModel: "child-model", reasoningEffort: "high", agentId: "child" }, "child")
      + line("session.resume", { selectedModel: "resumed-model", reasoningEffort: "medium" })
      + line("session.resume", { selectedModel: "latest-resumed-model" }));
    fillGap(); forgetTranscriptState();
    expect(pageOf(path).metadata).toEqual({ model: "latest-resumed-model", reasoning_effort: "medium" });
  }));

it("skips oversized unrelated records and bounds selected output before parsing", () =>
  withTranscript("copilot-large-output-", (path) => {
    const req = toolReq("chosen");
    writeFileSync(path, start + req + toolDone("other", "u".repeat(10_000_000)) + toolDone("chosen", "v".repeat(2_100_000)));
    expect(outputOf(path, "chosen")).toBe(`${"v".repeat(2_000_000)}\n… trimmed`);
    expect(outputOf(path, "../invalid")).toBeNull();
    writeFileSync(path, start + req + toolDone("chosen", "w".repeat(10_000_000)) + toolDone("chosen", "incorrect fallback"));
    expect(outputOf(path, "chosen")).toBeNull();
  }));

it("bounds total tool-output scans even when a reference is missing or beyond the limit", () =>
  withTranscript("copilot-output-scan-", (path) => {
    const req = line("tool.execution_start", { toolCallId: "chosen", toolName: "shell" });
    const out = toolDone("chosen", "found");
    writeFileSync(path, start + req + out);
    expect(outputOf(path, "chosen")).toBe("found");
    writeFileSync(path, start + line("system.message", { content: "padding".repeat(1024 * 1024) }).repeat(6) + req + out);
    expect(outputOf(path, "chosen")).toBeNull();
    expect(outputOf(path, "missing")).toBeNull();
  }));

it("reads old paginated and recent Copilot outputs across a large append without scanning the gap", () =>
  withTranscript("copilot-offsets-", (path) => {
    writeFileSync(path, start + prompt("old") + toolReq("old-call") + toolDone("old-call", "old ".repeat(1300))
      + Array.from({ length: 55 }, (_, i) => prompt(`later ${i}`) + answer(`reply ${i}`)).join(""));
    const latest = pageOf(path);
    const older = pageOf(path, { before: latest.cursor! });
    const oldRef = older.turns.flatMap((t) => t.parts).find((p) => p.kind === "tool")?.output_ref;
    expect(oldRef).toMatch(/^old-call@[0-9a-z]+@[0-9a-z]+@[0-9a-f]{32}$/);
    appendFileSync(path, line("system.message", { content: "f".repeat(32_000) }).repeat(1100) + prompt("recent") + toolReq("recent-call") + toolDone("recent-call", "recent ".repeat(900)));
    expect(statSync(path).size).toBeGreaterThan(32 * 1024 * 1024);
    const recentRef = pageOf(path).turns.flatMap((t) => t.parts).find((p) => p.kind === "tool")?.output_ref;
    expect(recentRef).toMatch(/^recent-call@[0-9a-z]+@[0-9a-z]+@[0-9a-f]{32}$/);
    expect(outputOf(path, oldRef!)).toBe("old ".repeat(1300));
    expect(outputOf(path, recentRef!)).toBe("recent ".repeat(900));
    expect(outputOf(path, "recent-call")).toBeNull();
    expect(pageOf(path, { before: latest.cursor! }).turns).toEqual(older.turns);
  }));

it("rejects offset refs after rewrite-and-growth, malformed records, and forged or orphan results", () =>
  withTranscript("copilot-offset-integrity-", (path) => {
    const req = line("tool.execution_start", { toolCallId: "picked", toolName: "shell" });
    writeFileSync(path, start + prompt("request") + req + toolDone("picked", "first ".repeat(900)));
    const part = pageOf(path).turns.at(-1)?.parts[0];
    if (part?.kind !== "tool" || !part.output_ref) throw new Error("missing tool ref");
    const oldRef = part.output_ref;
    expect(outputOf(path, oldRef)).toBe("first ".repeat(900));
    expect(outputOf(path, oldRef.replace(/.$/, (c) => c === "0" ? "1" : "0"))).toBeNull();
    writeFileSync(path, start + prompt("request") + req + toolDone("picked", "other ".repeat(900)) + prompt("more"));
    expect(outputOf(path, oldRef)).toBeNull();
    writeFileSync(path, start + prompt("request") + req + toolDone("picked", "first ".repeat(900)).slice(0, -5) + "\n");
    expect(outputOf(path, oldRef)).toBeNull();
    writeFileSync(path, start + prompt("request") + toolDone("picked", "hidden".repeat(900)));
    expect(pageOf(path).turns.some((t) => t.parts.some((p) => p.kind === "tool"))).toBe(false);
  }));

// --- Multi-pane conversation reads, rechecks, and hooks ---

linuxIt("reuses peer claims across conversation and tool reads while rechecking the pane process", () =>
  withFixturePanes({ ownPane: "copilot-own", peerPane: "copilot-peer", rpc: "omo" }, async ({ own, peer, info }) => {
    const ownPane = "copilot-own";
    const peerPane = "copilot-peer";
    const calls: string[] = [];
    info.mockImplementation(async (paneId) => {
      calls.push(paneId);
      return { pane_id: paneId, foreground_processes: [{ pid: paneId === ownPane ? own.pid : peer!.pid, name: "copilot", argv: ["copilot"] }] };
    });
    own.append(register(session)); peer!.append(register(other));
    const transcript = own.transcriptPath();
    const contents = start + prompt("own history")
      + line("tool.execution_start", { toolCallId: "chosen", toolName: "shell" })
      + line("tool.execution_complete", { toolCallId: "chosen", result: { content: "output ".repeat(1000) } });
    writeFileSync(transcript, contents);
    const conv = await paneConversation(ownPane);
    expect(conv.source).toBe("copilot-transcript");
    expect(calls.filter((p) => p === peerPane)).toHaveLength(1);
    expect(calls.filter((p) => p === ownPane)).toHaveLength(2);
    const part = conv.turns.at(-1)?.parts.at(-1);
    if (part?.kind !== "tool" || !part.output_ref) throw new Error("tool output ref missing");
    calls.length = 0;
    expect(await toolOutput(ownPane, part.output_ref)).toBe("output ".repeat(1000));
    expect(calls.filter((p) => p === peerPane)).toHaveLength(1);
    expect(calls.filter((p) => p === ownPane)).toHaveLength(2);
    const selectFile = copilotStore.copilotTranscriptFile;
    for (const eraseAfter of [1, 2]) {
      let selections = 0;
      const disappearing = spyOn(copilotStore, "copilotTranscriptFile").mockImplementation((...args) => {
        const selected = selectFile(...args);
        if (selected === transcript && ++selections === eraseAfter) rmSync(transcript);
        return selected;
      });
      try {
        await expect(paneConversation(ownPane)).rejects.toMatchObject({ name: "ConversationUnavailable", message: "transcript_missing" });
        expect(selections).toBe(eraseAfter);
      } finally { disappearing.mockRestore(); writeFileSync(transcript, contents); }
    }
    calls.length = 0;
    await own.command("close");
    await expect(paneConversation(ownPane)).rejects.toMatchObject({ name: "ConversationUnavailable", diagnostic: "copilot_log_missing" });
    await own.command("open"); own.append(register(session)); calls.length = 0;
    info.mockImplementation(async (paneId) => {
      calls.push(paneId);
      if (paneId === ownPane && calls.filter((p) => p === ownPane).length === 2) return { pane_id: paneId, foreground_processes: [] };
      return { pane_id: paneId, foreground_processes: [{ pid: paneId === ownPane ? own.pid : peer!.pid, name: "copilot", argv: ["copilot"] }] };
    });
    await expect(paneConversation(ownPane)).rejects.toThrow(ConversationUnavailable);
  }));

linuxIt("retries a failed Copilot process lookup without retaining revoked or peer-conflicting history", () =>
  withFixturePanes({ rpc: "omo" }, async ({ own, peer, snapshot, info }) => {
    let failure: (() => void) | null = null;
    let ownCalls = 0; let empty = false; let unavailable = false;
    info.mockImplementation(async (paneId) => {
      if (paneId === "own") {
        ownCalls++;
        if (unavailable) throw new Error("synthetic ongoing process lookup failure");
        if (failure !== null) { const change = failure; failure = null; change(); throw new Error("synthetic process lookup failure"); }
        if (empty) return { pane_id: paneId, foreground_processes: [] };
      }
      return { pane_id: paneId, foreground_processes: [{ pid: paneId === "own" ? own.pid : peer!.pid, name: "copilot", argv: ["copilot"] }] };
    });
    own.append(register(session)); peer!.append(register(other));
    writeFileSync(own.transcriptPath(), start + prompt("current history"));
    const shown = await paneConversation("own");
    ownCalls = 0; failure = () => {};
    const recovered = await paneConversation("own", undefined, { history_id: shown.history_id });
    expect(recovered.history_id).toBe(shown.history_id);
    expect(recovered.turns).toEqual(shown.turns);
    expect(ownCalls).toBe(3);
    for (const change of [() => { empty = true; }, () => own.append(register(session, "Unregistering")), () => peer!.append(register(session))]) {
      empty = false; own.append(register(session)); peer!.append(register(other)); failure = change;
      await expect(paneConversation("own", undefined, { history_id: shown.history_id })).rejects.toBeInstanceOf(ConversationUnavailable);
    }
    empty = false; peer!.append(register(session));
    writeFileSync(own.transcriptPath(other), line("session.start", { sessionId: other }) + prompt("changed history"));
    failure = () => own.append(register(other));
    const changed = await paneConversation("own", undefined, { history_id: shown.history_id });
    expect(changed.history_id).not.toBe(shown.history_id);
    expect(changed.turns[0]?.parts[0]).toEqual({ kind: "text", text: "changed history" });
    unavailable = true; ownCalls = 0;
    await expect(paneConversation("own")).rejects.toMatchObject({ diagnostic: "copilot_process_lookup_failed", message: "no_session_path" });
    expect(ownCalls).toBe(2);
    await expect(paneConversation("own", undefined, { from: "held", history_id: changed.history_id })).rejects.toMatchObject({ diagnostic: "copilot_process_lookup_failed" });
    await expect(paneConversation("own", undefined, { from: "held" })).rejects.toBeInstanceOf(HistoryChanged);
    await expect(paneConversation("own", undefined, { from: "held", history_id: shown.history_id })).rejects.toBeInstanceOf(HistoryChanged);
    await expect(paneConversation("own", undefined, { history_id: shown.history_id })).rejects.toMatchObject({ diagnostic: "copilot_report_mismatch" });
    (snapshot.panes[0] as { agent_session?: unknown }).agent_session = { agent: "copilot", kind: "id", source: "herdr:copilot", value: session };
    await expect(paneConversation("own", undefined, { from: "held", history_id: changed.history_id })).rejects.toBeInstanceOf(HistoryChanged);
    await expect(paneConversation("own", undefined, { history_id: changed.history_id })).rejects.toMatchObject({ diagnostic: "copilot_report_mismatch" });
    delete (snapshot.panes[0] as { agent_session?: unknown }).agent_session;
    unavailable = false; empty = true; ownCalls = 0;
    await expect(paneConversation("own")).rejects.toMatchObject({ diagnostic: "copilot_process_set_unproved", message: "no_session_path" });
    expect(ownCalls).toBe(1);
  }));

linuxIt("reads a Copilot pane at the page size the chat asks for", () =>
  withFixturePanes({ ownPane: "sized", peerPane: null }, async ({ own }) => {
    const asked = (conv: { turns: { role: string; parts: unknown[] }[] }) => conv.turns.filter((t) => t.role === "user").map((t) => t.parts[0]);
    own.append(register(session));
    writeFileSync(own.transcriptPath(), start + prompt("first") + answer("one") + prompt("second") + answer("two") + prompt("third") + answer("three"));
    expect(asked(await paneConversation("sized"))).toHaveLength(3);
    const newest = await paneConversation("sized", undefined, { prompts: 1 });
    expect(asked(newest)).toEqual([{ kind: "text", text: "third" }]);
    expect(asked(await paneConversation("sized", undefined, { before: newest.cursor!, prompts: 1 }))).toEqual([{ kind: "text", text: "second" }]);
  }));

linuxIt("answers a changed history, not a missing transcript, to a Copilot read whose transcript is replaced by rename while it settles", () =>
  withSelfPaneEnv("copilot-replaced-", {}, async ({ s, transcript }) => {
    const file = transcript();
    const { open } = fsp;
    let replace = false;
    s.spy(spyOn(fsp, "open").mockImplementation((async (...args: Parameters<typeof fsp.open>) => {
      const handle = await open(...args);
      if (replace && args[0] === file) {
        replace = false;
        writeFileSync(`${file}.next`, start + prompt("first") + answer("one") + prompt("second"));
        fs.renameSync(`${file}.next`, file);
      }
      return handle;
    }) as typeof fsp.open));
    const shown = await paneConversation("own");
    expect(shown.source).toBe("copilot-transcript");
    replace = true;
    await expect(paneConversation("own", undefined, { history_id: shown.history_id })).rejects.toBeInstanceOf(HistoryChanged);
    expect(replace).toBe(false);
  }));

linuxIt("answers a pending read, with no recovery that digests it on the event loop, to a Copilot read whose transcript keeps growing through every settle", () =>
  withSelfPaneEnv("copilot-growing-", {}, async ({ s, transcript, snapshots }) => {
    const file = transcript();
    const { open } = fsp;
    let writing = false;
    s.spy(spyOn(fsp, "open").mockImplementation((async (...args: Parameters<typeof fsp.open>) => {
      const handle = await open(...args);
      if (args[0] !== file) return handle;
      const stat = handle.stat.bind(handle);
      let stats = 0;
      handle.stat = (async (...rest: Parameters<typeof stat>) => {
        const taken = await stat(...rest);
        if (++stats === 2 && writing) appendFileSync(file, answer("more", "commentary"));
        return taken;
      }) as typeof handle.stat;
      return handle;
    }) as typeof fsp.open));
    const shown = await paneConversation("own");
    expect(shown.source).toBe("copilot-transcript");
    writing = true;
    await expect(paneConversation("own")).rejects.toMatchObject({ name: "ConversationReadPending" });
    writing = false;
    let before = snapshots.mock.calls.length;
    const settled = await paneConversation("own", undefined, { history_id: shown.history_id });
    const ordinary = snapshots.mock.calls.length - before;
    writing = true; before = snapshots.mock.calls.length;
    await expect(paneConversation("own", undefined, { history_id: settled.history_id })).rejects.toMatchObject({ name: "ConversationReadPending" });
    expect(snapshots.mock.calls.length - before).toBe(ordinary);
  }));

linuxIt("answers nothing from another session's file that a folder swap holds at the path through each pinned Copilot open after the verified one", () =>
  withSelfPaneEnv("copilot-swapped-", { sessions: { [session]: start + prompt("first") + answer("the pane's own answer") } }, async ({ s, root, transcript }) => {
    const folder = join(root, "session-state", session);
    const file = transcript();
    const elsewhere = join(root, "elsewhere");
    writeFiles(elsewhere, { "events.jsonl": start + prompt("first") + answer("FOREIGN SECRET") });
    let armed = false;
    const swapped = new Set<number>();
    const away = join(root, "away");
    const { openSync, closeSync } = fs;
    s.defer(() => { armed = false; });
    s.spy(spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
      const pinned = typeof args[1] === "number" && (args[1] & fs.constants.O_NOFOLLOW) !== 0;
      if (!armed || args[0] !== file || !pinned) return openSync(...args);
      if (swapped.size === 0) { fs.renameSync(folder, away); fs.renameSync(elsewhere, folder); }
      const fd = openSync(...args); swapped.add(fd); return fd;
    }) as typeof fs.openSync));
    s.spy(spyOn(fs, "closeSync").mockImplementation(((fd: number) => {
      closeSync(fd);
      if (swapped.delete(fd) && swapped.size === 0) { fs.renameSync(folder, elsewhere); fs.renameSync(away, folder); }
    }) as typeof fs.closeSync));
    expect((await paneConversation("own")).source).toBe("copilot-transcript");
    forgetTranscriptState(); armed = true;
    const answered: unknown = await paneConversation("own").catch((error: unknown) => error);
    armed = false;
    expect(JSON.stringify(answered)).not.toContain("FOREIGN");
    expect(answered).toMatchObject({ name: "ConversationReadPending" });
  }));

function failLargeRead(s: Scope, file: string, shouldFail: () => boolean, onFail: () => void) {
  s.spy(spyReadSync(({ fd, length }) => {
    if (shouldFail() && (length ?? 0) > 65536 && fs.readlinkSync(`/proc/self/fd/${fd}`) === file) {
      onFail();
      throw Object.assign(new Error("EIO"), { code: "EIO" });
    }
  }, true));
}

linuxIt("does not retain the old history when the session switches while a failed read rechecks its peers", () =>
  withSelfPaneEnv("copilot-recheck-", {
    panes: ["own", "peer"], rpc: "omo",
    sessions: { [session]: start + prompt(session), [other]: start + prompt(other) },
  }, async ({ s, log, transcript, snapshots, info }) => {
    let failing = false; let failed = false; let switched = false;
    info.mockImplementation(async (paneId) => {
      if (paneId === "peer") {
        if (failed && !switched) { appendFileSync(log, register(other)); switched = true; }
        return { pane_id: paneId, foreground_processes: [] };
      }
      return { pane_id: paneId, foreground_processes: [{ pid: process.pid, name: "copilot", argv: ["copilot"] }] };
    });
    failLargeRead(s, transcript(), () => failing, () => { failed = true; });
    const shown = await paneConversation("own");
    expect(shown.source).toBe("copilot-transcript");
    appendFileSync(transcript(), answer("long ".repeat(15000)));
    failing = true;
    const answered = await herdr.sessionSnapshot();
    snapshots.mockImplementation(async () => { throw new Error("herdr is busy"); });
    snapshots.mockResolvedValueOnce(answered);
    await expect(paneConversation("own")).rejects.toMatchObject({ name: "ConversationUnavailable", message: "transcript_missing" });
    expect(switched).toBe(false);
    snapshots.mockResolvedValue(answered); failed = false;
    await expect(paneConversation("own", undefined, { history_id: shown.history_id })).rejects.toMatchObject({ name: "ConversationUnavailable" });
    expect(switched).toBe(true);
  }));

linuxIt.each([false, true])("does not retain the old history when a peer claims its session during the failed read's recheck (peer replaced: %p)", (replaced) =>
  withSelfPaneEnv("copilot-peer-recheck-", { panes: ["own", "peer"], rpc: "omo", sessions: { [session]: start + prompt("history") } }, async ({ s, root, transcript, info }) => {
    const spawnPeer = async () => {
      const child = Bun.spawn([process.execPath, "-e", `require("node:fs").openSync(process.argv[1] + "/logs/process-100-" + process.pid + ".log", "a"); console.log("ready"); process.stdin.resume();`, root], { stdin: "pipe", stdout: "pipe" });
      s.defer(async () => { child.kill(); await child.exited; });
      expect(new TextDecoder().decode((await child.stdout.getReader().read()).value)).toContain("ready");
      const log = join(root, "logs", `process-100-${child.pid}.log`);
      appendFileSync(log, register(other));
      return { child, log };
    };
    const peer = await spawnPeer();
    const successor = await spawnPeer();
    let active = peer; let failing = false; let failed = false; let ownChecks = 0; let switched = false;
    info.mockImplementation(async (paneId) => {
      if (failed && paneId === "own" && ++ownChecks === 2) {
        if (replaced) { peer.child.kill(); await peer.child.exited; active = successor; }
        appendFileSync(active.log, register(session)); switched = true;
      }
      return { pane_id: paneId, foreground_processes: [{ pid: paneId === "own" ? process.pid : active.child.pid, name: "copilot", argv: ["copilot"] }] };
    });
    failLargeRead(s, transcript(), () => failing, () => { failed = true; });
    const shown = await paneConversation("own");
    expect(shown.source).toBe("copilot-transcript");
    appendFileSync(transcript(), answer("long ".repeat(15000)));
    failing = true;
    await expect(paneConversation("own", undefined, { history_id: shown.history_id })).rejects.toMatchObject({ name: "ConversationUnavailable" });
    expect(switched).toBe(true);
  }));

linuxIt("uses only the process home and a canonical regular file with the matching native header", () =>
  withTempDir("copilot-store-", async (root) => {
    const custom = join(root, "custom");
    const defaultHome = join(root, "user");
    const legacy = join(root, "legacy");
    const setupHome = (home: string) => {
      writeFiles(home, { [`session-state/${session}/events.jsonl`]: start + prompt("safe") });
      return join(home, "session-state", session, "events.jsonl");
    };
    const chosen = setupHome(custom);
    const defaultFile = setupHome(join(defaultHome, ".copilot"));
    const legacyFile = setupHome(legacy);
    const child = Bun.spawn(["node", "-e", `
      const { openSync, closeSync } = require("node:fs");
      const { join } = require("node:path");
      const homes = process.argv.slice(1);
      for (const home of homes) openSync(join(home, "session-state", "${session}", "inuse." + process.pid + ".hold"), "w");
      let extra; let input = "";
      process.stdin.on("data", (chunk) => {
        input += chunk;
        for (let at; (at = input.indexOf("\\n")) !== -1;) {
          const command = input.slice(0, at); input = input.slice(at + 1);
          if (command === "extra") extra = openSync(join(homes[0], "session-state", "${other}", "inuse." + process.pid + ".hold"), "w");
          if (command === "close") closeSync(extra);
          console.log("ok");
        }
      });
      console.log("ready");
    `, custom, join(defaultHome, ".copilot"), legacy], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    try {
      const reader = child.stdout.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("ready");
      const pid = child.pid;
      const cmd = async (v: string) => { child.stdin.write(`${v}\n`); expect(new TextDecoder().decode((await reader.read()).value)).toContain("ok"); };
      const env = [`COPILOT_HOME=${custom}`];
      const file = (id: unknown, e: string[] | null = env, argv = ["copilot"]) => copilotTranscriptFile(id, e, argv, pid);
      const unwritten = (e: string[] | null = env, argv = ["copilot"]) => copilotUnwrittenSession(e, argv, pid);
      expect([...heldSessions(pid, join(custom, "session-state"))!]).toEqual([session]);
      expect(file(session, [`HOME=${defaultHome}`, ...env])).toBe(chosen);
      expect(file(session, null)).toBeNull();
      expect(file("../bad")).toBeNull();
      expect(file(session, ["COPILOT_HOME=relative"])).toBeNull();
      expect(unwritten()).toBeNull();
      writeFileSync(chosen, start.replace(session, other));
      expect(file(session)).toBeNull(); expect(unwritten()).toBeNull();
      rmSync(chosen);
      expect(unwritten()).toEqual({ sessionId: session, path: chosen });
      expect(unwritten(null)).toBeNull(); expect(unwritten(["COPILOT_HOME=relative"])).toBeNull();
      for (const args of [["--resume", session], [`--resume=${session}`], ["--continue"], ["-r", session]]) {
        expect(unwritten(env, ["copilot", ...args])).toBeNull();
      }
      symlinkSync(join(root, "missing.jsonl"), chosen); expect(unwritten()).toBeNull();
      for (const makeBad of [() => symlinkSync(legacyFile, chosen), () => mkdirSync(chosen)]) {
        rmSync(chosen, { recursive: true }); makeBad();
        expect(file(session)).toBeNull(); expect(unwritten()).toBeNull();
      }
      rmSync(chosen, { recursive: true });
      expect(await Bun.spawn(["mkfifo", chosen], { stdout: "ignore", stderr: "inherit" }).exited).toBe(0);
      expect(file(session)).toBeNull();
      rmSync(chosen); writeFileSync(chosen, start);
      mkdirSync(join(custom, "session-state", other));
      await cmd("extra"); expect(file(session)).toBeNull();
      rmSync(chosen); expect(unwritten()).toBeNull();
      await cmd("close"); expect(unwritten()).toEqual({ sessionId: session, path: chosen });
      writeFileSync(chosen, ""); expect(unwritten()).toBeNull();
      writeFileSync(chosen, start);
      expect(file(session)).toBe(chosen);
      expect(file(session, [`HOME=${defaultHome}`])).toBe(defaultFile);
      expect(file(session, [`HOME=${defaultHome}`, ...env], ["copilot", "--config-dir", legacy])).toBe(legacyFile);
    } finally { child.kill(); await child.exited; }
  }));

linuxIt("keeps report-and-marker fallback for a complete CLI log without lifecycle events", () =>
  withLogFixture([session], async (f) => {
    const path = f.transcriptPath();
    writeFileSync(path, start + prompt("existing conversation"));
    const argv = ["copilot", `--resume=${session}`];
    for (const content of ["", "2026-10-23T00:00:00.000Z [INFO] CLI started\n"]) {
      f.rewrite(content);
      expect(f.binding()).toBeNull();
      expect(f.file(session, argv)).toBe(path);
      expect(f.file(null, argv)).toBeNull();
      expect(f.file(other, argv)).toBeNull();
    }
    for (const content of [register(session, "Unregistering"), "x".repeat(16 * 1024 * 1024) + "\n", "2026-10-23T00:00:00.000Z [INFO] CLI started"]) {
      f.rewrite(content); expect(f.file(session, argv)).toBeNull();
    }
    f.rewrite(register(session)); expect(f.binding()?.sessionId).toBe(session);
    f.rewrite("2026-10-23T00:00:00.000Z [INFO] CLI restarted\n");
    expect(f.file(session, argv)).toBeNull();
    expect(f.file(session, argv)).toBeNull();
    await f.command("extra");
    expect(f.file(session, argv)).toBeNull();
  }));

linuxIt("suggests --ui-server for any failure of a single Copilot started without it", () =>
  withFixturePanes({ ownHeld: [session] }, async ({ own, peer, snapshot }) => {
    writeFileSync(own.transcriptPath(), start + prompt("held history"));
    own.rewrite("2026-10-23T00:00:00.000Z [INFO] CLI started\n");
    peer!.append(register(other));
    await expect(paneConversation("own")).rejects.toMatchObject({ diagnostic: "copilot_report_missing", hint: "copilot_ui_server" });
    await expect(paneConversation("own", undefined, { history_id: "moved" })).rejects.toMatchObject({ diagnostic: "copilot_report_mismatch", hint: "copilot_ui_server" });
    peer!.append(register(session)); forgetTranscriptState();
    await expect(paneConversation("own")).rejects.toMatchObject({ diagnostic: "copilot_report_missing", hint: "copilot_ui_server" });
    (snapshot.panes[0] as { agent_session?: unknown }).agent_session = { agent: "copilot", kind: "id", source: "herdr:copilot", value: session };
    await expect(paneConversation("own")).rejects.toMatchObject({ diagnostic: "copilot_peer_conflict", hint: "copilot_ui_server" });
  }));

// server/approvals/copilot.ts: the hook Ovis gives a Copilot it starts tells its session, from the Copilot process itself
linuxIt("shows the session the hook of the Copilot in front told, and only while that very process runs it", () =>
  withFixturePanes({ ownHeld: [session] }, async ({ own, peer }) => {
    const birthOf = (pid: number) => { const b = processOwner.readProcessBirth(pid); return b.state === "identified" ? b.birth.value : null; };
    const told = { session, pid: own.pid, birth: birthOf(own.pid) };
    expect(told.birth).not.toBeNull();
    writeFileSync(own.transcriptPath(), start + prompt("held history"));
    own.rewrite("2026-10-23T00:00:00.000Z [INFO] CLI started\n");
    await expect(paneConversation("own")).rejects.toMatchObject({ diagnostic: "copilot_report_missing" });
    readToldSessions((paneId) => paneId === "own" ? told : null); forgetTranscriptState();
    const shown = await paneConversation("own");
    expect(shown.source).toBe("copilot-transcript");
    expect(JSON.stringify(shown.turns)).toContain("held history");
    for (const wrong of [{ ...told, pid: peer!.pid }, { ...told, birth: `${told.birth}0` }]) {
      readToldSessions((paneId) => paneId === "own" ? wrong : null); forgetTranscriptState();
      await expect(paneConversation("own")).rejects.toMatchObject({ diagnostic: "copilot_report_missing" });
    }
    const peerTold = { session, pid: peer!.pid, birth: birthOf(peer!.pid) };
    readToldSessions((paneId) => paneId === "own" ? told : paneId === "peer" ? peerTold : null); forgetTranscriptState();
    await expect(paneConversation("own")).rejects.toMatchObject({ diagnostic: "copilot_peer_conflict" });
    readToldSessions((paneId) => paneId === "own" ? told : null); peer!.append(register(session)); forgetTranscriptState();
    await expect(paneConversation("own")).rejects.toMatchObject({ diagnostic: "copilot_peer_conflict" });
    writeFileSync(own.transcriptPath(other), line("session.start", { sessionId: other, copilotVersion: "1.0.109" }) + prompt("switched history"));
    own.append(register(other)); forgetTranscriptState();
    expect(JSON.stringify((await paneConversation("own")).turns)).toContain("switched history");
    const real = join(own.root, "session-state", `${other}-real`);
    fs.renameSync(join(own.root, "session-state", other), real);
    symlinkSync(real, join(own.root, "session-state", other));
    peer!.append(register(session, "Unregistering")); forgetTranscriptState();
    const unproved: unknown = await paneConversation("own").catch((error: unknown) => error);
    expect(unproved).toBeInstanceOf(ConversationUnavailable);
    expect(JSON.stringify(unproved)).not.toContain("held history");
  }));

// --- Marker fallback, concurrent reads, and failure revalidation ---

linuxIt("keeps marker fallback through ordinary partial lines but rejects pending and completed revocation", () =>
  withLogFixture([session], (f) => {
    const path = f.transcriptPath();
    writeFileSync(path, start + prompt("existing conversation"));
    f.append("CLI started\n"); expect(f.file(session)).toBe(path);
    for (const tail of ["ordinary partial line", "2026-10-24T00:00:00.000Z [INFO] Writing session"]) {
      f.append(tail); expect(f.file(session)).toBe(path); expect(f.file(session)).toBe(path);
      f.append("\n"); expect(f.file(session)).toBe(path);
    }
    f.append(register(session, "Unregistering").trimEnd());
    expect(f.file(session)).toBeNull();
    expect(f.read().diagnostic).toBe("copilot_log_partial");
    f.append("\nordinary complete line\n");
    expect(f.file(session)).toBeNull();
    expect(f.read().diagnostic).toBe("copilot_session_unregistered");
    f.append("ordinary partial line");
    expect(f.read().diagnostic).toBe("copilot_session_unregistered");
  }));

linuxIt("retains the reason a warm reader lost marker fallback until a new registration", () =>
  withLogFixture([session], async (f) => {
    const argv = ["copilot", `--resume=${session}`];
    f.append("CLI started\n");
    expect(f.read(undefined, argv).session).toMatchObject({ sessionId: session, logged: false });
    f.touch(1000);
    expect(f.read(undefined, argv)).toEqual({ session: null, diagnostic: "copilot_log_metadata_changed" });
    for (const part of ["ordinary partial line", "\n"]) {
      f.append(part);
      expect(f.read(undefined, argv)).toEqual({ session: null, diagnostic: "copilot_log_metadata_changed" });
      expect(f.read(undefined, argv)).toEqual({ session: null, diagnostic: "copilot_log_metadata_changed" });
    }
    f.append(register(session));
    expect(f.read(undefined, argv).session).toMatchObject({ sessionId: session, logged: true });
    await f.command("close");
    expect(f.read(undefined, argv)).toEqual({ session: null, diagnostic: "copilot_log_missing" });
  }));

linuxIt("distinguishes no session hold from multiple session holds without using a resume argument", async () => {
  for (const held of [[], [session, other]]) {
    await withLogFixture(held, (f) => {
      f.append("CLI started\n");
      expect(f.read(undefined, ["copilot", `--resume=${session}`])).toEqual({
        session: null, diagnostic: held.length === 0 ? "copilot_marker_missing" : "copilot_marker_ambiguous",
      });
    });
  }
});

linuxIt.each(["one append", "two appends", "rewrite"] as const)("revalidates marker fallback after %s during the first log read", (scenario) =>
  withLogFixture([session], (f, s) => {
    let remaining = scenario === "one append" ? 1 : 2;
    f.append("CLI started\n");
    const reads = s.spy(spyLogRead(f.log, () => { if (remaining > 0) { remaining--; f.append("concurrent ordinary append\n"); } }));
    const raced = f.proc();
    expect(remaining).toBe(0);
    if (scenario === "one append") expect(raced).toMatchObject({ sessionId: session, logged: false }); else expect(raced).toBeNull();
    reads.mockRestore();
    if (scenario === "rewrite") { f.rewrite("replaced initial log\n"); expect(f.proc()).toBeNull(); f.append(register(session)); }
    expect(f.proc()).toMatchObject({ sessionId: session, logged: scenario === "rewrite" });
    f.append(register(session, "Unregistering")); expect(f.proc()).toBeNull();
  }));

linuxIt.each(["an unregister", "another session's register"] as const)("keeps %s seen during a raced first read when the log is rewritten to its first prefix", (seen) =>
  withLogFixture([session], (f, s) => {
    const appends = [seen === "an unregister" ? register(session, "Unregistering") : register(crypto.randomUUID()), "concurrent ordinary append\n"];
    f.append("CLI started\n");
    const reads = s.spy(spyLogRead(f.log, () => { if (appends.length > 0) f.append(appends.shift()!); }));
    expect(f.proc()).toBeNull(); expect(appends).toHaveLength(0);
    reads.mockRestore();
    f.rewrite("CLI started\nrewritten line\n"); expect(f.proc()).toBeNull();
  }));

linuxIt("does not take a log rewritten during a raced bootstrap's next read as its continuation", () =>
  withLogFixture([session], (f, s) => {
    const appends = [register(session, "Unregistering"), "concurrent ordinary append\n"];
    let rewrite = false;
    f.append("CLI started\n");
    const reads = s.spy(spyLogRead(f.log, () => {
      const next = appends.shift();
      if (next !== undefined) f.append(next);
      else if (rewrite) { rewrite = false; f.rewrite("rewritten\n" + "o".repeat(200) + "\n"); }
    }));
    expect(f.proc()).toBeNull(); expect(appends).toHaveLength(0);
    rewrite = true; expect(f.proc()).toBeNull(); expect(rewrite).toBe(false);
    reads.mockRestore(); expect(f.proc()).toBeNull();
  }));

linuxIt.each([false, true].flatMap((registered) => (["descriptor read", "stat"] as const).map((kind) => ({ registered, kind }))))(
  "revalidates registered=$registered evidence after temporary $kind failure", ({ registered, kind }) =>
    withLogFixture([session], (f, s) => {
      let fail = false;
      f.append(registered ? register(session) : "CLI started\n");
      if (kind === "stat") {
        const stat = fs.statSync(f.log);
        s.spy(spyOn(Date, "now").mockReturnValue(Math.ceil(Math.max(stat.mtimeMs, stat.ctimeMs)) + 5000));
      }
      const original = f.proc();
      expect(original?.sessionId).toBe(session);
      s.spy(kind === "descriptor read"
        ? spyReadlink((p, target) => { if (fail && p.startsWith(`/proc/${f.pid}/fd/`) && target.toString() === f.log) throw Object.assign(new Error("fixture temporary descriptor read failure"), { code: "EIO" }); })
        : spyStatFail(f.log, () => fail, "ENOENT"));
      fail = true;
      expect(f.proc()).toBeNull();
      if (kind === "descriptor read") expect(f.read().diagnostic).toBe("copilot_log_read_raced");
      fail = false;
      const recovered = f.proc();
      expect(recovered?.sessionId).toBe(session);
      expect(recovered?.logged).toBe(registered);
      if (original?.logged && recovered?.logged) expect(recovered.generation).toBe(original.generation);
      if (kind === "descriptor read") {
        fail = true; f.append(register(session, "Unregistering")); expect(f.proc()).toBeNull();
        fail = false; expect(f.proc()).toBeNull();
        f.rewrite("rewritten ordinary log\n"); expect(f.proc()).toBeNull();
      } else {
        f.append(register(session, "Unregistering")); fail = true; expect(f.proc()).toBeNull();
        fail = false; expect(f.proc()).toBeNull();
        f.append("ordinary append after unregister\n"); expect(f.proc()).toBeNull();
      }
    }));

linuxIt.each([false, true].flatMap((registered) => [1, 2].map((writes) => ({ registered, writes }))))(
  "recovers registered=$registered continuity after $writes concurrent log appends", ({ registered, writes }) =>
    withLogFixture([session], (f, s) => {
      let remaining = writes;
      writeFileSync(f.transcriptPath(), start + prompt("existing conversation"));
      f.append(registered ? register(session) : "CLI started\n");
      const original = f.proc(); expect(original?.sessionId).toBe(session);
      s.spy(spyLogRead(f.log, (pos) => { if (pos === 0 && remaining > 0) { remaining--; f.append("concurrent ordinary append\n"); } }));
      const raced = f.proc();
      expect(remaining).toBe(0);
      if (writes === 1) expect(raced?.sessionId).toBe(session); else expect(raced).toBeNull();
      const recovered = f.proc();
      expect(recovered?.sessionId).toBe(session);
      expect(recovered?.logged).toBe(registered);
      if (original?.logged && recovered?.logged) expect(recovered.generation).toBe(original.generation);
      f.append(register(session, "Unregistering")); expect(f.proc()).toBeNull();
      f.append("ordinary append after unregister\n"); expect(f.proc()).toBeNull();
    }));

linuxIt("does not fall back to a stale marker when the first log read races and its descriptor disappears", () =>
  withLogFixture([session], async (f, s) => {
    const path = f.transcriptPath();
    const realLink = fs.readlinkSync;
    let missing = false;
    writeFileSync(path, start + prompt("stale held conversation"));
    f.append(register(other));
    const reads = s.spy(spyLogRead(f.log, (pos) => { if (!missing && pos === 0) { f.append("concurrent ordinary append\n"); missing = true; } }, realLink));
    const links = s.spy(spyReadlink((p, target) => {
      if (missing && p.startsWith(`/proc/${f.pid}/fd/`) && target.toString() === f.log) throw Object.assign(new Error("fixture log descriptor closed"), { code: "ENOENT" });
    }));
    expect(f.file(session)).toBeNull(); expect(missing).toBe(true);
    reads.mockRestore(); links.mockRestore();
    await f.command("close"); expect(f.file(session)).toBeNull();
    await f.command("open"); f.rewrite("ordinary complete line\n"); expect(f.file(session)).toBeNull();
    f.append(register(session)); expect(f.file(session)).toBe(path);
  }));

linuxIt("bypasses unchanged metadata after a failed read and revalidates the full prefix", () =>
  withLogFixture([], (f, s) => {
    freezeLogClock(s, f.log, -5000);
    let fail = false;
    s.spy(spyStatFail(f.log, () => fail, "EIO"));
    f.rewrite(register(session));
    const original = f.binding(); expect(original?.sessionId).toBe(session);
    fail = true; expect(f.binding()).toBeNull();
    fail = false; f.rewrite(register(other));
    expect(f.binding()?.sessionId).toBe(other);
    expect(f.binding()?.generation).not.toBe(original?.generation);
  }));

linuxIt.each(["rewrite", "gap"] as const)("recovers foreground discovery after a log %s", (scenario) =>
  withLogFixture([], (f) => {
    let modifiedAt = Date.now();
    const rewriteTimed = (content: string) => { f.rewrite(content); modifiedAt += 1000; fs.utimesSync(f.log, modifiedAt / 1000, modifiedAt / 1000); };
    f.append(register(session));
    const original = f.binding(); expect(original?.sessionId).toBe(session);
    if (scenario === "rewrite") {
      rewriteTimed(register(other)); expect(f.binding()?.sessionId).toBe(other);
      rewriteTimed(register(session)); expect(f.binding()?.sessionId).toBe(session); expect(f.binding()?.generation).not.toBe(original?.generation);
      rewriteTimed(register(other) + "unrelated\n"); expect(f.binding()?.sessionId).toBe(other);
      const replaced = f.binding();
      f.append("ordinary append\n"); expect(f.binding()?.generation).toBe(replaced?.generation);
    } else {
      f.append("unrelated\n".repeat(2 * 1024 * 1024)); expect(f.binding()).toBeNull();
      f.append(register(session, "Unregistering") + register(other)); expect(f.binding()?.sessionId).toBe(other);
      f.append("unrelated\n".repeat(2 * 1024 * 1024) + register(session));
      expect(f.binding()?.sessionId).toBe(session); expect(f.binding()?.generation).not.toBe(original?.generation);
    }
  }));

linuxIt("detects a growing mid-log rewrite with unchanged boundary bytes", () =>
  withLogFixture([], (f) => {
    const pad = "ordinary line\n".repeat(6000);
    f.rewrite(pad + register(session) + pad);
    const original = f.binding(); expect(original?.sessionId).toBe(session);
    f.rewrite(pad + register(other) + pad + "append\n");
    expect(f.binding()?.sessionId).toBe(other);
    expect(f.binding()?.generation).not.toBe(original?.generation);
  }));

linuxIt("reuses unchanged lifecycle log checks without reading the prefix again", () =>
  withLogFixture([], (f, s) => {
    const reads = s.spy(spyOn(fs, "readSync"));
    const clock = s.spy(spyOn(Date, "now"));
    const ageLog = () => { const stat = fs.statSync(f.log); clock.mockReturnValue(Math.ceil(Math.max(stat.mtimeMs, stat.ctimeMs)) + 5000); };
    f.append(register(session)); ageLog();
    const original = f.binding(); expect(original?.sessionId).toBe(session);
    reads.mockClear(); expect(f.binding()?.generation).toBe(original?.generation); expect(reads.mock.calls).toHaveLength(0);
    clock.mockReturnValue(Date.now() - 1000); expect(f.binding()?.sessionId).toBe(session); expect(reads.mock.calls.length).toBeGreaterThan(0);
    reads.mockClear(); expect(f.binding()?.sessionId).toBe(session); expect(reads.mock.calls).toHaveLength(0);
    for (const tail of ["ordinary partial line", register(other).trimEnd()]) {
      f.append(tail); ageLog();
      const partial = f.binding();
      expect(partial?.sessionId).toBe(tail.startsWith("ordinary") ? session : undefined);
      reads.mockClear(); expect(f.binding()?.generation).toBe(partial?.generation); expect(reads.mock.calls).toHaveLength(0);
      f.append("\n");
    }
    expect(f.binding()?.sessionId).toBe(other);
  }));

linuxIt.each([2000, 3000])("checks the unchanged-log timestamp boundary at exactly %dms", (age) =>
  withLogFixture([], (f, s) => {
    freezeLogClock(s, f.log, -age);
    const reads = s.spy(spyOn(fs, "readSync"));
    f.rewrite(register(session));
    const original = f.binding(); expect(original?.sessionId).toBe(session);
    reads.mockClear(); expect(f.binding()?.generation).toBe(original?.generation);
    if (age === 2000) expect(reads.mock.calls.length).toBeGreaterThan(0); else expect(reads.mock.calls).toHaveLength(0);
  }));

linuxIt.each(["mtime", "ctime", "both"] as const)("rechecks an immediate same-size rewrite with racy %s without utimes", (recent) =>
  withLogFixture([], (f, s) => {
    const { now, clock } = freezeLogClock(s, f.log, recent === "ctime" ? -5000 : 0, recent === "mtime" ? -5000 : 0);
    f.rewrite(register(session));
    const original = f.binding(); expect(original?.sessionId).toBe(session);
    f.rewrite(register(other)); clock.mockReturnValue(now + 5000);
    const replacement = f.binding();
    expect(replacement?.sessionId).toBe(other);
    expect(replacement?.generation).not.toBe(original?.generation);
    for (let i = 0; i < 100; i += 1) expect(f.binding()?.sessionId).toBe(other);
  }));

linuxIt("refuses lifecycle logs past the hash cap without reading them or falling back to a held marker", () =>
  withLogFixture([session], (f, s) => {
    const reads = s.spy(spyOn(fs, "readSync"));
    writeFileSync(f.transcriptPath(), start + prompt("old session"));
    f.append(register(session)); expect(f.binding()?.sessionId).toBe(session);
    const fd = fs.openSync(f.log, "r+");
    try { fs.ftruncateSync(fd, 64 * 1024 * 1024); } finally { fs.closeSync(fd); }
    f.append("\n" + register(other));
    reads.mockClear();
    expect(f.binding()).toBeNull();
    expect(f.file(session)).toBeNull();
    expect(reads.mock.calls).toHaveLength(0);
    f.rewrite(register(other)); expect(f.binding()?.sessionId).toBe(other);
  }));

// --- Malformed transcript rejection & partial/ambiguous/multi-hold logs ---

it.each([
  { toolRequests: ["unreadable request"] },
  { content: "", toolRequests: { toolCallId: "call", name: "shell" } },
  { content: "readable prose", toolRequests: [null] },
  { toolRequests: [{}] },
  { toolRequests: [{ toolCallId: 123, name: "shell" }] },
  { toolRequests: [{ toolCallId: "../invalid", name: "shell" }] },
  { toolRequests: [{ toolCallId: "call", name: 123 }] },
  { toolRequests: [{ toolCallId: "call", name: "shell", arguments: [] }] },
])("rejects unsupported tool request containers and entries: %j", (data) =>
  withTranscript("copilot-unreadable-tool-", (path) => {
    writeFileSync(path, start + line("assistant.message", data));
    expect(() => transcriptPage("copilot-transcript", path)).toThrow(ConversationUnavailable);
  }));

it.each([
  line("user.message", { content: [{ type: "text", text: "unsupported" }] }),
  line("assistant.message", { content: [{ type: "text", text: "unsupported" }] }),
  line("user.message", {}),
  JSON.stringify({ type: "assistant.message", data: [] }) + "\n",
  "malformed complete record\n",
])("rejects unreadable history instead of returning an empty native chat: %s", (record) =>
  withTranscript("copilot-unreadable-", (path) => {
    writeFileSync(path, start);
    expect(transcriptPage("copilot-transcript", path).turns).toEqual([]);
    appendFileSync(path, record);
    expect(() => transcriptPage("copilot-transcript", path)).toThrow("transcript_unreadable");
  }));

linuxIt("keeps complete bindings through safe partial lines but blocks unfinished switches", () =>
  withLogFixture([], (f) => {
    f.append(register(session));
    const original = f.binding();
    for (const tail of ["ordinary partial line", "2026-10-24T00:00:00.000Z [INFO] Writing session"]) {
      f.append(tail);
      expect(f.binding()?.generation).toBe(original?.generation);
      expect(f.binding()?.sessionId).toBe(session);
      f.append("\n"); expect(f.binding()?.sessionId).toBe(session);
    }
    f.append(register(other).trimEnd()); expect(f.binding()).toBeNull();
    f.append("\n"); expect(f.binding()?.sessionId).toBe(other);
  }));

linuxIt("recovers from an ambiguous unregister only after a fresh registration", () =>
  withLogFixture([], (f) => {
    f.append(register(session) + register(other) + register(session, "Unregistering"));
    expect(f.binding()).toBeNull(); expect(f.binding()).toBeNull();
    f.append("ordinary append\n"); expect(f.binding()).toBeNull();
    f.append(register(session)); expect(f.binding()?.sessionId).toBe(session);
    f.append(register(session, "Unregistering")); expect(f.binding()).toBeNull();
    f.append(register(other)); expect(f.binding()?.sessionId).toBe(other);
  }));

linuxIt("keeps an initially incomplete log unavailable after its descriptor closes", () =>
  withLogFixture([session], async (f) => {
    const path = f.transcriptPath();
    writeFileSync(path, start + prompt("existing conversation"));
    f.rewrite(register(session, "Unregistering").trimEnd()); expect(f.file(session)).toBeNull();
    await f.command("close"); expect(f.file(session)).toBeNull();
    await f.command("open"); f.rewrite("ordinary complete line\n");
    expect(f.file(session)).toBeNull(); expect(f.file(session)).toBeNull();
    f.append(register(session)); expect(f.file(session)).toBe(path);
  }));

linuxIt("follows process-owned foreground evidence through fork and switch-back with multiple holds", () =>
  withLogFixture([session, other], (f) => {
    const args = ["copilot", "--resume", session];
    for (const id of [session, other]) writeFileSync(f.transcriptPath(id), line("session.start", { sessionId: id }) + prompt(id));
    f.append(register(session));
    expect(heldSessions(f.pid, join(f.root, "session-state"))?.size).toBe(2);
    expect(f.binding()?.sessionId).toBe(session);
    expect(f.file(null, args)).toBe(f.transcriptPath(session));
    for (let n = 0; n < 17; n++) { f.append(`unrelated ${".".repeat(1024 * 1024)}\n`); expect(f.binding()?.sessionId).toBe(session); }
    expect(f.binding()?.sessionId).toBe(session);
    f.append(register(session, "Unregistering") + register(other));
    expect(f.binding()?.sessionId).toBe(other);
    expect(f.file(session, args)).toBeNull();
    expect(f.file(other, args)).toBe(f.transcriptPath(other));
    f.append(register(other, "Unregistering") + register(session)); expect(f.binding()?.sessionId).toBe(session);
    f.append("ordinary partial line"); expect(f.binding()?.sessionId).toBe(session);
    f.append("\n"); expect(f.binding()?.sessionId).toBe(session);
    f.append(register(other).trimEnd()); expect(f.binding()).toBeNull();
    expect(f.file(session, args)).toBeNull();
  }));

it("keeps a recorded turn whole when the pictures Copilot interned in it pass the page window (#2478)", () =>
  withTempDir("copilot-page-split-", (dir) => {
    const recorded = readFileSync(new URL("./fixtures/copilot-recorded.jsonl", import.meta.url), "utf8").split("\n").filter(Boolean);
    const complete = recorded.findIndex((record) => record.includes('"tool.execution_complete"'));
    const picture = (n: number) => JSON.stringify({ type: "session.binary_asset", data: { assetId: `sha256:${String(n).repeat(64)}`, type: "image", mimeType: "image/png", byteLength: 6_700_000, data: "A".repeat(9 * 1024 * 1024) }, id: crypto.randomUUID(), timestamp: "2026-01-01T00:00:00.000Z", parentId: null });
    const path = join(dir, "events.jsonl");
    const earlier = recorded.filter((r) => /"type":"(user\.message|assistant\.message)"/.test(r) && !r.includes('toolRequests":[{'))
      .map((r) => r.replace("Recorded fixture text.", "Earlier turn."));
    writeFileSync(path, [recorded[0]!, ...earlier, ...recorded.slice(1, complete), picture(1), picture(2), ...recorded.slice(complete)].join("\n") + "\n");
    expect(statSync(path).size).toBeGreaterThan(16 * 1024 * 1024);
    const whole = parseCopilotTranscript(readFileSync(path, "utf8"));
    expect(whole.map((t) => t.role)).toEqual(["user", "assistant", "user", "assistant"]);
    const latest = transcriptPage("copilot-transcript", path, { prompts: 1 });
    expect(latest.turns).toEqual(whole.slice(2));
    expect(latest.turns[1]?.parts[0]).toMatchObject({ kind: "tool", name: "shell", output: "Recorded fixture text." });
    expect(latest.cursor).not.toBeNull();
    expect(transcriptPage("copilot-transcript", path, { before: latest.cursor!, prompts: 1 }).turns).toEqual(whole.slice(0, 2));
    appendFileSync(path, JSON.stringify({ type: "assistant.message", data: { content: "Appended answer.", toolRequests: [], phase: "final_answer" }, id: crypto.randomUUID(), timestamp: "2026-01-01T00:00:01.000Z", parentId: null }) + "\n");
    let read = 0;
    const counting = spyReadSync(({ count }) => { read += count; });
    let grown: ReturnType<typeof transcriptPage>;
    try { grown = transcriptPage("copilot-transcript", path, { prompts: 1 }); } finally { counting.mockRestore(); }
    expect(read).toBeGreaterThan(0);
    expect(read).toBeLessThan(2 * 64 * 1024);
    expect(grown.turns).toEqual(parseCopilotTranscript(readFileSync(path, "utf8")).slice(2));
    expect(grown.turns.at(-1)?.parts.at(-1)).toEqual({ kind: "text", text: "Appended answer.", phase: "final_answer" });
    const rewritten = readFileSync(path, "utf8").replace("Appended answer.", "Rewritten answer");
    writeFileSync(path, rewritten);
    expect(transcriptPage("copilot-transcript", path, { prompts: 1 }).turns).toEqual(parseCopilotTranscript(rewritten).slice(2));
    const later = recorded.find((r) => r.includes('"user.message"'))!.replace("Recorded fixture text.", "Later prompt.");
    appendFileSync(path, [later, picture(3), picture(4)].join("\n") + "\n");
    expect(transcriptPage("copilot-transcript", path, { prompts: 1 }).turns).toEqual(parseCopilotTranscript(readFileSync(path, "utf8")).slice(-1));
    expect(() => parseCopilotTranscript(`\u0000copilot-set-aside:12\n${recorded[1]}\n`)).toThrow();
  }));
