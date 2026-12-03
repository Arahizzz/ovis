import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { authorizeKiroTranscript, authorizeKiroV3Messages, isKiroChatProcess, isKiroV3AcpProcess, kiroConversation, kiroHomeDirectory, kiroRecordStillOpenInFile, kiroSessionsDirectory, kiroToolOutput, projectKiro, readKiroV3MessagesTail, resolveKiroTranscript, resolveKiroV3MessagesPath } from "./kiro.ts";
import { ConversationUnavailable, HistoryChanged } from "./conversation-shared.ts";
import { forgetPaneTranscriptState, forgetTranscriptState } from "./conversation.ts";
import * as herdr from "./herdr/client.ts";
import * as processProbe from "./omp-process.ts";
import { processStartedAt } from "./process-start.ts";
import { handlePaneRequest } from "./pane-routes.ts";
import { tempTracker } from "./server-test-helpers.ts";
import type { SessionSnapshot } from "../shared/protocol.ts";

const dirs = tempTracker("ovis-kiro-home-");
const fixture = (name: string) => readFile(join(import.meta.dir, "fixtures", "kiro", name), "utf8");
const linuxTest = process.platform === "linux" ? test : test.skip;
const ID = "4c5c1f62-4983-42f5-8f58-229583334dbd", OTHER = "e4636ff3-c205-49a9-aa56-a5d6e97a6b6e";
const TUI_ARGV = ["/home/user/.local/share/kiro-cli/bun", "--no-env-file", "--config=/home/user/.local/share/kiro-cli/bunfig.toml", "/home/user/.local/share/kiro-cli/tui.js", "chat"];

let home: string, sessions: string, memory: ReturnType<typeof spyOn<typeof processProbe, "ompProcessMemory">>;
const standIns: number[] = [];

beforeEach(async () => {
  home = dirs.make(); sessions = join(home, ".kiro", "sessions", "cli");
  await mkdir(sessions, { recursive: true });
  memory = spyOn(processProbe, "ompProcessMemory").mockResolvedValue({ argv: [], environ: [`HOME=${home}`] });
});
afterEach(() => {
  memory.mockRestore();
  for (const pid of standIns.splice(0)) try { process.kill(pid, "SIGKILL"); } catch {}
  dirs.cleanup();
});

