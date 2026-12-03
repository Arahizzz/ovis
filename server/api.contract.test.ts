import type { SystemReport } from "../shared/system.ts";
import { describe, expect, it, beforeAll, afterAll, spyOn } from "bun:test";
import { CLEAR_LEGACY_DEVICE_COOKIE, DEVICE_COOKIE_CLEARED } from "./auth.ts";
import { Database } from "bun:sqlite";
import { appendFileSync, chmodSync, closeSync, constants as fsConstants, copyFileSync, mkdirSync, mkdtempSync, existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, openSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, watch, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { ConversationMonitor } from "./conversation-monitor.ts";
import { FakeAccountService } from "../shared/account-service-fake.ts";
import { pressInto, registerSnapshotPc } from "./account/listed-pc.test-helpers.ts";
import { createServer } from "./index.ts";
import { AgentDetector, catalogLocator } from "./agent-catalog-detect.ts";
import * as appModule from "./index.ts";
import * as herdrClient from "./herdr/client.ts";
import type { AgentKind, AgentStatus, ApiError, HealthAuth, IntegrationsResponse, LanExposure, PortalStatus, SecuritySummary, PushKey, RemoteAccess, SessionSnapshot, TabMoved, TabMovedToWorkspace, PaneFindResponse, PaneReadResult, UsageReport, WorkspaceCreated, WorktreeListing, WorktreeOpened, RepoDiffFileList, RepoDiffFilePatch, RepoDiffRefs, SessionHistoryResponse, SessionResumeResponse } from "../shared/protocol.ts";
import { SUPPORTED_AGENT_KINDS } from "../shared/supported-agents.ts";
import { HARNESS_TOOL_DEFAULT } from "../shared/harness-tool.ts";
import { HerdrUpdater } from "./herdr-update.ts";
import { PortalService } from "./portal.ts";
import { noInstalledNotes, noUpdateNotes, unmanagedUpdateStatus, type HerdrUpdateStatus, type InstalledNotes, type UpdateNotes, type UpdateStatus } from "../shared/update.ts";
import { USAGE_PROVIDERS, UsageService } from "./usage.ts";
import { VoiceService } from "./voice.ts";
import { Telemetry } from "./telemetry.ts";
import { telemetryHarnesses, type TelemetryActive, type TelemetryEvent, type TelemetryStatus } from "../shared/telemetry.ts";
import { NOTICE_VERSION } from "../shared/telemetry-notice.ts";
import { DEFAULT_SETTINGS, telemetrySettingsSnapshot } from "../src/lib/settings.ts";
import { HerdrSocket } from "../src/lib/ws.ts";
import { HerdrError, herdrRpc, paneRead, paneSplit, ping, sessionSnapshot, subscribeEvents, tabCreate, workspaceCreate, workspaceClose } from "./herdr/client.ts";
import { startFakePushService, type FakePushService } from "./push.fake.ts";
import { descriptorPath, type BridgeDescriptor } from "./bridge.ts";
import { ownProcesses } from "../scripts/own-processes.ts";
import { handleMachineRequest } from "./machine-api.ts";
import type { MachineManager } from "./machines.ts";
import { TailnetIdentitySource } from "./tailscale.ts";
import { forgetTranscriptState } from "./conversation.ts";
import { claudeProjectDir } from "./claude-store.ts";
import { testShellEnv } from "../scripts/test-shell.ts";
import { PendingInputError, PendingInputs } from "./pending-input.ts";
import { loginPathProbe, ShellAgentLocator, type LoginPathProbe } from "./shell-agent.ts";
import { DeviceStore } from "./devices.ts";
import type { HerdrCoreFacts, HerdrRuntimeFacts, MachineEvent, MachineSettings } from "../shared/machines.ts";
import type { RuntimeService, SwitchAnswer } from "./herdr-core/runtime-choice.ts";
import { MAX_MUTED_PANES, type SharedPreferences } from "../shared/preferences.ts";
import { OmoStatus } from "./omo-status.ts";
import { omoJobTasks } from "./omo-jobs.ts";
import { ClaudeSubagentStatus } from "./claude-subagents.ts";
import { setFilePoolOptions } from "./file-pool.ts";
import { SLEEP } from "../scripts/fixtures/sleep.ts";
import { withEnv, withTempDir, withTestServer, type TestServerOptions } from "./server-test-helpers.ts";

/**
 * Contract test for Ovis's HTTP + WS surface.
 * Runs against the REAL herdr server on the developer's machine; mutation cases create
 * labeled workspaces and close them afterwards. Push/device state always lives in temp dirs.
 */
let server: { port: number; stop: () => void };
const stateDir = mkdtempSync(join(tmpdir(), "ovis-contract-"));

beforeAll(async () => {
  const started = createServer({ port: 0, stateDir, alertTiming: { short: 0, long: 0, longTurn: 0 }, pushLoopbackHttp: true });
  server = started;
  await started.statusReady;
});

afterAll(() => { server?.stop(); rmSync(stateDir, { recursive: true, force: true }); });

const base = () => `http://localhost:${server.port}`;
const JSON_CT = { "content-type": "application/json" };
const GUARD = { ...JSON_CT, "x-herdr-machine": "1" };
const getJson = async <T = any>(url: string, headers?: Record<string, string>): Promise<NoInfer<T>> => (await fetch(url, headers ? { headers } : undefined)).json() as Promise<T>;
const postJson = (url: string, body: unknown, headers: Record<string, string> = {}, method = "POST") =>
  fetch(url, { method, headers: { ...JSON_CT, ...headers }, body: JSON.stringify(body) });
const errCode = async (res: Response) => ((await res.json()) as ApiError).error.code;
const jsonLine = (v: unknown) => `${JSON.stringify(v)}\n`;

async function pollUntil<T>(check: () => Promise<T | false | null | undefined>, what: string, ms = 10_000, step = 50): Promise<T> {
  for (const deadline = Date.now() + ms;;) {
    const hit = await check();
    if (hit) return hit;
    if (Date.now() > deadline) throw new Error(what);
    await Bun.sleep(step);
  }
}

async function withWorkspace<T>(opts: Parameters<typeof workspaceCreate>[0], fn: (created: Awaited<ReturnType<typeof workspaceCreate>>) => Promise<T>): Promise<T> {
  const created = await workspaceCreate(opts);
  try { return await fn(created); } finally { await workspaceClose(created.workspace.workspace_id).catch(() => undefined); }
}

function seedDevice(dir: string, label: string, role: "drive" | "watch" = "watch") {
  const store = new DeviceStore(dir);
  const paired = store.pair(store.startPairing().code, label, role)!;
  store.match(paired.token);
  return { token: paired.token, cookie: `ovis_device=${paired.token}` };
}

function gitRun(cwd: string, ...args: string[]) {
  const res = Bun.spawnSync(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
  return res.stdout.toString().trim();
}

async function withBridgeProxy<T>(id: string, opts: Omit<TestServerOptions, "port" | "stateDir">, fn: (ctx: { endpoint: string; token: string; manager: MachineManager }) => Promise<T>): Promise<T> {
  return withTestServer({ token: "test-browser-token", machines: false, registerBridge: true, tailscaleOwner: null, ...opts }, async (bridge) => {
    const registered = JSON.parse(readFileSync(descriptorPath(), "utf8")) as BridgeDescriptor;
    const endpoint = `http://127.0.0.1:${bridge.server.port}`;
    const manager = { endpoint: (mid: string) => mid === id ? { url: endpoint, token: registered.token } : null, trackTerminal: () => () => {} } as unknown as MachineManager;
    return fn({ endpoint, token: registered.token, manager });
  });
}

async function waitAgent(paneId: string, agent: string) {
  await pollUntil(async () => (await sessionSnapshot()).panes.find((p) => p.pane_id === paneId)?.agent === agent, `fixture ${agent} process did not start`);
}

async function withClaudeTranscript<T>(prefix: string, id: string, content: string, label: string, fn: (ctx: { cwd: string; paneId: string; app: { port: number; baseUrl: string } }) => Promise<T>): Promise<T> {
  return withTempDir(prefix, async (root) => {
    const cwd = realpathSync(root);
    const file = join(cwd, ".claude", "projects", claudeProjectDir(cwd), `${id}.jsonl`);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, content);
    return withEnv({ HOME: cwd }, async () => {
      forgetTranscriptState();
      try {
        return await withWorkspace({ cwd, label }, async (created) => {
          const paneId = created.root_pane.pane_id;
          await herdrRpc("pane.report_agent", { pane_id: paneId, source: "manual", agent: "claude", state: "idle" });
          await herdrRpc("pane.report_agent_session", { pane_id: paneId, source: "herdr:claude", agent: "claude", seq: Date.now() * 1000, agent_session_id: id });
          return withTestServer({ stateDir: join(cwd, "state") }, (app) => fn({ cwd, paneId, app: { port: app.server.port, baseUrl: app.baseUrl } }));
        });
      } finally { forgetTranscriptState(); }
    });
  });
}

type CookieWebSocketCtor = new (url: string, options: { headers: { cookie: string } }) => WebSocket;
type RecordedFrame = { type: string; [key: string]: unknown };

class RecordingSocket {
  readonly seen: RecordedFrame[] = [];
  private readonly ws: WebSocket;
  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.addEventListener("message", (event) => { this.seen.push(JSON.parse(String((event as MessageEvent).data))); });
  }
  static async connect(url: string): Promise<RecordingSocket> {
    const socket = new RecordingSocket(url);
    await new Promise<void>((resolve) => socket.ws.addEventListener("open", () => resolve()));
    await socket.waitFor((message) => message.type === "snapshot", "snapshot", 10_000);
    return socket;
  }
  waitFor(predicate: (message: RecordedFrame) => boolean, label: string, ms: number): Promise<RecordedFrame> {
    const already = this.seen.find(predicate);
    if (already) return Promise.resolve(already);
    return new Promise<RecordedFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        console.error(`${label}: the last frames received were\n${this.seen.slice(-20).map((f) => JSON.stringify(f).slice(0, 300)).join("\n")}`);
        reject(new Error(`${label} not received within ${ms}ms`));
      }, ms);
      const listener = (event: MessageEvent) => {
        const message = JSON.parse(String(event.data)) as RecordedFrame;
        if (!predicate(message)) return;
        clearTimeout(timer);
        this.ws.removeEventListener("message", listener as EventListener);
        resolve(message);
      };
      this.ws.addEventListener("message", listener as EventListener);
    });
  }
  send(message: unknown): void { this.ws.send(JSON.stringify(message)); }
  sendRaw(text: string): void { this.ws.send(text); }
  snapshot(): SessionSnapshot { return this.seen.find((m) => m.type === "snapshot")!.snapshot as SessionSnapshot; }
  close(): void { this.ws.close(); }
}

async function probeAgentStatus(watcher: RecordingSocket, paneId: string, states: [string, string] = ["blocked", "working"], ms = 2_500): Promise<boolean> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const state = states[attempt % 2]!;
    await herdrRpc("pane.report_agent", { pane_id: paneId, source: "manual", agent: "claude", state });
    const hit = await watcher.waitFor((m) => m.type === "pane-status" && m.pane_id === paneId && m.agent_status === state, "probe status", ms).then(() => true).catch(() => false);
    if (hit) return true;
  }
  return false;
}

describe("removed Chat rewind API", () => {
  it("returns 404 for local and machine-prefixed rewind requests", async () => {
    for (const path of ["/api/pane/rewind", "/api/machines/local/pane/rewind"]) {
      expect((await postJson(base() + path, { pane_id: "not-a-live-pane", text: "nothing to send" }, GUARD)).status, path).toBe(404);
    }
  });
});

describe("Grok conversation API", () => {
  it.skipIf(process.platform !== "linux")("uses exact process/session evidence, validators and revision-bound output refs", async () => {
    await withTempDir("ovis-grok-contract-", async (root) => {
      const id = "00000000-0000-4000-8000-000000000001";
      const directory = join(root, "sessions", "%2Ffictional", id);
      mkdirSync(directory, { recursive: true });
      const path = join(directory, "updates.jsonl");
      const event = (update: object, extension = false) => jsonLine({ timestamp: 1700000000, method: extension ? "_x.ai/session/update" : "session/update", params: { sessionId: id, update } });
      const output = (text: string) => event({ sessionUpdate: "tool_call_update", toolCallId: "fictional-call", content: [{ type: "content", content: { type: "text", text } }] });
      writeFileSync(path, event({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "fictional prompt" }, _meta: { promptIndex: 0 } })
        + event({ sessionUpdate: "tool_call", toolCallId: "fictional-call", title: "Read", rawInput: { path: "fiction.txt" } }) + output("x".repeat(5000)));
      const events = join(directory, "events.jsonl"), retained = join(root, "sessions", "%2Ffictional", "00000000-0000-4000-8000-000000000003", "events.jsonl");
      mkdirSync(join(retained, ".."), { recursive: true });
      writeFileSync(events, ""); writeFileSync(retained, "");
      utimesSync(retained, 100, 100); utimesSync(events, 200, 200);
      const executable = join(root, "grok"), nativeExecutable = join(root, "grok-1.0.52-linux-x86_64");
      copyFileSync(SLEEP, nativeExecutable); symlinkSync("grok-1.0.52-linux-x86_64", executable); chmodSync(executable, 0o755);
      try {
        await withWorkspace({ cwd: root, label: "ovis-test-grok-api" }, async (created) => {
          const paneId = created.root_pane.pane_id;
          await herdrRpc("pane.send_text", { pane_id: paneId, text: `${executable} 600 3<${events} 4<${retained}\n` });
          await waitAgent(paneId, "grok");
          let reportSequence = 0;
          const report = (session: string, source = "new") => herdrRpc("pane.report_agent_session", { pane_id: paneId, agent: "grok", source: "herdr:grok", seq: ++reportSequence, agent_session_id: session, session_start_source: source });
          await report(id);
          await withTestServer({ stateDir: join(root, "state"), grokHome: root }, async (app) => {
            const url = app.url(`/api/pane/conversation?pane_id=${encodeURIComponent(paneId)}`);
            const first = await fetch(url), body = await first.json();
            expect([body.source, body.activity, body.turns[0].parts[0].text]).toEqual(["grok-transcript", "working", "fictional prompt"]);
            unlinkSync(nativeExecutable);
            expect((await getJson(url)).source).toBe("grok-transcript");
            expect((await fetch(url, { headers: { "if-none-match": first.headers.get("etag")! } })).status).toBe(304);
            const outputUrl = app.url(`/api/pane/conversation/tool-output?${new URLSearchParams({ pane_id: paneId, ref: body.turns[1].parts[0].output_ref })}`);
            const whole = await fetch(outputUrl);
            expect([whole.headers.get("cache-control"), await whole.text()]).toEqual(["private, no-store", "x".repeat(5000)]);
            appendFileSync(path, output("y".repeat(5000)));
            expect((await fetch(outputUrl)).status).toBe(404);
            const next = await fetch(url);
            expect(next.headers.get("etag")).not.toBe(first.headers.get("etag"));
            appendFileSync(path, event({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "fictional thought" } }));
            const thinking = await fetch(url);
            expect((await thinking.json()).activity).toBe("thinking");
            expect(thinking.headers.get("etag")).not.toBe(next.headers.get("etag"));
            appendFileSync(path, event({ sessionUpdate: "turn_completed" }));
            expect((await getJson(url)).activity).toBe("idle");
            appendFileSync(path, event({ sessionUpdate: "rewind_marker", target_prompt_index: 0 }, true));
            expect((await fetch(`${url}&from=${encodeURIComponent(`${body.history_id}:0`)}`)).status).toBe(409);
            expect((await getJson(url.replace("/api/pane/", "/api/machines/local/pane/"))).turns).toEqual([]);
            const missing = "00000000-0000-4000-8000-000000000002";
            await report(missing, "resume");
            expect((await sessionSnapshot()).panes.find((p) => p.pane_id === paneId)?.agent_session?.value).toBe(id);
            await report(missing);
            await pollUntil(async () => (await sessionSnapshot()).panes.find((p) => p.pane_id === paneId)?.agent_session?.value === missing, "Herdr did not apply the second session report", 5000);
            expect(await getJson(url)).toEqual({ source: "scrollback", turns: [], unavailable: "not_found" });
          });
        });
      } finally { forgetTranscriptState(); }
    });
  }, 20_000);
});

describe("Agy conversation API", () => {
  it.skipIf(process.platform !== "linux")("binds the selected held lock, honors saved rewinds and recovers from an unwritten store", async () => {
    await withTempDir("ovis-agy-contract-", async (root) => {
      const id = "00000000-0000-4000-8000-000000000031";
      const path = join(root, "brain", id, ".system_generated", "logs", "transcript_full.jsonl");
      mkdirSync(join(path, ".."), { recursive: true });
      mkdirSync(join(root, "conversations")); mkdirSync(join(root, "presence"));
      const lock = join(root, "presence", `${id}.lock`);
      writeFileSync(lock, "");
      writeFileSync(join(root, "presence", "00000000-0000-4000-8000-000000000032.lock"), "");
      const executable = join(root, "agy");
      copyFileSync(SLEEP, executable); chmodSync(executable, 0o755);
      let db: Database | undefined, monitor: ConversationMonitor | undefined;
      try {
        await withWorkspace({ cwd: root, label: "ovis-test-agy-api" }, async (created) => {
          const paneId = created.root_pane.pane_id;
          await herdrRpc("pane.send_text", { pane_id: paneId, text: `${executable} 600 3<${lock}\n` });
          await waitAgent(paneId, "agy");
          await withTestServer({ stateDir: join(root, "state") }, async (app) => {
            const url = app.url(`/api/pane/conversation?pane_id=${encodeURIComponent(paneId)}`);
            expect(await getJson(url)).toEqual({ source: "scrollback", turns: [], unavailable: "unreadable" });
            db = new Database(join(root, "conversations", `${id}.db`));
            db.exec("PRAGMA journal_mode=WAL; CREATE TABLE steps(idx INTEGER PRIMARY KEY, status INTEGER NOT NULL DEFAULT 3)");
            expect(await getJson(url)).toMatchObject({ source: "agy-transcript", turns: [] });
            const row = (step_index: number, type: string, content: string) => jsonLine({ step_index, type, status: "DONE", content });
            db.exec("INSERT INTO steps(idx) VALUES (0), (1)");
            writeFileSync(path, row(0, "USER_INPUT", "fictional prompt") + row(1, "GENERIC", "x".repeat(5000)));
            const first = await fetch(url), body = await first.json();
            expect([body.source, body.activity, body.turns[0].parts[0].text]).toEqual(["agy-transcript", "working", "fictional prompt"]);
            expect((await fetch(url, { headers: { "if-none-match": first.headers.get("etag")! } })).status).toBe(304);
            const outputUrl = app.url(`/api/pane/conversation/tool-output?${new URLSearchParams({ pane_id: paneId, ref: body.turns[1].parts[0].output_ref })}`);
            expect(await (await fetch(outputUrl)).text()).toBe("x".repeat(5000));
            db.exec("INSERT INTO steps(idx) VALUES (2)");
            appendFileSync(path, row(2, "PLANNER_RESPONSE", "Finished"));
            const completed = await fetch(url, { headers: { "if-none-match": first.headers.get("etag")! } });
            expect([completed.status, (await completed.json()).activity]).toEqual([200, "idle"]);
            expect(completed.headers.get("etag")).not.toBe(first.headers.get("etag"));
            db.exec("INSERT INTO steps(idx) VALUES (3)");
            appendFileSync(path, row(3, "USER_INPUT", "New work"));
            expect((await getJson(url)).activity).toBe("working");
            const changes: string[] = [];
            monitor = new ConversationMonitor((_pane, signature) => changes.push(signature));
            monitor.watch(paneId);
            const changed = (count: number) => pollUntil(async () => changes.length > count, "Agy catalog change was not pushed", 5000, 20);
            await changed(0);
            const beforeCut = changes.length;
            db.exec("DELETE FROM steps WHERE idx >= 1");
            await changed(beforeCut);
            expect((await getJson(url)).turns).toHaveLength(1);
            expect((await fetch(`${url}&from=${encodeURIComponent(`${body.history_id}:0`)}`)).status).toBe(409);
            expect((await fetch(outputUrl)).status).toBe(404);
            forgetTranscriptState();
            expect((await getJson(url.replace("/api/pane/", "/api/machines/local/pane/"))).turns).toHaveLength(1);
            db.exec("DROP TABLE steps");
            expect(await getJson(url)).toEqual({ source: "scrollback", turns: [], unavailable: "unreadable" });
          });
        });
      } finally { monitor?.stop(); db?.close(); forgetTranscriptState(); }
    });
  }, 20_000);
});

describe("Muse conversation API", () => {
  it.skipIf(process.platform === "win32")("binds the session whose lock names the pane's Muse process, and follows a switch to another session", async () => {
    await withTempDir("ovis-muse-contract-", async (root) => {
      const recorded = readFileSync(join(import.meta.dir, "fixtures", "muse", "recorded-1.4.13.jsonl"), "utf8").split("\n");
      const end = recorded.at(-2)!, live = `${recorded.slice(0, -2).join("\n")}\n`;
      const sessions = join(root, "data", "sessions", "2026", "10", "25");
      const first = join(sessions, "01a17441-bc95-7e23-b488-988dceb829cd"), second = join(sessions, "01a17445-0000-7000-8000-000000000002");
      mkdirSync(first, { recursive: true }); mkdirSync(second);
      const executable = join(root, "muse");
      symlinkSync(SLEEP, executable);
      try {
        await withWorkspace({ cwd: root, label: "ovis-test-muse-api" }, async (created) => {
          const paneId = created.root_pane.pane_id;
          await herdrRpc("pane.send_text", { pane_id: paneId, text: `${executable} 600\n` });
          const pid = await pollUntil(async () => {
            const pane = (await sessionSnapshot()).panes.find((c) => c.pane_id === paneId);
            const info = await herdrRpc<{ process_info?: { foreground_processes?: { pid: number; argv?: string[] }[] } }>("pane.process_info", { pane_id: paneId });
            const hit = info.process_info?.foreground_processes?.find((p) => p.argv?.[0] === executable)?.pid;
            return pane?.agent === "muse" && hit !== undefined ? hit : false;
          }, "fixture Muse process did not start");
          await withTestServer({ stateDir: join(root, "state"), museData: join(root, "data") }, async (app) => {
            const url = app.url(`/api/pane/conversation?pane_id=${encodeURIComponent(paneId)}`);
            writeFileSync(join(first, "session.jsonl"), live);
            writeFileSync(join(first, ".session.lock"), `pid=${pid + 1}\nhost=${hostname()}\n`);
            expect(await getJson(url)).toEqual({ source: "scrollback", turns: [], unavailable: "not_found" });
            writeFileSync(join(first, ".session.lock"), `pid=${pid}\nhost=${hostname()}\n`);
            const { response, body } = await pollUntil(async () => {
              const r = await fetch(url), b = await r.json();
              return b.source === "muse-transcript" ? { response: r, body: b } : false;
            }, "muse-transcript did not appear", 5000, 100);
            expect(body.turns.map((t: { role: string }) => t.role)).toEqual(["user", "assistant", "user", "assistant", "user", "assistant"]);
            expect(body.metadata.model).toBe("muse-spark-1.2");
            expect((await fetch(url, { headers: { "if-none-match": response.headers.get("etag")! } })).status).toBe(304);
            const outputUrl = app.url(`/api/pane/conversation/tool-output?${new URLSearchParams({ pane_id: paneId, ref: "call_01a1744243497078923c0e3306f4900d" })}`);
            expect(await (await fetch(outputUrl)).text()).toBe("ls: missing-folder: No such file or directory\n");
            appendFileSync(join(first, "session.jsonl"), `${end}\n`);
            const prompt = recorded.find((l) => l.includes('"runtime.user_intent.accepted"'))!.replace("01a17441-bc95-7e23-b488-988dceb829cd", "01a17445-0000-7000-8000-000000000002");
            writeFileSync(join(second, "session.jsonl"), `${prompt}\n`);
            writeFileSync(join(second, ".session.lock"), `pid=${pid}\nhost=${hostname()}\n`);
            const switched = await getJson(url);
            expect(switched.turns).toHaveLength(1);
            expect(switched.history_id).not.toBe(body.history_id);
            expect((await fetch(outputUrl)).status).toBe(404);
            const log = join(second, "session.jsonl");
            appendFileSync(log, `${prompt.replace('"runtime.user_intent.accepted"', '"runtime.user_intent.renamed"')}\n`);
            expect(await getJson(url)).toEqual({ source: "scrollback", turns: [], unavailable: "unreadable" });
            writeFileSync(log, `${prompt}\n`);
            expect((await getJson(url)).source).toBe("muse-transcript");
            if (process.getuid?.() !== 0) {
              chmodSync(log, 0);
              expect(await getJson(url)).toEqual({ source: "scrollback", turns: [], unavailable: "unreadable" });
            }
          });
        });
      } finally { forgetTranscriptState(); }
    });
  }, 20_000);
});

describe("single-pane context lookup", () => {
  it.each(["commands", "files"] as const)("rejects an unknown pane on /api/pane/%s with the shared error envelope", async (route) => {
    const response = await fetch(`${base()}/api/pane/${route}?pane_id=w9999:p9999`);
    expect(response.status).toBe(404);
    const body: ApiError = await response.json();
    expect(body.error.code).toBe("pane_not_found");
    expect(typeof body.error.message).toBe("string");
  });
});

describe("GET /api/pane/plan", () => {
  it("requires GET and a pane id with the shared error envelope", async () => {
    for (const [url, method, code] of [
      [`${base()}/api/pane/plan`, "GET", "missing_pane_id"],
      [`${base()}/api/pane/plan?pane_id=w9999:p9999`, "POST", "method_not_allowed"],
    ] as const) {
      const response = await fetch(url, { method });
      expect(response.status).toBe(400);
      const body: ApiError = await response.json();
      expect([body.error.code, typeof body.error.message]).toEqual([code, "string"]);
    }
  });
});

describe("/api/pane/model", () => {
  const post = (body: unknown, path = "/api/pane/model") => postJson(base() + path, body, GUARD);
  const code = async (res: Response) => [res.status, await errCode(res)] as const;

  it("answers a pane whose agent it cannot ask as data 404, and refuses a malformed change before asking herdr", async () => {
    await withWorkspace({ cwd: tmpdir(), label: "ovis-test-pane-model" }, async (owned) => {
      const paneId = owned.root_pane.pane_id;
      expect(await code(await fetch(`${base()}/api/pane/model?pane_id=${paneId}`))).toEqual([404, "no_model_control"]);
      await herdrRpc("pane.report_agent", { pane_id: paneId, source: "ovis-test", agent: "claude", state: "idle" });
      expect(await code(await fetch(`${base()}/api/machines/local/pane/model?pane_id=${paneId}`))).toEqual([404, "model_in_terminal"]);
      expect(await code(await post({ pane_id: paneId, model: "opus" }))).toEqual([404, "model_in_terminal"]);
      expect(await code(await post({ pane_id: paneId, model: "opus" }, "/api/machines/local/pane/model"))).toEqual([404, "model_in_terminal"]);
    });
    expect(await code(await fetch(`${base()}/api/pane/model`))).toEqual([400, "missing_pane_id"]);
    expect(await code(await post({ model: "opus" }))).toEqual([400, "missing_pane_id"]);
    expect(await code(await post({ pane_id: "w9999:p9999", model: "opus", effort: "high" }))).toEqual([400, "invalid_model_change"]);
    expect(await code(await fetch(`${base()}/api/pane/model?pane_id=w9999:p9999`, { method: "PUT" }))).toEqual([400, "method_not_allowed"]);
  });
});

describe("Devin conversation API", () => {
  it("keeps the terminal fallback rather than guessing a shell pane's session", async () => {
    await withTempDir("ovis-devin-contract-", async (state) => {
      await withWorkspace({ cwd: state, label: "ovis-test-devin-identity" }, async (created) => {
        const paneId = created.root_pane.pane_id;
        const pane = (await sessionSnapshot()).panes.find((entry) => entry.pane_id === paneId)!;
        const cwd = pane.foreground_cwd || pane.cwd;
        if (!cwd) throw new Error("test pane has no working directory");
        const dbPath = join(state, "sessions.db");
        const db = new Database(dbPath);
        try {
          db.exec("CREATE TABLE sessions(id TEXT, working_directory TEXT, main_chain_id INTEGER, hidden INTEGER, model TEXT)");
          db.query("INSERT INTO sessions VALUES ('synthetic', ?, NULL, 0, NULL)").run(cwd);
        } finally { db.close(); }
        await herdrRpc("pane.report_agent", { pane_id: paneId, source: "manual", agent: "devin", state: "idle" });
        await withTestServer({ stateDir: state, devinDbPath: dbPath }, async (bridge) => {
          const response = await bridge.fetch(`/api/pane/conversation?pane_id=${encodeURIComponent(paneId)}`);
          expect([response.status, await response.json()]).toEqual([200, { source: "scrollback", turns: [] }]);
        });
      });
    });
  });
});

describe("native tool call id and state on GET /api/pane/conversation", () => {
  it.skipIf(process.platform !== "linux")("carries Claude's id and recorded outcome, Codex's id and pending only, and neither for another agent", async () => {
    await withTempDir("herdr-web-ui-call-state-contract-", async (root) => {
      const cwd = realpathSync(root);
      const claudeId = "6f1c2a9e-0b7d-4c3e-8a51-2d9f0e7b4c11";
      const claudeFile = join(cwd, ".claude", "projects", claudeProjectDir(cwd), `${claudeId}.jsonl`);
      const codexHome = join(cwd, "codex");
      const codexFile = join(codexHome, "sessions", "2026", "10", "21", "rollout-2026-10-21T09-00-00-00000000-0000-4000-8000-000000000014.jsonl");
      const ompFile = join(cwd, ".omp", "agent", "sessions", "-call-state", "2026-10-21T00-00-00-000Z_omp-call-state.jsonl");
      for (const file of [claudeFile, codexFile, ompFile]) mkdirSync(join(file, ".."), { recursive: true });
      const todos = { todos: [{ content: "Read", status: "completed", activeForm: "Reading" }] };
      const claudeUse = (id: string) => jsonLine({ type: "assistant", timestamp: "2026-10-21T09:00:01.000Z", message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id, name: "TodoWrite", input: todos }] } });
      const claudeResult = (id: string, content: string, isError?: boolean) => jsonLine({ type: "user", timestamp: "2026-10-21T09:00:02.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, ...(isError === undefined ? {} : { is_error: isError }) }] } });
      writeFileSync(claudeFile, jsonLine({ type: "user", timestamp: "2026-10-21T09:00:00.000Z", message: { role: "user", content: "plan it" } }) + claudeUse("toolu_ok") + claudeUse("toolu_err") + claudeUse("toolu_wait"));
      const codexCall = (id: string, kind: "function_call" | "custom_tool_call") => jsonLine({ type: "response_item", timestamp: "2026-10-21T09:00:01.000Z", payload: kind === "function_call"
        ? { type: kind, call_id: id, name: "update_plan", arguments: JSON.stringify({ plan: [{ step: "Read", status: "completed" }] }) }
        : { type: kind, call_id: id, name: "apply_patch", input: "*** Begin Patch\n*** End Patch" } });
      const codexOutput = (id: string, kind: "function_call_output" | "custom_tool_call_output", output: string) => jsonLine({ type: "response_item", timestamp: "2026-10-21T09:00:02.000Z", payload: { type: kind, call_id: id, output } });
      writeFileSync(codexFile, jsonLine({ type: "session_meta", payload: { id: "00000000-0000-4000-8000-000000000014", timestamp: "2026-10-21T09:00:00.000Z", cwd, source: "cli" } })
        + jsonLine({ type: "event_msg", timestamp: "2026-10-21T09:00:00.000Z", payload: { type: "user_message", message: "plan it" } })
        + codexCall("call_fn", "function_call") + codexCall("call_custom", "custom_tool_call") + codexCall("call_fail_text", "function_call"));
      writeFileSync(ompFile, [
        { type: "session", version: 3, id: "omp-call-state", cwd },
        { type: "message", id: "u1", parentId: null, timestamp: "2026-10-21T09:00:00.000Z", message: { role: "user", content: [{ type: "text", text: "plan it" }] } },
        { type: "message", id: "a1", parentId: "u1", timestamp: "2026-10-21T09:00:01.000Z", message: { role: "assistant", content: [{ type: "toolCall", id: "omp_call_1", name: "todo", arguments: { op: "init", list: [{ phase: "Plan", items: ["Read"] }] } }] } },
        { type: "message", id: "r1", parentId: "a1", timestamp: "2026-10-21T09:00:02.000Z", message: { role: "toolResult", toolCallId: "omp_call_1", toolName: "todo", isError: false, content: [{ type: "text", text: "Overall: 0/1 done.\n  Plan:\n    - [ ] Read" }] } },
      ].map(jsonLine).join(""));
      const workspaces: string[] = [];
      let seq = Date.now() * 1000;
      const makePane = async (suffix: string) => { const c = await workspaceCreate({ cwd, label: `herdr-web-ui-test-call-state-${suffix}` }); workspaces.push(c.workspace.workspace_id); return c.root_pane.pane_id; };
      await withEnv({ HOME: cwd }, async () => {
        try {
          forgetTranscriptState();
          const claude = await makePane("claude");
          await herdrRpc("pane.report_agent", { pane_id: claude, source: "manual", agent: "claude", state: "idle" });
          await herdrRpc("pane.report_agent_session", { pane_id: claude, source: "herdr:claude", agent: "claude", seq: ++seq, agent_session_id: claudeId });
          mkdirSync(join(cwd, "bin"));
          const codexExe = join(cwd, "bin", "codex"), ompExe = join(cwd, "bin", "omp");
          for (const exe of [codexExe, ompExe]) { copyFileSync(SLEEP, exe); chmodSync(exe, 0o755); }
          const codex = await makePane("codex"), omp = await makePane("omp");
          await herdrRpc("pane.send_text", { pane_id: codex, text: `${codexExe} 600 3<${codexFile}\n` });
          await herdrRpc("pane.send_text", { pane_id: omp, text: `HOME='${cwd}' exec '${ompExe}' 600\n` });
          await Promise.all([waitAgent(codex, "codex"), waitAgent(omp, "omp")]);
          await herdrRpc("pane.report_agent", { pane_id: omp, source: "herdr:omp", agent: "omp", state: "idle", seq: ++seq });
          await herdrRpc("pane.report_agent_session", { pane_id: omp, source: "herdr:omp", agent: "omp", seq: ++seq, agent_session_path: ompFile, session_start_source: "startup" });
          await withTestServer({ stateDir: join(cwd, "state"), codexHome }, async (app) => {
            const tools = async (paneId: string, source: string) => {
              const res = await app.fetch(`/api/pane/conversation?pane_id=${encodeURIComponent(paneId)}`);
              expect(res.status).toBe(200);
              const body = await res.json() as { source: string; turns: { parts: Record<string, unknown>[] }[] };
              expect(body.source).toBe(source);
              return body.turns.flatMap((t) => t.parts).filter((p) => p["kind"] === "tool");
            };
            const idState = (parts: Record<string, unknown>[]) => parts.map((p) => [p["call_id"], "state" in p ? p["state"] : "omitted"]);
            expect(idState(await tools(claude, "claude-transcript"))).toEqual([["toolu_ok", "pending"], ["toolu_err", "pending"], ["toolu_wait", "pending"]]);
            expect(idState(await tools(codex, "codex-transcript"))).toEqual([["call_fn", "pending"], ["call_custom", "pending"], ["call_fail_text", "pending"]]);
            appendFileSync(claudeFile, claudeResult("toolu_ok", "") + claudeResult("toolu_err", "<tool_use_error>InputValidationError</tool_use_error>", true));
            expect(idState(await tools(claude, "claude-transcript"))).toEqual([["toolu_ok", "ok"], ["toolu_err", "error"], ["toolu_wait", "pending"]]);
            appendFileSync(codexFile, codexOutput("call_fn", "function_call_output", "") + codexOutput("call_custom", "custom_tool_call_output", "applied")
              + codexOutput("call_fail_text", "function_call_output", "Error: plan update failed\nProcess exited with code 1"));
            expect(idState(await tools(codex, "codex-transcript"))).toEqual([["call_fn", "omitted"], ["call_custom", "omitted"], ["call_fail_text", "omitted"]]);
            const ompTools = await tools(omp, "omp-transcript");
            expect(ompTools).toHaveLength(1);
            expect(["call_id" in ompTools[0]!, "state" in ompTools[0]!]).toEqual([false, false]);
          });
        } finally { for (const id of workspaces) await workspaceClose(id); forgetTranscriptState(); }
      });
    });
  }, 20_000);
});

describe("a Claude bash-mode command on GET /api/pane/conversation", () => {
  it("answers it as one shell part, and leaves out the streams Claude Code has not recorded yet", async () => {
    const user = (content: string, second: number) => jsonLine({ type: "user", timestamp: `2026-10-27T03:00:0${second}.000Z`, message: { role: "user", content } });
    const content = user('<bash-input>echo "Hello"</bash-input>', 0) + user("<bash-stdout>Hello</bash-stdout><bash-stderr></bash-stderr>", 1)
      + user("<bash-input>ls missing</bash-input>", 2) + user("<bash-stdout></bash-stdout><bash-stderr>ls: missing: No such file or directory</bash-stderr>", 3)
      + user("<bash-input>sleep 60</bash-input>", 4);
    await withClaudeTranscript("herdr-web-ui-bash-mode-contract-", "3b7e9c2a-5d14-4f8b-9a63-0c2e7f1d8b45", content, "herdr-web-ui-test-bash-mode", async ({ paneId, app }) => {
      const response = await fetch(`${app.baseUrl}/api/pane/conversation?pane_id=${encodeURIComponent(paneId)}`);
      expect(response.status).toBe(200);
      const body = await response.json() as { source: string; turns: { role: string; parts: unknown[] }[] };
      expect(body.source).toBe("claude-transcript");
      expect(body.turns.map((turn) => [turn.role, turn.parts])).toEqual([
        ["user", [{ kind: "shell", command: 'echo "Hello"', stdout: "Hello", stderr: "" }]],
        ["user", [{ kind: "shell", command: "ls missing", stdout: "", stderr: "ls: missing: No such file or directory" }]],
        ["user", [{ kind: "shell", command: "sleep 60" }]],
      ]);
    });
  }, 20_000);
});

