import { expect, it, spyOn } from "bun:test";
import { appBuild } from "./app-revision.ts";
import * as bridge from "./bridge.ts";
import type { SocketData } from "./core/index.ts";
import { handleRequest, type ServerContext } from "./dispatch.ts";
import * as herdr from "./herdr/client.ts";
import * as discovery from "./herdr-discovery.ts";
import type { MachineRelay } from "./machine-relay.ts";
import { MachineManager } from "./machines.ts";
import { PortalService } from "./portal.ts";
import { withTempDir, withTestServer, type TestServerHandle, type TestServerOptions } from "./server-test-helpers.ts";

const BRIDGE_ID = {
  pid: 42, managed_remote: false, bridge_protocol: 1, bundle_version: "43",
  socket_path: "/fixture/core.sock", socket_id: "1:2",
  herdr: { version: "fixture", protocol: 22, runtime: "herdr-core" as const },
};
const PING_REPLY = { version: "fixture", protocol: 22, terminal_attach: false, terminal_mirror: true };
const PORTAL_VOUCHED = { "x-portal-proof": "fixture", "x-portal-user": "visitor", "x-portal-auth": "credential" };

const withApp = <T>(opts: Omit<TestServerOptions, "port">, fn: (h: TestServerHandle) => Promise<T>) =>
  withTestServer({ tailscaleOwner: null, machines: false, sidecar: false, ...opts }, fn);

const withPortalApp = <T>(
  opts: Omit<TestServerOptions, "port" | "stateDir" | "portal">,
  vouch: boolean | ((v: string) => boolean),
  fn: (h: TestServerHandle, portal: PortalService) => Promise<T>,
) => withTempDir("ovis-dispatch-portal-", async (stateDir) => {
  const portal = new PortalService({ stateDir });
  const proof = typeof vouch === "function" ? spyOn(portal, "vouches").mockImplementation(vouch) : spyOn(portal, "vouches").mockReturnValue(vouch);
  const role = spyOn(portal, "roleFor").mockReturnValue("drive");
  try { return await withApp({ stateDir, portal, ...opts }, (h) => fn(h, portal)); }
  finally { proof.mockRestore(); role.mockRestore(); await portal.shutdown(); }
});

const pairDevice = (h: TestServerHandle, role: "watch" | "drive", label = "Fixture device") => {
  const store = h.server.context.services.devices;
  const device = store.pair(store.startPairing().code, label, role);
  if (!device) throw new Error("Fixture pairing failed");
  return device;
};

const makeCtx = (h: TestServerHandle, address = "127.0.0.1", extra: Partial<ServerContext> = {}): ServerContext => ({
  ...h.server.context, requestIP: () => ({ address }), timeout() {},
  upgrade() { throw new Error("Unexpected WebSocket upgrade"); }, ...extra,
});

const relayPeer = (id: string, role: "drive" | "watch", sessionId = "session-a", label = "Relay") =>
  ({ kind: "relay" as const, device: { id, label, role }, sessionId, serverId: "0123456789abcdef0123456789abcdef", key: "" });

