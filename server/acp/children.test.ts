import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { FakeHcCore } from "../herdr-core/core.fake.ts";
import { HcConnection } from "../herdr-core/connection.ts";
import { HERDR, HERDR_CORE, serveRuntime } from "../runtime/capabilities.ts";
import { AcpChildren, AcpStartFailed, AcpUnavailable, type AcpHc } from "./children.ts";
import { KeeperClient } from "./client.ts";
import { FAKE_AGENT, KEEPER_BUILD, keeperBuilt, startKeeper, until } from "./keeper.fake.ts";

const makeAcpDir = () => mkdtempSync(join(process.env["TMPDIR"] || tmpdir(), "acpc-"));
const toAgentMessages = async (root: string) => (await Bun.file(join(root, "archive.jsonl")).text())
  .trim().split("\n").map((l) => JSON.parse(l)).filter((r) => r.dir === "to-agent").map((r) => JSON.parse(r.raw));

describe.skipIf(!keeperBuilt)("AcpChildren with a fake core running the real keeper", () => {
  let fake: FakeHcCore, connection: HcConnection, hc: AcpHc, dir: string, children: AcpChildren;
  let killFailure: Error | undefined;
  const programs = new Map<string, Subprocess>();
  const cleanups: (() => Promise<void> | void)[] = [];

  beforeAll(() => serveRuntime(HERDR_CORE));
  afterAll(() => serveRuntime(null));

  beforeEach(() => {
    killFailure = undefined;
    fake = new FakeHcCore();
    fake.onStart = (p) => { if (p.argv[0] === KEEPER_BUILD) programs.set(p.address, Bun.spawn([...p.argv], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })); };
    connection = new HcConnection(() => fake.transport());
    hc = {
      call: (method, params) => {
        if (method === "terminal.kill" && "terminal" in params && typeof params.terminal === "string") {
          if (killFailure !== undefined) return Promise.reject(killFailure);
          programs.get(params.terminal)?.kill("SIGTERM");
        }
        return connection.call(method, params);
      },
    };
    dir = join(makeAcpDir(), "acp");
    children = new AcpChildren(dir, { hc, keeperBin: () => KEEPER_BUILD, sessionMs: 2_000 });
    cleanups.push(async () => {
      children.close();
      for (const p of programs.values()) { p.kill("SIGTERM"); await p.exited; }
      programs.clear();
      connection.close();
      rmSync(join(dir, ".."), { recursive: true, force: true });
    });
  });

  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  const runs = () => fake.calls().filter((c) => c.method === "terminal.run").map((c) => c.params);
  const kills = () => fake.calls().filter((c) => c.method === "terminal.kill").map((c) => c.params["terminal"]);
  const startFake = (extra: Partial<Parameters<AcpChildren["start"]>[0]> = {}) =>
    children.start({ harness: "fake", argv: [FAKE_AGENT], cwd: dir, ...extra });

  function holdWatermarkUntil(seen: (client: KeeperClient) => boolean) {
    const client = KeeperClient.prototype as unknown as { receive(this: KeeperClient, chunk: string): void };
    const receive = client.receive;
    let pending = "";
    const spy = spyOn(client, "receive").mockImplementation(function (this: KeeperClient, chunk: string) {
      pending += chunk;
      for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
        const line = pending.slice(0, end + 1);
        pending = pending.slice(end + 1);
        if (!("through" in JSON.parse(line))) receive.call(this, line);
        else if (seen(this)) setImmediate(() => receive.call(this, line));
        else { const off = this.onChange(() => { if (!seen(this)) return; off(); setImmediate(() => receive.call(this, line)); }); }
      }
    });
    cleanups.push(() => spy.mockRestore());
  }

  it("runs the keeper in a terminal under its parent, labelled, with the agent's argv untouched, and opens its session", async () => {
    const argv = [FAKE_AGENT, "--no-load", "a b", "$HOME"];
    const child = await startFake({ argv, parentPane: "t42", sessionMeta: { model: "m2" }, env: { OVIS_X: "1" } });
    expect(runs()).toEqual([{ argv: [KEEPER_BUILD, child.root, "--cwd", dir, "--name", "fake", "--session-meta", '{"model":"m2"}', "--", ...argv], cwd: dir, keep: true, parent: "t42", labels: { "ovis.acp": child.id }, env: { OVIS_X: "1" } }]);
    expect([child.root, statSync(child.root).mode & 0o777, children.forPane(child.terminal), children.forPane("t999")]).toEqual([join(dir, child.id), 0o700, child, undefined]);
    expect(child.client.session).toMatch(/^fake-\d+$/);
  });

  it("hands a child over only once its client has replayed the keeper's log, ready for its first prompt", async () => {
    holdWatermarkUntil((c) => c.session !== null);
    const child = await startFake();
    expect([child.client.connected, child.client.status]).toEqual([true, "idle"]);
  });

  it("reports a child as opening if it becomes ready while Stop waits for terminal.list", async () => {
    const terminalRan = Promise.withResolvers<void>(), finishRun = Promise.withResolvers<void>();
    const terminalsListed = Promise.withResolvers<void>(), finishList = Promise.withResolvers<void>();
    children = new AcpChildren(dir, { keeperBin: () => KEEPER_BUILD, hc: { call: async (method, params) => {
      const reply = await hc.call(method, params);
      if (method === "terminal.run") { terminalRan.resolve(); await finishRun.promise; }
      if (method === "terminal.list") { terminalsListed.resolve(); await finishList.promise; }
      return reply;
    } } });
    const starting = startFake({ parentPane: "t42" });
    const stopping = terminalRan.promise.then(() => children.childrenOf("t42"));
    try {
      await Promise.race([terminalsListed.promise, stopping, starting]);
      finishRun.resolve();
      const child = await starting;
      finishList.resolve();
      const { ready, opening } = await stopping;
      expect({ ready: ready.map(({ terminal }) => terminal), opening }).toEqual({ ready: [], opening: [child.terminal] });
    } finally {
      terminalRan.resolve(); finishRun.resolve(); finishList.resolve();
      await Promise.allSettled([starting, stopping]);
    }
  });

  it("fails to start an agent whose exit the replay already showed after its session, and leaves nothing behind", async () => {
    fake.onStart = (p) => { programs.set(p.address, Bun.spawn([...p.argv], { terminal: { cols: 80, rows: 24, data() {} } })); };
    const exited = async (root: string) => {
      const socket = Promise.withResolvers<void>();
      const watcher = watch(root, () => { if (existsSync(join(root, "acp.sock"))) socket.resolve(); });
      if (existsSync(join(root, "acp.sock"))) socket.resolve();
      await socket.promise; watcher.close();
      const observer = new KeeperClient(root);
      await until(observer, "the agent's exit", () => observer.agentGone);
      observer.close();
    };
    children = new AcpChildren(dir, { keeperBin: () => KEEPER_BUILD, sessionMs: 2_000, hc: { call: async (method, params) => {
      const reply = await hc.call(method, params);
      const root = method === "terminal.run" && "argv" in params ? params.argv?.[1] : undefined;
      if (root !== undefined) await exited(root);
      return reply;
    } } });
    expect(await startFake({ argv: [FAKE_AGENT, "--exit-after-session"] }).catch((e: unknown) => e)).toMatchObject({ reason: "agent_exited" });
    const id = (runs()[0]!["labels"] as Record<string, string>)["ovis.acp"]!;
    expect([kills().length, existsSync(join(dir, id))]).toEqual([1, false]);
  });

  it("tells its listeners when a person holds a child and hands it back, and finds it under its parent", async () => {
    const child = await startFake({ parentPane: "t42" });
    const seen: (number | null)[] = [];
    const off = children.onStatus((changed) => { if (changed === child) seen.push(changed.client.holdGeneration); });
    try {
      const generation = await child.client.hold(child.client.session!);
      await until(child.client, "the hold", () => child.client.holdGeneration === generation);
      expect(seen).toContain(generation);
      await child.client.request("_keeper/release", { sessionId: child.client.session, generation });
      await until(child.client, "the release", () => child.client.holdGeneration === null);
      expect(seen.at(-1)).toBeNull();
      expect((await children.childrenOf("t42")).ready.map((f) => f.id)).toEqual([child.id]);
    } finally { off(); }
  });

  it("starts with no parent when none is given, never under the server's own terminal", async () => {
    await startFake();
    expect(runs()[0]).toMatchObject({ no_parent: true });
    expect(runs()[0]).not.toHaveProperty("parent");
  });

  it("opens a tool child under its caller with its MCP server and without a mode override", async () => {
    const server = { name: "ovis-agent", command: "/test/relay", args: ["--token-file", "/test/token"], env: [] };
    const child = await startFake({ harness: "gjc", parentPane: "t42", runId: "run", mcpServers: [server] });
    const messages = await toAgentMessages(child.root);
    expect(messages.find((m) => m.method === "initialize")?.params.clientCapabilities.elicitation).toEqual({ form: {} });
    expect(messages.find((m) => m.method === "session/new")?.params).toEqual({ cwd: dir, mcpServers: [server] });
    expect(runs()[0]).toMatchObject({ parent: "t42", labels: { "ovis.run": "run" } });
  });

  it("sends a launch's session options and _meta on session/new", async () => {
    const configOptions = [{ configId: "mode", value: "default" }], sessionMeta = { claudeCode: { options: { settingSources: [] } } };
    const child = await startFake({ harness: "claude", configOptions, sessionMeta });
    expect((await toAgentMessages(child.root)).find((m) => m.method === "session/new")?.params).toEqual({ cwd: dir, mcpServers: [], _meta: sessionMeta, configOptions });
  });

  it("offers no reusable approval for a delegated child", async () => {
    const child = await startFake({ harness: "fixture", askEveryTime: true });
    await child.client.submit("widen");
    await until(child.client, "approval", () => child.client.pending().length === 1);
    expect(child.client.pending()[0]!.options.map((o) => o.kind)).toEqual(["allow_once", "reject_once"]);
  });

  it.each(["available", "unavailable"] as const)("reconciles a lost launch reply with terminal lookup %s", async (lookup) => {
    fake.onStart = () => {};
    const unrelated = fake.spawn({ argv: ["example"], labels: { "ovis.acp": "unrelated" } }).address;
    const lost = new Error("launch reply lost");
    children = new AcpChildren(dir, { keeperBin: () => KEEPER_BUILD, hc: { call: async (method, params) => {
      if (method === "terminal.list" && lookup === "unavailable") throw new Error("core offline");
      const reply = await hc.call(method, params);
      if (method === "terminal.run") throw lost;
      return reply;
    } } });
    expect(await startFake().catch((e: unknown) => e)).toBe(lost);
    expect(fake.terminal(unrelated).state).toBe("live");
    if (lookup === "available") {
      expect([kills().length, readdirSync(dir)]).toEqual([1, []]);
    } else {
      const [id] = readdirSync(dir);
      expect([kills(), Boolean(id && existsSync(join(dir, id, "child.json")))]).toEqual([[], true]);
    }
  });

  it("fails to start an agent that never answers initialize: its terminal is killed and its ROOT removed", async () => {
    expect(await startFake({ harness: "mute", argv: ["sleep", "600"] }).catch((e: unknown) => e)).toBeInstanceOf(AcpStartFailed);
    const id = (runs()[0]!["labels"] as Record<string, string>)["ovis.acp"]!;
    const terminal = fake.calls().find((c) => c.method === "terminal.kill")?.params["terminal"] as string;
    expect(terminal).toBeString();
    expect([fake.terminal(terminal).state !== "live", existsSync(join(dir, id)), children.forPane(terminal)]).toEqual([true, false, undefined]);
  });

  it("reports a session refusal from the adapter instead of waiting for the handshake deadline", async () => {
    expect(await startFake({ harness: "test", argv: [FAKE_AGENT, "--refuse-session", "-32000"] }).catch((e: unknown) => e)).toMatchObject({ reason: "refused", agentCode: -32000 });
    expect([kills().length, readdirSync(dir)]).toEqual([1, []]);
  });

  it("stops a child: its terminal is killed, its ROOT removed, and it is forgotten", async () => {
    const child = await startFake();
    void child.client.request("session/prompt", { sessionId: child.client.session, prompt: [{ type: "text", text: "hold" }] }).catch(() => undefined);
    await until(child.client, "the running turn", () => child.client.turn?.running === true);
    const program = programs.get(child.terminal)!;
    await children.stop(child.id);
    expect([kills(), existsSync(child.root), children.forPane(child.terminal), await program.exited]).toEqual([[child.terminal], false, undefined, 0]);
  });

  it("can retry stopping a child when the core refuses the first kill", async () => {
    const child = await startFake();
    const failure = new Error("core offline");
    killFailure = failure;
    await expect(children.stop(child.id)).rejects.toBe(failure);
    expect([fake.terminal(child.terminal).state, children.forPane(child.terminal), existsSync(child.root)]).toEqual(["live", child, true]);
    killFailure = undefined;
    await children.stop(child.id);
    expect([fake.terminal(child.terminal).state !== "live", children.forPane(child.terminal), existsSync(child.root)]).toEqual([true, undefined, false]);
  });

  it("refuses to start anywhere but this PC's herdr-core", async () => {
    serveRuntime(HERDR);
    try { expect(await startFake().catch((e: unknown) => e)).toBeInstanceOf(AcpUnavailable); }
    finally { serveRuntime(HERDR_CORE); }
    expect(runs()).toEqual([]);
  });

  it("does not consult the core for a linked ACP state directory", async () => {
    const empty = join(dir, "..", "empty");
    mkdirSync(empty); symlinkSync(empty, dir, "dir");
    await children.restore();
    expect(fake.calls().filter((c) => c.method === "terminal.list")).toEqual([]);
  });

  it("restores at the server's start: re-attaches its labelled live terminals, deletes only stale ROOTs", async () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const seed = (id: string, opts: { child?: boolean; keeperPid?: number } = { child: true }) => {
      const root = join(dir, id);
      mkdirSync(root, { mode: 0o700 });
      if (opts.child) writeFileSync(join(root, "child.json"), JSON.stringify({ harness: "fake" }));
      if (opts.keeperPid !== undefined) writeFileSync(join(root, "process.json"), JSON.stringify({ keeper: opts.keeperPid }));
      return root;
    };
    const live = seed("aaaaaaaaaaaa");
    const keeper = await startKeeper(live);
    cleanups.push(keeper.stop);
    const terminal = fake.spawn({ argv: [KEEPER_BUILD, live], labels: { "ovis.acp": "aaaaaaaaaaaa" } }).address;
    const dead = Bun.spawn(["true"]); await dead.exited;
    seed("bbbbbbbbbbbb", { child: true, keeperPid: dead.pid });
    const unmarked = seed("eeeeeeeeeeee", {});
    const ambiguous = seed("111111111111");
    const duplicates = [1, 2].map(() => fake.spawn({ argv: [KEEPER_BUILD, ambiguous], labels: { "ovis.acp": "111111111111" } }).address);
    seed("cccccccccccc", { child: true, keeperPid: process.pid });
    const foreign = fake.spawn({ argv: ["sh"], labels: { "ovis.acp": "dddddddddddd" } }).address;
    seed("ffffffffffff", { child: true, keeperPid: dead.pid });
    const shell = fake.spawn({ argv: ["/bin/bash"], labels: { "ovis.acp": "ffffffffffff" } }).address;

    await children.restore();
    expect([children.forPane(shell), existsSync(join(dir, "ffffffffffff")), duplicates.map((a) => children.forPane(a)?.terminal), existsSync(ambiguous)]).toEqual([undefined, false, [undefined, undefined], true]);
    const restored = children.forPane(terminal);
    expect(restored).toMatchObject({ id: "aaaaaaaaaaaa", harness: "fake", root: live, terminal });
    await until(restored!.client, "the session from the replay", () => restored!.client.session !== null);
    expect([existsSync(join(dir, "bbbbbbbbbbbb")), existsSync(join(dir, "cccccccccccc")), existsSync(unmarked), children.forPane(foreign), fake.terminal(foreign).state, kills()])
      .toEqual([false, true, true, undefined, "live", []]);
  });
});

