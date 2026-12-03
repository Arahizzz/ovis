import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withTempDir } from "../shared/fs-test-helpers.ts";
import type { HerdrPane } from "../shared/protocol.ts";
import * as darwinProcess from "./darwin-process.ts";
import * as directory from "./directory-entries.ts";
import * as client from "./herdr/client.ts";
import * as omoModule from "./omo.ts";
import { heldOmoProcess, heldRuntime, heldSessionIds, isOmoProcess, omoAgentDir, omoCandidates, omoPanes, omoProcessIdentity, omoSessionFolder, omoTranscriptsOfCwd, selectOmoTranscript, withOmoDescendants, type OmoRuntime, type ProcessInfo } from "./omo.ts";
import * as processStart from "./process-start.ts";
import { processStartedAt } from "./process-start.ts";
import { parseOmpTranscript } from "./transcript-records.ts";
import type { ProcessRow } from "./windows-processes.ts";

const OMO_AI = "/home/u/.nvm/versions/node/v24.18.0/lib/node_modules/omo-ai";
const runtime = (paneId: string, startedAt: number | null = 10_000, paths: string[] = [], ids: string[] = []): OmoRuntime => ({ paneId, startedAt, paths, ids });
const files: { path: string; id: string; createdAt: number | null }[] = [{ path: "/old.jsonl", id: "old-session", createdAt: 100 }, { path: "/fresh.jsonl", id: "fresh-session", createdAt: 10_000 }];
const withRealTemp = <T>(prefix: string, fn: (root: string) => T) => withTempDir(prefix, (d) => fn(realpathSync(d)));
const holdRecord = (dir: string, id: string, pid: number, record: object) => {
  const holders = join(dir, "session-holders", encodeURIComponent(id));
  mkdirSync(holders, { recursive: true });
  writeFileSync(join(holders, `${pid}.json`), JSON.stringify(record));
};
const writeSession = (dir: string, id: string, cwd: string) => {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `2026-10-02T16-47-10-905Z_${id}.jsonl`);
  writeFileSync(path, JSON.stringify({ type: "session", id, cwd, timestamp: "2026-10-02T16:47:10.905Z" }) + "\n");
  return path;
};
const paneInfos = (...entries: [string, { pid: number; argv: string[]; cwd?: string }[]][]) =>
  new Map(entries.map(([id, foreground_processes]) => [id, { process_info: { foreground_processes } }]));

it("recognizes omo across POSIX, Windows, hoisted bun senpi, and rejects non-omo commands", () => {
  const win = "C:\\Users\\me\\.bun\\install\\global\\node_modules";
  const bun = "/home/u/.bun/install/global/node_modules";
  const senpi = `${bun}/@code-yeongyu/senpi/dist/bundle/cli.js`;
  const yes: string[][] = [
    ["/home/u/.bun/bin/bun", `${OMO_AI}/node_modules/@code-yeongyu/senpi/dist/bundle/cli.js`, "--extension", `${OMO_AI}/plugin`],
    ["/home/u/.bun/bin/bun", `${OMO_AI}/plugin/runtime/ast-grep-mcp/cli.js`, "mcp"],
    ["node", "/home/u/.nvm/versions/node/v24.18.0/bin/omo"],
    ["node", "--enable-source-maps", `${OMO_AI}/bin/omo.js`, "--session-id", "abcdefgh"],
    ["omo"],
    ["/home/u/.local/bin/omo", "--session-id", "abcdefgh"],
    [`${OMO_AI}/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude`, "--output-format", "stream-json"],
    ["C:\\Users\\me\\.bun\\bin\\bun.exe", `${win}\\@code-yeongyu\\senpi\\dist\\bundle\\cli.js`, "--extension", `${win}\\omo-ai\\plugin`],
    ["bun.exe", `${win}\\omo-ai\\plugin\\runtime\\ast-grep-mcp\\cli.js`, "mcp"],
    ["node.exe", "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\omo-ai\\bin\\omo.js"],
    ["C:\\Users\\me\\AppData\\Roaming\\npm\\omo.cmd"],
    ["/home/u/.bun/bin/bun", senpi, "--extension", `${bun}/omo-ai/plugin`],
    ["bun", `${bun}/@code-yeongyu/senpi/dist/cli.js`, "--extension", `${bun}/omo-ai/plugin`, "--model", "anthropic/claude-opus-4-1", "--thinking", "medium"],
    ["bun", senpi, "--extension", `${bun}/omo-ai/plugin`, "--", "Explain"],
  ];
  const no: string[][] = [
    ["bun.exe", "C:\\work\\app\\server.js"], ["bun.exe", "C:\\a\\omo-ai\\bin;D:\\b"], ["/bin/sh", "-c", "a:/x/omo-ai/bin"],
    ["bun", senpi], ["bun", senpi, "--extension", "/home/u/ext/other"],
    ["bun", "/home/u/tools/watch.js", "--extension", `${bun}/omo-ai/plugin`],
    ["bun", senpi, `${bun}/omo-ai/plugin`], [senpi, "--extension", `${bun}/omo-ai/plugin`],
    ["bun", senpi, "--", "Explain", "--extension", `${bun}/omo-ai/plugin`],
    ["grep", "-q", `${OMO_AI}/x`], ["cat", "/home/u/.nvm/versions/node/v24.18.0/bin/omo"],
    ["ls", "omo"], ["node", "/home/u/tools/watch.js", `${OMO_AI}/plugin`],
    ["bun", "--version"], ["/home/u/omo-ai-tools/bun", "/home/u/x.js"], [],
  ];
  for (const argv of yes) expect(isOmoProcess(argv)).toBeTrue();
  for (const argv of no) expect(isOmoProcess(argv)).toBeFalse();
});

