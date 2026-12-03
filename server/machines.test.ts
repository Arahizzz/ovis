import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { tempTracker, withTempDir } from "../shared/fs-test-helpers.ts";
import { BRIDGE_PROTOCOL, machinePath, paneStorageId, REMOTE_BUNDLE_VERSION, type SetupJob, type SetupStepCode } from "../shared/machines.ts";
import { paneNotificationTag } from "../shared/notify-policy.ts";
import type { PanePromptResponse } from "../shared/protocol.ts";
import { describeProgress } from "../src/lib/bridgeProgress.ts";
import type { BridgeDescriptor } from "./bridge.ts";
import { CompletionTracker } from "./completion.ts";
import { terminalAttachSupported } from "./herdr/client.ts";
import { createServer } from "./index.ts";
import { handleMachineRequest, MACHINE_PROXY_PATH } from "./machine-api.ts";
import { canSendSecret, sameOrigin, shellQuote, validateTarget } from "./machine-security.ts";
import { MachineActionRequired, MachineManager, setupStepWords } from "./machines.ts";
import { attachableIdentity } from "./pty/sidecar.ts";
import type { PushService } from "./push.ts";
import { detectHost, psQuote, UNSUPPORTED_HOST, windowsBridgeFiles, windowsHost } from "./remote-host.ts";
import { RemoteResponseInvalid, RemoteResponseTooLarge } from "./remote-json.ts";
import { decodeClixml, recentSshOutput, SshConnection } from "./ssh.ts";

const MiB = 1024 * 1024;
const offline = async () => { throw new Error("local offline"); };
const offlineManager = (dir: string, options?: ConstructorParameters<typeof MachineManager>[4]) =>
  new MachineManager(dir, {} as PushService, new CompletionTracker(null), offline, options);

function padded(value: unknown, total: number): { stream: ReadableStream<Uint8Array>; cancelled: Promise<void> } {
  const json = JSON.stringify(value), space = new Uint8Array(64 * 1024).fill(0x20), cancelled = Promise.withResolvers<void>();
  let left = total - json.length, opened = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      if (!opened) { opened = true; c.enqueue(new TextEncoder().encode(json.slice(0, 1))); return; }
      if (left > 0) { const size = Math.min(left, space.length); left -= size; c.enqueue(space.slice(0, size)); return; }
      c.enqueue(new TextEncoder().encode(json.slice(1))); c.close();
    },
    cancel() { cancelled.resolve(); },
  });
  return { stream, cancelled: cancelled.promise };
}

async function within(event: Promise<void>, what = "the remote answer was not cancelled"): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { await Promise.race([event, new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(what)), 5000); })]); }
  finally { clearTimeout(timer); }
}

describe("machine settings recovery", () => {
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("logs the cause when settings are unreadable", () => withTempDir("herdr-machine-settings-", (dir) => {
    const path = join(dir, "machine-settings.json");
    writeFileSync(path, "{}", { mode: 0o000 });
    const errors = spyOn(console, "error").mockImplementation(() => {});
    try {
      offlineManager(dir).stop();
      expect(errors.mock.calls).toEqual([[expect.any(String), "EACCES"]]);
    } finally { errors.mockRestore(); chmodSync(path, 0o600); }
  }));

  it("logs damaged settings without echoing secrets, and stays quiet for valid or missing settings", () => withTempDir("herdr-machine-settings-", (dir) => {
    const errors: unknown[][] = [];
    const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args); });
    try {
      offlineManager(dir).stop();
      expect(errors).toEqual([]);
      const secret = "GATE_SECRET_1731";
      writeFileSync(join(dir, "machine-settings.json"), `{"token":${secret}}`);
      offlineManager(dir).stop();
      expect([errors.length, errors[0]?.[1], errors.flat().map(String).join(" ").includes(secret)]).toEqual([1, "not valid JSON", false]);
      errors.length = 0;
      writeFileSync(join(dir, "machine-settings.json"), JSON.stringify({ auto_update_bridges: true }));
      offlineManager(dir).stop();
      expect(errors).toEqual([]);
    } finally { spy.mockRestore(); }
  }));
});

describe("independently managed bridge updates", () => {
  it("requires the owning app's update controls before installing a remote bundle", () => withTempDir("herdr-bridge-owner-", async (dir) => {
    const manager = offlineManager(dir), socket = "/home/u/.config/herdr/herdr.sock";
    const descriptor = { pid: process.pid, port: 7317, token: "a".repeat(64), socket_path: socket, bridge_protocol: 1, bundle_version: "older", managed_remote: false };
    const commands: string[] = [], tunnels: ReturnType<typeof Bun.serve>[] = [], asked: string[] = [];
    let bridgeReady = false;
    const ssh = {
      run: async (script: string) => {
        commands.push(script);
        if (script.includes("uname")) return `Linux\nx86_64\n/home/u\n/home/u/.config\n/usr/bin/herdr\nbundle-older\n${JSON.stringify(descriptor)}\n`;
        if (script.includes("socket=")) return socket;
        if (script.includes("--version")) return "herdr 0.9.3";
        if (script.includes("kill -0")) return "live";
        throw new Error("Unexpected remote mutation");
      },
      forward: async (local: number) => {
        tunnels.push(Bun.serve({ hostname: "127.0.0.1", port: local, fetch(req) {
          const p = new URL(req.url).pathname;
          asked.push(`${req.method} ${p}`);
          if (p === "/api/updates") return Response.json({ managed: false, phase: "idle", available: false, blocked_reason: "Start with bun run start or the herdr plugin to enable updates." });
          if (p === "/api/bridge" && bridgeReady) return Response.json({ ...descriptor, socket_id: "fixture:1", herdr: { version: "0.9.3", protocol: 22 } });
          return new Response("not found", { status: 404 });
        } }));
      },
    } as unknown as SshConnection;
    const prepare = (manager as unknown as { prepare(runtime: unknown, job?: unknown): Promise<void> }).prepare.bind(manager);
    const runtime = { generation: 0, ssh, machine: { target: { destination: "pc" } } };
    try {
      await expect(prepare(runtime)).rejects.toMatchObject({ action: "setup", message: expect.stringContaining("does not update itself") });
      await expect(prepare(runtime, { update: true, auto: true, public: { installations: [] }, abort: new AbortController() })).rejects.toMatchObject({ action: "setup" });
      expect(asked.every((r) => r.startsWith("GET "))).toBe(true);
      descriptor.managed_remote = true;
      await expect(prepare(runtime)).rejects.toThrow("Bridge verification failed (404)");
      bridgeReady = true;
      await expect(prepare(runtime)).rejects.toMatchObject({ action: "update_bridge" });
      expect(asked.every((r) => r.startsWith("GET "))).toBe(true);
      expect(commands.every((s) => s.includes("uname") || s.includes("socket=") || s.includes("--version") || s.includes("kill -0"))).toBe(true);
    } finally { manager.stop(); for (const t of tunnels) t.stop(true); }
  }));
});

