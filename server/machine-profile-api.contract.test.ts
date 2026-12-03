import { afterEach, expect, spyOn } from "bun:test";
import { chmodSync, mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { files, read, stripComments } from "../scripts/source-scan.ts";
import { FakeAccountService } from "../shared/account-service-fake.ts";
import { unmanagedUpdateStatus } from "../shared/update.ts";
import { createServer } from "./index.ts";
import * as herdr from "./herdr/client.ts";
import { HerdrError, herdrRpc, paneRead } from "./herdr/client.ts";
import { cleanup, cookieRow, headers, herdrConfig, it, launch, owner, root, scratch, state, token } from "./machine-profile.test-helpers.ts";
import { RelayService } from "./relay/service.ts";
import { bounded, deferred } from "./relay/test-helpers.ts";
import { connectUpdater } from "./update-api.ts";

afterEach(async () => { await Promise.all(cleanup.splice(0).reverse().map((close) => close())); });

const upgrade = { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" };
const unsafeSocket = expect.stringMatching(/^The selected herdr socket cannot be used safely by this account/);
const NO_REMOTE = { HERDR_REMOTE_SOCKET: "", HERDR_REMOTE_SESSION: "" } as const;
const NOT_RUNNING = "herdr is not running for the selected session";
const sessionSock = (config: string, name = "a") => join(config, "herdr", "sessions", name, "herdr.sock");
const healthJson = <T = Record<string, unknown>>(dir: string) => owner(dir, "/api/health", { headers }).then((r) => r.json() as Promise<T>);
const errorCode = async (response: Response) => (await response.json() as { error?: { code?: string } }).error?.code;

function unixHerdr(socket: string, handler: (req: { id: string; method: string; params: Record<string, unknown> }, before: number) => { result?: unknown; error?: { code: string; message: string }; close?: true }) {
  mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
  let connections = 0, calls = 0;
  const asked = new Map<string, number>();
  const listener = Bun.listen<{ line: string }>({ unix: socket, socket: {
    open(c) { connections++; c.data = { line: "" }; },
    data(c, chunk) {
      c.data.line += chunk.toString();
      if (!c.data.line.includes("\n")) return;
      const req = JSON.parse(c.data.line) as { id: string; method: string; params: Record<string, unknown> };
      const before = asked.get(req.method) ?? 0; asked.set(req.method, before + 1);
      const reply = handler(req, before);
      if (reply.close) { c.end(); return; }
      if (reply.error && req.method !== "events.subscribe" && req.method !== "pane.process_info") calls++;
      c.write(`${JSON.stringify(reply.error ? { id: req.id, error: reply.error } : { id: req.id, result: reply.result })}\n`);
      c.end();
    },
  } });
  cleanup.push(() => listener.stop(true));
  return { connections: () => connections, calls: () => calls };
}

const fakeHerdr = (socket: string, refuse?: { method: string; message: string } | { method: string; close: true }) =>
  unixHerdr(socket, ({ method }) => method === refuse?.method ? ("close" in refuse ? { close: true } : { error: { code: "server_error", message: refuse.message } }) : { result: { version: "fixture", protocol: 22 } });

const refusingHerdr = (socket: string, refusal: { code: string; message: string }, answers: Record<string, (p: Record<string, unknown>, b: number) => unknown> = {}) =>
  unixHerdr(socket, ({ method, params }, before) => {
    const result = method === "ping" ? { version: "fixture", protocol: 22 } : answers[method]?.(params, before);
    return result === undefined ? { error: refusal } : { result };
  });

async function launchReady(dir: string, env: Record<string, string | undefined> = {}) {
  const server = launch(dir, env);
  return { server, base: await bounded(server.ready, 20_000) };
}
async function launchSession(env: Record<string, string | undefined> = {}, config = herdrConfig()) {
  const dir = state();
  const launched = await launchReady(dir, { XDG_CONFIG_HOME: config, HERDR_REMOTE_SOCKET: "", HERDR_REMOTE_SESSION: "a", ...env });
  return { dir, config, socket: sessionSock(config), ...launched };
}

function openHome() {
  const home = herdrConfig(); chmodSync(home, 0o777); mkdirSync(join(home, ".config"), { mode: 0o700 });
  return { home, socket: join(home, ".config", "herdr", "sessions", "a", "herdr.sock") };
}

function pair(options: NonNullable<Parameters<typeof createServer>[0]>) {
  const stateDir = scratch();
  const profile = createServer({ profile: "machine", stateDir, port: 0, hostname: "127.0.0.1", sidecar: false, ...options });
  const ordinary = createServer({ stateDir: scratch(), port: 0, hostname: "127.0.0.1", sidecar: false, ...options });
  cleanup.push(() => profile.stop(), () => ordinary.stop());
  return { profile: profile.port, ordinary: ordinary.port, stateDir };
}

function profileServer(prepare: (stateDir: string) => void = () => {}) {
  const stateDir = scratch(); prepare(stateDir);
  const account = new FakeAccountService();
  const server = createServer({
    profile: "machine", stateDir, port: 0, hostname: "127.0.0.1", token, tailscaleOwner: null, sidecar: false,
    machineRefusal: () => "no engine in this test", relay: new RelayService({ stateDir, relay: "wss://relay.invalid" }),
    accountService: { url: "https://account.test", fetch: account.fetch },
  });
  cleanup.push(() => server.stop());
  return { stateDir, base: `http://127.0.0.1:${server.port}` };
}

it("names HERDR_SOCKET when the socket it gives cannot be used, and says which herdr it runs", async () => {
  const dir = state();
  const { server } = await launchReady(dir, { ...NO_REMOTE, HERDR_SOCKET: "relative/herdr.sock", OVIS_HERDR_BIN: "" });
  expect(server.output()).toMatch(/herdr binary: [^\n]+ \(from PATH\)\n/);
  expect(await healthJson(dir)).toMatchObject({ machine_profile: { runtime_down: true, reason: "HERDR_SOCKET must be an absolute path ending in /herdr.sock" } });
});

it.each([["does not exist yet", false], ["exists", true]] as const)("keeps authenticated health while the selected herdr is absent under this account's herdr folder that %s, and uses that herdr once it starts", async (_, made) => {
  const config = herdrConfig();
  if (made) mkdirSync(join(config, "herdr"), { mode: 0o700 });
  const { dir, socket } = await launchSession({}, config);
  const response = await owner(dir, "/api/health", { headers });
  expect([response.status, await response.json()]).toMatchObject([200, { ok: true, auth: { authenticated: true }, machine_profile: { engine: "herdr", runtime_down: true, reason: NOT_RUNNING } }]);
  const standIn = fakeHerdr(socket);
  expect(await healthJson(dir)).toMatchObject({ machine_profile: { runtime_down: false, reason: null }, herdr: { protocol: 22 } });
  expect(standIn.connections()).toBeGreaterThan(0);
});

it("refuses an absent HERDR_REMOTE_SOCKET in an open folder, and any symlinked socket appearing at the selected path", async () => {
  const open1 = scratch(); chmodSync(open1, 0o777);
  const socket1 = join(open1, "herdr.sock"), dir1 = state();
  await launchReady(dir1, { HERDR_REMOTE_SOCKET: socket1, XDG_CONFIG_HOME: undefined });
  const refusal = { machine_profile: { engine: "herdr", runtime_down: true, reason: unsafeSocket } };
  expect(await healthJson(dir1)).toMatchObject(refusal);
  const planted1 = fakeHerdr(socket1);
  expect(await healthJson(dir1)).toMatchObject(refusal);
  await (await owner(dir1, "/api/session", { headers })).text();
  expect(planted1.connections()).toBe(0);

  const { dir: dir2, socket: selected } = await launchSession();
  const open2 = scratch(); chmodSync(open2, 0o777);
  const planted2 = fakeHerdr(join(open2, "herdr.sock"));
  mkdirSync(dirname(selected), { recursive: true, mode: 0o700 });
  symlinkSync(join(open2, "herdr.sock"), selected);
  expect(await healthJson(dir2)).toMatchObject({ machine_profile: { runtime_down: true, reason: unsafeSocket } });
  await (await owner(dir2, "/api/session", { headers })).text();
  expect(planted2.connections()).toBe(0);
});

it("finds the one herdr session that starts after it, and still asks when two safe sessions run", async () => {
  const { dir, socket } = await launchSession({ ...NO_REMOTE, HERDR_SOCKET: undefined });
  expect(await healthJson(dir)).toMatchObject({ machine_profile: { runtime_down: true, reason: NOT_RUNNING } });
  fakeHerdr(socket);
  expect(await healthJson(dir)).toMatchObject({ machine_profile: { runtime_down: false, reason: null }, herdr: { protocol: 22 } });

  const config2 = herdrConfig();
  for (const name of ["a", "b"]) fakeHerdr(sessionSock(config2, name));
  const { dir: dir2 } = await launchSession({ ...NO_REMOTE, HERDR_SOCKET: undefined }, config2);
  expect(await healthJson(dir2)).toMatchObject({ machine_profile: { runtime_down: true, reason: "Several herdr sessions are running; select one with HERDR_REMOTE_SOCKET" } });
});

it.each(["absent", "running"])("refuses a named session whose herdr is %s under a HOME another account may write, and names that folder to its owner alone", async (mode) => {
  const { home, socket } = openHome();
  const planted = mode === "running" ? fakeHerdr(socket) : undefined;
  const dir = state();
  const { server, base } = await launchReady(dir, { HOME: home, XDG_CONFIG_HOME: undefined, HERDR_REMOTE_SOCKET: "", HERDR_REMOTE_SESSION: "a" });
  const health = await healthJson<{ machine_profile: { reason: string } }>(dir);
  const { reason } = health.machine_profile;
  expect(health).toMatchObject({ machine_profile: { runtime_down: true, reason: unsafeSocket } });
  expect(reason).toContain(`${home} `);
  expect(server.output()).toContain(`Machine engine: herdr (${reason})\n`);
  expect([server.errors().includes(home), await (await fetch(`${base}/api/health`, { headers })).text()]).toEqual([false, '{"ok":true}']);
  const stranger = await owner(dir, "/api/health", { headers: { ...headers, host: "evil.example" } });
  expect([stranger.status, (await stranger.text()).includes(home), planted?.connections() ?? 0]).toEqual([401, false, 0]);
});

it("refuses its pinned herdr when a folder becomes open, refuses unsafe walks until safe, and pins a safe session beside an unsafe one", async () => {
  const config = herdrConfig(), standIn = fakeHerdr(sessionSock(config));
  const { dir } = await launchSession({}, config);
  expect(await healthJson(dir)).toMatchObject({ machine_profile: { runtime_down: false, reason: null } });
  const used = standIn.connections();
  chmodSync(join(config, "herdr"), 0o777);
  const h1 = await healthJson<{ machine_profile: { reason: string } }>(dir);
  const { reason: r1 } = h1.machine_profile;
  expect(h1).toMatchObject({ machine_profile: { runtime_down: true, reason: unsafeSocket } });
  expect([r1.includes(join(config, "herdr")), standIn.connections()]).toEqual([true, used]);

  const { home: home2, socket: sock2 } = openHome(), unsafe2 = fakeHerdr(sock2), dir2 = state();
  const { server } = await launchReady(dir2, { HOME: home2, XDG_CONFIG_HOME: undefined, ...NO_REMOTE, HERDR_SOCKET: undefined });
  expect(unsafe2.connections()).toBe(0);
  const h2 = await healthJson<{ machine_profile: { reason: string } }>(dir2);
  const { reason: r2 } = h2.machine_profile;
  expect(h2).toMatchObject({ machine_profile: { runtime_down: true, reason: unsafeSocket } });
  expect(r2).toContain(`${home2} `);
  expect(server.output()).toContain(`Machine engine: herdr (${r2})\n`);
  expect([server.errors().includes(home2), unsafe2.connections()]).toEqual([false, 0]);
  chmodSync(home2, 0o700);
  expect(await healthJson(dir2)).toMatchObject({ machine_profile: { runtime_down: false, reason: null }, herdr: { protocol: 22 } });

  const { home: home3, socket: sock3 } = openHome(), unsafe3 = fakeHerdr(sock3), config3 = herdrConfig();
  fakeHerdr(sessionSock(config3, "b"));
  const { dir: dir3 } = await launchSession({ HOME: home3, ...NO_REMOTE, HERDR_SOCKET: undefined }, config3);
  expect(await healthJson(dir3)).toMatchObject({ machine_profile: { runtime_down: false, reason: null }, herdr: { protocol: 22 } });
  expect(unsafe3.connections()).toBe(0);
});

it.each(["/api/session", "/api/machines"])("looks for a herdr that started after it on a request for %s too, before any health check", async (path) => {
  const { dir, socket } = await launchSession({ ...NO_REMOTE, HERDR_SOCKET: undefined });
  const standIn = fakeHerdr(socket);
  await (await owner(dir, path, { headers })).text();
  expect(standIn.connections()).toBeGreaterThan(0);
});

it("answers /api/session with its health reason while down, keeps closed code, and ordinary server keeps herdr's own message", async () => {
  const { dir } = await launchSession();
  const reason = (await healthJson<{ machine_profile: { reason: string } }>(dir)).machine_profile.reason;
  expect(reason).toBe(NOT_RUNNING);
  const r1 = await owner(dir, "/api/session", { headers }), t1 = await r1.text();
  expect([r1.status, JSON.parse(t1), r1.headers.get("cache-control"), t1.includes(realpathSync(dir)), t1.includes("herdr.sock")])
    .toEqual([502, { error: { code: "connect_failed", message: reason } }, "no-store", false, false]);

  const config2 = herdrConfig(); fakeHerdr(sessionSock(config2), { method: "session.snapshot", close: true });
  const { dir: dir2 } = await launchSession({}, config2);
  const r2 = await owner(dir2, "/api/session", { headers });
  expect([r2.status, await r2.json(), r2.headers.get("cache-control")]).toEqual([404, { error: { code: "closed", message: "herdr did not answer this request" } }, "no-store"]);

  const socket3 = join(scratch(), "herdr.sock");
  const { base } = await launchReady(state(), { OVIS_PROFILE: "", OVIS_PREVIEW: undefined, HERDR_SOCKET: socket3 });
  const r3 = await fetch(`${base}/api/session`, { headers }), b3 = await r3.json() as { error: { code: string; message: string } };
  expect([r3.status, b3.error.code]).toEqual([502, "connect_failed"]);
  expect(b3.error.message).toContain(`cannot reach herdr at ${socket3}`);
});

it.each(["/api/session", "/api/machines"])("answers a herdr read that fails on %s while herdr answers its health with one sentence of its own", async (path) => {
  const config = herdrConfig(), socket = sessionSock(config);
  fakeHerdr(socket, { method: "session.snapshot", message: `cannot read the session behind ${socket}` });
  const { dir } = await launchSession({}, config);
  expect(await healthJson(dir)).toMatchObject({ machine_profile: { runtime_down: false, reason: null } });
  const res = await owner(dir, path, { headers }), text = await res.text();
  expect([res.status, JSON.parse(text), res.headers.get("cache-control"), text.includes(config), text.includes(realpathSync(dir)), text.includes("herdr.sock")])
    .toEqual([404, { error: { code: "herdr_error", message: "herdr did not answer this request" } }, "no-store", false, false, false]);
});

it("lists this machine alone on GET /api/machines, proves its own boot, and refuses every other /api/machines route", async () => {
  const { dir } = await launchSession();
  const health = await healthJson<{ machine_profile: { reason: string }; web_ui: { boot_id: string; server_id?: string } }>(dir);
  expect(health.machine_profile.reason).toBe(NOT_RUNNING);
  const res = await owner(dir, "/api/machines", { headers });
  expect(res.status).toBe(200);
  expect((await res.json() as { machines: Record<string, unknown>[] }).machines).toEqual([{ id: "local", name: hostname(), kind: "local", enabled: true, state: "error",
    error: health.machine_profile.reason, snapshot: null, source_boot_id: health.web_ui.boot_id, ...(health.web_ui.server_id ? { server_id: health.web_ui.server_id } : {}) }]);

  const { stateDir } = profileServer();
  const boot = (await healthJson<{ web_ui: { boot_id: string } }>(stateDir)).web_ui.boot_id;
  const proved = await owner(stateDir, "/api/machines?verify_source_boot=local", { headers });
  const body = await proved.json() as { machines: { id: string; source_boot_id: string }[]; verified_source_boot?: unknown };
  expect([proved.status, body.machines.map((m) => [m.id, m.source_boot_id]), body.verified_source_boot]).toEqual([200, [["local", boot]], { machine_id: "local", boot_id: boot }]);
  for (const path of ["/api/machines?verify_source_boot=other", "/api/machines"]) expect(await (await owner(stateDir, path, { headers })).json()).not.toHaveProperty("verified_source_boot");
  const foreign = await owner(stateDir, "/api/machines", { headers: { ...headers, origin: "http://evil.example" } });
  expect([foreign.status, await errorCode(foreign)]).toEqual([403, "invalid_origin"]);

  for (const [method, path] of [["POST", "/api/machines"], ["DELETE", "/api/machines"], ["PATCH", "/api/machines"], ["GET", "/api/machines/events"],
    ["GET", "/api/machines/local/session"], ["GET", "/api/machines/ssh-candidates"], ["GET", "/api/machines/tailnet"], ["GET", "/api/machines/other-pc/session"], ["GET", "/api/machines/"]] as const) {
    const r = await owner(stateDir, path, { method, headers: { ...headers, origin: "http://localhost", "content-type": "application/json" }, ...(method === "GET" ? {} : { body: "{}" }) });
    expect([method, path, r.status, await errorCode(r)]).toEqual([method, path, 409, "machine_profile"]);
  }
});

const restricted = [
  "/api/herdr/update", "/api/runtime", "/api/runtime/move", "/api/runtime/move/install", "/api/runtime/move/stop", "/api/runtime/move/stop-all",
  "/api/runtime/move/start", "/api/runtime/move/cancel", "/api/portal", "/api/portal/start", "/api/relay/direct", "/api/machines",
  "/api/machines/ssh-candidates", "/api/fleet/machines", "/api/fleet/invites", "/api/fleet/restore/confirm", "/api/bridge", "/api/devices/pair/start",
];
it.each(restricted)("refuses %s even to an owner in the machine profile", async (path) => {
  const stateDir = scratch();
  const server = createServer({ profile: "machine", stateDir, port: 0, hostname: "127.0.0.1", token, tailscaleOwner: null, sidecar: false });
  cleanup.push(() => server.stop());
  const r = await owner(stateDir, path, { method: "POST", headers: { ...headers, origin: "http://localhost", "content-type": "application/json" }, body: "{}" });
  expect([r.status, await errorCode(r)]).toEqual([409, "machine_profile"]);
});

it("answers updates check as unmanaged, closes pairing gate, and returns plain liveness on TCP health", async () => {
  const sent: unknown[] = [];
  let deliver: (m: unknown) => void = () => {};
  const updates = connectUpdater({ send: (m) => sent.push(m), onMessage: (l) => { deliver = l; } });
  deliver({ type: "update-status", status: { ...unmanagedUpdateStatus(), managed: true, blocked_reason: null } });
  expect(updates.status().managed).toBe(true);
  const stateDir = scratch();
  const server = createServer({ profile: "machine", stateDir, port: 0, hostname: "127.0.0.1", token, tailscaleOwner: null, sidecar: false, updates });
  cleanup.push(() => server.stop());
  const r = await owner(stateDir, "/api/updates/check", { method: "POST", headers: { origin: "http://localhost", "x-herdr-update": "1" } });
  expect([r.status, await errorCode(r), sent]).toEqual([409, "updates_unmanaged", [{ type: "update-status-request" }]]);
  for (const query of ["", "?scope=bridge"]) {
    const h = await fetch(`http://127.0.0.1:${server.port}/api/health${query}`);
    expect([h.status, await h.json(), h.headers.get("cache-control")]).toEqual([200, { ok: true }, "no-store"]);
  }

  const { stateDir: dir2, ordinary } = pair({ token: "", tailscaleOwner: null });
  expect(await (await owner(dir2, "/api/health")).json()).toMatchObject({ auth: { via: "local" }, security: { pairing_gate: "closed" } });
  expect(await (await fetch(`http://127.0.0.1:${ordinary}/api/health`)).json()).toMatchObject({ security: { pairing_gate: "open" } });
});

it("lets a DNS-rebinding page in nowhere before the relay was ever on, while this PC's own account still gets in on its socket", async () => {
  const { profile, ordinary, stateDir } = pair({ token: "", tailscaleOwner: null });
  const created = await herdrRpc<{ workspace: { workspace_id: string }; root_pane: { pane_id: string } }>("workspace.create", { label: "ovis-test-machine-door", cwd: root, focus: false });
  cleanup.push(async () => { await herdrRpc("workspace.close", { workspace_id: created.workspace.workspace_id }); });
  const paneId = created.root_pane.pane_id;
  const page = (port: number) => ({ host: `evil.example:${port}`, origin: `http://evil.example:${port}` });
  const forwarded = { "x-forwarded-for": "203.0.113.7" };
  expect([(await fetch(`http://127.0.0.1:${ordinary}/api/session`, { headers: forwarded })).status, (await fetch(`http://127.0.0.1:${profile}/api/session`, { headers: forwarded })).status,
    (await fetch(`http://127.0.0.1:${ordinary}/api/session`, { headers: page(ordinary) })).status, (await fetch(`http://127.0.0.1:${profile}/api/session`, { headers: page(profile) })).status]).toEqual([200, 401, 401, 401]);
  expect((await (await fetch(`http://127.0.0.1:${ordinary}/api/health`, { headers: page(ordinary) })).json()).auth).toMatchObject({ authenticated: false, reason: "pairing_required" });
  expect([(await fetch(`http://127.0.0.1:${profile}/api/pane/input`, { method: "POST", headers: { ...page(profile), "content-type": "application/json" }, body: JSON.stringify({ pane_id: paneId, text: "MACHINE_REBIND" }) })).status,
    (await fetch(`http://127.0.0.1:${profile}/ws`, { headers: { ...page(profile), ...upgrade } })).status,
    (await fetch(`http://127.0.0.1:${profile}/api/pane/input`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pane_id: paneId, text: "MACHINE_LOOPBACK" }) })).status,
    (await owner(stateDir, "/api/pane/input", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pane_id: paneId, text: "MACHINE_OWNER" }) })).status]).toEqual([401, 401, 401, 200]);
  let text = "";
  for (const deadline = Date.now() + 15_000; !text.includes("MACHINE_OWNER");) {
    if (Date.now() > deadline) throw new Error(`the owner's text never reached the pane: ${text}`);
    text = (await paneRead({ paneId, source: "recent", format: "text", lines: 200 })).text ?? "";
    if (!text.includes("MACHINE_OWNER")) await Bun.sleep(25);
  }
  expect([text.includes("MACHINE_REBIND"), text.includes("MACHINE_LOOPBACK")]).toEqual([false, false]);
});

