import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startBunRelay } from "../../relay/bun.ts";
import { passPolicy } from "../../relay/pass.ts";
import { RELAY_PASS_HEADER, signRelayPass } from "../../shared/relay-pass.ts";
import { offerFromCode } from "../../shared/relay-code-offer.ts";
import { proofKey, serverChallenge, verifyServerProof } from "../../shared/relay-server-proof.ts";
import { GLOBAL_RELAY, REGIONAL_RELAYS } from "../../shared/relay-regions.ts";
import { DEFAULT_ACCOUNT_SERVICE } from "../static.ts";
import type { RelayStatus } from "../../shared/protocol.ts";
import { createServer } from "../index.ts";
import { tempTracker, withEnv } from "../server-test-helpers.ts";
import { RelayService, STAGING_ACCOUNT_SERVICE, type RelayServiceOptions } from "./service.ts";
import { loadRelayIdentity } from "./identity.ts";
import { bounded, deferred } from "./test-helpers.ts";

const dirs = tempTracker("ovis-relay-pass-");
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); dirs.cleanup(); });

const KID = "0badc0de", ENFORCE_AT = "2099-01-01T00:00:00.000Z";
const ENFORCE_OK = { state: "ok", enforce_at: ENFORCE_AT, mode: "enforce" };
const PASS_OK = { state: "ok", relay: "ok", enforce_at: ENFORCE_AT, refused: false, enforced: true } as const;
const allow = { async limit() { return { success: true }; } };
const genEd25519 = () => crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as Promise<CryptoKeyPair>;
const pubHex = async (key: CryptoKey) => Array.from(new Uint8Array(await crypto.subtle.exportKey("raw", key)), (b) => b.toString(16).padStart(2, "0")).join("");
const BAD_URL = new Error("Invalid OVIS_ACCOUNT_SERVICE_URL");

