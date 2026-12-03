import { expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";

import { GJC_NATIVE_DIRECTORY, type GjcNativeBinding } from "../shared/gjc-native.ts";
import { ConversationUnavailable, forgetTranscriptState, gjcTranscriptPath, transcriptPage } from "./conversation.ts";
import { herdrRpc, herdrSocketPath, paneRead, workspaceClose, workspaceCreate } from "./herdr/client.ts";
import { isGjcProcess } from "./gjc-runtime.ts";
import { processStartedAt } from "./process-start.ts";

const TEST_BIN = process.env["HERDR_GJC_NATIVE_TEST_BIN"];
const SUPPORTED_PLATFORM = process.platform === "linux";
const TEST_TIMEOUT_MS = 90_000;
const PROCESS_STOP_TIMEOUT_MS = 3_000;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const shellQuote = (v: string) => `'${v.replaceAll("'", "'\\''")}'`;

async function until<T>(deadline: number, read: () => Promise<T>, accept: (value: T) => boolean, label: string): Promise<T> {
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (accept(value)) return value;
      last = value;
    } catch (error) { last = error; }
    await Bun.sleep(100);
  }
  const detail = last instanceof Error ? `: ${last.message}` : isRecord(last) && typeof last.text === "string" ? `\nIsolated TUI: ${last.text}` : "";
  throw new Error(`Timed out waiting for ${label}${detail}`);
}

async function foregroundGjcPid(paneId: string, socketPath: string): Promise<number | null> {
  const response = await herdrRpc<{ process_info?: { foreground_processes?: { pid?: unknown; argv?: unknown }[] } }>(
    "pane.process_info", { pane_id: paneId }, socketPath, 2_000,
  );
  const matches = (response.process_info?.foreground_processes ?? []).filter((p) => typeof p.pid === "number" && isGjcProcess(Array.isArray(p.argv) ? p.argv.map(String) : []));
  return matches.length === 1 ? (matches[0]!.pid as number) : null;
}

function readBinding(home: string, pid: number): GjcNativeBinding | null {
  try {
    const value: unknown = JSON.parse(readFileSync(join(home, ".gjc", "agent", GJC_NATIVE_DIRECTORY, `${pid}.json`), "utf8"));
    return isRecord(value) ? (value as unknown as GjcNativeBinding) : null;
  } catch { return null; }
}

function hasNativeHeader(path: string, sessionId: string, cwd: string): boolean {
  try {
    const header: unknown = JSON.parse(readFileSync(path, "utf8").split("\n", 1)[0]!);
    return isRecord(header) && header.type === "session" && header.version === 3 && header.id === sessionId && header.cwd === cwd && typeof header.timestamp === "string";
  } catch { return false; }
}

async function tryTranscriptPath(paneId: string, cwd: string, home: string): Promise<string | null> {
  try { return await gjcTranscriptPath(paneId, cwd, home); }
  catch (error) { if (error instanceof ConversationUnavailable) return null; throw error; }
}

function writeTranscriptFixture(path: string, sessionId: string, cwd: string, title: string, timestamp = new Date().toISOString()): void {
  const userId = randomUUID();
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, [
    { type: "session", version: 3, id: sessionId, timestamp, cwd, title },
    { type: "message", id: userId, parentId: null, timestamp, message: { role: "user", content: [{ type: "text", text: "Answer with one short word: what is the result?" }] } },
    { type: "message", id: randomUUID(), parentId: userId, timestamp, message: { role: "assistant", content: [{ type: "text", text: "OK" }], stopReason: "stop", model: "openai/gpt-4.1", provider: "openai" } },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
}

function launchLine(binary: string, env: Record<string, string>, resume?: string): string {
  const envPairs = Object.entries(env).map(([k, v]) => `${k}=${shellQuote(v)}`);
  const args = [shellQuote(binary), "--no-lsp", "--no-mcp", "--no-title", "--no-pty", "--model", shellQuote("openai/gpt-4.1"), "--api-key", shellQuote("test-only-no-model-requests"), ...(resume === undefined ? [] : ["--resume", shellQuote(resume)])];
  return ["/usr/bin/env -i", ...envPairs, ...args].join(" ") + "\n";
}

async function installBundledExtension(agentDir: string): Promise<string> {
  const extensionDir = join(agentDir, "extensions");
  mkdirSync(extensionDir, { recursive: true });
  const result = await Bun.build({ entrypoints: [join(import.meta.dir, "..", "integrations", "gjc.ts")], target: "bun", format: "esm", splitting: false });
  if (!result.success) throw new Error(`Could not bundle native GJC extension: ${result.logs.map((e) => e.message).join("\n")}`);
  const output = result.outputs[0];
  if (!output) throw new Error("Native GJC extension build produced no output");
  const path = join(extensionDir, "herdr-web-ui.js");
  writeFileSync(path, `${await output.text()}\n`, { mode: 0o600 });
  return path;
}

function ownedProcesses(home: string): number[] {
  const marker = `HOME=${home}`, pids: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid) continue;
    try { if (readFileSync(`/proc/${entry}/environ`, "utf8").split("\0").includes(marker)) pids.push(pid); } catch {}
  }
  return pids;
}

