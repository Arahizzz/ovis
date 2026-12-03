import { afterEach, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bytesToHex } from "@noble/hashes/utils.js";
import { accountDeviceId, newRecordId, signAccountRecord, type AccountRecord, type UnsignedAccountRecord } from "../../shared/account-records.ts";
import { FakeAccountService } from "../../shared/account-service-fake.ts";
import { exportPublicKey, generateKeyPair, importPublicKey } from "../../shared/relay-e2ee.ts";
import { ACCOUNT_FEATURE, FrameType } from "../../shared/relay-mux.ts";
import { deriveServerId } from "../../shared/relay-server-proof.ts";
import { DeviceStore, mergeAccountTombstones, readDeviceRegistry } from "../devices.ts";
import { privateStateFs } from "../private-state.ts";
import { rotateRelayIdentity } from "../relay/identity.ts";
import { pullForRefusedSignIn } from "../relay/refused-signin.ts";
import { bounded, deferred, relayAccountFixture, relayConnection, relayDevice, relayFixture } from "../relay/test-helpers.ts";
import { tempTracker, withTempDir, withTestServer, writeFiles } from "../server-test-helpers.ts";
import { mergeRegistries } from "../state-merge.ts";
import { AccountHolds } from "./holds.ts";
import { AccountIntroductions, INTRODUCTION_TTL_MS } from "./introductions.ts";
import { AccountMailbox, PENDING_MAX, SIGN_IN_PULL_MS, SIGN_IN_PULL_RETRY_MS } from "./mailbox.ts";
import { phone as accountKey, type Phone as AccountKey } from "./pairing.test-helpers.ts";
import { applyAccountRecords, applyEnrollment } from "./records.ts";

type Fixture = ReturnType<typeof relayFixture>;
type Link = Awaited<ReturnType<typeof relayConnection>>;
type Device = Awaited<ReturnType<typeof relayDevice>>;

const SERVER_ID = "0123456789abcdef0123456789abcdef";
const ACCOUNT = "acct_1";
const SPKI_HELD = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEohc9drfTsvgAQFPdfyJRNVK8kwTU5TT1EGzwz2pYouZoYlXQEUOwFcKAsplXf9r8jjWDrG4tVcnnqT2-bIq4Ig";
const guard = [["content-type", "application/json"], ["x-herdr-machine", "1"]] as const;
const fixtures: Fixture[] = [];
const temps = tempTracker("ovis-account-");
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); temps.cleanup(); });

function fixture(options: Parameters<typeof relayFixture>[1] = {}): Fixture {
  // This suite covers the released signed-add/enrollment protocol, not whole-list Step 2.
  const made = relayFixture(false, { accountOpensAll: false, ...options });
  fixtures.push(made);
  return made;
}

const issued = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
const sign = (record: UnsignedAccountRecord, key: AccountKey) => signAccountRecord(record, key.keys.privateKey);
const add = (signer: AccountKey, key: string, account = ACCOUNT, extra: Partial<Extract<UnsignedAccountRecord, { kind: "add" }>> = {}) =>
  sign({ v: 1, kind: "add", account, key, label: "Mac app", role: "drive", issued_at: issued(), id: newRecordId(), signer: signer.spki, ...extra }, signer);
const remove = (signer: AccountKey, key: string, extra: Partial<Extract<UnsignedAccountRecord, { kind: "remove" }>> = {}) =>
  sign({ v: 1, kind: "remove", account: ACCOUNT, key, issued_at: issued(), id: newRecordId(), signer: signer.spki, ...extra }, signer);
const watchAdd = (signer: AccountKey, key: string) => add(signer, key, ACCOUNT, { label: "Tablet", role: "watch" });
const olderRemove = (signer: AccountKey, key: string) => remove(signer, key, { issued_at: issued(-60_000) });
const linkRecord = (device: Device, key: AccountKey, overrides: Partial<Record<"server_id" | "device_id" | "old_key", string>> = {}) =>
  sign({ v: 1, kind: "link", account: ACCOUNT, key: key.spki, server_id: SERVER_ID, device_id: device.id, old_key: device.publicKey,
    issued_at: issued(), id: newRecordId(), signer: key.spki, ...overrides }, key);

async function signedIn(f: Fixture, device: Device, serverId?: string): Promise<Link> {
  const link = await relayConnection(f, serverId ? { serverId } : undefined);
  await link.auth(device);
  return link;
}

async function post(link: Link, target: string, body: unknown) {
  const request = link.open(target, { method: "POST", headers: guard, body: "stream" });
  void request.stream.sendBody(new Response(JSON.stringify(body)).body ?? new ReadableStream()).catch(() => {});
  const response = await request.response;
  const text = await response.text();
  return { status: response.status, body: (text === "" ? {} : JSON.parse(text)) as Record<string, unknown> & { error?: { code: string }; results?: { outcome: string; code?: string }[] } };
}

const postRecords = (link: Link, records: readonly unknown[]) => post(link, "/api/account/records", { records });
const postRecord = async (link: Link, record: unknown) => (await postRecords(link, [record])).body.results?.[0];
const enroll = (link: Link, records: readonly unknown[] = [], extra: Record<string, unknown> = {}) =>
  post(link, "/api/account/enroll", { account: ACCOUNT, records, ...extra });
const outcomes = (res: Awaited<ReturnType<typeof post>>) => res.body.results?.map(({ outcome, code }) => code ?? outcome);
const status = async <T = { account: string | null; members: number; unlinked: string[] }>(link: Link, query = "") =>
  await (await link.open(`/api/account/status${query}`).response).json() as T;
const startCode = async (link: Link) => ((await post(link, "/api/devices/pair/start", {})).body as unknown as { code: string }).code;
const writeJson = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
const readJson = <T = Record<string, unknown>>(path: string) => JSON.parse(readFileSync(path, "utf8")) as T;
const keys = (n: number) => Promise.all(Array.from({ length: n }, accountKey));

async function linkLegacy(f: Fixture) {
  const legacy = await relayDevice(f);
  const key = await accountKey();
  expect((await post(await signedIn(f, legacy), "/api/account/link", { record: await linkRecord(legacy, key) })).status).toBe(200);
  return { legacy, key, device: { keys: key.keys, publicKey: key.spki, id: legacy.id } as Device };
}

async function member(f: Fixture): Promise<{ device: Device; key: AccountKey; link: Link }> {
  const { device, key } = await linkLegacy(f);
  const link = await signedIn(f, device);
  expect((await enroll(link)).status).toBe(200);
  return { device, key, link };
}

async function memberPc(options?: Parameters<typeof relayFixture>[1]) {
  const f = fixture(options);
  return { f, devices: f.app.context.services.devices, ...(await member(f)) };
}

function registryRow(f: Fixture, id: string) {
  const registry = readDeviceRegistry(join(f.stateDir, "devices.json"));
  return registry.kind === "ok" ? registry.devices.find((d) => d.id === id) : undefined;
}

async function mailboxService(f: Fixture, service = new FakeAccountService()) {
  const identity = rotateRelayIdentity(f.stateDir);
  const token = service.issueToken(ACCOUNT);
  const headers = { authorization: `Bearer ${token}` };
  await service.fetch(new Request(`https://account.test/v1/pcs/${identity.server_id}`, {
    method: "PUT", headers, body: JSON.stringify({ label: "PC", public_key: bytesToHex(importPublicKey(identity.public_key)), relay: "wss://relay.ovis.sh" }),
  }));
  const leave = async (record: AccountRecord) => {
    const res = await service.fetch(new Request("https://account.test/v1/records", { method: "POST", headers, body: JSON.stringify({ server_ids: [identity.server_id], record }) }));
    expect(res.ok).toBe(true);
  };
  return { service, identity, token, headers, leave };
}

const makeMailbox = (f: Fixture, opts: Partial<ConstructorParameters<typeof AccountMailbox>[0]> = {}) =>
  new AccountMailbox({ devices: f.app.context.services.devices, identity: () => undefined, service: "https://account.test", ...opts });

async function fillPending(f: Fixture, kind: "add" | "remove", count = PENDING_MAX, stranger?: AccountKey) {
  const s = stranger ?? await accountKey();
  const pendingPath = join(f.stateDir, "account-pending.json");
  const list = await Promise.all(Array.from({ length: count }, async () => (kind === "add" ? add : remove)(s, (await accountKey()).spki)));
  writeJson(pendingPath, list);
  return { pendingPath, stranger: s, list };
}

function introducedPc(name = "nuc") {
  const pair = generateKeyPair();
  return { server_id: deriveServerId(pair.publicKey), server_public_key: exportPublicKey(pair.publicKey), relay: "wss://relay.ovis.sh", name };
}

async function interrupted(rowCreated: string, removed: string, mutateRow?: (row: Record<string, unknown>) => Record<string, unknown>) {
  const stateDir = temps.make("ovis-account-interrupted-");
  const key = (await accountKey()).spki;
  const base = { id: "00112233445566aa", label: "Phone", role: "drive", token_hash: "0".repeat(64), relay_public_key: key, account: ACCOUNT, created_at: rowCreated, last_seen_at: null };
  writeJson(join(stateDir, "devices.json"), { gate_closed_at: rowCreated, devices: [mutateRow ? mutateRow(base) : base] });
  writeJson(join(stateDir, "account-tombstones.json"), { v: 1, tombstones: [{ key, account: ACCOUNT, record_id: "r", removed_at: removed }] });
  return { stateDir, key, store: () => new DeviceStore(stateDir) };
}

