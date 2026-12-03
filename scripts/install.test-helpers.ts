import { expect } from "bun:test";
import { createHash, createPrivateKey, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DIST_ARCHIVE, PTY_ASSETS, ptyFile, RELEASE_PUBLIC_KEY, releaseFile, SERVER_PLATFORMS, signManifest, writeManifest } from "./server-manifest.ts";

export const REPO_ROOT = join(import.meta.dir, "..");
export const INSTALLER = readFileSync(join(REPO_ROOT, "install.sh"), "utf8");
export const SOURCES = { server: "a".repeat(40), shared: "b".repeat(40) };
export const NODE_STUB = `case "$1" in -p) case "$(uname -m)" in aarch64 | arm64) echo "22 arm64" ;; *) echo "22 x64" ;; esac ;; *) echo v22.0.0 ;; esac`;

export function installerFn(name: string): string {
  const m = new RegExp(`^${name}\\(\\) \\{.*\\}$`, "m").exec(INSTALLER) ?? new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}$`, "m").exec(INSTALLER);
  if (!m) throw new Error(`install.sh defines no ${name}()`);
  return m[0];
}
export function installerSlice(constants: readonly string[], functions: readonly string[]): string {
  const vars = constants.map((name) => {
    const line = new RegExp(`^${name}=.*$`, "m").exec(INSTALLER)?.[0];
    if (!line) throw new Error(`install.sh sets no ${name}`);
    return line;
  });
  return [...vars, ...functions.map(installerFn)].join("\n");
}
export function installerCopy(publicKey: string, checkout = REPO_ROOT, replace?: readonly [string, string]): string {
  const src = checkout === REPO_ROOT ? INSTALLER : readFileSync(join(checkout, "install.sh"), "utf8");
  const keyLine = `\nRELEASE_PUBLIC_KEY="${RELEASE_PUBLIC_KEY}"\n`;
  expect(src).toContain(keyLine);
  expect(src.endsWith('\nmain "$@"\n')).toBe(true);
  let copy = src.replace(keyLine, `\nRELEASE_PUBLIC_KEY="${publicKey}"\n`).slice(0, -'main "$@"\n'.length);
  if (replace) { copy = copy.replace(replace[0], replace[1]); expect(copy).toContain(replace[1]); }
  return copy;
}
export function tempDirs(prefix: string): { make: (sub?: string) => string; cleanup: () => void } {
  const dirs: string[] = [];
  return {
    make: (sub) => { const d = mkdtempSync(join(tmpdir(), sub ?? prefix)); dirs.push(d); return d; },
    cleanup: () => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); },
  };
}
export function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}
export function writeSh(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}
export function writeShBin(dir: string, scripts: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(scripts)) writeSh(join(dir, name), body);
}
export function writeTree(root: string, files: Record<string, string | Uint8Array>): void {
  for (const [rel, content] of Object.entries(files)) { const d = join(root, rel); mkdirSync(dirname(d), { recursive: true }); writeFileSync(d, content); }
}
export function linkTools(bin: string, tools: readonly string[], skip?: ReadonlySet<string>): void {
  mkdirSync(bin, { recursive: true });
  for (const t of tools) { if (skip?.has(t)) continue; const r = Bun.which(t); if (r) symlinkSync(r, join(bin, t)); }
}
export function systemBinDir(parent: string, exclude: readonly string[]): string {
  const system = join(parent, "system"), seen = new Set(exclude);
  mkdirSync(system, { recursive: true });
  for (const from of ["/usr/bin", "/bin"].filter(existsSync)) {
    for (const name of readdirSync(from)) {
      if (seen.has(name) || !existsSync(join(from, name))) continue;
      seen.add(name);
      symlinkSync(join(from, name), join(system, name));
    }
  }
  return system;
}
export const recorderStub = (name: string, body = ""): string => `echo "${name} $*" >> "$HOME/calls"\n${body}`;
export function runSh(script: string, options: { cwd?: string; env?: Record<string, string | undefined>; timeout?: number } = {}) {
  const started = performance.now();
  const r = Bun.spawnSync(["/bin/sh", "-c", `set -eu\n${script}`], { cwd: options.cwd, env: options.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: options.timeout ?? 20_000 });
  return { code: r.exitCode ?? -1, signal: r.signalCode ?? null, out: r.stdout.toString() + r.stderr.toString(), ms: performance.now() - started };
}
export async function runInstallUnattended(opts: { cwd: string; env: Record<string, string>; args?: string[]; timeoutMs?: number; errorOnHang?: boolean }) {
  const timeoutMs = opts.timeoutMs ?? 45_000;
  const child = Bun.spawn(opts.args?.length ? ["sh", "-s", "--", ...opts.args] : ["sh"], { cwd: opts.cwd, env: opts.env, stdin: Bun.file(join(REPO_ROOT, "install.sh")), stdout: "pipe", stderr: "pipe" });
  let hung = false;
  const timer = setTimeout(() => { hung = true; child.kill("SIGKILL"); }, timeoutMs);
  const [out, err, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  clearTimeout(timer);
  if (hung && opts.errorOnHang) throw new Error(`install.sh did not end within ${timeoutMs} ms; it printed:\n${out + err}`);
  return { out: out + err, exitCode };
}
export async function runInstallAtTerminal(opts: {
  cwd: string; env: Record<string, string>; args?: string; background?: boolean; observeAfterExit?: boolean;
  typedAhead?: string; typed?: { after: string; text: string; repeat?: boolean }; timeoutMs?: number; errorOnHang?: boolean;
}) {
  const timeoutMs = opts.timeoutMs ?? 45_000;
  const install = `cat "${join(REPO_ROOT, "install.sh")}" | sh${opts.args ? ` -s -- ${opts.args}` : ""}`;
  const bash = Bun.which("bash") ?? "bash";
  const command = opts.background
    ? opts.args !== undefined ? `"${bash}" -c 'set -m; ${install} & wait $!; echo "exit=$?"'` : `trap : INT; bash -c 'set -m; (${install}) & wait %1'; echo "exit=$?"`
    : `trap : INT; ${install}; echo "exit=$?"`;
  const child = Bun.spawn([Bun.which("script")!, "-qec", command, "/dev/null"], { cwd: opts.cwd, env: opts.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  let hung = false, out = "", sent = false, again: ReturnType<typeof setInterval> | undefined;
  const timer = setTimeout(() => { hung = true; child.kill("SIGKILL"); }, timeoutMs);
  const type = (text: string) => { try { child.stdin.write(text); child.stdin.flush(); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EPIPE") throw e; } };
  if (opts.typedAhead) type(opts.typedAhead);
  const decoder = new TextDecoder();
  try {
    if (opts.observeAfterExit) await child.exited;
    for await (const chunk of child.stdout) {
      out += decoder.decode(chunk, { stream: true });
      if (sent || !opts.typed || !out.includes(opts.typed.after)) continue;
      sent = true;
      type(opts.typed.text);
      if (opts.typed.repeat) again = setInterval(() => type(opts.typed!.text), 100);
    }
    await child.exited;
  } finally { clearInterval(again); clearTimeout(timer); }
  child.stdin.end();
  if (hung && opts.errorOnHang) throw new Error(`install.sh did not end within ${timeoutMs} ms at a terminal; it printed:\n${out}`);
  return { out, exitCode: Number(/exit=(\d+)/.exec(out)?.[1] ?? -1) };
}
export function initGitCommit(dir: string, options: { allowEmpty?: boolean; env?: Record<string, string>; message?: string } = {}): string {
  const env = options.env ? { ...options.env, GIT_CONFIG_NOSYSTEM: "1" } : undefined;
  const run = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { env, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
    return r.stdout.toString().trim();
  };
  run("init", "-q");
  if (!options.allowEmpty) run("add", "-A");
  run("commit", "-q", ...(options.allowEmpty ? ["--allow-empty"] : []), "-m", options.message ?? "x");
  return run("rev-parse", "HEAD");
}
export function lintPlist(path: string): void {
  const lint = process.platform === "darwin" ? ["plutil", "-lint", path] : ["python3", "-c", "import plistlib, sys; plistlib.load(open(sys.argv[1], 'rb'))", path];
  if (Bun.which(lint[0]!)) expect(Bun.spawnSync(lint).exitCode).toBe(0);
}
export const sha256Bytes = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");
export const sha256File = (path: string): string => sha256Bytes(readFileSync(path));
export function snapshotTree(dir: string, relative = false): Record<string, string> {
  if (!existsSync(dir)) return {};
  const files: Record<string, string> = {};
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const p = join(e.parentPath, e.name), k = relative ? p.slice(dir.length) : p;
    if (e.isSymbolicLink()) files[k] = `-> ${readlinkSync(p)}`;
    else if (e.isFile()) files[k] = sha256File(p);
  }
  return files;
}
export function writeTarGz(archive: string, cwd: string, entries: readonly string[] = ["."], flags = "-czf"): void {
  expect(Bun.spawnSync(["tar", flags, archive, "-C", cwd, ...entries]).exitCode).toBe(0);
}
export function writeOldShapeRelease(base: string, version: string, privateKeyPem: string, edit: (m: Record<string, unknown>) => void = () => {}): string {
  const dir = join(base, `v${version}`), assets: Record<string, { file: string; sha256: string }> = {};
  mkdirSync(dir, { recursive: true });
  for (const p of SERVER_PLATFORMS) { const t = `old binary ${p}\n`; writeFileSync(join(dir, releaseFile(p)), t); assets[p] = { file: releaseFile(p), sha256: sha256Bytes(t) }; }
  const manifest: Record<string, unknown> = { version, sources: SOURCES, assets };
  edit(manifest);
  const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(dir, "ovis-server.json"), bytes);
  writeFileSync(join(dir, "ovis-server.json.sig"), `${sign(null, bytes, createPrivateKey(privateKeyPem)).toString("base64")}\n`);
  return dir;
}
export function buildRelease(base: string, version: string, privateKeyPem: string, opts: { binary?: (p: string) => string; host?: string; client?: Record<string, string>; executableHost?: boolean } = {}): string {
  const dir = join(base, `v${version}`), tree = join(base, `client-${version}`);
  mkdirSync(dir, { recursive: true });
  for (const p of SERVER_PLATFORMS) writeFileSync(join(dir, releaseFile(p)), opts.binary ? opts.binary(p) : `#!/bin/sh\necho ovis-server ${version} "$@"\n`);
  for (const b of PTY_ASSETS) writeFileSync(join(dir, ptyFile(b)), opts.host ?? `pty host ${b}\n`, opts.executableHost ? { mode: 0o755 } : undefined);
  writeTree(tree, opts.client ?? { "index.html": `<!doctype html><title>${version}</title>` });
  writeTarGz(join(dir, DIST_ARCHIVE), tree);
  rmSync(tree, { recursive: true });
  writeManifest(dir, { version, sources: SOURCES });
  signManifest(dir, privateKeyPem);
  return dir;
}