describe("GET /api/pane/conversation/search", () => {
  it("finds a Claude pane's messages and answers on every page, never a tool's output, and goes on from its cursor", async () => {
    const at = (n: number, step: number) => new Date(Date.parse("2026-10-27T03:00:00.000Z") + (n * 4 + step) * 1000).toISOString();
    const content = Array.from({ length: 120 }, (_, n) => [
      { type: "user", timestamp: at(n, 0), uuid: `u${n}`, message: { role: "user", content: n === 5 ? "Why does the deploy script fail?" : `prompt ${n}` } },
      { type: "assistant", timestamp: at(n, 1), uuid: `c${n}`, message: { role: "assistant", content: [{ type: "tool_use", id: `toolu_${n}`, name: "Bash", input: { command: "make" } }] } },
      { type: "user", timestamp: at(n, 2), uuid: `r${n}`, message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${n}`, content: "the deploy script printed this" }] } },
      { type: "assistant", timestamp: at(n, 3), uuid: `a${n}`, message: { role: "assistant", content: [{ type: "text", text: n === 110 ? "The deploy script needs its token." : `answer ${n}` }] } },
    ].map((l) => JSON.stringify(l)).join("\n")).join("\n") + "\n";
    await withClaudeTranscript("herdr-web-ui-search-contract-", "5c1d7e3f-2a48-4b96-8e05-9f3a6c2d1b74", content, "herdr-web-ui-test-conversation-search", async ({ paneId, app }) => {
      const ask = (query: Record<string, string>) => fetch(`${app.baseUrl}/api/pane/conversation/search?${new URLSearchParams({ pane_id: paneId, ...query })}`);
      const found: { role: string; before: string; match: string; after: string }[] = [];
      let answer = await (await ask({ q: "Deploy  Script" })).json() as { history_id: string; cursor: string | null; matches: typeof found };
      for (let asked = 1; ; asked++) {
        found.push(...answer.matches.map(({ role, before, match, after }) => ({ role, before, match, after })));
        if (answer.cursor === null) break;
        expect(asked).toBeLessThan(5);
        answer = await (await ask({ q: "Deploy  Script", before: answer.cursor, history_id: answer.history_id })).json() as typeof answer;
      }
      expect(found).toEqual([
        { role: "assistant", before: "The ", match: "deploy script", after: " needs its token." },
        { role: "user", before: "Why does the ", match: "deploy script", after: " fail?" },
      ]);
      expect((await ask({ q: "deploy", before: "0", history_id: "another" })).status).toBe(409);
      expect((await ask({ q: " " })).status).toBe(400);
    });
  }, 20_000);
});

describe("usage API", () => {
  const usageBase = (home: string, overrides: Partial<NonNullable<ConstructorParameters<typeof UsageService>[0]>> = {}) => ({
    home, env: {}, platform: "linux" as const, now: () => Date.parse("2026-10-06T00:00:00Z"),
    keychain: async () => ({ status: "missing" as const }), run: async () => null, has: () => true,
    fetch: async () => { throw new Error("unexpected usage fetch"); }, ...overrides,
  });

  it("serves Antigravity's limits from its own CLI on Linux without secret-tool, and names no missing command", async () => {
    await withTempDir("herdr-usage-antigravity-cli-", async (usageState) => {
      mkdirSync(join(usageState, ".gemini", "antigravity-cli"), { recursive: true });
      const usage = new UsageService(usageBase(usageState, {
        keychain: async () => { throw new Error("usage must not read Antigravity's sign-in"); },
        run: async (argv) => argv[0] === "agy" ? JSON.stringify({ status: "SUCCESS", command: { data: { groups: [{ buckets: [{ id: "gemini-weekly", remaining_fraction: 0.5 }] }] } } }) : null,
        has: (cmd) => cmd !== "secret-tool",
        fetch: async () => { throw new Error("usage must not ask Antigravity's quota service"); },
      }), USAGE_PROVIDERS.filter((p) => p.id === "antigravity"));
      await withTestServer({ stateDir: usageState, usage }, async (app) => {
        const response = await app.fetch("/api/usage");
        expect(response.status).toBe(200);
        const report: UsageReport = await response.json();
        expect(report.providers).toMatchObject([{ id: "antigravity", problem: null, windows: [{ kind: "week", used_percent: 50 }] }]);
        expect(report).not.toHaveProperty("missing_commands");
      });
    });
  });

  it("returns OpenCode Go windows without exposing its credential", async () => {
    await withTempDir("herdr-opencode-contract-", async (usageState) => {
      const token = "oc_sk_contract_only";
      const usage = new UsageService(usageBase(usageState, {
        env: { OPENCODE_API_KEY: token },
        fetch: async (url, init) => {
          expect([url, new Headers(init.headers).get("authorization")]).toEqual(["https://opencode.ai/zen/go/v1/usage", `Bearer ${token}`]);
          return Response.json({ usage: { rolling: { percent: 12, resetsAt: "2026-10-06T01:00:00Z" }, weekly: { percent: 34 }, monthly: { percent: 56 } } });
        },
      }), USAGE_PROVIDERS.filter((p) => p.id === "opencode"));
      await withTestServer({ stateDir: usageState, usage, token: "report-token" }, async (app) => {
        expect((await app.fetch("/api/usage")).status).toBe(401);
        const response = await app.fetch("/api/usage", { headers: { authorization: "Bearer report-token" } });
        expect(response.status).toBe(200);
        const body = await response.text();
        expect(body).not.toContain(token);
        expect(body).not.toContain(usageState);
        expect((JSON.parse(body) as UsageReport).providers).toMatchObject([{
          id: "opencode", account: null, plan: "Go", problem: null,
          windows: [{ kind: "session", used_percent: 12, resets_at: "2026-10-06T01:00:00.000Z" }, { kind: "week", used_percent: 34 }, { kind: "month", used_percent: 56 }],
        }]);
      });
    });
  });

  it("returns a Claude account from Oh My Pi's record of its limits, named as that record, without Oh My Pi's sign-in", async () => {
    await withTempDir("herdr-usage-recorded-contract-", async (usageState) => {
      const now = Date.parse("2026-10-06T00:00:00Z"), secret = "omp-sign-in-contract-only", account = "11111111-2222-4333-8444-555555555555";
      mkdirSync(join(usageState, ".omp", "agent"), { recursive: true });
      const store = new Database(join(usageState, ".omp", "agent", "agent.db"), { create: true });
      store.exec(`
        CREATE TABLE usage_history (id INTEGER PRIMARY KEY AUTOINCREMENT, recorded_at INTEGER NOT NULL, provider TEXT NOT NULL, account_key TEXT NOT NULL, email TEXT, account_id TEXT, limit_id TEXT NOT NULL, label TEXT NOT NULL, window_label TEXT, used_fraction REAL, status TEXT, resets_at INTEGER);
        CREATE INDEX idx_usage_history_recorded ON usage_history(recorded_at);
        CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY, provider TEXT NOT NULL, credential_type TEXT NOT NULL, data TEXT NOT NULL);
        INSERT INTO auth_credentials (provider, credential_type, data) VALUES ('anthropic', 'oauth', '{"access":"${secret}"}');
        INSERT INTO usage_history (recorded_at, provider, account_key, email, account_id, limit_id, label, used_fraction, status, resets_at)
          VALUES (${now - 4 * 60_000}, 'anthropic', 'oauth|account:${account}|email:me@example.com', 'me@example.com', '${account}', 'anthropic:5h', 'Claude 5 Hour', 0.42, 'ok', ${now + 3 * 3600_000});
      `);
      store.close();
      const usage = new UsageService(usageBase(usageState, { now: () => now }), USAGE_PROVIDERS.filter((p) => p.id === "claude"));
      await withTestServer({ stateDir: usageState, usage }, async (app) => {
        const response = await app.fetch("/api/usage");
        expect(response.status).toBe(200);
        const body = await response.text();
        expect(body).not.toContain(secret);
        expect((JSON.parse(body) as UsageReport).providers).toEqual([{
          id: "claude", key: `claude:${account}`, account: "me@example.com", plan: null, problem: null, checked_at: "2026-10-05T23:56:00.000Z",
          windows: [{ kind: "session", scope: null, used_percent: 42, resets_at: "2026-10-06T03:00:00.000Z", starts_at: "2026-10-05T22:00:00.000Z" }],
          recorded: { by: "omp", stale: false, signed_in: false },
        }]);
      });
    });
  });

  it("answers the report and keeps it behind the token gate", async () => {
    await withTempDir("herdr-usage-auth-", async (usageState) => {
      const usage = new UsageService(undefined, []);
      await withTestServer({ stateDir: usageState, usage }, async (open) => {
        await withTestServer({ stateDir: usageState, usage, token: "test-usage-token" }, async (gated) => {
          const answered = await open.fetch("/api/usage");
          expect([answered.status, answered.headers.get("cache-control")]).toEqual([200, "no-store"]);
          expect(await answered.json() as UsageReport).toEqual({ server_time: expect.any(String), providers: [] });
          expect((await gated.fetch("/api/usage")).status).toBe(401);
          expect((await gated.fetch("/api/usage", { headers: { authorization: "Bearer test-usage-token" } })).status).toBe(200);
        });
      });
    });
  });
});

describe("system API", () => {
  const report: SystemReport = { sampled_at: 1, platform: "linux", uptime_s: 5, cpu_count: 2, cpu_percent: 10, memory: null, load: null, disks: [] };
  const sampler = { read: async () => report };

  it("answers GET without caching, keeps it behind the token gate, and takes the bridge token too", async () => {
    await withTempDir("herdr-system-contract-", async (dir) => {
      const bridge = "b".repeat(64);
      await withTestServer({ stateDir: dir, system: sampler }, async (open) => {
        await withTestServer({ stateDir: dir, system: sampler, token: "system-test-token", bridgeToken: bridge }, async (gated) => {
          await withTestServer({ stateDir: dir, system: null }, async (machineServer) => {
            const answered = await open.fetch("/api/system");
            expect([answered.status, answered.headers.get("cache-control"), await answered.json()]).toEqual([200, "no-store", report]);
            expect((await gated.fetch("/api/system")).status).toBe(401);
            expect((await gated.fetch("/api/system", { headers: { authorization: "Bearer system-test-token" } })).status).toBe(200);
            expect((await gated.fetch("/api/system", { headers: { authorization: `Bearer ${bridge}` } })).status).toBe(200);
            expect((await gated.fetch("/api/system", { method: "POST", headers: { authorization: `Bearer ${bridge}` } })).status).toBe(401);
            expect((await open.fetch("/api/system", { method: "POST", headers: { origin: open.baseUrl } })).status).toBe(405);
            expect((await machineServer.fetch("/api/system")).status).toBe(404);
          });
        });
      });
    });
  });
});

describe("voice API", () => {
  it("keeps the key on the server, refuses cross-site writes and streams a transcript", async () => {
    await withTempDir("herdr-voice-contract-", async (voiceState) => {
      const key = "sk-contract-0123456789";
      const provider = Bun.serve({
        port: 0, hostname: "127.0.0.1",
        async fetch(request) {
          if (new URL(request.url).pathname !== "/v1/audio/transcriptions") return new Response("not found", { status: 404 });
          expect(request.headers.get("authorization")).toBe(`Bearer ${key}`);
          await request.formData();
          return new Response(`data: ${JSON.stringify({ type: "transcript.text.done", text: "git status" })}\n\n`, { headers: { "content-type": "text/event-stream" } });
        },
      });
      try {
        const voice = new VoiceService({ stateDir: voiceState, env: { OVIS_OPENAI_BASE_URL: `http://127.0.0.1:${provider.port}/v1` }, fetch });
        await withTestServer({ stateDir: voiceState, voice }, async (open) => {
          await withTestServer({ stateDir: voiceState, voice, token: "test-voice-token" }, async (gated) => {
            expect((await gated.fetch("/api/voice")).status).toBe(401);
            expect(await getJson(open.url("/api/voice"))).toMatchObject({ configured: false, source: null });
            expect((await postJson(open.url("/api/voice/config"), { api_key: key }, { "sec-fetch-site": "cross-site" }, "PUT")).status).toBe(403);
            expect((await postJson(open.url("/api/voice/config"), { api_key: key }, {}, "PUT")).status).toBe(200);
            const status = await (await open.fetch("/api/voice")).text();
            expect(JSON.parse(status)).toMatchObject({ configured: true, source: "file" });
            expect(status).not.toContain(key);
            expect(statSync(join(voiceState, "voice.json")).mode & 0o777).toBe(0o600);
            const form = new FormData();
            form.append("audio", new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" }), "voice.webm");
            form.append("mode", "chat"); form.append("polish", "0");
            const transcribed = await open.fetch("/api/voice/transcribe", { method: "POST", body: form });
            expect(transcribed.headers.get("content-type")).toContain("application/x-ndjson");
            expect((await transcribed.text()).trim().split("\n").map((l) => JSON.parse(l))).toEqual([{ type: "done", text: "git status" }]);
          });
        });
      } finally { provider.stop(true); }
    });
  });
});

describe("update API", () => {
  it("reports unmanaged servers without performing network discovery", async () => {
    const response = await fetch(`${base()}/api/updates`);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect((await response.json() as { managed: boolean }).managed).toBe(false);
  });

  it("answers what the available update brings, and nothing where no supervisor told it", async () => {
    const none = await fetch(`${base()}/api/updates/notes`);
    expect([none.status, none.headers.get("cache-control"), await none.json()]).toEqual([200, "no-store", { revision: null, releases: [], omitted: 0 }]);
    expect((await fetch(`${base()}/api/updates/notes`, { method: "POST", headers: { "x-herdr-update": "1" } })).status).toBe(405);
    const notes: UpdateNotes = { revision: "b".repeat(40), releases: [{ version: "9.9.9", date: "2026-10-07", notes: "### Added\n- A thing." }], omitted: 2 };
    await withTestServer({ prefix: "herdr-update-notes-", updates: { status: () => ({ ...unmanagedUpdateStatus(), managed: true, available: true }), notes: () => notes, installed: noInstalledNotes, request() {} } }, async (managed) => {
      expect(await getJson(managed.url("/api/updates/notes"))).toEqual(notes);
    });
  });

  it("tells the served build's commit once it differs from the running revision", async () => {
    const running = "a".repeat(40), moved = "d".repeat(40);
    let head: string | null = running;
    await withTestServer({ prefix: "herdr-update-checkout-", updates: { status: () => ({ ...unmanagedUpdateStatus(), managed: true, current_revision: running }), notes: noUpdateNotes, installed: noInstalledNotes, request() {}, servedRevision: async () => head } }, async (managed) => {
      const read = () => getJson<{ served_revision?: string | null }>(managed.url("/api/updates"));
      expect((await read()).served_revision).toBeNull();
      head = moved; expect((await read()).served_revision).toBe(moved);
      head = null; expect((await read()).served_revision).toBeNull();
    });
    expect((await getJson<{ served_revision?: string | null }>(`${base()}/api/updates`)).served_revision).toBeUndefined();
  });

  it("answers what the last update brought, and nothing where no update was installed", async () => {
    const none = await fetch(`${base()}/api/updates/installed`);
    expect([none.status, none.headers.get("cache-control"), await none.json()]).toEqual([200, "no-store", { revision: null, version: null, previous_version: null, installed_at: null, releases: [], omitted: 0 }]);
    expect((await fetch(`${base()}/api/updates/installed`, { method: "POST", headers: { "x-herdr-update": "1" } })).status).toBe(405);
    const installed: InstalledNotes = { revision: "c".repeat(40), version: "9.9.9", previous_version: "9.9.8", installed_at: "2026-10-07T00:00:00.000Z",
      releases: [{ version: "9.9.9", date: "2026-10-07", notes: "### Added\n- A thing.", summary: { en: { new: ["A thing."] }, ko: { new: ["기능 하나."] } } }], omitted: 0 };
    await withTestServer({ prefix: "herdr-update-installed-", updates: { status: () => ({ ...unmanagedUpdateStatus(), managed: true }), notes: noUpdateNotes, installed: () => installed, request() {} } }, async (managed) => {
      expect(await getJson(managed.url("/api/updates/installed"))).toEqual(installed);
    });
  });

  it("refuses cross-site/form update requests and unmanaged installs", async () => {
    for (const headers of [{}, { "x-herdr-update": "1", origin: "https://untrusted.invalid" }, { "x-herdr-update": "1", "sec-fetch-site": "cross-site" }] as Record<string, string>[]) {
      expect((await fetch(`${base()}/api/updates/install`, { method: "POST", headers })).status).toBe(403);
    }
    const response = await fetch(`${base()}/api/updates/install`, { method: "POST", headers: { "x-herdr-update": "1" } });
    expect([response.status, await errCode(response)]).toEqual([409, "updates_unmanaged"]);
  });

  it("installs only the revision the request names, and tells a release that moved later in the status", async () => {
    const offered = "a".repeat(40), moved = "b".repeat(40);
    let status: UpdateStatus = { ...unmanagedUpdateStatus(), managed: true, blocked_reason: null, available: true, latest_revision: offered, latest_version: "9.9.9", current_revision: "c".repeat(40), revision_bound_install: true };
    const requests: unknown[] = [];
    await withTestServer({ prefix: "herdr-update-bound-", updates: { status: () => status, notes: noUpdateNotes, installed: noInstalledNotes, request: (req) => { requests.push(req); } } }, async (managed) => {
      const install = (body: string | undefined, headers: Record<string, string> = { "x-herdr-update": "1", ...JSON_CT }) =>
        managed.fetch("/api/updates/install", { method: "POST", headers, ...(body === undefined ? {} : { body }) });
      for (const body of [undefined, "{}", "not json", JSON.stringify({ expected_revision: "abc" }), JSON.stringify({ expected_revision: offered, pad: "x".repeat(1100) })]) {
        const res = await install(body);
        expect([res.status, await errCode(res)]).toEqual([400, "invalid_update_install"]);
      }
      for (const headers of [JSON_CT, { "x-herdr-update": "1", origin: "https://untrusted.invalid" }, { "x-herdr-update": "1", "sec-fetch-site": "cross-site" }] as Record<string, string>[]) {
        expect((await install(JSON.stringify({ expected_revision: offered }), headers)).status).toBe(403);
      }
      expect((await getJson<UpdateStatus>(managed.url("/api/updates"))).revision_bound_install).toBe(true);
      expect(requests).toEqual([]);
      status = { ...status, latest_revision: moved };
      const stale = await install(JSON.stringify({ expected_revision: offered }));
      expect([stale.status, await errCode(stale), requests]).toEqual([409, "update_offer_changed", []]);
      status = { ...status, latest_revision: offered };
      const accepted = await install(JSON.stringify({ expected_revision: offered }));
      expect(accepted.status).toBe(202);
      const { install_id } = await accepted.json() as { install_id: string };
      expect(requests).toEqual([{ command: "install", expected_revision: offered, install_id }]);
      status = { ...status, phase: "error", latest_revision: moved, error_code: "update_offer_changed", error: "A different release is on offer than the one asked for, so nothing was installed. Review it, then update again." };
      expect(await getJson(managed.url("/api/updates"))).toMatchObject({ phase: "error", error_code: "update_offer_changed", latest_revision: moved });
      status = { ...status, phase: "idle", error: null, error_code: null, revision_bound_install: undefined };
      const older = await install(JSON.stringify({ expected_revision: moved }));
      expect([older.status, await errCode(older)]).toEqual([409, "update_restart_required"]);
      expect((await managed.fetch("/api/updates/check", { method: "POST", headers: { "x-herdr-update": "1" } })).status).toBe(202);
      expect(requests).toEqual([{ command: "install", expected_revision: offered, install_id }, { command: "check" }]);
    });
  });

  it("keeps status and update actions behind the token gate", async () => {
    await withTestServer({ prefix: "herdr-update-auth-", token: "test-update-token" }, async (protectedServer) => {
      for (const path of ["/api/updates", "/api/updates/notes", "/api/updates/installed", "/api/updates/check", "/api/updates/install", "/api/updates/cancel"]) {
        const method = ["/api/updates/check", "/api/updates/install", "/api/updates/cancel"].includes(path) ? "POST" : "GET";
        expect((await protectedServer.fetch(path, { method, headers: { "x-herdr-update": "1" } })).status).toBe(401);
      }
      for (const method of ["GET", "POST"]) {
        expect((await protectedServer.fetch("/api/herdr/update", { method, headers: { "x-herdr-update": "1" } })).status).toBe(401);
      }
    });
  });

  it("lets the connection server's bridge token read the update status and install the offer, and nothing else of it", async () => {
    const offered = "a".repeat(40), bridge = "b".repeat(64), requests: unknown[] = [];
    const status: UpdateStatus = { ...unmanagedUpdateStatus(), managed: true, blocked_reason: null, available: true, latest_revision: offered, latest_version: "9.9.9", revision_bound_install: true };
    await withTestServer({ prefix: "herdr-update-bridge-", token: "own-token", bridgeToken: bridge,
      updates: { status: () => status, notes: noUpdateNotes, installed: noInstalledNotes, request: (req) => { requests.push(req); } } }, async (own) => {
      const send = (method: string, path: string, authorization: string, body?: string) =>
        own.fetch(path, { method, ...(body === undefined ? {} : { body }), headers: { authorization, "x-herdr-update": "1", ...JSON_CT } });
      const call = (path: string, auth: string, body?: string) => send(body === undefined && path !== "/api/updates/check" ? "GET" : "POST", path, auth, body);
      expect(await (await call("/api/updates", `Bearer ${bridge}`)).json()).toMatchObject({ managed: true, available: true, latest_revision: offered });
      const told = await (await call("/api/updates", `Bearer ${bridge}`)).json() as UpdateStatus;
      expect(told.port).toBe(own.server.port);
      expect(told.serving_url === null || typeof told.serving_url === "string").toBe(true);
      expect((await call("/api/access", `Bearer ${bridge}`)).status).toBe(401);
      const owner = await (await call("/api/updates", "Bearer own-token")).json() as UpdateStatus;
      expect(owner).toMatchObject({ managed: true, latest_revision: offered });
      expect("port" in owner || "serving_url" in owner).toBe(false);
      expect((await call("/api/updates/install", `Bearer ${bridge}`, "{}")).status).toBe(400);
      expect(requests).toEqual([]);
      const granted = await call("/api/updates/install", `Bearer ${bridge}`, JSON.stringify({ expected_revision: offered }));
      expect(granted.status).toBe(202);
      const { install_id } = await granted.json() as { install_id: string };
      expect(requests).toEqual([{ command: "install", expected_revision: offered, install_id }]);
      status.phase = "building";
      expect((await call("/api/updates/cancel", `Bearer ${bridge}`, JSON.stringify({ install_id }))).status).toBe(409);
      status.install_cancellable = true;
      expect((await call("/api/updates/cancel", `Bearer ${bridge}`, "{}")).status).toBe(400);
      expect((await call("/api/updates/cancel", `Bearer ${bridge}`, JSON.stringify({ install_id }))).status).toBe(202);
      expect(requests.at(-1)).toEqual({ command: "cancel", install_id });
      status.phase = "idle"; requests.splice(1);
      expect((await call("/api/updates", `Bearer ${"c".repeat(64)}`)).status).toBe(401);
      for (const path of ["/api/updates/notes", "/api/updates/installed", "/api/updates/check", "/api/herdr/update"]) expect((await call(path, `Bearer ${bridge}`)).status).toBe(401);
      const install = JSON.stringify({ expected_revision: offered });
      for (const [method, path, body] of [["GET", "/api/updates?anything=1"], ["HEAD", "/api/updates"], ["POST", "/api/updates", install], ["DELETE", "/api/updates"],
        ["GET", "/api/updates/install"], ["PUT", "/api/updates/install", install], ["POST", "/api/updates/install?anything=1", install],
        ["GET", "/api/updates/cancel"], ["POST", "/api/updates/cancel?anything=1", ""]] as const) {
        expect({ method, path, status: (await send(method, path, `Bearer ${bridge}`, body)).status }).toEqual({ method, path, status: 401 });
      }
      expect(requests).toHaveLength(1);
    });
  });

  it("offers no herdr update on a server started without the updater", async () => {
    const response = await fetch(`${base()}/api/herdr/update`);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json() as HerdrUpdateStatus).toMatchObject({ supported: false, phase: "idle", output: null });
    expect((await fetch(`${base()}/api/herdr/update`, { method: "POST" })).status).toBe(403);
    const refused = await fetch(`${base()}/api/herdr/update`, { method: "POST", headers: { "x-herdr-update": "1" } });
    expect([refused.status, await errCode(refused)]).toEqual([409, "herdr_update_unsupported"]);
  });

  it("updates herdr through the server and reports what herdr said", async () => {
    await withTempDir("herdr-update-api-", async (state) => {
      const standIn = join(state, "herdr");
      writeFileSync(standIn, [
        "#!/bin/sh", `echo "$*" >> '${join(state, "calls")}'`, 'case "$1" in',
        `  status) echo '{"client":{"version":"0.9.3","binary":"${standIn}"},"server":{"running":true,"version":"0.9.3","capabilities":{"live_handoff":true}},"update":{"server_binary_stale":false}}' ;;`,
        "  update) echo 'already up to date (0.9.3)' >&2 ;;", "  *) exit 2 ;;", "esac", "",
      ].join("\n"), { mode: 0o755 });
      await withTestServer({ stateDir: state, herdrUpdate: new HerdrUpdater({ bin: standIn }) }, async (app) => {
        const url = app.url("/api/herdr/update");
        expect(await getJson<HerdrUpdateStatus>(url)).toMatchObject({ supported: true, phase: "idle", server_version: "0.9.3", binary_version: "0.9.3", stale: false });
        expect((await fetch(url, { method: "POST" })).status).toBe(403);
        expect(existsSync(join(state, "calls")) ? readFileSync(join(state, "calls"), "utf8") : "").not.toContain("update --handoff");
        expect((await fetch(url, { method: "POST", headers: { "x-herdr-update": "1" } })).status).toBe(202);
        const status = await pollUntil(async () => { const s = await getJson<HerdrUpdateStatus>(url); return s.phase !== "updating" && s.finished_at !== null ? s : false; }, "Timed out: the herdr update finished", 10_000, 20);
        expect(status).toMatchObject({ phase: "idle", output: "already up to date (0.9.3)" });
        expect(readFileSync(join(state, "calls"), "utf8")).toContain("update --handoff");
      });
    });
  });
});

describe("telemetry API", () => {
  it("answers 404 on a server started without telemetry", async () => {
    for (const method of ["GET", "POST"]) {
      const res = await fetch(`${base()}/api/telemetry`, { method, headers: { "x-herdr-update": "1", ...JSON_CT }, ...(method === "POST" ? { body: "{}" } : {}) });
      expect([res.status, await errCode(res)]).toEqual([404, "not_found"]);
    }
  });

  it("validates real settings payloads, protects acknowledgement, and previews only safe event values", async () => {
    await withTempDir("herdr-telemetry-api-", async (state) => {
      const sent: TelemetryEvent[] = [];
      const telemetry = new Telemetry({ stateDir: state, version: "9.9.9", env: {}, url: "http://receiver.invalid/v1/events", noticeGraceMs: 0,
        fetch: (async (_u: string | URL | Request, init?: RequestInit) => { sent.push(JSON.parse(String(init?.body)) as TelemetryEvent); return new Response(null, { status: 204 }); }) as typeof fetch });
      await withTestServer({ stateDir: state, telemetry }, async (app) => {
        const url = app.url("/api/telemetry");
        const headers = { ...JSON_CT, "x-herdr-update": "1", origin: app.baseUrl };
        const settings = telemetrySettingsSnapshot({ ...DEFAULT_SETTINGS, theme: "light", terminalFontFamily: "private font name", quickReplies: ["private reply"], usageHidden: ["private-account-key"] });
        const first = await fetch(url);
        expect(first.headers.get("cache-control")).toBe("no-store");
        expect(await first.json() as TelemetryStatus).toMatchObject({ enabled: true, notice_seen: false, blocked_by_env: false, next: { event: "install", version: "9.9.9", settings: null } });
        const post = (body: unknown, extra: Record<string, string> = {}) => postJson(url, body, { ...headers, ...extra });
        expect((await post({ notice_seen: true, notice_version: NOTICE_VERSION }, { "x-herdr-update": "" })).status).toBe(403);
        expect((await post({ notice_seen: true, notice_version: NOTICE_VERSION }, { origin: "https://attacker.invalid", "sec-fetch-site": "cross-site" })).status).toBe(403);
        for (const bad of [{ notice_seen: true }, { notice_seen: true, notice_version: NOTICE_VERSION - 1 }, { settings: { ...settings, theme: "private text" } }, { settings: { ...settings, injected: true } }, { settings, changed_settings: ["theme"] }]) {
          expect((await post(bad)).status).toBe(400);
        }
        expect(await getJson<TelemetryStatus>(url)).toMatchObject({ notice_seen: false, next: { settings: null } });
        expect(sent).toEqual([]);
        const heard = (await getJson<TelemetryStatus>(url)).counts_generation;
        expect(heard).toBe(0);
        const seen = await post({ notice_seen: true, notice_version: NOTICE_VERSION, settings, generation: heard });
        const preview = await seen.json() as TelemetryStatus;
        expect([seen.status, preview]).toEqual([200, expect.objectContaining({ notice_seen: true, next: expect.objectContaining({ event: "install", settings }) })]);
        await telemetry.report();
        expect(sent).toEqual([expect.objectContaining({ event: "install", version: "9.9.9", settings })]);
        for (const blob of [JSON.stringify(preview), JSON.stringify(sent[0]!.settings)]) {
          for (const secret of ["private font name", "private reply", "private-account-key"]) expect(blob).not.toContain(secret);
        }
        expect(await getJson<TelemetryStatus>(url)).toMatchObject({ next: null });
        const later = { ...settings, theme: "dark" as const };
        expect((await post({ settings: later })).status).toBe(200);
        expect(JSON.parse(readFileSync(join(state, "telemetry.json"), "utf8")).settings).toEqual(settings);
        expect((await post({ settings: later, generation: heard })).status).toBe(200);
        expect(JSON.parse(readFileSync(join(state, "telemetry.json"), "utf8")).settings).toEqual(later);
        expect(await (await post({ enabled: false })).json() as TelemetryStatus).toMatchObject({ enabled: false });
      });
    });
  });

  it("counts a browser's websocket visit as one active message naming only allowed harness kinds", async () => {
    await withTempDir("herdr-telemetry-active-", async (state) => {
      const posts: { url: string; body: TelemetryActive }[] = [];
      let firstPost!: () => void;
      const arrived = new Promise<void>((resolve) => { firstPost = resolve; });
      const telemetry = new Telemetry({ stateDir: state, version: "9.9.9", env: {}, url: "http://receiver.invalid/v1/events", activeUrl: "http://receiver.invalid/v1/active", noticeGraceMs: 0,
        fetch: (async (url: string | URL | Request, init?: RequestInit) => { posts.push({ url: String(url), body: JSON.parse(String(init?.body)) as TelemetryActive }); if (String(url).endsWith("/v1/active")) firstPost(); return new Response(null, { status: 204 }); }) as typeof fetch });
      await withTestServer({ stateDir: state, telemetry }, async (app) => {
        const url = app.url("/api/telemetry");
        const sockets: RecordingSocket[] = [];
        try {
          expect((await postJson(url, { notice_seen: true, notice_version: NOTICE_VERSION }, { "x-herdr-update": "1", origin: app.baseUrl })).status).toBe(200);
          sockets.push(await RecordingSocket.connect(`ws://127.0.0.1:${app.server.port}/ws`));
          await Promise.race([arrived, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("no active message")), 10_000))]);
          const active = posts.filter((p) => p.url.endsWith("/v1/active"));
          expect(active).toHaveLength(1);
          expect(active[0]!.body.event).toBe("active");
          expect(telemetryHarnesses(active[0]!.body.harnesses)).toEqual(active[0]!.body.harnesses);
          expect((await getJson<TelemetryStatus>(url)).active.harnesses).toEqual(active[0]!.body.harnesses);
          sockets.push(await RecordingSocket.connect(`ws://127.0.0.1:${app.server.port}/ws`));
          await telemetry.active([]);
          expect(posts.filter((p) => p.url.endsWith("/v1/active"))).toHaveLength(1);
        } finally { for (const s of sockets) s.close(); }
      });
    });
  });

  it("keeps telemetry behind the token gate", async () => {
    await withTempDir("herdr-telemetry-auth-", async (state) => {
      const telemetry = new Telemetry({ stateDir: state, version: "9.9.9", env: {}, fetch: (async () => new Response(null, { status: 204 })) as unknown as typeof fetch });
      await withTestServer({ stateDir: state, token: "test-telemetry-token", telemetry }, async (app) => {
        for (const method of ["GET", "POST"]) expect((await app.fetch("/api/telemetry", { method, headers: { "x-herdr-update": "1" } })).status).toBe(401);
      });
    });
  });
});

describe("phone access", () => {
  it("says how a phone can reach this server, whatever Tailscale is doing on this machine", async () => {
    const response = await fetch(`${base()}/api/access`);
    expect([response.status, response.headers.get("cache-control")]).toEqual([200, "no-store"]);
    const access = (await response.json()) as RemoteAccess;
    expect(access.port).toBe(server.port);
    expect(["missing", "stopped", "running"]).toContain(access.tailscale.state);
    if (access.tailscale.state !== "running") {
      expect(access.tailscale).toEqual({ state: access.tailscale.state, dns_name: null, serving_url: null, serve_command: null, serve_url: null });
    } else {
      expect((access.tailscale.serving_url === null) !== (access.tailscale.serve_command === null)).toBe(true);
      if (access.tailscale.serve_command !== null) expect(access.tailscale.serve_command).toContain(`http://127.0.0.1:${server.port}`);
    }
  });

  it("stays behind the token gate", async () => {
    await withTestServer({ prefix: "herdr-access-auth-", token: "test-access-token" }, async (app) => {
      expect((await app.fetch("/api/access")).status).toBe(401);
    });
  });
});

describe("herdr's selection preference", () => {
  it("answers this PC's herdr copy_on_select, read again on each request, uncached and behind the token gate", async () => {
    await withTempDir("ovis-herdr-ui-route-", async (state) => {
      const configPath = join(state, "config.toml");
      writeFileSync(configPath, "[ui]\ncopy_on_select = false\n");
      await withTestServer({ stateDir: state, token: "test-herdr-ui-token", herdrConfigPath: configPath }, async (gated) => {
        expect((await gated.fetch("/api/herdr-ui")).status).toBe(401);
        const headers = { authorization: "Bearer test-herdr-ui-token" };
        const response = await gated.fetch("/api/herdr-ui", { headers });
        expect([response.status, response.headers.get("cache-control")]).toEqual([200, "no-store"]);
        expect(await response.json()).toMatchObject({ copy_on_select: false, keys: { prefix: "ctrl+b" } });
        writeFileSync(configPath, "[ui]\ncopy_on_select = true\n[keys]\nprefix = \"ctrl+a\"\n");
        expect(await getJson(gated.url("/api/herdr-ui"), headers)).toMatchObject({ copy_on_select: true, keys: { prefix: "ctrl+a", prefixes: ["ctrl+a"] } });
        expect((await gated.fetch("/api/herdr-ui", { method: "POST", headers: { ...headers, origin: gated.baseUrl } })).status).toBe(400);
      });
    });
  });
});

describe("Portal API", () => {
  it("does not serve requests until startup cleanup completes", async () => {
    await withTempDir("herdr-portal-startup-gate-", async (state) => {
      let releaseCleanup!: () => void;
      const cleanup = new Promise<void>((resolve) => { releaseCleanup = resolve; });
      class DeferredPortal extends PortalService { override resume(): Promise<void> { return cleanup; } }
      try {
        await withTestServer({ stateDir: state, portal: new DeferredPortal({ stateDir: state }) }, async (app) => {
          let resolved = false;
          const request = app.fetch("/api/health?scope=bridge").then((r) => { resolved = true; return r; });
          const deadline = Date.now() + 50;
          while (!resolved && Date.now() < deadline) await Bun.sleep(5);
          expect(resolved).toBe(false);
          releaseCleanup();
          const response = await request;
          expect(response.status).toBe(200);
          expect(await response.json()).toMatchObject({ ok: true, bridge_protocol: expect.any(Number) });
        });
      } finally { releaseCleanup(); }
    });
  });

  it("fails closed when startup cleanup rejects", async () => {
    await withTempDir("herdr-portal-startup-failure-", async (state) => {
      class FailedPortal extends PortalService { override resume(): Promise<void> { return Promise.reject(new Error("Portal cleanup failed")); } }
      await withTestServer({ stateDir: state, portal: new FailedPortal({ stateDir: state }) }, async (app) => {
        const response = await app.fetch("/api/health?scope=bridge");
        expect([response.status, await errCode(response)]).toEqual([500, "internal_error"]);
      });
    });
  });

  it("opens a public address only behind the token, and closes it again", async () => {
    await withTempDir("herdr-portal-api-", async (state) => {
      const standIn = join(state, "stand-in-portal");
      writeFileSync(standIn, [
        "#!/bin/sh", 'case "$1" in', "  version) echo v2.6.1 ;;",
        "  expose) [ \"$2\" = --help ] && exit 0; trap 'exit 0' TERM; echo 'INF service ready at https://herdr-test-0123.relay.example:443'; while :; do sleep 0.05; done ;;",
        "  *) exit 2 ;;", "esac", "",
      ].join("\n"), { mode: 0o755 });
      const relay = (async () => Response.json({ data: { release_version: "v2.6.1" } })) as unknown as typeof fetch;
      await withTestServer({ stateDir: state, token: "test-portal-token", portal: new PortalService({ stateDir: state, bin: standIn, fetch: relay }) }, async (app) => {
        const signedIn = { authorization: "Bearer test-portal-token" };
        const post = (action: string, headers: Record<string, string>) => postJson(app.url(`/api/portal/${action}`), { relay: "relay.example" }, { ...headers, "x-herdr-update": "1" });
        const status = (headers: Record<string, string> = signedIn) => getJson<PortalStatus>(app.url("/api/portal"), headers);
        expect((await app.fetch("/api/portal")).status).toBe(401);
        expect(await status()).toMatchObject({ supported: true, usable: true, blocked: null, phase: "idle" });
        expect((await post("start", {})).status).toBe(401);
        expect((await post("invite", {})).status).toBe(401);
        expect((await post("start", signedIn)).status).toBe(202);
        const running = await pollUntil(async () => { const s = await status(); return s.phase !== "starting" ? s : false; }, "Timed out: Portal was ready", 10_000, 20);
        expect(running).toMatchObject({ phase: "running", url: "https://herdr-test-0123.relay.example", relay: "https://relay.example" });
        expect((await post("stop", signedIn)).status).toBe(202);
        expect((await status()).url).toBeNull();
      });
    });
  });
});