function twoDirs(aFiles: Record<string, string>, bFiles: Record<string, string>) {
  const [a, b] = [temps.make("ovis-account-a-"), temps.make("ovis-account-b-")];
  writeFiles(a, aFiles);
  writeFiles(b, bFiles);
  return [a, b] as const;
}

const tombstonesJson = (tombstones: unknown[]) => JSON.stringify({ v: 1, tombstones });
const pulls = (service: FakeAccountService) => service.requests.filter((r) => r === "POST /v1/pc/mailbox").length;

async function accountPc() {
  let fetch = (_request: Request): Promise<Response> => Promise.reject(new Error("no account service yet"));
  const made = await relayAccountFixture("drive", ACCOUNT, { accountOpensAll: false, accountService: { url: "https://account.test", fetch: (r) => fetch(r) } });
  fixtures.push(made.fixture);
  const { service, identity, leave } = await mailboxService(made.fixture);
  await made.fixture.app.context.services.accountMailbox.pull();
  fetch = service.fetch;
  service.requests.length = 0;
  return { f: made.fixture, devices: made.fixture.app.context.services.devices, service, identity, leave, signer: { keys: made.member.keys, spki: made.member.publicKey }, member: made.member };
}

async function signInAs(f: Fixture, serverId: string, key: AccountKey): Promise<string | null> {
  const link = await relayConnection(f, { serverId });
  const entered = link.auth({ keys: key.keys, publicKey: key.spki, id: accountDeviceId(serverId, key.spki) }).then(() => null);
  return await Promise.race([entered, bounded(link.serverError)]).catch(() => bounded(link.serverError));
}

async function openEvents(l: Link) {
  const reader = (await l.open("/api/machines/events").response).body!.getReader();
  let text = "";
  return {
    async until(needle: string) {
      while (!text.includes(needle)) {
        const chunk = await bounded(reader.read());
        if (chunk.done) throw new Error(`The stream ended before ${needle}`);
        text += new TextDecoder().decode(chunk.value);
      }
      return text;
    },
    close: () => reader.cancel(),
  };
}

test("flag off: an unkept removal does not mask an unknown enrollment signer", async () => {
  const devices = fixture({ accountOpensAll: false }).app.context.services.devices;
  const [stranger, target] = await keys(2);
  const records = [await remove(stranger!, target!.spki), await add(stranger!, target!.spki)] as const;
  expect(await applyEnrollment(devices, records, SERVER_ID, {
    gates: { enrolling: () => false, held: () => false }, wait: () => false, settle: async () => {},
  })).toEqual([
    { id: records[0].id, outcome: "refused", code: "account_unavailable" },
    { id: records[1].id, outcome: "refused", code: "signer_not_member" },
  ]);
});

test("a device links its row over its own session, ends other sessions on its former key, and signs in with the account key", async () => {
  const f = fixture();
  const [legacy, key] = [await relayDevice(f), await accountKey()];
  const [link, stale] = [await signedIn(f, legacy), await signedIn(f, legacy)];
  expect((await status(link)).account).toBeNull();
  expect((await post(link, "/api/account/link", { record: await linkRecord(legacy, key) })).status).toBe(200);
  expect(await bounded(stale.serverError)).toBe("auth_changed");
  expect((await link.open("/api/devices").response).status).toBe(200);
  expect(registryRow(f, legacy.id)).toMatchObject({ relay_public_key: key.spki, account: ACCOUNT });
  expect(await status(link)).toEqual(expect.objectContaining({ account: ACCOUNT, members: 1, unlinked: [] }));
  expect((await (await relayConnection(f)).auth({ keys: key.keys, publicKey: key.spki, id: legacy.id })).device_id).toBe(legacy.id);
});

test("P22: the account link route refuses a key move for a screen-approved device", async () => {
  const f = fixture({ accountOpensAll: true });
  const devices = f.app.context.services.devices;
  const old = await accountKey();
  const redeemed = devices.redeemCode(devices.startPairing().code, "code", old.spki);
  if (!redeemed.ok) throw new Error(redeemed.reason);
  const approved = devices.admitConfirmed({ codeId: redeemed.codeId, key: old.spki, label: "Phone", source: "screen" })!;
  const device = { id: approved.id, keys: old.keys, publicKey: old.spki };
  expect(await post(await signedIn(f, device), "/api/account/link", { record: await linkRecord(device, await accountKey()) }))
    .toMatchObject({ status: 409, body: { error: { code: "replacement_needs_app" } } });
  expect(registryRow(f, device.id)).toMatchObject({ relay_public_key: old.spki });
});

test("a link is refused for another row, another PC, a stale key, a key another row holds, off the relay, or from an old-key session", async () => {
  const f = fixture();
  const [mine, other, key] = [await relayDevice(f), await relayDevice(f), await accountKey()];
  const link = await signedIn(f, mine);
  const cases: [Promise<AccountRecord>, string][] = [
    [linkRecord(mine, key, { device_id: other.id }), "link_not_owner"],
    [linkRecord(mine, key, { server_id: "f".repeat(32) }), "link_not_owner"],
    [linkRecord(mine, key, { old_key: other.publicKey }), "link_not_owner"],
    [linkRecord(mine, { keys: other.keys, spki: other.publicKey }), "key_in_use"],
  ];
  for (const [record, code] of cases) expect((await post(link, "/api/account/link", { record: await record })).body.error?.code).toBe(code);
  const direct = await fetch(`http://127.0.0.1:${f.app.port}/api/account/link`, {
    method: "POST", headers: { "content-type": "application/json", "x-herdr-machine": "1", origin: `http://127.0.0.1:${f.app.port}` },
    body: JSON.stringify({ record: await linkRecord(mine, key) }),
  });
  expect(((await direct.json()) as { error: { code: string } }).error.code).toBe("link_not_owner");
  expect(registryRow(f, mine.id)?.account).toBeUndefined();

  // After linking, the old-key session cannot move the row on or act as a member, and a duplicate key row cannot link either.
  expect((await post(link, "/api/account/link", { record: await linkRecord(mine, key) })).status).toBe(200);
  expect((await post(link, "/api/account/link", { record: await linkRecord(mine, await accountKey(), { old_key: key.spki }) })).body.error?.code).toBe("link_not_owner");
  expect(registryRow(f, mine.id)?.relay_public_key).toBe(key.spki);
  const joining = await accountKey();
  const fresh = await signedIn(f, { keys: key.keys, publicKey: key.spki, id: mine.id });
  expect((await enroll(fresh)).status).toBe(200);
  await postRecord(fresh, await add(key, joining.spki));
  expect((await post(link, "/api/account/introduce", { key: joining.spki, pcs: [introducedPc()] })).body.error?.code).toBe("account_required");

  const devices = f.app.context.services.devices;
  const dup = devices.pairRelay(devices.startPairing().code, "Duplicate", key.spki)!.device;
  const twin = { id: dup.id, keys: key.keys, publicKey: key.spki };
  expect((await post(await signedIn(f, twin), "/api/account/link", { record: await linkRecord(twin, key) })).body.error?.code).toBe("key_in_use");
});

test("a PC left half moved lists the relay rows account removal does not reach, until each links on its next connection", async () => {
  const { f, link } = await memberPc();
  const later = await relayDevice(f);
  expect((await status(link)).unlinked).toEqual([later.id]);
  expect((await post(await signedIn(f, later), "/api/account/link", { record: await linkRecord(later, await accountKey()) })).status).toBe(200);
  expect(await status(link)).toEqual(expect.objectContaining({ members: 2, unlinked: [] }));
});

test("a member's add puts a device on this PC with derived id and adder; bad adds or off-curve keys change nothing", async () => {
  const { f, devices, device, key, link } = await memberPc();
  const [joining, stranger, k1, k2, k3] = await keys(5);
  const valid = await add(key, joining!.spki);
  expect(outcomes(await postRecords(link, [
    valid, await add(stranger!, k1!.spki), await add(key, k2!.spki, "acct_2"),
    { ...await add(key, k3!.spki), label: "Forged" }, { kind: "add" },
    await add(key, "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE" + "A".repeat(86)),
  ]))).toEqual(["applied", "signer_not_member", "account_mismatch", "signature_invalid", "record_invalid", "record_invalid"]);
  expect(readDeviceRegistry(join(f.stateDir, "devices.json")).kind).toBe("ok");
  const id = accountDeviceId(SERVER_ID, joining!.spki);
  expect(registryRow(f, id)).toMatchObject({ relay_public_key: joining!.spki, account: ACCOUNT, added_by: device.id });
  expect((await postRecord(link, valid))?.outcome).toBe("unchanged");
  expect(await (await relayConnection(f)).auth({ keys: joining!.keys, publicKey: joining!.spki, id })).toMatchObject({ device_id: id, role: "drive" });
  expect(devices.hasKey(joining!.spki)).toBe(true);
});

