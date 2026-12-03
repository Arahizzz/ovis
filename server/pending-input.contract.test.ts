import { afterAll, afterEach, beforeAll, describe, expect, it, mock, spyOn } from "bun:test";
import { CLAUDE_FOLDED_DRAFT_MESSAGE } from "../shared/submit-outcome.ts";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createServer, TYPED_SETTLE_MS } from "./index.ts";
import * as herdrClient from "./herdr/client.ts";
import { herdrRpc, paneRead, paneScrollInfo, sessionSnapshot } from "./herdr/client.ts";
import { noteSubmitted, parseInteractivePrompt } from "./prompt.ts";
import type { PendingMessage, ServerMessage } from "../shared/protocol.ts";
import * as processStart from "./process-start.ts";
import * as pendingInput from "./pending-input.ts";
import { OmoStatus } from "./omo-status.ts";
import * as claudeStore from "./claude-store.ts";
import * as agentLaunchModule from "./agent-launch.ts";
import * as piModule from "./pi.ts";
import * as codexModule from "./codex.ts";
import { CodexServers } from "./approvals/codex.ts";
import * as codexServer from "./approvals/codex.ts";
import { MachineManager } from "./machines.ts";
import { DeviceStore } from "./devices.ts";
import { DEVICE_COOKIE } from "./auth.ts";

type PendingUpdate = Extract<ServerMessage, { type: "pending-messages" }>;

const root = mkdtempSync(join(tmpdir(), "ovis-pending-"));
const active: Array<{ stop: () => void; sockets: Socket[]; workspace: string }> = [];
let next = 0;
const paste = (text: string) => `\u001b[200~${text}\u001b[201~`;
const rule = "\u2500".repeat(60);
const claudeFooter = "[Haiku 4.5] \u2502 project";
const claudeBox = (input: string, prefix = "  \u273b Cooked for 1s\n", footer = claudeFooter) =>
  `${prefix}${rule}\n${input}\n${rule}\n  ${footer}\n`;
const reportAgent = (pane: string, agent: string, state: string, extra: Record<string, unknown> = {}) =>
  herdrRpc("pane.report_agent", { pane_id: pane, source: "manual", agent, state, ...extra });

const sendText = herdrClient.paneSendText;
const sendKeys = herdrClient.paneSendKeys;
const processInfo = herdrClient.paneProcessInfo;
const failedPiIdentityLookups = new Set<string>();
let connectHold: { rpc: "text" | "keys"; reached: () => void; release: Promise<void> } | null = null;
const holding = async (rpc: "text" | "keys"): Promise<void> => {
  const hold = connectHold;
  if (hold?.rpc !== rpc) return;
  connectHold = null; hold.reached(); await hold.release;
};
const herdrWrites: string[] = [];
const agentPrompt = herdrClient.agentPrompt;
mock.module("./herdr/client.ts", () => ({
  ...herdrClient,
  agentPrompt: async (...args: Parameters<typeof agentPrompt>) => { herdrWrites.push(`prompt ${args[0]}`); return agentPrompt(...args); },
  paneSendText: async (...args: Parameters<typeof sendText>) => { herdrWrites.push(`text ${args[0]}`); if (args[1].startsWith("\u001b[200~")) await holding("text"); return sendText(...args); },
  paneSendKeys: async (...args: Parameters<typeof sendKeys>) => { herdrWrites.push(`keys ${args[0]}`); await holding("keys"); return sendKeys(...args); },
  paneProcessInfo: async (...args: Parameters<typeof processInfo>) => {
    if (failedPiIdentityLookups.has(args[0])) throw new Error("transient process lookup failure");
    return processInfo(...args);
  },
}));
const fakePiTranscripts = new Map<string, string>();
const unavailablePiTranscripts = new Set<string>();
const realPiTranscriptPath = piModule.piTranscriptPath;
mock.module("./pi.ts", () => ({
  ...piModule,
  piTranscriptPath: async (paneId: string, ...args: any[]) => {
    if (unavailablePiTranscripts.has(paneId)) return null;
    const path = fakePiTranscripts.get(paneId);
    return path ? existsSync(path) ? { path } : { unwritten: { id: basename(path, ".jsonl"), path } }
      : realPiTranscriptPath(paneId, ...args as Parameters<typeof realPiTranscriptPath> extends [string, ...infer Rest] ? Rest : never);
  },
}));
const fakeCodexTranscripts = new Map<string, string>();
const realCodexHome = codexModule.paneCodexHomePlaced, realCodexRollout = codexModule.codexOpenRollout, realCodexTranscript = codexModule.codexTranscriptPath;
mock.module("./codex.ts", () => ({
  ...codexModule,
  paneCodexHomePlaced: async (...args: Parameters<typeof realCodexHome>) => fakeCodexTranscripts.has(args[0])
    ? { home: root, placed: true } : realCodexHome(...args),
  codexOpenRollout: async (...args: Parameters<typeof realCodexRollout>) => fakeCodexTranscripts.get(args[0]) ?? realCodexRollout(...args),
  codexTranscriptPath: async (...args: Parameters<typeof realCodexTranscript>) => {
    const path = fakeCodexTranscripts.get(args[0]);
    return path === undefined ? realCodexTranscript(...args) : { path, how: "inferred" as const };
  },
}));
const launches: string[] = [];
const realLaunch = agentLaunchModule.agentLaunch;
let standInLaunch = false;
let standInPid: number | null = null;
let launchHold: { reached: () => void; release: Promise<void> } | null = null;
mock.module("./agent-launch.ts", () => ({
  ...agentLaunchModule,
  agentLaunch: async (...args: Parameters<typeof realLaunch>) => {
    if (!standInLaunch) return realLaunch(...args);
    launches.push(String(args[1].kind));
    const hold = launchHold;
    if (hold) { launchHold = null; hold.reached(); await hold.release; }
    if (standInPid !== null) args[2]?.(standInPid);
    return { agent_started: true as const };
  },
}));
function holdConnect(rpc: "text" | "keys"): { reached: Promise<void>; release: () => void } {
  const reached = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  connectHold = { rpc, reached: reached.resolve, release: done.promise };
  return { reached: reached.promise, release: done.resolve };
}
const approval = "Would you like to run the following command?\n\n$ rm -rf junk\n\n› 1. Yes, proceed (y)\n  2. No, and tell Codex what to do differently (esc)\n\nPress enter to confirm or esc to cancel\n";
const codexSteering = (entry = "send this now") => `• Working (2s • esc to interrupt)\n• Messages to be submitted after next tool call (press esc to interrupt and send immediately)\n  ↳ ${entry}\n› Ask Codex to do anything\n  gpt-6.1 default · /workspace\n`;
const codexCollapsedQueue = "• WAITING\n• Queued follow-up inputs\n  ? 2 questions · 8s\n    alt+↑ to answer\n› \u001b[2mAsk Codex to do anything\u001b[0m\n  gpt-6.1 default · /workspace\n";

function written(done: () => boolean, what: string, ms = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (): boolean => { if (!done()) return false; clearTimeout(timer); watcher.close(); resolve(); return true; };
    const watcher = watch(root, finish);
    const timer = setTimeout(() => { watcher.close(); reject(new Error(what)); }, ms);
    finish();
  });
}

class Socket {
  readonly seen: any[] = [];
  private readonly ws: WebSocket;
  constructor(port: number, path = "/ws", cookie?: string) {
    this.ws = new WebSocket(`ws://localhost:${port}${path}`, (cookie ? { headers: { cookie } } : []) as unknown as string[]);
    this.ws.addEventListener("message", (event) => this.seen.push(JSON.parse(String((event as MessageEvent).data))));
  }
  async wait(predicate: (frame: any) => boolean, from = 0): Promise<any> {
    const deadline = Date.now() + 15_000;
    while (true) {
      const value = this.seen.slice(from).find(predicate);
      if (value) return value;
      if (Date.now() >= deadline) throw new Error(`pending frame timeout: ${JSON.stringify(this.seen.slice(-5))}`);
      await Bun.sleep(25);
    }
  }
  event(predicate: (frame: PendingUpdate) => boolean, from = 0): Promise<PendingUpdate> {
    const found = this.seen.slice(from).find((frame) => frame.type === "pending-messages" && predicate(frame));
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { this.ws.removeEventListener("message", received); reject(new Error("pending event timeout")); }, 15_000);
      const received = (event: MessageEvent) => {
        const frame: ServerMessage = JSON.parse(String(event.data));
        if (frame.type !== "pending-messages" || !predicate(frame)) return;
        clearTimeout(timeout); this.ws.removeEventListener("message", received); resolve(frame);
      };
      this.ws.addEventListener("message", received);
    });
  }
  send(frame: unknown) { this.ws.send(JSON.stringify(frame)); }
  result(id: number, from = 0) { return this.wait((frame) => frame.type === "submit-result" && frame.id === id, from); }
  action(id: number, from = 0) { return this.wait((frame) => frame.type === "pending-result" && frame.id === id, from); }
  submit(id: number, pane: string, text: string, extra: Record<string, unknown> = {}) {
    const from = this.seen.length;
    this.send({ type: "submit", id, pane_id: pane, text, payload: text, ...extra });
    return this.result(id, from);
  }
  pendingAction(id: number, pane: string, pending_id: string, action: string, extra: Record<string, unknown> = {}) {
    const from = this.seen.length;
    this.send({ type: "pending-action", id, pane_id: pane, pending_id, action, ...extra });
    return this.action(id, from);
  }
  async setRole(mode: "observe" | "interact") {
    const from = this.seen.length;
    this.send({ type: "role", mode });
    await this.wait((frame) => frame.type === "role-ack" && frame.mode === mode, from);
  }
  async cycleObserve() { await this.setRole("observe"); await this.setRole("interact"); }
  async ping(id: number) {
    const from = this.seen.length;
    this.send({ type: "ping", id });
    await this.wait((frame) => frame.type === "pong" && frame.id === id, from);
  }
  async connection(): Promise<string> { return (await this.wait((frame) => frame.type === "snapshot")).connection; }
  async attach(pane: string, chat = false, receiptResumeId?: string) {
    await this.wait((frame) => frame.type === "snapshot");
    const from = this.seen.length;
    this.send({ type: "attach", pane_id: pane, cols: 100, rows: 30, ...(chat ? { keep_size: true } : {}), ...(receiptResumeId ? { receipt_resume_id: receiptResumeId } : {}) });
    await this.wait((frame) => frame.type === "input-ready" && frame.pane_id === pane && frame.ready !== false, from);
  }
  close() { this.ws.close(); }
  async disconnect() { await new Promise<void>((resolve) => { this.ws.addEventListener("close", () => resolve(), { once: true }); this.close(); }); }
}