describe("machine boundaries", () => {
  async function withProxyBridge(prefix: string, fetchFn: (req: Request) => Response | Promise<Response>, run: (ctx: { manager: MachineManager; url: string; endpoint: ReturnType<typeof spyOn> }) => Promise<void>, token = "fixture-token") {
    await withTempDir(prefix, async (dir) => {
      const manager = offlineManager(dir), bridge = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: fetchFn }), url = `http://127.0.0.1:${bridge.port}`;
      const endpoint = spyOn(manager, "endpoint").mockReturnValue({ url, token });
      try { await run({ manager, url, endpoint }); } finally { endpoint.mockRestore(); bridge.stop(true); manager.stop(); }
    });
  }

  it("gates remote FAP card answers to this PC's owner and strips agent caller from proxied FAP calls", async () => {
    const received: unknown[] = [];
    await withProxyBridge("herdr-fap-proxy-", async (req) => {
      received.push(await req.json());
      return Response.json(new URL(req.url).pathname.endsWith("/fap") ? { contract: "fap/1", kind: "interrupted" } : { ok: true });
    }, async ({ manager }) => {
      const post = (path: string, body: object, owner?: boolean) => handleMachineRequest(
        new Request(`http://localhost/api/machines/fixture/${path}`, { method: "POST", headers: { "x-herdr-machine": "1", "content-type": "application/json" }, body: JSON.stringify(body) }),
        manager, undefined, undefined, false, undefined, undefined, undefined, undefined, owner,
      );
      const card = { pane_id: "t1", prompt_id: "fap-on.0123", option_index: 1 }, other = { pane_id: "t1", prompt_id: "cmd.1", option_index: 0 };
      const own = { contract: "fap/1", verb: "interrupt", args: { session: "t1" } };
      expect([
        (await post("pane/prompt/answer", card, false)).status,
        (await post("pane/prompt/answer", other, false)).status,
        (await post("pane/prompt/answer", card, true)).status,
        (await post("fap", own)).status,
        (await post("fap", { contract: "fap/1", verb: "open", args: { harness: "claude" }, caller: { run: "x" } })).status,
      ]).toEqual([403, 200, 200, 200, 400]);
      expect(received).toEqual([other, card, own]);
    }, "fixture");
  });

  for (const older of [false, true]) it(`strips command previews for observers while preserving ${older ? "older" : "current"} bridge responses`, async () => {
    const answer: PanePromptResponse = { prompt: null, ...(older ? {} : { outcomes: [{ id: "send-1", pane_id: "pane-1", text: "/context", state: "accepted" as const, evidence: [], preview: "fixture-preview", result_text: "fixture-result", created_at: "2026-10-20T00:00:00Z", updated_at: "2026-10-20T00:00:00Z" }] }) };
    await withProxyBridge("herdr-outcome-proxy-", () => Response.json(answer), async ({ manager }) => {
      const req = new Request("http://localhost/api/machines/fixture/pane/prompt?pane_id=pane-1");
      const watched = await (await handleMachineRequest(req, manager, undefined, undefined, true)).json() as PanePromptResponse;
      expect(watched.prompt).toBeNull();
      if (older) expect(watched.outcomes).toBeUndefined();
      else {
        expect([watched.outcomes?.[0]?.state, "preview" in (watched.outcomes?.[0] ?? {}), "result_text" in (watched.outcomes?.[0] ?? {})]).toEqual(["accepted", false, false]);
        const owner = await (await handleMachineRequest(req, manager)).json() as PanePromptResponse;
        expect([owner.outcomes?.[0]?.preview, owner.outcomes?.[0]?.result_text]).toEqual([answer.outcomes?.[0]?.preview, answer.outcomes?.[0]?.result_text]);
      }
    }, "fixture");
  });

  it("redacts watched prompt after bounded read and caps buffered proxy answers", async () => {
    const answer = {
      prompt: { id: "prompt-1", agent: "claude", kind: "plan", title: "Plan", question: "Proceed?", body: "fixture-plan-text", options: [], multi_select: false, custom_option_index: null, plan_file: "/home/u/.claude/plans/fixture-plan.md" },
      outcomes: [{ id: "send-1", pane_id: "pane-1", text: "/context", state: "accepted", evidence: [], preview: "fixture-preview", result_text: "fixture-result", created_at: "2026-10-20T00:00:00Z", updated_at: "2026-10-20T00:00:00Z" }],
    } as PanePromptResponse;
    let serve = () => new Response("{}"), hits = 0;
    await withProxyBridge("herdr-proxy-cap-", () => { hits++; return serve(); }, async ({ manager, url, endpoint }) => {
      let tracked = 0;
      const track = spyOn(manager, "trackTerminal").mockImplementation(() => { tracked++; return () => { tracked--; }; });
      const logged: string[] = [];
      const error = spyOn(console, "error").mockImplementation((...args: unknown[]) => { logged.push(args.join(" ")); });
      const watch = () => handleMachineRequest(new Request("http://localhost/api/machines/fixture/pane/prompt?pane_id=pane-1"), manager, undefined, undefined, true);
      const ask = () => handleMachineRequest(new Request("http://localhost/api/machines/fixture/session"), manager);
      try {
        serve = () => new Response(padded(answer, MiB).stream);
        const kept = await watch(), card = await kept.json() as PanePromptResponse;
        expect([kept.status, card.prompt?.question, card.prompt?.body, "plan_file" in (card.prompt ?? {}), "preview" in (card.outcomes?.[0] ?? {}), "result_text" in (card.outcomes?.[0] ?? {})])
          .toEqual([200, "Proceed?", null, false, false, false]);
        const overPrompt = padded(answer, MiB + 32 * MiB);
        serve = () => new Response(overPrompt.stream);
        const refused = await watch(), tooLarge = await refused.text();
        expect([refused.status, JSON.parse(tooLarge).error.code]).toEqual([502, "remote_response_too_large"]);
        await within(overPrompt.cancelled);
        serve = () => new Response('{"prompt":{"plan_file":"fixture-plan-secret","body":"fixture-plan-text"');
        const malformed = await watch(), invalid = await malformed.text();
        expect([malformed.status, JSON.parse(invalid).error.code, tracked]).toEqual([502, "remote_response_invalid", 0]);
        for (const text of [tooLarge, invalid, logged.join("\n")]) expect([text.includes("fixture-plan"), text.includes("fixture-token"), text.includes(url)]).toEqual([false, false, false]);

        const overSess = padded({ snapshot: { secret: "fixture-session-secret" } }, 64 * MiB + 32 * MiB);
        serve = () => new Response(overSess.stream, { headers: { "content-type": "application/json" } });
        const refSess = await ask(), sessText = await refSess.text();
        expect([refSess.status, JSON.parse(sessText).error.code, sessText.includes("fixture-session-secret")]).toEqual([502, "remote_response_too_large", false]);
        await within(overSess.cancelled);
        serve = () => Response.json({ ok: true });
        const next = await ask();
        expect([next.status, await next.json()]).toEqual([200, { ok: true }]);
        endpoint.mockReturnValue(undefined);
        const before = hits;
        expect([(await ask()).status, hits]).toEqual([503, before]);
      } finally { error.mockRestore(); track.mockRestore(); }
    });
  });

  it("retries only reconnecting PCs on read, streams files, keeps 304 bodyless, and blocks watcher writes/commands", async () => {
    await withTempDir("herdr-proxy-retry-", async (dir) => {
      const manager = offlineManager(dir), bridge = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ ok: true }) });
      const reconnect = spyOn(manager as unknown as { reconnect(r: unknown): Promise<void> }, "reconnect").mockResolvedValue(undefined);
      const on = manager["runtime"]({ id: "on", name: "on", kind: "relay", enabled: true, state: "connected", snapshot: null, error: null });
      on.endpoint = { url: `http://127.0.0.1:${bridge.port}`, token: "fixture-token" };
      const off = manager["runtime"]({ id: "off", name: "off", kind: "relay", enabled: true, state: "disconnected", snapshot: null, error: "The PC did not answer through the relay" });
      manager["machines"].set("on", on); manager["machines"].set("off", off); manager["retryLater"](off);
      const ask = (id: string) => handleMachineRequest(new Request(`http://localhost/api/machines/${id}/session`), manager);
      try {
        const gen = on.generation;
        expect([(await ask("on")).status, on.machine.state, on.generation, on.endpoint !== undefined, (await ask("gone")).status, reconnect.mock.calls.length])
          .toEqual([200, "connected", gen, true, 503, 0]);
        expect([(await ask("off")).status, reconnect.mock.calls.map(([r]) => r), (await ask("off")).status, reconnect.mock.calls.length]).toEqual([503, [off], 503, 1]);
      } finally { reconnect.mockRestore(); bridge.stop(true); manager.stop(); }
    });

    const rest = Promise.withResolvers<void>(), ranges: (string | null)[] = [], hits: string[] = [];
    try {
      await withProxyBridge("herdr-proxy-stream-", (req) => {
        const p = new URL(req.url).pathname;
        hits.push(`${req.method} ${p}`);
        if (p === "/api/fs/file") {
          ranges.push(req.headers.get("range"));
          return new Response(new ReadableStream({ async start(c) { c.enqueue(new TextEncoder().encode("first")); await rest.promise; c.enqueue(new TextEncoder().encode("-rest")); c.close(); } }),
            { status: 206, headers: { "content-type": "video/mp4", "content-range": "bytes 0-9/100", "accept-ranges": "bytes", "set-cookie": "fixture=1" } });
        }
        if (req.headers.get("if-none-match") === '"v1"') return new Response(null, { status: 304, headers: { etag: '"v1"' } });
        return Response.json({ ok: true, commands: [], messages: [] }, { headers: { etag: '"v1"' } });
      }, async ({ manager }) => {
        const file = await handleMachineRequest(new Request("http://localhost/api/machines/fixture/fs/file?path=/v.mp4", { headers: { range: "bytes=0-9" } }), manager);
        expect([file.status, ranges, file.headers.get("content-range"), file.headers.get("set-cookie")]).toEqual([206, ["bytes=0-9"], "bytes 0-9/100", null]);
        const reader = file.body!.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toBe("first");
        rest.resolve();
        let tail = "";
        for (;;) { const { done, value } = await reader.read(); if (done) break; tail += new TextDecoder().decode(value); }
        expect(tail).toBe("-rest");
        const unchanged = await handleMachineRequest(new Request("http://localhost/api/machines/fixture/pane/conversation?pane_id=p1", { headers: { "if-none-match": '"v1"' } }), manager);
        expect([unchanged.status, unchanged.headers.get("etag"), await unchanged.text()]).toEqual([304, '"v1"', ""]);

        // Watcher write & folder-command blocks
        hits.length = 0;
        const ask = (method: string, path: string, readOnly: boolean) => handleMachineRequest(new Request(`http://localhost/api/machines/fixture/${path}`, {
          method, headers: { origin: "http://localhost", "x-herdr-machine": "1", "content-type": "application/json" }, ...(method === "GET" ? {} : { body: "{}" }),
        }), manager, undefined, undefined, readOnly);
        for (const [method, path] of [["POST", "pane/input"], ["POST", "tab/create"], ["GET", "agent/commands?agent=claude"]] as const) {
          const refused = await ask(method, path, true);
          expect([refused.status, (await refused.json() as { error: { code: string } }).error.code], path).toEqual([403, "read_only"]);
        }
        expect(hits).toEqual([]);
        expect([(await ask("GET", "pane/read?pane_id=p", true)).status, (await ask("OPTIONS", "pane/input", true)).status !== 403, (await ask("POST", "pane/input", false)).status, (await ask("GET", "agent/commands?agent=claude", false)).status]).toEqual([200, true, 200, 200]);
        expect(hits).toEqual(["GET /api/pane/read", "OPTIONS /api/pane/input", "POST /api/pane/input", "GET /api/agent/commands"]);
      });
    } finally { rest.resolve(); }
  });

  it("enforces pane IDs, SSH target validation, origin/secret policies, and proxy path allowlist", () => {
    expect([paneStorageId("local", "p:1"), new Set(["local", "one", "two"].map((id) => paneStorageId(id, "p:1"))).size, paneNotificationTag("p:1", "one") !== paneNotificationTag("p:1", "two"), machinePath("pc/name", "pane/image")])
      .toEqual(["p:1", 3, true, "/api/machines/pc%2Fname/pane/image"]);
    for (const destination of ["-oProxyCommand=touch /tmp/no", "host;id", "x\ny", "$(id)", "user@host -p 22", ""]) expect(() => validateTarget({ destination })).toThrow();
    expect(validateTarget({ destination: "user@[::1]", port: 2222, session: "work" }).port).toBe(2222);
    for (const session of ["../default", "$(id)", "work;id"]) expect(() => validateTarget({ destination: "host", session })).toThrow();
    for (const identity_file of ["/home/u/.ssh/id", "~/.ssh/id", "~\\.ssh\\id", "C:\\Users\\u\\.ssh\\id", "D:/keys/id"]) expect(validateTarget({ destination: "host", identity_file }).identity_file).toBe(identity_file);
    for (const identity_file of ["-oProxyCommand=x", "keys/id", "C:id", "~user/id", "/k\nx"]) expect(() => validateTarget({ destination: "host", identity_file })).toThrow();
    const val = "a'$(touch /tmp/no)";
    expect(Bun.spawnSync(["sh", "-c", `printf %s ${shellQuote(val)}`]).stdout.toString()).toBe(val);
    expect([
      sameOrigin(new Request("http://localhost:7317/api/machines", { headers: { origin: "http://evil.test" } })),
      sameOrigin(new Request("http://localhost:7317/api/machines", { headers: { origin: "http://localhost:7317" } })),
      canSendSecret(new Request("http://192.0.2.1/api/machines")),
      canSendSecret(new Request("https://app.example/api/machines")),
      canSendSecret(new Request("http://127.0.0.1/api/machines")),
    ]).toEqual([false, true, false, true, true]);
    const allowed = [
      "pane/focus", "pane/move", "layout/ratio", "tab/move", "agent/rename", "agent/commands",
      "pane/turn/cancel", "pane/turn/release", "pane/turn/cancel-children", "agent-catalog", "agent-catalog/install",
      "agent-catalog/sign-in", "system", "session", "agents", "integrations", "pane/files", "pane/find", "pane/image",
      "pane/prompt/answer", "pane/omo-tasks", "pane/background-agent", "pane/btw", "pane/input", "pane/split",
      "pane/zoom", "pane/swap", "pane/resize", "pane/clear", "workspace/create", "tab/create", "tab/rename", "tab/close",
    ];
    const denied = [
      "pane/focus/extra", "pane/move/extra", "layout/apply", "layout/ratio/extra", "layout/../auth", "agent/commands/extra",
      "agent/start", "pane/turn/cancel-children/extra", "agent-catalog/uninstall", "agent-catalog/install/extra",
      "agent-catalog/../auth", "system/extra", "systems", "system?x=1", "../system", "auth", "push", "updates/install",
      "machines/setup", "bridge", "../auth", "pane/../../auth", "pane/prompt/answer/extra", "pane/rewind", "tab/move/extra", "tab/close/extra",
    ];
    for (const p of allowed) expect(MACHINE_PROXY_PATH.test(p), p).toBe(true);
    for (const p of denied) expect(MACHINE_PROXY_PATH.test(p), p).toBe(false);
  });
});

