import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdirSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as agentToolLaunch from "./agent-tools/launch.ts";
import { agentLaunch, dshEffortArgs, readAgentAliases, readBrowserToolSetting, useApprovalHub } from "./agent-launch.ts";
import { cmdApprovals } from "./approvals/cmd.ts";
import type { CodexServers } from "./approvals/codex.ts";
import { ApprovalHub, type ApprovalAdapter } from "./approvals/hub.ts";
import * as herdr from "./herdr/client.ts";
import * as runtime from "./herdr-core/runtime.ts";
import { requestIdContext, wordHerdrFailures } from "./http.ts";
import { launchedAgents } from "./launched-agents.ts";
import * as served from "./runtime/capabilities.ts";
import { tempTracker } from "./server-test-helpers.ts";
import * as shellAgent from "./shell-agent.ts";

const ULTRACODE = JSON.stringify({ ultracode: true });
const PANE = "agent-launch-test-pane";
const temps = tempTracker("ovis-agent-launch-");

describe("agentLaunch", () => {
  afterEach(() => { launchedAgents.forget(PANE); temps.cleanup(); });
  const rootDir = () => realpathSync(temps.make());
  const settingsDir = () => join(rootDir(), "claude-settings");
  const launch = async (kind: string, args: string[], options: { platform: string; settingsDir: string }) => {
    const starts: Parameters<typeof herdr.agentStart>[0][] = [];
    const start = spyOn(herdr, "agentStart").mockImplementation(async (params) => { starts.push(params); return {}; });
    try { expect(await agentLaunch(PANE, { kind, name: `${kind}-launch-test`, args }, undefined, undefined, options)).toEqual({ agent_started: true }); }
    finally { start.mockRestore(); }
    expect(starts).toHaveLength(1);
    return starts[0]!;
  };
  async function withHub<T>(adapters: ApprovalAdapter[], probe: Parameters<typeof useApprovalHub>[1], fn: (dir: string) => Promise<T>, codex?: CodexServers): Promise<T> {
    const dir = rootDir(), hub = new ApprovalHub(join(dir, "h"), adapters, { relay: ["relay"] });
    useApprovalHub(hub, probe, codex);
    try { return await fn(dir); } finally { useApprovalHub(null); hub.stop(); }
  }

  it("writes inline Claude --settings to a file on Windows only, and refuses remote shell agents", async () => {
    const winDir = settingsDir(), args = ["--effort", "medium", "--settings", ULTRACODE];
    const started = await launch("claude", args, { platform: "win32", settingsDir: winDir });
    expect(started).toMatchObject({ name: "claude-launch-test", kind: "claude", paneId: PANE });
    expect([started.args!.slice(0, 3), dirname(started.args![3]!), readFileSync(started.args![3]!, "utf8"), args]).toEqual([["--effort", "medium", "--settings"], winDir, ULTRACODE, ["--effort", "medium", "--settings", ULTRACODE]]);
    const otherDir = settingsDir(), codex = ["--settings", ULTRACODE];
    expect((await launch("claude", args, { platform: "linux", settingsDir: otherDir })).args).toBe(args);
    expect((await launch("codex", codex, { platform: "win32", settingsDir: otherDir })).args).toBe(codex);
    expect(existsSync(otherDir)).toBe(false);

    const machine = spyOn(runtime, "hcMachine").mockReturnValue({ name: "lab", id: "lab-id" });
    const typed = spyOn(herdr, "paneSendText").mockImplementation(async () => ({}) as never);
    try {
      expect(await agentLaunch(PANE, { kind: "gjc" })).toMatchObject({ agent_started: false, error: { code: "other_machine" } });
      expect(typed).not.toHaveBeenCalled();
    } finally { machine.mockRestore(); typed.mockRestore(); }
  });

  it("wires approval hooks for shell/herdr agents, passes Claude cwd, and pins cmd --mod to probed executable", async () => {
    const adapter = (kind: string): ApprovalAdapter => ({ kind, supports: (v) => v === "1.0.0", launchArgs: (a, h) => [...a ?? [], "--hook", h.command], toCard: () => null, decision: () => null, toAnswer: () => "{}" });
    const asked: string[] = [];
    await withHub([adapter("omo"), adapter("hooked")], async (kind) => { asked.push(kind); return { version: "1.0.0" }; }, async () => {
      const shell = spyOn(shellAgent, "startShellAgent").mockImplementation(async () => null);
      try {
        expect(await agentLaunch(PANE, { kind: "omo", args: ["--x"] })).toEqual({ agent_started: true });
        expect(shell.mock.calls[0]![2]).toEqual(["--x", "--hook", "relay"]);
        expect((await launch("hooked", ["--y"], { platform: "linux", settingsDir: settingsDir() })).args).toEqual(["--y", "--hook", "relay"]);
        expect(asked).toEqual(["omo", "hooked"]);
      } finally { shell.mockRestore(); }
    });

    const folders: (string | null | undefined)[] = [];
    await withHub([{ kind: "claude", supports: () => true, launchArgs: (a, _h, _d, cwd) => { folders.push(cwd); return [...a ?? []]; }, toCard: () => null, decision: () => null, toAnswer: () => "{}" }], async () => ({ version: "2.1.330" }), async () => {
      const pane = spyOn(herdr, "paneGet").mockResolvedValue({ pane_id: PANE, workspace_id: "w1", tab_id: "w1:t1", terminal_id: PANE, cwd: "/work/project", agent_status: "idle", focused: true, revision: 0 });
      try { await launch("claude", [], { platform: "linux", settingsDir: settingsDir() }); expect(folders).toEqual(["/work/project"]); } finally { pane.mockRestore(); }
    });

    const dir = rootDir(), other = join(dir, "workspace bin");
    mkdirSync(other);
    for (const bin of [dir, other]) writeFileSync(join(bin, "cmd"), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
    const hub = new ApprovalHub(join(dir, "h"), [cmdApprovals]);
    useApprovalHub(hub, async () => ({ version: "1.93.4", executable: join(dir, "cmd") }));
    const cap = spyOn(served, "capabilities").mockReturnValue(served.HERDR_CORE);
    const marked = spyOn(agentToolLaunch, "markLocalAgentLaunch").mockResolvedValue(undefined);
    const found = spyOn(shellAgent, "shellAgentExecutable").mockReturnValue(join(dir, "cmd"));
    try {
      const plain = ["--name", "a user's run"], start = await launch("cmd", plain, { platform: "linux", settingsDir: dir });
      for (const path of [dir, other]) {
        const proc = Bun.spawn([start.program!], { env: { ...process.env, PATH: path }, stdout: "pipe" });
        const words = (await new Response(proc.stdout).text()).trimEnd().split("\n");
        expect(await proc.exited).toBe(0);
        expect(words).toEqual(path === dir ? ["--mod", expect.stringMatching(/ovis-chat-bridge\.ts$/), ...plain] : plain);
      }
      cap.mockReturnValue(served.HERDR);
      const typed = spyOn(shellAgent, "startShellAgent").mockResolvedValue(null);
      try {
        expect(await agentLaunch(PANE, { kind: "cmd", name: "cmd-launch-test", args: plain }, undefined, undefined, { platform: "linux", settingsDir: dir })).toEqual({ agent_started: true });
        expect(typed.mock.calls.map((c) => c[2])).toEqual([plain]);
      } finally { typed.mockRestore(); }
    } finally { found.mockRestore(); cap.mockRestore(); marked.mockRestore(); useApprovalHub(null); hub.stop(); }
  });

  it("handles Codex launcher lifecycle, abandonment, and alias-resolved agent programs (#3727)", async () => {
    const launches: { paneId: string; args: readonly string[] | undefined; version: string | null }[] = [], abandoned: string[] = [];
    const codex = {
      launch: (paneId: string, args: readonly string[] | undefined, version: string | null) => { launches.push({ paneId, args, version }); return "/tmp/ovis-codex-x/launch"; },
      abandon: (paneId: string, program: string) => { abandoned.push(`${paneId} ${program}`); },
    } as unknown as CodexServers;
    await withHub([], async () => ({ version: "0.171.0" }), async () => {
      const cap = spyOn(served, "capabilities").mockReturnValue(served.HERDR_CORE);
      const marked = spyOn(agentToolLaunch, "markLocalAgentLaunch").mockResolvedValue(undefined);
      try {
        expect(await launch("codex", ["--model", "m"], { platform: "linux", settingsDir: settingsDir() })).toMatchObject({ kind: "codex", args: ["--model", "m"], program: "/tmp/ovis-codex-x/launch" });
        expect(launches).toEqual([{ paneId: PANE, args: ["--model", "m"], version: "0.171.0" }]);
        expect((await launch("codex", ["--model", "m"], { platform: "win32", settingsDir: settingsDir() })).program).toBeUndefined();
        const failing = spyOn(herdr, "agentStart").mockRejectedValue(new Error("no shell"));
        try { expect(await agentLaunch(PANE, { kind: "codex", name: "codex-1", args: [] }, undefined, undefined, { platform: "linux" })).toMatchObject({ agent_started: false }); }
        finally { failing.mockRestore(); }
        expect(abandoned).toEqual([`${PANE} /tmp/ovis-codex-x/launch`]);
        cap.mockReturnValue(served.HERDR);
        expect((await launch("codex", ["--model", "m"], { platform: "linux", settingsDir: settingsDir() })).program).toBeUndefined();
        expect(launches).toHaveLength(2);

        launches.length = 0;
        cap.mockReturnValue(served.HERDR_CORE);
        readAgentAliases(async (kind) => kind === "claude" || kind === "codex" ? `/home/me/bin/${kind}` : null);
        expect(await launch("claude", ["--model", "m"], { platform: "linux", settingsDir: settingsDir() })).toMatchObject({ args: ["--model", "m"], agentProgram: "/home/me/bin/claude" });
        const aliasedCodex = await launch("codex", ["--model", "m"], { platform: "linux", settingsDir: settingsDir() });
        expect(aliasedCodex).toMatchObject({ args: ["--model", "m"], agentProgram: "/home/me/bin/codex" });
        expect(aliasedCodex.program).toBeUndefined();
        expect(launches).toEqual([]);
        expect((await launch("gemini", [], { platform: "linux", settingsDir: settingsDir() })).agentProgram).toBeUndefined();
        cap.mockReturnValue(served.HERDR);
        expect((await launch("claude", [], { platform: "linux", settingsDir: settingsDir() })).agentProgram).toBeUndefined();
      } finally { marked.mockRestore(); cap.mockRestore(); readAgentAliases(async () => null); }
    }, codex);
  });

  describe("dsh-tui effort handling", () => {
    const effortFile = (root: string) => join(root, ".dsh-tui", "effort.json");
    const saved = (root: string) => JSON.parse(readFileSync(effortFile(root), "utf8"));
    const dsh = (args: string[], home: string, kind = "dsh-tui") => agentLaunch(PANE, { kind, args }, undefined, undefined, { home });
    const shellStarts = (root: string) => {
      const calls: { kind: string; args: string[] | undefined; file: string | null; finish: (pid: number | null) => void; fail: (error: Error) => void }[] = [], waiting: (() => void)[] = [];
      const spy = spyOn(shellAgent, "startShellAgent").mockImplementation((kind, _pane, args) => new Promise((resolve, reject) => {
        calls.push({ kind, args, file: existsSync(effortFile(root)) ? readFileSync(effortFile(root), "utf8") : null, finish: resolve, fail: reject });
        waiting.splice(0).forEach((w) => w());
      }));
      return { calls, called: async (count: number) => { while (calls.length < count) await new Promise<void>((w) => waiting.push(w)); }, restore: () => spy.mockRestore() };
    };

    it("parses --effort before --, persists it, requires home only when set, and handles rollback/concurrent edits", async () => {
      for (const [args, expected] of [
        [[], { args: [], effort: undefined }], [["--effort", "low"], { args: [], effort: "low" }],
        [["--effort=off", "/tmp/project"], { args: ["/tmp/project"], effort: "off" }],
        [["--", "--effort", "bogus"], { args: ["--", "--effort", "bogus"], effort: undefined }],
        [["--effort", "high", "--", "--effort=max"], { args: ["--", "--effort=max"], effort: "high" }],
      ] as [string[], ReturnType<typeof dshEffortArgs>][]) expect(dshEffortArgs(args)).toEqual(expected);
      expect(dshEffortArgs(["--effort", "medium"]).effort).toBeUndefined();

      const root = rootDir(), cleanRoot = rootDir(), fresh = rootDir();
      const shell = shellStarts(root);
      try {
        const launched = dsh(["--effort", "low", "/tmp/project"], root);
        await shell.called(1);
        expect([shell.calls[0]!.args, JSON.parse(shell.calls[0]!.file!)]).toEqual([["/tmp/project"], { effort: "low" }]);
        shell.calls[0]!.finish(4242);
        expect([await launched, saved(root)]).toEqual([{ agent_started: true }, { effort: "low" }]);

        const skipped = [dsh(["--effort", "low"], cleanRoot, "gjc"), dsh(["--", "--effort", "bogus"], cleanRoot)];
        await shell.called(3);
        expect(shell.calls.slice(1).map((c) => c.args)).toEqual([["--effort", "low"], ["--", "--effort", "bogus"]]);
        for (const c of shell.calls.slice(1)) c.finish(null);
        expect([await Promise.all(skipped), existsSync(join(cleanRoot, ".dsh-tui"))]).toEqual([[{ agent_started: true }, { agent_started: true }], false]);

        const refused = await dsh(["--effort", "max"], "");
        expect(refused).toMatchObject({ agent_started: false, error: { code: "agent_start_failed" } });
        expect(refused.agent_started === false && refused.error.message).toContain("effort.json");
        expect(existsSync(join(process.cwd(), ".dsh-tui"))).toBeFalse();
        const plain = dsh(["/tmp/project"], "");
        await shell.called(4);
        expect(shell.calls[3]!.args).toEqual(["/tmp/project"]);
        shell.calls[3]!.finish(null);
        expect(await plain).toEqual({ agent_started: true });

        // Restore previous value and delete newly created file on failure
        writeFileSync(effortFile(root), JSON.stringify({ effort: "high" }));
        const kept = dsh(["--effort", "off"], root);
        await shell.called(5);
        expect(saved(root)).toEqual({ effort: "off" });
        shell.calls[4]!.fail(new Error("dsh-tui did not start in the pane"));
        expect([await kept, saved(root)]).toMatchObject([{ agent_started: false, error: { message: "dsh-tui did not start in the pane" } }, { effort: "high" }]);

        const none = dsh(["--effort", "low"], fresh);
        await shell.called(6);
        expect(saved(fresh)).toEqual({ effort: "low" });
        shell.calls[5]!.fail(new Error("dsh-tui is not on this server's PATH or its login shell's"));
        expect([await none, existsSync(effortFile(fresh))]).toMatchObject([{ agent_started: false }, false]);

        // Concurrent edits (different value or re-written same value with older mtime) preserved
        const r1 = dsh(["--effort", "off"], root), r2 = dsh(["--effort", "low"], fresh);
        await shell.called(8);
        for (const at of [root, fresh]) writeFileSync(effortFile(at), JSON.stringify({ effort: "max" }, null, 2));
        for (const c of shell.calls.slice(6, 8)) c.fail(new Error("dsh-tui did not start in the pane"));
        expect(await Promise.all([r1, r2])).toMatchObject([{ agent_started: false }, { agent_started: false }]);
        expect([saved(root), saved(fresh)]).toEqual([{ effort: "max" }, { effort: "max" }]);

        writeFileSync(effortFile(root), JSON.stringify({ effort: "high" }));
        const sameRewrite = dsh(["--effort", "off"], root);
        await shell.called(9);
        writeFileSync(effortFile(root), JSON.stringify({ effort: "off" }, null, 2));
        utimesSync(effortFile(root), new Date(2001, 0, 1), new Date(2001, 0, 1));
        shell.calls[8]!.fail(new Error("dsh-tui did not start in the pane"));
        expect([await sameRewrite, saved(root)]).toMatchObject([{ agent_started: false }, { effort: "off" }]);

        // Rollback rmSync failure logs warning and returns original start error
        const rollbackRoot = rootDir(), warned = spyOn(console, "warn").mockImplementation(() => {});
        const removal = spyOn(fs, "rmSync").mockImplementation(() => { throw new Error("EACCES: permission denied"); });
        try {
          const ans = dsh(["--effort", "low"], rollbackRoot);
          await shell.called(10);
          shell.calls[9]!.fail(new Error("dsh-tui did not start in the pane"));
          expect(await ans).toMatchObject({ agent_started: false, error: { code: "agent_start_failed", message: "dsh-tui did not start in the pane" } });
          expect([removal.mock.calls.length, warned.mock.calls.length]).toEqual([1, 1]);
        } finally { removal.mockRestore(); warned.mockRestore(); }
      } finally { shell.restore(); }
    });
  });
});

describe("browser tools and error wording", () => {
  let stored: unknown = undefined;
  afterEach(() => { readBrowserToolSetting(() => undefined, ""); stored = undefined; launchedAgents.forget(PANE); temps.cleanup(); });
  const toolsDir = () => { const d = join(realpathSync(temps.make("ovis-browser-tool-")), "browser-tools"); readBrowserToolSetting(() => stored, d); return d; };
  const started = async (kind: string, args?: string[]) => {
    const starts: Parameters<typeof herdr.agentStart>[0][] = [];
    const start = spyOn(herdr, "agentStart").mockImplementation(async (params) => { starts.push(params); return {}; });
    try { expect(await agentLaunch(PANE, { kind, name: `${kind}-tool-test`, ...(args === undefined ? {} : { args }) }, undefined, undefined, { platform: "linux" })).toEqual({ agent_started: true }); }
    finally { start.mockRestore(); }
    return starts[0]!.args;
  };

  it("attaches browser tool MCP configs, replaces symlinks safely, skips unconfigured/unsupported/remote agents", async () => {
    const dir = toolsDir();
    stored = { claude: "chrome-devtools", codex: "playwright" };
    const claude = await started("claude", ["--effort", "high"]);
    expect(claude).toEqual(["--effort", "high", "--mcp-config", join(dir, "claude-chrome-devtools.json")]);
    expect(JSON.parse(readFileSync(claude![3]!, "utf8")).mcpServers["ovis-browser"].args).toEqual(["-y", "chrome-devtools-mcp@1.13.0", "--isolated"]);
    const codex = await started("codex", ["--", "hello"]);
    expect([codex![0], codex!.slice(-2)]).toEqual(["-c", ["--", "hello"]]);
    expect(codex!.join(" ")).toContain("@playwright/mcp@0.0.86");

    const linkDir = toolsDir(), target = join(dirname(linkDir), "agent-own-settings.json");
    stored = { claude: "playwright" };
    mkdirSync(linkDir, { recursive: true });
    writeFileSync(target, '{"own":true}');
    fs.symlinkSync(target, join(linkDir, "claude-playwright.json"));
    await started("claude");
    expect([readFileSync(target, "utf8"), fs.lstatSync(join(linkDir, "claude-playwright.json")).isSymbolicLink()]).toEqual(['{"own":true}', false]);

    const emptyDir = toolsDir();
    stored = { codex: "playwright", grok: "playwright" };
    expect([await started("claude", ["--effort", "high"]), await started("claude"), await started("grok"), existsSync(emptyDir)]).toEqual([["--effort", "high"], undefined, undefined, false]);

    const remoteDir = toolsDir();
    stored = { copilot: "playwright" };
    const machine = spyOn(runtime, "hcMachine").mockReturnValue({ name: "lab", id: "lab-id" }), warn = spyOn(console, "warn").mockImplementation(() => {});
    try { expect(await started("copilot")).toBeUndefined(); } finally { machine.mockRestore(); warn.mockRestore(); }
    expect(existsSync(remoteDir)).toBe(false);
  });

  it.each([
    ["HerdrError", () => new herdr.HerdrError("agent_name_taken", "herdr's own words", true, true), { code: "agent_name_taken", message: "herdr's own words" }, { code: "worded", message: "the view's words" }],
    ["bridge TypeError", () => new TypeError("a fault of the bridge's own"), { code: "agent_start_failed", message: "a fault of the bridge's own" }, { code: "agent_start_failed", message: "the view's words" }],
  ] as const)("words failed start answers for %s", async (_label, makeErr, plainErr, wordedErr) => {
    const view = () => ({ code: "worded", message: "the view's words" });
    const start = spyOn(herdr, "agentStart").mockImplementation(async () => { throw makeErr(); });
    try {
      const plain = await agentLaunch(PANE, { kind: "claude", name: "claude-view-test" });
      const worded = await requestIdContext.run({ id: "r", route: "" }, async () => { wordHerdrFailures(view, (r) => r); return agentLaunch(PANE, { kind: "claude", name: "claude-view-test" }); });
      expect([plain, worded]).toEqual([{ agent_started: false, error: plainErr }, { agent_started: false, error: wordedErr }]);
    } finally { start.mockRestore(); }
  });
});
