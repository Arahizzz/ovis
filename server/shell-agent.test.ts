import { afterEach, expect, it, jest, mock, spyOn } from "bun:test";
import { chmodSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import * as client from "./herdr/client.ts";
import { isGjcProcess } from "./gjc-runtime.ts";
import { AgentDetector, catalogLocator } from "./agent-catalog-detect.ts";
import { tempTracker, withTempDir } from "./server-test-helpers.ts";
import { agentPathProbe, loginPathProbe, paneShell, parseLoginAliases, parseLoginPath, powershellNativeArgs, shellAgentExecutable, ShellAgentLocator, shellCommandLine, startShellAgent, type LoginPathProbe, type LoginPathResult } from "./shell-agent.ts";
import { descendantArgv, descendantProcesses, parseProcessTable, windowsArgv, windowsProcessTable } from "./windows-processes.ts";

const tracker = tempTracker("ovis-shell-agent-path-");
afterEach(() => tracker.cleanup());

const writeExec = (path: string, body = "#!/bin/sh\nexit 0\n") => writeFileSync(path, body, { mode: 0o755 });
const touch = (file: string, content: string, sec: number) => { writeFileSync(file, content); utimesSync(file, sec, sec); };
const rcRuns = (home: string) => existsSync(join(home, "rc-runs")) ? readFileSync(join(home, "rc-runs"), "utf8").split("\n").filter(Boolean) : [];

async function withSilentWarn<T>(fn: (warn: ReturnType<typeof spyOn>) => Promise<T> | T): Promise<T> {
  const warn = spyOn(console, "warn").mockImplementation(() => undefined);
  try { return await fn(warn); } finally { warn.mockRestore(); }
}

function fixture(profile = "echo 'Welcome to the fixture shell'") {
  const root = tracker.make();
  const home = join(root, "home"), serviceBin = join(root, "service bin"), loginBin = join(root, "login bin");
  for (const dir of [home, serviceBin, loginBin]) mkdirSync(dir);
  const gjc = join(loginBin, "gjc");
  writeExec(gjc);
  const shell = join(root, "login-shell");
  writeExec(shell, [
    "#!/bin/sh",
    `if [ "$1" = "-l" ]; then PATH='${loginBin}:/usr/bin:/bin'; export PATH; shift; ${profile}; fi`,
    '[ "$1" = "-c" ] && exec /bin/sh -c "$2"',
    "exit 64\n",
  ].join("\n"));
  const env = { HOME: home, PATH: serviceBin };
  const servicePath = () => `${serviceBin}:/nonexistent`;
  return { root, home, serviceBin, loginBin, gjc, shell, env, servicePath, loginPath: `${loginBin}:/usr/bin:/bin` };
}

function rcFixture(rc = ":", shellName = "zsh") {
  const f = fixture();
  const rcBin = join(f.root, "rc bin");
  mkdirSync(rcBin);
  const gjc = join(rcBin, "gjc");
  writeExec(gjc);
  unlinkSync(f.gjc);
  const shell = join(f.root, shellName);
  writeExec(shell, [
    "#!/bin/sh",
    "PATH=/usr/bin:/bin",
    `while :; do case "$1" in -l) PATH="${f.loginBin}:$PATH"; shift;; -i) ${rc}; PATH="${rcBin}:$PATH"; shift;; *) break;; esac; done`,
    "export PATH",
    '[ "$1" = "-c" ] && exec /bin/sh -c "$2"',
    "exit 64\n",
  ].join("\n"));
  return { ...f, rcBin, gjc, shell, fullPath: `${rcBin}:${f.loginBin}:/usr/bin:/bin` };
}

const linuxLocator = (f: { servicePath: () => string }, probe: LoginPathProbe | null, now?: () => number) =>
  new ShellAgentLocator({ platform: "linux", servicePath: f.servicePath, probe, ...(now ? { now } : {}) });

function counted(probe: LoginPathProbe): { probe: LoginPathProbe; runs: () => number } {
  let runs = 0;
  return { probe: (signal) => { runs += 1; return probe(signal); }, runs: () => runs };
}

function manual() {
  let answer: (result: LoginPathResult) => void = () => { throw new Error("no run is waiting"); };
  const { probe, runs } = counted(() => new Promise((resolve) => { answer = resolve; }));
  return { probe, runs, found: (path: string) => answer({ path }), missed: (reason: string) => answer({ path: null, reason }) };
}

const once = (probe: LoginPathProbe): Promise<LoginPathResult> => probe(new AbortController().signal);

async function running(pid: number): Promise<boolean> {
  try { process.kill(pid, 0); } catch { return false; }
  const state = (await Bun.$`ps -o stat= -p ${pid}`.nothrow().text()).trim();
  return state !== "" && !state.startsWith("Z");
}

function fifo(file: string, timeoutMs = 5000): Promise<string> {
  if (Bun.spawnSync(["mkfifo", file]).exitCode !== 0) throw new Error(`mkfifo ${file} failed`);
  const text = readFile(file, "utf8");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      try { closeSync(openSync(file, constants.O_WRONLY | constants.O_NONBLOCK)); } catch { /* no reader yet */ }
      reject(new Error(`${file} was not written`));
    }, timeoutMs);
  });
  return Promise.race([text.then((said) => said.trim()), deadline]).finally(() => clearTimeout(timer));
}

function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(what)), ms); })]).finally(() => clearTimeout(timer));
}

