import { afterEach, expect, it, spyOn } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bytesToHex } from "@noble/hashes/utils.js";
import { startBunRelay } from "../relay/bun.ts";
import { FakeAccountService } from "../shared/account-service-fake.ts";
import { approveJoin, vouchedAdmission } from "../src/lib/account/join.ts";
import { AccountService } from "../src/lib/account/service.ts";
import { memoryAccountStore } from "../src/lib/account/store.ts";
import { vouchedPcName } from "../src/lib/account/vouched-pc.ts";
import type { Machine, RemotePairingRequest } from "../shared/machines.ts";
import { importPublicKey } from "../shared/relay-e2ee.ts";
import { FrameType, PAIR_INTENT_VOUCHED } from "../shared/relay-mux.ts";
import { decodeOffer } from "../shared/relay-offer.ts";
import type { SessionFrame } from "../shared/relay-mux-engine.ts";
import { startFakePushService } from "./push.fake.ts";
import { readDeviceRegistry } from "./devices.ts";
import { createServer } from "./index.ts";
import { RelayService } from "./relay/service.ts";
import { RelaySession } from "./relay/session.ts";
import { rotateRelayIdentity } from "./relay/identity.ts";
import type { RelayPcKey } from "./relay-pc.ts";
import { bounded, deferred, relayConnection } from "./relay/test-helpers.ts";
import { tempTracker } from "./server-test-helpers.ts";

const dirs = tempTracker("ovis-relay-account-pc-");
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); dirs.cleanup(); });

const ACCOUNT = "acct_1";
const allow = { async limit() { return { success: true }; } };
const machineHeaders = (base: string) => ({ origin: base, "x-herdr-machine": "1", "x-herdr-update": "1", "content-type": "application/json" });
const post = (base: string, path: string, body: unknown, signal?: AbortSignal) =>
  fetch(`${base}/api/machines/relay/account/${path}`, { method: "POST", headers: machineHeaders(base), body: JSON.stringify(body), ...(signal ? { signal } : {}) });
const listMachines = async (base: string) => ((await (await fetch(`${base}/api/machines`, { headers: { origin: base } })).json()) as { machines: Machine[] }).machines;
const relayKeys = (aState: string): string[] => (existsSync(join(aState, "relay-pcs")) ? readdirSync(join(aState, "relay-pcs")) : []);
const findDevice = (bState: string, key: string) => { const r = readDeviceRegistry(join(bState, "devices.json")); return r.kind === "ok" ? r.devices.find((d) => d.relay_public_key === key) : undefined; };
const pairOnce = async (base: string, ticket: string) => lines(await post(base, "pair", { ticket }))();

function lines(response: Response) {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  return async (): Promise<{ waiting?: true; digits?: string; machine?: Machine; error?: { code: string } }> => {
    for (;;) {
      const end = buffer.indexOf("\n");
      if (end >= 0) { const line = buffer.slice(0, end); buffer = buffer.slice(end + 1); return JSON.parse(line); }
      const chunk = await bounded(reader.read(), 30_000);
      if (chunk.done) throw new Error("The pair answer ended");
      buffer += chunk.value;
    }
  };
}

function remotePrompt(b: ReturnType<typeof createServer>, check: (l: RemotePairingRequest[]) => boolean = (l) => l.length > 0): Promise<RemotePairingRequest[]> {
  const found = deferred<RemotePairingRequest[]>();
  const stop = b.context.services.relay.approvals.subscribeRemote((list) => { if (check(list)) found.resolve(list); });
  return bounded(found.promise, 30_000).finally(stop);
}

async function start(base: string, pc: unknown) {
  const response = await post(base, "start", { pc });
  return { status: response.status, body: await response.json() as { ticket: string; key: string; label: string; error?: { code: string } } };
}

