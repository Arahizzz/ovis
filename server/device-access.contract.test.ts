import { expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLEAR_LEGACY_DEVICE_COOKIE, DEVICE_COOKIE, DEVICE_COOKIE_CLEARED } from "./auth.ts";
import { DeviceStore } from "./devices.ts";
import { handleRequest, type ServerContext } from "./dispatch.ts";
import { privateStateFs } from "./private-state.ts";
import { MachineRelay } from "./machine-relay.ts";
import { MachineManager } from "./machines.ts";
import { startFakePushService } from "./push.fake.ts";
import { createServer } from "./index.ts";
import { loadRelayIdentity } from "./relay/identity.ts";
import { FakeAccountService } from "../shared/account-service-fake.ts";
import { pressInto, registerSnapshotPc } from "./account/listed-pc.test-helpers.ts";
import { workspaceCreate, workspaceClose } from "./herdr/client.ts";
import { withEnv, withTempDir, withTestServer, writeFiles } from "./server-test-helpers.ts";
import type { DevicePairedEvent, DevicesRevokedAll, MachineEvent, ServerMessage } from "../shared/protocol.ts";

const guard = { "x-herdr-machine": "1", "content-type": "application/json" };
const REMOTE = { "x-forwarded-for": "100.64.0.9" };
const RuntimeSocket = WebSocket as unknown as new (url: string, options: { headers: Record<string, string> }) => WebSocket;

const failFileSync = () => spyOn(privateStateFs, "fsyncSync").mockImplementation(() => {
  throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
});

const seededDevicesJson = (token: string, created = "2026-10-25T05:20:00.000Z") => JSON.stringify({
  gate_closed_at: created,
  devices: [{ id: "0123456789abcdef", label: "Phone", role: "drive", token_hash: createHash("sha256").update(token).digest("hex"), created_at: created, last_seen_at: null }],
});

const seedDevice = (storeOrDir: DeviceStore | string, label: string, role: "drive" | "watch") => {
  const store = typeof storeOrDir === "string" ? new DeviceStore(storeOrDir) : storeOrDir;
  const paired = store.pair(store.startPairing().code, label, role);
  if (!paired) throw new Error("Expected pairing");
  store.match(paired.token);
  return { ...paired, cookie: `${DEVICE_COOKIE}=${paired.token}` };
};

async function generateRelayKey(extractable = true) {
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, extractable, ["sign", "verify"]);
  const publicKey = Buffer.from(await crypto.subtle.exportKey("spki", keys.publicKey)).toString("base64url");
  return { keys, publicKey };
}

const isPairing = (label: string) => (event: MachineEvent): event is DevicePairedEvent => event.type === "device-paired" && event.label === label;
const pairedLabels = (stream: { events: MachineEvent[] }) => stream.events.filter((event) => event.type === "device-paired").map((event) => (event as DevicePairedEvent).label);
const errorCode = async (response: Response) => ((await response.json()) as { error: { code: string } }).error.code;
const raceTimeout = <T>(promise: Promise<T>, label: string, ms = 5000): Promise<T> =>
  Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(label)), ms))]);

const startCode = async (base: string, headers: Record<string, string> = guard): Promise<string> => {
  const response = await fetch(`${base}/api/devices/pair/start`, { method: "POST", headers });
  expect(response.status).toBe(200);
  return ((await response.json()) as { code: string }).code;
};

async function pairViaHttp(base: string, adminHeaders: Record<string, string>, label: string, pairHeaders: Record<string, string> = guard, verifyHeaders: Record<string, string> = {}) {
  const code = await startCode(base, adminHeaders);
  const response = await fetch(`${base}/api/devices/pair`, { method: "POST", headers: pairHeaders, body: JSON.stringify({ code, label }) });
  expect(response.status).toBe(204);
  const cookie = response.headers.getSetCookie().find((line) => line.startsWith(`${DEVICE_COOKIE}=`))?.split(";")[0] ?? response.headers.get("set-cookie")!.split(";")[0]!;
  expect((await fetch(`${base}/api/session`, { headers: { ...verifyHeaders, cookie } })).status).toBe(200);
  return cookie;
}

async function connect(url: string, cookie: string) {
  const socket = new RuntimeSocket(url, { headers: { cookie } });
  const messages: ServerMessage[] = [];
  socket.addEventListener("message", (event) => messages.push(JSON.parse(String(event.data))));
  const closed = new Promise<CloseEvent>((resolve) => socket.addEventListener("close", resolve, { once: true }));
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  return { socket, messages, closed };
}

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for websocket output");
    await Bun.sleep(20);
  }
}

function nextMessage(socket: WebSocket, predicate: (message: ServerMessage) => boolean, label: string, ms = 5000): Promise<ServerMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.removeEventListener("message", onMessage); reject(new Error(`${label}: no such frame within ${ms} ms`)); }, ms);
    const onMessage = (event: MessageEvent) => {
      const message = JSON.parse(String(event.data)) as ServerMessage;
      if (!predicate(message)) return;
      clearTimeout(timer);
      socket.removeEventListener("message", onMessage);
      resolve(message);
    };
    socket.addEventListener("message", onMessage);
  });
}

async function openEvents(base: string, headers: Record<string, string>, signal: AbortSignal) {
  const response = await fetch(`${base}/api/machines/events`, { headers, signal });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const events: MachineEvent[] = [];
  const listeners = new Set<(event: MachineEvent) => void>();
  let buffered = "";
  const ended = (async () => {
    const decoder = new TextDecoder();
    for (;;) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try { chunk = await reader.read(); } catch (error) { if (signal.aborted) return; throw error; }
      if (chunk.done) return;
      buffered += decoder.decode(chunk.value, { stream: true });
      for (let end = buffered.indexOf("\n\n"); end !== -1; end = buffered.indexOf("\n\n")) {
        const block = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        const data = block.split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)).join("\n");
        if (!data) continue;
        const event = JSON.parse(data) as MachineEvent;
        events.push(event);
        for (const listener of listeners) listener(event);
      }
    }
  })();
  const next = (predicate: (event: MachineEvent) => boolean, label: string, ms = 5000): Promise<MachineEvent> => {
    const already = events.find(predicate);
    if (already) return Promise.resolve(already);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { listeners.delete(listener); reject(new Error(`${label}: no such event within ${ms} ms`)); }, ms);
      const listener = (event: MachineEvent) => { if (!predicate(event)) return; clearTimeout(timer); listeners.delete(listener); resolve(event); };
      listeners.add(listener);
    });
  };
  const setCookies = response.headers.getSetCookie();
  return { events, next, ended, setCookies, cookie: setCookies[0]?.split(";")[0] ?? null };
}

function cookieJar() {
  const cookies = new Map<string, string>();
  return {
    take(setCookies: readonly string[]) {
      for (const line of setCookies) {
        const [pair] = line.split(";");
        const sep = pair!.indexOf("=");
        const name = pair!.slice(0, sep);
        if (/;\s*Max-Age=0\b/i.test(line)) cookies.delete(name);
        else cookies.set(name, pair!.slice(sep + 1));
      }
    },
    header: () => [...cookies].map(([name, value]) => `${name}=${value}`).join("; "),
    names: () => [...cookies.keys()],
  };
}

async function withWatchDrive(token: string, fn: (ctx: { base: string; watch: { cookie: string }; drive: { cookie: string } }) => Promise<void>) {
  await withTempDir("herdr-watch-drive-", async (root) => {
    const store = new DeviceStore(root);
    const watch = seedDevice(store, "Watch", "watch");
    const drive = seedDevice(store, "Drive", "drive");
    await withTestServer({ stateDir: root, token, tailscaleOwner: null }, async (app) => {
      await fn({ base: app.baseUrl, watch: { cookie: watch.cookie }, drive: { cookie: drive.cookie } });
    });
  });
}

it.each([false, true])("pairs a relay device, authenticates its key, and dispatches with the stored role (Step 2: %s)", async (accountOpensAll) => {
  await withTestServer({ prefix: "ovis-relay-contract-", token: "configured", tailscaleOwner: null, machines: false, sidecar: false, accountOpensAll }, async (app) => {
    const store = app.server.context.services.devices;
    const { keys, publicKey } = await generateRelayKey(false);
    const paired = store.pairRelay(store.startPairing().code, "Relay phone", publicKey);
    if (!paired) throw new Error("Expected relay enrollment");
    const nonce = crypto.getRandomValues(new Uint8Array(32));
    const signature = Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey,
      Buffer.concat([Buffer.from("ovis-relay-auth/1"), nonce, Buffer.from("server-contract")]))).toString("base64url");
    for (const role of ["drive", "watch"] as const) {
      store.update(paired.device.id, { role });
      const device = await store.matchRelay(paired.device.id, nonce, signature, "server-contract");
      expect(device?.role).toBe(role);
      if (!device) throw new Error("Expected authenticated relay device");
      const ctx: ServerContext = { ...app.server.context, peer: { kind: "relay", device, sessionId: `session-${role}`, serverId: "0123456789abcdef0123456789abcdef", key: "" }, requestIP: () => null, timeout: () => {} };
      const health = await handleRequest(new Request("https://relay.ovis.invalid/api/health"), ctx);
      expect(health?.status).toBe(200);
      expect(await health?.json()).toMatchObject({ auth: { via: "relay", role }, security: { observed_ingress: "relay", pairing_gate: "closed" } });
      const roster = await (await handleRequest(new Request("https://relay.ovis.invalid/api/devices"), ctx))?.json() as { devices: { remote_revoke?: string }[] };
      expect(roster).toEqual({ devices: [expect.objectContaining({ id: device.id, role, current: true, via_relay: true })] });
      expect(roster.devices[0]).not.toHaveProperty("remote_revoke");
      if (role === "watch") {
        for (const prefix of ["/api", "/api/machines/other"]) for (const action of ["cancel", "release"]) {
          const res = await handleRequest(new Request(`https://relay.ovis.invalid${prefix}/pane/turn/${action}`, { method: "POST", headers: guard, body: "{}" }), ctx);
          expect(res?.status).toBe(403);
          expect(await res?.json()).toMatchObject({ error: { code: "read_only" } });
        }
        const mutation = await handleRequest(new Request("https://relay.ovis.invalid/api/preferences", { method: "PUT", headers: guard, body: "{}" }), ctx);
        expect(mutation?.status).toBe(403);
        expect(await mutation?.json()).toMatchObject({ error: { code: "read_only" } });
      } else {
        const cookiePair = await handleRequest(new Request("https://relay.ovis.invalid/api/devices/pair", { method: "POST", headers: guard, body: "{}" }), ctx);
        expect(cookiePair?.status).toBe(403);
        expect(await cookiePair?.json()).toMatchObject({ error: { code: "device_key_required" } });
        expect(cookiePair?.headers.has("set-cookie")).toBe(false);
      }
    }
  });
});