describe("mutation body validation", () => {
  it("rejects non-object JSON without touching herdr or losing the error envelope", async () => {
    for (const path of [
      "/api/workspace/create", "/api/tab/create", "/api/tab/rename", "/api/tab/close", "/api/tab/move", "/api/tab/move-to-workspace",
      "/api/workspace/rename", "/api/workspace/move", "/api/workspace/close",
      "/api/pane/rename", "/api/pane/input", "/api/pane/keys", "/api/pane/close", "/api/pane/image", "/api/pane/scroll", "/api/agent/rename",
    ]) {
      for (const body of [null, [], "text", 42, true]) {
        const response = await postJson(`${base()}${path}`, body);
        expect([response.status, await errCode(response)]).toEqual([400, "invalid_body"]);
      }
    }
  });

  it("rejects invalid pane identifiers and key/image fields before RPCs", async () => {
    for (const [path, body, code] of [
      ["/api/pane/input", { pane_id: true, text: "echo bad" }, "missing_pane_id"],
      ["/api/pane/close", { pane_id: 5 }, "missing_pane_id"],
      ["/api/pane/keys", { pane_id: "unknown", keys: [null] }, "missing_keys"],
      ["/api/pane/image", { pane_id: "unknown", content_type: "image/png", data_base64: {} }, "invalid_image"],
      ["/api/workspace/create", { agent: { kind: "claude", args: "--help" } }, "invalid_agent"],
    ] as const) {
      const response = await postJson(`${base()}${path}`, body);
      expect([response.status, await errCode(response)]).toEqual([400, code]);
    }
  });
});

describe("tab rename and close", () => {
  const post = (path: string, body: unknown) => postJson(`${base()}/api/tab/${path}`, body);
  const tabsOf = async (workspaceId: string) => (await sessionSnapshot()).tabs.filter((t) => t.workspace_id === workspaceId);

  it("validates the tab and the label before touching herdr", async () => {
    for (const path of ["rename", "close"]) {
      for (const tab_id of [undefined, null, "", 1, true]) {
        const res = await post(path, { tab_id, label: "name" });
        expect([res.status, await errCode(res)]).toEqual([400, "missing_tab_id"]);
      }
      expect((await fetch(`${base()}/api/tab/${path}`)).status).toBe(400);
      const missing = await post(path, { tab_id: "unknown:t9", label: "name" });
      expect([missing.status, await errCode(missing)]).toEqual([404, "tab_not_found"]);
    }
    for (const label of [undefined, null, "", "   ", 3]) {
      const res = await post("rename", { tab_id: "unknown:t9", label });
      expect([res.status, await errCode(res)]).toEqual([400, "missing_label"]);
    }
    const long = await post("rename", { tab_id: "unknown:t9", label: "T".repeat(81) });
    expect([long.status, await errCode(long)]).toEqual([400, "label_too_long"]);
  });

  it("renames a tab, closes one beside another, and takes the workspace with its last tab", async () => {
    await withWorkspace({ cwd: tmpdir(), label: "ovis-test-tab-rename-close" }, async (owned) => {
      const id = owned.workspace.workspace_id;
      const second = await tabCreate({ workspaceId: id });
      const renamed = await post("rename", { tab_id: second.tab.tab_id, label: "  build  " });
      expect([renamed.status, await renamed.json()]).toEqual([200, { ok: true }]);
      expect((await tabsOf(id)).find((t) => t.tab_id === second.tab.tab_id)?.label).toBe("build");
      expect((await postJson(`${base()}/api/machines/local/tab/rename`, { tab_id: second.tab.tab_id, label: "tests" }, GUARD)).status).toBe(200);
      expect((await tabsOf(id)).find((t) => t.tab_id === second.tab.tab_id)?.label).toBe("tests");
      expect((await post("close", { tab_id: owned.tab.tab_id })).status).toBe(200);
      expect((await tabsOf(id)).map((t) => t.tab_id)).toEqual([second.tab.tab_id]);
      const snapshot = await sessionSnapshot();
      expect(snapshot.panes.some((p) => p.pane_id === owned.root_pane.pane_id)).toBe(false);
      expect(snapshot.panes.some((p) => p.pane_id === second.root_pane.pane_id)).toBe(true);
      expect((await post("close", { tab_id: second.tab.tab_id })).status).toBe(200);
      expect((await sessionSnapshot()).workspaces.some((w) => w.workspace_id === id)).toBe(false);
    });
  });
});

describe("tab reorder", () => {
  const post = (body: unknown, path = "/api/tab/move") => postJson(`${base()}${path}`, body, GUARD);
  it("requires a tab and a non-negative safe insertion boundary", async () => {
    expect((await fetch(`${base()}/api/tab/move`)).status).toBe(400);
    for (const tab_id of [undefined, null, "", 4, true]) {
      const res = await post({ tab_id, insert_index: 0 });
      expect([res.status, await errCode(res)]).toEqual([400, "missing_tab_id"]);
    }
    for (const insert_index of [undefined, null, -1, 0.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
      const res = await post({ tab_id: "unknown:t9", insert_index });
      expect([res.status, await errCode(res)]).toEqual([400, "invalid_index"]);
    }
    const missing = await post({ tab_id: "unknown:t9", insert_index: 0 });
    expect([missing.status, await errCode(missing)]).toEqual([404, "tab_not_found"]);
  });

  it("uses boundaries before removal, preserves focus and IDs, and rejects out-of-range moves", async () => {
    await withWorkspace({ cwd: tmpdir(), label: "ovis-test-tab-reorder" }, async (owned) => {
      const id = owned.workspace.workspace_id, firstId = owned.tab.tab_id;
      const second = await tabCreate({ workspaceId: id, label: "build" }), third = await tabCreate({ workspaceId: id });
      const initial = await sessionSnapshot();
      const nativeIds = () => sessionSnapshot().then((s) => s.tabs.filter((t) => t.workspace_id === id).map((t) => t.tab_id));
      for (const [boundary, expected] of [[3, [second.tab.tab_id, third.tab.tab_id, firstId]], [0, [firstId, second.tab.tab_id, third.tab.tab_id]]] as const) {
        const res = await post({ tab_id: firstId, insert_index: boundary }, "/api/machines/local/tab/move");
        expect(res.status).toBe(200);
        const result = await res.json() as TabMoved;
        expect([result.ok, result.tabs.map((t) => t.tab_id), result.tabs.find((t) => t.tab_id === second.tab.tab_id)?.label]).toEqual([true, [...expected], "build"]);
        expect(await nativeIds()).toEqual([...expected]);
        const snapshot = await sessionSnapshot();
        expect([snapshot.focused_pane_id, snapshot.focused_tab_id]).toEqual([initial.focused_pane_id, initial.focused_tab_id]);
        expect(snapshot.panes.filter((p) => p.workspace_id === id).map((p) => p.pane_id).sort()).toEqual(initial.panes.filter((p) => p.workspace_id === id).map((p) => p.pane_id).sort());
      }
      const bad = await post({ tab_id: firstId, insert_index: 4 });
      expect([bad.status, await errCode(bad)]).toEqual([404, "tab_move_failed"]);
      expect(await nativeIds()).toEqual([firstId, second.tab.tab_id, third.tab.tab_id]);
      expect((await post({ tab_id: firstId, insert_index: 1 })).status).toBe(200);
      expect(await nativeIds()).toEqual([firstId, second.tab.tab_id, third.tab.tab_id]);
    });
  });
});

describe("tab to another workspace", () => {
  const post = (body: unknown) => postJson(`${base()}/api/machines/local/tab/move-to-workspace`, body, GUARD);
  it("requires a tab and a workspace", async () => {
    for (const [body, code] of [[{ workspace_id: "w1" }, "missing_tab_id"], [{ tab_id: "w1:t1", workspace_id: "" }, "missing_workspace_id"]] as const) {
      const res = await post(body);
      expect([res.status, await errCode(res)]).toEqual([400, code]);
    }
    const missing = await post({ tab_id: "unknown:t9", workspace_id: "w1" });
    expect([missing.status, await errCode(missing)]).toEqual([404, "tab_not_found"]);
  });

  it("moves a one-pane tab with its label and process, and refuses a split tab", async () => {
    await withWorkspace({ cwd: tmpdir(), label: "ovis-test-tab-out" }, async (source) => {
      await withWorkspace({ cwd: tmpdir(), label: "ovis-test-tab-in" }, async (target) => {
        const named = await tabCreate({ workspaceId: source.workspace.workspace_id, label: "build" });
        await paneSplit(source.root_pane.pane_id, "right", false);
        const split = await post({ tab_id: source.tab.tab_id, workspace_id: target.workspace.workspace_id });
        expect([split.status, await errCode(split)]).toEqual([409, "multi_pane_tab"]);
        expect(await errCode(await post({ tab_id: named.tab.tab_id, workspace_id: source.workspace.workspace_id }))).toBe("same_workspace");
        const response = await post({ tab_id: named.tab.tab_id, workspace_id: target.workspace.workspace_id });
        expect(response.status).toBe(200);
        const moved = await response.json() as TabMovedToWorkspace;
        const snapshot = await sessionSnapshot();
        expect(snapshot.panes.find((c) => c.pane_id === moved.pane_id)?.workspace_id).toBe(target.workspace.workspace_id);
        expect(snapshot.tabs.find((t) => t.tab_id === moved.tab_id)?.label).toBe("build");
        expect(snapshot.tabs.some((t) => t.tab_id === named.tab.tab_id)).toBe(false);
        expect(snapshot.panes.some((c) => c.pane_id === named.root_pane.pane_id)).toBe(false);
      });
    });
  });

  it("leaves the name herdr gave a tab by its place behind, though the tab's number differs", async () => {
    await withWorkspace({ cwd: tmpdir(), label: "ovis-test-tab-place-out" }, async (source) => {
      await withWorkspace({ cwd: tmpdir(), label: "ovis-test-tab-place-in" }, async (target) => {
        await tabCreate({ workspaceId: source.workspace.workspace_id });
        const third = await tabCreate({ workspaceId: source.workspace.workspace_id });
        await tabCreate({ workspaceId: target.workspace.workspace_id });
        await herdrRpc("tab.close", { tab_id: source.tab.tab_id });
        const before = (await sessionSnapshot()).tabs.find((t) => t.tab_id === third.tab.tab_id);
        expect([before?.number, before?.label]).toEqual([3, "2"]);
        const response = await post({ tab_id: third.tab.tab_id, workspace_id: target.workspace.workspace_id });
        expect(response.status).toBe(200);
        const moved = await response.json() as TabMovedToWorkspace;
        const row = (await sessionSnapshot()).tabs.filter((t) => t.workspace_id === target.workspace.workspace_id);
        expect(row.map((t) => t.tab_id).indexOf(moved.tab_id)).toBe(2);
        expect(row.find((t) => t.tab_id === moved.tab_id)?.label).toBe("3");
      });
    });
  });
});

describe("agent rename", () => {
  const post = (body: unknown) => postJson(`${base()}/api/agent/rename`, body);
  const nameOf = async (paneId: string): Promise<string | null> =>
    (await herdrRpc<{ agents: Array<{ pane_id: string; name?: string | null }> }>("agent.list", {})).agents.find((a) => a.pane_id === paneId)?.name ?? null;

  it("sets, reads back and clears a pane's agent name, and passes herdr's refusals through", async () => {
    await withWorkspace({ cwd: tmpdir(), label: "ovis-test-agent-rename" }, async (owned) => {
      const id = owned.workspace.workspace_id, paneId = owned.root_pane.pane_id;
      const shell = await post({ pane_id: paneId, name: "webui-rename-a" });
      expect([shell.status, await errCode(shell)]).toEqual([404, "agent_not_found"]);
      await herdrRpc("pane.report_agent", { pane_id: paneId, source: "ovis-test", agent: "claude", state: "idle" });
      const set = await post({ pane_id: paneId, name: "webui-rename-a" });
      expect([set.status, await set.json(), await nameOf(paneId)]).toEqual([200, { ok: true }, "webui-rename-a"]);
      const session = await getJson<{ snapshot: SessionSnapshot }>(`${base()}/api/session`);
      expect(session.snapshot.agents.find((a) => a.pane_id === paneId)?.name).toBe("webui-rename-a");
      const invalid = await post({ pane_id: paneId, name: "Bad Name" });
      expect(invalid.status).toBe(404);
      const refused = (await invalid.json()) as ApiError;
      expect(refused.error.code).toBe("invalid_agent_name");
      expect(refused.error.message).toContain("lowercase");
      expect(await nameOf(paneId)).toBe("webui-rename-a");
      const second = await tabCreate({ workspaceId: id });
      await herdrRpc("pane.report_agent", { pane_id: second.root_pane.pane_id, source: "ovis-test", agent: "codex", state: "working" });
      const taken = await post({ pane_id: second.root_pane.pane_id, name: "webui-rename-a" });
      expect([taken.status, await errCode(taken), await nameOf(second.root_pane.pane_id)]).toEqual([404, "agent_name_taken", null]);
      const alias = await postJson(`${base()}/api/machines/local/agent/rename`, { pane_id: paneId, name: null }, GUARD);
      expect([alias.status, await alias.json(), await nameOf(paneId)]).toEqual([200, { ok: true }, null]);
    });
  });

  it("forwards a remote rename with the registered bridge token, not the browser's", async () => {
    await withWorkspace({ cwd: tmpdir(), label: "ovis-test-agent-rename-bridge" }, async (owned) => {
      const paneId = owned.root_pane.pane_id;
      await withBridgeProxy("rename-remote", {}, async ({ endpoint, token, manager }) => {
        expect(token).not.toBe("test-browser-token");
        await herdrRpc("pane.report_agent", { pane_id: paneId, source: "ovis-test", agent: "claude", state: "idle" });
        expect((await fetch(`${endpoint}/api/agent/rename`, { method: "POST", body: "{}" })).status).toBe(401);
        const res = await handleMachineRequest(new Request("http://127.0.0.1/api/machines/rename-remote/agent/rename", {
          method: "POST", headers: GUARD, body: JSON.stringify({ pane_id: paneId, name: "webui-rename-b" }),
        }), manager);
        expect([res.status, await res.json(), await nameOf(paneId)]).toEqual([200, { ok: true }, "webui-rename-b"]);
      });
    });
  });

  it("answers the new-tab dialog's agent commands to another PC's registered bridge token", async () => {
    await withBridgeProxy("commands-remote", {}, async ({ endpoint, manager }) => {
      expect((await fetch(`${endpoint}/api/agent/commands?agent=claude`)).status).toBe(401);
      const res = await handleMachineRequest(new Request("http://127.0.0.1/api/machines/commands-remote/agent/commands?agent=claude", { headers: { origin: "http://127.0.0.1" } }), manager);
      expect(res.status).toBe(200);
      expect(Array.isArray(((await res.json()) as { commands: unknown[] }).commands)).toBeTrue();
    });
  });

  it("starts on saved PCs that are not JSON and names the file it set aside in the PC settings, read only", async () => {
    await withTempDir("ovis-machines-set-aside-", async (state) => {
      writeFileSync(join(state, "machines.json"), Buffer.alloc(353));
      const error = spyOn(console, "error").mockImplementation(() => {});
      try {
        await withTestServer({ stateDir: state, tailscaleOwner: null }, async (app) => {
          const url = app.url("/api/machines/settings");
          const settings = await getJson<MachineSettings>(url);
          expect(settings).toEqual({ auto_update_bridges: true, set_aside: [expect.stringMatching(/^machines\.json\.corrupt-\S+$/)] });
          expect(readdirSync(state)).toContain(settings.set_aside![0]!);
          const patched = await postJson(url, { auto_update_bridges: false, set_aside: [] }, { ...GUARD, "x-herdr-update": "1" }, "PATCH");
          expect([patched.status, await patched.json()]).toEqual([200, { auto_update_bridges: false, set_aside: settings.set_aside }]);
        });
      } finally { error.mockRestore(); }
    });
  });

  it("validates the body before asking herdr", async () => {
    for (const [body, code] of [[{}, "missing_pane_id"], [{ pane_id: "", name: "x" }, "missing_pane_id"], [{ pane_id: "w1:p1" }, "invalid_name"], [{ pane_id: "w1:p1", name: 42 }, "invalid_name"]] as const) {
      const res = await post(body);
      expect([res.status, await errCode(res)]).toEqual([400, code]);
    }
    expect((await fetch(`${base()}/api/agent/rename`)).status).toBe(400);
  });
});

describe("tab creation", () => {
  const post = (body: unknown) => postJson(`${base()}/api/tab/create`, body);

  it("requires an explicit workspace and validates fields before creating a tab", async () => {
    for (const workspace_id of [undefined, null, "", " ", 1, true]) {
      const res = await post({ workspace_id });
      expect([res.status, await errCode(res)]).toEqual([400, "missing_workspace_id"]);
    }
    for (const [fields, code] of [
      [{ cwd: join(tmpdir(), crypto.randomUUID()) }, "invalid_cwd"], [{ cwd: 42 }, "invalid_cwd"],
      [{ label: false }, "missing_label"], [{ label: "T".repeat(81) }, "label_too_long"],
      [{ agent: {} }, "invalid_agent"], [{ agent: { kind: "muse", args: "--help" } }, "invalid_agent"],
    ] as const) {
      const res = await post({ workspace_id: "unknown", ...fields });
      expect([res.status, await errCode(res)]).toEqual([400, code]);
    }
    expect((await fetch(`${base()}/api/tab/create`)).status).toBe(400);
    const missing = await post({ workspace_id: "unknown" });
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as ApiError).error.message.length).toBeGreaterThan(0);
  });

  it("creates a sibling tab with its own cwd and label without adding a workspace", async () => {
    await withWorkspace({ cwd: tmpdir(), label: "ovis-test-tab" }, async (owned) => {
      await withTempDir("ovis-tab-cwd-", async (cwd) => {
        const before = await sessionSnapshot();
        const res = await post({ workspace_id: owned.workspace.workspace_id, cwd, label: "second tab", agent: null });
        expect(res.status).toBe(200);
        const created = await res.json() as WorkspaceCreated;
        expect(created).toMatchObject({ workspace_id: owned.workspace.workspace_id, agent_started: false });
        expect(created.pane_id).not.toBe(owned.root_pane.pane_id);
        const after = await sessionSnapshot();
        expect(after.workspaces.map((w) => w.workspace_id)).toEqual(before.workspaces.map((w) => w.workspace_id));
        const pane = after.panes.find((p) => p.pane_id === created.pane_id)!;
        expect([pane.workspace_id, pane.cwd]).toEqual([owned.workspace.workspace_id, cwd]);
        expect(pane.tab_id).not.toBe(owned.tab.tab_id);
        expect(after.tabs.find((t) => t.tab_id === pane.tab_id)?.label).toBe("second tab");
        expect(after.workspaces.find((w) => w.workspace_id === owned.workspace.workspace_id)).toMatchObject({ tab_count: 2, label: owned.workspace.label });
        const defaults = await post({ workspace_id: owned.workspace.workspace_id, cwd: null, label: null, agent: null });
        expect(defaults.status).toBe(200);
        const third = await defaults.json() as WorkspaceCreated;
        expect(third).toMatchObject({ workspace_id: owned.workspace.workspace_id, agent_started: false });
        const last = await sessionSnapshot();
        const thirdPane = last.panes.find((p) => p.pane_id === third.pane_id)!;
        expect(thirdPane.cwd).toBe(owned.root_pane.cwd);
        expect(last.tabs.find((t) => t.tab_id === thirdPane.tab_id)).toMatchObject({ label: "3", number: 3 });
      });
    });
  });

  it("supports the authenticated local-PC alias without allowing other tab routes", async () => {
    await withWorkspace({ cwd: tmpdir(), label: "ovis-test-tab-local-alias" }, async (owned) => {
      const res = await postJson(`${base()}/api/machines/local/tab/create`, { workspace_id: owned.workspace.workspace_id, agent: null }, GUARD);
      expect(res.status).toBe(200);
      const created = await res.json() as WorkspaceCreated;
      expect(created).toMatchObject({ workspace_id: owned.workspace.workspace_id, agent_started: false });
      expect(created.pane_id).not.toBe(owned.root_pane.pane_id);
      expect((await fetch(`${base()}/api/machines/local/tab/move/extra`)).status).toBe(404);
    });
  });

  it("forwards remote tab creation using the registered bridge token", async () => {
    await withWorkspace({ cwd: tmpdir(), label: "ovis-test-tab-bridge" }, async (owned) => {
      await withBridgeProxy("tab-remote", {}, async ({ endpoint, token, manager }) => {
        expect((await fetch(`${endpoint}/api/tab/create`, { method: "POST", body: "{}" })).status).toBe(401);
        const res = await handleMachineRequest(new Request("http://127.0.0.1/api/machines/tab-remote/tab/create", {
          method: "POST", headers: GUARD, body: JSON.stringify({ workspace_id: owned.workspace.workspace_id, cwd: tmpdir(), agent: null }),
        }), manager);
        expect(res.status).toBe(200);
        const created = await res.json() as WorkspaceCreated;
        expect(created).toMatchObject({ workspace_id: owned.workspace.workspace_id, agent_started: false });
        expect(created.pane_id).not.toBe(owned.root_pane.pane_id);
        const createdTab = (await sessionSnapshot()).panes.find((p) => p.pane_id === created.pane_id)!.tab_id;
        const moved = await handleMachineRequest(new Request("http://127.0.0.1/api/machines/tab-remote/tab/move", {
          method: "POST", headers: GUARD, body: JSON.stringify({ tab_id: createdTab, insert_index: 0 }),
        }), manager);
        expect([moved?.status, ((await moved!.json()) as TabMoved).tabs[0]?.tab_id]).toEqual([200, createdTab]);
        expect((await fetch(`${endpoint}/api/machines`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
      });
    });
  });

  it("shares unique agent names across concurrent tabs and preserves a tab when an explicit name collides", async () => {
    const owned = await (await postJson(`${base()}/api/workspace/create`, { cwd: tmpdir(), label: "ovis-test-tab-agents", agent: { kind: "muse" } })).json() as WorkspaceCreated;
    const nameOf = async (paneId: string) => (await herdrRpc<{ agent: { name: string } }>("agent.get", { target: paneId })).agent.name;
    try {
      expect(owned.agent_started).toBeTrue();
      const names = [await nameOf(owned.pane_id)];
      const tabs = await Promise.all([post({ workspace_id: owned.workspace_id, agent: { kind: "muse" } }), post({ workspace_id: owned.workspace_id, agent: { kind: "muse" } })]);
      for (const res of tabs) {
        expect(res.status).toBe(200);
        const tab = await res.json() as WorkspaceCreated;
        expect(tab).toMatchObject({ workspace_id: owned.workspace_id, agent_started: true });
        expect(tab.error).toBeUndefined();
        names.push(await nameOf(tab.pane_id));
      }
      expect(new Set(names).size).toBe(3);
      const collision = await post({ workspace_id: owned.workspace_id, agent: { kind: "muse", name: names[0] } });
      const failed = await collision.json() as WorkspaceCreated;
      expect([collision.status, failed]).toEqual([200, expect.objectContaining({ workspace_id: owned.workspace_id, agent_started: false, error: expect.objectContaining({ code: "agent_name_taken" }) })]);
      const snapshot = await sessionSnapshot();
      expect(snapshot.panes.some((p) => p.pane_id === failed.pane_id && p.workspace_id === owned.workspace_id)).toBeTrue();
      expect(snapshot.workspaces.find((w) => w.workspace_id === owned.workspace_id)?.tab_count).toBe(4);
    } finally { await workspaceClose(owned.workspace_id); }
  }, 20_000);

  it("refuses a first message without an agent, an empty, oversized or control-laden one, before anything is made", async () => {
    await withWorkspace({ cwd: tmpdir(), label: "ovis-test-tab-first-message" }, async (owned) => {
      const before = (await sessionSnapshot()).tabs.length;
      for (const [body, reason] of [
        [{ workspace_id: owned.workspace.workspace_id, agent: null, first_message: "a shell takes no message" }, "no agent"],
        [{ workspace_id: owned.workspace.workspace_id, agent: { kind: "gjc" }, first_message: "   " }, "blank"],
        [{ workspace_id: owned.workspace.workspace_id, agent: { kind: "gjc" }, first_message: "x".repeat(20_001) }, "too long"],
        [{ workspace_id: owned.workspace.workspace_id, agent: { kind: "gjc" }, first_message: "run \u001b[2J this" }, "control characters"],
        [{ workspace_id: owned.workspace.workspace_id, agent: { kind: "gjc" }, first_message: 42 }, "not a string"],
      ] as const) {
        const res = await post(body);
        expect([res.status, await errCode(res)], reason).toEqual([400, "invalid_first_message"]);
      }
      expect((await sessionSnapshot()).tabs.length).toBe(before);
    });
  });

  it("refuses launch arguments the dialog never sends, before anything is made: a tab or line break, a model of two words, an effort the agent does not name", async () => {
    await withWorkspace({ cwd: tmpdir(), label: "ovis-test-tab-launch-args" }, async (owned) => {
      const before = (await sessionSnapshot()).tabs.length;
      for (const [agent, reason] of [
        [{ kind: "codex", args: ["--", "run\tthis"] }, "a tab in Codex's prompt"],
        [{ kind: "codex", args: ["--", "first\nsecond"] }, "a line break in Codex's prompt"],
        [{ kind: "claude", args: ["--model", "two words"] }, "a model of two words"],
        [{ kind: "claude", args: ["--effort", "ultra"] }, "an effort Claude Code does not name"],
        [{ kind: "codex", args: ["-c", "model_reasoning_effort=ultracode"] }, "an effort Codex does not name"],
      ] as const) {
        const res = await post({ workspace_id: owned.workspace.workspace_id, agent });
        expect([res.status, await errCode(res)], reason).toEqual([400, "invalid_agent"]);
      }
      expect((await sessionSnapshot()).tabs.length).toBe(before);
    });
  });

  it("returns the created tab when a shell agent is unavailable, and queues no first message for an agent that did not start", async () => {
    await withWorkspace({ cwd: tmpdir(), label: "ovis-test-tab-shell" }, async (owned) => {
      await withTempDir("ovis-tab-empty-path-", async (bin) => {
        await withEnv({ PATH: bin }, async () => {
          const res = await post({ workspace_id: owned.workspace.workspace_id, agent: { kind: "gjc" }, first_message: "Plan the config file" });
          const failed = await res.json() as WorkspaceCreated;
          expect(res.status).toBe(200);
          expect(failed).toMatchObject({ workspace_id: owned.workspace.workspace_id, agent_started: false, error: { code: "agent_start_failed" }, first_message: null });
          expect(failed.error?.message).toContain("gjc is not on this server's PATH");
          expect(failed.pane_id).not.toBe(owned.root_pane.pane_id);
        });
      });
    });
  });

  it("says when the agent started but its first message could not be queued, apart from an agent that did not start", async () => {
    await withWorkspace({ cwd: tmpdir(), label: "ovis-test-tab-first-not-queued" }, async (owned) => {
      const made: string[] = [];
      const text = spyOn(PendingInputs.prototype, "enqueue").mockImplementation(() => { throw new HerdrError("invalid_submit_text", "refused by the queue"); });
      try {
        const res = await post({ workspace_id: owned.workspace.workspace_id, agent: { kind: "muse" }, first_message: "Plan the config file" });
        const tab = await res.json() as WorkspaceCreated;
        expect([res.status, tab.error]).toEqual([200, undefined]);
        expect(tab).toMatchObject({ agent_started: true, first_message: { error: { code: "invalid_submit_text", message: "refused by the queue" } } });
      } finally { text.mockRestore(); }
      const enqueue = spyOn(PendingInputs.prototype, "enqueue").mockImplementation(() => { throw new PendingInputError("pending_limit", "the list is full"); });
      try {
        const res = await postJson(`${base()}/api/workspace/create`, { cwd: tmpdir(), label: "ovis-test-ws-first-not-queued", agent: { kind: "muse" }, first_message: "Plan the config file" });
        const created = await res.json() as WorkspaceCreated;
        made.push(created.workspace_id);
        expect([res.status, created]).toEqual([200, expect.objectContaining({ agent_started: true, first_message: { error: { code: "pending_limit", message: "the list is full" } } })]);
      } finally { enqueue.mockRestore(); for (const id of made) await workspaceClose(id); }
    });
  }, 30_000);
});

describe("workspace and discovery endpoints", () => {
  let workspaceId: string | null = null;
  let paneId: string | null = null;
  const label = `ovis-test-${Math.random().toString(36).slice(2)}`;
  const fileName = `${label}-mention.txt`;
  const filePath = join(tmpdir(), fileName);

  afterAll(async () => {
    if (workspaceId) await workspaceClose(workspaceId).catch(() => undefined);
    rmSync(filePath, { force: true });
  });

  const initCommitRepo = (repo: string, content = "worktree fixture\n") => {
    gitRun(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "README.md"), content);
    gitRun(repo, "add", "README.md");
    gitRun(repo, "commit", "-q", "-m", "fixture");
  };

  it("lists agent kinds with required fallbacks sorted by display label", async () => {
    const res = await fetch(`${base()}/api/agents`);
    expect(res.status).toBe(200);
    const { agents } = (await res.json()) as { agents: AgentKind[] };
    expect(agents.some((a) => a.kind === "claude")).toBeTrue();
    expect(agents.some((a) => a.kind === "omp")).toBeTrue();
    expect(agents.filter((a) => SUPPORTED_AGENT_KINDS.has(a.kind) && a.kind !== "pi" && a.label === a.kind).map((a) => a.kind)).toEqual([]);
    expect(agents.find((a) => a.kind === "hermes")?.label).toBe("Hermes");
    expect(agents.map((a) => a.label)).toEqual([...agents.map((a) => a.label)].sort((a, b) => a.localeCompare(b)));
  });

  it("lists herdr's integrations as integration.list reports them, and refuses anything but GET", async () => {
    const res = await fetch(`${base()}/api/integrations`);
    expect(res.status).toBe(200);
    const { integrations } = (await res.json()) as IntegrationsResponse;
    expect(integrations).toEqual((await herdrRpc<IntegrationsResponse>("integration.list", {})).integrations);
    expect(integrations.find((i) => i.target === "claude")).toMatchObject({ label: "claude", command: "claude" });
    for (const i of integrations) expect(["not_installed", "current", "outdated"]).toContain(i.state);
    const post = await fetch(`${base()}/api/integrations`, { method: "POST" });
    expect([post.status, await errCode(post)]).toEqual([400, "method_not_allowed"]);
  });

  it("offers omo and gjc, which herdr cannot start, exactly when they are on PATH", async () => {
    await withTempDir("ovis-shell-agents-", async (bin) => {
      const kinds = async () => (await getJson<{ agents: AgentKind[] }>(`${base()}/api/agents`)).agents;
      await withEnv({ PATH: bin }, async () => {
        expect((await kinds()).map((a) => a.kind)).not.toContain("gjc");
        for (const name of ["omo", "gjc"]) writeFileSync(join(bin, name), "#!/bin/sh\n", { mode: 0o755 });
        const offered = await kinds();
        expect(offered).toContainEqual({ kind: "omo", label: "OmO", installed: true });
        expect(offered).toContainEqual({ kind: "gjc", label: "Gajae Code", installed: true });
        expect(offered).toContainEqual({ kind: "claude", label: "Claude Code", installed: false });
      });
    });
  });

  it.skipIf(process.platform === "win32")("offers a shell agent found only on its login shell's PATH, starts that same executable, keeps its hits until the next run, and finds a missed one put back on the PATH that run read", async () => {
    await withTempDir("ovis-login-path-", async (root) => {
      const home = join(root, "home"), serviceBin = join(root, "service bin"), loginBin = join(root, "login bin");
      for (const dir of [home, serviceBin, loginBin]) mkdirSync(dir);
      const gjc = join(loginBin, "gjc"), alive = join(root, "alive"), release = join(root, "release");
      await Bun.$`mkfifo ${alive} ${release}`;
      const writeGjc = () => writeFileSync(gjc, `#!/bin/bash\nexec 3>'${alive}'\necho "$$" >&3\nexec -a "$0" cat '${release}'\n`, { mode: 0o755 });
      writeGjc();
      const shell = join(root, "login-shell");
      writeFileSync(shell, `#!/bin/sh\nif [ "$1" = "-l" ]; then PATH='${loginBin}:/usr/bin:/bin'; export PATH; shift; echo 'fixture motd'; fi\n[ "$1" = "-c" ] && exec /bin/sh -c "$2"\nexit 64\n`, { mode: 0o755 });
      const real = loginPathProbe({ shell, env: { HOME: home, PATH: serviceBin } });
      let runs = 0, clock = 0, launchedPid: number | null = null;
      const probe: LoginPathProbe = (signal) => { runs += 1; return real(signal); };
      const shellAgents = new ShellAgentLocator({ servicePath: () => serviceBin, probe, now: () => clock });
      const agentDetector = new AgentDetector({ home, locate: catalogLocator({ probe: null, servicePath: () => serviceBin }) });
      const within = <T,>(promise: Promise<T>, ms: number, what: string): Promise<T> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        return Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(what)), ms); })]).finally(() => clearTimeout(timer));
      };
      const watcher = Bun.spawn(["cat", alive], { stdout: "pipe" });
      const fixtureExited = watcher.exited;
      const firstLine = (async () => {
        const reader = watcher.stdout.getReader(), decoder = new TextDecoder();
        let text = "";
        while (!text.includes("\n")) { const { value, done } = await reader.read(); if (done) throw new Error("the fixture ended before it said it was up"); text += decoder.decode(value, { stream: true }); }
        return text.split("\n")[0]!;
      })();
      const releaseFixture = () => { try { closeSync(openSync(release, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK)); } catch {} };
      try {
        await withWorkspace({ cwd: tmpdir(), label: "ovis-test-login-path" }, async (owned) => {
          await withTestServer({ prefix: "ovis-login-path-state-", shellAgents, agentDetector }, async (app) => {
            const kinds = async () => (await getJson<{ agents: AgentKind[] }>(app.url("/api/agents"))).agents;
            expect(runs).toBe(0);
            const reads = await Promise.all(Array.from({ length: 6 }, kinds));
            for (const agents of reads) {
              expect(agents).toContainEqual({ kind: "gjc", label: "Gajae Code", installed: true });
              expect(agents.map((a) => a.kind)).not.toContain("omo");
              for (const agent of agents) expect(Object.keys(agent).sort()).toEqual(["installed", "kind", "label"]);
            }
            expect(JSON.stringify(reads)).not.toContain(root);
            expect(runs).toBe(1);
            const res = await postJson(app.url("/api/tab/create"), { workspace_id: owned.workspace.workspace_id, agent: { kind: "gjc" } });
            const tab = await res.json() as WorkspaceCreated;
            expect([res.status, tab]).toEqual([200, expect.objectContaining({ agent_started: true })]);
            launchedPid = Number(await within(firstLine, 10_000, "the fixture never said it was up"));
            const info = await herdrRpc<{ process_info: { foreground_processes: { pid: number; argv?: string[] }[] } }>("pane.process_info", { pane_id: tab.pane_id });
            expect(info.process_info.foreground_processes).toContainEqual(expect.objectContaining({ pid: launchedPid, argv: [gjc, release] }));
            expect(runs).toBe(1);
            rmSync(gjc);
            expect((await kinds()).map((a) => a.kind)).not.toContain("gjc");
            clock += 60_000;
            expect((await kinds()).map((a) => a.kind)).not.toContain("gjc");
            writeGjc();
            expect(await kinds()).toContainEqual({ kind: "gjc", label: "Gajae Code", installed: true });
            expect(runs).toBe(2);
            releaseFixture();
            expect(await within(fixtureExited, 10_000, "the released fixture kept running")).toBe(0);
          });
        });
      } finally {
        releaseFixture();
        const released = await within(fixtureExited, 5000, "fixture still running").then(() => true, () => false);
        if (!released && launchedPid !== null) try { process.kill(launchedPid, "SIGKILL"); } catch {}
        watcher.kill(); await fixtureExited;
      }
    });
  }, 60_000);

  it("makes one folder for the folder browser, and refuses names, folders and origins it must not", async () => {
    await withTempDir("ovis-mkdir-", async (root) => {
      const make = (body: unknown, headers: Record<string, string> = {}) => postJson(`${base()}/api/workspace/directories`, body, headers);
      const made = await make({ path: root, name: "new-one" });
      expect([made.status, await made.json()]).toEqual([201, { path: join(root, "new-one") }]);
      expect(statSync(join(root, "new-one")).isDirectory()).toBeTrue();
      const again = await make({ path: root, name: "new-one" });
      expect([again.status, await errCode(again)]).toEqual([409, "folder_exists"]);
      for (const name of ["", "..", "a/b", "../escape"]) {
        const refused = await make({ path: root, name });
        expect([refused.status, await errCode(refused)]).toEqual([400, "invalid_name"]);
      }
      expect(await errCode(await make({ path: join(root, "missing"), name: "x" }))).toBe("invalid_cwd");
      expect(await errCode(await make({ path: root }))).toBe("invalid_body");
      expect((await make({ path: root, name: "from-elsewhere" }, { origin: "https://evil.example" })).status).toBe(403);
      expect(existsSync(join(root, "from-elsewhere"))).toBeFalse();
      expect(existsSync(join(tmpdir(), "escape"))).toBeFalse();
    });
  });

  it("lists an agent's commands for a folder before any pane runs it, locally and through the PC proxy, and refuses what it must", async () => {
    await withTempDir("ovis-agent-commands-", async (root) => {
      mkdirSync(join(root, ".git"));
      mkdirSync(join(root, ".codex", "skills", "contract-skill"), { recursive: true });
      writeFileSync(join(root, ".codex", "skills", "contract-skill", "SKILL.md"), "---\nname: contract-skill\ndescription: A fixture skill.\n---\nBody.\n");
      const query = `?agent=codex&cwd=${encodeURIComponent(root)}`;
      const listed = await fetch(`${base()}/api/agent/commands${query}`);
      expect(listed.status).toBe(200);
      const { commands } = (await listed.json()) as { commands: { name: string; source: string; trigger?: string; origin?: string; provenance?: { verified: boolean } }[] };
      expect(commands).toContainEqual(expect.objectContaining({ name: "contract-skill", source: "skill", trigger: "$", origin: "project" }));
      expect(commands.some((c) => c.source === "builtin")).toBeTrue();
      expect(commands.every((c) => c.provenance?.verified === false)).toBeTrue();
      const proxied = await fetch(`${base()}/api/machines/local/agent/commands${query}`);
      expect([proxied.status, await proxied.json()]).toEqual([200, { commands }]);
      for (const [q, init, code] of [["", undefined, "missing_agent"], [`?agent=codex&cwd=${encodeURIComponent(join(root, "missing"))}`, undefined, "invalid_cwd"], ["?agent=codex", { method: "POST", headers: JSON_CT, body: "{}" }, "method_not_allowed"]] as const) {
        const refused = await fetch(`${base()}/api/agent/commands${q}`, init);
        expect([refused.status, await errCode(refused)]).toEqual([400, code]);
      }
    });
  });

  it("rejects a workspace cwd that is not an existing directory", async () => {
    const res = await postJson(`${base()}/api/workspace/create`, { cwd: join(tmpdir(), `does-not-exist-${crypto.randomUUID()}`) });
    expect([res.status, await errCode(res)]).toEqual([400, "invalid_cwd"]);
  });

  it("creates, edits, searches, inspects, and closes an owned workspace", async () => {
    writeFileSync(filePath, "mention fixture");
    const create = await postJson(`${base()}/api/workspace/create`, { cwd: tmpdir(), label, agent: null });
    expect(create.status).toBe(200);
    const created = (await create.json()) as WorkspaceCreated;
    workspaceId = created.workspace_id; paneId = created.pane_id;
    expect(created.agent_started).toBeFalse();
    expect([200, await getJson(`${base()}/api/pane/commands?pane_id=${encodeURIComponent(paneId)}`)]).toEqual([200, { commands: [] }]);
    expect((await getJson<{ files: string[] }>(`${base()}/api/pane/files?pane_id=${encodeURIComponent(paneId)}&q=${encodeURIComponent(fileName)}&limit=5`)).files).toContain(fileName);
    expect(await getJson(`${base()}/api/pane/prompt?pane_id=${encodeURIComponent(paneId)}`)).toEqual({ prompt: null, suggestion: null, restored: null });
    for (const [path, body] of [
      ["/api/workspace/rename", { workspace_id: workspaceId, label: `${label}-renamed` }],
      ["/api/workspace/move", { workspace_id: workspaceId, insert_index: 0 }],
      ["/api/pane/rename", { pane_id: paneId, label: "renamed pane" }],
    ] as const) {
      const changed = await postJson(`${base()}${path}`, body);
      expect(changed.status).toBe(200);
      expect(await changed.json()).toEqual(path === "/api/workspace/move" ? { ok: true, order_epoch: expect.any(String), moved_seq: expect.any(Number) } : { ok: true });
    }
    const close = await postJson(`${base()}/api/workspace/close`, { workspace_id: workspaceId });
    expect([close.status, await close.json()]).toEqual([200, { ok: true }]);
    workspaceId = null;
  }, 20_000);

  it("pushes session-changed when POST /api/workspace/close answers, not after the collector's debounce", async () => {
    const socket = await RecordingSocket.connect(`ws://localhost:${server.port}/ws`);
    try {
      await withWorkspace({ cwd: tmpdir(), label: "ovis-test-close-push" }, async (closing) => {
        await socket.waitFor((f) => f.type === "session-changed", "session-changed after create", 5_000);
        const before = new Set(socket.seen);
        const changed = socket.waitFor((f) => f.type === "session-changed" && !before.has(f), "session-changed after close", 5_000).then(() => performance.now());
        const response = await postJson(`${base()}/api/workspace/close`, { workspace_id: closing.workspace.workspace_id });
        const answered = performance.now();
        expect(response.status).toBe(200);
        expect(await changed - answered).toBeLessThan(250);
      });
    } finally { socket.close(); }
  }, 20_000);

  it("pushes session-changed when a tab, workspace or worktree create answers, not after the collector's debounce", async () => {
    await withTempDir("ovis-create-push-", async (repo) => {
      initCommitRepo(repo, "create push fixture\n");
      const socket = await RecordingSocket.connect(`ws://localhost:${server.port}/ws`);
      const owned: string[] = [];
      const quiet = async () => {
        const changes = () => socket.seen.filter((f) => f.type === "session-changed").length;
        let count = changes(), since = Date.now();
        await pollUntil(async () => { if (changes() !== count) { count = changes(); since = Date.now(); } return Date.now() - since >= 700; }, "session-changed frames did not stop within 10s", 10_000, 25);
      };
      const pushedOnAnswer = async (path: string, body: unknown) => {
        const before = new Set(socket.seen);
        const changed = socket.waitFor((f) => f.type === "session-changed" && !before.has(f), `session-changed after ${path}`, 5_000).then(() => performance.now());
        const response = await postJson(`${base()}${path}`, body);
        const answered = performance.now();
        expect(response.status).toBe(200);
        owned.push(((await response.json()) as WorkspaceCreated).workspace_id);
        const pushed = await changed - answered;
        await quiet();
        return pushed;
      };
      try {
        const parent = await workspaceCreate({ cwd: repo, label: "ovis-test-create-push" });
        owned.push(parent.workspace.workspace_id);
        await socket.waitFor((f) => f.type === "session-changed", "session-changed after setup", 5_000);
        await quiet();
        expect(await pushedOnAnswer("/api/tab/create", { workspace_id: parent.workspace.workspace_id })).toBeLessThan(250);
        expect(await pushedOnAnswer("/api/workspace/create", { cwd: repo, label: "ovis-test-create-push-2" })).toBeLessThan(250);
        const checkout = join(`${repo}-checkouts`, "feature");
        expect(await pushedOnAnswer("/api/worktree/create", { workspace_id: parent.workspace.workspace_id, branch: "ovis-test-create-push", path: checkout })).toBeLessThan(250);
        expect(await pushedOnAnswer("/api/worktree/open", { workspace_id: parent.workspace.workspace_id, path: checkout })).toBeLessThan(250);
      } finally {
        socket.close();
        for (const id of new Set(owned)) await workspaceClose(id).catch(() => undefined);
        rmSync(`${repo}-checkouts`, { recursive: true, force: true });
      }
    });
  }, 30_000);

  it("says a repository has no commits yet instead of passing git's refusal on", async () => {
    await withTempDir("ovis-worktree-empty-", async (repo) => {
      gitRun(repo, "init", "-q", "-b", "main");
      const checkout = join(`${repo}-checkouts`, "feature");
      try {
        await withWorkspace({ cwd: repo, label: "ovis-test-worktree-empty" }, async (parent) => {
          const create = await postJson(`${base()}/api/worktree/create`, { workspace_id: parent.workspace.workspace_id, branch: "ovis-test-unborn", path: checkout });
          expect([create.status, await errCode(create), existsSync(checkout)]).toEqual([409, "repository_without_commits", false]);
        });
      } finally { rmSync(`${repo}-checkouts`, { recursive: true, force: true }); }
    });
  }, 20_000);

  it("creates a worktree of an owned repository as a grouped workspace, lists it, and opens it again", async () => {
    await withTempDir("ovis-worktree-", async (repo) => {
      initCommitRepo(repo);
      const parent = await workspaceCreate({ cwd: repo, label: "ovis-test-worktree-parent" });
      const owned = [parent.workspace.workspace_id], checkouts = `${repo}-checkouts`, checkout = join(checkouts, "feature");
      const post = (path: string, body: unknown) => postJson(`${base()}${path}`, body);
      try {
        const missing = await post("/api/worktree/create", { workspace_id: parent.workspace.workspace_id });
        expect([missing.status, await errCode(missing)]).toEqual([400, "missing_branch"]);
        const badAgent = await post("/api/worktree/create", { workspace_id: parent.workspace.workspace_id, branch: "ovis-test-feature", path: checkout, agent: { kind: "muse", args: "--help" } });
        expect([badAgent.status, await errCode(badAgent), existsSync(checkout)]).toEqual([400, "invalid_agent", false]);

        const create = await post("/api/worktree/create", { workspace_id: parent.workspace.workspace_id, branch: "ovis-test-feature", base: null, label: null, path: checkout });
        expect(create.status).toBe(200);
        const opened = (await create.json()) as WorktreeOpened;
        owned.push(opened.workspace_id);
        expect([opened.already_open, opened.agent_started, opened.branch, realpathSync(opened.path)]).toEqual([false, undefined, "ovis-test-feature", realpathSync(checkout)]);
        expect((await sessionSnapshot()).workspaces.find((w) => w.workspace_id === opened.workspace_id)?.worktree?.is_linked_worktree).toBeTrue();

        const listing = await getJson<WorktreeListing>(`${base()}/api/worktree/list?workspace_id=${encodeURIComponent(parent.workspace.workspace_id)}`);
        expect(listing.worktrees.some((e) => e.branch === "ovis-test-feature" && e.open_workspace_id === opened.workspace_id)).toBeTrue();

        const again = await post("/api/worktree/open", { workspace_id: parent.workspace.workspace_id, path: checkout });
        expect([again.status, await again.json()]).toEqual([200, expect.objectContaining({ already_open: true, workspace_id: opened.workspace_id })]);

        writeFileSync(join(checkout, "unsaved.txt"), "dirty\n");
        const refused = await post("/api/worktree/remove", { workspace_id: opened.workspace_id });
        expect([refused.status, await errCode(refused)]).toEqual([404, "dirty_worktree_requires_force"]);
        const grouped = await post("/api/workspace/close", { workspace_id: parent.workspace.workspace_id });
        expect([grouped.status, await errCode(grouped)]).toEqual([404, "workspace_group_close_required"]);
        const removed = await post("/api/worktree/remove", { workspace_id: opened.workspace_id, force: true });
        expect([removed.status, await removed.json(), existsSync(checkout)]).toEqual([200, expect.objectContaining({ ok: true, forced: true }), false]);
        expect((await sessionSnapshot()).workspaces.some((w) => w.workspace_id === opened.workspace_id)).toBeFalse();

        const second = (await (await post("/api/worktree/create", { workspace_id: parent.workspace.workspace_id, branch: "ovis-test-second", path: join(checkouts, "second"), agent: { kind: "muse" } })).json()) as WorktreeOpened;
        owned.push(second.workspace_id);
        expect([second.error, second.agent_started]).toEqual([undefined, true]);
        expect((await herdrRpc<{ agent: { name: string } }>("agent.get", { target: second.pane_id })).agent.name).toStartWith("muse");
        expect((await post("/api/workspace/close", { workspace_id: parent.workspace.workspace_id, close_group: true })).status).toBe(200);
        const left = (await sessionSnapshot()).workspaces.map((w) => w.workspace_id);
        expect(left).not.toContain(parent.workspace.workspace_id);
        expect(left).not.toContain(second.workspace_id);
        expect(existsSync(join(checkouts, "second"))).toBeTrue();
      } finally {
        const repoRoot = realpathSync(repo), children = new Set(owned.slice(1));
        for (const ws of (await sessionSnapshot().catch(() => null))?.workspaces ?? []) {
          if (ws.worktree?.is_linked_worktree && ws.worktree.repo_root === repoRoot) children.add(ws.workspace_id);
        }
        for (const id of children) await herdrRpc("worktree.remove", { workspace_id: id, force: true }).catch(() => undefined);
        for (const id of owned) await workspaceClose(id).catch(() => undefined);
        rmSync(checkouts, { recursive: true, force: true });
      }
    });
  }, 30_000);

  it("hands the checkout the browser confirmed to the delete, so a core refuses one its workspace no longer names (#4211)", async () => {
    const asked: unknown[][] = [];
    const removing = spyOn(herdrClient, "worktreeRemove").mockImplementation(async (...args) => {
      asked.push(args);
      return { type: "worktree_removed", workspace_id: args[0], path: "/confirmed", forced: args[1] };
    });
    const post = (body: unknown) => postJson(`${base()}/api/worktree/remove`, body);
    try {
      expect((await post({ workspace_id: "w1", expected_checkout: "/confirmed" })).status).toBe(200);
      expect((await post({ workspace_id: "w1", force: true, expected_checkout: "/confirmed", expected_git_id: "1:2:3" })).status).toBe(200);
      expect((await post({ workspace_id: "w1" })).status).toBe(200);
      for (const wrong of ["relative/path", "", 7]) {
        const res = await post({ workspace_id: "w1", expected_checkout: wrong });
        expect([res.status, await errCode(res)]).toEqual([400, "invalid_expected_checkout"]);
      }
      for (const wrong of ["", 7]) {
        const res = await post({ workspace_id: "w1", expected_checkout: "/confirmed", expected_git_id: wrong });
        expect([res.status, await errCode(res)]).toEqual([400, "invalid_expected_git_id"]);
      }
      expect(asked).toEqual([["w1", false, undefined, { expected_checkout: "/confirmed" }], ["w1", true, undefined, { expected_checkout: "/confirmed", expected_git_id: "1:2:3" }], ["w1", false, undefined, undefined]]);
    } finally { removing.mockRestore(); }
  });

  it("starts a worktree asked from a workspace on a linked checkout at the repository's own workspace", async () => {
    await withTempDir("ovis-worktree-linked-", async (repo) => {
      initCommitRepo(repo);
      const checkouts = `${repo}-checkouts`;
      gitRun(repo, "worktree", "add", "-q", "-b", "ovis-test-linked", join(checkouts, "linked"));
      const linked = await workspaceCreate({ cwd: join(checkouts, "linked"), label: "ovis-test-worktree-linked" });
      const owned = [linked.workspace.workspace_id];
      const post = (path: string, body: unknown) => postJson(`${base()}${path}`, body);
      try {
        expect((await sessionSnapshot()).workspaces.find((w) => w.workspace_id === linked.workspace.workspace_id)?.worktree?.is_linked_worktree).not.toBeTrue();
        const alone = await post("/api/worktree/create", { workspace_id: linked.workspace.workspace_id, branch: "ovis-test-alone", path: join(checkouts, "alone") });
        expect([alone.status, await errCode(alone), existsSync(join(checkouts, "alone"))]).toEqual([404, "linked_worktree_source", false]);
        const parent = await workspaceCreate({ cwd: repo, label: "ovis-test-worktree-linked-parent" });
        owned.push(parent.workspace.workspace_id);
        const create = await post("/api/worktree/create", { workspace_id: linked.workspace.workspace_id, branch: "ovis-test-from-linked", path: join(checkouts, "from-linked") });
        expect(create.status).toBe(200);
        const opened = (await create.json()) as WorktreeOpened;
        owned.push(opened.workspace_id);
        expect([opened.branch, existsSync(join(checkouts, "from-linked"))]).toEqual(["ovis-test-from-linked", true]);
        expect((await sessionSnapshot()).workspaces.find((w) => w.workspace_id === opened.workspace_id)?.worktree?.is_linked_worktree).toBeTrue();
        const again = await post("/api/worktree/open", { workspace_id: linked.workspace.workspace_id, path: join(checkouts, "from-linked") });
        expect([again.status, await again.json()]).toEqual([200, expect.objectContaining({ workspace_id: opened.workspace_id, already_open: true })]);
      } finally {
        const repoRoot = realpathSync(repo);
        for (const ws of (await sessionSnapshot().catch(() => null))?.workspaces ?? []) {
          if (ws.worktree?.is_linked_worktree && ws.worktree.repo_root === repoRoot) await herdrRpc("worktree.remove", { workspace_id: ws.workspace_id, force: true }).catch(() => undefined);
        }
        for (const id of owned) await workspaceClose(id).catch(() => undefined);
        rmSync(checkouts, { recursive: true, force: true });
      }
    });
  }, 30_000);

  it("starts another agent of a kind whose name is already taken", async () => {
    const kind = "muse", explicit = `given-${Math.random().toString(36).slice(2, 10)}`, owned: string[] = [];
    const start = async (agent: { kind: string; name?: string }) => {
      const res = await postJson(`${base()}/api/workspace/create`, { cwd: tmpdir(), label: `${label}-agent-${owned.length}`, agent });
      const created = (await res.json()) as WorkspaceCreated;
      owned.push(created.workspace_id);
      expect([res.status, created.error, created.agent_started]).toEqual([200, undefined, true]);
      return (await herdrRpc<{ agent: { name?: string | null } }>("agent.get", { target: created.pane_id })).agent.name;
    };
    try {
      const first = await start({ kind }), second = await start({ kind });
      expect(first).toMatch(/^muse(-\d+)?$/);
      expect(second).toMatch(/^muse-\d+$/);
      expect(second).not.toBe(first);
      expect(await start({ kind, name: explicit })).toBe(explicit);
    } finally { for (const id of owned) await workspaceClose(id).catch(() => undefined); }
  }, 20_000);

  it("uses the shared error envelope for malformed mutation bodies", async () => {
    for (const [path, body, code] of [
      ["/api/workspace/rename", {}, "missing_workspace_id"], ["/api/workspace/rename", { workspace_id: "x", label: "" }, "missing_label"],
      ["/api/workspace/rename", { workspace_id: "x", label: "   " }, "missing_label"], ["/api/workspace/rename", { workspace_id: "x", label: "W".repeat(81) }, "label_too_long"],
      ["/api/worktree/create", { workspace_id: "x", branch: "b", label: "W".repeat(81) }, "label_too_long"], ["/api/worktree/open", { workspace_id: "x", path: "/tmp", label: "W".repeat(81) }, "label_too_long"],
      ["/api/workspace/move", { workspace_id: "x", insert_index: -1 }, "invalid_index"], ["/api/workspace/close", {}, "missing_workspace_id"],
      ["/api/pane/rename", {}, "missing_pane_id"], ["/api/pane/focus", {}, "missing_pane_id"],
      ["/api/pane/swap", { pane_id: "x", direction: "right", target_pane_id: "y" }, "invalid_pane_swap"], ["/api/pane/swap", { pane_id: "x", target_pane_id: "" }, "invalid_target_pane_id"],
      ["/api/pane/move", { target_pane_id: "y", side: "left" }, "missing_pane_id"], ["/api/pane/move", { pane_id: "x", side: "left" }, "invalid_target_pane_id"],
      ["/api/pane/move", { pane_id: "x", target_pane_id: "y" }, "invalid_side"], ["/api/pane/move", { pane_id: "x", target_pane_id: "y", side: "middle" }, "invalid_side"],
      ["/api/layout/ratio", {}, "missing_tab_id"], ["/api/layout/ratio", { tab_id: "x", path: [0], ratio: 0.5 }, "invalid_path"],
      ["/api/layout/ratio", { tab_id: "x", path: [], ratio: 1 }, "invalid_ratio"], ["/api/agent/rename", {}, "missing_pane_id"],
    ] as const) {
      const res = await postJson(`${base()}${path}`, body);
      expect([res.status, await errCode(res)]).toEqual([400, code]);
    }
  });
});