async function accountPcs(options: { clock?: () => number; accountOpensAll?: boolean } = {}) {
  const relay = startBunRelay({ port: 0, limiters: { perAddress: allow, global: allow } });
  cleanup.push(() => relay.stop());
  const synced = deferred<void>();
  const local = (url: string): WebSocket => {
    const target = new URL(url), socket = new WebSocket(`ws://127.0.0.1:${relay.port}${target.pathname}${target.search}`);
    if (target.searchParams.get("role") === "server" && !target.searchParams.has("connection_id")) {
      socket.addEventListener("message", (e) => { if (typeof e.data === "string" && JSON.parse(e.data).type === "sync") synced.resolve(); });
    }
    return socket;
  };
  const service = new FakeAccountService(options.clock ?? Date.now), accountOpensAll = options.accountOpensAll ?? true;
  service.opensAll = accountOpensAll;
  const token = service.issueToken(ACCOUNT), bState = dirs.make(), aState = dirs.make();
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const memberKey = Buffer.from(await crypto.subtle.exportKey("spki", keys.publicKey)).toString("base64url");
  if (accountOpensAll) service.registerDevice(ACCOUNT, memberKey, "Owner's phone");
  const member = { id: randomBytes(8).toString("hex"), label: "Owner's phone", role: "drive", token_hash: randomBytes(32).toString("hex"), relay_public_key: memberKey, account: ACCOUNT, created_at: new Date().toISOString(), last_seen_at: null };
  writeFileSync(join(bState, "devices.json"), JSON.stringify({ gate_closed_at: member.created_at, devices: [member] }), { mode: 0o600 });
  const relayService = new RelayService({ stateDir: bState, relay: `wss://127.0.0.1:${relay.port}`, connect: local });
  const baseServerOpts = { port: 0, hostname: "127.0.0.1", token: "", tailscaleOwner: null, sidecar: false, registerBridge: false, accountOpensAll, platform: "linux" as const, accountService: { url: "https://account.test", fetch: service.fetch } };
  const b = createServer({ ...baseServerOpts, stateDir: bState, relay: relayService, pushLoopbackHttp: true });
  cleanup.push(async () => { await relayService.shutdown(); b.stop(); });
  const bBase = `http://127.0.0.1:${b.port}`;
  expect((await fetch(`${bBase}/api/relay/start`, { method: "POST", headers: { origin: bBase, "x-herdr-update": "1" } })).status).toBe(200);
  await bounded(synced.promise);
  const { code: _code, ...offer } = decodeOffer(((await (await fetch(`${bBase}/api/relay/offer`, { method: "POST", headers: { origin: bBase, "x-herdr-update": "1" } })).json()) as { url: string }).url)!;
  const registerPc = (id: string, label: string, pubKey: string) => service.fetch(new Request(`https://account.test/v1/pcs/${id}`, { method: "PUT", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ label, public_key: bytesToHex(importPublicKey(pubKey)), relay: offer.relay }) }));
  await registerPc(offer.server_id, "Desk", offer.server_public_key);
  if (accountOpensAll) expect(await b.context.services.accountMailbox.readSnapshot()).toMatchObject({ committed: true });
  const aRelayIdentity = rotateRelayIdentity(aState);
  await registerPc(aRelayIdentity.server_id, "Source PC", aRelayIdentity.public_key);
  writeFileSync(join(aState, "devices.json"), JSON.stringify({ gate_closed_at: member.created_at, devices: [{ ...member, id: randomBytes(8).toString("hex") }] }), { mode: 0o600 });
  const a = createServer({ ...baseServerOpts, stateDir: aState, relayPcSocket: local });
  cleanup.push(() => a.stop());
  const aBase = `http://127.0.0.1:${a.port}`;
  const approver = async () => {
    const holder = { app: b, closes: [] as (() => void)[], stateDir: bState, close() {} };
    cleanup.push(() => { for (const close of holder.closes) close(); });
    const link = await relayConnection(holder as never, { serverId: offer.server_id });
    await link.auth({ keys, publicKey: memberKey, id: member.id });
    return {
      async decide(id: string, decision: "approve" | "decline", digits?: string): Promise<number> {
        const request = link.open("/api/relay/pairing", { method: "POST", headers: [["content-type", "application/json"], ["x-herdr-machine", "1"]], body: "stream" });
        void request.stream.sendBody(new Response(JSON.stringify({ id, decision, ...(digits === undefined ? { proven_server_id: aRelayIdentity.server_id, pc_label: "Source PC" } : { digits }) })).body!).catch(() => {});
        return (await request.response).status;
      },
    };
  };
  const admit = (key: string, serverId = offer.server_id) => service.fetch(new Request("https://account.test/v1/admissions", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ server_id: serverId, label: "Ovis on A", key }) }));
  const pc = { server_id: offer.server_id, server_public_key: offer.server_public_key, relay: offer.relay, name: "Desk" };
  return { a, aBase, aState, aRelayIdentity, b, bState, member, keys, service, pc, approver, admit };
}

