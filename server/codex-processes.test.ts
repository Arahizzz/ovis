import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import { appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { asCodexTitle, codexOpenRollout, codexTranscriptPath, limitCodexHistoryForTests } from "./codex.ts";
import * as codexModule from "./codex.ts";
import * as conversationModule from "./conversation.ts";
import { paneTranscript } from "./conversation.ts";
import * as processStart from "./process-start.ts";
import { processStartedAt } from "./process-start.ts";
import * as kiro from "./kiro-terminal.ts";
import * as tmux from "./tmux-terminal.ts";
import * as restartManager from "./windows-restart-manager.ts";
import * as herdr from "./herdr/client.ts";
import { startFakeUnixRpc, withEnv, writeFiles, type FakeUnixRpcServer } from "./server-test-helpers.ts";
import type { SessionSnapshot } from "../shared/protocol.ts";

type FgProc = { pid: number; name?: string; argv?: string[] };
type RolloutRecord = { type: string; payload: Record<string, unknown>; timestamp?: string };
type Pane = SessionSnapshot["panes"][number];

const thread = "01a0c7a1-56d9-7e20-9f08-f7a2d973bc01";
const answer = "This specific native conversation belongs to the selected Codex process, not whichever session was updated last.";
const other = "01a16b22-7e1f-7072-8897-d5e46a0d5f1f";
const otherAnswer = "An answer of the other folder's conversation, which this pane resumed through the picker.";
/** The title Codex 0.163.0 sets with its thread-id item: the id shortened to 29 characters. */
const shortened = `Use the other folder | elsewhere | ${other.slice(0, 29)}...`;
const LIVE: FgProc[] = [{ pid: 2147483647, argv: ["/usr/bin/codex"] }];
const picker: FgProc[] = [{ pid: 2147483647, argv: ["codex", "resume", "--all"] }];
const KIRO_PID = 2147483647;
const KIRO_FG: FgProc[] = [{ pid: KIRO_PID, argv: ["zsh (kiro-cli-term)"] }];
const KIRO_LIVE = { pid: 2147483646, argv: ["codex"], identity: "10:1,20:1,2147483646:1" };
const REMOTE_FLAGS: readonly [string, readonly string[]][] = [
  ["--remote", ["--remote", "ws://fixture.invalid:4500"]],
  ["--remote=ws://fixture.invalid:4500", ["--remote=ws://fixture.invalid:4500"]],
];

let root: string, home: string, path: string, screen: string;
let peerScreens: Map<string, string | Error>, foreground: FgProc[], foregrounds: Map<string, FgProc[]>;
let rpc: FakeUnixRpcServer, socketBefore: string | undefined;
let title: string | null, unlabelled: boolean, shellPid: number | undefined, ownReads: number;
let agentFolders: { cwd?: string; foreground_cwd?: string; agent?: string };
let reportedSession: { source: string; agent: string; kind: string; value: string } | null;
let processReads: (FgProc[] | null)[], failedReads: Set<number>;
const children: ReturnType<typeof Bun.spawn>[] = [];

const isLinux = process.platform === "linux";
const isPosix = isLinux || process.platform === "darwin";
const linuxIt = it.skipIf(!isLinux);
const posixIt = it.skipIf(!isPosix);
const heldIt = (name: string, test: () => Promise<void>) => posixIt(name, test, 20_000);
const shortIt = posixIt;

// --- DB, rollout, pane, spy & screen helpers ---

function withDb(fn: (db: Database) => void): void {
  const db = new Database(join(home, "state_5.sqlite"));
  try { fn(db); } finally { db.close(); }
}

const jsonl = (entries: readonly RolloutRecord[]): string => `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`;
const ev = (payload: Record<string, unknown>, timestamp?: string): RolloutRecord =>
  timestamp === undefined ? { type: "event_msg", payload } : { timestamp, type: "event_msg", payload };
const resp = (payload: Record<string, unknown>): RolloutRecord => ({ type: "response_item", payload });
const said = (type: "user_message" | "agent_message", message: string): RolloutRecord => ev({ type, message });
const turnRecs = (id: string, prompt: string, reply: string, finished = true): RolloutRecord[] => [
  said("user_message", prompt),
  ev({ type: "item_completed", turn_id: id, item: { type: "UserMessage", content: [{ type: "input_text", text: prompt }] } }),
  said("agent_message", reply),
  ...(finished ? [ev({ type: "task_complete", turn_id: id, last_agent_message: reply })] : []),
];
const writeRollout = (file: string, id: string, records: readonly RolloutRecord[], meta: Record<string, unknown> = {}): void =>
  writeFileSync(file, jsonl([{ type: "session_meta", payload: { id, cwd: root, ...meta } }, ...records]));
const appendRecs = (file: string, records: readonly RolloutRecord[]): void => appendFileSync(file, jsonl(records));
const ownThread = (records: readonly RolloutRecord[], meta: Record<string, unknown> = {}): void => writeRollout(path, thread, records, meta);
const insertThread = (id: string, file: string, cwd = root, created = 2, updated = created, source = "cli", role: string | null = null, archived = 0): void =>
  withDb((db) => db.query("INSERT INTO threads (id, rollout_path, cwd, archived, agent_role, created_at, updated_at, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(id, file, cwd, archived, role, created, updated, source));

function addThread(id: string, records: readonly (string | RolloutRecord)[], opts: { cwd?: string; created?: number; updated?: number; source?: string; meta?: Record<string, unknown> } = {}): string {
  const cwd = opts.cwd ?? root;
  if (cwd !== root) mkdirSync(cwd, { recursive: true });
  const file = join(home, "sessions", `rollout-${id}.jsonl`);
  writeRollout(file, id, records.map((r) => typeof r === "string" ? said("agent_message", r) : r), { cwd, ...(opts.source ? { source: opts.source } : {}), ...opts.meta });
  insertThread(id, file, cwd, opts.created ?? 2, opts.updated ?? opts.created ?? 2, opts.source ?? "cli");
  return file;
}
const otherFolderThread = (messages: { type: string; message: string }[] = [{ type: "agent_message", message: otherAnswer }]): string =>
  addThread(other, messages.map((m) => ev(m)), { cwd: join(root, "elsewhere") });
const elsewhereThread = (id: string, records: readonly (string | RolloutRecord)[], source = "cli"): string =>
  addThread(id, records, { cwd: join(root, `elsewhere-${id.slice(-4)}`), source });
const folderThread = (id: string, records: readonly RolloutRecord[], updated = 1, created = 1): string =>
  addThread(id, records, { created, updated });
const finishedRollout = (file: string, id: string, turns: readonly (readonly [string, string])[]): void =>
  writeRollout(file, id, turns.flatMap(([p, r], at) => turnRecs(`turn-${at}`, p, r)));

const fixturePane = (id = root, cwd = root, extra: Partial<Pane> = {}): Pane => ({
  pane_id: id, workspace_id: root, tab_id: root, terminal_id: id,
  agent: "codex", agent_status: "working", cwd, focused: false, revision: 0, ...extra,
});
const unlabelledPane = (id = root, extra: Partial<Pane> = {}): Pane => ({
  pane_id: id, workspace_id: root, tab_id: root, terminal_id: id,
  agent_status: "unknown", cwd: root, focused: false, revision: 0, ...extra,
});
const snap = (panes: Pane[] = [fixturePane()]): SessionSnapshot => ({
  panes, workspaces: [], tabs: [], agents: [], layouts: [], protocol: 1, version: "test",
});
const fresh = (pid: number): FgProc[] => [{ pid, argv: ["/usr/bin/codex"] }];
const transcriptPath = async (...args: Parameters<typeof codexTranscriptPath>) => (await codexTranscriptPath(...args))?.path ?? null;
const resolveHow = (panes: Pane[] = [fixturePane()], proofs?: Map<string, string>) =>
  codexTranscriptPath(root, root, home, panes, false, false, proofs);
const resolve = async (panes: Pane[] = [fixturePane()], proofs?: Map<string, string>) =>
  (await resolveHow(panes, proofs))?.path ?? null;
const resolvePair = (peerId = "peer", peerOverrides: Partial<Pane> = {}) =>
  transcriptPath(root, root, home, [fixturePane(), fixturePane(peerId, root, peerOverrides)]);
const expectNoSession = async (snapshot: SessionSnapshot, homeArg: string | null = home, known?: unknown): Promise<void> => {
  await expect(paneTranscript(root, homeArg ?? undefined, snapshot, undefined, undefined, undefined, undefined, undefined, known as never)).rejects.toMatchObject({ message: "no_session_path" });
};
const expectTranscript = async (snapshot: SessionSnapshot, homeArg: string | null = home, known?: unknown) =>
  expect(await paneTranscript(root, homeArg ?? undefined, snapshot, undefined, undefined, undefined, undefined, undefined, known as never)).toMatchObject({ source: "codex-transcript", path });
const expectNullScreens = async (screens: readonly string[]) => {
  for (const shown of screens) { screen = shown; expect(await resolve()).toBeNull(); }
};
const expectReadCached = (file: string) => countCalls(fs, "readSync", async (reads) => {
  const [first, weighed] = await reads(), [second, unchanged] = await reads();
  appendRecs(file, [ev({ type: "token_count", info: "one more" })]);
  const [third, changed] = await reads();
  expect([first, second, third]).toEqual([path, path, path]);
  expect([weighed > unchanged, changed > unchanged]).toEqual([true, true]);
});

async function withSpies<T>(spies: { mockRestore(): void }[], fn: () => Promise<T> | T): Promise<T> {
  try { return await fn(); } finally { for (const spy of spies) spy.mockRestore(); }
}

function asOnMac() {
  const wrapper = kiro.kiroWrapper, nestedPane = kiro.kiroNested;
  const spies = [
    spyOn(kiro, "kiroWrapper").mockImplementation((info) => wrapper(info, "darwin")),
    spyOn(kiro, "kiroNested").mockImplementation((info, labelled) => nestedPane(info, labelled, "darwin")),
  ];
  return { mockRestore: () => { for (const spy of spies) spy.mockRestore(); } };
}

async function withKiro<T>(
  fn: (nested: ReturnType<typeof spyOn<typeof kiro, "kiroCodexProcess">>) => Promise<T>,
  defaultResult: { pid: number; argv: string[]; identity: string } | null = KIRO_LIVE,
): Promise<T> {
  foreground = [...KIRO_FG];
  shellPid = KIRO_PID;
  const mac = asOnMac();
  const nested = spyOn(kiro, "kiroCodexProcess").mockResolvedValue(defaultResult);
  return withSpies([nested, mac], () => fn(nested));
}

const HEADER = (version = "0.164.0") => [`  >_ OpenAI Codex (v${version})`, "     /tmp/proj", ""];
const FOOTER = "  Worked for 12s • 7:05 PM";
const IDLE = ["", "", "", "› Ask Codex to do anything", "", "  GPT-6-Luna low · /tmp/proj · Write a script", "  ← for agents · ? for shortcuts"];
const IDLE_SHORT = ["", "", "", "› Ask Codex to do anything", "", "  GPT-6-Luna low · /tmp/proj", "  ← for agents · ? for shortcuts"];
const codexScreen = (body: string, version = "0.165.0"): string => `OpenAI Codex (v${version})\n\n${body}\n\n› `;
const footed = (prompt: readonly string[], body: readonly string[], clock = "7:05 PM", top: readonly string[] = HEADER()): string =>
  [...top, ...prompt, "", "", ...body, "", `  Worked for 1s • ${clock}`, "", "", "", "› Ask Codex to do anything", "",
    "  GPT-6-Luna low · /tmp/proj · Reply with one word", "  ← for agents · ? for shortcuts"].join("\n");
const workingScreen = (rows: readonly string[], prompt: string | null, seconds = 12): string =>
  [...rows, ...(prompt === null ? [] : ["", `› ${prompt}`]), "", `• Working (${seconds}s • esc to interrupt)`, "",
    "› Ask Codex to do anything", "", "  GPT-6-Luna low · /tmp/proj", "  ← for agents · ? for shortcuts"].join("\n");

const wrapped = (lead: string, text: string, indent = "  "): string[] => {
  const rows: string[] = [];
  let row = lead;
  for (const word of text.split(" ")) {
    if (row.length + word.length + 1 > 96 && row.trim() !== "") { rows.push(row.trimEnd()); row = indent; }
    row += `${word} `;
  }
  return [...rows, row.trimEnd()];
};

async function withLockScanSpy(onLockDir: (scan: number) => string[] | undefined, fn: (getScans: () => number) => Promise<void>): Promise<void> {
  const list = fs.readdirSync;
  let scans = 0;
  const scan = spyOn(fs, "readdirSync").mockImplementation(((directory: string, ...rest: unknown[]) => {
    if (String(directory).endsWith("thread-writer-locks")) {
      const override = onLockDir(++scans);
      if (override !== undefined) return override;
    }
    return (list as (...args: unknown[]) => unknown)(directory, ...rest);
  }) as typeof fs.readdirSync);
  return withSpies([scan], () => fn(() => scans));
}

async function countCalls<T extends object, K extends keyof T>(target: T, method: K, fn: (measure: () => Promise<readonly [string | null, number]>) => Promise<void>): Promise<void> {
  const spy = spyOn(target, method as never);
  return withSpies([spy], () => fn(async () => {
    const from = spy.mock.calls.length;
    const found = await resolve();
    return [found, spy.mock.calls.length - from] as const;
  }));
}

// --- Process fixture helpers ---

async function firstLine(stdout: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stdout.getReader(), decoder = new TextDecoder();
  let text = "";
  try {
    while (!text.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } finally { reader.releaseLock(); }
  return text;
}

const stopChild = async (child: ReturnType<typeof Bun.spawn>): Promise<void> => { child.kill(); await child.exited; };

async function spawnNodeCodex(script: string, args: string[], env: Record<string, string | undefined>): Promise<ReturnType<typeof Bun.spawn>> {
  const node = Bun.which("node");
  if (node === null) throw new Error("node is required for the Codex process fixture");
  const child = Bun.spawn(["/bin/bash", "-c", `exec -a "$1" "$2" -e '${script}' "\${@:3}"`, "fixture", join(root, "codex"), node, ...args],
    { stdin: "pipe", stdout: "pipe", stderr: "pipe", env });
  children.push(child);
  expect(await firstLine(child.stdout)).toBe("READY\n");
  return child;
}
const runningCodex = (resume = false, env = process.env) =>
  spawnNodeCodex('process.stdout.write("READY\\n"); process.stdin.resume()', resume ? ["resume", thread] : [], env);
const codexHolding = (...rollouts: string[]) =>
  spawnNodeCodex('globalThis.held = process.argv.slice(1).map(p => require("node:fs").openSync(p, "r")); process.stdout.write("READY\\n"); process.stdin.resume()', rollouts, { ...process.env, CODEX_HOME: home });

async function holding(ids: string[], kind: "readable" | "unreadable"): Promise<ReturnType<typeof Bun.spawn>> {
  const folder = join(home, "thread-writer-locks");
  mkdirSync(folder, { recursive: true });
  const py = "import ctypes, fcntl, sys\nfiles = [open(p, 'a+') for p in sys.argv[2:]]\nfor f in files: fcntl.flock(f, fcntl.LOCK_EX)\nif sys.argv[1] == 'unreadable': ctypes.CDLL(None).prctl(4, 0, 0, 0, 0)\nprint('READY', flush=True)\nsys.stdin.read()";
  const child = Bun.spawn(["python3", "-c", py, kind, ...ids.map((id) => join(folder, `${id}.lock`))], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  children.push(child);
  expect(await firstLine(child.stdout)).toBe("READY\n");
  return child;
}
const loaded = (...ids: string[]) => holding(ids, "readable");
const loadedUnreadably = (...ids: string[]) => holding(ids, "unreadable");

async function loadedByExec(id: string): Promise<ReturnType<typeof Bun.spawn>> {
  const folder = join(home, "thread-writer-locks");
  mkdirSync(folder, { recursive: true });
  const bin = mkdtempSync(join(root, "exec-run-"));
  writeFileSync(join(bin, "exec"), "");
  const py = "import fcntl, os, sys\nlock = os.open(sys.argv[1], os.O_WRONLY | os.O_APPEND | os.O_CREAT)\nfcntl.flock(lock, fcntl.LOCK_EX)\nos.set_inheritable(lock, True)\nos.execv('/bin/cat', [os.path.join(sys.argv[2], 'codex'), 'exec', '-'])";
  const child = Bun.spawn(["python3", "-c", py, join(folder, `${id}.lock`), bin], { cwd: bin, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  children.push(child);
  child.stdin.write("READY\n");
  await child.stdin.flush();
  expect(await firstLine(child.stdout)).toBe("READY\n");
  return child;
}

async function besideOwnServer(socket: string, listen: string, held: string[], locked: string[], options: { readonly bound?: string; readonly child?: boolean } = {}): Promise<number> {
  const bin = mkdtempSync(join(root, "launch-"));
  const py = `import fcntl, json, os, signal, socket, sys
codex, listen, held, locked, path, child = sys.argv[1], sys.argv[2], json.loads(sys.argv[3]), json.loads(sys.argv[4]), sys.argv[5][len('unix://'):], sys.argv[6] == 'child'
up, listening = os.pipe(); ready, accepted = os.pipe()
def start_server():
  if os.fork() != 0: return
  for p in held:
    fd = os.open(p, os.O_RDWR | os.O_APPEND | os.O_CREAT)
    if p in locked: fcntl.flock(fd, fcntl.LOCK_EX)
    os.set_inheritable(fd, True)
  bound = sys.argv[5][len('unix://'):]; os.makedirs(os.path.dirname(bound), exist_ok=True)
  s = socket.socket(socket.AF_UNIX); s.bind(bound); s.listen(); os.write(listening, b'x')
  client, _ = s.accept()
  os.set_inheritable(s.fileno(), True); os.set_inheritable(client.fileno(), True); os.set_inheritable(accepted, True)
  os.execv(sys.executable, [codex, '-c', f'import os,signal; os.write({accepted}, str(os.getpid()).encode()); signal.pause()', 'app-server', '--listen', listen])
if not child: start_server()
tui = os.fork()
if tui == 0:
  if child: start_server()
  os.read(up, 1); c = socket.socket(socket.AF_UNIX); c.connect(path); signal.pause(); os._exit(0)
server = int(os.read(ready, 32))
def stop(*_):
  for pid in (tui, server): os.kill(pid, signal.SIGKILL)
  os._exit(0)
signal.signal(signal.SIGTERM, stop); print(tui, flush=True); sys.stdin.read(); stop()`;
  const child = Bun.spawn(["python3", "-c", py, join(bin, "codex"), listen, JSON.stringify(held), JSON.stringify(locked), options.bound ?? listen, options.child ? "child" : "sibling"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  children.push(child);
  const tui = Number((await firstLine(child.stdout)).trim());
  foreground = [{ pid: tui, name: "codex", argv: [join(bin, "codex"), "--remote", `unix://${socket}`] }];
  return tui;
}

// --- Lifecycle ---

beforeEach(() => {
  screen = ""; title = null; unlabelled = false; agentFolders = {}; reportedSession = null;
  processReads = []; failedReads = new Set(); ownReads = 0; shellPid = undefined;
  peerScreens = new Map(); foreground = []; foregrounds = new Map();
  rpc = startFakeUnixRpc((request) => {
    const paneId = (request.params as { pane_id?: string } | undefined)?.pane_id ?? "";
    const peerScreen = peerScreens.get(paneId);
    if (request.method === "agent.get" && unlabelled) return { error: { code: "agent_not_found", message: "outer shell" } };
    if (request.method === "pane.read" && peerScreen instanceof Error) return { error: { code: "pane_not_found", message: peerScreen.message } };
    if (request.method === "pane.process_info" && paneId === root && failedReads.has(++ownReads)) return { error: { code: "internal", message: "fixture failure" } };
    const own = request.method === "pane.process_info" && paneId === root && processReads.length > 0 ? processReads.shift() : undefined;
    const extra = { ...(title === null ? {} : { terminal_title: title, terminal_title_stripped: title }), ...(reportedSession === null ? {} : { agent_session: reportedSession }) };
    if (request.method === "pane.get") return { result: { pane: { pane_id: root, cwd: root, ...extra } } };
    if (request.method === "agent.get") return { result: { agent: { ...agentFolders, ...extra } } };
    if (request.method === "pane.process_info") return { result: own === null ? {} : { process_info: { ...(shellPid === undefined || paneId !== root ? {} : { shell_pid: shellPid }), foreground_processes: own ?? foregrounds.get(paneId) ?? foreground } } };
    if (request.method === "pane.read") return { result: { read: { text: peerScreen ?? screen } } };
    if (request.method === "session.snapshot") return { result: { snapshot: { panes: [fixturePane()], workspaces: [], tabs: [], layouts: [], agents: [] } } };
    throw new Error(`unexpected RPC ${request.method}`);
  }, { prefix: "ovis-codex-processes-" });
  root = rpc.dir;
  home = join(root, "codex");
  mkdirSync(join(home, "sessions"), { recursive: true });
  path = join(home, "sessions", `rollout-${thread}.jsonl`);
  ownThread([said("agent_message", answer)]);
  withDb((db) => {
    db.exec("CREATE TABLE threads (id TEXT, rollout_path TEXT, cwd TEXT, archived INTEGER, agent_role TEXT, created_at INTEGER, updated_at INTEGER, source TEXT)");
    db.query("INSERT INTO threads VALUES (?, ?, ?, 0, NULL, 1, 1, 'cli')").run(thread, path, root);
  });
  socketBefore = process.env["HERDR_SOCKET"];
  process.env["HERDR_SOCKET"] = rpc.socketPath;
});

afterEach(async () => {
  for (const child of children.splice(0)) await stopChild(child);
  rpc.close();
  if (socketBefore === undefined) delete process.env["HERDR_SOCKET"];
  else process.env["HERDR_SOCKET"] = socketBefore;
});

// --- Store selection, Kiro guard, unlabelled panes, continues, --remote ---

linuxIt("reads a project store held by Codex without CODEX_HOME", async () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "CODEX_HOME"));
  const child = Bun.spawn([process.execPath, "-e", 'const { openSync } = require("node:fs"); JSON.parse(process.env.OVIS_TEST_OPEN_FILES).map(f => openSync(f, "r")); console.log("READY"); await new Response(Bun.stdin).text();'],
    { env: { ...env, OVIS_TEST_OPEN_FILES: JSON.stringify([join(home, "state_5.sqlite"), path]) }, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  children.push(child);
  expect(await firstLine(child.stdout)).toBe("READY\n");
  foreground = [{ pid: child.pid, argv: ["codex", "resume", thread] }];
  agentFolders = { cwd: root };
  await expectTranscript(snap(), null);
});

linuxIt.each([["an earlier read's Codex keeps", true], ["the lookup's first read chose", false]] as const)(
  "shows no conversation of the store %s once another Codex runs there",
  async (_, passKnown) => {
    const otherStore = join(root, "other-store");
    mkdirSync(otherStore, { recursive: true });
    const start = async (codexHome: string) => (await runningCodex(false, { ...process.env, CODEX_HOME: codexHome })).pid;
    const before = await start(home);
    if (!passKnown) processReads = [[{ pid: before, argv: ["codex"] }], [{ pid: before, argv: ["codex"] }]];
    foreground = [{ pid: await start(otherStore), argv: ["codex"] }];
    agentFolders = { cwd: root };
    screen = answer;
    await withEnv({ CODEX_HOME: join(root, "default-store") }, async () => {
      const known = passKnown ? { foreground_processes: [{ pid: before, argv: ["codex"] }] } : undefined;
      await expectNoSession(snap(), null, known);
      if (passKnown) {
        foreground = [{ pid: before, argv: ["codex"] }];
        await expectTranscript(snap(), null, known);
      }
    });
  },
);

const twoReplies = ["The first fixture is ready for careful inspection.", "The second fixture check is now fully complete."];
const twoTurnScreen = (owner: string) => `OpenAI Codex (v0.165.0)\n${twoReplies.map((r, i) => `› ${owner} request ${i}\n\n• ${r}\n\n`).join("")}› `;
const twoTurnRecs = (owner: string) => twoReplies.flatMap((m, i) => [said("user_message", `${owner} request ${i}`), said("agent_message", m)]);

it.each([
  ["reads no conversation when the read that decides the Kiro guard fails and a later one shows the wrapper",
    () => { agentFolders = { cwd: root, agent: "codex" }; failedReads = new Set([1]); }, true, () => ({ shell_pid: KIRO_PID, foreground_processes: KIRO_FG }), false],
  ["keeps the Kiro guard when the pane became a Kiro wrapper after an earlier read saw a plain Codex",
    () => { agentFolders = { cwd: root }; }, true, () => ({ foreground_processes: [{ pid: 2147483646, argv: ["codex"] }] }), false],
  ["keeps a nested pane's guard when one Kiro probe in the middle cannot prove Codex (live, null, live)",
    () => { agentFolders = { cwd: root }; }, false, undefined, true],
  ["keeps a nested pane's guard when herdr's process facts are missing for agent.get's read",
    () => { agentFolders = { cwd: root }; processReads = [KIRO_FG, KIRO_FG, null]; }, false, undefined, false],
] as const)("%s", async (_, setup, labelled, makeKnown, middleNull) => {
  setup();
  ownThread(twoTurnRecs("Fixture"));
  screen = twoTurnScreen("Fixture");
  await withKiro(async (nested) => {
    if (middleNull) { let probes = 0; nested.mockImplementation(async () => ++probes === 2 ? null : KIRO_LIVE); }
    await expectNoSession(labelled ? snap() : snap([unlabelledPane()]), home, makeKnown?.());
  });
});

it.each([
  ["asks again when herdr answers the lookup's own read without process facts, and resolves the nested Codex then", async () => {
    agentFolders = { cwd: root }; screen = answer; processReads = [KIRO_FG, null];
    await withKiro(async (nested) => { nested.mockImplementation(async (info) => info === undefined ? null : KIRO_LIVE); await expectTranscript(snap()); });
  }],
  ["reads an unlabelled pane only when the Kiro foreground check proves its nested Codex", async () => {
    unlabelled = true; screen = answer;
    const snapshot = { panes: [{ pane_id: root, cwd: root, agent_status: "unknown" }] } as SessionSnapshot;
    await withKiro(async (nested) => {
      await expectTranscript(snapshot);
      foreground = [{ pid: 2147483645, argv: ["zsh (kiro-cli-term)"] }]; shellPid = 2147483645;
      nested.mockResolvedValue({ pid: 2147483644, argv: ["codex"], identity: "10:1,20:1,2147483644:1" });
      screen = "OpenAI Codex (v0.165.0)\n› hello\n• Hello!\n› "; await expectNoSession(snapshot);
      nested.mockResolvedValue(null); await expect(paneTranscript(root, home, snapshot)).rejects.toMatchObject({ message: "no_recognized_transcript" });
    });
  }],
  ["resolves a foreground Codex launched from continues before herdr sets pane.agent", async () => {
    unlabelled = true; reportedSession = { source: "herdr:codex", agent: "codex", kind: "id", value: thread };
    foreground = [{ pid: 900000, argv: ["node", "/usr/local/bin/continues"] }, { pid: 900001, argv: ["/usr/bin/codex"] }];
    const snapshot = snap([unlabelledPane(root, { agent_session: reportedSession } as Partial<Pane>)]);
    screen = answer;
    await withSpies([spyOn(processStart, "processStartLowerBound").mockReturnValue(500), spyOn(processStart, "processStartUpperBound").mockReturnValue(500)], async () => {
      await expectTranscript(snapshot); expect(await codexOpenRollout(root, root, home)).toBe(path);
      reportedSession = null; await expectTranscript(snap([unlabelledPane(root, { agent_session: null } as Partial<Pane>)]));
      reportedSession = { source: "herdr:codex", agent: "codex", kind: "id", value: thread };
      foreground = [{ pid: 900000, argv: ["/bin/bash"] }]; await expectNoSession(snapshot);
    });
  }],
  ["reads an unlabelled pane whose foreground process herdr reports with a null argv as a pane without Codex", async () => {
    unlabelled = true; const snapshot = { panes: [{ pane_id: root, cwd: root, agent_status: "unknown" }] } as SessionSnapshot;
    for (const argv of [[], null as unknown as string[]]) {
      foreground = [{ pid: 2147483647, argv }]; await expect(paneTranscript(root, home, snapshot)).rejects.toMatchObject({ message: "no_recognized_transcript" });
    }
  }],
  ["takes no reported thread for an unlabelled pane while another unlabelled Codex pane may have begun it", async () => {
    const peerId = "01a0c7a1-56d9-7e20-9f08-f7a2d973bc02";
    const otherPath = folderThread(peerId, [said("agent_message", "Pane B's own conversation, which pane A must never be shown as its own.")], 2000, 2000);
    unlabelled = true; reportedSession = { source: "herdr:codex", agent: "codex", kind: "id", value: peerId };
    foreground = fresh(900001); foregrounds.set("peer", fresh(900002));
    const start = (pid: number) => pid === 900001 ? 1_000_000 : 1_000_500;
    await withSpies([spyOn(processStart, "processStartUpperBound").mockImplementation(start), spyOn(processStart, "processStartLowerBound").mockImplementation(start), spyOn(processStart, "processStartedAt").mockImplementation(start)], async () => {
      expect(await resolve([unlabelledPane(root, { agent_session: reportedSession } as Partial<Pane>), unlabelledPane("peer")])).not.toBe(otherPath);
      expect(await codexOpenRollout(root, root, home)).not.toBe(otherPath);
    });
  }],
  ["takes no thread herdr reports for a nested pane on the report alone, however fresh it looks", async () => {
    agentFolders = { cwd: root }; screen = ""; withDb((db) => db.query("UPDATE threads SET created_at = 1001").run());
    await withKiro(() => withSpies([spyOn(processStart, "processStartLowerBound").mockReturnValue(1_000_000), spyOn(processStart, "processStartUpperBound").mockReturnValue(1_000_000)], async () => {
      for (const kind of ["path", "id"] as const) {
        reportedSession = { source: "herdr:codex", agent: "codex", kind, value: kind === "path" ? path : thread };
        await expectNoSession(snap([unlabelledPane()])); expect(await codexOpenRollout(root, root, home)).toBeNull();
      }
    }));
  }],
  ["takes no long answer a nested pane only quotes in a prompt or a queued message", async () => {
    agentFolders = { cwd: root }; const snapshot = snap([unlabelledPane()]);
    await withKiro(async () => {
      for (const quoted of [codexScreen(`› Explain this quoted answer: ${answer}\n\n• Working (2s • esc to interrupt)`), codexScreen(`• Working (2s • esc to interrupt)\n  ↳ Explain this quoted answer: ${answer}`)]) {
        screen = quoted; await expectNoSession(snapshot);
      }
      screen = codexScreen(`› Explain the selection\n\n• ${answer}`); await expectTranscript(snapshot);
    });
  }],
  ["reads no conversation from a fallback store when the Codex proven since cannot say where it writes", async () => {
    agentFolders = { cwd: root }; screen = answer;
    await withEnv({ CODEX_HOME: home }, () => withKiro(async (nested) => {
      let probes = 0; nested.mockImplementation(async () => ++probes === 2 ? null : KIRO_LIVE);
      await expectNoSession(snap([unlabelledPane()]), null);
    }));
  }],
  ["takes no long answer the screen shows only as a tool's output", async () => {
    foreground = LIVE;
    await expectNullScreens([
      codexScreen(`› Show the notes\n\n• Ran cat notes.txt\n  └ ${answer}\n    (2 more lines)\n\n• Working (3s • esc to interrupt)`),
      codexScreen(`› Show the notes\n\n• Ran cat /home/user/projects/a-rather-long/path/to/the/notes/that/wraps\n  /notes.txt\n  └ ${answer}`),
    ]);
    screen = codexScreen(`› Show the notes\n\n• ${answer}`); expect(await resolveHow()).toEqual({ path, how: "inferred" });
  }],
  ["does not reuse a nested conversation binding after a process birth changes with the same PIDs", async () => {
    unlabelled = true;
    await withKiro(async (nested) => {
      for (const identity of ["10:2,20:1,2147483646:1", "10:1,20:2,2147483646:1", "10:1,20:1,2147483646:2"]) {
        nested.mockResolvedValue(KIRO_LIVE);
        screen = answer; expect(await resolve()).toBe(path);
        screen = ""; expect(await resolve()).toBe(path); expect(await codexOpenRollout(root, root, home)).toBe(path);
        nested.mockResolvedValue({ ...KIRO_LIVE, identity });
        expect(await codexOpenRollout(root, root, home)).toBeNull(); expect(await resolve()).toBeNull();
        screen = answer; expect(await resolve()).toBe(path);
      }
    });
  }],
  ["chooses no native chat when the final Kiro process probe cannot prove Codex", async () => {
    unlabelled = true; screen = answer;
    await withKiro(async (nested) => { nested.mockReset().mockResolvedValueOnce(KIRO_LIVE).mockResolvedValue(null); await expectNoSession(snap([unlabelledPane()])); });
  }],
] as const)("%s", async (_, run) => run());

it.each(REMOTE_FLAGS)("takes no local conversation for an unlabelled pane whose Codex resumed the thread with %s", async (_, remote) => {
  unlabelled = true; foreground = [{ pid: 2147483640, argv: ["/usr/bin/codex", "resume", thread, ...remote] }];
  const pane = unlabelledPane(root, { agent_status: "working" });
  for (const s of ["OpenAI Codex (v0.164.0)\n\n› ", answer]) { screen = s; expect(await resolve([pane])).toBeNull(); }
});

it.each([["succeeds without a session", true], ["reports agent_not_found", false]] as const)(
  "rejects another nested pane's short answers when agent.get %s",
  async (_, agentFound) => {
    unlabelled = !agentFound; agentFolders = { cwd: root };
    ownThread(twoTurnRecs("Peer A"));
    addThread("01a0c7a1-56d9-7e20-9f08-f7a2d973bc02", twoTurnRecs("Selected B"), { cwd: join(root, "elsewhere"), created: 1, updated: 1 });
    screen = twoTurnScreen("Selected B");
    await withKiro(() => expectNoSession(snap([unlabelledPane(root), unlabelledPane("peer-A")])));
  },
);

linuxIt("reads no conversation from the default store chosen while the pane's Codex was not proven", async () => {
  const own = join(root, "own-store"); mkdirSync(own, { recursive: true });
  const child = await runningCodex(false, { ...process.env, CODEX_HOME: own });
  agentFolders = { cwd: root }; screen = answer;
  const live = { pid: child.pid, argv: ["codex"], identity: `10:1,20:1,${child.pid}:1` };
  await withEnv({ CODEX_HOME: home }, () => withKiro(async (nested) => {
    for (const failed of [(p: number) => p === 2, (p: number) => p === 2 || p >= 4]) {
      let probes = 0; nested.mockImplementation(async () => failed(++probes) ? null : live);
      await expectNoSession(snap([unlabelledPane()]), null);
    }
  }));
});

// --- Open-file proofs, argv recovery, links, Windows cwd, background reader, title cleaning ---

it.each([
  [["codex"], true], [["node", "codex.js"], true], [["node", "--no-warnings", "codex.js"], true],
  [["node", "--max-old-space-size=16", "codex.js"], true], [["node", "--", "codex.js"], true],
  [["node", "--unknown=value", "codex.js"], true], [["bun", "--bun", "codex.js"], true],
  [["node", "--require=hook", "codex.js"], false], [["node", "--import", "codex.js"], false],
  [["node", "--title", "codex.js"], false], [["node", "-e", "codex.js"], false],
  [["bash", "-c", "codex.js"], false], [["node", "", "codex.js"], false],
  [["node", "other.js", "codex.js"], false], [["node", "--unknown", "codex.js"], false],
] as const)("keeps the existing direct argv rule for %j", async (argv, accepted) => {
  foreground = [{ pid: 2147483647, argv: [...argv] }];
  expect((await codexModule.paneCodexProcess(root))?.pid ?? null).toBe(accepted ? 2147483647 : null);
});

const tmuxLocal = (pid: number, identity = "stable") => ({ pid, argv: ["codex"], argvRead: true, argvState: "local" as const, identity });

linuxIt("reads the native rollout behind a verified local tmux attach client", async () => {
  const child = await codexHolding(path);
  foreground = [{ pid: 2147483647, argv: ["/usr/bin/tmux", "-S", "/synthetic/tmux.sock", "attach-session", "-t", "work"] }];
  await withSpies([spyOn(tmux, "tmuxCodexProcess").mockResolvedValue(tmuxLocal(child.pid, `client:1,pane:${child.pid}:1`))], async () => {
    expect(await resolveHow()).toEqual({ path, how: "held" });
    expect(await codexOpenRollout(root, root, home)).toBe(path);
  });
});

linuxIt("refuses to pick one of two rollouts held by the same tmux TUI", async () => {
  const id = "01a0c7a1-56d9-7e20-9f08-f7a2d973bc0b";
  const second = join(home, "sessions", `rollout-${id}.jsonl`);
  writeRollout(second, id, []);
  const child = await codexHolding(path, second);
  foreground = [{ pid: 2147483647, argv: ["tmux", "attach"] }];
  await withSpies([spyOn(tmux, "tmuxCodexProcess").mockResolvedValue(tmuxLocal(child.pid))], async () => {
    expect(await resolve()).toBeNull();
    expect(await codexOpenRollout(root, root, home)).toBeNull();
  });
});

linuxIt("refuses a singleton from a truncated tmux descriptor scan", async () => {
  const child = await codexHolding(path, ...Array<string>(512).fill("/dev/null"));
  foreground = [{ pid: 2147483647, argv: ["tmux", "attach"] }];
  await withSpies([spyOn(tmux, "tmuxCodexProcess").mockResolvedValue(tmuxLocal(child.pid))], async () => {
    expect(await codexOpenRollout(root, root, home)).toBeNull();
  });
});

linuxIt("refuses a held tmux rollout with no file identity in the background reader", async () => {
  const child = await codexHolding(path);
  foreground = [{ pid: 2147483647, argv: ["tmux", "attach"] }];
  const original = fs.statSync;
  await withSpies([
    spyOn(tmux, "tmuxCodexProcess").mockResolvedValue(tmuxLocal(child.pid)),
    spyOn(fs, "statSync").mockImplementation(new Proxy(original, {
      apply(target, receiver, args) {
        if (String(args[0]).startsWith(`/proc/${child.pid}/fd/`)) throw new Error("fixture identity unavailable");
        return Reflect.apply(target, receiver, args);
      },
    })),
  ], async () => { expect(await codexOpenRollout(root, root, home)).toBeNull(); });
});

it.skipIf(process.platform === "win32").each([
  ["numbered descriptor", "12", 0, false, true], ["truncated lsof output", "12", 1, false, false],
  ["non-descriptor lsof record", "txt", 0, false, false], ["replaced inode", "12", 0, true, false],
] as const)("requires a stable, successful numbered lsof descriptor on macOS: %s", async (_name, descriptor, exit, replaced, accepted) => {
  foreground = [{ pid: 2147483647, argv: ["tmux", "attach"] }];
  const original = Bun.spawn, { dev, ino } = statSync(path, { bigint: true });
  let listings = 0;
  const platform = process.platform;
  Object.defineProperty(process, "platform", { value: "darwin" });
  try {
    await withSpies([
      spyOn(tmux, "tmuxCodexProcess").mockResolvedValue(tmuxLocal(2147483646)),
      spyOn(Bun, "spawn").mockImplementation((...args) => {
        if (Array.isArray(args[0]) && args[0][0] === "/usr/sbin/lsof") {
          const inode = replaced && ++listings > 1 ? ino + 1n : ino;
          return original(["/bin/sh", "-c", 'printf "%s" "$1"; exit "$2"', "fixture", `p2147483646\nf${descriptor}\nD${dev}\ni${inode}\nn${path}\n`, String(exit)], { stdout: "pipe", stderr: "ignore" });
        }
        return Reflect.apply(original, Bun, args);
      }),
    ], async () => { expect(await codexOpenRollout(root, root, home)).toBe(accepted ? path : null); });
  } finally { Object.defineProperty(process, "platform", { value: platform }); }
});

it.each([
  ["binds a Windows pane to the one rollout the Restart Manager proves its Codex holds, a short answer on screen or none", false],
  ["does not bind a Windows pane whose Codex changed while the rollout was proved", true],
] as const)("%s", async (_name, replaced) => {
  const dated = join(home, "sessions", "2026", "12", "02");
  mkdirSync(dated, { recursive: true });
  const held = join(dated, `rollout-2026-12-02T22-32-49-${thread}.jsonl`);
  writeRollout(held, thread, [], { source: "cli" });
  const codex = { pid: 2147483646, argv: ["C:\\Codex\\bin\\codex.exe"] }, next = { pid: 2147483645, argv: ["C:\\Codex\\bin\\codex.exe"] };
  let reads = 0;
  const platform = process.platform;
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    await withSpies([
      spyOn(herdr, "agentGet").mockResolvedValue({ pane_id: root, agent: "codex", cwd: root } as Awaited<ReturnType<typeof herdr.agentGet>>),
      spyOn(herdr, "paneProcessInfo").mockImplementation(async () => ({ pane_id: root, foreground_processes: [replaced && reads++ > 0 ? next : codex] }) as Awaited<ReturnType<typeof herdr.paneProcessInfo>>),
      spyOn(herdr, "paneRead").mockResolvedValue({ text: "" } as Awaited<ReturnType<typeof herdr.paneRead>>),
      spyOn(restartManager, "windowsFileUsers").mockImplementation((paths) => paths.some((file) => file.endsWith(held.slice(home.length))) ? [{ pid: codex.pid, started: 1n }] : []),
    ], async () => { expect((await resolveHow())?.how === "held").toBe(!replaced); });
  } finally { Object.defineProperty(process, "platform", { value: platform }); }
});

linuxIt.each([
  ["does not fall back to a foreground Codex when its tmux attachment is ambiguous", () => ["tmux", "-S", join(root, "absent.sock"), "attach"]],
  ["refuses a direct held rollout beside an unsupported tmux attach command", () => ["tmux", "-f", "/dev/null", "attach"]],
] as const)("%s", async (_, tmuxArgv) => {
  const child = await codexHolding(path);
  foreground = [{ pid: 2147483647, argv: tmuxArgv() }, { pid: child.pid, argv: ["codex"] }];
  expect(await resolve()).toBeNull();
  expect(await codexOpenRollout(root, root, home)).toBeNull();
});

linuxIt("reads the exact held tmux rollout despite a zombie foreground peer", async () => {
  const child = await codexHolding(path);
  foreground = [{ pid: 2147483647, argv: ["tmux", "attach"] }];
  const mapping = "2147483647\t/dev/pts/1\t2147483645\t/fixture/tmux.sock\t$2\t@3\t%4\t2147483646\t/dev/pts/2\t0\t0\n";
  const rows = () => tmux.parseTerminalProcesses(`2147483647 1 2147483647 2147483647 pts/1 S tmux: client\n2147483646 2147483645 2147483646 2147483644 pts/2 S /bin/bash\n2147483644 2147483646 2147483644 2147483644 pts/2 S /bin/sh\n${child.pid} 2147483644 2147483644 2147483644 pts/2 R codex\n2147483643 ${child.pid} 2147483644 2147483644 pts/2 Z chrome\n`);
  const discover = tmux.tmuxCodexProcess;
  await withSpies([spyOn(tmux, "tmuxCodexProcess").mockImplementation((info) => discover(info, "linux", async () => mapping, async () => rows(), (pid) => pid))], async () => {
    expect(await resolve()).toBe(path);
    expect(await codexOpenRollout(root, root, home)).toBe(path);
  });
});

linuxIt("requires outer shell proof for a held rollout and keeps the nested guard when it fails", async () => {
  const child = await codexHolding(path);
  shellPid = 2147483646;
  foreground = [{ pid: shellPid, argv: ["/bin/sh"] }, { pid: 2147483644, argv: ["/bin/sh"] }, { pid: 2147483647, argv: ["tmux", "attach"] }];
  const mapping = "2147483647\t/dev/pts/1\t2147483645\t/fixture/tmux.sock\t$2\t@3\t%4\t2147483642\t/dev/pts/2\t0\t0\n";
  const rows = () => tmux.parseTerminalProcesses(`2147483646 1 2147483646 2147483646 pts/1 S /bin/sh\n2147483644 2147483646 2147483646 2147483646 pts/1 S /bin/sh\n2147483647 2147483644 2147483646 2147483646 pts/1 S tmux: client\n2147483642 2147483645 2147483642 ${child.pid} pts/2 S /bin/bash\n${child.pid} 2147483642 ${child.pid} ${child.pid} pts/2 S codex\n`);
  const discover = tmux.tmuxCodexProcess;
  await withSpies([spyOn(tmux, "tmuxCodexProcess").mockImplementation((info) => discover(info, "linux", async () => mapping, async () => rows(), (pid) => pid))], async () => {
    expect(await resolve()).toBe(path);
    expect(await codexOpenRollout(root, root, home)).toBe(path);
    shellPid = 2147483641; reportedSession = { source: "fixture", agent: "codex", kind: "native", value: thread }; screen = answer;
    expect(await resolve()).toBeNull();
    expect(await codexOpenRollout(root, root, home)).toBeNull();
  });
});

describe.skipIf(!isLinux)("tmux attachment continuity", () => {
  it("drops the local tmux rollout replaced during an otherwise unchanged attachment recheck", async () => {
    const child = await codexHolding(path);
    foreground = [{ pid: 2147483647, argv: ["tmux", "attach"] }];
    const attachment = tmuxLocal(child.pid);
    await withSpies([spyOn(tmux, "tmuxCodexProcess").mockResolvedValueOnce(attachment).mockImplementation(async () => {
      const replacement = join(root, "replacement.jsonl");
      writeFileSync(replacement, fs.readFileSync(path)); fs.renameSync(replacement, path);
      return attachment;
    })], async () => { expect(await resolve()).toBeNull(); });
  });

  it.each(["chat", "background"] as const)("revalidates interpreter argv after the held FD lookup for %s", async (reader) => {
    const child = await codexHolding(path);
    foreground = [{ pid: 2147483647, argv: ["tmux", "attach"] }];
    const mapping = "2147483647\t/dev/pts/1\t2147483645\t/fixture/tmux.sock\t$2\t@3\t%4\t2147483646\t/dev/pts/2\t0\t0\n";
    const rows = tmux.parseTerminalProcesses(`2147483647 1 2147483647 2147483647 pts/1 S tmux: client\n2147483646 2147483645 2147483646 ${child.pid} pts/2 S /bin/bash\n${child.pid} 2147483646 ${child.pid} ${child.pid} pts/2 S node\n`);
    const discover = tmux.tmuxCodexProcess;
    let generation = 0;
    const nested = spyOn(tmux, "tmuxCodexProcess").mockImplementation((info) => {
      const arg = String(++generation);
      return discover(info, "linux", async () => mapping, async () => rows, (pid) => pid, () => ["node", "codex.js", arg]);
    });
    await withSpies([nested], async () => {
      expect(await (reader === "chat" ? resolve() : codexOpenRollout(root, root, home))).toBeNull();
      expect(nested).toHaveBeenCalledTimes(2);
    });
  });

  it.each(["chat", "background"] as const)("refuses a rejected final identity read for %s without rejecting the lookup", async (reader) => {
    const child = await codexHolding(path);
    foreground = [{ pid: 2147483647, argv: ["tmux", "attach"] }];
    failedReads.add(reader === "chat" ? 2 : 3);
    await withSpies([spyOn(tmux, "tmuxCodexProcess").mockResolvedValue(tmuxLocal(child.pid, "stable-fixture"))], async () => {
      await expect(reader === "chat" ? resolve() : codexOpenRollout(root, root, home)).resolves.toBeNull();
    });
  });

  it.each(["missing", "switched", "reused"] as const)("refuses a tmux binding that is %s after reading its held rollout", async (change) => {
    const child = await codexHolding(path);
    foreground = [{ pid: 2147483647, argv: ["tmux", "attach"] }];
    const first = tmuxLocal(child.pid, "client:1,pane:1");
    const next = change === "missing" ? null : { ...first, ...(change === "switched" ? { pid: 2147483646 } : {}), identity: "client:1,pane:2" };
    await withSpies([spyOn(tmux, "tmuxCodexProcess").mockResolvedValueOnce(first).mockResolvedValue(next)], async () => {
      expect(await resolve()).toBeNull();
    });
  });
});

it.skipIf(process.platform === "win32")("records the exact identity of the rollout its Codex holds open, for the file it returns (#3402)", async () => {
  const child = await codexHolding(path);
  foreground = [{ pid: child.pid, name: "codex", argv: [join(root, "codex")] }];
  const proofs = new Map<string, string>();
  expect(await resolveHow([fixturePane()], proofs)).toEqual({ path, how: "held" });
  const proven = statSync(path, { bigint: true });
  expect(proofs.get(path)).toBe(`${proven.dev}:${proven.ino}`);
});

it.skipIf(process.platform === "win32")("does not read a rollout renamed over the one its Codex was proven to hold, from resolver to outcome (#3402)", async () => {
  const child = await codexHolding(path);
  foreground = [{ pid: child.pid, name: "codex", argv: [join(root, "codex")] }];
  const foreign = join(root, "foreign.jsonl");
  writeRollout(foreign, "foreign", []);
  expect(await conversationModule.readCommandTranscript(root)).not.toBeNull();
  const resolver = codexModule.codexTranscriptPath;
  let swapped = false;
  await withSpies([spyOn(codexModule, "codexTranscriptPath").mockImplementation(async (...args: Parameters<typeof resolver>) => {
    const chosen = await resolver(...args);
    if (chosen?.path === path) { fs.renameSync(foreign, path); swapped = true; }
    return chosen;
  })], async () => {
    expect(await conversationModule.readCommandTranscript(root)).toBeNull();
    expect(swapped).toBe(true);
  });
});

linuxIt("selects the resumed rollout when Linux foreground metadata omits argv", async () => {
  foreground = [{ pid: (await runningCodex(true)).pid, name: "codex" }];
  expect(await resolve()).toBe(path);
});

it.each([
  ["selects the resumed rollout for the observed native executable alias", async () => {
    foreground = [{ pid: 2147483647, argv: ["/home/user/.local/bin/codex.opencodex-real", "resume", thread] }];
    expect(await resolve()).toBe(path);
  }],
  ["records no proof for the rollout its screen matched (#3402)", async () => {
    foreground = LIVE; ownThread([said("agent_message", answer)]); screen = `• ${answer}`;
    const proofs = new Map<string, string>();
    expect(await resolve([fixturePane()], proofs)).toBe(path); expect(proofs.has(path)).toBe(false);
  }],
  ["binds a conversation with a spaced local file link and keeps it when its screen no longer tells", async () => {
    foreground = LIVE; ownThread([said("agent_message", `${answer} [Daily report](</home/user/My Project/Daily notes/report.md>)`)]);
    screen = `• ${answer} Daily report (Daily notes/report.md)`; expect(await resolve()).toBe(path);
    screen = ""; expect(await resolve()).toBe(path);
  }],
  ["finds the threads of a Windows cwd that Codex stored with the \\\\?\\ prefix (#518)", async () => {
    const cwd = "D:\\work\\app"; foreground = LIVE; screen = answer;
    withDb((db) => db.query("UPDATE threads SET cwd = ?").run(`\\\\?\\${cwd}`));
    expect(await transcriptPath(root, cwd, home, [fixturePane(root, cwd)])).toBe(path);
  }],
  ["gives a background reader the chat's binding only while no newer thread may have replaced it, and binds nothing itself", async () => {
    foreground = LIVE;
    expect(await codexOpenRollout(root, root, home)).toBeNull();
    screen = answer; expect(await codexOpenRollout(root, root, home)).toBeNull();
    expect(await resolve()).toBe(path);
    screen = ""; expect(await codexOpenRollout(root, root, home)).toBe(path);
    const now = Math.floor(Date.now() / 1000);
    insertThread("01a0c7a1-56d9-7e20-9f08-f7a2d973bc02", join(home, "sessions", "missing.jsonl"), root, now, now);
    expect(await codexOpenRollout(root, root, home)).toBeNull();
  }],
] as const)("%s", async (_, run) => run());

linuxIt.each([
  ["keeps the screen binding with recovered argv while the same process runs", false],
  ["drops the recovered binding when its process has exited", true],
] as const)("%s", async (_, killAfter) => {
  const child = await runningCodex();
  foreground = [{ pid: child.pid, name: "codex" }]; screen = answer;
  expect(await resolve()).toBe(path);
  if (killAfter) await stopChild(child);
  screen = ""; expect(await resolve()).toBe(killAfter ? null : path);
});

it("cleans title text as Codex 0.163.0 does (tui/src/terminal_title.rs, its own test cases)", () => {
  const mixed = " \u25cf \u2807 | \u011b[31m thread \u202e\x07| \u65e5\u672c\u8a9e \u0107af\u00e9  ";
  expect(asCodexTitle("  Project\t|\nWorking\x1b\x07\u009D\u009C |  Thread  ")).toBe("Project | Working | Thread");
  expect(asCodexTitle("Pro\u202Ej\u2066e\u200Fc\u061Ct\u200B \uFEFFT\u2060itle")).toBe("Project Title");
  expect(asCodexTitle(mixed, true)).toBe("* | | ?[31m thread | ??? ?af?");
  expect(asCodexTitle(mixed)).toBe("\u25cf \u2807 | \u011b[31m thread | \u65e5\u672c\u8a9e \u0107af\u00e9");
  expect(asCodexTitle("\u65e5\u672c\u8a9e", true)).toBe("???");
  expect(asCodexTitle("\x07\x1b\u202E\uFEFF", true)).toBe("");
});

// --- Title thread id (#896) ---

describe("the thread id a Codex pane's terminal title shows, from another folder (#896)", () => {
  it.each([
    ["is matched on screen like the pane's own threads, and the match then serves a background reader", async () => {
      const rollout = otherFolderThread(); foreground = picker; title = shortened; screen = otherAnswer;
      expect(await resolve()).toBe(rollout); expect(await codexOpenRollout(root, root, home)).toBe(rollout);
    }],
    ["is never taken on the title alone: a name that only looks like the id leaves the screen to decide", async () => {
      otherFolderThread(); foreground = picker; title = `Working | ${other}`;
      expect(await resolve()).toBeNull(); expect(await codexOpenRollout(root, root, home)).toBeNull();
      screen = answer; expect(await resolve()).toBe(path);
    }],
    ["follows the title's thread over the one the command line resumed, as after /new", async () => {
      const rollout = otherFolderThread(); foreground = [{ pid: 2147483647, argv: ["codex", "resume", thread] }];
      title = `\u280b ${other} | elsewhere`; screen = otherAnswer; expect(await resolve()).toBe(rollout);
    }],
    ["takes no answer this folder's conversation gave too, however long ago", async () => {
      otherFolderThread([{ type: "agent_message", message: answer }]); foreground = picker; title = `Working | ${other}`; screen = answer;
      for (const [from, count] of [[0, 8], [8, 60]] as const) {
        appendRecs(path, Array.from({ length: count }, (_, i) => [said("user_message", `Question ${from + i}`), said("agent_message", `Later answer number ${from + i} of this folder's own conversation.`)]).flat());
        expect(await resolve()).toBeNull(); expect(await codexOpenRollout(root, root, home)).toBeNull();
      }
    }],
    ["drops a binding the title made once the title names another thread", async () => {
      const rollout = otherFolderThread(); foreground = picker; title = shortened; screen = otherAnswer;
      expect(await resolve()).toBe(rollout);
      const next = "01a16b22-7e1f-7072-8897-eeeeeeeeeeee";
      addThread(next, [], { cwd: join(root, "elsewhere"), created: 3, updated: 3 });
      title = `Another one | elsewhere | ${next.slice(0, 29)}...`; screen = "";
      expect(await codexOpenRollout(root, root, home)).toBeNull(); expect(await resolve()).toBeNull();
      title = shortened; expect(await codexOpenRollout(root, root, home)).toBeNull();
    }],
    ["offers nothing from another folder without the id in the title, without a Codex process, or for an id the store does not hold", async () => {
      otherFolderThread(); screen = otherAnswer; foreground = picker;
      title = "Use the other folder | elsewhere"; expect(await resolve()).toBeNull();
      title = shortened;
      for (const fg of [[{ pid: 2147483647, argv: ["bash"] }], []]) { foreground = fg; expect(await resolve()).toBeNull(); }
      foreground = picker;
      for (const named of ["Use the other folder | elsewhere | 01a16b22-7e1f-7072-8897-ffffffffffff", `Use the other folder | proj-${other}`, `Use the other folder | ${other.slice(0, 30)}...`, `${other} | ${other.slice(0, 29)}...`]) {
        title = named; expect(await resolve()).toBeNull();
      }
    }],
  ] as const)("%s", async (_, run) => run());

  it.each([
    ["leaves an answer both conversations gave lately undecided, rather than this folder's by elimination",
      () => { otherFolderThread([{ type: "agent_message", message: answer }]); title = `Working | ${other}`; screen = answer; }, false],
    ["takes no id that a folder or a thread's name could have put in the title (R1)",
      () => {
        otherFolderThread([{ type: "agent_message", message: answer }]);
        addThread("01a16b22-7e1f-7072-8897-cccccccccccc", [answer], { cwd: join(root, `project-${other}`) });
        ownThread([said("agent_message", "This folder's own conversation answered something else entirely, long enough to count.")]);
        title = `Ask about the project | ${other}`; screen = answer;
      }, true],
    ["compares the pane's folders as Codex writes them into the title too (R2)",
      () => { otherFolderThread(); title = `Working | ${other}`; screen = otherAnswer; agentFolders = { cwd: join(root, `${other.slice(0, 13)}\u00ad${other.slice(13)}`), foreground_cwd: root }; }, false],
    ["counts an answer another conversation split into parts as given there too",
      () => {
        otherFolderThread([{ type: "agent_message", message: answer }]);
        const half = answer.indexOf(" ", answer.length / 2);
        ownThread([said("agent_message", answer.slice(0, half)), said("agent_message", answer.slice(half))]);
        title = shortened; screen = answer;
      }, false],
  ] as const)("%s", async (_, setup, checkOpen) => {
    foreground = picker;
    setup();
    expect(await resolve()).toBeNull();
    if (checkOpen) expect(await codexOpenRollout(root, root, home)).toBeNull();
  });

  it("compares names as Codex writes them into the title, without the characters it drops (R2)", async () => {
    otherFolderThread([{ type: "agent_message", message: answer }]);
    const actual = "01a16b22-7e1f-7072-8897-cccccccccccc";
    withDb((db) => db.exec("ALTER TABLE threads ADD COLUMN name TEXT"));
    addThread(actual, [answer], { cwd: join(root, "project") });
    ownThread([said("agent_message", "This folder's own conversation answered something else entirely, long enough to count.")]);
    foreground = picker; screen = answer; title = `${other} | project`;
    const found: [string, string | null, string | null][] = [];
    for (const name of [
      `${other.slice(0, 8)}\u200b${other.slice(8, 20)}\u2061\ufeff${other.slice(20)}`,
      `${other.slice(0, 8)}\u0000${other.slice(8)}`,
      `${other.slice(0, 8)}\u2839${other.slice(9, 13)}\u2826${other.slice(14)}`,
      `${other.slice(0, 35)} ${other.slice(35)}`,
    ]) {
      withDb((db) => db.query("UPDATE threads SET name = ? WHERE id = ?").run(name, actual));
      found.push([JSON.stringify(name), await resolve(), await codexOpenRollout(root, root, home)]);
    }
    expect(found.filter(([, chat, reader]) => chat !== null || reader !== null).map(([name]) => name)).toEqual([]);
  });
});

// --- Own app server (--remote) ---

describe("a Codex TUI on the app server its own launcher started (codex --remote)", () => {
  const served = "01a21926-fab0-7380-8781-a54f0544e7a5";
  const otherId = "01a21931-27d9-7fe2-a119-2c0d822e4809";
  const shown = "An answer the screen still shows from before a /new.";
  let socket: string, rollout: string;
  const lock = (id: string) => join(home, "thread-writer-locks", `${id}.lock`);

  beforeEach(() => {
    socket = join(root, "s", "codex.sock");
    rollout = join(home, "sessions", `rollout-2026-11-27T03-38-34-${served}.jsonl`);
    writeRollout(rollout, served, [said("user_message", "Say it again"), said("agent_message", shown)]);
    insertThread(served, rollout, root, 2, 2, "vscode");
    mkdirSync(join(home, "thread-writer-locks"), { recursive: true });
    screen = "› Ask Codex to do anything";
  });

  linuxIt("reads the one conversation the server beside it holds, with no screen evidence", async () => {
    await besideOwnServer(socket, `unix://${socket}`, [rollout, lock(served)], [lock(served)]);
    expect(await resolveHow()).toEqual({ path: rollout, how: "held" });
  }, 20_000);

  linuxIt("reads a direct Codex pane's connected child app server", async () => {
    await besideOwnServer(socket, `unix://${socket}`, [rollout, lock(served)], [lock(served)], { child: true });
    expect(await resolve()).toBe(rollout);
  }, 20_000);

  linuxIt("still proves a direct sibling server when the TUI child listing is unreadable", async () => {
    const tui = await besideOwnServer(socket, `unix://${socket}`, [rollout, lock(served)], [lock(served)]);
    const original = fs.readFileSync;
    await withSpies([spyOn(fs, "readFileSync").mockImplementation(new Proxy(original, {
      apply(target, receiver, args) {
        if (args[0] === `/proc/${tui}/task/${tui}/children`) throw new Error("fixture child listing unavailable");
        return Reflect.apply(target, receiver, args);
      },
    }))], async () => { expect(await resolve()).toBe(rollout); });
  }, 20_000);

  linuxIt("reads the server's peer from an ss that prints socket inodes as signed 32-bit numbers (iproute2 6.1)", async () => {
    await besideOwnServer(socket, `unix://${socket}`, [rollout, lock(served)], [lock(served)]);
    const bin = mkdtempSync(join(root, "ss-"));
    writeFileSync(join(bin, "ss"), `#!/bin/sh\n${Bun.which("ss")} "$@" | awk '$1 == "u_str" { $(NF-2) -= 4294967296; $NF -= 4294967296 } { print }'\n`, { mode: 0o755 });
    await withEnv({ PATH: `${bin}:${process.env.PATH}` }, async () => { expect(await resolve()).toBe(rollout); });
  }, 20_000);

  linuxIt.each(["lost writer lock", "reused server birth"] as const)("drops a remote tmux rollout after attachment recheck: %s", async (change) => {
    const pid = await besideOwnServer(socket, `unix://${socket}`, [rollout, lock(served)], [lock(served)]);
    foreground = [{ pid: 2147483647, argv: ["tmux", "attach"] }];
    let rechecked = false;
    const attachment = { pid, argv: ["codex", "--remote", `unix://${socket}`], identity: "stable", argvRead: true, argvState: "remote" as const };
    const original = fs.readFileSync, start = processStart.processStartIdentity;
    await withSpies([
      spyOn(tmux, "tmuxCodexProcess").mockResolvedValueOnce(attachment).mockImplementation(async () => { rechecked = true; return attachment; }),
      spyOn(fs, "readFileSync").mockImplementation(new Proxy(original, {
        apply(target, receiver, args) { return rechecked && change === "lost writer lock" && args[0] === "/proc/locks" ? "" : Reflect.apply(target, receiver, args); },
      })),
      spyOn(processStart, "processStartIdentity").mockImplementation((target) => {
        const actual = start(target);
        return rechecked && change === "reused server birth" && target !== pid && actual !== null ? actual + 1 : actual;
      }),
    ], async () => { expect(await resolve()).toBeNull(); });
  }, 20_000);

  linuxIt.each([
    ["takes none, not even by the screen, while the server holds another thread's lock too: a /new not written yet",
      () => { screen = `› Say it again\n\n• ${shown}\n\n› Ask Codex to do anything`; return besideOwnServer(socket, `unix://${socket}`, [rollout, lock(served), lock(otherId)], [lock(served), lock(otherId)]); }],
    ["takes none when the one lock it holds is another thread's",
      () => { writeFileSync(lock(served), ""); return besideOwnServer(socket, `unix://${socket}`, [rollout, lock(otherId)], [lock(otherId)]); }],
    ["takes none for a lock file the server has open but does not flock",
      () => besideOwnServer(socket, `unix://${socket}`, [rollout, lock(served)], [])],
    ["takes none from a server that listens on another socket than the TUI's",
      () => besideOwnServer(socket, `unix://${join(root, "o", "codex.sock")}`, [rollout, lock(served)], [lock(served)])],
    ["takes none from a server whose command line names the TUI's socket but that listens elsewhere",
      () => { writeFiles(root, { "s/codex.sock": "" }); return besideOwnServer(socket, `unix://${socket}`, [rollout, lock(served)], [lock(served)], { bound: `unix://${join(root, "o", "codex.sock")}` }); }],
  ] as const)("%s", async (_, start) => {
    await start();
    expect(await resolve()).toBeNull();
  }, 20_000);
});

// --- Loaded threads & cross-folder picker (#896) ---

heldIt("does not bind an argv resume outside the folder when another loaded thread gave the visible answer", async () => {
  const launch = "01a16b22-7e1f-7072-8897-d5e46a0d5f90", picked = "01a16b22-7e1f-7072-8897-d5e46a0d5f91";
  ownThread([]);
  const rollout = elsewhereThread(launch, [answer]);
  const competitor = elsewhereThread(picked, ["This conversation answered a different question before it was loaded in the picker."]);
  foreground = [{ pid: 2147483523, argv: ["codex", "resume", launch] }]; screen = `• ${answer}`;
  await loaded(launch, picked);
  expect(await resolve()).toBe(rollout);
  appendRecs(competitor, [said("agent_message", answer)]);
  expect(await resolve()).toBeNull();
  expect(await codexOpenRollout(root, root, home)).toBeNull();
});

heldIt("does not trust tool-only output on an argv resume when the loaded set cannot be enumerated", async () => {
  const older = "01a16b22-7e1f-7072-8897-d5e46a0d5f92";
  insertThread(older, `${path}.missing`, root, 0, 0);
  foreground = [{ pid: 2147483523, argv: ["codex", "resume", thread] }];
  screen = "• Ran inspect\n  └ Tool output\n\n› Ask Codex to do anything";
  await loaded(older);
  expect(await resolve()).toBeNull();
});

describe("a thread of another folder Codex has loaded, as a resume through the picker leaves it (#896)", () => {
  const peerId = "01a16b22-7e1f-7072-8897-dddddddddddd";
  const halfOther = otherAnswer.indexOf(" ", otherAnswer.length / 2);
  const cjk = (g: string) => `这次修改已经完成并通过验证。请参阅${g}了解配置方式和注意事项，确认当前工作目录以及会话恢复结果。测试覆盖了正常启动和断线恢复流程，所有检查均已通过。`;
  const entityAnswer = (w: string) => `The ${w} verification completed successfully, and every remaining check passed as expected.`;
  const linkUrl = "https://example.com/investigations/codex-resume-picker-cross-folder-results-896";
  const linkTarget = "docs/investigations/codex-resume-picker-cross-folder-session-identification-verification-results-896.md";
  const longWord = "abcdefghijklmnopqrstuvwxyz0123456789";

  heldIt("is matched on screen while its answer shows there, with Codex's default title, and never remembered", async () => {
    const rollout = otherFolderThread();
    foreground = picker; screen = `• ${otherAnswer}`;
    writeFiles(home, { [`thread-writer-locks/${other}.lock`]: "" });
    expect(await resolve()).toBeNull();
    await loaded(other);
    expect(await resolveHow()).toEqual({ path: rollout, how: "inferred" });
    screen = `• ${otherAnswer}\n• All tests passed (38s).`;
    expect(await resolve()).toBe(rollout);
    expect(await codexOpenRollout(root, root, home)).toBeNull();
    await expectNullScreens([`• ${otherAnswer}\nOpenAI Codex (v0.164.0)\n\n› hello\n\n• Ready.\n\n› `, ""]);
  });

  heldIt("offers nothing while a loaded thread cannot be weighed: no row, no rollout, or a non-interactive one with the same answer", async () => {
    const rollout = otherFolderThread(), ghost = "01a16b22-7e1f-7072-8897-999999999999";
    foreground = picker; screen = `• ${otherAnswer}`;
    await loaded(other, ghost);
    expect(await resolve()).toBeNull();
    insertThread(ghost, join(home, "sessions", "missing.jsonl"), root, 2, 2);
    expect(await resolve()).toBeNull();
    withDb((db) => db.query("DELETE FROM threads WHERE id = ?").run(ghost));
    const exec = elsewhereThread(ghost, [otherAnswer], "exec");
    expect(await resolve()).toBeNull();
    writeRollout(exec, ghost, [], { source: "exec" });
    expect(await resolve()).toBe(rollout);
  });

  linuxIt("offers nothing while a process holding a thread's lock cannot be read", async () => {
    otherFolderThread();
    const peer = "01a16b22-7e1f-7072-8897-eeeeeeeeeeee";
    elsewhereThread(peer, [otherAnswer]);
    foreground = picker; screen = `• ${otherAnswer}`;
    await loaded(other); await loadedUnreadably(peer);
    expect(await resolve()).toBeNull();
  }, 20_000);

  heldIt("offers nothing while a loaded conversation continues an earlier rollout that is gone", async () => {
    const rollout = otherFolderThread(), fork = "01a16b22-7e1f-7072-8897-bbbbbbbbbbbb";
    writeRollout(elsewhereThread(fork, []), fork, [said("agent_message", "Something the fork said after it was made.")], {
      cwd: join(root, "elsewhere-bbbb"), source: "cli",
      history_base: { thread_id: "01a16b22-7e1f-7072-8897-cccccccccccd", end_ordinal_exclusive: 3, end_byte_offset: 400 },
    });
    foreground = picker; screen = `• ${otherAnswer}`;
    const both = await loaded(other, fork);
    expect(await resolve()).toBeNull();
    await stopChild(both);
    await loaded(other);
    expect(await resolveHow()).toEqual({ path: rollout, how: "inferred" });
  });

  const ambiguousLoadedCases: readonly [string, () => string, string][] = [
    ["takes no answer another loaded conversation gave, however long ago",
      () => { const id = "01a16b22-7e1f-7072-8897-aaaaaaaaaaaa"; elsewhereThread(id, [otherAnswer, ...Array.from({ length: 20 }, (_, i) => `Later answer number ${i}.`)]); return id; },
      `• ${otherAnswer}`],
    ["takes no tool output from the screen, however far back another loaded conversation wrote it",
      () => { elsewhereThread(peerId, [resp({ type: "function_call_output", call_id: "first", output: `${"x".repeat(5000)}\n${otherAnswer}` }), resp({ type: "function_call_output", call_id: "second", output: "y".repeat(1_100_000) })]); return peerId; },
      `  >_ OpenAI Codex (v0.164.0)\n\n• Ran cat diagnostic.log\n  └ ${otherAnswer}\n\n• Ran cat big.log\n  └ yyyyyyyy\n    … +1 lines\n\n› `],
    ["weighs what another loaded conversation's tool calls hold, a command over several lines long ago too",
      () => { elsewhereThread(peerId, [resp({ type: "function_call", name: "exec_command", call_id: "call", arguments: JSON.stringify({ cmd: `cat <<'EOF'\n${otherAnswer.slice(0, halfOther)}\n${otherAnswer.slice(halfOther + 1)}\nEOF` }) }), resp({ type: "function_call_output", call_id: "call", output: "y".repeat(1_100_000) })]); return peerId; },
      `  >_ OpenAI Codex (v0.164.0)\n\n• Ran cat <<'EOF'\n  │ ${otherAnswer.slice(0, halfOther)}\n  │ ${otherAnswer.slice(halfOther + 1)}\n  │ EOF\n\n› `],
    ["weighs the command another loaded conversation ran in code mode, long ago too",
      () => { elsewhereThread(peerId, [resp({ type: "custom_tool_call", name: "exec", call_id: "call", input: 'await run(atob("cHJpbnRm"))' }), ev({ type: "item_completed", item: { type: "CommandExecution", id: "call", command: `printf '%s' '${otherAnswer}'`, aggregated_output: "done" } }), resp({ type: "custom_tool_call_output", call_id: "call", output: "y".repeat(1_100_000) })]); return peerId; },
      `  >_ OpenAI Codex (v0.164.0)\n\n• Ran printf '%s' '${otherAnswer}'\n  └ done\n\n› `],
    ["weighs what another loaded conversation reasoned, long ago too",
      () => { elsewhereThread(peerId, [resp({ type: "reasoning", summary: [{ type: "summary_text", text: otherAnswer }], encrypted_content: "gAAAA" }), resp({ type: "function_call_output", call_id: "call", output: "y".repeat(1_100_000) })]); return peerId; },
      `• ${otherAnswer}`],
    ["weighs every record of another loaded conversation's last 1 MiB, of a kind its history is not read for",
      () => { elsewhereThread(peerId, [resp({ type: "summary_card", text: otherAnswer })]); return peerId; },
      `• ${otherAnswer}`],
    ["weighs a loaded conversation's whole history, past the last 1 MiB of it",
      () => { ownThread([said("agent_message", otherAnswer), resp({ type: "function_call_output", call_id: "call", output: "x".repeat(1_100_000) })]); return thread; },
      `• ${otherAnswer}`],
  ];
  posixIt.each(ambiguousLoadedCases)("%s", async (_, setupPeer, shown) => {
    otherFolderThread();
    foreground = picker; screen = shown;
    await loaded(other, setupPeer());
    expect(await resolve()).toBeNull();
  }, 20_000);

  heldIt("takes no tool call's title, wrapped or not, for an answer another loaded conversation gave in the same words", async () => {
    const rollout = otherFolderThread();
    const cmd = "echo Deploy finished for every region and the canary plus rollback checks passed cleanly";
    foreground = picker;
    const cases = [`• Ran ${cmd.replace(" plus", "\n  plus")}`, `• Ran ${cmd}`].flatMap((t) => [`Ran ${cmd}`, `**Ran ${cmd}**`].map((s) => ({ title: t, said: s })));
    for (const [i, { title: t, said: s }] of cases.entries()) {
      const ran = `${t}\n  └ Deploy finished`, peer = `01a16b22-7e1f-7072-8897-dddddddd000${i}`;
      elsewhereThread(peer, [s]);
      const both = await loaded(other, peer);
      screen = `  >_ OpenAI Codex (v0.164.0)\n\n${ran}\n\n› `;
      expect({ title: t, said: s, found: await resolve() }).toEqual({ title: t, said: s, found: null });
      screen = `  >_ OpenAI Codex (v0.164.0)\n\n• ${otherAnswer}\n\n${ran}\n\n› `;
      expect({ title: t, said: s, found: await resolve() }).toEqual({ title: t, said: s, found: rollout });
      await stopChild(both);
    }
  });

  heldIt("weighs another loaded conversation's answer in any layout Codex shows it in: a link by its target, a table, an escape decoded", async () => {
    const shown = `Verification results (${linkTarget}:12), as the run left them.`;
    const rollout = otherFolderThread([{ type: "agent_message", message: shown }]);
    foreground = picker; screen = `• ${shown}`;
    const alone = await loaded(other);
    expect(await resolve()).toBe(rollout);
    await stopChild(alone);
    const p = (f: string) => join(f, linkTarget);
    const w = (x: string) => `${x}, as the run left them.`;
    const forms: ((f: string) => string)[] = [
      (f) => w(`[Verification results](${p(f)}:12)`),
      (f) => w(`[Verification results](file://${p(f)}#L12)`),
      (f) => w(`[Verification results](${p(f).replaceAll("-", "%2D")}:12)`),
      (f) => w(`[Verification results](<${p(f)}#L12> "the results")`),
      (f) => `${w("[Verification results][results]")}\n\n[results]: ${p(f)}:12`,
      (f) => `${w("[Verification results][]")}\n\n[verification  results]: ${p(f)}:12`,
      (f) => `${w("[Verification results]")}\n\n[Verification Results]: <${p(f)}#L12>`,
      (f) => { symlinkSync(f, `${f}-link`); return w(`[Verification results](${join(`${f}-link`, linkTarget)}#L12)`); },
      (f) => `${w("[Verification results][report]")}\n\n[report]: ${p(f)}:12\n[report]: /unrelated/no-evidence.txt`,
      (f) => `${w("[Verification results][report]")}\n\n> [report]:\n>   ${p(f)}:12`,
      (f) => `[Verification results](${p(f).replace("resume-picker", "resume&#45;picker")}:12), as the run l&#101;ft them.`,
      (f) => w(`[Verification results](${p(f).replace("picker", "pick%65r")}:12)`),
      (f) => w(`[Verification results](${p(f)}:12 "An \\"escaped\\" title")`),
      (f) => w(`[Verification results](file://${p(f)}?download=yes#L12)`),
      (f) => `| Item | Link |\n| --- | --- |\n| Verification | [results](${p(f)}:12) |\n\nThat is as the run left them.`,
      (f) => w(`[Verification results](${p(f)}#L1C2)`),
    ];
    for (const [i, form] of forms.entries()) {
      const peer = `01a16b22-7e1f-7072-8897-dddddddd${String(i).padStart(4, "0")}`;
      elsewhereThread(peer, [form(join(root, `elsewhere-${peer.slice(-4)}`))]);
      const both = await loaded(other, peer);
      expect({ index: i, found: await resolve() }).toEqual({ index: i, found: null });
      await stopChild(both);
    }
  });

  const aloneThenPeerCases: readonly [string, string, string, () => string[], boolean][] = [
    ["weighs an autolink another loaded conversation answered with, which Codex shows with its address after it",
      `See ${linkUrl} (${linkUrl}), as the run left them.`, "01a16b22-7e1f-7072-8897-dddddddd0100", () => [`See <${linkUrl}>, as the run left them.`], false],
    ["weighs another loaded conversation's answer in a script without spaces, a reference link inside a word",
      cjk("使用指南"), "01a16b22-7e1f-7072-8897-dddddddd0400", () => [`${cjk("[使用指南][guide]")}\n\n[guide]: https://example.com/guide`], false],
    ["weighs the words an answer ends with, the first only as far as the screen's match of it goes",
      `${"q".repeat(20)}${longWord} results (${linkTarget}:12), as the run left them.`, "01a16b22-7e1f-7072-8897-dddddddd0300",
      () => [`[${"q".repeat(9)}${longWord} results](${join(root, "elsewhere-0300", linkTarget)}:12), as the run left them.`], false],
    ["weighs a named entity another loaded conversation wrote as the letter Codex shows",
      entityAnswer("réexaminations"), "01a16b22-7e1f-7072-8897-dddddddd0600", () => [entityAnswer("r&eacute;examinations")], false],
    ["offers nothing while weighing another loaded conversation's named entities would take too long",
      otherAnswer, "01a16b22-7e1f-7072-8897-dddddddd0900", () => [`Another conversation resumed through ${"z&shy;".repeat(100_000)}`], false],
    ["offers nothing while the loaded conversations' histories are larger than is read",
      otherAnswer, "01a16b22-7e1f-7072-8897-dddddddd0700", () => ["Something else entirely."], true],
  ];
  posixIt.each(aloneThenPeerCases)("%s", async (_, shown, peer, makeRecords, oversized) => {
    const rollout = otherFolderThread([{ type: "agent_message", message: shown }]);
    foreground = picker; screen = `• ${shown}`;
    const alone = await loaded(other);
    expect(await resolve()).toBe(rollout);
    await stopChild(alone);
    const peerFile = elsewhereThread(peer, makeRecords());
    if (oversized) truncateSync(peerFile, 129 * 1024 * 1024);
    await loaded(other, peer);
    expect(await resolve()).toBeNull();
  }, 20_000);

  posixIt.each([
    ["takes no answer the screen shows only across another conversation's answers, side by side", async () => {
      const sentences = ["The database migration completed successfully.", "All configuration checks passed verification.", "The remaining workspace changes are committed."];
      const rollout = otherFolderThread([{ type: "agent_message", message: sentences.join(" ") }]);
      const peer = "01a16b22-7e1f-7072-8897-dddddddd0500";
      elsewhereThread(peer, sentences.flatMap((s) => [resp({ type: "message", role: "assistant", content: [{ type: "output_text", text: s }] }), said("agent_message", s)]));
      foreground = picker; await loaded(other, peer);
      screen = `• ${sentences.join(" ")}`; expect(await resolve()).toBe(rollout);
      screen = sentences.map((s) => `• ${s}`).join("\n\n"); expect(await resolve()).toBeNull();
    }],
    ["offers nothing while one loaded conversation's history keeps more text than all may", async () => {
      const rollout = otherFolderThread(), peer = "01a16b22-7e1f-7072-8897-dddddddd0a00";
      elsewhereThread(peer, Array.from({ length: 40 }, (_, i) => `Another answer, number ${i}, about something else entirely.`));
      foreground = picker; screen = `• ${otherAnswer}`; await loaded(other, peer);
      expect(await resolve()).toBe(rollout);
      limitCodexHistoryForTests(128 * 1024 * 1024, 1024);
      try { expect(await resolve()).toBeNull(); } finally { limitCodexHistoryForTests(); }
      expect(await resolve()).toBe(rollout);
    }],
    ["offers nothing for an answer only a codex exec run or a subagent gave", async () => {
      const rollout = otherFolderThread(), answerOf = (w: string) => `An answer only the ${w} gave, about the loaded threads and the picker, in its own words.`;
      const exec = "01a16b22-7e1f-7072-8897-dddddddd0800", subagent = "01a16b22-7e1f-7072-8897-dddddddd0801";
      elsewhereThread(exec, [answerOf("exec run")], "exec"); elsewhereThread(subagent, [answerOf("subagent")]);
      withDb((db) => db.query("UPDATE threads SET agent_role = 'worker' WHERE id = ?").run(subagent));
      foreground = picker; await loaded(other, exec, subagent);
      for (const who of ["exec run", "subagent"]) { screen = `• ${answerOf(who)}`; expect({ who, found: await resolve() }).toEqual({ who, found: null }); }
      screen = `• ${otherAnswer}`; expect(await resolve()).toBe(rollout);
    }],
    ["offers nothing while weighing another loaded conversation's words would take too long", async () => {
      const rollout = otherFolderThread(); foreground = picker; screen = `• ${otherAnswer}`;
      for (const [id, records, expected] of [
        ["01a16b22-7e1f-7072-8897-dddddddd0200", Array.from({ length: 100 }, (_, i) => `Another conversation resumed through number ${i}.`), rollout],
        ["01a16b22-7e1f-7072-8897-dddddddd0201", Array.from({ length: 2100 }, (_, i) => `Another conversation resumed through number ${i}.`), null],
        ["01a16b22-7e1f-7072-8897-dddddddd0202", [`Another conversation resumed through ${"x".repeat(8_500_000)}`], null],
      ] as const) {
        elsewhereThread(id, records); const holder = await loaded(other, id);
        expect(await resolve()).toBe(expected); await stopChild(holder);
      }
    }],
    ["leaves a match among this folder's threads as it was, whatever else is loaded", async () => {
      otherFolderThread([{ type: "agent_message", message: answer }]); foreground = picker; screen = answer;
      await loaded(other, thread); expect(await resolve()).toBe(path);
    }],
    ["leaves this folder's conversations to this folder's lookup, loaded or not", async () => {
      folderThread("01a0c7a1-56d9-7e20-9f08-f7a2d973bc03", [said("agent_message", answer)], 1, 1);
      otherFolderThread(); foreground = picker; screen = `• ${answer}`;
      await loaded(thread, other); expect(await resolve()).toBeNull();
    }],
    ["leaves this folder's short answers first, below a prompt that quotes another conversation", async () => {
      otherFolderThread();
      const quote = `Quote: ${otherAnswer}`, first = "The fixture is ready for careful inspection.", second = "All requested configuration checks have completed.";
      ownThread([said("user_message", quote), said("agent_message", first), said("user_message", "next"), said("agent_message", second)]);
      foreground = picker; screen = `OpenAI Codex (v1.0)\n\n› ${quote}\n\n• ${first}\n\n› next\n\n• ${second}\n\n› `;
      await loaded(other, thread); expect(await resolve()).toBe(path);
    }],
    ["takes no answer the pane's own conversation quoted, or its input box holds", async () => {
      otherFolderThread(); const quote = `Quote: ${otherAnswer}`;
      ownThread([said("user_message", quote)]); foreground = picker; screen = `OpenAI Codex (v1.0)\n\n› ${quote}\n\n› `;
      await loaded(other, thread); expect(await resolve()).toBeNull();
      ownThread([said("user_message", "hi"), said("agent_message", "Hello.")]);
      screen = `OpenAI Codex (v1.0)\n\n› hi\n\n• Hello.\n\n› ${otherAnswer}`; expect(await resolve()).toBeNull();
    }],
    ["offers nothing to a TUI of a remote app server, or without a Codex process", async () => {
      otherFolderThread(); screen = `• ${otherAnswer}`; await loaded(other);
      for (const fg of [[{ pid: 2147483647, argv: ["codex", "resume", "--remote", "ws://host:4500"] }], []]) { foreground = fg; expect(await resolve()).toBeNull(); }
    }],
    ["offers none of them past 32 loaded threads", async () => {
      otherFolderThread(); screen = `• ${otherAnswer}`; foreground = picker;
      const many = Array.from({ length: 32 }, (_, i) => `01a16b22-7e1f-7072-8897-${String(i).padStart(12, "0")}`);
      withDb((db) => db.transaction(() => {
        for (const id of many) {
          const rollout = join(home, "sessions", `rollout-${id}.jsonl`);
          writeRollout(rollout, id, [], { cwd: join(root, "elsewhere") });
          db.query("INSERT INTO threads VALUES (?, ?, ?, 0, NULL, 2, 2, 'cli')").run(id, rollout, join(root, "elsewhere"));
        }
      })());
      await loaded(other, ...many); expect(await resolve()).toBeNull();
    }],
    ["takes nothing but answers from the screen: no picker row, no prompt of a conversation not saved yet, no queued message or status", async () => {
      otherFolderThread(); foreground = picker; await loaded(other);
      const box = (b: string) => `  >_ OpenAI Codex (v0.164.0)\n\n${b}\n\n› `;
      await expectNullScreens([
        `  Resume a previous session\n\n  Updated     Branch  Conversation\n> 2 minutes  main    Quote: ${otherAnswer}\n  3 days      main    Something else`,
        box(`› Quote: ${otherAnswer}\n\n• Working (2s • esc to interrupt)`),
        box(`› hi\n\n• Working (2s • esc to interrupt)\n\n• Queued follow-up inputs\n  ↳ Quote: ${otherAnswer}\n    ⇧← edit last queued message`),
        box(`› Inspect the repository.\n\n• ${otherAnswer} (1m 05s • esc to interrupt)`),
        box(`› Inspect the repository.\n\n• ${otherAnswer} (0s) · Reconnecting`),
        box(`› Inspect the repository.\n\n• ${otherAnswer} and the rest of a long headl…  `),
        box(`• Running python3 emit-log.py\n  └\n    ${otherAnswer}`),
        box(`• Questions 1/1 answered\n  • Which text?\n    answer: ${otherAnswer}`),
        box(`• Questions 1/1 answered\n  • Which text?\n    note: ${otherAnswer}`),
      ]);
    }],
    ["leaves out the turn of a thread a codex exec run holds, as it shows an answer only once written", async () => {
      const rollout = otherFolderThread(), exec = "01a16b22-7e1f-7072-8897-ffffffffffff";
      elsewhereThread(exec, [ev({ type: "task_started" })], "exec"); foreground = picker; screen = `• ${otherAnswer}`;
      await loaded(other); const run = await loadedByExec(exec);
      expect(await resolve()).toBe(rollout);
      await stopChild(run); await loaded(exec); expect(await resolve()).toBeNull();
    }],
  ] as const)("%s", async (_, run) => run(), 20_000);

  posixIt.each([
    ["offers nothing while another loaded conversation may show an answer it has not written", false],
    ["offers nothing while another loaded conversation had a turn fail since it was loaded, as its screen keeps what it streamed", true],
  ] as const)("%s", async (_, failMode) => {
    const rollout = otherFolderThread(), peer = "01a16b22-7e1f-7072-8897-ffffffffffff", now = () => new Date().toISOString();
    const prompt = { type: "item_completed", item: { type: "UserMessage", id: "prompt", content: [{ type: "text", text: "go" }] } };
    const failed = (ts = now()) => ev({ type: "task_complete", turn_id: "failed", last_agent_message: null, error: { message: "stream disconnected before completion" } }, ts);
    const peerFile = elsewhereThread(peer, []);
    appendRecs(peerFile, failMode
      ? [ev({ type: "task_started" }, "2026-01-01T00:00:00Z"), failed("2026-01-01T00:00:02Z")]
      : [ev({ type: "task_started" }, "2026-01-01T00:00:00Z"), ev(prompt, "2026-01-01T00:00:01Z"), ev({ type: "turn_aborted" }, "2026-01-01T00:00:02Z")]);
    foreground = picker; screen = failMode ? `• ${otherAnswer}` : `  >_ OpenAI Codex (v0.164.0)\n\n› go\n\n• ${otherAnswer}\n\n› `;
    await loaded(other, peer); expect(await resolve()).toBe(rollout);
    const steps: readonly [RolloutRecord[], string | null][] = failMode ? [
      [[ev({ type: "task_started" }, now()), failed()], null],
      [[ev({ type: "task_started" }, now()), ev({ type: "agent_message", message: "Understood." }, now()), ev({ type: "task_complete", turn_id: "next", last_agent_message: "Understood." }, now())], null],
    ] : [
      [[ev({ type: "task_started" }, now()), ev(prompt, now())], null],
      [[ev({ type: "task_complete" }, now())], rollout],
      [[ev({ type: "task_started" }, now()), ev(prompt, now()), ev({ type: "turn_aborted" }, now())], null],
      [[ev({ type: "task_started" }, now()), ev(prompt, now()), ev({ type: "agent_message", message: "Understood." }, now()), ev({ type: "task_complete" }, now())], null],
    ];
    for (const [recs, expected] of steps) { appendRecs(peerFile, recs); expect(await resolve()).toBe(expected); }
  }, 20_000);

  linuxIt("counts a loaded thread one read of the kernel's lock table left out", async () => {
    const rollout = otherFolderThread(), peer = "01a16b22-7e1f-7072-8897-dddddddd0b00";
    foreground = picker; screen = `• ${otherAnswer}`;
    elsewhereThread(peer, [otherAnswer]);
    const holder = await loaded(other, peer);
    const line = (i: number, id: string) => `${i}: FLOCK  ADVISORY  WRITE ${holder.pid} 00:00:${statSync(join(home, "thread-writer-locks", `${id}.lock`), { bigint: true }).ino} 0 EOF`;
    const whole = `${line(1, other)}\n${line(2, peer)}\n`, withoutPeer = `${line(1, other)}\n`;
    const readFile = fs.readFileSync, readDir = fs.readdirSync;
    const tearing = async (torn: number) => {
      let reads = 0;
      return withSpies([spyOn(fs, "readFileSync").mockImplementation(((file: string, opts: "utf8") =>
        file !== "/proc/locks" ? readFile(file, opts) : ++reads > torn ? whole : withoutPeer) as typeof fs.readFileSync)], async () => ({ found: await resolve(), reads }));
    };
    for (const [torn, found, reads] of [[0, null, 1], [Infinity, rollout, 3], [1, null, 2], [2, null, 3]] as const) {
      expect(await tearing(torn)).toEqual({ found, reads });
    }
    let listings = 0;
    await withSpies([spyOn(fs, "readdirSync").mockImplementation(((dir: string, ...rest: unknown[]) => {
      const names = (readDir as (p: string, ...m: unknown[]) => string[])(dir, ...rest);
      if (dir !== `/proc/${holder.pid}/fd` || ++listings > 1) return names;
      return names.filter((d) => { try { return !fs.readlinkSync(`${dir}/${d}`).endsWith(`${peer}.lock`); } catch { return true; } });
    }) as typeof fs.readdirSync)], async () => { expect(await tearing(1)).toEqual({ found: null, reads: 2 }); });
  }, 20_000);
});

// --- Argv & short-session peer store tests ---

it.each([
  ["does not guess a session when argv and proc data are unavailable", 2147483647],
  ["does not trust the Codex name when recovered argv belongs to another executable", process.pid],
] as const)("%s", async (_, pid) => {
  foreground = [{ pid, name: "codex" }];
  expect(await resolve()).toBeNull();
});

it("does not use an alias resume after a newer interactive thread starts", async () => {
  foreground = [{ pid: 2147483647, argv: ["/usr/bin/codex.opencodex-real", "resume", thread] }];
  expect(await resolve()).toBe(path);
  insertThread("01a0c7a1-56d9-7e20-9f08-f7a2d973bc02", join(home, "sessions", "missing.jsonl"), root, 2, 2);
  expect(await resolve()).toBeNull();
});

const shortPrompt = "Check fixture";
const shortAnswer = "The fixture is ready for inspection.";
const shortScreen = `OpenAI Codex (v1.0)\n\n› ${shortPrompt}\n\n• ${shortAnswer}\n\n› `;
const shortRollout = (file: string, prompt = shortPrompt, reply = shortAnswer): void =>
  writeRollout(file, thread, [said("user_message", prompt), said("agent_message", reply)]);

async function shortSession(milliseconds = true, cwd = root): Promise<number> {
  const child = await runningCodex(false, { ...process.env, CODEX_HOME: home });
  foreground = [{ pid: child.pid, argv: [join(root, "codex")] }];
  const started = processStartedAt(child.pid);
  if (started === null) throw new Error("fixture process start is unavailable");
  const created = Math.max(Math.ceil(Date.now() / 1000) * 1000, Math.ceil((started + 1000) / 1000) * 1000 + 1000);
  withDb((db) => {
    db.exec("ALTER TABLE threads ADD COLUMN first_user_message TEXT");
    if (milliseconds) db.exec("ALTER TABLE threads ADD COLUMN created_at_ms INTEGER");
    db.query("UPDATE threads SET cwd = ?, created_at = ?, first_user_message = ?").run(cwd, Math.floor(created / 1000), shortPrompt);
    if (milliseconds) db.query("UPDATE threads SET created_at_ms = ?").run(created);
  });
  shortRollout(path); screen = shortScreen;
  return created;
}

const addShortThread = (id: string, file: string, created: number, prompt = "Other fixture", source = "cli", role: string | null = null, archived = 0): void =>
  withDb((db) => db.query("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(id, file, root, archived, role, Math.floor(created / 1000), 2, source, prompt, created));

function makeStore(name: string, mode: "copy" | "symlink" | "missing" | "directory" = "copy"): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const dbFile = join(dir, "state_5.sqlite");
  if (mode === "copy") fs.copyFileSync(join(home, "state_5.sqlite"), dbFile);
  else if (mode === "symlink") symlinkSync(join(home, "state_5.sqlite"), dbFile);
  else if (mode === "directory") mkdirSync(dbFile);
  return dir;
}
const spawnCodexIn = async (codexHome: string, argvExtra: readonly string[] = []) => ({
  pid: (await runningCodex(false, { ...process.env, CODEX_HOME: codexHome })).pid,
  argv: [join(root, "codex"), ...argvExtra],
});
const setPeer = async (codexHome: string, shown: string, argvExtra: readonly string[] = []) => {
  foregrounds.set("peer", [await spawnCodexIn(codexHome, argvExtra)]);
  peerScreens.set("peer", shown);
};

shortIt.each([
  ["ignores a same-directory peer that uses another Codex home", () => setPeer(makeStore("other-codex-home"), "Working…"), true],
  ["ignores a default-home peer beside an isolated Codex profile", async () => {
    const userHome = join(root, "other-user");
    mkdirSync(join(userHome, ".codex"), { recursive: true });
    fs.copyFileSync(join(home, "state_5.sqlite"), join(userHome, ".codex", "state_5.sqlite"));
    const env = Object.fromEntries(Object.entries(process.env).filter(([n]) => n !== "CODEX_HOME"));
    foregrounds.set("peer", [{ pid: (await runningCodex(false, { ...env, HOME: userHome })).pid, argv: [join(root, "codex")] }]);
    peerScreens.set("peer", shortScreen);
  }, true],
  ["keeps a peer sharing the selected native database through a symlink ambiguous", () => setPeer(makeStore("other-codex-home", "symlink"), shortScreen), false],
  ["compares the selected and actual databases through different Codex homes", async () => {
    foreground = [await spawnCodexIn(makeStore("actual-codex-home", "symlink"))];
    await setPeer(makeStore("other-codex-home"), "Working…");
  }, true],
  ["keeps a peer with a missing native database competitive", () => setPeer(makeStore("other-codex-home", "missing"), shortScreen), false],
  ["keeps a peer with a directory native database competitive", () => setPeer(makeStore("other-codex-home", "directory"), shortScreen), false],
  ["keeps a peer ambiguous while any of its Codex processes shares the selected store", async () => {
    foregrounds.set("peer", [await spawnCodexIn(makeStore("other-codex-home")), await spawnCodexIn(home)]);
    peerScreens.set("peer", "Working…");
  }, false],
  ["keeps a peer ambiguous while one of its foreground processes cannot be read", async () => {
    foregrounds.set("peer", [await spawnCodexIn(makeStore("other-codex-home")), { pid: 2147483647 }]);
    peerScreens.set("peer", "Working\u2026");
  }, false],
  ["keeps peers ambiguous while one of this pane's foreground processes cannot be read", async () => {
    foreground.push({ pid: 2147483647 });
    await setPeer(makeStore("other-codex-home"), "Working\u2026");
  }, false],
  ["keeps peers ambiguous while any of this pane's Codex processes uses another store", async () => {
    const otherHome = makeStore("other-codex-home");
    foreground.push(await spawnCodexIn(otherHome));
    await setPeer(otherHome, "Working…");
  }, false],
  ["keeps a peer with an inaccessible environment ambiguous", async () => {
    foregrounds.set("peer", [{ pid: 2147483647, argv: [join(root, "codex")] }]);
    peerScreens.set("peer", "Working…");
  }, false],
  ["keeps peers ambiguous when the selected store differs from the pane's actual store", async () => {
    foreground = [await spawnCodexIn(makeStore("other-codex-home"))];
    await setPeer(home, "Working…");
  }, false],
] as const)("%s", async (_, setup, resolves) => {
  await shortSession();
  await setup();
  expect(await resolvePair()).toBe(resolves ? path : null);
});

shortIt("takes no short answer for an unlabelled pane while an unlabelled peer on the same store shows it too", async () => {
  await shortSession();
  unlabelled = true;
  await setPeer(home, shortScreen);
  expect(await resolve([unlabelledPane(root, { agent_status: "working" }), unlabelledPane("peer", { agent_status: "working" })])).toBeNull();
});

shortIt.each([
  ...REMOTE_FLAGS.map(([flag, r]) => [`keeps a remote peer ambiguous with ${flag}`, false, r] as const),
  ...REMOTE_FLAGS.map(([flag, r]) => [`keeps local peers ambiguous when this pane uses ${flag}`, true, r] as const),
])("%s", async (_, onOwn, remote) => {
  await shortSession();
  if (onOwn) foreground[0]!.argv = [join(root, "codex"), ...remote];
  await setPeer(makeStore("other-codex-home"), shortScreen, onOwn ? [] : remote);
  expect(await resolvePair()).toBeNull();
});

shortIt.each(["same", "trailing slash", "symlink"] as const)("keeps a same-store peer ambiguous through its %s path", async (spelling) => {
  await shortSession();
  const alias = join(root, "codex-alias");
  if (spelling === "symlink") symlinkSync(home, alias, "dir");
  await setPeer(spelling === "symlink" ? alias : spelling === "trailing slash" ? `${home}/` : home, "Working…");
  expect(await resolvePair()).toBeNull();
});

const peerThread = "01a0c7a1-56d9-7e20-9f08-f7a2d973bc09";
const peerPrompt = "explain the cache layer";
const peerAnswer = "The cache layer keeps each rendered page for ten minutes, keyed by its route and the user's locale, and evicts the oldest first.";
const peerScreenOf = (reply: string) => `OpenAI Codex (v1.0)\n\n› ${peerPrompt}\n\n• ${reply}\n\n› `;
function peerNewThread(created: number, reply = peerAnswer): string {
  const file = join(home, "sessions", `rollout-${peerThread}.jsonl`);
  writeRollout(file, peerThread, [said("user_message", peerPrompt), said("agent_message", reply)]);
  addShortThread(peerThread, file, created, peerPrompt);
  return file;
}

const addOld = (id: string, prompt: string, reply: string, offsetMs = -60_000, created = 0) => {
  const f = join(home, "sessions", `${id}.jsonl`);
  shortRollout(f, prompt, reply);
  addShortThread(id, f, created + offsetMs, prompt);
  return f;
};
const runShortCases: readonly [string, (created: number) => Promise<void>][] = [
  ["resolves one submitted short exchange without keeping a screenless binding", async () => {
    expect(await resolve()).toBe(path);
    screen = "• The fixture is ready for inspection."; expect(await resolve()).toBeNull();
  }],
  ["resolves a submitted hello and short reply without requiring a longer answer", async () => {
    withDb((db) => db.query("UPDATE threads SET first_user_message = 'hello'").run());
    shortRollout(path, "hello"); screen = shortScreen.replace(shortPrompt, "hello");
    expect(await resolve()).toBe(path);
  }],
  ["resolves its exact first exchange beside a different same-directory conversation", async (created) => {
    addOld("other", "Other fixture", "A different short reply.", -60_000, created);
    peerScreens.set("peer", "OpenAI Codex (v1.0)\n› Other fixture\n• A different short reply.\n› ");
    expect(await resolvePair()).toBe(path);
  }],
  ["resolves a short first exchange beside an older same-directory conversation that Codex compressed (.jsonl.zst)", async (created) => {
    const otherFile = addOld("other", "Other fixture", "A different short reply.", -60_000, created);
    writeFileSync(`${otherFile}.zst`, Bun.zstdCompressSync(fs.readFileSync(otherFile))); rmSync(otherFile);
    expect(await resolve()).toBe(path);
  }],
  ["rejects unknown or matching peer screens when a header has scrolled away", async () => {
    for (const peer of [shortScreen.replace("OpenAI Codex (v1.0)\n", ""), "", "Working…", new Error("fixture pane disappeared")]) {
      peerScreens.set("peer", peer); expect(await resolvePair()).toBeNull();
    }
  }],
  ["accepts a headerless peer only with a substantial match to a different conversation", async (created) => {
    addOld("other", "Other fixture", answer, -60_000, created);
    peerScreens.set("peer", `› Other fixture\n• ${answer}\n› `); expect(await resolvePair()).toBe(path);
    const noHead = shortScreen.replace("OpenAI Codex (v1.0)\n", "");
    for (const mixed of [`${shortScreen}\n• ${answer}`, `${noHead}\n• ${answer}`, `• ${answer}\n${noHead}`]) {
      peerScreens.set("peer", mixed); expect(await resolvePair()).toBeNull();
    }
  }],
  ["leaves a short first exchange undecided while the title offers another folder's conversation with the same one (#896)", async () => {
    expect(await resolve()).toBe(path);
    otherFolderThread([{ type: "user_message", message: shortPrompt }, { type: "agent_message", message: shortAnswer }]);
    title = `${shortPrompt} | elsewhere | ${other}`; expect(await resolve()).toBeNull();
  }],
  ["rejects a thread made before its process could have started, and takes one made as it starts", async () => {
    const started = 1_001_000;
    const setC = (c: number) => withDb((db) => db.query("UPDATE threads SET created_at = ?, created_at_ms = ?").run(Math.floor(c / 1000), c));
    await withSpies([spyOn(processStart, "processStartLowerBound").mockReturnValue(started)], async () => {
      setC(started - 1); expect(await resolve()).toBeNull();
      setC(started); expect(await resolve()).toBe(path);
    });
  }],
  ["leaves out a thread another pane shows a long answer of below its first prompt, and keeps it theirs", async (created) => {
    peerNewThread(created + 1000); peerScreens.set("peer", peerScreenOf(peerAnswer));
    expect(await resolvePair()).toBe(path); expect(await resolvePair()).toBe(path);
  }],
  ["does not keep a screen claim from a tmux peer with no attachment proof", async (created) => {
    const peerRollout = peerNewThread(created + 1000);
    foregrounds.set("peer", [{ pid: 2147483647, argv: ["tmux", "attach"] }]);
    peerScreens.set("peer", peerScreenOf(peerAnswer));
    await withSpies([spyOn(tmux, "tmuxCodexProcess").mockResolvedValue(null)], async () => {
      expect(await resolvePair()).toBe(path);
      peerScreens.set("peer", "");
      reportedSession = { source: "fixture", agent: "codex", kind: "path", value: peerRollout };
      screen = "";
      expect(await codexOpenRollout(root, root, home)).toBe(peerRollout);
    });
  }],
  ["leaves out the rollout herdr reports for another pane", async (created) => {
    const theirs = peerNewThread(created + 1000, "ok"); peerScreens.set("peer", peerScreenOf("ok"));
    expect(await resolvePair("peer", { agent_session: { source: "herdr:codex", agent: "codex", kind: "path", value: theirs } } as Partial<Pane>)).toBe(path);
  }],
  ["leaves out its only new thread when herdr reports it for another pane", async () => {
    peerScreens.set("peer", "OpenAI Codex (v1.0)\n› Other fixture\n• A different short reply.\n› ");
    expect(await resolvePair("peer", { agent_session: { source: "herdr:codex", agent: "codex", kind: "path", value: path } } as Partial<Pane>)).toBeNull();
    expect(await resolvePair()).toBe(path);
  }],
  ["still cannot tell when nothing ties the other thread to another pane", async (created) => {
    peerNewThread(created + 1000, "ok"); peerScreens.set("peer", peerScreenOf("ok")); expect(await resolvePair()).toBeNull();
  }],
  ["claims nothing for a long answer another pane shows under some other prompt (pasted, quoted)", async (created) => {
    peerNewThread(created + 1000); peerScreens.set("peer", `OpenAI Codex (v1.0)\n\n› what did the other pane say?\n\n• ${peerAnswer}\n\n› `);
    expect(await resolvePair()).toBeNull();
  }],
  ["requires a submitted first prompt and exact answer, not a composer or quote (control)", async () => {
    await expectNullScreens([
      `OpenAI Codex (v1.0)\n› ${shortPrompt}`, shortScreen.replace(`› ${shortPrompt}`, `    › ${shortPrompt}`),
      shortScreen.replace(shortPrompt, "Check-fixture"), shortScreen.replace(shortPrompt, "Check fixture again"),
      shortScreen.replace(`› ${shortPrompt}`, `› Earlier request\n• Earlier answer\n› ${shortPrompt}`), shortScreen.replace(shortAnswer, "Ready"),
    ]);
    shortRollout(path, shortPrompt, "Ready"); screen = shortScreen.replace(shortAnswer, "Ready"); expect(await resolve()).toBe(path);
    shortRollout(path, shortPrompt, ""); screen = shortScreen.replace(shortAnswer, ""); expect(await resolve()).toBeNull();
  }],
  ["retains older resumed later turns as competitors to a new first prompt", async (created) => {
    appendRecs(addOld("old", "Original request", "Original answer", -60_000, created), [said("user_message", shortPrompt), said("agent_message", shortAnswer)]);
    expect(await resolve()).toBeNull();
  }],
  ["allows a readable older thread whose exchange cannot explain the screen", async (created) => {
    addOld("old", "Original request", "An unrelated original answer.", -60_000, created); expect(await resolve()).toBe(path);
  }],
  ["checks every exchange in a tool-heavy older thread instead of rejecting its file size", async (created) => {
    const old = addOld("tool-heavy", "Original request", "An unrelated original answer.", -60_000, created);
    appendFileSync(old, jsonl([resp({ type: "function_call_output", call_id: "tool", output: "x".repeat(64 * 1024) })]).repeat(20));
    expect(await resolve()).toBe(path);
    appendRecs(old, [said("user_message", shortPrompt), said("agent_message", shortAnswer)]); expect(await resolve()).toBeNull();
  }],
  ["reads an older rollout once, then only what is appended to it", async (created) => {
    const old = addOld("tool-heavy", "Original request", "An unrelated original answer.", -60_000, created);
    const output = jsonl([resp({ type: "function_call_output", call_id: "tool", output: "x".repeat(64 * 1024) })]);
    appendFileSync(old, output.repeat(20));
    utimesSync(old, 1_700_000_000, 1_700_000_000); expect(await resolve()).toBe(path);
    const fd = openSync(old, "r+"); writeSync(fd, '"', statSync(old).size - 100); closeSync(fd);
    utimesSync(old, 1_700_000_000, 1_700_000_000); expect(await resolve()).toBe(path);
    appendFileSync(old, output); expect(await resolve()).toBe(path);
    appendRecs(old, [said("user_message", shortPrompt), said("agent_message", shortAnswer)]); expect(await resolve()).toBeNull();
  }],
  ["rejects cumulative retained messages over the short matching limit", async (created) => {
    const f = addOld("other", "Other fixture", "A different short reply.", -60_000, created);
    const msg = jsonl([said("agent_message", "x".repeat(64 * 1024))]);
    appendFileSync(f, msg.repeat(15)); expect(await resolve()).toBe(path);
    appendFileSync(f, msg.repeat(2)); expect(await resolve()).toBeNull();
  }],
  ["does not erase unreadable older or new threads to manufacture uniqueness", async (created) => {
    addShortThread("missing", join(home, "sessions", "missing.jsonl"), created - 60_000); expect(await resolve()).toBeNull();
    withDb((db) => db.query("UPDATE threads SET created_at_ms = ? WHERE id = 'missing'").run(created)); expect(await resolve()).toBeNull();
  }],
  ["rejects two new readable threads even when only one exchange matches", async (created) => {
    addOld("other", "Other fixture", "Another unrelated answer.", 0, created); expect(await resolve()).toBeNull();
  }],
  ["rejects candidate overflow instead of hiding ambiguity past the limit", async (created) => {
    for (let i = 0; i < 34; i++) addShortThread(`other-${i}`, join(home, "sessions", `missing-${i}.jsonl`), created);
    expect(await resolve()).toBeNull();
  }],
  ["excludes exec, subagent and archived rows from interactive uniqueness", async (created) => {
    for (const [source, role, archived] of [["exec", null, 0], ["cli", "worker", 0], ["cli", null, 1]] as const) {
      addShortThread(`excluded-${source}-${role}-${archived}`, join(home, "sessions", "missing.jsonl"), created, shortPrompt, source, role, archived);
    }
    expect(await resolve()).toBe(path);
  }],
  ["rejects unsafe, incomplete, malformed and history-derived rollouts", async () => {
    const outside = join(root, "outside.jsonl"); shortRollout(outside);
    rmSync(path); symlinkSync(outside, path); expect(await resolve()).toBeNull(); rmSync(path);
    for (const corruption of ['{"type":', "not json\n", " ".repeat(1024 * 1024)]) {
      shortRollout(path); appendFileSync(path, corruption); expect(await resolve()).toBeNull();
    }
    writeFileSync(path, `${JSON.stringify({ type: "session_meta", payload: { id: thread, history_base: { path: outside } } })}\n`);
    expect(await resolve()).toBeNull();
  }],
  ["does not borrow another same-directory pane's thread, even without a binding", async () => {
    const panes = [fixturePane(), fixturePane("peer")];
    expect(await transcriptPath(root, root, home, panes)).toBeNull();
    expect(await transcriptPath("peer", root, home, panes)).toBeNull();
  }],
  ["rejects a thread already bound to another pane outside this directory", async () => {
    const panes = [fixturePane(), fixturePane("peer", join(root, "elsewhere"))];
    shortRollout(path, shortPrompt, answer); screen = answer; expect(await transcriptPath("peer", root, home, panes)).toBe(path);
    shortRollout(path); screen = shortScreen; expect(await transcriptPath(root, root, home, panes)).toBeNull();
  }],
  ["rejects unavailable process starts and timestamps before the process could have started", async (created) => {
    const started = processStartedAt(foreground[0]!.pid)!;
    withDb((db) => db.query("UPDATE threads SET created_at_ms = ?").run(started - 2500)); expect(await resolve()).toBeNull();
    withDb((db) => db.query("UPDATE threads SET created_at_ms = ?").run(created));
    foreground = [{ pid: 2147483647, argv: [join(root, "codex")] }]; expect(await resolve()).toBeNull();
  }],
  ["finds a profile's short conversation after native completion footers", async () => {
    withDb((db) => db.query("UPDATE threads SET source = 'vscode', first_user_message = 'hi'").run());
    shortRollout(path, "hi", "Hi! What would you like to work on?");
    appendRecs(path, [said("user_message", "hi"), said("agent_message", "Hi again! How can I help?")]);
    screen = "OpenAI Codex (v0.163.0)\n• Model changed to gpt-6-luna medium\n\n› hi\n\n• Hi! What would you like to work on?\n\n  Worked for 1s • 11:11 AM\n\n› hi\n\n• Hi again! How can I help?\n\n  Worked for 2s • 11:11 AM\n\n› Ask Codex to do anything";
    expect(await resolve()).toBe(path);
  }],
];
shortIt.each(runShortCases)("%s", async (_, run) => run(await shortSession()));

shortIt.each([
  ["resolves a seconds-only schema when creation is provably after process start", async () => {
    await shortSession(false); expect(await resolve()).toBe(path);
  }],
  ["takes a seconds-only thread made in its process's second", async () => {
    await shortSession(false);
    const bound = spyOn(processStart, "processStartLowerBound");
    await withSpies([bound], async () => {
      withDb((db) => db.query("UPDATE threads SET created_at = 1000").run());
      for (const s of [1_000_000, 1_000_999]) { bound.mockReturnValue(s); expect(await resolve()).toBe(path); }
      bound.mockReturnValue(1_001_000); expect(await resolve()).toBeNull();
    });
  }],
  ["handles a Windows stored cwd prefix using a Linux fixture process", async () => {
    const cwd = "D:\\fixture\\app"; await shortSession(true, `\\\\?\\${cwd}`);
    expect(await transcriptPath(root, cwd, home, [fixturePane(root, cwd)])).toBe(path);
  }],
] as const)("%s", async (_, run) => run());

it("tells the first-started pane's thread once the later pane shows its own first exchange", async () => {
  const starts = new Map([[900001, 1_000_000], [900002, 1_005_000]]);
  await withSpies([spyOn(processStart, "processStartLowerBound").mockImplementation((pid) => starts.get(pid) ?? null)], async () => {
    withDb((db) => {
      db.exec("ALTER TABLE threads ADD COLUMN first_user_message TEXT; ALTER TABLE threads ADD COLUMN created_at_ms INTEGER");
      db.query("UPDATE threads SET created_at = 1001, created_at_ms = 1001300, first_user_message = ?").run(shortPrompt);
    });
    shortRollout(path);
    const theirs = join(home, "sessions", "rollout-bravo.jsonl");
    writeRollout(theirs, "bravo", [said("user_message", "Reply with exactly one word: bravo"), said("agent_message", "bravo")]);
    addShortThread("bravo", theirs, 1_006_700, "Reply with exactly one word: bravo");
    foregrounds.set(root, [{ pid: 900001, argv: [join(root, "codex")] }]);
    foregrounds.set("peer", [{ pid: 900002, argv: [join(root, "codex")] }]);
    screen = shortScreen;
    const bravo = "OpenAI Codex (v1.0)\n\n› Reply with exactly one word: bravo\n\n• bravo\n\n› ";
    peerScreens.set("peer", bravo);
    const panes = [fixturePane(), fixturePane("peer")];
    expect(await transcriptPath(root, root, home, panes)).toBe(path);
    expect(await transcriptPath("peer", root, home, panes)).toBe(theirs);
    starts.delete(900002); expect(await transcriptPath(root, root, home, panes)).toBeNull();
    starts.set(900002, 1_005_000);
    peerScreens.set("peer", "› Reply with exactly one word: bravo\n\n• bravo\n\n› "); expect(await transcriptPath(root, root, home, panes)).toBeNull();
    peerScreens.set("peer", bravo); screen = bravo; expect(await transcriptPath(root, root, home, panes)).toBeNull();
    screen = `${shortScreen}Reply with exactly one word: bravo\n\n• bravo\n\n› `; expect(await transcriptPath(root, root, home, panes)).toBe(path);
  });
});

it.each([
  ["echo", "/usr/bin/codex", "resume", thread], ["node", "-e", "/usr/bin/codex", "resume", thread],
  ["python", "/usr/bin/codex.js", "resume", thread], ["/bin/sh", "-c", "/usr/bin/codex", "resume", thread],
  ["node", "--eval", "/usr/bin/codex", "resume", thread], ["node", "--require", "/usr/bin/codex", "resume", thread],
  ["node", "--no-warnings", "-e", "/usr/bin/codex", "resume", thread], ["node", "--eval=setInterval(()=>{},1000)", "/usr/bin/codex", "resume", thread],
  ["node", "--title", "/usr/bin/codex", "--eval=setInterval(()=>{},1000)", "resume", thread],
  ["node", "--import=./hook.mjs", "/usr/bin/codex", "resume", thread], ["/usr/bin/not-codex", "resume", thread],
].map((argv) => [argv.slice(0, 3).join(" "), argv] as const))("ignores unrelated executable or command arguments: %s", async (_, argv) => {
  foreground = [{ pid: 2147483647, argv: [...argv] }];
  expect(await resolve()).toBeNull();
});

it.each([
  ["/usr/bin/codex"], ["node", "/usr/lib/codex.js"], ["/bin/sh", "/usr/bin/codex"], ["bun", "/usr/lib/codex.js"],
  ["node", "--no-warnings", "/usr/bin/codex"], ["bash", "--", "/usr/bin/codex"], ["zsh", "/usr/bin/codex"],
  ["node", "--max-old-space-size=4096", "--no-warnings", "/usr/lib/codex.js"], ["node", "--title=codex", "--enable-source-maps", "/usr/lib/codex.js"],
  ["C:\\tools\\codex.exe"], ["C:\\tools\\node.exe", "C:\\tools\\codex.js"],
].map((exec) => [exec.join(" "), exec] as const))("preserves resume selection for %s", async (_, exec) => {
  foreground = [{ pid: 2147483647, argv: [...exec, "resume", thread] }];
  expect(await resolve()).toBe(path);
});

// --- Plain Codex pane safety ---

describe("another session's conversation is never shown for a plain Codex pane", () => {
  const shortReplies = ["The build finished without errors this time.", "All checks on the feature branch pass again."];
  const setOwn = (u: string, a: string) => ownThread([said("user_message", u), said("agent_message", a)]);
  function sameAnswersOtherPrompts(): string {
    ownThread([
      said("user_message", "Build the release for the first fixture"), said("agent_message", shortReplies[0]!),
      said("user_message", "Now check the first fixture's branch"), said("agent_message", shortReplies[1]!),
    ]);
    otherFolderThread([
      { type: "user_message", message: "Build the second fixture elsewhere" }, { type: "agent_message", message: shortReplies[0]! },
      { type: "user_message", message: "And check that second fixture's branch" }, { type: "agent_message", message: shortReplies[1]! },
    ]);
    return codexScreen(`› Build the second fixture elsewhere\n\n• ${shortReplies[0]}\n\n› And check that second fixture's branch\n\n• ${shortReplies[1]}`);
  }

  it.each([["live", [LIVE]], ["absent", [null]], ["live, absent, live", [LIVE, null, LIVE]]] as const)(
    "takes no short answers another conversation gave to the prompts the screen shows (process reads: %s)",
    async (_, reads) => {
      screen = sameAnswersOtherPrompts(); foreground = LIVE; processReads = [...reads];
      expect(await resolve()).toBeNull();
    },
  );

  it.each([
    ["takes no short answers given to prompts that differ from the shown ones only in punctuation", () => {
      const replies = ["The condition evaluates to true in this example.", "All checks on the feature branch pass again."];
      ownThread([said("user_message", "Check whether a < b for these inputs"), said("agent_message", replies[0]!), said("user_message", "Check the branch named feature-one"), said("agent_message", replies[1]!)]);
      otherFolderThread([{ type: "user_message", message: "Check whether a > b for these inputs" }, { type: "agent_message", message: replies[0]! }, { type: "user_message", message: "Check the branch named feature_one" }, { type: "agent_message", message: replies[1]! }]);
      screen = codexScreen(`› Check whether a > b for these inputs\n\n• ${replies[0]}\n\n› Check the branch named feature_one\n\n• ${replies[1]}`);
    }, false],
    ["still takes short answers below the prompts they answered", () => {
      sameAnswersOtherPrompts();
      screen = codexScreen(`› Build the release for the first fixture\n\n• ${shortReplies[0]}\n\n› Now check the first fixture's branch\n\n• ${shortReplies[1]}`);
    }, true],
    ["reads nothing from a screen once the pane's last process lookup finds no Codex", () => {
      screen = codexScreen(`› Explain the selection\n\n• ${answer}`); processReads = [[], []];
    }, false],
    ["reads no long answer whose markdown Codex renders its own way: the terminal stands in rather than a guess", () => {
      setOwn("Summarize the migration", "The **migration** now rewrites `legacy_records` in place, as _the important result_ shows; see [the plan](docs/plan.md) and:\n- every check passes, including a < b");
      screen = codexScreen("› Summarize the migration\n\n• The migration now rewrites legacy_records in place, as the important result shows; see the plan\n  (docs/plan.md) and:\n  - every check passes, including a < b");
    }, false],
  ] as const)("%s", async (_, setup, resolves) => {
    foreground = LIVE; setup();
    expect(await resolve()).toBe(resolves ? path : null);
  });

  it.each(["path", "id"] as const)("binds nothing by a reported %s alone that began before this pane's Codex, while another Codex pane here may run it", async (kind) => {
    await withSpies([spyOn(processStart, "processStartLowerBound").mockReturnValue(1_000_000), spyOn(processStart, "processStartUpperBound").mockReturnValue(1_000_000)], async () => {
      foreground = LIVE;
      reportedSession = { source: "herdr:codex", agent: "codex", kind, value: kind === "path" ? path : thread };
      peerScreens.set("peer", "");
      expect(await resolvePair()).toBeNull();
      expect(await codexOpenRollout(root, root, home)).toBeNull();
      screen = `• ${answer}`;
      expect(await resolvePair()).toBe(path);
    });
  });

  it("takes the reported thread as the pane's fresh conversation only when nothing else could have begun it", async () => {
    const starts = new Map([[900001, 1_000_000], [900002, 990_000], [900003, 1_005_000]]);
    const bound = spyOn(processStart, "processStartLowerBound").mockImplementation((pid) => starts.get(pid) ?? null);
    const upper = spyOn(processStart, "processStartUpperBound").mockImplementation((pid) => starts.get(pid) ?? null);
    const setCreated = (s: number) => withDb((db) => db.query("UPDATE threads SET created_at = ?").run(s));
    await withSpies([bound, upper], async () => {
      foreground = fresh(900001);
      reportedSession = { source: "herdr:codex", agent: "codex", kind: "id", value: thread };
      setCreated(1001); expect(await resolve()).toBe(path); expect(await codexOpenRollout(root, root, home)).toBe(path);
      setCreated(999); expect(await resolve()).toBeNull(); expect(await codexOpenRollout(root, root, home)).toBeNull();
      setCreated(1001); peerScreens.set("peer", "");
      foregrounds.set("peer", fresh(900002)); expect(await resolvePair()).toBeNull();
      starts.set(900005, 1_001_290); foregrounds.set("peer", fresh(900005)); expect(await resolvePair()).toBeNull();
      foregrounds.set("peer", fresh(900003)); expect(await resolvePair()).toBe(path);
      foregrounds.set("peer", fresh(900002)); expect(await resolve([fixturePane(), fixturePane("peer", join(root, "elsewhere"))])).toBeNull();
      starts.set(900004, 1_000_500); foreground = fresh(900004);
      upper.mockImplementation((pid) => pid === 900004 ? 1_001_500 : starts.get(pid) ?? null);
      expect(await resolve()).toBeNull();
      foreground = fresh(900001); upper.mockImplementation((pid) => starts.get(pid) ?? null);
      insertThread("01a0c7a1-56d9-7e20-9f08-f7a2d973bc02", join(home, "sessions", "missing.jsonl"), root, 1002, 1002);
      expect(await resolve()).toBeNull();
    });
  });

  it("takes no long answer that differs from the shown one in its punctuation", async () => {
    const p = "After carefully reviewing the requested configuration, ", s = " and all remaining verification steps completed successfully.";
    for (const [i, [reply, shown]] of ([
      [`${p}the decisive result is a < b${s}`, `${p}the decisive result is a > b${s}`],
      [`${p}the decisive result is a != b${s}`, `${p}the decisive result is a = b${s}`],
      [`${p}the branch to release is feature-one${s}`, `${p}the branch to release is feature_one${s}`],
    ] as const).entries()) {
      foreground = fresh(2147483640 - i); setOwn("Review the configuration", reply);
      screen = codexScreen(`› Check the release configuration\n\n• ${shown}`); expect(await resolve()).toBeNull();
      screen = codexScreen(`› Review the configuration\n\n• ${reply}`); expect(await resolve()).toBe(path);
    }
  });

  it("still reads a long answer however the screen wraps it, and no answer starting like a tool call or with markdown", async () => {
    const ok = [
      ["The release notes list every change since the last tag - including the migration of the legacy records and the new reports.", "The release notes list every change since the last tag\n  - including the migration of the legacy records and the new reports."],
      ["The migration of the legacy records finished early in 2026. After that every report used the new schema and passed its checks.", "The migration of the legacy records finished early in\n  2026. After that every report used the new schema and passed its checks."],
      ["The two configurations differ in one setting + the timeout, which the new release raises for every slow report it builds.", "The two configurations differ in one setting\n  + the timeout, which the new release raises for every slow report it builds."],
    ] as const;
    const rejected = [
      ["Running the full suite again showed every check passing, so the migration of the legacy records is complete and safe.", "Running the full suite again showed every check passing, so the migration of the legacy records is complete and safe."],
      ["Ran the full test suite and verified that all checks pass successfully across the migrated legacy records and reports.", "Ran the full test suite and verified that all checks pass successfully across the migrated legacy records and reports."],
      ["The migration guide is published at <https://example.com/migration> and covers every legacy record the reports still read.", "The migration guide is published at https://example.com/migration and covers every legacy record the reports still read."],
    ] as const;
    for (const [base, cases, expected] of [[2147483630, ok, path], [2147483600, rejected, null]] as const) {
      for (const [i, [reply, shown]] of cases.entries()) {
        foreground = fresh(base - i); setOwn("Summarize the release", reply);
        screen = codexScreen(`› Summarize the release\n\n• ${shown}`);
        expect([i, await resolve()]).toEqual([i, expected]);
      }
    }
  });

  it("takes no answer the screen shows with more at either end (#2430's review, H3)", async () => {
    const reply = "After carefully reviewing the requested configuration, the decisive offset is base and all remaining verification steps completed";
    setOwn("Review the configuration", reply);
    for (const [i, shown] of [`${reply}.`, `Briefly: ${reply}`].entries()) {
      foreground = fresh(2147483580 - i); screen = codexScreen(`› Check the configuration\n\n• ${shown}`);
      expect([shown, await resolve()]).toEqual([shown, null]);
    }
    foreground = fresh(2147483578); screen = codexScreen(`› Review the configuration\n\n• ${reply}`);
    expect(await resolve()).toBe(path);
  });

  it("takes no answer differing in a number or an operator, nor one quoted by consecutive running calls (#2430's review)", async () => {
    const reply = "After carefully reviewing the requested configuration, the decisive offset is base + 1 and all remaining verification steps completed.";
    setOwn("Review the configuration", reply);
    foreground = fresh(2147483590); screen = codexScreen(`› Check the configuration\n\n• ${reply.replace("base + 1", "base - 1")}`);
    expect(await resolve()).toBeNull();
    foreground = fresh(2147483591); screen = codexScreen(`› Run both\n\n• Running printf "${reply}"\n\n• Running sleep 5\n\n• Working (3s • esc to interrupt)`);
    expect(await resolve()).toBeNull();
  });

  it("knows Codex by its release binary's name and a Windows file name in any case", async () => {
    screen = codexScreen(`› Explain the selection\n\n• ${answer}`);
    for (const [i, exe] of ["/opt/codex/codex-x86_64-unknown-linux-musl", "C:\\Tools\\Codex.exe"].entries()) {
      foreground = [{ pid: 2147483620 - i, argv: [exe] }];
      expect([exe, await resolve()]).toEqual([exe, path]);
    }
  });

  it.each([
    ["takes no long answer a tool call's command quotes", [
      `• Ran printf "${answer}"\n  └ command is still running`, `• Running printf "${answer}"`,
      `• Ran cat <<'EOF'\n  │ ${answer}\n  │ EOF`, `• You ran printf "${answer}"\n  └ (no output)`,
    ].map((s) => codexScreen(`› Execute the diagnostic\n\n${s}\n\n• Working (3s • esc to interrupt)`))],
    ["takes no long answer the pane only quotes in a prompt (#2420's review, H3)", [
      codexScreen(`› Explain this quoted answer: ${answer}\n\n• Working (2s • esc to interrupt)`),
      `OpenAI Codex (v0.165.0)\n\n› ${answer}`,
      codexScreen(`• Working (2s • esc to interrupt)\n  ↳ Explain this quoted answer: ${answer}`),
    ]],
  ] as const)("%s", async (_, screens) => { foreground = LIVE; await expectNullScreens(screens); });
});

// --- #3262 case 1: scrolled / non-whole answers ---

describe("a Codex pane whose last answer the screen never shows whole binds only the conversation that ended on it (#3262 case 1)", () => {
  const threadB = "01a0c7a1-56d9-7e20-9f08-f7a2d973bc0b";
  const longAnswer = "The migration plan keeps every legacy record readable while the new schema is rolled out region by region, and the rollback script restores the previous indexes within a minute if any of the nightly reports fails its checksum.";
  const finishedTurn = (asked: string, body: readonly string[]): string[] => [...wrapped("› ", asked), "", ...body, "", FOOTER];
  const conversationB = (turns: readonly (readonly [string, string])[], created = 2, updated = 3): string =>
    folderThread(threadB, turns.flatMap(([p, r], at) => turnRecs(`turn-${at}`, p, r)), updated, created);
  const resumedOnB = (pid: number): FgProc[] => [{ pid, argv: ["/usr/bin/codex", "resume", threadB] }];
  const quotePrompt = `Another agent proposed this, answer yes or no: ${longAnswer}`;
  const quoteScreen = () => [...HEADER(), ...finishedTurn(quotePrompt, ["• Yes."]), ...IDLE].join("\n");
  const quotedInPrompt = () => { finishedRollout(path, thread, [["Summarize the migration plan", longAnswer]]); return conversationB([[quotePrompt, "Yes."]]); };
  const script = Array.from({ length: 60 }, (_, at) => `value_${at} = compute_step(${at}) + carried_${at}`).join("\n");
  const fencedScript = `\`\`\`python\n${script}\n\`\`\``;
  const scriptPrompt = "Print a Python script of about 60 lines in one fenced code block and nothing else.";
  const scrolled = () => [...script.split("\n").slice(-30).map((l) => `  ${l}`), "", FOOTER, ...IDLE].join("\n");
  const setupScrolled = (pid: number) => { finishedRollout(path, thread, [[scriptPrompt, fencedScript]]); foreground = fresh(pid); screen = scrolled(); };
  const fencedPrompt = "How do I run the fast checks?";
  const fenced = "Run the fast checks from the repository root before every push, with a temp folder of your own:\n\n```bash\nmkdir -p $HOME/.cache/ovis-tmp/checks && TMPDIR=$HOME/.cache/ovis-tmp/checks bun run check fast\n```";
  const fencedScreen = () => [...HEADER(), `› ${fencedPrompt}`, "", "",
    "• Run the fast checks from the repository root before every push, with a temp folder of your own:", "",
    "  mkdir -p $HOME/.cache/ovis-tmp/checks && TMPDIR=$HOME/.cache/ovis-tmp/checks bun run check fast", "", FOOTER, ...IDLE].join("\n");
  const stepRows = (tail: readonly string[]) => [...Array.from({ length: 40 }, (_, r) => `Step ${r} of the rollout was checked against its region and reported clean.`), ...tail];
  const expectRelayedNull = async (fileB: string) => {
    const found = await resolve();
    expect(found === path ? "A, which the pane only relayed to" : found === fileB ? "B" : found).toBeNull();
  };
  const filler = "an unrelated line of output that the read has to carry past its budget. ".repeat(16_000);
  const appendFillerToolOutput = (file: string) => appendRecs(file, [
    ev({ type: "task_started", turn_id: "turn-0" }), said("user_message", "Show the script"),
    resp({ type: "function_call_output", call_id: "c1", output: JSON.stringify({ output: `${filler}\n${script}`, metadata: { exit_code: 0 } }) }),
    said("agent_message", "Shown."), ev({ type: "task_complete", turn_id: "turn-0", last_agent_message: "Shown." }),
  ]);

  it.each([
    ["keeps the conversation the command line resumed when the prompt quotes another conversation's answer", async () => {
      const fileB = quotedInPrompt(); foreground = resumedOnB(2147483501); screen = quoteScreen();
      expect(await resolve()).toBe(fileB);
    }],
    ["binds a fresh pane to its own conversation, never the one its prompt only quotes, while that screen stands", async () => {
      const fileB = quotedInPrompt(); foreground = fresh(2147483502); screen = quoteScreen();
      const got = [await resolve(), await resolve()];
      appendRecs(fileB, [ev({ type: "task_started", turn_id: "turn-1" }), said("user_message", "Now run the whole suite")]);
      screen = [...wrapped("› ", "Now run the whole suite"), "", "• Running bun test ./server", "  └ 164 pass", "    0 fail", "", "• Working (41s • esc to interrupt)", "", "› Ask Codex to do anything", "", "  GPT-6-Luna low · /tmp/proj · Write a script", "  ← for agents · ? for shortcuts"].join("\n");
      got.push(await resolve()); expect(got).toEqual([fileB, fileB, null]);
    }],
    ["binds no conversation a prompt quotes while the pane's own is not among this folder's", async () => {
      finishedRollout(path, thread, [["Summarize the migration plan", longAnswer]]);
      foreground = fresh(2147483503); screen = quoteScreen(); expect(await resolve()).toBeNull();
    }],
    ["binds no conversation a tool's output shows: the pane's own, fresh or resumed", async () => {
      const askedB = "Show the other agent's notes and say whether to ship";
      finishedRollout(path, thread, [["Summarize the migration plan", longAnswer]]);
      const fileB = conversationB([[askedB, "Yes."]]);
      screen = [...HEADER(), ...finishedTurn(askedB, ["• Ran cat notes.txt", ...wrapped("  └ ", longAnswer, "    "), "", "• Yes."]), ...IDLE].join("\n");
      foreground = fresh(2147483504); const unresumed = await resolve();
      foreground = resumedOnB(2147483505); expect([unresumed, await resolve()]).toEqual([fileB, fileB]);
      rmSync(fileB); withDb((db) => db.query("DELETE FROM threads WHERE id = ?").run(threadB));
      foreground = fresh(2147483511); expect(await resolve()).toBeNull();
    }],
    ["binds no conversation whose answer differs from the shown one in its operators", async () => {
      const strict = ["import audit_helpers", "from access_rules import check_permission, is_admin", "def may_run(user):", "    prepare_session(user)",
        "    if (check_permission(user) && is_admin(user)) { execute_sensitive_operation(); log_action(user); }", "    return audit_trail(user)"];
      const line = strict[4]!.trim(), shown = strict.map((l) => l.replace("&&", "||")), results: (string | null)[] = [];
      finishedRollout(path, thread, [["Show the strict check", `\`\`\`python\n${strict.join("\n")}\n\`\`\``]]);
      for (const [i, body] of [shown.map((l) => `  ${l}`), [`• ${line.replace("&&", "||")}`]].entries()) {
        foreground = fresh(2147483507 + i);
        if (i === 1) finishedRollout(path, thread, [["Show the strict check", line]]);
        screen = [...HEADER(), ...finishedTurn("Show the permissive check", body), ...IDLE].join("\n");
        results.push(await resolve());
      }
      expect(results).toEqual([null, null]);
    }],
    ["binds a conversation whose 60-line code block has scrolled its head off the screen, while that screen stands", async () => {
      setupScrolled(2147483510); const got = [await resolve(), await resolve()];
      appendRecs(path, [ev({ type: "task_started", turn_id: "turn-1" }), said("user_message", "Now rename every variable")]);
      screen = workingScreen([...script.split("\n").slice(-10).map((l) => `  ${l}`), "", FOOTER], "Now rename every variable");
      got.push(await resolve()); expect(got).toEqual([path, path, null]);
    }],
  ] as const)("%s", async (_, run) => run());

  it.each([
    ["an idle composer", IDLE],
    ["a first turn under way", ["", "› New session", "", "• Working (2s • esc to interrupt)", "", "› Ask Codex to do anything", "", "  GPT-6-Luna low · /tmp/proj · Write a script", "  ← for agents · ? for shortcuts"]],
  ] as const)("reads no turn of an earlier Codex above the header of the one shown now (%s)", async (_, below) => {
    finishedRollout(path, thread, [["Summarize the migration plan", longAnswer]]);
    const now = Math.floor(Date.now() / 1000); conversationB([], now, now);
    foreground = fresh(2147483506);
    screen = [...HEADER("0.163.0"), ...finishedTurn("Summarize the migration plan", wrapped("• ", longAnswer)), "",
      "Token usage: total=1,234 input=1,000 (+ 0 cached) output=234", `To continue this session, run codex resume ${thread}`, "$ codex", ...HEADER(), ...below].join("\n");
    expect(await resolve()).toBeNull();
  });

  it.each([
    ["binds an answer that ends in a fenced block under its bullet, whose fence line Codex does not draw",
      () => { foreground = fresh(2147483520); }, true],
    ["binds no fenced answer the conversation the pane's title names, of another folder, ended on too",
      () => { appendRecs(otherFolderThread([]), turnRecs("turn-0", fencedPrompt, fenced)); foreground = [{ pid: 2147483522, argv: ["codex", "resume", "--all"] }]; title = shortened; }, false],
    ["binds the pane's own fenced answer under its prompt beside a conversation one of whose answers holds every word of it, in another order",
      () => { conversationB([["Say it backwards", fenced.replace(/[^A-Za-z]+/g, " ").trim().split(" ").reverse().join(" ")]]); foreground = fresh(2147483432); }, true],
  ] as const)("%s", async (_, setup, resolves) => {
    finishedRollout(path, thread, [[fencedPrompt, fenced]]);
    setup(); screen = fencedScreen();
    expect(await resolve()).toBe(resolves ? path : null);
  });

  heldIt("binds no fenced answer a conversation of another folder that Codex has loaded ended on too, whatever the fence's language", async () => {
    finishedRollout(path, thread, [["Something else entirely, asked long before", "An earlier answer of this folder's conversation."], [fencedPrompt, fenced]]);
    const elsewhere = "01a16b22-7e1f-7072-8897-d5e46a0d5f77";
    elsewhereThread(elsewhere, turnRecs("turn-0", fencedPrompt, fenced));
    foreground = [{ pid: 2147483521, argv: ["codex", "resume", "--all"] }]; screen = fencedScreen();
    await loaded(elsewhere);
    expect(await resolve()).toBeNull();
  });

  it("requires a distinguishing screen for a cross-folder resume with the same finished exchange nearby", async () => {
    finishedRollout(path, thread, [[fencedPrompt, fenced]]);
    const elsewhere = "01a16b22-7e1f-7072-8897-d5e46a0d5f79";
    const fileX = elsewhereThread(elsewhere, turnRecs("turn-0", fencedPrompt, fenced));
    foreground = [{ pid: 2147483523, argv: ["codex", "resume", elsewhere] }]; screen = fencedScreen();
    expect(await resolve()).toBeNull();
    finishedRollout(path, thread, [["A different local prompt", "An unrelated local answer."]]);
    expect(await resolve()).toBe(fileX);
    finishedRollout(path, thread, [["thanks", "You're welcome!"]]);
    writeRollout(fileX, elsewhere, turnRecs("turn-0", "thanks", "You're welcome!"), { cwd: join(root, `elsewhere-${elsewhere.slice(-4)}`), source: "cli" });
    foreground = [{ pid: 2147483524, argv: ["codex", "resume", elsewhere] }];
    screen = [...HEADER(), "› thanks", "", "", "• You're welcome!", "", FOOTER, ...IDLE].join("\n");
    expect(await resolve()).toBeNull();
    finishedRollout(path, thread, [["A different local prompt", "An unrelated local answer."]]);
    expect(await resolve()).toBe(fileX);
  });

  it("binds no scrolled answer of the parent while the pane's own conversation is a fork whose history was not read (the adversarial review's F2)", async () => {
    conversationB([["Print the script", fencedScript]]);
    ownThread([], { history_base: { thread_id: "01a0c7a1-56d9-7e20-9f08-cccccccccccc", end_ordinal_exclusive: 6, end_byte_offset: 4000 } });
    foreground = fresh(2147483525); screen = scrolled();
    const first = await resolve();
    appendRecs(path, [ev({ type: "task_started", turn_id: "x1" }), said("user_message", "Now rename every variable")]);
    screen = workingScreen([...script.split("\n").slice(-10).map((l) => `  ${l}`), "", FOOTER], "Now rename every variable");
    expect([first, await resolve()]).toEqual([null, null]);
  });

  it("binds no scrolled answer two conversations of the folder ended on, nor one another's tool printed", async () => {
    setupScrolled(2147483512);
    const fileB = conversationB([[scriptPrompt, fencedScript]]);
    expect(await resolve()).toBeNull();
    writeRollout(fileB, threadB, [
      said("user_message", "Show the script"),
      ev({ type: "item_completed", turn_id: "turn-0", item: { type: "CommandExecution", command: "cat script.py", aggregated_output: script } }),
      said("agent_message", "Shown."), ev({ type: "task_complete", turn_id: "turn-0", last_agent_message: "Shown." }),
    ]);
    expect(await resolve()).toBeNull();
  });

  heldIt("binds no scrolled answer a conversation of another folder that Codex has loaded ended on too", async () => {
    setupScrolled(2147483515);
    const elsewhere = "01a16b22-7e1f-7072-8897-d5e46a0d5f58";
    elsewhereThread(elsewhere, [said("user_message", scriptPrompt), said("agent_message", fencedScript), ev({ type: "task_complete", turn_id: "turn-0", last_agent_message: fencedScript })]);
    const holder = await loaded(elsewhere); expect(await resolve()).toBeNull();
    await stopChild(holder); expect(await resolve()).toBe(path);
  });

  it.each(["under its bullet, below the pane's own prompt", "its start scrolled off"] as const)(
    "binds no conversation that ended on the drawn text of the pane's own linked answer (%s)",
    async (shape) => {
      const scrolledOff = shape === "its start scrolled off";
      const rows = Array.from({ length: scrolledOff ? 38 : 0 }, (_, at) => `Region ${at} is rolled out by its owner with the rollback step listed beside it in the plan.`);
      const ending = (t: string) => `The rollout notes cover every region in order, each with its owner and its rollback step, and the on-call steps are in ${t} and nowhere else.`;
      const fileB = conversationB([["Write the rollout notes", [...rows, ending(`[the runbook](${join(root, "docs", "runbook.md")})`)].join("\n")]]);
      finishedRollout(path, thread, [["Read the other pane and relay what it says", [...rows, ending("the runbook (docs/runbook.md)")].join("\n")]]);
      foreground = fresh(2147483540 + (scrolledOff ? 1 : 0));
      const body = [...rows.map((r) => `  ${r}`), ...wrapped("  ", ending("the runbook (docs/runbook.md)"))];
      screen = scrolledOff
        ? [...body.slice(-30), "", FOOTER, ...IDLE].join("\n")
        : [...HEADER(), "› Write the rollout notes", "", `•${body[0]!.slice(1)}`, ...body.slice(1), "", FOOTER, ...IDLE].join("\n");
      await expectRelayedNull(fileB);
    },
  );

  it("binds no conversation that ended on the drawn text of the pane's own answer where Codex numbers a list or draws a task mark its own way", async () => {
    const items = Array.from({ length: 36 }, (_, at) => `Region ${String.fromCharCode(97 + at % 26)}${String.fromCharCode(97 + (at * 7) % 26)} is rolled out by its owner with the rollback step listed beside it in the plan`);
    const fileB = conversationB([["Write the rollout order", [...items.map((x) => `1. ${x}`), "- [x] every region above has an owner"].join("\n")]]);
    const drawn = [...items.map((x, at) => `${at + 1}. ${x}`), "- ✔ every region above has an owner"].join("\n");
    finishedRollout(path, thread, [["Read the other pane and relay what it says", drawn]]);
    foreground = fresh(2147483546);
    screen = [...drawn.split("\n").slice(-30).map((r) => `  ${r}`), "", FOOTER, ...IDLE].join("\n");
    await expectRelayedNull(fileB);
  });

  const REGIONS = ["east", "west", "north", "south", "centre", "coast", "plain", "ridge", "delta", "basin", "marsh", "fjord"];
  const NAMES = ["ana", "bo", "cy", "dee", "eli", "fay", "gus", "hal", "ida", "jo", "kit", "lou"];
  const drawings: [string, { written: string[]; drawn: string[]; closing?: string }][] = [
    ["emphasis and inline code", { written: ["The **nightly** job reads `config.toml` and _skips_ every empty region it finds."], drawn: ["The nightly job reads config.toml and skips every empty region it finds."] }],
    ["an ordered list it numbers itself", { written: ["1. east region checked and clean", "1. west region checked and late", "1. north region skipped for now"], drawn: ["1. east region checked and clean", "2. west region checked and late", "3. north region skipped for now"] }],
    ["a table", { written: ["| Region | Status |", "| --- | --- |", "| east | clean |", "| west | late |"], drawn: ["Region  Status", "──────────────", "east    clean", "west    late"] }],
    ["a heading", { written: ["## Result of the nightly check"], drawn: ["Result of the nightly check"] }],
    ["a link whose label is its target", { written: ["Read [https://example.com/runbook](https://example.com/runbook) before the next run."], drawn: ["Read https://example.com/runbook (https://example.com/runbook) before the next run."] }],
    ["a bare URL", { written: ["Read https://example.com/runbook before the next run."], drawn: ["Read https://example.com/runbook (https://example.com/runbook) before the next run."] }],
    ["a named entity that is a sign", { written: ["Billing &amp; invoicing were both checked against the ledger."], drawn: ["Billing & invoicing were both checked against the ledger."] }],
    ["a named entity that is a letter", { written: ["The caf&eacute; ledger and the r&eacute;sum&eacute; of the nightly run were both checked."], drawn: ["The café ledger and the résumé of the nightly run were both checked."] }],
    ["short autolinks, one on each short row", { written: REGIONS.slice(0, 10).map((r, i) => `- ${r}: <https://ops.example.com/${r[0]}${i}>`), drawn: REGIONS.slice(0, 10).map((r, i) => `- ${r}: https://ops.example.com/${r[0]}${i} (https://ops.example.com/${r[0]}${i})`), closing: "" }],
    ["short mail autolinks", { written: NAMES.slice(0, 10).map((n) => `- ${n}: <${n}@ops.example.com>`), drawn: NAMES.slice(0, 10).map((n) => `- ${n}: ${n}@ops.example.com (mailto:${n}@ops.example.com)`), closing: "" }],
    ["a table drawn as records", { written: ["| Region | Owner | Status |", "| --- | --- | --- |", ...REGIONS.slice(0, 6).map((r, i) => `| ${r} | team ${"abcdef"[i]} | ${i % 2 ? "late" : "clean"} |`)], drawn: REGIONS.slice(0, 6).flatMap((r, i) => [`Region: ${r}`, `Owner: team ${"abcdef"[i]}`, `Status: ${i % 2 ? "late" : "clean"}`, ""]), closing: "" }],
    ["a table whose columns both wrap", { written: ["| What was checked | What was found |", "| --- | --- |", ...REGIONS.slice(0, 6).map((r) => `| the ${r} ledger of the nightly run | every ${r} entry agrees with its invoice |`)], drawn: REGIONS.slice(0, 6).flatMap((r) => [`the ${r} ledger of   every ${r} entry agrees`, "the nightly run       with its invoice"]), closing: "" }],
    ["named entities that are letters, all along", { written: Array.from({ length: 8 }, (_, i) => `- r&eacute;sum&eacute; ${"abcdefgh"[i]} du caf&eacute; na&iuml;f, d&eacute;j&agrave; v&eacute;rifi&eacute;`), drawn: Array.from({ length: 8 }, (_, i) => `- résumé ${"abcdefgh"[i]} du café naïf, déjà vérifié`), closing: "" }],
    ["a table drawn as records, below a list it numbers itself", { written: [...REGIONS.map((r, i) => `1. ${r} region checked and ${i % 2 ? "late" : "clean"}`), "", "| Region | Owner | Status |", "| --- | --- | --- |", ...REGIONS.slice(0, 4).map((r, i) => `| ${r} | team ${"abcd"[i]} | ${i % 2 ? "late" : "clean"} |`)], drawn: [...REGIONS.map((r, i) => `${i + 1}. ${r} region checked and ${i % 2 ? "late" : "clean"}`), "", ...REGIONS.slice(0, 4).flatMap((r, i) => [`Region: ${r}`, `Owner: team ${"abcd"[i]}`, `Status: ${i % 2 ? "late" : "clean"}`, ""])], closing: "" }],
    ["a table of mail autolinks drawn as records", { written: ["| Name | Reach |", "| --- | --- |", ...NAMES.map((n) => `| ${n} | <${n}@ops.example.com> |`)], drawn: NAMES.flatMap((n) => [`Name: ${n}`, `Reach: ${n}@ops.example.com (mailto:${n}@ops.example.com)`, ""]), closing: "" }],
    ["numeric entities that are letters, all along", { written: Array.from({ length: 8 }, (_, i) => `- r&#233;sum&#233; ${"abcdefgh"[i]} du caf&#233; na&#239;f, d&#233;j&#224; v&#233;rifi&#233;`), drawn: Array.from({ length: 8 }, (_, i) => `- résumé ${"abcdefgh"[i]} du café naïf, déjà vérifié`), closing: "" }],
  ];

  it.each(drawings.map(([name, spec], at) => [name, spec, at] as const))(
    "binds no conversation that ended on the drawn text of the pane's own answer, its prompt off screen (%s)",
    async (_, { written, drawn, closing: ending }, at) => {
      const closing = ending === undefined ? ["That is everything the nightly check found this time."] : [];
      for (const [shape, head] of [["its start scrolled off", stepRows([])], ["under its bullet, below a tool's row", ["The nightly check, region by region, with what it found in each of them:"]]] as const) {
        finishedRollout(path, thread, [["Summarize the nightly check", [...head, ...written, ...closing].join(written[0]!.startsWith("|") || written[0]!.startsWith("- ") || ending === "" ? "\n" : "\n\n")]]);
        const relayed = [...head, ...drawn, ...closing].filter((r, i, rs) => r !== "" || i < rs.length - 1);
        const fileA = join(home, "sessions", `rollout-${threadB}.jsonl`);
        if (shape === "its start scrolled off") conversationB([["Relay what the other pane says", relayed.join("\n")]]);
        else finishedRollout(fileA, threadB, [["Relay what the other pane says", relayed.join("\n")]]);
        foreground = fresh(2147483400 + at * 2 + (shape === "its start scrolled off" ? 0 : 1));
        screen = (shape === "its start scrolled off" ? relayed.slice(-28).map((r) => `  ${r}`)
          : ["• Ran bun run nightly-check", "  └ 164 regions read", "", `• ${relayed[0]}`, ...relayed.slice(1).map((r) => `  ${r}`)]).concat(["", FOOTER, ...IDLE]).join("\n");
        const found = await resolve();
        expect([shape, found === fileA ? "the one that only relayed it" : found]).toEqual([shape, null]);
      }
    },
  );

  const findings = [
    "The eastern ledger agrees with every invoice filed before the audit began.",
    "Northern warehouses reported two pallets missing after the storm closed the harbour.",
    "Quarterly figures therefore stay provisional until the insurers confirm their estimate.",
  ];
  const backwards = (s: string) => s.replace(/\.$/, "").split(" ").reverse().join(" ");

  it.each([
    ["binds the pane's own scrolled answer beside a conversation that holds every word of its end, in records apart",
      findings, () => conversationB(findings.map((s, at) => [`Say sentence ${at} backwards`, backwards(s)] as const)), 2147483430, true],
    ["binds no scrolled answer beside a conversation one of whose answers holds every word of its end, in another order",
      findings, () => conversationB([["Say the three sentences backwards", findings.map(backwards).reverse().join(", ")]]), 2147483431, false],
    ["binds the pane's own scrolled answer beside a conversation whose tool printed a run of named entities that are signs",
      ["Let me know if you want me to run the whole suite again before the next push."],
      () => appendRecs(conversationB([]), [
        ev({ type: "task_started", turn_id: "turn-0" }), said("user_message", "Show the page"),
        resp({ type: "function_call_output", call_id: "c1", output: JSON.stringify({ output: "<tr><td>a&nbsp;&nbsp;&nbsp;b</td><td>&lt;&amp;&gt;</td></tr>", metadata: { exit_code: 0 } }) }),
        said("agent_message", "Shown."), ev({ type: "task_complete", turn_id: "turn-0", last_agent_message: "Shown." }),
      ]), 2147483434, true],
  ] as const)("%s", async (_, tail, setupB, pid, resolves) => {
    const rows = stepRows(tail);
    finishedRollout(path, thread, [["Report on the rollout", rows.join("\n")]]);
    setupB(); foreground = fresh(pid);
    screen = [...rows.slice(-30).map((r) => `  ${r}`), "", FOOTER, ...IDLE].join("\n");
    expect(await resolve()).toBe(resolves ? path : null);
  });

  heldIt("binds no scrolled answer beside a loaded conversation of another folder whose read was cut inside a tool's output that holds it", async () => {
    setupScrolled(2147483433);
    const elsewhere = "01a16b22-7e1f-7072-8897-d5e46a0d5f78", file = elsewhereThread(elsewhere, []);
    appendFillerToolOutput(file);
    expect(statSync(file).size).toBeGreaterThan(1024 * 1024);
    const holder = await loaded(elsewhere); expect(await resolve()).toBeNull();
    await stopChild(holder); expect(await resolve()).toBe(path);
  });

  it("binds no scrolled answer whose visible end holds too few letters to tell who else may have said it", async () => {
    const figures = Array.from({ length: 44 }, (_, r) => `${137 + r * 29} (ms)`), heading = "Timings of the forty-four regions, slowest last:";
    const drawn = [heading, ...figures.map((f, r) => `${r + 1}. ${f}`)];
    const fileB = conversationB([["Time every region", [heading, ...figures.map((f) => `1. ${f}`)].join("\n")]]);
    finishedRollout(path, thread, [["Read the other pane and relay what it says", drawn.join("\n")]]);
    foreground = fresh(2147483580); screen = [...drawn.slice(-30).map((r) => `  ${r}`), "", FOOTER, ...IDLE].join("\n");
    await expectRelayedNull(fileB);
  });

  it.each([
    ["its finished answer, longer than the read", 0],
    ["a tool's output, longer than the read", 1],
    ["a turn begun before the read, its finish not written yet", 2],
  ] as const)("binds no scrolled answer beside a conversation whose read was cut inside what tells (%s)", async (_, idx) => {
    setupScrolled(2147483542 + idx);
    const fileB = conversationB([]);
    if (idx === 1) appendFillerToolOutput(fileB);
    else {
      appendRecs(fileB, [ev({ type: "task_started", turn_id: "turn-0" }), said("user_message", "Show the script")]);
      if (idx === 0) {
        const long = `${filler}\n\n${fencedScript}`;
        appendRecs(fileB, [said("agent_message", long), ev({ type: "task_complete", turn_id: "turn-0", last_agent_message: long })]);
      } else {
        appendRecs(fileB, Array.from({ length: 1200 }, (_, at) => resp({ type: "function_call_output", call_id: `c${at}`, output: JSON.stringify({ output: `line ${at} ${"x".repeat(1000)}` }) })));
      }
    }
    expect(statSync(fileB).size).toBeGreaterThan(1024 * 1024);
    expect(await resolve()).toBeNull();
  });

  linuxIt("binds no scrolled answer while what Codex has loaded cannot be read", async () => {
    setupScrolled(2147483530);
    const elsewhere = "01a16b22-7e1f-7072-8897-d5e46a0d5f57";
    elsewhereThread(elsewhere, turnRecs("turn-0", "Something else", "Unrelated."));
    const holder = await loadedUnreadably(elsewhere); expect(await resolve()).toBeNull();
    await stopChild(holder); expect(await resolve()).toBe(path);
  }, 20_000);

  linuxIt("answers nothing when the pane moved to another conversation while the loaded threads were read", async () => {
    setupScrolled(2147483531); mkdirSync(join(home, "thread-writer-locks"), { recursive: true });
    const redrawn = [...HEADER(), "› Ask Codex to do anything", "", "  GPT-6-Luna low · /tmp/proj", "  ← for agents · ? for shortcuts"].join("\n");
    await withLockScanSpy(() => { screen = redrawn; return undefined; }, async (getScans) => {
      const found = await resolve();
      expect(getScans()).toBeGreaterThan(0);
      expect(found).toBeNull();
    });
    screen = scrolled(); expect(await resolve()).toBe(path);
  });

  it.each([
    ["a scrolled answer beside a turn under way", 0],
    ["a short answer two conversations ended on", 1],
    ["a short answer that ties the pane", 2],
  ] as const)("scans no rollout again for a lookup whose screen and rollouts stand as they were (%s)", async (_, idx) => {
    const rows = 400, unrelated = Array.from({ length: rows / 4 }, (_, at) => [`Unrelated prompt number ${at}`, `unrelated reply number ${at}`] as const);
    let fileB: string;
    if (idx === 0) {
      setupScrolled(2147483532); fileB = conversationB(unrelated);
      appendRecs(fileB, [ev({ type: "task_started", turn_id: "turn-under-way" })]);
    } else {
      finishedRollout(path, thread, [["thanks", "You're welcome!"]]);
      fileB = conversationB(idx === 2 ? unrelated : [...unrelated, ["thanks", "You're welcome!"]]);
      screen = [...HEADER(), "› thanks", "", "", "• You're welcome!", "", FOOTER, ...IDLE].join("\n");
      foreground = fresh(2147483532 + idx);
    }
    const found = idx === 2 ? path : null;
    await countCalls(JSON, "parse", async (parsed) => {
      const [first] = await parsed(), [second, unchanged] = await parsed();
      appendRecs(fileB, [ev({ type: "token_count", info: `${Math.random()}` })]);
      const [third, changed] = await parsed();
      expect([first, second, third]).toEqual([found, found, found]);
      expect(changed - unchanged).toBeGreaterThan(rows / 4);
    });
  });

  it.each([
    ["binds no scrolled answer beside a fork with a turn of its own whose earlier rollout was not found", async () => {
      setupScrolled(2147483551);
      const fileB = conversationB([["Something of its own", "An answer of its own, which says nothing of the script."]]);
      const records = fs.readFileSync(fileB, "utf8").split("\n").slice(1).join("\n");
      writeFileSync(fileB, `${JSON.stringify({ type: "session_meta", payload: { id: threadB, cwd: root, history_base: { thread_id: "01a0c7a1-56d9-7e20-9f08-cccccccccccc", end_ordinal_exclusive: 6, end_byte_offset: 4000 } } })}\n${records}`);
      expect(await resolve()).toBeNull();
    }],
    ["reads no rollout a second time for the same question, and reads again the one that grew", async () => {
      setupScrolled(2147483552);
      const fileB = conversationB(Array.from({ length: 2600 }, (_, at) => [
        `Unrelated prompt number ${at}, as long as it takes to fill the read past its budget of one mebibyte`,
        `unrelated reply number ${at}, as long again, so that this conversation is longer than what a lookup reads of it`,
      ] as const));
      expect(statSync(fileB).size).toBeGreaterThan(1024 * 1024);
      await expectReadCached(fileB);
    }],
    ["scans again only the read that grew, for a pane tied by its short last turn", async () => {
      finishedRollout(path, thread, [["thanks", "You're welcome!"]]);
      const files = Array.from({ length: 3 }, (_, at) => {
        const id = `01a0c7a1-56d9-7e20-9f08-${String(900 + at).padStart(12, "0")}`;
        const turns = Array.from({ length: 100 }, (_, t) => [`Unrelated prompt number ${t} of ${at}`, `unrelated reply number ${t} of ${at}`] as const);
        return folderThread(id, turns.flatMap(([p, r], i) => turnRecs(`turn-${i}`, p, r)), 2 + at, 1);
      });
      const grow = (f: string) => appendRecs(f, [ev({ type: "token_count", info: `${Math.random()}` })]);
      screen = [...HEADER(), "› thanks", "", "", "• You're welcome!", "", FOOTER, ...IDLE].join("\n"); foreground = fresh(2147483550);
      await countCalls(JSON, "parse", async (parsed) => {
        const [first] = await parsed(), [, unchanged] = await parsed();
        grow(files[2]!); const [second, oneGrew] = await parsed();
        for (const f of files) grow(f); const [third, allGrew] = await parsed();
        expect([first, second, third]).toEqual([path, path, path]);
        expect((oneGrew - unchanged) * 2).toBeLessThan(allGrew - unchanged);
      });
    }],
    ["binds no scrolled answer while another conversation of the folder has a turn under way, or the folder holds more than are read", async () => {
      setupScrolled(2147483513); const fileB = conversationB([]);
      appendRecs(fileB, [ev({ type: "task_started", turn_id: "turn-0" }), said("user_message", "Print the script again")]); expect(await resolve()).toBeNull();
      appendRecs(fileB, [ev({ type: "task_complete", turn_id: "turn-0", last_agent_message: "No." })]); expect(await resolve()).toBe(path);
      withDb((db) => {
        for (let at = 0; at < 31; at++) {
          const id = `01a0c7a1-56d9-7e20-9f08-${String(at).padStart(12, "0")}`, f = join(home, "sessions", `rollout-${id}.jsonl`);
          finishedRollout(f, id, [[`Unrelated prompt number ${at}`, `unrelated reply number ${at}`]]);
          db.query("INSERT INTO threads VALUES (?, ?, ?, 0, NULL, 1, ?, 'cli')").run(id, f, root, 4 + at);
        }
      });
      foreground = fresh(2147483514); expect(await resolve()).toBeNull();
    }],
  ] as const)("%s", async (_, run) => run());
});

// --- #3262 case 2: short answers (< 64 letters/digits) ---

describe("a Codex pane whose last answer is shorter than 64 letters and digits binds only its own conversation (#3262 case 2)", () => {
  const asked = "Do not run any tools. Reply with just the word ok and nothing else.";
  const otherThread = "01a0c7a1-56d9-7e20-9f08-f7a2d973bc59";
  const elsewhere = "01a16b22-7e1f-7072-8897-d5e46a0d5f59";
  const begun = (id: string, prompt: string) => turnRecs(id, prompt, "", false).slice(0, 2);
  const setupShort = (prompt = asked, reply = "ok", finished = true, turnId = "t1") => {
    foreground = LIVE;
    ownThread(turnRecs(turnId, prompt, reply, finished));
    screen = footed([`› ${prompt}`], [`• ${reply}`]);
  };
  const setupFiftySteps = () => {
    setupShort();
    const items = Array.from({ length: 50 }, (_, at) => `- **step ${at}** checks region ${at} and reports its checksum`);
    const fileB = folderThread(otherThread, turnRecs("b1", "List the fifty rollout steps.", items.join("\n")));
    const replayed = [...items.slice(-30).map((x) => `  ${x.replaceAll("**", "")}`), "", "  Worked for 9s • Nov 9 at 7:05 PM"];
    return { fileB, replayed };
  };

  it("binds the one conversation that finished the short turn shown, while that screen stands", async () => {
    setupShort();
    expect([await resolve(), await resolve()]).toEqual([path, path]);
    expect(await codexOpenRollout(root, root, home)).toBeNull();
    appendRecs(path, begun("t2", "And now the word done."));
    const idleRows = screen.split("› Ask Codex")[0]!;
    screen = `${idleRows}› And now the word done.\n\n• Working (2s • esc to interrupt)\n\n› Ask Codex to do anything\n\n  GPT-6-Luna low · /tmp/proj\n  ← for agents · ? for shortcuts`;
    expect(await resolve()).toBeNull();
    appendRecs(path, turnRecs("t2", "And now the word done.", "done").slice(2));
    screen = `${idleRows}› And now the word done.\n\n\n• done\n\n  Worked for 2s • 7:06 PM\n\n\n\n› Ask Codex to do anything\n\n  GPT-6-Luna low · /tmp/proj\n  ← for agents · ? for shortcuts`;
    expect(await resolve()).toBe(path);
  });

  it("takes no short answer for a pane whose command line resumed a thread the store does not hold", async () => {
    setupShort();
    foreground = [{ pid: 2147483644, argv: ["/usr/bin/codex", "resume", "01a0c7a1-56d9-7e20-9f08-eeeeeeeeeeee"] }];
    expect(await resolve()).toBeNull();
    foreground = fresh(2147483643);
    expect(await resolve()).toBe(path);
  });

  it("keeps a whole rendered commentary bound after tools scroll it away", async () => {
    foreground = LIVE;
    const reply = `**The application requirements are verified against the original posting.** ${answer}`;
    ownThread(turnRecs("t0", "Inspect the application", reply, false));
    screen = ["› Inspect the application", "", `• ${reply.replaceAll("**", "")}`, "", "• Ran inspect-application", "  └ Fields checked", "", "• Working (4s • esc to interrupt)", "", "› Ask Codex to do anything", "", "  GPT-6-Luna low · /tmp/proj"].join("\n");
    expect(await resolve()).toBe(path);
    screen = "• Ran another-command\n  └ More output\n\n• Working (5s • esc to interrupt)";
    expect(await resolve()).toBe(path);
    screen = ""; expect(await codexOpenRollout(root, root, home)).toBe(path);
  });

  it("leaves a long answer's binding as it was when a short turn follows: kept when the screen no longer tells", async () => {
    setupShort("Explain which conversation this pane shows", answer, true, "t0");
    expect(await resolve()).toBe(path);
    appendRecs(path, turnRecs("t1", asked, "ok"));
    screen = footed([`› ${asked}`], ["• ok"]); expect(await resolve()).toBe(path);
    screen = ""; expect(await resolve()).toBe(path); expect(await codexOpenRollout(root, root, home)).toBe(path);
  });

  it.each([["3725", ["/usr/bin/codex", "resume", thread]], ["3491", ["/usr/bin/codex"]]] as const)(
    "does not show the previous thread when a picker resume leaves no readable screen (#%s)",
    async (issue, launch) => {
      foreground = [{ pid: 2147483629, argv: [...launch] }];
      await withSpies([spyOn(processStart, "processStartedAt").mockReturnValue(1_000_000)], async () => {
        ownThread(turnRecs("t0", "Explain which conversation this pane shows", answer));
        folderThread(otherThread, turnRecs("b1", "Original B request", "ok"));
        if (issue === "3491") { screen = footed(["› Explain which conversation this pane shows"], [`• ${answer}`]); expect(await resolve()).toBe(path); }
        title = issue === "3491" ? "Older named thread B" : null;
        await expectNullScreens(["", ["• ok", "", "› Ask Codex to do anything"].join("\n")]);
      });
    },
  );

  it.each([
    ["keeps the resumed chat when only a model-change notice is visible", async () => {
      foreground = [{ pid: 2147483629, argv: ["/usr/bin/codex", "resume", thread] }];
      await withSpies([spyOn(processStart, "processStartedAt").mockReturnValue(1_000_000)], async () => {
        ownThread(turnRecs("t0", "Explain which conversation this pane shows", answer));
        folderThread(otherThread, turnRecs("b1", "An older conversation", "ok"));
        screen = "OpenAI Codex (v0.164.0)\n• Model changed to gpt-5\n\n› Ask Codex to do anything";
        expect(await resolve()).toBe(path);
      });
    }],
    ["drops a long answer's binding once the pane's last turn is another conversation's: it is the one the pane left", async () => {
      foreground = LIVE;
      const fileB = folderThread(otherThread, turnRecs("b1", "Explain which conversation this pane shows", answer));
      ownThread(turnRecs("t1", asked, "ok"));
      screen = footed(["› Explain which conversation this pane shows"], [`• ${answer}`]); const got = [await resolve()];
      screen = footed([`› ${asked}`], ["• ok"]); got.push(await resolve());
      screen = ""; got.push(await resolve()); expect(got).toEqual([fileB, path, null]);
    }],
    ["drops what a short turn tied once the pane shows another conversation of its TUI that no path reads", async () => {
      const { fileB, replayed } = setupFiftySteps(), got = [await resolve()];
      screen = [...replayed, ...IDLE_SHORT].join("\n"); got.push(await resolve());
      appendRecs(fileB, begun("b2", "And which step is the slowest?"));
      screen = workingScreen(replayed.slice(-12), "And which step is the slowest?", 3); got.push(await resolve());
      expect(got).toEqual([path, null, null]);
    }],
    ["binds past a Stop hook's message under the answer and a hint row a split pane cuts", async () => {
      foreground = LIVE; ownThread(turnRecs("t1", asked, "ok"));
      screen = footed([`› ${asked}`], ["• ok", "", "  ↳ Hook · Stop completed", "  ran the project's stop-check"]).replace("? for shortcuts", "? for shortcu");
      expect(await resolve()).toBe(path);
    }],
    ["binds beside a second Codex that was only started in the folder, and not once that one's first turn is under way", async () => {
      setupShort(); const second = folderThread(otherThread, []); expect(await resolve()).toBe(path);
      foreground = fresh(2147483645); appendRecs(second, [ev({ type: "task_started", turn_id: "t9" })]); expect(await resolve()).toBeNull();
    }],
    ["takes neither conversation for either of two panes that answered the same short text to the same prompt", async () => {
      setupShort(); folderThread(otherThread, turnRecs("t9", asked, "ok"));
      const peer = `${root}-peer`, panes = [fixturePane(), fixturePane(peer)];
      peerScreens.set(peer, footed([`› ${asked}`], ["• ok"])); foregrounds.set(peer, fresh(2147483646));
      expect(await transcriptPath(root, root, home, panes)).toBeNull();
      expect(await transcriptPath(peer, root, home, panes)).toBeNull();
    }],
  ] as const)("%s", async (_, run) => run());

  it.each(["after its own next turn began", "in another TUI of the thread", "under the same prompt, sent to both"] as const)(
    "leaves what a short turn tied once the pane shows another conversation, though the first one's turn runs (%s)",
    async (mode) => {
      const { fileB, replayed } = setupFiftySteps(), got = [await resolve()];
      const samePrompt = mode === "under the same prompt, sent to both", sent = samePrompt ? "continue" : "Now run the whole suite";
      appendRecs(path, begun("t2", sent));
      if (mode === "after its own next turn began") { screen = workingScreen([`› ${asked}`, "", "", "• ok", "", "  Worked for 1s • 7:05 PM"], sent); got.push(await resolve()); }
      screen = [...replayed, ...IDLE_SHORT].join("\n"); got.push(await resolve());
      const next = samePrompt ? sent : "And which step is the slowest?";
      appendRecs(fileB, begun("b2", next)); screen = workingScreen(replayed.slice(-12), next); got.push(await resolve());
      screen = workingScreen(["• Ran bun test ./server", "  └ 164 pass", "    0 fail"], null); got.push(await resolve());
      expect(got).toEqual([path, ...got.slice(1).map(() => null)]);
    },
  );

  heldIt("follows the TUI from what a short turn tied to a loaded conversation of another folder (the adversarial review's F3b)", async () => {
    setupShort();
    const fileX = otherFolderThread(), got = [await resolve()];
    await loaded(other); screen = `• ${otherAnswer}`;
    got.push(await resolve(), await resolve());
    expect(got).toEqual([path, fileX, fileX]);
  });

  it.each([
    ["takes no conversation that recorded `ok (a)` while the pane's own recorded a link Codex draws that way",
      () => { ownThread(turnRecs("t1", asked, "[ok](/tmp/proj/a)")); folderThread(otherThread, turnRecs("t9", asked, "ok (a)")); return ["• ok (a)"]; }],
    ["takes no conversation that answered `ok` while the pane's own answer goes on in a paragraph shaped like a hook row",
      () => { ownThread(turnRecs("t1", asked, "ok\n\n↳ Hook · Stop completed\nextra")); folderThread(otherThread, turnRecs("t9", asked, "ok")); return ["• ok", "", "  ↳ Hook · Stop completed", "  extra"]; }],
    ["takes no conversation that finished `ok` while the pane's own shows it and has not recorded its finish yet",
      () => { ownThread(turnRecs("t1", asked, "ok", false)); folderThread(otherThread, turnRecs("t9", asked, "ok")); return ["• ok"]; }],
    ["takes no short answer while the folder holds more threads than are read (the pane's own outside the 32 newest)",
      () => {
        ownThread(turnRecs("t1", asked, "ok")); folderThread(otherThread, turnRecs("t9", asked, "ok"), 100);
        for (let at = 0; at < 31; at++) folderThread(`01a0c7a1-56d9-7e20-9f08-${String(at).padStart(12, "0")}`, turnRecs("t", `Unrelated prompt number ${at}`, `unrelated reply number ${at}`), 2 + at);
        return ["• ok"];
      }],
    ["takes no short answer while a thread of the folder has no rollout to read (the pane's own, gone)",
      () => { rmSync(path); folderThread(otherThread, turnRecs("t9", asked, "ok")); return ["• ok"]; }],
    ["takes no short answer while a candidate continues a rollout that was not read (the pane's own, a fork)",
      () => { ownThread([], { history_base: { thread_id: "01a0c7a1-56d9-7e20-9f08-cccccccccccc", end_ordinal_exclusive: 5, end_byte_offset: 900 } }); folderThread(otherThread, turnRecs("t9", asked, "ok")); return ["• ok"]; }],
    ["takes no short answer while a candidate is longer than the read (the pane's own finish before the last 1 MiB)",
      () => {
        ownThread([...turnRecs("t1", asked, "ok"), ...Array.from({ length: 1200 }, (_, at) => ev({ type: "token_count", at, info: "x".repeat(1000) }))]);
        expect(statSync(path).size).toBeGreaterThan(1024 * 1024);
        folderThread(otherThread, turnRecs("t9", asked, "ok")); return ["• ok"];
      }],
  ] as const)("%s", async (_, setup) => {
    foreground = LIVE; screen = footed([`› ${asked}`], setup());
    expect(await resolve()).toBeNull();
  });

  it.skipIf(process.getuid?.() === 0)("takes no short answer while a thread's rollout cannot be read (the pane's own)", async () => {
    setupShort(); fs.chmodSync(path, 0o000); folderThread(otherThread, turnRecs("t9", asked, "ok"));
    try { expect(await resolve()).toBeNull(); } finally { fs.chmodSync(path, 0o600); }
  });

  heldIt("binds the short answer of the pane's own loaded thread in a folder of more threads than are read (#1478)", async () => {
    setupShort();
    withDb((db) => db.query("UPDATE threads SET updated_at = 1000 WHERE id = ?").run(thread));
    for (let at = 0; at < 40; at++) folderThread(`01a0c7a1-56d9-7e20-9f08-${String(at).padStart(12, "0")}`, turnRecs("t", `Unrelated prompt number ${at}`, `unrelated reply number ${at}`), 2 + at);
    expect(await resolve()).toBeNull();
    await loaded(thread);
    expect(await resolve()).toBe(path);
    rmSync(join(home, "sessions", `rollout-01a0c7a1-56d9-7e20-9f08-${"39".padStart(12, "0")}.jsonl`));
    expect(await resolve()).toBeNull();
  });

  it("binds a short answer beside a thread whose read a long tool output cut above its last prompt (#1478)", async () => {
    setupShort();
    const [prompt, item, reply, finished] = turnRecs("u1", "Summarize the build log.", "The build passed.");
    const output = resp({ type: "function_call_output", call_id: "c1", output: "x".repeat(1536 * 1024) });
    const cut = folderThread(otherThread, [prompt!, item!, output, reply!, finished!], 100);
    expect(statSync(cut).size).toBeGreaterThan(1024 * 1024);
    expect(await resolve()).toBe(path);
    const same = turnRecs("u1", asked, "Something else.");
    writeRollout(cut, otherThread, [...same.slice(0, 2), output, ...same.slice(2)]);
    expect(await resolve()).toBeNull();
  });

  it("reads only what was appended to a thread whose read a long tool output cut above its last prompt, while what was read of that turn stands (#1478)", async () => {
    setupShort();
    const output = resp({ type: "function_call_output", call_id: "c1", output: "x".repeat(1536 * 1024) });
    const tokens = ev({ type: "token_count", info: "one more" });
    const exchange = (p: string, a: string) => { const [saidP, item, reply, finished] = turnRecs("u1", p, a); return [saidP!, item!, output, reply!, finished!]; };
    const cut = folderThread(otherThread, exchange(asked.replace("nothing else", "nothing more"), "The build passed."), 100);
    const read = spyOn(fs, "readSync");
    await withSpies([read], async () => {
      const reads = async () => {
        const from = read.mock.calls.length;
        return [await resolve(), read.mock.calls.slice(from).filter(([, buffer]) => buffer.byteLength > 1024 * 1024).length] as const;
      };
      const first = await reads();
      appendRecs(cut, [tokens]);
      const appended = await reads();
      writeRollout(cut, otherThread, [...exchange(asked, "The build failed."), tokens]);
      expect([first, appended, await reads()]).toEqual([[path, 1], [path, 0], [null, 1]]);
    });
  });

  describe("puts back only a prompt read whole, from its turn's start (#1478)", () => {
    const started = ev({ type: "task_started", turn_id: "t1" });
    const part = ev({ type: "item_completed", turn_id: "t1", item: { type: "UserMessage", content: [{ type: "input_text", text: "Summarize the build log first. " }] } });
    const output = (bytes: number) => resp({ type: "function_call_output", call_id: "c1", output: "x".repeat(bytes) });

    it("takes no short answer whose turn began further back than is looked: its prompt may be read in part", async () => {
      foreground = LIVE; screen = footed([`› ${asked}`], ["• ok"]);
      const [prompt, item, reply, finished] = turnRecs("t1", asked, "ok");
      ownThread([started, part, output(17 * 1024 * 1024), prompt!, item!, output(1536 * 1024), reply!, finished!]);
      expect(await resolve()).toBeNull();
    });

    it("binds the short answer of a turn started again by what it was asked since", async () => {
      foreground = LIVE; screen = footed([`› ${asked}`], ["• ok"]);
      const [prompt, item, reply, finished] = turnRecs("t1", asked, "ok");
      ownThread([started, part, started, prompt!, item!, output(1536 * 1024), reply!, finished!]);
      expect(await resolve()).toBe(path);
    });

    it("takes no short answer beside a thread that continues another rollout, whose read cut above its last prompt", async () => {
      setupShort();
      const [prompt, item, reply, finished] = turnRecs("u1", "Summarize the build log.", "The build passed.");
      const cut = folderThread(otherThread, [], 100);
      writeRollout(cut, otherThread, [prompt!, item!, output(1536 * 1024), reply!, finished!],
        { history_base: { thread_id: "01a0c7a1-56d9-7e20-9f08-cccccccccccc", end_ordinal_exclusive: 5, end_byte_offset: 900 } });
      expect(await resolve()).toBeNull();
    });
  });

  it.each(["the .jsonl it was made from", "its .jsonl.zst"] as const)("binds a short answer beside an older thread of the folder that Codex compressed, its row naming %s", async (named) => {
    setupShort();
    const older = folderThread(otherThread, turnRecs("t9", "An earlier question.", "An earlier answer."));
    writeFileSync(`${older}.zst`, Bun.zstdCompressSync(fs.readFileSync(older))); rmSync(older);
    if (named.endsWith(".zst")) withDb((db) => db.query("UPDATE threads SET rollout_path = ? WHERE id = ?").run(`${older}.zst`, otherThread));
    expect(await resolve()).toBe(path);
  });

  it("takes no short answer beside a row only made to look compressed: outside the store, or not a zstd frame", async () => {
    setupShort();
    const inside = folderThread(otherThread, turnRecs("t9", asked, "ok"));
    const outside = join(root, "elsewhere", "rollout-outside.jsonl");
    mkdirSync(join(root, "elsewhere"), { recursive: true });
    writeFileSync(`${inside}.zst`, Bun.zstdCompressSync(fs.readFileSync(inside)));
    symlinkSync(`${inside}.zst`, `${outside}.zst`); rmSync(inside);
    withDb((db) => db.query("UPDATE threads SET rollout_path = ? WHERE id = ?").run(outside, otherThread));
    expect(await resolve()).toBeNull();
    withDb((db) => db.query("UPDATE threads SET rollout_path = ? WHERE id = ?").run(inside, otherThread));
    writeFileSync(`${inside}.zst`, "not a zstd frame");
    expect(await resolve()).toBeNull();
  });

  it.each([
    ["binds a short answer whose prompt the pane wraps inside a word", "Reply with just the word ok about electroencephalography and nothing else.", "ok", ["› Reply with just the word ok about electroencephalo", "  graphy and nothing else."], ["• ok"]],
    ["binds a short answer the pane wraps inside a word", asked, "electroencephalography", [`› ${asked}`], ["• electroencephalo", "  graphy"]],
    ["binds a short answer the pane wraps at a space onto a second row", asked, "The fixture is ready for inspection.", [`› ${asked}`], ["• The fixture is ready", "  for inspection."]],
    ["binds a short answer to a prompt of two paragraphs", "Is the build green?\n\nAnswer in one word.", "Yes.", ["› Is the build green?", "", "  Answer in one word."], ["• Yes."]],
  ] as const)("%s", async (_, prompt, reply, promptLines, bodyLines) => {
    foreground = LIVE; ownThread(turnRecs("t1", prompt, reply)); screen = footed(promptLines, bodyLines);
    expect(await resolve()).toBe(path);
  });

  it("takes no short answer for a nested pane or a TUI of an app server elsewhere, whose long answers still tell", async () => {
    const screens = [footed([`› ${asked}`], ["• ok"]), footed(["› Explain which conversation this pane shows"], [`• ${answer}`])];
    const endOn = (i: number) => ownThread(i === 0 ? turnRecs("t1", asked, "ok") : turnRecs("t1", "Explain which conversation this pane shows", answer));
    for (const [i, shown] of screens.entries()) {
      endOn(i); foreground = [{ pid: 2147483640 - i, argv: ["/usr/bin/codex", "--remote", "ws://127.0.0.1:4500"] }]; screen = shown;
      expect([i, await resolve()]).toEqual([i, i === 0 ? null : path]);
    }
    unlabelled = true;
    await withKiro(async (nested) => {
      for (const [i, shown] of screens.entries()) {
        endOn(i); nested.mockResolvedValue({ pid: 2147483646, argv: ["codex"], identity: `10:1,20:1,2147483646:${i + 7}` }); screen = shown;
        expect([i, await resolve()]).toEqual([i, i === 0 ? null : path]);
      }
    });
  });

  posixIt.each([
    ["takes no short answer a conversation of another folder that Codex has loaded was asked too", "thanks", "You're welcome!", "thanks", "You're welcome!", true],
    ["binds a short answer beside a loaded conversation of another folder that was asked something else", asked, "ok", "Summarize the plan in one word.", "Done.", false],
  ] as const)("%s", async (_, p1, r1, p2, r2, blocksUntilUnloaded) => {
    setupShort(p1, r1);
    elsewhereThread(elsewhere, turnRecs("t9", p2, r2));
    const holder = await loaded(elsewhere);
    expect(await resolve()).toBe(blocksUntilUnloaded ? null : path);
    if (blocksUntilUnloaded) { await stopChild(holder); expect(await resolve()).toBe(path); }
  }, 20_000);

  linuxIt("takes no short answer while what Codex has loaded cannot be read", async () => {
    setupShort(); elsewhereThread(elsewhere, turnRecs("t9", "Summarize the plan in one word.", "Done."));
    await loadedUnreadably(elsewhere); expect(await resolve()).toBeNull();
  }, 20_000);

  it.each(["before", "after"] as const)(
    "answers nothing once another conversation ended on the exchange the pane's standing screen shows (its thread begun %s the pane was tied)",
    async (begunWhen) => {
      setupShort(); const got = [await resolve()];
      const created = begunWhen === "before" ? 1 : Math.floor(Date.now() / 1000);
      folderThread(otherThread, turnRecs("b1", asked, "ok"), created, created);
      got.push(await resolve(), await resolve());
      expect(got).toEqual([path, null, null]);
    },
  );

  it("takes no conversation asked the first paragraph of the prompt shown while the pane's own, asked all of it, has not recorded its finish", async () => {
    const whole = "Is the build green?\n\nAnswer in one word.";
    for (const [i, reply] of ["Yes.", answer].entries()) {
      ownThread(turnRecs("b1", whole, reply, false));
      const fileA = join(home, "sessions", `rollout-${otherThread}.jsonl`);
      writeRollout(fileA, otherThread, turnRecs("a1", "Is the build green?", reply));
      if (i === 0) insertThread(otherThread, fileA, root, 1, 1);
      foreground = fresh(2147483620 + i);
      for (const blank of ["", "  "]) {
        screen = footed(["› Is the build green?", blank, "  Answer in one word."], [`• ${reply}`]);
        expect([reply, blank, await resolve()]).toEqual([reply, blank, null]);
      }
      appendRecs(path, [ev({ type: "task_complete", turn_id: "b1", last_agent_message: reply })]);
      expect([reply, await resolve()]).toEqual([reply, null]);
    }
  });

  it("takes no conversation asked the prompt shown with the rows under it while the pane's own was asked the prompt alone", async () => {
    foreground = LIVE;
    const q = "Is this loop off by one?", code = "for index in range(1, len(items)):\n    total += items[index]";
    const reply = "Yes: the loop skips the first item, because the range starts at one, so the total misses whatever sits at index zero of the list.";
    const recs = turnRecs("x1", q, reply);
    ownThread([...recs.slice(0, 2), said("agent_message", `\`\`\`python\n${code}\n\`\`\``), ...recs.slice(2)]);
    screen = footed([`› ${q}`, "", ...code.split("\n").map((l) => `  ${l}`)], [`• ${reply}`]);
    expect(await resolve()).toBe(path);
    folderThread(otherThread, turnRecs("a1", `${q}\n\n${code}`, reply));
    foreground = fresh(2147483618); expect(await resolve()).toBeNull();
  });

  posixIt.each([["grows", 0], ["is replaced by a file of the same size", 1], ["is rewritten in place to the same size", 2]] as const)(
    "weighs a tied pane again once a loaded conversation of another folder %s and ends on the exchange shown",
    async (_, idx) => {
      setupShort();
      const loadedThread = `01a16b22-7e1f-7072-8897-d5e46a0d5f6${idx}`;
      const file = elsewhereThread(loadedThread, [
        ...turnRecs("z0", "Name the capital of France in one word, and say nothing else at all, not even a full stop after it, please.", "Paris."),
        ev({ type: "token_count", pad: "x".repeat(600) }),
      ]);
      await loaded(loadedThread);
      const got = [await resolve(), await resolve()], same = jsonl(turnRecs("z1", asked, "ok"));
      if (idx === 0) appendFileSync(file, same);
      else {
        const before = fs.readFileSync(file, "utf8"), kept = before.slice(0, before.indexOf("\n", before.indexOf("task_complete")) + 1);
        const room = Buffer.byteLength(before) - Buffer.byteLength(kept) - Buffer.byteLength(same) - Buffer.byteLength(jsonl([ev({ type: "token_count", pad: "" })]));
        const text = `${kept}${jsonl([ev({ type: "token_count", pad: "x".repeat(room) })])}${same}`;
        expect(Buffer.byteLength(text)).toBe(Buffer.byteLength(before));
        if (idx === 2) { writeFileSync(file, text); const later = new Date(Date.now() + 10_000); utimesSync(file, later, later); }
        else { writeFileSync(`${file}.new`, text); fs.renameSync(`${file}.new`, file); }
      }
      got.push(await resolve());
      expect(got).toEqual([path, path, null]);
    }, 20_000,
  );

  linuxIt.each([
    ["answers nothing when a conversation that ended on the exchange shown was loaded after the loaded threads were read", "01a16b22-7e1f-7072-8897-d5e46a0d5f70", ["thanks", "You're welcome!"], false, (s: number) => s === 1, false],
    ["answers nothing when what Codex has loaded cannot be read once the pane is read the last time", "01a16b22-7e1f-7072-8897-d5e46a0d5f79", ["Something else", "Unrelated."], true, (s: number) => s === 1, false],
    ["keeps the conversation when a loaded thread that was weighed is unloaded before the pane is read the last time", "01a16b22-7e1f-7072-8897-d5e46a0d5f76", ["Something else", "Unrelated."], false, (s: number) => s > 1, true],
  ] as const)("%s", async (_, id, [p, r], unreadable, hideOnScan, resolves) => {
    setupShort("thanks", "You're welcome!");
    elsewhereThread(id, turnRecs("x1", p, r));
    await (unreadable ? loadedUnreadably(id) : loaded(id));
    await withLockScanSpy((s) => hideOnScan(s) ? [] : undefined, async (getScans) => {
      expect(await resolve()).toBe(resolves ? path : null);
      expect(getScans()).toBeGreaterThan(1);
    });
  }, 20_000);
});

// --- #3262 case 3: beside a second Codex that only started ---

describe("a Codex pane keeps its conversation beside a second Codex that only started in its folder (#3262 case 3)", () => {
  const secondThread = "01a0c7a1-56d9-7e20-9f08-f7a2d973bc60", newThread = "01a0c7a1-56d9-7e20-9f08-f7a2d973bc61";
  const longPrompt = "Explain which conversation this pane shows", shortPrompt3 = "Reply with just the word ok.";
  const rendered = "The **migration** rewrote every legacy record in place, and all of the remaining verification steps completed successfully.";
  const renderedShown = "The migration rewrote every legacy record in place, and all of the remaining verification steps completed successfully.";
  const startThread = (id: string, records: readonly RolloutRecord[] = [], seconds = 0): string => {
    const created = Math.floor(Date.now() / 1000) + seconds;
    return folderThread(id, records, created, created);
  };
  const startSecondCodex = (records: readonly RolloutRecord[] = [], seconds = 0): string => startThread(secondThread, records, seconds);
  const finished = (p: string, r: string, clock: string, top: readonly string[] = HEADER()): string => footed([`› ${p}`], [`• ${r}`], clock, top);
  const redrawn = [...HEADER(), "› Ask Codex to do anything", "", "  GPT-6-Luna low · /tmp/proj", "  ← for agents · ? for shortcuts"].join("\n");
  const setupRendered = (pid = 2147483647, second: readonly RolloutRecord[] | false = []) => {
    foreground = fresh(pid); ownThread(turnRecs("t1", longPrompt, rendered));
    if (second !== false) startSecondCodex(second, -5);
    screen = finished(longPrompt, renderedShown, "7:05 PM");
  };

  it.each([
    ["keeps a pane whose long answer is still on screen: the answer matches again", async () => {
      foreground = LIVE; ownThread(turnRecs("t1", longPrompt, answer)); screen = finished(longPrompt, answer, "7:05 PM");
      expect(await resolve()).toBe(path); startSecondCodex(); expect(await resolve()).toBe(path);
    }],
    ["answers nothing for an unlabelled pane on its last turn alone, beside an unlabelled peer", async () => {
      unlabelled = true; foreground = LIVE; foregrounds.set("peer", fresh(2147483646));
      ownThread(turnRecs("t1", shortPrompt3, "ok")); screen = finished(shortPrompt3, "ok", "7:05 PM");
      expect(await resolve([unlabelledPane(root, { agent_status: "working" }), unlabelledPane("peer", { agent_status: "working" })])).toBeNull();
    }],
    ["answers nothing once the second Codex was asked the prompt this pane shows: either conversation could draw that turn", async () => {
      setupRendered(2147483646, turnRecs("t9", longPrompt, "").slice(0, 2)); expect(await resolve()).toBeNull();
    }],
  ] as const)("%s", async (_, run) => run());

  heldIt("keeps a pane showing an answer Codex renders its own way once a second Codex starts, through a draft, until /new", async () => {
    setupRendered(2147483647, false); expect(await resolve()).toBe(path);
    startSecondCodex([], -5); expect(await resolve()).toBe(path);
    screen = screen.replace("› Ask Codex to do anything", "› hello there"); expect(await resolve()).toBe(path);
    startThread(newThread, [], 2); screen = redrawn; expect(await resolve()).toBeNull();
  });

  heldIt("binds a pane showing a scrolled code block (case 1) beside a second Codex that only started, not while that one's turn runs", async () => {
    foreground = LIVE;
    const script = Array.from({ length: 60 }, (_, at) => `value_${at} = compute_step(${at}) + carried_${at}`).join("\n");
    ownThread(turnRecs("t1", "Print the script", `\`\`\`python\n${script}\n\`\`\``));
    screen = [...script.split("\n").slice(-30).map((l) => `  ${l}`), "", FOOTER, "", "", "", "› Ask Codex to do anything", "", "  GPT-6-Luna low · /tmp/proj · Reply with one word", "  ← for agents · ? for shortcuts"].join("\n");
    const got = [await resolve()], second = startSecondCodex(); got.push(await resolve());
    appendRecs(second, [ev({ type: "task_started", turn_id: "t9" })]); got.push(await resolve());
    expect(got).toEqual([path, path, null]);
  });

  it.each([["no turn yet", [] as RolloutRecord[], true], ["the same short exchange", turnRecs("t9", shortPrompt3, "ok"), false]] as const)(
    "keeps or rejects a pane whose long answer scrolled away, on its short last turn, beside a second Codex (its thread: %s)",
    async (_, second, kept) => {
      foreground = LIVE; ownThread(turnRecs("t1", longPrompt, answer)); screen = finished(longPrompt, answer, "7:05 PM");
      expect(await resolve()).toBe(path);
      appendRecs(path, turnRecs("t2", shortPrompt3, "ok"));
      screen = finished(shortPrompt3, "ok", "7:06 PM", ["  Worked for 9s • 7:05 PM", "", ""]);
      expect(await resolve()).toBe(path);
      startSecondCodex([...second]);
      expect(await resolve()).toBe(kept ? path : null);
    },
  );

  posixIt.each([
    ["answers nothing when a loaded conversation of another folder was asked the prompt shown, beside a second Codex that only started",
      2147483645, "01a16b22-7e1f-7072-8897-d5e46a0d5f71", turnRecs("x1", longPrompt, rendered), true],
    ["keeps the pane beside a second Codex that only started here and another, loaded, that only started in another folder",
      2147483644, "01a16b22-7e1f-7072-8897-d5e46a0d5f73", [] as RolloutRecord[], false],
  ] as const)("%s", async (_, pid, id, recs, blocksUntilUnloaded) => {
    setupRendered(pid); elsewhereThread(id, recs);
    const holder = await loaded(id);
    expect(await resolve()).toBe(blocksUntilUnloaded ? null : path);
    if (blocksUntilUnloaded) { await stopChild(holder); expect(await resolve()).toBe(path); }
  }, 20_000);

  linuxIt("answers nothing beside a second Codex that only started while what Codex has loaded cannot be read", async () => {
    setupRendered(2147483643);
    const elsewhere = "01a16b22-7e1f-7072-8897-d5e46a0d5f74";
    elsewhereThread(elsewhere, turnRecs("x1", "Something else", "Unrelated."));
    const holder = await loadedUnreadably(elsewhere); expect(await resolve()).toBeNull();
    await stopChild(holder); expect(await resolve()).toBe(path);
  }, 20_000);

  heldIt("drops the binding the second match made once a loaded conversation of another folder may be the one that turn is of", async () => {
    setupRendered(2147483638); const proving = screen; expect(await resolve()).toBe(path);
    const resumed = "01a16b22-7e1f-7072-8897-d5e46a0d5f7b";
    elsewhereThread(resumed, turnRecs("x1", longPrompt, rendered));
    const holder = await loaded(resumed), got = [await resolve()];
    screen = proving.replace("› Ask Codex to do anything", "› hello there"); got.push(await resolve());
    expect(got).toEqual([null, null]);
    await stopChild(holder); screen = proving; expect(await resolve()).toBe(path);
  });

  heldIt("reads no loaded rollout again for the second match while the screen and every rollout stand as they were", async () => {
    setupRendered(2147483639);
    const otherId = "01a16b22-7e1f-7072-8897-d5e46a0d5f7a";
    const file = elsewhereThread(otherId, turnRecs("x1", "Something else", "Unrelated."));
    await loaded(otherId);
    await expectReadCached(file);
  });

  linuxIt.each(["a conversation that was asked the prompt shown was loaded", "the pane was redrawn by /new"] as const)(
    "answers nothing beside a second Codex that only started when, while the loaded threads were read, %s",
    async (moved) => {
      const isNew = moved === "the pane was redrawn by /new";
      setupRendered(2147483641 + (isNew ? 1 : 0));
      const resumed = "01a16b22-7e1f-7072-8897-d5e46a0d5f75";
      if (isNew) mkdirSync(join(home, "thread-writer-locks"), { recursive: true });
      else { elsewhereThread(resumed, turnRecs("x1", longPrompt, rendered)); await loaded(resumed); }
      const proving = screen;
      await withLockScanSpy((s) => { if (isNew) { screen = redrawn; return undefined; } return s === 1 ? [] : undefined; }, async (getScans) => {
        expect(await resolve()).toBeNull();
        expect(getScans()).toBeGreaterThan(isNew ? 0 : 1);
      });
      if (isNew) { screen = proving; expect(await resolve()).toBe(path); }
    }, 20_000,
  );

  heldIt("keeps the pane beside a peer pane that claims nothing, while the second Codex was asked nothing", async () => {
    setupRendered(2147483647, false); expect(await resolve()).toBe(path);
    startSecondCodex();
    peerScreens.set("peer", `OpenAI Codex (v0.164.0)\n\n› ${shortPrompt3}\n\n• ok\n\n› `);
    expect(await resolvePair()).toBe(path);
  });
});

it("does not create native history from a tmux greeting alone", async () => {
  const store = join(root, "unwritten-store"); mkdirSync(store);
  foreground = [{ pid: 2147483647, argv: ["tmux", "attach"] }];
  const greeting = "  >_ OpenAI Codex (v0.167.0)\n\n› Ask Codex to do anything\n\n  GPT-6.1-Sol low · /fixture\n  ? for shortcuts";
  await withSpies([
    spyOn(tmux, "tmuxCodexProcess").mockResolvedValue(tmuxLocal(process.pid)),
    spyOn(processStart, "processStartLowerBound").mockReturnValue(1000),
  ], async () => { expect(await codexModule.codexFreshSession(root, [root], store, greeting)).toBeNull(); });
});

linuxIt.each(["remote", "unavailable"] as const)("refuses a held rollout with %s tmux argv", async (state) => {
  const child = await codexHolding(path);
  foreground = [{ pid: 2147483647, argv: ["tmux", "attach"] }];
  const argv = state === "remote" ? ["codex", "--remote=ws://127.0.0.1:4500"] : ["codex"];
  await withSpies([spyOn(tmux, "tmuxCodexProcess").mockResolvedValue({ pid: child.pid, argv, argvRead: state === "remote", argvState: state, identity: "stable" })], async () => {
    expect(await resolve()).toBeNull();
    expect(await codexOpenRollout(root, root, home)).toBeNull();
  });
});