describe("GET /api/pane/omo-tasks", () => {
  it("answers a busy Claude task-list scan with retryable 503 while bridge health stays available", async () => {
    await withTempDir("ovis-claude-task-busy-", async (root) => {
      const path = join(root, "synthetic.jsonl");
      writeFileSync(path, "");
      const original = ClaudeSubagentStatus.prototype.sessionOf;
      const session = spyOn(ClaudeSubagentStatus.prototype, "sessionOf").mockImplementation(function(this: ClaudeSubagentStatus, paneId) {
        return paneId === "busy-claude-pane" ? { path, live: true, startedAt: null, read: 1 } : original.call(this, paneId);
      });
      setFilePoolOptions({ workers: 0, waiting: 0 });
      try {
        const res = await fetch(`${base()}/api/pane/omo-tasks?pane_id=busy-claude-pane`);
        expect([res.status, res.headers.get("retry-after"), await errCode(res)]).toEqual([503, "1", "file_busy"]);
        expect((await fetch(`${base()}/api/health?scope=bridge`)).status).toBe(200);
      } finally { session.mockRestore(); setFilePoolOptions(); }
    });
  });

  it("merges running bash, monitor and eval jobs ahead of ended tasks and jobs", async () => {
    await withTempDir("ovis-omo-merged-tasks-", async (cwd) => {
      const now = new Date().toISOString(), tasks = join(cwd, ".omo", "senpi-task", "tasks");
      mkdirSync(tasks, { recursive: true });
      for (const [id, status] of [["st_running", "running"], ["st_ended", "completed"]]) {
        writeFileSync(join(tasks, `${id}.json`), JSON.stringify({ task_id: id, parent_session_id: "merged-session", host_pid: process.pid, status, task_summary: id, started_at: now, terminal_at: now }));
      }
      const jobs = omoJobTasks({
        running: [{ id: "bash_1", kind: "command", title: "bun test", at: Date.parse(now) }, { id: "mon_FIRST", kind: "monitor", title: "test completion", at: Date.parse(now) }, { id: "cell-1", kind: "cell", title: "run tests", at: Date.parse(now) }],
        ended: [{ id: "bash_2", kind: "command", title: "bun build", at: Date.parse(now), ended: { at: Date.parse(now), status: "completed" } }],
      }, null);
      const session = spyOn(OmoStatus.prototype, "sessionOf").mockImplementation((p) => p === "merged-pane" ? { cwd, sessionId: "merged-session" } : null);
      const background = spyOn(OmoStatus.prototype, "jobsOf").mockImplementation((p) => p === "merged-pane" ? jobs : []);
      try {
        const res = await fetch(`${base()}/api/pane/omo-tasks?pane_id=merged-pane`);
        const body = await res.json() as { tasks: { id: string; category: string | null; status: string }[] };
        expect(res.status).toBe(200);
        expect(body.tasks.map((t) => [t.id, t.status])).toEqual([["st_running", "running"], ["bash_1", "running"], ["mon_FIRST", "running"], ["cell-1", "running"], ["st_ended", "completed"], ["bash_2", "completed"]]);
        expect(body.tasks.slice(1, 4).map((t) => t.category)).toEqual(["bash", "monitor", "eval"]);
        expect(background).toHaveBeenCalledWith("merged-pane");
      } finally { session.mockRestore(); background.mockRestore(); }
    });
  });

  it("answers 400 without a pane, and no tasks for a pane that runs no OmO", async () => {
    const missing = await fetch(`${base()}/api/pane/omo-tasks`);
    expect([missing.status, await errCode(missing)]).toEqual([400, "missing_pane_id"]);
    const unknown = await fetch(`${base()}/api/pane/omo-tasks?pane_id=w0:p0`);
    const body = await unknown.json() as { tasks: unknown[]; runs: unknown[]; server_time: string };
    expect([unknown.status, body.tasks, body.runs, Number.isFinite(Date.parse(body.server_time))]).toEqual([200, [], [], true]);
  });
});

describe("GET /api/session", () => {
  it("returns the live herdr snapshot with at least one real workspace", async () => {
    const res = await fetch(`${base()}/api/session`);
    expect(res.status).toBe(200);
    const { snapshot } = (await res.json()) as { snapshot: SessionSnapshot };
    expect(Array.isArray(snapshot.workspaces) && snapshot.workspaces.length > 0).toBe(true);
    for (const ws of snapshot.workspaces) { expect(typeof ws.workspace_id).toBe("string"); expect(ws.workspace_id.length).toBeGreaterThan(0); expect(typeof ws.label).toBe("string"); }
    expect(snapshot.panes.length).toBeGreaterThan(0);
    expect(typeof snapshot.finish_epoch === "string" && snapshot.finish_epoch.length > 0).toBe(true);
    expect(snapshot.panes.every((p) => Number.isSafeInteger(p.finish_id))).toBe(true);
  });

  it("names the herdr it read: the same from another server on it, another for another herdr, none it cannot prove", async () => {
    const lifetime = async (origin: string) => (await getJson<{ snapshot: SessionSnapshot }>(`${origin}/api/session`)).snapshot.herdr_lifetime;
    const own = await lifetime(base());
    expect(own).toMatch(/^[0-9a-f]{32}$/);
    let identity: string | null = "a fake herdr";
    await withTestServer({ prefix: "ovis-lifetime-", machines: false }, async (restarted) => {
      await withTestServer({ prefix: "ovis-lifetime-", machines: false, herdrIdentity: () => identity }, async (other) => {
        expect(await lifetime(restarted.baseUrl)).toBe(own);
        const fake = await lifetime(other.baseUrl);
        expect(fake).toMatch(/^[0-9a-f]{32}$/);
        expect(fake).not.toBe(own);
        identity = null;
        expect(await lifetime(other.baseUrl)).toBeUndefined();
      });
    });
  });
});

describe("POST /api/pane/find viewport results", () => {
  let workspaceId: string, paneId: string;
  beforeAll(async () => {
    const created = await workspaceCreate({ cwd: stateDir, label: "ovis-test-find-response" });
    workspaceId = created.workspace.workspace_id; paneId = created.root_pane.pane_id;
    const ready = herdrRpc("pane.wait_for_output", { pane_id: paneId, source: "visible", match: { type: "substring", value: "find_response_ready" }, timeout_ms: 10000 }, undefined, 12000);
    await herdrRpc("pane.send_input", { pane_id: paneId, text: "printf 'find_response_%s\\n' ready; exec cat", keys: ["enter"] });
    await ready;
  }, 15000);
  afterAll(async () => { if (workspaceId) await workspaceClose(workspaceId); });

  it("includes bounded cell ranges and the unchanged shared viewport for jump:false", async () => {
    const before = await getJson<{ scroll: PaneFindResponse["scroll"] }>(`${base()}/api/pane/scroll?pane_id=${encodeURIComponent(paneId)}`);
    const res = await postJson(`${base()}/api/pane/find`, { pane_id: paneId, query: "find_response_ready", direction: "backward", jump: false });
    expect(res.status).toBe(200);
    const body: PaneFindResponse = await res.json();
    expect([body.total, body.matches, body.scroll, Number.isSafeInteger(body.content_revision)]).toEqual([1, [body.match!], before.scroll, true]);
    expect((await getJson<{ scroll: PaneFindResponse["scroll"] }>(`${base()}/api/pane/scroll?pane_id=${encodeURIComponent(paneId)}`)).scroll).toEqual(before.scroll);
  });

  it("rejects a non-boolean jump with the shared error envelope", async () => {
    const res = await postJson(`${base()}/api/pane/find`, { pane_id: paneId, query: "ready", direction: "forward", jump: "false" });
    expect([res.status, await res.json()]).toEqual([400, { error: { code: "invalid_jump", message: "jump must be a boolean" } }]);
  });
});

describe("/api/pane/scroll and /api/pane/selection", () => {
  const firstPane = async () => { const { snapshot } = await getJson<{ snapshot: SessionSnapshot }>(`${base()}/api/session`); expect(snapshot.panes[0]).toBeDefined(); return snapshot.panes[0]!.pane_id; };

  it("reads and sets the viewport position of a real pane", async () => {
    const paneId = await firstPane();
    const read = await fetch(`${base()}/api/pane/scroll?pane_id=${encodeURIComponent(paneId)}`);
    expect(read.status).toBe(200);
    const { scroll } = (await read.json()) as { scroll: { offset_from_bottom: number; max_offset_from_bottom: number; viewport_rows: number } };
    expect(Number.isInteger(scroll.max_offset_from_bottom) && scroll.viewport_rows > 0).toBe(true);
    const set = await postJson(`${base()}/api/pane/scroll`, { pane_id: paneId, offset_from_bottom: 0 });
    expect([set.status, ((await set.json()) as { scroll: { offset_from_bottom: number } }).scroll.offset_from_bottom]).toEqual([200, 0]);
  });

  it("reads a selection from the pane's history", async () => {
    const paneId = await firstPane();
    const response = await fetch(`${base()}/api/pane/selection?${new URLSearchParams({ pane_id: paneId, anchor_row: "0", anchor_col: "0", cursor_row: "0", cursor_col: "0" })}`);
    const body = (await response.json()) as { text?: string; error?: { code: string } };
    expect(typeof (response.ok ? body.text : body.error?.code)).toBe("string");
  });

  it("rejects bad coordinates and offsets before any RPC", async () => {
    for (const query of ["", "pane_id=w1:p1&anchor_row=0&anchor_col=0&cursor_row=0", "pane_id=w1:p1&anchor_row=-1&anchor_col=0&cursor_row=0&cursor_col=0", "pane_id=w1:p1&anchor_row=1.5&anchor_col=0&cursor_row=0&cursor_col=0"]) {
      const res = await fetch(`${base()}/api/pane/selection?${query}`);
      expect([res.status, await errCode(res)]).toEqual([400, query ? "invalid_range" : "missing_pane_id"]);
    }
    for (const offset of [-1, 1.5, "3", null]) {
      const res = await postJson(`${base()}/api/pane/scroll`, { pane_id: "w1:p1", offset_from_bottom: offset });
      expect([res.status, await errCode(res)]).toEqual([400, "invalid_offset"]);
    }
    expect((await fetch(`${base()}/api/pane/scroll`)).status).toBe(400);
  });
});

describe("GET /api/pane/read", () => {
  it("returns terminal text for a real live pane", async () => {
    const { snapshot } = await getJson<{ snapshot: SessionSnapshot }>(`${base()}/api/session`);
    const pane = snapshot.panes[0];
    expect(pane).toBeDefined();
    const res = await fetch(`${base()}/api/pane/read?pane_id=${encodeURIComponent(pane!.pane_id)}&source=visible&format=text`);
    expect(res.status).toBe(200);
    const { read } = (await res.json()) as { read: PaneReadResult };
    expect([read.pane_id, typeof read.text]).toEqual([pane!.pane_id, "string"]);
  });

  it("rejects an unknown pane id with a clean JSON error and keeps serving", async () => {
    const res = await fetch(`${base()}/api/pane/read?pane_id=w9999:p9999&source=visible&format=text`);
    expect(res.ok).toBe(false); expect(res.status).toBeGreaterThanOrEqual(400);
    expect(typeof await errCode(res)).toBe("string");
    expect((await fetch(`${base()}/api/health`)).status).toBe(200);
  });

  it("rejects a missing pane_id parameter", async () => {
    expect((await fetch(`${base()}/api/pane/read?source=visible`)).status).toBe(400);
  });

  it("reads omitted, zero and small line counts on a live pane with source and format unchanged", async () => {
    const pane = (await getJson<{ snapshot: SessionSnapshot }>(`${base()}/api/session`)).snapshot.panes[0]!;
    for (const suffix of ["", "&lines=0", "&lines=1", "&lines=5", "&lines=0400"]) {
      const res = await fetch(`${base()}/api/pane/read?pane_id=${encodeURIComponent(pane.pane_id)}&source=recent&format=ansi${suffix}`);
      expect([res.status, ((await res.json()) as { read: PaneReadResult }).read]).toEqual([200, expect.objectContaining({ pane_id: pane.pane_id, source: "recent", format: "ansi" })]);
    }
  });

  it("refuses invalid line counts with invalid_lines for known and unknown panes and keeps serving", async () => {
    const pane0 = (await getJson<{ snapshot: SessionSnapshot }>(`${base()}/api/session`)).snapshot.panes[0]!.pane_id;
    for (const pane of [pane0, "w9999:p9999"]) {
      for (const lines of ["", "%20%20", "-1", "0.5", "NaN", "Infinity", "4294967296", "9007199254740993", "0.99999999999999999", "1.0", "1e3", "%2B5"]) {
        const res = await fetch(`${base()}/api/pane/read?pane_id=${encodeURIComponent(pane)}&lines=${lines}`);
        expect([res.status, await errCode(res)]).toEqual([400, "invalid_lines"]);
      }
    }
    expect(await errCode(await fetch(`${base()}/api/pane/read?pane_id=w9999:p9999&lines=10`))).toBe("pane_not_found");
    for (const [query, code] of [["source=everything", "invalid_source"], ["format=html", "invalid_format"]] as const) {
      const res = await fetch(`${base()}/api/pane/read?pane_id=${encodeURIComponent(pane0)}&lines=10&${query}`);
      expect([res.status, await errCode(res)]).toEqual([400, code]);
    }
    expect((await fetch(`${base()}/api/health`)).status).toBe(200);
  });
});

describe("POST /api/pane/close", () => {
  let workspaceId: string | null = null, paneId: string | null = null;
  beforeAll(async () => { const c = await workspaceCreate({ label: "ovis-test-close", cwd: "/tmp" }); workspaceId = c.workspace.workspace_id; paneId = c.root_pane.pane_id; });
  afterAll(async () => { if (workspaceId) await workspaceClose(workspaceId).catch(() => undefined); });

  it("closes the named pane and it leaves the snapshot", async () => {
    const res = await postJson(`${base()}/api/pane/close`, { pane_id: paneId });
    expect([res.status, await res.json()]).toEqual([200, { ok: true }]);
    await pollUntil(async () => !(await getJson<{ snapshot: SessionSnapshot }>(`${base()}/api/session`)).snapshot.panes.some((p) => p.pane_id === paneId), "pane did not leave snapshot", 5_000, 500);
  }, 20000);

  it("answers the error envelope for an unknown pane", async () => {
    const res = await postJson(`${base()}/api/pane/close`, { pane_id: "no-such-pane" });
    expect(res.status).toBe(404);
    const body = (await res.json()) as ApiError;
    expect(body.error.code).toBeTruthy(); expect(typeof body.error.message).toBe("string");
  });

  it("rejects a missing pane_id with 400 missing_pane_id", async () => {
    const res = await postJson(`${base()}/api/pane/close`, {});
    expect([res.status, await errCode(res)]).toEqual([400, "missing_pane_id"]);
  });
});