it("selects transcripts strictly by unique sole-runtime creation, explicit bindings, /new, launch-id guards, and store scope", () => {
  const newer = [...files, { path: "/new.jsonl", id: "new-session", createdAt: 15_000 }];
  const cases: [string, typeof files, OmoRuntime[], number | undefined, string | null][] = [
    ["a", files, [runtime("a")], 20_000, "/fresh.jsonl"],
    ["a", files, [runtime("a"), runtime("b", 11_000)], 20_000, null],
    ["a", files, [runtime("a"), runtime("unreadable", null)], 20_000, null],
    ["a", files, [runtime("a", null)], 20_000, null],
    ["a", files, [runtime("a", 10_000, [], ["missing-session"])], 20_000, null],
    ["a", files, [runtime("a", 30_000)], 40_000, null],
    ["a", files, [runtime("a")], 5_000, null],
    ["a", [...files, { path: "/second.jsonl", id: "second", createdAt: 11_000 }], [runtime("a")], 20_000, null],
    ["a", [{ ...files[1]!, createdAt: null }], [runtime("a")], 20_000, null],
    ["a", files, [runtime("a", 20_000, [], ["old-session"]), runtime("b", 20_000, ["/fresh.jsonl"])], undefined, "/old.jsonl"],
    ["b", files, [runtime("a", 20_000, [], ["old-session"]), runtime("b", 20_000, ["/fresh.jsonl"])], undefined, "/fresh.jsonl"],
    ["a", files, [runtime("a", 20_000, ["/fresh.jsonl"]), runtime("b", 20_000, [], ["fresh-session"])], undefined, null],
    ["a", files, [runtime("a", 20_000, ["/fresh.jsonl"], ["old-session"])], undefined, null],
    ["a", files, [heldRuntime(runtime("a"), ["new-session"], files)], 20_000, null],
    ["a", files, [heldRuntime(runtime("a", 10_000, [], ["fresh-session"]), ["new-session"], files)], 20_000, null],
    ["a", newer, [heldRuntime(runtime("a"), ["new-session"], newer)], 20_000, "/new.jsonl"],
    ["a", newer, [runtime("a", 10_000, [], ["old-session"])], 20_000, null],
    ["a", newer, [runtime("a", 10_000, ["/old.jsonl"], ["old-session"])], 20_000, "/old.jsonl"],
    ["a", newer, [runtime("a", 10_000, [], ["old-session"]), runtime("b", 14_000, ["/new.jsonl"])], 20_000, "/old.jsonl"],
  ];
  for (const [id, cands, rts, now, expected] of cases) expect(selectOmoTranscript(id, cands, rts, now)).toBe(expected);
  expect(heldRuntime(runtime("a", 10_000, ["/old.jsonl"]), [], files)).toEqual(runtime("a", 10_000, ["/old.jsonl"]));

  // Store-scoped inference, launch-id guard, and ambiguous holder claims
  const a = { ...runtime("a"), stores: ["/a/sessions"] };
  const ownFresh = { path: "/a/fresh.jsonl", id: "fresh", createdAt: 10_000, store: "/a/sessions" };
  const foreignFresh = { path: "/b/fresh.jsonl", id: "fresh", createdAt: 10_000, store: "/b/sessions" };
  const old = { path: "/a/old.jsonl", id: "old-session", createdAt: 1_000, store: "/a/sessions" };
  const foreignNewer = { path: "/b/new.jsonl", id: "new", createdAt: 15_000, store: "/b/sessions" };
  const ownNewer = { path: "/a/new.jsonl", id: "new", createdAt: 15_000, store: "/a/sessions" };
  const hinted = { ...a, ids: ["old-session"] };
  expect([
    selectOmoTranscript("a", [foreignFresh], [a], 20_000),
    selectOmoTranscript("a", [ownFresh], [a], 20_000),
    selectOmoTranscript("a", [{ path: "/unstored.jsonl", id: "fresh", createdAt: 10_000 }], [a], 20_000),
    selectOmoTranscript("a", [old, foreignNewer], [hinted], 20_000),
    selectOmoTranscript("a", [old, ownNewer], [hinted], 20_000),
  ]).toEqual([null, "/a/fresh.jsonl", null, "/a/old.jsonl", null]);

  const fileA = { path: "/a/one.jsonl", id: "one", createdAt: 10_000, store: "/a/sessions" };
  const contested = heldRuntime(a, [{ id: "one", store: "/a/sessions" }, { id: "two", store: "/a/sessions" }], [fileA]);
  expect([
    contested.ambiguous, selectOmoTranscript("a", [fileA], [contested], 20_000),
    heldRuntime(a, [{ id: "one", store: "/a/sessions" }, { id: "one", store: "/b/sessions" }], [fileA]).ambiguous,
    heldRuntime(a, ["one", "two"], [fileA]).ambiguous,
  ]).toEqual([true, null, true, true]);
  for (const held of [[{ id: "one", store: "/a/sessions" }, { id: "one", store: "/a/sessions" }], ["one", "one"]] as const) {
    const claimed = heldRuntime(a, held, [fileA]);
    expect([claimed.ambiguous ?? false, selectOmoTranscript("a", [fileA], [claimed], 20_000)]).toEqual([false, "/a/one.jsonl"]);
  }
  const pending = heldRuntime({ ...a, stores: ["/b/sessions"] }, [{ id: "one", store: "/b/sessions" }], [fileA]);
  expect([pending.paths, pending.ids, pending.claims, selectOmoTranscript("a", [fileA], [pending], 20_000)])
    .toEqual([[], [], [{ id: "one", store: "/b/sessions" }], null]);
});

