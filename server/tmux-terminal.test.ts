import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { shellQuote } from "./machine-security.ts";
import type { ProcessInfo } from "./herdr/client.ts";
import type { TerminalProcess } from "./kiro-terminal.ts";
import { withEnv, withTempDir } from "./server-test-helpers.ts";
import { parseTerminalProcesses, tmuxCodexProcess as discoverTmux, tmuxWrapper } from "./tmux-terminal.ts";

// Synthetic interpreter PIDs must never read the host's argv unless a test supplies its own reader.
const tmuxCodexProcess: typeof discoverTmux = (info, platform, clients, rows, birth, argv = () => null) =>
  discoverTmux(info, platform, clients, rows, birth, argv);

const info = { foreground_processes: [{ pid: 10, argv: ["tmux", "-S", "/fixture/tmux.sock", "attach-session", "-t", "old-name"] }] } as ProcessInfo;
const mapping = "10\t/dev/pts/1\t11\t/fixture/tmux.sock\t$2\t@3\t%4\t20\t/dev/pts/2\t0\t0\n";
const proc = (pid: number, parent: number, group: number, foreground: number, tty: string, command: string): TerminalProcess => ({ pid, parent, group, foreground, tty, command });
const processes: TerminalProcess[] = [
  proc(10, 1, 10, 10, "pts/1", "tmux: client"), proc(11, 1, 11, -1, "?", "tmux: server"),
  proc(20, 11, 20, 30, "pts/2", "/bin/bash"), proc(30, 20, 30, 30, "pts/2", "/opt/bin/codex"),
];
const births = (pid: number) => pid * 100;
const patchRow = (list: TerminalProcess[], pid: number, patch: Partial<TerminalProcess>): TerminalProcess[] =>
  list.map((r) => (r.pid === pid ? { ...r, ...patch } : r));
const wrapped: TerminalProcess[] = [
  ...patchRow(patchRow(processes, 20, { foreground: 25 }), 30, { parent: 25, group: 25, foreground: 25 }),
  proc(25, 20, 25, 25, "pts/2", "/bin/sh"),
];
const birthFlip = (target: number, mode: "reuse" | "exit" | "first-null") => {
  let reads = 0;
  return (pid: number) => {
    if (pid !== target) return births(pid);
    reads++;
    if (mode === "first-null") return reads === 1 ? null : births(pid);
    if (reads === 1) return births(pid);
    return mode === "reuse" ? births(pid) + 1 : null;
  };
};

type RunOpts = {
  info?: ProcessInfo; platform?: NodeJS.Platform; clients?: Parameters<typeof discoverTmux>[2];
  rows?: TerminalProcess[] | (() => TerminalProcess[]); birth?: Parameters<typeof discoverTmux>[4]; argv?: Parameters<typeof discoverTmux>[5];
};
const run = (o: RunOpts = {}) => tmuxCodexProcess(
  o.info ?? info, o.platform ?? "linux", o.clients ?? (async () => mapping),
  async () => (typeof o.rows === "function" ? o.rows() : (o.rows ?? processes)), o.birth ?? births, o.argv,
);

async function distinctIdentity(read: () => ReturnType<typeof run>, advance: () => void, forbid: string[] = []) {
  const first = await read(); advance(); const second = await read();
  expect(first).not.toBeNull(); expect(second).not.toBeNull();
  expect(second!.identity).not.toBe(first!.identity);
  for (const text of forbid) { expect(first!.identity).not.toContain(text); expect(second!.identity).not.toContain(text); }
}