async function fixture(mode: "off" | "grace" | "enforce" = "enforce", extra: Partial<RelayServiceOptions> = {}, relayKeys?: string) {
  const pair = await genEd25519();
  const pass = await passPolicy({ RELAY_PASS_MODE: mode, RELAY_PASS_ENFORCE_AT: "2099-01-01T00:00:00Z", RELAY_PASS_KEYS: relayKeys ?? `${KID}:${await pubHex(pair.publicKey)}` });
  const relay = startBunRelay({ port: 0, pass, limiters: { perAddress: allow, global: allow } });
  cleanup.push(() => relay.stop());
  const stateDir = dirs.make(), origin = `wss://127.0.0.1:${relay.port}`, challenges = new Map<string, string>();
  const asked: string[] = [], passVersions: unknown[] = [], headers: (Record<string, string> | undefined)[] = [];
  const dialed: { origin: string; path: string; pass: string | null }[] = [];
  const listed = new Set(["acct_1"]), limited = new Set<string>();
  const hooks: { refused?: () => void; limited?: () => void; signing?: () => Promise<unknown> } = {}, signing: { newSessions?: boolean } = {};
  const issuedAt = Math.floor(Date.now() / 1000);

  const accountFetch = async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname, body = await request.json() as Record<string, string>;
    asked.push(path);
    if (path === "/v1/pc/challenge") {
      const id = crypto.randomUUID().replace(/-/g, "");
      const { expected, frame } = serverChallenge(proofKey(body["public_key"])!, { server_id: body["server_id"]!, role: "account", connection_id: id });
      challenges.set(id, expected);
      return Response.json({ challenge_id: id, frame });
    }
    passVersions.push((body as Record<string, unknown>)["pass_versions"]);
    const expected = challenges.get(body["challenge_id"] ?? ""); challenges.delete(body["challenge_id"] ?? "");
    if (!expected || !verifyServerProof(body["proof"], expected)) return Response.json({ error: { code: "proof_invalid" } }, { status: 401 });
    if (!listed.has(body["account"] ?? "")) { hooks.refused?.(); return Response.json({ error: { code: "not_listed" } }, { status: 403 }); }
    if (limited.has(body["account"] ?? "")) { hooks.limited?.(); return Response.json({ error: { code: "relay_limit" } }, { status: 409 }); }
    await hooks.signing?.();
    return Response.json({ pass: await signRelayPass(pair.privateKey, KID, body["server_id"]!, issuedAt, undefined, signing), expires_in: 172_800, refresh_in: 43_200 });
  };

  const renewal = deferred<string>();
  let synced = deferred<Record<string, unknown>>(), refused = deferred<{ code: number; reason: string }>();
  const refusals = new Map<string, number>(), waiting: { reason: string; times: number; resolve: () => void }[] = [];
  const refusedFor = (reason: string, times = 1) => {
    const done = deferred<void>();
    if ((refusals.get(reason) ?? 0) >= times) done.resolve(); else waiting.push({ reason, times, resolve: () => done.resolve() });
    return done.promise;
  };

  const connect = (url: string, extraHeaders?: Record<string, string>) => {
    const target = new URL(url);
    headers.push(extraHeaders);
    dialed.push({ origin: target.origin, path: target.pathname, pass: extraHeaders?.[RELAY_PASS_HEADER] ?? null });
    const socket = new WebSocket(`ws://127.0.0.1:${relay.port}${target.pathname}${target.search}`, (extraHeaders ? { headers: extraHeaders } : undefined) as unknown as string[]);
    if (target.pathname === "/v1/ws" && !target.searchParams.has("connection_id") && !target.searchParams.has("warm")) {
      const send = socket.send.bind(socket);
      socket.send = (data) => { if (typeof data === "string" && data.includes('"relay_pass"')) renewal.resolve(data); send(data); };
      socket.addEventListener("message", (e) => { const v = typeof e.data === "string" ? JSON.parse(e.data) as Record<string, unknown> : null; if (v?.["type"] === "sync") synced.resolve(v); });
      socket.addEventListener("close", (e) => {
        if (e.code !== 4402) return;
        refused.resolve({ code: e.code, reason: e.reason });
        const count = (refusals.get(e.reason) ?? 0) + 1; refusals.set(e.reason, count);
        for (const w of waiting.filter((x) => x.reason === e.reason && x.times <= count)) w.resolve();
      });
    }
    return socket;
  };

  const options = { stateDir, relay: origin, regionalRelays: [], connect, accountService: "https://account.test" as string | Error, accountFetch, ovisRelays: [origin], pairCodeRelay: origin, ...extra };
  let service = new RelayService(options);
  let app = createServer({ port: 0, hostname: "127.0.0.1", stateDir, token: "", tailscaleOwner: null, sidecar: false, relay: service });
  cleanup.push(async () => { await service.shutdown(); app.stop(); });
  const base = () => `http://127.0.0.1:${app.port}`;
  const writePass = async (key: CryptoKey, accountSvc = "https://account.test", ts = issuedAt) => {
    const id = loadRelayIdentity(stateDir);
    mkdirSync(join(stateDir, "relay"), { recursive: true });
    writeFileSync(join(stateDir, "relay", "pass.json"), JSON.stringify({
      pass: await signRelayPass(key, KID, id.server_id, ts, undefined, signing), server_id: id.server_id, service: accountSvc, expires_at: Date.now() + 3_600_000, refresh_at: Date.now() + 3_600_000,
    }));
  };
  const f = {
    stateDir, origin, relayPort: relay.port, asked, headers, dialed, listed, hooks, limited, signing, passVersions, renewal: renewal.promise, refusedFor,
    get service() { return service; },
    get synced() { return synced.promise; },
    get refused() { return refused.promise; },
    async start() { expect((await fetch(`${base()}/api/relay/start`, { method: "POST", headers: { origin: base(), "x-herdr-update": "1" } })).status).toBe(200); },
    savePass: () => writePass(pair.privateKey),
    saveStalePass: async (accountSvc = "https://account.test") => writePass((await genEd25519()).privateKey, accountSvc, Math.floor(Date.now() / 1000)),
    async nameAccount(account: string, status = 204) {
      expect((await fetch(`${base()}/api/account/relay-account`, { method: "POST", headers: { origin: base(), "x-herdr-machine": "1", "content-type": "application/json" }, body: JSON.stringify({ account }) })).status).toBe(status);
    },
    async restart(changes: Partial<typeof options> = {}) {
      await service.shutdown(); app.stop(); synced = deferred(); refused = deferred();
      service = new RelayService({ ...options, ...changes });
      app = createServer({ port: 0, hostname: "127.0.0.1", stateDir, token: "", tailscaleOwner: null, sidecar: false, relay: service });
    },
    async online(account = "acct_1") { await f.nameAccount(account); await f.start(); return bounded(f.synced); },
  };
  return f;
}