it("reads session identity from bounded headers and rejects foreign cwd and escaped paths", () => withRealTemp("herdr-omo-candidates-", (home) => {
  const dir = join(home, ".omo", "agent", "sessions", "--project--");
  mkdirSync(dir, { recursive: true });
  const session = (path: string, cwd: string) => writeFileSync(path, JSON.stringify({ type: "session", id: "session-1", cwd, timestamp: "2026-09-27T00:00:00Z" }) + "\n");
  session(join(dir, "valid.jsonl"), "/project");
  session(join(dir, "foreign.jsonl"), "/elsewhere");
  session(join(home, "outside.jsonl"), "/project");
  symlinkSync(join(home, "outside.jsonl"), join(dir, "escaped.jsonl"));
  writeFileSync(join(dir, "broken.jsonl"), "{");
  expect(omoCandidates("/project", home).files).toEqual([{ path: join(dir, "valid.jsonl"), id: "session-1", createdAt: Date.parse("2026-09-27T00:00:00Z"), store: join(home, ".omo", "agent", "sessions"), identity: expect.any(String) }]);
  expect(omoCandidates("/missing", home).files).toEqual([]);
}));

it("reads only matching holder records, handles boot drift and late runtime starts (#2281)", () => withTempDir("herdr-omo-holders-", (dir) => {
  const boot = 50_000;
  const hold = (id: string, pid: number, processStartedAtMs: number, bootAtMs?: number) =>
    holdRecord(dir, id, pid, { pid, bootAtMs, processStartedAtMs, cwd: "/project" });
  hold("current", 42, 10_000, 0);
  hold("crashed-earlier", 42, 2_000, 0);
  hold("another-process", 7, 10_000, 0);
  hold("odd/id", 43, 10_000, 0);
  expect([
    heldSessionIds(dir, 42, 10_900), heldSessionIds(dir, 42, null).sort(),
    heldSessionIds(dir, 43, 10_000), heldSessionIds(dir, 99, 10_000), heldSessionIds(join(dir, "missing"), 42, 10_000),
  ]).toEqual([["current"], ["crashed-earlier", "current"], ["odd/id"], [], []]);

  hold("late-3500", 51, 103_500, boot);
  hold("late-6958", 52, 106_958, boot + 1000);
  hold("far-too-late", 53, 220_000, boot);
  hold("reused-pid", 54, 96_500, boot);
  hold("other-host", 55, 106_958, boot + 600_000);
  hold("no-boot", 56, 106_958);
  hold("no-boot-in-time", 57, 102_000);
  hold("drifted-boot", 58, 109_300, boot - 3700);
  hold("boot-15s-off", 59, 109_300, boot + 15_000);
  const days = (n: number) => 100_000 + n * 86_400_000;
  expect([
    heldSessionIds(dir, 51, 100_000, undefined, boot),
    heldSessionIds(dir, 52, 100_000, "/project", boot),
    heldSessionIds(dir, 52, 100_000, "/elsewhere", boot),
    heldSessionIds(dir, 53, 100_000, undefined, boot),
    heldSessionIds(dir, 54, 100_000, undefined, boot),
    heldSessionIds(dir, 55, 100_000, undefined, boot),
    heldSessionIds(dir, 56, 100_000, undefined, boot),
    heldSessionIds(dir, 57, 100_000, undefined, boot),
    heldSessionIds(dir, 58, 100_000, undefined, boot, days(5)),
    heldSessionIds(dir, 58, 100_000, undefined, boot, 160_000),
    heldSessionIds(dir, 59, 100_000, undefined, boot, days(5)),
    heldSessionIds(dir, 59, 100_000, undefined, boot, days(60)),
    heldSessionIds(dir, 52, 100_000, undefined, null),
    heldSessionIds(dir, 57, 100_000, undefined, null),
  ]).toEqual([
    ["late-3500"], ["late-6958"], [], [], [], [], [], ["no-boot-in-time"],
    ["drifted-boot"], [], [], ["boot-15s-off"], [], ["no-boot-in-time"],
  ]);
}));

