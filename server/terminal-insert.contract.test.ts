import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "./index.ts";
import { herdrRpc } from "./herdr/client.ts";
import * as herdr from "./herdr/client.ts";
import { ConnectionDiagnostics } from "./connection-diagnostics.ts";
import { INSERT_MAX_UNITS } from "../shared/terminal-insert.ts";

const root = mkdtempSync(join(tmpdir(), "herdr-web-ui-insert-"));
let server: { port: number; stop: () => void }, other: { port: number; stop: () => void }, mirror: { port: number; stop: () => void };
const workspaces: string[] = [];

const RECORDER = `const { appendFileSync, writeFileSync } = require("node:fs"); const out = process.argv[2];
process.stdin.setRawMode(true); process.stdin.resume();
process.stdout.write(process.argv[3] === "off" ? "\\u001b[?2004l" : "\\u001b[?2004h", () => writeFileSync(out, ""));
process.stdin.on("data", (c) => appendFileSync(out, JSON.stringify({ at: Date.now(), data: c.toString("utf8") }) + "\\n"));`;

interface Chunk { at: number; data: string }
interface Recorder { pane: string; log: string }

const chunks = (r: Recorder): Chunk[] => readFileSync(r.log, "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l) as Chunk]; } catch { return []; } });
const typed = (r: Recorder, from: number) => chunks(r).slice(from).map((c) => c.data).join("");
const paste = (text: string) => `\u001b[200~${text}\u001b[201~`;
let nextId = 1;
const id = () => nextId++;

async function pollUntil<T>(read: () => T | null, label: () => string, ms: number): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error(label());
    await Bun.sleep(25);
  }
}
const appears = (file: string, ms = 15_000) => pollUntil(() => (existsSync(file) ? true : null), () => `${file} did not appear within ${ms}ms`, ms);
const recorded = (r: Recorder, from: number, wanted: (t: string) => boolean, ms = 10_000) =>
  pollUntil(() => { const t = typed(r, from); return wanted(t) ? t : null; }, () => { const t = typed(r, from); return `the recorder did not read text that ${wanted} holds of within ${ms}ms (${t.length} characters read): ${JSON.stringify(t)}`; }, ms);

async function recorder(label: string, pasteMode: "on" | "off" = "on"): Promise<Recorder> {
  const created = await herdrRpc<{ workspace: { workspace_id: string }; root_pane: { pane_id: string } }>("workspace.create", { label: `herdr-web-ui-test-insert-${label}`, cwd: root, focus: false });
  workspaces.push(created.workspace.workspace_id);
  const log = join(root, `${label}.jsonl`), waited = appears(log);
  await herdrRpc("pane.send_text", { pane_id: created.root_pane.pane_id, text: `exec '${process.execPath}' '${join(root, "record.js")}' '${log}' ${pasteMode}\n` });
  await waited;
  return { pane: created.root_pane.pane_id, log };
}