test("an enforcing relay refuses a PC with no account to name; once its owner names one it gets a pass and comes online", async () => {
  const f = await fixture();
  await f.start();
  expect(await bounded(f.refused)).toEqual({ code: 4402, reason: "relay pass required" });
  expect(f.service.status()).toMatchObject({ phase: "error", pass: { state: "no_account", relay: null, enforce_at: null, refused: true, enforced: true } });
  expect(f.asked).toEqual([]);
  await f.nameAccount("acct_2");
  await f.nameAccount("not an id", 400);
  await f.nameAccount("acct_1");
  expect((await bounded(f.synced))["relay_pass"]).toEqual(ENFORCE_OK);
  const online: RelayStatus = f.service.status();
  expect([online.phase, online.error_code, online.pass]).toEqual(["online", null, PASS_OK]);
  expect(f.headers.at(-1)?.[RELAY_PASS_HEADER]).toStartWith("ovp1.");
  expect(existsSync(join(f.stateDir, "relay", "pass.json"))).toBe(true);
});

test("a PC the relay refuses for its pass says why as a fixed code: no account to name, not listed by the one it names, or at its limit", async () => {
  for (const [account, code] of [[null, "pass_required"], ["acct_2", "pass_not_listed"], ["acct_1", "pass_limit"]] as const) {
    const answered = deferred<void>();
    const passClock = { now: () => Date.now(), setTimeout: (cb: () => void, ms: number) => { if (ms === 30 * 60_000) answered.resolve(); const t = setTimeout(cb, ms); return () => clearTimeout(t); } };
    const f = await fixture("enforce", { passClock });
    f.limited.add("acct_1");
    if (account !== null) await f.nameAccount(account);
    await f.start(); await bounded(f.refused); await bounded(answered.promise);
    expect(f.service.status()).toMatchObject({ phase: "error", error_code: code });
  }
});

test("a PC whose pass the relay refuses (a key it does not trust) says pass_refused, and one with no account service says pass_unsupported", async () => {
  const f = await fixture("enforce", {}, `${KID}:${await pubHex((await genEd25519()).publicKey)}`);
  await f.nameAccount("acct_1"); await f.saveStalePass(); await f.start();
  await bounded(f.refusedFor("relay pass invalid", 2));
  expect(f.service.status()).toMatchObject({ phase: "error", error_code: "pass_refused" });
  const off = await fixture("enforce", { accountService: undefined });
  await off.start(); await bounded(off.refused);
  expect(off.service.status()).toMatchObject({ phase: "error", error_code: "pass_unsupported" });
});

test("a restarted PC goes online on the pass it saved, without asking the account service", async () => {
  const f = await fixture();
  await f.online();
  const asked = f.asked.length; expect(asked).toBeGreaterThan(0);
  await f.restart(); await f.start();
  expect((await bounded(f.synced))["relay_pass"]).toEqual(ENFORCE_OK);
  expect(f.asked).toHaveLength(asked);
});

test("a pass saved before the account service's address stopped parsing still lets the PC in while it holds", async () => {
  const f = await fixture();
  await f.online();
  await f.restart({ accountService: BAD_URL }); await f.start();
  expect(await bounded(Promise.race([f.synced.then((s) => s["relay_pass"]), f.refused]))).toEqual(ENFORCE_OK);
  await f.nameAccount("acct_2");
  expect(f.service.status().pass?.state).toBe("ok");
});