describe("tmux native process proof", () => {
  it.skipIf(process.platform === "win32")("requests UTF8 for native metadata under a C locale", () =>
    withTempDir("ovis-tmux-read-", (root) => {
      fs.writeFileSync(join(root, "tmux"), `#!/bin/sh\n[ "$LC_ALL" = C ] || exit 2\n[ "$1" = -u ] || exit 3\ncase "$4" in\n  list-clients) printf '%s' ${shellQuote(mapping)} ;;\n  *) exit 4 ;;\nesac\n`, { mode: 0o755 });
      return withEnv({ PATH: `${root}:${process.env["PATH"] ?? ""}`, LC_ALL: "C" }, async () => {
        expect(await discoverTmux(info, "linux", undefined, async () => processes, births, () => ["/opt/bin/codex"])).toMatchObject({ pid: 30, argvState: "local" });
      });
    }));

  it.skipIf(process.platform !== "linux").each([
    ["node\0codex.js\0", true, false], ["node\0codex.js\0\0", true, true],
    ["node\0\0codex.js\0", false, false], ["node\0codex.js", false, false], ["", false, false],
  ] as const)("reads complete Linux NUL argv without dropping empty words %j", async (text, accepted, emptyLast) => {
    const rows = patchRow(processes, 30, { command: "fixture-title" });
    const read = spyOn(fs, "readFileSync").mockImplementation(((p: fs.PathOrFileDescriptor) => {
      if (p === "/proc/30/cmdline") return text;
      throw new Error("unexpected host file read");
    }) as typeof fs.readFileSync);
    try {
      const found = await discoverTmux(info, "linux", async () => mapping, async () => rows, births);
      expect(found?.pid ?? null).toBe(accepted ? 30 : null);
      if (accepted) expect(found!.argv.at(-1) === "").toBe(emptyLast);
    } finally { read.mockRestore(); }
  });

  it.each(["node", "MainThread", "fixture-title"])("recognizes interpreter argv despite comm %s", async (command) => {
    const found = await run({ rows: patchRow(processes, 30, { command }), argv: () => ["/usr/bin/node", "/fixture/codex.js", ""] });
    expect(found).toMatchObject({ pid: 30, argv: ["/usr/bin/node", "/fixture/codex.js", ""] });
    expect(found!.identity).not.toContain("/fixture/codex.js");
  });

  it.each([null, [], ["node", "", "codex.js"], ["node", "other.js", "codex.js"], ["node", "-e", "codex.js"], ["node", "--require=hook", "codex.js"], ["node", "--import", "codex.js"], ["sh", "-c", "codex.js"]].map((a) => [a] as const))(
    "refuses missing or non-script interpreter argv %j",
    async (argv) => { expect(await run({ rows: patchRow(processes, 30, { command: "node" }), argv: () => argv })).toBeNull(); },
  );

  it("refuses interpreter argv or birth changing while it is observed", async () => {
    const rows = patchRow(processes, 30, { command: "node" });
    let reads = 0, generation = 0;
    expect(await run({ rows, argv: () => ["node", "codex.js", String(++reads)] })).toBeNull();
    expect(await run({ rows, birth: (pid) => births(pid) + (pid === 30 ? generation : 0), argv: () => { generation++; return ["node", "codex.js"]; } })).toBeNull();
    expect(await run({ rows, argv: () => { throw new Error("denied"); } })).toBeNull();
  });

  it("uses argv in an opaque binding key without exposing its values", async () => {
    const rows = patchRow(processes, 30, { command: "node" });
    let arg = "fixture-argument-one";
    await distinctIdentity(() => run({ platform: "darwin", rows, argv: () => ["node", "/fixture/codex.js", arg] }), () => { arg = "fixture-argument-two"; }, ["fixture-argument-one", "fixture-argument-two"]);
  });

  it("keeps comm-only positives when argv is unreadable, but refuses two script candidates", async () => {
    expect((await run({ argv: () => { throw new Error("native must not read argv"); } }))?.pid).toBe(30);
    expect(await run({ rows: [...patchRow(processes, 30, { command: "node" }), { ...processes[3]!, pid: 31, command: "node" }], argv: () => ["node", "codex.js"] })).toBeNull();
  });

  it("retains native argv including remote/resume and revalidates it without exposing arguments", async () => {
    let arg = "--remote=fixture-endpoint", reads = 0;
    const read = () => run({ argv: () => ["/opt/bin/codex", arg] });
    const first = await read();
    expect(first).toMatchObject({ argv: ["/opt/bin/codex", arg], argvRead: true });
    expect(first!.identity).not.toContain(arg);
    arg = "resume";
    expect((await read())!.identity).not.toBe(first!.identity);
    expect(await run({ argv: () => ["codex", String(++reads)] })).toBeNull();
    expect(await run({ argv: () => null })).toMatchObject({ pid: 30, argvRead: false });
  });

  it.each([
    [["codex"], "local"], [["codex", "--profile", "e"], "local"], [["codex", "--remote=fixture"], "remote"],
    [["node", "other.js"], "rejected"], [["python3", "wrapper.py", "--remote", "unix:///fixture/codex.sock"], "rejected"],
    [["codex", "--", "--remote=fixture"], "local"], [null, "unavailable"],
  ] as const)("retains native argv evidence without weakening %j into comm-local proof", async (argv, state) => {
    const found = await run({ argv: () => argv });
    expect(found).toMatchObject({ argvState: state, argvRead: argv !== null });
    if (argv !== null) expect(found!.argv).toEqual([...argv]);
  });

  const outerInfo = { ...info, shell_pid: 8, foreground_processes: [{ pid: 8, argv: ["/bin/sh", "-c", "fixture"] }, { pid: 9, argv: ["/bin/sh", "-c", "fixture"] }, ...info.foreground_processes!] } as ProcessInfo;
  const outerRows: TerminalProcess[] = [
    ...wrapped.filter((r) => r.pid !== 10),
    proc(8, 1, 8, 8, "pts/1", "/bin/sh"), proc(9, 8, 8, 8, "pts/1", "/bin/sh"), { ...processes[0]!, parent: 9, group: 8, foreground: 8 },
  ];

  it("proves the complete outer shell chain before selecting its tmux attachment", async () => {
    expect(tmuxWrapper(outerInfo)).toBe(true);
    const found = await run({ info: outerInfo, rows: outerRows });
    expect(found).toMatchObject({ pid: 30, argv: ["/opt/bin/codex"] });
    expect(found!.identity).toContain("8:800");
    expect(found!.identity).toContain("9:900");
  });

  it.each([
    ["a sibling shell", [...outerRows, { ...outerRows.find((r) => r.pid === 9)!, pid: 12 }]],
    ["a foreign client parent", patchRow(outerRows, 10, { parent: 99 })],
    ["a missing shell", outerRows.filter((r) => r.pid !== 9)],
    ["a non-shell intermediary", patchRow(outerRows, 9, { command: "node" })],
    ["a cycle", patchRow(outerRows, 9, { parent: 10 })],
    ["another tty", patchRow(outerRows, 9, { tty: "pts/8" })],
    ["a background shell", patchRow(outerRows, 9, { group: 99 })],
  ])("refuses outer ancestry with %s", async (_name, rows) => { expect(await run({ info: outerInfo, rows: rows as TerminalProcess[] })).toBeNull(); });

  it.each([8, 9])("refuses missing/reused outer shell birth %s", async (changed) => {
    expect(await run({ info: outerInfo, rows: outerRows, birth: (pid) => (pid === changed ? null : births(pid)) })).toBeNull();
    expect(await run({ info: outerInfo, rows: outerRows, birth: birthFlip(changed, "reuse") })).toBeNull();
  });

  it("includes outer shell births in the binding across requests", async () => {
    let gen = 0;
    await distinctIdentity(() => run({ info: outerInfo, rows: outerRows, birth: (pid) => births(pid) + (pid === 9 ? gen : 0) }), () => { gen++; });
  });

  it("refuses an outer shell reparented between observations, which its parent's exit shows", async () => {
    expect(await run({ info: outerInfo, rows: outerRows, birth: birthFlip(8, "exit") })).toBeNull();
  });

  it("refuses the same tmux pane when its shell takes the foreground back from Codex", async () => {
    let tables = 0;
    const suspended = processes.map((r) => (r.tty === "pts/2" ? { ...r, foreground: 20 } : r));
    expect(await run({ rows: () => (++tables === 1 ? processes : suspended) })).toBeNull();
  });

  it("rejects stale reported membership, a missing root and multiple clients", async () => {
    const extraClient = { ...outerInfo, foreground_processes: [...outerInfo.foreground_processes!, { pid: 12, argv: ["tmux", "attach"] }] } as ProcessInfo;
    for (const value of [
      { ...outerInfo, shell_pid: 99 }, { ...outerInfo, foreground_processes: outerInfo.foreground_processes!.slice(1) },
      { ...outerInfo, foreground_processes: [...outerInfo.foreground_processes!, outerInfo.foreground_processes![0]!] }, extraClient,
    ]) expect(await run({ info: value as ProcessInfo, rows: outerRows })).toBeNull();
    expect(tmuxWrapper(extraClient)).toBe(true);
  });

  const snapshot = (state: string, changed = 40, live = "S+") => parseTerminalProcesses(
    [...wrapped, proc(40, 30, 25, 25, "pts/2", "chrome")]
      .map((r) => `${r.pid} ${r.parent} ${r.group} ${r.foreground} ${r.tty} ${r.pid === changed ? state : live} ${r.command}`).join("\n"),
  );

  it("ignores a zombie foreground peer while keeping live-state changes out of binding identity", async () => {
    let reads = 0;
    expect(await run({ rows: () => (++reads === 1 ? snapshot("Z") : snapshot("Z+", 40, "R+")) })).toMatchObject({ pid: 30, argv: ["/opt/bin/codex"] });
    expect(parseTerminalProcesses("30 25 25 25 pts/2 S+ /opt/bin/codex")).toEqual(parseTerminalProcesses("30 25 25 25 pts/2 R+ /opt/bin/codex"));
  });

  it.each(["S", "R", "S+"])("still refuses a live %s foreground peer", async (state) => { expect(await run({ rows: snapshot(state) })).toBeNull(); });
  it.each([10, 20, 25, 30])("refuses zombie client/root/launcher/Codex PID %s", async (pid) => { expect(await run({ rows: snapshot("Z", pid).filter((r) => r.pid !== 40) })).toBeNull(); });

  it("parses Codex Linux/Darwin state columns separately from the unchanged Kiro parser", () => {
    expect(parseTerminalProcesses("30 20 30 30 pts/2 R+ /opt/bin/codex\n40 30 30 30 pts/2 Z chrome")).toEqual([proc(30, 20, 30, 30, "pts/2", "/opt/bin/codex")]);
    expect(parseTerminalProcesses("30 20 30 30 ttys002 S+ codex\n40 30 30 30 ttys002 Z+ chrome")).toEqual([proc(30, 20, 30, 30, "ttys002", "codex")]);
    expect(parseTerminalProcesses("malformed\n")).toEqual([]);
  });

  const nodeWrapped = patchRow(wrapped, 25, { command: "MainThread" });
  const launcherArgv = (pid: number) => (pid === 25 ? ["/usr/bin/node", "/fixture/codex.js"] : null);

  it("proves a recognised Node Codex launcher and its one native child", async () => {
    expect(await run({ rows: nodeWrapped, argv: launcherArgv })).toMatchObject({ pid: 30 });
  });

  it.each([null, ["node", "other.js"], ["node", "-e", "codex.js"], ["bun", "codex.js"]].map((a) => [a] as const))(
    "refuses an unrecognised Node launcher %j",
    async (argv) => { expect(await run({ rows: nodeWrapped, argv: () => argv })).toBeNull(); },
  );

  it("refuses a Node launcher's changed argv or birth and includes its argv in later binding identity", async () => {
    let reads = 0, gen = 0, arg = "first";
    expect(await run({ rows: nodeWrapped, argv: () => ["node", "codex.js", String(++reads)] })).toBeNull();
    expect(await run({ rows: nodeWrapped, birth: (pid) => births(pid) + (pid === 25 ? gen : 0), argv: () => { gen++; return launcherArgv(25); } })).toBeNull();
    await distinctIdentity(() => run({ rows: nodeWrapped, argv: () => ["node", "codex.js", arg] }), () => { arg = "second"; }, ["codex.js"]);
  });

  const tools: TerminalProcess[] = [...wrapped, proc(40, 30, 25, 25, "pts/2", "node"), proc(41, 40, 25, 25, "pts/2", "rg")];
  const toolArgv = (pid: number) => (pid === 40 ? ["node", "/fixture/mcp.js"] : ["/usr/bin/rg"]);

  it("accepts verified Codex tool descendants without making their lifetimes the conversation identity", async () => {
    let gen = 0;
    const read = () => run({ rows: tools, birth: (pid) => births(pid) + (pid === 40 ? gen : 0), argv: toolArgv });
    const first = await read(); gen++; const second = await read();
    expect(first).not.toBeNull(); expect(second).not.toBeNull();
    expect(first!.identity).toBe(second!.identity);
  });

  it.each([
    ["a sibling", patchRow(tools, 40, { parent: 25 })], ["a missing parent", patchRow(tools, 40, { parent: 99 })],
    ["a cycle", patchRow(tools, 40, { parent: 41 })], ["foreign foreground metadata", patchRow(tools, 40, { foreground: 99 })],
    ["another native Codex", patchRow(tools, 40, { command: "codex" })],
  ])("refuses tool ancestry with %s", async (_name, rows) => { expect(await run({ rows: rows as TerminalProcess[], argv: toolArgv })).toBeNull(); });

  it("refuses another interpreted Codex, unreadable argv and tool reuse during proof", async () => {
    for (const argv of [null, ["node", "codex.js"]]) expect(await run({ rows: tools, argv: () => argv })).toBeNull();
    expect(await run({ rows: tools, birth: birthFlip(40, "reuse"), argv: toolArgv })).toBeNull();
  });

  it("accepts one foreground Codex through its pane root's foreground shell launcher", async () => {
    const found = await run({ rows: wrapped });
    expect(found).toMatchObject({ pid: 30, argv: ["/opt/bin/codex"] });
    expect(found!.identity).toContain("25:2500");
  });

  it.each([
    ["an unrelated foreground shell", [...wrapped, { ...wrapped.at(-1)!, pid: 40 }]],
    ["two native Codex processes", [...wrapped, { ...wrapped.find((r) => r.pid === 30)!, pid: 31 }]],
    ["a missing shell ancestor", wrapped.filter((r) => r.pid !== 25)],
    ["a cyclic parent chain", patchRow(wrapped, 25, { parent: 30 })],
    ["a foreign shell ancestor", patchRow(wrapped, 25, { parent: 99 })],
    ["a non-shell launcher", patchRow(wrapped, 25, { command: "/bin/node" })],
    ["a background launcher", patchRow(wrapped, 25, { group: 99 })],
    ["a launcher on another tty", patchRow(wrapped, 25, { tty: "pts/9" })],
  ])("refuses wrapper ancestry with %s", async (_name, rows) => { expect(await run({ rows: rows as TerminalProcess[] })).toBeNull(); });

  it.each(["exit", "reparent", "reuse"] as const)("refuses wrapper %s during verification", async (change) => {
    expect(await run({ rows: wrapped, birth: birthFlip(change === "reparent" ? 20 : 25, change === "reuse" ? "reuse" : "exit") })).toBeNull();
  });

  it("changes the binding identity when a shell wrapper's birth changes between lookups", async () => {
    let gen = 0;
    await distinctIdentity(() => run({ rows: wrapped, birth: (pid) => births(pid) + (pid === 25 ? gen : 0) }), () => { gen++; });
  });

  it("follows the exact client's current pane, not its attach command's old target", async () => {
    const args: string[][] = [];
    const found = await run({ clients: async (input) => { args.push(input); return mapping; } });
    expect(found).toMatchObject({ pid: 30, argv: ["/opt/bin/codex"] });
    expect([args, found!.identity.includes("$2:@3:%4")]).toEqual([[["-S", "/fixture/tmux.sock"], ["-S", "/fixture/tmux.sock"]], true]);
  });

  it.each([
    ["a local TUI", 30, 30, ["codex"], "unix:///fixture/local.sock"],
    ["a nonlocal listener", 30, 30, ["codex", "--remote", "ws://127.0.0.1:1234"], "ws://127.0.0.1:1234"],
    ["the wrong socket", 30, 30, ["codex", "--remote", "unix:///fixture/local.sock"], "unix:///fixture/other.sock"],
    ["an unrelated process", 1, 30, ["codex", "--remote", "unix:///fixture/local.sock"], "unix:///fixture/local.sock"],
    ["inconsistent foreground metadata", 30, 99, ["codex", "--remote", "unix:///fixture/local.sock"], "unix:///fixture/local.sock"],
  ] as const)("refuses a foreground app server beside %s", async (_name, parent, foreground, tui, listen) => {
    const rows = [...processes, proc(31, parent, 30, foreground, "pts/2", "codex")];
    expect(await run({ rows, argv: (pid) => (pid === 30 ? tui : ["codex", "app-server", "--listen", listen]) })).toBeNull();
  });

  it.each([
    ["wrong client", mapping.replace(/^10\t/, "12\t")], ["wrong outer tty", mapping.replace("/dev/pts/1", "/dev/pts/8")],
    ["wrong socket", mapping.replace("/fixture/tmux.sock", "/other/tmux.sock")], ["duplicate client", mapping + mapping],
    ["control client", mapping.replace(/\t0\t0\n$/, "\t1\t0\n")], ["dead pane with reused PID and tty", mapping.replace(/\t0\n$/, "\t1\n")],
    ["missing pane liveness", mapping.replace(/\t0\n$/, "\n")], ["incomplete mapping", "10\t/dev/pts/1\n"],
  ])("rejects %s", async (_name, value) => { expect(await run({ clients: async () => value })).toBeNull(); });

  it.each(["%4", "@3", "$2", "/dev/pts/2"])("rejects a switched %s between reads", async (value) => {
    let reads = 0;
    expect(await run({ clients: async () => (++reads === 1 ? mapping : mapping.replace(value, value + "9")) })).toBeNull();
  });

  it.each(["dead", "reparented"] as const)("rejects a pane that becomes %s between reads", async (change) => {
    let reads = 0;
    expect(await run({
      clients: async () => (++reads > 1 && change === "dead" ? mapping.replace(/\t0\n$/, "\t1\n") : mapping),
      birth: change === "reparented" ? birthFlip(11, "exit") : births,
    })).toBeNull();
  });

  it.each(["readable", "unreadable", "throwing"] as const)("validates native candidate births with %s argv", async (argvMode) => {
    const argv = () => { if (argvMode === "throwing") throw new Error("argv unavailable"); return argvMode === "readable" ? ["/opt/bin/codex"] : null; };
    expect(await run({ birth: birthFlip(30, "first-null"), argv })).toBeNull();
    expect(await run({ birth: birthFlip(30, "reuse"), argv })).toBeNull();
    const found = await run({ argv });
    expect(found).toMatchObject({ pid: 30, argvRead: argvMode === "readable" });
    if (argvMode !== "readable") expect(found!.argv).toEqual(["/opt/bin/codex"]);
  });

  it.each([10, 11, 20, 30])("rejects PID %s reuse", async (reused) => { expect(await run({ birth: birthFlip(reused, "reuse") })).toBeNull(); });

  it.each([
    ["client no longer foreground", patchRow(processes, 10, { foreground: 99 })], ["wrong pane root", processes.filter((r) => r.pid !== 20)],
    ["pane root owned by another server", patchRow(processes, 20, { parent: 99 })], ["unrelated Codex", patchRow(processes, 30, { parent: 99 })],
    ["another foreground process", [...processes, { ...processes[3]!, pid: 31 }]], ["a shell only", patchRow(processes, 30, { command: "/bin/bash" })],
    ["wrong inner tty", patchRow(processes, 30, { tty: "pts/9" })],
  ])("rejects %s", async (_name, rows) => { expect(await run({ rows: rows as TerminalProcess[] })).toBeNull(); });

  it("refuses inaccessible lookups and unknown births", async () => {
    expect(await run({ clients: async () => { throw new Error("denied"); } })).toBeNull();
    expect(await run({ birth: () => null })).toBeNull();
  });

  it("recognizes unsupported tmux commands without querying their socket", async () => {
    let queries = 0;
    const read = async () => { queries++; return mapping; };
    for (const [argv, isWrapped] of [
      [["codex"], false], [["zsh (kiro-cli-term)"], false], [["tmux", "-C", "attach"], true],
      [["tmux", "-S", "relative.sock", "attach"], true], [["tmux", "-f", "/dev/null", "attach"], true],
    ] as const) {
      const other: ProcessInfo = { pane_id: "fixture", foreground_processes: [{ pid: 10, name: argv[0], argv: [...argv] }] };
      expect([tmuxWrapper(other, "linux"), await tmuxCodexProcess(other, "linux", read)]).toEqual([isWrapped, null]);
    }
    expect([await tmuxCodexProcess(info, "win32", read), queries]).toEqual([null, 0]);
  });
});