it("never promotes forged relay headers or cookies on a real HTTP socket", async () => {
  await withTestServer({ prefix: "ovis-relay-forged-", token: "configured", tailscaleOwner: "owner@example.com", machines: false, sidecar: false }, async (app) => {
    for (const headers of [
      new Headers({ "x-ovis-relay-peer": "1" }),
      new Headers({ "x-ovis-relay-peer": "1", "x-forwarded-for": "100.64.0.9", "tailscale-user-login": "another@example.com", cookie: "ovis_device=relay:0123456789abcdef" }),
    ]) {
      expect(await (await app.fetch("/api/health", { headers })).json()).toMatchObject({ auth: { authenticated: false, reason: "token_required" } });
      expect((await app.fetch("/api/access", { headers })).status).toBe(401);
    }
  });
});

it("returns pairing_rate_limited on the eleventh HTTP code issue", async () => {
  await withTestServer({ prefix: "ovis-relay-issue-limit-", tailscaleOwner: null, machines: false, sidecar: false }, async (app) => {
    for (let i = 0; i < 10; i++) {
      const response = await app.fetch("/api/devices/pair/start", { method: "POST", headers: guard });
      expect(response.status).toBe(200);
      await response.arrayBuffer();
    }
    const limited = await app.fetch("/api/devices/pair/start", { method: "POST", headers: guard });
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ error: { code: "pairing_rate_limited" } });
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});

it("keeps the gate closed, and a device paired in the install's other state dir signed in, on a fresh state dir", async () => {
  await withTempDir("herdr-device-access-", async (root) => {
    const [active, sibling] = [join(root, "herdr-web-ui"), join(root, "ovis")];
    mkdirSync(active);
    const token = "7".repeat(64);
    writeFiles(sibling, {
      "devices.json": seededDevicesJson(token),
      "preferences.json": JSON.stringify({ revision: 1, settings: { language: "en", sidebarRows: "two" } }),
    });
    await withTestServer({ stateDir: active, siblingStateDir: sibling, tailscaleOwner: null }, async (app) => {
      expect((await app.fetch("/api/preferences", { headers: REMOTE })).status).toBe(401);
      expect((await (await app.fetch("/api/health", { headers: REMOTE })).json() as { auth: unknown }).auth).toMatchObject({ required: true, authenticated: false });
      const authHeaders = { ...REMOTE, cookie: `${DEVICE_COOKIE}=${token}` };
      expect((await (await app.fetch("/api/health", { headers: authHeaders })).json() as { auth: unknown }).auth).toMatchObject({ authenticated: true, via: "device" });
      expect(await (await app.fetch("/api/preferences", { headers: authHeaders })).json()).toMatchObject({ settings: { language: "en", sidebarRows: "two" } });
    });
  });
});

it("takes nothing from another PC's state dir, Step 2 off too: a device paired to that PC is not let in here", async () => {
  await withTempDir("herdr-device-access-", async (root) => {
    const [active, sibling] = [join(root, "herdr-web-ui"), join(root, "ovis")];
    for (const dir of [active, sibling]) mkdirSync(dir);
    expect(loadRelayIdentity(active).server_id).not.toBe(loadRelayIdentity(sibling).server_id);
    const token = "6".repeat(64);
    writeFileSync(join(sibling, "devices.json"), seededDevicesJson(token));
    await withTestServer({ stateDir: active, siblingStateDir: sibling, tailscaleOwner: null, accountOpensAll: false }, async (app) => {
      const paired = await (await app.fetch("/api/health", { headers: { ...REMOTE, cookie: `${DEVICE_COOKIE}=${token}` } })).json() as { auth: { via?: string } };
      expect(paired.auth.via).not.toBe("device");
      const merged = join(active, "devices.json");
      expect(existsSync(merged) ? readFileSync(merged, "utf8") : "").not.toContain("0123456789abcdef");
    });
  });
});

it("serves the state dir it merged into, even when the merge gave the old dir files of its own", async () => {
  await withTempDir("herdr-device-access-", async (root) => {
    const legacy = join(root, "herdr-web-ui");
    const token = "8".repeat(64);
    writeFiles(root, { "herdr-web-ui/bridges/local.json": "{}", "ovis/devices.json": seededDevicesJson(token) });
    await withEnv({ XDG_CONFIG_HOME: root, OVIS_STATE_DIR: undefined }, async () => {
      const rename = privateStateFs.renameSync;
      const failing = spyOn(privateStateFs, "renameSync").mockImplementation((from, to) => {
        if (to === join(legacy, "devices.json")) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
        rename(from, to);
      });
      let server: ReturnType<typeof createServer> | undefined;
      try {
        server = createServer({ port: 0, siblingStateDir: legacy, tailscaleOwner: null, machines: false });
        const base = `http://127.0.0.1:${server.port}`;
        expect((await fetch(`${base}/api/preferences`, { headers: REMOTE })).status).toBe(401);
        expect((await fetch(`${base}/api/preferences`, { headers: { ...REMOTE, cookie: `${DEVICE_COOKIE}=${token}` } })).status).toBe(200);
      } finally { failing.mockRestore(); server?.stop(); }
    });
  });
});

it("a join waits on the PC until one window sees it: told to a window opened later, after a restart too, never to the device itself", async () => {
  await withTempDir("ovis-waiting-join-", async (root) => {
    const start = () => createServer({ port: 0, hostname: "127.0.0.1", stateDir: root, token: "", tailscaleOwner: null, sidecar: false });
    let abort = new AbortController();
    let server = start();
    const restart = () => { abort.abort(); server.stop(); abort = new AbortController(); server = start(); };
    const base = () => `http://127.0.0.1:${server.port}`;
    const joined = isPairing("Phone");
    let theme = 0;
    const settled = async (window: Awaited<ReturnType<typeof openEvents>>) => {
      const value = `barrier-${++theme}`;
      const heard = window.next((event) => event.type === "preferences" && event.preferences.settings["theme"] === value, "the barrier");
      expect((await fetch(`${base()}/api/preferences`, { method: "PUT", headers: guard, body: JSON.stringify({ settings: { theme: value } }) })).status).toBe(200);
      await heard;
    };
    try {
      const phone = seedDevice(server.context.services.devices, "Phone", "drive");
      restart();
      const first = await openEvents(base(), {}, abort.signal);
      const told = await first.next(joined, "a window opened later hears of the join") as DevicePairedEvent;
      const own = await openEvents(base(), { cookie: phone.cookie }, abort.signal);
      await settled(own);
      expect(own.events.filter(joined)).toEqual([]);
      const tablet = seedDevice(server.context.services.devices, "Tablet", "drive");
      const later = await openEvents(base(), { cookie: tablet.cookie }, abort.signal);
      await settled(later);
      expect(later.events.filter(joined)).toEqual([]);
      expect((await fetch(`${base()}/api/devices/joins/seen`, { method: "POST", headers: { ...guard, cookie: tablet.cookie }, body: JSON.stringify({ event_id: told.event_id }) })).status).toBe(404);
      const second = await openEvents(base(), {}, abort.signal);
      await second.next(joined, "another window hears of it too");
      const gone = second.next((event) => event.type === "device-paired-seen" && event.event_id === told.event_id, "seen in the first window");
      expect(await (await fetch(`${base()}/api/devices/joins/seen`, { method: "POST", headers: guard, body: JSON.stringify({ event_id: told.event_id }) })).json()).toEqual({ seen: true });
      await gone;
      restart();
      const afterRestart = await openEvents(base(), {}, abort.signal);
      await settled(afterRestart);
      expect(afterRestart.events.filter(joined)).toEqual([]);
    } finally { abort.abort(); server.stop(); }
  });
});

it.each(["revoke", "role change"] as const)("keeps native WS and SSE open on rename until %s", async (action) => {
  await withTestServer({ prefix: "ovis-native-rename-", tailscaleOwner: null, sidecar: false }, async (app) => {
    const store = app.server.context.services.devices;
    const paired = seedDevice(store, "Phone", "drive");
    const abort = new AbortController();
    const client = await connect(`${app.baseUrl.replace("http:", "ws:")}/ws`, paired.cookie);
    try {
      const events = await openEvents(app.baseUrl, { cookie: paired.cookie }, abort.signal);
      await events.next((event) => event.type === "machines", "initial roster");
      const response = await app.fetch(`/api/devices/${paired.device.id}`, { method: "PATCH", headers: guard, body: JSON.stringify({ label: "Renamed phone" }) });
      expect(response.status).toBe(200);
      await response.json();
      store.update(paired.device.id, { role: "drive" });
      const acknowledged = nextMessage(client.socket, (message) => message.type === "role-ack", "role after rename");
      client.socket.send(JSON.stringify({ type: "role", mode: "observe" }));
      expect(await acknowledged).toMatchObject({ mode: "observe" });
      const enrolled = events.next((event) => event.type === "device-paired", "enrollment after rename");
      store.pair(store.startPairing().code, "Other phone", "drive");
      await enrolled;
      expect(client.socket.readyState).toBe(WebSocket.OPEN);
      if (action === "revoke") store.revoke(paired.device.id);
      else store.update(paired.device.id, { role: "watch" });
      expect((await client.closed).code).toBe(1008);
      await events.ended;
    } finally { abort.abort(); client.socket.close(); }
  });
}, 10_000);

