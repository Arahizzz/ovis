import { afterEach, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import * as conversation from "./conversation.ts";
import * as client from "./herdr/client.ts";
import { commandInvocations, commandOutcome } from "./outcome.ts";
import { handlePromptRequest, noteSubmitted } from "./prompt.ts";
import { processStartedAtAsync } from "./process-start.ts";
import { GJC_NATIVE_DIRECTORY } from "../shared/gjc-native.ts";
import type { HerdrPane, PanePromptResponse, SessionSnapshot, SlashCommand } from "../shared/protocol.ts";
import { tempTracker, withEnv } from "../shared/fs-test-helpers.ts";

const AT = Date.parse("2026-10-20T00:00:00Z");
const realStat = fs.statSync;
const line = (entry: object) => `${JSON.stringify(entry)}\n`;
const claudeAt = (path: string) => async () => {
  const proven = realStat(path, { bigint: true });
  return { source: "claude-transcript" as const, path, claudeFile: `${proven.dev}:${proven.ino}` };
};
const bytesRead = (reads: ReturnType<typeof spyOn<typeof fs, "readSync">>) =>
  reads.mock.results.reduce((sum, r) => sum + (r.type === "return" && typeof r.value === "number" ? r.value : 0), 0);
const localCmd = (content: string, offsetMs: number) =>
  line({ type: "system", subtype: "local_command", timestamp: new Date(AT + offsetMs).toISOString(), content });
const cmdEcho = (name: string) => localCmd(`<command-name>${name}</command-name>\n<command-message>command</command-message>`, 10);
const THINKING_CMD: SlashCommand = { name: "thinking", source: "builtin", description: "", forms: [{ match: "bare", interaction: "none" }, { match: "other", interaction: "none" }] };
const thinkingSent = (id: string, agent: string) => ({
  id, text: "/thinking high", at: AT, agent, identity: "fixture", screen: "", form: null,
  invocations: commandInvocations(agent, "/thinking high", [THINKING_CMD]),
});

const dirs = tempTracker("command-transcript-");
const cleanups: (() => void | Promise<void>)[] = [];
const track = <T extends { mockRestore(): void }>(spy: T): T => { cleanups.push(() => spy.mockRestore()); return spy; };

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  conversation.betweenAuthorizationForTests(null);
  conversation.forgetTranscriptState();
  dirs.cleanup();
});

function claudePromptRig(prefix: string, id: string) {
  const root = dirs.make(prefix);
  const path = join(root, "session.jsonl");
  const pane = { pane_id: root, terminal_id: "term", workspace_id: "w", tab_id: "t", focused: false, revision: 0, agent: "claude", agent_status: "idle", cwd: root };
  track(spyOn(Date, "now").mockReturnValue(AT + 30));
  track(spyOn(conversation, "paneTranscript").mockImplementation(claudeAt(path)));
  track(spyOn(client, "sessionSnapshot").mockResolvedValue({ panes: [pane], layouts: [], agents: [], workspaces: [], tabs: [], protocol: 22, version: "fixture" }));
  track(spyOn(client, "paneRead").mockResolvedValue({ ...pane, text: "", source: "detection", format: "text", truncated: false }));
  const url = new URL(`http://localhost/api/pane/prompt?pane_id=${encodeURIComponent(pane.pane_id)}`);
  const submit = () => noteSubmitted(pane.pane_id, "/context", {
    id, text: "/context", at: AT, agent: "claude", identity: JSON.stringify([pane.terminal_id, undefined]),
    screen: "", store: null, form: null, invocations: commandInvocations("claude", "/context", []),
  });
  const prompt = async () => await (await handlePromptRequest(new Request(url), url))?.json() as PanePromptResponse;
  return { root, path, pane, submit, prompt };
}