async function stopOwnedProcesses(home: string): Promise<void> {
  const signal = (pids: number[], sig: NodeJS.Signals) => { for (const pid of pids) { try { process.kill(pid, sig); } catch {} } };
  const waitGone = async (deadline: number): Promise<number[]> => {
    let live = ownedProcesses(home);
    while (live.length > 0 && Date.now() < deadline) { await Bun.sleep(100); live = ownedProcesses(home); }
    return live;
  };
  signal(ownedProcesses(home), "SIGTERM");
  let live = await waitGone(Date.now() + PROCESS_STOP_TIMEOUT_MS);
  if (live.length > 0) { signal(live, "SIGKILL"); live = await waitGone(Date.now() + PROCESS_STOP_TIMEOUT_MS); }
  if (live.length > 0) throw new Error(`Isolated GJC processes survived cleanup: ${live.join(",")}`);
}

it.skipIf(!TEST_BIN || !SUPPORTED_PLATFORM)(
  "resolves fresh, resumed, and /new GJC sessions through the native extension without model requests (opt-in: HERDR_GJC_NATIVE_TEST_BIN; Linux /proc)",
  async () => {
    if (!TEST_BIN) throw new Error("HERDR_GJC_NATIVE_TEST_BIN must be an absolute executable path");
    if (!SUPPORTED_PLATFORM) throw new Error("The live native GJC contract test currently requires Linux /proc cleanup");

    const socketPath = herdrSocketPath();
    const systemPath = process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin";
    const envSnapshot: NodeJS.ProcessEnv = { ...process.env };
    let root: string | null = null, home = "", workspaceIds: string[] = [];
    let environmentWasReplaced = false, isolatedChildrenGone = true, failed = false;

    try {
      expect(isAbsolute(TEST_BIN)).toBe(true);
      accessSync(TEST_BIN, constants.X_OK);
      const binary = realpathSync(TEST_BIN);
      expect(statSync(binary).isFile()).toBe(true);

      root = realpathSync(mkdtempSync(join(tmpdir(), "ovis-test-gjc-native-live-")));
      home = join(root, "home");
      const cwd = join(root, "project"), configHome = join(home, ".config"), stateHome = join(home, ".local", "state");
      const cacheHome = join(home, ".cache"), agentDir = join(home, ".gjc", "agent"), tmpHome = join(root, "tmp");
      for (const d of [home, cwd, configHome, stateHome, cacheHome, agentDir, tmpHome]) mkdirSync(d, { recursive: true });
      await installBundledExtension(agentDir);

      const isolatedEnv = { HOME: home, PATH: systemPath, TERM: "xterm-256color", LANG: "C.UTF-8", TMPDIR: tmpHome, XDG_CONFIG_HOME: configHome, XDG_STATE_HOME: stateHome, XDG_CACHE_HOME: cacheHome };
      environmentWasReplaced = true;
      for (const key of Object.keys(process.env)) delete process.env[key];
      Object.assign(process.env, isolatedEnv, { HERDR_SOCKET: socketPath });

      const startPane = async (label: string, resume?: string) => {
        const created = await workspaceCreate({ cwd, label: `ovis-test-gjc-native-live-${label}` }, socketPath);
        workspaceIds.push(created.workspace.workspace_id);
        await herdrRpc("pane.send_text", { pane_id: created.root_pane.pane_id, text: launchLine(binary, isolatedEnv, resume) }, socketPath, 3_000);
        return { workspaceId: created.workspace.workspace_id, paneId: created.root_pane.pane_id };
      };

      const waitForBinding = async (paneId: string) => {
        const result = await until(Date.now() + 30_000, async () => {
          const pid = await foregroundGjcPid(paneId, socketPath);
          if (pid === null) return null;
          const startedAt = processStartedAt(pid), binding = readBinding(home, pid);
          return startedAt !== null && binding?.session ? { pid, processStartedAt: startedAt, binding } : null;
        }, (v) => v !== null, "the native extension binding for the foreground GJC process");
        if (result === null) throw new Error("The native extension binding disappeared after its bounded poll");
        return result;
      };

      const bootstrap = await startPane("bootstrap");
      const first = await waitForBinding(bootstrap.paneId);
      const firstSession = first.binding.session!;
      expect(first.binding).toMatchObject({ version: 1, pid: first.pid, processStartedAt: first.processStartedAt });
      expect(Object.keys(first.binding).sort()).toEqual(["instanceId", "pid", "processStartedAt", "sequence", "session", "updatedAt", "version"]);
      expect(Object.keys(firstSession).sort()).toEqual(["cwd", "id", "path"]);
      expect(firstSession.id).toMatch(/^[a-zA-Z0-9_-]+$/);
      expect([firstSession.cwd, isAbsolute(firstSession.path)]).toEqual([cwd, true]);
      const relativeSessionPath = relative(join(agentDir, "sessions"), firstSession.path);
      expect(relativeSessionPath).not.toBe("");
      expect([isAbsolute(relativeSessionPath), relativeSessionPath.split(sep).length]).toEqual([false, 2]);

      const firstHeader = hasNativeHeader(firstSession.path, firstSession.id, cwd);
      const firstResolved = await tryTranscriptPath(bootstrap.paneId, cwd, home);
      if (!hasNativeHeader(firstSession.path, firstSession.id, cwd)) expect(firstResolved).toBeNull();
      if (firstHeader) expect(firstResolved).toBe(firstSession.path);

      await workspaceClose(bootstrap.workspaceId, socketPath);
      workspaceIds = workspaceIds.filter((id) => id !== bootstrap.workspaceId);
      await until(Date.now() + 5_000, async () => { try { process.kill(first.pid, 0); return true; } catch { return false; } }, (alive) => !alive, "the fresh GJC process to exit after its isolated workspace closes");

      const fixturePath = firstSession.path;
      writeTranscriptFixture(fixturePath, firstSession.id, cwd, "Native GJC identity fixture");
      expect(hasNativeHeader(fixturePath, firstSession.id, cwd)).toBe(true);

      const resumedPane = await startPane("resume", fixturePath);
      const resumed = await waitForBinding(resumedPane.paneId);
      expect(resumed.binding.session).toEqual({ id: firstSession.id, path: fixturePath, cwd });
      expect(resumed.binding.processStartedAt).toBe(resumed.processStartedAt);
      expect(await until(Date.now() + 10_000, () => tryTranscriptPath(resumedPane.paneId, cwd, home), (p) => p === fixturePath, "the resumed GJC process to finish startup")).toBe(fixturePath);
      const conversation = transcriptPage("gjc-transcript", fixturePath);
      expect(conversation.source).toBe("gjc-transcript");
      expect(conversation.turns.find((t) => t.role === "assistant")?.parts).toContainEqual({ kind: "text", text: "OK", phase: "final_answer" });

      let commandSent = false, dismissedMenu: string | undefined;
      const next = await until(Date.now() + 20_000, async () => {
        const binding = readBinding(home, resumed.pid);
        if (binding?.session && binding.session.id !== firstSession.id) return binding;
        const screen = await paneRead({ paneId: resumedPane.paneId, source: "visible", lines: 100 }, socketPath);
        const menu = ["Choose your interface language", "Frictionless onboarding"].find((t) => screen.text.includes(t));
        if (menu) {
          commandSent = false;
          if (dismissedMenu !== menu) {
            await herdrRpc("pane.send_keys", { pane_id: resumedPane.paneId, keys: ["Escape"] }, socketPath);
            dismissedMenu = menu;
          }
        } else {
          dismissedMenu = undefined;
          if (!commandSent && screen.text.includes("Type your message")) {
            await herdrRpc("pane.send_keys", { pane_id: resumedPane.paneId, keys: ["ctrl+k", "ctrl+u"] }, socketPath);
            await herdrRpc("pane.send_text", { pane_id: resumedPane.paneId, text: "/new" }, socketPath);
            await herdrRpc("pane.send_keys", { pane_id: resumedPane.paneId, keys: ["Enter"] }, socketPath);
            commandSent = true;
          }
        }
        return null;
      }, (b) => b !== null, "the real GJC /new command to publish a different native session").catch(async (error) => {
        const screen = await paneRead({ paneId: resumedPane.paneId, source: "visible", lines: 100 }, socketPath);
        throw new Error(`${String(error)}\nIsolated native binding: ${JSON.stringify(readBinding(home, resumed.pid))}\nIsolated TUI: ${screen.text}`);
      });
      expect(next!).toMatchObject({ pid: resumed.pid, processStartedAt: resumed.processStartedAt, instanceId: resumed.binding.instanceId });
      expect(next!.sequence).toBeGreaterThan(resumed.binding.sequence);
      const nextSession = next!.session!;
      expect(nextSession.id).not.toBe(firstSession.id);
      expect(nextSession.path).not.toBe(fixturePath);
      expect(nextSession.cwd).toBe(cwd);

      const newPath = await tryTranscriptPath(resumedPane.paneId, cwd, home);
      const newHeaderReady = hasNativeHeader(nextSession.path, nextSession.id, cwd);
      if (!newHeaderReady) expect(newPath).toBeNull();
      if (newPath === null && !newHeaderReady) writeTranscriptFixture(nextSession.path, nextSession.id, cwd, "Native GJC /new fixture");
      expect(hasNativeHeader(nextSession.path, nextSession.id, cwd)).toBe(true);
      const resolvedNewPath = await until(Date.now() + 10_000, () => tryTranscriptPath(resumedPane.paneId, cwd, home), (p) => p === nextSession.path, "the new session binding after the GJC transition settles").catch(async (error) => {
        const processInfo = await herdrRpc("pane.process_info", { pane_id: resumedPane.paneId }, socketPath);
        throw new Error(`${String(error)}\nIsolated native binding: ${JSON.stringify(readBinding(home, resumed.pid))}\nIsolated processes: ${JSON.stringify(processInfo)}`);
      });
      expect(resolvedNewPath).toBe(nextSession.path);
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      const cleanupErrors: string[] = [];
      for (const workspaceId of [...workspaceIds].reverse()) {
        try { await workspaceClose(workspaceId, socketPath); }
        catch (error) { isolatedChildrenGone = false; cleanupErrors.push(`workspace ${workspaceId}: ${String(error)}`); }
      }
      if (home !== "") {
        try { await stopOwnedProcesses(home); }
        catch (error) { isolatedChildrenGone = false; cleanupErrors.push(String(error)); }
      }
      if (environmentWasReplaced) {
        for (const key of Object.keys(process.env)) delete process.env[key];
        for (const [k, v] of Object.entries(envSnapshot)) if (v !== undefined) process.env[k] = v;
      }
      forgetTranscriptState();
      if (root !== null && isolatedChildrenGone) rmSync(root, { recursive: true, force: true });
      if (cleanupErrors.length > 0) {
        const message = `Native GJC live-test cleanup failed: ${cleanupErrors.join("; ")}`;
        if (failed) console.error(message); else throw new Error(message);
      }
    }
  },
  TEST_TIMEOUT_MS,
);