it("revocation closes an active device's terminal and roster stream without disconnecting another device", async () => {
  await withTestServer({ prefix: "herdr-device-access-", token: "test-device-access", tailscaleOwner: null }, async (app) => {
    const admin = { ...guard, authorization: "Bearer test-device-access" };
    const sockets: WebSocket[] = [];
    const abort = new AbortController();
    let workspaceId: string | undefined;
    try {
      const [cookieA, cookieB] = [await pairViaHttp(app.baseUrl, admin, "A"), await pairViaHttp(app.baseUrl, admin, "B")];
      const { devices } = await (await app.fetch("/api/devices", { headers: admin })).json() as { devices: { id: string; label: string }[] };
      const created = await workspaceCreate({ cwd: app.stateDir, label: "ovis-test-device-revocation" });
      workspaceId = created.workspace.workspace_id;
      const paneId = created.root_pane.pane_id;
      const [a, b] = [await connect(`${app.baseUrl.replace("http:", "ws:")}/ws`, cookieA), await connect(`${app.baseUrl.replace("http:", "ws:")}/ws`, cookieB)];
      sockets.push(a.socket, b.socket);
      for (const client of [a, b]) {
        client.socket.send(JSON.stringify({ type: "attach", pane_id: paneId, cols: 80, rows: 24 }));
        await until(() => client.messages.some((message) => message.type === "pty-data"));
      }
      const events = await app.fetch("/api/machines/events", { headers: { cookie: cookieA }, signal: abort.signal });
      const reader = events.body!.getReader();
      expect((await reader.read()).done).toBe(false);
      const ended = (async () => { while (!(await reader.read()).done) {} })();
      expect((await app.fetch(`/api/devices/${devices.find((device) => device.label === "A")!.id}`, { method: "DELETE", headers: admin })).status).toBe(204);
      expect((await a.closed).code).toBe(1008);
      await ended;
      expect((await app.fetch("/api/session", { headers: { cookie: cookieA } })).status).toBe(401);
      b.socket.send(JSON.stringify({ type: "role", mode: "observe" }));
      await until(() => b.messages.some((message) => message.type === "role-ack" && message.mode === "observe"));
      expect(b.socket.readyState).toBe(WebSocket.OPEN);
      expect((await app.fetch("/api/session", { headers: { cookie: cookieB } })).status).toBe(200);
    } finally {
      abort.abort();
      for (const socket of sockets) socket.close();
      if (workspaceId) await workspaceClose(workspaceId);
    }
  });
}, 10_000);

it.each([false, true])("revoking every device closes each paired client's streams at once, voids every credential, and leaves the token, this PC and the Tailscale login in, also after a restart (Step 2: %s)", async (accountOpensAll) => {
  await withTempDir("herdr-device-revoke-all-", async (root) => {
    const OWNER = "owner@example.com";
    const watch = seedDevice(root, "Watch", "watch");
    const service = new FakeAccountService();
    service.opensAll = true;
    if (accountOpensAll) await registerSnapshotPc(service, { stateDir: root });
    const startServer = () => createServer({
      port: 0, stateDir: root, token: "test-revoke-all", tailscaleOwner: OWNER, accountOpensAll,
      accountService: { url: "https://account.test", fetch: service.fetch },
    });
    let server = startServer();
    let base = `http://127.0.0.1:${server.port}`;
    const admin = { ...guard, authorization: "Bearer test-revoke-all" };
    const tailscale = { ...REMOTE, "tailscale-user-login": OWNER };
    const sockets: WebSocket[] = [];
    const abort = new AbortController();
    let workspaceId: string | undefined;
    const pair = (label: string) => pairViaHttp(base, admin, label, { ...guard, ...REMOTE }, REMOTE);
    try {
      const [cookieA, cookieB] = [await pair("A"), await pair("B")];
      const streamA = await openEvents(base, { ...REMOTE, cookie: cookieA }, abort.signal);
      const owner = await openEvents(base, { authorization: "Bearer test-revoke-all" }, abort.signal);
      const [heardByA, heardByOwner] = [streamA.next(isPairing("C"), "A hears of C"), owner.next(isPairing("C"), "the owner hears of C")];
      const cookieC = await pair("C");
      const [toldA, toldOwner] = await Promise.all([heardByA, heardByOwner]) as [DevicePairedEvent, DevicePairedEvent];
      expect(toldA).toEqual({ type: "device-paired", event_id: expect.stringMatching(/^[0-9a-f]{16}$/), device_id: expect.stringMatching(/^[0-9a-f]{16}$/), label: "C", enrolled_at: expect.any(String) });
      expect(toldOwner).toEqual(toldA);
      const streamC = await openEvents(base, { ...REMOTE, cookie: cookieC }, abort.signal);
      const heardD = [streamA, owner, streamC].map((stream) => stream.next(isPairing("D"), "hears of D"));
      const cookieD = await pair("D");
      const toldD = await Promise.all(heardD);
      expect(toldD.every((event) => event.type === "device-paired" && event.event_id === (toldD[0] as DevicePairedEvent).event_id)).toBe(true);
      expect(pairedLabels(streamC)).toEqual(["D"]);
      expect(pairedLabels(streamA)).toEqual(["B", "C", "D"]);
      const { devices } = await (await fetch(`${base}/api/devices`, { headers: admin })).json() as { devices: { id: string; label: string }[] };
      expect(devices.map((device) => device.label).sort()).toEqual(["A", "B", "C", "D", "Watch"]);

      const created = await workspaceCreate({ cwd: root, label: "herdr-web-ui-test-device-revoke-all" });
      workspaceId = created.workspace.workspace_id;
      const [a, b] = [await connect(`${base.replace("http:", "ws:")}/ws`, cookieA), await connect(`${base.replace("http:", "ws:")}/ws`, cookieB)];
      sockets.push(a.socket, b.socket);
      for (const client of [a, b]) {
        const output = nextMessage(client.socket, (message) => message.type === "pty-data", "terminal output");
        client.socket.send(JSON.stringify({ type: "attach", pane_id: created.root_pane.pane_id, cols: 80, rows: 24 }));
        await output;
      }

      const revokeAll = (headers: Record<string, string>, method = "POST") => fetch(`${base}/api/devices/revoke-all`, { method, headers });
      expect((await revokeAll({ authorization: "Bearer test-revoke-all" })).status).toBe(403);
      expect((await revokeAll({ ...admin, origin: "https://elsewhere.example" })).status).toBe(403);
      const watched = await revokeAll({ ...guard, ...REMOTE, cookie: watch.cookie });
      expect([watched.status, await errorCode(watched)]).toEqual([403, "read_only"]);
      expect((await fetch(`${base}/api/devices/revoke-all/`, { method: "POST", headers: admin })).status).toBe(404);
      expect((await fetch(`${base}/api/devices//revoke-all`, { method: "POST", headers: admin })).status).toBe(404);
      expect((await revokeAll(admin, "GET")).status).toBe(400);
      expect(a.socket.readyState).toBe(WebSocket.OPEN);
      const allCookies = [cookieA, cookieB, cookieC, cookieD, watch.cookie];
      for (const cookie of allCookies) expect((await fetch(`${base}/api/session`, { headers: { ...REMOTE, cookie } })).status).toBe(200);

      const driver = { ...guard, ...REMOTE, cookie: cookieD };
      if (accountOpensAll) {
        await pressInto(service, server.context.services);
        expect(await server.context.services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
        const refused = await revokeAll(driver);
        expect(refused.status).toBe(403);
        expect(await refused.json()).toMatchObject({ error: { code: "local_required" } });
      }
      const closures = Promise.all([a.closed, b.closed, streamA.ended, streamC.ended]);
      const revoked = await revokeAll(accountOpensAll ? admin : driver);
      expect(revoked.status).toBe(200);
      expect((await revoked.json()) as DevicesRevokedAll).toEqual({ revoked: 5 });
      expect(revoked.headers.getSetCookie()).toEqual([DEVICE_COOKIE_CLEARED, CLEAR_LEGACY_DEVICE_COOKIE]);
      const [closedA, closedB] = await closures;
      expect([closedA.code, closedB.code]).toEqual([1008, 1008]);
      for (const cookie of allCookies) expect((await fetch(`${base}/api/session`, { headers: { ...REMOTE, cookie } })).status).toBe(401);
      expect((await (await fetch(`${base}/api/devices`, { headers: admin })).json() as { devices: unknown[] }).devices).toEqual([]);
      expect(JSON.parse(readFileSync(join(root, "devices.json"), "utf8"))).toEqual({ gate_closed_at: expect.any(String), devices: [] });
      expect(owner.events.length).toBeGreaterThan(0);
      expect((await fetch(`${base}/api/session`, { headers: { authorization: "Bearer test-revoke-all" } })).status).toBe(200);
      const authOf = async (headers: Record<string, string>) => ((await (await fetch(`${base}/api/health?scope=bridge`, { headers })).json()) as { auth: { authenticated: boolean; reason?: string } }).auth;
      for (const headers of [{}, tailscale, REMOTE]) expect(await authOf(headers)).toMatchObject({ authenticated: false, reason: "token_required" });
      expect(await authOf({ ...REMOTE, cookie: cookieA })).toMatchObject({ authenticated: false });
      expect((await fetch(`${base}/ws`, { headers: { ...REMOTE, cookie: cookieA } })).status).toBe(401);

      abort.abort();
      await owner.ended;
      server.stop();
      server = startServer();
      base = `http://127.0.0.1:${server.port}`;
      expect((await fetch(`${base}/api/session`, { headers: REMOTE })).status).toBe(401);
      for (const cookie of [cookieA, cookieD, watch.cookie]) expect((await fetch(`${base}/api/session`, { headers: { ...REMOTE, cookie } })).status).toBe(401);
      expect((await fetch(`${base}/api/session`, { headers: { authorization: "Bearer test-revoke-all" } })).status).toBe(200);
      expect((await fetch(`${base}/api/session`, { headers: { ...tailscale, authorization: "Bearer test-revoke-all" } })).status).toBe(200);
      const cookieE = await pair("E");
      expect((await fetch(`${base}/api/session`, { headers: { ...REMOTE, cookie: cookieE } })).status).toBe(200);
    } finally {
      abort.abort();
      for (const socket of sockets) socket.close();
      server.stop();
      if (workspaceId) await workspaceClose(workspaceId);
    }
  });
}, 20_000);

it("revoking every device closes relayed remote terminals through /ws?machine_id=, and one whose upgrade is still pending is never left open", async () => {
  const opened: unknown[] = [];
  const upgrades: Request[] = [];
  const watchers = new Set<() => void>();
  let closedUpstreams = 0;
  let hold: { reached: () => void; released: Promise<void> } | null = null;
  const changed = () => { for (const watcher of watchers) watcher(); };
  const within = (check: () => boolean, label: string, ms = 5000): Promise<void> => check() ? Promise.resolve() : new Promise((resolve, reject) => {
    const timer = setTimeout(() => { watchers.delete(watcher); reject(new Error(`${label}: not within ${ms} ms`)); }, ms);
    const watcher = () => { if (!check()) return; clearTimeout(timer); watchers.delete(watcher); resolve(); };
    watchers.add(watcher);
  });
  const upstream = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(request, instance) {
      if (request.headers.get("authorization") !== "Bearer fictional-remote") return new Response(null, { status: 401 });
      upgrades.push(request);
      const held = hold;
      if (held) { held.reached(); await held.released; }
      return instance.upgrade(request) ? undefined : new Response(null, { status: 426 });
    },
    websocket: { open(ws) { opened.push(ws); changed(); }, message() {}, close() { closedUpstreams += 1; changed(); } },
  });
  const endpoint = spyOn(MachineManager.prototype, "endpoint").mockImplementation((id) =>
    id === "fictional-remote" ? { url: `http://127.0.0.1:${upstream.port}`, token: "fictional-remote" } : undefined);
  try {
    await withTestServer({ prefix: "herdr-device-revoke-all-relay-", token: "test-revoke-all-relay", tailscaleOwner: null, sidecar: false }, async (app) => {
      const admin = { ...guard, authorization: "Bearer test-revoke-all-relay" };
      const relayed = `${app.baseUrl.replace("http:", "ws:")}/ws?machine_id=fictional-remote`;
      const sockets: WebSocket[] = [];
      try {
        const pair = (label: string) => pairViaHttp(app.baseUrl, admin, label, { ...guard, ...REMOTE }, REMOTE);
        const [cookieA, cookieB] = [await pair("A"), await pair("B")];
        const a = await connect(relayed, cookieA);
        sockets.push(a.socket);
        await within(() => opened.length === 1, "A's relay reached the other PC");

        const reached = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        hold = { reached: reached.resolve, released: release.promise };
        const b = new RuntimeSocket(relayed, { headers: { cookie: cookieB } });
        sockets.push(b);
        const bMessages: string[] = [];
        b.addEventListener("message", (event) => bMessages.push(String(event.data)));
        const bClosed = new Promise<CloseEvent>((resolve) => b.addEventListener("close", resolve, { once: true }));
        await reached.promise;
        hold = null;

        const revoked = await app.fetch("/api/devices/revoke-all", { method: "POST", headers: admin });
        expect(revoked.status).toBe(200);
        expect((await revoked.json()) as DevicesRevokedAll).toEqual({ revoked: 2 });
        expect((await a.closed).code).toBe(1008);
        await within(() => closedUpstreams >= 1, "A's connection to the other PC closed");

        release.resolve();
        expect((await raceTimeout(bClosed, "B's late relayed socket was left open")).code).toBe(1008);
        await within(() => opened.length === 2 && closedUpstreams === 2, "B's connection to the other PC closed");
        expect(bMessages.filter((raw) => (JSON.parse(raw) as { type?: string }).type !== "error")).toEqual([]);

        const dialled = upgrades.length;
        for (const cookie of [cookieA, cookieB]) expect((await app.fetch("/ws?machine_id=fictional-remote", { headers: { ...REMOTE, cookie } })).status).toBe(401);
        expect(upgrades.length).toBe(dialled);
      } finally { for (const socket of sockets) socket.close(); }
    });
  } finally { upstream.stop(true); endpoint.mockRestore(); }
});