beforeAll(() => {
  writeFileSync(join(root, "record.cjs"), `const fs=require("node:fs");const out=process.argv[2];process.stdin.setRawMode(true);process.stdin.resume();process.stdout.write("\\x1b[?2004h"+(process.argv[3]||"").replace(/\\\\x1b/g,"\\x1b"),()=>fs.writeFileSync(out,""));process.stdin.on("data",c=>fs.appendFileSync(out,JSON.stringify(c.toString("utf8"))+"\\n"));let shown="";setInterval(()=>{const next=fs.readFileSync(process.argv[4],"utf8");if(next!==shown){shown=next;process.stdout.write("\\x1b[2J\\x1b[H"+next);}},20);`);
  for (const name of ["claude", "codex", "omp", "pi", "plain", "node"]) { copyFileSync(process.execPath, join(root, name)); chmodSync(join(root, name), 0o755); }
  mkdirSync(join(root, "launcher"));
  writeFileSync(join(root, "launcher", "claude"), `const{spawn}=require("node:child_process");const[agent,recorder,log,screen,screenFile,replacementLog]=process.argv.slice(2);const run=(args,then)=>spawn(agent,[recorder,...args],{stdio:"inherit"}).on("exit",then);const second=()=>run([replacementLog,"SESSION2",screenFile],()=>process.exit(0));let replaced=false;const first=run([log,screen,screenFile],()=>{if(!replaced)second();});process.on("SIGUSR1",()=>{if(replaced)return;replaced=true;second().once("spawn",()=>first.kill("SIGKILL"));});`);
});
afterEach(async () => {
  for (const item of active.splice(0)) { for (const socket of item.sockets) socket.close(); item.stop(); await herdrRpc("workspace.close", { workspace_id: item.workspace }).catch(() => undefined); }
  fakePiTranscripts.clear();
  fakeCodexTranscripts.clear();
  unavailablePiTranscripts.clear();
  failedPiIdentityLookups.clear();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const readLogBytes = (path: string) =>
  existsSync(path) ? readFileSync(path, "utf8").split("\n").slice(0, -1).filter(Boolean).map((line) => JSON.parse(line) as string).join("") : "";

async function setup(label: string, agent = "claude", screen = "› Message\n", options: Parameters<typeof createServer>[0] = {}, replaceable: boolean | "launcher" = false, piTranscript?: string, ompStarting = false) {
  const id = ++next;
  const created = await herdrRpc<{ workspace: { workspace_id: string }; root_pane: { pane_id: string } }>("workspace.create", { label: `ovis-test-pending-${label}`, cwd: root, focus: false });
  const entry: (typeof active)[number] = { stop: () => {}, sockets: [], workspace: created.workspace.workspace_id }; active.push(entry);
  const pane = created.root_pane.pane_id;
  let piSeq = 1;
  const ompReports = () => herdrRpc("pane.report_agent_session", { pane_id: pane, source: "herdr:omp", agent: "omp", seq: Date.now() * 1000,
    agent_session_path: join(root, `${id}-omp-session.jsonl`), session_start_source: "startup" });
  const log = join(root, `${id}.jsonl`);
  const screenFile = join(root, `${id}.screen`);
  writeFileSync(screenFile, "");
  const command = `'${join(root, agent)}' '${join(root, "record.cjs")}' '${log}' '${screen.replace(/\n/g, "\r\n")}' '${screenFile}'${ompStarting ? ` -e '${join(root, "herdr-omp-agent-state.ts")}'` : agent === "omp" ? " --no-extensions" : ""}`;
  const replacementLog = join(root, `${id}-replacement.jsonl`);
  await herdrRpc("pane.send_text", { pane_id: pane, text: replaceable === "launcher"
    ? `exec '${join(root, "node")}' '${join(root, "launcher", "claude")}' '${join(root, agent)}' '${join(root, "record.cjs")}' '${log}' '${screen.replace(/\n/g, "\r\n")}' '${screenFile}' '${replacementLog}'\n`
    : replaceable
    ? `${command}; exec '${join(root, agent)}' '${join(root, "record.cjs")}' '${replacementLog}' 'SESSION2' '${screenFile}'\n`
    : `exec ${command}\n` });
  const deadline = Date.now() + 10_000;
  while (!existsSync(log)) { if (Date.now() > deadline) throw new Error("recorder did not start"); await Bun.sleep(25); }
  if (agent !== "plain") {
    if (agent === "pi" && piTranscript) {
      fakePiTranscripts.set(pane, piTranscript);
      await reportAgent(pane, agent, "working");
      await herdrRpc("pane.report_agent_session", { pane_id: pane, source: "herdr:pi", agent, seq: piSeq++, agent_session_path: piTranscript, session_start_source: "startup" });
    } else await reportAgent(pane, agent, "working");
  }
  const server = createServer({ ...options, port: 0, stateDir: join(root, `state-${id}`) });
  entry.stop = server.stop;
  await server.statusReady;
  const socket = new Socket(server.port); entry.sockets.push(socket);
  await socket.attach(pane);
  const bytes = () => readLogBytes(log);
  const waitBytes = async (ending: string) => {
    const deadline = Date.now() + 8_000;
    while (!bytes().endsWith(ending)) { if (Date.now() >= deadline) throw new Error(`input timeout: ${JSON.stringify(bytes())}`); await Bun.sleep(25); }
  };
  const state = async (value: string, reader = socket) => {
    const from = reader.seen.length;
    await herdrRpc("pane.report_agent", agent === "pi" && piTranscript
      ? { pane_id: pane, source: "herdr:pi", agent, state: value, seq: piSeq++, agent_session_path: piTranscript }
      : { pane_id: pane, source: "manual", agent, state: value });
    await reader.wait((frame) => frame.type === "pane-status" && frame.pane_id === pane && (value === "idle" || value === "unknown" ? ["idle", "done"].includes(frame.agent_status) : frame.agent_status === value), from);
  };
  const showScreen = async (text: string, ending = text) => {
    const drawn = async () => (await paneRead({ paneId: pane, source: "visible", format: "ansi" })).text;
    const before = await drawn();
    writeFileSync(screenFile, text);
    const deadline = Date.now() + 5_000;
    while (await drawn() === before || !(await paneRead({ paneId: pane, source: "visible", format: "text" })).text.trimEnd().endsWith(ending.trimEnd())) {
      if (Date.now() >= deadline) throw new Error("recorder screen did not update");
      await Bun.sleep(25);
    }
  };
  const queue = async (reqId: number, text: string): Promise<PendingMessage> => {
    const answer = await socket.submit(reqId, pane, text, { payload: "unused\r", delivery: "queue" });
    expect(answer.ok, JSON.stringify(answer)).toBe(true); expect(answer.pending?.request_id).toBe(reqId); return answer.pending;
  };
  const removed = (msgId: string, outcome = "sent", reader = socket, from = 0) => reader.wait((frame) => frame.type === "pending-messages" && frame.pane_id === pane
    && (outcome === "held" ? frame.held?.includes(msgId) : frame.removed?.some((entry: any) => entry.id === msgId && entry.outcome === outcome)), from);
  const waitState = (msgId: string, targetState: string, reader = socket, from = 0) =>
    reader.wait((frame) => frame.type === "pending-messages" && frame.pane_id === pane && frame.messages.some((item: PendingMessage) => item.id === msgId && item.state === targetState), from);
  const settledEvent = (msgId: string, reader = socket) =>
    reader.event((frame) => frame.removed?.some((entry) => entry.id === msgId) === true || frame.messages.some((entry) => entry.id === msgId && (entry.state === "held" || entry.state === "uncertain")));
  const barrier = async (reqId: number, reader = socket, text = "barrier") => {
    expect(await reader.submit(reqId, pane, text, { typed: true })).toMatchObject({ ok: true });
    await waitBytes(`${text}\r`);
  };
  const another = async (attach = true, chat = false) => { const reader = new Socket(server.port); entry.sockets.push(reader); if (attach) await reader.attach(pane, chat); else await reader.wait((frame) => frame.type === "snapshot"); return reader; };
  return { screenFile, pane, port: server.port, server, socket, bytes, waitBytes, state, showScreen, queue, removed, waitState, settledEvent, barrier, another, replacementLog, ompReports };
}

describe("resumable follow-up receipts (#2421)", () => {
  async function withRelayedCodex(
    label: string,
    fn: (ctx: { f: Awaited<ReturnType<typeof setup>>; owner: string; other: string; watcher: string; connect: (resumeId: string, cookie?: string) => Promise<Socket>; assertNoReplay: (rowId: string, resumeId: string, pingId: number) => Promise<void> }) => Promise<void>,
  ) {
    const f = await setup(`remote-codex-${label}`, "codex", "› Message\n", { bridgeToken: "fixture-bridge-token", machines: false });
    const endpoint = MachineManager.prototype.endpoint;
    const remoteId = "receipt-test-remote";
    const remote = spyOn(MachineManager.prototype, "endpoint").mockImplementation(function (this: MachineManager, id: string) {
      return id === remoteId ? { url: `http://127.0.0.1:${f.port}`, token: "fixture-bridge-token" } : endpoint.call(this, id);
    });
    const stateDir = join(root, `remote-receipt-central-${label}`);
    const devices = new DeviceStore(stateDir);
    const pair = (role: "drive" | "watch") => {
      const paired = devices.pair(devices.startPairing().code, "Receipt test device", role)!;
      devices.match(paired.token);
      return `${DEVICE_COOKIE}=${paired.token}`;
    };
    const [owner, other, watcher] = [pair("drive"), pair("drive"), pair("watch")];
    const central = createServer({ port: 0, hostname: "127.0.0.1", token: "fixture-server-token", tailscaleOwner: null, stateDir });
    const sockets: Socket[] = [];
    const connect = async (resumeId: string, cookie = owner) => {
      const socket = new Socket(central.port, `/ws?machine_id=${remoteId}`, cookie); sockets.push(socket);
      await socket.attach(f.pane, true, resumeId);
      return socket;
    };
    const assertNoReplay = async (rowId: string, resumeId: string, pingId: number) => {
      for (const [id, cookie] of [[resumeId, other], [resumeId, watcher], [crypto.randomUUID(), owner]] as const) {
        const stranger = await connect(id, cookie);
        await stranger.ping(pingId);
        expect(stranger.seen.some((frame) => frame.type === "pending-messages" && frame.removed?.some((item: { id: string }) => item.id === rowId))).toBe(false);
        await stranger.disconnect();
      }
    };
    try {
      await f.socket.disconnect();
      await fn({ f, owner, other, watcher, connect, assertNoReplay });
    } finally {
      for (const socket of sockets) socket.close();
      central.stop(); remote.mockRestore();
    }
  }

  it.each(["sent", "discarded"] as const)("recovers a relayed Codex %s receipt without typing again or sharing it with another device", async (outcome) => {
    await withRelayedCodex(`resume-${outcome}`, async ({ f, connect, assertNoReplay }) => {
      const resumeId = crypto.randomUUID(), browser = await connect(resumeId);
      const row = (await browser.submit(983, f.pane, "remote follow-up", { payload: "unused\r", delivery: "queue" })).pending;
      expect(row?.id).toBeString();
      if (outcome === "discarded") expect((await browser.pendingAction(984, f.pane, row.id, "discard")).ok).toBe(true);
      else { await f.state("idle", browser); await f.waitBytes(`${paste(row.text)}\r`); }
      await f.removed(row.id, outcome, browser);
      const bytes = f.bytes(), writes = herdrWrites.slice();
      await browser.disconnect();
      await assertNoReplay(row.id, resumeId, 985);
      const resumed = await connect(resumeId);
      expect((await f.removed(row.id, outcome, resumed)).removed).toContainEqual({ id: row.id, outcome, resumed: true });
      expect(f.bytes()).toBe(bytes);
      expect(herdrWrites).toEqual(writes);
    });
  }, 25_000);

  it("retains a relayed Codex sent receipt for a closed owner after an explicit resend", async () => {
    const close = pendingInput.PendingInputs.prototype.close;
    let rowId: string;
    const ownerClosed = Promise.withResolvers<{ store: pendingInput.PendingInputs<unknown, unknown>; owner: unknown }>();
    let targetPane = "";
    const closing = spyOn(pendingInput.PendingInputs.prototype, "close").mockImplementation(function (this: pendingInput.PendingInputs<unknown, unknown>, owner) {
      const retained = rowId !== undefined && this.get(owner, targetPane, rowId) !== undefined;
      close.call(this, owner);
      if (retained) ownerClosed.resolve({ store: this, owner });
    });
    try {
      await withRelayedCodex("closed-owner", async ({ f, connect, assertNoReplay }) => {
        targetPane = f.pane;
        const resumeId = crypto.randomUUID(), browser = await connect(resumeId);
        const writes = herdrWrites.slice();
        const answer = await browser.submit(986, f.pane, "remote held follow-up", { payload: "unused\r", delivery: "queue" });
        expect(answer.ok).toBe(true);
        const row = answer.pending as PendingMessage;
        expect(row.id).toBeString(); expect(row.state).toBe("queued");
        rowId = row.id;
        await browser.disconnect();
        const retained = await ownerClosed.promise;
        const disconnectedFrames = browser.seen.slice();
        expect(retained.store.list(retained.owner, f.pane)).toContainEqual(expect.objectContaining({ id: row.id, state: "held" }));
        expect(retained.store.outcome(retained.owner, f.pane, row.id)).toBeUndefined();
        expect(f.bytes()).toBe(""); expect(herdrWrites).toEqual(writes);

        const resender = await connect(resumeId);
        await f.state("idle", resender);
        const heldReplay = await f.removed(row.id, "held", resender);
        expect(heldReplay.held).toContain(row.id);
        expect(heldReplay.held_ms?.[row.id]).toBeGreaterThan(0);
        expect(heldReplay.held_ms?.[row.id]).toBeLessThanOrEqual(10 * 60 * 1000);
        expect(heldReplay.held_until?.[row.id]).toBeLessThanOrEqual(Date.now() + 10 * 60 * 1000);
        expect(heldReplay.held_until?.[row.id]).toBeGreaterThan(Date.now());
        await resender.ping(987);
        expect(retained.store.list(retained.owner, f.pane)).toContainEqual(expect.objectContaining({ id: row.id, state: "held" }));
        expect(retained.store.outcome(retained.owner, f.pane, row.id)).toBeUndefined();
        expect(resender.seen.some((frame) => frame.type === "pending-messages" && frame.removed?.some((item: { id: string }) => item.id === row.id))).toBe(false);
        expect(f.bytes()).toBe(""); expect(herdrWrites).toEqual(writes);

        const resent = await resender.submit(988, f.pane, row.text, { payload: paste(row.text), resend_id: row.id });
        expect(resent.ok, JSON.stringify(resent)).toBe(true);
        await f.waitBytes(`${paste(row.text)}\r`);
        expect(f.bytes()).toBe(`${paste(row.text)}\r`);
        expect(herdrWrites.slice(writes.length)).toEqual([`prompt ${f.pane}`]);
        expect(retained.store.outcome(retained.owner, f.pane, row.id)).toBe("sent");
        const deliveredWrites = herdrWrites.slice();
        await resender.disconnect();
        await assertNoReplay(row.id, resumeId, 989);
        const resumed = await connect(resumeId);
        expect((await f.removed(row.id, "sent", resumed)).removed).toContainEqual({ id: row.id, outcome: "sent", resumed: true });
        expect(browser.seen).toEqual(disconnectedFrames);
        expect(f.bytes()).toBe(`${paste(row.text)}\r`);
        expect(herdrWrites).toEqual(deliveredWrites);
      });
    } finally { closing.mockRestore(); }
  }, 25_000);

  it.each(["sent", "discarded", "held"] as const)("replays a Codex follow-up's exact %s receipt to its returning browser without typing again", async (outcome) => {
    const f = await setup(`codex-resume-${outcome}`, "codex");
    const token = crypto.randomUUID();
    await f.socket.attach(f.pane, false, token);
    const row = await f.queue(980, "follow-up");
    if (outcome === "sent") { await f.state("idle"); await f.waitBytes(`${paste(row.text)}\r`); }
    else if (outcome === "discarded") expect((await f.socket.pendingAction(981, f.pane, row.id, "discard")).ok).toBe(true);
    if (outcome !== "held") await f.removed(row.id, outcome);
    const bytes = f.bytes();
    await f.socket.disconnect();
    const resumed = await f.another(false);
    await resumed.attach(f.pane, false, token);
    const replay = await f.removed(row.id, outcome, resumed);
    if (outcome === "held") {
      expect(replay.held).toEqual([row.id]);
      expect(replay.held_ms?.[row.id]).toBeGreaterThan(0);
      expect(replay.held_ms?.[row.id]).toBeLessThanOrEqual(10 * 60 * 1000);
    } else expect(replay.removed).toContainEqual({ id: row.id, outcome, resumed: true });
    expect(f.bytes()).toBe(bytes);
  }, 20_000);

  it("gives no receipt to a browser that attaches with another resume id", async () => {
    const f = await setup("codex-resume-other", "codex");
    await f.socket.attach(f.pane, false, crypto.randomUUID());
    const row = await f.queue(983, "follow-up");
    await f.state("idle"); await f.waitBytes(`${paste(row.text)}\r`); await f.removed(row.id, "sent");
    await f.socket.disconnect();
    const other = await f.another(false);
    await other.attach(f.pane, false, crypto.randomUUID());
    await other.ping(984);
    expect(other.seen.some((frame) => frame.type === "pending-messages" && frame.removed?.some((item: { id: string }) => item.id === row.id))).toBe(false);
  }, 20_000);
});

describe("Ovis-origin Pi transcript receipts", () => {
  const piLine = (id: string, parentId: string | null, role: string, text: string, stamp = Date.now()) => JSON.stringify({
    type: "message", id, parentId, timestamp: new Date().toISOString(), message: { role, content: [{ type: "text", text }], timestamp: stamp },
  }) + "\n";
  const piFile = (name: string) => {
    const path = join(root, `${name}-${crypto.randomUUID()}.jsonl`);
    writeFileSync(path, JSON.stringify({ type: "session", version: 3, id: crypto.randomUUID(), timestamp: new Date().toISOString(), cwd: root }) + "\n" + piLine("a0", null, "assistant", "working"));
    return path;
  };
  async function setupPi(name: string, options: Parameters<typeof createServer>[0] = {}, customPath?: string, watchConv = true) {
    const transcript = customPath ?? piFile(name);
    const f = await setup(name, "pi", "› Message\n", options, false, transcript);
    if (watchConv) f.socket.send({ type: "conversation-watch", pane_id: f.pane, enabled: true });
    const sendImmediate = async (id: number, text: string, reader = f.socket) => {
      const res = await reader.submit(id, f.pane, text, { delivery: "immediate" });
      expect(res.ok).toBe(true);
      return res;
    };
    const waitReceipt = async (predicate: (item: PendingMessage) => boolean, from = 0, reader = f.socket): Promise<PendingMessage> => {
      const frame = await reader.wait((m) => m.type === "pending-messages" && m.pane_id === f.pane && m.messages.some(predicate), from);
      return frame.messages.find(predicate);
    };
    return { ...f, transcript, sendImmediate, waitReceipt };
  }

  it.each(["before disconnect", "after disconnect"] as const)("resumes an exact Pi receipt consumed %s without typing again", async (when) => {
    const f = await setupPi("pi-resume");
    const token = crypto.randomUUID();
    await f.socket.attach(f.pane, false, token);
    f.socket.send({ type: "conversation-watch", pane_id: f.pane, enabled: true });
    await f.sendImmediate(899, "same");
    const receipt = await f.waitReceipt((item) => item.error?.code === "pi_transcript_pending");
    await f.waitBytes(`${paste("same")}\r`);
    const bytes = f.bytes();
    if (when === "before disconnect") { appendFileSync(f.transcript, piLine("ours", "a0", "user", "same")); await f.removed(receipt.id, "consumed"); }
    await f.socket.disconnect();
    if (when === "after disconnect") appendFileSync(f.transcript, piLine("ours", "a0", "user", "same"));
    const resumed = await f.another(false);
    await resumed.attach(f.pane, true, token);
    await f.removed(receipt.id, "consumed", resumed);
    expect(resumed.seen.flatMap((frame) => frame.type === "pending-messages" ? frame.removed ?? [] : []).filter((item: { id: string }) => item.id === receipt.id)).toHaveLength(1);
    expect(f.bytes()).toBe(bytes);
  }, 20_000);

  it("does not confirm a receipt from the same text Pi stamped before Ovis pressed Enter", async () => {
    const f = await setupPi("pi-stamped");
    const typedEarlier = Date.now() - 1000;
    const receipts: PendingMessage[] = [];
    for (const id of [960, 961]) {
      const from = f.socket.seen.length;
      await f.sendImmediate(id, "same");
      receipts.push(await f.waitReceipt((item) => item.request_id === id && item.error?.code === "pi_transcript_pending", from));
    }
    const [first, second] = receipts as [PendingMessage, PendingMessage];
    appendFileSync(f.transcript, piLine("external", "a0", "user", "same", typedEarlier) + piLine("ours-1", "external", "user", "same"));
    const settled = await f.removed(first.id, "consumed");
    expect(settled.removed.map((item: { id: string }) => item.id)).toEqual([first.id]);
    expect(settled.messages.map((item: PendingMessage) => [item.id, item.error?.code])).toEqual([[second.id, "pi_transcript_pending"]]);
    appendFileSync(f.transcript, piLine("ours-2", "ours-1", "user", "same"));
    await f.removed(second.id, "consumed");
  }, 20_000);

  it("settles a receipt as unconfirmed when only an earlier-stamped record has its text", async () => {
    const f = await setupPi("pi-earlier");
    const typedEarlier = Date.now() - 1000;
    await f.sendImmediate(962, "same");
    await f.waitReceipt((item) => item.request_id === 962 && item.error?.code === "pi_transcript_pending");
    const from = f.socket.seen.length;
    appendFileSync(f.transcript, piLine("external", "a0", "user", "same", typedEarlier));
    const settled = await f.socket.wait((frame) => frame.type === "pending-messages" && frame.pane_id === f.pane
      && frame.messages.some((item: PendingMessage) => item.request_id === 962 && item.error?.code === "transcript_unconfirmed"), from);
    expect(settled.removed ?? []).toEqual([]);
  }, 20_000);

  it("binds a production-shaped unwritten filename to its later header UUID", async () => {
    const id = crypto.randomUUID();
    const f = await setupPi("pi-unwritten", {}, join(root, `2026-10-24T01-34-00-000Z_${id}.jsonl`), false);
    await f.sendImmediate(900, "first");
    const receipt = await f.waitReceipt((item) => item.error?.code === "pi_transcript_pending" && item.text === "first");
    writeFileSync(f.transcript, JSON.stringify({ type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd: root }) + "\n" + piLine("u1", null, "user", "first"));
    f.socket.send({ type: "conversation-watch", pane_id: f.pane, enabled: true });
    await f.removed(receipt.id, "consumed");
  }, 20_000);

  it("keeps an automatic follow-up visible after Enter until the bound Pi JSONL user append", async () => {
    const f = await setupPi("pi-follow-up");
    const queued = await f.queue(901, "follow after work");
    const from = f.socket.seen.length;
    await f.state("idle"); await f.waitBytes(`${paste("follow after work")}\r`);
    const receipt = await f.waitReceipt((item) => item.error?.code === "pi_transcript_pending" && item.text === "follow after work", from);
    expect(receipt.id).not.toBe(queued.id);
    expect(f.socket.seen.some((frame) => frame.type === "pending-messages" && frame.removed?.some((item: any) => item.id === receipt.id && item.outcome === "consumed"))).toBe(false);
    appendFileSync(f.transcript, piLine("u1", "a0", "user", "follow after work"));
    await f.removed(receipt.id, "consumed", f.socket, from);
  }, 20_000);

  it("keeps no receipt for a command Pi runs, which it never records as sent", async () => {
    const f = await setupPi("pi-command");
    const from = f.socket.seen.length;
    await f.sendImmediate(905, "/model"); await f.waitBytes(`${paste("/model")}\r`);
    await f.queue(906, "/thinking high"); await f.state("idle"); await f.waitBytes(`${paste("/thinking high")}\r`);
    await f.sendImmediate(908, "!git status"); await f.waitBytes(`${paste("!git status")}\r`);
    await f.sendImmediate(907, "/not-a-pi-command");
    await f.waitReceipt((item) => item.request_id === 907 && item.error?.code === "pi_transcript_pending", from);
    const receipts = f.socket.seen.slice(from).flatMap((frame) => frame.type === "pending-messages" ? frame.messages as PendingMessage[] : []);
    expect(receipts.filter((item) => ["/model", "/thinking high", "!git status"].includes(item.text) && item.error?.code?.includes("transcript"))).toEqual([]);
  }, 20_000);

  it("confirms a receipt queued behind a Pi command once its record lands, each sent once and in order", async () => {
    const f = await setupPi("pi-command-queue");
    const [command, message] = [await f.queue(910, "/model sonnet"), await f.queue(911, "after the switch")];
    const from = f.socket.seen.length;
    await f.state("idle"); await f.removed(command.id, "sent"); await f.waitBytes(`${paste("/model sonnet")}\r`);
    await f.state("working"); await f.state("idle"); await f.removed(message.id, "sent");
    const receipt = await f.waitReceipt((item) => item.text === "after the switch" && item.error?.code === "pi_transcript_pending", from);
    expect(receipt.id).not.toBe(message.id);
    await f.waitBytes(`${paste("after the switch")}\r`);
    expect(f.bytes()).toBe(`${paste("/model sonnet")}\r${paste("after the switch")}\r`);
    const receipts = f.socket.seen.slice(from).flatMap((frame) => frame.type === "pending-messages" ? frame.messages as PendingMessage[] : []);
    expect(receipts.filter((item) => item.text === "/model sonnet" && item.error?.code?.includes("transcript"))).toEqual([]);
    appendFileSync(f.transcript, piLine("u1", "a0", "user", "after the switch"));
    await f.removed(receipt.id, "consumed");
    expect(f.bytes()).toBe(`${paste("/model sonnet")}\r${paste("after the switch")}\r`);
  }, 20_000);

  it("keeps explicit Send now non-resendable while Pi works", async () => {
    const f = await setupPi("pi-send-now");
    const held = (await f.socket.submit(903, f.pane, "steer now", { payload: "unused", delivery: "hold" })).pending as PendingMessage;
    const from = f.socket.seen.length;
    expect((await f.socket.pendingAction(904, f.pane, held.id, "steer")).ok).toBe(true);
    const receipt = await f.waitReceipt((item) => item.error?.code === "pi_transcript_pending" && item.text === "steer now", from);
    expect(await f.socket.pendingAction(905, f.pane, receipt.id, "steer")).toMatchObject({ ok: false, code: "pending_sent" });
    appendFileSync(f.transcript, piLine("u1", "a0", "user", "steer now"));
    await f.removed(receipt.id, "consumed", f.socket, from);
  }, 20_000);

  it("keeps an idle-status immediate send private to its originating connection", async () => {
    const f = await setupPi("pi-compaction");
    await f.state("idle");
    const from = f.socket.seen.length;
    await f.sendImmediate(902, "during compaction");
    const receipt = await f.waitReceipt((item) => item.error?.code === "pi_transcript_pending" && item.text === "during compaction", from);
    const other = await f.another(true, true);
    await other.ping(9903);
    expect(other.seen.some((frame) => frame.type === "pending-messages" && frame.messages.some((item: PendingMessage) => item.id === receipt.id))).toBe(false);
    appendFileSync(f.transcript, piLine("u1", "a0", "user", "during compaction"));
    await f.removed(receipt.id, "consumed");
  }, 20_000);

  it("checks active Pi receipt capacity per connection before typing", async () => {
    const f = await setupPi("pi-capacity", { piReceiptLimit: 1 });
    await f.sendImmediate(910, "owner one");
    const ownerReceipt = await f.waitReceipt((item) => item.text === "owner one");
    const other = await f.another(true, true);
    await f.sendImmediate(911, "other owner", other);
    await f.waitReceipt((item) => item.text === "other owner", 0, other);
    await f.waitBytes(`${paste("other owner")}\r`);
    const before = f.bytes();
    expect(await f.socket.submit(912, f.pane, "over limit", { delivery: "immediate" })).toMatchObject({ ok: false, code: "pending_limit" });
    expect(f.bytes()).toBe(before);

    fakePiTranscripts.set(f.pane, piFile("pi-capacity-replacement"));
    const mismatch = await f.another(true, true);
    await f.waitReceipt((item) => item.text === "owner one" && item.error?.code === "pi_transcript_target_changed");
    await mismatch.ping(9912);
    expect(await f.socket.submit(916, f.pane, "while unavailable", { delivery: "immediate" })).toMatchObject({ ok: true });
    expect((await f.socket.pendingAction(917, f.pane, ownerReceipt.id, "discard")).ok).toBe(true);
    expect(await f.socket.submit(918, f.pane, "after discard", { delivery: "immediate" })).toMatchObject({ ok: false, code: "pending_limit" });
  }, 20_000);

  it("keeps the second identical send pending after only one transcript append", async () => {
    const f = await setupPi("pi-duplicate-reconcile");
    for (const id of [923, 924]) await f.sendImmediate(id, "same");
    const sent = await f.socket.event((frame) => frame.messages.some((item) => item.request_id === 924));
    const [first, second] = [sent.messages.find((item) => item.request_id === 923)!, sent.messages.find((item) => item.request_id === 924)!];
    const consumed = f.socket.event((frame) => frame.removed?.some((item) => item.id === first.id && item.outcome === "consumed") === true);
    appendFileSync(f.transcript, piLine("u1", "a0", "user", "same"));
    await consumed;
    await f.another(true, true);
    expect(await f.socket.pendingAction(925, f.pane, second.id, "steer")).toMatchObject({ ok: false, code: "pending_sent" });
    const secondConsumed = f.socket.event((frame) => frame.removed?.some((item) => item.id === second.id && item.outcome === "consumed") === true);
    appendFileSync(f.transcript, piLine("u2", "u1", "user", "same"));
    await secondConsumed;
  }, 20_000);

  it("releases capacity for confirmation-unavailable receipts", async () => {
    const f = await setupPi("pi-unconfirmed-capacity", { piReceiptLimit: 1 }, join(root, `not-a-production-session-${crypto.randomUUID()}.jsonl`), false);
    await f.sendImmediate(919, "unconfirmed");
    const receipt = await f.waitReceipt((item) => item.error?.code === "transcript_unconfirmed");
    await f.sendImmediate(920, "over unconfirmed");
    expect((await f.socket.pendingAction(921, f.pane, receipt.id, "discard")).ok).toBe(true);
    await f.sendImmediate(922, "after unconfirmed discard");
  }, 20_000);

  it("keeps a receipt pending through transient identity and transcript lookup failures", async () => {
    const f = await setupPi("pi-transient");
    await f.sendImmediate(913, "survive lookup");
    const receipt = await f.waitReceipt((item) => item.text === "survive lookup");
    for (const [faults, pingId] of [[failedPiIdentityLookups, 9913], [unavailablePiTranscripts, 9914]] as const) {
      faults.add(f.pane);
      const barrier = await f.another(true, true);
      await barrier.ping(pingId);
      expect(f.socket.seen.some((frame) => frame.type === "pending-messages" && frame.messages.some((item: PendingMessage) => item.id === receipt.id && item.error?.code === "pi_transcript_target_changed"))).toBe(false);
      faults.delete(f.pane);
    }
    appendFileSync(f.transcript, piLine("u1", "a0", "user", "survive lookup"));
    await f.removed(receipt.id, "consumed");
  }, 20_000);

  it.each([
    ["pi-best-effort", 914, `${"x".repeat(19_994)} @file`, "tracks a maximum-length message whose closing space Pi trims off its file mention"],
    ["pi-facing-text", 915, "inspect @file", "matches Pi's trimmed record after closing a trailing file mention (#2454)"],
  ] as const)("%s: %s", async (label, id, text) => {
    const f = await setupPi(label);
    await f.sendImmediate(id, text);
    const receipt = await f.waitReceipt((item) => item.request_id === id);
    expect(receipt.text).toBe(`${text} `);
    const consumed = f.socket.event((frame) => frame.removed?.some((item) => item.id === receipt.id && item.outcome === "consumed") === true);
    appendFileSync(f.transcript, piLine("u1", "a0", "user", text));
    await consumed;
  }, 20_000);

  it("confirms a message Pi records trimmed, and the send queued behind it (#2454)", async () => {
    const f = await setupPi("pi-trimmed");
    const padded = " \tdictated\tmessage \t";
    await f.sendImmediate(916, padded);
    await f.sendImmediate(917, "next");
    const sent = await f.socket.wait((frame) => frame.type === "pending-messages" && [916, 917].every((id) => frame.messages.some((item: PendingMessage) => item.request_id === id)));
    expect(sent.messages.find((item: PendingMessage) => item.request_id === 916).text).toBe(padded);
    const ids = [916, 917].map((id) => sent.messages.find((item: PendingMessage) => item.request_id === id).id);
    const consumed = new Set<string>();
    const both = f.socket.event((frame) => {
      for (const item of frame.removed ?? []) if (item.outcome === "consumed") consumed.add(item.id);
      return ids.every((id) => consumed.has(id));
    });
    appendFileSync(f.transcript, piLine("u1", "a0", "user", "dictated    message") + piLine("u2", "u1", "user", "next"));
    await both;
  }, 20_000);
});

describe("connection-owned pending input", () => {
  it.each([
    { agent: "omp", text: "/model", expected: "/switch" },
    { agent: "codex", text: "/model", expected: "/model" },
    { agent: "omp", text: "/model x", expected: "/model x" },
    { agent: "claude", text: "see C:\\temp\\", expected: "see C:\\temp\\ " },
    { agent: "codex", text: "see C:\\temp\\", expected: "see C:\\temp\\" },
  ])("delivers queued $text as $expected to $agent", async ({ agent, text, expected }) => {
    const f = await setup("queued-model", agent, "");
    const message = await f.queue(1476, text);
    const delivered = f.socket.event((frame) => frame.removed?.some((entry) => entry.id === message.id && entry.outcome === "sent") === true);
    await f.state("idle");
    await Promise.all([delivered, f.waitBytes("\r")]);
    expect(f.bytes()).toBe(`${paste(expected)}\r`);
  }, 20_000);

  it("sends a queued message to an omp still starting only once omp reports its session, and says meanwhile what it waits for", async () => {
    const f = await setup("omp-starting", "omp", "", {}, false, undefined, true);
    const message = await f.queue(1477, "queued words");
    await f.state("idle");
    await f.socket.event((frame) => frame.messages.some((row) => row.id === message.id && row.state === "queued" && row.waiting === "omp_starting"));
    expect(f.bytes()).toBe("");
    await f.ompReports();
    await f.removed(message.id); await f.waitBytes("\r");
    expect(f.bytes()).toBe(`${paste("queued words")}\r`);
  }, 30_000);

  it("holds a message that waits for a starting omp once the terminal is typed into, and types those keys at once", async () => {
    const f = await setup("omp-starting-typed", "omp", "", {}, false, undefined, true);
    const message = await f.queue(1478, "queued words");
    await f.state("idle");
    await f.socket.event((frame) => frame.messages.some((row) => row.id === message.id && row.waiting === "omp_starting"));
    f.socket.send({ type: "input", pane_id: f.pane, text: "x" });
    await f.waitBytes("x");
    const held = await f.socket.event((frame) => frame.messages.some((row) => row.id === message.id && row.state === "held"));
    expect(held.messages.find((row) => row.id === message.id)).toMatchObject({ state: "held", error: { code: "typed_while_waiting" } });
    await f.ompReports();
    f.socket.send({ type: "input", pane_id: f.pane, text: "z" });
    await f.waitBytes("z");
    expect(f.bytes()).toBe("xz");
    expect(await f.socket.pendingAction(9, f.pane, message.id, "steer")).toMatchObject({ ok: true });
    await f.waitBytes("\r");
    expect(f.bytes()).toBe(`xz${paste("queued words")}\r`);
  }, 30_000);

  it("holds a queued message when a hookless agent process is replaced in the same terminal (regression #540)", async () => {
    const f = await setup("process-replaced", "claude", "SESSION1", {}, true);
    const before = await herdrClient.paneGet(f.pane);
    const process = (await herdrClient.paneProcessInfo(f.pane))?.foreground_processes?.find((entry) => entry.name === "claude");
    if (!process) throw new Error("SESSION1 has no foreground claude process");
    const message = await f.queue(540, "MSG-FOR-SESSION-1");
    expect(before.agent_session ?? null).toBeNull(); expect(f.bytes()).toBe("");
    const started = written(() => existsSync(f.replacementLog), "SESSION2 did not start");
    globalThis.process.kill(process.pid, "SIGKILL");
    await started;
    const after = await herdrClient.paneGet(f.pane);
    const replacement = (await herdrClient.paneProcessInfo(f.pane))?.foreground_processes?.find((entry) => entry.name === "claude");
    expect(after.terminal_id).toBe(before.terminal_id); expect(replacement).toBeDefined(); expect(replacement?.pid).not.toBe(process.pid);
    const settled = f.settledEvent(message.id);
    await f.state("idle");
    expect((await settled).messages).toContainEqual(expect.objectContaining({ id: message.id, state: "held", error: expect.objectContaining({ code: "pending_target_changed" }) }));
    expect(readLogBytes(f.replacementLog)).not.toContain("MSG-FOR-SESSION-1");
  }, 30_000);

  it("holds a queued message when the agent behind a launcher listed before it is replaced (#1545)", async () => {
    const f = await setup("launcher-replaced", "claude", "SESSION1", {}, "launcher");
    const foreground = (await herdrClient.paneProcessInfo(f.pane))?.foreground_processes ?? [];
    const launcher = foreground.find((entry) => entry.argv?.[1] === join(root, "launcher", "claude"));
    const agent = foreground.find((entry) => entry.argv?.[0] === join(root, "claude"));
    if (!launcher || !agent) throw new Error(`SESSION1 has no launcher and agent in front: ${JSON.stringify(foreground)}`);
    expect(foreground.indexOf(launcher)).toBeLessThan(foreground.indexOf(agent));
    const message = await f.queue(1545, "MSG-FOR-SESSION-1");
    const started = written(() => existsSync(f.replacementLog), "SESSION2 did not start");
    globalThis.process.kill(agent.pid, "SIGKILL");
    await started;
    const after = (await herdrClient.paneProcessInfo(f.pane))?.foreground_processes ?? [];
    expect(after.some((entry) => entry.pid === launcher.pid)).toBe(true);
    expect(after.find((entry) => entry.argv?.[0] === join(root, "claude"))?.pid).not.toBe(agent.pid);
    const settled = f.settledEvent(message.id);
    await f.state("idle");
    expect((await settled).messages).toContainEqual(expect.objectContaining({ id: message.id, state: "held", error: expect.objectContaining({ code: "pending_target_changed" }) }));
    expect(readFileSync(f.replacementLog, "utf8")).not.toContain("MSG-FOR-SESSION-1");
  }, 30_000);

  it("delivers to the same hookless process with unchanged pid and birth (control #540)", async () => {
    const f = await setup("same-process");
    const before = (await herdrClient.paneProcessInfo(f.pane))?.foreground_processes?.[0];
    if (!before) throw new Error("No foreground recorder");
    const birth = processStart.processStartedAt(before.pid);
    const message = await f.queue(541, "same process");
    const removed = f.socket.event((frame) => frame.removed?.some((entry) => entry.id === message.id) === true);
    await f.state("idle"); await removed; await f.waitBytes("\r");
    expect((await herdrClient.paneProcessInfo(f.pane))?.foreground_processes?.[0]?.pid).toBe(before.pid);
    const afterBirth = processStart.processStartedAt(before.pid);
    if (globalThis.process.platform === "darwin" && birth !== null && afterBirth !== null) expect(Math.abs(afterBirth - birth)).toBeLessThanOrEqual(1000);
    else expect(afterBirth).toBe(birth);
    expect(f.bytes()).toBe(`${paste("same process")}\r`);
  }, 30_000);

  it.each([[600, true], [1500, false]] as const)("darwin birth drift %dms (delivered=%s, control #540)", async (drift, delivered) => {
    const f = await setup(`darwin-birth-${drift}`);
    const process = (await herdrClient.paneProcessInfo(f.pane))?.foreground_processes?.[0];
    if (!process) throw new Error("No foreground recorder");
    let reading = 100_000;
    const birth = processStart.processStartedAtAsync, compare = pendingInput.samePendingIdentity;
    const startedAt = spyOn(processStart, "processStartedAtAsync").mockImplementation(async (pid) => pid === process.pid ? reading : await birth(pid));
    const platform = spyOn(pendingInput, "samePendingIdentity").mockImplementation((before, after) => compare(before, after, "darwin"));
    try {
      const message = await f.queue(544, `darwin birth ${drift}`);
      reading += drift;
      const settled = f.settledEvent(message.id);
      await f.state("idle");
      const outcome = await settled;
      if (delivered) {
        expect(outcome.removed).toContainEqual({ id: message.id, outcome: "sent" });
        await f.waitBytes("\r"); expect(f.bytes()).toBe(`${paste(message.text)}\r`);
      } else {
        expect(outcome.messages).toContainEqual(expect.objectContaining({ id: message.id, state: "held", error: expect.objectContaining({ code: "pending_target_changed" }) }));
        expect(f.bytes()).toBe("");
      }
    } finally { platform.mockRestore(); startedAt.mockRestore(); }
  }, 30_000);

  it("delivers when an initially unknown native session becomes known (regression #540)", async () => {
    const f = await setup("session-upgrade");
    const message = await f.queue(542, "session became known");
    const snapshot = herdrClient.sessionSnapshot;
    const upgraded = spyOn(herdrClient, "sessionSnapshot").mockImplementation(async (...args) => {
      const current = await snapshot(...args);
      return { ...current, panes: current.panes.map((pane) => pane.pane_id === f.pane
        ? { ...pane, agent_session: { kind: "session_id", source: "cli", value: "now-known", agent: "claude" } } : pane) };
    });
    try {
      const settled = f.settledEvent(message.id);
      await f.state("idle");
      expect((await settled).removed ?? []).toContainEqual({ id: message.id, outcome: "sent" });
      await f.waitBytes("\r"); expect(f.bytes()).toBe(`${paste("session became known")}\r`);
    } finally { upgraded.mockRestore(); }
  }, 30_000);

  it("holds a message when OmO reports a different session on the same process (regression #540)", async () => {
    const f = await setup("omo-session-changed");
    let sessionId = "omo-first";
    const session = spyOn(OmoStatus.prototype, "sessionOf").mockImplementation((paneId) => paneId === f.pane ? { cwd: root, sessionId } : null);
    try {
      const message = await f.queue(543, "for the first omo session");
      sessionId = "omo-second";
      const settled = f.settledEvent(message.id);
      await f.state("idle");
      expect((await settled).messages).toContainEqual(expect.objectContaining({ id: message.id, state: "held", error: expect.objectContaining({ code: "pending_target_changed" }) }));
      expect(f.bytes()).toBe("");
    } finally { session.mockRestore(); }
  }, 30_000);

  it.each([true, false])("hookless Claude PID session cleared=%s (#540)", async (cleared) => {
    const f = await setup(`claude-session-${cleared ? "cleared" : "kept"}`);
    expect((await herdrClient.paneGet(f.pane)).agent_session ?? null).toBeNull();
    let sessionId = "11111111-1111-4111-8111-111111111111";
    const session = spyOn(claudeStore, "claudeForegroundSession").mockImplementation(async (processes) =>
      processes.some((entry) => entry.name === "claude") ? sessionId : null);
    try {
      const message = await f.queue(545, "for the session before clear");
      if (cleared) sessionId = "22222222-2222-4222-8222-222222222222";
      const settled = f.settledEvent(message.id);
      await f.state("idle");
      const outcome = await settled;
      if (cleared) {
        expect(outcome.messages).toContainEqual(expect.objectContaining({ id: message.id, state: "held", error: expect.objectContaining({ code: "pending_target_changed" }) }));
        expect(f.bytes()).toBe("");
      } else {
        expect(outcome.removed).toContainEqual({ id: message.id, outcome: "sent" });
        await f.waitBytes("\r"); expect(f.bytes()).toBe(`${paste(message.text)}\r`);
      }
    } finally { session.mockRestore(); }
  }, 30_000);

  it("leaves a message uncertain, without its Enter, when its hookless Claude session cannot be read after its own paste (#2279)", async () => {
    const f = await setup("claude-session-unread-after-paste");
    const session = spyOn(claudeStore, "claudeForegroundSession").mockImplementation(async (processes) =>
      processes.some((entry) => entry.name === "claude") && !herdrWrites.includes(`text ${f.pane}`) ? "11111111-1111-4111-8111-111111111111" : null);
    try {
      const message = await f.queue(2125, "for the session read before the paste");
      const settled = f.settledEvent(message.id);
      await f.state("idle");
      expect((await settled).messages).toContainEqual(expect.objectContaining({ id: message.id, state: "uncertain", error: expect.objectContaining({ code: "submit_changed" }) }));
      await f.waitBytes(paste(message.text)); expect(f.bytes()).toBe(paste(message.text));
    } finally { session.mockRestore(); }
  }, 30_000);

  it.each([false, true])("regression: two connections share refusal then retry a new attempt once (original first=%s)", async (originalFirst) => {
    const f = await setup("copy-retry", "claude", claudeBox("\u276f occupied draft"));
    let resendId = "retry-copy-id";
    if (originalFirst) {
      const held = await f.socket.submit(0, f.pane, "retry copy", { payload: "unused", delivery: "hold" });
      expect(held.pending?.state).toBe("held");
      resendId = held.pending.id;
    }
    await f.state("idle");
    const other = await f.another();
    const send = (socket: Socket, id: number, generation: number) => originalFirst && socket === f.socket
      ? socket.pendingAction(id, f.pane, resendId, "steer", { resend_generation: generation })
      : socket.submit(id, f.pane, "retry copy", { payload: paste("retry copy"), resend_id: resendId, resend_generation: generation });
    const [r1, r2] = [send(f.socket, 1, 0), send(other, 2, 0)];
    expect(await r1).toMatchObject({ ok: false, code: "input_draft" });
    expect(await r2).toMatchObject({ ok: false, code: "input_draft" });
    let output = "";
    const processed = new Set<object>();
    const drawn = f.socket.wait((frame) => {
      if (frame.type !== "pty-data" || processed.has(frame)) return false;
      processed.add(frame); output += frame.data;
      return output.includes("run the tests");
    }, f.socket.seen.length);
    writeFileSync(f.screenFile, claudeBox("\u276f \u001b[2mrun the tests\u001b[0m", "  \u273b Cooked for 1s\n", `${claudeFooter} `));
    await drawn;
    expect(await send(other, 3, 0)).toMatchObject({ ok: false, code: "input_draft" });
    const [r4, r5] = [send(f.socket, 4, 1), send(other, 5, 1)];
    expect(await r4).toMatchObject({ ok: true });
    expect(await r5).toMatchObject({ ok: true });
    await f.barrier(6, other, "retry-barrier");
    expect(f.bytes().split("retry copy").length - 1).toBe(1);
  }, 30_000);

  it.each([false, true])("regression: shares a held row's send with its saved copy (copy first=%s)", async (copyFirst) => {
    const f = await setup("cross-tab-held");
    const answer = await f.socket.submit(1, f.pane, "held cross tab", { payload: "unused", delivery: "hold" });
    expect(answer.pending?.state).toBe("held");
    await f.state("idle");
    const other = await f.another();
    const copy = () => other.submit(2, f.pane, "held cross tab", { payload: paste("held cross tab"), resend_id: answer.pending.id });
    const original = () => f.socket.pendingAction(3, f.pane, answer.pending.id, "steer");
    let copied: any, orig: any;
    if (copyFirst) { copied = await copy(); orig = await original(); } else { orig = await original(); copied = await copy(); }
    expect(copied).toMatchObject({ ok: true }); expect(copied.typed_now).toBe(copyFirst ? true : undefined);
    expect(orig).toMatchObject({ ok: true });
    await f.barrier(4, other);
    expect(f.bytes().split("held cross tab").length - 1).toBe(1);
  }, 30_000);

  it("reconciles a late Codex completed user item through the production conversation watcher", async () => {
    let clientId: string | undefined;
    const steer = spyOn(CodexServers.prototype, "steerTarget").mockImplementation(() => ({
      threadId: "receipt-session", send: async (_text, id, beforeWrite, writing) => { await beforeWrite(); writing(); clientId = id; return "unknown"; },
    }));
    try {
      const transcript = join(root, "codex-native-receipt.jsonl");
      writeFileSync(transcript, JSON.stringify({ type: "session_meta", timestamp: new Date().toISOString(), payload: { id: "receipt-session", cwd: root } }) + "\n");
      const f = await setup("codex-native-receipt", "codex", "• Working (2s • esc to interrupt)\n› Ask Codex to do anything\n");
      fakeCodexTranscripts.set(f.pane, transcript);
      f.socket.send({ type: "conversation-watch", pane_id: f.pane, enabled: true });
      await f.socket.wait((frame) => frame.type === "conversation-changed" && frame.pane_id === f.pane && !frame.signature.startsWith("unavailable:"));
      const [row, follower] = [await f.queue(1, "the native transcript confirms this message"), await f.queue(2, "later held message")];
      expect(await f.socket.pendingAction(10, f.pane, row.id, "steer")).toMatchObject({ ok: false, code: "submit_changed" });
      appendFileSync(transcript, JSON.stringify({
        type: "event_msg", timestamp: new Date().toISOString(),
        payload: { type: "item_completed", thread_id: "receipt-session", turn_id: "active-turn", item: { type: "UserMessage", id: "accepted-user-item", client_id: clientId, content: [{ type: "text", text: row.text, text_elements: [] }] } },
      }) + "\n");
      const confirmed = await f.removed(row.id, "consumed");
      expect(confirmed.messages).toMatchObject([{ id: follower.id, state: "held" }]);
      expect(confirmed.messages.some((message: PendingMessage) => message.id === row.id)).toBe(false);
      expect(f.bytes()).toBe("");
    } finally { steer.mockRestore(); }
  }, 30_000);

  it("sends a queued Codex message at rest as a turn through the server Ovis started, typing nothing", async () => {
    const turns: string[] = [];
    const status = spyOn(codexServer, "servedStatus").mockReturnValue({ threadId: "t1", context: null, model: null });
    const turn = spyOn(codexServer, "servedTurn").mockImplementation(async (_pane, threadId, input, _id, mayWrite) => {
      if (!mayWrite()) return "unsent";
      turns.push(`${threadId}:${input}`); return { turn: "started", over: Promise.resolve(true) };
    });
    try {
      const f = await setup("codex-queued-turn", "codex");
      const row = await f.queue(1, "follow after work");
      await reportAgent(f.pane, "codex", "idle");
      await f.removed(row.id, "sent");
      expect(turns).toEqual(["t1:follow after work"]); expect(f.bytes()).toBe("");
    } finally { status.mockRestore(); turn.mockRestore(); }
  }, 30_000);

  it("types nothing of a queued Codex message discarded while the server Ovis started was asked", async () => {
    const status = spyOn(codexServer, "servedStatus").mockReturnValue({ threadId: "t1", context: null, model: null });
    const [asked, discarded] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const turn = spyOn(codexServer, "servedTurn").mockImplementation(async (_pane, _threadId, _input, _id, mayWrite) => {
      asked.resolve(); await discarded.promise; return mayWrite() ? { turn: "started", over: Promise.resolve(true) } : "unsent";
    });
    try {
      const f = await setup("codex-queued-turn-discard", "codex");
      const row = await f.queue(1, "discard me");
      await reportAgent(f.pane, "codex", "idle");
      await asked.promise;
      const discardRes = f.socket.pendingAction(10, f.pane, row.id, "discard");
      await f.socket.pendingAction(12, "no-such-pane", row.id, "discard");
      discarded.resolve();
      expect((await discardRes).ok).toBe(true);
      await f.barrier(11);
      expect(f.bytes()).toBe("barrier\r");
    } finally { status.mockRestore(); turn.mockRestore(); }
  }, 30_000);

  it("keeps an explicit terminal Send now uncertain without a send-specific acknowledgement", async () => {
    const status = "Working (5s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close";
    const before = `› earlier input\n\n${status}\n\n› Ask Codex to do anything\n  GPT-6.2-Sol default · /workspace\n  ← for agents · ? for shortcuts\n`;
    const f = await setup("codex-immediate-acceptance", "codex", before);
    const message = await f.queue(1, "send this now");
    const res = f.socket.pendingAction(10, f.pane, message.id, "steer");
    await f.waitBytes("\r");
    await f.showScreen(before.replace(status, `› ${message.text}\n\n${status}`));
    expect(await res).toMatchObject({ ok: false, code: "submit_changed" });
    expect(f.bytes()).toBe(`${paste(message.text)}\r`);
  }, 30_000);

  it("keeps terminal Codex Send now uncertain after a matching panel without a receipt (#4769)", async () => {
    const f = await setup("codex-send-now-panel", "codex"); const message = await f.queue(1, "send this now");
    const res = f.socket.pendingAction(10, f.pane, message.id, "steer");
    await f.waitBytes("\r"); expect(f.bytes()).toBe(`${paste(message.text)}\r`);
    await f.showScreen(codexSteering(message.text));
    expect(await res).toMatchObject({ ok: false, code: "submit_changed" });
    expect((await f.settledEvent(message.id)).messages).toMatchObject([{ id: message.id, state: "uncertain", error: { code: "submit_changed" } }]);
    expect(await f.socket.pendingAction(11, f.pane, message.id, "steer")).toMatchObject({ ok: false, code: "pending_uncertain" });
    await f.waitBytes("\u001b"); expect(f.bytes()).toBe(`${paste(message.text)}\r\u001b`);
  }, 30_000);

  it.each(["lease", "deadline", "status"] as const)("withholds Codex Escape when %s changes while the key RPC connects", async (reason) => {
    const f = await setup(`codex-guard-${reason}`, "codex"); const message = await f.queue(1, "send this now");
    const res = f.socket.pendingAction(10, f.pane, message.id, "steer");
    await f.waitBytes("\r");
    const hold = holdConnect("keys"); await f.showScreen(codexSteering()); await hold.reached;
    if (reason === "lease") await f.socket.cycleObserve();
    else if (reason === "deadline") await Bun.sleep(1_600);
    else await f.state("idle");
    hold.release();
    expect(await res).toMatchObject({ ok: false, code: "submit_changed" });
    expect(f.bytes()).toBe(`${paste("send this now")}\r`);
    if (reason === "lease") expect((await f.waitState(message.id, "uncertain")).messages[0].state).toBe("uncertain");
  }, 30_000);

  it("never interrupts an ordinary queue submit that races from idle into working Codex", async () => {
    const f = await setup("codex-send-race", "codex", "› Message\n", { submitDelayMs: 500 });
    await f.state("idle");
    const res = f.socket.submit(1, f.pane, "ordinary send", { payload: "unused", delivery: "queue" });
    await f.waitBytes("\u001b[201~"); await f.state("working"); await f.showScreen(codexSteering());
    expect(await res).toMatchObject({ ok: true }); await f.waitBytes("\r");
    expect(f.bytes()).toBe(`${paste("ordinary send")}\r`);
  }, 30_000);

  it.each(["approval", "detach"] as const)("does not send Escape when %s happens after the steering Enter", async (kind) => {
    const f = await setup(`codex-${kind}-after-enter`, "codex"); const message = await f.queue(1, "send this now");
    const res = f.socket.pendingAction(10, f.pane, message.id, "steer");
    await f.waitBytes("\r");
    if (kind === "approval") await f.showScreen(approval);
    else f.socket.send({ type: "detach", pane_id: f.pane });
    expect(await res).toMatchObject({ ok: false, code: "submit_changed" });
    expect(f.bytes()).toBe(`${paste("send this now")}\r`);
    if (kind === "approval") expect((await f.waitState(message.id, "uncertain")).messages[0].state).toBe("uncertain");
  }, 30_000);

  it("queues any working agent and advances one message per confirmed turn", async () => {
    const f = await setup("automatic");
    const [first, second] = [await f.queue(1, "한글 👩🏽‍💻\nnext"), await f.queue(2, "second")];
    expect(f.bytes()).toBe("");
    await f.state("idle"); await f.removed(first.id); await f.waitBytes("\r");
    expect(f.bytes()).toBe(`${paste(first.text)}\r`);
    const receipt = f.socket.seen.filter((frame) => frame.type === "pending-messages").at(-1);
    expect(receipt.messages.find((message: PendingMessage) => message.id === second.id)?.state).toBe("queued");
    await f.state("working"); await f.state("idle"); await f.removed(second.id); await f.waitBytes(`${paste("second")}\r`);
    expect(f.bytes()).toBe(`${paste(first.text)}\r${paste("second")}\r`);
  }, 30_000);

  it.each([false, true])("keeps a held message (arriving ready=%s) and sends it only on Send now", async (arrivingReady) => {
    const f = await setup(arrivingReady ? "hold-ready" : "hold");
    if (arrivingReady) await f.state("idle");
    else expect(f.socket.seen.find((frame) => frame.type === "snapshot")?.features).toContain("pending-hold");
    const text = arrivingReady ? "late hold" : "hold me";
    const answer = await f.socket.submit(1, f.pane, text, { payload: "unused\r", delivery: "hold" });
    expect(answer).toMatchObject({ ok: true, pending: { request_id: 1, state: "held" } });
    if (!arrivingReady) { expect(answer.pending.error).toBeUndefined(); await f.state("idle"); }
    await f.barrier(2);
    expect(f.bytes()).toBe("barrier\r");
    expect(await f.socket.pendingAction(10, f.pane, answer.pending.id, "steer")).toMatchObject({ ok: true });
    await f.removed(answer.pending.id); await f.waitBytes(`${paste(text)}\r`);
    expect(f.bytes()).toBe(`barrier\r${paste(text)}\r`);
  }, 30_000);

  it("refuses Send now of a held agent-only message while Codex's collapsed queue blocks it, typing nothing", async () => {
    for (const agentOnly of [true, false]) {
      const f = await setup(`hold-collapsed-${agentOnly}`, "codex");
      const answer = await f.socket.submit(1, f.pane, "> backup.txt\nkeep it", { payload: "unused\r", delivery: "hold", ...(agentOnly ? { agent_only: true } : {}) });
      expect(answer).toMatchObject({ ok: true, pending: { request_id: 1, state: "held" } });
      await f.showScreen(codexCollapsedQueue, "  gpt-6.1 default · /workspace\n"); await f.state("blocked");
      const res = await f.socket.pendingAction(10, f.pane, answer.pending.id, "steer");
      if (agentOnly) { expect(res).toMatchObject({ ok: false, code: "agent_blocked" }); expect(f.bytes()).toBe(""); }
      else expect(f.bytes().startsWith(paste("> backup.txt\nkeep it"))).toBe(true);
    }
  }, 60_000);

  it("keeps a queued agent-only message out of a collapsed Codex queue, its resend agent-only too", async () => {
    const f = await setup("queue-collapsed", "codex");
    await f.showScreen(codexCollapsedQueue, "  gpt-6.1 default · /workspace\n");
    const answer = await f.socket.submit(1, f.pane, "> backup.txt\nkeep it", { payload: "unused\r", delivery: "queue", agent_only: true });
    expect(answer).toMatchObject({ ok: true, pending: { request_id: 1, state: "queued" } });
    await f.state("idle"); await f.barrier(2); expect(f.bytes()).toBe("barrier\r");
    await f.state("blocked");
    expect(await f.socket.submit(3, f.pane, "> backup.txt\nkeep it", { payload: paste("> backup.txt\rkeep it"), resend_id: answer.pending.id, resend_generation: 0 })).toMatchObject({ ok: false, code: "agent_blocked" });
    expect(f.bytes()).toBe("barrier\r");
  }, 60_000);

  it("closes a trailing @file mention with a space before its Enter", async () => {
    const f = await setup("mention");
    const message = await f.queue(1, "look at @/tmp/shot.png");
    await f.state("idle"); await f.removed(message.id); await f.waitBytes("\r");
    expect(f.bytes()).toBe(`${paste("look at @/tmp/shot.png ")}\r`);
  }, 30_000);

  it("promotes a pending message only once and does not send it again after completion", async () => {
    const f = await setup("promote"); const message = await f.queue(1, "steer once");
    expect(await f.socket.pendingAction(10, f.pane, message.id, "steer")).toMatchObject({ ok: true });
    await f.removed(message.id); await f.waitBytes("\r");
    const late = f.socket.seen.length;
    expect(await f.socket.pendingAction(11, f.pane, message.id, "steer")).toMatchObject({ ok: true });
    await f.removed(message.id, "sent", f.socket, late);
    await f.state("idle"); await f.barrier(12);
    expect(f.bytes()).toBe(`${paste("steer once")}\rbarrier\r`);
  }, 30_000);

  it("arbitrates completion racing with a click without duplicate input", async () => {
    const f = await setup("race"); const message = await f.queue(1, "race once");
    const res = f.socket.pendingAction(10, f.pane, message.id, "steer");
    await f.state("idle"); expect(await res).toMatchObject({ ok: true });
    await f.removed(message.id); await f.waitBytes("\r"); expect(f.bytes()).toBe(`${paste("race once")}\r`);
  }, 30_000);

  it("discards pending input without typing and keeps owner receipts private", async () => {
    const f = await setup("discard"); const intruder = await f.another(); const message = await f.queue(1, "discard me");
    expect(await intruder.pendingAction(10, f.pane, message.id, "steer")).toMatchObject({ ok: false, code: "pending_not_found" });
    expect(intruder.seen.filter((frame) => frame.type === "pending-messages")).toEqual([]);
    expect(await f.socket.pendingAction(11, f.pane, message.id, "discard")).toMatchObject({ ok: true });
    await f.removed(message.id, "discarded"); await f.state("idle"); expect(f.bytes()).toBe("");
  }, 30_000);

  it("deduplicates accepted submit ids and rejects different text on the same id", async () => {
    const f = await setup("dedupe"); const message = await f.queue(1, "once");
    expect((await f.socket.submit(1, f.pane, "once", { payload: "unused\r", delivery: "queue" })).pending.id).toBe(message.id);
    expect(await f.socket.submit(1, f.pane, "different", { payload: "unused\r", delivery: "queue" })).toMatchObject({ ok: false, code: "invalid_submit_id" });
    await f.state("idle"); await f.removed(message.id); await f.waitBytes("\r"); expect(f.bytes()).toBe(`${paste("once")}\r`);
    const completed = f.socket.seen.length;
    expect((await f.socket.submit(1, f.pane, "once", { payload: "unused\r", delivery: "queue" })).pending).toBeUndefined();
    await f.removed(message.id, "sent", f.socket, completed);
  }, 30_000);

  it("holds on observe mode and requires a fresh explicit steer after interact resumes", async () => {
    const f = await setup("observe"); const message = await f.queue(1, "held");
    await f.socket.setRole("observe");
    await f.waitState(message.id, "held");
    expect(await f.socket.pendingAction(10, f.pane, message.id, "steer")).toMatchObject({ ok: false, code: "read_only" });
    await f.state("idle"); expect(f.bytes()).toBe("");
    await f.socket.setRole("interact");
    expect(await f.socket.pendingAction(11, f.pane, message.id, "steer")).toMatchObject({ ok: true });
    await f.waitBytes("\r"); expect(f.bytes()).toBe(`${paste("held")}\r`);
  }, 30_000);

  it("does not auto-send or replay a closed connection's pending input", async () => {
    const f = await setup("disconnect"); const keeper = await f.another(); const message = await f.queue(1, "never replay");
    await f.socket.disconnect(); await f.state("idle", keeper);
    await f.barrier(20, keeper); expect(f.bytes()).toBe("barrier\r");
    expect(await keeper.pendingAction(21, f.pane, message.id, "steer")).toMatchObject({ ok: false, code: "pending_not_found" });
  }, 30_000);

  it("cancels the committing key when a sender closes after its paste", async () => {
    const f = await setup("partial", "claude", "› Message\n", { submitDelayMs: 750 }); const keeper = await f.another(); const message = await f.queue(1, "partial");
    f.socket.send({ type: "pending-action", id: 10, pane_id: f.pane, pending_id: message.id, action: "steer" });
    await f.waitBytes("\u001b[201~"); await f.socket.disconnect();
    await f.barrier(20, keeper); expect(f.bytes()).toBe(`${paste("partial")}barrier\r`);
  }, 30_000);

  it("rejects a real menu, malformed delivery and terminal-mode queue before typing", async () => {
    const f = await setup("menu", "codex", approval);
    expect(await f.socket.submit(1, f.pane, "no", { delivery: "queue" })).toMatchObject({ ok: false, code: "agent_blocked" });
    for (const [id, delivery, typed] of [[2, "bad", false], [3, "queue", true]] as const) {
      expect(await f.socket.submit(id, f.pane, "no", { delivery, typed })).toMatchObject({ ok: false, code: "invalid_delivery" });
    }
    expect(f.bytes()).toBe("");
  }, 30_000);

  it("uses a collector-confirmed Codex finish even when its raw status is unknown", async () => {
    const f = await setup("codex-finish", "codex"); const message = await f.queue(1, "after finish");
    await f.state("unknown"); await f.removed(message.id); await f.waitBytes("\r"); expect(f.bytes()).toBe(`${paste("after finish")}\r`);
  }, 30_000);

  it("falls back to immediate Enter when a queued request arrives after the agent became ready", async () => {
    const f = await setup("ready-race"); await f.state("idle");
    const res = await f.socket.submit(1, f.pane, "ready now", { payload: "unused", delivery: "queue" });
    expect(res).toMatchObject({ ok: true }); expect(res.pending).toBeUndefined();
    await f.waitBytes("\r"); expect(f.bytes()).toBe(`${paste("ready now")}\r`);
    expect(f.socket.seen.some((frame) => frame.type === "pending-messages")).toBe(false);
  }, 30_000);

  it("refuses a queue request when no agent is in front, and types nothing into the program there", async () => {
    const f = await setup("no-agent", "plain");
    expect((await sessionSnapshot()).panes.find((pane) => pane.pane_id === f.pane)?.agent ?? null).toBeNull();
    expect(await f.socket.submit(1, f.pane, "for the agent", { payload: "unused", delivery: "queue" })).toMatchObject({ ok: false, code: "agent_not_ready" });
    expect(f.bytes()).toBe(""); expect(f.socket.seen.some((frame) => frame.type === "pending-messages")).toBe(false);
  }, 30_000);

  it("keeps a request that finds the agent ready behind the messages already waiting", async () => {
    const f = await setup("ready-behind", "claude", "› Message\n", { pendingStartTimeoutMs: 20_000 });
    const [first, second] = [await f.queue(1, "first"), await f.queue(2, "second")];
    await f.state("idle"); await f.removed(first.id); await f.waitBytes("\r");
    const third = await f.queue(3, "third");
    expect(f.bytes()).toBe(`${paste("first")}\r`);
    await f.state("working"); await f.state("idle"); await f.removed(second.id);
    await f.state("working"); await f.state("idle"); await f.removed(third.id); await f.waitBytes(`${paste("third")}\r`);
    expect(f.bytes()).toBe(`${paste("first")}\r${paste("second")}\r${paste("third")}\r`);
  }, 30_000);

  it("waits behind a message Claude Code holds for its invisible characters, with no hint left on screen", async () => {
    const f = await setup("held");
    await f.queue(1, "first\u200bmessage");
    await f.state("idle"); await f.waitBytes(`${paste("first\u200bmessage")}\r`);
    await f.state("working");
    await f.showScreen(claudeBox("\u276f firstmessage"), claudeFooter);
    const before = f.bytes();
    expect(await f.socket.submit(2, f.pane, "second", { payload: "unused\r", delivery: "queue" })).toMatchObject({ ok: false, code: "agent_blocked" });
    await f.state("idle");
    await Bun.sleep(500);
    expect(f.bytes()).toBe(before);
  }, 30_000);

  it("queues past Claude's hint left over an empty box that shows its grey suggestion", async () => {
    const f = await setup("held-grey");
    const hint = `${" ".repeat(20)}Removed 1 invisible character \u00b7 review and press Enter to send\n`;
    await f.showScreen(claudeBox("\u276f \u001b[0m\u001b[2mrun the tests\u001b[0m", hint), claudeFooter);
    await f.queue(1, "next message");
    await f.showScreen(claudeBox("\u276f run the tests", hint, `${claudeFooter} `), `${claudeFooter} `);
    expect(await f.socket.submit(2, f.pane, "another", { payload: "unused\r", delivery: "queue" })).toMatchObject({ ok: false, code: "agent_blocked" });
  }, 30_000);

  it("sends the same words again after a held message was dealt with: its own paste is no held message", async () => {
    const f = await setup("held-again", "claude", "› Message\n", { submitDelayMs: 3_000 });
    const first = await f.queue(1, "same\u200bmessage");
    await f.state("idle"); await f.removed(first.id); await f.waitBytes(`${paste("same\u200bmessage")}\r`);
    await f.state("working");
    const second = await f.queue(2, "samemessage");
    await f.state("idle"); await f.waitBytes(paste("samemessage"));
    await f.showScreen(claudeBox("\u276f samemessage"), claudeFooter);
    await f.removed(second.id); await f.waitBytes(`${paste("samemessage")}\r`);
  }, 30_000);

  it("sends its own paste under Claude's hint left from the message before", async () => {
    const f = await setup("held-hint-left", "claude", "\u203a Message\n", { submitDelayMs: 3_000 });
    const hint = `${" ".repeat(20)}Removed 1 invisible character \u00b7 review and press Enter to send\n`;
    await f.showScreen(claudeBox("\u276f", hint), claudeFooter);
    const message = await f.queue(1, "next message");
    await f.state("idle"); await f.waitBytes(paste("next message"));
    await f.showScreen(claudeBox("\u276f next message", hint, `${claudeFooter} `), `${claudeFooter} `);
    await f.removed(message.id); await f.waitBytes(`${paste("next message")}\r`);
  }, 30_000);

  it.each([
    ["draft", "claude", claudeBox("\u276f half a thought typed in the terminal"), claudeFooter, claudeBox("\u276f \u001b[2mrun the tests\u001b[0m", "  \u273b Cooked for 1s\n", `${claudeFooter} `), `${claudeFooter} `],
    ["codex-draft", "codex", "\u203a half a thought typed in the terminal\n\n\u001b[2m  GPT-6.1-Sol default \u00b7 ~/project\u001b[0m\n", "  GPT-6.1-Sol default \u00b7 ~/project", "\u203a \u001b[2mAsk Codex to do anything\u001b[0m\n\n  GPT-6.1-Sol default \u00b7 ~/project \n", "  GPT-6.1-Sol default \u00b7 ~/project "],
  ] as const)("holds a queued message rather than pasting it over text typed in %s's input (%s)", async (label, agent, draftScreen, draftEnd, emptyScreen, emptyEnd) => {
    const f = await setup(label, agent);
    await f.showScreen(draftScreen, draftEnd);
    const message = await f.queue(1, "queued message");
    await f.state("idle");
    const held = await f.waitState(message.id, "held");
    expect(held.messages.find((item: PendingMessage) => item.id === message.id).error.code).toBe("input_draft");
    expect(f.bytes()).toBe("");
    await f.showScreen(emptyScreen, emptyEnd);
    expect(await f.socket.pendingAction(10, f.pane, message.id, "steer")).toMatchObject({ ok: true });
    await f.removed(message.id); await f.waitBytes(`${paste("queued message")}\r`);
  }, 30_000);

  it("refuses a queued message over a folded paste in Claude's box with nothing to send anyway over (#3563)", async () => {
    const f = await setup("folded");
    await f.showScreen(claudeBox("\u276f [Pasted text #1 +12 lines]", ""), claudeFooter);
    await f.state("idle");
    const refused = await f.socket.submit(2, f.pane, "then reply PONG", { payload: "unused\r", delivery: "queue" });
    expect(refused).toMatchObject({ ok: false, code: "input_draft", message: CLAUDE_FOLDED_DRAFT_MESSAGE });
    expect(refused.box).toBeUndefined(); expect(f.bytes()).toBe("");
  }, 30_000);

  it.each([false, true])("does not clear a stopped chat message Claude put back in its box (arriving idle=%s)", async (arrivingIdle) => {
    const f = await setup(arrivingIdle ? "restored-idle" : "restored");
    const sent = await f.queue(1, "write a story about a gardener");
    await f.state("idle"); await f.removed(sent.id); await f.waitBytes(`${paste("write a story about a gardener")}\r`);
    await f.state("working");
    const message = arrivingIdle ? null : await f.queue(2, "then reply PONG");
    await f.showScreen(claudeBox("\u276f write a story about a gardener"), claudeFooter);
    const before = f.bytes();
    await f.state("idle");
    if (arrivingIdle) {
      expect(await f.socket.submit(2, f.pane, "then reply PONG", { payload: "unused\r", delivery: "queue" })).toMatchObject({ ok: false, code: "input_draft", draft: "write a story about a gardener" });
    } else {
      const held = await f.waitState(message!.id, "held");
      expect(held.messages.find((item: PendingMessage) => item.id === message!.id).error.code).toBe("input_draft");
    }
    expect(f.bytes()).toBe(before);
  }, 30_000);

  it("marks a queued send typed at once as typed now, and never its replay or a discarded row's", async () => {
    const f = await setup("typed-now");
    await f.state("idle");
    const asked = Date.now();
    const fresh = await f.socket.submit(1, f.pane, "typed at once", { payload: "unused\r", delivery: "queue" });
    expect(fresh).toMatchObject({ ok: true, typed_now: true }); expect(fresh.pending).toBeUndefined();
    expect(Date.parse(fresh.sending_at)).toBeGreaterThanOrEqual(asked);
    expect(Date.parse(fresh.sending_at)).toBeLessThanOrEqual(Date.now());
    await f.waitBytes(`${paste("typed at once")}\r`);
    const bytes = f.bytes();
    const replay = await f.socket.submit(1, f.pane, "typed at once", { payload: "unused\r", delivery: "queue" });
    expect(replay.ok).toBe(true); expect(replay.typed_now).toBeUndefined(); expect(replay.sending_at).toBeUndefined();
    expect(f.bytes()).toBe(bytes);
    await f.state("working");
    const row = await f.queue(2, "discarded follow-up");
    expect((await f.socket.pendingAction(3, f.pane, row.id, "discard")).ok).toBe(true);
    await f.removed(row.id, "discarded");
    const discarded = await f.socket.submit(2, f.pane, "discarded follow-up", { payload: "unused\r", delivery: "queue" });
    expect(discarded.ok).toBe(true); expect(discarded.pending).toBeUndefined(); expect(discarded.typed_now).toBeUndefined(); expect(discarded.sending_at).toBeUndefined();
    expect(f.bytes()).toBe(bytes);
  }, 30_000);

  it("stamps an immediate send's result with the PC's clock before it typed", async () => {
    const f = await setup("immediate-stamp");
    await f.state("idle");
    const asked = Date.now();
    const answer = await f.socket.submit(1, f.pane, "sent at once", { payload: paste("sent at once") });
    expect(answer.ok).toBe(true);
    expect(Date.parse(answer.sending_at)).toBeGreaterThanOrEqual(asked);
    expect(Date.parse(answer.sending_at)).toBeLessThanOrEqual(Date.now());
    await f.waitBytes(`${paste("sent at once")}\r`);
  }, 30_000);

  it("takes no colors from a scrolled viewport: an older grey box with the typed words holds the message", async () => {
    const f = await setup("draft-scrolled");
    const filler = Array.from({ length: 40 }, (_, i) => `  output line ${i + 1}`).join("\n");
    await f.showScreen(`${claudeBox("\u276f \u001b[2mrun the tests\u001b[0m", "", "[Haiku 4.5] older")}${filler}\n${claudeBox("\u276f run the tests", "")}`, claudeFooter);
    const message = await f.queue(1, "queued message");
    const top = (await paneScrollInfo(f.pane))!.max_offset_from_bottom;
    expect(top).toBeGreaterThan(0);
    await herdrRpc("pane.scroll", { pane_id: f.pane, offset_from_bottom: top });
    expect((await paneRead({ paneId: f.pane, source: "visible", format: "text" })).text).toContain("[Haiku 4.5] older");
    await f.state("idle");
    expect((await f.waitState(message.id, "held")).messages.find((item: PendingMessage) => item.id === message.id).error.code).toBe("input_draft");
    expect(f.bytes()).toBe("");
  }, 30_000);

  it("sends over Claude's grey suggestion while the viewport is scrolled into the history", async () => {
    const f = await setup("grey-scrolled");
    const from = f.socket.seen.length;
    f.socket.send({ type: "attach", pane_id: f.pane, cols: 120, rows: 30 });
    await f.socket.wait((frame) => frame.type === "input-ready" && frame.pane_id === f.pane && frame.ready !== false, from);
    const recorded = readFileSync(join(import.meta.dir, "fixtures", "claude-suggestion-2.1.311-119.ansi"), "utf8");
    const filler = Array.from({ length: 60 }, (_, i) => `  output line ${i + 1}`).join("\n");
    await f.showScreen(`${filler}\n${recorded}`, "Restart to update");
    await f.state("idle");
    const top = (await paneScrollInfo(f.pane))!.max_offset_from_bottom;
    expect(top).toBeGreaterThan(0);
    await herdrRpc("pane.scroll", { pane_id: f.pane, offset_from_bottom: top });
    expect((await paneRead({ paneId: f.pane, source: "visible", format: "text" })).text).not.toContain("do it");
    expect(await f.socket.submit(1, f.pane, "next message")).toMatchObject({ ok: true });
    await f.waitBytes(`${paste("next message")}\r`);
    expect(f.bytes()).toBe(`${paste("next message")}\r`);
  }, 30_000);

  it("answers `restored` from the live box only: an older box in a scrolled viewport is no restored copy", async () => {
    const f = await setup("restored-scrolled");
    const filler = Array.from({ length: 40 }, (_, i) => `  output line ${i + 1}`).join("\n");
    const restored = async () => (await (await fetch(`http://localhost:${f.port}/api/pane/prompt?pane_id=${encodeURIComponent(f.pane)}`)).json() as { restored: string | null }).restored;
    noteSubmitted(f.pane, "run the tests");
    await f.state("idle");
    await f.showScreen(`${claudeBox("\u276f run the tests", "", "[Haiku 4.5] older")}${filler}\n${claudeBox("\u276f\u00a0", "")}`, claudeFooter);
    await herdrRpc("pane.scroll", { pane_id: f.pane, offset_from_bottom: (await paneScrollInfo(f.pane))!.max_offset_from_bottom });
    expect((await paneRead({ paneId: f.pane, source: "visible", format: "text" })).text).toContain("[Haiku 4.5] older");
    expect(await restored()).toBeNull();
    await herdrRpc("pane.scroll", { pane_id: f.pane, offset_from_bottom: 0 });
    await f.showScreen(claudeBox("\u276f run the tests", ""), claudeFooter);
    expect(await restored()).toBe("run the tests");
  }, 30_000);

  it("reads the pane's live screen: a menu drawn below a scrolled viewport still stops Send now", async () => {
    const f = await setup("scrolled", "codex"); const message = await f.queue(1, "after the menu");
    await f.showScreen(`${Array.from({ length: 150 }, (_, i) => `line ${i + 1}`).join("\n")}\n${approval}`, approval);
    const { pane: { scroll } } = await herdrRpc<{ pane: { scroll: { offset_from_bottom: number; viewport_rows: number } } }>("pane.scroll", { pane_id: f.pane, offset_from_bottom: 60 });
    expect(scroll.offset_from_bottom).toBeGreaterThanOrEqual(scroll.viewport_rows);
    expect((await paneRead({ paneId: f.pane, source: "visible", format: "text" })).text).not.toContain("Would you like");
    expect(await f.socket.pendingAction(2, f.pane, message.id, "steer")).toMatchObject({ ok: false, code: "agent_blocked" });
    expect(f.bytes()).toBe("");
  }, 30_000);

  it("leaves a model list no reader could read alone, where Enter would save a default", async () => {
    const f = await setup("model-list"); const message = await f.queue(1, "after the list");
    const list = ["❯ /model", "", "  Select model", "  Switch between Claude models. Your pick becomes the default for new sessions.", "",
      "    1.  Default (recommended)  Opus 5.5 with 1M context", "  ❯ 2.  Opus", "        4.7                    Best for everyday, complex tasks", "",
      "  ◐ Medium effort (default) ←/→ to adjust", "", "  Enter to set as default · s to use this session only · Esc to cancel", ""].join("\n");
    expect(parseInteractivePrompt("claude", list)).toBeNull();
    await f.showScreen(list);
    expect(await f.socket.pendingAction(2, f.pane, message.id, "steer")).toMatchObject({ ok: false, code: "agent_blocked" });
    await f.showScreen(list.replace("  Enter to set as default · s to use this session only · Esc to cancel\n", "  Enter to set as default · s to use this session only · Esc to\n  cancel\n──────────── Session name ─\n"));
    expect(await f.socket.pendingAction(3, f.pane, message.id, "steer")).toMatchObject({ ok: false, code: "agent_blocked" });
    expect(f.bytes()).toBe("");
  }, 30_000);

  it("does not take a model list's hint above later output for an open list", async () => {
    const f = await setup("stale-list"); const message = await f.queue(1, "after the old list");
    await f.showScreen("  Enter to set as default · s to use this session only · Esc to cancel\nSome later output\n› Message\n");
    expect(await f.socket.pendingAction(2, f.pane, message.id, "steer")).toMatchObject({ ok: true });
    await f.waitBytes("\r"); expect(f.bytes()).toBe(`${paste("after the old list")}\r`);
  }, 30_000);

  it("supports pending input on a mirrored attachment without a PTY sidecar", async () => {
    const f = await setup("mirror", "claude", "› Message\n", { terminalAttach: false });
    const message = await f.queue(1, "mirror 한글\nnext"); expect(f.bytes()).toBe("");
    await reportAgent(f.pane, "claude", "idle");
    await f.removed(message.id); await f.waitBytes("\r"); expect(f.bytes()).toBe(`${paste(message.text)}\r`);
  }, 30_000);

  it("rejects unattached owners and paste-control injection without accepting input", async () => {
    const f = await setup("input-guard"); const other = await f.another(false);
    expect(await other.submit(1, f.pane, "not attached", { delivery: "queue" })).toMatchObject({ ok: false, code: "input_not_ready" });
    expect(await f.socket.submit(2, f.pane, "escape\u001b[201~\r", { payload: "unused", delivery: "queue" })).toMatchObject({ ok: false, code: "invalid_submit_text" });
    expect(f.bytes()).toBe(""); expect(f.socket.seen.some((frame) => frame.type === "pending-messages")).toBe(false);
  }, 30_000);

  it.each([false, true])("rejects malformed immediate framing on shell and mirror paths (mirror=%s)", async (mirror) => {
    const f = await setup(mirror ? "framing-mirror" : "framing-shell", "plain", "$ ", mirror ? { terminalAttach: false } : {});
    const writes = () => herdrWrites.filter((write) => write.endsWith(` ${f.pane}`)).length;
    const sentinel = "touch /tmp/herdr-web-ui-framing-sentinel";
    const forged = [
      { text: `ok\u001b[201~\r${sentinel}`, payload: `${paste("ok")}\r${sentinel}\u001b[201~` },
      { text: "ok", payload: `${paste("ok")}\r${sentinel}` },
      { text: "ls", payload: sentinel }, { text: "ls", payload: paste(paste("ls")) },
      { text: "ls", payload: `\u001b[201~ls\u001b[200~` }, { text: "ls", payload: "ls\r" },
    ];
    let id = 100;
    const refused = async (frame: Record<string, unknown>, code = "invalid_submit_text", socket = f.socket) => {
      const from = socket.seen.length;
      socket.send({ type: "submit", id: ++id, pane_id: f.pane, ...frame });
      expect(await socket.result(id, from), JSON.stringify(frame).slice(0, 120)).toMatchObject({ ok: false, code });
    };
    for (const typed of [false, true]) for (const frame of forged) await refused({ ...frame, ...(typed ? { typed: true } : {}) });
    await refused({ text: "ls", payload: "ls\r", clear_draft: "old draft" });
    await refused({ text: "ls", payload: "ls\r", resend_id: "forged-copy" });
    await refused({ text: "x".repeat(20_001), payload: "x".repeat(20_001) });
    await refused({ text: "x".repeat(32_769), payload: "x".repeat(32_769), typed: true });
    const watcher = await f.another();
    await watcher.setRole("observe");
    await refused({ text: "ls", payload: "ls" }, "read_only", watcher);
    await refused(forged[0]!, "read_only", watcher);
    expect(writes(), "no text, key or draft-clear write").toBe(0); expect(f.bytes()).toBe("");

    f.socket.send({ type: "input", pane_id: f.pane, text: "\u001b[A" }); await f.waitBytes("\u001b[A");
    f.socket.send({ type: "input", pane_id: f.pane, text: "\u001b" }); await f.waitBytes("\u001b[A\u001b");
    let expected = "\u001b[A\u001b";
    for (const [length, typed] of [[20_000, false], [20_001, true], [32_768, true]] as const) {
      const text = "x".repeat(length);
      expect(await f.socket.submit(++id, f.pane, text, typed ? { typed: true } : {})).toMatchObject({ ok: true });
      expected += `${text}\r`; await f.waitBytes(expected);
    }
    expect(await f.socket.submit(++id, f.pane, "첫 줄\tone\nsecond ✓", { payload: paste("첫 줄\tone\rsecond ✓"), typed: true })).toMatchObject({ ok: true });
    expected += `${paste("첫 줄\tone\rsecond ✓")}\r`; await f.waitBytes(expected);

    const keeper = await f.another();
    const hold = holdConnect("keys");
    const keeperRes = keeper.submit(1, f.pane, "barrier", { typed: true });
    await hold.reached;
    f.socket.send({ type: "submit", id: ++id, pane_id: f.pane, ...forged[0]!, typed: true });
    f.socket.send({ type: "submit", id: ++id, pane_id: f.pane, text: "taken once", payload: "taken once", typed: true });
    await f.socket.disconnect();
    hold.release();
    expect(await keeperRes).toMatchObject({ ok: true });
    const later = await f.another();
    expect(await later.submit(2, f.pane, "after reconnect", { typed: true })).toMatchObject({ ok: true });
    expected += "barrier\rtaken once\rafter reconnect\r"; await f.waitBytes(expected);
    expect(f.bytes()).toBe(expected); expect(f.bytes()).not.toContain(sentinel);
  }, 60_000);

  it.each([false, true])("checks a new blocked state after the settling gap, before pasting (stop=%s)", async (stop) => {
    const f = await setup(stop ? "stop-gap-intent" : "stop-gap"); const message = await f.queue(1, "must not paste");
    const claim = pendingInput.PendingInputs.prototype.claim, snapshot = herdrClient.sessionSnapshot;
    let typedAt = Infinity, claimed = false, blocked: Promise<unknown> | undefined;
    const claiming = spyOn(pendingInput.PendingInputs.prototype, "claim").mockImplementation(function (this: pendingInput.PendingInputs<unknown, unknown>, item, automatic) {
      const taken = claim.call(this, item, automatic);
      if (taken && item.message.id === message.id) claimed = true;
      return taken;
    });
    const reading = spyOn(herdrClient, "sessionSnapshot").mockImplementation(async (...args) => {
      if (claimed && Date.now() - typedAt >= TYPED_SETTLE_MS - 1) await (blocked ??= reportAgent(f.pane, "claude", "blocked"));
      return snapshot(...args);
    });
    try {
      typedAt = Date.now();
      f.socket.send(stop ? { type: "input", pane_id: f.pane, text: "\u001b", stop: true } : { type: "input", pane_id: f.pane, text: "\u001b" });
      const res = f.socket.pendingAction(10, f.pane, message.id, "steer");
      await f.waitState(message.id, "sending");
      expect(await res).toMatchObject({ ok: false, code: "agent_blocked" });
      await f.socket.wait((frame) => frame.type === "pane-status" && frame.pane_id === f.pane && frame.agent_status === "blocked");
    } finally { claiming.mockRestore(); reading.mockRestore(); }
    await f.waitBytes("\u001b"); expect(f.bytes()).toBe("\u001b");
  }, 30_000);

  it("does not turn an automatic next turn into a steer if new work begins after paste", async () => {
    const f = await setup("new-work-gap", "claude", "› Message\n", { submitDelayMs: 750 }); const message = await f.queue(1, "must not steer");
    await f.state("idle"); await f.waitBytes("\u001b[201~"); await f.state("working");
    await f.waitState(message.id, "uncertain"); expect(f.bytes()).toBe(paste("must not steer"));
  }, 30_000);

  it("holds rather than flushing when a newly sent turn never starts", async () => {
    const f = await setup("timeout", "claude", "› Message\n", { pendingStartTimeoutMs: 150 });
    const [first, second] = [await f.queue(1, "first"), await f.queue(2, "held second")];
    await f.state("idle"); await f.removed(first.id);
    await f.socket.wait((frame) => frame.type === "pending-messages" && frame.messages.some((item: PendingMessage) => item.id === second.id && item.state === "held" && item.error?.code === "pending_turn_unconfirmed"));
    await f.waitBytes("\r"); expect(f.bytes()).toBe(`${paste("first")}\r`);
  }, 30_000);

  it("rejects ordinary queue input and Send now at a visible password prompt despite a working state", async () => {
    const f = await setup("password-before-input"); const message = await f.queue(1, "ordinary message");
    await f.showScreen("Password:");
    await reportAgent(f.pane, "claude", "working");
    expect((await sessionSnapshot()).panes.find((pane) => pane.pane_id === f.pane)?.agent_status).toBe("working");
    expect(await f.socket.submit(2, f.pane, "another ordinary message", { payload: "unused", delivery: "queue" })).toMatchObject({ ok: false, code: "agent_blocked" });
    expect(await f.socket.pendingAction(10, f.pane, message.id, "steer")).toMatchObject({ ok: false, code: "agent_blocked" });
    expect(f.bytes()).toBe("");
  }, 30_000);

  it("cancels Enter when a passphrase prompt appears after the pending message was pasted", async () => {
    const f = await setup("passphrase-gap", "claude", "› Message\n", { submitDelayMs: 750 });
    const message = await f.queue(1, "ordinary message");
    const res = f.socket.pendingAction(10, f.pane, message.id, "steer");
    await f.waitBytes("\u001b[201~"); await f.showScreen("Enter passphrase:");
    await reportAgent(f.pane, "claude", "working");
    expect((await sessionSnapshot()).panes.find((pane) => pane.pane_id === f.pane)?.agent_status).toBe("working");
    expect(await res).toMatchObject({ ok: false, code: "submit_changed" });
    await f.waitState(message.id, "uncertain"); expect(f.bytes()).toBe(paste("ordinary message"));
  }, 30_000);

  it.each([
    [false, "observe"], [false, "detach"], [true, "observe"], [true, "detach"],
  ] as const)("permanently cancels delivery (automatic=%s) after %s and recovery", async (automatic, transition) => {
    const f = await setup(`cancel-${automatic}-${transition}`, "claude", "› Message\n", { submitDelayMs: 750 });
    await f.another();
    const message = await f.queue(1, "cancel this commit");
    const res = automatic ? (await f.state("idle"), null) : f.socket.pendingAction(10, f.pane, message.id, "steer");
    await f.waitBytes("\u001b[201~");
    if (transition === "observe") await f.socket.cycleObserve();
    else { f.socket.send({ type: "detach", pane_id: f.pane }); await f.socket.attach(f.pane); }
    if (res) expect(await res).toMatchObject({ ok: false, code: "submit_changed" });
    await f.barrier(20);
    expect(f.bytes()).toBe(`${paste(message.text)}barrier\r`);
    expect(f.socket.seen.some((frame) => frame.type === "pending-messages" && frame.removed?.some((item: any) => item.id === message.id && item.outcome === "sent"))).toBe(false);
    expect(f.socket.seen.filter((frame) => frame.type === "pending-messages").at(-1)?.messages).toContainEqual(expect.objectContaining({ id: message.id, state: "uncertain" }));
  }, 30_000);

  it("cancels a captured lease while acceptance waits behind earlier input", async () => {
    const f = await setup("acceptance-lease", "claude", "› Message\n", { submitDelayMs: 750 });
    f.socket.send({ type: "submit", id: 1, pane_id: f.pane, text: "barrier", payload: "barrier", typed: true });
    await f.waitBytes("barrier");
    const queued = f.socket.submit(2, f.pane, "must not enqueue", { payload: "unused", delivery: "queue" });
    await f.socket.cycleObserve();
    expect(await queued).toMatchObject({ ok: false, code: "pending_lease_lost" });
    await f.waitBytes("barrier\r");
    expect(f.socket.seen.some((frame) => frame.type === "pending-messages")).toBe(false); expect(f.bytes()).toBe("barrier\r");
  }, 30_000);

  it("cancels ready-at-arrival queue input when its owner disconnects after paste", async () => {
    const f = await setup("ready-close", "claude", "› Message\n", { submitDelayMs: 750 });
    const keeper = await f.another();
    await f.state("idle");
    f.socket.send({ type: "submit", id: 1, pane_id: f.pane, text: "ready close", payload: "unused", delivery: "queue" });
    await f.waitBytes("\u001b[201~"); await f.socket.disconnect();
    await f.barrier(20, keeper); expect(f.bytes()).toBe(`${paste("ready close")}barrier\r`);
  }, 30_000);

  it("rechecks a new secret prompt before committing ready-at-arrival queue input", async () => {
    const f = await setup("ready-secret", "claude", "› Message\n", { submitDelayMs: 750 });
    await f.state("idle");
    const res = f.socket.submit(1, f.pane, "ordinary text", { payload: "unused", delivery: "queue" });
    await f.waitBytes("\u001b[201~"); await f.showScreen("Enter passphrase:");
    expect(await res).toMatchObject({ ok: false, code: "submit_changed" }); expect(f.bytes()).toBe(paste("ordinary text"));
  }, 30_000);

  it("steers Claude with Ctrl+Enter and sends Codex an unmodified Escape after its steering panel appears", async () => {
    const ctrlEnter = "\u001b[27;5;13~";
    const f = await setup("steer-claude", "claude", "\\x1b[>4;2m› Message\n");
    const [steer, nextMsg] = [await f.queue(1, "steer now"), await f.queue(2, "next turn")];
    expect(await f.socket.pendingAction(10, f.pane, steer.id, "steer")).toMatchObject({ ok: true });
    await f.waitBytes(ctrlEnter); expect(f.bytes()).toBe(`${paste("steer now")}${ctrlEnter}`);
    await f.state("idle"); await f.removed(nextMsg.id); await f.waitBytes(`${paste("next turn")}\r`);
    expect(f.bytes()).toBe(`${paste("steer now")}${ctrlEnter}${paste("next turn")}\r`);

    const codex = await setup("steer-codex", "codex", "\\x1b[>4;2m› Message\n");
    const other = await codex.queue(1, "codex steer");
    const res = codex.socket.pendingAction(10, codex.pane, other.id, "steer");
    await codex.waitBytes("\r"); await codex.showScreen(codexSteering("codex steer"));
    expect(await res).toMatchObject({ ok: false, code: "submit_changed" });
    await codex.waitBytes("\u001b"); expect(codex.bytes()).toBe(`${paste("codex steer")}\r\u001b`);
  }, 45_000);

  it.each([
    ["text", "never pasted", "held", "barrier\r"],
    ["keys", "pasted only", "uncertain", `${paste("pasted only")}barrier\r`],
  ] as const)("guard on %s connect when sender lease lapses (#666)", async (rpc, text, expectedState, expectedBytes) => {
    const f = await setup(`guard-${rpc}`, "claude", "› Message\n");
    const message = await f.queue(1, text);
    const hold = holdConnect(rpc);
    const res = f.socket.pendingAction(10, f.pane, message.id, "steer");
    await hold.reached;
    if (rpc === "keys") await f.waitBytes("\u001b[201~");
    await f.socket.cycleObserve();
    hold.release();
    const answer = await res;
    if (rpc === "text") { expect(answer.ok).toBe(false); expect(answer.code).not.toBe("submit_changed"); }
    else expect(answer).toMatchObject({ ok: false, code: "submit_changed" });
    await f.barrier(20);
    expect(f.bytes()).toBe(expectedBytes);
    expect(f.socket.seen.filter((frame) => frame.type === "pending-messages").at(-1)?.messages).toContainEqual(expect.objectContaining({ id: message.id, state: expectedState }));
  }, 30_000);
});

describe("a create request's first message", () => {
  const listed = (reader: Socket, pane: string, id: string, state = "queued") => reader.wait((frame) => frame.type === "pending-messages" && frame.pane_id === pane
    && frame.messages.some((item: PendingMessage) => item.id === id && item.state === state));
  const drained = async (server: ReturnType<typeof createServer>, pane: string): Promise<void> => {
    for (let step = 0; step < 2; step += 1) await expect(server.queueFirstMessage(pane, "SECOND", "claude")).rejects.toMatchObject({ code: "pending_limit" });
  };
  const herdrNames = async (reader: Socket, pane: string, agent: string | null, from: number): Promise<void> => {
    for (let at = from; ;) {
      if (((await sessionSnapshot()).panes.find((candidate) => candidate.pane_id === pane)?.agent ?? null) === agent) return;
      const frame = await reader.wait((candidate) => (candidate.type === "pane-status" && candidate.pane_id === pane) || candidate.type === "session-changed", at);
      at = reader.seen.indexOf(frame) + 1;
    }
  };
  const learned = async (server: ReturnType<typeof createServer>, reader: Socket, pane: string, agent: string, from: number, sockets: Socket[]): Promise<void> => {
    await herdrNames(reader, pane, agent, from);
    const probe = new Socket(server.port); sockets.push(probe);
    await probe.attach(pane);
    await drained(server, pane);
  };

  async function tabWorkspace(label: string) {
    const created = await herdrRpc<{ workspace: { workspace_id: string } }>("workspace.create", { label: `ovis-test-pending-${label}`, cwd: root, focus: false });
    const entry: (typeof active)[number] = { stop: () => {}, sockets: [], workspace: created.workspace.workspace_id }; active.push(entry);
    const server = createServer({ port: 0, stateDir: join(root, `state-${label}`) });
    entry.stop = server.stop;
    const open = () => { const s = new Socket(server.port); entry.sockets.push(s); return s; };
    const createTab = async (body: Record<string, unknown>) => {
      standInLaunch = true;
      return fetch(`http://localhost:${server.port}/api/tab/create`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspace_id: created.workspace.workspace_id, cwd: root, agent: { kind: "claude" }, ...body }),
      }).finally(() => { standInLaunch = false; standInPid = null; launchHold = null; });
    };
    return { workspaceId: created.workspace.workspace_id, entry, server, open, createTab };
  }

  async function startQuitScenario(label: string, firstMessage: string, withPage: boolean) {
    const env = await tabWorkspace(label);
    const page = withPage ? env.open() : undefined;
    const res = await env.createTab({ first_message: firstMessage, ...(page ? { first_message_connection: await page.connection() } : {}) });
    const tab = await res.json() as { pane_id: string; first_message: { id: string } };
    const pane = tab.pane_id;
    const device = env.open();
    await device.attach(pane);
    if (!withPage) expect((await listed(device, pane, tab.first_message.id, "held")).messages[0].error.code).toBe("first_message_unattended");
    await drained(env.server, pane);
    const [log, screenFile, ended] = [join(root, `${label}.jsonl`), join(root, `${label}.screen`), join(root, `${label}.ended`)];
    writeFileSync(screenFile, "");
    const up = written(() => existsSync(log), "the launched agent did not start");
    const before = device.seen.length;
    await herdrRpc("pane.send_text", { pane_id: pane, text: `'${join(root, "claude")}' '${join(root, "record.cjs")}' '${log}' '\u203a Message' '${screenFile}'; : > '${ended}'\n` });
    await up;
    await reportAgent(pane, "claude", "working");
    await learned(env.server, device, pane, "claude", before, env.entry.sockets);
    const launched = (await herdrClient.paneProcessInfo(pane))?.foreground_processes?.find((process) => process.name === "claude");
    if (!launched) throw new Error("the launched agent has no foreground process");
    const shell = (await herdrClient.paneProcessInfo(pane))?.shell_pid;
    const quit = written(() => existsSync(ended), "the launched agent did not end");
    globalThis.process.kill(launched.pid, "SIGKILL");
    await quit;
    await herdrRpc("pane.release_agent", { pane_id: pane, source: "manual", agent: "claude" });
    return { ...env, page, device, pane, tab, log, launched, shell };
  }

  const launched = async (label: string, comesUp: string) => {
    const env = await tabWorkspace(label);
    const socket = env.open();
    const res = await env.createTab({ first_message: `FIRST-${label}`, first_message_connection: await socket.connection() });
    expect(res.status).toBe(200);
    const tab = await res.json() as { pane_id: string; agent_started: boolean; first_message: { id: string } | null };
    expect(tab.agent_started).toBeTrue();
    expect(tab.first_message).toEqual({ id: expect.any(String) });
    expect(launches.at(-1)).toBe("claude");
    const pane = tab.pane_id;
    expect((await sessionSnapshot()).panes.find((candidate) => candidate.pane_id === pane)?.agent ?? null).toBeNull();
    await socket.attach(pane);
    await listed(socket, pane, tab.first_message!.id);
    const [log, screenFile] = [join(root, `${label}.jsonl`), join(root, `${label}.screen`)];
    writeFileSync(screenFile, "");
    if (!existsSync(join(root, comesUp))) { copyFileSync(process.execPath, join(root, comesUp)); chmodSync(join(root, comesUp), 0o755); }
    const recorder = written(() => existsSync(log), "recorder did not start");
    await herdrRpc("pane.send_text", { pane_id: pane, text: `exec '${join(root, comesUp)}' '${join(root, "record.cjs")}' '${log}' '\u203a Message' '${screenFile}'\n` });
    await recorder;
    return { pane, socket, id: tab.first_message!.id, bytes: () => readLogBytes(log) };
  };

  it("is told to the attached connection and typed once, when the agent is first ready, never again at a later turn's end", async () => {
    const f = await setup("first-once");
    const message = await f.server.queueFirstMessage(f.pane, "FIRST-MESSAGE", "claude", await f.socket.connection());
    expect(message).toMatchObject({ text: "FIRST-MESSAGE", state: "queued" }); expect(message.request_id).toBeLessThan(0);
    await listed(f.socket, f.pane, message.id); expect(f.bytes()).toBe("");
    const removed = f.removed(message.id);
    await f.state("idle"); await removed; await f.waitBytes(`${paste("FIRST-MESSAGE")}\r`);
    await f.state("working");
    const marker = await f.queue(1, "MARKER");
    const markerSent = f.removed(marker.id);
    await f.state("idle"); await markerSent; await f.waitBytes(`${paste("MARKER")}\r`);
    expect(f.bytes()).toBe(`${paste("FIRST-MESSAGE")}\r${paste("MARKER")}\r`);
  }, 30_000);

  it("is not typed into Claude Code's open rewind dialog: it waits, and goes once the dialog is closed", async () => {
    const f = await setup("first-rewind-open");
    await f.showScreen(readFileSync(new URL("./fixtures/claude-rewind-2.1.304-confirm-apple-summarize-from-40.txt", import.meta.url), "utf8"), "4. Never mind");
    const message = await f.server.queueFirstMessage(f.pane, "FIRST-OVER-REWIND", "claude", await f.socket.connection());
    await f.state("idle");
    expect((await listed(f.socket, f.pane, message.id, "held")).messages.find((item: PendingMessage) => item.id === message.id).error.code).toBe("rewind_dialog_open");
    expect(f.bytes()).toBe("");
    await f.showScreen(claudeBox("\u276f \u001b[2mrun the tests\u001b[0m"), claudeFooter);
    expect(await f.socket.pendingAction(10, f.pane, message.id, "steer")).toMatchObject({ ok: true });
    await f.removed(message.id); await f.waitBytes(`${paste("FIRST-OVER-REWIND")}\r`);
  }, 30_000);

  it("is held, never typed on its own, once the page that sent it disconnects before the agent is ready: a device attaching later in Terminal or Chat gets Send now or Discard", async () => {
    const f = await setup("first-requester-gone");
    const message = await f.server.queueFirstMessage(f.pane, "FIRST-GONE", "claude", await f.socket.connection());
    await listed(f.socket, f.pane, message.id);
    await f.socket.disconnect();
    const terminal = await f.another();
    expect((await listed(terminal, f.pane, message.id, "held")).messages.find((item: PendingMessage) => item.id === message.id).error.code).toBe("first_message_unattended");
    const queued = await terminal.submit(7, f.pane, "MARKER", { payload: "unused\r", delivery: "queue" });
    expect(queued.ok).toBe(true);
    const markerSent = f.removed(queued.pending.id, "sent", terminal);
    await f.state("idle", terminal); await markerSent; await f.waitBytes(`${paste("MARKER")}\r`);
    expect(f.bytes()).toBe(`${paste("MARKER")}\r`);
    const chat = await f.another(true, true);
    await listed(chat, f.pane, message.id, "held");
    expect(await chat.pendingAction(12, f.pane, message.id, "steer")).toMatchObject({ ok: true });
    await f.removed(message.id, "sent", chat); await f.waitBytes(`${paste("FIRST-GONE")}\r`);
    expect(f.bytes()).toBe(`${paste("MARKER")}\r${paste("FIRST-GONE")}\r`);
    const later = await f.another();
    const receipt = await f.removed(message.id, "sent", later);
    expect(receipt.messages.some((item: PendingMessage) => item.id === message.id)).toBe(false);
  }, 30_000);

  it("is held from the start when the request names no page connection, and Discard ends it", async () => {
    const f = await setup("first-no-requester");
    const message = await f.server.queueFirstMessage(f.pane, "FIRST-NOBODY", "claude");
    expect(message).toMatchObject({ state: "held", error: { code: "first_message_unattended" } });
    await listed(f.socket, f.pane, message.id, "held");
    expect(await f.socket.pendingAction(13, f.pane, message.id, "discard")).toMatchObject({ ok: true });
    await f.removed(message.id, "discarded"); expect(f.bytes()).toBe("");
  }, 30_000);

  it("holds one first message per pane: a second for the same pane is refused, whatever other panes hold", async () => {
    const f = await setup("first-per-pane");
    const requester = await f.socket.connection();
    await f.server.queueFirstMessage(f.pane, "FIRST-ONE", "claude", requester);
    await expect(f.server.queueFirstMessage(f.pane, "FIRST-TWO", "claude", requester)).rejects.toMatchObject({ code: "pending_limit" });
  }, 30_000);

  it("is bound to the agent process it was queued under: a replacement of the same kind in its terminal gets it held with pending_target_changed", async () => {
    const f = await setup("first-replaced", "claude", "SESSION1", {}, "launcher");
    const foreground = (await herdrClient.paneProcessInfo(f.pane))?.foreground_processes ?? [];
    const launcher = foreground.find((entry) => entry.argv?.[1] === join(root, "launcher", "claude"));
    const first = foreground.find((entry) => entry.argv?.[0] === join(root, "claude"));
    if (!launcher || !first) throw new Error(`SESSION1 has no launcher and agent in front: ${JSON.stringify(foreground)}`);
    const message = await f.server.queueFirstMessage(f.pane, "FIRST-FOR-SESSION-1", "claude", await f.socket.connection());
    const started = written(() => existsSync(f.replacementLog), "SESSION2 did not start");
    globalThis.process.kill(launcher.pid, "SIGUSR1");
    await started;
    for (const deadline = Date.now() + 10_000; (await herdrClient.paneProcessInfo(f.pane))?.foreground_processes?.some((entry) => entry.pid === first.pid);) {
      if (Date.now() > deadline) throw new Error("SESSION1 did not end");
      await Bun.sleep(25);
    }
    const replacement = (await herdrClient.paneProcessInfo(f.pane))?.foreground_processes?.find((entry) => entry.argv?.[0] === join(root, "claude"));
    expect(replacement).toBeDefined(); expect(replacement?.pid).not.toBe(first.pid);
    const held = listed(f.socket, f.pane, message.id, "held");
    await f.state("idle");
    expect((await held).messages.find((item: PendingMessage) => item.id === message.id).error.code).toBe("pending_target_changed");
    expect(readLogBytes(f.replacementLog)).toBe("");
  }, 30_000);

  it("is bound to the agent session it was queued under: a /resume in the same process before its page attaches gets it held with pending_target_changed, never typed", async () => {
    const f = await setup("first-resumed");
    let sessionId = "11111111-1111-4111-8111-111111111111";
    const session = spyOn(claudeStore, "claudeForegroundSession").mockImplementation(async (processes) =>
      processes.some((entry) => entry.name === "claude") ? sessionId : null);
    try {
      const page = await f.another(false);
      const process = (await herdrClient.paneProcessInfo(f.pane))?.foreground_processes?.[0]?.pid;
      const message = await f.server.queueFirstMessage(f.pane, "FIRST-FOR-A", "claude", await page.connection());
      sessionId = "22222222-2222-4222-8222-222222222222";
      expect((await herdrClient.paneProcessInfo(f.pane))?.foreground_processes?.[0]?.pid).toBe(process);
      const held = listed(f.socket, f.pane, message.id, "held");
      await page.attach(f.pane); await f.state("idle");
      expect((await held).messages.find((item: PendingMessage) => item.id === message.id).error.code).toBe("pending_target_changed");
      expect(f.bytes()).toBe("");
    } finally { session.mockRestore(); }
  }, 30_000);

  it("is held, so the pane's other messages are not stuck behind it, once the page that sent it leaves the pane while still connected", async () => {
    const f = await setup("first-requester-left");
    const message = await f.server.queueFirstMessage(f.pane, "FIRST-LEFT", "claude", await f.socket.connection());
    await listed(f.socket, f.pane, message.id);
    const device = await f.another();
    const held = listed(device, f.pane, message.id, "held");
    f.socket.send({ type: "detach", pane_id: f.pane });
    expect((await held).messages.find((item: PendingMessage) => item.id === message.id).error.code).toBe("first_message_unattended");
    const queued = await device.submit(7, f.pane, "MARKER", { payload: "unused\r", delivery: "queue" });
    expect(queued.ok).toBe(true);
    const markerSent = f.removed(queued.pending.id, "sent", device);
    await f.state("idle", device); await markerSent; await f.waitBytes(`${paste("MARKER")}\r`);
    expect(f.bytes()).toBe(`${paste("MARKER")}\r`);
    expect(await device.pendingAction(12, f.pane, message.id, "steer")).toMatchObject({ ok: true });
    await f.removed(message.id, "sent", device); await f.waitBytes(`${paste("FIRST-LEFT")}\r`);
    expect(f.bytes()).toBe(`${paste("MARKER")}\r${paste("FIRST-LEFT")}\r`);
  }, 30_000);

  it("is held over a draft typed in Claude's input box, as a connection's own queued message is, and goes on Send now from the attached connection", async () => {
    const f = await setup("first-draft");
    await f.showScreen(claudeBox("\u276f half a thought typed in the terminal"), claudeFooter);
    const message = await f.server.queueFirstMessage(f.pane, "FIRST-DRAFT", "claude", await f.socket.connection());
    await listed(f.socket, f.pane, message.id);
    await f.state("idle");
    expect((await listed(f.socket, f.pane, message.id, "held")).messages.find((item: PendingMessage) => item.id === message.id).error.code).toBe("input_draft");
    expect(f.bytes()).toBe("");
    await f.showScreen(claudeBox("\u276f \u001b[2mrun the tests\u001b[0m", "  \u273b Cooked for 1s\n", `${claudeFooter} `), `${claudeFooter} `);
    expect(await f.socket.pendingAction(10, f.pane, message.id, "steer")).toMatchObject({ ok: true });
    await f.removed(message.id); await f.waitBytes(`${paste("FIRST-DRAFT")}\r`);
  }, 30_000);

  it("queued by the create route before herdr detects the launched agent, is typed once when that agent is first ready", async () => {
    const f = await launched("first-launched", "claude");
    const sent = f.socket.wait((frame) => frame.type === "pending-messages" && frame.pane_id === f.pane && frame.removed?.some((entry: any) => entry.id === f.id && entry.outcome === "sent"));
    await reportAgent(f.pane, "claude", "idle");
    await sent;
    await written(() => f.bytes().endsWith(`${paste("FIRST-first-launched")}\r`), "input timeout", 8_000);
    expect(f.bytes()).toBe(`${paste("FIRST-first-launched")}\r`);
  }, 30_000);

  it("asked for with no page connection, the create route's answer says it is held (#2743)", async () => {
    const env = await tabWorkspace("first-unattended-answer");
    const res = await env.createTab({ first_message: "FIRST-NO-PAGE" });
    expect(res.status).toBe(200);
    const tab = await res.json() as { pane_id: string; agent_started: boolean; first_message: { id: string; held?: string } };
    expect(tab.agent_started).toBeTrue();
    expect(tab.first_message).toEqual({ id: expect.any(String), held: "first_message_unattended" });
    const socket = env.open();
    await socket.attach(tab.pane_id);
    expect((await listed(socket, tab.pane_id, tab.first_message.id, "held")).messages.find((item: PendingMessage) => item.id === tab.first_message.id).error.code).toBe("first_message_unattended");
  }, 30_000);

  it("asked for by a page that switched to watching and back while its agent was launched, the create route's answer says it is held", async () => {
    const env = await tabWorkspace("first-watched-launch");
    const socket = env.open();
    const connection = await socket.connection();
    const gate = Promise.withResolvers<void>();
    const launching = new Promise<void>((reached) => { launchHold = { reached, release: gate.promise }; });
    const answer = env.createTab({ first_message: "FIRST-WATCHED-LAUNCH", first_message_connection: connection });
    try { await launching; await socket.cycleObserve(); } finally { gate.resolve(); }
    const res = await answer;
    expect(res.status).toBe(200);
    const tab = await res.json() as { pane_id: string; first_message: { id: string; held?: string } };
    expect(tab.first_message).toEqual({ id: expect.any(String), held: "first_message_unattended" });
    await socket.attach(tab.pane_id);
    expect((await listed(socket, tab.pane_id, tab.first_message.id, "held")).messages.find((item: PendingMessage) => item.id === tab.first_message.id).error.code).toBe("first_message_unattended");
  }, 30_000);

  it("queued for one launched agent, is held, not typed, when another agent comes up in its terminal", async () => {
    const f = await launched("first-other", "codex");
    await reportAgent(f.pane, "codex", "idle");
    expect((await listed(f.socket, f.pane, f.id, "held")).messages.find((item: PendingMessage) => item.id === f.id).error.code).toBe("pending_target_changed");
    expect(await f.socket.pendingAction(12, f.pane, f.id, "steer")).toMatchObject({ ok: false, code: "pending_target_changed" });
    expect(f.bytes()).toBe("");
  }, 30_000);

  it("queued while the shell was still in front, is bound to the agent the launch brought up: a same-kind replacement before its page attaches gets it held, never typed", async () => {
    const env = await tabWorkspace("first-launch-replaced");
    const page = env.open();
    const res = await env.createTab({ first_message: "FIRST-FOR-LAUNCHED", first_message_connection: await page.connection() });
    const tab = await res.json() as { pane_id: string; first_message: { id: string } };
    const pane = tab.pane_id;
    expect((await sessionSnapshot()).panes.find((candidate) => candidate.pane_id === pane)?.agent ?? null).toBeNull();
    const device = env.open(); await device.attach(pane);
    const [launchedLog, replacementLog, screenFile] = [join(root, "first-launch-replaced-1.jsonl"), join(root, "first-launch-replaced-2.jsonl"), join(root, "first-launch-replaced.screen")];
    writeFileSync(screenFile, "");
    const up = written(() => existsSync(launchedLog), "the launched agent did not start");
    const before = device.seen.length;
    await herdrRpc("pane.send_text", { pane_id: pane, text: `exec '${join(root, "node")}' '${join(root, "launcher", "claude")}' '${join(root, "claude")}' '${join(root, "record.cjs")}' '${launchedLog}' '\u203a Message' '${screenFile}' '${replacementLog}'\n` });
    await up;
    await reportAgent(pane, "claude", "working");
    await learned(env.server, device, pane, "claude", before, env.entry.sockets);
    const foreground = (await herdrClient.paneProcessInfo(pane))?.foreground_processes ?? [];
    const launcher = foreground.find((entry) => entry.argv?.[1] === join(root, "launcher", "claude"));
    const launchedProc = foreground.find((entry) => entry.argv?.[0] === join(root, "claude"));
    if (!launcher || !launchedProc) throw new Error(`the launch has no launcher and agent in front: ${JSON.stringify(foreground)}`);
    const replaced = written(() => existsSync(replacementLog), "the replacement did not start");
    globalThis.process.kill(launcher.pid, "SIGUSR1");
    await replaced;
    for (const deadline = Date.now() + 10_000; (await herdrClient.paneProcessInfo(pane))?.foreground_processes?.some((entry) => entry.pid === launchedProc.pid);) {
      if (Date.now() > deadline) throw new Error("the launched agent did not end");
      await Bun.sleep(25);
    }
    const replacement = (await herdrClient.paneProcessInfo(pane))?.foreground_processes?.find((entry) => entry.argv?.[0] === join(root, "claude"));
    expect(replacement).toBeDefined(); expect(replacement?.pid).not.toBe(launchedProc.pid);
    await page.attach(pane);
    const held = listed(page, pane, tab.first_message.id, "held");
    await reportAgent(pane, "claude", "idle");
    expect((await held).messages.find((item: PendingMessage) => item.id === tab.first_message.id).error.code).toBe("pending_target_changed");
    expect(readFileSync(replacementLog, "utf8")).toBe("");
  }, 30_000);

  it("queued for a launched agent that came up and then quit before it went, is held for Send now or Discard, never left waiting and never typed", async () => {
    const s = await startQuitScenario("first-launch-quit", "FIRST-FOR-QUIT", true);
    expect(s.shell).not.toBe(s.launched.pid);
    const held = listed(s.page!, s.pane, s.tab.first_message.id, "held");
    await s.page!.attach(s.pane);
    expect((await held).messages.find((item: PendingMessage) => item.id === s.tab.first_message.id).error.code).toBe("first_message_launch_ended");
    expect(await s.page!.pendingAction(21, s.pane, s.tab.first_message.id, "steer", { launch_ended: true })).toMatchObject({ ok: false, code: "first_message_launch_ended" });
    expect(await s.page!.pendingAction(22, s.pane, s.tab.first_message.id, "discard")).toMatchObject({ ok: true });
    expect(readFileSync(s.log, "utf8")).toBe("");
  }, 30_000);

  it("held from the start, still learns its launched agent: once that agent came up and quit, Send now answers first_message_launch_ended, not that it is not up yet", async () => {
    const s = await startQuitScenario("first-held-quit", "FIRST-HELD-QUIT", false);
    expect(await s.device.pendingAction(31, s.pane, s.tab.first_message.id, "steer", { launch_ended: true })).toMatchObject({ ok: false, code: "first_message_launch_ended" });
    expect(await s.device.pendingAction(32, s.pane, s.tab.first_message.id, "discard")).toMatchObject({ ok: true });
    expect(readFileSync(s.log, "utf8")).toBe("");
  }, 30_000);

  it("held from the start, says first_message_launch_ended instead of the page being gone once its launched agent quit, and Send now answers the same and keeps that reason", async () => {
    const s = await startQuitScenario("first-held-reason", "FIRST-HELD-REASON", false);
    const reason = s.device.wait((frame) => frame.type === "pending-messages" && frame.pane_id === s.pane
      && frame.messages.some((item: PendingMessage) => item.id === s.tab.first_message.id && item.state === "held" && item.error?.code === "first_message_launch_ended"));
    await s.open().attach(s.pane);
    await reason;
    expect(await s.device.pendingAction(41, s.pane, s.tab.first_message.id, "steer", { launch_ended: true })).toMatchObject({ ok: false, code: "first_message_launch_ended" });
    expect(await s.device.pendingAction(42, s.pane, s.tab.first_message.id, "steer")).toMatchObject({ ok: false, code: "pending_target_changed" });
    const latest = s.device.seen.filter((frame) => frame.type === "pending-messages" && frame.pane_id === s.pane).at(-1);
    expect(latest.messages.find((item: PendingMessage) => item.id === s.tab.first_message.id).error.code).toBe("first_message_launch_ended");
    expect(readFileSync(s.log, "utf8")).toBe("");
  }, 30_000);

  it("bound to a launch that runs behind a wrapper in front of the pane, is typed once into that agent, not held", async () => {
    const env = await tabWorkspace("first-wrapped");
    const page = env.open();
    const pane = (await herdrRpc<{ tab: { tab_id: string }; root_pane: { pane_id: string } }>("tab.create", { workspace_id: env.workspaceId, cwd: root, focus: false })).root_pane.pane_id;
    await page.attach(pane);
    const [log, screenFile] = [join(root, "first-wrapped.jsonl"), join(root, "first-wrapped.screen")];
    writeFileSync(screenFile, "");
    const up = written(() => existsSync(log), "the wrapped agent did not start");
    const before = page.seen.length;
    await herdrRpc("pane.send_text", { pane_id: pane, text: `sh -c "'${join(root, "claude")}' '${join(root, "record.cjs")}' '${log}' '\u203a Message' '${screenFile}'; true"\n` });
    await up;
    const foreground = (await herdrClient.paneProcessInfo(pane))?.foreground_processes ?? [];
    const agent = foreground.find((process) => process.name === "claude");
    if (!agent) throw new Error("the wrapped agent is not in front of the pane");
    expect(foreground[0]?.pid).not.toBe(agent.pid);
    await reportAgent(pane, "claude", "working");
    await herdrNames(page, pane, "claude", before);
    const message = await env.server.queueFirstMessage(pane, "FIRST-WRAPPED", "claude", await page.connection(), agent.pid);
    const sent = page.wait((frame) => frame.type === "pending-messages" && frame.pane_id === pane && frame.removed?.some((item: any) => item.id === message.id && item.outcome === "sent"));
    await reportAgent(pane, "claude", "idle");
    await sent;
    await written(() => readLogBytes(log).endsWith(`${paste("FIRST-WRAPPED")}\r`), "input timeout", 8_000);
    expect(readLogBytes(log)).toBe(`${paste("FIRST-WRAPPED")}\r`);
  }, 30_000);

  it("whose page leaves during its own automatic send, is held for Send now or Discard, never re-queued ahead of the pane's other messages", async () => {
    const f = await setup("first-left-mid-send", "codex");
    const message = await f.server.queueFirstMessage(f.pane, "FIRST-MID", "codex", await f.socket.connection());
    await listed(f.socket, f.pane, message.id);
    const device = await f.another();
    const queued = await device.submit(7, f.pane, "MARKER", { payload: "unused\r", delivery: "queue" });
    expect(queued.ok).toBe(true);
    const realRead = herdrClient.paneRead;
    const [atRead, released] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const read = spyOn(herdrClient, "paneRead").mockImplementation(async (options) => {
      if (options.paneId === f.pane && options.source === "detection" && new Error().stack?.includes("pendingContext")) { atRead.resolve(); await released.promise; }
      return realRead(options);
    });
    try {
      await f.state("idle", device);
      await atRead.promise;
      f.socket.send({ type: "detach", pane_id: f.pane });
      await f.socket.setRole("interact");
      await f.showScreen(approval);
      const held = listed(device, f.pane, message.id, "held");
      released.resolve();
      expect((await held).messages.find((item: PendingMessage) => item.id === message.id).error.code).toBe("first_message_unattended");
    } finally { released.resolve(); read.mockRestore(); }
    await f.showScreen("\u203a Message\n");
    await f.state("working", device);
    const markerSent = f.removed(queued.pending.id, "sent", device);
    await f.state("idle", device); await markerSent; await f.waitBytes(`${paste("MARKER")}\r`);
    expect(f.bytes()).toBe(`${paste("MARKER")}\r`);
  }, 30_000);

  it("queued for a launch that died before any event saw it, is held as its launched agent having ended, and never typed into an agent of the same kind the user starts", async () => {
    const env = await tabWorkspace("first-launch-died");
    const page = env.open();
    const died = Bun.spawn(["true"]); await died.exited;
    standInPid = died.pid;
    const res = await env.createTab({ first_message: "FIRST-FOR-DIED", first_message_connection: await page.connection() });
    const tab = await res.json() as { pane_id: string; first_message: { id: string } };
    expect(Object.keys(tab).sort()).toEqual(["agent_started", "first_message", "pane_id", "workspace_id"]);
    const pane = tab.pane_id;
    const device = env.open(); await device.attach(pane);
    await drained(env.server, pane);
    const [log, screenFile] = [join(root, "first-launch-died.jsonl"), join(root, "first-launch-died.screen")];
    writeFileSync(screenFile, "");
    const up = written(() => existsSync(log), "the user's agent did not start");
    const before = device.seen.length;
    await herdrRpc("pane.send_text", { pane_id: pane, text: `'${join(root, "claude")}' '${join(root, "record.cjs")}' '${log}' '\u203a Message' '${screenFile}'\n` });
    await up;
    const held = listed(device, pane, tab.first_message.id, "held");
    await reportAgent(pane, "claude", "working");
    await learned(env.server, device, pane, "claude", before, env.entry.sockets);
    expect((await held).messages.find((item: PendingMessage) => item.id === tab.first_message.id).error.code).toBe("first_message_launch_ended");
    await page.attach(pane);
    await reportAgent(pane, "claude", "idle");
    await drained(env.server, pane);
    expect(readFileSync(log, "utf8")).toBe("");
  }, 30_000);

  it("is discarded by an attached connection, and then never typed", async () => {
    const f = await setup("first-discard");
    const message = await f.server.queueFirstMessage(f.pane, "FIRST-DISCARD", "claude", await f.socket.connection());
    await listed(f.socket, f.pane, message.id);
    expect(await f.socket.pendingAction(11, f.pane, message.id, "discard")).toMatchObject({ ok: true });
    await f.removed(message.id, "discarded");
    const marker = await f.queue(2, "AFTER-DISCARD");
    const markerSent = f.removed(marker.id);
    await f.state("idle"); await markerSent; await f.waitBytes(`${paste("AFTER-DISCARD")}\r`);
    expect(f.bytes()).toBe(`${paste("AFTER-DISCARD")}\r`);
  }, 30_000);
});