it("gates bridge discovery on bearer/owner auth and dispatches fake-socket requests", async () => {
  const sessions = [{ socket_path: "/home/fixture/.config/herdr/herdr.sock", label: "Default session" }];
  const identity = spyOn(bridge, "bridgeIdentity").mockResolvedValue(BRIDGE_ID);
  const discover = spyOn(discovery, "discoverHerdrSessions").mockResolvedValue(sessions);
  const ping = spyOn(herdr, "ping").mockResolvedValue(PING_REPLY);
  try {
    await withApp({ token: "owner-token", bridgeToken: "bridge-token" }, async (h) => {
      const get = (path: string, token: string) => h.fetch(path, { headers: { authorization: `Bearer ${token}` } });
      expect((await get("/api/bridge?discover=herdr", "wrong")).status).toBe(401);
      expect(await (await get("/api/bridge", "bridge-token")).json()).not.toHaveProperty("found_herdr_sessions");
      expect(discover).not.toHaveBeenCalled();
      expect(await (await get("/api/bridge?discover=herdr", "bridge-token")).json()).toMatchObject({ herdr: { runtime: "herdr-core" }, found_herdr_sessions: sessions });
      expect((await h.fetch("/api/bridge?discover=herdr", { headers: { cookie: `ovis_device=${pairDevice(h, "watch", "Watcher").token}` } })).status).toBe(403);
    });

    await withApp({ token: "" }, async (h) => {
      for (const [path, status] of [["/api/health", 200], ["/api/nope", 404]] as const) {
        const request = new Request(h.url(path), { headers: { host: `127.0.0.1:${h.server.port}` } });
        const timeouts: Array<{ request: Request; seconds: number }> = [];
        const res = await handleRequest(request, makeCtx(h, "127.0.0.1", { timeout: (r, s) => { timeouts.push({ request: r, seconds: s }); } }));
        expect([res?.status, timeouts]).toEqual([status, [{ request, seconds: 60 }]]);
        expect(res?.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
      }
    });
  } finally { identity.mockRestore(); discover.mockRestore(); ping.mockRestore(); }
});

it.each(["paired owner", "tailscale owner", "open LAN visitor", "watching device", "portal visitor"])("discovers sessions on a tokenless installation only for the owner: %s", async (principal) => {
  const identity = spyOn(bridge, "bridgeIdentity").mockResolvedValue(BRIDGE_ID);
  const discover = spyOn(discovery, "discoverHerdrSessions").mockResolvedValue([]);
  try {
    await withPortalApp({ token: "", bridgeToken: "bridge-token" }, principal === "portal visitor", async (h) => {
      const tailnet = spyOn(h.server.context.services, "identityOf").mockResolvedValue({ owner: "owner@example.com", tagged: false, soleLogin: null, dnsName: null, tailnetIp: null });
      try {
        const headers = new Headers({ host: `127.0.0.1:${h.server.port}` });
        let address = "192.0.2.10";
        if (principal === "paired owner" || principal === "watching device") headers.set("cookie", `ovis_device=${pairDevice(h, principal === "watching device" ? "watch" : "drive").token}`);
        if (principal === "tailscale owner") { address = "127.0.0.1"; headers.set("tailscale-user-login", "owner@example.com"); headers.set("x-forwarded-for", "100.64.0.1"); }
        if (principal === "portal visitor") { address = "127.0.0.1"; for (const [k, v] of Object.entries(PORTAL_VOUCHED)) headers.set(k, v); }
        const ctx = makeCtx(h, address);
        const get = (path: string, extra?: Record<string, string>) => {
          const sent = new Headers(headers);
          for (const [k, v] of Object.entries(extra ?? {})) sent.set(k, v);
          return handleRequest(new Request(h.url(path), { headers: sent }), ctx);
        };
        const res = await get("/api/bridge?discover=herdr");
        if (principal === "paired owner" || principal === "tailscale owner") {
          expect(res?.status).toBe(200);
          expect(await res!.json()).toMatchObject({ herdr: { runtime: "herdr-core" }, found_herdr_sessions: [] });
          expect(discover).toHaveBeenCalledTimes(1);
          expect((await get("/api/bridge"))?.status).toBe(401);
        } else {
          expect([401, 403]).toContain(res?.status ?? 0);
          expect(discover).not.toHaveBeenCalled();
        }
        expect((await get("/api/bridge?discover=herdr", { authorization: "Bearer bridge-token" }))?.status).toBe(200);
      } finally { tailnet.mockRestore(); }
    });
  } finally { identity.mockRestore(); discover.mockRestore(); }
});

it("uses only the relay principal, ignoring cookies, bridge tokens, Tailscale and Portal headers", async () => {
  await withPortalApp({ token: "shared-token", bridgeToken: "bridge-token" }, true, async (h, portal) => {
    const cookie = pairDevice(h, "drive", "Driving cookie");
    const cookieMatch = spyOn(h.server.context.services.devices, "match").mockImplementation(() => { throw new Error("Relay must not inspect cookies"); });
    const identity = spyOn(h.server.context.services, "identityOf").mockImplementation(() => { throw new Error("Relay must not inspect Tailscale"); });
    const proof = spyOn(portal, "vouches").mockReturnValue(true);
    const principalId = "0123456789abcdef";
    const ctx = makeCtx(h, "127.0.0.1", {
      peer: relayPeer(principalId, "watch", "session-a", "Relay watcher"),
      requestIP: () => { throw new Error("Relay must not inspect the socket"); },
      upgrade: (_req, { data }) => { expect([data.readOnly, data.bridge, data.deviceId]).toEqual([true, false, principalId]); return true; },
    });
    const headers = {
      cookie: `ovis_device=${cookie.token}; ovis_token=shared-token`, authorization: "Bearer shared-token",
      "tailscale-user-login": "owner@example.com", "x-forwarded-for": "100.64.0.1",
      "x-portal-proof": "valid-portal-proof", "x-portal-user": "owner", "x-portal-auth": "credential",
      origin: "https://relay.ovis.invalid", "x-herdr-machine": "1",
    };
    const req = (path: string, method = "GET") => new Request(`https://relay.ovis.invalid${path}`, { method, headers });
    try {
      expect(await (await handleRequest(req("/api/health?scope=bridge"), ctx))?.json()).toMatchObject({ auth: { via: "relay", role: "watch", authenticated: true }, security: { observed_ingress: "relay" } });
      const mutation = await handleRequest(req("/api/preferences", "PUT"), ctx);
      expect([mutation?.status, (await mutation?.json()).error.code]).toEqual([403, "read_only"]);
      const auth = await handleRequest(req("/api/auth", "POST"), ctx);
      expect([auth?.status, auth?.headers.has("set-cookie")]).toEqual([403, false]);
      expect(await handleRequest(new Request("https://relay.ovis.invalid/ws", { headers: { ...headers, authorization: "Bearer bridge-token" } }), ctx)).toBeUndefined();
      expect(h.server.context.services.devices.gated).toBe(false);
      expect([cookieMatch.mock.calls.length, identity.mock.calls.length, proof.mock.calls.length]).toEqual([0, 0, 0]);
    } finally { cookieMatch.mockRestore(); identity.mockRestore(); proof.mockRestore(); }
  });
});

it("recognizes managed bridge receipts, keys relay budgets by device, refuses open LAN pairing, and scopes version to signed-in clients", async () => {
  await withApp({ token: "fixture-managed-token", bridgeOnly: true }, async (h) => {
    const browser = crypto.randomUUID();
    const ctx = makeCtx(h, "127.0.0.1", {
      upgrade: (_req, { data }) => { expect(data).toMatchObject({ managedReceipts: true, commandBrowser: browser, bridge: false }); expect(data.deviceId).toBeUndefined(); return true; },
    });
    expect(await handleRequest(new Request(h.url(`/ws?receipt_resume_id=${browser}`), { headers: { host: new URL(h.baseUrl).host, origin: h.baseUrl, authorization: "Bearer fixture-managed-token" } }), ctx)).toBeUndefined();
  });

  await withApp({ token: "" }, async (h) => {
    const send = (id: string, sessionId: string, forwarded: string) => handleRequest(
      new Request("https://relay.ovis.invalid/api/connection-diagnostics", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": forwarded }, body: "{}" }),
      makeCtx(h, "127.0.0.1", { peer: relayPeer(id, "drive", sessionId) }),
    );
    const log = spyOn(h.server.context.services.clientConnectionLog, "handle");
    try {
      for (let i = 0; i < 4; i++) expect((await send("aaaaaaaaaaaaaaaa", `session-${i}`, `100.64.0.${i}`))?.status).toBe(400);
      expect((await send("aaaaaaaaaaaaaaaa", "new-session", "203.0.113.1"))?.status).toBe(429);
      expect((await send("bbbbbbbbbbbbbbbb", "new-session", "203.0.113.1"))?.status).toBe(400);
      expect(log.mock.calls.map((c) => c[1])).toEqual([...Array<string>(5).fill("relay:aaaaaaaaaaaaaaaa"), "relay:bbbbbbbbbbbbbbbb"]);
    } finally { log.mockRestore(); }

    const base = `http://192.168.1.10:${h.server.port}`, lanCtx = makeCtx(h, "192.168.1.50", { upgrade: () => false });
    for (const path of ["/api/relay/link", "/api/relay/pairing", "/api/account/records"]) {
      const res = await handleRequest(new Request(base + path, {
        method: "POST", headers: { host: `192.168.1.10:${h.server.port}`, origin: base, "x-herdr-update": "1", "content-type": "application/json" },
        body: JSON.stringify({ id: "0011223344556677", decision: "approve" }),
      }), lanCtx);
      expect([res?.status, ((await res!.json()) as { error: { code: string } }).error.code]).toEqual([403, "owner_only"]);
    }
  });

  const ping = spyOn(herdr, "ping").mockResolvedValue(PING_REPLY);
  const stamped = spyOn(appBuild, "version").mockReturnValue("9.9.9-beta.1");
  try {
    await withApp({ token: "owner-token" }, async (h) => {
      const ctx = makeCtx(h);
      const health = async (headers: Record<string, string>, scope = "") =>
        (await (await handleRequest(new Request(h.url(`/api/health${scope}`), { headers: { host: `127.0.0.1:${h.server.port}`, ...headers } }), ctx))!.json()) as { auth: { authenticated: boolean; role?: string }; version?: unknown };
      expect(await health({ authorization: "Bearer owner-token" })).toMatchObject({ auth: { authenticated: true, role: "drive" }, version: "9.9.9-beta.1" });
      expect(await health({ cookie: `ovis_device=${pairDevice(h, "watch", "Watcher").token}` })).toMatchObject({ auth: { authenticated: true, role: "watch" }, version: "9.9.9-beta.1" });
      for (const headers of [{}, { authorization: "Bearer wrong" }] as Record<string, string>[]) {
        const stranger = await health(headers);
        expect(stranger.auth.authenticated).toBe(false);
        expect(stranger).not.toHaveProperty("version");
      }
      expect(await health({}, "?scope=bridge")).not.toHaveProperty("version");
    });
  } finally { ping.mockRestore(); stamped.mockRestore(); }
});

it("scopes remote PC receipt identity to Portal user, marks open-LAN vs bridge WS sockets, and attributes visit ingress", async () => {
  const forwarded: Array<string | undefined> = [], handshakes: Array<string | null> = [], relays: MachineRelay[] = [];
  let heard: (() => void) | undefined;
  const upstream = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch(req, inst) { handshakes.push(new URL(req.url).searchParams.get("receipt_resume_id")); return inst.upgrade(req) ? undefined : new Response(null, { status: 426 }); },
    websocket: { message(_s, raw) { forwarded.push(JSON.parse(String(raw)).receipt_resume_id); heard?.(); } },
  });
  const endpoint = spyOn(MachineManager.prototype, "endpoint").mockImplementation((id) => id === "remote" ? { url: `http://127.0.0.1:${upstream.port}`, token: "remote" } : undefined);
  try {
    await withPortalApp({ token: "shared-token", machines: true }, true, async (h) => {
      const ctx = makeCtx(h, "127.0.0.1", { upgrade: (_req, { data }) => { relays.push(data.relay!); return true; } });
      const browser = crypto.randomUUID();
      for (const user of ["alice", "bob", "alice"]) {
        expect(await handleRequest(new Request(h.url(`/ws?machine_id=remote&receipt_resume_id=${browser}`), { headers: {
          host: `127.0.0.1:${h.server.port}`, origin: h.baseUrl, "x-forwarded-for": "100.64.0.1",
          "x-portal-proof": "valid-portal-proof", "x-portal-user": user, "x-portal-auth": "credential",
        } }), ctx)).toBeUndefined();
        const arrived = new Promise<void>((r) => { heard = r; });
        relays.at(-1)!.message(JSON.stringify({ type: "attach", pane_id: "p", cols: 80, rows: 24, receipt_resume_id: browser }));
        await arrived;
      }
      const [alice, bob, aliceAgain] = forwarded;
      expect(alice).toBeString(); expect(aliceAgain).toBe(alice);
      expect(bob).toBeString(); expect(bob).not.toBe(alice);
      expect(handshakes).toEqual(forwarded.map((id) => id ?? null));
    });

    await withApp({ token: "", bridgeToken: "bridge-token", machines: true }, async (h) => {
      const taken: { open?: boolean; bridge?: boolean; relay?: MachineRelay }[] = [];
      const upgrade = async (address: string, path: string, headers: Record<string, string> = {}) => {
        const ctx = makeCtx(h, address, { upgrade: (_req, { data }) => { taken.push(data); return true; } });
        expect(await handleRequest(new Request(h.url(path), { headers: { host: `127.0.0.1:${h.server.port}`, origin: h.baseUrl, ...headers } }), ctx)).toBeUndefined();
        return taken.at(-1)!;
      };
      expect((await upgrade("192.168.0.20", "/ws")).open).toBe(true);
      const relayed = await upgrade("192.168.0.20", "/ws?machine_id=remote");
      expect([relayed.open, relayed.relay !== undefined]).toEqual([true, true]);
      relayed.relay!.close();
      const bridged = await upgrade("192.168.0.20", "/ws", { authorization: "Bearer bridge-token" });
      expect([bridged.open, bridged.bridge]).toEqual([undefined, true]);
      const bridgedRelay = await upgrade("192.168.0.20", "/ws?machine_id=remote", { authorization: "Bearer bridge-token" });
      expect([bridgedRelay.open, bridgedRelay.relay !== undefined]).toEqual([true, true]);
      bridgedRelay.relay!.close();
      expect((await upgrade("127.0.0.1", "/ws")).open).toBeUndefined();
    });
  } finally { for (const r of relays) r.close(); endpoint.mockRestore(); upstream.stop(true); }

  await withPortalApp({ token: "", bridgeToken: "bridge-token" }, (v) => v === "valid-portal-proof", async (h, portal) => {
    const taken: (string | undefined)[] = [];
    const local = makeCtx(h, "127.0.0.1", { upgrade: (_req, { data }) => { taken.push(data.ingress); return true; } });
    const relay = makeCtx(h, "127.0.0.1", { requestIP: () => null, peer: relayPeer("0123456789abcdef", "drive", "session-a", "Relay phone"), upgrade: local.upgrade });
    const visit = async (ctx: ServerContext, origin: string, headers: Record<string, string> = {}) => {
      expect(await handleRequest(new Request(`${origin}/ws?surface=browser`, { headers: { host: new URL(origin).host, origin, ...headers } }), ctx)).toBeUndefined();
      return taken.at(-1);
    };
    const forwarded = { "x-forwarded-for": "203.0.113.7", "x-forwarded-proto": "https", origin: `https://127.0.0.1:${h.server.port}` };
    const portalHeaders = { "x-portal-user": "owner", "x-portal-auth": "credential" };
    expect(await visit(relay, "https://relay.ovis.invalid", { ...forwarded, origin: "https://relay.ovis.invalid" })).toBe("relay");
    expect(await visit(local, h.baseUrl, { ...forwarded, ...portalHeaders, "x-portal-proof": "valid-portal-proof" })).toBe("portal");
    expect(await visit(local, h.baseUrl, { ...forwarded, ...portalHeaders, "x-portal-proof": "forged" })).toBe("proxy");
    const serves = spyOn(portal, "serves").mockReturnValue(true), ping = spyOn(herdr, "ping").mockResolvedValue(PING_REPLY);
    try {
      expect(await visit(local, h.baseUrl, forwarded)).toBe("proxy");
      expect(await (await handleRequest(new Request(h.url("/api/health"), { headers: { host: `127.0.0.1:${h.server.port}`, ...forwarded } }), local))?.json()).toMatchObject({ security: { observed_ingress: "portal" } });
      serves.mockClear();
      expect(await visit(local, h.baseUrl, { ...forwarded, authorization: "Bearer bridge-token" })).toBeUndefined();
      expect(serves).not.toHaveBeenCalled();
    } finally { serves.mockRestore(); ping.mockRestore(); }
    expect(await visit(local, h.baseUrl)).toBe("local");
  });
});