it("a revocation of every device that cannot be persisted changes nothing, and once it can, every credential issued before is void", async () => {
  await withTempDir("herdr-device-revoke-all-write-", async (root) => {
    const startOptedOut = () => withEnv({ OVIS_ACCOUNT_OPENS_ALL: "0" }, () => createServer({ port: 0, stateDir: root, token: "", tailscaleOwner: null }));
    let server = startOptedOut();
    let base = `http://127.0.0.1:${server.port}`;
    const forwarded = { "x-forwarded-for": "198.51.100.24" };
    const abort = new AbortController();
    const issue = async (code: string) => {
      const response = await fetch(`${base}/api/devices/pair`, { method: "POST", headers: { ...guard, ...forwarded }, body: JSON.stringify({ code }) });
      expect(response.status).toBe(204);
      return response.headers.get("set-cookie")!.split(";")[0]!;
    };
    const session = (headers: Record<string, string>) => fetch(`${base}/api/session`, { headers });
    const revokeAll = () => fetch(`${base}/api/devices/revoke-all`, { method: "POST", headers: guard });
    let failing: ReturnType<typeof failFileSync> | undefined;
    try {
      const owner = await openEvents(base, {}, abort.signal);
      const pairings = () => owner.events.filter((event) => event.type === "device-paired") as DevicePairedEvent[];
      const candidate = await issue(await startCode(base));
      const pendingCode = await startCode(base);
      expect((await session(forwarded)).status).toBe(200);
      failing = failFileSync();
      const failed = await revokeAll();
      expect(failed.status).toBe(500);
      expect(await failed.json()).toMatchObject({ error: { code: "internal_error" } });
      expect((await session(forwarded)).status).toBe(200);
      expect(() => readFileSync(join(root, "devices.json"), "utf8")).toThrow();
      expect((await session({ ...forwarded, cookie: candidate })).status).toBe(500);
      failing.mockRestore();
      const told = owner.next((event) => event.type === "device-paired", "the owner hears of the confirmed device");
      const sibling = await issue(pendingCode);
      expect((await session({ ...forwarded, cookie: candidate })).status).toBe(200);
      expect(((await told) as DevicePairedEvent).device_id).toMatch(/^[0-9a-f]{16}$/);
      expect(pairings()).toHaveLength(1);
      expect((await session({ ...forwarded, cookie: sibling })).status).toBe(401);
      const staleCode = await startCode(base);
      const revoked = await revokeAll();
      expect(revoked.status).toBe(200);
      expect(await revoked.json()).toEqual({ revoked: 1 });
      expect((await session({ ...forwarded, cookie: candidate })).status).toBe(401);
      const stale = await fetch(`${base}/api/devices/pair`, { method: "POST", headers: { ...guard, ...forwarded }, body: JSON.stringify({ code: staleCode }) });
      expect(stale.status).toBe(401);
      expect(await stale.json()).toMatchObject({ error: { code: "invalid_code" } });
      expect((await session(forwarded)).status).toBe(401);
      expect(pairings()).toHaveLength(1);
      expect((await session({})).status).toBe(200);
      abort.abort();
      await owner.ended;
      server.stop();
      server = startOptedOut();
      base = `http://127.0.0.1:${server.port}`;
      expect(JSON.parse(readFileSync(join(root, "devices.json"), "utf8"))).toEqual({ gate_closed_at: expect.any(String), devices: [] });
      expect((await session(forwarded)).status).toBe(401);
      expect((await session({ ...forwarded, cookie: candidate })).status).toBe(401);
      expect((await session({})).status).toBe(200);
    } finally { abort.abort(); failing?.mockRestore(); server.stop(); }
  });
});

it("a corrupt device registry refuses strangers while keeping local recovery and the original file", async () => {
  await withTempDir("herdr-device-recovery-", async (root) => {
    const path = join(root, "devices.json");
    writeFileSync(path, "{broken registry");
    await withTestServer({ stateDir: root, tailscaleOwner: null }, async (app) => {
      expect((await app.fetch("/api/session", { headers: { "x-forwarded-for": "192.0.2.1" } })).status).toBe(401);
      expect((await app.fetch("/api/session")).status).toBe(200);
      const response = await app.fetch("/api/devices/pair/start", { method: "POST", headers: guard });
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: { code: "device_store_unavailable" } });
      expect(readFileSync(path, "utf8")).toBe("{broken registry");
    });
  });
});

