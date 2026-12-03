import { afterEach, describe, expect, it, spyOn } from "bun:test";
import type { Server, ServerWebSocket } from "bun";
import { createHash, randomInt } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, watch, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as rollout from "../codex.ts";
import { paneConversation } from "../conversation.ts";
import { ConversationMonitor } from "../conversation-monitor.ts";
import { parsePrompt } from "../dialogs/live.ts";
import * as herdr from "../herdr/client.ts";
import { tempTracker } from "../server-test-helpers.ts";
import { codexAnswer, codexCard, codexDecision, CodexServers, launcherScript, onServedStatus, privateChain, privateFolder, serverArgs, servedModelChange, servedModels, servedPlan, servedQuestions, servedStatus, servedTurn, servedTurnEnd, servedWaitsOnNone, servesCommands, serverSocket, shellScript, supportsCodexServer } from "./codex.ts";
import { ApprovalHub } from "./hub.ts";

const readFixture = (name: string) => readFileSync(join(import.meta.dir, "..", "fixtures", name), "utf8");
const RECORDED = JSON.parse(readFixture("codex-app-server-approval-0.171.0.json")) as { id: number; method: string; params: Record<string, unknown> };
const COMMANDS = JSON.parse(readFixture("codex-app-server-commands-0.171.0.json")) as
  { shape: string; request: { method: string; params: Record<string, unknown> }; executed: string; screen: string }[];
const STATUS = readFixture("codex-app-server-status-0.171.0.jsonl").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
const MAIN = "01a210a7-62bd-79a2-9c7b-0c09d625d336";

const tracker = tempTracker("cx-");
const cleanups: (() => void)[] = [];
afterEach(() => { for (const fn of cleanups.splice(0)) fn(); tracker.cleanup(); });
const root = () => realpathSync(tracker.make());

function lineIn(file: string, match: (line: string) => boolean, ms = 10_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const look = () => {
      const found = existsSync(file) ? readFileSync(file, "utf8").split("\n").find(match) : undefined;
      if (found === undefined) return false;
      watcher.close(); clearTimeout(timer); resolve(found); return true;
    };
    const watcher = watch(dirname(file), () => void look());
    const timer = setTimeout(() => { watcher.close(); reject(new Error(`no such line in ${file}`)); }, ms);
    look();
  });
}

describe("the command a card shows", () => {
  it("strips Codex's shell wrapper and quoting when safe, and leaves non-wrapper commands untouched", () => {
    for (const [input, expected] of [
      ["/bin/bash -lc 'ls -la'", "ls -la"],
      ["/bin/bash -c 'touch am-short.flag'", "touch am-short.flag"],
      [`/bin/zsh -lc 'echo '"'"'Ovis'"'"' "x"'`, `echo 'Ovis' "x"`],
      ["/bin/bash -lc 'cat <<'\\''EOF'\\'' > a.txt\nfirst line\n\tthird\nEOF\nwc -l a.txt'", "cat <<'EOF' > a.txt\nfirst line\n\tthird\nEOF\nwc -l a.txt"],
      ['/bin/bash -c "printf %s A\\\nB"', "printf %s AB"],
      ["/bin/bash -c ab\\\ncd", "abcd"],
      ["ls -la", "ls -la"],
      ["/bin/bash -lc 'ls' extra", "/bin/bash -lc 'ls' extra"],
      ['/bin/bash -lc "$(evil)"', '/bin/bash -lc "$(evil)"'],
      ["/bin/bash -lc 'unclosed", "/bin/bash -lc 'unclosed"],
      ["python3 -c 'print(1)'", "python3 -c 'print(1)'"],
    ] as const) expect(shellScript(input)).toBe(expected);
  });

  it("matches every recorded command character for character and binds only to its TUI dialog", () => {
    expect(COMMANDS.map(({ shape }) => shape)).toEqual(["short", "long", "multi", "quote"]);
    const hub = new ApprovalHub(join(root(), "h"), []);
    cleanups.push(() => hub.stop());
    for (const [at, { shape, request, executed, screen }] of COMMANDS.entries()) {
      const card = codexCard(request.method, request.params)!;
      expect(card?.command, shape).toBe(executed);
      const pane = `w1:p${at}`;
      const parsed = parsePrompt("codex", screen);
      expect(parsed?.responder, shape).toBe("codex-approval");
      expect(parsed?.approvalCommand, shape).toBeString();
      expect(parsed?.approvalKind, shape).toBe("command");
      hub.hold(pane, { kind: "codex", decision: codexDecision }, card, () => {});
      expect(hub.shown(pane, { command: parsed!.approvalCommand!, kind: "command" })?.command, shape).toBe(card.command);
      const other = COMMANDS[(at + 1) % COMMANDS.length]!;
      expect(hub.shown(pane, { command: parsePrompt("codex", other.screen)!.approvalCommand!, kind: "command" }), shape).toBeNull();
      expect(hub.shown(pane, { command: null, kind: "edit" }), shape).toBeNull();
    }
  });

  it("binds a dialog that does not show its command only to the one request of its kind held", () => {
    const hub = new ApprovalHub(join(root(), "h"), []);
    cleanups.push(() => hub.stop());
    const source = { kind: "codex", decision: codexDecision };
    hub.hold("w1:p1", source, codexCard(RECORDED.method, { ...RECORDED.params, command: "/bin/bash -lc 'make check'" })!, () => {});
    expect(hub.shown("w1:p1", { command: null, kind: "command" })?.command).toBe("make check");
    hub.hold("w1:p1", source, codexCard(RECORDED.method, { ...RECORDED.params, command: "/bin/bash -lc 'printf innocuous'" })!, () => {});
    expect(hub.shown("w1:p1", { command: null, kind: "command" })).toBeNull();
    expect(hub.shown("w1:p1", { command: "make check", kind: "command" })?.command).toBe("make check");

    const answers: (string | null)[] = [];
    hub.hold("fap-1", source, codexCard(RECORDED.method, RECORDED.params)!, (d) => answers.push(d));
    hub.rebind("fap-1", "t9");
    expect([hub.held("fap-1").length, hub.held("t9").map((c) => c.command)]).toEqual([0, ["ls -la"]]);
    expect(hub.answer("t9", { command: "ls -la", kind: "command" }, hub.held("t9")[0]!.id, "deny")).toBeTrue();
    expect([answers, hub.held("t9")]).toEqual([["deny"], []]);
  });

  it("builds command, edit and permission cards and leaves unsupported requests to the TUI", () => {
    expect(codexCard(RECORDED.method, RECORDED.params))
      .toEqual({ command: "ls -la", description: "Do you approve running ls -la in the workspace with escalated permissions?\nin /home/user/work", dialog: "command" });
    for (const version of ["0.172.0", "0.173.0"]) {
      const rec = JSON.parse(readFixture(`codex-app-server-approval-${version}.json`)) as typeof RECORDED;
      expect(codexCard(rec.method, rec.params)).toEqual({ command: "touch ovis-probe.txt", description: `${String(rec.params["reason"])}\nin /home/user/work`, dialog: "command" });
      expect(codexAnswer(rec.method, rec.params, "allow")).toEqual({ decision: "accept" });
      expect(codexAnswer(rec.method, rec.params, "deny")).toEqual({ decision: "cancel" });
    }
    const elsewhere = codexCard(RECORDED.method, { ...RECORDED.params, cwd: "/srv/other", environmentId: "remote-1", additionalPermissions: { network: { enabled: true }, fileSystem: { read: null, write: ["/srv"] } } });
    expect(elsewhere?.description).toBe("Do you approve running ls -la in the workspace with escalated permissions?\nin /srv/other\nenvironment: remote-1\nwith network: on\nwith write: /srv");
    for (const [method, params] of [
      [RECORDED.method, { ...RECORDED.params, additionalPermissions: { network: null, fileSystem: { read: null, write: null, entries: [{ path: "/x" }] } } }],
      [RECORDED.method, { ...RECORDED.params, kind: "writeStdin" }],
      [RECORDED.method, { ...RECORDED.params, networkApprovalContext: { host: "example.com" } }],
      ["item/fileChange/requestApproval", { itemId: "i1", reason: null }],
      ["item/tool/requestUserInput", RECORDED.params],
      ["item/permissions/requestApproval", { reason: "nothing", permissions: { network: null, fileSystem: null } }],
      ["mcpServer/elicitation/request", { mode: "form", serverName: "deploy", message: "Ship it?", requestedSchema: { type: "object", properties: {} } }],
    ] as [string, Record<string, unknown>][]) expect(codexCard(method, params)).toBeNull();
    const changes = new Map([["i1", [{ path: "/w/a.txt", kind: "add", diff: "+hello" }, { path: "/w/b.txt", kind: "update", diff: "-x\n+y", movePath: "/elsewhere/b.txt" }]]]);
    expect(codexCard("item/fileChange/requestApproval", { itemId: "i1", reason: "outside the workspace" }, changes))
      .toEqual({ command: "add /w/a.txt\n+hello\nupdate /w/b.txt -> /elsewhere/b.txt\n-x\n+y", description: "outside the workspace", dialog: "edit" });
    expect(codexCard("item/permissions/requestApproval", { reason: "needs the net", permissions: { network: { enabled: true }, fileSystem: { read: null, write: ["/srv"] } } }))
      .toEqual({ command: "network: on\nwrite: /srv", description: "needs the net", dialog: "grant" });
  });
});

