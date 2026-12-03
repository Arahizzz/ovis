import { afterAll, beforeAll, expect, it, onTestFinished, spyOn } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testConfigHome } from "../scripts/test-herdr.ts";
import { createServer } from "./index.ts";
import * as herdrClient from "./herdr/client.ts";
import { herdrRpc, paneProcessInfo, sessionSnapshot, subscribeEvents, type Subscription, workspaceClose, workspaceCreate } from "./herdr/client.ts";
import { forgetTranscriptState, paneConversation } from "./conversation.ts";
import { copilotHandoffSession, copilotProcessSession } from "./copilot-store.ts";
import * as omo from "./omo.ts";
import { readCopilotForeground } from "./copilot-foreground.ts";
import { processEnviron } from "./omo.ts";
import * as processOwner from "./process-owner.ts";

const id = "12aa83d8-48bc-41f2-a498-7055c5c44a01";
const other = "12aa83d8-48bc-41f2-a498-7055c5c44a02";
const root = mkdtempSync(join(tmpdir(), "herdr-copilot-contract-"));
const home = join(root, "custom-home");
const executable = join(root, "copilot.js");
const file = (session: string) => join(home, "session-state", session, "events.jsonl");
const event = (type: string, data: object) => JSON.stringify({ type, data, id: crypto.randomUUID(), timestamp: "2026-10-21T00:00:00Z", parentId: null }) + "\n";
const fixture = (session: string, content: string) =>
  event("session.start", { sessionId: session, copilotVersion: "1.0.102-1" })
  + event("user.message", { content, transformedContent: "not shown", parentAgentTaskId: "root-task-id" })
  + event("assistant.message", { content: "fixture response", phase: "final_answer", model: "fixture-model" });
let app: ReturnType<typeof createServer>;
let workspace: string;
let pane: string;

type ConvPage = {
  source: string; history_id?: string; cursor?: string; hint?: string;
  turns: { role?: string; parts: { kind?: string; text?: string; output_ref?: string; media_type?: string; ref?: string; images?: { ref: string }[] }[] }[];
};

const convUrl = (paneId: string, extra = "") => `http://127.0.0.1:${app.port}/api/pane/conversation?pane_id=${encodeURIComponent(paneId)}${extra}`;
const readConv = async (paneId: string, extra = ""): Promise<ConvPage> => (await fetch(convUrl(paneId, extra))).json();
const toolUrl = (paneId: string, ref: string) => `http://127.0.0.1:${app.port}/api/pane/conversation/tool-output?${new URLSearchParams({ pane_id: paneId, ref })}`;
const sendText = (paneId: string, text: string) => herdrRpc("pane.send_text", { pane_id: paneId, text });
const reportSession = (paneId: string, session: string, seqOffset = 0, source = "herdr:copilot") =>
  herdrRpc("pane.report_agent_session", { pane_id: paneId, agent: "copilot", source, seq: Date.now() * 1000 + seqOffset, agent_session_id: session });
const writeSession = (session: string, content: string) => { mkdirSync(join(home, "session-state", session), { recursive: true }); writeFileSync(file(session), content); };

async function poll<T>(label: string | (() => Promise<string> | string), check: () => Promise<T | false | null | undefined> | T | false | null | undefined, timeoutMs = 5_000, stepMs = 50): Promise<T> {
  for (const deadline = Date.now() + timeoutMs;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(typeof label === "function" ? await label() : label);
    await Bun.sleep(stepMs);
  }
}

async function withWorkspace<T>(label: string, fn: (paneId: string) => Promise<T>): Promise<T> {
  const created = await workspaceCreate({ cwd: root, label });
  try { return await fn(created.root_pane.pane_id); }
  finally { await workspaceClose(created.workspace.workspace_id); }
}

async function fixtureInFront(paneId: string, session: string): Promise<number | undefined> {
  return (await paneProcessInfo(paneId))?.foreground_processes?.find((process) => process.argv?.includes(executable) && process.argv.includes(session))?.pid;
}

function herdrLogTail(): string {
  const log = join(testConfigHome(), "herdr", "herdr-server.log");
  try { return fs.readFileSync(log, "utf8").split("\n").filter((line) => line && !line.includes('event="api.request.')).slice(-25).join("\n"); }
  catch (error) { return `no herdr log at ${log}: ${error instanceof Error ? error.message : String(error)}`; }
}

async function recordAgentEvents(paneId: string): Promise<{ events: { at: number; text: string }[]; close: () => void }> {
  const events: { at: number; text: string }[] = [];
  const note = (text: string) => events.push({ at: performance.now(), text });
  let subscription: Subscription | undefined;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => { note("herdr did not start the subscription within 2 s"); resolve(); }, 2_000);
    const settle = () => { clearTimeout(timer); resolve(); };
    subscription = subscribeEvents([{ type: "pane.agent_detected" }, { type: "pane.agent_status_changed", pane_id: paneId }], {
      onStarted: () => { note("herdr acknowledged the subscription"); settle(); },
      onEvent: ({ event: ev, data }) => { if (data?.["pane_id"] === paneId) note(`${ev} ${JSON.stringify(data)}`); },
      onError: (error) => { note(`subscription error: ${error.message}`); settle(); },
      onClose: () => { note("herdr closed the subscription"); settle(); },
    });
  });
  return { events, close: () => subscription?.close() };
}

async function startFixture(paneId: string, session: string, flags = "") {
  await sendText(paneId, `COPILOT_HOME=${home} node ${executable} ${session}${flags ? ` ${flags}` : ""}\n`);
  await poll(`isolated Copilot stand-in not detected in ${paneId}`,
    async () => (await sessionSnapshot()).panes.find((p) => p.pane_id === paneId)?.agent === "copilot" && await fixtureInFront(paneId, session) !== undefined, 10_000);
}