test("a member's remove cuts the device off at once and keeps it out until this PC pairs it again; a removed member signs nothing more", async () => {
  const { f, devices, key, link } = await memberPc();
  const lost = await accountKey();
  const replay = await add(key, lost.spki);
  await postRecord(link, replay);
  const lostId = devices.list(null).find((row) => row.label === "Mac app")!.id;
  const lostLink = await signedIn(f, { keys: lost.keys, publicKey: lost.spki, id: lostId });
  expect((await postRecord(link, await remove(key, lost.spki)))?.outcome).toBe("applied");
  expect(await bounded(lostLink.serverError)).toBe("auth_revoked");
  expect(await postRecord(link, replay)).toMatchObject({ outcome: "refused", code: "tombstoned" });
  expect((await (await relayConnection(f)).pair(devices.startPairing().code, lost.spki)).role).toBe("drive");
  expect(devices.isTombstoned(lost.spki)).toBe(false);

  const second = await member(f);
  await postRecord(second.link, await remove(second.key, key.spki));
  expect(await postRecord(second.link, await add(key, (await accountKey()).spki))).toMatchObject({ outcome: "refused", code: "signer_not_member" });
});

test("a removal's signed record stays with its tombstone and is listed in the status, verbatim, after a restart too", async () => {
  const { f, devices, key, link } = await memberPc();
  const lost = await accountKey();
  await postRecord(link, await add(key, lost.spki));
  const removal = await remove(key, lost.spki);
  expect((await postRecord(link, removal))?.outcome).toBe("applied");
  await postRecord(link, await remove(key, lost.spki));
  const second = await member(f);
  const secondRemoval = await remove(second.key, lost.spki);
  expect((await postRecord(second.link, secondRemoval))?.outcome).toBe("unchanged");
  devices.revoke((await relayDevice(f)).id);
  expect((await status<{ removals?: unknown }>(link)).removals).toEqual([removal, secondRemoval]);
  expect(new DeviceStore(f.stateDir).accountRemovals() as unknown[]).toEqual([removal, secondRemoval]);
  const path = join(f.stateDir, "account-tombstones.json");
  const saved = readJson<{ v: 1; tombstones: { records?: Record<string, unknown>[] }[] }>(path);
  writeJson(path, { ...saved, tombstones: saved.tombstones.map((t) => ({ ...t, records: t.records?.map((r) => ({ ...r, signature: undefined })) })) });
  expect(new DeviceStore(f.stateDir).accountRemovals()).toEqual([]);
});

test("through the relay only a member of this PC's own account names the relay account or enrolls, applying removes before adds", async () => {
  const { f, devices, key, link } = await memberPc();
  const outsider = await signedIn(f, await relayDevice(f));
  expect((await post(outsider, "/api/account/relay-account", { account: ACCOUNT })).body.error?.code).toBe("account_required");
  expect((await post(link, "/api/account/relay-account", { account: "acct_2" })).body.error?.code).toBe("account_required");
  expect((await post(link, "/api/account/relay-account", { account: ACCOUNT })).status).toBe(204);
  const provider = async () => (await status<{ account_provider?: unknown }>(link)).account_provider;
  expect(await provider()).toBeUndefined();
  expect((await post(link, "/api/account/relay-account", { account: ACCOUNT, provider: "github" })).status).toBe(204);
  expect(await provider()).toBe("github");
  expect((await post(link, "/api/account/relay-account", { account: ACCOUNT })).status).toBe(204);
  expect((await post(link, "/api/account/relay-account", { account: ACCOUNT, provider: "myspace" })).status).toBe(204);
  expect(await provider()).toBe("github");
  expect((await post(link, "/api/account/relay-account", { account: ACCOUNT, provider: "google" })).status).toBe(204);
  expect(await provider()).toBe("google");

  const [laptop, tablet, lost] = await keys(3);
  const records = [await add(laptop!, tablet!.spki), await add(key, lost!.spki), await add(key, laptop!.spki), await remove(key, lost!.spki)];
  expect((await enroll(outsider, records)).body.error?.code).toBe("account_required");
  expect((await post(link, "/api/account/enroll", { account: "acct_2", records })).body.error?.code).toBe("account_required");
  expect(outcomes(await enroll(link, records))).toEqual(["applied", "tombstoned", "applied", "applied"]);
  expect([devices.hasKey(laptop!.spki), devices.hasKey(tablet!.spki), devices.hasKey(lost!.spki)]).toEqual([true, true, false]);
});

test("the first link holds every account add back until its member enrolls the PC, across a restart, then lets the waiting ones in", async () => {
  const service = new FakeAccountService();
  const f = fixture({ accountService: { url: "https://account.test", fetch: service.fetch } });
  const { leave } = await mailboxService(f, service);
  const { key, device } = await linkLegacy(f);
  const link = await signedIn(f, device);
  const [direct, mailed] = await keys(2);
  expect(await postRecord(link, await add(key, direct!.spki))).toMatchObject({ outcome: "refused", code: "enrolling" });
  await leave(await add(key, mailed!.spki));
  await f.app.context.services.accountMailbox.pull();
  const store = f.app.context.services.devices;
  expect(store.hasKey(mailed!.spki)).toBe(false);
  expect(new AccountHolds({ enrollingPath: join(f.stateDir, "account-enrolling.json") }).enrolling()).toBe(true);
  expect((await status<{ enrolling?: boolean }>(link)).enrolling).toBe(true);
  expect((await enroll(link)).status).toBe(200);
  expect(store.hasKey(mailed!.spki)).toBe(true);
  expect((await postRecord(link, await add(key, direct!.spki)))?.outcome).toBe("applied");
});

test("a remove waiting for its signer blocks its key's adds on every path and applies once the signer joins; same-batch and signer-targeted adds wait too", async () => {
  const service = new FakeAccountService();
  const f = fixture({ accountService: { url: "https://account.test", fetch: service.fetch } });
  const { leave } = await mailboxService(f, service);
  const { key, link } = await member(f);
  const [other, mac, b, t, mac2] = await keys(5);
  expect(await postRecord(link, await remove(other!, mac!.spki))).toMatchObject({ outcome: "refused", code: "signer_not_member" });
  const macAdd = await add(key, mac!.spki);
  expect(await postRecord(link, macAdd)).toMatchObject({ outcome: "refused", code: "removal_pending" });
  await leave(macAdd);
  await f.app.context.services.accountMailbox.pull();
  const store = f.app.context.services.devices;
  expect(store.hasKey(mac!.spki)).toBe(false);
  expect((await status<{ blocked?: string[] }>(link)).blocked).toContain(mac!.spki);
  expect(outcomes(await enroll(link, [macAdd, await add(key, other!.spki)]))).toEqual(["removal_pending", "applied"]);
  expect([store.hasKey(mac!.spki), store.isTombstoned(mac!.spki)]).toEqual([false, true]);

  // Same-batch remove+add and add signed by a member named in a waiting remove both wait.
  const stranger = await accountKey();
  expect(outcomes(await postRecords(link, [await remove(stranger, mac2!.spki), await add(key, mac2!.spki)]))).toEqual(["signer_not_member", "removal_pending"]);
  expect(store.hasKey(mac2!.spki)).toBe(false);
  await postRecord(link, await add(key, b!.spki));
  expect(outcomes(await postRecords(link, [await remove(stranger, b!.spki), await add(b!, t!.spki)]))).toEqual(["signer_not_member", "removal_pending"]);
  expect(store.hasKey(t!.spki)).toBe(false);
});

test("enrolling barrier ownership: only the linker's final enroll lifts it, unless the linker is revoked", async () => {
  const f = fixture();
  const [first, second] = [await linkLegacy(f), await linkLegacy(f)];
  const [linker, other] = [await signedIn(f, first.device), await signedIn(f, second.device)];
  const holds = f.app.context.services.accountHolds;
  const mac = await accountKey();
  expect((await enroll(other, [await add(second.key, mac.spki)])).body.results?.[0]).toMatchObject({ outcome: "refused", code: "enrolling" });
  expect(f.app.context.services.devices.hasKey(mac.spki)).toBe(false);
  expect((await enroll(other)).status).toBe(200);
  expect(holds.enrolling()).toBe(true);
  expect((await enroll(linker, [], { last: false })).status).toBe(200);
  expect(holds.enrolling()).toBe(true);
  expect((await enroll(linker)).status).toBe(200);
  expect(holds.enrolling()).toBe(false);

  // Another member ends the wait once the linker is revoked; or a new first member takes over when sole linker is revoked.
  const f2 = fixture();
  const [a, b] = [await linkLegacy(f2), await linkLegacy(f2)];
  f2.app.context.services.devices.revoke(a.legacy.id);
  expect((await enroll(await signedIn(f2, b.device))).status).toBe(200);
  expect(f2.app.context.services.accountHolds.enrolling()).toBe(false);

  const f3 = fixture();
  const sole = await linkLegacy(f3);
  f3.app.context.services.devices.revoke(sole.legacy.id);
  expect(f3.app.context.services.devices.account()).toBeNull();
  const next = await linkLegacy(f3);
  expect((await enroll(await signedIn(f3, next.device))).status).toBe(200);
  expect(f3.app.context.services.accountHolds.enrolling()).toBe(false);
});