describe("AcpChildren without a keeper", () => {
  beforeAll(() => serveRuntime(HERDR_CORE));
  afterAll(() => serveRuntime(null));

  async function withNoKeeper(fn: (ctx: { fake: FakeHcCore; dir: string; children: AcpChildren }) => Promise<void>) {
    const fake = new FakeHcCore(), connection = new HcConnection(() => fake.transport()), dir = makeAcpDir();
    const children = new AcpChildren(join(dir, "acp"), { hc: connection, keeperBin: () => null });
    try { await fn({ fake, dir, children }); }
    finally { children.close(); connection.close(); rmSync(dir, { recursive: true, force: true }); }
  }

  it("refuses to start when no keeper binary is found, before anything runs", () => withNoKeeper(async ({ fake, dir, children }) => {
    expect(await children.start({ harness: "fake", argv: ["x"], cwd: dir }).catch((e: unknown) => e)).toBeInstanceOf(AcpUnavailable);
    expect(fake.calls().filter((c) => c.method === "terminal.run")).toEqual([]);
  }));

  it("finds the children a pane started among its own, by the core's parent", () => withNoKeeper(async ({ fake, dir, children }) => {
    const own = (id: string, parent: string) => {
      mkdirSync(join(dir, "acp", id), { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, "acp", id, "child.json"), JSON.stringify({ harness: "opencode" }));
      return fake.spawn({ argv: ["keeper", join(dir, "acp", id)], labels: { "ovis.acp": id }, parent }).address;
    };
    const [first, second] = [own("aaaaaaaaaaaa", "t1"), own("bbbbbbbbbbbb", "t1")];
    own("cccccccccccc", "t2");
    fake.spawn({ argv: ["sh"], labels: { "ovis.acp": "dddddddddddd" }, parent: "t1" });
    await children.restore();
    expect((await children.childrenOf("t1")).ready.map((c) => c.terminal).sort()).toEqual([first, second].sort());
    expect(await children.childrenOf("t9")).toEqual({ ready: [], opening: [] });
  }));
});