beforeAll(async () => {
  if (process.platform !== "linux") return;
  for (const session of [id, other]) mkdirSync(join(home, "session-state", session), { recursive: true });
  const nodeName = spawnSync("node", ["-e", "process.stdout.write(require('node:fs').readFileSync('/proc/self/comm', 'utf8'))"], { encoding: "utf8" }).stdout.trim();
  const nameSelf = nodeName === "node" ? "" : `import { writeFileSync as nameStandIn } from "node:fs";\nnameStandIn("/proc/self/comm", "copilot");\n`;
  writeFileSync(executable, `${nameSelf}import { openSync, mkdirSync, writeFileSync, appendFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
const home = process.env.COPILOT_HOME;
const hold = (id) => { const dir = join(home, "session-state", id); mkdirSync(dir, { recursive: true }); openSync(join(dir, \`inuse.\${process.pid}.hold\`), "w"); };
const lifecycle = process.argv.includes("--lifecycle");
const log = join(home, "logs", \`process-100-\${process.pid}.log\`);
let selected = process.argv[2];
const api = process.argv.includes("--ui-server");
const sockets = new Set();
let apiReject = false, apiRace = false, badActivity = false, apiReads = 0, acknowledgements = 0;
const frame = (value) => { const body = Buffer.from(JSON.stringify(value)); return Buffer.concat([Buffer.from("Content-Length: " + body.length + "\\r\\n\\r\\n"), body]); };
const lifecycleEvent = (type) => frame({ jsonrpc: "2.0", method: "session.lifecycle", params: { type, sessionId: selected } });
if (api) createServer((socket) => {
  sockets.add(socket);
  socket.on("close", () => sockets.delete(socket));
  socket.on("error", (error) => { if (error.code !== "ECONNRESET") throw error; });
  let bytes = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    bytes = Buffer.concat([bytes, chunk]);
    for (;;) {
      const boundary = bytes.indexOf("\\r\\n\\r\\n");
      if (boundary < 0) return;
      const length = Number(bytes.subarray(0, boundary).toString().split(":")[1]);
      if (bytes.length < boundary + 4 + length) return;
      const message = JSON.parse(bytes.subarray(boundary + 4, boundary + 4 + length));
      bytes = bytes.subarray(boundary + 4 + length);
      const activity = message.method === "session.metadata.isProcessing";
      if (activity ? Object.keys(message.params).length !== 1 || message.params.sessionId !== selected
        : !["connect", "session.getForeground"].includes(message.method) || Object.keys(message.params).length !== 0)
        throw new Error("unexpected API write or credentials");
      const response = apiReject ? { error: { code: -32001, message: "Unauthorized" } }
        : { result: activity ? { processing: badActivity ? "unknown" : true } : message.method === "connect" ? { ok: true, protocolVersion: 4 } : { sessionId: selected } };
      const reply = frame({ jsonrpc: "2.0", id: message.id, ...response });
      if (apiRace && message.method === "session.getForeground" && ++apiReads % 2 === 0)
        socket.write(Buffer.concat([reply, lifecycleEvent("session.background"), lifecycleEvent("session.foreground")]));
      else socket.write(reply);
    }
  });
}).listen(0, "127.0.0.1");
mkdirSync(join(home, "logs"), { recursive: true });
openSync(log, "w");
if (lifecycle) appendFileSync(log, new Date().toISOString() + " [INFO] Registering foreground session: " + selected + "\\n");
else if (!process.argv.includes("--no-proof") && !process.argv.includes("--handoff")) hold(selected);
let child;
if (process.argv.includes("--handoff")) {
  if (!process.argv.includes("--initial-unregister")) appendFileSync(log, new Date().toISOString() + " [INFO] Registering foreground session: " + selected + "\\n");
  appendFileSync(log, new Date().toISOString() + " [INFO] Unregistering foreground session: " + selected + "\\n");
  child = spawn(process.execPath, [process.argv[1], selected, "--prefer-version", "1.0.104-3", "--session-id", selected, "--handoff-child"], { stdio: "inherit" });
  process.on("exit", () => child.kill());
}
if (process.argv.includes("--handoff-child")) setInterval(() => {}, 1000);
else {
process.stdin.setEncoding("utf8");
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let at; (at = buffer.indexOf("\\n")) !== -1;) {
    const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
    if (line.startsWith(":api-")) {
      if (line.startsWith(":api-switch ")) {
        for (const socket of sockets) socket.write(lifecycleEvent("session.background"));
        selected = line.slice(12);
        for (const socket of sockets) socket.write(lifecycleEvent("session.foreground"));
      } else if (line === ":api-reject") apiReject = true;
      else if (line === ":api-bad-activity") badActivity = true;
      else if (line === ":api-good-activity") badActivity = false;
      else if (line === ":api-allow") apiReject = false;
      else if (line === ":api-race") apiRace = true;
      else if (line === ":api-stable") apiRace = false;
      else if (line === ":api-drop") { for (const socket of sockets) socket.destroy(); }
      else throw new Error("unknown fixture API command");
      const ack = join(home, \`api-ack-\${process.pid}.json\`);
      writeFileSync(ack + ".tmp", JSON.stringify(++acknowledgements));
      renameSync(ack + ".tmp", ack);
    }
    else if (line.startsWith(":hold ")) hold(line.slice(6));
    else if (line.startsWith(":switch ") && lifecycle) {
      const next = line.slice(8);
      appendFileSync(log, new Date().toISOString() + " [INFO] Unregistering foreground session: " + selected + "\\n");
      appendFileSync(log, new Date().toISOString() + " [INFO] Registering foreground session: " + next + "\\n");
      selected = next;
    }
    else if (line === ":unregister" && lifecycle) appendFileSync(log, new Date().toISOString() + " [INFO] Unregistering foreground session: " + selected + "\\n");
    else if (line.startsWith(":register ") && lifecycle) { selected = line.slice(10); appendFileSync(log, new Date().toISOString() + " [INFO] Registering foreground session: " + selected + "\\n"); }
    else if (line === ":quit") process.exit(0);
    else appendFileSync(join(home, "input.txt"), line + "\\n");
  }
});
}
console.log("fixture ready");`);
  chmodSync(executable, 0o755);
  const created = await workspaceCreate({ cwd: root, label: "herdr-web-ui-test-copilot-api" });
  workspace = created.workspace.workspace_id;
  pane = created.root_pane.pane_id;
  await startFixture(pane, id);
  app = createServer({ hostname: "127.0.0.1", port: 0, token: "", stateDir: join(root, "state"), tailscaleOwner: null });
});