test("a staging pass kept from before goes to no production relay while the account service's address does not parse", async () => {
  const f = await fixture();
  await f.saveStalePass(STAGING_ACCOUNT_SERVICE);
  await f.restart({ relay: GLOBAL_RELAY, ovisRelays: undefined, accountService: BAD_URL }); await f.start();
  expect(await bounded(f.refused)).toEqual({ code: 4402, reason: "relay pass required" });
  expect([f.dialed.every((s) => s.pass === null), f.service.status().pass?.state]).toEqual([true, "unavailable"]);
});

test("a staging pass kept from before goes to the global relay through pairing neither, while the account service's address does not parse", async () => {
  const f = await fixture("grace");
  await f.saveStalePass(STAGING_ACCOUNT_SERVICE);
  await f.restart({ relay: GLOBAL_RELAY, ovisRelays: undefined, pairCodeRelay: GLOBAL_RELAY, accountService: BAD_URL }); await f.start();
  await bounded(f.synced); await bounded(f.service.pairCode());
  const hosts = f.dialed.filter((s) => s.path === "/v1/pair");
  expect(hosts.length).toBeGreaterThan(0);
  expect(hosts.map((s) => [s.origin, s.pass])).toEqual(hosts.map(() => [GLOBAL_RELAY, null]));
});

test("a relay that is not Ovis's gets no pass, and the account service is never asked", async () => {
  const f = await fixture();
  await f.nameAccount("acct_1"); await f.restart({ ovisRelays: [] }); await f.start(); await bounded(f.refused);
  expect([f.headers.every((s) => s === undefined), f.asked, f.service.status().pass]).toEqual([true, [], undefined]);
});

test("a test PC on a staging copy of Ovis's relay (OVIS_RELAY_STAGING=1 with OVIS_RELAY_URL) sends it the pass as to Ovis's own", async () => {
  const f = await fixture();
  await f.nameAccount("acct_1");
  await withEnv({ OVIS_RELAY_STAGING: "1", OVIS_RELAY_URL: f.origin }, async () => {
    await f.restart({ relay: undefined, ovisRelays: undefined, accountService: "https://Account-Staging.devswha.workers.dev." });
    await f.start();
    expect((await bounded(f.synced))["relay_pass"]).toEqual(ENFORCE_OK);
    expect(f.headers.at(-1)?.[RELAY_PASS_HEADER]).toStartWith("ovp1.");
  });
});

test("the staging setting does nothing with any account service but Ovis's staging one: the relay it names gets no pass", async () => {
  const f = await fixture();
  await f.nameAccount("acct_1");
  await withEnv({ OVIS_RELAY_STAGING: "1", OVIS_RELAY_URL: f.origin }, async () => {
    for (const accountService of [DEFAULT_ACCOUNT_SERVICE, "https://account.ovis.sh.", "https://ACCOUNT.ovis.sh", "https://account.test"]) {
      const before = f.dialed.length;
      await f.restart({ relay: undefined, ovisRelays: undefined, accountService }); await f.start();
      expect([accountService, f.service.status().pass]).toEqual([accountService, undefined]);
      await bounded(f.refused);
      expect(f.dialed.slice(before).every((s) => s.pass === null)).toBe(true);
    }
  });
});

test("with the staging setting the PC uses the one relay OVIS_RELAY_URL names, a regional Ovis one included, and sends its pass there only", async () => {
  const regional = REGIONAL_RELAYS[0]!, f = await fixture();
  await f.nameAccount("acct_1");
  await withEnv({ OVIS_RELAY_STAGING: "1", OVIS_RELAY_URL: regional }, async () => {
    await f.restart({ relay: undefined, ovisRelays: undefined, accountService: STAGING_ACCOUNT_SERVICE }); await f.start();
    expect((await bounded(f.synced))["relay_pass"]).toEqual(ENFORCE_OK);
    expect(f.dialed.map((s) => s.origin)).toEqual(f.dialed.map(() => regional));
  });
});