type TestJob = { public: SetupJob; abort: AbortController; timer: ReturnType<typeof setTimeout>; stageStartedAt: number; pending?: { resolve(value: string): void; reject(error: Error): void }; update: boolean; auto: boolean; finished: Promise<void>; headlessStart?: boolean };
describe("setup job labels", () => {
  const temps = tempTracker(), managers: MachineManager[] = [];
  afterEach(() => { for (const m of managers.splice(0)) m.stop(); temps.cleanup(); });

  function fixture(phase: SetupJob["phase"], step: string, challenge: SetupJob["challenge"] = null) {
    const manager = new MachineManager(temps.make("herdr-machines-"), {} as PushService, {} as CompletionTracker);
    managers.push(manager);
    const job: TestJob = {
      public: { id: "job", machine_id: "machine", target: { destination: "pc" }, phase, step, challenge, installations: [], error: null, ssh_output: null, progress: null },
      abort: new AbortController(), timer: setTimeout(() => {}, 0), stageStartedAt: Date.now(), update: false, auto: false, finished: Promise.resolve(),
    };
    clearTimeout(job.timer);
    job.pending = { resolve: () => {}, reject: () => {} };
    (manager as unknown as { jobs: Map<string, TestJob> }).jobs.set("job", job);
    const drive = manager as unknown as { stage(job: TestJob, phase: SetupJob["phase"], step: SetupStepCode | string): void; progress(job: TestJob, stage: "download" | "upload" | "install" | "restart", done: number, total: number | null): void };
    return { manager, job, drive };
  }

  function windowsSetup(bundleReady = true) {
    const { manager } = fixture("cancelled", "Cancelled");
    manager["jobs"].delete("job");
    const runtime = manager["runtime"]({ id: "windows", name: "pc", kind: "ssh", enabled: true, state: "reconnecting", action_required: "windows_login", target: { destination: "pc" }, snapshot: null, error: null });
    manager["machines"].set("windows", runtime);
    manager["retryLater"](runtime);
    const approval = Promise.withResolvers<void>(), waiting = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const wait = manager["wait"].bind(manager);
    manager["wait"] = (job) => { const answer = wait(job); approval.resolve(); return answer; };
    manager["pause"] = async (signal) => {
      waiting.resolve();
      if (signal?.aborted) return;
      await new Promise<void>((resolve) => {
        const done = () => resolve();
        signal?.addEventListener("abort", done, { once: true });
        void resume.promise.then(() => { signal?.removeEventListener("abort", done); resolve(); });
      });
    };
    const mocks = [
      spyOn(SshConnection.prototype, "start").mockResolvedValue(undefined),
      spyOn(SshConnection.prototype, "run").mockRejectedValue(new Error("no sh on Windows")),
      spyOn(SshConnection.prototype, "close").mockImplementation(() => {}),
      spyOn(windowsHost, "inspect").mockResolvedValue({ platform: "win32-x64", home: "C:\\Users\\u", herdrPath: "C:\\herdr.exe", expectedSocket: "C:\\socket", bundleReady, bundleOlder: !bundleReady, descriptors: [], runtimeDir: "C:\\runtime", registryDir: "C:\\registry" }),
      spyOn(windowsHost, "herdrVersion").mockResolvedValue("herdr 0.9.5"),
      spyOn(windowsHost, "installBundle").mockResolvedValue(undefined),
      spyOn(windowsHost, "start").mockResolvedValue(undefined),
      spyOn(windowsHost, "descriptors").mockResolvedValue([]),
      spyOn(windowsHost, "startupNotice").mockResolvedValue("Waiting for Windows sign-in on this PC."),
      spyOn(Bun, "sleep").mockResolvedValue(undefined),
    ];
    return { manager, runtime, approval, waiting, resume, close: () => { manager.stop(); resume.resolve(); for (const m of mocks) m.mockRestore(); } };
  }

  it("formats setup steps, codes, SSH challenge headings, progress labels, headless consent, and login-wait reattach", () => {
    const { manager, job, drive } = fixture("approval", "Review the changes on this PC");
    manager.action("job", { action: "approve" });
    expect([manager.job("job")?.phase, job.public.step, manager.job("job")?.step_code]).toEqual(["installing", "Installing on this PC…", { code: "installing" }]);
    drive.stage(job, "installing", { code: "install_bundle", platform: "linux-x64" });
    expect([manager.job("job")?.step, manager.job("job")?.step_code]).toEqual(["Installing verified linux-x64 bundle…", { code: "install_bundle", platform: "linux-x64" }]);
    drive.stage(job, "starting", { code: "own_update_running", target: "0.5.10", stage: "dependencies" });
    expect([manager.job("job")?.step, manager.job("job")?.step_code]).toEqual(["This PC's own Ovis is updating itself to v0.5.10: installing dependencies…", { code: "own_update_running", target: "0.5.10", stage: "dependencies" }]);
    drive.stage(job, "starting", "Waiting for Windows sign-in on this PC.");
    expect([manager.job("job")?.step, manager.job("job")?.step_code]).toEqual(["Waiting for Windows sign-in on this PC.", null]);

    const codes: SetupStepCode[] = [{ code: "connecting" }, { code: "fingerprint" }, { code: "authentication" }, { code: "checking" }, { code: "review" }, { code: "installing" },
      { code: "install_bundle", platform: "linux-x64" }, { code: "install_herdr" }, { code: "register_key" }, { code: "restart_bridge" }, { code: "start_bridge" },
      { code: "own_update_ask", target: null }, { code: "own_update_running", target: null, stage: "building" }, { code: "own_update_connect" }, { code: "headless" },
      { code: "connected" }, { code: "failed" }, { code: "timed_out" }, { code: "cancelled" }];
    for (const c of codes) expect(setupStepWords(c)).toMatch(/^[\x20-\x7e…]+$/);
    expect(setupStepWords({ code: "own_update_ask", target: "0.5.10" })).toBe("Asking this PC's own Ovis to update itself to v0.5.10…");

    // SSH questions drop heading on answer
    for (const [step, kind] of [["Verify the server fingerprint", "host_key"], ["SSH authentication required", "secret"]] as const) {
      const f = fixture("authentication", step, { id: "c1", kind, prompt: "?" });
      f.manager.action("job", { action: "answer", challenge_id: "c1", answer: kind === "host_key" ? "yes" : "pw" });
      expect([f.manager.job("job")?.phase, f.manager.job("job")?.step !== step]).toEqual(["connecting", true]);
    }

    // Progress labels: first start, restart, step without progress
    const p1 = fixture("installing", "Installing verified linux-x64 bundle…");
    p1.drive.progress(p1.job, "install", 0, null);
    expect(describeProgress(p1.manager.job("job")?.progress)?.label).toBe("Verifying and installing");
    p1.drive.stage(p1.job, "installing", "Registering the app SSH key…");
    expect([p1.manager.job("job")?.progress, describeProgress(p1.manager.job("job")?.progress)]).toEqual([null, null]);
    p1.drive.progress(p1.job, "install", 0, null);
    p1.drive.stage(p1.job, "starting", "Starting the remote bridge…");
    expect([p1.manager.job("job")?.step, p1.manager.job("job")?.progress, describeProgress(p1.manager.job("job")?.progress)]).toEqual(["Starting the remote bridge…", null, null]);
    p1.drive.stage(p1.job, "starting", "Restarting the verified remote bridge…");
    p1.drive.progress(p1.job, "restart", 0, null);
    expect(describeProgress(p1.manager.job("job")?.progress)?.label).toBe("Restarting the bridge");

    // Headless consent requires active windows_login and rejects duplicate/cancelled
    const hc = fixture("starting", "Waiting for Windows sign-in on this PC.");
    hc.job.pending = undefined;
    expect(() => hc.manager.action("job", { action: "start_headless" })).toThrow("not waiting");
    hc.job.public.action_required = "windows_login";
    hc.manager.action("job", { action: "start_headless" });
    expect([hc.job.headlessStart, hc.manager.job("job")?.action_required]).toEqual([true, null]);
    expect(() => hc.manager.action("job", { action: "start_headless" })).toThrow("not waiting");
    hc.job.headlessStart = false; hc.job.public.action_required = "windows_login";
    hc.manager.action("job", { action: "cancel" });
    expect(() => hc.manager.action("job", { action: "start_headless" })).toThrow("not waiting");
    expect(hc.job.headlessStart).toBe(false);

    // Login-waiting PC keeps retrying and reattaches setup without changing SSH target
    const lw = fixture("starting", "Waiting for Windows sign-in on this PC.");
    lw.job.public.action_required = "windows_login";
    type Waiting = { machine: { enabled: boolean; action_required?: string | null; state: string }; generation: number; retry?: unknown };
    const internals = lw.manager as unknown as { machines: Map<string, Waiting>; runtime(m: unknown): Waiting; lost(r: Waiting, g: number, e: Error): void };
    const rt = internals.runtime({ id: "machine", name: "pc", kind: "ssh", enabled: true, state: "connected", target: { destination: "pc" }, snapshot: null, error: null });
    internals.machines.set("machine", rt);
    internals.lost(rt, rt.generation, new MachineActionRequired("Waiting for Windows sign-in on this PC.", "windows_login"));
    expect([rt.machine.state, rt.machine.action_required, rt.retry !== undefined, lw.manager.setup({ destination: "pc", machine_id: "machine" }).id]).toEqual(["reconnecting", "windows_login", true, "job"]);
    expect(() => lw.manager.setup({ destination: "another-pc", machine_id: "machine" })).toThrow("already running");
    lw.manager.patch("machine", { enabled: false });
    expect([rt.machine.action_required, rt.machine.state, rt.retry]).toEqual([null, "disconnected", undefined]);
  });

  it("consumes headless consent once even on failure, and cancels before another waiting-loop launch", async () => {
    const inspection = { platform: "win32-x64" as const, home: "C:\\Users\\u", herdrPath: "C:\\herdr.exe", expectedSocket: "C:\\socket", bundleReady: true, bundleOlder: false, descriptors: [], runtimeDir: "C:\\runtime", registryDir: "C:\\registry" };
    const mocks = [
      spyOn(windowsHost, "inspect").mockResolvedValue(inspection), spyOn(windowsHost, "herdrVersion").mockResolvedValue("herdr 0.9.5"),
      spyOn(windowsHost, "descriptors").mockResolvedValue([]), spyOn(windowsHost, "startupNotice").mockResolvedValue("Waiting for Windows sign-in on this PC."),
      spyOn(Bun, "sleep").mockResolvedValue(undefined),
    ];
    try {
      for (const decision of ["force", "cancel", "move"] as const) {
        const { manager, job } = fixture("checking", "Checking the remote environment…");
        job.auto = true;
        if (decision === "move") job.public.target = { destination: "another-pc" };
        const waiting = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
        const drive = manager as unknown as { runtime(m: unknown): { ssh: unknown; machine: { action_required?: string } }; prepare(r: unknown, j: TestJob): Promise<void>; pause(): Promise<void> };
        drive.pause = () => { waiting.resolve(); return resume.promise; };
        const runtime = drive.runtime({ id: "machine", name: "pc", kind: "ssh", enabled: true, target: { destination: "pc" }, snapshot: null, error: null });
        runtime.ssh = { run: async () => { throw new Error("no sh on Windows"); }, close() {} };
        const starts: boolean[] = [];
        const start = spyOn(windowsHost, "start").mockImplementation(async (_ssh, opts) => { starts.push(opts.headless === true); if (opts.headless) throw new Error("forced launch failed"); });
        try {
          const outcome = drive.prepare(runtime, job).then(() => null, (e: Error) => e);
          await within(waiting.promise, "the setup did not wait for Windows sign-in");
          if (decision === "move") expect(runtime.machine.action_required).not.toBe("windows_login");
          manager.action("job", { action: decision === "cancel" ? "cancel" : "start_headless" });
          resume.resolve();
          expect([(await outcome)?.message, starts, job.headlessStart]).toEqual([decision === "cancel" ? "Setup cancelled" : "forced launch failed", decision === "cancel" ? [false] : [false, true], false]);
        } finally { start.mockRestore(); }
      }
    } finally { for (const m of mocks) m.mockRestore(); }
  });

  for (const phase of ["approval", "starting"] as const) it(`resumes a saved Windows retry when startup review is cancelled during ${phase}`, async () => {
    const f = windowsSetup();
    try {
      const job = f.manager.setup({ destination: "pc", machine_id: "windows" });
      await within(f.approval.promise);
      if (phase === "starting") { f.manager.action(job.id, { action: "approve" }); await within(f.waiting.promise); }
      f.manager.action(job.id, { action: "cancel" });
      await f.manager["jobs"].get(job.id)?.finished;
      expect([job.phase, f.runtime.machine.state, f.runtime.retry !== undefined, f.manager["jobs"].get(job.id)?.headlessStart]).toEqual(["cancelled", "reconnecting", true, false]);
    } finally { f.close(); }
  });

  for (const bundleReady of [true, false]) it(`resumes a saved Windows retry when sign-in expires ${bundleReady ? "without installation" : "after installation clears the setup deadline"}`, async () => {
    const f = windowsSetup(bundleReady);
    const deadlines = new Map<number, () => void>();
    const set = globalThis.setTimeout, clear = globalThis.clearTimeout;
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(new Proxy(set, {
      apply(target, _r, [fn, delay, ...args]: unknown[]) {
        if (typeof fn !== "function" || delay !== undefined && typeof delay !== "number") throw new Error("Expected a timer callback and delay");
        const cb = () => fn(...args), handle = target(cb, delay);
        if (delay === 600_000) deadlines.set(Number(handle), cb);
        return handle;
      },
    }));
    const cleared = spyOn(globalThis, "clearTimeout").mockImplementation((h) => { deadlines.delete(Number(h)); clear(Number(h)); });
    try {
      const job = f.manager.setup({ destination: "pc", machine_id: "windows" });
      await within(f.approval.promise); f.manager.action(job.id, { action: "approve" }); await within(f.waiting.promise);
      const state = f.manager["jobs"].get(job.id)!, expire = deadlines.get(Number(state.timer));
      expect(expire).toBeDefined();
      expire!(); await state.finished;
      expect([job.phase, f.runtime.machine.state, f.runtime.retry !== undefined, f.runtime.updateCancelled !== true]).toEqual(["failed", "reconnecting", true, true]);
    } finally { timer.mockRestore(); cleared.mockRestore(); f.close(); }
  });

  it("releases the automatic update queue when Windows needs sign-in", async () => {
    const f = windowsSetup(false);
    f.runtime.machine.action_required = "update_bridge";
    const linux = f.manager["runtime"]({ id: "linux", name: "linux", kind: "ssh", enabled: true, state: "error", action_required: "update_bridge", target: { destination: "linux" }, snapshot: null, error: null });
    f.manager["machines"].set("linux", linux);
    const second = Promise.withResolvers<void>(), update = f.manager.updateBridge.bind(f.manager), started: string[] = [];
    const updates = spyOn(f.manager, "updateBridge").mockImplementation((id, scheduled) => {
      started.push(id);
      const job = update(id, scheduled);
      if (id === "linux") { f.manager.action(job.id, { action: "cancel" }); second.resolve(); }
      return job;
    });
    try {
      f.manager["queueAutoUpdate"]("windows"); f.manager["queueAutoUpdate"]("linux");
      await within(second.promise, "Windows sign-in held the automatic update queue");
      await f.manager["autoChain"];
      expect([started, f.runtime.retry !== undefined]).toEqual([["windows", "linux"], true]);
      expect(f.runtime.machine).toMatchObject({ action_required: "windows_login", state: "reconnecting" });
    } finally { updates.mockRestore(); f.close(); }
  }, 10_000);

  for (const automatic of [false, true]) for (const refused of [false, true]) it(`waits for delayed Windows startup status during ${automatic ? "automatic update" : "initial setup"} (${refused ? "scheduler failure" : "sign-in"})`, async () => {
    const f = windowsSetup(!automatic);
    if (!automatic) f.manager["machines"].delete("windows"); else f.runtime.machine.state = "error";
    let elapsed = 0;
    const result = refused ? "Task registration denied" : "Waiting for Windows sign-in on this PC.", action = refused ? "windows_start_failed" : "windows_login";
    const sleep = spyOn(Bun, "sleep").mockImplementation(async (ms) => { elapsed += Number(ms); });
    const notice = spyOn(windowsHost, "startupNotice").mockImplementation(async () => elapsed >= 30_000 ? result : null);
    try {
      const job = automatic ? f.manager.updateBridge("windows", true) : f.manager.setup({ destination: "pc" });
      if (!automatic) { await within(f.approval.promise); f.manager.action(job.id, { action: "approve" }); }
      const state = f.manager["jobs"].get(job.id)!;
      await within(Promise.race([f.waiting.promise, state.finished]));
      expect([job.action_required, elapsed >= 30_000]).toEqual([action, true]);
      if (automatic) {
        expect(f.runtime.machine).toMatchObject({ state: refused ? "error" : "reconnecting", action_required: action, error: result });
        expect(f.runtime.retry !== undefined).toBe(!refused);
      } else expect(job.phase).toBe("starting");
    } finally { sleep.mockRestore(); notice.mockRestore(); f.close(); }
  });

  for (const headless of [false, true]) it(`restores saved Windows retries when ${headless ? "headless startup fails" : "SSH drops during sign-in waiting"}`, async () => {
    const f = windowsSetup();
    if (!headless) f.runtime.machine.state = "disconnected";
    const failure = headless ? "Headless launch failed" : "SSH connection ended";
    try {
      const job = f.manager.setup({ destination: "pc", machine_id: "windows" });
      await within(f.approval.promise); f.manager.action(job.id, { action: "approve" }); await within(f.waiting.promise);
      const failed = headless ? spyOn(windowsHost, "start").mockRejectedValue(new Error(failure)) : spyOn(windowsHost, "descriptors").mockRejectedValue(new Error(failure));
      try {
        if (headless) f.manager.action(job.id, { action: "start_headless" });
        f.resume.resolve(); await f.manager["jobs"].get(job.id)?.finished;
        expect([job.phase, f.runtime.retry !== undefined]).toEqual(["failed", true]);
        expect(f.runtime.machine).toMatchObject({ state: "reconnecting", error: failure, action_required: null });
      } finally { failed.mockRestore(); }
    } finally { f.close(); }
  });

  for (const automatic of [false, true]) it(`stops retrying scheduler failures during ${automatic ? "automatic update" : "background reconnection"}`, async () => {
    const orig = windowsHost.startupNotice, f = windowsSetup(!automatic), failure = "Task registration denied (0x80070005)";
    windowsHost.startupNotice = orig;
    const reader = spyOn(SshConnection.prototype, "runPowerShell").mockResolvedValue(`interactive_failed: ${failure}`);
    try {
      if (automatic) { const job = f.manager.updateBridge("windows", true); await f.manager["jobs"].get(job.id)?.finished; expect(job.action_required).toBe("windows_start_failed"); }
      else await f.manager["reconnect"](f.runtime);
      expect(f.runtime.machine).toMatchObject({ state: "error", action_required: "windows_start_failed", error: failure });
      expect(f.runtime.retry).toBeUndefined();
    } finally { reader.mockRestore(); f.close(); }
  });

  it("offers one-time headless consent when the Windows scheduler refuses startup", async () => {
    const orig = windowsHost.startupNotice, f = windowsSetup(), schedulerError = "Task registration denied (0x80070005)";
    const statusReader = spyOn(SshConnection.prototype, "runPowerShell").mockResolvedValue(`interactive_failed: ${schedulerError}`);
    windowsHost.startupNotice = orig;
    const forced = Promise.withResolvers<void>(), starts: boolean[] = [];
    const start = spyOn(windowsHost, "start").mockImplementation(async (_ssh, opts) => { starts.push(opts.headless === true); if (opts.headless) { forced.resolve(); throw new Error("fixture stops after consent is consumed"); } });
    try {
      const job = f.manager.setup({ destination: "pc", machine_id: "windows" });
      await within(f.approval.promise); f.manager.action(job.id, { action: "approve" });
      await within(f.waiting.promise, "scheduler failure did not offer startup choices");
      expect([job.step, job.action_required]).toEqual([schedulerError, "windows_start_failed"]);
      f.manager.action(job.id, { action: "start_headless" }); f.resume.resolve();
      await within(forced.promise); await f.manager["jobs"].get(job.id)?.finished;
      expect([starts, f.manager["jobs"].get(job.id)?.headlessStart]).toEqual([[false, true], false]);
    } finally { start.mockRestore(); statusReader.mockRestore(); f.close(); }
  }, 10_000);
});

