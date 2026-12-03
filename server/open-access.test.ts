import { afterAll, beforeAll, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "./index.ts";
import { DeviceStore } from "./devices.ts";
import { forgetAuthAttempts } from "./auth.ts";
import { PortalService } from "./portal.ts";
import { tempTracker, writeFiles } from "./server-test-helpers.ts";

const temps = tempTracker("herdr-open-");
const root = temps.make();
afterAll(() => temps.cleanup());
const errCode = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;
const expectErr = async (res: Response, status: number, code: string, label?: string) => {
  expect(res.status, label).toBe(status);
  expect(await errCode(res), label).toBe(code);
};

describe("this PC, with no token and no configuration", () => {
  let server: ReturnType<typeof createServer>, base: string, rejectionListeners = 0;
  beforeAll(() => {
    forgetAuthAttempts();
    rejectionListeners = process.listenerCount("unhandledRejection");
    server = createServer({ port: 0, stateDir: root });
    base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(() => server.stop());

  it("leaves unhandledRejection to Bun and admits local-dev requests without pairing", async () => {
    expect([process.listenerCount("unhandledRejection"), (await fetch(`${base}/api/devices`)).status]).toEqual([rejectionListeners, 200]);
    const started = await fetch(`${base}/api/devices/pair/start`, { method: "POST", headers: { origin: base, "x-herdr-machine": "1" } });
    expect(started.status).toBe(200);
    expect((await started.json() as { code: string }).code).toMatch(/^\d{6}$/);
    expect(new DeviceStore(root).gated).toBe(false);
  });
});

describe("a paired watch device", () => {
  let server: ReturnType<typeof createServer>, base: string, cookie: string, interactCookie: string;
  beforeAll(() => {
    const devices = new DeviceStore(root);
    const paired = devices.pair(devices.startPairing().code, "Watch", "watch")!;
    expect(devices.match(paired.token)).not.toBeNull();
    cookie = `ovis_device=${encodeURIComponent(paired.token)}`;
    interactCookie = `ovis_device=${encodeURIComponent(devices.pair(devices.startPairing().code, "Driver", "drive")!.token)}`;
    server = createServer({ port: 0, stateDir: root });
    base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(() => server.stop());

  const asWatcher = (path: string, method = "GET") => fetch(`${base}${path}`, {
    method, headers: { cookie, origin: base, "x-herdr-machine": "1", ...(method === "POST" ? { "content-type": "application/json" } : {}) },
  });

  it("enforces read-only command, fs, directory, push, and pane/read rules across canonical and non-canonical paths", async () => {
    const folder = join(root, "commands-folder");
    writeFiles(folder, { ".codex/skills/watch-sentinel/SKILL.md": "---\nname: watch-sentinel\ndescription: SENTINEL-NEVER-FOR-A-WATCHER\n---\nBody.\n" });
    for (const path of ["/api/agent/commands", "/api/machines/local/agent/commands", "/api/machines/m1/agent/commands"]) {
      const refused = await asWatcher(`${path}?agent=codex&cwd=${encodeURIComponent(folder)}`);
      expect(refused.status, path).toBe(403);
      const body = await refused.text();
      expect(JSON.parse(body).error.code).toBe("read_only");
      expect(body).not.toContain("SENTINEL");
      if (!path.includes("/m1/")) {
        await expectErr(await asWatcher(`${path}?agent=codex&cwd=${encodeURIComponent(join(root, "never-made"))}`), 403, "read_only");
        const listed = await fetch(`${base}${path}?agent=codex&cwd=${encodeURIComponent(folder)}`, { headers: { cookie: interactCookie, origin: base } });
        expect(listed.status).toBe(200);
        expect((await listed.json() as { commands: { name: string; description: string }[] }).commands).toContainEqual(expect.objectContaining({ name: "watch-sentinel", description: "SENTINEL-NEVER-FOR-A-WATCHER" }));
      }
    }
    const encRoot = encodeURIComponent(root);
    for (const path of ["/api/agent/commands/", "/api/machines/m1/agent/commands/", "/api/agent//commands", "/api/machines/m1//agent/commands", "/api/machines//m1/agent/commands", "/api/machines/m1/agent/commands///"]) {
      await expectErr(await fetch(`${base}${path}?agent=claude&cwd=${encRoot}`, { headers: { cookie, origin: base } }), 404, "not_found", path);
    }
    for (const path of ["/api/agent%2Fcommands", "/api/agent%2fcommands/", "/api/machines/m1/agent%2Fcommands", "/api/machines/m1%2Fagent/commands"]) {
      for (const who of [cookie, interactCookie]) {
        const res = await fetch(`${base}${path}?agent=claude&cwd=${encRoot}`, { headers: { cookie: who, origin: base } });
        expect(res.status, path).toBeGreaterThanOrEqual(400);
        expect(await res.text(), path).not.toContain('"commands"');
      }
    }
    expect((await fetch(`${base}/api/agent/commands?agent=claude&cwd=${encRoot}`, { headers: { cookie: interactCookie, origin: base } })).status).toBe(200);

    expect((await asWatcher("/api/auth", "DELETE")).status).toBe(204);
    for (const [path, method] of [
      ["/api/fs/file?path=/etc/hostname", "GET"], ["/api/workspace/directories?cwd=/tmp", "GET"], ["/api/machines/local/workspace/directories?cwd=/tmp", "GET"],
      ["/api/workspace/directories", "POST"], ["/api/machines/local/workspace/directories", "POST"], ["/api/push/test", "POST"],
    ] as const) expect((await asWatcher(path, method)).status, `${method} ${path}`).toBe(403);
    expect((await asWatcher("/api/devices")).status).toBe(200);

    await expectErr(await asWatcher("/api/pane/read?pane_id=w9999:p9999&source=bogus"), 400, "invalid_source");
    expect(await errCode(await asWatcher("/api/pane/read?pane_id=w9999:p9999&format=markdown"))).toBe("invalid_format");
    await expectErr(await fetch(`${base}/api/pane/read?pane_id=w9999:p9999&source=visible`, { method: "POST", headers: { origin: base, "x-herdr-machine": "1" } }), 400, "method_not_allowed");
    await expectErr(await fetch(`${base}/api/pane/read?pane_id=w9999:p9999&source=visible`, { method: "POST", headers: { cookie } }), 403, "invalid_origin");
    await expectErr(await fetch(`${base}/api/pane/read?pane_id=w9999:p9999&source=visible`, { method: "POST", headers: { cookie, "x-herdr-machine": "1" } }), 403, "read_only");
  });
});

describe("a token set: guessing it", () => {
  const TOKEN = "the-right-token-for-this-test";
  let server: ReturnType<typeof createServer>, base: string, watchToken = "";
  const stateDir = mkdtempSync(join(root, "token-"));
  beforeAll(() => {
    forgetAuthAttempts();
    setSystemTime(Date.now());
    const store = new DeviceStore(stateDir);
    watchToken = store.pair(store.startPairing().code, "Watch", "watch")!.token;
    expect(store.match(watchToken)).not.toBeNull();
    server = createServer({ port: 0, stateDir, token: TOKEN });
    base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(() => { server.stop(); setSystemTime(); });
  const devices = (bearer: string, via?: string) => fetch(`${base}/api/devices`, { headers: { authorization: `Bearer ${bearer}`, ...(via ? { "x-forwarded-for": via } : {}) } });

  it("rate-limits sequential, concurrent, and watch-device guesses per forwarded IP while letting the owner sign in", async () => {
    for (let i = 0; i < 5; i++) expect((await devices(`wrong-${i}`, "100.64.0.1")).status).toBe(401);
    const held = await devices(TOKEN, "100.64.0.1");
    expect(held.status).toBe(429);
    expect(Number(held.headers.get("retry-after"))).toBeGreaterThan(0);

    const statuses = (await Promise.all(Array.from({ length: 12 }, (_, i) => devices(`together-${i}`, "100.64.0.4")))).map((r) => r.status);
    expect([statuses.filter((s) => s === 401).length, statuses.filter((s) => s === 429).length]).toEqual([5, 7]);

    const watcher = (bearer: string) => fetch(`${base}/api/push/test`, {
      method: "POST", headers: { cookie: `ovis_device=${encodeURIComponent(watchToken)}`, authorization: `Bearer ${bearer}`, origin: base, "content-type": "application/json", "x-forwarded-for": "100.64.0.5" }, body: "{}",
    });
    for (let i = 0; i < 5; i++) expect((await watcher(`guess-${i}`)).status).toBe(403);
    expect([(await watcher(TOKEN)).status, (await devices(TOKEN, "100.64.0.2")).status]).toEqual([403, 200]);

    for (let i = 0; i < 6; i++) await fetch(`${base}/api/health`, { headers: { cookie: "ovis_token=stale-token", "x-forwarded-for": "100.64.0.3" } });
    expect((await fetch(`${base}/api/auth`, { method: "POST", headers: { origin: base, "content-type": "application/json", "x-forwarded-for": "100.64.0.3" }, body: JSON.stringify({ token: TOKEN }) })).status).toBe(204);
    expect((await devices(TOKEN, "100.64.0.3")).status).toBe(200);
  });
});

describe("a Portal that signs its visitors in", () => {
  const TOKEN = "the-token-only-the-owner-holds", HOST = "herdr-test-0123.relay.example", SHORT = "herdr-test.relay.example";
  const servers: ReturnType<typeof createServer>[] = [];
  afterAll(() => { for (const s of servers) s.stop(); });

  const dir = mkdtempSync(join(root, "bin-")), bin = join(dir, "portal"), noted = join(dir, "proof");
  writeFileSync(bin, [
    "#!/bin/sh", 'case "$1" in', "  version) echo v2.7.3 ;;", "  expose)",
    `    [ "$2" = --help ] && { printf '%s\\n' '  -auth string' '  -auth-allow value' '  -auth-identity-headers' '  -auth-identity-proof string'; exit 0; }`,
    `    printf '%s' "\${AUTH_IDENTITY_PROOF-}" > '${noted}'`,
    "    id=''; previous=''; for arg in \"$@\"; do [ \"$previous\" = --identity-path ] && id=\"$arg\"; previous=\"$arg\"; done",
    "    [ -f \"$id\" ] || echo '{}' > \"$id\"", "    trap 'exit 0' TERM",
    `    echo 'INF service ready at https://${HOST}:443 (short URL: https://${SHORT}.:443)'`, "    while :; do sleep 0.05; done ;;",
    `  auth) echo "Redeem URL: https://$3/_portal/auth/login#credential=a-link" ;;`, "  *) exit 2 ;;", "esac", "",
  ].join("\n"));
  chmodSync(bin, 0o755);
  const relay = (async () => Response.json({ data: { release_version: "v2.6.1" } })) as unknown as typeof fetch;
  const credential = { method: "credential", allow: [] };

  function serving(recheckMs?: number, savedDrive = false) {
    const stateDir = mkdtempSync(join(root, "portal-"));
    if (savedDrive) {
      mkdirSync(join(stateDir, "portal"));
      writeFileSync(join(stateDir, "portal", "state.json"), JSON.stringify({ enabled: false, relay: "relay.example", port: null, pid: null, auth: credential, invites: [{ name: "alice", role: "drive" }] }));
    }
    const service = new PortalService({ stateDir, bin, fetch: relay, ...(recheckMs === undefined ? {} : { recheckMs }) });
    const server = createServer({ port: 0, stateDir, token: TOKEN, portal: service });
    servers.push(server);
    const main = `http://127.0.0.1:${server.port}`, owner = { authorization: `Bearer ${TOKEN}` };
    const post = (action: string, body: unknown) => fetch(`${main}/api/portal/${action}`, { method: "POST", headers: { ...owner, "x-herdr-update": "1", "content-type": "application/json" }, body: JSON.stringify(body) });
    const until = async (want: string) => {
      for (const deadline = Date.now() + 10_000; ((await (await fetch(`${main}/api/portal`, { headers: owner })).json()) as { phase: string }).phase !== want;) {
        if (Date.now() > deadline) throw new Error(`Timed out: Portal was ${want}`);
        await Bun.sleep(20);
      }
    };
    return {
      server, main, owner, post, stateDir, service,
      async start(auth: unknown): Promise<string> { rmSync(noted, { force: true }); expect((await post("start", { relay: "relay.example", auth })).status).toBe(202); await until("running"); return readFileSync(noted, "utf8"); },
      async stop(): Promise<void> { expect((await post("stop", {})).status).toBe(202); await until("idle"); },
    };
  }

  const identity = { host: HOST, "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.9", "x-portal-user": "alice", "x-portal-auth": "credential" };
  const bridgeHealth = async (base: string, headers: Record<string, string>) => (await (await fetch(`${base}/api/health?scope=bridge`, { headers })).json()) as { auth: unknown; security?: { observed_ingress: string } };
  const health = async (base: string, headers: Record<string, string>) => (await bridgeHealth(base, headers)).auth;
  const ingress = async (base: string, headers: Record<string, string>) => (await bridgeHealth(base, headers)).security?.observed_ingress;
  const signedIn = { required: false, authenticated: true, via: "portal", role: "watch", portal: { user: "alice", method: "credential" } };
  const refused = { authenticated: false, reason: "token_required" };

  it("refuses owner-only pairing, relay, webhook, and push-status routes to a saved-drive visitor while owner/device still pass", async () => {
    const portal = serving(undefined, true);
    const roles = spyOn(portal.service, "roleFor");
    try { expect(await health(portal.main, { ...identity, "x-portal-proof": "forged" })).toMatchObject(refused); expect(roles).not.toHaveBeenCalled(); }
    finally { roles.mockRestore(); }

    const visitor = { ...identity, "x-portal-proof": await portal.start(credential) };
    expect(await health(portal.main, visitor)).toMatchObject({ via: "portal", role: "drive" });

    for (const [method, target, body] of [
      ["POST", "/api/relay/offer"], ["POST", "/api/relay/reset-identity"], ["POST", "/api/relay/stop"],
      ["PUT", "/api/alerts/webhook", { preset: "json", url: "https://example.com/hook" }],
      ["DELETE", "/api/alerts/webhook", { preset: "json", url: "https://example.com/hook" }],
      ["POST", "/api/alerts/webhook/test", { preset: "json", url: "https://example.com/hook" }],
    ] as [string, string, unknown?][]) {
      await expectErr(await fetch(`${portal.main}${target}`, {
        method, headers: { ...visitor, origin: `https://${HOST}`, "x-herdr-update": "1", ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }), 403, "owner_only", `${method} ${target}`);
    }
    const pushStatus = (headers: Record<string, string>) => fetch(`${portal.main}/api/push/status`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: "{}" });
    expect(await errCode(await pushStatus(visitor))).toBe("owner_only");
    await expectErr(await pushStatus({ ...visitor, ...portal.owner }), 400, "invalid_subscription");

    const startPair = () => fetch(`${portal.main}/api/devices/pair/start`, { method: "POST", headers: { ...portal.owner, "x-herdr-machine": "1" } });
    const { code } = await (await startPair()).json() as { code: string };
    const redeem = (headers: Record<string, string>, pairCode: string) => fetch(`${portal.main}/api/devices/pair`, { method: "POST", headers: { ...headers, origin: `https://${HOST}`, "content-type": "application/json" }, body: JSON.stringify({ code: pairCode }) });
    const deniedPair = await redeem(visitor, code);
    expect(deniedPair.headers.get("set-cookie")).toBeNull();
    await expectErr(deniedPair, 403, "owner_only");
    expect(await (await fetch(`${portal.main}/api/devices`, { headers: portal.owner })).json()).toMatchObject({ devices: [] });

    const ownerRedeem = await redeem({ ...visitor, ...portal.owner }, code);
    expect(ownerRedeem.status).toBe(204);
    const deviceCookie = ownerRedeem.headers.getSetCookie().find((v) => v.startsWith("ovis_device="))?.split(";")[0];
    expect(deviceCookie).toBeDefined();
    const { code: nextCode } = await (await startPair()).json() as { code: string };
    expect((await redeem({ ...visitor, cookie: deviceCookie! }, nextCode)).status).toBe(204);
  });

  it("validates Portal proofs, invite clamping, ingress attribution, lifecycle rotation, and standing mutation blocks", async () => {
    const portal = serving(), first = await portal.start(credential);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect((await portal.post("invite", { name: "alice", days: 30, role: "drive" })).status).toBe(200);
    expect(JSON.parse(readFileSync(join(portal.stateDir, "portal", "state.json"), "utf8"))).toMatchObject({ invites: [{ name: "alice", role: "watch" }] });

    const vouched = { ...identity, "x-portal-proof": first, "x-portal-role": "drive" };
    expect(await health(portal.main, vouched)).toEqual(signedIn);
    expect((await fetch(`${portal.main}/api/devices`, { headers: vouched })).status).toBe(200);
    for (const path of ["/api/portal", "/api/access", "/api/health"]) expect(await (await fetch(`${portal.main}${path}`, { headers: { ...portal.owner, ...vouched } })).text()).not.toContain(first);
    expect(await health(portal.main, { ...vouched, ...portal.owner })).toMatchObject({ via: "token", role: "drive" });
    expect(await health(portal.main, {})).toMatchObject(refused);
    expect([await ingress(portal.main, { ...vouched, ...portal.owner }), await ingress(portal.main, vouched), await ingress(portal.main, { ...identity, "x-portal-proof": "0".repeat(64), ...portal.owner })]).toEqual(["portal", "portal", "proxy"]);

    const headerCases: Record<string, string>[] = [
      identity, { ...identity, host: `127.0.0.1:${new URL(portal.main).port}` }, { ...identity, host: "pc.tail5cc90b.ts.net" },
      { "x-portal-user": "alice", "x-portal-auth": "credential" }, { host: HOST, "x-portal-proof": first },
      ...["0".repeat(64), first.slice(1), first.slice(0, -1), `${first}0`, first.toUpperCase(), "", `${first}, ${first}`].map((g) => ({ ...identity, "x-portal-proof": g })),
    ];
    for (const h of headerCases) {
      expect((await fetch(`${portal.main}/api/devices`, { headers: h })).status).toBe(401);
      expect(await health(portal.main, h)).toMatchObject(refused);
    }
    for (const bad of [{ ...vouched, "x-portal-user": "" }, { ...vouched, "x-portal-auth": "saml" }, { ...vouched, "x-portal-auth": "siwe" }, { ...vouched, "x-portal-user": "a".repeat(261) }]) {
      expect(await health(portal.main, bad)).toMatchObject(refused);
    }
    expect((await fetch(`${portal.main}/api/devices`, { headers: portal.owner })).status).toBe(200);

    // Standing mutations blocked for visitor, safe reads & owner controls still work
    const visitor = { ...identity, "x-portal-proof": first, "x-herdr-update": "1", "x-herdr-machine": "1", "content-type": "application/json" };
    const send = (method: string, path: string, headers: Record<string, string>, body?: unknown) => fetch(`${portal.main}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    for (const [method, path, body] of [
      ["POST", "/api/portal/invite", { name: "alice", days: 30 }], ["POST", "/api/portal/stop", {}], ["POST", "/api/portal/start", { relay: "relay.example", auth: credential }],
      ["POST", "/api/devices/pair/start", {}], ["POST", "/api/devices/revoke-all", {}], ["PATCH", "/api/devices/0123456789abcdef", { label: "mine" }], ["DELETE", "/api/devices/0123456789abcdef"],
      ["POST", "/api/push/subscribe", { subscription: { endpoint: "https://push.example/1", keys: { p256dh: "a", auth: "b" } } }],
      ["POST", "/api/pane/input", { pane_id: "not-a-real-pane", text: "whoami\n" }], ["POST", "/api/workspace/create", { cwd: portal.stateDir }],
      ["POST", "/api/machines/local/pane/input", { pane_id: "not-a-real-pane", text: "whoami\n" }], ["POST", "/api/machines/remote/pane/input", { pane_id: "not-a-real-pane", text: "whoami\n" }],
      ["GET", "/api/fs/file?path=/etc/passwd"], ["POST", "/api/devices/pair", { code: "000000" }],
    ] as [string, string, unknown?][]) await expectErr(await send(method, path, visitor, body), 403, path === "/api/push/subscribe" ? "owner_only" : "read_only", `${method} ${path}`);
    expect([(await send("GET", "/api/devices", visitor)).status, (await send("GET", "/api/portal", visitor)).status]).toEqual([200, 200]);
    expect(((await (await send("GET", "/api/portal", portal.owner)).json()) as { phase: string }).phase).toBe("running");
    const { "x-portal-proof": _p, ...anonymous } = visitor;
    expect((await send("POST", "/api/portal/invite", anonymous, { name: "alice", days: 30 })).status).toBe(401);
    const ownerHeaders = { ...portal.owner, "x-herdr-update": "1", "x-herdr-machine": "1", "content-type": "application/json" };
    const issued = await send("POST", "/api/portal/invite", ownerHeaders, { name: "alice", days: 30 });
    expect([issued.status, ((await issued.json()) as { redeem_url: string }).redeem_url, (await send("POST", "/api/devices/pair/start", ownerHeaders, {})).status]).toEqual([200, `https://${HOST}/_portal/auth/login#credential=a-link`, 200]);

    // Stop invalidates proof; restart rotates proof; no-auth mode rejects proofs and classifies ingress by Host
    await portal.stop();
    expect(await health(portal.main, vouched)).toMatchObject(refused);
    const second = await portal.start(credential);
    expect(second).toMatch(/^[0-9a-f]{64}$/);
    expect(second).not.toBe(first);
    expect(await health(portal.main, { ...identity, "x-portal-proof": second })).toEqual(signedIn);
    expect(await health(portal.main, vouched)).toMatchObject(refused);

    await portal.stop();
    expect(await portal.start({ method: "none" })).toBe("");
    expect([await health(portal.main, { ...identity, "x-portal-proof": second }), await health(portal.main, { ...identity, "x-portal-proof": "" })]).toMatchObject([refused, refused]);
    const forwarded = { ...portal.owner, "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.9" };
    for (const host of [HOST, `${SHORT.toUpperCase()}.`, SHORT, `${HOST}:443`]) expect(await ingress(portal.main, { ...forwarded, host }), host).toBe("portal");
    for (const h of [
      { ...forwarded, host: "ovis.example.com" }, { ...forwarded, host: `${HOST}:8443` }, { ...forwarded, host: `${SHORT}:8443` },
      { ...portal.owner, host: HOST }, { ...portal.owner, host: HOST, "x-forwarded-for": "203.0.113.9" }, { ...forwarded, host: HOST, "x-forwarded-proto": "http" },
    ]) expect(await ingress(portal.main, h)).toBe("proxy");
    await portal.stop();
    expect(await ingress(portal.main, { ...forwarded, host: HOST })).toBe("proxy");

    const stateDir = mkdtempSync(join(root, "portal-")), alone = createServer({ port: 0, stateDir, token: TOKEN });
    servers.push(alone);
    expect(await health(`http://127.0.0.1:${alone.port}`, { ...identity, "x-portal-proof": "a".repeat(64) })).toMatchObject(refused);
  });

  it("gates WebSocket access by proof, keeps visitors read-only, and expires visitor WS/SSE while leaving owner open", async () => {
    const portal = serving(300), proof = await portal.start(credential), port = new URL(portal.main).port;
    const open = (headers: Record<string, string>) => new Promise<WebSocket | null>((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers } as unknown as string[]);
      socket.onopen = () => resolve(socket);
      socket.onclose = () => resolve(null);
      socket.onerror = () => resolve(null);
    });
    expect(await open(identity)).toBeNull();
    const owner = (await open({ ...portal.owner, host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}` }))!;
    expect(owner).not.toBeNull();
    const ownerClosed = new Promise<void>((resolve) => owner.addEventListener("close", () => resolve()));
    const visitor = (await open({ ...identity, "x-portal-proof": proof }))!;
    expect(visitor).not.toBeNull();
    const visitorClosed = new Promise<number>((resolve) => visitor.addEventListener("close", (e) => resolve(e.code)));
    const exchange = (sent: object, type: string) => new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => { visitor.removeEventListener("message", receive); reject(new Error(`No ${type} frame`)); }, 4000);
      const receive = (event: MessageEvent) => {
        const frame = JSON.parse(String(event.data));
        if (frame.type !== type || (type === "error" && frame.code !== "read_only")) return;
        clearTimeout(timer); visitor.removeEventListener("message", receive); resolve(frame);
      };
      visitor.addEventListener("message", receive);
      visitor.send(JSON.stringify(sent));
    });
    expect(await exchange({ type: "ping", id: 7 }, "pong")).toEqual({ type: "pong", id: 7 });
    expect(await exchange({ type: "role", mode: "interact" }, "role-ack")).toMatchObject({ mode: "observe" });
    expect(await exchange({ type: "input", pane_id: "not-a-real-pane", text: "whoami\n" }, "error")).toMatchObject({ code: "read_only" });

    expect(await Promise.race([visitorClosed, Bun.sleep(3_000).then(() => "still open" as const)])).toBe(1000);
    expect(owner.readyState).toBe(WebSocket.OPEN);
    owner.close();
    await ownerClosed;

    const events = await fetch(`${portal.main}/api/machines/events`, { headers: { ...identity, "x-portal-proof": proof } });
    expect(events.status).toBe(200);
    const drained = events.body!.pipeTo(new WritableStream()).then(() => "ended" as const, () => "ended" as const);
    expect(await Promise.race([drained, Bun.sleep(3_000).then(() => "still open" as const)])).toBe("ended");
  });
});