it("shares unchanged snapshots and parses only verified appends within the read budget", async () => {
  const path = join(dirs.make("command-transcript-cache-"), "session.jsonl");
  const record = (modelId: string) => line({ type: "model_change", timestamp: "2026-10-20T00:00:00Z", modelId });
  fs.writeFileSync(path, record("old").repeat(10_000));
  track(spyOn(conversation, "paneTranscript").mockImplementation(claudeAt(path)));
  const reads = track(spyOn(fs, "readSync"));
  const parses = track(spyOn(JSON, "parse"));
  const first = await conversation.readCommandTranscript("viewer-one");
  expect(first?.records).toHaveLength(10_000);
  const firstReads = reads.mock.calls.length;
  expect(firstReads).toBeGreaterThan(0);
  parses.mockClear();
  expect(await conversation.readCommandTranscript("viewer-two")).toBe(first);
  expect(reads.mock.calls.length).toBe(firstReads);
  expect(parses.mock.calls).toHaveLength(0);
  reads.mockClear();
  fs.appendFileSync(path, record("new"));
  const grown = await conversation.readCommandTranscript("viewer-two");
  expect(bytesRead(reads)).toBeLessThanOrEqual(conversation.TRANSCRIPT_WINDOW_BYTES);
  expect(parses.mock.calls.length).toBeLessThanOrEqual(5);
  expect(grown?.records).toHaveLength(10_001);
  reads.mockClear();
  parses.mockClear();
  expect(await conversation.readCommandTranscript("viewer-one")).toBe(grown);
  expect(reads.mock.calls).toHaveLength(0);
  expect(parses.mock.calls).toHaveLength(0);
  const stat = fs.statSync(path);
  fs.utimesSync(path, stat.atime, new Date(stat.mtimeMs + 1000));
  expect(await conversation.readCommandTranscript("viewer-two")).not.toBe(grown);
  expect(reads.mock.calls.length).toBeGreaterThan(0);
  expect(parses.mock.calls.length).toBeGreaterThanOrEqual(10_001);
});

it("invalidates rewritten and replaced transcripts and completes a torn tail only once", async () => {
  const root = dirs.make("command-transcript-rewrite-");
  const path = join(root, "session.jsonl");
  const record = (modelId: string) => line({ type: "model_change", timestamp: "2026-10-20T00:00:00Z", modelId });
  fs.writeFileSync(path, record("old"));
  track(spyOn(conversation, "paneTranscript").mockImplementation(claudeAt(path)));
  const first = await conversation.readCommandTranscript("viewer");
  const next = record("new");
  fs.appendFileSync(path, next.slice(0, 20));
  expect((await conversation.readCommandTranscript("viewer"))?.records).toHaveLength(1);
  fs.appendFileSync(path, next.slice(20));
  const completed = await conversation.readCommandTranscript("viewer");
  expect(completed?.records.map(({ entry }) => entry.modelId)).toEqual(["old", "new"]);
  expect(await conversation.readCommandTranscript("another-viewer")).toBe(completed);
  fs.writeFileSync(path, record("replacement"));
  const rewritten = await conversation.readCommandTranscript("viewer");
  expect(rewritten?.identity).not.toBe(first?.identity);
  expect(rewritten?.records.map(({ entry }) => entry.modelId)).toEqual(["replacement"]);
  const replacement = join(root, "replacement.jsonl");
  fs.writeFileSync(replacement, record("other-inode"));
  fs.renameSync(replacement, path);
  const replaced = await conversation.readCommandTranscript("viewer");
  expect(replaced?.identity).not.toBe(rewritten?.identity);
  expect(replaced?.records.map(({ entry }) => entry.modelId)).toEqual(["other-inode"]);
});