test("fresh status reflects whole mailbox reads, sees newly posted removes, and shares concurrent pulls", async () => {
  let failing = true;
  const service = new FakeAccountService();
  let challengeCalls = 0;
  const flaky = async (r: Request) => {
    if (new URL(r.url).pathname === "/v1/pc/challenge") challengeCalls++;
    return failing ? Response.json({ error: { code: "unavailable" } }, { status: 503 }) : service.fetch(r);
  };
  const f = fixture({ accountService: { url: "https://account.test", fetch: flaky } });
  const { identity, leave } = await mailboxService(f, service);
  const { link } = await member(f);
  expect((await status<{ fresh?: boolean }>(link, "?fresh=1")).fresh).toBe(false);
  failing = false;
  await f.app.context.services.accountMailbox.pull();
  expect((await status<{ fresh?: boolean }>(link, "?fresh=1")).fresh).toBe(true);
  const [stranger, mac] = await keys(2);
  await leave(await remove(stranger!, mac!.spki));
  expect((await status<{ blocked?: string[] }>(link, "?fresh=1")).blocked).toContain(mac!.spki);

  challengeCalls = 0;
  const mailbox = makeMailbox(f, { identity: () => identity, fetch: flaky });
  expect(await Promise.all(Array.from({ length: 5 }, () => mailbox.freshen()))).toEqual([true, true, true, true, true]);
  expect(challengeCalls).toBe(2);
});

test("held keys stay out of records and links, while an existing member keeps its row and signing rights", async () => {
  const { f, devices, key, link } = await memberPc();
  const [here, held, target] = await keys(3);
  await postRecord(link, await add(key, here!.spki));
  expect((await enroll(link, [await add(key, held!.spki)], { held: [held!.spki, here!.spki] })).body.results?.[0]).toMatchObject({ outcome: "refused", code: "removal_pending" });
  expect(await postRecord(link, await add(key, held!.spki))).toMatchObject({ outcome: "refused", code: "removal_pending" });
  expect([devices.hasKey(here!.spki), devices.hasKey(held!.spki)]).toEqual([true, false]);
  expect(new AccountHolds({ heldPath: join(f.stateDir, "account-held.json") }).holds(held!.spki)).toBe(true);
  expect((await postRecord(link, await add(here!, target!.spki)))?.outcome).toBe("applied");
  const other = await relayDevice(f);
  expect((await post(await signedIn(f, other), "/api/account/link", { record: await linkRecord(other, held!) })).body.error?.code).toBe("removal_pending");
  expect(devices.hasKey(held!.spki)).toBe(false);
});

test("the status lists the signed adds behind the account's rows as received, and every key the PC keeps out", async () => {
  const { f, devices, device, key, link } = await memberPc();
  const [added, removed, approved] = await keys(3);
  const addition = await add(key, added!.spki);
  await postRecords(link, [addition, await add(key, removed!.spki)]);
  await postRecord(link, await remove(key, removed!.spki));
  const revoked = await relayDevice(f);
  devices.revoke(revoked.id);
  const listed = await status<{ adds?: unknown[]; blocked?: string[] }>(link, "?fresh=1");
  expect(listed.adds).toEqual([addition]);
  expect(new Set(listed.blocked)).toEqual(new Set([removed!.spki, revoked.publicKey]));
  expect(devices.pairRelayApproved("Phone", approved!.spki, { path: "account", addedBy: device.id, id: accountDeviceId(SERVER_ID, approved!.spki) })).not.toBeNull();
  const approval = await add(key, approved!.spki);
  expect((await postRecord(link, approval))?.outcome).toBe("unchanged");
  expect(devices.accountAdds() as unknown[]).toEqual([addition, approval]);
});

test("unreadable pending queue, overflowed removes, and relayed overflow all hold adds back; invalid last is rejected", async () => {
  const { f, devices, key, link } = await memberPc();
  const pendingPath = join(f.stateDir, "account-pending.json");
  writeFileSync(pendingPath, "{not json", { mode: 0o600 });
  const joining = await accountKey();
  expect((await applyAccountRecords(devices, [await add(key, joining.spki)], SERVER_ID, Date.now(), makeMailbox(f, { pendingPath }).gates()))[0]).toMatchObject({ outcome: "refused", code: "removal_pending" });

  // Full queue + one more in-batch remove+add
  const { stranger } = await fillPending(f, "remove");
  const mac = await accountKey();
  const mb = makeMailbox(f, { pendingPath });
  const batch = await applyAccountRecords(devices, [await remove(stranger, mac.spki), await add(key, mac.spki)], SERVER_ID, Date.now(), mb.gates(), (r) => mb.wait(r));
  expect(batch.map((o) => o.outcome === "refused" ? o.code : o.outcome)).toEqual(["account_unavailable", "removal_pending"]);

  // Full queue + relayed remove + invalid last
  const holds = new AccountHolds({ heldPath: join(f.stateDir, "account-held.json") });
  const mbHolds = makeMailbox(f, { pendingPath, holds });
  const mac2 = await accountKey();
  expect(mbHolds.wait(await remove(stranger, mac2.spki))).toBe(false);
  expect((await applyAccountRecords(devices, [await add(key, mac2.spki)], SERVER_ID, Date.now(), mbHolds.gates()))[0]).toMatchObject({ outcome: "refused", code: "removal_pending" });
  expect((await enroll(link, [], { last: "false" })).body.error?.code).toBe("record_invalid");

  // Full queue + mailbox pull pushing oldest out persists full hold
  const { service, identity, leave } = await mailboxService(f);
  await leave(await remove(stranger, (await accountKey()).spki));
  await makeMailbox(f, { identity: () => identity, fetch: service.fetch, pendingPath, holds }).pull();
  expect(holds.holds(joining.spki)).toBe(true);
  expect(new AccountHolds({ heldPath: join(f.stateDir, "account-held.json") }).holds(joining.spki)).toBe(true);
});

test("a retry after an enrollment and a mailbox pull at the same time never lose sight of a waiting remove", async () => {
  const service = new FakeAccountService();
  const { f, devices, key } = await memberPc({ accountService: { url: "https://account.test", fetch: service.fetch } });
  const { identity, leave } = await mailboxService(f, service);
  const [stranger, target] = await keys(2);
  const { pendingPath, list } = await fillPending(f, "remove", 900, stranger);
  writeJson(pendingPath, [...list, await remove(stranger!, target!.spki)]);
  await leave(await add(key, target!.spki));
  const mailbox = makeMailbox(f, { identity: () => identity, fetch: service.fetch, pendingPath });
  await Promise.all([mailbox.settle(), mailbox.pull()]);
  expect(devices.hasKey(target!.spki)).toBe(false);
});

test("AccountHolds preserves held keys across unreadable enrolling file and keeps first confirmed barrier owner", () => {
  withTempDir("ovis-holds-", (dir) => {
    const [enrollingPath, heldPath] = [join(dir, "account-enrolling.json"), join(dir, "account-held.json")];
    new AccountHolds({ heldPath }).hold([SPKI_HELD]);
    writeFileSync(enrollingPath, "{not json", { mode: 0o600 });
    const broken = new AccountHolds({ enrollingPath, heldPath });
    expect(broken.holds("any")).toBe(true);
    expect(() => broken.hold([])).toThrow();
    rmSync(enrollingPath);
    expect(new AccountHolds({ enrollingPath, heldPath }).holds(SPKI_HELD)).toBe(true);

    const holds = new AccountHolds({ enrollingPath });
    holds.startEnrolling("first");
    holds.confirmEnrolling("first");
    holds.startEnrolling("second");
    holds.confirmEnrolling("second");
    expect(new AccountHolds({ enrollingPath }).enrollingMember()).toBe("first");
  });
});

test.each([
  ["with no account service says its status is fresh: no mailbox can hold a removal for it", "off", true],
  ["whose account service address is unusable, not turned off, is never fresh", "http://account.example", false],
] as const)("a PC %s", async (_label, url, expected) => {
  const { link } = await memberPc({ accountService: { url } });
  expect((await status<{ fresh?: boolean }>(link, "?fresh=1")).fresh).toBe(expected);
});

test.each([
  ["a relayed remove by dropping a waiting add, never a remove", true],
  ["flag off: a relayed add as on main", false],
] as const)("a full queue of waiting adds makes room for %s", async (_label, isRemove) => {
  const f = fixture({ accountOpensAll: false });
  const key = isRemove ? (await member(f)).key : null;
  const { pendingPath, stranger } = await fillPending(f, "add");
  const mailbox = makeMailbox(f, { pendingPath });
  const relayed = isRemove ? await remove(stranger, (await accountKey()).spki) : await add(stranger, (await accountKey()).spki);
  expect(mailbox.wait(relayed)).toBe(true);
  const kept = readJson<unknown[]>(pendingPath);
  expect(kept).toHaveLength(PENDING_MAX);
  expect(kept).toContainEqual(relayed);
  if (key) expect((await applyAccountRecords(f.app.context.services.devices, [await add(key, (await accountKey()).spki)], SERVER_ID, Date.now(), mailbox.gates()))[0]?.outcome).toBe("applied");
});