it("resolves agent directory from env precedence, falls back to pane cwd, and formats session folders", () => {
  const dirCases: [string[] | null, string][] = [
    [null, "/home/u/.omo/agent"], [["PATH=/bin"], "/home/u/.omo/agent"],
    [["OMO_CODING_AGENT_DIR=/state/omo/agent"], "/state/omo/agent"],
    [["PI_CODING_AGENT_DIR=/pi", "SENPI_CODING_AGENT_DIR=/senpi"], "/senpi"],
    [["SENPI_CODING_AGENT_DIR=/senpi", "OMO_CODING_AGENT_DIR=/omo"], "/omo"],
    [["OMO_CODING_AGENT_DIR=~/.local/state/omo"], "/home/u/.local/state/omo"],
    [["OMO_CODING_AGENT_DIR=rel/agent"], "/project/rel/agent"],
    [["OMO_CODING_AGENT_DIR=", "SENPI_CODING_AGENT_DIR=/senpi"], "/home/u/.omo/agent"],
  ];
  for (const [env, expected] of dirCases) expect(omoAgentDir(env, "/home/u", "/project")).toBe(expected);
  const env = () => ["OMO_CODING_AGENT_DIR=relative-agent"];
  expect(omoProcessIdentity({ pid: 2 ** 30, argv: ["omo"] }, "/pane", "/home/u", env)?.agentDir).toBe("/pane/relative-agent");
  expect(omoProcessIdentity({ pid: 2 ** 30, argv: ["omo"], cwd: "/reported" }, "/pane", "/home/u", env)?.agentDir).toBe("/reported/relative-agent");
  expect([omoSessionFolder("/home/u/dev/app"), omoSessionFolder("C:\\Users\\me\\dev\\app"), omoSessionFolder("C:/Users/me/app")])
    .toEqual(["--home-u-dev-app--", "--C--Users-me-dev-app--", "--C--Users-me-app--"]);
});