it.each(["claude-transcript", "omp-transcript"] as const)("reads clear boundaries from the current bounded snapshot: %s", async (source) => {
  const path = join(dirs.make("command-transcript-clear-"), "session.jsonl");
  const clear = source === "claude-transcript"
    ? { type: "user", message: { role: "user", content: "<command-name>/clear</command-name>" } }
    : { type: "custom", customType: "context_clear" };
  fs.writeFileSync(path, [{ type: "model_change", modelId: "before" }, clear, { type: "model_change", modelId: "after" }].map((e) => JSON.stringify(e)).join("\n"));
  const written = fs.statSync(path, { bigint: true });
  track(spyOn(conversation, "paneTranscript").mockImplementation(source === "omp-transcript" ? async () => ({ source, path, ompFile: `${written.dev}:${written.ino}` }) : claudeAt(path)));
  const reads = track(spyOn(fs, "readSync"));
  const snapshot = await conversation.readCommandTranscript("viewer");
  expect(snapshot?.records.filter(({ entry }) => entry.type === "model_change").map(({ entry }) => entry.modelId)).toEqual(["after"]);
  expect(bytesRead(reads)).toBeLessThanOrEqual(conversation.TRANSCRIPT_WINDOW_BYTES);
});

it.each(["plain", "unchanged-row", "reserved-echo"] as const)("does not complete /context through the prompt route after a larger /version rewrite: %s", async (rewrite) => {
  const rig = claudePromptRig("command-route-rewrite-", "route-context");
  const finalRow = rewrite === "plain" ? "" : line({ type: "progress", uuid: "unchanged-final-row" });
  const stdout = localCmd("<local-command-stdout>fixture-version-output</local-command-stdout>", 20);
  expect(Buffer.byteLength(cmdEcho("/context"))).toBe(Buffer.byteLength(cmdEcho("/version")));
  fs.writeFileSync(rig.path, cmdEcho("/context") + finalRow + (rewrite === "plain" ? "" : stdout.slice(0, 25)));
  rig.submit();
  const cached = await conversation.readCommandTranscript(rig.pane.pane_id);
  if (rewrite === "reserved-echo") expect((await rig.prompt()).outcomes?.at(-1)).toMatchObject({ state: "accepted", evidence: [] });
  fs.writeFileSync(rig.path, cmdEcho("/version") + finalRow + stdout);
  expect((await rig.prompt()).outcomes?.at(-1)).toMatchObject({ state: "accepted", evidence: [] });
  const rewritten = await conversation.readCommandTranscript(rig.pane.pane_id);
  expect(rewritten).not.toBe(cached);
  expect(rewritten?.records).toHaveLength(finalRow ? 3 : 2);
  fs.appendFileSync(rig.path, line({ type: "model_change", timestamp: new Date(AT + 40).toISOString(), modelId: "fixture" }));
  const appended = await conversation.readCommandTranscript(rig.pane.pane_id);
  expect(appended?.identity).toBe(rewritten?.identity);
  expect(appended?.records).toHaveLength(finalRow ? 4 : 3);
});

it.each(["foreign", "fifo"] as const)("does not observe /context from a file swapped in for the outcome read's open (#3398): %s", async (swap) => {
  const rig = claudePromptRig("command-route-swap-", "route-swap");
  const foreign = join(rig.root, swap === "fifo" ? "fifo" : "foreign.jsonl");
  const echo = cmdEcho("/context");
  const stdout = localCmd("<local-command-stdout>foreign-context-output</local-command-stdout>", 20);
  const filler = (row: string) => line({ type: "progress", uuid: "x".repeat(Buffer.byteLength(row) - 30) });
  fs.writeFileSync(rig.path, filler(echo) + filler(stdout));
  expect(fs.statSync(rig.path).size).toBe(Buffer.byteLength(echo + stdout));
  // a FIFO no one writes to: an open that waits on it would hang the server
  if (swap === "fifo") expect(Bun.spawnSync(["mkfifo", foreign]).exitCode).toBe(0);
  else fs.writeFileSync(foreign, echo + stdout);
  const open = fs.openSync;
  let swaps = 0;
  track(spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
    if (args[0] !== rig.path || swaps === 0) return open(...args);
    swaps -= 1;
    return open(foreign, ...args.slice(1) as [fs.OpenMode]);
  }) as typeof fs.openSync));
  rig.submit();
  expect((await conversation.readCommandTranscript(rig.pane.pane_id))?.records).toHaveLength(2);
  const stat = fs.statSync(rig.path);
  fs.utimesSync(rig.path, stat.atime, new Date(stat.mtimeMs + 1000));
  swaps = 1;
  const swapped = await rig.prompt();
  expect(swaps).toBe(0);
  expect(swapped.outcomes?.at(-1)).toMatchObject({ state: "accepted", evidence: [] });
});

