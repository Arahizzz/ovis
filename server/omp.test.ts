import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { mkdirSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import type { HerdrPane, SessionSnapshot } from "../shared/protocol.ts";
import { darwinProcess } from "./claude-store.ts";
import { forgetTranscriptState, paneConversation } from "./conversation.ts";
import * as darwinKernel from "./darwin-process.ts";
import layouts from "./fixtures/omp-18.8.7-store-layouts.json";
import { terminalBreadcrumb } from "./gjc-runtime.ts";
import * as herdr from "./herdr/client.ts";
import * as omo from "./omo.ts";
import { isOmpHelper, isOmpProcess, ompAgentDir, ompHeldOpen, ompHeldTranscript, ompLaunch, ompLaunchDir, ompLoadsIntegration, ompPaneRoute, ompRouteTranscript, ompStoreLayout, readOmpHeldFilesSetting } from "./omp.ts";
import * as ompProbe from "./omp-process.ts";
import * as served from "./runtime/capabilities.ts";
import { HERDR, HERDR_CORE } from "./runtime/capabilities.ts";
import { tempTracker, withTempDir, writeFiles } from "./server-test-helpers.ts";

const linuxIt = it.skipIf(process.platform !== "linux");

it("recognizes native and interpreter-launched omp, profiles, helpers, extensions, and launch dirs", () => {
  for (const [argv, expected] of [
    [["omp", "--profile", "personal", "--resume"], true], [["/home/u/.local/bin/omp"], true],
    [["bun", "/opt/omp/dist/omp.js"], true], [["C:\\Users\\u\\bin\\omp.exe"], true],
    [["omo"], false], [["omp-helper"], false], [["node", "/tmp/omp/server.js"], false], [[], false],
  ] as [string[], boolean][]) expect(isOmpProcess(argv)).toBe(expected);

  for (const [argv, environ, expected] of [
    [["omp", "--continue"], null, "/home/u/.omp/agent"],
    [["omp", "--profile", "personal", "--resume"], null, "/home/u/.omp/profiles/personal/agent"],
    [["omp", "--profile=work"], null, "/home/u/.omp/profiles/work/agent"],
    [["omp"], ["PATH=/bin", "OMP_PROFILE=personal"], "/home/u/.omp/profiles/personal/agent"],
    [["omp", "--profile", "work"], ["OMP_PROFILE=personal"], "/home/u/.omp/profiles/work/agent"],
    [["omp"], ["OMP_PROFILE="], "/home/u/.omp/agent"],
    [["omp", "--session-dir", "/tmp/s"], null, null], [["omp", "--session-dir=/tmp/s"], null, null],
    [["omp", "--profile", ".."], null, null], [["omp", "--profile", "a/../../x"], null, null], [["omp", "--profile"], null, null],
    [["omp", "--cwd"], null, "/home/u/.omp/agent"], [["omp", "--cwd", "--profile", "work"], null, "/home/u/.omp/agent"],
  ] as [string[], string[] | null, string | null][]) expect(ompAgentDir(argv, environ, "/home/u")).toBe(expected);

  const readExt = (argv: string[]) => { const l = ompLaunch(argv); return l && { extensions: l.extensions, noExtensions: l.noExtensions }; };
  for (const [argv, expected] of [
    [["omp"], { extensions: [], noExtensions: false }],
    [["omp", "-e", "a.ts", "--extension=b.ts", "--hook", "c.ts", "--no-extensions"], { extensions: ["a.ts", "b.ts", "c.ts"], noExtensions: true }],
    [["omp", "--trusted-extension", "d.ts"], { extensions: ["d.ts"], noExtensions: true }],
    [["omp", "--model", "--no-extensions", "--", "-e", "x.ts"], { extensions: [], noExtensions: false }],
  ] as [string[], { extensions: string[]; noExtensions: boolean }][]) expect(readExt(argv)).toEqual(expected);

  for (const [argv, expected] of [
    [["omp", "--cwd", "/a/b/../c/"], "/a/c"], [["omp", "--cwd=/a", "--cwd", "rel"], null],
    [["omp", "--cwd", "../a"], null], [["omp", "--cwd", ""], null], [["omp"], null],
  ] as [string[], string | null][]) expect(ompLaunchDir(argv)).toBe(expected);

  for (const [argv, expected] of [
    [["/home/u/.bun/bin/omp", "add", "--cwd", "/home/u/.omp/cache/eval-js/environments/e1", "--ignore-scripts", "lodash"], true],
    [["/home/u/.bun/bin/omp", "install", "--cwd", "/home/u/.omp/runtimes/tts", "--production"], true],
    [["/home/u/.bun/bin/omp", "__omp_worker_tts"], true], [["bun", "/opt/omp/dist/omp.js", "__omp_worker_stt"], true],
    [["omp", "add", "tests"], false], [["omp", "--cwd", "/a", "add"], false], [["bun", "add", "--cwd", "/a"], false],
    [["omp", "--cwd", "/a", "__omp_worker_tts"], false], [["bun", "__omp_worker_tts"], false],
  ] as [string[], boolean][]) expect(isOmpHelper(argv)).toBe(expected);
});

it("sees herdr's omp integration wherever omp loads extensions from, and only there", () => {
  withTempDir("ovis-omp-integration-", (home) => {
    const install = (...dir: string[]) => writeFiles(home, { [join(...dir, "herdr-omp-agent-state.ts")]: "// installed by herdr\n" });
    const project = join(home, "project");
    const loads = (argv: string[], environ: string[] | null = null, cwd: string | null = project) => ompLoadsIntegration(argv, environ, home, cwd);
    expect(loads(["omp"])).toBe(false);
    expect(loads(["omp", "-e", "/opt/herdr/herdr-omp-agent-state.ts"])).toBe(true);
    expect(loads(["omp", "--no-extensions", "--extension=/opt/herdr/herdr-omp-agent-state.ts"])).toBe(true);
    expect(loads(["omp", "--hook", "herdr-omp-agent-state.ts"])).toBe(true);
    expect(loads(["omp", "-e", "/opt/other.ts"])).toBe(false);
    install("project", ".omp", "extensions");
    expect(loads(["omp"])).toBe(true);
    expect(loads(["omp", "--no-extensions"])).toBe(false);
    expect(loads(["omp"], null, null)).toBe(false);
    install(".omp", "extensions");
    expect(loads(["omp"], null, home)).toBe(false);
    install("custom", "extensions");
    expect(loads(["omp"], [`PI_CODING_AGENT_DIR=${join(home, "custom")}`], home)).toBe(true);
    expect(loads(["omp", "--profile", "work"], [`PI_CODING_AGENT_DIR=${join(home, "custom")}`], home)).toBe(false);
    install(".omp", "profiles", "work", "agent", "extensions");
    expect(loads(["omp"], ["PI_PROFILE=work"], home)).toBe(true);
    expect(loads(["omp"], ["OMP_PROFILE=", "PI_PROFILE=work"], home)).toBe(false);
    install(".omp-custom", "agent", "extensions");
    expect(loads(["omp"], ["PI_CONFIG_DIR=.omp-custom"], home)).toBe(true);
    install(".omp", "agent", "extensions");
    expect(loads(["omp"], null, home)).toBe(true);
    expect(loads(["omp", "--session-dir", "/tmp/s"], null, home)).toBe(true);
    expect(loads(["omp", "--no-extensions"], null, home)).toBe(false);
    expect(loads(["omp", "--trusted-extension", "/opt/other.ts"], null, home)).toBe(false);
    expect(loads(["omp", "--trusted-extension=/opt/herdr-omp-agent-state.ts"], null, home)).toBe(true);
  });
});

it("reads omp's cwd and store options from its argv the way omp does", () => {
  const d = (cwd: string | null = null, profile: string | null = null, sessionDir = false, sessionDirValue?: string) =>
    ({ profile, sessionDir, cwd, ...(sessionDirValue === undefined ? {} : { sessionDirValue }) });
  const cases: [string[], ReturnType<typeof d> | null][] = [
    [["omp"], d()], [["omp", "--cwd", "/a", "--cwd=/b"], d("/b")], [["omp", "--cwd=/b", "--cwd", "/a"], d("/a")],
    [["omp", "--cwd", "/a", "--profile=work", "--cwd", "rel/dir", "--profile", "home"], d("rel/dir", "home")],
    [["omp", "--cwd", "/a", "--", "--cwd", "/b"], d("/a")], [["omp", "--", "--cwd=/b", "--session-dir", "/s", "--profile", "work"], d()],
    [["omp", "--cwd", "/p/with space/$(rm -rf x);*|`y`"], d("/p/with space/$(rm -rf x);*|`y`")], [["omp", "--cwd=/a=b c"], d("/a=b c")],
    [["omp", "--cwd", "--profile", "work"], d("--profile")], [["omp", "--model", "--cwd", "/a"], d()],
    [["omp", "--system-prompt", "--cwd=/a", "--cwd", "/b"], d("/b")], [["omp", "--cwd", "--", "--cwd", "/b"], d("/b")],
    [["omp", "--plan", "--cwd", "/a"], d()], [["omp", "--plan", "--profile", "work", "--cwd", "/a"], d(null, "work")],
    [["omp", "--plan", "--", "--cwd", "/a"], d("/a")], [["omp", "--resume", "--cwd", "/a"], d("/a")],
    [["omp", "-r", "abc", "--cwd", "/a"], d("/a")], [["omp", "fix --cwd /x", "--cwd", "/a"], d("/a")],
    [["bun", "/opt/omp/dist/omp.js", "--cwd", "/a"], d("/a")], [["omp", "--session-dir=/s", "--cwd", "/a"], d("/a", null, true, "/s")],
    [["omp", "--cwd"], d()], [["omp", "--cwd", "/a", "--cwd"], d("/a")], [["omp", "--cwd="], d()], [["omp", "--cwd", ""], d()],
    [["omp", "--cwd", "/a", "--cwd="], d()], [["omp", "--cwd=", "--cwd", "/a"], d("/a")], [["omp", "--cwd", "", "/b"], d()],
    [["omp", "--profile="], null], [["omp", "--profile"], null], [["omp", "--profile", "--cwd", "/a"], null],
  ];
  const stores = (l: ReturnType<typeof ompLaunch>) =>
    l && { profile: l.profile, sessionDir: l.sessionDir, cwd: l.cwd, ...(l.sessionDirValue === undefined ? {} : { sessionDirValue: l.sessionDirValue }) };
  for (const [argv, expected] of cases) expect([argv, stores(ompLaunch(argv))]).toEqual([argv, expected]);
});

it("reads omp's breadcrumb, whose transcript starts with a title record before the header", () => {
  withTempDir("omp-breadcrumb-", (raw) => {
    const home = realpathSync(raw), agent = join(home, ".omp/profiles/personal/agent");
    const store = join(agent, "sessions/-project"), session = join(store, "2026-10-04_session.jsonl");
    const advisor = join(store, "2026-10-04_session", "__advisor.scribe.jsonl");
    const records = [{ type: "title", v: 1, title: "Fix the metrics", pad: " ".repeat(120) }, { type: "session", version: 3, cwd: home }];
    const body = records.map((r) => JSON.stringify(r)).join("\n") + "\n";
    writeFiles(agent, {
      "sessions/-project/2026-10-04_session.jsonl": body,
      "sessions/-project/2026-10-04_session/__advisor.scribe.jsonl": body,
      "terminal-sessions/pts-7": `${home}\n${session}\nfresh\ncwdstat 1 2\n`,
    });
    expect(terminalBreadcrumb(agent, home, "pts-7", 0)).toBe(session);
    writeFileSync(join(agent, "terminal-sessions/pts-7"), `${home}\n${advisor}\n`);
    expect(terminalBreadcrumb(agent, home, "pts-7", 0)).toBe(session);
    writeFileSync(session, JSON.stringify(records[0]) + "\n");
    writeFileSync(join(agent, "terminal-sessions/pts-7"), `${home}\n${session}\n`);
    expect(terminalBreadcrumb(agent, home, "pts-7", 0)).toBeNull();
  });
});

it("keeps each process's store where native omp put it, and proves store layout from argv/env", () => {
  expect(layouts.provenance.omp).toBe("omp/18.8.7");
  const unsupported = new Set(layouts.provenance.unsupported);
  withTempDir("omp-layouts-", (raw) => {
    const root = realpathSync(raw);
    for (const [index, entry] of layouts.cases.entries()) {
      const at = join(root, String(index)), fill = (v: string) => v.replaceAll("$CASE", at);
      for (const dir of entry.mkdirs) mkdirSync(fill(dir), { recursive: true });
      const env: Record<string, string> = { HOME: join(at, "home"), ...(entry.env as Record<string, string>) };
      const layout = ompStoreLayout(["omp", ...entry.args.map(fill)], Object.entries(env).map(([k, v]) => `${k}=${fill(v)}`), "linux");
      const { sessions, terminalSessions, depth } = entry.observed;
      const expected = unsupported.has(entry.name) ? null : { sessions: fill(sessions!), terminalSessions: fill(terminalSessions!), depth };
      expect<unknown[]>([entry.name, layout]).toEqual([entry.name, expected]);
    }
  });

  const home = "/home/u";
  const managed = (agent: string) => ({ sessions: join(agent, "sessions"), terminalSessions: join(agent, "terminal-sessions"), depth: 2 as const });
  const own = (agent: string, sessions: string) => ({ ...managed(agent), sessions, depth: 1 as const });
  const env = (...words: string[]) => [`HOME=${home}`, ...words];
  const def = managed("/home/u/.omp/agent"), work = managed("/home/u/.omp/profiles/work/agent");
  for (const [argv, environ, expected] of [
    [["omp"], env(), def], [["omp"], env("PI_CONFIG_DIR=.alt"), managed("/home/u/.alt/agent")],
    [["omp"], [], managed(join(userInfo().homedir, ".omp/agent"))], [["omp"], ["HOME="], managed(join(userInfo().homedir, ".omp/agent"))],
    [["omp"], ["HOME=rel"], null], [["omp"], env("HOME=/other"), null],
    [["omp", "--profile", "default"], env("OMP_PROFILE=work"), def], [["omp", "--profile", " work "], env(), work],
    [["omp", "--profile", "work"], env("OMP_PROFILE=Bad!"), work], [["omp"], env("OMP_PROFILE=", "PI_PROFILE=work"), def],
    ...["Bad!", "..", "con", "a."].map((n) => [["omp"], env(`OMP_PROFILE=${n}`), null] as const),
    [["omp"], env("PI_CODING_AGENT_DIR=/a/../agent/"), managed("/agent")], [["omp", "--profile", "work"], env("PI_CODING_AGENT_DIR=/agent"), work],
    [["omp"], env("OMP_PROFILE=", "PI_PROFILE=work", "PI_CODING_AGENT_DIR=/home/u/.omp/profiles/work/agent"), def],
    [["omp"], env("PI_CODING_AGENT_DIR=rel"), null],
    [["omp", "--session-dir=/a", "--session-dir", "/b/"], env("PI_CODING_AGENT_SESSION_DIR=/c"), own("/home/u/.omp/agent", "/b")],
    [["omp"], env("PI_CODING_AGENT_SESSION_DIR=/c", "PI_CODING_AGENT_DIR=/agent"), own("/agent", "/c")],
    [["omp", "--", "--session-dir", "/s"], env("PI_CODING_AGENT_SESSION_DIR="), def],
    ...[["omp", "--session-dir="], ["omp", "--session-dir"], ["omp", "--session-dir", "rel"], ["omp", "--profile"]].map((a) => [a, env(), null] as const),
  ] as [string[], string[], ReturnType<typeof ompStoreLayout>][]) expect(ompStoreLayout(argv, environ, "linux")).toEqual(expected);
  for (const platform of ["linux", "darwin", "win32"] as const) expect(ompStoreLayout(["omp", "--profile", "work"], null, platform)).toBeNull();
  withTempDir("omp-xdg-", (raw) => {
    const root = realpathSync(raw);
    mkdirSync(join(root, "data", "omp"), { recursive: true });
    const xdg = env(`XDG_DATA_HOME=${join(root, "data")}`, `XDG_STATE_HOME=${join(root, "state")}`);
    expect(ompStoreLayout(["omp"], xdg, "linux")).toEqual({ ...def, sessions: join(root, "data/omp/sessions") });
    expect(ompStoreLayout(["omp"], xdg, "darwin")).toEqual({ ...def, sessions: join(root, "data/omp/sessions") });
    expect(ompStoreLayout(["omp"], xdg, "win32")).toBeNull();
    expect(ompStoreLayout(["omp"], env(), "darwin")).toEqual(def);
    expect(ompStoreLayout(["omp"], env("XDG_DATA_HOME=rel"), "linux")).toBeNull();
  });
});

describe("an omp pane's chat", () => {
  const tracker = tempTracker("herdr-omp-pane-");
  let home = "", savedHome: string | undefined, agentSession: unknown;
  let processes: { pid: number; name?: string; argv?: string[] }[] = [];
  let pane: HerdrPane, readProcess: typeof ompProbe.ompProcessMemory;
  const restores: Array<() => void> = [], reaped: Array<() => Promise<void>> = [];

  const track = <T extends { mockRestore(): void }>(s: T): T => { restores.push(() => s.mockRestore()); return s; };
  const transcript = (cwd: string) => [
    JSON.stringify({ type: "title", v: 1, title: "t" }),
    JSON.stringify({ type: "session", version: 3, id: "s1", cwd }),
    JSON.stringify({ type: "message", timestamp: "2026-10-01T00:00:00.000Z", message: { role: "user", content: [{ type: "text", text: "synthetic question" }] } }),
    JSON.stringify({ type: "message", timestamp: "2026-10-01T00:00:01.000Z", message: { role: "assistant", content: [{ type: "text", text: "synthetic answer" }] } }),
  ].join("\n") + "\n";

  const slug = (cwd: string) => cwd.replaceAll("/", "-");
  const agentPath = (value: string) => ({ agent: "omp", kind: "path", value });
  const heldPath = (cwd = pane.cwd!) => ompHeldTranscript(pane.pane_id, cwd);
  const tmuxEnv = (p: string) => ({ TMUX: "/tmp/tmux-1/default,1,0", TMUX_PANE: p });
  const writeTmux = (p: string, target: string, cwd = pane.cwd!) => writeFiles(home, { [`.omp/agent/terminal-sessions/tmux-${p}`]: `${cwd}\n${target}\n` });

  const writeTranscript = (path: string, cwd: string, { answer = "synthetic answer", version = 3 }: { answer?: string; version?: number } = {}) => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, transcript(cwd).replace("synthetic answer", answer).replace('"version":3', `"version":${version}`));
    return path;
  };
  const storeTranscript = (cwd: string, name = "2026-10-01_s1.jsonl") => writeTranscript(join(home, ".omp/agent/sessions", slug(cwd), name), cwd);

  const standIn = async (options: string[], held: string[], { cwd, moveTo, env }: { cwd?: string; moveTo?: string; env?: Record<string, string> } = {}) => {
    const script = join(home, "bin", "omp.js");
    mkdirSync(join(home, "bin"), { recursive: true });
    const move = moveTo === undefined ? "" : `process.chdir(${JSON.stringify(moveTo)}); `;
    writeFileSync(script, `${move}for (const file of ${JSON.stringify(held)}) require("node:fs").openSync(file, "a"); console.log("ready"); setInterval(() => {}, 1000);`);
    const argv = [process.execPath, script, ...options];
    const child = Bun.spawn(argv, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    reaped.push(async () => { child.kill(); await child.exited; });
    const first = await Promise.race([
      child.stdout.getReader().read(),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("omp stand-in did not start")), 5000)),
    ]);
    expect(new TextDecoder().decode(first.value)).toContain("ready");
    return { pid: child.pid, argv };
  };

  const liveDir = (pid: number) => readlinkSync(`/proc/${pid}/cwd`);
  const reapAll = async () => { for (const reap of reaped.splice(0)) await reap(); };
  const only = (omp: { pid: number; argv?: string[] }) => { processes = [{ pid: omp.pid, name: "omp", ...(omp.argv ? { argv: omp.argv } : {}) }]; };
  const chat = async () => {
    forgetTranscriptState();
    const answer = await paneConversation(pane.pane_id);
    expect(answer.source).toBe("omp-transcript");
    return answer.turns.map((turn) => turn.parts[0]);
  };
  const unavailable = async () => { forgetTranscriptState(); await expect(paneConversation(pane.pane_id)).rejects.toThrow("no_session_path"); };
  const forbidSyncEnviron = () => {
    const environ = track(spyOn(omo, "processEnviron").mockImplementation(() => { throw new Error("unsafe synchronous read"); }));
    const read = fs.readFileSync;
    const files = track(spyOn(fs, "readFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, opts?: unknown) => {
      if (String(file).endsWith("/environ")) throw new Error(`unsafe synchronous read of ${String(file)}`);
      return read(file, opts as never);
    }) as typeof fs.readFileSync));
    return { environ, files };
  };

  const synthetic = [{ kind: "text" as const, text: "synthetic question" }, { kind: "text" as const, text: "synthetic answer" }];
  const otherAgent = { agent: "claude", kind: "id", value: "a-claude-session" };

  beforeEach(() => {
    home = realpathSync(tracker.make());
    savedHome = process.env["HOME"];
    process.env["HOME"] = home;
    const cwd = join(home, "project");
    mkdirSync(cwd);
    pane = { pane_id: "pane-omp", cwd, foreground_cwd: cwd, agent: "omp" } as HerdrPane;
    track(spyOn(herdr, "sessionSnapshot").mockImplementation(async () => ({ panes: [pane] } as SessionSnapshot)));
    track(spyOn(herdr, "herdrRpc").mockImplementation(async (method: string) => {
      if (method === "agent.get") return { agent: { agent_session: agentSession } } as never;
      if (method === "pane.process_info") return { process_info: { foreground_processes: processes } } as never;
      throw new Error(`unexpected RPC: ${method}`);
    }));
    readProcess = ompProbe.createOmpProcessProbe({ timeoutMs: 30_000 });
    track(spyOn(ompProbe, "ompProcessMemory").mockImplementation(readProcess));
  });

  afterEach(async () => {
    await reapAll();
    for (const restore of restores.splice(0)) restore();
    if (savedHome === undefined) delete process.env["HOME"]; else process.env["HOME"] = savedHome;
    tracker.cleanup();
    agentSession = undefined;
    processes = [];
    forgetTranscriptState();
  });

  linuxIt("a relative --cwd finds the session in the directory omp moved into", async () => {
    const a = join(home, "A"), rel = join(a, "rel");
    mkdirSync(rel, { recursive: true });
    const omp = await standIn(["--cwd", "rel"], [storeTranscript(rel)], { cwd: a, moveTo: rel });
    only(omp);
    pane.cwd = a;
    pane.foreground_cwd = liveDir(omp.pid);
    expect(pane.foreground_cwd).toBe(rel);
    for (const session of [undefined, otherAgent]) { agentSession = session; expect(await chat()).toEqual(synthetic); }
    pane.foreground_cwd = null; agentSession = undefined;
    await unavailable();
  });

  linuxIt("an absolute --cwd follows omp into a resumed session's project", async () => {
    const x = join(home, "X"), y = join(home, "Y");
    mkdirSync(x); mkdirSync(y);
    storeTranscript(x, "2026-10-01_first.jsonl");
    const path = storeTranscript(y);
    const omp = await standIn(["--cwd", x], [path], { moveTo: y });
    only(omp);
    pane.foreground_cwd = liveDir(omp.pid);
    expect(pane.foreground_cwd).toBe(y);
    expect(await chat()).toEqual(synthetic);
    await reapAll();
    only(await standIn(["--cwd", x], [], { moveTo: y, env: tmuxEnv("%4244") }));
    writeTmux("%4244", path, y);
    expect(await chat()).toEqual(synthetic);
  });

  linuxIt("an absolute --cwd finds the session when herdr's directory is not omp's own", async () => {
    const target = join(home, "B");
    mkdirSync(target);
    const path = storeTranscript(target);
    storeTranscript(pane.cwd!, "2026-10-02_decoy.jsonl");
    for (const options of [["--cwd", "/elsewhere", `--cwd=${target}`], ["--cwd=/elsewhere", "--cwd", `${target}/`, "--", "--cwd", pane.cwd!]]) {
      only(await standIn(options, [path], { moveTo: target }));
      for (const fg of [pane.cwd, null]) {
        pane.foreground_cwd = fg;
        for (const session of [undefined, otherAgent]) { agentSession = session; expect(await chat()).toEqual(synthetic); }
      }
      await reapAll();
    }
    only(await standIn(["--cwd", "/elsewhere", `--cwd=${target}`], [], { moveTo: target, env: tmuxEnv("%4243") }));
    writeTmux("%4243", path, target);
    pane.foreground_cwd = pane.cwd; agentSession = undefined;
    expect(await chat()).toEqual(synthetic);
    expect(await heldPath()).toBe(path);
  });

  linuxIt("an empty or trailing --cwd leaves omp where it started", async () => {
    const path = storeTranscript(pane.cwd!);
    for (const options of [["--cwd"], ["--cwd="], ["--cwd", ""], ["--cwd", "/elsewhere", "--cwd="], ["--cwd", "", "/elsewhere"]]) {
      const omp = await standIn(options, [path], { cwd: pane.cwd! });
      for (const argv of [omp.argv, undefined]) { processes = [{ pid: omp.pid, name: "omp", argv }]; expect(await chat()).toEqual(synthetic); }
      await reapAll();
    }
    const b = join(home, "B"); mkdirSync(b);
    const omp = await standIn(["--cwd", "", b], [storeTranscript(b)], { cwd: pane.cwd! });
    processes = [{ pid: omp.pid, name: "omp" }];
    expect(await heldPath()).toBeNull();
  });

  linuxIt("omp processes that started in different directories show no chat", async () => {
    const b = join(home, "B"), c = join(home, "C"); mkdirSync(b); mkdirSync(c);
    const first = await standIn(["--cwd", b], [storeTranscript(b)]);
    const second = await standIn([`--cwd=${c}`], [storeTranscript(c)]);
    const plain = await standIn([], []);
    for (const pair of [[first, second], [first, plain]]) {
      processes = pair.map((o) => ({ pid: o.pid, name: "omp", argv: o.argv }));
      await unavailable();
    }
    const one = await standIn([], [storeTranscript(pane.cwd!)]);
    const other = await standIn([], [storeTranscript(pane.cwd!, "2026-10-02_s2.jsonl")]);
    processes = [one, other].map((o) => ({ pid: o.pid, name: "omp", argv: o.argv }));
    expect(await heldPath()).toBeNull();
  });

  linuxIt("omp's own package installs leave the chat as it was", async () => {
    const binary = join(home, "bin", "omp"), env = join(home, ".omp/cache/eval-js/environments/e1"), runtime = join(home, ".omp/runtimes/tts");
    mkdirSync(env, { recursive: true }); mkdirSync(runtime, { recursive: true });
    const install = await standIn([], [], { cwd: env });
    const helpers = [
      { pid: install.pid, name: "omp", argv: [binary, "add", "--cwd", env, "--ignore-scripts", "lodash"] },
      { pid: install.pid, name: "omp", argv: [binary, "install", "--cwd", runtime, "--production"] },
      { pid: install.pid, name: "omp", argv: [binary, "__omp_worker_tts"] },
    ];
    const plain = await standIn([], [storeTranscript(pane.cwd!)]);
    for (const helper of helpers) { processes = [{ pid: plain.pid, name: "omp", argv: plain.argv }, helper]; expect(await chat()).toEqual(synthetic); }
    const target = join(home, "B"); mkdirSync(target);
    const launched = await standIn(["--cwd", target], [storeTranscript(target)], { moveTo: target });
    for (const helper of helpers) { processes = [helper, { pid: launched.pid, name: "omp", argv: launched.argv }]; expect(await chat()).toEqual(synthetic); }
  });

  linuxIt("on WSL a helper whose argv only procfs has leaves the chat as it was", async () => {
    const binary = join(home, "bin", "omp"), env = join(home, ".omp/cache/eval-js/environments/e1"), target = join(home, "B");
    mkdirSync(env, { recursive: true }); mkdirSync(target);
    const install = await standIn([], [], { cwd: env });
    const launched = await standIn(["--cwd", target], [storeTranscript(target)], { moveTo: target });
    let helperArgv: string[] = [];
    track(spyOn(ompProbe, "isWsl").mockReturnValue(true));
    const probe = track(spyOn(ompProbe, "ompProcessMemory").mockImplementation(async (pid: number) =>
      ({ argv: pid === install.pid ? helperArgv : launched.argv, environ: [`HOME=${home}`] })));
    for (const argv of [[binary, "add", "--cwd", env, "--ignore-scripts", "lodash"], [binary, "__omp_worker_tts"]]) {
      helperArgv = argv;
      processes = [{ pid: install.pid, name: "omp" }, { pid: launched.pid, name: "omp", argv: launched.argv }];
      probe.mockClear();
      expect(await chat()).toEqual(synthetic);
      expect(probe).toHaveBeenCalledWith(install.pid, true);
    }
  });

  linuxIt("two sessions in herdr's directory show no chat, even with one under the --cwd", async () => {
    const target = join(home, "B"); mkdirSync(target);
    only(await standIn(["--cwd", target], [storeTranscript(pane.cwd!), storeTranscript(pane.cwd!, "2026-10-02_s2.jsonl"), storeTranscript(target)], { moveTo: target }));
    expect(await heldPath()).toBeNull();
    await unavailable();
  });

  it("reads the transcript herdr names in an `omp --profile` store and refuses links outside it", async () => {
    const store = join(home, ".omp/profiles/personal/agent/sessions/-project"), path = join(store, "2026-10-01_s1.jsonl");
    mkdirSync(store, { recursive: true });
    writeFileSync(path, [transcript(pane.cwd!), JSON.stringify({ type: "model_change", modelId: "claude-opus-5-5" }), JSON.stringify({ type: "thinking_level_change", thinkingLevel: "high" })].join("\n") + "\n");
    agentSession = agentPath(path);
    const answer = await paneConversation(pane.pane_id);
    expect(answer.source).toBe("omp-transcript");
    expect(answer.metadata).toEqual({ model: "claude-opus-5-5", reasoning_effort: "high" });
    expect(answer.turns.map((t) => t.parts[0])).toEqual(synthetic);

    fs.rmSync(path);
    symlinkSync(writeTranscript(join(home, "elsewhere.jsonl"), pane.cwd!), path);
    agentSession = agentPath(path);
    await unavailable();
  });

  linuxIt("reads the transcript the pane's omp process holds open when herdr names none", async () => {
    const omp = await standIn([], [writeTranscript(join(home, ".omp/agent/sessions/-project/2026-10-01_s1.jsonl"), pane.cwd!)]);
    processes = [{ pid: omp.pid, argv: omp.argv }];
    for (const session of [undefined, otherAgent]) { agentSession = session; expect(await chat()).toEqual(synthetic); }
  });

  describe("on macOS herdr-core", () => {
    const pid = 99_999_999, startedAt = Date.now() - 60_000;
    let listing: string | null = "", lsofCalls: string[][] = [], kills: unknown[] = [];
    let lsof: () => unknown, startOf: (asked: number, read: number) => bigint | null;
    let clock = 0, core = true, heldFiles = true, ompHome = "", onEnviron = () => {};

    const fileFields = (file: string) => { try { const s = fs.statSync(file); return `D0x${s.dev.toString(16)}\ni${s.ino}\n`; } catch { return ""; } };
    const listed = (files: string[]) => `p${pid}\nfcwd\nn${pane.cwd}\n${files.map((f, i) => `f${23 + i}\n${fileFields(f)}n${f}\n`).join("")}`;
    const fakeLsof = (out: string | null, code = out === null ? 1 : 0) => ({
      stdout: new Response(out ?? "").body, exited: Promise.resolve(code), kill: (signal: unknown) => kills.push(signal),
    });
    const breadcrumb = (session: string, at: number) => {
      const marker = join(home, ".omp/agent/terminal-sessions/ttys000");
      writeFiles(home, { ".omp/agent/terminal-sessions/ttys000": `${pane.cwd}\n${session}\n` });
      fs.utimesSync(marker, at / 1000, at / 1000);
    };
    const held = (cwd = pane.cwd!) => { clock += 10_000; return ompHeldTranscript(pane.pane_id, cwd, true); };
    const heldNow = () => ompHeldTranscript(pane.pane_id, pane.cwd!, true);
    const addSecondPid = (other = pid + 1) => { processes = [{ pid, name: "omp", argv: ["omp", "-c"] }, { pid: other, name: "omp", argv: ["omp"] }]; return other; };

    beforeEach(() => {
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { value: "darwin" });
      listing = ""; lsofCalls = []; kills = []; core = true; ompHome = home; onEnviron = () => {};
      lsof = () => fakeLsof(listing);
      startOf = (asked) => (asked === pid ? 1_000_000n : null);
      clock += 1_000_000;
      const reads = new Map<number, number>();
      const spies = [
        spyOn(performance, "now").mockImplementation(() => clock),
        spyOn(darwinKernel, "darwinTerminal").mockImplementation((asked) => (asked === pid ? { tty: "ttys000", startedAt } : null)),
        spyOn(darwinKernel, "darwinStartTime").mockImplementation((asked) => { reads.set(asked, (reads.get(asked) ?? 0) + 1); return startOf(asked, reads.get(asked)!); }),
        spyOn(darwinProcess, "environment").mockImplementation(() => { onEnviron(); return `HOME=${ompHome}\0`; }),
        spyOn(served, "capabilities").mockImplementation(() => (core ? HERDR_CORE : HERDR)),
        spyOn(Bun, "spawn").mockImplementation(((argv: string[]) => { lsofCalls.push(argv); return lsof(); }) as unknown as typeof Bun.spawn),
      ];
      processes = [{ pid, name: "omp", argv: ["omp", "-c"] }];
      heldFiles = true;
      readOmpHeldFilesSetting(() => heldFiles);
      restores.push(() => { readOmpHeldFilesSetting(() => false); for (const s of spies) s.mockRestore(); Object.defineProperty(process, "platform", platform); });
    });

    it("proves an omp -c by the session it holds open, never by the breadcrumb's session being written", async () => {
      const continued = storeTranscript(pane.cwd!), own = storeTranscript(pane.cwd!, "2026-10-02_own.jsonl");
      breadcrumb(continued, startedAt - 3_600_000);
      for (const [files, expected] of [[listed([continued]), continued], [listed([]), null], [listed([own]), own], [null, null]] as const) {
        listing = files; expect(await held()).toBe(expected);
      }
      expect(lsofCalls).toEqual(Array(4).fill(["/usr/sbin/lsof", "-nPbw", "-a", "-p", String(pid), "-FpDin"]));
    });

    it("places a held session under configured/canonical roots, refuses outside/gone/control/malformed names", async () => {
      const linked = join(home, "linked-home"); symlinkSync(home, linked); ompHome = linked;
      const continued = storeTranscript(pane.cwd!);
      for (const [files, expected] of [
        [[continued], continued],
        [[continued.replace(home, linked)], continued],
        [[writeTranscript(join(home, "elsewhere", "2026-10-02_s2.jsonl"), pane.cwd!), continued], null],
        [[join(linked, ".omp/agent/sessions", slug(pane.cwd!), "2026-10-02_gone.jsonl"), continued], null],
      ] as const) { listing = listed([...files]); expect(await held()).toBe(expected); }

      ompHome = home;
      const control = storeTranscript(pane.cwd!, "2026-10-01_s\n1\t\x7f.jsonl");
      listing = listed([control.replaceAll("\n", "\\n").replaceAll("\t", "\\t").replaceAll("\x7f", "\\x7f")]);
      expect(await held()).toBeNull();
      const plain = storeTranscript(pane.cwd!, "2026-10-01_s 1 é.jsonl");
      listing = listed([plain]);
      expect(await held()).toBe(plain);

      const malformed = storeTranscript(pane.cwd!, "2026-10-02_bad.jsonl");
      writeFileSync(malformed, "not a session header\n");
      listing = listed([malformed, continued]); expect(await held()).toBeNull();
      listing = listed([continued]); expect(await held()).toBe(continued);

      const missing = join(home, ".omp/agent/sessions", slug(pane.cwd!), "2026-10-02_gone2.jsonl");
      for (const refused of [`${pane.cwd}/a\\x01b`, `${pane.cwd}/a\\qb`, missing]) { listing = listed([refused, continued]); expect(await held()).toBeNull(); }
      listing = listed([continued]); expect(await held()).toBe(continued);
    });

    it.each([["reused between herdr's sample and the first start read", true], ["start differs after lsof from before it", false]] as const)("binds nothing when pid %s", async (_label, duringEnv) => {
      const continued = storeTranscript(pane.cwd!);
      listing = listed([continued]);
      if (duringEnv) {
        let reused = false; onEnviron = () => { reused = true; };
        startOf = (asked) => (asked === pid ? (reused ? 2_000_000n : 1_000_000n) : null);
      } else startOf = (asked, read) => (asked === pid ? (read <= 2 ? 1_000_000n : 2_000_000n) : null);
      expect(await held()).toBeNull();
      onEnviron = () => {}; startOf = (asked) => (asked === pid ? 1_000_000n : null);
      expect(await held()).toBe(continued);
    });

    it("binds nothing when lsof fails/empty, or another pid has no valid listing or exits during lsof", async () => {
      const continued = storeTranscript(pane.cwd!);
      breadcrumb(continued, Date.now());
      for (const out of ["", null]) { listing = out; await expect(paneConversation(pane.pane_id)).rejects.toThrow("no_session_path"); }
      expect(lsofCalls).toHaveLength(2);

      const other = addSecondPid();
      for (const [otherStart, run] of [[5_000_000n, () => listed([continued])], [null, () => listed([continued])], [5_000_000n, () => { throw new Error("spawn failed"); }]] as const) {
        startOf = (asked) => (asked === pid ? 1_000_000n : asked === other ? otherStart : null);
        lsof = () => fakeLsof(run(), 0);
        expect(await held()).toBeNull();
      }

      lsofCalls = [];
      const gone = addSecondPid(pid + 2);
      startOf = (asked, read) => (asked === pid ? 1_000_000n : asked === gone && read <= 2 ? 5_000_000n : null);
      lsof = () => fakeLsof(listed([continued]), 1);
      expect(await held()).toBeNull();
      expect(lsofCalls).toEqual([["/usr/sbin/lsof", "-nPbw", "-a", "-p", `${pid},${gone}`, "-FpDin"]]);
    });

    it("maps a held subagent file to its parent and refuses linked subagent dirs or parent transcripts", async () => {
      const parentA = storeTranscript(pane.cwd!, "2026-10-01_A.jsonl"), parentB = storeTranscript(pane.cwd!, "2026-10-01_B.jsonl");
      const dirA = parentA.replace(/\.jsonl$/, ""), dirB = parentB.replace(/\.jsonl$/, "");
      writeFiles(dirB, { "task.jsonl": "" });
      symlinkSync(dirB, dirA);
      listing = listed([join(dirA, "task.jsonl")]); expect(await held()).toBeNull();
      listing = listed([join(dirB, "task.jsonl")]); expect(await held()).toBe(parentB);

      fs.rmSync(parentA); fs.rmSync(dirA);
      symlinkSync(parentB, parentA);
      writeFiles(dirA, { "task.jsonl": "" });
      listing = listed([join(dirA, "task.jsonl")]); expect(await held()).toBeNull();
    });

    it("compares held session cwd by resolved directories, refusing gone or ambiguous ones", async () => {
      const alias = join(home, "alias"); symlinkSync(pane.cwd!, alias);
      const aliased = storeTranscript(alias), plain = storeTranscript(pane.cwd!, "2026-10-02_plain.jsonl");
      listing = listed([aliased]); expect(await held()).toBe(aliased);
      listing = listed([aliased, plain]); expect(await held()).toBeNull();
      listing = listed([storeTranscript(join(home, "gone")), plain]); expect(await held()).toBeNull();
      const removed = join(home, "removed");
      listing = listed([storeTranscript(removed)]);
      expect(await held(removed)).toBeNull();
    });

    it("reuses listings until stale, start changes, or held file inode is replaced", async () => {
      const continued = storeTranscript(pane.cwd!);
      listing = listed([continued]); expect(await held()).toBe(continued);
      listing = listed([]); expect(await heldNow()).toBe(continued); expect(lsofCalls).toHaveLength(1);
      writeFileSync(`${continued}.new`, transcript(pane.cwd!)); fs.renameSync(`${continued}.new`, continued);
      expect(await heldNow()).toBeNull(); expect(lsofCalls).toHaveLength(1);
      listing = listed([continued]); expect(await heldNow()).toBe(continued); expect(lsofCalls).toHaveLength(2);
      listing = listed([]);
      startOf = (asked) => (asked === pid ? 3_000_000n : null);
      expect(await heldNow()).toBeNull(); expect(lsofCalls).toHaveLength(3);
      listing = listed([continued]); expect(await held()).toBe(continued); expect(lsofCalls).toHaveLength(4);
    });

    it("bounds process start times relative to when herdr was asked", async () => {
      const continued = storeTranscript(pane.cwd!);
      listing = listed([continued]);
      startOf = (asked) => (asked === pid ? BigInt(Date.now() + 60_000) * 1000n : null);
      expect(await held()).toBeNull();
      expect(lsofCalls).toEqual([]);

      const asked = Date.now() - 60_000;
      const now = track(spyOn(Date, "now").mockReturnValue(asked));
      const known = await herdr.paneProcessInfo(pane.pane_id);
      now.mockReturnValue(asked + 60_000);
      const heldBy = async () => {
        clock += 10_000;
        const route = await ompPaneRoute(pane.pane_id, known);
        return route === null || route === "unproved" ? null : ompRouteTranscript(await ompHeldOpen(route, true), pane.cwd!);
      };
      startOf = (a) => (a === pid ? BigInt(asked + 30_000) * 1000n : null); expect(await heldBy()).toBeNull();
      startOf = (a) => (a === pid ? BigInt(asked - 30_000) * 1000n : null); expect(await heldBy()).toBe(continued);

      const exact = Date.now();
      now.mockReturnValue(exact);
      startOf = (a) => (a === pid ? BigInt(exact) * 1000n : null); expect(await held()).toBeNull();
      startOf = (a) => (a === pid ? BigInt(exact) * 1000n - 1n : null); expect(await held()).toBe(continued);
    });

    it("checks a held file's inode as lsof prints it, past 2^53", async () => {
      const continued = storeTranscript(pane.cwd!), inode = 9_007_199_254_740_993n;
      listing = `p${pid}\nfcwd\nn${pane.cwd}\nf23\nD0x1\ni${inode}\nn${continued}\n`;
      const realStat = fs.statSync;
      track(spyOn(fs, "statSync").mockImplementation(((path: fs.PathLike, opts?: { bigint?: boolean }) => {
        const real = realStat(path, opts as never);
        if (path !== continued || real === undefined) return real;
        const big = opts?.bigint === true;
        return Object.assign(Object.create(Object.getPrototypeOf(real) as object) as object, real, { dev: big ? 1n : 1, ino: big ? inode : Number(inode) });
      }) as unknown as typeof fs.statSync));
      expect(await held()).toBe(continued);
    });

    it.each([["when another pid is listed", false], ["when lsof cannot be spawned", true]] as const)("drops a reused listing whose pid's start changed %s", async (_label, spawnFails) => {
      const continued = storeTranscript(pane.cwd!);
      listing = listed([continued]); expect(await held()).toBe(continued);
      const added = addSecondPid();
      startOf = (asked, read) => (asked === added ? 7_000_000n : asked === pid ? (read <= 5 ? 1_000_000n : 2_000_000n) : null);
      if (spawnFails) lsof = () => { throw new Error("spawn failed"); }; else listing = `p${added}\nfcwd\nn${pane.cwd}\n`;
      expect(await heldNow()).toBeNull();
      if (spawnFails) expect(lsofCalls).toHaveLength(2);
      else expect(lsofCalls.at(-1)).toEqual(["/usr/sbin/lsof", "-nPbw", "-a", "-p", String(added), "-FpDin"]);
    });

    it("kills lsof at byte cap or deadline and respects setting/herdr-core/herdr-path gates", async () => {
      const continued = storeTranscript(pane.cwd!);
      heldFiles = false; listing = listed([continued]);
      breadcrumb(continued, startedAt - 3_600_000);
      await expect(paneConversation(pane.pane_id)).rejects.toThrow("no_session_path");
      breadcrumb(continued, Date.now());
      expect(await chat()).toEqual(synthetic);
      expect(lsofCalls).toEqual([]);

      heldFiles = true;
      agentSession = agentPath(continued); expect(await chat()).toEqual(synthetic); expect(lsofCalls).toEqual([]);
      agentSession = agentPath(join(home, "elsewhere.jsonl")); expect(await chat()).toEqual(synthetic); expect(lsofCalls).toHaveLength(1);
      agentSession = undefined; core = false; expect(await chat()).toEqual(synthetic); expect(lsofCalls).toHaveLength(1);

      core = true; lsofCalls = []; kills = [];
      listing = listed([continued]) + "n/dev/null\n".repeat(110_000);
      expect(await held()).toBeNull();
      expect(kills).toEqual(["SIGKILL"]);

      lsofCalls = []; kills = [];
      let close = () => {}, exit = (_code: number) => {};
      lsof = () => ({
        stdout: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(listed([continued]))); close = () => c.close(); } }),
        exited: new Promise<number>((r) => { exit = r; }),
        kill: (signal: unknown) => { kills.push(signal); close(); exit(137); },
      });
      const realSetTimeout = globalThis.setTimeout;
      let fire: (() => void) | null = null;
      const deadlineSet = Promise.withResolvers<void>();
      track(spyOn(globalThis, "setTimeout").mockImplementation(((cb: () => void, ms?: number) => {
        if (lsofCalls.length === 1 && fire === null) { fire = cb; deadlineSet.resolve(); return 0; }
        return realSetTimeout(cb, ms);
      }) as unknown as typeof setTimeout));
      const pending = held();
      await deadlineSet.promise;
      fire!();
      expect(await pending).toBeNull();
      expect(kills).toEqual(["SIGKILL"]);
    });
  });

  it.each([["personal", true], [null, false], ["personal", false]] as const).skipIf(process.platform !== "linux")(
    "reads the open %s omp transcript when herdr supplies argv=%s",
    async (profile, includeArgv) => {
      const agentDir = profile === null ? join(home, ".omp/agent") : join(home, ".omp/profiles", profile, "agent");
      const omp = await standIn(profile === null ? [] : ["--profile", profile], [writeTranscript(join(agentDir, "sessions/-project/2026-10-01_s1.jsonl"), pane.cwd!)]);
      processes = [{ pid: omp.pid, name: "omp", ...(includeArgv ? { argv: omp.argv } : {}) }];
      for (const session of [undefined, otherAgent]) { agentSession = session; expect(await chat()).toEqual(synthetic); }
    },
  );

  linuxIt("does not trust the omp name when its argv is inaccessible or belongs to another executable", async () => {
    for (const pid of [2147483647, process.pid]) { processes = [{ pid, name: "omp" }]; await expect(paneConversation(pane.pane_id)).rejects.toThrow("no_session_path"); }
  });

  linuxIt("uses the bounded probe without synchronous environ reads across failed, native, and tmux cases", async () => {
    const path = storeTranscript(pane.cwd!);
    const failProbe = track(spyOn(ompProbe, "ompProcessMemory").mockResolvedValue(null));
    processes = [{ pid: process.pid, argv: ["omp"] }];
    agentSession = agentPath(path);
    await unavailable();
    const { environ, files } = forbidSyncEnviron();
    failProbe.mockClear();
    expect(await heldPath()).toBeNull();
    expect(failProbe).toHaveBeenCalledWith(process.pid, false);
    expect(environ).not.toHaveBeenCalled();
    failProbe.mockRestore();

    const omp = await standIn([], [path]);
    const wsl = track(spyOn(ompProbe, "isWsl").mockReturnValue(false));
    const nativeProbe = track(spyOn(ompProbe, "ompProcessMemory").mockImplementation(readProcess));
    only(omp);
    expect(await heldPath()).toBe(path);
    expect(nativeProbe).toHaveBeenCalledWith(omp.pid, false);
    expect(environ).not.toHaveBeenCalled();
    expect(files.mock.calls.some(([f]) => String(f).endsWith("/environ"))).toBe(false);
    wsl.mockRestore(); nativeProbe.mockRestore();

    writeTmux("%4242", path);
    const tmuxProbe = track(spyOn(ompProbe, "ompProcessMemory").mockResolvedValue({ argv: ["omp"], environ: [`HOME=${home}`, "TMUX=/tmp/tmux-1/default,1,0", "TMUX_PANE=%4242"] }));
    processes = [{ pid: process.pid, name: "omp" }];
    expect(await heldPath()).toBe(path);
    expect(tmuxProbe).toHaveBeenCalledWith(process.pid, true);
    expect(environ).not.toHaveBeenCalled();
    expect(files.mock.calls.some(([f]) => String(f).endsWith("/environ"))).toBe(false);
  });

  linuxIt("finds a moved store's session through the held file, the breadcrumb and herdr's path", async () => {
    const own = join(home, "own-sessions"), path = writeTranscript(join(own, "2026-10-01_s1.jsonl"), pane.cwd!);
    for (const [options, env] of [[[], { PI_CODING_AGENT_SESSION_DIR: own }], [["--session-dir", own], {}], [[`--session-dir=${own}/`], {}]] as const) {
      only(await standIn([...options], [path], { env }));
      for (const session of [undefined, otherAgent, agentPath(path)]) { agentSession = session; expect(await chat()).toEqual(synthetic); }
      await reapAll();
    }
    const data = join(home, "xdg-data"), state = join(home, "xdg-state");
    mkdirSync(join(data, "omp"), { recursive: true }); mkdirSync(join(state, "omp", "terminal-sessions"), { recursive: true });
    only(await standIn([], [], { env: { PI_CODING_AGENT_SESSION_DIR: own, XDG_DATA_HOME: data, XDG_STATE_HOME: state, ...tmuxEnv("%4260") } }));
    agentSession = undefined;
    writeTmux("%4260", path);
    expect(await heldPath()).toBeNull();
    writeFileSync(join(state, "omp/terminal-sessions/tmux-%4260"), `${pane.cwd}\n${path}\n`);
    expect(await chat()).toEqual(synthetic);
    await reapAll();
    const custom = join(home, "custom-agent");
    const managed = writeTranscript(join(custom, "sessions", slug(pane.cwd!), "2026-10-02_s2.jsonl"), pane.cwd!);
    const xdgManaged = writeTranscript(join(data, "omp", "sessions", slug(pane.cwd!), "2026-10-03_s3.jsonl"), pane.cwd!);
    for (const [held, env] of [[managed, { PI_CODING_AGENT_DIR: custom }], [xdgManaged, { XDG_DATA_HOME: data }]] as const) {
      only(await standIn([], [held], { env }));
      for (const session of [undefined, agentPath(held)]) { agentSession = session; expect(await chat()).toEqual(synthetic); }
      await reapAll();
    }
  });

  linuxIt("holds herdr's path to the store the pane's omp process writes to", async () => {
    const own = join(home, "own-sessions"), mine = writeTranscript(join(own, "2026-10-01_s1.jsonl"), pane.cwd!);
    const decoy = writeTranscript(join(home, ".omp/agent/sessions", slug(pane.cwd!), "2026-10-02_decoy.jsonl"), pane.cwd!, { answer: "decoy answer" });
    const decoyChat = [synthetic[0], { kind: "text" as const, text: "decoy answer" }];
    agentSession = agentPath(decoy);
    only(await standIn(["--session-dir", own], [mine])); expect(await chat()).toEqual(synthetic); await reapAll();
    only(await standIn([], [], { env: { PI_CODING_AGENT_SESSION_DIR: own } })); await unavailable(); await reapAll();
    only(await standIn(["--profile", "other"], [])); await unavailable(); await reapAll();
    const elsewhere = writeTranscript(join(own, "2026-10-03_s3.jsonl"), join(home, "elsewhere"), { answer: "decoy answer" });
    only(await standIn(["--session-dir", own], [])); agentSession = agentPath(elsewhere); await unavailable(); await reapAll();
    only(await standIn([], [])); agentSession = agentPath(decoy); expect(await chat()).toEqual(decoyChat); await reapAll();
    processes = []; expect(await chat()).toEqual(decoyChat);
  });

  linuxIt("refuses links out of the store and session versions omp does not read", async () => {
    const env = tmuxEnv("%4261");
    const outside = writeTranscript(join(home, ".omp/agent/sessions", slug(pane.cwd!), "2026-10-01_s1.jsonl"), pane.cwd!);
    const nested = join(home, ".omp/agent/sessions/private"); mkdirSync(nested, { recursive: true });
    const linked = join(nested, "2026-10-01_s1.jsonl"); symlinkSync(outside, linked);
    only(await standIn(["--session-dir", nested], [linked], { env }));
    writeTmux("%4261", linked);
    expect(await heldPath()).toBeNull();
    for (const value of [linked, outside]) { agentSession = agentPath(value); await unavailable(); }
    await reapAll();
    const own = join(home, "own-sessions");
    const subagent = writeTranscript(join(own, "2026-10-02_s2", "task.jsonl"), pane.cwd!);
    symlinkSync(outside, join(own, "2026-10-02_s2.jsonl"));
    only(await standIn(["--session-dir", own], [subagent], { env }));
    writeTmux("%4261", subagent); agentSession = undefined;
    expect(await heldPath()).toBeNull();
    await reapAll();
    const future = writeTranscript(join(own, "2026-10-03_s3.jsonl"), pane.cwd!, { version: 4 });
    only(await standIn(["--session-dir", own], [future], { env }));
    writeTmux("%4261", future);
    expect(await heldPath()).toBeNull();
    agentSession = agentPath(future); await unavailable();
    writeTranscript(future, pane.cwd!); expect(await chat()).toEqual(synthetic);
  });

  linuxIt("reads moved/unwritten/gone-folder paths and prefers the live directory over the launch directory", async () => {
    const own = join(home, "own-sessions"), path = writeTranscript(join(own, "2026-10-01_s1.jsonl"), pane.cwd!);
    only(await standIn([], [], { env: { PI_CODING_AGENT_SESSION_DIR: own } }));
    expect(await heldPath()).toBeNull();
    agentSession = agentPath(path); expect(await chat()).toEqual(synthetic);
    agentSession = agentPath(join(own, "2026-10-02_s2.jsonl"));
    forgetTranscriptState();
    expect(await paneConversation(pane.pane_id)).toMatchObject({ source: "omp-transcript", turns: [], history_id: "unwritten:2026-10-02_s2" });
    await reapAll();

    const gone = join(home, "gone");
    only(await standIn([], []));
    agentSession = agentPath(writeTranscript(join(home, ".omp/agent/sessions", slug(gone), "2026-10-01_s1.jsonl"), gone));
    expect(await chat()).toEqual(synthetic);
    await reapAll();

    const a = join(home, "A"), b = join(home, "B"); mkdirSync(a); mkdirSync(b);
    const old = writeTranscript(join(own, "2026-10-01_old.jsonl"), a, { answer: "decoy answer" });
    const current = writeTranscript(join(own, "2026-10-02_current.jsonl"), b);
    const omp = await standIn(["--cwd", a, "--session-dir", own], [current], { moveTo: b });
    only(omp); pane.foreground_cwd = liveDir(omp.pid);
    agentSession = agentPath(old); expect(await chat()).toEqual(synthetic);
    agentSession = agentPath(writeTranscript(join(own, "2026-10-03_named.jsonl"), b, { answer: "named answer" }));
    expect(await chat()).toEqual([synthetic[0], { kind: "text", text: "named answer" }]);
  });

  linuxIt("hides chat when an agent process's argv/env cannot be read or processes keep different stores", async () => {
    const plain = await standIn([], [storeTranscript(pane.cwd!)]);
    const unread = await standIn(["--session-dir", join(home, "other")], []);
    const read = readProcess;
    const partialProbe = track(spyOn(ompProbe, "ompProcessMemory").mockImplementation(async (p: number, argv: boolean) => (p === unread.pid ? null : read(p, argv))));
    processes = [{ pid: plain.pid, name: "omp", argv: plain.argv }, { pid: unread.pid, name: "omp" }];
    agentSession = agentPath(storeTranscript(pane.cwd!));
    await unavailable();
    expect(await heldPath()).toBeNull();
    processes = [{ pid: unread.pid, name: "omp" }];
    await unavailable();
    await reapAll();
    only(await standIn([], [storeTranscript(pane.cwd!)]));
    processes.push({ pid: unread.pid, name: "omp" });
    expect(await chat()).toEqual(synthetic);
    partialProbe.mockRestore();
    await reapAll();

    const a = join(home, "a"), b = join(home, "b");
    const mine = writeTranscript(join(a, "2026-10-01_s1.jsonl"), pane.cwd!);
    const theirs = writeTranscript(join(b, "2026-10-01_s2.jsonl"), pane.cwd!);
    const first = await standIn([], [mine], { env: { PI_CODING_AGENT_SESSION_DIR: a } });
    const second = await standIn([], [theirs], { env: { PI_CODING_AGENT_SESSION_DIR: b } });
    processes = [first, second].map((o) => ({ pid: o.pid, name: "omp", argv: o.argv }));
    expect(await heldPath()).toBeNull();
    for (const value of [mine, theirs]) { agentSession = agentPath(value); await unavailable(); }
    only(first); agentSession = undefined; expect(await chat()).toEqual(synthetic);
    track(spyOn(ompProbe, "ompProcessMemory").mockResolvedValue(null));
    agentSession = agentPath(storeTranscript(pane.cwd!));
    await unavailable();
  });
});