describe("SSH output during setup", () => {
  const cleanups: (() => void)[] = [], temps = tempTracker();
  afterEach(() => { while (cleanups.length) cleanups.pop()!(); temps.cleanup(); });

  it("shows what ssh printed while waiting, drops on cancel, and trims control characters", async () => {
    const root = temps.make("herdr-ssh-output-"), bin = join(root, "bin");
    Bun.spawnSync(["mkdir", bin]);
    writeFileSync(join(bin, "ssh"), '#!/bin/sh\necho "To authenticate, visit: https://login.tailscale.com/a/check123" >&2\nexec sleep 30\n');
    chmodSync(join(bin, "ssh"), 0o755);
    const prevPath = process.env["PATH"];
    process.env["PATH"] = `${bin}:${prevPath}`;
    const manager = new MachineManager(join(root, "state"), {} as PushService, new CompletionTracker(null));
    cleanups.push(() => { manager.stop(); process.env["PATH"] = prevPath; });
    const started = manager.setup({ destination: "check-pc" });
    expect(started.ssh_output).toBeNull();
    let job: SetupJob | undefined;
    for (let i = 0; i < 100 && !job?.ssh_output; i++) { job = manager.job(started.id); if (!job?.ssh_output) await Bun.sleep(50); }
    expect([job?.phase, job?.ssh_output]).toEqual(["connecting", "To authenticate, visit: https://login.tailscale.com/a/check123"]);
    const res = await handleMachineRequest(new Request(`http://localhost:7317/api/machines/setup/${started.id}`, { headers: { origin: "http://localhost:7317" } }), manager);
    expect([res.status, await res.json()]).toEqual([200, expect.objectContaining({ phase: "connecting", ssh_output: "To authenticate, visit: https://login.tailscale.com/a/check123" })]);
    manager.action(started.id, { action: "cancel" });
    expect(manager.job(started.id)).toMatchObject({ phase: "cancelled", ssh_output: null });

    const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
    expect([recentSshOutput(lines).split("\n"), recentSshOutput("\x1b[31mred\x1b[0m\r\n\n  \nspinner\rdone\x07\n"), recentSshOutput("x".repeat(5000)).length, recentSshOutput("")])
      .toEqual([["line 12", "line 13", "line 14", "line 15", "line 16", "line 17", "line 18", "line 19"], "red\nspinner\ndone", 2048, ""]);
  });
});