it("does not observe an omp command from a transcript swapped in after its resolver authorized one (#3398)", async () => {
  const home = fs.realpathSync(dirs.make("command-omp-swap-"));
  await withEnv({ HOME: home }, async () => {
    const cwd = join(home, "project");
    fs.mkdirSync(cwd);
    const store = join(home, ".omp/agent/sessions", cwd.replaceAll("/", "-"));
    fs.mkdirSync(store, { recursive: true });
    const path = join(store, "2026-10-01_s1.jsonl"), foreign = join(home, "foreign.jsonl");
    const header = line({ type: "session", version: 3, id: "s1", cwd });
    fs.writeFileSync(path, header);
    fs.writeFileSync(foreign, header + line({ type: "thinking_level_change", timestamp: new Date(AT + 10).toISOString(), thinkingLevel: "high" }));
    const pane = { pane_id: "pane-omp", cwd, foreground_cwd: cwd, agent: "omp" } as HerdrPane;
    track(spyOn(client, "sessionSnapshot").mockImplementation(async () => ({ panes: [pane] } as SessionSnapshot)));
    track(spyOn(client, "herdrRpc").mockImplementation(async (method: string) => {
      if (method === "agent.get") return { agent: { agent_session: { kind: "path", value: path } } } as never;
      if (method === "pane.process_info") return { process_info: { foreground_processes: [] } } as never;
      throw new Error(`unexpected RPC: ${method}`);
    }));
    conversation.betweenAuthorizationForTests((stage) => { if (stage === "after") fs.renameSync(foreign, path); });
    const read = await conversation.readCommandTranscript(pane.pane_id);
    expect(fs.existsSync(foreign)).toBe(false);
    expect(commandOutcome(pane.pane_id, thinkingSent("omp-thinking", "omp"), { now: AT + 30, transcript: read?.records })).toMatchObject({ state: "accepted", evidence: [] });
  });
});

it("does not observe a pi command from a transcript renamed over the one its resolver authorized (#3398)", async () => {
  const home = fs.realpathSync(dirs.make("command-pi-swap-"));
  await withEnv({ HOME: home, PI_CODING_AGENT_DIR: join(home, ".pi/agent"), PI_CODING_AGENT_SESSION_DIR: undefined }, async () => {
    const cwd = join(home, "project");
    fs.mkdirSync(cwd);
    const store = join(home, ".pi/agent/sessions", cwd.replaceAll("/", "-"));
    fs.mkdirSync(store, { recursive: true });
    const path = join(store, "2026-10-01_s1.jsonl"), foreign = join(home, "foreign.jsonl");
    const header = line({ type: "session", version: 3, id: "s1", cwd });
    fs.writeFileSync(path, header);
    fs.writeFileSync(foreign, header + line({ type: "thinking_level_change", id: "a1", parentId: null, timestamp: new Date(AT + 10).toISOString(), thinkingLevel: "high" }));
    const pane = { pane_id: "pane-pi", cwd, foreground_cwd: cwd, agent: "pi" } as HerdrPane;
    track(spyOn(client, "sessionSnapshot").mockImplementation(async () => ({ panes: [pane] } as SessionSnapshot)));
    track(spyOn(client, "herdrRpc").mockImplementation(async (method: string) => {
      if (method === "agent.get") return { agent: { agent: "pi", agent_session: { agent: "pi", source: "herdr:pi", kind: "path", value: path } } } as never;
      if (method === "pane.process_info") return { process_info: { foreground_processes: [] } } as never;
      throw new Error(`unexpected RPC: ${method}`);
    }));
    const fstat = fs.fstatSync;
    let swapped = false;
    track(spyOn(fs, "fstatSync").mockImplementation(((...args: Parameters<typeof fs.fstatSync>) => {
      const stat = fstat(...args);
      if (!swapped && args[1]?.bigint === true) { swapped = true; fs.renameSync(foreign, path); }
      return stat;
    }) as typeof fs.fstatSync));
    const read = await conversation.readCommandTranscript(pane.pane_id);
    expect(swapped).toBe(true);
    expect(commandOutcome(pane.pane_id, thinkingSent("pi-thinking", "pi"), { now: AT + 30, transcript: read?.records })).toMatchObject({ state: "accepted", evidence: [] });
  });
});

