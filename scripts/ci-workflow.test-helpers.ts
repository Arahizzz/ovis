import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Job, parseWorkflow, root, runScript, type Step, unpackOutcomes, type Workflow } from "./shell-workflow-rules.ts";

export const WORKFLOWS_DIR = join(root, ".github/workflows");

export const FORK_GUARD = "github.event.pull_request && github.event.pull_request.head.repo.full_name != github.repository && 'ubuntu-24.04'";
export const LIGHT = `\${{ ${FORK_GUARD} || fromJSON(github.ref == 'refs/heads/main' && vars.CI_MAIN_SELF_HOSTED_LABELS || vars.CI_LIGHT_LABELS || vars.CI_SELF_HOSTED_LABELS || '["self-hosted","self-hosted-ovis"]') }}`;
export const MAC_FORK_GUARD = "github.event.pull_request && github.event.pull_request.head.repo.full_name != github.repository && 'macos-15'";
export const MAC = `\${{ ${MAC_FORK_GUARD} || fromJSON(github.workflow == 'CI' && vars.CI_MAC_LABELS || '"macos-15"') }}`;
export const MAC_PULL_REQUEST = "${{ fromJSON(matrix.os == 'macos-15' && github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository && vars.CI_MAC_LABELS || toJSON(matrix.os)) }}";
export const hostedOnly = (label: string, expression: string): string => `\${{ inputs.hosted_only && '${label}' || ${expression.slice("${{ ".length)}`;
export const HOSTED_ONLY_LIGHT = hostedOnly("ubuntu-24.04", LIGHT);

export function tempTracker(prefix: string): { temp: (suffix?: string) => string; cleanup: () => void; made: string[] } {
  const made: string[] = [];
  return {
    made,
    temp: (suffix = "") => {
      const dir = mkdtempSync(join(tmpdir(), `${prefix}${suffix}`));
      made.push(dir);
      return dir;
    },
    cleanup: () => { for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true }); },
  };
}