test("a watch device reaches none of the account routes, and HELLO selects ACCOUNT_FEATURE", async () => {
  const f = fixture();
  const watcher = await signedIn(f, await relayDevice(f, "watch"));
  expect((await status<{ error: { code: string } }>(watcher)).error.code).toBe("read_only");
  expect((await postRecords(watcher, [])).body.error?.code).toBe("read_only");

  const link = await relayConnection(f);
  link.mux.sendSession({ type: FrameType.HELLO, flags: 0, stream_id: 0, payload: { protocol: "ovis-mux", versions: [1], features: [ACCOUNT_FEATURE], required_features: [] } });
  const welcome = await new Promise<string[]>((resolve) => { link.onFrame = (frame) => { if (frame.type === FrameType.WELCOME) resolve([...frame.payload.features]); }; });
  expect(welcome).toEqual([ACCOUNT_FEATURE]);
});

test.each([false, true])("mailbox collects removals for an offline PC (legacy approval fallback=%s), resets identity, and handles bad URL", async (legacy) => {
  const { f, devices, key, link } = await memberPc();
  const [lost, stranger] = await keys(2);
  await postRecord(link, await add(key, lost!.spki));
  const { service, identity, leave } = await mailboxService(f);
  await leave(await remove(stranger!, key.spki));
  await leave(await remove(key, lost!.spki));
  devices.setListedApproval(true);
  const pages: boolean[] = [];
  const mailbox = makeMailbox(f, { identity: () => identity, fetch: async (req) => {
    if (new URL(req.url).pathname === "/v1/pc/mailbox") {
      const details = (await req.clone().json()).with_approval_requests === true;
      pages.push(details);
      if (legacy && details) return Response.json({ error: { code: "unknown_field" } }, { status: 400 });
    }
    return service.fetch(req);
  } });
  expect(await mailbox.pull()).toBe(1);
  expect(pages).toEqual(legacy ? [true, false, false] : [true, true]);
  await mailbox.pull();
  expect(pages.at(-1)).toBe(!legacy);
  if (legacy) expect(pages.filter(Boolean)).toHaveLength(1);
  expect([mailbox.error, devices.hasKey(lost!.spki), devices.hasKey(key.spki)]).toEqual([null, false, true]);
  expect(service.mailbox(identity.server_id, ACCOUNT)).toEqual([]);

  if (!legacy) {
    const badUrl = makeMailbox(f, { identity: () => identity, service: new Error("The account service must be https") });
    expect([await badUrl.pull(), badUrl.error]).toEqual([0, "The account service must be https"]);

    expect((await status(link)).account).toBe(ACCOUNT);
    await f.app.context.services.relay.resetIdentity();
    expect(devices.account()).toBeNull();
    const emptySvc = new FakeAccountService();
    expect(await makeMailbox(f, { identity: () => f.app.context.services.relay.currentIdentity(), fetch: emptySvc.fetch }).pull()).toBe(0);
    expect(emptySvc.requests).toEqual([]);
  }
});

test("local revokes win over account adds (before or after joining), and account removes upgrade local tombstones", async () => {
  const f = fixture();
  const devices = f.app.context.services.devices;
  const [preRevoked, postRevoked, upgraded] = await keys(3);
  devices.revoke(devices.pairRelay(devices.startPairing().code, "Old phone", preRevoked!.spki)!.device.id);
  const { key, link } = await member(f);
  expect(await postRecord(link, await add(key, preRevoked!.spki))).toMatchObject({ outcome: "refused", code: "tombstoned" });
  expect(devices.hasKey(preRevoked!.spki)).toBe(false);

  const postAdd = await add(key, postRevoked!.spki);
  await postRecord(link, postAdd);
  devices.revoke(accountDeviceId(SERVER_ID, postRevoked!.spki));
  expect(await postRecord(link, postAdd)).toMatchObject({ outcome: "refused", code: "tombstoned" });

  await postRecord(link, await add(key, upgraded!.spki));
  devices.revoke(accountDeviceId(SERVER_ID, upgraded!.spki));
  const removal = await remove(key, upgraded!.spki);
  await postRecord(link, removal);
  const kept = readJson<{ tombstones: { key: string; record_id: string }[] }>(join(f.stateDir, "account-tombstones.json"));
  expect(kept.tombstones.find((t) => t.key === upgraded!.spki)?.record_id).toBe(removal.id);
});

test("relay-started pairing codes respect removals, revocation of starter, and PC-in-no-account pairing", async () => {
  const { f, devices, device, key, link } = await memberPc();
  const [removed, target] = await keys(2);
  await postRecord(link, await remove(key, removed!.spki));
  await expect((await relayConnection(f)).pair(await startCode(link), removed!.spki)).rejects.toThrow();
  expect(devices.isTombstoned(removed!.spki)).toBe(true);

  const removal = await olderRemove(key, target!.spki);
  await (await relayConnection(f)).pair(await startCode(link), target!.spki);
  const row = devices.list(null).find((d) => d.label === "New phone")!;
  expect(registryRow(f, row.id)?.added_by).toBe(device.id);
  expect((await postRecord(link, removal))?.outcome).toBe("applied");
  expect(devices.hasKey(target!.spki)).toBe(false);

  const code = await startCode(link);
  devices.revoke(device.id);
  await expect((await relayConnection(f)).pair(code, (await accountKey()).spki)).rejects.toThrow();

  const plain = fixture();
  const plainCode = await startCode(await signedIn(plain, await relayDevice(plain)));
  expect((await (await relayConnection(plain)).pair(plainCode, (await accountKey()).spki)).role).toBe("drive");
});

test("older removes leave local re-pairings and same-key links intact, but take moved-key links", async () => {
  const { f, devices, key, link } = await memberPc();
  const [lost, stolen, own] = await keys(3);
  const lostRemoval = await remove(key, lost!.spki);
  await postRecord(link, lostRemoval);
  expect((await (await relayConnection(f)).pair(devices.startPairing().code, lost!.spki)).role).toBe("drive");
  expect((await postRecord(link, lostRemoval))?.outcome).toBe("unchanged");
  expect(devices.hasKey(lost!.spki)).toBe(true);

  const legacy = await relayDevice(f);
  const stolenRemoval = await olderRemove(key, stolen!.spki);
  expect((await post(await signedIn(f, legacy), "/api/account/link", { record: await linkRecord(legacy, stolen!) })).status).toBe(200);
  expect(devices.hasKey(stolen!.spki)).toBe(true);
  expect((await postRecord(link, stolenRemoval))?.outcome).toBe("applied");
  expect(devices.hasKey(stolen!.spki)).toBe(false);
  expect(registryRow(f, legacy.id)).toBeUndefined();

  const ownRemoval = await olderRemove(key, own!.spki);
  const paired = devices.pairRelay(devices.startPairing().code, "Paired here", own!.spki)!.device;
  const ownDev = { id: paired.id, keys: own!.keys, publicKey: own!.spki };
  expect((await post(await signedIn(f, ownDev), "/api/account/link", { record: await linkRecord(ownDev, own!) })).status).toBe(200);
  expect(registryRow(f, paired.id)).toMatchObject({ relay_public_key: own!.spki, account: ACCOUNT, link_moved_key: false });
  expect((await postRecord(link, ownRemoval))?.outcome).toBe("unchanged");
  expect([devices.hasKey(own!.spki), new DeviceStore(f.stateDir).hasKey(own!.spki)]).toEqual([true, true]);
});

test.each([
  ["a linked row whose link moved onto that key is taken on start", "2026-11-02T00:00:00.000Z", "2026-11-01T00:00:00.000Z", (r: Record<string, unknown>) => ({ ...r, linked_at: "2026-11-03T00:00:00.000Z", link_moved_key: true }), false],
  ["a linked row whose link kept its key stays on start", "2026-11-02T00:00:00.000Z", "2026-11-01T00:00:00.000Z", (r: Record<string, unknown>) => ({ ...r, linked_at: "2026-11-03T00:00:00.000Z", link_moved_key: false }), true],
  ["a removal cut off between its two writes is finished on start", "2026-11-01T00:00:00.000Z", "2026-11-02T00:00:00.000Z", undefined, false],
  ["a pairing cut off before it cleared the tombstone keeps its device on start", "2026-11-03T00:00:00.000Z", "2026-11-02T00:00:00.000Z", undefined, true],
  ["a row a member added goes with its key's tombstone on start, however late it was made", "2026-11-03T00:00:00.000Z", "2026-11-02T00:00:00.000Z", (r: Record<string, unknown>) => ({ ...r, added_by: "00112233445566bb" }), false],
] as const)("interrupted startup repair: %s", async (_label, created, removed, mutate, kept) => {
  const state = await interrupted(created, removed, mutate);
  const store = state.store();
  expect([store.error, store.hasKey(state.key), store.isTombstoned(state.key)]).toEqual([null, kept, !kept]);
  if (!kept) expect(store.list(null)).toEqual([]);
});

