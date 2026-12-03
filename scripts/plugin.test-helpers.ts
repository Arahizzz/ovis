import { expect } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { FakeAccountService } from "../shared/account-service-fake.ts";
import { encodeOffer } from "../shared/relay-offer.ts";
import { updateStateDir } from "../server/update-state.ts";
import { REAL_PORTS } from "./quiet-port.ts";

export const ROOT = join(import.meta.dir, "..");
export const TEST_ORIGIN = "http://127.0.0.1:7317";
export const TEST_SERVICE = "https://account.test";
export const TEST_RELAY = "wss://relay.test";
export const APP_HEALTH = { ok: true, herdr: { version: "0.9.3", protocol: 1 }, auth: { required: false, authenticated: true } };
export const BRIDGE_HEALTH = { ok: true, auth: { required: false, authenticated: true }, bridge_protocol: 1 };

export function createScratchPool(prefix: string) {
  const dirs: string[] = [];
  return {
    make(subPrefix = prefix): string {
      const dir = mkdtempSync(join(tmpdir(), subPrefix));
      dirs.push(dir);
      return dir;
    },
    cleanup(): void {
      for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function writeFile(path: string, content: string | Uint8Array, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, mode === undefined ? undefined : { mode });
}

export function writeExecutable(path: string, content: string): void {
  writeFile(path, content);
  chmodSync(path, 0o755);
}

export const parseEnvText = (text: string): Record<string, string> =>
  Object.fromEntries(text.split("\n").filter((line) => line.includes("=")).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));

export const parseRecordedEnv = (file: string): Record<string, string> => parseEnvText(readFileSync(file, "utf8"));

export const parseSettingsFile = (file: string): Record<string, string> => !existsSync(file) ? {} : Object.fromEntries(
  readFileSync(file, "utf8").split("\n")
    .map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#") && line.indexOf("=") > 0)
    .map((line) => [line.slice(0, line.indexOf("=")).trim(), line.slice(line.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "")]),
);

export function waitForFile(file: string, ready: () => boolean = () => existsSync(file)): Promise<void> {
  return new Promise<void>((resolve) => {
    const watcher = watch(dirname(file), () => { if (ready()) { watcher.close(); resolve(); } });
    if (ready()) { watcher.close(); resolve(); }
  });
}

export async function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
  const saved = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

export const isAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

export async function within<T>(promise: Promise<T>, what: string, ms = 10_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(what)), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, text: string, what: string, ms = 15_000): Promise<string> {
  const decoder = new TextDecoder();
  let said = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not say "${text}" within ${ms}ms; it said: ${said}`)), ms); });
  try {
    while (!said.includes(text)) {
      const { value, done } = await Promise.race([reader.read(), late]);
      if (done) throw new Error(`${what} ended without saying "${text}"; it said: ${said}`);
      said += decoder.decode(value, { stream: true });
    }
    return said;
  } finally {
    clearTimeout(timer);
  }
}

export async function readAll(reader: ReadableStreamDefaultReader<Uint8Array>, initial = ""): Promise<string> {
  const decoder = new TextDecoder();
  let out = initial;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return out;
    out += decoder.decode(value, { stream: true });
  }
}

export async function spawnText(
  argv: string[],
  opts: { cwd?: string; env?: Record<string, string | undefined>; stdin?: string | "ignore"; timeout?: number; windowsHide?: boolean } = {},
): Promise<{ out: string; err: string; exitCode: number }> {
  const child = Bun.spawn(argv, {
    cwd: opts.cwd,
    env: opts.env,
    stdout: "pipe",
    stderr: "pipe",
    stdin: opts.stdin === undefined || opts.stdin === "ignore" ? "ignore" : new Blob([opts.stdin]),
    ...(opts.timeout === undefined ? {} : { timeout: opts.timeout, killSignal: "SIGKILL" }),
    ...(opts.windowsHide === undefined ? {} : { windowsHide: opts.windowsHide }),
  });
  const [out, err, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { out, err, exitCode };
}

export function gitInitCommit(dir: string, opts: { addAll?: boolean } = {}): void {
  mkdirSync(dir, { recursive: true });
  const steps = [
    ["init", "-q"],
    ...(opts.addAll ? [["add", "-A"]] : []),
    ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", ...(opts.addAll ? [] : ["--allow-empty"]), "-m", "x"],
  ];
  for (const args of steps) expect(Bun.spawnSync(["git", "-C", dir, ...args]).exitCode).toBe(0);
}

export const gitHead = (dir: string): string =>
  Bun.spawnSync(["git", "-C", dir, "rev-parse", "HEAD"], { windowsHide: true }).stdout.toString().trim();

export function offRealPorts<T extends { port?: number; stop(closeActiveConnections?: boolean): unknown }>(start: () => T): T {
  const held: T[] = [];
  let server = start();
  while (REAL_PORTS.includes(Number(server.port))) {
    held.push(server);
    server = start();
  }
  for (const extra of held) void extra.stop(true);
  return server;
}

export const serveOffRealPorts = ((options: Parameters<typeof Bun.serve>[0]) => offRealPorts(() => Bun.serve(options))) as typeof Bun.serve;

export async function withServer<T>(
  fetch: (request: Request, server: Bun.Server<undefined>) => Response | Promise<Response>,
  fn: (server: Bun.Server<undefined>) => Promise<T>,
  extra: { idleTimeout?: number } = {},
): Promise<T> {
  const server = serveOffRealPorts({ hostname: "127.0.0.1", port: 0, ...extra, fetch });
  try {
    return await fn(server);
  } finally {
    await server.stop(true);
  }
}

export const jsonError = (code: string, status: number, message = code, headers?: Record<string, string>): Response =>
  Response.json({ error: { code, message } }, { status, headers });

export type LocalCall = { method: string; path: string; headers: Headers; body: string };

export function localPcFetch(origin: string, route: (request: Request, path: string) => Response | Promise<Response | undefined> | undefined) {
  const calls: LocalCall[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    init?.signal?.throwIfAborted();
    const request = new Request(input, init);
    const url = new URL(request.url);
    calls.push({ method: request.method, path: url.pathname, headers: request.headers, body: request.method === "GET" ? "" : await request.clone().text() });
    if (url.origin !== origin) throw new TypeError(`unexpected address ${url.origin}`);
    return await route(request, url.pathname) ?? jsonError("not_found", 404);
  };
  return { fetch, calls };
}

export function encodeTestOffer(
  pc: { server_id: string; public_key: string },
  opts: { relay?: string; code?: string; name?: string; appUrl?: string } = {},
): string {
  return encodeOffer(
    {
      v: 1,
      server_id: pc.server_id,
      server_public_key: pc.public_key,
      relay: opts.relay ?? TEST_RELAY,
      ...(opts.code === undefined ? {} : { code: opts.code }),
      ...(opts.name === undefined ? {} : { name: opts.name }),
    },
    opts.appUrl ?? "https://app.ovis.sh",
  );
}

export function approveDeviceFromText(service: FakeAccountService, text: string, account = "acct_1"): boolean {
  const shown = /code:? ([A-Z0-9-]{4,16})\b/.exec(text);
  if (!shown) return false;
  service.approveDevice(shown[1]!, account);
  return true;
}

export function expectQrCode(text: string): void {
  const rows = text.split("\n");
  const finder = ["█ █▀▀▀█ █", "█ █   █ █", "█ ▀▀▀▀▀ █"];
  const top = rows.findIndex((row) => row.startsWith(finder[0]!));
  const bottom = rows.findIndex((row, index) => index > top && /^▀+$/.test(row));
  expect(top).toBeGreaterThan(0);
  expect(bottom).toBeGreaterThan(top);
  expect(rows.slice(top, top + 3).map((row) => [row.slice(0, 9), row.slice(-9)])).toEqual(finder.map((line) => [line, line]));
  expect(rows.slice(bottom - 3, bottom).map((row) => row.slice(0, 9))).toEqual(finder);
}

export function installTestRelease(
  root: string,
  port: number,
  stateDir: string,
  pluginBody: string,
  opts: { version?: string; stamped?: string } = {},
): string {
  const updates = updateStateDir(root, port, stateDir);
  const release = join(updates, "release-test");
  writeFile(join(release, "scripts", "plugin.ts"), pluginBody);
  if (opts.version !== undefined) writeFile(join(release, "package.json"), JSON.stringify({ version: opts.version }));
  if (opts.stamped !== undefined) writeFile(join(release, "dist", "build.json"), JSON.stringify({ revision: "a".repeat(40), dirty: false, version: opts.stamped }));
  writeFile(join(updates, "current.json"), JSON.stringify({ source_revision: gitHead(root), directory: release }));
  return release;
}

export function fakeHerdrSocket(unix: string, opts: { end?: boolean } = {}) {
  return Bun.listen<{ line: string }>({
    unix,
    socket: {
      open(client) { client.data = { line: "" }; },
      data(client, chunk) {
        client.data.line += chunk.toString();
        if (!client.data.line.includes("\n")) return;
        const { id, method } = JSON.parse(client.data.line) as { id: string; method: string };
        const result = method === "ping" ? { version: "fixture", protocol: 22 } : { snapshot: { workspaces: [], panes: [] } };
        if (opts.end) client.end(`${JSON.stringify({ id, result })}\n`);
        else if (method === "ping") client.write(`${JSON.stringify({ id, result })}\n`);
      },
    },
  });
}

export function writeFakeTailscale(binDir: string, logFile: string): void {
  writeExecutable(join(binDir, "tailscale"), `#!/bin/sh
echo "$*" >> ${JSON.stringify(logFile)}
case "$1 $2" in
  "status --json") echo '{"BackendState":"Running","Self":{"DNSName":"pc.example.ts.net."}}' ;;
  "serve status") echo '{}' ;;
esac
`);
}

export async function* answers(...lines: string[]): AsyncGenerator<string> {
  for (const line of lines) yield line;
}

export const silentLines = (): AsyncIterator<string> => ({ next: () => new Promise(() => {}) });

export function createKeyboard() {
  let reader: ((line: IteratorResult<string>) => void) | null = null;
  const kept: string[] = [];
  let begun = "";
  let discards = 0;
  let ended = false;
  const lines: AsyncIterator<string> = {
    next: () => {
      const line = kept.shift();
      if (line !== undefined) return Promise.resolve({ value: line, done: false });
      return ended ? Promise.resolve({ value: undefined, done: true }) : new Promise((resolve) => { reader = resolve; });
    },
  };
  return {
    lines,
    type: (rest: string) => {
      const line = begun + rest;
      begun = "";
      const resolve = reader;
      reader = null;
      if (resolve === null) kept.push(line);
      else resolve({ value: line, done: false });
    },
    begin: (text: string) => { begun += text; },
    discard: () => { discards++; begun = ""; kept.length = 0; return true; },
    end: () => { ended = true; const resolve = reader; reader = null; resolve?.({ value: undefined, done: true }); },
    discards: () => discards,
  };
}

export type Keyboard = ReturnType<typeof createKeyboard>;