it.each([
  ["Tailscale identity header", { token: "", tailscaleOwner: "owner@example.com" }, { "tailscale-user-login": "owner@example.com", "x-forwarded-for": "100.64.0.7" }, "/api/health"],
  ["bridge token", { token, bridgeToken: "machine-contract-bridge-token", tailscaleOwner: null }, { authorization: "Bearer machine-contract-bridge-token" }, "/api/health?scope=bridge"],
] as const)("lets nobody in by %s in the profile", async (_kind, opts, authHeaders, healthPath) => {
  const { profile, ordinary } = pair(opts);
  if (healthPath === "/api/health") expect(await (await fetch(`http://127.0.0.1:${ordinary}/api/health`, { headers: authHeaders })).json()).toMatchObject({ auth: { authenticated: true, via: "tailscale" } });
  else expect((await fetch(`http://127.0.0.1:${ordinary}/api/session`, { headers: authHeaders })).status).toBe(200);
  expect([(await fetch(`http://127.0.0.1:${profile}/api/session`, { headers: authHeaders })).status, await (await fetch(`http://127.0.0.1:${profile}${healthPath}`, { headers: authHeaders })).text()]).toEqual([401, '{"ok":true}']);
});

it("enforces TCP liveness-only, local-owner unix socket, host/proxy/origin guards, HTTP/1.0 no-host refusal, and keeper turn controls", async () => {
  const secret = "machine-contract-cookie";
  let id = "";
  const { stateDir, base } = profileServer((dir) => { id = cookieRow(dir, secret); });
  for (const shape of [{ ...headers, origin: base }, { cookie: `ovis_device=${secret}`, origin: base }, { authorization: `Device ${secret}`, "x-herdr-machine": "1", origin: base }, {}] as Record<string, string>[]) {
    for (const [method, path] of [["GET", "/api/session"], ["GET", "/api/devices"], ["GET", "/api/account/status"], ["POST", "/api/relay/start"],
      ["POST", "/api/relay/offer"], ["POST", "/api/devices/pair/start"], ["POST", "/api/auth"], ["POST", "/api/devices/pair"], ["GET", "/api/nothing"]] as const) {
      const r = await fetch(base + path, { method, headers: { ...shape, "content-type": "application/json" }, ...(method === "POST" ? { body: "{}" } : {}) });
      expect([method, path, r.status, await errorCode(r)]).toEqual([method, path, 401, "unauthorized"]);
    }
    for (const q of ["", "?scope=bridge"]) { const h = await fetch(`${base}/api/health${q}`, { headers: shape }); expect([h.status, await h.text()]).toEqual([200, '{"ok":true}']); }
    expect([(await fetch(`${base}/ws`, { headers: { ...shape, ...upgrade } })).status, (await fetch(`${base}/`, { headers: shape })).status]).toEqual([401, 404]);
  }
  expect(await (await owner(stateDir, "/api/relay")).json()).toMatchObject({ phase: "off" });
  expect((await (await owner(stateDir, "/api/devices")).json() as { devices: { id: string }[] }).devices.map((d) => d.id)).toEqual([id]);

  // unix socket treats caller as local owner; cookies add nothing
  for (const extra of [{}, { cookie: `ovis_device=${secret}` }, { authorization: `Device ${secret}` }] as Record<string, string>[]) {
    const h = await owner(stateDir, "/api/health", { headers: { "x-herdr-machine": "1", ...extra } });
    const body = await h.json() as { auth: Record<string, unknown> };
    expect([h.status, body]).toMatchObject([200, { ok: true, auth: { authenticated: true, via: "local", role: "drive" }, machine_profile: { engine: "herdr" }, security: { pairing_gate: "closed" } }]);
    expect(body.auth).not.toHaveProperty("device");
  }
  expect([(await owner(stateDir, "/api/devices")).status, (await owner(stateDir, "/api/account/status")).status]).toEqual([200, 200]);
  const offer = await owner(stateDir, "/api/relay/offer", { method: "POST", headers: { origin: "http://localhost", "x-herdr-update": "1", "x-ovis-expect-account": "acct_owner" } });
  expect([offer.status, await errorCode(offer)]).toEqual([409, "relay_off"]);

  // host, proxy, origin, and pairing guards on unix socket
  for (const host of ["localhost:80", "127.0.0.1", hostname(), "evil.example"]) {
    for (const path of ["/api/devices", "/api/health"]) expect([host, path, (await owner(stateDir, path, { headers: { host } })).status]).toEqual([host, path, 401]);
  }
  for (const [name, value] of [["x-forwarded-for", "203.0.113.7"], ["x-forwarded-host", "localhost"], ["x-forwarded-proto", "http"], ["x-real-ip", "203.0.113.7"],
    ["forwarded", "for=203.0.113.7"], ["via", "1.1 proxy"], ["tailscale-user-login", "owner@example.com"], ["tailscale-funnel-request", "?1"],
    ["x-forwarded-port", "443"], ["x-forwarded-server", "proxy"], ["x-forwarded-scheme", "https"], ["x-original-forwarded-for", "203.0.113.7"],
    ["cf-connecting-ip", "203.0.113.7"], ["true-client-ip", "203.0.113.7"], ["x-client-ip", "203.0.113.7"], ["fly-client-ip", "203.0.113.7"],
    ["x-envoy-external-address", "203.0.113.7"], ["cdn-loop", "cloudflare"]] as const) {
    const r = await owner(stateDir, "/api/devices", { headers: { [name]: value } });
    expect([name, r.status, await errorCode(r)]).toEqual([name, 401, "unauthorized"]);
  }
  for (const other of [{ origin: "http://evil.example" }, { origin: "http://localhost", "sec-fetch-site": "cross-site" }] as Record<string, string>[]) {
    const ch = await owner(stateDir, "/api/relay/offer", { method: "POST", headers: { ...other, "x-herdr-update": "1" } });
    expect([ch.status, await errorCode(ch), (await owner(stateDir, "/ws", { headers: { ...other, ...upgrade } })).status]).toEqual([403, "invalid_origin", 403]);
  }
  const paired = await owner(stateDir, "/api/devices/pair", { method: "POST", headers: { origin: "http://localhost", "content-type": "application/json" }, body: '{"code":"123456"}' });
  expect([paired.status, await errorCode(paired)]).toEqual([409, "machine_profile"]);
  for (const action of ["cancel", "release"]) {
    const r = await owner(stateDir, `/api/pane/turn/${action}`, { method: "POST", headers: { ...headers, origin: "http://localhost", "content-type": "application/json" }, body: JSON.stringify({ pane_id: "t1" }) });
    expect([r.status, await errorCode(r)]).toEqual([404, "not_found"]);
  }

  // HTTP/1.0 with no Host header
  let answer = "";
  const closed = deferred<void>();
  await Bun.connect({ unix: join(stateDir, "serve.sock"), socket: { open(c) { c.write("GET /api/devices HTTP/1.0\r\n\r\n"); }, data(_c, chunk) { answer += chunk.toString(); }, close() { closed.resolve(); } } });
  await bounded(closed.promise);
  expect(answer.split("\r\n")[0]).toBe("HTTP/1.1 401 Unauthorized");
  expect(JSON.parse(answer.slice(answer.indexOf("\r\n\r\n") + 4))).toMatchObject({ error: { code: "unauthorized" } });
});