type Pcs = Awaited<ReturnType<typeof accountPcs>>;
async function beginPromptedPair(f: Pcs, signal?: AbortSignal) {
  const started = await start(f.aBase, f.pc);
  expect([started.status, (await f.admit(started.body.key)).status]).toEqual([200, 200]);
  const prompted = remotePrompt(f.b), next = lines(await post(f.aBase, "pair", { ticket: started.body.ticket }, signal));
  expect(await next()).toEqual({ waiting: true });
  return { started, next, request: (await prompted)[0]! };
}
async function cancelPromptedPair(f: Pcs) {
  const abort = new AbortController(), { started } = await beginPromptedPair(f, abort.signal);
  const withdrawn = remotePrompt(f.b, (l) => l.length === 0);
  abort.abort(); await withdrawn;
  return started;
}

function olderB(): number[] {
  const admit = Object.getOwnPropertyDescriptor(RelaySession.prototype, "admit")!.value as (this: RelaySession, frame: SessionFrame) => Promise<void>;
  const asked: number[] = [];
  Object.defineProperty(RelaySession.prototype, "admit", { configurable: true, writable: true, value(this: RelaySession, frame: SessionFrame) {
    asked.push(frame.type);
    if (frame.type !== FrameType.HELLO) return admit.call(this, frame);
    return admit.call(this, { ...frame, payload: { ...frame.payload, features: frame.payload.features.filter((f) => f !== PAIR_INTENT_VOUCHED) } });
  } });
  cleanup.push(() => { Object.defineProperty(RelaySession.prototype, "admit", { configurable: true, writable: true, value: admit }); });
  return asked;
}

