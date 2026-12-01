/**
 * The browser a PC without Chrome or Edge may get for its agents (server/browser-host/host.ts), when a person of the PC
 * asks for it once in Settings: Chrome for Testing's headless shell, the build Google publishes for automation, unpacked
 * in the server's state folder and started once to see that it runs (its sandbox may need a step only the PC's admin
 * can take, which is told, never skipped).
 */
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

export const CFT_LIST = "https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json";
/** a download larger than this is not Chrome for Testing's: it is given up */
export const CFT_MAX_BYTES = 400 * 1024 * 1024;

/** Chrome for Testing's name for this PC, null where it publishes none */
export function cftPlatform(platform: string, arch: string): string | null {
  if (platform === "linux") return arch === "x64" ? "linux64" : arch === "arm64" ? "linux-arm64" : null;
  if (platform === "darwin") return arch === "arm64" ? "mac-arm64" : arch === "x64" ? "mac-x64" : null;
  if (platform === "win32") return arch === "x64" ? "win64" : null;
  return null;
}

/** the headless shell unpacked in `dir` for this PC, or null when it is not there */
export function installedProgram(dir: string, platform: string, arch: string): string | null {
  const name = cftPlatform(platform, arch);
  if (name === null) return null;
  const program = join(dir, `chrome-headless-shell-${name}`, platform === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell");
  return existsSync(program) ? program : null;
}

/**
 * Unpacks a zip's files into `into`: stored and deflated entries, the modes and links its Unix entries keep. An entry
 * that would land outside `into` is refused, and so is the whole archive.
 */
export function unzip(zip: Uint8Array, into: string): void {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let end = zip.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error("Not a zip archive");
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  const root = resolve(into);
  const decoder = new TextDecoder();
  for (let index = 0; index < count; index++) {
    if (view.getUint32(at, true) !== 0x02014b50) throw new Error("Broken zip directory");
    const method = view.getUint16(at + 10, true), size = view.getUint32(at + 20, true);
    const nameLength = view.getUint16(at + 28, true), extraLength = view.getUint16(at + 30, true), commentLength = view.getUint16(at + 32, true);
    const mode = view.getUint32(at + 38, true) >>> 16, local = view.getUint32(at + 42, true);
    const name = decoder.decode(zip.subarray(at + 46, at + 46 + nameLength));
    at += 46 + nameLength + extraLength + commentLength;
    const target = resolve(root, name);
    if (target !== root && !target.startsWith(root + sep)) throw new Error(`A zip entry outside its folder: ${name}`);
    if (name.endsWith("/")) {
      mkdirSync(target, { recursive: true });
      continue;
    }
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const packed = zip.subarray(start, start + size);
    const bytes = method === 0 ? packed : method === 8 ? Bun.inflateSync(new Uint8Array(packed)) : null;
    if (bytes === null) throw new Error(`A zip entry packed in a way not read here: ${name}`);
    mkdirSync(dirname(target), { recursive: true });
    if ((mode & 0o170000) === 0o120000) {
      const link = decoder.decode(bytes);
      const pointed = resolve(dirname(target), link);
      if (pointed !== root && !pointed.startsWith(root + sep)) throw new Error(`A zip link outside its folder: ${name}`);
      symlinkSync(link, target);
      continue;
    }
    writeFileSync(target, bytes);
    if (mode & 0o111) chmodSync(target, 0o755);
  }
}

export type InstallState =
  | { state: "none" }
  | { state: "installing"; received: number; total: number | null }
  | { state: "ready" }
  | { state: "failed"; message: string };

/**
 * Installs it once at a time, and says how far it is. `check` starts the unpacked program once (the server's
 * ChromePipe), answering why it did not run: the install is kept, as a step the PC's admin takes may make it run.
 */
export class BrowserInstaller {
  private now: InstallState;
  private running: Promise<void> | null = null;

  constructor(private dir: string, private platform: string, private arch: string, private check: (program: string) => Promise<string | null>, private fetcher: typeof fetch = fetch) {
    this.now = installedProgram(dir, platform, arch) === null ? { state: "none" } : { state: "ready" };
  }

  get status(): InstallState {
    return this.now;
  }

  get program(): string | null {
    return installedProgram(this.dir, this.platform, this.arch);
  }

  start(): void {
    if (this.running !== null || this.now.state === "ready") return;
    this.running = this.install().then(
      () => { this.now = { state: "ready" }; },
      (error: unknown) => { this.now = { state: "failed", message: error instanceof Error ? error.message : String(error) }; },
    ).finally(() => { this.running = null; });
  }

  /** settles once the install that runs now has */
  settled(): Promise<void> {
    return this.running ?? Promise.resolve();
  }

  private async install(): Promise<void> {
    const platform = cftPlatform(this.platform, this.arch);
    if (platform === null) throw new Error("Chrome for Testing has no build for this PC");
    // got before and refused to run (its sandbox): tried again as it is, once the PC's admin may have taken their step
    const got = this.program;
    if (got !== null) {
      const refused = await this.check(got);
      if (refused !== null) throw new Error(refused);
      return;
    }
    this.now = { state: "installing", received: 0, total: null };
    const list = await (await this.fetcher(CFT_LIST)).json() as { channels?: { Stable?: { downloads?: Record<string, { platform: string; url: string }[]> } } };
    const url = list.channels?.Stable?.downloads?.["chrome-headless-shell"]?.find((each) => each.platform === platform)?.url;
    if (url === undefined || !url.startsWith("https://storage.googleapis.com/chrome-for-testing-public/")) throw new Error("Chrome for Testing's list names no headless shell for this PC");
    const answer = await this.fetcher(url);
    if (!answer.ok || answer.body === null) throw new Error(`Chrome for Testing could not be downloaded (${answer.status})`);
    const total = Number(answer.headers.get("content-length")) || null;
    if (total !== null && total > CFT_MAX_BYTES) throw new Error("Chrome for Testing's download is larger than expected");
    const parts: Uint8Array[] = [];
    let received = 0;
    for await (const part of answer.body) {
      received += part.length;
      if (received > CFT_MAX_BYTES) throw new Error("Chrome for Testing's download is larger than expected");
      parts.push(part);
      this.now = { state: "installing", received, total };
    }
    const zip = new Uint8Array(received);
    let offset = 0;
    for (const part of parts) { zip.set(part, offset); offset += part.length; }
    // unpacked beside, then put in place whole: a half-unpacked browser is never the one found
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const staging = join(this.dir, `.unpacking-${process.pid}`);
    rmSync(staging, { recursive: true, force: true });
    try {
      unzip(zip, staging);
      const folder = `chrome-headless-shell-${platform}`;
      rmSync(join(this.dir, folder), { recursive: true, force: true });
      renameSync(join(staging, folder), join(this.dir, folder));
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
    const program = this.program;
    if (program === null) throw new Error("Chrome for Testing's download holds no headless shell");
    const refused = await this.check(program);
    if (refused !== null) throw new Error(refused);
  }
}