it("keeps a forwarded first-pair gate open until a returned cookie is durably confirmed", async () => {
  await withTempDir("herdr-first-pair-proxy-", async (root) => {
    const startServer = () => createServer({ port: 0, stateDir: root, token: "", tailscaleOwner: null, machines: false });
    let server = startServer();
    let base = `http://127.0.0.1:${server.port}`;
    const forwarded = { "x-forwarded-for": "198.51.100.24" };
    const start = () => startCode(base, { origin: base, "x-herdr-machine": "1", ...forwarded });
    const issue = async (code: string) => {
      const response = await fetch(`${base}/api/devices/pair`, { method: "POST", headers: { origin: base, ...guard, ...forwarded }, body: JSON.stringify({ code }) });
      expect(response.status).toBe(204);
      return response.headers.get("set-cookie")!.split(";")[0]!;
    };
    const stranger = () => fetch(`${base}/api/devices`, { headers: forwarded });
    try {
      const droppedCookie = await issue(await start());
      expect((await stranger()).status).toBe(200);
      expect((await (await stranger()).json()).devices).toEqual([]);
      expect(() => readFileSync(join(root, "devices.json"), "utf8")).toThrow();

      const retryCookie = await issue(await start());
      expect((await stranger()).status).toBe(200);
      expect(retryCookie).not.toBe(droppedCookie);
      server.stop();

      server = startServer();
      base = `http://127.0.0.1:${server.port}`;
      expect((await stranger()).status).toBe(200);
      const confirmedCookie = await issue(await start());
      expect((await stranger()).status).toBe(200);
      const fsync = failFileSync();
      try {
        const failed = await fetch(`${base}/api/devices`, { headers: { ...forwarded, cookie: confirmedCookie } });
        expect(failed.status).toBe(500);
        expect(failed.headers.get("content-type")).toContain("application/json");
        expect(await failed.json()).toMatchObject({ error: { code: "internal_error" } });
        expect((await stranger()).status).toBe(200);
        expect(() => readFileSync(join(root, "devices.json"), "utf8")).toThrow();
      } finally { fsync.mockRestore(); }
      expect((await fetch(`${base}/api/devices`, { headers: { ...forwarded, cookie: confirmedCookie } })).status).toBe(200);
      expect((await stranger()).status).toBe(401);
      const registry = JSON.parse(readFileSync(join(root, "devices.json"), "utf8")) as { gate_closed_at: string | null; devices: unknown[] };
      expect(registry.gate_closed_at).not.toBeNull();
      expect(registry.devices).toHaveLength(1);
    } finally { server.stop(); }
  });
});

it("never tells a browser of the device it paired itself, on any stream or push subscription it had before, even from tabs that opened at once", async () => {
  await withTestServer({ prefix: "herdr-self-pair-", token: "test-self-pair", tailscaleOwner: null, pushLoopbackHttp: true }, async (app) => {
    const bearer = { authorization: "Bearer test-self-pair" };
    const abort = new AbortController();
    const [selfPush, otherPush] = [await startFakePushService(), await startFakePushService()];
    const pushed = (label: string) => (push: { payload: { body: string } }) => push.payload.body === `New device paired: ${label}`;
    const issued = /^ovis_stream_([0-9a-f]{32})=1; Path=\/; HttpOnly; SameSite=Strict; Max-Age=31536000$/;
    const selfPair = async (jar: ReturnType<typeof cookieJar>, label: string) => {
      const code = await startCode(app.baseUrl, { ...guard, ...bearer, cookie: jar.header() });
      const response = await app.fetch("/api/devices/pair", { method: "POST", headers: { ...guard, ...bearer, cookie: jar.header() }, body: JSON.stringify({ code, label }) });
      expect(response.status).toBe(204);
      jar.take(response.headers.getSetCookie());
    };
    const otherPair = async (label: string) => {
      const code = await startCode(app.baseUrl, { ...guard, ...bearer });
      expect((await app.fetch("/api/devices/pair", { method: "POST", headers: guard, body: JSON.stringify({ code, label }) })).status).toBe(204);
    };
    const subscribe = (subscription: unknown, cookie: string) => app.fetch("/api/push/subscribe", { method: "POST", headers: { ...guard, ...bearer, cookie }, body: JSON.stringify({ subscription }) });
    try {
      const browser = cookieJar();
      const [tab, otherTab] = await Promise.all([openEvents(app.baseUrl, bearer, abort.signal), openEvents(app.baseUrl, bearer, abort.signal)]);
      for (const stream of [tab, otherTab]) { expect(stream.setCookies).toHaveLength(1); expect(stream.setCookies[0]).toMatch(issued); }
      expect(tab.setCookies[0]!.match(issued)![1]).not.toBe(otherTab.setCookies[0]!.match(issued)![1]);
      browser.take([...tab.setCookies, ...otherTab.setCookies]);
      expect(browser.names()).toHaveLength(2);
      const thirdTab = await openEvents(app.baseUrl, { ...bearer, cookie: browser.header() }, abort.signal);
      expect(thirdTab.setCookies).toEqual([]);
      const ownSubscription = await subscribe(selfPush.subscription, browser.header());
      expect(ownSubscription.status).toBe(204);
      expect(ownSubscription.headers.getSetCookie()).toEqual([]);
      expect(JSON.parse(readFileSync(join(app.stateDir, "push-subscriptions.json"), "utf8"))[0]).toMatchObject({ device_id: null, browser_keys: expect.arrayContaining(browser.names().map((name) => name.slice("ovis_stream_".length))) });

      const other = cookieJar();
      const otherSubscription = await subscribe(otherPush.subscription, "");
      expect(otherSubscription.status).toBe(204);
      expect(otherSubscription.headers.getSetCookie()[0]).toMatch(issued);
      other.take(otherSubscription.headers.getSetCookie());
      const owner = await openEvents(app.baseUrl, { ...bearer, cookie: other.header() }, abort.signal);
      expect(owner.setCookies).toEqual([]);
      const malformed = await openEvents(app.baseUrl, { ...bearer, cookie: `ovis_stream_${"A".repeat(32)}=1; ovis_stream_${"a".repeat(32)}=0; ovis_stream=${"a".repeat(32)}` }, abort.signal);
      expect(malformed.setCookies).toHaveLength(1);
      expect(malformed.setCookies[0]).toMatch(issued);

      const heardSelf = [owner, malformed].map((stream) => stream.next(isPairing("Self"), "another browser hears of Self"));
      const pushedSelf = otherPush.waitFor(pushed("Self"), "the other browser is pushed Self", 5000);
      await selfPair(browser, "Self");
      expect((await app.fetch("/api/devices", { headers: { cookie: browser.header() } })).status).toBe(200);
      const self = (await Promise.all(heardSelf))[0] as DevicePairedEvent;
      await pushedSelf;
      const keysOnly = browser.header().split("; ").filter((pair) => pair.startsWith("ovis_stream_")).join("; ");
      expect(keysOnly.split("; ")).toHaveLength(2);
      expect((await app.fetch("/api/machines/events", { headers: { cookie: keysOnly, "x-forwarded-for": "192.0.2.1" } })).status).toBe(401);
      const tabs = [tab, otherTab, thirdTab];
      const heardBarrier = [...tabs, owner, malformed].map((stream) => stream.next(isPairing("Barrier"), "hears of Barrier"));
      const pushedBarrier = [selfPush, otherPush].map((fake) => fake.waitFor(pushed("Barrier"), "pushed Barrier", 5000));
      await otherPair("Barrier");
      await Promise.all([...heardBarrier, ...pushedBarrier]);
      for (const stream of tabs) expect(pairedLabels(stream)).toEqual(["Barrier"]);
      expect(pairedLabels(owner)).toEqual(["Self", "Barrier"]);
      expect(pairedLabels(malformed)).toEqual(["Self", "Barrier"]);
      expect(selfPush.received.map((push) => push.payload.body)).toEqual(["New device paired: Barrier"]);
      const { devices } = await (await app.fetch("/api/devices", { headers: bearer })).json() as { devices: { id: string; label: string }[] };
      expect(devices.find((entry) => entry.label === "Self")?.id).toBe(self.device_id);

      const heardAgain = owner.next(isPairing("Again"), "the other browser hears of Again");
      const pushedAgain = otherPush.waitFor(pushed("Again"), "the other browser is pushed Again", 5000);
      await selfPair(browser, "Again");
      await Promise.all([heardAgain, pushedAgain]);
      const heardLast = [...tabs, owner].map((stream) => stream.next(isPairing("Last"), "hears of Last"));
      const pushedLast = selfPush.waitFor(pushed("Last"), "pushed Last", 5000);
      await otherPair("Last");
      await Promise.all([...heardLast, pushedLast]);
      for (const stream of tabs) expect(pairedLabels(stream)).toEqual(["Barrier", "Last"]);
      expect(selfPush.received.map((push) => push.payload.body)).toEqual(["New device paired: Barrier", "New device paired: Last"]);
    } finally { abort.abort(); selfPush.stop(); otherPush.stop(); }
  });
});