describe("a card's answer", () => {
  it("maps decisions and builds Codex approval/permission answers", () => {
    for (const [label, expected] of [
      ["Yes, proceed (y)", "allow"],
      ["No, and tell Codex what to do differently (esc)", "deny"],
      ["Yes, and don't ask again for commands that start with `ls -la` (p)", null],
      ["Yes, grant these permissions for this turn (y)", "allow"],
      ["Yes, grant these permissions for this session (s)", null],
      ["Yes, grant for this turn with strict auto review (r)", null],
      ["Yes, provide the requested info", null],
    ] as const) expect(codexDecision(label)).toBe(expected);
    const perm = { permissions: { network: { enabled: true }, fileSystem: null } };
    expect(codexAnswer(RECORDED.method, RECORDED.params, "allow")).toEqual({ decision: "accept" });
    expect(codexAnswer(RECORDED.method, RECORDED.params, "deny")).toEqual({ decision: "cancel" });
    expect(codexAnswer(RECORDED.method, { availableDecisions: ["accept", "decline"] }, "deny")).toEqual({ decision: "decline" });
    expect(codexAnswer("item/permissions/requestApproval", perm, "allow")).toEqual({ permissions: { network: { enabled: true } }, scope: "turn" });
    expect(codexAnswer("item/permissions/requestApproval", perm, "deny")).toEqual({ permissions: {}, scope: "turn" });
  });
});

describe("which launches run on their own server", () => {
  it("takes only the Codex versions measured, and the arguments Ovis launches with", () => {
    for (const [v, ok] of [["0.169.0", true], ["0.171.0", true], ["0.172.0", true], ["0.173.0", true], ["0.173.0-alpha.5", true], ["0.168.9", false], ["0.174.0", false], ["0.174.0+vendor", false], ["0.175.0-alpha.6", false]] as const) expect(supportsCodexServer(v)).toBe(ok);
    const full = ["--sandbox", "read-only", "--ask-for-approval", "on-request", "--model", "gpt-6", "-c", "model_reasoning_effort=high", "--", "hi -c x"];
    expect(serverArgs(full)).toEqual({ server: ["-c", "model_reasoning_effort=high"], tui: full });
    expect(serverArgs(["--config=a=1", "--enable", "x"])?.server).toEqual(["--config", "a=1", "--enable", "x"]);
    for (const bad of [["resume", "abc"], ["--remote", "ws://x"], ["-c"]]) expect(serverArgs(bad)).toBeNull();
  });

  it("writes a private launcher for measured versions and abandons only the failed launch", () => {
    const hub = new ApprovalHub(join(root(), "h"), []), tmp = root();
    const servers = new CodexServers(hub, { tmp });
    cleanups.push(() => servers.stop());
    const warned = spyOn(console, "warn").mockImplementation(() => {});
    cleanups.push(() => warned.mockRestore());
    const older = `0.168.${randomInt(1_000, 1_000_000)}`, newer = `0.174.${randomInt(1_000, 1_000_000)}`;
    expect(servers.launch("w1:p1", ["--model", "m"], older)).toBeNull();
    expect(servers.launch("w1:p1", ["--model", "m"], newer)).toBeNull();
    expect(servers.launch("w1:p1", ["--model", "m"], `${newer}-alpha.1`)).toBeNull();
    expect(warned.mock.calls.map(([line]) => String(line).match(/Codex (\S+) is outside/)?.[1])).toEqual([older, newer]);
    expect(servers.launch("w1:p1", ["--model", "m"], "0.173.0")).not.toBeNull();
    expect(servers.launch("w1:p1", ["resume", "x"], "0.171.0")).toBeNull();
    expect(servers.launch("w1:p1", ["--model", "m"], null)).toBeNull();
    const first = servers.launch("w1:p1", ["--model", "m"], "0.171.0")!;
    expect(statSync(first).mode & 0o777).toBe(0o700);
    expect(statSync(dirname(first)).mode & 0o777).toBe(0o700);
    expect(readFileSync(first, "utf8")).toContain(`codex --remote "unix://$socket" '--model' 'm'`);
    const second = servers.launch("w1:p1", [], "0.171.0")!;
    servers.abandon("w1:p1", first);
    expect(existsSync(dirname(first))).toBe(false);
    expect(existsSync(second)).toBe(true);
    writeFileSync(join(dirname(second), "elsewhere"), "");
    servers.abandon("w1:p1", join(tmp, "not-a-launch", "launch"));
    servers.abandon("w1:p1", second);
    expect(existsSync(dirname(second))).toBe(false);
  });
});

describe("where the launcher is written & the server's socket", () => {
  const listen = (p: string) => { const l = Bun.listen({ unix: p, socket: { data() {} } }); cleanups.push(() => l.stop(true)); };

  it("requires a folder no other account can rename entries in", () => {
    const mine = 1000, rootDir = { uid: 0, mode: 0o755 };
    expect(privateChain([rootDir, { uid: 0, mode: 0o1777 }], mine)).toBe(true);
    expect(privateChain([rootDir, { uid: mine, mode: 0o755 }], mine)).toBe(true);
    for (const mode of [0o777, 0o775, 0o770]) {
      expect(privateChain([rootDir, { uid: mine, mode }], mine), mode.toString(8)).toBe(false);
      expect(privateChain([rootDir, { uid: mine, mode: mode | 0o1000 }], mine), mode.toString(8)).toBe(true);
    }
    expect(privateChain([rootDir, { uid: mine, mode: 0o700 }, { uid: mine, mode: 0o777 }], mine)).toBe(true);
    expect(privateChain([rootDir, { uid: 1001, mode: 0o755 }, { uid: mine, mode: 0o700 }], mine)).toBe(false);
    expect(privateChain([rootDir, { uid: mine, mode: 0o777 }, { uid: mine, mode: 0o700 }], mine)).toBe(false);
    const dir = root(), real = join(dir, "real");
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(real, join(dir, "link"));
    expect(privateFolder(join(dir, "link"))).toBe(real);
    expect(privateFolder(join(dir, "none"))).toBeNull();
  });

  it("accepts a direct socket or hash-named link in a private folder and rejects all else", () => {
    const dir = root();
    listen(join(dir, "own.sock"));
    expect(serverSocket(join(dir, "own.sock"))).toBe(true);
    const rendezvous = join(dir, "r");
    mkdirSync(rendezvous, { mode: 0o700 });
    const link = join(dir, "codex.sock");
    const target = join(rendezvous, createHash("sha256").update(link).digest("hex"));
    listen(target);
    symlinkSync(target, link);
    expect(serverSocket(link)).toBe(true);

    const open = join(dir, "open");
    mkdirSync(open, { mode: 0o700 });
    const elsewhere = join(dir, "elsewhere.sock"), misnamed = join(open, "someone-else");
    listen(misnamed); symlinkSync(misnamed, elsewhere);
    expect(serverSocket(elsewhere)).toBe(false);
    const shared = join(dir, "shared.sock"), sharedTarget = join(open, createHash("sha256").update(shared).digest("hex"));
    listen(sharedTarget); symlinkSync(sharedTarget, shared);
    chmodSync(open, 0o777);
    expect(serverSocket(shared)).toBe(false);
    writeFileSync(join(dir, "file.sock"), "");
    expect(serverSocket(join(dir, "file.sock"))).toBe(false);
    expect(serverSocket(join(dir, "none.sock"))).toBe(false);
  });
});