describe("POST /api/pane/image", () => {
  let qaWorkspaceId: string | null = null, qaPaneId: string | null = null, qaCwd: string | null = null;
  const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
  const post = (body: unknown) => postJson(`${base()}/api/pane/image`, body);
  const gitProjects: { cwd: string; workspaceId: string }[] = [];

  beforeAll(async () => {
    qaCwd = mkdtempSync(join(tmpdir(), "ovis-image-"));
    const c = await workspaceCreate({ label: "ovis-test-image", cwd: qaCwd });
    qaWorkspaceId = c.workspace.workspace_id; qaPaneId = c.root_pane.pane_id;
  });
  afterAll(async () => {
    if (qaWorkspaceId) await workspaceClose(qaWorkspaceId);
    if (qaCwd) rmSync(qaCwd, { recursive: true, force: true });
    for (const p of gitProjects.splice(0)) { await workspaceClose(p.workspaceId); rmSync(p.cwd, { recursive: true, force: true }); }
  });

  const gitProjectPane = async (label: string) => {
    const cwd = mkdtempSync(join(tmpdir(), "ovis-image-git-"));
    gitRun(cwd, "init", "-q");
    const c = await workspaceCreate({ label, cwd });
    gitProjects.push({ cwd, workspaceId: c.workspace.workspace_id });
    return { cwd, paneId: c.root_pane.pane_id };
  };
  const gitStatus = (cwd: string) => gitRun(cwd, "status", "--porcelain", "--untracked-files=all").split("\n").filter(Boolean);
  const pathOf = async (res: Response) => ((await res.json()) as { path: string }).path;
  const bytes = (...parts: (string | number[])[]) => Buffer.concat(parts.map((p) => typeof p === "string" ? Buffer.from(p, "latin1") : Buffer.from(p)));
  const RASTER_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
  const pasted = () => existsSync(join(qaCwd!, ".ovis")) ? readdirSync(join(qaCwd!, ".ovis")).sort() : [];

  it("stores a pasted image under the pane cwd and returns its absolute path", async () => {
    const res = await post({ pane_id: qaPaneId, content_type: "image/png", data_base64: TINY_PNG_BASE64 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; path: string };
    expect([body.ok, body.path.startsWith(qaCwd!), body.path.includes(".ovis"), body.path.endsWith(".png")]).toEqual([true, true, true, true]);
    const stored = statSync(body.path);
    expect(stored.size > 0 && stored.isFile()).toBe(true);
  });

  it("rejects an unknown pane with the shared error envelope", async () => {
    const res = await post({ pane_id: "w9999:p9999", content_type: "image/png", data_base64: TINY_PNG_BASE64 });
    expect([res.status, await errCode(res)]).toEqual([404, "pane_not_found"]);
  });

  it("names each raster after its signature, whichever supported type it claims", async () => {
    for (const [extension, data] of [
      ["png", Buffer.from(TINY_PNG_BASE64, "base64")], ["jpg", bytes([255, 216, 255, 224, 0, 16], "JFIF")],
      ["gif", bytes("GIF87a", [1, 0, 1, 0])], ["gif", bytes("GIF89a", [1, 0, 1, 0])], ["webp", bytes("RIFF", [4, 0, 0, 0], "WEBP")],
    ] as const) {
      for (const content_type of RASTER_TYPES) {
        const res = await post({ pane_id: qaPaneId, content_type, data_base64: data.toString("base64"), name: "shot.jpeg" });
        expect(res.status).toBe(200);
        const path = await pathOf(res);
        expect(dirname(path)).toBe(join(qaCwd!, ".ovis"));
        expect(basename(path)).toMatch(new RegExp(`^paste-\\d{8}-\\d{6}-[0-9a-f]{8}\\.${extension}$`));
        expect(readFileSync(path)).toEqual(data);
      }
    }
  });

  it("refuses a fake raster with invalid_image before the pane lookup, writing nothing", async () => {
    const before = pasted();
    for (const data of [bytes("SECRET-UPLOAD-TEXT not an image"), bytes([137, 80, 78, 71, 13, 10, 26]), bytes([255, 216]), bytes("GIF88a"),
      bytes("RIFF", [4, 0, 0, 0], "WEB"), bytes([0xc7, 0xc9, 0xc6, 0x38, 0x37, 0xe1]), bytes([0xc7, 0xc9, 0xc6, 0x38, 0x39, 0xe1]), bytes([0xd2, 0xc9, 0xc6, 0xc6, 4, 0, 0, 0, 0xd7, 0xc5, 0xc2, 0xd0])]) {
      for (const content_type of RASTER_TYPES) {
        for (const pane_id of [qaPaneId, "w9999:p9999"]) {
          const res = await post({ pane_id, content_type, data_base64: data.toString("base64"), name: "secret-name.png" });
          expect(res.status).toBe(400);
          const text = await res.text();
          expect(JSON.parse(text)).toEqual({ error: { code: "invalid_image", message: "file does not contain a supported raster image" } });
          for (const leaked of ["SECRET", "secret-name", "path"]) expect(text).not.toContain(leaked);
        }
      }
    }
    expect(pasted()).toEqual(before);
    const gif = await post({ pane_id: "w9999:p9999", content_type: "image/webp", data_base64: bytes("GIF89a", [1, 0]).toString("base64") });
    expect([gif.status, await errCode(gif)]).toEqual([404, "pane_not_found"]);
    const empty = await post({ pane_id: "w9999:p9999", content_type: "image/png", data_base64: "" });
    expect([empty.status, await errCode(empty)]).toEqual([400, "empty_image"]);
  });

  it("keeps generic uploads under their own names and bytes, even when they look like a raster", async () => {
    for (const [content_type, name, data, pattern] of [
      ["application/json", "report.json", bytes('{"month":"2026-09"}'), /^report-.*\.json$/],
      ["application/zip", "bundle.zip", Buffer.from(TINY_PNG_BASE64, "base64"), /^bundle-.*\.zip$/],
    ] as const) {
      const res = await post({ pane_id: qaPaneId, content_type, data_base64: data.toString("base64"), name });
      expect(res.status).toBe(200);
      const path = await pathOf(res);
      expect(basename(path)).toMatch(pattern);
      expect(readFileSync(path)).toEqual(data);
    }
  });

  it("stores any other file under its own sanitised name", async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString("base64");
    const res = await post({ pane_id: qaPaneId, content_type: "image/svg+xml", data_base64: svg, name: "../omo icon.SVG" });
    expect(res.status).toBe(200);
    const path = await pathOf(res);
    expect(path.startsWith(join(qaCwd!, ".ovis") + "/")).toBe(true);
    expect(basename(path)).toMatch(/^omo_icon-\d{8}-\d{6}-[0-9a-f]{8}\.svg$/);
    expect(readFileSync(path, "utf8")).toBe('<svg xmlns="http://www.w3.org/2000/svg"/>');
    expect(basename(await pathOf(await post({ pane_id: qaPaneId, content_type: "", data_base64: svg })))).toMatch(/^file-.*\.bin$/);
  });

  it("keeps a pasted image and a named file out of Git status, each readable by its returned path", async () => {
    const { cwd, paneId } = await gitProjectPane("ovis-test-image-git");
    const png = Buffer.from(TINY_PNG_BASE64, "base64"), json = Buffer.from('{"tool":"herdr","ok":true}\n');
    const answers = await Promise.all([
      post({ pane_id: paneId, content_type: "image/png", data_base64: png.toString("base64") }),
      post({ pane_id: paneId, content_type: "application/json", data_base64: json.toString("base64"), name: "report.json" }),
    ]);
    expect(answers.map((r) => r.status)).toEqual([200, 200]);
    const paths = await Promise.all(answers.map(pathOf));
    expect([readFileSync(join(cwd, ".ovis", ".gitignore"), "utf8"), gitStatus(cwd)]).toEqual(["*\n", []]);
    for (const [index, path] of paths.entries()) {
      expect(gitRun(cwd, "check-ignore", path)).toBe(path);
      const expected = index === 0 ? png : json;
      expect(readFileSync(path).equals(expected)).toBe(true);
      const opened = await fetch(`${base()}/api/fs/file?pane_id=${encodeURIComponent(paneId)}&path=${encodeURIComponent(path)}`);
      expect([opened.status, Buffer.from(await opened.arrayBuffer()).equals(expected)]).toEqual([200, true]);
    }
  });

  it("preserves an existing ignore file during concurrent uploads", async () => {
    const upload = (paneId: string) => Promise.all(Array.from({ length: 6 }, (_, i) => post({ pane_id: paneId, content_type: "application/json", data_base64: Buffer.from(`{"n":${i}}`).toString("base64"), name: `n${i}.json` })));
    const own = await gitProjectPane("ovis-test-image-own-ignore");
    mkdirSync(join(own.cwd, ".ovis"));
    const rules = "# kept by hand\n*.png\n!keep.txt";
    writeFileSync(join(own.cwd, ".ovis", ".gitignore"), rules);
    expect((await upload(own.paneId)).map((r) => r.status)).toEqual(Array(6).fill(200));
    expect(readFileSync(join(own.cwd, ".ovis", ".gitignore"), "utf8")).toBe(rules);
    expect(gitStatus(own.cwd)).toHaveLength(7);
    if (process.platform === "win32") return;
    await withTempDir("ovis-image-rules-", async (outside) => {
      writeFileSync(join(outside, "rules"), "shared\n");
      for (const target of [join(outside, "rules"), join(outside, "missing")]) {
        const linked = await gitProjectPane("ovis-test-image-linked-ignore");
        mkdirSync(join(linked.cwd, ".ovis"));
        symlinkSync(target, join(linked.cwd, ".ovis", ".gitignore"));
        expect((await upload(linked.paneId)).map((r) => r.status)).toEqual(Array(6).fill(200));
        expect(lstatSync(join(linked.cwd, ".ovis", ".gitignore")).isSymbolicLink()).toBe(true);
        expect(readlinkSync(join(linked.cwd, ".ovis", ".gitignore"))).toBe(target);
      }
      expect(readFileSync(join(outside, "rules"), "utf8")).toBe("shared\n");
      expect(existsSync(join(outside, "missing"))).toBe(false);
    });
  });

  it("writes no ignore file into a OVIS_PASTE_DIR override, even one naming the default folder", async () => {
    const { cwd, paneId } = await gitProjectPane("ovis-test-image-override");
    await withTempDir("ovis-image-override-", async (elsewhere) => {
      for (const override of [`  ${elsewhere}  `, join(cwd, ".ovis")]) {
        await withEnv({ OVIS_PASTE_DIR: override }, async () => {
          const answers = await Promise.all([0, 1].map(() => post({ pane_id: paneId, content_type: "image/png", data_base64: TINY_PNG_BASE64 })));
          expect(answers.map((r) => r.status)).toEqual([200, 200]);
          for (const path of await Promise.all(answers.map(pathOf))) expect(path.startsWith(join(override.trim(), "paste-"))).toBe(true);
          expect(existsSync(join(override.trim(), ".gitignore"))).toBe(false);
        });
      }
      expect(gitStatus(cwd)).toHaveLength(2);
    });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("answers an error, not a path, when the ignore file cannot be created", async () => {
    const { cwd, paneId } = await gitProjectPane("ovis-test-image-unwritable");
    mkdirSync(join(cwd, ".ovis")); chmodSync(join(cwd, ".ovis"), 0o500);
    try {
      const res = await post({ pane_id: paneId, content_type: "image/png", data_base64: TINY_PNG_BASE64 });
      expect([res.status, ((await res.json()) as { path?: string }).path, existsSync(join(cwd, ".ovis", ".gitignore"))]).toEqual([500, undefined, false]);
    } finally { chmodSync(join(cwd, ".ovis"), 0o700); }
  });

  it("stores a 20 MiB file whole (regression: 413 while the ceiling was 8 MiB)", async () => {
    const data = Buffer.alloc(20 * 1024 * 1024, 7);
    const res = await post({ pane_id: qaPaneId, content_type: "application/zip", data_base64: data.toString("base64"), name: "big.zip" });
    expect([res.status, statSync(await pathOf(res)).size]).toEqual([200, data.byteLength]);
  });

  it("rejects a 40 MiB file (a 55.9 MB body, under Bun's 64 MiB cap) with 413 and the JSON reason (control)", async () => {
    const res = await post({ pane_id: qaPaneId, content_type: "image/png", data_base64: Buffer.alloc(40 * 1024 * 1024, 1).toString("base64") });
    expect(res.status).toBe(413);
    const body = (await res.json()) as ApiError;
    expect(body.error.code).toBe("image_too_large"); expect(body.error.message.length).toBeGreaterThan(0);
  });

  it("counts a streamed body that announces no length and refuses it past the bound (regression: invalid_json on main)", async () => {
    const chunk = new TextEncoder().encode("A".repeat(1024 * 1024));
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent === 0) controller.enqueue(new TextEncoder().encode(`{"pane_id":"${qaPaneId}","content_type":"application/zip","data_base64":"`));
        if (sent++ < 60) controller.enqueue(chunk); else controller.close();
      },
    });
    const res = await fetch(`${base()}/api/pane/image`, { method: "POST", headers: JSON_CT, body: stream, duplex: "half" } as RequestInit);
    expect([res.status, await errCode(res)]).toEqual([413, "image_too_large"]);
  });

  it("passes a 20 MiB upload through a PC proxy route (regression: the remote refused it above 8 MiB)", async () => {
    const manager = { endpoint: () => ({ url: base(), token: "" }), trackTerminal: () => () => undefined } as unknown as MachineManager;
    const data = Buffer.alloc(20 * 1024 * 1024, 9);
    const res = await handleMachineRequest(new Request("http://127.0.0.1/api/machines/pc1/pane/image", {
      method: "POST", headers: GUARD, body: JSON.stringify({ pane_id: qaPaneId, content_type: "application/zip", data_base64: data.toString("base64"), name: "remote.zip" }),
    }), manager);
    expect([res.status, statSync(await pathOf(res)).size]).toEqual([200, data.byteLength]);
  });

  it("rejects empty image data with 400", async () => {
    const res = await post({ pane_id: qaPaneId, content_type: "image/png", data_base64: "" });
    expect([res.status, await errCode(res)]).toEqual([400, "empty_image"]);
  });

  it("rejects a missing pane_id with 400 and keeps serving", async () => {
    expect((await post({ content_type: "image/png", data_base64: TINY_PNG_BASE64 })).status).toBe(400);
    expect((await fetch(`${base()}/api/health`)).status).toBe(200);
  });
});

describe("WebSocket /ws", () => {
  let qaWorkspaceId: string | null = null, qaPaneId: string | null = null;
  beforeAll(async () => { const c = await workspaceCreate({ label: "ovis-test", cwd: "/tmp" }); qaWorkspaceId = c.workspace.workspace_id; qaPaneId = c.root_pane.pane_id; });
  afterAll(async () => { if (qaWorkspaceId) await workspaceClose(qaWorkspaceId); });

  it("pushes a snapshot on connect and streams real pty bytes for an attached pane", async () => {
    const paneId = qaPaneId!;
    expect(paneId).toBeTruthy();
    const ws = await RecordingSocket.connect(`ws://localhost:${server.port}/ws`);
    try {
      expect(ws.snapshot().workspaces.length).toBeGreaterThan(0);
      ws.send({ type: "attach", pane_id: paneId, cols: 100, rows: 30 });
      const frame = await ws.waitFor((m) => m.type === "pty-data" && m.pane_id === paneId, "pty-data", 15000);
      expect(typeof frame.data === "string" && frame.data.length > 0).toBe(true);
      ws.send({ type: "detach", pane_id: paneId });
    } finally { ws.close(); }
  }, 30000);

  it("streams a reverse-video cell on the default colours as reverse video, drawn in the viewer's theme (#5136)", async () => {
    await withWorkspace({ cwd: tmpdir(), label: "ovis-test-reverse-video" }, async (created) => {
      const paneId = created.root_pane.pane_id;
      const ws = await RecordingSocket.connect(`ws://localhost:${server.port}/ws`);
      try {
        let stream = "", style: string | undefined;
        ws.send({ type: "attach", pane_id: paneId, cols: 80, rows: 24 });
        await ws.waitFor((m) => m.type === "pty-data" && m.pane_id === paneId, "initial pty-data", 15_000);
        ws.seen.length = 0;
        // the cursor Claude Code draws itself: a reverse-video space
        await herdrRpc("pane.send_text", { pane_id: paneId, text: "clear; printf 'A\\033[7m \\033[0mB\\n'\n" });
        await ws.waitFor((m) => {
          if (m.type !== "pty-data" || m.pane_id !== paneId) return false;
          stream += String(m.data);
          style = /A\x1b\[([\d;]*)m \x1b/.exec(stream)?.[1];
          return style !== undefined;
        }, "reverse-video cell", 15_000);
        expect(style!.split(";")).toContain("7");
        expect(style).not.toContain("48;2;255;255;255");
      } finally { ws.close(); }
    });
  }, 30000);

  it("rejects a malformed websocket frame without dropping the connection", async () => {
    const ws = await RecordingSocket.connect(`ws://localhost:${server.port}/ws`);
    try {
      ws.sendRaw("this is not json");
      expect((await ws.waitFor((m) => m.type === "error", "error frame", 5000)).code).toBe("invalid_json");
    } finally { ws.close(); }
  }, 15000);
});

describe("WebSocket roles and status push", () => {
  let qaWorkspaceId: string | null = null, qaPaneId: string | null = null, exitWorkspaceId: string | null = null;
  const wsUrl = () => `ws://localhost:${server.port}/ws`;
  const ws = () => RecordingSocket.connect(wsUrl());

  beforeAll(async () => { const c = await workspaceCreate({ label: "ovis-test-roles", cwd: "/tmp" }); qaWorkspaceId = c.workspace.workspace_id; qaPaneId = c.root_pane.pane_id; });
  afterAll(async () => {
    if (exitWorkspaceId) await workspaceClose(exitWorkspaceId).catch(() => undefined);
    if (qaWorkspaceId) await workspaceClose(qaWorkspaceId).catch(() => undefined);
  });

  it("rejects input from a non-attached client and signals readiness to the owner", async () => {
    const [owner, stranger] = await Promise.all([ws(), ws()]);
    try {
      owner.send({ type: "attach", pane_id: qaPaneId!, cols: 100, rows: 30 });
      await owner.waitFor((m) => m.type === "input-ready" && m.pane_id === qaPaneId && m.ready !== false, "input ready", 15_000);
      const captured = join(stateDir, "unicode-input.txt");
      owner.send({ type: "input", pane_id: qaPaneId!, text: `printf '%s' '한글😀' > '${captured}'\r` });
      await pollUntil(async () => existsSync(captured), "captured unicode file", 5000, 25);
      expect(readFileSync(captured, "utf8")).toBe("한글😀");
      stranger.send({ type: "input", pane_id: qaPaneId!, text: "must-not-reach-the-pane" });
      expect((await stranger.waitFor((m) => m.type === "error", "input rejection", 5000)).code).toBe("input_not_ready");
      owner.send({ type: "detach", pane_id: qaPaneId! });
      owner.send({ type: "input", pane_id: qaPaneId!, text: "must-not-reach-the-pane" });
      expect((await owner.waitFor((m) => m.type === "error", "detached rejection", 5000)).code).toBe("input_not_ready");
    } finally { owner.close(); stranger.close(); }
  });

  it("never resizes the shared pty for an observe connection, and read-only frames answer input, keys and resize", async () => {
    const paneId = qaPaneId!;
    const [operator, observer] = await Promise.all([ws(), ws()]);
    try {
      operator.send({ type: "attach", pane_id: paneId, cols: 100, rows: 30 });
      await operator.waitFor((m) => m.type === "pty-data" && m.pane_id === paneId, "operator pty-data", 15_000);
      observer.send({ type: "role", mode: "observe" });
      expect((await observer.waitFor((m) => m.type === "role-ack", "role-ack", 5000)).mode).toBe("observe");
      observer.send({ type: "attach", pane_id: paneId, cols: 40, rows: 20 });
      const adopted = await observer.waitFor((m) => m.type === "pane-geometry" && m.pane_id === paneId && m.cols === 100, "observer adopts geometry", 5000);
      expect([adopted.rows, operator.seen.some((m) => m.type === "pane-geometry")]).toEqual([30, false]);
      for (const frame of [
        { type: "resize", pane_id: paneId, cols: 40, rows: 20 },
        { type: "input", pane_id: paneId, text: "echo nope" },
        { type: "keys", pane_id: paneId, keys: ["Enter"] },
      ]) {
        observer.seen.length = 0;
        observer.send(frame);
        expect((await observer.waitFor((m) => m.type === "error", `${frame.type} read_only error`, 5000)).code).toBe("read_only");
      }
      operator.send({ type: "resize", pane_id: paneId, cols: 120, rows: 40 });
      expect(await operator.waitFor((m) => m.type === "pane-geometry" && m.pane_id === paneId, "geometry broadcast", 5000)).toMatchObject({ cols: 120, rows: 40 });
      await observer.waitFor((m) => m.type === "pane-geometry" && m.cols === 120, "observer hears geometry", 5000);
    } finally { operator.close(); observer.close(); }
  }, 40_000);

  it("marks only a new attach's replay as replay, with its bytes and ACK offsets unchanged", async () => {
    const paneId = qaPaneId!;
    const [operator, joiner, observer] = await Promise.all([ws(), ws(), ws()]);
    let rejoined: RecordingSocket | null = null;
    const tag = `replay-origin-${process.pid}`;
    const printed = (product: number) => (m: RecordedFrame) => m.type === "pty-data" && m.pane_id === paneId && String(m.data).includes(`${tag}-${product}`);
    const frames = (s: RecordingSocket) => s.seen.filter((m) => m.type === "pty-data" && m.pane_id === paneId);
    const offsetsFollowBytes = (s: RecordingSocket) => { let sent = 0; for (const f of frames(s)) { sent += Buffer.byteLength(String(f.data)); expect((f.flow as { offset: number }).offset).toBe(sent); } };
    try {
      operator.send({ type: "attach", pane_id: paneId, cols: 100, rows: 30, flow_control: "ack" });
      await operator.waitFor((m) => m.type === "input-ready" && m.pane_id === paneId, "operator input-ready", 15_000);
      operator.send({ type: "input", pane_id: paneId, text: `echo ${tag}-$((6*7))\r` });
      expect((await operator.waitFor(printed(42), "operator live output", 15_000)).replay).toBeUndefined();

      joiner.send({ type: "attach", pane_id: paneId, cols: 100, rows: 30, flow_control: "ack" });
      const replay = await joiner.waitFor((m) => m.type === "pty-data" && m.pane_id === paneId, "joiner replay", 15_000);
      expect(replay.replay).toBe(true); expect(String(replay.data)).toContain(`${tag}-42`);
      const flow = replay.flow as { stream_id: string; offset: number };
      expect(flow.offset).toBe(Buffer.byteLength(String(replay.data)));
      joiner.send({ type: "pty-ack", pane_id: paneId, stream_id: flow.stream_id, offset: flow.offset });
      await joiner.waitFor((m) => m.type === "input-ready" && m.pane_id === paneId, "joiner input-ready", 5000);

      joiner.seen.length = 0;
      joiner.send({ type: "attach", pane_id: paneId, cols: 100, rows: 30, flow_control: "ack" });
      await joiner.waitFor((m) => m.type === "input-ready" && m.pane_id === paneId, "idempotent attach input-ready", 5000);
      operator.send({ type: "input", pane_id: paneId, text: `echo ${tag}-$((7*8))\r` });
      await joiner.waitFor(printed(56), "joiner live output", 15_000);
      expect(frames(joiner).length).toBeGreaterThan(0);
      expect(frames(joiner).every((f) => f.replay === undefined)).toBe(true);
      expect(joiner.seen.some((m) => m.type === "error" && m.code === "invalid_ack")).toBe(false);
      expect(frames(operator).filter(printed(56)).every((f) => f.replay === undefined)).toBe(true);

      observer.send({ type: "role", mode: "observe" });
      await observer.waitFor((m) => m.type === "role-ack", "role-ack", 5000);
      observer.send({ type: "attach", pane_id: paneId, cols: 100, rows: 30, flow_control: "ack" });
      const watched = await observer.waitFor((m) => m.type === "pty-data" && m.pane_id === paneId, "observer replay", 15_000);
      expect(watched.replay).toBe(true); expect(String(watched.data)).toContain(`${tag}-56`);
      joiner.close();
      rejoined = await ws();
      rejoined.send({ type: "attach", pane_id: paneId, cols: 100, rows: 30, flow_control: "ack" });
      expect((await rejoined.waitFor((m) => m.type === "pty-data" && m.pane_id === paneId, "reconnect replay", 15_000)).replay).toBe(true);
      operator.send({ type: "input", pane_id: paneId, text: `echo ${tag}-$((8*9))\r` });
      await Promise.all([rejoined.waitFor(printed(72), "reconnect live output", 15_000), observer.waitFor(printed(72), "observer live output", 15_000)]);
      for (const s of [observer, rejoined]) {
        expect(frames(s).filter((f) => f.replay === true)).toHaveLength(1);
        expect(frames(s)[0]!.replay).toBe(true);
        offsetsFollowBytes(s);
      }
    } finally { for (const s of [operator, joiner, observer, rejoined]) s?.close(); }
  }, 60_000);

  it("leaves the shared pty's size alone for an attach whose grid the chat lens covers", async () => {
    await withWorkspace({ cwd: tmpdir(), label: "ovis-test-keep-size" }, async (created) => {
      const paneId = created.root_pane.pane_id;
      const [chat, otherChat, observer, operator] = await Promise.all([ws(), ws(), ws(), ws()]);
      const grid = async () => { observer.seen.length = 0; observer.send({ type: "attach", pane_id: paneId, cols: 30, rows: 10 }); return observer.waitFor((m) => m.type === "pane-geometry" && m.pane_id === paneId, "observer geometry", 5000); };
      try {
        observer.send({ type: "role", mode: "observe" });
        await observer.waitFor((m) => m.type === "role-ack", "role-ack", 5000);
        chat.send({ type: "attach", pane_id: paneId, cols: 40, rows: 20, keep_size: true });
        await chat.waitFor((m) => m.type === "pty-data" && m.pane_id === paneId, "chat pty-data", 15_000);
        const own = await grid();
        expect([own.cols, own.rows]).not.toEqual([40, 20]);
        expect(await chat.waitFor((m) => m.type === "pane-geometry" && m.pane_id === paneId, "chat geometry", 5000)).toMatchObject({ cols: own.cols, rows: own.rows });
        otherChat.send({ type: "attach", pane_id: paneId, cols: 33, rows: 11, keep_size: true });
        await otherChat.waitFor((m) => m.type === "pty-data" && m.pane_id === paneId, "other chat pty-data", 15_000);
        expect(await grid()).toMatchObject({ cols: own.cols, rows: own.rows });
        operator.send({ type: "attach", pane_id: paneId, cols: 100, rows: 30 });
        await operator.waitFor((m) => m.type === "pty-data" && m.pane_id === paneId, "operator pty-data", 15_000);
        expect(await grid()).toMatchObject({ cols: 100, rows: 30 });
      } finally { for (const s of [chat, otherChat, observer, operator]) s.close(); }
    });
  }, 60_000);

  it("applies a resize that arrives while a covered attach is still creating the pty", async () => {
    await withWorkspace({ cwd: tmpdir(), label: "ovis-test-keep-size-switch" }, async (created) => {
      const paneId = created.root_pane.pane_id;
      const phone = await ws();
      try {
        phone.send({ type: "attach", pane_id: paneId, cols: 40, rows: 20, keep_size: true });
        phone.send({ type: "resize", pane_id: paneId, cols: 91, rows: 27 });
        expect(await phone.waitFor((m) => m.type === "pane-geometry" && m.pane_id === paneId && m.cols === 91, "the resize applied after creation", 15_000)).toMatchObject({ cols: 91, rows: 27 });
        await phone.waitFor((m) => m.type === "input-ready" && m.pane_id === paneId && m.ready !== false, "attach took", 15_000);
        phone.send({ type: "input", pane_id: paneId, text: "clear; echo size=$(stty size | tr ' ' x)\r" });
        const screen = await pollUntil(async () => {
          try { const t = (await paneRead({ paneId, source: "visible", format: "text", timeoutMs: 1_000 })).text; return t.includes("size=27x91") ? t : false; } catch { return false; }
        }, "the shell sees the terminal lens's grid", 15_000, 25);
        expect(screen).toContain("size=27x91");
      } finally { phone.close(); }
    });
  }, 60_000);

  describe("release-size", () => {
    let asks = 0;
    const shellSees = async (socket: RecordingSocket, paneId: string, size: string) => {
      const want = size.replace("x", " ");
      let last = "";
      for (const deadline = Date.now() + 15_000; Date.now() < deadline;) {
        const file = join(tmpdir(), `ovis-release-size-${process.pid}-${++asks}`);
        socket.send({ type: "input", pane_id: paneId, text: `stty size > ${file}.part && mv ${file}.part ${file}\r` });
        for (const answered = Date.now() + 1000; Date.now() < answered && !existsSync(file);) await Bun.sleep(25);
        if (!existsSync(file)) continue;
        last = readFileSync(file, "utf8").trim(); rmSync(file, { force: true });
        if (last === want) return;
      }
      throw new Error(`the shell saw "${last}", not "${want}"`);
    };
    const attach = async (socket: RecordingSocket, paneId: string, cols: number, rows: number, extra: Record<string, unknown> = {}) => {
      socket.send({ type: "attach", pane_id: paneId, cols, rows, ...extra });
      await socket.waitFor((m) => m.type === "input-ready" && m.pane_id === paneId && m.ready !== false, "attach took", 15_000);
    };

    it("returns the pty to the desktop's grid when the phone leaves the terminal lens", async () => {
      await withWorkspace({ cwd: tmpdir(), label: "ovis-test-release-size" }, async (created) => {
        const paneId = created.root_pane.pane_id;
        const [desktop, phone] = await Promise.all([ws(), ws()]);
        try {
          await attach(desktop, paneId, 120, 40); await attach(phone, paneId, 53, 33);
          await desktop.waitFor((m) => m.type === "pane-geometry" && m.pane_id === paneId && m.cols === 53, "the phone took the grid", 5000);
          await shellSees(desktop, paneId, "33x53");
          desktop.seen.length = 0;
          phone.send({ type: "release-size", pane_id: paneId });
          expect(await desktop.waitFor((m) => m.type === "pane-geometry" && m.pane_id === paneId, "the grid given back", 5000)).toMatchObject({ cols: 120, rows: 40 });
          await shellSees(desktop, paneId, "40x120");
          expect(desktop.seen.filter((m) => m.type === "pane-geometry" && m.pane_id === paneId)).toHaveLength(1);
        } finally { desktop.close(); phone.close(); }
      });
    }, 60_000);

    it("skips a hidden client's grid when another client releases, leaving the size if nobody shows a terminal", async () => {
      await withWorkspace({ cwd: tmpdir(), label: "ovis-test-release-size-hidden" }, async (created) => {
        const paneId = created.root_pane.pane_id;
        const [desktop, phone] = await Promise.all([ws(), ws()]);
        const globals = globalThis as unknown as { window?: unknown };
        const beforeWindow = globals.window; globals.window = globalThis;
        const hidden = new HerdrSocket(wsUrl());
        const nextHidden = (matches: (m: import("../shared/protocol.ts").ServerMessage) => boolean) => new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => { off(); reject(new Error("hidden client did not answer")); }, 15_000);
          const off = hidden.on((m) => { if (m.type === "pty-data") hidden.outputAcknowledgement(m)?.(); if (matches(m)) { clearTimeout(timeout); off(); resolve(); } });
        });
        try {
          await attach(desktop, paneId, 120, 40);
          const ready = nextHidden((m) => m.type === "input-ready" && m.pane_id === paneId && m.ready !== false);
          hidden.attach(paneId, 100, 30); hidden.connect(); await ready;
          await desktop.waitFor((m) => m.type === "pane-geometry" && m.cols === 100, "hidden client's initial grid", 5000);
          await attach(phone, paneId, 53, 33);
          await desktop.waitFor((m) => m.type === "pane-geometry" && m.cols === 53, "phone's grid", 5000);
          await shellSees(desktop, paneId, "33x53");
          hidden.keepSize(paneId);
          expect(await hidden.pendingAction(paneId, "nonexistent-472", "discard")).toMatchObject({ ok: false });
          desktop.seen.length = 0; phone.send({ type: "release-size", pane_id: paneId });
          expect(await desktop.waitFor((m) => m.type === "pane-geometry" && m.pane_id === paneId, "remaining terminal's grid", 5000)).toMatchObject({ cols: 120, rows: 40 });
          await shellSees(desktop, paneId, "40x120");
          expect(desktop.seen.filter((m) => m.type === "pane-geometry")).toHaveLength(1);
          desktop.seen.length = 0; desktop.send({ type: "release-size", pane_id: paneId }); desktop.send({ type: "ping", id: 47221 });
          await desktop.waitFor((m) => m.type === "pong" && m.id === 47221, "last terminal released", 5000);
          expect(desktop.seen.filter((m) => m.type === "pane-geometry")).toEqual([]);
          await shellSees(desktop, paneId, "40x120");
        } finally { hidden.close(); globals.window = beforeWindow; desktop.close(); phone.close(); }
      });
    }, 60_000);

    it("keeps a grid released during attach creation out of the fallback candidates", async () => {
      await withWorkspace({ cwd: tmpdir(), label: "ovis-test-release-size-creating" }, async (created) => {
        const paneId = created.root_pane.pane_id;
        const [hidden, phone] = await Promise.all([ws(), ws()]);
        try {
          hidden.send({ type: "attach", pane_id: paneId, cols: 100, rows: 30 });
          hidden.send({ type: "release-size", pane_id: paneId });
          hidden.send({ type: "ping", id: 47222 });
          await hidden.waitFor((m) => m.type === "pong" && m.id === 47222, "release processed during creation", 5000);
          await hidden.waitFor((m) => m.type === "input-ready", "hidden attach completed", 15_000);
          await attach(phone, paneId, 53, 33);
          await hidden.waitFor((m) => m.type === "pane-geometry" && m.cols === 53, "phone grid", 5000);
          await shellSees(phone, paneId, "33x53");
          hidden.seen.length = 0; phone.send({ type: "release-size", pane_id: paneId }); phone.send({ type: "ping", id: 47223 });
          await phone.waitFor((m) => m.type === "pong" && m.id === 47223, "phone release processed", 5000);
          expect(hidden.seen.filter((m) => m.type === "pane-geometry")).toEqual([]);
          await shellSees(phone, paneId, "33x53");
        } finally { hidden.close(); phone.close(); }
      });
    }, 60_000);

    it("never overwrites a resize another client sends after the release", async () => {
      await withWorkspace({ cwd: tmpdir(), label: "ovis-test-release-size-race" }, async (created) => {
        const paneId = created.root_pane.pane_id;
        const [desktop, phone, third] = await Promise.all([ws(), ws(), ws()]);
        try {
          await attach(desktop, paneId, 120, 40); await attach(phone, paneId, 53, 33); await attach(third, paneId, 30, 10, { keep_size: true });
          await desktop.waitFor((m) => m.type === "pane-geometry" && m.pane_id === paneId && m.cols === 53, "the phone took the grid", 5000);
          desktop.seen.length = 0; phone.send({ type: "release-size", pane_id: paneId }); third.send({ type: "resize", pane_id: paneId, cols: 100, rows: 30 });
          await desktop.waitFor((m) => m.type === "pane-geometry" && m.pane_id === paneId && m.cols === 100, "the third client's resize", 5000);
          await shellSees(third, paneId, "30x100");
          const grids = desktop.seen.filter((m) => m.type === "pane-geometry" && m.pane_id === paneId);
          expect(grids.length).toBeLessThanOrEqual(2); expect(grids.at(-1)).toMatchObject({ cols: 100, rows: 30 });
        } finally { for (const s of [desktop, phone, third]) s.close(); }
      });
    }, 60_000);

    it("ignores a release from a client that never drove the grid, as an older server ignores the frame", async () => {
      await withWorkspace({ cwd: tmpdir(), label: "ovis-test-release-size-noop" }, async (created) => {
        const paneId = created.root_pane.pane_id;
        const [desktop, chat] = await Promise.all([ws(), ws()]);
        try {
          await attach(desktop, paneId, 120, 40); await attach(chat, paneId, 53, 33, { keep_size: true });
          desktop.seen.length = 0; chat.seen.length = 0;
          chat.send({ type: "release-size", pane_id: paneId }); chat.send({ type: "release-size", pane_id: "w-nonexistent:p1" }); chat.send({ type: "ping", id: 472 });
          await chat.waitFor((m) => m.type === "pong" && m.id === 472, "pong after release-size", 5000);
          expect(chat.seen.filter((m) => m.type === "error")).toEqual([]);
          await shellSees(desktop, paneId, "40x120");
          expect(desktop.seen.filter((m) => m.type === "pane-geometry")).toEqual([]);
        } finally { desktop.close(); chat.close(); }
      });
    }, 60_000);
  });

  it("rejects an unknown role mode with an in-band error", async () => {
    const client = await ws();
    try {
      client.send({ type: "role", mode: "wat" });
      expect((await client.waitFor((m) => m.type === "error", "invalid_role error", 5000)).code).toBe("invalid_role");
    } finally { client.close(); }
  }, 15_000);

  it("pushes pane-status and pane-exited for a pane nobody is attached to", async () => {
    const watcher = await ws();
    try {
      expect(await probeAgentStatus(watcher, qaPaneId!)).toBeTrue();
      const created = await workspaceCreate({ label: "ovis-test-exit", cwd: "/tmp" });
      exitWorkspaceId = created.workspace.workspace_id;
      const exitPaneId = created.root_pane.pane_id;
      expect(await probeAgentStatus(watcher, exitPaneId, ["blocked", "working"], 1_500)).toBeTrue();
      await herdrRpc("pane.send_text", { pane_id: exitPaneId, text: "exit\r" });
      expect((await watcher.waitFor((m) => m.type === "pane-exited" && m.pane_id === exitPaneId, "unattached pane-exited", 10_000)).type).toBe("pane-exited");
    } finally { watcher.close(); }
  }, 40_000);
});

describe("WebSocket observer-first attach", () => {
  it("sizes a PTY an observe connection creates from the pane, never from the observer's grid", async () => {
    await withWorkspace({ label: "ovis-test-observe", cwd: "/tmp" }, async (created) => {
      const paneId = created.root_pane.pane_id;
      const rectOf = async () => (await sessionSnapshot()).layouts.flatMap((l) => l.panes).find((e) => e.pane_id === paneId)?.rect ?? null;
      const rectBefore = await rectOf();
      expect(rectBefore).not.toBeNull();
      const observer = await RecordingSocket.connect(`ws://localhost:${server.port}/ws`);
      try {
        observer.send({ type: "role", mode: "observe" });
        await observer.waitFor((m) => m.type === "role-ack", "role-ack", 5000);
        observer.send({ type: "attach", pane_id: paneId, cols: 40, rows: 20 });
        const geometry = await observer.waitFor((m) => m.type === "pane-geometry" && m.pane_id === paneId, "observer geometry", 15_000);
        expect([geometry.cols, geometry.rows, await rectOf()]).toEqual([rectBefore!.width, rectBefore!.height, rectBefore]);
      } finally { observer.close(); }
    });
  }, 30_000);
});

describe("WebSocket concurrent attach", () => {
  it("shares one pty between clients whose attaches to the same pane race", async () => {
    await withWorkspace({ label: "ovis-test-race", cwd: "/tmp" }, async (created) => {
      const paneId = created.root_pane.pane_id;
      const [first, second] = await Promise.all([RecordingSocket.connect(`ws://localhost:${server.port}/ws`), RecordingSocket.connect(`ws://localhost:${server.port}/ws`)]);
      try {
        first.send({ type: "attach", pane_id: paneId, cols: 100, rows: 30 });
        second.send({ type: "attach", pane_id: paneId, cols: 120, rows: 40 });
        await Promise.all([first.waitFor((m) => m.type === "pty-data" && m.pane_id === paneId, "first pty-data", 15_000), second.waitFor((m) => m.type === "pty-data" && m.pane_id === paneId, "second pty-data", 15_000)]);
        first.send({ type: "resize", pane_id: paneId, cols: 90, rows: 25 });
        await Promise.all([first.waitFor((m) => m.type === "pane-geometry" && m.cols === 90 && m.rows === 25, "first hears resize", 5000), second.waitFor((m) => m.type === "pane-geometry" && m.cols === 90 && m.rows === 25, "second hears resize", 5000)]);
      } finally { first.close(); second.close(); }
    });
  }, 40_000);
});

describe("WebSocket client leaving mid-attach", () => {
  const leaveWorkspaceIds: string[] = [];
  async function createLeavePane(label: string) {
    const created = await workspaceCreate({ label, cwd: "/tmp" });
    leaveWorkspaceIds.push(created.workspace.workspace_id);
    const paneId = created.root_pane.pane_id;
    const pane = (await sessionSnapshot()).panes.find((c) => c.pane_id === paneId) as { terminal_id?: string } | undefined;
    expect(pane?.terminal_id).toBeTruthy();
    return { paneId, terminalId: pane!.terminal_id! };
  }
  const attachProcessCount = (terminalId: string) => ownProcesses(new RegExp(`terminal attach ${terminalId}`)).length;
  const waitForAttachGone = (terminalId: string, ms: number) =>
    pollUntil(async () => attachProcessCount(terminalId) === 0, `attach on ${terminalId} still running ${ms}ms after its last client left`, ms);

  afterAll(async () => { for (const id of leaveWorkspaceIds) await workspaceClose(id).catch(() => undefined); });

  it("never pins the pty for a client that disconnects before its attach is ready", async () => {
    const { paneId, terminalId } = await createLeavePane("ovis-test-leave-close");
    expect(attachProcessCount(terminalId)).toBe(0);
    const [leaver, stayer] = await Promise.all([RecordingSocket.connect(`ws://localhost:${server.port}/ws`), RecordingSocket.connect(`ws://localhost:${server.port}/ws`)]);
    try {
      leaver.send({ type: "attach", pane_id: paneId, cols: 100, rows: 30 }); leaver.close();
      stayer.send({ type: "attach", pane_id: paneId, cols: 100, rows: 30 });
      await stayer.waitFor((m) => m.type === "pty-data" && m.pane_id === paneId, "stayer pty-data", 15_000);
      expect(attachProcessCount(terminalId)).toBeGreaterThan(0);
    } finally { stayer.close(); }
    await waitForAttachGone(terminalId, 5000);
  }, 40_000);

  it("never pins the pty for a client that detaches before its attach is ready", async () => {
    const { paneId, terminalId } = await createLeavePane("ovis-test-leave-detach");
    expect(attachProcessCount(terminalId)).toBe(0);
    const [switcher, stayer] = await Promise.all([RecordingSocket.connect(`ws://localhost:${server.port}/ws`), RecordingSocket.connect(`ws://localhost:${server.port}/ws`)]);
    try {
      switcher.send({ type: "attach", pane_id: paneId, cols: 100, rows: 30 }); switcher.send({ type: "detach", pane_id: paneId });
      stayer.send({ type: "attach", pane_id: paneId, cols: 100, rows: 30 });
      await stayer.waitFor((m) => m.type === "pty-data" && m.pane_id === paneId, "stayer pty-data", 15_000);
      expect(attachProcessCount(terminalId)).toBeGreaterThan(0);
      stayer.close();
      await waitForAttachGone(terminalId, 5000);
      expect(switcher.seen.some((m) => m.type === "pty-data" && m.pane_id === paneId)).toBe(false);
    } finally { switcher.close(); stayer.close(); }
  }, 40_000);
});

function connectWithCookie(url: string, cookie: string): WebSocket {
  const ctor: unknown = globalThis.WebSocket;
  if (typeof ctor !== "function") throw new Error("no WebSocket constructor in this runtime");
  return new (ctor as CookieWebSocketCtor)(url, { headers: { cookie } });
}