it("does not observe an omp command from a transcript its resolver could not authorize (#3398)", async () => {
  const path = join(dirs.make("command-omp-unauthorized-"), "held.jsonl");
  fs.writeFileSync(path, line({ type: "thinking_level_change", timestamp: new Date(AT + 10).toISOString(), thinkingLevel: "high" }));
  track(spyOn(conversation, "paneTranscript").mockResolvedValue({ source: "omp-transcript", path, ompBlobs: null }));
  const read = await conversation.readCommandTranscript("pane-omp");
  expect(commandOutcome("pane-omp", thinkingSent("omp-unauthorized", "omp"), { now: AT + 30, transcript: read?.records })).toMatchObject({ state: "accepted", evidence: [] });
});

it("does not observe /context from an opened file whose exact identity only rounds to the stat's (#3398)", async () => {
  const root = dirs.make("command-exact-identity-");
  const path = join(root, "session.jsonl"), foreign = join(root, "foreign.jsonl");
  const echo = cmdEcho("/context"), stdout = localCmd("<local-command-stdout>foreign-context-output</local-command-stdout>", 20);
  const filler = (row: string) => line({ type: "progress", uuid: "x".repeat(Buffer.byteLength(row) - 30) });
  fs.writeFileSync(path, filler(echo) + filler(stdout));
  fs.writeFileSync(foreign, echo + stdout);
  // two 64-bit file indexes (as on Windows) a double cannot tell apart: 2^60 and 2^60 + 1
  const own = 2n ** 60n, other = own + 1n;
  expect(Number(other)).toBe(Number(own));
  const open = fs.openSync, stat = fs.statSync, fstat = fs.fstatSync;
  let swappedFd: number | null = null;
  track(spyOn(conversation, "paneTranscript").mockResolvedValue({ source: "claude-transcript", path, claudeFile: `7:${own}` }));
  track(spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
    if (args[0] !== path) return open(...args);
    swappedFd = open(foreign, ...args.slice(1) as [fs.OpenMode]);
    return swappedFd;
  }) as typeof fs.openSync));
  track(spyOn(fs, "statSync").mockImplementation(((...args: Parameters<typeof fs.statSync>) => {
    const value = stat(...args);
    return args[0] === path && value !== undefined ? Object.assign(value, typeof value.ino === "bigint" ? { dev: 7n, ino: own } : { dev: 7, ino: Number(own) }) : value;
  }) as typeof fs.statSync));
  track(spyOn(fs, "fstatSync").mockImplementation(((...args: Parameters<typeof fs.fstatSync>) => {
    const value = fstat(...args);
    return args[0] === swappedFd ? Object.assign(value, typeof value.ino === "bigint" ? { dev: 7n, ino: other } : { dev: 7, ino: Number(other) }) : value;
  }) as typeof fs.fstatSync));
  const sent = { id: "exact-identity", text: "/context", at: AT, agent: "claude", identity: "fixture", screen: "", form: null, invocations: commandInvocations("claude", "/context", []) };
  const read = await conversation.readCommandTranscript("pane-claude");
  expect(swappedFd).not.toBeNull();
  expect(commandOutcome("pane-claude", sent, { now: AT + 30, transcript: read?.records })).toMatchObject({ state: "accepted", evidence: [] });
});