it("adds a PC of the account with one member tap, journals and announces its watch row, and persists after restart", async () => {
  const { a, aBase, aState, aRelayIdentity, b, bState, member, keys, service, pc, approver, admit } = await accountPcs({ accountOpensAll: true });
  expect(await (await post(aBase, "check", { pcs: [pc] })).json()).toEqual({ pcs: [{ server_id: pc.server_id, state: "ready" }] });
  const started = await start(aBase, pc);
  expect([started.status, relayKeys(aState)]).toEqual([200, []]);
  const store = memoryAccountStore(), token = service.issueToken(ACCOUNT);
  await store.set("session", { account: ACCOUNT, service: "https://account.test", provider: "github", access_token: token, refresh_token: "fixture", expires_at: Date.now() + 3_600_000 });
  const account = new AccountService({ store, fetch: service.fetch });
  await account.putPc(aRelayIdentity.server_id, { label: "Source PC", public_key: bytesToHex(importPublicKey(aRelayIdentity.public_key)), relay: pc.relay });
  await a.context.services.accountMailbox.pull();
  const pendingBefore = readFileSync(join(aState, "account-pending.json"), "utf8");
  expect((await service.fetch(new Request("https://account.test/v1/push", { method: "PUT", headers: { authorization: "Bearer " + token }, body: JSON.stringify({ endpoint: "https://push.test/member", keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) } }) }))).status).toBe(204);
  expect((await admit(started.body.key)).status).toBe(200);
  expect(service.rings().map((r) => r.endpoint)).toEqual(["https://push.test/member"]);
  const push = await startFakePushService(); cleanup.push(() => push.stop());
  b.context.services.core.push.subscribe(push.subscription, undefined, member.id);
  const member0 = await approver(), prompted = remotePrompt(b), next = lines(await post(aBase, "pair", { ticket: started.body.ticket }));
  expect(await next()).toEqual({ waiting: true });
  const [request] = await prompted;
  expect(request).toMatchObject({ intent: "pc", vouched: true, key: started.body.key, label: aRelayIdentity.server_id, proven_server_id: aRelayIdentity.server_id });
  expect(b.context.services.relay.approvals.list()).toEqual([]);
  const evidence = { account: ACCOUNT, accountKey: member.relay_public_key, paired: { list: async () => [aRelayIdentity, { server_id: pc.server_id, public_key: pc.server_public_key }].map((id) => ({
    account: ACCOUNT, public_spki: member.relay_public_key, private_key: keys.privateKey, device_id: member.id,
    server_id: id.server_id, server_public_key: id.public_key, relay: pc.relay, label: "Member phone", account_enrollment: { account: ACCOUNT, state: "complete" },
  })) } };
  const shownPc = await vouchedPcName(account, { ...request!, through: pc.server_id }, evidence);
  expect(shownPc).toBe("Source PC");
  await approveJoin({ service: account, request: request!, through: pc.server_id, pc: evidence, shownPc,
    shown: vouchedAdmission(await account.recentAdmissions(), pc.server_id, request!.key, Date.now()) ?? null,
    decide: async (answer, digits) => { expect(digits).toBeUndefined(); expect(await member0.decide(request!.id, answer, digits)).toBe(200); },
    admit: async () => { throw new Error("The PC must not become an account member"); } });
  const { machine } = await next();
  expect(machine).toMatchObject({ kind: "relay", name: "Desk", relay: { server_id: pc.server_id } });
  const row = findDevice(bState, started.body.key);
  expect(row).toMatchObject({ label: "Source PC", role: "watch", added_by: member.id });
  expect((await push.waitFor(({ payload }) => payload.body === "New device paired: Source PC", "member enrollment notification", 5_000)).vapidValid).toBe(true);
  expect(b.context.services.devices.noticeReplay(member.id)?.notices).toContainEqual(expect.objectContaining({ kind: "admit", key: started.body.key, row: row?.id, by: member.id }));
  expect(row).not.toHaveProperty("account"); expect(row).not.toHaveProperty("account_add");
  expect([service.mailbox(pc.server_id, ACCOUNT), readFileSync(join(aState, "account-pending.json"), "utf8"), relayKeys(aState)]).toEqual([[], pendingBefore, [`${machine!.id}.json`]]);
  expect(readFileSync(join(aState, "relay-pcs.json"), "utf8")).toContain(machine!.id);
  expect((await listMachines(aBase)).some((m) => m.id === machine!.id && m.kind === "relay")).toBe(true);
  expect((await start(aBase, pc)).body.error?.code).toBe("account_pc_added");
  a.stop();
  const again = createServer({ port: 0, hostname: "127.0.0.1", stateDir: aState, token: "", tailscaleOwner: null, sidecar: false, registerBridge: false, accountOpensAll: true });
  cleanup.push(() => again.stop());
  expect((await listMachines(`http://127.0.0.1:${again.port}`)).some((m) => m.id === machine!.id && m.kind === "relay")).toBe(true);
}, 60_000);

it("a receiver without the device journal cannot offer a vouched tap", async () => {
  const { aBase, b, pc } = await accountPcs({ accountOpensAll: false });
  expect([(await start(aBase, pc)).body.error?.code, b.context.services.relay.approvals.remoteList()]).toEqual(["account_pc_outdated", []]);
});