const walkPane = (cwd: string, id: string, tab = "w1:t1") => ({ pane_id: id, workspace_id: "w1", tab_id: tab, terminal_id: `term-${id}`, focused: id === "w1:p1", agent_status: "unknown", revision: 0, cwd });
const reads = (cwd: string): Record<string, () => unknown> => ({
  "session.snapshot": () => ({ snapshot: { focused_pane_id: "w1:p1", workspaces: [{ workspace_id: "w1", label: "x", number: 1, focused: true, pane_count: 2, tab_count: 1, active_tab_id: "w1:t1", agent_status: "unknown" }],
    tabs: [{ tab_id: "w1:t1", workspace_id: "w1", label: "1" }], panes: [walkPane(cwd, "w1:p1"), walkPane(cwd, "w1:p2")], layouts: [{ tab_id: "w1:t1", zoomed: false, panes: [] }] } }),
  "pane.get": () => ({ pane: walkPane(cwd, "w1:p1") }),
});

function shippedRoutes(): string[] {
  const paths = new Set<string>();
  for (const file of files("server/**/*.ts").filter((n) => !/\.test\.ts$|\.fake\.ts$/.test(n))) {
    for (const match of stripComments(read(file)).matchAll(/["'`](\/api\/[A-Za-z0-9_\-/]+)["'`]/g)) paths.add(match[1]!.replace(/\/$/, ""));
  }
  return [...paths].sort();
}
const NO_HERDR = /^\/api\/(?:account|relay|devices|push|alerts|auth|telemetry|preferences|seen|system|fonts|updates|voice|memory|agent-tools|cliproxy|access|health|connection-diagnostics|info|event|herdr-ui|browser|usage(?!\/login)|pane\/side-question\/close$)(?:\/|$)/;
const ids = { pane_id: "w1:p1", workspace_id: "w1", tab_id: "w1:t1", target: "w1:p1", target_pane_id: "w1:p2", source: "recent", text: "x", keys: "Enter", name: "x", label: "x", agent_id: "x", plugin_id: "x", action_id: "x", branch: "x", query: "x", q: "x", ref: "x", id: "x", provider: "claude" };
const walkQuery = `?${new URLSearchParams({ ...ids, offset: "1", index: "0", start: "0", end: "1" }).toString()}`;
const walkBody = { ...ids, keys: ["Enter"], direction: "right", cols: 80, rows: 24, lines: 10, offset: 1, index: 0 };
const OWN: Record<string, Record<string, string>> = {
  "/api/sessions/history": { agent: "claude" }, "/api/pane/find": { direction: "forward" }, "/api/pane/side-question": { question: "x" },
  "/api/pane/move": { side: "right" }, "/api/pane/model": { model: "opus" },
  "/api/worktree/create-checked": { expected_core: "c1", expected_repo: "/repo/.git" },
  "/api/worktree/remove-checked": { expected_core: "c1", expected_repo: "/repo/.git", expected_checkout: "/checkout", expected_git_id: "1:2:3" },
};
const NOT_WALKED = /^(?:(?:GET|POST|PUT) \/api\/(?:usage\/login|agent-catalog\/(?:install|sign-in)|fs\/favicon|workspace\/directories|agent\/commands)|PUT \/api\/fs\/text|POST \/api\/(?:layout\/ratio|pane\/image|pane\/prompt\/answer|pane\/scroll|pane\/swap|tab\/move|workspace\/move|workspace\/pr\/merge|worktree\/create|worktree\/open|tab\/create|workspace\/create|sessions\/resume)|(?:GET|POST|PUT) \/api\/pane\/(?:selection|conversation\/image)|GET \/api\/plugin\/action)(?:$|\?|\/)/;

async function walk(ask: (path: string, init: RequestInit) => Promise<Response>, calls: () => number) {
  const answers: { route: string; status: number; code: string | null; text: string; headers: string; reached: boolean }[] = [];
  for (const path of shippedRoutes().filter((r) => !NO_HERDR.test(r))) {
    for (const method of ["GET", "POST", "PUT"]) {
      const before = calls(), own = OWN[path] ?? {};
      const res = await ask(`${path}${walkQuery}&${new URLSearchParams(own).toString()}`, { method, headers: { ...headers, origin: "http://localhost", "content-type": "application/json" },
        ...(method === "GET" ? {} : { body: JSON.stringify({ ...walkBody, ...own }) }), signal: AbortSignal.timeout(10_000) });
      const text = await res.text();
      let code: string | null = null;
      try { code = (JSON.parse(text) as { error?: { code?: string } }).error?.code ?? null; } catch {}
      answers.push({ route: `${method} ${path}`, status: res.status, code, text, headers: [...res.headers.entries()].join(";"), reached: calls() > before });
    }
  }
  return answers;
}
const answeredFirst = (a: { status: number; code: string | null }) => a.code === "machine_profile" || a.code === "not_found" && a.status === 404 || a.code === "method_not_allowed" || a.status === 405;

it.each(["refusing every call", "answering only its snapshot and panes", "not listening"])("answers every failed herdr call with its own words while herdr is %s", async (mode) => {
  const config = herdrConfig(), socket = sessionSock(config);
  const marker = `herdr-own-${Math.random().toString(36).slice(2)}`;
  const calls = mode === "not listening" ? () => 0 : refusingHerdr(socket, { code: marker, message: `${marker} at ${socket}` }, mode === "refusing every call" ? {} : reads(scratch())).calls;
  const { dir } = await launchSession({}, config);
  const answers = await walk((path, init) => owner(dir, path, init), calls);
  const shown = answers.filter((a) => [marker, socket, dirname(socket), realpathSync(dir)].some((t) => a.text.includes(t) || a.headers.includes(t)));
  expect(shown.map((a) => `${a.route} ${a.status} ${a.text.slice(0, 160)}`)).toEqual([]);
  if (mode !== "not listening") {
    if (mode === "refusing every call") expect(answers.filter((a) => !answeredFirst(a) && !a.reached && !NOT_WALKED.test(a.route)).map((a) => `${a.route} ${a.status} ${a.code}`)).toEqual([]);
    const worded = answers.filter((e) => e.code === "herdr_error");
    expect(worded.length).toBeGreaterThan(0);
    for (const a of worded) expect([a.route, a.headers]).toEqual([a.route, expect.stringContaining("no-store")]);
    const { base: ordinary } = await launchReady(state(), { OVIS_PROFILE: "", OVIS_PREVIEW: undefined, HERDR_SOCKET: socket });
    for (const a of worded.filter((e) => e.route !== "GET /api/machines")) {
      const [method, path] = a.route.split(" ") as [string, string], own = OWN[path] ?? {};
      const r = await fetch(`${ordinary}${path}${walkQuery}&${new URLSearchParams(own).toString()}`, { method, headers: { ...headers, origin: ordinary, "content-type": "application/json" },
        ...(method === "GET" ? {} : { body: JSON.stringify({ ...walkBody, ...own }) }), signal: AbortSignal.timeout(10_000) });
      expect([a.route, r.status, (await r.json() as { error?: unknown }).error, r.headers.get("cache-control")]).toEqual([a.route, a.status, { code: marker, message: `${marker} at ${socket}` }, null]);
    }
  }
}, 240_000);

async function bothOn(socket: string) {
  const dir = state();
  await launchReady(dir, { XDG_CONFIG_HOME: dirname(dirname(dirname(dirname(socket)))), HERDR_REMOTE_SOCKET: "", HERDR_REMOTE_SESSION: "a" });
  const { base: ordinary } = await launchReady(state(), { OVIS_PROFILE: "", OVIS_PREVIEW: undefined, HERDR_SOCKET: socket });
  const post = async (on: "profile" | "ordinary", path: string, body: object) => {
    const init = { method: "POST", headers: { ...headers, origin: on === "profile" ? "http://localhost" : ordinary, "content-type": "application/json" }, body: JSON.stringify(body) };
    const r = on === "profile" ? await owner(dir, path, init) : await fetch(`${ordinary}${path}`, init);
    return { status: r.status, text: await r.text(), cache: r.headers.get("cache-control") };
  };
  const openWs = (on: "profile" | "ordinary") => {
    const ws = new WebSocket(on === "profile" ? `ws+unix://${join(realpathSync(dir), "serve.sock")}:/ws` : `${ordinary.replace(/^http/, "ws")}/ws`,
      on === "profile" ? undefined : ({ headers: { authorization: headers.authorization } } as never));
    cleanup.push(() => ws.close());
    const frame = <T,>(match: (m: Record<string, unknown>) => boolean) => {
      const seen = deferred<T>();
      ws.addEventListener("message", (e) => { const m = JSON.parse(String(e.data)) as Record<string, unknown>; if (match(m)) seen.resolve(m as T); });
      return bounded(seen.promise, 15_000);
    };
    return { ws, frame };
  };
  return { dir, ordinary, post, openWs };
}

it("sanitizes pane move and layout reasons in machine profile while ordinary keeps herdr's", async () => {
  const socket = sessionSock(herdrConfig()), marker = `herdr-own-${Math.random().toString(36).slice(2)}`, cwd = scratch();
  let script: "plain" | "swap" | "stray" | "malformed" = "plain", moves = 0, reason = "no_neighbor", layoutMode = false;
  const outcome = () => ({ changed: false, reason, focused_pane_id: "w1:p1", layout: { tab_id: "w1:t1", zoomed: false, panes: [] } });
  refusingHerdr(socket, { code: marker, message: `${marker} at ${socket}` }, {
    ...reads(cwd),
    "pane.move": () => {
      moves++;
      if (script === "plain") return { move_result: { changed: false, reason: marker, pane: walkPane(cwd, "w1:p1") } };
      if (script === "swap") return { move_result: { changed: true, pane: walkPane(cwd, "w1:p1"), source_layout: { focused_pane_id: "w1:p2" } } };
      if (moves === 1) return { move_result: { changed: false, reason: "same_tab", pane: walkPane(cwd, "w1:p1") } };
      if (moves === 2) return { move_result: { changed: true, pane: walkPane(cwd, "w1:p9", "w1:t9"), source_layout: { focused_pane_id: "w1:p2" } } };
      return script === "malformed" ? null : { move_result: { changed: false, reason: `${marker}-reason`, pane: walkPane(cwd, "w1:p9", "w1:t9") } };
    },
    "pane.swap": () => layoutMode ? { swap: { ...outcome(), target_pane_id: null } } : undefined,
    "pane.zoom": () => layoutMode ? { zoom: { ...outcome(), zoomed: false } } : undefined,
    "pane.resize": () => layoutMode ? { resize: outcome() } : undefined,
  });
  const { post } = await bothOn(socket);
  let stranded = "";
  for (const [each, side] of [["plain", "right"], ["swap", "left"], ["stray", "right"], ["malformed", "right"]] as const) {
    const body = { pane_id: "w1:p1", target_pane_id: "w1:p2", side };
    script = each; moves = 0; const theirs = await post("ordinary", "/api/pane/move", body);
    script = each; moves = 0; const mine = await post("profile", "/api/pane/move", body);
    expect([each, mine.text.includes(marker), mine.cache, theirs.text.includes(marker), theirs.cache]).toEqual([each, false, "no-store", each !== "malformed", null]);
    if (each === "malformed") expect([mine.status, mine.text]).toEqual([theirs.status, stranded]);
    else if (each === "stray") {
      stranded = mine.text;
      const sentence = (JSON.parse((await post("profile", "/api/pane/zoom", { pane_id: "w1:p1" })).text) as { error: { message: string } }).error.message;
      const told = (JSON.parse(mine.text) as { error: { code: string; message: string } }).error;
      expect([mine.status, told.code, told.message === sentence, told.message.length > 0]).toEqual([theirs.status, "pane_not_moved", false, true]);
    } else expect([mine.status, JSON.parse(mine.text)]).toEqual([200, { ...JSON.parse(theirs.text), reason: "herdr_error" }]);
  }
  layoutMode = true;
  for (const given of ["no_neighbor", marker]) {
    reason = given;
    for (const [path, body] of [["/api/pane/swap", { pane_id: "w1:p1", direction: "right" }], ["/api/pane/zoom", { pane_id: "w1:p1" }], ["/api/pane/resize", { pane_id: "w1:p1", direction: "right" }]] as const) {
      const [mine, theirs] = [await post("profile", path, body), await post("ordinary", path, body)];
      expect([path, mine.status, (JSON.parse(mine.text) as { reason: string }).reason, mine.cache]).toEqual([path, 200, given === marker ? "herdr_error" : given, "no-store"]);
      expect([path, theirs.status, (JSON.parse(theirs.text) as { reason: string }).reason, theirs.cache]).toEqual([path, 200, given, null]);
    }
  }
}, 90_000);

async function askPair(stateDir: string, ordinary: number, path: string, body?: object) {
  const init = (origin: string): RequestInit => body ? { method: "POST", headers: { ...headers, origin, "content-type": "application/json" }, body: JSON.stringify(body) } : { headers };
  return [await owner(stateDir, path, init("http://localhost")), await fetch(`http://127.0.0.1:${ordinary}${path}`, init(`http://127.0.0.1:${ordinary}`))] as const;
}

it("words stale find, worktree inventory, workspace create agent failure, and concurrent profile/ordinary reads cleanly", async () => {
  const { ordinary, stateDir } = pair({ token, tailscaleOwner: null });
  const r1 = { code: "stale_content", message: `herdr-own-${Math.random().toString(36).slice(2)}` };
  const s1 = spyOn(herdr, "paneFind").mockImplementation(async () => { throw new HerdrError(r1.code, r1.message, true, true); });
  cleanup.push(() => s1.mockRestore());
  const [p1, o1] = await askPair(stateDir, ordinary, "/api/pane/find", { pane_id: "w1:p1", query: "x", direction: "forward" });
  const [m1, t1] = [await p1.json(), await o1.json()] as { error: { code: string; message: string } }[];
  expect([p1.status, m1!.error.code, m1!.error.message === r1.message, p1.headers.get("cache-control")]).toEqual([409, "stale_content", false, "no-store"]);
  expect([o1.status, t1!.error, o1.headers.get("cache-control")]).toEqual([409, r1, null]);

  const r2 = { code: `herdr-own-${Math.random().toString(36).slice(2)}`, message: "herdr's own words" };
  const s2 = spyOn(herdr, "worktreeList").mockImplementation(async () => { throw new HerdrError(r2.code, r2.message, true, true); });
  cleanup.push(() => s2.mockRestore());
  const [p2, o2] = await askPair(stateDir, ordinary, "/api/worktree/inventory?workspace_id=w1");
  expect([p2.status, (await p2.text()).includes(r2.code), p2.headers.get("cache-control")]).toEqual([200, false, "no-store"]);
  expect([o2.status, (await o2.text()).includes(r2.code), o2.headers.get("cache-control")]).toEqual([200, true, null]);

  const r3 = { code: "agent_name_taken", message: `herdr-own-${Math.random().toString(36).slice(2)}` };
  const s3a = spyOn(herdr, "workspaceCreate").mockImplementation(async () => ({ tab: { workspace_id: "w1" }, root_pane: { pane_id: "w1:p1" } }) as never);
  const s3b = spyOn(herdr, "agentStart").mockImplementation(async () => { throw new HerdrError(r3.code, r3.message, true, true); });
  cleanup.push(() => s3a.mockRestore(), () => s3b.mockRestore());
  const [p3, o3] = await askPair(stateDir, ordinary, "/api/workspace/create", { agent: { kind: "claude", name: "claude-create-test" } });
  const [m3, t3] = [await p3.json(), await o3.json()] as { agent_started: boolean; error: { code: string; message: string } }[];
  expect([p3.status, m3!.agent_started, m3!.error.message === r3.message, p3.headers.get("cache-control")]).toEqual([200, false, false, "no-store"]);
  expect([o3.status, t3!.error, o3.headers.get("cache-control")]).toEqual([200, r3, null]);

  const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => {
    const target = i % 2 === 0 ? "profile" : "ordinary";
    const req = target === "profile" ? owner(stateDir, "/api/pane/read?pane_id=w-none:p-none", { headers }) : fetch(`http://127.0.0.1:${ordinary}/api/pane/read?pane_id=w-none:p-none`, { headers });
    return req.then(async (r) => ({ target, body: await r.text(), cache: r.headers.get("cache-control") }));
  }));
  const of = (t: string) => answers.filter((a) => a.target === t);
  expect([new Set(of("profile").map((a) => a.body)).size, new Set(of("ordinary").map((a) => a.body)).size]).toEqual([1, 1]);
  expect(of("profile")[0]!.body).not.toBe(of("ordinary")[0]!.body);
  expect([new Set(of("profile").map((a) => a.cache)), new Set(of("ordinary").map((a) => a.cache))]).toEqual([new Set(["no-store"]), new Set([null])]);
});

it("words failed herdr calls in WebSocket frames, submit faults, and pane restore_error", async () => {
  const s1 = sessionSock(herdrConfig()), refusal = { code: `herdr-own-${Math.random().toString(36).slice(2)}`, message: "herdr's own words" };
  refusingHerdr(s1, refusal);
  const b1 = await bothOn(s1);
  const wsErrs = async (on: "profile" | "ordinary") => {
    const { ws, frame } = b1.openWs(on);
    const first = await frame<{ code: string; message: string }>((m) => m.type === "error");
    await bounded(new Promise<void>((r) => { if (ws.readyState === WebSocket.OPEN) r(); else ws.addEventListener("open", () => r(), { once: true }); }), 15_000);
    const attached = frame<{ code: string; message: string }>((m) => m.type === "error");
    ws.send(JSON.stringify({ type: "attach", pane_id: "w1:p1", cols: 80, rows: 24 }));
    return [first, await attached];
  };
  const [mine1, theirs1] = [await wsErrs("profile"), await wsErrs("ordinary")];
  for (const f of mine1) expect([f.code === refusal.code, f.message === refusal.message]).toEqual([false, false]);
  expect(theirs1.map(({ code, message }) => ({ code, message }))).toEqual([refusal, refusal]);

  const s2 = sessionSock(herdrConfig()), marker = `herdr-own-${Math.random().toString(36).slice(2)}`, cwd = scratch();
  const snap = (reads(cwd)["session.snapshot"]!() as { snapshot: { panes: object[] } }).snapshot;
  const restored = { ...snap, panes: [walkPane(cwd, "w1:p1"), { ...walkPane(cwd, "w1:p2"), restore_error: `${marker} could not restore` }] };
  refusingHerdr(s2, { code: "refused", message: "refused" }, { ...reads(cwd), "session.snapshot": () => ({ snapshot: restored }), "pane.process_info": () => null });
  const b2 = await bothOn(s2);
  const submitAndRestore = async (on: "profile" | "ordinary") => {
    const { ws, frame } = b2.openWs(on);
    const opened = await frame<{ snapshot: unknown }>((m) => m.type === "snapshot");
    const sub = frame<{ ok: boolean; code: string; message: string }>((m) => m.type === "submit-result" && m.id === 3);
    ws.send(JSON.stringify({ type: "submit", id: 3, pane_id: "w1:p1", text: "hello", payload: "hello", delivery: "immediate" }));
    const failed = frame<{ code: string; message: string }>((m) => m.type === "error");
    ws.send(JSON.stringify({ type: "attach", pane_id: "w1:p2", cols: 80, rows: 24 }));
    return { snapshot: opened.snapshot, submit: await sub, attach: await failed };
  };
  const restoreOf = (s: unknown) => (s as { panes: { pane_id: string; restore_error?: string | null }[] }).panes.find((p) => p.pane_id === "w1:p2")?.restore_error;
  const [mine2, asked, listed, theirs2, theirAnswer] = await Promise.all([
    submitAndRestore("profile"), owner(b2.dir, "/api/session", { headers }),
    owner(b2.dir, "/api/machines", { headers }).then((r) => r.json() as Promise<{ machines: { snapshot: unknown }[] }>),
    submitAndRestore("ordinary"), fetch(`${b2.ordinary}/api/session`, { headers }),
  ]);
  const sentence = (JSON.parse((await b2.post("profile", "/api/pane/zoom", { pane_id: "w1:p1" })).text) as { error: { message: string } }).error.message;
  expect([mine2.submit.ok, mine2.submit.code, mine2.submit.message, theirs2.submit.ok, theirs2.submit.message === sentence]).toEqual([false, theirs2.submit.code, sentence, false, false]);
  const [session, theirSession] = [await asked.json() as { snapshot: unknown }, await theirAnswer.json() as { snapshot: unknown }];
  const told = [restoreOf(session.snapshot), restoreOf(listed.machines[0]!.snapshot), restoreOf(mine2.snapshot), mine2.attach.message];
  expect(told.map((t) => [typeof t === "string" && t.length > 0, t?.includes(marker)])).toEqual(told.map(() => [true, false]));
  expect([new Set(told).size, mine2.attach.code, asked.headers.get("cache-control")]).toEqual([1, "pane_not_restored", "no-store"]);
  expect([restoreOf(theirSession.snapshot), restoreOf(theirs2.snapshot), theirs2.attach.code, theirs2.attach.message, theirAnswer.headers.get("cache-control")])
    .toEqual([`${marker} could not restore`, `${marker} could not restore`, "pane_not_restored", `${marker} could not restore`, null]);
}, 90_000);