describe("the launcher", () => {
  it.each([
    ["starts the server on a socket, runs the TUI on it, then stops it", false],
    ["falls back to plain codex when the server does not come up", true],
  ] as const)("%s", async (_label, noSocket) => {
    const dir = root(), bin = join(dir, "bin"), log = join(dir, "codex.log"), folder = join(dir, "run");
    mkdirSync(bin); mkdirSync(folder, { mode: 0o700 });
    writeFileSync(join(bin, "stub.ts"), `
import { appendFileSync } from "node:fs";
const log = (l: string) => appendFileSync(${JSON.stringify(log)}, l + "\\n");
const args = process.argv.slice(2);
log(JSON.stringify(args));
if (args[0] === "app-server" && process.env.STUB_NO_SOCKET !== "1") {
  const s = Bun.listen({ unix: args[args.indexOf("--listen") + 1]!.slice("unix://".length), socket: { data() {} } });
  process.on("SIGTERM", () => { log("server stopped"); s.stop(true); process.exit(0); });
}`);
    writeFileSync(join(bin, "codex"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --no-env-file ${JSON.stringify(join(bin, "stub.ts"))} "$@"\n`, { mode: 0o755 });
    const program = join(folder, "launch");
    const args = ["--model", "m", "-c", "a=1", "--", "it's ok"];
    writeFileSync(program, launcherScript(folder, ["-c", "a=1"], args, args), { mode: 0o700 });
    const launcher = Bun.spawn([program], { env: { PATH: `${bin}:/usr/bin:/bin`, ...(noSocket ? { STUB_NO_SOCKET: "1" } : {}) }, stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
    expect(await launcher.exited).toBe(0);
    if (!noSocket) await lineIn(log, (l) => l === "server stopped");
    const runs = readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("[")).map((l) => JSON.parse(l) as string[]);
    const sock = `unix://${folder}/codex.sock`;
    expect(runs).toEqual([["app-server", "-c", "a=1", "--listen", sock], noSocket ? args : ["--remote", sock, ...args]]);
    expect(existsSync(folder)).toBe(false);
  });
});

describe("Ovis on the pane's Codex server", () => {
  type Message = Record<string, unknown>;

  function codexServer(program: string, version = "0.171.0", loaded: string[] = [], threads: Record<string, Message | (() => Message)> = {}) {
    const received: Message[] = [];
    const waiting: { match: (m: Message) => boolean; resolve: (m: Message) => void }[] = [];
    let client: ServerWebSocket<undefined> | null = null;
    const connected = Promise.withResolvers<void>(), closed = Promise.withResolvers<void>();
    const resumeErrors = new Set<string>(), resumed = new Map<string, Message>();
    const server: Server<undefined> = Bun.serve({
      unix: join(dirname(program), "codex.sock"),
      fetch: (req, bun) => (bun.upgrade(req) ? undefined : new Response("no", { status: 400 })),
      websocket: {
        open(s) { client = s; connected.resolve(); },
        close() { closed.resolve(); },
        message(s, data) {
          const m = JSON.parse(String(data)) as Message;
          received.push(m);
          for (const w of [...waiting]) if (w.match(m)) { waiting.splice(waiting.indexOf(w), 1); w.resolve(m); }
          const params = (m["params"] ?? {}) as Message;
          const reply = (body: Message) => s.send(JSON.stringify({ id: m["id"], ...body }));
          if (m["method"] === "initialize") reply({ result: { userAgent: `ovis/${version} (Ubuntu; x86_64) xterm (ovis; 0)` } });
          if (m["method"] === "thread/loaded/list") reply({ result: { data: loaded, nextCursor: null } });
          if (m["method"] === "thread/read") {
            const entry = threads[String(params["threadId"])];
            const val = typeof entry === "function" ? entry() : entry;
            reply(val === undefined ? { error: { code: -32600, message: "thread not loaded" } } : { result: val });
          }
          if (m["method"] === "thread/resume") {
            const refused = resumeErrors.delete(String(params["threadId"]));
            reply(refused ? { error: { code: -32600, message: "no rollout found" } } : { result: resumed.get(String(params["threadId"])) ?? {} });
          }
        },
      },
    });
    cleanups.push(() => server.stop(true));
    return {
      received, connected: connected.promise, closed: closed.promise,
      send: (m: Message) => client!.send(JSON.stringify(m)),
      next: (match: (m: Message) => boolean) => new Promise<Message>((resolve) => {
        const found = received.find(match);
        if (found) resolve(found); else waiting.push({ match, resolve });
      }),
      refuseResume: (id: string) => resumeErrors.add(id),
      resumeWith: (id: string, thread: Message, settings: Message = {}) => resumed.set(id, { ...settings, thread }),
      drop: () => client!.close(),
    };
  }

  function launched(version = "0.171.0", loaded: string[] = [], threads: Record<string, Message | (() => Message)> = {}) {
    const waiting: (() => void)[] = [], settling: (() => void)[] = [], failures: (string | null)[] = [];
    const hub = new ApprovalHub(join(root(), "h"), [], {
      onHeld: () => waiting.shift()?.(), onSettled: () => settling.shift()?.(),
      onTurn: (_p, _k, ev) => { if ("failed" in ev && ev.failed) failures.push(ev.prompt); },
    });
    const servers = new CodexServers(hub, { tmp: root() });
    cleanups.push(() => { servers.stop(); hub.stop(); });
    const program = servers.launch("w1:p1", ["--model", "m"], "0.171.0")!;
    const codex = codexServer(program, version, loaded, threads);
    return { hub, servers, codex, failures, program, held: () => new Promise<void>((r) => waiting.push(r)), settled: () => new Promise<void>((r) => settling.push(r)) };
  }

  const request = (codex: ReturnType<typeof codexServer>, method: string) => codex.next((m) => m["method"] === method);
  const statusEv = (threadId: string, type: "active" | "idle", activeFlags: string[] = []) =>
    ({ method: "thread/status/changed", params: { threadId, status: type === "active" ? { type, activeFlags } : { type } } });
  const idle = (codex: ReturnType<typeof codexServer>, id = "t1") => codex.send(statusEv(id, "idle"));

  async function running(codex: ReturnType<typeof codexServer>, id = "t1") {
    await request(codex, "thread/loaded/list");
    codex.send({ method: "thread/started", params: { thread: { id, parentThreadId: null, ephemeral: false } } });
    codex.send(statusEv(id, "active"));
    await codex.next((m) => m["method"] === "thread/resume" && (m["params"] as Message)["threadId"] === id);
  }

  let barriers = 0;
  async function read(codex: ReturnType<typeof codexServer>) {
    const id = `b${++barriers}`;
    codex.send({ method: "thread/started", params: { thread: { id, parentThreadId: "x", ephemeral: false } } });
    codex.send(statusEv(id, "active"));
    await codex.next((m) => m["method"] === "thread/resume" && (m["params"] as Message)["threadId"] === id);
  }

  it("subscribes to a thread as it runs, again where Codex refused it before its first turn, and to none twice", async () => {
    const { codex } = launched();
    await request(codex, "thread/loaded/list");
    codex.refuseResume("t1");
    codex.send(statusEv("t1", "active"));
    const first = await request(codex, "thread/resume");
    expect(first["params"]).toEqual({ threadId: "t1", excludeTurns: true });
    codex.send(statusEv("t1", "active", ["waitingOnApproval"]));
    await codex.next((m) => m["method"] === "thread/resume" && m !== first);
    codex.send(statusEv("t1", "active"));
    codex.send(statusEv("t2", "active"));
    await codex.next((m) => m["method"] === "thread/resume" && (m["params"] as Message)["threadId"] === "t2");
    expect(codex.received.filter((m) => m["method"] === "thread/resume").map((m) => (m["params"] as Message)["threadId"])).toEqual(["t1", "t1", "t2"]);
  });

  it.each([
    ["allow", "accept"],
    ["deny", "cancel"],
  ] as const)("holds an approval as its card and answers %s as %s", async (action, decision) => {
    const { hub, codex, held } = launched();
    await running(codex);
    const holding = held();
    codex.send(RECORDED);
    await holding;
    const [card] = hub.held("w1:p1");
    expect(card).toMatchObject({ kind: "codex", command: "ls -la", description: "Do you approve running ls -la in the workspace with escalated permissions?\nin /home/user/work" });
    expect(hub.settle("w1:p1", card!.id, action)).toBe(true);
    expect(await codex.next((m) => m["id"] === RECORDED.id && "result" in m)).toEqual({ id: RECORDED.id, result: { decision } });
  });

  it("releases a card the TUI answered first, and sends nothing for it", async () => {
    const { hub, codex, held } = launched();
    await running(codex);
    const holding = held();
    codex.send(RECORDED);
    await holding;
    const { id } = hub.held("w1:p1")[0]!;
    codex.send({ method: "serverRequest/resolved", params: { threadId: "t1", requestId: RECORDED.id } });
    codex.send(statusEv("t9", "active"));
    await codex.next((m) => m["method"] === "thread/resume" && (m["params"] as Message)["threadId"] === "t9");
    expect(hub.held("w1:p1")).toEqual([]);
    expect(hub.settle("w1:p1", id, "allow")).toBe(false);
    expect(codex.received.filter((m) => m["id"] === RECORDED.id)).toEqual([]);
  });

  it("answers no other request, and releases what it holds when the server goes", async () => {
    const { hub, codex, held, settled } = launched();
    await running(codex);
    codex.send({ id: 7, method: "item/tool/requestUserInput", params: { threadId: "t1", questions: [] } });
    const holding = held();
    codex.send(RECORDED);
    await holding;
    expect(hub.held("w1:p1")).toHaveLength(1);
    const released = settled();
    codex.drop();
    await released;
    expect(hub.held("w1:p1")).toEqual([]);
    expect(codex.received.filter((m) => m["id"] === 7 || m["id"] === RECORDED.id)).toEqual([]);
  });

  it("tells each turn's end as the server says it, its subagents' turns aside", async () => {
    const { codex } = launched();
    await running(codex);
    let subagents = 0;
    const subagentRuns = async () => {
      const id = `s${++subagents}`;
      codex.send({ method: "thread/started", params: { thread: { id, parentThreadId: "t1", ephemeral: false } } });
      codex.send(statusEv(id, "active"));
      codex.send({ method: "turn/completed", params: { threadId: id, turn: { id: `${id}u`, status: "completed", error: null } } });
      await codex.next((m) => m["method"] === "thread/resume" && (m["params"] as Message)["threadId"] === id);
    };
    expect(servedTurnEnd("w1:p1")).toBe("running");
    codex.send({ method: "turn/completed", params: { threadId: "t1", turn: { id: "u1", status: "failed", error: { message: "usage limit" } } } });
    await subagentRuns();
    expect(servedTurnEnd("w1:p1")).toBe("failed");
    codex.send({ method: "turn/started", params: { threadId: "t1", turn: { id: "u2" } } });
    await subagentRuns();
    expect(servedTurnEnd("w1:p1")).toBe("running");
    codex.send({ method: "turn/completed", params: { threadId: "t1", turn: { id: "u2", status: "completed", error: null } } });
    await subagentRuns();
    expect(servedTurnEnd("w1:p1")).toBe("answered");
  });

  it("reports a terminal usage limit on a resumed main thread whose turn started before attachment", async () => {
    const { codex, failures } = launched("0.171.0", ["t1"]);
    codex.resumeWith("t1", { id: "t1", parentThreadId: null, ephemeral: false, status: { type: "active", activeFlags: [] } });
    await request(codex, "thread/resume");
    await read(codex);
    expect(servedStatus("w1:p1")?.threadId).toBe("t1");
    codex.send({ method: "error", params: { threadId: "t1", turnId: "u1", willRetry: false, error: { message: "Usage limit reached", codexErrorInfo: "usageLimitExceeded" } } });
    await read(codex);
    expect(failures).toEqual(["u1"]);
  });

  it("tells a terminal usage-limit error before completion and tells the turn's failure only once", async () => {
    const { codex, failures } = launched();
    await running(codex);
    codex.send({ method: "turn/started", params: { threadId: "t1", turn: { id: "u1" } } });
    const error = { message: "Usage limit reached", codexErrorInfo: "usageLimitExceeded" };
    const notice = { error, threadId: "t1", turnId: "u1", willRetry: false };
    for (const params of [{ ...notice, willRetry: true }, { ...notice, threadId: "other" }, { ...notice, turnId: "old" }]) codex.send({ method: "error", params });
    await read(codex);
    expect(failures).toEqual([]);
    expect(servedTurnEnd("w1:p1")).toBe("running");
    codex.send({ method: "error", params: notice });
    await read(codex);
    expect(servedTurnEnd("w1:p1")).toBe("running");
    expect(failures).toEqual(["u1"]);
    const failedTurn = { status: "failed", items: [], error };
    codex.send({ method: "turn/completed", params: { threadId: "t1", turn: { ...failedTurn, id: "u1" } } });
    codex.send({ method: "turn/started", params: { threadId: "t1", turn: { id: "u2" } } });
    codex.send({ method: "turn/completed", params: { threadId: "t1", turn: { ...failedTurn, id: "u1" } } });
    codex.send({ method: "turn/completed", params: { threadId: "t1", turn: { ...failedTurn, id: "u2" } } });
    await read(codex);
    expect(failures).toEqual(["u1", "u2"]);
  });

  it("follows the pane's own thread as its server tells it, the side threads and a subagent's turn aside", async () => {
    const { codex } = launched();
    await request(codex, "thread/loaded/list");
    const subagentEnds = STATUS.findIndex((m) => m["method"] === "turn/completed" && (m["params"] as Message)["threadId"] !== MAIN);
    const asked = STATUS.findIndex((m) => m["method"] === "item/tool/requestUserInput");
    for (const m of STATUS.slice(0, asked + 1)) codex.send(m);
    await read(codex);
    expect(servedQuestions("w1:p1")).toMatchObject([{ key: "1", threadId: MAIN, questions: [{ id: "size", header: "Size", question: "Pick a size", isOther: true, isSecret: false, options: [{ label: "Small (Recommended)" }, { label: "Large" }] }] }]);
    for (const m of STATUS.slice(asked + 1, subagentEnds + 1)) codex.send(m);
    await read(codex);
    expect(servedQuestions("w1:p1")).toEqual([]);
    expect(servedTurnEnd("w1:p1")).toBe("running");
    expect(servedStatus("w1:p1")).toEqual({ threadId: MAIN, context: { used: 12_844, window: 475_000 }, model: null });
    for (const m of STATUS.slice(subagentEnds + 1)) codex.send(m);
    await read(codex);
    expect(servedTurnEnd("w1:p1")).toBe("answered");
    expect(servedStatus("w1:p1")).toEqual({ threadId: MAIN, context: { used: 12_955, window: 475_000 }, model: null });
  });

  it("forgets a thread's turn end, questions and figures when the pane runs another thread", async () => {
    const { codex } = launched();
    await running(codex);
    codex.send({ id: 4, method: "item/tool/requestUserInput", params: { threadId: "t1", turnId: "u1", itemId: "i", isBlocking: false, questions: [{ id: "q", header: "Q", question: "Which?", options: null }] } });
    codex.send({ method: "thread/tokenUsage/updated", params: { threadId: "t1", turnId: "u1", tokenUsage: { last: { totalTokens: 500 }, total: { totalTokens: 900 }, modelContextWindow: 1000 } } });
    codex.send({ method: "turn/completed", params: { threadId: "t1", turn: { id: "u1", status: "failed", error: null } } });
    await read(codex);
    expect(servedTurnEnd("w1:p1")).toBe("failed");
    expect(servedQuestions("w1:p1")).toHaveLength(1);
    codex.send({ method: "thread/started", params: { thread: { id: "t2", parentThreadId: null, ephemeral: false } } });
    await read(codex);
    expect([servedTurnEnd("w1:p1"), servedQuestions("w1:p1"), servedStatus("w1:p1")]).toEqual([null, [], { threadId: "t2", context: null, model: null }]);
    codex.send({ method: "turn/completed", params: { threadId: "t1", turn: { id: "u1", status: "completed", error: null } } });
    codex.send({ method: "thread/tokenUsage/updated", params: { threadId: "t1", turnId: "u1", tokenUsage: { last: { totalTokens: 600 }, total: { totalTokens: 900 }, modelContextWindow: 1000 } } });
    await read(codex);
    expect([servedTurnEnd("w1:p1"), servedStatus("w1:p1")?.context]).toEqual([null, null]);
  });

  it("takes no subagent's turn for the pane's own, also when it starts before the parent tells of it", async () => {
    const { codex } = launched();
    await running(codex);
    codex.send({ method: "turn/started", params: { threadId: "t1", turn: { id: "u1", rootTurnId: "u1" } } });
    codex.send({ method: "turn/started", params: { threadId: "s1", turn: { id: "v1", rootTurnId: "u1" } } });
    codex.send({ method: "turn/completed", params: { threadId: "s1", turn: { id: "v1", status: "completed", error: null } } });
    await read(codex);
    expect([servedTurnEnd("w1:p1"), servedStatus("w1:p1")?.threadId]).toEqual(["running", "t1"]);
  });

  it("takes, of the threads loaded as it connects, one that runs over an idle one", async () => {
    const { codex } = launched("0.171.0", ["a", "b"]);
    codex.resumeWith("a", { id: "a", parentThreadId: null, ephemeral: false, status: { type: "idle" } });
    codex.resumeWith("b", { id: "b", parentThreadId: null, ephemeral: false, status: { type: "active", activeFlags: [] } });
    await codex.next((m) => m["method"] === "thread/resume" && (m["params"] as Message)["threadId"] === "b");
    await read(codex);
    expect(servedStatus("w1:p1")?.threadId).toBe("b");
  });

  it("names the model Codex moved a turn to until the next turn, and forgets all with the server", async () => {
    const { codex } = launched();
    await running(codex);
    codex.send({ method: "turn/started", params: { threadId: "t1", turn: { id: "u1" } } });
    codex.send({ method: "model/rerouted", params: { threadId: "t1", turnId: "u1", fromModel: "m", toModel: "m-safe", reason: "highRiskCyberActivity" } });
    codex.send({ method: "model/rerouted", params: { threadId: "t2", turnId: "v1", fromModel: "m", toModel: "other", reason: "highRiskCyberActivity" } });
    codex.send({ id: 3, method: "item/tool/requestUserInput", params: { threadId: "t1", turnId: "u1", itemId: "i", isBlocking: true, questions: [{ id: "q", header: "Q", question: "Which?", options: null }] } });
    await read(codex);
    expect(servedStatus("w1:p1")).toEqual({ threadId: "t1", context: null, model: "m-safe" });
    expect(servedQuestions("w1:p1")).toHaveLength(1);
    codex.send({ method: "turn/started", params: { threadId: "t1", turn: { id: "u2" } } });
    codex.send({ method: "model/rerouted", params: { threadId: "t1", turnId: "u1", fromModel: "m", toModel: "m-safe", reason: "highRiskCyberActivity" } });
    await read(codex);
    expect(servedStatus("w1:p1")?.model).toBeNull();
    const told = new Promise<string>((r) => { const stop = onServedStatus((p) => { stop(); r(p); }); });
    codex.drop();
    expect(await told).toBe("w1:p1");
    expect(servedStatus("w1:p1")).toBeNull();
    expect(servedQuestions("w1:p1")).toEqual([]);
  });

  function chatRollouts() {
    const paneId = "w1:p1", dir = root();
    const spies = [
      spyOn(herdr, "sessionSnapshot").mockResolvedValue({
        protocol: 1, version: "test", workspaces: [], tabs: [], layouts: [], agents: [],
        panes: [{ pane_id: paneId, workspace_id: "w1", tab_id: "w1:t1", terminal_id: paneId, cwd: dir, agent: "codex", agent_status: "idle", revision: 0, focused: true }],
      }),
      spyOn(herdr, "paneProcessInfo").mockResolvedValue({ pane_id: paneId, foreground_processes: [] }),
    ];
    const transcript = spyOn(rollout, "codexTranscriptPath").mockResolvedValue(null);
    cleanups.push(() => { transcript.mockRestore(); for (const s of spies) s.mockRestore(); });
    const show = (threadId: string) => {
      const p = join(dir, `rollout-2026-11-26T00-00-00-${threadId}.jsonl`);
      writeFileSync(p, [{ type: "session_meta", payload: { id: threadId, cwd: dir } }, { type: "turn_context", payload: { model: "gpt-6.2-sol", effort: "low" } }].map((e) => JSON.stringify(e)).join("\n") + "\n");
      transcript.mockResolvedValue({ path: p, how: "inferred" });
    };
    return { paneId, dir, show, conversation: () => paneConversation(paneId, dir) };
  }

  it("refreshes chat model, effort and Plan mode from its own Codex thread without a rollout write", async () => {
    const { codex } = launched();
    const { paneId, dir, show, conversation } = chatRollouts();
    show(MAIN);
    let update = Promise.withResolvers<string>();
    const monitor = new ConversationMonitor((_, sig) => update.resolve(sig), dir);
    cleanups.push(() => monitor.stop());
    const settings = (threadId: string, effort: string | null, mode: "plan" | "default", model = "gpt-6.2-sol") => ({
      method: "thread/settings/updated",
      params: { threadId, threadSettings: {
        disabledPluginIds: [], cwd: dir, approvalPolicy: "on-request", approvalsReviewer: "user",
        sandboxPolicy: { type: "readOnly", networkAccess: false }, activePermissionProfile: null,
        model, modelProvider: "openai", serviceTier: null, effort, summary: null,
        collaborationMode: { mode, settings: { model, reasoning_effort: effort, developer_instructions: null } }, personality: null,
      } },
    });
    await running(codex, MAIN);
    monitor.watch(paneId);
    const beforeSignature = await update.promise;
    const before = await conversation();
    expect(before.metadata).toEqual({ model: "gpt-6.2-sol", reasoning_effort: "low" });
    update = Promise.withResolvers<string>();
    codex.send(settings(MAIN, "high", "plan", "gpt-6.2-astra"));
    codex.send(settings("another-thread", "medium", "default"));
    await read(codex);
    const planned = await conversation();
    expect(planned.metadata).toEqual({ model: "gpt-6.2-astra", reasoning_effort: "high", permission_mode: "plan" });
    expect(planned.version).not.toBe(before.version);
    expect(await update.promise).not.toBe(beforeSignature);
    codex.send({ method: "turn/started", params: { threadId: MAIN, turn: { id: "turn" } } });
    codex.send({ method: "model/rerouted", params: { threadId: MAIN, turnId: "turn", toModel: "rerouted" } });
    codex.send({ method: "turn/completed", params: { threadId: MAIN, turn: { status: "completed" } } });
    await read(codex);
    expect((await conversation()).metadata.model).toBe("rerouted");
    codex.send(settings(MAIN, null, "default"));
    await read(codex);
    expect((await conversation()).metadata).toEqual(before.metadata);
  });

  it("shows start settings, then picks up a greeting's unsent Plan change on the first successful resume", async () => {
    const { codex } = launched();
    const { paneId, show, conversation } = chatRollouts();
    const active = statusEv(MAIN, "active");
    await request(codex, "thread/loaded/list");
    codex.send({ method: "thread/started", params: { thread: { id: MAIN, parentThreadId: null, status: { type: "idle" }, model: "gpt-6.2-sol", reasoningEffort: "low" } } });
    await read(codex);
    expect(servedStatus(paneId)).toMatchObject({ settings: { model: "gpt-6.2-sol", effort: "low", plan: null } });
    codex.refuseResume(MAIN);
    codex.send(active);
    await read(codex);
    codex.resumeWith(MAIN, { id: MAIN, parentThreadId: null, status: { type: "active" } }, {
      model: "gpt-6.2-astra", reasoningEffort: "high",
      collaborationMode: { mode: "plan", settings: { model: "gpt-6.2-astra", reasoning_effort: "high", developer_instructions: null } },
    });
    show(MAIN);
    codex.send(active);
    await read(codex);
    expect((await conversation()).metadata).toEqual({ model: "gpt-6.2-astra", reasoning_effort: "high", permission_mode: "plan" });
  });

  it("follows the chat's verified idle resume without taking another loaded thread's settings", async () => {
    const other = "01a210a7-62bd-79a2-9c7b-0c09d625d337", loaded = [MAIN];
    const { codex } = launched("0.171.0", loaded);
    const { paneId, show, conversation } = chatRollouts();
    await running(codex, MAIN);
    show(MAIN);
    expect((await conversation()).metadata.reasoning_effort).toBe("low");
    loaded.push(other);
    codex.resumeWith(other, { id: other, parentThreadId: null, status: { type: "idle" } }, { model: "gpt-6.2-astra", reasoningEffort: "medium", collaborationMode: { mode: "default" } });
    idle(codex, other);
    await read(codex);
    expect(servedStatus(paneId)?.threadId).toBe(MAIN);
    const followed = Promise.withResolvers<void>();
    const stop = onServedStatus((p) => { if (p === paneId && servedStatus(p)?.threadId === other) followed.resolve(); });
    const timer = setTimeout(() => followed.reject(new Error("Ovis did not follow the verified idle rollout")), 1_000);
    try {
      show(other);
      await conversation();
      await followed.promise;
      codex.send({ method: "thread/settings/updated", params: { threadId: MAIN, threadSettings: { model: "other-model", effort: "high", collaborationMode: { mode: "plan" } } } });
      await read(codex);
      expect((await conversation()).metadata).toEqual({ model: "gpt-6.2-astra", reasoning_effort: "medium" });
    } finally { clearTimeout(timer); stop(); }
  });

  it.each(["other thread loaded during pane checks", "parent with a loaded subagent"])("checks the steer target at the write: %s", async (scenario) => {
    const loaded = ["t1"];
    const { codex, servers, program } = launched("0.171.0", loaded);
    await running(codex);
    codex.send({ method: "turn/started", params: { threadId: "t1", turn: { id: "turn" } } });
    if (scenario === "parent with a loaded subagent") { codex.send({ method: "thread/started", params: { thread: { id: "child", parentThreadId: "t1" } } }); loaded.push("child"); }
    await read(codex);
    const target = servers.steerTarget("w1:p1", ["codex", "--remote", `unix://${join(dirname(program), "codex.sock")}`])!;
    const result = target.send("message", crypto.randomUUID(), async () => { if (scenario === "other thread loaded during pane checks") loaded.push("t2"); }, () => {});
    const outcome = await Promise.race([result, request(codex, "turn/steer")]);
    if (scenario === "other thread loaded during pane checks") expect(outcome).toBe("changed");
    else {
      expect(outcome).toMatchObject({ method: "turn/steer" });
      codex.send({ id: (outcome as Message).id, result: { turnId: "turn" } });
      expect(await result).toBe("accepted");
    }
  });

  it.each(["matching reply", "wrong turn", "lost reply"])("attributes a Send now to its own turn/steer request: %s", async (reply) => {
    const { codex, servers, program } = launched("0.171.0", ["t1"]);
    await running(codex);
    codex.send({ method: "turn/started", params: { threadId: "t1", turn: { id: "turn" } } });
    await read(codex);
    expect(servers.steerTarget("w1:p1", ["codex"])).toBeNull();
    const target = servers.steerTarget("w1:p1", ["codex", "--remote", `unix://${join(dirname(program), "codex.sock")}`])!;
    const id = crypto.randomUUID();
    const result = target.send("repeat", id, async () => {}, () => {});
    const steer = await request(codex, "turn/steer");
    expect(steer.params).toEqual({ threadId: "t1", expectedTurnId: "turn", clientUserMessageId: id, input: [{ type: "text", text: "repeat", text_elements: [] }] });
    codex.send({ id: -1, result: { turnId: "turn" } });
    if (reply === "lost reply") codex.drop();
    else codex.send({ id: steer.id, result: { turnId: reply === "matching reply" ? "turn" : "other" } });
    expect(await result).toBe(reply === "matching reply" ? "accepted" : "unknown");
  });

  describe("a chat message as a new turn of the pane's own thread", () => {
    const TURN = JSON.parse(readFixture("codex-app-server-turn-start-0.171.0.json")) as
      { request: { threadId: string; clientUserMessageId: string; input: { text: string }[] }; response: Message };
    const ENDS = JSON.parse(readFixture("codex-app-server-turn-ends-0.171.0.json")) as
      Record<"interrupted" | "failed", { threadId: string; response: Message; told: Message[] }>;
    const THREAD = TURN.request.threadId, TURN_ID = String((TURN.response["turn"] as Message)["id"]);
    const threadObj = (status: string) => ({ id: THREAD, parentThreadId: null, ephemeral: false, status: { type: status, activeFlags: [] } });
    const begins = (turn: string) => ({ method: "turn/started", params: { threadId: THREAD, turn: { id: turn, rootTurnId: turn } } });
    const ends = (turn: string, status = "completed", threadId = THREAD) => ({ method: "turn/completed", params: { threadId, turn: { id: turn, status, error: null } } });

    async function atRest(loaded: string[] = [THREAD]) {
      const { codex, servers } = launched("0.171.0", loaded);
      await running(codex, loaded[0]);
      idle(codex, loaded[0]);
      await read(codex);
      return Object.assign(codex, { stop: () => servers.stop() });
    }
    async function fresh() {
      const { codex, servers } = launched("0.171.0", [THREAD]);
      codex.refuseResume(THREAD);
      await codex.next((m) => m["method"] === "thread/loaded/list");
      codex.send({ method: "thread/started", params: { thread: { id: THREAD, parentThreadId: null, ephemeral: false, status: { type: "idle" }, turns: [] } } });
      await read(codex);
      return Object.assign(codex, { stop: () => servers.stop() });
    }
    const send = (mayWrite = () => true) => servedTurn("w1:p1", THREAD, TURN.request.input[0]!.text, TURN.request.clientUserMessageId, mayWrite);
    async function taken(codex: ReturnType<typeof codexServer>) {
      const sent = send(), start = await request(codex, "turn/start");
      codex.send({ id: start["id"], result: TURN.response });
      const turn = await sent;
      if (typeof turn === "string" || turn.turn !== "started") throw new Error(`turn/start was not taken: ${JSON.stringify(turn)}`);
      return turn;
    }
    async function soFar(codex: ReturnType<typeof codexServer>, over: Promise<boolean>): Promise<boolean | "pending"> {
      let settled: boolean | "pending" = "pending";
      void over.then((told) => { settled = told; });
      await read(codex);
      return settled;
    }

    it("starts a turn as Codex took it, tracks its own turn/completed, and rejects a second turn while it runs", async () => {
      const codex = await atRest();
      const sent = send(), start = await request(codex, "turn/start");
      expect(start["params"]).toEqual(TURN.request);
      codex.send({ id: start["id"], result: TURN.response });
      const first = await sent;
      if (typeof first === "string") throw new Error(`not started: ${first}`);
      expect(first).toMatchObject({ turn: "started" });
      codex.send(ends("u0"));
      await read(codex);
      const second = await send();
      expect(second).toMatchObject({ turn: "running" });
      expect(codex.received.filter((m) => m["method"] === "turn/start")).toHaveLength(1);
      codex.send({ method: "turn/started", params: { threadId: THREAD, turn: { id: TURN_ID, rootTurnId: TURN_ID } } });
      codex.send({ method: "turn/started", params: { threadId: "sub", turn: { id: "v1", rootTurnId: TURN_ID } } });
      codex.send(ends("v1", "completed", "sub"));
      codex.send(ends("u0"));
      idle(codex, THREAD);
      expect(await soFar(codex, first.over)).toBe("pending");
      codex.send(ends(TURN_ID));
      expect(await Promise.all([first.over, typeof second === "string" ? null : second.over])).toEqual([true, true]);
    });

    it.each(["its idle status", "a first resume answered idle"])("starts a fresh idle thread's first turn and tells its end by %s", async (by) => {
      const codex = await fresh();
      expect(servedWaitsOnNone("w1:p1")).toBe(false);
      const turn = await taken(codex);
      if (by === "its idle status") codex.refuseResume(THREAD);
      else codex.resumeWith(THREAD, threadObj("idle"));
      const before = codex.received.length;
      codex.send(statusEv(THREAD, "active"));
      await codex.next((m) => m["method"] === "thread/resume" && (m["params"] as Message)["threadId"] === THREAD && codex.received.indexOf(m) >= before);
      if (by === "its idle status") { expect(await soFar(codex, turn.over)).toBe("pending"); idle(codex, THREAD); }
      expect(await soFar(codex, turn.over)).toBe(true);
    });

    it("handles fresh-thread error, late idle announcement, and unsent/unknown guards", async () => {
      const c1 = await fresh();
      const s1 = send(), req1 = await request(c1, "turn/start");
      c1.send({ id: req1["id"], error: { code: -32603, message: "internal error" } });
      expect(await s1).toBe("unknown");
      expect(await send()).toBe("unsent");
      expect(c1.received.filter((m) => m["method"] === "turn/start")).toHaveLength(1);
      c1.stop();

      const { codex: c2, servers: sv2 } = launched("0.171.0", [THREAD]);
      c2.resumeWith(THREAD, threadObj("active"));
      await c2.next((m) => m["method"] === "thread/resume");
      c2.send({ method: "turn/started", params: { threadId: THREAD, turn: { id: "u1" } } });
      c2.send({ method: "thread/started", params: { thread: { ...threadObj("idle"), turns: [] } } });
      await read(c2);
      expect(await send()).toMatchObject({ turn: "running" });
      expect(c2.received.some((m) => m["method"] === "turn/start")).toBe(false);
      sv2.stop();

      for (const scenario of ["another thread is loaded", "the sender may no longer write"] as const) {
        const c = await atRest(scenario === "another thread is loaded" ? [THREAD, "other"] : [THREAD]);
        if (scenario === "another thread is loaded") { c.send(begins("u1")); await read(c); }
        expect(await send(() => scenario !== "the sender may no longer write")).toBe("unsent");
        expect(c.received.some((m) => m["method"] === "turn/start")).toBe(false);
        c.stop();
      }
      for (const scenario of ["the connection ends", "Codex answers an error"] as const) {
        const c = await atRest(), sent = send(), start = await request(c, "turn/start");
        if (scenario === "the connection ends") c.drop();
        else c.send({ id: start["id"], error: { code: -32603, message: "internal error" } });
        expect(await sent).toBe("unknown");
        c.stop();
      }
    });

    it.each(["interrupted", "failed"] as const)("takes a turn that ended %s as ended by its own turn/completed", async (how) => {
      const { threadId, response, told } = ENDS[how], codex = await atRest([threadId]);
      const sent = servedTurn("w1:p1", threadId, "first", crypto.randomUUID(), () => true);
      codex.send({ id: (await request(codex, "turn/start"))["id"], result: response });
      const turn = await sent;
      if (typeof turn === "string") throw new Error(`not taken: ${turn}`);
      for (const message of told.slice(0, -1)) codex.send(message);
      expect(await soFar(codex, turn.over)).toBe("pending");
      codex.send(told.at(-1)!);
      expect(await turn.over).toBe(true);
    });

    it("handles early/missing/steered turn completions, drop/thread-switch, and TUI-started turns", async () => {
      for (const extra of [[ends(TURN_ID)], [ends(TURN_ID), begins("u9"), ends("u9")]]) {
        const c = await atRest(), sent = send(), start = await request(c, "turn/start");
        for (const m of extra) c.send(m);
        c.send({ id: start["id"], result: TURN.response });
        const turn = await sent;
        expect(turn).toMatchObject({ turn: "started" });
        expect(typeof turn === "string" ? null : await soFar(c, turn.over)).toBe(true);
        c.stop();
      }

      const cUnnamed = await atRest(), tUnnamed = await taken(cUnnamed);
      cUnnamed.send({ method: "turn/completed", params: { threadId: THREAD, turn: { status: "completed", error: null } } });
      expect(await soFar(cUnnamed, tUnnamed.over)).toBe(false);
      cUnnamed.stop();

      const cSuperseded = await atRest(), tSuperseded = await taken(cSuperseded);
      cSuperseded.send(begins("u9"));
      expect(await soFar(cSuperseded, tSuperseded.over)).toBe(true);
      cSuperseded.stop();

      const cSteered = await atRest(), sentSteered = send(), startSteered = await request(cSteered, "turn/start");
      cSteered.send(begins("uB"));
      cSteered.send({ id: startSteered["id"], result: { turn: { id: "uB", rootTurnId: "uB", status: "inProgress" } } });
      const tSteered = await sentSteered;
      if (typeof tSteered === "string") throw new Error(`not taken: ${tSteered}`);
      expect(tSteered.turn).toBe("started");
      expect(await soFar(cSteered, tSteered.over)).toBe("pending");
      cSteered.send(ends("uB"));
      expect(await tSteered.over).toBe(true);
      cSteered.stop();

      for (const drop of [true, false]) {
        const c = await atRest(), t = await taken(c);
        if (drop) c.drop();
        else c.send({ method: "thread/started", params: { thread: { id: "t2", parentThreadId: null, ephemeral: false } } });
        expect(await t.over).toBe(false);
        c.stop();
      }

      const { codex: cStatus, servers: svStatus } = launched("0.171.0", [MAIN]);
      await cStatus.next((m) => m["method"] === "thread/loaded/list");
      const completed = (own: boolean, from: number) => STATUS.findIndex((m, at) => at >= from && m["method"] === "turn/completed" && ((m["params"] as Message)["threadId"] === MAIN) === own);
      const subEnds = completed(false, STATUS.findIndex((m) => m["method"] === "turn/started")), mainEnds = completed(true, subEnds);
      for (const m of STATUS.slice(0, subEnds)) cStatus.send(m);
      await read(cStatus);
      const tui = await servedTurn("w1:p1", MAIN, "next", crypto.randomUUID(), () => true);
      if (typeof tui === "string") throw new Error(`no turn: ${tui}`);
      expect(tui.turn).toBe("running");
      expect(cStatus.received.some((m) => m["method"] === "turn/start")).toBe(false);
      for (const m of STATUS.slice(subEnds, mainEnds)) cStatus.send(m);
      expect(await soFar(cStatus, tui.over)).toBe("pending");
      cStatus.send(STATUS[mainEnds]!);
      expect(await tui.over).toBe(true);
      svStatus.stop();

      const { codex: cUnseen } = launched("0.171.0", [THREAD]);
      await running(cUnseen, THREAD);
      await read(cUnseen);
      const unseen = await send();
      if (typeof unseen === "string") throw new Error(`no turn: ${unseen}`);
      expect(unseen.turn).toBe("running");
      expect(await soFar(cUnseen, unseen.over)).toBe("pending");
      idle(cUnseen, THREAD);
      expect(await unseen.over).toBe(true);
    });
  });

  describe("the conversation its own server holds for the TUI", () => {
    const RECORDING = readFixture("codex-app-server-conversations-0.171.0.json");
    const FIRST = "01a2196f-48d2-7353-b50a-04524b6d1886", NEW = "01a2196f-f948-7c51-9c2d-9790944fe6d6";
    const LONG_ANSWER = "The first conversation explains how the launcher keeps its app server beside the terminal it serves.";
    const RESUMED_FIRST = `>_ OpenAI Codex (v0.171.0)\n\n\u203a Explain it\n\n\u2022 ${LONG_ANSWER}\n\n\u203a Ask Codex to do anything`;

    function pane(at: "afterFirstAnswer" | "afterNew", screen: string, reads?: (recorded: { read: Record<string, Message> }, loaded: string[]) => Record<string, Message | (() => Message)>) {
      const home = join(root(), "codex");
      const recorded = JSON.parse(RECORDING.replaceAll("<codex-home>", home).replaceAll("<cwd>", dirname(home))) as
        { loaded: Record<"afterFirstAnswer" | "afterNew", { data: string[] }>; read: Record<string, Message>; rollout: Message[] };
      const first = String(((recorded.read[FIRST]!)["thread"] as Message)["path"]);
      mkdirSync(dirname(first), { recursive: true });
      writeFileSync(first, recorded.rollout.map((e) => JSON.stringify(e)).join("\n") + "\n");
      const loaded = [...recorded.loaded[at].data];
      const { codex, program } = launched("0.171.0", loaded, reads?.(recorded, loaded) ?? recorded.read);
      const tui = { pid: 2147483647, name: "codex", argv: ["/usr/bin/codex", "--remote", `unix://${join(dirname(program), "codex.sock")}`] };
      const spies = [
        spyOn(herdr, "agentGet").mockResolvedValue({ pane_id: "w1:p1", agent: "codex", cwd: dirname(home) } as Awaited<ReturnType<typeof herdr.agentGet>>),
        spyOn(herdr, "paneProcessInfo").mockResolvedValue({ pane_id: "w1:p1", foreground_processes: [tui] }),
        spyOn(herdr, "paneRead").mockResolvedValue({ text: screen } as Awaited<ReturnType<typeof herdr.paneRead>>),
      ];
      cleanups.push(() => { for (const s of spies) s.mockRestore(); });
      const proofs = new Map<string, string>();
      const lookup = async () => { await request(codex, "thread/resume"); return rollout.codexTranscriptPath("w1:p1", dirname(home), home, undefined, false, false, proofs); };
      return { first, next: String(((recorded.read[NEW]!)["thread"] as Message)["path"]), home, proofs, lookup, codex, recorded };
    }

    const said = (p: string, id: string, answer: string, asked = "Explain it") => writeFileSync(p, [
      { type: "session_meta", payload: { id, cwd: dirname(dirname(p)), originator: "codex-tui", cli_version: "0.171.0", source: "vscode" } },
      { type: "event_msg", payload: { type: "user_message", message: asked } },
      { type: "event_msg", payload: { type: "agent_message", message: answer } },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n", { flag: "a" });

    it("reads the one it holds, with no screen or folder evidence, and proves its file", async () => {
      const { first, home, proofs, lookup } = pane("afterFirstAnswer", "\u203a Ask Codex to do anything");
      expect(await lookup()).toEqual({ path: first, how: "served" });
      const file = statSync(first, { bigint: true });
      expect(proofs.get(first)).toBe(`${file.dev}:${file.ino}`);
      expect(await rollout.codexOpenRollout("w1:p1", null, home)).toBe(first);
    });

    it("after a /new and a /resume of the first, tells the TUI's among the server's own by the screen", async () => {
      const { first, next, lookup } = pane("afterNew", RESUMED_FIRST);
      said(first, FIRST, LONG_ANSWER);
      said(next, NEW, "The second conversation answers something else entirely, about a thread that was started anew.");
      expect(await lookup()).toEqual({ path: first, how: "inferred" });
    });

    it("after a /new, tells the new one by short answers the screen shows under their prompts", async () => {
      const { next, lookup } = pane("afterNew", ">_ OpenAI Codex (v0.171.0)\n\n\u203a What colour is the sky?\n\n\u2022 The sky is usually a clear bright blue by day.\n\n\u203a And at sunset?\n\n\u2022 At sunset it turns orange, pink and deep red.\n\n\u203a Ask Codex to do anything");
      said(next, NEW, "The sky is usually a clear bright blue by day.", "What colour is the sky?");
      writeFileSync(next, [{ type: "event_msg", payload: { type: "user_message", message: "And at sunset?" } }, { type: "event_msg", payload: { type: "agent_message", message: "At sunset it turns orange, pink and deep red." } }].map((e) => JSON.stringify(e)).join("\n") + "\n", { flag: "a" });
      expect(await lookup()).toEqual({ path: next, how: "inferred" });
    });

    it("takes none for a forked answer, a mid-read /new, a symlinked rollout, or an unwritten /new", async () => {
      const replies = Array.from({ length: 8 }, (_, i) => `ok ${i}`);
      const fork = pane("afterNew", `>_ OpenAI Codex (v0.171.0)\n\n\u203a Explain it\n\n\u2022 ${LONG_ANSWER}\n\n${replies.map((r) => `\u203a Again\n\n\u2022 ${r}\n\n`).join("")}\u203a Ask Codex to do anything`);
      said(fork.first, FIRST, LONG_ANSWER); said(fork.next, NEW, LONG_ANSWER);
      for (const r of replies) said(fork.next, NEW, r, "Again");
      expect(await fork.lookup()).toBeNull();

      const midNew = pane("afterFirstAnswer", "\u203a Ask Codex to do anything", (rec, loaded) => ({
        ...rec.read, [FIRST]: () => { if (!loaded.includes(NEW)) loaded.push(NEW); return rec.read[FIRST]!; },
      }));
      expect(await midNew.lookup()).toBeNull();

      const linked = pane("afterFirstAnswer", "\u203a Ask Codex to do anything");
      const other = join(dirname(linked.first), "rollout-2026-11-27T05-00-00-01a21970-0000-7000-8000-000000000000.jsonl");
      rmSync(linked.first);
      said(other, "01a21970-0000-7000-8000-000000000000", "Another conversation entirely.");
      symlinkSync(other, linked.first);
      expect(await linked.lookup()).toBeNull();
      expect(linked.recorded.read[FIRST]).toBeDefined();

      const unwritten = pane("afterNew", `>_ OpenAI Codex (v0.171.0)\n\n\u203a Explain it\n\n\u2022 ${LONG_ANSWER}\n\n  Worked for 2s\n\n>_ OpenAI Codex (v0.171.0)\n\n\u203a Ask Codex to do anything`);
      said(unwritten.first, FIRST, LONG_ANSWER);
      expect(await unwritten.lookup()).toBeNull();
      expect(unwritten.codex.received.some((m) => m["method"] === "thread/read" && (m["params"] as Message)["threadId"] === NEW)).toBe(true);
    });

    it.each(["active turn", "too long", "loaded mid-read"] as const)("among several, takes none when %s", async (mode) => {
      let reads = 0;
      const p = pane("afterNew", RESUMED_FIRST, mode === "too long" ? undefined : (rec, loaded) => mode === "active turn"
        ? { ...rec.read, [NEW]: { thread: { ...(rec.read[NEW]!["thread"] as Message), status: { type: "active", activeFlags: [] } } } }
        : { ...rec.read, [FIRST]: () => { if (++reads === 2 && !loaded.includes("01a21970-0000-7000-8000-000000000001")) loaded.push("01a21970-0000-7000-8000-000000000001"); return rec.read[FIRST]!; } });
      said(p.first, FIRST, LONG_ANSWER);
      said(p.next, NEW, "The second conversation answers something else entirely, about a thread that was started anew.");
      if (mode === "too long") writeFileSync(p.next, JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "x".repeat(1024 * 1024) } }) + "\n", { flag: "a" });
      expect(await p.lookup()).toBeNull();
      if (mode === "loaded mid-read") expect(reads).toBeGreaterThanOrEqual(2);
    });
  });

  async function readyForPlan(loaded: string[] = ["t1"], model = "m", extraSettings: Message = {}) {
    const { codex } = launched("0.171.0", loaded);
    await running(codex);
    codex.send({ method: "thread/settings/updated", params: { threadId: "t1", threadSettings: { model, ...extraSettings } } });
    idle(codex);
    await read(codex);
    return codex;
  }

  it.each([
    ["Plan's own effort and updated model", "gpt-6.2-astra", { effort: "low" }, {}, "gpt-6.2-sol", "medium"],
    ["Plan's effort from Codex config", "m", {}, { plan_mode_reasoning_effort: "high" }, "m", "high"],
  ] as const)("runs a bare /plan with %s", async (_label, initialModel, extraSettings, configObj, expectedModel, expectedEffort) => {
    const codex = await readyForPlan(["t1"], initialModel, extraSettings);
    const sent = servedPlan("w1:p1", "t1", () => true);
    const modes = await request(codex, "collaborationMode/list"), config = await request(codex, "config/read");
    if (expectedModel !== initialModel) {
      codex.send({ method: "thread/settings/updated", params: { threadId: "t1", threadSettings: { model: expectedModel } } });
      await read(codex);
    }
    codex.send({ id: modes["id"], result: { data: [{ name: "Plan", mode: "plan", model: null, reasoning_effort: "medium" }, { name: "Default", mode: "default", model: null, reasoning_effort: null }] } });
    codex.send({ id: config["id"], result: { config: configObj } });
    const update = await request(codex, "thread/settings/update");
    expect(update["params"]).toEqual({ threadId: "t1", collaborationMode: { mode: "plan", settings: { model: expectedModel, reasoning_effort: expectedEffort, developer_instructions: null } } });
    codex.send({ id: update["id"], result: {} });
    expect(await sent).toBe("applied");
  });

  it("sends no /plan while active, for wrong thread/pane, or when revoked", async () => {
    const { codex } = launched("0.171.0", ["t1"]);
    await running(codex);
    codex.send({ method: "thread/settings/updated", params: { threadId: "t1", threadSettings: { model: "m" } } });
    await read(codex);
    expect(await servedPlan("w1:p1", "t1", () => true)).toBe("unsent");
    idle(codex);
    await read(codex);
    expect(await servedPlan("w1:p1", "t2", () => true)).toBe("unsent");
    expect(await servedPlan("w9:p9", "t1", () => true)).toBe("unsent");
    const revoked = servedPlan("w1:p1", "t1", () => false);
    codex.send({ id: (await request(codex, "collaborationMode/list"))["id"], result: { data: [{ name: "Plan", mode: "plan", reasoning_effort: "medium" }] } });
    codex.send({ id: (await request(codex, "config/read"))["id"], result: { config: {} } });
    expect(await revoked).toBe("unsent");
    codex.send({ method: "turn/started", params: { threadId: "t1", turn: { id: "u1" } } });
    await read(codex);
    expect(await servedPlan("w1:p1", "t1", () => true)).toBe("unsent");
    expect(codex.received.filter((m) => m["method"] === "thread/settings/update")).toEqual([]);
    expect(servesCommands("w1:p1")).toBe(true);
    expect(servesCommands("w9:p9")).toBe(false);
  });

  it.each([
    ["Codex's config cannot be read", ["t1"], { error: { code: -32603, message: "unreadable" } }],
    ["another thread is loaded", ["t1", "t9"], { result: { config: {} } }],
  ] as [string, string[], Message][])("sends no /plan when %s", async (_label, loaded, configReply) => {
    const codex = await readyForPlan(loaded);
    const sent = servedPlan("w1:p1", "t1", () => true);
    codex.send({ id: (await request(codex, "collaborationMode/list"))["id"], result: { data: [{ name: "Plan", mode: "plan", reasoning_effort: "medium" }] } });
    codex.send({ id: (await request(codex, "config/read"))["id"], ...configReply });
    expect(await sent).toBe("unsent");
    expect(codex.received.filter((m) => m["method"] === "thread/settings/update")).toEqual([]);
  });

  it("calls a /plan whose server went before it answered unknown, and one it refused unsent", async () => {
    const codex = await readyForPlan();
    const answered = new Set<Message>();
    const answerLookups = async () => {
      codex.send({ id: (await codex.next((m) => m["method"] === "collaborationMode/list" && !answered.has(m)))["id"], result: { data: [{ name: "Plan", mode: "plan", reasoning_effort: "medium" }] } });
      codex.send({ id: (await codex.next((m) => m["method"] === "config/read" && !answered.has(m)))["id"], result: { config: {} } });
      for (const m of codex.received) if (m["method"] === "collaborationMode/list" || m["method"] === "config/read") answered.add(m);
    };
    const refused = servedPlan("w1:p1", "t1", () => true);
    await answerLookups();
    const first = await request(codex, "thread/settings/update");
    codex.send({ id: first["id"], error: { code: -32600, message: "no" } });
    expect(await refused).toBe("unsent");
    const dropped = servedPlan("w1:p1", "t1", () => true);
    await answerLookups();
    await codex.next((m) => m["method"] === "thread/settings/update" && m !== first);
    codex.drop();
    expect(await dropped).toBe("unknown");
  });

  const MODELS = { data: [
    { id: "gpt-6.2-sol", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", hidden: false, defaultReasoningEffort: "low", supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"].map((reasoningEffort) => ({ reasoningEffort, description: "" })) },
    { id: "gpt-5.5", model: "gpt-5.5", displayName: "GPT-5.5", hidden: false, defaultReasoningEffort: "medium", supportedReasoningEfforts: ["low", "medium", "high", "xhigh"].map((reasoningEffort) => ({ reasoningEffort, description: "" })) },
    { id: "codex-auto-review", model: "codex-auto-review", displayName: "Auto review", hidden: true, defaultReasoningEffort: "low", supportedReasoningEfforts: [] },
  ], nextCursor: null };

  it("lists non-hidden models once per connection and applies/reads back model changes (including pre-turn and refusal)", async () => {
    const { codex: cList, servers: svList } = launched("0.171.0", ["t1"]);
    await running(cList);
    cList.send({ method: "thread/settings/updated", params: { threadId: "t1", threadSettings: { model: "gpt-5.5", effort: "high" } } });
    await read(cList);
    const listed = servedModels("w1:p1");
    cList.send({ id: (await request(cList, "model/list"))["id"], result: MODELS });
    expect(await listed).toEqual({
      via: "codex", models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol" }, { id: "gpt-5.5", label: "GPT-5.5" }],
      efforts: [{ id: "low", label: "low" }, { id: "medium", label: "medium", default: true }, { id: "high", label: "high" }, { id: "xhigh", label: "xhigh" }],
      current: { model: "gpt-5.5", effort: "high" },
    });
    await servedModels("w1:p1");
    expect(cList.received.filter((m) => m["method"] === "model/list")).toHaveLength(1);
    svList.stop();

    const t1 = { id: "t1", parentThreadId: null, ephemeral: false, model: "gpt-6.2-sol", reasoningEffort: "low" };
    const { codex, servers: sv1 } = launched("0.171.0", ["t1"], { t1: () => ({ thread: t1 }) });
    await running(codex);
    codex.send({ method: "thread/settings/updated", params: { threadId: "t1", threadSettings: { model: "gpt-6.2-sol", effort: "low" } } });
    idle(codex);
    await read(codex);
    const changed = servedModelChange("w1:p1", "t1", { model: "gpt-5.5" }), upd = await request(codex, "thread/settings/update");
    expect(upd["params"]).toEqual({ threadId: "t1", model: "gpt-5.5" });
    Object.assign(t1, { model: "gpt-5.5", reasoningEffort: "medium" });
    codex.send({ id: upd["id"], result: {} });
    expect(await changed).toBe("applied");
    expect(servedStatus("w1:p1")?.settings).toMatchObject({ model: "gpt-5.5", effort: "medium" });
    const refused = servedModelChange("w1:p1", "t1", { effort: "bogus" });
    codex.send({ id: (await codex.next((m) => m["method"] === "thread/settings/update" && m !== upd))["id"], error: { code: -32600, message: "unknown variant" } });
    expect(await refused).toBe("refused");
    sv1.stop();

    const pre = { id: "t1", parentThreadId: null, ephemeral: false, status: { type: "idle" }, model: "gpt-6.2-astra", reasoningEffort: "low" };
    const { codex: cPre, servers: svPre } = launched("0.171.0", ["t1"], { t1: () => ({ thread: pre }) });
    await cPre.next((m) => m["method"] === "thread/loaded/list");
    cPre.refuseResume("t1");
    cPre.send({ method: "thread/started", params: { thread: pre } });
    await read(cPre);
    const lPre = servedModels("w1:p1");
    cPre.send({ id: (await request(cPre, "model/list"))["id"], result: MODELS });
    expect((await lPre)?.current).toEqual({ model: "gpt-6.2-astra", effort: "low" });
    for (const [change, settings] of [[{ effort: "medium" }, { reasoningEffort: "medium" }], [{ model: "gpt-6.2-sol" }, { model: "gpt-6.2-sol" }]] as const) {
      const ch = servedModelChange("w1:p1", "t1", change);
      const u = await cPre.next((m) => m["method"] === "thread/settings/update" && JSON.stringify(m["params"]) === JSON.stringify({ threadId: "t1", ...change }));
      Object.assign(pre, settings);
      cPre.send({ id: u["id"], result: {} });
      expect(await ch).toBe("applied");
    }
    expect((await servedModels("w1:p1"))?.current).toEqual({ model: "gpt-6.2-sol", effort: "medium" });
    expect(servedStatus("w1:p1")?.settings).toMatchObject({ model: "gpt-6.2-sol", effort: "medium" });
    svPre.stop();

    const other = launched("0.171.0", ["t1", "t9"]);
    await running(other.codex);
    expect(await servedModelChange("w1:p1", "t1", { effort: "high" })).toBe("unsent");
    expect(await servedModelChange("w1:p1", "t2", { effort: "high" })).toBe("unsent");
    expect(other.codex.received.filter((m) => m["method"] === "thread/settings/update")).toEqual([]);
  });

  it("leaves a server of a version not measured to the TUI and the screen", async () => {
    const warned = spyOn(console, "warn").mockImplementation(() => {});
    cleanups.push(() => warned.mockRestore());
    const version = `0.174.${randomInt(1_000, 1_000_000)}`;
    const { hub, codex } = launched(version);
    await codex.connected;
    await codex.closed;
    expect(codex.received.map((m) => m["method"])).toEqual(["initialize"]);
    expect(warned.mock.calls.some(([line]) => String(line).includes(`Codex ${version} is outside`))).toBeTrue();
    expect(hub.held("w1:p1")).toEqual([]);
    expect(servedTurnEnd("w1:p1")).toBeNull();
  });
});