test("on an enforcing relay, a PC with its pass holds its typed code's nameplate by proving its key, and a device finds the PC there", async () => {
  const f = await fixture();
  await f.online();
  const minted = await bounded(f.service.pairCode());
  const offer = await bounded(offerFromCode(minted!.code, { relay: f.origin, connect: (a) => new WebSocket(a.replace(f.origin, `ws://127.0.0.1:${f.relayPort}`)) }));
  expect(offer.server_id).toBe(minted!.server_id);
});

test("a pass the relay refuses is dropped and a new one asked for at once", async () => {
  const f = await fixture();
  await f.nameAccount("acct_1"); await f.saveStalePass(); await f.start();
  expect(await bounded(f.refused)).toEqual({ code: 4402, reason: "relay pass invalid" });
  expect((await bounded(f.synced))["relay_pass"]).toEqual(ENFORCE_OK);
  expect(f.service.status().phase).toBe("online");
});

test("a pass renewed while online goes to the relay on the open control socket", async () => {
  const f = await fixture();
  await f.online();
  await f.nameAccount("acct_2"); await f.nameAccount("acct_1");
  expect(JSON.parse(await bounded(f.renewal))).toEqual({ type: "relay_pass", pass: expect.stringMatching(/^ovp1\./) });
});

test("in grace, a PC that signs in sends its pass on the open control socket and the sign-in notice is over", async () => {
  const f = await fixture("grace");
  await f.start();
  expect((await bounded(f.synced))["relay_pass"]).toEqual({ state: "missing", enforce_at: ENFORCE_AT, mode: "grace" });
  expect(f.service.status().pass).toMatchObject({ relay: "missing", enforce_at: ENFORCE_AT });
  await f.nameAccount("acct_1"); await bounded(f.renewal);
  expect(f.service.status().pass).toEqual({ ...PASS_OK, enforced: false });
});

test("a pass that allows no new client sessions is told in the status; one that allows them again clears it", async () => {
  const f = await fixture();
  f.signing.newSessions = false;
  await f.nameAccount("acct_1"); await f.savePass(); await f.start(); await bounded(f.synced);
  expect(f.service.status().pass).toEqual({ ...PASS_OK, new_sessions: false });
  f.signing.newSessions = true;
  await f.nameAccount("acct_2"); await f.nameAccount("acct_1"); await bounded(f.renewal);
  expect(f.passVersions.length).toBeGreaterThan(0);
  expect([f.passVersions.every((v) => JSON.stringify(v) === "[1,2]"), f.service.status().pass]).toEqual([true, PASS_OK]);
});

test("with passes off on the relay, a pass that allows no new client sessions is not told in the status", async () => {
  const f = await fixture("off");
  f.signing.newSessions = false; f.hooks.signing = () => f.synced;
  await f.online(); await bounded(f.renewal);
  expect(f.service.status().pass).toEqual({ state: "ok", relay: null, enforce_at: null, refused: false, enforced: false });
});

test("naming the same account again asks the account service nothing more", async () => {
  const f = await fixture();
  await f.online();
  const asked = f.asked.length;
  await f.nameAccount("acct_1"); await f.nameAccount("acct_1");
  expect(f.asked).toHaveLength(asked);
});

test("naming the same account again asks again while this PC holds no pass (it was not listed a moment ago)", async () => {
  const f = await fixture("grace");
  f.listed.clear(); f.hooks.refused = () => f.listed.add("acct_1");
  await f.online(); await f.nameAccount("acct_1");
  expect(JSON.parse(await bounded(f.renewal))).toEqual({ type: "relay_pass", pass: expect.stringMatching(/^ovp1\./) });
});

test("naming the same account again keeps the scheduled retry after a refusal for the account's limit", async () => {
  const f = await fixture("grace"), answered = deferred<void>();
  f.hooks.limited = () => answered.resolve(); f.limited.add("acct_1");
  await f.online(); await bounded(answered.promise);
  const asked = f.asked.length;
  await f.nameAccount("acct_1"); await f.nameAccount("acct_1");
  expect(f.asked).toHaveLength(asked);
});