it("tells a pane's shell from the program herdr reports in front", () => {
  for (const [program, expected] of [
    ["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "powershell"],
    ["C:\\Program Files\\PowerShell\\7\\pwsh.exe", "powershell"],
    ["C:\\Windows\\System32\\cmd.exe", "cmd"],
    ["/bin/zsh", "posix"],
  ] as const) expect(paneShell(program)).toBe(expected);
});

it("writes the line each shell runs as a command, not as a string", () => {
  const exe = "C:\\Users\\o'brien\\AppData\\Local\\gjc\\gjc.exe";
  expect(shellCommandLine("powershell", exe, ["--resume", "a b"])).toBe("& 'C:\\Users\\o''brien\\AppData\\Local\\gjc\\gjc.exe' '--resume' 'a b'");
  expect(shellCommandLine("cmd", "C:\\gjc\\gjc.exe", ["a b"])).toBe('"C:\\gjc\\gjc.exe" "a b"');
  expect(shellCommandLine("posix", "/usr/local/bin/gjc", ["it's"])).toBe("'/usr/local/bin/gjc' 'it'\\''s'");
  expect(shellCommandLine("cmd", "C:\\gjc\\gjc.exe", ["C:\\work\\", "--resume"])).toBe('"C:\\gjc\\gjc.exe" "C:\\work\\\\" "--resume"');
  for (const bad of ["%PATH%", 'say "hi"']) expect(() => shellCommandLine("cmd", "C:\\gjc\\gjc.exe", [bad])).toThrow();
});

it("gives a native program its arguments through Windows PowerShell 5.1 as they were, and none 5.1 would split or PowerShell 7 might change", () => {
  expect(powershellNativeArgs("powershell", ['say "hi"', "", "C:\\dir with space\\", "trail\\", "x y\\\\", 'a\\"b', "it's", "a\u00a0b\\", "a\ufeffb\\"])).toEqual([
    'say \\"hi\\"', '""', "C:\\dir with space\\\\", "trail\\", "x y\\\\\\\\", 'a\\\\\\"b', "it's", "a\u00a0b\\\\", "a\ufeffb\\",
  ]);
  expect(shellCommandLine("powershell", "codex", powershellNativeArgs("powershell", ["--", 'fix the "x" bug']))).toBe(`& 'codex' '--' 'fix the \\"x\\" bug'`);
  for (const arg of ['"fix the bug"', 'x="a b"', 'a"b c']) expect(() => powershellNativeArgs("powershell", [arg])).toThrow();
  expect(powershellNativeArgs("powershell", ['"a b" c', 'say "hi"'])).toEqual(['\\"a b\\" c', 'say \\"hi\\"']);
  expect(powershellNativeArgs("pwsh", ["--model", "a b", "trail\\", "it's"])).toEqual(["--model", "a b", "trail\\", "it's"]);
  for (const arg of ['say "hi"', "", "C:\\dir with space\\"]) expect(() => powershellNativeArgs("pwsh", [arg])).toThrow();
  for (const program of ["powershell", "pwsh"] as const) {
    for (const arg of ['fix "a&echo ran&b" now', "a&b", "x|y", "a<b", "a>b", "^caret", "%PATH%", "a b %OS%", "a & !OS!", "up ^ caret"]) {
      expect(() => powershellNativeArgs(program, [arg])).toThrow();
    }
    const settings = "C:\\Users\\R&D\\AppData\\Local\\ovis\\claude settings\\a.json";
    const quoted = [settings, "fix A & B", "x | y", "a < b > c"];
    expect(powershellNativeArgs(program, quoted)).toEqual(quoted);
    for (const args of [['x"', "a & calc & rem"], ['"', " & echo INJECTED & rem "], ["--append-system-prompt", 'a 12" screen', "--settings", settings], ["!Q!", "a & calc & rem"]]) {
      expect(() => powershellNativeArgs(program, args)).toThrow();
    }
  }
});

it("recognizes gjc as Windows reports it", () => {
  for (const [argv, expected] of [
    [["C:\\Users\\devsw\\AppData\\Local\\gjc\\gjc.exe"], true],
    [["C:\\Program Files\\nodejs\\node.exe", "C:\\tools\\gjc\\dist\\gjc.mjs"], true],
    [["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "-NoExit"], false],
    [["C:\\tools\\gjc-helper.exe"], false],
  ] as [string[], boolean][]) expect(isGjcProcess(argv)).toBe(expected);
});

it("finds what runs under a pane's shell in the process table", () => {
  const table = parseProcessTable(JSON.stringify([
    { ProcessId: 41948, ParentProcessId: 26540, ExecutablePath: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", CommandLine: "powershell.exe -NoExit" },
    { ProcessId: 12156, ParentProcessId: 41948, ExecutablePath: "C:\\Users\\devsw\\AppData\\Local\\gjc\\gjc.exe", CommandLine: '"C:\\Users\\devsw\\AppData\\Local\\gjc\\gjc.exe"' },
    { ProcessId: 700, ParentProcessId: 12156, ExecutablePath: null, CommandLine: '"C:\\Program Files\\nodejs\\node.exe" "C:\\x y\\tool.js" --flag' },
    { ProcessId: 9, ParentProcessId: 4, ExecutablePath: "C:\\other\\gjc.exe", CommandLine: "gjc.exe" },
    { ProcessId: "bad" },
  ]));
  const under = descendantArgv(table, 41948);
  expect(under).toEqual([["C:\\Users\\devsw\\AppData\\Local\\gjc\\gjc.exe"], ["C:\\Program Files\\nodejs\\node.exe", "C:\\x y\\tool.js", "--flag"]]);
  expect(under.some(isGjcProcess)).toBe(true);
  expect(descendantProcesses(table, 41948).map((entry) => entry.pid)).toEqual([12156, 700]);
  const reused = [
    { pid: 50, parent: 0, path: null, commandLine: "shell", started: 1000 },
    { pid: 51, parent: 50, path: null, commandLine: "child", started: 1001 },
    { pid: 52, parent: 50, path: null, commandLine: "stray", started: 10 },
    { pid: 53, parent: 52, path: null, commandLine: "under stray", started: 20 },
    { pid: 54, parent: 50, path: null, commandLine: "no start" },
  ];
  expect(descendantProcesses(reused, 50).map((entry) => entry.pid)).toEqual([51, 54]);
  expect(descendantArgv(table, 26540).length).toBe(3);
  expect(descendantArgv(table, 4242)).toEqual([]);
  expect(parseProcessTable("not json")).toEqual([]);
  expect(parseProcessTable(JSON.stringify({ ProcessId: 2, ParentProcessId: 1, ExecutablePath: null, CommandLine: "x", Started: 1790886000123 }))).toEqual([{ pid: 2, parent: 1, path: null, commandLine: "x", started: 1790886000123 }]);
  expect(windowsArgv('"C:\\a b\\x.exe" one "two three"')).toEqual(["C:\\a b\\x.exe", "one", "two three"]);
});

it("gives up on a process-table query that stalls, and kills it", async () => {
  const started = Date.now();
  expect(await windowsProcessTable(200, ["sleep", "30"])).toEqual([]);
  expect(Date.now() - started).toBeLessThan(5000);
  expect(await windowsProcessTable(5000, ["printf", '[{"ProcessId":2,"ParentProcessId":1,"ExecutablePath":null,"CommandLine":"x"}]'])).toEqual([{ pid: 2, parent: 1, path: null, commandLine: "x" }]);
});

it("reads the login PATH between its markers, whatever the profile prints around them", () => {
  expect(parseLoginPath("motd\n__OVIS_LOGIN_PATH__\n/a:/b\n__OVIS_LOGIN_PATH_END__\nbye\n")).toBe("/a:/b");
  for (const bad of ["/a:/b\n", "__OVIS_LOGIN_PATH__\n/a\nno end\n", "__OVIS_LOGIN_PATH__\n\n__OVIS_LOGIN_PATH_END__\n"]) expect(parseLoginPath(bad)).toBeNull();
});

it("finds an agent a pane's interactive shell puts on PATH (zsh's .zshrc), and keeps the login PATH where that shell gives none", async () => {
  const f = rcFixture();
  expect(await linuxLocator(f, loginPathProbe({ shell: f.shell, env: f.env })).executable("gjc")).toBeNull();
  expect(await once(agentPathProbe({ shell: f.shell, env: f.env }))).toEqual({ path: f.fullPath });
  expect(await linuxLocator(f, agentPathProbe({ shell: f.shell, env: f.env })).executable("gjc")).toBe(f.gjc);
  const plain = fixture();
  expect(await once(agentPathProbe({ shell: plain.shell, env: plain.env }))).toEqual({ path: plain.loginPath });
  const failing = fixture("exit 3");
  const failed = await once(agentPathProbe({ shell: failing.shell, env: failing.env }));
  expect(failed.path).toBeNull();
  expect(failed.path === null && failed.reason).toContain("exit 3");
});

it("runs the interactive shell once until asked to read it again, with the marker a profile can skip on", async () => {
  const f = rcFixture('echo "x$OVIS_PATH_PROBE" >> "$HOME/rc-runs"');
  const probe = agentPathProbe({ shell: f.shell, env: f.env, rereadGapMs: 0 });
  await Promise.all([once(probe), once(probe)]);
  expect(await once(probe)).toEqual({ path: f.fullPath });
  expect(rcRuns(f.home)).toEqual(["x1"]);
  probe.reread();
  await once(probe);
  expect(rcRuns(f.home)).toEqual(["x1", "x1"]);
  let clock = 0;
  const locator = linuxLocator(f, probe, () => clock);
  await locator.executable("gjc");
  clock += 120_000;
  await locator.executable("omo");
  expect(rcRuns(f.home)).toHaveLength(2);
  await locator.refresh(false);
  expect(rcRuns(f.home)).toHaveLength(2);
  await locator.refresh();
  expect(rcRuns(f.home)).toHaveLength(3);
  const locate = catalogLocator({ probe, servicePath: () => "/nonexistent" });
  expect(await locate("gjc")).toBe(f.gjc);
  expect(rcRuns(f.home)).toHaveLength(3);
  await locate.refresh?.();
  expect(rcRuns(f.home)).toHaveLength(4);
});

it("finds agents after a shell profile edit without rerunning an unchanged profile (#3731)", async () => {
  const f = rcFixture('echo x >> "$HOME/rc-runs"; . "$HOME/.zshrc"');
  const rc = join(f.home, ".zshrc"), bin = join(f.root, "new-agent-bin");
  mkdirSync(bin);
  const claude = join(bin, "claude"), omo = join(bin, "omo");
  for (const agent of [claude, omo]) writeExec(agent);
  touch(rc, "", 1);
  let clock = 0;
  const probe = agentPathProbe({ shell: f.shell, env: f.env, rereadGapMs: 0 });
  const options = { probe, servicePath: f.servicePath, now: () => clock };
  const locate = catalogLocator(options);
  const locator = new ShellAgentLocator({ ...options, platform: "linux" });
  const agents = (checkProfile = true) => Promise.all([locate("claude", checkProfile), locator.executable("omo", checkProfile)]);
  expect(await agents()).toEqual([null, null]);

  touch(rc, `export PATH="${bin}:$PATH"\n`, 2);
  clock += 6_000;
  expect(await agents()).toEqual([claude, omo]);
  expect(rcRuns(f.home)).toHaveLength(2);

  clock += 61_000;
  writeFileSync(join(f.home, ".bashrc"), "echo unrelated\n");
  expect(await agents()).toEqual([claude, omo]);
  expect(rcRuns(f.home)).toHaveLength(2);

  touch(rc, "", 3);
  clock += 61_000;
  expect(await agents(false)).toEqual([claude, omo]);
  expect(rcRuns(f.home)).toHaveLength(2);
  expect(await agents()).toEqual([null, null]);
  expect(rcRuns(f.home)).toHaveLength(3);
});

it("detects fish config edits, universal variables and a new conf.d script in XDG_CONFIG_HOME", async () => {
  const f = rcFixture('. "$XDG_CONFIG_HOME/fish/config.fish"; . "$XDG_CONFIG_HOME/fish/fish_variables"; for file in "$XDG_CONFIG_HOME"/fish/conf.d/*.fish; do [ ! -f "$file" ] || . "$file"; done', "fish");
  const config = join(f.root, "config"), dir = join(config, "fish"), conf = join(dir, "conf.d");
  mkdirSync(conf, { recursive: true });
  const rc = join(dir, "config.fish"), variables = join(dir, "fish_variables");
  touch(rc, 'export PATH="/old:$PATH"\n', 1);
  touch(variables, "", 1);
  utimesSync(conf, 1, 1);
  const probe = agentPathProbe({ shell: f.shell, env: { ...f.env, XDG_CONFIG_HOME: config }, rereadGapMs: 0 });
  const pathParts = async () => (await once(probe)).path?.split(":");
  expect(await pathParts()).toContain("/old");
  touch(rc, 'export PATH="/new:$PATH"\n', 2);
  expect(await pathParts()).toContain("/new");
  touch(variables, 'export PATH="/universal:$PATH"\n', 2);
  expect(await pathParts()).toContain("/universal");
  writeFileSync(join(conf, "agent.fish"), 'export PATH="/snippet:$PATH"\n');
  utimesSync(conf, 2, 2);
  expect(await pathParts()).toContain("/snippet");
});

it("does not return an obsolete cache when a profile edit supersedes a locator read", async () => {
  const f = fixture();
  const first = Promise.withResolvers<LoginPathResult>(), second = Promise.withResolvers<LoginPathResult>();
  const firstStarted = Promise.withResolvers<void>(), secondStarted = Promise.withResolvers<void>();
  let revision = 0;
  const probe: LoginPathProbe = Object.assign((_signal: AbortSignal, wanted?: number | null) => {
    if (wanted === 0) { firstStarted.resolve(); return first.promise; }
    secondStarted.resolve();
    return second.promise;
  }, { profileRevision: async () => revision });
  const locator = linuxLocator(f, probe);
  const prior = locator.executable("gjc");
  await firstStarted.promise;
  revision++;
  const latest = locator.executable("gjc");
  await secondStarted.promise;
  first.resolve({ path: null, reason: "obsolete PATH" });
  second.resolve({ path: f.loginBin });
  expect(await Promise.all([prior, latest])).toEqual([f.gjc, f.gjc]);
});

it("finishes a lookup superseded by a refresh queued during profile revision", async () => {
  const f = fixture();
  const revision = Promise.withResolvers<number>(), first = Promise.withResolvers<LoginPathResult>(), second = Promise.withResolvers<LoginPathResult>();
  const firstStarted = Promise.withResolvers<void>(), secondStarted = Promise.withResolvers<void>(), refreshChecking = Promise.withResolvers<void>();
  let checks = 0, runs = 0;
  const probe: LoginPathProbe = Object.assign(() => {
    if (++runs === 1) { firstStarted.resolve(); return first.promise; }
    secondStarted.resolve();
    return second.promise;
  }, { profileRevision: () => { if (++checks === 2) refreshChecking.resolve(); return revision.promise; } });
  const locator = linuxLocator(f, probe);
  const lookup = locator.executable("gjc"), refresh = locator.refresh();
  await refreshChecking.promise;
  revision.resolve(0);
  await Promise.all([firstStarted.promise, secondStarted.promise]);
  first.resolve({ path: null, reason: "obsolete PATH" });
  second.resolve({ path: f.loginBin });
  await refresh;
  const next = locator.executable("gjc");
  const pending = new Promise<string>((resolve) => setImmediate(() => resolve("lookup did not settle")));
  expect(await Promise.race([Promise.all([lookup, next]), pending])).toEqual([f.gjc, f.gjc]);
});

it("reads an edit that arrives while the interactive shell is still running (#3731)", async () => {
  const f = rcFixture('. "$HOME/.zshrc"');
  const rc = join(f.home, ".zshrc"), started = join(f.home, "started"), release = join(f.home, "release");
  const waiting = fifo(started);
  expect(Bun.spawnSync(["mkfifo", release]).exitCode).toBe(0);
  touch(rc, 'export PATH="/old:$PATH"; echo ready > "$HOME/started"; read -r _ < "$HOME/release"\n', 1);
  const probe = agentPathProbe({ shell: f.shell, env: f.env, rereadGapMs: 0, timeoutMs: 5_000 });
  const first = once(probe);
  await waiting;
  touch(rc, 'export PATH="/new:$PATH"\n', 2);
  const second = once(probe);
  await probe.profileRevision?.();
  expect(await Bun.spawn(["/bin/sh", "-c", 'echo go > "$1"', "sh", release], { timeout: 3_000 }).exited).toBe(0);
  expect((await first).path?.split(":")).toContain("/old");
  expect((await second).path?.split(":")).toContain("/new");
});

it("an interactive shell that outruns its time leaves the login PATH, is not run again within the gap, and says why, once", async () => {
  const f = rcFixture('echo x >> "$HOME/rc-runs"; sleep 30');
  await withSilentWarn(async (warn) => {
    const probe = agentPathProbe({ shell: f.shell, env: f.env, timeoutMs: 300, rereadGapMs: 60_000 });
    expect(await once(probe)).toEqual({ path: f.loginPath });
    expect(probe.problem()).toContain("timed out after 300 ms");
    expect(await once(probe)).toEqual({ path: f.loginPath });
    expect(await once(probe)).toEqual({ path: f.loginPath });
    expect(rcRuns(f.home)).toHaveLength(1);
    expect(warn.mock.calls.filter(([line]: unknown[]) => String(line).includes("interactive shell PATH not read"))).toHaveLength(1);
    expect(catalogLocator({ probe, servicePath: () => "/nonexistent" }).problem?.()).toContain("timed out");
  });
});

it("reads the interactive shell again behind a lookup after a run that timed out, so a slow first start does not hide its agents until a restart", async () => {
  const f = rcFixture('echo x >> "$HOME/rc-runs"; [ -e "$HOME/warm" ] || { : > "$HOME/warm"; sleep 30; }');
  const recovered = Promise.withResolvers<void>();
  const log = spyOn(console, "log").mockImplementation((line: unknown) => { if (String(line).includes("read after an earlier miss")) recovered.resolve(); });
  try {
    await withSilentWarn(async () => {
      const probe = agentPathProbe({ shell: f.shell, env: f.env, timeoutMs: 300, rereadGapMs: 0 });
      expect(await once(probe)).toEqual({ path: f.loginPath });
      expect(probe.problem()).toContain("timed out after 300 ms");
      expect(await once(probe)).toEqual({ path: f.loginPath });
      await within(recovered.promise, 5_000, "the interactive shell was not read again");
      expect(await once(probe)).toEqual({ path: f.fullPath });
      expect(probe.problem()).toBeNull();
      expect(rcRuns(f.home)).toHaveLength(2);
    });
  } finally { log.mockRestore(); }
});

it("never holds a lookup up while it reads an always slow interactive shell again", async () => {
  const f = rcFixture('echo x >> "$HOME/rc-runs"; [ -p "$HOME/retried" ] && echo again > "$HOME/retried"; sleep 30');
  await withSilentWarn(async () => {
    const probe = agentPathProbe({ shell: f.shell, env: f.env, timeoutMs: 3_000, rereadGapMs: 0 });
    expect(await once(probe)).toEqual({ path: f.loginPath });
    const retried = fifo(join(f.home, "retried"));
    expect(await within(once(probe), 1_500, "the lookup waited for the slow shell")).toEqual({ path: f.loginPath });
    expect(await retried).toBe("again");
    expect(await within(once(probe), 1_500, "the lookup waited for the slow shell")).toEqual({ path: f.loginPath });
  });
});

it("waits longer for the interactive shell than for the plain login shell's 2 s", async () => {
  const f = rcFixture("sleep 2.5");
  expect(await once(agentPathProbe({ shell: f.shell, env: f.env }))).toEqual({ path: f.fullPath });
}, 20_000);

it("a reread asked for while a run is out gets a run that starts after it, and rereads within the gap share one", async () => {
  const f = rcFixture('echo x >> "$HOME/rc-runs"; [ -e "$HOME/added" ] || return 0 2>/dev/null || exit 0');
  const probe = agentPathProbe({ shell: f.shell, env: f.env, rereadGapMs: 0 });
  const first = once(probe);
  writeFileSync(join(f.home, "added"), "");
  probe.reread();
  const second = once(probe);
  await first;
  expect((await second).path).toBe(f.fullPath);
  expect(rcRuns(f.home)).toHaveLength(2);
  const gapped = agentPathProbe({ shell: f.shell, env: f.env, rereadGapMs: 300 });
  await once(gapped);
  for (let i = 0; i < 5; i++) gapped.reread();
  const asked = [once(gapped), once(gapped)];
  gapped.reread();
  asked.push(once(gapped));
  await Promise.all(asked);
  expect(rcRuns(f.home)).toHaveLength(4);
});

it("never takes a relative PATH entry a .zshrc adds, which would make the server's folder an agent's", async () => {
  const f = rcFixture();
  const shell = join(f.root, "relative-shell");
  writeExec(shell, `#!/bin/sh\nPATH='${relative(process.cwd(), f.rcBin)}:${f.loginPath}'; export PATH\n[ "$1" = "-l" ] && shift\n[ "$1" = "-c" ] && exec /bin/sh -c "$2"\nexit 64\n`);
  expect(await linuxLocator(f, loginPathProbe({ shell, env: f.env })).executable("gjc")).toBeNull();
  expect(await catalogLocator({ probe: loginPathProbe({ shell, env: f.env }), servicePath: () => "/nonexistent" })("gjc")).toBeNull();
});

it("reads an alias zsh or bash printed as its path, and none that is more than one plain path", () => {
  const printed = (lines: string[]) => ["__OVIS_ALIASES__", ...lines, "__OVIS_ALIASES_END__"].join("\n");
  expect(parseLoginAliases(printed([
    "__OVIS_ALIAS__ claude", "claude=/Users/me/.claude/local/claude",
    "__OVIS_ALIAS__ codex", "alias codex='~/bin/codex'",
    "__OVIS_ALIAS__ gemini", "gemini='gemini --yolo'",
    "__OVIS_ALIAS__ amp", "alias amp='$HOME/bin/amp'",
    "__OVIS_ALIAS__ kimi", "bash: alias: kimi: not found",
    "__OVIS_ALIAS__ qwen", "other=/bin/qwen",
    "__OVIS_ALIAS__ pi", "pi=relative/pi",
  ]), "/Users/me")).toEqual({ claude: "/Users/me/.claude/local/claude", codex: "/Users/me/bin/codex" });
  expect(parseLoginAliases(printed(["__OVIS_ALIAS__ codex", "codex='~/bin/codex'"]), "")).toEqual({});
  expect(parseLoginAliases("__OVIS_ALIAS__ claude\nclaude=/bin/claude\n", "/home/me")).toEqual({});
});

for (const name of ["bash", "zsh"]) {
  const shell = Bun.which(name) ?? "";
  it.skipIf(shell === "" || process.platform === "win32")(`finds an agent ${name} reaches only through an alias as the file it names, never running it (#3727)`, async () => {
    await withTempDir("ovis-alias-", async (home) => {
      const ran = join(home, "ran");
      for (const file of [".claude/local/claude", "bin/codex", "bin/gemini", "bin/amp"]) {
        mkdirSync(join(home, file, ".."), { recursive: true });
        writeExec(join(home, file), `#!/bin/sh\necho "$0" >> '${ran}'\n`);
      }
      const rc = "alias claude=~/.claude/local/claude\nalias codex='~/bin/codex'\nalias gemini='~/bin/gemini --yolo'\nalias amp='$HOME/bin/amp'\n";
      const rcFile = join(home, name === "zsh" ? ".zshrc" : ".bash_profile");
      writeFileSync(rcFile, rc);
      const mkLocate = (path: string, aliases: string[]) => catalogLocator({ probe: agentPathProbe({ shell, env: { HOME: home, ZDOTDIR: home, PATH: path }, aliases }), servicePath: () => "/nonexistent" });
      const locate = mkLocate("/usr/bin:/bin", ["claude", "codex", "gemini", "amp", "kimi"]);
      expect(await locate("claude")).toBe(join(home, ".claude/local/claude"));
      expect(await locate("codex")).toBe(join(home, "bin/codex"));
      for (const other of ["gemini", "amp", "kimi"]) expect(await locate(other)).toBeNull();
      expect(locate.alias?.("claude")).toBe(join(home, ".claude/local/claude"));
      expect(await new AgentDetector({ home, locate }).aliasTarget("claude")).toBe(join(home, ".claude/local/claude"));
      mkdirSync(join(home, "path"), { recursive: true });
      writeExec(join(home, "path/claude"), "#!/bin/sh\n");
      const withPath = `${join(home, "path")}:/usr/bin:/bin`;
      for (const extra of ["", `alias claude=${join(home, "path/claude")}\n`]) {
        if (extra) writeFileSync(rcFile, rc + extra);
        const onPath = mkLocate(withPath, ["claude"]);
        expect(await onPath("claude")).toBe(join(home, "path/claude"));
        expect(await new AgentDetector({ home, locate: onPath }).aliasTarget("claude")).toBeNull();
      }
      expect(existsSync(ran)).toBe(false);
    });
  });
}

it("service miss resolves the same executable for offer and start", async () => {
  const f = fixture();
  expect(shellAgentExecutable("gjc", "linux", f.servicePath())).toBeNull();
  const { probe, runs } = counted(loginPathProbe({ shell: f.shell, env: f.env }));
  const locator = linuxLocator(f, probe);
  await expect(startShellAgent("gjc", "w1-1", [], { locator: linuxLocator(f, null) })).rejects.toThrow("not on this server's PATH");
  expect(await locator.executable("gjc")).toBe(f.gjc);
  expect(await locator.executable("omo")).toBeNull();
  expect(await locator.executable("claude")).toBeNull();
  const sent: string[] = [];
  const rpc = spyOn(client, "herdrRpc").mockImplementation((async (method: string, params: { text?: string }) => {
    if (method === "pane.send_text") { sent.push(params.text ?? ""); return {}; }
    if (method === "pane.process_info") return { process_info: { shell_pid: 7, foreground_processes: sent.length === 0 ? [] : [{ pid: 4242, argv: [f.gjc, "it's"] }] } };
    throw new Error(`unexpected ${method}`);
  }) as typeof client.herdrRpc);
  try { expect(await startShellAgent("gjc", "w1-1", ["it's"], { locator, timeoutMs: 5000 })).toBe(4242); } finally { rpc.mockRestore(); }
  expect(sent).toEqual([`${shellCommandLine("posix", f.gjc, ["it's"])}\r`]);
  expect(runs()).toBe(1);
});

it("types Command Code only if herdr's own idle shell is still in front after executable lookup", async () => {
  const f = fixture();
  const executable = join(f.loginBin, "cmd");
  writeExec(executable);
  const { probe, found } = manual();
  const locator = linuxLocator(f, probe);
  const typed: string[] = [];
  let front = { pid: 7, argv: ["/bin/bash", "--noprofile", "--norc"] };
  const rpc = spyOn(client, "herdrRpc").mockImplementation((async (method: string, params: { text?: string }) => {
    if (method === "pane.send_text") { typed.push(params.text ?? ""); front = { pid: 4242, argv: ["command-code"] }; return {}; }
    if (method === "pane.process_info") return { process_info: { shell_pid: 7, foreground_process_group_id: front.pid, foreground_processes: [front] } };
    throw new Error(`unexpected ${method}`);
  }) as typeof client.herdrRpc);
  try {
    const started = startShellAgent("cmd", "w1-1", ["a b"], { locator });
    front = { pid: 8, argv: ["vim"] };
    found(f.loginBin);
    await expect(started).rejects.toMatchObject({ code: "agent_pane_busy" });
    expect(typed).toEqual([]);
    front = { pid: 7, argv: ["/bin/bash", "--noprofile", "--norc"] };
    expect(await startShellAgent("cmd", "w1-1", ["a b"], { locator })).toBe(4242);
    expect(typed).toEqual([`${shellCommandLine("posix", executable, ["a b"])}\r`]);
  } finally { rpc.mockRestore(); await locator.stop(); }
});

it("finds a kind installed on the kept login PATH after a miss, with no new login shell", async () => {
  const f = fixture();
  const { probe, runs } = counted(async () => ({ path: `${f.loginBin}:/usr/bin` }));
  const locator = linuxLocator(f, probe);
  expect(await locator.executable("omo")).toBeNull();
  writeExec(join(f.loginBin, "omo"), "#!/bin/sh\n");
  expect(await locator.executable("omo")).toBe(join(f.loginBin, "omo"));
  expect(runs()).toBe(1);
});

it("a refresh asked for while a run is out runs a new one after it, which every later read waits for", async () => {
  const f = fixture();
  const { probe, runs, found } = manual();
  let clock = 0;
  const locator = linuxLocator(f, probe, () => clock);
  const first = locator.executable("omo"), refreshed = locator.refresh();
  found(`${f.root}:/usr/bin`);
  expect(await first).toBeNull();
  writeExec(join(f.loginBin, "omo"), "#!/bin/sh\n");
  expect(runs()).toBe(2);
  found(`${f.loginBin}:/usr/bin`);
  await refreshed;
  expect(await locator.executable("omo")).toBe(join(f.loginBin, "omo"));
  expect(runs()).toBe(2);
});

it("runs no login shell until asked, and again only once its answer is older than the TTL", async () => {
  const f = fixture();
  const { probe, runs } = counted(async () => ({ path: `${f.loginBin}:/usr/bin` }));
  jest.useFakeTimers();
  try {
    const locator = linuxLocator(f, probe);
    jest.advanceTimersByTime(24 * 60 * 60_000);
    expect(runs()).toBe(0);
    writeExec(join(f.serviceBin, "omo"), "#!/bin/sh\n");
    expect(await locator.executable("omo")).toBe(join(f.serviceBin, "omo"));
    expect(await locator.executable("claude")).toBeNull();
    expect(runs()).toBe(0);
    expect(await locator.executable("gjc")).toBe(f.gjc);
    expect(runs()).toBe(1);
    jest.advanceTimersByTime(59_999);
    expect(await locator.executable("gjc")).toBe(f.gjc);
    expect(runs()).toBe(1);
    jest.advanceTimersByTime(10 * 60_000);
    expect(runs()).toBe(1);
    expect(await locator.executable("gjc")).toBe(f.gjc);
    expect(runs()).toBe(2);
  } finally { jest.useRealTimers(); }
});

it("concurrent callers share one probe", async () => {
  const f = fixture();
  const { probe, runs, found, missed } = manual();
  let clock = 0;
  const locator = linuxLocator(f, probe, () => clock);
  const reads = Promise.all([...Array.from({ length: 8 }, () => locator.executable("gjc")), locator.executable("omo")]);
  expect(runs()).toBe(1);
  found(`${f.loginBin}:/usr/bin`);
  expect(await reads).toEqual([...Array.from({ length: 8 }, () => f.gjc), null]);
  expect(await locator.executable("gjc")).toBe(f.gjc);
  expect(await locator.executable("omo")).toBeNull();
  expect(runs()).toBe(1);
  clock += 60_000;
  const stale = Promise.all(Array.from({ length: 5 }, () => locator.executable("gjc")));
  expect(runs()).toBe(2);
  found(`${f.loginBin}:/usr/bin`);
  expect(await stale).toEqual(Array.from({ length: 5 }, () => f.gjc));

  unlinkSync(f.gjc);
  writeExec(join(f.root, "gjc"), "#!/bin/sh\n");
  expect(await locator.executable("gjc")).toBeNull();
  expect(runs()).toBe(2);
  const nextRead = (path: string) => { clock += 60_000; const p = locator.executable("gjc"); found(path); return p; };
  expect(await nextRead(`${f.loginBin}:/usr/bin`)).toBeNull();
  writeExec(f.gjc, "#!/bin/sh\n");
  expect(await locator.executable("gjc")).toBe(f.gjc);
  expect(runs()).toBe(3);
  expect(await nextRead(`${f.loginBin}:/usr/bin`)).toBe(f.gjc);
  chmodSync(f.gjc, 0o644);
  expect(await nextRead(`${f.loginBin}:relative`)).toBeNull();
  chmodSync(f.gjc, 0o755);
  clock += 60_000;
  const read = locator.executable("gjc");
  await withSilentWarn(async () => { missed("fixture miss"); expect(await read).toBeNull(); });
  expect(runs()).toBe(6);
  for (const name of ["gjc", "omo"]) writeExec(join(f.serviceBin, name), "#!/bin/sh\n");
  clock += 60_000;
  expect(await locator.executable("gjc")).toBe(join(f.serviceBin, "gjc"));
  expect(runs()).toBe(6);
});

it("says why the login shell gave no PATH once each time the reason changes", async () => {
  const f = fixture();
  const answers: (LoginPathResult | Error)[] = [
    { path: null, reason: "reason-a" }, { path: null, reason: "reason-a" }, { path: null, reason: "reason-a" },
    { path: null, reason: "reason-b" }, { path: `${f.loginBin}:/usr/bin` }, { path: `${f.loginBin}:/usr/bin` },
    { path: null, reason: "reason-b" }, { path: null, reason: "reason-b" },
    new Error("reason-c"), new Error("reason-c"),
  ];
  const probe: LoginPathProbe = async () => { const next = answers.shift()!; if (next instanceof Error) throw next; return next; };
  let clock = 0;
  const locator = linuxLocator(f, probe, () => clock);
  await withSilentWarn(async (warn) => {
    const results: (string | null)[] = [];
    for (let round = 0; round < 10; round += 1) { results.push(await locator.executable("gjc")); clock += 60_000; }
    expect(answers).toHaveLength(0);
    expect(results).toEqual([null, null, null, null, f.gjc, f.gjc, null, null, null, null]);
    expect(warn.mock.calls.map(([line]: unknown[]) => ["reason-a", "reason-b", "reason-c"].filter((r) => String(line).includes(r)))).toEqual([["reason-a"], ["reason-b"], ["reason-b"], ["reason-c"]]);
    for (const [line] of warn.mock.calls) expect(String(line)).not.toContain(f.loginBin);
  });
});

it("hung or oversized login probe is killed and reaped, and each miss says why", async () => {
  const hung = fixture('sleep 30 & echo $! > "$HOME/child.pid"; echo $$ > "$HOME/shell.pid"; wait');
  const pidsWritten = Promise.all([fifo(join(hung.home, "child.pid")), fifo(join(hung.home, "shell.pid"))]);
  const stop = new AbortController();
  const stopping = loginPathProbe({ shell: hung.shell, env: hung.env, timeoutMs: 60_000 })(stop.signal);
  const pids = (await pidsWritten).map(Number);
  for (const pid of pids) expect(pid).toBeGreaterThan(0);
  stop.abort();
  expect((await stopping).path).toBeNull();
  for (const pid of pids) expect(await running(pid)).toBe(false);
  const started = Date.now();
  const timedOut = await once(loginPathProbe({ shell: hung.shell, env: hung.env, timeoutMs: 300 }));
  expect(timedOut.path).toBeNull();
  expect(Date.now() - started).toBeLessThan(5000);

  let flooded!: LoginPathResult;
  for (const [idx, body] of [
    "head -c 200000 /dev/zero | tr '\\\\0' x",
    "head -c 200000 /dev/zero | tr '\\\\0' x >&2",
    "head -c 40000 /dev/zero | tr '\\\\0' x; head -c 40000 /dev/zero | tr '\\\\0' y >&2",
  ].entries()) {
    const f = fixture(`echo $$ > "$HOME/shell.pid"; ${body}`);
    const res = await once(loginPathProbe({ shell: f.shell, env: f.env, timeoutMs: 5000 }));
    if (idx === 0) flooded = res;
    expect(res.path).toBeNull();
    const pid = Number(readFileSync(join(f.home, "shell.pid"), "utf8"));
    expect(pid).toBeGreaterThan(0);
    expect(await running(pid)).toBe(false);
  }

  const chatty = fixture("echo 'PATH=/not/this'; echo __OVIS_LOGIN_PATH_END__");
  expect(await once(loginPathProbe({ shell: chatty.shell, env: chatty.env }))).toEqual({ path: chatty.loginPath });
  const missing = await once(loginPathProbe({ shell: join(chatty.root, "no-such-shell"), env: chatty.env }));
  expect(missing.path).toBeNull();
  const failing = fixture("exit 3");
  const failed = await once(loginPathProbe({ shell: failing.shell, env: failing.env }));
  expect(failed.path).toBeNull();
  const reasons = [timedOut, flooded, missing, failed].map((result) => result.path === null ? result.reason : "");
  expect(new Set(reasons).size).toBe(4);
  for (const reason of reasons) expect(reason).not.toBe("");
  expect(reasons[2]).toContain("ENOENT");
  expect(reasons[3]).toContain("exit 3");
  const locator = linuxLocator(hung, loginPathProbe({ shell: hung.shell, env: hung.env, timeoutMs: 300 }));
  await withSilentWarn(async (warn) => {
    expect(await locator.executable("gjc")).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });
  await locator.stop();
});

it("answers a shell SIGKILL does not end within the bound, and reaps it once it exits", async () => {
  const f = fixture('echo $$ > "$HOME/shell.pid"; exec sleep 30');
  const shellPid = fifo(join(f.home, "shell.pid"));
  const realKill = process.kill.bind(process);
  let stuck = true, pid = 0;
  const groupKilled = Promise.withResolvers<void>();
  const kill = spyOn(process, "kill").mockImplementation(((target: number, signal?: string | number) => {
    if (stuck) return true;
    if (target === -pid && signal === "SIGKILL") groupKilled.resolve();
    return realKill(target, signal);
  }) as typeof process.kill);
  try {
    const answer = once(loginPathProbe({ shell: f.shell, env: f.env, timeoutMs: 300, graceMs: 200 }));
    pid = Number(await shellPid);
    expect((await within(answer, 5000, "the probe waited on a shell SIGKILL did not end")).path).toBeNull();
    expect(await running(pid)).toBe(true);
    stuck = false;
    realKill(pid, "SIGKILL");
    await within(groupKilled.promise, 5000, "the shell's exit was never handled");
    expect(() => realKill(pid, 0)).toThrow();
  } finally {
    stuck = false;
    kill.mockRestore();
    if (pid > 0) try { realKill(pid, "SIGKILL"); } catch { }
  }
});

it.skipIf(Bun.which("setsid") === null)("reads the PATH printed after the shell exited, before its output closed", async () => {
  const afterExit = (before: string) => fixture(`mkfifo "$HOME/left"; setsid /bin/sh -c 'echo > "$HOME/left"; while kill -0 "$0" 2>/dev/null; do :; done; ${before} exec /bin/sh -c "$1"' "$$" "$2" & read _ < "$HOME/left"; exit 0`);
  const f = afterExit("");
  expect(await once(loginPathProbe({ shell: f.shell, env: f.env, timeoutMs: 5000 }))).toEqual({ path: f.loginPath });
  const flood = afterExit("yes x | head -c 200000;");
  expect((await once(loginPathProbe({ shell: flood.shell, env: flood.env, timeoutMs: 5000 }))).path).toBeNull();
});

it.skipIf(Bun.which("setsid") === null)("answers with the PATH when a process outside the group keeps the output open", async () => {
  const f = fixture('mkfifo "$HOME/left"; setsid /bin/sh -c \'echo > "$HOME/left"; exec sleep 30\' & echo $! > "$HOME/held.pid"; read _ < "$HOME/left"');
  let held = 0;
  try {
    const result = await once(loginPathProbe({ shell: f.shell, env: f.env, timeoutMs: 2000, graceMs: 100 }));
    held = Number(readFileSync(join(f.home, "held.pid"), "utf8"));
    expect(result).toEqual({ path: f.loginPath });
    expect(await running(held)).toBe(true);
  } finally {
    if (held === 0 && existsSync(join(f.home, "held.pid"))) held = Number(readFileSync(join(f.home, "held.pid"), "utf8"));
    if (held > 0) try { process.kill(held, "SIGKILL"); } catch { }
  }
});

it("clears every timer it set once it answered", async () => {
  const f = fixture();
  const set = spyOn(globalThis, "setTimeout"), cleared = spyOn(globalThis, "clearTimeout");
  try {
    expect(await once(loginPathProbe({ shell: f.shell, env: f.env, graceMs: 1000 }))).toEqual({ path: f.loginPath });
    const timers = set.mock.results.map((result) => result.value as unknown);
    expect(timers.length).toBeGreaterThanOrEqual(2);
    const clearedTimers = new Set(cleared.mock.calls.map(([timer]) => timer as unknown));
    for (const timer of timers) expect(clearedTimers.has(timer)).toBe(true);
  } finally { set.mockRestore(); cleared.mockRestore(); }
});

it("Windows does not invoke a Unix login shell", async () => {
  const f = fixture();
  const probe = mock<LoginPathProbe>(async () => ({ path: f.loginBin }));
  const locator = new ShellAgentLocator({ platform: "win32", servicePath: f.servicePath, probe });
  expect(await locator.executable("gjc")).toBeNull();
  writeExec(join(f.serviceBin, "gjc"), "#!/bin/sh\n");
  expect(await locator.executable("gjc")).toBe(join(f.serviceBin, "gjc"));
  expect(probe).not.toHaveBeenCalled();
  expect(await new ShellAgentLocator({ platform: "win32", servicePath: f.servicePath }).executable("omo")).toBeNull();
});

it("stop cancels refresh without leaking a child", async () => {
  const f = fixture('echo $$ > "$HOME/shell.pid"; exec sleep 30');
  const shellPid = fifo(join(f.home, "shell.pid"));
  const { probe, runs } = counted(loginPathProbe({ shell: f.shell, env: f.env, timeoutMs: 30_000 }));
  let clock = 0;
  const locator = linuxLocator(f, probe, () => clock);
  await withSilentWarn(async (warn) => {
    const read = locator.executable("gjc");
    const pid = Number(await shellPid);
    expect(await running(pid)).toBe(true);
    const started = Date.now();
    await locator.stop();
    expect(Date.now() - started).toBeLessThan(5000);
    expect(await running(pid)).toBe(false);
    expect(await read).toBeNull();
    clock += 60 * 60_000;
    expect(await locator.executable("gjc")).toBeNull();
    expect(runs()).toBe(1);
    expect(warn).not.toHaveBeenCalled();
  });
});

it("offers OmO on Windows when its launcher is on PATH", () => {
  const which = spyOn(Bun, "which").mockReturnValue("C:\\tools\\omo.exe");
  try {
    expect(shellAgentExecutable("omo", "win32")).toBe("C:\\tools\\omo.exe");
    expect(which).toHaveBeenCalledWith("omo", { PATH: process.env["PATH"] ?? "" });
    which.mockReturnValue(null);
    expect(shellAgentExecutable("omo", "win32")).toBeNull();
  } finally { which.mockRestore(); }
});