it.each(["paired owner", "watching device", "open LAN visitor", "portal visitor", "bridge token on a PC with a token"])("lets only a paired device or the bridge read the server browser's tabs: %s", async (principal) => {
  await withPortalApp({ token: principal === "bridge token on a PC with a token" ? "shared-token" : "", bridgeToken: "bridge-token" }, principal === "portal visitor", async (h) => {
    const headers = new Headers({ host: `127.0.0.1:${h.server.port}` });
    let address = "192.168.1.10";
    if (principal === "paired owner" || principal === "watching device") headers.set("cookie", `ovis_device=${pairDevice(h, principal === "watching device" ? "watch" : "drive").token}`);
    if (principal === "portal visitor") { address = "127.0.0.1"; for (const [k, v] of Object.entries(PORTAL_VOUCHED)) headers.set(k, v); }
    if (principal === "bridge token on a PC with a token") { address = "127.0.0.1"; headers.set("authorization", "Bearer bridge-token"); }
    const ctx = makeCtx(h, address);
    const res = await handleRequest(new Request(h.url("/api/browser/tabs"), { headers }), ctx);
    const passed = res?.status === 404 && (await res.json() as { error?: { code?: string } }).error?.code === "no_server_browser";
    expect(passed).toBe(principal === "paired owner" || principal === "watching device" || principal === "bridge token on a PC with a token");
    const steps = await handleRequest(new Request(h.url("/api/browser/steps"), { headers }), ctx);
    expect(steps?.status === 200).toBe(passed);
    const remote = await handleRequest(new Request(h.url("/api/machines/remote/browser/tabs"), { headers }), ctx);
    expect(remote?.status === 403).toBe(principal === "open LAN visitor" || principal === "portal visitor");
  });
});

