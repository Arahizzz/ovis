import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HC_METHODS } from "../../scripts/hc-types.ts";
import { corePids, stopTestCores } from "../../scripts/test-hc.ts";
import { herdrRpc, paneMoveBeside, paneMoveToNewTab, paneRead, paneSendText, ping, sessionSnapshot, tabRename, workspaceClose, workspaceCreate, workspaceRename } from "../herdr/client.ts";
import { withEnv } from "../server-test-helpers.ts";
import { startHerdrCoreAdapter } from "./adapter.ts";
import { CoreAttachSession, PAINT_END } from "./attach-session.ts";
import { HcConnection, type HcTransport } from "./connection.ts";
import { listHcMachines } from "./machine-bridge.ts";
import { MachineScopedConnection } from "./machine-scope.ts";
import { shellCommandLine, startShellAgent } from "../shell-agent.ts";
import { buildSnapshot } from "./snapshot.ts";
import type { HerdrPane } from "../../shared/protocol.ts";

/** The hc client against a real hc in an isolated core of its own (session, state, config, runtime). */
const bin = process.env["OVIS_TEST_HC_BIN"];
const WAIT_MS = 5000, TEST_MS = 30_000;

const olderThan = (a: string, b: string): boolean => {
  const [l, r] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if (l![i] !== r![i]) return (l![i] ?? 0) < (r![i] ?? 0);
  return false;
};

const nonHcEnv = (): Record<string, string> =>
  Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => !e[0].startsWith("HC_") && e[1] !== undefined));

function isolatedCoreEnv(baseDir: string, session: string, extra: Record<string, string> = {}): Record<string, string> {
  for (const sub of ["state", "config", "run"]) mkdirSync(join(baseDir, sub), { recursive: true, mode: 0o700 });
  return {
    ...nonHcEnv(), ...extra, HC_SESSION: session,
    XDG_STATE_HOME: join(baseDir, "state"), XDG_CONFIG_HOME: join(baseDir, "config"),
    XDG_RUNTIME_DIR: join(baseDir, "run"), HC_SOCKET: join(baseDir, "run", "hc.sock"),
  };
}