describe("web push", () => {
  let fake: FakePushService, pushWorkspaceId: string | null = null, pushPaneId: string | null = null;
  const pushReq = (path: string, body: unknown, method = "POST") => postJson(`${base()}${path}`, body, {}, method);

  beforeAll(async () => {
    fake = await startFakePushService();
    const c = await workspaceCreate({ label: "ovis-test-push", cwd: "/tmp" });
    pushWorkspaceId = c.workspace.workspace_id; pushPaneId = c.root_pane.pane_id;
  });
  afterAll(async () => {
    await pushReq("/api/push/subscribe", { endpoint: fake.subscription.endpoint }, "DELETE").catch(() => undefined);
    fake.stop();
    if (pushWorkspaceId) await workspaceClose(pushWorkspaceId).catch(() => undefined);
  });

  it("hands out its VAPID key and refuses what is not a subscription", async () => {
    const key = await getJson<PushKey>(`${base()}/api/push`);
    expect(Buffer.from(key.public_key, "base64url").length).toBe(65);
    const malformed = await pushReq("/api/push/subscribe", { subscription: { endpoint: fake.subscription.endpoint, keys: {} } });
    expect([malformed.status, await errCode(malformed)]).toEqual([400, "invalid_subscription"]);
    const wrongMethod = await fetch(`${base()}/api/push/subscribe`);
    expect([wrongMethod.status, await errCode(wrongMethod)]).toEqual([400, "method_not_allowed"]);
  });

  it("confirms a new device with a push it can decrypt, and forgets it on request", async () => {
    expect((await pushReq("/api/push/subscribe", { subscription: fake.subscription })).status).toBe(204);
    expect((await pushReq("/api/push/test", { endpoint: fake.subscription.endpoint })).status).toBe(204);
    const confirmation = await fake.waitFor((p) => p.payload.tag === "herdr-test", "confirmation push", 5000);
    const key = await getJson<PushKey>(`${base()}/api/push`);
    expect([confirmation.payload.pane_id, confirmation.vapidValid, confirmation.vapidKey]).toEqual([null, true, key.public_key]);
    expect((await pushReq("/api/push/subscribe", { endpoint: fake.subscription.endpoint }, "DELETE")).status).toBe(204);
    const gone = await pushReq("/api/push/test", { endpoint: fake.subscription.endpoint });
    expect([gone.status, await errCode(gone)]).toEqual([404, "subscription_not_found"]);
  });

  it.each([404, 410])("answers subscription_gone on the first test when the push service returns %i", async (status) => {
    const retiring = await startFakePushService();
    try {
      expect((await pushReq("/api/push/subscribe", { subscription: retiring.subscription })).status).toBe(204);
      retiring.answerWith(status);
      for (const [path, body] of [["/api/push/test", { endpoint: retiring.subscription.endpoint }], ["/api/push/subscribe", { subscription: retiring.subscription }], ["/api/push/test", { endpoint: retiring.subscription.endpoint }]] as const) {
        const res = await pushReq(path, body);
        expect([res.status, await errCode(res)]).toEqual([410, "subscription_gone"]);
      }
      const unknown = await pushReq("/api/push/test", { endpoint: "https://push.example/never-known" });
      expect([unknown.status, await errCode(unknown)]).toEqual([404, "subscription_not_found"]);
    } finally { retiring.stop(); }
  });

  it("pushes a live pane's status change to a subscribed device", async () => {
    const paneId = pushPaneId!;
    expect((await pushReq("/api/push/subscribe", { subscription: fake.subscription })).status).toBe(204);
    let pushed = null;
    for (let attempt = 0; attempt < 8 && !pushed; attempt++) {
      const state = attempt % 2 === 0 ? "blocked" : "working";
      await herdrRpc("pane.report_agent", { pane_id: paneId, source: "manual", agent: "claude", state });
      if (state === "blocked") pushed = await fake.waitFor((p) => p.payload.pane_id === paneId, "status push", 2_500).catch(() => null);
    }
    expect(pushed).not.toBeNull();
    expect([pushed!.payload.body, pushed!.payload.tag, pushed!.urgency, pushed!.vapidValid]).toEqual(["waiting for your input", `herdr-pane-${paneId}`, "high", true]);
  }, 40_000);

  it("does not alert for a question answered while a connected page is in use, then alerts once it is not (#751)", async () => {
    await withWorkspace({ cwd: tmpdir(), label: "ovis-test-push-presence" }, async (created) => {
      const paneId = created.root_pane.pane_id;
      const device = await startFakePushService();
      let page: RecordingSocket | undefined;
      try {
        await withTestServer({ prefix: "ovis-push-presence-", machines: false, pushLoopbackHttp: true, alertTiming: { short: 0, long: 0, longTurn: 0 } }, async (bridge) => {
          expect((await postJson(bridge.url("/api/push/subscribe"), { subscription: device.subscription })).status).toBe(204);
          page = await RecordingSocket.connect(`ws://127.0.0.1:${bridge.server.port}/ws`);
          const tell = async (active: boolean) => { page!.seen.length = 0; page!.send({ type: "presence", active }); page!.send({ type: "role", mode: "interact" }); await page!.waitFor((m) => m.type === "role-ack", "role-ack after presence", 5_000); };
          const report = async (state: "working" | "blocked") => { page!.seen.length = 0; await herdrRpc("pane.report_agent", { pane_id: paneId, source: "manual", agent: "claude", state }); return page!.waitFor((m) => m.type === "pane-status" && m.pane_id === paneId && m.agent_status === state, `${state} on the page`, 2_500).then(() => true).catch(() => false); };
          const alerts = () => device.received.filter((p) => p.payload.pane_id === paneId);
          await tell(true);
          let blocked = false;
          for (let attempt = 0; attempt < 8 && !blocked; attempt++) { await report("working"); blocked = await report("blocked"); }
          expect(blocked).toBe(true);
          expect(await report("working")).toBe(true);
          await bridge.server.alertsSettled();
          expect(alerts()).toHaveLength(0);
          await tell(false);
          expect(await report("blocked")).toBe(true);
          expect((await device.waitFor((p) => p.payload.pane_id === paneId, "alert once no page is in use", 5_000)).payload.body).toBe("waiting for your input");
          await tell(true); page.close();
          page = await RecordingSocket.connect(`ws://127.0.0.1:${bridge.server.port}/ws`);
          let alerted = false;
          for (let attempt = 0; attempt < 8 && !alerted; attempt++) {
            expect([await report("working"), await report("blocked")]).toEqual([true, true]);
            await bridge.server.alertsSettled(); alerted = alerts().length === 2;
          }
          expect(alerted).toBe(true);
        });
      } finally { page?.close(); device.stop(); }
    });
  }, 60_000);

  it("reports a Codex unknown after work as done over WS and HTTP and delivers its completion push", async () => {
    await withWorkspace({ cwd: tmpdir(), label: "ovis-test-codex-finish" }, async (created) => {
      await withWorkspace({ cwd: tmpdir(), label: "ovis-test-codex-probe" }, async (probe) => {
        const paneId = created.root_pane.pane_id, probeId = probe.root_pane.pane_id;
        const device = await startFakePushService();
        let watcher: RecordingSocket | undefined;
        try {
          await herdrRpc("pane.report_agent", { pane_id: paneId, source: "manual", agent: "codex", state: "unknown" });
          await withTestServer({ prefix: "ovis-codex-finish-", machines: false, pushLoopbackHttp: true, alertTiming: { short: 0, long: 0, longTurn: 0 } }, async (bridge) => {
            watcher = await RecordingSocket.connect(`ws://127.0.0.1:${bridge.server.port}/ws`);
            expect((await postJson(bridge.url("/api/push/subscribe"), { subscription: device.subscription, alerts: { input: false, done: "always" } })).status).toBe(204);
            expect(await probeAgentStatus(watcher, probeId, ["working", "blocked"])).toBe(true);
            let finishId = 0, finishEpoch: string | undefined;
            const report = async (agent: string, state: string, expected: string) => {
              watcher!.seen.length = 0;
              const frameReady = watcher!.waitFor((m) => m.type === "pane-status" && m.pane_id === paneId && m.agent_status === expected, `${agent}/${state} presented as ${expected}`, 5_000);
              await herdrRpc("pane.report_agent", { pane_id: paneId, source: "manual", agent, state });
              const frame = await frameReady;
              if (frame.type !== "pane-status" || typeof frame.finish_epoch !== "string") throw new Error("expected status frame with epoch");
              if (expected === "done") finishId++;
              expect(frame.finish_id).toBe(finishId);
              if (finishEpoch) expect(frame.finish_epoch).toBe(finishEpoch);
              finishEpoch = frame.finish_epoch;
              const rawStatus = (await sessionSnapshot()).panes.find((p) => p.pane_id === paneId)?.agent_status;
              if (state === "idle") expect(rawStatus === "idle" || rawStatus === "done").toBe(true); else expect(rawStatus).toBe(state);
              const shown = await getJson<{ snapshot: SessionSnapshot }>(bridge.url("/api/session"));
              expect(shown.snapshot.panes.find((p) => p.pane_id === paneId)?.agent_status).toBe(expected);
              expect(shown.snapshot.agents.find((p) => p.pane_id === paneId)?.agent_status).toBe(expected);
              expect([shown.snapshot.finish_epoch, shown.snapshot.panes.find((p) => p.pane_id === paneId)?.finish_id]).toEqual([finishEpoch, finishId]);
            };
            const finishes = () => device.received.filter((m) => m.payload.pane_id === paneId);
            for (let turn = 0; turn < 2; turn++) {
              await report("codex", "working", "working"); await report("codex", "unknown", "done");
              await device.waitFor((m) => m.payload.pane_id === paneId && finishes().length === turn + 1, "Codex completion push", 5_000);
            }
            expect(finishes()).toHaveLength(2);
            expect(finishes().every((m) => m.payload.body === "work finished" && m.vapidValid)).toBe(true);
            await report("pi", "working", "working"); await report("claude", "unknown", "working");
            expect(finishes()).toHaveLength(2);
            await report("claude", "idle", "done");
            await device.waitFor((m) => m.payload.pane_id === paneId && finishes().length === 3, "handoff completion push", 5_000);
            expect(finishes()).toHaveLength(3);
            await postJson(bridge.url("/api/push/subscribe"), { endpoint: device.subscription.endpoint }, {}, "DELETE").catch(() => undefined);
          });
        } finally { watcher?.close(); device.stop(); }
      });
    });
  }, 40_000);

  it("alerts on the very first change after a restart, measured against herdr's snapshot", async () => {
    await withWorkspace({ label: "ovis-test-push-restart", cwd: "/tmp" }, async (watched) => {
      await withWorkspace({ label: "ovis-test-push-probe", cwd: "/tmp" }, async (probe) => {
        const watchedId = watched.root_pane.pane_id, probeId = probe.root_pane.pane_id;
        const device = await startFakePushService();
        let watcher = null as RecordingSocket | null;
        try {
          await herdrRpc("pane.report_agent", { pane_id: watchedId, source: "manual", agent: "claude", state: "working" });
          expect((await sessionSnapshot()).panes.find((p) => p.pane_id === watchedId)?.agent_status).toBe("working");
          await withTestServer({ prefix: "ovis-restart-", alertTiming: { short: 0, long: 0, longTurn: 0 }, pushLoopbackHttp: true }, async (restarted) => {
            expect((await postJson(restarted.url("/api/push/subscribe"), { subscription: device.subscription })).status).toBe(204);
            watcher = await RecordingSocket.connect(`ws://127.0.0.1:${restarted.server.port}/ws`);
            expect(await probeAgentStatus(watcher, probeId, ["working", "idle"])).toBeTrue();
            await herdrRpc("pane.report_agent", { pane_id: watchedId, source: "manual", agent: "claude", state: "blocked" });
            await watcher.waitFor((m) => m.type === "pane-status" && m.pane_id === watchedId, "watched status", 5_000);
            expect((await device.waitFor((p) => p.payload.pane_id === watchedId, "first push after restart", 5_000)).payload.body).toBe("waiting for your input");
          });
        } finally { watcher?.close(); device.stop(); }
      });
    });
  }, 60_000);
});

describe("pairing and identity", () => {
  const OWNER = "owner@example.com";
  let open: { port: number; stop: () => void };
  const openState = mkdtempSync(join(tmpdir(), "herdr-pairing-"));
  beforeAll(() => { open = createServer({ port: 0, stateDir: openState, tailscaleOwner: OWNER }); });
  afterAll(() => { open?.stop(); rmSync(openState, { recursive: true, force: true }); });
  const openBase = () => `http://127.0.0.1:${open.port}`;
  const proxied = (login?: string, extra: Record<string, string> = {}) => ({ "x-forwarded-for": "100.64.0.9", ...(login ? { "tailscale-user-login": login } : {}), ...extra });
  const authAt = async (origin: string, headers: Record<string, string> = {}) => (await getJson<{ auth: HealthAuth }>(`${origin}/api/health?scope=bridge`, headers)).auth;
  const auth = (headers: Record<string, string> = {}) => authAt(openBase(), headers);
  let cookie = "", deviceId = "";

  it("lets this PC in, and not a proxied request with no login while the PC's Tailscale login is known", async () => {
    expect(await auth()).toMatchObject({ authenticated: true, via: "local" });
    expect(await auth(proxied())).toMatchObject({ authenticated: false, reason: "pairing_required" });
    expect((await fetch(`${openBase()}/api/session`, { headers: proxied() })).status).toBe(401);
  });

  it("does not take a proxied request for this PC when the proxy sends no X-Forwarded-For", async () => {
    expect(await auth({ host: "app.example.test" })).toMatchObject({ authenticated: false, reason: "pairing_required" });
    expect((await fetch(`${openBase()}/api/session`, { headers: { host: "app.example.test" } })).status).toBe(401);
    for (const name of ["x-forwarded-proto", "x-forwarded-host", "x-real-ip", "forwarded", "via"]) expect(await auth({ [name]: "https" })).toMatchObject({ authenticated: false, reason: "pairing_required" });
    for (const host of [`localhost:${open.port}`, `herdr.localhost:${open.port}`, "localhost:5173"]) expect(await auth({ host })).toMatchObject({ authenticated: true, via: "local" });
  });

  it("trusts the PC's own Tailscale login and refuses another", async () => {
    expect(await auth(proxied(OWNER))).toMatchObject({ authenticated: true, via: "tailscale" });
    expect(await auth(proxied("Owner@Example.com"))).toMatchObject({ authenticated: true, via: "tailscale" });
    expect(await auth(proxied("someone@example.com"))).toMatchObject({ authenticated: false, reason: "other_user" });
    const refused = await fetch(`${openBase()}/api/session`, { headers: proxied("someone@example.com") });
    expect([refused.status, await errCode(refused)]).toEqual([403, "other_user"]);
  });

  it("regression: refuses identity headers without a single tailnet forwarded address", async () => {
    for (const forwardedFor of [null, "127.0.0.1", "203.0.113.50", "100.64.0.9, 100.64.0.10"]) {
      const headers = { "tailscale-user-login": OWNER, ...(forwardedFor === null ? {} : { "x-forwarded-for": forwardedFor }) };
      const res = await fetch(`${openBase()}/api/devices`, { headers });
      expect([res.status, await errCode(res)]).toEqual([401, "unauthorized"]);
      expect(await auth(headers)).toMatchObject({ authenticated: false, reason: "pairing_required" });
    }
    expect((await fetch(`${openBase()}/api/devices`, { headers: proxied(OWNER, { "x-forwarded-for": "fd7a:115c:a1e0::1" }) })).status).toBe(200);
  });

  it("lets the owner's own device in with no login header, where serve is the only ingress and one login owns the tailnet", async () => {
    await withTempDir("herdr-sole-user-", async (state) => {
      await withEnv({ OVIS_TAILSCALE_OWNER: undefined }, async () => {
        const NODE = "denisss-macbook-pro-m1.tail5cc90b.ts.net";
        const status = JSON.stringify({ BackendState: "Running", Self: { DNSName: `${NODE}.`, UserID: 7, TailscaleIPs: ["100.101.102.103"] }, Peer: { phone: { DNSName: "phone.tail5cc90b.ts.net.", UserID: 7 } }, User: { "7": { LoginName: OWNER } } });
        const tailnet = new TailnetIdentitySource(async () => status);
        await withEnv({ OVIS_TAILSCALE_SERVE_ONLY: "1" }, async () => {
          await withTestServer({ stateDir: state, tailnet }, async (sole) => {
            await withTestServer({ stateDir: state, tailscaleServeOnly: false, tailnet }, async (off) => {
              await withTestServer({ stateDir: state, tailscaleOwner: OWNER, tailscaleServeOnly: true, tailnet }, async (named) => {
                await withTestServer({ stateDir: state, tailscaleOwner: "named@example.com", tailscaleServeOnly: true, tailnet }, async (other) => {
                  const phone = { ...proxied(), host: NODE };
                  expect(await authAt(sole.baseUrl, phone)).toMatchObject({ authenticated: true, via: "tailscale" });
                  expect((await sole.fetch("/api/session", { headers: phone })).status).not.toBe(401);
                  expect(await authAt(sole.baseUrl, { ...proxied(), host: NODE.toUpperCase() })).toMatchObject({ authenticated: true, via: "tailscale" });
                  expect(await authAt(sole.baseUrl, { ...proxied(), host: "100.101.102.103:7317" })).toMatchObject({ authenticated: true, via: "tailscale" });
                  expect(await authAt(sole.baseUrl, { ...proxied(), host: "evil.example:7317" })).toMatchObject({ authenticated: false, reason: "pairing_required" });
                  expect((await sole.fetch("/api/session", { headers: { ...proxied(), host: "evil.example:7317" } })).status).toBe(401);
                  expect(await authAt(sole.baseUrl, { ...phone, "tailscale-user-login": "someone@example.com" })).toMatchObject({ authenticated: false, reason: "other_user" });
                  expect(await authAt(sole.baseUrl, { ...phone, "tailscale-funnel-request": "?1" })).toMatchObject({ authenticated: false, reason: "pairing_required" });
                  expect(await authAt(sole.baseUrl, { ...phone, "tailscale-user-login": OWNER })).toMatchObject({ authenticated: true, via: "tailscale" });
                  expect(await authAt(sole.baseUrl, { ...phone, "tailscale-user-login": OWNER, "x-forwarded-for": "127.0.0.1" })).toMatchObject({ authenticated: false, reason: "pairing_required" });
                  expect(await authAt(off.baseUrl, proxied())).toMatchObject({ authenticated: false, reason: "pairing_required" });
                  expect(await authAt(off.baseUrl, phone)).toMatchObject({ authenticated: false, reason: "pairing_required" });
                  expect((await off.fetch("/api/session", { headers: proxied() })).status).toBe(401);
                  expect(await authAt(named.baseUrl, phone)).toMatchObject({ authenticated: true, via: "tailscale" });
                  expect(await authAt(other.baseUrl, phone)).toMatchObject({ authenticated: false, reason: "pairing_required" });
                });
              });
            });
          });
        });
      });
    });
  });

  it("refuses a serve request inside the cache's TTL once a node is tagged since the cache was read", async () => {
    await withEnv({ OVIS_TAILSCALE_OWNER: undefined }, async () => {
      const NODE = "stale-pc.example.ts.net";
      const self = { DNSName: `${NODE}.`, TailscaleIPs: ["100.101.102.103"], UserID: 7 };
      const sole = JSON.stringify({ BackendState: "Running", Self: self, User: { "7": { LoginName: OWNER } } });
      const tagged = JSON.stringify({ BackendState: "Running", Self: self, Peer: { node: { UserID: 7, Tags: ["tag:server"] } }, User: { "7": { LoginName: OWNER } } });
      let read = 0;
      const tailnet = new TailnetIdentitySource(() => Promise.resolve(read++ === 0 ? sole : tagged));
      await tailnet.freshIdentity(NODE);
      await withTestServer({ prefix: "herdr-stale-identity-", tailscaleServeOnly: true, tailnet }, async (serveOnly) => {
        expect(await authAt(serveOnly.baseUrl, { ...proxied(), host: NODE })).toMatchObject({ authenticated: false, reason: "pairing_required" });
      });
    });
  });

  it("regression: lets the owner's login in as soon as Tailscale finishes starting, not five minutes after a boot", async () => {
    await withTempDir("herdr-boot-identity-", async (state) => {
      await withEnv({ OVIS_TAILSCALE_OWNER: undefined }, async () => {
        writeFileSync(join(state, "devices.json"), JSON.stringify({ gate_closed_at: new Date().toISOString(), devices: [] }));
        const starting = JSON.stringify({ BackendState: "NoState", Self: { DNSName: "" } });
        const running = JSON.stringify({ BackendState: "Running", Self: { DNSName: "pc.example.ts.net.", UserID: 7, TailscaleIPs: ["100.101.102.103"] }, User: { "7": { LoginName: OWNER } } });
        let reads = 0;
        const tailnet = new TailnetIdentitySource(async () => reads++ === 0 ? starting : running);
        await tailnet.freshIdentity(null);
        await withTestServer({ stateDir: state, tailnet }, async (booted) => {
          const start = Date.now(), clock = spyOn(Date, "now").mockImplementation(() => start + 3_000);
          try {
            expect(await authAt(booted.baseUrl, proxied(OWNER))).toMatchObject({ authenticated: true, via: "tailscale" });
            const settled = reads;
            expect(await authAt(booted.baseUrl, proxied(OWNER))).toMatchObject({ authenticated: true, via: "tailscale" });
            expect(reads).toBe(settled);
            expect(await authAt(booted.baseUrl, proxied("someone@example.com"))).toMatchObject({ authenticated: false, reason: "other_user" });
            expect(await authAt(booted.baseUrl, proxied())).toMatchObject({ authenticated: false, reason: "pairing_required" });
          } finally { clock.mockRestore(); }
        });
      });
    });
  });

  it("takes the login named in OVIS_TAILSCALE_OWNER for the PC's own, as a tagged node needs", async () => {
    await withEnv({ OVIS_TAILSCALE_OWNER: " named@example.com " }, async () => {
      await withTestServer({ prefix: "herdr-named-owner-" }, async (named) => {
        expect(await authAt(named.baseUrl, proxied("named@example.com"))).toMatchObject({ authenticated: true, via: "tailscale" });
        expect(await authAt(named.baseUrl, proxied("someone@example.com"))).toMatchObject({ authenticated: false, reason: "other_user" });
        expect(await authAt(named.baseUrl, proxied())).toMatchObject({ authenticated: false, reason: "pairing_required" });
      });
    });
  });

  it("never treats a Funnel request as open", async () => {
    expect(await auth(proxied(undefined, { "tailscale-funnel-request": "?1" }))).toMatchObject({ authenticated: false, reason: "pairing_required" });
  });

  it("pairs a device with a code from this PC, and the gate closes for strangers", async () => {
    expect((await fetch(`${openBase()}/api/devices/pair/start`, { method: "POST" })).status).toBe(403);
    const started = await fetch(`${openBase()}/api/devices/pair/start`, { method: "POST", headers: GUARD });
    expect(started.status).toBe(200);
    const { code } = (await started.json()) as { code: string; expires_at: string };
    expect(code).toMatch(/^\d{6}$/);
    const wrong = await postJson(`${openBase()}/api/devices/pair`, { code: code === "000000" ? "111111" : "000000", label: "x" }, { ...GUARD, ...proxied() });
    expect([wrong.status, await errCode(wrong)]).toEqual([401, "invalid_code"]);
    const paired = await postJson(`${openBase()}/api/devices/pair`, { code, label: "  Test  phone " }, { ...GUARD, ...proxied() });
    expect(paired.status).toBe(204);
    const setCookie = paired.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(/^ovis_device=[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=/);
    cookie = setCookie.split(";")[0]!;
    expect(await auth({ ...proxied(), cookie })).toMatchObject({ authenticated: true, via: "device" });
    expect(await auth(proxied())).toMatchObject({ authenticated: false, reason: "pairing_required" });
    expect((await fetch(`${openBase()}/api/session`, { headers: proxied() })).status).toBe(401);
    expect(await auth()).toMatchObject({ authenticated: true, via: "local" });
    expect(await auth(proxied(OWNER))).toMatchObject({ authenticated: true, via: "tailscale" });
    const list = await getJson<{ devices: Array<{ id: string; label: string; current: boolean }> }>(`${openBase()}/api/devices`, { ...proxied(), cookie });
    expect(list.devices.map((d) => [d.label, d.current])).toEqual([["Test phone", true]]);
    deviceId = list.devices[0]!.id;
    expect(readFileSync(join(openState, "devices.json"), "utf8")).not.toContain(cookie.split("=")[1]);
  });

  it("renames and revokes a device; signing out drops its cookie", async () => {
    const renamed = await postJson(`${openBase()}/api/devices/${deviceId}`, { label: "Kitchen iPad" }, GUARD, "PATCH");
    expect(((await renamed.json()) as { label: string }).label).toBe("Kitchen iPad");
    const out = await fetch(`${openBase()}/api/auth`, { method: "DELETE", headers: { cookie } });
    expect(out.headers.get("set-cookie") ?? "").toContain("ovis_device=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0");
    expect((await fetch(`${openBase()}/api/devices/${deviceId}`, { method: "DELETE", headers: GUARD })).status).toBe(204);
    expect((await fetch(`${openBase()}/api/devices/${deviceId}`, { method: "DELETE", headers: GUARD })).status).toBe(404);
    expect(await auth({ ...proxied(), cookie })).toMatchObject({ authenticated: false, reason: "pairing_required" });
    expect(await auth(proxied())).toMatchObject({ authenticated: false, reason: "pairing_required" });
    expect(await auth()).toMatchObject({ authenticated: true, via: "local" });
  });

  it.each([[false, false], [true, false], [true, true]] as const)("revokes every device with the correct owner boundary and cookie cleanup (Step 2: %s, bound: %s)", async (accountOpensAll, bound) => {
    await withTempDir("herdr-revoke-all-mode-", async (dir) => {
      const service = new FakeAccountService(); service.opensAll = true;
      if (bound) await registerSnapshotPc(service, { stateDir: dir });
      await withTestServer({ stateDir: dir, tailscaleOwner: OWNER, accountOpensAll, accountService: { url: "https://account.test", fetch: service.fetch } }, async (app) => {
        const pair = async (label: string) => {
          const { code } = (await (await app.fetch("/api/devices/pair/start", { method: "POST", headers: GUARD })).json()) as { code: string };
          const paired = await postJson(app.url("/api/devices/pair"), { code, label }, { ...GUARD, ...proxied() });
          expect(paired.status).toBe(204);
          const c = paired.headers.get("set-cookie")!.split(";")[0]!;
          expect(await authAt(app.baseUrl, { ...proxied(), cookie: c })).toMatchObject({ authenticated: true, via: "device" });
          return c;
        };
        const phone = await pair("Phone"), tablet = await pair("Tablet");
        if (bound) { await pressInto(service, app.server.context.services); expect(await app.server.context.services.accountMailbox.readSnapshot()).toMatchObject({ committed: true }); }
        const asDevice = await app.fetch("/api/devices/revoke-all", { method: "DELETE", headers: GUARD });
        expect([asDevice.status, await errCode(asDevice)]).toEqual([400, "method_not_allowed"]);
        expect((await app.fetch("/api/devices/revoke-all", { method: "POST" })).status).toBe(403);
        const deviceReply = await app.fetch("/api/devices/revoke-all", { method: "POST", headers: { ...GUARD, ...proxied(), cookie: tablet } });
        if (bound) {
          expect([deviceReply.status, await errCode(deviceReply)]).toEqual([403, "local_required"]);
          expect(await authAt(app.baseUrl, { ...proxied(), cookie: tablet })).toMatchObject({ authenticated: true, via: "device" });
        }
        const revoked = bound ? await app.fetch("/api/devices/revoke-all", { method: "POST", headers: GUARD }) : deviceReply;
        expect([revoked.status, revoked.headers.get("cache-control"), await revoked.json(), revoked.headers.getSetCookie()])
          .toEqual([200, "no-store", { revoked: 2 }, [DEVICE_COOKIE_CLEARED, CLEAR_LEGACY_DEVICE_COOKIE]]);
        expect(revoked.headers.get("content-type")).toContain("application/json");
        for (const c of [phone, tablet]) expect(await authAt(app.baseUrl, { ...proxied(), cookie: c })).toMatchObject({ authenticated: false, reason: "pairing_required" });
        expect((await getJson<{ devices: unknown[] }>(app.url("/api/devices"))).devices).toEqual([]);
        expect(await authAt(app.baseUrl, proxied())).toMatchObject({ authenticated: false, reason: "pairing_required" });
        expect(await authAt(app.baseUrl)).toMatchObject({ authenticated: true, via: "local" });
        expect(await authAt(app.baseUrl, proxied(OWNER))).toMatchObject({ authenticated: true, via: "tailscale" });
        const again = await app.fetch("/api/devices/revoke-all", { method: "POST", headers: GUARD });
        expect([again.status, await again.json()]).toEqual([200, { revoked: 0 }]);
        expect(JSON.parse(readFileSync(join(dir, "devices.json"), "utf8"))).toEqual({ gate_closed_at: expect.any(String), devices: [] });
      });
    });
  });

  it("the plugin script prints a code a headless PC's owner can hand to a phone", async () => {
    await withTempDir("herdr-pair-cli-", async (configDir) => {
      const pairCli = async (port: number) => {
        const child = Bun.spawn(["bun", "scripts/plugin.ts", "pair"], { cwd: join(import.meta.dir, ".."), env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", HERDR_PLUGIN_CONFIG_DIR: configDir, OVIS_TOKEN: "" }, stdout: "pipe", stderr: "pipe" });
        const [out, err, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        return { out, err, exitCode };
      };
      const run = await pairCli(open.port);
      expect(run.exitCode, run.err).toBe(0);
      const code = /Pairing code: (\d{3}) (\d{3})/.exec(run.out);
      expect(code).not.toBeNull(); expect(run.out).toContain("enter the code");
      expect((await postJson(`${openBase()}/api/devices/pair`, { code: `${code![1]}${code![2]}`, label: "Phone by CLI" }, { ...GUARD, ...proxied() })).status).toBe(204);
      expect((await getJson<{ devices: Array<{ label: string }> }>(`${openBase()}/api/devices`)).devices.map((d) => d.label)).toContain("Phone by CLI");
      await withTestServer({ prefix: "herdr-pair-cli-token-", token: "cli-t0k3n", tailscaleOwner: null }, async (secured) => {
        writeFileSync(join(configDir, ".env"), "OVIS_TOKEN=cli-t0k3n\n");
        const withToken = await pairCli(secured.server.port);
        expect(withToken.exitCode, withToken.err).toBe(0); expect(withToken.out).toMatch(/Pairing code: \d{3} \d{3}/);
        writeFileSync(join(configDir, "env"), "OVIS_TOKEN=stale\n");
        const withLegacy = await pairCli(secured.server.port);
        expect(withLegacy.exitCode, withLegacy.err).toBe(0); expect(withLegacy.out).toMatch(/Pairing code: \d{3} \d{3}/);
      });
    });
  });

  it.each([true, false])("Step 2=%s: token gates this PC and its Tailscale login; paired devices pass", async (accountOpensAll) => {
    await withTestServer({ prefix: "herdr-pairing-token-", token: "t0k3n", tailscaleOwner: OWNER, accountOpensAll }, async (secured) => {
      const at = (headers: Record<string, string> = {}) => authAt(secured.baseUrl, headers);
      expect(await at()).toMatchObject({ authenticated: false, reason: "token_required" });
      expect(await at({ authorization: "Bearer wrong" })).toEqual({ required: true, authenticated: false, reason: "token_required" });
      expect(await at({ authorization: "Bearer t0k3n" })).toMatchObject({ authenticated: true, via: "token", bearer: true });
      const ownerAuth: HealthAuth = { required: false, authenticated: true, via: "token", role: "drive" };
      expect(await at({ cookie: "ovis_token=t0k3n" })).toEqual(ownerAuth);
      expect(await at({ cookie: "ovis_token=t0k3n", authorization: "Bearer wrong" })).toEqual(ownerAuth);
      expect(await at(proxied(OWNER))).toMatchObject({ authenticated: false, reason: "token_required" });
      expect(await at(proxied("someone@example.com"))).toMatchObject({ authenticated: false, reason: "token_required" });
      expect(await at({ ...proxied(OWNER), authorization: "Bearer t0k3n" })).toMatchObject({ authenticated: true, via: "token" });
      expect((await secured.fetch("/api/session", { headers: proxied(OWNER) })).status).toBe(401);
      expect((await secured.fetch("/ws", { headers: proxied(OWNER) })).status).toBe(401);
      const { code } = (await (await secured.fetch("/api/devices/pair/start", { method: "POST", headers: { ...GUARD, authorization: "Bearer t0k3n" } })).json()) as { code: string };
      const paired = await postJson(secured.url("/api/devices/pair"), { code }, GUARD);
      expect(paired.status).toBe(204);
      expect(await at({ cookie: (paired.headers.get("set-cookie") ?? "").split(";")[0]! })).toMatchObject({ authenticated: true, via: "device" });
    });
  });
});

describe("token auth", () => {
  const TOKEN = "s3cret";
  let secured: { port: number; stop: () => void };
  beforeAll(() => { secured = createServer({ port: 0, token: TOKEN, stateDir }); });
  afterAll(() => { secured?.stop(); });
  const securedBase = () => `http://127.0.0.1:${secured.port}`;
  const wsUrl = () => `ws://127.0.0.1:${secured.port}/ws`;

  it("rejects an unauthenticated API call with 401 unauthorized", async () => {
    const res = await fetch(`${securedBase()}/api/session`);
    expect([res.status, await errCode(res)]).toEqual([401, "unauthorized"]);
  });

  it("keeps web push behind the gate: a subscription receives pane titles", async () => {
    for (const [method, path] of [["GET", "/api/push"], ["POST", "/api/push/subscribe"], ["POST", "/api/push/test"]] as const) {
      expect((await fetch(`${securedBase()}${path}`, { method, body: method === "GET" ? undefined : "{}" })).status).toBe(401);
    }
  });

  it("keeps the image upload behind the gate", async () => {
    const res = await postJson(`${securedBase()}/api/pane/image`, { pane_id: "w1:p1", content_type: "image/png", data_base64: "aaaa" });
    expect([res.status, await errCode(res)]).toEqual([401, "unauthorized"]);
  });

  it("keeps /api/health public and advertises the gate state", async () => {
    const res = await fetch(`${securedBase()}/api/health`);
    const body = (await res.json()) as { ok: boolean; auth: HealthAuth; herdr: { version: string; protocol: number; terminal_attach?: boolean } };
    expect([res.status, body.auth, body.herdr.terminal_attach]).toEqual([200, { required: true, authenticated: false, reason: "token_required" }, true]);
  });

  it("tells a client that got in when this server is open to the network, and nobody else", async () => {
    type HealthBody = { auth: HealthAuth; lan_exposure?: LanExposure };
    await withTestServer({ prefix: "herdr-lan-", hostname: "0.0.0.0" }, async (open) => {
      const health = (headers: Record<string, string> = {}) => getJson<HealthBody>(open.url("/api/health"), headers);
      expect((await health()).lan_exposure).toEqual({ host: "0.0.0.0" });
      const refused = await health({ "x-forwarded-for": "100.64.0.9", "tailscale-funnel-request": "?1" });
      expect(refused.auth).toMatchObject({ required: true, authenticated: false, reason: "pairing_required" });
      expect(refused.lan_exposure).toBeUndefined();
      const { code } = (await (await open.fetch("/api/devices/pair/start", { method: "POST", headers: GUARD })).json()) as { code: string };
      const paired = await postJson(open.url("/api/devices/pair"), { code, label: "Phone" }, { ...GUARD, "x-forwarded-for": "100.64.0.9" });
      expect(paired.status).toBe(204);
      expect((await health()).lan_exposure).toEqual({ host: "0.0.0.0" });
      expect((await health({ cookie: paired.headers.get("set-cookie")!.split(";")[0]! })).auth).toMatchObject({ authenticated: true, via: "device" });
      expect((await health()).auth).toMatchObject({ authenticated: true, via: "local" });
      expect((await health()).lan_exposure).toBeUndefined();
    });
    await withTestServer({ prefix: "herdr-lan-", hostname: "127.0.0.1" }, async (loopback) => {
      expect((await getJson<HealthBody>(loopback.url("/api/health"))).lan_exposure).toBeUndefined();
    });
    expect((await getJson<HealthBody>(`${securedBase()}/api/health`)).lan_exposure).toBeUndefined();
  });

  it("refuses a token that does not match", async () => {
    const res = await postJson(`${securedBase()}/api/auth`, { token: "wrong" });
    expect([res.status, await errCode(res)]).toEqual([401, "invalid_token"]);
  });

  it("hands back a hardened session cookie for the right token", async () => {
    const res = await postJson(`${securedBase()}/api/auth`, { token: TOKEN });
    expect(res.status).toBe(204);
    const c = res.headers.get("set-cookie") ?? "";
    for (const part of [`ovis_token=${TOKEN}`, "HttpOnly", "SameSite=Strict", "Max-Age=31536000"]) expect(c).toContain(part);
  });

  it("accepts the session cookie", async () => { expect((await fetch(`${securedBase()}/api/session`, { headers: { cookie: `ovis_token=${TOKEN}` } })).status).toBe(200); });
  it("accepts a bearer token", async () => { expect((await fetch(`${securedBase()}/api/session`, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(200); });
  it("expires the cookie on logout", async () => {
    const res = await fetch(`${securedBase()}/api/auth`, { method: "DELETE" });
    expect(res.status).toBe(204); expect(res.headers.get("set-cookie") ?? "").toContain("Max-Age=0");
  });

  it("never upgrades a websocket without a token", async () => {
    const ws = new WebSocket(wsUrl());
    const outcome = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no error/close within 5000ms")), 5000);
      const settle = (r: string) => { clearTimeout(timer); resolve(r); };
      ws.addEventListener("error", () => settle("error"));
      ws.addEventListener("close", () => settle("close"));
      ws.addEventListener("open", () => { clearTimeout(timer); ws.close(); reject(new Error("the upgrade succeeded without a token")); });
    });
    expect(["error", "close"]).toContain(outcome);
  }, 10000);

  it("upgrades a websocket that carries the cookie", async () => {
    const ws = connectWithCookie(wsUrl(), `ovis_token=${TOKEN}`);
    const first = await new Promise<{ type: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no message within 5000ms")), 5000);
      ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("the upgrade was refused despite a valid cookie")); });
      ws.addEventListener("message", (event) => {
        const msg = JSON.parse(String((event as MessageEvent).data)) as { type: string };
        if (msg.type === "snapshot") { clearTimeout(timer); resolve(msg); }
      });
    });
    expect(first.type).toBe("snapshot"); ws.close();
  }, 10000);
});

describe("bind address", () => {
  it("serves the API on the requested hostname", async () => {
    await withTestServer({ stateDir, hostname: "127.0.0.1" }, async (loopback) => {
      expect((await loopback.fetch("/api/health")).status).toBe(200);
    });
  });
});

describe("generated wire types", () => {
  it("carries an unknown agent_status through instead of dropping or throwing", async () => {
    const { snapshot } = await getJson<{ snapshot: SessionSnapshot }>(`${base()}/api/session`);
    const roundTripped = JSON.parse(JSON.stringify({ ...snapshot, workspaces: snapshot.workspaces.map((w) => ({ ...w, agent_status: "teleporting" as AgentStatus })) })) as SessionSnapshot;
    for (const w of roundTripped.workspaces) expect(w.agent_status).toBe("teleporting");
    expect(roundTripped.workspaces.length).toBe(snapshot.workspaces.length);
  });
});

describe("PC management API", () => {
  it("reports bridge auth independently of herdr and exposes the local PC", async () => {
    const health = await fetch(`${base()}/api/health?scope=bridge`);
    expect([health.status, await health.json()]).toEqual([200, expect.objectContaining({ bridge_protocol: 1, auth: expect.objectContaining({ authenticated: true }) })]);
    const list = await fetch(`${base()}/api/machines`);
    expect(list.headers.get("cache-control")).toBe("no-store");
    expect(((await list.json()) as { machines: { id: string; kind: string }[] }).machines[0]).toMatchObject({ id: "local", kind: "local" });
    expect((await fetch(`${base()}/api/machines/local/session`)).status).toBe(200);
    const viaAlias = await fetch(`${base()}/api/machines/local/integrations`);
    expect([viaAlias.status, await viaAlias.json()]).toEqual([200, await getJson(`${base()}/api/integrations`)]);
  });

  it("rejects CSRF, malformed targets and remote forwarding outside the allowlist", async () => {
    for (const headers of [{}, { "x-herdr-machine": "1", origin: "https://evil.invalid" }, { "x-herdr-machine": "1", "sec-fetch-site": "cross-site" }] as Record<string, string>[]) {
      expect((await fetch(`${base()}/api/machines/setup`, { method: "POST", headers, body: JSON.stringify({ destination: "host" }) })).status).toBe(403);
    }
    expect((await fetch(`${base()}/api/machines/setup`, { method: "POST", headers: { "x-herdr-machine": "1", "x-herdr-update": "1" }, body: JSON.stringify({ destination: "-oProxyCommand=bad" }) })).status).toBe(400);
    expect((await fetch(`${base()}/api/machines/missing/pane/read?pane_id=p1`)).status).toBe(503);
    expect((await fetch(`${base()}/api/machines/missing/auth`)).status).toBe(404);
  });

  it("answers another PC's oversized or unreadable answer with a safe 502", async () => {
    const secret = "fixture-contract-secret";
    let serve = () => new Response("{}");
    const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => serve() });
    const url = `http://127.0.0.1:${peer.port}`, retried: string[] = [], logged: string[] = [];
    const manager = { endpoint: (id: string) => id === "capped-remote" ? { url, token: "contract-token" } : undefined, trackTerminal: () => () => {}, retryNow: (id: string) => { retried.push(id); } } as unknown as MachineManager;
    const ask = (machine: string, path: string, readOnly = false) => handleMachineRequest(new Request(`http://127.0.0.1/api/machines/${machine}/${path}`), manager, undefined, undefined, readOnly);
    const error = spyOn(console, "error").mockImplementation((...args: unknown[]) => { logged.push(args.join(" ")); });
    try {
      serve = () => new Response(`{"prompt":null,"restored":"${secret}${"x".repeat(1024 * 1024)}"}`);
      const large = await ask("capped-remote", "pane/prompt?pane_id=p1", true), tooLarge = await large.json() as ApiError;
      expect([large.status, tooLarge.error.code]).toEqual([502, "remote_response_too_large"]);
      serve = () => new Response(`{"prompt":{"plan_file":"${secret}"`);
      const unreadable = await ask("capped-remote", "pane/prompt?pane_id=p1", true), invalid = await unreadable.json() as ApiError;
      expect([unreadable.status, invalid.error.code]).toEqual([502, "remote_response_invalid"]);
      for (const text of [JSON.stringify(tooLarge), JSON.stringify(invalid), logged.join("\n")]) {
        for (const leaked of [secret, url, "contract-token"]) expect(text).not.toContain(leaked);
      }
      const offline = await ask("missing", "session");
      expect([offline.status, await errCode(offline), retried]).toEqual([503, "machine_offline", ["missing"]]);
    } finally { error.mockRestore(); peer.stop(true); }
  });

  it("gates PC metadata, setup and SSE behind the existing token", async () => {
    await withTestServer({ prefix: "herdr-machine-auth-", token: "machine-test-secret" }, async (gated) => {
      for (const path of ["/api/machines", "/api/machines/events", "/api/machines/setup", "/api/bridge"]) expect((await gated.fetch(path)).status).toBe(401);
      expect((await getJson<{ auth: HealthAuth }>(gated.url("/api/health?scope=bridge"))).auth).toEqual({ required: true, authenticated: false, reason: "token_required" });
    });
  });
});