async function spawnStandIn(prefix: string, argv0: string, setup: (dir: string) => Promise<void>): Promise<{ tui: number; acp: number }> {
  const dir = await mkdtemp(join(home, prefix));
  await setup(dir);
  const tui = Bun.spawn(["bash", "chat"], { argv0, cwd: dir, stdout: "pipe", stderr: "ignore" });
  standIns.push(tui.pid);
  const reader = tui.stdout.getReader();
  let seen = "";
  while (!seen.includes("ready")) {
    const { value, done } = await reader.read();
    if (done) throw new Error("the stand-in exited");
    seen += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  const [acp] = (await readFile(`/proc/${tui.pid}/task/${tui.pid}/children`, "utf8")).trim().split(" ").map(Number);
  standIns.push(acp!);
  return { tui: tui.pid, acp: acp! };
}

const kiroPane = () => spawnStandIn("pane-", "kiro-cli-chat", async (dir) => {
  await writeFile(join(dir, "acp"), "ready\n");
  await writeFile(join(dir, "chat"), "(exec -a kiro-cli-chat tail acp -f) & wait\n");
});
const foreground = (pid: number, argv = TUI_ARGV) => ({ foreground_processes: [{ pid, argv }] });
const writeLog = (id: string, text = "") => writeFile(join(sessions, `${id}.jsonl`), text);
const lock = (id: string, pid: number, startedAt = new Date(Date.now() + 1000)) =>
  writeFile(join(sessions, `${id}.lock`), JSON.stringify({ pid, started_at: startedAt.toISOString() }));
const expectUnavailable = (pid: number, argv = TUI_ARGV) => expect(resolveKiroTranscript(foreground(pid, argv))).rejects.toBeInstanceOf(ConversationUnavailable);

describe("Kiro session binding", () => {
  linuxTest("binds the session the pane's own Kiro process holds locked", async () => {
    const pane = await kiroPane();
    await writeLog(ID, await fixture("interactive-2.35.1.jsonl")); await lock(ID, pane.acp);
    expect((await resolveKiroTranscript(foreground(pane.tui))).session).toBe(ID);
  });

  linuxTest("two Kiro panes in one folder each read their own session", async () => {
    const [first, second] = [await kiroPane(), await kiroPane()];
    await writeLog(ID); await writeLog(OTHER); await lock(ID, first.acp); await lock(OTHER, second.acp);
    expect([(await resolveKiroTranscript(foreground(first.tui))).session, (await resolveKiroTranscript(foreground(second.tui))).session]).toEqual([ID, OTHER]);
  });

  linuxTest("a Kiro that holds no session yet, and one that was quit, stay on the terminal", async () => {
    const pane = await kiroPane();
    await writeLog(OTHER, await fixture("interactive-2.35.1.jsonl"));
    await expectUnavailable(pane.tui);
  });

  linuxTest("follows the lock when Kiro switches sessions in its TUI", async () => {
    const pane = await kiroPane();
    await writeLog(ID); await writeLog(OTHER); await lock(ID, pane.acp);
    expect((await resolveKiroTranscript(foreground(pane.tui))).session).toBe(ID);
    await rm(join(sessions, `${ID}.lock`)); await lock(OTHER, pane.acp);
    expect((await resolveKiroTranscript(foreground(pane.tui))).session).toBe(OTHER);
  });

  linuxTest("never binds a stale lock, two locks, or a log outside the store", async () => {
    const pane = await kiroPane();
    await writeLog(ID); await lock(ID, pane.acp, new Date(Date.now() - 600_000));
    await expectUnavailable(pane.tui);
    await lock(ID, pane.acp); await writeLog(OTHER); await lock(OTHER, pane.acp);
    await expectUnavailable(pane.tui);
    await rm(join(sessions, `${OTHER}.lock`)); await rm(join(sessions, `${ID}.jsonl`));
    await writeFile(join(home, "elsewhere.jsonl"), ""); await symlink(join(home, "elsewhere.jsonl"), join(sessions, `${ID}.jsonl`));
    await expectUnavailable(pane.tui);
  });

  linuxTest("a lock no later than the process's start is never its own", async () => {
    const pane = await kiroPane();
    await writeLog(ID); await lock(ID, pane.acp, new Date(processStartedAt(pane.acp)!));
    await expectUnavailable(pane.tui);
  });

  linuxTest("a session log linked to another session, or a lock that is a link, binds nothing", async () => {
    const pane = await kiroPane();
    await writeLog(OTHER, await fixture("interactive-2.35.1.jsonl"));
    await symlink(join(sessions, `${OTHER}.jsonl`), join(sessions, `${ID}.jsonl`)); await lock(ID, pane.acp);
    await expectUnavailable(pane.tui);
    await rm(join(sessions, `${ID}.jsonl`)); await writeLog(ID);
    await writeFile(join(home, "elsewhere.lock"), JSON.stringify({ pid: pane.acp, started_at: new Date(Date.now() + 1000).toISOString() }));
    await rm(join(sessions, `${ID}.lock`)); await symlink(join(home, "elsewhere.lock"), join(sessions, `${ID}.lock`));
    await expectUnavailable(pane.tui);
    await rm(join(sessions, `${ID}.lock`));
    expect(spawnSync("mkfifo", [join(sessions, `${ID}.lock`)]).status).toBe(0);
    await expectUnavailable(pane.tui);
  });

  linuxTest("another program in front binds nothing, even with a Kiro child", async () => {
    const pane = await kiroPane();
    await writeLog(ID); await lock(ID, pane.acp);
    await expectUnavailable(pane.tui, ["bash"]);
  });

  test("recognizes Kiro's chat processes only", () => {
    for (const yes of [["kiro-cli"], ["kiro-cli", "chat"], ["kiro-cli", "chat", "--trust-workspace"], ["kiro-cli-chat", "chat"], TUI_ARGV, [...TUI_ARGV, "--v3", "--trust-workspace"], TUI_ARGV.slice(0, -1), [...TUI_ARGV.slice(0, -1), "--v3"]]) expect(isKiroChatProcess(yes)).toBe(true);
    for (const no of [[...TUI_ARGV.slice(0, -1), "theme"], [...TUI_ARGV.slice(0, -1), "--help"], ["kiro-cli", "login"], ["kiro-cli-chat", "acp"], ["node", "/tmp/tui.js", "chat"]]) expect(isKiroChatProcess(no)).toBe(false);
  });

  test("recognizes Kiro V3's stdio ACP server process only", () => {
    const v3Acp = ["/home/user/.local/share/kiro-cli/node", "--experimental-wasm-modules", "/home/user/.local/share/kiro-cli/kas/3.6.2-hash/node_modules/@kiro/agent/dist/server/acp-server.js", "--transport=stdio", "--auth=acp-callback"];
    expect(isKiroV3AcpProcess(v3Acp)).toBe(true);
    for (const no of [v3Acp.filter((a) => a !== "--transport=stdio"), ["/usr/bin/python3", v3Acp[2]!, "--transport=stdio"], ["node", "/tmp/other.js", "--transport=stdio"]]) expect(isKiroV3AcpProcess(no)).toBe(false);
  });

  test("finds the store from KIRO_HOME, else HOME", () => {
    for (const [env, h, s] of [
      [["HOME=/home/user"], "/home/user/.kiro", "/home/user/.kiro/sessions/cli"],
      [["HOME=/home/user", "KIRO_HOME=/opt/kiro"], "/opt/kiro", "/opt/kiro/sessions/cli"],
      [["HOME=/home/user", "KIRO_HOME=relative"], null, null], [[], null, null],
    ] as const) expect([kiroHomeDirectory(env), kiroSessionsDirectory(env)]).toEqual([h, s]);
  });
});

describe("Kiro V3 session lease binding", () => {
  const V3_ID = `sess_${ID}`, V3_OTHER = `sess_${OTHER}`, V3_TUI_ARGV = [...TUI_ARGV, "--trust-workspace"];
  const kiroV3Pane = () => spawnStandIn("pane-v3-", "kiro-cli", async (dir) => {
    const acpDir = join(dir, "node_modules", "@kiro", "agent", "dist", "server");
    await mkdir(acpDir, { recursive: true });
    await writeFile(join(acpDir, "acp-server.js"), "console.log('ready'); setInterval(() => {}, 60_000);\n");
    await writeFile(join(dir, "chat"), `(exec -a node ${process.execPath} ${join(acpDir, "acp-server.js")} --transport=stdio) & wait\n`);
  });
  async function writeV3Session(group: string, id: string, content = "") {
    const dir = join(home, ".kiro", "sessions", group, id), file = join(dir, "messages.jsonl");
    await mkdir(dir, { recursive: true }); await writeFile(file, content); return file;
  }
  async function writeV3Lease(id: string, pid: number, parentPid: number, acquiredAt = new Date(Date.now() + 1000)) {
    const leases = join(home, ".kiro", "session-leases"), file = join(leases, `${id}.lease`);
    await mkdir(leases, { recursive: true });
    await writeFile(file, JSON.stringify({ v: 1, pid, parentPid, acquiredAt: acquiredAt.toISOString(), clientName: "kiro-cli" }));
    return file;
  }

  linuxTest("binds the messages.jsonl named by the pane's active V3 lease and detects inode replacement", async () => {
    const pane = await kiroV3Pane(), expected = await writeV3Session("b2b0ac144d5dc5d7", V3_ID, '{"id":"a"}\n');
    await writeV3Lease(V3_ID, pane.acp, pane.tui);
    const tail = await readKiroV3MessagesTail(foreground(pane.tui, V3_TUI_ARGV));
    expect([tail?.path, tail?.text, await resolveKiroV3MessagesPath(foreground(pane.tui, V3_TUI_ARGV))]).toEqual([expected, '{"id":"a"}\n', expected]);
    const boundId = `${tail!.path}\0${tail!.identity}\0req-1`;
    expect(kiroRecordStillOpenInFile(boundId, () => ({ id: "req-1" }))).toBe(true);
    await writeFile(`${expected}.new`, '{"id":"a"}\n'); await rename(`${expected}.new`, expected);
    expect(kiroRecordStillOpenInFile(boundId, () => ({ id: "req-1" }))).toBe(false);
  });

  linuxTest("two V3 panes in one workspace each resolve their own messages.jsonl", async () => {
    const [first, second] = [await kiroV3Pane(), await kiroV3Pane()];
    const firstFile = await writeV3Session("b2b0ac144d5dc5d7", V3_ID), secondFile = await writeV3Session("b2b0ac144d5dc5d7", V3_OTHER);
    await writeV3Lease(V3_ID, first.acp, first.tui); await writeV3Lease(V3_OTHER, second.acp, second.tui);
    expect([await resolveKiroV3MessagesPath(foreground(first.tui, V3_TUI_ARGV)), await resolveKiroV3MessagesPath(foreground(second.tui, V3_TUI_ARGV))]).toEqual([firstFile, secondFile]);
  });

  linuxTest("rejects stale leases, mismatched parentPid, multiple leases, symlinks, FIFOs, and ambiguous duplicates", async () => {
    const pane = await kiroV3Pane(), file = await writeV3Session("b2b0ac144d5dc5d7", V3_ID);
    const resolve = (argv = V3_TUI_ARGV) => resolveKiroV3MessagesPath(foreground(pane.tui, argv));
    const leasePath = join(home, ".kiro", "session-leases", `${V3_ID}.lease`);
    await writeV3Lease(V3_ID, pane.acp, pane.tui, new Date(processStartedAt(pane.acp)!));
    expect(await resolve()).toBeNull();
    await writeV3Lease(V3_ID, pane.acp, pane.tui + 1);
    expect(await resolve()).toBeNull();
    await writeV3Lease(V3_ID, pane.acp, pane.tui); await writeV3Session("b2b0ac144d5dc5d7", V3_OTHER); await writeV3Lease(V3_OTHER, pane.acp, pane.tui);
    expect(await resolve()).toBeNull();
    await rm(join(home, ".kiro", "session-leases", `${V3_OTHER}.lease`)); await writeV3Session("0cde2b429b773ff2", V3_ID);
    expect(await resolve()).toBeNull();
    await rm(join(home, ".kiro", "sessions", "0cde2b429b773ff2"), { recursive: true, force: true });
    await rm(file); await writeFile(join(home, "outside.jsonl"), ""); await symlink(join(home, "outside.jsonl"), file);
    expect([await resolve(), await authorizeKiroV3Messages(join(home, ".kiro", "sessions"), V3_ID)]).toEqual([null, null]);
    await rm(file); await writeFile(file, "");
    await writeFile(join(home, "elsewhere.lease"), JSON.stringify({ v: 1, pid: pane.acp, parentPid: pane.tui, acquiredAt: new Date(Date.now() + 1000).toISOString() }));
    await rm(leasePath); await symlink(join(home, "elsewhere.lease"), leasePath);
    expect(await resolve()).toBeNull();
    await rm(leasePath); expect(spawnSync("mkfifo", [leasePath]).status).toBe(0);
    expect(await resolve()).toBeNull();
    await rm(leasePath); await writeV3Lease(V3_ID, pane.acp, pane.tui);
    expect(await resolve(["bash"])).toBeNull();
  });
});

describe("Kiro conversation", () => {
  async function bound(text: string) {
    const path = join(sessions, `${ID}.jsonl`); await writeFile(path, text);
    const binding = await authorizeKiroTranscript(path, sessions);
    if (binding === null) throw new Error("fixture not authorized");
    return binding;
  }

  test("shows prompts, answers and tool calls with their results", async () => {
    const { turns } = projectKiro(await fixture("tools-resumed-2.35.1.jsonl"), "inode", ID);
    expect(turns.map((t) => t.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(turns[0]!.parts).toEqual([{ kind: "text", text: "what is in the README?" }]);
    expect(turns[1]!.parts).toMatchObject([
      { kind: "text", text: "Let me read the README." },
      { kind: "tool", name: "read", summary: "Read the project README", state: "ok", output: "# Demo\n\nHello from the demo project." },
      { kind: "text", text: "The README says **Hello from the demo project.**", phase: "final_answer" },
    ]);
    expect(turns[3]!.parts).toMatchObject([
      { kind: "tool", name: "shell", summary: "List the project files", input: '{"command":"ls -1"}', state: "ok", output: "README.md\n" },
      { kind: "tool", name: "read", state: "error", error: true }, { kind: "text", phase: "final_answer" },
    ]);
  });

  test("marks /clear, a cancelled tool and /compact as Kiro recorded them", async () => {
    const { turns } = projectKiro(await fixture("clear-cancel-compact-2.35.2.jsonl"), "inode", ID);
    expect(turns.map((t) => [t.role, t.parts.map((p) => p.kind)])).toEqual([["user", ["text"]], ["assistant", ["text"]], ["user", ["notice"]], ["user", ["text"]], ["assistant", ["text", "tool", "text"]], ["user", ["compact"]]]);
    expect([turns[2]!.parts[0], turns[5]!.parts[0]]).toEqual([{ kind: "notice", text: "Conversation cleared", source: "clear" }, { kind: "compact", text: "After slow." }]);
    expect(turns[4]!.parts[1]).toMatchObject({ state: "error", output: "Tool use was cancelled by the user" });
    expect(turns[4]!.parts[2]).toMatchObject({ kind: "text", phase: "final_answer" });
  });

  test("a reply carries its prompt's time, so each finish is told apart", async () => {
    const { turns } = projectKiro(await fixture("tools-resumed-2.35.1.jsonl"), "inode", ID);
    expect(turns.map((t) => t.ts)).toEqual(["2026-10-29T06:46:03.000Z", "2026-10-29T06:46:03.000Z", "2026-10-29T06:46:40.000Z", "2026-10-29T06:46:40.000Z"]);
  });

  test("a command that exited non-zero shows as failed, as Kiro 2.35.2 records it", () => {
    const rows = [
      JSON.parse(TOOL_TURN.split("\n")[0]!),
      { version: "v1", kind: "AssistantMessage", data: { content: [{ kind: "toolUse", data: { toolUseId: "tooluse_fail", name: "shell", input: { command: "exit 3" } } }] } },
      { version: "v1", kind: "ToolResults", data: { content: [{ kind: "toolResult", data: { toolUseId: "tooluse_fail", content: [{ kind: "json", data: { exit_status: "exit status: 3", stdout: "out\n", stderr: "err\n" } }], status: "success" } }] } },
    ];
    expect(projectKiro(rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "inode", ID).turns[1]!.parts[0]).toMatchObject({ kind: "tool", state: "error", error: true, output: "out\n\nerr\n" });
  });

  test("a turn still running a tool has no final answer yet", () => {
    const { turns } = projectKiro(`${TOOL_TURN.split("\n").slice(0, 2).join("\n")}\n`, "inode", ID);
    expect(turns[1]!.parts).toMatchObject([{ kind: "text" }, { kind: "tool", state: "pending" }]);
    expect(turns[1]!.parts.some((p) => p.kind === "text" && p.phase === "final_answer")).toBe(false);
  });

  test("records it cannot read keep the terminal", () => {
    for (const row of [
      { version: "v1", kind: "ResetTo", data: {} }, { version: "v1", kind: "CancelledPrompt", data: {} }, { version: "v2", kind: "Prompt", data: { content: [] } },
      { version: "v1", kind: "ToolResults", data: { content: [{ kind: "toolResult", data: { toolUseId: "unknown", content: [] } }] } },
      { version: "v1", kind: "AssistantMessage", data: { content: [{ kind: "video" }] } },
      { version: "v1", kind: "Prompt", data: { content: [{ kind: "text", data: "describe this" }, { kind: "image", data: {} }] } },
    ]) expect(() => projectKiro(`${JSON.stringify(row)}\n`, "inode", ID)).toThrow(ConversationUnavailable);
    expect(() => projectKiro("{not json\n", "inode", ID)).toThrow(ConversationUnavailable);
  });

  test("waits for an unfinished last line", async () => {
    expect((await kiroConversation(await bound((await fixture("interactive-2.35.1.jsonl")).slice(0, -20)))).turns).toHaveLength(1);
  });

  test("pages history and notices an earlier message changing", async () => {
    const prompts = Array.from({ length: 60 }, (_, i) => JSON.stringify({ version: "v1", kind: "Prompt", data: { content: [{ kind: "text", data: String(i) }], meta: { timestamp: 1793256363 + i } } }));
    const binding = await bound(`${prompts.join("\n")}\n`), page = await kiroConversation(binding);
    expect([page.source, page.turns.length, (await kiroConversation(binding, { before: page.cursor! })).turns.length, (await kiroConversation(binding, { prompts: 10 })).turns.length]).toEqual(["kiro-transcript", 50, 10, 10]);
    prompts[0] = prompts[0]!.replace('"data":"0"', '"data":"changed"');
    await writeFile(binding.path, `${prompts.join("\n")}\n`);
    await expect(kiroConversation(binding, { before: page.cursor! })).rejects.toBeInstanceOf(HistoryChanged);
  });

  test("a long tool output is cut in the page and fetched whole", async () => {
    const long = "x".repeat(10_000), binding = await bound(TOOL_TURN.replace("short output", long));
    const tool = (await kiroConversation(binding)).turns[1]!.parts[1]!;
    if (tool.kind !== "tool") throw new Error("expected a tool");
    expect(tool.output.length).toBeLessThan(long.length);
    expect(await kiroToolOutput(binding, tool.output_ref!)).toBe(long);
  });
});

for (const [label, agent, argv, source] of [
  ["serves herdr's kiro label as Kiro's own chat, fresh after each append", "kiro", TUI_ARGV, "kiro-transcript"],
  ["reads a Kiro pane herdr has not labeled yet from its TUI in front", undefined, ["kiro-cli-chat", "chat"], "kiro-transcript"],
  ["keeps a kiro-labeled pane whose TUI is gone on the terminal", "kiro", ["bash"], "scrollback"],
] as const) linuxTest(label, async () => {
  const kiro = await kiroPane(), path = join(sessions, `${ID}.jsonl`), sample = await fixture("interactive-2.35.1.jsonl");
  await writeFile(path, sample); await lock(ID, kiro.acp);
  const pane = { pane_id: `kiro-http-${label.length}`, agent_status: "idle", cwd: home, ...(agent ? { agent } : {}) }, info = { foreground_processes: [{ pid: kiro.tui, argv }] };
  const snapshot = spyOn(herdr, "sessionSnapshot").mockResolvedValue({ panes: [pane], agents: [] } as unknown as SessionSnapshot);
  const processInfo = spyOn(herdr, "paneProcessInfo").mockResolvedValue(info as Awaited<ReturnType<typeof herdr.paneProcessInfo>>);
  const rpc = spyOn(herdr, "herdrRpc").mockImplementation((async (m: string) => { if (m === "pane.process_info") return { process_info: info }; throw new Error(`unexpected herdr RPC ${m}`); }) as typeof herdr.herdrRpc);
  const url = new URL(`http://x/api/pane/conversation?pane_id=${pane.pane_id}`);
  const ask = async (etag?: string) => (await handlePaneRequest(new Request(url, { headers: etag ? { "if-none-match": etag } : {} }), url, url.pathname, {}))!;
  try {
    const first = await ask(), body = await first.json();
    expect(body.source).toBe(source);
    if (source === "scrollback") return;
    expect(body.turns.map((t: { role: string }) => t.role)).toEqual(["user", "assistant"]);
    const etag = first.headers.get("etag")!;
    expect((await ask(etag)).status).toBe(304);
    await writeFile(path, `${sample}${sample}`);
    const appended = await ask(etag);
    expect([appended.status, (await appended.json()).turns.length]).toEqual([200, 4]);
  } finally { rpc.mockRestore(); processInfo.mockRestore(); snapshot.mockRestore(); forgetPaneTranscriptState(pane.pane_id); forgetTranscriptState(); }
});

const TOOL_TURN = [
  { version: "v1", kind: "Prompt", data: { content: [{ kind: "text", data: "run it" }], meta: { timestamp: 1793256363 } } },
  { version: "v1", kind: "AssistantMessage", data: { content: [{ kind: "text", data: "Running." }, { kind: "toolUse", data: { toolUseId: "t1", name: "shell", input: { command: "true" } } }] } },
  { version: "v1", kind: "ToolResults", data: { content: [{ kind: "toolResult", data: { toolUseId: "t1", content: [{ kind: "text", data: "short output" }], status: "success" } }] } },
  { version: "v1", kind: "AssistantMessage", data: { content: [{ kind: "text", data: "Done." }] } },
].map((r) => JSON.stringify(r)).join("\n") + "\n";