describe("first connect version mismatch and unreachable bridge updates", () => {
  const id = "0b9d6a52-7a5e-4f8e-9a51-2f3c4d5e6f70", socket = "/home/u/.config/herdr/herdr.sock";
  const baseDesc = { pid: 4242, port: 29431, token: "a".repeat(64), socket_path: socket, bridge_protocol: BRIDGE_PROTOCOL, bundle_version: "0", managed_remote: true };
  const savedList = JSON.stringify([{ id, name: "macbook", enabled: false, target: { destination: "macbook" }, snapshot: null }]);
  const real = { start: SshConnection.prototype.start, run: SshConnection.prototype.run, close: SshConnection.prototype.close, connected: SshConnection.prototype.connected };
  afterEach(() => { Object.assign(SshConnection.prototype, real); });

  const stubSshRun = (desc: object, failRun = false) => {
    SshConnection.prototype.run = (async (script: string) => {
      if (script.includes("uname")) return `Linux\nx86_64\n/home/u\n/home/u/.config\n\n${JSON.stringify(desc)}\n`;
      if (script.includes("socket=")) return socket;
      if (script.includes("kill -0")) { if (failRun) throw new Error("Connection to macbook closed by remote host."); return "live"; }
      throw new Error("Unexpected remote mutation");
    }) as typeof real.run;
    SshConnection.prototype.close = () => {};
  };

  it("reports version mismatch on stale bridge and newer independently managed server", async () => {
    const runSetup = async (desc: object, destination: string, check: (m: MachineManager, job: SetupJob) => Promise<void> | void) => {
      SshConnection.prototype.start = async () => {};
      stubSshRun(desc);
      await withTempDir("herdr-bridge-ver-", async (dir) => {
        const manager = new MachineManager(dir, {} as PushService, new CompletionTracker(null));
        try {
          const started = manager.setup({ destination });
          for (let i = 0; i < 100 && !["failed", "connected"].includes(manager.job(started.id)?.phase ?? ""); i += 1) await Bun.sleep(25);
          await check(manager, manager.job(started.id)!);
        } finally { manager.stop(); }
      });
    };
    await runSetup({ ...baseDesc, bridge_protocol: 1 }, "stale-pc", async (manager, job) => {
      expect([job.phase, job.error?.includes("different version"), job.action_required, manager.list().map((m) => m.kind)]).toEqual(["failed", true, "update_bridge", ["local"]]);
      const res = await handleMachineRequest(new Request(`http://localhost:7317/api/machines/setup/${job.id}`, { headers: { origin: "http://localhost:7317" } }), manager);
      expect([res.status, await res.json()]).toEqual([200, expect.objectContaining({ phase: "failed", action_required: "update_bridge" })]);
    });
    const newer = String(Number(REMOTE_BUNDLE_VERSION) + 1);
    await runSetup({ ...baseDesc, bundle_version: newer, managed_remote: false }, "independent-pc", (_m, job) => {
      expect(job).toMatchObject({ phase: "failed", action_required: "setup" });
      expect([job.error?.includes("independently managed"), job.error?.includes(`(v${newer})`), job.error?.includes("Update this app"), job.error?.includes("its own Settings")]).toEqual([true, true, true, false]);
    });
  });

  it.each([
    ["SSH cannot reach PC", { start: async () => { throw new Error("ssh: connect to host macbook port 22: Operation timed out"); } }, "reconnecting", null, "Operation timed out"],
    ["PC drops mid-update", { start: async () => {}, connected: false, failRun: true }, "reconnecting", null, null],
    ["SSH warns unreadable key then times out", { start: async () => { throw new Error("Warning: Identity file /home/u/.ssh/id_work not accessible: Permission denied.\r\nssh: connect to host macbook port 22: Connection timed out"); } }, "reconnecting", null, null],
    ["PC refuses saved key", { start: async () => { throw new Error("u@macbook: Permission denied (publickey)."); } }, "error", "update_bridge", null],
    ["update fails while PC answers", { start: async () => {}, connected: true, failRun: true }, "error", "update_bridge", null],
  ] as const)("bridge update failure classification: %s", async (_name, opts, state, action_required, errorSub) => {
    await withTempDir("herdr-offline-update-", async (dir) => {
      writeFileSync(join(dir, "machines.json"), savedList);
      SshConnection.prototype.start = opts.start;
      SshConnection.prototype.connected = () => ("connected" in opts ? opts.connected : true);
      stubSshRun(baseDesc, "failRun" in opts ? opts.failRun : false);
      const manager = offlineManager(dir);
      (manager as unknown as { machines: Map<string, { machine: { enabled: boolean } }> }).machines.get(id)!.machine.enabled = true;
      try {
        const started = manager.updateBridge(id);
        for (let i = 0; i < 100 && manager.job(started.id)?.phase !== "failed"; i += 1) await Bun.sleep(25);
        const machine = manager.list().find((m) => m.id === id)!;
        expect([manager.job(started.id)!.phase, machine.state, machine.action_required]).toEqual(["failed", state, action_required]);
        if (errorSub) expect(machine.error).toContain(errorSub);
      } finally { manager.stop(); }
    });
  });

  it("counts killed SSH master as gone and preserves cancel flag against automatic updates", async () => {
    await withTempDir("herdr-killed-master-", async (dir) => {
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        const ssh = new SshConnection({ destination: "macbook" }, dir), master = Bun.spawn(["sleep", "30"]);
        (ssh as unknown as { master: typeof master }).master = master;
        expect(ssh.connected()).toBe(true);
        master.kill(signal); await master.exited;
        expect(ssh.connected()).toBe(false);
        real.close.call(ssh);
      }
    });
    await withTempDir("herdr-cancel-flag-", async (dir) => {
      writeFileSync(join(dir, "machines.json"), savedList);
      SshConnection.prototype.start = async () => { throw new Error("ssh: connect to host macbook port 22: Connection timed out"); };
      SshConnection.prototype.close = () => {};
      const manager = offlineManager(dir);
      type Internals = { machines: Map<string, { updateCancelled?: boolean; machine: { enabled: boolean; state: string; action_required: string | null } }>; jobs: Map<string, { finished: Promise<void> }>; autoChain: Promise<void>; queueAutoUpdate(id: string): void };
      const internals = manager as unknown as Internals, rt = internals.machines.get(id)!;
      Object.assign(rt.machine, { enabled: true, state: "error", action_required: "update_bridge" });
      try {
        rt.updateCancelled = true;
        internals.queueAutoUpdate(id); await internals.autoChain;
        expect(internals.jobs.size).toBe(0);
        await internals.jobs.get(manager.updateBridge(id, true).id)!.finished;
        expect(rt.updateCancelled).toBe(true);
        Object.assign(rt.machine, { state: "error", action_required: "update_bridge" });
        await internals.jobs.get(manager.updateBridge(id).id)!.finished;
        expect(rt.updateCancelled).toBe(false);
      } finally { manager.stop(); }
    });
  });

  it("reconnects after a cancelled update, and asks again only once the PC answers", () => withTempDir("herdr-cancelled-update-", async (dir) => {
    writeFileSync(join(dir, "machines.json"), savedList);
    let reachable = false;
    SshConnection.prototype.start = async () => { await Bun.sleep(100); if (!reachable) throw new Error("ssh: connect to host macbook port 22: Connection timed out"); };
    SshConnection.prototype.connected = () => true;
    stubSshRun(baseDesc);
    const manager = offlineManager(dir);
    const internals = manager as unknown as { machines: Map<string, { machine: { enabled: boolean; state: string; action_required: string | null; error: string | null } }>; jobs: Map<string, unknown> };
    Object.assign(internals.machines.get(id)!.machine, { enabled: true, state: "error", action_required: "update_bridge", error: "mux_client_request_session: read from master failed: Broken pipe" });
    const view = () => structuredClone(manager.list().find((m) => m.id === id)!);
    try {
      const started = manager.updateBridge(id);
      manager.action(started.id, { action: "cancel" });
      await (internals.jobs.get(started.id) as { finished: Promise<void> }).finished;
      expect([manager.job(started.id)!.phase, view().state, view().action_required]).toEqual(["cancelled", "reconnecting", null]);
      reachable = true;
      for (let i = 0; i < 120 && view().state !== "error"; i += 1) await Bun.sleep(25);
      expect(view()).toMatchObject({ state: "error", action_required: "update_bridge", updating: null });
      await Bun.sleep(50);
      expect(internals.jobs.size).toBe(1);
    } finally { manager.stop(); }
  }));

  it("tries a waiting PC again when a chat asks for it, at most once per interval", () => withTempDir("herdr-retry-now-", async (dir) => {
    writeFileSync(join(dir, "machines.json"), savedList);
    let starts = 0, clock = 0;
    SshConnection.prototype.start = async () => { starts += 1; throw new Error("ssh: connect to host macbook port 22: Network is unreachable"); };
    SshConnection.prototype.close = () => {};
    const manager = offlineManager(dir, { now: () => clock });
    type Waiting = { machine: { enabled: boolean; state: string }; attempts: number; retry?: unknown };
    const internals = manager as unknown as { machines: Map<string, Waiting>; retryLater(r: Waiting): void; jobs: Map<string, { finished: Promise<void> }> };
    const rt = internals.machines.get(id)!;
    rt.machine.enabled = true; rt.attempts = 6; internals.retryLater(rt);
    const ask = () => handleMachineRequest(new Request(`http://127.0.0.1/api/machines/${id}/pane/conversation?pane_id=w1%3Ap1`), manager);
    const waitingAgain = async () => { for (let i = 0; i < 100 && rt.retry === undefined; i += 1) await Promise.resolve(); expect(rt.retry).toBeDefined(); };
    try {
      expect([(await ask()).status, starts]).toEqual([503, 1]);
      await waitingAgain();
      expect([(await ask()).status, starts]).toEqual([503, 1]);
      clock += 5000;
      expect([(await ask()).status, starts]).toEqual([503, 2]);
      await waitingAgain();
      clock += 5000;
      await internals.jobs.get(manager.updateBridge(id).id)!.finished;
      expect([starts, rt.retry !== undefined, (await ask()).status, starts]).toEqual([3, true, 503, 3]);
      rt.machine.enabled = false; clock += 5000; await ask();
      expect(starts).toBe(3);
    } finally { manager.stop(); }
  }));
});

