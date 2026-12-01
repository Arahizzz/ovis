/**
 * The Chrome or Edge a server runs for its agents (server/browser-host/host.ts): one already installed on the PC, started
 * headless with a profile of Ovis's own and spoken to over a pipe (`--remote-debugging-pipe`), so no port of it is open
 * to any other program or user of the PC. Every request it makes goes through the server's policy proxy
 * (server/browser-host/proxy.ts), loopback included.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { Readable, Writable } from "node:stream";

const LINUX_NAMES = ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser", "microsoft-edge-stable", "microsoft-edge"];

/** the browser program this PC has, by the PATH a server was started with; null when there is none */
export function chromeProgram(platform: string, path: string, exists: (file: string) => boolean = existsSync): string | null {
  if (platform !== "linux") return null;
  for (const name of LINUX_NAMES) {
    for (const dir of path.split(delimiter)) {
      if (dir === "") continue;
      const file = join(dir, name);
      if (exists(file)) return file;
    }
  }
  return null;
}

export interface ChromeStart {
  program: string;
  profile: string;
  /** the policy proxy's port on 127.0.0.1 */
  proxyPort: number;
}

/** the switches it starts with: headless, the pipe, its own profile, and every request through the proxy */
export function chromeArgs({ profile, proxyPort }: Omit<ChromeStart, "program">): string[] {
  return [
    "--headless=new", "--remote-debugging-pipe", `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-sync", "--password-store=basic", "--use-mock-keychain",
    // loopback too (Chrome lets it bypass a proxy by default), and no QUIC or WebRTC UDP, which a proxy would not see
    `--proxy-server=http://127.0.0.1:${proxyPort}`, "--proxy-bypass-list=<-loopback>", "--disable-quic",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--webrtc-ip-handling-policy=disable_non_proxied_udp",
    "about:blank",
  ];
}

/** what a start that failed said, with the one line that fixes it where it is known */
export function startFailure(stderr: string, code: number | null): string {
  if (/No usable sandbox|setuid sandbox|zygote_host_impl/i.test(stderr)) {
    return "The browser could not start its sandbox, which this Linux restricts: allow it for Chrome (an AppArmor profile, or `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`). Ovis never turns the sandbox off.";
  }
  const last = stderr.trim().split("\n").filter((line) => line.trim() !== "").at(-1) ?? "";
  return `The browser did not start (exit ${code ?? "signal"})${last === "" ? "" : `: ${last.slice(0, 300)}`}`;
}

export interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

export class CdpError extends Error {
  constructor(message: string, readonly code: number) {
    super(message);
  }
}

/** a started browser and its pipe: commands with their answers, and every event */
export class ChromePipe {
  private next = 1;
  private waiting = new Map<number, { done: (result: Record<string, unknown>) => void; failed: (error: Error) => void }>();
  private listeners = new Set<(message: CdpMessage) => void>();
  private ended = false;
  readonly exited: Promise<void>;

  private constructor(private child: ChildProcess, private input: Writable, output: Readable) {
    let buffered = "";
    output.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      for (let end = buffered.indexOf("\0"); end >= 0; end = buffered.indexOf("\0")) {
        const text = buffered.slice(0, end);
        buffered = buffered.slice(end + 1);
        let message: CdpMessage;
        try {
          message = JSON.parse(text) as CdpMessage;
        } catch {
          continue;
        }
        this.receive(message);
      }
    });
    this.exited = new Promise((exited) => child.once("exit", () => {
      this.ended = true;
      for (const { failed } of this.waiting.values()) failed(new CdpError("The browser closed.", -32000));
      this.waiting.clear();
      exited();
    }));
  }

  /** starts the browser; rejects with what it said when it ends before answering */
  static async start(options: ChromeStart): Promise<ChromePipe> {
    const child = spawn(options.program, chromeArgs(options), { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stderr!.on("data", (chunk: Buffer) => { if (stderr.length < 64 * 1024) stderr += chunk.toString("utf8"); });
    const pipe = new ChromePipe(child, child.stdio[3] as Writable, child.stdio[4] as Readable);
    const failed = new Promise<never>((_, reject) => child.once("exit", (code) => reject(new Error(startFailure(stderr, code)))));
    const spawnFailed = new Promise<never>((_, reject) => child.once("error", (error) => reject(new Error(`The browser did not start: ${error.message}`))));
    await Promise.race([pipe.send("Browser.getVersion"), failed, spawnFailed]);
    return pipe;
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get closed(): boolean {
    return this.ended;
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    if (this.ended) return Promise.reject(new CdpError("The browser closed.", -32000));
    const id = this.next++;
    return new Promise((done, failed) => {
      this.waiting.set(id, { done, failed });
      this.input.write(`${JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) })}\0`);
    });
  }

  listen(listener: (message: CdpMessage) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  close(): void {
    if (this.ended) return;
    this.child.kill("SIGTERM");
  }

  private receive(message: CdpMessage): void {
    if (typeof message.id === "number") {
      const waiting = this.waiting.get(message.id);
      this.waiting.delete(message.id);
      if (message.error) waiting?.failed(new CdpError(message.error.message, message.error.code));
      else waiting?.done(message.result ?? {});
      return;
    }
    for (const listener of [...this.listeners]) listener(message);
  }
}