it("admits the PC's server there as a device that only watches: reads pass through it, writes and adding PCs there are refused", async () => {
  const f = await accountPcs(), member = await f.approver(), { started, next, request } = await beginPromptedPair(f);
  expect(await member.decide(request.id, "approve")).toBe(200);
  const { machine } = await next();
  expect([findDevice(f.bState, started.body.key)?.role, (await listMachines(f.aBase)).find((m) => m.id === machine!.id)?.view_only]).toEqual(["watch", true]);
  expect(machine).toMatchObject({ kind: "relay", state: "connected", error: null });
  const onB = (method: string, path: string, body?: unknown) => fetch(`${f.aBase}/api/machines/${machine!.id}/${path}`, { method, headers: machineHeaders(f.aBase), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  expect([(await onB("GET", "session")).status, (await onB("GET", "system")).status]).toEqual([200, 200]);
  for (const [path, body] of [["pane/input", { pane_id: "w1:p1", text: "x" }], ["machines/relay/account/check", { pcs: [] }], ["machines/relay/account/start", { pc: f.pc }]] as const) {
    const refused = await onB("POST", path, body);
    expect([path, refused.status, ((await refused.json()) as { error: { code: string } }).error.code]).toEqual([path, 403, "read_only"]);
  }
}, 60_000);

it("adds nothing on Deny or a legacy digit answer", async () => {
  for (const answer of ["decline", "wrong"] as const) {
    const f = await accountPcs(), member = await f.approver(), { started, next, request } = await beginPromptedPair(f);
    await member.decide(request.id, answer === "decline" ? "decline" : "approve", answer === "decline" ? undefined : "123456");
    expect([(await next()).error?.code, findDevice(f.bState, started.body.key), relayKeys(f.aState), existsSync(join(f.aState, "relay-pcs.json"))])
      .toEqual(["account_pc_declined", undefined, [], false]);
  }
}, 120_000);

it("is refused before any prompt without an admission, with a stale one, or with one for another key", async () => {
  for (const kind of ["none", "stale", "other key"] as const) {
    const { aBase, aState, b, pc, admit } = await accountPcs(kind === "stale" ? { clock: () => Date.now() - 11 * 60_000 } : {});
    const started = await start(aBase, pc);
    if (kind === "stale") await admit(started.body.key);
    if (kind === "other key") {
      const other = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
      await admit(Buffer.from(await crypto.subtle.exportKey("spki", other.publicKey)).toString("base64url"));
    }
    let prompted = false;
    const stop = b.context.services.relay.approvals.subscribeRemote((list) => { if (list.length > 0) prompted = true; });
    const answer = await pairOnce(aBase, started.body.ticket);
    stop();
    expect([kind, answer.error?.code, answer.digits, prompted, relayKeys(aState)]).toEqual([kind, "account_pc_refused", undefined, false, []]);
    expect(() => b.context.services.devices.assertRelayPairing("vouched")).not.toThrow();
  }
}, 120_000);

it("cancelling while it waits ends the comparison on B and keeps nothing on A", async () => {
  const f = await accountPcs(), started = await cancelPromptedPair(f);
  expect([(await listMachines(f.aBase)).some((m) => m.kind === "relay"), relayKeys(f.aState), (await pairOnce(f.aBase, started.body.ticket)).error?.code])
    .toEqual([false, [], "account_pc_gone"]);
}, 60_000);

it("adds a PC on an Add right after a cancelled one: the key that PC was asked for, still admitted there, is asked for again", async () => {
  const f = await accountPcs(), first = await cancelPromptedPair(f);
  const member = await f.approver(), { started: again, next, request } = await beginPromptedPair(f);
  expect(await member.decide(request.id, "approve")).toBe(200);
  const { machine } = await next();
  expect(machine).toMatchObject({ kind: "relay", relay: { server_id: f.pc.server_id } });
  expect([again.body.key, again.body.ticket !== first.body.ticket, relayKeys(f.aState)]).toEqual([first.body.key, true, [`${machine!.id}.json`]]);
}, 60_000);

it("asks a PC once when two windows add it together: the second is told it is being added", async () => {
  const f = await accountPcs(), two = await start(f.aBase, f.pc);
  await f.admit(two.body.key);
  await beginPromptedPair(f);
  expect([(await pairOnce(f.aBase, two.body.ticket)).error?.code, f.b.context.services.relay.approvals.remoteList().length]).toEqual(["account_pc_busy", 1]);
}, 60_000);

it("reports an older PC as outdated and sends it nothing to pair", async () => {
  const { aBase, aState, b, pc } = await accountPcs(), asked = olderB();
  expect(await (await post(aBase, "check", { pcs: [pc] })).json()).toEqual({ pcs: [{ server_id: pc.server_id, state: "outdated" }] });
  const started = await start(aBase, pc);
  expect([started.status, started.body.error?.code, asked.includes(FrameType.PAIR_REQUEST), asked.includes(FrameType.PAIR), b.context.services.relay.approvals.remoteList(), relayKeys(aState)])
    .toEqual([409, "account_pc_outdated", false, false, [], []]);
}, 60_000);

it("refuses a PC whose ID is not the one its key gives, or whose relay is not a wss: origin", async () => {
  const { aBase, pc } = await accountPcs();
  expect([(await start(aBase, { ...pc, server_id: "0".repeat(32) })).body.error?.code, (await post(aBase, "check", { pcs: [{ ...pc, relay: "https://relay.example" }] })).status]).toEqual(["account_pc_invalid", 400]);
}, 60_000);

it("sends nothing to pair to a PC that runs an older Ovis by the time it is asked, even after it took the start", async () => {
  const { aBase, aState, b, pc, admit } = await accountPcs(), started = await start(aBase, pc);
  expect(started.status).toBe(200); await admit(started.body.key);
  const asked = olderB();
  expect([(await pairOnce(aBase, started.body.ticket)).error?.code, asked.includes(FrameType.HELLO), asked.includes(FrameType.PAIR_REQUEST), b.context.services.relay.approvals.list(), b.context.services.relay.approvals.remoteList(), relayKeys(aState)])
    .toEqual(["account_pc_outdated", true, false, [], [], []]);
}, 60_000);

it("takes a ticket for ten minutes only", async () => {
  const { aBase, b, pc, admit } = await accountPcs(), started = await start(aBase, pc);
  await admit(started.body.key);
  const now = performance.now.bind(performance), later = spyOn(performance, "now").mockImplementation(() => now() + 11 * 60_000);
  try { expect((await pairOnce(aBase, started.body.ticket)).error?.code).toBe("account_pc_gone"); } finally { later.mockRestore(); }
  expect(b.context.services.relay.approvals.remoteList()).toEqual([]);
}, 60_000);

it("writes the key it made for a PC only while that PC's comparison runs, or once that PC is added", async () => {
  const { a, aBase, aState, pc } = await accountPcs(), started = await start(aBase, pc);
  const held = (a.context.services.core.machines as unknown as { accountPcTickets: Map<string, { key: RelayPcKey }> }).accountPcTickets.get(started.body.ticket)!;
  await expect(held.key.update(pc.server_id, (current) => ({ ...(current ?? { server_id: pc.server_id, server_public_key: pc.server_public_key, relay: pc.relay, label: "x", public_spki: started.body.key, private_key: undefined as unknown as CryptoKey, device_id: null }), device_id: "0011223344556677" }))).rejects.toThrow("removed");
  expect(relayKeys(aState)).toEqual([]);
}, 60_000);

it("refuses to pair this PC with itself", async () => {
  const { aBase, aRelayIdentity, pc } = await accountPcs();
  const started = await start(aBase, { ...pc, server_id: aRelayIdentity!.server_id, server_public_key: aRelayIdentity!.public_key, name: "This PC" });
  expect([started.status, started.body.error?.code]).toEqual([409, "account_pc_self"]);
}, 60_000);