describe("terminal lens of a bridge without the PTY sidecar", () => {
  const TOKEN = "sidecar-test-secret";
  const told = (sidecar: boolean) => withTestServer({ prefix: "ovis-sidecar-", token: TOKEN, machines: false, sidecar }, async (bridge) => {
    const get = async (path: string) => { const r = await bridge.fetch(path, { headers: { authorization: `Bearer ${TOKEN}` } }); expect(r.status).toBe(200); return ((await r.json()) as { herdr: unknown }).herdr; };
    return { health: await get("/api/health"), bridge: await get("/api/bridge") };
  });

  it("reports a mirror from /api/health and /api/bridge though herdr itself can attach", async () => {
    const herdr = await ping(); expect(herdr.terminal_attach).toBe(true);
    const mirrored = { ...herdr, terminal_attach: false, terminal_mirror: true };
    expect(await told(false)).toEqual({ health: mirrored, bridge: mirrored });
  });

  it("passes herdr's own answer through where the sidecar runs", async () => {
    const herdr = await ping(); expect(herdr).not.toHaveProperty("terminal_mirror");
    expect(await told(true)).toEqual({ health: herdr, bridge: herdr });
  });
});

it("refuses cross-origin changes while allowing same-origin and CLI requests", async () => {
  await withTempDir("ovis-origin-", async (root) => {
    await withWorkspace({ cwd: root, label: "ovis-test-origin" }, async (created) => {
      await withTestServer({ stateDir: root, tailscaleOwner: null, machines: false }, async (instance) => {
        for (const path of ["pane/input", "pane/keys", "pane/close", "pane/focus", "layout/ratio", "workspace/create", "tab/create", "tab/rename", "tab/close", "tab/move", "push/subscribe"]) {
          const res = await instance.fetch(`/api/${path}`, { method: "POST", headers: { origin: "http://other.example", "content-type": "text/plain" }, body: JSON.stringify({ pane_id: created.root_pane.pane_id, text: "must not type", keys: ["Enter"] }) });
          expect([res.status, await errCode(res)]).toEqual([403, "invalid_origin"]);
        }
        for (const headers of [{ origin: instance.baseUrl }, {}] as Record<string, string>[]) {
          expect((await postJson(instance.url("/api/pane/rename"), { pane_id: created.root_pane.pane_id, label: "allowed rename" }, headers)).status).toBe(200);
        }
      });
    });
  });
});

describe("repository diff of a pane's folder", () => {
  it("reads the repository the pane sits in, a folder named from it, and a named folder once the pane is gone", async () => {
    await withTempDir("ovis-test-repo-diff-", async (rawRoot) => {
      const root = realpathSync(rawRoot);
      gitRun(root, "init", "-q", "-b", "main");
      mkdirSync(join(root, "sub"));
      writeFileSync(join(root, "a.txt"), "one\n");
      gitRun(root, "add", "."); gitRun(root, "commit", "-q", "-m", "first");
      writeFileSync(join(root, "a.txt"), "two\n");
      await withWorkspace({ cwd: join(root, "sub"), label: "ovis-test-repo-diff" }, async (created) => {
        const pane = `pane_id=${encodeURIComponent(created.root_pane.pane_id)}`;
        const expected: RepoDiffFileList["files"] = [{ path: "a.txt", old_path: null, status: "modified", additions: 1, deletions: 1, binary: false }];
        for (const url of [
          `${base()}/api/workspace/diff/files?${pane}`, `${base()}/api/machines/local/workspace/diff/files?${pane}`,
          `${base()}/api/workspace/diff/files?${pane}&directory=..`, `${base()}/api/workspace/diff/files?pane_id=no-such-pane&directory=${encodeURIComponent(root)}`,
        ]) {
          const res = await fetch(url);
          expect([url, res.status]).toEqual([url, 200]);
          const list = (await res.json()) as RepoDiffFileList;
          expect(list.repository).toMatchObject({ root, branch: "main", detached: false, unborn: false });
          expect(list.files).toEqual(expected);
        }
        const file = await fetch(`${base()}/api/workspace/diff/file?${pane}&path=a.txt`);
        expect(file.status).toBe(200);
        const answer = (await file.json()) as RepoDiffFilePatch;
        expect(answer).toMatchObject({ file: expected[0], unavailable: null, truncated: false });
        expect(answer.patch).toStartWith("diff --git a/a.txt b/a.txt\n");
        expect(answer.patch).toEndWith("-one\n+two\n");
        const gone = await fetch(`${base()}/api/workspace/diff/files?pane_id=no-such-pane`);
        expect([gone.status, typeof await errCode(gone)]).toEqual([404, "string"]);
        const relative = await fetch(`${base()}/api/workspace/diff/files?pane_id=no-such-pane&directory=sub`);
        expect([relative.status, await errCode(relative)]).toEqual([400, "invalid_cwd"]);
        const posted = await fetch(`${base()}/api/workspace/diff/files?${pane}`, { method: "POST", headers: { "x-herdr-machine": "1" } });
        expect([posted.status, await errCode(posted)]).toEqual([400, "method_not_allowed"]);

        gitRun(root, "add", "."); gitRun(root, "commit", "-q", "-m", "on main");
        gitRun(root, "checkout", "-q", "-b", "feature");
        writeFileSync(join(root, "b.txt"), "branch\n");
        gitRun(root, "add", "."); gitRun(root, "commit", "-q", "-m", "branch work");
        gitRun(root, "update-ref", "refs/remotes/origin/main", "main");
        gitRun(root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
        writeFileSync(join(root, "untracked.txt"), "new\n");
        const mainOid = gitRun(root, "rev-parse", "main"), headOid = gitRun(root, "rev-parse", "HEAD");
        for (const prefix of ["", "machines/local/"]) {
          const refs = await fetch(`${base()}/api/${prefix}workspace/diff/refs?${pane}`);
          expect([prefix, refs.status]).toEqual([prefix, 200]);
          const listed = (await refs.json()) as RepoDiffRefs;
          expect(listed.refs).toEqual([{ name: "refs/heads/feature", oid: headOid }, { name: "refs/heads/main", oid: mainOid }, { name: "refs/remotes/origin/main", oid: mainOid }]);
          expect(listed).toMatchObject({ truncated: false, limits: { max_refs: 200 } });
          const branch = await fetch(`${base()}/api/${prefix}workspace/diff/files?${pane}&scope=branch&base=refs%2Fremotes%2Forigin%2Fmain`);
          expect([prefix, branch.status]).toEqual([prefix, 200]);
          const compared = (await branch.json()) as RepoDiffFileList;
          expect(compared).toMatchObject({ scope: "branch", base: mainOid, head: headOid, comparison: { repository_root: root, head_oid: headOid, base_oid: mainOid, merge_base_oid: mainOid } });
          expect(compared.files.map((f) => [f.path, f.status])).toEqual([["b.txt", "added"], ["untracked.txt", "untracked"]]);
          const comparison = encodeURIComponent(JSON.stringify(compared.comparison));
          const patch = await fetch(`${base()}/api/${prefix}workspace/diff/file?${pane}&scope=branch&path=untracked.txt&comparison=${comparison}`);
          expect([prefix, patch.status]).toEqual([prefix, 200]);
          const read = (await patch.json()) as RepoDiffFilePatch;
          expect(read).toMatchObject({ scope: "branch", comparison: compared.comparison, file: { path: "untracked.txt", status: "untracked", binary: false }, unavailable: null });
          expect(read.patch).toStartWith("diff --git a/untracked.txt b/untracked.txt\n");
          for (const [search, status, code] of [
            [`scope=branch&path=b.txt&comparison=${encodeURIComponent("{\"head_oid\":1}")}`, 400, "invalid_comparison"],
            ...(["head_oid", "base_oid", "merge_base_oid"] as const).map((k) => [`scope=branch&path=b.txt&comparison=${encodeURIComponent(JSON.stringify({ ...compared.comparison, [k]: "a".repeat(41) }))}`, 400, "invalid_comparison"] as const),
            [`scope=branch&path=b.txt&comparison=${encodeURIComponent(JSON.stringify({ ...compared.comparison, head_oid: "0".repeat(40) }))}`, 409, "comparison_changed"],
            ["scope=branch&path=b.txt&base=main", 400, "invalid_comparison"],
          ] as const) {
            const refused = await fetch(`${base()}/api/${prefix}workspace/diff/file?${pane}&${search}`);
            expect([prefix, search, refused.status, await errCode(refused)]).toEqual([prefix, search, status, code]);
          }
          const unknown = await fetch(`${base()}/api/${prefix}workspace/diff/files?${pane}&scope=branch&base=no-such-branch`);
          expect([unknown.status, await errCode(unknown)]).toEqual([404, "revision_not_found"]);
        }
        for (const route of ["refs", "files?scope=branch&base=main"]) {
          const crossSite = await fetch(`${base()}/api/workspace/diff/${route.includes("?") ? route.replace("?", `?${pane}&`) : `${route}?${pane}`}`, { headers: { "sec-fetch-site": "cross-site" } });
          expect([route, crossSite.status, await errCode(crossSite)]).toEqual([route, 403, "cross_site"]);
        }
      });
    });
  });
});

describe("GET /api/sessions/history", () => {
  async function withPiHistoryFixture(root: string, run: (fixture: { file: string; initial: string; url: string }) => Promise<void>, piSessionDeadlineMs?: number): Promise<void> {
    const previous = process.env["PI_CODING_AGENT_SESSION_DIR"];
    let created: Awaited<ReturnType<typeof workspaceCreate>> | undefined;
    let app: ReturnType<typeof createServer> | undefined;
    try {
      const project = join(root, "project"); mkdirSync(project);
      const cwd = realpathSync(project), store = join(root, "sessions");
      const { piSessionFolder } = await import("./session-history.ts");
      const folder = join(store, piSessionFolder(cwd));
      mkdirSync(folder, { recursive: true });
      const file = join(folder, "fixture.jsonl");
      const initial = jsonLine({ type: "session", version: 3, id: "pi-history-fixture", cwd })
        + jsonLine({ type: "message", message: { role: "system", content: "s".repeat(100 * 1024) } })
        + jsonLine({ type: "message", message: { role: "user", content: [{ type: "text", text: "Late" }, { type: "text", text: "prompt" }] } })
        + jsonLine({ type: "session_info", name: " Late name " });
      writeFileSync(file, initial);
      process.env["PI_CODING_AGENT_SESSION_DIR"] = store;
      created = await workspaceCreate({ cwd, label: "ovis-test-pi-history" });
      app = createServer({ port: 0, hostname: "127.0.0.1", stateDir: join(stateDir, basename(root)), piSessionDeadlineMs });
      await run({ file, initial, url: `http://127.0.0.1:${app.port}/api/sessions/history?workspace_id=${encodeURIComponent(created.workspace.workspace_id)}&agent=pi` });
    } finally {
      try { app?.stop(); } finally {
        if (previous === undefined) delete process.env["PI_CODING_AGENT_SESSION_DIR"]; else process.env["PI_CODING_AGENT_SESSION_DIR"] = previous;
        try { if (created) await workspaceClose(created.workspace.workspace_id); } finally { rmSync(root, { recursive: true, force: true }); }
      }
    }
  }

  const readListing = async (url: string) => {
    const response = await fetch(url);
    expect([response.status, response.headers.get("cache-control")]).toEqual([200, "no-store"]);
    return ((await response.json()) as SessionHistoryResponse).sessions;
  };

  it("streams Pi labels past the old head bound and follows appended renames/clears without changing resume IDs", async () => {
    const root = mkdtempSync(join(tmpdir(), "ovis-pi-history-contract-"));
    await withPiHistoryFixture(root, async ({ file, initial, url }) => {
      expect(await readListing(url)).toMatchObject([{ title: "Late name", firstMessage: "Late prompt", resume: { argv: ["pi", "--session", "pi-history-fixture"] } }]);
      writeFileSync(file, initial + jsonLine({ type: "session_info", name: "Renamed" }));
      expect((await readListing(url))[0]?.title).toBe("Renamed");
      writeFileSync(file, initial + jsonLine({ type: "session_info", name: " " }));
      expect((await readListing(url))[0]).toMatchObject({ title: null, firstMessage: "Late prompt" });
      const block = jsonLine({ type: "message", message: { role: "system", content: "s".repeat(1024 * 1024) } });
      for (let n = 0; n < 17; n++) appendFileSync(file, block);
      appendFileSync(file, jsonLine({ type: "session_info", name: "After bounded scan" }));
      expect((await readListing(url))[0]).toMatchObject({ title: "After bounded scan", firstMessage: "Late prompt" });
      const older = join(dirname(file), "older.jsonl");
      writeFileSync(older, initial.replace("pi-history-fixture", "pi-history-older"));
      utimesSync(older, 1, 1);
      const { PiSessionReader, PiMetadataBusy, PiMetadataDeadline } = await import("./pi-session-metadata.ts");
      const originalRead = PiSessionReader.prototype.read;
      let firstComplete = false;
      const refusedRead = spyOn(PiSessionReader.prototype, "read").mockImplementationOnce(function (this: InstanceType<typeof PiSessionReader>, ...args: Parameters<typeof originalRead>) {
        return originalRead.apply(this, args).then((label) => { firstComplete = label?.header?.id === "pi-history-fixture"; return label; });
      }).mockRejectedValueOnce(new PiMetadataBusy("queue"));
      try {
        const busy = await fetch(url), body = await busy.json();
        expect([firstComplete, busy.status, busy.headers.get("retry-after"), busy.headers.get("cache-control")]).toEqual([true, 503, "1", "no-store"]);
        expect(refusedRead).toHaveBeenCalledTimes(2);
        expect(body).toMatchObject({ error: { code: "session_history_busy" } });
        expect(body).not.toHaveProperty("sessions");
      } finally { refusedRead.mockRestore(); }
      for (const failure of [new PiMetadataDeadline(null), new PiMetadataBusy()]) {
        const failedLabel = spyOn(PiSessionReader.prototype, "read").mockImplementation(function (this: InstanceType<typeof PiSessionReader>, ...args: Parameters<typeof originalRead>) {
          return args[3] !== "header" && args[2]?.path === realpathSync(older) ? Promise.reject(failure) : originalRead.apply(this, args);
        });
        try {
          const partial = await fetch(url);
          expect([partial.status, partial.headers.get("cache-control"), partial.headers.get("retry-after")]).toEqual([200, "no-store", null]);
          expect(((await partial.json()) as SessionHistoryResponse).sessions).toMatchObject([
            { id: "pi-history-fixture", title: "After bounded scan" },
            { id: "pi-history-older", title: null, firstMessage: null, resume: { argv: ["pi", "--session", "pi-history-older"] } },
          ]);
        } finally { failedLabel.mockRestore(); }
      }
      expect((await readListing(url))[1]).toMatchObject({ id: "pi-history-older", title: "Late name", firstMessage: "Late prompt" });
    }, 120_000);
  }, 20_000);

  it("lists a 202-session Pi store with 50 long transcripts through the real API", async () => {
    const root = mkdtempSync(join(tmpdir(), "ovis-pi-large-history-contract-"));
    await withPiHistoryFixture(root, async ({ file, url }) => {
      const cwd = realpathSync(join(root, "project"));
      const block = jsonLine({ type: "custom", data: "synthetic extension state ".repeat(45000) });
      utimesSync(file, 1_790_000_000, 1_790_000_000);
      for (let n = 1; n < 202; n++) {
        const path = join(dirname(file), `${n}.jsonl`);
        const body = jsonLine({ type: "session", version: 3, id: `long-${n}`, cwd })
          + (n < 152 ? "" : block + jsonLine({ type: "message", message: { role: "user", content: `Synthetic prompt ${n}` } })
            + jsonLine({ type: "session_info", name: `Synthetic session ${n}` }) + block.repeat(3));
        writeFileSync(path, body); utimesSync(path, 1_790_000_000 + n, 1_790_000_000 + n);
      }
      const rows = await readListing(url);
      expect(rows.map((r) => r.id)).toEqual(Array.from({ length: 50 }, (_, n) => `long-${201 - n}`));
      expect(rows.every((r, n) => r.title === `Synthetic session ${201 - n}` && r.firstMessage === `Synthetic prompt ${201 - n}`)).toBe(true);
      const renamed = join(dirname(file), "201.jsonl");
      appendFileSync(renamed, jsonLine({ type: "session_info", name: "Freshly renamed" }));
      utimesSync(renamed, 1_790_000_202, 1_790_000_202);
      expect((await readListing(url))[0]).toMatchObject({ id: "long-201", title: "Freshly renamed", resume: { argv: ["pi", "--session", "long-201"] } });
    }, 120_000);
  }, 60_000);

  it.each(["workspace creation", "server creation", "server stop", "workspace close"] as const)("cleans up the Pi history fixture when %s fails", async (phase) => {
    const root = mkdtempSync(join(tmpdir(), "ovis-pi-history-failure-"));
    const previous = process.env["PI_CODING_AGENT_SESSION_DIR"], failure = new Error(`synthetic ${phase} failure`);
    const createWorkspace = herdrClient.workspaceCreate, createApp = appModule.createServer, closeWorkspace = herdrClient.workspaceClose;
    const restores: Array<() => void> = [];
    let workspaceId: string | undefined, stop: (() => void) | undefined, stopped = false, closed = false;
    try {
      const creating = spyOn(herdrClient, "workspaceCreate").mockImplementation(async (...args) => { if (phase === "workspace creation") throw failure; const c = await createWorkspace(...args); workspaceId = c.workspace.workspace_id; return c; });
      const starting = spyOn(appModule, "createServer").mockImplementation((...args) => {
        if (phase === "server creation") throw failure;
        const app = createApp(...args), appStop = app.stop; stop = appStop;
        const stopping = spyOn(app, "stop").mockImplementation(() => { const d = appStop(); stopped = true; if (phase === "server stop") throw failure; return d; });
        restores.push(() => stopping.mockRestore()); return app;
      });
      const closing = spyOn(herdrClient, "workspaceClose").mockImplementation(async (...args) => { if (phase === "workspace close") throw failure; await closeWorkspace(...args); closed = true; });
      restores.push(() => creating.mockRestore(), () => starting.mockRestore(), () => closing.mockRestore());
      await expect(withPiHistoryFixture(root, async () => {})).rejects.toBe(failure);
      expect([process.env["PI_CODING_AGENT_SESSION_DIR"], existsSync(root)]).toEqual([previous, false]);
      expect(starting).toHaveBeenCalledTimes(phase === "workspace creation" ? 0 : 1);
      if (stop) expect(stopped).toBe(true);
      if (workspaceId) {
        expect(closing).toHaveBeenCalledWith(workspaceId);
        expect(closed).toBe(phase !== "workspace close");
        expect((await sessionSnapshot()).workspaces.some((w) => w.workspace_id === workspaceId)).toBe(phase === "workspace close");
      }
    } finally {
      for (const restore of restores.reverse()) restore();
      try { if (stop && !stopped) stop(); } finally {
        try { if (workspaceId && !closed) await closeWorkspace(workspaceId); } finally {
          if (previous === undefined) delete process.env["PI_CODING_AGENT_SESSION_DIR"]; else process.env["PI_CODING_AGENT_SESSION_DIR"] = previous;
          rmSync(root, { recursive: true, force: true });
        }
      }
    }
  }, 20_000);

  it("lists a workspace folder's Codex sessions from the server's store, newest first, and none a link puts outside it", async () => {
    await withTempDir("ovis-session-history-contract-", async (root) => {
      const project = join(root, "project"); mkdirSync(project);
      const cwd = realpathSync(project), codexHome = join(root, "codex");
      const rollout = (day: string, id: string, prompt: string) => {
        const dir = join(codexHome, "sessions", "2026", "10", day); mkdirSync(dir, { recursive: true });
        const path = join(dir, `rollout-2026-10-${day}T09-00-00-${id}.jsonl`);
        writeFileSync(path, jsonLine({ type: "session_meta", payload: { id, timestamp: `2026-10-${day}T09:00:00.000Z`, cwd, source: "cli" } }) + jsonLine({ type: "event_msg", payload: { type: "user_message", message: prompt } }));
        return path;
      };
      const older = "00000000-0000-4000-8000-000000000001", newer = "00000000-0000-4000-8000-000000000002", escaped = "00000000-0000-4000-8000-000000000009";
      utimesSync(rollout("01", older, "older prompt"), 1_790_000_000, 1_790_000_000);
      utimesSync(rollout("02", newer, "newer prompt"), 1_790_000_100, 1_790_000_100);
      const outside = join(root, `rollout-2026-10-03T09-00-00-${escaped}.jsonl`);
      writeFileSync(outside, jsonLine({ type: "session_meta", payload: { id: escaped, cwd, source: "cli" } }));
      if (process.platform !== "win32") symlinkSync(outside, join(codexHome, "sessions", "2026", "10", "02", basename(outside)));
      await withWorkspace({ cwd, label: "ovis-test-session-history" }, async (created) => {
        const q = `workspace_id=${encodeURIComponent(created.workspace.workspace_id)}`;
        await withTestServer({ prefix: "ovis-session-history-state-", codexHome }, async (app) => {
          const res = await app.fetch(`/api/sessions/history?${q}&agent=codex`);
          const body = await res.json() as SessionHistoryResponse;
          expect([res.status, body.cwd]).toEqual([200, cwd]);
          expect(body.sessions.map((r) => [r.id, r.firstMessage, r.resume?.argv])).toEqual([[newer, "newer prompt", ["codex", "resume", newer]], [older, "older prompt", ["codex", "resume", older]]]);
          expect((await app.fetch(`/api/sessions/history?${q}&agent=bash`)).status).toBe(400);
        });
        await withBridgeProxy("history-remote", { codexHome }, async ({ manager }) => {
          const remote = await handleMachineRequest(new Request(`http://127.0.0.1/api/machines/history-remote/sessions/history?${q}&agent=codex`), manager);
          expect([remote.status, ((await remote.json()) as SessionHistoryResponse).sessions.map((r) => r.id)]).toEqual([200, [newer, older]]);
        });
      });
    });
  }, 20_000);
});

describe("workspace order evidence", () => {
  async function machinesEvent(origin: string, check: (snapshot: SessionSnapshot) => boolean): Promise<SessionSnapshot> {
    const abort = new AbortController(), timer = setTimeout(() => abort.abort(), 15_000);
    try {
      const reader = (await fetch(`${origin}/api/machines/events`, { signal: abort.signal })).body!.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) throw new Error("event stream ended");
        buffer += value;
        for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
          const data = buffer.slice(0, end).split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
          buffer = buffer.slice(end + 2);
          if (!data) continue;
          const event = JSON.parse(data) as { type: string; machines?: { id: string; snapshot: SessionSnapshot | null }[] };
          const local = event.type === "machines" ? event.machines?.find((m) => m.id === "local")?.snapshot : null;
          if (local && check(local)) return local;
        }
      }
    } finally { clearTimeout(timer); abort.abort(); }
  }

  it("health, session, websocket and move answers share one order per server lifetime", async () => {
    await withTempDir("ovis-order-", async (root) => {
      const state = join(root, "state");
      await withWorkspace({ cwd: root, label: "ovis-test-order-first" }, async (first) => {
        await withWorkspace({ cwd: root, label: "ovis-test-order-second" }, async (second) => {
          await withEnv({ OVIS_BOOT_ID: undefined }, async () => {
            let boot = "";
            await withTestServer({ stateDir: state }, async (app) => {
              const health = async () => (await getJson<{ web_ui: { boot_id: string } }>(app.url("/api/health"))).web_ui.boot_id;
              const session = async () => (await getJson<{ snapshot: SessionSnapshot }>(app.url("/api/session"))).snapshot;
              const move = async (workspaceId: string) => { const r = await postJson(app.url("/api/workspace/move"), { workspace_id: workspaceId, insert_index: 0 }); expect(r.status).toBe(200); return r.json(); };
              boot = await health();
              expect(boot).toEqual(expect.any(String));
              expect(await session()).toMatchObject({ order_epoch: boot, read_seq: 0 });
              expect(await session()).toMatchObject({ order_epoch: boot, read_seq: 0 });
              const ws = await RecordingSocket.connect(`ws://127.0.0.1:${app.server.port}/ws`);
              try { expect(ws.snapshot()).toMatchObject({ order_epoch: boot, read_seq: 0 }); } finally { ws.close(); }
              expect(await move(second.workspace.workspace_id)).toEqual({ ok: true, order_epoch: boot, moved_seq: 1 });
              expect(await session()).toMatchObject({ order_epoch: boot, read_seq: 1 });
              const roster = machinesEvent(app.baseUrl, (s) => (s.read_seq ?? 0) >= 2);
              expect(await move(first.workspace.workspace_id)).toEqual({ ok: true, order_epoch: boot, moved_seq: 2 });
              expect(await roster).toMatchObject({ order_epoch: boot, read_seq: 2 });
              const machines = await getJson<{ machines: { id: string; source_boot_id?: string }[]; verified_source_boot?: unknown }>(app.url("/api/machines"));
              expect(machines.machines[0]).toMatchObject({ id: "local", source_boot_id: boot });
              expect(machines.verified_source_boot).toBeUndefined();
              const verified = await app.fetch("/api/machines?verify_source_boot=local");
              expect([verified.status, ((await verified.json()) as { verified_source_boot: unknown }).verified_source_boot]).toEqual([200, { machine_id: "local", boot_id: boot }]);
              expect((await app.fetch("/api/machines?verify_source_boot=")).status).toBe(400);
              expect((await app.fetch("/api/machines?verify_source_boot=nobody")).status).toBe(404);
            });
            await withTestServer({ stateDir: state }, async (app) => {
              const restarted = (await getJson<{ web_ui: { boot_id: string } }>(app.url("/api/health"))).web_ui.boot_id;
              expect(restarted).not.toBe(boot);
              expect((await getJson<{ snapshot: SessionSnapshot }>(app.url("/api/session"))).snapshot).toMatchObject({ order_epoch: restarted, read_seq: 0 });
              const res = await postJson(app.url("/api/workspace/move"), { workspace_id: second.workspace.workspace_id, insert_index: 0 });
              expect([res.status, await res.json()]).toEqual([200, { ok: true, order_epoch: restarted, moved_seq: 1 }]);
            });
          });
        });
      });
    });
  }, 60_000);
});