const connectTransport = (coreEnv: Record<string, string>) => (): HcTransport => {
  const child = Bun.spawn([bin!, "connect"], { env: coreEnv, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  return { readable: child.stdout, write: (b) => { child.stdin.write(b); void child.stdin.flush(); }, exited: child.exited, kill: () => child.kill() };
};

type HcEvent = { type: string; terminal?: string; data?: Record<string, unknown> };
const statusOf = (e: HcEvent) => e.data?.["status"] as { state?: string; kind?: string } | null | undefined;

describe.skipIf(!bin)("hc client against a real hc", () => {
  let dir = "", env: Record<string, string> | null = null, pids: number[] = [], hc: HcConnection;
  const waiters = new Set<{ check: () => boolean; resolve: () => void }>();
  const wake = () => { for (const w of [...waiters]) if (w.check()) { waiters.delete(w); w.resolve(); } };
  const until = (label: string, check: () => boolean): Promise<void> => {
    if (check()) return Promise.resolve();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const w = { check, resolve: () => { clearTimeout(timer); resolve(); } };
    const timer = setTimeout(() => { waiters.delete(w); reject(new Error(`no ${label} within ${WAIT_MS}ms`)); }, WAIT_MS);
    waiters.add(w);
    return promise;
  };
  const hasEvent = (events: HcEvent[], type: string, terminal: string, pred?: (e: HcEvent) => boolean) =>
    events.some((e) => e.type === type && e.terminal === terminal && (!pred || pred(e)));

  async function subscribeEvents() {
    const events: HcEvent[] = [];
    let pending = "";
    const sub = await hc.open("events.subscribe", {}, {
      onData: (payload) => {
        pending += new TextDecoder().decode(payload);
        for (let at = pending.indexOf("\n"); at !== -1; at = pending.indexOf("\n")) {
          const msg = JSON.parse(pending.slice(0, at)) as { method: string; params: HcEvent };
          pending = pending.slice(at + 1);
          if (msg.method === "event") events.push(msg.params);
        }
        wake();
      },
      onClose: () => {},
    });
    return { events, close: () => sub.channel.close() };
  }

  async function killAndRemove(address: string, events: HcEvent[], waitRemoved = false) {
    await hc.call("terminal.kill", { terminal: address });
    await until(`${address} finished`, () => hasEvent(events, "finished", address));
    await hc.call("terminal.rm", { terminal: address });
    if (waitRemoved) await until("removed", () => hasEvent(events, "removed", address));
  }

  function openSession(terminal: string, onPaintEnd?: (screen: string) => void) {
    let screen = "";
    const exit = Promise.withResolvers<number | null>();
    const session = new CoreAttachSession({
      hc, terminal, cols: 80, rows: 24,
      onData: (data) => { screen += data; wake(); },
      onPaintEnd: () => { onPaintEnd?.(screen); wake(); },
      onExit: (code) => exit.resolve(code),
    });
    return { session, exit: exit.promise, screen: () => screen };
  }

  async function withAdapter<T>(sockName: string, fn: (socket: string) => Promise<T>): Promise<T> {
    const socket = join(dir, sockName), adapter = await startHerdrCoreAdapter(hc, socket);
    try { return await fn(socket); } finally { adapter.stop(); }
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "ovis-hc-live-"));
    const isolated = isolatedCoreEnv(dir, `ovis-test-${process.pid}`);
    env = isolated;
    const started = Bun.spawn([bin!, "server", "start"], { env: isolated, stdout: "ignore", stderr: "pipe" });
    expect({ exit: await started.exited, stderr: await new Response(started.stderr).text() }).toMatchObject({ exit: 0 });
    pids = await corePids(bin!, isolated);
    hc = new HcConnection(connectTransport(isolated));
  }, TEST_MS);

  afterAll(async () => {
    hc?.close();
    const stopped = bin && env ? await stopTestCores(bin, [{ env, pids }], WAIT_MS) : { stopped: [], killed: [], unproven: [], socketsLeft: [] };
    if (dir) rmSync(dir, { recursive: true, force: true });
    expect(stopped).toEqual({ stopped: bin && env ? [0] : [], killed: [], unproven: [], socketsLeft: [] });
  }, TEST_MS);

  it("publishes the schema hc-api.generated.ts was made from, or what the types rely on in an older hc", async () => {
    const proc = Bun.spawn([bin!, "schema"], { env: env!, stdout: "pipe", stderr: "ignore" });
    const schema = JSON.parse(await new Response(proc.stdout).text()) as { info: { version: string }; methods: { name: string }[] };
    expect(await proc.exited).toBe(0);
    const stored = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "scripts", "hc-schema.json"), "utf8")) as typeof schema;
    const hello = await hc.hello();
    expect([hello.version, stored.info.version].filter((v) => !/^\d+\.\d+\.\d+$/.test(v)), "a release of hc names itself major.minor.patch: name a release in OVIS_TEST_HC_BIN").toEqual([]);
    if (!olderThan(hello.version, stored.info.version)) expect(schema).toEqual(stored);
    else {
      expect(schema.methods.map((m) => m.name)).toEqual(expect.arrayContaining([...HC_METHODS]));
      expect(hello.methods).toEqual(expect.arrayContaining([...HC_METHODS]));
      expect(hello.features).toEqual(expect.arrayContaining(["framed", "attach", "events", "resize_notifications"]));
    }
  }, TEST_MS);

  it("speaks generation 1 in framed mode", async () => {
    const hello = await hc.hello();
    expect(hello.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(hello.core.id).not.toBe("");
  }, TEST_MS);

  it("attaches, resizes, types, and hears the program's OSC 7501 status as events", async () => {
    const { events, close } = await subscribeEvents();
    const report = (state: string) => `printf '\\033]7501;state=${state}:app=ovis-test\\033\\\\'`;
    const record = await hc.call("terminal.run", { argv: ["bash", "-c", `stty -echo; while IFS= read -r line; do case "$line" in w) ${report("working")};; d) ${report("done")};; esac; echo "got:$line"; done`] });
    let screen = "";
    const attach = await hc.open("terminal.attach", { terminal: record.address, cols: 80, rows: 24 }, { onData: (p) => { screen += new TextDecoder().decode(p); wake(); }, onClose: () => {} });
    await until("first paint", () => screen.length > 0);
    const attached = await hc.call("terminal.get", { terminal: record.address });
    expect([attached.cols, attached.rows]).toEqual([80, 24]);
    attach.channel.resize(100, 30);
    await until("resize", () => hasEvent(events, "size", record.address, (e) => e.data?.["cols"] === 100));
    const resized = await hc.call("terminal.get", { terminal: record.address });
    expect([resized.cols, resized.rows]).toEqual([100, 30]);
    attach.channel.write("w\r");
    await until("working", () => hasEvent(events, "status", record.address, (e) => statusOf(e)?.state === "working"));
    attach.channel.write("d\r");
    await until("done", () => hasEvent(events, "status", record.address, (e) => statusOf(e)?.state === "done"));
    await until("echo", () => screen.includes("got:d"));
    await attach.channel.close();
    await killAndRemove(record.address, events, true);
    await close();
  }, TEST_MS);

  it("gets a reply the viewer's terminal made itself to the program, whether or not hc confirms automatic input", async () => {
    const hello = await hc.hello();
    const record = await hc.call("terminal.run", { argv: ["bash", "-c", 'stty -echo; IFS= read -r line; echo "got:$line"; exit 3'] });
    const { session, exit, screen } = openSession(record.address);
    await until("first paint", () => screen().length > 0);
    session.write("auto\r", true);
    expect([await exit, screen().includes("got:auto")]).toEqual([3, true]);
    console.info(`hc ${hello.version} automatic_input: ${hello.features.includes("automatic_input")}`);
    await hc.call("terminal.rm", { terminal: record.address });
  }, TEST_MS);

  it("streams a terminal through CoreAttachSession: typing, a resize, and the program's exit code", async () => {
    const record = await hc.call("terminal.run", { argv: ["bash", "-c", 'stty -echo; IFS= read -r line; echo "got:$line"; exit 7'] });
    let sizes = "", painted: string | null = null;
    const events = await hc.open("events.subscribe", { terminal: record.address }, { onData: (p) => { sizes += new TextDecoder().decode(p); wake(); }, onClose: () => {} });
    const { session, exit, screen } = openSession(record.address, (s) => { painted = s; });
    await until("first paint", () => painted !== null);
    expect(painted!.split(PAINT_END)).toHaveLength(2);
    expect(painted!).toMatch(/\x1b\[\?9001[hl]/);
    session.resize(90, 20);
    await until("resize", () => sizes.includes('"cols":90'));
    const sized = await hc.call("terminal.get", { terminal: record.address });
    expect([sized.cols, sized.rows]).toEqual([90, 20]);
    session.write("hi\r");
    expect([await exit, screen().includes("got:hi")]).toEqual([7, true]);
    events.channel.close();
    await hc.call("terminal.rm", { terminal: record.address });
  }, TEST_MS);

  it("places an hc run child after its parent's tab and carries its OSC 7501 kind, message and progress", async () => {
    const { events, close } = await subscribeEvents();
    const msg = Buffer.from("Allow bash: rm -rf build?").toString("base64");
    const child = `printf '\\033]7501;state=blocked:app=codex:kind=permission:progress=60:msg=${msg}\\033\\\\'; sleep 30`;
    const parent = await hc.call("terminal.run", {
      argv: ["bash", "-c", '"$OVIS_TEST_HC" run --bg --name helper -- bash -c "$OVIS_TEST_CHILD"; sleep 30'],
      env: { OVIS_TEST_HC: bin!, OVIS_TEST_CHILD: child }, labels: { "herdr.space": "s-live", "herdr.tab": "t-live" },
    });
    await until("the child's blocked report", () => events.some((e) => e.type === "status" && e.terminal !== parent.address && statusOf(e)?.kind === "permission"));
    const childAddress = events.find((e) => e.type === "status" && statusOf(e)?.kind === "permission")!.terminal!;
    const snapshot = buildSnapshot((await hc.call("terminal.list", {})).terminals, null, "live");
    expect(snapshot.tabs.filter((t) => t.workspace_id === "s-live").map((t) => t.tab_id)).toEqual(["t-live", `s-live:${childAddress}`]);
    expect(snapshot.panes.find((p) => p.pane_id === childAddress)).toMatchObject({
      workspace_id: "s-live", parent_pane_id: parent.address, agent_status: "blocked", agent: "codex",
      agent_kind: "permission", agent_message: "Allow bash: rm -rf build?", agent_progress: 60,
    } satisfies Partial<HerdrPane>);
    for (const address of [childAddress, parent.address]) await killAndRemove(address, events);
    await close();
  }, TEST_MS);

  it("renames and moves Ovis's own workspaces and tabs in labels, and splits them in its own document, on a core no Herdr app arranges", () => withAdapter("herdr.sock", async (socket) => {
    expect((await ping(socket)).layout).toEqual({ rename: true, split: true, move: true, arrange: true, worktrees: true });
    const api = await workspaceCreate({ cwd: dir, label: "api" }, socket), web = await workspaceCreate({ cwd: dir, label: "web" }, socket);
    await workspaceRename(api.workspace.workspace_id, "backend", socket);
    await tabRename(api.tab.tab_id, "server", socket);
    const right = (await herdrRpc<{ pane: HerdrPane }>("pane.split", { target_pane_id: api.root_pane.pane_id, direction: "right" }, socket)).pane;
    const down = (await herdrRpc<{ pane: HerdrPane }>("pane.split", { target_pane_id: api.root_pane.pane_id, direction: "down" }, socket)).pane;
    const tabRects = async () => (await sessionSnapshot(socket)).layouts.find((l) => l.tab_id === api.tab.tab_id)!.panes.map((p) => [p.pane_id, p.rect]);
    const placed = [[api.root_pane.pane_id, { x: 0, y: 0, width: 500, height: 500 }], [down.pane_id, { x: 0, y: 500, width: 500, height: 500 }], [right.pane_id, { x: 500, y: 0, width: 500, height: 1000 }]];
    expect(await tabRects()).toEqual(placed);
    for (const [paneId, cols, rows] of [[api.root_pane.pane_id, 15, 1], [down.pane_id, 56, 29], [right.pane_id, 56, 29]] as const) {
      await (await hc.open("terminal.attach", { terminal: paneId, cols, rows }, { onData: () => {}, onClose: () => {} })).channel.close();
    }
    expect([await tabRects(), await tabRects(), (await hc.call("doc.get", { name: "ovis-layout" })).version]).toEqual([placed, placed, 2]);
    await herdrRpc("pane.close", { pane_id: down.pane_id }, socket);
    await herdrRpc("pane.close", { pane_id: right.pane_id }, socket);
    let snap = await sessionSnapshot(socket);
    expect([snap.workspaces.find((w) => w.workspace_id === api.workspace.workspace_id)?.label, snap.tabs.find((t) => t.tab_id === api.tab.tab_id)?.label, snap.panes.filter((p) => p.tab_id === api.tab.tab_id).map((p) => p.pane_id)])
      .toEqual(["backend", "server", [api.root_pane.pane_id]]);
    expect(await paneMoveToNewTab(web.root_pane.pane_id, api.workspace.workspace_id, "moved", socket))
      .toMatchObject({ pane: { pane_id: web.root_pane.pane_id, workspace_id: api.workspace.workspace_id }, closed_tab_id: web.tab.tab_id, closed_workspace_id: web.workspace.workspace_id });
    snap = await sessionSnapshot(socket);
    expect([snap.workspaces.some((w) => w.workspace_id === web.workspace.workspace_id), snap.tabs.filter((t) => t.workspace_id === api.workspace.workspace_id).map((t) => t.label), snap.workspaces.find((w) => w.workspace_id === api.workspace.workspace_id)?.label])
      .toEqual([false, ["server", "moved"], "backend"]);
    await workspaceClose(api.workspace.workspace_id, socket);
  }), TEST_MS);

  it("starts a shell-started agent with a line hc does not hold as a person's draft: a send goes in at once", () => withAdapter("herdr-start.sock", (socket) =>
    withEnv({ HERDR_SOCKET: socket }, async () => {
      const agent = join(dir, "gjc.js"); writeFileSync(agent, "for await (const line of console) {}\n");
      const made = await workspaceCreate({ cwd: dir, label: "start" }, socket), paneId = made.root_pane.pane_id;
      expect(await startShellAgent("gjc", paneId, [], { command: shellCommandLine("posix", process.execPath, [agent]), timeoutMs: WAIT_MS })).toBeNumber();
      await hc.call("terminal.send", { terminal: paneId, text: "after-start" }, WAIT_MS, AbortSignal.timeout(WAIT_MS));
      await workspaceClose(made.workspace.workspace_id, socket);
    })), TEST_MS);

  it("brings a pane of another tab beside a pane by its labels and Ovis's document, its program running on", () => withAdapter("herdr.sock", async (socket) => {
    const api = await workspaceCreate({ cwd: dir, label: "api" }, socket), web = await workspaceCreate({ cwd: dir, label: "web" }, socket);
    const logs = (await herdrRpc<{ pane: HerdrPane }>("pane.split", { target_pane_id: web.root_pane.pane_id, direction: "right" }, socket)).pane;
    const pid = async (address: string) => (await hc.call("terminal.get", { terminal: address })).pid;
    const running = await pid(logs.pane_id);
    expect(typeof running).toBe("number");
    expect(await paneMoveBeside(logs.pane_id, api.root_pane.pane_id, "down", socket)).toEqual({ changed: true, reason: null });
    const snap = await sessionSnapshot(socket);
    expect(snap.panes.find((p) => p.pane_id === logs.pane_id)).toMatchObject({ tab_id: api.tab.tab_id, workspace_id: api.workspace.workspace_id });
    expect(snap.panes.filter((p) => p.tab_id === web.tab.tab_id).map((p) => p.pane_id)).toEqual([web.root_pane.pane_id]);
    expect(Object.fromEntries(snap.layouts.find((l) => l.tab_id === api.tab.tab_id)!.panes.map((p) => [p.pane_id, p.rect]))).toEqual({
      [api.root_pane.pane_id]: { x: 0, y: 0, width: 1000, height: 500 }, [logs.pane_id]: { x: 0, y: 500, width: 1000, height: 500 },
    });
    expect(await pid(logs.pane_id)).toBe(running);
    const last = await herdrRpc<{ move_result: { changed: boolean; closed_tab_id: string | null; closed_workspace_id: string | null } }>("pane.move", {
      pane_id: web.root_pane.pane_id, destination: { type: "tab", tab_id: api.tab.tab_id, target_pane_id: logs.pane_id, split: "right" },
    }, socket);
    expect(last.move_result).toMatchObject({ changed: true, closed_tab_id: web.tab.tab_id, closed_workspace_id: web.workspace.workspace_id });
    await workspaceClose(api.workspace.workspace_id, socket);
  }), TEST_MS);
});