class Socket {
  readonly seen: any[] = [];
  private readonly ws: WebSocket;
  private readonly subscribers = new Set<(m: Record<string, unknown>) => void>();
  private constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.addEventListener("message", (e) => { const m = JSON.parse(String((e as MessageEvent).data)); this.seen.push(m); for (const s of this.subscribers) s(m); });
  }
  static async connect(port = server.port): Promise<Socket> {
    const socket = new Socket(`ws://localhost:${port}/ws`);
    await new Promise<void>((r) => socket.ws.addEventListener("open", () => r()));
    await socket.waitFor((m) => m.type === "snapshot");
    return socket;
  }
  async waitFor(predicate: (m: any) => boolean, ms = 15_000): Promise<any> {
    const found = this.seen.find(predicate);
    if (found) return found;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { this.subscribers.delete(sub); reject(new Error(`frame not received within ${ms}ms`)); }, ms);
      const sub = (m: Record<string, unknown>) => { if (!predicate(m)) return; clearTimeout(timeout); this.subscribers.delete(sub); resolve(m); };
      this.subscribers.add(sub);
    });
  }
  send(m: unknown) { this.ws.send(JSON.stringify(m)); }
  result(reqId: number) { return this.waitFor((m) => m.type === "insert-result" && m.id === reqId); }
  answers(reqId: number) { return this.seen.filter((m) => m.type === "insert-result" && m.id === reqId); }
  insert(pane: string, text: unknown) { const reqId = id(); this.send({ type: "insert", id: reqId, pane_id: pane, text }); return this.result(reqId); }
  async setRole(mode: "observe" | "interact") { const mark = this.seen.length; this.send({ type: "role", mode }); await this.waitFor((m) => this.seen.indexOf(m) >= mark && m.type === "role-ack" && m.mode === mode); }
  async attached(pane: string) { const mark = this.seen.length; this.send({ type: "attach", pane_id: pane, cols: 80, rows: 24 }); await this.waitFor((m) => this.seen.indexOf(m) >= mark && m.type === "input-ready" && m.pane_id === pane && m.ready !== false); return mark; }
  close(code?: number) { this.ws.close(code); }
  async flushed() { const ping = id(); this.send({ type: "ping", id: ping }); await this.waitFor((m) => m.type === "pong" && m.id === ping); }
}

async function withSocket<T>(fn: (s: Socket) => Promise<T>, port = server.port): Promise<T> {
  const s = await Socket.connect(port); try { return await fn(s); } finally { s.close(); }
}
const withAttached = <T>(r: Recorder, fn: (s: Socket, from: number) => Promise<T>, port = server.port) =>
  withSocket(async (s) => { await s.attached(r.pane); return fn(s, chunks(r).length); }, port);

async function barrier(s: Socket, r: Recorder, from: number, expected: string) {
  const marker = `barrier-${id()}`;
  expect(await s.insert(r.pane, marker)).toMatchObject({ ok: true });
  expect(await recorded(r, from, (t) => t.endsWith(marker))).toBe(expected + marker);
}

function mockScreen(paneId: string, screen: string | (() => string)) {
  const originalRead = herdr.paneRead;
  return spyOn(herdr, "paneRead").mockImplementation(async (options, socketPath) => {
    const r = await originalRead(options, socketPath);
    return options.paneId === paneId ? { ...r, text: typeof screen === "string" ? screen : screen() } : r;
  });
}

const ABNORMAL_CLOSE = 4000;
type Failed = ConnectionDiagnostics["failed"];
async function closedOnServer(socket: Socket, ms = 15_000) {
  const report = ConnectionDiagnostics.prototype.failed, reported = Promise.withResolvers<void>();
  const spy = spyOn(ConnectionDiagnostics.prototype, "failed").mockImplementation(function (this: ConnectionDiagnostics, key: Parameters<Failed>[0], code: Parameters<Failed>[1], fields: Parameters<Failed>[2]) {
    report.call(this, key, code, fields);
    if (code === "closed" && fields.close_code === ABNORMAL_CLOSE) reported.resolve();
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    socket.close(ABNORMAL_CLOSE);
    await Promise.race([reported.promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`the server did not handle the close within ${ms}ms`)), ms); })]);
  } finally { clearTimeout(timer); spy.mockRestore(); }
}

let shell: Recorder;
beforeAll(async () => {
  writeFileSync(join(root, "record.js"), RECORDER);
  server = createServer({ port: 0, stateDir: join(root, "state") });
  other = createServer({ port: 0, stateDir: join(root, "state-other") });
  mirror = createServer({ port: 0, stateDir: join(root, "state-mirror"), terminalAttach: false });
  shell = await recorder("shell");
}, 30_000);
afterAll(async () => {
  server?.stop(); other?.stop(); mirror?.stop();
  for (const ws of workspaces) await herdrRpc("workspace.close", { workspace_id: ws }).catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
});
afterEach(() => { spyOn(herdr, "paneRead").mockRestore(); spyOn(herdr, "paneSendText").mockRestore(); spyOn(Date, "now").mockRestore(); });