it("binds an omo pane whose launcher moved its agent directory out of ~/.omo", () => withRealTemp("herdr-omo-agent-dir-", (root) => {
  const home = join(root, "home"), cwd = join(root, "project"), agentDir = join(root, "state", "profile", ".omo", "agent");
  mkdirSync(join(home, ".omo", "agent", "sessions"), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const dir = join(agentDir, "sessions", `-${cwd.replaceAll("/", "-")}--`), id = "01a0fd83-0000-7000-8000-000000000001", pid = process.pid;
  holdRecord(dir, id, pid, { pid, processStartedAtMs: processStartedAt(pid) ?? 0, cwd });
  const path = join(dir, `2026-10-02T16-47-10-905Z_${id}.jsonl`);
  writeFileSync(path, [
    { type: "session", version: 3, id, timestamp: "2026-10-02T16:47:10.905Z", cwd },
    { type: "model_change", id: "m1", parentId: null, timestamp: "2026-10-02T16:47:11.562Z", provider: "anthropic-subscription", modelId: "model" },
    { type: "thinking_level_change", id: "t1", parentId: "m1", timestamp: "2026-10-02T16:47:11.563Z", thinkingLevel: "medium" },
    { type: "message", id: "u1", parentId: "t1", timestamp: "2026-10-02T16:47:20.000Z", message: { role: "user", content: [{ type: "text", text: "research the direction" }], timestamp: 1 } },
    { type: "message", id: "a1", parentId: "u1", timestamp: "2026-10-02T16:47:30.000Z", message: { role: "assistant", content: [{ type: "text", text: "here is the direction" }], stopReason: "stop", timestamp: 2 } },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n");
  const pane = { pane_id: "w1:p1", cwd } as HerdrPane;
  const infos = paneInfos([pane.pane_id, [{ pid, argv: ["/usr/bin/bun", "/opt/omo/node_modules/@code-yeongyu/senpi/dist/bundle/cli.js", "--extension", "/opt/omo/node_modules/omo-ai/plugin"], cwd }]]);
  expect(omoTranscriptsOfCwd(cwd, [pane], infos, home, () => ["HOME=" + home]).get(pane.pane_id)?.path).toBeNull();
  const bound = omoTranscriptsOfCwd(cwd, [pane], infos, home, () => ["HOME=" + home, `OMO_CODING_AGENT_DIR=${agentDir}`]).get(pane.pane_id)?.path;
  expect([bound, parseOmpTranscript(readFileSync(bound!, "utf8")).map((t) => t.role), omoCandidates(cwd, home).files, omoCandidates(cwd, home, [], [join(home, ".omo", "agent"), agentDir]).files.map((f) => f.path)])
    .toEqual([path, ["user", "assistant"], [], [path]]);
}));

it("discovers Windows OmO descendants below shell/launcher without duplicating or stealing from other agents/consoles", () => {
  const launcherInfo: ProcessInfo = { process_info: { shell_pid: 10, foreground_processes: [{ pid: 11, argv: ["C:\\tools\\pi.exe"] }] } };
  const launcherRows: ProcessRow[] = [
    { pid: 10, parent: 1, path: "C:\\pwsh.exe", commandLine: "pwsh.exe" },
    { pid: 11, parent: 10, path: "C:\\tools\\pi.exe", commandLine: "pi.exe" },
    { pid: 12, parent: 11, path: "C:\\bun.exe", commandLine: 'bun.exe "C:\\node_modules\\omo-ai\\bin\\cli.js" --session-id session-123' },
    { pid: 13, parent: 2, path: "C:\\bun.exe", commandLine: 'bun.exe "C:\\node_modules\\omo-ai\\bin\\cli.js" --session-id other-session' },
  ];
  const once = withOmoDescendants(launcherInfo, launcherRows);
  const procs = once?.process_info?.foreground_processes ?? [];
  expect([procs.map((e) => e.pid), isOmoProcess(procs[1]!.argv!), procs[1]!.argv!.includes("session-123"), launcherInfo.process_info?.foreground_processes?.length]).toEqual([[11, 12], true, true, 1]);
  expect([withOmoDescendants(once, launcherRows), withOmoDescendants(launcherInfo, launcherRows.filter((e) => e.pid !== 12)), withOmoDescendants(launcherInfo, []), withOmoDescendants({ process_info: { foreground_processes: [] } }, launcherRows), withOmoDescendants(null, launcherRows)])
    .toEqual([once, launcherInfo, launcherInfo, { process_info: { foreground_processes: [] } }, null]);

  const shellOnly: ProcessInfo = { process_info: { shell_pid: 10, foreground_processes: [{ pid: 10, argv: ["C:\\pwsh.exe"] }] } };
  const shell = { pid: 10, parent: 1, path: "C:\\pwsh.exe", commandLine: "pwsh.exe" };
  const omo = (pid: number, parent: number): ProcessRow => ({ pid, parent, path: "C:\\node.exe", commandLine: 'node.exe "C:\\npm\\node_modules\\omo-ai\\bin\\omo.js"' });
  const host = (pid: number, parent: number): ProcessRow => ({ pid, parent, path: "C:\\WINDOWS\\system32\\conhost.exe", commandLine: "\\??\\C:\\WINDOWS\\system32\\conhost.exe 0xffffffff -ForceV1" });
  const added = (rows: ProcessRow[]) => (withOmoDescendants(shellOnly, rows)?.process_info?.foreground_processes ?? []).map((e) => e.pid).filter((pid) => pid !== 10);
  expect([
    added([shell, { pid: 20, parent: 10, path: "C:\\Windows\\System32\\cmd.exe", commandLine: 'cmd.exe /d /s /c "omo.cmd"' }, omo(21, 20)]),
    added([shell, { pid: 30, parent: 10, path: "C:\\node.exe", commandLine: 'node.exe "C:\\npm\\node_modules\\npm\\bin\\npx-cli.js" omo-ai' }, omo(31, 30)]),
    added([shell, { pid: 40, parent: 10, path: "C:\\claude.exe", commandLine: "claude.exe" }, { pid: 41, parent: 40, path: "C:\\Windows\\System32\\cmd.exe", commandLine: "cmd.exe /c omo --print hi" }, omo(42, 41)]),
    added([shell, { pid: 50, parent: 10, path: "C:\\node.exe", commandLine: 'node.exe "C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js"' }, omo(51, 50)]),
    added([shell, omo(60, 10), host(61, 60)]),
    added([shell, { pid: 70, parent: 10, path: "C:\\Windows\\System32\\cmd.exe", commandLine: "cmd.exe /c start omo" }, host(71, 70), omo(72, 70)]),
    added([shell, omo(80, 10), { pid: 81, parent: 80, path: null, commandLine: "\\??\\C:\\WINDOWS\\system32\\conhost.exe 0x4" }]),
    added([shell, omo(90, 10)]),
    added([shell, { ...omo(95, 10), started: 2000 }, { ...host(96, 95), started: 1000 }]),
  ]).toEqual([[21], [31], [], [], [], [], [], [90], [95]]);
  const claudeNamed: ProcessInfo = { process_info: { shell_pid: 10, foreground_processes: [{ pid: 40, argv: ["C:\\claude.exe"] }] } };
  expect(withOmoDescendants(claudeNamed, [shell, { pid: 40, parent: 10, path: "C:\\claude.exe", commandLine: "claude.exe" }, { pid: 41, parent: 40, path: "C:\\Windows\\System32\\cmd.exe", commandLine: "cmd.exe /c omo" }, omo(42, 41)])).toEqual(claudeNamed);
});

it("handles sidecars, missing Node, bounded directory scan, and capped multi-store launch ids (#4499)", () => {
  withRealTemp("herdr-omo-sidecars-", (home) => {
    const cwd = join(home, "project"), agentDir = join(home, ".omo", "agent"), dir = join(agentDir, "sessions", omoSessionFolder(cwd)), pid = process.pid;
    const path = writeSession(dir, "held-session", cwd);
    for (let i = 0; i < 4096; i++) writeFileSync(join(dir, `${i}.jsonl.claude-sdk-oauth-binding.json`), "");
    holdRecord(dir, "held-session", pid, { pid, processStartedAtMs: processStartedAt(pid), cwd });
    const pane = { pane_id: "w:p1", cwd, agent_session: { agent: "pi", source: "herdr:pi", kind: "path", value: path } } as HerdrPane;
    const infos = paneInfos([pane.pane_id, [{ pid, argv: ["omo"], cwd }]]);
    const select = () => omoTranscriptsOfCwd(cwd, [pane], infos, home, () => [`OMO_CODING_AGENT_DIR=${agentDir}`]).get(pane.pane_id);
    expect(select()?.path).toBe(path);
    // Also works without node on PATH for both written and pending sessions
    const which = Bun.which, node = spyOn(Bun, "which").mockImplementation((n, o) => n === "node" ? null : which(n, o));
    try {
      const barePane = { pane_id: "w:p1", cwd } as HerdrPane;
      const runBare = () => omoTranscriptsOfCwd(cwd, [barePane], infos, home, () => [`OMO_CODING_AGENT_DIR=${agentDir}`]).get(barePane.pane_id);
      const written = runBare();
      rmSync(path);
      expect([written?.path, runBare()?.pending]).toEqual([path, "held-session"]);
    } finally { node.mockRestore(); }
  });

  withRealTemp("herdr-omo-bounded-", (home) => {
    const cwd = join(home, "project"), agentDir = join(home, ".omo", "agent"), store = join(agentDir, "sessions"), dir = join(store, omoSessionFolder(cwd));
    const entries = directory.directoryEntries, list = fs.readdirSync, counts: number[] = [];
    let bulk = 0;
    const reader = spyOn(directory, "directoryEntries").mockImplementation(function* (p) {
      if (p !== dir) { yield* entries(p); return; }
      let count = 0;
      try { for (const entry of entries(p)) { count++; yield entry; } } finally { counts.push(count); }
    });
    const bulkReader = spyOn(fs, "readdirSync").mockImplementation(((p: Parameters<typeof list>[0], o?: unknown) => {
      const res = Reflect.apply(list, fs, [p, o]); if (p === dir) bulk += res.length; return res;
    }) as typeof list);
    try {
      const pid = process.pid;
      holdRecord(dir, "unwritten-session", pid, { pid, processStartedAtMs: processStartedAt(pid), cwd });
      for (let i = 0; i < 32_768; i++) writeFileSync(join(dir, `${i}.jsonl.binding.json`), "");
      expect({ capped: omoCandidates(cwd, home).capped.has(store), counts, bulk }).toEqual({ capped: true, counts: [8192], bulk: 0 });
      counts.length = 0; bulk = 0;
      const pane = { pane_id: "w:p1", cwd } as HerdrPane;
      const selected = omoTranscriptsOfCwd(cwd, [pane], paneInfos([pane.pane_id, [{ pid, argv: ["omo"], cwd }]]), home, () => [`OMO_CODING_AGENT_DIR=${agentDir}`]).get(pane.pane_id);
      expect({ pending: selected?.pending, path: selected?.path, counts, bulk }).toEqual({ pending: null, path: null, counts: [8192], bulk: 0 });
    } finally { reader.mockRestore(); bulkReader.mockRestore(); }
  });

  withRealTemp("herdr-omo-incomplete-", (home) => {
    const cwd = join(home, "project"), storeA = join(home, "agent-a"), storeB = join(home, "agent-b");
    const dirA = join(storeA, "sessions", omoSessionFolder(cwd)), dirB = join(storeB, "sessions", omoSessionFolder(cwd));
    writeSession(dirA, "resumed-session", cwd);
    writeSession(dirB, "resumed-session", cwd);
    for (let i = 0; i < 4096; i++) writeFileSync(join(dirA, `other-${i}.jsonl`), "");
    const pane = { pane_id: "w:p1", cwd } as HerdrPane;
    const pidA = 2147483646, pidB = 2147483647;
    const infos = paneInfos([pane.pane_id, [{ pid: pidA, argv: ["omo", "--session-id", "resumed-session"], cwd }, { pid: pidB, argv: ["omo"], cwd }]]);
    expect(omoTranscriptsOfCwd(cwd, [pane], infos, home, (pid) => [`OMO_CODING_AGENT_DIR=${pid === pidA ? storeA : storeB}`]).get(pane.pane_id)?.path).toBeNull();
  });
}, 30_000);

it("identifies custom argv-silent runtimes only through verified holders, rejects spoofed holders, and requires readable start", () => withRealTemp("herdr-omo-custom-", (root) => {
  const home = join(root, "home"), cwd = join(root, "project"), agentDir = join(root, "state", "custom", "agent"), dir = join(agentDir, "sessions", omoSessionFolder(cwd));
  mkdirSync(dir, { recursive: true });
  const pid = process.pid, neutral = ["/opt/team-ai/bin/run", "--profile", "work"], env = [`OMO_CODING_AGENT_DIR=${agentDir}`];
  // Spoofed/stale/empty holders all fail closed
  expect(omoProcessIdentity({ pid, argv: neutral, cwd }, cwd, home, () => env)).toBeNull();
  for (const [id, rec] of [
    ["other-pid", { pid: pid + 1, processStartedAtMs: processStartedAt(pid), cwd }],
    ["foreign", { pid, processStartedAtMs: processStartedAt(pid), cwd: "/elsewhere" }],
    ["stale", { pid, processStartedAtMs: (processStartedAt(pid) ?? 0) - 60_000, cwd }],
  ] as const) {
    holdRecord(dir, id, pid, rec);
    expect(omoProcessIdentity({ pid, argv: neutral, cwd }, cwd, home, () => env)).toBeNull();
    rmSync(join(dir, "session-holders", id), { recursive: true });
  }
  expect([
    omoProcessIdentity({ pid: 2 ** 30, argv: neutral }, cwd, home, () => env),
    omoProcessIdentity({ pid, argv: ["grep", "-q", `${OMO_AI}/x`], cwd }, cwd, home, () => env),
    omoProcessIdentity({ pid: 2 ** 30, argv: neutral }, "", home, () => env),
  ]).toEqual([null, null, null]);

  // Verified holder in custom dir and default dir
  holdRecord(dir, "sess-1", pid, { pid, processStartedAtMs: processStartedAt(pid), cwd });
  expect(omoProcessIdentity({ pid, argv: neutral, cwd }, cwd, home, () => env)).toEqual({ agentDir, heldIds: ["sess-1"], custom: true, held: true });
  expect(omoProcessIdentity({ pid, argv: neutral, cwd }, "", home, () => env)?.custom).toBeTrue();
  holdRecord(join(home, ".omo", "agent", "sessions", omoSessionFolder(cwd)), "home-sess", pid, { pid, processStartedAtMs: processStartedAt(pid), cwd });
  expect(omoProcessIdentity({ pid, argv: neutral, cwd }, cwd, home, () => ["PATH=/bin"])).toEqual({ agentDir: join(home, ".omo", "agent"), heldIds: ["home-sess"], custom: true, held: true });
  expect([
    omoProcessIdentity({ pid, argv: neutral, cwd }, cwd, home, () => [`SENPI_CODING_AGENT_DIR=${agentDir}`]),
    omoProcessIdentity({ pid, argv: neutral, cwd }, cwd, home, () => [`PI_CODING_AGENT_DIR=${agentDir}`]),
  ]).toEqual([null, null]);
  const modules = "/home/u/.bun/install/global/node_modules";
  expect(omoProcessIdentity({ pid, argv: ["node", `${OMO_AI}/bin/omo.js`], cwd }, cwd, home, () => null)).toMatchObject({ custom: false, agentDir: join(home, ".omo", "agent") });
  expect(omoProcessIdentity({ pid, argv: ["bun", `${modules}/@code-yeongyu/senpi/dist/bundle/cli.js`, "--extension", `${modules}/omo-ai/plugin`], cwd }, cwd, home, () => null)?.custom).toBeFalse();

  // Held only while process start is readable
  const start = spyOn(processStart, "processStartedAt").mockReturnValue(1_792_000_000_000);
  try {
    holdRecord(join(home, ".omo", "agent", "sessions", omoSessionFolder(cwd)), "home-sess", pid, { pid, processStartedAtMs: 1_792_000_000_000, cwd });
    expect(omoProcessIdentity({ pid, argv: ["omo"], cwd }, cwd, home, () => null)).toMatchObject({ heldIds: ["home-sess"], held: true });
    start.mockReturnValue(null);
    expect(omoProcessIdentity({ pid, argv: ["omo"], cwd }, cwd, home, () => null)).toMatchObject({ custom: false, held: false });
  } finally { start.mockRestore(); }
}));

it("isolates same-id sessions across stores, fails closed on shared contested holders, and tracks custom pending lifecycle", () => withRealTemp("herdr-omo-stores-", (root) => {
  const home = join(root, "home"), cwd = join(root, "project"), storeA = join(root, "a", "agent"), storeB = join(root, "b", "agent");
  mkdirSync(join(home, ".omo", "agent", "sessions"), { recursive: true }); mkdirSync(cwd, { recursive: true });
  const dirA = join(storeA, "sessions", omoSessionFolder(cwd)), dirB = join(storeB, "sessions", omoSessionFolder(cwd));
  const pidA = process.pid, pidB = process.ppid, launcher = ["/opt/team-ai/bin/run"];
  const panes = [{ pane_id: "w:p1", cwd } as HerdrPane, { pane_id: "w:p2", cwd } as HerdrPane];
  const infos = paneInfos(["w:p1", [{ pid: pidA, argv: launcher, cwd }]], ["w:p2", [{ pid: pidB, argv: launcher, cwd }]]);
  holdRecord(dirA, "dup", pidA, { pid: pidA, processStartedAtMs: processStartedAt(pidA), cwd });
  holdRecord(dirB, "dup", pidB, { pid: pidB, processStartedAtMs: processStartedAt(pidB), cwd });
  const fileA = writeSession(dirA, "dup", cwd);
  const envOf = (pid: number) => pid === pidA ? [`OMO_CODING_AGENT_DIR=${storeA}`] : pid === pidB ? [`OMO_CODING_AGENT_DIR=${storeB}`] : null;
  const first = omoTranscriptsOfCwd(cwd, panes, infos, home, envOf);
  expect([first.get("w:p1")?.path, first.get("w:p2")?.path, first.get("w:p2")?.pending]).toEqual([realpathSync(fileA), null, "dup"]);
  const fileB = writeSession(dirB, "dup", cwd);
  const second = omoTranscriptsOfCwd(cwd, panes, infos, home, envOf);
  expect([second.get("w:p1")?.path, second.get("w:p2")?.path]).toEqual([realpathSync(fileA), realpathSync(fileB)]);
  const outside = join(root, "outside.jsonl");
  writeFileSync(outside, JSON.stringify({ type: "session", id: "dup", cwd, timestamp: "2026-10-02T16:47:10.905Z" }) + "\n");
  symlinkSync(outside, join(dirB, "escaped.jsonl"));
  expect(omoTranscriptsOfCwd(cwd, panes, infos, home, envOf).get("w:p2")?.path).toBe(realpathSync(fileB));

  // Two panes holding the same session in one store fail closed
  const sharedDir = join(root, "shared", "agent"), sDir = join(sharedDir, "sessions", omoSessionFolder(cwd));
  holdRecord(sDir, "contested", pidA, { pid: pidA, processStartedAtMs: processStartedAt(pidA), cwd });
  holdRecord(sDir, "contested", pidB, { pid: pidB, processStartedAtMs: processStartedAt(pidB), cwd });
  writeSession(sDir, "contested", cwd);
  const contested = omoTranscriptsOfCwd(cwd, panes, infos, home, () => [`OMO_CODING_AGENT_DIR=${sharedDir}`]);
  expect([contested.get("w:p1")?.path, contested.get("w:p2")?.path]).toEqual([null, null]);

  // Custom pane pending -> written -> /new pending -> holder removed
  const pendDir = join(root, "pend", "agent"), pDir = join(pendDir, "sessions", omoSessionFolder(cwd));
  const pInfos = paneInfos(["w:p1", [{ pid: pidA, argv: launcher, cwd }]]);
  const run = () => omoTranscriptsOfCwd(cwd, [panes[0]!], pInfos, home, () => [`OMO_CODING_AGENT_DIR=${pendDir}`]);
  writeSession(pDir, "older-session", cwd);
  expect(run().has("w:p1")).toBeFalse();
  holdRecord(pDir, "first-session", pidA, { pid: pidA, processStartedAtMs: processStartedAt(pidA), cwd });
  expect([run().get("w:p1")?.path, run().get("w:p1")?.pending]).toEqual([null, "first-session"]);
  const written = writeSession(pDir, "first-session", cwd);
  expect(run().get("w:p1")?.path).toBe(realpathSync(written));
  rmSync(join(pDir, "session-holders", "first-session"), { recursive: true });
  holdRecord(pDir, "after-new", pidA, { pid: pidA, processStartedAtMs: processStartedAt(pidA), cwd });
  expect([run().get("w:p1")?.path, run().get("w:p1")?.pending]).toEqual([null, "after-new"]);
  rmSync(join(pDir, "session-holders", "after-new"), { recursive: true });
  expect(run().has("w:p1")).toBeFalse();
}));

it("names the OmO holder process over bundled SDK child (#1545) and reads macOS kernel starts without ps", async () => {
  await withRealTemp("herdr-omo-held-pid-", async (root) => {
    const cwd = join(root, "project"), agentDir = join(root, "agent"), pid = 2 ** 22 + 41001;
    const start = spyOn(processStart, "processStartedAtAsync").mockResolvedValue(1_792_000_000_000);
    const environ = spyOn(omoModule, "processEnviron").mockReturnValue([`OMO_CODING_AGENT_DIR=${agentDir}`]);
    try {
      holdRecord(join(agentDir, "sessions", omoSessionFolder(cwd)), "sess-1", pid, { pid, processStartedAtMs: 1_792_000_000_000, cwd });
      const pane = { pane_id: "p", cwd } as HerdrPane;
      const parent = { pid, argv: ["/opt/team-ai/bin/run"] }, sdk = { pid: pid + 1, argv: [`${OMO_AI}/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude`] };
      expect([
        await heldOmoProcess(pane, [parent, sdk], root), await heldOmoProcess(pane, [sdk, parent], root),
        await heldOmoProcess(pane, [sdk], root), await heldOmoProcess({ ...pane, cwd: join(root, "elsewhere") }, [parent, sdk], root),
      ]).toEqual([{ pid, started: 1_792_000_000_000 }, { pid, started: 1_792_000_000_000 }, null, null]);
    } finally { start.mockRestore(); environ.mockRestore(); }
  });

  await withTempDir("omo-darwin-starts-", async (home) => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "darwin" });
    const pane = { pane_id: "omo-darwin", workspace_id: "w", tab_id: "t", terminal_id: "term", focused: false, revision: 0, agent: "pi", agent_status: "idle", cwd: home } as HerdrPane;
    const rpc = spyOn(client, "herdrRpc").mockImplementation((async () => ({ process_info: { pane_id: pane.pane_id, foreground_processes: [{ pid: 4242, name: "node", argv: ["node", `${OMO_AI}/bin/omo`], cwd: home }] } })) as unknown as typeof client.herdrRpc);
    const blocking = spyOn(Bun, "spawnSync"), kernel = spyOn(darwinProcess, "darwinStartTime").mockReturnValue(1_000_000n), awaited = spyOn(Bun, "spawn");
    try {
      expect((await omoPanes([pane], home)).get(pane.pane_id)?.startedAt).toBe(1_000);
      expect(kernel).toHaveBeenCalledWith(4242);
      expect(awaited).not.toHaveBeenCalled();
      expect(blocking).not.toHaveBeenCalled();
    } finally { awaited.mockRestore(); blocking.mockRestore(); kernel.mockRestore(); rpc.mockRestore(); Object.defineProperty(process, "platform", platform); }
  });
});