describe("terminal attach capability and host detection", () => {
  it("computes attach capability across herdr flags, PTY sidecar, and herdr-core", () => {
    expect([
      terminalAttachSupported({ direct_terminal_attach: false, live_handoff: true }),
      terminalAttachSupported({ direct_terminal_attach: true }),
      terminalAttachSupported({ live_handoff: true }),
      terminalAttachSupported(undefined),
    ]).toEqual([false, true, process.platform !== "win32", process.platform !== "win32"]);
    const declared = { version: "0.9.9", protocol: 22, terminal_attach: terminalAttachSupported({ direct_terminal_attach: true }) };
    const mirrored = { version: "0.9.9", protocol: 22, terminal_attach: false, terminal_mirror: true };
    const hc = { version: "0.1.14", protocol: 22, terminal_attach: true };
    expect([attachableIdentity(declared, false), attachableIdentity(declared, true), attachableIdentity(mirrored, true), attachableIdentity(mirrored, false), attachableIdentity(hc, false, true), attachableIdentity(hc, false, false)])
      .toEqual([mirrored, declared, mirrored, mirrored, hc, { ...hc, terminal_attach: false, terminal_mirror: true }]);
  });

  it("detects POSIX/Windows hosts, XDG/APPDATA paths, errors, CLIXML, bridge files, and PowerShell quoting", async () => {
    const winAns = "Windows\nAMD64\nC:\\Users\\u\nC:\\Users\\u\\AppData\\Roaming\nC:\\Users\\u\\AppData\\Local\nC:\\Users\\u\\AppData\\Local\\Programs\\Herdr\\bin\\herdr.exe\n";
    const pc = (shError: string | null, ps: string | Error): SshConnection => ({
      run: async (s: string) => { if (shError !== null) throw new Error(shError); return s.includes("uname") ? "Linux\nx86_64\n/home/u\n/home/u/.config\n/usr/bin/herdr\nbundle-ready\n" : "/home/u/.config/herdr/herdr.sock"; },
      runPowerShell: async (s: string) => { if (ps instanceof Error) throw ps; return s.includes("XDG_CONFIG_HOME") ? ps.replace("AppData\\Roaming\n", "AppData\\Roaming\n\n") : ps; },
    } as unknown as SshConnection);

    const posix = await detectHost(pc(null, new Error("never asked")));
    expect([posix.host.kind, posix.inspection]).toEqual(["posix", expect.objectContaining({ platform: "linux-x64", home: "/home/u", herdrPath: "/usr/bin/herdr", expectedSocket: "/home/u/.config/herdr/herdr.sock", bundleReady: true })]);
    for (const shError of ["'sh' is not recognized as an internal or external command,\r\noperable program or batch file.", "sh : The term 'sh' is not recognized as a name of a cmdlet, function, script file, or executable program."]) {
      const w = await detectHost(pc(shError, winAns), "qa");
      expect([w.host.kind, w.inspection]).toEqual(["windows", expect.objectContaining({ platform: "win32-x64", home: "C:\\Users\\u", herdrPath: "C:\\Users\\u\\AppData\\Local\\Programs\\Herdr\\bin\\herdr.exe", expectedSocket: "C:\\Users\\u\\AppData\\Roaming\\herdr\\sessions\\qa\\herdr.sock", runtimeDir: `C:\\Users\\u\\AppData\\Local\\herdr-web-ui\\remote-v${REMOTE_BUNDLE_VERSION}`, bundleReady: false })]);
    }
    const scripts: string[] = [];
    const xdgSsh = (xdg: string) => ({
      run: async () => { throw new Error("'sh' is not recognized as an internal or external command"); },
      runPowerShell: async (s: string) => { scripts.push(s); return s.includes("XDG_CONFIG_HOME") ? `Windows\nAMD64\nC:\\Users\\u\nC:\\Users\\u\\AppData\\Roaming\n${xdg}\nC:\\Users\\u\\AppData\\Local\nC:\\Users\\u\\AppData\\Local\\Programs\\Herdr\\bin\\herdr.exe\n` : winAns; },
    } as unknown as SshConnection);
    expect((await detectHost(xdgSsh("C:\\Temp\\xdg"), "qa")).inspection.expectedSocket).toBe("C:\\Temp\\xdg\\herdr\\sessions\\qa\\herdr.sock");
    expect(scripts.some((s) => s.includes("$env:XDG_CONFIG_HOME"))).toBe(true);
    const blankXdg = (await detectHost(xdgSsh(""), "qa")).inspection;
    expect([blankXdg.expectedSocket, blankXdg.herdrPath]).toEqual(["C:\\Users\\u\\AppData\\Roaming\\herdr\\sessions\\qa\\herdr.sock", "C:\\Users\\u\\AppData\\Local\\Programs\\Herdr\\bin\\herdr.exe"]);
    await expect(detectHost(pc("sh: not found", winAns.replace("AMD64", "ARM64")))).rejects.toThrow(UNSUPPORTED_HOST);
    await expect(detectHost(pc("ssh: connect to host pc port 22: Connection refused", new Error("Connection refused")))).rejects.toThrow("connect to host pc port 22");

    const stderr = '#< CLIXML\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><Obj S="progress" RefId="0"><MS><PR N="Record"><AV>처음 사용하기 위해 모듈을 준비하는 중입니다.</AV></PR></MS></Obj><S S="Error">Another installation is in progress; retry shortly_x000D__x000A_</S><S S="Error">At line:4 char:1 &lt;x&gt;_x000D__x000A_</S></Objs>';
    expect([
      decodeClixml(stderr), decodeClixml('#< CLIXML\n<Objs><Obj S="progress"/></Objs>'),
      windowsBridgeFiles(), windowsBridgeFiles("web-qa"),
      psQuote("C:\\Users\\o'brien\\x"), psQuote("a\u2019; Write-Output injected; #"), psQuote("\u2018\u201A\u201B"),
    ]).toEqual([
      "Another installation is in progress; retry shortly\nAt line:4 char:1 <x>", "PowerShell failed",
      { log: "bridge.log", launcher: "start-bridge.cmd", status: "bridge.startup" },
      { log: "bridge-web-qa.log", launcher: "start-bridge-web-qa.cmd", status: "bridge-web-qa.startup" },
      "'C:\\Users\\o''brien\\x'", "'a\u2019\u2019; Write-Output injected; #'", "'\u2018\u2018\u201A\u201A\u201B\u201B'",
    ]);
    expect(() => psQuote("a\nb")).toThrow();
  });
});