describe("WebSocket insert", () => {
  it("is advertised, types the line at the prompt with no Enter, and answers once herdr holds the bytes", () => withAttached(shell, async (socket, from) => {
    expect(socket.seen[0].features).toContain("terminal-insert");
    const request = id();
    socket.send({ type: "insert", id: request, pane_id: shell.pane, text: "git status" });
    expect(await socket.result(request)).toEqual({ type: "insert-result", id: request, pane_id: shell.pane, ok: true });
    expect(await recorded(shell, from, (t) => t.includes("git status"))).toBe("git status");
    await barrier(socket, shell, from, "git status");
    const after = chunks(shell).length;
    expect(await socket.insert(shell.pane, "echo '한글 😀'")).toMatchObject({ ok: true });
    expect(await recorded(shell, after, (t) => t.endsWith("😀'"))).toBe("echo '한글 😀'");
    expect(typed(shell, from)).not.toMatch(/[\r\n\u001b]/);
    expect(socket.answers(request)).toHaveLength(1);
  }), 30_000);

  it("refuses every line break, bare or inside the client's paste markers, and types nothing of it", () => withAttached(shell, async (socket, from) => {
    for (const [text, code] of [
      ...([paste("one\rtwo\rthree"), paste("one\ntwo"), "one\rtwo", "one\ntwo", "ls\r", "\n", `${paste("one")}\r`].map((t) => [t, "unsafe_multiline"] as const)),
      [`one${paste("two")}`, "invalid_insert_text"] as const, ["git\tstatus", "invalid_insert_text"] as const,
    ]) expect(await socket.insert(shell.pane, text)).toMatchObject({ ok: false, code });
    await barrier(socket, shell, from, "");
  }), 30_000);

  it("refuses a block of lines, markers and all, where the program turned bracketed paste off", async () => {
    const bare = await recorder("paste-off", "off");
    await withAttached(bare, async (socket, from) => {
      for (const [text, code] of [[paste("one\rtwo"), "unsafe_multiline"], [paste("one\ntwo"), "unsafe_multiline"], ["one\rtwo", "unsafe_multiline"], [paste("one"), "invalid_insert_text"]]) {
        expect(await socket.insert(bare.pane, text)).toMatchObject({ ok: false, code });
      }
      await barrier(socket, bare, from, "");
      expect(typed(bare, from)).not.toMatch(/[\r\n\u001b]/);
    });
  }, 30_000);

  it("refuses malformed, empty, cut and oversized text before the pane is touched, and takes the longest line", () => withAttached(shell, async (socket, from) => {
    socket.send({ type: "insert", id: "one", pane_id: shell.pane, text: "x" });
    const badId = await socket.waitFor((m) => m.type === "error" && m.code === "invalid_insert");
    expect(badId.message).toContain("id");
    socket.send({ type: "insert", id: id(), text: "x" });
    await socket.waitFor((m) => m.type === "error" && m.code === "invalid_insert" && m !== badId);
    for (const [text, code] of [
      [undefined, "invalid_insert_text"], [42, "invalid_insert_text"], ["", "invalid_insert_text"], [paste(""), "invalid_insert_text"],
      ["a".repeat(INSERT_MAX_UNITS + 1), "insert_too_long"], [`abc${"😀".slice(0, 1)}`, "invalid_insert_text"], ["😀".slice(1), "invalid_insert_text"],
      ["a\u0003", "invalid_insert_text"], ["\u001b[A", "invalid_insert_text"], ["a\u007f", "invalid_insert_text"],
    ] as [unknown, string][]) expect(await socket.insert(shell.pane, text)).toMatchObject({ ok: false, code });
    const longest = `${"b".repeat(INSERT_MAX_UNITS - 1)}c`;
    expect(await socket.insert(shell.pane, longest)).toMatchObject({ ok: true });
    expect(await recorded(shell, from, (t) => t.endsWith("c"), 20_000)).toBe(longest);
    await barrier(socket, shell, from, longest);
  }), 60_000);

  it("refuses an observing connection, a connection outside the attach, and a password prompt on screen", () =>
    withAttached(shell, (socket, from) => withSocket(async (outsider) => {
      await socket.setRole("observe");
      expect(await socket.insert(shell.pane, "observed")).toMatchObject({ ok: false, code: "read_only" });
      await socket.setRole("interact");
      expect(await outsider.insert(shell.pane, "outside")).toMatchObject({ ok: false, code: "not_attached" });
      const screen = mockScreen(shell.pane, "$ sudo ls\n[sudo] password for me:");
      expect(await socket.insert(shell.pane, "hunter2")).toMatchObject({ ok: false, code: "secret_prompt" });
      screen.mockRestore();
      await barrier(socket, shell, from, "");
    })), 30_000);

  it("cancels at the write when the sender's role or attach went meanwhile, and a closed connection's insert is never replayed", () => withAttached(shell, async (socket, from) => {
    const original = herdr.paneSendText, guards: (boolean | undefined)[] = [];
    const race = (change: () => Promise<void>) => spyOn(herdr, "paneSendText").mockImplementationOnce(async (pane, text, socketPath, guard) => { await change(); guards.push(guard?.()); return original(pane, text, socketPath, guard); });
    race(() => socket.setRole("observe"));
    expect(await socket.insert(shell.pane, "role-lost")).toMatchObject({ ok: false, code: "read_only" });
    await socket.setRole("interact");
    race(async () => { socket.send({ type: "detach", pane_id: shell.pane }); await socket.flushed(); });
    expect(await socket.insert(shell.pane, "detached")).toMatchObject({ ok: false, code: "not_attached" });
    await socket.attached(shell.pane);
    race(() => closedOnServer(socket));
    socket.send({ type: "insert", id: id(), pane_id: shell.pane, text: "closed" });
    await withAttached(shell, async (next) => { await barrier(next, shell, from, ""); expect(guards).toEqual([false, false, false]); });
  }), 30_000);

  it("refuses an insert that waited too long behind earlier input, typing nothing late", () => withAttached(shell, async (socket, from) => {
    let now = 1_800_000_000_000;
    spyOn(Date, "now").mockImplementation(() => now);
    const screen = mockScreen(shell.pane, () => { now += 46_000; return "$ "; });
    expect(await socket.insert(shell.pane, "late")).toMatchObject({ ok: false, code: "insert_timeout" });
    screen.mockRestore(); spyOn(Date, "now").mockRestore();
    await barrier(socket, shell, from, "");
  }), 30_000);

  it("refuses a pane whose terminal another web bridge holds", async () => {
    const held = await recorder("held");
    await withAttached(held, (first, from) => withSocket(async (second) => {
      second.send({ type: "attach", pane_id: held.pane, cols: 80, rows: 24 });
      await second.waitFor((m) => m.type === "error" && m.code === "attach_held" && m.pane_id === held.pane);
      expect(await second.insert(held.pane, "held")).toMatchObject({ ok: false, code: "attach_held" });
      await barrier(first, held, from, "");
    }, other.port));
  }, 30_000);
});

describe("a herdr without terminal attach (Windows)", () => {
  it("types one line through herdr, and refuses several where an agent is as where none is", async () => {
    const mirrored = await recorder("mirror");
    await withAttached(mirrored, async (socket, from) => {
      expect(await socket.insert(mirrored.pane, "mirror line")).toMatchObject({ ok: true });
      expect(await recorded(mirrored, from, (t) => t.includes("mirror line"))).toBe("mirror line");
      expect(await socket.insert(mirrored.pane, "one\rtwo")).toMatchObject({ ok: false, code: "unsafe_multiline" });
      await herdrRpc("pane.report_agent", { pane_id: mirrored.pane, source: "manual", agent: "claude", state: "idle" });
      expect(await socket.insert(mirrored.pane, "one\rtwo")).toMatchObject({ ok: false, code: "unsafe_multiline" });
      await barrier(socket, mirrored, from, "mirror line");
    }, mirror.port);
  }, 30_000);
});