it("tells a watching device what the agents did in a browser, on a PC whose own browser is off", async () => {
  await withApp({ token: "" }, async (h) => {
    const watcher = pairDevice(h, "watch", "Watcher");
    const panes = [{ pane: "w1:p1", agent: "claude", steps: [{ at: 1, call: "open" as const, target: null, title: "Shop", address: "https://shop.test/", tab: "T1" }] }];
    const ctx = makeCtx(h, "192.168.1.10", { services: { ...h.server.context.services, browserSteps: () => panes } });
    const ask = (method: string) => handleRequest(new Request(h.url("/api/browser/steps"), { method, headers: { host: `127.0.0.1:${h.server.port}`, cookie: `ovis_device=${watcher.token}` } }), ctx);
    expect(h.server.context.services.serverBrowser?.enabled ?? false).toBe(false);
    const answer = await ask("GET");
    expect([answer?.status, await answer?.json()]).toEqual([200, { panes }]);
    expect((await ask("POST"))?.status).toBe(403);
  });
});

it("enforces server browser file upload, relay live limits, cross-site live origin, and watcher download access", async () => {
  await withApp({ token: "shared-token", bridgeToken: "bridge-token" }, async (h) => {
    const ctx = makeCtx(h);
    for (const [method, path] of [["PUT", "/api/browser/tabs/T1/files/0"], ["POST", "/api/browser/tabs/T1/files"]] as const) {
      const res = await handleRequest(new Request(h.url(`${path}?ticket=t&name=a&offset=0`), { method, body: "x", headers: { host: `127.0.0.1:${h.server.port}`, authorization: "Bearer bridge-token" } }), ctx);
      expect([res?.status, (await res!.json() as { error?: { code?: string } }).error?.code]).toEqual([404, "no_server_browser"]);
    }
  });

  for (const [kind, relayed] of [["relay", true], ["socket", false]] as const) {
    const asked = Promise.withResolvers<URL>();
    const upstream = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      fetch(req, inst) { asked.resolve(new URL(req.url)); return inst.upgrade(req) ? undefined : new Response(null, { status: 426 }); },
      websocket: { message() {} },
    });
    const endpoint = spyOn(MachineManager.prototype, "endpoint").mockImplementation((id) => id === "remote" ? { url: `http://127.0.0.1:${upstream.port}`, token: "remote" } : undefined);
    try {
      await withApp({ token: "", machines: true }, async (h) => {
        let live: SocketData["browserLive"];
        const ctx = makeCtx(h, "127.0.0.1", {
          ...(kind === "relay" ? { peer: relayPeer("0123456789abcdef", "drive", "s", "Phone") } : {}),
          upgrade: (_req, { data }) => { live = data.browserLive; return true; },
        });
        expect(await handleRequest(new Request(h.url("/api/machines/remote/browser/live?tab=T1"), { headers: { host: `127.0.0.1:${h.server.port}` } }), ctx)).toBeUndefined();
        live!.open({ send: () => {}, close: () => {}, getBufferedAmount: () => 0 });
        const url = await asked.promise;
        expect([url.pathname, url.searchParams.get("tab"), url.searchParams.get("limits"), url.searchParams.get("acks")]).toEqual(["/api/browser/live", "T1", relayed ? "relay" : null, relayed ? "carrier" : null]);
        live!.close();
        for (const path of ["/api/browser/live?tab=T1", "/api/machines/remote/browser/live?tab=T1"]) {
          expect((await handleRequest(new Request(h.url(path), { headers: { host: `127.0.0.1:${h.server.port}`, origin: "https://elsewhere.example", "sec-fetch-site": "cross-site" } }), makeCtx(h)))?.status).toBe(403);
        }
      });
    } finally { endpoint.mockRestore(); upstream.stop(true); }
  }

  await withApp({ token: "" }, async (h) => {
    const watcher = pairDevice(h, "watch", "Watcher"), ctx = makeCtx(h, "192.168.1.10");
    const ask = (path: string) => handleRequest(new Request(h.url(path), { headers: { host: `127.0.0.1:${h.server.port}`, cookie: `ovis_device=${watcher.token}` } }), ctx);
    for (const path of ["/api/browser/results/G1", "/api/machines/remote/browser/results/G1"]) {
      const refused = await ask(path);
      expect([refused?.status, (await refused!.json() as { error: { code: string } }).error.code]).toEqual([403, "read_only"]);
    }
    expect((await ask("/api/browser/results"))?.status).toBe(404);
  });
});