describe("POST /api/sessions/resume", () => {
  const NATIVE = process.platform === "linux" && Bun.which("node") !== null && process.env["HERDR_TEST_MODE"] !== "unit";
  const SESSION = "resume", herdr = process.env["OVIS_HERDR_BIN"] || Bun.which("herdr") || "herdr";
  const ID = "00000000-0000-4000-8000-0000000000c1", OTHER = "00000000-0000-4000-8000-0000000000c2", WATCH_TOKEN = "f".repeat(64);
  type Report = { pid: number; resumed: string | null; has: boolean; value: string | null };
  const queued: Report[] = [], waiting: ((report: Report) => void)[] = [];
  let config = "", root = "", home = "", alternate = "", project = "", socket = "", cwd = "", workspaceId = "", foreignWorkspace = "";
  let listener: { port: number; stop: (closeActive?: boolean) => void } | undefined;
  let daemon: ReturnType<typeof Bun.spawn> | undefined;
  let app: ReturnType<typeof createServer> | undefined;
  const saved = { HERDR_SOCKET: process.env["HERDR_SOCKET"], HOME: process.env["HOME"], CLAUDE_CONFIG_DIR: process.env["CLAUDE_CONFIG_DIR"], PATH: process.env["PATH"] };
  const restore = (name: keyof typeof saved) => { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; };
  const rpc = <T,>(method: string, params: Record<string, unknown>) => herdrRpc<T>(method, params, socket);
  const snapshotNow = async () => (await rpc<{ snapshot: SessionSnapshot }>("session.snapshot", {})).snapshot;
  const tabsOf = async (workspace: string) => (await snapshotNow()).tabs.filter((t) => t.workspace_id === workspace).length;
  const nextReport = (): Promise<Report> => {
    const ready = queued.shift();
    if (ready) return Promise.resolve(ready);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no Claude stand-in reported within 20 s")), 20_000);
      waiting.push((r) => { clearTimeout(timer); resolve(r); });
    });
  };
  const transcript = (store: string, id: string) => join(store, "projects", claudeProjectDir(cwd), `${id}.jsonl`);
  const writeSession = (store: string, id: string, prompt: string) => {
    mkdirSync(join(transcript(store, id), ".."), { recursive: true });
    writeFileSync(transcript(store, id), jsonLine({ type: "user", cwd, sessionId: id, timestamp: "2026-10-01T09:00:00.000Z", message: { role: "user", content: prompt } }));
  };
  const sourcePane = async (store: string | null, tabEnv?: Record<string, string>, command = "claude") => {
    const pane = (await rpc<{ root_pane: { pane_id: string } }>("tab.create", { workspace_id: workspaceId, cwd, focus: false, ...(tabEnv ? { env: tabEnv } : {}) })).root_pane.pane_id;
    await rpc("pane.send_text", { pane_id: pane, text: `${store === null ? "env -u CLAUDE_CONFIG_DIR" : `env CLAUDE_CONFIG_DIR='${store}'`} ${command}\n` });
    return { pane, report: await nextReport() };
  };
  const list = async (pane: string) => {
    const res = await fetch(`http://127.0.0.1:${app!.port}/api/sessions/history?workspace_id=${encodeURIComponent(workspaceId)}&agent=claude&pane_id=${encodeURIComponent(pane)}`);
    return [res.status, await res.json()] as [number, SessionHistoryResponse & { error?: { code: string } }];
  };
  const resume = async (body: Record<string, unknown>, headers: Record<string, string> = {}) => {
    const res = await postJson(`http://127.0.0.1:${app!.port}/api/sessions/resume`, body, { ...GUARD, ...headers });
    return [res.status, await res.json()] as [number, SessionResumeResponse & { error?: { code: string; message: string } }];
  };
  const herdrUp = (path: string) => new Promise<void>((resolve, reject) => {
    let over = false, trying = false;
    const finish = (err?: Error) => { if (over) return; over = true; clearTimeout(timer); watcher.close(); err ? reject(err) : resolve(); };
    const attempt = async () => { if (over || trying || !existsSync(path)) return; trying = true; try { await herdrRpc("ping", {}, path, 2_000); finish(); } catch { setImmediate(() => void attempt()); } finally { trying = false; } };
    const watcher = watch(dirname(path), () => void attempt());
    const timer = setTimeout(() => finish(new Error("the resume test's herdr did not start")), 15_000);
    void attempt();
  });
  const startHerdr = async (session: string, configDir: string, path: string, env: Record<string, string>) => {
    mkdirSync(dirname(path), { recursive: true });
    const started = Bun.spawn([herdr, "--session", session, "server"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("HERDR_") && name !== "CLAUDE_CONFIG_DIR")),
      ...testShellEnv(configDir), XDG_CONFIG_HOME: configDir, HOME: home, PATH: `${join(root, "bin")}:${saved.PATH ?? ""}`, ...env,
    } });
    await herdrUp(path);
    return started;
  };
  const stopHerdr = async (session: string, configDir: string, started: ReturnType<typeof Bun.spawn>) => {
    await Bun.spawn([herdr, "--session", session, "server", "stop"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: { ...process.env, XDG_CONFIG_HOME: configDir } }).exited;
    started.kill(); await started.exited;
  };
  const untilPane = (pane: string, check: () => Promise<boolean>, what: string, start: () => Promise<unknown>) => new Promise<void>((resolve, reject) => {
    let over = false, reading = false, again = false;
    const finish = (err?: Error) => { if (over) return; over = true; clearTimeout(timer); subscription.close(); err ? reject(err) : resolve(); };
    const read = async () => {
      if (over) return; if (reading) { again = true; return; }
      reading = true;
      try { if (await check()) finish(); } catch (err) { finish(err as Error); } finally { reading = false; if (again && !over) { again = false; void read(); } }
    };
    const subscription = subscribeEvents([{ type: "pane.updated", pane_id: pane }, { type: "pane.agent_status_changed", pane_id: pane }], {
      onStarted: () => { start().then(() => read(), (err: Error) => finish(err)); }, onEvent: () => void read(), onError: (err) => finish(err),
    }, socket);
    const timer = setTimeout(() => finish(new Error(`herdr never ${what}`)), 10_000);
  });

  beforeAll(async () => {
    if (!NATIVE) return;
    config = mkdtempSync(join(tmpdir(), "hwr-")); root = mkdtempSync(join(tmpdir(), "ovis-claude-resume-"));
    home = join(root, "home"); alternate = join(root, "alternate-store"); project = join(root, "project");
    socket = join(config, "herdr", "sessions", SESSION, "herdr.sock");
    for (const d of [join(home, ".claude"), alternate, project, join(root, "native"), join(root, "bin")]) mkdirSync(d, { recursive: true });
    cwd = realpathSync(project);
    const reports = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data(peer, data) {
      const report = JSON.parse(data.toString()) as Report; peer.end();
      const waiter = waiting.shift(); waiter ? waiter(report) : queued.push(report);
    } } });
    listener = reports;
    copyFileSync(Bun.which("node")!, join(root, "native", "claude"));
    writeFileSync(join(root, "claude.cjs"), `
process.title = "claude";
const fs = require("node:fs"), path = require("node:path"), args = process.argv.slice(2), at = args.indexOf("--resume");
const has = Object.prototype.hasOwnProperty.call(process.env, "CLAUDE_CONFIG_DIR");
const store = process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME, ".claude"), resumed = at >= 0 ? args[at + 1] : null;
if (resumed) fs.appendFileSync(path.join(store, "projects", ${JSON.stringify(claudeProjectDir(cwd))}, resumed + ".jsonl"), JSON.stringify({ type: "user", sessionId: resumed, message: { role: "user", content: "written by the resumed stand-in" } }) + "\\n");
require("node:net").connect(${reports.port}, "127.0.0.1", function () { this.end(JSON.stringify({ pid: process.pid, resumed, has, value: has ? process.env.CLAUDE_CONFIG_DIR : null })); });
setInterval(() => {}, 1 << 30);
`);
    writeFileSync(join(root, "bin", "claude"), `#!/bin/sh\nexec ${JSON.stringify(join(root, "native", "claude"))} ${JSON.stringify(join(root, "claude.cjs"))} "$@"\n`, { mode: 0o755 });
    writeSession(join(home, ".claude"), ID, "default store prompt");
    writeSession(alternate, ID, "alternate store prompt");
    daemon = await startHerdr(SESSION, config, socket, {});
    process.env["HERDR_SOCKET"] = socket; process.env["HOME"] = home; delete process.env["CLAUDE_CONFIG_DIR"];
    const appState = join(root, "app-state"); mkdirSync(appState);
    writeFileSync(join(appState, "devices.json"), JSON.stringify({ gate_closed_at: new Date().toISOString(), devices: [{ id: "0123456789abcdef", label: "Watch fixture", role: "watch", token_hash: createHash("sha256").update(WATCH_TOKEN).digest("hex"), created_at: new Date().toISOString(), last_seen_at: null }] }), { mode: 0o600 });
    app = createServer({ port: 0, hostname: "127.0.0.1", stateDir: appState });
    workspaceId = (await rpc<Awaited<ReturnType<typeof workspaceCreate>>>("workspace.create", { cwd, label: "ovis-test-claude-resume", focus: false })).workspace.workspace_id;
    foreignWorkspace = (await rpc<Awaited<ReturnType<typeof workspaceCreate>>>("workspace.create", { cwd, label: "ovis-test-claude-resume-other", focus: false })).workspace.workspace_id;
  }, 30_000);

  afterAll(async () => {
    app?.stop(); restore("HERDR_SOCKET"); restore("HOME"); restore("CLAUDE_CONFIG_DIR");
    if (daemon) await stopHerdr(SESSION, config, daemon);
    listener?.stop(true);
    if (config) rmSync(config, { recursive: true, force: true });
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it.skipIf(!NATIVE)("real tab.create plus agent.start preserve Claude override presence and store", async () => {
    const before = readFileSync(transcript(join(home, ".claude"), ID), "utf8");
    const shellOnly = (await rpc<{ root_pane: { pane_id: string } }>("tab.create", { workspace_id: workspaceId, cwd, focus: false })).root_pane.pane_id;
    const [shellStatus, shellList] = await list(shellOnly);
    expect([shellStatus, shellList.sessions.map((r) => [r.firstMessage, r.resume?.source?.pane_id])]).toEqual([200, [["default store prompt", shellOnly]]]);
    const exported = await sourcePane(alternate);
    const [status, listed] = await list(exported.pane);
    expect([status, listed.sessions.map((r) => [r.id, r.firstMessage, r.resume?.source?.pane_id])]).toEqual([200, [[ID, "alternate store prompt", exported.pane]]]);
    expect(JSON.stringify(listed)).not.toContain(alternate);
    const alternateKey = listed.sessions[0]!.resume!.source!.store_key, tabs = await tabsOf(workspaceId);
    const [made, created] = await resume({ workspace_id: workspaceId, pane_id: exported.pane, agent: "claude", session_id: ID, store_key: alternateKey });
    expect([made, created.action, created.action === "created" && created.agent_started]).toEqual([200, "created", true]);
    expect(await nextReport()).toMatchObject({ resumed: ID, has: true, value: alternate });
    expect(readFileSync(transcript(alternate, ID), "utf8")).toContain("written by the resumed stand-in");
    expect([readFileSync(transcript(join(home, ".claude"), ID), "utf8"), await tabsOf(workspaceId)]).toEqual([before, tabs + 1]);

    const implicit = await sourcePane(null);
    const [, implicitList] = await list(implicit.pane);
    expect(implicitList.sessions.map((r) => r.firstMessage)).toEqual(["default store prompt"]);
    const implicitKey = implicitList.sessions[0]!.resume!.source!.store_key;
    expect((await resume({ workspace_id: workspaceId, pane_id: implicit.pane, agent: "claude", session_id: ID, store_key: implicitKey }))[1].action).toBe("created");
    expect(await nextReport()).toMatchObject({ resumed: ID, has: false, value: null });
    expect(readFileSync(transcript(join(home, ".claude"), ID), "utf8")).toContain("written by the resumed stand-in");

    const named = await sourcePane(join(home, ".claude"));
    const namedKey = (await list(named.pane))[1].sessions[0]!.resume!.source!.store_key;
    expect(namedKey).not.toBe(implicitKey);
    expect((await resume({ workspace_id: workspaceId, pane_id: named.pane, agent: "claude", session_id: ID, store_key: namedKey }))[1].action).toBe("created");
    expect(await nextReport()).toMatchObject({ resumed: ID, has: true, value: join(home, ".claude") });

    await rpc("pane.report_agent_session", { pane_id: exported.pane, agent: "claude", source: "herdr:claude", seq: 1, agent_session_id: ID, session_start_source: "resume" });
    const focused = (await snapshotNow()).panes.find((p) => p.focused)?.pane_id, counted = await tabsOf(workspaceId);
    expect((await resume({ workspace_id: workspaceId, pane_id: exported.pane, agent: "claude", session_id: ID, store_key: alternateKey }))[1]).toEqual({ action: "opened", workspace_id: workspaceId, pane_id: exported.pane });
    expect([await tabsOf(workspaceId), (await snapshotNow()).panes.find((p) => p.focused)?.pane_id]).toEqual([counted, focused]);
    expect((await resume({ workspace_id: workspaceId, pane_id: implicit.pane, agent: "claude", session_id: ID, store_key: implicitKey }))[1].action).toBe("created");
    expect(await nextReport()).toMatchObject({ resumed: ID, has: false });
  }, 90_000);

  it.skipIf(!NATIVE)("refuses a changed, foreign, forged, watch-only, unreadable or ambiguous source before any tab is made", async () => {
    const source = await sourcePane(alternate);
    const key = (await list(source.pane))[1].sessions[0]!.resume!.source!.store_key;
    const valid = { workspace_id: workspaceId, pane_id: source.pane, agent: "claude", session_id: ID, store_key: key };
    const foreignPane = (await snapshotNow()).panes.find((p) => p.workspace_id === foreignWorkspace)!.pane_id;
    const defaultBefore = readFileSync(transcript(join(home, ".claude"), ID), "utf8");
    const refusals: [number, unknown][] = [];
    const refused = async (body: Record<string, unknown>, expected: [number, string], headers: Record<string, string> = {}) => {
      const tabs = await tabsOf(workspaceId), [status, answer] = await resume(body, headers);
      refusals.push([status, answer]);
      expect([status, answer.error?.code, await tabsOf(workspaceId)]).toEqual([...expected, tabs]);
    };
    await refused(valid, [403, "read_only"], { "x-forwarded-for": "100.64.0.9", cookie: `ovis_device=${WATCH_TOKEN}` });
    for (const [patch, expected] of [
      [{ pane_id: foreignPane }, [400, "pane_not_in_workspace"]], [{ session_id: "../../outside" }, [400, "invalid_session_id"]],
      [{ store_key: alternate }, [400, "invalid_store_key"]], [{ store_key: "0".repeat(24) }, [409, "stale_source"]],
      [{ session_id: OTHER }, [404, "session_not_found"]], [{ agent: "codex" }, [400, "invalid_agent"]],
    ] as [Record<string, unknown>, [number, string]][]) await refused({ ...valid, ...patch }, expected);
    process.kill(source.report.pid);
    await rpc("pane.send_text", { pane_id: source.pane, text: "env -u CLAUDE_CONFIG_DIR claude\n" });
    await nextReport();
    await refused(valid, [409, "stale_source"]);
    const gone = await sourcePane(alternate), goneKey = (await list(gone.pane))[1].sessions[0]!.resume!.source!.store_key;
    await rpc("pane.close", { pane_id: gone.pane });
    await refused({ ...valid, pane_id: gone.pane, store_key: goneKey }, [409, "stale_source"]);
    const unreadable = await sourcePane(join(root, "missing-store"));
    expect((await list(unreadable.pane))[0]).toBe(409);
    await refused({ ...valid, pane_id: unreadable.pane }, [409, "claude_store_unknown"]);
    const tab = await rpc<{ root_pane: { pane_id: string } }>("tab.create", { workspace_id: workspaceId, cwd, focus: false });
    const claudes = async () => ((await rpc<{ process_info: { foreground_processes?: { name?: string }[] } }>("pane.process_info", { pane_id: tab.root_pane.pane_id })).process_info.foreground_processes ?? []).filter((e) => e.name === "claude").length;
    await untilPane(tab.root_pane.pane_id, async () => await claudes() >= 2, "listed both Claude processes", async () => {
      await rpc("pane.send_text", { pane_id: tab.root_pane.pane_id, text: `sh -c 'claude & CLAUDE_CONFIG_DIR=${alternate} claude; wait'\n` });
      await nextReport(); await nextReport();
    });
    expect((await list(tab.root_pane.pane_id))[0]).toBe(409);
    await refused({ ...valid, pane_id: tab.root_pane.pane_id }, [409, "claude_store_unknown"]);
    expect(readFileSync(transcript(join(home, ".claude"), ID), "utf8")).toBe(defaultBefore);
    expect(JSON.stringify(refusals)).not.toMatch(/alternate|prompt|missing-store/);
  }, 90_000);

  it.skipIf(!NATIVE)("refuses wrapped Resume with a valid store key without creating a tab", async () => {
    const store = join(root, "wrapped-store"); writeSession(store, ID, "wrapped store prompt");
    const plain = await sourcePane(store, undefined, "env HERDR_AGENT=claude claude");
    const key = (await list(plain.pane))[1].sessions.find((r) => r.id === ID)!.resume!.source!.store_key;
    const wrapped = await sourcePane(store, undefined, `env HERDR_AGENT=claude bash -c 'exec -a claude "$@"' bash node ${JSON.stringify(join(root, "claude.cjs"))}`);
    const tabs = await tabsOf(workspaceId);
    const [status, answer] = await resume({ workspace_id: workspaceId, pane_id: wrapped.pane, agent: "claude", session_id: ID, store_key: key });
    expect([status, answer.error?.code, await tabsOf(workspaceId)]).toEqual([409, "launch_wrapped", tabs]);
    const [listed, history] = await list(wrapped.pane);
    expect([listed, history.sessions.find((r) => r.id === ID)?.resume]).toEqual([200, null]);
  }, 30_000);

  it.skipIf(!NATIVE)("a source shell without the override is no proof: herdr exporting one withholds Resume before any tab", async () => {
    const implicitKey = (await list((await sourcePane(null)).pane))[1].sessions[0]!.resume!.source!.store_key;
    const exportedSession = "resume-exported";
    await withTempDir("hwr-", async (exportedConfig) => {
      const exportedSocket = join(exportedConfig, "herdr", "sessions", exportedSession, "herdr.sock");
      const exportedRpc = <T,>(method: string, params: Record<string, unknown>) => herdrRpc<T>(method, params, exportedSocket);
      const defaultBefore = readFileSync(transcript(join(home, ".claude"), ID), "utf8");
      const alternateBefore = readFileSync(transcript(alternate, ID), "utf8");
      let exported: ReturnType<typeof Bun.spawn> | undefined;
      try {
        exported = await startHerdr(exportedSession, exportedConfig, exportedSocket, { CLAUDE_CONFIG_DIR: alternate });
        process.env["HERDR_SOCKET"] = exportedSocket;
        const workspace = (await exportedRpc<Awaited<ReturnType<typeof workspaceCreate>>>("workspace.create", { cwd, label: "ovis-test-claude-resume-exported", focus: false })).workspace.workspace_id;
        const pane = (await exportedRpc<{ root_pane: { pane_id: string } }>("tab.create", { workspace_id: workspace, cwd, focus: false })).root_pane.pane_id;
        await exportedRpc("pane.send_text", { pane_id: pane, text: "exec env -u CLAUDE_CONFIG_DIR /bin/sh -c 'claude; exec /bin/sh'\n" });
        expect(await nextReport()).toMatchObject({ has: false });
        const listed = await fetch(`http://127.0.0.1:${app!.port}/api/sessions/history?workspace_id=${encodeURIComponent(workspace)}&agent=claude&pane_id=${encodeURIComponent(pane)}`);
        expect([listed.status, ((await listed.json()) as SessionHistoryResponse).sessions.map((r) => [r.firstMessage, r.resume?.source])]).toEqual([200, [["default store prompt", undefined]]]);
        const countTabs = async () => (await exportedRpc<{ snapshot: SessionSnapshot }>("session.snapshot", {})).snapshot.tabs.filter((t) => t.workspace_id === workspace).length;
        const tabs = await countTabs();
        const [status, refused] = await resume({ workspace_id: workspace, pane_id: pane, agent: "claude", session_id: ID, store_key: implicitKey });
        expect([status, refused.error?.code, await countTabs()]).toEqual([409, "launch_unsupported", tabs]);
        expect([readFileSync(transcript(join(home, ".claude"), ID), "utf8"), readFileSync(transcript(alternate, ID), "utf8")]).toEqual([defaultBefore, alternateBefore]);
      } finally { process.env["HERDR_SOCKET"] = socket; if (exported) await stopHerdr(exportedSession, exportedConfig, exported); }
    });
  }, 60_000);

  it.skipIf(!NATIVE)("answers another PC's Resume through the PC proxy, refusing a stale key there too", async () => {
    const REMOTE = "00000000-0000-4000-8000-0000000000c3";
    writeSession(alternate, REMOTE, "remote store prompt");
    const source = await sourcePane(alternate);
    await withBridgeProxy("resume-remote", {}, async ({ manager }) => {
      const listing = await handleMachineRequest(new Request(`http://127.0.0.1/api/machines/resume-remote/sessions/history?workspace_id=${encodeURIComponent(workspaceId)}&agent=claude&pane_id=${encodeURIComponent(source.pane)}`), manager);
      expect(listing.status).toBe(200);
      const key = ((await listing.json()) as SessionHistoryResponse).sessions.find((r) => r.id === REMOTE)!.resume!.source!.store_key;
      const tabs = await tabsOf(workspaceId);
      const post = (body: Record<string, unknown>) => handleMachineRequest(new Request("http://127.0.0.1/api/machines/resume-remote/sessions/resume", { method: "POST", headers: GUARD, body: JSON.stringify(body) }), manager);
      const stale = await post({ workspace_id: workspaceId, pane_id: source.pane, agent: "claude", session_id: REMOTE, store_key: "0".repeat(24) });
      expect([stale.status, await errCode(stale), await tabsOf(workspaceId)]).toEqual([409, "stale_source", tabs]);
      const made = await post({ workspace_id: workspaceId, pane_id: source.pane, agent: "claude", session_id: REMOTE, store_key: key });
      expect(((await made.json()) as SessionResumeResponse).action).toBe("created");
      expect(await nextReport()).toMatchObject({ resumed: REMOTE, has: true, value: alternate });
      expect(await tabsOf(workspaceId)).toBe(tabs + 1);
    });
  }, 60_000);
});

const namedPreferences = (doc: SharedPreferences) => ({ ...doc, settings: { ...doc.settings, agentHarnessTool: HARNESS_TOOL_DEFAULT }, state_id: expect.stringMatching(/^[0-9a-f]{32}$/) });

describe("shared preferences API", () => {
  async function openEvents(origin: string, headers: Record<string, string>, abort: AbortController) {
    const response = await fetch(`${origin}/api/machines/events`, { headers, signal: abort.signal });
    expect(response.status).toBe(200);
    const documents: SharedPreferences[] = [], listeners = new Set<() => void>();
    void (async () => {
      const reader = response.body!.getReader(), decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read(); if (done) return;
        buffer += decoder.decode(value, { stream: true });
        for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
          const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
          if (!frame.startsWith("data: ")) continue;
          const event = JSON.parse(frame.slice(6)) as MachineEvent;
          if (event.type === "preferences") { documents.push(event.preferences); for (const l of [...listeners]) l(); }
        }
      }
    })().catch(() => undefined);
    const next = (what: string, found: (doc: SharedPreferences) => boolean): Promise<SharedPreferences> => new Promise((resolve, reject) => {
      const check = () => { const hit = documents.find(found); if (hit) { listeners.delete(check); clearTimeout(timer); resolve(hit); } };
      const timer = setTimeout(() => { listeners.delete(check); reject(new Error(`timed out waiting for ${what}`)); }, 10_000);
      listeners.add(check); check();
    });
    return { documents, next };
  }

  it("advertises the mute list from the first document on, saves the first mute, and refuses what is not a list", async () => {
    await withTestServer({ prefix: "herdr-web-ui-test-preferences-", token: "test-preferences", tailscaleOwner: null }, async (app) => {
      const headers = { ...GUARD, authorization: "Bearer test-preferences" }, abort = new AbortController();
      const put = (body: unknown) => postJson(app.url("/api/preferences"), body, headers, "PUT");
      try {
        expect(await getJson(app.url("/api/preferences"), headers)).toEqual({ revision: 0, settings: { agentHarnessTool: HARNESS_TOOL_DEFAULT }, muted_panes: [] });
        const events = await openEvents(app.baseUrl, headers, abort);
        expect(await events.next("the opening document", (d) => d.revision === 0)).toEqual({ revision: 0, settings: { agentHarnessTool: HARNESS_TOOL_DEFAULT }, muted_panes: [] });
        const first = await put({ settings: {}, muted_panes: ["w1:p1"] });
        expect([first.status, await first.json()]).toEqual([200, namedPreferences({ revision: 1, settings: {}, muted_panes: ["w1:p1"] })]);
        expect(await events.next("the first mute", (d) => d.revision === 1)).toEqual(namedPreferences({ revision: 1, settings: {}, muted_panes: ["w1:p1"] }));
        for (const muted of ["w1:p1", [1], [""], [null], ["x".repeat(301)], Array.from({ length: MAX_MUTED_PANES + 1 }, (_, i) => `w1:p${i}`)]) {
          const refused = await put({ settings: {}, muted_panes: muted });
          expect([JSON.stringify(muted).slice(0, 24), refused.status, await errCode(refused)]).toEqual([JSON.stringify(muted).slice(0, 24), 400, "invalid_body"]);
        }
        const huge = await put({ settings: {}, muted_panes: Array.from({ length: 300 }, (_, i) => `${"k".repeat(290)}${i}`) });
        expect([huge.status, await errCode(huge)]).toEqual([413, "too_large"]);
        expect(await getJson(app.url("/api/preferences"), headers)).toEqual(namedPreferences({ revision: 1, settings: {}, muted_panes: ["w1:p1"] }));
        expect(await (await put({ settings: { theme: "light" } })).json()).toEqual(namedPreferences({ revision: 2, settings: { theme: "light" }, muted_panes: ["w1:p1"] }));
        expect(await (await put({ settings: {}, muted_panes: [] })).json()).toEqual(namedPreferences({ revision: 3, settings: { theme: "light" }, muted_panes: [] }));
        await events.next("the cleared list", (d) => d.revision === 3);
        expect(events.documents.map((d) => d.revision)).toEqual([0, 1, 2, 3]);
      } finally { abort.abort(); }
    });
  });

  it("reads a document from before the list as none muted, without a write, and takes the first mute of it", async () => {
    await withTempDir("herdr-web-ui-test-preferences-", async (root) => {
      const stored = { revision: 4, settings: { theme: "dark" }, pins: ["local:w1:p1"] };
      writeFileSync(join(root, "preferences.json"), JSON.stringify(stored));
      await withTestServer({ stateDir: root, token: "test-preferences", tailscaleOwner: null }, async (app) => {
        const headers = { ...GUARD, authorization: "Bearer test-preferences" }, abort = new AbortController();
        try {
          const advertised = { ...stored, settings: { ...stored.settings, agentHarnessTool: HARNESS_TOOL_DEFAULT }, muted_panes: [] };
          expect(await getJson(app.url("/api/preferences"), headers)).toEqual(advertised);
          expect(JSON.parse(readFileSync(join(root, "preferences.json"), "utf8"))).toEqual(stored);
          const events = await openEvents(app.baseUrl, headers, abort);
          expect(await events.next("the opening document", (d) => d.revision === 4)).toEqual(advertised);
          const first = await postJson(app.url("/api/preferences"), { settings: {}, muted_panes: ["w1:p1"] }, headers, "PUT");
          expect(await first.json()).toEqual(namedPreferences({ revision: 5, settings: { theme: "dark" }, pins: ["local:w1:p1"], muted_panes: ["w1:p1"] }));
          expect(JSON.parse(readFileSync(join(root, "preferences.json"), "utf8"))).toEqual({ revision: 5, settings: { theme: "dark" }, pins: ["local:w1:p1"] });
          expect(JSON.parse(readFileSync(join(root, "muted-panes.json"), "utf8"))).toEqual({ muted_panes: ["w1:p1"] });
        } finally { abort.abort(); }
      });
    });
  });

  it("keeps both of two tabs' changes as two revisions, and lets a watching device read but not write", async () => {
    await withTempDir("herdr-web-ui-test-preferences-", async (root) => {
      const watch = seedDevice(root, "Watch", "watch");
      await withTestServer({ stateDir: root, token: "test-preferences", tailscaleOwner: null }, async (app) => {
        const driving = { ...GUARD, authorization: "Bearer test-preferences" }, watching = { ...GUARD, cookie: watch.cookie }, abort = new AbortController();
        try {
          const events = await openEvents(app.baseUrl, watching, abort);
          await events.next("the opening document", (d) => d.revision === 0);
          const [a, b] = await Promise.all([
            postJson(app.url("/api/preferences"), { settings: {}, muted_panes: ["w1:p1"] }, driving, "PUT"),
            postJson(app.url("/api/preferences"), { settings: { theme: "light" } }, driving, "PUT"),
          ]);
          expect([a.status, b.status]).toEqual([200, 200]);
          expect([((await a.json()) as SharedPreferences).revision, ((await b.json()) as SharedPreferences).revision].sort()).toEqual([1, 2]);
          expect(await events.next("both changes", (d) => d.revision === 2)).toEqual(namedPreferences({ revision: 2, settings: { theme: "light" }, muted_panes: ["w1:p1"] }));
          expect(await (await postJson(app.url("/api/preferences"), { settings: {}, muted_panes: [] }, driving, "PUT")).json()).toEqual(namedPreferences({ revision: 3, settings: { theme: "light" }, muted_panes: [] }));
          await events.next("the cleared list", (d) => d.revision === 3);
          expect(events.documents.map((d) => d.revision)).toEqual([0, 1, 2, 3]);
          expect(await getJson(app.url("/api/preferences"), watching)).toEqual(namedPreferences({ revision: 3, settings: { theme: "light" }, muted_panes: [] }));
          const refused = await postJson(app.url("/api/preferences"), { settings: {}, muted_panes: ["w1:p1"] }, watching, "PUT");
          expect([refused.status, await errCode(refused)]).toEqual([403, "read_only"]);
          expect(await getJson(app.url("/api/preferences"), driving)).toMatchObject({ revision: 3, muted_panes: [] });
        } finally { abort.abort(); }
      });
    });
  });
});

describe("access facts on /api/health", () => {
  type Body = { auth: HealthAuth; lan_exposure?: LanExposure; security?: SecuritySummary; herdr_core?: HerdrCoreFacts; herdr_runtime?: HerdrRuntimeFacts };
  const SECRET = "fictional-t0k3n-value", CORE_FACTS: HerdrCoreFacts = { version: "0.1.17", session: "default", running: false };
  const withHealth = <T,>(options: { hostname?: string; token?: string; serveOnly?: boolean; owner?: string | null; seed?: (dir: string) => void; runtime?: RuntimeService; accepted?: () => boolean; bridgeToken?: string },
    fn: (ctx: { port: number; baseUrl: string; stateDir: string; read: (headers?: Record<string, string>, scope?: string) => Promise<{ status: number; cacheControl: string | null; text: string; body: Body }> }) => Promise<T>) =>
    withTempDir("herdr-security-summary-", async (dir) => {
      options.seed?.(dir);
      return withTestServer({
        stateDir: dir, hostname: options.hostname ?? "127.0.0.1", token: options.token ?? "", tailscaleOwner: options.owner ?? null,
        tailscaleServeOnly: options.serveOnly ?? false, herdrCoreFacts: () => CORE_FACTS,
        ...(options.bridgeToken ? { bridgeToken: options.bridgeToken } : {}),
        ...(options.runtime ? { runtimeService: options.runtime } : {}),
        ...(options.accepted ? { launchAccepted: options.accepted } : {}),
      }, (app) => fn({
        port: app.server.port, baseUrl: app.baseUrl, stateDir: dir,
        read: async (headers: Record<string, string> = {}, scope = "") => {
          const response = await app.fetch(`/api/health${scope}`, { headers });
          const text = await response.text();
          return { status: response.status, cacheControl: response.headers.get("cache-control"), text, body: JSON.parse(text) as Body };
        },
      }));
    });

  it("authenticated summary contains only safe facts", async () => {
    await withHealth({ token: SECRET }, async (secured) => {
      for (const scope of ["", "?scope=bridge"]) {
        const answer = await secured.read({ authorization: `Bearer ${SECRET}` }, scope);
        expect([answer.status, answer.cacheControl, answer.body.security]).toEqual([200, "no-store", { token_configured: true, pairing_gate: "open", bind_scope: "loopback", observed_ingress: "direct", public_exposure: "unknown" }]);
        const facts = JSON.stringify(answer.body.security);
        for (const secret of [SECRET, secured.stateDir, "127.0.0.1", "token_hash", "@"]) expect(facts).not.toContain(secret);
        expect(answer.text).not.toContain(SECRET);
      }
    });
    await withHealth({ hostname: "0.0.0.0" }, async (open) => {
      expect((await open.read()).body.security).toEqual({ token_configured: false, pairing_gate: "open", bind_scope: "other", observed_ingress: "direct", public_exposure: "unknown" });
      const { code } = (await (await fetch(`${open.baseUrl}/api/devices/pair/start`, { method: "POST", headers: GUARD })).json()) as { code: string };
      const paired = await postJson(`${open.baseUrl}/api/devices/pair`, { code, label: "Phone" }, { ...GUARD, "x-forwarded-for": "100.64.0.9" });
      expect((await open.read({ cookie: paired.headers.get("set-cookie")!.split(";")[0]! })).body.auth).toMatchObject({ authenticated: true, via: "device" });
      const closed = (await open.read()).body;
      expect(closed.security).toMatchObject({ pairing_gate: "closed", bind_scope: "other" });
      expect(closed.lan_exposure).toBeUndefined();
    });
  });

  it("anonymous health omits security", async () => {
    await withHealth({ token: SECRET, hostname: "0.0.0.0" }, async (secured) => {
      for (const headers of [{}, { authorization: "Bearer wrong" }, { "x-forwarded-for": "203.0.113.7", "tailscale-funnel-request": "?1" }] as Record<string, string>[]) {
        for (const scope of ["", "?scope=bridge"]) {
          const answer = await secured.read(headers, scope);
          expect([answer.body.auth.authenticated, answer.body.security]).toEqual([false, undefined]);
          for (const name of ["token_configured", "pairing_gate", "bind_scope", "observed_ingress", "public_exposure", "0.0.0.0"]) expect(answer.text).not.toContain(name);
        }
      }
    });
  });

  it("tells herdr-core's facts to a signed-in client only, and not on a bridge poll", async () => {
    await withHealth({ token: SECRET, hostname: "0.0.0.0" }, async (secured) => {
      const bearer = { authorization: `Bearer ${SECRET}` };
      const signedIn = await secured.read(bearer);
      expect([signedIn.body.auth.authenticated, signedIn.body.herdr_core]).toEqual([true, CORE_FACTS]);
      expect((await secured.read(bearer, "?scope=bridge")).body.herdr_core).toBeUndefined();
      const anonymous = await secured.read({});
      expect([anonymous.body.auth.authenticated, anonymous.body.herdr_core]).toEqual([false, undefined]);
    });
  });

  it("tells herdr-core's facts to a driving owner only: not a watching device, nor a caller on an open install", async () => {
    let cookie = "";
    await withHealth({ token: SECRET, seed: (dir) => { cookie = seedDevice(dir, "Watch", "watch").cookie; } }, async (secured) => {
      const watching = await secured.read({ cookie, "x-forwarded-for": "192.168.0.20" });
      expect(watching.body.auth).toMatchObject({ authenticated: true, role: "watch" });
      expect(watching.body.herdr_core).toBeUndefined();
      expect((await secured.read({ authorization: `Bearer ${SECRET}` })).body.herdr_core).toEqual(CORE_FACTS);
    });
    await withHealth({ hostname: "0.0.0.0" }, async (open) => {
      const stranger = await open.read({ "x-forwarded-for": "192.168.0.20" });
      expect(stranger.body.auth).toMatchObject({ authenticated: true, via: "open" });
      expect([stranger.body.herdr_core, (await open.read({})).body.herdr_core]).toEqual([undefined, CORE_FACTS]);
    });
  });

  it("says in the bridge's own answer which runtime it serves and whether its launcher took it", async () => {
    let taken = false;
    await withHealth({ accepted: () => taken }, async (app) => {
      const first = (await app.read({}, "?scope=bridge")).body as unknown as { runtime?: string; accepted?: boolean; web_ui?: { boot_id?: string } };
      expect([first.runtime, first.accepted, typeof first.web_ui?.boot_id]).toEqual(["herdr", false, "string"]);
      taken = true;
      expect(((await app.read({}, "?scope=bridge")).body as unknown as { accepted?: boolean }).accepted).toBe(true);
    });
  });

  it("tells the runtime facts to a driving owner only, and takes a switch from that owner's own page only", async () => {
    const facts: HerdrRuntimeFacts = { serving: "herdr", source: "detected", tui: { installed: true, running: true }, app_installed: true, switch_to: "herdr-core", locked: null };
    const asked: unknown[] = [];
    let answer: SwitchAnswer = { ok: true }, cookie = "";
    const runtime: RuntimeService = { facts: () => facts, request: (target) => { asked.push(target); return answer; } };
    await withHealth({ token: SECRET, runtime, bridgeToken: "fictional-bridge-token", seed: (dir) => { cookie = seedDevice(dir, "Watch", "watch").cookie; } }, async (secured) => {
      const bearer = { authorization: `Bearer ${SECRET}` };
      const post = (headers: Record<string, string>, body: unknown = { runtime: "herdr-core" }) => postJson(`${secured.baseUrl}/api/runtime`, body, headers);
      for (const scope of ["", "?scope=bridge"]) {
        expect((await secured.read(bearer, scope)).body.herdr_runtime).toEqual(facts);
        expect((await secured.read({ cookie, "x-forwarded-for": "192.168.0.20" }, scope)).body.herdr_runtime).toBeUndefined();
        expect((await secured.read({}, scope)).body.herdr_runtime).toBeUndefined();
        expect((await secured.read({ authorization: "Bearer fictional-bridge-token" }, scope)).body.herdr_runtime).toEqual(facts);
      }
      expect((await post({})).status).toBe(401);
      expect((await post({ cookie, "x-forwarded-for": "192.168.0.20", "x-herdr-update": "1" })).status).toBe(403);
      expect((await post(bearer)).status).toBe(403);
      expect(asked).toEqual([]);
      const accepted = await post({ ...bearer, "x-herdr-update": "1" });
      expect([accepted.status, await accepted.json(), asked]).toEqual([202, { accepted: true }, ["herdr-core"]]);
      answer = { ok: false, status: 409, code: "runtime_locked", message: "OVIS_RUNTIME decides" };
      const refused = await post({ ...bearer, "x-herdr-update": "1" }, { runtime: "herdr" });
      expect([refused.status, await errCode(refused)]).toEqual([409, "runtime_locked"]);
      expect((await fetch(`${secured.baseUrl}/api/runtime`, { headers: bearer })).status).toBe(400);
    });
    asked.length = 0; answer = { ok: true };
    await withHealth({ hostname: "0.0.0.0", runtime }, async (open) => {
      expect((await postJson(`${open.baseUrl}/api/runtime`, { runtime: "herdr-core" }, { "x-herdr-update": "1", "x-forwarded-for": "192.168.0.20" })).status).toBe(403);
      expect([(await open.read({ "x-forwarded-for": "192.168.0.20" })).body.herdr_runtime, asked]).toEqual([undefined, []]);
    });
  });

  it("watch can read but not change access", async () => {
    let cookie = "";
    await withHealth({ token: SECRET, seed: (dir) => { cookie = seedDevice(dir, "Watch", "watch").cookie; } }, async (secured) => {
      const answer = await secured.read({ cookie, "x-forwarded-for": "192.168.0.20" });
      expect(answer.body.auth).toMatchObject({ authenticated: true, via: "device", role: "watch" });
      expect(answer.body.security).toEqual({ token_configured: true, pairing_gate: "closed", bind_scope: "loopback", observed_ingress: "proxy", public_exposure: "unknown" });
      const id = (await getJson<{ devices: Array<{ id: string }> }>(`${secured.baseUrl}/api/devices`, { cookie })).devices[0]!.id;
      for (const [method, path] of [["POST", "pair/start"], ["PATCH", id], ["DELETE", id]] as const) {
        const res = await fetch(`${secured.baseUrl}/api/devices/${path}`, { method, headers: { ...GUARD, cookie }, body: method === "DELETE" ? undefined : "{}" });
        expect([method, res.status]).toEqual([method, 403]);
      }
      expect((await secured.read({ cookie })).body.security).toMatchObject({ pairing_gate: "closed" });
    });
  });

  it("corrupt registry is unavailable and gated", async () => {
    await withHealth({ hostname: "0.0.0.0", seed: (dir) => writeFileSync(join(dir, "devices.json"), "{ not json") }, async (damaged) => {
      const answer = await damaged.read();
      expect([answer.body.security, answer.body.lan_exposure]).toEqual([{ token_configured: false, pairing_gate: "unavailable", bind_scope: "other", observed_ingress: "direct", public_exposure: "unknown" }, undefined]);
      const stranger = await damaged.read({ "x-forwarded-for": "192.168.0.20" });
      expect(stranger.body.auth).toMatchObject({ authenticated: false, reason: "pairing_required" });
      expect(stranger.body.security).toBeUndefined();
      expect(answer.text).not.toContain(damaged.stateDir);
    });
  });

  it("auth via is not ingress", async () => {
    const OWNER = "owner@example.com", bearer = { authorization: `Bearer ${SECRET}` };
    const tailscaleShape = { ...bearer, "x-forwarded-for": "100.64.0.9", "tailscale-user-login": OWNER };
    for (const [serveOnly, headers, ingress] of [
      [false, bearer, "direct"], [false, { ...bearer, "x-forwarded-for": "203.0.113.7" }, "proxy"], [false, tailscaleShape, "unknown"],
      [false, { ...bearer, "x-forwarded-for": "100.64.0.99", "tailscale-user-login": "unverified@example.test" }, "unknown"], [true, tailscaleShape, "tailscale"],
    ] as Array<[boolean, Record<string, string>, SecuritySummary["observed_ingress"]]>) {
      await withHealth({ token: SECRET, owner: OWNER, serveOnly }, async (secured) => {
        const body = (await secured.read(headers)).body;
        expect(body.auth).toMatchObject({ authenticated: true, via: "token" });
        expect([serveOnly, headers, body.security?.observed_ingress]).toEqual([serveOnly, headers, ingress]);
      });
    }
    await withHealth({}, async (open) => {
      const body = (await open.read({ "x-forwarded-for": "203.0.113.7" })).body;
      expect(body.auth).toMatchObject({ authenticated: true, via: "open" });
      expect(body.security?.observed_ingress).toBe("proxy");
      expect((await open.read({ host: "pc.example.com" })).body.auth).toMatchObject({ authenticated: false, reason: "pairing_required" });
    });
  });

  it("unknown proxy never means local only", async () => {
    await withHealth({}, async (behind) => {
      const answer = await behind.read({ "x-forwarded-for": "203.0.113.7", "x-forwarded-proto": "https" });
      expect([answer.body.security, answer.body.lan_exposure]).toEqual([{ token_configured: false, pairing_gate: "open", bind_scope: "loopback", observed_ingress: "proxy", public_exposure: "unknown" }, undefined]);
      expect((await behind.read({ "x-forwarded-for": "203.0.113.7", "tailscale-user-login": "someone@example.com" })).body.security).toMatchObject({ observed_ingress: "unknown", public_exposure: "unknown" });
    });
    const funnelHeaders = { authorization: `Bearer ${SECRET}`, "x-forwarded-for": "203.0.113.7", "tailscale-funnel-request": "?1" };
    await withHealth({ token: SECRET, owner: "owner@example.com" }, async (u) => {
      expect((await u.read(funnelHeaders)).body.security).toMatchObject({ observed_ingress: "unknown", public_exposure: "unknown" });
    });
    await withHealth({ token: SECRET, owner: "owner@example.com", serveOnly: true }, async (d) => {
      expect((await d.read(funnelHeaders)).body.security).toMatchObject({ observed_ingress: "funnel", public_exposure: "observed" });
    });
  });

  it("bridge health does not require herdr", async () => {
    await withHealth({ token: SECRET }, async (secured) => {
      await withEnv({ HERDR_SOCKET: join(secured.stateDir, "no-herdr.sock") }, async () => {
        const bridge = await secured.read({ authorization: `Bearer ${SECRET}` }, "?scope=bridge");
        expect([bridge.status, bridge.body.security]).toEqual([200, { token_configured: true, pairing_gate: "open", bind_scope: "loopback", observed_ingress: "direct", public_exposure: "unknown" }]);
        const full = await secured.read({ authorization: `Bearer ${SECRET}` });
        expect(full.status).not.toBe(200);
        expect(full.body.security).toBeUndefined();
        expect(full.text).not.toContain(SECRET);
      });
    });
  });
});