it("watch credentials cannot mutate HTTP state, read credential files, or elevate local and relayed terminals", async () => {
  await withTempDir("herdr-watch-access-", async (root) => {
    const watch = seedDevice(root, "Watch", "watch");
    await withTestServer({ stateDir: root, token: "test-watch", tailscaleOwner: null, machines: false }, async (app) => {
      const headers = { ...guard, cookie: watch.cookie };
      const sockets: WebSocket[] = [];
      const relays: MachineRelay[] = [];
      const manager = { endpoint: () => ({ url: app.baseUrl, token: "test-watch" }), trackTerminal: () => () => {} } as unknown as MachineManager;
      const proxy = Bun.serve<{ relay: MachineRelay }>({
        port: 0, hostname: "127.0.0.1",
        async fetch(request, instance) {
          const relay = new MachineRelay(manager, "remote", true, (snapshot) => snapshot);
          relays.push(relay);
          await relay.ready;
          if (instance.upgrade(request, { data: { relay } })) return;
          relay.close();
          return new Response(null, { status: 426 });
        },
        websocket: { open(ws) { ws.data.relay.bind(ws); }, message(ws, raw) { ws.data.relay.message(raw); }, close(ws) { ws.data.relay.close(); } },
      });
      try {
        expect((await app.fetch("/api/session", { headers })).status).toBe(200);
        for (const path of ["pane/input", "workspace/create", "tab/create", "tab/rename", "tab/close", "machines/setup", "updates/install", "herdr/update", "portal/start", "portal/stop", "portal/invite"]) {
          expect((await app.fetch(`/api/${path}`, { method: "POST", headers, body: "{}" })).status).toBe(403);
        }
        expect((await app.fetch("/api/preferences", { headers })).status).toBe(200);
        expect((await app.fetch("/api/preferences", { method: "PUT", headers, body: JSON.stringify({ settings: { theme: "light" }, pins: [] }) })).status).toBe(403);
        expect((await app.fetch("/api/herdr-ui", { headers })).status).toBe(200);
        expect((await app.fetch("/api/seen", { headers })).status).toBe(200);
        const told = await app.fetch("/api/seen", { method: "POST", headers, body: JSON.stringify({ pc: "local", epoch: "e", pane: "p", id: 1 }) });
        expect([told.status, await errorCode(told)]).toEqual([403, "read_only"]);
        expect((await app.fetch(`/api/fs/file?path=${encodeURIComponent(join(root, "devices.json"))}`, { headers })).status).toBe(403);
        for (const method of ["GET", "HEAD"]) {
          const response = await app.fetch("/api/machines/pc1/fs/file?path=%2Fetc%2Fhostname", { method, headers: { ...headers, "sec-fetch-site": "cross-site" } });
          expect(response.status).toBe(403);
          if (method === "GET") expect(await errorCode(response)).toBe("read_only");
        }
        for (const path of ["workspace/diff/files", "workspace/diff/file", "workspace/diff/refs", "machines/pc1/workspace/diff/files", "machines/pc1/workspace/diff/file", "machines/pc1/workspace/diff/refs", "machines/local/workspace/diff/file"]) {
          const response = await app.fetch(`/api/${path}?directory=${encodeURIComponent(root)}&path=devices.json`, { headers });
          expect([path, response.status, await errorCode(response)]).toEqual([path, 403, "read_only"]);
        }
        for (const path of ["api//workspace/diff/file", "api/workspace//diff/file", "api/machines/pc1//workspace/diff/file"]) {
          expect((await app.fetch(`/${path}?directory=${encodeURIComponent(root)}&path=devices.json`, { headers })).status).toBe(404);
        }
        for (const path of ["api//fs/file", "api/machines/pc1//fs/file", "api/machines/pc1/fs//file"]) {
          expect((await app.fetch(`/${path}?path=${encodeURIComponent(join(root, "devices.json"))}`, { headers })).status).toBe(404);
        }
        for (const origin of [app.baseUrl, `http://127.0.0.1:${proxy.port}`]) {
          const client = await connect(`${origin.replace("http:", "ws:")}/ws`, watch.cookie);
          sockets.push(client.socket);
          client.socket.send(JSON.stringify({ type: "role", mode: "interact" }));
          await until(() => client.messages.some((m) => m.type === "role-ack" && m.mode === "observe"));
          for (const frame of [{ type: "input", text: "must not type" }, { type: "keys", keys: ["Enter"] }, { type: "resize", cols: 40, rows: 10 }]) {
            const before = client.messages.filter((m) => m.type === "error").length;
            client.socket.send(JSON.stringify({ ...frame, pane_id: "absent" }));
            await until(() => client.messages.filter((m) => m.type === "error").length > before);
            expect(client.messages.filter((m) => m.type === "error").at(-1)).toMatchObject({ code: "read_only" });
          }
          client.socket.send(JSON.stringify({ type: "submit", id: 1, pane_id: "absent", text: "no", payload: "no" }));
          await until(() => client.messages.some((m) => m.type === "submit-result"));
          expect(client.messages.find((m) => m.type === "submit-result")).toMatchObject({ ok: false, code: "read_only" });
        }
      } finally {
        for (const socket of sockets) socket.close();
        for (const relay of relays) relay.close();
        proxy.stop(true);
      }
    });
  });
});

it("a route spelled with a trailing, doubled or encoded slash is no route, for a watching and a driving device alike", async () => {
  await withWatchDrive("test-route-spelling", async ({ base, watch, drive }) => {
    const query = "?workspace_id=w1&agent=pi";
    const spellings = [
      "api/sessions/history/", "api/sessions//history", "api/sessions%2Fhistory", "api/sessions%2fhistory", "api/machines/local/sessions/history/",
      "api/machines/pc1/sessions/history/", "api/machines/pc1/sessions//history", "api/machines/pc1//sessions/history", "api/machines/pc1/sessions%2Fhistory",
      "api/machines/pc1/workspace/directories/", "api/machines/pc1/pane/commands/",
    ];
    for (const [label, headers] of [["watch", watch], ["drive", drive]] as const) {
      for (const path of spellings) expect([label, path, (await fetch(`${base}/${path}${query}`, { headers })).status]).toEqual([label, path, 404]);
    }
    for (const path of ["api/sessions/history", "api/machines/local/sessions/history", "api/machines/pc1/sessions/history"]) {
      const response = await fetch(`${base}/${path}${query}`, { headers: watch });
      expect([path, response.status, await errorCode(response)]).toEqual([path, 403, "read_only"]);
    }
    const absent = await fetch(`${base}/api/sessions/history?workspace_id=ovis-test-absent&agent=pi`, { headers: drive });
    expect([absent.status, await errorCode(absent)]).toEqual([404, "workspace_not_found"]);
    expect((await fetch(`${base}/api/machines/pc1/sessions/history${query}`, { headers: drive })).status).toBe(503);
  });
});

it("a pane's command rows are refused to a watching device on this PC, its alias and another PC's route, as a folder's are, and answered for a driving one (#2132)", async () => {
  await withWatchDrive("test-pane-commands", async ({ base, watch, drive }) => {
    const query = "?pane_id=ovis-test-absent:p1";
    for (const path of ["api/pane/commands", "api/machines/local/pane/commands", "api/machines/pc1/pane/commands"]) {
      const response = await fetch(`${base}/${path}${query}`, { headers: watch });
      expect([path, response.status, await errorCode(response)]).toEqual([path, 403, "read_only"]);
    }
    for (const path of ["api/pane/commands", "api/machines/local/pane/commands"]) {
      const response = await fetch(`${base}/${path}${query}`, { headers: drive });
      expect([path, response.status, await errorCode(response)]).toEqual([path, 404, "pane_not_found"]);
    }
    expect((await fetch(`${base}/api/machines/pc1/pane/commands${query}`, { headers: drive })).status).toBe(503);
  });
});

it("the paths under a pane's folder and a plugin run's output are refused to a watching device on this PC, its alias and another PC's route, and answered for a driving one (#2244)", async () => {
  await withWatchDrive("test-pane-files", async ({ base, watch, drive }) => {
    const routes = [
      ["pane/files?pane_id=ovis-test-absent:p1&q=commands", "pane_not_found"],
      ["plugin/action?plugin_id=ovis-test-absent&log_id=plugin-log-1", "plugin_log_not_found"],
      ["pane/docs?pane_id=ovis-test-absent:p1", "pane_not_found"],
    ] as const;
    for (const [route] of routes) for (const prefix of ["api", "api/machines/local", "api/machines/pc1"]) {
      const response = await fetch(`${base}/${prefix}/${route}`, { headers: watch });
      expect([`${prefix}/${route}`, response.status, await errorCode(response)]).toEqual([`${prefix}/${route}`, 403, "read_only"]);
    }
    for (const prefix of ["api", "api/machines/local"]) for (const [route, code] of routes) {
      const response = await fetch(`${base}/${prefix}/${route}`, { headers: drive });
      expect([prefix, route, response.status, await errorCode(response)]).toEqual([prefix, route, 404, code]);
    }
    for (const [route] of routes) expect((await fetch(`${base}/api/machines/pc1/${route}`, { headers: drive })).status).toBe(503);
  });
});

it("a repository's checkouts are refused to a watching device on this PC, its alias and another PC's route, and answered for a driving one (#2250)", async () => {
  await withWatchDrive("test-worktree-list", async ({ base, watch, drive }) => {
    const listRoute = "worktree/list?workspace_id=ovis-test-absent";
    const invRoute = "worktree/inventory?workspace_id=ovis-test-absent";
    for (const route of [listRoute, invRoute]) for (const prefix of ["api", "api/machines/local", "api/machines/pc1"]) {
      const response = await fetch(`${base}/${prefix}/${route}`, { headers: watch });
      expect([`${prefix}/${route}`, response.status, await errorCode(response)]).toEqual([`${prefix}/${route}`, 403, "read_only"]);
    }
    for (const prefix of ["api", "api/machines/local"]) {
      const response = await fetch(`${base}/${prefix}/${listRoute}`, { headers: drive });
      expect([prefix, response.status, await errorCode(response)]).toEqual([prefix, 404, "workspace_not_found"]);
      const inventory = await fetch(`${base}/${prefix}/${invRoute}`, { headers: drive });
      expect([prefix, inventory.status, ((await inventory.json()) as { entries: { error?: { code: string } }[] }).entries.map((entry) => entry.error?.code)]).toEqual([prefix, 200, ["workspace_not_found"]]);
    }
    for (const route of [listRoute, invRoute]) expect((await fetch(`${base}/api/machines/pc1/${route}`, { headers: drive })).status).toBe(503);
  });
});