describe.skipIf(!bin)("another machine of a real hc's core", () => {
  let dir = "", socket = "", hc: MachineScopedConnection | null = null, stopAdapter: (() => void) | null = null;
  const envs: Record<string, string>[] = [], pids: number[][] = [];
  const until = async <T>(label: string, read: () => Promise<T | null>): Promise<T> => {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      const value = await read();
      if (value !== null) return value;
      if (Date.now() > deadline) throw new Error(`no ${label} within ${WAIT_MS}ms`);
      await Bun.sleep(25);
    }
  };
  const run = async (coreEnv: Record<string, string>, args: string[]) => {
    const proc = Bun.spawn([bin!, ...args], { env: coreEnv, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect({ args, code, err: code === 0 ? "" : err }).toEqual({ args, code: 0, err: "" });
    return out;
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "ovis-hc-machine-"));
    mkdirSync(join(dir, "bin")); symlinkSync(bin!, join(dir, "bin", "herdr-core"));
    const pathEnv = `${join(dir, "bin")}:${process.env["PATH"] ?? "/usr/bin:/bin"}`;
    for (const name of ["here", "lab"]) envs.push(isolatedCoreEnv(join(dir, name), `ovis-test-${name}-${process.pid}`, { PATH: pathEnv }));
    const [here, lab] = envs as [Record<string, string>, Record<string, string>];
    await run(here, ["server", "start"]); await run(lab, ["server", "start"]);
    const via = join(dir, "bin", "via-lab");
    const assignments = Object.entries(lab).filter(([k]) => k.startsWith("HC_") || k.startsWith("XDG_") || k === "PATH").map(([k, v]) => `${k}='${v}'`).join(" ");
    writeFileSync(via, `#!/bin/sh\nexec env ${assignments} sh -c "$1"\n`); chmodSync(via, 0o755);
    for (const coreEnv of envs) pids.push(await corePids(bin!, coreEnv));
    await run(here, ["machine", "add", "--name", "lab", "--via", via]);
    await run(here, ["run", "--bg", "bash"]);
    const machineId = (JSON.parse(await run(here, ["machine", "ls", "--json"])) as { machines: { id: string }[] }).machines[0]!.id;
    hc = new MachineScopedConnection(connectTransport(here), "lab", machineId);
    socket = join(dir, "lab.sock");
    stopAdapter = (await startHerdrCoreAdapter(hc, socket, undefined, { otherMachine: true })).stop;
  }, TEST_MS);

  afterAll(async () => {
    stopAdapter?.(); hc?.close();
    const res = await stopTestCores(bin!, envs.map((e, at) => ({ env: e, pids: pids[at] ?? [] })), WAIT_MS);
    if (dir && res.unproven.length === 0) rmSync(dir, { recursive: true, force: true });
    expect(res).toEqual({ stopped: envs.map(() => 0), killed: [], unproven: [], socketsLeft: [] });
  }, TEST_MS);

  it("lists the machine, then starts, types into and reads a terminal there by its own address", async () => {
    expect([(await listHcMachines(hc!)).map((m) => [m.name, m.connected]), (await sessionSnapshot(socket)).panes]).toEqual([[["lab", true]], []]);
    const paneId = (await workspaceCreate({ label: "on lab" }, socket)).root_pane.pane_id;
    expect(paneId).not.toContain("/");
    const listed = JSON.parse(await run(envs[1]!, ["ls", "--json"])) as { terminals: { address: string }[] };
    expect(listed.terminals.map((t) => t.address)).toContain(paneId);
    expect((await sessionSnapshot(socket)).workspaces.map((w) => w.label)).toEqual(["on lab"]);
    await paneSendText(paneId, "echo lab-$((40+2))\r", socket);
    expect(await until("echo", async () => { const r = await paneRead({ paneId, source: "recent", format: "text", lines: 50 }, socket); return r.text.includes("lab-42") ? r.text : null; })).toContain("lab-42");
  }, TEST_MS);
});