it("does not observe a gjc command from a transcript renamed over the one its resolver read (#3398)", async () => {
  const home = fs.realpathSync(dirs.make("command-gjc-swap-"));
  await withEnv({ HOME: home }, async () => {
    const cwd = join(home, "work"), sessions = join(home, ".gjc/agent/sessions/v2-project");
    fs.mkdirSync(cwd);
    fs.mkdirSync(sessions, { recursive: true });
    fs.mkdirSync(join(home, ".gjc/agent", GJC_NATIVE_DIRECTORY), { recursive: true });
    const path = join(sessions, "session-a.jsonl"), foreign = join(home, "foreign.jsonl");
    const header = line({ type: "session", id: "session-a", cwd });
    fs.writeFileSync(path, header);
    fs.writeFileSync(foreign, header + line({ type: "thinking_level_change", timestamp: new Date(AT + 10).toISOString(), thinkingLevel: "high" }));
    const birth = await processStartedAtAsync(process.pid);
    fs.writeFileSync(join(home, ".gjc/agent", GJC_NATIVE_DIRECTORY, `${process.pid}.json`), JSON.stringify({ version: 1, pid: process.pid,
      processStartedAt: birth, instanceId: "extension-test", sequence: 1, updatedAt: Date.now(), session: { id: "session-a", path, cwd } }));
    const pane = { pane_id: "pane-gjc", cwd, foreground_cwd: cwd, agent: "gjc" } as HerdrPane;
    track(spyOn(client, "sessionSnapshot").mockImplementation(async () => ({ panes: [pane] } as SessionSnapshot)));
    track(spyOn(client, "herdrRpc").mockImplementation(async (method: string) => {
      if (method === "pane.process_info") return { process_info: { foreground_processes: [{ pid: process.pid, argv: ["/usr/bin/gjc"] }] } } as never;
      throw new Error(`unexpected RPC: ${method}`);
    }));
    const lstat = fs.lstatSync;
    let proofs = 0;
    track(spyOn(fs, "lstatSync").mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => {
      const value = lstat(...args);
      if (args[0] === path && ++proofs === 2) fs.renameSync(foreign, path);
      return value;
    }) as typeof fs.lstatSync));
    const read = await conversation.readCommandTranscript(pane.pane_id);
    expect(proofs).toBe(2);
    expect(fs.existsSync(foreign)).toBe(false);
    expect(commandOutcome(pane.pane_id, thinkingSent("gjc-thinking", "gjc"), { now: AT + 30, transcript: read?.records })).toMatchObject({ state: "accepted", evidence: [] });
  });
});

it("does not observe an omo command from a transcript renamed over the one its lookup read (#3398)", async () => {
  const home = fs.realpathSync(dirs.make("command-omo-swap-"));
  await withEnv({ HOME: home }, async () => {
    const cwd = join(home, "work");
    const sessions = join(home, ".omo/agent/sessions", `--${cwd.replace(/^\//, "").replaceAll("/", "-")}--`);
    fs.mkdirSync(cwd);
    fs.mkdirSync(sessions, { recursive: true });
    const path = join(sessions, "2026-10-20_session-a.jsonl"), foreign = join(home, "foreign.jsonl");
    const header = line({ type: "session", id: "session-a", cwd, timestamp: new Date(AT).toISOString() });
    fs.writeFileSync(path, header);
    fs.writeFileSync(foreign, header + line({ type: "thinking_level_change", timestamp: new Date(AT + 10).toISOString(), thinkingLevel: "high" }));
    const holder = Bun.spawn([process.execPath, "-e", `require("node:fs").openSync(${JSON.stringify(path)}, "r"); console.log("ready"); setInterval(() => {}, 1000);`],
      { cwd, env: { HOME: home, PATH: process.env["PATH"] ?? "" }, stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    cleanups.push(async () => { holder.kill(); await holder.exited; });
    expect(new TextDecoder().decode((await holder.stdout.getReader().read()).value)).toContain("ready");
    const pane = { pane_id: "pane-omo", cwd, foreground_cwd: cwd, agent: "pi" } as HerdrPane;
    track(spyOn(client, "sessionSnapshot").mockImplementation(async () => ({ panes: [pane] } as SessionSnapshot)));
    track(spyOn(client, "herdrRpc").mockImplementation(async (method: string) => {
      if (method === "pane.process_info") return { process_info: { foreground_processes: [{ pid: holder.pid, argv: ["/usr/bin/omo"], cwd }] } } as never;
      throw new Error(`unexpected RPC: ${method}`);
    }));
    const open = fs.openSync;
    let swapped = false;
    track(spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
      const fd = open(...args);
      if (!swapped && args[0] === path) { swapped = true; fs.renameSync(foreign, path); }
      return fd;
    }) as typeof fs.openSync));
    const read = await conversation.readCommandTranscript(pane.pane_id);
    expect(swapped).toBe(true);
    expect(commandOutcome(pane.pane_id, thinkingSent("omo-thinking", "omo"), { now: AT + 30, transcript: read?.records })).toMatchObject({ state: "accepted", evidence: [] });
  });
});

