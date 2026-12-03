import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "./index.ts";

export type TestServerOptions = NonNullable<Parameters<typeof createServer>[0]>;

export { stubGlobals, tempDir, tempTracker, withEnv, withTempDir, writeFiles } from "../shared/fs-test-helpers.ts";

export interface TestServerHandle {
  readonly server: ReturnType<typeof createServer>;
  readonly stateDir: string;
  readonly baseUrl: string;
  url(path: string): string;
  fetch(path: string, init?: RequestInit): Promise<Response>;
  stop(): void;
}

/**
 * Starts an isolated `createServer` on `port: 0` with a temporary `stateDir` (unless supplied)
 * and stops/cleans it up after `fn` finishes.
 */
export async function withTestServer<T>(
  optionsOrFn: (Omit<TestServerOptions, "port"> & { prefix?: string }) | ((handle: TestServerHandle) => Promise<T> | T),
  maybeFn?: (handle: TestServerHandle) => Promise<T> | T,
): Promise<T> {
  const opts = typeof optionsOrFn === "function" ? {} : optionsOrFn;
  const fn = typeof optionsOrFn === "function" ? optionsOrFn : maybeFn!;
  const { prefix = "ovis-server-test-", stateDir: givenStateDir, ...serverOpts } = opts;
  const ownedDir = givenStateDir === undefined;
  const stateDir = givenStateDir ?? mkdtempSync(join(tmpdir(), prefix));
  const server = createServer({ hostname: "127.0.0.1", token: "", ...serverOpts, port: 0, stateDir });
  const baseUrl = `http://127.0.0.1:${server.port}`;
  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    server.stop();
  };
  const handle: TestServerHandle = {
    server,
    stateDir,
    baseUrl,
    url: (path: string) => `${baseUrl}${path}`,
    fetch: (path: string, init?: RequestInit) => fetch(`${baseUrl}${path}`, init),
    stop,
  };
  try {
    return await fn(handle);
  } finally {
    stop();
    if (ownedDir) rmSync(stateDir, { recursive: true, force: true });
  }
}

export interface FakeRpcRequest {
  readonly id?: string | number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export type FakeRpcReply =
  | { readonly result: unknown }
  | { readonly error: { readonly code: string; readonly message: string } }
  | void;

export interface FakeUnixRpcServer {
  readonly dir: string;
  readonly socketPath: string;
  readonly requests: FakeRpcRequest[];
  close(): void;
}

/**
 * Starts a line-delimited JSON-RPC Unix socket server (e.g. stand-in herdr RPC) in a fresh temp dir.
 * If `handler` returns `{ result }` or `{ error }`, it writes the JSON line and ends the connection.
 * If `handler` returns `undefined`, `handler` owns writing/ending the socket directly.
 */
export function startFakeUnixRpc(
  handler: (
    request: FakeRpcRequest,
    socket: { write(data: string | Uint8Array): void; end(): void },
  ) => FakeRpcReply | Promise<FakeRpcReply>,
  options: { prefix?: string; socketName?: string } = {},
): FakeUnixRpcServer {
  const dir = mkdtempSync(join(tmpdir(), options.prefix ?? "ovis-rpc-test-"));
  const socketPath = join(dir, options.socketName ?? "herdr.sock");
  const requests: FakeRpcRequest[] = [];
  const buffers = new WeakMap<object, string>();
  const listener = Bun.listen({
    unix: socketPath,
    socket: {
      data(socket, chunk) {
        const text = (buffers.get(socket) ?? "") + Buffer.from(chunk).toString("utf8");
        const lines = text.split("\n");
        buffers.set(socket, lines.pop() ?? "");
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const request = JSON.parse(trimmed) as FakeRpcRequest;
          requests.push(request);
          Promise.resolve(handler(request, socket)).then((reply) => {
            if (reply === undefined) return;
            const payload = "error" in reply
              ? { id: request.id, error: reply.error }
              : { id: request.id, result: reply.result };
            socket.write(`${JSON.stringify(payload)}\n`);
            socket.end();
          });
        }
      },
      close(socket) {
        buffers.delete(socket);
      },
    },
  });
  let closed = false;
  return {
    dir,
    socketPath,
    requests,
    close() {
      if (closed) return;
      closed = true;
      listener.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Runs `fn` with a `startFakeUnixRpc` stand-in and closes/cleans it up afterwards. */
export async function withFakeUnixRpc<T>(
  handler: Parameters<typeof startFakeUnixRpc>[0],
  fn: (rpc: FakeUnixRpcServer) => Promise<T> | T,
  options?: Parameters<typeof startFakeUnixRpc>[1],
): Promise<T> {
  const rpc = startFakeUnixRpc(handler, options);
  try {
    return await fn(rpc);
  } finally {
    rpc.close();
  }
}