test("an unreadable tombstone file refuses account entry, stops mailbox pulls, and preserves revokes once repaired", async () => {
  const { f, device, key, link } = await memberPc();
  const extra = await accountKey();
  const record = await add(key, extra.spki);
  await postRecord(link, record);
  const path = join(f.stateDir, "account-tombstones.json");
  const saved = await Bun.file(path).exists() ? await Bun.file(path).text() : tombstonesJson([]);
  writeFileSync(path, "{not json", { mode: 0o600 });
  const broken = new DeviceStore(f.stateDir);
  expect(broken.accountError).not.toBeNull();
  expect((await applyAccountRecords(broken, [await remove(key, (await accountKey()).spki)], SERVER_ID))[0]).toMatchObject({ outcome: "refused", code: "account_unavailable" });
  expect(broken.pairRelayApproved("Phone", (await accountKey()).spki, { path: "account", addedBy: device.id })).toBeNull();
  const service = new FakeAccountService();
  const mailbox = new AccountMailbox({ devices: broken, identity: () => rotateRelayIdentity(f.stateDir), service: "https://account.test", fetch: service.fetch });
  expect(await mailbox.pull()).toBe(0);
  expect(mailbox.error).not.toBeNull();
  expect(service.requests).toEqual([]);
  expect(broken.revoke(broken.list(null).find((row) => row.label === "Mac app")!.id)).toBe(true);
  writeFileSync(path, saved, { mode: 0o600 });
  const fixed = new DeviceStore(f.stateDir);
  expect([fixed.accountError, fixed.isTombstoned(extra.spki)]).toEqual([null, true]);
  expect((await applyAccountRecords(fixed, [record], SERVER_ID))[0]).toMatchObject({ outcome: "refused", code: "tombstoned" });
});

test("a PC that was off and gets a member's add and remove together ends without the device", async () => {
  const { devices, key, link } = await memberPc();
  const passing = await accountKey();
  const signedEarlier = issued(-60_000);
  expect(outcomes(await postRecords(link, [await add(key, passing.spki, ACCOUNT, { issued_at: signedEarlier }), await remove(key, passing.spki, { issued_at: signedEarlier })]))).toEqual(["applied", "applied"]);
  expect([devices.hasKey(passing.spki), devices.isTombstoned(passing.spki)]).toEqual([false, true]);
});

test("merging two state dirs keeps a link done in either and the later of two links of one row", () => {
  const base = { id: "00112233445566aa", label: "Phone", role: "drive" as const, token_hash: "0".repeat(64), account: ACCOUNT, created_at: "2026-11-01T00:00:00.000Z", last_seen_at: null };
  const ids = new Set([base.id]);
  const linked = { ...base, relay_public_key: "NEW" };
  const old = { ...linked, relay_public_key: "OLD", account: undefined };
  expect(mergeRegistries({ gate_closed_at: null, devices: [old] }, { gate_closed_at: null, devices: [linked] }, { own: ids, other: ids }).devices[0]).toMatchObject({ relay_public_key: "NEW", account: ACCOUNT });
  const [earlier, later] = [{ ...base, relay_public_key: "K1", linked_at: "2026-11-02T00:00:00.000Z" }, { ...base, relay_public_key: "K2", linked_at: "2026-11-03T00:00:00.000Z" }];
  for (const [a, b] of [[earlier, later], [later, earlier]] as const) {
    expect(mergeRegistries({ gate_closed_at: null, devices: [a] }, { gate_closed_at: null, devices: [b] }, { own: ids, other: ids }).devices[0]?.relay_public_key).toBe("K2");
  }
});

test("flag off: a failed mailbox batch is not counted or acknowledged, and disconnect during sign-in does not cancel a removal", async () => {
  const { f, devices, identity, service, leave, signer } = await accountPc();
  const { accountMailbox } = f.app.context.services;
  const [first, second] = [(await accountKey()).spki, (await accountKey()).spki];
  await leave(await add(signer, first));
  await leave(await add(signer, second));
  const rename = privateStateFs.renameSync;
  privateStateFs.renameSync = (from, to) => {
    if (to === join(f.stateDir, "devices.json") && devices.hasKey(first)) throw new Error("second registry write failed");
    rename(from, to);
  };
  try {
    expect([await accountMailbox.pull(), accountMailbox.error]).toEqual([0, "second registry write failed"]);
    expect(service.mailbox(identity.server_id, ACCOUNT)).toHaveLength(2);
  } finally { privateStateFs.renameSync = rename; }

  const key = (await accountKey()).spki;
  await leave(await remove(signer, key));
  const mux = { active: true, extendSetup: () => {} };
  const pull = pullForRefusedSignIn({ services: f.app.context.services, serverId: identity.server_id },
    { deviceId: accountDeviceId(identity.server_id, key), nonce: new Uint8Array(32), signature: "" }, mux);
  mux.active = false;
  expect([await pull, devices.isTombstoned(key)]).toEqual([false, true]);
});

test("a device a member just added elsewhere signs in at once via mailbox pull, while removed keys stay out", async () => {
  const { f, devices, service, identity, leave, signer } = await accountPc();
  const [joining, removed] = await keys(2);
  await leave(await add(signer, joining!.spki));
  expect(devices.hasKey(joining!.spki)).toBe(false);
  expect(await signInAs(f, identity.server_id, joining!)).toBeNull();
  expect(registryRow(f, accountDeviceId(identity.server_id, joining!.spki))?.relay_public_key).toBe(joining!.spki);
  expect(pulls(service)).toBeGreaterThan(0);

  const pc2 = await accountPc();
  const link = await signedIn(pc2.f, pc2.member, pc2.identity.server_id);
  expect((await postRecord(link, await remove(pc2.signer, removed!.spki)))?.outcome).toBe("applied");
  await pc2.leave(await add(pc2.signer, removed!.spki));
  pc2.service.requests.length = 0;
  expect(await signInAs(pc2.f, pc2.identity.server_id, removed!)).toBe("auth_failed");
  expect(pulls(pc2.service)).toBeGreaterThan(0);
  expect(pc2.service.mailbox(pc2.identity.server_id, ACCOUNT)).toEqual([]);
  expect(pc2.devices.hasKey(removed!.spki)).toBe(false);
});

test("refused sign-in mailbox pulls are rate-limited to once a minute, skipped for valid members or unbound PCs, and uniform on bad signatures", async () => {
  const { f, devices, service, identity, leave, signer } = await accountPc();
  const first = await signInAs(f, identity.server_id, await accountKey());
  expect(pulls(service)).toBeGreaterThan(0);
  const asked = service.requests.length;
  const late = await accountKey();
  await leave(await add(signer, late.spki));
  service.requests.length = asked;
  expect([first, await signInAs(f, identity.server_id, late)]).toEqual(["auth_failed", "auth_failed"]);
  expect([service.requests.length, devices.hasKey(late.spki)]).toEqual([asked, false]);

  const pc2 = await accountPc();
  await signedIn(pc2.f, pc2.member, pc2.identity.server_id);
  expect(pc2.service.requests).toEqual([]);
  const link = await relayConnection(pc2.f, { serverId: pc2.identity.server_id });
  const other = await accountKey();
  void link.auth({ keys: other.keys, publicKey: other.spki, id: pc2.member.id }).catch(() => {});
  expect(await bounded(link.serverError)).toBe("auth_failed");
  expect(pulls(pc2.service)).toBeGreaterThan(0);
  const asked2 = pc2.service.requests.length;
  expect(await signInAs(pc2.f, pc2.identity.server_id, await accountKey())).toBe("auth_failed");
  expect(pc2.service.requests.length).toBe(asked2);

  let fetchFn = (_r: Request): Promise<Response> => Promise.reject(new Error("no account service yet"));
  const unbound = fixture({ accountService: { url: "https://account.test", fetch: (r) => fetchFn(r) } });
  await relayDevice(unbound);
  const svc = await mailboxService(unbound);
  fetchFn = svc.service.fetch;
  svc.service.requests.length = 0;
  expect(await signInAs(unbound, svc.identity.server_id, await accountKey())).toBe("auth_failed");
  expect(svc.service.requests).toEqual([]);
});