it("revoking a paired device removes its persistent push subscription", async () => {
  await withTestServer({ prefix: "herdr-device-push-", token: "test-push-owner", tailscaleOwner: null, machines: false, pushLoopbackHttp: true }, async (app) => {
    const fake = await startFakePushService();
    const admin = { ...guard, authorization: "Bearer test-push-owner" };
    try {
      const code = await startCode(app.baseUrl, admin);
      const paired = await app.fetch("/api/devices/pair", { method: "POST", headers: guard, body: JSON.stringify({ code }) });
      const cookie = paired.headers.get("set-cookie")!.split(";")[0]!;
      expect((await app.fetch("/api/push/subscribe", { method: "POST", headers: { ...guard, cookie }, body: JSON.stringify({ subscription: fake.subscription }) })).status).toBe(204);
      const { devices } = await (await app.fetch("/api/devices", { headers: admin })).json() as { devices: { id: string }[] };
      const id = devices[0]!.id;
      expect(JSON.parse(readFileSync(join(app.stateDir, "push-subscriptions.json"), "utf8"))[0].device_id).toBe(id);
      expect((await app.fetch(`/api/devices/${id}`, { method: "DELETE", headers: admin })).status).toBe(204);
      expect((await app.fetch("/api/session", { headers: { cookie } })).status).toBe(401);
      expect(JSON.parse(readFileSync(join(app.stateDir, "push-subscriptions.json"), "utf8"))).toEqual([]);
      expect((await app.fetch("/api/push/test", { method: "POST", headers: admin, body: JSON.stringify({ endpoint: fake.subscription.endpoint }) })).status).toBe(404);
    } finally { fake.stop(); }
  });
});

it.each([
  ["single device", true], ["all devices", true], ["single device", false], ["all devices", false],
] as const)("returns an error when revocation of %s cannot be persisted, then allows a retry (Step 2: %s)", async (target, accountOpensAll) => {
  await withTempDir("herdr-device-write-", async (root) => {
    const paired = seedDevice(root, "Phone", "drive");
    await withTestServer({ stateDir: root, token: "test-write", tailscaleOwner: null, machines: false, accountOpensAll }, async (app) => {
      const revoke = (headers: Record<string, string> = {}) => app.fetch(`/api/devices/${target === "all devices" ? "revoke-all" : paired.device.id}`, {
        method: target === "all devices" ? "POST" : "DELETE", headers: { ...guard, authorization: "Bearer test-write", ...headers },
      });
      const fsync = failFileSync();
      try {
        const failed = await revoke();
        expect([failed.status, await errorCode(failed)]).toEqual([500, "internal_error"]);
        expect(new DeviceStore(root).match(paired.token)).not.toBeNull();
      } finally { fsync.mockRestore(); }
      if (accountOpensAll) {
        const remote = await revoke(REMOTE);
        expect([remote.status, await errorCode(remote)]).toEqual([403, "strict"]);
      }
      expect((await revoke()).status).toBe(target === "all devices" ? 200 : 204);
      expect(new DeviceStore(root).match(paired.token)).toBeNull();
    });
  });
});

it("never announces a pairing to a stream that came in through the open LAN: it ends with the gate, before any news", async () => {
  await withTestServer({ prefix: "herdr-open-stream-", tailscaleOwner: null }, async (app) => {
    const abort = new AbortController();
    const pair = (label: string) => pairViaHttp(app.baseUrl, guard, label, { ...guard, ...REMOTE }, REMOTE);
    try {
      const [open, local] = [await openEvents(app.baseUrl, REMOTE, abort.signal), await openEvents(app.baseUrl, {}, abort.signal)];
      const heardFirst = local.next(isPairing("First"), "this PC hears of First");
      await pair("First");
      await heardFirst;
      expect((await app.fetch("/api/session", { headers: REMOTE })).status).toBe(401);
      await raceTimeout(open.ended, "the open stream outlived the gate");
      expect(pairedLabels(open)).toEqual([]);
      expect(await (await app.fetch("/api/devices/revoke-all", { method: "POST", headers: guard })).json()).toEqual({ revoked: 1 } satisfies DevicesRevokedAll);
      const heardSecond = local.next(isPairing("Second"), "this PC hears of Second");
      await pair("Second");
      await heardSecond;
      const barrier = local.next((event) => event.type === "preferences" && event.preferences.settings["theme"] === "light", "this PC hears the barrier");
      expect((await app.fetch("/api/preferences", { method: "PUT", headers: guard, body: JSON.stringify({ settings: { theme: "light" } }) })).status).toBe(200);
      await barrier;
      expect(open.events.filter((event) => event.type === "device-paired" || event.type === "preferences" && event.preferences.settings["theme"] === "light")).toEqual([]);
      expect(pairedLabels(local)).toEqual(["First", "Second"]);
    } finally { abort.abort(); }
  });
});

it("a script pairs for its token in JSON and authenticates with Authorization: Device under the cookie's role, last-seen and revocation (#2744)", async () => {
  await withTestServer({ prefix: "ovis-device-header-", token: "configured", tailscaleOwner: null, machines: false, sidecar: false }, async (app) => {
    const admin = { ...guard, authorization: "Bearer configured" };
    const code = () => startCode(app.baseUrl, admin);
    const browser = await app.fetch("/api/devices/pair", { method: "POST", headers: guard, body: JSON.stringify({ code: await code(), label: "Browser" }) });
    expect(browser.status).toBe(204);
    expect(await browser.text()).toBe("");
    const browserCookie = browser.headers.get("set-cookie")!.split(";")[0]!;
    expect(browserCookie).toStartWith("ovis_device=");
    expect((await app.fetch("/api/session", { headers: { cookie: browserCookie } })).status).toBe(200);

    const paired = await app.fetch("/api/devices/pair", { method: "POST", headers: { ...guard, accept: "application/json" }, body: JSON.stringify({ code: await code(), label: "Script" }) });
    expect(paired.status).toBe(200);
    expect(paired.headers.get("cache-control")).toBe("no-store");
    const { token } = await paired.json() as { token: string };
    expect(token).toMatch(/^\S{16,}$/);
    expect(paired.headers.get("set-cookie")).toContain(`ovis_device=${encodeURIComponent(token)}`);

    const session = (authorization: string) => app.fetch("/api/session", { headers: { authorization } });
    const listed = async () => ((await (await app.fetch("/api/devices", { headers: admin })).json()) as { devices: { id: string; label: string; last_seen_at: string | null }[] }).devices.find((d) => d.label === "Script")!;
    expect((await listed()).last_seen_at).toBeNull();
    expect((await session(`Device ${token}`)).status).toBe(200);
    expect((await session(`device ${token}`)).status).toBe(200);
    expect((await listed()).last_seen_at).not.toBeNull();
    expect((await session(`Device ${token}x`)).status).toBe(401);
    expect((await session(`Bearer ${token}`)).status).toBe(401);
    const { devices } = await (await app.fetch("/api/devices", { headers: { authorization: `Device ${token}` } })).json() as { devices: { label: string; current: boolean }[] };
    expect(devices.find((d) => d.current)?.label).toBe("Script");

    const id = (await listed()).id;
    const startAs = (authorization: string) => app.fetch("/api/devices/pair/start", { method: "POST", headers: { ...guard, authorization } });
    expect((await startAs(`Device ${token}`)).status).toBe(200);
    app.server.context.services.devices.update(id, { role: "watch" });
    const refused = await startAs(`Device ${token}`);
    expect([refused.status, await errorCode(refused)]).toEqual([403, "read_only"]);
    expect((await app.fetch(`/api/devices/${id}`, { method: "DELETE", headers: admin })).status).toBe(204);
    expect((await session(`Device ${token}`)).status).toBe(401);
  });
});

it("a device downgraded to watch while its relayed /ws?machine_id= upgrade is pending is ended at admission, not left driving", async () => {
  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const closedUpstream = Promise.withResolvers<void>();
  const forwarded: string[] = [];
  const upstream = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(request, instance) {
      reached.resolve();
      await released.promise;
      return instance.upgrade(request) ? undefined : new Response(null, { status: 426 });
    },
    websocket: { open() {}, message(_ws, raw) { forwarded.push(String(raw)); }, close() { closedUpstream.resolve(); } },
  });
  const endpoint = spyOn(MachineManager.prototype, "endpoint").mockImplementation((id) =>
    id === "fictional-remote" ? { url: `http://127.0.0.1:${upstream.port}`, token: "fictional-remote" } : undefined);
  try {
    await withTestServer({ prefix: "ovis-device-downgrade-relay-", token: "test-downgrade-relay", tailscaleOwner: null, sidecar: false }, async (app) => {
      const admin = { ...guard, authorization: "Bearer test-downgrade-relay" };
      let socket: WebSocket | undefined;
      try {
        const cookie = await pairViaHttp(app.baseUrl, admin, "Phone", { ...guard, ...REMOTE }, REMOTE);
        const { devices } = await (await app.fetch("/api/devices", { headers: { ...REMOTE, cookie } })).json() as { devices: { id: string; current: boolean }[] };
        const id = devices.find((device) => device.current)!.id;
        socket = new RuntimeSocket(`${app.baseUrl.replace("http:", "ws:")}/ws?machine_id=fictional-remote`, { headers: { cookie } });
        const closed = new Promise<CloseEvent>((resolve) => socket!.addEventListener("close", resolve, { once: true }));
        await reached.promise;
        app.server.context.services.devices.update(id, { role: "watch" });
        released.resolve();
        socket.addEventListener("open", () => socket!.send(JSON.stringify({ type: "attach", pane_id: "remote-pane", cols: 80, rows: 24, receipt_resume_id: crypto.randomUUID() })), { once: true });
        expect((await raceTimeout(closed, "the downgraded socket was left open")).code).toBe(1008);
        await closedUpstream.promise;
        expect(forwarded).toEqual([]);
      } finally { socket?.close(); }
    });
  } finally { upstream.stop(true); endpoint.mockRestore(); }
}, 15_000);