describe("bridge verification failures", () => {
  const TOKEN = "a".repeat(64), GENERIC = (s: number) => `Bridge verification failed (${s}). Reconnect after checking the remote bridge.`;
  const socketBefore = process.env["HERDR_SOCKET"], stops: (() => void)[] = [], temps = tempTracker();
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
    temps.cleanup();
    if (socketBefore === undefined) delete process.env["HERDR_SOCKET"]; else process.env["HERDR_SOCKET"] = socketBefore;
  });
  const temp = () => temps.make("herdr-bridge-verify-");
  const bridge = (sock: string) => { process.env["HERDR_SOCKET"] = sock; const s = createServer({ port: 0, hostname: "127.0.0.1", token: TOKEN, stateDir: temp(), machines: false, registerBridge: false, tailscaleOwner: null }); stops.push(() => s.stop()); return s.port!; };
  const answering = (status: number, body: string) => { const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(body, { status }) }); stops.push(() => s.stop(true)); return s.port!; };
  const sized = (status: number, value: unknown, total: number) => {
    let cancelled: Promise<void> = new Promise(() => {});
    const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => { const b = padded(value, total); cancelled = b.cancelled; return new Response(b.stream, { status }); } });
    stops.push(() => s.stop(true));
    return { port: s.port!, get cancelled() { return cancelled; } };
  };
  const forwardTo = (local: number, remote: number) => {
    const r = Bun.serve({ port: local, hostname: "127.0.0.1", fetch: (req) => fetch(`http://127.0.0.1:${remote}${new URL(req.url).pathname}`, { headers: req.headers }) });
    stops.push(() => r.stop(true));
  };
  async function verifyVia(ssh: SshConnection, descriptor: BridgeDescriptor, sock: string) {
    const manager = new MachineManager(temp(), {} as PushService, {} as CompletionTracker);
    stops.push(() => manager.stop());
    const verify = (manager as unknown as { verify(ssh: SshConnection, d: BridgeDescriptor, s: string): Promise<unknown> }).verify.bind(manager);
    return verify(ssh, descriptor, sock).then(() => "verified", (e: Error) => e.message);
  }
  const told = (port: number, sock = "/home/u/.config/herdr/herdr.sock") =>
    verifyVia({ forward: async (l: number, r: number) => forwardTo(l, r) } as unknown as SshConnection, { port, token: TOKEN, pid: process.pid, socket_path: sock, bridge_protocol: 0, bundle_version: "" }, sock);
  async function unanswered(fields: Record<string, unknown>) {
    const forwards: unknown[][] = [];
    const msg = await verifyVia({ forward: async (...args: unknown[]) => { forwards.push(args.slice(1)); } } as unknown as SshConnection, { port: 18472, token: TOKEN, pid: process.pid, socket_path: "/s", bridge_protocol: 0, bundle_version: "", ...fields } as BridgeDescriptor, "/s");
    return { told: msg, forwards };
  }

  const entryLines = readFileSync(new URL("./remote-entry.ts", import.meta.url), "utf8").split("\n");
  const socketSetup = ["const herdrConfig =", "const session =", 'process.env["HERDR_SOCKET"] ='].map((p) => { const l = entryLines.find((x) => x.startsWith(p)); if (!l) throw new Error("remote-entry socket setup was not found"); return l; }).join("\n");
  const bridgeSocket = new Function("windows", "process", "join", "homedir", `${socketSetup}\nreturn process.env["HERDR_SOCKET"];`);

  it("matches inspected Windows XDG sockets to bridges and rejects non-drive-absolute roots", async () => {
    for (const root of ["C:\\Temp\\xdg\\", "C:\\", "C:/Temp/xdg", "C:\\Temp\\xdg\\..\\config"]) {
      for (const session of ["qa", undefined]) {
        const env = { XDG_CONFIG_HOME: root, APPDATA: "C:\\Users\\u\\AppData\\Roaming", HERDR_REMOTE_SESSION: session };
        const sock = String(bridgeSocket(true, { env }, win32.join, () => "C:\\Users\\u"));
        const identity = { pid: process.pid, managed_remote: true, bridge_protocol: BRIDGE_PROTOCOL, bundle_version: REMOTE_BUNDLE_VERSION, socket_path: sock, socket_id: "1:2", herdr: { protocol: 22 } };
        const descriptor = { ...identity, port: answering(200, JSON.stringify(identity)), token: TOKEN };
        const ssh = {
          run: async () => { throw new Error("'sh' is not recognized as an internal or external command"); },
          runPowerShell: async (s: string) => s.includes("PROCESSOR_ARCHITECTURE") ? `Windows\nAMD64\nC:\\Users\\u\n${env.APPDATA}\n${root}\nC:\\Users\\u\\AppData\\Local\nC:\\Programs\\herdr.exe\n${JSON.stringify(descriptor)}\n` : s.includes("--version") ? "herdr 0.9.3" : s.includes("Get-Process") ? "live" : (() => { throw new Error("Unexpected remote mutation"); })(),
          forward: async (l: number, r: number) => forwardTo(l, r),
        } as unknown as SshConnection;
        expect((await detectHost(ssh, session)).inspection.expectedSocket).toBe(sock);
        const manager = new MachineManager(temp(), {} as PushService, {} as CompletionTracker);
        stops.push(() => manager.stop());
        const runtime = { generation: 0, ssh, machine: { target: { destination: "pc", session } }, endpoint: undefined };
        await (manager as unknown as { prepare(r: unknown): Promise<void> }).prepare(runtime);
        expect(runtime.endpoint).toMatchObject({ token: TOKEN });
      }
    }
    for (const root of ["relative\\xdg", "C:xdg", "/Temp/xdg"]) {
      const ssh = { run: async () => { throw new Error("'sh' is not recognized as an internal or external command"); }, runPowerShell: async () => `Windows\nAMD64\nC:\\Users\\u\nC:\\Users\\u\\AppData\\Roaming\n${root}\nC:\\Users\\u\\AppData\\Local\nC:\\Programs\\herdr.exe\n` } as unknown as SshConnection;
      await expect(windowsHost.inspect(ssh)).rejects.toThrow("XDG_CONFIG_HOME");
    }
  });

  it("classifies missing/dead sockets, bounds errors and identities without leaking secrets, and handles timeouts/loopback", async () => {
    const dir = temp(), missingSock = join(dir, "herdr.sock"), port = bridge(missingSock);
    const res = await fetch(`http://127.0.0.1:${port}/api/bridge`, { headers: { authorization: `Bearer ${TOKEN}` } });
    const body = await res.json() as { error: { code: string; message: string } };
    const missMsg = await told(port, missingSock);
    expect([res.status, body.error.code, body.error.message.includes(dir), missMsg.includes("herdr is not running"), missMsg.includes(dir)]).toEqual([404, "socket_missing", false, true, false]);

    const deadDir = temp(), deadSock = join(deadDir, "herdr.sock");
    writeFileSync(deadSock, "");
    const deadMsg = await told(bridge(deadSock), deadSock);
    expect([deadMsg.includes("herdr is not answering"), deadMsg.includes(deadDir)]).toEqual([true, false]);

    const oldMsg = await told(answering(500, JSON.stringify({ error: { code: "internal_error", message: "ENOENT: no such file or directory, stat '/home/u/.config/herdr/herdr.sock'" } })));
    expect([oldMsg.includes("herdr is not running"), oldMsg.includes("/home/u")]).toEqual([true, false]);

    const secret = { error: { code: "connect_failed", message: "fixture-secret-token http://127.0.0.1:1/private" } };
    expect(await told(sized(500, secret, 8 * 1024).port)).toContain("herdr is not answering");
    const overErr = sized(500, secret, 8 * 1024 + 32 * MiB);
    expect(await told(overErr.port)).toBe(GENERIC(500));
    await within(overErr.cancelled);

    const sock = "/home/u/.config/herdr/herdr.sock";
    const identity = { pid: process.pid, managed_remote: true, bridge_protocol: BRIDGE_PROTOCOL, bundle_version: REMOTE_BUNDLE_VERSION, socket_path: sock, socket_id: "1:2", herdr: { protocol: 22 } };
    expect(await told(sized(200, identity, 64 * 1024).port, sock)).toBe("verified");
    const overId = sized(200, identity, 64 * 1024 + 32 * MiB);
    expect(await told(overId.port, sock)).toBe(new RemoteResponseTooLarge().message);
    await within(overId.cancelled);
    const malformed = await told(answering(200, `{"token":"fixture-secret-token","socket_path":"${sock}"`), sock);
    expect([malformed, malformed.includes("fixture-secret")]).toEqual([new RemoteResponseInvalid().message, false]);

    expect([
      await told(answering(500, JSON.stringify({ error: { code: "internal_error", message: "EACCES: permission denied, stat '/home/u/x'" } }))),
      await told(answering(503, "<html>proxy</html>")),
      await told(answering(500, "null")),
      (await unanswered({})).told,
      (await unanswered({ managed_remote: true })).told,
      (await unanswered({ host: "203.0.113.99" })).forwards,
    ]).toEqual([
      GENERIC(500), GENERIC(503), GENERIC(500),
      "This PC's Ovis does not answer at 127.0.0.1:18472 through SSH. If it runs with HOST set to another address, update it or set HOST=127.0.0.1 there, restart it, then add the PC again.",
      "The bridge on this PC does not answer at 127.0.0.1:18472 through SSH. Reconnect after checking the remote bridge.",
      [[18472]],
    ]);

    const timedOut = spyOn(globalThis, "fetch").mockRejectedValue(new DOMException("The operation timed out.", "TimeoutError"));
    try { expect((await unanswered({})).told).toBe("This PC's Ovis did not answer at 127.0.0.1:18472 through SSH within 15 seconds. Reconnect after checking that it runs."); } finally { timedOut.mockRestore(); }

    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const short = spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout(200));
    try {
      const msg = await verifyVia({ forward: async (local: number) => {
        const stalled = Bun.listen({ hostname: "127.0.0.1", port: local, socket: { data(s) { s.write('HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 1000\r\n\r\n{"pid"'); } } });
        stops.push(() => stalled.stop(true));
      } } as unknown as SshConnection, { port: 18472, token: TOKEN, pid: process.pid, socket_path: "/s", bridge_protocol: 0, bundle_version: "" } as BridgeDescriptor, "/s");
      expect(msg).toBe("This PC's Ovis did not answer at 127.0.0.1:18472 through SSH within 15 seconds. Reconnect after checking that it runs.");
    } finally { short.mockRestore(); }
  });
});