test("refused sign-in pulls join in-flight pulls and back off 10s on failure (even late failure) instead of spending the minute", async () => {
  const { f, devices, service, identity, leave, signer } = await accountPc();
  const slow = deferred<Response>();
  let slowCalls = 0;
  const slowMb = makeMailbox(f, { identity: () => identity, fetch: () => { slowCalls++; return slowCalls === 1 ? slow.promise : Promise.resolve(new Response("{}", { status: 503 })); } });
  const start = 1_000_000;
  await slowMb.pullForRefusedSignIn(1, start);
  await slowMb.pullForRefusedSignIn(1, start);
  expect(slowCalls).toBe(1);
  slow.resolve(new Response("{}", { status: 503 }));
  await slowMb.pull();
  await slowMb.pullForRefusedSignIn(1, start + SIGN_IN_PULL_RETRY_MS);
  expect(slowCalls).toBe(2);

  let [down, calls] = [true, 0];
  const mailbox = makeMailbox(f, { identity: () => identity, fetch: (r) => { calls++; return down ? Promise.resolve(new Response("{}", { status: 503 })) : service.fetch(r); } });
  const joining = await accountKey();
  await leave(await add(signer, joining.spki));
  await mailbox.pullForRefusedSignIn(1_000, start);
  expect(calls).toBe(1);
  expect(mailbox.error).not.toBeNull();
  down = false;
  await mailbox.pullForRefusedSignIn(1_000, start + SIGN_IN_PULL_RETRY_MS - 1);
  expect([calls, devices.hasKey(joining.spki)]).toEqual([1, false]);
  await mailbox.pullForRefusedSignIn(1_000, start + SIGN_IN_PULL_RETRY_MS);
  expect([mailbox.error, devices.hasKey(joining.spki)]).toEqual([null, true]);
  const [read, again] = [calls, start + SIGN_IN_PULL_RETRY_MS];
  await mailbox.pullForRefusedSignIn(1_000, again + SIGN_IN_PULL_MS - 1);
  expect(calls).toBe(read);
  await mailbox.pullForRefusedSignIn(1_000, again + SIGN_IN_PULL_MS);
  expect(calls).toBeGreaterThan(read);
});

test("introductions validate inputs, stay scoped to added driving or watching devices, and reject code-only impostors", async () => {
  const { f, key, link } = await memberPc();
  const [joining, watcher] = await keys(2);
  const plain = await relayDevice(f);
  const outsider = await signedIn(f, plain);
  await postRecords(link, [await add(key, joining!.spki), await watchAdd(key, watcher!.spki)]);
  const pcs = [introducedPc(), introducedPc("laptop")];
  expect((await post(link, "/api/account/introduce", { key: joining!.spki, pcs })).status).toBe(204);
  const joined = await signedIn(f, { keys: joining!.keys, publicKey: joining!.spki, id: accountDeviceId(SERVER_ID, joining!.spki) });
  const intro = async (l: Link = joined) => await (await l.open("/api/account/introduction").response).json();
  expect(await intro()).toEqual({ pcs });
  expect((await link.open("/api/account/introduction").response).status).toBe(404);

  expect((await post(outsider, "/api/account/introduce", { key: joining!.spki, pcs: [introducedPc()] })).body.error?.code).toBe("account_required");
  expect((await post(link, "/api/account/introduce", { key: plain.publicKey, pcs: [introducedPc()] })).body.error?.code).toBe("introduction_unknown_key");
  expect((await post(link, "/api/account/introduce", { key: joining!.spki, pcs: [{ ...introducedPc(), server_id: "f".repeat(32) }] })).body.error?.code).toBe("introduction_invalid");

  // Watching device reads its own introduction.
  const watchPcs = [introducedPc()];
  expect((await post(link, "/api/account/introduce", { key: watcher!.spki, pcs: watchPcs })).status).toBe(204);
  expect(await intro(await signedIn(f, { keys: watcher!.keys, publicKey: watcher!.spki, id: accountDeviceId(SERVER_ID, watcher!.spki) }))).toEqual({ pcs: watchPcs });

  // A device paired with a code that never proved the key can neither read nor link as that key.
  const impostor = await relayConnection(f);
  const paired = await impostor.pair(await startCode(link), joining!.spki);
  expect((await impostor.open("/api/account/introduction").response).status).toBe(404);
  expect((await post(impostor, "/api/account/link", { record: await linkRecord({ id: paired.device_id, keys: joining!.keys, publicKey: joining!.spki }, await accountKey()) })).body.error?.code).toBe("link_not_owner");
});

test("introductions for a device merge by PC, outlast a restart, and go once they expire", () => {
  withTempDir("ovis-introductions-", (dir) => {
    const path = join(dir, "account-introductions.json");
    let now = 0;
    const [nuc, laptop] = [introducedPc(), introducedPc("laptop")];
    const introductions = new AccountIntroductions(() => now, path);
    introductions.set("k", [nuc]);
    introductions.set("k", [laptop, { ...nuc, name: "nuc renamed" }]);
    now = INTRODUCTION_TTL_MS - 1;
    expect(new AccountIntroductions(() => now, path).get("k")).toEqual([laptop, { ...nuc, name: "nuc renamed" }]);
    now = INTRODUCTION_TTL_MS;
    expect(new AccountIntroductions(() => now, path).get("k")).toBeNull();
  });
});

test("the device list shows account members' account, key and adder to a driving device, and to a watching one nothing of it", async () => {
  const { f, device, key, link } = await memberPc();
  const [joining, plain] = [await accountKey(), await relayDevice(f)];
  await postRecord(link, await add(key, joining.spki));
  const list = async (l: Link) => (await (await l.open("/api/devices").response).json() as { devices: Record<string, unknown>[] }).devices;
  const seen = await list(link);
  expect(seen.find((d) => d.id === device.id)).toMatchObject({ account: ACCOUNT, account_key: key.spki });
  expect(seen.find((d) => d.id === accountDeviceId(SERVER_ID, joining.spki))).toMatchObject({ account: ACCOUNT, account_key: joining.spki, added_by: device.id });
  expect(seen.find((d) => d.id === plain.id)).not.toHaveProperty("account");
  const watcher = await signedIn(f, await relayDevice(f, "watch"));
  for (const row of await list(watcher)) for (const field of ["account", "account_key", "added_by"]) expect(row).not.toHaveProperty(field);
});

test("a device paired with a code a relay device started on a PC in no account is that device's addition, so an older remove takes it", async () => {
  const f = fixture();
  const [starterDevice, legacy] = [await relayDevice(f), await relayDevice(f)];
  const code = await startCode(await signedIn(f, starterDevice));
  const [key, target] = await keys(2);
  expect((await post(await signedIn(f, legacy), "/api/account/link", { record: await linkRecord(legacy, key!) })).status).toBe(200);
  const link = await signedIn(f, { keys: key!.keys, publicKey: key!.spki, id: legacy.id });
  const removal = await olderRemove(key!, target!.spki);
  expect((await (await relayConnection(f)).pair(code, target!.spki)).role).toBe("drive");
  const row = f.app.context.services.devices.list(null).find((d) => d.label === "New phone")!;
  expect(registryRow(f, row.id)?.added_by).toBe(starterDevice.id);
  expect((await postRecord(link, removal))?.outcome).toBe("applied");
  expect(f.app.context.services.devices.hasKey(target!.spki)).toBe(false);
});

test("an admission counts only for the account and relay identity it was made for", async () => {
  const { f } = await memberPc();
  const { service, headers } = await mailboxService(f);
  let identity = f.app.context.services.relay.currentIdentity()!;
  const waiting = await accountKey();
  await service.fetch(new Request("https://account.test/v1/admissions", { method: "POST", headers, body: JSON.stringify({ server_id: identity.server_id, label: "Mac", key: waiting.spki }) }));
  const mailbox = makeMailbox(f, { identity: () => identity, fetch: service.fetch });
  expect(await mailbox.admitted(waiting.spki)).toBe(true);
  identity = rotateRelayIdentity(f.stateDir);
  expect(await mailbox.admitted(waiting.spki)).toBe(false);
});

test.each([
  ["directly before its signer's own add in one pull", "one"],
  ["at the end of a chain of adds read in reverse in one pull", "chain"],
  ["a pull before its signer's own add, across a restart", "two-pulls"],
] as const)("a remove that reaches the PC %s still applies", async (_label, mode) => {
  const { f, devices, key, link } = await memberPc();
  const { service, identity, leave } = await mailboxService(f);
  const [b, c, d] = await keys(3);
  const target = mode === "chain" ? d! : c!;
  await postRecord(link, await add(key, target.spki));
  const opts = { identity: () => identity, fetch: service.fetch, pendingPath: join(f.stateDir, "account-pending.json") };
  await leave(await remove(b!, target.spki));
  if (mode === "two-pulls") {
    await makeMailbox(f, opts).pull();
    expect(devices.hasKey(target.spki)).toBe(true);
    await leave(await add(key, b!.spki));
  } else if (mode === "chain") {
    await leave(await add(c!, b!.spki));
    await leave(await add(key, c!.spki));
  } else {
    await leave(await add(key, b!.spki));
  }
  await makeMailbox(f, opts).pull();
  expect([devices.hasKey(b!.spki), devices.hasKey(target.spki)]).toEqual([true, false]);
});

