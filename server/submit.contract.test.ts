import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { CLAUDE_FOLDED_DRAFT_MESSAGE } from "../shared/submit-outcome.ts";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createServer, SUBMIT_DEADLINE_MS, SUBMIT_DELAY_MS } from "./index.ts";
import { herdrRpc } from "./herdr/client.ts";
import * as herdr from "./herdr/client.ts";
import * as claudeStore from "./claude-store.ts";
import { PtySession } from "./pty/session.ts";
import { withEnv, withTestServer, writeFiles, type TestServerOptions } from "./server-test-helpers.ts";

const root = mkdtempSync(join(tmpdir(), "ovis-submit-"));
let server: { port: number; stop: () => void };
const workspaces: string[] = [];

const RECORDER = `
const { appendFileSync, writeFileSync } = require("node:fs");
const out = process.argv[2];
process.stdin.setRawMode(true);
process.stdin.resume();
process.stdout.write("\\u001b[?2004h" + (process.argv[3] ?? ""), () => writeFileSync(out, ""));
process.stdin.on("data", (chunk) => appendFileSync(out, JSON.stringify({ at: Date.now(), data: chunk.toString("utf8") }) + "\\n"));
`;

interface Chunk { at: number; data: string }
interface Recorder { pane: string; log: string }
let shell: Recorder, agent: Recorder, codex: Recorder, codexApproval: Recorder, claudeQueue: Recorder, hermes: Recorder, omp: Recorder;

const chunks = (recorder: Recorder): Chunk[] =>
  readFileSync(recorder.log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Chunk);
const typed = (recorder: Recorder, from: number) => chunks(recorder).slice(from).map((chunk) => chunk.data).join("");
const paste = (text: string) => `\u001b[200~${text}\u001b[201~`;
const longLine = Array.from({ length: 24 }, (_, i) => `This is sentence number ${i + 1} of a long dictated message.`).join(" ");
const claudeRule = "─".repeat(60);
const claudeInputScreen = (input: string) => `${claudeRule}\r\n${input}\r\n${claudeRule}`;
const collapsedCodexScreen = "\n• Queued follow-up inputs\n  ? 1 question\n    alt+↑ to answer\n› Ask Codex to do anything\n";
const reportAgent = (pane: string, name: string, state: string) =>
  herdrRpc("pane.report_agent", { pane_id: pane, source: "manual", agent: name, state });

async function received(recorder: Recorder, from: number, count: number): Promise<Chunk[]> {
  for (let i = 0; i < 100; i++) {
    if (typed(recorder, from).split("\r").length > count) return chunks(recorder).slice(from);
    await Bun.sleep(50);
  }
  throw new Error(`no ${count} Enter(s) within 5s: ${JSON.stringify(chunks(recorder).slice(from))}`);
}

async function createPane(label: string): Promise<{ workspaceId: string; pane: string }> {
  const created = await herdrRpc<{ workspace: { workspace_id: string }; root_pane: { pane_id: string } }>(
    "workspace.create", { label: `ovis-test-${label}`, cwd: root, focus: false },
  );
  workspaces.push(created.workspace.workspace_id);
  return { workspaceId: created.workspace.workspace_id, pane: created.root_pane.pane_id };
}

async function recorder(label: string, program: string, screen = "", env = ""): Promise<Recorder> {
  const { pane } = await createPane(`submit-${label}`);
  const log = join(root, `${label}.jsonl`);
  const shown = screen ? ` '${screen.replace(/\n/g, "\r\n")}'` : "";
  await herdrRpc("pane.send_text", { pane_id: pane, text: `${env ? `${env} ` : ""}exec '${program}' '${join(root, "record.js")}' '${log}'${shown}\n` });
  for (let i = 0; i < 200 && !existsSync(log); i++) await Bun.sleep(50);
  expect(existsSync(log)).toBe(true);
  return { pane, log };
}

function waitRecorderBarrier(target: Recorder, from: number, needle: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const watcher = watch(dirname(target.log), () => {
      if (typed(target, from).includes(needle)) { clearTimeout(timer); watcher.close(); resolve(); }
    });
    const timer = setTimeout(() => { watcher.close(); reject(new Error(`${needle} barrier timed out`)); }, 5000);
  });
}

class Socket {
  readonly seen: any[] = [];
  private readonly ws: WebSocket;
  private readonly subscribers = new Set<(message: Record<string, unknown>) => void>();
  private constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.addEventListener("message", (event) => {
      const message: Record<string, unknown> = JSON.parse(String((event as MessageEvent).data));
      this.seen.push(message);
      for (const subscriber of this.subscribers) subscriber(message);
    });
  }
  static async connect(port = server.port): Promise<Socket> {
    const socket = new Socket(`ws://localhost:${port}/ws`);
    await new Promise<void>((resolve) => socket.ws.addEventListener("open", () => resolve()));
    await socket.waitFor((message) => message.type === "snapshot");
    return socket;
  }
  async waitFor(predicate: (message: any) => boolean, ms = 15_000): Promise<any> {
    const found = this.seen.find(predicate);
    if (found) return found;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { this.subscribers.delete(subscriber); reject(new Error(`frame not received within ${ms}ms`)); }, ms);
      const subscriber = (message: Record<string, unknown>) => {
        if (!predicate(message)) return;
        clearTimeout(timeout);
        this.subscribers.delete(subscriber);
        resolve(message);
      };
      this.subscribers.add(subscriber);
    });
  }
  waitSince(mark: number, predicate: (message: any) => boolean, ms = 15_000): Promise<any> {
    return this.waitFor((message) => this.seen.indexOf(message) >= mark && predicate(message), ms);
  }
  send(message: unknown): void { this.ws.send(JSON.stringify(message)); }
  result(id: number): Promise<any> { return this.waitFor((message) => message.type === "submit-result" && message.id === id); }
  submit(id: number, pane_id: string, text: string, extra: Record<string, unknown> = {}): Promise<any> {
    const res = this.result(id);
    this.send({ type: "submit", id, pane_id, text, payload: text, ...extra });
    return res;
  }
  async attach(pane: string, waitType: "input-ready" | "pty-data" = "input-ready", cols = 80, rows = 24): Promise<number> {
    const mark = this.seen.length;
    this.send({ type: "attach", pane_id: pane, cols, rows });
    await this.waitSince(mark, (message) => message.type === waitType && message.pane_id === pane);
    return mark;
  }
  async setRole(mode: "observe" | "interact"): Promise<any> {
    const mark = this.seen.length;
    this.send({ type: "role", mode });
    return this.waitSince(mark, (message) => message.type === "role-ack" && message.mode === mode);
  }
  close(): void { this.ws.close(); }
}

class Spies {
  private readonly list: { mockRestore(): void }[] = [];
  add<T extends { mockRestore(): void }>(spy: T): T { this.list.push(spy); return spy; }
  claudeInput(paneId: string, screen: string | (() => string)) {
    const originalRead = herdr.paneRead;
    const read = this.add(spyOn(herdr, "paneRead").mockImplementation(async (options, socketPath) => {
      const result = await originalRead(options, socketPath);
      return options.paneId === paneId ? { ...result, text: typeof screen === "string" ? screen : screen() } : result;
    }));
    const scroll = this.add(spyOn(herdr, "paneScrollInfo").mockResolvedValue(null));
    return { read, scroll };
  }
  noopDelivery() {
    return {
      prompt: this.add(spyOn(herdr, "agentPrompt").mockResolvedValue(undefined)),
      sendText: this.add(spyOn(herdr, "paneSendText").mockResolvedValue(undefined)),
      sendKeys: this.add(spyOn(herdr, "paneSendKeys").mockResolvedValue(undefined)),
    };
  }
  restoreAll(): void { while (this.list.length) this.list.pop()!.mockRestore(); }
}

async function withSocket<T>(fn: (socket: Socket, spies: Spies) => Promise<T>, port = server.port): Promise<T> {
  const socket = await Socket.connect(port);
  const spies = new Spies();
  try { return await fn(socket, spies); } finally { spies.restoreAll(); socket.close(); }
}

async function withServerSocket<T>(opts: Omit<TestServerOptions, "port">, fn: (socket: Socket, spies: Spies, port: number) => Promise<T>): Promise<T> {
  return withTestServer(opts, (app) => withSocket((socket, spies) => fn(socket, spies, app.server.port), app.server.port));
}

async function withBarePair<T>(pane: string | null, fn: (ctx: { sender: Socket; keeper: Socket; spies: Spies; port: number }) => Promise<T>): Promise<T> {
  return withTestServer({ terminalAttach: false }, async (app) => {
    const [sender, keeper] = [await Socket.connect(app.server.port), await Socket.connect(app.server.port)];
    const spies = new Spies();
    try {
      if (pane) for (const s of [keeper, sender]) await s.attach(pane);
      return await fn({ sender, keeper, spies, port: app.server.port });
    } finally { spies.restoreAll(); sender.close(); keeper.close(); }
  });
}

let draftRequestId = -1;
async function nameDraft(socket: Socket, draft: string): Promise<void> {
  expect(await socket.submit(draftRequestId--, agent.pane, "chat message")).toMatchObject({ ok: false, code: "input_draft", draft });
}

beforeAll(async () => {
  server = createServer({ port: 0, stateDir: join(root, "push") });
  writeFileSync(join(root, "record.js"), RECORDER);
  for (const name of ["claude", "codex", "hermes", "omp"]) {
    copyFileSync(process.execPath, join(root, name));
    chmodSync(join(root, name), 0o755);
  }
  shell = await recorder("shell", process.execPath);
  agent = await recorder("agent", join(root, "claude"));
  await reportAgent(agent.pane, "claude", "idle");
  const queue = "\n• Queued follow-up inputs\n  ? 1 question\n    alt+↑ to answer\n";
  codex = await recorder("codex", join(root, "codex"), `${queue}› Ask Codex to do anything\n`);
  await reportAgent(codex.pane, "codex", "blocked");
  codexApproval = await recorder("codex-approval", join(root, "codex"), `${queue}\nWould you like to run the following command?\n\n$ rm -rf junk\n\n› 1. Yes, proceed (y)\n  2. No, and tell Codex what to do differently (esc)\n\nPress enter to confirm or esc to cancel\n`);
  await reportAgent(codexApproval.pane, "codex", "blocked");
  claudeQueue = await recorder("claude-queue", join(root, "claude"), `${queue}› Ask Codex to do anything\n`);
  await reportAgent(claudeQueue.pane, "claude", "blocked");
  hermes = await recorder("hermes", join(root, "hermes"));
  await reportAgent(hermes.pane, "hermes", "idle");
  omp = await recorder("omp", join(root, "omp"));
  await reportAgent(omp.pane, "omp", "idle");
  await herdrRpc("pane.report_agent_session", { pane_id: omp.pane, source: "herdr:omp", agent: "omp", seq: Date.now() * 1000,
    agent_session_path: join(root, "omp-session.jsonl"), session_start_source: "startup" });
}, 30_000);

afterAll(async () => {
  server?.stop();
  for (const id of workspaces) await herdrRpc("workspace.close", { workspace_id: id }).catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
});