export async function withTempDir<T>(prefix: string, body: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try { return await body(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

export function withTempDirSync<T>(prefix: string, body: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try { return body(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

export function writeFiles(baseDir: string, files: Record<string, string | Uint8Array>): void {
  for (const [path, body] of Object.entries(files)) {
    const full = join(baseDir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
  }
}

export function writeStub(binDir: string, name: string, body: string): string {
  mkdirSync(binDir, { recursive: true });
  const file = join(binDir, name);
  writeFileSync(file, body.startsWith("#!") ? body : `#!/bin/sh\n${body}`, { mode: 0o755 });
  return file;
}

export const sha256 = (data: string | Uint8Array): string => new Bun.CryptoHasher("sha256").update(data).digest("hex");

const GIT_ID = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"];

export function gitRun(cwd: string, args: readonly string[], env?: Record<string, string | undefined>): string {
  const result = spawnSync("git", [...GIT_ID, ...args], {
    cwd, encoding: "utf8", env: env ?? { PATH: process.env.PATH ?? "", HOME: cwd },
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

export function initGitRepo(dir: string, files?: Record<string, string | Uint8Array>, message?: string, branch?: string) {
  const git = (...args: string[]): string => gitRun(dir, args);
  const write = (entries: Record<string, string | Uint8Array>): void => writeFiles(dir, entries);
  const commit = (msg: string, entries?: Record<string, string | Uint8Array>): string => {
    if (entries) { write(entries); git("add", "-A"); }
    git("commit", "-q", ...(entries ? [] : ["--allow-empty"]), "-m", msg);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", ...(branch ? ["-b", branch] : []));
  if (files) write(files);
  if (message !== undefined) {
    if (files && Object.keys(files).length > 0) git("add", "-A");
    git("commit", "-q", ...(files && Object.keys(files).length > 0 ? [] : ["--allow-empty"]), "-m", message);
  }
  return { dir, git, write, commit };
}

export const loadWorkflow = <T = Workflow>(name: string, overrideEnv?: string): T =>
  parseWorkflow((overrideEnv && process.env[overrideEnv]) || join(WORKFLOWS_DIR, name)) as unknown as T;

export const loadAllWorkflows = <T = Workflow>(): { name: string; workflow: T }[] =>
  readdirSync(WORKFLOWS_DIR).filter((name) => name.endsWith(".yml")).map((name) => ({ name, workflow: parseWorkflow(join(WORKFLOWS_DIR, name)) as unknown as T }));

export const loadAction = <T = unknown>(name: string): T =>
  Bun.YAML.parse(readFileSync(join(root, ".github/actions", name, "action.yml"), "utf8")) as T;

export const workflowEventNames = (on: unknown): string[] =>
  typeof on === "string" ? [on] : Array.isArray(on) ? (on as string[]) : Object.keys(on as Record<string, unknown>);

export function findStep<S extends { name?: string; id?: string } = Step>(job: { steps?: S[] }, match: string | ((step: S) => boolean)): S {
  const predicate = typeof match === "string" ? (step: S) => step.id === match || step.name === match : match;
  return job.steps!.find(predicate)!;
}

let outputCounter = 0;
export async function runWorkflowStep(script: string, cwd: string, env: Record<string, string>, outputFile?: string): Promise<{ code: number; log: string; output: string }> {
  const output = outputFile ?? join(cwd, `.gh-output-${outputCounter++}`);
  rmSync(output, { force: true });
  const result = await runScript(script, cwd, { ...env, GITHUB_OUTPUT: output });
  return { code: result.code, log: result.output, output: existsSync(output) ? readFileSync(output, "utf8") : "" };
}

export async function withMockServer<T>(
  fetch: (request: Request) => Response | Promise<Response>,
  body: (url: string, port: number) => Promise<T>,
): Promise<T> {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch });
  const port = server.port!;
  try {
    return await body(`http://127.0.0.1:${port}`, port);
  } finally {
    await server.stop(true);
  }
}

export async function spawnText(
  cmd: string[],
  opts: { cwd?: string; env?: Record<string, string | undefined>; timeout?: number } = {},
): Promise<{ stdout: string; stderr: string; code: number; signal: string | null }> {
  const child = Bun.spawn(cmd, { cwd: opts.cwd, env: opts.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: opts.timeout });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, code, signal: child.signalCode };
}

export function deadPid(): number {
  const finished = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" });
  expect(finished.status).toBe(0);
  return Number(finished.stdout.trim());
}

export async function readUntil(stream: ReadableStream<Uint8Array>, pattern: string | RegExp, errorMsg: string): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let said = "";
  const matched = () => (typeof pattern === "string" ? said.includes(pattern) : pattern.test(said));
  while (!matched()) {
    const { value, done } = await reader.read();
    if (done) throw new Error(errorMsg);
    said += decoder.decode(value);
  }
  return said;
}

export function assertProductionDeployEnv(job: Job): void {
  const environment = job.environment;
  expect(typeof environment === "string" ? environment : environment?.name).toBe("production");
  expect(job["runs-on"]).toBe("ubuntu-24.04");
  expect(job.permissions).toEqual({ contents: "read" });
  expect(job["timeout-minutes"]).toBeGreaterThan(0);
}

export async function assertRefusedTarballs(unpackScript: string): Promise<void> {
  const outcomes = await unpackOutcomes(unpackScript);
  expect(outcomes["a clean shell"]!.code).toBe(0);
  const refused = Object.entries(outcomes).filter(([name]) => name !== "a clean shell")
    .map(([name, { code, output }]): [string, boolean] => [name, code !== 0 && /::error::the tarball holds a (link or a special file|path outside it or Pages server code)/.test(output)]);
  expect(refused).toEqual(refused.map(([name]): [string, boolean] => [name, true]));
  expect(refused.length).toBe(12);
}

export async function verifyShellEndpoint(
  stepRun: string,
  statuses: number[],
  body: string,
  revision: string,
): Promise<{ code: number; output: string; requests: number }> {
  let requests = 0;
  return withMockServer(
    () => {
      const status = statuses[Math.min(requests++, statuses.length - 1)]!;
      return status === 302 ? new Response(null, { status, headers: { location: "/moved" } }) : new Response(body, { status });
    },
    (url) => withTempDir("shell-verify-", async (dir) => {
      const result = await runScript(stepRun.replace("sleep 5", "sleep 0"), dir, { SHELL_BUILD_URL: `${url}/build.json`, EXPECTED_REVISION: revision });
      return { ...result, requests };
    }),
  );
}