test("driving devices hear of account removes and PC revokes over SSE, while watching devices hear of neither", async () => {
  const { f, devices, device, key, link } = await memberPc();
  const [gone, revoked, watcherDev] = [await accountKey(), await relayDevice(f), await relayDevice(f, "watch")];
  await postRecord(link, await add(key, gone.spki));
  const [events, watchEvents] = [await openEvents(link), await openEvents(await signedIn(f, watcherDev))];
  await postRecord(link, await remove(key, gone.spki));
  const removed = await events.until('"type":"device-removed"');
  expect(removed).toContain(`"device_id":"${accountDeviceId(SERVER_ID, gone.spki)}","label":"Mac app"`);
  expect(removed).toContain(`"by":{"device_id":"${device.id}","label":"Relay test"}`);
  devices.revoke(revoked.id);
  const text = await events.until('"by":"pc"');
  expect(text.slice(text.lastIndexOf('"type":"device-removed"'))).toContain(`"device_id":"${revoked.id}"`);
  await relayDevice(f);
  expect(await watchEvents.until('"type":"device-paired"')).not.toContain("device-removed");
  await Promise.all([events.close(), watchEvents.close()]);
});

test("waiting removes survive concurrent relayed waits, full queues, and crashes right after mailbox ack", async () => {
  const { f, devices, key, link } = await memberPc();
  const { service, identity, leave } = await mailboxService(f);
  const pendingPath = join(f.stateDir, "account-pending.json");
  const [signer, target, b, c] = await keys(4);
  const waiting = await remove(signer!, target!.spki);
  writeJson(pendingPath, [waiting]);
  const [asked, release] = [deferred<void>(), deferred<void>()];
  const mailbox = makeMailbox(f, { identity: () => identity, fetch: async () => { asked.resolve(); await release.promise; throw new Error("service away"); }, pendingPath });
  const pulling = mailbox.pull();
  await bounded(asked.promise);
  const relayed = await remove(signer!, (await accountKey()).spki);
  mailbox.wait(relayed);
  expect(readJson<unknown[]>(pendingPath)).toEqual([waiting, relayed]);
  release.resolve();
  await pulling;
  expect(readJson<unknown[]>(pendingPath)).toEqual([waiting, relayed]);
  for (let i = 0; i < 1000; i++) mailbox.wait({ id: String(i) });
  const full = readJson<unknown[]>(pendingPath);
  expect(full).toHaveLength(1000);
  expect(full.slice(0, 2)).toEqual([waiting, relayed]);

  // Survives a stop right after the service took its page's ack.
  writeJson(pendingPath, []);
  await postRecord(link, await add(key, c!.spki));
  await leave(await remove(b!, c!.spki));
  let onDiskAtAck = "";
  const dropping = async (request: Request) => {
    const acking = new URL(request.url).pathname === "/v1/pc/mailbox" && (await request.clone().json() as { ack: unknown }).ack !== null;
    if (acking) onDiskAtAck = readFileSync(pendingPath, "utf8");
    const answer = await service.fetch(request);
    if (acking) throw new Error("connection lost");
    return answer;
  };
  await makeMailbox(f, { identity: () => identity, fetch: dropping, pendingPath }).pull();
  expect(service.mailbox(identity.server_id, ACCOUNT)).toEqual([]);
  expect(onDiskAtAck).toContain(c!.spki);
  await leave(await add(key, b!.spki));
  await makeMailbox(f, { identity: () => identity, fetch: service.fetch, pendingPath }).pull();
  expect(devices.hasKey(c!.spki)).toBe(false);
});

test("sibling state dir startup preserves newer re-pairings and blocks keys revoked on this PC", async () => {
  const { f, devices, key, link } = await memberPc();
  const gone = await accountKey();
  await postRecord(link, await add(key, gone.spki));
  await postRecord(link, await remove(key, gone.spki));
  const sibling = temps.make("ovis-account-sibling-");
  for (const name of ["devices.json", "account-tombstones.json"]) writeFileSync(join(sibling, name), readFileSync(join(f.stateDir, name)), { mode: 0o600 });
  const later = Date.now() + 1_000;
  expect(devices.pairRelay(devices.startPairing(later).code, "Mac app", gone.spki, later)).not.toBeNull();
  await withTestServer({ stateDir: sibling, siblingStateDir: f.stateDir, token: "t", tailscaleOwner: null, machines: false, sidecar: false, accountOpensAll: false }, ({ server }) => {
    for (const d of [server.context.services.devices, new DeviceStore(f.stateDir)]) expect([d.hasKey(gone.spki), d.isTombstoned(gone.spki)]).toEqual([true, false]);
  });

  const pc2 = await memberPc();
  const gone2 = await accountKey();
  await postRecord(pc2.link, await add(pc2.key, gone2.spki));
  const sib2 = temps.make("ovis-account-sibling-");
  const registry = readJson<{ devices: { relay_public_key?: string; created_at: string }[] }>(join(pc2.f.stateDir, "devices.json"));
  pc2.devices.revoke(accountDeviceId(SERVER_ID, gone2.spki));
  for (const row of registry.devices) if (row.relay_public_key === gone2.spki) row.created_at = issued(1_000);
  writeJson(join(sib2, "devices.json"), registry);
  await withTestServer({ stateDir: pc2.f.stateDir, siblingStateDir: sib2, token: "t", tailscaleOwner: null, machines: false, sidecar: false, accountOpensAll: false }, ({ server }) => {
    expect(server.context.services.devices.hasKey(gone2.spki)).toBe(false);
  });
});

test("merging two state dirs combines tombstones, pending tombstones, and fails closed on unreadable sibling tombstones", () => {
  const key = "a-removed-key";
  const [a, b] = twoDirs(
    { "account-tombstones.json": tombstonesJson([{ key, account: ACCOUNT, record_id: "r", removed_at: "2026-11-02T00:00:00.000Z" }]) },
    { "account-tombstones.pending.json": tombstonesJson([{ key: "a-pending-key", account: "", record_id: "local", removed_at: "2026-11-03T00:00:00.000Z" }]) },
  );
  expect(mergeAccountTombstones(a, b)).toBeNull();
  expect([new DeviceStore(b).isTombstoned(key), new DeviceStore(a).isTombstoned("a-pending-key")]).toEqual([true, true]);

  const [c, d] = twoDirs({}, { "account-tombstones.json": "{broken" });
  const blocked = mergeAccountTombstones(c, d);
  expect(blocked).not.toBeNull();
  expect(new DeviceStore(c, null, blocked).accountError).not.toBeNull();
});

test.each([
  [
    "keeps the account's removal of a key over a revoke on the PC, with the later time",
    [{ key: "a-removed-key", account: ACCOUNT, record_id: "r1", removed_at: "2026-11-01T00:00:00.000Z" }],
    [{ key: "a-removed-key", account: "", record_id: "local", removed_at: "2026-11-02T00:00:00.000Z" }],
    (t: { record_id: string; removed_at: string }) => [t.record_id, t.removed_at],
    [["r1", "2026-11-02T00:00:00.000Z"]],
  ],
  [
    "keeps the signed removals of both, one per signer",
    [{ key: "a-removed-key", account: ACCOUNT, record_id: "r1", removed_at: "2026-11-01T00:00:00.000Z", records: [{ id: "r1", signer: "member-1" }] }],
    [{ key: "a-removed-key", account: ACCOUNT, record_id: "r1", removed_at: "2026-11-01T00:00:00.000Z", records: [{ id: "r1", signer: "member-1" }, { id: "r2", signer: "member-2" }] }],
    (t: { records?: unknown[] }) => t.records,
    [[{ id: "r1", signer: "member-1" }, { id: "r2", signer: "member-2" }]],
  ],
  [
    "rewrites a dir whose tombstone for the key is the PC's revoke at the same time as the account's removal",
    [{ key: "a-removed-key", account: "", record_id: "local", removed_at: "2026-11-02T00:00:00.000Z" }],
    [{ key: "a-removed-key", account: ACCOUNT, record_id: "r1", removed_at: "2026-11-02T00:00:00.000Z" }],
    (t: { record_id: string }) => t.record_id,
    ["r1"],
  ],
] as const)("merging two dirs %s", (_label, aList, bList, pick, expected) => {
  const [a, b] = twoDirs({ "account-tombstones.json": tombstonesJson([...aList]) }, { "account-tombstones.json": tombstonesJson([...bList]) });
  expect(mergeAccountTombstones(a, b)).toBeNull();
  for (const dir of [a, b]) {
    const kept = readJson<{ tombstones: Record<string, unknown>[] }>(join(dir, "account-tombstones.json"));
    expect(kept.tombstones.map(pick as (t: Record<string, unknown>) => unknown)).toEqual(expected as unknown as unknown[]);
  }
});

test.each([
  ["leaves the account on a PC with a remove signed by its own key", true],
  ["still cannot remove another device", false],
] as const)("a watching member %s", async (_label, self) => {
  const { devices, key, link } = await memberPc();
  const [watcher, other] = await keys(2);
  await postRecords(link, self ? [await watchAdd(key, watcher!.spki)] : [await watchAdd(key, watcher!.spki), await add(key, other!.spki)]);
  const target = self ? watcher! : other!;
  if (self) expect(devices.hasKey(watcher!.spki)).toBe(true);
  const [res] = await applyAccountRecords(devices, [await remove(watcher!, target.spki)], SERVER_ID);
  expect(res).toMatchObject(self ? { outcome: "applied" } : { outcome: "refused", code: "signer_not_member" });
  expect(devices.hasKey(target.spki)).toBe(!self);
});