afterAll(async () => {
  app?.stop();
  if (workspace) await workspaceClose(workspace);
  forgetTranscriptState();
  rmSync(root, { recursive: true, force: true });
});

it.skipIf(process.platform !== "linux").each([true, false])(
  "binds a direct Copilot handoff (initialRegistration=%s) only while parent log, child hold and report agree",
  async (initialRegistration) => {
    const handoffId = "12aa83d8-48bc-41f2-a498-7055c5c44a06";
    writeSession(handoffId, fixture(handoffId, "handoff history"));
    const created = await workspaceCreate({ cwd: root, label: "herdr-web-ui-test-copilot-handoff" });
    const current = created.root_pane.pane_id;
    let child = 0, failed = false;
    try {
      await startFixture(current, handoffId, `--resume=${handoffId} --handoff${initialRegistration ? "" : " --initial-unregister"}`);
      const { parent, childPid } = await poll("handoff processes did not join the foreground group", async () => {
        const processes = (await paneProcessInfo(current))?.foreground_processes ?? [];
        const p = processes.find((proc) => proc.argv?.includes("--handoff"))?.pid ?? 0;
        const c = processes.find((proc) => proc.argv?.includes("--handoff-child"))?.pid ?? 0;
        return p && c ? { parent: p, childPid: c } : false;
      }, 10_000);
      child = childPid;
      expect((await readConv(current)).source).toBe("scrollback");
      await reportSession(current, handoffId);
      const info = await paneProcessInfo(current);
      const entries = info?.foreground_processes ?? [];
      const parentProcess = { pid: parent, argv: entries.find((e) => e.pid === parent)!.argv ?? [] };
      const childProcess = { pid: child, argv: entries.find((e) => e.pid === child)!.argv ?? [] };
      const differentHome = join(root, "different-store");
      mkdirSync(join(differentHome, "session-state", handoffId), { recursive: true });
      expect(copilotHandoffSession(parentProcess, childProcess, handoffId, info?.foreground_process_group_id, info?.tty,
        (pid) => pid === child ? [`COPILOT_HOME=${differentHome}`] : processEnviron(pid))).toBeNull();
      const ownership = copilotHandoffSession(parentProcess, childProcess, handoffId, info?.foreground_process_group_id, info?.tty, processEnviron);
      expect({
        owner: ownership?.sessionId,
        parent: copilotProcessSession(processEnviron(parent), parentProcess.argv, parent, "unregistered")?.sessionId,
        child: copilotProcessSession(processEnviron(child), childProcess.argv, child)?.sessionId,
        report: (await sessionSnapshot()).panes.find((p) => p.pane_id === current)?.agent_session?.value,
        source: (await readConv(current)).source,
      }).toEqual({ owner: handoffId, parent: handoffId, child: handoffId, report: handoffId, source: "copilot-transcript" });
      expect((await readConv(current)).turns[0]?.parts[0]?.text).toBe("handoff history");
      const parentLog = join(home, "logs", `process-100-${parent}.log`);
      const group = info?.foreground_process_group_id;
      const tty = info?.tty ?? fs.realpathSync(`/proc/${parent}/fd/0`);
      expect(group).toBeGreaterThan(0);
      expect(tty).toMatch(/^\/dev\//);
      const handoff = () => copilotHandoffSession(parentProcess, childProcess, handoffId, group, tty, processEnviron);
      for (const bad of [
        copilotHandoffSession({ ...parentProcess, argv: ["copilot"] }, childProcess, handoffId, group, tty, processEnviron),
        copilotHandoffSession(parentProcess, { ...childProcess, argv: ["copilot"] }, handoffId, group, tty, processEnviron),
        copilotHandoffSession(childProcess, parentProcess, handoffId, group, tty, processEnviron),
        copilotHandoffSession(parentProcess, childProcess, other, group, tty, processEnviron),
        copilotHandoffSession(parentProcess, childProcess, handoffId, group! + 1, tty, processEnviron),
        copilotHandoffSession(parentProcess, childProcess, handoffId, group, "/dev/null", processEnviron),
      ]) expect(bad).toBeNull();
      const realRead = fs.readFileSync;
      const childStat = `/proc/${child}/stat`;
      const statText = realRead(childStat, "utf8");
      const fields = statText.slice(statText.lastIndexOf(") ") + 2).split(" ");
      fields[1] = "1";
      const changedParent = statText.slice(0, statText.lastIndexOf(") ") + 2) + fields.join(" ");
      const ancestry = spyOn(fs, "readFileSync").mockImplementation(((path: fs.PathOrFileDescriptor, options?: unknown) =>
        path === childStat ? (typeof options === "string" || (options as { encoding?: unknown } | undefined)?.encoding ? changedParent : Buffer.from(changedParent)) : realRead(path, options as never)) as typeof fs.readFileSync);
      try { expect(handoff()).toBeNull(); } finally { ancestry.mockRestore(); }
      expect(handoff()?.sessionId).toBe(handoffId);
      const realBirth = processOwner.readProcessBirth;
      const unavailableStart = spyOn(processOwner, "readProcessBirth").mockImplementation((pid) => pid === parent ? { state: "unknown" } : realBirth(pid));
      try {
        writeFileSync(parentLog, `${new Date().toISOString()} [INFO] Registering foreground session: ${other}\n`);
        expect(copilotProcessSession(processEnviron(parent), parentProcess.argv, parent, "unregistered")).toBeNull();
        expect(handoff()).toBeNull();
      } finally { unavailableStart.mockRestore(); }
      expect(handoff()).toBeNull();
      appendFileSync(parentLog, `${new Date().toISOString()} [INFO] Registering foreground session: ${handoffId}\n${new Date().toISOString()} [INFO] Unregistering foreground session: ${handoffId}\n`);
      expect(handoff()?.sessionId).toBe(handoffId);
      appendFileSync(parentLog, `${new Date().toISOString()} [INFO] Registering foreground session: ${handoffId}\n`);
      expect((await readConv(current)).source).toBe("scrollback");
      appendFileSync(parentLog, `${new Date().toISOString()} [INFO] Unregistering foreground session: ${handoffId}`);
      expect((await readConv(current)).source).toBe("scrollback");
      appendFileSync(parentLog, "\n");
      expect((await readConv(current)).turns[0]?.parts[0]?.text).toBe("handoff history");
      await withWorkspace("herdr-web-ui-test-copilot-handoff-peer", async (peerPane) => {
        await startFixture(peerPane, handoffId);
        await reportSession(peerPane, handoffId, 1);
        await expect(paneConversation(current)).rejects.toMatchObject({ message: "no_session_path", diagnostic: "copilot_peer_conflict", hint: undefined });
        expect((await readConv(current)).source).toBe("scrollback");
      });
      expect((await readConv(current)).turns[0]?.parts[0]?.text).toBe("handoff history");
      process.kill(child, "SIGTERM");
      await poll("lost child ownership did not disable history", async () => (await readConv(current)).source === "scrollback", 4_000);
    } catch (error) { failed = true; throw error; }
    finally {
      const cleanupErrors: string[] = [];
      if (child) try { process.kill(child, "SIGTERM"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") cleanupErrors.push(`child ${child}: ${String(error)}`); }
      try { await workspaceClose(created.workspace.workspace_id); } catch (error) { cleanupErrors.push(`workspace ${created.workspace.workspace_id}: ${String(error)}`); }
      if (cleanupErrors.length > 0) {
        const message = `Copilot handoff cleanup failed: ${cleanupErrors.join("; ")}`;
        if (failed) console.error(message); else throw new Error(message);
      }
    }
  },
  25_000,
);

it.skipIf(process.platform !== "linux")("reads the live API without a report, follows warm switches, and fails closed on API loss or conflicts", async () => {
  const first = "12aa83d8-48bc-41f2-a498-7055c5c44a09";
  const second = "12aa83d8-48bc-41f2-a498-7055c5c44a0a";
  writeSession(first, fixture(first, "API session A") + event("assistant.message", {
    toolRequests: [{ toolCallId: "api-tool", name: "shell", arguments: { command: "fixture" } }],
  }) + event("tool.execution_complete", { toolCallId: "api-tool", success: true, result: { content: "output ".repeat(900) } }));
  writeSession(second, fixture(second, "API session B"));
  const original = fs.readFileSync(file(first), "utf8");
  const commands = new Map<number, number>();
  const atRest = (pid: number) => { const s = fs.readFileSync(`/proc/${pid}/stat`, "utf8"); return s.charAt(s.lastIndexOf(") ") + 2) === "S"; };
  const command = async (target: string, pid: number, text: string) => {
    const expected = (commands.get(pid) ?? 0) + 1;
    await sendText(target, `${text}\n`);
    await poll("isolated API fixture did not acknowledge command and come to rest", () => {
      try { return JSON.parse(fs.readFileSync(join(home, `api-ack-${pid}.json`), "utf8")) === expected && atRest(pid); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return false; }
    }, 4_000, 20);
    commands.set(pid, expected);
  };
  await withWorkspace("herdr-web-ui-test-copilot-foreground-api", async (current) => {
    await startFixture(current, first, "--ui-server --no-proof");
    const pid = await fixtureInFront(current, first);
    if (pid === undefined) throw new Error("isolated API fixture has no foreground process");
    expect(await readCopilotForeground(pid, true)).toMatchObject({ state: "selected", sessionId: first, processing: true });
    expect((await sessionSnapshot()).panes.find((p) => p.pane_id === current)?.agent_session).toBeFalsy();
    const initial = await readConv(current);
    expect([initial.source, initial.turns[0]?.parts[0]?.text]).toEqual(["copilot-transcript", "API session A"]);
    if (initial.cursor === undefined) throw new Error("API fixture conversation has no cursor");
    expect((await readConv(current)).history_id).toBe(initial.history_id);
    const outputRef = initial.turns.flatMap((turn) => turn.parts).find((part) => part.kind === "tool")?.output_ref;
    if (outputRef === undefined) throw new Error("API fixture tool output has no reference");
    expect(await (await fetch(toolUrl(current, outputRef))).text()).toBe("output ".repeat(900));

    await command(current, pid, ":api-bad-activity");
    expect(await readCopilotForeground(pid, true)).toMatchObject({ state: "unavailable", diagnostic: "malformed_rpc" });
    expect((await readConv(current)).history_id).toBe(initial.history_id);
    expect(await (await fetch(toolUrl(current, outputRef))).text()).toBe("output ".repeat(900));
    await command(current, pid, ":api-good-activity");
    await command(current, pid, ":api-reject");
    expect(await readCopilotForeground(pid, true)).toMatchObject({ state: "unavailable", diagnostic: "rpc_rejected" });
    await command(current, pid, ":api-allow");
    expect(await readCopilotForeground(pid, true)).toMatchObject({ state: "selected", sessionId: first, processing: true });
    expect((await readConv(current)).history_id).toBe(initial.history_id);

    await reportSession(current, first);
    await command(current, pid, `:api-switch ${second}`);
    const switched = await readConv(current);
    expect(switched.turns[0]?.parts[0]?.text).toBe("API session B");
    expect(switched.history_id).not.toBe(initial.history_id);
    expect((await fetch(convUrl(current, `&from=${encodeURIComponent(initial.cursor)}`))).status).toBe(409);
    expect((await fetch(toolUrl(current, outputRef))).status).toBe(404);

    await command(current, pid, `:api-switch ${first}`);
    const returned = await readConv(current);
    expect(returned.turns[0]?.parts[0]?.text).toBe("API session A");
    expect(returned.history_id).not.toBe(initial.history_id);
    await command(current, pid, `:api-switch ${second}`);
    await command(current, pid, `:api-switch ${first}`);
    expect((await readConv(current)).history_id).not.toBe(returned.history_id);
    expect((await fetch(toolUrl(current, outputRef))).status).toBe(404);

    await command(current, pid, ":api-race");
    expect((await readCopilotForeground(pid, true)).state).toBe("unavailable");
    expect(await readConv(current)).toEqual({ source: "scrollback", turns: [] });
    await command(current, pid, ":api-stable");
    expect((await readConv(current)).source).toBe("copilot-transcript");

    const realProcessInfo = herdrClient.paneProcessInfo;
    const answers: ("read" | "unread")[] = [];
    let unreadLeft = 1;
    const omoRead = spyOn(omo, "processInfo").mockImplementation(async (paneId) => ({ process_info: await realProcessInfo(paneId) }));
    const unread = spyOn(herdrClient, "paneProcessInfo").mockImplementation(async (paneId, socketPath) => {
      const info = await realProcessInfo(paneId, socketPath);
      if (paneId !== current || info === undefined) return info;
      if (unreadLeft === 0) { answers.push("read"); return info; }
      unreadLeft--; answers.push("unread");
      const front = info.foreground_processes ?? [];
      if (!front.some((entry) => entry.pid === pid)) throw new Error("the stand-in is not in herdr's answer");
      return { ...info, foreground_processes: front.map((entry) => ({ ...entry, argv: null, cmdline: null })) };
    });
    try {
      expect((await readConv(current)).source).toBe("copilot-transcript");
      expect(answers.slice(0, 2)).toEqual(["unread", "read"]);
      answers.length = 0; unreadLeft = 2;
      expect(await readConv(current)).toEqual({ source: "scrollback", turns: [] });
      expect(answers).toEqual(["unread", "unread"]);
    } finally { unread.mockRestore(); omoRead.mockRestore(); }

    expect((await readConv(current)).source).toBe("copilot-transcript");
    await sendText(current, `:hold ${first}\n`);
    await poll("isolated fixture marker did not open", () => copilotProcessSession(processEnviron(pid), ["copilot"], pid)?.sessionId === first, 4_000, 20);
    await command(current, pid, ":api-reject");
    expect(await readConv(current)).toEqual({ source: "scrollback", turns: [] });
    await command(current, pid, ":api-allow");
    const recovered = await readConv(current);
    expect(recovered.source).toBe("copilot-transcript");
    expect(recovered.history_id).not.toBe(returned.history_id);

    await withWorkspace("herdr-web-ui-test-copilot-api-peer", async (peerPane) => {
      await startFixture(peerPane, second, "--ui-server --no-proof");
      const peerPid = await fixtureInFront(peerPane, second);
      if (peerPid === undefined) throw new Error("isolated API peer has no foreground process");
      expect((await readConv(current)).source).toBe("copilot-transcript");
      await command(peerPane, peerPid, `:api-switch ${first}`);
      expect(await readConv(current)).toEqual({ source: "scrollback", turns: [] });
      await command(peerPane, peerPid, `:api-switch ${second}`);
      expect((await readConv(current)).source).toBe("copilot-transcript");
    });

    await command(current, pid, ":api-drop");
    let reconnected = await readConv(current);
    if (reconnected.source === "scrollback") reconnected = await readConv(current);
    expect(reconnected.source).toBe("copilot-transcript");
    expect(reconnected.history_id).not.toBe(recovered.history_id);
    writeFileSync(file(first), fixture(second, "wrong header"));
    expect(await readConv(current)).toEqual({ source: "scrollback", turns: [] });
    rmSync(file(first));
    symlinkSync(file(second), file(first));
    expect(await readConv(current)).toEqual({ source: "scrollback", turns: [] });
    rmSync(file(first));
    writeFileSync(file(first), original);
    expect((await readConv(current)).source).toBe("copilot-transcript");
  });
}, 30_000);

it.skipIf(process.platform !== "linux")("binds only the reported UUID to the foreground process's home and rejects old cursors after a switch", async () => {
  const agentEvents = await recordAgentEvents(pane);
  onTestFinished(() => agentEvents.close());
  const external = await readConv(pane);
  expect([external.source, external.turns, external.history_id]).toEqual(["copilot-transcript", [], `unwritten:${id}`]);
  expect((await readConv(pane)).history_id).toBe(external.history_id);
  expect((await fetch(convUrl(pane, "&from=old-history"))).status).toBe(409);
  writeFileSync(file(id), fixture(id, "session A"));
  expect((await readConv(pane)).source).toBe("scrollback");
  await reportSession(pane, id, 1, "untrusted");
  expect((await readConv(pane)).source).toBe("scrollback");
  await reportSession(pane, id, 2);
  const header = event("session.start", { sessionId: id });
  writeFileSync(file(id), header);
  expect([(await readConv(pane)).source, (await readConv(pane)).turns]).toEqual(["copilot-transcript", []]);
  for (const record of [
    event("user.message", { content: [{ type: "text", text: "unsupported prompt" }] }),
    event("assistant.message", { content: [{ type: "text", text: "unsupported answer" }] }),
    event("assistant.message", { toolRequests: ["unreadable request"] }),
    event("assistant.message", { content: "", toolRequests: { toolCallId: "call", name: "shell" } }),
    "malformed complete record\n",
  ]) {
    writeFileSync(file(id), header + record);
    expect((await readConv(pane)).source).toBe("scrollback");
  }
  writeFileSync(file(id), fixture(id, "session A"));
  const first = await readConv(pane);
  expect([first.source, first.turns[0]?.parts[0]?.text]).toEqual(["copilot-transcript", "session A"]);
  expect(first.history_id).not.toBe(external.history_id);
  appendFileSync(file(id), event("assistant.message", { content: "Checking.", phase: "commentary",
    toolRequests: [{ toolCallId: "call-1", name: "shell", arguments: { command: "pwd" } }], model: "fixture-model" }));
  expect((await readConv(pane)).turns.at(-1)?.parts.at(-1)).toMatchObject({ kind: "tool", output: "" });
  appendFileSync(file(id), event("tool.execution_start", { toolCallId: "call-1", toolName: "shell" })
    + event("tool.execution_complete", { toolCallId: "call-1", success: false, result: { content: "error ".repeat(900) } }));
  const completed = (await readConv(pane)).turns.at(-1)?.parts.at(-1);
  if (completed?.kind !== "tool" || !completed.output_ref) throw new Error("fixture tool output ref missing");
  const completedRef = completed.output_ref;
  expect(completed).toMatchObject({ kind: "tool", error: true });
  expect(completedRef).toMatch(/^cp[0-9a-f]{16}\.call-1@[0-9a-z]+@[0-9a-z]+@[0-9a-f]{32}$/);
  expect((await fetch(toolUrl(pane, "call-1"))).status).toBe(404);
  expect((await fetch(toolUrl(pane, completedRef.slice(0, completedRef.indexOf("@"))))).status).toBe(404);
  expect(await (await fetch(toolUrl(pane, completedRef))).text()).toBe("error ".repeat(900));
  appendFileSync(file(id), event("session.resume", { selectedModel: "fixture-model" }) + event("user.message", { content: "appended" }));
  expect([(await readConv(pane)).history_id, (await readConv(pane)).turns.at(-1)?.parts[0]?.text]).toEqual([first.history_id, "appended"]);

  writeFileSync(file(other), fixture(other, "session B"));
  await withWorkspace("herdr-web-ui-test-copilot-peer", async (peer) => {
    await startFixture(peer, other);
    await reportSession(peer, other, 1);
    expect((await readConv(peer)).turns[0]?.parts[0]?.text).toBe("session B");
    expect((await readConv(pane)).turns[0]?.parts[0]?.text).toBe("session A");
    await withWorkspace("herdr-web-ui-test-copilot-duplicate", async (claimant) => {
      await startFixture(claimant, id);
      await reportSession(claimant, id, 1);
      expect([(await readConv(pane)).source, (await readConv(claimant)).source, (await readConv(peer)).source]).toEqual(["scrollback", "scrollback", "copilot-transcript"]);
    });
    expect((await readConv(pane)).source).toBe("copilot-transcript");
  });

  await sendText(pane, `:hold ${other}\n`);
  await poll("ambiguous native holds did not disable chat", async () => (await readConv(pane)).source === "scrollback", 4_000);
  await reportSession(pane, other, 3);
  expect((await sessionSnapshot()).panes.find((p) => p.pane_id === pane)?.agent_session?.value).toBe(id);
  expect((await readConv(pane)).source).toBe("scrollback");
  expect((await fetch(convUrl(pane, `&from=${encodeURIComponent(first.cursor!)}`))).status).toBe(409);
  expect((await fetch(toolUrl(pane, completedRef))).status).toBe(404);

  const quitting = await fixtureInFront(pane, id);
  if (quitting === undefined) throw new Error(`the stand-in for ${id} is not in front of ${pane}: ${JSON.stringify((await paneProcessInfo(pane))?.foreground_processes)}`);
  const quitAt = performance.now();
  await sendText(pane, ":quit\n");
  const quitState = async () => {
    const label = (await sessionSnapshot()).panes.find((p) => p.pane_id === pane);
    const state = (() => { try { return fs.readFileSync(`/proc/${quitting}/stat`, "utf8").split(") ")[1]?.split(" ")[0] ?? "?"; } catch { return "gone"; } })();
    return JSON.stringify({ pid: quitting, state, front: (await paneProcessInfo(pane))?.foreground_processes?.map((p) => [p.pid, p.argv]), agent: label?.agent, status: label?.agent_status, session: label?.agent_session });
  };
  const recorded = () => `herdr agent events for ${pane}, ms from the quit (later events may not have arrived yet):\n${agentEvents.events.map(({ at, text }) => `${Math.round(at - quitAt)} ${text}`).join("\n") || "none"}`;
  await poll(async () => `isolated fixture did not exit: ${await quitState()}\n${recorded()}\nherdr log:\n${herdrLogTail()}`,
    async () => !(await paneProcessInfo(pane))?.foreground_processes?.some((p) => p.pid === quitting), 10_000);
  const released = await herdrRpc("pane.release_agent", { pane_id: pane, source: "herdr:copilot", agent: "copilot" });
  await poll(async () => `herdr still names the quit stand-in: ${await quitState()}; pane.release_agent answered ${JSON.stringify(released)}\n${recorded()}\nherdr log:\n${herdrLogTail()}`,
    async () => (await sessionSnapshot()).panes.find((p) => p.pane_id === pane)?.agent !== "copilot", 10_000);
  agentEvents.close();
  await startFixture(pane, other);
  await reportSession(pane, other, 4);
  expect((await readConv(pane)).turns[0]?.parts[0]?.text).toBe("session B");
  expect((await fetch(convUrl(pane, `&from=${encodeURIComponent(first.cursor!)}`))).status).toBe(409);
  writeFileSync(file(other), fixture(id, "wrong header"));
  expect((await readConv(pane)).source).toBe("scrollback");
  rmSync(file(other));
  expect((await readConv(pane)).source).toBe("scrollback");
  symlinkSync(file(id), file(other));
  expect((await readConv(pane)).source).toBe("scrollback");
}, 30_000);

it.skipIf(process.platform !== "linux")("retries failed Copilot page reads only while fresh ownership and file generation still agree", async () => {
  const session = "12aa83d8-48bc-41f2-a498-7055c5c44a07";
  const switched = "12aa83d8-48bc-41f2-a498-7055c5c44a08";
  for (const sid of [session, switched]) {
    writeSession(sid, fixture(sid, "retained history") + Array.from({ length: 55 }, (_, i) => event("user.message", { content: `prompt ${i}` })).join(""));
  }
  const realRead = fs.readSync;
  let failingFile = file(session), fail = false, onFailure = () => {};
  const reads = spyOn(fs, "readSync").mockImplementation(((fd: number, buffer: NodeJS.ArrayBufferView, offset?: number | fs.ReadSyncOptions, length?: number, position?: fs.ReadPosition | null) => {
    if (fail && (length ?? 0) > 64 * 1024 && fs.readlinkSync(`/proc/self/fd/${fd}`) === failingFile) {
      fail = false; onFailure();
      throw Object.assign(new Error("synthetic private path must not escape"), { code: "EIO" });
    }
    return typeof offset === "number" ? realRead(fd, buffer, offset, length!, position ?? null) : realRead(fd, buffer, offset);
  }) as typeof fs.readSync);
  const append = () => appendFileSync(failingFile, event("assistant.message", { content: "fixture ".repeat(10_000) }));
  try {
    await withWorkspace("herdr-web-ui-test-copilot-read-retry", async (current) => {
      await startFixture(current, session, "--lifecycle");
      const pid = (await paneProcessInfo(current))?.foreground_processes?.find((p) => p.argv?.includes(executable))?.pid;
      expect(pid).toBeDefined();
      const log = join(home, "logs", `process-100-${pid}.log`);
      const lifecycle = (sid: string, action = "Registering") => appendFileSync(log, `${new Date().toISOString()} [INFO] ${action} foreground session: ${sid}\n`);
      const readCursor = () => poll("Copilot cursor was not ready", async () => {
        const res = await fetch(convUrl(current));
        const body = await res.json() as { cursor?: string; history_id?: string };
        return res.status === 200 && typeof body.cursor === "string" ? body as { cursor: string; history_id: string } : false;
      });
      const initial = await readCursor();
      append(); fail = true;
      const legacy = await fetch(convUrl(current));
      expect([legacy.status, await legacy.json(), fail]).toEqual([200, { source: "scrollback", turns: [] }, false]);
      for (const query of [`&history_id=${encodeURIComponent(initial.history_id)}`, `&from=${encodeURIComponent(initial.cursor)}`, `&before=${encodeURIComponent(initial.cursor)}`]) {
        append(); fail = true;
        const failed = await fetch(convUrl(current, query), { headers: { "if-none-match": '"old-answer"' } });
        expect([failed.status, failed.headers.get("etag"), failed.headers.get("cache-control"), fail]).toEqual([503, null, "no-store", false]);
        expect(await failed.json()).toEqual({ error: { code: "conversation_read_pending", message: "The conversation could not be read; try again shortly." } });
        const recovered = await fetch(convUrl(current));
        expect([recovered.status, (await recovered.json()).history_id]).toEqual([200, initial.history_id]);
      }
      lifecycle(switched);
      failingFile = file(switched);
      append(); fail = true;
      expect([(await fetch(convUrl(current, `&history_id=${encodeURIComponent(initial.history_id)}`))).status, fail]).toEqual([409, false]);
      expect((await readConv(current)).history_id).not.toBe(initial.history_id);
      failingFile = file(session);
      lifecycle(session);
      appendFileSync(file(session), "malformed complete record\n");
      expect((await readConv(current)).source).toBe("scrollback");
      writeFileSync(file(session), fixture(session, "recovered history") + Array.from({ length: 55 }, (_, i) => event("user.message", { content: `recovered prompt ${i}` })).join(""));
      for (const [selectors, mutate] of [
        [["", "from", "before"], () => lifecycle(session, "Unregistering")],
        [["", "from"], () => lifecycle(switched)],
      ] as const) {
        for (const selector of selectors) {
          lifecycle(session);
          const before = await readCursor();
          append(); fail = true; onFailure = mutate;
          const res = await fetch(convUrl(current, selector ? `&${selector}=${encodeURIComponent(before.cursor)}` : ""));
          expect([fail, res.status]).toEqual([false, selector ? 409 : 200]);
          if (!selector) expect(await res.json()).toEqual({ source: "scrollback", turns: [] });
        }
      }
      lifecycle(session);
      await fetch(convUrl(current));
      append(); fail = true; onFailure = () => { rmSync(file(session)); writeFileSync(file(session), fixture(session, "replacement file")); };
      const replaced = await fetch(convUrl(current));
      expect([fail, replaced.status, await replaced.json()]).toEqual([false, 200, { source: "scrollback", turns: [] }]);
      onFailure = () => {};
      const displayed = await readConv(current);
      expect(displayed.history_id).toBeString();
      fs.renameSync(file(session), `${file(session)}.replaced`);
      writeFileSync(file(session), fixture(session, "replaced before the next refresh"));
      append(); fail = true;
      expect([(await fetch(convUrl(current, `&history_id=${encodeURIComponent(displayed.history_id!)}`))).status, fail]).toEqual([409, false]);
      expect((await readConv(current)).history_id).not.toBe(displayed.history_id);
      for (const selector of ["from", "before"]) {
        writeFileSync(file(session), fixture(session, "file removed during the read") + Array.from({ length: 55 }, (_, i) => event("user.message", { content: `prompt ${i}` })).join(""));
        lifecycle(session);
        const before = await readCursor();
        append(); fail = true; onFailure = () => rmSync(file(session));
        const missing = await fetch(convUrl(current, `&${selector}=${encodeURIComponent(before.cursor)}`));
        expect([fail, missing.status, (await missing.json()).error.code]).toEqual([false, 409, "history_changed"]);
      }
    });
  } finally { reads.mockRestore(); }
}, 20_000);

it.skipIf(process.platform !== "linux")("reads a resumed CLI without marker or report and follows foreground switches rather than stale reports", async () => {
  const resumed = "12aa83d8-48bc-41f2-a498-7055c5c44a03";
  const forked = "12aa83d8-48bc-41f2-a498-7055c5c44a04";
  for (const sid of [resumed, forked]) {
    writeSession(sid, fixture(sid, sid) + Array.from({ length: 55 }, () => event("user.message", { content: sid })).join("") + event("assistant.message", {
      toolRequests: [{ toolCallId: `call-${sid}`, name: "shell", arguments: {} }],
    }) + event("tool.execution_complete", { toolCallId: `call-${sid}`, result: { content: `output-${sid} `.repeat(600) } }));
  }
  await withWorkspace("herdr-web-ui-test-copilot-lifecycle", async (current) => {
    await startFixture(current, resumed, `--resume=${resumed} --lifecycle`);
    let lastResponse = "";
    const read = async () => {
      const response = await fetch(convUrl(current));
      const body = await response.json();
      lastResponse = `${response.status} ${JSON.stringify(body)}`;
      return response.status === 200 ? body as ConvPage : null;
    };
    const waitForTranscript = (text: string, previousHistory?: string) =>
      poll(() => `Copilot transcript ${text} was not selected: ${lastResponse}`, async () => {
        const body = await read();
        return body?.source === "copilot-transcript" && body.turns[0]?.parts[0]?.text === text
          && (previousHistory === undefined || body.history_id !== previousHistory) ? body : false;
      });
    const initial = await waitForTranscript(resumed);
    expect(initial.history_id).not.toStartWith("unwritten:");
    const oldCursor = initial.cursor!;
    const oldRef = initial.turns.flatMap((turn) => turn.parts).find((part) => part.output_ref)?.output_ref!;
    expect([oldCursor, oldRef]).toEqual([expect.any(String), expect.any(String)]);
    expect([(await fetch(convUrl(current, `&from=${encodeURIComponent(oldCursor)}`))).status,
      (await fetch(convUrl(current, `&before=${encodeURIComponent(oldCursor)}`))).status,
      (await fetch(toolUrl(current, oldRef))).status]).toEqual([200, 200, 200]);

    await withWorkspace("herdr-web-ui-test-copilot-log-peer", async (peer) => {
      await startFixture(peer, resumed, `--resume=${resumed} --lifecycle`);
      for (const [who, target] of [["the first pane", convUrl(current)], ["the peer", convUrl(peer)]] as const) {
        await poll(`${who} did not fail closed for a shared log`, async () => {
          const res = await fetch(target);
          return res.status === 200 && (await res.json() as { source?: string }).source === "scrollback";
        });
      }
    });

    await waitForTranscript(resumed);
    await reportSession(current, resumed);
    await sendText(current, `:hold ${resumed}\n:hold ${forked}\n:switch ${forked}\n`);
    await waitForTranscript(forked);
    expect((await fetch(convUrl(current, `&from=${encodeURIComponent(initial.cursor ?? initial.history_id!)}`))).status).toBe(409);
    expect((await fetch(toolUrl(current, `call-${resumed}`))).status).toBe(404);
    await sendText(current, `:switch ${resumed}\n`);
    const returned = await waitForTranscript(resumed);
    expect(returned.history_id).not.toBe(initial.history_id);
    expect([(await fetch(convUrl(current, `&from=${encodeURIComponent(oldCursor)}`))).status,
      (await fetch(convUrl(current, `&before=${encodeURIComponent(oldCursor)}`))).status,
      (await fetch(toolUrl(current, oldRef))).status]).toEqual([409, 409, 404]);
    const newRef = returned.turns.flatMap((turn) => turn.parts).find((part) => part.output_ref)?.output_ref!;
    expect(newRef).toBeDefined();
    expect(newRef).not.toBe(oldRef);
    expect([(await fetch(toolUrl(current, newRef))).status, (await fetch(convUrl(current, `&before=${encodeURIComponent(returned.cursor!)}`))).status]).toEqual([200, 200]);

    await sendText(current, `:switch ${forked}\n:switch ${resumed}\n`);
    const unobserved = await waitForTranscript(resumed, returned.history_id);
    expect([(await fetch(convUrl(current, `&before=${encodeURIComponent(returned.cursor!)}`))).status, (await fetch(toolUrl(current, newRef))).status]).toEqual([409, 404]);
    await sendText(current, ":unregister\n");
    await poll(() => `unregistered foreground did not fail closed: ${lastResponse}`, async () => (await read())?.source === "scrollback");
    expect((await fetch(convUrl(current, `&from=${encodeURIComponent(unobserved.cursor!)}`))).status).toBe(409);
    const latestRef = unobserved.turns.flatMap((turn) => turn.parts).find((part) => part.output_ref)?.output_ref!;
    expect(latestRef).toBeDefined();
    expect((await fetch(toolUrl(current, latestRef))).status).toBe(404);
    await sendText(current, `:register ${forked}\n`);
    await waitForTranscript(forked);
  });
}, 15_000);

it.skipIf(process.platform !== "linux")("never mistakes an explicitly resumed launch without current evidence for a fresh empty chat", async () => {
  const resumed = "12aa83d8-48bc-41f2-a498-7055c5c44a05";
  writeSession(resumed, fixture(resumed, "existing history"));
  await withWorkspace("herdr-web-ui-test-copilot-no-proof", async (current) => {
    await startFixture(current, resumed, `--resume=${resumed} --no-proof`);
    expect(await readConv(current)).toEqual({ source: "scrollback", turns: [], hint: "copilot_ui_server" });
    expect((await fetch(convUrl(current, "&from=stale"))).status).toBe(409);
  });
});

it.skipIf(process.platform !== "linux")("shows the pictures a recorded Copilot session interned and serves each from that session only", async () => {
  const pictured = "12aa83d8-48bc-41f2-a498-7055c5c44a07";
  const recorded = fs.readFileSync(new URL("./fixtures/copilot-pictures-1.0.105-events.jsonl", import.meta.url), "utf8");
  const red = "copilot:db47bba5fe6470a832370fa0ca3cbfd9194dd1e36eaa3d67fdd33bea01d4b66a";
  const blue = "copilot:c75fe07b33afb7b182fa53cd500727a7cfa1699443a17d87d053d6536ad65438";
  writeSession(pictured, recorded.replace(/"sessionId":"[0-9a-f-]{36}"/, `"sessionId":"${pictured}"`)
    + event("user.message", { content: "", attachments: [{ type: "blob", mimeType: "image/png", assetId: `sha256:${red.slice(8)}`, byteLength: 140 }] }));
  await withWorkspace("herdr-web-ui-test-copilot-pictures", async (current) => {
    await startFixture(current, pictured);
    await reportSession(current, pictured);
    const page = await readConv(current);
    expect([page.source, page.turns.map((turn) => turn.role)]).toEqual(["copilot-transcript", ["user", "assistant", "user"]]);
    expect(page.turns[0]!.parts.map((part) => part.ref ?? part.kind)).toEqual(["text", red]);
    expect(page.turns[1]!.parts.find((part) => part.kind === "tool")?.images?.map((img) => img.ref)).toEqual([blue]);
    expect(page.turns[2]!.parts).toEqual([{ kind: "image", media_type: "image/png", ref: red }]);
    const image = (ref: string, target = current) => fetch(`http://127.0.0.1:${app.port}/api/pane/conversation/image?${new URLSearchParams({ pane_id: target, ref })}`);
    for (const ref of [red, blue]) {
      const response = await image(ref);
      expect([response.status, response.headers.get("content-type"), response.headers.get("cache-control")]).toEqual([200, "image/png", "private, max-age=86400, immutable"]);
      expect(new Bun.CryptoHasher("sha256").update(new Uint8Array(await response.arrayBuffer())).digest("hex")).toBe(ref.slice(8));
    }
    expect([(await image(`copilot:${"0".repeat(64)}`)).status, (await image(red, pane)).status]).toEqual([404, 404]);
  });
}, 15_000);