it("a script's first pairing on a fresh install is kept at once, so its token still works after a restart (#2744)", async () => {
  await withTempDir("ovis-device-header-first-", async (stateDir) => {
    const startServer = () => createServer({ port: 0, hostname: "127.0.0.1", stateDir, token: "configured", tailscaleOwner: null, machines: false, sidecar: false });
    let app = startServer();
    try {
      const code = await startCode(`http://127.0.0.1:${app.port}`, { ...guard, authorization: "Bearer configured" });
      const paired = await fetch(`http://127.0.0.1:${app.port}/api/devices/pair`, { method: "POST", headers: { ...guard, accept: "application/json" }, body: JSON.stringify({ code, label: "Script" }) });
      expect(paired.status).toBe(200);
      const { token } = await paired.json() as { token: string };
      const registry = JSON.parse(readFileSync(join(stateDir, "devices.json"), "utf8")) as { gate_closed_at: string | null; devices: { label: string }[] };
      expect(registry.devices.map((d) => d.label)).toEqual(["Script"]);
      expect(registry.gate_closed_at).not.toBeNull();
      app.stop();
      app = startServer();
      expect((await fetch(`http://127.0.0.1:${app.port}/api/session`, { headers: { authorization: `Device ${token}` } })).status).toBe(200);
    } finally { app.stop(); }
  });
});

it("a PC in no account lets a revoked key pair again with a code started through the relay, which clears its tombstone", async () => {
  await withTempDir("ovis-relay-repair-", async (stateDir) => {
    const store = new DeviceStore(stateDir);
    const { publicKey } = await generateRelayKey();
    const first = store.pairRelay(store.startPairing().code, "Relay phone", publicKey);
    if (!first) throw new Error("Expected relay enrollment");
    store.revoke(first.device.id);
    expect(store.isTombstoned(publicKey)).toBe(true);
    const again = store.pairRelay(store.startPairing(Date.now(), { remote: true, startedBy: null, memberRequired: false }).code, "Relay phone", publicKey);
    expect(again?.device.label).toBe("Relay phone");
    expect(new DeviceStore(stateDir).isTombstoned(publicKey)).toBe(false);
  });
});

it("a PC in no account still refuses, with a code started through the relay, a key its account removed", async () => {
  await withTempDir("ovis-relay-account-removed-", async (stateDir) => {
    const { publicKey } = await generateRelayKey();
    writeFileSync(join(stateDir, "account-tombstones.json"), JSON.stringify({ v: 1, tombstones: [{ key: publicKey, account: "acct_1", record_id: "r1", removed_at: "2026-11-01T00:00:00.000Z" }] }), { mode: 0o600 });
    const store = new DeviceStore(stateDir);
    expect(store.pairRelay(store.startPairing(Date.now(), { remote: true, startedBy: null, memberRequired: false }).code, "Phone", publicKey)).toBeNull();
    expect(store.isTombstoned(publicKey)).toBe(true);
  });
});

it("a PC in no account whose tombstone file will not parse refuses a code started through the relay", async () => {
  await withTempDir("ovis-relay-tombstones-broken-", async (stateDir) => {
    writeFileSync(join(stateDir, "account-tombstones.json"), "{broken", { mode: 0o600 });
    const store = new DeviceStore(stateDir);
    const { publicKey } = await generateRelayKey();
    expect(store.pairRelay(store.startPairing(Date.now(), { remote: true, startedBy: null, memberRequired: false }).code, "Phone", publicKey)).toBeNull();
  });
});

it("a key re-paired on a PC in no account with a code another device started stays when its tombstone comes back", async () => {
  await withTempDir("ovis-relay-repair-starter-", async (stateDir) => {
    const store = new DeviceStore(stateDir);
    const [{ publicKey: starterKey }, { publicKey }] = [await generateRelayKey(), await generateRelayKey()];
    const starter = store.pairRelay(store.startPairing().code, "Laptop", starterKey);
    const first = store.pairRelay(store.startPairing().code, "Phone", publicKey);
    if (!starter || !first) throw new Error("Expected relay enrollment");
    store.revoke(first.device.id);
    const tombstones = readFileSync(join(stateDir, "account-tombstones.json"));
    const later = Date.now() + 1_000;
    expect(store.pairRelay(store.startPairing(later, { remote: true, startedBy: starter.device.id, memberRequired: false }).code, "Phone", publicKey, later)).not.toBeNull();
    writeFileSync(join(stateDir, "account-tombstones.json"), tombstones, { mode: 0o600 });
    expect(new DeviceStore(stateDir).hasKey(publicKey)).toBe(true);
  });
});

it("POST /api/devices/pair/cancel takes back the pending code, so it pairs nothing", async () => {
  await withTestServer({ prefix: "herdr-device-cancel-", token: "test-device-cancel", tailscaleOwner: null }, async (app) => {
    const admin = { ...guard, authorization: "Bearer test-device-cancel" };
    const code = await startCode(app.baseUrl, admin);
    expect((await app.fetch("/api/devices/pair/cancel", { method: "POST", headers: { authorization: admin.authorization } })).status).toBe(403);
    expect((await app.fetch("/api/devices/pair/cancel", { method: "POST", headers: admin })).status).toBe(200);
    expect((await app.fetch("/api/devices/pair", { method: "POST", headers: guard, body: JSON.stringify({ code, label: "Too late" }) })).status).not.toBe(204);
  });
});

it("POST /api/devices/pair/cancel with a code ends only that pairing, not one started after it", async () => {
  await withTestServer({ prefix: "herdr-device-cancel-own-", token: "test-device-cancel-own", tailscaleOwner: null }, async (app) => {
    const admin = { ...guard, authorization: "Bearer test-device-cancel-own" };
    const [shown, newer] = [await startCode(app.baseUrl, admin), await startCode(app.baseUrl, admin)];
    const stale = await app.fetch("/api/devices/pair/cancel", { method: "POST", headers: admin, body: JSON.stringify({ code: shown }) });
    expect(stale.status).toBe(200);
    expect(await stale.json()).toEqual({ ok: true, cancelled: false });
    expect((await app.fetch("/api/devices/pair", { method: "POST", headers: guard, body: JSON.stringify({ code: newer, label: "Newer" }) })).ok).toBe(true);
    const third = await startCode(app.baseUrl, admin);
    expect(await (await app.fetch("/api/devices/pair/cancel", { method: "POST", headers: admin, body: JSON.stringify({ code: third }) })).json()).toEqual({ ok: true, cancelled: true });
    expect((await app.fetch("/api/devices/pair", { method: "POST", headers: guard, body: JSON.stringify({ code: third, label: "Too late" }) })).ok).toBe(false);
  });
});

it("ends an events stream the open LAN let in once the gate closes, and refuses its next one", async () => {
  await withTestServer({ prefix: "ovis-open-stream-", tailscaleOwner: null, sidecar: false }, async (app) => {
    const stranger = { "x-forwarded-for": "192.168.0.20" };
    const abort = new AbortController();
    try {
      const events = await openEvents(app.baseUrl, stranger, abort.signal);
      await events.next((event) => event.type === "machines", "initial roster");
      app.server.context.services.devices.closeGate();
      await raceTimeout(events.ended, "the open stream outlived the gate");
      expect((await app.fetch("/api/machines/events", { headers: stranger })).status).toBe(401);
    } finally { abort.abort(); }
  });
}, 15_000);

it("ends a socket the open LAN let in once the first device is paired, and refuses its next one", async () => {
  await withTestServer({ prefix: "ovis-open-socket-", tailscaleOwner: null, machines: false, sidecar: false }, async (app) => {
    const stranger = { "x-forwarded-for": "192.168.0.20" };
    const open = () => {
      const socket = new RuntimeSocket(`${app.baseUrl.replace("http:", "ws:")}/ws`, { headers: stranger });
      const closed = new Promise<CloseEvent>((resolve) => socket.addEventListener("close", resolve, { once: true }));
      const opened = new Promise<boolean>((resolve) => {
        socket.addEventListener("open", () => resolve(true), { once: true });
        socket.addEventListener("error", () => resolve(false), { once: true });
      });
      return { socket, opened, closed };
    };
    const sockets: WebSocket[] = [];
    try {
      const health = async () => (await (await app.fetch("/api/health", { headers: stranger })).json() as { auth: { authenticated: boolean; via?: string } }).auth;
      expect(await health()).toMatchObject({ authenticated: true, via: "open" });
      const first = open();
      sockets.push(first.socket);
      expect(await first.opened).toBe(true);
      const store = app.server.context.services.devices;
      const phone = store.pair(store.startPairing().code, "Phone", "drive")!;
      expect([store.gated, first.socket.readyState]).toEqual([false, WebSocket.OPEN]);
      store.match(phone.token);
      const ended = await raceTimeout(first.closed, "the open socket outlived the gate");
      expect([ended.code, ended.reason]).toEqual([1008, "Pairing required"]);
      expect(await health()).toMatchObject({ authenticated: false });
      const second = open();
      sockets.push(second.socket);
      expect(await second.opened).toBe(false);
    } finally { for (const socket of sockets) socket.close(); }
  });
}, 15_000);

it("a pairing code the open LAN started does not pair once the first device closed the gate", async () => {
  await withTestServer({ prefix: "ovis-open-code-", tailscaleOwner: null, machines: false, sidecar: false }, async (app) => {
    const stranger = { ...guard, "x-forwarded-for": "192.168.0.20" };
    const store = app.server.context.services.devices;
    const phone = store.pair(store.startPairing().code, "Phone", "drive")!;
    const code = await startCode(app.baseUrl, stranger);
    store.match(phone.token);
    expect(store.gated).toBe(true);
    const redeemed = await app.fetch("/api/devices/pair", { method: "POST", headers: stranger, body: JSON.stringify({ code, label: "Stranger" }) });
    expect([redeemed.ok, redeemed.headers.get("set-cookie")]).toEqual([false, null]);
    expect(store.list(null).map((device) => device.label)).toEqual(["Phone"]);
  });
});