describe("WebSocket submit", () => {
  it("rejects a held-copy resend combined with Send anyway before reserving or replaying its id", async () => {
    await withSocket(async (socket) => {
      const from = chunks(shell).length;
      const extra = { resend_id: "combined-contract-541" };
      expect(await socket.submit(550, shell.pane, "combined-copy-541", { ...extra, send_anyway: true })).toMatchObject({ ok: false, code: "invalid_delivery" });
      expect(typed(shell, from)).toBe("");
      expect(await socket.submit(551, shell.pane, "combined-copy-541", extra)).toMatchObject({ ok: true });
      expect(await socket.submit(552, shell.pane, "combined-copy-541", { ...extra, send_anyway: true })).toMatchObject({ ok: false, code: "invalid_delivery" });
      const barrier = waitRecorderBarrier(shell, from, "combination-barrier541");
      expect(await socket.submit(553, shell.pane, "combination-barrier541")).toMatchObject({ ok: true });
      await barrier;
      expect(typed(shell, from).split("combined-copy-541").length - 1).toBe(1);
    });
  }, 30_000);

  it("regression: sends one held-copy resend across two connections", async () => {
    const [first, second] = [await Socket.connect(), await Socket.connect()];
    const from = chunks(shell).length;
    try {
      const extra = { resend_id: "held-copy-regression-541" };
      const [r1, r2] = [first.submit(541, shell.pane, "held-copy-541", extra), second.submit(542, shell.pane, "held-copy-541", extra)];
      expect(await r1).toMatchObject({ ok: true });
      expect(await r2).toMatchObject({ ok: true });
      const barrier = waitRecorderBarrier(shell, from, "barrier541");
      expect(await second.submit(543, shell.pane, "barrier541")).toMatchObject({ ok: true });
      await barrier;
      expect(typed(shell, from).split("held-copy-541").length - 1).toBe(1);
    } finally { first.close(); second.close(); }
  }, 30_000);

  it.each(["read", "menu", "clear", "keys", "send"] as const)("reports a partial outcome for a %s failure after clearing starts", async (failure) => {
    await withSocket(async (socket, spies) => {
      let mutated = false, now = 1_800_000_000_000;
      spies.add(spyOn(Date, "now").mockImplementation(() => now));
      spies.claudeInput(agent.pane, () => {
        if (!mutated) return claudeInputScreen("❯ named draft");
        if (failure === "read") throw new herdr.HerdrError("connect_failed", "read failed");
        if (failure === "clear") { now += 2_000; return claudeInputScreen("❯ named draft"); }
        return claudeInputScreen("❯\u00a0") + (failure === "menu" ? "\r\nPassword:" : "");
      });
      const keys = spies.add(spyOn(herdr, "paneSendKeys").mockImplementation(async (_pane, _keys, _socket, allowed) => {
        expect(allowed?.()).toBe(true);
        mutated = true;
        if (failure === "keys") throw new herdr.HerdrError("connect_failed", "second key failed");
      }));
      const prompt = spies.add(spyOn(herdr, "agentPrompt").mockRejectedValue(new herdr.HerdrError("agent_not_ready", "Claude left")));
      const text = spies.add(spyOn(herdr, "paneSendText").mockResolvedValue(undefined));
      await nameDraft(socket, "named draft");
      expect(await socket.submit(820, agent.pane, "keep composer text", { clear_draft: "named draft" })).toMatchObject({ ok: false, code: "submit_partial" });
      expect(keys).toHaveBeenCalledTimes(1);
      expect(text).not.toHaveBeenCalled();
      if (failure !== "send") expect(prompt).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("never falls back to a shell or another agent for a Claude clear request", async () => {
    await withSocket(async (socket, spies) => {
      const { prompt, sendText, sendKeys } = spies.noopDelivery();
      prompt.mockRejectedValue(new herdr.HerdrError("agent_not_found", "no agent"));
      expect(await socket.submit(810, shell.pane, "echo hello", { clear_draft: "named draft" })).toMatchObject({ ok: false, code: "pending_target_changed" });
      expect(sendText).not.toHaveBeenCalled();
      expect(sendKeys).not.toHaveBeenCalled();
      expect(prompt).not.toHaveBeenCalled();
    });
  }, 30_000);

  it.each(["terminal", "session", "shell", "agent"] as const)("refuses the named draft when Claude's %s identity changed", async (changed) => {
    await withSocket(async (socket, spies) => {
      spies.claudeInput(agent.pane, claudeInputScreen("❯ named draft"));
      const original = herdr.paneGet;
      let replaced = false;
      spies.add(spyOn(herdr, "paneGet").mockImplementation(async (paneId, socketPath) => {
        const pane = await original(paneId, socketPath);
        if (paneId !== agent.pane || !replaced) return pane;
        if (changed === "terminal") return { ...pane, terminal_id: "replacement-terminal" };
        if (changed === "session") return { ...pane, agent_session: { kind: "session_id", source: "cli", value: "replacement-session", agent: "claude" } };
        return { ...pane, agent: changed === "shell" ? null : "codex", agent_session: null };
      }));
      const keys = spies.add(spyOn(herdr, "paneSendKeys").mockResolvedValue(undefined));
      expect(await socket.submit(811, agent.pane, "chat")).toMatchObject({ ok: false, code: "input_draft", draft: "named draft" });
      replaced = true;
      expect(await socket.submit(812, agent.pane, "chat", { clear_draft: "named draft" })).toMatchObject({ ok: false, code: "pending_target_changed" });
      expect(keys).not.toHaveBeenCalled();
    });
  }, 30_000);

  it.each([
    ["secret prompt", "\r\nPassword:"],
    ["approval", "\r\nBash command\r\n\r\n  curl -I https://example.com\r\n  Fetch HTTP headers.\r\n\r\nThis command requires approval\r\n\r\nDo you want to proceed?\r\n❯ 1. Yes\r\n  2. Yes, and don’t ask again for: curl *\r\n  3. No\r\n\r\nEsc to cancel · Tab to amend · ctrl+e to explain"],
    ["model list", "\r\nEnter to set as default · s to use this session only · Esc to cancel"],
  ] as const)("refuses clearing when a %s owns input below the named box", async (_label, tail) => {
    await withSocket(async (socket, spies) => {
      let shown = claudeInputScreen("❯ named draft");
      spies.claudeInput(agent.pane, () => shown);
      const { prompt, sendKeys } = spies.noopDelivery();
      await nameDraft(socket, "named draft");
      shown += tail;
      expect(await socket.submit(800, agent.pane, "chat", { clear_draft: "named draft" })).toMatchObject({ ok: false, code: "agent_blocked" });
      expect(sendKeys).not.toHaveBeenCalled();
      expect(prompt).not.toHaveBeenCalled();
    });
  }, 30_000);

  {
    const plain = claudeInputScreen("\u276f do it");
    const grey = claudeInputScreen("\u276f \u001b[0m\u001b[7md\u001b[0m\u001b[2mo it\u001b[0m");
    const typedText = claudeInputScreen("\u276f do it\u001b[0m\u001b[7m \u001b[0m");
    const rewind = readFileSync(join(import.meta.dir, "fixtures", "claude-rewind-2.1.304-confirm-apple-summarize-from-120.txt"), "utf8");
    it.each([
      ["the suggestion accepted with Tab", [plain, grey, plain, typedText], "input_draft"],
      ["the suggestion dismissed, then a draft pasted", [plain, grey, claudeInputScreen("\u276f\u00a0"), claudeInputScreen("\u276f pasted words")], "input_draft"],
      ["the rewind dialog opened", [plain, grey, plain, rewind], "rewind_dialog_open"],
      ["the box gone from the screen", [plain, grey, plain, "Password:"], "input_draft"],
      ["the pane resized", [plain, grey, plain, `${claudeInputScreen("\u276f\u00a0")}\r\nPassword:`], "input_draft"],
    ] as const)("refuses a scrolled send whose box changes across its last check's reads: %s", async (_label, last, code) => {
      await withSocket(async (socket, spies) => {
        const from = chunks(agent).length;
        let reads = 0;
        const seen: string[] = [];
        const originalRead = herdr.paneRead;
        spies.add(spyOn(herdr, "paneRead").mockImplementation(async (options, socketPath) => {
          const result = await originalRead(options, socketPath);
          if (options.paneId !== agent.pane) return result;
          const index = reads++;
          const text = index < 4 ? (options.format === "ansi" ? grey : plain) : last[index - 4] ?? last.at(-1)!;
          if (index >= 4) seen.push(text);
          return { ...result, text };
        }));
        spies.add(spyOn(herdr, "paneScrollInfo").mockResolvedValue({ offset_from_bottom: 5, max_offset_from_bottom: 30, viewport_rows: 3 }));
        expect(await socket.submit(803, agent.pane, "chat over grey")).toMatchObject({ ok: false, code });
        expect(reads).toBe(8);
        expect(seen).toEqual([...last]);
        expect(typed(agent, from)).not.toContain("chat over grey");
      });
    }, 30_000);
  }

  it("refuses clearing when a prompt opens while the pane's state is read", async () => {
    await withSocket(async (socket, spies) => {
      let shown = claudeInputScreen("❯ named draft"), armed = false, reads = 0;
      spies.claudeInput(agent.pane, () => shown);
      const original = herdr.paneGet;
      spies.add(spyOn(herdr, "paneGet").mockImplementation(async (paneId, socketPath) => {
        const pane = await original(paneId, socketPath);
        if (paneId === agent.pane && armed && ++reads === 3) shown = claudeInputScreen("❯ named draft") + "\r\nPassword:";
        return pane;
      }));
      const keys = spies.add(spyOn(herdr, "paneSendKeys").mockResolvedValue(undefined));
      await nameDraft(socket, "named draft");
      armed = true;
      expect(await socket.submit(802, agent.pane, "chat", { clear_draft: "named draft" })).toMatchObject({ ok: false, code: "agent_blocked" });
      expect(keys).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("refuses clearing when Claude reports blocked despite an ordinary named box", async () => {
    await withSocket(async (socket, spies) => {
      spies.claudeInput(agent.pane, claudeInputScreen("❯ named draft"));
      const original = herdr.paneGet;
      let blocked = false;
      spies.add(spyOn(herdr, "paneGet").mockImplementation(async (paneId, socketPath) => {
        const pane = await original(paneId, socketPath);
        return paneId === agent.pane && blocked ? { ...pane, agent_status: "blocked" } : pane;
      }));
      const keys = spies.add(spyOn(herdr, "paneSendKeys").mockResolvedValue(undefined));
      await nameDraft(socket, "named draft");
      blocked = true;
      expect(await socket.submit(801, agent.pane, "chat", { clear_draft: "named draft" })).toMatchObject({ ok: false, code: "agent_blocked" });
      expect(keys).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("does not submit after clearing when no ordinary input box can be confirmed", async () => {
    await withSocket(async (socket, spies) => {
      let shown = claudeInputScreen("❯ named draft");
      spies.claudeInput(agent.pane, () => shown);
      const keys = spies.add(spyOn(herdr, "paneSendKeys").mockImplementation(async () => { shown = "redrawing"; }));
      const prompt = spies.add(spyOn(herdr, "agentPrompt").mockResolvedValue(undefined));
      await nameDraft(socket, "named draft");
      expect(await socket.submit(802, agent.pane, "chat", { clear_draft: "named draft" })).toMatchObject({ ok: false });
      expect(keys).toHaveBeenCalledTimes(1);
      expect(prompt).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("lists the submit feature in the first snapshot", async () => {
    await withSocket(async (socket) => {
      const features = socket.seen.find((message) => message.type === "snapshot")?.features;
      expect(features).toContain("submit");
      expect(features).toContain("pending-input");
    });
  });

  it("types the payload into a pane without an agent, then its own Enter SUBMIT_DELAY_MS later, and says so", async () => {
    await withSocket(async (socket) => {
      const from = chunks(shell).length;
      expect(await socket.submit(1, shell.pane, "hello", { payload: paste("hello") })).toMatchObject({ ok: true, pane_id: shell.pane });
      const read = await received(shell, from, 1);
      const enter = read.findIndex((chunk) => chunk.data.includes("\r"));
      expect(read.slice(0, enter).map((chunk) => chunk.data).join("")).toBe(paste("hello"));
      expect(read[enter]!.data).toBe("\r");
      expect(read[enter]!.at - read[enter - 1]!.at).toBeGreaterThanOrEqual(SUBMIT_DELAY_MS - 20);
    });
  }, 30_000);

  it("closes a trailing @file mention inside the paste markers of a payload typed without agent.prompt", async () => {
    await withSocket(async (socket) => {
      const from = chunks(shell).length;
      expect(await socket.submit(21, shell.pane, "look at @/tmp/shot.png", { payload: paste("look at @/tmp/shot.png") })).toMatchObject({ ok: true });
      const read = await received(shell, from, 1);
      const enter = read.findIndex((chunk) => chunk.data.includes("\r"));
      expect(read.slice(0, enter).map((chunk) => chunk.data).join("")).toBe(paste("look at @/tmp/shot.png "));
    });
  }, 30_000);

  it("hands an agent the message through herdr's agent.prompt: the paste, then Enter apart", async () => {
    await withSocket(async (socket) => {
      const from = chunks(agent).length;
      expect(await socket.submit(2, agent.pane, "line one\nline two", { payload: paste("line one\rline two") })).toMatchObject({ ok: true });
      const read = await received(agent, from, 1);
      const enter = read.findIndex((chunk) => chunk.data.includes("\r"));
      expect(read.slice(0, enter).map((chunk) => chunk.data).join("")).toBe(paste("line one\nline two"));
      expect(read[enter]!.data).toBe("\r");
      expect(read[enter]!.at - read[enter - 1]!.at).toBeGreaterThanOrEqual(SUBMIT_DELAY_MS);
    });
  }, 30_000);

  it("refuses a message only an agent may take in a pane without an agent, and types nothing of it", async () => {
    await withSocket(async (socket) => {
      const from = chunks(shell).length;
      expect(await socket.submit(1201, shell.pane, "> quote\ncomment", { payload: paste("> quote\rcomment"), agent_only: true })).toMatchObject({ ok: false, code: "agent_not_ready" });
      expect(await socket.submit(1202, shell.pane, "after", { payload: paste("after") })).toMatchObject({ ok: true });
      expect((await received(shell, from, 1)).map((chunk) => chunk.data).join("")).toBe(`${paste("after")}\r`);
    });
  }, 30_000);

  it("hands an agent a message only an agent may take, as any other", async () => {
    await withSocket(async (socket) => {
      const from = chunks(agent).length;
      expect(await socket.submit(1203, agent.pane, "> quote\ncomment", { payload: paste("> quote\rcomment"), agent_only: true })).toMatchObject({ ok: true });
      expect((await received(agent, from, 1)).map((chunk) => chunk.data).join("")).toBe(`${paste("> quote\ncomment")}\r`);
    });
  }, 30_000);

  it("types nothing of a message only an agent may take when the agent leaves as herdr is asked to prompt it", async () => {
    await withSocket(async (socket, spies) => {
      const prompt = spies.add(spyOn(herdr, "agentPrompt").mockRejectedValue(new herdr.HerdrError("agent_not_found", "the agent exited")));
      const from = chunks(agent).length;
      expect(await socket.submit(1209, agent.pane, "> quote\ncomment", { payload: paste("> quote\rcomment"), agent_only: true })).toMatchObject({ ok: false, code: "agent_not_ready" });
      expect(prompt).toHaveBeenCalled();
      prompt.mockRestore();
      expect(await socket.submit(1210, agent.pane, "after", { payload: paste("after") })).toMatchObject({ ok: true });
      expect((await received(agent, from, 1)).map((chunk) => chunk.data).join("")).toBe(`${paste("after")}\r`);
    });
  }, 30_000);

  it("refuses to queue or hold a message only an agent may take in a pane without an agent", async () => {
    await withSocket(async (socket) => {
      await socket.attach(shell.pane);
      const from = chunks(shell).length;
      for (const [id, delivery] of [[1206, "hold"], [1207, "queue"]] as const) {
        expect(await socket.submit(id, shell.pane, "> quote\ncomment", { payload: "unused", delivery, agent_only: true })).toMatchObject({ ok: false, code: "agent_not_ready" });
      }
      expect(socket.seen.filter((frame) => frame.type === "pending-messages" && frame.pane_id === shell.pane && frame.messages.length > 0)).toEqual([]);
      expect(await socket.submit(1208, shell.pane, "after", { payload: paste("after") })).toMatchObject({ ok: true });
      expect((await received(shell, from, 1)).map((chunk) => chunk.data).join("")).toBe(`${paste("after")}\r`);
    });
  }, 30_000);

  it("refuses agent_only on anything but true, and on a terminal line", async () => {
    await withSocket(async (socket) => {
      expect(await socket.submit(1204, shell.pane, "x", { payload: paste("x"), agent_only: false })).toMatchObject({ ok: false, code: "invalid_delivery" });
      expect(await socket.submit(1205, shell.pane, "x", { typed: true, agent_only: true })).toMatchObject({ ok: false, code: "invalid_delivery" });
    });
  }, 30_000);

  it("sends omp a bare /model as /switch, whose picker is the session's alone, and anything else as written", async () => {
    await withSocket(async (socket) => {
      for (const [id, target, text, expected] of [
        [3, omp, "/model", `${paste("/switch")}\r`],
        [4, omp, "/model gpt-6-sol", `${paste("/model gpt-6-sol")}\r`],
        [5, agent, "/model", `${paste("/model")}\r`],
      ] as const) {
        const from = chunks(target).length;
        expect(await socket.submit(id, target.pane, text)).toMatchObject({ ok: true });
        expect((await received(target, from, 1)).map((chunk) => chunk.data).join("")).toBe(expected);
      }
    });
  }, 30_000);

  it("sends Claude a message that ends in a backslash with a space after it, so its Enter sends (#2277)", async () => {
    await withSocket(async (socket) => {
      for (const [id, target, text, extra, expected] of [
        [33, agent, "see C:\\temp\\", {}, `${paste("see C:\\temp\\ ")}\r`],
        [34, agent, "see C:\\temp\\x", {}, `${paste("see C:\\temp\\x")}\r`],
        [35, omp, "see C:\\temp\\", {}, `${paste("see C:\\temp\\")}\r`],
        [36, agent, "see C:\\temp\\", { typed: true }, "see C:\\temp\\\r"],
      ] as const) {
        const from = chunks(target).length;
        expect(await socket.submit(id, target.pane, text, extra)).toMatchObject({ ok: true });
        await received(target, from, 1);
        expect(typed(target, from)).toBe(expected);
      }
    });
  }, 30_000);

  it.each([
    ["agent_not_ready", "\\"], ["agent_not_ready", "x"], ["agent_not_found", "\\"], ["agent_not_found", "x"],
  ] as const)("keeps attached paste framing after %s for a message ending in %j", async (code, ending) => {
    await withSocket(async (socket, spies) => {
      await socket.attach(agent.pane);
      const { prompt, sendText, sendKeys } = spies.noopDelivery();
      prompt.mockRejectedValue(new herdr.HerdrError(code, "not ready"));
      const text = `first line\nlast${ending}`;
      const suffix = ending === "\\" ? " " : "";
      expect(await socket.submit(37, agent.pane, text, { payload: paste(text.replace(/\n/g, "\r")) })).toMatchObject({ ok: true });
      expect(prompt).toHaveBeenCalledWith(agent.pane, `${text}${suffix}`, undefined, expect.any(Function));
      expect(sendText).toHaveBeenCalledWith(agent.pane, paste(`first line\rlast${ending}${suffix}`), undefined, expect.any(Function));
      expect(sendKeys).toHaveBeenCalledWith(agent.pane, ["Enter"], undefined, expect.any(Function));
    });
  });

  it("refuses an immediate Claude chat send over a live draft without calling agent.prompt or typing", async () => {
    await withSocket(async (socket, spies) => {
      spies.claudeInput(agent.pane, claudeInputScreen("❯ still typing"));
      const { prompt, sendText, sendKeys } = spies.noopDelivery();
      expect(await socket.submit(27, agent.pane, "chat message")).toMatchObject({
        ok: false, code: "input_draft",
        message: "Claude Code's input box is not empty (a draft, bash mode, or a box that could not be read); send or clear it in the terminal, then send this message",
        draft: "still typing",
      });
      expect(prompt).not.toHaveBeenCalled();
      expect(sendText).not.toHaveBeenCalled();
      expect(sendKeys).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("refuses an immediate Claude chat send in bash mode", async () => {
    await withSocket(async (socket, spies) => {
      spies.claudeInput(agent.pane, claudeInputScreen("! echo unfinished"));
      const { prompt, sendText, sendKeys } = spies.noopDelivery();
      const refused = await socket.submit(28, agent.pane, "chat message");
      expect(refused).toMatchObject({ ok: false, code: "input_draft" });
      expect(refused.draft).toBeUndefined();
      expect(prompt).not.toHaveBeenCalled();
      expect(sendText).not.toHaveBeenCalled();
      expect(sendKeys).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("allows an immediate Claude chat send when its input box is empty", async () => {
    await withSocket(async (socket, spies) => {
      spies.claudeInput(agent.pane, claudeInputScreen("❯\u00a0"));
      const { prompt, sendText, sendKeys } = spies.noopDelivery();
      expect(await socket.submit(29, agent.pane, "chat message")).toMatchObject({ ok: true, pane_id: agent.pane });
      expect(prompt).toHaveBeenCalledWith(agent.pane, "chat message", undefined, expect.any(Function));
      expect(sendText).not.toHaveBeenCalled();
      expect(sendKeys).not.toHaveBeenCalled();
    });
  }, 30_000);

  const hermesScreen = (input: string) => `● ❯ an earlier message\r\n────────\r\n${input}\r\n────────`;
  const HERMES_TYPED = "\u001b[0m\u001b[38;5;230m❯ \u001b[0mReply with only the word";
  const HERMES_HINT = "\u001b[0m\u001b[38;5;230m❯ \u001b[0m\u001b[3m\u001b[38;5;136mType / to browse commands, or Ctrl+P for the palette\u001b[0m";

  it("refuses an immediate Hermes chat send over text typed into its input, typing nothing", async () => {
    await withSocket(async (socket, spies) => {
      spies.claudeInput(hermes.pane, hermesScreen(HERMES_TYPED));
      const { prompt, sendText, sendKeys } = spies.noopDelivery();
      const refused = await socket.submit(31, hermes.pane, "PINEAPPLE");
      expect(refused).toMatchObject({ ok: false, code: "input_draft", message: "Hermes' input in the terminal is not empty (a draft, or an input that could not be read); send or clear it there, then send this message" });
      expect(refused.draft).toBeUndefined();
      expect(refused.box).toBeUndefined();
      expect(prompt).not.toHaveBeenCalled();
      expect(sendText).not.toHaveBeenCalled();
      expect(sendKeys).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("sends an immediate Hermes chat message when its input shows only Hermes' own hint", async () => {
    await withSocket(async (socket, spies) => {
      spies.claudeInput(hermes.pane, hermesScreen(HERMES_HINT));
      const { prompt, sendText } = spies.noopDelivery();
      expect(await socket.submit(32, hermes.pane, "PINEAPPLE")).toMatchObject({ ok: true, pane_id: hermes.pane });
      expect(prompt).toHaveBeenCalledWith(hermes.pane, "PINEAPPLE", undefined, expect.any(Function));
      expect(sendText).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("shows the box of a refusal that names no draft, then sends anyway once asked, through agent.prompt", async () => {
    await withSocket(async (socket, spies) => {
      spies.claudeInput(agent.pane, claudeInputScreen("! ls"));
      const { prompt, sendText, sendKeys } = spies.noopDelivery();
      const refused = await socket.submit(90, agent.pane, "chat message");
      expect(refused).toMatchObject({ ok: false, code: "input_draft", box: "! ls" });
      expect(refused.draft).toBeUndefined();
      expect(prompt).not.toHaveBeenCalled();
      expect(await socket.submit(91, agent.pane, "chat message", { send_anyway: true })).toMatchObject({ ok: true, pane_id: agent.pane });
      expect(prompt).toHaveBeenCalledWith(agent.pane, "chat message", undefined, expect.any(Function));
      expect(sendText).not.toHaveBeenCalled();
      expect(sendKeys).not.toHaveBeenCalled();
      expect(await socket.submit(92, agent.pane, "chat message", { send_anyway: true })).toMatchObject({ ok: false, code: "pending_target_changed" });
      expect(prompt).toHaveBeenCalledTimes(1);
    });
  }, 30_000);

  it("refuses send anyway without a refusal that showed the box, or after one that named a draft", async () => {
    await withSocket(async (socket, spies) => {
      spies.claudeInput(agent.pane, claudeInputScreen("❯ named draft"));
      const { prompt, sendText } = spies.noopDelivery();
      expect(await socket.submit(93, agent.pane, "chat", { send_anyway: true })).toMatchObject({ ok: false, code: "pending_target_changed" });
      const named = await socket.submit(94, agent.pane, "chat");
      expect(named).toMatchObject({ ok: false, code: "input_draft", draft: "named draft" });
      expect(named.box).toBeUndefined();
      expect(await socket.submit(95, agent.pane, "chat", { send_anyway: true })).toMatchObject({ ok: false, code: "pending_target_changed" });
      expect(prompt).not.toHaveBeenCalled();
      expect(sendText).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("refuses send anyway once Claude's session changed after the refusal", async () => {
    await withSocket(async (socket, spies) => {
      spies.claudeInput(agent.pane, claudeInputScreen("! ls"));
      const original = herdr.paneGet;
      let replaced = false;
      spies.add(spyOn(herdr, "paneGet").mockImplementation(async (paneId, socketPath) => {
        const pane = await original(paneId, socketPath);
        return paneId === agent.pane && replaced ? { ...pane, agent_session: { kind: "session_id", source: "cli", value: "replacement-session", agent: "claude" } } : pane;
      }));
      const prompt = spies.add(spyOn(herdr, "agentPrompt").mockResolvedValue(undefined));
      expect(await socket.submit(96, agent.pane, "chat")).toMatchObject({ ok: false, code: "input_draft", box: "! ls" });
      replaced = true;
      expect(await socket.submit(97, agent.pane, "chat", { send_anyway: true })).toMatchObject({ ok: false, code: "pending_target_changed" });
      expect(prompt).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("refuses send anyway over a box that changed since the refusal, and shows the new one", async () => {
    await withSocket(async (socket, spies) => {
      let shown = claudeInputScreen("! ls");
      spies.claudeInput(agent.pane, () => shown);
      const prompt = spies.add(spyOn(herdr, "agentPrompt").mockResolvedValue(undefined));
      expect(await socket.submit(102, agent.pane, "chat")).toMatchObject({ ok: false, code: "input_draft", box: "! ls" });
      shown = claudeInputScreen("! rm -rf build");
      expect(await socket.submit(103, agent.pane, "chat", { send_anyway: true })).toMatchObject({ ok: false, code: "input_draft", box: "! rm -rf build" });
      expect(prompt).not.toHaveBeenCalled();
      expect(await socket.submit(104, agent.pane, "chat", { send_anyway: true })).toMatchObject({ ok: true });
      expect(prompt).toHaveBeenCalledTimes(1);
    });
  }, 30_000);

  it("offers no send anyway over a box it cannot read whole, and refuses one", async () => {
    await withSocket(async (socket, spies) => {
      spies.claudeInput(agent.pane, ["  more of a tall draft", "  its last line", claudeRule, "  footer"].join("\r\n"));
      const prompt = spies.add(spyOn(herdr, "agentPrompt").mockResolvedValue(undefined));
      const refused = await socket.submit(109, agent.pane, "chat");
      expect(refused).toMatchObject({ ok: false, code: "input_draft" });
      expect(refused.box).toBeUndefined();
      expect(await socket.submit(110, agent.pane, "chat", { send_anyway: true })).toMatchObject({ ok: false, code: "pending_target_changed" });
      expect(prompt).not.toHaveBeenCalled();
    });
  }, 30_000);

  it.each([
    ["a folded paste", "\u276f [Pasted text #1 +12 lines]", 120],
    ["a folded paste after typed words", "\u276f look at this [Pasted text #2 +40 lines] and fix it", 122],
    ["an image", "\u276f [Image #1]", 124],
    ["a folded paste wrapped over two rows", "\u276f look at this [Pasted text\r\n  #2 +40 lines] and fix it", 126],
    ["a folded paste wrapped inside a word", "\u276f [Pasted te\r\n  xt #1 +12 lines]", 128],
    ["a folded paste wrapped over three rows", "\u276f [Pasted te\r\n  xt #1 +12\r\n  lines]", 134],
    ["a truncated paste", "\u276f [...Truncated text #1 +40 lines...]", 136],
  ] as const)("offers no send anyway over a box holding %s, whose lines the user cannot see, and refuses one (#3563)", async (_name, box, id) => {
    await withSocket(async (socket, spies) => {
      spies.claudeInput(agent.pane, claudeInputScreen(box));
      const { prompt, sendText, sendKeys } = spies.noopDelivery();
      const refused = await socket.submit(id, agent.pane, "chat");
      expect(refused).toMatchObject({ ok: false, code: "input_draft", message: CLAUDE_FOLDED_DRAFT_MESSAGE });
      expect(refused.box).toBeUndefined();
      expect(refused.draft).toBeUndefined();
      expect(await socket.submit(id + 1, agent.pane, "chat", { send_anyway: true })).toMatchObject({ ok: false, code: "pending_target_changed" });
      expect(prompt).not.toHaveBeenCalled();
      expect(sendText).not.toHaveBeenCalled();
      expect(sendKeys).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("offers send anyway over typed words that only look like the start of a placeholder", async () => {
    await withSocket(async (socket, spies) => {
      spies.claudeInput(agent.pane, claudeInputScreen("! echo [Image #1"));
      const prompt = spies.add(spyOn(herdr, "agentPrompt").mockResolvedValue(undefined));
      expect(await socket.submit(130, agent.pane, "chat")).toMatchObject({ ok: false, code: "input_draft", box: "! echo [Image #1" });
      expect(await socket.submit(131, agent.pane, "chat", { send_anyway: true })).toMatchObject({ ok: true });
      expect(prompt).toHaveBeenCalledTimes(1);
    });
  }, 30_000);

  it("offers no send anyway over a folded paste read while the terminal is scrolled and the screen moves (#3563)", async () => {
    await withSocket(async (socket, spies) => {
      const folded = claudeInputScreen("\u276f [Pasted text #1 +12 lines]");
      let colored = 0;
      const originalRead = herdr.paneRead;
      spies.add(spyOn(herdr, "paneRead").mockImplementation(async (options, socketPath) => {
        const result = await originalRead(options, socketPath);
        if (options.paneId !== agent.pane) return result;
        return { ...result, text: options.format === "ansi" ? `${folded}\u001b[2m${colored++}\u001b[0m` : folded };
      }));
      spies.add(spyOn(herdr, "paneScrollInfo").mockResolvedValue({ offset_from_bottom: 5, max_offset_from_bottom: 30, viewport_rows: 3 }));
      const prompt = spies.add(spyOn(herdr, "agentPrompt").mockResolvedValue(undefined));
      const refused = await socket.submit(132, agent.pane, "chat");
      expect(refused).toMatchObject({ ok: false, code: "input_draft", message: CLAUDE_FOLDED_DRAFT_MESSAGE });
      expect(refused.box).toBeUndefined();
      expect(await socket.submit(133, agent.pane, "chat", { send_anyway: true })).toMatchObject({ ok: false, code: "pending_target_changed" });
      expect(prompt).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("refuses send anyway when a folded paste is in the box by the time it is confirmed, and offers none again", async () => {
    await withSocket(async (socket, spies) => {
      let shown = claudeInputScreen("! ls");
      spies.claudeInput(agent.pane, () => shown);
      const prompt = spies.add(spyOn(herdr, "agentPrompt").mockResolvedValue(undefined));
      expect(await socket.submit(113, agent.pane, "chat")).toMatchObject({ ok: false, code: "input_draft", box: "! ls" });
      shown = claudeInputScreen("\u276f [Pasted text #1 +12 lines]");
      const refused = await socket.submit(114, agent.pane, "chat", { send_anyway: true });
      expect(refused).toMatchObject({ ok: false, code: "input_draft" });
      expect(refused.box).toBeUndefined();
      expect(await socket.submit(115, agent.pane, "chat", { send_anyway: true })).toMatchObject({ ok: false, code: "pending_target_changed" });
      expect(prompt).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("refuses send anyway when the box changed past what the note shows", async () => {
    await withSocket(async (socket, spies) => {
      let shown = claudeInputScreen("! " + "x".repeat(220) + " OLD");
      spies.claudeInput(agent.pane, () => shown);
      const prompt = spies.add(spyOn(herdr, "agentPrompt").mockResolvedValue(undefined));
      const refused = await socket.submit(105, agent.pane, "chat");
      expect(refused).toMatchObject({ ok: false, code: "input_draft", box: `! ${"x".repeat(198)}…` });
      shown = claudeInputScreen("! " + "x".repeat(220) + " NEW");
      expect(await socket.submit(106, agent.pane, "chat", { send_anyway: true })).toMatchObject({ ok: false, code: "input_draft" });
      expect(prompt).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("refuses send anyway when Claude's session is replaced while the box is read", async () => {
    await withSocket(async (socket, spies) => {
      let replaceOnRead = false, replaced = false;
      const original = herdr.paneGet;
      spies.add(spyOn(herdr, "paneGet").mockImplementation(async (paneId, socketPath) => {
        const pane = await original(paneId, socketPath);
        return paneId === agent.pane && replaced ? { ...pane, agent_session: { kind: "session_id", source: "cli", value: "replacement-after-check", agent: "claude" } } : pane;
      }));
      spies.claudeInput(agent.pane, () => { if (replaceOnRead) replaced = true; return claudeInputScreen("! ls"); });
      const prompt = spies.add(spyOn(herdr, "agentPrompt").mockResolvedValue(undefined));
      expect(await socket.submit(107, agent.pane, "chat")).toMatchObject({ ok: false, code: "input_draft", box: "! ls" });
      replaceOnRead = true;
      expect(await socket.submit(108, agent.pane, "chat", { send_anyway: true })).toMatchObject({ ok: false, code: "pending_target_changed" });
      expect(replaced).toBe(true);
      expect(prompt).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("sends anyway only a chat message sent at once, without clearing a draft", async () => {
    await withSocket(async (socket) => {
      for (const [id, extra] of [[98, { delivery: "queue" }], [99, { typed: true }], [100, { clear_draft: "x" }], [101, { send_anyway: false }]] as const) {
        expect(await socket.submit(id, agent.pane, "chat", { send_anyway: true, ...extra })).toMatchObject({ ok: false, code: "invalid_delivery" });
      }
    });
  }, 30_000);

  it("clears the draft a refusal named, once asked to, and sends when the box reads empty", async () => {
    await withSocket(async (socket, spies) => {
      let shown = claudeInputScreen("❯ ㅔ");
      spies.claudeInput(agent.pane, () => shown);
      const order: string[] = [];
      const prompt = spies.add(spyOn(herdr, "agentPrompt").mockImplementation(async () => { order.push("prompt"); }));
      const sendText = spies.add(spyOn(herdr, "paneSendText").mockResolvedValue(undefined));
      const sendKeys = spies.add(spyOn(herdr, "paneSendKeys").mockImplementation(async (_pane, keys) => { order.push(keys.join(" ")); shown = claudeInputScreen("❯\u00a0"); }));
      expect(await socket.submit(66, agent.pane, "이 스킬 pr 올려줘")).toMatchObject({ ok: false, code: "input_draft", draft: "ㅔ" });
      expect(sendKeys).not.toHaveBeenCalled();
      expect(await socket.submit(67, agent.pane, "이 스킬 pr 올려줘", { clear_draft: "ㅔ" })).toMatchObject({ ok: true, pane_id: agent.pane });
      expect(sendKeys).toHaveBeenCalledWith(agent.pane, ["ctrl+k", "ctrl+u"], undefined, expect.any(Function));
      expect(prompt).toHaveBeenCalledWith(agent.pane, "이 스킬 pr 올려줘", undefined, expect.any(Function));
      expect(order).toEqual(["ctrl+k ctrl+u", "prompt"]);
      expect(sendText).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("clears the named draft and sends while the terminal is scrolled, through the box's redraw", async () => {
    await withSocket(async (socket, spies) => {
      const draft = claudeInputScreen("\u001b[38;2;153;153;153m\u276f\u001b[0m named draft");
      let shown = draft, lagging = 0;
      const screen = spies.claudeInput(agent.pane, () => (lagging > 0 && lagging-- > 0 ? draft : shown));
      screen.scroll.mockResolvedValue({ offset_from_bottom: 5, max_offset_from_bottom: 30, viewport_rows: 3 });
      const prompt = spies.add(spyOn(herdr, "agentPrompt").mockResolvedValue(undefined));
      const sendKeys = spies.add(spyOn(herdr, "paneSendKeys").mockImplementation(async () => { shown = claudeInputScreen("\u001b[38;2;153;153;153m\u276f\u001b[0m\u00a0"); lagging = 2; }));
      await nameDraft(socket, "named draft");
      expect(await socket.submit(76, agent.pane, "chat message", { clear_draft: "named draft" })).toMatchObject({ ok: true });
      expect(sendKeys).toHaveBeenCalledTimes(1);
      expect(prompt).toHaveBeenCalledTimes(1);
      expect(prompt).toHaveBeenCalledWith(agent.pane, "chat message", undefined, expect.any(Function));
    });
  }, 30_000);

  it("refuses a scrolled send over a colorless box, as under NO_COLOR, even when it reads like Claude's tip", async () => {
    await withSocket(async (socket, spies) => {
      const from = chunks(agent).length;
      const screen = spies.claudeInput(agent.pane, claudeInputScreen("\u276f Try \"x\""));
      screen.scroll.mockResolvedValue({ offset_from_bottom: 5, max_offset_from_bottom: 30, viewport_rows: 3 });
      expect(await socket.submit(77, agent.pane, "chat over a typed tip")).toMatchObject({ ok: false, code: "input_draft", box: "\u276f Try \"x\"" });
      expect(typed(agent, from)).not.toContain("chat over a typed tip");
    });
  }, 30_000);

  it("leaves the named draft untouched when too little submit budget remains", async () => {
    await withServerSocket({ submitDeadlineMs: 1_000 }, async (socket, spies) => {
      spies.add(spyOn(Date, "now").mockReturnValue(1_800_000_000_000));
      let shown = claudeInputScreen("❯ named draft");
      spies.claudeInput(agent.pane, () => shown);
      const prompt = spies.add(spyOn(herdr, "agentPrompt").mockResolvedValue(undefined));
      const sendKeys = spies.add(spyOn(herdr, "paneSendKeys").mockImplementation(async () => { shown = claudeInputScreen("❯\u00a0"); }));
      await nameDraft(socket, "named draft");
      expect(await socket.submit(73, agent.pane, "chat message", { clear_draft: "named draft" })).toMatchObject({ ok: false, code: "submit_timeout" });
      expect(sendKeys).not.toHaveBeenCalled();
      expect(prompt).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("reports a partial outcome rather than nothing typed when the deadline expires after clearing", async () => {
    await withSocket(async (socket, spies) => {
      let shown = claudeInputScreen("❯ named draft"), now = 1_800_000_000_000;
      spies.add(spyOn(Date, "now").mockImplementation(() => now));
      spies.claudeInput(agent.pane, () => shown);
      const prompt = spies.add(spyOn(herdr, "agentPrompt").mockResolvedValue(undefined));
      const sendKeys = spies.add(spyOn(herdr, "paneSendKeys").mockImplementation(async () => { shown = claudeInputScreen("❯\u00a0"); now += SUBMIT_DEADLINE_MS + 1; }));
      await nameDraft(socket, "named draft");
      expect(await socket.submit(74, agent.pane, "chat message", { clear_draft: "named draft" })).toMatchObject({ ok: false, code: "submit_partial" });
      expect(sendKeys).toHaveBeenCalledTimes(1);
      expect(prompt).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("clears nothing when the named draft gained trailing whitespace", async () => {
    await withSocket(async (socket, spies) => {
      let shown = claudeInputScreen("❯ named draft");
      spies.claudeInput(agent.pane, () => shown);
      const { prompt, sendKeys } = spies.noopDelivery();
      await nameDraft(socket, "named draft");
      shown = claudeInputScreen("❯ named draft ");
      expect(await socket.submit(75, agent.pane, "chat message", { clear_draft: "named draft" })).toMatchObject({ ok: false, code: "input_draft", draft: "named draft " });
      expect(sendKeys).not.toHaveBeenCalled();
      expect(prompt).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("rechecks the named draft immediately before clearing when text changes after the first observation", async () => {
    await withSocket(async (socket, spies) => {
      let reads = 0, cleared = false;
      spies.claudeInput(agent.pane, () => cleared ? claudeInputScreen("❯\u00a0") : claudeInputScreen(++reads <= 3 ? "❯ named draft" : "❯ typed since"));
      const prompt = spies.add(spyOn(herdr, "agentPrompt").mockResolvedValue(undefined));
      const sendKeys = spies.add(spyOn(herdr, "paneSendKeys").mockImplementation(async () => { cleared = true; }));
      await nameDraft(socket, "named draft");
      reads = 0;
      expect(await socket.submit(76, agent.pane, "chat message", { clear_draft: "named draft" })).toMatchObject({ ok: false, code: "input_draft", draft: "typed since" });
      expect(sendKeys).not.toHaveBeenCalled();
      expect(prompt).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("clears nothing when the box holds another draft than the one named, and names the new one", async () => {
    await withSocket(async (socket, spies) => {
      let shown = claudeInputScreen("❯ ㅔ");
      spies.claudeInput(agent.pane, () => shown);
      const { prompt, sendText, sendKeys } = spies.noopDelivery();
      await nameDraft(socket, "ㅔ");
      shown = claudeInputScreen("❯ typed since");
      expect(await socket.submit(68, agent.pane, "chat message", { clear_draft: "ㅔ" })).toMatchObject({ ok: false, code: "input_draft", draft: "typed since" });
      expect(sendKeys).not.toHaveBeenCalled();
      expect(prompt).not.toHaveBeenCalled();
      expect(sendText).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("types nothing when the cleared box does not read empty", async () => {
    await withSocket(async (socket, spies) => {
      spies.claudeInput(agent.pane, claudeInputScreen("❯ ㅔ"));
      const { prompt, sendText, sendKeys } = spies.noopDelivery();
      await nameDraft(socket, "ㅔ");
      expect(await socket.submit(69, agent.pane, "chat message", { clear_draft: "ㅔ" })).toMatchObject({ ok: false, code: "submit_partial" });
      expect(sendKeys).toHaveBeenCalledTimes(1);
      expect(prompt).not.toHaveBeenCalled();
      expect(sendText).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("clears a terminal draft only for a chat message sent at once", async () => {
    await withSocket(async (socket, spies) => {
      const sendKeys = spies.add(spyOn(herdr, "paneSendKeys").mockResolvedValue(undefined));
      for (const [id, extra] of [[70, { delivery: "queue", clear_draft: "ㅔ" }], [71, { typed: true, clear_draft: "ㅔ" }], [72, { clear_draft: "" }]] as const) {
        expect(await socket.submit(id, agent.pane, "chat message", extra)).toMatchObject({ ok: false, code: "invalid_delivery" });
      }
      expect(sendKeys).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("clears the chat's own last message Claude put back in its box after a cancel, then sends", async () => {
    await withSocket(async (socket, spies) => {
      let shown = claudeInputScreen("❯\u00a0");
      spies.claudeInput(agent.pane, () => shown);
      const { prompt, sendText, sendKeys } = spies.noopDelivery();
      sendKeys.mockImplementation(async (paneId, keys) => { if (paneId === agent.pane && keys?.[0] === "esc") shown = claudeInputScreen("❯\u00a0"); });
      expect(await socket.submit(40, agent.pane, "chat message")).toMatchObject({ ok: true });
      shown = claudeInputScreen("❯ chat message");
      expect(await socket.submit(41, agent.pane, "second message")).toMatchObject({ ok: true });
      expect(sendKeys.mock.calls).toEqual([[agent.pane, ["esc"], undefined, expect.any(Function)], [agent.pane, ["esc"], undefined, expect.any(Function)]]);
      expect(prompt).toHaveBeenLastCalledWith(agent.pane, "second message", undefined, expect.any(Function));
      expect(sendText).not.toHaveBeenCalled();
    });
  }, 30_000);

  it.skipIf(process.platform !== "linux")("clears the chat's own long message Claude put back folded after a stop, by Claude's own records, then sends (#3563)", async () => {
    await withSocket(async (socket, spies) => {
      const message = "long chat message\nits second line\nits third line";
      const home = mkdtempSync(join(root, "claude-home-"));
      const claude = await recorder("claude-store", join(root, "claude"), "", `CLAUDE_CONFIG_DIR='${join(home, ".claude")}'`);
      await reportAgent(claude.pane, "claude", "idle");
      const pid = (await herdr.paneProcessInfo(claude.pane))!.foreground_processes!.find((entry) => entry.name === "claude")!.pid;
      const session = "0b8e6f0e-8d3f-4c1a-9a53-6c2b7a1d9e42";
      const procStart = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").pop()!.split(" ")[19];
      writeFiles(home, { [`.claude/sessions/${pid}.json`]: JSON.stringify({ pid, sessionId: session, procStart, kind: "interactive" }) });
      const prompted = (content: string) => `${JSON.stringify({ display: "[Pasted text #1 +2 lines]", pastedContents: { 1: { id: 1, type: "text", content } }, timestamp: Date.now(), project: root, sessionId: session })}\n`;
      const turn = (...entries: Record<string, unknown>[]) =>
        writeFiles(home, { [`.claude/projects/-p/${session}.jsonl`]: entries.map((entry) => `${JSON.stringify(entry)}\n`).join("") });
      const human = { type: "user", origin: { kind: "human" }, message: { role: "user", content: message }, sessionId: session };
      let shown = claudeInputScreen("❯\u00a0");
      spies.claudeInput(claude.pane, () => shown);
      const prompt = spies.add(spyOn(herdr, "agentPrompt").mockResolvedValue(undefined));
      const sendKeys = spies.add(spyOn(herdr, "paneSendKeys").mockImplementation(async (paneId, keys) => {
        if (paneId === claude.pane && keys?.[0] === "esc") shown = claudeInputScreen("❯\u00a0");
      }));
      expect(await socket.submit(46, claude.pane, message, { payload: paste(message.replace(/\n/g, "\r")) })).toMatchObject({ ok: true });
      shown = claudeInputScreen("❯ [Pasted text #2 +2 lines]");
      writeFileSync(join(home, ".claude", "history.jsonl"), prompted("someone else's\nthree\nlines"));
      expect(await socket.submit(47, claude.pane, "second message")).toMatchObject({ ok: false, code: "input_draft", message: CLAUDE_FOLDED_DRAFT_MESSAGE });
      expect(sendKeys).not.toHaveBeenCalled();
      writeFileSync(join(home, ".claude", "history.jsonl"), prompted(message));
      turn(human, { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "done" }] } });
      expect(await socket.submit(49, claude.pane, "second message")).toMatchObject({ ok: false, code: "input_draft", message: CLAUDE_FOLDED_DRAFT_MESSAGE });
      expect(sendKeys).not.toHaveBeenCalled();
      turn(human, { type: "attachment" });
      const original = claudeStore.claudeRestoredPaste;
      const swapped = spyOn(claudeStore, "claudeRestoredPaste").mockImplementation(async (...args) => {
        const answer = await original(...args);
        shown = claudeInputScreen("\u276f [Pasted text #3 +2 lines]");
        return answer;
      });
      try {
        expect(await socket.submit(50, claude.pane, "second message")).toMatchObject({ ok: false, code: "input_draft", message: CLAUDE_FOLDED_DRAFT_MESSAGE });
        expect(sendKeys).not.toHaveBeenCalled();
      } finally { swapped.mockRestore(); }
      shown = claudeInputScreen("\u276f [Pasted text #2 +2 lines]");
      expect(await socket.submit(48, claude.pane, "second message")).toMatchObject({ ok: true });
      expect(sendKeys.mock.calls).toEqual([[claude.pane, ["esc"], undefined, expect.any(Function)], [claude.pane, ["esc"], undefined, expect.any(Function)]]);
      expect(prompt).toHaveBeenLastCalledWith(claude.pane, "second message", undefined, expect.any(Function));
    });
  }, 30_000);

  it("answers a sender that switched to observe while an Esc for Claude's restored copy was on its way with its own refusal", async () => {
    await withSocket(async (socket, spies) => {
      let shown = claudeInputScreen("\u276f\u00a0");
      spies.claudeInput(agent.pane, () => shown);
      const prompt = spies.add(spyOn(herdr, "agentPrompt").mockResolvedValue(undefined));
      const written: string[][] = [];
      spies.add(spyOn(herdr, "paneSendKeys").mockImplementation(async (paneId, keys, _socketPath, guard) => {
        if (paneId !== agent.pane || keys?.[0] !== "esc") return;
        await socket.setRole("observe");
        if (guard && !guard()) throw new herdr.HerdrError("cancelled", "herdr pane.send_keys was not sent");
        written.push(keys);
      }));
      expect(await socket.submit(42, agent.pane, "chat message")).toMatchObject({ ok: true });
      shown = claudeInputScreen("\u276f chat message");
      expect(await socket.submit(43, agent.pane, "second message")).toMatchObject({ ok: false, code: "read_only" });
      expect(written).toEqual([]);
      expect(prompt).not.toHaveBeenCalledWith(agent.pane, "second message", undefined, expect.any(Function));
    });
  }, 30_000);

  it("leaves Claude's restored copy alone when too little of the send's deadline is left to clear it and send", async () => {
    await withServerSocket({ submitDeadlineMs: 1_000 }, async (socket, spies) => {
      let shown = claudeInputScreen("\u276f\u00a0");
      spies.claudeInput(agent.pane, () => shown);
      const { prompt, sendText, sendKeys } = spies.noopDelivery();
      expect(await socket.submit(44, agent.pane, "chat message")).toMatchObject({ ok: true });
      shown = claudeInputScreen("\u276f chat message");
      expect(await socket.submit(45, agent.pane, "second message")).toMatchObject({ ok: false, code: "submit_timeout" });
      expect(sendKeys).not.toHaveBeenCalled();
      expect(prompt).toHaveBeenCalledTimes(1);
      expect(sendText).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("still refuses an immediate Claude chat send over a draft that is not the chat's own message", async () => {
    await withSocket(async (socket, spies) => {
      let shown = claudeInputScreen("❯\u00a0");
      spies.claudeInput(agent.pane, () => shown);
      const { prompt, sendText, sendKeys } = spies.noopDelivery();
      expect(await socket.submit(42, agent.pane, "chat message")).toMatchObject({ ok: true });
      shown = claudeInputScreen("❯ chat message, edited");
      expect(await socket.submit(43, agent.pane, "second message")).toMatchObject({ ok: false, code: "input_draft" });
      expect(sendKeys).not.toHaveBeenCalled();
      expect(prompt).toHaveBeenCalledTimes(1);
      expect(sendText).not.toHaveBeenCalled();
    });
  }, 30_000);

  it("rechecks authorization after reading Claude's input box", async () => {
    await withSocket(async (socket, spies) => {
      const [entered, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const originalRead = herdr.paneRead;
      spies.add(spyOn(herdr, "paneRead").mockImplementation(async (options, socketPath) => {
        const result = await originalRead(options, socketPath);
        if (options.paneId !== agent.pane) return result;
        if (options.source === "detection") { entered.resolve(); await gate.promise; }
        return { ...result, text: claudeInputScreen("❯\u00a0") };
      }));
      const { prompt, sendText, sendKeys } = spies.noopDelivery();
      try {
        const res = socket.submit(31, agent.pane, "chat message");
        await entered.promise;
        await socket.setRole("observe");
        gate.resolve();
        expect(await res).toMatchObject({ ok: false, code: "read_only" });
        expect(prompt).not.toHaveBeenCalled();
        expect(sendText).not.toHaveBeenCalled();
        expect(sendKeys).not.toHaveBeenCalled();
      } finally { gate.resolve(); }
    });
  }, 30_000);

  it("rechecks the submit deadline after reading Claude's input box", async () => {
    await withSocket(async (socket, spies) => {
      const [entered, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const realNow = Date.now.bind(Date);
      let offset = 0;
      spies.add(spyOn(Date, "now").mockImplementation(() => realNow() + offset));
      const originalRead = herdr.paneRead;
      spies.add(spyOn(herdr, "paneRead").mockImplementation(async (options, socketPath) => {
        const result = await originalRead(options, socketPath);
        if (options.paneId === agent.pane && options.source === "detection") { entered.resolve(); await gate.promise; }
        return options.paneId === agent.pane ? { ...result, text: claudeInputScreen("❯\u00a0") } : result;
      }));
      const prompt = spies.add(spyOn(herdr, "agentPrompt").mockResolvedValue(undefined));
      try {
        const res = socket.submit(32, agent.pane, "chat message");
        await entered.promise;
        offset = SUBMIT_DEADLINE_MS + 1;
        gate.resolve();
        expect(await res).toMatchObject({ ok: false, code: "submit_timeout" });
        expect(prompt).not.toHaveBeenCalled();
      } finally { gate.resolve(); }
    });
  }, 30_000);

  it("preserves immediate non-Claude chat sends without reading Claude's input box: Codex's own screens and composer only", async () => {
    await withSocket(async (socket, spies) => {
      const originalRead = herdr.paneRead;
      const read = spies.add(spyOn(herdr, "paneRead").mockImplementation((options, socketPath) => originalRead(options, socketPath)));
      const prompt = spies.add(spyOn(herdr, "agentPrompt").mockResolvedValue(undefined));
      expect(await socket.submit(30, codex.pane, "follow up", { payload: paste("follow up") })).toMatchObject({ ok: true, pane_id: codex.pane });
      expect(prompt).toHaveBeenCalledWith(codex.pane, "follow up", undefined, expect.any(Function));
      expect(read.mock.calls.map(([options]) => [options.paneId, options.source])).toEqual([[codex.pane, "visible"], [codex.pane, "detection"]]);
    });
  }, 30_000);

  it("closes a trailing @file mention with a space, so the Enter sends rather than takes a file suggestion", async () => {
    await withSocket(async (socket) => {
      const from = chunks(agent).length;
      expect(await socket.submit(20, agent.pane, "what is in @/tmp/shot.png", { payload: paste("what is in @/tmp/shot.png") })).toMatchObject({ ok: true });
      const read = await received(agent, from, 1);
      const enter = read.findIndex((chunk) => chunk.data.includes("\r"));
      expect(read.slice(0, enter).map((chunk) => chunk.data).join("")).toBe(paste("what is in @/tmp/shot.png "));
    });
  }, 30_000);

  it("refuses a message while the agent waits for an answer, typing nothing", async () => {
    await withSocket(async (socket) => {
      await reportAgent(agent.pane, "claude", "blocked");
      try {
        const from = chunks(agent).length;
        expect(await socket.submit(3, agent.pane, "yes")).toMatchObject({ ok: false, code: "agent_blocked" });
        await Bun.sleep(SUBMIT_DELAY_MS * 3);
        expect(chunks(agent).slice(from)).toEqual([]);
      } finally { await reportAgent(agent.pane, "claude", "idle"); }
    });
  }, 30_000);

  it("types the terminal's input line into a waiting agent like the keyboard, then its Enter", async () => {
    await withSocket(async (socket) => {
      await reportAgent(agent.pane, "claude", "blocked");
      try {
        const from = chunks(agent).length;
        expect(await socket.submit(12, agent.pane, "2", { typed: true })).toMatchObject({ ok: true });
        const read = await received(agent, from, 1);
        expect(typed(agent, from)).toBe("2\r");
        const enter = read.findIndex((chunk) => chunk.data.includes("\r"));
        if (enter > 0) expect(read[enter]!.at - read[enter - 1]!.at).toBeGreaterThanOrEqual(SUBMIT_DELAY_MS - 20);
      } finally { await reportAgent(agent.pane, "claude", "idle"); }
    });
  }, 30_000);

  it("hands an agent one long line from the terminal's input line through agent.prompt, pasted whole", async () => {
    await withSocket(async (socket) => {
      const from = chunks(agent).length;
      expect(await socket.submit(1174, agent.pane, longLine, { typed: true })).toMatchObject({ ok: true });
      await received(agent, from, 1);
      expect(typed(agent, from)).toBe(`${paste(longLine)}\r`);
    });
  }, 30_000);

  it("types one long line from the terminal's input line into an agent waiting for an answer, as the keyboard would", async () => {
    await withSocket(async (socket) => {
      await reportAgent(agent.pane, "claude", "blocked");
      try {
        const from = chunks(agent).length;
        expect(await socket.submit(1175, agent.pane, longLine, { typed: true })).toMatchObject({ ok: true });
        await received(agent, from, 1);
        expect(typed(agent, from)).toBe(`${longLine}\r`);
      } finally { await reportAgent(agent.pane, "claude", "idle"); }
    });
  }, 30_000);

  it("still hands a message to a Codex blocked only by questions waiting collapsed in its queue", async () => {
    await withSocket(async (socket) => {
      const from = chunks(codex).length;
      expect(await socket.submit(9, codex.pane, "stop, do not touch prod", { payload: paste("stop, do not touch prod") })).toMatchObject({ ok: true });
      await received(codex, from, 1);
      expect(typed(codex, from)).toBe(`${paste("stop, do not touch prod")}\r`);
    });
  }, 30_000);

  it("never types a message into an approval under the queue, nor for an agent other than Codex", async () => {
    await withSocket(async (socket) => {
      for (const [id, target] of [[10, codexApproval], [11, claudeQueue]] as const) {
        const from = chunks(target).length;
        expect(await socket.submit(id, target.pane, "y")).toMatchObject({ ok: false, code: "agent_blocked" });
        await Bun.sleep(SUBMIT_DELAY_MS * 3);
        expect(chunks(target).slice(from)).toEqual([]);
      }
    });
  }, 30_000);

  it("ignores a collapsed Codex queue in scrollback while a live approval waits", async () => {
    await withSocket(async (socket, spies) => {
      const originalRead = herdr.paneRead;
      const read = spies.add(spyOn(herdr, "paneRead").mockImplementation(async (options, socketPath) => {
        const result = await originalRead(options, socketPath);
        return options.paneId === codexApproval.pane && options.source === "visible" ? { ...result, text: collapsedCodexScreen } : result;
      }));
      const from = chunks(codexApproval).length;
      expect(await socket.submit(20, codexApproval.pane, "y")).toMatchObject({ ok: false, code: "agent_blocked" });
      expect(chunks(codexApproval).slice(from)).toEqual([]);
      expect(read.mock.calls.filter(([options]) => options.paneId === codexApproval.pane).map(([options]) => options.source)).toEqual(["visible", "detection"]);
    });
  }, 30_000);

  it("allows a live collapsed Codex queue even when the viewport shows earlier output", async () => {
    await withSocket(async (socket, spies) => {
      const originalRead = herdr.paneRead;
      const read = spies.add(spyOn(herdr, "paneRead").mockImplementation(async (options, socketPath) => {
        const result = await originalRead(options, socketPath);
        return options.paneId === codex.pane && options.source === "visible" ? { ...result, text: "Earlier output" } : result;
      }));
      const from = chunks(codex).length;
      expect(await socket.submit(21, codex.pane, "follow up", { payload: paste("follow up") })).toMatchObject({ ok: true });
      await received(codex, from, 1);
      expect(typed(codex, from)).toBe(`${paste("follow up")}\r`);
      expect(read.mock.calls.filter(([options]) => options.paneId === codex.pane).map(([options]) => options.source)).toEqual(["visible", "detection", "detection", "detection"]);
    });
  }, 30_000);

  it("keeps other input behind a message in flight: a Stop right after Send lands after its Enter", async () => {
    await withSocket(async (socket) => {
      await socket.attach(shell.pane, "pty-data", 100, 30);
      const from = chunks(shell).length;
      socket.send({ type: "submit", id: 4, pane_id: shell.pane, text: "one", payload: "one" });
      socket.send({ type: "input", pane_id: shell.pane, text: "\u001b" });
      await socket.submit(5, shell.pane, "two");
      await received(shell, from, 2);
      expect(typed(shell, from)).toBe("one\r\u001btwo\r");
    });
  }, 30_000);

  it("sends a message typed right after a Stop only once the Stop reached the pane", async () => {
    await withSocket(async (socket, spies) => {
      const originalWrite = PtySession.prototype.write;
      const originalSendText = herdr.paneSendText;
      let releaseStop: (() => void) | undefined;
      spies.add(spyOn(PtySession.prototype, "write").mockImplementation(function (this: PtySession, text) {
        if (text === "\u001b") { releaseStop = () => { originalWrite.call(this, text); }; return true; }
        return originalWrite.call(this, text);
      }));
      spies.add(spyOn(herdr, "paneSendText").mockImplementation(async (...args) => {
        const result = await originalSendText(...args);
        if (args[0] === shell.pane && args[1] === "after") releaseStop?.();
        return result;
      }));
      await socket.attach(shell.pane);
      const from = chunks(shell).length;
      socket.send({ type: "input", pane_id: shell.pane, text: "\u001b", stop: true });
      expect(await socket.submit(8, shell.pane, "after")).toMatchObject({ ok: true });
      await received(shell, from, 1);
      expect(typed(shell, from)).toBe("\u001bafter\r");
    });
  }, 30_000);

  it("keeps a terminal ESC in order with the typing around it", async () => {
    await withSocket(async (socket, spies) => {
      await socket.attach(shell.pane);
      const originalWrite = PtySession.prototype.write;
      const originalSendText = herdr.paneSendText;
      const held: Array<() => void> = [];
      const flush = () => { for (const write of held.splice(0)) write(); };
      spies.add(spyOn(PtySession.prototype, "write").mockImplementation(function (this: PtySession, text) {
        held.push(() => { originalWrite.call(this, text); });
        if (held.length === 3) flush();
        return true;
      }));
      spies.add(spyOn(herdr, "paneSendText").mockImplementation(async (...args) => {
        const result = await originalSendText(...args);
        if (args[0] === shell.pane) flush();
        return result;
      }));
      const from = chunks(shell).length;
      for (const text of ["x", "\u001b", "y\r"]) socket.send({ type: "input", pane_id: shell.pane, text });
      await received(shell, from, 1);
      expect(typed(shell, from)).toBe("x\u001by\r");
    });
  }, 30_000);

  it("types nothing of a message that waited past its deadline behind another", async () => {
    await withServerSocket({ submitDeadlineMs: 500, submitDelayMs: 1000 }, async (socket) => {
      const from = chunks(shell).length;
      const [first, late] = [socket.submit(1, shell.pane, "first"), socket.submit(2, shell.pane, "late")];
      expect(await late).toMatchObject({ ok: false, code: "submit_timeout" });
      expect(await first).toMatchObject({ ok: true });
      await Bun.sleep(SUBMIT_DELAY_MS * 3);
      expect(typed(shell, from)).toBe("first\r");
    });
  }, 30_000);

  it("still sends the Enter after the sender is gone", async () => {
    const socket = await Socket.connect();
    const from = chunks(shell).length;
    socket.send({ type: "submit", id: 6, pane_id: shell.pane, text: "gone", payload: "gone" });
    await Bun.sleep(20);
    socket.close();
    await received(shell, from, 1);
    expect(typed(shell, from)).toBe("gone\r");
  }, 30_000);

  it("sends nothing typed or keyed by a connection that closed while it waited behind a message", async () => {
    const [gone, socket] = [await Socket.connect(), await Socket.connect()];
    try {
      await gone.attach(shell.pane, "pty-data", 100, 30);
      const from = chunks(shell).length;
      gone.send({ type: "submit", id: 30, pane_id: shell.pane, text: "one", payload: "one" });
      gone.send({ type: "input", pane_id: shell.pane, text: "\u001b" });
      gone.send({ type: "keys", pane_id: shell.pane, keys: ["Enter"] });
      gone.close();
      await received(shell, from, 1);
      await socket.submit(31, shell.pane, "two");
      await received(shell, from, 2);
      expect(typed(shell, from)).toBe("one\rtwo\r");
    } finally { gone.close(); socket.close(); }
  }, 30_000);

  it("answers a submit from an observe connection with read_only, typing nothing", async () => {
    await withSocket(async (socket) => {
      const from = chunks(shell).length;
      await socket.setRole("observe");
      expect(await socket.submit(7, shell.pane, "nope")).toMatchObject({ ok: false, code: "read_only" });
      await Bun.sleep(SUBMIT_DELAY_MS * 3);
      expect(chunks(shell).slice(from)).toEqual([]);
    });
  }, 30_000);
});

describe("a herdr without terminal attach (Windows)", () => {
  let bare: { port: number; stop: () => void };
  beforeAll(() => { bare = createServer({ port: 0, stateDir: join(root, "push-bare"), terminalAttach: false }); });
  afterAll(() => bare?.stop());

  it("mirrors the pane's screen: the pane's own grid first, then each changed screen, until the pane ends", async () => {
    const { workspaceId, pane } = await createPane("submit-mirror");
    await withSocket(async (socket) => {
      socket.send({ type: "attach", pane_id: pane, cols: 33, rows: 7, flow_control: "ack" });
      const geometry = await socket.waitFor((message) => message.type === "pane-geometry" && message.pane_id === pane);
      expect(geometry.fixed).toBe(true);
      expect([geometry.cols, geometry.rows]).not.toEqual([33, 7]);
      const first = await socket.waitFor((message) => message.type === "pty-data" && message.pane_id === pane);
      expect(socket.seen.indexOf(geometry)).toBeLessThan(socket.seen.indexOf(first));
      expect(first.data.startsWith("\u001b[?25l\u001b[0m\u001b[H\u001b[2J")).toBe(true);
      socket.send({ type: "resize", pane_id: pane, cols: 33, rows: 7 });
      socket.send({ type: "input", pane_id: pane, text: "echo mirror-$((40+2))\r" });
      await socket.waitFor((message) => message.type === "pty-data" && message.pane_id === pane && message.data.includes("mirror-42"));
      expect(socket.seen.filter((message) => message.type === "pane-geometry" && message.cols === 33)).toEqual([]);
      await withSocket(async (late) => {
        late.send({ type: "attach", pane_id: pane, cols: 80, rows: 24 });
        expect((await late.waitFor((message) => message.type === "pty-data" && message.pane_id === pane)).data).toContain("mirror-42");
      }, bare.port);
      await herdrRpc("workspace.close", { workspace_id: workspaceId });
      await socket.waitFor((message) => message.type === "pty-exit" && message.pane_id === pane);
    }, bare.port);
  }, 30_000);

  it("hands several lines for an agent on a mirrored pane over as one paste, typed or sent, and bare where no agent is", async () => {
    const { pane } = await createPane("submit-mirror-paste");
    await withSocket(async (socket) => {
      const shows = (text: string) => socket.waitFor((message) => message.type === "pty-data" && message.pane_id === pane && message.data.includes(text));
      await socket.attach(pane, "pty-data");
      socket.send({ type: "input", pane_id: pane, text: "cat -v\r" });
      await shows("cat -v");
      socket.send({ type: "input", pane_id: pane, text: "bare one\rbare two\r" });
      expect((await shows("bare two")).data).not.toContain("200~");
      await reportAgent(pane, "claude", "idle");
      socket.send({ type: "input", pane_id: pane, text: "typed one\rtyped two" });
      await shows("^[[200~typed one");
      await shows("typed two^[[201~");
      expect(await socket.submit(31, pane, "sent one\nsent two", { payload: "sent one\rsent two", typed: true })).toMatchObject({ ok: true });
      await shows("^[[200~sent one");
      await shows("sent two^[[201~");
    }, bare.port);
  }, 30_000);

  it("keeps unattached typing behind a message in flight: a Stop right after Send lands after its Enter", async () => {
    await withSocket(async (socket) => {
      const from = chunks(shell).length;
      socket.send({ type: "submit", id: 21, pane_id: shell.pane, text: "one", payload: "one" });
      socket.send({ type: "input", pane_id: shell.pane, text: "\u001b" });
      await socket.submit(22, shell.pane, "two");
      await received(shell, from, 2);
      expect(typed(shell, from)).toBe("one\r\u001btwo\r");
    }, bare.port);
  }, 30_000);
});

describe("typing without terminal attach, at the edges", () => {
  it("takes its turn before herdr has said what it can do: a message sent meanwhile does not overtake it", async () => {
    const asked = Promise.withResolvers<boolean>();
    try {
      await withServerSocket({ terminalAttach: () => asked.promise }, async (socket) => {
        const from = chunks(shell).length;
        const first = socket.submit(23, shell.pane, "one");
        socket.send({ type: "input", pane_id: shell.pane, text: "\u001b" });
        const second = socket.submit(24, shell.pane, "two");
        await first;
        asked.resolve(false);
        await second;
        await received(shell, from, 2);
        expect(typed(shell, from)).toBe("one\r\u001btwo\r");
      });
    } finally { asked.resolve(false); }
  }, 30_000);

  it("sends nothing typed by a connection that closed while it waited its turn", async () => {
    await withBarePair(null, async ({ sender: gone, keeper: socket }) => {
      const from = chunks(shell).length;
      gone.send({ type: "submit", id: 25, pane_id: shell.pane, text: "one", payload: "one" });
      gone.send({ type: "input", pane_id: shell.pane, text: "\u001b" });
      gone.close();
      await received(shell, from, 1);
      await socket.submit(26, shell.pane, "two");
      await received(shell, from, 2);
      expect(typed(shell, from)).toBe("one\rtwo\r");
    });
  }, 30_000);

  it("sends nothing typed into a mirrored pane that was left, or left and attached again, before its turn came (#546)", async () => {
    await withServerSocket({ terminalAttach: false, submitDelayMs: 1000 }, async (socket) => {
      for (const [id, again] of [[41, false], [43, true]] as const) {
        const mark = await socket.attach(shell.pane, "pty-data");
        const from = chunks(shell).length;
        const first = socket.submit(id, shell.pane, "one");
        socket.send({ type: "input", pane_id: shell.pane, text: "typed" });
        socket.send({ type: "detach", pane_id: shell.pane });
        if (again) socket.send({ type: "attach", pane_id: shell.pane, cols: 80, rows: 24 });
        expect(await first).toMatchObject({ ok: true });
        await socket.submit(id + 1, shell.pane, "two");
        await received(shell, from, 2);
        expect(typed(shell, from)).toBe("one\rtwo\r");
        await socket.waitSince(mark, (message) => message.type === "error" && message.code === "input_failed" && message.pane_id === shell.pane);
        if (again) socket.send({ type: "detach", pane_id: shell.pane });
      }
    });
  }, 30_000);

  it("sends nothing typed by a sender that left and rejoined a mirrored pane another client kept open, before its turn came", async () => {
    await withBarePair(shell.pane, async ({ sender, keeper, spies }) => {
      const [gate, entered] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const originalSend = herdr.paneSendText;
      spies.add(spyOn(herdr, "paneSendText").mockImplementation(async (paneId, text, socketPath) => {
        if (paneId === shell.pane && text === "one") { entered.resolve(); await gate.promise; }
        return originalSend(paneId, text, socketPath);
      }));
      try {
        const from = chunks(shell).length;
        const first = sender.submit(51, shell.pane, "one");
        await entered.promise;
        sender.send({ type: "input", pane_id: shell.pane, text: "typed" });
        sender.send({ type: "detach", pane_id: shell.pane });
        const mark = await sender.attach(shell.pane);
        gate.resolve();
        expect(await first).toMatchObject({ ok: true });
        await sender.waitSince(mark, (message) => message.type === "error" && message.code === "input_failed" && message.pane_id === shell.pane);
        await keeper.submit(52, shell.pane, "two");
        await received(shell, from, 2);
        expect(typed(shell, from)).toBe("one\rtwo\r");
      } finally { gate.resolve(); }
    });
  }, 30_000);

  it.each([
    ["left and rejoined a mirrored pane another client kept open", "rejoin", 61, "not_attached"],
    ["switched to observe and back (#589)", "observe-back", 63, "read_only"],
  ] as const)("enters no secret for a sender that %s, while the screen was read", async (_label, mode, id, code) => {
    await withBarePair(shell.pane, async ({ sender, keeper, spies }) => {
      const [gate, entered] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const originalRead = herdr.paneRead;
      let held = false;
      spies.add(spyOn(herdr, "paneRead").mockImplementation(async (options, socketPath) => {
        const screen = await originalRead(options, socketPath);
        if (held || options.paneId !== shell.pane || options.source !== "detection" || options.format !== "text") return screen;
        held = true;
        entered.resolve();
        await gate.promise;
        return { ...screen, text: "Password:" };
      }));
      try {
        const from = chunks(shell).length;
        sender.send({ type: "secret", id, pane_id: shell.pane, prompt: "Password:", secret: "sensitive" });
        await entered.promise;
        if (mode === "rejoin") { sender.send({ type: "detach", pane_id: shell.pane }); await sender.attach(shell.pane); }
        else { await sender.setRole("observe"); await sender.setRole("interact"); }
        gate.resolve();
        expect(await sender.waitFor((message) => message.type === "secret-result" && message.id === id)).toMatchObject({ ok: false, code });
        await keeper.submit(id + 1, shell.pane, "two");
        await received(shell, from, 1);
        expect(typed(shell, from)).toBe("two\r");
      } finally { gate.resolve(); }
    });
  }, 30_000);

  it.each([["emoji", "\u{1F642}"], ["accent", "a\u00e9z"]] as const)("refuses a mirrored non-ASCII %s secret without typing anything (#1065)", async (label, secret) => {
    const target = await recorder(`secret-${label}`, process.execPath, "Password:");
    await withServerSocket({ terminalAttach: false }, async (sender, spies) => {
      const send = spies.add(spyOn(herdr, "paneSendText"));
      const keys = spies.add(spyOn(herdr, "paneSendKeys"));
      await sender.attach(target.pane);
      const from = chunks(target).length;
      const result = sender.waitFor((message) => message.type === "secret-result" && message.id === 1065);
      sender.send({ type: "secret", id: 1065, pane_id: target.pane, prompt: "Password:", secret });
      expect(await result).toMatchObject({ ok: false, code: "invalid_secret" });
      expect(send).not.toHaveBeenCalled();
      expect(keys).not.toHaveBeenCalled();
      expect(typed(target, from)).toBe("");
    });
  }, 30_000);

  it.each(["none", "rejoin", "observe", "observe-back", "enter-connect"] as const)("clears a mirrored ASCII secret instead of entering it after %s (#900)", async (transition) => {
    const secret = "sensitive900";
    const label = `secret-ASCII-${transition}`;
    const [output, script] = [join(root, `${label}.result`), join(root, `${label}.sh`)];
    writeFileSync(script, `printf 'Password:'; read -s p; printf '%s' "$p" | od -An -tx1 | tr -d '[:space:]' > '${output}'\n`);
    const { pane } = await createPane(label);
    await withBarePair(null, async ({ sender, keeper, spies }) => {
      const [entered, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const [originalSend, originalKeys] = [herdr.paneSendText, herdr.paneSendKeys];
      spies.add(spyOn(herdr, "paneSendText").mockImplementation(async (paneId, text, socketPath, guard) => {
        await originalSend(paneId, text, socketPath, guard);
        if (paneId === pane && text === secret && transition !== "enter-connect") { entered.resolve(); await gate.promise; }
      }));
      const keys = spies.add(spyOn(herdr, "paneSendKeys").mockImplementation(async (paneId, sent, socketPath, guard) => {
        if (paneId === pane && sent.includes("Enter") && transition === "enter-connect") { entered.resolve(); await gate.promise; }
        return originalKeys(paneId, sent, socketPath, guard);
      }));
      let watcher: ReturnType<typeof watch> | undefined, timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const prompt = keeper.waitFor((message) => message.type === "pty-data" && message.pane_id === pane && message.data.includes("Password:"));
        await keeper.attach(pane);
        await herdr.paneSendText(pane, `exec bash '${script}'\n`);
        await prompt;
        await sender.attach(pane);
        const completed = new Promise<string>((resolve, reject) => {
          watcher = watch(root, (_event, filename) => {
            if (filename !== `${label}.result` || !existsSync(output)) return;
            const text = readFileSync(output, "utf8");
            if (text) resolve(text);
          });
          timer = setTimeout(() => reject(new Error("masked read did not finish within 5s")), 5000);
        });
        const result = sender.waitFor((message) => message.type === "secret-result" && message.id === 900);
        sender.send({ type: "secret", id: 900, pane_id: pane, prompt: "Password:", secret });
        await entered.promise;
        if (transition === "rejoin" || transition === "enter-connect") { sender.send({ type: "detach", pane_id: pane }); await sender.attach(pane); }
        else if (transition === "observe" || transition === "observe-back") {
          await sender.setRole("observe");
          if (transition === "observe-back") await sender.setRole("interact");
        }
        gate.resolve();
        const response = await result;
        if (transition === "none") {
          expect(response).toMatchObject({ ok: true });
          expect(await completed).toBe(Buffer.from(secret).toString("hex"));
        } else {
          expect(response).toMatchObject({ ok: false, code: transition.startsWith("observe") ? "read_only" : "not_attached" });
          expect(keys).toHaveBeenLastCalledWith(pane, Array(secret.length).fill("Backspace"));
          await originalSend(pane, "X");
          await originalKeys(pane, ["Enter"]);
          expect(await completed).toBe("58");
        }
      } finally { gate.resolve(); watcher?.close(); clearTimeout(timer); }
    });
  }, 30_000);

  it("presses no chord for a sender that switched to observe and back while herdr was being reached (#545)", async () => {
    await withBarePair(shell.pane, async ({ sender, keeper, spies }) => {
      const [gate, entered] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const originalKeys = herdr.paneSendKeys;
      spies.add(spyOn(herdr, "paneSendKeys").mockImplementation(async (paneId, sent, socketPath, guard) => {
        if (paneId === shell.pane) { entered.resolve(); await gate.promise; }
        return originalKeys(paneId, sent, socketPath, guard);
      }));
      try {
        const from = chunks(shell).length;
        sender.send({ type: "keys", pane_id: shell.pane, keys: ["Enter"] });
        await entered.promise;
        await sender.setRole("observe");
        await sender.setRole("interact");
        gate.resolve();
        await sender.waitFor((message) => message.type === "error" && message.code === "input_failed" && message.pane_id === shell.pane);
        await keeper.submit(65, shell.pane, "two");
        await received(shell, from, 1);
        expect(typed(shell, from)).toBe("two\r");
      } finally { gate.resolve(); }
    });
  }, 30_000);

  it.each([
    ["long input-line line", () => agent, 1176, longLine, { typed: true }, "prompt", false],
    ["chat message", () => agent, 1178, "a chat message held while herdr is reached", {}, "prompt", true],
    ["input line", () => shell, 1180, "a line held while herdr is reached", { typed: true }, "send", false],
  ] as const)("writes no %s for a sender that switched to observe while herdr was being reached", async (_label, getTarget, id, text, extra, hook, mockEmpty) => {
    const target = getTarget();
    await withBarePair(target.pane, async ({ sender, keeper, spies }) => {
      const [gate, entered] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      if (mockEmpty) spies.claudeInput(target.pane, claudeInputScreen("\u276f\u00a0"));
      if (hook === "prompt") {
        const originalPrompt = herdr.agentPrompt;
        spies.add(spyOn(herdr, "agentPrompt").mockImplementation(async (p, t, socketPath, guard) => {
          if (p === target.pane && t === text) { entered.resolve(); await gate.promise; }
          return originalPrompt(p, t, socketPath, guard);
        }));
      } else {
        const originalSend = herdr.paneSendText;
        spies.add(spyOn(herdr, "paneSendText").mockImplementation(async (p, t, socketPath, guard) => {
          if (p === target.pane && t === text) { entered.resolve(); await gate.promise; }
          return originalSend(p, t, socketPath, guard);
        }));
      }
      try {
        const from = chunks(target).length;
        const first = sender.submit(id, target.pane, text, extra);
        await entered.promise;
        await sender.setRole("observe");
        gate.resolve();
        expect(await first).toMatchObject({ ok: false, code: "read_only" });
        expect(await keeper.submit(id + 1, target.pane, "after", { typed: true })).toMatchObject({ ok: true });
        await received(target, from, 1);
        expect(typed(target, from)).toBe("after\r");
      } finally { gate.resolve(); }
    });
  }, 30_000);
});

describe("herdr unreachable when a terminal is asked for", () => {
  it("answers the attach with an in-band error and attaches once herdr is back", async () => {
    await withServerSocket({}, async (socket) => {
      const reachable = process.env["HERDR_SOCKET"];
      await withEnv({ HERDR_SOCKET: join(root, "no-herdr-here.sock") }, async () => {
        socket.send({ type: "attach", pane_id: shell.pane, cols: 100, rows: 30 });
        expect((await socket.waitFor((message) => message.type === "error")).code).toBe("connect_failed");
      });
      expect(process.env["HERDR_SOCKET"]).toBe(reachable);
      await socket.attach(shell.pane, "pty-data", 100, 30);
    });
  }, 30_000);
});