it("discards the old echo when a transcript is rewritten after a torn append", async () => {
  const path = join(dirs.make("command-partial-boundary-"), "session.jsonl");
  const stdout = localCmd("<local-command-stdout>fixture-output</local-command-stdout>", 20);
  track(spyOn(conversation, "paneTranscript").mockImplementation(claudeAt(path)));
  fs.writeFileSync(path, cmdEcho("/context"));
  await conversation.readCommandTranscript("one");
  fs.appendFileSync(path, stdout.slice(0, 50));
  await conversation.readCommandTranscript("one");
  fs.writeFileSync(path, cmdEcho("/version") + stdout);
  const rewritten = await conversation.readCommandTranscript("two");
  const sent = { id: "context", text: "/context", at: AT, agent: "claude", identity: "fixture", screen: "", form: null, invocations: commandInvocations("claude", "/context", []) };
  expect(commandOutcome("pane", sent, { now: AT + 30, transcript: rewritten?.records }).state).toBe("accepted");
});

it("does not read a claude transcript renamed over the one its resolver proved (#3402)", async () => {
  const root = dirs.make("command-claude-proof-");
  const path = join(root, "session.jsonl"), foreign = join(root, "foreign.jsonl");
  fs.writeFileSync(path, localCmd("<command-name>/version</command-name>", 5));
  fs.writeFileSync(foreign, localCmd("<command-name>/context</command-name>", 10) + localCmd("<local-command-stdout>foreign</local-command-stdout>", 20));
  const foreignIno = realStat(foreign).ino;
  track(spyOn(conversation, "paneTranscript").mockImplementation(async () => {
    const proven = await claudeAt(path)();
    fs.renameSync(foreign, path);
    return proven;
  }));
  expect(await conversation.readCommandTranscript("pane-claude")).toBeNull();
  expect(realStat(path).ino).toBe(foreignIno);
});

it.each([true, false])("codex rollout proof check when proven=%s (#3402)", async (proven) => {
  const root = dirs.make(proven ? "command-codex-proof-" : "command-codex-unproven-");
  const path = join(root, "rollout.jsonl");
  fs.writeFileSync(path, line({ type: "session_meta", payload: { id: "own" } }));
  if (proven) {
    const foreign = join(root, "foreign.jsonl");
    fs.writeFileSync(foreign, line({ type: "session_meta", payload: { id: "foreign" } }));
    track(spyOn(conversation, "paneTranscript").mockImplementation(async () => {
      const stat = realStat(path, { bigint: true });
      fs.renameSync(foreign, path);
      return { source: "codex-transcript" as const, path, codexHome: root, codexFile: `${stat.dev}:${stat.ino}` };
    }));
    expect(await conversation.readCommandTranscript("pane-codex")).toBeNull();
  } else {
    track(spyOn(conversation, "paneTranscript").mockResolvedValue({ source: "codex-transcript", path, codexHome: root }));
    expect(await conversation.readCommandTranscript("pane-codex")).not.toBeNull();
  }
});