describe("saved PCs, Windows stale startup retry, and remote refresh coalescing", () => {
  const temps = tempTracker();
  afterEach(() => temps.cleanup());

  it("sets aside NUL-corrupted state files, rewrites deleted/replaced lists, and refuses non-array JSON", () => {
    const dir = temps.make("herdr-machines-state-"), zeros = Buffer.alloc(353);
    writeFileSync(join(dir, "machines.json"), zeros);
    const error = spyOn(console, "error").mockImplementation(() => {});
    let manager: MachineManager | undefined;
    try {
      manager = offlineManager(dir);
      const aside = readdirSync(dir).filter((n) => n.startsWith("machines.json.corrupt-"));
      expect([aside.length, aside[0]!.includes(":"), readFileSync(join(dir, aside[0]!)), existsSync(join(dir, "machines.json")), manager.list().map((m) => m.kind), manager.settings(), String(error.mock.calls[0]?.[0]).includes(aside[0]!)])
        .toEqual([1, false, zeros, false, ["local"], { auto_update_bridges: true, set_aside: aside }, true]);
      (manager as unknown as { persist(): void }).persist();
      expect(JSON.parse(readFileSync(join(dir, "machines.json"), "utf8"))).toEqual([]);
    } finally { manager?.stop(); error.mockRestore(); }

    const dir2 = temps.make("herdr-machines-state-");
    writeFileSync(join(dir2, "herdr-profile-state.json"), Buffer.alloc(120));
    const err2 = spyOn(console, "error").mockImplementation(() => {});
    let m2: MachineManager | undefined;
    try { m2 = offlineManager(dir2); expect(m2.settings().set_aside).toEqual([expect.stringMatching(/^herdr-profile-state\.json\.corrupt-/)]); } finally { m2?.stop(); err2.mockRestore(); }

    const dir3 = temps.make("herdr-machines-state-"), path = join(dir3, "machines.json");
    writeFileSync(path, JSON.stringify([{ id: "11111111-1111-1111-1111-111111111111", name: "Saved PC", target: { destination: "BuildBox" }, enabled: false, snapshot: null }]));
    const m3 = offlineManager(dir3);
    try {
      const persist = () => (m3 as unknown as { persist(): void }).persist();
      persist();
      const saved = readFileSync(path, "utf8");
      rmSync(path); persist(); expect(readFileSync(path, "utf8")).toBe(saved);
      writeFileSync(path, "[]"); persist(); expect(readFileSync(path, "utf8")).toBe(saved);
      writeFileSync(path, saved.replace("Saved PC", "Other PC")); persist(); expect(readFileSync(path, "utf8")).toBe(saved);
    } finally { m3.stop(); }

    const dir4 = temps.make("herdr-machines-state-");
    writeFileSync(join(dir4, "machines.json"), "{}");
    expect(() => offlineManager(dir4)).toThrow("Invalid machines.json");
    expect([readFileSync(join(dir4, "machines.json"), "utf8"), readdirSync(dir4).filter((n) => n.includes("corrupt"))]).toEqual(["{}", []]);
  });

  it("ignores stale Windows startup status on retry after scheduler failure", () => withTempDir("herdr-windows-stale-status-", async (dir) => {
    const manager = offlineManager(dir), socket = "C:\\socket";
    const runtime = manager["runtime"]({ id: "windows", name: "pc", kind: "ssh", enabled: true, state: "error", action_required: "windows_start_failed", target: { destination: "pc" }, snapshot: null, error: "Task registration denied" });
    manager["machines"].set("windows", runtime);
    const job = { public: { id: "review", machine_id: "windows", target: { destination: "pc" }, phase: "starting", step: "Starting", challenge: null, installations: [], error: null, ssh_output: null } as SetupJob, abort: new AbortController(), timer: setTimeout(() => {}, 600_000), update: false, auto: false, stageStartedAt: Date.now(), finished: Promise.resolve() };
    job.timer.unref();
    manager["jobs"].set(job.public.id, job);
    manager["wait"] = async () => "approved";
    const descriptor = { pid: 4242, port: 7317, token: "a".repeat(64), socket_path: socket, bridge_protocol: BRIDGE_PROTOCOL, bundle_version: REMOTE_BUNDLE_VERSION, managed_remote: true };
    let status: string | null = "interactive_failed: Task registration denied", launched = false, registered = false, pauses = 0;
    runtime.ssh = {
      run: async () => { throw new Error("Windows has no sh"); },
      runPowerShell: async (s: string) => {
        if (s.includes("Win32_Process")) { if (s.includes(`Remove-Item -LiteralPath "$dir\\${windowsBridgeFiles().status}"`)) status = null; launched = true; return ""; }
        if (s.includes("-Filter *.json")) return registered ? JSON.stringify(descriptor) : "";
        if (s.includes("ReadAllText($status)")) return status ?? "";
        throw new Error("Unexpected remote script");
      },
      close() {},
    } as never;
    const mocks = [
      spyOn(windowsHost, "inspect").mockResolvedValue({ platform: "win32-x64", home: "C:\\Users\\u", herdrPath: "C:\\herdr.exe", expectedSocket: socket, bundleReady: true, bundleOlder: false, descriptors: [], runtimeDir: "C:\\runtime", registryDir: "C:\\registry" }),
      spyOn(windowsHost, "herdrVersion").mockResolvedValue("herdr 0.9.5"),
      spyOn(manager as never, "verify").mockResolvedValue({ endpoint: { url: "http://fixture", token: "fixture" }, identity: { ...descriptor, socket_id: "fixture-socket", herdr: { version: "0.9.5", protocol: 22 } } } as never),
      spyOn(Bun, "sleep").mockImplementation(async () => { if (launched) { status = null; registered = true; } }),
    ];
    manager["pause"] = async () => { if (++pauses >= 3) job.abort.abort(); };
    try {
      const outcome = await manager["prepare"](runtime, job).then(() => "connected", (e: Error) => e.message);
      expect([outcome, job.public.action_required !== "windows_start_failed"]).toEqual(["connected", true]);
    } finally { manager.stop(); clearTimeout(job.timer); for (const m of mocks) m.mockRestore(); }
  }));

  it("coalesces remote refresh when status frames outdate two reads and publishes on the timer", () => withTempDir("herdr-refresh-coalesce-", async (dir) => {
    const seeded = Promise.withResolvers<void>();
    const manager = new MachineManager(dir, { seed() { seeded.resolve(); } } as unknown as PushService, new CompletionTracker(null), offline);
    const runtime = manager["runtime"]({ id: "hc-lab", name: "lab", kind: "hc", enabled: true, state: "connected", snapshot: null, error: null });
    runtime.hc = { id: "lab", name: "lab" };
    runtime.endpoint = { url: "http://127.0.0.1:18999", token: "fixture" };
    const snap = { version: "0.1.21", protocol: 22, workspaces: [], tabs: [], panes: [], layouts: [], agents: [], focused_workspace_id: null, focused_tab_id: null, focused_pane_id: null };
    let sessionFetches = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/health")) return new Response(JSON.stringify({ herdr: { version: "0.1.21", protocol: 22 } }), { status: 200 });
      if (url.endsWith("/api/session")) { if (++sessionFetches <= 2) runtime.snapshotRevision += 1; return new Response(JSON.stringify({ snapshot: snap }), { status: 200 }); }
      throw new Error(`unexpected fetch: ${url}`);
    }) as typeof fetch;
    try {
      await manager["refresh"](runtime);
      expect([sessionFetches, runtime.machine.snapshot, runtime.refreshTimer !== undefined]).toEqual([2, null, true]);
      const late = Promise.withResolvers<never>(), deadline = setTimeout(() => late.reject(new Error("the timer's refresh published nothing")), 10_000);
      await Promise.race([seeded.promise, late.promise]).finally(() => clearTimeout(deadline));
      expect([sessionFetches, runtime.machine.snapshot !== null]).toEqual([3, true]);
    } finally { globalThis.fetch = realFetch; manager.stop(); }
  }));
});
